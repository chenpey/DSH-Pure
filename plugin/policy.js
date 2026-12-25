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
  'pure_get_config', 'pureagy_wait', 'pureagy_cancel',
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

  const drainPending = () => {
    if (drainingPending) return
    drainingPending = true
    try {
      while (globalSyncing === 0 && pendingGlobalTasks.length > 0) {
        const { task, fail } = pendingGlobalTasks.shift()
        runGlobal(task, fail)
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
  // cua_run_code is a host-level CUA tool: excluded from tools.restrict({allow}) but
  // intentionally permitted in deny/pre-execute fallbacks (consistent with the design allowlist).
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

  const entries = new WeakMap()
  const live = new Set()
  const scopeCleanups = new WeakSet()
  const installing = new Set()
  let disposed = false

  const drop = entry => {
    if (entry.removed) return
    entry.removed = true
    live.delete(entry)
    const agent = entry.ref.deref()
    if (agent !== undefined && entries.get(agent) === entry) entries.delete(agent)
    const dispose = entry.dispose
    entry.dispose = null
    if (typeof dispose === 'function') {
      try { dispose() } catch {}
    }
  }

  const disposeFor = agent => {
    const entry = entries.get(agent)
    if (entry !== undefined) drop(entry)
  }

  /**
   * Apply main-session allowlist only to main sessions (and verified user fork
   * root sessions). Managed subagents are governed by `role-delegation.js`.
   */
  const shouldGovernAgent = agent => {
    if (presets.composedPreset(agent.ctx) !== presetId) return false
    const kind = classifySession(agent).kind
    return kind === 'main' || kind === 'user_fork_root'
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
    // `cua_run_code` is a host-level CUA tool that is permitted in the main allowlist
    // (see SpecDesign.md §4: CUA read-through is closed by disabling ui-cua or a
    // separate profile). It is intentionally allowed here to match the deny path.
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

  const installFallback = (agent, entry, allowError, inheritedDeny = []) => {
    let lastError = allowError
    try {
      const visible = agent.ctx.tools.getAll(agent).map(tool => tool.name)
      const ownVisible = restrictAllow.filter(name => visible.includes(name))
      try {
        entry.dispose = agent.ctx.tools.restrict({ allow: ownVisible })
        entry.kind = ownVisible.length === restrictAllow.length ? 'allow' : 'subset'
        entry.installed = true
        return
      } catch (error) {
        lastError = error
      }
      const nonOwn = [...new Set([
        ...inheritedDeny,
        ...FORBIDDEN_TOOLS,
        ...visible.filter(name => name !== CUA_HOST_TOOL && !allow.includes(name)),
      ])]
      if (nonOwn.length > 0) {
        try {
          entry.dispose = agent.ctx.tools.restrict({ deny: nonOwn })
          entry.deny = nonOwn
          entry.kind = 'deny'
          entry.installed = true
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
  }

  const makeEntry = agent => ({
    ref: new WeakRef(agent),
    kind: 'pending',
    installed: false,
    removed: false,
    dispose: null,
    deny: [],
  })

  const buildEntry = (agent, entry, inheritedDeny = []) => {
    try {
      entry.dispose = agent.ctx.tools.restrict({ allow: restrictAllow })
      entry.kind = 'allow'
      entry.installed = true
    } catch (allowError) {
      installFallback(agent, entry, allowError, inheritedDeny)
    }
  }

  const install = (agent, inheritedDeny = []) => {
    if (installing.has(agent) || entries.has(agent)) return
    installing.add(agent)
    const entry = makeEntry(agent)
    entries.set(agent, entry)
    live.add(entry)
    try {
      buildEntry(agent, entry, inheritedDeny)
      if (!entry.installed) {
        drop(entry)
        return
      }
      registerScopeCleanup(agent)
    } catch (error) {
      drop(entry)
      throw error
    } finally {
      installing.delete(agent)
    }
  }

  const refreshIfNeeded = (agent, entry) => {
    if (entry.kind !== 'subset' && entry.kind !== 'deny') return
    const prevDeny = [...entry.deny]
    drop(entry)
    install(agent, prevDeny)
  }

  let pendingSync = false
  const sync = () => {
    if (disposed) return
    if (globalSyncing > 0) {
      pendingSync = true
      return
    }
    runGlobal(() => {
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
          if (!shouldGovernAgent(agent)) {
            if (entries.has(agent)) disposeFor(agent)
            continue
          }
          const existing = entries.get(agent)
          if (!existing) {
            install(agent)
          } else {
            refreshIfNeeded(agent, existing)
          }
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
    }, error => reportFailure('sync', error))
    if (pendingSync) {
      pendingSync = false
      sync()
    }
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
      if (disposed || !shouldGovernAgent(agent)) return
      if (entries.has(agent) || installing.has(agent)) return
      install(agent)
    }, error => reportFailure(`agent/created for ${agent?.id}`, error))
  })

  ctx.on('agent/disposed', ({ agent }) => {
    runExclusive(() => disposeFor(agent), error => reportFailure(`agent/disposed for ${agent?.id}`, error))
  })

  ctx.on('tools/change', () => {
    sync()
  })

  sync()
}
