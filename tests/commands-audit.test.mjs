import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createStateStore } from '../plugin/state-store.js'
import { createPureService, AUDIT_TARGET_BYTES } from '../plugin/pure-service.js'
import { apply as applyCommands, COMMAND_NAME_RE, MAX_RESULT_BYTES } from '../plugin/commands.js'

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

test('commands register legal names, set recordInput=false on all three, and enforce JSON envelopes', async () => {
  const registered = new Map()
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['commands', { register: def => { registered.set(def.name, def); return () => registered.delete(def.name) } }],
    ['subagents', { listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }] }],
  ])
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('pureService', createPureService(ctx, {
    listAgyModels: () => ({ available: true, models: ['gemini-helium-high'], error: null }),
  }))
  applyCommands(ctx)

  assert.deepEqual([...registered.keys()].sort(), ['pure-audit', 'pure-config', 'pure-models'])
  for (const [cmdName, def] of registered) {
    assert.match(cmdName, COMMAND_NAME_RE)
    assert.equal(def.recordInput, false, `${cmdName} must set recordInput: false`)
  }

  // pure-config get
  const cfgRes = await registered.get('pure-config').execute(null, JSON.stringify({ schemaVersion: 1, op: 'get' }))
  const cfgParsed = JSON.parse(cfgRes.text)
  assert.equal(cfgParsed.schemaVersion, 1)
  assert.equal(cfgParsed.ok, true)
  assert.equal(cfgParsed.data.roles.dev.runner, 'dsh_subagent')

  // pure-config invalid version rejected
  const badRes = await registered.get('pure-config').execute(null, JSON.stringify({ schemaVersion: 99, op: 'get' }))
  assert.equal(JSON.parse(badRes.text).ok, false)

  // pure-models separates DSH authorized models and Antigravity CLI models
  const mdlRes = await registered.get('pure-models').execute(null, '')
  const mdlParsed = JSON.parse(mdlRes.text)
  assert.equal(mdlParsed.ok, true)
  assert.equal(mdlParsed.data.dshAuthorized[0].model, 'deepseek-flash')
  assert.deepEqual(mdlParsed.data.easyagyCli.models, ['gemini-helium-high'])
})

test('pure-audit aggregates from ctx.tokenMeter + child sessions, marks heuristic breakdown, omits raw text, and stays <=4 KiB', async () => {
  const registered = new Map()
  const storage = createMemoryStorage()
  const SECRET_PROMPT = 'SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK'
  const SECRET_OUTPUT = 'SUPER_SECRET_TOOL_OUTPUT_DO_NOT_LEAK'

  const childSession = {
    id: 'child-dev-1',
    events: [
      { type: 'tool/call', id: 'c1', name: 'edit', timestamp: 100, arguments: { content: SECRET_PROMPT } },
      { type: 'tool/result', id: 'c1', name: 'edit', timestamp: 250, isError: false, content: [{ type: 'text', text: SECRET_OUTPUT }] },
    ],
  }
  const mainSession = {
    id: 'main-sess-1',
    events: [
      { type: 'turn/end', turn: 1, reason: 'stop' }, // deliberately no usage on turn/end
      { type: 'tool/call', id: 'm1', name: 'read', timestamp: 10, arguments: { file_path: SECRET_PROMPT } },
      { type: 'tool/result', id: 'm1', name: 'read', timestamp: 60, isError: false, content: [{ type: 'text', text: SECRET_OUTPUT }] },
    ],
  }

  const tokenMeter = {
    tokenUsage: sess => sess.id === 'main-sess-1'
      ? { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 300 }
      : { inputTokens: 500, cachedInputTokens: 100, outputTokens: 150 },
    contextBreakdown: () => ({ system: 300, tools: 450, messages: 450 }),
    deriveTurnTokenUsage: () => [{ inputTokens: 1200, outputTokens: 300 }],
  }

  const services = new Map([
    ['storage', storage],
    ['tokenMeter', tokenMeter],
    ['sessions', { get: async id => (id === 'child-dev-1' ? childSession : null) }],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
  ])
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('pureStateStore', store)
  await store.reserveSubagent({ childId: 'child-dev-1', parentSessionId: 'main-sess-1', role: 'dev', allowedTools: ['edit'] })
  await store.updateSubagentStatus('child-dev-1', 'completed')

  services.set('pureService', createPureService(ctx))
  applyCommands(ctx)

  const res = await registered.get('pure-audit').execute({ id: 'main-sess-1', session: mainSession }, '')
  assert.ok(Buffer.byteLength(res.text, 'utf8') <= AUDIT_TARGET_BYTES, 'audit payload should fit within 4 KiB target')
  assert.ok(Buffer.byteLength(res.text, 'utf8') <= MAX_RESULT_BYTES)
  assert.ok(!res.text.includes(SECRET_PROMPT), 'audit must never leak raw prompt/args')
  assert.ok(!res.text.includes(SECRET_OUTPUT), 'audit must never leak raw tool output')

  const parsed = JSON.parse(res.text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.data.tokenSource, 'ctx.tokenMeter')
  assert.equal(parsed.data.tokenUsage.inputTokens, 1200)
  assert.equal(parsed.data.contextBreakdown.isHeuristicEstimate, true)
  assert.equal(parsed.data.mainTools.totalCalls, 1)
  assert.equal(parsed.data.mainTools.totalDurationMs, 50)
  assert.equal(parsed.data.byRole.dev.runs, 1)
  assert.equal(parsed.data.byRole.dev.toolCalls, 1)
  assert.equal(parsed.data.byRole.dev.toolDurationMs, 150)
  assert.equal(parsed.data.byRole.dev.inputTokens, 500)
})
