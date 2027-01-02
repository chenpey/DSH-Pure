/**
 * Pure JS ACP v1 (JSON-RPC over NDJSON stdio) client for `agy acp`.
 *
 * Pure Node built-ins only (`node:*`): this module must stay reusable outside
 * EasyDev and never imports business guards, config or state modules.
 * Permission decisions are delegated to an injected `permissionPolicy` callback
 * and fail closed to deny whenever that policy is absent, throws or misbehaves.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { resolve as resolvePath } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export const AGY_ACP_PROTOCOL_VERSION = 1
export const MACOS_SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec'

export const FORBIDDEN_OTHER_TOOL_NAMES = Object.freeze(new Set([
  'invoke_subagent',
  'swarm',
  'run_workflow',
  'schedule',
  'manage_task',
  'define_subagent',
  'manage_subagents',
  'ask_question',
]))

const FORBIDDEN_TOOL_PREFIX_RE = /^(?:default_api:|mcp__[^\s/\\]+?__)/
const TOOL_NAME_SEGMENT_SPLIT_RE = /:|__|\./
const TOOL_NAME_DISALLOWED_SEGMENT_RE = /[\s/\\]/
const TOOL_NAME_STRIP_RE = /[_\-\s]+/g
const TOOL_CALL_ID_PREFIX_RE = /^(.+?)-\d+(?:-\d+)?$/

export function normalizeAgyToolName(raw) {
  if (typeof raw !== 'string') return ''
  let value = raw.trim().toLowerCase()
  while (FORBIDDEN_TOOL_PREFIX_RE.test(value)) {
    value = value.replace(FORBIDDEN_TOOL_PREFIX_RE, '')
  }
  if (!TOOL_NAME_DISALLOWED_SEGMENT_RE.test(value) && TOOL_NAME_SEGMENT_SPLIT_RE.test(value)) {
    const segments = value.split(TOOL_NAME_SEGMENT_SPLIT_RE)
    value = segments[segments.length - 1]
  }
  return value.replace(TOOL_NAME_STRIP_RE, '')
}

const FORBIDDEN_OTHER_TOOL_CANONICAL_MAP = Object.freeze(Object.assign(
  Object.create(null),
  Object.fromEntries([...FORBIDDEN_OTHER_TOOL_NAMES].map(name => [normalizeAgyToolName(name), name])),
))

export function matchForbiddenOtherTool({ name, title, kind, toolCallId } = {}) {
  const nameKey = normalizeAgyToolName(name)
  if (nameKey && FORBIDDEN_OTHER_TOOL_CANONICAL_MAP[nameKey]) {
    return FORBIDDEN_OTHER_TOOL_CANONICAL_MAP[nameKey]
  }
  if (typeof name === 'string' && name.trim() !== '') return null
  const normalizedKind = kind == null ? '' : (typeof kind === 'string' ? kind.trim().toLowerCase() : null)
  if (normalizedKind !== '' && normalizedKind !== 'other') return null
  const titleKey = normalizeAgyToolName(title)
  if (titleKey && FORBIDDEN_OTHER_TOOL_CANONICAL_MAP[titleKey]) {
    return FORBIDDEN_OTHER_TOOL_CANONICAL_MAP[titleKey]
  }
  if (typeof toolCallId === 'string') {
    const idMatch = TOOL_CALL_ID_PREFIX_RE.exec(toolCallId.trim())
    if (idMatch) {
      const prefixKey = normalizeAgyToolName(idMatch[1])
      if (prefixKey && FORBIDDEN_OTHER_TOOL_CANONICAL_MAP[prefixKey]) {
        return FORBIDDEN_OTHER_TOOL_CANONICAL_MAP[prefixKey]
      }
    }
  }
  return null
}

const DEFAULT_ARGS = ['acp', '--sandbox', '--process-per-session']
const MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_STDERR_BYTES = 32 * 1024
const DEFAULT_CANCEL_GRACE_MS = 5_000
const DEFAULT_KILL_GRACE_MS = 2_000
const DEFAULT_START_TIMEOUT_MS = 30_000

const AUTH_HINT = '请先在终端运行 `agy` 或 `agy acp --login` 完成登录。'
const AUTH_RE = /auth(?:enticat|oriz)?|log[ _-]?in|sign[ _-]?in|not\s+logged|credential/i
const ENV_BLOCK_RE = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)(?:$|_)/i
const TIER_SUFFIX_RE = /-(low|medium|high|xhigh)$/

const ENV_ALLOW_EXACT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'NO_PROXY',
  'SYSTEMROOT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC',
])

const AGY_ERROR_CODES = new Set([
  'AGY_SPAWN_FAILED',
  'AGY_PROCESS_EXITED',
  'AGY_NOT_AUTHENTICATED',
  'AGY_PROTOCOL_ERROR',
  'AGY_MODE_DRIFT',
  'AGY_FORBIDDEN_TOOL',
  'AGY_TIMEOUT',
  'AGY_CANCELED',
  'AGY_RPC_ERROR',
  'AGY_SESSION_NOT_FOUND',
])

// ACP `-32002` is the generic ResourceNotFound code, so it only means "the agy
// session is gone" when the message names a session — mapping a bare -32002
// (e.g. a missing model in round 1) would misreport a start failure as a
// resume failure and break `provider: 'auto'` failover.
const SESSION_NOT_FOUND_RPC_CODE = -32002
const SESSION_NOT_FOUND_HINT = '无法续聊；请重新派发对应角色工具。'

const NOOP = () => {}
const DEFAULT_LOGGER = { warn: NOOP, error: NOOP, info: NOOP, debug: NOOP }

/**
 * Whitelist + blacklist (`blacklist wins`) environment sanitizer for `agy`.
 * Matching is case-insensitive while the original key casing is preserved so
 * Windows variables such as `SystemRoot` and `Path` keep working.
 */
export function buildAgyEnv(baseEnv = process.env) {
  const clean = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (typeof value !== 'string') continue
    const upper = key.toUpperCase()
    const allowed = ENV_ALLOW_EXACT.has(upper)
      || upper.startsWith('LC_')
      || upper.startsWith('XDG_')
      || upper.endsWith('_PROXY')
    if (!allowed) continue
    if (ENV_BLOCK_RE.test(key)) continue
    clean[key] = value
  }
  return clean
}

/**
 * Classify any failure (RPC rejection, spawn error, timeout, exit, plain Error)
 * into the public `AGY_*` error taxonomy. Auth detection runs first for every
 * stage and always returns the actionable Chinese login hint.
 */
export function classifyAgyError(error) {
  const rpcCode = error?.rpcCode
    ?? (typeof error?.code === 'number' ? error.code : undefined)
    ?? error?.error?.code
  const message = typeof error?.rpcMessage === 'string'
    ? error.rpcMessage
    : typeof error?.message === 'string'
      ? error.message
      : typeof error?.error?.message === 'string'
        ? error.error.message
        : String(error ?? '')

  if (error?.code === 'AGY_NOT_AUTHENTICATED' || rpcCode === -32000 || AUTH_RE.test(message)) {
    return { code: 'AGY_NOT_AUTHENTICATED', retryable: false, message: AUTH_HINT }
  }
  if (error?.code === 'AGY_SESSION_NOT_FOUND'
    || (rpcCode === SESSION_NOT_FOUND_RPC_CODE && /session/i.test(message))
    || /session not found/i.test(message)) {
    return { code: 'AGY_SESSION_NOT_FOUND', retryable: false, message: `agy 会话已不存在或不可用（${message}）：${SESSION_NOT_FOUND_HINT}` }
  }
  if (typeof error?.code === 'string' && AGY_ERROR_CODES.has(error.code)) {
    return {
      code: error.code,
      retryable: error.code === 'AGY_TIMEOUT' || error.code === 'AGY_PROCESS_EXITED',
      message,
    }
  }
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return { code: 'AGY_CANCELED', retryable: false, message }
  }
  if (error?.code === 'ENOENT' || (typeof error?.syscall === 'string' && error.syscall.startsWith('spawn'))) {
    return { code: 'AGY_SPAWN_FAILED', retryable: false, message }
  }
  return { code: 'AGY_RPC_ERROR', retryable: false, message }
}

/**
 * Map an ACP `session/prompt` stopReason to a run status. Unknown non-empty
 * reasons fail rather than silently reporting success.
 */
export function mapStopReasonToStatus(stopReason, warnings) {
  if (stopReason == null || stopReason === '' || stopReason === 'end_turn') return 'completed'
  if (stopReason === 'cancelled' || stopReason === 'canceled') return 'canceled'
  if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests' || stopReason === 'refusal') return 'failed'
  if (Array.isArray(warnings)) warnings.push(`Unknown ACP stopReason: ${String(stopReason)}`)
  return 'failed'
}

function makeAgyError(classified, extra = {}) {
  const error = new Error(classified.message)
  error.code = classified.code
  if (extra.rpcCode !== undefined || classified.code === 'AGY_RPC_ERROR') {
    if (extra.rpcCode !== undefined) error.rpcCode = extra.rpcCode
    if (extra.rpcMessage !== undefined) error.rpcMessage = extra.rpcMessage
  }
  return error
}

function toAgyError(error, fallbackCode) {
  const classified = classifyAgyError(error)
  if (fallbackCode && classified.code === 'AGY_RPC_ERROR' && !error?.rpcCode && typeof error?.code !== 'number') {
    classified.code = fallbackCode
  }
  return makeAgyError(classified, { rpcCode: error?.rpcCode, rpcMessage: error?.rpcMessage })
}

function safeRealpath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return null
  try {
    return realpathSync(targetPath)
  } catch {
    return resolvePath(targetPath)
  }
}

function escapeSbplString(value) {
  return String(value).replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')
}

/**
 * Detect whether macOS Seatbelt (`sandbox-exec`) is available to enforce an
 * OS-level read-only workspace sandbox for read-only `agy` roles.
 */
export function canUseMacOsReadOnlySandbox({ platform = process.platform, sandboxExecPath = MACOS_SANDBOX_EXEC_BIN } = {}) {
  return platform === 'darwin'
    && typeof sandboxExecPath === 'string'
    && sandboxExecPath !== ''
    && existsSync(sandboxExecPath)
}

/**
 * Build a macOS Seatbelt SBPL profile (last-match-wins) that blocks all writes
 * under `cwd` (and `$HOME` outside agy's own runtime state/cache directories)
 * while still allowing `agy` to run read-only shell commands and talk to its
 * backend.
 */
export function buildMacOsReadOnlySeatbeltProfile({ cwd, home = homedir(), tmpDir = tmpdir() } = {}) {
  const lines = [
    '(version 1)',
    '(allow default)',
  ]
  const homeReal = safeRealpath(home)
  if (homeReal) {
    const escHome = escapeSbplString(homeReal)
    lines.push(`(deny file-write* (subpath "${escHome}"))`)
    lines.push(`(allow file-write* (subpath "${escHome}/.gemini"))`)
    lines.push(`(allow file-write* (subpath "${escHome}/Library/Caches"))`)
    lines.push(`(allow file-write* (subpath "${escHome}/Library/Application Support/antigravity-cli"))`)
  }
  const allowedTmp = new Set(['/private/tmp'])
  const tmpReal = safeRealpath(tmpDir)
  if (tmpReal) allowedTmp.add(tmpReal)
  for (const dir of allowedTmp) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(dir)}"))`)
  }
  const cwdReal = safeRealpath(cwd)
  if (cwdReal) {
    // Placed last (last-match-wins) so `cwd` stays strictly read-only even
    // when it lives inside `$HOME` or `/private/tmp`.
    lines.push(`(deny file-write* (subpath "${escapeSbplString(cwdReal)}"))`)
  }
  return lines.join('\n')
}

/**
 * Create an ACP v1 client bound to a single `agy acp` child process. With
 * `resumeSessionId`, `start()` rehydrates that existing agy session
 * (`session/resume`, else `session/load`) instead of `session/new`.
 */
export function createAgyAcpClient(options = {}) {
  const {
    cwd,
    agyBin = 'agy',
    args = DEFAULT_ARGS,
    env,
    now = () => Date.now(),
    logger = DEFAULT_LOGGER,
    onEvent,
    permissionPolicy,
    spawn = nodeSpawn,
    maxLineBytes = MAX_LINE_BYTES,
    cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    // When set, `start()` rehydrates this agy session instead of creating a new
    // one (`session/resume`, or `session/load` when resume is not advertised).
    resumeSessionId = null,
    readOnlySandbox = false,
    sandboxExecPath = MACOS_SANDBOX_EXEC_BIN,
    platform = process.platform,
    home = homedir(),
    tmpDir = tmpdir(),
  } = options

  const log = { ...DEFAULT_LOGGER, ...(logger ?? {}) }
  const detached = platform !== 'win32'
  const spawnArgs = Array.isArray(args) ? [...args] : [...DEFAULT_ARGS]
  const spawnEnv = buildAgyEnv(env ?? process.env)
  const readOnlySandboxActive = Boolean(
    readOnlySandbox
    && typeof cwd === 'string'
    && cwd.trim() !== ''
    && canUseMacOsReadOnlySandbox({ platform, sandboxExecPath }),
  )

  let child = null
  let childSpawned = false
  let childExited = false
  let transportClosed = false
  let transportError = null
  let disposed = false
  let startPromise = null

  let nextId = 1
  const pending = new Map()
  const timers = new Set()
  const decoder = new StringDecoder('utf8')
  let lineBuffer = ''
  let stderrBuffer = Buffer.alloc(0)

  let sessionId = null
  let phase = 'idle'
  let text = ''
  const toolCalls = []
  let deniedPermissionCount = 0
  const deniedEvents = []
  const MAX_DENIED_EVENTS = 20
  const warnings = []
  let lastActivityAt = now()
  let lastUpdateAt = lastActivityAt
  let configOptions = []
  let currentModeId = null
  let pinnedModeId = null
  let resumedVia = null
  // True while a `session/load` replay is in flight (see doStart).
  let suppressEvents = false

  // Text / tool-call / denial counters are ROUND-scoped: one client instance is
  // one agy round. `session/load` replays the whole prior conversation as
  // `session/update` notifications before its response (verified on agy 1.6.4),
  // so they must be dropped again after the resume completes.
  function resetRoundState() {
    text = ''
    toolCalls.length = 0
    deniedPermissionCount = 0
    deniedEvents.length = 0
  }

  const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']

  // Aggregate the recorded tool calls by ACP `ToolKind` for audit telemetry:
  // missing or unknown kinds fold into `other`; only non-zero counts are kept.
  function summarizeToolKindCounts() {
    const counts = {}
    for (const item of toolCalls) {
      const kind = typeof item?.kind === 'string' && TOOL_KINDS.includes(item.kind) ? item.kind : 'other'
      counts[kind] = (counts[kind] ?? 0) + 1
    }
    return counts
  }

  let cancelSent = false
  let sigtermSent = false
  let termTimer = null
  let killTimer = null

  function touch() {
    lastActivityAt = now()
  }

  function scheduleTimer(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      fn()
    }, ms)
    timer.unref?.()
    timers.add(timer)
    return timer
  }

  function clearTrackedTimer(timer) {
    if (timer === null) return
    clearTimeout(timer)
    timers.delete(timer)
  }

  function clearAllTimers() {
    for (const timer of timers) {
      if (timer === termTimer || timer === killTimer) continue
      clearTimeout(timer)
      timers.delete(timer)
    }
  }

  function writeFrame(message) {
    if (!child?.stdin || childExited) {
      throw makeAgyError({ code: 'AGY_PROCESS_EXITED', message: 'agy process is not running' })
    }
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  function failAllPending(error) {
    const entries = [...pending.values()]
    pending.clear()
    for (const entry of entries) {
      clearTrackedTimer(entry.timer)
      entry.reject(error)
    }
  }

  function destroyChildProcess() {
    if (!child) return
    try { child.stdin?.destroy?.() } catch { /* best effort teardown */ }
    sendSignal('SIGKILL')
  }

  function failProtocol(message, code = 'AGY_PROTOCOL_ERROR') {
    if (transportClosed) return
    transportClosed = true
    phase = 'failed'
    clearAllTimers()
    const error = makeAgyError({ code, message })
    transportError = error
    failAllPending(error)
    destroyChildProcess()
  }

  function handleChildError(error) {
    if (transportClosed) return
    transportClosed = true
    phase = 'failed'
    clearAllTimers()
    const fallback = (!childSpawned || error?.code === 'ENOENT') ? 'AGY_SPAWN_FAILED' : 'AGY_PROCESS_EXITED'
    const wrapped = toAgyError(error, fallback)
    failAllPending(wrapped)
    log.warn?.('agy ACP child error:', wrapped.message)
  }

  function handleChildExit(exitCode, signal) {
    if (childExited) return
    childExited = true
    clearAllTimers()
    const wasTransportClosed = transportClosed
    transportClosed = true
    if (!disposed && phase !== 'failed') phase = 'exited'
    if (disposed) phase = 'closed'
    if (wasTransportClosed && pending.size === 0) return
    const code = childSpawned ? 'AGY_PROCESS_EXITED' : 'AGY_SPAWN_FAILED'
    const detail = exitCode !== undefined || signal !== undefined
      ? `agy ACP process exited (code=${exitCode ?? null}, signal=${signal ?? null})`
      : 'agy ACP process exited'
    failAllPending(makeAgyError({ code, message: detail }))
  }

  function sendSignal(signal) {
    if (!child || childExited) return
    try {
      if (detached && child.pid != null) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch (error) {
      // A process group can be gone (or nonexistent for an injected child handle)
      // while `child.kill` still resolves delivery; ESRCH itself is ignored.
      if (error?.code === 'ESRCH') {
        try { child.kill(signal) } catch { /* ignore ESRCH on teardown */ }
      }
    }
  }

  function escalateKill() {
    killTimer = null
    if (childExited) return
    sendSignal('SIGKILL')
    try { child?.stdin?.end?.() } catch { /* ignore EPIPE on closing stdin */ }
    // Do not leave callers hanging if a broken child ignores group SIGKILL delivery.
    failAllPending(makeAgyError({ code: 'AGY_PROCESS_EXITED', message: 'agy process killed (SIGKILL)' }))
  }

  function escalateTerm() {
    termTimer = null
    if (childExited) return
    if (!sigtermSent) {
      sigtermSent = true
      sendSignal('SIGTERM')
    }
    if (killTimer === null) killTimer = scheduleTimer(escalateKill, killGraceMs)
  }

  function checkModeDrift(observedModeId, source) {
    if (pinnedModeId === null || typeof observedModeId !== 'string' || observedModeId === '' || observedModeId === pinnedModeId) {
      return false
    }
    const msg = `agy 运行期权限模式漂移：期望 ${pinnedModeId}，实际变为 ${observedModeId}（来源：${source}），已立即终止子进程`
    warnings.push(msg)
    log.warn?.(msg)
    failProtocol(msg, 'AGY_MODE_DRIFT')
    return true
  }

  function mergeConfigOptions(list, source = 'config_option') {
    if (!Array.isArray(list)) return false
    let drifted = false
    for (const option of list) {
      if (!option || typeof option.id !== 'string') continue
      const index = configOptions.findIndex(item => item.id === option.id)
      const merged = index >= 0 ? { ...configOptions[index], ...option } : { ...option }
      if (index >= 0) configOptions[index] = merged
      else configOptions.push(merged)
      if ((merged.id === 'mode' || merged.category === 'mode') && typeof option.currentValue === 'string') {
        currentModeId = option.currentValue
        if (checkModeDrift(option.currentValue, source)) {
          drifted = true
          break
        }
      }
    }
    return drifted
  }

  function emitEvent(event) {
    if (suppressEvents) return
    if (typeof onEvent !== 'function') return
    try { onEvent(event) } catch (error) { log.warn?.('agy onEvent handler failed:', error?.message) }
  }

  function handleSessionUpdate(update) {
    if (!update || typeof update !== 'object') return
    const kind = update.sessionUpdate
    // Slash-command catalogs are large and arrive after every prompt; ignoring
    // them also prevents their text payloads from polluting assistant text.
    if (kind === 'available_commands_update') return

    touch()
    lastUpdateAt = lastActivityAt

    switch (kind) {
      case 'agent_message_chunk': {
        if (update.content?.type === 'text' && typeof update.content.text === 'string') {
          text += update.content.text
          emitEvent({ type: 'agent_message_chunk', text: update.content.text })
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId = update.toolCallId
        if (toolCallId == null) {
          if (!suppressEvents) {
            const matchedName = matchForbiddenOtherTool({
              name: update.name,
              title: update.title,
              kind: update.kind,
              toolCallId: null,
            })
            if (matchedName) {
              const displayName = (typeof update.name === 'string' && update.name.trim() !== '')
                ? update.name.trim()
                : matchedName
              const msg = `agy 调用了禁用编排工具（${displayName}），已立即终止子进程`
              warnings.push(msg)
              log.warn?.(msg)
              failProtocol(msg, 'AGY_FORBIDDEN_TOOL')
              return
            }
          }
          break
        }
        let entry = toolCalls.find(item => item.toolCallId === toolCallId)
        if (!entry) {
          entry = { toolCallId, name: null, title: null, kind: null, status: null, rawInput: null }
          toolCalls.push(entry)
        }
        if (typeof update.name === 'string' && update.name.trim() !== '') entry.name = update.name
        if (typeof update.title === 'string' && update.title.trim() !== '') entry.title = update.title
        if (typeof update.kind === 'string' && update.kind.trim() !== '') entry.kind = update.kind
        if (update.status !== undefined) entry.status = update.status
        const rawInput = update.rawInput !== undefined ? update.rawInput : update.args
        if (rawInput !== undefined) entry.rawInput = rawInput
        if (!suppressEvents) {
          const matchedName = matchForbiddenOtherTool(entry)
          if (matchedName) {
            const displayName = (typeof entry.name === 'string' && entry.name.trim() !== '')
              ? entry.name.trim()
              : matchedName
            const msg = `agy 调用了禁用编排工具（${displayName}），已立即终止子进程`
            warnings.push(msg)
            log.warn?.(msg)
            failProtocol(msg, 'AGY_FORBIDDEN_TOOL')
            return
          }
        }
        emitEvent({ type: kind, toolCall: { ...entry } })
        break
      }
      case 'usage_update': {
        emitEvent({ type: 'usage_update', usage: update })
        break
      }
      case 'config_option_update': {
        const drifted = mergeConfigOptions(update.configOptions, 'config_option_update')
        emitEvent({ type: 'config_option_update', configOptions: update.configOptions })
        if (drifted) return
        break
      }
      case 'current_mode_update': {
        currentModeId = update.currentModeId ?? currentModeId
        emitEvent({ type: 'current_mode_update', currentModeId })
        checkModeDrift(update.currentModeId, 'current_mode_update')
        break
      }
      case 'session_info_update': {
        emitEvent({ type: 'session_info_update', update })
        break
      }
      default:
        // Unknown update kinds are ignored by protocol convention.
        break
    }
  }

  function pickPermissionOption(options, allow) {
    if (allow) {
      return options.find(o => o?.kind === 'allow_once')
        ?? options.find(o => typeof o?.optionId === 'string' && /allow/i.test(o.optionId) && !/always|session|forever|persistent/i.test(o.optionId) && !/always|session|forever|persistent/i.test(o?.kind ?? ''))
        ?? null
    }
    return options.find(o => o?.kind === 'reject_once')
      ?? options.find(o => typeof o?.optionId === 'string' && /reject|deny|cancel/i.test(o.optionId))
      ?? null
  }

  function summarizeDeniedToolCall(toolCall, decision, at) {
    const kind = typeof toolCall?.kind === 'string' && toolCall.kind.trim() !== '' ? toolCall.kind.trim() : null
    const rawTarget = toolCall?.rawInput?.CommandLine
      ?? toolCall?.args?.CommandLine
      ?? toolCall?.rawInput?.Path
      ?? toolCall?.args?.Path
      ?? toolCall?.locations?.[0]?.path
      ?? toolCall?.rawInput?.Url
      ?? toolCall?.args?.Url
      ?? toolCall?.title
      ?? toolCall?.name
      ?? null
    let target = null
    if (typeof rawTarget === 'string') {
      const collapsed = rawTarget.replace(/[\r\n\t]+/gu, ' ').trim()
      if (collapsed !== '') target = collapsed.length > 240 ? `${collapsed.slice(0, 240)}…` : collapsed
    }
    const rawReason = typeof decision?.reason === 'string' ? decision.reason.replace(/[\r\n\t]+/gu, ' ').trim() : ''
    const reason = rawReason !== '' ? (rawReason.length > 300 ? `${rawReason.slice(0, 300)}…` : rawReason) : null
    const category = typeof decision?.category === 'string' && decision.category.trim() !== ''
      ? decision.category.trim()
      : null
    return { kind, target, reason, category, at }
  }

  async function handleServerRequest(message) {
    if (transportClosed || childExited) return
    if (message.method === 'session/request_permission') {
      const params = message.params ?? {}
      const options = Array.isArray(params.options) ? params.options : []
      let action = 'deny'
      let decision = null
      if (typeof permissionPolicy === 'function') {
        try {
          const result = await permissionPolicy(params.toolCall)
          if (result && typeof result === 'object' && (result.action === 'allow' || result.action === 'deny')) {
            action = result.action
            decision = result
          }
        } catch (error) {
          decision = { action: 'deny', reason: error?.message ? `permissionPolicy 异常：${error.message}` : 'permissionPolicy 异常', category: 'policy_error' }
          log.warn?.('agy permissionPolicy threw; denying tool call:', error?.message)
        }
      }
      if (transportClosed || childExited) return
      if (action !== 'allow') {
        deniedPermissionCount += 1
        const denial = summarizeDeniedToolCall(params.toolCall, decision, now())
        if (deniedEvents.length < MAX_DENIED_EVENTS) deniedEvents.push(denial)
        else deniedEvents[deniedEvents.length - 1] = denial
        emitEvent({ type: 'permission_denied', denial: { ...denial } })
      }
      const chosen = pickPermissionOption(options, action === 'allow')
      const optionId = chosen?.optionId ?? (action === 'allow' ? 'allow' : 'deny')
      writeFrame({
        jsonrpc: '2.0',
        id: message.id,
        result: { outcome: { outcome: 'selected', optionId } },
      })
      return
    }

    // Unknown server requests must always receive a JSON-RPC reply, otherwise
    // the ACP server blocks waiting on a response that will never arrive.
    writeFrame({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: 'Method not found' },
    })
  }

  function handleIncomingMessage(message) {
    touch()
    if (typeof message?.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        void handleServerRequest(message).catch(error => {
          log.warn?.('agy server request handling failed:', error?.message)
        })
      } else if (message.method === 'session/update') {
        handleSessionUpdate(message.params?.update)
      }
      return
    }

    if (message.id === undefined || message.id === null) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTrackedTimer(entry.timer)
    if (message.error) {
      const rpcCode = message.error.code
      const rpcMessage = message.error.message
      const classified = classifyAgyError({ rpcCode, rpcMessage })
      if (classified.code !== 'AGY_NOT_AUTHENTICATED' && classified.code !== 'AGY_SESSION_NOT_FOUND') classified.code = 'AGY_RPC_ERROR'
      if (classified.code === 'AGY_RPC_ERROR') classified.message = String(rpcMessage ?? 'ACP RPC error')
      entry.reject(makeAgyError(classified, { rpcCode, rpcMessage }))
    } else {
      entry.resolve(message.result)
    }
  }

  function onStdoutData(chunk) {
    if (transportClosed) return
    lineBuffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let newlineIndex
    while ((newlineIndex = lineBuffer.indexOf('\n')) >= 0) {
      let line = lineBuffer.slice(0, newlineIndex)
      lineBuffer = lineBuffer.slice(newlineIndex + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
        failProtocol(`ACP frame exceeds maxLineBytes (${maxLineBytes})`)
        return
      }
      if (line.trim() === '') continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        failProtocol('Invalid JSON frame on agy ACP stdout')
        return
      }
      handleIncomingMessage(parsed)
      if (transportClosed) return
    }
    // Check before newline arrival as well so an unterminated line cannot grow unbounded.
    if (Buffer.byteLength(lineBuffer, 'utf8') > maxLineBytes) {
      failProtocol(`ACP line exceeds maxLineBytes (${maxLineBytes})`)
    }
  }

  function onStderrData(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    stderrBuffer = Buffer.concat([stderrBuffer, buf])
    if (stderrBuffer.length > MAX_STDERR_BYTES) {
      stderrBuffer = stderrBuffer.subarray(stderrBuffer.length - MAX_STDERR_BYTES)
    }
  }

  function ensureChild() {
    if (child) return child
    let command = agyBin
    let commandArgs = spawnArgs
    if (readOnlySandboxActive) {
      const profile = buildMacOsReadOnlySeatbeltProfile({ cwd, home, tmpDir })
      // macOS Seatbelt does not allow nesting `sandbox-exec`; drop agy's inner `--sandbox`.
      const innerArgs = spawnArgs.filter(arg => arg !== '--sandbox')
      command = sandboxExecPath
      commandArgs = ['-p', profile, agyBin, ...innerArgs]
    }
    let spawned
    try {
      spawned = spawn(command, commandArgs, {
        cwd,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached,
      })
    } catch (error) {
      throw toAgyError(error, 'AGY_SPAWN_FAILED')
    }
    child = spawned
    childSpawned = typeof child.pid === 'number'
    child.on('spawn', () => { childSpawned = true })
    // Swallow late EPIPE on stdin after SIGKILL so teardown never crashes the host.
    child.stdin?.on?.('error', NOOP)
    child.stdout?.on?.('data', onStdoutData)
    child.stderr?.on?.('data', onStderrData)
    child.on('error', handleChildError)
    child.on('exit', handleChildExit)
    child.on('close', handleChildExit)
    return child
  }

  function request(method, params, { timeoutMs } = {}) {
    if (transportClosed || childExited || disposed) {
      return Promise.reject(
        transportError ?? makeAgyError({ code: 'AGY_PROCESS_EXITED', message: 'agy ACP session is closed' }),
      )
    }
    try {
      ensureChild()
    } catch (error) {
      return Promise.reject(error)
    }
    const id = nextId++
    return new Promise((resolve, reject) => {
      let timer = null
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        timer = scheduleTimer(() => {
          if (!pending.has(id)) return
          pending.delete(id)
          reject(makeAgyError({ code: 'AGY_TIMEOUT', message: `ACP request ${method} timed out after ${timeoutMs}ms` }))
        }, timeoutMs)
      }
      pending.set(id, { resolve, reject, timer })
      try {
        writeFrame({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        pending.delete(id)
        clearTrackedTimer(timer)
        reject(toAgyError(error, 'AGY_PROCESS_EXITED'))
      }
    })
  }

  function notify(method, params) {
    writeFrame({ jsonrpc: '2.0', method, params })
  }

  async function doStart(timeoutMs) {
    phase = 'starting'
    try {
      ensureChild()
      const initResult = await request('initialize', {
        protocolVersion: AGY_ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, { timeoutMs })
      const caps = initResult?.agentCapabilities ?? {}
      const sessionCaps = caps.sessionCapabilities ?? caps.session_capabilities ?? {}
      const resumeAdvertised = sessionCaps.resume !== undefined
        && sessionCaps.resume !== null
        && sessionCaps.resume !== false
      let newResult
      if (typeof resumeSessionId === 'string' && resumeSessionId !== '') {
        // `session/resume` continues the conversation without replaying history;
        // `session/load` replays it as `session/update` first (both verified on
        // agy 1.6.4), which `resetRoundState()` below discards.
        const method = resumeAdvertised ? 'session/resume' : 'session/load'
        suppressEvents = method === 'session/load'
        try {
          newResult = await request(method, { sessionId: resumeSessionId, cwd, mcpServers: [] }, { timeoutMs })
        } finally {
          suppressEvents = false
        }
        resumedVia = method === 'session/resume' ? 'resume' : 'load'
        const returnedId = typeof newResult?.sessionId === 'string' && newResult.sessionId !== '' ? newResult.sessionId : resumeSessionId
        sessionId = returnedId
        resetRoundState()
      } else {
        newResult = await request('session/new', { cwd, mcpServers: [] }, { timeoutMs })
        sessionId = newResult?.sessionId
      }
      currentModeId = newResult?.modes?.currentModeId ?? (resumedVia === null ? null : currentModeId)
      mergeConfigOptions(newResult?.configOptions)
      phase = 'ready'
      touch()
      return {
        sessionId,
        models: newResult?.models,
        modes: newResult?.modes,
        configOptions: [...configOptions],
        authMethods: initResult?.authMethods,
        agentInfo: initResult?.agentInfo,
        resumedVia,
      }
    } catch (error) {
      const wrapped = error?.code && String(error.code).startsWith('AGY_')
        ? error
        : toAgyError(error, 'AGY_SPAWN_FAILED')
      transportClosed = true
      phase = 'failed'
      clearAllTimers()
      failAllPending(wrapped)
      destroyChildProcess()
      throw wrapped
    }
  }

  function readModelConfig() {
    const modelOption = configOptions.find(option => option.id === 'model')
    const thoughtOption = configOptions.find(option => option.id === 'thought_level')
    return {
      model: modelOption?.currentValue ?? null,
      thoughtLevel: thoughtOption?.currentValue ?? null,
    }
  }

  async function setConfigOption(configId, value, { timeoutMs = DEFAULT_START_TIMEOUT_MS } = {}) {
    const result = await request('session/set_config_option', {
      sessionId,
      configId,
      value,
    }, { timeoutMs })
    const list = Array.isArray(result) ? result : result?.configOptions
    mergeConfigOptions(list, 'session/set_config_option')
    if (transportError) throw transportError
    return result
  }

  async function setModel(slug, { timeoutMs = DEFAULT_START_TIMEOUT_MS } = {}) {
    const tierMatch = TIER_SUFFIX_RE.exec(slug)
    const tier = tierMatch ? tierMatch[1] : null
    const base = tier ? slug.slice(0, -tierMatch[0].length) : slug
    try {
      await setConfigOption('model', slug, { timeoutMs })
    } catch (error) {
      const isInvalidParams = error?.rpcCode === -32602 || error?.code === -32602
      if (!isInvalidParams || !tier) throw error
      // Older builds reject composite slugs; fall back to setting base + tier separately.
      await setConfigOption('model', base, { timeoutMs })
      await setConfigOption('thought_level', tier, { timeoutMs })
    }
    const { model, thoughtLevel } = readModelConfig()
    const matched = model === base && (tier === null || thoughtLevel === tier)
    return { requested: slug, model, thoughtLevel, matched }
  }

  async function setMode(modeId, { timeoutMs = DEFAULT_START_TIMEOUT_MS } = {}) {
    const hasObservedMode = (result) => {
      if (typeof result?.currentModeId === 'string') {
        currentModeId = result.currentModeId
        return true
      }
      const list = Array.isArray(result) ? result : result?.configOptions
      return Array.isArray(list) && list.some(o => (o?.id === 'mode' || o?.category === 'mode') && typeof o?.currentValue === 'string')
    }
    const noteUnverified = () => {
      const msg = `agy setMode(${modeId}) 未在回包中回报当前模式，无法验证`
      warnings.push(msg)
      log.warn?.(msg)
    }
    const armIfDefaultPinned = () => {
      if (modeId === 'default' && (currentModeId === null || currentModeId === 'default')) {
        pinnedModeId = 'default'
      }
    }
    if (modeId !== 'default') pinnedModeId = null
    try {
      const result = await setConfigOption('mode', modeId, { timeoutMs })
      if (!hasObservedMode(result)) noteUnverified()
      armIfDefaultPinned()
      return result
    } catch (error) {
      // A timed-out set_config_option or mode drift must not blindly fall back.
      if (error?.code === 'AGY_TIMEOUT' || error?.code === 'AGY_MODE_DRIFT') throw error
      const result = await request('session/set_mode', { sessionId, modeId }, { timeoutMs })
      if (!hasObservedMode(result)) noteUnverified()
      armIfDefaultPinned()
      return result
    }
  }

  async function prompt(textToSend, { signal } = {}) {
    const textStart = text.length
    if (!cancelSent) phase = 'prompting'
    const onAbort = () => { void cancel('aborted') }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const result = await request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: textToSend }],
      })
      // Provider surfaces the readable stopReason warning; do not double-report it here.
      mapStopReasonToStatus(result?.stopReason)
      if (phase === 'prompting') phase = 'ready'
      return {
        stopReason: result?.stopReason,
        usage: result?.usage ?? null,
        text: text.slice(textStart),
      }
    } finally {
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  async function cancel(reason) {
    if (cancelSent) return
    cancelSent = true
    if (!transportClosed) phase = 'canceling'
    touch()
    try {
      notify('session/cancel', sessionId != null ? { sessionId } : {})
      log.debug?.('agy session/cancel sent:', reason)
    } catch (error) {
      log.warn?.('agy session/cancel notify failed:', error?.message)
    }
    if (!childExited && !disposed && termTimer === null) {
      termTimer = scheduleTimer(escalateTerm, cancelGraceMs)
    }
  }

  function forceKill() {
    if (childExited) return
    clearTrackedTimer(termTimer)
    termTimer = null
    if (!sigtermSent) {
      sigtermSent = true
      sendSignal('SIGTERM')
    }
    if (killTimer === null) killTimer = scheduleTimer(escalateKill, killGraceMs)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    phase = 'closed'
    clearAllTimers()
    failAllPending(makeAgyError({ code: 'AGY_CANCELED', message: 'agy ACP client disposed' }))
    try { child?.stdin?.end?.() } catch { /* ignore */ }
    try { child?.stdout?.destroy?.() } catch { /* ignore */ }
    // Keep SIGTERM -> SIGKILL escalation alive after dispose so stubborn children die.
    forceKill()
  }

  return {
    start({ timeoutMs = DEFAULT_START_TIMEOUT_MS } = {}) {
      if (!startPromise) startPromise = doStart(timeoutMs)
      return startPromise
    },
    setModel,
    setMode,
    prompt,
    cancel,
    forceKill,
    dispose,
    get state() {
      return {
        sessionId,
        resumedVia,
        readOnlySandboxActive,
        phase,
        currentModeId,
        text,
        toolCalls: toolCalls.map(item => ({ ...item })),
        toolCallCount: toolCalls.length,
        toolKindCounts: summarizeToolKindCounts(),
        deniedPermissionCount,
        deniedEvents: deniedEvents.map(item => ({ ...item })),
        warnings: [...warnings],
        lastActivityAt,
        lastUpdateAt,
        stderrTail: stderrBuffer.toString('utf8'),
      }
    },
  }
}
