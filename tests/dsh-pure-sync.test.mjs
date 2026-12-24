import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySync, planSync, rollbackSync } from '../scripts/dsh-pure-sync.mjs'

test('dsh-pure-sync takes over legacy symlink, removes managed legacy skills, backs up, and rolls back cleanly', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-sync-'))
  try {
    const dshDir = join(fakeHome, '.dsh')
    const skillsDir = join(fakeHome, '.agents', 'skills')
    const legacyRulesDir = join(fakeHome, '.config', 'agent-rules')
    mkdirSync(dshDir, { recursive: true })
    mkdirSync(legacyRulesDir, { recursive: true })
    writeFileSync(join(legacyRulesDir, 'AGENTS.md'), '# legacy rules\n')
    symlinkSync(join(legacyRulesDir, 'AGENTS.md'), join(dshDir, 'AGENTS.md'))

    // Create managed legacy skill copy
    const legacyEasydev = join(skillsDir, 'easydev')
    mkdirSync(legacyEasydev, { recursive: true })
    writeFileSync(join(legacyEasydev, 'SKILL.md'), '---\nname: easydev\n---\n# legacy\n')

    const plan = planSync({ home: fakeHome })
    assert.equal(plan.ok, true)
    assert.equal(plan.inSync, false)
    assert.equal(plan.actions.length, 2)

    const applied = applySync({ home: fakeHome })
    assert.equal(applied.applied, true)
    assert.ok(applied.backupDir && existsSync(applied.backupDir))
    assert.equal(lstatSync(join(dshDir, 'AGENTS.md')).isFile(), true)
    assert.ok(readFileSync(join(dshDir, 'AGENTS.md'), 'utf8').includes('dsh-pure:managed'))
    assert.equal(existsSync(legacyEasydev), false, 'legacy easydev copy should be removed')

    // Second check should be in sync
    const planAfter = planSync({ home: fakeHome })
    assert.equal(planAfter.ok, true)
    assert.equal(planAfter.inSync, true)

    // Rollback restores original symlink AND legacy easydev directory
    const rolled = rollbackSync({ home: fakeHome })
    assert.equal(rolled.rolledBack, true)
    assert.equal(lstatSync(join(dshDir, 'AGENTS.md')).isSymbolicLink(), true)
    assert.equal(readlinkSync(join(dshDir, 'AGENTS.md')), join(legacyRulesDir, 'AGENTS.md'))
    assert.equal(existsSync(join(legacyEasydev, 'SKILL.md')), true)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('dsh-pure-sync blocks on unmanaged user AGENTS.md or unmanaged skill directory', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-pure-conflict-'))
  try {
    mkdirSync(join(fakeHome, '.dsh'), { recursive: true })
    writeFileSync(join(fakeHome, '.dsh', 'AGENTS.md'), '# My custom personal notes\n')
    mkdirSync(join(fakeHome, '.agents', 'skills', 'easyagy'), { recursive: true })
    writeFileSync(join(fakeHome, '.agents', 'skills', 'easyagy', 'README.md'), 'unmanaged folder')

    const res = applySync({ home: fakeHome })
    assert.equal(res.applied, false)
    assert.equal(res.blocked, true)
    assert.equal(res.conflicts.length, 2)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})
