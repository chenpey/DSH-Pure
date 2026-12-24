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
