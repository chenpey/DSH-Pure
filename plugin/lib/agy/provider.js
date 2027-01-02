/**
 * Business-free run facade for `agy acp` sessions (`plugin/lib/agy/provider.js`).
 *
 * Only Node built-ins and `./acp-client.js` may be imported here; business
 * policies, prompts, role config, repair helpers and store access arrive via injection.
 */
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgyAcpClient, mapStopReasonToStatus } from './acp-client.js'

export const AGY_RUN_DEFAULTS = Object.freeze({
  timeoutSec: 1200,
  minTimeoutSec: 30,
  maxTimeoutSec: 7200,
  waitMaxSec: 300,
  waitDedupMs: 15000,
  resultMaxBytes: 16384,
  plainTextMaxBytes: 6144,
  stallTimeoutMs: 90_000,
  postDenyStallMs: 30_000,
  stallPollMs: 15_000,
  waitCoalesceMs: 1500,
})

// shortcut: 32 条/10 分钟上限, 若单会话长时间驻留并频繁调度再调参
export const SETTLED_RETENTION_MS = 10 * 60_000
export const SETTLED_MAX_HANDLES = 32
export const AGY_OVERFLOW_RETENTION_MS = 24 * 60 * 60_000
// shortcut: 最近 20 条, 升级触发为需要分页
export const AGY_UI_HISTORY_LIMIT = 20
// 侧边栏卡片只显示纯文本摘要，完整 text 留在 wait_agent 结果里。
export const AGY_UI_OUTPUT_SUMMARY_CHARS = 400

const FENCE_RE = /```json\s*([\s\S]*?)```/gi
const DEFAULT_CANCEL_GRACE_MS = 5_000
const MAX_READONLY_SHELL_RECOVERIES = 2
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled', 'timed_out'])
// A `completed` run that produced no text at all is never a success: agy ends
// the turn right after a denied `session/request_permission`, with no chance for
// the model to retry.
const EMPTY_OUTPUT_WARNINGS = Object.freeze({
  AGY_TOOL_DENIED: 'agy 权限请求被拒后直接结束了本轮，未产出任何文本（模型无法重试）；请改用白名单内的只读命令或内置读/搜工具后重跑。若最近被拒的目标位于工作区之外，请由主代理把该材料放到工作区内（如 `scratch/<task-id>/`）后重跑，不要原样重试。',
  AGY_EMPTY_OUTPUT: 'agy 本轮未产出任何文本，请收窄 brief 或重跑。',
})
const STRUCTURED_SHAPE_ROLES = new Set(['design', 'review', 'designReview', 'standaloneReview'])
const TERMINAL_TOOL_CALL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error', 'denied'])
const INCOMPLETE_DEV_VERIFICATION_RE = /(?:正在运行|正在执行|正在测试|running\s+\d*\s*(?:target\s+)?(?:test|verification)s?|in\s+progress|运行中)[^\n。！？!?]{0,80}[…\.\s]*$/iu
const COMPLETED_DEV_VERIFICATION_RE = /(?:已通过|全部通过|测试通过|验证通过|已完成|已结束|通过\s*\d+|passed|succeeded|all\s+pass|completed|finished|0\s+fail)/iu
const ROLE_SLUGS = Object.freeze({
  designReview: 'design-review',
  standaloneReview: 'standalone-review',
})

function findLastBalancedObject(text) {
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  let last = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (depth > 0 && ch === '"') {
      inString = true
    } else if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}' && depth > 0) {
      depth--
      if (depth === 0 && start >= 0) last = text.slice(start, i + 1)
    }
  }
  return last
}

export function extractAgyStructuredOutput(text, { repairJson = null } = {}) {
  if (typeof text !== 'string') return { ok: false, error: '输入不是字符串，无法提取结构化输出' }
  FENCE_RE.lastIndex = 0
  let lastFence = null
  let match
  while ((match = FENCE_RE.exec(text)) !== null) lastFence = match[1]
  const candidate = lastFence !== null ? lastFence.trim() : findLastBalancedObject(text)
  if (candidate === null || candidate === '') {
    return { ok: false, error: '未找到 JSON 代码围栏或平衡的顶层 JSON 对象' }
  }
  try {
    return { ok: true, value: JSON.parse(candidate) }
  } catch (error) {
    if (typeof repairJson === 'function') {
      try {
        const result = repairJson(candidate)
        if (result?.changed) {
          return { ok: true, value: JSON.parse(result.repaired), repairedBackslashes: true }
        }
      } catch { /* fall through to fail-closed error */ }
    }
    return { ok: false, error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function clampTimeoutSec(raw) {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : AGY_RUN_DEFAULTS.timeoutSec
  return Math.min(AGY_RUN_DEFAULTS.maxTimeoutSec, Math.max(AGY_RUN_DEFAULTS.minTimeoutSec, Math.round(value)))
}

function clampWaitTimeoutSec(raw) {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 120
  return Math.min(AGY_RUN_DEFAULTS.waitMaxSec, Math.max(1, Math.round(value)))
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref()
  return timer
}

function cancellableSleep(ms, { ref = false } = {}) {
  let timer = null
  const promise = new Promise(resolve => {
    timer = setTimeout(() => {
      timer = null
      resolve()
    }, ms)
    if (ref) {
      // Keep this timer ref'd when it backs a foreground wait: it is awaited via
      // Promise.race, so unref'ing it lets an idle event loop drain before the
      // timeout fires.
    } else {
      unrefTimer(timer)
    }
  })
  return {
    promise,
    cancel() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}

function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function defaultOverflowDir() {
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : ''
  return join(tmpdir(), `easydev-agy-overflow${uid}`)
}

function pruneOverflowDir(dir, nowMs) {
  try {
    const cutoff = nowMs - AGY_OVERFLOW_RETENTION_MS
    for (const name of readdirSync(dir)) {
      const fullPath = join(dir, name)
      try {
        const st = statSync(fullPath)
        if (st.isFile() && st.mtimeMs < cutoff) rmSync(fullPath, { force: true })
      } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
}

function spillOverflowOutput(payload, { overflowDir, nowMs, sanitize = null }) {
  try {
    const isJson = payload.structured?.ok === true
    const rawContent = isJson
      ? JSON.stringify(payload.structured.value, null, 2)
      : (typeof payload.text === 'string' ? payload.text : '')
    const content = typeof sanitize === 'function' ? sanitize(rawContent) : rawContent
    const ext = isJson ? 'json' : 'txt'
    const safeId = String(payload.runId ?? 'agy-run').replace(/[^a-zA-Z0-9._-]/g, '_')
    mkdirSync(overflowDir, { recursive: true, mode: 0o700 })
    const filePath = join(overflowDir, `${safeId}.${ext}`)
    const overflowBytes = Buffer.byteLength(content, 'utf8')
    try {
      writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    pruneOverflowDir(overflowDir, nowMs)
    return { overflowPath: filePath, overflowBytes }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Fit a terminal payload into the wait byte budget without losing runId/status/terminal. */
function compactTerminalForWait(payload, maxBytes = AGY_RUN_DEFAULTS.resultMaxBytes, { spill } = {}) {
  if (byteLength(payload) <= maxBytes) return payload
  // Stage 1: when structured JSON parsed cleanly, `text` is a duplicate copy of
  // `structured.value`. Drop `text` first so the structured result stays intact
  // without touching disk.
  if (payload.structured?.ok === true) {
    const withoutText = { ...payload, text: '', truncated: true }
    if (byteLength(withoutText) <= maxBytes) return withoutText
  }
  // Stage 2: data must be omitted/truncated. Spill full output on demand before
  // fitting the truncated prefix into `maxBytes`, so large outputs (e.g. 512 KiB)
  // remain fully readable via `read(overflowPath)`.
  const spilled = typeof spill === 'function' ? spill() : null
  const warnings = Array.isArray(payload.warnings) ? [...payload.warnings] : []
  if (spilled?.error) {
    const msg = `溢出落盘失败：${spilled.error}`
    if (!warnings.includes(msg)) warnings.push(msg)
  }
  const hasOverflow = typeof spilled?.overflowPath === 'string' && spilled.overflowPath.length > 0
  const base = {
    ...payload,
    warnings,
    structured: {
      ok: false,
      error: hasOverflow
        ? '结果超出预算已省略，完整内容已落盘至 overflowPath，请用 read 分段读取'
        : '结果超出预算已省略',
    },
    ...(hasOverflow ? { overflowPath: spilled.overflowPath, overflowBytes: spilled.overflowBytes } : {}),
    truncated: true,
  }
  const rawText = typeof payload.text === 'string' ? payload.text : ''
  const withTruncated = (text) => ({ ...base, text })
  let lo = 0
  let hi = rawText.length
  let best = withTruncated('')
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    // Avoid splitting a surrogate pair at the cut point.
    let end = mid
    if (end > 0 && end < rawText.length) {
      const code = rawText.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end--
    }
    const candidate = withTruncated(rawText.slice(0, end))
    if (byteLength(candidate) <= maxBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (byteLength(best) <= maxBytes) return best
  const slim = { ...base, text: '', warnings: [] }
  if (byteLength(slim) <= maxBytes) return slim
  return {
    runId: payload.runId,
    status: payload.status,
    terminal: true,
    truncated: true,
    ...(hasOverflow ? { overflowPath: spilled.overflowPath, overflowBytes: spilled.overflowBytes } : {}),
  }
}

function lastToolLabelOf(client) {
  const state = client?.state
  if (typeof state?.lastToolLabel === 'string') return state.lastToolLabel
  if (Array.isArray(state?.toolCalls) && state.toolCalls.length > 0) {
    const last = state.toolCalls[state.toolCalls.length - 1]
    return last?.title ?? last?.label ?? last?.name ?? null
  }
  return null
}

const AGY_USAGE_KEYS = Object.freeze({
  input: 'inputTokens',
  output: 'outputTokens',
  cachedRead: 'cachedReadTokens',
  cachedWrite: 'cachedWriteTokens',
  thought: 'thoughtTokens',
  total: 'totalTokens',
})

// Fold one ACP `usage` bag into the cumulative token counters. Only finite
// non-negative integers count; a null/missing/object-less usage returns the
// original accumulator so a usage-less turn settles with `tokens: null` rather
// than fabricated zeroes.
function accumulateAgyUsage(acc, rawUsage) {
  if (rawUsage === null || typeof rawUsage !== 'object') return acc
  let next = null
  for (const [key, rawKey] of Object.entries(AGY_USAGE_KEYS)) {
    const value = rawUsage[rawKey]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    if (next === null) next = { ...(acc ?? {}) }
    next[key] = (next[key] ?? 0) + Math.floor(value)
  }
  return next ?? acc
}

const AGY_TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']

// Same 10-value ToolKind fold as `./acp-client.js#state.toolKindCounts`,
// recomputed from `state.toolCalls` for client test doubles that only expose
// the raw tool-call list.
function toolKindCountsOfClient(client) {
  const state = client?.state
  if (state?.toolKindCounts && typeof state.toolKindCounts === 'object') return state.toolKindCounts
  if (!Array.isArray(state?.toolCalls)) return {}
  const counts = {}
  for (const item of state.toolCalls) {
    const kind = typeof item?.kind === 'string' && AGY_TOOL_KINDS.includes(item.kind) ? item.kind : 'other'
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  return counts
}

function mergeToolKindCounts(base, addition) {
  const merged = { ...(base ?? {}) }
  for (const [kind, count] of Object.entries(addition ?? {})) {
    merged[kind] = (merged[kind] ?? 0) + count
  }
  return merged
}

const isNonEmptyObject = value => value !== null && typeof value === 'object' && Object.keys(value).length > 0

function normalizeCallInput(input, maybeArgs) {
  if (maybeArgs !== undefined || (input && typeof input === 'object' && !('args' in input) && !('parentSessionId' in input))) {
    return { parentSessionId: input?.session?.id ?? input?.id, args: maybeArgs }
  }
  return { parentSessionId: input?.parentSessionId, args: input?.args }
}

export function createAgyProvider(options = {}) {
  const {
    getStore,
    now = () => Date.now(),
    agyBin = 'agy',
    clientFactory = createAgyAcpClient,
    readOnlySandboxFor = null,
    permissionPolicyFor,
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd,
    roleModelOf,
    reviewRoles = new Set(),
    validateAgyStructuredShape = null,
    repairJson = null,
    composeFollowUpPrompt = null,
    composeRecoveryPrompt = null,
    sanitizeText = null,
    onRunSettled = null,
    onBeforeSettle = null,
    overflowDir = defaultOverflowDir(),
  } = options

  const handles = new Map()
  // acpSessionId -> claim token of the follow-up round currently resuming or
  // prompting that session: two concurrent `agy_continue` calls on the same
  // conversation would otherwise fork two round:N branches against one agy
  // session. The token makes release ownership-checked, so a late failure of an
  // already-cancelled follow-up can never drop a newer round's claim.
  const activeSessions = new Map()
  const releaseSession = (key, claim) => {
    if (key !== null && claim !== null && activeSessions.get(key) === claim) activeSessions.delete(key)
  }
  const waitDedup = new Map()
  const inFlightWaits = new Set()
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS
  const stallTimeoutMs = options.stallTimeoutMs ?? AGY_RUN_DEFAULTS.stallTimeoutMs
  const postDenyStallMs = options.postDenyStallMs ?? AGY_RUN_DEFAULTS.postDenyStallMs
  const stallPollMs = options.stallPollMs ?? AGY_RUN_DEFAULTS.stallPollMs
  const waitCoalesceMs = options.waitCoalesceMs ?? AGY_RUN_DEFAULTS.waitCoalesceMs
  const reviewRoleSet = reviewRoles instanceof Set ? reviewRoles : new Set(reviewRoles ?? [])

  const NON_RESUMABLE_FAILURE_CODES = new Set(['AGY_TOOL_DENIED', 'AGY_EMPTY_OUTPUT', 'AGY_MODE_DRIFT', 'AGY_FORBIDDEN_TOOL'])
  // A handle is settled only once its terminal payload is published: while
  // `handle.settling` is in flight (`onBeforeSettle` + `updateAgyRun`), every
  // terminal collector treats it as still in flight and waits for
  // `handle.settled`, so `wait_agent` never returns an un-audited result.
  const isSettled = handle => handle.finalized === true
  const isHandleResumable = handle => (
    isSettled(handle)
    && typeof handle.acpSessionId === 'string'
    && handle.acpSessionId !== ''
    && !(handle.status === 'failed' && NON_RESUMABLE_FAILURE_CODES.has(handle.failureCode))
  )
  const mapResumeMethod = via => (via === 'resume' ? 'session/resume' : (via === 'load' ? 'session/load' : null))

  const safeText = value => {
    if (typeof value !== 'string' || value === '') return value
    if (typeof sanitizeText !== 'function') return value
    try {
      const redacted = sanitizeText(value)
      return typeof redacted === 'string' ? redacted : '[REDACTED]'
    } catch {
      return '[REDACTED]'
    }
  }
  const sanitizeDeniedEvent = ev => {
    if (!ev || typeof ev !== 'object') return null
    return {
      ...ev,
      target: typeof ev.target === 'string' ? safeText(ev.target) : ev.target,
      reason: typeof ev.reason === 'string' ? safeText(ev.reason) : ev.reason,
    }
  }
  const toolCallCountOf = handle => (handle.priorToolCallCount ?? 0) + (handle.client?.state?.toolCallCount ?? 0)
  const deniedPermissionCountOf = handle => (handle.priorDeniedPermissionCount ?? 0) + (handle.client?.state?.deniedPermissionCount ?? 0)
  const toolKindCountsOf = handle => mergeToolKindCounts(handle.priorToolKindCounts, toolKindCountsOfClient(handle.client))
  const lastDeniedEventOf = handle => {
    const events = handle.client?.state?.deniedEvents
    if (Array.isArray(events) && events.length > 0) return sanitizeDeniedEvent(events[events.length - 1])
    return sanitizeDeniedEvent(handle.lastDeniedEvent ?? null)
  }
  const defaultRecoveryPrompt = ({ deniedTarget, deniedReason, finalAttempt = false }) => {
    const cmdLine = deniedTarget ? `\`${String(deniedTarget).replace(/`/g, '')}\`` : 'the previous shell command'
    const reasonLine = deniedReason ? ` (${deniedReason})` : ''
    if (finalAttempt) {
      return `Your previous shell command ${cmdLine} was denied by the host read-only allowlist${reasonLine}, which ended the turn with no output. `
        + 'Do NOT call any shell command on this final recovery turn and do NOT request sandbox bypass. '
        + 'Immediately produce your complete final answer based on the evidence you have already gathered.'
    }
    return `Your previous shell command ${cmdLine} was denied by the host read-only allowlist${reasonLine}, which ended the turn with no output. `
      + 'Do NOT retry the denied command or request sandbox bypass. Continue and finish the original task using built-in read/search tools or allowed read-only commands.'
  }

  const maxBytesForHandle = (handle) => (
    handle?.result?.structured?.ok === true || STRUCTURED_SHAPE_ROLES.has(handle?.role)
      ? AGY_RUN_DEFAULTS.resultMaxBytes
      : AGY_RUN_DEFAULTS.plainTextMaxBytes
  )
  const compactForHandle = (handle) => compactTerminalForWait(
    handle.result,
    maxBytesForHandle(handle),
    {
      spill: () => {
        if (!handle.overflowSpill) {
          handle.overflowSpill = spillOverflowOutput(handle.result, { overflowDir, nowMs: now(), sanitize: safeText })
        }
        return handle.overflowSpill
      },
    },
  )

  // Lazy bounded reclamation (no timers to leak). Only terminal handles are
  // evicted; running handles are never touched.
  const pruneSettledHandles = () => {
    const cutoff = now() - SETTLED_RETENTION_MS
    const retained = []
    for (const handle of handles.values()) {
      if (!isSettled(handle)) continue
      if ((handle.settledAt ?? 0) < cutoff) {
        handles.delete(handle.runId)
        waitDedup.delete(handle.runId)
      } else {
        retained.push(handle)
      }
    }
    if (retained.length > SETTLED_MAX_HANDLES) {
      retained.sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))
      const excess = retained.length - SETTLED_MAX_HANDLES
      for (let i = 0; i < excess; i++) {
        handles.delete(retained[i].runId)
        waitDedup.delete(retained[i].runId)
      }
    }
  }

  // Text produced by THIS round only: `client.prompt()` reports the delta it
  // appended, so a resumed session's replayed history can never leak into the
  // terminal payload (falls back to the client accumulator when the prompt never
  // returned, e.g. timeout/cancel).
  const roundTextOf = handle => (typeof handle.roundText === 'string'
    ? handle.roundText
    : (typeof handle.client?.state?.text === 'string' ? handle.client.state.text : ''))

  const normalizeBlockedQuestions = (structured) => {
    const raw = structured?.ok === true ? structured.value?.blockedQuestions : null
    if (!Array.isArray(raw) || raw.length === 0) return []
    const out = []
    for (const item of raw) {
      if (out.length >= 5) break
      if (!item || typeof item !== 'object') continue
      const question = typeof item.question === 'string' ? safeText(item.question.trim()) : ''
      if (!question) continue
      const entry = { question: question.slice(0, 240) }
      if (Array.isArray(item.options)) {
        const opts = item.options
          .filter(o => typeof o === 'string' && o.trim() !== '')
          .slice(0, 6)
          .map(o => safeText(o.trim()).slice(0, 120))
        if (opts.length > 0) entry.options = opts
      }
      if (typeof item.default === 'string' && item.default.trim() !== '') {
        entry.default = safeText(item.default.trim()).slice(0, 120)
      }
      out.push(entry)
    }
    return out
  }

  const buildPayload = (handle) => {
    const text = roundTextOf(handle)
    const structured = extractAgyStructuredOutput(text, { repairJson })
    if (typeof validateAgyStructuredShape === 'function' && STRUCTURED_SHAPE_ROLES.has(handle.role)) {
      structured.shape = structured.ok
        ? validateAgyStructuredShape(handle.role, structured.value)
        : { ok: false, missing: ['<unparsed>'] }
    }
    const blockedQuestions = normalizeBlockedQuestions(structured)
    const clientWarnings = (handle.client?.state?.warnings ?? [])
      .filter(w => !String(w).startsWith('Unknown ACP stopReason:'))
    const warnings = [...(handle.warnings ?? []), ...clientWarnings]
    if (structured.shape && structured.shape.ok === false && !handle.failureCode) {
      warnings.push(`结构化输出字段缺失或形状不符（missing: ${(structured.shape.missing ?? []).join(', ') || 'unknown'}），原始结果已保留`)
    }
    const toolCallCount = toolCallCountOf(handle)
    const deniedPermissionCount = deniedPermissionCountOf(handle)
    const toolKindCounts = toolKindCountsOf(handle)
    // Orchestration/scheduling/subagent/ask tools (agy 1.6.7) report
    // `kind: "other"` and skip `session/request_permission`, so the host cannot
    // block them — surface every such call in settlement warnings instead.
    const otherToolCalls = toolKindCounts?.other
    if (Number.isInteger(otherToolCalls) && otherToolCalls > 0) {
      if (handle.failureCode === 'AGY_FORBIDDEN_TOOL') {
        warnings.push(`检测到 ${otherToolCalls} 次 kind=other 工具调用，已命中禁用编排工具黑名单并强制终止子进程（AGY_FORBIDDEN_TOOL；已计入 toolKindCounts.other 供审计）`)
      } else {
        warnings.push(`检测到 ${otherToolCalls} 次 kind=other 的非权限约束工具调用（编排/调度/提问/子代理类 agentic 工具不走 session/request_permission，主机无法拦截；已计入 toolKindCounts.other 供审计）`)
      }
    }
    const lastDenied = lastDeniedEventOf(handle)
    if (handle.failureCode === 'AGY_TOOL_DENIED') {
      if (lastDenied && (lastDenied.target || lastDenied.reason)) {
        const prefix = lastDenied.kind ? `[${lastDenied.kind}] ` : ''
        const detail = [lastDenied.target ? `${prefix}${lastDenied.target}` : prefix.trim(), lastDenied.reason]
          .filter(Boolean)
          .join(' — ')
        warnings.push(`agy 权限请求被拒后直接结束了本轮，未产出任何文本（模型无法重试）：${detail}；请改用白名单内的只读命令或内置读/搜工具后重跑。若最近被拒的目标位于工作区之外，请由主代理把该材料放到工作区内（如 \`scratch/<task-id>/\`）后重跑，不要原样重试。`)
      } else {
        warnings.push(EMPTY_OUTPUT_WARNINGS.AGY_TOOL_DENIED)
      }
    } else if (handle.failureCode && EMPTY_OUTPUT_WARNINGS[handle.failureCode]) {
      warnings.push(EMPTY_OUTPUT_WARNINGS[handle.failureCode])
    }
    return {
      runId: handle.runId,
      status: handle.status,
      terminal: true,
      role: handle.role,
      model: handle.model,
      effectModel: handle.effectModel,
      effectThoughtLevel: handle.effectThoughtLevel,
      ...(handle.round > 1 ? { round: handle.round, continuedFrom: handle.continuedFrom } : {}),
      ...(handle.resumeMethod ? { resumeMethod: handle.resumeMethod } : {}),
      ...(handle.preDevSnapshot ? { preDevSnapshot: handle.preDevSnapshot } : {}),
      ...(handle.failureCode ? { errorCode: handle.failureCode } : {}),
      ...(handle.autoRecovered ? { autoRecovered: true } : {}),
      ...(blockedQuestions.length > 0 ? { blockedQuestions } : {}),
      text,
      durationMs: Math.max(0, (handle.settledAt ?? now()) - handle.startedAt),
      toolCallCount,
      deniedPermissionCount,
      ...(isNonEmptyObject(handle.tokens) ? { tokens: handle.tokens } : {}),
      ...(isNonEmptyObject(toolKindCounts) ? { toolKindCounts } : {}),
      ...(deniedPermissionCount > 0 && lastDenied
        ? { lastDenied: { kind: lastDenied.kind ?? null, target: lastDenied.target ?? null, reason: lastDenied.reason ?? null } }
        : {}),
      structured,
      warnings: [...new Set(warnings)],
    }
  }

  const disposeClient = (client) => {
    try { Promise.resolve(client?.dispose?.()).catch(() => {}) } catch { /* best-effort */ }
  }

  const settle = (handle, forcedStatus = null, extraWarning = null, { deferDispose = false, skipAsyncHooks = false } = {}) => {
    if (handle.settling || handle.finalized) return
    handle.settling = true
    clearTimeout(handle.deadlineTimer)
    handle.deadlineTimer = null
    if (handle.stallTimer !== null && handle.stallTimer !== undefined) {
      clearInterval(handle.stallTimer)
      handle.stallTimer = null
    }
    if (!deferDispose && handle.forceKillTimer !== null) {
      clearTimeout(handle.forceKillTimer)
      handle.forceKillTimer = null
    }
    handle.status = forcedStatus ?? handle.overrideStatus ?? 'completed'
    handle.settledAt = now()
    const lastDenied = lastDeniedEventOf(handle)
    if (lastDenied) handle.lastDeniedEvent = lastDenied
    // agy 在 session/request_permission 被拒后直接结束本轮（end_turn、无任何
    // agent_message_chunk），模型没有重试机会；空文本无论原因都不是成功结果。
    if (handle.status === 'completed' && roundTextOf(handle).trim() === '') {
      handle.status = 'failed'
      handle.failureCode = deniedPermissionCountOf(handle) > 0 ? 'AGY_TOOL_DENIED' : 'AGY_EMPTY_OUTPUT'
    }
    // Built into a local `pending` payload (never assigned to `handle.result`
    // before `onBeforeSettle` and `updateAgyRun` finish): `isSettled` stays
    // false until `publish` runs in `finally`.
    const pending = buildPayload(handle)
    handle.pendingResult = pending
    if (extraWarning && !pending.warnings.includes(extraWarning)) pending.warnings.push(extraWarning)

    if (reviewRoleSet.has(handle.role) && handle.hasSpecRef === true) {
      const structured = pending.structured
      if (structured.ok && Array.isArray(structured.value?.findings)) {
        const count = structured.value.findings.filter(f => f?.specScope === 'out-of-spec').length
        if (count > 0) {
          pending.outOfSpecCount = count
          pending.outOfSpecNotice = `${count} 条 out-of-spec 发现：超出冻结规格范围，禁止直接扩写分支，请记入残余边界或上呈用户决策。`
        }
      }
    }

    // Only a COMPLETED design needs a design review; a failed/canceled/timed_out
    // design produced nothing to review. `dev` keeps the hint unconditionally: partial edits
    // may still have landed on disk, so they must be reviewed.
    if (handle.mode === 'design' && handle.status === 'completed') pending.nextRequiredStep = 'delegate_review(stage:"design")'
    else if (handle.mode === 'dev') pending.nextRequiredStep = 'delegate_review(stage:"dev")'

    // Unverified dev settlement guard: if a dev shard edited/deleted files
    // without running any command (`execute === 0`), or ended mid-sentence
    // claiming tests are still running, flag `verificationMissing` so todo
    // auto-complete will not silently mark the item `done`.
    if (handle.role === 'dev' && handle.status === 'completed') {
      const counts = pending.toolKindCounts ?? {}
      const wroteFiles = (counts.edit ?? 0) + (counts.delete ?? 0) + (counts.move ?? 0) > 0
      const ranCommand = (counts.execute ?? 0) > 0
      const tailText = typeof pending.text === 'string' ? pending.text.slice(-300).trim() : ''
      const incompleteMatch = tailText !== '' ? INCOMPLETE_DEV_VERIFICATION_RE.exec(tailText) : null
      const incompleteClaim = incompleteMatch !== null && !COMPLETED_DEV_VERIFICATION_RE.test(incompleteMatch[0])
      if ((wroteFiles && !ranCommand) || incompleteClaim) {
        pending.verificationMissing = true
        const warn = 'AGY_VERIFICATION_MISSING: dev 分片完成改动但未检测到命令验证（或收尾呈未完成测试状态），已阻断自动标 done，请由主代理补跑验证后再关闭任务。'
        if (!pending.warnings.includes(warn)) pending.warnings.push(warn)
      }
    }

    // Release the child process once all payload fields are computed, unless
    // deferred to allow a graceful `session/cancel` window before forceKill.
    if (!deferDispose) disposeClient(handle.client)

    const buildStorePatch = () => ({
      status: handle.status,
      endedAt: handle.settledAt,
      effectModel: handle.effectModel ?? null,
      effectThoughtLevel: handle.effectThoughtLevel ?? null,
      toolCallCount: pending.toolCallCount,
      deniedPermissionCount: pending.deniedPermissionCount,
      ...(isNonEmptyObject(pending.tokens) ? { tokens: pending.tokens } : {}),
      ...(isNonEmptyObject(pending.toolKindCounts) ? { toolKindCounts: pending.toolKindCounts } : {}),
      ...(handle.resumeMethod ? { resumeMethod: handle.resumeMethod } : {}),
      ...(Array.isArray(pending.blockedQuestions) && pending.blockedQuestions.length > 0
        ? { blockedQuestions: pending.blockedQuestions }
        : {}),
      ...(handle.failureCode ? { errorCode: handle.failureCode } : {}),
      ...(lastDenied?.reason ? { lastDeniedReason: lastDenied.reason } : {}),
      ...(lastDenied?.target ? { lastDeniedTarget: lastDenied.target } : {}),
      ...(handle.autoRecovered ? { autoRecovered: true } : {}),
      ...(pending.verificationMissing === true ? { verificationMissing: true } : {}),
      ...(pending.writeSetViolation ? { writeSetViolation: pending.writeSetViolation } : {}),
    })

    const publish = () => {
      if (handle.finalized) return
      handle.result = pending
      handle.pendingResult = null
      handle.finalized = true
      // Settled-before-release invariant: never release the session lock before
      // the terminal payload is published.
      releaseSession(handle.sessionKey, handle.sessionClaim)
      if (typeof onRunSettled === 'function') {
        try {
          onRunSettled({
            runId: handle.runId,
            parentSessionId: handle.parentSessionId,
            todoId: handle.todoId ?? null,
            round: handle.round ?? 1,
            role: handle.role,
            provider: 'agy',
            model: handle.model,
            status: handle.status,
            errorCode: handle.failureCode ?? null,
            durationMs: pending.durationMs ?? 0,
            toolCallCount: pending.toolCallCount ?? 0,
            deniedPermissionCount: pending.deniedPermissionCount ?? 0,
            tokens: pending.tokens ?? null,
            toolKindCounts: pending.toolKindCounts ?? null,
            structured: pending.structured ?? null,
            textLength: roundTextOf(handle).length,
            specApprovalOutcome: handle.specApprovalOutcome ?? 'none',
            designOutputOutcome: pending.designOutputOutcome ?? null,
            ...(Object.hasOwn(handle, 'settledVerdict') ? { settledVerdict: handle.settledVerdict } : {}),
            warnings: handle.result?.warnings ?? [],
          })
        } catch { /* best-effort */ }
      }
      handle.resolveSettled(handle.result)
      pruneSettledHandles()
    }
    handle.publishSettle = publish

    const store = typeof getStore === 'function' ? getStore() : null
    if (skipAsyncHooks) {
      // Teardown path (`disposeAll`): finalize synchronously so unload never
      // leaves a dangling `handle.settled` promise; persistence is best-effort.
      try {
        Promise.resolve(store?.updateAgyRun?.(handle.runId, buildStorePatch())).catch(() => {})
      } catch { /* best-effort */ }
      publish()
      return
    }
    void (async () => {
      try {
        if (typeof onBeforeSettle === 'function') {
          const hookPatch = await onBeforeSettle(handle, pending)
          if (hookPatch && typeof hookPatch === 'object') {
            if (hookPatch.writeSetViolation) pending.writeSetViolation = hookPatch.writeSetViolation
            if (hookPatch.suppressNextRequiredStep === true) delete pending.nextRequiredStep
            if (hookPatch.ownsOutputPath === true) handle.ownsOutputPath = true
            if (typeof hookPatch.specApprovalOutcome === 'string') handle.specApprovalOutcome = hookPatch.specApprovalOutcome
            if (Object.hasOwn(hookPatch, 'settledVerdict')) handle.settledVerdict = hookPatch.settledVerdict
            if (Array.isArray(hookPatch.warnings)) {
              for (const w of hookPatch.warnings) {
                if (typeof w === 'string' && w !== '' && !pending.warnings.includes(w)) pending.warnings.push(w)
              }
            }
            if (hookPatch.designOutputSummary && typeof hookPatch.designOutputSummary === 'object') {
              pending.outputPath = hookPatch.designOutputSummary.outputPath
              pending.text = ''
              pending.structured = {
                ok: true,
                value: hookPatch.designOutputSummary,
                shape: pending.structured?.shape ?? { ok: true, missing: [] },
              }
            }
            // Oversized-design salvage: keep `structured.ok === false` (non-frozen)
            // and clear `text` so `compactTerminalForWait` does not spill a duplicate overflowPath.
            if (hookPatch.oversizedDesignOutput && typeof hookPatch.oversizedDesignOutput === 'object'
              && typeof hookPatch.oversizedDesignOutput.outputPath === 'string'
              && hookPatch.oversizedDesignOutput.outputPath !== '') {
              pending.outputPath = hookPatch.oversizedDesignOutput.outputPath
              pending.designOutputOversized = true
              pending.text = ''
              pending.structured = {
                ok: false,
                error: 'DESIGN_OUTPUT_OVERSIZED',
                value: hookPatch.oversizedDesignOutput,
                shape: pending.structured?.shape ?? { ok: true, missing: [] },
              }
            }
            // Truncated-design salvage: expose the salvaged draft path without
            // touching `structured` (stays `ok: false`) or `text`, so the
            // settlement still reads as truncated and never as a frozen design.
            if (hookPatch.truncatedDesignOutput && typeof hookPatch.truncatedDesignOutput === 'object'
              && typeof hookPatch.truncatedDesignOutput.outputPath === 'string'
              && hookPatch.truncatedDesignOutput.outputPath !== '') {
              pending.outputPath = hookPatch.truncatedDesignOutput.outputPath
              pending.designOutputTruncated = true
            }
            if (typeof hookPatch.designOutputOutcome === 'string') {
              pending.designOutputOutcome = hookPatch.designOutputOutcome
            }
          }
        }
        await store?.updateAgyRun?.(handle.runId, buildStorePatch())
      } catch (error) {
        const message = safeText(`更新运行存储失败：${error instanceof Error ? error.message : String(error)}`)
        if (Array.isArray(pending.warnings) && !pending.warnings.includes(message)) pending.warnings.push(message)
      } finally {
        publish()
      }
    })()
  }

  const dispatchAgy = async ({ agent, role, roleCfg = {}, args, promptText, mode, writeSet, hasSpecRef, specRef, roleSlug, preDevSnapshot = null, reviewDiff = null, onHandleRegistered = null, continueFrom = null, sessionKey = null, sessionClaim = null, specContext = null, writeSetBaseline = null, outputTarget = null, signal = null }) => {
    // A follow-up round (`send_message` / `handleAgyContinue`) resumes the same
    // agy conversation: its role, mode, cwd, writeSet scope, name and slug must
    // come from the settled source handle, never from the caller.
    if (continueFrom) {
      role = continueFrom.role
      mode = continueFrom.mode
      writeSet = continueFrom.writeSet
      roleSlug = continueFrom.roleSlug
      hasSpecRef = continueFrom.hasSpecRef === true
    }
    // A caller-refreshed `specContext` / `writeSetBaseline` (new round sha256 /
    // fresh per-turn git baseline) wins over the settled source handle's copy.
    const effectiveSpecContext = specContext ?? (continueFrom ? (continueFrom.specContext ?? null) : null)
    const effectiveWriteSetBaseline = writeSetBaseline ?? (continueFrom ? (continueFrom.writeSetBaseline ?? null) : null)
    const effectiveOutputTarget = outputTarget ?? (continueFrom ? (continueFrom.outputTarget ?? null) : null)
    const inheritedOwnsOutputPath = continueFrom ? continueFrom.ownsOutputPath === true : false
    const cwdRes = resolveWorkspaceCwd(agent, continueFrom ? continueFrom.cwd : args?.cwd)
    if (!cwdRes?.ok) return makeToolError(cwdRes?.reason ?? 'Invalid cwd', 'INVALID_CWD')
    const cwd = cwdRes.cwd
    const runMode = mode ?? role
    const slug = roleSlug ?? ROLE_SLUGS[role] ?? role
    const runId = `agy-${slug}-${randomUUID()}`
    let resolvedName = null
    if (continueFrom) {
      resolvedName = continueFrom.name ?? null
    } else if (args?.name !== undefined && args?.name !== null && args?.name !== '') {
      if (typeof args.name !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(args.name) || args.name === 'lead') {
        return makeToolError('name must match /^[a-z][a-z0-9-]{0,31}$/ and cannot be "lead"', 'INVALID_ARGS')
      }
      resolvedName = args.name
    }
    const parentSessionId = agent?.session?.id ?? agent?.id
    if (!parentSessionId) return makeToolError('缺少父会话 ID，无法派发 agy 运行', 'MISSING_PARENT_SESSION')
    if (signal?.aborted === true) return makeToolError('agy 启动已被取消', 'AGY_CANCELED')

    const store = typeof getStore === 'function' ? getStore() : null
    const model = typeof roleModelOf === 'function' ? roleModelOf(roleCfg) : (roleCfg?.model ?? '')
    const startedAt = now()
    const round = continueFrom ? (continueFrom.round ?? 1) + 1 : 1
    const continuedFrom = continueFrom ? continueFrom.runId : null
    const todoId = continueFrom
      ? (typeof continueFrom.todoId === 'string' && continueFrom.todoId.trim() !== '' ? continueFrom.todoId.trim() : null)
      : (typeof args?.todoId === 'string' && args.todoId.trim() !== '' ? args.todoId.trim() : null)
    try {
      await store.reserveAgyRun({
        runId, parentSessionId, role, provider: 'agy', model, status: 'running', createdAt: startedAt,
        ...(todoId ? { todoId } : {}),
        ...(round > 1 ? { round, continuedFrom } : {}),
        ...(preDevSnapshot ? { preDevSnapshot } : {}),
        ...(effectiveSpecContext
          ? {
              ...(effectiveSpecContext.specRef ? { specRef: effectiveSpecContext.specRef } : {}),
              ...(effectiveSpecContext.specPathKey ? { specPathKey: effectiveSpecContext.specPathKey } : {}),
              ...(typeof effectiveSpecContext.sha256 === 'string' && effectiveSpecContext.sha256 !== ''
                ? { specSha256: effectiveSpecContext.sha256 }
                : {}),
            }
          : {}),
      })
    } catch (error) {
      return makeToolError(`预登记 agy 运行记录失败：${error instanceof Error ? error.message : String(error)}`, 'STORAGE_ERROR')
    }

    const reviewDiffPath = typeof reviewDiff?.diffPath === 'string' && reviewDiff.diffPath !== ''
      ? reviewDiff.diffPath
      : (typeof continueFrom?.reviewDiffPath === 'string' && continueFrom.reviewDiffPath !== '' ? continueFrom.reviewDiffPath : null)
    const extraReadRoots = reviewDiffPath ? [reviewDiffPath] : []
    const readOnlySandbox = typeof readOnlySandboxFor === 'function'
      ? readOnlySandboxFor({ role, cwd, writeSet }) === true
      : false
    const permissionPolicy = typeof permissionPolicyFor === 'function'
      ? permissionPolicyFor({ role, cwd, writeSet, extraReadRoots })
      : undefined
    const client = clientFactory({
      cwd,
      agyBin,
      permissionPolicy,
      ...(readOnlySandbox ? { readOnlySandbox: true } : {}),
      ...(continueFrom ? { resumeSessionId: continueFrom.acpSessionId } : {}),
    })
    const timeoutSec = clampTimeoutSec(roleCfg?.totalTimeoutSec)
    const effectiveHasSpecRef = hasSpecRef !== undefined ? hasSpecRef === true : Boolean(specRef ?? args?.specRef)

    let resolveSettled
    const settledPromise = new Promise(resolve => { resolveSettled = resolve })
    let rejectStartupDeadline
    const startupDeadlinePromise = new Promise((_, reject) => { rejectStartupDeadline = reject })
    startupDeadlinePromise.catch(() => {})

    const handle = {
      runId, name: resolvedName, role, roleSlug: slug, mode: runMode, model, cwd, parentSessionId,
      status: 'running', client, startedAt, settledAt: null, deadlineAt: null,
      result: null, pendingResult: null, settling: false, finalized: false, publishSettle: null,
      settled: settledPromise, resolveSettled,
      collected: false,
      effectModel: null, effectThoughtLevel: null,
      warnings: [], overrideStatus: null, cancelRequested: false, failureCode: null,
      hasSpecRef: effectiveHasSpecRef, deadlineTimer: null, forceKillTimer: null,
      starting: true,
      rejectStartupDeadline,
      // Continuation state: `acpSessionId` is what follow-up rounds resume, and
      // `round` / `continuedFrom` record which follow-up round this run is.
      writeSet: writeSet ?? null,
      todoId,
      acpSessionId: null,
      round,
      continuedFrom,
      resumeMethod: null,
      preDevSnapshot: preDevSnapshot ?? null,
      reviewDiffPath,
      roundText: null,
      // G4 spec fingerprint context (`designReview`), G3 per-turn git
      // baseline (`dev`) and P0-2 design outputTarget: injected by caller.
      specContext: effectiveSpecContext,
      writeSetBaseline: effectiveWriteSetBaseline,
      outputTarget: effectiveOutputTarget,
      ownsOutputPath: inheritedOwnsOutputPath,
      specApprovalOutcome: 'none',
      // Aggregation & bounded read-only shell allowlist auto-recovery state.
      priorToolCallCount: 0,
      priorDeniedPermissionCount: 0,
      priorToolKindCounts: {},
      tokens: null,
      lastDeniedEvent: null,
      autoRecoveryCount: 0,
      autoRecoveryAttempted: false,
      autoRecovered: false,
      // Non-null only for follow-up rounds: released at settlement (or by the
      // caller when the dispatch itself fails).
      sessionKey,
      sessionClaim,
    }
    handles.set(runId, handle)
    // Release the caller's pending-dispatch placeholder synchronously now that
    // this handle is visible to listActiveHandles(), avoiding double counting.
    try { onHandleRegistered?.() } catch { /* best-effort */ }

    // Arm the overall deadline BEFORE start/setMode/setModel so a hung startup
    // RPC cannot leak the shard slot forever.
    const deadlineMs = timeoutSec * 1000
    handle.deadlineAt = now() + deadlineMs
    handle.deadlineTimer = unrefTimer(setTimeout(() => {
      if (isSettled(handle)) return
      handle.overrideStatus = 'timed_out'
      try { handle.client.cancel() } catch { /* best-effort */ }
      const timeoutError = new Error(`agy 启动/运行超过 deadline（${timeoutSec}s）`)
      timeoutError.code = 'AGY_TIMEOUT'
      if (handle.starting) {
        // Startup timeout is finalized on a single path in the catch block
        // below so status, store, and circuit-breaker accounting never double-fire.
        handle.rejectStartupDeadline?.(timeoutError)
        return
      }
      // Defer disposeClient until cancelGraceMs elapses so `session/cancel`
      // gets a real grace window before forceKill + dispose.
      handle.forceKillTimer = unrefTimer(setTimeout(() => {
        handle.forceKillTimer = null
        try { handle.client.forceKill() } catch { /* best-effort */ }
        disposeClient(handle.client)
      }, cancelGraceMs))
      settle(handle, 'timed_out', null, { deferDispose: true })
    }, deadlineMs))

    let onStartupAbort = null
    const removeStartupAbort = () => {
      if (onStartupAbort && typeof signal?.removeEventListener === 'function') {
        signal.removeEventListener('abort', onStartupAbort)
      }
      onStartupAbort = null
    }
    try {
      if (signal && typeof signal.addEventListener === 'function') {
        onStartupAbort = () => {
          if (!handle.starting || isSettled(handle)) return
          handle.cancelRequested = true
          handle.overrideStatus = 'canceled'
          try { client.cancel() } catch { /* best-effort */ }
          const cancelError = new Error('agy 启动已被取消')
          cancelError.code = 'AGY_CANCELED'
          handle.rejectStartupDeadline?.(cancelError)
        }
        signal.addEventListener('abort', onStartupAbort, { once: true })
        if (signal.aborted === true) {
          onStartupAbort()
          await startupDeadlinePromise
        }
      }
      await Promise.race([
        (async () => {
          const startInfo = await client.start()
          // Capture the ACP session id that a later follow-up round will resume.
          const startedSessionId = client.state?.sessionId
          handle.acpSessionId = typeof startedSessionId === 'string' && startedSessionId !== '' ? startedSessionId : null
          if (continueFrom) {
            handle.resumeMethod = mapResumeMethod(startInfo?.resumedVia ?? client.state?.resumedVia)
          }
          if (handle.acpSessionId === null) {
            handle.warnings.push('agy 未回报 ACP sessionId，本次运行无法续聊（send_message 续聊不可用）')
          }
          await client.setMode('default')
          const currentModeId = client.state?.currentModeId
          if (currentModeId !== null && currentModeId !== undefined && currentModeId !== 'default') {
            throw new Error(`agy 未接受 default 权限模式（当前 mode=${String(currentModeId)}）`)
          }
          if (currentModeId === null || currentModeId === undefined) {
            handle.warnings.push('agy 未通告当前权限模式（currentModeId 缺失），未能验证 default 模式已生效')
          }
          if (typeof roleCfg?.model === 'string' && roleCfg.model.trim() !== '') {
            const setModelResult = await client.setModel(roleCfg.model)
            if (setModelResult?.model !== undefined) handle.effectModel = setModelResult.model
            if (setModelResult?.thoughtLevel !== undefined) handle.effectThoughtLevel = setModelResult.thoughtLevel
            if (setModelResult?.matched === false) {
              handle.warnings.push(`模型档位未完全匹配：请求 ${setModelResult.requested ?? roleCfg.model}，实际 model=${handle.effectModel}、thought_level=${handle.effectThoughtLevel}`)
            }
          }
          if (handle.effectModel === null) handle.effectModel = model || roleCfg?.model || null
        })(),
        startupDeadlinePromise,
      ])
      handle.starting = false
      handle.rejectStartupDeadline = null
      // Arm the stall watchdog once the prompt phase begins: trips if the child
      // makes zero observable ACP progress (with no in-flight tool call) for
      // `effectiveStallTimeoutMs` (default 90s; configurable/disableable via
      // `roleCfg.stallTimeoutMs` / `roleCfg.stallTimeoutSec`), or stalls for
      // `postDenyStallMs` (default 30s) after >= 2 consecutive permission denials.
      // `roleCfg.stallTimeoutSec` is the validated user config field (`0` disables,
      // `30..7200` overrides); `roleCfg.stallTimeoutMs` is an internal/test-only override.
      const effectiveStallTimeoutMs = (() => {
        if (typeof roleCfg?.stallTimeoutMs === 'number' && Number.isFinite(roleCfg.stallTimeoutMs)) {
          return roleCfg.stallTimeoutMs
        }
        if (typeof roleCfg?.stallTimeoutSec === 'number' && Number.isFinite(roleCfg.stallTimeoutSec)) {
          return roleCfg.stallTimeoutSec * 1000
        }
        return stallTimeoutMs
      })()
      const hasGeneralStall = Number.isFinite(effectiveStallTimeoutMs) && effectiveStallTimeoutMs > 0
      const hasPostDenyStall = Number.isFinite(postDenyStallMs) && postDenyStallMs > 0
      const hasInFlightToolCall = (client) => {
        const calls = client?.state?.toolCalls
        if (!Array.isArray(calls) || calls.length === 0) return false
        for (const call of calls) {
          const status = typeof call?.status === 'string' ? call.status.trim().toLowerCase() : ''
          if (status === '' || !TERMINAL_TOOL_CALL_STATUSES.has(status)) return true
        }
        return false
      }
      if ((hasGeneralStall || hasPostDenyStall) && Number.isFinite(stallPollMs) && stallPollMs > 0) {
        let lastProgressAt = now()
        let lastObservedActivity = handle.client?.state?.lastActivityAt ?? null
        let lastObservedTools = toolCallCountOf(handle)
        let lastObservedTextLen = roundTextOf(handle).length
        let lastObservedDenies = deniedPermissionCountOf(handle)
        let consecutiveDenies = 0
        let lastDenyAt = null
        handle.stallTimer = unrefTimer(setInterval(() => {
          if (isSettled(handle) || handle.starting) {
            if (handle.stallTimer !== null) {
              clearInterval(handle.stallTimer)
              handle.stallTimer = null
            }
            return
          }
          const currentNow = now()
          const curActivity = handle.client?.state?.lastActivityAt ?? null
          const curTools = toolCallCountOf(handle)
          const curTextLen = roundTextOf(handle).length
          const curDenies = deniedPermissionCountOf(handle)
          const denyDelta = Math.max(0, curDenies - lastObservedDenies)
          const toolDelta = Math.max(0, curTools - lastObservedTools)
          const textDelta = Math.max(0, curTextLen - lastObservedTextLen)
          const activityChanged = curActivity !== null && curActivity !== lastObservedActivity

          lastObservedActivity = curActivity
          lastObservedTools = curTools
          lastObservedTextLen = curTextLen
          lastObservedDenies = curDenies

          // Only non-deny tool growth or text output counts as genuine work
          // that clears a consecutive-denial streak. A denied tool_call frame
          // increments both `curTools` and `curDenies` by 1 (`toolDelta <= denyDelta`).
          const grewWork = toolDelta > denyDelta || textDelta > 0
          if (grewWork) {
            lastProgressAt = currentNow
            if (denyDelta > 0) {
              consecutiveDenies = denyDelta
              lastDenyAt = currentNow
            } else {
              consecutiveDenies = 0
              lastDenyAt = null
            }
            return
          }
          if (denyDelta > 0) {
            consecutiveDenies += denyDelta
            lastDenyAt = currentNow
            return
          }
          if (activityChanged) {
            lastProgressAt = currentNow
            return
          }

          const idleMs = Math.max(0, currentNow - lastProgressAt)
          const postDenyHit = hasPostDenyStall
            && consecutiveDenies >= 2
            && lastDenyAt !== null
            && Math.max(0, currentNow - lastDenyAt) >= postDenyStallMs
            && idleMs >= postDenyStallMs
          const generalHit = hasGeneralStall
            && !hasInFlightToolCall(handle.client)
            && idleMs >= effectiveStallTimeoutMs
          if (!postDenyHit && !generalHit) return
          clearInterval(handle.stallTimer)
          handle.stallTimer = null
          handle.overrideStatus = 'timed_out'
          handle.failureCode = postDenyHit ? 'AGY_STALLED_AFTER_DENY' : 'AGY_STALLED'
          try { handle.client.cancel() } catch { /* best-effort */ }
          handle.forceKillTimer = unrefTimer(setTimeout(() => {
            handle.forceKillTimer = null
            try { handle.client.forceKill() } catch { /* best-effort */ }
            disposeClient(handle.client)
          }, cancelGraceMs))
          const lastTool = lastToolLabelOf(handle.client)
          const reason = postDenyHit
            ? `agy 连续 ${consecutiveDenies} 次权限被拒后停滞超过 ${Math.round(postDenyStallMs / 1000)}s（lastTool=${lastTool ?? 'none'}），已自动熔断并释放槽位。`
            : `agy 无任何工具或输出活动超过 ${Math.round(effectiveStallTimeoutMs / 1000)}s（lastTool=${lastTool ?? 'none'}），已自动判停滞并释放槽位。`
          settle(handle, 'timed_out', reason, { deferDispose: true })
        }, stallPollMs))
      }
    } catch (error) {
      handle.starting = false
      handle.rejectStartupDeadline = null
      clearTimeout(handle.deadlineTimer)
      handle.deadlineTimer = null
      if (handle.stallTimer !== null && handle.stallTimer !== undefined) {
        clearInterval(handle.stallTimer)
        handle.stallTimer = null
      }
      if (handle.forceKillTimer !== null) {
        clearTimeout(handle.forceKillTimer)
        handle.forceKillTimer = null
      }
      const msg = error instanceof Error ? error.message : String(error)
      const code = error?.code ? ` (${error.code})` : ''
      const safeMsg = safeText(msg)
      const attachRunId = (errResult) => {
        if (errResult && typeof errResult === 'object') {
          if (errResult.error && typeof errResult.error === 'object') {
            errResult.error.info = { ...(errResult.error.info ?? {}), runId }
          } else {
            errResult.info = { runId }
          }
          errResult.runId = runId
        }
        return errResult
      }
      // User-requested cancel during startup must stay `canceled` / `AGY_CANCELED`
      // so auto-routing does not treat it as a provider failure or trip the breaker.
      if (handle.cancelRequested || handle.overrideStatus === 'canceled' || error?.code === 'AGY_CANCELED') {
        if (!isSettled(handle)) {
          handle.status = 'canceled'
          handle.settledAt = now()
          handle.result = buildPayload(handle)
          handle.finalized = true
          disposeClient(client)
          releaseSession(handle.sessionKey, handle.sessionClaim)
          try {
            await store.updateAgyRun(runId, { status: 'canceled', endedAt: handle.settledAt })
          } catch { /* best-effort cleanup */ }
          handle.resolveSettled(handle.result)
        }
        handles.delete(runId)
        return attachRunId(makeToolError('agy 启动已被取消', 'AGY_CANCELED'))
      }
      // Startup timeout: single settlement path (no onRunSettled double-count).
      if (error?.code === 'AGY_TIMEOUT' || handle.overrideStatus === 'timed_out') {
        if (!isSettled(handle)) {
          handle.status = 'timed_out'
          handle.failureCode = 'AGY_TIMEOUT'
          handle.settledAt = now()
          handle.result = buildPayload(handle)
          handle.finalized = true
          releaseSession(handle.sessionKey, handle.sessionClaim)
          handle.forceKillTimer = unrefTimer(setTimeout(() => {
            handle.forceKillTimer = null
            try { client.forceKill() } catch { /* best-effort */ }
            disposeClient(client)
          }, cancelGraceMs))
          try {
            await store.updateAgyRun(runId, {
              status: 'timed_out',
              endedAt: handle.settledAt,
              errorCode: 'AGY_TIMEOUT',
              ...(safeMsg ? { errorMessage: safeMsg } : {}),
            })
          } catch { /* best-effort cleanup */ }
          handle.resolveSettled(handle.result)
        }
        handles.delete(runId)
        const failurePrefix = continueFrom ? 'agy 续聊超时' : 'agy 启动超时'
        return attachRunId(makeToolError(`${failurePrefix}：${msg}${code}`, 'AGY_TIMEOUT'))
      }
      handle.status = 'failed'
      handles.delete(runId)
      disposeClient(client)
      releaseSession(handle.sessionKey, handle.sessionClaim)
      // Preserve AGY_MODE_DRIFT and AGY_FORBIDDEN_TOOL verbatim (must never be
      // rewritten to AGY_START_FAILED, which would trip failover/breaker). A
      // resumed session that agy no longer knows stays AGY_SESSION_NOT_FOUND.
      const failureCode = (error?.code === 'AGY_MODE_DRIFT' || error?.code === 'AGY_FORBIDDEN_TOOL')
        ? error.code
        : (continueFrom !== null && error?.code === 'AGY_SESSION_NOT_FOUND'
            ? 'AGY_SESSION_NOT_FOUND'
            : 'AGY_START_FAILED')
      try {
        await store.updateAgyRun(runId, {
          status: 'failed',
          endedAt: now(),
          errorCode: failureCode,
          ...(safeMsg ? { errorMessage: safeMsg } : {}),
        })
      } catch { /* best-effort cleanup */ }
      const failurePrefix = continueFrom ? 'agy 续聊失败' : 'agy 启动失败'
      return attachRunId(makeToolError(`${failurePrefix}：${msg}${code}`, failureCode))
    } finally {
      removeStartupAbort()
    }

    const canAttemptReadOnlyShellRecovery = (stopStatus, lastDenied) => stopStatus === 'completed'
      && !handle.overrideStatus
      && !handle.cancelRequested
      && roundTextOf(handle).trim() === ''
      && deniedPermissionCountOf(handle) > 0
      && handle.round === 1
      && handle.autoRecoveryCount < MAX_READONLY_SHELL_RECOVERIES
      && handle.acpSessionId !== null
      && (handle.deadlineAt === null || now() < handle.deadlineAt)
      && lastDenied?.category === 'readonly_shell_allowlist'

    const attemptReadOnlyShellRecovery = async (lastDenied) => {
      handle.autoRecoveryCount += 1
      handle.autoRecoveryAttempted = true
      const finalAttempt = handle.autoRecoveryCount >= MAX_READONLY_SHELL_RECOVERIES
      handle.priorToolCallCount += handle.client?.state?.toolCallCount ?? 0
      handle.priorDeniedPermissionCount += handle.client?.state?.deniedPermissionCount ?? 0
      handle.priorToolKindCounts = mergeToolKindCounts(handle.priorToolKindCounts, toolKindCountsOfClient(handle.client))
      handle.lastDeniedEvent = lastDenied
      const deniedLabel = lastDenied?.target || 'command'
      handle.warnings.push(
        finalAttempt
          ? `因只读 shell 白名单拒绝（${deniedLabel}），正在同一会话发起最终纠偏收口（禁调 shell，直接输出结论）。`
          : `首轮因只读 shell 白名单拒绝（${deniedLabel}），正在同一会话发起第 ${handle.autoRecoveryCount} 次纠偏续轮。`,
      )
      disposeClient(handle.client)
      // Detach the prior client before building the recovery one: its counts are
      // already folded into `prior*`, so leaving it attached would double-count
      // whenever `clientFactory` throws before the swap below.
      handle.client = null
      let recoveryClient = null
      try {
        recoveryClient = clientFactory({
          cwd,
          agyBin,
          permissionPolicy,
          ...(readOnlySandbox ? { readOnlySandbox: true } : {}),
          resumeSessionId: handle.acpSessionId,
        })
        handle.client = recoveryClient
        await recoveryClient.start()
        if (isSettled(handle) || handle.cancelRequested) {
          disposeClient(recoveryClient)
          return
        }
        await recoveryClient.setMode('default')
        if (isSettled(handle) || handle.cancelRequested) {
          disposeClient(recoveryClient)
          return
        }
        const currentModeId = recoveryClient.state?.currentModeId
        if (currentModeId !== null && currentModeId !== undefined && currentModeId !== 'default') {
          throw new Error(`agy 自动纠偏续轮未接受 default 权限模式（当前 mode=${String(currentModeId)}）`)
        }
        if (typeof roleCfg?.model === 'string' && roleCfg.model.trim() !== '') {
          const setModelResult = await recoveryClient.setModel(roleCfg.model)
          if (setModelResult?.model !== undefined) handle.effectModel = setModelResult.model
          if (setModelResult?.thoughtLevel !== undefined) handle.effectThoughtLevel = setModelResult.thoughtLevel
        }
        if (isSettled(handle) || handle.cancelRequested) {
          disposeClient(recoveryClient)
          return
        }
        const recoveryPrompt = typeof composeRecoveryPrompt === 'function'
          ? composeRecoveryPrompt({
              role: handle.role,
              deniedTarget: lastDenied?.target ?? null,
              deniedReason: lastDenied?.reason ?? null,
              finalAttempt,
            })
          : defaultRecoveryPrompt({
              deniedTarget: lastDenied?.target ?? null,
              deniedReason: lastDenied?.reason ?? null,
              finalAttempt,
            })
        const recResult = await recoveryClient.prompt(recoveryPrompt)
        if (isSettled(handle)) return
        handle.tokens = accumulateAgyUsage(handle.tokens, recResult?.usage)
        handle.roundText = typeof recResult?.text === 'string' ? recResult.text : null
        const recStopStatus = mapStopReasonToStatus(recResult?.stopReason)
        if (recStopStatus === 'completed' && roundTextOf(handle).trim() !== '') {
          handle.autoRecovered = true
        } else {
          const nextDenied = lastDeniedEventOf(handle)
          if (canAttemptReadOnlyShellRecovery(recStopStatus, nextDenied)) {
            return attemptReadOnlyShellRecovery(nextDenied)
          }
        }
        const recExtra = recStopStatus === 'failed' && recResult?.stopReason !== undefined
          ? `agy 结束原因异常：${String(recResult.stopReason)}`
          : null
        settle(handle, handle.overrideStatus ?? recStopStatus, recExtra)
      } catch (error) {
        if (isSettled(handle)) return
        if (recoveryClient) disposeClient(recoveryClient)
        handle.roundText = ''
        if (!handle.cancelRequested && !handle.overrideStatus) {
          handle.failureCode = (error?.code === 'AGY_MODE_DRIFT' || error?.code === 'AGY_FORBIDDEN_TOOL')
            ? error.code
            : 'AGY_TOOL_DENIED'
        }
        const msg = error instanceof Error ? error.message : String(error)
        settle(
          handle,
          handle.overrideStatus ?? (handle.cancelRequested ? 'canceled' : 'failed'),
          `agy 自动纠偏续轮失败：${msg}`,
        )
      }
    }

    Promise.resolve()
      .then(() => client.prompt(promptText))
      .then(
        result => {
          if (isSettled(handle)) {
            if (handle.forceKillTimer !== null) {
              clearTimeout(handle.forceKillTimer)
              handle.forceKillTimer = null
              disposeClient(client)
            }
            return
          }
          // Keep only this round's text (a resumed session's replay lands in the
          // client accumulator, never in this delta).
          handle.tokens = accumulateAgyUsage(handle.tokens, result?.usage)
          handle.roundText = typeof result?.text === 'string' ? result.text : null
          const stopStatus = mapStopReasonToStatus(result?.stopReason)
          const lastDenied = lastDeniedEventOf(handle)
          if (canAttemptReadOnlyShellRecovery(stopStatus, lastDenied)) {
            return attemptReadOnlyShellRecovery(lastDenied)
          }
          const extra = stopStatus === 'failed' && result?.stopReason !== undefined
            ? `agy 结束原因异常：${String(result.stopReason)}`
            : null
          settle(handle, handle.overrideStatus ?? stopStatus, extra)
        },
        error => {
          if (isSettled(handle)) {
            if (handle.forceKillTimer !== null) {
              clearTimeout(handle.forceKillTimer)
              handle.forceKillTimer = null
              disposeClient(client)
            }
            return
          }
          if (!handle.cancelRequested && !handle.overrideStatus && typeof error?.code === 'string' && error.code.trim() !== '') {
            handle.failureCode = error.code.trim()
          }
          const msg = error instanceof Error ? error.message : String(error)
          settle(handle, handle.overrideStatus ?? (handle.cancelRequested ? 'canceled' : 'failed'), `agy 运行异常结束：${msg}`)
        },
      )

    return makeJsonToolResult({
      runId,
      agentId: runId,
      ...(handle.name ? { name: handle.name } : {}),
      role,
      mode: runMode,
      provider: 'agy',
      model,
      effectModel: handle.effectModel,
      effectThoughtLevel: handle.effectThoughtLevel,
      timeoutSec,
      hardDeadlineSec: timeoutSec,
      ...(handle.round > 1 ? { round: handle.round, continuedFrom: handle.continuedFrom } : {}),
      ...(handle.resumeMethod ? { resumeMethod: handle.resumeMethod } : {}),
      ...(handle.preDevSnapshot ? { preDevSnapshot: handle.preDevSnapshot } : {}),
      ...(reviewDiff ? {
        reviewDiff: {
          baseRef: reviewDiff.baseRef,
          baseSource: reviewDiff.baseSource,
          ...(reviewDiff.baseAdvanced === true ? { baseAdvanced: true, head: reviewDiff.head } : {}),
          mode: reviewDiff.mode,
          diffBytes: reviewDiff.diffBytes ?? 0,
          truncated: reviewDiff.truncated === true,
          ...(reviewDiff.diffPath ? { diffPath: reviewDiff.diffPath } : {}),
        },
      } : {}),
    })
  }

  const handleAgyWait = async (input, maybeArgs) => {
    const { parentSessionId, args } = normalizeCallInput(input, maybeArgs)
    const runId = args?.runId
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return makeToolError('runId 必须是非空字符串', 'INVALID_ARGS')
    }
    pruneSettledHandles()
    const timeoutSec = clampWaitTimeoutSec(args?.timeoutSec)
    const handle = handles.get(runId)
    if (!handle) return makeToolError(`未找到 agy 运行句柄：${runId}（句柄已回收或不属于本进程；历史记录可在侧边栏 Agy 智能体面板查看，或重新派发对应角色工具）`, 'AGY_RUN_NOT_FOUND')
    if (handle.parentSessionId !== parentSessionId) {
      return makeToolError('该 agy 运行不属于当前会话，拒绝访问', 'AGY_OWNERSHIP_DENIED')
    }

    if (isSettled(handle)) {
      handle.collected = true
      return makeJsonToolResult(compactForHandle(handle))
    }

    const dedupPayload = hint => makeJsonToolResult({
      runId,
      status: 'running',
      terminal: false,
      deduped: true,
      hint,
    })

    const nowMs = now()
    for (const [key, entry] of waitDedup) {
      if (nowMs - entry.startedAt >= AGY_RUN_DEFAULTS.waitDedupMs) waitDedup.delete(key)
    }
    // A second wait for a runId that already has one blocking must not queue
    // behind it: answer `deduped` immediately instead of holding a second timer.
    if (inFlightWaits.has(runId)) return dedupPayload('该 runId 已有在途等待，请等待其返回或稍后再查。')
    const lastWait = waitDedup.get(runId)
    if (lastWait && lastWait.timeoutSec === timeoutSec && nowMs - lastWait.startedAt < AGY_RUN_DEFAULTS.waitDedupMs && !isSettled(handle)) {
      return dedupPayload('15 秒内重复等待相同 runId 与 timeoutSec，请稍后再查询或等待终态。')
    }

    // The dedup window is measured from when this wait STARTED, not from when it
    // returned: a long wait (e.g. timeoutSec=300) that returns `running` must let
    // the immediate follow-up wait actually block again.
    const waitStartedAt = now()
    const waitTimer = cancellableSleep(timeoutSec * 1000)
    inFlightWaits.add(runId)
    try {
      await Promise.race([handle.settled, waitTimer.promise])
    } finally {
      waitTimer.cancel()
      inFlightWaits.delete(runId)
    }
    if (isSettled(handle)) {
      waitDedup.delete(runId)
      handle.collected = true
      return makeJsonToolResult(compactForHandle(handle))
    }

    const payload = {
      runId,
      status: 'running',
      terminal: false,
      progress: {
        elapsedSec: Math.max(0, Math.floor((now() - handle.startedAt) / 1000)),
        lastActivityAt: handle.client?.state?.lastActivityAt ?? handle.startedAt,
        toolCallCount: toolCallCountOf(handle),
        lastToolLabel: lastToolLabelOf(handle.client),
      },
    }
    waitDedup.set(runId, { timeoutSec, startedAt: waitStartedAt })
    return makeJsonToolResult(payload)
  }

  const handleAgyCancel = async (input, maybeArgs) => {
    const { parentSessionId, args } = normalizeCallInput(input, maybeArgs)
    const runId = args?.runId
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return makeToolError('runId 必须是非空字符串', 'INVALID_ARGS')
    }
    pruneSettledHandles()
    const handle = handles.get(runId)
    if (!handle) return makeToolError(`未找到 agy 运行句柄：${runId}（句柄已回收或不属于本进程；历史记录可在侧边栏 Agy 智能体面板查看，或重新派发对应角色工具）`, 'AGY_RUN_NOT_FOUND')
    if (handle.parentSessionId !== parentSessionId) {
      return makeToolError('该 agy 运行不属于当前会话，拒绝取消', 'AGY_OWNERSHIP_DENIED')
    }
    if (isSettled(handle) || TERMINAL_STATUSES.has(handle.status)) {
      // Do NOT mark `collected = true` here: an idempotent interrupt on an already-settled
      // run must not discard its uncollected terminal result before `wait_agent` drains it.
      return makeJsonToolResult({ runId, status: handle.status, terminal: true, canceled: false, idempotent: true })
    }

    handle.cancelRequested = true
    handle.overrideStatus = 'canceled'
    try { handle.client.cancel() } catch { /* best-effort */ }
    if (handle.starting && typeof handle.rejectStartupDeadline === 'function') {
      const cancelError = new Error('agy 启动已被取消')
      cancelError.code = 'AGY_CANCELED'
      handle.rejectStartupDeadline(cancelError)
    }
    const graceTimer = cancellableSleep(cancelGraceMs)
    try {
      await Promise.race([handle.settled, graceTimer.promise])
    } finally {
      graceTimer.cancel()
    }
    if (!isSettled(handle)) {
      try { handle.client.forceKill() } catch { /* best-effort */ }
      settle(handle, 'canceled')
    }
    handle.collected = true
    return makeJsonToolResult({ runId, status: 'canceled', terminal: true, canceled: true })
  }

  const listActiveHandles = () => {
    const out = []
    const nowMs = now()
    for (const handle of handles.values()) {
      if (isSettled(handle) || TERMINAL_STATUSES.has(handle.status)) continue
      const lastDenied = lastDeniedEventOf(handle)
      out.push({
        runId: handle.runId,
        role: handle.role,
        parentSessionId: handle.parentSessionId,
        model: handle.model,
        effectModel: handle.effectModel,
        effectThoughtLevel: handle.effectThoughtLevel,
        cwd: handle.cwd,
        writeSet: handle.writeSet,
        ...(handle.todoId ? { todoId: handle.todoId } : {}),
        startedAt: handle.startedAt,
        elapsedSec: Math.max(0, Math.floor((nowMs - handle.startedAt) / 1000)),
        ...(handle.round > 1 ? { round: handle.round, continuedFrom: handle.continuedFrom } : {}),
        toolCallCount: toolCallCountOf(handle),
        lastToolLabel: lastToolLabelOf(handle.client),
        deniedPermissionCount: deniedPermissionCountOf(handle),
        ...(lastDenied?.target ? { lastDeniedTarget: lastDenied.target } : {}),
        ...(lastDenied?.reason ? { lastDeniedReason: lastDenied.reason } : {}),
        ...(handle.autoRecoveryAttempted ? { autoRecovering: true } : {}),
      })
    }
    return out
  }

  /**
   * Sidebar snapshot for one parent session: in-flight handles plus terminal
   * rows. In-memory handles override the store record with the same runId (they
   * carry outputSummary), and persisted store rows also preserve effectModel /
   * toolCallCount / deniedPermissionCount / lastDenied* across handle eviction
   * or Host restart. A store row that still says `running` without a matching
   * handle is dropped instead of being reported as live. Store read failures
   * propagate to the caller.
   */
  const listRuns = async (parentSessionId) => {
    const store = typeof getStore === 'function' ? getStore() : null
    const stored = (await store?.listAgyRunsByParent?.(parentSessionId)) ?? []
    const running = listActiveHandles()
      .filter(handle => handle.parentSessionId === parentSessionId)
      .map(({ parentSessionId: _parentSessionId, ...row }) => row)
    const history = []
    const seen = new Set()
    for (const handle of handles.values()) {
      if (handle.parentSessionId !== parentSessionId || !isSettled(handle)) continue
      seen.add(handle.runId)
      const text = typeof handle.result?.text === 'string' ? handle.result.text : ''
      const lastDenied = handle.lastDeniedEvent ?? null
      history.push({
        runId: handle.runId,
        role: handle.role,
        model: handle.model,
        status: handle.status,
        errorCode: handle.failureCode ?? null,
        effectModel: handle.effectModel ?? null,
        effectThoughtLevel: handle.effectThoughtLevel ?? null,
        createdAt: handle.startedAt,
        endedAt: handle.settledAt ?? null,
        durationMs: handle.result?.durationMs ?? null,
        ...(handle.round > 1 ? { round: handle.round, continuedFrom: handle.continuedFrom } : {}),
        resumable: isHandleResumable(handle),
        ...(handle.resumeMethod ? { resumeMethod: handle.resumeMethod } : {}),
        ...(Array.isArray(handle.result?.blockedQuestions) && handle.result.blockedQuestions.length > 0
          ? { blockedQuestions: handle.result.blockedQuestions }
          : {}),
        toolCallCount: handle.result?.toolCallCount ?? 0,
        deniedPermissionCount: handle.result?.deniedPermissionCount ?? 0,
        ...(isNonEmptyObject(handle.result?.tokens) ? { tokens: handle.result.tokens } : {}),
        ...(isNonEmptyObject(handle.result?.toolKindCounts) ? { toolKindCounts: handle.result.toolKindCounts } : {}),
        ...(lastDenied?.target ? { lastDeniedTarget: lastDenied.target } : {}),
        ...(lastDenied?.reason ? { lastDeniedReason: lastDenied.reason } : {}),
        ...(handle.autoRecovered ? { autoRecovered: true } : {}),
        outputSummary: text.slice(0, AGY_UI_OUTPUT_SUMMARY_CHARS),
        ...(text.length > AGY_UI_OUTPUT_SUMMARY_CHARS ? { outputTruncated: true } : {}),
      })
    }
    for (const record of stored) {
      if (seen.has(record.runId)) continue
      // shortcut: 没有内存句柄的 store running 记录按陈旧数据剔除（跨进程崩溃由
      // 装载时的 `abortStaleAgyRuns()` 收敛），这里不猜它的真实状态。
      if (record.status === 'running') continue
      const createdAt = Number.isFinite(record.createdAt) ? record.createdAt : null
      const endedAt = Number.isFinite(record.endedAt) ? record.endedAt : null
      history.push({
        runId: record.runId,
        role: record.role ?? '',
        model: record.model ?? '',
        status: record.status,
        errorCode: record.errorCode ?? null,
        effectModel: typeof record.effectModel === 'string' && record.effectModel !== '' ? record.effectModel : null,
        effectThoughtLevel: typeof record.effectThoughtLevel === 'string' && record.effectThoughtLevel !== '' ? record.effectThoughtLevel : null,
        createdAt,
        endedAt,
        durationMs: createdAt !== null && endedAt !== null ? Math.max(0, endedAt - createdAt) : null,
        ...(Number.isInteger(record.round) && record.round > 1
          ? { round: record.round, continuedFrom: record.continuedFrom ?? null }
          : {}),
        resumable: false,
        ...(typeof record.resumeMethod === 'string' && record.resumeMethod !== '' ? { resumeMethod: record.resumeMethod } : {}),
        ...(Array.isArray(record.blockedQuestions) && record.blockedQuestions.length > 0
          ? { blockedQuestions: record.blockedQuestions }
          : {}),
        ...(Number.isFinite(record.toolCallCount) ? { toolCallCount: record.toolCallCount } : {}),
        ...(Number.isFinite(record.deniedPermissionCount) ? { deniedPermissionCount: record.deniedPermissionCount } : {}),
        ...(isNonEmptyObject(record.tokens) ? { tokens: record.tokens } : {}),
        ...(isNonEmptyObject(record.toolKindCounts) ? { toolKindCounts: record.toolKindCounts } : {}),
        ...(typeof record.errorMessage === 'string' && record.errorMessage !== '' ? { errorMessage: record.errorMessage } : {}),
        ...(typeof record.lastDeniedTarget === 'string' && record.lastDeniedTarget !== '' ? { lastDeniedTarget: record.lastDeniedTarget } : {}),
        ...(typeof record.lastDeniedReason === 'string' && record.lastDeniedReason !== '' ? { lastDeniedReason: record.lastDeniedReason } : {}),
        ...(record.autoRecovered === true ? { autoRecovered: true } : {}),
      })
    }
    history.sort((a, b) => (b.endedAt ?? b.createdAt ?? 0) - (a.endedAt ?? a.createdAt ?? 0))
    running.sort((a, b) => b.startedAt - a.startedAt)
    const truncated = history.length > AGY_UI_HISTORY_LIMIT
    return {
      running,
      history: truncated ? history.slice(0, AGY_UI_HISTORY_LIMIT) : history,
      ...(truncated ? { truncated: true } : {}),
    }
  }

  /**
   * Cancel one run by id for a parent session, reusing the `agy_cancel` tool
   * path. Error codes (`AGY_RUN_NOT_FOUND`, `AGY_OWNERSHIP_DENIED`,
   * `INVALID_ARGS`) are rethrown as `Error.code` so feeds/RPC can tell them
   * apart.
   */
  const cancelRun = async (parentSessionId, runId) => {
    const result = await handleAgyCancel({ parentSessionId, args: { runId } })
    if (result?.isError) {
      const error = new Error(result.error.message)
      error.code = result.error.info.code
      throw error
    }
    return result.value
  }

  /**
   * Follow up on a settled agy run as the next round of the SAME ACP
   * conversation. The source process was disposed at settle time, so the new
   * round spawns a fresh client that rehydrates the conversation through
   * `session/resume` (or `session/load`), re-pins `mode=default` and the
   * configured model, and returns a NEW runId for `agy_wait`.
   */
  const validateAgyContinueArgs = (args) => {
    if (typeof args?.runId !== 'string' || args.runId.trim().length === 0) {
      return makeToolError('runId 必须是非空字符串', 'INVALID_ARGS')
    }
    if (typeof args?.prompt !== 'string' || args.prompt.trim().length === 0) {
      return makeToolError('prompt 必须是非空字符串（本轮追问内容）', 'INVALID_ARGS')
    }
    return null
  }

  const handleAgyContinue = async ({ agent, args, roleConfigFor, onHandleRegistered = null, extra = null } = {}) => {
    const argsError = validateAgyContinueArgs(args)
    if (argsError !== null) return argsError
    const sourceRunId = args.runId
    const followUp = args.prompt
    const parentSessionId = agent?.session?.id ?? agent?.id
    if (!parentSessionId) return makeToolError('缺少父会话 ID，无法续聊 agy 运行', 'MISSING_PARENT_SESSION')
    pruneSettledHandles()
    const prev = handles.get(sourceRunId)
    if (!prev) {
      return makeToolError(
        `未找到 agy 运行句柄：${sourceRunId}（句柄已回收或不属于本进程，无法续聊；请重新派发对应角色工具）`,
        'AGY_RUN_NOT_FOUND',
      )
    }
    if (prev.parentSessionId !== parentSessionId) {
      return makeToolError('该 agy 运行不属于当前会话，拒绝续聊', 'AGY_OWNERSHIP_DENIED')
    }
    if (!isSettled(prev)) {
      return makeToolError(`agy 运行仍在途（${sourceRunId}），请先 wait_agent 至终态再续聊`, 'AGY_RUN_NOT_TERMINAL')
    }
    const acpSessionId = typeof prev.acpSessionId === 'string' && prev.acpSessionId !== '' ? prev.acpSessionId : null
    if (acpSessionId === null) {
      return makeToolError(
        '该 agy 运行没有可复用的 ACP 会话（启动阶段即失败），无法续聊；请重新派发对应角色工具',
        'AGY_CONTINUE_UNAVAILABLE',
      )
    }
    // agy appends to the conversation regardless of which round's runId the
    // caller passed, so always anchor the new round to the LATEST retained round
    // of this ACP session — otherwise `round` / `continuedFrom` would misreport
    // the chain and the role hint below would use a stale model.
    let latest = prev
    for (const handle of handles.values()) {
      if (handle.acpSessionId !== acpSessionId) continue
      if ((handle.round ?? 1) > (latest.round ?? 1)) latest = handle
    }
    if (latest.status === 'failed' && NON_RESUMABLE_FAILURE_CODES.has(latest.failureCode)) {
      const reasonLabel = latest.failureCode === 'AGY_MODE_DRIFT'
        ? '权限模式漂移'
        : (latest.failureCode === 'AGY_FORBIDDEN_TOOL' ? '禁用编排工具调用' : '空输出')
      return makeToolError(
        `该 agy 运行因 ${latest.failureCode} ${reasonLabel}失败，ACP 会话状态不可可靠续聊，请重新派发对应角色工具`,
        'AGY_CONTINUE_UNAVAILABLE',
      )
    }
    let roleCfg
    try {
      roleCfg = typeof roleConfigFor === 'function' ? (roleConfigFor(latest.role, { model: latest.model }) ?? {}) : {}
    } catch (error) {
      return makeToolError(
        `读取角色 ${latest.role} 配置失败，无法续聊：${error instanceof Error ? error.message : String(error)}`,
        'CONFIG_UNAVAILABLE',
      )
    }
    // A role re-pointed away from agy carries a non-agy model slug (`inherit`,
    // `<provider>/<model>`); sending that to agy would fail the resume start.
    if (roleCfg.provider !== undefined && roleCfg.provider !== 'agy') {
      return makeToolError(
        `角色 ${latest.role} 当前 provider 已不是 agy（provider=${String(roleCfg.provider)}），无法续聊该 agy 会话；请重新派发对应角色工具`,
        'AGY_CONTINUE_UNAVAILABLE',
      )
    }
    // Claim the conversation BEFORE any await: a second concurrent follow-up on
    // the same agy session must fail fast instead of forking a parallel round.
    if (activeSessions.has(acpSessionId)) {
      return makeToolError(
        `该 agy 会话已有在途追问（${acpSessionId}），请先 wait_agent 至其终态后再续聊`,
        'AGY_RUN_NOT_TERMINAL',
      )
    }
    const round = (latest.round ?? 1) + 1
    const promptText = typeof composeFollowUpPrompt === 'function'
      ? composeFollowUpPrompt({ role: latest.role, round, promptText: followUp })
      : followUp
    const sessionClaim = Symbol(acpSessionId)
    activeSessions.set(acpSessionId, sessionClaim)
    try {
      const result = await dispatchAgy({
        agent,
        role: latest.role,
        roleCfg,
        args: { cwd: latest.cwd },
        promptText,
        mode: latest.mode,
        writeSet: latest.writeSet,
        roleSlug: latest.roleSlug,
        hasSpecRef: latest.hasSpecRef,
        onHandleRegistered,
        continueFrom: latest,
        sessionKey: acpSessionId,
        sessionClaim,
        // Caller-refreshed context (`role-delegation.handleAgyContinue`): a new
        // round sha256 for `designReview`, a fresh baseline for `dev`. Only the
        // internal caller supplies `extra`; role/writeSet stay bound to `latest`.
        specContext: extra?.specContext ?? latest.specContext ?? null,
        writeSetBaseline: extra?.writeSetBaseline ?? null,
      })
      // A dispatch that never registered a handle (cwd/storage/startup failure)
      // releases the claim here; a registered handle releases it at settlement.
      if (result?.isError) releaseSession(acpSessionId, sessionClaim)
      return result
    } catch (error) {
      releaseSession(acpSessionId, sessionClaim)
      throw error
    }
  }

  /**
   * Resolve a unified control-plane `agent` reference (`send_message` /
   * `interrupt_agent`) against agy handles. Matches exact runId, alias `name`
   * owned by `parentSessionId` (latest round wins), or any `agy-` prefixed id
   * so evicted/unknown agy ids report AGY_RUN_NOT_FOUND instead of falling
   * through to DSH.
   */
  const AGY_RUN_ID_RE = /^agy-(?:design|dev|review|scout|research|design-review|standalone-review)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

  const resolveTarget = (parentSessionId, agentRef) => {
    if (typeof agentRef !== 'string') return { matched: false }
    const ref = agentRef.trim()
    if (ref.length === 0) return { matched: false }
    pruneSettledHandles()
    const direct = handles.get(ref)
    if (direct) {
      return direct.parentSessionId === parentSessionId
        ? { matched: true, runId: ref }
        : { matched: false }
    }
    let bestByName = null
    for (const handle of handles.values()) {
      if (handle.parentSessionId !== parentSessionId) continue
      if (handle.name !== ref) continue
      if (
        bestByName === null
        || (handle.round ?? 1) > (bestByName.round ?? 1)
        || ((handle.round ?? 1) === (bestByName.round ?? 1) && handle.startedAt > bestByName.startedAt)
      ) {
        bestByName = handle
      }
    }
    if (bestByName !== null) return { matched: true, runId: bestByName.runId }
    if (AGY_RUN_ID_RE.test(ref)) return { matched: true, runId: ref }
    return { matched: false }
  }

  const listAgentRows = (parentSessionId) => {
    pruneSettledHandles()
    const bySession = new Map()
    const standalone = []
    for (const handle of handles.values()) {
      if (handle.parentSessionId !== parentSessionId) continue
      if (typeof handle.acpSessionId === 'string' && handle.acpSessionId !== '') {
        const existing = bySession.get(handle.acpSessionId)
        if (
          !existing
          || (handle.round ?? 1) > (existing.round ?? 1)
          || ((handle.round ?? 1) === (existing.round ?? 1) && handle.startedAt > existing.startedAt)
        ) {
          bySession.set(handle.acpSessionId, handle)
        }
      } else {
        standalone.push(handle)
      }
    }
    const latestHandles = [...bySession.values(), ...standalone]
    latestHandles.sort((a, b) => {
      const aActive = !isSettled(a) && !TERMINAL_STATUSES.has(a.status)
      const bActive = !isSettled(b) && !TERMINAL_STATUSES.has(b.status)
      if (aActive !== bActive) return aActive ? -1 : 1
      return b.startedAt - a.startedAt
    })
    const nowMs = now()
    return latestHandles.map(handle => {
      const settled = isSettled(handle)
      const status = settled ? handle.status : 'running'
      const roundNum = handle.round ?? 1
      const resumable = isHandleResumable(handle)
      const safeAlias = handle.name ? String(handle.name).replace(/[\r\n]+/gu, ' ') : null
      const description = [
        `agy/${handle.role}`,
        safeAlias ? `alias=${safeAlias}` : null,
        handle.effectModel || handle.model || null,
        `round=${roundNum}`,
        settled ? `resumable=${resumable}` : null,
        settled
          ? (handle.collected ? 'collected' : 'uncollected')
          : `${Math.max(0, Math.floor((nowMs - handle.startedAt) / 1000))}s`,
      ].filter(Boolean).join(', ')
      return {
        name: handle.runId,
        status,
        description,
        provider: 'agy',
        runId: handle.runId,
        role: handle.role,
        round: roundNum,
        resumable,
        ...(handle.name ? { alias: handle.name } : {}),
      }
    })
  }

  const hasPendingOrActive = (parentSessionId) => {
    pruneSettledHandles()
    for (const handle of handles.values()) {
      if (handle.parentSessionId !== parentSessionId) continue
      if (!isSettled(handle)) return true
      if (handle.collected !== true) return true
    }
    return false
  }

  const activeSummaries = (parentSessionId) => {
    const nowMs = now()
    const out = []
    for (const handle of handles.values()) {
      if (handle.parentSessionId !== parentSessionId) continue
      if (isSettled(handle) || TERMINAL_STATUSES.has(handle.status)) continue
      out.push({
        runId: handle.runId,
        agentId: handle.runId,
        ...(handle.name ? { name: handle.name } : {}),
        role: handle.role,
        status: 'running',
        elapsedSec: Math.max(0, Math.floor((nowMs - handle.startedAt) / 1000)),
        toolCallCount: toolCallCountOf(handle),
        lastToolLabel: lastToolLabelOf(handle.client),
      })
    }
    return out
  }

  const collectSettledRuns = (parentSessionId, maxBytes = AGY_RUN_DEFAULTS.resultMaxBytes) => {
    pruneSettledHandles()
    const uncollected = []
    for (const handle of handles.values()) {
      if (handle.parentSessionId !== parentSessionId) continue
      if (isSettled(handle) && handle.collected !== true) uncollected.push(handle)
    }
    if (uncollected.length === 0) return { results: [], remaining: 0 }
    uncollected.sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))
    const results = []
    for (const handle of uncollected) {
      const compacted = compactForHandle(handle)
      if (results.length > 0 && byteLength([...results, compacted]) > maxBytes) break
      results.push(compacted)
      handle.collected = true
      waitDedup.delete(handle.runId)
    }
    return { results, remaining: uncollected.length - results.length }
  }

  const getContinueMeta = (parentSessionId, runId) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) return null
    pruneSettledHandles()
    const source = handles.get(runId.trim())
    if (!source || source.parentSessionId !== parentSessionId) return null
    const writeSet = Array.isArray(source.writeSet) && source.writeSet.length > 0 ? source.writeSet : null
    return { role: source.role ?? null, writeSet, cwd: source.cwd ?? null, specContext: source.specContext ?? null }
  }

  const getContinueWriteSet = (parentSessionId, runId) => {
    const meta = getContinueMeta(parentSessionId, runId)
    if (!meta || meta.role !== 'dev' || meta.writeSet === null) return null
    return { writeSet: meta.writeSet, cwd: meta.cwd }
  }

  const waitAny = async ({ parentSessionId, timeoutMs = 30_000, signal = null } = {}) => {
    // Match DSH native wait_agent upper bound (3,600,000 ms) so mixed waits never
    // time out prematurely on the agy side.
    const clampedMs = Math.min(
      3_600_000,
      Math.max(50, Math.round(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : 30_000)),
    )
    const immediate = collectSettledRuns(parentSessionId)
    if (immediate.results.length > 0) {
      return {
        timedOut: false,
        results: immediate.results,
        remaining: immediate.remaining,
        running: activeSummaries(parentSessionId),
      }
    }
    const active = []
    for (const handle of handles.values()) {
      if (handle.parentSessionId !== parentSessionId) continue
      // Not-yet-finalized handles (including a terminal status still awaiting
      // `onBeforeSettle`/store) are in flight: wait for their `settled`.
      if (!isSettled(handle)) active.push(handle)
    }
    if (active.length === 0) {
      return { timedOut: false, results: [], remaining: 0, running: [] }
    }
    if (signal?.aborted) {
      return { aborted: true, timedOut: false, results: [], remaining: 0, running: activeSummaries(parentSessionId) }
    }
    const waitStartMs = now()
    const timer = cancellableSleep(clampedMs, { ref: true })
    let onAbort = null
    const racers = [Promise.race(active.map(h => h.settled)), timer.promise]
    if (signal && typeof signal.addEventListener === 'function') {
      racers.push(new Promise(resolve => {
        onAbort = () => resolve()
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }
    try {
      await Promise.race(racers)
    } finally {
      timer.cancel()
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }
    if (signal?.aborted) {
      return { aborted: true, timedOut: false, results: [], remaining: 0, running: activeSummaries(parentSessionId) }
    }
    // Short coalesce window: when one shard settles while sibling agy shards are
    // still finishing in the same wave, pause briefly to batch near-simultaneous
    // completions into one `wait_agent` turn.
    if (Number.isFinite(waitCoalesceMs) && waitCoalesceMs > 0) {
      const stillActive = active.filter(h => !isSettled(h))
      const settledAny = stillActive.length < active.length
      const remainingWaitMs = Math.max(0, clampedMs - Math.max(0, now() - waitStartMs))
      const windowMs = Math.min(waitCoalesceMs, remainingWaitMs)
      if (settledAny && stillActive.length > 0 && windowMs >= 50) {
        const coalesceTimer = cancellableSleep(windowMs, { ref: true })
        let onCoalesceAbort = null
        const coalesceRacers = [Promise.all(stillActive.map(h => h.settled)), coalesceTimer.promise]
        if (signal && typeof signal.addEventListener === 'function') {
          coalesceRacers.push(new Promise(resolve => {
            onCoalesceAbort = () => resolve()
            signal.addEventListener('abort', onCoalesceAbort, { once: true })
          }))
        }
        try {
          await Promise.race(coalesceRacers)
        } finally {
          coalesceTimer.cancel()
          if (onCoalesceAbort && signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onCoalesceAbort)
          }
        }
        if (signal?.aborted) {
          return { aborted: true, timedOut: false, results: [], remaining: 0, running: activeSummaries(parentSessionId) }
        }
      }
    }
    const after = collectSettledRuns(parentSessionId)
    if (after.results.length > 0) {
      return {
        timedOut: false,
        results: after.results,
        remaining: after.remaining,
        running: activeSummaries(parentSessionId),
      }
    }
    return { timedOut: true, results: [], remaining: 0, running: activeSummaries(parentSessionId) }
  }

  const disposeAll = () => {
    for (const handle of handles.values()) {
      if (handle.stallTimer !== null && handle.stallTimer !== undefined) {
        clearInterval(handle.stallTimer)
        handle.stallTimer = null
      }
      if (handle.forceKillTimer !== null) {
        clearTimeout(handle.forceKillTimer)
        handle.forceKillTimer = null
      }
      if (isSettled(handle)) {
        disposeClient(handle.client)
        continue
      }
      if (handle.settling) {
        // A terminal settlement is already in flight (async onBeforeSettle /
        // store write): finalize synchronously so unload never leaves a
        // dangling `handle.settled` promise.
        try { handle.client?.forceKill() } catch { /* best-effort */ }
        disposeClient(handle.client)
        handle.publishSettle?.()
        continue
      }
      handle.overrideStatus = 'failed'
      try { handle.client.cancel() } catch { /* best-effort */ }
      try { handle.client.forceKill() } catch { /* best-effort */ }
      settle(handle, 'failed', '插件卸载，运行已终止', { skipAsyncHooks: true })
    }
  }

  return {
    dispatchAgy,
    handleAgyWait,
    handleAgyCancel,
    handleAgyContinue,
    validateAgyContinueArgs,
    getContinueMeta,
    getContinueWriteSet,
    resolveTarget,
    listAgentRows,
    hasPendingOrActive,
    activeSummaries,
    collectSettledRuns,
    waitAny,
    listActiveHandles,
    listRuns,
    cancelRun,
    disposeAll,
    abortAll: disposeAll,
  }
}
