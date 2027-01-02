import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as providerModule from '../plugin/lib/agy/provider.js'
import {
  AGY_OVERFLOW_RETENTION_MS,
  AGY_RUN_DEFAULTS,
  AGY_UI_HISTORY_LIMIT,
  AGY_UI_OUTPUT_SUMMARY_CHARS,
  SETTLED_MAX_HANDLES,
  SETTLED_RETENTION_MS,
  createAgyProvider,
  extractAgyStructuredOutput,
} from '../plugin/lib/agy/provider.js'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { validateAgyStructuredShape } from '../plugin/lib/role-prompt.js'
import { createAgyAcpClient } from '../plugin/lib/agy/acp-client.js'
import { loadRulePack, redactText } from '../plugin/guard/rules.js'

// The provider's wait/deadline/cancel timers are intentionally `unref()`'ed so
// they never keep the DSH host process alive. Under `node --test` on Node 22
// that lets the event loop drain while a test still awaits such a timer,
// cancelling the rest of the file (`cancelledByParent`). Hold one ref'ed
// interval for the lifetime of this file and release it after the last test.
const keepAlive = setInterval(() => {}, 60_000)
test.after(() => clearInterval(keepAlive))

function makeToolError(message, code = 'DELEGATION_ERROR') {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'EasyDevDelegationError', code } },
  }
}

function makeJsonToolResult(payload) {
  return { isError: false, value: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

function createFakeStore({ failReserve = false } = {}) {
  const records = new Map()
  return {
    records,
    async reserveAgyRun(record) {
      if (failReserve) throw new Error('storage full')
      records.set(record.runId, { ...record })
    },
    async updateAgyRun(runId, patch) {
      const existing = records.get(runId)
      if (!existing) throw new Error(`record not found: ${runId}`)
      records.set(runId, { ...existing, ...patch })
    },
    async getAgyRun(runId) {
      return records.get(runId)
    },
    async listAgyRunsByParent(parentSessionId) {
      return [...records.values()].filter(rec => rec.parentSessionId === parentSessionId)
    },
  }
}

function createFakeClient(behavior = {}) {
  const state = {
    sessionId: 'sess-1',
    text: '',
    toolCallCount: 0,
    deniedPermissionCount: 0,
    currentModeId: null,
    warnings: [],
    lastActivityAt: Date.now(),
    toolCalls: [],
  }
  const calls = { start: 0, setMode: [], setModel: [], prompt: [], cancel: 0, forceKill: 0, dispose: 0 }
  let resolvePrompt
  let rejectPrompt
  const promptGate = new Promise((resolve, reject) => { resolvePrompt = resolve; rejectPrompt = reject })
  promptGate.catch(() => {})

  const client = {
    state,
    calls,
    finish(text = '', extra = {}, stopReason = 'end_turn', usage = undefined) {
      state.text = text
      Object.assign(state, extra)
      resolvePrompt(usage === undefined ? { stopReason } : { stopReason, usage })
    },
    failPrompt(error) {
      rejectPrompt(error)
    },
    async start() {
      calls.start++
      if (behavior.startError) throw behavior.startError
      return { sessionId: 'sess-1' }
    },
    async setMode(mode) {
      calls.setMode.push(mode)
      if (behavior.setModeNeverResolves) return new Promise(() => {})
      if (behavior.setModeError) throw behavior.setModeError
      state.currentModeId = behavior.omitModeId ? null : (behavior.modeAfterSet ?? mode)
      return {}
    },
    async setModel(slug) {
      calls.setModel.push(slug)
      if (behavior.setModelError) throw behavior.setModelError
      return behavior.setModelResult ?? { model: slug, thoughtLevel: 'high', requested: slug, matched: true }
    },
    async prompt(text) {
      calls.prompt.push(text)
      if (behavior.autoFinish) return behavior.autoFinish(client)
      return promptGate
    },
    cancel() {
      calls.cancel++
      if (behavior.cancelSettles !== false) client.finish(state.text, {}, 'cancelled')
    },
    forceKill() {
      calls.forceKill++
    },
    dispose() {
      calls.dispose++
    },
  }
  return client
}

function setup(t, { clientBehavior = {}, providerOptions = {}, storeOptions = {} } = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'dsh-agy-prov-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  const store = createFakeStore(storeOptions)
  const clients = []
  const clientFactory = (opts) => {
    const client = createFakeClient(clientBehavior)
    client.factoryOpts = opts
    clients.push(client)
    return client
  }
  const overflowDir = join(ws, 'overflow')
  const provider = createAgyProvider({
    getStore: () => store,
    agyBin: 'agy-test',
    clientFactory,
    permissionPolicyFor: ({ role }) => () => ({ action: 'allow', reason: String(role) }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: (_agent, rawCwd) => rawCwd === 'bad'
      ? { ok: false, reason: 'cwd escapes workspace' }
      : { ok: true, cwd: ws },
    roleModelOf: (roleCfg) => roleCfg?.model || 'default-agy-model',
    reviewRoles: new Set(['review', 'designReview', 'standaloneReview']),
    overflowDir,
    ...providerOptions,
  })
  const agent = { session: { id: 'parent-1', header: { cwd: ws } } }
  return { ws, overflowDir, store, clients, provider, agent }
}

const nextTick = () => new Promise(resolve => setImmediate(resolve))

async function waitForCondition(condition, label, { timeoutMs = 3000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await condition()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

test('1. normal dispatch pins default mode, runs prompt, and agy_wait returns terminal payload', async t => {
  const { store, clients, provider, agent } = setup(t)
  const res = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev',
    roleCfg: { model: 'gemini-test-high', totalTimeoutSec: 60 },
    args: {}, promptText: 'do the work', writeSet: ['src/a.js'],
  })
  assert.equal(res.isError, false)
  assert.match(res.value.runId, /^agy-dev-/)
  assert.equal(res.value.provider, 'agy')
  assert.equal(res.value.timeoutSec, 60)
  assert.equal(res.value.hardDeadlineSec, 60)
  assert.equal(store.records.get(res.value.runId).status, 'running')
  assert.equal(provider.listActiveHandles().length, 1)

  const client = clients[0]
  assert.deepEqual(client.calls.setMode, ['default'])
  assert.deepEqual(client.calls.setModel, ['gemini-test-high'])
  assert.equal(client.factoryOpts.agyBin, 'agy-test')
  assert.equal(typeof client.factoryOpts.permissionPolicy, 'function')

  await nextTick()
  assert.deepEqual(client.calls.prompt, ['do the work'])
  const waitPromise = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId, timeoutSec: 5 } })
  client.finish('```json\n{"verdict":"ok"}\n```', { toolCallCount: 3, deniedPermissionCount: 1 })
  const waited = await waitPromise
  assert.equal(waited.isError, false)
  assert.equal(waited.value.terminal, true)
  assert.equal(waited.value.status, 'completed')
  assert.equal(waited.value.text, '```json\n{"verdict":"ok"}\n```')
  assert.equal(waited.value.structured.ok, true)
  assert.deepEqual(waited.value.structured.value, { verdict: 'ok' })
  assert.equal(waited.value.toolCallCount, 3)
  assert.equal(waited.value.deniedPermissionCount, 1)
  assert.equal(provider.listActiveHandles().length, 0, 'slot released at settlement')
  assert.equal(store.records.get(res.value.runId).status, 'completed')

  // Terminal result remains retrievable after settlement.
  const again = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
  assert.equal(again.value.terminal, true)
})

test('2. startup failures return AGY_START_FAILED with info.runId, clean store and release slots', async t => {
  const authErr = Object.assign(new Error('请先在终端运行 `agy` 或 `agy acp --login` 完成登录。'), { code: 'AGY_NOT_AUTHENTICATED' })
  const { store, clients, provider, agent } = setup(t, { clientBehavior: { startError: authErr } })
  const res = await provider.dispatchAgy({
    agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'hi',
  })
  assert.equal(res.isError, true)
  assert.equal(res.error.info.code, 'AGY_START_FAILED')
  assert.equal(typeof res.error.info.runId, 'string')
  assert.equal(res.error.info.runId, res.runId)
  const record = store.records.get(res.runId)
  assert.equal(record.status, 'failed')
  assert.equal([...store.records.values()].filter(r => r.status === 'running').length, 0)
  assert.equal(provider.listActiveHandles().length, 0)

  // Storage reservation failure never spawns a client.
  const failingStore = setup(t, { storeOptions: { failReserve: true } })
  const storageErr = await failingStore.provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'hi',
  })
  assert.equal(storageErr.error.info.code, 'STORAGE_ERROR')
  assert.equal(failingStore.clients.length, 0)

  // Boundary failures.
  const { provider: p2, clients: c2 } = setup(t)
  assert.equal((await p2.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: { cwd: 'bad' }, promptText: 'x' })).error.info.code, 'INVALID_CWD')
  assert.equal((await p2.dispatchAgy({ agent: {}, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })).error.info.code, 'MISSING_PARENT_SESSION')
  assert.equal(c2.length, 0)
})

test('3. deadline timeout marks timed_out, defers forceKill and dispose by cancelGraceMs, and releases slot (F9 / P2-1)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { provider, clients, agent } = setup(t, { clientBehavior: { cancelSettles: false } })
  const res = await provider.dispatchAgy({
    agent, role: 'design', mode: 'design',
    roleCfg: { totalTimeoutSec: 1 }, args: {}, promptText: 'slow',
  })
  assert.equal(res.value.timeoutSec, 30, 'totalTimeoutSec clamped to minTimeoutSec 30')
  const client = clients[0]
  await nextTick()
  t.mock.timers.tick(30_000)
  const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
  assert.equal(waited.value.status, 'timed_out')
  assert.equal(waited.value.terminal, true)
  assert.equal(client.calls.cancel, 1)
  assert.equal(client.calls.forceKill, 0, 'deadline must not forceKill immediately; give cancel grace time')
  assert.equal(client.calls.dispose, 0, 'deadline must defer dispose until cancelGraceMs elapses')
  assert.equal(provider.listActiveHandles().length, 0)
  t.mock.timers.tick(5_000)
  assert.equal(client.calls.forceKill, 1, 'forceKill fires after cancelGraceMs if still running')
  assert.equal(client.calls.dispose, 1, 'dispose fires with forceKill after cancelGraceMs')
})

test('4. wait dedup within 15s, dedup never masks terminal, and 16 KiB budget holds', async t => {
  const { provider, clients, agent } = setup(t)
  const res = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'work',
  })
  const runId = res.value.runId
  await nextTick()

  const w1 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 1 } })
  assert.equal(w1.value.status, 'running')
  assert.equal(w1.value.terminal, false)
  assert.equal(w1.value.progress.toolCallCount, 0)
  assert.equal(w1.value.deduped, undefined)

  const w2 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 1 } })
  assert.equal(w2.value.deduped, true)
  assert.equal(w2.value.status, 'running')
  assert.equal(w2.value.terminal, false)

  // Dedup window has not elapsed, but run finished: must return terminal, not deduped.
  clients[0].finish('done text')
  await nextTick()
  const w3 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 1 } })
  assert.equal(w3.value.terminal, true)
  assert.equal(w3.value.deduped, undefined)
  assert.equal(w3.value.text, 'done text')

  // Oversized payload compacts to <= 16 KiB while preserving identity fields and valid JSON.
  const big = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'big',
  })
  await nextTick()
  clients[1].finish('中文字符😀\\"\n'.repeat(6000))
  const bw = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: big.value.runId } })
  const bytes = Buffer.byteLength(JSON.stringify(bw.value), 'utf8')
  assert.ok(bytes <= AGY_RUN_DEFAULTS.resultMaxBytes, `expected <= ${AGY_RUN_DEFAULTS.resultMaxBytes} bytes, got ${bytes}`)
  assert.equal(bw.value.truncated, true)
  assert.equal(bw.value.runId, big.value.runId)
  assert.equal(bw.value.status, 'completed')
  assert.equal(bw.value.terminal, true)
  assert.doesNotThrow(() => JSON.parse(bw.content[0].text))
})

test('5. ownership, run-not-found and invalid args error codes', async t => {
  const { provider, agent } = setup(t)
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  const runId = res.value.runId

  assert.equal((await provider.handleAgyWait({ parentSessionId: 'other', args: { runId } })).error.info.code, 'AGY_OWNERSHIP_DENIED')
  assert.equal((await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: 'agy-nope' } })).error.info.code, 'AGY_RUN_NOT_FOUND')
  assert.equal((await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: '' } })).error.info.code, 'INVALID_ARGS')
  assert.equal((await provider.handleAgyCancel({ parentSessionId: 'other', args: { runId } })).error.info.code, 'AGY_OWNERSHIP_DENIED')
  assert.equal((await provider.handleAgyCancel({ parentSessionId: 'parent-1', args: { runId: 'agy-nope' } })).error.info.code, 'AGY_RUN_NOT_FOUND')
})

test('6. cancel settles running runs and is idempotent once terminal; abortAll fails active runs', async t => {
  const { provider, clients, agent } = setup(t)
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  const runId = res.value.runId
  const c1 = await provider.handleAgyCancel({ parentSessionId: 'parent-1', args: { runId } })
  assert.deepEqual(c1.value, { runId, status: 'canceled', terminal: true, canceled: true })
  assert.equal(provider.listActiveHandles().length, 0)

  const c2 = await provider.handleAgyCancel({ parentSessionId: 'parent-1', args: { runId } })
  assert.deepEqual(c2.value, { runId, status: 'canceled', terminal: true, canceled: false, idempotent: true })

  // Non-terminal after grace triggers forceKill and bounded return.
  const { provider: p2, clients: c2List, agent: a2 } = setup(t, { clientBehavior: { cancelSettles: false }, providerOptions: { cancelGraceMs: 10 } })
  const r2 = await p2.dispatchAgy({ agent: a2, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  const c3 = await p2.handleAgyCancel({ parentSessionId: 'parent-1', args: { runId: r2.value.runId } })
  assert.equal(c3.value.status, 'canceled')
  assert.equal(c3.value.canceled, true)
  assert.equal(c2List[0].calls.forceKill, 1)

  // Completed run cancel returns its terminal status idempotently.
  const done = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  clients[1].finish('ok')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: done.value.runId } })
  const cd = await provider.handleAgyCancel({ parentSessionId: 'parent-1', args: { runId: done.value.runId } })
  assert.deepEqual(cd.value, { runId: done.value.runId, status: 'completed', terminal: true, canceled: false, idempotent: true })

  // abortAll terminates every in-flight handle with failed status.
  const a = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'a' })
  const b = await provider.dispatchAgy({ agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'b' })
  provider.abortAll()
  assert.equal(provider.listActiveHandles().length, 0)
  for (const id of [a.value.runId, b.value.runId]) {
    const w = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: id } })
    assert.equal(w.value.status, 'failed')
  }
})

test('7. outOfSpecCount counted only for review role with specRef, structured.ok and out-of-spec findings', async t => {
  const findingsJson = JSON.stringify({
    findings: [
      { id: 1, specScope: 'out-of-spec' },
      { id: 2, specScope: 'in-spec' },
      { id: 3, specScope: 'out-of-spec' },
    ],
  })
  const runOnce = async (opts, behaviorText) => {
    const { provider, clients, agent } = setup(t, { providerOptions: { reviewRoles: new Set(['review']) } })
    const res = await provider.dispatchAgy({
      agent, role: opts.role, mode: opts.mode ?? opts.role,
      roleCfg: {}, args: {}, promptText: 'review', ...opts.specOpts,
    })
    await nextTick()
    clients[0].finish(behaviorText)
    return provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
  }

  const hit = await runOnce({ role: 'review', specOpts: { specRef: 'SPEC.md#1' } }, `\`\`\`json\n${findingsJson}\n\`\`\``)
  assert.equal(hit.value.outOfSpecCount, 2)
  assert.equal(typeof hit.value.outOfSpecNotice, 'string')
  assert.ok(hit.value.outOfSpecNotice.length > 0)

  const explicitFlag = await runOnce({ role: 'review', specOpts: { hasSpecRef: true } }, findingsJson)
  assert.equal(explicitFlag.value.outOfSpecCount, 2)

  const noSpec = await runOnce({ role: 'review', specOpts: {} }, findingsJson)
  assert.equal('outOfSpecCount' in noSpec.value, false)

  const nonReview = await runOnce({ role: 'design', specOpts: { specRef: 'SPEC.md#1' } }, findingsJson)
  assert.equal('outOfSpecCount' in nonReview.value, false)

  const badJson = await runOnce({ role: 'review', specOpts: { specRef: 'SPEC.md#1' } }, 'sorry, no structured output')
  assert.equal(badJson.value.structured.ok, false)
  assert.equal('outOfSpecCount' in badJson.value, false)

  // `out-of-spec` is allowed on every round, not only the first: a round-2
  // follow-up on the same agy session must still count them.
  const cont = setup(t, { providerOptions: { reviewRoles: new Set(['review']) } })
  const r1 = await cont.provider.dispatchAgy({
    agent: cont.agent, role: 'review', mode: 'review',
    roleCfg: {}, args: {}, promptText: 'review round 1', specRef: 'SPEC.md#1',
  })
  await nextTick()
  cont.clients[0].finish(JSON.stringify({ verdict: 'revise', findings: [] }))
  const w1 = await cont.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId } })
  assert.equal(w1.value.status, 'completed')
  assert.equal('outOfSpecCount' in w1.value, false)
  const r2 = await cont.provider.handleAgyContinue({
    agent: cont.agent,
    args: { runId: r1.value.runId, prompt: '二审：仅报本轮新暴露的规格外形态' },
    roleConfigFor: () => ({}),
  })
  assert.equal(r2.isError, false, JSON.stringify(r2.error ?? {}))
  assert.equal(r2.value.round, 2)
  await nextTick()
  cont.clients[1].finish(findingsJson)
  const w2 = await cont.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId } })
  assert.equal(w2.value.round, 2)
  assert.equal(w2.value.outOfSpecCount, 2, 'out-of-spec findings are still counted on a round-2 follow-up')
  assert.equal(typeof w2.value.outOfSpecNotice, 'string')
})

test('8. extractAgyStructuredOutput handles fences, bare objects, braces in strings and garbage', () => {
  assert.deepEqual(extractAgyStructuredOutput('```json\n{"a":1}\n```'), { ok: true, value: { a: 1 } })
  const multi = extractAgyStructuredOutput('```json\n{"v":1}\n```\ntext\n```json\n{"v":2}\n```')
  assert.deepEqual(multi, { ok: true, value: { v: 2 } })
  assert.deepEqual(extractAgyStructuredOutput('前言 {"x":[1,2]} 后记'), { ok: true, value: { x: [1, 2] } })
  const bracesInStr = extractAgyStructuredOutput('结果：{"s":"a } { \\" {","n":{"k":"}"}} 完毕')
  assert.equal(bracesInStr.ok, true)
  assert.deepEqual(bracesInStr.value, { s: 'a } { " {', n: { k: '}' } })

  const garbage = extractAgyStructuredOutput('完全不是 JSON，也没有对象')
  assert.equal(garbage.ok, false)
  assert.equal(typeof garbage.error, 'string')
  const brokenFence = extractAgyStructuredOutput('```json\n{broken\n```')
  assert.equal(brokenFence.ok, false)
})

test('9. nextRequiredStep mapping for design / dev / review modes', async t => {
  for (const [mode, expected] of [
    ['design', 'delegate_review(stage:"design")'],
    ['dev', 'delegate_review(stage:"dev")'],
    ['review', undefined],
  ]) {
    const { provider, clients, agent } = setup(t)
    const role = mode
    const res = await provider.dispatchAgy({ agent, role, mode, roleCfg: {}, args: {}, promptText: mode })
    await nextTick()
    clients[0].finish('plain text')
    const w = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
    assert.equal(w.value.nextRequiredStep, expected, `mode=${mode}`)
  }
})

test('10. setModel matched=false produces warning and exposes effectModel/effectThoughtLevel', async t => {
  const { provider, clients, agent } = setup(t, {
    clientBehavior: {
      setModelResult: { model: 'gemini-base', thoughtLevel: 'medium', requested: 'gemini-base-xhigh', matched: false },
    },
  })
  const res = await provider.dispatchAgy({
    agent, role: 'design', mode: 'design',
    roleCfg: { model: 'gemini-base-xhigh', totalTimeoutSec: 99999 }, args: {}, promptText: 'design',
  })
  assert.deepEqual(clients[0].calls.setMode, ['default'])
  assert.deepEqual(clients[0].calls.setModel, ['gemini-base-xhigh'])
  assert.equal(res.value.effectModel, 'gemini-base')
  assert.equal(res.value.effectThoughtLevel, 'medium')
  assert.equal(res.value.timeoutSec, 7200, 'totalTimeoutSec clamped to maxTimeoutSec 7200')

  await nextTick()
  clients[0].finish('result text')
  const w = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
  assert.equal(w.value.effectModel, 'gemini-base')
  assert.equal(w.value.effectThoughtLevel, 'medium')
  assert.ok(w.value.warnings.some(warning => warning.includes('模型档位未完全匹配')))
})

test('F3: hung setMode RPC during startup times out at deadline with AGY_TIMEOUT, single settlement, and frees slot (P1-5)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const settledEvents = []
  const { provider, clients, store, agent } = setup(t, {
    clientBehavior: { setModeNeverResolves: true },
    providerOptions: { onRunSettled: ev => settledEvents.push(ev) },
  })
  const pendingDispatch = provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { totalTimeoutSec: 60 }, args: {}, promptText: 'hang in setMode',
  })
  await nextTick()
  assert.equal(clients[0].calls.setMode.length, 1)
  assert.equal(provider.listActiveHandles().length, 1, 'handle is active during startup before deadline')
  t.mock.timers.tick(60_000)
  const res = await pendingDispatch
  assert.equal(res.isError, true)
  assert.equal(res.error.info.code, 'AGY_TIMEOUT')
  assert.equal(provider.listActiveHandles().length, 0)
  assert.equal(settledEvents.length, 0, 'startup timeout must not fire onRunSettled twice or alongside catch return')
  assert.equal(store.records.get(res.runId).status, 'timed_out')
  assert.equal(store.records.get(res.runId).errorCode, 'AGY_TIMEOUT')
  assert.equal(clients[0].calls.dispose, 0, 'startup timeout defers dispose until cancelGraceMs')
  t.mock.timers.tick(5_000)
  assert.ok(clients[0].calls.dispose >= 1)
})

test('F7: setMode default pin verification fails non-default and warns on missing currentModeId', async t => {
  const mismatched = setup(t, { clientBehavior: { modeAfterSet: 'auto' } })
  const bad = await mismatched.provider.dispatchAgy({
    agent: mismatched.agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'x',
  })
  assert.equal(bad.isError, true)
  assert.equal(bad.error.info.code, 'AGY_START_FAILED')
  assert.match(bad.error.message, /agy 未接受 default 权限模式/)
  assert.equal(mismatched.provider.listActiveHandles().length, 0)
  assert.equal(mismatched.store.records.get(bad.runId).status, 'failed')

  const omitted = setup(t, { clientBehavior: { omitModeId: true } })
  const ok = await omitted.provider.dispatchAgy({
    agent: omitted.agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x',
  })
  assert.equal(ok.isError, false)
  await nextTick()
  omitted.clients[0].finish('done')
  const w = await omitted.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: ok.value.runId } })
  assert.equal(w.value.status, 'completed')
  assert.ok(w.value.warnings.some(warning => warning.includes('currentModeId')))
})

test('F4: settle disposes client exactly once; disposeAll/abortAll also dispose settled handles', async t => {
  const { provider, clients, agent } = setup(t)
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  clients[0].finish('all done')
  const w = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
  assert.equal(w.value.status, 'completed')
  assert.equal(clients[0].calls.dispose, 1, 'normal settlement disposes client exactly once')

  // Still-running handle for abortAll, and settled handle must also receive dispose.
  const running = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'y' })
  assert.equal(clients[1].calls.dispose, 0)
  assert.equal(typeof provider.disposeAll, 'function')
  provider.disposeAll()
  assert.equal(clients[0].calls.dispose, 2, 'disposeAll disposes already-settled handle again')
  assert.equal(clients[1].calls.dispose, 1)
  assert.equal(provider.listActiveHandles().length, 0)
  const rw = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: running.value.runId } })
  assert.equal(rw.value.status, 'failed')
  assert.equal(provider.abortAll, provider.disposeAll)
})

test('F5: settled handles are bounded by SETTLED_MAX_HANDLES and SETTLED_RETENTION_MS without touching active runs', async t => {
  let clock = 1_000_000
  const { provider, clients, agent } = setup(t, { providerOptions: { now: () => clock } })
  const ids = []
  for (let i = 0; i < SETTLED_MAX_HANDLES + 3; i++) {
    const r = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: `run-${i}` })
    ids.push(r.value.runId)
    clock += 10
    clients[i].finish(`done-${i}`)
    await nextTick()
  }
  // One extra run stays running and must never be evicted.
  const active = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'active' })
  clock += 10
  assert.equal(provider.listActiveHandles().length, 1)
  assert.equal(provider.listActiveHandles()[0].runId, active.value.runId)

  // Oldest 3 settled runs must be evicted; newest SETTLED_MAX_HANDLES remain retrievable.
  for (const oldId of ids.slice(0, 3)) {
    const missing = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: oldId } })
    assert.equal(missing.error.info.code, 'AGY_RUN_NOT_FOUND')
    assert.match(missing.error.message, /句柄已回收或不属于本进程；历史记录可在侧边栏 Agy 智能体面板查看，或重新派发对应角色工具/)
  }
  for (const keptId of ids.slice(3)) {
    const kept = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: keptId } })
    assert.equal(kept.isError, false, `recent settled run ${keptId} must still be retrievable`)
    assert.equal(kept.value.terminal, true)
  }

  // TTL eviction: advance clock beyond retention -> old settled handles reclaimed, active untouched.
  clock += SETTLED_RETENTION_MS + 1000
  const probe = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: ids[ids.length - 1] } })
  assert.equal(probe.error.info.code, 'AGY_RUN_NOT_FOUND')
  assert.equal(provider.listActiveHandles().length, 1)
  assert.equal(provider.listActiveHandles()[0].runId, active.value.runId)
})

test('F5: TTL reclaims settled handles and cleans their waitDedup entries lazily', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let clock = 5_000_000
  const { provider, clients, agent } = setup(t, { providerOptions: { now: () => clock } })
  const r = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  const runId = r.value.runId
  const waiting = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 1 } })
  t.mock.timers.tick(1000)
  const interim = await waiting
  assert.equal(interim.value.terminal, false, 'waitDedup entry now cached for running handle')
  clients[0].finish('done')
  await nextTick()

  clock += SETTLED_RETENTION_MS + 1
  const gone = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId } })
  assert.equal(gone.error.info.code, 'AGY_RUN_NOT_FOUND')
})

test('F8/F10: injected validateAgyStructuredShape wires structured.shape and warnings merge client warnings', async t => {
  assert.equal(providerModule.mapStopReasonToStatus, undefined, 'mapStopReasonToStatus exported only by client module')

  const { provider, clients, agent } = setup(t, { providerOptions: { validateAgyStructuredShape } })
  const runAndFinish = async (role, text, extraState = {}, stopReason = 'end_turn') => {
    const r = await provider.dispatchAgy({ agent, role, mode: role, roleCfg: {}, args: {}, promptText: 'x' })
    await nextTick()
    clients[clients.length - 1].finish(text, extraState, stopReason)
    const w = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r.value.runId } })
    return w.value
  }

  const good = await runAndFinish('design', JSON.stringify({
    title: 't',
    summary: 's',
    recommendation: 'r',
    non_goals: [],
    validation_boundary: 'vb',
    change_manifest: [],
    design: 'd',
    acceptance: ['observable behavior'],
    open_questions: [],
  }))
  assert.equal(good.structured.ok, true)
  assert.deepEqual(good.structured.shape, { ok: true, missing: [] })

  const badShape = await runAndFinish('design', '{"foo":1}')
  assert.equal(badShape.structured.ok, true, 'shape validation does not drop structured.ok/value contract')
  assert.deepEqual(badShape.structured.value, { foo: 1 })
  assert.equal(badShape.structured.shape.ok, false)
  assert.ok(badShape.warnings.some(warning => warning.includes('结构化输出')))

  const unparsed = await runAndFinish('design', 'no json here', { warnings: ['client-warn-a', 'client-warn-a', 'client-warn-b'] })
  assert.equal(unparsed.structured.ok, false)
  assert.deepEqual(unparsed.structured.shape, { ok: false, missing: ['<unparsed>'] })
  assert.deepEqual(unparsed.warnings.filter(w => w.startsWith('client-warn')), ['client-warn-a', 'client-warn-b'], 'client warnings merged and deduped')

  const unknownStop = await runAndFinish('design', 'partial', { warnings: ['Unknown ACP stopReason: strange_end'] }, 'strange_end')
  assert.equal(unknownStop.status, 'failed')
  assert.ok(unknownStop.warnings.includes('agy 结束原因异常：strange_end'))
  assert.equal(unknownStop.warnings.filter(w => w.includes('strange_end')).length, 1, 'stopReason warning must not be duplicated')

  // R7: non-schema roles never emit structured.shape or shape-missing noise on prose output.
  for (const role of ['dev', 'scout', 'research']) {
    const prose = await runAndFinish(role, 'plain prose findings without json')
    assert.equal('shape' in prose.structured, false, `${role} must not carry structured.shape`)
    assert.equal(prose.warnings.some(w => w.includes('结构化输出字段缺失')), false, `${role} must not get shape warning`)
  }

  // Without injection (default null), shape is omitted.
  const plain = setup(t)
  const r = await plain.provider.dispatchAgy({ agent: plain.agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  plain.clients[0].finish('{"summary":"s","recommendation":"r"}')
  const pw = await plain.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r.value.runId } })
  assert.equal('shape' in pw.value.structured, false)
})

test('F11: runId uses role slug instead of review mode for designReview / standaloneReview', async t => {
  const { provider, agent } = setup(t)
  for (const [role, mode, prefix] of [
    ['designReview', 'review', 'agy-design-review-'],
    ['standaloneReview', 'review', 'agy-standalone-review-'],
    ['review', 'review', 'agy-review-'],
    ['design', 'design', 'agy-design-'],
    ['dev', 'dev', 'agy-dev-'],
    ['scout', 'scout', 'agy-scout-'],
    ['research', 'research', 'agy-research-'],
  ]) {
    const res = await provider.dispatchAgy({ agent, role, mode, roleCfg: {}, args: {}, promptText: 'x' })
    assert.equal(res.isError, false)
    assert.ok(res.value.runId.startsWith(prefix), `${role} runId ${res.value.runId} must start with ${prefix}`)
  }
})


function realClientFactoryWithMode(observedMode, { includeModeInReply = true, clients = [] } = {}) {
  return (opts) => {
    const child = new EventEmitter()
    child.pid = undefined // avoid real OS process-group signals; child.kill is a stub
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.signals = []
    child.kill = signal => { child.signals.push(signal); return true }
    let buf = ''
    child.stdin.on('data', chunk => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (!line.trim()) continue
        const msg = JSON.parse(line)
        if (msg.id === undefined) continue
        const reply = result => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
        if (msg.method === 'initialize') reply({ protocolVersion: 1 })
        else if (msg.method === 'session/new') {
          reply({
            sessionId: 's-real',
            modes: { currentModeId: observedMode },
            configOptions: [{ id: 'mode', type: 'select', currentValue: observedMode }],
          })
        } else if (msg.method === 'session/set_config_option') {
          reply(includeModeInReply ? { configOptions: [{ id: 'mode', type: 'select', currentValue: observedMode }] } : {})
        } else if (msg.method === 'session/set_mode') {
          reply(includeModeInReply ? { currentModeId: observedMode } : {})
        } else if (msg.method === 'session/prompt') {
          // A real successful agy turn always emits `agent_message_chunk` before it
          // ends; without it the run would look like the denied-permission empty
          // turn that `agy-provider` now settles as failed.
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 's-real', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
          })}\n`)
          reply({ stopReason: 'end_turn', usage: { totalTokens: 3 } })
        } else reply({})
      }
    })
    const client = createAgyAcpClient({ ...opts, spawn: () => child })
    clients.push(client)
    return client
  }
}

test('R5: real client + provider fail AGY_START_FAILED when server reports mode auto, succeed on default', async t => {
  const autoClients = []
  const bad = setup(t, {
    providerOptions: { clientFactory: realClientFactoryWithMode('auto', { clients: autoClients }) },
  })
  const badRes = await bad.provider.dispatchAgy({
    agent: bad.agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'x',
  })
  assert.equal(badRes.isError, true)
  assert.equal(badRes.error.info.code, 'AGY_START_FAILED')
  assert.match(badRes.error.message, /agy 未接受 default 权限模式/)
  assert.equal(autoClients[0].state.currentModeId, 'auto')
  assert.equal(bad.provider.listActiveHandles().length, 0)

  const defaultClients = []
  const good = setup(t, {
    providerOptions: { clientFactory: realClientFactoryWithMode('default', { clients: defaultClients }) },
  })
  const goodRes = await good.provider.dispatchAgy({
    agent: good.agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'x',
  })
  assert.equal(goodRes.isError, false)
  assert.equal(defaultClients[0].state.currentModeId, 'default')
  const w = await good.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: goodRes.value.runId } })
  assert.equal(w.value.status, 'completed')

  // Reply omits mode info: observed session/new mode stays default and run proceeds.
  const omitted = setup(t, {
    providerOptions: { clientFactory: realClientFactoryWithMode('default', { includeModeInReply: false }) },
  })
  const omRes = await omitted.provider.dispatchAgy({
    agent: omitted.agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x',
  })
  assert.equal(omRes.isError, false)
})

test('S2: a completed run with no text at all is settled as failed, with AGY_TOOL_DENIED / AGY_EMPTY_OUTPUT', async t => {
  const { provider, clients, store, agent } = setup(t, { providerOptions: { validateAgyStructuredShape } })

  // Denied permission -> agy ends the turn with zero `agent_message_chunk`.
  const denied = await provider.dispatchAgy({ agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'design' })
  await nextTick()
  clients[0].finish('', { deniedPermissionCount: 1 })
  const w = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: denied.value.runId } })
  assert.equal(w.value.status, 'failed')
  assert.equal(w.value.errorCode, 'AGY_TOOL_DENIED')
  assert.equal(w.value.terminal, true)
  assert.equal(Object.hasOwn(w.value, 'nextRequiredStep'), false, 'a failed design run has nothing to review')
  assert.ok(w.value.warnings.some(warning => warning.includes('权限请求被拒')))
  assert.match(w.value.warnings.join(' '), /若最近被拒的目标位于工作区之外，请由主代理把该材料放到工作区内（如 `scratch\/<task-id>\/`）后重跑，不要原样重试/u)
  assert.equal(w.value.warnings.some(warning => warning.includes('结构化输出字段缺失')), false, 'empty-output failure must not emit misleading shape-mismatch warning')
  assert.equal(store.records.get(denied.value.runId).status, 'failed')
  assert.equal(store.records.get(denied.value.runId).errorCode, 'AGY_TOOL_DENIED')

  // Whitespace-only text is still empty output, and `dev` keeps its review hint.
  const blank = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'dev' })
  await nextTick()
  clients[1].finish('   ', { deniedPermissionCount: 0 })
  const b = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: blank.value.runId } })
  assert.equal(b.value.status, 'failed')
  assert.equal(b.value.errorCode, 'AGY_EMPTY_OUTPUT')
  assert.equal(b.value.nextRequiredStep, 'delegate_review(stage:"dev")', 'dev hint stays unconditional')

  // Existing contract: real text plus denied permissions is still a completed run
  // and carries no `errorCode`.
  const ok = await provider.dispatchAgy({ agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'design' })
  await nextTick()
  clients[2].finish('```json\n{"verdict":"ok"}\n```', { deniedPermissionCount: 1 })
  const o = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: ok.value.runId } })
  assert.equal(o.value.status, 'completed')
  assert.equal(Object.hasOwn(o.value, 'errorCode'), false)
  assert.equal(o.value.nextRequiredStep, 'delegate_review(stage:"design")')
})

test('S3: wait dedup is measured from the wait START, and a concurrent wait for the same run is refused in flight', async t => {
  let clock = Date.now()
  const { provider, clients, agent } = setup(t, { providerOptions: { now: () => clock } })
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'work' })
  const runId = res.value.runId
  await nextTick()

  // (a) A wait that ran out and returned `running`, then 20s of wall clock: the
  // dedup window is anchored at the wait's START, so the follow-up really waits.
  const w1 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 1 } })
  assert.equal(w1.value.status, 'running')
  assert.equal(w1.value.deduped, undefined)
  clock += 20000
  const w2 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 1 } })
  assert.equal(w2.value.deduped, undefined, 'a wait that started >15s ago must not dedup its follow-up')
  assert.equal(typeof w2.value.progress, 'object')
  assert.equal(w2.value.status, 'running')

  // (b) Same clock instant, same timeoutSec: now inside the window -> deduped.
  const w3 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 1 } })
  assert.equal(w3.value.deduped, true)
  assert.equal(w3.value.status, 'running')
  assert.equal(w3.value.terminal, false)
  assert.match(w3.value.hint, /15 秒/u, 'the 15s-window dedup keeps its own hint')

  // (c) Concurrent waits for the same runId: the second one is refused immediately
  // instead of queueing up behind the first.
  const first = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 5 } })
  const second = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 5 } })
  const raced = await Promise.race([second, new Promise(resolve => setTimeout(() => resolve('STILL_BLOCKING'), 100))])
  assert.notEqual(raced, 'STILL_BLOCKING', 'concurrent duplicate wait must not block')
  assert.equal(raced.value.deduped, true)
  assert.equal(raced.value.status, 'running')
  assert.equal(raced.value.terminal, false)
  assert.match(raced.value.hint, /在途等待/u, 'the in-flight refusal carries its own hint')

  clients[0].finish('done text')
  await nextTick()
  const settled = await first
  assert.equal(settled.value.terminal, true)
  assert.equal(settled.value.status, 'completed')
  assert.equal(settled.value.text, 'done text')

  // (d) Distinguishing case for the dedup anchor: the wall clock advances while
  // the wait is blocking, so a record stamped at RETURN time would be "0s ago"
  // and wrongly dedup the follow-up wait, while a record anchored at the wait's
  // START is 300s old and must let the follow-up really wait again.
  const longRun = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'long' })
  const longRunId = longRun.value.runId
  await nextTick()
  const blocking = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: longRunId, timeoutSec: 1 } })
  clock += 300000
  const expired = await blocking
  assert.equal(expired.value.status, 'running')
  assert.equal(expired.value.deduped, undefined)
  const followUp = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: longRunId, timeoutSec: 1 } })
  assert.equal(followUp.value.deduped, undefined, 'a wait that STARTED 300s ago must not dedup the follow-up')
  assert.equal(typeof followUp.value.progress, 'object')
  assert.equal(followUp.value.status, 'running')
  clients[1].finish('done')
  await nextTick()
})

test('P2: a failed/canceled design run does not advertise nextRequiredStep', async t => {
  const { provider, clients, agent } = setup(t)
  const res = await provider.dispatchAgy({ agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'design' })
  await nextTick()
  clients[0].failPrompt(new Error('boom'))
  const w = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
  assert.equal(w.value.status, 'failed')
  assert.equal(w.value.nextRequiredStep, undefined)

  // dev keeps the hint even on failure: partial edits may still be on disk.
  const devRun = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'dev' })
  await nextTick()
  clients[1].failPrompt(new Error('boom'))
  const dw = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: devRun.value.runId } })
  assert.equal(dw.value.status, 'failed')
  assert.equal(dw.value.nextRequiredStep, 'delegate_review(stage:"dev")')
})

test('S4: listActiveHandles carries lastToolLabel, effectModel, effectThoughtLevel and deniedPermissionCount', async t => {
  const { provider, clients, agent } = setup(t)
  const res = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { model: 'gemini-test-high' }, args: {}, promptText: 'work',
  })
  const [fresh] = provider.listActiveHandles()
  assert.equal(fresh.runId, res.value.runId)
  assert.equal(fresh.effectModel, 'gemini-test-high')
  assert.equal(fresh.effectThoughtLevel, 'high')
  assert.equal(fresh.lastToolLabel, null, 'no tool call has been reported yet')
  assert.equal(fresh.deniedPermissionCount, 0)
  assert.equal(fresh.toolCallCount, 0)

  clients[0].state.toolCallCount = 3
  clients[0].state.deniedPermissionCount = 2
  clients[0].state.lastToolLabel = 'Read file'
  const [live] = provider.listActiveHandles()
  assert.equal(live.lastToolLabel, 'Read file')
  assert.equal(live.toolCallCount, 3)
  assert.equal(live.deniedPermissionCount, 2)

  // Without an explicit label the last recorded tool call wins.
  clients[0].state.lastToolLabel = undefined
  clients[0].state.toolCalls = [{ name: 'grep' }, { title: 'Grep: agy/list' }]
  assert.equal(provider.listActiveHandles()[0].lastToolLabel, 'Grep: agy/list')
  provider.abortAll()
})

test('S5: listRuns merges store rows with terminal handles and drops stale store running rows', async t => {
  const { provider, clients, store, agent } = setup(t)

  // Settled run of this process: the handle carries details the store never persists.
  const settled = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { model: 'gemini-test-high' }, args: {}, promptText: 'settled',
  })
  await nextTick()
  clients[0].finish('settled output text', { toolCallCount: 4, deniedPermissionCount: 1 })
  const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: settled.value.runId, timeoutSec: 1 } })
  assert.equal(waited.value.status, 'completed')

  // Terminal row from a previous Host process: only in the store.
  store.records.set('agy-store-done', {
    runId: 'agy-store-done', parentSessionId: 'parent-1', role: 'review', provider: 'agy',
    model: 'gemini-base', status: 'failed', createdAt: 500, endedAt: 800, errorCode: 'AGY_EMPTY_OUTPUT',
  })
  // Stale row: the store still says running, but no handle owns it any more.
  store.records.set('agy-stale', {
    runId: 'agy-stale', parentSessionId: 'parent-1', role: 'design', provider: 'agy',
    model: 'gemini-base', status: 'running', createdAt: 10, endedAt: null,
  })
  // Another parent session must never leak into this snapshot.
  store.records.set('agy-other-session', {
    runId: 'agy-other-session', parentSessionId: 'parent-2', role: 'design', provider: 'agy',
    model: 'gemini-base', status: 'completed', createdAt: 20, endedAt: 30,
  })

  const live = await provider.dispatchAgy({
    agent, role: 'design', mode: 'design', roleCfg: { model: 'gemini-test-high' }, args: {}, promptText: 'live',
  })

  const snapshot = await provider.listRuns('parent-1')
  assert.deepEqual(snapshot.running.map(row => row.runId), [live.value.runId])
  assert.equal(snapshot.running[0].parentSessionId, undefined, 'running rows are session-scoped by the request')
  assert.equal(snapshot.running[0].effectModel, 'gemini-test-high')
  assert.equal(snapshot.truncated, undefined, 'an untruncated snapshot carries no truncated flag')

  assert.deepEqual(snapshot.history.map(row => row.runId), [settled.value.runId, 'agy-store-done'])

  const handleRow = snapshot.history[0]
  assert.equal(handleRow.status, 'completed')
  assert.equal(handleRow.errorCode, null)
  assert.equal(handleRow.effectModel, 'gemini-test-high')
  assert.equal(handleRow.effectThoughtLevel, 'high')
  assert.equal(handleRow.outputSummary, 'settled output text')
  assert.equal(handleRow.outputTruncated, undefined)
  assert.equal(handleRow.toolCallCount, 4)
  assert.equal(handleRow.deniedPermissionCount, 1)
  assert.ok(handleRow.durationMs >= 0)
  assert.equal(handleRow.createdAt, store.records.get(settled.value.runId).createdAt)
  assert.equal(Object.hasOwn(handleRow, 'text'), false, 'the full text stays in agy_wait')
  assert.equal(Object.hasOwn(handleRow, 'structured'), false)

  const storeRow = snapshot.history[1]
  assert.equal(storeRow.role, 'review')
  assert.equal(storeRow.model, 'gemini-base')
  assert.equal(storeRow.status, 'failed')
  assert.equal(storeRow.errorCode, 'AGY_EMPTY_OUTPUT')
  assert.equal(storeRow.effectModel, null)
  assert.equal(storeRow.effectThoughtLevel, null)
  assert.equal(storeRow.createdAt, 500)
  assert.equal(storeRow.endedAt, 800)
  assert.equal(storeRow.durationMs, 300)

  assert.equal(snapshot.history.some(row => row.runId === 'agy-stale'), false, 'stale store running rows are dropped')
  assert.equal(snapshot.history.some(row => row.runId === 'agy-other-session'), false)

  // Store read failures propagate instead of degrading to an empty list, while a
  // store without the query method behaves like an empty store.
  const failing = setup(t, {
    providerOptions: { getStore: () => ({ listAgyRunsByParent: async () => { throw new Error('disk down') } }) },
  })
  await assert.rejects(() => failing.provider.listRuns('parent-1'), /disk down/u)

  const storeless = setup(t, { providerOptions: { getStore: () => ({}) } })
  assert.deepEqual(await storeless.provider.listRuns('parent-1'), { running: [], history: [] })
  const noStore = setup(t, { providerOptions: { getStore: null } })
  assert.deepEqual(await noStore.provider.listRuns('parent-1'), { running: [], history: [] })
})

test('S6: listRuns caps history at AGY_UI_HISTORY_LIMIT with truncated, and trims long output summaries', async t => {
  const { provider, clients, store, agent } = setup(t)
  for (let i = 0; i < 24; i++) {
    store.records.set(`agy-cap-${i}`, {
      runId: `agy-cap-${i}`, parentSessionId: 'parent-1', role: 'dev', provider: 'agy', model: 'm',
      status: 'completed', createdAt: 1_000 + i, endedAt: 2_000 + i,
    })
  }
  const long = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'long' })
  await nextTick()
  clients[0].finish('x'.repeat(AGY_UI_OUTPUT_SUMMARY_CHARS + 50))
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: long.value.runId, timeoutSec: 1 } })

  const snapshot = await provider.listRuns('parent-1')
  assert.equal(snapshot.history.length, AGY_UI_HISTORY_LIMIT)
  assert.equal(snapshot.truncated, true)
  const newest = snapshot.history[0]
  assert.equal(newest.runId, long.value.runId, 'history is ordered by endedAt descending')
  assert.equal(newest.outputSummary, 'x'.repeat(AGY_UI_OUTPUT_SUMMARY_CHARS))
  assert.equal(newest.outputSummary.length, AGY_UI_OUTPUT_SUMMARY_CHARS)
  assert.equal(newest.outputTruncated, true)
  assert.deepEqual(
    snapshot.history.slice(1).map(row => row.runId),
    Array.from({ length: AGY_UI_HISTORY_LIMIT - 1 }, (_unused, index) => `agy-cap-${23 - index}`),
    'only the newest history rows survive and the oldest are dropped',
  )
})

test('S7: cancelRun reuses agy_cancel and rethrows its codes as Error.code', async t => {
  const { provider, agent } = setup(t)
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  const runId = res.value.runId

  const canceled = await provider.cancelRun('parent-1', runId)
  assert.deepEqual(canceled, { runId, status: 'canceled', terminal: true, canceled: true })
  assert.equal(provider.listActiveHandles().length, 0)

  const again = await provider.cancelRun('parent-1', runId)
  assert.deepEqual(again, { runId, status: 'canceled', terminal: true, canceled: false, idempotent: true })

  await assert.rejects(
    () => provider.cancelRun('parent-1', 'agy-nope'),
    error => {
      assert.equal(error.code, 'AGY_RUN_NOT_FOUND')
      assert.match(error.message, /未找到 agy 运行句柄/u)
      return true
    },
  )

  const owned = await provider.dispatchAgy({ agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'y' })
  await assert.rejects(
    () => provider.cancelRun('other-parent', owned.value.runId),
    error => error.code === 'AGY_OWNERSHIP_DENIED',
  )
  await assert.rejects(
    () => provider.cancelRun('parent-1', ''),
    error => error.code === 'INVALID_ARGS',
  )
  provider.abortAll()
})

test('S8: compactTerminalForWait uses 2-stage degradation and on-demand overflow spill', async t => {
  let clock = Date.now()
  const { ws, overflowDir, provider, clients, agent } = setup(t, { providerOptions: { now: () => clock } })
  assert.equal(AGY_RUN_DEFAULTS.resultMaxBytes, 16384)

  // (a) Stage 1: raw text + structured.value together exceed 16 KiB, but
  // structured.value alone fits -> drop duplicate text, preserve structured.value,
  // and do NOT write any overflow file to disk.
  const stage1Obj = { verdict: 'approve', summary: 'ok', payload: 'a'.repeat(11_000) }
  const stage1Text = JSON.stringify(stage1Obj)
  const r1 = await provider.dispatchAgy({ agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'r1' })
  await nextTick()
  clients[0].finish(stage1Text)
  const w1 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId } })
  const w1Bytes = Buffer.byteLength(JSON.stringify(w1.value), 'utf8')
  assert.ok(w1Bytes <= AGY_RUN_DEFAULTS.resultMaxBytes, `expected <= 16384 bytes, got ${w1Bytes}`)
  assert.equal(w1.value.truncated, true)
  assert.equal(w1.value.text, '')
  assert.equal(w1.value.structured.ok, true)
  assert.deepEqual(w1.value.structured.value, stage1Obj)
  assert.equal(w1.value.overflowPath, undefined)
  assert.equal(existsSync(overflowDir), false, 'Stage 1 must not touch disk')

  // Seed a stale >24h file in overflowDir to verify lazy cleanup on next spill.
  mkdirSync(overflowDir, { recursive: true })
  const stalePath = join(overflowDir, 'agy-stale-old.txt')
  writeFileSync(stalePath, 'stale')
  const oldTime = new Date(clock - AGY_OVERFLOW_RETENTION_MS - 60_000)
  utimesSync(stalePath, oldTime, oldTime)

  // (b) Stage 2 (512 KiB JSON): structured.value alone exceeds 16 KiB -> spill
  // full formatted JSON to overflowPath, omit structured in wait payload, and
  // retain truncated text prefix inside 16 KiB budget.
  const stage2Obj = { verdict: 'approve', summary: 'huge-512k', payload: 'b'.repeat(512 * 1024) }
  const stage2Text = JSON.stringify(stage2Obj)
  const r2 = await provider.dispatchAgy({ agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'r2' })
  await nextTick()
  clients[1].finish(stage2Text)
  const w2 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId } })
  const w2Bytes = Buffer.byteLength(JSON.stringify(w2.value), 'utf8')
  assert.ok(w2Bytes <= AGY_RUN_DEFAULTS.resultMaxBytes, `expected <= 16384 bytes, got ${w2Bytes}`)
  assert.equal(w2.value.truncated, true)
  assert.equal(w2.value.structured.ok, false)
  assert.match(w2.value.structured.error, /overflowPath/u)
  assert.equal(typeof w2.value.overflowPath, 'string')
  assert.ok(w2.value.overflowPath.endsWith('.json'))
  assert.ok(existsSync(w2.value.overflowPath))
  const spilledJson = readFileSync(w2.value.overflowPath, 'utf8')
  assert.equal(w2.value.overflowBytes, Buffer.byteLength(spilledJson, 'utf8'))
  assert.deepEqual(JSON.parse(spilledJson), stage2Obj, 'spilled JSON must preserve full 512 KiB object')
  assert.ok(w2.value.text.length > 0, 'Stage 2 must retain truncated readable text instead of clearing it')
  assert.ok(stage2Text.startsWith(w2.value.text), 'retained text must be a prefix of original text')
  assert.ok(w2.value.text.length < stage2Text.length)
  assert.equal(existsSync(stalePath), false, 'stale >24h overflow file should be pruned lazily')

  // Repeated agy_wait on same settled handle reuses the cached overflowPath.
  const w2Again = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId } })
  assert.equal(w2Again.value.overflowPath, w2.value.overflowPath)
  assert.equal(w2Again.value.overflowBytes, w2.value.overflowBytes)

  // (c) Stage 2 (oversized plain text / broken JSON) -> spills raw text as .txt.
  const bigPlain = 'RAW-LINE\n'.repeat(4000)
  const r3 = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'r3' })
  await nextTick()
  clients[2].finish(bigPlain)
  const w3 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r3.value.runId } })
  assert.equal(w3.value.truncated, true)
  assert.ok(w3.value.overflowPath.endsWith('.txt'))
  assert.equal(readFileSync(w3.value.overflowPath, 'utf8'), bigPlain)
  assert.equal(w3.value.overflowBytes, Buffer.byteLength(bigPlain, 'utf8'))

  // (d) Within 16 KiB (even above the old 6 KiB cap) -> returned intact, no spill.
  const beforeFiles = readdirSync(overflowDir).length
  const midObj = { verdict: 'approve', summary: 'mid', payload: 'c'.repeat(5_000) }
  const midText = JSON.stringify(midObj)
  const r4 = await provider.dispatchAgy({ agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'r4' })
  await nextTick()
  clients[3].finish(midText)
  const w4 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r4.value.runId } })
  assert.equal(w4.value.truncated, undefined)
  assert.equal(w4.value.overflowPath, undefined)
  assert.equal(w4.value.text, midText)
  assert.deepEqual(w4.value.structured.value, midObj)
  assert.equal(readdirSync(overflowDir).length, beforeFiles)

  // (e) Graceful degradation when overflowDir is not writable (file blocking dir).
  const blocker = join(ws, 'not-a-dir')
  writeFileSync(blocker, 'block')
  const blocked = setup(t, { providerOptions: { overflowDir: blocker } })
  const r5 = await blocked.provider.dispatchAgy({ agent: blocked.agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'r5' })
  await nextTick()
  blocked.clients[0].finish('z'.repeat(25_000))
  const w5 = await blocked.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r5.value.runId } })
  assert.equal(w5.isError, false)
  assert.equal(w5.value.truncated, true)
  assert.equal(w5.value.overflowPath, undefined)
  assert.ok(w5.value.text.length > 0)
  assert.ok(w5.value.warnings.some(w => w.includes('溢出落盘失败')))
})

test('C1: handleAgyContinue resumes the settled run as round 2 on the same ACP session', async t => {
  const composeCalls = []
  const { store, clients, provider, agent } = setup(t, {
    providerOptions: {
      composeFollowUpPrompt: info => {
        composeCalls.push(info)
        return `[followup round ${info.round} for ${info.role}] ${info.promptText}`
      },
    },
  })
  const first = await provider.dispatchAgy({
    agent, role: 'design', mode: 'design',
    roleCfg: { model: 'gemini-test-high', totalTimeoutSec: 60 },
    args: {}, promptText: 'round 1 brief', writeSet: ['src/a.js'],
  })
  assert.equal(first.isError, false)
  assert.equal(Object.hasOwn(first.value, 'round'), false, 'a fresh dispatch carries no round number')
  assert.equal(clients[0].factoryOpts.resumeSessionId, undefined, 'a fresh dispatch never resumes')
  await nextTick()
  clients[0].finish('```json\n{"summary":"s","recommendation":"r"}\n```')
  const w1 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: first.value.runId } })
  assert.equal(w1.value.status, 'completed')
  assert.equal(clients[0].calls.dispose, 1, 'the round-1 child process is disposed at settlement')

  const continued = await provider.handleAgyContinue({
    agent,
    args: { runId: first.value.runId, prompt: 'now shrink the plan' },
    roleConfigFor: role => {
      assert.equal(role, 'design')
      return { model: 'gemini-next-high', totalTimeoutSec: 120 }
    },
  })
  assert.equal(continued.isError, false, JSON.stringify(continued.error ?? {}))
  assert.notEqual(continued.value.runId, first.value.runId, 'a follow-up round gets its own runId')
  assert.equal(continued.value.round, 2)
  assert.equal(continued.value.continuedFrom, first.value.runId)
  assert.equal(continued.value.role, 'design')
  assert.equal(continued.value.mode, 'design')
  assert.equal(continued.value.timeoutSec, 120, 'the round re-reads the role timeout from config')

  assert.equal(clients.length, 2, 'the follow-up spawns a fresh client')
  const second = clients[1]
  assert.equal(second.factoryOpts.resumeSessionId, 'sess-1', 'the new client resumes the captured ACP session id')
  assert.equal(second.factoryOpts.cwd, clients[0].factoryOpts.cwd, 'the follow-up keeps the source cwd')
  assert.equal(second.factoryOpts.permissionPolicy().reason, 'design', 'the permission policy follows the source role')
  assert.deepEqual(second.calls.setMode, ['default'], 'mode is re-pinned on resume')
  assert.deepEqual(second.calls.setModel, ['gemini-next-high'], 'the current role model is re-applied on resume')

  await nextTick()
  assert.deepEqual(composeCalls, [{ role: 'design', round: 2, promptText: 'now shrink the plan' }])
  assert.equal(second.calls.prompt[0], '[followup round 2 for design] now shrink the plan')
  assert.equal(store.records.get(continued.value.runId).status, 'running')
  assert.equal(provider.listActiveHandles().length, 1)
  assert.equal(provider.listActiveHandles()[0].runId, continued.value.runId)

  const waitPromise = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: continued.value.runId } })
  second.finish('```json\n{"summary":"s2","recommendation":"r2"}\n```')
  const w2 = await waitPromise
  assert.equal(w2.value.status, 'completed')
  assert.equal(w2.value.round, 2)
  assert.equal(w2.value.continuedFrom, first.value.runId)
  assert.equal(w2.value.role, 'design')
  assert.equal(w2.value.text, '```json\n{"summary":"s2","recommendation":"r2"}\n```')
  assert.equal(w2.value.structured.ok, true)
  assert.equal(store.records.get(continued.value.runId).status, 'completed')
  assert.equal(provider.listActiveHandles().length, 0, 'the follow-up slot is released at settlement')
})

test('C2: handleAgyContinue validates args, ownership, terminal state and unknown run ids', async t => {
  const { provider, agent, clients } = setup(t)
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  const runId = res.value.runId

  const invalidRunId = await provider.handleAgyContinue({ agent, args: { runId: '', prompt: 'q' } })
  assert.equal(invalidRunId.error.info.code, 'INVALID_ARGS')
  const invalidPrompt = await provider.handleAgyContinue({ agent, args: { runId, prompt: '   ' } })
  assert.equal(invalidPrompt.error.info.code, 'INVALID_ARGS')
  const missing = await provider.handleAgyContinue({ agent, args: { runId: 'agy-nope', prompt: 'q' } })
  assert.equal(missing.error.info.code, 'AGY_RUN_NOT_FOUND')
  const denied = await provider.handleAgyContinue({
    agent: { session: { id: 'other-parent', header: { cwd: '/tmp' } } },
    args: { runId, prompt: 'q' },
  })
  assert.equal(denied.error.info.code, 'AGY_OWNERSHIP_DENIED')
  const inFlight = await provider.handleAgyContinue({ agent, args: { runId, prompt: 'q' } })
  assert.equal(inFlight.error.info.code, 'AGY_RUN_NOT_TERMINAL')
  assert.equal(clients.length, 1, 'no follow-up process is spawned before the source run settles')

  // Settle the source run: now the very same call starts round 2.
  await nextTick()
  clients[0].finish('done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId } })
  const ok = await provider.handleAgyContinue({ agent, args: { runId, prompt: 'q' } })
  assert.equal(ok.isError, false)
  assert.equal(clients.length, 2)
  provider.abortAll()
})

test('C3: a resumed round reports only its own text even when the client state carries replayed history', async t => {
  const { provider, clients, agent } = setup(t, {
    clientBehavior: {
      autoFinish: client => {
        // state.text mimics an accumulator that still holds replayed round-1 text,
        // while prompt() reports the delta for this round.
        client.state.text = 'ROUND-1-REPLAYEDROUND-2-JSON'
        return Promise.resolve({
          stopReason: 'end_turn',
          text: '```json\n{"summary":"round two","recommendation":"ship"}\n```',
        })
      },
    },
  })
  const first = await provider.dispatchAgy({ agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'r1' })
  const w1 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: first.value.runId } })
  assert.equal(w1.value.status, 'completed')
  assert.equal(w1.value.structured.ok, true)

  const second = await provider.handleAgyContinue({ agent, args: { runId: first.value.runId, prompt: 'r2' } })
  assert.equal(second.isError, false)
  assert.equal(clients.length, 2)
  const w2 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: second.value.runId } })
  assert.equal(w2.value.status, 'completed')
  assert.equal(w2.value.text, '```json\n{"summary":"round two","recommendation":"ship"}\n```')
  assert.equal(w2.value.text.includes('ROUND-1-REPLAYED'), false)
  assert.deepEqual(w2.value.structured.value, { summary: 'round two', recommendation: 'ship' })
})

test('C4: a run that never learned its ACP session id cannot be continued', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'dsh-agy-nosession-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  const store = createFakeStore()
  const clients = []
  const provider = createAgyProvider({
    getStore: () => store,
    agyBin: 'agy-test',
    clientFactory: () => {
      const client = createFakeClient()
      client.state.sessionId = null
      clients.push(client)
      return client
    },
    permissionPolicyFor: () => () => ({ action: 'allow' }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: () => ({ ok: true, cwd: ws }),
    roleModelOf: () => 'm',
  })
  const agent = { session: { id: 'parent-1', header: { cwd: ws } } }
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  clients[0].finish('partial')
  const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })
  assert.ok(waited.value.warnings.some(w => w.includes('无法续聊')), 'the settled payload warns that the run is not resumable')

  const refused = await provider.handleAgyContinue({ agent, args: { runId: res.value.runId, prompt: 'q' } })
  assert.equal(refused.isError, true)
  assert.equal(refused.error.info.code, 'AGY_CONTINUE_UNAVAILABLE')
  assert.equal(clients.length, 1)
})

test('C5: an unknown agy session on resume surfaces AGY_SESSION_NOT_FOUND instead of a generic start failure', async t => {
  const gone = Object.assign(new Error('agy 会话已不存在或不可用（Session not found: sess-1）'), { code: 'AGY_SESSION_NOT_FOUND' })
  const okClient = createFakeClient()
  const resumed = []
  const provider = createAgyProvider({
    getStore: () => createFakeStore(),
    agyBin: 'agy-test',
    clientFactory: (opts) => {
      if (opts.resumeSessionId !== undefined) {
        const client = createFakeClient({ startError: gone })
        resumed.push(client)
        return client
      }
      return okClient
    },
    permissionPolicyFor: () => () => ({ action: 'allow' }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: () => ({ ok: true, cwd: '/workspace/project' }),
    roleModelOf: () => 'm',
  })
  const agent = { session: { id: 'parent-1', header: { cwd: '/workspace/project' } } }
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  okClient.finish('done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })

  const failed = await provider.handleAgyContinue({ agent, args: { runId: res.value.runId, prompt: 'q' } })
  assert.equal(resumed.length, 1)
  assert.equal(failed.isError, true)
  assert.equal(failed.error.info.code, 'AGY_SESSION_NOT_FOUND')
  assert.match(failed.error.message, /agy 续聊失败：.*Session not found/u)
  assert.equal(provider.listActiveHandles().length, 0, 'a failed resume releases its shard slot')
})

test('C6: continuing a run whose role was re-pointed away from agy fails closed instead of sending a non-agy model slug', async t => {
  const { provider, clients, agent } = setup(t)
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: { provider: 'agy', model: 'gemini-ok' }, args: {}, promptText: 'x' })
  await nextTick()
  clients[0].finish('done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })

  const switched = await provider.handleAgyContinue({
    agent,
    args: { runId: res.value.runId, prompt: 'q' },
    roleConfigFor: () => ({ provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' }),
  })
  assert.equal(switched.isError, true)
  assert.equal(switched.error.info.code, 'AGY_CONTINUE_UNAVAILABLE')
  assert.match(switched.error.message, /provider=inherit/u)
  assert.equal(clients.length, 1, 'no agy process is spawned with an invalid model slug')

  const dshProvider = await provider.handleAgyContinue({
    agent,
    args: { runId: res.value.runId, prompt: 'q' },
    roleConfigFor: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
  })
  assert.equal(dshProvider.error.info.code, 'AGY_CONTINUE_UNAVAILABLE')
  assert.equal(clients.length, 1)
})

test('C7: concurrent agy_continue calls on one settled run are serialized per ACP session', async t => {
  const { provider, clients, agent } = setup(t)
  const first = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'r1' })
  await nextTick()
  clients[0].finish('r1 done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: first.value.runId } })

  const [a, b] = await Promise.all([
    provider.handleAgyContinue({ agent, args: { runId: first.value.runId, prompt: 'q1' } }),
    provider.handleAgyContinue({ agent, args: { runId: first.value.runId, prompt: 'q2' } }),
  ])
  const errors = [a, b].filter(r => r.isError)
  const ok = [a, b].filter(r => !r.isError)
  assert.equal(ok.length, 1, 'exactly one follow-up may resume the conversation')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].error.info.code, 'AGY_RUN_NOT_TERMINAL')
  assert.match(errors[0].error.message, /已有在途追问/u)
  assert.equal(clients.length, 2, 'only one round-2 process is spawned')
  assert.equal(provider.listActiveHandles().length, 1)
  assert.equal(ok[0].value.round, 2)

  // The claim is released at settlement, so the conversation can continue again.
  await nextTick()
  clients[1].finish('r2 done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: ok[0].value.runId } })
  const third = await provider.handleAgyContinue({ agent, args: { runId: ok[0].value.runId, prompt: 'q3' } })
  assert.equal(third.isError, false, JSON.stringify(third.error ?? {}))
  assert.equal(third.value.round, 3)
  assert.equal(clients.length, 3)
  provider.abortAll()
})

test('C8: a failed follow-up dispatch releases its ACP session claim so the next attempt is not stuck', async t => {
  const gone = Object.assign(new Error('Session not found: sess-1'), { code: 'AGY_SESSION_NOT_FOUND' })
  let failResume = true
  const okClient = createFakeClient()
  const provider = createAgyProvider({
    getStore: () => createFakeStore(),
    agyBin: 'agy-test',
    clientFactory: (opts) => {
      if (opts.resumeSessionId !== undefined && failResume) {
        failResume = false
        return createFakeClient({ startError: gone })
      }
      return opts.resumeSessionId !== undefined ? createFakeClient() : okClient
    },
    permissionPolicyFor: () => () => ({ action: 'allow' }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: () => ({ ok: true, cwd: '/workspace/project' }),
    roleModelOf: () => 'm',
  })
  const agent = { session: { id: 'parent-1', header: { cwd: '/workspace/project' } } }
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'r1' })
  await nextTick()
  okClient.finish('done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } })

  const failed = await provider.handleAgyContinue({ agent, args: { runId: res.value.runId, prompt: 'q1' } })
  assert.equal(failed.error.info.code, 'AGY_SESSION_NOT_FOUND')
  const retried = await provider.handleAgyContinue({ agent, args: { runId: res.value.runId, prompt: 'q2' } })
  assert.equal(retried.isError, false, JSON.stringify(retried.error ?? {}))
  assert.equal(retried.value.round, 2)
  provider.abortAll()
})

test('C9: a late start failure of a cancelled follow-up never drops a newer claim on the same ACP session', async t => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const store = createFakeStore()
  let blockedRunId = null
  let releaseStore
  const storeGate = new Promise(resolve => { releaseStore = resolve })
  const rawUpdate = store.updateAgyRun.bind(store)
  store.updateAgyRun = async (runId, patch) => {
    // Hold the startup-failure bookkeeping of the first follow-up open, creating
    // the async window in which a retry can claim the same ACP session.
    if (blockedRunId !== null && runId === blockedRunId) {
      blockedRunId = null
      await storeGate
    }
    return rawUpdate(runId, patch)
  }

  const roundOneClient = createFakeClient()
  const resumeClients = []
  const makeResumeClient = () => {
    let rejectStart
    const startPromise = new Promise((_resolve, reject) => { rejectStart = reject })
    startPromise.catch(() => {})
    const client = {
      state: { sessionId: 'sess-1', text: '', toolCallCount: 0, deniedPermissionCount: 0, warnings: [], toolCalls: [], lastActivityAt: Date.now() },
      calls: { cancel: 0, forceKill: 0, dispose: 0 },
      start: () => startPromise,
      setMode: async () => ({}),
      setModel: async () => ({ model: 'm', thoughtLevel: 'high', matched: true }),
      prompt: () => new Promise(() => {}),
      cancel: () => {
        client.calls.cancel++
        rejectStart(Object.assign(new Error('cancelled while starting'), { code: 'AGY_PROCESS_EXITED' }))
      },
      forceKill: () => { client.calls.forceKill++ },
      dispose: () => { client.calls.dispose++ },
    }
    resumeClients.push(client)
    return client
  }

  const provider = createAgyProvider({
    getStore: () => store,
    agyBin: 'agy-test',
    cancelGraceMs: 5,
    clientFactory: opts => (opts.resumeSessionId !== undefined ? makeResumeClient() : roundOneClient),
    permissionPolicyFor: () => () => ({ action: 'allow' }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: () => ({ ok: true, cwd: '/workspace/project' }),
    roleModelOf: () => 'm',
  })
  const agent = { session: { id: 'parent-1', header: { cwd: '/workspace/project' } } }

  const r1 = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'r1' })
  await nextTick()
  roundOneClient.finish('round 1 done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId } })

  // Follow-up #1 hangs in start(); cancel it so its start rejects and its
  // failure bookkeeping blocks on the store gate.
  const first = provider.handleAgyContinue({ agent, args: { runId: r1.value.runId, prompt: 'q1' } })
  await flush()
  const firstRun = provider.listActiveHandles().find(h => h.role === 'dev')
  assert.ok(firstRun, 'the follow-up handle is registered before start resolves')
  blockedRunId = firstRun.runId
  const canceled = await provider.handleAgyCancel({ parentSessionId: 'parent-1', args: { runId: firstRun.runId } })
  assert.equal(canceled.value.canceled, true)
  await flush()

  // Follow-up #2 claims the (now released) session while #1 is still unwinding.
  const second = provider.handleAgyContinue({ agent, args: { runId: r1.value.runId, prompt: 'q2' } })
  await flush()
  assert.equal(resumeClients.length, 2, 'the retry spawns its own resumed process')

  // Let #1 finish unwinding: its late isError must not have released #2's claim.
  releaseStore()
  const firstResult = await first
  assert.equal(firstResult.isError, true, 'the cancelled follow-up reports a startup failure')
  await flush()
  // Bounded wait: a leaked claim lets #3 start (and hang in start()), which must
  // fail this assertion instead of stalling the test.
  const third = await Promise.race([
    provider.handleAgyContinue({ agent, args: { runId: r1.value.runId, prompt: 'q3' } }),
    new Promise(resolve => setTimeout(() => resolve({ startedAnyway: true }), 200)),
  ])
  assert.equal(third.startedAnyway, undefined, 'the third follow-up must be refused, never started')
  assert.equal(third.isError, true)
  assert.equal(third.error.info.code, 'AGY_RUN_NOT_TERMINAL')
  assert.equal(resumeClients.length, 2, 'no parallel follow-up process is spawned for the claimed session')
  void second
  provider.abortAll()
})

test('C10: continuing an older round anchors the new round to the latest round of the conversation', async t => {
  const composeCalls = []
  const { provider, clients, agent } = setup(t, {
    providerOptions: {
      composeFollowUpPrompt: info => {
        composeCalls.push(info)
        return `[followup r${info.round}] ${info.promptText}`
      },
    },
  })
  const r1 = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'round 1' })
  await nextTick()
  clients[0].finish('one')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId } })

  const r2 = await provider.handleAgyContinue({ agent, args: { runId: r1.value.runId, prompt: 'second' } })
  await nextTick()
  clients[1].finish('two')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId } })

  // The caller passes round 1 again, but agy appends after round 2: the receipt
  // must say round 3 continuedFrom <round 2>, not a second "round 2".
  const r3 = await provider.handleAgyContinue({ agent, args: { runId: r1.value.runId, prompt: 'third' } })
  assert.equal(r3.isError, false, JSON.stringify(r3.error ?? {}))
  assert.equal(r3.value.round, 3)
  assert.equal(r3.value.continuedFrom, r2.value.runId)
  await nextTick()
  assert.deepEqual(composeCalls.at(-1), { role: 'dev', round: 3, promptText: 'third' })
  assert.equal(clients[2].calls.prompt[0], '[followup r3] third')
  clients[2].finish('three')
  const w3 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r3.value.runId } })
  assert.equal(w3.value.round, 3)
  assert.equal(w3.value.continuedFrom, r2.value.runId)
  provider.abortAll()
})

test('C11: a failed start records its errorCode on the store row (sidebar history)', async t => {
  const startError = Object.assign(new Error('spawn agy ENOENT'), { code: 'AGY_SPAWN_FAILED' })
  const { provider, store, agent } = setup(t, { clientBehavior: { startError } })
  const failed = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  assert.equal(failed.isError, true)
  assert.equal(failed.error.info.code, 'AGY_START_FAILED')
  const record = store.records.get(failed.runId)
  assert.equal(record.status, 'failed')
  assert.equal(record.errorCode, 'AGY_START_FAILED', 'the sidebar row must not show errorCode: null for a failed start')
})

test('C12: a failed resume records AGY_SESSION_NOT_FOUND on the follow-up store row', async t => {
  const gone = Object.assign(new Error('Session not found: sess-1'), { code: 'AGY_SESSION_NOT_FOUND' })
  const okClient = createFakeClient()
  const store = createFakeStore()
  const provider = createAgyProvider({
    getStore: () => store,
    agyBin: 'agy-test',
    clientFactory: opts => (opts.resumeSessionId !== undefined ? createFakeClient({ startError: gone }) : okClient),
    permissionPolicyFor: () => () => ({ action: 'allow' }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: () => ({ ok: true, cwd: '/workspace/project' }),
    roleModelOf: () => 'm',
  })
  const agent = { session: { id: 'parent-1', header: { cwd: '/workspace/project' } } }
  const first = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  okClient.finish('done')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: first.value.runId } })

  const failed = await provider.handleAgyContinue({ agent, args: { runId: first.value.runId, prompt: 'q' } })
  assert.equal(failed.error.info.code, 'AGY_SESSION_NOT_FOUND')
  const rows = [...store.records.values()].filter(row => row.runId !== first.value.runId)
  assert.equal(rows.length, 1, 'the follow-up reserved exactly one row')
  assert.equal(rows[0].status, 'failed')
  assert.equal(rows[0].errorCode, 'AGY_SESSION_NOT_FOUND')
})

test('C13: round lineage is persisted on the store row and exposed on running + history rows', async t => {
  const { provider, store, clients, agent } = setup(t)
  const r1 = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'round 1' })
  await nextTick()
  clients[0].finish('one')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId } })
  assert.equal(Object.hasOwn(store.records.get(r1.value.runId), 'round'), false, 'round 1 rows stay untouched')

  const r2 = await provider.handleAgyContinue({ agent, args: { runId: r1.value.runId, prompt: 'second' } })
  const storedRow = store.records.get(r2.value.runId)
  assert.equal(storedRow.round, 2)
  assert.equal(storedRow.continuedFrom, r1.value.runId)

  const running = provider.listActiveHandles()
  assert.equal(running.length, 1)
  assert.equal(running[0].round, 2)
  assert.equal(running[0].continuedFrom, r1.value.runId)
  const liveSnapshot = await provider.listRuns('parent-1')
  assert.equal(liveSnapshot.running[0].round, 2)
  assert.equal(liveSnapshot.running[0].continuedFrom, r1.value.runId)

  await nextTick()
  clients[1].finish('two')
  await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId } })
  const settled = await provider.listRuns('parent-1')
  const row = settled.history.find(item => item.runId === r2.value.runId)
  assert.equal(row.round, 2)
  assert.equal(row.continuedFrom, r1.value.runId)
  const firstRow = settled.history.find(item => item.runId === r1.value.runId)
  assert.equal(Object.hasOwn(firstRow, 'round'), false, 'round 1 rows carry no round field')

  // A store-only row (handle gone) keeps its lineage through listRuns as well.
  const storeOnly = createAgyProvider({
    getStore: () => store,
    agyBin: 'agy-test',
    clientFactory: () => createFakeClient(),
    permissionPolicyFor: () => () => ({ action: 'allow' }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: () => ({ ok: true, cwd: '/workspace/project' }),
    roleModelOf: () => 'm',
  })
  const cold = await storeOnly.listRuns('parent-1')
  const coldRow = cold.history.find(item => item.runId === r2.value.runId)
  assert.equal(coldRow.round, 2)
  assert.equal(coldRow.continuedFrom, r1.value.runId)
})

test('C14: a first-round start failure stays AGY_START_FAILED even when the cause looks session-scoped', async t => {
  const sessionish = Object.assign(new Error('Session not found: sess-x'), { code: 'AGY_SESSION_NOT_FOUND' })
  const { provider, store, agent } = setup(t, { clientBehavior: { startError: sessionish } })
  const res = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  assert.equal(res.isError, true)
  assert.equal(res.error.info.code, 'AGY_START_FAILED', 'only a follow-up round may report AGY_SESSION_NOT_FOUND')
  assert.equal(store.records.get(res.runId).errorCode, 'AGY_START_FAILED')
})

test('O1: settle persists effectModel/counts/lastDenied to store, listRuns preserves them cold, and AGY_TOOL_DENIED exposes lastDenied', async t => {
  const { provider, clients, store, agent } = setup(t)
  const res = await provider.dispatchAgy({
    agent, role: 'review', mode: 'review', roleCfg: { model: 'gemini-helium-high' }, args: {}, promptText: 'review',
  })
  await nextTick()
  clients[0].finish('', {
    toolCallCount: 2,
    deniedPermissionCount: 1,
    deniedEvents: [{
      kind: 'execute',
      target: 'git commit -m x',
      reason: '只读角色不允许执行该命令',
      category: 'command_guard_rejected',
      at: 1234,
    }],
  })
  const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId, timeoutSec: 2 } })
  assert.equal(waited.value.status, 'failed')
  assert.equal(waited.value.errorCode, 'AGY_TOOL_DENIED')
  assert.deepEqual(waited.value.lastDenied, {
    kind: 'execute',
    target: 'git commit -m x',
    reason: '只读角色不允许执行该命令',
  })
  assert.ok(waited.value.warnings.some(w => w.includes('git commit -m x')))
  assert.match(waited.value.warnings.join(' '), /若最近被拒的目标位于工作区之外，请由主代理把该材料放到工作区内（如 `scratch\/<task-id>\/`）后重跑，不要原样重试/u)

  const rec = store.records.get(res.value.runId)
  assert.equal(rec.effectModel, 'gemini-helium-high')
  assert.equal(rec.effectThoughtLevel, 'high')
  assert.equal(rec.toolCallCount, 2)
  assert.equal(rec.deniedPermissionCount, 1)
  assert.equal(rec.lastDeniedTarget, 'git commit -m x')
  assert.equal(rec.lastDeniedReason, '只读角色不允许执行该命令')
  assert.equal(Object.hasOwn(rec, 'lastDeniedKind'), false)

  // Cold provider (handle gone): listRuns must still surface persisted fields from store.
  const coldProvider = createAgyProvider({
    getStore: () => store,
    agyBin: 'agy-test',
    clientFactory: () => createFakeClient(),
    permissionPolicyFor: () => () => ({ action: 'allow' }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd: () => ({ ok: true, cwd: '/workspace/project' }),
    roleModelOf: () => 'm',
  })
  const cold = await coldProvider.listRuns('parent-1')
  const row = cold.history.find(item => item.runId === res.value.runId)
  assert.equal(row.effectModel, 'gemini-helium-high')
  assert.equal(row.effectThoughtLevel, 'high')
  assert.equal(row.toolCallCount, 2)
  assert.equal(row.deniedPermissionCount, 1)
  assert.equal(row.lastDeniedTarget, 'git commit -m x')
  assert.equal(row.lastDeniedReason, '只读角色不允许执行该命令')
})

test('O2: 1-shot controlled auto-recovery rescues readonly_shell_allowlist denials and aggregates counts', async t => {
  const recoveryPrompts = []
  const { provider, clients, store, agent } = setup(t, {
    providerOptions: {
      composeRecoveryPrompt: info => {
        recoveryPrompts.push(info)
        return `[recover ${info.role}] ${info.deniedTarget}`
      },
    },
  })
  const res = await provider.dispatchAgy({
    agent, role: 'review', mode: 'review', roleCfg: { model: 'gemini-helium-high' }, args: {}, promptText: 'review',
  })
  await nextTick()
  assert.equal(clients.length, 1)

  // Round 1 ends empty after a readonly_shell_allowlist denial -> auto-recovery spawns client #2 on same session.
  clients[0].finish('', {
    toolCallCount: 2,
    deniedPermissionCount: 1,
    deniedEvents: [{
      kind: 'execute',
      target: 'find . -name "*.js"',
      reason: '只读角色仅允许白名单只读命令',
      category: 'readonly_shell_allowlist',
      at: 100,
    }],
  })
  for (let i = 0; i < 20 && clients.length < 2; i++) await nextTick()
  assert.equal(clients.length, 2, 'must spawn exactly one resumed recovery client')
  assert.equal(clients[0].calls.dispose, 1, 'round-1 client is disposed before recovery')
  assert.equal(clients[1].factoryOpts.resumeSessionId, 'sess-1')
  assert.deepEqual(clients[1].calls.setMode, ['default'])
  assert.deepEqual(clients[1].calls.setModel, ['gemini-helium-high'])
  for (let i = 0; i < 20 && clients[1].calls.prompt.length === 0; i++) await nextTick()
  assert.equal(clients[1].calls.prompt[0], '[recover review] find . -name "*.js"')
  assert.equal(recoveryPrompts[0].deniedTarget, 'find . -name "*.js"')

  // While recovery is still in flight, running row must report autoRecovering (not autoRecovered).
  const active = provider.listActiveHandles()
  assert.equal(active[0].autoRecovering, true)
  assert.equal(active[0].autoRecovered, undefined)

  // A wait timeout during the recovery round reports the aggregate tool count
  // (round 1 finished with 2 calls, the recovery client is at 0), not 0.
  const midway = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId, timeoutSec: 1 } })
  assert.equal(midway.value.status, 'running')
  assert.equal(midway.value.progress.toolCallCount, 2, 'in-flight recovery wait must include priorToolCallCount')

  clients[1].finish('```json\n{"verdict":"approve","summary":"ok"}\n```', {
    toolCallCount: 4,
    deniedPermissionCount: 0,
  })
  const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId, timeoutSec: 2 } })
  assert.equal(waited.value.status, 'completed')
  assert.equal(waited.value.autoRecovered, true)
  assert.equal(waited.value.toolCallCount, 6, 'toolCallCount aggregates both attempts')
  assert.equal(waited.value.deniedPermissionCount, 1)
  assert.equal(waited.value.structured.ok, true)
  assert.equal(store.records.get(res.value.runId).autoRecovered, true)
  assert.equal(store.records.get(res.value.runId).toolCallCount, 6)
  assert.equal(provider.listActiveHandles().length, 0)
})

test('O3: 2-stage controlled auto-recovery passes finalAttempt on retry 2, stops after 2 retries, and never triggers on non-allowlist denials', async t => {
  // (a) 2-stage recovery: retry 1 has finalAttempt=false, retry 2 has finalAttempt=true,
  // and a 3rd readonly_shell_allowlist denial settles failed (no retry loop).
  const retryPrompts = []
  const retryCap = setup(t, {
    providerOptions: {
      composeRecoveryPrompt: info => {
        retryPrompts.push(info)
        return `[recover final=${Boolean(info.finalAttempt)}] ${info.deniedTarget}`
      },
    },
  })
  const r1 = await retryCap.provider.dispatchAgy({
    agent: retryCap.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'review',
  })
  await nextTick()
  retryCap.clients[0].finish('', {
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'find .', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 1 }],
  })
  for (let i = 0; i < 20 && retryCap.clients.length < 2; i++) await nextTick()
  assert.equal(retryCap.clients.length, 2)
  for (let i = 0; i < 20 && retryCap.clients[1].calls.prompt.length === 0; i++) await nextTick()
  assert.equal(retryPrompts[0].finalAttempt, false)
  assert.equal(retryCap.clients[1].calls.prompt[0], '[recover final=false] find .')

  retryCap.clients[1].finish('', {
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'awk 1 a.js', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 2 }],
  })
  for (let i = 0; i < 20 && retryCap.clients.length < 3; i++) await nextTick()
  assert.equal(retryCap.clients.length, 3, 'second denial triggers final wrap-up recovery')
  for (let i = 0; i < 20 && retryCap.clients[2].calls.prompt.length === 0; i++) await nextTick()
  assert.equal(retryPrompts[1].finalAttempt, true)
  assert.equal(retryCap.clients[2].calls.prompt[0], '[recover final=true] awk 1 a.js')

  retryCap.clients[2].finish('', {
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'sed -n 1p a.js', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 3 }],
  })
  const w1 = await retryCap.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId, timeoutSec: 2 } })
  assert.equal(w1.value.status, 'failed')
  assert.equal(w1.value.errorCode, 'AGY_TOOL_DENIED')
  assert.equal(w1.value.deniedPermissionCount, 3)
  assert.equal(w1.value.lastDenied.target, 'sed -n 1p a.js')
  assert.equal(retryCap.clients.length, 3, 'must never attempt a third recovery')

  // (b) Stage-2 recovery succeeding rescues the run without losing prior work.
  const rescued = setup(t)
  const r2 = await rescued.provider.dispatchAgy({
    agent: rescued.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'review',
  })
  await nextTick()
  rescued.clients[0].finish('', {
    toolCallCount: 5,
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'find .', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 1 }],
  })
  for (let i = 0; i < 20 && rescued.clients.length < 2; i++) await nextTick()
  for (let i = 0; i < 20 && rescued.clients[1].calls.prompt.length === 0; i++) await nextTick()
  rescued.clients[1].finish('', {
    toolCallCount: 3,
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'awk 1 a.js', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 2 }],
  })
  for (let i = 0; i < 20 && rescued.clients.length < 3; i++) await nextTick()
  for (let i = 0; i < 20 && rescued.clients[2].calls.prompt.length === 0; i++) await nextTick()
  rescued.clients[2].finish('```json\n{"verdict":"approve","summary":"rescued on stage 2"}\n```', {
    toolCallCount: 0,
    deniedPermissionCount: 0,
  })
  const w2 = await rescued.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId, timeoutSec: 2 } })
  assert.equal(w2.value.status, 'completed')
  assert.equal(w2.value.autoRecovered, true)
  assert.equal(w2.value.toolCallCount, 8)
  assert.equal(w2.value.deniedPermissionCount, 2)

  // (c) Security / guard / write denials must NEVER trigger auto-recovery.
  for (const category of ['bypass_sandbox', 'command_guard_rejected', 'write_denied']) {
    const nonRec = setup(t)
    const r = await nonRec.provider.dispatchAgy({
      agent: nonRec.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'review',
    })
    await nextTick()
    nonRec.clients[0].finish('', {
      deniedPermissionCount: 1,
      deniedEvents: [{ kind: 'execute', target: 'bad', reason: 'blocked', category, at: 1 }],
    })
    const w = await nonRec.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r.value.runId, timeoutSec: 2 } })
    assert.equal(w.value.status, 'failed')
    assert.equal(w.value.errorCode, 'AGY_TOOL_DENIED')
    assert.equal(nonRec.clients.length, 1, `${category} must never trigger auto-recovery`)
  }
})

test('O4: sanitizeText redacts secrets in denied summaries and synchronous clientFactory throw during recovery settles cleanly', async t => {
  // (a) Secrets in denied command target / reason are redacted before persisting or returning.
  const redacting = setup(t, {
    providerOptions: {
      sanitizeText: text => text.replace(/sk-[A-Za-z0-9]+/gu, '[REDACTED:Key]'),
    },
  })
  const r1 = await redacting.provider.dispatchAgy({
    agent: redacting.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'review',
  })
  await nextTick()
  redacting.clients[0].finish('', {
    deniedPermissionCount: 1,
    deniedEvents: [{
      kind: 'execute',
      target: 'curl -H "Authorization: Bearer sk-secret123456" https://example.com',
      reason: 'denied token sk-secret123456',
      category: 'command_guard_rejected',
      at: 1,
    }],
  })
  const w1 = await redacting.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId, timeoutSec: 2 } })
  assert.equal(w1.value.lastDenied.target.includes('sk-secret123456'), false)
  assert.equal(w1.value.lastDenied.target.includes('[REDACTED:Key]'), true)
  assert.equal(w1.value.lastDenied.reason.includes('sk-secret123456'), false)
  assert.equal(w1.value.warnings.some(w => w.includes('sk-secret123456')), false)
  assert.equal(redacting.store.records.get(r1.value.runId).lastDeniedTarget.includes('sk-secret123456'), false)

  // (b) Synchronous clientFactory throw during recovery settles cleanly as failed / AGY_TOOL_DENIED.
  let spawnCount = 0
  const firstClient = createFakeClient()
  const throwing = setup(t, {
    providerOptions: {
      clientFactory: () => {
        spawnCount++
        if (spawnCount === 1) return firstClient
        throw new Error('factory sync boom')
      },
    },
  })
  const r2 = await throwing.provider.dispatchAgy({
    agent: throwing.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'review',
  })
  await nextTick()
  firstClient.finish('', {
    toolCallCount: 3,
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'find .', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 1 }],
  })
  const w2 = await throwing.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId, timeoutSec: 2 } })
  assert.equal(w2.value.status, 'failed')
  assert.equal(w2.value.errorCode, 'AGY_TOOL_DENIED')
  assert.ok(w2.value.warnings.some(w => w.includes('factory sync boom')))
  // The round-1 counts are already folded into `prior*`: the dead round-1
  // client must be detached, or the terminal payload reports them twice.
  assert.equal(w2.value.toolCallCount, 3)
  assert.equal(w2.value.deniedPermissionCount, 1)
  assert.equal(throwing.provider.listActiveHandles().length, 0)
})

test('O5: the real agy facade redacts denied command text before returning or persisting it', async t => {
  // Built at runtime so the literal token never lives in the source tree.
  const fakeToken = 'b3'.repeat(10)
  const secretCommand = `curl -H "Authorization: Bea${'rer'} ${fakeToken}" https://example.com`
  const harmlessCommand = 'git diff --stat src/a.js'

  const { createAgySubagentProvider } = await import('../plugin/lib/agy/subagent-provider.js')
  const runOnce = async (target) => {
    const state = {
      sessionId: 'sess-1', text: '', toolCallCount: 0, deniedPermissionCount: 0,
      currentModeId: null, warnings: [], lastActivityAt: Date.now(), toolCalls: [],
    }
    let resolvePrompt
    const gate = new Promise(resolve => { resolvePrompt = resolve })
    const client = {
      state,
      finish(text, extra = {}) { state.text = text; Object.assign(state, extra); resolvePrompt({ stopReason: 'end_turn' }) },
      async start() { return { sessionId: 'sess-1' } },
      async setMode(mode) { state.currentModeId = mode; return {} },
      async setModel(slug) { return { model: slug, thoughtLevel: 'high' } },
      async prompt() { return gate },
      cancel() {}, forceKill() {}, dispose() {},
    }
    const records = new Map()
    const store = {
      async reserveAgyRun(record) { records.set(record.runId, { ...record }) },
      async updateAgyRun(runId, patch) { records.set(runId, { ...records.get(runId), ...patch }) },
      async getAgyRun(runId) { return records.get(runId) },
      async listAgyRunsByParent(id) { return [...records.values()].filter(rec => rec.parentSessionId === id) },
    }
    const ws = mkdtempSync(join(tmpdir(), 'dsh-agy-redact-'))
    t.after(() => rmSync(ws, { recursive: true, force: true }))
    const facade = createAgySubagentProvider({
      getStore: () => store,
      now: Date.now,
      agyBin: 'agy-test',
      clientFactory: () => client,
      roleConfigFor: () => ({ provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 60 }),
    })
    const agent = { session: { id: 'parent-1', header: { cwd: ws } } }
    const res = await facade.dispatch(agent, 'review', { provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 60 }, { prompt: 'review this diff' })
    await nextTick()
    client.finish('', {
      deniedPermissionCount: 1,
      deniedEvents: [{ kind: 'execute', target, reason: `blocked: ${target}`, category: 'command_guard_rejected', at: 1 }],
    })
    const waited = await facade.wait(agent, { runId: res.value.runId, timeoutSec: 2 })
    return { waited, record: records.get(res.value.runId) }
  }

  // A credential-shaped command is redacted in the terminal payload, the warnings and the store row.
  const secret = await runOnce(secretCommand)
  assert.equal(secret.waited.value.errorCode, 'AGY_TOOL_DENIED')
  assert.equal(secret.waited.value.lastDenied.target.includes(fakeToken), false)
  assert.match(secret.waited.value.lastDenied.target, /\[REDACTED:[^\]]+\]/u)
  assert.equal(secret.waited.value.lastDenied.reason.includes(fakeToken), false)
  assert.equal(secret.waited.value.warnings.some(w => w.includes(fakeToken)), false)
  assert.equal(secret.record.lastDeniedTarget.includes(fakeToken), false)
  assert.equal(secret.record.lastDeniedReason.includes(fakeToken), false)

  // Redaction is not destructive: an ordinary read-only command survives verbatim.
  const plain = await runOnce(harmlessCommand)
  assert.equal(plain.waited.value.lastDenied.target, harmlessCommand)
  assert.equal(plain.record.lastDeniedTarget, harmlessCommand)
})

test('P1-5 / P2-2 / S-B: startup cancel preserves AGY_CANCELED, research runId resolves, and empty-output runs refuse continue with errorMessage persisted', async t => {
  // (a) P1-5: canceling during startup settles as canceled / AGY_CANCELED without firing onRunSettled.
  const settledEvents = []
  const { provider, clients, store, agent } = setup(t, {
    clientBehavior: { setModeNeverResolves: true },
    providerOptions: { onRunSettled: ev => settledEvents.push(ev) },
  })
  const pending = provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { totalTimeoutSec: 60 }, args: {}, promptText: 'cancel in setMode',
  })
  await nextTick()
  const active = provider.listActiveHandles()
  assert.equal(active.length, 1)
  const cancelRes = await provider.handleAgyCancel({ parentSessionId: 'parent-1', args: { runId: active[0].runId } })
  assert.equal(cancelRes.value.status, 'canceled')
  const dispatchRes = await pending
  assert.equal(dispatchRes.isError, true)
  assert.equal(dispatchRes.error.info.code, 'AGY_CANCELED')
  assert.equal(store.records.get(dispatchRes.runId).status, 'canceled')
  assert.equal(settledEvents.length, 0)
  assert.ok(clients[0].calls.dispose >= 1)

  // (b) P2-2: evicted agy-research-<uuid> runIds still resolve to the agy control plane.
  const researchId = 'agy-research-00000000-0000-0000-0000-000000000000'
  assert.deepEqual(provider.resolveTarget('parent-1', researchId), { matched: true, runId: researchId })

  // (c) S-B: handleAgyContinue refuses runs failed with AGY_TOOL_DENIED or AGY_EMPTY_OUTPUT.
  const sB = setup(t)
  const deniedRun = await sB.provider.dispatchAgy({ agent: sB.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'rev' })
  await nextTick()
  sB.clients[0].finish('', { deniedPermissionCount: 1 })
  const dw = await sB.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: deniedRun.value.runId } })
  assert.equal(dw.value.errorCode, 'AGY_TOOL_DENIED')
  const contDenied = await sB.provider.handleAgyContinue({ agent: sB.agent, args: { runId: deniedRun.value.runId, prompt: 'retry' } })
  assert.equal(contDenied.isError, true)
  assert.equal(contDenied.error.info.code, 'AGY_CONTINUE_UNAVAILABLE')

  const emptyRun = await sB.provider.dispatchAgy({ agent: sB.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'rev2' })
  await nextTick()
  sB.clients[1].finish('   ', { deniedPermissionCount: 0 })
  const ew = await sB.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: emptyRun.value.runId } })
  assert.equal(ew.value.errorCode, 'AGY_EMPTY_OUTPUT')
  const contEmpty = await sB.provider.handleAgyContinue({ agent: sB.agent, args: { runId: emptyRun.value.runId, prompt: 'retry' } })
  assert.equal(contEmpty.isError, true)
  assert.equal(contEmpty.error.info.code, 'AGY_CONTINUE_UNAVAILABLE')

  // (d) S-B: startup failure persists errorMessage on store row and listRuns exposes it.
  const startFail = setup(t, { clientBehavior: { startError: new Error('ACP handshake timed out') } })
  const failedStart = await startFail.provider.dispatchAgy({ agent: startFail.agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'rev3' })
  assert.equal(failedStart.isError, true)
  assert.equal(startFail.store.records.get(failedStart.runId).errorMessage, 'ACP handshake timed out')
  const snap = await startFail.provider.listRuns('parent-1')
  const row = snap.history.find(item => item.runId === failedStart.runId)
  assert.equal(row.errorMessage, 'ACP handshake timed out')
})

test('M1: mode drift during startup (setModel) preserves AGY_MODE_DRIFT without AGY_START_FAILED or failover', async t => {
  const { isFailoverError } = await import('../plugin/lib/model-router.js')
  assert.equal(isFailoverError({ code: 'AGY_MODE_DRIFT', message: '' }), false)

  const driftErr = Object.assign(new Error('agy 运行期权限模式漂移：期望 default，实际变为 yolo'), { code: 'AGY_MODE_DRIFT' })
  const { provider, store, agent } = setup(t, { clientBehavior: { setModelError: driftErr } })
  const res = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { model: 'gemini-test-high' }, args: {}, promptText: 'x',
  })
  assert.equal(res.isError, true)
  assert.equal(res.error.info.code, 'AGY_MODE_DRIFT', 'startup mode drift must not be rewritten to AGY_START_FAILED')
  assert.equal(store.records.get(res.runId).status, 'failed')
  assert.equal(store.records.get(res.runId).errorCode, 'AGY_MODE_DRIFT')
  assert.equal(provider.listActiveHandles().length, 0)
})

test('M2: runtime mode drift settles failed with AGY_MODE_DRIFT, keeps dev review hint, and refuses agy_continue', async t => {
  const { provider, clients, store, agent } = setup(t)
  const devRun = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'dev work',
  })
  await nextTick()
  clients[0].failPrompt(Object.assign(new Error('agy 运行期权限模式漂移'), { code: 'AGY_MODE_DRIFT' }))
  const dw = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: devRun.value.runId } })
  assert.equal(dw.value.status, 'failed')
  assert.equal(dw.value.errorCode, 'AGY_MODE_DRIFT')
  assert.equal(dw.value.nextRequiredStep, 'delegate_review(stage:"dev")')
  assert.equal(store.records.get(devRun.value.runId).errorCode, 'AGY_MODE_DRIFT')

  const cont = await provider.handleAgyContinue({ agent, args: { runId: devRun.value.runId, prompt: 'continue anyway' } })
  assert.equal(cont.isError, true)
  assert.equal(cont.error.info.code, 'AGY_CONTINUE_UNAVAILABLE')
  assert.match(cont.error.message, /权限模式漂移/u)

  // Non-dev role omits nextRequiredStep on AGY_MODE_DRIFT.
  const designRun = await provider.dispatchAgy({
    agent, role: 'design', mode: 'design', roleCfg: {}, args: {}, promptText: 'design work',
  })
  await nextTick()
  clients[1].failPrompt(Object.assign(new Error('agy 运行期权限模式漂移'), { code: 'AGY_MODE_DRIFT' }))
  const desW = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: designRun.value.runId } })
  assert.equal(desW.value.status, 'failed')
  assert.equal(desW.value.errorCode, 'AGY_MODE_DRIFT')
  assert.equal(desW.value.nextRequiredStep, undefined)
})

test('M3: auto-recovery encountering AGY_MODE_DRIFT preserves AGY_MODE_DRIFT instead of overwriting to AGY_TOOL_DENIED', async t => {
  let spawnCount = 0
  const firstClient = createFakeClient()
  const driftErr = Object.assign(new Error('agy 运行期权限模式漂移'), { code: 'AGY_MODE_DRIFT' })
  const { provider, store, agent } = setup(t, {
    providerOptions: {
      clientFactory: () => {
        spawnCount++
        if (spawnCount === 1) return firstClient
        return createFakeClient({ setModelError: driftErr })
      },
    },
  })
  const res = await provider.dispatchAgy({
    agent, role: 'review', mode: 'review', roleCfg: { model: 'gemini-helium-high' }, args: {}, promptText: 'review',
  })
  await nextTick()
  firstClient.finish('', {
    toolCallCount: 2,
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'find .', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 1 }],
  })
  const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId, timeoutSec: 2 } })
  assert.equal(waited.value.status, 'failed')
  assert.equal(waited.value.errorCode, 'AGY_MODE_DRIFT')
  assert.equal(store.records.get(res.value.runId).errorCode, 'AGY_MODE_DRIFT')
  assert.equal(provider.listActiveHandles().length, 0)
})

test('S-A: async onBeforeSettle gates wait_agent/continue: unpublished terminal waits for the hook, then carries writeSetViolation without nextRequiredStep', async t => {
  const hookCalls = []
  let releaseHook
  const hookGate = new Promise(resolve => { releaseHook = resolve })
  const violation = { detectedAt: 1, paths: ['src/out.js'], totalCount: 1, sensitiveCount: 0, truncated: false }
  const { store, clients, provider, agent } = setup(t, {
    providerOptions: {
      onBeforeSettle: async handle => {
        hookCalls.push(handle.runId)
        if (hookCalls.length === 1) await hookGate
        return { writeSetViolation: violation, suppressNextRequiredStep: true }
      },
    },
  })
  const res = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { model: 'gemini-test-high', totalTimeoutSec: 60 },
    args: {}, promptText: 'work', writeSet: ['src/a.js'],
  })
  assert.equal(res.isError, false)
  await nextTick()
  clients[0].finish('work done')
  await waitForCondition(() => hookCalls.length === 1, 'onBeforeSettle entry')

  // While the hook is pending the terminal payload is not finalized: wait_agent
  // must not observe it, yet the shard slot is already released.
  assert.equal(provider.hasPendingOrActive('parent-1'), true)
  assert.deepEqual(provider.collectSettledRuns('parent-1').results, [])
  assert.equal(provider.listActiveHandles().length, 0, 'the slot is released at terminal status even while the hook is pending')
  let waitResolved = false
  const waitPromise = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } }).then(result => {
    waitResolved = true
    return result
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(waitResolved, false, 'wait_agent must not return before onBeforeSettle/store finish')

  releaseHook()
  const waited = await waitPromise
  assert.equal(waited.value.status, 'completed')
  assert.equal(waited.value.terminal, true)
  assert.deepEqual(waited.value.writeSetViolation, violation)
  assert.equal(Object.hasOwn(waited.value, 'nextRequiredStep'), false, 'suppressNextRequiredStep must remove the hint')
  assert.equal(waited.value.warnings.length, 0)
  assert.deepEqual(store.records.get(res.value.runId).writeSetViolation, violation)
  assert.equal(store.records.get(res.value.runId).status, 'completed')

  // No residual conversation claim: the follow-up round starts immediately.
  const continued = await provider.handleAgyContinue({
    agent,
    args: { runId: res.value.runId, prompt: 'follow up' },
    roleConfigFor: () => ({ model: 'gemini-test-high', totalTimeoutSec: 60 }),
  })
  assert.equal(continued.isError, false, JSON.stringify(continued.error ?? {}))
  assert.equal(continued.value.round, 2)
  await nextTick()
  clients[1].finish('follow-up done')
  const waited2 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: continued.value.runId } })
  assert.equal(waited2.value.status, 'completed')
  assert.equal(Object.hasOwn(waited2.value, 'nextRequiredStep'), false)
})

test('S-B: a rejecting store.updateAgyRun still finalizes wait_agent with a redacted warning and releases the ACP session lock', async t => {
  const pack = loadRulePack()
  const token = 'ghp_' + 'b'.repeat(36)
  const violation = { detectedAt: 2, paths: [], totalCount: 1, sensitiveCount: 1, truncated: false }
  const { store, clients, provider, agent } = setup(t, {
    providerOptions: {
      sanitizeText: text => redactText(text, pack.local),
      onBeforeSettle: async () => ({ writeSetViolation: violation, suppressNextRequiredStep: true }),
    },
  })
  const first = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { model: 'm', totalTimeoutSec: 60 },
    args: {}, promptText: 'round 1', writeSet: ['src/a.js'],
  })
  await nextTick()
  clients[0].finish('round 1 done')
  const w1 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: first.value.runId } })
  assert.equal(w1.value.status, 'completed')

  // Round 2 is a continuation (holds the ACP session claim) whose store write rejects.
  const continued = await provider.handleAgyContinue({
    agent,
    args: { runId: first.value.runId, prompt: 'round 2' },
    roleConfigFor: () => ({ model: 'm', totalTimeoutSec: 60 }),
  })
  assert.equal(continued.isError, false, JSON.stringify(continued.error ?? {}))
  const rawUpdate = store.updateAgyRun.bind(store)
  let failUpdates = true
  store.updateAgyRun = async (runId, patch) => {
    if (failUpdates && runId === continued.value.runId) throw new Error(`storage down: ${token}`)
    return rawUpdate(runId, patch)
  }
  await nextTick()
  clients[1].finish('round 2 done')
  const waited2 = await Promise.race([
    provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: continued.value.runId } }),
    new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1000)),
  ])
  assert.equal(waited2.timeout, undefined, 'wait_agent must terminate instead of hanging on a rejecting updateAgyRun')
  assert.equal(waited2.value.status, 'completed')
  assert.equal(waited2.value.terminal, true)
  assert.deepEqual(waited2.value.writeSetViolation, violation)
  assert.equal(Object.hasOwn(waited2.value, 'nextRequiredStep'), false)
  assert.ok(waited2.value.warnings.some(line => line.includes('更新运行存储失败')), 'store failure must surface as a warning')
  assert.equal(waited2.value.warnings.some(line => line.includes(token)), false, 'warning text must be redacted')
  assert.equal(provider.hasPendingOrActive('parent-1'), false)

  // The claim was released by the finally block: a further continue is not stuck.
  failUpdates = false
  const third = await provider.handleAgyContinue({
    agent,
    args: { runId: continued.value.runId, prompt: 'round 3' },
    roleConfigFor: () => ({ model: 'm', totalTimeoutSec: 60 }),
  })
  assert.equal(third.isError, false, JSON.stringify(third.error ?? {}))
  assert.equal(third.value.round, 3)
  provider.abortAll()
})

test('S-C: disposeAll synchronously finalizes an in-flight async onBeforeSettle and resolves a pending wait_agent', async t => {
  let releaseHook
  const neverResolvingGate = new Promise(resolve => { releaseHook = resolve })
  let hookEntered = false
  const { clients, provider, agent } = setup(t, {
    providerOptions: {
      onBeforeSettle: async () => {
        hookEntered = true
        await neverResolvingGate
        return {}
      },
    },
  })
  const res = await provider.dispatchAgy({
    agent, role: 'dev', mode: 'dev', roleCfg: { model: 'm', totalTimeoutSec: 60 },
    args: {}, promptText: 'pending hook',
  })
  await nextTick()
  clients[0].finish('done')
  await waitForCondition(() => hookEntered, 'onBeforeSettle entry')
  assert.equal(provider.hasPendingOrActive('parent-1'), true)
  let waitResolved = false
  const waitPromise = provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId } }).then(result => {
    waitResolved = true
    return result
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(waitResolved, false)

  provider.disposeAll()
  const waited = await Promise.race([
    waitPromise,
    new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 500)),
  ])
  assert.equal(waited.timeout, undefined, 'disposeAll must resolve the pending settlement promise synchronously')
  assert.equal(waited.value.terminal, true)
  assert.equal(waited.value.status, 'completed')
  assert.equal(provider.listActiveHandles().length, 0)
  assert.equal(provider.hasPendingOrActive('parent-1'), false)
  releaseHook()
  await nextTick()
})

test('T4: usage maps to tokens on the normal round, and a null usage omits tokens instead of fabricating zeroes', async t => {
  const settledEvents = []
  const { provider, clients, store, agent } = setup(t, { providerOptions: { onRunSettled: ev => settledEvents.push(ev) } })

  const res1 = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'work' })
  await nextTick()
  clients[0].finish('done', {
    toolCalls: [{ kind: 'read' }, { kind: 'read' }, { kind: 'execute' }],
    deniedPermissionCount: 1,
  }, 'end_turn', {
    inputTokens: 100,
    outputTokens: 20.9,
    cachedReadTokens: 40,
    cachedWriteTokens: -3,
    thoughtTokens: 7,
    totalTokens: 172,
    extraTokens: 999,
  })
  const w1 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res1.value.runId, timeoutSec: 2 } })
  const expectedTokens = { input: 100, output: 20, cachedRead: 40, thought: 7, total: 172 }
  assert.equal(w1.value.status, 'completed')
  assert.deepEqual(w1.value.tokens, expectedTokens)
  assert.deepEqual(w1.value.toolKindCounts, { read: 2, execute: 1 }, 'test-double toolCalls fold into toolKindCounts')
  assert.deepEqual(store.records.get(res1.value.runId).tokens, expectedTokens)
  assert.deepEqual(store.records.get(res1.value.runId).toolKindCounts, { read: 2, execute: 1 })
  assert.equal(settledEvents.length, 1)
  assert.equal(settledEvents[0].deniedPermissionCount, 1)
  assert.deepEqual(settledEvents[0].tokens, expectedTokens)
  assert.deepEqual(settledEvents[0].toolKindCounts, { read: 2, execute: 1 })
  const listed1 = await provider.listRuns('parent-1')
  const row1 = listed1.history.find(item => item.runId === res1.value.runId)
  assert.deepEqual(row1.tokens, expectedTokens)
  assert.deepEqual(row1.toolKindCounts, { read: 2, execute: 1 })

  // usage=null: tokens omitted everywhere, client-supplied toolKindCounts honored.
  const res2 = await provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'work' })
  await nextTick()
  clients[1].finish('ok', { toolKindCounts: { search: 2 }, deniedPermissionCount: 0 }, 'end_turn', null)
  const w2 = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res2.value.runId, timeoutSec: 2 } })
  assert.equal(w2.value.status, 'completed')
  assert.equal(Object.hasOwn(w2.value, 'tokens'), false)
  assert.deepEqual(w2.value.toolKindCounts, { search: 2 })
  assert.equal(Object.hasOwn(store.records.get(res2.value.runId), 'tokens'), false)
  assert.equal(settledEvents[1].tokens, null)
  assert.equal(settledEvents[1].deniedPermissionCount, 0)
  assert.deepEqual(settledEvents[1].toolKindCounts, { search: 2 })
  const listed2 = await provider.listRuns('parent-1')
  const row2 = listed2.history.find(item => item.runId === res2.value.runId)
  assert.equal(Object.hasOwn(row2, 'tokens'), false)
  assert.deepEqual(row2.toolKindCounts, { search: 2 })
})

test('T4: auto-recovery folds round-1 toolKindCounts and both rounds of usage tokens into settlement', async t => {
  const settledEvents = []
  const { provider, clients, store, agent } = setup(t, { providerOptions: { onRunSettled: ev => settledEvents.push(ev) } })
  const res = await provider.dispatchAgy({ agent, role: 'review', mode: 'review', roleCfg: {}, args: {}, promptText: 'review' })
  await nextTick()
  clients[0].finish('', {
    toolCalls: [{ kind: 'read' }, { kind: 'zap' }],
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'awk 1 a.js', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 1 }],
  }, 'end_turn', { inputTokens: 30, totalTokens: 30 })
  for (let i = 0; i < 20 && clients.length < 2; i++) await nextTick()
  assert.equal(clients.length, 2, 'recovery round must spawn a resumed client')
  for (let i = 0; i < 20 && clients[1].calls.prompt.length === 0; i++) await nextTick()
  clients[1].finish('```json\n{"verdict":"approve","summary":"ok"}\n```', {
    toolCalls: [{ kind: 'execute' }, { kind: 'search' }],
    deniedPermissionCount: 0,
  }, 'end_turn', { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId, timeoutSec: 2 } })
  assert.equal(waited.value.status, 'completed')
  assert.equal(waited.value.autoRecovered, true)
  assert.deepEqual(waited.value.tokens, { input: 40, output: 5, total: 45 })
  assert.deepEqual(waited.value.toolKindCounts, { read: 1, other: 1, execute: 1, search: 1 })
  const rec = store.records.get(res.value.runId)
  assert.deepEqual(rec.tokens, { input: 40, output: 5, total: 45 })
  assert.deepEqual(rec.toolKindCounts, { read: 1, other: 1, execute: 1, search: 1 })
  assert.equal(settledEvents.length, 1)
  assert.equal(settledEvents[0].deniedPermissionCount, 1)
  assert.deepEqual(settledEvents[0].tokens, { input: 40, output: 5, total: 45 })
  assert.deepEqual(settledEvents[0].toolKindCounts, { read: 1, other: 1, execute: 1, search: 1 })
  const listed = await provider.listRuns('parent-1')
  const row = listed.history.find(item => item.runId === res.value.runId)
  assert.deepEqual(row.tokens, { input: 40, output: 5, total: 45 })
  assert.deepEqual(row.toolKindCounts, { read: 1, other: 1, execute: 1, search: 1 })
})

test('T4/1a: toolKindCounts.other > 0 raises a settlement warning, while other === 0 or absent stays silent', async t => {
  const { provider, clients, agent } = setup(t)
  const dispatch = () => provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'work' })
  const waitOf = runId => provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 2 } })

  // other derived from the raw toolCalls fold (unknown kind also folds to other).
  const res1 = await dispatch()
  await nextTick()
  clients[0].finish('done', { toolCalls: [{ kind: 'read' }, { kind: 'other' }] }, 'end_turn', null)
  const w1 = await waitOf(res1.value.runId)
  assert.equal(w1.value.status, 'completed')
  assert.equal(w1.value.toolKindCounts.other, 1)
  assert.ok(w1.value.warnings.some(w => w.includes('kind=other')), 'kind=other tool calls must raise a settlement warning')
  assert.ok(w1.value.warnings.some(w => w.includes('1 次 kind=other') && w.includes('toolKindCounts.other')), 'warning carries the count and the audit pointer')
  assert.ok(w1.value.warnings.some(w => w.includes('session/request_permission')), 'warning explains why the host cannot block them')

  // client-supplied toolKindCounts with other > 1 reports that exact count.
  const res2 = await dispatch()
  await nextTick()
  clients[1].finish('done', { toolKindCounts: { other: 2, read: 1 } }, 'end_turn', null)
  const w2 = await waitOf(res2.value.runId)
  assert.equal(w2.value.status, 'completed')
  assert.equal(w2.value.toolKindCounts.other, 2)
  assert.ok(w2.value.warnings.some(w => w.includes('2 次 kind=other')), 'warning must report the merged other count')

  // other === 0: no warning, toolKindCounts still carried.
  const res3 = await dispatch()
  await nextTick()
  clients[2].finish('done', { toolKindCounts: { other: 0, read: 1 } }, 'end_turn', null)
  const w3 = await waitOf(res3.value.runId)
  assert.equal(w3.value.status, 'completed')
  assert.equal(w3.value.toolKindCounts.other, 0)
  assert.equal(w3.value.warnings.some(w => w.includes('kind=other')), false, 'other === 0 must not warn')

  // other absent entirely: no warning.
  const res4 = await dispatch()
  await nextTick()
  clients[3].finish('done', { toolCalls: [{ kind: 'read' }] }, 'end_turn', null)
  const w4 = await waitOf(res4.value.runId)
  assert.equal(w4.value.status, 'completed')
  assert.deepEqual(w4.value.toolKindCounts, { read: 1 })
  assert.equal(w4.value.warnings.some(w => w.includes('kind=other')), false, 'missing other must not warn')
})

test('E3: AGY_FORBIDDEN_TOOL is preserved across startup/runtime/recovery, blocks continue, and never fails over', async t => {
  const { isFailoverError } = await import('../plugin/lib/model-router.js')
  assert.equal(isFailoverError({ code: 'AGY_FORBIDDEN_TOOL', message: '' }), false)
  assert.equal(isFailoverError({ code: 'AGY_CANCELED', message: '' }), false)

  // Startup catch preserves AGY_FORBIDDEN_TOOL instead of AGY_START_FAILED.
  const forbiddenErr = Object.assign(new Error('agy 调用了禁用编排工具（invoke_subagent），已立即终止子进程'), { code: 'AGY_FORBIDDEN_TOOL' })
  const startup = setup(t, { clientBehavior: { setModelError: forbiddenErr } })
  const sr = await startup.provider.dispatchAgy({
    agent: startup.agent, role: 'dev', mode: 'dev', roleCfg: { model: 'gemini-test-high' }, args: {}, promptText: 'x',
  })
  assert.equal(sr.isError, true)
  assert.equal(sr.error.info.code, 'AGY_FORBIDDEN_TOOL')
  assert.equal(isFailoverError(sr), false)
  assert.equal(startup.store.records.get(sr.runId).errorCode, 'AGY_FORBIDDEN_TOOL')

  // Runtime prompt failure preserves AGY_FORBIDDEN_TOOL and refuses continue with clear label.
  const runtime = setup(t)
  const rr = await runtime.provider.dispatchAgy({
    agent: runtime.agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'dev work',
  })
  await nextTick()
  runtime.clients[0].failPrompt(forbiddenErr)
  const rw = await runtime.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: rr.value.runId } })
  assert.equal(rw.value.status, 'failed')
  assert.equal(rw.value.errorCode, 'AGY_FORBIDDEN_TOOL')
  assert.equal(isFailoverError(rw), false)
  assert.equal(runtime.store.records.get(rr.value.runId).errorCode, 'AGY_FORBIDDEN_TOOL')

  const cont = await runtime.provider.handleAgyContinue({
    agent: runtime.agent,
    args: { runId: rr.value.runId, prompt: 'continue after forbidden' },
  })
  assert.equal(cont.isError, true)
  assert.equal(cont.error.info.code, 'AGY_CONTINUE_UNAVAILABLE')
  assert.match(cont.error.message, /禁用编排工具调用/u)

  // Auto-recovery catch preserves AGY_FORBIDDEN_TOOL instead of AGY_TOOL_DENIED.
  let spawnCount = 0
  const firstClient = createFakeClient()
  const rec = setup(t, {
    providerOptions: {
      clientFactory: () => {
        spawnCount++
        if (spawnCount === 1) return firstClient
        return createFakeClient({ setModelError: forbiddenErr })
      },
    },
  })
  const recRun = await rec.provider.dispatchAgy({
    agent: rec.agent, role: 'review', mode: 'review', roleCfg: { model: 'gemini-helium-high' }, args: {}, promptText: 'review',
  })
  await nextTick()
  firstClient.finish('', {
    toolCallCount: 1,
    deniedPermissionCount: 1,
    deniedEvents: [{ kind: 'execute', target: 'find .', reason: 'not allowlisted', category: 'readonly_shell_allowlist', at: 1 }],
  })
  const recW = await rec.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: recRun.value.runId, timeoutSec: 2 } })
  assert.equal(recW.value.status, 'failed')
  assert.equal(recW.value.errorCode, 'AGY_FORBIDDEN_TOOL')
  assert.equal(rec.store.records.get(recRun.value.runId).errorCode, 'AGY_FORBIDDEN_TOOL')
})

test('F2: AGY_FORBIDDEN_TOOL settlement warning uses hard-stop wording when toolKindCounts.other > 0', async t => {
  const { provider, clients, agent } = setup(t)
  const forbiddenErr = Object.assign(new Error('agy 调用了禁用编排工具（invoke_subagent），已立即终止子进程'), { code: 'AGY_FORBIDDEN_TOOL' })
  const dispatch = () => provider.dispatchAgy({ agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'work' })
  const waitOf = runId => provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId, timeoutSec: 2 } })

  // Explicit toolKindCounts.other === 2 with AGY_FORBIDDEN_TOOL.
  const r1 = await dispatch()
  await nextTick()
  clients[0].state.toolKindCounts = { other: 2, read: 1 }
  clients[0].failPrompt(forbiddenErr)
  const w1 = await waitOf(r1.value.runId)
  assert.equal(w1.value.status, 'failed')
  assert.equal(w1.value.errorCode, 'AGY_FORBIDDEN_TOOL')
  assert.ok(
    w1.value.warnings.some(w => w.includes('2 次 kind=other') && w.includes('已命中禁用编排工具黑名单并强制终止子进程') && w.includes('AGY_FORBIDDEN_TOOL') && w.includes('toolKindCounts.other')),
    `expected hard-stop warning, got: ${JSON.stringify(w1.value.warnings)}`,
  )
  assert.equal(w1.value.warnings.some(w => w.includes('主机无法拦截')), false)

  // Folded toolCalls yielding other === 1 with AGY_FORBIDDEN_TOOL.
  const r2 = await dispatch()
  await nextTick()
  clients[1].state.toolCalls = [{ kind: 'other' }]
  clients[1].failPrompt(forbiddenErr)
  const w2 = await waitOf(r2.value.runId)
  assert.equal(w2.value.errorCode, 'AGY_FORBIDDEN_TOOL')
  assert.ok(w2.value.warnings.some(w => w.includes('1 次 kind=other') && w.includes('已命中禁用编排工具黑名单并强制终止子进程')))
  assert.equal(w2.value.warnings.some(w => w.includes('主机无法拦截')), false)

  // AGY_FORBIDDEN_TOOL with other === 0 stays silent on kind=other warning.
  const r3 = await dispatch()
  await nextTick()
  clients[2].state.toolKindCounts = { other: 0, read: 1 }
  clients[2].failPrompt(forbiddenErr)
  const w3 = await waitOf(r3.value.runId)
  assert.equal(w3.value.errorCode, 'AGY_FORBIDDEN_TOOL')
  assert.equal(w3.value.warnings.some(w => w.includes('kind=other')), false)

  // Non-AGY_FORBIDDEN_TOOL failure with other > 0 preserves original warning text.
  const r4 = await dispatch()
  await nextTick()
  clients[3].state.toolKindCounts = { other: 1 }
  clients[3].failPrompt(new Error('ordinary runtime failure'))
  const w4 = await waitOf(r4.value.runId)
  assert.equal(w4.value.status, 'failed')
  assert.notEqual(w4.value.errorCode, 'AGY_FORBIDDEN_TOOL')
  assert.ok(w4.value.warnings.some(w => w.includes('1 次 kind=other') && w.includes('主机无法拦截') && w.includes('session/request_permission')))
  assert.equal(w4.value.warnings.some(w => w.includes('已命中禁用编排工具黑名单并强制终止子进程')), false)
})

test('E5: extractAgyStructuredOutput and createAgyProvider repair isolated backslashes only when repairJson is injected', async t => {
  const { repairIsolatedBackslashesInJson } = await import('../plugin/lib/design-output.js')
  const broken = '```json\n{"pattern":"\\d+"}\n```'

  // Without injection: fail-closed.
  const withoutFn = extractAgyStructuredOutput(broken)
  assert.equal(withoutFn.ok, false)

  // Throwing repairJson: fail-closed without leaking exception.
  const throwingFn = extractAgyStructuredOutput(broken, {
    repairJson: () => { throw new Error('repair exploded') },
  })
  assert.equal(throwingFn.ok, false)

  // With injection: repairs isolated backslash.
  const withFn = extractAgyStructuredOutput(broken, { repairJson: repairIsolatedBackslashesInJson })
  assert.equal(withFn.ok, true)
  assert.equal(withFn.repairedBackslashes, true)
  assert.equal(withFn.value.pattern, '\\d+')

  // Provider without repairJson keeps structured.ok === false.
  const plain = setup(t)
  const r1 = await plain.provider.dispatchAgy({ agent: plain.agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  plain.clients[0].finish(broken)
  const w1 = await plain.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r1.value.runId } })
  assert.equal(w1.value.structured.ok, false)

  // Provider with repairJson injected repairs and marks repairedBackslashes: true.
  const repaired = setup(t, { providerOptions: { repairJson: repairIsolatedBackslashesInJson } })
  const r2 = await repaired.provider.dispatchAgy({ agent: repaired.agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x' })
  await nextTick()
  repaired.clients[0].finish(broken)
  const w2 = await repaired.provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: r2.value.runId } })
  assert.equal(w2.value.structured.ok, true)
  assert.equal(w2.value.structured.repairedBackslashes, true)
  assert.equal(w2.value.structured.value.pattern, '\\d+')
})

test('P3-2: dispatchAgy and createAgySubagentProvider honor startup abort signal without killing running processes', async t => {
  // 1. Pre-aborted signal: zero reserve, zero clientFactory, zero handle.
  {
    const { store, clients, provider, agent } = setup(t)
    const controller = new AbortController()
    controller.abort()
    const res = await provider.dispatchAgy({
      agent, role: 'dev', mode: 'dev', roleCfg: {}, args: {}, promptText: 'x', signal: controller.signal,
    })
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'AGY_CANCELED')
    assert.equal(store.records.size, 0)
    assert.equal(clients.length, 0)
    assert.equal(provider.listActiveHandles().length, 0)
  }

  // 2. Abort during startup (hanging start()): returns AGY_CANCELED, marks canceled, disposes client, no handle leak.
  {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-agy-p32-'))
    t.after(() => rmSync(ws, { recursive: true, force: true }))
    const store = createFakeStore()
    const clients = []
    const provider = createAgyProvider({
      getStore: () => store,
      agyBin: 'agy-test',
      clientFactory: () => {
        const client = createFakeClient({ cancelSettles: false })
        client.start = async () => {
          client.calls.start++
          return new Promise(() => {})
        }
        clients.push(client)
        return client
      },
      permissionPolicyFor: ({ role }) => () => ({ action: 'allow', reason: String(role) }),
      makeToolError,
      makeJsonToolResult,
      resolveWorkspaceCwd: () => ({ ok: true, cwd: ws }),
      roleModelOf: roleCfg => roleCfg?.model || 'default-agy-model',
      reviewRoles: new Set(['review', 'designReview', 'standaloneReview']),
      overflowDir: join(ws, 'overflow'),
    })
    const agent = { session: { id: 'parent-1', header: { cwd: ws } } }
    const controller = new AbortController()
    const pending = provider.dispatchAgy({
      agent, role: 'dev', mode: 'dev', roleCfg: { totalTimeoutSec: 60 }, args: {}, promptText: 'x', signal: controller.signal,
    })
    await nextTick()
    assert.equal(clients.length, 1)
    assert.equal(provider.listActiveHandles().length, 1)
    controller.abort()
    const res = await pending
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'AGY_CANCELED')
    assert.equal(store.records.get(res.runId).status, 'canceled')
    assert.equal(provider.listActiveHandles().length, 0)
    assert.equal(clients[0].calls.cancel, 1)
    assert.equal(clients[0].calls.dispose, 1)
  }

  // 3. Abort AFTER startup succeeds: must NOT cancel or kill the background run.
  {
    const { store, clients, provider, agent } = setup(t)
    const controller = new AbortController()
    const res = await provider.dispatchAgy({
      agent, role: 'dev', mode: 'dev', roleCfg: { totalTimeoutSec: 60 }, args: {}, promptText: 'run', signal: controller.signal,
    })
    assert.equal(res.isError, false)
    assert.equal(provider.listActiveHandles().length, 1)
    controller.abort()
    assert.equal(clients[0].calls.cancel, 0)
    assert.equal(store.records.get(res.value.runId).status, 'running')
    await nextTick()
    clients[0].finish('done')
    const waited = await provider.handleAgyWait({ parentSessionId: 'parent-1', args: { runId: res.value.runId, timeoutSec: 5 } })
    assert.equal(waited.value.status, 'completed')
  }

  // 4. createAgySubagentProvider forwards signal to dispatchAgy.
  {
    const { createAgySubagentProvider } = await import('../plugin/lib/agy/subagent-provider.js')
    const store = createFakeStore()
    let spawned = 0
    const clients = []
    const ws = mkdtempSync(join(tmpdir(), 'dsh-agy-p32-facade-'))
    t.after(() => rmSync(ws, { recursive: true, force: true }))
    const facade = createAgySubagentProvider({
      getStore: () => store,
      now: Date.now,
      agyBin: 'agy-test',
      clientFactory: () => {
        spawned++
        const client = createFakeClient()
        clients.push(client)
        return client
      },
      roleConfigFor: () => ({ provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 60 }),
    })
    const agent = { session: { id: 'parent-1', header: { cwd: ws } } }
    const preAborted = new AbortController()
    preAborted.abort()
    const canceled = await facade.dispatch(
      agent, 'review', { provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 60 }, { prompt: 'review this' }, preAborted.signal,
    )
    assert.equal(canceled.isError, true)
    assert.equal(canceled.error.info.code, 'AGY_CANCELED')
    assert.equal(store.records.size, 0)
    assert.equal(spawned, 0)

    const live = new AbortController()
    const ok = await facade.dispatch(
      agent, 'review', { provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 60 }, { prompt: 'review this' }, live.signal,
    )
    assert.equal(ok.isError, false)
    live.abort()
    assert.equal(clients[0].calls.cancel, 0)
    await nextTick()
    clients[0].finish('ok')
    const waited = await facade.wait(agent, { runId: ok.value.runId, timeoutSec: 5 })
    assert.equal(waited.value.status, 'completed')
  }
})
