import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as applyConfig, DEFAULT_CONFIG, normalizeEasyDevConfig } from '../plugin/config.js'
import { resolveRouting } from '../plugin/lib/model-router.js'
import { createEasyDevService } from '../plugin/easydev-service.js'
import { OWN_TOOLS } from '../plugin/policy.js'
import { createRoleDelegation, ROLE_TOOL_ALLOWLISTS } from '../plugin/role-delegation.js'
import { createStateStore } from '../plugin/state-store.js'
import { createAgyProvider, AGY_RUN_DEFAULTS } from '../plugin/lib/agy/provider.js'
import { makeJsonToolResult, makeToolError, renderTodoToolOutput, resolveWorkspaceCwd, roleModelOf } from '../plugin/lib/delegation-boundary.js'
import { verifyDesignManifestAnchors, writeDesignFileAtomically } from '../plugin/lib/design-output.js'
import { executeMeasure } from '../plugin/lib/measure.js'
import { createUnifiedControlContentMiddleware, createUnifiedControlMiddleware, DSH_WAIT_SPILL_THRESHOLD_BYTES } from '../plugin/lib/unified-control.js'

function createMemoryStorage({ updateDelayMs = 0 } = {}) {
  const map = new Map()
  return {
    map,
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) {
      if (updateDelayMs > 0 && k.startsWith('subagent-') && v?.status && v.status !== 'active') {
        await new Promise(resolve => setTimeout(resolve, updateDelayMs))
      }
      map.set(k, v)
    },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

function makeHarness({ storage = createMemoryStorage(), subagents = null, now = () => 1_000_000, config = DEFAULT_CONFIG, agyClientFactory } = {}) {
  const services = new Map()
  const ctx = {
    get(key) { return services.get(key) },
    provide(key, val) { services.set(key, val) },
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  services.set('storage', storage)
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

const makeAgent = (id, cwd = process.cwd()) => ({ id, session: { id, header: { cwd }, events: [] } })

test('DSH settling barrier prevents false shard_failed during delayed store persistence and auto-completes on same wait_agent', async () => {
  let resolveChild
  const childResultPromise = new Promise(resolve => { resolveChild = resolve })
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: childResultPromise,
      dispose: async () => {},
    }),
  }
  const storage = createMemoryStorage({ updateDelayMs: 60 })
  const { delegation } = makeHarness({ storage, subagents })
  const agent = makeAgent('sess-settle-race')

  await delegation.handleTodo(agent, {
    op: 'init',
    items: [{ title: '侦察模块 A' }, { title: '汇总交付' }],
  })
  const dispatched = await delegation.dispatchRole(agent, 'scout', { prompt: 'inspect A', todoId: 't1' })
  assert.equal(dispatched.isError, false)

  const execMw = createUnifiedControlMiddleware({ delegation })
  const contentMw = createUnifiedControlContentMiddleware({ delegation })

  // Resolve the child at the same instant native wait_agent resolves: store write
  // takes 60ms, during which handlesMap already dropped childId.
  resolveChild({ stopReason: 'completed', output: [{ type: 'text', text: 'scout summary' }] })
  await Promise.resolve()

  // Snapshot mid-flight while persistence is still running must project `running`, never `shard_failed`.
  const midSnap = await delegation.getTodoSnapshot('sess-settle-race')
  assert.equal(midSnap.items[0].displayState, 'running')

  // Pure-DSH wait_agent post-execute awaits the settling barrier, auto-completes t1,
  // and emits reminder without any false `分片失败`.
  const exec = { name: 'wait_agent', agent, arguments: {} }
  const nativeResult = { isError: false, value: { timedOut: false }, content: [{ type: 'text', text: 'scout summary' }] }
  const waitRes = await execMw(exec, async () => nativeResult)
  const postRes = await contentMw(exec, waitRes, async () => ({ kind: 'accept', content: waitRes.content }))
  const reminderText = postRes.content.map(b => b.text).join('\n')
  assert.equal(reminderText.includes('分片失败'), false, `unexpected false shard_failed in: ${reminderText}`)
  assert.match(reminderText, /尚有 1\/2 项未关闭/u)

  const afterSnap = await delegation.getTodoSnapshot('sess-settle-race')
  assert.equal(afterSnap.items[0].status, 'done')
})

test('easydev_todo init/add maps local clientId aliases to monotonic tN, keeps replace isolated, and compacts update output', async () => {
  const { delegation } = makeHarness()
  const agent = makeAgent('sess-todo-alias')

  const initRes = await delegation.handleTodo(agent, {
    op: 'init',
    items: [
      { id: 'r1', title: '侦察 1' },
      { id: 'r2', title: '侦察 2' },
      { id: 'd1', title: '设计方案', dependsOn: ['r1', 'r2'] },
      { id: 'rev1', title: '设计审查', dependsOn: ['d1'] },
    ],
  })
  assert.equal(initRes.isError, false)
  assert.deepEqual(initRes.value.idMap, { r1: 't1', r2: 't2', d1: 't3', rev1: 't4' })
  assert.deepEqual(initRes.value.items[2].dependsOn, ['t1', 't2'])
  assert.deepEqual(initRes.value.items[3].dependsOn, ['t3'])

  // Error with alias names both canonical id and caller's alias.
  const badRef = await delegation.handleTodo(agent, {
    op: 'add',
    items: [{ id: 'deliver', title: '交付', dependsOn: ['missing-id'] }],
  })
  assert.equal(badRef.isError, true)
  assert.match(badRef.error.message, /t5 \(提交 id: deliver\).*missing-id/u)

  // replace:true with the same local alias `d1` must allocate a new monotonic tN (never collide with old t3).
  const replaced = await delegation.handleTodo(agent, {
    op: 'init',
    replace: true,
    items: Array.from({ length: 20 }, (_, i) => ({
      id: i === 0 ? 'd1' : `item-${i}`,
      title: `任务项 ${i + 1}`,
      note: '长备注内容 '.repeat(30),
    })),
  })
  assert.equal(replaced.isError, false)
  assert.equal(replaced.value.idMap.d1, 't5')

  // Compact update response: only the changed item is rendered to model text (vastly smaller than full 20 items).
  const updRes = await delegation.handleTodo(agent, {
    op: 'update',
    id: 't5',
    status: 'done',
    note: '完成',
  })
  assert.equal(updRes.isError, false)
  const modelJson = JSON.parse(updRes.content[0].text)
  assert.equal(Array.isArray(modelJson.updated), true)
  assert.equal(modelJson.updated.length, 1)
  assert.equal(modelJson.updated[0].id, 't5')
  assert.equal(modelJson.items, undefined)
  assert.ok(Buffer.byteLength(updRes.content[0].text, 'utf8') < 1200)

  const rendered = renderTodoToolOutput({ op: 'update', id: 't5', status: 'done' }, updRes.value)
  assert.ok(Buffer.byteLength(rendered[0].text, 'utf8') < 1200)
})

test('DSH wait_agent post-execute automatically redacts and spills >4KiB text blocks to disk', async t => {
  const overflowDir = mkdtempSync(join(tmpdir(), 'easydev-dsh-spill-test-'))
  t.after(() => rmSync(overflowDir, { recursive: true, force: true }))
  const contentMw = createUnifiedControlContentMiddleware({ dshOverflowDir: overflowDir })
  const agent = makeAgent('sess-dsh-spill')
  const fakeSecret = `ghp_${'A'.repeat(36)}`
  const bigReport = `HEAD-START\n${'scout line detail 0123456789\n'.repeat(300)}SECRET=${fakeSecret}\nTAIL-VERDICT: OK`
  assert.ok(Buffer.byteLength(bigReport, 'utf8') > DSH_WAIT_SPILL_THRESHOLD_BYTES)

  const exec = { name: 'wait_agent', agent, arguments: {} }
  const result = { isError: false, value: { timedOut: false }, content: [{ type: 'text', text: bigReport }] }
  const out = await contentMw(exec, result, async () => ({ kind: 'accept', content: result.content }))
  assert.equal(out.kind, 'accept')
  const delivered = out.content[0].text
  assert.ok(Buffer.byteLength(delivered, 'utf8') < 3500, `expected compacted summary < 3500 B, got ${Buffer.byteLength(delivered, 'utf8')}`)
  assert.match(delivered, /HEAD-START/u)
  assert.match(delivered, /TAIL-VERDICT: OK/u)
  assert.match(delivered, /\[easydev_spill\]/u)
  assert.equal(delivered.includes(fakeSecret), false)

  const pathMatch = /已脱敏落盘至 (\S+)；/u.exec(delivered)
  assert.ok(pathMatch, `expected overflow path in: ${delivered}`)
  assert.ok(existsSync(pathMatch[1]))
  const spilled = readFileSync(pathMatch[1], 'utf8')
  assert.equal(spilled.includes(fakeSecret), false, 'spilled file must also be redacted')
  assert.match(spilled, /TAIL-VERDICT: OK/u)
})

test('agy stall watchdog trips on idle stall & post-deny stall, waitAny coalesces sibling completions, and unverified dev blocks auto-done', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-agy-opt-'))
  const overflowDir = mkdtempSync(join(tmpdir(), 'easydev-agy-ovf-'))
  t.after(() => {
    rmSync(ws, { recursive: true, force: true })
    rmSync(overflowDir, { recursive: true, force: true })
  })

  function makeFakeClient() {
    let resolvePrompt
    const promptPromise = new Promise(r => { resolvePrompt = r })
    const state = {
      sessionId: `acp-${Math.random().toString(36).slice(2)}`,
      text: '',
      toolCallCount: 0,
      deniedPermissionCount: 0,
      deniedEvents: [],
      currentModeId: 'default',
      warnings: [],
      lastActivityAt: Date.now(),
      toolCalls: [],
      toolKindCounts: {},
    }
    return {
      state,
      canceled: false,
      finish(text = 'ok', stopReason = 'end_turn') {
        state.text = text
        resolvePrompt({ stopReason, text })
      },
      async start() { return { sessionId: state.sessionId } },
      async setMode(m) { state.currentModeId = m; return {} },
      async setModel(s) { return { model: s, thoughtLevel: 'high', requested: s, matched: true } },
      async prompt() { return promptPromise },
      cancel() { this.canceled = true; resolvePrompt({ stopReason: 'cancelled', text: state.text }) },
      forceKill() {},
      dispose() {},
    }
  }

  let clock = 1_000_000
  const clients = []
  const agyRecords = new Map()
  const agyStore = {
    async reserveAgyRun(record) { agyRecords.set(record.runId, { ...record }) },
    async updateAgyRun(runId, patch) { agyRecords.set(runId, { ...(agyRecords.get(runId) ?? {}), ...patch }) },
    async getAgyRun(runId) { return agyRecords.get(runId) },
    async listAgyRunsByParent(pid) { return [...agyRecords.values()].filter(r => r.parentSessionId === pid) },
  }
  const provider = createAgyProvider({
    getStore: () => agyStore,
    now: () => clock,
    overflowDir,
    resolveWorkspaceCwd,
    makeToolError,
    makeJsonToolResult,
    roleModelOf,
    sanitizeText: text => text.replace(/ghp_[A-Za-z0-9]{10,}/g, '[REDACTED:GitHubToken]'),
    permissionPolicyFor: () => () => ({ action: 'allow', reason: 'test' }),
    stallTimeoutMs: 120,
    postDenyStallMs: 40,
    stallPollMs: 15,
    waitCoalesceMs: 250,
    cancelGraceMs: 20,
    clientFactory: () => {
      const c = makeFakeClient()
      clients.push(c)
      return c
    },
  })
  const agent = makeAgent('parent-watch', ws)

  // 1. Post-deny stall fuse under realistic ACP event sequence (each denied call
  //    bumps toolCallCount, deniedPermissionCount, and lastActivityAt together):
  //    must trip in one postDenyStallMs window (not doubled and not masked by toolCallCount).
  const rDeny = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'rm file' })
  assert.equal(rDeny.isError, false)
  clock += 10
  clients[0].state.toolCallCount = 1
  clients[0].state.deniedPermissionCount = 1
  clients[0].state.lastActivityAt = clock
  clients[0].state.toolCalls = [{ toolCallId: 'tc-d1', name: 'run_command', status: 'pending' }]
  clients[0].state.deniedEvents = [{ kind: 'execute', target: 'rm src/a.js', reason: 'denied' }]
  await new Promise(r => setTimeout(r, 25))
  clock += 10
  clients[0].state.toolCallCount = 2
  clients[0].state.deniedPermissionCount = 2
  clients[0].state.lastActivityAt = clock
  clients[0].state.toolCalls.push({ toolCallId: 'tc-d2', name: 'run_command', status: 'pending' })
  clients[0].state.deniedEvents.push({ kind: 'execute', target: 'rm src/b.js', reason: 'denied' })
  await new Promise(r => setTimeout(r, 25))
  clock += 45
  await new Promise(r => setTimeout(r, 25))
  const wDeny = await provider.handleAgyWait({ parentSessionId: 'parent-watch', args: { runId: rDeny.value.runId } })
  assert.equal(wDeny.value.status, 'timed_out')
  assert.equal(wDeny.value.errorCode, 'AGY_STALLED_AFTER_DENY')
  assert.equal(clients[0].canceled, true)

  // 1b. Non-consecutive denials separated by real non-deny work must NOT trip post-deny fuse.
  const rNonConsec = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'mixed' })
  clock += 10
  clients[1].state.toolCallCount = 1
  clients[1].state.deniedPermissionCount = 1
  clients[1].state.lastActivityAt = clock
  await new Promise(r => setTimeout(r, 25))
  // Allowed tool + text progress clears consecutiveDenies back to 0.
  clock += 10
  clients[1].state.toolCallCount = 2
  clients[1].state.text = 'continuing safely'
  clients[1].state.lastActivityAt = clock
  await new Promise(r => setTimeout(r, 25))
  // Second unrelated denial starts a fresh streak of 1 (not 2).
  clock += 10
  clients[1].state.toolCallCount = 3
  clients[1].state.deniedPermissionCount = 2
  clients[1].state.lastActivityAt = clock
  await new Promise(r => setTimeout(r, 25))
  clock += 50
  await new Promise(r => setTimeout(r, 25))
  clients[1].finish('completed cleanly after non-consecutive denials')
  const wNonConsec = await provider.handleAgyWait({ parentSessionId: 'parent-watch', args: { runId: rNonConsec.value.runId } })
  assert.equal(wNonConsec.value.status, 'completed')

  // 2. General idle stall: >120ms no progress with no in-flight tool -> AGY_STALLED
  const rIdle = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'hang' })
  clock += 150
  await new Promise(r => setTimeout(r, 35))
  const wIdle = await provider.handleAgyWait({ parentSessionId: 'parent-watch', args: { runId: rIdle.value.runId } })
  assert.equal(wIdle.value.status, 'timed_out')
  assert.equal(wIdle.value.errorCode, 'AGY_STALLED')

  // 2b. Legitimate long-running in-flight tool call (status='in_progress') must NOT trip AGY_STALLED,
  //     and roleCfg.stallTimeoutMs=0 disables the general stall watchdog.
  const rLongTool = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'npm test' })
  clients[3].state.toolCallCount = 1
  clients[3].state.toolCalls = [{ toolCallId: 'tc-run', name: 'run_command', kind: 'execute', status: 'in_progress' }]
  clock += 200
  await new Promise(r => setTimeout(r, 35))
  clients[3].state.toolCalls[0].status = 'completed'
  clients[3].state.toolKindCounts = { execute: 1 }
  clients[3].finish('all tests passed')
  const wLongTool = await provider.handleAgyWait({ parentSessionId: 'parent-watch', args: { runId: rLongTool.value.runId } })
  assert.equal(wLongTool.value.status, 'completed')

  // 2c. Config-level stallTimeoutSec passes normalizeEasyDevConfig + resolveRouting and disables stall fuse.
  const normCfg = normalizeEasyDevConfig({
    roles: {
      design: { provider: 'agy', model: 'gemini-test-high', reasoningEffort: 'inherit', totalTimeoutSec: 300, stallTimeoutSec: 0 },
      dev: { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 300, stallTimeoutSec: 180 },
    },
    models: {
      routed: {
        entries: [{ provider: 'agy', model: 'gemini-routed-high', totalTimeoutSec: 600, stallTimeoutSec: 240 }],
      },
    },
  })
  assert.equal(normCfg.roles.design.stallTimeoutSec, 0)
  assert.equal(normCfg.roles.dev.stallTimeoutSec, 180)
  assert.equal(Object.hasOwn(normCfg.roles.scout, 'stallTimeoutSec'), false)
  const routed = resolveRouting({
    roleConfig: { provider: 'auto', model: 'routed', reasoningEffort: 'high' },
    models: normCfg.models,
    nowMs: clock,
    role: 'design',
  })
  assert.equal(routed.ok, true)
  assert.equal(routed.binding.stallTimeoutSec, 240)
  // Invalid values and non-agy providers must be rejected by normalizeEasyDevConfig.
  for (const badStall of [-1, 15, 29, 7201, 45.5, '0', null]) {
    assert.throws(
      () => normalizeEasyDevConfig({ roles: { design: { provider: 'agy', model: '', reasoningEffort: 'inherit', stallTimeoutSec: badStall } } }),
      /stallTimeoutSec/u,
      `expected rejection for stallTimeoutSec=${String(badStall)}`,
    )
  }
  assert.throws(
    () => normalizeEasyDevConfig({ roles: { design: { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit', stallTimeoutSec: 60 } } }),
    /must not specify stallTimeoutSec/u,
  )
  assert.throws(
    () => normalizeEasyDevConfig({
      roles: { design: { provider: 'auto', model: 'routed', reasoningEffort: 'high', stallTimeoutSec: 60 } },
      models: normCfg.models,
    }),
    /must not specify stallTimeoutSec/u,
  )
  const rNoStall = await provider.dispatchAgy({ agent, role: 'design', mode: 'design', roleCfg: normCfg.roles.design, args: {}, promptText: 'deep think' })
  clock += 200
  await new Promise(r => setTimeout(r, 35))
  clients[4].finish('{"title":"ok"}')
  const wNoStall = await provider.handleAgyWait({ parentSessionId: 'parent-watch', args: { runId: rNoStall.value.runId } })
  assert.equal(wNoStall.value.status, 'completed')

  // 3. waitAny coalesces two sibling runs completing 50ms apart into 1 batch
  const rA = await provider.dispatchAgy({ agent, role: 'scout', mode: 'scout', roleCfg: {}, args: {}, promptText: 'A' })
  const rB = await provider.dispatchAgy({ agent, role: 'scout', mode: 'scout', roleCfg: {}, args: {}, promptText: 'B' })
  setTimeout(() => clients[5].finish('done A'), 10)
  setTimeout(() => clients[6].finish('done B'), 60)
  const batch = await provider.waitAny({ parentSessionId: 'parent-watch', timeoutMs: 2000 })
  assert.equal(batch.timedOut, false)
  assert.deepEqual(batch.results.map(r => r.runId).sort(), [rA.value.runId, rB.value.runId].sort())

  // 4. Plain-text dev run > 6 KiB spills to .txt under plainTextMaxBytes and redacts secrets before disk write
  const rBig = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'big' })
  clients[7].state.toolKindCounts = { edit: 1, execute: 1 }
  const leakedToken = `ghp_${'Z'.repeat(36)}`
  clients[7].finish(`TOKEN=${leakedToken}\n${'X'.repeat(AGY_RUN_DEFAULTS.plainTextMaxBytes + 2000)}`)
  const wBig = await provider.handleAgyWait({ parentSessionId: 'parent-watch', args: { runId: rBig.value.runId } })
  assert.equal(wBig.value.truncated, true)
  assert.ok(wBig.value.overflowPath.endsWith('.txt'))
  const agySpilled = readFileSync(wBig.value.overflowPath, 'utf8')
  assert.equal(agySpilled.includes(leakedToken), false, 'agy overflow spill must redact secrets before writing to disk')
  assert.match(agySpilled, /\[REDACTED:GitHubToken\]/u)

  // 5. Dev shard editing without running commands sets verificationMissing and blocks autoCompleteSettled,
  //    AND a shard with execute>=1 ending with an incomplete running-tests claim also sets verificationMissing,
  //    while a completed summary does not false-positive.
  const devClients = []
  const harness = makeHarness({
    config: {
      ...DEFAULT_CONFIG,
      roles: { ...DEFAULT_CONFIG.roles, dev: { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 300 } },
    },
    agyClientFactory: () => {
      const c = makeFakeClient()
      devClients.push(c)
      return c
    },
  })
  const lead = makeAgent('sess-unverified-dev', ws)
  await harness.delegation.handleTodo(lead, {
    op: 'init',
    items: [
      { title: '写代码未跑命令' },
      { title: '跑过命令但收尾称测试运行中' },
      { title: '正常跑完测试' },
    ],
  })
  const d1 = await harness.delegation.dispatchRole(lead, 'dev', { prompt: 'edit 1', todoId: 't1' })
  assert.equal(d1.isError, false)
  devClients[0].state.toolKindCounts = { edit: 2 }
  devClients[0].finish('改动已完成')

  const d2 = await harness.delegation.dispatchRole(lead, 'dev', { prompt: 'edit 2', todoId: 't2' })
  assert.equal(d2.isError, false)
  // execute=1 ensures wroteFiles && !ranCommand is FALSE, isolating the incompleteClaim regex path.
  devClients[1].state.toolKindCounts = { edit: 1, execute: 1 }
  devClients[1].finish('改动已完成，正在运行 17 个目标测试文件')

  const d3 = await harness.delegation.dispatchRole(lead, 'dev', { prompt: 'edit 3', todoId: 't3' })
  assert.equal(d3.isError, false)
  devClients[2].state.toolKindCounts = { edit: 1, execute: 1 }
  devClients[2].finish('修复了正在运行时的超时问题，全部 17 个目标测试文件已通过')

  await new Promise(r => setTimeout(r, 30))
  const extraDoneIds = await harness.delegation.autoCompleteSettledTodos('sess-unverified-dev')
  assert.deepEqual(extraDoneIds, [], 't1/t2 must stay blocked and t3 already auto-completed on settle')
  const snap = await harness.delegation.getTodoSnapshot('sess-unverified-dev')
  assert.equal(snap.items[0].status, 'in_progress')
  assert.equal(snap.items[0].runs[0].verificationMissing, true)
  assert.equal(snap.items[1].status, 'in_progress')
  assert.equal(snap.items[1].runs[0].verificationMissing, true)
  assert.equal(snap.items[2].status, 'done')
  assert.equal(snap.items[2].runs[0].verificationMissing, undefined)
})

test('easydev_measure computes exact metrics, blocks sensitive/escaping paths, and stays subagent-only', t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-measure-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  mkdirSync(join(ws, 'src'), { recursive: true })
  writeFileSync(join(ws, 'src', 'a.js'), 'export function alpha() {}\nexport const BETA = 1\n// alpha ref\n', 'utf8')
  writeFileSync(join(ws, '.env'), 'API_KEY=secret\n', 'utf8')

  // Allowlist boundaries
  assert.equal(OWN_TOOLS.includes('easydev_measure'), false)
  for (const role of ['scout', 'design', 'review', 'designReview', 'standaloneReview']) {
    assert.ok(ROLE_TOOL_ALLOWLISTS[role].includes('easydev_measure'), `${role} must include easydev_measure`)
  }
  assert.equal(ROLE_TOOL_ALLOWLISTS.dev.includes('easydev_measure'), false)

  const lines = executeMeasure(ws, { op: 'line_count', paths: ['src/a.js', 'src/missing.js'] })
  assert.equal(lines.ok, true)
  assert.equal(lines.totalLines, 3)
  assert.deepEqual(lines.missingPaths, ['src/missing.js'])

  const matches = executeMeasure(ws, { op: 'match_count', pattern: 'alpha', paths: ['src/a.js'] })
  assert.equal(matches.ok, true)
  assert.equal(matches.totalMatches, 2)

  const syms = executeMeasure(ws, {
    op: 'verify_symbols',
    checks: [
      { path: 'src/a.js', symbol: 'alpha' },
      { path: 'src/a.js', symbol: 'missingSymbol' },
    ],
  })
  assert.equal(syms.ok, true)
  assert.equal(syms.missingCount, 1)
  assert.deepEqual(syms.results[0].hitLines, [1, 3])
  assert.equal(syms.results[1].symbolFound, false)

  assert.equal(executeMeasure(ws, { op: 'line_count', paths: ['.env'] }).code, 'SENSITIVE_PATH')
  assert.equal(executeMeasure(ws, { op: 'line_count', paths: ['../outside.js'] }).code, 'PATH_OUTSIDE_WORKSPACE')

  // Unreadable file must not crash the entire batch (skip non-root guard on root/Windows).
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const lockedPath = join(ws, 'src', 'locked.js')
    writeFileSync(lockedPath, 'export const locked = 1\n', 'utf8')
    chmodSync(lockedPath, 0o000)
    t.after(() => { try { chmodSync(lockedPath, 0o644) } catch {} })
    const batchLines = executeMeasure(ws, { op: 'line_count', paths: ['src/locked.js', 'src/a.js'] })
    assert.equal(batchLines.ok, true)
    assert.equal(batchLines.totalLines, 3)
    assert.equal(batchLines.files[0].unreadable, true)

    const batchMatches = executeMeasure(ws, { op: 'match_count', pattern: 'alpha', paths: ['src/locked.js', 'src/a.js'] })
    assert.equal(batchMatches.ok, true)
    assert.equal(batchMatches.totalMatches, 2)
    assert.equal(batchMatches.perFile[0].unreadable, true)

    const batchSyms = executeMeasure(ws, {
      op: 'verify_symbols',
      checks: [
        { path: 'src/locked.js', symbol: 'locked' },
        { path: 'src/a.js', symbol: 'alpha' },
      ],
    })
    assert.equal(batchSyms.ok, true)
    assert.equal(batchSyms.missingCount, 1)
    assert.equal(batchSyms.results[0].unreadable, true)
    assert.equal(batchSyms.results[1].symbolFound, true)
  }
})

test('design manifest precheck blocks missing paths & delete/verify_only symbols before review, and archiveExisting rotates design.md', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-precheck-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(join(ws, 'scratch', 't1'), { recursive: true })
  writeFileSync(join(ws, 'src', 'real.js'), 'export function realSymbol() {}\n', 'utf8')

  const badSpec = [
    '版本: v1｜冻结时间: 2027-01-02T00:00:00Z',
    '# Bad Spec',
    '## 冻结施工规格',
    '### 变更锚点清单（change_manifest）',
    '| 路径 | 动作 | 符号 | 职责 |',
    '| --- | --- | --- | --- |',
    '| `src/ghost.js` | modify | `ghostFn` | 不存在文件 |',
    '| `src/real.js` | verify_only | `missingSym` | 不存在符号 |',
    '| `src/real.js` | modify | `realSymbol`, `brandNewFn`（新增） | 新增函数不误报 |',
  ].join('\n')
  const specPath = join(ws, 'scratch', 't1', 'design.md')
  writeFileSync(specPath, badSpec, 'utf8')

  const check = verifyDesignManifestAnchors(ws, { markdown: badSpec })
  assert.equal(check.ok, false)
  assert.equal(check.blocking.length, 2)
  assert.match(check.blocking[0], /DESIGN_MANIFEST_PATH_MISSING.*src\/ghost\.js/u)
  assert.match(check.blocking[1], /DESIGN_MANIFEST_SYMBOL_MISSING.*missingSym/u)
  assert.equal(check.warnings.length, 0, 'newly annotated modify symbol must not warn')

  // delegate_review(stage:"design") rejects before dispatching any subagent!
  let started = false
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async () => { started = true; return { childId: 'c1', result: new Promise(() => {}) } },
  }
  const { delegation } = makeHarness({ subagents })
  const agent = makeAgent('sess-precheck', ws)
  const revRes = await delegation.dispatchRole(agent, 'review', {
    stage: 'design',
    specRef: 'scratch/t1/design.md',
    prompt: 'review design',
  })
  assert.equal(revRes.isError, true)
  assert.equal(revRes.error.info.code, 'DESIGN_PRECHECK_FAILED')
  assert.equal(started, false)

  // archiveExisting rotates existing v1 design.md -> design.v1.md and writes v2 cleanly.
  const wsReal = realpathSync(ws)
  const v2Content = '版本: v2｜冻结时间: 2027-01-02T01:00:00Z\n# Good Spec\n'
  const wRes = writeDesignFileAtomically({
    workspaceReal: wsReal,
    targetReal: join(wsReal, 'scratch', 't1', 'design.md'),
    outputPath: 'scratch/t1/design.md',
    content: v2Content,
    allowOverwrite: false,
    archiveExisting: true,
  })
  assert.equal(wRes.ok, true)
  assert.equal(wRes.archivedTo, 'scratch/t1/design.v1.md')
  assert.equal(readFileSync(join(ws, 'scratch', 't1', 'design.v1.md'), 'utf8'), badSpec)
  assert.equal(readFileSync(specPath, 'utf8'), v2Content)

  // Rollback path: if overwrite rename fails after archiving v2 -> design.v2.md,
  // writeDesignFileAtomically restores design.md automatically; if rollback also
  // fails, the error reason surfaces the archivedTo path so nothing is silently lost.
  const v3Content = '版本: v3｜冻结时间: 2027-01-02T02:00:00Z\n# V3 Spec\n'
  let renameCalls = 0
  const rbRes = writeDesignFileAtomically({
    workspaceReal: wsReal,
    targetReal: join(wsReal, 'scratch', 't1', 'design.md'),
    outputPath: 'scratch/t1/design.md',
    content: v3Content,
    allowOverwrite: false,
    archiveExisting: true,
    renameFile(from, to) {
      renameCalls += 1
      if (renameCalls === 2) throw new Error('simulated EXDEV on overwrite')
      return renameSync(from, to)
    },
  })
  assert.equal(rbRes.ok, false)
  assert.equal(rbRes.code, 'WRITE_FAILED')
  assert.equal(renameCalls, 3, 'archive -> failed overwrite -> rollback rename')
  assert.equal(readFileSync(specPath, 'utf8'), v2Content, 'original design.md must be restored on rollback')
  assert.equal(existsSync(join(ws, 'scratch', 't1', 'design.v2.md')), false)

  let failRbCalls = 0
  const failRbRes = writeDesignFileAtomically({
    workspaceReal: wsReal,
    targetReal: join(wsReal, 'scratch', 't1', 'design.md'),
    outputPath: 'scratch/t1/design.md',
    content: v3Content,
    allowOverwrite: false,
    archiveExisting: true,
    renameFile(from, to) {
      failRbCalls += 1
      if (failRbCalls === 1) return renameSync(from, to)
      throw new Error(`simulated fail step ${failRbCalls}`)
    },
  })
  assert.equal(failRbRes.ok, false)
  assert.equal(failRbRes.code, 'WRITE_FAILED')
  assert.match(failRbRes.reason, /scratch\/t1\/design\.v2\.md/u)
  assert.equal(readFileSync(join(ws, 'scratch', 't1', 'design.v2.md'), 'utf8'), v2Content)

  // Security oracle guard: sensitive files (.env, .git/config) in change_manifest must be
  // silently skipped without stat/read (no PATH_MISSING / SYMBOL_MISSING / CREATE_EXISTS oracle).
  mkdirSync(join(ws, '.git'), { recursive: true })
  writeFileSync(join(ws, '.env'), 'SECRET_KEY=ghp_1234567890abcdef1234567890abcdef1234\n', 'utf8')
  writeFileSync(join(ws, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8')
  const oracleSpec = [
    '版本: v1｜冻结时间: 2027-01-02T00:00:00Z',
    '# Oracle Probe',
    '## 冻结施工规格',
    '### 变更锚点清单（change_manifest）',
    '| 路径 | 动作 | 符号 | 职责 |',
    '| --- | --- | --- | --- |',
    '| `.env` | verify_only | `SECRET_KEY`, `NONEXISTENT_KEY` | probe env |',
    '| `.env.local` | delete | `MISSING_ENV` | probe missing env |',
    '| `.git/config` | verify_only | `repositoryformatversion`, `nonexistent_key` | probe git config |',
    '| `.env` | create | `foo` | probe env exists |',
  ].join('\n')
  const oracleCheck = verifyDesignManifestAnchors(ws, { markdown: oracleSpec })
  assert.equal(oracleCheck.ok, true)
  assert.deepEqual(oracleCheck.blocking, [])
  assert.deepEqual(oracleCheck.warnings, [])
})
