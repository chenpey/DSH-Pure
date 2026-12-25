import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySync, planSync, rollbackSync } from '../plugin/lib/rules-sync-core.js'
import { isMainModule } from '../scripts/lib/cli-utils.mjs'

test('dsh-pure-sync takes over legacy symlink, removes managed shadowing skills, backs up, and rolls back cleanly', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    const skillsDir = join(fakeHome, '.agents', 'skills')
    const legacyRulesDir = join(fakeHome, '.config', 'agent-rules')
    mkdirSync(dshDir, { recursive: true })
    mkdirSync(legacyRulesDir, { recursive: true })
    writeFileSync(join(legacyRulesDir, 'AGENTS.md'), '# legacy rules\n')
    symlinkSync(join(legacyRulesDir, 'AGENTS.md'), join(dshDir, 'AGENTS.md'))

    // Create managed shadowing skill copy
    const legacyPuredev = join(skillsDir, 'puredev')
    mkdirSync(legacyPuredev, { recursive: true })
    writeFileSync(join(legacyPuredev, 'SKILL.md'), '---\nname: puredev\n---\n# legacy\n')

    const plan = planSync({ home: fakeHome })
    assert.equal(plan.ok, true)
    assert.equal(plan.inSync, false)
    assert.equal(plan.actions.length, 2)

    const applied = applySync({ home: fakeHome })
    assert.equal(applied.applied, true)
    assert.ok(applied.backupDir && existsSync(applied.backupDir))
    assert.equal(lstatSync(join(dshDir, 'AGENTS.md')).isFile(), true)
    assert.ok(readFileSync(join(dshDir, 'AGENTS.md'), 'utf8').includes('dsh-pure:managed'))
    assert.equal(existsSync(legacyPuredev), false, 'shadowing puredev copy should be removed')

    // Second check should be in sync
    const planAfter = planSync({ home: fakeHome })
    assert.equal(planAfter.ok, true)
    assert.equal(planAfter.inSync, true)

    // Rollback restores original symlink AND shadowing puredev directory
    const rolled = rollbackSync({ home: fakeHome })
    assert.equal(rolled.rolledBack, true)
    assert.equal(lstatSync(join(dshDir, 'AGENTS.md')).isSymbolicLink(), true)
    assert.equal(readlinkSync(join(dshDir, 'AGENTS.md')), join(legacyRulesDir, 'AGENTS.md'))
    assert.equal(existsSync(join(legacyPuredev, 'SKILL.md')), true)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('dsh-pure-sync blocks on unmanaged user AGENTS.md or unmanaged skill directory', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-conflict-'))
  try {
    mkdirSync(join(fakeHome, '.dsh'), { recursive: true })
    writeFileSync(join(fakeHome, '.dsh', 'AGENTS.md'), '# My custom personal notes\n')
    mkdirSync(join(fakeHome, '.agents', 'skills', 'pureagy'), { recursive: true })
    writeFileSync(join(fakeHome, '.agents', 'skills', 'pureagy', 'README.md'), 'unmanaged folder')

    const res = applySync({ home: fakeHome })
    assert.equal(res.applied, false)
    assert.equal(res.blocked, true)
    assert.equal(res.conflicts.length, 2)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('dsh-pure-sync rejects unrelated dangling symlink and backupId path traversal', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sec-'))
  try {
    mkdirSync(join(fakeHome, '.dsh'), { recursive: true })
    symlinkSync('/nonexistent/user/personal/notes.md', join(fakeHome, '.dsh', 'AGENTS.md'))

    const res = applySync({ home: fakeHome })
    assert.equal(res.applied, false)
    assert.equal(res.blocked, true)
    assert.equal(res.conflicts.length, 1)

    const badRollback = rollbackSync({ home: fakeHome, backupId: '../escape' })
    assert.equal(badRollback.rolledBack, false)
    assert.match(badRollback.error, /invalid backupId/i)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})


test('dsh-pure-sync rollback refuses corrupted or tampered manifests before deleting targets', () => {
  const variants = ['invalid-json', 'unknown-type', 'missing-link-target', 'symlink-backup-path']
  for (const variant of variants) {
    const fakeHome = mkdtempSync(join(tmpdir(), `dsh-pure-badmanifest-${variant}-`))
    try {
      const dshDir = join(fakeHome, '.dsh')
      const skillsDir = join(fakeHome, '.agents', 'skills')
      const legacyRulesDir = join(fakeHome, '.config', 'agent-rules')
      mkdirSync(dshDir, { recursive: true })
      mkdirSync(legacyRulesDir, { recursive: true })
      writeFileSync(join(legacyRulesDir, 'AGENTS.md'), '# legacy rules\n')
      symlinkSync(join(legacyRulesDir, 'AGENTS.md'), join(dshDir, 'AGENTS.md'))
      const legacyPuredev = join(skillsDir, 'puredev')
      mkdirSync(legacyPuredev, { recursive: true })
      writeFileSync(join(legacyPuredev, 'SKILL.md'), '---\nname: puredev\n---\n# legacy\n')

      const applied = applySync({ home: fakeHome })
      assert.equal(applied.applied, true)
      const manifestPath = join(applied.backupDir, 'manifest.json')
      if (variant === 'invalid-json') {
        writeFileSync(manifestPath, '{not json')
      } else {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        if (variant === 'unknown-type') {
          manifest.entries[0].type = 'bogus'
        } else if (variant === 'missing-link-target') {
          const linkEntry = manifest.entries.find(e => e.type === 'symlink')
          delete linkEntry.linkTarget
        } else if (variant === 'symlink-backup-path') {
          const dirEntry = manifest.entries.find(e => e.type === 'dir')
          rmSync(dirEntry.backupPath, { recursive: true, force: true })
          const outside = join(fakeHome, 'outside-dir')
          mkdirSync(outside, { recursive: true })
          writeFileSync(join(outside, 'SKILL.md'), 'outside')
          symlinkSync(outside, dirEntry.backupPath)
        }
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
      }

      const rolled = rollbackSync({ home: fakeHome })
      assert.equal(rolled.rolledBack, false, `${variant}: rollback must be refused`)
      assert.equal(existsSync(join(dshDir, 'AGENTS.md')), true, `${variant}: current target must not be deleted`)
      assert.equal(readFileSync(join(dshDir, 'AGENTS.md'), 'utf8').includes('dsh-pure:managed'), true)
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  }
})

test('auto mode only rewrites the marked AGENTS.md and leaves the rest to the explicit tool', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-auto-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    const skillsDir = join(fakeHome, '.agents', 'skills')
    mkdirSync(dshDir, { recursive: true })
    mkdirSync(join(skillsDir, 'puredev'), { recursive: true })
    writeFileSync(join(skillsDir, 'puredev', 'SKILL.md'), '---\nname: puredev\n---\n# copy\n')

    // Missing file: the marked file is written, the shadowed copy is not touched.
    const created = planSync({ home: fakeHome, auto: true })
    assert.equal(created.ok, true)
    assert.deepEqual(created.actions.map(action => action.type), ['write_agents_md'])
    applySync({ home: fakeHome, auto: true })
    assert.equal(existsSync(join(dshDir, 'AGENTS.md')), true)
    assert.equal(existsSync(join(skillsDir, 'puredev', 'SKILL.md')), true)

    // Marker-less file: skipped, never overwritten.
    writeFileSync(join(dshDir, 'AGENTS.md'), '# my rules\n')
    const unmanaged = planSync({ home: fakeHome, auto: true })
    assert.equal(unmanaged.ok, true)
    assert.equal(unmanaged.inSync, false, 'a skipped file is not "in sync"')
    assert.match(unmanaged.skipped, /unmanaged AGENTS\.md/u)
    assert.deepEqual(unmanaged.actions, [])
    assert.deepEqual(applySync({ home: fakeHome, auto: true }), {
      applied: false, blocked: false, inSync: false, skipped: unmanaged.skipped, conflicts: [], actions: [], backupDir: null,
    })

    // Legacy symlink: skipped in auto mode, taken over by the explicit plan.
    rmSync(join(dshDir, 'AGENTS.md'))
    const legacyDir = join(fakeHome, '.config', 'agent-rules')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'AGENTS.md'), '# legacy\n')
    symlinkSync(join(legacyDir, 'AGENTS.md'), join(dshDir, 'AGENTS.md'))
    const linkedAuto = planSync({ home: fakeHome, auto: true })
    assert.match(linkedAuto.skipped, /symlink/u)
    assert.deepEqual(linkedAuto.actions, [])
    assert.equal(lstatSync(join(dshDir, 'AGENTS.md')).isSymbolicLink(), true)
    const explicit = planSync({ home: fakeHome })
    assert.ok(explicit.actions.some(action => action.type === 'write_agents_md'))
    assert.ok(explicit.actions.some(action => action.type === 'remove_shadowed_skill'))
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('the sync CLI honours DSH_HOME instead of always writing ~/.dsh', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-cli-'))
  try {
    const customDsh = join(fakeHome, 'custom-dsh')
    mkdirSync(customDsh, { recursive: true })
    const script = fileURLToPath(new URL('../scripts/dsh-pure-sync.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [script, '--apply'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, DSH_HOME: customDsh },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(join(customDsh, 'AGENTS.md')), true)
    assert.equal(existsSync(join(fakeHome, '.dsh', 'AGENTS.md')), false)
    const check = spawnSync(process.execPath, [script, '--check'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, DSH_HOME: customDsh },
    })
    assert.equal(check.status, 0)
    assert.match(check.stdout, /"inSync": true/u)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('the sync CLI derives DSH_HOME from the profile directory when run through a profile', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-profile-'))
  try {
    const profileDsh = join(fakeHome, 'profile-dsh')
    const profileDir = join(profileDsh, 'profiles', 'desktop')
    mkdirSync(profileDir, { recursive: true })
    const script = fileURLToPath(new URL('../scripts/dsh-pure-sync.mjs', import.meta.url))
    // `dsh plugin --profile desktop exec dsh-pure-sync` runs with cwd = profile dir;
    // the profile layout must win over an ambient DSH_HOME, exactly like
    // dsh-pure-update / dsh-pure-uninstall.
    const env = { ...process.env, HOME: fakeHome, DSH_HOME: join(fakeHome, 'ambient-dsh') }
    const result = spawnSync(process.execPath, [script, '--apply'], { encoding: 'utf8', cwd: profileDir, env })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(join(profileDsh, 'AGENTS.md')), true, 'the profile-derived DSH_HOME receives AGENTS.md')
    assert.equal(existsSync(join(fakeHome, 'ambient-dsh', 'AGENTS.md')), false, 'an ambient DSH_HOME must not win over the profile layout')
    assert.equal(existsSync(join(fakeHome, '.dsh', 'AGENTS.md')), false)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('rollbackSync accepts the same custom skillsRoot as planSync', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-skills-'))
  try {
    const skillsRoot = join(fakeHome, 'custom-skills')
    mkdirSync(join(skillsRoot, 'pureagy'), { recursive: true })
    writeFileSync(join(skillsRoot, 'pureagy', 'SKILL.md'), '---\nname: pureagy\n---\n# copy\n')
    const applied = applySync({ home: fakeHome, skillsRoot })
    assert.equal(applied.applied, true)
    assert.equal(existsSync(join(skillsRoot, 'pureagy')), false)
    const rolled = rollbackSync({ home: fakeHome, skillsRoot })
    assert.equal(rolled.rolledBack, true)
    assert.equal(existsSync(join(skillsRoot, 'pureagy', 'SKILL.md')), true)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('the sync CLI works through a symlink and its --rollback honours DSH_HOME', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-link-'))
  try {
    const customDsh = join(fakeHome, 'custom-dsh')
    mkdirSync(customDsh, { recursive: true })
    const script = fileURLToPath(new URL('../scripts/dsh-pure-sync.mjs', import.meta.url))
    const link = join(fakeHome, 'dsh-pure-sync-link')
    symlinkSync(script, link)
    const env = { ...process.env, HOME: fakeHome, DSH_HOME: customDsh }

    const applied = spawnSync(process.execPath, [link, '--apply'], { encoding: 'utf8', env })
    assert.equal(applied.status, 0, applied.stderr)
    assert.match(applied.stdout, /applied 1 action/u)
    assert.equal(existsSync(join(customDsh, 'AGENTS.md')), true)

    const rolled = spawnSync(process.execPath, [link, '--rollback'], { encoding: 'utf8', env })
    assert.equal(rolled.status, 0, rolled.stderr)
    assert.match(rolled.stdout, /rolled back backup/u)
    assert.equal(existsSync(join(customDsh, 'AGENTS.md')), false)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('auto mode skips an AGENTS.md that is neither a regular file nor a symlink', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-other-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    mkdirSync(join(dshDir, 'AGENTS.md'), { recursive: true })
    const plan = planSync({ home: fakeHome, auto: true })
    assert.equal(plan.inSync, false)
    assert.match(plan.skipped, /not managed by DSH-Pure/u)
    assert.deepEqual(plan.actions, [])
    assert.equal(lstatSync(join(dshDir, 'AGENTS.md')).isDirectory(), true)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('an unreadable AGENTS.md or SKILL.md is reported as unreadable instead of crashing', () => {
  if (process.getuid?.() === 0) return
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-unreadable-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    const skillsDir = join(fakeHome, '.agents', 'skills')
    mkdirSync(dshDir, { recursive: true })
    mkdirSync(join(skillsDir, 'puredev'), { recursive: true })
    const agents = join(dshDir, 'AGENTS.md')
    const skillMd = join(skillsDir, 'puredev', 'SKILL.md')
    writeFileSync(agents, '# 全局工作规则\n')
    writeFileSync(skillMd, '---\nname: puredev\n---\n')
    chmodSync(agents, 0o000)
    chmodSync(skillMd, 0o000)
    try {
      const auto = planSync({ home: fakeHome, auto: true })
      assert.equal(auto.inSync, false)
      assert.match(auto.skipped, /could not be read/u)
      const explicit = planSync({ home: fakeHome })
      assert.equal(explicit.ok, false)
      assert.ok(explicit.conflicts.some(item => /could not be read/u.test(item.reason)))
    } finally {
      chmodSync(agents, 0o600)
      chmodSync(skillMd, 0o600)
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('isMainModule matches the launched script by realpath and rejects anything else', () => {
  const script = fileURLToPath(new URL('../scripts/dsh-pure-sync.mjs', import.meta.url))
  const scriptUrl = pathToFileURL(script).href
  const saved = process.argv[1]
  const root = mkdtempSync(join(tmpdir(), 'dsh-pure-main-module-'))
  try {
    process.argv[1] = script
    assert.equal(isMainModule(scriptUrl), true)

    // A symlinked launcher still resolves to the same real file.
    const link = join(root, 'sync-link.mjs')
    symlinkSync(script, link)
    process.argv[1] = link
    assert.equal(isMainModule(scriptUrl), true)

    process.argv[1] = fileURLToPath(new URL('../plugin/lib/rules-sync-core.js', import.meta.url))
    assert.equal(isMainModule(scriptUrl), false, 'another script is not the main module')
    process.argv[1] = script
    assert.equal(isMainModule(import.meta.url), false, 'the test module itself is not the launched script')
    delete process.argv[1]
    assert.equal(isMainModule(scriptUrl), false, 'no argv[1] means no main module')

    // When neither path can be realpath'd the lexical comparison decides.
    const missing = join(root, 'missing.mjs')
    process.argv[1] = missing
    assert.equal(isMainModule(pathToFileURL(missing).href), true)
    assert.equal(isMainModule(scriptUrl), false)
  } finally {
    if (saved === undefined) delete process.argv[1]
    else process.argv[1] = saved
    rmSync(root, { recursive: true, force: true })
  }
})
