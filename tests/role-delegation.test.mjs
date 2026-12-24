import test from 'node:test'
import assert from 'node:assert/strict'
import { createStateStore, SEVEN_DAYS_MS } from '../plugin/state-store.js'
import { createRoleDelegation, ROLE_TOOL_ALLOWLISTS } from '../plugin/role-delegation.js'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createPureService } from '../plugin/pure-service.js'

function createMemoryStorage({ failOnGet = false } = {}) {
  const map = new Map()
  return {
    map,
    domain() { return this },
    async get(k) {
      if (failOnGet) throw new Error('storage IO failure')
      return map.get(k)
    },
    async set(k, v) { map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

function makeHarness({ storage = createMemoryStorage(), sessions = null, subagents = null, now = () => 1_000_000 } = {}) {
  const services = new Map()
  const ctx = {
    get(key) { return services.get(key) },
    provide(key, val) { services.set(key, val) },
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  services.set('storage', storage)
  if (sessions) services.set('sessions', sessions)
  if (subagents) services.set('subagents', subagents)
  applyConfig(ctx, DEFAULT_CONFIG)
  const store = createStateStore(ctx, { now, activeHandles: new Map() })
  services.set('pureStateStore', store)
  const svc = createPureService(ctx)
  services.set('pureService', svc)
  const delegation = createRoleDelegation(ctx, { activeHandles: store.activeHandles, now })
  return { ctx, store, svc, delegation, storage }
}

test('delegate_* uses delivery:"parent" and returns {childId,name,role,runner} immediately without awaiting result', async () => {
  let resolveChild
  const neverSettledYet = new Promise(r => { resolveChild = r })
  let capturedStartArgs = null

  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => {
      capturedStartArgs = opts
      return { childId: opts.childId, result: neverSettledYet, dispose: async () => {} }
    },
  }

  const { delegation, store } = makeHarness({ subagents })
  const mainAgent = { id: 'parent-1', session: { id: 'parent-1', header: { cwd: '/tmp' }, events: [] } }

  const res = await delegation.dispatchRole(mainAgent, 'dev', { prompt: 'Implement feature X', name: 'dev-x' })
  assert.equal(res.isError, false)
  assert.equal(capturedStartArgs.delivery, 'parent')
  assert.equal(res.value.role, 'dev')
  assert.equal(res.value.runner, 'dsh_subagent')
  assert.equal(res.value.name, 'dev-x')
  assert.ok(res.value.childId.startsWith('pure-dev-'))
  assert.ok(store.activeHandles.has(res.value.childId))

  const rec = await store.getSubagent(res.value.childId)
  assert.equal(rec.status, 'active')
  assert.equal(rec.published, true)

  // Settle completion asynchronously -> status becomes completed
  resolveChild({ ok: true })
  await new Promise(r => setTimeout(r, 10))
  const after = await store.getSubagent(res.value.childId)
  assert.equal(after.status, 'completed')
  assert.ok(!store.activeHandles.has(res.value.childId))
})

test('pre-allocated childId rolls back to aborted when startActivation fails', async () => {
  const subagents = {
    listAuthorizedModels: async () => [],
    startActivation: async () => { throw new Error('spawn failed') },
  }
  const { delegation, store } = makeHarness({ subagents })
  const mainAgent = { id: 'parent-1', session: { id: 'parent-1', events: [] } }

  const res = await delegation.dispatchRole(mainAgent, 'scout', { prompt: 'Scan repo' })
  assert.equal(res.isError, true)
  assert.match(res.error.message, /spawn failed/)

  const all = await store.listSubagentsByParent('parent-1')
  assert.equal(all.length, 1)
  assert.equal(all[0].status, 'aborted')
})

test('agent/created single truth table: main allowed, verified fork root allowed, missing/storage-fail/tripped fail-closed', async () => {
  const { delegation, store } = makeHarness()

  // 1. Main session (no descriptor) -> allow
  const mainAgent = { id: 'main', session: { id: 'main', events: [], header: {} }, ctx: { tools: { restrict() {} } } }
  const rMain = await delegation.onAgentCreated({ agent: mainAgent })
  assert.equal(rMain.action, 'allow')
  assert.equal(rMain.kind, 'main')

  // 2. Verified user fork independent root -> allow even with inherited descriptor
  const forkRoot = {
    id: 'fork-root',
    session: {
      id: 'fork-root',
      header: { userForkRoot: { verified: true, isIndependentRoot: true } },
      events: [{ type: 'subagent/descriptor', descriptor: { childId: 'old-child' } }],
    },
    ctx: { tools: { restrict() {} } },
  }
  const rFork = await delegation.onAgentCreated({ agent: forkRoot })
  assert.equal(rFork.action, 'allow')
  assert.equal(rFork.kind, 'user_fork_root')

  // 3. Descriptor-bearing with missing record (even when parent is offline / no live tree) -> fail-closed
  let preExecuteDenied = false
  const orphanChild = {
    id: 'orphan-child',
    session: { id: 'orphan-child', header: {}, events: [{ type: 'subagent/descriptor', descriptor: { childId: 'orphan-child' } }] },
    ctx: {
      tools: { restrict() {}, getAll: () => [] },
      on(ev, fn) { if (ev === 'tools/pre-execute') preExecuteDenied = fn },
    },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: orphanChild }), /no role record found/)
  assert.equal(typeof preExecuteDenied, 'function')
  const verdict = await preExecuteDenied({}, async () => ({ kind: 'allow' }))
  assert.equal(verdict.kind, 'deny')

  // 4. Valid managed subagent -> applies role tools.restrict
  await store.reserveSubagent({ childId: 'child-scout-1', parentSessionId: 'p1', role: 'scout', allowedTools: ROLE_TOOL_ALLOWLISTS.scout })
  let appliedRestrict = null
  const validChild = {
    id: 'child-scout-1',
    session: { id: 'child-scout-1', header: {}, events: [{ type: 'subagent/descriptor', descriptor: { childId: 'child-scout-1' } }] },
    ctx: { tools: { restrict: spec => { appliedRestrict = spec } } },
  }
  const rValid = await delegation.onAgentCreated({ agent: validChild })
  assert.equal(rValid.action, 'restricted')
  assert.deepEqual(appliedRestrict.allow, ['read', 'glob', 'grep'])

  // 5. Tripped subagent on cold recovery -> fail-closed
  await store.updateSubagentStatus('child-scout-1', 'tripped', { tripReason: 'maxToolCalls exceeded' })
  await assert.rejects(() => delegation.onAgentCreated({ agent: validChild }), /permanently latched tripped/)

  // 6. Storage failure -> fail-closed
  const { delegation: failingDelegation } = makeHarness({ storage: createMemoryStorage({ failOnGet: true }) })
  await assert.rejects(() => failingDelegation.onAgentCreated({ agent: validChild }), /storage unavailable/)
})

test('state-store 7-day lazy GC preserves archived/live completed/tripped records and only cleans aborted/orphans/deleted', async () => {
  let clock = 1_000_000
  const sessions = {
    async getMeta(id) {
      if (id === 'archived-child') return { id, archived: true, status: 'archived' }
      if (id === 'live-completed') return { id, archived: false, status: 'active' }
      if (id === 'deleted-child') return null
      return { id, status: 'active' }
    },
  }
  const { store } = makeHarness({ sessions, now: () => clock })

  await store.reserveSubagent({ childId: 'archived-child', parentSessionId: 'p1', role: 'review', allowedTools: ['read'] })
  await store.markSubagentPublished('archived-child')
  await store.updateSubagentStatus('archived-child', 'completed')

  await store.reserveSubagent({ childId: 'live-completed', parentSessionId: 'p1', role: 'dev', allowedTools: ['read'] })
  await store.markSubagentPublished('live-completed')
  await store.updateSubagentStatus('live-completed', 'completed')

  await store.reserveSubagent({ childId: 'deleted-child', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  await store.markSubagentPublished('deleted-child')
  await store.updateSubagentStatus('deleted-child', 'completed')

  await store.reserveSubagent({ childId: 'aborted-child', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  await store.updateSubagentStatus('aborted-child', 'aborted')

  await store.reserveSubagent({ childId: 'orphan-unpublished', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })

  // Advance clock by 8 days
  clock += SEVEN_DAYS_MS + 1000
  const gc = await store.runLazyGc({ force: true })
  assert.equal(gc.subagentsRemoved, 3)

  assert.ok(await store.getSubagent('archived-child'), 'archived session role record must NOT be GCd')
  assert.ok(await store.getSubagent('live-completed'), 'live completed role record must NOT be GCd')
  assert.equal(await store.getSubagent('deleted-child'), undefined, 'permanently deleted session should be GCd')
  assert.equal(await store.getSubagent('aborted-child'), undefined, 'aborted record should be GCd')
  assert.equal(await store.getSubagent('orphan-unpublished'), undefined, 'unpublished orphan should be GCd')
})
