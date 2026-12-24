import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CONFIG,
  normalizePureConfig,
  validateRoleConfig,
  buildCordisConfigSchema,
  migrateLegacyConfig,
  migrateLegacyRoleConfig,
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


test('config rejects unknown fields, unknown roles, and typo keys instead of silently dropping them', () => {
  assert.throws(() => normalizePureConfig({ ...DEFAULT_CONFIG, extra: 1 }), /unknown top-level field "extra"/)
  assert.throws(() => normalizePureConfig({ ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles, developer: DEFAULT_CONFIG.roles.dev } }), /unknown role "developer"/)
  assert.throws(() => normalizePureConfig({ ...DEFAULT_CONFIG, workflow: { ...DEFAULT_CONFIG.workflow, reviewRounds: 3 } }), /unknown field "reviewRounds"/)
  assert.throws(() => validateRoleConfig('dev', { runner: 'dsh_subagent', maxSteps: 1 }), /unknown field "maxSteps"/)
  assert.throws(() => validateRoleConfig('dev', { runner: 'dsh_subagent', model: 'm', reasoningEffort: 'high', provider: 'p', totalTimeoutSec: 10 }), /must not specify totalTimeoutSec/)
  assert.throws(() => validateRoleConfig('design', { runner: 'easyagy', model: 'gemini-helium-high', reasoningEffort: 'low' }), /conflicts with reasoningEffort/)
  assert.throws(() => validateRoleConfig('design', { runner: 'easyagy', model: 'bad model', reasoningEffort: 'medium' }), /whitespace or control/)
  assert.throws(() => validateRoleConfig('design', { runner: 'easyagy', model: 'ok', reasoningEffort: 'off' }), /must be one of/)
})

test('migrateLegacyConfig normalizes old easyagy effort/provider/tier configs on load', async () => {
  const legacy = {
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { runner: 'easyagy', provider: 'old', model: 'gemini-helium-high', reasoningEffort: 'minimal', totalTimeoutSec: 1200 },
      review: { runner: 'easyagy', model: 'gemini-4-neon-high', reasoningEffort: 'off', totalTimeoutSec: 1200 },
    },
  }
  const migrated = migrateLegacyConfig(legacy)
  assert.equal(Object.hasOwn(migrated.roles.design, 'provider'), false)
  assert.equal(migrated.roles.design.reasoningEffort, 'high')
  assert.equal(migrated.roles.review.reasoningEffort, 'high')

  const services = new Map()
  const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, logger: { warn() {} } }
  applyConfig(ctx, legacy)
  assert.equal(services.get('pureConfig').getRole('review').reasoningEffort, 'high')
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
  for (const role of ['scout', 'design', 'dev', 'review', 'research']) {
    const roleNode = schema._fields.roles._fields[role]
    assert.ok(roleNode._default && typeof roleNode._default.runner === 'string', `role ${role} needs a default object`)
  }
  // A partial easyagy-eligible role must resolve to the runner-correct shape
  // (no provider default leaking from the easyagy|dsh_subagent union).
  const designNode = schema._fields.roles._fields.design
  assert.equal(typeof designNode._transform, 'function')
  const easy = designNode._transform({ runner: 'easyagy', model: 'x' })
  assert.equal(easy.runner, 'easyagy')
  assert.equal(Object.hasOwn(easy, 'provider'), false)
  assert.equal(easy.model, 'x')
  assert.equal(easy.totalTimeoutSec, 1200)
  const dsh = designNode._transform({ runner: 'dsh_subagent' })
  assert.equal(dsh.provider, 'inherit')
  assert.equal(dsh.model, 'inherit')
  assert.equal(Object.hasOwn(dsh, 'totalTimeoutSec'), false)
  // Legacy easyagy role fields must be migrated before validateRoleConfig:
  // the Loader resolves Config before apply() can call migrateLegacyConfig().
  const legacy = designNode._transform({
    runner: 'easyagy',
    provider: 'legacy-provider',
    model: 'gemini-helium-high',
    reasoningEffort: 'minimal',
    totalTimeoutSec: 1200,
  })
  assert.equal(legacy.runner, 'easyagy')
  assert.equal(Object.hasOwn(legacy, 'provider'), false)
  assert.equal(legacy.model, 'gemini-helium-high')
  assert.equal(legacy.reasoningEffort, 'high')
  assert.equal(legacy.totalTimeoutSec, 1200)
  assert.equal(
    migrateLegacyRoleConfig({ runner: 'easyagy', provider: 'old', reasoningEffort: 'off', model: 'm-low' }).reasoningEffort,
    'low',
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
  }
  assert.equal(typeof onVolatile, 'function')
  onVolatile([[]])
  // Host volatile updates are serialized through the same queue as saves, so
  // the listener observes the new value on the next microtask turn.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(svc.get().workflow.defaultDesignRounds, 5)
  assert.equal(svc.get().workflow.defaultReviewRounds, 6)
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
  for (const service of ['pureStateStore', 'pureService', 'pureLivenessGovernor', 'pureRoleDelegation']) {
    assert.match(yaml, new RegExp(`${service}: true`), `preset group must isolate ${service}`)
  }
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
    '../plugin/liveness-governor.js',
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
