/**
 * Trusted Host `pureagy` Runner orchestration extracted from `role-delegation.js`.
 *
 * Owns:
 *  - Controlled run root & symlink-safe `runDir` validation
 *  - Async subprocess execution (`defaultSpawnRunner`) with SIGKILL timeout & AbortSignal
 *  - `final.json` structured-success predicate, status mapping, and 6 KiB payload compaction
 *  - `dispatchPureagy`, `healStartingRun`, `handlePureagyWait` (with TTL-evicted 15s dedup),
 *    and `handlePureagyCancel`
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { PUREAGY_ELIGIBLE_ROLES } from '../config.js'
import { TERMINAL_PUREAGY_STATUSES } from '../state-store.js'
import { BUNDLED_AGY_RUNNER, isStrictlyInside, resolveRealWithTail } from './shared.js'

// Based on the bundled runner's 15s supervisor start timeout + 45s safety margin.
export const STARTING_GRACE_MS = 60_000
export const PUREAGY_DEFAULT_WAIT_SEC = 120
export const PUREAGY_GRACE_SEC = 30
const WAIT_DEDUP_WINDOW_MS = 15_000
const MAX_RUNNER_OUTPUT_BYTES = 256 * 1024
const MAX_JSON_ARTIFACT_BYTES = 1024 * 1024

const SUPERVISOR_IDENTITY_FILE = '.pureagy-supervisor.json'
const IDENTITY_UNAVAILABLE_RE = /no readable \.pureagy-supervisor\.json|supervisor identity is invalid/u
const RUNNER_GONE_RE = /runner is gone|lock is held but process group \d+ is gone|runner exited without final\.json/u

// Key errors go to stdout while warnings land on stderr; combine both so neither masks the other.
function combineRunnerOutput(res) {
  return [res?.stderr, res?.stdout]
    .map(part => String(part ?? '').trim())
    .filter(Boolean)
    .join('\n')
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

export function defaultPureagyRoot() {
  return join(tmpdir(), 'dsh-pure-pureagy')
}

/**
 * Verify that `controlledRoot` is a real directory owned by the current user (not a symlink).
 */
export function ensureControlledRoot(controlledRoot) {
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
 * Run-status mapping and out-of-spec counting both call it,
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

/**
 * Async runner spawn (never blocks Host event loop) with hard timeout SIGKILL,
 * bounded stdout/stderr, and optional AbortSignal support.
 */
export function defaultSpawnRunner(pythonBin, runnerPath, args, { timeoutMs = 60_000, signal = null } = {}) {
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

export function createPureagyRunner({
  ctx,
  getStore,
  pureagyRoot = defaultPureagyRoot(),
  agyRunnerPath = BUNDLED_AGY_RUNNER,
  pythonBin = process.env.DSH_PURE_PYTHON_PATH ?? 'python3',
  spawnRunner = defaultSpawnRunner,
  now = () => Date.now(),
  startingGraceMs = STARTING_GRACE_MS,
  resolveWorkspaceCwd,
  roleModelOf,
  roleToolLabel,
  makeToolError,
  makeJsonToolResult,
  reviewRoles,
  onRunReserved = null,
}) {
  const waitDedup = new Map()
  const pruneWaitDedup = nowMs => {
    for (const [id, entry] of waitDedup) {
      if (nowMs - entry.at >= WAIT_DEDUP_WINDOW_MS) waitDedup.delete(id)
    }
  }

  /**
   * Dispatch a trusted Host `pureagy` run (`design` or `review` only).
   */
  const dispatchPureagy = async (agent, role, roleCfg, args, signal = null) => {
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
    onRunReserved?.()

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
    } catch (error) {
      res = { status: null, stdout: '', stderr: '', error }
    } finally {
      try { rmSync(briefFile, { force: true }) } catch {}
    }

    if (res.error || res.status !== 0) {
      const output = combineRunnerOutput(res)
      const detail = res.error ? `${res.error.message}${output ? `\n${output}` : ''}` : (output || `exit code ${res.status}`)
      const hasIdentity = existsSync(join(dirCheck.path, SUPERVISOR_IDENTITY_FILE))
      const hasFinal = existsSync(join(dirCheck.path, 'final.json'))
      if (hasFinal) {
        const finalJson = readJsonSafe(join(dirCheck.path, 'final.json'))
        if (finalJson) {
          const nextStatus = mapFinalStatusToRunStatus(finalJson)
          let released = true
          try { await store.updatePureagyRun(runId, { status: nextStatus }) } catch { released = false }
          const note = released
            ? `slot released for runId ${runId}`
            : `status persistence failed; track with pureagy_wait runId ${runId}`
          const err = makeToolError(
            `pureagy start failed: ${detail} (final.json present with status=${finalJson.status ?? 'unknown'} mapped to ${nextStatus}; ${note})`,
            'PUREAGY_START_FAILED',
          )
          if (err.error?.info) err.error.info.runId = runId
          return err
        }
        return makeToolError(
          `pureagy start failed: ${detail} (unreadable final.json present; track with pureagy_wait runId ${runId})`,
          'PUREAGY_START_FAILED',
        )
      }
      if (!hasIdentity) {
        // No supervisor or final artifact can self-heal this run: release the slot now.
        let released = true
        try { await store.updatePureagyRun(runId, { status: 'aborted' }) } catch { released = false }
        const note = released ? '' : ` (status persistence failed; reconcile runId ${runId})`
        const err = makeToolError(`pureagy start failed: ${detail}${note} (runId ${runId})`, 'PUREAGY_START_FAILED')
        if (err.error?.info) err.error.info.runId = runId
        return err
      }
      return makeToolError(
        `pureagy start failed: ${detail} (supervisor artifacts exist; track or cancel with pureagy_wait / pureagy_cancel runId ${runId})`,
        'PUREAGY_START_FAILED',
      )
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
      // A failed probe process (abort/timeout/ENOENT) says nothing about the
      // detached supervisor's health; never mark a healthy run aborted on it.
      if (probe.error) return record
      if (probe.status === 0 && String(probe.stdout ?? '').includes('WAIT status=running')) {
        return store.updatePureagyRun(record.runId, { status: 'running' })
      }
      if (probe.status === 2) {
        if (now() - (record.createdAt ?? 0) >= startingGraceMs) {
          return store.updatePureagyRun(record.runId, { status: 'aborted' })
        }
        return record
      }
      if (probe.status !== 0) {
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

    const terminalPayload = (status, finalPath, finalJson) => {
      let outOfSpecCount = 0
      if (reviewRoles.has(record.role) && record.hasSpecRef === true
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
      return makeJsonToolResult(terminalPayload(record.status, finalPath, finalJson))
    }

    if (record.status === 'starting' && !existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))) {
      return makeJsonToolResult({
        runId: record.runId,
        status: 'starting',
        terminal: false,
      })
    }

    const finalPath = join(record.runDir, 'final.json')
    const existingFinal = readJsonSafe(finalPath)
    if (existingFinal) {
      waitDedup.delete(record.runId)
      const nextStatus = mapFinalStatusToRunStatus(existingFinal)
      await store.updatePureagyRun(record.runId, { status: nextStatus })
      return makeJsonToolResult(terminalPayload(nextStatus, finalPath, existingFinal))
    }

    const timeoutSec = typeof args?.timeoutSec === 'number' && Number.isFinite(args.timeoutSec)
      ? Math.min(300, Math.max(1, Math.round(args.timeoutSec)))
      : PUREAGY_DEFAULT_WAIT_SEC
    const nowMs = now()
    pruneWaitDedup(nowMs)
    const lastWait = waitDedup.get(record.runId)
    if (lastWait && lastWait.timeoutSec === timeoutSec && nowMs - lastWait.at < WAIT_DEDUP_WINDOW_MS) {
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
      const recordedAt = now()
      pruneWaitDedup(recordedAt)
      waitDedup.set(record.runId, { timeoutSec, at: recordedAt, payload })
      return makeJsonToolResult(payload)
    }

    if (res.error) {
      // A `starting` run past grace whose runner subprocess cannot even run
      // (persistent ENOENT/timeout) must not hold a shard slot forever.
      if (record.status === 'starting' && now() - (record.createdAt ?? record.updatedAt ?? 0) >= startingGraceMs) {
        await store.updatePureagyRun(record.runId, { status: 'failed' })
        return makeToolError(
          `pureagy run ${record.runId} could not be probed past its startup grace window (${res.error.message}); marked failed and released its concurrency slot`,
          'PUREAGY_RUN_LOST',
        )
      }
      return makeToolError(
        `pureagy wait did not complete: ${res.error.message} (the background run is still tracked; retry pureagy_wait with the same runId ${record.runId} — do not start a new run)`,
        'PUREAGY_WAIT_ERROR',
      )
    }
    const combinedOutput = combineRunnerOutput(res)
    if (res.status === 2) {
      if (record.status === 'starting') {
        if (now() - (record.createdAt ?? 0) >= startingGraceMs) {
          await store.updatePureagyRun(record.runId, { status: 'aborted' })
          return makeJsonToolResult({ runId: record.runId, status: 'aborted', terminal: true, result: null })
        }
        return makeJsonToolResult({ runId: record.runId, status: 'starting', terminal: false })
      }
      // A missing runDir never self-heals and is released immediately (same as
      // cancel); missing/corrupt identity inside the runDir waits for grace.
      const runDirMissing = !existsSync(record.runDir)
      const identityUnavailable = runDirMissing
        || !existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))
        || IDENTITY_UNAVAILABLE_RE.test(combinedOutput)
      if (identityUnavailable) {
        if (runDirMissing || now() - (record.createdAt ?? record.updatedAt ?? 0) >= startingGraceMs) {
          await store.updatePureagyRun(record.runId, { status: 'failed' })
          return makeToolError(
            `pureagy run ${record.runId} lost its runDir or supervisor identity (${(combinedOutput || 'EXIT_USAGE').trim()}); marked failed and released its concurrency slot`,
            'PUREAGY_RUN_LOST',
          )
        }
      }
      return makeToolError(`pureagy wait rejected by runner: ${(combinedOutput || 'EXIT_USAGE').trim()}`, 'PUREAGY_WAIT_FAILED')
    }

    await store.updatePureagyRun(record.runId, { status: 'failed' })
    return makeToolError(`pureagy wait reported runner failure: ${(combinedOutput || 'no final.json').trim()}`, 'PUREAGY_WAIT_FAILED')
  }

  const handlePureagyCancel = async (agent, args, signal = null) => {
    const owned = await verifyPureagyOwnership(agent, args?.runId)
    if (!owned.ok) return owned.error
    let record = owned.record
    const store = getStore()
    waitDedup.delete(record.runId)

    if (record.status === 'starting') {
      record = await healStartingRun(record, signal)
    }

    if (TERMINAL_PUREAGY_STATUSES.has(record.status)) {
      const hasIdentity = existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))
      if (!(record.status === 'aborted' && hasIdentity)) {
        return makeJsonToolResult({
          runId: record.runId,
          status: record.status,
          canceled: record.status === 'canceled' || record.status === 'aborted',
          idempotent: true,
        })
      }
    }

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
      const output = combineRunnerOutput(res)
      const detail = res.error ? `${res.error.message}${output ? `\n${output}` : ''}` : (output || `exit code ${res.status}`)
      // Runner already gone without final.json, or runDir/identity missing/corrupt:
      // nothing left to cancel — settle to failed so the slot is not leaked.
      const identityMissing = existsSync(record.runDir) && !existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))
      const identityUnavailable = (res.status === 2 && identityMissing) || (res.status === 2 && IDENTITY_UNAVAILABLE_RE.test(output))
      // Exit 2 identity-unavailable can be a half-written identity file right
      // after start; only release once past startingGraceMs. runDir loss and
      // confirmed runner-gone (exit 1) release immediately.
      const pastGrace = now() - (record.createdAt ?? record.updatedAt ?? 0) >= startingGraceMs
      const runnerGone = !existsSync(record.runDir)
        || (res.status === 1 && RUNNER_GONE_RE.test(output))
        || (identityUnavailable && (pastGrace || record.status === 'running'))
      if (runnerGone) {
        const settleStatus = record.status === 'aborted' ? 'aborted' : 'failed'
        await store.updatePureagyRun(record.runId, { status: settleStatus })
        return makeJsonToolResult({
          runId: record.runId,
          status: settleStatus,
          canceled: false,
          note: `runner 已退出或 supervisor identity 不可用；marked ${settleStatus} and released its concurrency slot (${detail.slice(0, 300)})`,
        })
      }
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

  return {
    dispatchPureagy,
    healStartingRun,
    handlePureagyWait,
    handlePureagyCancel,
  }
}
