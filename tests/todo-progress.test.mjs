import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as applyConfig, DEFAULT_CONFIG, normalizeEasyDevConfig } from '../plugin/config.js'
import { createEasyDevService } from '../plugin/easydev-service.js'
import { OWN_TOOLS } from '../plugin/policy.js'
import { createRoleDelegation, ROLE_TOOL_ALLOWLISTS } from '../plugin/role-delegation.js'
import { createSettingsRpcHandler } from '../plugin/settings-rpc.js'
import { createStateStore, SEVEN_DAYS_MS, TODO_GC_GRACE_MS } from '../plugin/state-store.js'
import { createAuditLog } from '../plugin/lib/audit-log.js'
import { registerTodoFeed } from '../plugin/lib/todo-feeds.js'
import { TODO_DEPENDS_ON_MAX_ITEMS } from '../plugin/lib/delegation-boundary.js'
import {
  DEFAULT_STALE_THRESHOLD_MS,
  MAX_TODO_DEPENDS_ON,
  MAX_TODO_ITEMS,
  MAX_TODO_NOTE_CHARS,
  MAX_TODO_TITLE_CHARS,
  createTodoManager,
} from '../plugin/lib/todo-manager.js'

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) { map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

function createFakeAgyClient() {
  const state = {
    sessionId: 'fake-acp-session',
    text: '',
    toolCallCount: 0,
    deniedPermissionCount: 0,
    currentModeId: null,
    warnings: [],
    lastActivityAt: Date.now(),
    toolCalls: [],
  }
  let resolvePrompt
  const promptPromise = new Promise(r => { resolvePrompt = r })
  return {
    state,
    finish(text = '', stopReason = 'end_turn') {
      state.text = text
      resolvePrompt({ stopReason })
    },
    async start() { return { sessionId: 'fake-acp-session' } },
    async setMode(mode) { state.currentModeId = mode; return {} },
    async setModel(slug) { return { model: slug, thoughtLevel: 'high', requested: slug, matched: true } },
    async prompt() { return promptPromise },
    cancel() { resolvePrompt({ stopReason: 'cancelled' }) },
    forceKill() {},
    dispose() {},
  }
}

function makeHarness({
  storage = createMemoryStorage(),
  sessions = null,
  subagents = null,
  now = () => 1_000_000,
  config = DEFAULT_CONFIG,
  agyClientFactory,
  maxActiveShards,
  auditLog,
} = {}) {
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
  applyConfig(ctx, config)
  const store = createStateStore(ctx, { now, activeHandles: new Map() })
  services.set('easydevStateStore', store)
  const svc = createEasyDevService(ctx)
  services.set('easydevService', svc)
  const delegation = createRoleDelegation(ctx, {
    activeHandles: store.activeHandles,
    now,
    ...(agyClientFactory ? { agyClientFactory } : {}),
    ...(maxActiveShards !== undefined ? { maxActiveShards } : {}),
    ...(auditLog ? { auditLog } : {}),
  })
  return { ctx, store, svc, delegation, storage }
}

const makeAgentIn = (id, cwd) => ({ id, session: { id, header: { cwd }, events: [] } })

const makeAgent = id => ({ id, session: { id, header: { cwd: process.cwd() }, events: [] } })

async function waitUntil(condition, label, { timeoutMs = 5000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await condition()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

async function waitForSubagent(store, childId, predicate = rec => rec != null && rec.status !== 'active', opts) {
  try {
    return await waitUntil(async () => {
      const rec = await store.getSubagent(childId)
      return predicate(rec) ? rec : null
    }, `subagent ${childId} terminal record`, opts)
  } catch (error) {
    const rec = await store.getSubagent(childId)
    throw new Error(`${error.message} (last record=${JSON.stringify(rec ?? null)})`)
  }
}

test('easydev_todo is main-session only (in OWN_TOOLS, excluded from all subagent ROLE_TOOL_ALLOWLISTS)', () => {
  assert.ok(OWN_TOOLS.includes('easydev_todo'))
  for (const [role, allow] of Object.entries(ROLE_TOOL_ALLOWLISTS)) {
    assert.equal(allow.includes('easydev_todo'), false, `subagent role ${role} must not expose easydev_todo`)
  }
})

test('easydev_todo CRUD: init / add / update (single & batch atomic) / get and replace guard', async () => {
  let clock = 1_000_000
  const { delegation } = makeHarness({ now: () => clock })
  const agent = makeAgent('sess-crud')

  // Empty get
  const empty = await delegation.handleTodo(agent, { op: 'get' })
  assert.equal(empty.isError, false)
  assert.deepEqual(empty.value.items, [])
  assert.equal(empty.value.version, 0)
  assert.equal(empty.value.nextSeq, 1)

  // init
  const initRes = await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '设计方案', status: 'in_progress' },
      { title: '实现与单测' },
    ],
  })
  assert.equal(initRes.isError, false)
  assert.equal(initRes.value.version, 1)
  assert.equal(initRes.value.nextSeq, 3)
  assert.deepEqual(initRes.value.items.map(i => [i.id, i.status]), [
    ['t1', 'in_progress'],
    ['t2', 'pending'],
  ])

  // init without replace:true fails when open tasks exist
  const blockedInit = await delegation.handleTodo(agent, {
    op: 'init',
    items: [{ title: '覆盖尝试' }],
  })
  assert.equal(blockedInit.isError, true)
  assert.equal(blockedInit.error.info.code, 'TODO_REPLACE_REQUIRED')

  // add appends single or batch items
  clock += 1000
  const addRes = await delegation.handleTodo(agent, {
    op: 'add',
    items: [{ title: '独立代码审查', note: 'stage: dev' }],
  })
  assert.equal(addRes.isError, false)
  assert.equal(addRes.value.version, 2)
  assert.equal(addRes.value.nextSeq, 4)
  assert.equal(addRes.value.items[2].id, 't3')
  assert.equal(addRes.value.items[2].note, 'stage: dev')

  // batch update is atomic: unknown id rejects without modifying t1
  const badBatch = await delegation.handleTodo(agent, {
    op: 'update',
    updates: [
      { id: 't1', status: 'done' },
      { id: 't99', status: 'done' },
    ],
  })
  assert.equal(badBatch.isError, true)
  assert.equal(badBatch.error.info.code, 'TODO_ITEM_NOT_FOUND')
  const afterBadBatch = await delegation.handleTodo(agent, { op: 'get' })
  assert.equal(afterBadBatch.value.items[0].status, 'in_progress')

  // valid batch update succeeds
  clock += 1000
  const batchOk = await delegation.handleTodo(agent, {
    op: 'update',
    updates: [
      { id: 't1', status: 'done', note: '已验收' },
      { id: 't2', status: 'in_progress' },
    ],
  })
  assert.equal(batchOk.isError, false)
  assert.equal(batchOk.value.version, 3)
  assert.equal(batchOk.value.summary.done, 1)
  assert.equal(batchOk.value.summary.inProgress, 1)
  assert.equal(batchOk.value.summary.pending, 1)
})

test('edge case 1: restart + replace:true rebuild never regresses nextSeq / allocated IDs', async () => {
  const sharedStorage = createMemoryStorage()
  const agent = makeAgent('sess-restart-seq')

  // Process 1: initialize t1, t2
  const h1 = makeHarness({ storage: sharedStorage, now: () => 1_000_000 })
  const r1 = await h1.delegation.handleTodo(agent, {
    op: 'init',
    items: [{ title: '任务一' }, { title: '任务二' }],
  })
  assert.equal(r1.isError, false)
  assert.deepEqual(r1.value.items.map(i => i.id), ['t1', 't2'])
  assert.equal(r1.value.nextSeq, 3)

  // Process 2 (fresh store + delegation over same storage, simulating Host restart)
  const h2 = makeHarness({ storage: sharedStorage, now: () => 2_000_000 })
  const r2 = await h2.delegation.handleTodo(agent, {
    op: 'init',
    replace: true,
    items: [{ title: '重建任务 A' }, { title: '重建任务 B' }],
  })
  assert.equal(r2.isError, false)
  assert.deepEqual(r2.value.items.map(i => i.id), ['t3', 't4'])
  assert.equal(r2.value.nextSeq, 5)
  assert.equal(r2.value.version, 2)
})

test('edge case 2: CHILD_ID_MISMATCH leaves zero residual startingChildIds', async () => {
  const subagents = {
    listAuthorizedModels: async () => [],
    startActivation: async () => ({
      childId: 'colliding-child-todo',
      result: new Promise(() => {}),
      dispose: async () => {},
    }),
    interrupt: async () => {},
  }
  const { store, delegation } = makeHarness({ subagents })
  await store.reserveSubagent({
    childId: 'colliding-child-todo',
    parentSessionId: 'p1',
    role: 'dev',
    allowedTools: ROLE_TOOL_ALLOWLISTS.dev,
  })
  await store.updateSubagentStatus('colliding-child-todo', 'completed')

  const agent = makeAgent('sess-mismatch')
  const res = await delegation.dispatchRole(agent, 'dev', { prompt: 'do work', todoId: 't1' })
  assert.equal(res.isError, true)
  assert.equal(res.error.info.code, 'CHILD_ID_MISMATCH')
  assert.equal(delegation.getStartingDshIds().size, 0, 'startingChildIds must be empty after CHILD_ID_MISMATCH')
})

test('edge case 3: parallel 1 fail + 1 succeed on same todoId surfaces hasFailedRuns:true in BOTH dispatch orders', async () => {
  let clock = 1_000_000
  const { store, delegation } = makeHarness({ now: () => clock })
  const agent = makeAgent('sess-parallel-orders')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '先失败后成功', status: 'in_progress' },
      { title: '先成功后失败', status: 'in_progress' },
    ],
  })

  // Order A (t1): failed run created first (t=1_001_000), completed run created second (t=1_002_000)
  clock = 1_001_000
  await store.reserveSubagent({ childId: 'c-a-fail', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't1' })
  await store.updateSubagentStatus('c-a-fail', 'failed', { stopReason: 'boom' })
  clock = 1_002_000
  await store.reserveSubagent({ childId: 'c-a-ok', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't1' })
  await store.updateSubagentStatus('c-a-ok', 'completed')

  // Order B (t2): completed run created first (t=1_003_000), failed run created second (t=1_004_000)
  clock = 1_003_000
  await store.reserveSubagent({ childId: 'c-b-ok', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't2' })
  await store.updateSubagentStatus('c-b-ok', 'completed')
  clock = 1_004_000
  await store.reserveSubagent({ childId: 'c-b-fail', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't2' })
  await store.updateSubagentStatus('c-b-fail', 'failed', { stopReason: 'boom' })

  const snap = await delegation.getTodoSnapshot(agent.id)
  const itemA = snap.items.find(i => i.id === 't1')
  const itemB = snap.items.find(i => i.id === 't2')

  // Order A: latest run completed -> awaiting_review, AND hasFailedRuns is still true!
  assert.equal(itemA.status, 'in_progress', 'completed shard must not auto-mark todo done')
  assert.equal(itemA.displayState, 'awaiting_review')
  assert.equal(itemA.latestRunStatus, 'completed')
  assert.equal(itemA.hasFailedRuns, true)

  // Order B: latest run failed -> shard_failed, AND hasFailedRuns is true!
  assert.equal(itemB.displayState, 'shard_failed')
  assert.equal(itemB.latestRunStatus, 'failed')
  assert.equal(itemB.hasFailedRuns, true)
  assert.equal(snap.summary.failedItems, 2)
})

test('read-time join filters aborted runs, detects interrupted runs after restart, and flags stale items', async () => {
  let clock = 1_000_000
  const { store, delegation } = makeHarness({ now: () => clock })
  const agent = makeAgent('sess-join-rules')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '被中止的分片不污染状态', status: 'pending' },
      { title: 'Host 重启后失联分片标 interrupted', status: 'in_progress' },
      { title: '超时未更新的进行中任务', status: 'in_progress' },
    ],
  })

  // t1: only an aborted subagent + aborted agy run -> ignored
  await store.reserveSubagent({ childId: 'c-aborted', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't1' })
  await store.updateSubagentStatus('c-aborted', 'aborted')
  await store.reserveAgyRun({ runId: 'agy-aborted', parentSessionId: agent.id, role: 'design', model: 'm', todoId: 't1' })
  await store.updateAgyRun('agy-aborted', { status: 'aborted' })

  // t2: persisted active DSH subagent without a live handle -> interrupted
  await store.reserveSubagent({ childId: 'c-orphan', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't2' })

  // Advance clock past stale threshold (10 minutes)
  clock += DEFAULT_STALE_THRESHOLD_MS + 1000

  const snap = await delegation.getTodoSnapshot(agent.id)
  const t1 = snap.items.find(i => i.id === 't1')
  const t2 = snap.items.find(i => i.id === 't2')
  const t3 = snap.items.find(i => i.id === 't3')

  assert.equal(t1.runs.length, 0)
  assert.equal(t1.displayState, 'pending')
  assert.equal(t1.hasFailedRuns, false)

  assert.equal(t2.runs.length, 1)
  assert.equal(t2.runs[0].status, 'interrupted')
  assert.equal(t2.displayState, 'shard_failed')
  assert.equal(t2.hasFailedRuns, true)

  assert.equal(t3.displayState, 'in_progress')
  assert.equal(t3.stale, true)
})

test('agy follow-up (handleAgyContinue) inherits todoId and joins both rounds onto the todo item', async t => {
  let clock = 1_000_000
  const clients = []
  const { delegation, store } = makeHarness({
    now: () => clock,
    agyClientFactory: () => {
      const c = createFakeAgyClient()
      clients.push(c)
      return c
    },
    config: normalizeEasyDevConfig({
      roles: { design: { provider: 'agy', model: 'des-high', reasoningEffort: 'inherit', totalTimeoutSec: 300 } },
    }),
  })
  t.after(() => delegation.abortAgyRuns())
  const agent = makeAgent('sess-agy-inherit')

  await delegation.handleTodo(agent, { op: 'init', items: [{ title: '设计评审', status: 'in_progress' }] })

  const r1 = await delegation.dispatchRole(agent, 'design', { prompt: 'Design v1', todoId: 't1' })
  assert.equal(r1.isError, false)
  assert.equal((await store.getAgyRun(r1.value.runId)).todoId, 't1')

  // While round 1 is running, displayState is running
  const snapRunning = await delegation.getTodoSnapshot(agent.id)
  assert.equal(snapRunning.items[0].displayState, 'running')
  assert.equal(snapRunning.items[0].activeRunCount, 1)

  clients[0].finish('{"summary":"v1","recommendation":"ok"}')
  await delegation.handleAgyWait(agent, { runId: r1.value.runId })
  const afterR1 = await waitUntil(async () => {
    const item = (await delegation.getTodoSnapshot(agent.id)).items[0]
    return item.status === 'done' ? item : null
  }, 'r1 auto-done at agy settlement')
  assert.equal(afterR1.displayState, 'done', 'whitelisted design settlement auto-completes the todo')

  // Reopen the item so round 2 can be observed running and joined onto it.
  const reopened = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'in_progress' })
  assert.equal(reopened.isError, false, JSON.stringify(reopened.error ?? {}))

  // Advance the clock so round 2's createdAt is strictly newer than round 1's;
  // otherwise the read-time join tie-breaks by random runId and `runs[1]` is flaky.
  clock += 5000
  // Continue round 2 without passing todoId -> inherited automatically
  const r2 = await delegation.handleAgyContinue(agent, { runId: r1.value.runId, prompt: 'Refine v2' })
  assert.equal(r2.isError, false)
  assert.equal((await store.getAgyRun(r2.value.runId)).todoId, 't1')

  const snapR2 = await delegation.getTodoSnapshot(agent.id)
  assert.equal(snapR2.items[0].runs.length, 2)
  assert.equal(snapR2.items[0].runs[1].round, 2)
  assert.equal(snapR2.items[0].displayState, 'running')

  clients[1].finish('{"summary":"v2","recommendation":"ship"}')
  await delegation.handleAgyWait(agent, { runId: r2.value.runId })

  const snapDone = await waitUntil(async () => {
    const item = (await delegation.getTodoSnapshot(agent.id)).items[0]
    return item.status === 'done' ? item : null
  }, 'r2 auto-done at agy settlement')
  assert.equal(snapDone.displayState, 'done')
  assert.equal(snapDone.activeRunCount, 0)
})

test('settings-rpc todo/get enforces owner auth, validates sessionId, handles missing feed, and redacts secrets', async t => {
  const handler = createSettingsRpcHandler({})
  const owner = { principal: { kind: 'owner' } }
  const guest = { principal: { kind: 'guest' } }

  // Auth & validation
  const denied = await handler('todo/get', { sessionId: 's1' }, null, guest)
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'easydev/forbidden')

  const badArgs = await handler('todo/get', { sessionId: '' }, null, owner)
  assert.equal(badArgs.ok, false)
  assert.equal(badArgs.error.code, 'easydev/invalid-args')

  // No feed registered
  const noFeed = await handler('todo/get', { sessionId: 's1' }, null, owner)
  assert.equal(noFeed.ok, true)
  assert.equal(noFeed.value.available, false)
  assert.deepEqual(noFeed.value.items, [])

  // With feed registered + secret redaction
  const { delegation } = makeHarness()
  const disposeFeed = registerTodoFeed({ getSnapshot: sid => delegation.getTodoSnapshot(sid) })
  t.after(() => disposeFeed())

  const fakeGh = 'ghp_' + 'a'.repeat(36)
  await delegation.handleTodo(makeAgent('s-redact'), {
    op: 'init',
    items: [{ title: `清理泄露令牌 ${fakeGh}`, note: `备用 ${fakeGh}` }],
  })

  const rpcRes = await handler('todo/get', { sessionId: 's-redact' }, null, owner)
  assert.equal(rpcRes.ok, true)
  assert.equal(rpcRes.value.available, true)
  assert.equal(rpcRes.value.items.length, 1)
  assert.equal(rpcRes.value.items[0].title.includes(fakeGh), false)
  assert.equal(rpcRes.value.items[0].note.includes(fakeGh), false)
  assert.match(rpcRes.value.items[0].title, /\[REDACTED:GitHub Token\]/u)
  assert.match(rpcRes.value.items[0].note, /\[REDACTED:GitHub Token\]/u)
})

test('runLazyGc preserves active and archived todo lists past 7 days and deletes only permanently deleted sessions', async () => {
  let clock = 1_000_000
  const sessions = {
    async getMeta(id) {
      if (id === 'sess-active') return { id, status: 'active' }
      if (id === 'sess-archived') return { id, archived: true, status: 'archived' }
      if (id === 'sess-deleted') return { id, deleted: true, status: 'deleted' }
      return null
    },
  }
  const { store, delegation } = makeHarness({ sessions, now: () => clock })

  for (const sid of ['sess-active', 'sess-archived', 'sess-deleted']) {
    await delegation.handleTodo(makeAgent(sid), {
      op: 'init',
      items: [{ title: `任务 ${sid}`, status: 'done' }],
    })
  }

  // Advance well beyond 7 days
  clock += SEVEN_DAYS_MS * 3
  const gc = await store.runLazyGc({ force: true })
  assert.equal(gc.todosRemoved, 1)
  assert.ok(await store.getTodoList('sess-active'), 'active session todo must be preserved past 7 days')
  assert.ok(await store.getTodoList('sess-archived'), 'archived session todo must be preserved past 7 days')
  assert.equal(await store.getTodoList('sess-deleted'), undefined, 'permanently deleted session todo must be cleaned up')
})

test('runLazyGc protects recent todo lists during 24h cold-start grace window even if sessionPersistence.stat returns undefined', async () => {
  let clock = 1_000_000
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['sessionPersistence', { async stat() { return undefined } }],
  ])
  const ctx = {
    get(key) { return services.get(key) },
    provide(key, val) { services.set(key, val) },
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  const store = createStateStore(ctx, { now: () => clock, activeHandles: new Map() })
  services.set('easydevStateStore', store)
  services.set('easydevService', createEasyDevService(ctx))
  const delegation = createRoleDelegation(ctx, { activeHandles: store.activeHandles, now: () => clock })

  await delegation.handleTodo(makeAgent('sess-cold'), {
    op: 'init',
    items: [{ title: '刚创建的活会话任务' }],
  })

  // Within 24h grace window: preserved even though sessionPersistence.stat returns undefined
  clock += TODO_GC_GRACE_MS - 1000
  const gcEarly = await store.runLazyGc({ force: true })
  assert.equal(gcEarly.todosRemoved, 0)
  assert.ok(await store.getTodoList('sess-cold'), 'recent todo list must survive grace window')

  // Past 24h grace window + sessionPersistence.stat confirms absent -> cleaned
  clock += 2000
  const gcLater = await store.runLazyGc({ force: true })
  assert.equal(gcLater.todosRemoved, 1)
  assert.equal(await store.getTodoList('sess-cold'), undefined)
})

test('update rejects status:null and non-alphanumeric sessionIds use path-safe storage keys', async () => {
  let clock = 1_000_000
  const storage = createMemoryStorage()
  const deletedIds = new Set(['dsh:user/session.1'])
  const sessions = {
    async getMeta(id) {
      return deletedIds.has(id) ? { id, deleted: true, status: 'deleted' } : { id, status: 'active' }
    },
  }
  const { store, delegation } = makeHarness({ storage, sessions, now: () => clock })
  const weirdAgent = makeAgent('dsh:user/session.1')

  const initRes = await delegation.handleTodo(weirdAgent, {
    op: 'init',
    items: [{ title: '特殊会话 ID 任务', status: 'in_progress' }],
  })
  assert.equal(initRes.isError, false)

  // Storage key must match /^[a-zA-Z0-9_-]+$/ and pin the exact hash fallback formula.
  const storedKeys = [...storage.map.keys()].filter(k => k.startsWith('todo-'))
  assert.equal(storedKeys.length, 1)
  assert.match(storedKeys[0], /^[a-zA-Z0-9_-]+$/u)
  const expectedHashKey = `todo-h-${createHash('sha256').update('dsh:user/session.1').digest('hex').slice(0, 32)}`
  assert.equal(storedKeys[0], expectedHashKey, 'unsafe sessionIds must hash into todo-h-<sha256 前 32 位>')

  // Safe sessionIds keep the readable todo-<sessionId> key.
  const safeInit = await delegation.handleTodo(makeAgent('safe-session'), { op: 'init', items: [{ title: '安全会话' }] })
  assert.equal(safeInit.isError, false)
  assert.ok(storage.map.has('todo-safe-session'), 'safe sessionIds must use the plain todo-<sessionId> key')

  // update with status: null (shorthand and batch) must fail with INVALID_ARGS
  const badSingle = await delegation.handleTodo(weirdAgent, { op: 'update', id: 't1', status: null })
  assert.equal(badSingle.isError, true)
  assert.equal(badSingle.error.info.code, 'INVALID_ARGS')

  const badBatch = await delegation.handleTodo(weirdAgent, { op: 'update', updates: [{ id: 't1', status: null }] })
  assert.equal(badBatch.isError, true)
  assert.equal(badBatch.error.info.code, 'INVALID_ARGS')

  // Item status remains intact
  const after = await delegation.handleTodo(weirdAgent, { op: 'get' })
  assert.equal(after.value.items[0].status, 'in_progress')

  // GC still resolves original rec.sessionId and cleans up past grace window
  clock += TODO_GC_GRACE_MS + 1000
  const gc = await store.runLazyGc({ force: true })
  assert.equal(gc.todosRemoved, 1)
  assert.equal(await store.getTodoList('dsh:user/session.1'), undefined)
})

test('easydev_todo validation: limits, duplicate/unknown ids, empty-list update, and add shorthand', async () => {
  const { delegation } = makeHarness()
  const agent = makeAgent('sess-limits')

  // add shorthand appends a pending item
  const added = await delegation.handleTodo(agent, { op: 'add', title: '单条追加' })
  assert.equal(added.isError, false)
  assert.deepEqual(added.value.items.map(i => [i.id, i.title, i.status]), [['t1', '单条追加', 'pending']])

  const unknown = await delegation.handleTodo(agent, { op: 'update', id: 't99', status: 'done' })
  assert.equal(unknown.isError, true)
  assert.equal(unknown.error.info.code, 'TODO_ITEM_NOT_FOUND')

  const emptyUpdate = await delegation.handleTodo(makeAgent('sess-empty-update'), { op: 'update', id: 't1', status: 'done' })
  assert.equal(emptyUpdate.isError, true)
  assert.equal(emptyUpdate.error.info.code, 'TODO_NOT_FOUND')

  const dup = await delegation.handleTodo(agent, {
    op: 'update',
    updates: [{ id: 't1', status: 'done' }, { id: 't1', status: 'in_progress' }],
  })
  assert.equal(dup.isError, true)
  assert.equal(dup.error.info.code, 'INVALID_ARGS')

  const longTitle = await delegation.handleTodo(agent, {
    op: 'add',
    items: [{ title: 'x'.repeat(MAX_TODO_TITLE_CHARS + 1) }],
  })
  assert.equal(longTitle.isError, true)
  assert.equal(longTitle.error.info.code, 'INVALID_ARGS')

  const longNote = await delegation.handleTodo(agent, {
    op: 'add',
    items: [{ title: '带超长备注', note: 'y'.repeat(MAX_TODO_NOTE_CHARS + 1) }],
  })
  assert.equal(longNote.isError, true)
  assert.equal(longNote.error.info.code, 'INVALID_ARGS')

  // init accepts exactly MAX_TODO_ITEMS items but rejects one more
  const fullAgent = makeAgent('sess-limit-full')
  const fullInit = await delegation.handleTodo(fullAgent, {
    op: 'init',
    items: Array.from({ length: MAX_TODO_ITEMS }, (_, i) => ({ title: `任务 ${i + 1}` })),
  })
  assert.equal(fullInit.isError, false)
  assert.equal(fullInit.value.items.length, MAX_TODO_ITEMS)

  const overflowInit = await delegation.handleTodo(makeAgent('sess-limit-over'), {
    op: 'init',
    items: Array.from({ length: MAX_TODO_ITEMS + 1 }, (_, i) => ({ title: `任务 ${i + 1}` })),
  })
  assert.equal(overflowInit.isError, true)
  assert.equal(overflowInit.error.info.code, 'INVALID_ARGS')

  // add beyond the total cap is rejected without writing
  const overflowAdd = await delegation.handleTodo(fullAgent, { op: 'add', title: '第 51 条' })
  assert.equal(overflowAdd.isError, true)
  assert.equal(overflowAdd.error.info.code, 'TODO_LIMIT_EXCEEDED')
  const afterOverflow = await delegation.handleTodo(fullAgent, { op: 'get' })
  assert.equal(afterOverflow.value.items.length, MAX_TODO_ITEMS)
})

test('settings-rpc todo/get probes feeds in order: first non-empty wins, all-empty falls back to the first feed', async t => {
  const handler = createSettingsRpcHandler({})
  const owner = { principal: { kind: 'owner' } }
  const emptySnap = {
    version: 0,
    nextSeq: 1,
    updatedAt: null,
    items: [],
    summary: { total: 0, pending: 0, inProgress: 0, blocked: 0, done: 0, skipped: 0, activeRuns: 0, failedItems: 0 },
  }
  const nonEmptySnap = {
    ...emptySnap,
    version: 2,
    items: [{ id: 't1', title: '第二份 feed 的任务', status: 'pending', displayState: 'pending' }],
    summary: { ...emptySnap.summary, total: 1, pending: 1 },
  }
  const calls = []
  const disposeA = registerTodoFeed({ getSnapshot: async sid => { calls.push(['A', sid]); return emptySnap } })
  let disposeB = registerTodoFeed({ getSnapshot: async sid => { calls.push(['B', sid]); return nonEmptySnap } })
  t.after(() => { disposeA(); disposeB() })

  const res = await handler('todo/get', { sessionId: 's-multi' }, null, owner)
  assert.equal(res.ok, true)
  assert.equal(res.value.available, true)
  assert.equal(res.value.version, 2)
  assert.equal(res.value.items[0].title, '第二份 feed 的任务')
  assert.deepEqual(calls, [['A', 's-multi'], ['B', 's-multi']])

  // Swap the non-empty feed for another empty one: the first registered feed snapshot is returned.
  disposeB()
  const disposeC = registerTodoFeed({ getSnapshot: async sid => { calls.push(['C', sid]); return emptySnap } })
  t.after(() => disposeC())
  calls.length = 0
  const allEmpty = await handler('todo/get', { sessionId: 's-multi' }, null, owner)
  assert.equal(allEmpty.ok, true)
  assert.equal(allEmpty.value.available, true)
  assert.equal(allEmpty.value.version, 0)
  assert.deepEqual(allEmpty.value.items, [])
  assert.deepEqual(calls, [['A', 's-multi'], ['C', 's-multi']])
})

test('P3: easydev_todo writeSet/dependsOn CRUD, validation, and read-only parallelHint computation', async () => {
  const resolvers = new Map()
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  }
  const { delegation } = makeHarness({
    subagents,
    config: normalizeEasyDevConfig({
      roles: {
        dev: { provider: 'p', model: 'm' },
        review: { provider: 'p', model: 'm' },
        standaloneReview: { provider: 'p', model: 'm' },
      },
      workflow: { maxActiveShards: 3 },
    }),
  })
  const agent = makeAgent('sess-p3-hint')

  // 1. init with writeSet & dependsOn computes readyTodoIds, readyBatch, conflictPairs, and remainingSlots.
  const initRes = await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '模块 A', writeSet: ['./src/a.js'] },
      { title: '模块 A 重叠', writeSet: ['src/a.js'] },
      { title: '模块 B', writeSet: ['src/b.js'] },
      { title: '依赖 t1 的下游', writeSet: ['src/c.js'], dependsOn: ['t1'] },
    ],
  })
  assert.equal(initRes.isError, false, JSON.stringify(initRes.error ?? {}))
  assert.deepEqual(initRes.value.items[0].writeSet, ['src/a.js'])
  assert.deepEqual(initRes.value.items[3].dependsOn, ['t1'])
  const hint1 = initRes.value.parallelHint
  assert.equal(hint1.advisory, true)
  assert.deepEqual(hint1.readyTodoIds, ['t1', 't2', 't3'])
  assert.deepEqual(hint1.readyBatch, ['t1', 't3'])
  assert.deepEqual(hint1.conflictPairs, [['t1', 't2']])
  assert.equal(hint1.maxActiveShards, 3)
  assert.equal(hint1.remainingSlots, 3)

  // 2. Active standalone review shard (non-dev role) reduces remainingSlots and caps readyBatch.
  const rev1 = await delegation.dispatchRole(agent, 'review', { stage: 'standalone', prompt: 'Review 1' })
  const rev2 = await delegation.dispatchRole(agent, 'review', { stage: 'standalone', prompt: 'Review 2' })
  assert.equal(rev1.isError, false)
  assert.equal(rev2.isError, false)
  const getWithReviews = await delegation.handleTodo(agent, { op: 'get' })
  assert.equal(getWithReviews.value.parallelHint.remainingSlots, 1)
  assert.deepEqual(getWithReviews.value.parallelHint.readyBatch, ['t1'])

  // Release review shards.
  resolvers.get(rev1.value.childId)({ stopReason: 'completed' })
  resolvers.get(rev2.value.childId)({ stopReason: 'completed' })
  await new Promise(r => setTimeout(r, 15))

  // 3. Completing t1 unblocks t4; clearing writeSet/dependsOn via null works; self-dependency & escaping writeSet are rejected.
  const updDone = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'done' })
  assert.equal(updDone.isError, false)
  assert.deepEqual(updDone.value.parallelHint.readyTodoIds, ['t2', 't3', 't4'])
  assert.deepEqual(updDone.value.parallelHint.readyBatch, ['t2', 't3', 't4'])

  const cleared = await delegation.handleTodo(agent, { op: 'update', id: 't4', writeSet: null, dependsOn: null })
  assert.equal(cleared.isError, false)
  assert.equal(Object.hasOwn(cleared.value.items[3], 'writeSet'), false)
  assert.equal(Object.hasOwn(cleared.value.items[3], 'dependsOn'), false)

  const selfDep = await delegation.handleTodo(agent, { op: 'update', id: 't3', dependsOn: ['t3'] })
  assert.equal(selfDep.isError, true)
  assert.equal(selfDep.error.info.code, 'INVALID_ARGS')

  const missingDepUpd = await delegation.handleTodo(agent, { op: 'update', id: 't3', dependsOn: ['t99'] })
  assert.equal(missingDepUpd.isError, true)
  assert.equal(missingDepUpd.error.info.code, 'INVALID_ARGS')

  // 4. init/add reject self-dependency, unknown dependsOn targets, and > MAX_TODO_DEPENDS_ON items.
  assert.equal(MAX_TODO_DEPENDS_ON, TODO_DEPENDS_ON_MAX_ITEMS)
  const tooManyDeps = Array.from({ length: MAX_TODO_DEPENDS_ON + 1 }, (_, i) => `t${i + 1}`)
  const overDeps = await delegation.handleTodo(agent, { op: 'add', title: '超上限依赖', dependsOn: tooManyDeps })
  assert.equal(overDeps.isError, true)
  assert.equal(overDeps.error.info.code, 'INVALID_ARGS')

  const initSelfDep = await delegation.handleTodo(makeAgent('sess-p3-init-self'), {
    op: 'init',
    items: [{ title: '自依赖', dependsOn: ['t1'] }],
  })
  assert.equal(initSelfDep.isError, true)
  assert.equal(initSelfDep.error.info.code, 'INVALID_ARGS')

  const initMissingDep = await delegation.handleTodo(makeAgent('sess-p3-init-missing'), {
    op: 'init',
    items: [{ title: '悬空依赖', dependsOn: ['t99'] }],
  })
  assert.equal(initMissingDep.isError, true)
  assert.equal(initMissingDep.error.info.code, 'INVALID_ARGS')

  const addSelfDep = await delegation.handleTodo(agent, { op: 'add', title: '追加自依赖', dependsOn: ['t5'] })
  assert.equal(addSelfDep.isError, true)
  assert.equal(addSelfDep.error.info.code, 'INVALID_ARGS')

  const addMissingDep = await delegation.handleTodo(agent, { op: 'add', title: '追加悬空依赖', dependsOn: ['t99'] })
  assert.equal(addMissingDep.isError, true)
  assert.equal(addMissingDep.error.info.code, 'INVALID_ARGS')

  const addValidDep = await delegation.handleTodo(agent, { op: 'add', title: '合法依赖 t1', dependsOn: ['t1'] })
  assert.equal(addValidDep.isError, false)
  assert.deepEqual(addValidDep.value.items.at(-1).dependsOn, ['t1'])

  // 5. init/add/update reject >=2-node dependsOn cycles without mutating stored items.
  const initCycle = await delegation.handleTodo(makeAgent('sess-p3-init-cycle'), {
    op: 'init',
    items: [
      { title: '环节点 A', dependsOn: ['t2'] },
      { title: '环节点 B', dependsOn: ['t1'] },
    ],
  })
  assert.equal(initCycle.isError, true)
  assert.equal(initCycle.error.info.code, 'INVALID_ARGS')
  assert.match(initCycle.error.message, /循环依赖/u)
  assert.match(initCycle.error.message, /任务 t1 的 dependsOn 存在循环依赖：t1 → t2 → t1/u)

  const addCycle = await delegation.handleTodo(agent, {
    op: 'add',
    items: [
      { title: '追加环 A', dependsOn: ['t7'] },
      { title: '追加环 B', dependsOn: ['t6'] },
    ],
  })
  assert.equal(addCycle.isError, true)
  assert.equal(addCycle.error.info.code, 'INVALID_ARGS')
  assert.match(addCycle.error.message, /循环依赖/u)
  assert.match(addCycle.error.message, /任务 t6 的 dependsOn 存在循环依赖：t6 → t7 → t6/u)

  const updCycle = await delegation.handleTodo(agent, { op: 'update', id: 't1', dependsOn: ['t5'] })
  assert.equal(updCycle.isError, true)
  assert.equal(updCycle.error.info.code, 'INVALID_ARGS')
  assert.match(updCycle.error.message, /循环依赖/u)
  assert.match(updCycle.error.message, /任务 t1 的 dependsOn 存在循环依赖：t1 → t5 → t1/u)
  const afterCycle = await delegation.handleTodo(agent, { op: 'get' })
  assert.equal(Object.hasOwn(afterCycle.value.items[0], 'dependsOn'), false)

  // Patching the dependent side names the patched item (not the DFS root) and prints the cycle from it.
  const cycleSideAgent = makeAgent('sess-p3-cycle-side')
  const sideInit = await delegation.handleTodo(cycleSideAgent, {
    op: 'init',
    items: [
      { title: '下游', dependsOn: ['t2'] },
      { title: '上游' },
    ],
  })
  assert.equal(sideInit.isError, false, JSON.stringify(sideInit.error ?? {}))
  const updCycleSide = await delegation.handleTodo(cycleSideAgent, { op: 'update', id: 't2', dependsOn: ['t1'] })
  assert.equal(updCycleSide.isError, true)
  assert.equal(updCycleSide.error.info.code, 'INVALID_ARGS')
  assert.match(updCycleSide.error.message, /任务 t2 的 dependsOn 存在循环依赖：t2 → t1 → t2/u)
  const afterSideCycle = await delegation.handleTodo(cycleSideAgent, { op: 'get' })
  assert.equal(Object.hasOwn(afterSideCycle.value.items[1], 'dependsOn'), false)

  const badWs = await delegation.handleTodo(agent, { op: 'add', title: '越界写集', writeSet: ['../outside.js'] })
  assert.equal(badWs.isError, true)
  assert.equal(badWs.error.info.code, 'INVALID_ARGS')
})

test('P3: delegate_dev(todoId) auto-inherits writeSet when omitted and lets explicit writeSet override', async () => {
  const capturedPrompts = []
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => {
      capturedPrompts.push(opts.prompt?.[0]?.text ?? '')
      return { childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }
    },
  }
  const { delegation, store } = makeHarness({
    subagents,
    config: normalizeEasyDevConfig({ roles: { dev: { provider: 'p', model: 'm' } } }),
  })
  const agent = makeAgent('sess-p3-inherit')

  const initRes = await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '实现 A', writeSet: ['src/mod-a.js'] },
      { title: '实现 A2（同文件）', writeSet: ['src/mod-a.js'] },
      { title: '实现 B（显式覆盖）', writeSet: ['src/mod-a.js'] },
    ],
  })
  assert.equal(initRes.isError, false)

  // 1. Omitting writeSet on delegate_dev(todoId: 't1') inherits ['src/mod-a.js'].
  const d1 = await delegation.dispatchRole(agent, 'dev', { prompt: 'Work on t1', todoId: 't1' })
  assert.equal(d1.isError, false, JSON.stringify(d1.error ?? {}))
  const rec1 = await store.getSubagent(d1.value.childId)
  assert.deepEqual(rec1.writeSet, ['src/mod-a.js'])
  assert.match(capturedPrompts[0], /授权写集（writeSet）：src\/mod-a\.js/u)

  // 2. Dispatching t2 (which also inherits ['src/mod-a.js']) hits WRITESET_CONFLICT against active t1.
  const d2 = await delegation.dispatchRole(agent, 'dev', { prompt: 'Work on t2', todoId: 't2' })
  assert.equal(d2.isError, true)
  assert.equal(d2.error.info.code, 'WRITESET_CONFLICT')

  // 3. Explicit writeSet on delegate_dev(todoId: 't3') overrides todo's writeSet and succeeds.
  const d3 = await delegation.dispatchRole(agent, 'dev', { prompt: 'Work on t3', todoId: 't3', writeSet: ['src/mod-b.js'] })
  assert.equal(d3.isError, false, JSON.stringify(d3.error ?? {}))
  const rec3 = await store.getSubagent(d3.value.childId)
  assert.deepEqual(rec3.writeSet, ['src/mod-b.js'])
  assert.match(capturedPrompts[1], /授权写集（writeSet）：src\/mod-b\.js/u)
})

test('dispatchRole(todoId) auto-advances pending todo to in_progress without mutating done/blocked/in_progress items', async t => {
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(() => {}),
      dispose: async () => {},
    }),
  }
  const clients = []
  const { delegation } = makeHarness({
    subagents,
    agyClientFactory: () => {
      const c = createFakeAgyClient()
      clients.push(c)
      return c
    },
    config: normalizeEasyDevConfig({
      roles: {
        dev: { provider: 'p', model: 'm' },
        design: { provider: 'agy', model: 'des-high', reasoningEffort: 'inherit', totalTimeoutSec: 300 },
        designReview: { provider: 'p', model: 'm' },
      },
    }),
  })
  t.after(() => delegation.abortAgyRuns())
  const agent = makeAgent('sess-auto-advance')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '待开始开发项', status: 'pending' },
      { title: '待开始设计项', status: 'pending' },
      { title: '阻塞项', status: 'blocked' },
      { title: '已完成项', status: 'done' },
    ],
  })

  // DSH dev dispatch advances t1 pending -> in_progress.
  const d1 = await delegation.dispatchRole(agent, 'dev', { prompt: 'dev t1', todoId: 't1', writeSet: ['src/t1.js'] })
  assert.equal(d1.isError, false, JSON.stringify(d1.error ?? {}))

  // agy design dispatch advances t2 pending -> in_progress.
  const d2 = await delegation.dispatchRole(agent, 'design', { prompt: 'design t2', todoId: 't2' })
  assert.equal(d2.isError, false, JSON.stringify(d2.error ?? {}))

  // Dispatching against blocked/done items must NOT overwrite their status.
  const d3 = await delegation.dispatchRole(agent, 'review', { stage: 'design', prompt: 'review t3', todoId: 't3' })
  assert.equal(d3.isError, false, JSON.stringify(d3.error ?? {}))
  const d4 = await delegation.dispatchRole(agent, 'review', { stage: 'design', prompt: 'review t4', todoId: 't4' })
  assert.equal(d4.isError, false, JSON.stringify(d4.error ?? {}))

  const snap = await delegation.getTodoSnapshot(agent.id)
  assert.deepEqual(snap.items.map(i => [i.id, i.status]), [
    ['t1', 'in_progress'],
    ['t2', 'in_progress'],
    ['t3', 'blocked'],
    ['t4', 'done'],
  ])
})

test('hasFailedRuns and summary.failedItems clear on terminal todos and superseded non-dev retries while preserving audit runs', async () => {
  let clock = 1_000_000
  const { store, delegation } = makeHarness({ now: () => clock })
  const agent = makeAgent('sess-failed-converge')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '设计审先失败后成功', status: 'in_progress' },
      { title: '并行开发后验收完成', status: 'in_progress' },
      { title: '跳过项含历史失败', status: 'skipped' },
    ],
  })

  // t1: standaloneReview failed first, then retried and completed -> superseded even while in_progress.
  clock = 1_001_000
  await store.reserveAgyRun({ runId: 'agy-rev-fail', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't1', createdAt: clock })
  clock = 1_001_500
  await store.updateAgyRun('agy-rev-fail', { status: 'failed', stopReason: 'AGY_TOOL_DENIED', endedAt: clock })
  clock = 1_002_000
  await store.reserveAgyRun({ runId: 'agy-rev-ok', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't1', createdAt: clock })
  clock = 1_002_500
  await store.updateAgyRun('agy-rev-ok', { status: 'completed', endedAt: clock })

  // t2: dev shard failed + dev shard completed -> keeps hasFailedRuns:true while in_progress.
  clock = 1_003_000
  await store.reserveSubagent({ childId: 'dev-fail', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't2' })
  await store.updateSubagentStatus('dev-fail', 'failed', { stopReason: 'PI_AI_ERROR' })
  clock = 1_004_000
  await store.reserveSubagent({ childId: 'dev-ok', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't2' })
  await store.updateSubagentStatus('dev-ok', 'completed')

  // t3: skipped item with a historical failed run -> terminal status clears hasFailedRuns.
  clock = 1_005_000
  await store.reserveSubagent({ childId: 'skip-fail', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't3' })
  await store.updateSubagentStatus('skip-fail', 'failed', { stopReason: 'boom' })

  const beforeDone = await delegation.getTodoSnapshot(agent.id)
  const t1 = beforeDone.items.find(i => i.id === 't1')
  const t2 = beforeDone.items.find(i => i.id === 't2')
  const t3 = beforeDone.items.find(i => i.id === 't3')

  assert.equal(t1.displayState, 'awaiting_review')
  assert.equal(t1.hasFailedRuns, false, 'subsequent same-role non-dev completion supersedes earlier failed run')
  assert.equal(t1.runs.length, 2, 'historical failed run remains in runs[] for auditability')

  assert.equal(t2.displayState, 'awaiting_review')
  assert.equal(t2.hasFailedRuns, true, 'in_progress dev todo retains hasFailedRuns until accepted')

  assert.equal(t3.displayState, 'skipped')
  assert.equal(t3.hasFailedRuns, false, 'skipped todo clears hasFailedRuns')
  assert.equal(t3.runs.length, 1)
  assert.equal(beforeDone.summary.failedItems, 1)

  // Marking t2 done clears hasFailedRuns and drops summary.failedItems to 0 while retaining runs[].
  await delegation.handleTodo(agent, { op: 'update', id: 't2', status: 'done' })
  const afterDone = await delegation.getTodoSnapshot(agent.id)
  const t2Done = afterDone.items.find(i => i.id === 't2')
  assert.equal(t2Done.displayState, 'done')
  assert.equal(t2Done.hasFailedRuns, false)
  assert.equal(t2Done.runs.length, 2)
  assert.equal(afterDone.summary.failedItems, 0)
})

test('getTodoSyncReminder summarizes open todos and returns null when empty or all terminal', async () => {
  const { store, delegation } = makeHarness()
  const agent = makeAgent('sess-reminder')

  assert.equal(await delegation.getTodoSyncReminder(agent.id), null)

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '待验收项', status: 'in_progress' },
      { title: '分片失败项', status: 'in_progress' },
      { title: '待开始项', status: 'pending' },
    ],
  })
  await store.reserveSubagent({ childId: 'rem-ok', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't1' })
  await store.updateSubagentStatus('rem-ok', 'completed')
  await store.reserveSubagent({ childId: 'rem-fail', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't2' })
  await store.updateSubagentStatus('rem-fail', 'failed')

  const reminder = await delegation.getTodoSyncReminder(agent.id)
  assert.equal(typeof reminder, 'string')
  assert.match(reminder, /^\[easydev_todo\] 尚有 3\/3 项未关闭/u)
  assert.match(reminder, /待验收：t1/u)
  assert.match(reminder, /分片失败：t2/u)
  assert.match(reminder, /未完成：t3/u)

  await delegation.handleTodo(agent, {
    op: 'update',
    updates: [
      { id: 't1', status: 'done' },
      { id: 't2', status: 'done' },
      { id: 't3', status: 'skipped' },
    ],
  })
  assert.equal(await delegation.getTodoSyncReminder(agent.id), null)
})

test('P2-2: isFailedRunSuperseded never masks overlapping parallel non-dev shards, interrupted runs, or same-ms runs', async () => {
  let clock = 1_000_000
  const { store, delegation } = makeHarness({ now: () => clock })
  const agent = makeAgent('sess-parallel-nondev')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '并行非 dev 兄弟分片快失败', status: 'in_progress' },
      { title: '并行非 dev interrupted 后有成功分片', status: 'in_progress' },
      { title: '同毫秒边界不误判覆盖', status: 'in_progress' },
    ],
  })

  // t1: shard 1 starts at 1_000_000 and fails at 1_005_000; sibling shard 2 started
  // concurrently at 1_001_000 (<= 1_005_000) and completed at 1_010_000 -> must NOT mask.
  // (Overlapping parallel non-dev: this case also passes under the old probe, so the real
  // red/green boundary vs the old `endedAt ?? createdAt` + `>=` check is drawn by t2/t3.)
  await store.reserveAgyRun({ runId: 'par-rev-fail', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't1', createdAt: 1_000_000 })
  await store.updateAgyRun('par-rev-fail', { status: 'failed', stopReason: 'AGY_TOOL_DENIED', endedAt: 1_005_000 })
  await store.reserveAgyRun({ runId: 'par-rev-ok', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't1', createdAt: 1_001_000 })
  await store.updateAgyRun('par-rev-ok', { status: 'completed', endedAt: 1_010_000 })

  // t2: shard 1 is interrupted (persisted running without live handle -> endedAt: null);
  // sibling shard 2 completes later -> interrupted run must NOT be masked.
  await store.reserveAgyRun({ runId: 'int-rev-orphan', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't2', createdAt: 1_000_000 })
  await store.reserveAgyRun({ runId: 'int-rev-ok', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't2', createdAt: 1_002_000 })
  await store.updateAgyRun('int-rev-ok', { status: 'completed', endedAt: 1_003_000 })

  // t3: strict > check: completed run createdAt === failed run endedAt -> must NOT mask.
  await store.reserveAgyRun({ runId: 'eq-rev-fail', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't3', createdAt: 1_000_000 })
  await store.updateAgyRun('eq-rev-fail', { status: 'failed', stopReason: 'boom', endedAt: 1_002_000 })
  await store.reserveAgyRun({ runId: 'eq-rev-ok', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't3', createdAt: 1_002_000 })
  await store.updateAgyRun('eq-rev-ok', { status: 'completed', endedAt: 1_004_000 })

  const snap = await delegation.getTodoSnapshot(agent.id)
  assert.equal(snap.items.find(i => i.id === 't1').hasFailedRuns, true, 'overlapping parallel non-dev sibling must not mask fast failure')
  assert.equal(snap.items.find(i => i.id === 't2').hasFailedRuns, true, 'interrupted non-dev run (endedAt:null) must not be masked')
  assert.equal(snap.items.find(i => i.id === 't3').hasFailedRuns, true, 'same-timestamp createdAt === endedAt must not mask failure')
  assert.equal(snap.summary.failedItems, 3)
})

test('DSH subagent cold-resume clears stale stopReason/errorCode in store and todo projection prefers errorCode over stopReason', async () => {
  let clock = 1_000_000
  const { store, delegation } = makeHarness({ now: () => clock })
  const agent = makeAgent('sess-dsh-cold-resume-clear')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [{ title: '冷续清理残留错误码', status: 'in_progress' }],
  })

  await store.reserveSubagent({
    childId: 'dev-cold-1',
    parentSessionId: agent.id,
    role: 'dev',
    allowedTools: ['read'],
    todoId: 't1',
    model: 'opencode-go/deepseek-v4.1-flash',
  })
  await store.updateSubagentStatus('dev-cold-1', 'failed', { stopReason: 'error', errorCode: 'PI_AI_ERROR' })

  const failedSnap = await delegation.getTodoSnapshot(agent.id)
  const failedItem = failedSnap.items.find(i => i.id === 't1')
  assert.equal(failedItem.displayState, 'shard_failed')
  assert.equal(failedItem.runs[0].status, 'failed')
  assert.equal(failedItem.runs[0].errorCode, 'PI_AI_ERROR', 'todo projection must prefer errorCode over generic stopReason')

  // Cold-resume via subagent/start -> active clears stale stopReason/errorCode immediately.
  clock += 1_000
  await delegation.onSubagentStart({ childId: 'dev-cold-1', parentSessionId: agent.id })
  const activeRec = await store.getSubagent('dev-cold-1')
  assert.equal(activeRec.status, 'active')
  assert.equal(Object.hasOwn(activeRec, 'stopReason'), false)
  assert.equal(Object.hasOwn(activeRec, 'errorCode'), false)

  // Cold-resume completes via subagent/end -> completed has no residual errorCode
  // and the whitelisted dev settlement auto-completes the todo.
  clock += 1_000
  await delegation.onSubagentEnd({ childId: 'dev-cold-1', stopReason: 'completed' })
  const doneRec = await store.getSubagent('dev-cold-1')
  assert.equal(doneRec.status, 'completed')
  assert.equal(Object.hasOwn(doneRec, 'stopReason'), false)
  assert.equal(Object.hasOwn(doneRec, 'errorCode'), false)

  const doneItem = await waitUntil(async () => {
    const item = (await delegation.getTodoSnapshot(agent.id)).items.find(i => i.id === 't1')
    return item.status === 'done' ? item : null
  }, 't1 auto-done after cold-resume completion')
  assert.equal(doneItem.displayState, 'done')
  assert.equal(doneItem.hasFailedRuns, false)
  assert.equal(doneItem.runs[0].status, 'completed')
  assert.equal(Object.hasOwn(doneItem.runs[0], 'errorCode'), false, 'completed run must not project any errorCode')

  // Projection falls back to stopReason when no structured errorCode is stored.
  await store.reserveSubagent({
    childId: 'dev-cold-2',
    parentSessionId: agent.id,
    role: 'dev',
    allowedTools: ['read'],
    todoId: 't1',
    model: 'opencode-go/deepseek-v4.1-flash',
  })
  await store.updateSubagentStatus('dev-cold-2', 'failed', { stopReason: 'error' })
  const fallbackSnap = await delegation.getTodoSnapshot(agent.id)
  const fallbackRun = fallbackSnap.items.find(i => i.id === 't1').runs.find(r => r.id === 'dev-cold-2')
  assert.equal(fallbackRun.errorCode, 'error', 'projection must fall back to stopReason when errorCode is absent')
})

test('DSH empty-reply recovery survives restart: failureKind persists for list_agents, cold resume keeps count, completed clears count and auto-completes the todo', async () => {
  const { createUnifiedControlMiddleware } = await import('../plugin/lib/unified-control.js')
  const storage = createMemoryStorage()
  const resolvers = new Map()
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  }
  const agent = makeAgent('sess-dsh-empty-reply-restart')
  const first = makeHarness({ storage, subagents })
  await first.delegation.handleTodo(agent, {
    op: 'init',
    items: [{ title: '空回复恢复跨重启', status: 'in_progress' }],
  })
  const dispatched = await first.delegation.dispatchRole(agent, 'dev', {
    prompt: 'Patch',
    name: 'dev-restart',
    writeSet: ['src/restart.js'],
    todoId: 't1',
  })
  assert.equal(dispatched.isError, false, JSON.stringify(dispatched.error ?? {}))
  resolvers.get(dispatched.value.childId)({ stopReason: 'error', errorMessage: 'PI_AI_ERROR: OpenCode Go: an empty reply' })
  const failedRec = await waitForSubagent(first.store, dispatched.value.childId)
  assert.equal(failedRec.status, 'failed')
  assert.equal(failedRec.failureKind, 'empty_reply')

  // Process restart: fresh store/delegation over the same storage, no in-memory queue.
  const second = makeHarness({ storage, subagents })
  const middleware = createUnifiedControlMiddleware({ delegation: second.delegation })
  const listed = await middleware(
    { name: 'list_agents', arguments: {}, agent },
    async () => ({ isError: false, value: { running: 0, limit: 6, agents: [{ name: 'dev-restart', status: 'inactive', description: 'dev' }] }, content: [] }),
  )
  const row = listed.value.agents.find(a => a.name === 'dev-restart')
  assert.match(row.description, /emptyReply=PI_AI_ERROR/u)
  assert.match(row.description, /recovery=0\/1/u)

  // send_message recovery on the fresh instance persists the counter across the synchronous subagent/start.
  const sendRes = await middleware(
    { name: 'send_message', arguments: { agent: 'dev-restart', message: '仅汇总' }, agent },
    async () => {
      await second.delegation.onSubagentStart({ childId: dispatched.value.childId, parentSessionId: agent.id })
      return { isError: false, value: { messageId: 'msg-restart' } }
    },
  )
  assert.equal(sendRes.isError, false, JSON.stringify(sendRes.error ?? {}))
  const activeRec = await second.store.getSubagent(dispatched.value.childId)
  assert.equal(activeRec.status, 'active')
  assert.equal(activeRec.emptyReplyRecoveries, 1)
  assert.equal(Object.hasOwn(activeRec, 'failureKind'), false, 'cold resume clears failureKind')
  const activeSnap = await second.delegation.getTodoSnapshot(agent.id)
  const activeItem = activeSnap.items.find(i => i.id === 't1')
  assert.equal(activeItem.runs[0].status, 'running')
  assert.equal(Object.hasOwn(activeItem.runs[0], 'errorCode'), false)

  // Completion clears the counter and the whitelisted dev settlement auto-completes the todo.
  await second.delegation.onSubagentEnd({ childId: dispatched.value.childId, stopReason: 'completed' })
  const doneRec = await second.store.getSubagent(dispatched.value.childId)
  assert.equal(doneRec.status, 'completed')
  assert.equal(Object.hasOwn(doneRec, 'emptyReplyRecoveries'), false)
  const doneItem = await waitUntil(async () => {
    const item = (await second.delegation.getTodoSnapshot(agent.id)).items.find(i => i.id === 't1')
    return item.status === 'done' ? item : null
  }, 't1 auto-done after recovered completion')
  assert.equal(doneItem.displayState, 'done')
  assert.equal(doneItem.hasFailedRuns, false)

  // A later non-empty-reply failure must not inherit a stale failureKind.
  await second.store.reserveSubagent({ childId: 'dev-other-fail', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't1', model: 'm' })
  await second.store.updateSubagentStatus('dev-other-fail', 'failed', { stopReason: 'error', errorMessage: 'boom' })
  const otherRec = await second.store.getSubagent('dev-other-fail')
  assert.equal(Object.hasOwn(otherRec, 'failureKind'), false)
})

test('needs_decision: completed run with blockedQuestions projects needs_decision + sync bucket, converges on follow-up, and yields to shard_failed', async () => {
  let clock = 1_000_000
  const { store, delegation } = makeHarness({ now: () => clock })
  const agent = makeAgent('sess-needs-decision')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '待决策项', status: 'in_progress' },
      { title: '并行待验收项', status: 'in_progress' },
    ],
  })

  // t2 stays awaiting_review so the sync-reminder bucket order (待决策 before 待验收) is observable.
  clock = 1_000_500
  await store.reserveAgyRun({ runId: 'agy-dec-review-ok', parentSessionId: agent.id, role: 'standaloneReview', model: 'm', todoId: 't2', createdAt: clock })
  await store.updateAgyRun('agy-dec-review-ok', { status: 'completed', endedAt: clock })

  // t1: completed agy run carrying one blocked question.
  clock = 1_001_000
  await store.reserveAgyRun({ runId: 'agy-dec-r1', parentSessionId: agent.id, role: 'design', model: 'm', todoId: 't1', createdAt: clock })
  await store.updateAgyRun('agy-dec-r1', {
    status: 'completed',
    endedAt: clock,
    blockedQuestions: [{ question: '方案 A 还是 B？' }],
  })

  const snap = await delegation.getTodoSnapshot(agent.id)
  const t1 = snap.items.find(i => i.id === 't1')
  const t2 = snap.items.find(i => i.id === 't2')
  assert.equal(t1.displayState, 'needs_decision')
  assert.equal(t1.unresolvedDecisionCount, 1)
  assert.equal(t1.runs[0].blockedQuestionCount, 1)
  assert.equal(Object.hasOwn(t2.runs[0], 'blockedQuestionCount'), false, 'run without blockedQuestions omits blockedQuestionCount')
  assert.equal(t2.unresolvedDecisionCount, 0)

  const pendingReminder = await delegation.getTodoSyncReminder(agent.id)
  assert.equal(typeof pendingReminder, 'string')
  assert.match(pendingReminder, /^\[easydev_todo\] 尚有 2\/2 项未关闭（待决策：t1；待验收：t2）/u)
  assert.ok(
    pendingReminder.indexOf('待决策：t1') < pendingReminder.indexOf('待验收：t2'),
    '待决策 bucket must precede 待验收 in the sync reminder',
  )

  // 续聊收敛: a clean completed follow-up run clears needs_decision and the counts.
  clock = 1_002_000
  await store.reserveAgyRun({ runId: 'agy-dec-r2', parentSessionId: agent.id, role: 'design', model: 'm', todoId: 't1', createdAt: clock })
  await store.updateAgyRun('agy-dec-r2', { status: 'completed', endedAt: clock })

  const converged = await delegation.getTodoSnapshot(agent.id)
  const convergedT1 = converged.items.find(i => i.id === 't1')
  assert.equal(convergedT1.displayState, 'awaiting_review')
  assert.equal(convergedT1.unresolvedDecisionCount, 0)
  assert.equal(convergedT1.runs.length, 2)
  assert.equal(convergedT1.runs[0].blockedQuestionCount, 1, 'audit count stays on the historical completed run')
  assert.equal(Object.hasOwn(convergedT1.runs[1], 'blockedQuestionCount'), false)
  const convergedReminder = await delegation.getTodoSyncReminder(agent.id)
  assert.match(convergedReminder, /待验收：t1, t2/u)
  assert.equal(convergedReminder.includes('待决策'), false)

  // 失败分片优先: a failed follow-up run (even carrying blockedQuestions) projects shard_failed, not needs_decision.
  clock = 1_003_000
  await store.reserveAgyRun({ runId: 'agy-dec-r3', parentSessionId: agent.id, role: 'design', model: 'm', todoId: 't1', createdAt: clock })
  await store.updateAgyRun('agy-dec-r3', {
    status: 'failed',
    stopReason: 'AGY_TIMEOUT',
    endedAt: clock,
    blockedQuestions: [{ question: '超时也带问题' }],
  })

  const failed = await delegation.getTodoSnapshot(agent.id)
  const failedT1 = failed.items.find(i => i.id === 't1')
  assert.equal(failedT1.displayState, 'shard_failed')
  assert.equal(failedT1.unresolvedDecisionCount, 0)
  assert.equal(failedT1.runs[2].blockedQuestionCount, 1)
  const failedReminder = await delegation.getTodoSyncReminder(agent.id)
  assert.match(failedReminder, /分片失败：t1/u)
  assert.equal(failedReminder.includes('待决策'), false)
})

// --- G1: blockedQuestions acceptance & dispatch gates -----------------------

test('G1 E2E: agy blockedQuestions blocks done/downstream/cross-role across later running/failed/timed_out rounds until decision, convergence, or old-record rules', async t => {
  let clock = 1_000_000
  const clients = []
  const agyClientFactory = () => {
    const client = createFakeAgyClient()
    clients.push(client)
    return client
  }
  const { delegation, store } = makeHarness({
    now: () => clock,
    agyClientFactory,
    config: normalizeEasyDevConfig({
      roles: { design: { provider: 'agy', model: 'des-high', reasoningEffort: 'inherit', totalTimeoutSec: 300 } },
    }),
  })
  t.after(() => delegation.abortAgyRuns())
  const agent = makeAgent('sess-g1')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: '待决策项', status: 'pending' }, // t1
      { title: '待决策下游', status: 'pending', dependsOn: ['t1'] }, // t2
      { title: '历史已完成无问题', status: 'done' }, // t3
      { title: '历史已完成下游', status: 'pending', dependsOn: ['t3'] }, // t4
      { title: '续聊收敛项', status: 'pending' }, // t5
      { title: '续聊收敛下游', status: 'pending', dependsOn: ['t5'] }, // t6
      { title: '跳过项', status: 'pending' }, // t7
      { title: '跳过下游', status: 'pending', dependsOn: ['t7'] }, // t8
      { title: '旧库已完成带未裁决', status: 'done' }, // t9
      { title: '旧库下游', status: 'pending', dependsOn: ['t9'] }, // t10
    ],
  })

  const blockedJson = extra => JSON.stringify({
    summary: 'v1',
    recommendation: 'ok',
    blockedQuestions: [{ question: '选方案 A 还是 B？' }],
    ...extra,
  })
  const cleanJson = JSON.stringify({ summary: 'clean', recommendation: 'go' })
  const dispatchDesign = async (todoId, prompt) => {
    const res = await delegation.dispatchRole(agent, 'design', { prompt, todoId })
    assert.equal(res.isError, false, JSON.stringify(res.error ?? {}))
    return { res, client: clients[clients.length - 1] }
  }
  const settle = async (runId, client, text, stopReason = 'end_turn') => {
    client.finish(text, stopReason)
    const waited = await delegation.handleAgyWait(agent, { runId })
    assert.equal(waited.value.terminal, true)
    return waited
  }

  // 1. agy settlement carrying blockedQuestions -> needs_decision projection.
  const { res: r1, client: c1 } = await dispatchDesign('t1', 'Design v1')
  await settle(r1.value.runId, c1, blockedJson())
  let snap = await delegation.getTodoSnapshot(agent.id)
  let t1 = snap.items.find(i => i.id === 't1')
  assert.equal(t1.displayState, 'needs_decision')
  assert.equal(t1.unresolvedDecisionCount, 1)
  assert.equal(t1.runs[0].blockedQuestionCount, 1)

  // 2. Marking done / downstream dependsOn dispatch / same-item cross-role
  //    dispatch are all blocked with UNRESOLVED_DECISIONS.
  const doneBlocked = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'done' })
  assert.equal(doneBlocked.isError, true)
  assert.equal(doneBlocked.error.info.code, 'UNRESOLVED_DECISIONS')
  const downstreamBlocked = await delegation.dispatchRole(agent, 'design', { prompt: 'downstream', todoId: 't2' })
  assert.equal(downstreamBlocked.isError, true)
  assert.equal(downstreamBlocked.error.info.code, 'UNRESOLVED_DECISIONS')
  const crossRoleBlocked = await delegation.dispatchRole(agent, 'dev', { prompt: 'cross role', todoId: 't1' })
  assert.equal(crossRoleBlocked.isError, true)
  assert.equal(crossRoleBlocked.error.info.code, 'UNRESOLVED_DECISIONS')

  // 3. blocked / skipped status updates are never blocked by the done gate.
  const markBlocked = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'blocked' })
  assert.equal(markBlocked.isError, false)
  assert.equal(markBlocked.value.items.find(i => i.id === 't1').status, 'blocked')
  const backToProgress = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'in_progress' })
  assert.equal(backToProgress.isError, false)

  // 4. Later running / failed / timed_out rounds on the same todoId must never
  //    mask the earlier unresolved completed round.
  const { res: r2, client: c2 } = await dispatchDesign('t1', 'Design retry running')
  snap = await delegation.getTodoSnapshot(agent.id)
  assert.equal(snap.items.find(i => i.id === 't1').displayState, 'running')
  const doneDuringRunning = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'done' })
  assert.equal(doneDuringRunning.isError, true)
  assert.equal(doneDuringRunning.error.info.code, 'UNRESOLVED_DECISIONS')
  await settle(r2.value.runId, c2, '', 'error')
  const doneAfterFailed = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'done' })
  assert.equal(doneAfterFailed.isError, true)
  assert.equal(doneAfterFailed.error.info.code, 'UNRESOLVED_DECISIONS')

  clock += 1000
  await store.reserveAgyRun({
    runId: 'agy-design-timeout-round',
    parentSessionId: agent.id,
    role: 'design',
    model: 'des-high',
    todoId: 't1',
    createdAt: clock,
  })
  await store.updateAgyRun('agy-design-timeout-round', { status: 'timed_out', endedAt: clock, errorCode: 'AGY_TIMEOUT' })
  const doneAfterTimeout = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'done' })
  assert.equal(doneAfterTimeout.isError, true)
  assert.equal(doneAfterTimeout.error.info.code, 'UNRESOLVED_DECISIONS')

  // 5. Invalid decision formats are rejected at the boundary (table-driven).
  for (const badDecision of [
    '',
    '   ',
    'boss: 越权来源',
    'user 缺冒号',
    'user:',
    'user:    ',
    `default: ${'长'.repeat(501)}`,
    'user: \u0001',
    123,
    { source: 'user', summary: 'x' },
  ]) {
    const res = await delegation.handleTodo(agent, { op: 'update', id: 't1', status: 'done', decision: badDecision })
    assert.equal(res.isError, true, `invalid decision ${JSON.stringify(badDecision)} must be rejected`)
    assert.equal(res.error.info.code, 'INVALID_ARGS')
  }
  const afterInvalid = await delegation.getTodoSnapshot(agent.id)
  const t1AfterInvalid = afterInvalid.items.find(i => i.id === 't1')
  assert.equal(t1AfterInvalid.status, 'in_progress', 'rejected decision must never flip status')
  assert.equal(Object.hasOwn(t1AfterInvalid, 'decision'), false)

  // 6. Atomic decision + done in one update, with secret redaction.
  const token = 'ghp_' + 'a'.repeat(36)
  clock += 1000
  const decided = await delegation.handleTodo(agent, {
    op: 'update',
    id: 't1',
    status: 'done',
    decision: `user: 选方案 A ${token}`,
  })
  assert.equal(decided.isError, false, JSON.stringify(decided.error ?? {}))
  const t1Decided = decided.value.items.find(i => i.id === 't1')
  assert.equal(t1Decided.status, 'done')
  assert.equal(t1Decided.decision.source, 'user')
  assert.equal(t1Decided.decision.runId, r1.value.runId)
  assert.equal(t1Decided.decision.resolvedAt, clock)
  assert.equal(t1Decided.decision.summary.includes(token), false, 'decision summary must be redacted')
  assert.match(t1Decided.decision.summary, /\[REDACTED:GitHub Token\]/u)
  const doneSnap = await delegation.getTodoSnapshot(agent.id)
  assert.equal(doneSnap.items.find(i => i.id === 't1').displayState, 'done')
  assert.equal(doneSnap.items.find(i => i.id === 't1').decision.summary.includes(token), false)

  // Downstream is now unblocked.
  const { res: rDown, client: cDown } = await dispatchDesign('t2', 'downstream after decision')
  await settle(rDown.value.runId, cDown, cleanJson)

  // 7. skipped clears the item's unresolved state and unblocks downstream.
  const { res: r7, client: c7 } = await dispatchDesign('t7', 'Design skip target')
  await settle(r7.value.runId, c7, blockedJson())
  const skipped = await delegation.handleTodo(agent, { op: 'update', id: 't7', status: 'skipped' })
  assert.equal(skipped.isError, false, JSON.stringify(skipped.error ?? {}))
  assert.equal(skipped.value.items.find(i => i.id === 't7').status, 'skipped')
  snap = await delegation.getTodoSnapshot(agent.id)
  assert.equal(snap.items.find(i => i.id === 't7').displayState, 'skipped')
  assert.equal(snap.items.find(i => i.id === 't7').unresolvedDecisionCount, 0)
  const { res: r8, client: c8 } = await dispatchDesign('t8', 'downstream after skipped')
  await settle(r8.value.runId, c8, cleanJson)

  // 8. send_message continuation is allowed and a clean follow-up round
  //    converges automatically (no decision needed).
  const { res: r5, client: c5 } = await dispatchDesign('t5', 'Design converge target')
  await settle(r5.value.runId, c5, blockedJson())
  clock += 5000
  const continued = await delegation.handleAgyContinue(agent, { runId: r5.value.runId, prompt: '按方案 A 收敛' })
  assert.equal(continued.isError, false, JSON.stringify(continued.error ?? {}))
  assert.equal((await store.getAgyRun(continued.value.runId)).todoId, 't5')
  const c5b = clients[clients.length - 1]
  await settle(continued.value.runId, c5b, cleanJson)
  const converged = await delegation.getTodoSnapshot(agent.id)
  const t5 = converged.items.find(i => i.id === 't5')
  assert.equal(t5.displayState, 'awaiting_review')
  assert.equal(t5.unresolvedDecisionCount, 0)
  assert.equal(Object.hasOwn(t5, 'decision'), false)
  const doneAfterConverge = await delegation.handleTodo(agent, { op: 'update', id: 't5', status: 'done' })
  assert.equal(doneAfterConverge.isError, false, JSON.stringify(doneAfterConverge.error ?? {}))
  const { res: r6, client: c6 } = await dispatchDesign('t6', 'downstream after convergence')
  await settle(r6.value.runId, c6, cleanJson)

  // 9. Legacy completed record without decision and without blockedQuestions
  //    (historical item) never blocks downstream.
  await store.reserveAgyRun({
    runId: 'agy-legacy-clean',
    parentSessionId: agent.id,
    role: 'design',
    model: 'des-high',
    todoId: 't3',
    createdAt: clock - 5000,
  })
  await store.updateAgyRun('agy-legacy-clean', { status: 'completed', endedAt: clock - 5000 })
  const { res: r4, client: c4 } = await dispatchDesign('t4', 'downstream after legacy clean')
  await settle(r4.value.runId, c4, cleanJson)

  // 10. Legacy done item whose latest completed run carries blockedQuestions and
  //     no decision is still blocked downstream.
  await store.reserveAgyRun({
    runId: 'agy-legacy-blocked',
    parentSessionId: agent.id,
    role: 'design',
    model: 'des-high',
    todoId: 't9',
    createdAt: clock - 4000,
  })
  await store.updateAgyRun('agy-legacy-blocked', {
    status: 'completed',
    endedAt: clock - 4000,
    blockedQuestions: [{ question: '旧库未裁决问题' }],
  })
  const legacyBlocked = await delegation.dispatchRole(agent, 'design', { prompt: 'downstream of legacy blocked', todoId: 't10' })
  assert.equal(legacyBlocked.isError, true)
  assert.equal(legacyBlocked.error.info.code, 'UNRESOLVED_DECISIONS')
})

// --- G2: dependsOn pre-dispatch gate ---------------------------------------

test('G2 E2E: explicit todoId dependsOn gate blocks all 5 roles before snapshots/slots, allows satisfied/concurrent/continue paths, and maps upstream gates', async t => {
  const wsDir = mkdtempSync(join(tmpdir(), 'easydev-g2-'))
  t.after(() => rmSync(wsDir, { recursive: true, force: true }))

  const makeResolvers = () => {
    const resolvers = new Map()
    const subagents = {
      listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
      startActivation: async opts => ({
        childId: opts.childId,
        result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
        dispose: async () => {},
      }),
    }
    return { resolvers, subagents }
  }
  const settleDsh = async (store, childId, resolvers, payload = { stopReason: 'completed' }) => {
    resolvers.get(childId)(payload)
    return waitForSubagent(store, childId)
  }

  // A. maxActiveShards=1 fully occupied: dependency failure must win over the
  //    concurrency cap, and no run/todo state may change.
  const { resolvers, subagents } = makeResolvers()
  const { delegation, store } = makeHarness({ subagents, maxActiveShards: 1 })
  const parent = makeAgentIn('sess-g2-main', wsDir)
  await delegation.handleTodo(parent, {
    op: 'init',
    items: [
      { title: 'done dep', status: 'done' }, // t1
      { title: 'skipped dep', status: 'skipped' }, // t2
      { title: 'pending dep', status: 'pending' }, // t3
      { title: 'in_progress dep', status: 'in_progress' }, // t4
      { title: 'blocked dep', status: 'blocked' }, // t5
      { title: 'waiting task', status: 'pending', dependsOn: ['t1', 't2', 't3', 't4', 't5'] }, // t6
      { title: 'ready task', status: 'pending' }, // t7
    ],
  })
  const hold = await delegation.dispatchRole(parent, 'scout', { prompt: 'hold the only slot' })
  assert.equal(hold.isError, false, JSON.stringify(hold.error ?? {}))
  const subagentCountBefore = (await store.listSubagentsByParent(parent.id)).length
  const agyCountBefore = (await store.listAgyRunsByParent(parent.id)).length
  const todoBefore = await store.getTodoList(parent.id)

  const roleCalls = [
    ['scout', { prompt: 'scout gate' }],
    ['design', { prompt: 'design gate' }],
    ['dev', { prompt: 'dev gate' }],
    ['review', { stage: 'dev', prompt: 'review gate' }],
    ['research', { prompt: 'research gate' }],
  ]
  for (const [role, args] of roleCalls) {
    const res = await delegation.dispatchRole(parent, role, { ...args, todoId: 't6' })
    assert.equal(res.isError, true, `${role} with explicit todoId must be gated`)
    assert.equal(res.error.info.code, 'DEPENDENCY_NOT_SATISFIED', `${role} must fail the dependency gate before CONCURRENCY_LIMIT_REACHED`)
  }
  // Each non-terminal dependency status independently blocks the dispatch.
  for (const depId of ['t3', 't4', 't5']) {
    await delegation.handleTodo(parent, { op: 'update', id: 't6', dependsOn: [depId] })
    const res = await delegation.dispatchRole(parent, 'scout', { prompt: `dep ${depId}`, todoId: 't6' })
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'DEPENDENCY_NOT_SATISFIED', `dependency ${depId} must be reported as unsatisfied`)
  }
  await delegation.handleTodo(parent, { op: 'update', id: 't6', dependsOn: ['t1', 't2', 't3', 't4', 't5'] })
  assert.equal((await store.listSubagentsByParent(parent.id)).length, subagentCountBefore, 'blocked dispatches must not create subagent records')
  assert.equal((await store.listAgyRunsByParent(parent.id)).length, agyCountBefore, 'blocked dispatches must not create agy records')
  const todoAfter = await store.getTodoList(parent.id)
  assert.deepEqual(todoAfter.items.map(i => [i.id, i.status]), todoBefore.items.map(i => [i.id, i.status]), 'blocked dispatches must not mutate todo status')
  assert.equal(store.activeHandles.size, 1, 'blocked dispatches must not take a slot')

  // Satisfy the pending/in_progress/blocked deps -> ready.
  await settleDsh(store, hold.value.childId, resolvers)
  await delegation.handleTodo(parent, {
    op: 'update',
    updates: [
      { id: 't3', status: 'done' },
      { id: 't4', status: 'skipped' },
      { id: 't5', status: 'done' },
    ],
  })
  const ready = await delegation.dispatchRole(parent, 'design', { prompt: 'ready dispatch', todoId: 't6' })
  assert.equal(ready.isError, false, JSON.stringify(ready.error ?? {}))
  await settleDsh(store, ready.value.childId, resolvers)

  // No todo list or unknown todoId is a no-op.
  const noTodoParent = makeAgentIn('sess-g2-notodo', wsDir)
  const noList = await delegation.dispatchRole(noTodoParent, 'scout', { prompt: 'no list', todoId: 't1' })
  assert.equal(noList.isError, false, JSON.stringify(noList.error ?? {}))
  await settleDsh(store, noList.value.childId, resolvers)
  const unknownId = await delegation.dispatchRole(parent, 'scout', { prompt: 'unknown todo id', todoId: 't99' })
  assert.equal(unknownId.isError, false, JSON.stringify(unknownId.error ?? {}))
  await settleDsh(store, unknownId.value.childId, resolvers)

  // B. Parallel dev shards with mutually exclusive writeSets sharing one ready todoId both pass.
  const parallelHarness = makeHarness({ subagents: makeResolvers().subagents, maxActiveShards: 2 })
  const parallelParent = makeAgentIn('sess-g2-parallel', wsDir)
  await parallelHarness.delegation.handleTodo(parallelParent, {
    op: 'init',
    items: [{ title: 'ready shared todoId', status: 'pending' }],
  })
  const devA = await parallelHarness.delegation.dispatchRole(parallelParent, 'dev', {
    prompt: 'shard A', writeSet: ['src/a.js'], todoId: 't1',
  })
  assert.equal(devA.isError, false, JSON.stringify(devA.error ?? {}))
  const devB = await parallelHarness.delegation.dispatchRole(parallelParent, 'dev', {
    prompt: 'shard B', writeSet: ['src/b.js'], todoId: 't1',
  })
  assert.equal(devB.isError, false, JSON.stringify(devB.error ?? {}))
  assert.notEqual(devB.error?.info?.code, 'DEPENDENCY_NOT_SATISFIED')

  // C. Dangling dependency in a persisted legacy todo record -> DEPENDENCY_NOT_SATISFIED.
  const danglingStorage = createMemoryStorage()
  danglingStorage.map.set('todo-sess-g2-dangling', {
    sessionId: 'sess-g2-dangling',
    version: 1,
    nextSeq: 3,
    createdAt: 1,
    updatedAt: 1,
    items: [
      { id: 't1', title: 'dangling dep', status: 'pending', dependsOn: ['t-missing'], createdAt: 1, updatedAt: 1 },
      { id: 't2', title: 'normal deps', status: 'pending', dependsOn: ['t1'], createdAt: 1, updatedAt: 1 },
    ],
  })
  const danglingHarness = makeHarness({ storage: danglingStorage, subagents: makeResolvers().subagents })
  const danglingParent = makeAgentIn('sess-g2-dangling', wsDir)
  const danglingRes = await danglingHarness.delegation.dispatchRole(danglingParent, 'scout', { prompt: 'dangling', todoId: 't1' })
  assert.equal(danglingRes.isError, true)
  assert.equal(danglingRes.error.info.code, 'DEPENDENCY_NOT_SATISFIED')
  const blockedByPendingDep = await danglingHarness.delegation.dispatchRole(danglingParent, 'scout', { prompt: 'pending dep', todoId: 't2' })
  assert.equal(blockedByPendingDep.isError, true)
  assert.equal(blockedByPendingDep.error.info.code, 'DEPENDENCY_NOT_SATISFIED')

  // D. Upstream unresolved decision / writeSet violation map to their own codes.
  const upstreamHarness = makeHarness({ subagents: makeResolvers().subagents })
  const upstreamParent = makeAgentIn('sess-g2-upstream', wsDir)
  await upstreamHarness.delegation.handleTodo(upstreamParent, {
    op: 'init',
    items: [
      { title: 'upstream unresolved', status: 'pending' }, // t1
      { title: 'upstream violation', status: 'pending' }, // t2
      { title: 'downstream unresolved', status: 'pending', dependsOn: ['t1'] }, // t3
      { title: 'downstream violation', status: 'pending', dependsOn: ['t2'] }, // t4
    ],
  })
  await upstreamHarness.store.reserveAgyRun({
    runId: 'agy-g2-unresolved',
    parentSessionId: upstreamParent.id,
    role: 'design',
    model: 'm',
    todoId: 't1',
    createdAt: 1000,
  })
  await upstreamHarness.store.updateAgyRun('agy-g2-unresolved', {
    status: 'completed',
    endedAt: 1000,
    blockedQuestions: [{ question: '未裁决？' }],
  })
  await upstreamHarness.store.reserveAgyRun({
    runId: 'agy-g2-violation',
    parentSessionId: upstreamParent.id,
    role: 'dev',
    model: 'm',
    todoId: 't2',
    createdAt: 2000,
  })
  await upstreamHarness.store.updateAgyRun('agy-g2-violation', {
    status: 'completed',
    endedAt: 2000,
    writeSetViolation: { detectedAt: 2000, paths: ['src/out.js'], totalCount: 1, sensitiveCount: 0, truncated: false },
  })
  const upstreamUnresolved = await upstreamHarness.delegation.dispatchRole(upstreamParent, 'scout', { prompt: 'down1', todoId: 't3' })
  assert.equal(upstreamUnresolved.isError, true)
  assert.equal(upstreamUnresolved.error.info.code, 'UNRESOLVED_DECISIONS')
  const upstreamViolation = await upstreamHarness.delegation.dispatchRole(upstreamParent, 'scout', { prompt: 'down2', todoId: 't4' })
  assert.equal(upstreamViolation.isError, true)
  assert.equal(upstreamViolation.error.info.code, 'WRITESET_VIOLATION')

  // E. send_message (agy handleAgyContinue + DSH reserveDshSendMessage/cold
  //    resume) never applies the G2 dependency gate.
  const { createUnifiedControlMiddleware } = await import('../plugin/lib/unified-control.js')
  const agyClients = []
  const resumeHarness = makeHarness({
    subagents: makeResolvers().subagents,
    maxActiveShards: 3,
    agyClientFactory: () => {
      const client = createFakeAgyClient()
      agyClients.push(client)
      return client
    },
    config: normalizeEasyDevConfig({
      roles: { design: { provider: 'agy', model: 'des-high', reasoningEffort: 'inherit', totalTimeoutSec: 300 } },
    }),
  })
  t.after(() => resumeHarness.delegation.abortAgyRuns())
  const resumeParent = makeAgentIn('sess-g2-resume', wsDir)
  await resumeHarness.delegation.handleTodo(resumeParent, {
    op: 'init',
    items: [
      { title: 'agy continue target', status: 'pending' }, // t1
      { title: 'unsatisfied dep', status: 'pending' }, // t2
      { title: 'dsh continue target', status: 'pending' }, // t3
    ],
  })
  const agyRun = await resumeHarness.delegation.dispatchRole(resumeParent, 'design', { prompt: 'agy design', todoId: 't1' })
  assert.equal(agyRun.isError, false, JSON.stringify(agyRun.error ?? {}))
  agyClients[0].finish('{"summary":"round1","recommendation":"ok"}')
  await resumeHarness.delegation.handleAgyWait(resumeParent, { runId: agyRun.value.runId })
  await resumeHarness.delegation.handleTodo(resumeParent, { op: 'update', id: 't1', dependsOn: ['t2'] })
  const middleware = createUnifiedControlMiddleware({ delegation: resumeHarness.delegation })
  const agyContinueRes = await middleware(
    { name: 'send_message', arguments: { agent: agyRun.value.runId, message: '继续收敛' }, agent: resumeParent },
    async () => ({ isError: false, value: { messageId: 'unexpected-agy-fallthrough' } }),
  )
  assert.equal(agyContinueRes.isError, false, JSON.stringify(agyContinueRes.error ?? {}))
  assert.equal(agyClients.length, 2, 'agy send_message must start a follow-up round despite unsatisfied deps')
  agyClients[1].finish('{"summary":"converged","recommendation":"ok"}')
  await resumeHarness.delegation.handleAgyWait(resumeParent, { runId: agyContinueRes.value.messageId })

  const resumeResolvers = new Map()
  const resumeSubagents = {
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { resumeResolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  }
  const dshHarness = makeHarness({ subagents: resumeSubagents, maxActiveShards: 2 })
  const dshParent = makeAgentIn('sess-g2-dsh-resume', wsDir)
  await dshHarness.delegation.handleTodo(dshParent, {
    op: 'init',
    items: [
      { title: 'dsh continue target', status: 'pending' }, // t1
      { title: 'dsh unsatisfied dep', status: 'pending' }, // t2
    ],
  })
  const dshRun = await dshHarness.delegation.dispatchRole(dshParent, 'dev', {
    prompt: 'dsh dev', name: 'dev-g2', writeSet: ['src/dsh.js'], todoId: 't1',
  })
  assert.equal(dshRun.isError, false, JSON.stringify(dshRun.error ?? {}))
  await settleDsh(dshHarness.store, dshRun.value.childId, resumeResolvers)
  await dshHarness.delegation.handleTodo(dshParent, { op: 'update', id: 't1', dependsOn: ['t2'] })
  const dshMiddleware = createUnifiedControlMiddleware({ delegation: dshHarness.delegation })
  let nextCalls = 0
  const dshSendRes = await dshMiddleware(
    { name: 'send_message', arguments: { agent: 'dev-g2', message: 'cold resume' }, agent: dshParent },
    async () => {
      nextCalls++
      await dshHarness.delegation.onSubagentStart({ childId: dshRun.value.childId, parentSessionId: dshParent.id })
      return { isError: false, value: { messageId: 'msg-dsh-1' } }
    },
  )
  assert.equal(dshSendRes.isError, false, JSON.stringify(dshSendRes.error ?? {}))
  assert.equal(nextCalls, 1, 'DSH send_message cold resume must not be blocked by G2')
  assert.equal((await dshHarness.store.getSubagent(dshRun.value.childId)).status, 'active')
  await dshHarness.delegation.onSubagentEnd({ childId: dshRun.value.childId, stopReason: 'completed' })
  assert.equal((await dshHarness.store.getSubagent(dshRun.value.childId)).status, 'completed')
})

test('autoCompleteSettled batch-completes whitelisted-role settled todos once and leaves review/decision/failed/violation/non-in_progress items untouched', async () => {
  let clock = 2_000_000
  const storage = createMemoryStorage()
  let todoWrites = 0
  const rawSet = storage.set.bind(storage)
  storage.set = async (key, value) => {
    if (key === 'todo-sess-auto-complete') todoWrites += 1
    return rawSet(key, value)
  }
  const { store, delegation } = makeHarness({ storage, now: () => clock })
  const agent = makeAgent('sess-auto-complete')
  const { AUTO_DONE_RUN_ROLES } = await import('../plugin/lib/todo-manager.js')
  assert.deepEqual([...AUTO_DONE_RUN_ROLES], ['scout', 'research', 'design', 'dev'])
  assert.equal(Object.isFrozen(AUTO_DONE_RUN_ROLES), true)

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { title: 'scout DSH 完成', status: 'in_progress', note: '保留备注' }, // t1
      { title: 'research agy 完成', status: 'in_progress' }, // t2
      { title: 'design agy 完成', status: 'in_progress' }, // t3
      { title: 'dev DSH 完成', status: 'in_progress' }, // t4
      { title: 'review 完成待验收', status: 'in_progress' }, // t5
      { title: 'design 未裁决问题', status: 'in_progress' }, // t6
      { title: 'dev 分片失败', status: 'in_progress' }, // t7
      { title: 'dev 并行未覆盖失败分片', status: 'in_progress' }, // t8
      { title: 'dev 写集越界', status: 'in_progress' }, // t9
      { title: '待开始项', status: 'pending' }, // t10
      { title: '阻塞项', status: 'blocked' }, // t11
      { title: '已完成项', status: 'done' }, // t12
    ],
  })
  todoWrites = 0
  const versionBefore = (await store.getTodoList(agent.id)).version

  // t1: scout via DSH subagent completed.
  clock = 2_000_100
  await store.reserveSubagent({ childId: 'ac-scout', parentSessionId: agent.id, role: 'scout', allowedTools: ['read'], todoId: 't1' })
  await store.updateSubagentStatus('ac-scout', 'completed')
  // t2: research via agy completed.
  clock = 2_000_200
  await store.reserveAgyRun({ runId: 'ac-research', parentSessionId: agent.id, role: 'research', model: 'm', todoId: 't2', createdAt: clock })
  await store.updateAgyRun('ac-research', { status: 'completed', endedAt: clock })
  // t3: design via agy completed.
  clock = 2_000_300
  await store.reserveAgyRun({ runId: 'ac-design', parentSessionId: agent.id, role: 'design', model: 'm', todoId: 't3', createdAt: clock })
  await store.updateAgyRun('ac-design', { status: 'completed', endedAt: clock })
  // t4: dev via DSH subagent completed.
  clock = 2_000_400
  await store.reserveSubagent({ childId: 'ac-dev', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't4' })
  await store.updateSubagentStatus('ac-dev', 'completed')
  // t5: review completed -> awaiting_review, never auto-completed.
  clock = 2_000_500
  await store.reserveSubagent({ childId: 'ac-review', parentSessionId: agent.id, role: 'review', allowedTools: ['read'], todoId: 't5' })
  await store.updateSubagentStatus('ac-review', 'completed')
  // t6: design completed with unresolved blockedQuestions -> needs_decision.
  clock = 2_000_600
  await store.reserveAgyRun({ runId: 'ac-design-q', parentSessionId: agent.id, role: 'design', model: 'm', todoId: 't6', createdAt: clock })
  await store.updateAgyRun('ac-design-q', { status: 'completed', endedAt: clock, blockedQuestions: [{ question: '方案 A 还是 B？' }] })
  // t7: dev failed -> shard_failed.
  clock = 2_000_700
  await store.reserveSubagent({ childId: 'ac-dev-fail', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't7' })
  await store.updateSubagentStatus('ac-dev-fail', 'failed', { stopReason: 'PI_AI_ERROR' })
  // t8: parallel dev shards, one failed + one completed -> awaiting_review but hasFailedRuns.
  clock = 2_000_800
  await store.reserveSubagent({ childId: 'ac-dev-p1', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't8' })
  await store.updateSubagentStatus('ac-dev-p1', 'failed', { stopReason: 'PI_AI_ERROR' })
  clock = 2_000_900
  await store.reserveSubagent({ childId: 'ac-dev-p2', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't8' })
  await store.updateSubagentStatus('ac-dev-p2', 'completed')
  // t9: dev completed with writeSetViolation -> awaiting_review but hasWriteSetViolation.
  clock = 2_001_000
  await store.reserveAgyRun({ runId: 'ac-dev-violation', parentSessionId: agent.id, role: 'dev', model: 'm', todoId: 't9', createdAt: clock })
  await store.updateAgyRun('ac-dev-violation', {
    status: 'completed',
    endedAt: clock,
    writeSetViolation: { detectedAt: clock, paths: ['src/out.js'], totalCount: 1, sensitiveCount: 0, truncated: false },
  })

  const before = await delegation.getTodoSnapshot(agent.id)
  const itemOf = (snap, id) => snap.items.find(i => i.id === id)
  for (const id of ['t1', 't2', 't3', 't4', 't5', 't8', 't9']) {
    assert.equal(itemOf(before, id).displayState, 'awaiting_review', `${id} must project awaiting_review`)
  }
  assert.equal(itemOf(before, 't6').displayState, 'needs_decision')
  assert.equal(itemOf(before, 't7').displayState, 'shard_failed')
  assert.equal(itemOf(before, 't8').hasFailedRuns, true)
  assert.equal(itemOf(before, 't9').hasWriteSetViolation, true)

  const completed = await delegation.autoCompleteSettledTodos(agent.id)
  assert.deepEqual(completed, ['t1', 't2', 't3', 't4'])
  assert.equal(todoWrites, 1, 'batch auto-complete must be a single mutate/write')

  const record = await store.getTodoList(agent.id)
  assert.equal(record.version, versionBefore + 1, 'version bumps exactly once')
  const t1Rec = record.items.find(i => i.id === 't1')
  assert.equal(t1Rec.status, 'done')
  assert.equal(t1Rec.note, '保留备注', 'unrelated item fields must be preserved')
  assert.equal(record.items.find(i => i.id === 't3').status, 'done')
  assert.equal(
    record.items.filter(i => i.id === 't1' || i.id === 't2' || i.id === 't3' || i.id === 't4').every(i => i.updatedAt === clock),
    true,
    'auto-completed items share the single mutate timestamp',
  )

  const after = await delegation.getTodoSnapshot(agent.id)
  assert.deepEqual(after.items.map(i => [i.id, i.status, i.displayState]), [
    ['t1', 'done', 'done'],
    ['t2', 'done', 'done'],
    ['t3', 'done', 'done'],
    ['t4', 'done', 'done'],
    ['t5', 'in_progress', 'awaiting_review'],
    ['t6', 'in_progress', 'needs_decision'],
    ['t7', 'in_progress', 'shard_failed'],
    ['t8', 'in_progress', 'awaiting_review'],
    ['t9', 'in_progress', 'awaiting_review'],
    ['t10', 'pending', 'pending'],
    ['t11', 'blocked', 'blocked'],
    ['t12', 'done', 'done'],
  ])

  // No candidates on a second pass: zero writes, version unchanged, empty result.
  const versionAfter = record.version
  todoWrites = 0
  assert.deepEqual(await delegation.autoCompleteSettledTodos(agent.id), [])
  assert.equal(todoWrites, 0, 'no candidates must not write the todo list')
  assert.equal((await store.getTodoList(agent.id)).version, versionAfter)
  // Blank/invalid sessionIds return [] without touching storage.
  assert.deepEqual(await delegation.autoCompleteSettledTodos('   '), [])
  assert.deepEqual(await delegation.autoCompleteSettledTodos(null), [])
  assert.equal(todoWrites, 0)
})

test('autoCompleteSettled re-checks candidates under the todo lock so a shard dispatched after the snapshot keeps the item in_progress', async () => {
  // 1. Race: the lock-free snapshot sees a settled dev shard (awaiting_review)
  //    but a new same-todoId shard is reserved before the mutate runs.
  const { delegation, store } = makeHarness()
  const agent = makeAgent('sess-auto-complete-race')
  await delegation.handleTodo(agent, { op: 'init', items: [{ title: '锁内重查竞态', status: 'in_progress' }] })
  await store.reserveSubagent({ childId: 'race-settled', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't1' })
  await store.updateSubagentStatus('race-settled', 'completed')
  const before = await delegation.getTodoSnapshot(agent.id)
  assert.equal(before.items[0].displayState, 'awaiting_review')

  const originalMutate = store.mutateTodoList.bind(store)
  let injected = 0
  store.mutateTodoList = async (sessionId, mutator) => {
    if (sessionId === agent.id && injected === 0) {
      injected += 1
      // A new shard on the same todoId reserved without the todo lock while the
      // item is still `in_progress`: the locked re-check must see it running.
      await store.reserveSubagent({ childId: 'race-new', parentSessionId: agent.id, role: 'dev', allowedTools: ['read'], todoId: 't1' })
      store.activeHandles.set('race-new', { childId: 'race-new', dispose: async () => {} })
    }
    return originalMutate(sessionId, mutator)
  }
  const versionBefore = (await store.getTodoList(agent.id)).version
  const completed = await delegation.autoCompleteSettledTodos(agent.id)
  assert.deepEqual(completed, [], 'a shard reserved between snapshot and persist must block auto-done')
  assert.equal(injected, 1, 'the locked re-check runs inside the single mutateTodoList call')
  const afterRace = await delegation.getTodoSnapshot(agent.id)
  assert.equal(afterRace.items[0].status, 'in_progress')
  assert.equal(afterRace.items[0].displayState, 'running')
  assert.equal((await store.getTodoList(agent.id)).version, versionBefore, 'no candidate under the lock must write nothing')
  store.activeHandles.delete('race-new')

  // 2. Control: without the interleaved dispatch the same settled state still auto-completes.
  const control = makeHarness()
  const controlAgent = makeAgent('sess-auto-complete-control')
  await control.delegation.handleTodo(controlAgent, { op: 'init', items: [{ title: '无竞态对照', status: 'in_progress' }] })
  await control.store.reserveSubagent({ childId: 'control-settled', parentSessionId: controlAgent.id, role: 'dev', allowedTools: ['read'], todoId: 't1' })
  await control.store.updateSubagentStatus('control-settled', 'completed')
  const controlBefore = (await control.store.getTodoList(controlAgent.id)).version
  assert.deepEqual(await control.delegation.autoCompleteSettledTodos(controlAgent.id), ['t1'])
  const controlSnap = await control.delegation.getTodoSnapshot(controlAgent.id)
  assert.equal(controlSnap.items[0].status, 'done')
  assert.equal(controlSnap.items[0].displayState, 'done')
  assert.equal((await control.store.getTodoList(controlAgent.id)).version, controlBefore + 1)
})

// --- B1: review(stage:"dev") dependsOn gate & unknown todoId fail-closed ---

test('B1 E2E: review(stage:"dev") requires non-empty dependsOn, dev/review unknown todoId fail closed, and other roles/stages stay exempt', async () => {
  const resolvers = new Map()
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  }
  const config = normalizeEasyDevConfig({
    roles: {
      dev: { provider: 'p', model: 'm' },
      review: { provider: 'p', model: 'm' },
      designReview: { provider: 'p', model: 'm' },
      standaloneReview: { provider: 'p', model: 'm' },
    },
  })
  const { delegation, store } = makeHarness({ subagents, config })
  const settle = async res => {
    resolvers.get(res.value.childId)({ stopReason: 'completed' })
    await waitForSubagent(store, res.value.childId)
  }
  const parent = makeAgent('sess-b1-main')
  await delegation.handleTodo(parent, {
    op: 'init',
    items: [
      { title: 'dev work', status: 'pending' }, // t1
      { title: 'review work', status: 'pending' }, // t2
    ],
  })

  // 1. review(stage:"dev") on an item without dependsOn -> REVIEW_DEPENDS_ON_REQUIRED with update guidance.
  const noDeps = await delegation.dispatchRole(parent, 'review', { stage: 'dev', prompt: 'review t2', todoId: 't2' })
  assert.equal(noDeps.isError, true)
  assert.equal(noDeps.error.info.code, 'REVIEW_DEPENDS_ON_REQUIRED')
  assert.match(noDeps.error.message, /任务 t2 未声明前置依赖（dependsOn）/u)
  assert.match(noDeps.error.message, /easydev_todo\(op:"update", id:"t2", dependsOn:\[/u)
  assert.equal((await store.listSubagentsByParent(parent.id)).length, 0, 'blocked review must not create a run record')
  assert.equal((await store.getTodoList(parent.id)).items.find(i => i.id === 't2').status, 'pending', 'blocked review must not mutate todo status')

  // 2. stage:"design"/"standalone" are not subject to the B1 dependsOn gate.
  const designReview = await delegation.dispatchRole(parent, 'review', { stage: 'design', prompt: 'design review t2', todoId: 't2' })
  assert.equal(designReview.isError, false, JSON.stringify(designReview.error ?? {}))
  await settle(designReview)
  const standaloneReview = await delegation.dispatchRole(parent, 'review', { stage: 'standalone', prompt: 'standalone review t2', todoId: 't2' })
  assert.equal(standaloneReview.isError, false, JSON.stringify(standaloneReview.error ?? {}))
  await settle(standaloneReview)

  // 3. dependsOn declared but unsatisfied -> DEPENDENCY_NOT_SATISFIED; t1 done -> passes.
  await delegation.handleTodo(parent, { op: 'update', id: 't2', dependsOn: ['t1'] })
  const unsatisfied = await delegation.dispatchRole(parent, 'review', { stage: 'dev', prompt: 'review t2', todoId: 't2' })
  assert.equal(unsatisfied.isError, true)
  assert.equal(unsatisfied.error.info.code, 'DEPENDENCY_NOT_SATISFIED')
  await delegation.handleTodo(parent, { op: 'update', id: 't1', status: 'done' })
  const reviewOk = await delegation.dispatchRole(parent, 'review', { stage: 'dev', prompt: 'review t2', todoId: 't2' })
  assert.equal(reviewOk.isError, false, JSON.stringify(reviewOk.error ?? {}))
  await settle(reviewOk)

  // 4. No todo list: review(stage:"dev") passes with or without todoId.
  const noListParent = makeAgent('sess-b1-nolist')
  const noListNoId = await delegation.dispatchRole(noListParent, 'review', { stage: 'dev', prompt: 'no list review' })
  assert.equal(noListNoId.isError, false, JSON.stringify(noListNoId.error ?? {}))
  await settle(noListNoId)
  const noListWithId = await delegation.dispatchRole(noListParent, 'review', { stage: 'dev', prompt: 'no list unknown id', todoId: 't99' })
  assert.equal(noListWithId.isError, false, JSON.stringify(noListWithId.error ?? {}))
  await settle(noListWithId)

  // 5. Existing list: dev/review(stage:"dev") unknown todoId fail closed; the other roles/stages stay allowed.
  const devUnknown = await delegation.dispatchRole(parent, 'dev', { prompt: 'dev unknown', todoId: 't99' })
  assert.equal(devUnknown.isError, true)
  assert.equal(devUnknown.error.info.code, 'TODO_ITEM_NOT_FOUND')
  assert.match(devUnknown.error.message, /未找到任务 todoId "t99"/u)
  const reviewUnknown = await delegation.dispatchRole(parent, 'review', { stage: 'dev', prompt: 'review unknown', todoId: 't99' })
  assert.equal(reviewUnknown.isError, true)
  assert.equal(reviewUnknown.error.info.code, 'TODO_ITEM_NOT_FOUND')
  for (const [role, args] of [
    ['scout', { prompt: 'scout unknown', todoId: 't99' }],
    ['design', { prompt: 'design unknown', todoId: 't99' }],
    ['research', { prompt: 'research unknown', todoId: 't99' }],
    ['review', { stage: 'design', prompt: 'design review unknown', todoId: 't99' }],
    ['review', { stage: 'standalone', prompt: 'standalone review unknown', todoId: 't99' }],
  ]) {
    const res = await delegation.dispatchRole(parent, role, args)
    assert.equal(res.isError, false, `${role} unknown todoId must stay allowed: ${JSON.stringify(res.error ?? {})}`)
    await settle(res)
  }

  // 6. maxActiveShards=1 full slot: B1 and unknown-todoId gates win over CONCURRENCY_LIMIT_REACHED with zero side effects.
  const fullResolvers = new Map()
  const fullSubagents = {
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { fullResolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  }
  const full = makeHarness({ subagents: fullSubagents, maxActiveShards: 1, config })
  const fullParent = makeAgent('sess-b1-full')
  await full.delegation.handleTodo(fullParent, { op: 'init', items: [{ title: 'open item', status: 'pending' }] })
  const hold = await full.delegation.dispatchRole(fullParent, 'scout', { prompt: 'hold slot' })
  assert.equal(hold.isError, false, JSON.stringify(hold.error ?? {}))
  const todoBefore = await full.store.getTodoList(fullParent.id)
  const b1AtCap = await full.delegation.dispatchRole(fullParent, 'review', { stage: 'dev', prompt: 'review at cap', todoId: 't1' })
  assert.equal(b1AtCap.isError, true)
  assert.equal(b1AtCap.error.info.code, 'REVIEW_DEPENDS_ON_REQUIRED', 'B1 must win over CONCURRENCY_LIMIT_REACHED')
  const unknownAtCap = await full.delegation.dispatchRole(fullParent, 'dev', { prompt: 'dev unknown at cap', todoId: 't99' })
  assert.equal(unknownAtCap.isError, true)
  assert.equal(unknownAtCap.error.info.code, 'TODO_ITEM_NOT_FOUND', 'unknown todoId must win over CONCURRENCY_LIMIT_REACHED')
  assert.equal((await full.store.listSubagentsByParent(fullParent.id)).length, 1, 'blocked dispatches must not create run records')
  assert.equal(full.store.activeHandles.size, 1, 'blocked dispatches must not take a slot')
  assert.deepEqual((await full.store.getTodoList(fullParent.id)).items, todoBefore.items, 'blocked dispatches must not mutate todos')
})

// --- B2: required todoId for dev/review(stage:"dev") + single todo read reuse ---

test('B2 E2E: dev & review(stage:"dev") require an existing todoId when open todos exist, fail closed on invalid/storage errors, and reuse one getTodoList read', async () => {
  const resolvers = new Map()
  const makeSubagents = () => ({
    listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  })
  const rolesConfig = {
    dev: { provider: 'p', model: 'm' },
    review: { provider: 'p', model: 'm' },
    designReview: { provider: 'p', model: 'm' },
    standaloneReview: { provider: 'p', model: 'm' },
  }
  const auditLog = createAuditLog()
  const { delegation, store } = makeHarness({
    subagents: makeSubagents(),
    config: normalizeEasyDevConfig({ roles: rolesConfig }),
    auditLog,
  })
  const settle = async res => {
    resolvers.get(res.value.childId)({ stopReason: 'completed' })
    await waitForSubagent(store, res.value.childId)
  }
  const originalGetTodoList = store.getTodoList.bind(store)
  let todoReads = 0
  store.getTodoList = async sid => {
    todoReads++
    return originalGetTodoList(sid)
  }

  // 1. Open list with 6 pending items: missing todoId is rejected with roleLabel + first 5 open ids.
  const parent = makeAgent('sess-b2-open')
  await delegation.handleTodo(parent, {
    op: 'init',
    items: Array.from({ length: 6 }, (_, i) => ({ title: `open ${i + 1}`, status: 'pending' })),
  })
  const devMissing = await delegation.dispatchRole(parent, 'dev', { prompt: 'dev without todoId' })
  assert.equal(devMissing.isError, true)
  assert.equal(devMissing.error.info.code, 'TODO_ID_REQUIRED')
  assert.match(devMissing.error.message, /派发 delegate_dev 时必须显式传入 todoId/u)
  assert.ok(devMissing.error.message.includes('t1, t2, t3, t4, t5'), 'open sample must list up to 5 open ids')
  assert.equal(devMissing.error.message.includes('t6'), false, 'open sample must be capped at 5 ids')
  const devNull = await delegation.dispatchRole(parent, 'dev', { prompt: 'dev null todoId', todoId: null })
  assert.equal(devNull.isError, true)
  assert.equal(devNull.error.info.code, 'TODO_ID_REQUIRED')
  const reviewMissing = await delegation.dispatchRole(parent, 'review', { stage: 'dev', prompt: 'review without todoId' })
  assert.equal(reviewMissing.isError, true)
  assert.equal(reviewMissing.error.info.code, 'TODO_ID_REQUIRED')
  assert.match(reviewMissing.error.message, /派发 delegate_review\(stage:"dev"\) 时必须显式传入 todoId/u)
  assert.equal((await store.listSubagentsByParent(parent.id)).length, 0, 'missing todoId must not create run records')
  const rejections = auditLog.recent({ sessionId: parent.id, kind: 'dispatch_rejected' })
  assert.ok(rejections.some(ev => ev.code === 'TODO_ID_REQUIRED'), 'missing todoId must be audited as dispatch_rejected')

  // 2. Non-terminal status matrix (pending / in_progress / blocked) all require todoId.
  for (const status of ['pending', 'in_progress', 'blocked']) {
    const agent = makeAgent(`sess-b2-${status}`)
    await delegation.handleTodo(agent, { op: 'init', items: [{ title: `open ${status}`, status }] })
    for (const [role, args] of [['dev', { prompt: 'dev' }], ['review', { stage: 'dev', prompt: 'review' }]]) {
      const res = await delegation.dispatchRole(agent, role, args)
      assert.equal(res.isError, true, `${role} must require todoId when a ${status} item is open`)
      assert.equal(res.error.info.code, 'TODO_ID_REQUIRED')
    }
  }

  // 3. provider:"auto" routed dev path also fails closed before any routing/run.
  const autoHarness = makeHarness({
    subagents: makeSubagents(),
    config: normalizeEasyDevConfig({
      models: { logical: { entries: [{ provider: 'p', model: 'm' }] } },
      roles: { dev: { provider: 'auto', model: 'logical', reasoningEffort: 'high' } },
    }),
  })
  const autoParent = makeAgent('sess-b2-auto')
  await autoHarness.delegation.handleTodo(autoParent, { op: 'init', items: [{ title: 'auto open', status: 'pending' }] })
  const autoRes = await autoHarness.delegation.dispatchRole(autoParent, 'dev', { prompt: 'auto dev without todoId' })
  assert.equal(autoRes.isError, true)
  assert.equal(autoRes.error.info.code, 'TODO_ID_REQUIRED')
  assert.equal((await autoHarness.store.listSubagentsByParent(autoParent.id)).length, 0)

  // 4. maxActiveShards=1 full slot: TODO_ID_REQUIRED wins over CONCURRENCY_LIMIT_REACHED.
  const capResolvers = new Map()
  const capHarness = makeHarness({
    subagents: {
      listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
      startActivation: async opts => ({
        childId: opts.childId,
        result: new Promise(resolve => { capResolvers.set(opts.childId, resolve) }),
        dispose: async () => {},
      }),
    },
    maxActiveShards: 1,
    config: normalizeEasyDevConfig({ roles: rolesConfig }),
  })
  const capParent = makeAgent('sess-b2-cap')
  await capHarness.delegation.handleTodo(capParent, { op: 'init', items: [{ title: 'cap open', status: 'pending' }] })
  const hold = await capHarness.delegation.dispatchRole(capParent, 'scout', { prompt: 'hold slot' })
  assert.equal(hold.isError, false, JSON.stringify(hold.error ?? {}))
  const devAtCap = await capHarness.delegation.dispatchRole(capParent, 'dev', { prompt: 'dev at cap' })
  assert.equal(devAtCap.isError, true)
  assert.equal(devAtCap.error.info.code, 'TODO_ID_REQUIRED')
  const reviewAtCap = await capHarness.delegation.dispatchRole(capParent, 'review', { stage: 'dev', prompt: 'review at cap' })
  assert.equal(reviewAtCap.isError, true)
  assert.equal(reviewAtCap.error.info.code, 'TODO_ID_REQUIRED')
  assert.equal((await capHarness.store.listSubagentsByParent(capParent.id)).length, 1, 'only the slot holder has a run record')
  assert.equal(capHarness.store.activeHandles.size, 1, 'blocked dispatches must not take a slot')

  // 5. Invalid todoId shapes return INVALID_ARGS with zero todo storage reads.
  todoReads = 0
  for (const bad of ['', '   ', 123, 'bad id']) {
    const res = await delegation.dispatchRole(parent, 'dev', { prompt: 'invalid todoId', todoId: bad })
    assert.equal(res.isError, true, `todoId ${JSON.stringify(bad)} must be invalid`)
    assert.equal(res.error.info.code, 'INVALID_ARGS')
  }
  assert.equal(todoReads, 0, 'invalid todoId must fail before any todo storage read')
  const invalidRejections = auditLog.recent({ sessionId: parent.id, kind: 'dispatch_rejected' })
  assert.ok(invalidRejections.some(ev => ev.code === 'INVALID_ARGS' && ev.reasonClass === 'invalid_todo_id'))

  // 6. Storage failure fails closed with STORAGE_ERROR for dev/review(stage:"dev").
  const failing = makeHarness({
    subagents: makeSubagents(),
    config: normalizeEasyDevConfig({ roles: rolesConfig }),
    auditLog,
  })
  const failingParent = makeAgent('sess-b2-storage')
  await failing.delegation.handleTodo(failingParent, { op: 'init', items: [{ title: 'storage open', status: 'pending' }] })
  failing.store.getTodoList = async () => { throw new Error('storage IO failure') }
  const devStorage = await failing.delegation.dispatchRole(failingParent, 'dev', { prompt: 'dev storage' })
  assert.equal(devStorage.isError, true)
  assert.equal(devStorage.error.info.code, 'STORAGE_ERROR')
  const reviewStorage = await failing.delegation.dispatchRole(failingParent, 'review', { stage: 'dev', prompt: 'review storage', todoId: 't1' })
  assert.equal(reviewStorage.isError, true)
  assert.equal(reviewStorage.error.info.code, 'STORAGE_ERROR')
  assert.ok(auditLog.recent({ sessionId: failingParent.id, kind: 'dispatch_rejected' }).some(ev => ev.code === 'STORAGE_ERROR'))

  // 7. No list, or all items terminal (done/skipped): missing todoId is allowed for dev/review(stage:"dev").
  const emptyParent = makeAgent('sess-b2-nolist')
  todoReads = 0
  const noListDev = await delegation.dispatchRole(emptyParent, 'dev', { prompt: 'no list dev' })
  assert.equal(noListDev.isError, false, JSON.stringify(noListDev.error ?? {}))
  assert.equal(todoReads, 1, 'dev without todoId reads the empty list exactly once per dispatch')
  await settle(noListDev)
  todoReads = 0
  const noListReview = await delegation.dispatchRole(emptyParent, 'review', { stage: 'dev', prompt: 'no list review' })
  assert.equal(noListReview.isError, false, JSON.stringify(noListReview.error ?? {}))
  assert.equal(todoReads, 1, 'review(stage:"dev") without todoId reads the empty list exactly once per dispatch')
  await settle(noListReview)

  const terminalParent = makeAgent('sess-b2-terminal')
  await delegation.handleTodo(terminalParent, {
    op: 'init',
    items: [{ title: 'done item', status: 'done' }, { title: 'skipped item', status: 'skipped' }],
  })
  const terminalDev = await delegation.dispatchRole(terminalParent, 'dev', { prompt: 'terminal dev' })
  assert.equal(terminalDev.isError, false, JSON.stringify(terminalDev.error ?? {}))
  await settle(terminalDev)
  const terminalReview = await delegation.dispatchRole(terminalParent, 'review', { stage: 'dev', prompt: 'terminal review' })
  assert.equal(terminalReview.isError, false, JSON.stringify(terminalReview.error ?? {}))
  await settle(terminalReview)

  // 8. Non-dev/review roles omitting todoId on an open list pass with ZERO getTodoList reads during dispatch.
  for (const [role, args] of [
    ['scout', { prompt: 'scout no todoId' }],
    ['design', { prompt: 'design no todoId' }],
    ['research', { prompt: 'research no todoId' }],
    ['review', { stage: 'design', prompt: 'design review no todoId' }],
    ['review', { stage: 'standalone', prompt: 'standalone review no todoId' }],
  ]) {
    todoReads = 0
    const res = await delegation.dispatchRole(parent, role, args)
    assert.equal(res.isError, false, `${role} without todoId must stay allowed: ${JSON.stringify(res.error ?? {})}`)
    assert.equal(todoReads, 0, `${role} without todoId must not read the todo list during dispatch`)
    await settle(res)
  }

  // 9. Explicit todoId shares exactly ONE getTodoList read between writeSet inheritance and checkDispatchGates.
  const singleParent = makeAgent('sess-b2-single-read')
  await delegation.handleTodo(singleParent, {
    op: 'init',
    items: [{ title: 'reuse item', status: 'pending', writeSet: ['src/reuse.js'] }],
  })
  todoReads = 0
  const inherited = await delegation.dispatchRole(singleParent, 'dev', { prompt: 'dev reuse', todoId: 't1' })
  assert.equal(inherited.isError, false, JSON.stringify(inherited.error ?? {}))
  assert.equal(todoReads, 1, 'explicit todoId dispatch must read getTodoList exactly once')
  const rec = await store.getSubagent(inherited.value.childId)
  assert.deepEqual(rec.writeSet, ['src/reuse.js'], 'writeSet inheritance must reuse the same todo record')
  await settle(inherited)
})

// --- PR#3 P1: disjointDependsOn, unscopedReadyIds, getMissedParallelReady ---

test('PR#3 P1: parallelHint reports disjointDependsOn and unscopedReadyIds with exact gating', async () => {
  const { delegation } = makeHarness({
    config: normalizeEasyDevConfig({
      roles: { dev: { provider: 'p', model: 'm' } },
      workflow: { maxActiveShards: 3 },
    }),
  })

  // 1. disjointDependsOn: lists [a.id, b.id] only for pending b with disjoint non-empty writeSet depending on non-terminal a with non-empty writeSet.
  const depAgent = makeAgent('sess-pr3-disjoint')
  const depInit = await delegation.handleTodo(depAgent, {
    op: 'init',
    items: [
      { title: 'a1 pending scoped', status: 'pending', writeSet: ['src/a.js'] }, // t1
      { title: 'b1 disjoint dep on t1', status: 'pending', writeSet: ['src/b.js'], dependsOn: ['t1'] }, // t2 -> [t1, t2]
      { title: 'b2 overlapping dep on t1', status: 'pending', writeSet: ['src/a.js'], dependsOn: ['t1'] }, // t3 -> no
      { title: 'b3 unscoped dep on t1', status: 'pending', dependsOn: ['t1'] }, // t4 -> no
      { title: 'a2 unscoped', status: 'in_progress' }, // t5
      { title: 'b4 dep on unscoped t5', status: 'pending', writeSet: ['src/c.js'], dependsOn: ['t5'] }, // t6 -> no
      { title: 'a3 done scoped', status: 'done', writeSet: ['src/d.js'] }, // t7
      { title: 'b5 dep on done t7', status: 'pending', writeSet: ['src/e.js'], dependsOn: ['t7'] }, // t8 -> no (terminal)
      { title: 'a4 in_progress scoped', status: 'in_progress', writeSet: ['src/f.js'] }, // t9
      { title: 'b6 disjoint dep on in_progress t9', status: 'pending', writeSet: ['src/g.js'], dependsOn: ['t9'] }, // t10 -> [t9, t10]
      { title: 'b7 already in_progress dep on t1', status: 'in_progress', writeSet: ['src/h.js'], dependsOn: ['t1'] }, // t11 -> no (not pending)
      { title: 'a5 blocked scoped', status: 'blocked', writeSet: ['src/i.js'] }, // t12
      { title: 'b8 disjoint dep on blocked t12', status: 'pending', writeSet: ['src/j.js'], dependsOn: ['t12'] }, // t13 -> [t12, t13]
      { title: 'b9 skipped dep', status: 'skipped', writeSet: ['src/k.js'] }, // t14
      { title: 'b10 dep on skipped t14', status: 'pending', writeSet: ['src/l.js'], dependsOn: ['t14'] }, // t15 -> no (terminal)
    ],
  })
  assert.equal(depInit.isError, false, JSON.stringify(depInit.error ?? {}))
  assert.deepEqual(depInit.value.parallelHint.disjointDependsOn, [
    ['t1', 't2'],
    ['t9', 't10'],
    ['t12', 't13'],
  ])
  assert.deepEqual(depInit.value.parallelHint.unscopedReadyIds, [])

  // 2. unscopedReadyIds: >=2 ready unscoped items with readyBatch empty & remainingSlots > 0.
  const unscopedAgent = makeAgent('sess-pr3-unscoped')
  const twoUnscoped = await delegation.handleTodo(unscopedAgent, {
    op: 'init',
    items: [
      { title: 'unscoped 1' }, // t1
      { title: 'unscoped 2' }, // t2
    ],
  })
  assert.equal(twoUnscoped.isError, false)
  assert.deepEqual(twoUnscoped.value.parallelHint.readyBatch, [])
  assert.deepEqual(twoUnscoped.value.parallelHint.unscopedReadyIds, ['t1', 't2'])

  // Adding a scoped ready item populates readyBatch -> unscopedReadyIds becomes [].
  const withScoped = await delegation.handleTodo(unscopedAgent, {
    op: 'add',
    items: [{ title: 'scoped 3', writeSet: ['src/scoped.js'] }],
  })
  assert.equal(withScoped.isError, false)
  assert.deepEqual(withScoped.value.parallelHint.readyBatch, ['t3'])
  assert.deepEqual(withScoped.value.parallelHint.unscopedReadyIds, [])

  // Single ready unscoped item -> [].
  const singleUnscoped = await delegation.handleTodo(makeAgent('sess-pr3-single'), {
    op: 'init',
    items: [{ title: 'only one' }],
  })
  assert.equal(singleUnscoped.isError, false)
  assert.deepEqual(singleUnscoped.value.parallelHint.unscopedReadyIds, [])

  // remainingSlots === 0 -> [].
  const { delegation: fullDelegation } = makeHarness({
    subagents: {
      listAuthorizedModels: async () => [{ provider: 'p', model: 'm' }],
      startActivation: async opts => ({ childId: opts.childId, result: new Promise(() => {}), dispose: async () => {} }),
    },
    maxActiveShards: 1,
    config: normalizeEasyDevConfig({ roles: { scout: { provider: 'p', model: 'm' } } }),
  })
  const fullAgent = makeAgent('sess-pr3-full-slots')
  await fullDelegation.handleTodo(fullAgent, {
    op: 'init',
    items: [{ title: 'u1' }, { title: 'u2' }],
  })
  const holder = await fullDelegation.dispatchRole(fullAgent, 'scout', { prompt: 'hold' })
  assert.equal(holder.isError, false)
  const atZero = await fullDelegation.handleTodo(fullAgent, { op: 'get' })
  assert.equal(atZero.value.parallelHint.remainingSlots, 0)
  assert.deepEqual(atZero.value.parallelHint.unscopedReadyIds, [])

  // remainingSlots === null (no getSlotBudget) still reports unscopedReadyIds when >=2 ready & readyBatch empty.
  const { store: noBudgetStore } = makeHarness()
  const noBudgetManager = createTodoManager({ getStore: () => noBudgetStore })
  const noBudgetRes = await noBudgetManager.handleTodo(makeAgent('sess-pr3-null-slots'), {
    op: 'init',
    items: [{ title: 'u1' }, { title: 'u2' }],
  })
  assert.equal(noBudgetRes.isError, false)
  assert.equal(noBudgetRes.value.parallelHint.remainingSlots, null)
  assert.deepEqual(noBudgetRes.value.parallelHint.unscopedReadyIds, ['t1', 't2'])
})

test('PR#3 P1: getMissedParallelReady enforces single scoped active shard, slot budget, greedy disjoint scan, and cwd fallback', async () => {
  const { store } = makeHarness()
  let slotBudget = { activeShards: 1, maxActiveShards: 3 }
  const manager = createTodoManager({
    getStore: () => store,
    getSlotBudget: async () => slotBudget,
  })
  const wsDir = process.cwd()
  const agent = makeAgentIn('sess-pr3-missed', wsDir)

  await manager.handleTodo(agent, {
    op: 'init',
    items: [
      { title: 'active item', status: 'in_progress', writeSet: ['src/a.js'] }, // t1
      { title: 'conflicts with active', status: 'pending', writeSet: ['src/a.js'] }, // t2
      { title: 'disjoint b', status: 'pending', writeSet: ['src/b.js'] }, // t3
      { title: 'overlaps b', status: 'pending', writeSet: ['src/b.js'] }, // t4
      { title: 'unscoped pending', status: 'pending' }, // t5
      { title: 'blocked by t1', status: 'pending', writeSet: ['src/c.js'], dependsOn: ['t1'] }, // t6
      { title: 'disjoint d', status: 'pending', writeSet: ['src/d.js'] }, // t7
      { title: 'disjoint e (over cap)', status: 'pending', writeSet: ['src/e.js'] }, // t8
    ],
  })

  // Happy path: remainingSlots=2 -> t3 and t7 selected; t2 conflicts with active, t4 conflicts with t3, t5 unscoped, t6 dep unsatisfied, t8 exceeds cap.
  const missed = await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [{ id: 'dev-1', writeSet: ['src/a.js'], cwd: wsDir }],
    cwd: wsDir,
  })
  assert.deepEqual(missed, { count: 2, readyIds: ['t3', 't7'] })

  // cwd omitted falls back to activeDev.cwd.
  const fallbackCwd = await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [{ id: 'dev-1', writeSet: ['src/a.js'], cwd: wsDir }],
  })
  assert.deepEqual(fallbackCwd, { count: 2, readyIds: ['t3', 't7'] })

  // remainingSlots=1 caps result at 1.
  slotBudget = { activeShards: 1, maxActiveShards: 2 }
  assert.deepEqual(await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [{ id: 'dev-1', writeSet: ['src/a.js'], cwd: wsDir }],
    cwd: wsDir,
  }), { count: 1, readyIds: ['t3'] })

  // Precondition failures return { count: 0, readyIds: [] }.
  slotBudget = { activeShards: 1, maxActiveShards: 1 }
  assert.deepEqual(await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [{ id: 'dev-1', writeSet: ['src/a.js'], cwd: wsDir }],
    cwd: wsDir,
  }), { count: 0, readyIds: [] })

  slotBudget = { activeShards: 1, maxActiveShards: 4 }
  assert.deepEqual(await manager.getMissedParallelReady(agent.id, { activeDevShards: [], cwd: wsDir }), { count: 0, readyIds: [] })
  assert.deepEqual(await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [
      { id: 'dev-1', writeSet: ['src/a.js'], cwd: wsDir },
      { id: 'dev-2', writeSet: ['src/b.js'], cwd: wsDir },
    ],
    cwd: wsDir,
  }), { count: 0, readyIds: [] })
  assert.deepEqual(await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [{ id: 'dev-1', writeSet: null, cwd: wsDir }],
    cwd: wsDir,
  }), { count: 0, readyIds: [] })
  assert.deepEqual(await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [{ id: 'dev-1', writeSet: [], cwd: wsDir }],
    cwd: wsDir,
  }), { count: 0, readyIds: [] })
  assert.deepEqual(await manager.getMissedParallelReady('   ', {
    activeDevShards: [{ id: 'dev-1', writeSet: ['src/a.js'], cwd: wsDir }],
    cwd: wsDir,
  }), { count: 0, readyIds: [] })

  slotBudget = null
  assert.deepEqual(await manager.getMissedParallelReady(agent.id, {
    activeDevShards: [{ id: 'dev-1', writeSet: ['src/a.js'], cwd: wsDir }],
    cwd: wsDir,
  }), { count: 0, readyIds: [] })
})

test('easydev_todo normalizes the `todos` alias to `items` and names the received keys on unusable payloads', async () => {
  const { delegation } = makeHarness({})
  const agent = makeAgent('sess-todo-alias')

  // init: models drift to the built-in todo shape (`todos`); it is accepted as `items`.
  const viaAlias = await delegation.handleTodo(agent, {
    op: 'init',
    todos: [
      { title: '实现', status: 'in_progress', writeSet: ['src/a.js'] },
      { title: '审查', dependsOn: ['t1'] },
    ],
  })
  assert.equal(viaAlias.isError, false)
  assert.deepEqual(viaAlias.value.items.map(i => [i.id, i.title, i.status]), [
    ['t1', '实现', 'in_progress'],
    ['t2', '审查', 'pending'],
  ])
  assert.deepEqual(viaAlias.value.items[0].writeSet, ['src/a.js'])
  assert.deepEqual(viaAlias.value.items[1].dependsOn, ['t1'])

  // add: the alias appends too.
  const added = await delegation.handleTodo(agent, { op: 'add', todos: [{ title: '交付' }] })
  assert.equal(added.isError, false)
  assert.deepEqual(added.value.items.map(i => i.id), ['t1', 't2', 't3'])

  // Canonical `items` wins when both keys are present.
  const both = await delegation.handleTodo(agent, {
    op: 'add',
    items: [{ title: '规范字段' }],
    todos: [{ title: '别名字段' }],
  })
  assert.equal(both.isError, false)
  assert.deepEqual(both.value.items.slice(3).map(i => i.title), ['规范字段'])

  // A wrong key is still rejected, but the error names the keys that actually arrived.
  const wrongKey = await delegation.handleTodo(agent, { op: 'init', tasks: [{ title: '错键' }] })
  assert.equal(wrongKey.isError, true)
  assert.equal(wrongKey.error.info.code, 'INVALID_ARGS')
  assert.match(wrongKey.error.message, /^init 需要 1\.\.50 条任务 items：缺少 items（实际收到键：tasks）$/)

  // The alias never bypasses shape validation.
  const badAlias = await delegation.handleTodo(agent, { op: 'init', replace: true, todos: 'oops' })
  assert.equal(badAlias.isError, true)
  assert.equal(badAlias.error.info.code, 'INVALID_ARGS')
  assert.match(badAlias.error.message, /items 必须是数组，实际为 string/)

  const empty = await delegation.handleTodo(agent, { op: 'init', todos: [] })
  assert.equal(empty.isError, true)
  assert.match(empty.error.message, /items 为空数组/)

  const tooMany = await delegation.handleTodo(agent, {
    op: 'init',
    todos: Array.from({ length: 51 }, (_, i) => ({ title: `任务 ${i}` })),
  })
  assert.equal(tooMany.isError, true)
  assert.match(tooMany.error.message, /items 共 51 条，超过上限 50/)

  // add keeps its own wording and gains the same diagnosis.
  const badAdd = await delegation.handleTodo(agent, { op: 'add', tasks: [{ title: '错键' }] })
  assert.equal(badAdd.isError, true)
  assert.equal(badAdd.error.info.code, 'INVALID_ARGS')
  assert.match(badAdd.error.message, /^add 需要非空 items 数组（或单条 title），最多 50 条：缺少 items（实际收到键：tasks）$/)

  // No rejected call wrote anything.
  const after = await delegation.handleTodo(agent, { op: 'get' })
  assert.equal(after.value.items.length, 4)
})
