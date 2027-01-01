import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const UPDATE = fileURLToPath(new URL('../scripts/easydev-update.mjs', import.meta.url))

function makeProfile({ withSync = true, symlinkPackageDir = false, syncExit = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'easydev-update-'))
  const dshHome = join(root, 'dsh-home')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  const installedPath = join(profileDir, 'node_modules', '@local', 'easydev')
  const storeDir = join(root, 'store', 'easydev')
  const realPackageDir = symlinkPackageDir ? storeDir : installedPath
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(join(realPackageDir, 'scripts'), { recursive: true })
  if (symlinkPackageDir) {
    mkdirSync(join(profileDir, 'node_modules', '@local'), { recursive: true })
    symlinkSync(storeDir, installedPath)
  }
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@local/easydev'] } },
    dependencies: { '@local/easydev': 'github:chenpey/EasyDev' },
  }, null, 2) + '\n')
  writeFileSync(join(realPackageDir, 'package.json'), JSON.stringify({ name: '@local/easydev', version: '0.6.0' }))
  if (withSync) {
    // Stand-in for the real sync tool: records how the freshly installed copy was invoked.
    writeFileSync(join(realPackageDir, 'scripts', 'easydev-sync.mjs'), [
      "import { writeFileSync } from 'node:fs'",
      "writeFileSync(process.env.UPDATE_PROBE, JSON.stringify({ argv: process.argv.slice(2), dshHome: process.env.DSH_HOME, cwd: process.cwd() }))",
      "console.log('probe sync ran')",
      `process.exit(${syncExit})`,
    ].join('\n'))
  }
  // Fake pnpm: `UPDATE_FAKE_PNPM` selects the failure scenario; the default
  // (`update`) bumps the installed version so the wrapper prints the change.
  const fakePnpm = join(root, 'pnpm.mjs')
  writeFileSync(fakePnpm, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const mode = process.env.UPDATE_FAKE_PNPM || 'update'",
    'const count = () => {',
    '  let n = 0',
    "  try { n = Number(readFileSync(process.env.UPDATE_FAKE_PNPM_COUNT, 'utf8')) || 0 } catch {}",
    "  writeFileSync(process.env.UPDATE_FAKE_PNPM_COUNT, String(n + 1))",
    '  return n + 1',
    '}',
    'const bump = () => {',
    "  const manifest = JSON.parse(readFileSync('node_modules/@local/easydev/package.json', 'utf8'))",
    "  manifest.version = '0.7.0'",
    "  writeFileSync('node_modules/@local/easydev/package.json', JSON.stringify(manifest, null, 2) + '\\n')",
    '}',
    "console.log('fake pnpm attempt: ' + mode)",
    "if (mode === 'transient-then-ok') {",
    "  if (count() === 1) {",
    "    console.error('ERR_PNPM_GIT_FETCH_FAILED Could not resolve host: github.com')",
    '    process.exit(1)',
    '  }',
    '  bump()',
    "} else if (mode === 'transient-code-then-ok') {",
    "  if (count() === 1) {",
    "    console.error('ERR_PNPM_GIT_FETCH_FAILED')",
    '    process.exit(1)',
    '  }',
    '  bump()',
    "} else if (mode === 'transient-errno-then-ok') {",
    "  if (count() === 1) {",
    "    console.error('read ECONNRESET')",
    '    process.exit(1)',
    '  }',
    '  bump()',
    "} else if (mode === 'transient-always') {",
    '  count()',
    "  console.error('ERR_PNPM_GIT_FETCH_FAILED Could not resolve host: github.com')",
    '  process.exit(1)',
    "} else if (mode === 'deterministic-fail') {",
    '  count()',
    "  console.error('ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED Refused to prepare git dependency')",
    '  process.exit(1)',
    "} else if (mode === 'bump-then-fail') {",
    '  count()',
    '  bump()',
    "  console.error('ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED Refused to prepare git dependency')",
    '  process.exit(1)',
    '} else {',
    '  bump()',
    '}',
  ].join('\n'))
  return {
    root,
    dshHome,
    profileDir,
    packageDir: realPackageDir,
    fakePnpm,
    probe: join(root, 'probe.json'),
    countFile: join(root, 'pnpm-count.txt'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function runUpdateCli(fixture, extraEnv = {}) {
  return spawnSync(process.execPath, [UPDATE], {
    cwd: fixture.profileDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_execpath: fixture.fakePnpm,
      UPDATE_PROBE: fixture.probe,
      UPDATE_FAKE_PNPM_COUNT: fixture.countFile,
      // Keep retries in the millisecond range for tests.
      EASYDEV_UPDATE_RETRY_DELAYS_MS: '1,1',
      ...extraEnv,
    },
  })
}

test('easydev-update runs the freshly installed sync tool with the profile DSH_HOME', () => {
  const fixture = makeProfile()
  try {
    const result = spawnSync(process.execPath, [UPDATE], {
      cwd: fixture.profileDir,
      encoding: 'utf8',
      env: { ...process.env, npm_execpath: fixture.fakePnpm, UPDATE_PROBE: fixture.probe, DSH_HOME: join(fixture.root, 'stale-env-dsh') },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /EasyDev 已更新：0\.6\.0 → 0\.7\.0/u)
    assert.match(result.stdout, /必须重启 DSH，新版本才会生效/u)
    assert.match(result.stdout, /fake pnpm attempt: update/u, 'the captured pnpm stdout is forwarded verbatim')
    assert.equal(existsSync(fixture.probe), true, 'the installed easydev-sync must have been executed')
    const probe = JSON.parse(readFileSync(fixture.probe, 'utf8'))
    assert.deepEqual(probe.argv, ['--apply'])
    assert.equal(realpathSync(probe.dshHome), realpathSync(fixture.dshHome), 'the profile layout wins over an ambient DSH_HOME')
    assert.equal(realpathSync(probe.cwd), realpathSync(fixture.profileDir))
  } finally {
    fixture.cleanup()
  }
})

test('easydev-update warns instead of failing when the installed sync tool is missing', () => {
  const fixture = makeProfile({ withSync: false })
  try {
    const result = spawnSync(process.execPath, [UPDATE], {
      cwd: fixture.profileDir,
      encoding: 'utf8',
      env: { ...process.env, npm_execpath: fixture.fakePnpm, UPDATE_PROBE: fixture.probe },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /未找到 .*easydev-sync\.mjs，跳过全局规则同步/u)
    assert.equal(existsSync(fixture.probe), false)
  } finally {
    fixture.cleanup()
  }
})

test('the post-update sync still runs when node_modules installs the package as a symlink', () => {
  const fixture = makeProfile({ symlinkPackageDir: true })
  try {
    const result = spawnSync(process.execPath, [UPDATE], {
      cwd: fixture.profileDir,
      encoding: 'utf8',
      env: { ...process.env, npm_execpath: fixture.fakePnpm, UPDATE_PROBE: fixture.probe },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(fixture.probe), true, 'a symlinked package dir must not silence the sync CLI')
    assert.deepEqual(JSON.parse(readFileSync(fixture.probe, 'utf8')).argv, ['--apply'])
  } finally {
    fixture.cleanup()
  }
})

test('a Windows pnpm.cmd launcher fails with an actionable error instead of a spawn attempt', () => {
  const fixture = makeProfile()
  try {
    // Windows hands pnpm over as `pnpm.cmd`, a shell wrapper Node cannot spawn without a shell.
    const fakeCmd = join(fixture.root, 'pnpm.cmd')
    writeFileSync(fakeCmd, '@echo off\r\n')
    const result = spawnSync(process.execPath, [UPDATE], {
      cwd: fixture.profileDir,
      encoding: 'utf8',
      env: { ...process.env, npm_execpath: fakeCmd, UPDATE_PROBE: fixture.probe },
    })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /pnpm\.cmd/u)
    assert.match(result.stderr, /pnpm\.cjs|pnpm\.mjs/u, 'the error must point at a runnable pnpm entry')
    assert.match(result.stderr, /pnpm update @local\/easydev/u, 'the error must offer the manual update command')
    assert.match(result.stderr, /easydev-sync --apply/u, 'the error must offer the follow-up sync command')
    assert.doesNotMatch(result.stderr, /不是 pnpm 入口/u, 'pnpm.cmd is pnpm, just not directly spawnable')
    assert.doesNotMatch(result.stderr, /ENOENT|EINVAL|spawnSync/u, 'pnpm.cmd must not be handed to spawnSync')
    assert.equal(existsSync(fixture.probe), false)
  } finally {
    fixture.cleanup()
  }
})

test('a failing post-update sync warns without failing the update', () => {
  const fixture = makeProfile({ syncExit: 3 })
  try {
    const result = spawnSync(process.execPath, [UPDATE], {
      cwd: fixture.profileDir,
      encoding: 'utf8',
      env: { ...process.env, npm_execpath: fixture.fakePnpm, UPDATE_PROBE: fixture.probe },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /全局规则同步未完成（easydev-sync 退出码 3）/u)
  } finally {
    fixture.cleanup()
  }
})

test('a transient pnpm failure is retried and the update then completes with the sync', () => {
  const fixture = makeProfile()
  try {
    const result = runUpdateCli(fixture, { UPDATE_FAKE_PNPM: 'transient-then-ok' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(fixture.countFile, 'utf8'), '2', 'the transient failure must be retried exactly once')
    assert.match(result.stderr, /第 1 次尝试失败（共 3 次，瞬时错误）/u)
    assert.match(result.stderr, /将于 1ms 后重试/u)
    assert.match(result.stderr, /ERR_PNPM_GIT_FETCH_FAILED/u, 'the captured pnpm stderr is forwarded verbatim')
    assert.match(result.stdout, /EasyDev 已更新：0\.6\.0 → 0\.7\.0/u)
    assert.match(result.stdout, /必须重启 DSH，新版本才会生效/u)
    assert.equal(existsSync(fixture.probe), true, 'the installed sync runs after the retry succeeds')
    assert.deepEqual(JSON.parse(readFileSync(fixture.probe, 'utf8')).argv, ['--apply'])
  } finally {
    fixture.cleanup()
  }
})

test('a bare pnpm transient error code in the output still triggers a retry', () => {
  const fixture = makeProfile()
  try {
    const result = runUpdateCli(fixture, { UPDATE_FAKE_PNPM: 'transient-code-then-ok' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(fixture.countFile, 'utf8'), '2', 'ERR_PNPM_GIT_FETCH_FAILED alone must be classified transient')
    assert.match(result.stderr, /第 1 次尝试失败（共 3 次，瞬时错误）/u)
    assert.match(result.stdout, /EasyDev 已更新：0\.6\.0 → 0\.7\.0/u)
    assert.equal(existsSync(fixture.probe), true)
  } finally {
    fixture.cleanup()
  }
})

test('a bare network errno in the output still triggers a retry', () => {
  const fixture = makeProfile()
  try {
    const result = runUpdateCli(fixture, { UPDATE_FAKE_PNPM: 'transient-errno-then-ok' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(fixture.countFile, 'utf8'), '2', 'a bare ECONNRESET in the output must be classified transient')
    assert.match(result.stderr, /第 1 次尝试失败（共 3 次，瞬时错误）/u)
    assert.match(result.stderr, /read ECONNRESET/u)
    assert.match(result.stdout, /EasyDev 已更新：0\.6\.0 → 0\.7\.0/u)
    assert.equal(existsSync(fixture.probe), true)
  } finally {
    fixture.cleanup()
  }
})

test('a deterministic pnpm failure is not retried and skips the sync', () => {
  const fixture = makeProfile()
  try {
    const result = runUpdateCli(fixture, { UPDATE_FAKE_PNPM: 'deterministic-fail' })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(readFileSync(fixture.countFile, 'utf8'), '1', 'a deterministic failure must never be retried')
    assert.doesNotMatch(result.stderr, /后重试/u, 'no retry hint for a deterministic failure')
    assert.match(result.stderr, /ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED/u)
    assert.equal(existsSync(fixture.probe), false, 'the sync must not run after a failed update')
  } finally {
    fixture.cleanup()
  }
})

test('a failed pnpm run that still changed the installed version counts as a successful update', () => {
  const fixture = makeProfile()
  try {
    const result = runUpdateCli(fixture, { UPDATE_FAKE_PNPM: 'bump-then-fail' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(fixture.countFile, 'utf8'), '1', 'a version change stops retries even for a deterministic error')
    assert.doesNotMatch(result.stderr, /后重试/u)
    assert.match(result.stderr, /视为更新成功/u, 'the recovered update is explained on stderr')
    assert.match(result.stdout, /EasyDev 已更新：0\.6\.0 → 0\.7\.0/u)
    assert.match(result.stdout, /必须重启 DSH，新版本才会生效/u)
    assert.equal(existsSync(fixture.probe), true, 'the freshly installed sync still runs')
    assert.deepEqual(JSON.parse(readFileSync(fixture.probe, 'utf8')).argv, ['--apply'])
  } finally {
    fixture.cleanup()
  }
})

test('a persistent transient failure stops after the bounded attempts and skips the sync', () => {
  const fixture = makeProfile()
  try {
    const result = runUpdateCli(fixture, { UPDATE_FAKE_PNPM: 'transient-always' })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(readFileSync(fixture.countFile, 'utf8'), '3', 'the default retry plan gives 3 attempts (1 + 2 delays)')
    const retryHints = result.stderr.match(/次尝试失败（共 3 次，瞬时错误）/gu) ?? []
    assert.equal(retryHints.length, 2, 'a retry hint is printed before each of the two retries only')
    assert.match(result.stderr, /将于 1ms 后重试/u)
    assert.match(result.stderr, /ERR_PNPM_GIT_FETCH_FAILED/u, 'the last failure output stays visible')
    assert.equal(existsSync(fixture.probe), false, 'the sync must not run when every attempt failed')
  } finally {
    fixture.cleanup()
  }
})
