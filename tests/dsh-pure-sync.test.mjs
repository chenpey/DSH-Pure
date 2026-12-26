import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySync, planSync, rollbackSync, undoManifestEntries } from '../plugin/lib/rules-sync-core.js'
import { isMainModule } from '../scripts/lib/cli-utils.mjs'

const SKIP_POSIX_PERMS = process.platform === 'win32' || process.getuid?.() === 0
  ? 'POSIX chmod permission checks do not apply on Windows or as root'
  : false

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
    // `pureagy` is intentionally retained in SHADOWED_SKILLS for legacy cleanup only.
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

test('an unreadable AGENTS.md or SKILL.md is reported as unreadable instead of crashing', { skip: SKIP_POSIX_PERMS }, () => {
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

test('rollbackSync refuses to delete user-modified AGENTS.md (including tail edits) or user-recreated shadowed skill dirs, and is idempotent', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-rollback-own-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    const skillsDir = join(fakeHome, '.agents', 'skills')
    mkdirSync(join(skillsDir, 'puredev'), { recursive: true })
    writeFileSync(join(skillsDir, 'puredev', 'SKILL.md'), '---\nname: puredev\n---\n')

    const applied = applySync({ home: fakeHome })
    assert.equal(applied.applied, true)
    const managedText = readFileSync(join(dshDir, 'AGENTS.md'), 'utf8')

    // Case 1: user appended custom rules to the managed AGENTS.md (marker still present, hash differs).
    writeFileSync(join(dshDir, 'AGENTS.md'), `${managedText}\n## My custom tail rules\n`)
    const blockedAgents = rollbackSync({ home: fakeHome })
    assert.equal(blockedAgents.rolledBack, false)
    assert.match(blockedAgents.error, /modified outside DSH-Pure management/u)
    assert.match(readFileSync(join(dshDir, 'AGENTS.md'), 'utf8'), /My custom tail rules/u)

    // Restore exact managed AGENTS.md, then simulate user recreating ~/.agents/skills/puredev.
    writeFileSync(join(dshDir, 'AGENTS.md'), managedText)
    mkdirSync(join(skillsDir, 'puredev'), { recursive: true })
    writeFileSync(join(skillsDir, 'puredev', 'custom.txt'), 'keep me\n')
    const blockedSkill = rollbackSync({ home: fakeHome })
    assert.equal(blockedSkill.rolledBack, false)
    assert.match(blockedSkill.error, /recreated after sync/u)
    assert.equal(readFileSync(join(skillsDir, 'puredev', 'custom.txt'), 'utf8'), 'keep me\n')

    // Clean up recreated skill dir: first rollback succeeds, second rollback is idempotent.
    rmSync(join(skillsDir, 'puredev'), { recursive: true, force: true })
    const first = rollbackSync({ home: fakeHome })
    assert.equal(first.rolledBack, true)
    assert.equal(first.restoredCount > 0, true)
    const second = rollbackSync({ home: fakeHome })
    assert.equal(second.rolledBack, true)
    assert.equal(second.alreadyRolledBack, true)
    assert.equal(second.restoredCount, 0)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('rollbackSync anchors ownership on manifest managedSha256 across versions, restores file backups, and surfaces legacy warnings via CLI', async () => {
  const { createHash } = await import('node:crypto')
  const sha = text => createHash('sha256').update(text, 'utf8').digest('hex')
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-v4-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    mkdirSync(dshDir, { recursive: true })
    const agentsPath = join(dshDir, 'AGENTS.md')

    // Case 1: previous managed regular file -> applySync backs up as `file` -> cross-version rollback succeeds via managedSha256 (case-insensitive hex).
    const prevManaged = '<!-- dsh-pure:managed v1 -->\n# old managed rules\n'
    writeFileSync(agentsPath, prevManaged, 'utf8')
    const applied = applySync({ home: fakeHome })
    assert.equal(applied.applied, true)
    const manifestPath = join(applied.backupDir, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const fileEntry = manifest.entries.find(e => e.type === 'file')
    assert.ok(fileEntry && typeof fileEntry.managedSha256 === 'string', 'applySync must persist managedSha256 for file entries')

    // Simulate a cross-version file on disk whose hash matches the manifest (uppercased) even though it differs from current composeRulesText().
    const olderApplied = '<!-- dsh-pure:managed v2 -->\n# rules from previous release\n'
    writeFileSync(agentsPath, olderApplied, 'utf8')
    fileEntry.managedSha256 = sha(olderApplied).toUpperCase()
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

    const rolled = rollbackSync({ home: fakeHome })
    assert.equal(rolled.rolledBack, true)
    assert.equal(rolled.warnings, undefined)
    assert.equal(readFileSync(agentsPath, 'utf8'), prevManaged, 'file-type backup must restore exact previous AGENTS.md content')

    // Pre-validation still rejects tampered entries even when rolledBackAt is already set.
    const stamped = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.ok(typeof stamped.rolledBackAt === 'string' && stamped.rolledBackAt.length > 0)
    stamped.entries[0].target = '/etc/passwd'
    writeFileSync(manifestPath, JSON.stringify(stamped, null, 2))
    const tamperedAlready = rollbackSync({ home: fakeHome })
    assert.equal(tamperedAlready.rolledBack, false)
    assert.match(tamperedAlready.error, /out-of-bounds target/u)

    // Case 2: malformed (present but invalid) managedSha256 fails closed rather than downgrading to marker-only.
    rmSync(join(dshDir, '.dsh-pure-backups'), { recursive: true, force: true })
    writeFileSync(agentsPath, prevManaged, 'utf8')
    const appliedBadHash = applySync({ home: fakeHome })
    const manifestBadHashPath = join(appliedBadHash.backupDir, 'manifest.json')
    const manifestBadHash = JSON.parse(readFileSync(manifestBadHashPath, 'utf8'))
    manifestBadHash.entries[0].managedSha256 = 'not-a-valid-sha256'
    writeFileSync(manifestBadHashPath, JSON.stringify(manifestBadHash, null, 2))
    const badHashRes = rollbackSync({ home: fakeHome })
    assert.equal(badHashRes.rolledBack, false)
    assert.match(badHashRes.error, /invalid managedSha256/u)

    // Case 3: legacy backup without managedSha256 falls back to marker-only check and prints warning on CLI stderr.
    delete manifestBadHash.entries[0].managedSha256
    writeFileSync(manifestBadHashPath, JSON.stringify(manifestBadHash, null, 2))

    const script = fileURLToPath(new URL('../scripts/dsh-pure-sync.mjs', import.meta.url))
    const cli = spawnSync(process.execPath, [script, '--rollback'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, DSH_HOME: dshDir },
    })
    assert.equal(cli.status, 0, cli.stderr)
    assert.match(cli.stderr, /dsh-pure-sync warning: legacy backup .* has no managedSha256/u)
    assert.match(cli.stdout, /with 1 warning\(s\)/u)
    assert.equal(readFileSync(agentsPath, 'utf8'), prevManaged)

    // Second CLI --rollback prints idempotent already-rolled-back message.
    const cliAgain = spawnSync(process.execPath, [script, '--rollback'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, DSH_HOME: dshDir },
    })
    assert.equal(cliAgain.status, 0, cliAgain.stderr)
    assert.match(cliAgain.stdout, /already rolled back/u)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('rollbackSync returns an error result instead of throwing if restore fails mid-way', { skip: SKIP_POSIX_PERMS }, () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-restore-err-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    mkdirSync(dshDir, { recursive: true })
    const prevManaged = '<!-- dsh-pure:managed v1 -->\n# prev\n'
    writeFileSync(join(dshDir, 'AGENTS.md'), prevManaged, 'utf8')
    const applied = applySync({ home: fakeHome })
    assert.equal(applied.applied, true)
    // Make dshDir read-only so writeFileAtomic cannot create its temp file during rollback.
    chmodSync(dshDir, 0o500)
    try {
      const res = rollbackSync({ home: fakeHome })
      assert.equal(res.rolledBack, false)
      assert.match(res.error, /Failed to restore/u)
    } finally {
      chmodSync(dshDir, 0o700)
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

function setupFailingSecondAction(fakeHome) {
  const dshDir = join(fakeHome, '.dsh')
  const skillsDir = join(fakeHome, '.agents', 'skills')
  mkdirSync(skillsDir, { recursive: true })
  symlinkSync(join(fakeHome, '.config', 'agent-rules', 'puredev'), join(skillsDir, 'puredev'))
  chmodSync(skillsDir, 0o500)
  return { dshDir, skillsDir, agentsPath: join(dshDir, 'AGENTS.md') }
}

test('applySync undoes earlier actions when a later mutation throws and marks the manifest rolled back', { skip: SKIP_POSIX_PERMS }, () => {
  for (const previousKind of ['missing', 'file']) {
    const fakeHome = mkdtempSync(join(tmpdir(), `dsh-pure-apply-undo-${previousKind}-`))
    try {
      const prevManaged = '<!-- dsh-pure:managed v1 -->\n# previous managed rules\n'
      const agentsPath = join(fakeHome, '.dsh', 'AGENTS.md')
      if (previousKind === 'file') {
        mkdirSync(join(fakeHome, '.dsh'), { recursive: true })
        writeFileSync(agentsPath, prevManaged, 'utf8')
      }
      const { dshDir, skillsDir } = setupFailingSecondAction(fakeHome)
      let thrown = null
      try {
        applySync({ home: fakeHome })
      } catch (error) {
        thrown = error
      } finally {
        chmodSync(skillsDir, 0o700)
      }

      assert.ok(thrown instanceof Error, `${previousKind}: applySync must throw`)
      assert.match(thrown.message, /EACCES|EPERM|permission denied/iu, 'original failure is named')
      assert.match(thrown.message, /undo of completed actions succeeded/u, 'undo outcome is named')
      if (previousKind === 'file') {
        assert.equal(readFileSync(agentsPath, 'utf8'), prevManaged, 'first action AGENTS.md write was undone to exact original bytes')
      } else {
        assert.equal(existsSync(agentsPath), false, 'created AGENTS.md was removed by undo')
      }

      const backupRoot = join(dshDir, '.dsh-pure-backups')
      const backups = readdirSync(backupRoot)
      assert.equal(backups.length, 1)
      const manifest = JSON.parse(readFileSync(join(backupRoot, backups[0], 'manifest.json'), 'utf8'))
      assert.equal(typeof manifest.rolledBackAt, 'string')
      assert.ok(manifest.rolledBackAt.length > 0, 'manifest is marked rolled back after successful undo')

      // A subsequent rollback must not deadlock on shadowed-skill or ownership refusal.
      const after = rollbackSync({ home: fakeHome })
      assert.equal(after.rolledBack, true)
      assert.equal(after.alreadyRolledBack, true)
      if (previousKind === 'file') {
        assert.equal(readFileSync(agentsPath, 'utf8'), prevManaged)
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  }
})

test('applySync leaves manifest unmarked when undo only warns so rollbackSync can restore a missing file target', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-undo-warn-'))
  const dshDir = join(fakeHome, '.dsh')
  const agentsPath = join(dshDir, 'AGENTS.md')
  const prevManaged = '<!-- dsh-pure:managed v1 -->\n# previous managed rules\n'
  mkdirSync(dshDir, { recursive: true })
  writeFileSync(agentsPath, prevManaged, 'utf8')

  const originalRenameSync = fs.renameSync
  let injected = false
  try {
    fs.renameSync = (from, to) => {
      if (!injected && String(from).includes('dsh-pure-sync') && to === agentsPath) {
        injected = true
        fs.rmSync(to, { force: true })
        throw new Error('injected AGENTS.md rename failure after target removal')
      }
      return originalRenameSync(from, to)
    }
    syncBuiltinESMExports()
    let thrown = null
    try {
      applySync({ home: fakeHome })
    } catch (error) {
      thrown = error
    } finally {
      fs.renameSync = originalRenameSync
      syncBuiltinESMExports()
    }

    assert.ok(injected, 'the AGENTS.md write failure must be injected')
    assert.ok(thrown instanceof Error, 'applySync must throw')
    assert.match(thrown.message, /undo of completed actions finished with warnings/u)
    assert.ok(Array.isArray(thrown.undoWarnings) && thrown.undoWarnings.length > 0)

    const backupRoot = join(dshDir, '.dsh-pure-backups')
    const backups = readdirSync(backupRoot)
    assert.equal(backups.length, 1)
    const manifestPath = join(backupRoot, backups[0], 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal(manifest.rolledBackAt, undefined, 'partial undo with warnings must not mark the manifest rolled back')
    assert.equal(existsSync(agentsPath), false, 'target stayed missing after warned undo')

    const rolled = rollbackSync({ home: fakeHome })
    assert.equal(rolled.rolledBack, true)
    assert.notEqual(rolled.alreadyRolledBack, true, 'rollbackSync must take the real restore path')
    assert.equal(rolled.restoredCount, 1)
    assert.equal(readFileSync(agentsPath, 'utf8'), prevManaged, 'rollbackSync restored the file from its backup')
  } finally {
    fs.renameSync = originalRenameSync
    syncBuiltinESMExports()
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('applySync undo never deletes a pristine user file at the target', async () => {
  const { createHash } = await import('node:crypto')
  const sha = text => createHash('sha256').update(text).digest('hex')
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-pristine-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    mkdirSync(dshDir, { recursive: true })
    const agentsPath = join(dshDir, 'AGENTS.md')
    const pristine = '# pristine user notes, never managed\n'
    const managed = '<!-- dsh-pure:managed v1 -->\n# managed\n'
    writeFileSync(agentsPath, pristine, 'utf8')

    const createdUndo = undoManifestEntries([
      { type: 'created', target: agentsPath, managedSha256: sha(managed) },
    ])
    assert.deepEqual(createdUndo.failures, [])
    assert.equal(createdUndo.warnings.length, 1)
    assert.equal(readFileSync(agentsPath, 'utf8'), pristine, 'pristine file at created target is never deleted')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('applySync fails with EACCES before any mutation when legacy dshHome is read-only and keeps AGENTS.md intact', { skip: SKIP_POSIX_PERMS }, () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-pristine-perm-'))
  try {
    const legacyManaged = '# 全局工作规则\n最高原则：正确性与安全优于速度\n'
    const legacyDsh = join(fakeHome, 'legacy-dsh')
    mkdirSync(legacyDsh, { recursive: true })
    const legacyAgents = join(legacyDsh, 'AGENTS.md')
    writeFileSync(legacyAgents, legacyManaged, 'utf8')
    chmodSync(legacyDsh, 0o500)
    let thrown = null
    try {
      applySync({ home: fakeHome, dshHome: legacyDsh })
    } catch (error) {
      thrown = error
    } finally {
      chmodSync(legacyDsh, 0o700)
    }
    assert.ok(thrown instanceof Error, 'applySync must throw on the read-only backup root')
    assert.match(thrown.message, /EACCES|permission denied/u)
    assert.doesNotMatch(thrown.message, /undo of completed actions/u, 'failure happens before any mutation or undo')
    assert.equal(readFileSync(legacyAgents, 'utf8'), legacyManaged, 'original AGENTS.md is not deleted or clobbered')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('the sync CLI --apply reports failures to stderr with exit 1 instead of a stack trace', { skip: SKIP_POSIX_PERMS }, () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-apply-cli-err-'))
  try {
    const { dshDir, skillsDir, agentsPath } = setupFailingSecondAction(fakeHome)
    let cli
    try {
      const script = fileURLToPath(new URL('../scripts/dsh-pure-sync.mjs', import.meta.url))
      cli = spawnSync(process.execPath, [script, '--apply'], {
        encoding: 'utf8',
        cwd: fakeHome,
        env: { ...process.env, HOME: fakeHome, DSH_HOME: dshDir },
      })
    } finally {
      chmodSync(skillsDir, 0o700)
    }
    assert.equal(cli.status, 1, cli.stderr)
    assert.match(cli.stderr, /dsh-pure-sync apply failed: .*undo of completed actions succeeded/u)
    // The symlink that was never removed is already the pre-apply state, so undo stays quiet.
    assert.doesNotMatch(cli.stderr, /undo warning/u)
    assert.doesNotMatch(cli.stderr, /\n\s+at /u, 'no raw stack trace frames on stderr')
    assert.equal(existsSync(agentsPath), false, 'AGENTS.md created by failed apply was undone')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('rollbackSync restores files but reports markerPersisted: false when the manifest cannot be written', { skip: SKIP_POSIX_PERMS }, () => {
  for (const viaCli of [false, true]) {
    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-marker-fail-'))
    try {
      const dshDir = join(fakeHome, '.dsh')
      const skillsDir = join(fakeHome, '.agents', 'skills')
      const legacyRulesDir = join(fakeHome, '.config', 'agent-rules')
      mkdirSync(dshDir, { recursive: true })
      mkdirSync(legacyRulesDir, { recursive: true })
      writeFileSync(join(legacyRulesDir, 'AGENTS.md'), '# legacy rules\n')
      symlinkSync(join(legacyRulesDir, 'AGENTS.md'), join(dshDir, 'AGENTS.md'))
      mkdirSync(join(skillsDir, 'puredev'), { recursive: true })
      writeFileSync(join(skillsDir, 'puredev', 'SKILL.md'), '---\nname: puredev\n---\n# legacy\n')

      const applied = applySync({ home: fakeHome })
      assert.equal(applied.applied, true)
      const manifestPath = join(applied.backupDir, 'manifest.json')
      // writeFileAtomic writes a temp file in the same directory and renames, so
      // making the backup directory read-only is what blocks persisting the marker.
      chmodSync(applied.backupDir, 0o500)
      try {
        if (viaCli) {
          const script = fileURLToPath(new URL('../scripts/dsh-pure-sync.mjs', import.meta.url))
          const cli = spawnSync(process.execPath, [script, '--rollback'], {
            encoding: 'utf8',
            cwd: fakeHome,
            env: { ...process.env, HOME: fakeHome, DSH_HOME: dshDir },
          })
          assert.equal(cli.status, 0, cli.stderr)
          assert.match(cli.stderr, /re-running --rollback on this backup will not work automatically/u)
        } else {
          const rolled = rollbackSync({ home: fakeHome })
          assert.equal(rolled.rolledBack, true)
          assert.equal(rolled.markerPersisted, false)
          assert.ok(Array.isArray(rolled.warnings) && rolled.warnings.some(w => /failed to mark manifest as rolled back/u.test(w)))
        }
      } finally {
        chmodSync(applied.backupDir, 0o700)
      }

      // Files really were restored, but the manifest on disk is unmarked.
      assert.equal(lstatSync(join(dshDir, 'AGENTS.md')).isSymbolicLink(), true)
      assert.equal(existsSync(join(skillsDir, 'puredev', 'SKILL.md')), true)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      assert.equal(manifest.rolledBackAt, undefined)

      // A repeat rollback is refused with a diagnosable reason instead of a bare surprise.
      const again = rollbackSync({ home: fakeHome })
      assert.equal(again.rolledBack, false)
      assert.match(again.error, /recreated after sync/u)
      assert.match(again.error, /rolledBackAt|marker/u)
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  }
})

test('undoManifestEntries rebuilds a half-removed shadowed-skill dir and leaves an already-restored symlink alone', async () => {
  const { undoManifestEntries } = await import('../plugin/lib/rules-sync-core.js')
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-undo-tree-'))
  try {
    const backup = join(fakeHome, 'backup-skill')
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'SKILL.md'), '---\nname: puredev\n---\n# body\n', 'utf8')
    writeFileSync(join(backup, 'notes.md'), 'extra\n', 'utf8')
    const target = join(fakeHome, 'skills', 'puredev')
    mkdirSync(target, { recursive: true })
    // Simulates an rmSync that removed part of the managed copy before failing.
    writeFileSync(join(target, 'SKILL.md'), '---\nname: puredev\n---\n# body\n', 'utf8')

    const linkDir = join(fakeHome, 'agents')
    mkdirSync(linkDir, { recursive: true })
    const linkTarget = join(fakeHome, 'rules', 'AGENTS.md')
    const link = join(linkDir, 'AGENTS.md')
    symlinkSync(linkTarget, link)

    const undo = undoManifestEntries([
      { type: 'dir', target, backupPath: backup },
      { type: 'symlink', target: link, linkTarget },
    ])
    assert.deepEqual(undo.failures, [])
    assert.deepEqual(undo.warnings, [], 'an untouched symlink is a silent no-op')
    assert.equal(readFileSync(join(target, 'notes.md'), 'utf8'), 'extra\n', 'half-removed dir is rebuilt from the backup')
    assert.equal(readlinkSync(link), linkTarget)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('applySync refuses a symlinked backup root without writing outside dshHome', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-backup-root-link-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    const backupRoot = join(dshDir, '.dsh-pure-backups')
    const outside = join(fakeHome, 'outside-backups')
    const prevManaged = '<!-- dsh-pure:managed v1 -->\n# previous rules\n'
    mkdirSync(dshDir, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(dshDir, 'AGENTS.md'), prevManaged, 'utf8')
    symlinkSync(outside, backupRoot)

    assert.throws(() => applySync({ home: fakeHome }), /backup root/u)
    assert.deepEqual(readdirSync(outside), [], 'nothing is written through the symlinked backup root')
    assert.equal(lstatSync(backupRoot).isSymbolicLink(), true, 'the symlink itself is left untouched')
    assert.equal(readFileSync(join(dshDir, 'AGENTS.md'), 'utf8'), prevManaged, 'target AGENTS.md is not modified')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('rollbackSync treats a file target already equal to its backup as restored but still refuses user edits', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-rollback-already-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    const agentsPath = join(dshDir, 'AGENTS.md')
    const prevManaged = '<!-- dsh-pure:managed v1 -->\n# previous rules\n'
    mkdirSync(dshDir, { recursive: true })
    writeFileSync(agentsPath, prevManaged, 'utf8')

    const applied = applySync({ home: fakeHome })
    assert.equal(applied.applied, true)

    // A genuine user edit is still refused and left intact.
    const userEdited = `${prevManaged}\n## user edit after apply\n`
    writeFileSync(agentsPath, userEdited, 'utf8')
    const refused = rollbackSync({ home: fakeHome })
    assert.equal(refused.rolledBack, false)
    assert.match(refused.error, /modified outside DSH-Pure management/u)
    assert.equal(readFileSync(agentsPath, 'utf8'), userEdited)

    // Target already holds the exact backup bytes (e.g. crash after manifest flush
    // before writeFileAtomic): rollback succeeds without rewriting the file.
    writeFileSync(agentsPath, prevManaged, 'utf8')
    const fixedTime = new Date('2020-01-02T03:04:05.000Z')
    utimesSync(agentsPath, fixedTime, fixedTime)
    const rolled = rollbackSync({ home: fakeHome })
    assert.equal(rolled.rolledBack, true)
    assert.equal(rolled.restoredCount, 1)
    assert.equal(readFileSync(agentsPath, 'utf8'), prevManaged)
    assert.equal(statSync(agentsPath).mtimeMs, fixedTime.getTime(), 'already-restored target is not rewritten')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('undoManifestEntries rebuilds only subset remnants and leaves user additions, symlinks and files untouched with warnings', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-undo-subset-'))
  try {
    const backup = join(fakeHome, 'backup-skill')
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'SKILL.md'), '---\nname: puredev\n---\n# body\n', 'utf8')
    writeFileSync(join(backup, 'notes.md'), 'extra\n', 'utf8')

    // Half-removed remnant (strict subset of backup): rebuilt from backup.
    const subsetTarget = join(fakeHome, 'subset', 'puredev')
    mkdirSync(subsetTarget, { recursive: true })
    writeFileSync(join(subsetTarget, 'SKILL.md'), '---\nname: puredev\n---\n# body\n', 'utf8')
    const subsetUndo = undoManifestEntries([{ type: 'dir', target: subsetTarget, backupPath: backup }])
    assert.deepEqual(subsetUndo.failures, [])
    assert.deepEqual(subsetUndo.warnings, [])
    assert.equal(readFileSync(join(subsetTarget, 'notes.md'), 'utf8'), 'extra\n')

    // User-added file alongside backup files: must not be wiped or rebuilt.
    const userDirTarget = join(fakeHome, 'with-user-file', 'puredev')
    mkdirSync(userDirTarget, { recursive: true })
    writeFileSync(join(userDirTarget, 'SKILL.md'), '---\nname: puredev\n---\n# body\n', 'utf8')
    writeFileSync(join(userDirTarget, 'user-new.txt'), 'user data\n', 'utf8')
    const userDirUndo = undoManifestEntries([{ type: 'dir', target: userDirTarget, backupPath: backup }])
    assert.deepEqual(userDirUndo.failures, [])
    assert.equal(userDirUndo.warnings.length, 1)
    assert.match(userDirUndo.warnings[0], /target differs from the backup/u)
    assert.equal(readFileSync(join(userDirTarget, 'user-new.txt'), 'utf8'), 'user data\n')

    // Same-name file with modified content also reports the generic diff warning.
    const modifiedTarget = join(fakeHome, 'modified-skill', 'puredev')
    mkdirSync(modifiedTarget, { recursive: true })
    writeFileSync(join(modifiedTarget, 'SKILL.md'), 'modified body\n', 'utf8')
    const modifiedUndo = undoManifestEntries([{ type: 'dir', target: modifiedTarget, backupPath: backup }])
    assert.deepEqual(modifiedUndo.failures, [])
    assert.equal(modifiedUndo.warnings.length, 1)
    assert.match(modifiedUndo.warnings[0], /target differs from the backup/u)

    // Unreadable/non-directory tree signature (ENOTDIR on a regular-file backup) is a skip warning, not a failure.
    const fileBackup = join(fakeHome, 'regular-file-backup')
    writeFileSync(fileBackup, 'not a tree\n', 'utf8')
    const sigUndo = undoManifestEntries([{ type: 'dir', target: subsetTarget, backupPath: fileBackup }])
    assert.deepEqual(sigUndo.failures, [])
    assert.equal(sigUndo.warnings.length, 1)
    assert.match(sigUndo.warnings[0], /failed to inspect directory tree/u)
    assert.equal(existsSync(join(userDirTarget, 'notes.md')), false, 'target with user additions is not overwritten')

    // Target replaced by a symlink to an external directory: neither link nor external dir is touched.
    const outside = join(fakeHome, 'external-user-dir')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'keep me\n', 'utf8')
    const linkTarget = join(fakeHome, 'link-skill')
    symlinkSync(outside, linkTarget)
    const linkUndo = undoManifestEntries([{ type: 'dir', target: linkTarget, backupPath: backup }])
    assert.deepEqual(linkUndo.failures, [])
    assert.equal(linkUndo.warnings.length, 1)
    assert.equal(lstatSync(linkTarget).isSymbolicLink(), true, 'target symlink is left untouched')
    assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'keep me\n')
    assert.equal(existsSync(join(linkTarget, 'SKILL.md')), false, 'external directory was not populated from backup')

    // Target replaced by a regular file: left untouched with a warning.
    const fileTarget = join(fakeHome, 'regular-file-target')
    writeFileSync(fileTarget, 'plain user file\n', 'utf8')
    const fileUndo = undoManifestEntries([{ type: 'dir', target: fileTarget, backupPath: backup }])
    assert.deepEqual(fileUndo.failures, [])
    assert.equal(fileUndo.warnings.length, 1)
    assert.equal(readFileSync(fileTarget, 'utf8'), 'plain user file\n')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('rollbackSync refuses file/dir backup payloads of the wrong type before mutating any target', () => {
  // dir entry whose backupPath was replaced by a regular file inside backupDir
  {
    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-bad-payload-dir-'))
    try {
      const skillsDir = join(fakeHome, '.agents', 'skills')
      mkdirSync(join(skillsDir, 'puredev'), { recursive: true })
      writeFileSync(join(skillsDir, 'puredev', 'SKILL.md'), '---\nname: puredev\n---\n# legacy\n')
      const applied = applySync({ home: fakeHome })
      assert.equal(applied.applied, true)
      const manifestPath = join(applied.backupDir, 'manifest.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const dirEntry = manifest.entries.find(e => e.type === 'dir')
      assert.ok(dirEntry)
      rmSync(dirEntry.backupPath, { recursive: true, force: true })
      writeFileSync(dirEntry.backupPath, 'not a directory\n', 'utf8')

      const rolled = rollbackSync({ home: fakeHome })
      assert.equal(rolled.rolledBack, false)
      assert.match(rolled.error, /not a directory/u)
      assert.equal(existsSync(join(fakeHome, '.dsh', 'AGENTS.md')), true, 'pre-validation fails before restoring/removing targets')
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  }

  // file entry whose backupPath was replaced by a directory inside backupDir
  {
    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-bad-payload-file-'))
    try {
      const dshDir = join(fakeHome, '.dsh')
      mkdirSync(dshDir, { recursive: true })
      writeFileSync(join(dshDir, 'AGENTS.md'), '<!-- dsh-pure:managed v1 -->\n# prev\n', 'utf8')
      const applied = applySync({ home: fakeHome })
      assert.equal(applied.applied, true)
      const manifestPath = join(applied.backupDir, 'manifest.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const fileEntry = manifest.entries.find(e => e.type === 'file')
      assert.ok(fileEntry)
      rmSync(fileEntry.backupPath, { force: true })
      mkdirSync(fileEntry.backupPath)

      const rolled = rollbackSync({ home: fakeHome })
      assert.equal(rolled.rolledBack, false)
      assert.match(rolled.error, /not a regular file/u)
      assert.match(readFileSync(join(dshDir, 'AGENTS.md'), 'utf8'), /dsh-pure:managed/u, 'current managed AGENTS.md stays untouched')
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  }
})
