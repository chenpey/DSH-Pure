import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CONFIG,
  DEFAULT_MAX_ACTIVE_SHARDS,
  DEFAULT_ROLE_EFFORT,
  EFFORTS,
  normalizePureConfig,
  validateRoleConfig,
  buildCordisConfigSchema,
  migrateLegacyConfig,
  migrateLegacyRoleConfig,
  apply as applyConfig,
} from '../plugin/config.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('package.json pins engines.dsh to a >=0.3.0-rc.5 lower bound and names @local/dsh-pure', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-pure')
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.5')
  assert.equal(pkg.engines.node, '>=22.19.0')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['./settings-rpc'], './plugin/settings-rpc.js')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-connection'))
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
  assert.match(yaml, /- id: pure-settings-rpc\n\s+name: '@local\/dsh-pure\/settings-rpc'/u, 'must mount the Plugins-page settings Host RPC')
  assert.ok(!/^\s*-\s+subagent\s*$/mu.test(yaml), 'policy allowlist must not include generic subagent')
})

test('discriminated union config enforces runner rules and separates DSH provider from pureagy', () => {
  const defaults = normalizePureConfig({})
  assert.equal(defaults.roles.dev.runner, 'dsh_subagent')
  assert.equal(defaults.roles.design.runner, 'pureagy')
  assert.equal(defaults.roles.review.runner, 'pureagy')
  assert.equal(defaults.roles.designReview.runner, 'pureagy')
  assert.equal(defaults.roles.standaloneReview.runner, 'pureagy')
  // pureagy couples model and effort: the slug suffix carries the tier.
  assert.equal(defaults.roles.design.reasoningEffort, 'inherit')
  assert.equal(defaults.roles.designReview.reasoningEffort, 'inherit')
  assert.equal(defaults.roles.review.reasoningEffort, 'inherit')
  assert.equal(defaults.roles.standaloneReview.reasoningEffort, 'inherit')
  // DSH subagent roles share the default effort (high); `off` is retired.
  assert.equal(DEFAULT_ROLE_EFFORT, 'high')
  assert.equal(EFFORTS.includes('off'), false)
  for (const role of ['scout', 'dev', 'research']) {
    assert.equal(defaults.roles[role].reasoningEffort, 'high', `${role} must default to high`)
  }
  assert.equal(Object.hasOwn(defaults, 'budgets'), false)
  assert.equal(defaults.roles.designReview.provider, undefined)
  const flexible = normalizePureConfig({ roles: { designReview: { runner: 'dsh_subagent', provider: 'deepseek-official', model: 'review-model', reasoningEffort: 'high' } } })
  assert.equal(flexible.roles.designReview.runner, 'dsh_subagent')
  assert.equal(flexible.roles.designReview.model, 'review-model')
  assert.throws(() => validateRoleConfig('designReview', { runner: 'pureagy', provider: 'x' }), /must not specify DSH provider/)
  assert.throws(() => validateRoleConfig('dev', { runner: 'pureagy', model: 'x', reasoningEffort: 'inherit' }), /not allowed/)
  assert.equal(defaults.workflow.defaultReviewRounds, 2)
  assert.equal(defaults.workflow.defaultDesignRounds, 2)
  assert.equal(defaults.workflow.maxActiveShards, 6)

  // dev, scout, research MUST NOT allow pureagy
  for (const role of ['dev', 'scout', 'research']) {
    assert.throws(
      () => validateRoleConfig(role, { runner: 'pureagy', model: 'gemini-pro', reasoningEffort: 'inherit', totalTimeoutSec: 1200 }),
      /not allowed/,
    )
  }

  // pureagy MUST NOT accept DSH provider field
  assert.throws(
    () => validateRoleConfig('design', { runner: 'pureagy', provider: 'deepseek', model: 'gemini-pro', reasoningEffort: 'inherit', totalTimeoutSec: 1200 }),
    /must not specify DSH provider/,
  )

  // pureagy pins reasoning effort to "inherit" (model slug carries the tier)
  assert.throws(
    () => validateRoleConfig('design', { runner: 'pureagy', model: 'gemini-pro', reasoningEffort: 'high' }),
    /reasoningEffort must be "inherit"/,
  )
  assert.equal(validateRoleConfig('design', { runner: 'pureagy', model: 'gemini-pro' }).reasoningEffort, 'inherit')
  assert.equal(validateRoleConfig('standaloneReview', { runner: 'pureagy', model: 'gemini-pro-high' }).model, 'gemini-pro-high')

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


test('workflow.maxActiveShards defaults to 6 and only accepts integers in 1..20', () => {
  assert.equal(DEFAULT_MAX_ACTIVE_SHARDS, 6)
  assert.equal(normalizePureConfig({}).workflow.maxActiveShards, 6)
  assert.equal(normalizePureConfig({ workflow: { maxActiveShards: 1 } }).workflow.maxActiveShards, 1)
  assert.equal(normalizePureConfig({ workflow: { maxActiveShards: 20 } }).workflow.maxActiveShards, 20)
  for (const bad of [0, 21, -1, 1.5, '6']) {
    assert.throws(
      () => normalizePureConfig({ workflow: { maxActiveShards: bad } }),
      /workflow\.maxActiveShards must be an integer in 1\.\.20/,
      `maxActiveShards=${String(bad)} must be rejected`,
    )
  }
})

test('config rejects unknown fields, unknown roles, and typo keys instead of silently dropping them', () => {
  assert.throws(() => normalizePureConfig({ ...DEFAULT_CONFIG, extra: 1 }), /unknown top-level field "extra"/)
  assert.throws(() => normalizePureConfig({ ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles, developer: DEFAULT_CONFIG.roles.dev } }), /unknown role "developer"/)
  assert.throws(() => normalizePureConfig({ ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, reviewRounds: 3 } }), /unknown field "reviewRounds"/)
  assert.throws(() => validateRoleConfig('dev', { runner: 'dsh_subagent', maxSteps: 1 }), /unknown field "maxSteps"/)
  assert.throws(
    () => validateRoleConfig('dev', { runner: 'dsh_subagent', provider: 'p', model: 'm', reasoningEffort: 'off' }),
    /must be one of/,
  )
  assert.equal(
    migrateLegacyRoleConfig({ runner: 'dsh_subagent', provider: 'p', model: 'm', reasoningEffort: 'off' }, 'dev').reasoningEffort,
    'high',
  )
  // Missing `runner` falls back to the role default (dsh_subagent for dev) before retiring `off`.
  assert.equal(migrateLegacyRoleConfig({ reasoningEffort: 'off' }, 'dev').reasoningEffort, 'high')
  // Explicit non-default efforts stay untouched on migration.
  assert.equal(
    migrateLegacyRoleConfig({ runner: 'dsh_subagent', provider: 'p', model: 'm', reasoningEffort: 'low' }, 'dev').reasoningEffort,
    'low',
  )
  // Load-time migration also normalizes a persisted DSH `off` to the default effort.
  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, logger: { warn() {} } }
  applyConfig(ctx, { roles: { dev: { runner: 'dsh_subagent', provider: 'p', model: 'm', reasoningEffort: 'off' } } })
  assert.equal(services.get('pureConfig').getRole('dev').reasoningEffort, 'high')
  assert.throws(() => validateRoleConfig('dev', { runner: 'dsh_subagent', model: 'm', reasoningEffort: 'high', provider: 'p', totalTimeoutSec: 10 }), /must not specify totalTimeoutSec/)
  assert.throws(() => normalizePureConfig({ ...DEFAULT_CONFIG, budgets: {} }), /unknown top-level field "budgets"/)
  assert.throws(() => validateRoleConfig('design', { runner: 'pureagy', model: 'bad model', reasoningEffort: 'inherit' }), /whitespace or control/)
  assert.throws(() => validateRoleConfig('design', { runner: 'pureagy', model: 'ok', reasoningEffort: 'off' }), /reasoningEffort must be "inherit"/)
  assert.equal(validateRoleConfig('design', { runner: 'pureagy', model: 'ok', reasoningEffort: 'inherit' }).reasoningEffort, 'inherit')
})

test('migrateLegacyConfig strips budgets and normalizes pureagy roles on load; writes stay strict', async () => {
  // A retired budgets-only config (no roles) must still migrate cleanly.
  const budgetsOnly = migrateLegacyConfig({ budgets: { dev: { maxModelSteps: 50 } } })
  assert.equal(Object.hasOwn(budgetsOnly, 'budgets'), false)

  const legacy = {
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { runner: 'pureagy', provider: 'old', model: 'gemini-helium-high', reasoningEffort: 'minimal', totalTimeoutSec: 1200 },
      review: { runner: 'pureagy', model: 'gemini-4-neon-high', reasoningEffort: 'off', totalTimeoutSec: 1200 },
    },
    budgets: { design: { maxModelSteps: 9 }, review: { maxToolCalls: 1 } },
  }
  const migrated = migrateLegacyConfig(legacy)
  assert.equal(Object.hasOwn(migrated, 'budgets'), false)
  assert.equal(Object.hasOwn(migrated.roles.design, 'provider'), false)
  assert.equal(migrated.roles.design.reasoningEffort, 'inherit')
  assert.equal(migrated.roles.review.reasoningEffort, 'inherit')
  // Model slug suffixes are passed through untouched (agy owns the tier).
  assert.equal(migrated.roles.review.model, 'gemini-4-neon-high')

  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, logger: { warn() {} } }
  applyConfig(ctx, legacy)
  const svc = services.get('pureConfig')
  assert.equal(Object.hasOwn(svc.get(), 'budgets'), false)
  assert.equal(svc.getRole('review').reasoningEffort, 'inherit')
  assert.equal(svc.getRole('design').model, 'gemini-helium-high')
  assert.equal(svc.getRole('standaloneReview').runner, 'pureagy')
  assert.equal(svc.getBudget, undefined)
  // Writes are strict: retired fields are rejected instead of silently migrated.
  await assert.rejects(() => svc.update({ ...svc.get(), budgets: {} }), /unknown top-level field "budgets"/)
  await assert.rejects(
    () => svc.update({ ...svc.get(), roles: { ...svc.get().roles, design: { runner: 'pureagy', model: 'x', reasoningEffort: 'high', totalTimeoutSec: 1200 } } }),
    /reasoningEffort must be "inherit"/,
  )
})

test('updateWithMeta returns per-call persisted and queues host config/update behind in-flight saves', async () => {
  let releaseEdit
  const editGate = new Promise(resolve => { releaseEdit = resolve })
  let onUpdate = null
  const ctx = {
    services: new Map([['configEditor', { edit: async () => { await editGate } }]]),
    get(key) { return this.services.get(key) },
    provide(key, val) { this.services.set(key, val) },
    on(event, fn) { if (event === 'config/update') onUpdate = fn },
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = ctx.get('pureConfig')

  const pending = svc.updateWithMeta(DEFAULT_CONFIG, { persist: true })
  const newer = { ...DEFAULT_CONFIG, workflow: { defaultReviewRounds: 7, defaultDesignRounds: 7 } }
  onUpdate(newer)
  releaseEdit()
  const { persisted } = await pending
  assert.equal(persisted, true)
  await new Promise(r => setTimeout(r, 10))
  assert.equal(svc.get().workflow.defaultReviewRounds, 7, 'host config/update must not be overwritten by the earlier save')
})

test('buildCordisConfigSchema supplies defaults for every runner and never marks runner required()', () => {
  let requiredCalls = 0
  const node = extra => ({
    _default: undefined,
    _volatile: false,
    _fields: {},
    default(v) { this._default = v; return this },
    volatile() { this._volatile = true; return this },
    required() { requiredCalls++; this._required = true; return this },
    min() { return this },
    max() { return this },
    ...extra,
  })
  const Schema = {
    object(fields) { return node({ _fields: fields }) },
    const(v) { return node({ _const: v }) },
    string() { return node({}) },
    natural() { return node({}) },
    union(list) { return node({ _union: list }) },
    intersect(list) { return node({ _intersect: list }) },
    transform(inner, callback) { return node({ _inner: inner, _transform: callback }) },
  }
  const schema = buildCordisConfigSchema(Schema)
  assert.ok(schema)
  assert.equal(requiredCalls, 0, 'runner fields must use defaults instead of required()')
  assert.deepEqual(schema._default, {})
  assert.ok(schema._fields.roles._default && typeof schema._fields.roles._default === 'object')
  assert.ok(schema._fields.workflow._default)
  assert.equal(schema._fields.workflow._default.maxActiveShards, 6)
  for (const role of ['scout', 'design', 'designReview', 'dev', 'review', 'standaloneReview', 'research']) {
    const roleNode = schema._fields.roles._fields[role]
    assert.ok(roleNode._default && typeof roleNode._default.runner === 'string', `role ${role} needs a default object`)
  }
  // A partial pureagy-eligible role must resolve to the runner-correct shape
  // (no provider default leaking from the pureagy|dsh_subagent union).
  const designNode = schema._fields.roles._fields.design
  assert.equal(typeof designNode._transform, 'function')
  const pure = designNode._transform({ runner: 'pureagy', model: 'x' })
  assert.equal(pure.runner, 'pureagy')
  assert.equal(Object.hasOwn(pure, 'provider'), false)
  assert.equal(pure.model, 'x')
  assert.equal(pure.totalTimeoutSec, 1200)
  const dsh = designNode._transform({ runner: 'dsh_subagent' })
  assert.equal(dsh.provider, 'inherit')
  assert.equal(dsh.model, 'inherit')
  assert.equal(dsh.reasoningEffort, 'high')
  assert.equal(Object.hasOwn(dsh, 'totalTimeoutSec'), false)
  // Retired `off` effort on a DSH role is normalized to the default effort.
  assert.equal(designNode._transform({ runner: 'dsh_subagent', reasoningEffort: 'off' }).reasoningEffort, 'high')
  // DSH-only roles (`scout`/`dev`/`research`) also transform & validate via Schema.transform.
  for (const dshOnlyRole of ['scout', 'dev', 'research']) {
    const nodeRef = schema._fields.roles._fields[dshOnlyRole]
    assert.equal(typeof nodeRef._transform, 'function', `${dshOnlyRole} schema must attach transform`)
    const migrated = nodeRef._transform({ runner: 'dsh_subagent', reasoningEffort: 'off' })
    assert.equal(migrated.reasoningEffort, 'high')
    assert.throws(() => nodeRef._transform({ runner: 'dsh_subagent', totalTimeoutSec: 60 }))
  }
  // A legacy partial pureagy role without `runner` falls back to the role's
  // default runner and is normalized to the pinned effort.
  const legacyNoRunner = designNode._transform({ provider: 'old', model: 'gemini-helium-high', reasoningEffort: 'minimal' })
  assert.equal(legacyNoRunner.runner, 'pureagy')
  assert.equal(Object.hasOwn(legacyNoRunner, 'provider'), false)
  assert.equal(legacyNoRunner.reasoningEffort, 'inherit')
  // Legacy pureagy role fields must be migrated before validateRoleConfig:
  // the Loader resolves Config before apply() can call migrateLegacyConfig().
  const legacy = designNode._transform({
    runner: 'pureagy',
    provider: 'legacy-provider',
    model: 'gemini-helium-high',
    reasoningEffort: 'minimal',
    totalTimeoutSec: 1200,
  })
  assert.equal(legacy.runner, 'pureagy')
  assert.equal(Object.hasOwn(legacy, 'provider'), false)
  assert.equal(legacy.model, 'gemini-helium-high')
  assert.equal(legacy.reasoningEffort, 'inherit')
  assert.equal(legacy.totalTimeoutSec, 1200)
  assert.equal(
    migrateLegacyRoleConfig({ runner: 'pureagy', provider: 'old', reasoningEffort: 'off', model: 'm-low' }, 'design').reasoningEffort,
    'inherit',
  )
  // A partial legacy role without `runner` falls back to the role default runner.
  assert.equal(
    migrateLegacyRoleConfig({ provider: 'old', reasoningEffort: 'high' }, 'design').reasoningEffort,
    'inherit',
  )
  // Exactly one volatile marker: the root config reference. DSH/Comsmokit
  // rejects a volatile field nested inside an enclosing volatile schema.
  const volatileNodes = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (node._volatile === true) volatileNodes.push(node)
    for (const child of Object.values(node._fields ?? {})) walk(child)
    for (const child of node._union ?? []) walk(child)
    for (const child of node._intersect ?? []) walk(child)
  }
  walk(schema)
  assert.equal(volatileNodes.length, 1, 'only the root config schema may be volatile')
  assert.equal(volatileNodes[0], schema)
})

test('pureConfig reads a Cordis root-volatile config ref and reacts to loader/volatile-update', async () => {
  let value = { ...DEFAULT_CONFIG }
  const configRef = { get: () => value }
  let onVolatile = null
  const ctx = {
    services: new Map(),
    get(key) { return this.services.get(key) },
    provide(key, val) { this.services.set(key, val) },
    on(event, fn) { if (event === 'loader/volatile-update') onVolatile = fn },
    logger: { warn() {} },
  }
  applyConfig(ctx, configRef)
  const svc = ctx.get('pureConfig')
  assert.equal(svc.getRole('dev').runner, 'dsh_subagent')

  value = {
    ...DEFAULT_CONFIG,
    workflow: { defaultDesignRounds: 5, defaultReviewRounds: 6 },
    // Legacy persisted shapes must be migrated on hot reload too.
    budgets: { design: { maxModelSteps: 9 } },
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { runner: 'pureagy', provider: 'old', model: 'gemini-helium-high', reasoningEffort: 'minimal', totalTimeoutSec: 1200 },
    },
  }
  assert.equal(typeof onVolatile, 'function')
  onVolatile([[]])
  // Host volatile updates are serialized through the same queue as saves, so
  // the listener observes the new value on the next microtask turn.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(svc.get().workflow.defaultDesignRounds, 5)
  assert.equal(svc.get().workflow.defaultReviewRounds, 6)
  // Legacy persisted `workflow` blocks without the cap are filled with the default 6.
  assert.equal(svc.get().workflow.maxActiveShards, 6)
  assert.equal(Object.hasOwn(svc.get(), 'budgets'), false)
  assert.equal(svc.getRole('design').reasoningEffort, 'inherit')
  assert.equal(Object.hasOwn(svc.getRole('design'), 'provider'), false)
})

test('saving through a loader volatile edit notifies listeners exactly once', async () => {
  let hostValue = { ...DEFAULT_CONFIG }
  let onVolatile = null
  let notifyCount = 0
  const entry = { options: { id: 'pure-config' } }
  const ctx = {
    services: new Map([['configEditor', {
      entries: () => [entry],
      async edit(target, change) {
        assert.equal(target, entry)
        hostValue = change(hostValue, {})
        // Simulate cordis-plugin-loader: commit the volatile ref and emit the
        // event synchronously before editor.edit() resolves.
        onVolatile([['config']])
      },
    }]]),
    get(key) { return this.services.get(key) },
    provide(key, val) { this.services.set(key, val) },
    on(event, fn) { if (event === 'loader/volatile-update') onVolatile = fn },
    logger: { warn() {} },
  }
  applyConfig(ctx, { get: () => hostValue })
  const svc = ctx.get('pureConfig')
  svc.onChange(() => { notifyCount++ })
  const next = { ...DEFAULT_CONFIG, workflow: { defaultDesignRounds: 3, defaultReviewRounds: 4 } }
  const saved = await svc.updateWithMeta(next, { persist: true })
  assert.equal(saved.persisted, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(notifyCount, 1, 'the loader/volatile-update emitted by the save must not notify a second time')
  assert.equal(svc.get().workflow.defaultReviewRounds, 4)
  assert.equal(hostValue.workflow.defaultReviewRounds, 4)
})

test('loader/volatile-update during an in-flight save is queued and wins over the stale save', async () => {
  let hostValue = { ...DEFAULT_CONFIG, workflow: { defaultDesignRounds: 2, defaultReviewRounds: 2 } }
  let releaseEdit
  const gate = new Promise(resolve => { releaseEdit = resolve })
  let onVolatile = null
  let notifyCount = 0
  const ctx = {
    services: new Map([['configEditor', {
      entries: () => [{ options: { id: 'pure-config' } }],
      async edit(_entry, change) {
        await gate
        // This fake edit does not itself re-emit; the external host update is
        // simulated separately while the save is still in flight.
        return change(hostValue, {})
      },
    }]]),
    get(key) { return this.services.get(key) },
    provide(key, val) { this.services.set(key, val) },
    on(event, fn) { if (event === 'loader/volatile-update') onVolatile = fn },
    logger: { warn() {} },
  }
  applyConfig(ctx, { get: () => hostValue })
  const svc = ctx.get('pureConfig')
  svc.onChange(() => { notifyCount++ })
  const pending = svc.updateWithMeta(
    { ...DEFAULT_CONFIG, workflow: { defaultDesignRounds: 3, defaultReviewRounds: 4 } },
    { persist: true },
  )
  const external = { ...DEFAULT_CONFIG, workflow: { defaultDesignRounds: 9, defaultReviewRounds: 9 } }
  hostValue = external
  onVolatile([[]])
  // Must not apply synchronously in the middle of the in-flight save.
  assert.equal(svc.get().workflow.defaultReviewRounds, 2)
  releaseEdit()
  await pending
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(svc.get().workflow.defaultReviewRounds, 9, 'the queued host update must not be overwritten by the stale save')
  assert.equal(notifyCount, 2)
})

test('pureConfig persists through the DSH rc.5 configEditor.edit(entry, change) contract', async () => {
  const entry = { options: { id: 'pure-config' } }
  let receivedEntry = null
  let derived = null
  const ctx = {
    services: new Map([['configEditor', {
      entries: () => [entry],
      async edit(target, change) {
        receivedEntry = target
        derived = change({ ...DEFAULT_CONFIG }, {})
      },
    }]]),
    get(key) { return this.services.get(key) },
    provide(key, val) { this.services.set(key, val) },
    on() {},
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = ctx.get('pureConfig')
  const updated = await svc.update({
    ...DEFAULT_CONFIG,
    workflow: { defaultDesignRounds: 3, defaultReviewRounds: 4 },
  })
  assert.equal(receivedEntry, entry)
  assert.equal(derived.workflow.defaultDesignRounds, 3)
  assert.equal(updated.workflow.defaultReviewRounds, 4)
  assert.equal(svc.lastPersisted, true)
})

test('preset pure services are isolated from the root realm and plugin inject declarations are Cordis arrays', async () => {
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  for (const service of ['pureStateStore', 'pureService', 'pureRoleDelegation']) {
    assert.match(yaml, new RegExp(`${service}: true`), `preset group must isolate ${service}`)
  }
  assert.ok(!yaml.includes('pureLivenessGovernor'), 'the retired circuit breaker service must not be isolated')
  assert.ok(!yaml.includes('liveness-governor'), 'the retired circuit breaker plugin must not be mounted')
  assert.match(yaml, /- id: pure-config\n\s+name: '@local\/dsh-pure\/config'/u)
  assert.match(yaml, /- id: pure-client-host\n\s+name: '@local\/dsh-pure'/u)
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./client'], './client/bundle.js')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-api-remotes'))
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-session-panel'))
  const modules = [
    '../plugin/config.js',
    '../plugin/state-store.js',
    '../plugin/pure-service.js',
    '../plugin/commands.js',
    '../plugin/role-delegation.js',
    '../plugin/policy.js',
    '../plugin/guard.js',
  ]
  for (const spec of modules) {
    const mod = await import(spec)
    assert.ok(Array.isArray(mod.inject), `${spec} inject must be a Cordis service-key array`)
    assert.ok(mod.inject.every(name => typeof name === 'string'), `${spec} inject entries must be strings`)
  }
})

test('package.json files and non-wildcard exports point to existing paths and redaction checksum matches', async () => {
  const { existsSync } = await import('node:fs')
  const { createHash } = await import('node:crypto')
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  for (const entry of pkg.files) {
    if (entry.startsWith('!') || entry.includes('*')) continue
    assert.ok(existsSync(join(ROOT, entry)), `package.json files entry missing on disk: ${entry}`)
  }
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (key.includes('*') || key === './package.json') continue
    assert.ok(existsSync(join(ROOT, target)), `package.json export ${key} target missing: ${target}`)
  }
  const jsonBytes = readFileSync(join(ROOT, 'guards', 'redaction-rules.json'))
  const expectedHash = readFileSync(join(ROOT, 'guards', 'redaction-rules.sha256'), 'utf8').trim().split(/\s+/u)[0]
  assert.equal(createHash('sha256').update(jsonBytes).digest('hex'), expectedHash)
})
