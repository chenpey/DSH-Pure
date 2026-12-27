import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUNDLED_SKILL_NAMES,
  BUNDLED_SKILL_RANK,
  PROVIDER_NAME,
  apply,
  inject,
  name,
  parseSkillMarkdown,
} from '../plugin/bundled-skills.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function makeMockCtx() {
  let provider = null
  let disposed = false
  let invalidated = 0
  const warnings = []
  const effects = []
  const ctx = {
    get(key) {
      if (key !== 'skills') return undefined
      return {
        registerProvider(create) {
          provider = create({
            signal: new AbortController().signal,
            invalidate() { invalidated++ },
          })
          return () => { disposed = true }
        },
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
    },
    logger: {
      warn(msg) { warnings.push(msg) },
    },
  }
  return {
    ctx,
    get provider() { return provider },
    get disposed() { return disposed },
    get invalidated() { return invalidated },
    warnings,
    teardown() { for (const fn of effects) fn() },
  }
}

test('bundled-skills exports Cordis metadata and loads real easydev + easyresearch regardless of cwd', async () => {
  assert.equal(name, 'easydev-bundled-skills')
  assert.deepEqual(inject, ['skills'])
  assert.deepEqual([...BUNDLED_SKILL_NAMES], ['easydev', 'easyresearch'])
  assert.equal(BUNDLED_SKILL_RANK, 600)

  const originalCwd = process.cwd()
  const outsideCwd = mkdtempSync(join(tmpdir(), 'easydev-skill-cwd-'))
  const harness = makeMockCtx()
  try {
    process.chdir(outsideCwd)
    apply(harness.ctx)
    assert.ok(harness.provider, 'provider must be registered on ctx.skills')
    assert.equal(harness.provider.name, PROVIDER_NAME)

    const result = await harness.provider.list({ cwd: outsideCwd })
    assert.equal(result.complete, true)
    assert.deepEqual(result.candidates.map(c => c.name), ['easydev', 'easyresearch'])

    for (const candidate of result.candidates) {
      assert.equal(candidate.provider, PROVIDER_NAME)
      assert.equal(candidate.source, 'bundled')
      assert.equal(candidate.rank, BUNDLED_SKILL_RANK)
      assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
      assert.ok(candidate.description.length > 20, `${candidate.name} description must be non-empty`)
      assert.equal(candidate.resourceBase.kind, 'directory')
      assert.equal(isAbsolute(candidate.resourceBase.path), true)
      assert.equal(candidate.resourceBase.path, join(REPO_ROOT, 'skills', candidate.name).split('\\').join('/'))

      const loaded = await harness.provider.get(candidate, { cwd: outsideCwd })
      assert.ok(loaded, `${candidate.name} must load via provider.get()`)
      assert.equal(loaded.name, candidate.name)
      assert.equal(loaded.description, candidate.description)
      assert.equal(loaded.provider, PROVIDER_NAME)
      assert.equal(loaded.source, 'bundled')
      assert.equal(Object.hasOwn(loaded, 'rank'), false)
      assert.equal(Object.hasOwn(loaded, 'locator'), false)
      assert.ok(!loaded.content.startsWith('---'), 'frontmatter must be stripped from loaded content')
      assert.ok(loaded.content.includes(`# ${candidate.name}`), `${candidate.name} body must contain heading`)
    }

    assert.equal(harness.warnings.length, 0)
    harness.teardown()
    assert.equal(harness.disposed, true)
  } finally {
    process.chdir(originalCwd)
    rmSync(outsideCwd, { recursive: true, force: true })
  }
})

test('parseSkillMarkdown supports folded, literal, quoted, and plain descriptions and rejects missing frontmatter', () => {
  const folded = parseSkillMarkdown([
    '---',
    'name: demo',
    'description: >-',
    '  first line',
    '  second line',
    'license: MIT',
    '---',
    '# Body',
  ].join('\n'), '/tmp/demo/SKILL.md')
  assert.equal(folded.description, 'first line second line')
  assert.equal(folded.content, '# Body')

  const literal = parseSkillMarkdown([
    '---',
    'name: demo',
    'description: |-',
    '  line 1',
    '  line 2',
    '---',
    'Body text',
  ].join('\n'), '/tmp/demo/SKILL.md')
  assert.equal(literal.description, 'line 1\nline 2')
  assert.equal(literal.content, 'Body text')

  const quoted = parseSkillMarkdown('---\ndescription: "hello: world"\n---\nHi\n', '/tmp/q/SKILL.md')
  assert.equal(quoted.description, 'hello: world')
  assert.equal(quoted.content, 'Hi')

  assert.throws(() => parseSkillMarkdown('# no frontmatter', '/tmp/bad.md'), /no YAML frontmatter/)
  assert.throws(() => parseSkillMarkdown('---\nname: x\n---\nbody', '/tmp/bad.md'), /no description/)
})

test('bundled-skills rejects non-absolute skillsRoot and handles missing/broken skills with persistent failure semantics', async () => {
  const harness = makeMockCtx()
  assert.throws(() => apply(harness.ctx, { skillsRoot: './skills' }), /must be an absolute directory/)

  const dir = mkdtempSync(join(tmpdir(), 'easydev-skill-missing-'))
  try {
    mkdirSync(join(dir, 'easydev'), { recursive: true })
    writeFileSync(join(dir, 'easydev', 'SKILL.md'), '---\nname: easydev\ndescription: ok\n---\n# easydev\n')
    // easyresearch intentionally absent

    apply(harness.ctx, { skillsRoot: dir })
    const listed1 = await harness.provider.list()
    assert.equal(listed1.complete, true, 'ENOENT is a persistent failure so catalog remains complete')
    assert.deepEqual(listed1.candidates.map(c => c.name), ['easydev'])
    assert.equal(harness.warnings.length, 1, 'missing skill warns once')

    await harness.provider.list()
    assert.equal(harness.warnings.length, 1, 'repeated identical failure does not spam logs')

    // Removing easydev after discovery causes get() to invalidate and return undefined.
    rmSync(join(dir, 'easydev', 'SKILL.md'))
    const missing = await harness.provider.get(listed1.candidates[0])
    assert.equal(missing, undefined)
    assert.equal(harness.invalidated, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bundled-skills prefers ctx.skills over ctx.get("skills"), surfaces transient read failures as incomplete, and propagates AbortSignal', async () => {
  let usedPrimary = false
  let usedFallback = false
  let registeredProvider = null
  let invalidated = 0
  const warnings = []
  const ctx = {
    skills: {
      registerProvider(create) {
        usedPrimary = true
        registeredProvider = create({
          signal: new AbortController().signal,
          invalidate() { invalidated++ },
        })
        return () => {}
      },
    },
    get() {
      usedFallback = true
      return undefined
    },
    logger: { warn(msg) { warnings.push(msg) } },
  }

  const dir = mkdtempSync(join(tmpdir(), 'easydev-skill-transient-'))
  try {
    mkdirSync(join(dir, 'easydev'), { recursive: true })
    writeFileSync(join(dir, 'easydev', 'SKILL.md'), '---\nname: easydev\ndescription: ok\n---\n# easydev\n')
    // A directory at SKILL.md triggers EISDIR (non-persistent read error: not ENOENT/ENOTDIR).
    mkdirSync(join(dir, 'easyresearch', 'SKILL.md'), { recursive: true })

    apply(ctx, { skillsRoot: dir })
    assert.equal(usedPrimary, true, 'must prefer ctx.skills primary branch')
    assert.equal(usedFallback, false, 'must not fall back to ctx.get when ctx.skills is present')

    const listed = await registeredProvider.list()
    assert.equal(listed.complete, false, 'non-persistent read failure must mark catalog incomplete')
    assert.deepEqual(listed.candidates.map(c => c.name), ['easydev'])
    assert.equal(warnings.length, 1)

    // Non-persistent failure during get() must throw without invalidating the catalog.
    await assert.rejects(
      () => registeredProvider.get({ name: 'easyresearch', provider: PROVIDER_NAME, source: 'bundled' }),
      error => error?.code === 'EISDIR',
    )
    assert.equal(invalidated, 0)

    // Pre-aborted AbortSignal must reject directly in both list() and get() without warning.
    const warnCountBeforeAbort = warnings.length
    const ac = new AbortController()
    ac.abort(new Error('cancelled'))
    await assert.rejects(() => registeredProvider.list({ signal: ac.signal }), /abort|cancelled/iu)
    await assert.rejects(
      () => registeredProvider.get(listed.candidates[0], { signal: ac.signal }),
      /abort|cancelled/iu,
    )
    assert.equal(warnings.length, warnCountBeforeAbort, 'aborted reads must not log availability warnings')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
