/**
 * EasyDev role delegation routing and tool registration
 * (`plugin/role-delegation.js`).
 *
 * Three layers, deliberately separated:
 *  - `plugin/lib/delegation-boundary.js` — stateless boundary: role tables,
 *    argument validation, tool result envelopes and the 9 tool definitions;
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
  makeJsonToolResult,
  makeToolError,
  resolveRoleForArgs,
} from './lib/delegation-boundary.js'
import { buildRoutingSummary, isFailoverError, resolveRouting } from './lib/model-router.js'
import { registerAgyFeed } from './lib/agy-feeds.js'
import { createAgySubagentProvider } from './lib/agy-subagent-provider.js'
import { createDshSubagentProvider } from './lib/dsh-subagent-provider.js'

export const name = 'easydev-role-delegation'
// Cordis inject is a service-key array; agentPresets/subagents are optional
// and resolved through ctx.get() at call time.
export const inject = ['tools', 'easydevConfig', 'easydevStateStore', 'easydevService']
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
  const pendingDispatches = new Map()
  const dispatchLocks = new Map()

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

  const dsh = createDshSubagentProvider({ ctx, getStore, getHandles, getEasyDevService, presetId })
  /**
   * Current concrete binding of a role for a follow-up round: hot-reloaded
   * model / `totalTimeoutSec` take effect on the next round, and a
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

  const agy = createAgySubagentProvider({
    getStore,
    now,
    agyBin: internals.agyBin,
    clientFactory: internals.agyClientFactory,
    roleConfigFor,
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
   * lock. Returns the fail-closed error (if any) plus an idempotent release.
   * Routing takes one slot per attempt: `agy` registers its handle before
   * `start()` and deletes it again when start fails, so without a fresh
   * reservation a failover retry would break the `maxActiveShards` cap.
   */
  const reserveShardSlot = async (parentSessionId, maxActiveShards) => {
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
      pendingDispatches.set(parentSessionId, (pendingDispatches.get(parentSessionId) ?? 0) + 1)
      // Release exactly once, either as soon as the dispatch is registered
      // in handlesMap (so it is not double-counted) or in finally.
      let released = false
      releasePending = () => {
        if (released) return
        released = true
        const next = (pendingDispatches.get(parentSessionId) ?? 1) - 1
        if (next <= 0) pendingDispatches.delete(parentSessionId)
        else pendingDispatches.set(parentSessionId, next)
      }
    })
    return { slotError, releasePending }
  }

  // One dispatch attempt against one concrete binding (never `provider: 'auto'`).
  const dispatchWithBinding = (agent, role, binding, args, signal, releasePending) => (
    binding.provider === 'agy'
      ? agy.dispatch(agent, role, binding, args, signal, releasePending)
      : dsh.dispatch(agent, role, binding, args, signal, releasePending)
  )

  const describeFailure = input => {
    if (input && typeof input === 'object') {
      const code = input.error?.info?.code ?? input.code
      const message = input.error?.message ?? input.message ?? ''
      return [code, message].filter(Boolean).join(': ')
    }
    return String(input)
  }

  /**
   * `provider: 'auto'`: resolve the route on this call, then try the entries
   * available now in configured order (first = preferred, rest = failover).
   * Each attempt gets its own reservation and a frozen provider-ready binding; a
   * quota/unavailability failure moves on to the next available entry, anything
   * else returns immediately. `agy` can only fail over on startup failures
   * (`AGY_START_FAILED`): once it returns a success envelope the run settles
   * asynchronously, so later runtime failures are not switchable within this
   * call. Every call re-resolves, so the next delegation starts from the first
   * available entry (`ordered[0]`) again.
   */
  const dispatchRoutedRole = async (agent, effectiveRole, roleCfg, args, signal, parentSessionId, maxActiveShards) => {
    const cfg = getConfig()
    const plan = resolveRouting({
      roleConfig: roleCfg,
      models: cfg.get()?.models ?? {},
      nowMs: now(),
      role: effectiveRole,
    })
    if (!plan.ok) {
      return makeToolError(plan.message, `ROUTING_${plan.code}`)
    }
    const failures = []
    for (const binding of plan.trace.ordered) {
      const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards)
      if (slotError) return slotError
      try {
        const result = await dispatchWithBinding(agent, effectiveRole, binding, args, signal, releasePending)
        if (!result?.isError) return result
        if (!isFailoverError(result)) return result
        failures.push(`${binding.provider}/${binding.model} → ${describeFailure(result)}`)
      } catch (error) {
        if (!isFailoverError(error)) {
          return makeToolError(
            `角色 ${effectiveRole} 的候选 ${binding.provider}/${binding.model} 派发失败：${error instanceof Error ? error.message : String(error)}`,
            'DELEGATION_ERROR',
          )
        }
        failures.push(`${binding.provider}/${binding.model} → ${describeFailure(error)}`)
      } finally {
        releasePending?.()
      }
    }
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

    if (roleCfg.provider === 'auto') {
      return dispatchRoutedRole(agent, effectiveRole, roleCfg, args, signal, parentSessionId, maxActiveShards)
    }

    const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards)
    if (slotError) return slotError
    try {
      return await dispatchWithBinding(agent, effectiveRole, roleCfg, args, signal, releasePending)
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
    const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards)
    if (slotError) return slotError
    try {
      return await agy.continue(agent, args, releasePending)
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

  return {
    get activeHandles() { return getHandles() },
    onAgentCreated: dsh.onAgentCreated,
    dispatchRole,
    handleGetConfig,
    handleAgyWait: agy.wait,
    handleAgyCancel: agy.cancel,
    handleAgyContinue,
    listAgyRuns: parentSessionId => agy.listRuns(parentSessionId),
    cancelAgyRun: (parentSessionId, runId) => agy.cancelRun(parentSessionId, runId),
    abortAgyRuns: () => agy.abortAll(),
  }
}

export function apply(ctx) {
  const delegation = createRoleDelegation(ctx)
  const tools = getService(ctx, 'tools')
  const disposers = []
  // Preset realm owns the agy runs; the root-realm `/easydev` handler reads
  // them through the shared `lib/agy-feeds.js` module instance.
  const disposeAgyFeed = registerAgyFeed({
    listRuns: sessionId => delegation.listAgyRuns(sessionId),
    cancelRun: (sessionId, runId) => delegation.cancelAgyRun(sessionId, runId),
  })

  // Reconcile non-terminal agy rows left by a previous Host process (best-effort).
  void Promise.resolve()
    .then(() => getService(ctx, 'easydevStateStore')?.abortStaleAgyRuns?.())
    .catch(error => ctx.logger?.warn?.(`easydev role-delegation: abortStaleAgyRuns failed: ${error instanceof Error ? error.message : String(error)}`))

  // Register `agent/created` listener (serial awaited before step 1)
  ctx.on('agent/created', async payload => delegation.onAgentCreated(payload))

  // Register the 9 tools: 5 role delegation tools + easydev_get_config + agy_wait / agy_cancel / agy_continue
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
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  })
}
