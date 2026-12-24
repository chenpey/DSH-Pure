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
    ['subagents', { interrupt: (childId, authority) => interruptCalls.push({ childId, authority }) }],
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
  assert.equal(interruptCalls[0].authority.kind, 'ancestor')
  assert.equal(interruptCalls[0].authority.agent, parentAgent)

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
  assert.deepEqual(interruptCalls[1].authority, { kind: 'user' })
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

test('concurrent tool calls do not lose increments or overwrite latched tripped status', async () => {
  const storage = createMemoryStorage()
  const services = new Map([['storage', storage]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  await store.reserveSubagent({
    childId: 'child-race',
    parentSessionId: 'p1',
    role: 'dev',
    allowedTools: ['bash'],
    budget: { maxModelSteps: 10, maxToolCalls: 3, maxConsecutiveErrors: 3 },
  })

  const gov = createLivenessGovernor(ctx, { activeHandles: new Map() })
  const results = await Promise.all([
    gov.recordToolCall('child-race'),
    gov.recordToolCall('child-race'),
    gov.recordToolCall('child-race'),
    gov.recordToolCall('child-race'),
    gov.recordToolCall('child-race'),
  ])
  assert.ok(results.some(r => r.tripped === true))
  const finalRec = await store.getSubagent('child-race')
  assert.equal(finalRec.status, 'tripped')
  assert.ok(finalRec.tripReason)
})

test('handle.dispose() failure falls back to subagents.interrupt() and post-execute block counts as error', async () => {
  const storage = createMemoryStorage()
  const interruptCalls = []
  const handles = new Map([
    ['child-fb', { dispose: async () => { throw new Error('dispose boom') } }],
  ])
  const services = new Map([
    ['storage', storage],
    ['agents', { list: () => [] }],
    ['subagents', { interrupt: (childId, authority) => interruptCalls.push({ childId, authority }) }],
  ])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx, { activeHandles: handles })
  services.set('pureStateStore', store)
  await store.reserveSubagent({
    childId: 'child-fb',
    parentSessionId: 'p1',
    role: 'dev',
    allowedTools: ['bash'],
    budget: { maxModelSteps: 10, maxToolCalls: 10, maxConsecutiveErrors: 2 },
  })

  const gov = createLivenessGovernor(ctx, { activeHandles: handles })
  let postExecHook = null
  gov.attachAgent({
    id: 'child-fb',
    ctx: { on(ev, fn) { if (ev === 'tools/post-execute') postExecHook = fn } },
  }, await store.getSubagent('child-fb'))

  await postExecHook(
    { name: 'bash' },
    { isError: false },
    async () => ({ kind: 'block', feedback: [{ text: 'blocked by guard' }], info: { code: 'RESULT_WITHHELD' } }),
  )
  await postExecHook(
    { name: 'bash' },
    { isError: false },
    async () => ({ kind: 'block', feedback: [{ text: 'blocked by guard' }], info: { code: 'RESULT_WITHHELD' } }),
  )

  const rec = await store.getSubagent('child-fb')
  assert.equal(rec.status, 'tripped')
  assert.equal(interruptCalls.length, 1)
  assert.equal(interruptCalls[0].childId, 'child-fb')
})

test('state-store withKeyLock write failure rejects caller without emitting unhandledRejection', async () => {
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  try {
    const failingStorage = {
      domain() { return this },
      async get() { return undefined },
      async set() { throw new Error('storage write failed') },
      async delete() {},
      async keys() { return [] },
    }
    const ctx = { get: k => (k === 'storage' ? failingStorage : undefined), logger: { warn() {} } }
    const store = createStateStore(ctx, { activeHandles: new Map() })
    await assert.rejects(
      () => store.reserveSubagent({ childId: 'child-fail', parentSessionId: 'p1', role: 'dev', allowedTools: ['read'] }),
      /storage write failed/,
    )
    await new Promise(r => setTimeout(r, 20))
    assert.equal(unhandled.length, 0, 'withKeyLock cleanup must not produce unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})


test('recordToolResult fail-closes on missing record and backfills trippedCache for latched tripped records', async () => {
  const storage = createMemoryStorage()
  const services = new Map([['storage', storage]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  const gov = createLivenessGovernor(ctx, { activeHandles: new Map() })

  const missing = await gov.recordToolResult('no-such-child', 'bash', { isError: true })
  assert.equal(missing.tripped, true)
  assert.match(missing.reason, /missing subagent record/)

  await store.reserveSubagent({ childId: 'child-latched', parentSessionId: 'p1', role: 'dev', allowedTools: ['bash'], budget: { maxModelSteps: 5, maxToolCalls: 5, maxConsecutiveErrors: 3 } })
  await store.updateSubagentStatus('child-latched', 'tripped', { tripReason: 'latched earlier' })
  const gov2 = createLivenessGovernor(ctx, { activeHandles: new Map() })
  const latched = await gov2.recordToolResult('child-latched', 'bash', { isError: true })
  assert.equal(latched.tripped, true)
  assert.equal(latched.reason, 'latched earlier')
  assert.equal(gov2.isTripped('child-latched'), true)
})


test('agent/pre-step rejects once trippedCache is set and trips after maxModelSteps', async () => {
  const storage = createMemoryStorage()
  const services = new Map([['storage', storage]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  await store.reserveSubagent({ childId: 'child-step', parentSessionId: 'p1', role: 'dev', allowedTools: ['read'], budget: { maxModelSteps: 2, maxToolCalls: 5, maxConsecutiveErrors: 3 } })
  const gov = createLivenessGovernor(ctx, { activeHandles: new Map() })
  let preStep = null
  gov.attachAgent({ id: 'child-step', ctx: { on(ev, fn) { if (ev === 'agent/pre-step') preStep = fn } } }, await store.getSubagent('child-step'))
  const next = async () => ({ kind: 'allow' })
  await preStep({}, next)
  await preStep({}, next)
  await assert.rejects(() => preStep({}, next), /circuit breaker tripped/)
  assert.equal((await store.getSubagent('child-step')).status, 'tripped')
  await assert.rejects(() => preStep({}, next), /circuit breaker tripped/)
})

test('successful tool results skip storage once the consecutive-error mirror is zero', async () => {
  let gets = 0
  let sets = 0
  const map = new Map()
  const storage = {
    domain() { return this },
    async get(k) { gets++; return map.get(k) },
    async set(k, v) { sets++; map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
  const services = new Map([['storage', storage]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  await store.reserveSubagent({
    childId: 'child-fast',
    parentSessionId: 'p1',
    role: 'dev',
    allowedTools: ['bash'],
    budget: { maxModelSteps: 10, maxToolCalls: 10, maxConsecutiveErrors: 3 },
  })
  const gov = createLivenessGovernor(ctx, { activeHandles: new Map() })

  // First success initializes the in-memory zero mirror (one read, no write).
  await gov.recordToolResult('child-fast', 'bash', { isError: false })
  const afterFirst = gets
  const writesAfterFirst = sets
  // Subsequent successes short-circuit without touching storage.
  await gov.recordToolResult('child-fast', 'bash', { isError: false })
  await gov.recordToolResult('child-fast', 'bash', { isError: false })
  assert.equal(gets, afterFirst, 'zero-streak success must not read storage')
  assert.equal(sets, writesAfterFirst, 'zero-streak success must not write storage')

  // An error forces a read/write and updates the mirror.
  await gov.recordToolResult('child-fast', 'bash', { isError: true, exitCode: 1, error: { message: 'boom' } })
  assert.ok(gets > afterFirst)
  assert.ok(sets > writesAfterFirst)
})

test('post-execute storage failure is contained and does not turn a tool result into an exception', async () => {
  const services = new Map()
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  // Mutate always fails, simulating a storage outage during post-execute.
  services.set('pureStateStore', {
    async mutateSubagent() { throw new Error('storage down') },
    activeHandles: new Map(),
  })
  const gov = createLivenessGovernor(ctx, { activeHandles: new Map() })
  let postHook = null
  gov.attachAgent({
    id: 'child-post',
    ctx: { on(ev, fn) { if (ev === 'tools/post-execute') postHook = fn } },
  }, {
    childId: 'child-post',
    parentSessionId: 'p1',
    status: 'active',
    counts: { consecutiveErrors: 0, lastErrorSig: null },
  })
  const decision = await postHook(
    { name: 'bash' },
    { isError: true, error: { message: 'boom' } },
    async () => ({ kind: 'accept' }),
  )
  assert.deepEqual(decision, { kind: 'accept' })
})

test('governor activeHandles resolve per state-store instance and caches clear on agent disposal', async () => {
  const storageA = createMemoryStorage()
  const storageB = createMemoryStorage()
  const servicesA = new Map([['storage', storageA]])
  const servicesB = new Map([['storage', storageB]])
  const ctxA = { get: k => servicesA.get(k), logger: { warn() {} } }
  const ctxB = { get: k => servicesB.get(k), logger: { warn() {} } }
  const storeA = createStateStore(ctxA)
  const storeB = createStateStore(ctxB)
  servicesA.set('pureStateStore', storeA)
  servicesB.set('pureStateStore', storeB)
  assert.notEqual(storeA.activeHandles, storeB.activeHandles, 'stores must not share a module-level handle map')

  const gov = createLivenessGovernor(ctxA)
  let disposeHook = null
  gov.attachAgent({
    id: 'child-clean',
    ctx: { on() {}, effect(fn) { disposeHook = fn() } },
  }, { childId: 'child-clean', parentSessionId: 'p', status: 'active', counts: {} })
  await storeA.reserveSubagent({ childId: 'child-clean', parentSessionId: 'p', role: 'scout', allowedTools: ['read'] })
  await gov.trip('child-clean', 'manual test trip')
  assert.equal(gov.isTripped('child-clean'), true)
  assert.equal(typeof disposeHook, 'function')
  disposeHook()
  assert.equal(gov.isTripped('child-clean'), false, 'agent disposal must evict fast caches')
  assert.equal((await storeA.getSubagent('child-clean')).status, 'tripped', 'storage latch remains authoritative')
})
