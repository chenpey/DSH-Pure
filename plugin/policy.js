/**
 * DSH-Pure main-session tool whitelist (`policy.js`).
 *
 * Enforces the main `dsh-pure` allowlist while explicitly forbidding generic
 * `subagent` and `run_code`. Managed subagents (identified by the single
 * `subagent/descriptor` truth table) are skipped here because
 * `role-delegation.js` installs each role's narrower `tools.restrict` mask.
 */
import { getService } from './ctx-service.js'
import { classifySession } from './lib/session-classifier.js'
import { COMMAND_NAME_RE, isPlainObject } from './lib/shared.js'

export const name = 'dsh-pure-policy'
export const inject = ['tools', 'agentPresets']

export const OWN_TOOLS = Object.freeze([
  'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'bash', 'skill',
  'delegate_scout', 'delegate_design', 'delegate_dev', 'delegate_review', 'delegate_research',
  'pure_get_config', 'agy_wait', 'agy_cancel', 'agy_continue',
  'send_message', 'list_agents', 'interrupt_agent', 'wait_agent',
])

const FORBIDDEN_TOOLS = Object.freeze(new Set(['run_code', 'subagent']))
const CUA_HOST_TOOL = 'cua_run_code'

export function normalizeConfig(config) {
  if (!isPlainObject(config)) {
    throw new TypeError('dsh-pure policy config must be an object with presetId and allow')
  }
  const { presetId, allow } = config
  if (typeof presetId !== 'string' || presetId.trim() === '' || presetId !== presetId.trim()) {
    throw new TypeError('dsh-pure policy presetId must be a non-empty string without surrounding whitespace')
  }
  if (!Array.isArray(allow) || allow.length === 0) {
    throw new TypeError('dsh-pure policy allow must be a non-empty array of tool names')
  }
  const seen = new Set()
  for (const tool of allow) {
    if (typeof tool !== 'string' || !COMMAND_NAME_RE.test(tool)) {
      throw new TypeError(`dsh-pure policy allow contains an invalid tool name: ${String(tool)}`)
    }
    if (FORBIDDEN_TOOLS.has(tool)) {
      throw new TypeError(`dsh-pure policy allow must not name forbidden tool "${tool}"`)
    }
    if (seen.has(tool)) throw new TypeError(`dsh-pure policy allow contains duplicate tool "${tool}"`)
    seen.add(tool)
  }
  return { presetId, allow: [...allow] }
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const { presetId } = cfg
  const allow = [...cfg.allow]

  // Serialize global tool-restriction mutations for this plugin instance only
  // (no module-level queue shared across instances or hot reloads).
  let globalSyncing = 0
  const pendingGlobalTasks = []
  let drainingPending = false
  let pendingSync = false
  let toolsChangeDepth = 0

  const drainPending = () => {
    if (drainingPending) return
    drainingPending = true
    // shortcut: 32 sync passes per drain, raise if real external tool bursts exceed it
    let syncBudget = 32
    try {
      while (globalSyncing === 0 && (pendingGlobalTasks.length > 0 || (pendingSync && syncBudget > 0))) {
        if (pendingGlobalTasks.length > 0) {
          const { task, fail } = pendingGlobalTasks.shift()
          runGlobal(task, fail)
        } else {
          pendingSync = false
          syncBudget--
          if (!disposed) runGlobal(runSyncPass, error => reportFailure('sync', error))
        }
      }
      if (pendingSync && syncBudget === 0) {
        ctx.logger?.warn?.(`dsh-pure policy (${presetId}): sync deferred for this instance; external tools/change is still pending after sync budget exhausted`)
      }
    } finally {
      drainingPending = false
    }
  }

  const runGlobal = (task, fail) => {
    globalSyncing++
    try {
      task()
    } catch (error) {
      try { fail?.(error) } catch {}
    } finally {
      globalSyncing--
      if (globalSyncing === 0) drainPending()
    }
  }

  const runExclusive = (task, fail) => {
    if (globalSyncing > 0) {
      pendingGlobalTasks.push({ task, fail })
      return
    }
    runGlobal(task, fail)
  }
  // cua_run_code is a host-level CUA tool: excluded from tools.restrict({allow});
  // the deny and pre-execute fallbacks filter on `allow` directly.
  const restrictAllow = allow.filter(name => name !== CUA_HOST_TOOL)
  if (restrictAllow.length === 0) {
    throw new TypeError('dsh-pure policy allow must name at least one restrictable tool')
  }
  const presets = getService(ctx, 'agentPresets')
  if (presets === undefined || typeof presets.composedPreset !== 'function') {
    throw new Error('dsh-pure policy requires agentPresets.composedPreset')
  }
  const messageOf = error => (error instanceof Error ? error.message : String(error))
  const reportFailure = (label, error) => {
    ctx.logger?.warn?.(`dsh-pure policy (${presetId}): ${label} failed: ${messageOf(error)}`)
  }
  const suppressToolsChange = fn => {
    toolsChangeDepth++
    try { return fn() } finally { toolsChangeDepth-- }
  }

  const entries = new WeakMap()
  const live = new Set()
  const scopeCleanups = new WeakSet()
  const installing = new Set()
  let disposed = false

  const drop = entry => {
    if (entry.removed) return
    entry.removed = true
    entry.installed = false
    live.delete(entry)
    const agent = entry.ref.deref()
    if (agent !== undefined && entries.get(agent) === entry) entries.delete(agent)
    const dispose = entry.dispose
    entry.dispose = null
    if (typeof dispose === 'function') {
      try { suppressToolsChange(() => dispose()) } catch {}
    }
  }

  const disposeFor = agent => {
    const entry = entries.get(agent)
    if (entry !== undefined) drop(entry)
  }

  /**
   * Determine governance mode for an agent:
   *  - `'govern'`: main session or verified user fork root under this preset
   *  - `'ignore'`: different preset or managed subagent (governed by `role-delegation.js`)
   *  - `'lockdown'`: fail-closed deny-all when preset/session classification throws
   */
  const classifyGovernance = agent => {
    let activePreset
    try {
      activePreset = presets.composedPreset(agent.ctx)
    } catch (error) {
      reportFailure(`composedPreset probe for ${agent?.id} (failing closed)`, error)
      return 'lockdown'
    }
    if (activePreset !== presetId) return 'ignore'
    try {
      const kind = classifySession(agent).kind
      return kind === 'main' || kind === 'user_fork_root' ? 'govern' : 'ignore'
    } catch (error) {
      reportFailure(`session classification for ${agent?.id} (failing closed)`, error)
      return 'lockdown'
    }
  }

  const registerScopeCleanup = agent => {
    if (scopeCleanups.has(agent) || typeof agent.ctx?.effect !== 'function') return
    scopeCleanups.add(agent)
    try {
      agent.ctx.effect(() => () => {
        runExclusive(() => disposeFor(agent), error => reportFailure(`agent scope cleanup for ${agent?.id}`, error))
      })
    } catch {
      scopeCleanups.delete(agent)
    }
  }

  const installPreExecuteFallback = (agent, entry) => {
    if (typeof agent.ctx?.on !== 'function') return false
    // Filter on the configured allowlist directly, matching the deny fallback.
    const allowedSet = new Set(allow)
    const disposer = agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const toolName = exec?.name
      if (typeof toolName !== 'string' || FORBIDDEN_TOOLS.has(toolName) || !allowedSet.has(toolName)) {
        return {
          kind: 'deny',
          reason: `dsh-pure policy (${presetId}) fail-closed fallback denied tool "${String(toolName)}"`,
        }
      }
      return next()
    })
    entry.dispose = typeof disposer === 'function' ? disposer : null
    entry.kind = 'pre-execute-fallback'
    entry.installed = true
    return true
  }

  const installFallback = (agent, entry, allowError, inheritedDeny = [], replacing = null) => {
    // A live restriction layer filters `tools.getAll()`, so probing while the entry
    // being replaced is still active would see too few tools — a needlessly narrow
    // allow set, or a deny set that lets non-allowlist tools through. Release that
    // layer for the probe and put it back when nothing could be installed.
    const restoreReplaced = replacing ? releaseLayer(agent, replacing) : null
    let lastError = allowError
    let installed = false
    try {
      try {
        const visible = agent.ctx.tools.getAll(agent).map(tool => tool.name)
        const ownVisible = restrictAllow.filter(name => visible.includes(name))
        try {
          applyLayer(agent, entry, { allow: ownVisible })
          entry.kind = ownVisible.length === restrictAllow.length ? 'allow' : 'subset'
          entry.installed = true
          installed = true
          return
        } catch (error) {
          lastError = error
        }
        const nonOwn = [...new Set([
          ...inheritedDeny,
          ...FORBIDDEN_TOOLS,
          ...visible.filter(name => !allow.includes(name)),
        ])]
        if (nonOwn.length > 0) {
          try {
            applyLayer(agent, entry, { deny: nonOwn })
            entry.deny = nonOwn
            entry.kind = 'deny'
            entry.installed = true
            installed = true
            return
          } catch (error) {
            lastError = error
          }
        }
      } catch (error) {
        lastError = error
      }
      ctx.logger?.warn?.(`dsh-pure policy (${presetId}) could not restrict tools for ${agent.id}, installing pre-execute fail-closed guard: ${messageOf(lastError)}`)
      if (!installPreExecuteFallback(agent, entry)) {
        const reason = `dsh-pure policy (${presetId}) could not restrict tools or install pre-execute fail-closed guard for ${agent.id}: ${messageOf(lastError)}`
        ctx.logger?.warn?.(reason)
        throw new Error(reason)
      }
      installed = true
    } finally {
      if (!installed) restoreReplaced?.()
    }
  }

  const makeEntry = agent => ({
    ref: new WeakRef(agent),
    kind: 'pending',
    installed: false,
    removed: false,
    dispose: null,
    deny: [],
    layer: null,
  })

  // Apply one restriction layer and remember what was applied so the layer can be
  // released for a probe and re-applied if the replacement fails.
  const applyLayer = (agent, entry, spec) => {
    entry.dispose = suppressToolsChange(() => agent.ctx.tools.restrict(spec))
    entry.layer = spec
  }

  /**
   * Temporarily release a restriction layer, returning a callback that re-applies it
   * (or `null` when that entry owns no layer). The callback returns whether restoring
   * succeeded; the caller must invoke it if it could not install a replacement.
   */
  const releaseLayer = (agent, entry) => {
    const spec = entry.layer
    const dispose = entry.dispose
    if (!spec || typeof dispose !== 'function') return null
    entry.dispose = null
    entry.installed = false
    try { suppressToolsChange(() => dispose()) } catch { /* the layer is already gone */ }
    return () => {
      try {
        entry.dispose = suppressToolsChange(() => agent.ctx.tools.restrict(spec))
        entry.layer = spec
        entry.installed = true
        return true
      } catch (error) {
        entry.layer = null
        entry.installed = false
        reportFailure(`layer restore for ${agent.id}`, error)
        return false
      }
    }
  }

  const installPreExecuteDenyAll = (agent, entry) => {
    if (typeof agent.ctx?.on !== 'function') return false
    const disposer = agent.ctx.on('tools/pre-execute', async exec => ({
      kind: 'deny',
      reason: `dsh-pure policy (${presetId}) fail-closed lockdown denied tool "${String(exec?.name)}"`,
    }))
    entry.dispose = typeof disposer === 'function' ? disposer : null
    entry.kind = 'lockdown'
    entry.installed = true
    return true
  }

  const buildLockdownEntry = (agent, entry) => {
    try {
      applyLayer(agent, entry, { allow: [] })
      entry.kind = 'lockdown'
      entry.installed = true
      return
    } catch (restrictError) {
      ctx.logger?.warn?.(`dsh-pure policy (${presetId}) lockdown restrict failed for ${agent.id}, installing pre-execute deny-all guard: ${messageOf(restrictError)}`)
      if (!installPreExecuteDenyAll(agent, entry)) {
        const reason = `dsh-pure policy (${presetId}) could not lock down tools for ${agent.id}: ${messageOf(restrictError)}`
        ctx.logger?.warn?.(reason)
        throw new Error(reason)
      }
    }
  }

  const buildEntry = (agent, entry, inheritedDeny = [], replacing = null) => {
    try {
      applyLayer(agent, entry, { allow: restrictAllow })
      entry.kind = 'allow'
      entry.installed = true
    } catch (allowError) {
      installFallback(agent, entry, allowError, inheritedDeny, replacing)
    }
  }

  // Release the failed replacement and keep (or restore) the entry it was meant to
  // replace, so a failing install never leaves an agent without a restriction.
  const abandonReplacement = (agent, entry, replacing) => {
    drop(entry)
    if (!replacing) return
    if (replacing.installed) entries.set(agent, replacing)
    else drop(replacing)
  }

  /**
   * Install a restriction entry. `replacing` swaps an existing entry: the new
   * restriction is applied *before* the old one is released, because DSH
   * `tools.restrict()` layers intersect (and are removed by identity), so a
   * failing install can never leave the agent unrestricted. The one exception is
   * `installFallback`'s probe, which must run against an unfiltered `tools.getAll()`
   * and therefore releases the old layer first — restoring it if it still fails.
   */
  const install = (agent, inheritedDeny = [], { lockdown = false, replacing = null } = {}) => {
    if (installing.has(agent)) return
    if (entries.has(agent) && entries.get(agent) !== replacing) return
    installing.add(agent)
    const entry = makeEntry(agent)
    entries.set(agent, entry)
    live.add(entry)
    try {
      if (lockdown) {
        buildLockdownEntry(agent, entry)
      } else {
        buildEntry(agent, entry, inheritedDeny, replacing)
      }
      if (!entry.installed) {
        abandonReplacement(agent, entry, replacing)
        return
      }
      if (replacing) drop(replacing)
      registerScopeCleanup(agent)
    } catch (error) {
      abandonReplacement(agent, entry, replacing)
      throw error
    } finally {
      installing.delete(agent)
    }
  }

  const refreshIfNeeded = (agent, entry) => {
    if (entry.kind !== 'subset' && entry.kind !== 'deny' && entry.kind !== 'pre-execute-fallback') return
    // A fallback hook whose `ctx.on()` returned no disposer cannot be unregistered, so
    // retrying would stack one leaked hook per pass; leave that agent on its hook.
    if (entry.kind === 'pre-execute-fallback' && entry.dispose === null) return
    const prevDeny = [...entry.deny]
    install(agent, prevDeny, { replacing: entry })
  }

  /**
   * Apply one agent's governance mode: install the main allowlist, upgrade to a
   * fail-closed lockdown, or release the entry. Shared by `sync()` and
   * `agent/created` so a lockdown always replaces an existing allow entry
   * instead of being skipped when the entry is already present.
   */
  const governAgent = agent => {
    const mode = classifyGovernance(agent)
    if (mode === 'ignore') {
      if (entries.has(agent)) disposeFor(agent)
      return
    }
    const existing = entries.get(agent)
    if (mode === 'lockdown') {
      if (existing && existing.kind === 'lockdown') return
      install(agent, [], { lockdown: true, replacing: existing ?? null })
      return
    }
    if (!existing) {
      install(agent)
    } else if (existing.kind === 'lockdown') {
      install(agent, [], { replacing: existing })
    } else {
      refreshIfNeeded(agent, existing)
    }
  }

  const runSyncPass = () => {
    for (const entry of [...live]) {
      if (entry.ref.deref() === undefined) drop(entry)
    }
    const agents = getService(ctx, 'agents')
    if (agents === undefined) return
    const list = agents.list()
    const liveAgents = new Set(list)
    for (const agent of list) {
      if (installing.has(agent)) continue
      try {
        governAgent(agent)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure policy (${presetId}): sync failed for agent ${agent?.id}: ${messageOf(error)}`)
      }
    }
    for (const entry of [...live]) {
      const agent = entry.ref.deref()
      if (agent === undefined || (!liveAgents.has(agent) && !installing.has(agent))) {
        drop(entry)
      }
    }
  }

  const sync = () => {
    if (disposed) return
    pendingSync = true
    if (globalSyncing === 0) drainPending()
  }

  ctx.effect?.(() => () => {
    disposed = true
    runExclusive(() => {
      for (const entry of [...live]) drop(entry)
    }, error => reportFailure('plugin teardown', error))
  })

  ctx.on('agent/created', ({ agent }) => {
    if (disposed || agent === null || typeof agent !== 'object') return
    runExclusive(() => {
      if (disposed || installing.has(agent)) return
      governAgent(agent)
    }, error => reportFailure(`agent/created for ${agent?.id}`, error))
  })

  ctx.on('agent/disposed', ({ agent }) => {
    runExclusive(() => disposeFor(agent), error => reportFailure(`agent/disposed for ${agent?.id}`, error))
  })

  ctx.on('tools/change', () => {
    if (toolsChangeDepth > 0) return
    sync()
  })

  sync()
}
