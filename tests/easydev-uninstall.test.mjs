import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { composeRulesText } from '../plugin/lib/rules-compose.js'
import { OWNED_ROW_IDS, applyUninstall, planUninstall, rewritePatch } from '../scripts/easydev-uninstall.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/easydev-uninstall.mjs', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const EXPECTED_AGENTS = composeRulesText({
  base: readFileSync(join(REPO_ROOT, 'rules', 'base.md'), 'utf8'),
  profile: readFileSync(join(REPO_ROOT, 'rules', 'profile-fullstack.md'), 'utf8'),
})
const AGY_OVERFLOW_DIR = `easydev-agy-overflow${typeof process.getuid === 'function' ? `-${process.getuid()}` : ''}`

const PATCH = [
  '# Your patch layer for this dsh profile, applied after every bundle layer:',
  '# a top-level YAML array of loader patch entries.',
  '- id: agent-default-model',
  '  config:',
  '    model: deepseek-v3',
  '- id: easydev-config',
  '  name: "@local/easydev/config"',
  '  config:',
  '    roles:',
  '      design:',
  '        runner: pureagy',
  '        model: gemini-helium-high',
  '        reasoningEffort: inherit',
  '        totalTimeoutSec: 1200',
  '    workflow:',
  '      defaultReviewRounds: 2',
  '      defaultDesignRounds: 2',
  '# keep me: notes about the next row',
  '- id: tool-fs',
  '  config:',
  '    read: false',
  '- id: some-other-plugin',
  '  name: "@local/easydev-notours/config"',
  '  config:',
  '    keep: true',
  '- id: preset-easydev',
  '  disabled: true',
  '',
].join('\n')

function makeFixture({ agents = EXPECTED_AGENTS, dependencyKey = '@local/easydev', installDir = '@local/easydev', bundleEntry = '@local/easydev' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'easydev-uninstall-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  const tmpDir = join(root, 'tmp')
  const nodeModules = join(profileDir, 'node_modules')
  for (const dir of [profileDir, join(nodeModules, installDir), tmpDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', bundleEntry, 'easydsh'] } },
    dependencies: { [dependencyKey]: 'github:chenpey/EasyDev', easydsh: 'github:chenpey/easy_suite' },
  }, null, 2) + '\n')
  writeFileSync(join(nodeModules, installDir, 'package.json'), JSON.stringify({ name: '@local/easydev', version: '0.5.0' }))
  writeFileSync(join(profileDir, 'cordis.patch.yml'), PATCH)
  if (agents !== null) writeFileSync(join(dshHome, 'AGENTS.md'), agents)
  mkdirSync(join(dshHome, 'storages', 'easydev', 'records'), { recursive: true })
  writeFileSync(join(dshHome, 'storages', 'easydev', 'records', 'agy-run-1.json'), '{}')
  mkdirSync(join(dshHome, 'storages', 'workspace'), { recursive: true })
  writeFileSync(join(dshHome, 'storages', 'workspace', 'keep.json'), '{}')
  mkdirSync(join(dshHome, '.easydev-backups', 'stamp'), { recursive: true })
  writeFileSync(join(dshHome, '.easydev-backups', 'stamp', 'manifest.json'), '{}')
  mkdirSync(join(dshHome, 'cache', 'easydev'), { recursive: true })
  writeFileSync(join(dshHome, 'cache', 'easydev', 'agy-models.json'), '{"savedAt":1,"models":["agy-1"],"entries":[{"model":"agy-1","label":""}]}\n')
  mkdirSync(join(tmpDir, AGY_OVERFLOW_DIR), { recursive: true })
  writeFileSync(join(tmpDir, AGY_OVERFLOW_DIR, 'run-1.json'), '{}')
  writeFileSync(join(tmpDir, 'unrelated.txt'), 'keep')
  return {
    root,
    home,
    dshHome,
    profileDir,
    tmpDir,
    nodeModules,
    options: { home, profileDir, tmpDir },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function withoutNpmExecPath(body) {
  const previous = process.env.npm_execpath
  delete process.env.npm_execpath
  try {
    return body()
  } finally {
    if (previous !== undefined) process.env.npm_execpath = previous
  }
}

test('rewritePatch removes only rows owned by this package and keeps the rest byte for byte', () => {
  const { text, removedIds } = rewritePatch(PATCH)
  assert.deepEqual(removedIds, ['easydev-config', 'preset-easydev'])
  assert.equal(text.includes('- id: easydev-config'), false)
  assert.equal(text.includes('- id: preset-easydev'), false)
  assert.ok(text.startsWith('# Your patch layer'))
  assert.ok(text.includes('- id: agent-default-model\n  config:\n    model: deepseek-v3\n'))
  assert.ok(text.includes('- id: tool-fs\n  config:\n    read: false\n'))
  assert.ok(text.includes('  name: "@local/easydev-notours/config"'))
  assert.equal(text.endsWith('\n'), true)
  // The comment that stood between the removed row and the next one survives.
  assert.ok(text.includes('# keep me: notes about the next row\n- id: tool-fs'))
})

test('rewritePatch keeps rows it cannot prove are ours', () => {
  const sameIdForeignName = '- id: easydev-config\n  name: "@local/easydev-other/config"\n  config:\n    a: 1\n'
  assert.deepEqual(rewritePatch(sameIdForeignName).removedIds, [])
  const insertOp = '- insert:\n    - id: easydev-config\n      name: "@local/easydev/config"\n'
  assert.deepEqual(rewritePatch(insertOp).removedIds, [])
  const unquotedHash = '- id: easydev-config#custom\n  config:\n    a: 1\n'
  assert.deepEqual(rewritePatch(unquotedHash).removedIds, [])
  const untouched = '- id: agent-default-model\n  config:\n    model: x\n'
  assert.deepEqual(rewritePatch(untouched), { text: untouched, removedIds: [] })
})

test('rewritePatch copes with odd but valid YAML shapes', () => {
  // Extra space after the dash and a quoted `name` key: a foreign row, not ours.
  assert.deepEqual(rewritePatch('-  id: easydev-config\n   "name": "@local/easydev-other/config"\n').removedIds, [])
  // A single-quoted id with an escaped quote is a different id, not OWNED_ROW_IDS' easydev-config.
  assert.deepEqual(rewritePatch("- id: 'easydev-config''s-fork'\n  config:\n    a: 1\n").removedIds, [])
  // A comment between the bare dash and its keys must not break the key indent.
  assert.deepEqual(rewritePatch('- \n  # note\n  id: easydev-config\n  name: "@local/easydev/config"\n').removedIds, ['easydev-config'])
  // Column-0 comments survive a removed row even when followed by a spaces-only line.
  const spaced = rewritePatch('- id: easydev-config\n  name: "@local/easydev/config"\n# keep me\n   \n- id: other\n  config:\n    a: 1\n')
  assert.deepEqual(spaced.removedIds, ['easydev-config'])
  assert.ok(spaced.text.includes('# keep me\n'))
  assert.ok(spaced.text.includes('- id: other'))
  // YAML document markers are never swallowed by a removed row.
  assert.ok(rewritePatch('- id: easydev-config\n  name: "@local/easydev/config"\n...\n').text.includes('...'))
})

test('rewritePatch handles CRLF and an all-owned patch', () => {
  const crlf = '# header\r\n- id: easydev-config\r\n  name: "@local/easydev/config"\r\n  config:\r\n    workflow: {}\r\n'
  const { text, removedIds } = rewritePatch(crlf)
  assert.deepEqual(removedIds, ['easydev-config'])
  assert.equal(text, '# header\r\n[]\r\n')
  assert.equal(rewritePatch('# header\n- id: easydev-config\n  name: "@local/easydev/config"\n  config:\n    workflow: {}\n').text, '# header\n[]\n')
})

test('planUninstall is read-only and lists every trace an uninstall removes', () => {
  const fixture = makeFixture()
  try {
    const before = {
      patch: readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'),
      manifest: readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'),
    }
    const plan = planUninstall(fixture.options)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.actions.map(action => action.type), [
      'remove_dependency',
      'remove_bundle_entry',
      'remove_patch_row',
      'remove_path',
      'remove_path',
      'remove_path',
      'remove_path',
      'remove_path',
    ])
    assert.deepEqual(plan.actions[0].keys, ['@local/easydev'])
    assert.deepEqual(plan.actions[1].names, ['@local/easydev'])
    assert.deepEqual(plan.actions[2].ids, ['easydev-config', 'preset-easydev'])
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), before.patch)
    assert.equal(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'), before.manifest)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'easydev')), true)
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall removes the package, its profile rows, its state, backups, managed rules and temp runs', () => {
  const fixture = makeFixture()
  try {
    const outcome = applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(outcome.applied, true)
    assert.equal(outcome.notes.length, 1, 'the direct-removal fallback is reported')

    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'easydsh'])
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'easydev')), false)

    const patch = readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8')
    assert.equal(patch.includes('- id: easydev-config'), false)
    assert.equal(patch.includes('- id: preset-easydev'), false)
    assert.ok(patch.includes('- id: some-other-plugin'))

    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'easydev')), false)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'workspace', 'keep.json')), true, 'other storage domains are untouched')
    assert.equal(existsSync(join(fixture.dshHome, '.easydev-backups')), false)
    assert.equal(existsSync(join(fixture.dshHome, 'cache', 'easydev')), false, 'the agy models cache is removed too')
    assert.equal(existsSync(join(fixture.dshHome, 'AGENTS.md')), false)
    assert.equal(existsSync(join(fixture.tmpDir, AGY_OVERFLOW_DIR)), false)
    assert.equal(existsSync(join(fixture.tmpDir, 'unrelated.txt')), true)

    assert.deepEqual(planUninstall(fixture.options).actions, [], 'a second run has nothing left to do')
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall keeps an unmanaged, user-modified, or symlinked AGENTS.md and reports it', () => {
  const unmanaged = makeFixture({ agents: '# My own rules\n' })
  try {
    const plan = planUninstall(unmanaged.options)
    assert.ok(plan.actions.some(action => action.type === 'keep'))
    applyUninstall({ ...unmanaged.options, runPnpm: () => ({ ok: true }) })
    assert.equal(readFileSync(join(unmanaged.dshHome, 'AGENTS.md'), 'utf8'), '# My own rules\n')
  } finally {
    unmanaged.cleanup()
  }
  const modified = makeFixture({ agents: `${EXPECTED_AGENTS}\n## User appended custom rules\n` })
  try {
    const plan = planUninstall(modified.options)
    assert.ok(plan.actions.some(action => action.type === 'keep' && action.target.endsWith('AGENTS.md') && /modified/u.test(action.detail)))
    applyUninstall({ ...modified.options, runPnpm: () => ({ ok: true }) })
    assert.match(readFileSync(join(modified.dshHome, 'AGENTS.md'), 'utf8'), /User appended custom rules/u)
  } finally {
    modified.cleanup()
  }
  const linked = makeFixture({ agents: null })
  try {
    const target = join(linked.root, 'rules.md')
    writeFileSync(target, EXPECTED_AGENTS)
    symlinkSync(target, join(linked.dshHome, 'AGENTS.md'))
    const plan = planUninstall(linked.options)
    assert.ok(plan.actions.some(action => action.type === 'keep' && action.target.endsWith('AGENTS.md')))
    applyUninstall({ ...linked.options, runPnpm: () => ({ ok: true }) })
    assert.equal(existsSync(join(linked.dshHome, 'AGENTS.md')), true)
    assert.equal(existsSync(target), true)
  } finally {
    linked.cleanup()
  }
})

test('applyUninstall removes our node_modules/.bin shims and keeps foreign ones', () => {
  const fixture = makeFixture()
  try {
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    symlinkSync('../@local/easydev/scripts/easydev-sync.mjs', join(binDir, 'easydev-sync'))
    symlinkSync('../easydsh/scripts/easydsh.mjs', join(binDir, 'easydsh'))
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(existsSync(join(binDir, 'easydev-sync')), false)
    assert.equal(lstatSync(join(binDir, 'easydsh')).isSymbolicLink(), true)
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall never removes a shim whose package name merely starts with ours', () => {
  const fixture = makeFixture()
  try {
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    const foreign = join(fixture.nodeModules, '@local', 'easydev-notours', 'scripts', 'easydev-sync.mjs')
    mkdirSync(join(fixture.nodeModules, '@local', 'easydev-notours', 'scripts'), { recursive: true })
    writeFileSync(foreign, '// other package\n')
    symlinkSync('../@local/easydev-notours/scripts/easydev-sync.mjs', join(binDir, 'easydev-sync'))
    const plan = planUninstall(fixture.options)
    assert.equal(plan.actions.some(action => action.type === 'remove_bin_shim'), false)
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(lstatSync(join(binDir, 'easydev-sync')).isSymbolicLink(), true)
    assert.equal(existsSync(foreign), true)
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall still removes our shims after pnpm already dropped the package', () => {
  const fixture = makeFixture()
  try {
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    symlinkSync('../@local/easydev/scripts/easydev-sync.mjs', join(binDir, 'easydev-sync'))
    const outcome = applyUninstall({
      ...fixture.options,
      runPnpm: () => {
        const path = join(fixture.profileDir, 'package.json')
        const manifest = JSON.parse(readFileSync(path, 'utf8'))
        delete manifest.dependencies['@local/easydev']
        writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
        rmSync(join(fixture.nodeModules, '@local', 'easydev'), { recursive: true, force: true })
        return { ok: true }
      },
    })
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(join(binDir, 'easydev-sync')), false)
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall cleans node_modules residue pnpm left behind', () => {
  const fixture = makeFixture()
  try {
    const outcome = applyUninstall({
      ...fixture.options,
      runPnpm: () => {
        const path = join(fixture.profileDir, 'package.json')
        const manifest = JSON.parse(readFileSync(path, 'utf8'))
        delete manifest.dependencies['@local/easydev']
        writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
        return { ok: true }
      },
    })
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'easydev')), false)
    assert.match(outcome.notes.join('\n'), /left residue/u)
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall reports a pnpm failure instead of swallowing it', () => {
  const fixture = makeFixture()
  try {
    const outcome = applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, output: '' }) })
    assert.equal(outcome.applied, true)
    assert.match(outcome.notes.join('\n'), /pnpm remove failed: unknown error/u)
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall falls back to direct removal when the launcher is not pnpm', () => {
  const fixture = makeFixture()
  const previous = process.env.npm_execpath
  try {
    const outcome = withoutNpmExecPath(() => applyUninstall(fixture.options))
    assert.equal(outcome.applied, true)
    const notes = outcome.notes.join('\n')
    assert.match(notes, /pnpm remove skipped: pnpm was not the launcher/u)
    assert.match(notes, /removed the dependency entry and node_modules copy directly/u)
    assert.doesNotMatch(notes, /shell wrapper/u, 'the pnpm.cmd wording must not leak into the generic fallback')
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'easydev')), false)

    // npm/yarn hand over their own JS entry: still not pnpm, so the generic note stays.
    const npmFixture = makeFixture()
    try {
      process.env.npm_execpath = join(npmFixture.root, 'npm-cli.js')
      const npmOutcome = applyUninstall(npmFixture.options)
      assert.equal(npmOutcome.applied, true)
      const npmNotes = npmOutcome.notes.join('\n')
      assert.match(npmNotes, /pnpm remove skipped: pnpm was not the launcher/u)
      assert.doesNotMatch(npmNotes, /shell wrapper/u)
      const npmManifest = JSON.parse(readFileSync(join(npmFixture.profileDir, 'package.json'), 'utf8'))
      assert.deepEqual(Object.keys(npmManifest.dependencies), ['easydsh'])
      assert.equal(existsSync(join(npmFixture.nodeModules, '@local', 'easydev')), false)
    } finally {
      npmFixture.cleanup()
    }
  } finally {
    if (previous === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = previous
    fixture.cleanup()
  }
})

test('a Windows pnpm.cmd launcher is never spawned and falls back to direct removal', () => {
  const fixture = makeFixture()
  const previous = process.env.npm_execpath
  const probe = join(fixture.root, 'pnpm-cmd-probe.txt')
  try {
    // `pnpm.cmd` is a Windows shell wrapper: spawning it without a shell fails there
    // (EINVAL on Node >= 22.19) and through a shell it would be an injection surface.
    // This POSIX stand-in is executable on purpose, so an accidental spawn leaves the probe.
    const fake = join(fixture.root, 'pnpm.cmd')
    writeFileSync(fake, `#!/bin/sh\nprintf spawned > ${JSON.stringify(probe)}\nexit 0\n`)
    chmodSync(fake, 0o755)
    const manifestPath = join(fixture.profileDir, 'package.json')
    const dependencyKey = Object.keys(JSON.parse(readFileSync(manifestPath, 'utf8')).dependencies)
      .find(key => key !== 'easydsh')
    process.env.npm_execpath = fake

    const outcome = applyUninstall(fixture.options)
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(probe), false, 'pnpm.cmd must never be spawned without a shell')
    const notes = outcome.notes.join('\n')
    assert.match(notes, /pnpm remove skipped: pnpm\.cmd is a shell wrapper that cannot be spawned without a shell/u)
    assert.match(notes, /removed the dependency entry and node_modules copy directly/u)
    assert.doesNotMatch(notes, /pnpm was not the launcher/u, 'the note must name the pnpm.cmd wrapper reason, not the generic one')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    assert.equal(existsSync(join(fixture.nodeModules, ...dependencyKey.split('/'))), false)
  } finally {
    if (previous === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = previous
    fixture.cleanup()
  }
})

test('applyUninstall keeps a symlinked agy overflow directory untouched', () => {
  const fixture = makeFixture()
  try {
    const outside = join(fixture.root, 'outside-overflow')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'x')
    const overflowPath = join(fixture.tmpDir, AGY_OVERFLOW_DIR)
    rmSync(overflowPath, { recursive: true, force: true })
    symlinkSync(outside, overflowPath)
    const plan = planUninstall(fixture.options)
    assert.ok(plan.actions.some(action => action.type === 'keep' && action.target === overflowPath))
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: true }) })
    assert.equal(existsSync(join(outside, 'keep.txt')), true)
  } finally {
    fixture.cleanup()
  }
})

test('planUninstall refuses directories that are not DSH profiles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-not-a-profile-'))
  try {
    const plan = planUninstall({ profileDir: dir, home: dir, tmpDir: dir })
    assert.equal(plan.ok, false)
    assert.match(plan.error, /not a DSH profile directory/u)
    assert.equal(applyUninstall({ profileDir: dir, home: dir, tmpDir: dir }).applied, false)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dsh: { profile: null } }))
    assert.equal(planUninstall({ profileDir: dir, home: dir, tmpDir: dir }).ok, false, 'dsh.profile must be an object')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('planUninstall refuses this package itself as a profile directory', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const plan = planUninstall({ profileDir: repoRoot, home: repoRoot, tmpDir: repoRoot })
  assert.equal(plan.ok, false)
  assert.match(plan.error, /not a DSH profile directory/u)
})

test('an ambient DSH_HOME never redirects cleanup to another installation', () => {
  const fixture = makeFixture()
  const otherHome = mkdtempSync(join(tmpdir(), 'easydev-other-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = otherHome
  try {
    mkdirSync(join(otherHome, 'storages', 'easydev', 'records'), { recursive: true })
    writeFileSync(join(otherHome, 'storages', 'easydev', 'records', 'other.json'), '{}')
    const plan = planUninstall(fixture.options)
    assert.equal(plan.dshHome, fixture.dshHome)
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: true }) })
    assert.equal(existsSync(join(otherHome, 'storages', 'easydev', 'records', 'other.json')), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fixture.cleanup()
    rmSync(otherHome, { recursive: true, force: true })
  }
})

test('defaultDshHome falls back to ~/.dsh when DSH_HOME is empty or blank', () => {
  const fixture = makeFixture()
  const previous = process.env.DSH_HOME
  try {
    const elsewhere = join(fixture.root, 'elsewhere')
    mkdirSync(elsewhere, { recursive: true })
    writeFileSync(join(elsewhere, 'package.json'), JSON.stringify({ name: 'p', dsh: { profile: { bundles: [] } } }))
    process.env.DSH_HOME = '   '
    assert.equal(planUninstall({ profileDir: elsewhere, home: fixture.home, tmpDir: fixture.tmpDir }).dshHome, fixture.dshHome)
    delete process.env.DSH_HOME
    assert.equal(planUninstall({ profileDir: elsewhere, home: fixture.home, tmpDir: fixture.tmpDir }).dshHome, fixture.dshHome)
    process.env.DSH_HOME = join(fixture.root, 'custom-dsh')
    assert.equal(
      planUninstall({ profileDir: elsewhere, home: fixture.home, tmpDir: fixture.tmpDir }).dshHome,
      join(fixture.root, 'custom-dsh'),
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fixture.cleanup()
  }
})

test('CLI rejects bad arguments and leaves the profile untouched on --check', () => {
  const fixture = makeFixture()
  try {
    const bad = spawnSync(process.execPath, [SCRIPT, '--nope'], { encoding: 'utf8' })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /invalid argument: --nope/u)
    const empty = spawnSync(process.execPath, [SCRIPT, '--profile-dir', ''], { encoding: 'utf8' })
    assert.equal(empty.status, 2)

    const check = spawnSync(process.execPath, [
      SCRIPT, '--check',
      '--profile-dir', fixture.profileDir,
      '--dsh-home', fixture.dshHome,
      '--tmp-dir', fixture.tmpDir,
    ], { encoding: 'utf8' })
    assert.equal(check.status, 0)
    assert.match(check.stdout, /\[check\] remove {2}dependency @local\/easydev/u)
    assert.match(check.stdout, /dry run, nothing was changed/u)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'easydev')), true)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', '@local', 'easydev')), true)
  } finally {
    fixture.cleanup()
  }
})

test('an aliased dependency key is removed together with its bundle entry', () => {
  const fixture = makeFixture({ dependencyKey: '@local/easydev' })
  try {
    const plan = planUninstall(fixture.options)
    assert.deepEqual(plan.actions[0].keys, ['@local/easydev'])
    assert.deepEqual(plan.actions[1].names, ['@local/easydev'])
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: true }) })
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'easydsh'])
  } finally {
    fixture.cleanup()
  }
})

test('a pnpm symlink under node_modules is unlinked without touching its target', () => {
  const fixture = makeFixture()
  try {
    const store = join(fixture.root, 'store', 'easydev')
    mkdirSync(store, { recursive: true })
    writeFileSync(join(store, 'package.json'), JSON.stringify({ name: '@local/easydev', version: '0.5.0' }))
    rmSync(join(fixture.nodeModules, '@local', 'easydev'), { recursive: true, force: true })
    symlinkSync(store, join(fixture.nodeModules, '@local', 'easydev'))
    const outcome = applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'easydev')), false)
    assert.equal(existsSync(join(store, 'package.json')), true, 'the pnpm store copy must survive')
    assert.doesNotMatch(outcome.notes.join('\n'), /left .* in place/u)
  } finally {
    fixture.cleanup()
  }
})

test('a symlinked scope directory outside node_modules is never deleted through', () => {
  const fixture = makeFixture()
  try {
    const outside = join(fixture.root, 'outside', 'easydev')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: '@local/easydev', version: '0.5.0' }))
    writeFileSync(join(outside, 'keep.txt'), 'x')
    rmSync(join(fixture.nodeModules, '@local'), { recursive: true, force: true })
    symlinkSync(join(fixture.root, 'outside'), join(fixture.nodeModules, '@local'))
    const outcome = applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(join(outside, 'keep.txt')), true)
    assert.match(outcome.notes.join('\n'), /left .* in place/u)
  } finally {
    fixture.cleanup()
  }
})

test('a symlinked state domain is reported and left alone', () => {
  const fixture = makeFixture()
  try {
    const real = join(fixture.root, 'state-on-another-disk')
    mkdirSync(real, { recursive: true })
    writeFileSync(join(real, 'keep.json'), '{}')
    rmSync(join(fixture.dshHome, 'storages', 'easydev'), { recursive: true, force: true })
    symlinkSync(real, join(fixture.dshHome, 'storages', 'easydev'))
    const plan = planUninstall(fixture.options)
    assert.ok(plan.actions.some(action => action.type === 'keep' && action.target.endsWith('easydev')))
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: true }) })
    assert.equal(existsSync(join(real, 'keep.json')), true)
  } finally {
    fixture.cleanup()
  }
})

test('defaultRunPnpm passes --offline --ignore-scripts, handles failure/timeout, and notes stale pnpm-lock.yaml on fallback', () => {
  const fixture = makeFixture()
  const previous = process.env.npm_execpath
  const argsLog = join(fixture.root, 'pnpm-args.json')
  try {
    const fake = join(fixture.root, 'pnpm.mjs')
    writeFileSync(fake, [
      "import { readFileSync, rmSync, writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)))`,
      "if (process.env.FAKE_PNPM_SLEEP === '1') { const end = Date.now() + 2000; while (Date.now() < end) {} process.exit(0) }",
      'const key = process.argv.at(-1)',
      "if (process.env.FAKE_PNPM_FAIL === '1') { process.stderr.write('boom from pnpm'); process.exit(1) }",
      "const manifest = JSON.parse(readFileSync('package.json', 'utf8'))",
      'delete manifest.dependencies[key]',
      "writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\\n')",
      'rmSync(`node_modules/${key}`, { recursive: true, force: true })',
    ].join('\n'))
    process.env.npm_execpath = fake

    const ok = applyUninstall(fixture.options)
    assert.equal(ok.applied, true)
    assert.deepEqual(ok.notes, [])
    assert.deepEqual(JSON.parse(readFileSync(argsLog, 'utf8')), ['remove', '--offline', '--ignore-scripts', '@local/easydev'])
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'easydev')), false)

    const failing = makeFixture()
    try {
      writeFileSync(join(failing.profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      process.env.FAKE_PNPM_FAIL = '1'
      const outcome = applyUninstall(failing.options)
      assert.match(outcome.notes.join('\n'), /pnpm remove failed: boom from pnpm/u)
      assert.match(outcome.notes.join('\n'), /pnpm-lock\.yaml was not updated/u)
      assert.equal(existsSync(join(failing.nodeModules, '@local', 'easydev')), false)
      const manifest = JSON.parse(readFileSync(join(failing.profileDir, 'package.json'), 'utf8'))
      assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    } finally {
      delete process.env.FAKE_PNPM_FAIL
      failing.cleanup()
    }

    const timedOut = makeFixture()
    try {
      process.env.FAKE_PNPM_SLEEP = '1'
      const outcome = applyUninstall({ ...timedOut.options, pnpmTimeoutMs: 50 })
      assert.equal(outcome.applied, true)
      assert.match(outcome.notes.join('\n'), /pnpm remove failed: timed out after/u)
      assert.equal(existsSync(join(timedOut.nodeModules, '@local', 'easydev')), false)
    } finally {
      delete process.env.FAKE_PNPM_SLEEP
      timedOut.cleanup()
    }
  } finally {
    if (previous === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = previous
    fixture.cleanup()
  }
})

test('a failing pnpm that nevertheless cleaned everything is still reported', () => {
  const fixture = makeFixture()
  try {
    const outcome = applyUninstall({
      ...fixture.options,
      runPnpm: () => {
        const path = join(fixture.profileDir, 'package.json')
        const manifest = JSON.parse(readFileSync(path, 'utf8'))
        delete manifest.dependencies['@local/easydev']
        writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
        rmSync(join(fixture.nodeModules, '@local', 'easydev'), { recursive: true, force: true })
        return { ok: false, output: 'nope' }
      },
    })
    assert.match(outcome.notes.join('\n'), /pnpm remove failed: nope/u)
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall isolates per-action errors, completes remaining actions, and CLI exits non-zero', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const fixture = makeFixture()
  const cacheParent = join(fixture.dshHome, 'cache')
  const cacheDir = join(cacheParent, 'easydev')
  try {
    chmodSync(cacheDir, 0o500)
    chmodSync(cacheParent, 0o500)
    const outcome = applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(outcome.applied, false)
    assert.equal(outcome.failures.length, 1)
    assert.equal(outcome.failures[0].action.target, cacheDir)
    // Other actions still completed despite the cache removal failure.
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'easydev')), false)
    assert.equal(existsSync(join(fixture.dshHome, '.easydev-backups')), false)
    assert.equal(existsSync(join(fixture.dshHome, 'AGENTS.md')), false)
    assert.equal(existsSync(join(fixture.tmpDir, AGY_OVERFLOW_DIR)), false)

    // CLI also exits 1 with a failure summary on stderr.
    const cli = spawnSync(process.execPath, [
      SCRIPT, '--apply',
      '--profile-dir', fixture.profileDir,
      '--dsh-home', fixture.dshHome,
      '--tmp-dir', fixture.tmpDir,
    ], { encoding: 'utf8' })
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /1 action\(s\) failed/u)
  } finally {
    chmodSync(cacheParent, 0o700)
    chmodSync(cacheDir, 0o700)
    fixture.cleanup()
  }
})

test('CLI --apply cleans the fixture and a second --check reports nothing to remove', () => {
  const fixture = makeFixture()
  try {
    const args = ['--profile-dir', fixture.profileDir, '--dsh-home', fixture.dshHome, '--tmp-dir', fixture.tmpDir]
    const apply = spawnSync(process.execPath, [SCRIPT, '--apply', ...args], { encoding: 'utf8' })
    assert.equal(apply.status, 0, apply.stderr)
    assert.match(apply.stdout, /removed 8 item\(s\)\. Restart DSH\./u)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'easydev')), false)
    assert.equal(existsSync(join(fixture.dshHome, 'cache', 'easydev')), false)
    const check = spawnSync(process.execPath, [SCRIPT, '--check', ...args], { encoding: 'utf8' })
    assert.equal(check.status, 0)
    assert.match(check.stdout, /nothing to remove/u)
  } finally {
    fixture.cleanup()
  }
})

test('OWNED_ROW_IDS stays in sync with the top-level rows of the bundle patch', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const topLevel = patch.split(/\r?\n/u)
    .map(line => /^ {4}- id: ['"]?([^'"\s]+)['"]?(?:\s+#.*)?$/u.exec(line)?.[1])
    .filter(Boolean)
  assert.deepEqual([...topLevel].sort(), [...OWNED_ROW_IDS].sort())
})

test('wrapper-file shims are matched by whole package path segments only', () => {
  const fixture = makeFixture()
  try {
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    const ours = join(binDir, 'easydev-sync')
    writeFileSync(ours, '#!/bin/sh\nexec node "$basedir/../@local/easydev/scripts/easydev-sync.mjs" "$@"\n')
    const windows = join(binDir, 'easydev-sync.cmd')
    writeFileSync(windows, '@ECHO off\r\nnode "%~dp0\\..\\@local\\easydev\\scripts\\easydev-sync.mjs" %*\r\n')
    const powershell = join(binDir, 'easydev-sync.ps1')
    writeFileSync(powershell, '#!/usr/bin/env pwsh\n& "$basedir/../@local/easydev/scripts/easydev-sync.mjs" $args\n')
    const foreign = join(binDir, 'easydev-update')
    writeFileSync(foreign, '#!/bin/sh\nexec node "$basedir/../@local/easydev-notours/scripts/easydev-update.mjs" "$@"\n')

    const plan = planUninstall(fixture.options)
    const shims = plan.actions.find(action => action.type === 'remove_bin_shim')?.targets ?? []
    assert.deepEqual(shims.map(path => basename(path)).sort(), ['easydev-sync', 'easydev-sync.cmd', 'easydev-sync.ps1'])

    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(existsSync(ours), false)
    assert.equal(existsSync(windows), false)
    assert.equal(existsSync(powershell), false)
    assert.equal(existsSync(foreign), true)
  } finally {
    fixture.cleanup()
  }
})

test('an npm alias install directory is removed together with its dependency and bundle entry', () => {
  const fixture = makeFixture({ dependencyKey: 'my-easydev', installDir: 'my-easydev', bundleEntry: 'my-easydev' })
  try {
    const plan = planUninstall(fixture.options)
    assert.deepEqual(plan.actions[0].keys, ['my-easydev'])
    assert.deepEqual(plan.actions[1].names, ['my-easydev'])
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'easydsh'])
    assert.equal(existsSync(join(fixture.nodeModules, 'my-easydev')), false)
  } finally {
    fixture.cleanup()
  }
})

test('a foreign wrapper naming an alias-like segment elsewhere is not treated as ours', () => {
  const fixture = makeFixture({ dependencyKey: 'my-easydev', installDir: 'my-easydev', bundleEntry: 'my-easydev' })
  try {
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    const foreign = join(binDir, 'easydev-sync')
    writeFileSync(foreign, '#!/bin/sh\nexec node "$basedir/../@other/my-easydev/scripts/easydev-sync.mjs" "$@"\n')
    const plan = planUninstall(fixture.options)
    assert.equal(plan.actions.some(action => action.type === 'remove_bin_shim'), false)
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(existsSync(foreign), true)
  } finally {
    fixture.cleanup()
  }
})

test('an unreadable shim is skipped instead of aborting the plan', () => {
  const fixture = makeFixture()
  try {
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    const locked = join(binDir, 'easydev-sync')
    writeFileSync(locked, '#!/bin/sh\nexec node "$basedir/../@local/easydev/scripts/easydev-sync.mjs" "$@"\n')
    chmodSync(locked, 0o000)
    try {
      const plan = planUninstall(fixture.options)
      assert.equal(plan.ok, true)
      if (process.getuid?.() !== 0) {
        const shims = plan.actions.find(action => action.type === 'remove_bin_shim')?.targets ?? []
        assert.equal(shims.includes(locked), false, 'an unreadable shim must not be claimed')
      }
    } finally {
      chmodSync(locked, 0o600)
    }
  } finally {
    fixture.cleanup()
  }
})

test('the CLI still works when launched through a symlink', () => {
  const fixture = makeFixture()
  try {
    const link = join(fixture.root, 'easydev-uninstall-link')
    symlinkSync(SCRIPT, link)
    const check = spawnSync(process.execPath, [
      link, '--check',
      '--profile-dir', fixture.profileDir,
      '--dsh-home', fixture.dshHome,
      '--tmp-dir', fixture.tmpDir,
    ], { encoding: 'utf8' })
    assert.equal(check.status, 0, check.stderr)
    assert.match(check.stdout, /dry run, nothing was changed/u)
  } finally {
    fixture.cleanup()
  }
})

test('a shim symlinked straight into the pnpm store is removed while the store copy survives', () => {
  const fixture = makeFixture()
  try {
    const store = join(fixture.root, 'store', 'easydev')
    mkdirSync(join(store, 'scripts'), { recursive: true })
    writeFileSync(join(store, 'package.json'), JSON.stringify({ name: '@local/easydev', version: '0.6.0' }))
    writeFileSync(join(store, 'scripts', 'easydev-sync.mjs'), '// sync\n')
    const installed = join(fixture.nodeModules, '@local', 'easydev')
    rmSync(installed, { recursive: true, force: true })
    symlinkSync(store, installed)
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    const shim = join(binDir, 'easydev-sync')
    symlinkSync(join(store, 'scripts', 'easydev-sync.mjs'), shim)

    const plan = planUninstall(fixture.options)
    const shims = plan.actions.find(action => action.type === 'remove_bin_shim')?.targets ?? []
    assert.deepEqual(shims, [shim])
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(existsSync(shim), false)
    assert.equal(existsSync(join(store, 'scripts', 'easydev-sync.mjs')), true, 'the store copy must survive')
  } finally {
    fixture.cleanup()
  }
})

test('an unreadable AGENTS.md or cordis.patch.yml is reported and left untouched', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const fixture = makeFixture()
  try {
    const agents = join(fixture.dshHome, 'AGENTS.md')
    const patch = join(fixture.profileDir, 'cordis.patch.yml')
    chmodSync(agents, 0o000)
    chmodSync(patch, 0o000)
    try {
      const plan = planUninstall(fixture.options)
      assert.equal(plan.ok, true)
      const keeps = plan.actions.filter(action => action.type === 'keep').map(action => action.target)
      assert.ok(keeps.includes(agents), 'unreadable AGENTS.md must be kept')
      assert.ok(keeps.includes(patch), 'unreadable cordis.patch.yml must be kept')
      assert.equal(plan.actions.some(action => action.type === 'remove_patch_row'), false)
      applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
      assert.equal(existsSync(agents), true)
      assert.equal(existsSync(patch), true)
    } finally {
      chmodSync(agents, 0o600)
      chmodSync(patch, 0o600)
    }
  } finally {
    fixture.cleanup()
  }
})

test('rewritePatch covers bare package name rows, no-id module rows, and near-prefix negatives', () => {
  const bare = '- id: easydev-client-host\n  name: "@local/easydev"\n'
  assert.deepEqual(rewritePatch(bare), { text: '[]\n', removedIds: ['easydev-client-host'] })
  const nearPrefix = '- id: easydev-client-host\n  name: "@local/easydev-extra"\n'
  assert.deepEqual(rewritePatch(nearPrefix).removedIds, [])
  const noId = '- name: "@local/easydev/config"\n  config:\n    a: 1\n'
  assert.deepEqual(rewritePatch(noId), { text: '[]\n', removedIds: ['(no id)'] })
  assert.deepEqual(rewritePatch("- id: 'easydev-config'\n  config:\n    a: 1\n").removedIds, ['easydev-config'])
})

test('defaultRunPnpm refuses a leading-dash dependency key with an explicit reason instead of blaming the launcher', () => {
  const fixture = makeFixture({ dependencyKey: '-evil-easydev', installDir: '-evil-easydev', bundleEntry: '-evil-easydev' })
  const previous = process.env.npm_execpath
  const probe = join(fixture.root, 'pnpm-dash-probe.txt')
  try {
    const fake = join(fixture.root, 'pnpm.mjs')
    writeFileSync(fake, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(probe)}, 'spawned')\n`)
    process.env.npm_execpath = fake

    const outcome = applyUninstall(fixture.options)
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(probe), false, 'pnpm must never be spawned with a leading-dash dependency key')
    const notes = outcome.notes.join('\n')
    assert.match(notes, /dependency key is invalid or starts with "-"; refused to pass to pnpm/u)
    assert.doesNotMatch(notes, /pnpm was not the launcher/u)
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    assert.equal(existsSync(join(fixture.nodeModules, '-evil-easydev')), false)
  } finally {
    if (previous === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = previous
    fixture.cleanup()
  }
})
