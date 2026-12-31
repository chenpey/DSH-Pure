import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createStateStore } from '../plugin/state-store.js'
import { createEasyDevService } from '../plugin/easydev-service.js'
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

test('commands register legal names, set recordInput=false on both, and enforce JSON envelopes', async () => {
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

  assert.deepEqual([...registered.keys()].sort(), ['easydev-config', 'easydev-models'])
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
  assert.ok(!('agyCli' in labeledList))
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

test('resolveDshReasoningSupport answers from the authoritative catalog and fails open on fallback sources', async () => {
  const services = new Map([
    ['storage', createMemoryStorage()],
    ['modelController', {
      catalog: async () => ({
        groups: [{
          id: 'magpie',
          name: 'Magpie',
          models: [
            { id: 'opendesign/kimi-k3.2-flash-eco', name: 'Kimi K3.2 Flash Eco' },
            {
              id: 'opendesign/kimi-k3.2-flash',
              name: 'Kimi K3.2 Flash',
              reasoning: {
                efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
                defaultEffort: 'high',
              },
            },
          ],
        }],
      }),
    }],
  ])
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  applyConfig(ctx, DEFAULT_CONFIG)
  // `catalogCacheTtlMs: 0` opts this service instance out of the 30s DSH catalog
  // cache so each source swap below is read fresh.
  const svc = createEasyDevService(ctx, { listAgyModels: () => ({ available: true, models: [], error: null }), catalogCacheTtlMs: 0 })

  // Authoritative catalog entry without any declared effort -> provably "no reasoning efforts".
  assert.deepEqual(
    await svc.resolveDshReasoningSupport({ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash-eco' }),
    { known: true, source: 'catalog', efforts: [], defaultEffort: null },
  )
  assert.deepEqual(
    await svc.resolveDshReasoningSupport({ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash' }),
    { known: true, source: 'catalog', efforts: ['low', 'high'], defaultEffort: 'high' },
  )
  // Parent inheritance and models the catalog does not list are never judged unsupported.
  assert.deepEqual(
    await svc.resolveDshReasoningSupport({ provider: 'inherit', model: 'inherit' }),
    { known: false, source: 'unknown', efforts: [], defaultEffort: null },
  )
  assert.deepEqual(
    await svc.resolveDshReasoningSupport({ provider: 'magpie', model: 'opendesign/not-in-catalog' }),
    { known: false, source: 'unknown', efforts: [], defaultEffort: null },
  )

  // A fallback source (legacy modelCatalog shim) can omit capability data: fail open.
  services.delete('modelController')
  services.set('modelCatalog', { list: async () => [{ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash-eco' }] })
  assert.deepEqual(
    await svc.resolveDshReasoningSupport({ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash-eco' }),
    { known: false, source: 'catalog_fallback', efforts: [], defaultEffort: null },
  )

  // No catalog at all, and a throwing catalog, both stay "unknown" instead of "unsupported".
  services.delete('modelCatalog')
  assert.deepEqual(
    await svc.resolveDshReasoningSupport({ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash-eco' }),
    { known: false, source: 'unknown', efforts: [], defaultEffort: null },
  )
  services.set('modelController', { catalog: async () => { throw new Error('boom') } })
  assert.deepEqual(
    await svc.resolveDshReasoningSupport({ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash-eco' }),
    { known: false, source: 'unknown', efforts: [], defaultEffort: null },
  )
})
