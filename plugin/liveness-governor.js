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
 *         `ctx.subagents.interrupt(childId, authority)`, preferring exact
 *         live ancestor Agent, falling back to Host trusted `user` operation.
 *  3. Child Agent scoped `tools/pre-execute` synchronously denies ALL tool calls
 *     when tripped (and subsequent cold recovery `agent/created` fails closed).
 */
import { createHash } from 'node:crypto'
import { getService } from './ctx-service.js'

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
  const agents = getService(ctx, 'agents')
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
  let handles = internals.activeHandles ?? null
  /** In-memory fast latch per childId so pre-execute rejects synchronously */
  const trippedCache = new Map()
  /** Last known consecutive-error state; success paths avoid a storage read. */
  const consecutiveCache = new Map()
  const inFlightTrips = new Map()
  const attachedAgents = new WeakSet()

  const getStore = () => {
    const store = getService(ctx, 'pureStateStore')
    if (!store) throw new Error('dsh-pure liveness-governor: pureStateStore is unavailable')
    return store
  }

  // The live handle map belongs to the pureStateStore instance, never to a
  // module singleton shared across plugin reloads/overlapping instances.
  const getHandles = () => {
    if (handles) return handles
    const store = getStore()
    if (!(store.activeHandles instanceof Map)) store.activeHandles = new Map()
    handles = store.activeHandles
    return handles
  }

  const rememberTrip = (childId, reason) => {
    if (trippedCache.has(childId)) trippedCache.delete(childId)
    trippedCache.set(childId, reason)
    while (trippedCache.size > 1024) {
      const oldest = trippedCache.keys().next().value
      if (oldest === undefined) break
      trippedCache.delete(oldest)
    }
  }

  // shortcut: 1,024 least-recently-used child ids, raise only for long-lived
  // hosts with >1k concurrently attached agents; eviction just falls back to
  // the authoritative storage record on the next read.
  const rememberConsecutive = (childId, state) => {
    if (consecutiveCache.has(childId)) consecutiveCache.delete(childId)
    consecutiveCache.set(childId, state)
    while (consecutiveCache.size > 1024) {
      const oldest = consecutiveCache.keys().next().value
      if (oldest === undefined) break
      consecutiveCache.delete(oldest)
    }
  }

  const forgetAgent = childId => {
    trippedCache.delete(childId)
    consecutiveCache.delete(childId)
  }

  /**
   * Execute the three-layer hard circuit breaker for `childId` (single-flight idempotent).
   */
  const trip = (childId, reason, parentSessionId = null) => {
    const existingTrip = inFlightTrips.get(childId)
    if (existingTrip) return existingTrip

    const effectiveReason = trippedCache.get(childId) ?? reason
    rememberTrip(childId, effectiveReason)

    const task = (async () => {
      // Layer 1: Persist `status: "tripped"` in DSH storage immediately
      try {
        await getStore().updateSubagentStatus(childId, 'tripped', { tripReason: effectiveReason })
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure governor: failed to persist tripped latch for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
      }

      // Layer 2: Dispose live handle; if missing or dispose() throws, fall back to subagents.interrupt()
      const liveHandles = getHandles()
      const handle = liveHandles.get(childId)
      if (handle && typeof handle.dispose === 'function') {
        liveHandles.delete(childId)
        try {
          await handle.dispose()
          return { method: 'handle.dispose', childId, reason: effectiveReason }
        } catch (error) {
          ctx.logger?.warn?.(`dsh-pure governor: handle.dispose() failed for ${childId}, falling back to interrupt(): ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const subagents = getService(ctx, 'subagents')
      if (subagents && typeof subagents.interrupt === 'function') {
        const ancestor = findExactLiveAncestor(ctx, parentSessionId)
        // DSH rc.5 signature: interrupt(targetSessionId, authority) — the
        // authority is the second positional argument, not `{ authority }`.
        const authority = ancestor
          ? { kind: 'ancestor', agent: ancestor }
          : { kind: 'user' }
        try {
          await subagents.interrupt(childId, authority)
        } catch (error) {
          ctx.logger?.warn?.(`dsh-pure governor: subagents.interrupt() failed for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
        }
        return {
          method: ancestor ? 'interrupt:ancestor' : 'interrupt:trusted_user',
          childId,
          reason: effectiveReason,
        }
      }

      return { method: 'latch-only', childId, reason: effectiveReason }
    })()

    inFlightTrips.set(childId, task)
    const clearTrip = () => {
      if (inFlightTrips.get(childId) === task) inFlightTrips.delete(childId)
    }
    task.then(clearTrip, clearTrip)
    return task
  }

  const recordModelStep = async (childId, parentSessionId = null) => {
    if (trippedCache.has(childId)) {
      return { tripped: true, reason: trippedCache.get(childId) }
    }
    const store = getStore()
    const outcome = await store.mutateSubagent(childId, record => {
      if (!record) return { write: false, result: { missing: true } }
      if (record.status === 'tripped') {
        return { write: false, result: { alreadyTripped: true, reason: record.tripReason ?? 'already tripped' } }
      }
      const nextSteps = (record.counts?.modelSteps ?? 0) + 1
      const maxSteps = record.budget?.maxModelSteps ?? 20
      const exceeded = nextSteps > maxSteps
      return {
        write: true,
        record: { ...record, counts: { ...record.counts, modelSteps: nextSteps } },
        result: {
          nextSteps,
          maxSteps,
          exceeded,
          parentSessionId: parentSessionId ?? record.parentSessionId,
        },
      }
    })
    if (outcome?.missing) return { tripped: true, reason: 'missing subagent record' }
    if (outcome?.alreadyTripped) {
      rememberTrip(childId, outcome.reason)
      return { tripped: true, reason: outcome.reason }
    }
    if (outcome?.exceeded) {
      const reason = `maxModelSteps exceeded (${outcome.nextSteps} > ${outcome.maxSteps})`
      const action = await trip(childId, reason, outcome.parentSessionId)
      return { tripped: true, reason, action }
    }
    return { tripped: false, modelSteps: outcome.nextSteps }
  }

  const recordToolCall = async (childId, parentSessionId = null) => {
    if (trippedCache.has(childId)) {
      return { tripped: true, reason: trippedCache.get(childId) }
    }
    const store = getStore()
    const outcome = await store.mutateSubagent(childId, record => {
      if (!record) return { write: false, result: { missing: true } }
      if (record.status === 'tripped') {
        return { write: false, result: { alreadyTripped: true, reason: record.tripReason ?? 'already tripped' } }
      }
      const nextCalls = (record.counts?.toolCalls ?? 0) + 1
      const maxCalls = record.budget?.maxToolCalls ?? 40
      const exceeded = nextCalls > maxCalls
      return {
        write: true,
        record: { ...record, counts: { ...record.counts, toolCalls: nextCalls } },
        result: {
          nextCalls,
          maxCalls,
          exceeded,
          parentSessionId: parentSessionId ?? record.parentSessionId,
        },
      }
    })
    if (outcome?.missing) return { tripped: true, reason: 'missing subagent record' }
    if (outcome?.alreadyTripped) {
      rememberTrip(childId, outcome.reason)
      return { tripped: true, reason: outcome.reason }
    }
    if (outcome?.exceeded) {
      const reason = `maxToolCalls exceeded (${outcome.nextCalls} > ${outcome.maxCalls})`
      const action = await trip(childId, reason, outcome.parentSessionId)
      return { tripped: true, reason, action }
    }
    return { tripped: false, toolCalls: outcome.nextCalls }
  }

  const recordToolResult = async (childId, toolName, result, parentSessionId = null) => {
    if (trippedCache.has(childId)) return { tripped: true, reason: trippedCache.get(childId) }
    const isErr = Boolean(result && result.isError === true)
    // Fast path: a successful tool call only matters when it clears a
    // non-zero error streak. If the in-memory mirror already says zero, skip
    // the storage round-trip entirely.
    if (!isErr) {
      const cached = consecutiveCache.get(childId)
      if (cached && cached.consecutiveErrors === 0 && cached.lastErrorSig === null) {
        return { tripped: false, consecutiveErrors: 0 }
      }
    }
    const store = getStore()
    const sig = isErr
      ? computeErrorSignature(toolName, extractErrorCode(result), extractErrorText(result))
      : null

    const outcome = await store.mutateSubagent(childId, record => {
      if (!record) return { write: false, result: { missing: true } }
      if (record.status === 'tripped') {
        return { write: false, result: { alreadyTripped: true, reason: record.tripReason ?? 'already tripped' } }
      }
      if (!isErr) {
        if ((record.counts?.consecutiveErrors ?? 0) > 0 || record.counts?.lastErrorSig !== null) {
          return {
            write: true,
            record: { ...record, counts: { ...record.counts, consecutiveErrors: 0, lastErrorSig: null } },
            result: { tripped: false, consecutiveErrors: 0 },
          }
        }
        return { write: false, result: { tripped: false, consecutiveErrors: 0 } }
      }

      const consecutive = record.counts?.lastErrorSig === sig
        ? (record.counts?.consecutiveErrors ?? 0) + 1
        : 1
      const maxConsecutive = record.budget?.maxConsecutiveErrors ?? 3
      const exceeded = consecutive >= maxConsecutive
      return {
        write: true,
        record: { ...record, counts: { ...record.counts, consecutiveErrors: consecutive, lastErrorSig: sig } },
        result: {
          tripped: false,
          exceeded,
          consecutive,
          maxConsecutive,
          sig,
          parentSessionId: parentSessionId ?? record.parentSessionId,
        },
      }
    })

    if (outcome?.missing) return { tripped: true, reason: 'missing subagent record' }
    if (outcome?.alreadyTripped) {
      rememberTrip(childId, outcome.reason)
      return { tripped: true, reason: outcome.reason }
    }
    if (outcome?.exceeded) {
      rememberConsecutive(childId, { consecutiveErrors: outcome.consecutive, lastErrorSig: outcome.sig })
      const reason = `consecutive identical tool error threshold reached (${outcome.consecutive}/${outcome.maxConsecutive} on ${toolName})`
      const action = await trip(childId, reason, outcome.parentSessionId)
      return { tripped: true, reason, action }
    }
    const consecutiveErrors = outcome?.consecutive ?? outcome?.consecutiveErrors ?? 0
    rememberConsecutive(childId, {
      consecutiveErrors,
      lastErrorSig: outcome?.sig ?? (isErr ? sig : null),
    })
    return {
      tripped: false,
      consecutiveErrors,
      ...(outcome?.sig ? { signature: outcome.sig } : {}),
    }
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
      rememberTrip(childId, record.tripReason ?? 'tripped')
    }
    rememberConsecutive(childId, {
      consecutiveErrors: Number(record.counts?.consecutiveErrors ?? 0),
      lastErrorSig: record.counts?.lastErrorSig ?? null,
    })
    // Agent-scoped cleanup: drop fast caches when this exact agent disposes.
    // The storage record remains authoritative for later cold recovery.
    try {
      agent.ctx?.effect?.(() => () => { forgetAgent(childId) })
    } catch { /* host ctx without effect support */ }

    // Layer 3: Child Agent scoped `tools/pre-execute` denies ALL tools once tripped
    agent.ctx?.on?.('tools/pre-execute', async (_exec, next) => {
      if (trippedCache.has(childId)) {
        return {
          kind: 'deny',
          reason: `dsh-pure liveness circuit breaker tripped: ${trippedCache.get(childId)}`,
        }
      }
      try {
        const check = await recordToolCall(childId, parentSessionId)
        if (check.tripped) {
          return {
            kind: 'deny',
            reason: `dsh-pure liveness circuit breaker tripped: ${check.reason}`,
          }
        }
      } catch (error) {
        return {
          kind: 'deny',
          reason: `dsh-pure liveness circuit breaker fail-closed: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      return next()
    })

    agent.ctx?.on?.('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      const effectiveResult = decision?.kind === 'block'
        ? {
            isError: true,
            error: {
              code: decision.info?.code ?? 'BLOCKED',
              message: Array.isArray(decision.feedback)
                ? decision.feedback.map(b => b?.text ?? '').join(' ')
                : 'blocked by post-execute hook',
            },
          }
        : result
      try {
        await recordToolResult(childId, exec?.name, effectiveResult, parentSessionId)
      } catch (error) {
        // A storage hiccup after dispatch must never turn a completed tool
        // call into an uncaught exception; fail closed on the next pre-execute.
        ctx.logger?.warn?.(`dsh-pure governor: failed to record tool result for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return decision
    })

    agent.ctx?.on?.('agent/pre-step', async (_payload, next) => {
      if (trippedCache.has(childId)) {
        throw new Error(`dsh-pure liveness circuit breaker tripped: ${trippedCache.get(childId)}`)
      }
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
