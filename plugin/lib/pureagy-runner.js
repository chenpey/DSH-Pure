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
const STARTING_GRACE_MS = 60_000
const PUREAGY_DEFAULT_WAIT_SEC = 120
const PUREAGY_GRACE_SEC = 30
const WAIT_DEDUP_WINDOW_MS = 15_000
const MAX_RUNNER_OUTPUT_BYTES = 256 * 1024
const MAX_JSON_ARTIFACT_BYTES = 8 * 1024 * 1024

const SUPERVISOR_IDENTITY_FILE = '.pureagy-supervisor.json'
const IDENTITY_UNAVAILABLE_RE = /no readable \.pureagy-supervisor\.json|supervisor identity is invalid/u
const RUNNER_GONE_RE = /runner is gone|lock is held but process group \d+ is gone|runner exited without final\.json/u

// Cap runner error excerpts to 3 KiB of UTF-16 code units (fixing any split
// trailing high surrogate) so combined `content` + `error.message` stays well
// below the 8192-char compaction pruner threshold even for astral-plane text.
const MAX_TOOL_ERROR_OUTPUT_CHARS = 3 * 1024

// Key errors go to stdout while warnings land on stderr; combine both so neither masks the other.
function combineRunnerOutput(res) {
  return [res?.stderr, res?.stdout]
    .map(part => String(part ?? '').trim())
    .filter(Boolean)
    .join('\n')
}

/**
 * Slice `text` to at most `maxChars` UTF-16 code units without splitting a
 * trailing high surrogate.
 */
function sliceSafe(text, maxChars) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  let end = maxChars
  const lastCode = s.charCodeAt(end - 1)
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) end -= 1
  return s.slice(0, end)
}

/** Host `res.error` may be any thrown value; keep its text bounded and printable. */
function runnerErrorText(error, maxChars = 300) {
  return sliceSafe(error instanceof Error ? error.message : error, maxChars)
}

function boundRunnerErrorOutput(text, maxChars = MAX_TOOL_ERROR_OUTPUT_CHARS) {
  const s = String(text ?? '').trim()
  if (s.length <= maxChars) return s
  const prefix = sliceSafe(s, maxChars)
  return `${prefix}… [truncated ${s.length - prefix.length} chars]`
}

// Cap the model-facing pureagy wait payload well below the compaction pruner's
// 8192-char threshold (cordis.patch.yml tool-result-pruner.thresholdChars)
// while keeping the JSON intact. 6 KiB of UTF-8 bytes is at most 6144 chars,
// leaving headroom for the surrounding tool-result envelope. The full artifact
// remains on disk at `final_file` under the controlled run directory.
const PUREAGY_WAIT_RESULT_MAX_BYTES = 6 * 1024
const PUREAGY_WAIT_RESPONSE_MAX_CHARS = 4 * 1024
// `progress` is echoed from the runner's stdout on every still-running wait; cap
// it so one pathological line cannot push the wait result past the pruner.
const PUREAGY_WAIT_PROGRESS_MAX_CHARS = 1024
// Bytes reserved for the optional `response`/`responseTruncated`/`responseBytes`
// members when sizing the response excerpt against the 6 KiB payload cap.
const PUREAGY_WAIT_RESPONSE_ENVELOPE_BYTES = 160
// Scalar-only summary used when even the compacted result is too large. Any
// other pureagy field (init.tools, warnings, ...) can be arbitrarily large.
const PUREAGY_WAIT_SUMMARY_KEYS = Object.freeze([
  'mode', 'model', 'effort', 'state', 'final_status', 'runner_exit_code',
  'timed_out', 'canceled', 'structured_output_valid', 'duration_seconds',
  'run_dir', 'final_file',
])
const PUREAGY_WAIT_SCALAR_MAX_CHARS = 256

function defaultPureagyRoot() {
  return join(tmpdir(), 'dsh-pure-pureagy')
}

// `specRef` is a path/identifier, never free-form text: collapse it onto one line
// and bound it before it is persisted or prepended to the runner brief.
const SPEC_REF_MAX_CHARS = 512

export function normalizeSpecRef(raw) {
  if (typeof raw !== 'string') return ''
  const collapsed = raw.replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/gu, ' ').trim()
  if (collapsed.length <= SPEC_REF_MAX_CHARS) return collapsed
  return Array.from(collapsed).slice(0, SPEC_REF_MAX_CHARS).join('').trim()
}

/**
 * Brief header carrying the frozen-spec pointer (and optional authorized writeSet
 * for `dev`). Without it `specRef` would only flip a boolean in the run record
 * and the delegated agent would never learn where the frozen spec lives.
 */
export function specRefBriefHeader(specRef, mode, writeSet = null) {
  const lines = []
  if (specRef) {
    lines.push(`冻结规格（specRef）：${specRef}`)
    if (mode === 'review') {
      lines.push('审查以该冻结规格为唯一形态基准：凡该规格或本简报未定义的输入形态，findings[].specScope 标 "out-of-spec"，只记入残余边界或上呈用户决策，不要求扩写实现分支。')
    } else if (mode === 'dev') {
      lines.push('施工硬约束：动手前先用 read 读取该冻结规格顶部《冻结施工规格》（忽略文末已排除备选方案附录）；严格按规格锁定的文件清单、复用符号、接口签名、单一校验边界、非目标与闭合 E2E 测试计划落地，内部信任区禁加重复防御分支与白盒防御单测；凡遇规格未定义输入形态或仓库现状与规格前提冲突，立即停写回报主代理，严禁擅自扩写分支或改契约。')
    }
  }
  if (mode === 'dev' && Array.isArray(writeSet) && writeSet.length > 0) {
    lines.push(`授权写集（writeSet）：${writeSet.join(', ')}`)
    lines.push('写集硬约束：仅允许创建或修改上述 writeSet 内的路径；未列入文件（含前置只读锁定的红测文件与相邻模块）一律只读禁改，确需越界时停写回报主代理。')
  }
  return lines.length > 0 ? `${lines.join('\n')}\n\n` : ''
}

/**
 * Bound the still-running `progress` excerpt echoed from runner stdout, so a long
 * line from the supervisor cannot push the wait result past the pruner threshold.
 */
function boundProgress(stdout) {
  const text = String(stdout ?? '').split('\n').slice(0, 4).join('\n')
  if (text.length <= PUREAGY_WAIT_PROGRESS_MAX_CHARS) return text
  // Count code points so a truncation never splits a surrogate pair or adds a
  // spurious ellipsis when astral characters fit within the code-point budget.
  const chars = Array.from(text)
  if (chars.length <= PUREAGY_WAIT_PROGRESS_MAX_CHARS) return text
  return `${chars.slice(0, PUREAGY_WAIT_PROGRESS_MAX_CHARS).join('')}…`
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

/**
 * Inspect `final.json` under `runDir` without spawning a subprocess; returns the
 * mapped terminal status if a valid artifact is already on disk, or `null`.
 */
export function readPureagyFinalStatus(runDir) {
  if (typeof runDir !== 'string' || runDir.length === 0) return null
  const finalJson = readJsonSafe(join(runDir, 'final.json'))
  return finalJson ? mapFinalStatusToRunStatus(finalJson) : null
}

function boundScalar(value, maxChars = PUREAGY_WAIT_SCALAR_MAX_CHARS) {
  if (typeof value === 'string') {
    if (value.length <= maxChars) return value
    const chars = Array.from(value)
    return chars.length <= maxChars ? value : chars.slice(0, maxChars).join('')
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  return undefined
}

const PUREAGY_WAIT_MAX_WARNINGS = 3
const PUREAGY_WAIT_WARNING_MAX_CHARS = 200

function compactPureagySummary(pure, { includeWarnings = false } = {}) {
  if (!pure || typeof pure !== 'object' || Array.isArray(pure)) return undefined
  const summary = {}
  for (const key of PUREAGY_WAIT_SUMMARY_KEYS) {
    if (!Object.hasOwn(pure, key)) continue
    const value = boundScalar(pure[key])
    if (value !== undefined) summary[key] = value
  }
  // When structured output is invalid or the run failed, preserve up to 3 short
  // warnings so the primary diagnostic clue survives without bloating valid runs.
  if (includeWarnings && Array.isArray(pure.warnings) && pure.warnings.length > 0) {
    const boundedWarnings = pure.warnings
      .slice(0, PUREAGY_WAIT_MAX_WARNINGS)
      .map(w => boundScalar(typeof w === 'string' ? w : JSON.stringify(w), PUREAGY_WAIT_WARNING_MAX_CHARS))
      .filter(w => typeof w === 'string' && w.length > 0)
    if (boundedWarnings.length > 0) summary.warnings = boundedWarnings
  }
  return summary
}

/**
 * Truncate `text` so both its UTF-16 length and its UTF-8 byte length stay within
 * bounds, never splitting a surrogate pair. Returns the original text when it fits.
 */
function truncateToBudget(text, maxChars, maxBytes) {
  if (text.length <= maxChars && Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  let out = ''
  let bytes = 0
  for (const ch of text) {
    if (out.length + ch.length > maxChars) break
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return { text: out, truncated: true }
}

/**
 * Strip redundant payload from `final.json` for `pureagy_wait`:
 *  - when `isValidStructuredSuccess` holds, omit the duplicated `response` text;
 *  - otherwise keep a response excerpt bounded by the remaining byte budget
 *    (so multi-byte text never aborts straight to the metadata-only fallback);
 *  - always expose `final_file` so the main agent can read the intact file;
 *  - if the value still exceeds the cap, return a metadata-only projection
 *    instead of a truncated/corrupt JSON fragment.
 */
export function compactPureagyFinalJson(finalJson, finalPath = null) {
  if (!finalJson || typeof finalJson !== 'object' || Array.isArray(finalJson)) return finalJson
  const pure = finalJson.pureagy && typeof finalJson.pureagy === 'object' && !Array.isArray(finalJson.pureagy)
    ? finalJson.pureagy
    : null
  // The single structured-success predicate also gates status mapping and
  // out-of-spec counting: `structured_output_valid` alone is not a verdict
  // (`runner_exit_code !== 0` never counts), so its response excerpt stays visible.
  const structuredValid = isValidStructuredSuccess(finalJson) && finalJson.structured_output !== undefined
  const result = {}
  if (Object.hasOwn(finalJson, 'status')) result.status = finalJson.status
  if (Object.hasOwn(finalJson, 'conversation_id')) result.conversation_id = finalJson.conversation_id
  if (Object.hasOwn(finalJson, 'error')) result.error = finalJson.error
  if (structuredValid) {
    result.structured_output = finalJson.structured_output
  }
  if (pure) {
    // Slim first: `warnings`/`init.tools` are unbounded and would otherwise push a
    // perfectly good result over the cap on the very first measurement.
    const pureSummary = compactPureagySummary(pure, { includeWarnings: !structuredValid })
    if (pureSummary && Object.keys(pureSummary).length > 0) result.pureagy = pureSummary
  }
  if (finalPath) result.final_file = finalPath
  if (!structuredValid) {
    // Preserve any other small top-level fields except the already-handled
    // response and raw pureagy block (which was already projected above).
    for (const [key, value] of Object.entries(finalJson)) {
      if (key === 'response' || key === 'pureagy' || Object.hasOwn(result, key)) continue
      result[key] = value
    }
  }
  const resultBytes = () => Buffer.byteLength(JSON.stringify(result), 'utf8')
  if (!structuredValid && Object.hasOwn(finalJson, 'response')) {
    const response = finalJson.response
    if (typeof response === 'string') {
      // Size the excerpt against what is left of the byte cap: 4096 CJK chars are
      // ~12 KiB of UTF-8 and would otherwise skip straight to the summary fallback.
      const budget = Math.max(
        0,
        PUREAGY_WAIT_RESULT_MAX_BYTES - Buffer.byteLength(JSON.stringify({ ...result, response: '' }), 'utf8') - PUREAGY_WAIT_RESPONSE_ENVELOPE_BYTES,
      )
      const fitted = truncateToBudget(response, PUREAGY_WAIT_RESPONSE_MAX_CHARS, budget)
      result.response = fitted.text
      if (fitted.truncated) {
        result.responseTruncated = true
        result.responseBytes = Buffer.byteLength(response, 'utf8')
      }
      // JSON escaping (`"`, `\`, control chars) can inflate the excerpt slightly;
      // shrink it to fit rather than dropping the whole excerpt.
      for (let attempt = 0; attempt < 3 && resultBytes() > PUREAGY_WAIT_RESULT_MAX_BYTES; attempt++) {
        const excess = resultBytes() - PUREAGY_WAIT_RESULT_MAX_BYTES
        const shrunk = truncateToBudget(result.response, result.response.length, Math.max(0, Buffer.byteLength(result.response, 'utf8') - excess - 8))
        if (shrunk.text.length === result.response.length) break
        result.response = shrunk.text
        result.responseTruncated = true
        result.responseBytes = Buffer.byteLength(response, 'utf8')
      }
    } else {
      result.response = response
    }
  }
  const bytes = resultBytes()
  if (bytes > PUREAGY_WAIT_RESULT_MAX_BYTES) {
    const boundedConversationId = boundScalar(finalJson.conversation_id)
    const boundedError = boundScalar(finalJson.error)
    const pureSummary = compactPureagySummary(pure, { includeWarnings: !structuredValid })
    const so = finalJson.structured_output && typeof finalJson.structured_output === 'object' && !Array.isArray(finalJson.structured_output)
      ? finalJson.structured_output
      : null
    const boundedVerdict = so ? boundScalar(so.verdict, 64) : undefined
    const boundedSummary = so ? boundScalar(so.summary, 512) : undefined
    const fallback = {
      status: boundScalar(finalJson.status) ?? 'unknown',
      ...(boundedConversationId !== undefined ? { conversation_id: boundedConversationId } : {}),
      ...(boundedError !== undefined ? { error: boundedError } : {}),
      ...(boundedVerdict !== undefined ? { verdict: boundedVerdict } : {}),
      ...(boundedSummary !== undefined ? { summary: boundedSummary } : {}),
      structured_output_omitted: structuredValid || Object.hasOwn(finalJson, 'structured_output'),
      structured_output_bytes: Object.hasOwn(finalJson, 'structured_output')
        ? Buffer.byteLength(JSON.stringify(finalJson.structured_output ?? null), 'utf8')
        : 0,
      ...(pureSummary && Object.keys(pureSummary).length > 0 ? { pureagy: pureSummary } : {}),
      ...(finalPath ? { final_file: finalPath, hint: 'Full structured output is preserved at final_file; read it directly.' } : {}),
      result_truncated: true,
      result_bytes: bytes,
    }
    if (Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= PUREAGY_WAIT_RESULT_MAX_BYTES) return fallback
    // Pathological strings (status/error/path) must not defeat the hard cap.
    const minimal = {
      status: boundScalar(finalJson.status, 64) ?? 'unknown',
      ...(finalPath ? { final_file: boundScalar(finalPath, 512) } : {}),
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

    let forceSettleTimer = null
    const finish = result => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (forceSettleTimer !== null) clearTimeout(forceSettleTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolvePromise(result)
    }

    const killChild = () => {
      if (!child || child.killed) return
      try { child.kill('SIGKILL') } catch {}
    }

    const onAbort = () => {
      killChild()
      child?.stdout?.destroy?.()
      child?.stderr?.destroy?.()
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
      // If a grandchild inherited stdout/stderr pipes, `close` may never fire
      // after SIGKILL; force-settle shortly after so pending slots cannot leak.
      forceSettleTimer = setTimeout(() => {
        child?.stdout?.destroy?.()
        child?.stderr?.destroy?.()
        finish({
          status: null,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          error: new Error(`Runner timed out after ${timeoutMs}ms`),
        })
      }, 500)
      forceSettleTimer.unref?.()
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
      return makeToolError(`pureagy runner only supports design/review roles, got ${sliceSafe(String(role), 128)}`, 'INVALID_ROLE')
    }
    if (roleCfg?.runner !== 'pureagy') {
      return makeToolError(`${roleToolLabel(role)} is not configured for the pureagy runner`, 'INVALID_RUNNER')
    }
    const mode = role === 'design' ? 'design' : 'review'
    const brief = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!brief.trim()) {
      return makeToolError(`${roleToolLabel(role)} (pureagy) requires a non-empty prompt`, 'INVALID_ARGS')
    }
    // The frozen-spec pointer travels into the brief itself; the run record only
    // keeps `hasSpecRef` so `outOfSpecCount` counting stays a boolean gate.
    const specRef = normalizeSpecRef(args?.specRef)
    const briefText = specRef === '' ? brief : `${specRefBriefHeader(specRef, mode)}${brief}`

    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    if (!parentSessionId || typeof parentSessionId !== 'string') {
      return makeToolError('Cannot dispatch pureagy run without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }

    const cwdResolution = resolveWorkspaceCwd(agent, args?.cwd)
    if (!cwdResolution.ok) {
      return makeToolError(sliceSafe(cwdResolution.reason, 300), 'INVALID_CWD')
    }
    const cwd = cwdResolution.cwd

    const timeoutDuration = formatGoTimeoutSeconds(roleCfg.totalTimeoutSec)
    const model = roleModelOf(roleCfg) || null
    const runId = `agy-${mode}-${randomUUID()}`

    let canonicalRoot
    try {
      canonicalRoot = ensureControlledRoot(pureagyRoot)
    } catch (error) {
      return makeToolError(runnerErrorText(error), 'INVALID_RUN_DIR')
    }

    const runDir = join(canonicalRoot, runId)
    const dirCheck = validateControlledRunDir(runDir, canonicalRoot)
    if (!dirCheck.ok) {
      return makeToolError(sliceSafe(dirCheck.reason, 300), 'INVALID_RUN_DIR')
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
        hasSpecRef: specRef.length > 0,
        hardDeadlineAt: now() + (roleCfg.totalTimeoutSec + PUREAGY_GRACE_SEC + 60) * 1000,
      })
    } catch (error) {
      return makeToolError(
        `Failed to reserve pureagy run in storage: ${sliceSafe(error instanceof Error ? error.message : String(error), 300)}`,
        'STORAGE_ERROR',
      )
    }
    onRunReserved?.()

    const briefFile = join(canonicalRoot, `.brief-${runId}.md`)
    try {
      writeFileSync(briefFile, briefText, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      try { rmSync(briefFile, { force: true }) } catch {}
      try { await store.updatePureagyRun(runId, { status: 'aborted' }) } catch {}
      return makeToolError(
        `Failed to write pureagy brief file: ${sliceSafe(error instanceof Error ? error.message : String(error), 300)}`,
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
      const output = boundRunnerErrorOutput(combineRunnerOutput(res))
      const detail = res.error ? `${runnerErrorText(res.error)}${output ? `\n${output}` : ''}` : (output || `exit code ${res.status}`)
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
          const statusText = boundScalar(finalJson.status, 64) ?? 'unknown'
          const err = makeToolError(
            `pureagy start failed: ${detail} (final.json present with status=${statusText} mapped to ${nextStatus}; ${note})`,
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
      model: boundScalar(model, 128) ?? null,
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
      return { ok: false, error: makeToolError(`Storage unavailable: ${sliceSafe(error instanceof Error ? error.message : String(error), 300)}`, 'STORAGE_ERROR') }
    }
    if (!record) {
      return { ok: false, error: makeToolError(`Unknown pureagy runId: ${sliceSafe(runId, 256)}`, 'RUN_NOT_FOUND') }
    }
    const currentParentId = agent?.session?.id ?? agent?.id ?? null
    if (!record.parentSessionId || !currentParentId || currentParentId !== record.parentSessionId) {
      return { ok: false, error: makeToolError(`pureagy runId ${sliceSafe(runId, 256)} does not belong to the current session`, 'OWNERSHIP_DENIED') }
    }
    try {
      ensureControlledRoot(pureagyRoot)
    } catch (error) {
      return { ok: false, error: makeToolError(`Controlled root check failed: ${sliceSafe(error instanceof Error ? error.message : String(error), 300)}`, 'PATH_DENIED') }
    }
    const dirCheck = validateControlledRunDir(record.runDir, pureagyRoot)
    if (!dirCheck.ok) {
      return { ok: false, error: makeToolError(`Controlled path check failed: ${sliceSafe(dirCheck.reason, 300)}`, 'PATH_DENIED') }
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
        model: boundScalar(record.model, 128) ?? null,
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
        progress: boundProgress(stdout),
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
          `pureagy run ${sliceSafe(record.runId, 256)} could not be probed past its startup grace window (${runnerErrorText(res.error)}); marked failed and released its concurrency slot`,
          'PUREAGY_RUN_LOST',
        )
      }
      return makeToolError(
        `pureagy wait did not complete: ${runnerErrorText(res.error)} (the background run is still tracked; retry pureagy_wait with the same runId ${sliceSafe(record.runId, 256)} — do not start a new run)`,
        'PUREAGY_WAIT_ERROR',
      )
    }
    const combinedOutput = combineRunnerOutput(res)
    const boundedOutput = boundRunnerErrorOutput(combinedOutput)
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
            `pureagy run ${sliceSafe(record.runId, 256)} lost its runDir or supervisor identity (${boundedOutput || 'EXIT_USAGE'}); marked failed and released its concurrency slot`,
            'PUREAGY_RUN_LOST',
          )
        }
      }
      return makeToolError(`pureagy wait rejected by runner: ${boundedOutput || 'EXIT_USAGE'}`, 'PUREAGY_WAIT_FAILED')
    }

    await store.updatePureagyRun(record.runId, { status: 'failed' })
    return makeToolError(`pureagy wait reported runner failure: ${boundedOutput || 'no final.json'}`, 'PUREAGY_WAIT_FAILED')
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
        output: sliceSafe(String(res.stdout ?? '').trim(), 500),
      })
    }

    if (res.error || res.status !== 0) {
      const combinedOutput = combineRunnerOutput(res)
      const boundedOutput = boundRunnerErrorOutput(combinedOutput)
      const detail = res.error ? `${runnerErrorText(res.error)}${boundedOutput ? `\n${boundedOutput}` : ''}` : (boundedOutput || `exit code ${res.status}`)
      // Runner already gone without final.json, or runDir/identity missing/corrupt:
      // nothing left to cancel — settle to failed so the slot is not leaked.
      // Match semantic regexes against the full combined output so a long prefix never hides the marker.
      const identityMissing = existsSync(record.runDir) && !existsSync(join(record.runDir, SUPERVISOR_IDENTITY_FILE))
      const identityUnavailable = (res.status === 2 && identityMissing) || (res.status === 2 && IDENTITY_UNAVAILABLE_RE.test(combinedOutput))
      // Exit 2 identity-unavailable can be a half-written identity file right
      // after start; only release once past startingGraceMs. runDir loss and
      // confirmed runner-gone (exit 1) release immediately.
      const pastGrace = now() - (record.createdAt ?? record.updatedAt ?? 0) >= startingGraceMs
      const runnerGone = !existsSync(record.runDir)
        || (res.status === 1 && RUNNER_GONE_RE.test(combinedOutput))
        || (identityUnavailable && (pastGrace || record.status === 'running'))
      if (runnerGone) {
        const settleStatus = record.status === 'aborted' ? 'aborted' : 'failed'
        await store.updatePureagyRun(record.runId, { status: settleStatus })
        return makeJsonToolResult({
          runId: record.runId,
          status: settleStatus,
          canceled: false,
          note: `runner 已退出或 supervisor identity 不可用；marked ${settleStatus} and released its concurrency slot (${sliceSafe(detail, 300)})`,
        })
      }
      return makeToolError(`pureagy cancel failed: ${detail}`, 'PUREAGY_CANCEL_FAILED')
    }

    await store.updatePureagyRun(record.runId, { status: 'canceled' })
    return makeJsonToolResult({
      runId: record.runId,
      status: 'canceled',
      canceled: true,
      output: sliceSafe(String(res.stdout ?? '').trim(), 500),
    })
  }

  return {
    dispatchPureagy,
    healStartingRun,
    handlePureagyWait,
    handlePureagyCancel,
  }
}
