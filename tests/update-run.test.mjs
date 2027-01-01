import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  PROFILE_LOCK_WAIT_MS,
  UPDATE_TIMEOUT_MS,
  createProfileUpdater,
  resolveBundledPnpm,
  resolveProfileDir,
  runInstalledUpdate,
} from '../plugin/lib/update-run.js'

const FAKE_UPDATE_SCRIPT = [
  "import { readFileSync, writeFileSync } from 'node:fs'",
  "const mode = process.env.UPDATE_TEST_MODE || 'update'",
  'if (process.env.UPDATE_TEST_PROBE) {',
  '  writeFileSync(process.env.UPDATE_TEST_PROBE, JSON.stringify({',
  '    argv: process.argv.slice(2),',
  '    cwd: process.cwd(),',
  '    npmExecPath: process.env.npm_execpath,',
  '    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,',
  '  }))',
  '}',
  'if (process.env.UPDATE_TEST_COUNT) {',
  '  let count = 0',
  '  try { count = Number(readFileSync(process.env.UPDATE_TEST_COUNT, "utf8")) || 0 } catch {}',
  '  writeFileSync(process.env.UPDATE_TEST_COUNT, String(count + 1))',
  '}',
  'const bump = () => {',
  "  const file = 'node_modules/@local/easydev/package.json'",
  "  const manifest = JSON.parse(readFileSync(file, 'utf8'))",
  "  manifest.version = '0.44.4'",
  "  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\\n')",
  '}',
  "if (mode === 'fail') {",
  "  console.error('fake update failure')",
  '  process.exit(1)',
  '}',
  "if (mode === 'bump-fail') {",
  '  bump()',
  "  console.error('fake post-install failure')",
  '  process.exit(1)',
  '}',
  "if (mode === 'bump-hang') {",
  '  bump()',
  '  setInterval(() => {}, 1000)',
  '}',
  "if (mode === 'update') bump()",
].join('\n')

const RECORD_KEYS = ['after', 'at', 'before', 'code', 'detail', 'durationMs', 'ok', 'status']

function makeProfileFixture() {
  const root = mkdtempSync(join(tmpdir(), 'easydev-update-run-'))
  const profileDir = join(root, 'profile')
  const packageDir = join(profileDir, 'node_modules', '@local', 'easydev')
  mkdirSync(join(packageDir, 'scripts'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['@local/easydev'] } },
    dependencies: { '@local/easydev': 'github:chenpey/easydev' },
  }, null, 2) + '\n')
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: '@local/easydev', version: '0.44.3' }, null, 2) + '\n')
  writeFileSync(join(packageDir, 'scripts', 'easydev-update.mjs'), FAKE_UPDATE_SCRIPT)
  return {
    root,
    profileDir,
    pnpmPath: join(root, 'pnpm.mjs'),
    probePath: join(root, 'probe.json'),
    countPath: join(root, 'count.txt'),
    recordPath: join(root, 'cache', 'easydev', 'update-last.json'),
    lockPath: join(profileDir, 'package.json.lock'),
    runFile: join(profileDir, '.plugin-manager', 'run.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function freshState() {
  return { inFlight: false, promise: null }
}

function readRecord(fixture) {
  return JSON.parse(readFileSync(fixture.recordPath, 'utf8'))
}

function makeUpdater(fixture, { mode = 'update', state = freshState(), ...overrides } = {}) {
  return createProfileUpdater({
    profileDir: fixture.profileDir,
    pnpmPath: fixture.pnpmPath,
    env: { ...process.env, UPDATE_TEST_MODE: mode, UPDATE_TEST_COUNT: fixture.countPath },
    state,
    recordPath: fixture.recordPath,
    ...overrides,
  })
}

test('update runner installs a newer EasyDev and reports the new version, like the terminal command', async () => {
  const fixture = makeProfileFixture()
  try {
    const state = freshState()
    const updater = createProfileUpdater({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'update', UPDATE_TEST_PROBE: fixture.probePath },
      state,
      recordPath: fixture.recordPath,
    })

    assert.equal(UPDATE_TIMEOUT_MS, 300_000, 'the Host timeout must cover pnpm post-update finalization')
    assert.equal(PROFILE_LOCK_WAIT_MS, 30_000)
    assert.equal(updater.isUpdating(), false)

    const result = await updater.runUpdate()
    assert.deepEqual(result, { status: 'updated', before: '0.44.3', after: '0.44.4' })
    assert.equal(state.inFlight, false)
    assert.equal(state.promise, null)
    assert.equal(updater.isUpdating(), false)
    assert.equal(existsSync(fixture.lockPath), false, 'the profile lock is released')

    const probe = JSON.parse(readFileSync(fixture.probePath, 'utf8'))
    assert.equal(realpathSync(probe.cwd), realpathSync(fixture.profileDir))
    assert.equal(probe.npmExecPath, fixture.pnpmPath)
    assert.equal(probe.electronRunAsNode, '1')

    // Nothing is kept in Host memory: the updater exposes only the run itself
    // plus the live in-flight probe, so a later check re-reads the installed
    // version from disk instead.
    assert.deepEqual(Object.keys(updater), ['runUpdate', 'isUpdating'])

    // The outcome is recorded for diagnostics with the fixed field set.
    const record = readRecord(fixture)
    assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS)
    assert.equal(record.ok, true)
    assert.equal(record.status, 'updated')
    assert.equal(record.code, null)
    assert.equal(record.detail, null)
    assert.equal(record.before, '0.44.3')
    assert.equal(record.after, '0.44.4')
    assert.equal(typeof record.durationMs, 'number')
    assert.ok(record.durationMs >= 0)
    assert.equal(Number.isNaN(Date.parse(record.at)), false, `at must be an ISO timestamp, got ${record.at}`)
  } finally {
    fixture.cleanup()
  }
})

test('update runner reports up-to-date without touching the installed files', async () => {
  const fixture = makeProfileFixture()
  try {
    const state = freshState()
    const updater = createProfileUpdater({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'noop' },
      state,
      recordPath: fixture.recordPath,
    })
    const result = await updater.runUpdate()
    assert.deepEqual(result, { status: 'up-to-date', before: '0.44.3', after: '0.44.3' })
    assert.equal(state.inFlight, false)
    const record = readRecord(fixture)
    assert.equal(record.ok, true)
    assert.equal(record.status, 'up-to-date')
    assert.equal(record.code, null)
    assert.equal(record.before, '0.44.3')
    assert.equal(record.after, '0.44.3')
  } finally {
    fixture.cleanup()
  }
})

test('update runner surfaces command failure and releases its lock/in-flight flags', async () => {
  const fixture = makeProfileFixture()
  try {
    const state = freshState()
    const updater = createProfileUpdater({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'fail' },
      state,
      recordPath: fixture.recordPath,
    })
    await assert.rejects(() => updater.runUpdate(), /更新 EasyDev 失败：.*fake update failure/su)
    assert.equal(state.inFlight, false)
    assert.equal(state.promise, null)
    assert.equal(updater.isUpdating(), false)
    assert.equal(existsSync(fixture.lockPath), false)

    const record = readRecord(fixture)
    assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS)
    assert.equal(record.ok, false)
    assert.equal(record.status, null)
    assert.equal(record.code, 'update-failed')
    assert.match(record.detail, /更新 EasyDev 失败：.*fake update failure/su)
    assert.equal(record.detail.includes('    at '), false, 'the record detail must not carry a stack trace')
    assert.equal(record.before, '0.44.3')
    assert.equal(record.after, '0.44.3')
    assert.equal(typeof record.durationMs, 'number')
    assert.ok(record.durationMs >= 0)
    assert.equal(Number.isNaN(Date.parse(record.at)), false)
  } finally {
    fixture.cleanup()
  }
})

test('update runner refuses to run while another profile operation holds package.json.lock', async () => {
  const fixture = makeProfileFixture()
  try {
    writeFileSync(fixture.lockPath, `${process.pid}\n`)
    const state = freshState()
    const updater = createProfileUpdater({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'update', UPDATE_TEST_PROBE: fixture.probePath },
      state,
      lockWaitMs: 80,
      recordPath: fixture.recordPath,
    })
    await assert.rejects(() => updater.runUpdate(), /另一个插件管理操作正在进行/u)
    assert.equal(existsSync(fixture.probePath), false, 'the update command must not start while the profile is locked')
    assert.equal(state.inFlight, false)
    assert.equal(state.promise, null)
    assert.equal(updater.isUpdating(), false)
    assert.equal(existsSync(fixture.lockPath), true, 'another owner lock is left untouched')
    assert.equal(readFileSync(fixture.lockPath, 'utf8'), `${process.pid}\n`)
    const record = readRecord(fixture)
    assert.equal(record.ok, false)
    assert.equal(record.status, null)
    assert.equal(record.code, 'profile-locked')
    assert.equal(record.detail, '另一个插件管理操作正在进行，请稍候再试。')
  } finally {
    fixture.cleanup()
  }
})

test('concurrent runUpdate calls share one subprocess and receive the same result', async () => {
  const fixture = makeProfileFixture()
  try {
    const state = freshState()
    const updater = makeUpdater(fixture, { state })
    const first = updater.runUpdate()
    // Marked in flight synchronously, before the first await.
    assert.equal(updater.isUpdating(), true)
    assert.equal(state.inFlight, true)
    const pending = state.promise
    assert.equal(typeof pending?.then, 'function')
    const second = updater.runUpdate()
    assert.equal(state.promise, pending, 'the second call joins the in-flight run instead of replacing it')
    const [left, right] = await Promise.all([first, second])
    assert.deepEqual(left, { status: 'updated', before: '0.44.3', after: '0.44.4' })
    assert.deepEqual(right, left)
    assert.equal(readFileSync(fixture.countPath, 'utf8'), '1', 'only one update subprocess may run')
    assert.equal(updater.isUpdating(), false)
    assert.equal(state.inFlight, false)
    assert.equal(state.promise, null)
    assert.equal(existsSync(fixture.lockPath), false)
  } finally {
    fixture.cleanup()
  }
})

test('concurrent runUpdate calls share one failing subprocess and both reject with the same error', async () => {
  const fixture = makeProfileFixture()
  try {
    const state = freshState()
    const updater = makeUpdater(fixture, { mode: 'fail', state })
    const first = updater.runUpdate()
    const second = updater.runUpdate()
    const outcomes = await Promise.allSettled([first, second])
    for (const outcome of outcomes) {
      assert.equal(outcome.status, 'rejected')
      assert.match(outcome.reason.message, /更新 EasyDev 失败：.*fake update failure/su)
      assert.equal(outcome.reason.code, 'update-failed')
    }
    assert.equal(outcomes[0].reason, outcomes[1].reason, 'both callers see the very same failure')
    assert.equal(readFileSync(fixture.countPath, 'utf8'), '1')
    assert.equal(state.inFlight, false)
    assert.equal(state.promise, null)
    assert.equal(updater.isUpdating(), false)
  } finally {
    fixture.cleanup()
  }
})

test('a legacy external state carrying only { inFlight } keeps the update-in-progress refusal', async () => {
  const fixture = makeProfileFixture()
  try {
    const updater = makeUpdater(fixture, { state: { inFlight: true } })
    await assert.rejects(
      () => updater.runUpdate(),
      error => error?.code === 'update-in-progress' && /EasyDev 正在更新，请稍候再试。/u.test(error.message),
    )
    assert.equal(existsSync(fixture.probePath), false)
    assert.equal(existsSync(fixture.recordPath), false, 'a refused run did not execute, so nothing is recorded')
  } finally {
    fixture.cleanup()
  }
})

test('update runner waits out a short-lived profile lock holder instead of failing', async () => {
  const fixture = makeProfileFixture()
  try {
    writeFileSync(fixture.lockPath, `${process.pid}\n`)
    const timer = setTimeout(() => rmSync(fixture.lockPath, { force: true }), 40)
    try {
      const updater = makeUpdater(fixture, { lockWaitMs: 3_000 })
      const result = await updater.runUpdate()
      assert.deepEqual(result, { status: 'updated', before: '0.44.3', after: '0.44.4' })
      assert.equal(existsSync(fixture.lockPath), false, 'our own lock is released after the update')
    } finally {
      clearTimeout(timer)
    }
  } finally {
    fixture.cleanup()
  }
})

test('update runner removes a stale lock left by a dead pid without spending any wait budget', async () => {
  const fixture = makeProfileFixture()
  try {
    writeFileSync(fixture.lockPath, '999999\n')
    const updater = makeUpdater(fixture, { isAlive: () => false, lockWaitMs: 0 })
    const result = await updater.runUpdate()
    assert.deepEqual(result, { status: 'updated', before: '0.44.3', after: '0.44.4' })
    assert.equal(existsSync(fixture.lockPath), false)
  } finally {
    fixture.cleanup()
  }
})

test('update runner waits for an active plugin-manager run.json to finish before spawning', async () => {
  const fixture = makeProfileFixture()
  try {
    mkdirSync(dirname(fixture.runFile), { recursive: true })
    writeFileSync(fixture.runFile, JSON.stringify({ pid: process.pid, grouped: false }))
    const timer = setTimeout(() => rmSync(fixture.runFile, { force: true }), 40)
    try {
      const updater = makeUpdater(fixture, { lockWaitMs: 3_000 })
      const result = await updater.runUpdate()
      assert.deepEqual(result, { status: 'updated', before: '0.44.3', after: '0.44.4' })
      assert.equal(existsSync(fixture.lockPath), false)
    } finally {
      clearTimeout(timer)
    }
  } finally {
    fixture.cleanup()
  }
})

test('an active plugin-manager run.json that never clears times out as profile-locked and releases our own lock', async () => {
  const fixture = makeProfileFixture()
  try {
    mkdirSync(dirname(fixture.runFile), { recursive: true })
    writeFileSync(fixture.runFile, JSON.stringify({ pid: process.pid, grouped: false }))
    const updater = makeUpdater(fixture, { lockWaitMs: 80 })
    await assert.rejects(() => updater.runUpdate(), /另一个插件管理操作正在进行/u)
    assert.equal(existsSync(fixture.probePath), false, 'no update subprocess may start while a run is active')
    assert.equal(existsSync(fixture.lockPath), false, 'the lock we created ourselves is released')
    assert.equal(existsSync(fixture.runFile), true, 'the foreign run.json is left untouched')
    assert.equal(readRecord(fixture).code, 'profile-locked')
  } finally {
    fixture.cleanup()
  }
})

test('a failed update that still changed the installed version is reported as updated', async () => {
  const fixture = makeProfileFixture()
  try {
    const updater = makeUpdater(fixture, { mode: 'bump-fail' })
    const result = await updater.runUpdate()
    assert.deepEqual(result, { status: 'updated', before: '0.44.3', after: '0.44.4' })
    const record = readRecord(fixture)
    assert.equal(record.ok, true)
    assert.equal(record.status, 'updated')
    assert.equal(record.code, null)
    assert.equal(record.before, '0.44.3')
    assert.equal(record.after, '0.44.4')
  } finally {
    fixture.cleanup()
  }
})

test('a timed-out update child that already replaced the package is reported as updated', async () => {
  const fixture = makeProfileFixture()
  try {
    const result = await runInstalledUpdate({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'bump-hang' },
      timeoutMs: 250,
      killGraceMs: 50,
      killSettleMs: 500,
    })
    assert.deepEqual(result, { ok: true, before: '0.44.3', after: '0.44.4' })
  } finally {
    fixture.cleanup()
  }
})

test('update target resolution uses Context profile dir and the DSH bundled pnpm layout', () => {
  const dir = join('/Users', 'someone', '.dsh', 'profiles', 'desktop')
  const resolved = resolveProfileDir({
    ctx: { get: key => (key === 'profileContext' ? { dir } : undefined) },
    exists: file => file === join(dir, 'package.json') || file === join(dir, 'node_modules'),
    readPackage: () => ({ dsh: { profile: { bundles: [] } } }),
  })
  assert.equal(resolved, dir)

  const execPath = join('/App', 'Contents', 'MacOS', 'DeepSeek Harness')
  const bundled = join('/App', 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
  assert.equal(resolveBundledPnpm({ execPath, env: {}, exists: file => file === bundled }), bundled)
  assert.equal(
    resolveBundledPnpm({ execPath: '/nonexistent/node', env: { npm_execpath: '/custom/pnpm.mjs' }, exists: file => file === '/custom/pnpm.mjs' }),
    '/custom/pnpm.mjs',
  )
})
