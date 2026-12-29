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
  normalizeEasyDevConfig,
  validateRoleConfig,
  buildCordisConfigSchema,
  apply as applyConfig,
} from '../plugin/config.js'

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
  assert.throws(() => validateRoleConfig('design', { runner: 'pureagy', model: 'x' }), /unknown field "runner"/)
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
  assert.throws(() => designNode._transform({ runner: 'pureagy', model: 'x' }), /unknown field "runner"/)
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


