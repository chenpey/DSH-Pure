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

function bumpPatch(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version)
  assert.ok(match, `expected a release triple, got ${version}`)
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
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

test('update check reports a newer manifest version against the running version', async () => {
  const { createUpdateChecker, RUNNING_VERSION } = await import('../plugin/lib/update-check.js')
  const { calls, fetch } = fakeFetch(() => manifestResponse('999.0.0'))
  const checker = createUpdateChecker({ fetch, now: () => 1_000 })
  const result = await checker.check()
  assert.equal(RUNNING_VERSION, LOCAL_VERSION)
  assert.equal(result.current, LOCAL_VERSION)
  assert.equal(result.installed, '')
  assert.equal(result.latest, '999.0.0')
  assert.equal(result.hasUpdate, true)
  assert.equal(result.restartRequired, false)
  assert.equal(result.checkedAt, 1_000)
  assert.equal(result.updating, false, 'the default check reports no in-page update running')
  assert.equal(result.error, undefined)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].init?.signal, 'the manifest request must be bounded by an abort signal')
})

test('every update check answer carries a live updating flag, never baked into the cache', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  let clock = 1_000
  let updating = false
  const { calls, fetch } = fakeFetch(() => manifestResponse('999.0.0'))
  const checker = createUpdateChecker({ fetch, now: () => clock, isUpdating: () => updating })

  const idle = await checker.check()
  assert.equal(idle.updating, false)
  assert.equal(calls.length, 1)

  // Cached base answer + live flag: a running update stays visible through the
  // one-minute cache without re-fetching the manifest.
  updating = true
  const duringRun = await checker.check()
  assert.equal(duringRun.updating, true)
  assert.equal(duringRun.hasUpdate, true)
  assert.equal(duringRun.installed, '')
  assert.equal(calls.length, 1, 'the cached comparison is reused while the Host reports updating')

  updating = false
  const afterRun = await checker.check()
  assert.equal(afterRun.updating, false)
  assert.equal(calls.length, 1, 'the live flag was never stored in the cache')

  // A fresh probe carries the live flag too.
  clock += 61_000
  updating = true
  const probed = await checker.check()
  assert.equal(probed.updating, true)
  assert.equal(probed.hasUpdate, true)
  assert.equal(calls.length, 2)
  const cachedAgain = await checker.check()
  assert.equal(cachedAgain.updating, true, 'a cached base answer still reports the live updating flag')
  assert.equal(calls.length, 2)
})

test('a throwing isUpdating counts as not updating', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  const { fetch } = fakeFetch(() => manifestResponse('999.0.0'))
  const checker = createUpdateChecker({
    fetch,
    now: () => 1,
    isUpdating: () => { throw new Error('runner state unreadable') },
  })
  const probed = await checker.check()
  assert.equal(probed.updating, false)
  assert.equal(probed.hasUpdate, true)
  const cached = await checker.check()
  assert.equal(cached.updating, false)
})

test('update check stays quiet for an equal or older manifest version', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  for (const remote of [LOCAL_VERSION, '0.0.1']) {
    const { fetch } = fakeFetch(() => manifestResponse(remote))
    const result = await createUpdateChecker({ fetch, now: () => 5 }).check()
    assert.equal(result.current, LOCAL_VERSION, remote)
    assert.equal(result.installed, '', remote)
    assert.equal(result.latest, remote)
    assert.equal(result.hasUpdate, false, remote)
    assert.equal(result.restartRequired, false, remote)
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
    assert.equal(result.installed, '', label)
    assert.equal(result.restartRequired, false, label)
    assert.equal(typeof result.error, 'string', label)
    assert.ok(result.error.length > 0, label)
  }
})

test('the installed version drives hasUpdate and restartRequired, even when offline', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  const next = bumpPatch(LOCAL_VERSION)
  const higher = bumpPatch(next)

  // Disk already holds the latest release while the process still runs the older
  // module: no further update, but a restart is required.
  const installedLatest = await createUpdateChecker({
    fetch: fakeFetch(() => manifestResponse(next)).fetch,
    readInstalledVersion: () => next,
    now: () => 1,
  }).check()
  assert.deepEqual(
    {
      current: installedLatest.current,
      installed: installedLatest.installed,
      latest: installedLatest.latest,
      hasUpdate: installedLatest.hasUpdate,
      restartRequired: installedLatest.restartRequired,
    },
    { current: LOCAL_VERSION, installed: next, latest: next, hasUpdate: false, restartRequired: true },
  )

  // A newer manifest still compares against the installed version, so the update
  // offering stays visible alongside the restart reminder.
  const installedBehind = await createUpdateChecker({
    fetch: fakeFetch(() => manifestResponse(higher)).fetch,
    readInstalledVersion: () => next,
    now: () => 1,
  }).check()
  assert.equal(installedBehind.current, LOCAL_VERSION)
  assert.equal(installedBehind.installed, next)
  assert.equal(installedBehind.latest, higher)
  assert.equal(installedBehind.hasUpdate, true)
  assert.equal(installedBehind.restartRequired, true)

  // Offline Host: the failed answer still carries installed + restartRequired so
  // the settings banner can keep prompting for the restart.
  const offline = await createUpdateChecker({
    fetch: async () => { throw new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com') },
    readInstalledVersion: () => next,
    now: () => 1,
  }).check()
  assert.equal(offline.current, LOCAL_VERSION)
  assert.equal(offline.installed, next)
  assert.equal(offline.latest, null)
  assert.equal(offline.hasUpdate, false)
  assert.equal(offline.restartRequired, true)
  assert.equal(typeof offline.error, 'string')
})

test('an unreadable or invalid installed version falls back to the running version compare', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  const next = bumpPatch(LOCAL_VERSION)
  const cases = [
    ['default', {}],
    ['empty', { readInstalledVersion: () => '' }],
    ['invalid', { readInstalledVersion: () => 'not-a-version' }],
    ['non-string', { readInstalledVersion: () => null }],
    ['throwing', { readInstalledVersion: () => { throw new Error('EACCES: permission denied') } }],
  ]
  for (const [label, internals] of cases) {
    const { fetch } = fakeFetch(() => manifestResponse(next))
    const result = await createUpdateChecker({ fetch, now: () => 3, ...internals }).check()
    assert.equal(result.current, LOCAL_VERSION, label)
    assert.equal(result.installed, '', label)
    assert.equal(result.restartRequired, false, label)
    assert.equal(result.hasUpdate, true, label)
    assert.equal(result.error, undefined, label)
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

test('a check in flight across invalidate() re-probes instead of returning or caching its pre-update answer', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  let clock = 1_000
  let installed = '0.44.3'
  let releaseFetch
  let fetches = 0
  const fetch = async () => {
    fetches += 1
    if (fetches === 1) return new Promise((resolve) => { releaseFetch = () => resolve(manifestResponse('0.44.4')) })
    return manifestResponse('0.44.4')
  }
  const checker = createUpdateChecker({
    fetch,
    now: () => clock,
    readLocalVersion: () => '0.44.3',
    readInstalledVersion: () => installed,
  })

  // A card mount probes the pre-update disk; pnpm finishes the update while
  // that probe's manifest fetch is still pending.
  const inFlight = checker.check()
  installed = '0.44.4'
  checker.invalidate()
  releaseFetch()
  const settled = await inFlight
  assert.equal(fetches, 2, 'an invalidated probe must re-probe before answering')
  assert.equal(settled.current, '0.44.3')
  assert.equal(settled.installed, '0.44.4', 'a polling card must never settle on the pre-update snapshot')
  assert.equal(settled.restartRequired, true)
  assert.equal(settled.hasUpdate, false)

  clock += 1_000
  const cachedFresh = await checker.check()
  assert.equal(fetches, 2, 'only the fresh answer is cached')
  assert.equal(cachedFresh.current, '0.44.3')
  assert.equal(cachedFresh.installed, '0.44.4')
  assert.equal(cachedFresh.restartRequired, true)
})

test('a probe that keeps spanning invalidations reports updating so polling continues', async () => {
  const { createUpdateChecker } = await import('../plugin/lib/update-check.js')
  let clock = 1_000
  let installed = '0.44.3'
  let updating = true
  let releaseFirst
  let releaseSecond
  let notifySecond
  const secondStarted = new Promise((resolve) => { notifySecond = resolve })
  let fetches = 0
  const fetch = async () => {
    fetches += 1
    if (fetches === 1) return new Promise((resolve) => { releaseFirst = () => resolve(manifestResponse('0.44.4')) })
    if (fetches === 2) {
      notifySecond()
      return new Promise((resolve) => { releaseSecond = () => resolve(manifestResponse('0.44.4')) })
    }
    return manifestResponse('0.44.4')
  }
  const checker = createUpdateChecker({
    fetch,
    now: () => clock,
    readLocalVersion: () => '0.44.3',
    readInstalledVersion: () => installed,
    isUpdating: () => updating,
  })

  checker.invalidate() // update starts
  const inFlight = checker.check()
  // The update finishes while the first probe is still waiting on the manifest.
  updating = false
  installed = '0.44.4'
  checker.invalidate()
  releaseFirst()
  await secondStarted
  checker.invalidate() // another invalidation lands during the re-probe
  releaseSecond()

  const waiting = await inFlight
  assert.equal(fetches, 2)
  assert.equal(waiting.updating, true, 'an unsettled probe keeps a polling card polling')
  assert.equal(installed, '0.44.4')

  clock += 1_000
  const fresh = await checker.check()
  assert.equal(fetches, 3, 'nothing from an invalidated probe was cached')
  assert.equal(fresh.updating, false)
  assert.equal(fresh.installed, '0.44.4')
  assert.equal(fresh.restartRequired, true)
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
      return Promise.resolve({
        current: LOCAL_VERSION,
        installed: '',
        latest: '999.0.0',
        hasUpdate: true,
        restartRequired: false,
        checkedAt: 42,
      })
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
    assert.equal(answer.value.current, LOCAL_VERSION)
    assert.equal(typeof answer.value.installed, 'string')
    assert.equal(typeof answer.value.restartRequired, 'boolean')
    assert.equal(answer.value.hasUpdate, true)
    assert.equal(answer.value.latest, '999.0.0')
    assert.equal(answer.value.updating, false, 'the applied channel reports the live in-page update flag')
    assert.deepEqual(seen, [UPDATE_MANIFEST_URL])
  } finally {
    globalThis.fetch = original
  }
})

test('applied /easydev update/check keeps current on the running version and derives installed / restartRequired from the profile on disk', async () => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { apply: applySettingsRpc } = await import('../plugin/settings-rpc.js')
  const next = bumpPatch(LOCAL_VERSION)
  const higher = bumpPatch(next)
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
  writeInstalled(LOCAL_VERSION)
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
  let manifestVersion = next
  globalThis.fetch = async () => manifestResponse(manifestVersion)
  try {
    applySettingsRpc(ctx)
    const handler = registered[0].handler
    const before = await handler('update/check', {}, rpcSignal(), ownerPeer)
    assert.equal(before.ok, true)
    assert.deepEqual(
      {
        current: before.value.current,
        installed: before.value.installed,
        latest: before.value.latest,
        hasUpdate: before.value.hasUpdate,
        restartRequired: before.value.restartRequired,
        updating: before.value.updating,
      },
      { current: LOCAL_VERSION, installed: LOCAL_VERSION, latest: next, hasUpdate: true, restartRequired: false, updating: false },
    )

    // pnpm update swaps the installed package on disk: the next (uncached) check
    // keeps `current` on the loaded module version, moves `installed` to the new
    // version and flips the derived restart flag.
    writeInstalled(next)
    const after = await handler('update/check', { refresh: true }, rpcSignal(), ownerPeer)
    assert.equal(after.ok, true)
    assert.deepEqual(
      {
        current: after.value.current,
        installed: after.value.installed,
        latest: after.value.latest,
        hasUpdate: after.value.hasUpdate,
        restartRequired: after.value.restartRequired,
      },
      { current: LOCAL_VERSION, installed: next, latest: next, hasUpdate: false, restartRequired: true },
    )

    // A newer published release than the installed one is still offered.
    manifestVersion = higher
    const ahead = await handler('update/check', { refresh: true }, rpcSignal(), ownerPeer)
    assert.equal(ahead.ok, true)
    assert.equal(ahead.value.current, LOCAL_VERSION)
    assert.equal(ahead.value.installed, next)
    assert.equal(ahead.value.latest, higher)
    assert.equal(ahead.value.hasUpdate, true)
    assert.equal(ahead.value.restartRequired, true)
  } finally {
    globalThis.fetch = original
    rmSync(root, { recursive: true, force: true })
  }
})

test('applied /easydev update/check reports only the live comparison (no persisted restart state)', async () => {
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
    assert.equal(Object.hasOwn(answer.value, 'restartRequired'), true)
    assert.equal(Object.hasOwn(answer.value, 'pendingRestart'), false, 'update/check must not carry persisted restart state')
  } finally {
    globalThis.fetch = original
  }
})
