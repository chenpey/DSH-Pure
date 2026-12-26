import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
import { classifySession, isVerifiedUserForkRoot } from '../plugin/lib/session-classifier.js'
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

  // Real DSH rc.5 descriptor shape (no childId in payload): if the descriptor
  // event sits in the session's own suffix (`seq >= inheritedEventCount` or
  // `isOwnSeq(seq) === true`), it is the managed subagent itself, never a user fork.
  const ownDescriptorSubagent = {
    id: 'own-desc-child-1',
    session: {
      id: 'own-desc-child-1',
      header: { version: 4, id: 'own-desc-child-1', createdAt: 4, isSeeded: true },
      inheritedEventCount: 3,
      snapshotEvents: () => [{
        type: 'subagent/descriptor',
        seq: 3,
        time: 2000,
        data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'DSH-Pure dev' },
      }],
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: ownDescriptorSubagent }), /no role record found/)

  // Any non-null origin (e.g. `side` or `rewind`) is never exempted as a user fork root.
  const sideOriginAgent = {
    id: 'side-origin-1',
    session: {
      id: 'side-origin-1',
      header: { version: 4, id: 'side-origin-1', createdAt: 5, isSeeded: true, origin: 'side' },
      inheritedEventCount: 1,
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  assert.equal(isVerifiedUserForkRoot(sideOriginAgent), false)
  await assert.rejects(() => delegation.onAgentCreated({ agent: sideOriginAgent }), /no role record found/)

  // Authoritative `origin: 'subagent'` must override even legacy verified fork metadata.
  const forgedFork = {
    id: 'forged-fork-1',
    session: {
      id: 'forged-fork-1',
      header: {
        origin: 'subagent',
        isSeeded: true,
        userForkRoot: { verified: true, isIndependentRoot: true },
      },
      inheritedEventCount: 2,
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  assert.equal(isVerifiedUserForkRoot(forgedFork), false)
  assert.equal(isVerifiedUserForkRoot({ session: { header: { isSeeded: true }, inheritedEventCount: Infinity } }), false)

  // Missing seq on descriptor without event or explicit verified fork meta stays fail-closed.
  const noSeqSeeded = {
    id: 'no-seq-seeded-1',
    session: {
      id: 'no-seq-seeded-1',
      header: { isSeeded: true },
      inheritedEventCount: 2,
      subagentDescriptor: { version: 3, mode: 'continuable' },
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: noSeqSeeded }), /no role record found/)

  // Real user fork that exposes BOTH `session.subagentDescriptor` AND the inherited
  // `subagent/descriptor` event (seq < inheritedEventCount) must preserve `seq` and be exempted.
  const fastPathUserFork = {
    id: 'fast-path-user-fork-1',
    session: {
      id: 'fast-path-user-fork-1',
      header: { version: 4, id: 'fast-path-user-fork-1', createdAt: 7, isSeeded: true },
      inheritedEventCount: 2,
      subagentDescriptor: { version: 3, mode: 'continuable', provider: 'spawn', label: 'DSH-Pure dev' },
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  const fastPathRes = await delegation.onAgentCreated({ agent: fastPathUserFork })
  assert.deepEqual(fastPathRes, { action: 'allow', kind: 'user_fork_root' })

  // `session.isOwnSeq(seq) === true` marks the descriptor as created by this session (never exempted).
  const ownSeqFnAgent = {
    id: 'own-seq-fn-1',
    session: {
      id: 'own-seq-fn-1',
      header: { isSeeded: true },
      inheritedEventCount: 5,
      isOwnSeq: seq => seq === descriptorEvent.seq,
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: ownSeqFnAgent }), /no role record found/)

  // When an inherited ancestor descriptor (seq 0) is followed by an own appended descriptor (seq 3),
  // reverse scan must pick the latest (own) descriptor: never fail-open as user_fork_root, and
  // never falsely trigger childIdMismatch on a valid managed subagent.
  const multiDescriptorForkShim = {
    id: 'multi-desc-unregistered-1',
    session: {
      id: 'multi-desc-unregistered-1',
      header: { isSeeded: true },
      inheritedEventCount: 2,
      snapshotEvents: () => [
        { type: 'subagent/descriptor', seq: 0, data: { childId: 'ancestor-child' } },
        { type: 'subagent/descriptor', seq: 3, data: { childId: 'multi-desc-unregistered-1' } },
      ],
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: multiDescriptorForkShim }), /no role record found/)

  await store.reserveSubagent({ childId: 'multi-desc-valid-1', parentSessionId: 'p1', role: 'scout', allowedTools: ROLE_TOOL_ALLOWLISTS.scout })
  let multiDescAllow = null
  const multiDescriptorValid = {
    id: 'multi-desc-valid-1',
    session: {
      id: 'multi-desc-valid-1',
      header: { isSeeded: true, origin: 'subagent' },
      inheritedEventCount: 2,
      snapshotEvents: () => [
        { type: 'subagent/descriptor', seq: 0, data: { childId: 'ancestor-child' } },
        { type: 'subagent/descriptor', seq: 3, data: { childId: 'multi-desc-valid-1' } },
      ],
    },
    ctx: { tools: { restrict: spec => { multiDescAllow = spec.allow } }, on() {} },
  }
  const multiDescRes = await delegation.onAgentCreated({ agent: multiDescriptorValid })
  assert.equal(multiDescRes.action, 'restricted')
  assert.deepEqual(multiDescAllow, ['read', 'glob', 'grep'])

  // Non-integer / NaN seq must be treated as absent (null) and remain fail-closed without explicit verified fork meta.
  const nanSeqAgent = {
    id: 'nan-seq-1',
    session: {
      id: 'nan-seq-1',
      header: { isSeeded: true },
      inheritedEventCount: 2,
      snapshotEvents: () => [{ type: 'subagent/descriptor', seq: Number.NaN, data: { version: 3 } }],
    },
    ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: nanSeqAgent }), /no role record found/)

  // A descriptor event with `seq` needs a numeric `inheritedEventCount` to prove it was
  // inherited: without one, even explicit verified fork metadata stays on the managed side.
  for (const inheritedEventCount of [undefined, Number.NaN]) {
    const unprovenInheritance = {
      id: `unproven-inherited-${String(inheritedEventCount)}`,
      session: {
        id: `unproven-inherited-${String(inheritedEventCount)}`,
        header: { isSeeded: true, userForkRoot: { verified: true, isIndependentRoot: true } },
        inheritedEventCount,
        snapshotEvents: () => [descriptorEvent],
      },
      ctx: { tools: { restrict() {}, getAll: () => [] }, on() {} },
    }
    await assert.rejects(
      () => delegation.onAgentCreated({ agent: unprovenInheritance }),
      /no role record found/,
      `inheritedEventCount=${String(inheritedEventCount)} must not exempt an own-unknown descriptor`,
    )
  }

  // Tampered storage allowedTools cannot escalate a role beyond ROLE_TOOL_ALLOWLISTS.
  await store.reserveSubagent({ childId: 'tampered-scout-1', parentSessionId: 'p1', role: 'scout', allowedTools: ['read', 'bash', 'write'] })
  let restrictedAllow = null
  const tamperedScout = {
    id: 'tampered-scout-1',
    session: {
      id: 'tampered-scout-1',
      inheritedEventCount: 0,
      header: { version: 4, id: 'tampered-scout-1', createdAt: 6, isSeeded: false, origin: 'subagent', parentSession: 'p1' },
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict: spec => { restrictedAllow = spec.allow } }, on() {} },
  }
  const tamperedRes = await delegation.onAgentCreated({ agent: tamperedScout })
  assert.equal(tamperedRes.action, 'restricted')
  assert.deepEqual(restrictedAllow, ['read'])

  // Empty stored `allowedTools: []` stays empty (strict intersection, never falls back to full roleAllow).
  await store.reserveSubagent({ childId: 'empty-allow-scout-1', parentSessionId: 'p1', role: 'scout', allowedTools: [] })
  let emptyRestrictedAllow = null
  const emptyAllowScout = {
    id: 'empty-allow-scout-1',
    session: {
      id: 'empty-allow-scout-1',
      inheritedEventCount: 0,
      header: { version: 4, id: 'empty-allow-scout-1', createdAt: 8, isSeeded: false, origin: 'subagent', parentSession: 'p1' },
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: { tools: { restrict: spec => { emptyRestrictedAllow = spec.allow } }, on() {} },
  }
  const emptyAllowRes = await delegation.onAgentCreated({ agent: emptyAllowScout })
  assert.equal(emptyAllowRes.action, 'restricted')
  assert.deepEqual(emptyRestrictedAllow, [])

  // Unknown/corrupt `record.role` must fail closed with lockdown + throw (never silently restrict to []).
  await store.reserveSubagent({ childId: 'bad-role-1', parentSessionId: 'p1', role: 'bogus_role', allowedTools: ['read'] })
  let badRoleLocked = false
  const badRoleAgent = {
    id: 'bad-role-1',
    session: {
      id: 'bad-role-1',
      inheritedEventCount: 0,
      header: { version: 4, id: 'bad-role-1', createdAt: 9, isSeeded: false, origin: 'subagent', parentSession: 'p1' },
      snapshotEvents: () => [descriptorEvent],
    },
    ctx: {
      tools: { restrict: spec => { if (Array.isArray(spec?.allow) && spec.allow.length === 0) badRoleLocked = true } },
      on() {},
    },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: badRoleAgent }), /unknown or invalid role/)
  assert.equal(badRoleLocked, true, 'invalid record.role must trigger fail-closed lockDownSubagent')

  // If session classification throws, onAgentCreated must still lock down the agent fail-closed.
  let locked = false
  const throwingAgent = {
    id: 'throw-child-1',
    session: {
      get events() { throw new Error('corrupt session events') },
    },
    ctx: {
      tools: { restrict: opts => { if (Array.isArray(opts?.allow) && opts.allow.length === 0) locked = true } },
      on() {},
    },
  }
  await assert.rejects(() => delegation.onAgentCreated({ agent: throwingAgent }), /session classification failed/)
  assert.equal(locked, true, 'throwing classification must trigger fail-closed lockDownSubagent')
})

test('lockDownSubagent warns per failed layer and emits a summary warning when all three layers fail', async () => {
  const { delegation, ctx } = makeHarness()
  const warnings = []
  ctx.logger = { warn: msg => warnings.push(String(msg)) }
  const agent = {
    id: 'lockdown-all-fail-1',
    session: {
      get events() { throw new Error('corrupt session events') },
    },
    ctx: {
      tools: {
        getAll: () => [{ name: 'read' }, { name: 'bash' }],
        restrict: () => { throw new Error('restrict unavailable') },
      },
      on: () => { throw new Error('on unavailable') },
    },
  }

  await assert.rejects(() => delegation.onAgentCreated({ agent }), /session classification failed/)
  assert.ok(
    warnings.some(w => /layer 1/.test(w) && /allow/.test(w) && w.includes('restrict unavailable') && w.includes('session classification failed')),
    `expected layer 1 failure warning with reason, got: ${JSON.stringify(warnings)}`,
  )
  assert.ok(
    warnings.some(w => /layer 2/.test(w) && /deny/.test(w) && w.includes('restrict unavailable') && w.includes('session classification failed')),
    `expected layer 2 failure warning with reason, got: ${JSON.stringify(warnings)}`,
  )
  assert.ok(
    warnings.some(w => /layer 3/.test(w) && /pre-execute/.test(w) && w.includes('on unavailable') && w.includes('session classification failed')),
    `expected layer 3 failure warning with reason, got: ${JSON.stringify(warnings)}`,
  )
  assert.ok(
    warnings.some(w => /all three lockdown layers failed/.test(w) && w.includes('lockdown-all-fail-1') && w.includes('session classification failed')),
    `expected summary warning when all three layers fail, got: ${JSON.stringify(warnings)}`,
  )
})

test('lockDownSubagent treats missing restrict and on hooks as failed layers and still throws fail-closed', async () => {
  const { delegation, ctx } = makeHarness()
  const warnings = []
  ctx.logger = { warn: msg => warnings.push(String(msg)) }
  const agent = {
    id: 'lockdown-missing-stubs-1',
    session: {
      get events() { throw new Error('corrupt session events') },
    },
    ctx: {},
  }

  await assert.rejects(() => delegation.onAgentCreated({ agent }), /session classification failed/)
  assert.ok(warnings.some(w => w.includes('layer 1') && w.includes('tools.restrict is not available')), `expected layer 1 missing-stub warning, got: ${JSON.stringify(warnings)}`)
  assert.ok(warnings.some(w => w.includes('layer 2') && w.includes('tools.restrict is not available')), `expected layer 2 missing-stub warning, got: ${JSON.stringify(warnings)}`)
  assert.ok(warnings.some(w => w.includes('layer 3') && w.includes('ctx.on is not available')), `expected layer 3 missing-stub warning, got: ${JSON.stringify(warnings)}`)
  assert.ok(warnings.some(w => w.includes('all three lockdown layers failed')), `expected summary warning, got: ${JSON.stringify(warnings)}`)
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

  assert.equal(registered.size, 8)
  assert.ok(registered.has('pure_get_config'), 'pure_get_config must be registered alongside delegation tools')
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

test('compactPureagyFinalJson gates the response excerpt on the unified success predicate and bounds multi-byte text', () => {
  const maxBytes = 6 * 1024
  // `runner_exit_code !== 0` is never a verdict (isValidStructuredSuccess), so a
  // response excerpt must stay visible for debugging instead of being dropped.
  const nonZeroExit = compactPureagyFinalJson({
    status: 'SUCCESS',
    response: 'R'.repeat(50_000),
    structured_output: { verdict: 'approve', findings: [] },
    pureagy: { structured_output_valid: true, runner_exit_code: 1 },
  }, '/tmp/run/final.json')
  assert.equal(nonZeroExit.responseTruncated, true)
  assert.equal(typeof nonZeroExit.response, 'string')
  assert.ok(nonZeroExit.response.length > 0)
  assert.ok(Buffer.byteLength(JSON.stringify(nonZeroExit), 'utf8') <= maxBytes)

  // 4096 CJK chars are ~12 KiB of UTF-8: the excerpt shrinks to the remaining
  // byte budget instead of dropping the whole response into the summary fallback.
  const cjk = compactPureagyFinalJson({
    status: 'ERROR',
    response: '错'.repeat(4096),
    pureagy: { structured_output_valid: false, runner_exit_code: 2 },
  }, '/tmp/run/final.json')
  assert.equal(cjk.result_truncated, undefined, 'a multi-byte response must not force the metadata-only fallback')
  assert.equal(cjk.responseTruncated, true)
  assert.equal(cjk.responseBytes, 4096 * 3)
  assert.ok(cjk.response.length > 1000)
  assert.equal(cjk.response, '错'.repeat(cjk.response.length), 'no multi-byte character is cut in half')
  assert.ok(Buffer.byteLength(JSON.stringify(cjk), 'utf8') <= maxBytes)

  // Huge `pureagy` metadata is slimmed before the cap is measured, so a valid
  // structured result never degrades because warnings/init are large.
  const bigMeta = compactPureagyFinalJson({
    status: 'SUCCESS',
    structured_output: { verdict: 'approve', findings: [] },
    pureagy: {
      structured_output_valid: true,
      runner_exit_code: 0,
      warnings: ['w'.repeat(50_000)],
      init: { tools: 't'.repeat(50_000) },
    },
  }, '/tmp/run/final.json')
  assert.deepEqual(bigMeta.structured_output, { verdict: 'approve', findings: [] })
  assert.equal(Object.hasOwn(bigMeta, 'result_truncated'), false)
  assert.equal(bigMeta.pureagy.runner_exit_code, 0)
  assert.equal(Object.hasOwn(bigMeta.pureagy, 'warnings'), false)
  assert.equal(Object.hasOwn(bigMeta.pureagy, 'init'), false)
  assert.ok(Buffer.byteLength(JSON.stringify(bigMeta), 'utf8') <= maxBytes)
})

test('pureagy review brief carries the frozen specRef pointer and keeps the prompt verbatim', async () => {
  let briefText = null
  const h = makeReviewHarness({
    spawnRunner: (_py, _runner, args) => {
      if (args[0] === 'start') {
        briefText = readFileSync(args[args.indexOf('--brief-file') + 1], 'utf8')
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      }
      return { status: 0, stdout: 'WAIT status=running', stderr: '' }
    },
  })
  try {
    const agent = { id: 's-spec', session: { id: 's-spec', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', {
      prompt: 'Review the diff',
      stage: 'dev',
      specRef: '  docs/frozen\nSPEC.md\n',
    })
    assert.equal(started.isError, false)
    // A multi-line specRef is collapsed onto one line so it cannot inject brief lines.
    assert.match(briefText, /^冻结规格（specRef）：docs\/frozen SPEC\.md$/mu)
    assert.match(briefText, /specScope/u)
    assert.ok(briefText.endsWith('Review the diff'), 'the caller prompt stays verbatim after the header')

    await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review only', stage: 'dev' })
    assert.equal(briefText, 'Review only', 'without specRef the brief is the prompt as-is')
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy_wait bounds the still-running progress excerpt', async () => {
  const h = makeReviewHarness({
    spawnRunner: (_py, _runner, args) => {
      if (args[0] === 'start') {
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      }
      return { status: 0, stdout: `WAIT status=running ${'p'.repeat(20_000)}`, stderr: '' }
    },
  })
  try {
    const agent = { id: 's-progress', session: { id: 's-progress', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
    const w = await h.delegation.handlePureagyWait(agent, { runId: started.value.runId })
    assert.equal(w.isError, false)
    assert.equal(w.value.status, 'running')
    assert.equal(w.value.progress.length, 1025, '1024-char cap plus the ellipsis marker')
    assert.ok(w.value.progress.endsWith('…'))
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('delegation fails closed without a parentSessionId and validates maxActiveShards', async () => {
  const { ctx, store, delegation } = makeHarness()
  for (const badAgent of [null, { id: '', session: { id: '' } }, { id: '   ', session: { id: '   ' } }]) {
    const res = await delegation.dispatchRole(badAgent, 'dev', { prompt: 'Shard' })
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'MISSING_PARENT_SESSION')
  }
  for (const badCap of [0, -1, 1.5, Number.NaN, 21]) {
    assert.throws(
      () => createRoleDelegation(ctx, { activeHandles: store.activeHandles, maxActiveShards: badCap }),
      /maxActiveShards must be an integer in 1\.\.20/u,
    )
  }
})

test('compactPureagyFinalJson bounds warnings, preserves verdict/summary/hint on fallback, and boundProgress keeps astral chars intact', async () => {
  const compacted = compactPureagyFinalJson({
    status: 'FAILED',
    pureagy: { warnings: ['w'.repeat(4000), 'second warning'], init: { tools: ['a', 'b'] } },
    response: 'short error',
  }, '/tmp/final.json')
  assert.equal(Object.hasOwn(compacted.pureagy ?? {}, 'init'), false, 'raw non-whitelisted pureagy fields must not leak')
  assert.equal(compacted.pureagy.warnings.length, 2, 'bounded warnings stay visible for structured_output_valid=false diagnostics')
  assert.equal(compacted.pureagy.warnings[0].length, 200)
  assert.equal(compacted.response, 'short error')

  // Oversized structured_output fallback preserves verdict, summary, and final_file hint.
  const oversized = compactPureagyFinalJson({
    status: 'SUCCESS',
    pureagy: { structured_output_valid: true, runner_exit_code: 0 },
    structured_output: { verdict: 'revise', summary: 'Found 3 issues', findings: Array.from({ length: 100 }, () => 'f'.repeat(200)) },
  }, '/tmp/big-final.json')
  assert.equal(oversized.result_truncated, true)
  assert.equal(oversized.verdict, 'revise')
  assert.equal(oversized.summary, 'Found 3 issues')
  assert.equal(oversized.final_file, '/tmp/big-final.json')
  assert.match(oversized.hint, /final_file/u)

  // H1 & B-N1: orphaned non-terminal pureagy runs past their hardDeadlineAt are lazily
  // expired; if a valid final.json is already on disk, settle to `completed` instead
  // of blindly overwriting it as `timed_out`.
  let clock = 1_000_000
  const ttlHarness = makeHarness({ now: () => clock })
  const finishedDir = mkdtempSync(join(tmpdir(), 'dsh-pure-ttl-final-'))
  try {
    writeFileSync(join(finishedDir, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      structured_output: { verdict: 'approve', findings: [] },
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
    }))
    await ttlHarness.store.reservePureagyRun({
      runId: 'agy-orphan-1',
      runDir: '/tmp/orphan-1-nonexistent',
      parentSessionId: 'parent-ttl',
      role: 'review',
      hardDeadlineAt: clock + 60_000,
    })
    await ttlHarness.store.reservePureagyRun({
      runId: 'agy-finished-1',
      runDir: finishedDir,
      parentSessionId: 'parent-ttl',
      role: 'design',
      hardDeadlineAt: clock + 60_000,
    })
    clock += 120_000
    const capHarness = createRoleDelegation(ttlHarness.ctx, {
      activeHandles: ttlHarness.store.activeHandles,
      now: () => clock,
      maxActiveShards: 1,
    })
    const dshAgent = { id: 'parent-ttl', session: { id: 'parent-ttl', header: { cwd: '/tmp' }, events: [] } }
    // Both expired runs are lazily released; the one with final.json settles as `completed`.
    const res = await capHarness.dispatchRole(dshAgent, 'dev', { prompt: 'Work' })
    assert.notEqual(res.error?.info?.code, 'CONCURRENCY_LIMIT_REACHED')
    assert.equal((await ttlHarness.store.getPureagyRun('agy-orphan-1')).status, 'timed_out')
    assert.equal((await ttlHarness.store.getPureagyRun('agy-finished-1')).status, 'completed')
  } finally {
    rmSync(finishedDir, { recursive: true, force: true })
  }

  // 600 emoji = 1200 UTF-16 code units (> 1024), but 600 code points (<= 1024): no spurious ellipsis.
  const emojiLine = `WAIT status=running ${'🚀'.repeat(600)}`
  const h = makeReviewHarness({
    spawnRunner: (_py, _runner, args) => {
      if (args[0] === 'start') {
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      }
      return { status: 0, stdout: emojiLine, stderr: '' }
    },
  })
  try {
    const agent = { id: 's-emoji', session: { id: 's-emoji', header: { cwd: h.pureagyRoot }, events: [] } }
    const started = await h.delegation.dispatchRole(agent, 'review', { prompt: 'Review', stage: 'dev' })
    const w = await h.delegation.handlePureagyWait(agent, { runId: started.value.runId })
    assert.equal(w.isError, false)
    assert.equal(w.value.progress, emojiLine)
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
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

test('no session-level review gate: sequential pureagy revise/block reviews are never hard-blocked', async () => {
  const h = makeReviewHarness()
  try {
    const agent = { id: 's1', session: { id: 's1', header: { cwd: h.pureagyRoot }, events: [] } }
    for (const verdict of ['revise', 'block', 'revise', 'approve']) {
      const res = await runPureagyReviewVerdict(h, agent, verdict)
      assert.equal(res.isError, false, `verdict ${verdict} should not trip any session review gate`)
    }
  } finally {
    rmSync(h.pureagyRoot, { recursive: true, force: true })
  }
})

test('shared 6-shard active concurrency cap spans dev + review + pureagy and frees slots on completion', async () => {
  const resolvers = new Map()
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-conc-agy-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([
      ['storage', storage],
      ['subagents', {
        listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
        startActivation: async opts => ({
          childId: opts.childId,
          result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
          dispose: async () => {},
        }),
      }],
    ])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, normalizePureConfig({
      roles: {
        dev: { runner: 'dsh_subagent', provider: 'p', model: 'm' },
        review: { runner: 'dsh_subagent', provider: 'p', model: 'm' },
        design: { runner: 'pureagy', model: 'des-high', totalTimeoutSec: 900 },
      },
    }))
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: (_py, _runner, args) => {
        if (args[0] === 'start') {
          const runDir = args[args.indexOf('--run-dir') + 1]
          mkdirSync(runDir, { recursive: true })
          writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
          return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
        }
        return { status: 0, stdout: 'WAIT status=running', stderr: '' }
      },
    })

    const agentA = { id: 'sess-a', session: { id: 'sess-a', header: { cwd: pureagyRoot }, events: [] } }
    const agentB = { id: 'sess-b', session: { id: 'sess-b', header: { cwd: pureagyRoot }, events: [] } }

    // Launch 2 dev + 3 review (dsh_subagent) + 1 design (pureagy) = 6 active shards
    const dev1 = await delegation.dispatchRole(agentA, 'dev', { prompt: 'Dev 1' })
    const dev2 = await delegation.dispatchRole(agentA, 'dev', { prompt: 'Dev 2' })
    const rev1 = await delegation.dispatchRole(agentA, 'review', { prompt: 'Rev 1', stage: 'dev' })
    const rev2 = await delegation.dispatchRole(agentA, 'review', { prompt: 'Rev 2', stage: 'dev' })
    const rev3 = await delegation.dispatchRole(agentA, 'review', { prompt: 'Rev 3', stage: 'dev' })
    const des1 = await delegation.dispatchRole(agentA, 'design', { prompt: 'Design 1' })
    for (const r of [dev1, dev2, rev1, rev2, rev3, des1]) {
      assert.equal(r.isError, false)
    }

    // 7th active shard in sess-a is rejected with CONCURRENCY_LIMIT_REACHED
    const seventh = await delegation.dispatchRole(agentA, 'review', { prompt: 'Rev 4', stage: 'dev' })
    assert.equal(seventh.isError, true)
    assert.equal(seventh.error.info.code, 'CONCURRENCY_LIMIT_REACHED')
    assert.match(seventh.error.message, /6 个在途分片/u)

    // Another session (sess-b) has its own 6-shard concurrency budget
    const otherSess = await delegation.dispatchRole(agentB, 'dev', { prompt: 'Other session dev' })
    assert.equal(otherSess.isError, false)

    // Completing one dsh_subagent shard immediately frees a slot in sess-a
    resolvers.get(dev1.value.childId)({ stopReason: 'completed' })
    await new Promise(r => setTimeout(r, 10))
    const afterDshFinish = await delegation.dispatchRole(agentA, 'review', { prompt: 'Rev 4 after slot freed', stage: 'dev' })
    assert.equal(afterDshFinish.isError, false)

    // Full again -> rejected
    const fullAgain = await delegation.dispatchRole(agentA, 'dev', { prompt: 'Dev 3' })
    assert.equal(fullAgain.isError, true)
    assert.equal(fullAgain.error.info.code, 'CONCURRENCY_LIMIT_REACHED')

    // Completing the pureagy run also frees a slot
    writeFileSync(join(pureagyRoot, des1.value.runId, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
      structured_output: { summary: 'ok' },
    }))
    await delegation.handlePureagyWait(agentA, { runId: des1.value.runId })
    const afterPureagyFinish = await delegation.dispatchRole(agentA, 'dev', { prompt: 'Dev 3 after pureagy done' })
    assert.equal(afterPureagyFinish.isError, false)
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('workflow.maxActiveShards caps dispatches and a volatile config edit raises it for the next dispatch', async () => {
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['subagents', {
      listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
      startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }),
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  const roles = { dev: { runner: 'dsh_subagent', provider: 'p', model: 'm' } }
  applyConfig(ctx, normalizePureConfig({ roles, workflow: { maxActiveShards: 1 } }))
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx)
  const agent = { id: 'cap-sess', session: { id: 'cap-sess', header: { cwd: process.cwd() }, events: [] } }

  const first = await delegation.dispatchRole(agent, 'dev', { prompt: 'Dev 1' })
  assert.equal(first.isError, false)
  const blocked = await delegation.dispatchRole(agent, 'dev', { prompt: 'Dev 2' })
  assert.equal(blocked.isError, true)
  assert.equal(blocked.error.info.code, 'CONCURRENCY_LIMIT_REACHED')
  assert.match(blocked.error.message, /1 个在途分片/u)

  // A `.volatile()` edit is re-read on the next dispatch (no preset re-mount).
  await ctx.get('pureConfig').update(normalizePureConfig({ roles, workflow: { maxActiveShards: 2 } }), { persist: false })
  const second = await delegation.dispatchRole(agent, 'dev', { prompt: 'Dev 2 after raise' })
  assert.equal(second.isError, false)
  const blockedAgain = await delegation.dispatchRole(agent, 'dev', { prompt: 'Dev 3' })
  assert.equal(blockedAgain.isError, true)
  assert.equal(blockedAgain.error.info.code, 'CONCURRENCY_LIMIT_REACHED')
  assert.match(blockedAgain.error.message, /2 个在途分片/u)
})

test('workflow.maxActiveShards fails closed with INVALID_CONFIG and the internals override wins over config', async () => {
  const makeHarness = (maxActiveShards, override) => {
    const storage = createMemoryStorage()
    const services = new Map([
      ['storage', storage],
      ['pureConfig', {
        get: () => ({ workflow: { maxActiveShards } }),
        getRole: () => ({ runner: 'dsh_subagent', provider: 'p', model: 'm', reasoningEffort: 'high' }),
      }],
      ['subagents', {
        listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
        startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }),
      }],
    ])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    return createRoleDelegation(ctx, override)
  }
  const agent = id => ({ id, session: { id, header: { cwd: process.cwd() }, events: [] } })

  for (const bad of [0, 21, 1.5, '6']) {
    const delegation = makeHarness(bad)
    const res = await delegation.dispatchRole(agent(`bad-${String(bad)}`), 'dev', { prompt: 'Dev' })
    assert.equal(res.isError, true, `maxActiveShards=${String(bad)} must be rejected`)
    assert.equal(res.error.info.code, 'INVALID_CONFIG')
  }

  // Tests/embedders can pin a tighter cap via internals; it wins over config.
  const delegation = makeHarness(3, { maxActiveShards: 1 })
  const parent = agent('override-sess')
  assert.equal((await delegation.dispatchRole(parent, 'dev', { prompt: 'Dev 1' })).isError, false)
  const blocked = await delegation.dispatchRole(parent, 'dev', { prompt: 'Dev 2' })
  assert.equal(blocked.isError, true)
  assert.equal(blocked.error.info.code, 'CONCURRENCY_LIMIT_REACHED')
  assert.match(blocked.error.message, /1 个在途分片/u)
})

test('concurrent Promise.all fan-out enforces the 6-shard ceiling without race conditions', async () => {
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['subagents', {
      listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
      startActivation: async opts => {
        await new Promise(r => setTimeout(r, 15))
        return { childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }
      },
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, normalizePureConfig({ roles: { dev: { runner: 'dsh_subagent', provider: 'p', model: 'm' } } }))
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx)
  const agent = { id: 'sess-race', session: { id: 'sess-race', header: { cwd: '/tmp' }, events: [] } }

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => delegation.dispatchRole(agent, 'dev', { prompt: `Shard ${i}` })),
  )
  const ok = results.filter(r => !r.isError)
  const denied = results.filter(r => r.isError && r.error.info.code === 'CONCURRENCY_LIMIT_REACHED')
  assert.equal(ok.length, 6)
  assert.equal(denied.length, 2)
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

test('concurrent pureagy_wait on the same terminal review run succeeds idempotently', async () => {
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

test('pureagy start failure without supervisor artifacts frees the concurrency slot (no permanent leak)', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-conc-startfail-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, normalizePureConfig({ roles: { design: { runner: 'pureagy', model: 'des-high', totalTimeoutSec: 900 } } }))
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => ({ status: null, stdout: '', stderr: '', error: new Error('spawn python3 ENOENT') }),
    })
    const agent = { id: 'sess-leak', session: { id: 'sess-leak', header: { cwd: pureagyRoot }, events: [] } }
    for (let i = 0; i < 6; i++) {
      const r = await delegation.dispatchRole(agent, 'design', { prompt: `try ${i}` })
      assert.equal(r.error.info.code, 'PUREAGY_START_FAILED')
    }
    const runs = await store.listPureagyRunsByParent('sess-leak')
    assert.equal(runs.length, 6)
    for (const run of runs) assert.equal(run.status, 'aborted')
    // dev (dsh_subagent) dispatch for this session must still be allowed
    services.set('subagents', { listAuthorizedModels: async () => [], startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}) }) })
    const dev = await delegation.dispatchRole(agent, 'dev', { prompt: 'still has budget' })
    assert.equal(dev.isError, false, JSON.stringify(dev.error ?? {}))
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy start timeout with identity returns runId in message and cancel of gone runner settles failed', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-conc-cancel-gone-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, normalizePureConfig({ roles: { design: { runner: 'pureagy', model: 'des-high', totalTimeoutSec: 900 } } }))
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    let mode = 'timeout-start'
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: (_py, _r, args) => {
        const runDir = args[args.indexOf('--run-dir') + 1]
        if (mode === 'timeout-start') {
          mkdirSync(runDir, { recursive: true })
          writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 1, pgid: 1 }))
          return { status: null, stdout: '', stderr: '', error: new Error('Runner timed out after 30000ms') }
        }
        return { status: 1, stdout: '', stderr: '[pureagy] ERROR runner is gone without final.json' }
      },
    })
    const agent = { id: 'sess-gone', session: { id: 'sess-gone', header: { cwd: pureagyRoot }, events: [] } }
    const failedStart = await delegation.dispatchRole(agent, 'design', { prompt: 'start timeout' })
    assert.equal(failedStart.error.info.code, 'PUREAGY_START_FAILED')
    const [rec] = await store.listPureagyRunsByParent('sess-gone')
    assert.equal(rec.status, 'starting')
    assert.ok(failedStart.error.message.includes(rec.runId), 'error message must expose runId so caller can wait/cancel')
    mode = 'gone'
    const canceled = await delegation.handlePureagyCancel(agent, { runId: rec.runId })
    assert.equal(canceled.isError, false)
    assert.equal(canceled.value.status, 'failed')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('in-flight pureagy start is not double-counted between its store reservation and pending placeholder', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-conc-double-'))
  let releaseStart
  let signalReserved
  const reserved = new Promise(r => { signalReserved = r })
  const startGate = new Promise(r => { releaseStart = r })
  try {
    const storage = createMemoryStorage()
    const services = new Map([
      ['storage', storage],
      ['subagents', {
        listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
        startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}) }),
      }],
    ])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, normalizePureConfig({
      roles: {
        design: { runner: 'pureagy', model: 'des-high', totalTimeoutSec: 900 },
        dev: { runner: 'dsh_subagent', provider: 'p', model: 'm' },
      },
    }))
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const origReserve = store.reservePureagyRun.bind(store)
    store.reservePureagyRun = async rec => {
      await origReserve(rec)
      signalReserved()
    }
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: async (_py, _r, args) => {
        if (args[0] !== 'start') return { status: 0, stdout: 'WAIT status=running', stderr: '' }
        await startGate
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      },
    })
    const agent = { id: 'sess-double', session: { id: 'sess-double', header: { cwd: pureagyRoot }, events: [] } }
    for (let i = 0; i < 4; i++) {
      assert.equal((await delegation.dispatchRole(agent, 'dev', { prompt: `dev ${i}` })).isError, false)
    }
    const inflight = delegation.dispatchRole(agent, 'design', { prompt: 'slow agy start' })
    await reserved
    // 4 dev handles + 1 reserved pureagy = 5 actual shards; the 6th must succeed.
    const sixth = await delegation.dispatchRole(agent, 'dev', { prompt: 'sixth real shard' })
    assert.equal(sixth.isError, false, JSON.stringify(sixth.error ?? {}))
    releaseStart()
    const started = await inflight
    assert.equal(started.isError, false)
  } finally {
    releaseStart?.()
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy cancel/wait release slots on runner-gone or corrupt/missing identity and clamp non-integer timeoutSec', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-conc-recover-'))
  let clock = 1_000_000
  const cleanup = []
  try {
    const makeRunnerDelegation = spawnImpl => {
      const storage = createMemoryStorage()
      const services = new Map([['storage', storage]])
      const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
      applyConfig(ctx, normalizePureConfig({ roles: { design: { runner: 'pureagy', model: 'des-high', totalTimeoutSec: 900 } } }))
      const store = createStateStore(ctx, { now: () => clock, activeHandles: new Map() })
      services.set('pureStateStore', store)
      services.set('pureService', createPureService(ctx))
      const delegation = createRoleDelegation(ctx, { pureagyRoot, now: () => clock, startingGraceMs: 60_000, spawnRunner: spawnImpl })
      return { store, delegation }
    }
    const makeRunningRun = async (store, suffix, { identity = 'valid' } = {}) => {
      const runId = `agy-design-${suffix}`
      const runDir = join(pureagyRoot, runId)
      mkdirSync(runDir, { recursive: true })
      if (identity === 'valid') writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
      else if (identity === 'corrupt') writeFileSync(join(runDir, '.pureagy-supervisor.json'), '{bad')
      cleanup.push(runDir)
      await store.reservePureagyRun({ runId, runDir, parentSessionId: 'sess-rec', role: 'design', model: 'des-high' })
      await store.updatePureagyRun(runId, { status: 'running' })
      clock = 1_000_000
      return runId
    }

    // 1. status 1 with error on stdout + warning noise on stderr -> failed (not PUREAGY_CANCEL_FAILED)
    {
      const { store, delegation } = makeRunnerDelegation(() => ({ status: 1, stdout: '[pureagy] ERROR runner is gone without final.json\n', stderr: 'UserWarning: noise\n', error: null }))
      const runId = await makeRunningRun(store, 'gone-stdout')
      const res = await delegation.handlePureagyCancel({ id: 'sess-rec' }, { runId })
      assert.equal(res.isError, false, JSON.stringify(res.error ?? {}))
      assert.equal(res.value.status, 'failed')
      assert.equal((await store.getPureagyRun(runId)).status, 'failed')
    }

    // 2. running runDir without identity, cancel exit 2 stderr missing identity -> failed
    {
      const { store, delegation } = makeRunnerDelegation(() => ({ status: 2, stdout: '', stderr: 'pureagy: run directory has no readable .pureagy-supervisor.json; was it started with `start`?', error: null }))
      const runId = await makeRunningRun(store, 'missing-id', { identity: 'missing' })
      const res = await delegation.handlePureagyCancel({ id: 'sess-rec' }, { runId })
      assert.equal(res.isError, false, JSON.stringify(res.error ?? {}))
      assert.equal(res.value.status, 'failed')
    }

    // 2b. cancel exit 2 with supervisor identity is invalid -> failed
    {
      const { store, delegation } = makeRunnerDelegation(() => ({ status: 2, stdout: '', stderr: 'pureagy: run directory supervisor identity is invalid', error: null }))
      const runId = await makeRunningRun(store, 'invalid-id', { identity: 'corrupt' })
      const res = await delegation.handlePureagyCancel({ id: 'sess-rec' }, { runId })
      assert.equal(res.isError, false, JSON.stringify(res.error ?? {}))
      assert.equal(res.value.status, 'failed')
    }

    // 3. wait exit 2 with corrupt identity file present -> failed after grace via createdAt + PUREAGY_RUN_LOST
    {
      const { store, delegation } = makeRunnerDelegation(() => ({ status: 2, stderr: 'pureagy: run directory has no readable .pureagy-supervisor.json', stdout: '' }))
      const runId = await makeRunningRun(store, 'wait-corrupt', { identity: 'corrupt' })
      // Advance updatedAt by 30s via the store clock while createdAt stays at 1_000_000:
      // at clock=1_061_000, createdAt age is 61s (past grace) but updatedAt age is 31s.
      clock = 1_030_000
      await store.updatePureagyRun(runId, {})
      clock = 1_061_000
      const res = await delegation.handlePureagyWait({ id: 'sess-rec' }, { runId })
      assert.equal(res.isError, true)
      assert.equal(res.error.info.code, 'PUREAGY_RUN_LOST')
      assert.equal((await store.getPureagyRun(runId)).status, 'failed')
    }

    // 4. non-integer and out-of-range timeoutSec clamp to 2s and 300s
    {
      const seenTimeouts = []
      const { store, delegation } = makeRunnerDelegation((_py, _script, cliArgs) => {
        seenTimeouts.push(cliArgs[cliArgs.indexOf('--timeout') + 1])
        return { status: 0, stdout: 'WAIT status=running', stderr: '' }
      })
      const r1 = await makeRunningRun(store, 'timeout-1')
      const r2 = await makeRunningRun(store, 'timeout-2')
      assert.equal((await delegation.handlePureagyWait({ id: 'sess-rec' }, { runId: r1, timeoutSec: 1.5 })).isError, false)
      assert.equal((await delegation.handlePureagyWait({ id: 'sess-rec' }, { runId: r2, timeoutSec: 600 })).isError, false)
      assert.deepEqual(seenTimeouts, ['2s', '300s'])
    }

    // 5. dispatch start failure: final.json present consumes terminal status and frees slot; aborted write failure includes runId
    {
      let mode = 'final'
      const { store, delegation } = makeRunnerDelegation((_py, _script, cliArgs) => {
        const runDir = cliArgs[cliArgs.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        if (mode === 'final') writeFileSync(join(runDir, 'final.json'), JSON.stringify({ status: 'SUCCESS', pureagy: { structured_output_valid: true, runner_exit_code: 0 } }))
        else writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 1, pgid: 1 }))
        return { status: 1, stdout: '', stderr: 'boom with warning' }
      })
      const origUpdate = store.updatePureagyRun.bind(store)
      store.updatePureagyRun = async (id, patch) => {
        if (mode === 'abort-fail' && patch.status === 'aborted') throw new Error('io down')
        return origUpdate(id, patch)
      }
      const r1 = await delegation.dispatchRole({ id: 'sess-rec', session: { id: 'sess-rec', header: { cwd: pureagyRoot }, events: [] } }, 'design', { prompt: 'x' })
      assert.equal(r1.error.info.code, 'PUREAGY_START_FAILED')
      const runs = await store.listPureagyRunsByParent('sess-rec')
      assert.equal(runs.length, 1)
      assert.equal(runs[0].status, 'completed')
      mode = 'abort-fail'
      const r2 = await delegation.dispatchRole({ id: 'sess-rec', session: { id: 'sess-rec', header: { cwd: pureagyRoot }, events: [] } }, 'design', { prompt: 'y' })
      assert.equal(r2.error.info.code, 'PUREAGY_START_FAILED')
      assert.match(r2.error.message, /agy-design-/)
    }
  } finally {
    for (const d of cleanup) rmSync(d, { recursive: true, force: true })
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('dsh_subagent activation without result promise marks store record terminal rather than active forever', async () => {
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['subagents', {
      listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
      startActivation: async opts => ({ childId: opts.childId }),
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx, {})
  const agent = { id: 'sess-no-promise', session: { id: 'sess-no-promise', header: { cwd: process.cwd() }, events: [] } }
  const res = await delegation.dispatchRole(agent, 'scout', { prompt: 'recon' })
  assert.equal(res.isError, false, JSON.stringify(res.error ?? {}))
  const subs = await store.listSubagentsByParent('sess-no-promise')
  assert.equal(subs.length, 1)
  assert.equal(subs[0].status, 'failed')
})

test('starting run survives probe process errors and half-written identity cancel inside grace window', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-starting-probe-err-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, normalizePureConfig({ roles: { design: { runner: 'pureagy', model: 'des-high', totalTimeoutSec: 900 } } }))
    let clock = 1_000_000
    const store = createStateStore(ctx, { activeHandles: new Map(), now: () => clock })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    let mode = 'probe-error'
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      now: () => clock,
      startingGraceMs: 60_000,
      spawnRunner: (_py, _s, args) => args.includes('100ms')
        ? { status: null, stdout: '', stderr: '', error: new Error('probe timed out') }
        : { status: 1, stdout: '', stderr: '', error: new Error('main wait transport timed out') },
    })
    const runId = 'agy-design-probe-err'
    const runDir = join(pureagyRoot, runId)
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, '.pureagy-supervisor.json'), '{"runner_pid":1')
    await store.reservePureagyRun({ runId, runDir, parentSessionId: 'sess-p', role: 'design', model: 'des-high' })
    // Within grace (30s < 60s), probe process error -> must keep starting (never aborted).
    clock = 1_030_000
    const w = await delegation.handlePureagyWait({ id: 'sess-p' }, { runId })
    assert.equal(w.isError, true)
    assert.equal(w.error.info.code, 'PUREAGY_WAIT_ERROR')
    assert.equal((await store.getPureagyRun(runId)).status, 'starting')

    // Within grace window, cancel getting exit 2 (half-written identity) must not settle failed.
    const youngId = 'agy-design-half-written'
    const youngDir = join(pureagyRoot, youngId)
    mkdirSync(youngDir, { recursive: true })
    writeFileSync(join(youngDir, '.pureagy-supervisor.json'), '{"runner_pid":1')
    clock = 1_100_000
    await store.reservePureagyRun({ runId: youngId, runDir: youngDir, parentSessionId: 'sess-p', role: 'design', model: 'des-high' })
    clock = 1_105_000
    mode = 'exit2'
    const c = await delegation.handlePureagyCancel({ id: 'sess-p' }, { runId: youngId })
    assert.equal(c.isError, true)
    assert.equal(c.error.info.code, 'PUREAGY_CANCEL_FAILED')
    assert.equal((await store.getPureagyRun(youngId)).status, 'starting')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('wait missing runDir releases immediately; permanent probe errors past grace release starting slot; hasFinal storage failure is honest', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-wait-lost-align-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, normalizePureConfig({ roles: { design: { runner: 'pureagy', model: 'des-high', totalTimeoutSec: 900 } } }))
    let clock = 1_000_000
    const store = createStateStore(ctx, { activeHandles: new Map(), now: () => clock })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const spawnMode = { mode: 'exit2' }
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      now: () => clock,
      startingGraceMs: 60_000,
      spawnRunner: (_py, _s, args) => {
        if (args[0] === 'start' && spawnMode.mode === 'hasFinalWriteFail') {
          const d = args[args.indexOf('--run-dir') + 1]
          mkdirSync(d, { recursive: true })
          writeFileSync(join(d, 'final.json'), JSON.stringify({ status: 'CANCELED', pureagy: { runner_exit_code: 0 } }))
          return { status: 1, stdout: '', stderr: 'late failure' }
        }
        if (args[0] === 'wait' && spawnMode.mode === 'runDirMissing') {
          return { status: 2, stdout: '', stderr: 'pureagy: run directory does not exist' }
        }
        return { status: null, stdout: '', stderr: '', error: new Error('spawn python3 ENOENT') }
      },
    })
    const agent = { id: 'sess-align', session: { id: 'sess-align', header: { cwd: pureagyRoot }, events: [] } }

    // 1. running record whose runDir was deleted by OS tmp cleaner -> wait releases immediately (no grace wait)
    const runDir = join(pureagyRoot, 'gone-dir')
    await store.reservePureagyRun({ runId: 'agy-design-gonedir', runDir, parentSessionId: 'sess-align', role: 'design', model: 'des-high' })
    await store.updatePureagyRun('agy-design-gonedir', { status: 'running' })
    clock += 1_000
    spawnMode.mode = 'runDirMissing'
    const wLost = await delegation.handlePureagyWait(agent, { runId: 'agy-design-gonedir' })
    assert.equal(wLost.error.info.code, 'PUREAGY_RUN_LOST')
    assert.equal((await store.getPureagyRun('agy-design-gonedir')).status, 'failed')

    // 2. starting record past grace with persistent python3 ENOENT on both probe and wait -> failed
    spawnMode.mode = 'enoent'
    const startDir = join(pureagyRoot, 'start-enoent')
    mkdirSync(startDir, { recursive: true })
    writeFileSync(join(startDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
    await store.reservePureagyRun({ runId: 'agy-design-enoent', runDir: startDir, parentSessionId: 'sess-align', role: 'design', model: 'des-high' })
    clock += 61_000
    const wEnoent = await delegation.handlePureagyWait(agent, { runId: 'agy-design-enoent' })
    assert.equal(wEnoent.error.info.code, 'PUREAGY_RUN_LOST')
    assert.equal((await store.getPureagyRun('agy-design-enoent')).status, 'failed')

    // 3. hasFinal branch: simulate storage write failure on updatePureagyRun
    spawnMode.mode = 'hasFinalWriteFail'
    const origUpdate = store.updatePureagyRun.bind(store)
    store.updatePureagyRun = async (id, patch) => {
      if (patch?.status === 'canceled') throw new Error('disk full')
      return origUpdate(id, patch)
    }
    const f = await delegation.dispatchRole(agent, 'design', { prompt: 'final exists' })
    store.updatePureagyRun = origUpdate
    assert.equal(f.isError, true)
    assert.ok(f.error.info.runId, 'runId exposed in error info')
    assert.ok(f.error.message.includes('status persistence failed'), f.error.message)
    assert.ok(!f.error.message.includes('slot released'), 'must not claim slot released when persistence failed')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pure_get_config tool exposes active sanitized { roles, workflow } config to the main agent', async () => {
  const registered = new Map()
  const services = new Map()
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  services.set('storage', createMemoryStorage())
  services.set('tools', {
    register(def) {
      registered.set(def.name, def)
      return () => registered.delete(def.name)
    },
  })
  applyConfig(ctx, normalizePureConfig({
    workflow: { defaultDesignRounds: 3, defaultReviewRounds: 4, maxActiveShards: 8 },
  }))
  services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('pureService', createPureService(ctx))
  applyRoleDelegation(ctx)

  const tool = registered.get('pure_get_config')
  assert.ok(tool, 'pure_get_config must be registered on ctx.tools')
  const value = await tool.execute({}, {})
  assert.deepEqual(Object.keys(value).sort(), ['roles', 'workflow'])
  assert.equal(value.workflow.defaultDesignRounds, 3)
  assert.equal(value.workflow.defaultReviewRounds, 4)
  assert.equal(value.workflow.maxActiveShards, 8)
  assert.equal(value.roles.dev.runner, 'dsh_subagent')
  assert.equal(value.roles.dev.reasoningEffort, 'high')
  // Live config updates propagate immediately on the next pure_get_config call.
  await ctx.get('pureConfig').update({
    ...value,
    workflow: { defaultDesignRounds: 2, defaultReviewRounds: 5, maxActiveShards: 4 },
  })
  const updated = await tool.execute({}, {})
  assert.equal(updated.workflow.defaultReviewRounds, 5)
  assert.equal(updated.workflow.maxActiveShards, 4)
})

test('dsh_subagent review injects normalized specRef header into prompt without specRefIgnored', async () => {
  const capturedPrompts = []
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => {
      capturedPrompts.push(opts.prompt?.[0]?.text ?? '')
      return { childId: opts.childId, result: Promise.resolve({ stopReason: 'completed' }), dispose: async () => {} }
    },
  }
  const { ctx, delegation } = makeHarness({ subagents })
  await ctx.get('pureConfig').update({
    ...ctx.get('pureConfig').get(),
    roles: {
      ...ctx.get('pureConfig').get().roles,
      review: { runner: 'dsh_subagent', provider: 'inherit', model: 'inherit', reasoningEffort: 'high' },
    },
  })
  const agent = { id: 'parent-specref', session: { id: 'parent-specref', header: { cwd: '/tmp' }, events: [] } }

  const res = await delegation.dispatchRole(agent, 'review', {
    stage: 'dev',
    prompt: 'Check diff',
    specRef: '  docs/frozen\nSPEC.md\n',
  })
  assert.equal(res.isError, false)
  assert.equal(res.value.runner, 'dsh_subagent')
  assert.equal(Object.hasOwn(res.value, 'specRefIgnored'), false)
  assert.match(capturedPrompts[0], /^冻结规格（specRef）：docs\/frozen SPEC\.md\n/u)
  assert.match(capturedPrompts[0], /specScope 标 "out-of-spec"/u)
  assert.ok(capturedPrompts[0].endsWith('\n\nCheck diff'))

  const resPlain = await delegation.dispatchRole(agent, 'review', {
    stage: 'dev',
    prompt: 'Check plain diff',
  })
  assert.equal(resPlain.isError, false)
  assert.equal(capturedPrompts[1], 'Check plain diff')
})

test('delegate_dev E2E tool execution injects specRef and canonical writeSet headers and rejects escaping writeSet paths', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'dsh-pure-dev-writeset-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-pure-dev-outside-'))
  try {
    symlinkSync(outsideDir, join(wsDir, 'escape-link'))
    const capturedPrompts = []
    const registered = new Map()
    const services = new Map()
    const ctx = {
      get: key => services.get(key),
      provide: (key, value) => services.set(key, value),
      on() {},
      effect() {},
      logger: { warn() {} },
    }
    services.set('tools', { register: def => { registered.set(def.name, def); return () => {} } })
    services.set('storage', createMemoryStorage())
    services.set('subagents', {
      listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
      startActivation: async opts => {
        capturedPrompts.push(opts.prompt?.[0]?.text ?? '')
        return { childId: opts.childId, result: Promise.resolve({ stopReason: 'completed' }), dispose: async () => {} }
      },
    })
    applyConfig(ctx, {})
    services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
    services.set('pureService', createPureService(ctx))
    applyRoleDelegation(ctx)

    const devTool = registered.get('delegate_dev')
    assert.ok(devTool.parameters.properties.specRef, 'delegate_dev must expose specRef')
    const writeSetSchema = devTool.parameters.properties.writeSet
    assert.equal(writeSetSchema?.type, 'array', 'delegate_dev must expose writeSet array')
    assert.equal(writeSetSchema?.minItems, 1)
    assert.equal(writeSetSchema?.maxItems, 64)
    assert.equal(writeSetSchema?.items?.maxLength, 256)
    const parent = { id: 'parent-dev-e2e', session: { id: 'parent-dev-e2e', header: { cwd: wsDir }, events: [] } }

    // 1. E2E happy path: specRef + deduplicated workspace-relative writeSet (red test excluded)
    const out = await devTool.execute({
      prompt: 'Implement cache module to pass pre-locked red tests',
      specRef: '  .puredev/task-1/\ndesign.md  ',
      writeSet: ['./src/cache.js', 'src/index.js', 'src/cache.js'],
    }, { agent: parent, signal: new AbortController().signal })
    assert.equal(out.role, 'dev')
    assert.equal(out.nextRequiredStep, 'delegate_review(stage:"dev")')
    assert.match(capturedPrompts[0], /^冻结规格（specRef）：\.puredev\/task-1\/ design\.md\n施工硬约束：/u)
    assert.match(capturedPrompts[0], /\n授权写集（writeSet）：src\/cache\.js, src\/index\.js\n写集硬约束：/u)
    assert.ok(capturedPrompts[0].endsWith('\n\nImplement cache module to pass pre-locked red tests'))

    // 2. writeSet-only mode (e.g. normal flow with pre-locked E2E red test and no separate design.md)
    await devTool.execute({
      prompt: 'Fix parser bug',
      writeSet: ['src/parser.js'],
    }, { agent: parent, signal: new AbortController().signal })
    assert.equal(capturedPrompts[1].includes('冻结规格（specRef）'), false)
    assert.match(capturedPrompts[1], /^授权写集（writeSet）：src\/parser\.js\n写集硬约束：/u)

    // 3. Table-driven boundary failures at the single tool validation boundary
    await assert.rejects(
      () => devTool.execute({ prompt: 'Should fail root', writeSet: ['.'] }, { agent: parent, signal: new AbortController().signal }),
      /\[INVALID_ARGS\].*not workspace root/u,
    )
    for (const badWriteSet of [
      [],
      [''],
      ['/etc/passwd'],
      ['../outside.js'],
      ['escape-link/passwd'],
      ['src/bad\nline.js'],
      ['a'.repeat(257)],
      Array.from({ length: 65 }, (_, i) => `src/f${i}.js`),
    ]) {
      await assert.rejects(
        () => devTool.execute({ prompt: 'Should fail', writeSet: badWriteSet }, { agent: parent, signal: new AbortController().signal }),
        /\[INVALID_ARGS\].*writeSet/u,
      )
    }
    assert.equal(capturedPrompts.length, 2, 'rejected writeSet calls must never dispatch a subagent')
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('pureagy runner bounds oversized model slugs, keeps fallback status non-empty, slices surrogates safely, and never prematurely expires timestamp-less legacy runs', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { compactPureagyFinalJson } = await import('../plugin/lib/pureagy-runner.js')

  // 1. compactPureagyFinalJson fallback preserves status: 'unknown' when finalJson.status is null or non-scalar.
  for (const badStatus of [null, { raw: 'weird' }]) {
    const compacted = compactPureagyFinalJson({
      status: badStatus,
      structured_output: { blob: 'x'.repeat(10_000) },
    }, '/tmp/final.json')
    assert.equal(compacted.status, 'unknown')
    assert.equal(compacted.result_truncated, true)
  }

  // 2. Oversized record.model (40 KiB) is bounded in pureagy_wait terminal payload, cancel output preserves surrogate pairs,
  //    and legacy pureagy run missing both hardDeadlineAt and createdAt still occupies a concurrency slot.
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-runner-bounds-'))
  try {
    const hugeModel = 'm'.repeat(40_000)
    const runDir = join(pureagyRoot, 'run-huge-model')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'final.json'), JSON.stringify({
      status: 'SUCCESS',
      structured_output: { summary: 'ok' },
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
    }))
    const emojiOut = `x${'🚀'.repeat(300)}`
    const storage = createMemoryStorage()
    const { ctx, store } = makeHarness({ storage })
    const delegation = createRoleDelegation(ctx, {
      activeHandles: store.activeHandles,
      pureagyRoot,
      maxActiveShards: 1,
      spawnRunner: async (_bin, _path, args) => {
        if (args[0] === 'cancel') return { status: 0, stdout: emojiOut, stderr: '' }
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    const agent = { id: 'p-bounds', session: { id: 'p-bounds', header: { cwd: pureagyRoot }, events: [] } }

    await store.reservePureagyRun({
      runId: 'agy-huge-model',
      runDir,
      parentSessionId: 'p-bounds',
      role: 'design',
      model: hugeModel,
    })
    await store.updatePureagyRun('agy-huge-model', { status: 'completed' })
    const waitRes = await delegation.handlePureagyWait(agent, { runId: 'agy-huge-model' })
    assert.equal(waitRes.isError, false)
    assert.equal(waitRes.value.model.length, 128)
    assert.ok(JSON.stringify(waitRes.value).length < 8192, 'wait payload with huge model must stay well below 8192')

    // Cancel with astral-plane stdout across the 500-char boundary must not leave a lone high surrogate.
    const cancelDir = join(pureagyRoot, 'run-cancel-emoji')
    mkdirSync(cancelDir, { recursive: true })
    await store.reservePureagyRun({
      runId: 'agy-cancel-emoji',
      runDir: cancelDir,
      parentSessionId: 'p-bounds',
      role: 'design',
      model: 'des-high',
    })
    await store.updatePureagyRun('agy-cancel-emoji', { status: 'running' })
    const cancelRes = await delegation.handlePureagyCancel(agent, { runId: 'agy-cancel-emoji' })
    assert.equal(cancelRes.isError, false)
    assert.equal(cancelRes.value.output.isWellFormed(), true, 'cancel output must not split surrogate pairs')

    // Legacy running pureagy record missing both hardDeadlineAt and createdAt must NOT prematurely expire and bypass maxActiveShards.
    const legacyDir = join(pureagyRoot, 'run-legacy-notime')
    mkdirSync(legacyDir, { recursive: true })
    await store.reservePureagyRun({
      runId: 'agy-legacy-notime',
      runDir: legacyDir,
      parentSessionId: 'p-bounds',
      role: 'design',
      model: 'des-high',
    })
    const legacyKey = [...storage.map.keys()].find(k => k.includes('agy-legacy-notime'))
    assert.ok(legacyKey, 'legacy record key must exist in storage')
    const storedRec = { ...storage.map.get(legacyKey), status: 'running' }
    delete storedRec.hardDeadlineAt
    delete storedRec.createdAt
    storage.map.set(legacyKey, storedRec)

    const blocked = await delegation.dispatchRole(agent, 'design', { prompt: 'should hit cap' })
    assert.equal(blocked.isError, true)
    assert.equal(blocked.error.info.code, 'CONCURRENCY_LIMIT_REACHED')
    assert.equal((await store.getPureagyRun('agy-legacy-notime')).status, 'running')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('classifySession never calls isOwnSeq with null when descriptor comes from property fallback', () => {
  const calls = []
  const agent = {
    id: 'prop-fork-1',
    session: {
      id: 'prop-fork-1',
      events: [],
      subagentDescriptor: { version: 3, mode: 'continuable', provider: 'spawn' },
      header: { userForkRoot: { verified: true, isIndependentRoot: true } },
      isOwnSeq(seq) {
        calls.push(seq)
        if (seq === null || typeof seq !== 'number') throw new TypeError('isOwnSeq requires a number')
        return false
      },
    },
  }
  const result = classifySession(agent)
  assert.equal(result.kind, 'user_fork_root')
  assert.ok(!calls.includes(null), 'isOwnSeq must not be called with null')
})

test('handleParents cache is not populated for children that settle during getSubagent lookup', async () => {
  const resolvers = new Map()
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['subagents', {
      listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
      startActivation: async opts => ({
        childId: opts.childId,
        result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
        dispose: async () => {},
      }),
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, normalizePureConfig({}))
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  services.set('pureService', createPureService(ctx))
  const delegation = createRoleDelegation(ctx, {
    activeHandles: store.activeHandles,
    maxActiveShards: 1,
  })

  const agentA = { id: 'parent-a', session: { id: 'parent-a', header: { cwd: '/tmp' }, events: [] } }
  const agentB = { id: 'parent-b', session: { id: 'parent-b', header: { cwd: '/tmp' }, events: [] } }

  // Seed an untracked active handle (absent from this delegation's handleParents cache).
  store.activeHandles.set('race-child', { dispose: async () => {} })
  let lookupCount = 0
  store.getSubagent = async id => {
    if (id === 'race-child') {
      lookupCount++
      if (lookupCount === 1) {
        // Child settles and leaves activeHandles while getSubagent is in flight.
        store.activeHandles.delete('race-child')
        return { childId: id, parentSessionId: 'parent-a', status: 'completed' }
      }
      return { childId: id, parentSessionId: 'parent-b', status: 'active' }
    }
    return undefined
  }

  // Dispatching from parent-b triggers countActiveShards over the unknown handle.
  const first = await delegation.dispatchRole(agentB, 'scout', { prompt: 'trigger count' })
  assert.equal(first.isError, false)
  resolvers.get(first.value.childId)({ stopReason: 'completed' })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(store.activeHandles.size, 0)

  // Reuse the id for a NEW live handle owned by parent-b (per stub above).
  store.activeHandles.set('race-child', { dispose: async () => {} })

  // parent-a owns nothing now: a stale cached handleParents entry ('race-child' -> 'parent-a')
  // would wrongly charge parent-a a phantom active shard and reject at maxActiveShards: 1.
  const second = await delegation.dispatchRole(agentA, 'scout', { prompt: 'no phantom shard' })
  assert.equal(second.isError, false, JSON.stringify(second.error ?? null))
})
