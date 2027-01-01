import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPlainObject } from '../plugin/lib/shared.js'
import {
  DEFAULT_CONFIG,
  DEFAULT_MAX_ACTIVE_SHARDS,
  DEFAULT_ROLE_EFFORT,
  EFFORTS,
  normalizeCompaction,
  normalizeEasyDevConfig,
  validateRoleConfig,
  buildCordisConfigSchema,
  apply as applyConfig,
} from '../plugin/config.js'
import {
  DEFAULT_THRESHOLD_RATIO,
  HEADROOM_TOKENS,
  compactionModelKey,
  formatTokenCount,
  percentToRatio,
  ratioToPercent,
  recommendThresholdRatio,
  resolveEffectiveModelPolicies,
  thresholdTokensFor,
} from '../plugin/lib/compaction-policy.js'
import { CATALOG_CACHE_TTL_MS, createModelCatalog } from '../plugin/lib/model-catalog.js'
import { canonicalDeepEqual, syncPresetCompactionPolicies } from '../plugin/lib/compaction-sync.js'
import {
  COMPACTION_BOOTSTRAP_RETRY_DELAYS_MS,
  createCompactionBootstrap,
} from '../plugin/lib/compaction-bootstrap.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('package.json pins engines.dsh to a >=0.4.0-rc.1 lower bound and names @local/easydev', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/easydev')
  assert.equal(pkg.engines.dsh, '>=0.4.0-rc.1')
  assert.equal(pkg.engines.node, '>=22.19.0')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['./settings-rpc'], './plugin/settings-rpc.js')
  assert.equal(pkg.exports['./bundled-skills'], './plugin/bundled-skills.js')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-connection'))
})

test('cordis.patch.yml exposes only 1 visible preset easydev, mounts easydev-bundled-skills, and omits generic subagent', () => {
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const presetMatches = yaml.match(/name:\s*['"]@local\/easydev\/presets\/[^'"]+['"]/gu) ?? []
  assert.equal(presetMatches.length, 1, 'must expose exactly one visible preset')
  assert.match(presetMatches[0], /presets\/easydev/)
  assert.ok(!yaml.includes('@deepseek-ai/dsh-tool-subagent\n'), 'must not mount generic dsh-tool-subagent')
  assert.ok(!yaml.includes("'@deepseek-ai/dsh-tool-subagent'"), 'must not mount generic dsh-tool-subagent')
  assert.ok(yaml.includes('@deepseek-ai/dsh-tool-subagent-control'), 'must mount dsh-tool-subagent-control')
  assert.match(yaml, /- id: easydev-bundled-skills\n\s+name: '@local\/easydev\/bundled-skills'/u, 'must mount bundled skills via dedicated package-anchored provider')
  assert.ok(!yaml.includes('bundledSkillDir:'), 'must not override dsh-skill-filesystem bundledSkillDir with a cwd-relative path')
  assert.match(yaml, /- id: easydev-settings-rpc\n\s+name: '@local\/easydev\/settings-rpc'/u, 'must mount the Plugins-page settings Host RPC')
  assert.ok(!/^\s*-\s+subagent\s*$/mu.test(yaml), 'policy allowlist must not include generic subagent')
})

test('unified provider role config defaults all 7 roles to inherit and enforces agy and DSH provider rules', () => {
  const defaults = normalizeEasyDevConfig({})
  // Regression guard: no role profile may fall back to agy (or any concrete
  // provider). Every profile starts as `inherit` so the package works out of
  // the box without an agy login or per-model authorization.
  for (const role of ['design', 'designReview', 'review', 'standaloneReview', 'dev', 'scout', 'research']) {
    assert.deepEqual(DEFAULT_CONFIG.roles[role], { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' })
    assert.deepEqual(defaults.roles[role], { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' })
    assert.equal(Object.hasOwn(defaults.roles[role], 'runner'), false)
    assert.notEqual(defaults.roles[role].provider, 'agy', `${role} must not default to agy`)
  }
  assert.equal(DEFAULT_ROLE_EFFORT, 'high')
  assert.equal(EFFORTS.includes('off'), false)
  assert.equal(Object.hasOwn(defaults, 'budgets'), false)
  assert.equal(defaults.workflow.defaultReviewRounds, 2)
  assert.equal(defaults.workflow.defaultDesignRounds, 2)
  assert.equal(defaults.workflow.maxActiveShards, 6)

  // All 7 roles allow provider: 'agy' with default ('') or composite slug models.
  for (const role of ['scout', 'design', 'designReview', 'dev', 'review', 'standaloneReview', 'research']) {
    assert.deepEqual(validateRoleConfig(role, { provider: 'agy', model: '', reasoningEffort: 'inherit' }), {
      provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200,
    })
    assert.equal(validateRoleConfig(role, { provider: 'agy', model: 'gemini-4-neon-high' }).model, 'gemini-4-neon-high')
    assert.throws(() => validateRoleConfig(role, { provider: 'agy', model: 'inherit' }), /must not be "inherit"/)
    assert.throws(() => validateRoleConfig(role, { provider: 'agy', model: '-foo' }), /must not start with "-"/)
    assert.throws(() => validateRoleConfig(role, { provider: 'agy', reasoningEffort: 'high' }), /reasoningEffort must be "inherit"/)
    assert.throws(() => validateRoleConfig(role, { provider: 'agy', totalTimeoutSec: 29 }), /30\.\.7200/)
    assert.throws(() => validateRoleConfig(role, { provider: 'agy', totalTimeoutSec: 7201 }), /30\.\.7200/)
    assert.equal(validateRoleConfig(role, { provider: 'agy', totalTimeoutSec: 30 }).totalTimeoutSec, 30)
    assert.equal(validateRoleConfig(role, { provider: 'agy', totalTimeoutSec: 7200 }).totalTimeoutSec, 7200)
  }

  // DSH providers keep DSH rules: provider id charset, no totalTimeoutSec, EFFORTS allowed.
  assert.throws(() => validateRoleConfig('dev', { provider: 'magpie', totalTimeoutSec: 600 }), /must not specify totalTimeoutSec/)
  assert.throws(() => validateRoleConfig('dev', { provider: 'bad provider!' }), /not a valid provider id/)
  assert.deepEqual(validateRoleConfig('dev', { provider: 'magpie', model: 'm1', reasoningEffort: 'medium' }), {
    provider: 'magpie', model: 'm1', reasoningEffort: 'medium',
  })
  const flexible = normalizeEasyDevConfig({ roles: { designReview: { provider: 'deepseek-official', model: 'review-model', reasoningEffort: 'high' } } })
  assert.equal(flexible.roles.designReview.provider, 'deepseek-official')
  assert.equal(flexible.roles.designReview.model, 'review-model')
  // Legacy `runner` field is no longer part of the schema on write.
  assert.throws(() => validateRoleConfig('design', { runner: 'legacy', model: 'x' }), /unknown field "runner"/)
})

test('easydevConfig supports volatile in-place updates and persists via configEditor.edit()', async () => {
  const edits = []
  const ctx = {
    services: new Map([['configEditor', { edit: async (id, val) => edits.push({ id, val }) }]]),
    get(key) { return this.services.get(key) },
    provide(key, val) { this.services.set(key, val) },
    on() {},
  }
  applyConfig(ctx, DEFAULT_CONFIG)
  const svc = ctx.get('easydevConfig')

  const updated = await svc.update({
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { provider: 'deepseek-official', model: 'deepseek-r1', reasoningEffort: 'high' },
    },
  })
  assert.equal(updated.roles.design.provider, 'deepseek-official')
  assert.equal(svc.getRole('design').model, 'deepseek-r1')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].id, 'easydev-config')
})


test('workflow.maxActiveShards defaults to 6 and only accepts integers in 1..20', () => {
  assert.equal(DEFAULT_MAX_ACTIVE_SHARDS, 6)
  assert.equal(normalizeEasyDevConfig({}).workflow.maxActiveShards, 6)
  assert.equal(normalizeEasyDevConfig({ workflow: { maxActiveShards: 1 } }).workflow.maxActiveShards, 1)
  assert.equal(normalizeEasyDevConfig({ workflow: { maxActiveShards: 20 } }).workflow.maxActiveShards, 20)
  for (const bad of [0, 21, -1, 1.5, '6']) {
    assert.throws(
      () => normalizeEasyDevConfig({ workflow: { maxActiveShards: bad } }),
      /workflow\.maxActiveShards must be an integer in 1\.\.20/,
      `maxActiveShards=${String(bad)} must be rejected`,
    )
  }
})

test('config rejects unknown fields, unknown roles, and typo keys instead of silently dropping them', () => {
  assert.throws(() => normalizeEasyDevConfig({ ...DEFAULT_CONFIG, extra: 1 }), /unknown top-level field "extra"/)
  assert.throws(() => normalizeEasyDevConfig({ ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles, developer: DEFAULT_CONFIG.roles.dev } }), /unknown role "developer"/)
  assert.throws(() => normalizeEasyDevConfig({ ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, reviewRounds: 3 } }), /unknown field "reviewRounds"/)
  assert.throws(() => validateRoleConfig('dev', { maxSteps: 1 }), /unknown field "maxSteps"/)
  assert.throws(
    () => validateRoleConfig('dev', { provider: 'p', model: 'm', reasoningEffort: 'off' }),
    /must be one of/,
  )
  assert.throws(() => validateRoleConfig('dev', { model: 'm', reasoningEffort: 'high', provider: 'p', totalTimeoutSec: 10 }), /must not specify totalTimeoutSec/)
  assert.throws(() => normalizeEasyDevConfig({ ...DEFAULT_CONFIG, budgets: {} }), /unknown top-level field "budgets"/)
  assert.throws(() => validateRoleConfig('design', { provider: 'agy', model: 'bad model' }), /whitespace or control/)
  assert.throws(() => validateRoleConfig('design', { provider: 'agy', model: 'ok', reasoningEffort: 'off' }), /reasoningEffort must be "inherit"/)
  assert.equal(validateRoleConfig('design', { provider: 'agy', model: 'ok' }).reasoningEffort, 'inherit')
})

test('buildCordisConfigSchema strictly validates every provider shape and never uses required()', () => {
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
    any() { return node({ _any: true }) },
    object(fields) { return node({ _fields: fields }) },
    const(v) { return node({ _const: v }) },
    string() { return node({}) },
    natural() { return node({}) },
    union(list) { return node({ _union: list }) },
    intersect(list) { return node({ _intersect: list }) },
    transform(inner, callback, preserve) {
      const applyInnerDefaults = (val) => {
        if (val && typeof val === 'object' && !Array.isArray(val) && inner?._fields) {
          const filled = { ...val }
          for (const [k, field] of Object.entries(inner._fields)) {
            if (filled[k] === undefined && field && field._default !== undefined) {
              filled[k] = field._default
            }
          }
          return filled
        }
        return val
      }
      return node({
        _inner: inner,
        _transform: (val) => callback(applyInnerDefaults(val)),
        _preserve: preserve,
      })
    },
  }
  const schema = buildCordisConfigSchema(Schema)
  assert.ok(schema)
  assert.equal(requiredCalls, 0, 'provider fields must use defaults instead of required()')
  assert.deepEqual(schema._default, {})
  const rootFields = schema._inner._fields
  assert.ok(rootFields.roles._default && typeof rootFields.roles._default === 'object')
  assert.ok(rootFields.workflow._default)
  assert.equal(rootFields.workflow._default.maxActiveShards, 6)
  const roleNodes = rootFields.roles._fields
  for (const role of ['scout', 'design', 'designReview', 'dev', 'review', 'standaloneReview', 'research']) {
    const roleNode = roleNodes[role]
    assert.equal(roleNode._preserve, true, `role ${role} transform must not double-invoke its callback`)
    assert.ok(roleNode._default && typeof roleNode._default.provider === 'string', `role ${role} needs a default object`)
    assert.equal(Object.hasOwn(roleNode._default, 'runner'), false)
    // P2-4: inner fields must not attach field-level `.default()` when Schema.transform is present,
    // otherwise Schemastery injects e.g. model/totalTimeoutSec before validateRoleConfig runs and breaks provider switches.
    assert.equal(roleNode._inner._fields.provider._default, undefined)
    assert.equal(roleNode._inner._fields.model._default, undefined)
    assert.equal(roleNode._inner._fields.totalTimeoutSec._default, undefined)
    assert.equal(roleNode._inner._fields.reasoningEffort._default, undefined)
    assert.deepEqual(roleNode._inner._fields.reasoningEffort._union, EFFORTS)
    assert.equal(roleNode._transform({ provider: 'agy', model: '' }).provider, 'agy')
  }
  assert.deepEqual(roleNodes.dev._transform({ provider: 'agy' }), {
    provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200,
  })
  const designNode = roleNodes.design
  assert.equal(typeof designNode._transform, 'function')
  assert.deepEqual(designNode._transform({ provider: 'agy', model: 'x' }), {
    provider: 'agy', model: 'x', reasoningEffort: 'inherit', totalTimeoutSec: 1200,
  })
  const dsh = designNode._transform({ provider: 'deepseek-official' })
  assert.equal(dsh.provider, 'deepseek-official')
  assert.equal(dsh.model, 'inherit')
  assert.equal(dsh.reasoningEffort, 'high')
  assert.equal(Object.hasOwn(dsh, 'totalTimeoutSec'), false)
  // Strict validation: invalid or legacy shapes throw instead of silently recovering.
  assert.throws(() => designNode._transform({ provider: 'deepseek-official', reasoningEffort: 'off', model: 'm' }), /must be one of/)
  assert.throws(() => designNode._transform({ provider: 'agy', model: 'x', reasoningEffort: 'high', totalTimeoutSec: 1200 }), /reasoningEffort must be "inherit"/)
  assert.throws(() => designNode._transform({ runner: 'legacy', model: 'x' }), /unknown field "runner"/)
  assert.throws(() => roleNodes.dev._transform({ provider: 'magpie', totalTimeoutSec: 60 }), /must not specify totalTimeoutSec/)

  const modelsNode = rootFields.models
  assert.equal(modelsNode._inner._any, true)
  assert.equal(modelsNode._preserve, true)
  assert.deepEqual(modelsNode._default, {})
  const validModels = modelsNode._transform({
    good: {
      entries: [
        { provider: 'magpie', model: 'm1', days: [1] },
        { provider: 'magpie', model: 'fb' },
      ],
    },
  })
  assert.deepEqual(Object.keys(validModels), ['good'])
  assert.throws(() => modelsNode._transform({ bad: { entries: [{ provider: 'magpie', model: 'm1', days: [1] }] } }), /always-available/)

  const compactionNode = rootFields.compaction
  assert.equal(compactionNode._inner._any, true)
  assert.equal(compactionNode._preserve, true)
  assert.deepEqual(compactionNode._default, DEFAULT_CONFIG.compaction)
  assert.deepEqual(
    { ...compactionNode._transform({ modelPolicies: [{ provider: 'magpie', model: 'm1', thresholdRatio: 0.4 }] }).modelPolicies[0] },
    { provider: 'magpie', model: 'm1', thresholdRatio: 0.4 },
  )
  assert.throws(() => compactionNode._transform({ defaultRatio: 0.5 }), /unknown field "defaultRatio"/)

  const routed = schema._transform({
    roles: { dev: { provider: 'auto', model: 'good', reasoningEffort: 'high' } },
    workflow: { defaultReviewRounds: 2, defaultDesignRounds: 2, maxActiveShards: 6 },
    models: validModels,
  })
  assert.deepEqual({ ...routed.roles.dev }, { provider: 'auto', model: 'good', reasoningEffort: 'high' })
  assert.throws(
    () => schema._transform({ roles: { scout: { provider: 'auto', model: 'gone' } }, models: validModels }),
    /must reference a logical model defined in models/,
  )

  // Exactly one volatile marker: the root config reference. DSH/Comsmokit
  // rejects a volatile field nested inside an enclosing volatile schema.
  const volatileNodes = []
  const walk = n => {
    if (!n || typeof n !== 'object') return
    if (n._volatile === true) volatileNodes.push(n)
    for (const child of Object.values(n._fields ?? {})) walk(child)
    for (const child of n._union ?? []) walk(child)
    for (const child of n._intersect ?? []) walk(child)
    if (n._inner) walk(n._inner)
  }
  walk(schema)
  assert.equal(volatileNodes.length, 1, 'only the root config schema may be volatile')
  assert.equal(volatileNodes[0], schema)
})

test('isPlainObject accepts only plain objects and null-prototype objects, never class instances or throwing proxies', () => {
  assert.equal(isPlainObject({}), true)
  assert.equal(isPlainObject(Object.create(null)), true)
  for (const value of [null, undefined, [], new Date(), /x/u, new Map(), new Set(), new Error('x'), new (class Foo {})()]) {
    assert.equal(isPlainObject(value), false, `${String(value)} must not be a plain object`)
  }
  const throwingProxy = new Proxy({}, { getPrototypeOf() { throw new Error('trap boom') } })
  assert.equal(isPlainObject(throwingProxy), false)
})

test('easydevConfig reads a Cordis root-volatile config ref and reacts to loader/volatile-update', async () => {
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
  const svc = ctx.get('easydevConfig')
  assert.equal(svc.getRole('dev').provider, 'inherit')

  value = {
    ...DEFAULT_CONFIG,
    workflow: { defaultDesignRounds: 5, defaultReviewRounds: 6 },
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { provider: 'agy', model: 'gemini-helium-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 },
    },
  }
  assert.equal(typeof onVolatile, 'function')
  onVolatile([[]])
  // Host volatile updates are serialized through the same queue as saves, so
  // the listener observes the new value on the next microtask turn.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(svc.get().workflow.defaultDesignRounds, 5)
  assert.equal(svc.get().workflow.defaultReviewRounds, 6)
  assert.equal(svc.get().workflow.maxActiveShards, 6)
  assert.equal(svc.getRole('design').reasoningEffort, 'inherit')
  assert.equal(svc.getRole('design').provider, 'agy')
  assert.equal(svc.getRole('design').model, 'gemini-helium-high')
})

test('saving through a loader volatile edit notifies listeners exactly once', async () => {
  let hostValue = { ...DEFAULT_CONFIG }
  let onVolatile = null
  let notifyCount = 0
  const entry = { options: { id: 'easydev-config' } }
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
  const svc = ctx.get('easydevConfig')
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
      entries: () => [{ options: { id: 'easydev-config' } }],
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
  const svc = ctx.get('easydevConfig')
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

test('easydevConfig persists through the DSH rc.5 configEditor.edit(entry, change) contract', async () => {
  const entry = { options: { id: 'easydev-config' } }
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
  const svc = ctx.get('easydevConfig')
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
  for (const service of ['easydevStateStore', 'easydevService', 'easydevRoleDelegation']) {
    assert.match(yaml, new RegExp(`${service}: true`), `preset group must isolate ${service}`)
  }
  assert.ok(!yaml.includes('easydevLivenessGovernor'), 'the retired circuit breaker service must not be isolated')
  assert.ok(!yaml.includes('liveness-governor'), 'the retired circuit breaker plugin must not be mounted')
  assert.match(yaml, /- id: easydev-config\n\s+name: '@local\/easydev\/config'/u)
  assert.match(yaml, /- id: easydev-client-host\n\s+name: '@local\/easydev'/u)
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./client'], './client/bundle.js')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-api-remotes'))
  // The compact todo dock registers into `conversation.input.dock`, which the
  // conversation client package declares, so the client graph must wait on it.
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-session-panel'))
  const modules = [
    '../plugin/config.js',
    '../plugin/bundled-skills.js',
    '../plugin/state-store.js',
    '../plugin/easydev-service.js',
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

test('applyConfig warns and falls back to DEFAULT_CONFIG on invalid or throwing host config', async () => {
  const warnings = []
  const services = new Map()
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(ctx, { roles: { dev: { provider: 'p', model: 'm', reasoningEffort: 'off' } } })
  const svc = services.get('easydevConfig')
  assert.ok(svc, 'easydevConfig service must still mount on invalid config')
  assert.deepEqual(svc.get(), DEFAULT_CONFIG)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /fell back to defaults after validation error/u)
  await assert.rejects(() => svc.update({ ...svc.get(), extra: true }), /unknown top-level field/)

  // Invalid provider errors summarize length instead of echoing raw secret strings.
  const secret = `1bad-provider-${'x'.repeat(200)}`
  assert.throws(
    () => validateRoleConfig('dev', { provider: secret, model: 'deepseek-r1' }),
    error => error.message.includes(`length=${secret.length}`) && !error.message.includes('bad-provider'),
  )

  // If host config.get() itself throws, applyConfig still mounts with DEFAULT_CONFIG.
  const services2 = new Map()
  const ctx2 = {
    get: k => services2.get(k),
    provide: (k, v) => services2.set(k, v),
    on() {},
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(ctx2, { get() { throw new Error('broken host ref') } })
  assert.deepEqual(services2.get('easydevConfig').get(), DEFAULT_CONFIG)
})

const ROUTED_MODELS = () => ({
  'deepseek-v4.1-flash': {
    entries: [
      {
        provider: 'magpie',
        model: 'opendesign/deepseek-v4.1-flash-eco-1214',
        days: [1, 2, 3, 4, 5],
        windows: [['09:00', '12:00'], ['22:00', '02:00']],
      },
      { provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 900 },
    ],
  },
})

test('models routing table enforces the frozen schema rules on write', () => {
  const models = normalizeEasyDevConfig({ models: ROUTED_MODELS() }).models
  const model = models['deepseek-v4.1-flash']
  assert.deepEqual([...model.entries[0].days], [1, 2, 3, 4, 5])
  assert.deepEqual(model.entries[0].windows.map(window => [...window]), [['09:00', '12:00'], ['22:00', '02:00']])
  // A non-agy entry may omit `reasoningEffort`: it then inherits the role's
  // effort at dispatch time (`bindingOf`), so no default is written back.
  assert.equal(Object.hasOwn(model.entries[0], 'reasoningEffort'), false)
  assert.deepEqual(Object.keys(model.entries[0]), ['provider', 'model', 'days', 'windows'], 'omitted effort is not materialized')
  assert.deepEqual({ ...model.entries[1] }, {
    provider: 'agy',
    model: 'gemini-helium-high',
    reasoningEffort: 'inherit',
    totalTimeoutSec: 900,
  })
  assert.deepEqual(Object.keys(model.entries[1]), ['provider', 'model', 'reasoningEffort', 'totalTimeoutSec'], 'entry key order is frozen')
  assert.deepEqual(Object.keys(model), ['entries'], 'a route carries only entries: windows are always Beijing time')

  const accept = mutate => {
    const next = ROUTED_MODELS()
    mutate(next['deepseek-v4.1-flash'])
    return normalizeEasyDevConfig({ models: next })
  }
  const acceptEffort = effort => normalizeEasyDevConfig({
    models: {
      r: {
        entries: [
          { provider: 'magpie', model: 'm1', reasoningEffort: effort },
          { provider: 'magpie', model: 'fallback' },
        ],
      },
    },
  }).models.r
  assert.equal(acceptEffort('high').entries[0].reasoningEffort, 'high', 'an explicit entry effort is kept as written')
  assert.equal(Object.hasOwn(acceptEffort('high').entries[1], 'reasoningEffort'), false, 'the sibling entry still inherits')
  // days are deduped and a cross-midnight window (start > end) is legal.
  assert.deepEqual([...accept(m => { m.entries[0].days = [1, 1, 3] }).models['deepseek-v4.1-flash'].entries[0].days], [1, 3])
  assert.deepEqual(
    accept(m => { m.entries[0].windows = [['22:00', '02:00']] }).models['deepseek-v4.1-flash'].entries[0].windows.map(w => [...w]),
    [['22:00', '02:00']],
    'a cross-midnight window (start > end) is legal',
  )

  const reject = (mutate, pattern, label) => {
    assert.throws(() => accept(mutate), pattern, label)
  }
  reject(m => { m.retries = 3 }, /models\.deepseek-v4\.1-flash has unknown field "retries"/u, 'unknown model field')
  reject(m => { m.routes = [] }, /models\.deepseek-v4\.1-flash has unknown field "routes"/u, 'legacy routes field is rejected on write')
  reject(m => { m.entries = [] }, /entries must be a non-empty array/u, 'empty entries')
  reject(m => { delete m.entries }, /entries must be a non-empty array/u, 'missing entries')
  reject(m => { m.entries = m.entries.slice(0, 1) }, /must contain at least one always-available entry \(no days and no windows\)/u, 'no always-available entry')
  reject(m => { m.entries = [m.entries[1], m.entries[0]] }, /must list all time-windowed entries before the first always-available entry/u, 'always-available entry not last')
  reject(m => { m.entries.push({ provider: 'magpie', model: 'x', days: [1] }) }, /must list all time-windowed entries before the first always-available entry/u, 'time-windowed entry after an always-available one')
  reject(m => { m.entries[0] = 'nope' }, /models\.deepseek-v4\.1-flash\.entries\[0\] must be an object/u, 'non-object entry')
  reject(m => { m.entries[0].days = [0, 1] }, /days must contain integers in 1\.\.7/u, 'day out of range')
  reject(m => { m.entries[0].days = [] }, /days must be a non-empty array/u, 'empty days')
  reject(m => { m.entries[0].windows = [['9:00', '12:00']] }, /windows entries must be "HH:MM"/u, 'window format')
  reject(m => { m.entries[0].windows = [['09:00', '09:00']] }, /windows entries must have different start and end/u, 'equal start/end')
  reject(m => { m.entries[0].windows = [['09:00']] }, /windows entries must be \[start, end\]/u, 'window arity')
  reject(m => { m.entries[0].windows = [] }, /windows must be a non-empty array/u, 'empty windows')
  reject(m => { m.entries[0].provider = 'auto' }, /provider must be a real provider, not "auto"/u, 'auto entry provider')
  reject(m => { m.entries[0].provider = 'inherit' }, /provider must be a real provider, not "inherit"/u, 'inherit entry provider')
  reject(m => { m.entries[0].provider = 'bad provider!' }, /is not a valid provider id/u, 'invalid provider id')
  reject(m => { m.entries[0].model = 'inherit' }, /entries\[0\]\.model must not be "inherit"/u, 'inherit entry model')
  reject(m => { m.entries[0].model = 'bad model' }, /must not contain whitespace or control characters/u, 'unsafe non-agy entry model')
  reject(m => { m.entries[0].totalTimeoutSec = 600 }, /must not specify totalTimeoutSec/u, 'non-agy entry timeout')
  reject(m => { m.entries[0].extra = 1 }, /has unknown field "extra"/u, 'unknown entry field')
  reject(m => { m.extra = 1 }, /models\.deepseek-v4\.1-flash has unknown field "extra"/u, 'unknown model field')
  reject(m => { m.entries[0].reasoningEffort = 'turbo' }, /reasoningEffort must be one of/u, 'invalid entry effort')
  reject(m => { m.entries[0].reasoningEffort = null }, /reasoningEffort must be one of/u, 'null entry effort is rejected too')
  // `timeZone` is retired: routing windows are always Beijing time, so a config
  // that still carries the field is rejected on write (load migration strips it).
  reject(m => { m.timeZone = 'Asia/Shanghai' }, /models\.deepseek-v4\.1-flash has unknown field "timeZone"/u, 'retired timeZone field')
  reject(m => { m.timeZone = 8 }, /models\.deepseek-v4\.1-flash has unknown field "timeZone"/u, 'retired non-string timeZone field')
  assert.throws(
    () => normalizeEasyDevConfig({ models: { m: { entries: [{ provider: 'agy', model: 'g', totalTimeoutSec: 10 }, { provider: 'magpie', model: 'x' }] } } }),
    /entries\[0\]\.totalTimeoutSec must be an integer in 30\.\.7200/u,
    'agy entry timeout out of range',
  )
  assert.throws(() => normalizeEasyDevConfig({ models: { inherit: ROUTED_MODELS()['deepseek-v4.1-flash'] } }), /models key must not be "inherit"/u)
  assert.throws(() => normalizeEasyDevConfig({ models: { 'bad name': ROUTED_MODELS()['deepseek-v4.1-flash'] } }), /models key must not contain whitespace/u)
  assert.throws(() => normalizeEasyDevConfig({ models: 'none' }), /models must be an object/u)
  assert.throws(() => normalizeEasyDevConfig({ models: { m: {} } }), /models\.m\.entries must be a non-empty array/u)
})

test('provider "auto" roles validate syntax in validateRoleConfig and the model reference in normalizeEasyDevConfig', () => {
  // Syntax-level: provider:auto only checks model shape (the loader schema
  // transform calls validateRoleConfig without `models`).
  assert.deepEqual({ ...validateRoleConfig('dev', { provider: 'auto', model: 'deepseek-v4.1-flash' }) }, {
    provider: 'auto',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: DEFAULT_ROLE_EFFORT,
  })
  assert.equal(validateRoleConfig('dev', { provider: 'auto', model: 'not-defined-yet' }).model, 'not-defined-yet')
  assert.throws(() => validateRoleConfig('dev', { provider: 'auto', model: '' }), /model must be a non-empty string/u)
  assert.throws(() => validateRoleConfig('dev', { provider: 'auto', model: 'inherit' }), /must not be "inherit" when provider is "auto"/u)
  assert.throws(() => validateRoleConfig('dev', { provider: 'auto', model: 'bad model' }), /must not contain whitespace/u)
  assert.throws(() => validateRoleConfig('dev', { provider: 'auto', model: 'm', totalTimeoutSec: 600 }), /must not specify totalTimeoutSec/u)
  assert.throws(() => validateRoleConfig('dev', { provider: 'auto', model: 'm', reasoningEffort: 'turbo' }), /reasoningEffort must be one of/u)

  // Cross-field: normalizeEasyDevConfig parses models first, then rejects an unknown logical model.
  const ok = normalizeEasyDevConfig({
    models: ROUTED_MODELS(),
    roles: { dev: { provider: 'auto', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } },
  })
  assert.equal(ok.roles.dev.provider, 'auto')
  assert.equal(ok.roles.dev.model, 'deepseek-v4.1-flash')
  assert.equal(ok.roles.dev.reasoningEffort, 'high')
  assert.throws(
    () => normalizeEasyDevConfig({ models: ROUTED_MODELS(), roles: { research: { provider: 'auto', model: 'missing' } } }),
    /roles\.research\.model "missing" must reference a logical model defined in models/u,
  )
  assert.throws(
    () => normalizeEasyDevConfig({ roles: { dev: { provider: 'auto', model: 'deepseek-v4.1-flash' } } }),
    /must reference a logical model defined in models/u,
    'a routed role without any models block is rejected',
  )
})

test('config without a models block keeps the pre-routing behavior 1:1', () => {
  const defaults = normalizeEasyDevConfig({})
  assert.deepEqual(defaults.models, {})
  assert.deepEqual({ ...defaults.roles.standaloneReview }, { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' })
  assert.deepEqual({ ...defaults.roles.dev }, { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' })
  assert.deepEqual({ ...defaults.workflow }, { defaultReviewRounds: 2, defaultDesignRounds: 2, maxActiveShards: DEFAULT_MAX_ACTIVE_SHARDS })
  assert.deepEqual(DEFAULT_CONFIG.models, {})
  // Direct roles ignore `models` entirely: a model table alone changes nothing.
  const withModels = normalizeEasyDevConfig({ models: ROUTED_MODELS() })
  assert.deepEqual({ ...withModels.roles }, { ...defaults.roles })
  assert.deepEqual({ ...withModels.workflow }, { ...defaults.workflow })
})

test('config.compaction accepts only exact provider+model thresholdRatio policies in 0.15..0.90 with two decimals', () => {
  const defaults = normalizeEasyDevConfig({})
  assert.deepEqual({ ...defaults.compaction }, { modelPolicies: [] })
  assert.equal(Object.isFrozen(defaults.compaction), true)
  assert.equal(Object.isFrozen(defaults.compaction.modelPolicies), true)
  assert.deepEqual({ ...DEFAULT_CONFIG.compaction }, { modelPolicies: [] })
  assert.equal(Object.hasOwn(DEFAULT_CONFIG, 'budgets'), false)

  const one = normalizeEasyDevConfig({
    compaction: {
      modelPolicies: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 }],
    },
  })
  assert.deepEqual(one.compaction.modelPolicies.map(policy => ({ ...policy })), [
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 },
  ])
  assert.deepEqual(Object.keys(one.compaction.modelPolicies[0]), ['provider', 'model', 'thresholdRatio'])
  assert.equal(Object.isFrozen(one.compaction.modelPolicies[0]), true)
  assert.equal(Object.isFrozen(one.compaction.modelPolicies), true)

  // Boundaries and at most two decimals; 0.4 stays 0.4 (no float drift).
  const bounds = normalizeEasyDevConfig({
    compaction: {
      modelPolicies: [
        { provider: 'a', model: 'min', thresholdRatio: 0.15 },
        { provider: 'a', model: 'max', thresholdRatio: 0.9 },
        { provider: 'a', model: 'short', thresholdRatio: 0.4 },
        { provider: 'a', model: 'trimmed', thresholdRatio: 0.38 },
      ],
    },
  })
  assert.deepEqual(bounds.compaction.modelPolicies.map(policy => policy.thresholdRatio), [0.15, 0.9, 0.4, 0.38])
  // Same model under two providers is two distinct policies; trimming applies.
  assert.equal(
    normalizeEasyDevConfig({
      compaction: {
        modelPolicies: [
          { provider: ' magpie ', model: ' m ', thresholdRatio: 0.5 },
          { provider: 'deepseek', model: 'm', thresholdRatio: 0.5 },
        ],
      },
    }).compaction.modelPolicies.length,
    2,
  )
  // Legacy payloads without `compaction` keep the default block.
  assert.deepEqual({ ...normalizeEasyDevConfig({ roles: {}, workflow: {}, models: {} }).compaction }, { modelPolicies: [] })
  assert.deepEqual({ ...normalizeCompaction(undefined) }, { modelPolicies: [] })
  assert.deepEqual({ ...normalizeCompaction({}) }, { modelPolicies: [] })

  const reject = (compaction, pattern) => assert.throws(
    () => normalizeEasyDevConfig({ compaction }),
    pattern,
    JSON.stringify(compaction)?.slice(0, 80),
  )
  reject('nope', /compaction must be an object/u)
  reject({ defaultRatio: 0.5 }, /compaction has unknown field "defaultRatio"/u)
  reject({ modelPolicies: {} }, /compaction\.modelPolicies must be an array/u)
  reject(
    { modelPolicies: Array.from({ length: 65 }, (_unused, index) => ({ provider: 'magpie', model: `m-${index}`, thresholdRatio: 0.5 })) },
    /at most 64 entries/u,
  )
  reject({ modelPolicies: ['nope'] }, /compaction\.modelPolicies\[0\] must be an object/u)
  reject(
    { modelPolicies: [{ provider: 'magpie', model: 'm', thresholdRatio: 0.5, extra: 1 }] },
    /compaction\.modelPolicies\[0\] has unknown field "extra"/u,
  )
  for (const provider of ['agy', 'inherit', 'auto']) {
    reject({ modelPolicies: [{ provider, model: 'm', thresholdRatio: 0.5 }] }, /provider must be a real DSH provider, not/u)
  }
  // `PROVIDER_ID_RE` is case-insensitive: mixed-case reserved providers are rejected too.
  for (const provider of ['AGY', 'Inherit', 'Auto', 'aGy']) {
    reject({ modelPolicies: [{ provider, model: 'm', thresholdRatio: 0.5 }] }, /provider must be a real DSH provider, not/u)
  }
  reject({ modelPolicies: [{ provider: 'Bad Provider', model: 'm', thresholdRatio: 0.5 }] }, /is not a valid provider id/u)
  reject({ modelPolicies: [{ provider: 'magpie', model: 'inherit', thresholdRatio: 0.5 }] }, /model must not be "inherit"/u)
  reject(
    { modelPolicies: [{ provider: 'magpie', model: 'bad model', thresholdRatio: 0.5 }] },
    /model must not contain whitespace or control characters/u,
  )
  reject({ modelPolicies: [{ provider: 'magpie', model: '', thresholdRatio: 0.5 }] }, /model must be a non-empty string/u)
  reject({ modelPolicies: [{ provider: 'magpie', model: 'm', thresholdRatio: 0.14 }] }, /thresholdRatio/u)
  reject({ modelPolicies: [{ provider: 'magpie', model: 'm', thresholdRatio: 0.91 }] }, /thresholdRatio/u)
  reject({ modelPolicies: [{ provider: 'magpie', model: 'm', thresholdRatio: 0.405 }] }, /thresholdRatio/u)
  reject({ modelPolicies: [{ provider: 'magpie', model: 'm', thresholdRatio: '0.4' }] }, /thresholdRatio/u)
  reject({ modelPolicies: [{ provider: 'magpie', model: 'm', thresholdRatio: Number.NaN }] }, /thresholdRatio/u)
  reject({ modelPolicies: [{ provider: 'magpie', model: 'm' }] }, /thresholdRatio/u)
  reject(
    {
      modelPolicies: [
        { provider: 'magpie', model: 'm', thresholdRatio: 0.5 },
        { provider: 'magpie', model: 'm', thresholdRatio: 0.6 },
      ],
    },
    /duplicate policy for "magpie\/m"/u,
  )
  // Errors never echo raw provider strings.
  const secret = `1bad-provider-${'x'.repeat(200)}`
  assert.throws(
    () => normalizeEasyDevConfig({ compaction: { modelPolicies: [{ provider: secret, model: 'm', thresholdRatio: 0.5 }] } }),
    error => error.message.includes(`length=${secret.length}`) && !error.message.includes('bad-provider'),
  )
})

test('compaction policy math: recommendations, trigger tokens, formatting and effective policies', () => {
  assert.equal(HEADROOM_TOKENS, 32768)
  assert.equal(DEFAULT_THRESHOLD_RATIO, 0.68)
  // W → recommended ratio (null when the window has no compactable room).
  const recommendations = [
    [undefined, null],
    [null, null],
    [Number.NaN, null],
    ['1000000', null],
    [32768, null],
    [65536, null],
    [65537, 0.68],
    [200000, 0.68],
    [272000, 0.68],
    [1000000, 0.4],
    [1048576, 0.38],
    [1050000, 0.38],
    [2000000, 0.2],
    [4000000, 0.15],
  ]
  for (const [window, expected] of recommendations) {
    assert.equal(recommendThresholdRatio(window), expected, `recommendThresholdRatio(${String(window)})`)
  }
  // Trigger point mirrors the host formula min(W * r, W - 32768), floored.
  assert.equal(thresholdTokensFor(1_000_000, 0.4), 400_000)
  assert.equal(thresholdTokensFor(1_048_576, 0.38), 398_458)
  assert.equal(thresholdTokensFor(1_050_000, 0.38), 399_000)
  assert.equal(thresholdTokensFor(200_000, 0.68), 136_000)
  assert.equal(thresholdTokensFor(300_000, 0.9), 267_232)
  assert.equal(thresholdTokensFor(32_769, 1), 1)
  assert.equal(thresholdTokensFor(32_768, 0.5), null)
  assert.equal(thresholdTokensFor(1_000_000, 0), null)
  assert.equal(thresholdTokensFor(1_000_000, 1.1), null)
  assert.equal(thresholdTokensFor(1_000_000, Number.NaN), null)
  assert.equal(thresholdTokensFor(undefined, 0.5), null)
  // Percent helpers are exact inverses for whole percentages.
  assert.equal(ratioToPercent(0.4), 40)
  assert.equal(ratioToPercent(0.38), 38)
  assert.equal(percentToRatio(55), 0.55)
  assert.equal(percentToRatio(68), 0.68)
  // Compact token labels.
  assert.equal(formatTokenCount(400_000), '400K')
  assert.equal(formatTokenCount(398_458), '398K')
  assert.equal(formatTokenCount(136_000), '136K')
  assert.equal(formatTokenCount(1_000_000), '1M')
  assert.equal(formatTokenCount(1_048_576), '1.05M')
  assert.equal(formatTokenCount(1_500_000), '1.5M')
  assert.equal(formatTokenCount(2_000_000), '2M')
  assert.equal(formatTokenCount(Number.NaN), '')
  assert.equal(formatTokenCount(undefined), '')
  assert.equal(formatTokenCount(-1), '')
  // Map key is NUL-joined so provider/model pairs cannot collide.
  assert.equal(compactionModelKey('a', 'b/c'), 'a\0b/c')

  const catalog = [
    { provider: 'deepseek-account', model: 'deepseek-flash', contextWindow: 200_000 },
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', contextWindow: 1_000_000 },
    { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', contextWindow: 1_050_000 },
    { provider: 'magpie', model: 'tiny', contextWindow: 32_000 },
    { provider: 'magpie', model: 'no-window' },
    { provider: 'agy', model: 'gemini-2.5-pro-high' },
    // Reserved providers are matched case-insensitively (`PROVIDER_ID_RE` is /i).
    { provider: 'AGY', model: 'gemini-2.5-pro-high', contextWindow: 1_000_000 },
    { provider: 'Inherit', model: 'whatever', contextWindow: 1_000_000 },
  ]
  // 200K → 0.68 equals the fallback and is not materialized; missing/32K
  // windows never materialize; output sorts by provider then model.
  assert.deepEqual(
    resolveEffectiveModelPolicies({ dshCatalog: catalog }).map(policy => ({ ...policy })),
    [
      { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
      { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
    ],
  )
  // A 0.68 override on a 1M model is still the inherited fallback → omitted
  // (the 1.05M model's own recommendation stays).
  assert.deepEqual(
    resolveEffectiveModelPolicies({
      dshCatalog: catalog,
      overrides: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.68 }],
    }).map(policy => ({ ...policy })),
    [{ provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 }],
  )
  // Explicit override wins over the recommendation.
  assert.deepEqual(
    resolveEffectiveModelPolicies({
      dshCatalog: catalog,
      overrides: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 }],
    }).map(policy => ({ ...policy })),
    [
      { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 },
      { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
    ],
  )
  // Out-of-catalog overrides stay (offline provider recovery) unless equal to
  // the fallback; 32K/no-window catalog models drop their override.
  assert.deepEqual(
    resolveEffectiveModelPolicies({
      dshCatalog: catalog,
      overrides: [
        { provider: 'offline', model: 'ghost', thresholdRatio: 0.5 },
        { provider: 'other', model: 'fallback-equal', thresholdRatio: 0.68 },
        { provider: 'magpie', model: 'tiny', thresholdRatio: 0.5 },
        { provider: 'magpie', model: 'no-window', thresholdRatio: 0.5 },
      ],
    }).map(policy => ({ ...policy })),
    [
      { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
      { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
      { provider: 'offline', model: 'ghost', thresholdRatio: 0.5 },
    ],
  )
  // A non-default base ratio re-materializes the 200K recommendation (0.68).
  assert.deepEqual(
    resolveEffectiveModelPolicies({ dshCatalog: catalog, baseThresholdRatio: 0.5 })
      .map(policy => `${policy.provider}/${policy.model}=${policy.thresholdRatio}`),
    [
      'deepseek-account/deepseek-flash=0.68',
      'magpie/opendesign/deepseek-v4.1-flash-1214=0.4',
      'magpie/opendesign/kimi-k3.2-flash=0.38',
    ],
  )

  // Reserved providers (`agy`/`inherit`/`auto`, any casing) never join the policy set.
  assert.deepEqual(
    resolveEffectiveModelPolicies({ dshCatalog: catalog }).map(policy => `${policy.provider}/${policy.model}`),
    [
      'magpie/opendesign/deepseek-v4.1-flash-1214',
      'magpie/opendesign/kimi-k3.2-flash',
    ],
  )
})

// Preset fixture mirroring the real `cordis.patch.yml` preset-easydev shape:
// the compaction-basic plugin sits inside a `cordis:group` alongside siblings.
function presetInherited() {
  return {
    id: 'easydev',
    name: 'EasyDev',
    description: '全栈工程模式',
    order: 4.5,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are...', complete: true } },
      {
        id: 'bash-runtime',
        name: 'cordis:group',
        group: true,
        isolate: { shell: true },
        config: [{ id: 'bash-sandbox', name: '@deepseek-ai/dsh-bash-sandbox', config: { timeoutMs: 60000 } }],
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.68 } },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192 } },
        ],
      },
      { id: 'easydev-runtime', name: 'cordis:group', group: true, config: [{ id: 'easydev-service', name: '@local/easydev/easydev-service' }] },
    ],
  }
}

const COMPACTION_SYNC_CATALOG = [
  { provider: 'deepseek-account', model: 'deepseek-flash', contextWindow: 200_000 },
  { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', contextWindow: 1_000_000 },
  { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', contextWindow: 1_050_000 },
]

function ctxWithConfigEditor(editor, warnings = []) {
  return {
    get: key => (key === 'configEditor' ? editor : undefined),
    logger: { warn: message => warnings.push(message) },
  }
}

test('syncPresetCompactionPolicies materializes modelPolicies into preset-easydev via configEditor', async () => {
  const inherited = presetInherited()
  // A non-plain expression-ish object: must survive untouched (same reference).
  const expression = Object.freeze(new (class Expression { constructor() { this.expr = 'ctx.sessionId' } })())
  inherited.plugins[0].config.render = expression
  const edits = []
  const editor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: inherited } }, inherited }],
    edit: async (entry, change) => {
      const next = change(inherited, inherited)
      edits.push({ entry, next })
      return next
    },
  }
  const result = await syncPresetCompactionPolicies(ctxWithConfigEditor(editor), {
    dshCatalog: COMPACTION_SYNC_CATALOG,
    overrides: [],
  })
  assert.deepEqual(result, { status: 'synced', policyCount: 2 })
  assert.equal(edits.length, 1)
  assert.equal(edits[0].entry.options.id, 'preset-easydev')
  const declaration = edits[0].next
  assert.equal(declaration.id, 'easydev')
  assert.equal(declaration.order, 4.5)
  // Untouched plugins keep their identity; only the compaction-basic spine is cloned.
  assert.equal(declaration.plugins[0], inherited.plugins[0])
  assert.equal(declaration.plugins[0].config.render, expression)
  assert.equal(declaration.plugins[1], inherited.plugins[1])
  assert.equal(declaration.plugins[3], inherited.plugins[3])
  const group = declaration.plugins[2]
  assert.notEqual(group, inherited.plugins[2])
  assert.equal(group.name, 'cordis:group')
  assert.deepEqual(group.isolate, { compaction: true })
  assert.equal(group.config[1], inherited.plugins[2].config[1], 'sibling compaction plugins stay untouched')
  assert.equal(group.config[2], inherited.plugins[2].config[2])
  assert.deepEqual(group.config[0].config, {
    thresholdRatio: 0.68,
    modelPolicies: [
      { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
      { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
    ],
  })
  // The inherited baseline passed in is never mutated.
  assert.equal(Object.hasOwn(inherited.plugins[2].config[0].config, 'modelPolicies'), false)

  // Re-running against the already materialized declaration is `unchanged` and
  // performs zero `editor.edit()` calls.
  const stableEdits = []
  const stableEditor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: declaration } }, inherited }],
    edit: async () => { stableEdits.push('edit'); throw new Error('must not edit') },
  }
  assert.deepEqual(
    await syncPresetCompactionPolicies(ctxWithConfigEditor(stableEditor), {
      dshCatalog: COMPACTION_SYNC_CATALOG,
      overrides: [],
    }),
    { status: 'unchanged', policyCount: 2 },
  )
  assert.deepEqual(stableEdits, [])

  // Explicit override reaches the declaration.
  const overrideEdits = []
  const overrideEditor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: presetInherited() } }, inherited: presetInherited() }],
    edit: async (entry, change) => {
      const next = change(presetInherited(), presetInherited())
      overrideEdits.push(next)
      return next
    },
  }
  assert.deepEqual(
    await syncPresetCompactionPolicies(ctxWithConfigEditor(overrideEditor), {
      dshCatalog: COMPACTION_SYNC_CATALOG,
      overrides: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 }],
    }),
    { status: 'synced', policyCount: 2 },
  )
  assert.deepEqual(overrideEdits[0].plugins[2].config[0].config.modelPolicies, [
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 },
    { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
  ])

  // A model that already carries modelPolicies is rewritten cleanly: an
  // all-fallback catalog deletes the key so the declaration matches inherited.
  const withPolicies = presetInherited()
  withPolicies.plugins[2].config[0].config.modelPolicies = [
    { provider: 'deepseek-account', model: 'deepseek-flash', thresholdRatio: 0.5 },
  ]
  const cleanupEdits = []
  const cleanupEditor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: withPolicies } }, inherited: presetInherited() }],
    edit: async (entry, change) => {
      const next = change(withPolicies, presetInherited())
      cleanupEdits.push(next)
      return next
    },
  }
  assert.deepEqual(
    await syncPresetCompactionPolicies(ctxWithConfigEditor(cleanupEditor), {
      dshCatalog: [{ provider: 'deepseek-account', model: 'deepseek-flash', contextWindow: 200_000 }],
      overrides: [],
    }),
    { status: 'synced', policyCount: 0 },
  )
  assert.equal(Object.hasOwn(cleanupEdits[0].plugins[2].config[0].config, 'modelPolicies'), false)
  assert.deepEqual(cleanupEdits[0].plugins[2].config[0].config, { thresholdRatio: 0.68 })

  // The fallback ratio is read from the inherited compaction-basic config.
  const customBase = presetInherited()
  customBase.plugins[2].config[0].config = { thresholdRatio: 0.5 }
  const baseEdits = []
  const baseEditor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: customBase } }, inherited: customBase }],
    edit: async (entry, change) => {
      const next = change(customBase, customBase)
      baseEdits.push(next)
      return next
    },
  }
  assert.deepEqual(
    await syncPresetCompactionPolicies(ctxWithConfigEditor(baseEditor), {
      dshCatalog: [{ provider: 'deepseek-account', model: 'deepseek-flash', contextWindow: 200_000 }],
      overrides: [],
    }),
    { status: 'synced', policyCount: 1 },
  )
  assert.deepEqual(baseEdits[0].plugins[2].config[0].config, {
    thresholdRatio: 0.5,
    modelPolicies: [{ provider: 'deepseek-account', model: 'deepseek-flash', thresholdRatio: 0.68 }],
  })

  // Matching by plugin `name` works when the entry id differs.
  const byName = presetInherited()
  byName.plugins[2].config[0] = {
    id: 'custom-compaction',
    name: '@deepseek-ai/dsh-compaction-basic',
    config: { thresholdRatio: 0.68, modelPolicies: [{ provider: 'stale', model: 'policy', thresholdRatio: 0.5 }] },
  }
  const nameEdits = []
  const nameEditor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: byName } }, inherited: byName }],
    edit: async (entry, change) => {
      const next = change(byName, byName)
      nameEdits.push(next)
      return next
    },
  }
  assert.deepEqual(
    await syncPresetCompactionPolicies(ctxWithConfigEditor(nameEditor), {
      dshCatalog: [{ provider: 'deepseek-account', model: 'deepseek-flash', contextWindow: 200_000 }],
      overrides: [],
    }),
    { status: 'synced', policyCount: 0 },
  )
  assert.deepEqual(nameEdits[0].plugins[2].config[0].config, { thresholdRatio: 0.68 })
})

test('syncPresetCompactionPolicies reports the recomputed policyCount when latestInherited drifts before edit', async () => {
  const catalog = [
    { provider: 'deepseek-account', model: 'deepseek-flash', contextWindow: 200_000 },
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', contextWindow: 1_000_000 },
  ]
  // The read sees the declared fallback 0.68 (200K → 0.68 omitted, 1M → 0.4 = 1
  // policy); the inherited baseline handed to the edit callback meanwhile moved
  // to 0.5, where both models materialize (2 policies).
  const initialInherited = presetInherited()
  const latestInherited = presetInherited()
  latestInherited.plugins[2].config[0].config = { thresholdRatio: 0.5 }
  const edits = []
  const editor = {
    configuration: () => [{ entry: { options: { id: 'preset-easydev', config: initialInherited } }, inherited: initialInherited }],
    edit: async (_entry, change) => {
      const next = change(initialInherited, latestInherited)
      edits.push(next)
      return next
    },
  }
  const result = await syncPresetCompactionPolicies(ctxWithConfigEditor(editor), { dshCatalog: catalog, overrides: [] })
  assert.deepEqual(result, { status: 'synced', policyCount: 2 }, 'policyCount must match the declaration actually written')
  assert.equal(edits.length, 1)
  const compactionBasic = edits[0].plugins[2].config[0].config
  assert.equal(compactionBasic.thresholdRatio, 0.5, 'the recomputed declaration keeps the latest inherited ratio')
  assert.deepEqual(compactionBasic.modelPolicies, [
    { provider: 'deepseek-account', model: 'deepseek-flash', thresholdRatio: 0.68 },
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
  ])
  assert.equal(compactionBasic.modelPolicies.length, result.policyCount)
})

test('syncPresetCompactionPolicies reports every skip/failure as a structured result and never rethrows', async () => {
  const catalog = COMPACTION_SYNC_CATALOG

  // No configEditor service at all.
  const noEditor = await syncPresetCompactionPolicies({ get: () => undefined }, { dshCatalog: catalog, overrides: [] })
  assert.equal(noEditor.status, 'skipped')
  assert.equal(noEditor.reason, 'no_config_editor')
  assert.equal(noEditor.policyCount, 2)
  assert.match(noEditor.message, /configEditor/u)

  // configEditor without `edit` behaves like no editor.
  const noEdit = await syncPresetCompactionPolicies({ get: () => ({ configuration: () => [] }) }, { dshCatalog: catalog })
  assert.equal(noEdit.reason, 'no_config_editor')

  // DSH version without `configuration()`.
  const noConfigApi = await syncPresetCompactionPolicies(
    { get: () => ({ edit: async () => {} }) },
    { dshCatalog: catalog, overrides: [] },
  )
  assert.equal(noConfigApi.status, 'skipped')
  assert.equal(noConfigApi.reason, 'no_configuration_api')
  assert.match(noConfigApi.message, /configuration/u)

  // No preset-easydev row.
  let edited = false
  const noPreset = await syncPresetCompactionPolicies(
    {
      get: () => ({
        configuration: () => [{ entry: { options: { id: 'other-preset' } }, inherited: presetInherited() }],
        edit: async () => { edited = true },
      }),
    },
    { dshCatalog: catalog, overrides: [] },
  )
  assert.equal(noPreset.status, 'skipped')
  assert.equal(noPreset.reason, 'preset_entry_not_found')
  assert.equal(edited, false)

  // inherited without a plugins array.
  const noPlugins = await syncPresetCompactionPolicies(
    {
      get: () => ({
        configuration: () => [{ entry: { options: { id: 'preset-easydev' } }, inherited: { id: 'easydev' } }],
        edit: async () => { edited = true },
      }),
    },
    { dshCatalog: catalog, overrides: [] },
  )
  assert.equal(noPlugins.status, 'skipped')
  assert.equal(noPlugins.reason, 'compaction_plugin_not_found')
  assert.equal(edited, false)

  // No compaction-basic plugin inside the preset.
  const noCompaction = await syncPresetCompactionPolicies(
    {
      get: () => ({
        configuration: () => [{
          entry: { options: { id: 'preset-easydev', config: { plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] } } },
          inherited: { plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] },
        }],
        edit: async () => { edited = true },
      }),
    },
    { dshCatalog: catalog, overrides: [] },
  )
  assert.equal(noCompaction.status, 'skipped')
  assert.equal(noCompaction.reason, 'compaction_plugin_not_found')
  assert.equal(edited, false)

  // `entry.options.config` absent + non-empty `override`: the current
  // declaration falls back to `{ ...inherited, ...override }`.
  const overridePatch = presetInherited()
  overridePatch.plugins[2].config[0].config.modelPolicies = [
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
    { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
  ]
  let overrideEditCount = 0
  const overrideRow = await syncPresetCompactionPolicies(
    {
      get: () => ({
        configuration: () => [{ entry: { options: { id: 'preset-easydev' } }, inherited: presetInherited(), override: overridePatch }],
        edit: async () => { overrideEditCount += 1 },
      }),
    },
    { dshCatalog: catalog, overrides: [] },
  )
  assert.deepEqual(overrideRow, { status: 'unchanged', policyCount: 2 })
  assert.equal(overrideEditCount, 0, 'the override declaration already matches the effective policies')

  // editor.edit() rejects: structured `failed`, never rethrown, logged once.
  const warnings = []
  const rejecting = await syncPresetCompactionPolicies(
    ctxWithConfigEditor({
      configuration: () => [{ entry: { options: { id: 'preset-easydev', config: presetInherited() } }, inherited: presetInherited() }],
      edit: async () => { throw new Error('preset-easydev is locked') },
    }, warnings),
    { dshCatalog: catalog, overrides: [] },
  )
  assert.equal(rejecting.status, 'failed')
  assert.equal(rejecting.reason, 'edit_failed')
  assert.equal(rejecting.policyCount, 2)
  assert.match(rejecting.message, /preset-easydev is locked/u)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /preset-easydev is locked/u)

  // A throwing `configuration()` is reported as a failure too, not a crash.
  const throwingConfig = await syncPresetCompactionPolicies(
    { get: () => ({ configuration: () => { throw new Error('loader unavailable') }, edit: async () => {} }) },
    { dshCatalog: catalog },
  )
  assert.equal(throwingConfig.status, 'failed')
  assert.match(throwingConfig.message, /loader unavailable/u)
})

// --- Load-time compaction bootstrap -----------------------------------------
// The bootstrap reads the catalog face `createModelCatalog` exposes
// (`readDshModelCatalog`, the same 30s-TTL cached read as `models/list`) and
// drives the same `preset-easydev` editor fixture the sync tests above use.

function bootstrapRow(declaration, inherited) {
  return [{ entry: { options: { id: 'preset-easydev', config: declaration } }, inherited }]
}

function materializingEditor(inherited) {
  const state = { declaration: inherited, edits: [] }
  const editor = {
    configuration: () => bootstrapRow(state.declaration, inherited),
    edit: async (_entry, change) => {
      const next = change(state.declaration, inherited)
      state.edits.push(next)
      state.declaration = next
      return next
    },
  }
  return { state, editor }
}

function bootstrapCatalog(read) {
  const reads = []
  return {
    reads,
    readDshModelCatalog: async () => {
      reads.push(reads.length + 1)
      return typeof read === 'function' ? read(reads.length) : read
    },
  }
}

function bootstrapCtx(services = {}, warnings = []) {
  return { get: key => services[key], logger: { warn: message => warnings.push(message) } }
}

test('compaction bootstrap materializes catalog recommendations on load and is idempotent', async () => {
  assert.deepEqual([...COMPACTION_BOOTSTRAP_RETRY_DELAYS_MS], [300, 1200, 3000])
  assert.equal(Object.isFrozen(COMPACTION_BOOTSTRAP_RETRY_DELAYS_MS), true)

  // Fresh install: no saved config and no materialized policies yet. The 1M and
  // 1.05M models get their recommended ratio on load; the 200K model resolves to
  // the 0.68 fallback and is therefore not materialized.
  const inherited = presetInherited()
  const { state, editor } = materializingEditor(inherited)
  const infos = []
  const warnings = []
  const sleeps = []
  const catalog = bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' })
  const first = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: editor }, warnings),
    catalog,
    getConfig: () => normalizeEasyDevConfig({}),
    logger: { info: message => infos.push(message), warn: message => warnings.push(message) },
    sleep: async ms => { sleeps.push(ms) },
  }).run()
  assert.deepEqual(first, { status: 'synced', policyCount: 2, attempts: 1 })
  assert.equal(state.edits.length, 1)
  const compactionBasic = state.edits[0].plugins[2].config[0].config
  assert.deepEqual(compactionBasic, {
    thresholdRatio: 0.68,
    modelPolicies: [
      { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
      { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
    ],
  })
  assert.equal(
    compactionBasic.modelPolicies.some(policy => policy.provider === 'deepseek-account'),
    false,
    'the 200K model resolves to the 0.68 fallback and is not materialized',
  )
  assert.deepEqual(sleeps, [], 'a successful load never schedules a retry timer')
  assert.equal(warnings.length, 0)
  assert.equal(infos.length, 1)
  assert.match(infos[0], /materialized 2 compaction model policies/u)

  // The next load finds the declaration already materialized: `unchanged`,
  // zero edits and zero retry timers (the steady state of every later load).
  const idleSleeps = []
  const second = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: editor }),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    logger: { info: message => infos.push(message), warn: message => warnings.push(message) },
    sleep: async ms => { idleSleeps.push(ms) },
  }).run()
  assert.deepEqual(second, { status: 'unchanged', policyCount: 2, attempts: 1 })
  assert.equal(state.edits.length, 1, 'an already materialized preset is never rewritten')
  assert.deepEqual(idleSleeps, [])
  assert.equal(infos.length, 1, '`unchanged` stays silent')
  assert.equal(warnings.length, 0)

  // An explicit user override wins over the catalog recommendation.
  const override = materializingEditor(presetInherited())
  const overridden = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: override.editor }),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({
      compaction: { modelPolicies: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 }] },
    }),
  }).run()
  assert.deepEqual(overridden, { status: 'synced', policyCount: 2, attempts: 1 })
  assert.deepEqual(override.state.edits[0].plugins[2].config[0].config.modelPolicies, [
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 },
    { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
  ])
})

test('compaction bootstrap retries a transient catalog or edit failure with bounded delays and never throws', async () => {
  // Catalog unavailable on the first read, recovered by the second.
  const inherited = presetInherited()
  const { state, editor } = materializingEditor(inherited)
  const sleeps = []
  const warnings = []
  const catalog = bootstrapCatalog(count => (
    count === 1
      ? { models: [], source: 'unavailable' }
      : { models: COMPACTION_SYNC_CATALOG, source: 'modelController' }
  ))
  const recovered = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: editor }, warnings),
    catalog,
    getConfig: () => normalizeEasyDevConfig({}),
    logger: { warn: message => warnings.push(message) },
    delaysMs: [0, 0],
    sleep: async ms => { sleeps.push(ms) },
  }).run()
  assert.deepEqual(recovered, { status: 'synced', policyCount: 2, attempts: 2 })
  assert.equal(catalog.reads.length, 2)
  assert.deepEqual(sleeps, [0], 'one retry backoff between the two attempts')
  assert.equal(state.edits.length, 1)
  assert.equal(warnings.length, 0)

  // A catalog that never recovers degrades to a warning after the bounded retries.
  const deadSleeps = []
  const deadWarnings = []
  const dead = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: materializingEditor(presetInherited()).editor }, deadWarnings),
    catalog: bootstrapCatalog({ models: [], source: 'unavailable' }),
    getConfig: () => normalizeEasyDevConfig({}),
    logger: { warn: message => deadWarnings.push(message) },
    delaysMs: [0, 0],
    sleep: async ms => { deadSleeps.push(ms) },
  }).run()
  assert.deepEqual(dead, { status: 'skipped', reason: 'catalog_unavailable', attempts: 3 })
  assert.deepEqual(deadSleeps, [0, 0])
  assert.equal(deadWarnings.length, 1)
  assert.match(deadWarnings[0], /catalog unavailable after 3 attempt\(s\)/u)

  // `editor.edit()` rejects once, then succeeds on the retry.
  const flakyInherited = presetInherited()
  const flakyState = { declaration: flakyInherited, edits: [] }
  let editCalls = 0
  const flakyEditor = {
    configuration: () => bootstrapRow(flakyState.declaration, flakyInherited),
    edit: async (_entry, change) => {
      editCalls += 1
      if (editCalls === 1) throw new Error('preset-easydev is locked')
      const next = change(flakyState.declaration, flakyInherited)
      flakyState.edits.push(next)
      flakyState.declaration = next
      return next
    },
  }
  const flakySleeps = []
  const flakyCtxWarnings = []
  const flaky = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: flakyEditor }, flakyCtxWarnings),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    delaysMs: [0],
    sleep: async ms => { flakySleeps.push(ms) },
  }).run()
  assert.deepEqual(flaky, { status: 'synced', policyCount: 2, attempts: 2 })
  assert.equal(editCalls, 2)
  assert.equal(flakyState.edits.length, 1)
  assert.deepEqual(flakySleeps, [0])
  // Only the sync's own attempt warning lands on ctx.logger; the retry succeeded.
  assert.equal(flakyCtxWarnings.length, 1)
  assert.match(flakyCtxWarnings[0], /preset-easydev is locked/u)

  // Always failing edit: retries exhausted, a structured `failed` is returned.
  const lockInherited = presetInherited()
  const lockWarnings = []
  const lockSleeps = []
  const locked = await createCompactionBootstrap({
    ctx: bootstrapCtx({
      configEditor: {
        configuration: () => bootstrapRow(lockInherited, lockInherited),
        edit: async () => { throw new Error('preset-easydev is locked') },
      },
    }, lockWarnings),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    logger: { warn: message => lockWarnings.push(message) },
    delaysMs: [0],
    sleep: async ms => { lockSleeps.push(ms) },
  }).run()
  assert.equal(locked.status, 'failed')
  assert.equal(locked.reason, 'edit_failed')
  assert.equal(locked.attempts, 2)
  assert.match(locked.message, /preset-easydev is locked/u)
  assert.deepEqual(lockSleeps, [0])
  // Two sync-level attempt warnings plus one bootstrap-level degradation warning.
  assert.equal(lockWarnings.length, 3)
  assert.match(lockWarnings[2], /compaction threshold sync failed \(edit_failed\): preset-easydev is locked after 2 attempt\(s\)/u)

  // The default backoff sleep resolves on a real (unref'd) timer.
  const defaultSleepResult = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: materializingEditor(presetInherited()).editor }),
    catalog: bootstrapCatalog({ models: [], source: 'unavailable' }),
    getConfig: () => normalizeEasyDevConfig({}),
    logger: { warn: () => {} },
    delaysMs: [0],
  }).run()
  assert.deepEqual(defaultSleepResult, { status: 'skipped', reason: 'catalog_unavailable', attempts: 2 })
})

test('compaction bootstrap skips without timers or edits when the host has no editable preset surface', async () => {
  const sleeps = []
  const sleep = async ms => { sleeps.push(ms) }
  const noEditorWarnings = []
  const noEditor = await createCompactionBootstrap({
    ctx: bootstrapCtx({}, noEditorWarnings),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    logger: { warn: message => noEditorWarnings.push(message) },
    sleep,
  }).run()
  assert.deepEqual(noEditor, { status: 'skipped', reason: 'no_config_editor', attempts: 0 })
  assert.deepEqual(sleeps, [], 'no configEditor must not schedule any retry timer')
  assert.deepEqual(noEditorWarnings, [], 'a permanently unavailable preset surface stays quiet')

  let editCalls = 0
  const noConfigApi = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: { edit: async () => { editCalls += 1 } } }),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    sleep,
  }).run()
  assert.deepEqual(noConfigApi, { status: 'skipped', reason: 'no_configuration_api', attempts: 0 })
  assert.equal(editCalls, 0)
  assert.deepEqual(sleeps, [])
})

test('compaction bootstrap treats a mid-mount preset as retryable, awaits the loader, and shares one in-flight run', async () => {
  // `preset-easydev` row not visible on the first attempt (preset still mounting).
  const rowInherited = presetInherited()
  const rowState = { declaration: rowInherited, edits: [] }
  let rowConfigurationCalls = 0
  const lateRowEditor = {
    configuration: () => {
      rowConfigurationCalls += 1
      return rowConfigurationCalls === 1 ? [] : bootstrapRow(rowState.declaration, rowInherited)
    },
    edit: async (_entry, change) => {
      const next = change(rowState.declaration, rowInherited)
      rowState.edits.push(next)
      rowState.declaration = next
      return next
    },
  }
  let loaderCalls = 0
  const rowSleeps = []
  const rowResult = await createCompactionBootstrap({
    ctx: bootstrapCtx({
      configEditor: lateRowEditor,
      loader: { await: async () => { loaderCalls += 1 } },
    }),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    delaysMs: [0],
    sleep: async ms => { rowSleeps.push(ms) },
  }).run()
  assert.deepEqual(rowResult, { status: 'synced', policyCount: 2, attempts: 2 })
  assert.equal(rowConfigurationCalls, 2)
  assert.equal(loaderCalls, 1, 'the Host Loader is awaited once before the first attempt')
  assert.deepEqual(rowSleeps, [0])
  assert.equal(rowState.edits.length, 1)

  // The row exists but `compaction-basic` is not visible yet.
  const pluginInherited = presetInherited()
  const pluginState = { declaration: pluginInherited, edits: [] }
  let pluginConfigurationCalls = 0
  const latePluginEditor = {
    configuration: () => {
      pluginConfigurationCalls += 1
      if (pluginConfigurationCalls === 1) {
        return [{ entry: { options: { id: 'preset-easydev', config: { id: 'easydev' } } }, inherited: { id: 'easydev' } }]
      }
      return bootstrapRow(pluginState.declaration, pluginInherited)
    },
    edit: async (_entry, change) => {
      const next = change(pluginState.declaration, pluginInherited)
      pluginState.edits.push(next)
      pluginState.declaration = next
      return next
    },
  }
  const pluginSleeps = []
  const pluginResult = await createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: latePluginEditor }),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    delaysMs: [0],
    sleep: async ms => { pluginSleeps.push(ms) },
  }).run()
  assert.deepEqual(pluginResult, { status: 'synced', policyCount: 2, attempts: 2 })
  assert.equal(pluginConfigurationCalls, 2)
  assert.deepEqual(pluginSleeps, [0])
  assert.equal(pluginState.edits.length, 1)

  // A rejecting `loader.await()` is ignored and never changes the outcome.
  const angry = materializingEditor(presetInherited())
  let angryLoaderCalls = 0
  const angryResult = await createCompactionBootstrap({
    ctx: bootstrapCtx({
      configEditor: angry.editor,
      loader: { await: async () => { angryLoaderCalls += 1; throw new Error('loader fiber failed') } },
    }),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
    delaysMs: [0],
    sleep: async () => {},
  }).run()
  assert.deepEqual(angryResult, { status: 'synced', policyCount: 2, attempts: 1 })
  assert.equal(angryLoaderCalls, 1)
  assert.equal(angry.state.edits.length, 1)

  // Concurrent `run()` calls share one in-flight attempt chain: exactly one edit.
  const shared = materializingEditor(presetInherited())
  const concurrent = createCompactionBootstrap({
    ctx: bootstrapCtx({ configEditor: shared.editor }),
    catalog: bootstrapCatalog({ models: COMPACTION_SYNC_CATALOG, source: 'modelController' }),
    getConfig: () => normalizeEasyDevConfig({}),
  })
  const [runA, runB] = await Promise.all([concurrent.run(), concurrent.run()])
  assert.deepEqual(runA, { status: 'synced', policyCount: 2, attempts: 1 })
  assert.deepEqual(runB, runA)
  assert.equal(shared.state.edits.length, 1, 'two concurrent runs must not write the preset twice')
  // Once settled, a later call runs again (and is now `unchanged`).
  assert.deepEqual(await concurrent.run(), { status: 'unchanged', policyCount: 2, attempts: 1 })
  assert.equal(shared.state.edits.length, 1)
})

test('compaction bootstrap recovers when the first real catalog read is empty (an empty catalog is never TTL-cached)', async () => {
  const inherited = presetInherited()
  const { state, editor } = materializingEditor(inherited)
  let catalogCalls = 0
  const services = new Map([
    ['modelController', {
      catalog: async () => {
        catalogCalls += 1
        if (catalogCalls === 1) return { groups: [] }
        return {
          groups: [{
            id: 'magpie',
            models: [{ id: 'opendesign/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000 }],
          }],
        }
      },
    }],
    ['configEditor', editor],
  ])
  const catalog = createModelCatalog(catalogCtx(services), {
    listAgyModels: agyCatalogOffline,
    now: () => 3_000_000,
    catalogCacheTtlMs: CATALOG_CACHE_TTL_MS,
  })
  const sleeps = []
  const warnings = []
  const result = await createCompactionBootstrap({
    ctx: catalogCtx(services, warnings),
    catalog,
    getConfig: () => normalizeEasyDevConfig({}),
    delaysMs: [0],
    sleep: async ms => { sleeps.push(ms) },
  }).run()
  assert.deepEqual(result, { status: 'synced', policyCount: 1, attempts: 2 })
  assert.equal(catalogCalls, 2, 'an empty catalog read is not TTL-cached: the retry re-reads modelController.catalog()')
  assert.deepEqual(sleeps, [0])
  assert.deepEqual(state.edits[0].plugins[2].config[0].config, {
    thresholdRatio: 0.68,
    modelPolicies: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 }],
  })
  assert.deepEqual(warnings, [])
  // The recovered non-empty catalog is cached, so the next load reuses it with
  // zero extra `modelController.catalog()` calls and finds the preset `unchanged`.
  const again = await createCompactionBootstrap({
    ctx: catalogCtx(services),
    catalog,
    getConfig: () => normalizeEasyDevConfig({}),
  }).run()
  assert.deepEqual(again, { status: 'unchanged', policyCount: 1, attempts: 1 })
  assert.equal(catalogCalls, 2, 'a non-empty catalog is still cached within the TTL')
})

test('canonicalDeepEqual ignores object key order and undefined values but keeps array order', () => {
  assert.equal(canonicalDeepEqual({ a: 1, b: undefined, c: [1, 2] }, { c: [1, 2], a: 1 }), true)
  assert.equal(canonicalDeepEqual({ a: 1 }, { a: 1, b: 0 }), false)
  assert.equal(canonicalDeepEqual({ a: [1, 2] }, { a: [2, 1] }), false)
  assert.equal(canonicalDeepEqual({ a: { b: 1 } }, { a: { b: 1 } }), true)
  assert.equal(canonicalDeepEqual({ a: 1 }, { a: '1' }), false)
  assert.equal(canonicalDeepEqual(undefined, undefined), true)
  const expression = { __expr: 'ctx.sessionId' }
  assert.equal(canonicalDeepEqual({ e: expression }, { e: expression }), true)
  // Non-plain values only match by reference.
  const instance = new (class Expr { constructor() { this.expr = 'x' } })()
  const twin = new (class Expr { constructor() { this.expr = 'x' } })()
  assert.equal(canonicalDeepEqual({ e: instance }, { e: instance }), true)
  assert.equal(canonicalDeepEqual({ e: instance }, { e: twin }), false)
})

const agyCatalogOffline = async () => ({ available: false, models: [], entries: [], error: 'agy offline' })

function catalogCtx(services, warnings = []) {
  return { get: key => services.get(key), logger: { warn: message => warnings.push(message) } }
}

test('dshCatalog TTL cache: listModels and saveConfig share one read within TTL, refresh bypasses, expiry re-reads', async () => {
  let clock = 1_000_000
  const reads = []
  const services = new Map([
    ['modelController', {
      catalog: async () => {
        reads.push('catalog')
        return { groups: [{ id: 'magpie', models: [{ id: 'glm-5', name: 'GLM 5', contextWindow: 200_000 }] }] }
      },
    }],
    ['easydevConfig', {
      get: () => normalizeEasyDevConfig({}),
      async updateWithMeta(next) { return { config: normalizeEasyDevConfig(next), persisted: true } },
    }],
  ])
  const catalog = createModelCatalog(catalogCtx(services), {
    listAgyModels: agyCatalogOffline,
    now: () => clock,
    catalogCacheTtlMs: CATALOG_CACHE_TTL_MS,
  })
  assert.equal(CATALOG_CACHE_TTL_MS, 30_000)

  const listed1 = await catalog.listModels()
  assert.equal(listed1.dshCatalogSource, 'modelController')
  assert.equal(listed1.dshCatalog[0].contextWindow, 200_000)
  assert.equal(reads.length, 1)

  // The load-time compaction bootstrap reads through the same TTL-cached read.
  assert.equal(typeof catalog.readDshModelCatalog, 'function')
  const bootstrapCatalogRead = await catalog.readDshModelCatalog()
  assert.equal(bootstrapCatalogRead.source, 'modelController')
  assert.deepEqual(bootstrapCatalogRead.models.map(entry => entry.model), ['glm-5'])
  assert.equal(reads.length, 1, 'readDshModelCatalog must share the TTL-cached catalog read')

  // `saveConfig` within the TTL reuses the same catalog read for the preset sync.
  const saved = await catalog.saveConfig(normalizeEasyDevConfig({}))
  assert.equal(saved.persisted, true)
  assert.equal(saved.compactionSync.status, 'skipped')
  assert.equal(Object.hasOwn(saved, 'compactionSummary'), false)
  assert.equal(reads.length, 1, 'saveConfig must share the TTL-cached catalog read')

  // `refresh: true` bypasses the TTL cache and re-reads (the 「刷新模型列表」 button).
  clock += 5_000
  await catalog.listModels({ refresh: true })
  assert.equal(reads.length, 2, 'refresh: true must force a fresh catalog read')
  await catalog.listModels()
  assert.equal(reads.length, 2, 'the refreshed catalog is cached again')

  // After the TTL expires the next plain call re-reads too.
  clock += CATALOG_CACHE_TTL_MS + 1
  await catalog.listModels()
  assert.equal(reads.length, 3, 'an expired TTL cache must re-read the catalog')
  await catalog.listModels()
  assert.equal(reads.length, 3)
})

test('dshCatalog in-flight de-duplication: concurrent listModels/saveConfig calls share one catalog read', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const reads = []
  const services = new Map([
    ['modelController', {
      catalog: () => {
        reads.push('catalog')
        return gate.then(() => ({ groups: [{ id: 'p', models: [{ id: 'm', name: 'M', contextWindow: 128_000 }] }] }))
      },
    }],
    ['easydevConfig', {
      get: () => normalizeEasyDevConfig({}),
      async updateWithMeta(next) { return { config: normalizeEasyDevConfig(next), persisted: true } },
    }],
  ])
  const catalog = createModelCatalog(catalogCtx(services), {
    listAgyModels: agyCatalogOffline,
    now: () => 1_000_000,
    catalogCacheTtlMs: 30_000,
  })
  const pending = [
    catalog.listModels(),
    catalog.listModels(),
    catalog.saveConfig(normalizeEasyDevConfig({})),
  ]
  release()
  const [listed1, listed2, saved] = await Promise.all(pending)
  assert.equal(reads.length, 1, 'concurrent catalog readers must share one in-flight read')
  assert.equal(listed1.dshCatalogSource, 'modelController')
  assert.deepEqual(listed1.dshCatalog, listed2.dshCatalog)
  assert.equal(saved.persisted, true)
  assert.equal(reads.length, 1, 'no extra read once the shared promise settled')
})

test('dshCatalog refresh: true bypasses an in-flight read — new catalog() call runs, stale result never wins, refreshed catalog is cached', async () => {
  const gates = []
  const reads = []
  const services = new Map([
    ['modelController', {
      catalog: () => {
        const index = reads.length
        reads.push(index)
        return new Promise(resolve => { gates.push({ index, resolve }) })
      },
    }],
    ['easydevConfig', {
      get: () => normalizeEasyDevConfig({}),
      async updateWithMeta(next) { return { config: normalizeEasyDevConfig(next), persisted: true } },
    }],
  ])
  let clock = 5_000_000
  const catalog = createModelCatalog(catalogCtx(services), {
    listAgyModels: agyCatalogOffline,
    now: () => clock,
    catalogCacheTtlMs: 30_000,
  })
  const catalogWithModel = model => ({
    groups: [{ id: 'p', models: [{ id: model, name: model.toUpperCase(), contextWindow: 128_000 }] }],
  })

  // 1. Start a plain read that stays in flight.
  const stale = catalog.listModels()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(reads, [0], 'the plain read started one catalog() call')
  assert.equal(gates.length, 1)

  // 2. `refresh: true` while the old read is still in flight must start a
  // second catalog() read instead of reusing the stale in-flight promise.
  const refreshed = catalog.listModels({ refresh: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(reads, [0, 1], 'refresh: true must trigger a fresh catalog() read while another is in flight')
  assert.equal(gates.length, 2)

  // 3. The refreshed read resolves first and returns the new catalog.
  gates[1].resolve(catalogWithModel('fresh'))
  const refreshedValue = await refreshed
  assert.equal(refreshedValue.dshCatalogSource, 'modelController')
  assert.deepEqual(refreshedValue.dshCatalog.map(entry => entry.model), ['fresh'])

  // 4. The stale read resolves late: its own caller sees its snapshot, but it
  // must never overwrite the newer cache (or clear the newer in-flight slot).
  clock += 1_000
  gates[0].resolve(catalogWithModel('stale'))
  const staleValue = await stale
  assert.deepEqual(staleValue.dshCatalog.map(entry => entry.model), ['stale'])
  const cachedAfter = await catalog.listModels()
  assert.deepEqual(cachedAfter.dshCatalog.map(entry => entry.model), ['fresh'], 'a late stale read must never overwrite the refreshed cache')
  assert.equal(reads.length, 2, 'the follow-up listModels is served from the refreshed cache')
})

test('dshCatalog cache never sticks on an unavailable catalog and still re-reads after recovery', async () => {
  const reads = []
  let fail = true
  const services = new Map([
    ['modelController', {
      catalog: async () => {
        reads.push('catalog')
        if (fail) throw new Error('catalog down')
        return { groups: [{ id: 'p', models: [{ id: 'm', name: 'M', contextWindow: 128_000 }] }] }
      },
    }],
  ])
  const catalog = createModelCatalog(catalogCtx(services), {
    listAgyModels: agyCatalogOffline,
    now: () => 2_000_000,
    catalogCacheTtlMs: 30_000,
  })
  const unavailable = await catalog.listModels()
  assert.equal(unavailable.dshCatalogSource, 'unavailable')
  assert.equal(reads.length, 1)
  fail = false
  const recovered = await catalog.listModels()
  assert.equal(recovered.dshCatalogSource, 'modelController')
  assert.equal(reads.length, 2, 'an unavailable catalog must not be cached')
  await catalog.listModels()
  assert.equal(reads.length, 2, 'a successful read is cached')
})

test('dshCatalog context windows fill with bounded concurrency, keep order, and isolate single-model failures', async () => {
  const windows = { a: 100_000, b: 200_000, c: 300_000, d: 400_000, e: 500_000 }
  const resolveCalls = []
  const warnings = []
  let active = 0
  let maxActive = 0
  const services = new Map([
    ['modelController', {
      catalog: async () => ({
        groups: [{
          id: 'magpie',
          models: Object.keys(windows).map(id => ({ id, name: id.toUpperCase() })).concat([{ id: 'broken', name: 'Broken' }]),
        }],
      }),
    }],
    ['llm', {
      resolveModelInfo: async (_provider, model) => {
        resolveCalls.push(model)
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 5))
        active -= 1
        if (model === 'broken') throw new Error('window unavailable')
        return { context: { contextWindow: windows[model] } }
      },
    }],
  ])
  const catalog = createModelCatalog(catalogCtx(services, warnings), {
    listAgyModels: agyCatalogOffline,
    now: () => 3_000_000,
    catalogCacheTtlMs: 30_000,
  })
  const listed = await catalog.listModels()
  assert.deepEqual(listed.dshCatalog.map(entry => entry.model), ['a', 'b', 'c', 'd', 'e', 'broken'], 'catalog order is preserved')
  assert.deepEqual(
    listed.dshCatalog.map(entry => entry.contextWindow ?? null),
    [100_000, 200_000, 300_000, 400_000, 500_000, null],
  )
  assert.equal(Object.hasOwn(listed.dshCatalog[5], 'contextWindow'), false, 'a failing model omits the key')
  assert.equal(resolveCalls.length, 6)
  assert.ok(maxActive <= 4, `context-window backfill must stay bounded, saw ${maxActive} concurrent resolves`)
  assert.ok(maxActive >= 2, 'context-window backfill must actually run concurrently')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /failed to resolve context window for "magpie\/broken"/u)
  const second = await catalog.listModels()
  assert.equal(resolveCalls.length, 6, 'cached catalogs are not re-resolved')
  assert.deepEqual(
    second.dshCatalog.map(entry => entry.contextWindow ?? null),
    [100_000, 200_000, 300_000, 400_000, 500_000, null],
  )
})


