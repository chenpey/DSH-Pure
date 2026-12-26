/**
 * DSH-Pure role delegation, `subagent/descriptor` truth-table enforcement,
 * and tool registration (`plugin/role-delegation.js`).
 *
 * The trusted Host `pureagy` runner lives in `plugin/lib/pureagy-runner.js`;
 * its helpers remain re-exported from this module for backwards compatibility.
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { CONFIG_ROLES, DEFAULT_MAX_ACTIVE_SHARDS, REVIEW_STAGE_ROLES, ROLES } from './config.js'
import { getService } from './ctx-service.js'
import { TERMINAL_PUREAGY_STATUSES } from './state-store.js'
import { isStrictlyInside, resolveRealWithTail } from './lib/shared.js'
import { classifySession } from './lib/session-classifier.js'
import {
  compactPureagyFinalJson,
  createPureagyRunner,
  formatGoTimeoutSeconds,
  isValidStructuredSuccess,
  mapFinalStatusToRunStatus,
  normalizeSpecRef,
  readPureagyFinalStatus,
  specRefBriefHeader,
  validateControlledRunDir,
} from './lib/pureagy-runner.js'

export {
  compactPureagyFinalJson,
  formatGoTimeoutSeconds,
  isValidStructuredSuccess,
  mapFinalStatusToRunStatus,
  validateControlledRunDir,
}

export const name = 'dsh-pure-role-delegation'
// Cordis inject is a service-key array; agentPresets/subagents are optional
// and resolved through ctx.get() at call time.
export const inject = ['tools', 'pureConfig', 'pureStateStore', 'pureService']

const REVIEW_ALLOWLIST = Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill'])
const REVIEW_ROLES = new Set(['review', 'designReview', 'standaloneReview'])
export { DEFAULT_MAX_ACTIVE_SHARDS }

export const ROLE_TOOL_ALLOWLISTS = Object.freeze({
  scout: Object.freeze(['read', 'glob', 'grep']),
  design: Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill']),
  dev: Object.freeze(['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'bash', 'skill']),
  review: REVIEW_ALLOWLIST,
  // designReview / standaloneReview are review model profiles selected by
  // `delegate_review` stage="design" / omitted-or-"standalone".
  designReview: REVIEW_ALLOWLIST,
  standaloneReview: REVIEW_ALLOWLIST,
  research: Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill', 'web_search', 'web_fetch']),
})

// Single role metadata table: childId slug and model-facing label per profile.
const ROLE_META = Object.freeze({
  designReview: Object.freeze({ slug: 'design-review', label: 'delegate_review (stage="design")' }),
  standaloneReview: Object.freeze({ slug: 'standalone-review', label: 'delegate_review (standalone)' }),
})

function roleSlugFor(role) {
  return ROLE_META[role]?.slug ?? role
}

function roleToolLabel(role) {
  return ROLE_META[role]?.label ?? `delegate_${role}`
}

/**
 * Resolve a delegation call to its configured model profile.
 * `delegate_review` keeps its single tool surface and selects `designReview`
 * (stage "design"), `review` (stage "dev") or `standaloneReview` (stage
 * omitted / "standalone").
 */
export function resolveRoleForArgs(role, args) {
  if (role === 'designReview' || role === 'standaloneReview') return { ok: true, role }
  if (role === 'review') {
    const stage = args?.stage
    if (stage === undefined || stage === null || stage === '') return { ok: true, role: REVIEW_STAGE_ROLES.standalone }
    if (stage === 'design' || stage === 'dev' || stage === 'standalone') return { ok: true, role: REVIEW_STAGE_ROLES[stage] }
    return { ok: false, unknown: false, reason: 'delegate_review stage must be "design", "dev" or "standalone"' }
  }
  if (ROLES.includes(role)) return { ok: true, role }
  return { ok: false, unknown: true, reason: `Unknown DSH-Pure role: ${String(role)}` }
}

const ROLE_TOOL_NAMES = Object.freeze({
  scout: 'delegate_scout',
  design: 'delegate_design',
  dev: 'delegate_dev',
  review: 'delegate_review',
  research: 'delegate_research',
})

function makeToolError(message, code = 'DELEGATION_ERROR') {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'DshPureDelegationError', code } },
  }
}

function makeJsonToolResult(payload) {
  return {
    isError: false,
    value: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  }
}

/**
 * Validate an optional workspace-relative `cwd` against the active session
 * workspace. Shared by the pureagy Host Runner and dsh_subagent delegation so
 * the tool schema and both runners agree on the same boundary.
 */
function resolveWorkspaceCwd(agent, rawCwd) {
  const sessionCwd = agent?.session?.header?.cwd
  if (rawCwd === undefined || rawCwd === null) {
    return { ok: true, cwd: typeof sessionCwd === 'string' && sessionCwd.trim().length > 0 ? sessionCwd : process.cwd() }
  }
  if (typeof sessionCwd !== 'string' || sessionCwd.trim().length === 0) {
    return { ok: false, reason: 'Session workspace cwd is unavailable for an explicit cwd override' }
  }
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    return { ok: false, reason: 'cwd must be a non-empty workspace-relative path' }
  }
  try {
    const sessionReal = resolveRealWithTail(sessionCwd)
    const requestedReal = resolveRealWithTail(resolve(sessionCwd, rawCwd.trim()))
    if (!isStrictlyInside(sessionReal, requestedReal, { allowSame: true })) {
      return { ok: false, reason: 'Requested cwd escapes active session workspace' }
    }
    return { ok: true, cwd: requestedReal }
  } catch (error) {
    return { ok: false, reason: `Invalid cwd: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * Validate an optional `writeSet` (authorized workspace-relative writable file
 * paths for `delegate_dev`) once at the tool boundary so prompt headers carry
 * canonical, single-line workspace-confined paths.
 */
const WRITE_SET_MAX_ITEMS = 64
const WRITE_SET_PATH_MAX_CHARS = 256
const UNSAFE_PATH_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/u

function resolveWriteSet(workspaceCwd, rawWriteSet) {
  if (rawWriteSet === undefined || rawWriteSet === null) {
    return { ok: true, paths: null }
  }
  if (!Array.isArray(rawWriteSet) || rawWriteSet.length === 0 || rawWriteSet.length > WRITE_SET_MAX_ITEMS) {
    return { ok: false, reason: `writeSet must be a non-empty array of 1..${WRITE_SET_MAX_ITEMS} workspace-relative file paths` }
  }
  let workspaceReal
  try {
    workspaceReal = resolveRealWithTail(workspaceCwd)
  } catch (error) {
    return { ok: false, reason: `Invalid workspace cwd for writeSet: ${error instanceof Error ? error.message : String(error)}` }
  }
  const seen = new Set()
  const paths = []
  for (const item of rawWriteSet) {
    if (typeof item !== 'string' || UNSAFE_PATH_CONTROL_RE.test(item)) {
      return { ok: false, reason: 'writeSet entries must be single-line strings without control characters' }
    }
    const trimmed = item.trim()
    if (!trimmed || item.length > WRITE_SET_PATH_MAX_CHARS || isAbsolute(trimmed)) {
      return { ok: false, reason: `writeSet entries must be non-empty workspace-relative paths (<= ${WRITE_SET_PATH_MAX_CHARS} chars)` }
    }
    let targetReal
    try {
      targetReal = resolveRealWithTail(resolve(workspaceReal, trimmed))
    } catch (error) {
      return { ok: false, reason: `Invalid writeSet path: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (targetReal === workspaceReal) {
      return { ok: false, reason: 'writeSet path must point inside active session workspace (not workspace root)' }
    }
    if (!isStrictlyInside(workspaceReal, targetReal, { allowSame: false })) {
      return { ok: false, reason: 'writeSet path escapes active session workspace' }
    }
    const rel = relative(workspaceReal, targetReal).split(sep).join('/')
    if (!seen.has(rel)) {
      seen.add(rel)
      paths.push(rel)
    }
  }
  return { ok: true, paths }
}

/**
 * Model descriptor for a role, recorded in `pureStateStore` and echoed in the
 * delegation tool result so `pure-audit` can report which models a session
 * actually delegated to (the only authoritative source for that report).
 */
function roleModelOf(roleCfg) {
  if (roleCfg?.runner === 'pureagy') return roleCfg.model || ''
  if (roleCfg?.provider === 'inherit' && roleCfg?.model === 'inherit') return 'inherit'
  return `${roleCfg?.provider ?? ''}/${roleCfg?.model ?? ''}`
}

/**
 * Map DSH-Pure's discriminated role config onto the DSH 0.3.0-rc.5
 * `startActivation({ agentOptions })` contract. Inherit fields are omitted so
 * the Host merges them over the parent's current route.
 */
function buildDshAgentOptions(roleCfg) {
  const hasEffort = Boolean(roleCfg.reasoningEffort && roleCfg.reasoningEffort !== 'inherit')
  if (roleCfg.provider === 'inherit' && roleCfg.model === 'inherit' && !hasEffort) return undefined
  return {
    ...(roleCfg.provider !== 'inherit' ? { provider: roleCfg.provider } : {}),
    ...(roleCfg.model !== 'inherit' ? { model: roleCfg.model } : {}),
    ...(hasEffort ? { reasoningEffort: roleCfg.reasoningEffort } : {}),
  }
}

// DSH 0.3.0-rc.5 `tools.register()` requires a ToolDefinition with a mandatory
// `output: { schema, render }`; tool bodies return the canonical value and
// throw on failure (the Host materializes the isError envelope).
const PURE_TOOL_OUTPUT_SCHEMA = Object.freeze({ type: 'object' })
function renderPureToolOutput(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}
function canonicalToolValue(result) {
  if (result?.isError) {
    const info = result.error?.info
    const message = result.error?.message ?? 'dsh-pure tool failed'
    const error = new Error(info?.code ? `[${info.code}] ${message}` : message)
    if (info?.code) error.code = info.code
    throw error
  }
  return result?.value ?? null
}

export function createRoleDelegation(ctx, internals = {}) {
  let handles = internals.activeHandles ?? null
  const now = internals.now ?? (() => Date.now())
  const presetId = internals.presetId ?? 'dsh-pure'
  const maxActiveShardsOverride = internals.maxActiveShards ?? null
  if (maxActiveShardsOverride !== null
    && (!Number.isInteger(maxActiveShardsOverride) || maxActiveShardsOverride < 1 || maxActiveShardsOverride > 20)) {
    throw new Error(`dsh-pure role-delegation: maxActiveShards must be an integer in 1..20, got ${String(maxActiveShardsOverride)}`)
  }
  const handleParents = new Map()
  const pendingDispatches = new Map()
  const dispatchLocks = new Map()

  const withDispatchLock = (sessionId, fn) => {
    const prev = dispatchLocks.get(sessionId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const release = () => {
      if (dispatchLocks.get(sessionId) === cleanup) dispatchLocks.delete(sessionId)
    }
    const cleanup = run.then(release, release)
    dispatchLocks.set(sessionId, cleanup)
    return run
  }

  const getStore = () => {
    const store = getService(ctx, 'pureStateStore')
    if (!store) throw new Error('dsh-pure role-delegation: pureStateStore is unavailable (fail-closed)')
    return store
  }

  // Share the per-store handle map owned by `pureStateStore`; never a module
  // singleton, so overlapping plugin instances/reloads cannot clear each other.
  const getHandles = () => {
    if (handles) return handles
    const store = getStore()
    if (!(store.activeHandles instanceof Map)) store.activeHandles = new Map()
    handles = store.activeHandles
    return handles
  }

  const getConfig = () => {
    const cfg = getService(ctx, 'pureConfig')
    if (!cfg) throw new Error('dsh-pure role-delegation: pureConfig is unavailable')
    return cfg
  }

  const getPureService = () => {
    const svc = getService(ctx, 'pureService')
    if (!svc) throw new Error('dsh-pure role-delegation: pureService is unavailable')
    return svc
  }

  const makePureagyRunner = (onRunReserved = null) => createPureagyRunner({
    ctx,
    getStore,
    pureagyRoot: internals.pureagyRoot,
    agyRunnerPath: internals.agyRunnerPath,
    pythonBin: internals.pythonBin,
    spawnRunner: internals.spawnRunner,
    now: internals.now,
    startingGraceMs: internals.startingGraceMs,
    resolveWorkspaceCwd,
    roleModelOf,
    roleToolLabel,
    makeToolError,
    makeJsonToolResult,
    reviewRoles: REVIEW_ROLES,
    onRunReserved,
  })
  const pureagy = makePureagyRunner()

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
      ctx.logger?.warn?.(`dsh-pure role-delegation: lockdown layer 1 restrict({ allow: [] }) failed for subagent ${agent?.id}: ${error instanceof Error ? error.message : String(error)} (reason: ${reason})`)
      try {
        if (typeof restrict !== 'function') throw new Error('tools.restrict is not available')
        const visible = agent.ctx?.tools?.getAll?.(agent)?.map(t => t.name) ?? []
        if (visible.length > 0) restrict.call(agent.ctx.tools, { deny: visible })
      } catch (denyError) {
        denyFailed = true
        ctx.logger?.warn?.(`dsh-pure role-delegation: lockdown layer 2 restrict({ deny }) failed for subagent ${agent?.id}: ${denyError instanceof Error ? denyError.message : String(denyError)} (reason: ${reason})`)
      }
    }
    try {
      if (typeof on !== 'function') throw new Error('ctx.on is not available')
      on.call(agent.ctx, 'tools/pre-execute', async () => ({
        kind: 'deny',
        reason: `dsh-pure fail-closed: ${reason}`,
      }))
    } catch (error) {
      hookFailed = true
      ctx.logger?.warn?.(`dsh-pure role-delegation: lockdown layer 3 tools/pre-execute hook failed for subagent ${agent?.id}: ${error instanceof Error ? error.message : String(error)} (reason: ${reason})`)
    }
    if (allowFailed && denyFailed && hookFailed) {
      ctx.logger?.warn?.(`dsh-pure role-delegation: all three lockdown layers failed for subagent ${agent?.id} (reason: ${reason}); subagent may remain unlocked`)
    }
  }

  /**
   * Handle `agent/created` serially before step 1 using the single truth table.
   */
  const onAgentCreated = async ({ agent }) => {
    if (!agent || typeof agent !== 'object') return { action: 'ignore' }

    // Scope to dsh-pure preset when host exposes agentPresets.composedPreset
    try {
      const presets = getService(ctx, 'agentPresets')
      if (presets && typeof presets.composedPreset === 'function' && agent.ctx) {
        const activePreset = presets.composedPreset(agent.ctx)
        if (activePreset && activePreset !== presetId) {
          return { action: 'ignore', reason: `different preset (${activePreset})` }
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure role-delegation: composedPreset probe failed, continuing fail-closed: ${error instanceof Error ? error.message : String(error)}`)
    }

    let classification
    try {
      classification = classifySession(agent)
    } catch (error) {
      const reason = `session classification failed: ${error instanceof Error ? error.message : String(error)}`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }
    if (classification.kind === 'main' || classification.kind === 'user_fork_root') {
      return { action: 'allow', kind: classification.kind }
    }

    if (classification.childIdMismatch) {
      const reason = `managed subagent descriptor childId (${classification.childId}) does not match session id (${agent?.session?.id ?? agent?.id})`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }

    const childId = classification.childId
    if (!childId) {
      const reason = 'managed subagent is missing childId in subagent/descriptor'
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }

    let record
    try {
      record = await getStore().getSubagent(childId)
    } catch (error) {
      const reason = `storage unavailable while verifying subagent ${childId}: ${error instanceof Error ? error.message : String(error)}`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }

    if (!record) {
      const reason = `no role record found in storage for managed subagent ${childId}`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }

    if (record.status === 'aborted') {
      const reason = `subagent ${childId} was aborted`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }

    // Valid managed subagent: require a known role and restrict tools to the
    // strict intersection of stored allowedTools (when present) and the static
    // role allowlist so tampered or empty records never widen privileges.
    if (typeof record.role !== 'string' || !Object.hasOwn(ROLE_TOOL_ALLOWLISTS, record.role)) {
      const reason = `subagent ${childId} has unknown or invalid role "${String(record.role)}"`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }
    if (record.allowedTools !== undefined && record.allowedTools !== null && !Array.isArray(record.allowedTools)) {
      const reason = `subagent ${childId} has invalid allowedTools shape`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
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
        throw new Error(`dsh-pure fail-closed: ${reason}`)
      }
      try {
        agent.ctx.tools.restrict({ allow: subset })
      } catch (subsetError) {
        const reason = `failed to apply fallback tools.restrict for role ${record.role}: ${subsetError instanceof Error ? subsetError.message : String(subsetError)}`
        lockDownSubagent(agent, reason)
        throw new Error(`dsh-pure fail-closed: ${reason}`)
      }
    }

    return { action: 'restricted', childId, role: record.role, allow }
  }

  /**
   * Dispatch a `dsh_subagent` role delegation (parent delivery, immediate return).
   */
  const dispatchDshSubagent = async (agent, role, roleCfg, args, signal = null, onHandleRegistered = null) => {
    if (!CONFIG_ROLES.includes(role)) {
      return makeToolError(`Unknown DSH-Pure role: ${String(role)}`, 'INVALID_ROLE')
    }
    const subagents = getService(ctx, 'subagents')
    if (!subagents || typeof subagents.startActivation !== 'function') {
      return makeToolError('DSH subagents service is unavailable', 'SUBAGENTS_UNAVAILABLE')
    }

    // 1. Pre-check Host subagentModelSelection allowlist
    const allowCheck = await getPureService().validateDshModelAllowlist(roleCfg.provider, roleCfg.model)
    if (!allowCheck.ok) {
      return makeToolError(allowCheck.reason, 'MODEL_NOT_AUTHORIZED')
    }

    const store = getStore()
    const allowedTools = [...ROLE_TOOL_ALLOWLISTS[role]]
    const roleSlug = roleSlugFor(role)
    const model = roleModelOf(roleCfg)
    const childId = `pure-${roleSlug}-${randomUUID()}`
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    const requestedName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : null
    if (requestedName !== null && (!/^[a-z][a-z0-9-]{0,31}$/u.test(requestedName) || requestedName === 'lead')) {
      return makeToolError('name must be 1-32 lower-case letters, digits or hyphens, starting with a letter, and must not be "lead"', 'INVALID_ARGS')
    }
    const agentName = requestedName ?? `${roleSlug}-${childId.slice(-6)}`
    const label = typeof args?.description === 'string' && args.description.trim()
      ? args.description.trim()
      : `DSH-Pure ${role}`
    const rawPromptText = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!rawPromptText.trim()) {
      return makeToolError(`${roleToolLabel(role)} requires a non-empty prompt`, 'INVALID_ARGS')
    }
    const cwdResolution = resolveWorkspaceCwd(agent, args?.cwd)
    if (!cwdResolution.ok) {
      return makeToolError(cwdResolution.reason, 'INVALID_CWD')
    }
    const writeSetResolution = role === 'dev' ? resolveWriteSet(cwdResolution.cwd, args?.writeSet) : { ok: true, paths: null }
    if (!writeSetResolution.ok) {
      return makeToolError(writeSetResolution.reason, 'INVALID_ARGS')
    }
    const specRef = (REVIEW_ROLES.has(role) || role === 'dev') ? normalizeSpecRef(args?.specRef) : ''
    const header = REVIEW_ROLES.has(role)
      ? (specRef === '' ? '' : specRefBriefHeader(specRef, 'review'))
      : (role === 'dev' ? specRefBriefHeader(specRef, 'dev', writeSetResolution.paths) : '')
    const promptText = header === '' ? rawPromptText : `${header}${rawPromptText}`

    // 2. Pre-allocate & persist childId BEFORE startActivation (fail-closed if storage fails)
    try {
      await store.reserveSubagent({
        childId,
        parentSessionId,
        role,
        runner: 'dsh_subagent',
        model,
        allowedTools,
      })
    } catch (error) {
      return makeToolError(
        `Failed to persist role record before starting subagent: ${error instanceof Error ? error.message : String(error)}`,
        'STORAGE_ERROR',
      )
    }

    // 3. Start activation with delivery: "parent", do NOT await activation.result.
    let activation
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
        cwd: cwdResolution.cwd,
        ...(agentOptions ? { agentOptions } : {}),
      })
    } catch (error) {
      try { await store.updateSubagentStatus(childId, 'aborted') } catch { /* best-effort rollback */ }
      return makeToolError(
        `Failed to start ${role} subagent: ${error instanceof Error ? error.message : String(error)}`,
        'START_FAILED',
      )
    }

    const effectiveChildId = activation?.childId ?? childId
    if (effectiveChildId !== childId) {
      try {
        await store.reserveSubagent({
          childId: effectiveChildId,
          parentSessionId,
          role,
          runner: 'dsh_subagent',
          model,
          allowedTools,
        })
        await store.updateSubagentStatus(childId, 'aborted')
      } catch (error) {
        const reason = `failed to reconcile mismatched childId ${effectiveChildId}: ${error instanceof Error ? error.message : String(error)}`
        ctx.logger?.warn?.(`dsh-pure role-delegation: ${reason}`)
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
    if (typeof parentSessionId === 'string' && parentSessionId.length > 0) {
      handleParents.set(effectiveChildId, parentSessionId)
    }
    onHandleRegistered?.()

    if (activation?.result && typeof activation.result.then === 'function') {
      activation.result.then(
        async childResult => {
          getHandles().delete(effectiveChildId)
          handleParents.delete(effectiveChildId)
          const stopReason = childResult?.stopReason
          const finalStatus = stopReason === undefined || stopReason === 'completed' ? 'completed' : 'failed'
          try {
            await store.updateSubagentStatus(effectiveChildId, finalStatus, {
              ...(stopReason && stopReason !== 'completed' ? { stopReason } : {}),
            })
          } catch {}
        },
        async () => {
          getHandles().delete(effectiveChildId)
          handleParents.delete(effectiveChildId)
          try { await store.updateSubagentStatus(effectiveChildId, 'failed') } catch {}
        },
      )
    } else {
      // Without a settlement promise a handle would occupy a shard slot forever.
      getHandles().delete(effectiveChildId)
      handleParents.delete(effectiveChildId)
      // Settlement unknown: do not count as a completed review in audit views.
      try { await store.updateSubagentStatus(effectiveChildId, 'failed') } catch {}
    }

    store.runLazyGc().catch(() => {})

    return makeJsonToolResult({
      childId: effectiveChildId,
      name: agentName,
      role,
      runner: 'dsh_subagent',
      model,
      ...(role === 'dev'
        ? { nextRequiredStep: 'delegate_review(stage:"dev")' }
        : (role === 'design' ? { nextRequiredStep: 'delegate_review(stage:"design")' } : {})),
    })
  }

  // Default fallback TTL for legacy non-terminal pureagy records that were
  // persisted without `hardDeadlineAt` (max role timeout 7200s + 30s grace + 60s buffer).
  const LEGACY_PUREAGY_TTL_MS = (7200 + 30 + 60) * 1000

  const countActiveShards = async parentSessionId => {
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
        const owner = records[i]?.parentSessionId ?? null
        if (owner && handlesMap.has(unknownChildIds[i])) handleParents.set(unknownChildIds[i], owner)
        if (owner === parentSessionId) activeDsh++
      }
    }
    const pureagyRuns = await store.listPureagyRunsByParent(parentSessionId)
    const ts = now()
    let activePureagy = 0
    for (const rec of pureagyRuns) {
      if (!rec || TERMINAL_PUREAGY_STATUSES.has(rec.status)) continue
      const hasDeadline = Number.isFinite(rec.hardDeadlineAt)
      const hasCreatedAt = Number.isFinite(rec.createdAt)
      if (!hasDeadline && !hasCreatedAt) {
        // Never assume epoch 0 for legacy records missing both timestamps: only
        // settle if a terminal `final.json` is already on disk, else fail-closed
        // and keep counting the slot as active.
        const settledStatus = readPureagyFinalStatus(rec.runDir)
        if (settledStatus !== null) {
          try { await store.updatePureagyRun(rec.runId, { status: settledStatus }, { onlyIfNonTerminal: true }) } catch {}
          continue
        }
        activePureagy++
        continue
      }
      const deadline = hasDeadline ? rec.hardDeadlineAt : rec.createdAt + LEGACY_PUREAGY_TTL_MS
      if (ts > deadline) {
        // Check `final.json` first so a run that actually succeeded on disk is
        // settled to its true status rather than blindly overwritten as `timed_out`.
        const settledStatus = readPureagyFinalStatus(rec.runDir) ?? 'timed_out'
        try { await store.updatePureagyRun(rec.runId, { status: settledStatus }, { onlyIfNonTerminal: true }) } catch {}
        continue
      }
      activePureagy++
    }
    const pending = pendingDispatches.get(parentSessionId) ?? 0
    return activeDsh + activePureagy + pending
  }

  // `workflow.maxActiveShards` (config default 6) is read on every dispatch so a
  // `.volatile()` config edit takes effect without re-mounting the preset. The
  // `internals.maxActiveShards` override stays for tests/embedders and wins over
  // config; a config value that is not a positive integer fails closed.
  const resolveMaxActiveShards = () => {
    if (maxActiveShardsOverride !== null) return maxActiveShardsOverride
    const cfg = getConfig()
    const configured = typeof cfg.get === 'function' ? cfg.get()?.workflow?.maxActiveShards : undefined
    const value = configured ?? DEFAULT_MAX_ACTIVE_SHARDS
    // Same 1..20 range as `normalizePureConfig`; only embedder/test fakes can
    // reach an out-of-range value here, and that fails closed instead of
    // silently falling back to the default cap.
    if (!Number.isInteger(value) || value < 1 || value > 20) {
      throw new Error(`dsh-pure role-delegation: workflow.maxActiveShards must be an integer in 1..20, got ${String(value)}`)
    }
    return value
  }

  const dispatchRole = async (agent, role, args, signal = null) => {
    const resolved = resolveRoleForArgs(role, args)
    if (!resolved.ok) return makeToolError(resolved.reason, resolved.unknown ? 'INVALID_ROLE' : 'INVALID_ARGS')
    const effectiveRole = resolved.role
    const roleCfg = getConfig().getRole(effectiveRole)
    let maxActiveShards
    try {
      maxActiveShards = resolveMaxActiveShards()
    } catch (error) {
      return makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_CONFIG')
    }
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    // Fail-closed: the active-shard cap is per parent session, so a dispatch without a
    // parent session id has no attribution and is refused instead of skipping the cap.
    if (typeof parentSessionId !== 'string' || parentSessionId.trim().length === 0) {
      return makeToolError('Cannot dispatch a delegated role without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }

    let releasePending = null
    let slotError = null
    await withDispatchLock(parentSessionId, async () => {
      let activeCount
      try {
        activeCount = await countActiveShards(parentSessionId)
      } catch (error) {
        slotError = makeToolError(
          `Storage unavailable while checking active shard concurrency: ${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
        return
      }
      if (activeCount >= maxActiveShards) {
        slotError = makeToolError(
          `当前会话并发分片已达上限（${maxActiveShards} 个在途分片，开发与审查共用）；请等待现有分片完成后再派发，或按任务规模合并为更少分片。`,
          'CONCURRENCY_LIMIT_REACHED',
        )
        return
      }
      pendingDispatches.set(parentSessionId, (pendingDispatches.get(parentSessionId) ?? 0) + 1)
      // Release exactly once, either as soon as the dispatch is registered
      // in handlesMap / pureagy store (so it is not double-counted) or in finally.
      let released = false
      releasePending = () => {
        if (released) return
        released = true
        const next = (pendingDispatches.get(parentSessionId) ?? 1) - 1
        if (next <= 0) pendingDispatches.delete(parentSessionId)
        else pendingDispatches.set(parentSessionId, next)
      }
    })
    if (slotError) return slotError

    try {
      if (roleCfg.runner === 'pureagy') {
        // Fresh runner carries a once-only pending release so the newly written
        // `starting` record is never double-counted during the start spawn.
        return await makePureagyRunner(releasePending).dispatchPureagy(agent, effectiveRole, roleCfg, args, signal)
      }
      return await dispatchDshSubagent(agent, effectiveRole, roleCfg, args, signal, releasePending)
    } finally {
      releasePending?.()
    }
  }

  const handleGetConfig = () => {
    try {
      const config = getPureService().getConfig()
      return makeJsonToolResult({
        roles: config.roles,
        workflow: config.workflow,
      })
    } catch (error) {
      return makeToolError(
        `Failed to read DSH-Pure config: ${error instanceof Error ? error.message : String(error)}`,
        'CONFIG_UNAVAILABLE',
      )
    }
  }

  return {
    get activeHandles() { return getHandles() },
    onAgentCreated,
    dispatchRole,
    handleGetConfig,
    handlePureagyWait: pureagy.handlePureagyWait,
    handlePureagyCancel: pureagy.handlePureagyCancel,
    healStartingRun: pureagy.healStartingRun,
  }
}

export function apply(ctx) {
  const delegation = createRoleDelegation(ctx)
  const tools = getService(ctx, 'tools')
  const disposers = []

  // Register `agent/created` listener (serial awaited before step 1)
  ctx.on('agent/created', async payload => delegation.onAgentCreated(payload))

  // Register the 5 role delegation tools + pureagy_wait / pureagy_cancel
  if (tools && typeof tools.register === 'function') {
    for (const role of ROLES) {
      const toolName = ROLE_TOOL_NAMES[role]
      const properties = {
        prompt: { type: 'string', description: 'Task prompt or brief.' },
        description: { type: 'string', description: 'Short label for this delegation.' },
        name: {
          type: 'string',
          description: 'Optional agent name: 1-32 lower-case letters, digits or hyphens, letter first; "lead" reserved.',
        },
      }
      if (role === 'design' || role === 'review') {
        properties.cwd = {
          type: 'string',
          description: 'Optional workspace-relative subdirectory inside the session workspace.',
        }
      }
      if (role === 'dev') {
        properties.specRef = {
          type: 'string',
          description: 'Optional frozen-spec path/identifier: prepended as a hard anti-drift implementation header to the dev prompt.',
        }
        properties.writeSet = {
          type: 'array',
          minItems: 1,
          maxItems: WRITE_SET_MAX_ITEMS,
          items: { type: 'string', maxLength: WRITE_SET_PATH_MAX_CHARS },
          description: 'Optional list of 1..64 authorized workspace-relative writable paths injected into the prompt header as a soft constraint (not enforced by the sandbox; host verifies git diff after completion).',
        }
      }
      if (role === 'review') {
        properties.stage = {
          type: 'string',
          enum: ['design', 'dev', 'standalone'],
          description: 'Review scenario: "design" for design/architecture, "dev" for implementation/code, omit or "standalone" for a standalone review.',
        }
        properties.specRef = {
          type: 'string',
          description: 'Optional frozen-spec path/identifier: prepended to the review prompt on both runners; the pureagy runner also reports machine-counted outOfSpecCount.',
        }
      }
      disposers.push(tools.register({
        name: toolName,
        description: role === 'review'
          ? `Delegate a task to the DSH-Pure "review" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}). stage:"design" for design/architecture review, stage:"dev" for implementation/code review, omit for a standalone review; optional specRef enables out-of-spec counting.`
          : role === 'dev'
            ? `Delegate a task to the DSH-Pure "dev" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}); optional specRef and writeSet inject frozen-spec and soft writable-file scope prompt headers.`
            : `Delegate a task to the DSH-Pure "${role}" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}).`,
        parameters: {
          type: 'object',
          required: ['prompt'],
          properties,
        },
        output: {
          schema: PURE_TOOL_OUTPUT_SCHEMA,
          render: renderPureToolOutput,
        },
        execute: async (args, execCtx) => canonicalToolValue(
          await delegation.dispatchRole(execCtx?.agent, role, args, execCtx?.signal ?? null),
        ),
      }))
    }

    disposers.push(tools.register({
      name: 'pure_get_config',
      description: 'Read the active sanitized DSH-Pure configuration ({ roles, workflow }) including role runners/models/reasoningEffort, defaultDesignRounds, defaultReviewRounds, and maxActiveShards.',
      parameters: {
        type: 'object',
        properties: {},
      },
      output: {
        schema: PURE_TOOL_OUTPUT_SCHEMA,
        render: renderPureToolOutput,
      },
      execute: async () => canonicalToolValue(delegation.handleGetConfig()),
    }))

    disposers.push(tools.register({
      name: 'pureagy_wait',
      description: 'Wait up to timeoutSec (default 120s) for a Host-managed pureagy run by runId.',
      parameters: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Run ID from delegate_design / delegate_review.' },
          timeoutSec: { type: 'integer', description: 'Poll window in seconds (1-300, default 120; clamped).' },
        },
      },
      output: {
        schema: PURE_TOOL_OUTPUT_SCHEMA,
        render: renderPureToolOutput,
      },
      execute: async (args, execCtx) => canonicalToolValue(
        await delegation.handlePureagyWait(execCtx?.agent, args, execCtx?.signal ?? null),
      ),
    }))

    disposers.push(tools.register({
      name: 'pureagy_cancel',
      description: 'Cancel a Host-managed pureagy run by runId (idempotent).',
      parameters: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Run ID from delegate_design / delegate_review.' },
        },
      },
      output: {
        schema: PURE_TOOL_OUTPUT_SCHEMA,
        render: renderPureToolOutput,
      },
      execute: async (args, execCtx) => canonicalToolValue(
        await delegation.handlePureagyCancel(execCtx?.agent, args, execCtx?.signal ?? null),
      ),
    }))
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('pureRoleDelegation', delegation)
  } else {
    ctx.pureRoleDelegation = delegation
  }

  ctx.effect?.(() => () => {
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  })
}
