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
import { makeToolError } from './delegation-boundary.js'
import { loadRulePack, sanitizeJson } from '../guard/rules.js'
import { isRecord } from './shared.js'

const CONTROL_TOOLS = new Set(['wait_agent', 'send_message', 'interrupt_agent', 'list_agents'])
const MIN_WAIT_TIMEOUT_MS = 10_000
const MAX_WAIT_TIMEOUT_MS = 3_600_000
export const DEFAULT_AGY_WAIT_TIMEOUT_MS = 180_000
const LIST_AGENT_RUNNING = 'running'
const LIST_AGENT_INACTIVE = 'inactive'

/** Rich agy payloads waiting for the `tools/post-execute` content phase, keyed by call execution. */
const richPayloads = new WeakMap()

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

function buildAgyWaitResult(exec, { aborted, timedOut, results, remaining, running }) {
  const payload = {
    ...(aborted === true ? { aborted: true } : {}),
    timedOut: timedOut === true,
    ...(Array.isArray(results) && results.length > 0 ? { agyResults: results } : {}),
    ...(Array.isArray(running) && running.length > 0 ? { runningAgy: running } : {}),
    ...(typeof remaining === 'number' && remaining > 0 ? { pendingAgyResults: remaining } : {}),
  }
  return agyControlResult(exec, { timedOut: payload.timedOut }, payload)
}

/**
 * `tools/post-execute` middleware installing the agy payload recorded by the
 * execute middleware as this call's model-facing content. Runs for the four
 * control tools only (any other call has no recorded payload) and leaves the
 * already validated `value` untouched.
 */
export function createUnifiedControlContentMiddleware({ delegation = null } = {}) {
  let cachedPack = null
  const redactControlPayload = payload => {
    if (!cachedPack) cachedPack = loadRulePack()
    return sanitizeJson(payload, cachedPack.local).value
  }
  const maybeTodoReminder = async (exec, result) => {
    if (exec?.name !== 'wait_agent') return null
    if (result?.isError === true || result?.value?.timedOut === true) return null
    if (typeof delegation?.getTodoSyncReminder !== 'function') return null
    const parentSessionId = parentSessionIdOf(exec)
    if (!parentSessionId) return null
    try {
      const reminder = await delegation.getTodoSyncReminder(parentSessionId)
      return typeof reminder === 'string' && reminder.trim() !== '' ? reminder : null
    } catch {
      return null
    }
  }
  return async (exec, result, next) => {
    const decision = await next()
    const payload = exec !== null && typeof exec === 'object' ? richPayloads.get(exec) : undefined
    if (payload !== undefined) richPayloads.delete(exec)
    if (decision?.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision

    const todoReminder = await maybeTodoReminder(exec, result)

    if (payload === undefined) {
      if (!todoReminder) return decision
      const baseContent = Array.isArray(decision.content)
        ? decision.content
        : (Array.isArray(result?.content) ? result.content : null)
      if (!baseContent) return decision
      const content = [...baseContent, { type: 'text', text: todoReminder }]
      return decision.additionalContexts === undefined
        ? { kind: 'accept', content }
        : { kind: 'accept', content, additionalContexts: decision.additionalContexts }
    }

    const enrichedPayload = todoReminder ? { ...payload, todoReminder } : payload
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

export function createUnifiedControlMiddleware({ delegation }) {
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
        const { slotError, releasePending } = await delegation.reserveDshSendMessage(exec.agent, args.agent)
        if (slotError) return slotError
        try {
          return await next()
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
      const agyRows = delegation.listAgyAgentRows(parentSessionId)
      if (agyRows.length === 0) return dshResult
      const baseValue = isRecord(dshResult.value) ? dshResult.value : {}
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
      return { ...dshResult, value: { ...baseValue, running: mergedRunning, agents: mergedAgents } }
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

    if (!delegation.hasAgyPendingOrActive(parentSessionId)) {
      return next()
    }

    // 1. Drain any already-settled uncollected agy runs immediately.
    const immediate = delegation.collectSettledAgyRuns(parentSessionId)
    if (immediate.results.length > 0) {
      return buildAgyWaitResult(exec, {
        timedOut: false,
        results: immediate.results,
        remaining: immediate.remaining,
        running: delegation.activeAgySummaries(parentSessionId),
      })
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
      return buildAgyWaitResult(exec, waited)
    }

    // 3. Mixed wait: race active agy runs against DSH's native wait_agent.
    const agyAbort = new AbortController()
    const parentSignal = exec?.signal ?? null
    let onParentAbort = null
    if (parentSignal) {
      if (parentSignal.aborted) {
        agyAbort.abort()
      } else if (typeof parentSignal.addEventListener === 'function') {
        onParentAbort = () => agyAbort.abort()
        parentSignal.addEventListener('abort', onParentAbort, { once: true })
      }
    }

    const dshPromise = Promise.resolve().then(() => next())
    const agyPromise = delegation.waitAnyAgy({
      parentSessionId,
      timeoutMs,
      signal: agyAbort.signal,
    })
    dshPromise.catch(() => {})
    agyPromise.catch(() => {})

    try {
      const raced = await Promise.race([
        dshPromise.then(
          value => ({ winner: 'dsh', value }),
          error => ({ winner: 'dsh_error', error }),
        ),
        agyPromise.then(value => ({ winner: 'agy', value })),
      ])

      if (raced.winner === 'dsh_error') {
        agyAbort.abort()
        throw raced.error
      }

      if (raced.winner === 'agy') {
        return buildAgyWaitResult(exec, raced.value)
      }

      agyAbort.abort()
      const dshResult = raced.value
      if (dshResult && !dshResult.isError && dshResult.value?.timedOut === true) {
        const runningAgy = delegation.activeAgySummaries(parentSessionId)
        if (runningAgy.length > 0) {
          return agyControlResult(exec, { timedOut: true }, { timedOut: true, runningAgy })
        }
      }
      return dshResult
    } finally {
      if (onParentAbort && parentSignal && typeof parentSignal.removeEventListener === 'function') {
        parentSignal.removeEventListener('abort', onParentAbort)
      }
    }
  }
}
