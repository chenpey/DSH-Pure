/**
 * Regression contract for the three-scenario settings redesign:
 *  - 7 config profiles (adds standaloneReview), no `budgets` anywhere
 *  - pureagy roles are pinned to reasoningEffort "inherit"
 *  - delegate_review routes design/dev/standalone to distinct profiles
 *  - subagent records carry no circuit-breaker fields
 *  - settings UI groups three scenarios and drops the budget section
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CONFIG,
  normalizeEasyDevConfig,
  validateRoleConfig,
  migrateLegacyConfig,
  apply as applyConfig,
} from '../plugin/config.js'
import { resolveRoleForArgs } from '../plugin/role-delegation.js'
import { createStateStore } from '../plugin/state-store.js'
import { numericRuleFor, isActiveNumericDraft } from '../client/numeric-drafts.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) { map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

test('three scenario profiles: standaloneReview exists, budgets are gone, agy effort is inherit', () => {
  const defaults = normalizeEasyDevConfig({})
  assert.deepEqual(
    Object.keys(defaults.roles).sort(),
    ['design', 'designReview', 'dev', 'research', 'review', 'scout', 'standaloneReview'],
  )
  assert.deepEqual({ ...defaults.roles.standaloneReview }, {
    provider: 'agy',
    model: '',
    reasoningEffort: 'inherit',
    totalTimeoutSec: 1200,
  })
  for (const role of ['design', 'designReview', 'review', 'standaloneReview']) {
    assert.equal(defaults.roles[role].provider, 'agy')
    assert.equal(defaults.roles[role].reasoningEffort, 'inherit', `${role} must pin agy effort to inherit`)
  }
  assert.equal(Object.hasOwn(defaults, 'budgets'), false)
  assert.equal(defaults.workflow.defaultDesignRounds, 2)
  assert.equal(defaults.workflow.defaultReviewRounds, 2)
})

test('agy provider rejects non-inherit effort; DSH provider keeps the effort selector; budgets rejected on write', () => {
  assert.throws(
    () => validateRoleConfig('design', { provider: 'agy', model: 'x', reasoningEffort: 'high' }),
    /inherit/u,
  )
  assert.equal(validateRoleConfig('design', { provider: 'agy', model: 'x' }).reasoningEffort, 'inherit')
  assert.equal(
    validateRoleConfig('dev', { provider: 'p', model: 'm', reasoningEffort: 'high' }).reasoningEffort,
    'high',
  )
  assert.throws(() => normalizeEasyDevConfig({ ...DEFAULT_CONFIG, budgets: {} }), /unknown top-level field "budgets"/u)
})

test('legacy config migration strips budgets and normalizes legacy runner to provider agy; writes stay strict', async () => {
  const onlyBudgets = migrateLegacyConfig({ budgets: { dev: { maxModelSteps: 5 } } })
  assert.equal(Object.hasOwn(onlyBudgets, 'budgets'), false)

  const legacy = {
    roles: {
      design: { runner: 'pureagy', provider: 'old', model: 'gemini-helium-high', reasoningEffort: 'minimal', totalTimeoutSec: 1200 },
    },
    budgets: { design: { maxModelSteps: 9 } },
    workflow: { defaultDesignRounds: 2, defaultReviewRounds: 2 },
  }
  const migrated = migrateLegacyConfig(legacy)
  assert.equal(Object.hasOwn(migrated, 'budgets'), false)
  assert.equal(Object.hasOwn(migrated.roles.design, 'runner'), false)
  assert.equal(migrated.roles.design.provider, 'agy')
  assert.equal(migrated.roles.design.reasoningEffort, 'inherit')

  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, logger: { warn() {} } }
  applyConfig(ctx, legacy)
  const svc = services.get('easydevConfig')
  assert.equal(Object.hasOwn(svc.get(), 'budgets'), false)
  assert.equal(svc.getRole('design').provider, 'agy')
  assert.equal(svc.getRole('design').reasoningEffort, 'inherit')
  assert.equal(svc.getBudget, undefined)
  await assert.rejects(() => svc.update({ ...svc.get(), budgets: {} }), /unknown top-level field "budgets"/u)
})

test('delegate_review routes design/dev/standalone to three distinct profiles', () => {
  assert.deepEqual(resolveRoleForArgs('review', {}), { ok: true, role: 'standaloneReview' })
  assert.deepEqual(resolveRoleForArgs('review', { stage: 'standalone' }), { ok: true, role: 'standaloneReview' })
  assert.deepEqual(resolveRoleForArgs('review', { stage: 'design' }), { ok: true, role: 'designReview' })
  assert.deepEqual(resolveRoleForArgs('review', { stage: 'dev' }), { ok: true, role: 'review' })
  assert.equal(resolveRoleForArgs('review', { stage: 'qa' }).ok, false)
})

test('subagent records carry no circuit-breaker fields', async () => {
  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
  services.set('storage', createMemoryStorage())
  const store = createStateStore(ctx, { now: () => 1_000_000 })
  await store.reserveSubagent({
    childId: 'child-1',
    parentSessionId: 'parent-1',
    role: 'standaloneReview',
    runner: 'dsh_subagent',
    allowedTools: ['read'],
    budget: { maxModelSteps: 1, maxToolCalls: 1, maxConsecutiveErrors: 1 },
  })
  const rec = await store.getSubagent('child-1')
  assert.equal(Object.hasOwn(rec, 'budget'), false)
  assert.equal(Object.hasOwn(rec, 'counts'), false)
  assert.equal(Object.hasOwn(rec, 'tripReason'), false)
  assert.equal(rec.status, 'active')
  assert.equal(rec.role, 'standaloneReview')
  assert.equal(store.updateSubagentCounts, undefined)
  await store.updateSubagentStatus('child-1', 'completed')
  assert.equal((await store.getSubagent('child-1')).status, 'completed')
})

test('settings page groups three scenarios, drops the budget section, and pins agy effort', () => {
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  // Role labels are shared with the audit table and live in client/role-meta.ts.
  const roleMetaSource = readFileSync(join(ROOT, 'client', 'role-meta.ts'), 'utf8')
  assert.ok(!settings.includes('熔断预算'), 'budget section must be gone')
  assert.ok(!/saved\.budgets|config\?\.budgets/u.test(settings), 'client must not read config.budgets')
  assert.match(settings, /import \{ ROLE_META, type RoleMeta \} from '\.\/role-meta\.ts'/u)
  assert.ok(roleMetaSource.includes("key: 'standaloneReview', label: '独立审查'"), 'standaloneReview profile label')
  assert.ok(roleMetaSource.includes("key: 'designReview', label: '设计审查'"), 'designReview profile label')
  assert.ok(roleMetaSource.includes("key: 'review', label: '开发审查'"), 'review profile label')
  // Every scenario profile the settings page groups is declared in ROLE_META.
  for (const role of ['design', 'designReview', 'dev', 'review', 'standaloneReview']) {
    assert.ok(settings.includes(`roleMeta('${role}')`), `settings page must group ${role}`)
    assert.ok(roleMetaSource.includes(`key: '${role}'`), `role-meta.ts must declare ${role}`)
  }
  assert.ok(settings.includes("nextRole.provider === 'agy'"), 'agy branch must be keyed on provider === agy')
  assert.ok(settings.includes("reasoningEffort = 'inherit'"), 'agy branch must pin inherit effort')
  assert.equal(numericRuleFor('budgets.design.maxToolCalls'), null)
  assert.deepEqual(numericRuleFor('roles.standaloneReview.totalTimeoutSec'), { min: 30, max: 7200 })
  assert.equal(isActiveNumericDraft('roles.standaloneReview.totalTimeoutSec', { roles: { standaloneReview: { provider: 'agy' } } }), true)
  assert.equal(isActiveNumericDraft('roles.standaloneReview.totalTimeoutSec', { roles: { standaloneReview: { provider: 'inherit' } } }), false)
})

test('preset metadata, patch and README no longer advertise the removed circuit breaker', () => {
  const zh = readFileSync(join(ROOT, 'plugin', 'preset-locale', 'easydev', 'zh.json'), 'utf8')
  const en = readFileSync(join(ROOT, 'plugin', 'preset-locale', 'easydev', 'en.json'), 'utf8')
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  for (const [name, text] of [['zh locale', zh], ['en locale', en], ['cordis.patch.yml', patch], ['README.md', readme]]) {
    assert.ok(!/三层(联动)?硬?熔断/u.test(text), `${name} still mentions the removed circuit breaker`)
    assert.ok(!/three-layer|circuit breaker/iu.test(text), `${name} still mentions the removed circuit breaker`)
  }
  assert.ok(!patch.includes('easydevLivenessGovernor'), 'cordis.patch.yml must not isolate easydevLivenessGovernor')
  assert.ok(!patch.includes('liveness-governor'), 'cordis.patch.yml must not mount liveness-governor')
})
