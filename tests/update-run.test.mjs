import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createProfileUpdater,
  resolveBundledPnpm,
  resolveProfileDir,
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
  "if (mode === 'fail') {",
  "  console.error('fake update failure')",
  '  process.exit(1)',
  '}',
  "if (mode === 'update') {",
  "  const file = 'node_modules/@local/easydev/package.json'",
  "  const manifest = JSON.parse(readFileSync(file, 'utf8'))",
  "  manifest.version = '0.44.4'",
  "  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\\n')",
  '}',
].join('\n')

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
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function freshState() {
  return { inFlight: false, pendingRestart: null }
}

test('update runner installs a newer EasyDev, sets pendingRestart, and keeps the notice on later checks', async () => {
  const fixture = makeProfileFixture()
  try {
    const state = freshState()
    const updater = createProfileUpdater({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'update', UPDATE_TEST_PROBE: fixture.probePath },
      now: () => 1234,
      state,
    })
    const checkBefore = { current: '0.44.3', latest: '0.44.4', hasUpdate: true, checkedAt: 10 }
    assert.equal(updater.decorateCheck(checkBefore), checkBefore, 'no pending notice before the update')

    const result = await updater.runUpdate()
    const pendingRestart = { from: '0.44.3', to: '0.44.4', updatedAt: 1234 }
    assert.deepEqual(result, {
      status: 'updated',
      from: '0.44.3',
      to: '0.44.4',
      restartRequired: true,
      pendingRestart,
    })
    assert.deepEqual(state.pendingRestart, pendingRestart)
    assert.equal(state.inFlight, false)
    assert.equal(existsSync(join(fixture.profileDir, 'package.json.lock')), false, 'the profile lock is released')

    const probe = JSON.parse(readFileSync(fixture.probePath, 'utf8'))
    assert.equal(realpathSync(probe.cwd), realpathSync(fixture.profileDir))
    assert.equal(probe.npmExecPath, fixture.pnpmPath)
    assert.equal(probe.electronRunAsNode, '1')

    // Later checks (including a page reload or an offline check) keep the notice.
    assert.deepEqual(updater.decorateCheck(checkBefore), { ...checkBefore, pendingRestart })
    assert.deepEqual(updater.decorateCheck({ current: '0.44.4', latest: null, hasUpdate: false, checkedAt: 20, error: 'offline' }), {
      current: '0.44.4', latest: null, hasUpdate: false, checkedAt: 20, error: 'offline', pendingRestart,
    })
    assert.deepEqual(updater.getPendingRestart(), pendingRestart)

    // A second in-page update is refused before touching the profile again.
    await assert.rejects(() => updater.runUpdate(), /请先重启 DSH 使新版本生效/u)
    assert.equal(state.inFlight, false)
  } finally {
    fixture.cleanup()
  }
})

test('update runner reports up-to-date without setting a restart notice', async () => {
  const fixture = makeProfileFixture()
  try {
    const state = freshState()
    const updater = createProfileUpdater({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'noop' },
      state,
    })
    const result = await updater.runUpdate()
    assert.deepEqual(result, { status: 'up-to-date', current: '0.44.3' })
    assert.equal(state.pendingRestart, null)
    assert.equal(state.inFlight, false)
    const check = { current: '0.44.3', latest: '0.44.3', hasUpdate: false, checkedAt: 1 }
    assert.equal(updater.decorateCheck(check), check)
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
    })
    await assert.rejects(() => updater.runUpdate(), /更新 EasyDev 失败：.*fake update failure/su)
    assert.equal(state.pendingRestart, null)
    assert.equal(state.inFlight, false)
    assert.equal(existsSync(join(fixture.profileDir, 'package.json.lock')), false)
  } finally {
    fixture.cleanup()
  }
})

test('update runner refuses to run while another profile operation holds package.json.lock', async () => {
  const fixture = makeProfileFixture()
  try {
    writeFileSync(join(fixture.profileDir, 'package.json.lock'), `${process.pid}\n`)
    const state = freshState()
    const updater = createProfileUpdater({
      profileDir: fixture.profileDir,
      pnpmPath: fixture.pnpmPath,
      env: { ...process.env, UPDATE_TEST_MODE: 'update', UPDATE_TEST_PROBE: fixture.probePath },
      state,
    })
    await assert.rejects(() => updater.runUpdate(), /另一个插件管理操作正在进行/u)
    assert.equal(existsSync(fixture.probePath), false, 'the update command must not start while the profile is locked')
    assert.equal(state.inFlight, false)
    assert.equal(existsSync(join(fixture.profileDir, 'package.json.lock')), true, 'another owner lock is left untouched')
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
