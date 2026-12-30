/**
 * EasyDev role delegation routing and tool registration
 * (`plugin/role-delegation.js`).
 *
 * Three layers, deliberately separated:
 *  - `plugin/lib/delegation-boundary.js` — stateless boundary: role tables,
 *    argument validation, tool result envelopes and the 8 tool definitions;
 *  - `plugin/lib/dsh-subagent-provider.js` — DSH native subagent provider
 *    (`agent/created` truth table, `subagents.startActivation` dispatch);
 *  - `plugin/lib/agy-subagent-provider.js` — agy provider facade over the
 *    business-free `plugin/lib/agy-provider.js`.
 *
 * This module routes a role to its provider by `provider` (or, for
 * `provider: 'auto'`, resolves the route through `plugin/lib/model-router.js`
 * on every call and fails over between the entries available now),
 * enforces the per-parent-session concurrency cap under a dispatch lock,
 * registers the tools on the Cordis context, and publishes the preset-realm
 * agy runs to the root-realm `/easydev` RPC via `plugin/lib/agy-feeds.js`.
 */
import { CONFIG_ROLES, DEFAULT_MAX_ACTIVE_SHARDS } from './config.js'
import { getService } from './ctx-service.js'
import {
  REVIEW_ROLES,
  ROLE_TOOL_ALLOWLISTS,
  buildDelegationTools,
  findWriteSetConflicts,
  makeJsonToolResult,
  makeToolError,
  resolveDelegationScope,
  resolveRoleForArgs,
  validateAgySpecRef,
} from './lib/delegation-boundary.js'
import { buildRoutingSummary, isFailoverError, resolveRouting } from './lib/model-router.js'
import { createRouteBreaker } from './lib/route-breaker.js'
import { registerAgyFeed } from './lib/agy-feeds.js'
import { registerTodoFeed } from './lib/todo-feeds.js'
import { createAgySubagentProvider } from './lib/agy-subagent-provider.js'
import { createDshSubagentProvider } from './lib/dsh-subagent-provider.js'
import { createTodoManager } from './lib/todo-manager.js'
import { capturePreDevSnapshot, captureReviewDiffSnapshot, executeGitRead, isSafeSingleGitRef } from './lib/git-snapshot.js'
import { createUnifiedControlContentMiddleware, createUnifiedControlMiddleware } from './lib/unified-control.js'

export const name = 'easydev-role-delegation'
// Cordis inject is a service-key array; agentPresets/subagents are optional
// and resolved through ctx.get() at call time.
export const inject = ['tools', 'easydevConfig', 'easydevStateStore', 'easydevService']
export const DEFAULT_MAX_FAILOVER_ATTEMPTS = 4
export { DEFAULT_MAX_ACTIVE_SHARDS, REVIEW_ROLES, ROLE_TOOL_ALLOWLISTS, resolveRoleForArgs }

export function createRoleDelegation(ctx, internals = {}) {
  let handles = internals.activeHandles ?? null
  const now = internals.now ?? (() => Date.now())
  const presetId = internals.presetId ?? 'easydev'
  const maxActiveShardsOverride = internals.maxActiveShards ?? null
  if (maxActiveShardsOverride !== null
    && (!Number.isInteger(maxActiveShardsOverride) || maxActiveShardsOverride < 1 || maxActiveShardsOverride > 20)) {
    throw new Error(`easydev role-delegation: maxActiveShards must be an integer in 1..20, got ${String(maxActiveShardsOverride)}`)
  }
  const maxFailoverAttempts = internals.maxFailoverAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS
  if (!Number.isInteger(maxFailoverAttempts) || maxFailoverAttempts < 1 || maxFailoverAttempts > 20) {
    throw new Error(`easydev role-delegation: maxFailoverAttempts must be an integer in 1..20, got ${String(maxFailoverAttempts)}`)
  }
  const routeBreaker = internals.routeBreaker ?? createRouteBreaker({ now })
  const canAttempt = typeof internals.canAttempt === 'function' ? internals.canAttempt : null
  const snapshotFn = typeof internals.capturePreDevSnapshot === 'function' ? internals.capturePreDevSnapshot : capturePreDevSnapshot
  const reviewDiffFn = typeof internals.captureReviewDiffSnapshot === 'function' ? internals.captureReviewDiffSnapshot : captureReviewDiffSnapshot
  const gitReadFn = typeof internals.executeGitRead === 'function' ? internals.executeGitRead : executeGitRead
  const getAuditLog = () => internals.auditLog ?? getService(ctx, 'easydevAuditLog') ?? null
  const pendingDispatches = new Map()
  const pendingDevShards = new Map()
  const dispatchLocks = new Map()
  const latestPreDevSnapshots = new Map()

  const withDispatchLock = (sessionId, fn) => {
    const prev = dispatchLocks.get(sessionId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const release = () => {
      if (dispatchLocks.get(sessionId) === cleanup) dispatchLocks.delete(sessionId)
    }
    const cleanup = run.then(release, release)
    dispatchLocks.set(sessionId, cleanup)
    return run
  }

  const getStore = () => {
    const store = getService(ctx, 'easydevStateStore')
    if (!store) throw new Error('easydev role-delegation: easydevStateStore is unavailable (fail-closed)')
    return store
  }

  // Share the per-store handle map owned by `easydevStateStore`; never a module
  // singleton, so overlapping plugin instances/reloads cannot clear each other.
  const getHandles = () => {
    if (handles) return handles
    const store = getStore()
    if (!(store.activeHandles instanceof Map)) store.activeHandles = new Map()
    handles = store.activeHandles
    return handles
  }

  const getConfig = () => {
    const cfg = getService(ctx, 'easydevConfig')
    if (!cfg) throw new Error('easydev role-delegation: easydevConfig is unavailable')
    return cfg
  }

  const getEasyDevService = () => {
    const svc = getService(ctx, 'easydevService')
    if (!svc) throw new Error('easydev role-delegation: easydevService is unavailable')
    return svc
  }

  // User/control stopReasons must never trip the model circuit breaker.
  const NON_BREAKER_DSH_STOP_REASONS = new Set(['aborted', 'interrupted', 'canceled', 'cancelled', 'user', 'max_turns', 'max_tokens'])

  const onDshSettled = ({ provider, model, status, stopReason, errorCode, errorMessage, retryAfterMs = null }) => {
    if (!provider || provider === 'inherit' || provider === 'auto') return
    const binding = { provider, model: model ?? '' }
    if (status === 'completed') {
      routeBreaker.recordSuccess(binding)
      return
    }
    if (status !== 'failed') return
    const normalizedStop = typeof stopReason === 'string' ? stopReason.trim().toLowerCase() : ''
    if (normalizedStop && NON_BREAKER_DSH_STOP_REASONS.has(normalizedStop)) return
    const envelope = {
      code: errorCode || stopReason || 'DSH_RUNTIME_ERROR',
      message: errorMessage || '',
      ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs } : {}),
    }
    // Same gate as onAgySettled: only provider-level failures (quota / 5xx /
    // timeout / empty reply) may trip the breaker; business or context errors
    // (max_tokens, tool errors, ...) must leave the model pool untouched.
    if (isFailoverError(envelope)) {
      routeBreaker.recordFailure(binding, envelope, now(), { asyncSettlement: true })
    }
  }

  const dsh = createDshSubagentProvider({ ctx, getStore, getHandles, getEasyDevService, presetId, onRunSettled: onDshSettled })
  /**
   * Current concrete binding of a role for a follow-up round: config saved
   * since the previous round (model / `totalTimeoutSec`) takes effect on the
   * next round, and a
   * `provider: 'auto'` role re-resolves its route for the current time window.
   * The continuation must stay on agy, so the agy entry matching the source
   * run's model wins (round 1 may have failed over past `ordered[0]`), else the
   * first agy entry available now; only a route with no agy entry at all falls
   * back to `ordered[0]` so the provider reports the real provider switch.
   * Throws with the routing message when no entry is available right now.
   */
  const roleConfigFor = (role, hint = {}) => {
    const cfg = getConfig()
    const roleCfg = cfg.getRole(role)
    if (roleCfg?.provider !== 'auto') return roleCfg
    const plan = resolveRouting({
      roleConfig: roleCfg,
      models: cfg.get()?.models ?? {},
      nowMs: now(),
      role,
    })
    if (!plan.ok) throw new Error(plan.message)
    const ordered = plan.trace?.ordered ?? [plan.binding]
    const agyBindings = ordered.filter(binding => binding.provider === 'agy')
    if (agyBindings.length === 0) return plan.binding
    return agyBindings.find(binding => binding.model === hint.model) ?? agyBindings[0]
  }

  const onAgySettled = ({ provider, model, status, errorCode }) => {
    const binding = { provider: provider ?? 'agy', model: model ?? '' }
    if (status === 'completed') {
      routeBreaker.recordSuccess(binding)
      return
    }
    // User cancellations and non-routing failures (e.g. tool denials) must never
    // trip the model circuit breaker; only structured timeout/failover codes count.
    if (status !== 'timed_out' && status !== 'failed') return
    const code = errorCode || (status === 'timed_out' ? 'AGY_TIMEOUT' : '')
    if (!code) return
    const envelope = { code, message: '' }
    if (isFailoverError(envelope)) {
      routeBreaker.recordFailure(binding, envelope, now(), { asyncSettlement: true })
    }
  }

  const agy = createAgySubagentProvider({
    getStore,
    now,
    agyBin: internals.agyBin,
    clientFactory: internals.agyClientFactory,
    roleConfigFor,
    onRunSettled: onAgySettled,
  })

  const todoManager = createTodoManager({
    getStore,
    getActiveDshIds: () => new Set(getHandles().keys()),
    getStartingDshIds: () => dsh.getStartingChildIds(),
    getActiveAgyHandles: sessionId => new Map(
      agy.listActiveHandles(sessionId).map(entry => [entry.runId, entry]),
    ),
    getSlotBudget: async sessionId => ({
      activeShards: await countActiveShards(sessionId),
      maxActiveShards: resolveMaxActiveShards(),
    }),
    now,
  })

  const countActiveShards = async parentSessionId => {
    const activeDsh = await dsh.countActive(parentSessionId)
    const activeAgy = agy.countActive(parentSessionId)
    const pending = pendingDispatches.get(parentSessionId) ?? 0
    return activeDsh + activeAgy + pending
  }

  // `workflow.maxActiveShards` (config default 6) is read on every dispatch so a
  // `.volatile()` config edit takes effect without re-mounting the preset. The
  // `internals.maxActiveShards` override stays for tests/embedders and wins over
  // config; a config value that is not a positive integer fails closed.
  const resolveMaxActiveShards = () => {
    if (maxActiveShardsOverride !== null) return maxActiveShardsOverride
    const cfg = getConfig()
    const configured = typeof cfg.get === 'function' ? cfg.get()?.workflow?.maxActiveShards : undefined
    const value = configured ?? DEFAULT_MAX_ACTIVE_SHARDS
    // Same 1..20 range as `normalizeEasyDevConfig`; only embedder/test fakes can
    // reach an out-of-range value here, and that fails closed instead of
    // silently falling back to the default cap.
    if (!Number.isInteger(value) || value < 1 || value > 20) {
      throw new Error(`easydev role-delegation: workflow.maxActiveShards must be an integer in 1..20, got ${String(value)}`)
    }
    return value
  }

  /**
   * Reserve one in-flight shard slot for `parentSessionId` under the dispatch
   * lock, and (when `incomingDevScope` is provided for a `dev` shard) verify
   * that it does not overlap any currently active or pending `dev` shard
   * (treating `writeSet: null` as occupying its entire `cwd`).
   * Returns the fail-closed error (if any) plus an idempotent release.
   */
  const reserveShardSlot = async (parentSessionId, maxActiveShards, incomingDevScope = null) => {
    let slotError = null
    let releasePending = null
    await withDispatchLock(parentSessionId, async () => {
      let activeCount
      try {
        activeCount = await countActiveShards(parentSessionId)
      } catch (error) {
        slotError = makeToolError(
          `Storage unavailable while checking active shard concurrency: ${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
        return
      }
      if (activeCount >= maxActiveShards) {
        slotError = makeToolError(
          `当前会话并发分片已达上限（${maxActiveShards} 个在途分片，开发与审查共用）；请等待现有分片完成后再派发，或按任务规模合并为更少分片。`,
          'CONCURRENCY_LIMIT_REACHED',
        )
        return
      }
      if (incomingDevScope && typeof incomingDevScope.cwd === 'string' && incomingDevScope.cwd.length > 0) {
        let activeEntries
        try {
          const [activeDshDevs, activeAgyDevs] = await Promise.all([
            dsh.listActiveDevShards(parentSessionId),
            Promise.resolve(agy.listActiveDevShards(parentSessionId)),
          ])
          const pendingDevs = [...(pendingDevShards.get(parentSessionId) ?? [])]
          activeEntries = [...activeDshDevs, ...activeAgyDevs, ...pendingDevs]
        } catch (error) {
          slotError = makeToolError(
            `Storage unavailable while checking parallel writeSet overlap: ${error instanceof Error ? error.message : String(error)}`,
            'STORAGE_ERROR',
          )
          return
        }
        const conflicts = findWriteSetConflicts(incomingDevScope.writeSet ?? null, incomingDevScope.cwd, activeEntries)
        if (conflicts.length > 0) {
          const detail = conflicts
            .slice(0, 5)
            .map(c => `${c.incoming} 冲突于在途分片 ${c.ownerId ?? 'pending'} (${c.existing})`)
            .join('；')
          slotError = makeToolError(
            `并行 dev 分片写集重叠，拒绝派发（防止并发覆盖）：${detail}。未传 writeSet 的 dev 分片视为占用整个工作区，请为并行分片补传互不相交的 writeSet 或等待在途分片完成。`,
            'WRITESET_CONFLICT',
          )
          return
        }
      }
      pendingDispatches.set(parentSessionId, (pendingDispatches.get(parentSessionId) ?? 0) + 1)
      let pendingDevToken = null
      if (incomingDevScope && typeof incomingDevScope.cwd === 'string' && incomingDevScope.cwd.length > 0) {
        pendingDevToken = {
          id: 'pending',
          writeSet: Array.isArray(incomingDevScope.writeSet) && incomingDevScope.writeSet.length > 0 ? incomingDevScope.writeSet : null,
          cwd: incomingDevScope.cwd,
        }
        let set = pendingDevShards.get(parentSessionId)
        if (!set) {
          set = new Set()
          pendingDevShards.set(parentSessionId, set)
        }
        set.add(pendingDevToken)
      }
      // Release exactly once, either as soon as the dispatch is registered
      // in handlesMap (so it is not double-counted) or in finally.
      let released = false
      releasePending = () => {
        if (released) return
        released = true
        const next = (pendingDispatches.get(parentSessionId) ?? 1) - 1
        if (next <= 0) pendingDispatches.delete(parentSessionId)
        else pendingDispatches.set(parentSessionId, next)
        if (pendingDevToken !== null) {
          const set = pendingDevShards.get(parentSessionId)
          if (set) {
            set.delete(pendingDevToken)
            if (set.size === 0) pendingDevShards.delete(parentSessionId)
          }
        }
      }
    })
    return { slotError, releasePending }
  }

  // One dispatch attempt against one concrete binding (never `provider: 'auto'`).
  const dispatchWithBinding = (agent, role, binding, args, signal, releasePending, extra = {}) => (
    binding.provider === 'agy'
      ? agy.dispatch(agent, role, binding, args, signal, releasePending, extra)
      : dsh.dispatch(agent, role, binding, args, signal, releasePending, extra)
  )

  const recordDispatchSuccess = ({ sessionId, result, role, provider, model, trigger = 'delegation', preDevSnapshot = null }) => {
    if (!result || result.isError) return
    if (role === 'dev' && preDevSnapshot) {
      if (latestPreDevSnapshots.size >= 100 && !latestPreDevSnapshots.has(sessionId)) {
        const oldestKey = latestPreDevSnapshots.keys().next().value
        if (oldestKey !== undefined) latestPreDevSnapshots.delete(oldestKey)
      }
      latestPreDevSnapshots.set(sessionId, preDevSnapshot)
    }
    const val = result.value ?? {}
    const dispatchId = val.runId ?? val.childId ?? val.agentId ?? null
    // Capability-aware effort degrade travels on the receipt; audit only the
    // four-key payload (no model-facing `notice`) on this same dispatch event.
    const degrade = val.reasoningEffortDegraded
    const reasoningEffortDegraded = degrade && typeof degrade === 'object'
      ? { requested: degrade.requested, effective: degrade.effective, reason: degrade.reason, model: degrade.model }
      : null
    getAuditLog()?.recordDispatch?.({
      sessionId,
      dispatchId,
      trigger,
      role,
      provider: val.provider ?? provider,
      model: val.model ?? model ?? '',
      ...(preDevSnapshot ? { preDevSnapshot } : {}),
      ...(reasoningEffortDegraded ? { reasoningEffortDegraded } : {}),
    })
  }

  const describeFailure = input => {
    if (input && typeof input === 'object') {
      const code = input.error?.info?.code ?? input.code
      const message = input.error?.message ?? input.message ?? ''
      return [code, message].filter(Boolean).join(': ')
    }
    return String(input)
  }

  const failureCodeOf = input => (
    input && typeof input === 'object'
      ? (input.error?.info?.code ?? input.code ?? '')
      : ''
  )

  const resolveIncomingDevScope = (agent, role, args) => {
    if (role !== 'dev') return null
    if (typeof args?.prompt !== 'string' || args.prompt.trim().length === 0) return null
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) return null
    return {
      writeSet: Array.isArray(scope.writeSet) && scope.writeSet.length > 0 ? scope.writeSet : null,
      cwd: scope.cwd,
    }
  }

  const precheckAgySpecRef = (agent, role, args) => {
    if (typeof args?.specRef !== 'string' || args.specRef.trim() === '') return null
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) return makeToolError(scope.reason, scope.code)
    const specCheck = validateAgySpecRef(scope.cwd, scope.specRef)
    if (!specCheck.ok) return makeToolError(specCheck.reason, 'INVALID_ARGS')
    return null
  }

  /**
   * `provider: 'auto'`: resolve the route on this call, filter out vetoed or
   * cooling-down bindings (failing open when every candidate is cooling down),
   * and try up to `maxFailoverAttempts` bindings in configured order.
   */
  const dispatchRoutedRole = async (agent, effectiveRole, roleCfg, args, signal, parentSessionId, maxActiveShards, incomingWriteSet, captureSnapshots = null) => {
    const startedAt = now()
    const cfg = getConfig()
    const plan = resolveRouting({
      roleConfig: roleCfg,
      models: cfg.get()?.models ?? {},
      nowMs: startedAt,
      role: effectiveRole,
    })
    if (!plan.ok) {
      getAuditLog()?.recordRouting?.({
        sessionId: parentSessionId,
        role: effectiveRole,
        logicalModel: roleCfg.model ?? '',
        attempts: [],
        resolved: null,
        failoverCount: 0,
        totalLatencyMs: 0,
        status: 'error',
      })
      return makeToolError(plan.message, `ROUTING_${plan.code}`)
    }
    const selection = routeBreaker.selectCandidates(plan.trace.ordered, { nowMs: startedAt, canAttempt })
    if (selection.candidates.length === 0) {
      getAuditLog()?.recordRouting?.({
        sessionId: parentSessionId,
        role: effectiveRole,
        logicalModel: plan.trace.logicalModel,
        attempts: selection.vetoed.map(b => ({
          provider: b.provider,
          model: b.model,
          outcome: 'vetoed',
          code: 'ROUTING_CANDIDATE_VETOED',
        })),
        resolved: null,
        failoverCount: 0,
        totalLatencyMs: Math.max(0, now() - startedAt),
        status: 'error',
      })
      return makeToolError(
        `模型路由：角色 ${effectiveRole} 的逻辑模型 "${roleCfg.model}" 所有候选均被策略否决`,
        'ROUTING_ALL_CANDIDATES_VETOED',
      )
    }
    const candidates = selection.candidates.slice(0, maxFailoverAttempts)
    const failures = []
    const attempts = []
    let failoverCount = 0
    // Lazy and memoized: the snapshots are only captured after the agy specRef
    // precheck passes for some candidate, and every candidate shares the result.
    let snapshots = null
    for (const binding of candidates) {
      const attemptStart = now()
      if (binding.provider === 'agy') {
        const agySpecError = precheckAgySpecRef(agent, effectiveRole, args)
        if (agySpecError) {
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code: failureCodeOf(agySpecError), latencyMs: 0 })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          return agySpecError
        }
      }
      if (snapshots === null) {
        snapshots = captureSnapshots ? await captureSnapshots() : { err: null, preDevSnapshot: null, reviewDiff: null }
        if (snapshots.err) {
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code: failureCodeOf(snapshots.err), latencyMs: 0 })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          return snapshots.err
        }
      }
      const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards, incomingWriteSet)
      if (slotError) {
        getAuditLog()?.recordRouting?.({
          sessionId: parentSessionId,
          role: effectiveRole,
          logicalModel: plan.trace.logicalModel,
          attempts,
          resolved: null,
          failoverCount,
          totalLatencyMs: Math.max(0, now() - startedAt),
          status: 'error',
        })
        return slotError
      }
      try {
        const result = await dispatchWithBinding(agent, effectiveRole, binding, args, signal, releasePending, { preDevSnapshot: snapshots.preDevSnapshot, reviewDiff: snapshots.reviewDiff })
        const latencyMs = Math.max(0, now() - attemptStart)
        if (!result?.isError) {
          // Both agy and dsh_subagent settle asynchronously and call routeBreaker.recordSuccess
          // on actual completion via onAgySettled / onDshSettled (never on dispatch alone).
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'ok', latencyMs })
          const dispatchId = result.value?.runId ?? result.value?.childId ?? result.value?.agentId ?? null
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            dispatchId,
            trigger: 'delegation',
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: { provider: binding.provider, model: binding.model },
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'ok',
          })
          recordDispatchSuccess({
            sessionId: parentSessionId,
            result,
            role: effectiveRole,
            provider: binding.provider,
            model: binding.model,
            trigger: 'delegation',
            preDevSnapshot: snapshots.preDevSnapshot,
          })
          if (typeof args?.todoId === 'string' && args.todoId.trim() !== '') {
            try { await todoManager.markInProgressIfPending(parentSessionId, args.todoId) } catch { /* best-effort */ }
          }
          return result
        }
        const code = failureCodeOf(result)
        if (!isFailoverError(result)) {
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code, latencyMs })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          return result
        }
        routeBreaker.recordFailure(binding, result, now())
        attempts.push({ provider: binding.provider, model: binding.model, outcome: 'failover', code, latencyMs })
        failoverCount++
        failures.push(`${binding.provider}/${binding.model} → ${describeFailure(result)}`)
      } catch (error) {
        const latencyMs = Math.max(0, now() - attemptStart)
        const code = failureCodeOf(error)
        if (!isFailoverError(error)) {
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code, latencyMs })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          return makeToolError(
            `角色 ${effectiveRole} 的候选 ${binding.provider}/${binding.model} 派发失败：${error instanceof Error ? error.message : String(error)}`,
            'DELEGATION_ERROR',
          )
        }
        routeBreaker.recordFailure(binding, error, now())
        attempts.push({ provider: binding.provider, model: binding.model, outcome: 'failover', code, latencyMs })
        failoverCount++
        failures.push(`${binding.provider}/${binding.model} → ${describeFailure(error)}`)
      } finally {
        releasePending?.()
      }
    }
    getAuditLog()?.recordRouting?.({
      sessionId: parentSessionId,
      role: effectiveRole,
      logicalModel: plan.trace.logicalModel,
      attempts,
      resolved: null,
      failoverCount,
      totalLatencyMs: Math.max(0, now() - startedAt),
      status: 'error',
    })
    return makeToolError(
      `模型路由：角色 ${effectiveRole} 的逻辑模型 "${roleCfg.model}" 全部候选均失败（${failures.join('；')}）`,
      'ROUTING_ALL_CANDIDATES_FAILED',
    )
  }

  const dispatchRole = async (agent, role, args, signal = null) => {
    const resolved = resolveRoleForArgs(role, args)
    if (!resolved.ok) return makeToolError(resolved.reason, resolved.unknown ? 'INVALID_ROLE' : 'INVALID_ARGS')
    const effectiveRole = resolved.role
    const roleCfg = getConfig().getRole(effectiveRole)
    let maxActiveShards
    try {
      maxActiveShards = resolveMaxActiveShards()
    } catch (error) {
      return makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_CONFIG')
    }
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    // Fail-closed: the active-shard cap is per parent session, so a dispatch without a
    // parent session id has no attribution and is refused instead of skipping the cap.
    if (typeof parentSessionId !== 'string' || parentSessionId.trim().length === 0) {
      return makeToolError('Cannot dispatch a delegated role without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }
    const requestedName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : null
    if (requestedName !== null && (!/^[a-z][a-z0-9-]{0,31}$/u.test(requestedName) || requestedName === 'lead')) {
      return makeToolError('name must be 1-32 lower-case letters, digits or hyphens, starting with a letter, and must not be "lead"', 'INVALID_ARGS')
    }

    // Single-source-of-truth convenience (P3): when delegate_dev specifies todoId
    // without an explicit writeSet, inherit writeSet from the matching todo item.
    let effectiveArgs = args
    if (
      effectiveRole === 'dev'
      && (args?.writeSet === undefined || args?.writeSet === null)
      && typeof args?.todoId === 'string'
      && args.todoId.trim().length > 0
    ) {
      try {
        const todoRecord = await getStore().getTodoList(parentSessionId)
        const todoItem = Array.isArray(todoRecord?.items)
          ? todoRecord.items.find(item => item.id === args.todoId.trim())
          : null
        if (Array.isArray(todoItem?.writeSet) && todoItem.writeSet.length > 0) {
          effectiveArgs = { ...args, writeSet: todoItem.writeSet }
        }
      } catch { /* best-effort inheritance; dispatch continues without todo writeSet */ }
    }

    if (roleCfg.provider === 'agy') {
      const agySpecError = precheckAgySpecRef(agent, effectiveRole, effectiveArgs)
      if (agySpecError) return agySpecError
    }

    const incomingDevScope = resolveIncomingDevScope(agent, effectiveRole, effectiveArgs)

    // Review baseRef shape validation is pure (no git call), so it stays ahead of
    // routing and snapshot capture to keep its INVALID_ARGS precedence.
    const rawBaseRef = args?.baseRef
    const hasExplicitBaseRef = rawBaseRef !== undefined && rawBaseRef !== null && rawBaseRef !== ''
    if (REVIEW_ROLES.has(effectiveRole) && hasExplicitBaseRef && !isSafeSingleGitRef(rawBaseRef)) {
      return makeToolError('delegate_review 的 baseRef 必须是合法且安全的 git ref（不能以 "-" 开头或含非法字符）', 'INVALID_ARGS')
    }

    // Adapted lazily: snapshots run only after the provider-specific boundary
    // prechecks pass (agy specRef above, routed candidates inside
    // dispatchRoutedRole) and at most once per dispatch (shared across candidates).
    let snapshots = null
    const captureSnapshots = async () => {
      if (snapshots !== null) return snapshots
      if (effectiveRole === 'dev') {
        let preDevSnapshot = null
        const scope = resolveDelegationScope(agent, effectiveRole, effectiveArgs)
        if (scope.ok) {
          try { preDevSnapshot = await snapshotFn(scope.cwd) } catch { preDevSnapshot = null }
        }
        snapshots = { err: null, preDevSnapshot, reviewDiff: null }
        return snapshots
      }
      if (REVIEW_ROLES.has(effectiveRole)) {
        let reviewDiff = null
        if (effectiveRole !== 'designReview' || hasExplicitBaseRef) {
          const scope = resolveDelegationScope(agent, effectiveRole, args)
          if (scope.ok) {
            const prevSnap = effectiveRole === 'review' ? latestPreDevSnapshots.get(parentSessionId) : null
            const baseRef = hasExplicitBaseRef ? rawBaseRef.trim() : (prevSnap?.ref ?? 'HEAD')
            const baseSource = hasExplicitBaseRef ? 'explicit' : (prevSnap?.ref ? 'preDevSnapshot' : 'HEAD')
            try {
              reviewDiff = await reviewDiffFn(scope.cwd, {
                baseRef,
                baseSource,
                fallbackToHead: !hasExplicitBaseRef,
                now,
              })
            } catch {
              reviewDiff = null
            }
            if (hasExplicitBaseRef && (!reviewDiff || reviewDiff.unavailable === true)) {
              snapshots = {
                err: makeToolError(
                  reviewDiff?.reason ?? `delegate_review 指定的 baseRef "${baseRef}" 无法在当前仓库解析`,
                  reviewDiff?.code ?? 'BASE_REF_UNRESOLVED',
                ),
              }
              return snapshots
            }
            if (reviewDiff?.unavailable === true) reviewDiff = null
          }
        }
        snapshots = { err: null, preDevSnapshot: null, reviewDiff }
        return snapshots
      }
      snapshots = { err: null, preDevSnapshot: null, reviewDiff: null }
      return snapshots
    }

    if (roleCfg.provider === 'auto') {
      return dispatchRoutedRole(agent, effectiveRole, roleCfg, effectiveArgs, signal, parentSessionId, maxActiveShards, incomingDevScope, captureSnapshots)
    }

    const captured = await captureSnapshots()
    if (captured.err) return captured.err
    const { preDevSnapshot, reviewDiff } = captured

    const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards, incomingDevScope)
    if (slotError) return slotError
    try {
      const result = await dispatchWithBinding(agent, effectiveRole, roleCfg, effectiveArgs, signal, releasePending, { preDevSnapshot, reviewDiff })
      recordDispatchSuccess({
        sessionId: parentSessionId,
        result,
        role: effectiveRole,
        provider: roleCfg.provider,
        model: roleCfg.model,
        trigger: 'delegation',
        preDevSnapshot,
      })
      if (!result?.isError && typeof effectiveArgs?.todoId === 'string' && effectiveArgs.todoId.trim() !== '') {
        try { await todoManager.markInProgressIfPending(parentSessionId, effectiveArgs.todoId) } catch { /* best-effort */ }
      }
      return result
    } finally {
      releasePending?.()
    }
  }

  /**
   * Follow-up round on a settled agy run. A continuation is a real in-flight
   * shard (fresh process, fresh deadline), so it takes one slot from the same
   * `workflow.maxActiveShards` cap as a dispatch and releases it as soon as the
   * new handle is registered (`onHandleRegistered`), or on any early failure.
   */
  const handleAgyContinue = async (agent, args) => {
    let maxActiveShards
    try {
      maxActiveShards = resolveMaxActiveShards()
    } catch (error) {
      return makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_CONFIG')
    }
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    if (typeof parentSessionId !== 'string' || parentSessionId.trim().length === 0) {
      return makeToolError('Cannot continue an agy run without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }
    // Reject malformed args before taking a slot: at the concurrency cap an
    // empty prompt must report INVALID_ARGS, not CONCURRENCY_LIMIT_REACHED.
    const argsError = agy.validateContinueArgs(args)
    if (argsError !== null) return argsError
    const continueMeta = agy.getContinueMeta?.(parentSessionId, args?.runId) ?? null
    const incomingDevScope = continueMeta?.role === 'dev' && typeof continueMeta.cwd === 'string' && continueMeta.cwd.length > 0
      ? { writeSet: continueMeta.writeSet ?? null, cwd: continueMeta.cwd }
      : null
    const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards, incomingDevScope)
    if (slotError) return slotError
    try {
      const result = await agy.continue(agent, args, releasePending)
      recordDispatchSuccess({
        sessionId: parentSessionId,
        result,
        role: result?.value?.role ?? 'unknown',
        provider: 'agy',
        model: result?.value?.model ?? '',
        trigger: 'followup',
      })
      return result
    } finally {
      releasePending?.()
    }
  }

  const handleGetConfig = () => {
    try {
      const config = getEasyDevService().getConfig()
      return makeJsonToolResult({
        roles: config.roles,
        workflow: config.workflow,
        models: config.models,
        routing: buildRoutingSummary(config, now()),
      })
    } catch (error) {
      return makeToolError(
        `Failed to read EasyDev config: ${error instanceof Error ? error.message : String(error)}`,
        'CONFIG_UNAVAILABLE',
      )
    }
  }

  const handleGitRead = async (agent, args) => {
    const scope = resolveDelegationScope(agent, 'review', { cwd: args?.cwd })
    if (!scope.ok) return makeToolError(scope.reason, scope.code)
    const res = await gitReadFn(scope.cwd, args)
    if (!res?.ok) return makeToolError(res?.reason ?? 'git read failed', res?.code ?? 'GIT_READ_FAILED')
    return makeJsonToolResult(res)
  }

  /**
   * Pre-reserve a shard slot and check dev writeSet conflicts before DSH's
   * native `send_message` cold-resumes a settled subagent. Already-active
   * subagents pass through without taking a second slot.
   */
  const reserveDshSendMessage = async (agent, agentRef) => {
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    if (typeof parentSessionId !== 'string' || parentSessionId.trim().length === 0) {
      return { slotError: null, releasePending: null }
    }
    const target = await dsh.resolveSubagentForSendMessage(parentSessionId, agentRef)
    if (!target.matched || target.active) {
      return { slotError: null, releasePending: null }
    }
    let maxActiveShards
    try {
      maxActiveShards = resolveMaxActiveShards()
    } catch (error) {
      return {
        slotError: makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_CONFIG'),
        releasePending: null,
      }
    }
    const fallbackCwd = agent?.session?.header?.cwd ?? null
    const targetCwd = target.cwd ?? (typeof fallbackCwd === 'string' && fallbackCwd.length > 0 ? fallbackCwd : null)
    const incomingDevScope = target.role === 'dev' && targetCwd
      ? { writeSet: target.writeSet ?? null, cwd: targetCwd }
      : null
    const slot = await reserveShardSlot(parentSessionId, maxActiveShards, incomingDevScope)
    if (slot.slotError) return slot
    // Recovery accounting only applies to a settled recoverable failure
    // (`empty_reply` / `provider_transient`, sharing the 1/1 `send_message`
    // budget); the count is persisted by `recordDshEmptyReplyRecovery` once the
    // host accepts.
    const recoveryTarget = target.status === 'failed'
      && (target.failureKind === 'empty_reply' || target.failureKind === 'provider_transient')
      ? {
          childId: target.childId,
          parentSessionId,
          role: target.role,
          name: target.name,
          provider: target.provider,
          model: target.model,
          failureKind: target.failureKind,
          retryAfterMs: target.retryAfterMs ?? null,
          nextCount: (target.emptyReplyRecoveries ?? 0) + 1,
        }
      : null
    return recoveryTarget ? { ...slot, recoveryTarget } : slot
  }

  /**
   * Persist one consumed recovery round after the host accepted `send_message`:
   * drop the unread `[easydev_recovery]` notice for that child, atomically bump
   * `emptyReplyRecoveries` (the shared 1/1 budget of `empty_reply` and
   * `provider_transient`), and audit the recovery dispatch. Never called when a
   * reservation was refused or the host rejected the call.
   */
  const recordDshEmptyReplyRecovery = async ({ childId, parentSessionId, role, provider, model, nextCount }) => {
    dsh.clearPendingEmptyReplyNotice(childId)
    try {
      await getStore().mutateSubagent(childId, existing => {
        if (!existing || existing.status === 'completed' || existing.status === 'aborted') return { write: false }
        const record = { ...existing, emptyReplyRecoveries: Math.max(existing.emptyReplyRecoveries ?? 0, nextCount) }
        return { write: true, record, result: record }
      })
    } catch (error) {
      ctx.logger?.warn?.(`easydev role-delegation: failed to persist empty-reply recovery count for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    getAuditLog()?.recordDispatch?.({
      sessionId: parentSessionId,
      dispatchId: childId,
      trigger: 'recovery',
      role,
      provider: provider || 'unknown',
      model: model || '',
    })
  }

  return {
    get activeHandles() { return getHandles() },
    routeBreaker,
    onAgentCreated: dsh.onAgentCreated,
    onSubagentStart: dsh.onSubagentStart,
    onSubagentEnd: dsh.onSubagentEnd,
    reserveDshSendMessage,
    recordDshEmptyReplyRecovery,
    hasPendingDshEmptyReplyNotices: parentSessionId => dsh.hasPendingEmptyReplyNotices(parentSessionId),
    drainDshEmptyReplyNoticeText: parentSessionId => dsh.drainEmptyReplyNoticeText(parentSessionId),
    listDshEmptyReplyRows: parentSessionId => dsh.listEmptyReplyFailedRows(parentSessionId),
    dispatchRole,
    handleGetConfig,
    handleGitRead,
    handleTodo: todoManager.handleTodo,
    getTodoSnapshot: sessionId => todoManager.getSnapshot(sessionId),
    getTodoSyncReminder: sessionId => todoManager.getSyncReminder(sessionId),
    getStartingDshIds: () => dsh.getStartingChildIds(),
    handleAgyWait: agy.wait,
    handleAgyCancel: agy.cancel,
    handleAgyContinue,
    resolveAgyTarget: (parentSessionId, agentRef) => agy.resolveTarget(parentSessionId, agentRef),
    listAgyAgentRows: parentSessionId => agy.listAgentRows(parentSessionId),
    hasAgyPendingOrActive: parentSessionId => agy.hasPendingOrActive(parentSessionId),
    activeAgySummaries: parentSessionId => agy.activeSummaries(parentSessionId),
    collectSettledAgyRuns: (parentSessionId, maxBytes) => agy.collectSettledRuns(parentSessionId, maxBytes),
    waitAnyAgy: options => agy.waitAny(options),
    countActiveDsh: parentSessionId => dsh.countActive(parentSessionId),
    listAgyRuns: parentSessionId => agy.listRuns(parentSessionId),
    cancelAgyRun: (parentSessionId, runId) => agy.cancelRun(parentSessionId, runId),
    abortAgyRuns: () => agy.abortAll(),
  }
}

export function apply(ctx) {
  const delegation = createRoleDelegation(ctx)
  const tools = getService(ctx, 'tools')
  const disposers = []
  // Preset realm owns the agy runs and session todos; the root-realm `/easydev`
  // handler reads them through shared `lib/agy-feeds.js` and `lib/todo-feeds.js`.
  const disposeAgyFeed = registerAgyFeed({
    listRuns: sessionId => delegation.listAgyRuns(sessionId),
    cancelRun: (sessionId, runId) => delegation.cancelAgyRun(sessionId, runId),
  })
  const disposeTodoFeed = registerTodoFeed({
    getSnapshot: sessionId => delegation.getTodoSnapshot(sessionId),
  })

  // Reconcile non-terminal agy rows left by a previous Host process (best-effort).
  void Promise.resolve()
    .then(() => getService(ctx, 'easydevStateStore')?.abortStaleAgyRuns?.())
    .catch(error => ctx.logger?.warn?.(`easydev role-delegation: abortStaleAgyRuns failed: ${error instanceof Error ? error.message : String(error)}`))

  // Register `agent/created` listener (serial awaited before step 1)
  ctx.on('agent/created', async payload => delegation.onAgentCreated(payload))
  // Re-register handles & dev writeSet accounting on DSH cold-resume paths
  // (send_message / browser UI wake) and release idempotently on end.
  const disposeSubagentStart = ctx.on('subagent/start', async payload => delegation.onSubagentStart(payload))
  if (typeof disposeSubagentStart === 'function') disposers.push(disposeSubagentStart)
  const disposeSubagentEnd = ctx.on('subagent/end', async payload => delegation.onSubagentEnd(payload))
  if (typeof disposeSubagentEnd === 'function') disposers.push(disposeSubagentEnd)

  // Bridge DSH's 4 native subagent control tools across both DSH and agy runs.
  // The execute half keeps `value` inside each host tool's strict output schema;
  // the post-execute half installs the rich agy payload as the model-facing content.
  const disposeUnifiedControl = ctx.on('tools/execute', createUnifiedControlMiddleware({ delegation }))
  if (typeof disposeUnifiedControl === 'function') disposers.push(disposeUnifiedControl)
  const disposeUnifiedControlContent = ctx.on('tools/post-execute', createUnifiedControlContentMiddleware({ delegation }))
  if (typeof disposeUnifiedControlContent === 'function') disposers.push(disposeUnifiedControlContent)

  // Register the 8 tools: 5 role delegation tools + easydev_get_config + easydev_git_read + easydev_todo
  if (tools && typeof tools.register === 'function') {
    for (const definition of buildDelegationTools(delegation)) {
      disposers.push(tools.register(definition))
    }
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('easydevRoleDelegation', delegation)
  } else {
    ctx.easydevRoleDelegation = delegation
  }

  ctx.effect?.(() => () => {
    try { delegation.abortAgyRuns() } catch {}
    try { disposeAgyFeed() } catch {}
    try { disposeTodoFeed() } catch {}
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  })
}
