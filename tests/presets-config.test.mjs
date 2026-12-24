import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CONFIG,
  normalizePureConfig,
  validateRoleConfig,
  apply as applyConfig,
} from '../plugin/config.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('package.json locks engines.dsh to ^0.3.0-rc.5 and names @local/dsh-pure', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-pure')
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.5')
  assert.equal(pkg.engines.node, '>=22.19.0')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
})

test('cordis.patch.yml exposes only 1 visible preset dsh-pure, mounts bundledSkillDir, and omits generic subagent', () => {
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const presetMatches = yaml.match(/name:\s*['"]@local\/dsh-pure\/presets\/[^'"]+['"]/gu) ?? []
  assert.equal(presetMatches.length, 1, 'must expose exactly one visible preset')
  assert.match(presetMatches[0], /presets\/dsh-pure/)
  assert.ok(!yaml.includes('@deepseek-ai/dsh-tool-subagent\n'), 'must not mount generic dsh-tool-subagent')
  assert.ok(!yaml.includes("'@deepseek-ai/dsh-tool-subagent'"), 'must not mount generic dsh-tool-subagent')
  assert.ok(yaml.includes('@deepseek-ai/dsh-tool-subagent-control'), 'must mount dsh-tool-subagent-control')
  assert.ok(yaml.includes('bundledSkillDir: ./skills'), 'must mount bundled skills zero-copy')
  assert.ok(!/^\s*-\s+subagent\s*$/mu.test(yaml), 'policy allowlist must not include generic subagent')
})

test('discriminated union config enforces runner rules and separates DSH provider from easyagy', () => {
  const defaults = normalizePureConfig({})
  assert.equal(defaults.roles.dev.runner, 'dsh_subagent')
  assert.equal(defaults.roles.design.runner, 'easyagy')
  assert.equal(defaults.roles.review.runner, 'easyagy')
  assert.equal(defaults.workflow.defaultReviewRounds, 2)
  assert.equal(defaults.workflow.defaultDesignRounds, 2)

  // dev, scout, research MUST NOT allow easyagy
  for (const role of ['dev', 'scout', 'research']) {
    assert.throws(
      () => validateRoleConfig(role, { runner: 'easyagy', model: 'gemini-pro', reasoningEffort: 'high', totalTimeoutSec: 1200 }),
      /not allowed/,
    )
  }

  // easyagy MUST NOT accept DSH provider field
  assert.throws(
    () => validateRoleConfig('design', { runner: 'easyagy', provider: 'deepseek', model: 'gemini-pro', reasoningEffort: 'high', totalTimeoutSec: 1200 }),
    /must not specify DSH provider/,
  )

  // dsh_subagent MUST NOT accept totalTimeoutSec
  assert.throws(
    () => validateRoleConfig('dev', { runner: 'dsh_subagent', provider: 'inherit', model: 'inherit', reasoningEffort: 'medium', totalTimeoutSec: 600 }),
    /must not specify totalTimeoutSec/,
  )
})

test('pureConfig supports volatile in-place updates and persists via configEditor.edit()', async () => {
  const edits = []
  const ctx = {
    services: new Map([['configEditor', { edit: async (id, val) => edits.push({ id, val }) }]]),
    get(key) { return this.services.get(key) },
    provide(key, val) { this.services.set(key, val) },
    on() {},
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = ctx.get('pureConfig')
  assert.equal(svc.isVolatile, true)

  const updated = await svc.update({
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { runner: 'dsh_subagent', provider: 'deepseek-official', model: 'deepseek-r1', reasoningEffort: 'high' },
    },
  })
  assert.equal(updated.roles.design.runner, 'dsh_subagent')
  assert.equal(svc.getRole('design').model, 'deepseek-r1')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].id, 'pure-config')
})
