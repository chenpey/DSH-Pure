import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, resolveDshHome, syncGlobalRules } from '../plugin/rules-sync.js'
import { applySync } from '../plugin/lib/rules-sync-core.js'

const REPO_RULES = readFileSync(new URL('../rules/AGENTS.md', import.meta.url), 'utf8')

function makeHome() {
  const root = mkdtempSync(join(tmpdir(), 'easydev-rules-sync-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  mkdirSync(dshHome, { recursive: true })
  return { root, home, dshHome, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('syncGlobalRules writes the managed AGENTS.md when it is missing', () => {
  const fixture = makeHome()
  try {
    const result = syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(result.applied, true)
    assert.equal(result.blocked, false)
    const written = readFileSync(join(fixture.dshHome, 'AGENTS.md'), 'utf8')
    assert.equal(written, REPO_RULES)
    assert.ok(written.startsWith('<!-- easydev:managed'))
    assert.ok(result.backupDir && existsSync(result.backupDir))
  } finally {
    fixture.cleanup()
  }
})

test('syncGlobalRules is a no-op once the file is in sync', () => {
  const fixture = makeHome()
  try {
    syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    const second = syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    assert.deepEqual({ inSync: second.inSync, applied: second.applied, blocked: second.blocked }, { inSync: true, applied: false, blocked: false })
    assert.deepEqual(second.actions, [])
    assert.equal(second.backupDir, null)
  } finally {
    fixture.cleanup()
  }
})

test('syncGlobalRules refreshes a stale managed AGENTS.md', () => {
  const fixture = makeHome()
  try {
    writeFileSync(join(fixture.dshHome, 'AGENTS.md'), '<!-- easydev:managed source=rules/base.md+rules/profile-fullstack.md -->\n# old rules\n')
    const result = syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(result.applied, true)
    assert.equal(readFileSync(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), REPO_RULES)
  } finally {
    fixture.cleanup()
  }
})

test('syncGlobalRules never overwrites an unmanaged AGENTS.md or a symlink', () => {
  const fixture = makeHome()
  try {
    const unmanaged = join(fixture.dshHome, 'AGENTS.md')
    writeFileSync(unmanaged, '# my own rules\n')
    const skipped = syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(skipped.applied, false)
    assert.match(skipped.skipped, /unmanaged AGENTS\.md/u)
    assert.equal(readFileSync(unmanaged, 'utf8'), '# my own rules\n')

    rmSync(unmanaged)
    const target = join(fixture.root, 'somewhere.md')
    writeFileSync(target, '# elsewhere\n')
    symlinkSync(target, unmanaged)
    const linked = syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(linked.applied, false)
    assert.match(linked.skipped, /symlink/u)
    assert.equal(lstatSync(unmanaged).isSymbolicLink(), true)
    assert.equal(readFileSync(target, 'utf8'), '# elsewhere\n')
  } finally {
    fixture.cleanup()
  }
})

test('syncGlobalRules leaves shadowed skill copies to the explicit sync tool and never takes over symlinks', () => {
  const fixture = makeHome()
  try {
    const shadow = join(fixture.home, '.agents', 'skills', 'easydev')
    mkdirSync(shadow, { recursive: true })
    writeFileSync(join(shadow, 'SKILL.md'), '---\nname: easydev\n---\n# copy\n')
    const external = join(fixture.root, '.config', 'agent-rules')
    mkdirSync(external, { recursive: true })
    writeFileSync(join(external, 'AGENTS.md'), '# external rules\n')
    symlinkSync(join(external, 'AGENTS.md'), join(fixture.dshHome, 'AGENTS.md'))

    const auto = syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(auto.applied, false)
    assert.match(auto.skipped, /symlink/u)
    assert.equal(lstatSync(join(fixture.dshHome, 'AGENTS.md')).isSymbolicLink(), true, 'symlinks are never replaced automatically')
    assert.equal(existsSync(join(shadow, 'SKILL.md')), true, 'the shadowed skill copy stays for easydev-sync')

    const blocked = applySync({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(blocked.applied, false)
    assert.equal(blocked.blocked, true)
    assert.equal(lstatSync(join(fixture.dshHome, 'AGENTS.md')).isSymbolicLink(), true, 'explicit sync also refuses to overwrite symlinks')

    rmSync(join(fixture.dshHome, 'AGENTS.md'))
    const explicit = applySync({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(explicit.applied, true)
    assert.equal(lstatSync(join(fixture.dshHome, 'AGENTS.md')).isFile(), true)
    assert.equal(existsSync(shadow), false)
  } finally {
    fixture.cleanup()
  }
})

test('syncGlobalRules leaves a marker-less legacy rules file alone', () => {
  const fixture = makeHome()
  try {
    const target = join(fixture.dshHome, 'AGENTS.md')
    writeFileSync(target, '# 全局工作规则\n\n**最高原则：正确性与安全优于速度。**\n')
    const result = syncGlobalRules({ home: fixture.home, dshHome: fixture.dshHome })
    assert.equal(result.applied, false)
    assert.match(result.skipped, /unmanaged AGENTS\.md/u)
    assert.equal(readFileSync(target, 'utf8').startsWith('# 全局工作规则'), true)
  } finally {
    fixture.cleanup()
  }
})

test('the rules-sync plugin entry writes once, stays silent when in sync and never throws', () => {
  const fixture = makeHome()
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = fixture.dshHome
    const logs = []
    const ctx = { logger: { info: message => logs.push(`info:${message}`), warn: message => logs.push(`warn:${message}`) } }
    apply(ctx)
    assert.equal(readFileSync(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), REPO_RULES)
    assert.match(logs[0], /已写入全局规则/u)
    apply(ctx)
    assert.equal(logs.length, 1, 'a second load in sync must stay silent')
    rmSync(join(fixture.dshHome, 'AGENTS.md'))
    writeFileSync(join(fixture.dshHome, 'AGENTS.md'), '# mine\n')
    apply(ctx)
    assert.match(logs.at(-1), /跳过全局规则同步/u)
    assert.equal(readFileSync(join(fixture.dshHome, 'AGENTS.md'), 'utf8'), '# mine\n')
    apply({}) // no logger at all must not throw
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fixture.cleanup()
  }
})

test('resolveDshHome prefers a non-empty DSH_HOME and falls back to ~/.dsh', () => {
  const fixture = makeHome()
  const previous = process.env.DSH_HOME
  try {
    delete process.env.DSH_HOME
    assert.equal(resolveDshHome(fixture.home), fixture.dshHome)
    process.env.DSH_HOME = '   '
    assert.equal(resolveDshHome(fixture.home), fixture.dshHome)
    process.env.DSH_HOME = join(fixture.root, 'custom')
    assert.equal(resolveDshHome(fixture.home), join(fixture.root, 'custom'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fixture.cleanup()
  }
})

test('resolveDshHome follows the profile layout only when preferProfile is set', () => {
  const fixture = makeHome()
  const previous = process.env.DSH_HOME
  try {
    const profileDir = join(fixture.home, 'profiles', 'desktop')
    mkdirSync(profileDir, { recursive: true })
    const envHome = join(fixture.root, 'custom')
    process.env.DSH_HOME = envHome
    // The sync CLI reads the ambient env first.
    assert.equal(resolveDshHome(fixture.home), envHome)
    // Install/update/uninstall must never point at another installation.
    assert.equal(resolveDshHome(fixture.home, { profileDir, preferProfile: true }), fixture.home)

    // No `profiles/<name>` layout: env wins, then ~/.dsh.
    const elsewhere = join(fixture.root, 'elsewhere')
    assert.equal(resolveDshHome(fixture.home, { profileDir: elsewhere, preferProfile: true }), envHome)
    delete process.env.DSH_HOME
    assert.equal(resolveDshHome(fixture.home, { profileDir: elsewhere, preferProfile: true }), fixture.dshHome)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fixture.cleanup()
  }
})

test('the rules-sync plugin is mounted and exported', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./rules-sync'], './plugin/rules-sync.js')
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /- id: easydev-rules-sync\n {6}name: '@local\/easydev\/rules-sync'/u)
})

test('the plugin entry swallows a sync failure and only logs a warning', () => {
  const fixture = makeHome()
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = fixture.dshHome
    const logs = []
    const ctx = { logger: { info: message => logs.push(`info:${message}`), warn: message => logs.push(`warn:${message}`) } }
    apply(ctx, { repoRoot: join(fixture.root, 'no-such-package') })
    assert.equal(logs.length, 1)
    assert.match(logs[0], /全局规则同步失败/u)
    assert.equal(existsSync(join(fixture.dshHome, 'AGENTS.md')), false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fixture.cleanup()
  }
})
