/**
 * DSH-Pure role delegation, `subagent/descriptor` truth-table enforcement,
 * and trusted Host `easyagy` runner orchestration.
 *
 * Implements v3.5 §4.1 and §4.3 (v3.5: review stage routing incl. standaloneReview, no liveness circuit breaker):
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
 *         fail-closed on missing record, storage error, or `status === "aborted"`.
 *  - `easyagy` Host Runner:
 *      - Formats `--timeout` as `${totalTimeoutSec}s` (hard cutoff = timeout + 30s grace).
 *      - Pre-reserves `runId` / `runDir` with `status: "starting"` BEFORE `start`.
 *      - `easyagy_wait` / `easyagy_cancel` enforce ownership & controlled temp root,
 *        and self-heal `starting` runs via runner lock / supervisor identity / artifacts.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_ROLES, EASYAGY_ELIGIBLE_ROLES, REVIEW_STAGE_ROLES, ROLES } from './config.js'
import { TERMINAL_EASYAGY_STATUSES } from './state-store.js'
import { getService } from './ctx-service.js'

export const name = 'dsh-pure-role-delegation'
// Cordis inject is a service-key array; agentPresets/subagents are optional
// and resolved through ctx.get() at call time.
export const inject = ['tools', 'pureConfig', 'pureStateStore', 'pureService']

const REVIEW_ALLOWLIST = Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill'])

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

export const ROLE_TOOL_NAMES = Object.freeze({
  scout: 'delegate_scout',
  design: 'delegate_design',
  dev: 'delegate_dev',
  review: 'delegate_review',
  research: 'delegate_research',
})

// Based on agy_run.py SUPERVISOR_START_TIMEOUT (15s) + 45s safety margin = 60s.
export const STARTING_GRACE_MS = 60_000
export const EASYAGY_DEFAULT_WAIT_SEC = 120
export const EASYAGY_GRACE_SEC = 30
const MAX_RUNNER_OUTPUT_BYTES = 256 * 1024

const BUNDLED_AGY_RUNNER = fileURLToPath(new URL('../skills/easyagy/scripts/agy_run.py', import.meta.url))
const SUPERVISOR_IDENTITY_FILE = '.easyagy-supervisor.json'

function defaultEasyagyRoot() {
  return join(tmpdir(), 'dsh-pure-easyagy')
}

function getSessionEvents(agent) {
  const session = agent?.session
  if (!session) return []
  // Legacy/test shims
  if (typeof session.getEvents === 'function') return session.getEvents() ?? []
  if (Array.isArray(session.events)) return session.events
  // DSH 0.3.0-rc.5 Session: synchronous snapshotEvents() (readEvents() is the
  // async full-log variant) rather than a flat events array or getEvents().
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents() ?? []
  if (typeof session.ownEvents === 'function') return session.ownEvents() ?? []
  return []
}

/**
 * Resolve the nearest existing ancestor via `realpathSync` and join the remaining tail.
 * Ensures macOS `/var/...` vs `/private/var/...` compare canonically even when target does not yet exist.
 */
function resolveRealWithTail(targetPath) {
  const abs = resolve(targetPath)
  const tail = []
  let probe = abs
  for (;;) {
    try {
      lstatSync(probe)
      break
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
      const parent = dirname(probe)
      if (parent === probe) return abs
      tail.unshift(basename(probe))
      probe = parent
    }
  }
  const realBase = realpathSync(probe)
  return tail.length > 0 ? join(realBase, ...tail) : realBase
}

function isStrictlyInside(parentReal, childReal) {
  const rel = relative(parentReal, childReal)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function isSameOrInside(parentReal, childReal) {
  const rel = relative(parentReal, childReal)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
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
      // DSH SessionEvent stores the descriptor payload under `.data`; older
      // shims/tests used `.descriptor` or a flat event object.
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
  const session = agent?.session
  const header = session?.header
  if (header && typeof header === 'object') {
    // Explicit verified fork metadata when a host version supplies it.
    const forkMeta = header.userForkRoot ?? header.fork
    if (forkMeta && typeof forkMeta === 'object' && forkMeta.verified === true && forkMeta.isIndependentRoot === true) {
      return true
    }
    // DSH 0.3.0-rc.5 authoritative classification: subagent children are
    // stamped `origin: "subagent"`; an ordinary user fork is a seeded session
    // with no subagent origin (`isSeeded: true`, `origin` absent). A side or
    // rewind child is likewise not a managed subagent, and DSH forbids a side
    // conversation from a subagent source.
    if (header.origin === 'subagent') return false
    if (header.isSeeded === true) {
      // DSH rc.5 `buildForkCreation()` requires a fork boundary event, so an
      // ordinary user fork always inherits at least one event. Requiring the
      // positive count keeps seeded-but-unproven hosts on the managed side.
      const inherited = session?.inheritedEventCount
      if (typeof inherited === 'number' && inherited > 0) return true
    }
  }
  // Legacy host shims: an explicit session/fork event.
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
  const descriptorChildId = descriptor.childId ?? descriptor.sessionId ?? null
  const sessionId = agent?.session?.id ?? agent?.id ?? null
  const childIdMismatch = Boolean(descriptorChildId && sessionId && descriptorChildId !== sessionId)
  const childId = descriptorChildId ?? sessionId ?? null
  return { kind: 'managed_subagent', childId, childIdMismatch, descriptor }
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
    throw new Error('easyagy root must be a real directory (not a symlink)')
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error('easyagy root is not owned by the current user')
  }
  if ((st.mode & 0o077) !== 0) {
    // Tighten group/other permissions on an existing root before using it.
    chmodSync(controlledRoot, 0o700)
    st = lstatSync(controlledRoot)
    if ((st.mode & 0o077) !== 0) throw new Error('easyagy root permissions must be 0700')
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
    return { ok: false, reason: 'Controlled easyagy root cannot be resolved' }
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
    return { ok: false, reason: 'runDir escapes controlled easyagy root' }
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

export function mapFinalStatusToRunStatus(finalJson) {
  const status = String(finalJson?.status ?? '').toUpperCase()
  if (status === 'SUCCESS') {
    const agy = finalJson?.easyagy
    const valid = agy && typeof agy === 'object'
      && agy.structured_output_valid === true
      && agy.runner_exit_code === 0
    return valid ? 'completed' : 'failed'
  }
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
 * workspace. Shared by the easyagy Host Runner and dsh_subagent delegation so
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
    if (!isSameOrInside(sessionReal, requestedReal)) {
      return { ok: false, reason: 'Requested cwd escapes active session workspace' }
    }
    return { ok: true, cwd: requestedReal }
  } catch (error) {
    return { ok: false, reason: `Invalid cwd: ${error instanceof Error ? error.message : String(error)}` }
  }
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

// Cap the model-facing easyagy wait payload well below the compaction pruner's
// 8192-char threshold (cordis.patch.yml tool-result-pruner.thresholdChars)
// while keeping the JSON intact. 6 KiB of UTF-8 bytes is at most 6144 chars,
// leaving headroom for the surrounding tool-result envelope. The full artifact
// remains on disk at `final_file` under the controlled run directory.
const EASYAGY_WAIT_RESULT_MAX_BYTES = 6 * 1024
const EASYAGY_WAIT_RESPONSE_MAX_CHARS = 4 * 1024
// Scalar-only summary used when even the compacted result is too large. Any
// other easyagy field (init.tools, warnings, ...) can be arbitrarily large.
const EASYAGY_WAIT_EASY_SUMMARY_KEYS = Object.freeze([
  'mode', 'model', 'effort', 'state', 'final_status', 'runner_exit_code',
  'timed_out', 'canceled', 'structured_output_valid', 'duration_seconds',
  'run_dir', 'final_file',
])
const EASYAGY_WAIT_SCALAR_MAX_CHARS = 256

function boundScalar(value, maxChars = EASYAGY_WAIT_SCALAR_MAX_CHARS) {
  if (typeof value === 'string') return value.length > maxChars ? value.slice(0, maxChars) : value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  return undefined
}

function compactEasyagySummary(easy) {
  if (!easy || typeof easy !== 'object' || Array.isArray(easy)) return undefined
  const summary = {}
  for (const key of EASYAGY_WAIT_EASY_SUMMARY_KEYS) {
    if (!Object.hasOwn(easy, key)) continue
    const value = boundScalar(easy[key])
    if (value !== undefined) summary[key] = value
  }
  return summary
}

/**
 * Strip redundant payload from `final.json` for `easyagy_wait`:
 *  - when structured_output is valid, omit the duplicated `response` text;
 *  - otherwise keep a bounded response excerpt for debugging;
 *  - always expose `final_file` so the main agent can read the intact file;
 *  - if the value still exceeds the cap, return a metadata-only projection
 *    instead of a truncated/corrupt JSON fragment.
 */
export function compactEasyagyFinalJson(finalJson, finalPath = null) {
  if (!finalJson || typeof finalJson !== 'object' || Array.isArray(finalJson)) return finalJson
  const easy = finalJson.easyagy && typeof finalJson.easyagy === 'object' && !Array.isArray(finalJson.easyagy)
    ? finalJson.easyagy
    : null
  const structuredValid = easy?.structured_output_valid === true && finalJson.structured_output !== undefined
  const result = {}
  if (Object.hasOwn(finalJson, 'status')) result.status = finalJson.status
  if (Object.hasOwn(finalJson, 'conversation_id')) result.conversation_id = finalJson.conversation_id
  if (Object.hasOwn(finalJson, 'error')) result.error = finalJson.error
  if (structuredValid) {
    result.structured_output = finalJson.structured_output
  } else if (Object.hasOwn(finalJson, 'response')) {
    const response = finalJson.response
    if (typeof response === 'string' && response.length > EASYAGY_WAIT_RESPONSE_MAX_CHARS) {
      result.response = response.slice(0, EASYAGY_WAIT_RESPONSE_MAX_CHARS)
      result.responseTruncated = true
      result.responseBytes = Buffer.byteLength(response, 'utf8')
    } else {
      result.response = response
    }
  }
  if (easy) result.easyagy = easy
  if (finalPath) result.final_file = finalPath
  if (!structuredValid) {
    // Preserve any other small top-level fields except the already-handled response.
    for (const [key, value] of Object.entries(finalJson)) {
      if (key === 'response' || Object.hasOwn(result, key)) continue
      result[key] = value
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
  if (bytes > EASYAGY_WAIT_RESULT_MAX_BYTES) {
    const boundedConversationId = boundScalar(finalJson.conversation_id)
    const boundedError = boundScalar(finalJson.error)
    const easySummary = compactEasyagySummary(easy)
    const fallback = {
      status: boundScalar(finalJson.status),
      ...(boundedConversationId !== undefined ? { conversation_id: boundedConversationId } : {}),
      ...(boundedError !== undefined ? { error: boundedError } : {}),
      structured_output_omitted: structuredValid || Object.hasOwn(finalJson, 'structured_output'),
      structured_output_bytes: Object.hasOwn(finalJson, 'structured_output')
        ? Buffer.byteLength(JSON.stringify(finalJson.structured_output ?? null), 'utf8')
        : 0,
      ...(easySummary && Object.keys(easySummary).length > 0 ? { easyagy: easySummary } : {}),
      ...(finalPath ? { final_file: finalPath } : {}),
      result_truncated: true,
      result_bytes: bytes,
    }
    if (Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= EASYAGY_WAIT_RESULT_MAX_BYTES) return fallback
    // Pathological strings (status/error/path) must not defeat the hard cap.
    const minimal = {
      status: boundScalar(finalJson.status, 64),
      result_truncated: true,
      result_bytes: bytes,
    }
    if (Buffer.byteLength(JSON.stringify(minimal), 'utf8') <= EASYAGY_WAIT_RESULT_MAX_BYTES) return minimal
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
  const easyagyRoot = internals.easyagyRoot ?? defaultEasyagyRoot()
  const agyRunnerPath = internals.agyRunnerPath ?? BUNDLED_AGY_RUNNER
  const pythonBin = internals.pythonBin ?? process.env.DSH_PURE_PYTHON_PATH ?? 'python3'
  const spawnRunner = internals.spawnRunner ?? defaultSpawnRunner
  const now = internals.now ?? (() => Date.now())
  const startingGraceMs = internals.startingGraceMs ?? STARTING_GRACE_MS
  const presetId = internals.presetId ?? 'dsh-pure'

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
    try {
      await store.markSubagentPublished(effectiveChildId)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure role-delegation: failed to mark subagent ${effectiveChildId} published: ${error instanceof Error ? error.message : String(error)}`)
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
  const dispatchEasyagy = async (agent, role, roleCfg, args, signal = null) => {
    // Fail closed instead of silently treating an unknown role as "review".
    if (!EASYAGY_ELIGIBLE_ROLES.includes(role)) {
      return makeToolError(`easyagy runner only supports design/review roles, got ${String(role)}`, 'INVALID_ROLE')
    }
    if (roleCfg?.runner !== 'easyagy') {
      return makeToolError(`${roleToolLabel(role)} is not configured for the easyagy runner`, 'INVALID_RUNNER')
    }
    const mode = role === 'design' ? 'design' : 'review'
    const brief = typeof args?.prompt === 'string' ? args.prompt : (typeof args?.brief === 'string' ? args.brief : '')
    if (!brief.trim()) {
      return makeToolError(`${roleToolLabel(role)} (easyagy) requires a non-empty prompt/brief`, 'INVALID_ARGS')
    }

    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    if (!parentSessionId || typeof parentSessionId !== 'string') {
      return makeToolError('Cannot dispatch easyagy run without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }

    const cwdResolution = resolveWorkspaceCwd(agent, args?.cwd)
    if (!cwdResolution.ok) {
      return makeToolError(cwdResolution.reason, 'INVALID_CWD')
    }
    const cwd = cwdResolution.cwd

    const timeoutDuration = formatGoTimeoutSeconds(roleCfg.totalTimeoutSec)
    const runId = `agy-${mode}-${randomUUID()}`

    let canonicalRoot
    try {
      canonicalRoot = ensureControlledRoot(easyagyRoot)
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

    const briefFile = join(canonicalRoot, `.brief-${runId}.md`)
    try {
      writeFileSync(briefFile, brief, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      try { rmSync(briefFile, { force: true }) } catch {}
      try { await store.updateEasyagyRun(runId, { status: 'aborted' }) } catch {}
      return makeToolError(
        `Failed to write easyagy brief file: ${error instanceof Error ? error.message : String(error)}`,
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
      '--grace', `${EASYAGY_GRACE_SEC}s`,
      '--run-dir', dirCheck.path,
    ]
    // easyagy model and reasoning effort travel together: the model slug carries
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
        try { await store.updateEasyagyRun(runId, { status: 'aborted' }) } catch {}
      }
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
  const healStartingRun = async (record, signal = null) => {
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
      const probe = await spawnRunner(
        pythonBin,
        agyRunnerPath,
        ['wait', '--run-dir', record.runDir, '--timeout', '100ms'],
        { timeoutMs: 10_000, signal },
      )
      const postFinal = readJsonSafe(finalPath)
      if (postFinal) {
        return store.updateEasyagyRun(record.runId, { status: mapFinalStatusToRunStatus(postFinal) })
      }
      if (!probe.error && probe.status === 0 && String(probe.stdout ?? '').includes('WAIT status=running')) {
        return store.updateEasyagyRun(record.runId, { status: 'running' })
      }
      if (!probe.error && probe.status === 2) {
        // EXIT_USAGE: supervisor identity exists but is not readable/valid yet (or corrupt).
        // Keep `starting` inside the grace window; only expire to `aborted` afterwards.
        if (now() - (record.createdAt ?? 0) >= startingGraceMs) {
          return store.updateEasyagyRun(record.runId, { status: 'aborted' })
        }
        return record
      }
      if (!probe.error && probe.status !== 0) {
        return store.updateEasyagyRun(record.runId, { status: 'failed' })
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
    if (!record.parentSessionId || !currentParentId || currentParentId !== record.parentSessionId) {
      return { ok: false, error: makeToolError(`easyagy runId ${runId} does not belong to the current session`, 'OWNERSHIP_DENIED') }
    }
    try {
      ensureControlledRoot(easyagyRoot)
    } catch (error) {
      return { ok: false, error: makeToolError(`Controlled root check failed: ${error instanceof Error ? error.message : String(error)}`, 'PATH_DENIED') }
    }
    const dirCheck = validateControlledRunDir(record.runDir, easyagyRoot)
    if (!dirCheck.ok) {
      return { ok: false, error: makeToolError(`Controlled path check failed: ${dirCheck.reason}`, 'PATH_DENIED') }
    }
    return { ok: true, record }
  }

  const handleEasyagyWait = async (agent, args, signal = null) => {
    const owned = await verifyEasyagyOwnership(agent, args?.runId)
    if (!owned.ok) return owned.error
    let record = owned.record
    const store = getStore()

    if (record.status === 'starting') {
      record = await healStartingRun(record, signal)
    }

    if (TERMINAL_EASYAGY_STATUSES.has(record.status)) {
      const finalPath = join(record.runDir, 'final.json')
      const finalJson = readJsonSafe(finalPath)
      return makeJsonToolResult({
        runId: record.runId,
        status: record.status,
        terminal: true,
        result: compactEasyagyFinalJson(finalJson, finalPath),
      })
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

    const timeoutSec = Number.isInteger(args?.timeoutSec) && args.timeoutSec >= 1 && args.timeoutSec <= 300
      ? args.timeoutSec
      : EASYAGY_DEFAULT_WAIT_SEC
    const res = await spawnRunner(
      pythonBin,
      agyRunnerPath,
      ['wait', '--run-dir', record.runDir, '--timeout', `${timeoutSec}s`],
      { timeoutMs: (timeoutSec + 15) * 1000, signal },
    )

    const finalPath = join(record.runDir, 'final.json')
    const finalJson = readJsonSafe(finalPath)
    if (finalJson) {
      const nextStatus = mapFinalStatusToRunStatus(finalJson)
      await store.updateEasyagyRun(record.runId, { status: nextStatus })
      return makeJsonToolResult({
        runId: record.runId,
        status: nextStatus,
        terminal: true,
        result: compactEasyagyFinalJson(finalJson, finalPath),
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

    if (res.error) {
      // AbortSignal / timeout / spawn failure of the local wait probe says nothing about
      // the detached runner; keep the current status and let the caller retry.
      return makeToolError(`easyagy wait did not complete: ${res.error.message}`, 'EASYAGY_WAIT_ERROR')
    }
    if (res.status === 2) {
      // EXIT_USAGE: runner identity/args issue; do not permanently fail a possibly live run.
      if (record.status === 'starting') {
        return makeJsonToolResult({ runId: record.runId, status: 'starting', terminal: false })
      }
      return makeToolError(`easyagy wait rejected by runner: ${(res.stderr || stdout || 'EXIT_USAGE').trim()}`, 'EASYAGY_WAIT_FAILED')
    }

    await store.updateEasyagyRun(record.runId, { status: 'failed' })
    return makeToolError(`easyagy wait reported runner failure: ${(res.stderr || stdout || 'no final.json').trim()}`, 'EASYAGY_WAIT_FAILED')
  }

  const handleEasyagyCancel = async (agent, args, signal = null) => {
    const owned = await verifyEasyagyOwnership(agent, args?.runId)
    if (!owned.ok) return owned.error
    let record = owned.record
    const store = getStore()

    if (record.status === 'starting') {
      record = await healStartingRun(record, signal)
    }

    if (TERMINAL_EASYAGY_STATUSES.has(record.status)) {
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
      await store.updateEasyagyRun(record.runId, { status: 'aborted' })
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
      await store.updateEasyagyRun(record.runId, { status: nextStatus })
      return makeJsonToolResult({
        runId: record.runId,
        status: nextStatus,
        canceled: nextStatus === 'canceled',
        output: String(res.stdout ?? '').trim().slice(0, 500),
      })
    }

    if (res.error || res.status !== 0) {
      const detail = res.error ? res.error.message : (res.stderr || res.stdout || `exit code ${res.status}`).trim()
      return makeToolError(`easyagy cancel failed: ${detail}`, 'EASYAGY_CANCEL_FAILED')
    }

    await store.updateEasyagyRun(record.runId, { status: 'canceled' })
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
    if (roleCfg.runner === 'easyagy') {
      return dispatchEasyagy(agent, effectiveRole, roleCfg, args, signal)
    }
    return dispatchDshSubagent(agent, effectiveRole, roleCfg, args, signal)
  }

  return {
    get activeHandles() { return getHandles() },
    onAgentCreated,
    dispatchRole,
    handleEasyagyWait,
    handleEasyagyCancel,
    healStartingRun,
  }
}

export function apply(ctx) {
  const delegation = createRoleDelegation(ctx)
  const tools = getService(ctx, 'tools')
  const disposers = []

  // Register `agent/created` listener (serial awaited before step 1)
  ctx.on('agent/created', async payload => delegation.onAgentCreated(payload))

  // Register the 5 role delegation tools + easyagy_wait / easyagy_cancel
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
      // cwd is honored by the easyagy Host Runner (and forwarded to DSH
      // startActivation for dsh_subagent) only for the two roles that may run
      // through easyagy. Declaring it here makes it model-visible and keeps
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
      }
      disposers.push(tools.register({
        name: toolName,
        description: role === 'review'
          ? `Delegate a task to the DSH-Pure "review" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}). Pass stage:"design" for design/architecture review, stage:"dev" for implementation/code review, or omit (or stage:"standalone") for a standalone review.`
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
      name: 'easyagy_wait',
      description: 'Wait up to timeoutSec (default 120s) for a Host-managed easyagy run by runId.',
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
        await delegation.handleEasyagyWait(execCtx?.agent, args, execCtx?.signal ?? null),
      ),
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
      output: {
        schema: PURE_TOOL_OUTPUT_SCHEMA,
        render: renderPureToolOutput,
      },
      execute: async (args, execCtx) => canonicalToolValue(
        await delegation.handleEasyagyCancel(execCtx?.agent, args, execCtx?.signal ?? null),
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
