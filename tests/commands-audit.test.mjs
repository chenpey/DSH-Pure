import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createStateStore } from '../plugin/state-store.js'
import { createEasyDevService, AUDIT_TARGET_BYTES } from '../plugin/easydev-service.js'
import { apply as applyCommands, COMMAND_NAME_RE, MAX_INPUT_BYTES, MAX_RESULT_BYTES } from '../plugin/commands.js'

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
  services.set('easydevStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('easydevService', createEasyDevService(ctx, {
    listAgyModels: () => ({ available: true, models: ['gemini-helium-high'], error: null }),
  }))
  applyCommands(ctx)

  assert.deepEqual([...registered.keys()].sort(), ['easydev-audit', 'easydev-config', 'easydev-models'])
  for (const [cmdName, def] of registered) {
    assert.match(cmdName, COMMAND_NAME_RE)
    assert.equal(def.recordInput, false, `${cmdName} must set recordInput: false`)
  }

  // easydev-config get
  const cfgRes = await registered.get('easydev-config').execute(null, JSON.stringify({ schemaVersion: 1, op: 'get' }))
  const cfgParsed = JSON.parse(cfgRes.text)
  assert.equal(cfgParsed.schemaVersion, 1)
  assert.equal(cfgParsed.ok, true)
  assert.equal(cfgParsed.data.roles.dev.provider, 'inherit')

  // easydev-config invalid version rejected
  const badRes = await registered.get('easydev-config').execute(null, JSON.stringify({ schemaVersion: 99, op: 'get' }))
  assert.equal(JSON.parse(badRes.text).ok, false)

  // easydev-models separates DSH authorized models and Antigravity CLI models
  const mdlRes = await registered.get('easydev-models').execute(null, '')
  const mdlParsed = JSON.parse(mdlRes.text)
  assert.equal(mdlParsed.ok, true)
  assert.equal(mdlParsed.data.dshAuthorized[0].model, 'deepseek-flash')
  assert.deepEqual(mdlParsed.data.agyStatus.models, ['gemini-helium-high'])
  assert.deepEqual(mdlParsed.data.agyCatalog, [
    { provider: 'agy', providerName: 'Antigravity (agy)', model: 'gemini-helium-high', modelName: 'gemini-helium-high' },
  ])
  assert.ok(!mdlParsed.data.dshCatalog.some(entry => entry.provider === 'agy'), 'agy models must not mix into dshCatalog')
  // `refresh` must be a boolean, same contract as `models/list`.
  const badRefresh = JSON.parse((await registered.get('easydev-models').execute(null, JSON.stringify({ schemaVersion: 1, op: 'list', refresh: 'yes' }))).text)
  assert.equal(badRefresh.ok, false)
  assert.match(badRefresh.error, /refresh/u)
})

test('easydev-audit aggregates from ctx.tokenMeter + child sessions, marks heuristic breakdown, omits raw text, and stays <=4 KiB', async () => {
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
  services.set('easydevStateStore', store)
  await store.reserveSubagent({ childId: 'child-dev-1', parentSessionId: 'main-sess-1', role: 'dev', allowedTools: ['edit'] })
  await store.updateSubagentStatus('child-dev-1', 'completed')

  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)

  const res = await registered.get('easydev-audit').execute({ id: 'main-sess-1', session: mainSession }, '')
  assert.ok(Buffer.byteLength(res.text, 'utf8') <= AUDIT_TARGET_BYTES, 'audit payload should fit within 4 KiB target')
  assert.ok(Buffer.byteLength(res.text, 'utf8') <= MAX_RESULT_BYTES)
  assert.ok(!res.text.includes(SECRET_PROMPT), 'audit must never leak raw prompt/args')
  assert.ok(!res.text.includes(SECRET_OUTPUT), 'audit must never leak raw tool output')

  const parsed = JSON.parse(res.text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.data.tokenSource, 'ctx.tokenMeter')
  assert.equal(parsed.data.tokenUsage.inputTokens, 1200)
  // The breakdown is a heuristic estimate and says so in the rendered note; no
  // unrendered boolean flag is shipped alongside it.
  assert.match(parsed.data.contextBreakdown.estimationNote, /Heuristic estimate/u)
  assert.equal(Object.hasOwn(parsed.data.contextBreakdown, 'isHeuristicEstimate'), false)
  // Only panel-rendered fields travel: no timestamp, no per-tool or per-status detail.
  assert.equal(Object.hasOwn(parsed.data, 'generatedAt'), false)
  assert.equal(Object.hasOwn(parsed.data, 'turnTotals'), false)
  assert.equal(Object.hasOwn(parsed.data.mainTools, 'byTool'), false)
  assert.equal(Object.hasOwn(parsed.data.byRole.dev, 'active'), false)
  assert.equal(parsed.data.mainTools.totalCalls, 1)
  assert.equal(parsed.data.mainTools.totalDurationMs, 50)
  assert.equal(parsed.data.byRole.dev.runs, 1)
  // Circuit-breaker counters were removed with liveness-governor: no audit bucket may carry them.
  assert.equal(Object.hasOwn(parsed.data.byRole.dev, 'tripped'), false)
  assert.equal(Object.hasOwn(parsed.data.byRole.dev, 'modelSteps'), false)
  assert.equal(parsed.data.byRole.dev.toolCalls, 1)
  assert.equal(parsed.data.byRole.dev.toolDurationMs, 150)
  assert.equal(parsed.data.byRole.dev.inputTokens, 500)
  assert.equal(parsed.data.byRole.dev.cachedInputTokens, 100)
  assert.equal(parsed.data.byRole.dev.cacheWriteTokens, 0)
  assert.equal(parsed.data.byRole.dev.outputTokens, 150)
  // Delegation summary reports the delegated runner/model and the missing
  // pairing review (the dev child has no completed review sibling). This record
  // was reserved without a model, so it reports null rather than a guess.
  assert.deepEqual(parsed.data.delegations, [{
    id: 'child-dev-1',
    role: 'dev',
    provider: 'dsh_subagent',
    model: null,
    status: 'completed',
  }])
  assert.equal(parsed.data.hasDevWithoutReview, true)
})

test('easydev-audit child role stats fall back both inputTokens and outputTokens to turnTotals when tokenUsage is absent', async () => {
  const storage = createMemoryStorage()
  const childSession = { id: 'child-turn-only', events: [{ type: 'turn/end', turn: 1 }] }
  const mainSession = { id: 'main-turn-only', events: [] }
  const tokenMeter = {
    tokenUsage: () => null,
    deriveTurnTokenUsage: events => (events.length > 0
      ? [{ inputTokens: 320, outputTokens: 80 }, { inputTokens: 180, outputTokens: 45 }]
      : []),
  }
  const services = new Map([
    ['storage', storage],
    ['tokenMeter', tokenMeter],
    ['sessions', { get: async id => (id === 'child-turn-only' ? childSession : (id === 'main-turn-only' ? mainSession : null)) }],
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
  services.set('easydevStateStore', store)
  await store.reserveSubagent({ childId: 'child-turn-only', parentSessionId: 'main-turn-only', role: 'dev', allowedTools: ['edit'] })
  await store.updateSubagentStatus('child-turn-only', 'completed')

  const audit = await createEasyDevService(ctx).getAudit('main-turn-only')
  assert.equal(audit.byRole.dev.inputTokens, 500)
  assert.equal(audit.byRole.dev.outputTokens, 125)
  assert.equal(audit.byRole.dev.cachedInputTokens, 0)
  assert.equal(audit.byRole.dev.cacheWriteTokens, 0)
})

test('easydev-config save rejects null/malformed payloads and surfaces persisted=false without configEditor', async () => {
  const registered = new Map()
  const services = new Map([
    ['storage', createMemoryStorage()],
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
  services.set('easydevStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)

  const saveCmd = registered.get('easydev-config')
  const nullRes = JSON.parse((await saveCmd.execute(null, JSON.stringify({ schemaVersion: 1, op: 'save', config: null }))).text)
  assert.equal(nullRes.ok, false)

  const arrRes = JSON.parse((await saveCmd.execute(null, JSON.stringify({ schemaVersion: 1, op: 'save', config: [] }))).text)
  assert.equal(arrRes.ok, false)

  const okRes = JSON.parse((await saveCmd.execute(null, JSON.stringify({
    schemaVersion: 1,
    op: 'save',
    config: DEFAULT_CONFIG,
  }))).text)
  assert.equal(okRes.ok, true)
  assert.equal(okRes.data.persisted, false)
})

test('easydev-audit reports wallDurationMs and missingSessions when child session is unavailable', async () => {
  const registered = new Map()
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['sessions', { get: async () => null }],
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
  services.set('easydevStateStore', store)
  await store.reserveSubagent({ childId: 'child-missing-1', parentSessionId: 'main-2', role: 'scout', allowedTools: ['read'] })
  await store.updateSubagentStatus('child-missing-1', 'completed')

  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)

  const res = JSON.parse((await registered.get('easydev-audit').execute({ id: 'main-2', session: { id: 'main-2', events: [] } }, '')).text)
  assert.equal(res.ok, true)
  assert.equal(res.data.byRole.scout.runs, 1)
  assert.equal(res.data.byRole.scout.missingSessions, 1)
  assert.equal(typeof res.data.byRole.scout.wallDurationMs, 'number')
})


test('easydev-audit handles missing session without invoking tokenMeter and marks mainSessionMissing', async () => {
  const registered = new Map()
  let tokenMeterCalls = 0
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
    ['tokenMeter', {
      tokenUsage() { tokenMeterCalls++; throw new Error('tokenUsage must not be called without a session') },
      contextBreakdown() { tokenMeterCalls++; throw new Error('contextBreakdown must not be called without a session') },
      deriveTurnTokenUsage() { return [] },
    }],
  ])
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {}, effect() {}, logger: { warn() {} },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('easydevStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)

  const res = JSON.parse((await registered.get('easydev-audit').execute(null, '')).text)
  assert.equal(res.ok, true)
  assert.equal(tokenMeterCalls, 0)
  assert.equal(res.data.mainSessionMissing, true)
  assert.equal(res.data.tokenSource, 'unavailable')
})

test('easydev-config save rejects incomplete/unknown config and reports persisted=true when configEditor persists', async () => {
  const registered = new Map()
  const edits = []
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['configEditor', { edit: async (id, val) => edits.push({ id, val }) }],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
  ])
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {}, effect() {}, logger: { warn() {} },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('easydevStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)
  const saveCmd = registered.get('easydev-config')
  const call = async config => JSON.parse((await saveCmd.execute(null, JSON.stringify({ schemaVersion: 1, op: 'save', config }))).text)

  const incomplete = await call({ roles: DEFAULT_CONFIG.roles })
  assert.equal(incomplete.ok, false)
  assert.match(incomplete.error, /complete config/)
  assert.equal(edits.length, 0)

  const unknownTop = await call({ ...DEFAULT_CONFIG, extra: true })
  assert.equal(unknownTop.ok, false)
  assert.match(unknownTop.error, /unknown top-level field "extra"/)
  assert.equal(edits.length, 0)

  const unknownRole = await call({ ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles, developer: { ...DEFAULT_CONFIG.roles.dev } } })
  assert.equal(unknownRole.ok, false)
  assert.match(unknownRole.error, /unknown role "developer"/)
  assert.equal(edits.length, 0)

  // The retired circuit-breaker budget block is rejected, not silently migrated.
  const retiredBudgets = await call({ ...DEFAULT_CONFIG, budgets: { dev: { maxModelSteps: 5 } } })
  assert.equal(retiredBudgets.ok, false)
  assert.match(retiredBudgets.error, /unknown top-level field "budgets"/)
  assert.equal(edits.length, 0)

  const ok = await call(DEFAULT_CONFIG)
  assert.equal(ok.ok, true)
  assert.equal(ok.data.persisted, true)
  assert.equal(edits.length, 1)
})

test('easydev-models marks catalog fallback source while allowlist validation stays fail-closed', async () => {
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['modelCatalog', { list: async () => [{ provider: 'p', model: 'm' }] }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = createEasyDevService(ctx, { listAgyModels: () => ({ available: true, models: [], error: null }) })
  const listed = await svc.listModels()
  assert.equal(listed.dshAuthorizedSource, 'catalog_fallback')
  assert.equal(listed.dshAuthorized.length, 1)
  const check = await svc.validateDshModelAllowlist('p', 'm')
  assert.equal(check.ok, false, 'catalog fallback must never authorize subagent models')
})


test('easydev-models returns the full model catalog without truncating and bounds agy CLI errors', async () => {
  const longName = 'x'.repeat(60)
  const catalogGroups = [{
    id: 'magpie',
    name: 'Magpie',
    models: Array.from({ length: 600 }, (_, i) => ({
      id: `model-${i}-${longName}`,
      name: `Model ${i} ${'名'.repeat(20)}`,
    })),
  }]
  const firstRoute = { provider: 'magpie', model: `model-0-${longName}` }
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['subagentModelSelection', { allowedRoutes: () => [firstRoute] }],
    ['modelController', { catalog: async () => ({ groups: catalogGroups }) }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = createEasyDevService(ctx, {
    listAgyModels: () => ({ available: false, models: [], error: 'E'.repeat(5000) }),
  })

  const listed = await svc.listModels()
  assert.equal(listed.dshCatalog.length, 600, 'models/list must not silently drop catalog entries')
  assert.equal(listed.dshCatalogTruncated, undefined)
  assert.deepEqual(listed.dshAuthorized, [{ provider: 'magpie', model: firstRoute.model, label: undefined }])
  assert.equal(listed.agyStatus.error.length, 1025, 'agy CLI error text is bounded to 1024 chars + ellipsis')
  assert.ok(listed.agyStatus.error.endsWith('…'))

  // A rejecting listAgyModels provider must degrade to agyStatus.available=false instead of failing models/list.
  const svcErr = createEasyDevService(ctx, {
    listAgyModels: async () => { throw new Error('agy binary crashed') },
  })
  const degraded = await svcErr.listModels()
  assert.equal(degraded.agyStatus.available, false)
  assert.match(degraded.agyStatus.error, /agy binary crashed/u)
  assert.equal(degraded.dshCatalog.length, 600)

  // Direct parser coverage against real `agy models` output format plus header/bullet edge cases.
  const { parseAgyModelsOutput } = await import('../plugin/lib/model-catalog.js')
  const realAgyOutput = [
    'gemini-4-neon-high            Gemini Neon (High)',
    'gemini-4-neon-xhigh           Gemini Neon (XHigh)',
    'gemini-4-neon-medium          Gemini Neon (Medium)',
    'gemini-4-neon-low             Gemini Neon (Low)',
    'gemini-4-carbon-medium        Gemini Carbon (Medium)',
    'gemini-4-carbon-high          Gemini Carbon (High)',
    'gemini-4-carbon-low           Gemini Carbon (Low)',
    'gemini-helium-high            Gemini Helium (High)',
    'gemini-helium-xhigh           Gemini Helium (XHigh)',
    'gemini-helium-medium          Gemini Helium (Medium)',
    'gemini-helium-low             Gemini Helium (Low)',
    'gemini-4-hydrogen-high        Gemini Hydrogen (High)',
    'gemini-4-hydrogen-xhigh       Gemini Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium      Gemini Hydrogen (Medium)',
    'gemini-4-hydrogen-low         Gemini Hydrogen (Low)',
    'gemini-pro-orchestrator-neon  Orchestrator (Neon)',
    'gemini-pro-orchestrator       Orchestrator (Carbon)',
    'claude-opus-5-5-low           Claude Opus 5.5 (Low)',
    'claude-opus-5-5-medium        Claude Opus 5.5 (Medium)',
    'claude-opus-5-5-high          Claude Opus 5.5 (High)',
    'claude-sonnet-5-5-low         Claude Sonnet 5.5 (Low)',
    'claude-sonnet-5-5-medium      Claude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-high        Claude Sonnet 5.5 (High)',
  ].join('\n')
  const parsedReal = parseAgyModelsOutput(realAgyOutput)
  assert.equal(parsedReal.length, 23)
  assert.equal(parsedReal[0], 'gemini-4-neon-high')
  assert.equal(parsedReal.at(-1), 'claude-sonnet-5-5-high')

  const parsedEdges = parseAgyModelsOutput([
    'Available models:',
    'Models   Description',
    'Name     Tier',
    '---',
    '* gemini-helium-high   (default)',
    '- opendesign/kimi-k3.2-flash',
    'gemini-x@1.6.2',
    'model-x',
    '1. ignore bare index',
    'Fetching available models...',
    'Loading catalog…',
    'Usage: agy models',
  ].join('\n'))
  assert.deepEqual(parsedEdges, ['gemini-helium-high', 'opendesign/kimi-k3.2-flash', 'gemini-x@1.6.2', 'model-x'])

  // parseAgyModelEntries preserves the display label (second column) and falls back cleanly.
  const { parseAgyModelEntries } = await import('../plugin/lib/model-catalog.js')
  assert.deepEqual(
    parseAgyModelEntries('gemini-4-neon-high\tGemini Neon (High)\nmodel-x\nmodel-x\tDuplicate'),
    [
      { model: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { model: 'model-x', label: '' },
    ],
  )
  assert.deepEqual(parseAgyModelsOutput('gemini-4-neon-high\tGemini Neon (High)'), parseAgyModelEntries('gemini-4-neon-high\tGemini Neon (High)').map(e => e.model))

  // Live probe labels feed agyCatalog.modelName while agyStatus stays a slug list.
  const labeled = createEasyDevService(ctx, {
    listAgyModels: () => ({
      available: true,
      models: ['gemini-4-neon-high', 'bare-slug'],
      entries: [{ model: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }, { model: 'bare-slug', label: '' }],
      error: null,
    }),
  })
  const labeledList = await labeled.listModels()
  assert.deepEqual(labeledList.agyStatus.models, ['gemini-4-neon-high', 'bare-slug'])
  assert.deepEqual(labeledList.agyCatalog.map(e => e.modelName), ['Gemini Neon (High)', 'bare-slug'])
  assert.ok(labeledList.agyCatalog.every(e => e.provider === 'agy' && e.providerName === 'Antigravity (agy)'))
  assert.ok(!('pureagyCli' in labeledList))
})

test('commands enforce the 32 KiB hard cap with a structured error envelope', async () => {
  const registered = new Map()
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
  ])
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {}, effect() {}, logger: { warn() {} },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('easydevStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)
  const svc = services.get('easydevConfig')
  const huge = {
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      dev: { ...DEFAULT_CONFIG.roles.dev, model: 'm'.repeat(40 * 1024) },
    },
  }
  await svc.update(huge, { persist: false })
  const res = JSON.parse((await registered.get('easydev-config').execute(null, JSON.stringify({ schemaVersion: 1, op: 'get' }))).text)
  assert.equal(res.ok, false)
  assert.match(res.error, /hard cap/)
  assert.ok(Buffer.byteLength(JSON.stringify(res)) < MAX_RESULT_BYTES)
})

test('commands expose the DSH rc.5 handler(invocation) contract alongside the envelope text', async () => {
  const registered = new Map()
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('easydevStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)

  for (const [name, def] of registered) {
    assert.equal(typeof def.handler, 'function', `${name} must provide handler(invocation)`)
    assert.equal(def.recordInput, false)
  }
  const agent = { id: 'sess-handler', session: { id: 'sess-handler', events: [] } }
  const ok = await registered.get('easydev-config').handler({
    commandId: 'cmd-1',
    agent,
    rawInput: JSON.stringify({ schemaVersion: 1, op: 'get' }),
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(ok.kind, 'success')
  assert.equal(JSON.parse(ok.text).ok, true)

  const bad = await registered.get('easydev-config').handler({
    commandId: 'cmd-2',
    agent,
    rawInput: '{not json',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(bad.kind, 'error')
  assert.equal(JSON.parse(bad.text).ok, false)
  assert.equal(typeof bad.text, 'string')
})

test('easydev-models uses DSH rc.5 subagentModelSelection.allowedRoutes and fail-closes when disabled', async () => {
  let routes = [{ provider: 'deepseek-official', model: 'deepseek-flash' }]
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['subagentModelSelection', { allowedRoutes: () => routes }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = createEasyDevService(ctx, { listAgyModels: () => ({ available: true, models: ['agy-m'], error: null }) })

  const listed = await svc.listModels()
  assert.equal(listed.dshAuthorizedSource, 'allowlist')
  assert.deepEqual(listed.dshAuthorized, [{ provider: 'deepseek-official', model: 'deepseek-flash', label: undefined }])
  assert.equal((await svc.validateDshModelAllowlist('deepseek-official', 'deepseek-flash')).ok, true)
  assert.equal((await svc.validateDshModelAllowlist('deepseek-official', 'other-model')).ok, false)

  // Disabled selection returns undefined -> explicit model selection must fail closed.
  routes = undefined
  assert.equal((await svc.validateDshModelAllowlist('deepseek-official', 'deepseek-flash')).ok, false)
})

test('easydev-models mirrors official subagent model options from modelController.catalog and the live allowlist', async () => {
  let routes = [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214' }]
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['subagentModelSelection', {
      allowedRoutes: () => routes,
      defaultRoute: () => ({ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash' }),
    }],
    ['modelController', {
      catalog: async () => ({
        groups: [
          { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }] },
          {
            id: 'magpie',
            name: 'Magpie',
            models: [
              {
                id: 'opendesign/deepseek-v4.1-flash-1214',
                name: 'DeepSeek V4.1 Flash 1214',
                reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
              },
              { id: 'opendesign/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' },
            ],
          },
        ],
      }),
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = createEasyDevService(ctx, { listAgyModels: () => ({ available: true, models: [], error: null }) })

  const listed = await svc.listModels()
  assert.equal(listed.dshSelectionEnabled, true)
  assert.deepEqual(listed.dshDefaultRoute, { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash' })
  assert.equal(listed.dshCatalogSource, 'modelController')
  assert.deepEqual(listed.dshCatalog, [
    { provider: 'deepseek-account', providerName: 'DeepSeek Account', model: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' },
    {
      provider: 'magpie',
      providerName: 'Magpie',
      model: 'opendesign/deepseek-v4.1-flash-1214',
      modelName: 'DeepSeek V4.1 Flash 1214',
      reasoningEfforts: [{ id: 'high', name: 'High' }],
      defaultReasoningEffort: 'high',
    },
    { provider: 'magpie', providerName: 'Magpie', model: 'opendesign/kimi-k3.2-flash', modelName: 'Kimi K3.2 Flash' },
  ])
  assert.deepEqual(listed.dshAuthorized, [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', label: undefined }])

  // Turning the official switch off keeps the catalog visible but authorizes nothing.
  routes = undefined
  const disabled = await svc.listModels()
  assert.equal(disabled.dshSelectionEnabled, false)
  assert.equal(disabled.dshAuthorized.length, 0)
  assert.equal(disabled.dshCatalog.length, 3)
})

test('easydev-models falls back to the llm registry when modelController.catalog is unavailable', async () => {
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['modelController', { catalog: async () => { throw new Error('boom') } }],
    ['llm', {
      listProviders: () => [{ id: 'magpie', name: 'Magpie' }],
      listModels: async provider => {
        assert.equal(provider, 'magpie')
        return [{ id: 'opendesign/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' }]
      },
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }),
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = createEasyDevService(ctx, { listAgyModels: () => ({ available: true, models: [], error: null }) })

  const listed = await svc.listModels()
  assert.equal(listed.dshCatalogSource, 'llm')
  assert.deepEqual(listed.dshCatalog, [{
    provider: 'magpie',
    providerName: 'Magpie',
    model: 'opendesign/kimi-k3.2-flash',
    modelName: 'Kimi K3.2 Flash',
    reasoningEfforts: [{ id: 'low', name: 'Low' }],
  }])
})

test('easydev-models caches agy models for 30s and deduplicates concurrent refreshes', async () => {
  let calls = 0
  let clock = 1_000_000
  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  const services = new Map([['storage', createMemoryStorage()]])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = createEasyDevService(ctx, {
    now: () => clock,
    agyModelsTtlMs: 30_000,
    listAgyModels: async () => {
      calls++
      if (calls === 1) await firstGate
      return { available: true, models: [`agy-${calls}`], error: null }
    },
  })

  const p1 = svc.listModels()
  const p2 = svc.listModels()
  releaseFirst()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(calls, 1, 'concurrent listModels calls must share one agy models process')
  assert.deepEqual(r1.agyStatus.models, ['agy-1'])
  assert.deepEqual(r2.agyStatus.models, ['agy-1'])

  // Within the TTL, no new subprocess.
  clock += 10_000
  const r3 = await svc.listModels()
  assert.equal(calls, 1)
  assert.deepEqual(r3.agyStatus.models, ['agy-1'])

  // After the TTL, refresh once.
  clock += 25_000
  const r4 = await svc.listModels()
  assert.equal(calls, 2)
  assert.deepEqual(r4.agyStatus.models, ['agy-2'])
})

test('easydev-models retries after an unavailable agy result instead of caching the failure', async () => {
  let calls = 0
  const services = new Map([['storage', createMemoryStorage()]])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = createEasyDevService(ctx, {
    now: () => 1_000_000,
    agyModelsTtlMs: 30_000,
    listAgyModels: async () => {
      calls++
      return calls === 1
        ? { available: false, models: [], error: 'agy models timed out' }
        : { available: true, models: ['agy-ready'], error: null }
    },
  })

  const failed = await svc.listModels()
  assert.equal(failed.agyStatus.available, false)
  const refreshed = await svc.listModels()
  assert.equal(calls, 2, 'an unavailable result must not be cached for the TTL')
  assert.equal(refreshed.agyStatus.available, true)
  assert.deepEqual(refreshed.agyStatus.models, ['agy-ready'])
  const cached = await svc.listModels()
  assert.equal(calls, 2, 'a successful result is cached for the TTL')
  assert.deepEqual(cached.agyStatus.models, ['agy-ready'])
})

test('easydev-models persists agy models to disk, skips the probe across instances, and re-probes on refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-agy-'))
  const cachePath = join(dir, 'cache', 'easydev', 'agy-models.json')
  const ctxFor = () => {
    const services = new Map([['storage', createMemoryStorage()]])
    return { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  }
  const makeService = ({ now, calls }) => {
    const ctx = ctxFor()
    applyConfig(ctx, DEFAULT_CONFIG)
    return createEasyDevService(ctx, {
      now,
      agyModelsTtlMs: 30_000,
      agyModelsCachePath: cachePath,
      listAgyModels: async () => {
        calls.n++
        return { available: true, models: [`agy-${calls.n}`], error: null }
      },
    })
  }
  try {
    const calls = { n: 0 }
    let clock = 2_000_000
    const first = makeService({ now: () => clock, calls })
    const probed = await first.listModels()
    assert.equal(calls.n, 1)
    assert.deepEqual(probed.agyStatus.models, ['agy-1'])
    assert.deepEqual(JSON.parse(readFileSync(cachePath, 'utf8')), {
      savedAt: clock,
      models: ['agy-1'],
      entries: [{ model: 'agy-1', label: '' }],
    })

    // A fresh service (new Host process) never spawns agy while the cache exists.
    clock += 31_000
    const second = makeService({ now: () => clock, calls })
    const fromDisk = await second.listModels()
    assert.equal(calls.n, 1, 'disk cache must serve models/list without re-running agy models')
    assert.equal(fromDisk.agyStatus.available, true)
    assert.deepEqual(fromDisk.agyStatus.models, ['agy-1'])

    // Explicit refresh bypasses the cache, re-probes, and rewrites the file.
    const refreshed = await second.listModels({ refresh: true })
    assert.equal(calls.n, 2)
    assert.deepEqual(refreshed.agyStatus.models, ['agy-2'])
    assert.deepEqual(JSON.parse(readFileSync(cachePath, 'utf8')), {
      savedAt: clock,
      models: ['agy-2'],
      entries: [{ model: 'agy-2', label: '' }],
    })

    // The disk cache has no expiry: an ancient savedAt is still served as-is.
    writeFileSync(cachePath, JSON.stringify({
      savedAt: 1,
      models: ['agy-ancient'],
      entries: [{ model: 'agy-ancient', label: '' }],
    }), 'utf8')
    clock += 365 * 24 * 60 * 60 * 1000
    const third = makeService({ now: () => clock, calls })
    const ancient = await third.listModels()
    assert.equal(calls.n, 2, 'only an explicit refresh re-probes; the cache never expires')
    assert.deepEqual(ancient.agyStatus.models, ['agy-ancient'])

    // A corrupt cache file is a cache miss, never an error.
    writeFileSync(cachePath, '{not json', 'utf8')
    clock += 1_000
    const fourth = makeService({ now: () => clock, calls })
    const recovered = await fourth.listModels()
    assert.equal(calls.n, 3)
    assert.deepEqual(recovered.agyStatus.models, ['agy-3'])

    // A hand-edited cache is re-validated: non-slug entries are dropped, dupes collapse.
    writeFileSync(cachePath, JSON.stringify({
      savedAt: clock,
      models: ['agy-3', 'bad slug', 42, 'agy-3'],
      entries: [{ model: 'agy-3', label: 'Agy 3' }],
    }), 'utf8')
    clock += 1_000
    const fifth = makeService({ now: () => clock, calls })
    const sanitized = await fifth.listModels()
    assert.equal(calls.n, 3, 'a valid cache entry must not re-probe')
    assert.deepEqual(sanitized.agyStatus.models, ['agy-3'], 'cached entries are slug-validated and de-duplicated')
    const cappedModels = Array.from({ length: 600 }, (_, i) => `agy-cap-${i}`)
    writeFileSync(cachePath, JSON.stringify({
      savedAt: clock,
      models: cappedModels,
      entries: cappedModels.map(model => ({ model, label: '' })),
    }), 'utf8')
    const capped = await makeService({ now: () => clock, calls }).listModels()
    assert.equal(calls.n, 3)
    assert.equal(capped.agyStatus.models.length, 500, 'cached catalogs are capped on read')
    assert.equal(capped.agyStatus.models[0], 'agy-cap-0')

    // A failed probe never overwrites the cached catalog.
    writeFileSync(cachePath, JSON.stringify({
      savedAt: clock,
      models: ['agy-last-good'],
      entries: [{ model: 'agy-last-good', label: '' }],
    }), 'utf8')
    const broken = createEasyDevService(ctxFor(), {
      now: () => clock,
      agyModelsTtlMs: 30_000,
      agyModelsCachePath: cachePath,
      listAgyModels: async () => ({ available: false, models: [], error: 'agy models timed out' }),
    })
    const degraded = await broken.listModels({ refresh: true })
    assert.equal(degraded.agyStatus.available, false)
    assert.deepEqual(JSON.parse(readFileSync(cachePath, 'utf8')).models, ['agy-last-good'], 'a failed refresh keeps the last good cache')

    // `agyModelsTtlMs: 0` disables caching entirely (no read, no write).
    const cacheless = join(dir, 'cache', 'easydev', 'cacheless.json')
    const noCache = createEasyDevService(ctxFor(), {
      now: () => clock,
      agyModelsTtlMs: 0,
      agyModelsCachePath: cacheless,
      listAgyModels: async () => ({ available: true, models: ['agy-fresh'], error: null }),
    })
    assert.deepEqual((await noCache.listModels()).agyStatus.models, ['agy-fresh'])
    assert.equal(existsSync(cacheless), false, 'agyModelsTtlMs: 0 must not persist a cache file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('easydev-audit reads DSH SessionEvent shapes, sessionProjections usage, and cold sessions via sessionQuery', async () => {
  const registered = new Map()
  const storage = createMemoryStorage()
  const mainEvents = [
    { type: 'tool/call', seq: 0, time: 10, data: { callId: 'c1', name: 'edit', arguments: '{"secret":"DO_NOT_LEAK"}' } },
    { type: 'tool/result', seq: 1, time: 60, data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'DO_NOT_LEAK' }] } } },
  ]
  const childEvents = [
    { type: 'tool/call', seq: 0, time: 100, data: { callId: 'cc1', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 1, time: 140, data: { message: { toolCallId: 'cc1', isError: false, content: [] } } },
  ]
  const mainSession = {
    id: 'main-rc5',
    snapshotEvents: () => mainEvents,
    readonlyView: () => ({}),
  }
  const projections = {
    getProjections(session, keys) {
      assert.deepEqual([...keys].sort(), ['contextBreakdown', 'tokenUsage'])
      return {
        values: {
          tokenUsage: { uncachedInputTokens: 1000, cacheReadTokens: 200, cacheWriteTokens: 50, outputTokens: 300 },
          contextBreakdown: { systemTokens: 100, toolsTokens: 200, messageTokens: 300 },
        },
      }
    },
  }
  const services = new Map([
    ['storage', storage],
    ['sessionProjections', projections],
    ['sessions', { get: id => (id === 'main-rc5' ? mainSession : undefined) }],
    ['sessionQuery', {
      observeSession: async id => (id === 'cold-child'
        ? {
            events: childEvents,
            header: { id },
            projections: {
              values: {
                tokenUsage: { uncachedInputTokens: 400, cacheReadTokens: 250, cacheWriteTokens: 50, outputTokens: 100 },
              },
            },
          }
        : null),
    }],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('easydevStateStore', store)
  await store.reserveSubagent({ childId: 'cold-child', parentSessionId: 'main-rc5', role: 'dev', allowedTools: ['read'] })
  await store.updateSubagentStatus('cold-child', 'completed')
  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)

  const res = await registered.get('easydev-audit').handler({
    commandId: 'audit-1',
    agent: { id: 'main-rc5', session: mainSession },
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
  const parsed = JSON.parse(res.text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.data.tokenSource, 'ctx.sessionProjections')
  assert.equal(parsed.data.tokenUsage.inputTokens, 1000)
  assert.equal(parsed.data.tokenUsage.cachedInputTokens, 200)
  assert.equal(parsed.data.tokenUsage.outputTokens, 300)
  assert.equal(parsed.data.contextBreakdown.systemTokens, 100)
  assert.equal(parsed.data.mainTools.totalCalls, 1)
  assert.equal(parsed.data.mainTools.totalDurationMs, 50)
  assert.equal(parsed.data.byRole.dev.toolCalls, 1)
  assert.equal(parsed.data.byRole.dev.inputTokens, 400)
  assert.equal(parsed.data.byRole.dev.cachedInputTokens, 250)
  assert.equal(parsed.data.byRole.dev.cacheWriteTokens, 50)
  assert.equal(parsed.data.byRole.dev.outputTokens, 100)
  assert.equal(parsed.data.byRole.dev.missingSessions, 0, 'cold child must be read through sessionQuery')
  assert.ok(!res.text.includes('DO_NOT_LEAK'))
})

test('easydev-audit reads cold child observations with bounded concurrency and releases every lease', async () => {
  let active = 0
  let maxActive = 0
  const disposed = []
  const mainSession = { id: 'main-conc', snapshotEvents: () => [], readonlyView: () => ({}) }
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['sessions', { get: async id => (id === 'main-conc' ? mainSession : undefined) }],
    ['sessionQuery', {
      observeSession: async id => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 5))
        active--
        const index = Number(String(id).split('-').pop())
        const events = [
          { type: 'tool/call', seq: 0, time: 10, data: { callId: `c-${id}`, name: 'read' } },
          { type: 'tool/result', seq: 1, time: 30, data: { message: { toolCallId: `c-${id}` } } },
        ]
        const observation = { header: { id }, events }
        if (Number.isInteger(index) && index % 2 === 1) observation.dispose = () => disposed.push(id)
        else observation[Symbol.dispose] = () => disposed.push(id)
        return observation
      },
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  const store = createStateStore(ctx, { activeHandles: new Map() })
  services.set('easydevStateStore', store)
  for (let i = 0; i < 8; i++) {
    const childId = `child-conc-${i}`
    await store.reserveSubagent({ childId, parentSessionId: 'main-conc', role: 'dev', allowedTools: ['read'] })
    await store.updateSubagentStatus(childId, 'completed')
  }

  const svc = createEasyDevService(ctx)
  const audit = await svc.getAudit('main-conc')
  assert.equal(audit.byRole.dev.runs, 8)
  assert.equal(audit.byRole.dev.missingSessions, 0)
  assert.equal(audit.byRole.dev.toolCalls, 8)
  assert.equal(audit.byRole.dev.toolDurationMs, 160)
  assert.ok(maxActive <= 4, `cold child reads must be bounded to 4 concurrent observations, saw ${maxActive}`)
  assert.ok(maxActive >= 2, `cold child reads must run in parallel, saw ${maxActive}`)
  assert.equal(disposed.length, 8, 'each cold child observation lease must be released')
  assert.deepEqual(
    [...disposed].sort(),
    Array.from({ length: 8 }, (_, i) => `child-conc-${i}`).sort(),
  )

  // The main-session cold observation (string target) is released too.
  const coldAudit = await svc.getAudit('main-cold')
  assert.equal(coldAudit.mainSessionMissing, false)
  assert.equal(disposed.filter(id => id === 'main-cold').length, 1)
})

test('optional service lookup uses ctx.get and never touches uninjected Cordis properties', async () => {
  const services = new Map([['storage', createMemoryStorage()]])
  // Mimic Cordis' throwing property access for services not listed in inject.
  const target = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  const ctx = new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop in obj) return Reflect.get(obj, prop, receiver)
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })

  const svc = createEasyDevService(ctx, { listAgyModels: () => ({ available: false, models: [], error: 'not installed' }) })
  const models = await svc.listModels()
  assert.equal(models.dshAuthorizedSource, 'unavailable', 'missing optional modelCatalog must resolve to unavailable')
  assert.equal((await svc.validateDshModelAllowlist('p', 'm')).ok, false)

  const store = createStateStore(ctx)
  await store.reserveSubagent({ childId: 'c-proxy', parentSessionId: 'p', role: 'scout', allowedTools: ['read'] })
  assert.equal((await store.getSubagent('c-proxy')).status, 'active')
  assert.ok(Array.isArray(await store.listSubagentsByParent('p')))
})

test('easydev-audit reports delegation rows newest-first and clears hasDevWithoutReview only after a completed review', async () => {
  const registered = new Map()
  const storage = createMemoryStorage()
  const services = new Map([
    ['storage', storage],
    ['sessions', { get: async () => null }],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  let clock = 1_000_000
  const store = createStateStore(ctx, { activeHandles: new Map(), now: () => clock })
  services.set('easydevStateStore', store)

  await store.reserveSubagent({
    childId: 'child-dev-1',
    parentSessionId: 'main-del',
    role: 'dev',
    provider: 'dsh_subagent',
    model: 'deepseek-official/deepseek-flash',
    allowedTools: ['edit'],
  })
  await store.updateSubagentStatus('child-dev-1', 'completed')
  clock += 1000
  await store.reserveAgyRun({
    runId: 'agy-design-1',
    runDir: '/tmp/easydev-audit-design',
    parentSessionId: 'main-del',
    role: 'design',
    model: 'design-x-high',
  })
  await store.updateAgyRun('agy-design-1', { status: 'running' })

  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)
  const runAudit = async () => JSON.parse(
    (await registered.get('easydev-audit').execute({ id: 'main-del', session: { id: 'main-del', events: [] } }, '')).text,
  )

  const before = await runAudit()
  assert.equal(before.ok, true)
  assert.deepEqual(before.data.delegations, [
    { id: 'agy-design-1', role: 'design', provider: 'agy', model: 'design-x-high', status: 'running' },
    { id: 'child-dev-1', role: 'dev', provider: 'dsh_subagent', model: 'deepseek-official/deepseek-flash', status: 'completed' },
  ])
  assert.equal(before.data.hasDevWithoutReview, true, 'dev/design without a completed review must be flagged')
  // The pre-existing pureagy statistics are unchanged by the delegation summary.
  assert.equal(before.data.agy.total, 1)
  assert.equal(before.data.agy.running, 1)

  // An in-flight review does not close the pairing gap...
  clock += 1000
  await store.reserveSubagent({
    childId: 'child-review-1',
    parentSessionId: 'main-del',
    role: 'designReview',
    provider: 'agy',
    model: 'review-a-high',
    allowedTools: ['read'],
  })
  const inFlight = await runAudit()
  assert.equal(inFlight.data.hasDevWithoutReview, true, 'only a completed review closes the pairing gap')

  // ...a completed one does.
  await store.updateSubagentStatus('child-review-1', 'completed')
  const after = await runAudit()
  assert.equal(after.data.hasDevWithoutReview, false)
  assert.equal(after.data.delegations[0].id, 'child-review-1')
})

test('hasDevWithoutReview pairs the newest non-aborted dev/design delegation with a later stage-matched completed review', async () => {
  const auditFor = async (childRecords, pureagyRecords = []) => {
    const services = new Map([
      ['easydevStateStore', {
        listSubagentsByParent: async () => childRecords,
        listAgyRunsByParent: async () => pureagyRecords,
      }],
      ['sessions', { get: async () => ({ id: 'main-pair', events: [] }) }],
    ])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    return createEasyDevService(ctx).getAudit('main-pair')
  }
  const child = (childId, role, status, createdAt) => ({ childId, role, status, createdAt })
  const run = (runId, role, status, createdAt) => ({ runId, role, status, createdAt })

  // An aborted dispatch (failed/rolled-back start) produced no work to review.
  const abortedOnly = await auditFor([child('c-aborted', 'dev', 'aborted', 100)])
  assert.equal(abortedOnly.hasDevWithoutReview, false, 'aborted dev delegations never require a review')
  assert.equal(abortedOnly.delegations.length, 1, 'aborted rows still appear in the delegation summary')
  assert.equal(abortedOnly.delegations[0].status, 'aborted')

  // A completed review closes the gap only when it is not older than the newest dev.
  const earlyReview = await auditFor([
    child('c-dev', 'dev', 'completed', 100),
    child('c-review', 'review', 'completed', 50),
  ])
  assert.equal(earlyReview.hasDevWithoutReview, true, 'a review older than the newest dev delegation does not cover it')

  const devReview = await auditFor([
    child('c-dev', 'dev', 'completed', 100),
    child('c-review', 'review', 'completed', 200),
  ])
  assert.equal(devReview.hasDevWithoutReview, false)

  const sameTime = await auditFor([
    child('c-dev', 'dev', 'completed', 100),
    child('c-review', 'review', 'completed', 100),
  ])
  assert.equal(sameTime.hasDevWithoutReview, false, 'createdAt ties cover the delegation (>=)')

  const failedReview = await auditFor([
    child('c-dev', 'dev', 'completed', 100),
    child('c-review', 'review', 'failed', 200),
  ])
  assert.equal(failedReview.hasDevWithoutReview, true, 'only a completed review covers a delegation')

  // Stage pairing: `review` pairs with dev only, `designReview` with design only.
  const designWithDevReview = await auditFor(
    [child('c-review', 'review', 'completed', 200)],
    [run('agy-design', 'design', 'completed', 100)],
  )
  assert.equal(designWithDevReview.hasDevWithoutReview, true, 'a dev-stage review does not cover a design delegation')

  const designWithDesignReview = await auditFor(
    [child('c-design-review', 'designReview', 'completed', 200)],
    [run('agy-design', 'design', 'completed', 100)],
  )
  assert.equal(designWithDesignReview.hasDevWithoutReview, false)

  const devWithDesignReview = await auditFor(
    [child('c-dev', 'dev', 'completed', 100), child('c-design-review', 'designReview', 'completed', 200)],
  )
  assert.equal(devWithDesignReview.hasDevWithoutReview, true, 'a design-stage review does not cover a dev delegation')

  // standaloneReview covers both dev and design.
  const standaloneOverDev = await auditFor([
    child('c-dev', 'dev', 'completed', 100),
    child('c-standalone', 'standaloneReview', 'completed', 200),
  ])
  assert.equal(standaloneOverDev.hasDevWithoutReview, false, 'standaloneReview covers dev')
  const standaloneOverDesign = await auditFor(
    [child('c-standalone', 'standaloneReview', 'completed', 200)],
    [run('agy-design', 'design', 'completed', 100)],
  )
  assert.equal(standaloneOverDesign.hasDevWithoutReview, false, 'standaloneReview covers design')

  // The newest dev/design record decides; an aborted record never becomes the newest.
  const newestWins = await auditFor(
    [child('c-dev', 'dev', 'completed', 100), child('c-review', 'review', 'completed', 200)],
    [run('agy-design-new', 'design', 'running', 300)],
  )
  assert.equal(newestWins.hasDevWithoutReview, true, 'a dev review older than the newest design delegation does not cover it')

  const abortedNewest = await auditFor(
    [child('c-dev', 'dev', 'completed', 100), child('c-review', 'review', 'completed', 200)],
    [run('agy-design-aborted', 'design', 'aborted', 300)],
  )
  assert.equal(abortedNewest.hasDevWithoutReview, false, 'an aborted design run is ignored when picking the newest delegation')

  // Undated records: a missing delegation createdAt counts as -Infinity and a
  // missing review createdAt counts as 0, so an undated completed review covers it.
  const undated = await auditFor([
    { childId: 'c-dev-undated', role: 'dev', status: 'completed' },
    { childId: 'c-review-undated', role: 'review', status: 'completed' },
  ])
  assert.equal(undated.hasDevWithoutReview, false)

  // No dev/design record at all -> nothing to pair.
  const reviewsOnly = await auditFor([child('c-review', 'review', 'completed', 10)])
  assert.equal(reviewsOnly.hasDevWithoutReview, false, 'review-only sessions need no pairing')

  // createdAt ties: every delegation tied at the newest createdAt must be
  // covered, so the flag never depends on record order.
  const tiedOneCovered = await auditFor(
    [child('c-dev-tied', 'dev', 'completed', 100), child('c-review', 'review', 'completed', 200)],
    [run('agy-design-tied', 'design', 'completed', 100)],
  )
  assert.equal(tiedOneCovered.hasDevWithoutReview, true, 'a covered dev tie does not excuse the uncovered design tie')

  const tiedOneCoveredReversed = await auditFor([
    { childId: 'agy-design-tied', role: 'design', provider: 'agy', status: 'completed', createdAt: 100 },
    child('c-review', 'review', 'completed', 200),
    child('c-dev-tied', 'dev', 'completed', 100),
  ])
  assert.equal(tiedOneCoveredReversed.hasDevWithoutReview, true, 'the uncovered tie is flagged in either record order')

  const tiedBothCovered = await auditFor(
    [
      child('c-dev-tied', 'dev', 'completed', 100),
      child('c-review', 'review', 'completed', 200),
      child('c-design-review', 'designReview', 'completed', 200),
    ],
    [run('agy-design-tied', 'design', 'completed', 100)],
  )
  assert.equal(tiedBothCovered.hasDevWithoutReview, false, 'both tied delegations covered -> no gap')

  const tiedSameStage = await auditFor([
    child('c-dev-a', 'dev', 'completed', 100),
    child('c-dev-b', 'dev', 'completed', 100),
    child('c-review', 'review', 'completed', 200),
  ])
  assert.equal(tiedSameStage.hasDevWithoutReview, false, 'one completed dev review covers both tied dev delegations')

  // A failed/canceled/timed_out pureagy design run produced no design to review,
  // matching pureagy_wait which only asks for a review on a completed design run.
  for (const status of ['failed', 'canceled', 'timed_out']) {
    const designDeadRun = await auditFor(
      [child('c-dev', 'dev', 'completed', 100), child('c-review', 'review', 'completed', 200)],
      [run(`agy-design-${status}`, 'design', status, 300)],
    )
    assert.equal(designDeadRun.hasDevWithoutReview, false, `a ${status} pureagy design run must not require a review`)
    assert.equal(designDeadRun.delegations[0].status, status, 'the dead design run still appears in the delegation summary')
  }

  // `dev` failures are kept: partial edits may already exist and still need review.
  const failedDev = await auditFor([child('c-dev-failed', 'dev', 'failed', 100)])
  assert.equal(failedDev.hasDevWithoutReview, true, 'a failed dev delegation still needs a review')

  // Only pureagy design runs get that exemption; a failed dsh_subagent design
  // delegation still counts.
  const failedSubagentDesign = await auditFor([
    { childId: 'c-design-failed', role: 'design', provider: 'dsh_subagent', status: 'failed', createdAt: 100 },
  ])
  assert.equal(failedSubagentDesign.hasDevWithoutReview, true, 'the exemption is scoped to pureagy design runs')
})

test('easydev-audit ignores failed/canceled pureagy design runs stored in the real state store', async () => {
  const registered = new Map()
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['sessions', { get: async () => null }],
    ['commands', { register: def => { registered.set(def.name, def); return () => {} } }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  let clock = 2_000_000
  const store = createStateStore(ctx, { activeHandles: new Map(), now: () => clock })
  services.set('easydevStateStore', store)

  await store.reserveSubagent({
    childId: 'child-dev-1',
    parentSessionId: 'main-design-dead',
    role: 'dev',
    provider: 'dsh_subagent',
    model: 'deepseek-official/deepseek-flash',
    allowedTools: ['edit'],
  })
  await store.updateSubagentStatus('child-dev-1', 'completed')
  clock += 1000
  await store.reserveSubagent({
    childId: 'child-review-1',
    parentSessionId: 'main-design-dead',
    role: 'review',
    provider: 'dsh_subagent',
    model: 'deepseek-official/deepseek-flash',
    allowedTools: ['read'],
  })
  await store.updateSubagentStatus('child-review-1', 'completed')
  clock += 1000
  await store.reserveAgyRun({
    runId: 'agy-design-dead',
    runDir: '/tmp/easydev-audit-dead-design',
    parentSessionId: 'main-design-dead',
    role: 'design',
    model: 'design-x-high',
  })
  await store.updateAgyRun('agy-design-dead', { status: 'failed' })

  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)
  const audit = JSON.parse(
    (await registered.get('easydev-audit').execute({ id: 'main-design-dead', session: { id: 'main-design-dead', events: [] } }, '')).text,
  )
  assert.equal(audit.ok, true)
  assert.equal(audit.data.delegations[0].id, 'agy-design-dead', 'the newest record still heads the delegation summary')
  assert.equal(audit.data.delegations[0].status, 'failed')
  assert.equal(audit.data.hasDevWithoutReview, false, 'a failed pureagy design run does not open a pairing gap')

  // Flipping the same run to `completed` (a real design to review) reopens it.
  await store.updateAgyRun('agy-design-dead', { status: 'completed' })
  const reviewed = JSON.parse(
    (await registered.get('easydev-audit').execute({ id: 'main-design-dead', session: { id: 'main-design-dead', events: [] } }, '')).text,
  )
  assert.equal(reviewed.data.hasDevWithoutReview, true, 'a completed design run with only a dev review still needs a design review')
})

test('easydev-audit caps delegation rows at 12, sorts undated records last, and trims detail before aggregate stats', async () => {
  const auditFor = async ({ childRecords, pureagyRecords, mainEvents = [] }) => {
    const services = new Map([
      ['easydevStateStore', {
        listSubagentsByParent: async () => childRecords,
        listAgyRunsByParent: async () => pureagyRecords,
      }],
      ['sessions', { get: async () => ({ id: 'main-cap', events: mainEvents }) }],
    ])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    return createEasyDevService(ctx).getAudit('main-cap')
  }

  // 16 dated runs + 1 undated record: the cap keeps the 12 newest, so the
  // undated record (which sorts last) never displaces a dated one.
  const datedRuns = Array.from({ length: 16 }, (_, i) => ({
    runId: `agy-${i}`,
    role: 'review',
    provider: 'agy',
    model: `review-${i}-high`,
    status: 'completed',
    createdAt: 5_000 + i * 10,
  }))
  const capped = await auditFor({
    childRecords: [{ childId: 'child-undated', role: 'scout', status: 'active' }],
    pureagyRecords: datedRuns,
  })
  assert.equal(capped.delegations.length, 12)
  assert.equal(capped.delegations[0].id, 'agy-15', 'newest createdAt first')
  assert.equal(capped.delegations[11].id, 'agy-4')
  assert.equal(capped.delegations.some(row => row.id === 'child-undated'), false)
  for (const row of capped.delegations) {
    assert.deepEqual(Object.keys(row).sort(), ['id', 'model', 'provider', 'role', 'status'])
  }
  assert.equal(capped.hasDevWithoutReview, false, 'review-only sessions need no pairing')

  // Undated records sort last and missing runner/model fall back by record type.
  const sparse = await auditFor({
    childRecords: [
      { childId: 'child-undated', role: 'scout', status: 'active' },
      { childId: 'child-dated', role: 'dev', status: 'completed', createdAt: 10 },
    ],
    pureagyRecords: [],
  })
  assert.deepEqual(sparse.delegations.map(row => row.id), ['child-dated', 'child-undated'])
  assert.equal(sparse.delegations[0].provider, 'dsh_subagent')
  assert.equal(sparse.delegations[0].model, null)
  assert.equal(sparse.delegations[1].model, null)
  assert.equal(sparse.hasDevWithoutReview, true)

  // Oversized payload: the delegation rows are the only detail block, so they are
  // dropped first (and flagged); the aggregate role/tool stats that the panel
  // renders survive and still fit the 4 KiB target.
  const paddedRole = 'r'.repeat(40)
  const untrimmed = await auditFor({
    childRecords: Array.from({ length: 8 }, (_, i) => ({
      childId: `child-${i}`,
      role: `role-${i}-${paddedRole}`,
      provider: 'dsh_subagent',
      model: 'inherit',
      status: 'completed',
      createdAt: 1_000 + i,
    })),
    pureagyRecords: datedRuns.slice(0, 6),
  })
  assert.equal(untrimmed.delegations.length, 12, 'within budget the delegation rows are kept')
  assert.equal(untrimmed.delegationsTruncated, undefined)

  const trimmed = await auditFor({
    childRecords: Array.from({ length: 14 }, (_, i) => ({
      childId: `child-${i}`,
      role: `role-${i}-${paddedRole}`,
      provider: 'dsh_subagent',
      model: 'inherit',
      status: 'completed',
      createdAt: 1_000 + i,
    })),
    pureagyRecords: datedRuns.slice(0, 6),
  })
  assert.equal(trimmed.delegations.length, 0, 'delegation rows are the first detail trimmed')
  assert.equal(trimmed.delegationsTruncated, true)
  assert.equal(Object.keys(trimmed.byRole).length, 14, 'aggregate role stats survive detail trimming')
  assert.equal(trimmed.mainTools.totalCalls, 0)
  assert.equal(trimmed.hasDevWithoutReview, false, 'the pairing flag is computed before trimming')
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed), 'utf8') <= AUDIT_TARGET_BYTES)
})

test('subagentModelSelection.allowedRoutes takes priority over legacy subagents shims (including when disabled)', async () => {
  let shimCalls = 0
  const makeCtx = allowedRoutesImpl => {
    const services = new Map([
      ['subagentModelSelection', { allowedRoutes: allowedRoutesImpl }],
      ['subagents', {
        listAuthorizedModels: async () => {
          shimCalls += 1
          return [{ provider: 'shim', model: 'overly-broad' }]
        },
      }],
    ])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    // Stub the agy probe: this case only asserts the DSH allowlist, and a real
    // `agy models` run would spawn a ~4s network probe against the user's cache.
    return createEasyDevService(ctx, { listAgyModels: async () => ({ available: true, models: ['agy-stub'], error: null }) })
  }

  const svcEnabled = makeCtx(() => [{ provider: 'official', model: 'only-authorized' }])
  const models = await svcEnabled.listModels()
  assert.equal(models.dshAuthorizedSource, 'allowlist')
  assert.equal(models.dshSelectionEnabled, true)
  assert.deepEqual(models.dshAuthorized.map(m => `${m.provider}/${m.model}`), ['official/only-authorized'])
  assert.equal((await svcEnabled.validateDshModelAllowlist('shim', 'overly-broad')).ok, false)
  assert.equal((await svcEnabled.validateDshModelAllowlist('official', 'only-authorized')).ok, true)

  // When official selection is disabled (`allowedRoutes() === undefined`), the shim must stay masked.
  const svcDisabled = makeCtx(() => undefined)
  const disabledModels = await svcDisabled.listModels()
  assert.equal(disabledModels.dshAuthorizedSource, 'allowlist')
  assert.equal(disabledModels.dshSelectionEnabled, false)
  assert.deepEqual(disabledModels.dshAuthorized, [])
  assert.equal((await svcDisabled.validateDshModelAllowlist('shim', 'overly-broad')).ok, false)
  assert.equal(shimCalls, 0, 'legacy subagents shim must never be consulted when subagentModelSelection is present')
})

test('commands enforce MAX_INPUT_BYTES UTF-8 byte cap before JSON.parse with structured schemaVersion:1 envelope', async () => {
  const registered = new Map()
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['commands', { register: def => { registered.set(def.name, def); return () => registered.delete(def.name) } }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('easydevStateStore', createStateStore(ctx))
  services.set('easydevService', createEasyDevService(ctx))
  applyCommands(ctx)

  const cmd = registered.get('easydev-config')
  // Exactly MAX_INPUT_BYTES UTF-8 (multi-byte CJK padding inside valid JSON) is accepted.
  const baseObj = '{"schemaVersion":1,"op":"get","pad":""}'
  const baseBytes = Buffer.byteLength(baseObj, 'utf8')
  const cjkCount = Math.floor((MAX_INPUT_BYTES - baseBytes) / 3)
  const asciiPad = (MAX_INPUT_BYTES - baseBytes) - cjkCount * 3
  const exactInput = `{"schemaVersion":1,"op":"get","pad":"${'中'.repeat(cjkCount)}${'a'.repeat(asciiPad)}"}`
  assert.equal(Buffer.byteLength(exactInput, 'utf8'), MAX_INPUT_BYTES)
  const okRes = JSON.parse((await cmd.execute(null, exactInput)).text)
  assert.equal(okRes.schemaVersion, 1)
  assert.equal(okRes.ok, true)

  // MAX_INPUT_BYTES + 1 byte (even invalid JSON, via multi-byte UTF-8 whose char length < MAX_INPUT_BYTES) is rejected pre-parse.
  const overMultibyte = '中'.repeat(Math.floor(MAX_INPUT_BYTES / 3) + 1)
  assert.ok(overMultibyte.length < MAX_INPUT_BYTES, 'char length is below cap while UTF-8 byte length exceeds cap')
  assert.ok(Buffer.byteLength(overMultibyte, 'utf8') > MAX_INPUT_BYTES)
  const badRes = JSON.parse((await cmd.execute(null, overMultibyte)).text)
  assert.equal(badRes.schemaVersion, 1)
  assert.equal(badRes.ok, false)
  assert.match(badRes.error, new RegExp(`exceeded ${MAX_INPUT_BYTES} bytes`))
})

test('easydev-models keeps agy model labels across a disk-cache round trip and ignores caches without entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-agy-label-'))
  const cachePath = join(dir, 'cache', 'easydev', 'agy-models.json')
  const ctxFor = () => {
    const services = new Map([['storage', createMemoryStorage()]])
    return { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  }
  const makeService = ({ now, listAgyModels }) => {
    const ctx = ctxFor()
    applyConfig(ctx, DEFAULT_CONFIG)
    return createEasyDevService(ctx, { now, agyModelsTtlMs: 30_000, agyModelsCachePath: cachePath, listAgyModels })
  }
  try {
    const entries = [{ model: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }]
    let clock = 3_000_000
    const first = makeService({
      now: () => clock,
      listAgyModels: async () => ({ available: true, models: ['gemini-4-neon-high'], entries, error: null }),
    })
    const live = await first.listModels()
    assert.equal(live.agyCatalog[0].modelName, 'Gemini Neon (High)')
    assert.deepEqual(JSON.parse(readFileSync(cachePath, 'utf8')).entries, entries)

    // A fresh service reads the cache (no agy probe) and still shows the label.
    clock += 31_000
    const fromDisk = await makeService({
      now: () => clock,
      listAgyModels: async () => { throw new Error('must not probe while the cache is valid') },
    }).listModels()
    assert.equal(fromDisk.agyCatalog[0].modelName, 'Gemini Neon (High)')

    // A cache without `entries` is not a valid cache: it is a cache miss and the
    // catalog is re-probed instead of serving bare slugs from a half-shaped file.
    writeFileSync(cachePath, JSON.stringify({ savedAt: clock, models: ['gemini-4-neon-high'] }))
    clock += 31_000
    let reprobes = 0
    const reProbed = await makeService({
      now: () => clock,
      listAgyModels: async () => {
        reprobes += 1
        return { available: true, models: ['gemini-4-neon-high'], entries, error: null }
      },
    }).listModels()
    assert.equal(reprobes, 1, 'a cache file without entries must be treated as a miss')
    assert.equal(reProbed.agyCatalog[0].modelName, 'Gemini Neon (High)')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('easydev-models still returns the catalog when persisting the agy cache fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-agy-badcache-'))
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'not a directory')
  const cachePath = join(blocker, 'easydev', 'agy-models.json')
  const services = new Map([['storage', createMemoryStorage()]])
  const warns = []
  const ctx = {
    get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {},
    logger: { warn: (...args) => warns.push(args.join(' ')) },
  }
  try {
    applyConfig(ctx, DEFAULT_CONFIG)
    const svc = createEasyDevService(ctx, {
      now: () => 5_000_000,
      agyModelsTtlMs: 30_000,
      agyModelsCachePath: cachePath,
      listAgyModels: async () => ({
        available: true,
        models: ['gemini-4-neon-high'],
        entries: [{ model: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }],
        error: null,
      }),
    })
    const listed = await svc.listModels()
    assert.deepEqual(listed.agyStatus.models, ['gemini-4-neon-high'])
    assert.equal(listed.agyCatalog[0].modelName, 'Gemini Neon (High)')
    assert.ok(warns.some(line => line.includes('failed to persist agy models cache')), 'cache failure must stay visible')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
