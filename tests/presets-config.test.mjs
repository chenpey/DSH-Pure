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
  migrateLegacyConfig,
  migrateLegacyModelEntry,
  migrateLegacyRoleConfig,
  apply as applyConfig,
} from '../plugin/config.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('package.json pins engines.dsh to a >=0.3.0-rc.5 lower bound and names @local/easydev', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/easydev')
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.5')
  assert.equal(pkg.engines.node, '>=22.19.0')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['./settings-rpc'], './plugin/settings-rpc.js')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-connection'))
})

test('cordis.patch.yml exposes only 1 visible preset easydev, mounts bundledSkillDir, and omits generic subagent', () => {
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const presetMatches = yaml.match(/name:\s*['"]@local\/easydev\/presets\/[^'"]+['"]/gu) ?? []
  assert.equal(presetMatches.length, 1, 'must expose exactly one visible preset')
  assert.match(presetMatches[0], /presets\/easydev/)
  assert.ok(!yaml.includes('@deepseek-ai/dsh-tool-subagent\n'), 'must not mount generic dsh-tool-subagent')
  assert.ok(!yaml.includes("'@deepseek-ai/dsh-tool-subagent'"), 'must not mount generic dsh-tool-subagent')
  assert.ok(yaml.includes('@deepseek-ai/dsh-tool-subagent-control'), 'must mount dsh-tool-subagent-control')
  assert.ok(yaml.includes('bundledSkillDir: ./skills'), 'must mount bundled skills zero-copy')
  assert.match(yaml, /- id: easydev-settings-rpc\n\s+name: '@local\/easydev\/settings-rpc'/u, 'must mount the Plugins-page settings Host RPC')
  assert.ok(!/^\s*-\s+subagent\s*$/mu.test(yaml), 'policy allowlist must not include generic subagent')
})

test('unified provider role config enforces agy and DSH provider rules and new defaults', () => {
  const defaults = normalizeEasyDevConfig({})
  assert.deepEqual(DEFAULT_CONFIG.roles.design, { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  for (const role of ['design', 'designReview', 'review', 'standaloneReview']) {
    assert.deepEqual(defaults.roles[role], { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
    assert.equal(Object.hasOwn(defaults.roles[role], 'runner'), false)
  }
  for (const role of ['scout', 'dev', 'research']) {
    assert.deepEqual(defaults.roles[role], { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' })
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
  // Migration leaves DSH effort values untouched (load recovery handles invalid ones).
  assert.equal(
    migrateLegacyRoleConfig('dev', { runner: 'dsh_subagent', provider: 'p', model: 'm', reasoningEffort: 'off' }).reasoningEffort,
    'off',
  )
  assert.equal(
    migrateLegacyRoleConfig('dev', { provider: 'p', model: 'm', reasoningEffort: 'low' }).reasoningEffort,
    'low',
  )
  // Load-time field recovery normalizes an invalid persisted DSH `off` to the default effort.
  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, logger: { warn() {} } }
  applyConfig(ctx, { roles: { dev: { provider: 'p', model: 'm', reasoningEffort: 'off' } } })
  assert.equal(services.get('easydevConfig').getRole('dev').reasoningEffort, 'high')
  assert.equal(services.get('easydevConfig').getRole('dev').model, 'm')
  assert.throws(() => validateRoleConfig('dev', { model: 'm', reasoningEffort: 'high', provider: 'p', totalTimeoutSec: 10 }), /must not specify totalTimeoutSec/)
  assert.throws(() => normalizeEasyDevConfig({ ...DEFAULT_CONFIG, budgets: {} }), /unknown top-level field "budgets"/)
  assert.throws(() => validateRoleConfig('design', { provider: 'agy', model: 'bad model' }), /whitespace or control/)
  assert.throws(() => validateRoleConfig('design', { provider: 'agy', model: 'ok', reasoningEffort: 'off' }), /reasoningEffort must be "inherit"/)
  assert.equal(validateRoleConfig('design', { provider: 'agy', model: 'ok' }).reasoningEffort, 'inherit')
})

test('migrateLegacyConfig strips budgets and migrates legacy runner roles on load; writes stay strict', async () => {
  const budgetsOnly = migrateLegacyConfig({ budgets: { dev: { maxModelSteps: 50 } } })
  assert.equal(Object.hasOwn(budgetsOnly, 'budgets'), false)

  const legacy = {
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { runner: 'pureagy', provider: 'old', model: 'gemini-helium-high', reasoningEffort: 'minimal', totalTimeoutSec: 1200 },
      review: { runner: 'pureagy', model: 'gemini-4-neon-high', reasoningEffort: 'off', totalTimeoutSec: 1200 },
      dev: { runner: 'dsh_subagent', provider: 'magpie', model: 'm1', reasoningEffort: 'medium' },
    },
    budgets: { design: { maxModelSteps: 9 }, review: { maxToolCalls: 1 } },
  }
  const migrated = migrateLegacyConfig(legacy)
  assert.equal(Object.hasOwn(migrated, 'budgets'), false)
  assert.deepEqual(migrated.roles.design, { provider: 'agy', model: 'gemini-helium-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  assert.deepEqual(migrated.roles.review, { provider: 'agy', model: 'gemini-4-neon-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  assert.deepEqual(migrated.roles.dev, { provider: 'magpie', model: 'm1', reasoningEffort: 'medium' })

  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, logger: { warn() {} } }
  applyConfig(ctx, legacy)
  const svc = services.get('easydevConfig')
  assert.equal(Object.hasOwn(svc.get(), 'budgets'), false)
  assert.equal(svc.getRole('review').provider, 'agy')
  assert.equal(svc.getRole('review').reasoningEffort, 'inherit')
  assert.equal(svc.getRole('design').model, 'gemini-helium-high')
  assert.equal(svc.getRole('standaloneReview').provider, 'agy')
  assert.equal(svc.getBudget, undefined)
  // Writes are strict: retired fields are rejected instead of silently migrated.
  await assert.rejects(() => svc.update({ ...svc.get(), budgets: {} }), /unknown top-level field "budgets"/)
  await assert.rejects(
    () => svc.update({ ...svc.get(), roles: { ...svc.get().roles, design: { provider: 'agy', model: 'x', reasoningEffort: 'high', totalTimeoutSec: 1200 } } }),
    /reasoningEffort must be "inherit"/,
  )
  await assert.rejects(
    () => svc.update({ ...svc.get(), roles: { ...svc.get().roles, design: { runner: 'pureagy', model: 'x' } } }),
    /unknown field "runner"/,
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
  const svc = ctx.get('easydevConfig')

  const pending = svc.updateWithMeta(DEFAULT_CONFIG, { persist: true })
  const newer = { ...DEFAULT_CONFIG, workflow: { defaultReviewRounds: 7, defaultDesignRounds: 7 } }
  onUpdate(newer)
  releaseEdit()
  const { persisted } = await pending
  assert.equal(persisted, true)
  await new Promise(r => setTimeout(r, 10))
  assert.equal(svc.get().workflow.defaultReviewRounds, 7, 'host config/update must not be overwritten by the earlier save')
})

test('buildCordisConfigSchema supplies defaults for every provider shape and never uses required()', () => {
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
    transform(inner, callback, preserve) { return node({ _inner: inner, _transform: callback, _preserve: preserve }) },
  }
  const loaderWarnings = []
  const schema = buildCordisConfigSchema(Schema, { warn: msg => loaderWarnings.push(msg) })
  assert.ok(schema)
  assert.equal(requiredCalls, 0, 'provider fields must use defaults instead of required()')
  assert.deepEqual(schema._default, {})
  const rootFields = schema._inner._union[0]._fields
  assert.ok(rootFields.roles._default && typeof rootFields.roles._default === 'object')
  assert.ok(rootFields.workflow._default)
  assert.equal(rootFields.workflow._default.maxActiveShards, 6)
  // Transform inners must be Schema.any(): Schemastery resolves the inner schema before
  // the callback, so an inner object would throw on legacy non-object values and block
  // plugin startup. `preserve` keeps the callback single-invocation (no duplicate warnings).
  // The `roles` container itself is a union whose first member resolves every role, so a
  // non-object container passes through untouched for `apply()` to report and recover.
  const roleNodes = rootFields.roles._union[0]._fields
  assert.equal(rootFields.roles._union[1]._any, true)
  assert.equal(rootFields.workflow._inner._any, true)
  assert.equal(rootFields.workflow._preserve, true)
  for (const role of ['scout', 'design', 'designReview', 'dev', 'review', 'standaloneReview', 'research']) {
    const roleNode = roleNodes[role]
    assert.equal(roleNode._inner._any, true, `role ${role} transform inner must accept any persisted value`)
    assert.equal(roleNode._preserve, true, `role ${role} transform must not double-invoke its callback`)
    assert.ok(roleNode._default && typeof roleNode._default.provider === 'string', `role ${role} needs a default object`)
    assert.equal(Object.hasOwn(roleNode._default, 'runner'), false)
    // Every role schema accepts provider: 'agy' and rejects agy + non-inherit effort on write.
    assert.equal(roleNode._transform({ provider: 'agy', model: '' }).provider, 'agy')
  }
  const designNode = roleNodes.design
  assert.equal(typeof designNode._transform, 'function')
  const pure = designNode._transform({ provider: 'agy', model: 'x' })
  assert.deepEqual(pure, { provider: 'agy', model: 'x', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  const dsh = designNode._transform({ provider: 'deepseek-official' })
  assert.equal(dsh.provider, 'deepseek-official')
  assert.equal(dsh.model, 'inherit')
  assert.equal(dsh.reasoningEffort, 'high')
  assert.equal(Object.hasOwn(dsh, 'totalTimeoutSec'), false)
  // Retired `off` effort on a DSH role recovers to the default effort without wiping other fields.
  assert.equal(designNode._transform({ provider: 'deepseek-official', reasoningEffort: 'off', model: 'm' }).reasoningEffort, 'high')
  assert.equal(designNode._transform({ provider: 'deepseek-official', reasoningEffort: 'off', model: 'm' }).model, 'm')
  for (const role of ['scout', 'dev', 'research', 'design']) {
    const nodeRef = roleNodes[role]
    assert.throws(() => validateRoleConfig(role, { provider: 'magpie', totalTimeoutSec: 60 }), /must not specify totalTimeoutSec/)
    const recoveredCross = nodeRef._transform({ provider: 'deepseek-official', model: 'm1', totalTimeoutSec: 60, maxSteps: 99 })
    assert.equal(recoveredCross.provider, 'deepseek-official')
    assert.equal(recoveredCross.model, 'm1')
    assert.equal(Object.hasOwn(recoveredCross, 'totalTimeoutSec'), false)
    assert.equal(Object.hasOwn(recoveredCross, 'maxSteps'), false)
  }
  // Workflow transform recovers out-of-range ints and drops unknown keys with warnings.
  const wfNode = rootFields.workflow
  assert.equal(typeof wfNode._transform, 'function')
  const recoveredWf = wfNode._transform({ defaultReviewRounds: 0, defaultDesignRounds: 5, maxActiveShards: 99, retiredFlag: true })
  assert.deepEqual(recoveredWf, { defaultReviewRounds: 2, defaultDesignRounds: 5, maxActiveShards: 6 })
  assert.ok(loaderWarnings.some(w => /ignored unknown field\(s\): maxSteps/u.test(w)))
  assert.ok(loaderWarnings.some(w => /workflow\.defaultReviewRounds had invalid value 0/u.test(w)))
  // `models` is recovered per entry (phase 1) and the root transform then applies phase 2.
  const modelsNode = rootFields.models
  assert.equal(modelsNode._inner._any, true)
  assert.equal(modelsNode._preserve, true)
  assert.deepEqual(modelsNode._default, {})
  const recoveredModels = modelsNode._transform({
    good: {
      entries: [
        { provider: 'magpie', model: 'm1', days: [1] },
        { provider: 'magpie', model: 'fb' },
      ],
    },
    noAlwaysAvailable: { entries: [{ provider: 'magpie', model: 'm1', days: [1] }] },
    outOfOrder: {
      entries: [
        { provider: 'magpie', model: 'fb' },
        { provider: 'magpie', model: 'm1', windows: [['09:00', '12:00']] },
      ],
    },
  })
  assert.deepEqual(Object.keys(recoveredModels), ['good'])
  assert.deepEqual(recoveredModels.good.entries.map(entry => entry.model), ['m1', 'fb'])
  assert.ok(loaderWarnings.some(w => /models\.noAlwaysAvailable dropped/u.test(w)))
  assert.ok(loaderWarnings.some(w => /models\.outOfOrder dropped/u.test(w)))
  // Root transform phase 2: a legal `auto` role survives, an unknown logical model falls back.
  const rootTransform = schema._transform
  const routed = rootTransform({
    roles: {
      dev: { provider: 'auto', model: 'good', reasoningEffort: 'high' },
      scout: { provider: 'auto', model: 'gone' },
    },
    workflow: { defaultReviewRounds: 2, defaultDesignRounds: 2, maxActiveShards: 6 },
    models: recoveredModels,
  })
  assert.deepEqual({ ...routed.roles.dev }, { provider: 'auto', model: 'good', reasoningEffort: 'high' })
  assert.equal(routed.roles.scout.provider, 'inherit')
  assert.ok(loaderWarnings.some(w => /roles\.scout fell back to defaults/u.test(w)))
  // Cordis schema transform must pass legal agy shapes and reject agy + non-inherit effort on strict writes.
  assert.deepEqual(designNode._transform({ provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 }), {
    provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200,
  })
  assert.equal(designNode._transform({ provider: 'agy', model: 'x', reasoningEffort: 'high', totalTimeoutSec: 1200 }).reasoningEffort, 'inherit')
  // Legacy runner roles are migrated inside the Loader before validateRoleConfig runs.
  const legacy = designNode._transform({
    runner: 'pureagy',
    provider: 'legacy-provider',
    model: 'gemini-helium-high',
    reasoningEffort: 'minimal',
    totalTimeoutSec: 1200,
  })
  assert.deepEqual(legacy, { provider: 'agy', model: 'gemini-helium-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  assert.equal(
    migrateLegacyRoleConfig('design', { runner: 'pureagy', provider: 'old', reasoningEffort: 'off', model: 'm-low' }).reasoningEffort,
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
    if (node._inner) walk(node._inner)
  }
  walk(schema)
  assert.equal(volatileNodes.length, 1, 'only the root config schema may be volatile')
  assert.equal(volatileNodes[0], schema)
})

test('Cordis Loader schema recovers non-object persisted roles/workflow instead of blocking startup', () => {
  // Minimal faithful subset of @deepseek-ai/schemastery resolution semantics: an
  // `object` node rejects non-plain-objects and a `transform` node resolves its inner
  // schema *before* invoking the callback (so an inner object throws first).
  const isPlain = value => typeof value === 'object' && value !== null && !Array.isArray(value)
  const node = spec => ({
    _meta: { default: undefined },
    _volatile: false,
    default(value) { this._meta.default = value; return this },
    volatile() { this._volatile = true; return this },
    required() { return this },
    min() { return this },
    max() { return this },
    ...spec,
  })
  const resolveNode = (data, schema) => {
    if ((data === undefined || data === null) && schema._meta.default !== undefined) data = schema._meta.default
    if (schema._any) return [data]
    if (schema._fields) {
      if (!isPlain(data)) throw new TypeError(`expected object but got ${JSON.stringify(data)}`)
      const result = {}
      for (const [key, child] of Object.entries(schema._fields)) {
        const [value] = resolveNode(data[key], child)
        if (value !== undefined || key in data) result[key] = value
      }
      return [result]
    }
    if (schema._union) {
      for (const inner of schema._union) {
        try { return resolveNode(data, inner) } catch { /* try next member */ }
      }
      throw new TypeError('no union member matched')
    }
    if (schema._transform) {
      const [result] = resolveNode(data, schema._inner)
      // Without `preserve`, Schemastery invokes the callback twice (resolved + raw).
      return schema._preserve
        ? [schema._transform(result)]
        : [schema._transform(result), schema._transform(data)]
    }
    return [data]
  }
  const Schema = {
    any: () => node({ _any: true }),
    object: fields => node({ _fields: fields }),
    const: value => node({ _const: value }),
    string: () => node({}),
    natural: () => node({}),
    union: list => node({ _union: list }),
    transform: (inner, callback, preserve) => node({ _inner: inner, _transform: callback, _preserve: preserve }),
  }
  const warnings = []
  const schema = buildCordisConfigSchema(Schema, { warn: msg => warnings.push(msg) })

  // Legacy string/array role values and a string workflow must recover, not throw.
  const [recovered] = resolveNode({ roles: { dev: 'inherit', design: ['model'] }, workflow: 'default' }, schema)
  assert.equal(recovered.roles.dev.provider, 'inherit')
  assert.equal(recovered.roles.dev.model, 'inherit')
  assert.equal(recovered.roles.design.provider, DEFAULT_CONFIG.roles.design.provider)
  assert.deepEqual(recovered.workflow, DEFAULT_CONFIG.workflow)
  assert.ok(warnings.some(w => /roles\.dev fell back after validation error/u.test(w)))
  assert.ok(warnings.some(w => /roles\.design fell back after validation error/u.test(w)))
  assert.ok(warnings.some(w => /workflow was not an object/u.test(w)))

  // A non-object `roles` container passes through the Loader so `apply()` can report
  // and recover it (see the resolveHostConfig fallback) instead of failing startup.
  const [container] = resolveNode({ roles: 'legacy' }, schema)
  assert.equal(container.roles, 'legacy')

  // Valid persisted values still resolve, out-of-range ints recover, and unknown
  // role fields are reported (they are only visible once the inner no longer strips them).
  const [valid] = resolveNode({
    roles: { design: { provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 900 }, scout: { model: 'm1', maxSteps: 99 } },
    workflow: { defaultReviewRounds: 5, maxActiveShards: 99 },
  }, schema)
  assert.equal(valid.roles.design.model, 'gemini-helium-high')
  assert.equal(valid.roles.design.totalTimeoutSec, 900)
  assert.equal(valid.roles.scout.model, 'm1')
  assert.equal(Object.hasOwn(valid.roles.scout, 'maxSteps'), false)
  assert.equal(valid.workflow.defaultReviewRounds, 5)
  assert.equal(valid.workflow.maxActiveShards, DEFAULT_MAX_ACTIVE_SHARDS)
  assert.ok(warnings.some(w => /roles\.scout ignored unknown field\(s\): maxSteps/u.test(w)))
  assert.ok(warnings.some(w => /workflow\.maxActiveShards had invalid value 99/u.test(w)))

  // `preserve: true` keeps each transform callback single-invocation, so one invalid
  // field yields exactly one warning per resolve instead of two.
  const before = warnings.filter(w => /roles\.dev fell back after validation error/u.test(w)).length
  resolveNode({ roles: { dev: 'inherit' } }, schema)
  const after = warnings.filter(w => /roles\.dev fell back after validation error/u.test(w)).length
  assert.equal(after - before, 1)

  // Invalid workflow values that break JSON.stringify (BigInt, cycles) or hold
  // secret strings must recover without throwing, and warnings never echo raw text.
  const secret = 'CONFIDENTIAL-CANARY-PASSWORD-xyz-987654321'
  warnings.length = 0
  const [secretRecovered] = resolveNode({ workflow: { defaultReviewRounds: secret } }, schema)
  assert.equal(secretRecovered.workflow.defaultReviewRounds, DEFAULT_CONFIG.workflow.defaultReviewRounds)
  assert.ok(warnings.some(w => /workflow\.defaultReviewRounds had invalid value/u.test(w)))
  assert.ok(warnings.every(w => !w.includes(secret)), 'warning must not contain the raw string value')
  assert.ok(warnings.some(w => w.includes(`length=${secret.length}`)))

  const cyclic = {}
  cyclic.self = cyclic
  const [unstringifiable] = resolveNode({ workflow: { defaultReviewRounds: 2n, maxActiveShards: cyclic } }, schema)
  assert.equal(unstringifiable.workflow.defaultReviewRounds, DEFAULT_CONFIG.workflow.defaultReviewRounds)
  assert.equal(unstringifiable.workflow.maxActiveShards, DEFAULT_MAX_ACTIVE_SHARDS)
  assert.ok(warnings.every(w => !w.includes('"self"')))

  // Throwing getters on workflow fields must not abort the loader transform either.
  const throwingGetter = { defaultDesignRounds: 5 }
  Object.defineProperty(throwingGetter, 'maxActiveShards', {
    enumerable: true,
    get() { throw new Error('getter boom') },
  })
  const [getterRecovered] = resolveNode({ workflow: throwingGetter }, schema)
  assert.equal(getterRecovered.workflow.maxActiveShards, DEFAULT_MAX_ACTIVE_SHARDS)
  assert.equal(getterRecovered.workflow.defaultDesignRounds, 5)

  // A YAML date (`workflow: 2026-01-01`) is a Date, not a plain object, so it warns and resets.
  const [dateWorkflow] = resolveNode({ workflow: new Date('2026-01-01T00:00:00.000Z') }, schema)
  assert.deepEqual(dateWorkflow.workflow, DEFAULT_CONFIG.workflow)
  assert.ok(warnings.some(w => /workflow was not an object/u.test(w)))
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
  assert.equal(svc.getRole('design').provider, 'agy')
  assert.equal(Object.hasOwn(svc.getRole('design'), 'runner'), false)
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
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-session-panel'))
  const modules = [
    '../plugin/config.js',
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

test('applyConfig recovers gracefully per-field from unknown/invalid persisted fields while keeping writes strict', async () => {
  const warnings = []
  const services = new Map()
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(ctx, {
    legacyTopField: true,
    roles: {
      dev: { provider: 'deepseek-official', model: 'deepseek-r1', reasoningEffort: 'turbo', maxSteps: 99 },
      design: { provider: 'agy', model: 'gemini-helium-high', reasoningEffort: 'inherit', totalTimeoutSec: 900 },
      unknownRole: { provider: 'inherit' },
    },
    workflow: { defaultReviewRounds: 4, defaultDesignRounds: 3, maxActiveShards: 8, retiredFlag: 1 },
  })
  const svc = services.get('easydevConfig')
  assert.ok(svc, 'easydevConfig service must still mount on load-time recovery')
  assert.ok(warnings.length >= 1, 'recovery must emit a warning')
  assert.equal(Object.isFrozen(svc.get()), true)
  assert.equal(Object.isFrozen(svc.get().roles), true)
  // Per-field recovery preserves valid model/provider while resetting only the invalid effort.
  assert.equal(svc.getRole('dev').model, 'deepseek-r1')
  assert.equal(svc.getRole('dev').provider, 'deepseek-official')
  assert.equal(svc.getRole('dev').reasoningEffort, DEFAULT_ROLE_EFFORT)
  assert.equal(svc.getRole('design').provider, 'agy')
  assert.equal(svc.getRole('design').totalTimeoutSec, 900)
  assert.equal(svc.get().workflow.defaultReviewRounds, 4)
  assert.equal(svc.get().workflow.maxActiveShards, 8)
  assert.equal(Object.isFrozen(svc.get().workflow), true)
  assert.equal(Object.hasOwn(svc.getRole('dev'), 'maxSteps'), false)
  await assert.rejects(() => svc.update({ ...svc.get(), legacyTopField: true }), /unknown top-level field/)

  // Invalid cross-provider fields drop only the offending field instead of resetting the whole role.
  const servicesFieldDrop = new Map()
  const ctxFieldDrop = {
    get: k => servicesFieldDrop.get(k),
    provide: (k, v) => servicesFieldDrop.set(k, v),
    on() {},
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(ctxFieldDrop, {
    roles: {
      dev: { provider: 'magpie', model: 'm1', reasoningEffort: 'low', totalTimeoutSec: 600 },
      design: { provider: 'agy', model: 'gemini-4-neon-high', reasoningEffort: 'high', totalTimeoutSec: 600 },
    },
  })
  assert.deepEqual(servicesFieldDrop.get('easydevConfig').getRole('dev'), { provider: 'magpie', model: 'm1', reasoningEffort: 'low' })
  assert.deepEqual(servicesFieldDrop.get('easydevConfig').getRole('design'), { provider: 'agy', model: 'gemini-4-neon-high', reasoningEffort: 'inherit', totalTimeoutSec: 600 })

  // Null/empty provider is treated as invalid field-level input so valid model fields survive recovery.
  const servicesNullProvider = new Map()
  const ctxNullProvider = {
    get: k => servicesNullProvider.get(k),
    provide: (k, v) => servicesNullProvider.set(k, v),
    on() {},
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(ctxNullProvider, {
    roles: {
      dev: { provider: null, model: 'deepseek-r1', reasoningEffort: 'high' },
      scout: { provider: '', model: 'deepseek-chat', reasoningEffort: 'low' },
    },
  })
  assert.equal(servicesNullProvider.get('easydevConfig').getRole('dev').provider, 'inherit')
  assert.equal(servicesNullProvider.get('easydevConfig').getRole('dev').model, 'deepseek-r1')
  assert.equal(servicesNullProvider.get('easydevConfig').getRole('scout').model, 'deepseek-chat')

  // Hot-reload paths (`loader/volatile-update` and `config/update`) also recover per-field.
  const listeners = new Map()
  let hotValue = { ...DEFAULT_CONFIG }
  const hotServices = new Map()
  const hotCtx = {
    get: k => hotServices.get(k),
    provide: (k, v) => hotServices.set(k, v),
    on(ev, fn) { listeners.set(ev, fn) },
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(hotCtx, { get: () => hotValue })
  const hotSvc = hotServices.get('easydevConfig')
  hotValue = {
    ...DEFAULT_CONFIG,
    roles: { ...DEFAULT_CONFIG.roles, dev: { provider: 'deepseek-official', model: 'deepseek-r1', reasoningEffort: 'turbo' } },
  }
  listeners.get('loader/volatile-update')()
  await new Promise(r => setImmediate(r))
  assert.equal(hotSvc.getRole('dev').model, 'deepseek-r1')
  assert.equal(hotSvc.getRole('dev').reasoningEffort, DEFAULT_ROLE_EFFORT)

  listeners.get('config/update')({
    ...DEFAULT_CONFIG,
    roles: { ...DEFAULT_CONFIG.roles, dev: { provider: 'deepseek-official', model: 'deepseek-v3', reasoningEffort: 'bad-effort' } },
  })
  await new Promise(r => setImmediate(r))
  assert.equal(hotSvc.getRole('dev').model, 'deepseek-v3')
  assert.equal(hotSvc.getRole('dev').reasoningEffort, DEFAULT_ROLE_EFFORT)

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

test('load recovery treats throwing role getters as absent while keeping other valid fields', () => {
  const modelGetterRole = { provider: 'deepseek-official', reasoningEffort: 'high' }
  Object.defineProperty(modelGetterRole, 'model', {
    enumerable: true,
    get() { throw new Error('model getter boom') },
  })
  const providerGetterRole = { model: 'deepseek-r1', reasoningEffort: 'low' }
  Object.defineProperty(providerGetterRole, 'provider', {
    enumerable: true,
    get() { throw new Error('provider getter boom') },
  })
  const services = new Map()
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    logger: { warn() {} },
  }
  applyConfig(ctx, { roles: { dev: modelGetterRole, scout: providerGetterRole } })
  const svc = services.get('easydevConfig')
  assert.equal(svc.getRole('dev').provider, 'deepseek-official')
  assert.equal(svc.getRole('dev').reasoningEffort, 'high')
  assert.equal(svc.getRole('dev').model, DEFAULT_CONFIG.roles.dev.model)
  assert.deepEqual(svc.getRole('scout'), {
    provider: 'inherit',
    model: 'deepseek-r1',
    reasoningEffort: 'low',
  })
})

test('loader warnings summarize invalid provider strings instead of echoing them', () => {
  const secretRunner = `bad-provider-${'x'.repeat(5000)}`
  const warnings = []
  const node = extra => ({
    default() { return this },
    volatile() { return this },
    required() { return this },
    min() { return this },
    max() { return this },
    ...extra,
  })
  const Schema = {
    any: () => node({}),
    object: fields => node({ _fields: fields }),
    const: value => node({ _const: value }),
    string: () => node({}),
    natural: () => node({}),
    union: list => node({ _union: list }),
    transform: (inner, callback) => node({ _inner: inner, _transform: callback }),
  }
  const schema = buildCordisConfigSchema(Schema, { warn: msg => warnings.push(msg) })
  const secretProvider = `1${secretRunner}`
  const recovered = schema._inner._union[0]._fields.roles._union[0]._fields.dev._transform({ provider: secretProvider, model: 'deepseek-r1' })
  assert.equal(recovered.provider, 'inherit')
  assert.equal(recovered.model, 'deepseek-r1')
  assert.ok(warnings.some(w => w.includes('not a valid provider id') && w.includes(`length=${secretProvider.length}`)))
  assert.ok(warnings.every(w => !w.includes(secretProvider) && !w.includes('bad-provider')))
})

test('migrateLegacyConfig preserves __proto__ as an own property so normalizeEasyDevConfig rejects it', () => {
  const malicious = JSON.parse('{"roles":{"__proto__":{"runner":"dsh_subagent"}}}')
  const migrated = migrateLegacyConfig(malicious)
  assert.equal(Object.hasOwn(migrated.roles, '__proto__'), true)
  assert.throws(() => normalizeEasyDevConfig(migrated), /unknown role "__proto__"/)
})

test('migrateLegacyRoleConfig migrates legacy runners to provider, preserves shapes, and is idempotent', () => {
  // runner: 'pureagy' -> provider 'agy', default timeout 1200, drop legacy provider & effort, keep string model.
  const fromPureagy = migrateLegacyRoleConfig('design', {
    runner: 'pureagy', provider: 'legacy', model: 'gemini-pro', reasoningEffort: 'high',
  })
  assert.deepEqual(fromPureagy, { provider: 'agy', model: 'gemini-pro', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  assert.deepEqual(migrateLegacyRoleConfig('design', fromPureagy), fromPureagy)
  assert.deepEqual(validateRoleConfig('design', fromPureagy), fromPureagy)

  // Missing/non-string model defaults to '' and missing timeout defaults to 1200; explicit timeout preserved.
  assert.deepEqual(migrateLegacyRoleConfig('design', { runner: 'pureagy', totalTimeoutSec: 900 }), {
    provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 900,
  })
  assert.equal(migrateLegacyRoleConfig('design', { runner: 'pureagy', model: 42 }).model, '')

  // runner: 'dsh_subagent' -> strip runner, keep provider/model/reasoningEffort values untouched.
  const fromDsh = migrateLegacyRoleConfig('dev', {
    runner: 'dsh_subagent', provider: 'magpie', model: 'm1', reasoningEffort: 'low',
  })
  assert.deepEqual(fromDsh, { provider: 'magpie', model: 'm1', reasoningEffort: 'low' })
  assert.deepEqual(migrateLegacyRoleConfig('dev', fromDsh), fromDsh)
  assert.deepEqual(validateRoleConfig('dev', fromDsh), fromDsh)

  // No runner -> untouched; other runner values -> untouched (rejected later by strict validation).
  const noRunner = { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 }
  assert.equal(migrateLegacyRoleConfig('design', noRunner), noRunner)
  const otherRunner = { runner: 'other', provider: 'keep', reasoningEffort: 'low' }
  assert.equal(migrateLegacyRoleConfig('dev', otherRunner), otherRunner)
  assert.throws(() => validateRoleConfig('dev', otherRunner), /unknown field "runner"/)
})

test('config/update drains a null payload and only applies the latest pending external update', async () => {
  const listeners = new Map()
  const services = new Map()
  const initial = { ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, defaultReviewRounds: 5 } }
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on(event, fn) { listeners.set(event, fn) },
    logger: { warn() {} },
  }
  applyConfig(ctx, initial)
  const svc = services.get('easydevConfig')
  const onUpdate = listeners.get('config/update')
  assert.equal(typeof onUpdate, 'function')

  onUpdate({ ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, defaultReviewRounds: 8 } })
  onUpdate(null)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(svc.get(), DEFAULT_CONFIG, 'a trailing null config/update must not be treated as no pending update')

  onUpdate({ ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, defaultReviewRounds: 11 } })
  await new Promise(resolve => setImmediate(resolve))
  onUpdate({ ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, defaultReviewRounds: 12 } })
  onUpdate({ ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, defaultReviewRounds: 13 } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(svc.get().workflow.defaultReviewRounds, 13, 'latest external update wins')
})

test('applyConfig load recovery summarizes dropped invalid fields in one warning without raw values', () => {
  const warnings = []
  const services = new Map()
  const secret = `sk-live-secret-effort-$${'s'.repeat(200)}`
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(ctx, {
    roles: {
      dev: { provider: 'deepseek-official', model: 'deepseek-r1', reasoningEffort: secret, totalTimeoutSec: 600 },
    },
  })
  const dev = services.get('easydevConfig').getRole('dev')
  assert.equal(dev.provider, 'deepseek-official')
  assert.equal(dev.model, 'deepseek-r1')
  assert.equal(dev.reasoningEffort, DEFAULT_ROLE_EFFORT)
  assert.equal(Object.hasOwn(dev, 'totalTimeoutSec'), false)
  assert.equal(warnings.length, 1, 'load recovery warnings are aggregated into one warning')
  assert.ok(warnings[0].includes('roles.dev.reasoningEffort'))
  assert.ok(warnings[0].includes(`string(length=${secret.length})`))
  assert.ok(warnings[0].includes('roles.dev.totalTimeoutSec'))
  assert.ok(!warnings[0].includes(secret) && !warnings[0].includes('sk-live-secret-effort'))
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
  // Syntax-level: provider:auto only checks model shape (the loader and
  // recoverRoleConfigOnLoad call validateRoleConfig without `models`, so a
  // cross-field check here would silently reset valid routed roles).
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
  assert.deepEqual({ ...defaults.roles.standaloneReview }, { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  assert.deepEqual({ ...defaults.roles.dev }, { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' })
  assert.deepEqual({ ...defaults.workflow }, { defaultReviewRounds: 2, defaultDesignRounds: 2, maxActiveShards: DEFAULT_MAX_ACTIVE_SHARDS })
  assert.deepEqual(DEFAULT_CONFIG.models, {})
  // Direct roles ignore `models` entirely: a model table alone changes nothing.
  const withModels = normalizeEasyDevConfig({ models: ROUTED_MODELS() })
  assert.deepEqual({ ...withModels.roles }, { ...defaults.roles })
  assert.deepEqual({ ...withModels.workflow }, { ...defaults.workflow })
})

test('apply() recovers models and auto roles in two phases and warns once without raw values', () => {
  const warnings = []
  const services = new Map()
  const ctx = {
    get: k => services.get(k),
    provide: (k, v) => services.set(k, v),
    on() {},
    logger: { warn: msg => warnings.push(msg) },
  }
  applyConfig(ctx, {
    models: {
      good: {
        entries: [
          { provider: 'magpie', model: 'm1', days: [1] },
          { provider: 'magpie', model: 'fallback' },
        ],
      },
      // Entry-level drop: the cross-midnight entry is fine, the bogus window kills only its entry.
      partial: {
        entries: [
          { provider: 'magpie', model: 'night', windows: [['22:00', '02:00']] },
          { provider: 'magpie', model: 'bad', windows: [['25:00', '26:00']] },
          { provider: 'magpie', model: 'partial-fallback' },
        ],
      },
      // Entry-level drop of a bogus provider; the valid entry keeps the route usable.
      entryDropped: {
        entries: [
          { provider: 'auto', model: 'x' },
          { provider: 'magpie', model: 'kept' },
        ],
      },
      // Route-level drops: no always-available entry / always-available first.
      noAlwaysAvailable: { entries: [{ provider: 'magpie', model: 'm1', days: [1] }] },
      // A retired `timeZone` is stripped on load and never drops the route: the
      // windows are evaluated in Beijing time regardless.
      retiredZone: { timeZone: 'Mars/Olympus', entries: [{ provider: 'magpie', model: 'm1' }] },
      outOfOrder: {
        entries: [
          { provider: 'magpie', model: 'always' },
          { provider: 'magpie', model: 'night', windows: [['22:00', '02:00']] },
        ],
      },
    },
    roles: {
      dev: { provider: 'auto', model: 'good', reasoningEffort: 'high' },
      review: { provider: 'auto', model: 'noAlwaysAvailable' },
      scout: { provider: 'auto', model: 'never-defined' },
    },
  })
  const config = services.get('easydevConfig').get()
  assert.deepEqual(Object.keys(config.models).sort(), ['entryDropped', 'good', 'partial', 'retiredZone'])
  assert.equal(Object.hasOwn(config.models.retiredZone, 'timeZone'), false, 'the retired timeZone field is stripped on load')
  assert.deepEqual(config.models.retiredZone.entries.map(entry => entry.model), ['m1'])
  assert.deepEqual(config.models.good.entries.map(entry => entry.model), ['m1', 'fallback'])
  assert.deepEqual(config.models.partial.entries.map(entry => entry.model), ['night', 'partial-fallback'])
  assert.deepEqual(config.models.entryDropped.entries.map(entry => entry.model), ['kept'])
  // Phase 2: only the routed role whose route survived recovery keeps its
  // routing; the other two fall back to their default role as a whole.
  assert.equal(config.roles.dev.provider, 'auto')
  assert.equal(config.roles.dev.model, 'good')
  assert.equal(config.roles.dev.reasoningEffort, 'high')
  assert.equal(config.roles.review.provider, DEFAULT_CONFIG.roles.review.provider)
  assert.equal(config.roles.scout.provider, 'inherit')
  assert.equal(warnings.length, 1, 'recovery notes are aggregated into one warning')
  assert.match(warnings[0], /models\.noAlwaysAvailable dropped \(needs at least one always-available entry \(no days and no windows\)\)/u)
  assert.match(warnings[0], /models\.outOfOrder dropped \(always-available entries must come after every time-windowed entry\)/u)
  assert.match(warnings[0], /models\.partial\.entries\[1\] dropped/u)
  assert.match(warnings[0], /models\.entryDropped\.entries\[0\] dropped/u)
  assert.match(warnings[0], /roles\.review fell back to defaults/u)
  assert.match(warnings[0], /roles\.scout fell back to defaults/u)
  assert.ok(!warnings[0].includes('Mars/Olympus'), 'recovery notes never echo raw config values')
})

test('legacy models.<route>.routes[].candidates[] config migrates to entries on every read path', () => {
  const legacyModels = () => ({
    'deepseek-v4.1-flash': {
      timeZone: 'Asia/Shanghai',
      routes: [
        {
          name: 'weekday-peak',
          days: [1, 2, 3, 4, 5],
          windows: [['09:00', '12:00']],
          candidates: [
            { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-eco-1214' },
            { provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 900 },
          ],
        },
        { name: 'off-peak', candidates: [{ provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' }] },
      ],
    },
  })

  // 1) migrateLegacyModelEntry: every candidate inherits its route's days/windows and the
  // route name is dropped; the always-available candidate lands last, so order stays legal.
  const migratedEntry = migrateLegacyModelEntry(legacyModels()['deepseek-v4.1-flash'])
  assert.deepEqual(migratedEntry, {
    entries: [
      {
        provider: 'magpie',
        model: 'opendesign/deepseek-v4.1-flash-eco-1214',
        days: [1, 2, 3, 4, 5],
        windows: [['09:00', '12:00']],
      },
      {
        provider: 'agy',
        model: 'gemini-helium-high',
        totalTimeoutSec: 900,
        days: [1, 2, 3, 4, 5],
        windows: [['09:00', '12:00']],
      },
      { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' },
    ],
  })
  // Idempotent, and an already-migrated value is returned untouched.
  assert.deepEqual(migrateLegacyModelEntry(migratedEntry), migratedEntry)
  assert.deepEqual(migrateLegacyModelEntry({ entries: [{ provider: 'magpie', model: 'kept' }], routes: [{ candidates: [{ provider: 'magpie', model: 'ignored' }] }] }), {
    entries: [{ provider: 'magpie', model: 'kept' }],
  }, 'entries wins, the legacy routes key is only dropped')
  assert.deepEqual(
    migrateLegacyModelEntry({ routes: [{ candidates: ['nope', { provider: 'magpie', model: 'kept' }] }] }),
    { entries: ['nope', { provider: 'magpie', model: 'kept' }] },
    'a non-object legacy candidate is passed through untouched (no spread into 0,1,2… keys)',
  )
  assert.throws(
    () => normalizeEasyDevConfig({ models: { r: migrateLegacyModelEntry({ routes: [{ candidates: ['nope'] }] }) } }),
    /models\.r\.entries\[0\] must be an object/u,
    'the downstream validation reports the bad candidate as a non-object',
  )
  assert.deepEqual(migrateLegacyModelEntry({ timeZone: 'Asia/Shanghai' }), {}, 'the retired timeZone is dropped and the missing entries is left to validation')
  assert.deepEqual(
    migrateLegacyModelEntry({ timeZone: 'Asia/Shanghai', entries: [{ provider: 'magpie', model: 'kept' }] }),
    { entries: [{ provider: 'magpie', model: 'kept' }] },
    'a retired timeZone is dropped from an otherwise valid route too',
  )
  assert.equal(migrateLegacyModelEntry('nope'), 'nope', 'a non-object value is returned untouched')

  // 2) migrateLegacyConfig migrates the models block and the write path rejects legacy routes.
  const migrated = migrateLegacyConfig({ models: legacyModels() })
  assert.deepEqual(migrated.models['deepseek-v4.1-flash'], migratedEntry)
  assert.equal(Object.hasOwn(migrated.models['deepseek-v4.1-flash'], 'routes'), false)
  assert.deepEqual(migrateLegacyConfig(migrated).models, migrated.models, 'migration is idempotent')
  assert.deepEqual(
    normalizeEasyDevConfig(migrated).models['deepseek-v4.1-flash'].entries.map(entry => entry.model),
    ['opendesign/deepseek-v4.1-flash-eco-1214', 'gemini-helium-high', 'opencode-go/deepseek-v4.1-flash'],
  )
  assert.throws(
    () => normalizeEasyDevConfig({ models: legacyModels() }),
    /models\.deepseek-v4\.1-flash has unknown field/u,
    'the write path never accepts or migrates legacy route fields',
  )
  assert.throws(
    () => normalizeEasyDevConfig({ models: { r: { routes: legacyModels()['deepseek-v4.1-flash'].routes } } }),
    /models\.r has unknown field "routes"/u,
    'the write path rejects the legacy routes key on its own',
  )

  // 3) apply() reads a legacy config: migration runs before normalization, so a fully
  // valid legacy config loads without any recovery warning.
  const cleanWarnings = []
  const cleanServices = new Map()
  const cleanCtx = { get: k => cleanServices.get(k), provide: (k, v) => cleanServices.set(k, v), on() {}, logger: { warn: msg => cleanWarnings.push(msg) } }
  applyConfig(cleanCtx, {
    models: legacyModels(),
    roles: { dev: { provider: 'auto', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } },
  })
  const loaded = cleanServices.get('easydevConfig').get()
  assert.equal(loaded.models['deepseek-v4.1-flash'].entries.length, 3)
  assert.equal(loaded.roles.dev.provider, 'auto')
  assert.deepEqual(cleanWarnings, [])

  // 4) recoverConfigOnLoad (the apply() fallback once the migrated config is invalid):
  // bad entries / no always-available entry / order violation drop the route and warn,
  // and the auto role that referenced it falls back in phase 2.
  const warnings = []
  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, logger: { warn: msg => warnings.push(msg) } }
  applyConfig(ctx, {
    models: {
      migrated: legacyModels()['deepseek-v4.1-flash'],
      // A legacy route whose only candidate is bogus leaves no usable entry.
      brokenLegacy: { routes: [{ candidates: [{ provider: 'auto', model: 'x' }] }] },
      // A legacy route whose candidates are all time-windowed has no always-available entry.
      windowedOnly: { routes: [{ days: [1], candidates: [{ provider: 'magpie', model: 'm1' }] }] },
      // Legacy routes are always legal in order, so order violation needs a hand-edited mix.
      outOfOrder: {
        routes: [{ days: [1], candidates: [{ provider: 'magpie', model: 'peak' }] }],
        entries: [
          { provider: 'magpie', model: 'always' },
          { provider: 'magpie', model: 'night', windows: [['22:00', '02:00']] },
        ],
      },
    },
    roles: {
      dev: { provider: 'auto', model: 'migrated', reasoningEffort: 'high' },
      review: { provider: 'auto', model: 'brokenLegacy' },
      scout: { provider: 'auto', model: 'windowedOnly' },
      research: { provider: 'auto', model: 'outOfOrder' },
    },
  })
  const config = services.get('easydevConfig').get()
  assert.deepEqual(Object.keys(config.models), ['migrated'])
  assert.equal(config.models.migrated.entries.length, 3)
  assert.equal(config.roles.dev.provider, 'auto')
  assert.equal(config.roles.dev.model, 'migrated')
  assert.equal(config.roles.review.provider, DEFAULT_CONFIG.roles.review.provider)
  assert.equal(config.roles.scout.provider, DEFAULT_CONFIG.roles.scout.provider)
  assert.equal(config.roles.research.provider, DEFAULT_CONFIG.roles.research.provider)
  assert.equal(warnings.length, 1, 'recovery notes are aggregated into one warning')
  assert.match(warnings[0], /models\.brokenLegacy\.entries\[0\] dropped/u)
  assert.match(warnings[0], /models\.brokenLegacy dropped \(no usable entries\)/u)
  assert.match(warnings[0], /models\.windowedOnly dropped \(needs at least one always-available entry \(no days and no windows\)\)/u)
  assert.match(warnings[0], /models\.outOfOrder dropped \(always-available entries must come after every time-windowed entry\)/u)
  assert.match(warnings[0], /roles\.review fell back to defaults/u)
  assert.match(warnings[0], /roles\.scout fell back to defaults/u)
  assert.match(warnings[0], /roles\.research fell back to defaults/u)

  // 5) The Cordis `modelsNode` transform migrates too: that transform never goes
  // through `migrateLegacyConfig()`.
  const node = extra => ({
    _default: undefined,
    _volatile: false,
    _fields: {},
    default(v) { this._default = v; return this },
    volatile() { this._volatile = true; return this },
    min() { return this },
    max() { return this },
    ...extra,
  })
  const fakeSchema = {
    any: () => node({ _any: true }),
    object: fields => node({ _fields: fields }),
    const: v => node({ _const: v }),
    string: () => node({}),
    natural: () => node({}),
    union: list => node({ _union: list }),
    transform: (inner, callback, preserve) => node({ _inner: inner, _transform: callback, _preserve: preserve }),
  }
  const schema = buildCordisConfigSchema(fakeSchema, { warn: () => {} })
  const transformed = schema._inner._union[0]._fields.models._transform(legacyModels())
  assert.deepEqual(
    transformed['deepseek-v4.1-flash'].entries.map(entry => entry.model),
    ['opendesign/deepseek-v4.1-flash-eco-1214', 'gemini-helium-high', 'opencode-go/deepseek-v4.1-flash'],
  )
  assert.equal(Object.hasOwn(transformed['deepseek-v4.1-flash'], 'routes'), false)
})
