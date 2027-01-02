/**
 * Unified subagent control-plane middleware (`plugin/lib/unified-control.js`).
 *
 * Bridges DSH's 4 native subagent control tools (`wait_agent`, `send_message`,
 * `interrupt_agent`, `list_agents`) across both DSH native subagents and
 * Host-managed `agy` ACP runs via `ctx.on('tools/execute', ...)`:
 *  - `interrupt_agent({ agent })` -> routes `agy` targets to `handleAgyCancel`
 *  - `send_message({ agent, message })` -> routes `agy` targets to `handleAgyContinue`
 *  - `list_agents({})` -> merges `agy` handles into DSH's `list_agents` output
 *  - `wait_agent({ timeout_ms })` -> inbox-style unified wait across `agy` and DSH
 *
 * Returning a `ToolResult` here short-circuits the native tool's `execute()`
 * while still passing through `guard.js`'s `tools/post-execute` redaction.
 *
 * DSH validates every returned `value` against the native tool's declared
 * output schema, which is strict (`additionalProperties: false`):
 * `wait_agent` -> `{ timedOut }`, `send_message` -> `{ messageId }`,
 * `interrupt_agent` -> `{ accepted }`, `list_agents` ->
 * `{ running, limit, agents: [{ name, status, description? }] }` with `status`
 * pinned to `running|inactive|corrupt|unsupported|unavailable`. A `value` that
 * carries extra fields fails with `INVALID_TOOL_OUTPUT` and the whole result is
 * lost to the model, so the rich agy payloads (settled results, receipts,
 * cancel details, per-run agy state) travel in the model-facing `content`
 * instead, installed by `createUnifiedControlContentMiddleware`.
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeToolError } from './delegation-boundary.js'
import { maxRecoveriesForFailureKind } from './dsh-subagent-provider.js'
import { loadRulePack, redactText, sanitizeJson } from '../guard/rules.js'
import { isRecord } from './shared.js'

const CONTROL_TOOLS = new Set(['wait_agent', 'send_message', 'interrupt_agent', 'list_agents'])
const MIN_WAIT_TIMEOUT_MS = 10_000
const MAX_WAIT_TIMEOUT_MS = 3_600_000
export const DEFAULT_AGY_WAIT_TIMEOUT_MS = 180_000
export const DSH_WAIT_SPILL_THRESHOLD_BYTES = 4096
const DSH_WAIT_SPILL_HEAD_BYTES = 1536
const DSH_WAIT_SPILL_TAIL_BYTES = 800
const DSH_OVERFLOW_RETENTION_MS = 24 * 60 * 60_000
const LIST_AGENT_RUNNING = 'running'
const LIST_AGENT_INACTIVE = 'inactive'
// `errorCode` echoed into a `list_agents` row description is whitelisted exactly
// like the recovery notice label.
const SAFE_RECOVERY_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/u

/**
 * Default recovery backoff: resolves after `ms`, or rejects with an AbortError
 * as soon as `signal` aborts. Either way the caller's `finally` releases the
 * pending shard reservation and the recovery budget stays untouched.
 */
function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error('easydev recovery backoff aborted'), { name: 'AbortError' })
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** Rich agy payloads waiting for the `tools/post-execute` content phase, keyed by call execution. */
const richPayloads = new WeakMap()
/** Missed-parallel-dispatch notices captured at `wait_agent` entry, keyed by call execution. */
const parallelNotices = new WeakMap()
const PARALLEL_NOTICE_MAX_IDS = 5

function buildMissedParallelNotice(count, readyIds) {
  const ids = Array.isArray(readyIds) ? readyIds : []
  const shown = ids.slice(0, PARALLEL_NOTICE_MAX_IDS).join(', ')
  const idsText = count > PARALLEL_NOTICE_MAX_IDS ? `${shown} 等 ${count} 项` : shown
  return `[easydev parallel] 仍有 ${count} 个写集互斥的就绪任务（${idsText}）可与在途分片并行；非合法串行 S1–S4 时下轮请同轮并发派齐再 wait_agent`
}

function parentSessionIdOf(exec) {
  const id = exec?.agent?.session?.id ?? exec?.agent?.id ?? null
  return typeof id === 'string' && id.trim().length > 0 ? id : null
}

/**
 * Build one agy control-tool result: `value` is the host-schema payload the
 * model never needs verbatim; the full agy payload rides in the model-facing
 * content installed by `createUnifiedControlContentMiddleware` (a `content`
 * returned here would be re-rendered from `value` by the host and dropped).
 */
function agyControlResult(exec, value, payload) {
  if (exec !== null && typeof exec === 'object') richPayloads.set(exec, payload)
  return { isError: false, value }
}

function buildAgyWaitResult(exec, { aborted, timedOut, results, remaining, running, runningDsh }) {
  const payload = {
    ...(aborted === true ? { aborted: true } : {}),
    timedOut: timedOut === true,
    ...(Array.isArray(results) && results.length > 0 ? { agyResults: results } : {}),
    ...(Array.isArray(running) && running.length > 0 ? { runningAgy: running } : {}),
    ...(Array.isArray(runningDsh) && runningDsh.length > 0 ? { runningDsh } : {}),
    ...(typeof remaining === 'number' && remaining > 0 ? { pendingAgyResults: remaining } : {}),
  }
  return agyControlResult(exec, { timedOut: payload.timedOut }, payload)
}

const DECISION_NOTICE_MAX_RUNS = 3
const DECISION_NOTICE_MAX_QUESTIONS_PER_RUN = 2
const DECISION_NOTICE_QUESTION_MAX_CHARS = 80
const DECISION_NOTICE_MAX_CHARS = 1200
const DECISION_NOTICE_ACTIONS = '处置：①可逆且等于该项 default、不动契约/可见行为/成本量级 → 自行裁决并 send_message 续聊原 run；②其余与进度同轮上呈用户（≤3 条、带 [推荐] 与未答默认）；③裁决留痕后再做 nextRequiredStep 或标 done。'

const collapseNoticeWhitespace = text => text.replace(/\s+/gu, ' ').trim()

const clipDecisionQuestion = question => {
  const collapsed = collapseNoticeWhitespace(question)
  return collapsed.length > DECISION_NOTICE_QUESTION_MAX_CHARS
    ? `${collapsed.slice(0, DECISION_NOTICE_QUESTION_MAX_CHARS)}…`
    : collapsed
}

const joinDecisionEntries = (entries, maxEntries) => {
  const shown = entries.slice(0, maxEntries)
  return entries.length > maxEntries
    ? [...shown, `等 ${entries.length} 条`].join('；')
    : shown.join('；')
}

/**
 * Model-facing `[easydev_decision]` notice for a `wait_agent` batch carrying
 * `blockedQuestions`: lists at most 3 runs × 2 questions per run (excess folds
 * into `等 n 条`, n = the full list length), clips each question to 80 chars
 * + `…`, and appends the fixed disposition tail. Returns `null` when no run in
 * the payload carries questions.
 */
function buildDecisionNotice(payload) {
  const runs = (Array.isArray(payload.agyResults) ? payload.agyResults : [])
    .filter(run => Array.isArray(run?.blockedQuestions) && run.blockedQuestions.length > 0)
  if (runs.length === 0) return null
  const totalQuestions = runs.reduce((sum, run) => sum + run.blockedQuestions.length, 0)
  const runEntries = runs.map(run => {
    const questions = run.blockedQuestions.map(entry => clipDecisionQuestion(entry.question))
    const role = collapseNoticeWhitespace(run.role)
    return `${run.runId}/${role}：${joinDecisionEntries(questions, DECISION_NOTICE_MAX_QUESTIONS_PER_RUN)}`
  })
  const notice = `[easydev_decision] 本批 ${runs.length} 个 run 存在待决策问题（共 ${totalQuestions} 条），未裁决前不得进入下一步或交付：${joinDecisionEntries(runEntries, DECISION_NOTICE_MAX_RUNS)}。${DECISION_NOTICE_ACTIONS}`
  return notice.length > DECISION_NOTICE_MAX_CHARS
    ? `${notice.slice(0, DECISION_NOTICE_MAX_CHARS - 1)}…`
    : notice
}

function defaultDshOverflowDir() {
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : ''
  return join(tmpdir(), `easydev-dsh-overflow${uid}`)
}

function sliceUtf8Head(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let used = 0
  let end = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes) break
    used += size
    end += ch.length
  }
  return text.slice(0, end)
}

function sliceUtf8Tail(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const chars = Array.from(text)
  let used = 0
  let startIdx = chars.length
  for (let i = chars.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(chars[i], 'utf8')
    if (used + size > maxBytes) break
    used += size
    startIdx = i
  }
  return chars.slice(startIdx).join('')
}

function spillDshTextBlock(text, { overflowDir, redact, nowMs = Date.now() }) {
  const rawBytes = Buffer.byteLength(text, 'utf8')
  const redacted = redact(text)
  let overflowPath = null
  try {
    mkdirSync(overflowDir, { recursive: true, mode: 0o700 })
    const filePath = join(overflowDir, `dsh-${nowMs}-${randomUUID().slice(0, 8)}.txt`)
    writeFileSync(filePath, redacted, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    overflowPath = filePath
    const cutoff = nowMs - DSH_OVERFLOW_RETENTION_MS
    for (const name of readdirSync(overflowDir)) {
      const full = join(overflowDir, name)
      try {
        const st = statSync(full)
        if (st.isFile() && st.mtimeMs < cutoff) rmSync(full, { force: true })
      } catch { /* best-effort */ }
    }
  } catch { /* best-effort fallback: still trim head+tail */ }
  const head = sliceUtf8Head(redacted, DSH_WAIT_SPILL_HEAD_BYTES).trimEnd()
  const tail = sliceUtf8Tail(redacted, DSH_WAIT_SPILL_TAIL_BYTES).trimStart()
  const marker = overflowPath
    ? `\n…\n[easydev_spill] 子代理返回正文超限（${rawBytes} bytes > ${DSH_WAIT_SPILL_THRESHOLD_BYTES} bytes），已脱敏落盘至 ${overflowPath}；以下仅保留首尾摘要，仅在确需细节时用 read 分段查阅。\n…\n`
    : `\n…\n[easydev_spill] 子代理返回正文超限（${rawBytes} bytes），落盘失败，已截断为首尾摘要。\n…\n`
  return `${head}${marker}${tail}`
}

/**
 * `tools/post-execute` middleware installing the agy payload recorded by the
 * execute middleware as this call's model-facing content. Runs for the four
 * control tools only (any other call has no recorded payload) and leaves the
 * already validated `value` untouched.
 */
export function createUnifiedControlContentMiddleware({
  delegation = null,
  dshSpillThresholdBytes = DSH_WAIT_SPILL_THRESHOLD_BYTES,
  dshOverflowDir = defaultDshOverflowDir(),
  now = () => Date.now(),
} = {}) {
  let cachedPack = null
  const getPack = () => {
    if (!cachedPack) cachedPack = loadRulePack()
    return cachedPack
  }
  const redactControlPayload = payload => sanitizeJson(payload, getPack().local).value
  const redactControlText = text => {
    try {
      return redactText(text, getPack().local)
    } catch {
      cachedPack = null
      return '[REDACTED:rules-unavailable]'
    }
  }
  const maybeTodoReminder = async (exec, result) => {
    if (exec?.name !== 'wait_agent') return null
    if (result?.isError === true || result?.value?.timedOut === true) return null
    if (typeof delegation?.getTodoSyncReminder !== 'function') return null
    const parentSessionId = parentSessionIdOf(exec)
    if (!parentSessionId) return null
    // Auto-complete whitelisted-role settled items before building the reminder so
    // finished items never linger in `[easydev_todo]`; failures are best-effort
    // and must not affect the reminder or the `wait_agent` result.
    try { await delegation.autoCompleteSettledTodos?.(parentSessionId) } catch { /* best-effort */ }
    try {
      const reminder = await delegation.getTodoSyncReminder(parentSessionId)
      return typeof reminder === 'string' && reminder.trim() !== '' ? reminder : null
    } catch {
      return null
    }
  }
  // `wait_agent` is the delivery point for `[easydev_recovery]` notices queued
  // by a DSH empty-reply settlement. Gated exactly like the todo reminder
  // (`timedOut: true` still drains an already-settled notice, and the notice
  // never touches `value`).
  const pendingRecoverySession = (exec, result) => {
    if (exec?.name !== 'wait_agent') return null
    if (result?.isError === true) return null
    if (typeof delegation?.hasPendingDshEmptyReplyNotices !== 'function') return null
    const parentSessionId = parentSessionIdOf(exec)
    if (!parentSessionId) return null
    return delegation.hasPendingDshEmptyReplyNotices(parentSessionId) ? parentSessionId : null
  }
  const drainRecoveryNotice = async parentSessionId => {
    try {
      const text = await delegation.drainDshEmptyReplyNoticeText(parentSessionId)
      return typeof text === 'string' && text.trim() !== '' ? text : null
    } catch {
      return null
    }
  }
  // `[easydev_writeset]` notices queued by a DSH dev settlement whose bash/execute
  // side effects escaped the shard writeSet: delivered on the next `wait_agent`
  // with the same bounded drain / fail-closed redaction pipeline as the recovery
  // notices, and never touching the host-validated `value`.
  const pendingWriteSetSession = (exec, result) => {
    if (exec?.name !== 'wait_agent') return null
    if (result?.isError === true) return null
    if (typeof delegation?.hasPendingWriteSetNotices !== 'function') return null
    const parentSessionId = parentSessionIdOf(exec)
    if (!parentSessionId) return null
    return delegation.hasPendingWriteSetNotices(parentSessionId) ? parentSessionId : null
  }
  const drainWriteSetNotice = async parentSessionId => {
    try {
      const text = await delegation.drainWriteSetNoticeText(parentSessionId)
      return typeof text === 'string' && text.trim() !== '' ? text : null
    } catch {
      return null
    }
  }
  const pendingDesignOutputSession = (exec, result) => {
    if (exec?.name !== 'wait_agent') return null
    if (result?.isError === true) return null
    if (typeof delegation?.hasPendingDesignOutputNotices !== 'function') return null
    const parentSessionId = parentSessionIdOf(exec)
    if (!parentSessionId) return null
    return delegation.hasPendingDesignOutputNotices(parentSessionId) ? parentSessionId : null
  }
  const drainDesignOutputNotice = async parentSessionId => {
    try {
      const text = await delegation.drainDesignOutputNoticeText(parentSessionId)
      return typeof text === 'string' && text.trim() !== '' ? text : null
    } catch {
      return null
    }
  }
  const buildDshProgressNotice = (exec, result) => {
    if (exec?.name !== 'wait_agent') return null
    if (result?.isError === true || result?.value?.timedOut !== true) return null
    if (typeof delegation?.activeDshSummaries !== 'function') return null
    const parentSessionId = parentSessionIdOf(exec)
    if (!parentSessionId) return null
    try {
      const rows = delegation.activeDshSummaries(parentSessionId)
      if (!Array.isArray(rows) || rows.length === 0) return null
      const parts = rows.map(r => {
        const label = r.name || r.childId || 'unknown'
        const secs = Number.isFinite(r.elapsedSec) ? Math.max(0, Math.round(r.elapsedSec)) : 0
        const tools = Number.isInteger(r.toolCallCount) ? r.toolCallCount : 0
        return `${label}(${r.role || 'unknown'}, elapsed=${secs}s, tools=${tools})`
      })
      return `[easydev_progress] 仍有 ${rows.length} 个 DSH 子代理运行中：${parts.join('；')}`
    } catch {
      return null
    }
  }
  return async (exec, result, next) => {
    const decision = await next()
    const payload = exec !== null && typeof exec === 'object' ? richPayloads.get(exec) : undefined
    if (payload !== undefined) richPayloads.delete(exec)
    const parallelNoticeRaw = exec !== null && typeof exec === 'object' ? parallelNotices.get(exec) : undefined
    if (parallelNoticeRaw !== undefined) parallelNotices.delete(exec)
    if (decision?.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision

    const parallelNotice = exec?.name === 'wait_agent' && result?.isError !== true && typeof parallelNoticeRaw === 'string' && parallelNoticeRaw !== ''
      ? parallelNoticeRaw
      : null
    const recoverySessionId = pendingRecoverySession(exec, result)
    const writeSetSessionId = pendingWriteSetSession(exec, result)
    const designOutputSessionId = pendingDesignOutputSession(exec, result)

    if (payload === undefined) {
      const baseContent = Array.isArray(decision.content)
        ? decision.content
        : (Array.isArray(result?.content) ? result.content : null)
      // Wait briefly for any in-flight DSH settlement persistence (`store.updateSubagentStatus`
      // + G3/G4/notice queueing) before draining notices or reading the todo snapshot so
      // a settled child never flickers to `shard_failed` or delays its notices by one turn.
      if (exec?.name === 'wait_agent' && result?.isError !== true && result?.value?.timedOut !== true && typeof delegation?.waitSettlingDsh === 'function') {
        const parentSessionId = parentSessionIdOf(exec)
        if (parentSessionId) {
          try {
            await Promise.resolve()
            await delegation.waitSettlingDsh(parentSessionId, { timeoutMs: 2500 })
          } catch { /* best-effort */ }
        }
      }
      // Re-check pending notices after the settlement barrier so notices queued
      // during settlement land in this same `wait_agent` turn.
      const settledRecoverySessionId = recoverySessionId ?? pendingRecoverySession(exec, result)
      const settledWriteSetSessionId = writeSetSessionId ?? pendingWriteSetSession(exec, result)
      const settledDesignOutputSessionId = designOutputSessionId ?? pendingDesignOutputSession(exec, result)
      // Never drain the queue without a content carrier to deliver it in, and
      // drain before the todo reminder's storage snapshot read so a notice
      // queued meanwhile lands in the next batch instead of this one.
      const recoveryNotice = settledRecoverySessionId === null || !baseContent
        ? null
        : await drainRecoveryNotice(settledRecoverySessionId)
      const writeSetNotice = settledWriteSetSessionId === null || !baseContent
        ? null
        : await drainWriteSetNotice(settledWriteSetSessionId)
      const designOutputNotice = settledDesignOutputSessionId === null || !baseContent
        ? null
        : await drainDesignOutputNotice(settledDesignOutputSessionId)
      const progressNotice = buildDshProgressNotice(exec, result)
      const todoReminder = await maybeTodoReminder(exec, result)
      if (!baseContent) return decision
      let spilledAny = false
      const compactedBase = exec?.name === 'wait_agent' && result?.isError !== true && result?.value?.timedOut !== true && dshSpillThresholdBytes > 0
        ? baseContent.map(block => {
            if (block?.type !== 'text' || typeof block.text !== 'string') return block
            if (Buffer.byteLength(block.text, 'utf8') <= dshSpillThresholdBytes) return block
            spilledAny = true
            return {
              ...block,
              text: spillDshTextBlock(block.text, {
                overflowDir: dshOverflowDir,
                redact: redactControlText,
                nowMs: now(),
              }),
            }
          })
        : baseContent
      const additions = [recoveryNotice, writeSetNotice, designOutputNotice, progressNotice, parallelNotice, todoReminder].filter(text => typeof text === 'string' && text !== '')
      if (!spilledAny && additions.length === 0) return decision
      const content = [...compactedBase, ...additions.map(text => ({ type: 'text', text }))]
      return decision.additionalContexts === undefined
        ? { kind: 'accept', content }
        : { kind: 'accept', content, additionalContexts: decision.additionalContexts }
    }

    const decisionNotice = exec?.name === 'wait_agent' && result?.isError !== true
      ? buildDecisionNotice(payload)
      : null
    const recoveryNotice = recoverySessionId === null ? null : await drainRecoveryNotice(recoverySessionId)
    const writeSetNotice = writeSetSessionId === null ? null : await drainWriteSetNotice(writeSetSessionId)
    const designOutputNotice = designOutputSessionId === null ? null : await drainDesignOutputNotice(designOutputSessionId)
    const todoReminder = await maybeTodoReminder(exec, result)
    const additions = {
      ...(decisionNotice ? { decisionNotice } : {}),
      ...(recoveryNotice ? { dshRecoveryNotice: recoveryNotice } : {}),
      ...(writeSetNotice ? { dshWriteSetNotice: writeSetNotice } : {}),
      ...(designOutputNotice ? { dshDesignOutputNotice: designOutputNotice } : {}),
      ...(parallelNotice ? { parallelNotice } : {}),
      ...(todoReminder ? { todoReminder } : {}),
    }
    const enrichedPayload = Object.keys(additions).length > 0 ? { ...payload, ...additions } : payload
    let text
    try {
      text = JSON.stringify(redactControlPayload(enrichedPayload))
    } catch (error) {
      cachedPack = null
      text = JSON.stringify({
        error: 'REDACTION_UNAVAILABLE',
        message: `本地脱敏规则加载失败，已按 fail-closed 拦截控制面结果：${error instanceof Error ? error.message : String(error)}`,
      })
    }
    const content = [{ type: 'text', text }]
    return decision.additionalContexts === undefined
      ? { kind: 'accept', content }
      : { kind: 'accept', content, additionalContexts: decision.additionalContexts }
  }
}

export function createUnifiedControlMiddleware({ delegation, sleep }) {
  const doSleep = typeof sleep === 'function' ? sleep : defaultSleep
  /**
   * Annotate non-running DSH rows whose latest persisted record is a settled
   * recoverable (`empty_reply` / `provider_transient` / `host_error`) failure. Only the
   * model-facing `description` grows: `value` keeps the host's strict
   * `{ running, limit, agents: [{ name, status, description? }] }` shape and its
   * `status` enum. Storage failures already degrade to "no rows" inside the
   * provider, leaving the native `list_agents` result untouched.
   */
  const annotateDshEmptyReplyRows = async (dshResult, parentSessionId) => {
    if (typeof delegation.listDshEmptyReplyRows !== 'function') return dshResult
    const rows = await delegation.listDshEmptyReplyRows(parentSessionId)
    if (!Array.isArray(rows) || rows.length === 0) return dshResult
    const baseValue = isRecord(dshResult.value) ? dshResult.value : {}
    const baseAgents = Array.isArray(baseValue.agents) ? baseValue.agents : []
    const byName = new Map()
    for (const row of rows) {
      if (typeof row?.name === 'string' && row.name !== '') byName.set(row.name, row)
    }
    let annotated = false
    const agents = baseAgents.map(row => {
      if (!isRecord(row) || row.status === LIST_AGENT_RUNNING) return row
      const meta = byName.get(row.name)
      if (!meta) return row
      annotated = true
      const cap = typeof meta.recoveryCap === 'number' ? meta.recoveryCap : maxRecoveriesForFailureKind(meta.failureKind)
      const recovery = `recovery=${meta.recoveryAttempts}/${cap}${meta.exhausted ? ', exhausted' : ''}`
      const suffix = meta.failureKind === 'host_error'
        ? `hostError=HOST_ERROR, ${recovery}`
        : (meta.failureKind === 'provider_transient'
          ? `providerError=${typeof meta.errorCode === 'string' && SAFE_RECOVERY_CODE_RE.test(meta.errorCode) ? meta.errorCode : 'HTTP_5XX'}, ${recovery}`
          : `emptyReply=${meta.errorCode || 'EMPTY_REPLY'}, ${recovery}`)
      const description = typeof row.description === 'string' && row.description !== ''
        ? `${row.description}, ${suffix}`
        : suffix
      return { ...row, description }
    })
    return annotated ? { ...dshResult, value: { ...baseValue, agents } } : dshResult
  }

  return async (exec, next) => {
    const toolName = exec?.name
    if (!CONTROL_TOOLS.has(toolName)) return next()

    const parentSessionId = parentSessionIdOf(exec)
    if (!parentSessionId) return next()
    const args = isRecord(exec?.arguments) ? exec.arguments : {}

    if (toolName === 'interrupt_agent') {
      const target = delegation.resolveAgyTarget(parentSessionId, args.agent)
      if (!target.matched) return next()
      const res = await delegation.handleAgyCancel(exec.agent, { runId: target.runId })
      if (res?.isError) return res
      return agyControlResult(exec, { accepted: true }, { accepted: true, ...(res?.value ?? {}) })
    }

    if (toolName === 'send_message') {
      const target = delegation.resolveAgyTarget(parentSessionId, args.agent)
      if (!target.matched) {
        if (typeof delegation.reserveDshSendMessage !== 'function') return next()
        const { slotError, releasePending, recoveryTarget } = await delegation.reserveDshSendMessage(exec.agent, args.agent)
        if (slotError) return slotError
        try {
          // A `provider_transient` recovery waits a short bounded backoff (5s-30s,
          // default 15s; `Retry-After: 120` is clamped to 30s) before the follow-up
          // turn. The sleep sits inside this `try` so an aborted sleep still
          // releases the reservation and never consumes the recovery budget.
          if (recoveryTarget?.failureKind === 'provider_transient') {
            const delayMs = Math.min(Math.max(recoveryTarget.retryAfterMs ?? 15000, 5000), 30000)
            await doSleep(delayMs, exec?.signal)
          }
          const res = await next()
          // Only a host-accepted follow-up consumes the recovery budget: a
          // refused slot/writeSet, a thrown call or `isError` never counts.
          if (recoveryTarget && !res?.isError) await delegation.recordDshEmptyReplyRecovery(recoveryTarget)
          return res
        } finally {
          releasePending?.()
        }
      }
      const res = await delegation.handleAgyContinue(exec.agent, {
        runId: target.runId,
        prompt: args.message,
      })
      if (res?.isError) return res
      const messageId = String(res?.value?.runId ?? target.runId)
      return agyControlResult(exec, { messageId }, { messageId, ...(res?.value ?? {}) })
    }

    if (toolName === 'list_agents') {
      const dshResult = await next()
      if (!dshResult || dshResult.isError) return dshResult
      const annotated = await annotateDshEmptyReplyRows(dshResult, parentSessionId)
      const agyRows = delegation.listAgyAgentRows(parentSessionId)
      if (agyRows.length === 0) return annotated
      const baseValue = isRecord(annotated.value) ? annotated.value : {}
      const baseAgents = Array.isArray(baseValue.agents) ? baseValue.agents : []
      const activeAgyCount = agyRows.filter(row => row.status === LIST_AGENT_RUNNING).length
      const mergedRunning = (typeof baseValue.running === 'number' ? baseValue.running : 0) + activeAgyCount
      const mergedAgents = [
        ...baseAgents,
        // DSH pins `status` to its own enum, so terminal agy states (completed /
        // failed / canceled / timed_out) collapse to `inactive`; the real agy
        // state stays visible to the model as `agyStatus=<status>`.
        ...agyRows.map(row => ({
          name: row.name,
          status: row.status === LIST_AGENT_RUNNING ? LIST_AGENT_RUNNING : LIST_AGENT_INACTIVE,
          description: `${row.description}, agyStatus=${row.status}`,
        })),
      ]
      return { ...annotated, value: { ...baseValue, running: mergedRunning, agents: mergedAgents } }
    }

    // toolName === 'wait_agent'
    const rawTimeout = args.timeout_ms
    let timeoutMs = DEFAULT_AGY_WAIT_TIMEOUT_MS
    if (rawTimeout !== undefined && rawTimeout !== null) {
      if (!Number.isSafeInteger(rawTimeout) || rawTimeout < MIN_WAIT_TIMEOUT_MS || rawTimeout > MAX_WAIT_TIMEOUT_MS) {
        return makeToolError(
          'timeout_ms must be an integer from 10000 through 3600000',
          'WAIT_INVALID_TIMEOUT',
        )
      }
      timeoutMs = rawTimeout
    }

    const waitStartedAt = Date.now()
    const rawCwd = exec?.agent?.session?.header?.cwd
    const cwd = typeof rawCwd === 'string' && rawCwd.trim() !== '' ? rawCwd.trim() : ''
    let missedParallelReadyCount = 0
    if (typeof delegation?.checkMissedParallelReady === 'function') {
      try {
        const missed = await delegation.checkMissedParallelReady(parentSessionId, cwd)
        const count = Number.isInteger(missed?.count) && missed.count > 0 ? missed.count : 0
        if (count > 0) {
          missedParallelReadyCount = count
          if (exec !== null && typeof exec === 'object') {
            parallelNotices.set(exec, buildMissedParallelNotice(count, missed.readyIds))
          }
        }
      } catch { /* best-effort telemetry */ }
    }
    const rolesOf = (...lists) => lists.flat().map(r => r?.role).filter(r => typeof r === 'string' && r !== '')
    const emitWaitCycle = ({ mode, timedOut, settledCount, activeCount, activeRoles = [] }) => {
      try {
        delegation.getAuditLog?.()?.recordWaitCycle?.({
          sessionId: parentSessionId,
          timeoutMs,
          waitedMs: Math.max(0, Date.now() - waitStartedAt),
          timedOut: timedOut === true,
          settledCount,
          activeCount,
          activeRoles,
          mode,
          ...(missedParallelReadyCount > 0 ? { missedParallelReadyCount } : {}),
        })
      } catch { /* best-effort telemetry */ }
    }
    const safeActiveDshSummaries = () => {
      if (typeof delegation.activeDshSummaries !== 'function') return []
      try {
        const rows = delegation.activeDshSummaries(parentSessionId)
        return Array.isArray(rows) ? rows : []
      } catch {
        return []
      }
    }
    const safeActiveAgySummaries = () => {
      if (typeof delegation.activeAgySummaries !== 'function') return []
      try {
        const rows = delegation.activeAgySummaries(parentSessionId)
        return Array.isArray(rows) ? rows : []
      } catch {
        return []
      }
    }
    const consumeDshSettlement = () => {
      if (typeof delegation.consumeDshSettlement !== 'function') return false
      try { return delegation.consumeDshSettlement(parentSessionId) === true } catch { return false }
    }
    const recordDshSettlementDelivery = () => {
      if (typeof delegation.recordDshSettlementDelivery !== 'function') return
      try { delegation.recordDshSettlementDelivery(parentSessionId) } catch { /* best-effort */ }
    }

    if (!delegation.hasAgyPendingOrActive(parentSessionId)) {
      const dshRes = await next()
      const timedOut = dshRes?.value?.timedOut === true
      if (dshRes?.isError !== true && !timedOut) {
        if (!consumeDshSettlement()) {
          recordDshSettlementDelivery()
        }
      }
      const runningDsh = safeActiveDshSummaries()
      emitWaitCycle({
        mode: 'dsh',
        timedOut,
        settledCount: dshRes?.isError === true || timedOut ? 0 : 1,
        activeCount: runningDsh.length,
        activeRoles: rolesOf(runningDsh),
      })
      return dshRes
    }

    // 1. Drain any already-settled uncollected agy runs immediately.
    const immediate = delegation.collectSettledAgyRuns(parentSessionId)
    if (immediate.results.length > 0) {
      const runningAgy = safeActiveAgySummaries()
      const runningDsh = safeActiveDshSummaries()
      emitWaitCycle({
        mode: 'immediate',
        timedOut: false,
        settledCount: immediate.results.length,
        activeCount: runningAgy.length + runningDsh.length,
        activeRoles: rolesOf(runningAgy, runningDsh),
      })
      return buildAgyWaitResult(exec, {
        timedOut: false,
        results: immediate.results,
        remaining: immediate.remaining,
        running: runningAgy,
      })
    }

    // 1b. Drain an already-persisted DSH settlement immediately before checking
    //     activeDsh or racing agy. Do NOT re-consume or record a delivery credit
    //     after this `next()` call.
    if (consumeDshSettlement()) {
      const dshRes = await next()
      const timedOut = dshRes?.value?.timedOut === true
      const runningAgy = safeActiveAgySummaries()
      const runningDsh = safeActiveDshSummaries()
      emitWaitCycle({
        mode: 'mixed',
        timedOut,
        settledCount: dshRes?.isError === true || timedOut ? 0 : 1,
        activeCount: runningAgy.length + runningDsh.length,
        activeRoles: rolesOf(runningAgy, runningDsh),
      })
      if (dshRes && !dshRes.isError && timedOut && (runningAgy.length > 0 || runningDsh.length > 0)) {
        return agyControlResult(
          exec,
          { timedOut: true },
          {
            timedOut: true,
            ...(runningAgy.length > 0 ? { runningAgy } : {}),
            ...(runningDsh.length > 0 ? { runningDsh } : {}),
          },
        )
      }
      return dshRes
    }

    let activeDsh = 0
    try {
      activeDsh = await delegation.countActiveDsh(parentSessionId)
    } catch {
      activeDsh = 0
    }

    // 2. Pure agy wait when no DSH subagent is active.
    if (activeDsh === 0) {
      const waited = await delegation.waitAnyAgy({
        parentSessionId,
        timeoutMs,
        signal: exec?.signal ?? null,
      })
      const runningAgy = Array.isArray(waited?.running) ? waited.running : safeActiveAgySummaries()
      emitWaitCycle({
        mode: 'agy',
        timedOut: waited?.timedOut === true,
        settledCount: Array.isArray(waited?.results) ? waited.results.length : 0,
        activeCount: runningAgy.length,
        activeRoles: rolesOf(runningAgy),
      })
      return buildAgyWaitResult(exec, waited)
    }

    // 3. Mixed wait: race active agy runs against the DSH settlement signal.
    const agyAbort = new AbortController()
    const dshAbort = new AbortController()
    const parentSignal = exec?.signal ?? null
    let onParentAbort = null
    if (parentSignal) {
      if (parentSignal.aborted) {
        agyAbort.abort()
        dshAbort.abort()
      } else if (typeof parentSignal.addEventListener === 'function') {
        onParentAbort = () => {
          agyAbort.abort()
          dshAbort.abort()
        }
        parentSignal.addEventListener('abort', onParentAbort, { once: true })
      }
    }

    try {
      if (typeof delegation.waitDshSettlementSignal !== 'function') {
        const waited = await delegation.waitAnyAgy({
          parentSessionId,
          timeoutMs,
          signal: agyAbort.signal,
        })
        const runningAgy = Array.isArray(waited?.running) ? waited.running : safeActiveAgySummaries()
        const runningDsh = safeActiveDshSummaries()
        emitWaitCycle({
          mode: 'mixed',
          timedOut: waited?.timedOut === true,
          settledCount: Array.isArray(waited?.results) ? waited.results.length : 0,
          activeCount: runningAgy.length + runningDsh.length,
          activeRoles: rolesOf(runningAgy, runningDsh),
        })
        return buildAgyWaitResult(exec, { ...waited, runningDsh })
      }

      const dshSignalPromise = Promise.resolve()
        .then(() => delegation.waitDshSettlementSignal({
          parentSessionId,
          timeoutMs,
          signal: dshAbort.signal,
        }))
        .catch(() => ({ settled: false, timedOut: false, aborted: true }))
      const agyPromise = Promise.resolve()
        .then(() => delegation.waitAnyAgy({
          parentSessionId,
          timeoutMs,
          signal: agyAbort.signal,
        }))
      agyPromise.catch(() => {})

      const raced = await Promise.race([
        dshSignalPromise.then(value => ({ winner: 'dsh', value })),
        agyPromise.then(value => ({ winner: 'agy', value })),
      ])

      if (raced.winner === 'agy') {
        dshAbort.abort()
        const runningAgy = Array.isArray(raced.value?.running) ? raced.value.running : safeActiveAgySummaries()
        const runningDsh = safeActiveDshSummaries()
        emitWaitCycle({
          mode: 'mixed',
          timedOut: raced.value?.timedOut === true,
          settledCount: Array.isArray(raced.value?.results) ? raced.value.results.length : 0,
          activeCount: runningAgy.length + runningDsh.length,
          activeRoles: rolesOf(runningAgy, runningDsh),
        })
        return buildAgyWaitResult(exec, { ...raced.value, runningDsh })
      }

      agyAbort.abort()
      if (raced.value?.settled === true) {
        const claimed = typeof delegation.consumeDshSettlement === 'function'
          ? consumeDshSettlement()
          : true
        if (claimed) {
          // Single-point claim succeeded: call `next()` once and do NOT record
          // a delivery credit.
          const dshResult = await next()
          const runningAgy = safeActiveAgySummaries()
          const runningDsh = safeActiveDshSummaries()
          if (dshResult && !dshResult.isError && dshResult.value?.timedOut === true) {
            emitWaitCycle({
              mode: 'mixed',
              timedOut: true,
              settledCount: 0,
              activeCount: runningAgy.length + runningDsh.length,
              activeRoles: rolesOf(runningAgy, runningDsh),
            })
            if (runningAgy.length > 0 || runningDsh.length > 0) {
              return agyControlResult(
                exec,
                { timedOut: true },
                {
                  timedOut: true,
                  ...(runningAgy.length > 0 ? { runningAgy } : {}),
                  ...(runningDsh.length > 0 ? { runningDsh } : {}),
                },
              )
            }
            return dshResult
          }
          emitWaitCycle({
            mode: 'mixed',
            timedOut: false,
            settledCount: dshResult?.isError === true ? 0 : 1,
            activeCount: runningAgy.length + runningDsh.length,
            activeRoles: rolesOf(runningAgy, runningDsh),
          })
          return dshResult
        }

        // Token already claimed by another waiter or cleared by dispose():
        // MUST NOT call `next()`.
        if (parentSignal?.aborted === true) {
          const runningAgy = safeActiveAgySummaries()
          const runningDsh = safeActiveDshSummaries()
          emitWaitCycle({
            mode: 'mixed',
            timedOut: false,
            settledCount: 0,
            activeCount: runningAgy.length + runningDsh.length,
            activeRoles: rolesOf(runningAgy, runningDsh),
          })
          return buildAgyWaitResult(exec, {
            aborted: true,
            timedOut: false,
            running: runningAgy,
            runningDsh,
          })
        }
        const immediate = delegation.collectSettledAgyRuns(parentSessionId)
        const runningAgy = safeActiveAgySummaries()
        const runningDsh = safeActiveDshSummaries()
        if (immediate.results.length > 0) {
          emitWaitCycle({
            mode: 'mixed',
            timedOut: false,
            settledCount: immediate.results.length,
            activeCount: runningAgy.length + runningDsh.length,
            activeRoles: rolesOf(runningAgy, runningDsh),
          })
          return buildAgyWaitResult(exec, {
            timedOut: false,
            results: immediate.results,
            remaining: immediate.remaining,
            running: runningAgy,
            runningDsh,
          })
        }
        emitWaitCycle({
          mode: 'mixed',
          timedOut: true,
          settledCount: 0,
          activeCount: runningAgy.length + runningDsh.length,
          activeRoles: rolesOf(runningAgy, runningDsh),
        })
        return buildAgyWaitResult(exec, {
          aborted: false,
          timedOut: true,
          running: runningAgy,
          runningDsh,
        })
      }

      const aborted = raced.value?.aborted === true || parentSignal?.aborted === true
      const timedOut = !aborted
      const runningAgy = safeActiveAgySummaries()
      const runningDsh = safeActiveDshSummaries()
      emitWaitCycle({
        mode: 'mixed',
        timedOut,
        settledCount: 0,
        activeCount: runningAgy.length + runningDsh.length,
        activeRoles: rolesOf(runningAgy, runningDsh),
      })
      return buildAgyWaitResult(exec, {
        aborted,
        timedOut,
        running: runningAgy,
        runningDsh,
      })
    } finally {
      if (onParentAbort && parentSignal && typeof parentSignal.removeEventListener === 'function') {
        parentSignal.removeEventListener('abort', onParentAbort)
      }
      agyAbort.abort()
      dshAbort.abort()
    }
  }
}
