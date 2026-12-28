import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { apply as applyConfig, DEFAULT_CONFIG, normalizeEasyDevConfig } from '../plugin/config.js'
import { createEasyDevService } from '../plugin/easydev-service.js'
import { OWN_TOOLS } from '../plugin/policy.js'
import { createRoleDelegation, ROLE_TOOL_ALLOWLISTS } from '../plugin/role-delegation.js'
import { createSettingsRpcHandler } from '../plugin/settings-rpc.js'
import { createStateStore, SEVEN_DAYS_MS, TODO_GC_GRACE_MS } from '../plugin/state-store.js'
import { registerTodoFeed } from '../plugin/lib/todo-feeds.js'
import {
  DEFAULT_STALE_THRESHOLD_MS,
  MAX_TODO_ITEMS,
  MAX_TODO_NOTE_CHARS,
  MAX_TODO_TITLE_CHARS,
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
  })
  return { ctx, store, svc, delegation, storage }
}

const makeAgent = id => ({ id, session: { id, header: { cwd: process.cwd() }, events: [] } })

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

  const snapDone = await delegation.getTodoSnapshot(agent.id)
  assert.equal(snapDone.items[0].displayState, 'awaiting_review')
  assert.equal(snapDone.items[0].activeRunCount, 0)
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
