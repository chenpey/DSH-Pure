import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { OWNED_ROW_IDS, applyUninstall, planUninstall, rewritePatch } from '../scripts/dsh-pure-uninstall.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/dsh-pure-uninstall.mjs', import.meta.url))

const PATCH = [
  '# Your patch layer for this dsh profile, applied after every bundle layer:',
  '# a top-level YAML array of loader patch entries.',
  '- id: agent-default-model',
  '  config:',
  '    model: deepseek-v3',
  '- id: pure-config',
  '  name: "@local/dsh-pure/config"',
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
  '  name: "@local/dsh-pure-notours/config"',
  '  config:',
  '    keep: true',
  '- id: preset-dsh-pure',
  '  disabled: true',
  '',
].join('\n')

function makeFixture({ agents = '<!-- dsh-pure:managed source=rules/base.md -->\n# rules\n', dependencyKey = '@local/dsh-pure', installDir = '@local/dsh-pure', bundleEntry = '@local/dsh-pure' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pure-uninstall-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  const tmpDir = join(root, 'tmp')
  const nodeModules = join(profileDir, 'node_modules')
  for (const dir of [profileDir, join(nodeModules, installDir), tmpDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', bundleEntry, 'easydsh'] } },
    dependencies: { [dependencyKey]: 'github:chenpey/DSH-Pure', easydsh: 'github:chenpey/easy_suite' },
  }, null, 2) + '\n')
  writeFileSync(join(nodeModules, installDir, 'package.json'), JSON.stringify({ name: '@local/dsh-pure', version: '0.5.0' }))
  writeFileSync(join(profileDir, 'cordis.patch.yml'), PATCH)
  if (agents !== null) writeFileSync(join(dshHome, 'AGENTS.md'), agents)
  mkdirSync(join(dshHome, 'storages', 'dsh_pure', 'records'), { recursive: true })
  writeFileSync(join(dshHome, 'storages', 'dsh_pure', 'records', 'pureagy-run-1.json'), '{}')
  mkdirSync(join(dshHome, 'storages', 'workspace'), { recursive: true })
  writeFileSync(join(dshHome, 'storages', 'workspace', 'keep.json'), '{}')
  mkdirSync(join(dshHome, '.dsh-pure-backups', 'stamp'), { recursive: true })
  writeFileSync(join(dshHome, '.dsh-pure-backups', 'stamp', 'manifest.json'), '{}')
  mkdirSync(join(dshHome, 'cache', 'dsh-pure'), { recursive: true })
  writeFileSync(join(dshHome, 'cache', 'dsh-pure', 'agy-models.json'), '{"savedAt":1,"models":["agy-1"]}\n')
  // Legacy pureagy temp artifacts (removed in v0.18) must still be cleaned up.
  mkdirSync(join(tmpDir, 'dsh-pure-pureagy', 'run-1'), { recursive: true })
  mkdirSync(join(tmpDir, 'pureagy-abcdef12'), { recursive: true })
  writeFileSync(join(tmpDir, 'pureagy-detached-abc123.log'), 'log')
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
  assert.deepEqual(removedIds, ['pure-config', 'preset-dsh-pure'])
  assert.equal(text.includes('- id: pure-config'), false)
  assert.equal(text.includes('- id: preset-dsh-pure'), false)
  assert.ok(text.startsWith('# Your patch layer'))
  assert.ok(text.includes('- id: agent-default-model\n  config:\n    model: deepseek-v3\n'))
  assert.ok(text.includes('- id: tool-fs\n  config:\n    read: false\n'))
  assert.ok(text.includes('  name: "@local/dsh-pure-notours/config"'))
  assert.equal(text.endsWith('\n'), true)
  // The comment that stood between the removed row and the next one survives.
  assert.ok(text.includes('# keep me: notes about the next row\n- id: tool-fs'))
})

test('rewritePatch keeps rows it cannot prove are ours', () => {
  const sameIdForeignName = '- id: pure-config\n  name: "@local/dsh-pure-other/config"\n  config:\n    a: 1\n'
  assert.deepEqual(rewritePatch(sameIdForeignName).removedIds, [])
  const insertOp = '- insert:\n    - id: pure-config\n      name: "@local/dsh-pure/config"\n'
  assert.deepEqual(rewritePatch(insertOp).removedIds, [])
  const unquotedHash = '- id: pure-config#custom\n  config:\n    a: 1\n'
  assert.deepEqual(rewritePatch(unquotedHash).removedIds, [])
  const untouched = '- id: agent-default-model\n  config:\n    model: x\n'
  assert.deepEqual(rewritePatch(untouched), { text: untouched, removedIds: [] })
})

test('rewritePatch copes with odd but valid YAML shapes', () => {
  // Extra space after the dash and a quoted `name` key: a foreign row, not ours.
  assert.deepEqual(rewritePatch('-  id: pure-config\n   "name": "@local/dsh-pure-other/config"\n').removedIds, [])
  // A single-quoted id with an escaped quote is a different id, not OWNED_ROW_IDS' pure-config.
  assert.deepEqual(rewritePatch("- id: 'pure-config''s-fork'\n  config:\n    a: 1\n").removedIds, [])
  // A comment between the bare dash and its keys must not break the key indent.
  assert.deepEqual(rewritePatch('- \n  # note\n  id: pure-config\n  name: "@local/dsh-pure/config"\n').removedIds, ['pure-config'])
  // Column-0 comments survive a removed row even when followed by a spaces-only line.
  const spaced = rewritePatch('- id: pure-config\n  name: "@local/dsh-pure/config"\n# keep me\n   \n- id: other\n  config:\n    a: 1\n')
  assert.deepEqual(spaced.removedIds, ['pure-config'])
  assert.ok(spaced.text.includes('# keep me\n'))
  assert.ok(spaced.text.includes('- id: other'))
  // YAML document markers are never swallowed by a removed row.
  assert.ok(rewritePatch('- id: pure-config\n  name: "@local/dsh-pure/config"\n...\n').text.includes('...'))
})

test('rewritePatch handles CRLF and an all-owned patch', () => {
  const crlf = '# header\r\n- id: pure-config\r\n  name: "@local/dsh-pure/config"\r\n  config:\r\n    workflow: {}\r\n'
  const { text, removedIds } = rewritePatch(crlf)
  assert.deepEqual(removedIds, ['pure-config'])
  assert.equal(text, '# header\r\n[]\r\n')
  assert.equal(rewritePatch('# header\n- id: pure-config\n  name: "@local/dsh-pure/config"\n  config:\n    workflow: {}\n').text, '# header\n[]\n')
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
      'remove_path',
      'remove_path',
    ])
    assert.deepEqual(plan.actions[0].keys, ['@local/dsh-pure'])
    assert.deepEqual(plan.actions[1].names, ['@local/dsh-pure'])
    assert.deepEqual(plan.actions[2].ids, ['pure-config', 'preset-dsh-pure'])
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), before.patch)
    assert.equal(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'), before.manifest)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'dsh_pure')), true)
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
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'dsh-pure')), false)

    const patch = readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8')
    assert.equal(patch.includes('- id: pure-config'), false)
    assert.equal(patch.includes('- id: preset-dsh-pure'), false)
    assert.ok(patch.includes('- id: some-other-plugin'))

    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'dsh_pure')), false)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'workspace', 'keep.json')), true, 'other storage domains are untouched')
    assert.equal(existsSync(join(fixture.dshHome, '.dsh-pure-backups')), false)
    assert.equal(existsSync(join(fixture.dshHome, 'cache', 'dsh-pure')), false, 'the agy models cache is removed too')
    assert.equal(existsSync(join(fixture.dshHome, 'AGENTS.md')), false)
    assert.equal(existsSync(join(fixture.tmpDir, 'dsh-pure-pureagy')), false)
    assert.equal(existsSync(join(fixture.tmpDir, 'pureagy-abcdef12')), false)
    assert.equal(existsSync(join(fixture.tmpDir, 'pureagy-detached-abc123.log')), false)
    assert.equal(existsSync(join(fixture.tmpDir, 'unrelated.txt')), true)

    assert.deepEqual(planUninstall(fixture.options).actions, [], 'a second run has nothing left to do')
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall keeps an unmanaged AGENTS.md or a symlinked one and reports it', () => {
  const unmanaged = makeFixture({ agents: '# My own rules\n' })
  try {
    const plan = planUninstall(unmanaged.options)
    assert.ok(plan.actions.some(action => action.type === 'keep'))
    applyUninstall({ ...unmanaged.options, runPnpm: () => ({ ok: true }) })
    assert.equal(readFileSync(join(unmanaged.dshHome, 'AGENTS.md'), 'utf8'), '# My own rules\n')
  } finally {
    unmanaged.cleanup()
  }
  const linked = makeFixture({ agents: null })
  try {
    const target = join(linked.root, 'rules.md')
    writeFileSync(target, '<!-- dsh-pure:managed -->\n')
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
    symlinkSync('../@local/dsh-pure/scripts/dsh-pure-sync.mjs', join(binDir, 'dsh-pure-sync'))
    symlinkSync('../easydsh/scripts/easydsh.mjs', join(binDir, 'easydsh'))
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(existsSync(join(binDir, 'dsh-pure-sync')), false)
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
    const foreign = join(fixture.nodeModules, '@local', 'dsh-pure-notours', 'scripts', 'dsh-pure-sync.mjs')
    mkdirSync(join(fixture.nodeModules, '@local', 'dsh-pure-notours', 'scripts'), { recursive: true })
    writeFileSync(foreign, '// other package\n')
    symlinkSync('../@local/dsh-pure-notours/scripts/dsh-pure-sync.mjs', join(binDir, 'dsh-pure-sync'))
    const plan = planUninstall(fixture.options)
    assert.equal(plan.actions.some(action => action.type === 'remove_bin_shim'), false)
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(lstatSync(join(binDir, 'dsh-pure-sync')).isSymbolicLink(), true)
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
    symlinkSync('../@local/dsh-pure/scripts/dsh-pure-sync.mjs', join(binDir, 'dsh-pure-sync'))
    const outcome = applyUninstall({
      ...fixture.options,
      runPnpm: () => {
        const path = join(fixture.profileDir, 'package.json')
        const manifest = JSON.parse(readFileSync(path, 'utf8'))
        delete manifest.dependencies['@local/dsh-pure']
        writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
        rmSync(join(fixture.nodeModules, '@local', 'dsh-pure'), { recursive: true, force: true })
        return { ok: true }
      },
    })
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(join(binDir, 'dsh-pure-sync')), false)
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
        delete manifest.dependencies['@local/dsh-pure']
        writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
        return { ok: true }
      },
    })
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'dsh-pure')), false)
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
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'dsh-pure')), false)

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
      assert.equal(existsSync(join(npmFixture.nodeModules, '@local', 'dsh-pure')), false)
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

test('applyUninstall ignores a directory that merely looks like a detached log', () => {
  const fixture = makeFixture()
  try {
    const decoy = join(fixture.tmpDir, 'pureagy-detached-notalog.log')
    mkdirSync(decoy, { recursive: true })
    writeFileSync(join(decoy, 'keep.txt'), 'x')
    const plan = planUninstall(fixture.options)
    assert.equal(plan.actions.some(action => action.target === decoy), false)
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: true }) })
    assert.equal(existsSync(join(decoy, 'keep.txt')), true)
  } finally {
    fixture.cleanup()
  }
})

test('planUninstall refuses directories that are not DSH profiles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pure-not-a-profile-'))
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
  const otherHome = mkdtempSync(join(tmpdir(), 'dsh-pure-other-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = otherHome
  try {
    mkdirSync(join(otherHome, 'storages', 'dsh_pure', 'records'), { recursive: true })
    writeFileSync(join(otherHome, 'storages', 'dsh_pure', 'records', 'other.json'), '{}')
    const plan = planUninstall(fixture.options)
    assert.equal(plan.dshHome, fixture.dshHome)
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: true }) })
    assert.equal(existsSync(join(otherHome, 'storages', 'dsh_pure', 'records', 'other.json')), true)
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
    assert.match(check.stdout, /\[check\] remove {2}dependency @local\/dsh-pure/u)
    assert.match(check.stdout, /dry run, nothing was changed/u)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'dsh_pure')), true)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', '@local', 'dsh-pure')), true)
  } finally {
    fixture.cleanup()
  }
})

test('an aliased dependency key is removed together with its bundle entry', () => {
  const fixture = makeFixture({ dependencyKey: '@local/dsh-pure' })
  try {
    const plan = planUninstall(fixture.options)
    assert.deepEqual(plan.actions[0].keys, ['@local/dsh-pure'])
    assert.deepEqual(plan.actions[1].names, ['@local/dsh-pure'])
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
    const store = join(fixture.root, 'store', 'dsh-pure')
    mkdirSync(store, { recursive: true })
    writeFileSync(join(store, 'package.json'), JSON.stringify({ name: '@local/dsh-pure', version: '0.5.0' }))
    rmSync(join(fixture.nodeModules, '@local', 'dsh-pure'), { recursive: true, force: true })
    symlinkSync(store, join(fixture.nodeModules, '@local', 'dsh-pure'))
    const outcome = applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(outcome.applied, true)
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'dsh-pure')), false)
    assert.equal(existsSync(join(store, 'package.json')), true, 'the pnpm store copy must survive')
    assert.doesNotMatch(outcome.notes.join('\n'), /left .* in place/u)
  } finally {
    fixture.cleanup()
  }
})

test('a symlinked scope directory outside node_modules is never deleted through', () => {
  const fixture = makeFixture()
  try {
    const outside = join(fixture.root, 'outside', 'dsh-pure')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: '@local/dsh-pure', version: '0.5.0' }))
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
    rmSync(join(fixture.dshHome, 'storages', 'dsh_pure'), { recursive: true, force: true })
    symlinkSync(real, join(fixture.dshHome, 'storages', 'dsh_pure'))
    const plan = planUninstall(fixture.options)
    assert.ok(plan.actions.some(action => action.type === 'keep' && action.target.endsWith('dsh_pure')))
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: true }) })
    assert.equal(existsSync(join(real, 'keep.json')), true)
  } finally {
    fixture.cleanup()
  }
})

test('defaultRunPnpm drives pnpm through npm_execpath and reports its failure output', () => {
  const fixture = makeFixture()
  const previous = process.env.npm_execpath
  try {
    const fake = join(fixture.root, 'pnpm.mjs')
    writeFileSync(fake, [
      "import { readFileSync, rmSync, writeFileSync } from 'node:fs'",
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
    assert.equal(existsSync(join(fixture.nodeModules, '@local', 'dsh-pure')), false)

    const failing = makeFixture()
    try {
      process.env.FAKE_PNPM_FAIL = '1'
      const outcome = applyUninstall(failing.options)
      assert.match(outcome.notes.join('\n'), /pnpm remove failed: boom from pnpm/u)
      assert.equal(existsSync(join(failing.nodeModules, '@local', 'dsh-pure')), false)
      const manifest = JSON.parse(readFileSync(join(failing.profileDir, 'package.json'), 'utf8'))
      assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    } finally {
      delete process.env.FAKE_PNPM_FAIL
      failing.cleanup()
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
        delete manifest.dependencies['@local/dsh-pure']
        writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
        rmSync(join(fixture.nodeModules, '@local', 'dsh-pure'), { recursive: true, force: true })
        return { ok: false, output: 'nope' }
      },
    })
    assert.match(outcome.notes.join('\n'), /pnpm remove failed: nope/u)
  } finally {
    fixture.cleanup()
  }
})

test('CLI --apply cleans the fixture and a second --check reports nothing to remove', () => {
  const fixture = makeFixture()
  try {
    const args = ['--profile-dir', fixture.profileDir, '--dsh-home', fixture.dshHome, '--tmp-dir', fixture.tmpDir]
    const apply = spawnSync(process.execPath, [SCRIPT, '--apply', ...args], { encoding: 'utf8' })
    assert.equal(apply.status, 0, apply.stderr)
    assert.match(apply.stdout, /removed 10 item\(s\)\. Restart DSH\./u)
    assert.equal(existsSync(join(fixture.dshHome, 'storages', 'dsh_pure')), false)
    assert.equal(existsSync(join(fixture.dshHome, 'cache', 'dsh-pure')), false)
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
    const ours = join(binDir, 'dsh-pure-sync')
    writeFileSync(ours, '#!/bin/sh\nexec node "$basedir/../@local/dsh-pure/scripts/dsh-pure-sync.mjs" "$@"\n')
    const windows = join(binDir, 'dsh-pure-sync.cmd')
    writeFileSync(windows, '@ECHO off\r\nnode "%~dp0\\..\\@local\\dsh-pure\\scripts\\dsh-pure-sync.mjs" %*\r\n')
    const powershell = join(binDir, 'dsh-pure-sync.ps1')
    writeFileSync(powershell, '#!/usr/bin/env pwsh\n& "$basedir/../@local/dsh-pure/scripts/dsh-pure-sync.mjs" $args\n')
    const foreign = join(binDir, 'dsh-pure-update')
    writeFileSync(foreign, '#!/bin/sh\nexec node "$basedir/../@local/dsh-pure-notours/scripts/dsh-pure-update.mjs" "$@"\n')

    const plan = planUninstall(fixture.options)
    const shims = plan.actions.find(action => action.type === 'remove_bin_shim')?.targets ?? []
    assert.deepEqual(shims.map(path => basename(path)).sort(), ['dsh-pure-sync', 'dsh-pure-sync.cmd', 'dsh-pure-sync.ps1'])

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
  const fixture = makeFixture({ dependencyKey: 'my-pure', installDir: 'my-pure', bundleEntry: 'my-pure' })
  try {
    const plan = planUninstall(fixture.options)
    assert.deepEqual(plan.actions[0].keys, ['my-pure'])
    assert.deepEqual(plan.actions[1].names, ['my-pure'])
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(manifest.dependencies), ['easydsh'])
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'easydsh'])
    assert.equal(existsSync(join(fixture.nodeModules, 'my-pure')), false)
  } finally {
    fixture.cleanup()
  }
})

test('a foreign wrapper naming an alias-like segment elsewhere is not treated as ours', () => {
  const fixture = makeFixture({ dependencyKey: 'my-pure', installDir: 'my-pure', bundleEntry: 'my-pure' })
  try {
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    const foreign = join(binDir, 'dsh-pure-sync')
    writeFileSync(foreign, '#!/bin/sh\nexec node "$basedir/../@other/my-pure/scripts/dsh-pure-sync.mjs" "$@"\n')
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
    const locked = join(binDir, 'dsh-pure-sync')
    writeFileSync(locked, '#!/bin/sh\nexec node "$basedir/../@local/dsh-pure/scripts/dsh-pure-sync.mjs" "$@"\n')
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
    const link = join(fixture.root, 'dsh-pure-uninstall-link')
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
    const store = join(fixture.root, 'store', 'dsh-pure')
    mkdirSync(join(store, 'scripts'), { recursive: true })
    writeFileSync(join(store, 'package.json'), JSON.stringify({ name: '@local/dsh-pure', version: '0.6.0' }))
    writeFileSync(join(store, 'scripts', 'dsh-pure-sync.mjs'), '// sync\n')
    const installed = join(fixture.nodeModules, '@local', 'dsh-pure')
    rmSync(installed, { recursive: true, force: true })
    symlinkSync(store, installed)
    const binDir = join(fixture.nodeModules, '.bin')
    mkdirSync(binDir, { recursive: true })
    const shim = join(binDir, 'dsh-pure-sync')
    symlinkSync(join(store, 'scripts', 'dsh-pure-sync.mjs'), shim)

    const plan = planUninstall(fixture.options)
    const shims = plan.actions.find(action => action.type === 'remove_bin_shim')?.targets ?? []
    assert.deepEqual(shims, [shim])
    applyUninstall({ ...fixture.options, runPnpm: () => ({ ok: false, skipped: true }) })
    assert.equal(existsSync(shim), false)
    assert.equal(existsSync(join(store, 'scripts', 'dsh-pure-sync.mjs')), true, 'the store copy must survive')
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
  const bare = '- id: pure-client-host\n  name: "@local/dsh-pure"\n'
  assert.deepEqual(rewritePatch(bare), { text: '[]\n', removedIds: ['pure-client-host'] })
  const nearPrefix = '- id: pure-client-host\n  name: "@local/dsh-pure-extra"\n'
  assert.deepEqual(rewritePatch(nearPrefix).removedIds, [])
  const noId = '- name: "@local/dsh-pure/config"\n  config:\n    a: 1\n'
  assert.deepEqual(rewritePatch(noId), { text: '[]\n', removedIds: ['(no id)'] })
  assert.deepEqual(rewritePatch("- id: 'pure-config'\n  config:\n    a: 1\n").removedIds, ['pure-config'])
})
