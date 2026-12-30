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
  // Fake pnpm: `update` bumps the installed version so the wrapper prints the change.
  const fakePnpm = join(root, 'pnpm.mjs')
  writeFileSync(fakePnpm, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const manifest = JSON.parse(readFileSync('node_modules/@local/easydev/package.json', 'utf8'))",
    "manifest.version = '0.7.0'",
    "writeFileSync('node_modules/@local/easydev/package.json', JSON.stringify(manifest, null, 2) + '\\n')",
  ].join('\n'))
  return { root, dshHome, profileDir, packageDir: realPackageDir, fakePnpm, probe: join(root, 'probe.json'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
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
