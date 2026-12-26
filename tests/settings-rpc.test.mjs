import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createSettingsRpcHandler,
  SETTINGS_RPC_CHANNEL,
  SETTINGS_REQUEST_MAX_BYTES,
  apply as applySettingsRpc,
} from '../plugin/settings-rpc.js'
import { normalizePureConfig } from '../plugin/config.js'

const ownerPeer = { principal: { kind: 'owner' } }
const guestPeer = { principal: { kind: 'guest' } }

function fakeService() {
  let config = normalizePureConfig({})
  const calls = []
  return {
    calls,
    getConfig() {
      calls.push('getConfig')
      return config
    },
    async saveConfig(next) {
      calls.push('saveConfig')
      config = normalizePureConfig(next)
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
  assert.equal(denied.error.code, 'dsh-pure/forbidden')
  assert.equal(service.calls.length, 0, 'non-owner calls must not touch configuration')

  const got = await handler('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(got.ok, true)
  assert.equal(got.value.roles.designReview.provider, 'agy')
  assert.equal(got.value.roles.review.provider, 'agy')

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
  assert.equal(saved.value.roles.standaloneReview.provider, 'agy')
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
  assert.equal(badSave.error.code, 'dsh-pure/invalid-args')
  const unknownRole = await handler('config/save', { config: { roles: { designer: {} } } }, new AbortController().signal, ownerPeer)
  assert.equal(unknownRole.ok, false)
  assert.match(unknownRole.error.message, /unknown role "designer"/)

  const models = await handler('models/list', {}, new AbortController().signal, ownerPeer)
  assert.equal(models.ok, true)
  assert.equal(models.value.dshAuthorizedSource, 'allowlist')

  const unknownMethod = await handler('config/delete', {}, new AbortController().signal, ownerPeer)
  assert.equal(unknownMethod.ok, false)
  assert.equal(unknownMethod.error.code, 'dsh-pure/unknown-method')
})

test('settings RPC rejects oversized requests/responses and reports handler failures', async () => {
  const service = fakeService()
  const handler = createSettingsRpcHandler(service)
  const huge = { config: { padding: 'x'.repeat(SETTINGS_REQUEST_MAX_BYTES + 10) } }
  const tooBig = await handler('config/save', huge, new AbortController().signal, ownerPeer)
  assert.equal(tooBig.ok, false)
  assert.equal(tooBig.error.code, 'dsh-pure/invalid-args')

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
  assert.equal(tooLarge.error.code, 'dsh-pure/response-too-large')

  const failing = createSettingsRpcHandler({
    getConfig() { throw new Error('pureConfig unavailable') },
  })
  const failed = await failing('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'dsh-pure/request-failed')
  assert.match(failed.error.message, /pureConfig unavailable/)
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
  assert.equal(bad.error.code, 'dsh-pure/invalid-args')
  assert.match(bad.error.message, /refresh must be a boolean/u)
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
    assert.equal(res.error.code, 'dsh-pure/invalid-args')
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
  assert.equal(manyExtra.error.code, 'dsh-pure/invalid-args')
  assert.ok(manyExtra.error.message.length < 500, 'extra key message must stay bounded')
  assert.ok(!manyExtra.error.message.includes('secret-suffix'))
})

test('settings RPC plugin registers the authenticated channel on connection.rpc.handle', async () => {
  const registered = []
  const rootConfig = normalizePureConfig({})
  const services = new Map([
    ['connection', { rpc: { handle(channel, handler) { registered.push({ channel, handler }); return () => {} } } }],
    ['pureConfig', {
      get: () => rootConfig,
      async updateWithMeta(next, opts) {
        assert.equal(opts.persist, true)
        return { config: normalizePureConfig(next), persisted: true }
      },
    }],
  ])
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    inject(names, callback) {
      assert.deepEqual(names, ['connection', 'webServer'])
      callback(ctx)
    },
    effect() {},
    on() {},
    logger: { warn() {} },
  }
  applySettingsRpc(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].channel, SETTINGS_RPC_CHANNEL)
  assert.equal(SETTINGS_RPC_CHANNEL, '/dsh-pure')
  const got = await registered[0].handler('config/get', {}, new AbortController().signal, ownerPeer)
  assert.equal(got.ok, true)
  assert.equal(got.value.roles.designReview.provider, 'agy')
})
