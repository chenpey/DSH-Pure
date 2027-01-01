import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as applyPolicy, normalizeConfig, OWN_TOOLS } from '../plugin/policy.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('policy normalizeConfig forbids generic subagent and run_code', () => {
  assert.throws(
    () => normalizeConfig({ presetId: 'easydev', allow: ['read', 'subagent'] }),
    /forbidden tool "subagent"/,
  )
  assert.throws(
    () => normalizeConfig({ presetId: 'easydev', allow: ['read', 'run_code'] }),
    /forbidden tool "run_code"/,
  )
  assert.ok(!OWN_TOOLS.includes('subagent'))
  assert.ok(OWN_TOOLS.includes('delegate_dev'))
  assert.ok(OWN_TOOLS.includes('easydev_get_config'))
})

test('policy restricts main sessions and user fork roots, but skips managed subagents', () => {
  const listeners = new Map()
  const restricted = new Map()

  const makeAgent = (id, events = [], header = {}) => ({
    id,
    session: { id, events, header },
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: spec => {
          restricted.set(id, spec)
          return () => restricted.delete(id)
        },
      },
    },
  })

  const mainAgent = makeAgent('main-1')
  const childAgent = makeAgent('child-1', [{ type: 'subagent/descriptor', descriptor: { childId: 'child-1' } }])
  const forkRoot = makeAgent(
    'fork-1',
    [{ type: 'subagent/descriptor', descriptor: { childId: 'old-child' } }],
    { userForkRoot: { verified: true, isIndependentRoot: true } },
  )

  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [mainAgent, childAgent, forkRoot] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })

  assert.ok(restricted.has('main-1'), 'main session should be restricted by policy')
  assert.ok(restricted.has('fork-1'), 'verified user fork root should be governed as main session')
  assert.ok(!restricted.has('child-1'), 'managed subagent must be left to role-delegation.js')
})

test('policy deny fallback denies run_code/subagent and total restrict failure falls back to pre-execute deny', async () => {
  const preHooks = []
  let lastDenySpec = null
  let visibleTools = [...OWN_TOOLS, 'run_code', 'subagent']

  const makeAgent = (id, failAllRestrict) => ({
    id,
    session: { id, events: [], header: {} },
    ctx: {
      effect: () => {},
      on: (ev, fn) => { if (ev === 'tools/pre-execute') preHooks.push(fn) },
      tools: {
        getAll: () => visibleTools.map(name => ({ name })),
        restrict: spec => {
          if (failAllRestrict || spec.allow) throw new Error('restrict unsupported')
          lastDenySpec = spec.deny
          return () => {}
        },
      },
    },
  })

  const agentDeny = makeAgent('agent-deny', false)
  const agentFailAll = makeAgent('agent-fail-all', true)
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [agentDeny, agentFailAll] }
      return undefined
    },
    on() {},
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.ok(Array.isArray(lastDenySpec) && lastDenySpec.includes('run_code'), 'deny fallback must deny run_code')
  assert.ok(lastDenySpec.includes('subagent'), 'deny fallback must deny subagent')

  assert.equal(preHooks.length, 1, 'total restrict failure must install pre-execute fail-closed guard')
  const blocked = await preHooks[0]({ name: 'subagent' }, async () => ({ kind: 'allow' }))
  assert.equal(blocked.kind, 'deny')
})


test('policy fails loudly (not silently) when restrict fails and agent.ctx.on is unavailable', () => {
  const warnings = []
  const agent = {
    id: 'agent-no-hooks',
    session: { id: 'agent-no-hooks', events: [], header: {} },
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: () => { throw new Error('restrict unsupported') },
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on() {},
    effect() {},
    logger: { warn: msg => warnings.push(String(msg)) },
  }
  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.ok(warnings.some(w => /could not restrict tools or install pre-execute fail-closed guard/.test(w)), 'failure must be surfaced')
})

test('policy fails closed with deny-all lockdown when composedPreset or classifySession throws', async () => {
  const listeners = new Map()
  const restricted = new Map()
  const preHooks = new Map()
  const warnings = []

  const makeAgent = (id, { throwingSession = false, failRestrict = false } = {}) => ({
    id,
    session: throwingSession
      ? { get events() { throw new Error('corrupt session events') } }
      : { id, events: [], header: {} },
    ctx: {
      effect: () => {},
      on: (ev, fn) => { if (ev === 'tools/pre-execute') preHooks.set(id, fn) },
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: spec => {
          if (failRestrict) throw new Error('restrict unsupported')
          restricted.set(id, spec)
          return () => restricted.delete(id)
        },
      },
    },
  })

  const syncCorrupt = makeAgent('sync-corrupt', { throwingSession: true })
  const createdCorrupt = makeAgent('created-corrupt', { throwingSession: true, failRestrict: true })
  const presetThrowAgent = makeAgent('preset-throw')

  let throwPreset = false
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          composedPreset: agentCtx => {
            if (throwPreset || agentCtx === presetThrowAgent.ctx) throw new Error('preset probe error')
            return 'easydev'
          },
        }
      }
      if (name === 'agents') return { list: () => [syncCorrupt, presetThrowAgent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn: msg => warnings.push(String(msg)) },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.deepEqual(restricted.get('sync-corrupt'), { allow: [] }, 'sync must lock down agent when classifySession throws')
  assert.deepEqual(restricted.get('preset-throw'), { allow: [] }, 'sync must lock down agent when composedPreset throws')

  // agent/created with throwing classification and unavailable restrict must fall back to deny-all pre-execute hook.
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent: createdCorrupt })
  assert.ok(preHooks.has('created-corrupt'), 'agent/created must install deny-all pre-execute fallback when restrict fails')
  const denied = await preHooks.get('created-corrupt')({ name: 'read' }, async () => ({ kind: 'allow' }))
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /lockdown/u)
  assert.ok(warnings.length >= 2)
})

test('agent/created upgrades an existing allow entry to a fail-closed lockdown', () => {
  const listeners = new Map()
  // Restrictions are layered and removed by identity (DSH `tools.restrict()`), so the
  // fake keeps a layer stack instead of a single last-write-wins slot.
  const layers = []
  const latest = () => layers.at(-1)
  const agent = {
    id: 'upgrade-1',
    session: { id: 'upgrade-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      on() {},
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: spec => {
          layers.push(spec)
          return () => {
            const index = layers.indexOf(spec)
            if (index !== -1) layers.splice(index, 1)
          }
        },
      },
    },
  }
  let presetProbeFails = false
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          composedPreset: () => {
            if (presetProbeFails) throw new Error('preset probe error')
            return 'easydev'
          },
        }
      }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.deepEqual(layers, [{ allow: [...OWN_TOOLS] }])

  // The entry already exists, so `agent/created` must still replace it with the
  // deny-all lockdown instead of skipping the fail-closed upgrade.
  presetProbeFails = true
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent })
  assert.deepEqual(layers, [{ allow: [] }], 'agent/created must lock down an already-governed agent')
  assert.deepEqual(latest(), { allow: [] })
})

test('a failing replacement install keeps the previous restriction instead of dropping it', () => {
  const listeners = new Map()
  const restricted = new Map()
  let restrictFails = false
  const agent = {
    id: 'replace-fail-1',
    session: { id: 'replace-fail-1', events: [], header: {} },
    // No `ctx.on`: a failed lockdown has no pre-execute deny-all fallback either.
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: spec => {
          if (restrictFails) throw new Error('restrict unsupported')
          restricted.set('replace-fail-1', spec)
          return () => restricted.delete('replace-fail-1')
        },
      },
    },
  }
  let presetProbeFails = false
  const warnings = []
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          composedPreset: () => {
            if (presetProbeFails) throw new Error('preset probe error')
            return 'easydev'
          },
        }
      }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn: msg => warnings.push(String(msg)) },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.deepEqual(restricted.get('replace-fail-1'), { allow: [...OWN_TOOLS] })

  // The lockdown install fails; the previous allowlist entry must survive.
  restrictFails = true
  presetProbeFails = true
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent })
  assert.deepEqual(
    restricted.get('replace-fail-1'),
    { allow: [...OWN_TOOLS] },
    'a failed lockdown replacement must not release the previous restriction',
  )
  assert.ok(warnings.some(w => /could not lock down tools/u.test(w)))
})

test('fallback probe sees tools past the layer being replaced (lockdown -> allowlist)', () => {
  const listeners = new Map()
  // Faithful `tools.restrict()` fake: layers intersect for `getAll`, are removed by
  // identity, and an unknown tool name in `allow` throws like the real service.
  const layers = []
  const knownTools = [...OWN_TOOLS]
  const KNOWN = new Set(knownTools)
  const agent = {
    id: 'probe-1',
    session: { id: 'probe-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      on() {},
      tools: {
        getAll: () => knownTools
          .filter(name => layers.every(layer => (
            (!layer.allow || layer.allow.includes(name)) && !(layer.deny ?? []).includes(name)
          )))
          .map(name => ({ name })),
        restrict: spec => {
          const unknown = (spec.allow ?? []).filter(name => !KNOWN.has(name))
          if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tools ${unknown.join(', ')}`)
          layers.push(spec)
          return () => {
            const index = layers.indexOf(spec)
            if (index !== -1) layers.splice(index, 1)
          }
        },
      },
    },
  }
  let presetProbeFails = false
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          composedPreset: () => {
            if (presetProbeFails) throw new Error('preset probe error')
            return 'easydev'
          },
        }
      }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  // `not_a_tool` is in the allowlist config but not offered by this scope, so the
  // direct `restrict({ allow: restrictAllow })` attempt throws and the fallback runs.
  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'not_a_tool', 'cua_run_code'] })
  assert.deepEqual(layers, [{ allow: [...OWN_TOOLS] }], 'fallback must narrow to the offered tools only')

  // Fail closed, then recover: coming back from `allow: []` must not leave the probe
  // and the resulting allowlist filtered by the layer that is being replaced.
  presetProbeFails = true
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent })
  assert.deepEqual(layers, [{ allow: [] }])

  presetProbeFails = false
  for (const fn of listeners.get('tools/change') ?? []) fn()
  assert.deepEqual(layers, [{ allow: [...OWN_TOOLS] }], 'lockdown -> allowlist must restore the offered allowlist')
})

test('replacing a pre-execute lockdown entry releases its hook instead of leaking it', () => {
  const listeners = new Map()
  const layers = []
  const hooks = []
  const knownTools = [...OWN_TOOLS]
  const KNOWN = new Set(knownTools)
  const agent = {
    id: 'hook-1',
    session: { id: 'hook-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      on: (event, fn) => {
        if (event !== 'tools/pre-execute') return undefined
        const hook = { fn, disposed: false }
        hooks.push(hook)
        return () => { hook.disposed = true }
      },
      tools: {
        getAll: () => knownTools
          .filter(name => layers.every(layer => (!layer.allow || layer.allow.includes(name)) && !(layer.deny ?? []).includes(name)))
          .map(name => ({ name })),
        restrict: spec => {
          const allow = spec.allow ?? []
          if (allow.length === 0) throw new Error('empty allowlist unsupported')
          const unknown = allow.filter(name => !KNOWN.has(name))
          if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tools ${unknown.join(', ')}`)
          layers.push(spec)
          return () => {
            const index = layers.indexOf(spec)
            if (index !== -1) layers.splice(index, 1)
          }
        },
      },
    },
  }
  let presetProbeFails = false
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          composedPreset: () => {
            if (presetProbeFails) throw new Error('preset probe error')
            return 'easydev'
          },
        }
      }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'not_a_tool', 'cua_run_code'] })
  assert.deepEqual(layers, [{ allow: [...OWN_TOOLS] }])

  // Lockdown falls back to a `tools/pre-execute` deny-all hook (restrict({ allow: [] }) throws).
  presetProbeFails = true
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent })
  assert.equal(hooks.length, 1)
  assert.equal(hooks[0].disposed, false)

  // The hook owns no restriction layer, so releasing it for the probe must keep its
  // disposer intact and the replacement must dispose of it.
  presetProbeFails = false
  for (const fn of listeners.get('tools/change') ?? []) fn()
  assert.equal(hooks[0].disposed, true, 'the pre-execute deny-all hook must be released with its entry')
  assert.deepEqual(layers, [{ allow: [...OWN_TOOLS] }])
})

test('a failed layer restore drops the stale entry, warns, and retries on a later sync', () => {
  const listeners = new Map()
  const layers = []
  const warnings = []
  let failRestrict = false
  let restrictCalls = 0
  const visibleTools = [...OWN_TOOLS, 'run_code', 'subagent']
  const agent = {
    id: 'layer-fail-1',
    session: { id: 'layer-fail-1', events: [], header: {} },
    // No `ctx.on`: when probes and restore all fail there is no fallback guard.
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => visibleTools
          .filter(name => layers.every(layer => (!layer.allow || layer.allow.includes(name)) && !(layer.deny ?? []).includes(name)))
          .map(name => ({ name })),
        restrict: spec => {
          restrictCalls++
          if (failRestrict) throw new Error('restrict temporarily unavailable')
          if (spec.allow?.includes('missing_tool')) throw new Error('unknown tool missing_tool')
          layers.push(spec)
          return () => {
            const index = layers.indexOf(spec)
            if (index !== -1) layers.splice(index, 1)
          }
        },
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn: msg => warnings.push(String(msg)) },
  }
  const emitToolsChange = () => {
    for (const fn of listeners.get('tools/change') ?? []) fn()
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'missing_tool', 'cua_run_code'] })
  assert.equal(layers.length, 1, 'initial narrowed fallback layer must be installed')

  // Subset refresh releases the old layer for the probe; allow probe, deny probe
  // and the restore itself all fail.
  failRestrict = true
  emitToolsChange()
  assert.equal(layers.length, 0, 'failed restore leaves no active layer behind')
  const callsAfterFailure = restrictCalls

  // Still failing: the dead entry must not be treated as an installed subset or skipped.
  emitToolsChange()
  assert.ok(restrictCalls > callsAfterFailure, 'a later sync must retry restrict instead of reusing the dead entry')

  failRestrict = false
  emitToolsChange()
  assert.deepEqual(layers, [{ allow: [...OWN_TOOLS] }], 'a later sync must reinstall a real restriction')
  assert.ok(
    warnings.some(w => w.includes(agent.id) && /restore/u.test(w)),
    'restore failure must log a warning naming the agent',
  )
})

test('self-caused tools/change events from restrict and dispose do not start extra sync passes', () => {
  const listeners = new Map()
  const layers = []
  let restrictCalls = 0
  const agent = {
    id: 'self-change-1',
    session: { id: 'self-change-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: spec => {
          restrictCalls++
          for (const fn of listeners.get('tools/change') ?? []) fn()
          if (spec.allow?.includes('missing_tool')) throw new Error('unknown tool missing_tool')
          layers.push(spec)
          return () => {
            for (const fn of listeners.get('tools/change') ?? []) fn()
            const index = layers.indexOf(spec)
            if (index !== -1) layers.splice(index, 1)
          }
        },
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'missing_tool', 'cua_run_code'] })
  assert.ok(restrictCalls <= 4, `initial sync must not chase self-caused tools/change (got ${restrictCalls} restrict calls)`)
  const afterInitial = restrictCalls

  for (const fn of listeners.get('tools/change') ?? []) fn()
  assert.ok(restrictCalls - afterInitial <= 6, 'an external tools/change must run a bounded pass despite self-caused events')
  assert.equal(layers.length, 1)
})

test('an external tools/change raised inside a queued non-sync task is drained when idle', () => {
  const listeners = new Map()
  let listCalls = 0
  let emitDuringPreset = false
  const agent = {
    id: 'queued-change-1',
    session: { id: 'queued-change-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: () => () => {},
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          composedPreset: () => {
            if (emitDuringPreset) {
              emitDuringPreset = false
              for (const fn of listeners.get('tools/change') ?? []) fn()
            }
            return 'easydev'
          },
        }
      }
      if (name === 'agents') {
        return {
          list: () => {
            listCalls++
            return [agent]
          },
        }
      }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  const afterInitial = listCalls
  emitDuringPreset = true
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent })
  assert.ok(listCalls > afterInitial, 'pending sync requested inside agent/created must run once the frame drains')
})

test('deny fallback matches the configured allowlist for cua_run_code', () => {
  const denySpecs = []
  const makeCtx = agent => ({
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on() {},
    effect() {},
    logger: { warn() {} },
  })
  const makeAgent = id => ({
    id,
    session: { id, events: [], header: {} },
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => [...OWN_TOOLS, 'cua_run_code', 'run_code', 'subagent'].map(name => ({ name })),
        restrict: spec => {
          if (spec.allow) throw new Error('allow unsupported')
          denySpecs.push(spec.deny)
          return () => {}
        },
      },
    },
  })

  applyPolicy(makeCtx(makeAgent('default-allow')), { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.equal(denySpecs.length, 1)
  assert.ok(!denySpecs[0].includes('cua_run_code'), 'default allowlist permits cua_run_code')

  applyPolicy(makeCtx(makeAgent('custom-deny')), { presetId: 'easydev', allow: [...OWN_TOOLS] })
  assert.equal(denySpecs.length, 2)
  assert.ok(denySpecs[1].includes('cua_run_code'), 'deny fallback must deny cua_run_code when absent from allow')
})

test('cua_run_code dual contract: tools.restrict({allow}) drops it while the pre-execute fallback follows the configured allow', async () => {
  // Main path: the host CUA tool never enters tools.restrict({allow}).
  const layers = []
  const restrictAgent = {
    id: 'cua-restrict-1',
    session: { id: 'cua-restrict-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      on: () => {},
      tools: {
        getAll: () => [...OWN_TOOLS, 'cua_run_code'].map(name => ({ name })),
        restrict: spec => {
          layers.push(spec)
          return () => {}
        },
      },
    },
  }
  applyPolicy({
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [restrictAgent] }
      return undefined
    },
    on() {},
    effect() {},
    logger: { warn() {} },
  }, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.deepEqual(layers, [{ allow: [...OWN_TOOLS] }], 'tools.restrict({allow}) must filter out cua_run_code')

  // Pre-execute fallback: filters on the configured allow directly.
  const fallbackHook = allow => {
    const hooks = []
    const agent = {
      id: 'cua-fallback-1',
      session: { id: 'cua-fallback-1', events: [], header: {} },
      ctx: {
        effect: () => {},
        on: (event, fn) => {
          if (event === 'tools/pre-execute') hooks.push(fn)
          return () => {}
        },
        tools: {
          getAll: () => [...OWN_TOOLS, 'cua_run_code', 'run_code'].map(name => ({ name })),
          restrict: () => { throw new Error('restrict unavailable') },
        },
      },
    }
    applyPolicy({
      get(name) {
        if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
        if (name === 'agents') return { list: () => [agent] }
        return undefined
      },
      on() {},
      effect() {},
      logger: { warn() {} },
    }, { presetId: 'easydev', allow })
    assert.equal(hooks.length, 1, 'restrict failure must install exactly one pre-execute fallback hook')
    return hooks[0]
  }
  const next = async () => ({ kind: 'allow' })
  const allowedHook = fallbackHook([...OWN_TOOLS, 'cua_run_code'])
  assert.equal((await allowedHook({ name: 'cua_run_code' }, next)).kind, 'allow', 'configured allow must pass cua_run_code through the fallback')
  assert.equal((await allowedHook({ name: 'easydev_todo' }, next)).kind, 'allow')
  assert.equal((await allowedHook({ name: 'run_code' }, next)).kind, 'deny')
  const deniedHook = fallbackHook([...OWN_TOOLS])
  const denied = await deniedHook({ name: 'cua_run_code' }, next)
  assert.equal(denied.kind, 'deny', 'cua_run_code absent from allow must be denied by the fallback')
  assert.match(denied.reason, /cua_run_code/u)
  assert.equal((await deniedHook({ name: 'easydev_todo' }, next)).kind, 'allow')
})

test('pre-execute fallback retries restrict on tools/change without stacking hooks and recovers', () => {
  const listeners = new Map()
  const layers = []
  const hooks = []
  let failRestrict = true
  let restrictCalls = 0
  const activeHooks = () => hooks.filter(h => !h.disposed)
  const agent = {
    id: 'fallback-retry-1',
    session: { id: 'fallback-retry-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      on: (event, fn) => {
        if (event !== 'tools/pre-execute') return undefined
        const hook = { fn, disposed: false }
        hooks.push(hook)
        return () => { hook.disposed = true }
      },
      tools: {
        getAll: () => [...OWN_TOOLS, 'run_code'].map(name => ({ name })),
        restrict: spec => {
          restrictCalls++
          if (failRestrict) throw new Error('restrict temporarily unavailable')
          layers.push(spec)
          return () => {
            const index = layers.indexOf(spec)
            if (index !== -1) layers.splice(index, 1)
          }
        },
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.equal(activeHooks().length, 1, 'initial restrict failure must install one pre-execute fallback hook')
  assert.deepEqual(layers, [])

  for (let pass = 0; pass < 3; pass++) {
    const before = restrictCalls
    for (const fn of listeners.get('tools/change') ?? []) fn()
    assert.ok(restrictCalls > before, `failing tools/change pass ${pass + 1} must retry tools.restrict()`)
    assert.equal(activeHooks().length, 1, `failing pass ${pass + 1} must not stack pre-execute hooks`)
  }

  failRestrict = false
  const beforeRecovery = restrictCalls
  for (const fn of listeners.get('tools/change') ?? []) fn()
  assert.ok(restrictCalls > beforeRecovery, 'recovery pass must retry tools.restrict()')
  assert.equal(activeHooks().length, 0, 'recovered entry must release the pre-execute fallback hook')
  assert.equal(layers.length, 1)
  assert.deepEqual(layers[0].allow, [...OWN_TOOLS], 'recovered entry must narrow tools via an allow/subset layer')
})

test('a pre-execute fallback whose ctx.on returns no disposer is not retried on tools/change', () => {
  const listeners = new Map()
  let restrictCalls = 0
  let hookRegistrations = 0
  const agent = {
    id: 'fallback-void-disposer-1',
    session: { id: 'fallback-void-disposer-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      on: event => {
        if (event === 'tools/pre-execute') hookRegistrations++
        return undefined
      },
      tools: {
        getAll: () => [...OWN_TOOLS].map(name => ({ name })),
        restrict: () => {
          restrictCalls++
          throw new Error('restrict permanently unavailable')
        },
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.equal(hookRegistrations, 1, 'initial restrict failure installs one fallback hook')
  const callsAfterInitialSync = restrictCalls
  assert.ok(callsAfterInitialSync > 0, 'initial sync probes tools.restrict()')

  for (let pass = 0; pass < 3; pass++) {
    for (const fn of listeners.get('tools/change') ?? []) fn()
  }
  // An undisposable hook cannot be released safely, so the retry must be skipped.
  assert.equal(hookRegistrations, 1, 'an undisposable fallback hook must never be stacked')
  assert.equal(restrictCalls, callsAfterInitialSync, 'no restrict retry while the fallback hook cannot be released')
})

test('policy warns when the sync budget is exhausted with external tools/change still pending', () => {
  const listeners = new Map()
  const warnings = []
  let listCalls = 0
  let emitExternal = false
  const agent = {
    id: 'budget-change-1',
    session: { id: 'budget-change-1', events: [], header: {} },
    ctx: {
      effect: () => {},
      tools: {
        getAll: () => OWN_TOOLS.map(name => ({ name })),
        restrict: () => () => {},
      },
    },
  }
  const emitToolsChange = () => {
    for (const fn of listeners.get('tools/change') ?? []) fn()
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'easydev' }
      if (name === 'agents') {
        return {
          list: () => {
            listCalls++
            if (emitExternal) emitToolsChange()
            return [agent]
          },
        }
      }
      return undefined
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    effect() {},
    logger: { warn: msg => warnings.push(String(msg)) },
  }

  applyPolicy(ctx, { presetId: 'easydev', allow: [...OWN_TOOLS, 'cua_run_code'] })
  const afterInitial = listCalls
  emitExternal = true
  emitToolsChange()

  assert.equal(listCalls - afterInitial, 32, 'drain must stop after 32 sync passes')
  assert.ok(
    warnings.some(w => /sync budget exhausted/.test(w) && /defer/.test(w)),
    `expected a deferred-sync warning when sync budget is exhausted, got: ${JSON.stringify(warnings)}`,
  )
})

test('cordis.patch.yml tool-policy allowlist stays aligned with OWN_TOOLS + cua_run_code (R-G)', () => {
  const yml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const match = yml.match(/id:\s*tool-policy[\s\S]*?allow:\n((?:\s+-\s+[a-z0-9_]+\n)+)/u)
  assert.ok(match, 'tool-policy allow block must exist in cordis.patch.yml')
  const patchAllow = match[1]
    .trim()
    .split('\n')
    .map(line => line.replace(/^\s*-\s+/u, '').trim())
  assert.deepEqual(patchAllow, [...OWN_TOOLS, 'cua_run_code'])

  // Every preset-scoped service provided via ctx.provide() must be declared in easydev-runtime.isolate.
  const isoMatch = yml.match(/id:\s*easydev-runtime[\s\S]*?isolate:\n((?:\s+[A-Za-z0-9_]+:\s*true\n)+)/u)
  assert.ok(isoMatch, 'easydev-runtime isolate block must exist in cordis.patch.yml')
  const isolated = new Set(
    isoMatch[1]
      .trim()
      .split('\n')
      .map(line => line.trim().split(':')[0]),
  )
  for (const svc of ['easydevStateStore', 'easydevService', 'easydevRoleDelegation', 'easydevAuditLog']) {
    assert.ok(isolated.has(svc), `preset service "${svc}" must be isolated in cordis.patch.yml`)
  }
})
