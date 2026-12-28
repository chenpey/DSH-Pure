/**
 * DSH native subagent provider for role delegation
 * (`plugin/lib/dsh-subagent-provider.js`).
 *
 * Owns everything DSH-`subagents`-specific, symmetric to
 * `agy-subagent-provider.js` on the agy side:
 *  - `onAgentCreated`: the `subagent/descriptor` / stored-record truth table and
 *    its three-layer fail-closed lockdown;
 *  - `dispatch`: `subagents.startActivation` with `delivery: "parent"`, childId
 *    reservation before activation and reconciliation on a mismatched childId;
 *  - `countActive`: per parent-session active shard count (including the
 *    store-record reconciliation of untracked handles).
 *
 * The parent-session concurrency cap, dispatch locks and pending placeholders
 * belong to the router in `plugin/role-delegation.js`, not here.
 */
import { randomUUID } from 'node:crypto'
import { relative, resolve, sep } from 'node:path'
import { CONFIG_ROLES } from '../config.js'
import { getService } from '../ctx-service.js'
import { cwdOf } from '../guard/path-guard.js'
import { classifySession } from './session-classifier.js'
import { reviewDiffBriefHeader, specRefBriefHeader } from './role-prompt.js'
import { isRecord, isStrictlyInside, resolveRealWithTail } from './shared.js'
import {
  REVIEW_ROLES,
  ROLE_TOOL_ALLOWLISTS,
  buildDshAgentOptions,
  makeJsonToolResult,
  makeToolError,
  resolveDelegationScope,
  roleModelOf,
  roleSlugFor,
  roleToolLabel,
} from './delegation-boundary.js'

const WRITE_TOOLS = new Set(['write', 'edit'])

function normalizeStoredWriteSet(raw) {
  if (raw === undefined || raw === null) return { ok: true, paths: null }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: 'invalid stored writeSet shape (expected non-empty array or null)' }
  }
  const paths = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return { ok: false, reason: 'invalid stored writeSet entry' }
    }
    paths.push(item.trim())
  }
  return { ok: true, paths }
}

function formatWriteSetDenyReason(attempted, writeSet) {
  return `writeSet 硬拦截：禁止写入白名单外路径（${attempted}）。`
    + `允许写入的路径：${writeSet.join(', ')}。`
    + '严禁使用 bash（如 sed -i、重定向或脚本）绕过写入；若确需越界改动，请立即停写并在终态汇报给主代理。'
}

// Structured error codes only: UPPER_SNAKE_CASE codes or well-known errno
// values. Bare uppercase words (HTTP / API / LLM / EOF) must never be taken
// for an error code, or the todo badge would show a meaningless abbreviation.
const SNAKE_ERROR_CODE_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/u
const ERRNO_ERROR_CODE_RE = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b/u

function extractDshFailureDetail(payload, rejectedError = null) {
  const rawStop = typeof payload?.stopReason === 'string' && payload.stopReason.trim() !== ''
    ? payload.stopReason.trim()
    : undefined
  const codeCandidates = [
    payload?.errorCode,
    payload?.error?.code,
    payload?.error?.info?.code,
    payload?.code,
    rejectedError?.code,
    rejectedError?.info?.code,
  ]
  let errorCode = null
  for (const candidate of codeCandidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '' && candidate.trim().toLowerCase() !== 'error') {
      errorCode = candidate.trim()
      break
    }
  }
  const msgCandidates = [
    payload?.errorMessage,
    payload?.error?.message,
    payload?.message,
    typeof payload?.error === 'string' ? payload.error : null,
    rejectedError instanceof Error ? rejectedError.message : (typeof rejectedError === 'string' ? rejectedError : null),
  ]
  let errorMessage = ''
  for (const candidate of msgCandidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      errorMessage = candidate.trim()
      break
    }
  }
  if (!errorCode && errorMessage) {
    if (/pi_ai_error/iu.test(errorMessage)) {
      errorCode = 'PI_AI_ERROR'
    } else if (/an empty reply|empty reply/iu.test(errorMessage)) {
      errorCode = 'EMPTY_REPLY'
    } else {
      const matched = SNAKE_ERROR_CODE_RE.exec(errorMessage) ?? ERRNO_ERROR_CODE_RE.exec(errorMessage)
      if (matched && matched[1]) errorCode = matched[1]
    }
  }
  return { stopReason: rawStop, errorCode, errorMessage }
}

function parseBindingFromRecord(record) {
  if (!record || typeof record !== 'object') return { provider: '', model: '' }
  if (typeof record.provider === 'string' && record.provider.trim() !== '') {
    return { provider: record.provider.trim(), model: typeof record.model === 'string' ? record.model : '' }
  }
  const combined = typeof record.model === 'string' ? record.model.trim() : ''
  if (!combined || combined === 'inherit') return { provider: '', model: '' }
  const slash = combined.indexOf('/')
  if (slash > 0) {
    return { provider: combined.slice(0, slash), model: combined.slice(slash + 1) }
  }
  return { provider: '', model: combined }
}

export function createDshSubagentProvider({ ctx, getStore, getHandles, getEasyDevService, presetId, onRunSettled = null }) {
  // Child session id -> parent session id, filled at dispatch time. Untracked
  // handles are reconciled against the store record on demand.
  const handleParents = new Map()
  // Child session id -> { id, writeSet: string[] | null, cwd }, cached at
  // dispatch/resume time for ALL active dev shards (writeSet: null = whole cwd).
  const handleDevShards = new Map()
  // Child session id -> agent alias name, for O(1) active send_message lookup.
  const handleNames = new Map()
  // Child session id -> { provider, model } retained across cold-resumes so
  // follow-up turns report the concrete binding to routeBreaker.
  const handleBindings = new Map()
  // Child session id -> active turn metadata, consumed synchronously on the
  // first settlement path (`activation.result` or `subagent/end`) so double
  // host signals never double-count in `routeBreaker`.
  const activeTurns = new Map()
  // Child session ids currently between `reserveSubagent` and `handlesMap.set`.
  // Always cleared in `finally` so early returns (e.g. CHILD_ID_MISMATCH) never leak.
  const startingChildIds = new Set()

  const reportTurnSettledOnce = (childId, source, { status, stopReason, errorCode, errorMessage }, payload = null) => {
    const turn = activeTurns.get(childId)
    if (!turn) return
    activeTurns.delete(childId)
    if (status === 'failed') {
      const payloadKeys = payload && typeof payload === 'object' ? Object.keys(payload).sort().join(',') : typeof payload
      ctx.logger?.debug?.(
        `easydev role-delegation: dsh settlement probe childId=${childId} source=${source} status=${status} stopReason=${String(stopReason ?? '')} errorCode=${String(errorCode ?? '')} payloadKeys=[${payloadKeys}]`,
      )
    }
    if (typeof onRunSettled === 'function') {
      try {
        onRunSettled({
          childId,
          source,
          provider: turn.provider,
          model: turn.model,
          role: turn.role,
          status,
          stopReason,
          errorCode,
          errorMessage,
        })
      } catch {}
    }
  }
  // Per-agent disposer for the writeSet pre-execute guard so re-entrant
  // `agent/created` calls replace rather than stack duplicate hooks.
  const writeSetDisposers = new WeakMap()

  /**
   * Fail-closed lockdown for an unverified or aborted subagent.
   */
  const lockDownSubagent = (agent, reason) => {
    let allowFailed = false
    let denyFailed = false
    let hookFailed = false
    const restrict = agent.ctx?.tools?.restrict
    const on = agent.ctx?.on
    try {
      if (typeof restrict !== 'function') throw new Error('tools.restrict is not available')
      restrict.call(agent.ctx.tools, { allow: [] })
    } catch (error) {
      allowFailed = true
      ctx.logger?.warn?.(`easydev role-delegation: lockdown layer 1 restrict({ allow: [] }) failed for subagent ${agent?.id}: ${error instanceof Error ? error.message : String(error)} (reason: ${reason})`)
      try {
        if (typeof restrict !== 'function') throw new Error('tools.restrict is not available')
        const visible = agent.ctx?.tools?.getAll?.(agent)?.map(t => t.name) ?? []
        if (visible.length > 0) restrict.call(agent.ctx.tools, { deny: visible })
      } catch (denyError) {
        denyFailed = true
        ctx.logger?.warn?.(`easydev role-delegation: lockdown layer 2 restrict({ deny }) failed for subagent ${agent?.id}: ${denyError instanceof Error ? denyError.message : String(denyError)} (reason: ${reason})`)
      }
    }
    try {
      if (typeof on !== 'function') throw new Error('ctx.on is not available')
      on.call(agent.ctx, 'tools/pre-execute', async () => ({
        kind: 'deny',
        reason: `easydev fail-closed: ${reason}`,
      }))
    } catch (error) {
      hookFailed = true
      ctx.logger?.warn?.(`easydev role-delegation: lockdown layer 3 tools/pre-execute hook failed for subagent ${agent?.id}: ${error instanceof Error ? error.message : String(error)} (reason: ${reason})`)
    }
    if (allowFailed && denyFailed && hookFailed) {
      ctx.logger?.warn?.(`easydev role-delegation: all three lockdown layers failed for subagent ${agent?.id} (reason: ${reason}); subagent may remain unlocked`)
    }
  }

  /**
   * Handle `agent/created` serially before step 1 using the single truth table.
   */
  const onAgentCreated = async ({ agent }) => {
    if (!agent || typeof agent !== 'object') return { action: 'ignore' }

    // Scope to easydev preset when host exposes agentPresets.composedPreset
    try {
      const presets = getService(ctx, 'agentPresets')
      if (presets && typeof presets.composedPreset === 'function' && agent.ctx) {
        const activePreset = presets.composedPreset(agent.ctx)
        if (activePreset && activePreset !== presetId) {
          return { action: 'ignore', reason: `different preset (${activePreset})` }
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`easydev role-delegation: composedPreset probe failed, continuing fail-closed: ${error instanceof Error ? error.message : String(error)}`)
    }

    let classification
    try {
      classification = classifySession(agent)
    } catch (error) {
      const reason = `session classification failed: ${error instanceof Error ? error.message : String(error)}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (classification.kind === 'main' || classification.kind === 'user_fork_root') {
      return { action: 'allow', kind: classification.kind }
    }

    if (classification.childIdMismatch) {
      const reason = `managed subagent descriptor childId (${classification.childId}) does not match session id (${agent?.session?.id ?? agent?.id})`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    const childId = classification.childId
    if (!childId) {
      const reason = 'managed subagent is missing childId in subagent/descriptor'
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    let record
    try {
      record = await getStore().getSubagent(childId)
    } catch (error) {
      const reason = `storage unavailable while verifying subagent ${childId}: ${error instanceof Error ? error.message : String(error)}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    if (!record) {
      const reason = `no role record found in storage for managed subagent ${childId}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    if (record.status === 'aborted') {
      const reason = `subagent ${childId} was aborted`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    // Valid managed subagent: require a known role and restrict tools to the
    // strict intersection of stored allowedTools (when present) and the static
    // role allowlist so tampered or empty records never widen privileges.
    if (typeof record.role !== 'string' || !Object.hasOwn(ROLE_TOOL_ALLOWLISTS, record.role)) {
      const reason = `subagent ${childId} has unknown or invalid role "${String(record.role)}"`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (record.allowedTools !== undefined && record.allowedTools !== null && !Array.isArray(record.allowedTools)) {
      const reason = `subagent ${childId} has invalid allowedTools shape`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    const roleAllow = ROLE_TOOL_ALLOWLISTS[record.role]
    const roleAllowSet = new Set(roleAllow)
    const allow = Array.isArray(record.allowedTools)
      ? record.allowedTools.filter(tool => typeof tool === 'string' && roleAllowSet.has(tool))
      : roleAllow

    try {
      agent.ctx.tools.restrict({ allow: [...allow] })
    } catch (error) {
      const offered = agent.ctx?.tools?.getAll?.(agent)?.map(t => t.name) ?? []
      const subset = allow.filter(tool => offered.includes(tool))
      if (subset.length === 0) {
        const reason = `failed to apply tools.restrict for role ${record.role}: ${error instanceof Error ? error.message : String(error)}`
        lockDownSubagent(agent, reason)
        throw new Error(`easydev fail-closed: ${reason}`)
      }
      try {
        agent.ctx.tools.restrict({ allow: subset })
      } catch (subsetError) {
        const reason = `failed to apply fallback tools.restrict for role ${record.role}: ${subsetError instanceof Error ? subsetError.message : String(subsetError)}`
        lockDownSubagent(agent, reason)
        throw new Error(`easydev fail-closed: ${reason}`)
      }
    }

    const writeSetCheck = normalizeStoredWriteSet(record.writeSet)
    if (!writeSetCheck.ok) {
      const reason = `subagent ${childId} has ${writeSetCheck.reason}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (
      record.writeSetCwd !== undefined
      && record.writeSetCwd !== null
      && (typeof record.writeSetCwd !== 'string' || record.writeSetCwd.trim().length === 0)
    ) {
      const reason = `subagent ${childId} has invalid stored writeSetCwd`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (record.role === 'dev' && writeSetCheck.paths !== null) {
      const writeSet = writeSetCheck.paths
      const storedWriteSetCwd = typeof record.writeSetCwd === 'string' && record.writeSetCwd.trim().length > 0
        ? record.writeSetCwd.trim()
        : null
      if (typeof agent.ctx?.on !== 'function') {
        const reason = `cannot enforce writeSet for dev subagent ${childId}: ctx.on is not available`
        lockDownSubagent(agent, reason)
        throw new Error(`easydev fail-closed: ${reason}`)
      }
      const prevDisposer = writeSetDisposers.get(agent)
      if (typeof prevDisposer === 'function') {
        writeSetDisposers.delete(agent)
        try { prevDisposer() } catch {}
      }
      const warnedEscapedEntries = new Set()
      let disposer
      try {
        disposer = agent.ctx.on('tools/pre-execute', async (exec, next) => {
          if (!WRITE_TOOLS.has(exec?.name)) return next()
          const args = isRecord(exec?.arguments) ? exec.arguments : {}
          const rawPath = args.file_path
          if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
            return {
              kind: 'deny',
              reason: formatWriteSetDenyReason('<missing file_path>', writeSet),
            }
          }
          try {
            const execCwd = exec?.agent?.session?.header?.cwd
            const runtimeCwd = typeof execCwd === 'string' && execCwd.length > 0 ? execCwd : cwdOf({ agent })
            const execCwdReal = resolveRealWithTail(runtimeCwd)
            const baseCwdReal = storedWriteSetCwd ? resolveRealWithTail(storedWriteSetCwd) : execCwdReal
            const allowedReal = new Set()
            for (const entry of writeSet) {
              const entryReal = resolveRealWithTail(entry, { baseDir: baseCwdReal })
              if (entryReal && isStrictlyInside(baseCwdReal, entryReal, { allowSame: false })) {
                allowedReal.add(entryReal)
              } else if (!warnedEscapedEntries.has(entry)) {
                warnedEscapedEntries.add(entry)
                ctx.logger?.warn?.(`easydev role-delegation: ignoring stored writeSet entry "${entry}" for subagent ${childId} because it escapes writeSet base cwd`)
              }
            }
            const targetReal = resolveRealWithTail(rawPath.trim(), { baseDir: execCwdReal })
            if (!targetReal || !isStrictlyInside(baseCwdReal, targetReal, { allowSame: false })) {
              return { kind: 'deny', reason: formatWriteSetDenyReason(rawPath.trim(), writeSet) }
            }
            if (!allowedReal.has(targetReal)) {
              const relPosix = relative(baseCwdReal, targetReal).split(sep).join('/')
              return { kind: 'deny', reason: formatWriteSetDenyReason(relPosix, writeSet) }
            }
            return next()
          } catch {
            return { kind: 'deny', reason: formatWriteSetDenyReason(rawPath.trim(), writeSet) }
          }
        })
      } catch (error) {
        const reason = `failed to register writeSet pre-execute guard for dev subagent ${childId}: ${error instanceof Error ? error.message : String(error)}`
        lockDownSubagent(agent, reason)
        throw new Error(`easydev fail-closed: ${reason}`)
      }
      if (typeof disposer === 'function') {
        writeSetDisposers.set(agent, disposer)
        agent.ctx?.effect?.(() => () => {
          if (writeSetDisposers.get(agent) === disposer) {
            writeSetDisposers.delete(agent)
            try { disposer() } catch {}
          }
        })
      }
    }

    return { action: 'restricted', childId, role: record.role, allow }
  }

  /**
   * Dispatch a `dsh_subagent` role delegation (parent delivery, immediate return).
   */
  const dispatch = async (agent, role, roleCfg, args, signal = null, onHandleRegistered = null, extra = {}) => {
    if (!CONFIG_ROLES.includes(role)) {
      return makeToolError(`Unknown EasyDev role: ${String(role)}`, 'INVALID_ROLE')
    }
    const subagents = getService(ctx, 'subagents')
    if (!subagents || typeof subagents.startActivation !== 'function') {
      return makeToolError('DSH subagents service is unavailable', 'SUBAGENTS_UNAVAILABLE')
    }

    // 1. Pre-check Host subagentModelSelection allowlist
    const allowCheck = await getEasyDevService().validateDshModelAllowlist(roleCfg.provider, roleCfg.model)
    if (!allowCheck.ok) {
      return makeToolError(allowCheck.reason, 'MODEL_NOT_AUTHORIZED')
    }

    const store = getStore()
    const allowedTools = [...ROLE_TOOL_ALLOWLISTS[role]]
    const roleSlug = roleSlugFor(role)
    const model = roleModelOf(roleCfg)
    const childId = `easydev-${roleSlug}-${randomUUID()}`
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    const requestedName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : null
    if (requestedName !== null && (!/^[a-z][a-z0-9-]{0,31}$/u.test(requestedName) || requestedName === 'lead')) {
      return makeToolError('name must be 1-32 lower-case letters, digits or hyphens, starting with a letter, and must not be "lead"', 'INVALID_ARGS')
    }
    const agentName = requestedName ?? `${roleSlug}-${childId.slice(-6)}`
    const label = typeof args?.description === 'string' && args.description.trim()
      ? args.description.trim()
      : `EasyDev ${role}`
    const rawPromptText = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!rawPromptText.trim()) {
      return makeToolError(`${roleToolLabel(role)} requires a non-empty prompt`, 'INVALID_ARGS')
    }
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) {
      return makeToolError(scope.reason, scope.code)
    }
    const specRef = scope.specRef
    const reviewDiff = REVIEW_ROLES.has(role) ? (extra?.reviewDiff ?? null) : null
    const header = REVIEW_ROLES.has(role)
      ? `${specRef === '' ? '' : specRefBriefHeader(specRef, 'review')}${reviewDiffBriefHeader(reviewDiff, { runner: 'dsh' })}`
      : (role === 'dev' ? specRefBriefHeader(specRef, 'dev', scope.writeSet) : '')
    const promptText = header === '' ? rawPromptText : `${header}${rawPromptText}`

    let resolvedCwd = scope.cwd
    try { resolvedCwd = resolveRealWithTail(scope.cwd) ?? scope.cwd } catch { resolvedCwd = scope.cwd }
    const writeSetCwd = scope.writeSet ? resolvedCwd : null

    // 2. Pre-allocate & persist childId BEFORE startActivation (fail-closed if storage fails)
    let activation
    let effectiveChildId = childId
    startingChildIds.add(childId)
    try {
      try {
        await store.reserveSubagent({
          childId,
          parentSessionId,
          role,
          name: agentName,
          cwd: resolvedCwd,
          runner: 'dsh_subagent',
          model,
          allowedTools,
          writeSet: scope.writeSet,
          writeSetCwd,
          ...(scope.todoId ? { todoId: scope.todoId } : {}),
          preDevSnapshot: extra?.preDevSnapshot ?? null,
        })
      } catch (error) {
        return makeToolError(
          `Failed to persist role record before starting subagent: ${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }

      // 3. Start activation with delivery: "parent", do NOT await activation.result.
      try {
        const agentOptions = buildDshAgentOptions(roleCfg)
        const activationSignal = signal ?? new AbortController().signal
        activation = await subagents.startActivation({
          provider: 'spawn',
          agentPreset: presetId,
          childId,
          name: agentName,
          label,
          prompt: [{ type: 'text', text: promptText }],
          parent: agent,
          delivery: 'parent',
          signal: activationSignal,
          cwd: scope.cwd,
          ...(agentOptions ? { agentOptions } : {}),
        })
      } catch (error) {
        // Roll back handle tables the host may have written via `onSubagentStart`
        // before this failure (idempotent, scoped to this attempt's childId).
        getHandles().delete(childId)
        handleParents.delete(childId)
        handleNames.delete(childId)
        handleDevShards.delete(childId)
        handleBindings.delete(childId)
        activeTurns.delete(childId)
        try { await store.updateSubagentStatus(childId, 'aborted') } catch { /* best-effort rollback */ }
        return makeToolError(
          `Failed to start ${role} subagent: ${error instanceof Error ? error.message : String(error)}`,
          'START_FAILED',
        )
      }

      effectiveChildId = activation?.childId ?? childId
      if (effectiveChildId !== childId) {
        startingChildIds.add(effectiveChildId)
        try {
          await store.reserveSubagent({
            childId: effectiveChildId,
            parentSessionId,
            role,
            name: agentName,
            cwd: resolvedCwd,
            runner: 'dsh_subagent',
            model,
            allowedTools,
            writeSet: scope.writeSet,
            writeSetCwd,
            ...(scope.todoId ? { todoId: scope.todoId } : {}),
          })
          await store.updateSubagentStatus(childId, 'aborted')
        } catch (error) {
          const reason = `failed to reconcile mismatched childId ${effectiveChildId}: ${error instanceof Error ? error.message : String(error)}`
          ctx.logger?.warn?.(`easydev role-delegation: ${reason}`)
          try { await activation?.dispose?.() } catch {}
          try {
            const subagentsSvc = getService(ctx, 'subagents')
            if (subagentsSvc && typeof subagentsSvc.interrupt === 'function') {
              subagentsSvc.interrupt(effectiveChildId, { kind: 'user' })
            }
          } catch {}
          try { await store.updateSubagentStatus(childId, 'aborted') } catch {}
          return makeToolError(reason, 'CHILD_ID_MISMATCH')
        }
      }
      const handlesMap = getHandles()
      handlesMap.set(effectiveChildId, activation)
    } finally {
      startingChildIds.delete(childId)
      if (effectiveChildId !== childId) startingChildIds.delete(effectiveChildId)
    }
    if (typeof parentSessionId === 'string' && parentSessionId.length > 0) {
      handleParents.set(effectiveChildId, parentSessionId)
    }
    handleNames.set(effectiveChildId, agentName)
    const concreteBinding = { provider: roleCfg?.provider ?? '', model: roleCfg?.model ?? '' }
    handleBindings.set(effectiveChildId, concreteBinding)
    if (role === 'dev') {
      handleDevShards.set(effectiveChildId, {
        id: effectiveChildId,
        writeSet: Array.isArray(scope.writeSet) && scope.writeSet.length > 0 ? scope.writeSet : null,
        cwd: writeSetCwd ?? resolvedCwd,
      })
    }
    onHandleRegistered?.()

    if (activation?.result && typeof activation.result.then === 'function') {
      activeTurns.set(effectiveChildId, { ...concreteBinding, role })
      activation.result.then(
        async childResult => {
          const detail = extractDshFailureDetail(childResult)
          const stopReason = detail.stopReason
          const finalStatus = stopReason === undefined || stopReason === 'completed' ? 'completed' : 'failed'
          reportTurnSettledOnce(
            effectiveChildId,
            'activation.result',
            { status: finalStatus, stopReason, errorCode: detail.errorCode, errorMessage: detail.errorMessage },
            childResult,
          )
          try {
            await store.updateSubagentStatus(effectiveChildId, finalStatus, {
              ...(stopReason && stopReason !== 'completed' ? { stopReason } : {}),
              ...(finalStatus === 'failed' && detail.errorCode ? { errorCode: detail.errorCode } : {}),
            })
          } catch {} finally {
            getHandles().delete(effectiveChildId)
            handleParents.delete(effectiveChildId)
            handleDevShards.delete(effectiveChildId)
            handleNames.delete(effectiveChildId)
            handleBindings.delete(effectiveChildId)
          }
        },
        async rejectedError => {
          const detail = extractDshFailureDetail(null, rejectedError)
          reportTurnSettledOnce(
            effectiveChildId,
            'activation.result.reject',
            { status: 'failed', stopReason: detail.stopReason ?? 'error', errorCode: detail.errorCode, errorMessage: detail.errorMessage },
            rejectedError,
          )
          try {
            await store.updateSubagentStatus(effectiveChildId, 'failed', {
              ...(detail.errorCode ? { errorCode: detail.errorCode } : {}),
            })
          } catch {} finally {
            getHandles().delete(effectiveChildId)
            handleParents.delete(effectiveChildId)
            handleDevShards.delete(effectiveChildId)
            handleNames.delete(effectiveChildId)
            handleBindings.delete(effectiveChildId)
          }
        },
      )
    } else {
      // Without a settlement promise a handle would occupy a shard slot forever.
      // Settlement unknown: write failed before releasing handles so concurrent reads never flicker.
      try {
        await store.updateSubagentStatus(effectiveChildId, 'failed')
      } catch {} finally {
        getHandles().delete(effectiveChildId)
        handleParents.delete(effectiveChildId)
        handleDevShards.delete(effectiveChildId)
        handleNames.delete(effectiveChildId)
        handleBindings.delete(effectiveChildId)
      }
    }

    store.runLazyGc().catch(() => {})

    const reviewDiffSummary = reviewDiff
      ? {
          baseRef: reviewDiff.baseRef,
          baseSource: reviewDiff.baseSource,
          mode: reviewDiff.mode,
          diffBytes: reviewDiff.diffBytes ?? 0,
          truncated: reviewDiff.truncated === true,
          ...(reviewDiff.diffPath ? { diffPath: reviewDiff.diffPath } : {}),
        }
      : null

    return makeJsonToolResult({
      childId: effectiveChildId,
      agentId: agentName,
      name: agentName,
      role,
      runner: 'dsh_subagent',
      model,
      ...(extra?.preDevSnapshot ? { preDevSnapshot: extra.preDevSnapshot } : {}),
      ...(reviewDiffSummary ? { reviewDiff: reviewDiffSummary } : {}),
      ...(role === 'dev'
        ? { nextRequiredStep: 'delegate_review(stage:"dev")' }
        : (role === 'design' ? { nextRequiredStep: 'delegate_review(stage:"design")' } : {})),
    })
  }

  /**
   * Count this parent session's active DSH subagent shards. Handles whose
   * parent is not cached yet are reconciled from their store record, and the
   * resolved owner is cached so later counts avoid the storage round trip.
   */
  const countActive = async parentSessionId => {
    const store = getStore()
    const handlesMap = getHandles()
    let activeDsh = 0
    const unknownChildIds = []
    for (const childId of handlesMap.keys()) {
      const owner = handleParents.get(childId)
      if (owner === undefined) {
        unknownChildIds.push(childId)
      } else if (owner === parentSessionId) {
        activeDsh++
      }
    }
    if (unknownChildIds.length > 0) {
      const records = await Promise.all(unknownChildIds.map(id => store.getSubagent(id)))
      for (let i = 0; i < unknownChildIds.length; i++) {
        const record = records[i]
        const owner = record?.parentSessionId ?? null
        if (owner && handlesMap.has(unknownChildIds[i])) {
          handleParents.set(unknownChildIds[i], owner)
          if (typeof record?.name === 'string' && record.name.length > 0) {
            handleNames.set(unknownChildIds[i], record.name)
          }
          if (record?.role === 'dev') {
            const devCwd = record.writeSetCwd ?? record.cwd ?? null
            const devWs = Array.isArray(record.writeSet) && record.writeSet.length > 0 ? record.writeSet : null
            handleDevShards.set(unknownChildIds[i], { id: unknownChildIds[i], writeSet: devWs, cwd: devCwd })
          }
        }
        if (owner === parentSessionId) activeDsh++
      }
    }
    return activeDsh
  }

  /**
   * All active `dev` shards (both scoped and unrestricted `writeSet: null`)
   * owned by `parentSessionId`, reconciling untracked handles from storage.
   */
  const listActiveDevShards = async parentSessionId => {
    const store = getStore()
    const handlesMap = getHandles()
    const out = []
    const unknownChildIds = []
    for (const childId of handlesMap.keys()) {
      const owner = handleParents.get(childId)
      if (owner === undefined) {
        unknownChildIds.push(childId)
      } else if (owner === parentSessionId) {
        const entry = handleDevShards.get(childId)
        if (entry) out.push(entry)
      }
    }
    if (unknownChildIds.length > 0) {
      const records = await Promise.all(unknownChildIds.map(id => store.getSubagent(id)))
      for (let i = 0; i < unknownChildIds.length; i++) {
        const record = records[i]
        const owner = record?.parentSessionId ?? null
        if (owner && handlesMap.has(unknownChildIds[i])) {
          handleParents.set(unknownChildIds[i], owner)
          if (typeof record?.name === 'string' && record.name.length > 0) {
            handleNames.set(unknownChildIds[i], record.name)
          }
          if (record?.role === 'dev') {
            const devCwd = record.writeSetCwd ?? record.cwd ?? null
            const devWs = Array.isArray(record.writeSet) && record.writeSet.length > 0 ? record.writeSet : null
            const entry = { id: unknownChildIds[i], writeSet: devWs, cwd: devCwd }
            handleDevShards.set(unknownChildIds[i], entry)
            if (owner === parentSessionId) out.push(entry)
          }
        }
      }
    }
    return out
  }

  const listActiveWriteSets = async parentSessionId => {
    const entries = await listActiveDevShards(parentSessionId)
    return entries.filter(e => Array.isArray(e.writeSet) && e.writeSet.length > 0 && Boolean(e.cwd))
  }

  const childIdFromEvent = payload => {
    const raw = payload?.childId ?? payload?.sessionId ?? payload?.agent?.session?.id ?? payload?.agent?.id ?? null
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
  }

  /**
   * Lifecycle hook for `subagent/start`: re-registers handles on cold resume
   * (via send_message, browser UI, or any host wake path) so slot counts and
   * parallel dev writeSet checks stay accurate.
   */
  const onSubagentStart = async payload => {
    const childId = childIdFromEvent(payload)
    if (!childId) return
    const handlesMap = getHandles()
    if (handlesMap.has(childId)) return
    let record
    try {
      record = await getStore().getSubagent(childId)
    } catch {
      return
    }
    if (!record || record.status === 'aborted') return
    handlesMap.set(childId, { childId, resumed: true })
    if (typeof record.parentSessionId === 'string' && record.parentSessionId.length > 0) {
      handleParents.set(childId, record.parentSessionId)
    }
    if (typeof record.name === 'string' && record.name.length > 0) {
      handleNames.set(childId, record.name)
    }
    const binding = handleBindings.get(childId) ?? parseBindingFromRecord(record)
    if (binding.provider || binding.model) handleBindings.set(childId, binding)
    if (!activeTurns.has(childId)) {
      activeTurns.set(childId, { ...binding, role: record.role ?? '' })
    }
    if (record.role === 'dev') {
      handleDevShards.set(childId, {
        id: childId,
        writeSet: Array.isArray(record.writeSet) && record.writeSet.length > 0 ? record.writeSet : null,
        cwd: record.writeSetCwd ?? record.cwd ?? null,
      })
    }
    if (record.status !== 'active') {
      try { await getStore().updateSubagentStatus(childId, 'active') } catch { /* best-effort */ }
    }
  }

  /**
   * Lifecycle hook for `subagent/end`: idempotently releases handles and dev
   * shard tracking when a cold-resumed (or initially spawned) subagent ends.
   */
  const onSubagentEnd = async payload => {
    const childId = childIdFromEvent(payload)
    if (!childId) return
    const detail = extractDshFailureDetail(payload)
    const stopReason = detail.stopReason
    const finalStatus = stopReason === undefined || stopReason === 'completed' ? 'completed' : 'failed'
    reportTurnSettledOnce(
      childId,
      'subagent/end',
      { status: finalStatus, stopReason, errorCode: detail.errorCode, errorMessage: detail.errorMessage },
      payload,
    )
    getHandles().delete(childId)
    handleParents.delete(childId)
    handleDevShards.delete(childId)
    handleNames.delete(childId)
    handleBindings.delete(childId)
    try {
      const record = await getStore().getSubagent(childId)
      if (record && record.status === 'active') {
        await getStore().updateSubagentStatus(childId, finalStatus, {
          ...(stopReason && stopReason !== 'completed' ? { stopReason } : {}),
          ...(finalStatus === 'failed' && detail.errorCode ? { errorCode: detail.errorCode } : {}),
        })
      }
    } catch { /* best-effort */ }
  }

  /**
   * Resolve a DSH `send_message` target (`agent` name or childId) for a parent
   * session so `unified-control.js` can pre-reserve a shard slot and check dev
   * writeSet overlap before a settled subagent is cold-resumed.
   */
  const resolveSubagentForSendMessage = async (parentSessionId, agentRef) => {
    if (typeof agentRef !== 'string' || agentRef.trim().length === 0) return { matched: false }
    const ref = agentRef.trim()
    const handlesMap = getHandles()
    if (handlesMap.has(ref) && handleParents.get(ref) === parentSessionId) {
      return { matched: true, active: true, childId: ref }
    }
    for (const childId of handlesMap.keys()) {
      if (handleParents.get(childId) === parentSessionId && handleNames.get(childId) === ref) {
        return { matched: true, active: true, childId }
      }
    }
    let records
    try {
      records = await getStore().listSubagentsByParent(parentSessionId)
    } catch {
      return { matched: false }
    }
    let best = null
    for (const rec of (records ?? [])) {
      if (!rec || rec.status === 'aborted') continue
      if (rec.childId !== ref && rec.name !== ref) continue
      if (!best || (rec.createdAt ?? 0) > (best.createdAt ?? 0)) best = rec
    }
    if (!best) return { matched: false }
    return {
      matched: true,
      active: handlesMap.has(best.childId),
      childId: best.childId,
      role: best.role ?? null,
      writeSet: Array.isArray(best.writeSet) && best.writeSet.length > 0 ? best.writeSet : null,
      cwd: best.writeSetCwd ?? best.cwd ?? null,
    }
  }

  return {
    onAgentCreated,
    onSubagentStart,
    onSubagentEnd,
    dispatch,
    countActive,
    listActiveDevShards,
    listActiveWriteSets,
    resolveSubagentForSendMessage,
    getStartingChildIds: () => new Set(startingChildIds),
  }
}
