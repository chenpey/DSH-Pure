/**
 * DSH-Pure role delegation, `subagent/descriptor` truth-table enforcement,
 * and trusted Host `easyagy` runner orchestration.
 *
 * Implements v3.4 §4.1 and §4.3:
 *  - Zero generic `subagent` tool: exposes ONLY the 5 role tools
 *    (`delegate_scout`, `delegate_design`, `delegate_dev`, `delegate_review`,
 *    `delegate_research`) plus `easyagy_wait` and `easyagy_cancel`.
 *  - `delegate_*` calls `ctx.subagents.startActivation(..., delivery: "parent")`
 *    and IMMEDIATELY returns `{ childId, name, role, runner }` without awaiting
 *    the child's `result` Promise.
 *  - `agent/created` single truth table:
 *      1. No `subagent/descriptor` -> main session (allow).
 *      2. Has `subagent/descriptor` AND matches verified DSH user fork
 *         independent root session metadata -> independent root session (allow).
 *      3. Has `subagent/descriptor`, all other cases -> managed subagent:
 *         MUST validate against `state-store`, apply `tools.restrict`, and
 *         fail-closed on missing record, storage error, or `status === "tripped"`.
 *  - `easyagy` Host Runner:
 *      - Formats `--timeout` as `${totalTimeoutSec}s` (hard cutoff = timeout + 30s grace).
 *      - Pre-reserves `runId` / `runDir` with `status: "starting"` BEFORE `start`.
 *      - `easyagy_wait` / `easyagy_cancel` enforce ownership & controlled temp root,
 *        and self-heal `starting` runs via runner lock / supervisor identity / artifacts.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROLES } from './config.js'
import { activeHandles as defaultActiveHandles, TERMINAL_EASYAGY_STATUSES } from './state-store.js'

export const name = 'dsh-pure-role-delegation'
export const inject = ['tools', 'pureConfig', 'pureStateStore', 'pureService']

export const ROLE_TOOL_ALLOWLISTS = Object.freeze({
  scout: Object.freeze(['read', 'glob', 'grep']),
  design: Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill']),
  dev: Object.freeze(['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'bash', 'skill']),
  review: Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill']),
  research: Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill', 'web_search', 'web_fetch']),
})

export const ROLE_TOOL_NAMES = Object.freeze({
  scout: 'delegate_scout',
  design: 'delegate_design',
  dev: 'delegate_dev',
  review: 'delegate_review',
  research: 'delegate_research',
})

// Based on agy_run.py SUPERVISOR_START_TIMEOUT (15s) + 45s safety margin = 60s.
export const STARTING_GRACE_MS = 60_000
export const EASYAGY_DEFAULT_WAIT_SEC = 45
export const EASYAGY_GRACE_SEC = 30

const BUNDLED_AGY_RUNNER = fileURLToPath(new URL('../skills/easyagy/scripts/agy_run.py', import.meta.url))
const SUPERVISOR_IDENTITY_FILE = '.easyagy-supervisor.json'

function defaultEasyagyRoot() {
  return join(tmpdir(), 'dsh-pure-easyagy')
}

function getSessionEvents(agent) {
  const session = agent?.session
  if (!session) return []
  if (typeof session.getEvents === 'function') return session.getEvents() ?? []
  if (Array.isArray(session.events)) return session.events
  return []
}

/**
 * Find the `subagent/descriptor` event persisted during `agents.create()` setup.
 */
export function findSubagentDescriptor(agent) {
  if (agent?.session?.subagentDescriptor && typeof agent.session.subagentDescriptor === 'object') {
    return agent.session.subagentDescriptor
  }
  const events = getSessionEvents(agent)
  for (const ev of events) {
    if (ev && typeof ev === 'object' && ev.type === 'subagent/descriptor') {
      return ev.descriptor ?? ev.data ?? ev
    }
  }
  return null
}

/**
 * Strictly verify whether an agent carries DSH-verified user fork independent
 * root session metadata. Never guesses from agent name, label, or storage records.
 */
export function isVerifiedUserForkRoot(agent) {
  const header = agent?.session?.header
  if (header && typeof header === 'object') {
    const forkMeta = header.userForkRoot ?? header.fork
    if (forkMeta && typeof forkMeta === 'object' && forkMeta.verified === true && forkMeta.isIndependentRoot === true) {
      return true
    }
  }
  const events = getSessionEvents(agent)
  for (const ev of events) {
    if (ev && typeof ev === 'object' && ev.type === 'session/fork') {
      const meta = ev.meta ?? ev.data ?? ev
      if (meta && meta.origin === 'user' && meta.independentRoot === true && meta.verified === true) {
        return true
      }
    }
  }
  return false
}

/**
 * Single truth table for `agent/created` (§4.1.2):
 *  1. No `subagent/descriptor` -> `{ kind: 'main' }`
 *  2. Has `subagent/descriptor` + verified user fork root -> `{ kind: 'user_fork_root' }`
 *  3. Has `subagent/descriptor`, all other cases -> `{ kind: 'managed_subagent', childId }`
 */
export function classifySession(agent) {
  const descriptor = findSubagentDescriptor(agent)
  if (!descriptor) {
    return { kind: 'main', childId: null, descriptor: null }
  }
  if (isVerifiedUserForkRoot(agent)) {
    return { kind: 'user_fork_root', childId: null, descriptor }
  }
  const childId = descriptor.childId ?? descriptor.sessionId ?? agent?.session?.id ?? agent?.id ?? null
  return { kind: 'managed_subagent', childId, descriptor }
}

/**
 * Verify that `runDir` is strictly inside `controlledRoot` and is not a symlink.
 */
export function validateControlledRunDir(runDir, controlledRoot) {
  if (typeof runDir !== 'string' || runDir.length === 0 || runDir.includes('\0')) {
    return { ok: false, reason: 'Invalid runDir path' }
  }
  if (!isAbsolute(runDir)) {
    return { ok: false, reason: 'runDir must be an absolute path' }
  }
  const rootResolved = existsSync(controlledRoot) ? realpathSync(controlledRoot) : resolve(controlledRoot)
  const normalizedTarget = resolve(runDir)
  if (normalizedTarget === rootResolved || !normalizedTarget.startsWith(rootResolved + sep)) {
    return { ok: false, reason: 'runDir escapes controlled easyagy root' }
  }
  if (existsSync(normalizedTarget)) {
    const st = lstatSync(normalizedTarget)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: 'runDir must be a real directory (not a symlink)' }
    }
    const realTarget = realpathSync(normalizedTarget)
    if (realTarget === rootResolved || !realTarget.startsWith(rootResolved + sep)) {
      return { ok: false, reason: 'runDir realpath escapes controlled easyagy root' }
    }
  }
  return { ok: true, path: normalizedTarget }
}

export function formatGoTimeoutSeconds(totalTimeoutSec) {
  if (!Number.isInteger(totalTimeoutSec) || totalTimeoutSec < 1) {
    throw new TypeError(`totalTimeoutSec must be a positive integer, got ${String(totalTimeoutSec)}`)
  }
  return `${totalTimeoutSec}s`
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function mapFinalStatusToRunStatus(finalJson) {
  const status = String(finalJson?.status ?? '').toUpperCase()
  if (status === 'SUCCESS') return 'completed'
  if (status === 'CANCELED') return 'canceled'
  if (status === 'TIMED_OUT') return 'timed_out'
  return 'failed'
}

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

function defaultSpawnRunner(pythonBin, runnerPath, args, { timeoutMs = 60_000 } = {}) {
  return spawnSync(pythonBin, [runnerPath, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export function createRoleDelegation(ctx, internals = {}) {
  const handles = internals.activeHandles ?? defaultActiveHandles
  const easyagyRoot = internals.easyagyRoot ?? defaultEasyagyRoot()
  const agyRunnerPath = internals.agyRunnerPath ?? BUNDLED_AGY_RUNNER
  const pythonBin = internals.pythonBin ?? process.env.DSH_PURE_PYTHON_PATH ?? 'python3'
  const spawnRunner = internals.spawnRunner ?? defaultSpawnRunner
  const now = internals.now ?? (() => Date.now())
  const startingGraceMs = internals.startingGraceMs ?? STARTING_GRACE_MS

  const getStore = () => {
    const store = ctx.get?.('pureStateStore') ?? ctx.pureStateStore
    if (!store) throw new Error('dsh-pure role-delegation: pureStateStore is unavailable (fail-closed)')
    return store
  }

  const getConfig = () => {
    const cfg = ctx.get?.('pureConfig') ?? ctx.pureConfig
    if (!cfg) throw new Error('dsh-pure role-delegation: pureConfig is unavailable')
    return cfg
  }

  const getService = () => {
    const svc = ctx.get?.('pureService') ?? ctx.pureService
    if (!svc) throw new Error('dsh-pure role-delegation: pureService is unavailable')
    return svc
  }

  /**
   * Fail-closed lockdown for an unverified or tripped subagent.
   */
  const lockDownSubagent = (agent, reason) => {
    try {
      agent.ctx?.tools?.restrict?.({ allow: [] })
    } catch {
      try {
        const visible = agent.ctx?.tools?.getAll?.(agent)?.map(t => t.name) ?? []
        if (visible.length > 0) agent.ctx?.tools?.restrict?.({ deny: visible })
      } catch { /* pre-execute guard below still blocks everything */ }
    }
    agent.ctx?.on?.('tools/pre-execute', async () => ({
      kind: 'deny',
      reason: `dsh-pure fail-closed: ${reason}`,
    }))
  }

  /**
   * Handle `agent/created` serially before step 1 using the single truth table.
   */
  const onAgentCreated = async ({ agent }) => {
    if (!agent || typeof agent !== 'object') return { action: 'ignore' }
    const classification = classifySession(agent)
    if (classification.kind === 'main' || classification.kind === 'user_fork_root') {
      return { action: 'allow', kind: classification.kind }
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

    if (record.status === 'tripped') {
      const reason = `subagent ${childId} is permanently latched tripped (${record.tripReason ?? 'liveness threshold exceeded'})`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }

    if (record.status === 'aborted') {
      const reason = `subagent ${childId} was aborted`
      lockDownSubagent(agent, reason)
      throw new Error(`dsh-pure fail-closed: ${reason}`)
    }

    // Valid managed subagent: immediately restrict tools to role allowlist
    const allow = Array.isArray(record.allowedTools) && record.allowedTools.length > 0
      ? record.allowedTools
      : (ROLE_TOOL_ALLOWLISTS[record.role] ?? [])

    try {
      agent.ctx.tools.restrict({ allow: [...allow] })
    } catch (error) {
      // Fallback: restrict to currently offered subset of role allowlist (still fail-closed)
      const offered = agent.ctx?.tools?.getAll?.(agent)?.map(t => t.name) ?? []
      const subset = allow.filter(tool => offered.includes(tool))
      if (subset.length === 0) {
        const reason = `failed to apply tools.restrict for role ${record.role}: ${error instanceof Error ? error.message : String(error)}`
        lockDownSubagent(agent, reason)
        throw new Error(`dsh-pure fail-closed: ${reason}`)
      }
      agent.ctx.tools.restrict({ allow: subset })
    }

    // Notify liveness governor if attached
    const governor = ctx.get?.('pureLivenessGovernor') ?? ctx.pureLivenessGovernor
    if (governor && typeof governor.attachAgent === 'function') {
      governor.attachAgent(agent, record)
    }

    return { action: 'restricted', childId, role: record.role, allow }
  }

  /**
   * Dispatch a `dsh_subagent` role delegation (parent delivery, immediate return).
   */
  const dispatchDshSubagent = async (agent, role, roleCfg, args) => {
    const subagents = ctx.get?.('subagents') ?? ctx.subagents
    if (!subagents || typeof subagents.startActivation !== 'function') {
      return makeToolError('DSH subagents service is unavailable', 'SUBAGENTS_UNAVAILABLE')
    }

    // 1. Pre-check Host subagentModelSelection allowlist
    const allowCheck = await getService().validateDshModelAllowlist(roleCfg.provider, roleCfg.model)
    if (!allowCheck.ok) {
      return makeToolError(allowCheck.reason, 'MODEL_NOT_AUTHORIZED')
    }

    const store = getStore()
    const budget = getConfig().getBudget(role)
    const allowedTools = [...ROLE_TOOL_ALLOWLISTS[role]]
    const childId = `pure-${role}-${randomUUID()}`
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    const agentName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : `${role}-${childId.slice(-6)}`
    const label = typeof args?.description === 'string' && args.description.trim()
      ? args.description.trim()
      : `DSH-Pure ${role}`
    const promptText = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!promptText.trim()) {
      return makeToolError(`delegate_${role} requires a non-empty prompt`, 'INVALID_ARGS')
    }

    // 2. Pre-allocate & persist childId BEFORE startActivation (fail-closed if storage fails)
    try {
      await store.reserveSubagent({
        childId,
        parentSessionId,
        role,
        runner: 'dsh_subagent',
        allowedTools,
        budget,
      })
    } catch (error) {
      return makeToolError(
        `Failed to persist role record before starting subagent: ${error instanceof Error ? error.message : String(error)}`,
        'STORAGE_ERROR',
      )
    }

    // 3. Start activation with delivery: "parent", do NOT await activation.result
    let activation
    try {
      const modelSelection = roleCfg.provider === 'inherit' && roleCfg.model === 'inherit'
        ? undefined
        : {
            ...(roleCfg.provider !== 'inherit' ? { provider: roleCfg.provider } : {}),
            ...(roleCfg.model !== 'inherit' ? { model: roleCfg.model } : {}),
            ...(roleCfg.reasoningEffort && roleCfg.reasoningEffort !== 'inherit'
              ? { reasoningEffort: roleCfg.reasoningEffort }
              : {}),
          }
      activation = await subagents.startActivation({
        provider: 'spawn',
        agentPreset: 'dsh-pure',
        childId,
        name: agentName,
        label,
        prompt: [{ type: 'text', text: promptText }],
        parent: agent,
        delivery: 'parent',
        ...(modelSelection ? { modelSelection } : {}),
      })
    } catch (error) {
      // Roll back pre-allocated record to 'aborted'
      try { await store.updateSubagentStatus(childId, 'aborted') } catch { /* best-effort rollback */ }
      return makeToolError(
        `Failed to start ${role} subagent: ${error instanceof Error ? error.message : String(error)}`,
        'START_FAILED',
      )
    }

    const effectiveChildId = activation?.childId ?? childId
    try { await store.markSubagentPublished(effectiveChildId) } catch { /* best-effort */ }
    handles.set(effectiveChildId, activation)

    // Watch completion asynchronously without blocking tool return
    if (activation?.result && typeof activation.result.then === 'function') {
      activation.result.then(
        async () => {
          handles.delete(effectiveChildId)
          try { await store.updateSubagentStatus(effectiveChildId, 'completed') } catch {}
        },
        async () => {
          handles.delete(effectiveChildId)
          try { await store.updateSubagentStatus(effectiveChildId, 'completed') } catch {}
        },
      )
    }

    // Trigger lazy GC in background (non-blocking)
    store.runLazyGc().catch(() => {})

    return makeJsonToolResult({
      childId: effectiveChildId,
      name: agentName,
      role,
      runner: 'dsh_subagent',
    })
  }

  /**
   * Dispatch a trusted Host `easyagy` run (`design` or `review` only).
   */
  const dispatchEasyagy = async (agent, role, roleCfg, args) => {
    const mode = role === 'design' ? 'design' : 'review'
    const brief = typeof args?.prompt === 'string' ? args.prompt : (typeof args?.brief === 'string' ? args.brief : '')
    if (!brief.trim()) {
      return makeToolError(`delegate_${role} (easyagy) requires a non-empty prompt/brief`, 'INVALID_ARGS')
    }

    const cwd = typeof args?.cwd === 'string' && args.cwd.trim()
      ? args.cwd.trim()
      : (agent?.session?.header?.cwd ?? process.cwd())

    const timeoutDuration = formatGoTimeoutSeconds(roleCfg.totalTimeoutSec)
    const runId = `agy-${role}-${randomUUID()}`
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null

    mkdirSync(easyagyRoot, { recursive: true, mode: 0o700 })
    const runDir = join(easyagyRoot, runId)
    const dirCheck = validateControlledRunDir(runDir, easyagyRoot)
    if (!dirCheck.ok) {
      return makeToolError(dirCheck.reason, 'INVALID_RUN_DIR')
    }

    const briefFile = join(easyagyRoot, `.brief-${runId}.md`)
    writeFileSync(briefFile, brief, { encoding: 'utf8', mode: 0o600 })

    // 1. Pre-reserve runId -> runDir as `starting` in DSH storage BEFORE invoking `start`
    const store = getStore()
    try {
      await store.reserveEasyagyRun({
        runId,
        runDir: dirCheck.path,
        parentSessionId,
        role,
        mode,
      })
    } catch (error) {
      return makeToolError(
        `Failed to reserve easyagy run in storage: ${error instanceof Error ? error.message : String(error)}`,
        'STORAGE_ERROR',
      )
    }

    // 2. Spawn bundled `agy_run.py start` directly on Host (trusted Host Runner path)
    const cliArgs = [
      'start',
      '--mode', mode,
      '--brief-file', briefFile,
      '--cwd', cwd,
      '--timeout', timeoutDuration,
      '--grace', `${EASYAGY_GRACE_SEC}s`,
      '--run-dir', dirCheck.path,
    ]
    if (roleCfg.model) cliArgs.push('--model', roleCfg.model)
    if (roleCfg.reasoningEffort && roleCfg.reasoningEffort !== 'inherit') {
      cliArgs.push('--effort', roleCfg.reasoningEffort)
    }

    const res = spawnRunner(pythonBin, agyRunnerPath, cliArgs, { timeoutMs: 30_000 })
    if (res.error || res.status !== 0) {
      try { await store.updateEasyagyRun(runId, { status: 'aborted' }) } catch {}
      const detail = res.error ? res.error.message : (res.stderr || res.stdout || `exit code ${res.status}`).trim()
      return makeToolError(`easyagy start failed: ${detail}`, 'EASYAGY_START_FAILED')
    }

    // 3. Mark running and immediately return runId
    try {
      await store.updateEasyagyRun(runId, { status: 'running' })
    } catch { /* record remains starting and will self-heal on wait/cancel */ }

    store.runLazyGc().catch(() => {})

    return makeJsonToolResult({
      runId,
      role,
      mode,
      runner: 'easyagy',
      timeout: timeoutDuration,
      hardDeadlineSec: roleCfg.totalTimeoutSec + EASYAGY_GRACE_SEC,
    })
  }

  /**
   * Self-heal a `starting` easyagy run by checking final.json, supervisor
   * identity + lock via a short runner wait probe, or grace-window expiry.
   */
  const healStartingRun = async (record) => {
    const store = getStore()
    const finalPath = join(record.runDir, 'final.json')
    const finalJson = readJsonSafe(finalPath)
    if (finalJson) {
      const status = mapFinalStatusToRunStatus(finalJson)
      return store.updateEasyagyRun(record.runId, { status })
    }

    const identityPath = join(record.runDir, SUPERVISOR_IDENTITY_FILE)
    const hasIdentity = existsSync(identityPath)
    if (hasIdentity) {
      // Short probe via runner's own wait (uses flock as liveness authority, no PID guessing)
      const probe = spawnRunner(pythonBin, agyRunnerPath, ['wait', '--run-dir', record.runDir, '--timeout', '100ms'], { timeoutMs: 10_000 })
      const postFinal = readJsonSafe(finalPath)
      if (postFinal) {
        return store.updateEasyagyRun(record.runId, { status: mapFinalStatusToRunStatus(postFinal) })
      }
      if (!probe.error && probe.status === 0 && String(probe.stdout ?? '').includes('WAIT status=running')) {
        return store.updateEasyagyRun(record.runId, { status: 'running' })
      }
    }

    const age = now() - (record.createdAt ?? 0)
    if (age >= startingGraceMs) {
      return store.updateEasyagyRun(record.runId, { status: 'aborted' })
    }
    return record
  }

  const verifyEasyagyOwnership = async (agent, runId) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return { ok: false, error: makeToolError('runId must be a non-empty string', 'INVALID_ARGS') }
    }
    const store = getStore()
    let record
    try {
      record = await store.getEasyagyRun(runId.trim())
    } catch (error) {
      return { ok: false, error: makeToolError(`Storage unavailable: ${error instanceof Error ? error.message : String(error)}`, 'STORAGE_ERROR') }
    }
    if (!record) {
      return { ok: false, error: makeToolError(`Unknown easyagy runId: ${runId}`, 'RUN_NOT_FOUND') }
    }
    const currentParentId = agent?.session?.id ?? agent?.id ?? null
    if (record.parentSessionId !== null && currentParentId !== record.parentSessionId) {
      return { ok: false, error: makeToolError(`easyagy runId ${runId} does not belong to the current session`, 'OWNERSHIP_DENIED') }
    }
    const dirCheck = validateControlledRunDir(record.runDir, easyagyRoot)
    if (!dirCheck.ok) {
      return { ok: false, error: makeToolError(`Controlled path check failed: ${dirCheck.reason}`, 'PATH_DENIED') }
    }
    return { ok: true, record }
  }

  const handleEasyagyWait = async (agent, args) => {
    const owned = await verifyEasyagyOwnership(agent, args?.runId)
    if (!owned.ok) return owned.error
    let record = owned.record
    const store = getStore()

    if (record.status === 'starting') {
      record = await healStartingRun(record)
    }

    if (TERMINAL_EASYAGY_STATUSES.has(record.status)) {
      const finalJson = readJsonSafe(join(record.runDir, 'final.json'))
      return makeJsonToolResult({
        runId: record.runId,
        status: record.status,
        terminal: true,
        result: finalJson,
      })
    }

    const timeoutSec = Number.isInteger(args?.timeoutSec) && args.timeoutSec >= 1 && args.timeoutSec <= 300
      ? args.timeoutSec
      : EASYAGY_DEFAULT_WAIT_SEC
    const res = spawnRunner(
      pythonBin,
      agyRunnerPath,
      ['wait', '--run-dir', record.runDir, '--timeout', `${timeoutSec}s`],
      { timeoutMs: (timeoutSec + 15) * 1000 },
    )

    const finalJson = readJsonSafe(join(record.runDir, 'final.json'))
    if (finalJson) {
      const nextStatus = mapFinalStatusToRunStatus(finalJson)
      await store.updateEasyagyRun(record.runId, { status: nextStatus })
      return makeJsonToolResult({
        runId: record.runId,
        status: nextStatus,
        terminal: true,
        result: finalJson,
      })
    }

    const stdout = String(res.stdout ?? '').trim()
    if (!res.error && res.status === 0 && stdout.includes('WAIT status=running')) {
      if (record.status === 'starting') {
        await store.updateEasyagyRun(record.runId, { status: 'running' })
      }
      return makeJsonToolResult({
        runId: record.runId,
        status: 'running',
        terminal: false,
        progress: stdout.split('\n').slice(0, 4).join('\n'),
      })
    }

    await store.updateEasyagyRun(record.runId, { status: 'failed' })
    return makeToolError(`easyagy wait reported runner failure: ${(res.stderr || stdout || 'no final.json').trim()}`, 'EASYAGY_WAIT_FAILED')
  }

  const handleEasyagyCancel = async (agent, args) => {
    const owned = await verifyEasyagyOwnership(agent, args?.runId)
    if (!owned.ok) return owned.error
    let record = owned.record
    const store = getStore()

    if (record.status === 'starting') {
      record = await healStartingRun(record)
    }

    if (TERMINAL_EASYAGY_STATUSES.has(record.status)) {
      return makeJsonToolResult({
        runId: record.runId,
        status: record.status,
        canceled: record.status === 'canceled',
        idempotent: true,
      })
    }

    // If still in `starting` without supervisor identity yet, mark aborted idempotently
    if (record.status === 'starting' && !existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))) {
      await store.updateEasyagyRun(record.runId, { status: 'aborted' })
      return makeJsonToolResult({
        runId: record.runId,
        status: 'aborted',
        canceled: true,
        idempotent: true,
      })
    }

    const res = spawnRunner(
      pythonBin,
      agyRunnerPath,
      ['cancel', '--run-dir', record.runDir],
      { timeoutMs: 60_000 },
    )
    const finalJson = readJsonSafe(join(record.runDir, 'final.json'))
    const nextStatus = finalJson ? mapFinalStatusToRunStatus(finalJson) : 'canceled'
    await store.updateEasyagyRun(record.runId, { status: nextStatus })
    return makeJsonToolResult({
      runId: record.runId,
      status: nextStatus,
      canceled: nextStatus === 'canceled',
      output: String(res.stdout ?? '').trim().slice(0, 500),
    })
  }

  const dispatchRole = async (agent, role, args) => {
    const roleCfg = getConfig().getRole(role)
    if (roleCfg.runner === 'easyagy') {
      return dispatchEasyagy(agent, role, roleCfg, args)
    }
    return dispatchDshSubagent(agent, role, roleCfg, args)
  }

  return {
    activeHandles: handles,
    onAgentCreated,
    dispatchRole,
    handleEasyagyWait,
    handleEasyagyCancel,
    healStartingRun,
  }
}

export function apply(ctx) {
  const delegation = createRoleDelegation(ctx)
  const tools = ctx.get?.('tools') ?? ctx.tools
  const disposers = []

  // Register `agent/created` listener (serial awaited before step 1)
  ctx.on('agent/created', async payload => delegation.onAgentCreated(payload))

  // Register the 5 role delegation tools + easyagy_wait / easyagy_cancel
  if (tools && typeof tools.register === 'function') {
    for (const role of ROLES) {
      const toolName = ROLE_TOOL_NAMES[role]
      disposers.push(tools.register({
        name: toolName,
        description: `Delegate a task to the DSH-Pure "${role}" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}).`,
        parameters: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string', description: 'Task prompt or brief for the delegated role.' },
            description: { type: 'string', description: 'Short label for this delegation.' },
            name: { type: 'string', description: 'Optional friendly agent name.' },
            cwd: { type: 'string', description: 'Optional workspace cwd (easyagy roles).' },
          },
        },
        execute: async (args, execCtx) => delegation.dispatchRole(execCtx?.agent, role, args),
      }))
    }

    disposers.push(tools.register({
      name: 'easyagy_wait',
      description: 'Wait up to timeoutSec (default 45s) for a Host-managed easyagy run by runId.',
      parameters: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Run ID returned by delegate_design or delegate_review.' },
          timeoutSec: { type: 'integer', description: 'Poll window in seconds (default 45, max 300).' },
        },
      },
      execute: async (args, execCtx) => delegation.handleEasyagyWait(execCtx?.agent, args),
    }))

    disposers.push(tools.register({
      name: 'easyagy_cancel',
      description: 'Cancel a Host-managed easyagy run by runId (idempotent).',
      parameters: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Run ID returned by delegate_design or delegate_review.' },
        },
      },
      execute: async (args, execCtx) => delegation.handleEasyagyCancel(execCtx?.agent, args),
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
