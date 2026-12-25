/**
 * DSH-Pure configuration schema and volatile runtime config service.
 *
 * Roles are validated per runner (`dsh_subagent` vs `pureagy`): the Cordis
 * schema applies the runner default and then runs the same `validateRoleConfig`
 * used at load time. `.volatile()` metadata lets in-place config edits never
 * dispose/re-mount the preset or drop active tool restrictions.
 */
import { createRequire } from 'node:module'
import { getService } from './ctx-service.js'
import { isPlainObject } from './lib/shared.js'

export const name = 'dsh-pure-config'
// Cordis inject declarations are service-key arrays; configEditor is read
// opportunistically via ctx.get() so config still loads without it.
export const inject = []

// Delegation roles exposed as tools (5) plus the review model profiles
// (designReview for `stage: "design"`, standaloneReview for a standalone review).
export const ROLES = Object.freeze(['scout', 'design', 'dev', 'review', 'research'])
export const CONFIG_ROLES = Object.freeze(['scout', 'design', 'designReview', 'dev', 'review', 'standaloneReview', 'research'])
export const PUREAGY_ELIGIBLE_ROLES = Object.freeze(['design', 'designReview', 'review', 'standaloneReview'])
// `delegate_review` stage -> configured model profile. Omitting the stage is a
// standalone review; `dev` stays the development/code review profile.
export const REVIEW_STAGE_ROLES = Object.freeze({ design: 'designReview', dev: 'review', standalone: 'standaloneReview' })
export const EFFORTS = Object.freeze(['inherit', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
// `off` was retired as an effort option; persisted configs carrying it are
// normalized to the default effort (see migrateLegacyRoleConfig), so the Cordis
// schema still accepts the legacy value before migration runs.
const LEGACY_EFFORTS = Object.freeze(['off'])
const SCHEMA_EFFORTS = Object.freeze([...EFFORTS, ...LEGACY_EFFORTS])
export const DEFAULT_ROLE_EFFORT = 'high'
// Per-parent-session in-flight shard cap shared by every delegated role
// (dev, review and all auxiliary roles). Config default + upper bound; the
// live value is read from `workflow.maxActiveShards` on every dispatch.
export const DEFAULT_MAX_ACTIVE_SHARDS = 6
// pureagy couples model and reasoning effort: the agy model slug carries its
// tier suffix (e.g. `-high`), so the only effort DSH-Pure forwards is "inherit".
const PUREAGY_EFFORT = 'inherit'
const ROLE_FIELDS = Object.freeze({
  dsh_subagent: Object.freeze(['runner', 'provider', 'model', 'reasoningEffort']),
  pureagy: Object.freeze(['runner', 'model', 'reasoningEffort', 'totalTimeoutSec']),
})
const WORKFLOW_FIELDS = Object.freeze(['defaultReviewRounds', 'defaultDesignRounds', 'maxActiveShards'])
const TOP_FIELDS = Object.freeze(['roles', 'workflow'])
const SAFE_MODEL_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+$/u

function assertOnlyKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`dsh-pure config ${label} has unknown field "${key}"`)
    }
  }
}

const ROLE_ALLOWED_RUNNERS = Object.freeze({
  scout: Object.freeze(['dsh_subagent']),
  design: Object.freeze(['pureagy', 'dsh_subagent']),
  designReview: Object.freeze(['pureagy', 'dsh_subagent']),
  dev: Object.freeze(['dsh_subagent']),
  review: Object.freeze(['pureagy', 'dsh_subagent']),
  standaloneReview: Object.freeze(['pureagy', 'dsh_subagent']),
  research: Object.freeze(['dsh_subagent']),
})

export const DEFAULT_CONFIG = Object.freeze({
  roles: Object.freeze({
    scout: Object.freeze({
      runner: 'dsh_subagent',
      provider: 'inherit',
      model: 'inherit',
      reasoningEffort: DEFAULT_ROLE_EFFORT,
    }),
    design: Object.freeze({
      runner: 'pureagy',
      model: '',
      reasoningEffort: PUREAGY_EFFORT,
      totalTimeoutSec: 1200,
    }),
    designReview: Object.freeze({
      runner: 'pureagy',
      model: '',
      reasoningEffort: PUREAGY_EFFORT,
      totalTimeoutSec: 1200,
    }),
    dev: Object.freeze({
      runner: 'dsh_subagent',
      provider: 'inherit',
      model: 'inherit',
      reasoningEffort: DEFAULT_ROLE_EFFORT,
    }),
    review: Object.freeze({
      runner: 'pureagy',
      model: '',
      reasoningEffort: PUREAGY_EFFORT,
      totalTimeoutSec: 1200,
    }),
    standaloneReview: Object.freeze({
      runner: 'pureagy',
      model: '',
      reasoningEffort: PUREAGY_EFFORT,
      totalTimeoutSec: 1200,
    }),
    research: Object.freeze({
      runner: 'dsh_subagent',
      provider: 'inherit',
      model: 'inherit',
      reasoningEffort: DEFAULT_ROLE_EFFORT,
    }),
  }),
  workflow: Object.freeze({
    defaultReviewRounds: 2,
    defaultDesignRounds: 2,
    maxActiveShards: DEFAULT_MAX_ACTIVE_SHARDS,
  }),
})

function validateSafeString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw new TypeError(`dsh-pure config ${label} must be a string`)
  }
  if (value.includes('\0')) {
    throw new TypeError(`dsh-pure config ${label} must not contain NUL`)
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new TypeError(`dsh-pure config ${label} must be a non-empty string`)
  }
  return value.trim()
}

function validateEffort(value, label, allowedEfforts = EFFORTS) {
  const effort = validateSafeString(value ?? DEFAULT_ROLE_EFFORT, label)
  if (!allowedEfforts.includes(effort)) {
    throw new TypeError(`dsh-pure config ${label} must be one of: ${allowedEfforts.join(', ')}`)
  }
  return effort
}

export function validateRoleConfig(role, raw) {
  if (!CONFIG_ROLES.includes(role)) {
    throw new TypeError(`dsh-pure config unknown role: ${String(role)}`)
  }
  if (raw !== undefined && !isPlainObject(raw)) {
    throw new TypeError(`dsh-pure config roles.${role} must be an object`)
  }
  const merged = raw === undefined ? DEFAULT_CONFIG.roles[role] : raw
  const runner = validateSafeString(merged.runner ?? DEFAULT_CONFIG.roles[role].runner, `roles.${role}.runner`)
  const allowed = ROLE_ALLOWED_RUNNERS[role]
  if (!allowed.includes(runner)) {
    throw new TypeError(`dsh-pure config roles.${role}.runner "${runner}" is not allowed (allowed: ${allowed.join(', ')})`)
  }
  if (runner === 'dsh_subagent') {
    if (Object.hasOwn(merged, 'totalTimeoutSec') && merged.totalTimeoutSec !== undefined) {
      throw new TypeError(`dsh-pure config roles.${role} with runner "dsh_subagent" must not specify totalTimeoutSec`)
    }
    assertOnlyKeys(merged, ROLE_FIELDS.dsh_subagent, `roles.${role}`)
    const provider = validateSafeString(merged.provider ?? 'inherit', `roles.${role}.provider`)
    const model = validateSafeString(merged.model ?? 'inherit', `roles.${role}.model`)
    const reasoningEffort = validateEffort(merged.reasoningEffort ?? DEFAULT_ROLE_EFFORT, `roles.${role}.reasoningEffort`, EFFORTS)
    return Object.freeze({ runner, provider, model, reasoningEffort })
  }
  // runner === 'pureagy': MUST NOT carry DSH provider field
  if (Object.hasOwn(merged, 'provider') && merged.provider !== undefined) {
    throw new TypeError(`dsh-pure config roles.${role} with runner "pureagy" must not specify DSH provider`)
  }
  assertOnlyKeys(merged, ROLE_FIELDS.pureagy, `roles.${role}`)
  const model = validateSafeString(merged.model ?? '', `roles.${role}.model`, { allowEmpty: true })
  if (model.startsWith('-')) {
    throw new TypeError(`dsh-pure config roles.${role}.model must not start with "-"`)
  }
  if (model && !SAFE_MODEL_RE.test(model)) {
    throw new TypeError(`dsh-pure config roles.${role}.model must not contain whitespace or control characters`)
  }
  const rawEffort = merged.reasoningEffort ?? PUREAGY_EFFORT
  if (rawEffort !== PUREAGY_EFFORT) {
    throw new TypeError(`dsh-pure config roles.${role}.reasoningEffort must be "${PUREAGY_EFFORT}" for the pureagy runner`)
  }
  const reasoningEffort = PUREAGY_EFFORT
  const totalTimeoutSec = merged.totalTimeoutSec ?? 1200
  if (!Number.isInteger(totalTimeoutSec) || totalTimeoutSec < 30 || totalTimeoutSec > 7200) {
    throw new TypeError(`dsh-pure config roles.${role}.totalTimeoutSec must be an integer in 30..7200`)
  }
  return Object.freeze({ runner, model, reasoningEffort, totalTimeoutSec })
}

export function normalizePureConfig(raw = {}) {
  if (!isPlainObject(raw)) {
    throw new TypeError('dsh-pure config must be an object')
  }
  const input = raw
  for (const key of Object.keys(input)) {
    if (!TOP_FIELDS.includes(key)) {
      throw new TypeError(`dsh-pure config has unknown top-level field "${key}"`)
    }
  }
  if (input.roles !== undefined && !isPlainObject(input.roles)) {
    throw new TypeError('dsh-pure config roles must be an object')
  }
  if (input.workflow !== undefined && !isPlainObject(input.workflow)) {
    throw new TypeError('dsh-pure config workflow must be an object')
  }
  const rolesInput = input.roles ?? {}
  const workflowInput = input.workflow ?? {}
  for (const key of Object.keys(rolesInput)) {
    if (!CONFIG_ROLES.includes(key)) throw new TypeError(`dsh-pure config roles has unknown role "${key}"`)
  }
  assertOnlyKeys(workflowInput, WORKFLOW_FIELDS, 'workflow')

  const roles = {}
  for (const role of CONFIG_ROLES) {
    roles[role] = validateRoleConfig(role, rolesInput[role])
  }

  const defaultReviewRounds = workflowInput.defaultReviewRounds ?? DEFAULT_CONFIG.workflow.defaultReviewRounds
  const defaultDesignRounds = workflowInput.defaultDesignRounds ?? DEFAULT_CONFIG.workflow.defaultDesignRounds
  if (!Number.isInteger(defaultReviewRounds) || defaultReviewRounds < 1 || defaultReviewRounds > 20) {
    throw new TypeError('dsh-pure config workflow.defaultReviewRounds must be an integer in 1..20')
  }
  if (!Number.isInteger(defaultDesignRounds) || defaultDesignRounds < 1 || defaultDesignRounds > 20) {
    throw new TypeError('dsh-pure config workflow.defaultDesignRounds must be an integer in 1..20')
  }
  const maxActiveShards = workflowInput.maxActiveShards ?? DEFAULT_CONFIG.workflow.maxActiveShards
  if (!Number.isInteger(maxActiveShards) || maxActiveShards < 1 || maxActiveShards > 20) {
    throw new TypeError('dsh-pure config workflow.maxActiveShards must be an integer in 1..20')
  }

  return Object.freeze({
    roles: Object.freeze(roles),
    workflow: Object.freeze({ defaultReviewRounds, defaultDesignRounds, maxActiveShards }),
  })
}

/**
 * Migrate one legacy persisted role config so upgrades do not fail startup:
 *  - legacy DSH `provider` field on pureagy roles -> dropped
 *  - pureagy reasoning effort is pinned to "inherit" (model slug carries the tier)
 * Shared by load-time `migrateLegacyConfig()` and the Cordis Config schema
 * transform, which runs before `apply()` can normalize anything.
 */
export function migrateLegacyRoleConfig(rc, role) {
  if (!isPlainObject(rc)) return rc
  const runner = rc.runner ?? DEFAULT_CONFIG.roles[role]?.runner
  if (runner !== 'pureagy') {
    // Retired `off` effort on DSH roles falls back to the role default effort.
    if (rc.reasoningEffort === 'off') return { ...rc, reasoningEffort: DEFAULT_ROLE_EFFORT }
    return rc
  }
  const next = { ...rc }
  if (Object.hasOwn(next, 'provider')) delete next.provider
  next.reasoningEffort = PUREAGY_EFFORT
  return next
}

/**
 * Normalize legacy persisted config values so upgrades do not fail plugin startup.
 * The retired `budgets` block is dropped even when it is the only key present.
 */
export function migrateLegacyConfig(raw) {
  if (!isPlainObject(raw)) return raw
  const next = { ...raw }
  delete next.budgets
  if (isPlainObject(raw.roles)) {
    const roles = {}
    for (const [role, rc] of Object.entries(raw.roles)) {
      roles[role] = migrateLegacyRoleConfig(rc, role)
    }
    next.roles = roles
  }
  return next
}

/**
 * Build a Cordis/Schemastery runner-validated schema with `.volatile()`
 * so Host config edits update in-place without tearing down tool restrictions.
 */
export function buildCordisConfigSchema(Schema) {
  if (!Schema || typeof Schema.object !== 'function') return null
  const markVolatile = node => (typeof node?.volatile === 'function' ? node.volatile() : node)
  const def = (node, value) => (typeof node?.default === 'function' ? node.default(value) : node)
  // DSH/Comsmokit forbids nesting a volatile field inside an enclosing volatile
  // schema. Marking the whole validated config as one root volatile reference
  // is both legal and exactly what the config service needs: Loader commits a
  // volatile-only edit in place via updateVolatile() rather than restarting the
  // plugin, so active tool restrictions are retained.
  // `dsh_subagent`-only roles need the same transform as the flexible roles: the
  // legacy `off` effort must be migrated and validated in the Schemastery stage,
  // not only in `apply()`/`migrateLegacyConfig()`.
  const dshRoleSchema = role => {
    const base = Schema.object({
      runner: def(Schema.const('dsh_subagent'), 'dsh_subagent'),
      provider: Schema.string().default('inherit'),
      model: Schema.string().default('inherit'),
      reasoningEffort: Schema.union(SCHEMA_EFFORTS).default(DEFAULT_CONFIG.roles[role].reasoningEffort),
    })
    const validated = typeof Schema.transform === 'function'
      ? Schema.transform(base, value => validateRoleConfig(role, migrateLegacyRoleConfig(value, role)))
      : base
    return def(validated, { ...DEFAULT_CONFIG.roles[role] })
  }
  const roleSchema = role => {
    const allowed = ROLE_ALLOWED_RUNNERS[role]
    if (!allowed.includes('pureagy')) return dshRoleSchema(role)
    // A discriminated union of full branch objects merged defaults from the
    // wrong branch when only a leaf field (e.g. `model`) was supplied:
    // `{runner:"pureagy", provider:"inherit", ...}` (invalid for pureagy).
    // Validate the flat role after the runner default, then let the same
    // validator fill runner-appropriate defaults and reject unknown/mixed keys.
    const base = Schema.object({
      runner: Schema.union(allowed).default(DEFAULT_CONFIG.roles[role].runner),
      provider: Schema.string(),
      model: Schema.string(),
      reasoningEffort: Schema.union(SCHEMA_EFFORTS),
      totalTimeoutSec: Schema.natural().min(30).max(7200),
    })
    const validated = typeof Schema.transform === 'function'
      ? Schema.transform(base, value => validateRoleConfig(role, migrateLegacyRoleConfig(value, role)))
      : base
    return def(validated, { ...DEFAULT_CONFIG.roles[role] })
  }
  // The root object schema stays non-strict: Schemastery keeps unknown top-level
  // keys (`merge(result, data)`), so a legacy persisted `budgets` block reaches
  // `apply()` and is stripped by `readHostConfig()` migration.
  return markVolatile(def(Schema.object({
    roles: def(Schema.object(Object.fromEntries(CONFIG_ROLES.map(role => [role, roleSchema(role)]))), {}),
    workflow: def(Schema.object({
      defaultReviewRounds: Schema.natural().min(1).max(20).default(2),
      defaultDesignRounds: Schema.natural().min(1).max(20).default(2),
      maxActiveShards: Schema.natural().min(1).max(20).default(DEFAULT_MAX_ACTIVE_SHARDS),
    }), { ...DEFAULT_CONFIG.workflow }),
  }), {}))
}

/**
 * Export Cordis/Schemastery `Config` schema with `.volatile()` when a Schemastery
 * module is resolvable in the DSH host runtime; remains `null` in zero-dep unit tests.
 * Resolution failure is reported (never silently swallowed) so Phase 0 can detect it.
 */
let _cordisConfigSchema = null
let _cordisConfigError = null
try {
  const req = createRequire(import.meta.url)
  let mod = null
  let lastError = null
  for (const spec of ['@deepseek-ai/schemastery', 'schemastery']) {
    try {
      mod = req(spec)
      break
    } catch (error) {
      lastError = error
    }
  }
  if (mod) {
    const Schema = mod?.default ?? mod?.Schema ?? mod
    _cordisConfigSchema = buildCordisConfigSchema(Schema)
    if (!_cordisConfigSchema) _cordisConfigError = 'schemastery module did not expose Schema.object'
  } else {
    _cordisConfigError = lastError instanceof Error ? lastError.message : 'schemastery module is not resolvable'
  }
} catch (error) {
  _cordisConfigSchema = null
  _cordisConfigError = error instanceof Error ? error.message : String(error)
}
if (_cordisConfigSchema === null && _cordisConfigError) {
  try {
    console.warn(`[dsh-pure] Config schema export disabled (volatile metadata unavailable): ${_cordisConfigError}`)
  } catch { /* console may be unavailable */ }
}
export const Config = _cordisConfigSchema

/**
 * Cordis plugin entry: exposes `ctx.pureConfig` with volatile in-place updates
 * and optional `configEditor.edit()` persistence.
 */
export function apply(ctx, config = {}) {
  // With the exported root-volatile Config schema, Cordis passes a stable
  // Volatile ref; legacy callers/tests pass a plain object.
  const readHostConfig = () => {
    const raw = config && typeof config.get === 'function' ? config.get() : config
    return normalizePureConfig(migrateLegacyConfig(raw))
  }
  let current = readHostConfig()
  let lastPersisted = false
  let updateQueue = Promise.resolve()
  const listeners = new Set()
  const enqueue = task => {
    const run = updateQueue.then(task, task)
    updateQueue = run.catch(() => {})
    return run
  }
  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(current) } catch { /* listener error must not break update */ }
    }
  }
  const sameConfig = (a, b) => {
    try { return JSON.stringify(a) === JSON.stringify(b) } catch { return a === b }
  }
  const applyConfig = next => {
    if (sameConfig(current, next)) return false
    current = next
    notify()
    return true
  }

  const service = {
    get lastPersisted() {
      return lastPersisted
    },
    get() {
      return current
    },
    getRole(role) {
      if (!CONFIG_ROLES.includes(role)) throw new TypeError(`Unknown DSH-Pure role: ${String(role)}`)
      return current.roles[role]
    },
    async updateWithMeta(nextRaw, { persist = true, entryId = 'pure-config' } = {}) {
      return enqueue(async () => {
        // Writes are strict: migration belongs to the read/hot-reload paths, so a
        // caller sending retired fields (e.g. `budgets`) is rejected, not rewritten.
        const validated = normalizePureConfig(nextRaw)
        let persisted = false
        if (persist) {
          const editor = getService(ctx, 'configEditor')
          if (editor && typeof editor.edit === 'function') {
            // DSH 0.3.0-rc.5 `ConfigEditor.edit(entry, change)` takes the Loader
            // entry and a derive callback. Retain the (id, config) shim only for
            // lightweight unit-test/embedder fakes.
            if (typeof editor.entries === 'function') {
              const entries = editor.entries()
              const entry = Array.isArray(entries)
                ? entries.find(item => item?.options?.id === entryId)
                : undefined
              if (!entry) {
                throw new Error(`configEditor cannot locate Loader entry "${entryId}" to persist config`)
              }
              await editor.edit(entry, () => validated)
            } else {
              await editor.edit(entryId, validated)
            }
            persisted = true
          }
        }
        lastPersisted = persisted
        // A configEditor.edit() of a root-volatile config synchronously emits
        // loader/volatile-update, which queues a host-config re-read behind
        // this task. Apply the normalized value here; that queued read then
        // sees an equal value and suppresses the duplicate notify().
        applyConfig(validated)
        return { config: current, persisted }
      })
    },
    async update(nextRaw, opts) {
      const { config: updated } = await service.updateWithMeta(nextRaw, opts)
      return updated
    },
    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('pureConfig', service)
  } else {
    ctx.pureConfig = service
  }

  // DSH 0.3.0-rc.5 Loader commits volatile-only edits in place and emits
  // `loader/volatile-update`; re-read the stable ref so listeners observe the
  // new config without the plugin being torn down (active restrictions stay).
  // Serialize that re-read through updateQueue so it cannot interleave with an
  // in-flight updateWithMeta(), and so a save's own loader event does not
  // produce a second notify().
  ctx.on?.('loader/volatile-update', () => {
    enqueue(async () => {
      try {
        applyConfig(readHostConfig())
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure config rejected volatile config update: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).catch(() => {})
  })

  // Support legacy/embedder config hot-reload events if emitted by host.
  // Queued on the same serial chain so an in-flight save() cannot overwrite a newer host update.
  let pendingExternal = null
  const drainExternal = () => {
    if (pendingExternal === null) return
    const next = pendingExternal
    pendingExternal = null
    try {
      applyConfig(normalizePureConfig(migrateLegacyConfig(next)))
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure config rejected volatile update: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  ctx.on?.('config/update', next => {
    pendingExternal = next
    enqueue(drainExternal).catch(() => {})
  })
}
