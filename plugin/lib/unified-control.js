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
 */
import { makeJsonToolResult, makeToolError } from './delegation-boundary.js'
import { isRecord } from './shared.js'

const CONTROL_TOOLS = new Set(['wait_agent', 'send_message', 'interrupt_agent', 'list_agents'])
const MIN_WAIT_TIMEOUT_MS = 10_000
const MAX_WAIT_TIMEOUT_MS = 3_600_000

function parentSessionIdOf(exec) {
  const id = exec?.agent?.session?.id ?? exec?.agent?.id ?? null
  return typeof id === 'string' && id.trim().length > 0 ? id : null
}

function buildAgyWaitResult({ aborted, timedOut, results, remaining, running }) {
  return makeJsonToolResult({
    ...(aborted === true ? { aborted: true } : {}),
    timedOut,
    ...(Array.isArray(results) && results.length > 0 ? { agyResults: results } : {}),
    ...(Array.isArray(running) && running.length > 0 ? { runningAgy: running } : {}),
    ...(typeof remaining === 'number' && remaining > 0 ? { pendingAgyResults: remaining } : {}),
  })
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
      return makeJsonToolResult({ accepted: true, ...(res?.value ?? {}) })
    }

    if (toolName === 'send_message') {
      const target = delegation.resolveAgyTarget(parentSessionId, args.agent)
      if (!target.matched) return next()
      const res = await delegation.handleAgyContinue(exec.agent, {
        runId: target.runId,
        prompt: args.message,
      })
      if (res?.isError) return res
      return makeJsonToolResult({
        messageId: res?.value?.runId ?? target.runId,
        ...(res?.value ?? {}),
      })
    }

    if (toolName === 'list_agents') {
      const dshResult = await next()
      if (!dshResult || dshResult.isError) return dshResult
      const agyRows = delegation.listAgyAgentRows(parentSessionId)
      if (agyRows.length === 0) return dshResult
      const baseValue = isRecord(dshResult.value) ? dshResult.value : {}
      const baseAgents = Array.isArray(baseValue.agents) ? baseValue.agents : []
      const activeAgyCount = agyRows.filter(row => row.status === 'running').length
      const mergedRunning = (typeof baseValue.running === 'number' ? baseValue.running : 0) + activeAgyCount
      const mergedAgents = [
        ...baseAgents,
        ...agyRows.map(({ name, status, description }) => ({ name, status, description })),
      ]
      const mergedValue = {
        ...baseValue,
        running: mergedRunning,
        agents: mergedAgents,
      }
      const existingText = typeof dshResult.content?.[0]?.text === 'string'
        ? dshResult.content[0].text
        : ''
      const updatedHeader = existingText.replace(
        /Subagent capacity:\s*running=\d+/u,
        `Subagent capacity: running=${mergedRunning}`,
      )
      const agyLines = agyRows.map(row => `${row.name} [${row.status}] — ${row.description}`).join('\n')
      const mergedText = updatedHeader ? `${updatedHeader}\n${agyLines}` : agyLines
      return {
        ...dshResult,
        value: mergedValue,
        content: [{ type: 'text', text: mergedText }],
      }
    }

    // toolName === 'wait_agent'
    const rawTimeout = args.timeout_ms
    let timeoutMs = 30_000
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
      return buildAgyWaitResult({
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
      return buildAgyWaitResult(waited)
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
        return buildAgyWaitResult(raced.value)
      }

      agyAbort.abort()
      const dshResult = raced.value
      if (dshResult && !dshResult.isError && dshResult.value?.timedOut === true) {
        const runningAgy = delegation.activeAgySummaries(parentSessionId)
        if (runningAgy.length > 0) {
          return makeJsonToolResult({
            ...dshResult.value,
            runningAgy,
          })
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
