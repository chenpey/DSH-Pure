import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createSettingsRpcHandler,
  SETTINGS_RPC_CHANNEL,
  SETTINGS_REQUEST_MAX_BYTES,
  apply as applySettingsRpc,
} from '../plugin/settings-rpc.js'
import { normalizeEasyDevConfig } from '../plugin/config.js'
import { createModelCatalog, extractContextWindow } from '../plugin/lib/model-catalog.js'
import { listAgyFeeds, registerAgyFeed } from '../plugin/lib/agy/index.js'
import { registerTodoFeed } from '../plugin/lib/todo-feeds.js'

const ownerPeer = { principal: { kind: 'owner' } }
const guestPeer = { principal: { kind: 'guest' } }

function fakeService() {
  let config = normalizeEasyDevConfig({})
  const calls = []
  return {
    calls,
    getConfig() {
      calls.push('getConfig')
      return config
    },
    async saveConfig(next) {
      calls.push('saveConfig')
      config = normalizeEasyDevConfig(next)
      return { ...config, persisted: true }
    },
    async listModels() {
      calls.push('listModels')
      return { dshAuthorizedSource: 'allowlist', dshAuthorized: [], agyStatus: { available: false, models: [], error: null } }
    },
  }
}

test('settings RPC is owner-only and serves config get/save plus model listing', async () => {
  const service = fakeService()
  const handler = createSettingsRpcHandler(service)

  const denied = await handler('config/get', {}, new AbortController().signal, guestPeer)
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'easydev/forbidden')
  assert.equal(service.calls.length, 0, 'non-owner calls must not touch configuration')

  const got = await handler('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(got.ok, true)
  assert.equal(got.value.roles.designReview.provider, 'inherit')
  assert.equal(got.value.roles.review.provider, 'inherit')

  // `routing` is a read-only Host summary in the `config/get` response so the
  // settings card can show what is live now. `config/save` still rejects
  // unknown top-level keys, so clients snapshot only roles/workflow/models and
  // must strip `routing` before saving.
  assert.equal(Object.hasOwn(got.value, 'routing'), true)
  const { routing: _routing, ...roundTrippable } = got.value

  const next = {
    ...roundTrippable,
    roles: {
      ...got.value.roles,
      design: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' },
      designReview: { provider: 'deepseek-official', model: 'review-a', reasoningEffort: 'high' },
      review: { provider: 'deepseek-official', model: 'review-b', reasoningEffort: 'low' },
    },
  }
  const saved = await handler('config/save', { config: next }, new AbortController().signal, ownerPeer)
  assert.equal(saved.ok, true)
  assert.equal(saved.value.persisted, true)
  assert.notEqual(saved.value.roles.designReview.model, saved.value.roles.review.model)
  assert.equal(Object.hasOwn(saved.value, 'budgets'), false)
  assert.equal(saved.value.roles.standaloneReview.provider, 'inherit')
  assert.equal(saved.value.roles.standaloneReview.reasoningEffort, 'inherit')

  // Retired `budgets` payloads and non-inherit agy effort are rejected on write.
  const { persisted: _persisted, ...current } = saved.value
  const withBudgets = await handler('config/save', { config: { ...current, budgets: {} } }, new AbortController().signal, ownerPeer)
  assert.equal(withBudgets.ok, false)
  assert.match(withBudgets.error.message, /unknown top-level field "budgets"/u)
  const badEffort = await handler('config/save', {
    config: { ...current, roles: { ...current.roles, design: { provider: 'agy', model: 'm', reasoningEffort: 'high', totalTimeoutSec: 1200 } } },
  }, new AbortController().signal, ownerPeer)
  assert.equal(badEffort.ok, false)
  assert.match(badEffort.error.message, /reasoningEffort must be "inherit"/u)

  const badSave = await handler('config/save', { config: 'nope' }, new AbortController().signal, ownerPeer)
  assert.equal(badSave.ok, false)
  assert.equal(badSave.error.code, 'easydev/invalid-args')
  const unknownRole = await handler('config/save', { config: { roles: { designer: {} } } }, new AbortController().signal, ownerPeer)
  assert.equal(unknownRole.ok, false)
  assert.match(unknownRole.error.message, /unknown role "designer"/)

  const models = await handler('models/list', {}, new AbortController().signal, ownerPeer)
  assert.equal(models.ok, true)
  assert.equal(models.value.dshAuthorizedSource, 'allowlist')

  const unknownMethod = await handler('config/delete', {}, new AbortController().signal, ownerPeer)
  assert.equal(unknownMethod.ok, false)
  assert.equal(unknownMethod.error.code, 'easydev/unknown-method')
})

test('settings RPC rejects oversized requests/responses and reports handler failures', async () => {
  const service = fakeService()
  const handler = createSettingsRpcHandler(service)
  const huge = { config: { padding: 'x'.repeat(SETTINGS_REQUEST_MAX_BYTES + 10) } }
  const tooBig = await handler('config/save', huge, new AbortController().signal, ownerPeer)
  assert.equal(tooBig.ok, false)
  assert.equal(tooBig.error.code, 'easydev/invalid-args')

  // A large multi-provider model catalog (~100 KiB) passes cleanly over settings RPC.
  const largeCatalog = createSettingsRpcHandler({
    listModels: async () => ({ dshCatalog: 'm'.repeat(100 * 1024) }),
  })
  const okLarge = await largeCatalog('models/list', {}, new AbortController().signal, ownerPeer)
  assert.equal(okLarge.ok, true)

  const noisy = createSettingsRpcHandler({
    getConfig: () => ({ data: 'y'.repeat(520 * 1024) }),
  })
  const tooLarge = await noisy('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(tooLarge.ok, false)
  assert.equal(tooLarge.error.code, 'easydev/response-too-large')

  const failing = createSettingsRpcHandler({
    getConfig() { throw new Error('easydevConfig unavailable') },
  })
  const failed = await failing('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'easydev/request-failed')
  assert.match(failed.error.message, /easydevConfig unavailable/)
})

test('models/list forwards refresh and rejects a non-boolean refresh', async () => {
  const seen = []
  const handler = createSettingsRpcHandler({
    async listModels(options) {
      seen.push(options)
      return { dshAuthorizedSource: 'allowlist', dshAuthorized: [], agyStatus: { available: true, models: [], error: null } }
    },
  })

  const plain = await handler('models/list', {}, new AbortController().signal, ownerPeer)
  assert.equal(plain.ok, true)
  const forced = await handler('models/list', { refresh: true }, new AbortController().signal, ownerPeer)
  assert.equal(forced.ok, true)
  assert.deepEqual(seen, [{ refresh: false }, { refresh: true }])

  const bad = await handler('models/list', { refresh: 'yes' }, new AbortController().signal, ownerPeer)
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'easydev/invalid-args')
  assert.match(bad.error.message, /refresh must be a boolean/u)
})

test('update/check routes to the Host update checker and reuses one bound checker per apply', async () => {
  const seen = []
  const answer = { current: '0.33.1', installed: '', latest: '0.34.0', hasUpdate: true, restartRequired: false, checkedAt: 42 }
  const handler = createSettingsRpcHandler({
    async checkUpdate(options) {
      seen.push(options)
      return answer
    },
  })

  const plain = await handler('update/check', {}, new AbortController().signal, ownerPeer)
  assert.equal(plain.ok, true)
  assert.deepEqual(plain.value, answer, 'the reminder value is returned unchanged')
  const forced = await handler('update/check', { refresh: true }, new AbortController().signal, ownerPeer)
  assert.equal(forced.ok, true)
  assert.deepEqual(seen, [{ refresh: false }, { refresh: true }])

  const bad = await handler('update/check', { refresh: 'yes' }, new AbortController().signal, ownerPeer)
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'easydev/invalid-args')
  assert.match(bad.error.message, /refresh must be a boolean/u)
  assert.equal(seen.length, 2, 'a malformed refresh must be rejected before the checker runs')

  // `apply()` builds exactly one checker and keeps its `check` bound to that
  // instance, so the one-minute cache actually holds across RPC calls.
  const registered = []
  const services = new Map([
    ['connection', { rpc: { handle(channel, handler) { registered.push({ channel, handler }); return () => {} } } }],
  ])
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    inject(names, callback) { callback(ctx) },
    effect() {},
    on() {},
    logger: { warn() {} },
  }
  const fetched = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => {
    fetched.push(String(url))
    return { ok: true, status: 200, async json() { return { name: '@local/easydev', version: '999.0.0' } } }
  }
  try {
    applySettingsRpc(ctx)
    const applied = registered[0].handler
    const first = await applied('update/check', {}, new AbortController().signal, ownerPeer)
    const second = await applied('update/check', {}, new AbortController().signal, ownerPeer)
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(second.value.hasUpdate, true)
    assert.equal(fetched.length, 1, 'the second call inside the TTL is served from the checker cache')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('config/save distinguishes non-object payload, bad config field, and extra keys', async () => {
  const service = fakeService()
  const handler = createSettingsRpcHandler(service)

  const nonObjectPayload = await handler('config/save', 'nope', new AbortController().signal, ownerPeer)
  const missingConfig = await handler('config/save', {}, new AbortController().signal, ownerPeer)
  const nonObjectConfig = await handler('config/save', { config: 'nope' }, new AbortController().signal, ownerPeer)
  const extraKeys = await handler('config/save', { config: {}, extra: 1, other: 2 }, new AbortController().signal, ownerPeer)

  for (const res of [nonObjectPayload, missingConfig, nonObjectConfig, extraKeys]) {
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'easydev/invalid-args')
  }
  assert.notEqual(nonObjectPayload.error.message, missingConfig.error.message)
  assert.equal(missingConfig.error.message, nonObjectConfig.error.message)
  assert.notEqual(missingConfig.error.message, extraKeys.error.message)
  assert.notEqual(nonObjectPayload.error.message, extraKeys.error.message)
  assert.match(extraKeys.error.message, /extra/u)
  assert.match(extraKeys.error.message, /other/u)
  assert.equal(service.calls.includes('saveConfig'), false)

  // Offending key names in errors are bounded so hostile keys cannot flood logs/UI.
  const giantKey = `${'k'.repeat(5000)}secret-suffix`
  const manyExtra = await handler('config/save', { config: {}, [giantKey]: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1 }, new AbortController().signal, ownerPeer)
  assert.equal(manyExtra.error.code, 'easydev/invalid-args')
  assert.ok(manyExtra.error.message.length < 500, 'extra key message must stay bounded')
  assert.ok(!manyExtra.error.message.includes('secret-suffix'))
})

test('settings RPC plugin registers the authenticated channel on connection.rpc.handle', async () => {
  const registered = []
  const rootConfig = normalizeEasyDevConfig({})
  const services = new Map([
    ['connection', { rpc: { handle(channel, handler) { registered.push({ channel, handler }); return () => {} } } }],
    ['easydevConfig', {
      get: () => rootConfig,
      async updateWithMeta(next, opts) {
        assert.equal(opts.persist, true)
        return { config: normalizeEasyDevConfig(next), persisted: true }
      },
    }],
  ])
  const injectCalls = []
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    inject(names, callback) {
      injectCalls.push([...names])
      callback(ctx)
    },
    effect() {},
    on() {},
    logger: { warn() {} },
  }
  applySettingsRpc(ctx)
  assert.equal(registered.length, 1)
  assert.deepEqual(injectCalls, [
    ['connection', 'webServer'],
    ['loader', 'configEditor', 'easydevConfig'],
  ], 'the channel registration keeps its order and the load-time compaction bootstrap is injected too')
  assert.equal(registered[0].channel, SETTINGS_RPC_CHANNEL)
  assert.equal(SETTINGS_RPC_CHANNEL, '/easydev')
  const got = await registered[0].handler('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(got.ok, true)
  assert.equal(got.value.roles.designReview.provider, 'inherit')
})

function waitFor(predicate, { attempts = 100 } = {}) {
  return new Promise((resolve, reject) => {
    const tick = index => {
      if (predicate()) {
        resolve()
        return
      }
      if (index >= attempts) {
        reject(new Error('condition was not met in time'))
        return
      }
      setTimeout(() => tick(index + 1), 1)
    }
    tick(0)
  })
}

test('apply() materializes the catalog recommended compaction thresholds on load without any config/save', async () => {
  const inherited = {
    id: 'easydev',
    plugins: [{
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.68 } },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      ],
    }],
  }
  const preset = { declaration: inherited, edits: [] }
  const presetEditor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: preset.declaration } }, inherited }],
    edit: async (_entry, change) => {
      const next = change(preset.declaration, inherited)
      preset.edits.push(next)
      preset.declaration = next
      return next
    },
  }
  let configReads = 0
  let loaderCalls = 0
  const services = new Map([
    ['loader', { await: async () => { loaderCalls += 1 } }],
    ['configEditor', presetEditor],
    ['easydevConfig', {
      get: () => {
        configReads += 1
        return normalizeEasyDevConfig({})
      },
      async updateWithMeta() {
        throw new Error('the load-time bootstrap must never persist easydev-config')
      },
    }],
    ['modelController', {
      catalog: async () => ({
        groups: [
          { id: 'deepseek-account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 200_000 }] },
          { id: 'magpie', models: [{ id: 'opendesign/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000 }] },
        ],
      }),
    }],
  ])
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    inject(names, callback) { callback(ctx) },
    effect() {},
    on() {},
    logger: { warn() {} },
  }
  applySettingsRpc(ctx)
  // The bootstrap runs fire-and-forget after `apply()`: wait for the edit.
  await waitFor(() => preset.edits.length > 0)
  assert.equal(loaderCalls, 1, 'the bootstrap awaits the Host Loader before reading the catalog')
  assert.equal(preset.edits.length, 1, 'exactly one preset edit is written on load')
  assert.deepEqual(preset.declaration.plugins[0].config[0].config, {
    thresholdRatio: 0.68,
    modelPolicies: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 }],
  })
  assert.equal(configReads, 1, 'the bootstrap reads the current easydev-config once for its overrides')
  assert.equal(preset.declaration.plugins[0].config[1].id, 'command-compact', 'sibling compaction plugins stay untouched')
})

test('apply() schedules no retry timer when the host has no configEditor', async () => {
  const services = new Map([
    ['easydevConfig', { get: () => normalizeEasyDevConfig({}) }],
    ['modelController', { catalog: async () => ({ groups: [] }) }],
  ])
  const warnings = []
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    inject(names, callback) { callback(ctx) },
    effect() {},
    on() {},
    logger: { warn: message => warnings.push(message) },
  }
  const timers = []
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => {
    timers.push(ms)
    return originalSetTimeout(fn, ms, ...rest)
  }
  try {
    applySettingsRpc(ctx)
    // Let the fire-and-forget bootstrap settle.
    await new Promise(resolve => originalSetTimeout(resolve, 25))
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
  assert.deepEqual(warnings, [], 'a host without configEditor is skipped silently')
  assert.deepEqual(
    timers.filter(ms => [300, 1200, 3000].includes(ms)),
    [],
    'no compaction bootstrap retry timer is scheduled without a configEditor',
  )
})

const agySignal = () => new AbortController().signal

const notFoundError = runId => Object.assign(new Error(`未找到 agy 运行句柄：${runId}`), { code: 'AGY_RUN_NOT_FOUND' })

function agyRow(runId, patch = {}) {
  return {
    runId,
    role: 'dev',
    model: 'gemini-test-high',
    effectModel: 'gemini-test-high',
    effectThoughtLevel: 'high',
    startedAt: 1_000,
    elapsedSec: 5,
    toolCallCount: 2,
    lastToolLabel: 'Read file',
    deniedPermissionCount: 0,
    ...patch,
  }
}

function agyHistoryRow(runId, patch = {}) {
  return {
    runId,
    role: 'dev',
    model: 'gemini-test-high',
    status: 'completed',
    errorCode: null,
    effectModel: 'gemini-test-high',
    effectThoughtLevel: 'high',
    createdAt: 1_000,
    endedAt: 2_000,
    durationMs: 1_000,
    toolCallCount: 2,
    deniedPermissionCount: 1,
    outputSummary: 'done',
    ...patch,
  }
}

test('agy/list is owner-only and degrades to available:false when no feed is registered', async () => {
  const touched = []
  const dispose = registerAgyFeed({
    async listRuns(sessionId) {
      touched.push(['listRuns', sessionId])
      return { running: [], history: [] }
    },
    async cancelRun(sessionId, runId) {
      touched.push(['cancelRun', sessionId, runId])
      return { runId, status: 'canceled', terminal: true, canceled: true }
    },
  })
  try {
    const handler = createSettingsRpcHandler(fakeService())
    for (const method of ['agy/list', 'agy/cancel']) {
      const payload = method === 'agy/list' ? { sessionId: 'sess-1' } : { sessionId: 'sess-1', runId: 'run-1' }
      const denied = await handler(method, payload, agySignal(), guestPeer)
      assert.equal(denied.ok, false)
      assert.equal(denied.error.code, 'easydev/forbidden')
    }
    assert.deepEqual(touched, [], 'non-owner calls must not reach any agy feed')
  } finally {
    dispose()
  }

  // The dispose returned by `registerAgyFeed` is idempotent and leaves no feed behind.
  dispose()
  assert.deepEqual(listAgyFeeds(), [])

  const handler = createSettingsRpcHandler(fakeService())
  const list = await handler('agy/list', { sessionId: 'sess-1' }, agySignal(), ownerPeer)
  assert.equal(list.ok, true)
  assert.deepEqual(list.value, { sessionId: 'sess-1', available: false, running: [], history: [] })

  const cancel = await handler('agy/cancel', { sessionId: 'sess-1', runId: 'run-1' }, agySignal(), ownerPeer)
  assert.equal(cancel.ok, false)
  assert.equal(cancel.error.code, 'easydev/not-found')
})

test('agy/list and agy/cancel validate their ids before touching any feed', async () => {
  const touched = []
  const dispose = registerAgyFeed({
    async listRuns(sessionId) {
      touched.push(['listRuns', sessionId])
      return { running: [], history: [] }
    },
    async cancelRun(sessionId, runId) {
      touched.push(['cancelRun', sessionId, runId])
      return { runId, status: 'canceled', terminal: true, canceled: true }
    },
  })
  try {
    const handler = createSettingsRpcHandler(fakeService())
    const badList = [undefined, null, 'sess-1', [], {}, { sessionId: '' }, { sessionId: '   ' }, { sessionId: 7 }, { sessionId: 'x'.repeat(201) }]
    for (const payload of badList) {
      const res = await handler('agy/list', payload, agySignal(), ownerPeer)
      assert.equal(res.ok, false, `agy/list must reject ${JSON.stringify(payload)}`)
      assert.equal(res.error.code, 'easydev/invalid-args')
      assert.equal(res.error.message, 'agy/list requires payload.sessionId to be a non-empty string')
    }

    const badCancel = [
      undefined,
      null,
      'sess-1',
      {},
      { sessionId: 'sess-1' },
      { runId: 'run-1' },
      { sessionId: '', runId: 'run-1' },
      { sessionId: 'sess-1', runId: '' },
      { sessionId: 'sess-1', runId: '   ' },
      { sessionId: 'x'.repeat(201), runId: 'run-1' },
      { sessionId: 'sess-1', runId: 'x'.repeat(201) },
      { sessionId: 'sess-1', runId: 7 },
    ]
    for (const payload of badCancel) {
      const res = await handler('agy/cancel', payload, agySignal(), ownerPeer)
      assert.equal(res.ok, false, `agy/cancel must reject ${JSON.stringify(payload)}`)
      assert.equal(res.error.code, 'easydev/invalid-args')
      assert.equal(res.error.message, 'agy/cancel requires payload.sessionId and payload.runId to be non-empty strings')
    }
    assert.deepEqual(touched, [], 'invalid payloads must not reach any agy feed')

    // 200 chars is the accepted upper bound.
    const atLimit = await handler('agy/list', { sessionId: 'x'.repeat(200) }, agySignal(), ownerPeer)
    assert.equal(atLimit.ok, true)
    assert.equal(touched.length, 1)
  } finally {
    dispose()
  }
})

test('agy/list merges and dedupes rows across feeds, sorts them, and caps history at 20', async () => {
  const feedA = {
    async listRuns() {
      return {
        running: [
          { ...agyRow('run-shared', { startedAt: 20, model: 'feed-a-model', effectModel: 'feed-a-model' }) },
          { ...agyRow('run-a', { startedAt: 10 }) },
        ],
        history: [
          { ...agyHistoryRow('h-1', { endedAt: 100 }) },
          // Missing `endedAt` falls back to `createdAt` for ordering.
          { ...agyHistoryRow('h-2', { endedAt: null, createdAt: 50 }) },
        ],
      }
    },
    async cancelRun() { throw notFoundError('run-1') },
  }
  const feedB = {
    async listRuns() {
      return {
        running: [{ ...agyRow('run-shared', { startedAt: 20, model: 'feed-b-model', effectModel: 'feed-b-model' }) }],
        history: [
          { ...agyHistoryRow('h-1', { status: 'failed', endedAt: 999 }) },
          { ...agyHistoryRow('h-3', { endedAt: 300 }) },
          { ...agyHistoryRow('h-4', { endedAt: 200 }) },
        ],
      }
    },
    async cancelRun() { throw notFoundError('run-1') },
  }
  const disposeA = registerAgyFeed(feedA)
  const disposeB = registerAgyFeed(feedB)
  try {
    const handler = createSettingsRpcHandler(fakeService())
    const res = await handler('agy/list', { sessionId: 'sess-1' }, agySignal(), ownerPeer)
    assert.equal(res.ok, true)
    assert.equal(res.value.sessionId, 'sess-1')
    assert.equal(res.value.available, true)
    assert.equal(res.value.truncated, undefined)

    // `run-shared` appears once: the first registered feed wins, and running rows
    // are ordered by `startedAt` descending.
    assert.deepEqual(res.value.running.map(row => row.runId), ['run-shared', 'run-a'])
    assert.equal(res.value.running[0].model, 'feed-a-model')
    // `h-1` is deduped (feed A wins) and history is ordered by `endedAt ?? createdAt`.
    assert.deepEqual(res.value.history.map(row => row.runId), ['h-3', 'h-4', 'h-1', 'h-2'])
    assert.equal(res.value.history.find(row => row.runId === 'h-1').status, 'completed')
  } finally {
    disposeA()
    disposeB()
  }

  // 25 history rows from one feed: capped at 20 newest, and `truncated` is reported.
  const disposeCap = registerAgyFeed({
    async listRuns() {
      return {
        running: [],
        history: Array.from({ length: 25 }, (_unused, index) => agyHistoryRow(`cap-${index}`, { endedAt: index })),
      }
    },
    async cancelRun() { throw notFoundError('run-1') },
  })
  try {
    const handler = createSettingsRpcHandler(fakeService())
    const res = await handler('agy/list', { sessionId: 'sess-1' }, agySignal(), ownerPeer)
    assert.equal(res.value.available, true)
    assert.equal(res.value.history.length, 20)
    assert.equal(res.value.truncated, true)
    assert.equal(res.value.history[0].runId, 'cap-24', 'newest history row comes first')
    assert.equal(res.value.history[19].runId, 'cap-5', 'oldest 5 rows are dropped')
  } finally {
    disposeCap()
  }

  // A feed that already truncated its own snapshot flags the merged response.
  const disposeSelfTruncated = registerAgyFeed({
    async listRuns() { return { running: [], history: [agyHistoryRow('h-only')], truncated: true } },
    async cancelRun() { throw notFoundError('run-1') },
  })
  try {
    const handler = createSettingsRpcHandler(fakeService())
    const res = await handler('agy/list', { sessionId: 'sess-1' }, agySignal(), ownerPeer)
    assert.equal(res.value.truncated, true)
  } finally {
    disposeSelfTruncated()
  }
})

test('agy/cancel probes feeds in order, maps not-found and other failures', async () => {
  const calls = []
  const handler = createSettingsRpcHandler(fakeService())
  const disposeA = registerAgyFeed({
    async listRuns() { return { running: [], history: [] } },
    async cancelRun(sessionId, runId) {
      calls.push(['a', sessionId, runId])
      throw notFoundError(runId)
    },
  })
  const disposeB = registerAgyFeed({
    async listRuns() { return { running: [], history: [] } },
    async cancelRun(sessionId, runId) {
      calls.push(['b', sessionId, runId])
      return { runId, status: 'canceled', terminal: true, canceled: true }
    },
  })
  try {
    const res = await handler('agy/cancel', { sessionId: 'sess-1', runId: 'run-1' }, agySignal(), ownerPeer)
    assert.equal(res.ok, true)
    assert.deepEqual(res.value, { runId: 'run-1', status: 'canceled', terminal: true, canceled: true })
    assert.deepEqual(calls, [['a', 'sess-1', 'run-1'], ['b', 'sess-1', 'run-1']], 'a not-found feed falls through to the next one')
  } finally {
    disposeA()
    disposeB()
  }

  // Idempotent cancel payloads from the feed pass through untouched.
  const disposeIdempotent = registerAgyFeed({
    async listRuns() { return { running: [], history: [] } },
    async cancelRun(sessionId, runId) { return { runId, status: 'completed', terminal: true, canceled: false, idempotent: true } },
  })
  try {
    const again = await handler('agy/cancel', { sessionId: 'sess-1', runId: 'run-done' }, agySignal(), ownerPeer)
    assert.deepEqual(again.value, { runId: 'run-done', status: 'completed', terminal: true, canceled: false, idempotent: true })
  } finally {
    disposeIdempotent()
  }

  // Every feed answering AGY_RUN_NOT_FOUND collapses into one not-found failure.
  const disposeMissing = registerAgyFeed({
    async listRuns() { return { running: [], history: [] } },
    async cancelRun(sessionId, runId) { throw notFoundError(runId) },
  })
  try {
    const res = await handler('agy/cancel', { sessionId: 'sess-1', runId: 'run-x' }, agySignal(), ownerPeer)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'easydev/not-found')
    assert.match(res.error.message, /run-x/u)
  } finally {
    disposeMissing()
  }

  // Any other feed error is a request failure, not a not-found.
  const disposeDenied = registerAgyFeed({
    async listRuns() { return { running: [], history: [] } },
    async cancelRun() { throw Object.assign(new Error('该 agy 运行不属于当前会话，拒绝取消'), { code: 'AGY_OWNERSHIP_DENIED' }) },
  })
  try {
    const res = await handler('agy/cancel', { sessionId: 'sess-1', runId: 'run-1' }, agySignal(), ownerPeer)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'easydev/request-failed')
    assert.match(res.error.message, /不属于当前会话/u)
  } finally {
    disposeDenied()
  }
})

test('update/run routes to the Host updater, stays owner-only and rejects unexpected payloads', async () => {
  const calls = []
  const result = {
    status: 'updated',
    before: '0.44.3',
    after: '0.44.4',
  }
  const handler = createSettingsRpcHandler({
    async runUpdate() {
      calls.push('run')
      return result
    },
  })
  const signal = new AbortController().signal

  const denied = await handler('update/run', {}, signal, guestPeer)
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'easydev/forbidden')
  assert.equal(calls.length, 0)

  const accepted = await handler('update/run', {}, signal, ownerPeer)
  assert.equal(accepted.ok, true)
  assert.deepEqual(accepted.value, result)
  assert.deepEqual(calls, ['run'])

  for (const bad of ['nope', [], { unexpected: true }]) {
    const rejected = await handler('update/run', bad, signal, ownerPeer)
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'easydev/invalid-args')
  }
  assert.deepEqual(calls, ['run'], 'invalid payloads must be rejected before running the updater')

  const unavailable = await createSettingsRpcHandler(fakeService())('update/run', {}, signal, ownerPeer)
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.error.code, 'easydev/unavailable')
  assert.match(unavailable.error.message, /easydev-update/u)
})

// --- agy/list × pending-decision derivation (same rule as TodoDock / G1) -----

const blockedQuestionList = count => Array.from(
  { length: count },
  (_unused, index) => ({ question: `待决策问题 ${index + 1}`, options: ['A', 'B'], default: 'A' }),
)

function todoRuns(id, patch = {}) {
  return {
    id,
    provider: 'agy',
    role: 'design',
    status: 'completed',
    createdAt: 1_000,
    endedAt: 2_000,
    ...patch,
  }
}

function todoItemView(id, patch = {}) {
  return {
    id,
    title: `任务 ${id}`,
    status: 'in_progress',
    displayState: 'needs_decision',
    activeRunCount: 0,
    hasFailedRuns: false,
    latestRunStatus: 'completed',
    unresolvedDecisionCount: 0,
    stale: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    runs: [],
    ...patch,
  }
}

function todoSnapshotOf(items) {
  return {
    version: 1,
    nextSeq: items.length + 1,
    updatedAt: 3_000,
    items,
    summary: {
      total: items.length,
      pending: 0,
      inProgress: items.filter(item => item.status === 'in_progress').length,
      blocked: 0,
      done: items.filter(item => item.status === 'done').length,
      skipped: 0,
      activeRuns: 0,
      failedItems: 0,
    },
  }
}

const boundItems = (...items) => todoSnapshotOf(items)

/** Only the derived fields: rows without blockedQuestions must add nothing at all. */
function derivedDecisionFields(row) {
  const out = {}
  if (Object.hasOwn(row, 'pendingDecisionCount')) out.pendingDecisionCount = row.pendingDecisionCount
  if (Object.hasOwn(row, 'decisionResolution')) out.decisionResolution = row.decisionResolution
  return out
}

async function requestAgyList({ history, running = [], todoSnapshot = null, todoFeed = null }) {
  const disposers = [
    registerAgyFeed({
      async listRuns() { return { running, history } },
      async cancelRun() { throw notFoundError('run-1') },
    }),
  ]
  try {
    if (todoFeed) disposers.push(registerTodoFeed(todoFeed))
    else if (todoSnapshot !== null) disposers.push(registerTodoFeed({ async getSnapshot() { return todoSnapshot } }))
    const handler = createSettingsRpcHandler(fakeService())
    return await handler('agy/list', { sessionId: 'sess-1' }, agySignal(), ownerPeer)
  } finally {
    for (const dispose of disposers.reverse()) dispose()
  }
}

test('agy/list derives pendingDecisionCount / decisionResolution with the Dock/G1 unresolved rule', async () => {
  const questions = blockedQuestionList(3)
  const userDecision = { runId: 'r1', source: 'user', summary: '用户确认方案 A', resolvedAt: 3_000 }
  const boundItem = (patch = {}) => boundItems(todoItemView('t1', patch))

  const cases = [
    {
      name: 'unresolved item keeps the blockedQuestions count and carries no resolution',
      history: [agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions })],
      todoSnapshot: boundItem({ runs: [todoRuns('r1', { blockedQuestionCount: 3 })] }),
      expected: { r1: { pendingDecisionCount: 3 } },
    },
    {
      name: 'a recorded decision converges the badge with its source',
      history: [agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions })],
      todoSnapshot: boundItem({ decision: userDecision, runs: [todoRuns('r1', { blockedQuestionCount: 3 })] }),
      expected: { r1: { pendingDecisionCount: 0, decisionResolution: { by: 'decision', source: 'user' } } },
    },
    {
      name: 'a clean follow-up round converges the earlier blocked round',
      history: [
        agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions }),
        agyHistoryRow('r2', { createdAt: 3_000, endedAt: 4_000, round: 2, continuedFrom: 'r1' }),
      ],
      todoSnapshot: boundItem({
        runs: [
          todoRuns('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestionCount: 3 }),
          todoRuns('r2', { createdAt: 3_000, endedAt: 4_000, round: 2 }),
        ],
      }),
      expected: {
        r1: { pendingDecisionCount: 0, decisionResolution: { by: 'continued', round: 2 } },
        r2: {},
      },
    },
    {
      name: 'a later round asking again becomes the only unresolved row',
      history: [
        agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions }),
        agyHistoryRow('r2', { createdAt: 3_000, endedAt: 4_000, round: 2, continuedFrom: 'r1' }),
        agyHistoryRow('r3', { createdAt: 5_000, endedAt: 6_000, round: 3, continuedFrom: 'r2', blockedQuestions: blockedQuestionList(2) }),
      ],
      todoSnapshot: boundItem({
        runs: [
          todoRuns('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestionCount: 3 }),
          todoRuns('r2', { createdAt: 3_000, endedAt: 4_000, round: 2 }),
          // The Host counts `row.blockedQuestions.length` (2), not the summary count.
          todoRuns('r3', { createdAt: 5_000, endedAt: 6_000, round: 3, blockedQuestionCount: 5 }),
        ],
      }),
      expected: {
        r1: { pendingDecisionCount: 0, decisionResolution: { by: 'continued', round: 2 } },
        r2: {},
        r3: { pendingDecisionCount: 2 },
      },
    },
    {
      name: 'a decision on an earlier round never clears a newer unresolved round',
      history: [
        agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions }),
        agyHistoryRow('r2', { createdAt: 3_000, endedAt: 4_000, round: 2, continuedFrom: 'r1', blockedQuestions: blockedQuestionList(2) }),
      ],
      todoSnapshot: boundItem({
        decision: userDecision,
        runs: [
          todoRuns('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestionCount: 3 }),
          todoRuns('r2', { createdAt: 3_000, endedAt: 4_000, round: 2, blockedQuestionCount: 2 }),
        ],
      }),
      expected: {
        r1: { pendingDecisionCount: 0, decisionResolution: { by: 'decision', source: 'user' } },
        r2: { pendingDecisionCount: 2 },
      },
    },
    {
      name: 'a failed follow-up round never masks an earlier unresolved completed round',
      history: [
        agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions }),
        agyHistoryRow('r2', { status: 'failed', createdAt: 3_000, endedAt: 4_000, round: 2, continuedFrom: 'r1' }),
      ],
      expected: { r1: { pendingDecisionCount: 3 }, r2: {} },
    },
    {
      name: 'a terminal done todo without a decision record stays silent',
      history: [agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions })],
      todoSnapshot: boundItem({ status: 'done', displayState: 'done', runs: [todoRuns('r1', { blockedQuestionCount: 3 })] }),
      expected: { r1: { pendingDecisionCount: 0 } },
    },
    {
      name: 'unbound chain: a lone completed round keeps its count',
      history: [agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions })],
      expected: { r1: { pendingDecisionCount: 3 } },
    },
    {
      name: 'unbound chain: a later clean completed round converges the earlier blocked round',
      history: [
        agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions }),
        agyHistoryRow('r2', { createdAt: 3_000, endedAt: 4_000, round: 2, continuedFrom: 'r1' }),
      ],
      expected: {
        r1: { pendingDecisionCount: 0, decisionResolution: { by: 'continued', round: 2 } },
        r2: {},
      },
    },
    {
      name: 'unbound chain: the next completed round (skipping a failed one) resolves a blocked round',
      history: [
        agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions }),
        agyHistoryRow('r2', { status: 'failed', createdAt: 3_000, endedAt: 4_000, round: 2, continuedFrom: 'r1' }),
        agyHistoryRow('r3', { createdAt: 5_000, endedAt: 6_000, round: 3, continuedFrom: 'r2' }),
      ],
      expected: {
        r1: { pendingDecisionCount: 0, decisionResolution: { by: 'continued', round: 3 } },
        r2: {},
        r3: {},
      },
    },
    {
      name: 'an empty todo snapshot degrades to the unbound chain rule',
      history: [agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: questions })],
      todoSnapshot: todoSnapshotOf([]),
      expected: { r1: { pendingDecisionCount: 3 } },
    },
  ]

  for (const entry of cases) {
    const res = await requestAgyList({ history: entry.history, todoSnapshot: entry.todoSnapshot ?? null })
    assert.equal(res.ok, true, `${entry.name}: agy/list must succeed`)
    for (const [runId, expected] of Object.entries(entry.expected)) {
      const row = res.value.history.find(item => item.runId === runId)
      assert.ok(row, `${entry.name}: missing history row ${runId}`)
      assert.deepEqual(derivedDecisionFields(row), expected, `${entry.name} → ${runId}`)
    }
  }
})

test('agy/list stays ok when every todo feed throws (badge derivation is best-effort)', async () => {
  const res = await requestAgyList({
    history: [agyHistoryRow('r1', { createdAt: 1_000, endedAt: 2_000, blockedQuestions: blockedQuestionList(3) })],
    todoFeed: {
      async getSnapshot() { throw new Error('todo storage offline') },
    },
  })
  assert.equal(res.ok, true)
  assert.equal(res.value.available, true)
  const row = res.value.history.find(item => item.runId === 'r1')
  assert.deepEqual(
    derivedDecisionFields(row),
    { pendingDecisionCount: 3 },
    'without a todo snapshot the unbound chain rule still surfaces the unresolved round',
  )
})

test('agy/list leaves history rows without blockedQuestions untouched and reads no todo feed', async () => {
  let todoReads = 0
  const plainHistory = [
    agyHistoryRow('h-1', { endedAt: 100 }),
    agyHistoryRow('h-2', { status: 'failed', endedAt: 50, createdAt: 50 }),
  ]
  const res = await requestAgyList({
    history: plainHistory,
    todoFeed: {
      async getSnapshot() {
        todoReads += 1
        return todoSnapshotOf([todoItemView('t1', { runs: [todoRuns('h-1')] })])
      },
    },
  })
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.history, [plainHistory[0], plainHistory[1]], 'plain rows must come back unchanged')
  for (const row of res.value.history) {
    assert.equal(Object.hasOwn(row, 'pendingDecisionCount'), false)
    assert.equal(Object.hasOwn(row, 'decisionResolution'), false)
  }
  assert.equal(todoReads, 0, 'normal polling without blockedQuestions must stay free of todo storage reads')
})

const agyOffline = async () => ({ available: false, models: [], error: 'agy not installed' })

test('models/list exposes each DSH catalog model contextWindow (catalog + llm resolveModelInfo fill)', async () => {
  assert.equal(extractContextWindow({ contextWindow: 1_000_000.9 }), 1_000_000)
  assert.equal(extractContextWindow({ context: { contextWindow: 200_000 } }), 200_000)
  assert.equal(extractContextWindow({ contextWindow: 0 }), undefined)
  assert.equal(extractContextWindow({ contextWindow: -5 }), undefined)
  assert.equal(extractContextWindow({ contextWindow: Number.NaN }), undefined)
  assert.equal(extractContextWindow({ contextWindow: '1000000' }), undefined)
  assert.equal(extractContextWindow(null), undefined)

  const warnings = []
  const resolveCalls = []
  const services = new Map([
    ['modelController', {
      catalog: async () => ({
        groups: [
          { id: 'deepseek-account', name: 'DeepSeek 官方', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 200_001.7 }] },
          { id: 'magpie', name: 'Magpie', models: [{ id: 'opendesign/kimi-k3.2-flash', name: 'Kimi K3.2' }, { id: 'broken', name: 'Broken' }] },
        ],
      }),
    }],
    // Only `resolveModelInfo` is available on this host: the modelController
    // path fills the missing windows one model at a time.
    ['llm', {
      async resolveModelInfo(provider, model) {
        resolveCalls.push(`${provider}/${model}`)
        if (model === 'broken') throw new Error('model info unavailable')
        return { context: { contextWindow: 1_050_000 } }
      },
    }],
  ])
  const ctx = { get: key => services.get(key), logger: { warn: message => warnings.push(message) } }
  const catalog = createModelCatalog(ctx, { listAgyModels: agyOffline })
  const handler = createSettingsRpcHandler({ ...catalog })
  const listed = await handler('models/list', {}, new AbortController().signal, ownerPeer)
  assert.equal(listed.ok, true)
  const windows = Object.fromEntries(
    listed.value.dshCatalog.map(entry => [`${entry.provider}/${entry.model}`, entry.contextWindow ?? null]),
  )
  assert.deepEqual(windows, {
    'deepseek-account/deepseek-flash': 200_001,
    'magpie/opendesign/kimi-k3.2-flash': 1_050_000,
    'magpie/broken': null,
  })
  assert.deepEqual(resolveCalls, ['magpie/opendesign/kimi-k3.2-flash', 'magpie/broken'], 'catalog windows are not re-resolved')
  assert.equal(
    Object.hasOwn(listed.value.dshCatalog.find(entry => entry.model === 'broken'), 'contextWindow'),
    false,
    'a failing resolveModelInfo omits the key instead of failing the catalog',
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /failed to resolve context window for "magpie\/broken"/u)

  // Without a modelController, the llm registry path carries resolved.context.
  const llmServices = new Map([
    ['llm', {
      listProviders: async () => [{ id: 'magpie', name: 'Magpie' }],
      listModels: async () => [{ id: 'opendesign/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash' }],
      resolveModelInfo: async () => ({ name: 'DeepSeek V4.1 Flash', context: { contextWindow: 1_000_000.4 } }),
    }],
  ])
  const llmCatalog = createModelCatalog({ get: key => llmServices.get(key) }, { listAgyModels: agyOffline })
  const llmListed = await llmCatalog.listModels()
  assert.equal(llmListed.dshCatalogSource, 'llm')
  assert.equal(llmListed.dshCatalog[0].contextWindow, 1_000_000)

  // Legacy modelCatalog fallback: the entry's own contextWindow is preserved.
  const legacyCatalog = createModelCatalog({
    get: key => (key === 'modelCatalog'
      ? { list: async () => [{ provider: 'deepseek-account', model: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 200_000 }] }
      : undefined),
  }, { listAgyModels: agyOffline })
  const legacyListed = await legacyCatalog.listModels()
  assert.equal(legacyListed.dshCatalogSource, 'catalog_fallback')
  assert.equal(legacyListed.dshCatalog[0].contextWindow, 200_000)
})

test('config/get never reads the catalog and config/save syncs modelPolicies into preset-easydev', async () => {
  const inherited = {
    id: 'easydev',
    plugins: [{
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.68 } },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      ],
    }],
  }
  const preset = { declaration: inherited, edits: [] }
  const presetEditor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: preset.declaration } }, inherited }],
    edit: async (_entry, change) => {
      const next = change(preset.declaration, inherited)
      preset.edits.push(next)
      preset.declaration = next
      return next
    },
  }
  let config = normalizeEasyDevConfig({})
  const catalogReads = []
  const services = new Map([
    ['easydevConfig', {
      get: () => config,
      async updateWithMeta(next) {
        config = normalizeEasyDevConfig(next)
        return { config, persisted: true }
      },
    }],
    ['modelController', {
      catalog: async () => {
        catalogReads.push('catalog')
        return {
          groups: [
            { id: 'deepseek-account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 200_000 }] },
            { id: 'magpie', models: [{ id: 'opendesign/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000 }] },
          ],
        }
      },
    }],
    ['configEditor', presetEditor],
  ])
  const ctx = { get: key => services.get(key), logger: { warn() {} } }
  const catalog = createModelCatalog(ctx, { listAgyModels: agyOffline })
  const handler = createSettingsRpcHandler({ ...catalog })

  const got = await handler('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(got.ok, true)
  assert.deepEqual(got.value.compaction.modelPolicies, [])
  // `config/get` never touches the model catalog: the settings card computes
  // its compaction table from `models/list` + `config.compaction` alone.
  assert.equal(catalogReads.length, 0, 'config/get must not read the model catalog')
  assert.equal(Object.hasOwn(got.value, 'compactionSummary'), false, 'config/get must not carry a compaction summary')
  assert.equal(Object.hasOwn(got.value, 'routing'), true, 'config/get still carries the read-only routing summary')
  const { routing: _routing, ...roundTrippable } = got.value

  // Save an explicit override for the 1M model: the 200K model keeps the 0.68
  // fallback (not materialized), the override reaches the preset declaration.
  const next = {
    ...roundTrippable,
    compaction: { modelPolicies: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 }] },
  }
  catalogReads.length = 0
  const saved = await handler('config/save', { config: next }, new AbortController().signal, ownerPeer)
  assert.equal(saved.ok, true)
  // One catalog read drives the preset sync (the preset sync is the only
  // consumer left after the compaction summary was removed).
  assert.equal(catalogReads.length, 1, 'config/save must read the model catalog exactly once')
  assert.equal(saved.value.persisted, true)
  assert.deepEqual(saved.value.compaction.modelPolicies.map(policy => ({ ...policy })), [
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 },
  ])
  assert.deepEqual(saved.value.compactionSync, { status: 'synced', policyCount: 1 })
  assert.equal(Object.hasOwn(saved.value, 'compactionSummary'), false, 'config/save must not carry a compaction summary')
  assert.equal(preset.edits.length, 1)
  const group = preset.declaration.plugins[0]
  assert.deepEqual(group.config[0].config, {
    thresholdRatio: 0.68,
    modelPolicies: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 }],
  })
  assert.equal(group.config[1].id, 'command-compact', 'sibling compaction plugins stay untouched')

  // A second identical save is `unchanged` and does not touch the preset again.
  // The client strips every read-only/response-only field before saving back.
  const {
    routing: _r2, persisted: _p2, compactionSync: _c2, ...savedRound
  } = saved.value
  const again = await handler('config/save', { config: savedRound }, new AbortController().signal, ownerPeer)
  assert.equal(again.ok, true)
  assert.deepEqual(again.value.compactionSync, { status: 'unchanged', policyCount: 1 })
  assert.equal(preset.edits.length, 1)

  // Read-only host fields sent back inside `config` are rejected as unknown keys.
  for (const key of ['routing', 'compactionSummary', 'compactionSync']) {
    const rejected = await handler(
      'config/save',
      { config: { ...savedRound, [key]: key === 'compactionSync' ? { status: 'synced', policyCount: 1 } : [] } },
      new AbortController().signal,
      ownerPeer,
    )
    assert.equal(rejected.ok, false, `config/save must reject ${key}`)
    assert.equal(rejected.error.code, 'easydev/request-failed')
    assert.match(rejected.error.message, new RegExp(`unknown top-level field "${key}"`, 'u'))
  }

  // Without a configEditor the config still persists; the sync is reported as
  // `skipped` instead of failing the save.
  const noEditorServices = new Map([
    ['easydevConfig', {
      get: () => config,
      async updateWithMeta(nextConfig) {
        config = normalizeEasyDevConfig(nextConfig)
        return { config, persisted: true }
      },
    }],
    ['modelController', services.get('modelController')],
  ])
  const noEditorCatalog = createModelCatalog({ get: key => noEditorServices.get(key), logger: { warn() {} } }, { listAgyModels: agyOffline })
  const noEditorHandler = createSettingsRpcHandler({ ...noEditorCatalog })
  const skippedSave = await noEditorHandler('config/save', { config: savedRound }, new AbortController().signal, ownerPeer)
  assert.equal(skippedSave.ok, true)
  assert.equal(skippedSave.value.persisted, true)
  assert.equal(skippedSave.value.compactionSync.status, 'skipped')
  assert.equal(skippedSave.value.compactionSync.reason, 'no_config_editor')
  assert.equal(Object.hasOwn(skippedSave.value, 'compactionSummary'), false, 'config/save never attaches a compaction summary')
})

test('config/save passes the service saveConfig result through unchanged (single argument, no compactionSummary)', async () => {
  const calls = []
  const savedConfig = normalizeEasyDevConfig({})
  // A service fake with a two-parameter saveConfig that ignores the second
  // argument must still receive exactly one argument from the RPC.
  const service = {
    getConfig: () => normalizeEasyDevConfig({}),
    async saveConfig(config, ...rest) {
      calls.push({ config, rest })
      return { ...savedConfig, routing: { dev: { error: 'x' } }, persisted: true, compactionSync: { status: 'unchanged', policyCount: 1 } }
    },
  }
  const handler = createSettingsRpcHandler(service)
  const saved = await handler('config/save', { config: { roles: {}, workflow: {}, models: {} } }, new AbortController().signal, ownerPeer)
  assert.equal(saved.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].rest.length, 0, 'saveConfig must be called with the config argument only')
  assert.equal(saved.value.persisted, true)
  assert.deepEqual(saved.value.routing, { dev: { error: 'x' } })
  assert.deepEqual(saved.value.compactionSync, { status: 'unchanged', policyCount: 1 })
  assert.equal(Object.hasOwn(saved.value, 'compactionSummary'), false, 'no compaction summary is attached or synthesized')

  // A minimal single-argument service fake keeps its exact response shape.
  const plainService = {
    getConfig: () => normalizeEasyDevConfig({}),
    async saveConfig(config) {
      return { ...normalizeEasyDevConfig(config), routing: {}, persisted: true }
    },
  }
  const plainSaved = await createSettingsRpcHandler(plainService)(
    'config/save',
    { config: { roles: {}, workflow: {}, models: {} } },
    new AbortController().signal,
    ownerPeer,
  )
  assert.equal(plainSaved.ok, true)
  assert.equal(Object.hasOwn(plainSaved.value, 'compactionSummary'), false)
  assert.equal(Object.hasOwn(plainSaved.value, 'compactionSync'), false)
})

test('optfix G2: cross-realm agy/list singleton reads the feed registered via plugin/lib/agy/index.js and resets on dispose', async () => {
  const seenSessions = []
  const runningRow = agyRow('run-singleton-1', { role: 'design', model: 'gemini-singleton-high', effectModel: 'gemini-singleton-high' })
  const historyRow = agyHistoryRow('hist-singleton-1', { role: 'dev', model: 'gemini-singleton-high', effectModel: 'gemini-singleton-high', outputSummary: 'singleton ok' })
  const feed = {
    async listRuns(sessionId) {
      seenSessions.push(sessionId)
      return { running: [runningRow], history: [historyRow] }
    },
    async cancelRun() {
      throw notFoundError('run-singleton-1')
    },
  }

  assert.deepEqual(listAgyFeeds(), [], 'precondition: no agy feeds registered before singleton test')
  const dispose = registerAgyFeed(feed)
  const handler = createSettingsRpcHandler(fakeService())
  try {
    const registered = listAgyFeeds()
    assert.equal(registered.length, 1)
    assert.equal(registered[0], feed, 'listAgyFeeds must expose the exact registered feed instance')

    const listed = await handler('agy/list', { sessionId: 'sess-singleton' }, agySignal(), ownerPeer)
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.value, {
      sessionId: 'sess-singleton',
      available: true,
      running: [runningRow],
      history: [historyRow],
    })
    assert.deepEqual(seenSessions, ['sess-singleton'])
  } finally {
    dispose()
  }

  assert.deepEqual(listAgyFeeds(), [], 'dispose must empty listAgyFeeds')
  const afterDispose = await handler('agy/list', { sessionId: 'sess-singleton' }, agySignal(), ownerPeer)
  assert.equal(afterDispose.ok, true)
  assert.deepEqual(afterDispose.value, {
    sessionId: 'sess-singleton',
    available: false,
    running: [],
    history: [],
  })
  assert.deepEqual(seenSessions, ['sess-singleton'], 'disposed feed must not be queried again')
})
