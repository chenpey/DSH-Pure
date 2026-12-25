import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizePureConfig } from '../plugin/config.js'
import { createStateStore, SEVEN_DAYS_MS } from '../plugin/state-store.js'
import {
  apply as applyRoleDelegation,
  compactPureagyFinalJson,
  createRoleDelegation,
  ROLE_TOOL_ALLOWLISTS,
} from '../plugin/role-delegation.js'
import { isVerifiedUserForkRoot } from '../plugin/lib/session-classifier.js'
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
  // Default dev profile inherits provider+model from the parent session.
  assert.equal(res.value.model, 'inherit')
  assert.equal(res.value.nextRequiredStep, 'delegate_review(stage:"dev")')
  assert.ok(res.value.childId.startsWith('pure-dev-'))
  assert.ok(store.activeHandles.has(res.value.childId))

  const rec = await store.getSubagent(res.value.childId)
  assert.equal(rec.status, 'active')
  assert.equal(rec.runner, 'dsh_subagent', 'record must persist the runner for audit attribution')
  assert.equal(rec.model, 'inherit', 'record must persist the model for audit attribution')
  assert.equal(Object.hasOwn(rec, 'published'), false, 'records carry no write-only published flag')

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

test('agent/created single truth table: main allowed, verified fork root allowed, missing/storage-fail/aborted fail-closed', async () => {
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

  // 5. Aborted subagent on cold recovery -> fail-closed
  await store.updateSubagentStatus('child-scout-1', 'aborted')
  await assert.rejects(() => delegation.onAgentCreated({ agent: validChild }), /was aborted/)

  // 6. Storage failure -> fail-closed
  const { delegation: failingDelegation } = makeHarness({ storage: createMemoryStorage({ failOnGet: true }) })
  await assert.rejects(() => failingDelegation.onAgentCreated({ agent: validChild }), /storage unavailable/)
})

test('state-store 7-day lazy GC preserves archived/live/unrecoverable-unknown records and only cleans aborted/deleted', async () => {
  let clock = 1_000_000
  const sessions = {
    async getMeta(id) {
      if (id === 'archived-child') return { id, archived: true, status: 'archived' }
      if (id === 'live-completed') return { id, archived: false, status: 'active' }
      if (id === 'deleted-child') return { id, deleted: true, status: 'deleted' }
      if (id === 'orphan-deleted') return { id, deleted: true, status: 'deleted' }
      if (id === 'cold-null-child') return null
      return { id, status: 'active' }
    },
  }
  const { store } = makeHarness({ sessions, now: () => clock })

  await store.reserveSubagent({ childId: 'archived-child', parentSessionId: 'p1', role: 'review', allowedTools: ['read'] })
  await store.updateSubagentStatus('archived-child', 'completed')

  await store.reserveSubagent({ childId: 'live-completed', parentSessionId: 'p1', role: 'dev', allowedTools: ['read'] })
  await store.updateSubagentStatus('live-completed', 'completed')

  await store.reserveSubagent({ childId: 'deleted-child', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  await store.updateSubagentStatus('deleted-child', 'completed')

  await store.reserveSubagent({ childId: 'cold-null-child', parentSessionId: 'p1', role: 'review', allowedTools: ['read'] })
  await store.updateSubagentStatus('cold-null-child', 'completed')

  await store.reserveSubagent({ childId: 'aborted-child', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  await store.updateSubagentStatus('aborted-child', 'aborted')

  // Active records without a live handle are only removed once their session is proven gone.
  await store.reserveSubagent({ childId: 'orphan-unpublished', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  await store.reserveSubagent({ childId: 'orphan-deleted', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })

  // Advance clock by 8 days
  clock += SEVEN_DAYS_MS + 1000
  const gc = await store.runLazyGc({ force: true })
  assert.equal(gc.subagentsRemoved, 3)

  assert.ok(await store.getSubagent('archived-child'), 'archived session role record must NOT be GCd')
  assert.ok(await store.getSubagent('live-completed'), 'live completed role record must NOT be GCd')
  assert.ok(await store.getSubagent('cold-null-child'), 'cold/unloaded session (getMeta null) must NOT be treated as permanently deleted')
  assert.ok(await store.getSubagent('orphan-unpublished'), 'unpublished record with a still-existing session must NOT be GCd')
  assert.equal(await store.getSubagent('deleted-child'), undefined, 'explicitly deleted session should be GCd')
  assert.equal(await store.getSubagent('aborted-child'), undefined, 'aborted record should be GCd')
  assert.equal(await store.getSubagent('orphan-deleted'), undefined, 'unpublished record whose session is permanently deleted should be GCd')
})

test('state-store 7-day lazy GC preserves records with a live handle or a still-existing session', async () => {
  let clock = 1_000_000
  const sessions = { async getMeta(id) { return { id, status: 'active' } } }
  const { store } = makeHarness({ sessions, now: () => clock })

  await store.reserveSubagent({ childId: 'active-publish-failed', parentSessionId: 'p1', role: 'dev', allowedTools: ['read'] })
  await store.reserveSubagent({ childId: 'live-handle-publish-failed', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  store.activeHandles.set('live-handle-publish-failed', { dispose: async () => {} })

  clock += SEVEN_DAYS_MS + 1000
  const gc = await store.runLazyGc({ force: true })
  assert.equal(gc.subagentsRemoved, 0)
  assert.ok(await store.getSubagent('active-publish-failed'))
  assert.ok(await store.getSubagent('live-handle-publish-failed'))
  assert.equal(store.updateSubagentCounts, undefined, 'counters were removed with the circuit breaker')
})


test('state-store reserveSubagent refuses to overwrite an existing record and stores no breaker fields', async () => {
  const { store } = makeHarness()
  await store.reserveSubagent({
    childId: 'existing-child',
    parentSessionId: 'p1',
    role: 'dev',
    allowedTools: ['read'],
    budget: { maxModelSteps: 1, maxToolCalls: 1, maxConsecutiveErrors: 1 },
  })
  await store.updateSubagentStatus('existing-child', 'completed')
  await assert.rejects(
    () => store.reserveSubagent({ childId: 'existing-child', parentSessionId: 'p1', role: 'dev', allowedTools: ['read'] }),
    /already exists/,
  )
  const rec = await store.getSubagent('existing-child')
  assert.equal(rec.status, 'completed')
  assert.equal(Object.hasOwn(rec, 'budget'), false)
  assert.equal(Object.hasOwn(rec, 'counts'), false)
  assert.equal(Object.hasOwn(rec, 'tripReason'), false)
})

test('dispatchDshSubagent disposes activation and returns CHILD_ID_MISMATCH when reconciled reserve fails', async () => {
  let disposed = false
  const interrupts = []
  const subagents = {
    listAuthorizedModels: async () => [],
    startActivation: async () => ({
      childId: 'colliding-child',
      result: new Promise(() => {}),
      dispose: async () => { disposed = true },
    }),
    interrupt: async (id, opts) => { interrupts.push({ id, opts }) },
  }
  const { store, delegation } = makeHarness({ subagents })
  await store.reserveSubagent({ childId: 'colliding-child', parentSessionId: 'p1', role: 'dev', allowedTools: ['read'] })
  await store.updateSubagentStatus('colliding-child', 'completed')
  const agent = { id: 'parent-1', session: { id: 'parent-1', header: { cwd: '/tmp' }, events: [] } }
  const res = await delegation.dispatchRole(agent, 'dev', { prompt: 'do work' })
  assert.equal(res.isError, true)
  assert.equal(res.error.info.code, 'CHILD_ID_MISMATCH')
  assert.equal(disposed, true)
  assert.equal(interrupts.length, 1)
  assert.equal(interrupts[0].id, 'colliding-child')
  assert.equal((await store.getSubagent('colliding-child')).status, 'completed')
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

test('DSH rc.5 SessionEvent descriptors drive the truth table and seeded non-subagent forks are allowed', async () => {
  const { delegation, store } = makeHarness()
  const descriptorEvent = {
    type: 'subagent/descriptor',
    seq: 0,
    time: 1000,
    data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'DSH-Pure scout' },
  }
  const managed = {
    id: 'child-real-1',
    session: {
      id: 'child-real-1',
      inheritedEventCount: 0,
      header: { version: 4, id: 'child-real-1', createdAt: 1, isSeeded: false, origin: 'subagent', parentSession: 'p1', delegationDepth: 1 },
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict() {} }, on() {} },
  }

  // Descriptor in DSH SessionEvent.data + missing record -> fail closed.
  await assert.rejects(() => delegation.onAgentCreated({ agent: managed }), /no role record found/)

  // With a matching role record -> managed subagent is restricted.
  await store.reserveSubagent({ childId: 'child-real-1', parentSessionId: 'p1', role: 'scout', allowedTools: ROLE_TOOL_ALLOWLISTS.scout })
  let applied = null
  managed.ctx.tools.restrict = spec => { applied = spec }
  const result = await delegation.onAgentCreated({ agent: managed })
  assert.equal(result.action, 'restricted')
  assert.deepEqual(applied.allow, ['read', 'glob', 'grep'])

  // A DSH ordinary user fork of a subagent: seeded, no subagent origin,
  // inherited descriptor event in the seed prefix -> independent root allowed.
  const forkRoot = {
    id: 'fork-real-1',
    session: {
      id: 'fork-real-1',
      inheritedEventCount: 1,
      header: { version: 4, id: 'fork-real-1', createdAt: 2, isSeeded: true },
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict() {} }, on() {} },
  }
  const forkResult = await delegation.onAgentCreated({ agent: forkRoot })
  assert.equal(forkResult.action, 'allow')
  assert.equal(forkResult.kind, 'user_fork_root')

  // Seeded managed subagent (DSH rc.5 continuable fork path): origin stays
  // "subagent" and inheritedEventCount > 0, so it must NOT be exempted as a
  // user fork root — a missing role record fails closed.
  const seededManaged = {
    id: 'seeded-managed-1',
    session: {
      id: 'seeded-managed-1',
      inheritedEventCount: 1,
      header: { version: 4, id: 'seeded-managed-1', createdAt: 3, isSeeded: true, origin: 'subagent', parentSession: 'p1' },
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict() {} }, on() {} },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: seededManaged }), /no role record found/)

  // A seeded session lacking both a non-subagent origin proof and a positive
  // inherited count is not a verified user fork root either.
  const unprovenSeeded = {
    ...seededManaged,
    id: 'seeded-unproven',
    session: {
      ...seededManaged.session,
      id: 'seeded-unproven',
      header: { ...seededManaged.session.header, origin: undefined },
      inheritedEventCount: undefined,
    },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: unprovenSeeded }), /no role record found/)
  assert.equal(isVerifiedUserForkRoot(unprovenSeeded), false)
  assert.equal(isVerifiedUserForkRoot({ session: { header: { isSeeded: true }, inheritedEventCount: 0 } }), false)
  assert.equal(isVerifiedUserForkRoot({ session: { header: { isSeeded: true }, inheritedEventCount: 1 } }), true)
  assert.equal(isVerifiedUserForkRoot({ session: { header: { isSeeded: true, origin: 'subagent' }, inheritedEventCount: 1 } }), false)
})

test('dispatchDshSubagent passes signal/cwd/agentOptions and honors DSH rc.5 startActivation contract', async () => {
  const { mkdtempSync, realpathSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const workdir = mkdtempSync(join(tmpdir(), 'dsh-pure-subagent-cwd-'))
  try {
    let captured = null
    const subagents = {
      listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
      startActivation: async opts => {
        captured = opts
        // DSH honors a reserved childId for continuable local providers.
        return { childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }
      },
    }
    const { ctx, delegation } = makeHarness({ subagents })
    await ctx.get('pureConfig').update({
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        dev: { runner: 'dsh_subagent', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
      },
    }, { persist: false })

    const parent = { id: 'parent-1', session: { id: 'parent-1', header: { cwd: workdir }, events: [] } }
    const res = await delegation.dispatchRole(parent, 'dev', { prompt: 'Implement X', cwd: 'packages/app' })
    assert.equal(res.isError, false)
    assert.equal(res.value.model, 'deepseek-official/deepseek-flash')
    assert.equal(res.value.nextRequiredStep, 'delegate_review(stage:"dev")')
    const devRecord = await ctx.get('pureStateStore').getSubagent(res.value.childId)
    assert.equal(devRecord.runner, 'dsh_subagent')
    assert.equal(devRecord.model, 'deepseek-official/deepseek-flash')
    assert.ok(captured, 'startActivation must be called')
    assert.ok(captured.signal instanceof AbortSignal, 'DSH startActivation requires a signal')
    assert.equal(captured.delivery, 'parent')
    assert.deepEqual(captured.agentOptions, {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    })
    assert.equal(Object.hasOwn(captured, 'modelSelection'), false, 'stale modelSelection field must not be sent')
    assert.equal(captured.cwd, join(realpathSync(workdir), 'packages', 'app'))

    // Invalid DSH agent names fail before startActivation.
    const badName = await delegation.dispatchRole(parent, 'dev', { prompt: 'x', name: 'Bad Name!' })
    assert.equal(badName.isError, true)
    assert.equal(badName.error.info.code, 'INVALID_ARGS')
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
})

test('delegate_design on the dsh_subagent runner carries the design pairing reminder', async () => {
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }),
  }
  const { ctx, delegation } = makeHarness({ subagents })
  await ctx.get('pureConfig').update({
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { runner: 'dsh_subagent', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
    },
  }, { persist: false })

  const parent = { id: 'parent-design', session: { id: 'parent-design', header: { cwd: process.cwd() }, events: [] } }
  const res = await delegation.dispatchRole(parent, 'design', { prompt: 'Design module X' })
  assert.equal(res.isError, false)
  assert.equal(res.value.role, 'design')
  assert.equal(res.value.runner, 'dsh_subagent')
  assert.equal(res.value.model, 'deepseek-official/deepseek-flash')
  // design must be followed by a design-stage review regardless of runner.
  assert.equal(res.value.nextRequiredStep, 'delegate_review(stage:"design")')
  const rec = await ctx.get('pureStateStore').getSubagent(res.value.childId)
  assert.equal(rec.role, 'design')
  assert.equal(rec.runner, 'dsh_subagent')

  // Roles with no pairing obligation still carry no reminder.
  const scout = await delegation.dispatchRole(parent, 'scout', { prompt: 'Scan repo' })
  assert.equal(scout.isError, false)
  assert.equal(scout.value.runner, 'dsh_subagent')
  assert.equal(Object.hasOwn(scout.value, 'nextRequiredStep'), false)
})

test('registered delegate tools declare DSH output contracts, expose cwd only for design/review, and return canonical values', async () => {
  const registered = new Map()
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['tools', { register: def => { registered.set(def.name, def); return () => {} } }],
    ['subagents', {
      listAuthorizedModels: async () => [],
      startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }),
    }],
  ])
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('pureService', createPureService(ctx))
  applyRoleDelegation(ctx)

  assert.equal(registered.size, 7)
  for (const [name, def] of registered) {
    assert.ok(def.output && typeof def.output.render === 'function', `${name} must declare DSH output render`)
    assert.equal(typeof def.output.schema, 'object', `${name} must declare DSH output schema`)
    assert.equal(typeof def.execute, 'function', `${name} must be executable`)
  }
  assert.ok(registered.get('delegate_design').parameters.properties.cwd, 'delegate_design must declare cwd')
  assert.ok(registered.get('delegate_review').parameters.properties.cwd, 'delegate_review must declare cwd')
  assert.deepEqual(registered.get('delegate_review').parameters.properties.stage.enum, ['design', 'dev', 'standalone'])
  assert.equal(registered.get('delegate_design').parameters.properties.stage, undefined)
  assert.equal(registered.get('delegate_dev').parameters.properties.cwd, undefined)
  assert.equal(registered.get('delegate_scout').parameters.properties.cwd, undefined)

  const parent = { id: 'parent-tool', session: { id: 'parent-tool', header: { cwd: process.cwd() }, events: [] } }
  // Canonical ToolDefinition.execute returns the declared value, not a ToolExecutionResult envelope.
  const value = await registered.get('delegate_dev').execute({ prompt: 'Do work' }, { agent: parent, signal: new AbortController().signal })
  assert.ok(value.childId.startsWith('pure-dev-'))
  assert.equal(value.role, 'dev')
  assert.equal(value.runner, 'dsh_subagent')
  assert.equal(value.model, 'inherit')
  assert.equal(value.nextRequiredStep, 'delegate_review(stage:"dev")')
  assert.equal(Object.hasOwn(value, 'isError'), false)

  // scout needs no pairing review, so it carries no nextRequiredStep.
  const scoutValue = await registered.get('delegate_scout').execute({ prompt: 'Scan' }, { agent: parent, signal: new AbortController().signal })
  assert.equal(scoutValue.role, 'scout')
  assert.equal(scoutValue.model, 'inherit')
  assert.equal(Object.hasOwn(scoutValue, 'nextRequiredStep'), false)

  // Internal tool errors are thrown so the Host materializes the error result.
  services.delete('subagents')
  await assert.rejects(
    () => registered.get('delegate_scout').execute({ prompt: 'Scan' }, { agent: parent, signal: new AbortController().signal }),
    /subagents service is unavailable/,
  )
})

test('delegate_review stage selects distinct standaloneReview/designReview/review profiles and rejects invalid stages', async () => {
  const services = new Map()
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  services.set('storage', createMemoryStorage())
  const roleCalls = []
  services.set('pureConfig', {
    getRole(role) {
      roleCalls.push(role)
      if (role === 'designReview') {
        return { runner: 'dsh_subagent', provider: 'provider-a', model: 'model-A', reasoningEffort: 'high' }
      }
      if (role === 'review') {
        return { runner: 'dsh_subagent', provider: 'provider-b', model: 'model-B', reasoningEffort: 'low' }
      }
      if (role === 'standaloneReview') {
        return { runner: 'dsh_subagent', provider: 'provider-c', model: 'model-C', reasoningEffort: 'high' }
      }
      throw new Error(`unexpected role ${role}`)
    },
  })
  const activations = []
  services.set('subagents', {
    listAuthorizedModels: async () => [
      { provider: 'provider-a', model: 'model-A' },
      { provider: 'provider-b', model: 'model-B' },
      { provider: 'provider-c', model: 'model-C' },
    ],
    startActivation: async opts => {
      activations.push(opts)
      return { childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }
    },
  })
  services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx, { activeHandles: services.get('pureStateStore').activeHandles })
  const agent = { id: 'parent-review', session: { id: 'parent-review', header: { cwd: process.cwd() }, events: [] } }

  const designReview = await delegation.dispatchRole(agent, 'review', { prompt: 'Review design', stage: 'design' })
  assert.equal(designReview.isError, false)
  assert.equal(designReview.value.role, 'designReview')
  assert.ok(designReview.value.childId.startsWith('pure-design-review-'))
  // Review roles close the pairing loop, so they never ask for another review.
  assert.equal(designReview.value.model, 'provider-a/model-A')
  assert.equal(Object.hasOwn(designReview.value, 'nextRequiredStep'), false)
  assert.equal(activations[0].agentOptions.model, 'model-A')
  assert.equal(activations[0].agentOptions.provider, 'provider-a')
  assert.equal(activations[0].agentOptions.reasoningEffort, 'high')
  const designReviewRecord = await services.get('pureStateStore').getSubagent(designReview.value.childId)
  assert.equal(designReviewRecord.role, 'designReview')
  assert.equal(designReviewRecord.runner, 'dsh_subagent')
  assert.equal(designReviewRecord.model, 'provider-a/model-A')

  const devReview = await delegation.dispatchRole(agent, 'review', { prompt: 'Review code', stage: 'dev' })
  assert.equal(devReview.isError, false)
  assert.equal(devReview.value.role, 'review')
  assert.ok(devReview.value.childId.startsWith('pure-review-'))
  assert.equal(activations[1].agentOptions.model, 'model-B')
  assert.equal(activations[1].agentOptions.reasoningEffort, 'low')

  // Omitting stage (or stage:"standalone") is a standalone review.
  const standalone = await delegation.dispatchRole(agent, 'review', { prompt: 'Review this change on its own' })
  assert.equal(standalone.isError, false)
  assert.equal(standalone.value.role, 'standaloneReview')
  assert.ok(standalone.value.childId.startsWith('pure-standalone-review-'))
  assert.equal(activations[2].agentOptions.model, 'model-C')
  assert.equal(activations[2].agentOptions.reasoningEffort, 'high')
  const standaloneRecord = await services.get('pureStateStore').getSubagent(standalone.value.childId)
  assert.equal(standaloneRecord.role, 'standaloneReview')
  assert.deepEqual(standaloneRecord.allowedTools, ROLE_TOOL_ALLOWLISTS.standaloneReview)

  await services.get('pureStateStore').resetReviewGate('parent-review')
  const explicitStandalone = await delegation.dispatchRole(agent, 'review', { prompt: 'Standalone review', stage: 'standalone' })
  assert.equal(explicitStandalone.isError, false)
  assert.equal(explicitStandalone.value.role, 'standaloneReview')
  assert.equal(activations[3].agentOptions.model, 'model-C')

  const callsBefore = roleCalls.length
  const badStage = await delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'qa' })
  assert.equal(badStage.isError, true)
  assert.equal(badStage.error.info.code, 'INVALID_ARGS')
  assert.equal(roleCalls.length, callsBefore, 'invalid stage must fail before reading any role config')
})

test('dispatchPureagy rejects non design/review roles instead of silently falling back to review', async () => {
  const services = new Map()
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  services.set('storage', createMemoryStorage())
  services.set('pureConfig', {
    getRole: () => ({ runner: 'pureagy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 }),
  })
  services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx)
  const agent = { id: 'p', session: { id: 'p', header: { cwd: process.cwd() }, events: [] } }
  const res = await delegation.dispatchRole(agent, 'dev', { prompt: 'Do design' })
  assert.equal(res.isError, true)
  assert.equal(res.error.info.code, 'INVALID_ROLE')
})

test('compactPureagyFinalJson strips duplicated response, bounds large text, and keeps JSON valid', () => {
  const maxBytes = 6 * 1024
  const prunerThresholdChars = 8192
  const assertUnderCap = value => {
    assert.ok(Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes)
    assert.ok(JSON.stringify(value).length < prunerThresholdChars)
  }
  const hugeText = 'R'.repeat(100_000)
  const valid = compactPureagyFinalJson({
    status: 'SUCCESS',
    response: hugeText,
    structured_output: { verdict: 'approve', findings: [] },
    pureagy: { structured_output_valid: true, runner_exit_code: 0 },
  }, '/tmp/run/final.json')
  assert.equal(Object.hasOwn(valid, 'response'), false)
  assert.deepEqual(valid.structured_output, { verdict: 'approve', findings: [] })
  assert.equal(valid.final_file, '/tmp/run/final.json')
  assertUnderCap(valid)

  const invalid = compactPureagyFinalJson({
    status: 'ERROR',
    response: hugeText,
    error: 'bad output',
    pureagy: { structured_output_valid: false, runner_exit_code: 3 },
  }, '/tmp/run/final.json')
  assert.equal(invalid.responseTruncated, true)
  assert.equal(invalid.response.length, 4 * 1024)
  assert.equal(invalid.final_file, '/tmp/run/final.json')
  assertUnderCap(invalid)

  // structured_output between the new 6 KiB cap and the old 32 KiB cap must
  // fall back to a valid metadata-only JSON object (not be pruned mid-string).
  const mediumStructured = compactPureagyFinalJson({
    status: 'SUCCESS',
    structured_output: { blob: 'x'.repeat(10_000) },
    pureagy: { structured_output_valid: true, runner_exit_code: 0 },
  }, '/tmp/run/final.json')
  assert.equal(mediumStructured.structured_output_omitted, true)
  assert.equal(Object.hasOwn(mediumStructured, 'structured_output'), false)
  assert.equal(mediumStructured.result_truncated, true)
  assertUnderCap(mediumStructured)

  const oversizedStructured = compactPureagyFinalJson({
    status: 'SUCCESS',
    structured_output: { blob: 'x'.repeat(50_000) },
    pureagy: { structured_output_valid: true, runner_exit_code: 0 },
  }, '/tmp/run/final.json')
  assert.equal(oversizedStructured.structured_output_omitted, true)
  assert.equal(oversizedStructured.final_file, '/tmp/run/final.json')
  assert.doesNotThrow(() => JSON.stringify(oversizedStructured))
  assertUnderCap(oversizedStructured)

  // Oversized pureagy metadata (warnings/init.tools) must be reduced to a
  // fixed scalar whitelist in the fallback result.
  const hugeMeta = compactPureagyFinalJson({
    status: 'SUCCESS',
    structured_output: { blob: 'x'.repeat(10_000) },
    pureagy: {
      structured_output_valid: true,
      runner_exit_code: 0,
      mode: 'run',
      state: 'completed',
      init: { tools: 'tool'.repeat(20_000) },
      warnings: ['warning'.repeat(20_000)],
      run_dir: '/tmp/' + 'd'.repeat(500),
    },
  }, '/tmp/run/final.json')
  assert.equal(hugeMeta.result_truncated, true)
  assert.equal(Object.hasOwn(hugeMeta.pureagy, 'init'), false)
  assert.equal(Object.hasOwn(hugeMeta.pureagy, 'warnings'), false)
  assert.equal(hugeMeta.pureagy.structured_output_valid, true)
  assert.equal(hugeMeta.pureagy.runner_exit_code, 0)
  assert.equal(hugeMeta.pureagy.run_dir.length, 256)
  assertUnderCap(hugeMeta)

  // Pathological top-level error strings cannot defeat the hard cap either.
  const hugeError = compactPureagyFinalJson({
    status: 'ERROR',
    error: 'E'.repeat(50_000),
    conversation_id: 'C'.repeat(50_000),
    structured_output: { blob: 'x'.repeat(10_000) },
    pureagy: { structured_output_valid: true, runner_exit_code: 0 },
  }, '/tmp/run/final.json')
  assertUnderCap(hugeError)
  assert.doesNotThrow(() => JSON.stringify(hugeError))
})

test('state-store opens the real DSH rc.5 storageDomain contract (dsh_pure / per-record / KvTable)', async () => {
  const records = new Map()
  const assertPathSafe = key => {
    assert.match(key, /^[a-zA-Z0-9_-]+$/u, `DSH per-record key must be path-safe, got ${key}`)
  }
  const table = {
    get: key => { assertPathSafe(key); return records.get(key) },
    keys: () => records.keys(),
    entries: () => records.entries(),
    async put(key, value) { assertPathSafe(key); records.set(key, value) },
    async delete(key) { assertPathSafe(key); return records.delete(key) },
    get size() { return records.size },
  }
  let openedSpec = null
  let closed = false
  const facility = {
    async open(spec) {
      openedSpec = spec
      return {
        table(name) {
          assert.equal(name, 'records')
          return table
        },
        async close() { closed = true },
      }
    },
  }
  const services = new Map([['storage', {}], ['storageDomain', facility]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx)
  await store.reserveSubagent({ childId: 'child-dsh-domain', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })

  assert.equal(openedSpec.name, 'dsh_pure', 'DSH UNIT_NAME_RE requires an underscore domain id')
  assert.equal(openedSpec.version, 1)
  assert.equal(openedSpec.layout, 'per-record')
  assert.equal(typeof openedSpec.tables.records.valueSchema.parse, 'function')
  assert.deepEqual(openedSpec.tables.records.valueSchema.parse({ any: 'record' }), { any: 'record' })
  assert.throws(() => openedSpec.tables.records.valueSchema.parse(null), /plain object/)
  assert.ok(records.has('subagent-child-dsh-domain'))
  assert.equal((await store.getSubagent('child-dsh-domain')).role, 'scout')

  await store.reservePureagyRun({ runId: 'run-domain-1', runDir: '/tmp/run', parentSessionId: 'p1', role: 'design', mode: 'design' })
  assert.ok(records.has('pureagy-run-domain-1'), 'pureagy keys must also satisfy DSH path-safe key validation')
  assert.equal((await store.getPureagyRun('run-domain-1')).status, 'starting')

  await store.close()
  assert.equal(closed, true)
})

test('state-store retries storageDomain.open after a transient failure instead of poisoning the promise', async () => {
  const records = new Map()
  let attempts = 0
  let fail = true
  const facility = {
    async open() {
      attempts++
      if (fail) throw new Error('transient storageDomain I/O failure')
      return {
        table() {
          return {
            get: key => records.get(key),
            keys: () => records.keys(),
            entries: () => records.entries(),
            async put(key, value) { records.set(key, value) },
            async delete(key) { return records.delete(key) },
          }
        },
        async close() {},
      }
    },
  }
  const services = new Map([['storage', {}], ['storageDomain', facility]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx)
  await assert.rejects(() => store.getSubagent('child-retry'), /transient storageDomain I\/O failure/)
  await assert.rejects(() => store.listSubagentsByParent('p1'), /transient storageDomain I\/O failure/)
  assert.equal(attempts, 2, 'the rejected domain promise must be reset after each failed open')
  fail = false
  await store.reserveSubagent({ childId: 'child-retry', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  assert.equal((await store.getSubagent('child-retry')).role, 'scout')
  assert.equal(attempts, 3, 'a later operation succeeds once open() recovers')
})

test('state-store close during an in-flight open closes that domain and allows a later reopen', async () => {
  const records = new Map()
  const openNames = new Set()
  let releaseOpen
  const gate = new Promise(resolve => { releaseOpen = resolve })
  let opens = 0
  let closes = 0
  const facility = {
    async open(spec) {
      if (openNames.has(spec.name)) throw new Error(`already-open:${spec.name}`)
      openNames.add(spec.name)
      opens++
      await gate
      return {
        table() {
          return {
            get: key => records.get(key),
            keys: () => records.keys(),
            entries: () => records.entries(),
            async put(key, value) { records.set(key, value) },
            async delete(key) { return records.delete(key) },
          }
        },
        async close() {
          closes++
          openNames.delete(spec.name)
        },
      }
    },
  }
  const services = new Map([['storage', {}], ['storageDomain', facility]])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx)
  const first = store.reserveSubagent({ childId: 'before-close', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  // Let the first operation reach the gated storageDomain.open().
  await new Promise(resolve => setImmediate(resolve))
  const closing = store.close()
  releaseOpen()
  await closing
  await first
  assert.equal(closes, 1, 'close() must await the in-flight open and close its domain')
  assert.equal(opens, 2, 'the operation resumed after close reopens cleanly')
  assert.ok(await store.getSubagent('before-close'))

  await store.reserveSubagent({ childId: 'after-close', parentSessionId: 'p1', role: 'scout', allowedTools: ['read'] })
  assert.equal(opens, 2)
  assert.equal((await store.getSubagent('after-close')).role, 'scout')
})

test('state-store GC uses DSH rc.5 sessionPersistence/workspaceRegistry and preserves archived or persisted sessions', async () => {
  let clock = 1_000_000
  const persisted = new Set(['persisted-child'])
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['workspaceRegistry', { archivedSessionIds: ['archived-child'] }],
    ['sessionPersistence', {
      async stat(id) {
        return persisted.has(id) ? { id } : undefined
      },
    }],
  ])
  const ctx = { get: k => services.get(k), logger: { warn() {} } }
  const store = createStateStore(ctx, { now: () => clock })

  for (const childId of ['archived-child', 'persisted-child', 'deleted-child']) {
    await store.reserveSubagent({ childId, parentSessionId: 'p1', role: 'review', allowedTools: ['read'] })
    await store.updateSubagentStatus(childId, 'completed')
  }

  clock += SEVEN_DAYS_MS + 1000
  const gc = await store.runLazyGc({ force: true })
  assert.equal(gc.subagentsRemoved, 1)
  assert.ok(await store.getSubagent('archived-child'), 'archived session must not be GCd')
  assert.ok(await store.getSubagent('persisted-child'), 'persisted session must not be GCd')
  assert.equal(await store.getSubagent('deleted-child'), undefined, 'session absent from persistence is permanently deleted')
})

function makeReviewHarness({ nowRef = { value: 1_000_000 }, spawnRunner, config } = {}) {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-gate-agy-'))
  const storage = createMemoryStorage()
  const services = new Map([['storage', storage]])
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  applyConfig(ctx, config ?? normalizePureConfig({
    roles: {
      design: { runner: 'pureagy', model: '', totalTimeoutSec: 900 },
      designReview: { runner: 'pureagy', model: 'rev-high', totalTimeoutSec: 900 },
      review: { runner: 'pureagy', model: 'rev-high', totalTimeoutSec: 900 },
      standaloneReview: { runner: 'pureagy', model: 'rev-high', totalTimeoutSec: 900 },
    },
  }))
  const store = createStateStore(ctx, { now: () => nowRef.value, activeHandles: new Map() })
  services.set('pureStateStore', store)
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx, {
    pureagyRoot,
    now: () => nowRef.value,
    spawnRunner: spawnRunner ?? ((_py, _runner, args) => {
      if (args[0] === 'start') {
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      }
      return { status: 0, stdout: 'WAIT status=running', stderr: '' }
    }),
  })
  return { ctx, store, delegation, pureagyRoot, services }
}

async function runPureagyReviewVerdict(h, agent, verdict, extraArgs = {}) {
  const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review changes', stage: 'dev', ...extraArgs })
  if (started.isError) return started
  const { runId } = started.value
  writeFileSync(join(h.pureagyRoot, runId, 'final.json'), JSON.stringify({
    status: 'SUCCESS',
    pureagy: { structured_output_valid: true, runner_exit_code: 0 },
    structured_output: {
      verdict,
      summary: 's',
      findings: [],
      coverage: [],
      unknowns: [],
    },
  }))
  return h.delegation.handlePureagyWait(agent, { runId })
}

test('review gate trips after 2 consecutive revise (and revise+block) pureagy verdicts and unlocks via reset', async () => {
  const h = makeReviewHarness()
  try {
    const agent = { id: 's1', session: { id: 's1', header: { cwd: h.pureagyRoot }, events: [] } }
    await runPureagyReviewVerdict(h, agent, 'revise')
    let gate = await h.store.getReviewGate('s1')
    assert.equal(gate.consecutiveRevise, 1)
    await runPureagyReviewVerdict(h, agent, 'block')
    gate = await h.store.getReviewGate('s1')
    assert.equal(gate.consecutiveRevise, 2)

    const denied = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Again', stage: 'dev' })
    assert.equal(denied.isError, true)
    assert.equal(denied.error.info.code, 'REVIEW_GATE_TRIPPED')
    assert.match(denied.error.message, /连续审查未通过已达上限/u)
    assert.match(denied.error.message, /根因/u)
    assert.match(denied.error.message, /二选一/u)
    assert.match(denied.error.message, /pure-review-unlock/u)

    await h.store.resetReviewGate('s1')
    const allowed = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Again after unlock', stage: 'dev' })
    assert.equal(allowed.isError, false)
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('review gate settlement is idempotent per runId, ignores insufficient_evidence, and approve resets counters', async () => {
  const h = makeReviewHarness()
  try {
    const agent = { id: 's2', session: { id: 's2', header: { cwd: h.pureagyRoot }, events: [] } }
    const first = await runPureagyReviewVerdict(h, agent, 'revise')
    assert.equal(first.isError, false)
    const runId = first.value.runId
    await h.delegation.handlePureagyWait(agent, { runId })
    await h.delegation.handlePureagyWait(agent, { runId })
    assert.equal((await h.store.getReviewGate('s2')).consecutiveRevise, 1)

    await runPureagyReviewVerdict(h, agent, 'insufficient_evidence')
    assert.equal((await h.store.getReviewGate('s2')).consecutiveRevise, 1)

    await h.store.updateReviewGate('s2', () => ({ dshReviewDispatches: 2 }))
    await runPureagyReviewVerdict(h, agent, 'approve')
    const gate = await h.store.getReviewGate('s2')
    assert.equal(gate.consecutiveRevise, 0)
    assert.equal(gate.dshReviewDispatches, 0)
    const allowed = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Next review', stage: 'dev' })
    assert.equal(allowed.isError, false)
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('dsh_subagent review dispatch gate rejects the 4th review, while delegate_design is unaffected', async () => {
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['subagents', {
      listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
      startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }),
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, normalizePureConfig({ roles: { review: { runner: 'dsh_subagent', provider: 'p', model: 'm' } } }))
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx)
  const agent = { id: 'dsh-sess', session: { id: 'dsh-sess', header: { cwd: '/tmp' }, events: [] } }

  for (let i = 0; i < 3; i++) {
    const res = await delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
    assert.equal(res.isError, false, `dispatch ${i + 1} should pass`)
  }
  const fourth = await delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
  assert.equal(fourth.isError, true)
  assert.equal(fourth.error.info.code, 'REVIEW_GATE_TRIPPED')
  // The dsh side counts dispatches, so its wording must not claim failed reviews.
  assert.match(fourth.error.message, /审查派发次数已达会话配额上限/u)
  assert.match(fourth.error.message, /根因/u)
  assert.match(fourth.error.message, /pure-review-unlock/u)
  assert.ok(!fourth.error.message.includes('连续审查未通过'), 'dispatch quota must not be reported as failed reviews')

  services.set('pureConfig', { getRole: () => ({ runner: 'dsh_subagent', provider: 'p', model: 'm' }) })
  const designDelegation = createRoleDelegation(ctx)
  const designRes = await designDelegation.dispatchRole(agent, 'design', { prompt: 'Design' })
  assert.equal(designRes.isError, false)
})

test('pureagy delegate_design is unaffected by tripped review gate', async () => {
  const h = makeReviewHarness()
  try {
    await h.store.updateReviewGate('s-design', () => ({ consecutiveRevise: 5, dshReviewDispatches: 5 }))
    const agent = { id: 's-design', session: { id: 's-design', header: { cwd: h.pureagyRoot }, events: [] } }
    const res = await h.delegation.dispatchRole(agent, 'design', { prompt: 'Design feature' })
    assert.equal(res.isError, false)
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy_wait deduplicates same (runId, timeoutSec) within 15s without re-spawning runner', async () => {
  const nowRef = { value: 10_000_000 }
  let waitSpawns = 0
  const h = makeReviewHarness({
    nowRef,
    spawnRunner: (_py, _runner, args) => {
      if (args[0] === 'start') {
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      }
      waitSpawns++
      return { status: 0, stdout: 'WAIT status=running', stderr: '' }
    },
  })
  try {
    const agent = { id: 's-dedup', session: { id: 's-dedup', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
    const runId = started.value.runId

    const r1 = await h.delegation.handlePureagyWait(agent, { runId, timeoutSec: 30 })
    assert.equal(r1.isError, false)
    assert.equal(r1.value.deduped, undefined)
    assert.equal(waitSpawns, 1)

    nowRef.value += 5_000
    const r2 = await h.delegation.handlePureagyWait(agent, { runId, timeoutSec: 30 })
    assert.equal(r2.value.deduped, true)
    assert.equal(waitSpawns, 1, 'must not spawn wait runner again within 15s')

    nowRef.value += 11_000
    const r3 = await h.delegation.handlePureagyWait(agent, { runId, timeoutSec: 30 })
    assert.equal(r3.value.deduped, undefined)
    assert.equal(waitSpawns, 2, 'after 15s window a fresh wait spawns')
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy_wait dedup never hides a terminal final.json inside the 15s window', async () => {
  const nowRef = { value: 20_000_000 }
  let waitSpawns = 0
  const h = makeReviewHarness({
    nowRef,
    spawnRunner: (_py, _runner, args) => {
      if (args[0] === 'start') {
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      }
      waitSpawns++
      return { status: 0, stdout: 'WAIT status=running', stderr: '' }
    },
  })
  try {
    const agent = { id: 's-dedup-terminal', session: { id: 's-dedup-terminal', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
    const runId = started.value.runId

    const r1 = await h.delegation.handlePureagyWait(agent, { runId, timeoutSec: 30 })
    assert.equal(r1.value.status, 'running')
    assert.equal(waitSpawns, 1)

    // The background run finishes inside the 15s dedup window: the next wait
    // must report the terminal payload instead of the cached "running".
    nowRef.value += 5_000
    writeFileSync(join(h.pureagyRoot, runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
      structured_output: { verdict: 'approve', summary: 'ok', findings: [], coverage: [], unknowns: [] },
    }))
    const r2 = await h.delegation.handlePureagyWait(agent, { runId, timeoutSec: 30 })
    assert.equal(r2.value.deduped, undefined)
    assert.equal(r2.value.terminal, true)
    assert.equal(r2.value.status, 'completed')
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('concurrent pureagy_wait on the same terminal review run settles the verdict exactly once', async () => {
  const h = makeReviewHarness()
  try {
    const agent = { id: 's-race', session: { id: 's-race', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
    const runId = started.value.runId
    writeFileSync(join(h.pureagyRoot, runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
      structured_output: { verdict: 'revise', summary: 's', findings: [], coverage: [], unknowns: [] },
    }))
    const [wA, wB] = await Promise.all([
      h.delegation.handlePureagyWait(agent, { runId }),
      h.delegation.handlePureagyWait(agent, { runId }),
    ])
    assert.equal(wA.isError, false)
    assert.equal(wB.isError, false)
    assert.equal(wA.value.status, 'completed')
    assert.equal(wB.value.status, 'completed')
    assert.equal((await h.store.getReviewGate('s-race')).consecutiveRevise, 1)
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy_wait settles from an existing final.json without spawning a wait probe', async () => {
  let waitSpawns = 0
  const h = makeReviewHarness({
    spawnRunner: (_py, _runner, args) => {
      if (args[0] === 'start') {
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      }
      waitSpawns++
      return { status: null, stdout: '', stderr: 'probe failed', error: new Error('wait probe failed') }
    },
  })
  try {
    const agent = { id: 's-no-probe', session: { id: 's-no-probe', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
    const { runId } = started.value
    writeFileSync(join(h.pureagyRoot, runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
      structured_output: { verdict: 'approve', summary: 'ok', findings: [], coverage: [], unknowns: [] },
    }))
    const w = await h.delegation.handlePureagyWait(agent, { runId })
    assert.equal(w.isError, false)
    assert.equal(w.value.status, 'completed')
    assert.equal(waitSpawns, 0, 'an existing final.json must be read directly instead of spawning a wait probe')
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('non-zero runner exit code is never settled as a review verdict or counted as out-of-spec', async () => {
  const h = makeReviewHarness()
  try {
    const agent = { id: 's-exit', session: { id: 's-exit', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev', specRef: 'SPEC.md' })
    const { runId } = started.value
    writeFileSync(join(h.pureagyRoot, runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: true, runner_exit_code: 1 },
      structured_output: {
        verdict: 'revise',
        summary: 's',
        findings: [{ title: 'a', specScope: 'out-of-spec' }],
        coverage: [],
        unknowns: [],
      },
    }))
    const w = await h.delegation.handlePureagyWait(agent, { runId })
    assert.equal(w.isError, false)
    assert.equal(w.value.status, 'failed')
    assert.equal(Object.hasOwn(w.value, 'outOfSpecCount'), false)
    assert.equal((await h.store.getReviewGate('s-exit'))?.consecutiveRevise ?? 0, 0)
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('review schema specScope is optional and validates enum; out-of-spec findings reported only with specRef', async () => {
  const schema = JSON.parse(readFileSync(new URL('../skills/pureagy/assets/review.schema.json', import.meta.url), 'utf8'))
  const itemSchema = schema.properties.findings.items
  const specScope = itemSchema.properties.specScope
  assert.ok(specScope)
  assert.equal(specScope.type, 'string')
  assert.deepEqual(specScope.enum, ['in-spec', 'out-of-spec'])
  assert.ok(!itemSchema.required.includes('specScope'))
  assert.equal(itemSchema.additionalProperties, false)

  const validateFindings = value => {
    if (typeof value !== 'object' || value === null) return false
    for (const k of itemSchema.required) if (!(k in value)) return false
    for (const k of Object.keys(value)) {
      if (!Object.hasOwn(itemSchema.properties, k)) return false
      const prop = itemSchema.properties[k]
      if (prop.type && typeof value[k] !== prop.type) return false
      if (prop.enum && !prop.enum.includes(value[k])) return false
    }
    return true
  }
  const baseFinding = {
    severity: 'P1', category: 'bug', title: 't', evidence: 'e',
    impact: 'i', recommendation: 'r', confidence: 'high',
  }
  assert.equal(validateFindings(baseFinding), true)
  assert.equal(validateFindings({ ...baseFinding, specScope: 'out-of-spec' }), true)
  assert.equal(validateFindings({ ...baseFinding, specScope: 'partial' }), false)

  const h = makeReviewHarness()
  try {
    const agent = { id: 's-spec', session: { id: 's-spec', header: { cwd: h.pureagyRoot }, events: [] } }
    const r1 = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev', specRef: 'SPEC.md' })
    writeFileSync(join(h.pureagyRoot, r1.value.runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
      structured_output: {
        verdict: 'revise',
        summary: 's',
        findings: [
          { title: 'a', specScope: 'out-of-spec' },
          { title: 'b', specScope: 'out-of-spec' },
          { title: 'c', specScope: 'in-spec' },
        ],
        coverage: [],
        unknowns: [],
      },
    }))
    const w1 = await h.delegation.handlePureagyWait(agent, { runId: r1.value.runId })
    assert.equal(w1.value.outOfSpecCount, 2)
    assert.match(w1.value.outOfSpecNotice, /2 条 out-of-spec/u)
    assert.ok(Buffer.byteLength(JSON.stringify(w1.value.result), 'utf8') <= 6 * 1024)

    // 未传 specRef：即使 findings 真带 out-of-spec 也必须降级为 in-spec（不附加字段）
    const r2 = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review without spec', stage: 'dev' })
    writeFileSync(join(h.pureagyRoot, r2.value.runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
      structured_output: {
        verdict: 'revise',
        summary: 's',
        findings: [
          { title: 'a', specScope: 'out-of-spec' },
          { title: 'b', specScope: 'out-of-spec' },
        ],
        coverage: [],
        unknowns: [],
      },
    }))
    const w2 = await h.delegation.handlePureagyWait(agent, { runId: r2.value.runId })
    assert.equal(Object.hasOwn(w2.value, 'outOfSpecCount'), false)
    assert.equal(Object.hasOwn(w2.value, 'outOfSpecNotice'), false)

    // 传了 specRef 但 structured_output 未通过 schema 校验：脏输出里的 findings 不得计数
    await h.store.resetReviewGate('s-spec')
    const r3 = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review invalid output', stage: 'dev', specRef: 'SPEC.md' })
    writeFileSync(join(h.pureagyRoot, r3.value.runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: false, runner_exit_code: 3 },
      structured_output: {
        verdict: 'revise',
        summary: 's',
        findings: [
          { title: 'a', specScope: 'out-of-spec' },
          { title: 'b', specScope: 'out-of-spec' },
        ],
        coverage: [],
        unknowns: [],
      },
    }))
    const w3 = await h.delegation.handlePureagyWait(agent, { runId: r3.value.runId })
    assert.equal(Object.hasOwn(w3.value, 'outOfSpecCount'), false)
    assert.equal(Object.hasOwn(w3.value, 'outOfSpecNotice'), false)
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('state-store review gate validates sessionId and GC cleans 7-day stale review gates', async () => {
  let clock = 1_000_000
  const storage = createMemoryStorage()
  const ctx = { get: k => (k === 'storage' ? storage : undefined), logger: { warn() {} } }
  const store = createStateStore(ctx, { now: () => clock })
  assert.equal(await store.getReviewGate(''), undefined)
  assert.equal(await store.getReviewGate(null), undefined)
  await assert.rejects(() => store.updateReviewGate('', {}), TypeError)
  await assert.rejects(() => store.resetReviewGate(''), TypeError)

  await store.updateReviewGate('sess/a:b', rec => ({ consecutiveRevise: rec.consecutiveRevise + 1 }))
  assert.equal((await store.getReviewGate('sess/a:b')).consecutiveRevise, 1)
  assert.ok([...storage.map.keys()].every(k => /^[a-zA-Z0-9_-]+$/u.test(k)))

  clock += SEVEN_DAYS_MS + 1
  await store.updateReviewGate('sess-fresh', () => ({ consecutiveRevise: 1 }))
  const gc = await store.runLazyGc({ force: true })
  assert.equal(gc.reviewGatesRemoved, 1)
  assert.equal(await store.getReviewGate('sess/a:b'), undefined)
  assert.ok(await store.getReviewGate('sess-fresh'))

  // claimPureagyGateSettled is an atomic one-shot claim for the verdict write-back.
  await store.reservePureagyRun({ runId: 'run-claim', runDir: '/tmp/claim', parentSessionId: 'sess-claim', role: 'review' })
  const claims = await Promise.all([
    store.claimPureagyGateSettled('run-claim'),
    store.claimPureagyGateSettled('run-claim'),
  ])
  assert.deepEqual(claims.sort(), [false, true])
  assert.equal(await store.claimPureagyGateSettled('run-claim'), false)
  assert.equal(await store.claimPureagyGateSettled('missing-run'), false)
})
