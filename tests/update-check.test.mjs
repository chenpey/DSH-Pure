import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSettingsRpcHandler } from '../plugin/settings-rpc.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const ownerPeer = { principal: { kind: 'owner' } }
const guestPeer = { principal: { kind: 'guest' } }
const rpcSignal = () => new AbortController().signal

function manifestResponse(version) {
  const body = JSON.stringify({ name: '@local/easydev', version })
  return {
    ok: true,
    status: 200,
    async json() { return JSON.parse(body) },
    async text() { return body },
  }
}

function fakeFetch(handler) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(url, init)
  }
  return { calls, fetch }
}

test('compareVersions orders release triples and ranks a prerelease below its own release', async () => {
  const { compareVersions } = await import('../plugin/lib/update-check.js')
  const cases = [
    ['0.34.0', '0.33.1', 1],
    ['0.33.1', '0.33.1', 0],
    ['0.33.1', '0.34.0', -1],
    ['0.33.10', '0.33.9', 1],
    ['1.0.0-beta.1', '0.33.1', 1],
    ['0.34.0-rc.1', '0.34.0', -1],
  ]
  for (const [a, b, want] of cases) {
    assert.equal(compareVersions(a, b), want, `${a} vs ${b}`)
  }
})

test('update check reports a newer manifest version against the installed package version', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  const { calls, fetch } = fakeFetch(() => manifestResponse('999.0.0'))
  const checker = createUpdateChecker({ fetch, now: () => 1_000 })
  const result = await checker.check()
  assert.equal(result.current, LOCAL_VERSION)
  assert.equal(result.latest, '999.0.0')
  assert.equal(result.hasUpdate, true)
  assert.equal(result.checkedAt, 1_000)
  assert.equal(result.error, undefined)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].init?.signal, 'the manifest request must be bounded by an abort signal')
})

test('update check stays quiet for an equal or older manifest version', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  for (const remote of [LOCAL_VERSION, '0.0.1']) {
    const { fetch } = fakeFetch(() => manifestResponse(remote))
    const result = await createUpdateChecker({ fetch, now: () => 5 }).check()
    assert.equal(result.latest, remote)
    assert.equal(result.hasUpdate, false, remote)
    assert.equal(result.error, undefined, remote)
  }
})

test('a failed or invalid manifest fetch degrades to hasUpdate:false with an error, never throwing', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  const failures = [
    ['network', async () => { throw new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com') }],
    ['http', async () => ({ ok: false, status: 503, async json() { return {} }, async text() { return '' } })],
    ['manifest', async () => ({ ok: true, status: 200, async json() { return { name: '@local/easydev' } }, async text() { return '{"name":"@local/easydev"}' } })],
    ['version', async () => ({ ok: true, status: 200, async json() { return { version: 'not-a-version' } }, async text() { return '{"version":"not-a-version"}' } })],
  ]
  for (const [label, handler] of failures) {
    const { fetch } = fakeFetch(handler)
    const result = await createUpdateChecker({ fetch, now: () => 7 }).check()
    assert.equal(result.hasUpdate, false, `${label}: ${JSON.stringify(result)}`)
    assert.equal(result.latest, null, label)
    assert.equal(result.current, LOCAL_VERSION, label)
    assert.equal(typeof result.error, 'string', label)
    assert.ok(result.error.length > 0, label)
  }
})

test('update checks reuse the cached answer inside the default 60-second TTL and refresh bypasses it', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  let clock = 1_000
  const { calls, fetch } = fakeFetch(() => manifestResponse('999.0.0'))
  // No `ttlMs`: this exercises the built-in default, which must be one minute.
  const checker = createUpdateChecker({ fetch, now: () => clock })
  await checker.check()
  clock += 59_000
  await checker.check()
  assert.equal(calls.length, 1, 'a second check 59s later is still inside the one-minute default TTL')
  clock += 2_001 // t = start + 61s, past the default TTL
  await checker.check()
  assert.equal(calls.length, 2, 'a check after the default one-minute TTL must fetch again')
  await checker.check({ refresh: true })
  assert.equal(calls.length, 3, 'refresh bypasses the cache')
})

test('the default 60-second TTL also caches failed answers, for both manifest and network failures', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  const failures = [
    ['manifest', async () => ({ ok: true, status: 200, async json() { return { name: '@local/easydev' } }, async text() { return '{"name":"@local/easydev"}' } })],
    ['network', async () => { throw new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com') }],
  ]
  for (const [label, handler] of failures) {
    let clock = 1_000
    const { calls, fetch } = fakeFetch(handler)
    const checker = createUpdateChecker({ fetch, now: () => clock })
    const first = await checker.check()
    assert.equal(first.hasUpdate, false, label)
    assert.equal(typeof first.error, 'string', label)
    clock += 59_000
    const cached = await checker.check()
    assert.equal(calls.length, 1, `${label}: a failed answer is reused 59s later`)
    assert.deepEqual(cached, first, `${label}: the cached failure is the same answer`)
    clock += 2_001 // t = start + 61s, past the default TTL
    await checker.check()
    assert.equal(calls.length, 2, `${label}: a check after the default one-minute TTL re-asks`)
  }
})

test('settings RPC routes update/check to the Host update checker and validates refresh', async () => {
  const seen = []
  const service = {
    checkUpdate(options) {
      seen.push(options)
      return Promise.resolve({ current: LOCAL_VERSION, latest: '999.0.0', hasUpdate: true, checkedAt: 42 })
    },
  }
  const handler = createSettingsRpcHandler(service)

  const answer = await handler('update/check', {}, rpcSignal(), ownerPeer)
  assert.equal(answer.ok, true)
  assert.equal(answer.value.hasUpdate, true)
  assert.equal(answer.value.latest, '999.0.0')

  const refreshed = await handler('update/check', { refresh: true }, rpcSignal(), ownerPeer)
  assert.equal(refreshed.ok, true)
  assert.deepEqual(seen, [{ refresh: false }, { refresh: true }])

  const malformed = await handler('update/check', { refresh: 'yes' }, rpcSignal(), ownerPeer)
  assert.equal(malformed.ok, false)
  assert.equal(malformed.error.code, 'easydev/invalid-args')
  assert.equal(seen.length, 2, 'a malformed refresh must be rejected before the checker runs')

  const denied = await handler('update/check', {}, rpcSignal(), guestPeer)
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'easydev/forbidden')
})

test('the applied /easydev channel answers update/check from the real manifest endpoint', async () => {
  const { apply: applySettingsRpc } = await import('../plugin/settings-rpc.js')
  const { UPDATE_MANIFEST_URL } = await import('../plugin/lib/update-check.js')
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
  const seen = []
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    seen.push(String(url))
    return manifestResponse('999.0.0')
  }
  try {
    applySettingsRpc(ctx)
    assert.equal(registered.length, 1)
    const answer = await registered[0].handler('update/check', {}, rpcSignal(), ownerPeer)
    assert.equal(answer.ok, true)
    assert.equal(answer.value.hasUpdate, true)
    assert.equal(answer.value.latest, '999.0.0')
    assert.deepEqual(seen, [UPDATE_MANIFEST_URL])
  } finally {
    globalThis.fetch = original
  }
})

test('applied /easydev update/check reads the installed version from the profile on disk', async () => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { apply: applySettingsRpc } = await import('../plugin/settings-rpc.js')
  const root = mkdtempSync(join(tmpdir(), 'easydev-update-check-'))
  const profileDir = join(root, 'profile')
  const packageDir = join(profileDir, 'node_modules', '@local', 'easydev')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['@local/easydev'] } },
  }))
  const writeInstalled = version => writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({ name: '@local/easydev', version }),
  )
  writeInstalled('0.44.3')
  const registered = []
  const services = new Map([
    ['profileContext', { dir: profileDir }],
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
  const original = globalThis.fetch
  globalThis.fetch = async () => manifestResponse('0.44.4')
  try {
    applySettingsRpc(ctx)
    const handler = registered[0].handler
    const before = await handler('update/check', {}, rpcSignal(), ownerPeer)
    assert.equal(before.ok, true)
    assert.deepEqual({ current: before.value.current, hasUpdate: before.value.hasUpdate }, { current: '0.44.3', hasUpdate: true })

    // pnpm update swaps the installed package on disk: the next (uncached) check
    // must read the new version without waiting for a DSH restart.
    writeInstalled('0.44.4')
    const after = await handler('update/check', { refresh: true }, rpcSignal(), ownerPeer)
    assert.equal(after.ok, true)
    assert.deepEqual({ current: after.value.current, hasUpdate: after.value.hasUpdate }, { current: '0.44.4', hasUpdate: false })
  } finally {
    globalThis.fetch = original
    rmSync(root, { recursive: true, force: true })
  }
})

test('applied /easydev update/check reports only the version comparison (no persisted restart state)', async () => {
  const { apply: applySettingsRpc } = await import('../plugin/settings-rpc.js')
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
  const original = globalThis.fetch
  globalThis.fetch = async () => manifestResponse('999.0.0')
  try {
    applySettingsRpc(ctx)
    const answer = await registered[0].handler('update/check', {}, rpcSignal(), ownerPeer)
    assert.equal(answer.ok, true)
    assert.equal(answer.value.hasUpdate, true)
    assert.equal(Object.hasOwn(answer.value, 'pendingRestart'), false, 'update/check must not carry persisted restart state')
  } finally {
    globalThis.fetch = original
  }
})
