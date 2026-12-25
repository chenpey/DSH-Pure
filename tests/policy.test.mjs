import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyPolicy, normalizeConfig, OWN_TOOLS } from '../plugin/policy.js'

test('policy normalizeConfig forbids generic subagent and run_code', () => {
  assert.throws(
    () => normalizeConfig({ presetId: 'dsh-pure', allow: ['read', 'subagent'] }),
    /forbidden tool "subagent"/,
  )
  assert.throws(
    () => normalizeConfig({ presetId: 'dsh-pure', allow: ['read', 'run_code'] }),
    /forbidden tool "run_code"/,
  )
  assert.ok(!OWN_TOOLS.includes('subagent'))
  assert.ok(OWN_TOOLS.includes('delegate_dev'))
  assert.ok(OWN_TOOLS.includes('pure_get_config'))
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
      if (name === 'agentPresets') return { composedPreset: () => 'dsh-pure' }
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

  applyPolicy(ctx, { presetId: 'dsh-pure', allow: [...OWN_TOOLS, 'cua_run_code'] })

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
      if (name === 'agentPresets') return { composedPreset: () => 'dsh-pure' }
      if (name === 'agents') return { list: () => [agentDeny, agentFailAll] }
      return undefined
    },
    on() {},
    effect() {},
    logger: { warn() {} },
  }

  applyPolicy(ctx, { presetId: 'dsh-pure', allow: [...OWN_TOOLS, 'cua_run_code'] })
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
      if (name === 'agentPresets') return { composedPreset: () => 'dsh-pure' }
      if (name === 'agents') return { list: () => [agent] }
      return undefined
    },
    on() {},
    effect() {},
    logger: { warn: msg => warnings.push(String(msg)) },
  }
  applyPolicy(ctx, { presetId: 'dsh-pure', allow: [...OWN_TOOLS, 'cua_run_code'] })
  assert.ok(warnings.some(w => /could not restrict tools or install pre-execute fail-closed guard/.test(w)), 'failure must be surfaced')
})
