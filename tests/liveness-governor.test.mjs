import test from 'node:test'
import assert from 'node:assert/strict'
import { createStateStore } from '../plugin/state-store.js'
import { createLivenessGovernor, computeErrorSignature } from '../plugin/liveness-governor.js'

function createMemoryStorage() {
  const map = new Map()
  return {
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) { map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

test('three-layer circuit breaker uses handle.dispose() when live handle exists', async () => {
  const storage = createMemoryStorage()
  const handles = new Map()
  let disposed = false
  handles.set('child-1', { dispose: async () => { disposed = true } })

  const services = new Map([['storage', storage]])
  const ctx = {
    get(k) { return services.get(k) },
    logger: { warn() {} },
  }
  const store = createStateStore(ctx, { activeHandles: handles })
  services.set('pureStateStore', store)
  await store.reserveSubagent({
    childId: 'child-1',
    parentSessionId: 'parent-1',
    role: 'dev',
    allowedTools: ['read', 'bash'],
    budget: { maxModelSteps: 5, maxToolCalls: 2, maxConsecutiveErrors: 3 },
  })

  const gov = createLivenessGovernor(ctx, { activeHandles: handles })
  const r1 = await gov.recordToolCall('child-1')
  assert.equal(r1.tripped, false)
  const r2 = await gov.recordToolCall('child-1')
  assert.equal(r2.tripped, false)
  const r3 = await gov.recordToolCall('child-1')
  assert.equal(r3.tripped, true)
  assert.equal(r3.action.method, 'handle.dispose')
  assert.equal(disposed, true)

  const rec = await store.getSubagent('child-1')
  assert.equal(rec.status, 'tripped')
})

test('cold recovery + plugin restart (no handle) uses interrupt() with ancestor first, then trusted user fallback', async () => {
  const storage = createMemoryStorage()
  const interruptCalls = []
  const parentAgent = { id: 'parent-live', session: { id: 'parent-live' } }
  let liveAgents = [parentAgent]

  const services = new Map([
    ['storage', storage],
    ['agents', { list: () => liveAgents }],
    ['subagents', { interrupt: async (childId, opts) => interruptCalls.push({ childId, opts }) }],
  ])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }

  // Empty activeHandles simulates plugin restart
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  await store.reserveSubagent({
    childId: 'child-restarted',
    parentSessionId: 'parent-live',
    role: 'dev',
    allowedTools: ['bash'],
    budget: { maxModelSteps: 1, maxToolCalls: 10, maxConsecutiveErrors: 3 },
  })

  const gov = createLivenessGovernor(ctx, { activeHandles: new Map() })

  // Attach scoped hooks to child agent
  let preExecHook = null
  const childAgent = {
    id: 'child-restarted',
    ctx: { on(ev, fn) { if (ev === 'tools/pre-execute') preExecHook = fn } },
  }
  gov.attachAgent(childAgent, await store.getSubagent('child-restarted'))

  // Step 1 ok, Step 2 trips breaker -> exact live ancestor authority
  assert.equal((await gov.recordModelStep('child-restarted')).tripped, false)
  const tripped = await gov.recordModelStep('child-restarted')
  assert.equal(tripped.tripped, true)
  assert.equal(tripped.action.method, 'interrupt:ancestor')
  assert.equal(interruptCalls[0].opts.authority.kind, 'ancestor')
  assert.equal(interruptCalls[0].opts.authority.agent, parentAgent)

  // Layer 3: child pre-execute synchronously denies all tools
  const preDecision = await preExecHook({ name: 'bash' }, async () => ({ kind: 'allow' }))
  assert.equal(preDecision.kind, 'deny')
  assert.match(preDecision.reason, /circuit breaker tripped/)

  // Now simulate ancestor offline -> Host trusted user operation fallback
  liveAgents = []
  await store.reserveSubagent({
    childId: 'child-no-ancestor',
    parentSessionId: 'parent-offline',
    role: 'scout',
    allowedTools: ['read'],
    budget: { maxModelSteps: 1, maxToolCalls: 10, maxConsecutiveErrors: 3 },
  })
  await gov.recordModelStep('child-no-ancestor')
  const tripped2 = await gov.recordModelStep('child-no-ancestor')
  assert.equal(tripped2.tripped, true)
  assert.equal(tripped2.action.method, 'interrupt:trusted_user')
  assert.deepEqual(interruptCalls[1].opts.authority, { kind: 'user', trusted: true })
})

test('3 consecutive identical tool errors trip breaker; different error resets streak', async () => {
  const storage = createMemoryStorage()
  const services = new Map([['storage', storage]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  await store.reserveSubagent({
    childId: 'child-err',
    parentSessionId: 'p1',
    role: 'dev',
    allowedTools: ['bash'],
    budget: { maxModelSteps: 20, maxToolCalls: 40, maxConsecutiveErrors: 3 },
  })

  const gov = createLivenessGovernor(ctx, { activeHandles: new Map() })
  const errA = { isError: true, exitCode: 1, error: { message: 'ENOENT: no such file /foo/bar' } }
  const errB = { isError: true, exitCode: 2, error: { message: 'SyntaxError: unexpected token' } }

  assert.equal((await gov.recordToolResult('child-err', 'bash', errA)).tripped, false)
  assert.equal((await gov.recordToolResult('child-err', 'bash', errA)).consecutiveErrors, 2)
  // Different error resets streak to 1
  const rDiff = await gov.recordToolResult('child-err', 'bash', errB)
  assert.equal(rDiff.tripped, false)
  assert.equal(rDiff.consecutiveErrors, 1)
  assert.equal((await gov.recordToolResult('child-err', 'bash', errB)).consecutiveErrors, 2)
  const rTrip = await gov.recordToolResult('child-err', 'bash', errB)
  assert.equal(rTrip.tripped, true)
  assert.equal((await store.getSubagent('child-err')).status, 'tripped')

  assert.equal(
    computeErrorSignature('bash', '1', '  hello   world  '),
    computeErrorSignature('bash', '1', 'hello world'),
  )
})
