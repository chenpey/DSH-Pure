/**
 * DSH-Pure three-layer hard circuit breaker (`liveness-governor.js`).
 *
 * Tracks per-childId exact counters:
 *  - `modelSteps` (<= budget.maxModelSteps)
 *  - `toolCalls`  (<= budget.maxToolCalls)
 *  - `consecutiveErrors` with signature `sha256(toolName + '\0' + code + '\0' + normalizedFirst120Chars)`
 *    (trips at budget.maxConsecutiveErrors, default 3).
 *
 * Three-layer hard circuit breaker on trip (§4.2):
 *  1. Latch `status: "tripped"` + `tripReason` in DSH `storage` immediately.
 *  2. Stop execution:
 *       - If `activeHandles.has(childId)` -> call `handle.dispose()`.
 *       - Otherwise (after cold recovery / plugin restart) -> call
 *         `ctx.subagents.interrupt(childId, { authority })`, preferring exact
 *         live ancestor Agent, falling back to Host trusted `user` operation.
 *  3. Child Agent scoped `tools/pre-execute` synchronously denies ALL tool calls
 *     when tripped (and subsequent cold recovery `agent/created` fails closed).
 */
import { createHash } from 'node:crypto'
import { activeHandles as defaultActiveHandles } from './state-store.js'

export const name = 'dsh-pure-liveness-governor'
export const inject = ['pureStateStore']

export function normalizeErrorSnippet(text) {
  return String(text ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120)
}

export function computeErrorSignature(toolName, exitOrErrCode, messageText) {
  const normalized = normalizeErrorSnippet(messageText)
  const payload = `${String(toolName ?? '')}\0${String(exitOrErrCode ?? '')}\0${normalized}`
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

function extractErrorCode(result) {
  if (!result || typeof result !== 'object') return 'ERR'
  if (typeof result.exitCode === 'number') return String(result.exitCode)
  if (typeof result.value?.exitCode === 'number') return String(result.value.exitCode)
  if (typeof result.error?.info?.code === 'string') return result.error.info.code
  if (typeof result.error?.code === 'string' || typeof result.error?.code === 'number') return String(result.error.code)
  return 'ERR'
}

function extractErrorText(result) {
  if (!result || typeof result !== 'object') return ''
  if (typeof result.error?.message === 'string') return result.error.message
  if (Array.isArray(result.content)) {
    return result.content
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join(' ')
  }
  return ''
}

function findExactLiveAncestor(ctx, parentSessionId) {
  if (!parentSessionId) return null
  const agents = ctx.get?.('agents') ?? ctx.agents
  if (!agents || typeof agents.list !== 'function') return null
  try {
    for (const candidate of agents.list()) {
      const id = candidate?.session?.id ?? candidate?.id
      if (id === parentSessionId) return candidate
    }
  } catch {
    return null
  }
  return null
}

export function createLivenessGovernor(ctx, internals = {}) {
  const handles = internals.activeHandles ?? defaultActiveHandles
  /** In-memory fast latch per childId so pre-execute rejects synchronously */
  const trippedCache = new Map()
  const attachedAgents = new WeakSet()

  const getStore = () => {
    const store = ctx.get?.('pureStateStore') ?? ctx.pureStateStore
    if (!store) throw new Error('dsh-pure liveness-governor: pureStateStore is unavailable')
    return store
  }

  /**
   * Execute the three-layer hard circuit breaker for `childId`.
   */
  const trip = async (childId, reason, parentSessionId = null) => {
    trippedCache.set(childId, reason)

    // Layer 1: Persist `status: "tripped"` in DSH storage immediately
    try {
      await getStore().updateSubagentStatus(childId, 'tripped', { tripReason: reason })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure governor: failed to persist tripped latch for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
    }

    // Layer 2: Dispose live handle OR interrupt via ancestor/trusted-user authority
    const handle = handles.get(childId)
    if (handle && typeof handle.dispose === 'function') {
      handles.delete(childId)
      try {
        await handle.dispose()
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure governor: handle.dispose() failed for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return { method: 'handle.dispose', childId, reason }
    }

    const subagents = ctx.get?.('subagents') ?? ctx.subagents
    if (subagents && typeof subagents.interrupt === 'function') {
      const ancestor = findExactLiveAncestor(ctx, parentSessionId)
      const authority = ancestor
        ? { kind: 'ancestor', agent: ancestor }
        : { kind: 'user', trusted: true }
      try {
        await subagents.interrupt(childId, { authority, reason })
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure governor: subagents.interrupt() failed for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return {
        method: ancestor ? 'interrupt:ancestor' : 'interrupt:trusted_user',
        childId,
        reason,
      }
    }

    return { method: 'latch-only', childId, reason }
  }

  const recordModelStep = async (childId, parentSessionId = null) => {
    const store = getStore()
    const record = await store.getSubagent(childId)
    if (!record) return { tripped: true, reason: 'missing subagent record' }
    if (record.status === 'tripped') {
      trippedCache.set(childId, record.tripReason ?? 'already tripped')
      return { tripped: true, reason: record.tripReason ?? 'already tripped' }
    }
    const nextSteps = (record.counts?.modelSteps ?? 0) + 1
    await store.updateSubagentCounts(childId, { modelSteps: nextSteps })
    const maxSteps = record.budget?.maxModelSteps ?? 20
    if (nextSteps > maxSteps) {
      const reason = `maxModelSteps exceeded (${nextSteps} > ${maxSteps})`
      const action = await trip(childId, reason, parentSessionId ?? record.parentSessionId)
      return { tripped: true, reason, action }
    }
    return { tripped: false, modelSteps: nextSteps }
  }

  const recordToolCall = async (childId, parentSessionId = null) => {
    const store = getStore()
    const record = await store.getSubagent(childId)
    if (!record) return { tripped: true, reason: 'missing subagent record' }
    if (record.status === 'tripped') {
      trippedCache.set(childId, record.tripReason ?? 'already tripped')
      return { tripped: true, reason: record.tripReason ?? 'already tripped' }
    }
    const nextCalls = (record.counts?.toolCalls ?? 0) + 1
    await store.updateSubagentCounts(childId, { toolCalls: nextCalls })
    const maxCalls = record.budget?.maxToolCalls ?? 40
    if (nextCalls > maxCalls) {
      const reason = `maxToolCalls exceeded (${nextCalls} > ${maxCalls})`
      const action = await trip(childId, reason, parentSessionId ?? record.parentSessionId)
      return { tripped: true, reason, action }
    }
    return { tripped: false, toolCalls: nextCalls }
  }

  const recordToolResult = async (childId, toolName, result, parentSessionId = null) => {
    const store = getStore()
    const record = await store.getSubagent(childId)
    if (!record || record.status === 'tripped') return { tripped: record?.status === 'tripped' }

    if (!result || result.isError !== true) {
      if ((record.counts?.consecutiveErrors ?? 0) > 0 || record.counts?.lastErrorSig !== null) {
        await store.updateSubagentCounts(childId, { consecutiveErrors: 0, lastErrorSig: null })
      }
      return { tripped: false, consecutiveErrors: 0 }
    }

    const sig = computeErrorSignature(toolName, extractErrorCode(result), extractErrorText(result))
    const consecutive = record.counts?.lastErrorSig === sig
      ? (record.counts?.consecutiveErrors ?? 0) + 1
      : 1
    await store.updateSubagentCounts(childId, { consecutiveErrors: consecutive, lastErrorSig: sig })

    const maxConsecutive = record.budget?.maxConsecutiveErrors ?? 3
    if (consecutive >= maxConsecutive) {
      const reason = `consecutive identical tool error threshold reached (${consecutive}/${maxConsecutive} on ${toolName})`
      const action = await trip(childId, reason, parentSessionId ?? record.parentSessionId)
      return { tripped: true, reason, action }
    }
    return { tripped: false, consecutiveErrors: consecutive, signature: sig }
  }

  /**
   * Attach Layer-3 scoped hooks to a managed subagent's Cordis context.
   */
  const attachAgent = (agent, record) => {
    if (!agent || attachedAgents.has(agent)) return
    attachedAgents.add(agent)
    const childId = record.childId
    const parentSessionId = record.parentSessionId ?? null
    if (record.status === 'tripped') {
      trippedCache.set(childId, record.tripReason ?? 'tripped')
    }

    // Layer 3: Child Agent scoped `tools/pre-execute` denies ALL tools once tripped
    agent.ctx?.on?.('tools/pre-execute', async (_exec, next) => {
      if (trippedCache.has(childId)) {
        return {
          kind: 'deny',
          reason: `dsh-pure liveness circuit breaker tripped: ${trippedCache.get(childId)}`,
        }
      }
      const check = await recordToolCall(childId, parentSessionId)
      if (check.tripped) {
        return {
          kind: 'deny',
          reason: `dsh-pure liveness circuit breaker tripped: ${check.reason}`,
        }
      }
      return next()
    })

    agent.ctx?.on?.('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      await recordToolResult(childId, exec?.name, result, parentSessionId)
      return decision
    })

    agent.ctx?.on?.('agent/pre-step', async (_payload, next) => {
      const check = await recordModelStep(childId, parentSessionId)
      if (check.tripped) {
        throw new Error(`dsh-pure liveness circuit breaker tripped: ${check.reason}`)
      }
      return next()
    })
  }

  return {
    trip,
    attachAgent,
    recordModelStep,
    recordToolCall,
    recordToolResult,
    isTripped: childId => trippedCache.has(childId),
  }
}

export function apply(ctx) {
  const governor = createLivenessGovernor(ctx)
  if (typeof ctx.provide === 'function') {
    ctx.provide('pureLivenessGovernor', governor)
  } else {
    ctx.pureLivenessGovernor = governor
  }
}
