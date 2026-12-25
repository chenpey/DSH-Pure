/**
 * DSH-Pure role delegation, `subagent/descriptor` truth-table enforcement,
 * and trusted Host `pureagy` runner orchestration.
 *
 * Implements v3.5 §4.1 and §4.3 (v3.5: review stage routing incl. standaloneReview; no liveness budget):
 *  - Zero generic `subagent` tool: exposes ONLY the 5 role tools
 *    (`delegate_scout`, `delegate_design`, `delegate_dev`, `delegate_review`,
 *    `delegate_research`) plus `pureagy_wait` and `pureagy_cancel`.
 *  - `delegate_*` calls `ctx.subagents.startActivation(..., delivery: "parent")`
 *    and IMMEDIATELY returns `{ childId, name, role, runner }` without awaiting
 *    the child's `result` Promise.
 *  - `agent/created` single truth table:
 *      1. No `subagent/descriptor` -> main session (allow).
 *      2. Has `subagent/descriptor` AND matches verified DSH user fork
 *         independent root session metadata -> independent root session (allow).
 *      3. Has `subagent/descriptor`, all other cases -> managed subagent:
 *         MUST validate against `state-store`, apply `tools.restrict`, and
 *         fail-closed on missing record, storage error, or `status === "aborted"`.
 *  - `pureagy` Host Runner:
 *      - Formats `--timeout` as `${totalTimeoutSec}s` (hard cutoff = timeout + 30s grace).
 *      - Pre-reserves `runId` / `runDir` with `status: "starting"` BEFORE `start`
 *        (`hasSpecRef` / `gateSettled: false` travel with the record).
 *      - `pureagy_wait` / `pureagy_cancel` enforce ownership & controlled temp root,
 *        and self-heal `starting` runs via runner lock / supervisor identity / artifacts.
 *      - `pureagy_wait` settles from an existing `final.json` without spawning a probe,
 *        dedupes same-arg waits within 15s, and reports `outOfSpecCount` for reviews
 *        dispatched with `specRef`.
 *  - Session review gate (`REVIEW_ROLES` only, `review-gate-<sessionId>` records):
 *    consecutive pureagy revise/block (max 2) or dsh_subagent review dispatches
 *    (max 3) trip `REVIEW_GATE_TRIPPED` until `/pure-review-unlock` resets the gate.
 *    Settlement uses the single trusted `isValidStructuredSuccess` predicate and is
 *    claimed atomically per runId (`claimPureagyGateSettled`).
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { CONFIG_ROLES, PUREAGY_ELIGIBLE_ROLES, REVIEW_STAGE_ROLES, ROLES } from './config.js'
import { TERMINAL_PUREAGY_STATUSES } from './state-store.js'
import { getService } from './ctx-service.js'
import { BUNDLED_AGY_RUNNER, isStrictlyInside, resolveRealWithTail } from './lib/shared.js'
import { classifySession } from './lib/session-classifier.js'

export const name = 'dsh-pure-role-delegation'
// Cordis inject is a service-key array; agentPresets/subagents are optional
// and resolved through ctx.get() at call time.
export const inject = ['tools', 'pureConfig', 'pureStateStore', 'pureService']

const REVIEW_ALLOWLIST = Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill'])
const REVIEW_ROLES = new Set(['review', 'designReview', 'standaloneReview'])
const DEFAULT_MAX_CONSECUTIVE_REVISE = 2
const DEFAULT_MAX_DSH_REVIEW_DISPATCHES = 3
const WAIT_DEDUP_WINDOW_MS = 15_000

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

// Based on the bundled runner's 15s supervisor start timeout + 45s safety margin.
const STARTING_GRACE_MS = 60_000
const PUREAGY_DEFAULT_WAIT_SEC = 120
const PUREAGY_GRACE_SEC = 30
const MAX_RUNNER_OUTPUT_BYTES = 256 * 1024

const SUPERVISOR_IDENTITY_FILE = '.pureagy-supervisor.json'

function defaultPureagyRoot() {
  return join(tmpdir(), 'dsh-pure-pureagy')
}

/**
 * Verify that `controlledRoot` is a real directory owned by the current user (not a symlink).
 */
function ensureControlledRoot(controlledRoot) {
  let st
  try {
    st = lstatSync(controlledRoot)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      mkdirSync(controlledRoot, { recursive: true, mode: 0o700 })
      st = lstatSync(controlledRoot)
    } else {
      throw err
    }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('pureagy root must be a real directory (not a symlink)')
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error('pureagy root is not owned by the current user')
  }
  if ((st.mode & 0o077) !== 0) {
    // Tighten group/other permissions on an existing root before using it.
    chmodSync(controlledRoot, 0o700)
    st = lstatSync(controlledRoot)
    if ((st.mode & 0o077) !== 0) throw new Error('pureagy root permissions must be 0700')
  }
  return realpathSync(controlledRoot)
}

/**
 * Verify that `runDir` is strictly inside `controlledRoot` and is not a symlink (including dangling symlinks).
 */
export function validateControlledRunDir(runDir, controlledRoot) {
  if (typeof runDir !== 'string' || runDir.length === 0 || runDir.includes('\0')) {
    return { ok: false, reason: 'Invalid runDir path' }
  }
  if (!isAbsolute(runDir)) {
    return { ok: false, reason: 'runDir must be an absolute path' }
  }

  let rootResolved
  try {
    rootResolved = resolveRealWithTail(controlledRoot)
  } catch {
    return { ok: false, reason: 'Controlled pureagy root cannot be resolved' }
  }

  const normalizedTarget = resolve(runDir)
  // Check lstat directly (catches dangling symlinks where existsSync returns false)
  let targetStat = null
  try {
    targetStat = lstatSync(normalizedTarget)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, reason: `Cannot inspect runDir: ${err.message}` }
    }
  }
  if (targetStat) {
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      return { ok: false, reason: 'runDir must be a real directory (not a symlink)' }
    }
  }

  let targetResolved
  try {
    targetResolved = resolveRealWithTail(normalizedTarget)
  } catch {
    return { ok: false, reason: 'runDir cannot be resolved (possible dangling symlink)' }
  }

  if (!isStrictlyInside(rootResolved, targetResolved)) {
    return { ok: false, reason: 'runDir escapes controlled pureagy root' }
  }

  return { ok: true, path: targetResolved }
}

export function formatGoTimeoutSeconds(totalTimeoutSec) {
  if (!Number.isInteger(totalTimeoutSec) || totalTimeoutSec < 1) {
    throw new TypeError(`totalTimeoutSec must be a positive integer, got ${String(totalTimeoutSec)}`)
  }
  return `${totalTimeoutSec}s`
}

const MAX_JSON_ARTIFACT_BYTES = 1024 * 1024

function readJsonSafe(filePath) {
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_JSON_ARTIFACT_BYTES) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * The single trusted "structured review succeeded" predicate (pureagy SKILL.md:
 * `status === 'SUCCESS' && structured_output_valid === true && runner_exit_code === 0`).
 * Run-status mapping, review-gate settlement and out-of-spec counting all call it,
 * so a non-zero runner exit code is never treated as a valid review verdict.
 */
export function isValidStructuredSuccess(finalJson) {
  const status = String(finalJson?.status ?? '').toUpperCase()
  const agy = finalJson?.pureagy
  return status === 'SUCCESS'
    && typeof agy === 'object' && agy !== null
    && agy.structured_output_valid === true
    && agy.runner_exit_code === 0
}

export function mapFinalStatusToRunStatus(finalJson) {
  const status = String(finalJson?.status ?? '').toUpperCase()
  if (status === 'SUCCESS') return isValidStructuredSuccess(finalJson) ? 'completed' : 'failed'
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

/**
 * Validate an optional workspace-relative `cwd` against the active session
 * workspace. Shared by the pureagy Host Runner and dsh_subagent delegation so
 * the tool schema and both runners agree on the same boundary.
 */
function resolveWorkspaceCwd(agent, rawCwd) {
  const sessionCwd = agent?.session?.header?.cwd ?? process.cwd()
  if (rawCwd === undefined || rawCwd === null) return { ok: true, cwd: sessionCwd }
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
 * Model descriptor for a role, recorded in `pureStateStore` and echoed in the
 * delegation tool result so `pure-audit` can report which models a session
 * actually delegated to (the only authoritative source for that report).
 *  - `dsh_subagent`: `inherit` when both provider and model inherit, else
 *    `provider/model`.
 *  - `pureagy`: the model slug verbatim (its suffix carries the effort tier).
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

// Cap the model-facing pureagy wait payload well below the compaction pruner's
// 8192-char threshold (cordis.patch.yml tool-result-pruner.thresholdChars)
// while keeping the JSON intact. 6 KiB of UTF-8 bytes is at most 6144 chars,
// leaving headroom for the surrounding tool-result envelope. The full artifact
// remains on disk at `final_file` under the controlled run directory.
const PUREAGY_WAIT_RESULT_MAX_BYTES = 6 * 1024
const PUREAGY_WAIT_RESPONSE_MAX_CHARS = 4 * 1024
// Scalar-only summary used when even the compacted result is too large. Any
// other pureagy field (init.tools, warnings, ...) can be arbitrarily large.
const PUREAGY_WAIT_SUMMARY_KEYS = Object.freeze([
  'mode', 'model', 'effort', 'state', 'final_status', 'runner_exit_code',
  'timed_out', 'canceled', 'structured_output_valid', 'duration_seconds',
  'run_dir', 'final_file',
])
const PUREAGY_WAIT_SCALAR_MAX_CHARS = 256

function boundScalar(value, maxChars = PUREAGY_WAIT_SCALAR_MAX_CHARS) {
  if (typeof value === 'string') return value.length > maxChars ? value.slice(0, maxChars) : value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  return undefined
}

function compactPureagySummary(pure) {
  if (!pure || typeof pure !== 'object' || Array.isArray(pure)) return undefined
  const summary = {}
  for (const key of PUREAGY_WAIT_SUMMARY_KEYS) {
    if (!Object.hasOwn(pure, key)) continue
    const value = boundScalar(pure[key])
    if (value !== undefined) summary[key] = value
  }
  return summary
}

/**
 * Strip redundant payload from `final.json` for `pureagy_wait`:
 *  - when structured_output is valid, omit the duplicated `response` text;
 *  - otherwise keep a bounded response excerpt for debugging;
 *  - always expose `final_file` so the main agent can read the intact file;
 *  - if the value still exceeds the cap, return a metadata-only projection
 *    instead of a truncated/corrupt JSON fragment.
 */
export function compactPureagyFinalJson(finalJson, finalPath = null) {
  if (!finalJson || typeof finalJson !== 'object' || Array.isArray(finalJson)) return finalJson
  const pure = finalJson.pureagy && typeof finalJson.pureagy === 'object' && !Array.isArray(finalJson.pureagy)
    ? finalJson.pureagy
    : null
  const structuredValid = pure?.structured_output_valid === true && finalJson.structured_output !== undefined
  const result = {}
  if (Object.hasOwn(finalJson, 'status')) result.status = finalJson.status
  if (Object.hasOwn(finalJson, 'conversation_id')) result.conversation_id = finalJson.conversation_id
  if (Object.hasOwn(finalJson, 'error')) result.error = finalJson.error
  if (structuredValid) {
    result.structured_output = finalJson.structured_output
  } else if (Object.hasOwn(finalJson, 'response')) {
    const response = finalJson.response
    if (typeof response === 'string' && response.length > PUREAGY_WAIT_RESPONSE_MAX_CHARS) {
      result.response = response.slice(0, PUREAGY_WAIT_RESPONSE_MAX_CHARS)
      result.responseTruncated = true
      result.responseBytes = Buffer.byteLength(response, 'utf8')
    } else {
      result.response = response
    }
  }
  if (pure) result.pureagy = pure
  if (finalPath) result.final_file = finalPath
  if (!structuredValid) {
    // Preserve any other small top-level fields except the already-handled response.
    for (const [key, value] of Object.entries(finalJson)) {
      if (key === 'response' || Object.hasOwn(result, key)) continue
      result[key] = value
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
  if (bytes > PUREAGY_WAIT_RESULT_MAX_BYTES) {
    const boundedConversationId = boundScalar(finalJson.conversation_id)
    const boundedError = boundScalar(finalJson.error)
    const pureSummary = compactPureagySummary(pure)
    const fallback = {
      status: boundScalar(finalJson.status),
      ...(boundedConversationId !== undefined ? { conversation_id: boundedConversationId } : {}),
      ...(boundedError !== undefined ? { error: boundedError } : {}),
      structured_output_omitted: structuredValid || Object.hasOwn(finalJson, 'structured_output'),
      structured_output_bytes: Object.hasOwn(finalJson, 'structured_output')
        ? Buffer.byteLength(JSON.stringify(finalJson.structured_output ?? null), 'utf8')
        : 0,
      ...(pureSummary && Object.keys(pureSummary).length > 0 ? { pureagy: pureSummary } : {}),
      ...(finalPath ? { final_file: finalPath } : {}),
      result_truncated: true,
      result_bytes: bytes,
    }
    if (Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= PUREAGY_WAIT_RESULT_MAX_BYTES) return fallback
    // Pathological strings (status/error/path) must not defeat the hard cap.
    const minimal = {
      status: boundScalar(finalJson.status, 64),
      result_truncated: true,
      result_bytes: bytes,
    }
    if (Buffer.byteLength(JSON.stringify(minimal), 'utf8') <= PUREAGY_WAIT_RESULT_MAX_BYTES) return minimal
    return { result_truncated: true, result_bytes: bytes }
  }
  return result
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

/**
 * Async runner spawn (never blocks Host event loop) with hard timeout SIGKILL,
 * bounded stdout/stderr, and optional AbortSignal support.
 */
function defaultSpawnRunner(pythonBin, runnerPath, args, { timeoutMs = 60_000, signal = null } = {}) {
  return new Promise(resolvePromise => {
    let settled = false
    let timedOut = false
    let outBytes = 0
    let errBytes = 0
    const outChunks = []
    const errChunks = []
    let timer = null
    let child = null

    const finish = result => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolvePromise(result)
    }

    const killChild = () => {
      if (!child || child.killed) return
      try { child.kill('SIGKILL') } catch {}
    }

    const onAbort = () => {
      killChild()
      finish({ status: null, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: 'aborted', error: new Error('Runner aborted by signal') })
    }

    if (signal?.aborted) {
      finish({ status: null, stdout: '', stderr: 'aborted', error: new Error('Runner aborted by signal') })
      return
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    try {
      child = spawn(pythonBin, [runnerPath, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ status: null, stdout: '', stderr: '', error })
      return
    }

    timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeoutMs)
    timer.unref?.()

    child.stdout.on('data', chunk => {
      if (outBytes < MAX_RUNNER_OUTPUT_BYTES) {
        const remaining = MAX_RUNNER_OUTPUT_BYTES - outBytes
        outChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        outBytes += chunk.length
      }
    })
    child.stderr.on('data', chunk => {
      if (errBytes < MAX_RUNNER_OUTPUT_BYTES) {
        const remaining = MAX_RUNNER_OUTPUT_BYTES - errBytes
        errChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        errBytes += chunk.length
      }
    })
    child.on('error', error => {
      finish({
        status: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error,
      })
    })
    child.on('close', (code, sig) => {
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8')
      if (timedOut) {
        finish({ status: code, stdout, stderr, error: new Error(`Runner timed out after ${timeoutMs}ms`) })
        return
      }
      if (sig) {
        finish({ status: code, stdout, stderr, error: new Error(`Runner terminated by signal ${sig}`) })
        return
      }
      finish({ status: code, stdout, stderr, error: null })
    })
  })
}

export function createRoleDelegation(ctx, internals = {}) {
  let handles = internals.activeHandles ?? null
  const pureagyRoot = internals.pureagyRoot ?? defaultPureagyRoot()
  const agyRunnerPath = internals.agyRunnerPath ?? BUNDLED_AGY_RUNNER
  const pythonBin = internals.pythonBin ?? process.env.DSH_PURE_PYTHON_PATH ?? 'python3'
  const spawnRunner = internals.spawnRunner ?? defaultSpawnRunner
  const now = internals.now ?? (() => Date.now())
  const startingGraceMs = internals.startingGraceMs ?? STARTING_GRACE_MS
  const presetId = internals.presetId ?? 'dsh-pure'
  const maxConsecutiveRevise = internals.maxConsecutiveRevise ?? DEFAULT_MAX_CONSECUTIVE_REVISE
  const maxDshReviewDispatches = internals.maxDshReviewDispatches ?? DEFAULT_MAX_DSH_REVIEW_DISPATCHES
  // shortcut: unbounded per-runId map (entries are dropped on terminal wait/cancel),
  // upgrade if a long-lived instance accumulates many never-finished runs.
  const waitDedup = new Map()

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

  /**
   * Fail-closed lockdown for an unverified or aborted subagent.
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

    // Scope to dsh-pure preset when host exposes agentPresets.composedPreset
    const presets = getService(ctx, 'agentPresets')
    if (presets && typeof presets.composedPreset === 'function' && agent.ctx) {
      const activePreset = presets.composedPreset(agent.ctx)
      if (activePreset && activePreset !== presetId) {
        return { action: 'ignore', reason: `different preset (${activePreset})` }
      }
    }

    const classification = classifySession(agent)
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
  const dispatchDshSubagent = async (agent, role, roleCfg, args, signal = null) => {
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
    const promptText = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!promptText.trim()) {
      return makeToolError(`${roleToolLabel(role)} requires a non-empty prompt`, 'INVALID_ARGS')
    }

    const cwdResolution = resolveWorkspaceCwd(agent, args?.cwd)
    if (!cwdResolution.ok) {
      return makeToolError(cwdResolution.reason, 'INVALID_CWD')
    }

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
    // DSH 0.3.0-rc.5 `startActivation` requires an AbortSignal and takes model
    // overrides under `agentOptions` (not `modelSelection`). It honors the
    // reserved `childId` for the local `spawn` provider (continuable backend).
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
      // Roll back pre-allocated record to 'aborted'
      try { await store.updateSubagentStatus(childId, 'aborted') } catch { /* best-effort rollback */ }
      return makeToolError(
        `Failed to start ${role} subagent: ${error instanceof Error ? error.message : String(error)}`,
        'START_FAILED',
      )
    }

    const effectiveChildId = activation?.childId ?? childId
    if (effectiveChildId !== childId) {
      // Defensive compensation only. On DSH rc.5 the descriptor childId is the
      // Session id and `startActivation` honors the supplied childId, so this
      // branch should not fire; the serial agent/created listener would fail
      // closed if a host ignored the reservation.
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

    // Watch completion asynchronously without blocking tool return.
    // DSH resolves child-level failures as a SubagentResult with stopReason
    // other than "completed", and rejects only on infrastructure faults.
    if (activation?.result && typeof activation.result.then === 'function') {
      activation.result.then(
        async childResult => {
          getHandles().delete(effectiveChildId)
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
          try { await store.updateSubagentStatus(effectiveChildId, 'failed') } catch {}
        },
      )
    }

    // Count dsh_subagent review dispatches after startActivation succeeded (best-effort write-back).
    if (REVIEW_ROLES.has(role) && typeof parentSessionId === 'string' && parentSessionId.length > 0) {
      try {
        await store.updateReviewGate(parentSessionId, current => ({
          dshReviewDispatches: (current.dshReviewDispatches ?? 0) + 1,
        }))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure role-delegation: failed to update review gate counter: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // Trigger lazy GC in background (non-blocking)
    store.runLazyGc().catch(() => {})

    return makeJsonToolResult({
      childId: effectiveChildId,
      name: agentName,
      role,
      runner: 'dsh_subagent',
      model,
      // Pairing reminder for the two roles that must be followed by an
      // independent review; scout/research/review carry no such obligation.
      // `design` can also run on the dsh_subagent runner (config allows both
      // runners), so it carries the same reminder as on the pureagy runner.
      ...(role === 'dev'
        ? { nextRequiredStep: 'delegate_review(stage:"dev")' }
        : (role === 'design' ? { nextRequiredStep: 'delegate_review(stage:"design")' } : {})),
    })
  }

  /**
   * Dispatch a trusted Host `pureagy` run (`design` or `review` only).
   */
  const dispatchPureagy = async (agent, role, roleCfg, args, signal = null) => {
    // Fail closed instead of silently treating an unknown role as "review".
    if (!PUREAGY_ELIGIBLE_ROLES.includes(role)) {
      return makeToolError(`pureagy runner only supports design/review roles, got ${String(role)}`, 'INVALID_ROLE')
    }
    if (roleCfg?.runner !== 'pureagy') {
      return makeToolError(`${roleToolLabel(role)} is not configured for the pureagy runner`, 'INVALID_RUNNER')
    }
    const mode = role === 'design' ? 'design' : 'review'
    const brief = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!brief.trim()) {
      return makeToolError(`${roleToolLabel(role)} (pureagy) requires a non-empty prompt`, 'INVALID_ARGS')
    }

    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    if (!parentSessionId || typeof parentSessionId !== 'string') {
      return makeToolError('Cannot dispatch pureagy run without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }

    const cwdResolution = resolveWorkspaceCwd(agent, args?.cwd)
    if (!cwdResolution.ok) {
      return makeToolError(cwdResolution.reason, 'INVALID_CWD')
    }
    const cwd = cwdResolution.cwd

    const timeoutDuration = formatGoTimeoutSeconds(roleCfg.totalTimeoutSec)
    const model = roleModelOf(roleCfg) || null
    const runId = `agy-${mode}-${randomUUID()}`

    let canonicalRoot
    try {
      canonicalRoot = ensureControlledRoot(pureagyRoot)
    } catch (error) {
      return makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_RUN_DIR')
    }

    const runDir = join(canonicalRoot, runId)
    const dirCheck = validateControlledRunDir(runDir, canonicalRoot)
    if (!dirCheck.ok) {
      return makeToolError(dirCheck.reason, 'INVALID_RUN_DIR')
    }

    // 1. Pre-reserve runId -> runDir as `starting` in DSH storage BEFORE writing brief or invoking `start`
    const store = getStore()
    try {
      await store.reservePureagyRun({
        runId,
        runDir: dirCheck.path,
        parentSessionId,
        role,
        model,
        hasSpecRef: Boolean(typeof args?.specRef === 'string' && args.specRef.trim()),
      })
    } catch (error) {
      return makeToolError(
        `Failed to reserve pureagy run in storage: ${error instanceof Error ? error.message : String(error)}`,
        'STORAGE_ERROR',
      )
    }

    const briefFile = join(canonicalRoot, `.brief-${runId}.md`)
    try {
      writeFileSync(briefFile, brief, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      try { rmSync(briefFile, { force: true }) } catch {}
      try { await store.updatePureagyRun(runId, { status: 'aborted' }) } catch {}
      return makeToolError(
        `Failed to write pureagy brief file: ${error instanceof Error ? error.message : String(error)}`,
        'BRIEF_WRITE_FAILED',
      )
    }

    // 2. Spawn bundled `agy_run.py start` directly on Host (trusted Host Runner path)
    const cliArgs = [
      'start',
      '--mode', mode,
      '--brief-file', briefFile,
      '--cwd', cwd,
      '--timeout', timeoutDuration,
      '--grace', `${PUREAGY_GRACE_SEC}s`,
      '--run-dir', dirCheck.path,
    ]
    // pureagy model and reasoning effort travel together: the model slug carries
    // its tier suffix (`-high`, ...), so `--effort` is never forwarded.
    if (roleCfg.model) cliArgs.push('--model', roleCfg.model)

    let res
    try {
      res = await spawnRunner(pythonBin, agyRunnerPath, cliArgs, { timeoutMs: 30_000, signal })
    } finally {
      try { rmSync(briefFile, { force: true }) } catch {}
    }

    if (res.error || res.status !== 0) {
      const hasArtifacts = existsSync(join(dirCheck.path, SUPERVISOR_IDENTITY_FILE)) || existsSync(join(dirCheck.path, 'final.json'))
      // Only lock the record to `aborted` when the runner reported a clean startup failure
      // with no supervisor/final artifacts. Timeouts, aborts, or existing artifacts stay
      // `starting` so wait/cancel self-healing can detect and stop any detached live runner.
      if (!res.error && res.status !== 0 && !hasArtifacts) {
        try { await store.updatePureagyRun(runId, { status: 'aborted' }) } catch {}
      }
      const detail = res.error ? res.error.message : (res.stderr || res.stdout || `exit code ${res.status}`).trim()
      return makeToolError(`pureagy start failed: ${detail}`, 'PUREAGY_START_FAILED')
    }

    // 3. Mark running and immediately return runId
    try {
      await store.updatePureagyRun(runId, { status: 'running' })
    } catch { /* record remains starting and will self-heal on wait/cancel */ }

    store.runLazyGc().catch(() => {})

    return makeJsonToolResult({
      runId,
      role,
      mode,
      runner: 'pureagy',
      model,
      timeout: timeoutDuration,
      hardDeadlineSec: roleCfg.totalTimeoutSec + PUREAGY_GRACE_SEC,
      ...(role === 'design' ? { nextRequiredStep: 'delegate_review(stage:"design")' } : {}),
    })
  }

  /**
   * Self-heal a `starting` pureagy run by checking final.json, supervisor
   * identity + lock via a short runner wait probe, or grace-window expiry.
   */
  const healStartingRun = async (record, signal = null) => {
    const store = getStore()
    const finalPath = join(record.runDir, 'final.json')
    const finalJson = readJsonSafe(finalPath)
    if (finalJson) {
      const status = mapFinalStatusToRunStatus(finalJson)
      return store.updatePureagyRun(record.runId, { status })
    }

    const identityPath = join(record.runDir, SUPERVISOR_IDENTITY_FILE)
    const hasIdentity = existsSync(identityPath)
    if (hasIdentity) {
      // Short probe via runner's own wait (uses flock as liveness authority, no PID guessing)
      const probe = await spawnRunner(
        pythonBin,
        agyRunnerPath,
        ['wait', '--run-dir', record.runDir, '--timeout', '100ms'],
        { timeoutMs: 10_000, signal },
      )
      const postFinal = readJsonSafe(finalPath)
      if (postFinal) {
        return store.updatePureagyRun(record.runId, { status: mapFinalStatusToRunStatus(postFinal) })
      }
      if (!probe.error && probe.status === 0 && String(probe.stdout ?? '').includes('WAIT status=running')) {
        return store.updatePureagyRun(record.runId, { status: 'running' })
      }
      if (!probe.error && probe.status === 2) {
        // EXIT_USAGE: supervisor identity exists but is not readable/valid yet (or corrupt).
        // Keep `starting` inside the grace window; only expire to `aborted` afterwards.
        if (now() - (record.createdAt ?? 0) >= startingGraceMs) {
          return store.updatePureagyRun(record.runId, { status: 'aborted' })
        }
        return record
      }
      if (!probe.error && probe.status !== 0) {
        return store.updatePureagyRun(record.runId, { status: 'failed' })
      }
    }

    const age = now() - (record.createdAt ?? 0)
    if (age >= startingGraceMs) {
      return store.updatePureagyRun(record.runId, { status: 'aborted' })
    }
    return record
  }

  const verifyPureagyOwnership = async (agent, runId) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return { ok: false, error: makeToolError('runId must be a non-empty string', 'INVALID_ARGS') }
    }
    const store = getStore()
    let record
    try {
      record = await store.getPureagyRun(runId.trim())
    } catch (error) {
      return { ok: false, error: makeToolError(`Storage unavailable: ${error instanceof Error ? error.message : String(error)}`, 'STORAGE_ERROR') }
    }
    if (!record) {
      return { ok: false, error: makeToolError(`Unknown pureagy runId: ${runId}`, 'RUN_NOT_FOUND') }
    }
    const currentParentId = agent?.session?.id ?? agent?.id ?? null
    if (!record.parentSessionId || !currentParentId || currentParentId !== record.parentSessionId) {
      return { ok: false, error: makeToolError(`pureagy runId ${runId} does not belong to the current session`, 'OWNERSHIP_DENIED') }
    }
    try {
      ensureControlledRoot(pureagyRoot)
    } catch (error) {
      return { ok: false, error: makeToolError(`Controlled root check failed: ${error instanceof Error ? error.message : String(error)}`, 'PATH_DENIED') }
    }
    const dirCheck = validateControlledRunDir(record.runDir, pureagyRoot)
    if (!dirCheck.ok) {
      return { ok: false, error: makeToolError(`Controlled path check failed: ${dirCheck.reason}`, 'PATH_DENIED') }
    }
    return { ok: true, record }
  }

  const handlePureagyWait = async (agent, args, signal = null) => {
    const owned = await verifyPureagyOwnership(agent, args?.runId)
    if (!owned.ok) return owned.error
    let record = owned.record
    const store = getStore()

    if (record.status === 'starting') {
      record = await healStartingRun(record, signal)
    }

    const settleReviewGate = async finalJson => {
      if (!REVIEW_ROLES.has(record.role)
        || !isValidStructuredSuccess(finalJson)
        || record.gateSettled === true
        || typeof record.parentSessionId !== 'string'
        || !record.parentSessionId) {
        return
      }
      try {
        // Atomic one-shot claim under the store's per-key lock: concurrent waits
        // for the same runId can never both settle (and double-count) the verdict.
        if (!await store.claimPureagyGateSettled(record.runId)) return
        const verdict = finalJson?.structured_output?.verdict
        if (verdict === 'approve') {
          await store.updateReviewGate(record.parentSessionId, () => ({ consecutiveRevise: 0, dshReviewDispatches: 0 }))
        } else if (verdict === 'revise' || verdict === 'block') {
          await store.updateReviewGate(record.parentSessionId, current => ({
            consecutiveRevise: (current.consecutiveRevise ?? 0) + 1,
          }))
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure role-delegation: review gate settlement failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // Terminal payload shared by both final.json paths: report the model the run
    // was dispatched with and, for a design run, the pairing review reminder.
    // The reminder only applies to a `completed` design run: failed/canceled/
    // timed_out/aborted runs produced no design to review.
    const terminalPayload = (status, finalPath, finalJson) => {
      let outOfSpecCount = 0
      if (REVIEW_ROLES.has(record.role) && record.hasSpecRef === true
        && isValidStructuredSuccess(finalJson)
        && Array.isArray(finalJson?.structured_output?.findings)) {
        outOfSpecCount = finalJson.structured_output.findings.filter(f => f?.specScope === 'out-of-spec').length
      }
      return {
        runId: record.runId,
        status,
        terminal: true,
        model: record.model ?? null,
        result: compactPureagyFinalJson(finalJson, finalPath),
        ...(status === 'completed' && record.role === 'design'
          ? { nextRequiredStep: 'delegate_review(stage:"design")' }
          : {}),
        ...(outOfSpecCount > 0
          ? {
              outOfSpecCount,
              outOfSpecNotice: `${outOfSpecCount} 条 out-of-spec：禁止直接扩写分支，只能记入残余边界或上呈用户二选一`,
            }
          : {}),
      }
    }

    if (TERMINAL_PUREAGY_STATUSES.has(record.status)) {
      waitDedup.delete(record.runId)
      const finalPath = join(record.runDir, 'final.json')
      const finalJson = readJsonSafe(finalPath)
      await settleReviewGate(finalJson)
      return makeJsonToolResult(terminalPayload(record.status, finalPath, finalJson))
    }

    // Still within startup grace window and supervisor identity has not appeared yet:
    // do NOT invoke `agy_run.py wait` (which fails with EXIT_USAGE without supervisor identity).
    if (record.status === 'starting' && !existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))) {
      return makeJsonToolResult({
        runId: record.runId,
        status: 'starting',
        terminal: false,
      })
    }

    // The run may already have written `final.json` before this wait: settle from
    // the artifact directly instead of spawning a wait probe (which would also
    // hide a good terminal result behind a probe error) or hitting the 15s dedup.
    const finalPath = join(record.runDir, 'final.json')
    const existingFinal = readJsonSafe(finalPath)
    if (existingFinal) {
      waitDedup.delete(record.runId)
      const nextStatus = mapFinalStatusToRunStatus(existingFinal)
      await store.updatePureagyRun(record.runId, { status: nextStatus })
      await settleReviewGate(existingFinal)
      return makeJsonToolResult(terminalPayload(nextStatus, finalPath, existingFinal))
    }

    const timeoutSec = Number.isInteger(args?.timeoutSec) && args.timeoutSec >= 1 && args.timeoutSec <= 300
      ? args.timeoutSec
      : PUREAGY_DEFAULT_WAIT_SEC
    const lastWait = waitDedup.get(record.runId)
    if (lastWait && lastWait.timeoutSec === timeoutSec && now() - lastWait.at < WAIT_DEDUP_WINDOW_MS) {
      return makeJsonToolResult({
        ...lastWait.payload,
        deduped: true,
        hint: '15 秒内重复等待相同参数，已返回上次状态，请稍后再查。',
      })
    }
    const res = await spawnRunner(
      pythonBin,
      agyRunnerPath,
      ['wait', '--run-dir', record.runDir, '--timeout', `${timeoutSec}s`],
      { timeoutMs: (timeoutSec + 15) * 1000, signal },
    )

    const finalJson = readJsonSafe(finalPath)
    if (finalJson) {
      waitDedup.delete(record.runId)
      const nextStatus = mapFinalStatusToRunStatus(finalJson)
      await store.updatePureagyRun(record.runId, { status: nextStatus })
      await settleReviewGate(finalJson)
      return makeJsonToolResult(terminalPayload(nextStatus, finalPath, finalJson))
    }

    const stdout = String(res.stdout ?? '').trim()
    if (!res.error && res.status === 0 && stdout.includes('WAIT status=running')) {
      if (record.status === 'starting') {
        await store.updatePureagyRun(record.runId, { status: 'running' })
      }
      const payload = {
        runId: record.runId,
        status: 'running',
        terminal: false,
        progress: stdout.split('\n').slice(0, 4).join('\n'),
      }
      waitDedup.set(record.runId, { timeoutSec, at: now(), payload })
      return makeJsonToolResult(payload)
    }

    if (res.error) {
      // AbortSignal / timeout / spawn failure of the local wait probe says nothing about
      // the detached runner; keep the current status and let the caller retry.
      // The detached run keeps going, so re-waiting the SAME runId is the only safe
      // recovery: starting a new run would orphan this one and duplicate the work.
      return makeToolError(
        `pureagy wait did not complete: ${res.error.message} (the background run is still tracked; retry pureagy_wait with the same runId ${record.runId} — do not start a new run)`,
        'PUREAGY_WAIT_ERROR',
      )
    }
    if (res.status === 2) {
      // EXIT_USAGE: runner identity/args issue; do not permanently fail a possibly live run.
      if (record.status === 'starting') {
        return makeJsonToolResult({ runId: record.runId, status: 'starting', terminal: false })
      }
      return makeToolError(`pureagy wait rejected by runner: ${(res.stderr || stdout || 'EXIT_USAGE').trim()}`, 'PUREAGY_WAIT_FAILED')
    }

    await store.updatePureagyRun(record.runId, { status: 'failed' })
    return makeToolError(`pureagy wait reported runner failure: ${(res.stderr || stdout || 'no final.json').trim()}`, 'PUREAGY_WAIT_FAILED')
  }

  const handlePureagyCancel = async (agent, args, signal = null) => {
    const owned = await verifyPureagyOwnership(agent, args?.runId)
    if (!owned.ok) return owned.error
    let record = owned.record
    const store = getStore()
    // A canceled run is never waited again through the cached non-terminal payload.
    waitDedup.delete(record.runId)

    if (record.status === 'starting') {
      record = await healStartingRun(record, signal)
    }

    if (TERMINAL_PUREAGY_STATUSES.has(record.status)) {
      const hasIdentity = existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))
      // An `aborted` record with a live supervisor identity may still have an orphaned
      // detached runner; fall through to the runner cancel path instead of pretending success.
      if (!(record.status === 'aborted' && hasIdentity)) {
        return makeJsonToolResult({
          runId: record.runId,
          status: record.status,
          canceled: record.status === 'canceled' || record.status === 'aborted',
          idempotent: true,
        })
      }
    }

    // If still in `starting` without supervisor identity yet, mark aborted idempotently
    if (record.status === 'starting' && !existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))) {
      await store.updatePureagyRun(record.runId, { status: 'aborted' })
      return makeJsonToolResult({
        runId: record.runId,
        status: 'aborted',
        canceled: true,
        idempotent: true,
      })
    }

    const res = await spawnRunner(
      pythonBin,
      agyRunnerPath,
      ['cancel', '--run-dir', record.runDir],
      { timeoutMs: 60_000, signal },
    )
    const finalJson = readJsonSafe(join(record.runDir, 'final.json'))
    if (finalJson) {
      const nextStatus = mapFinalStatusToRunStatus(finalJson)
      await store.updatePureagyRun(record.runId, { status: nextStatus })
      return makeJsonToolResult({
        runId: record.runId,
        status: nextStatus,
        canceled: nextStatus === 'canceled',
        output: String(res.stdout ?? '').trim().slice(0, 500),
      })
    }

    if (res.error || res.status !== 0) {
      const detail = res.error ? res.error.message : (res.stderr || res.stdout || `exit code ${res.status}`).trim()
      return makeToolError(`pureagy cancel failed: ${detail}`, 'PUREAGY_CANCEL_FAILED')
    }

    await store.updatePureagyRun(record.runId, { status: 'canceled' })
    return makeJsonToolResult({
      runId: record.runId,
      status: 'canceled',
      canceled: true,
      output: String(res.stdout ?? '').trim().slice(0, 500),
    })
  }

  const dispatchRole = async (agent, role, args, signal = null) => {
    const resolved = resolveRoleForArgs(role, args)
    if (!resolved.ok) return makeToolError(resolved.reason, resolved.unknown ? 'INVALID_ROLE' : 'INVALID_ARGS')
    const effectiveRole = resolved.role
    const roleCfg = getConfig().getRole(effectiveRole)
    if (REVIEW_ROLES.has(effectiveRole)) {
      const parentSessionId = agent?.session?.id ?? agent?.id ?? null
      if (typeof parentSessionId === 'string' && parentSessionId.length > 0) {
        let gate
        try {
          gate = await getStore().getReviewGate(parentSessionId)
        } catch (error) {
          return makeToolError(
            `Storage unavailable while reading review gate: ${error instanceof Error ? error.message : String(error)}`,
            'STORAGE_ERROR',
          )
        }
        const pureagyTripped = roleCfg.runner === 'pureagy' && (gate?.consecutiveRevise ?? 0) >= maxConsecutiveRevise
        const dshTripped = roleCfg.runner === 'dsh_subagent' && (gate?.dshReviewDispatches ?? 0) >= maxDshReviewDispatches
        if (pureagyTripped || dshTripped) {
          // The two counters mean different things: pureagy counts consecutive
          // revise/block verdicts, dsh_subagent counts review dispatches in the
          // session (a quota that only `/pure-review-unlock` or an approve resets).
          const reason = pureagyTripped
            ? `当前会话连续审查未通过已达上限（${maxConsecutiveRevise} 次；请暂停修改，向用户汇报根因并给出二选一方案：退回规格简单实现 vs 扩规格继续收窄；待用户裁决并执行 /pure-review-unlock 解锁后再派审）。`
            : `当前会话审查派发次数已达会话配额上限（${maxDshReviewDispatches} 次；请暂停修改，向用户汇报根因并给出二选一方案：退回规格简单实现 vs 扩规格继续收窄；待用户裁决并执行 /pure-review-unlock 清零后再派审）。`
          return makeToolError(reason, 'REVIEW_GATE_TRIPPED')
        }
      }
    }
    if (roleCfg.runner === 'pureagy') {
      return dispatchPureagy(agent, effectiveRole, roleCfg, args, signal)
    }
    return dispatchDshSubagent(agent, effectiveRole, roleCfg, args, signal)
  }

  return {
    get activeHandles() { return getHandles() },
    onAgentCreated,
    dispatchRole,
    handlePureagyWait,
    handlePureagyCancel,
    healStartingRun,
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
        prompt: { type: 'string', description: 'Task prompt or brief for the delegated role.' },
        description: { type: 'string', description: 'Short label for this delegation.' },
        name: {
          type: 'string',
          description: 'Optional friendly agent name: 1-32 lower-case letters, digits or hyphens, starting with a letter; "lead" is reserved.',
        },
      }
      // cwd is honored by the pureagy Host Runner (and forwarded to DSH
      // startActivation for dsh_subagent) only for the two roles that may run
      // through pureagy. Declaring it here makes it model-visible and keeps
      // strict Host argument validators from rejecting calls that carry it.
      if (role === 'design' || role === 'review') {
        properties.cwd = {
          type: 'string',
          description: 'Optional workspace-relative subdirectory; must stay inside the active session workspace.',
        }
      }
      if (role === 'review') {
        properties.stage = {
          type: 'string',
          enum: ['design', 'dev', 'standalone'],
          description: 'Optional review scenario selecting its configured model: "design" for design/architecture review, "dev" for implementation/code review, omit or "standalone" for a standalone review.',
        }
        properties.specRef = {
          type: 'string',
          description: '可选：本次送审依据的冻结规格路径或标识，用于规格外形态冻结闸；不传时按 in-spec 处理。',
        }
      }
      disposers.push(tools.register({
        name: toolName,
        description: role === 'review'
          ? `Delegate a task to the DSH-Pure "review" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}). Pass stage:"design" for design/architecture review, stage:"dev" for implementation/code review, or omit (or stage:"standalone") for a standalone review. Optionally pass specRef to enable out-of-spec finding counting.`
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
      name: 'pureagy_wait',
      description: 'Wait up to timeoutSec (default 120s) for a Host-managed pureagy run by runId.',
      parameters: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Run ID returned by delegate_design or delegate_review.' },
          timeoutSec: { type: 'integer', description: 'Poll window in seconds (default 120, max 300).' },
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
          runId: { type: 'string', description: 'Run ID returned by delegate_design or delegate_review.' },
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
