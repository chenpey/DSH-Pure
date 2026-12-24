import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySync, planSync, rollbackSync } from '../scripts/dsh-pure-sync.mjs'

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
