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
    throw new TypeError(`dsh-pure config roles.${role}.runner ${summarizeInvalidFieldValue(runner)} is not allowed (allowed: ${allowed.join(', ')})`)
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
  const fallbackRunner = Object.hasOwn(DEFAULT_CONFIG.roles, role) ? DEFAULT_CONFIG.roles[role].runner : undefined
  const rawRunner = rc.runner ?? fallbackRunner
  const runner = typeof rawRunner === 'string' ? rawRunner.trim() || fallbackRunner : rawRunner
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
      Object.defineProperty(roles, role, {
        value: migrateLegacyRoleConfig(rc, role),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    next.roles = roles
  }
  return next
}

/**
 * Best-effort load-time fallback when a persisted host config fails strict
 * validation (e.g. an unknown/retired field left over from an upgrade).
 * Preserves every valid known role/workflow setting and falls back to defaults
 * only for invalid fields. Never used on write paths.
 */
const ALL_KNOWN_ROLE_FIELDS = new Set([...ROLE_FIELDS.dsh_subagent, ...ROLE_FIELDS.pureagy])

/**
 * Strip only fields unknown to every runner (e.g. retired upgrade keys like
 * `maxSteps`) while keeping known cross-runner fields (like `totalTimeoutSec`
 * on `dsh_subagent`) intact so strict runner validation still sees them.
 */
function stripUnknownRoleFields(rc, onStripped = null) {
  if (!isPlainObject(rc)) return rc
  const cleaned = {}
  const dropped = []
  for (const [k, v] of Object.entries(rc)) {
    if (ALL_KNOWN_ROLE_FIELDS.has(k)) cleaned[k] = v
    else dropped.push(k)
  }
  if (dropped.length > 0) onStripped?.(dropped)
  return cleaned
}

function recoverRoleConfigOnLoad(role, rawRole, onDropped = null) {
  if (!isPlainObject(rawRole)) return DEFAULT_CONFIG.roles[role]
  try {
    return validateRoleConfig(role, rawRole)
  } catch {
    // Read each needed own property once so a throwing getter cannot escape
    // load-time recovery; unreadable fields are treated as absent.
    const safeRole = {}
    const unreadable = new Set()
    for (const field of ALL_KNOWN_ROLE_FIELDS) {
      try {
        if (Object.hasOwn(rawRole, field)) safeRole[field] = rawRole[field]
      } catch {
        unreadable.add(field)
      }
    }
    for (const field of unreadable) onDropped?.(role, field, undefined)
    const rawRunner = safeRole.runner
    // Treat absent, null, or blank runner as unspecified so valid provider/model
    // settings on the role survive instead of being wiped to defaults.
    const hasExplicitRunner = !unreadable.has('runner')
      && Object.hasOwn(safeRole, 'runner')
      && rawRunner !== undefined
      && rawRunner !== null
      && (typeof rawRunner !== 'string' || rawRunner.trim().length > 0)
    const trimmedRunner = typeof rawRunner === 'string' ? rawRunner.trim() : ''
    // If an explicit runner is disallowed for this role (e.g. `pureagy` on `dev`),
    // reset the whole role to defaults rather than copying mismatched runner fields
    // (such as a pureagy model slug) onto the default runner.
    if (hasExplicitRunner && !ROLE_ALLOWED_RUNNERS[role].includes(trimmedRunner)) {
      onDropped?.(role, 'runner', rawRunner)
      return DEFAULT_CONFIG.roles[role]
    }
    const runner = hasExplicitRunner ? trimmedRunner : DEFAULT_CONFIG.roles[role].runner
    const allowedFields = ROLE_FIELDS[runner]
    // Per-field recovery: retain every valid known field and drop only invalid ones
    // so a single bad field (e.g. a retired effort value) never wipes valid model/timeout settings.
    const candidate = { runner }
    for (const field of allowedFields) {
      if (field === 'runner' || unreadable.has(field) || !Object.hasOwn(safeRole, field) || safeRole[field] === undefined) continue
      const probe = { ...candidate, [field]: safeRole[field] }
      try {
        validateRoleConfig(role, probe)
        candidate[field] = safeRole[field]
      } catch { onDropped?.(role, field, safeRole[field]) }
    }
    for (const field of Object.keys(safeRole)) {
      if (!allowedFields.includes(field) && safeRole[field] !== undefined) onDropped?.(role, field, safeRole[field])
    }
    return validateRoleConfig(role, candidate)
  }
}

function recoverWorkflowOnLoad(rawWorkflow) {
  const wf = isPlainObject(rawWorkflow) ? rawWorkflow : {}
  const pickInt = (val, min, max, fallback) => (Number.isInteger(val) && val >= min && val <= max ? val : fallback)
  return Object.freeze({
    defaultReviewRounds: pickInt(wf.defaultReviewRounds, 1, 20, DEFAULT_CONFIG.workflow.defaultReviewRounds),
    defaultDesignRounds: pickInt(wf.defaultDesignRounds, 1, 20, DEFAULT_CONFIG.workflow.defaultDesignRounds),
    maxActiveShards: pickInt(wf.maxActiveShards, 1, 20, DEFAULT_CONFIG.workflow.maxActiveShards),
  })
}

function recoverConfigOnLoad(raw, onDropped = null) {
  let migrated = raw
  try {
    migrated = migrateLegacyConfig(raw)
  } catch { /* migration reads getters too; the per-field reads below are getter-safe */ }
  if (!isPlainObject(migrated)) return DEFAULT_CONFIG
  const safeGet = (target, key) => {
    try {
      return target[key]
    } catch {
      return undefined
    }
  }
  const roles = {}
  const rawRolesValue = safeGet(migrated, 'roles')
  const rawRoles = isPlainObject(rawRolesValue) ? rawRolesValue : {}
  for (const role of CONFIG_ROLES) {
    roles[role] = recoverRoleConfigOnLoad(role, safeGet(rawRoles, role), onDropped)
  }
  const workflow = recoverWorkflowOnLoad(safeGet(migrated, 'workflow'))
  return Object.freeze({ roles: Object.freeze(roles), workflow })
}

const summarizeInvalidFieldValue = value => {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string') return `string(length=${value.length})`
  if (type === 'number' || type === 'boolean') return String(value)
  return type
}

const defaultLoaderWarn = message => {
  try {
    console.warn(`[dsh-pure] Config loader recovery: ${message}`)
  } catch { /* console may be unavailable */ }
}

/**
 * Build a Cordis/Schemastery runner-validated schema with `.volatile()`
 * so Host config edits update in-place without tearing down tool restrictions.
 *
 * Every `Schema.transform` node resolves its inner schema with `Schema.any()`
 * when available: Schemastery resolves the inner schema *before* calling the
 * transform callback, so an inner `Schema.object` would throw on a legacy or
 * hand-edited non-object value (`roles.dev = "inherit"`, `workflow = "default"`)
 * and block plugin startup before the load-time recovery can run. `preserve: true`
 * keeps the callback single-invocation (Schemastery otherwise calls it twice,
 * once with the resolved value and once with the raw one, duplicating warnings).
 * Write paths (`normalizePureConfig` / `updateWithMeta`) remain strictly validated.
 */
export function buildCordisConfigSchema(Schema, { warn = defaultLoaderWarn } = {}) {
  if (!Schema || typeof Schema.object !== 'function') return null
  const markVolatile = node => (typeof node?.volatile === 'function' ? node.volatile() : node)
  const def = (node, value) => (typeof node?.default === 'function' ? node.default(value) : node)
  const hasTransform = typeof Schema.transform === 'function'
  const looseLeaf = fallback => (hasTransform && typeof Schema.any === 'function' ? Schema.any() : fallback)
  const resolveRoleInLoader = (role, value) => {
    let cleaned
    try {
      const migrated = migrateLegacyRoleConfig(value, role)
      cleaned = stripUnknownRoleFields(migrated, dropped => {
        warn(`roles.${role} ignored unknown field(s): ${dropped.join(', ')}`)
      })
    } catch {
      // A throwing property accessor on a programmatic config object must not abort
      // the loader transform; reset this role to defaults and report it.
      warn(`roles.${role} could not be read (throwing property accessor); reset to defaults`)
      return DEFAULT_CONFIG.roles[role]
    }
    try {
      return validateRoleConfig(role, cleaned)
    } catch (error) {
      warn(`roles.${role} fell back after validation error: ${error instanceof Error ? error.message : String(error)}`)
      return recoverRoleConfigOnLoad(role, cleaned)
    }
  }
  const resolveWorkflowInLoader = value => {
    if (!isPlainObject(value)) {
      warn('workflow was not an object; reset to defaults')
      return DEFAULT_CONFIG.workflow
    }
    const dropped = Object.keys(value).filter(k => !WORKFLOW_FIELDS.includes(k))
    if (dropped.length > 0) {
      warn(`workflow ignored unknown field(s): ${dropped.join(', ')}`)
    }
    const safeValue = {}
    const unreadable = new Set()
    for (const field of WORKFLOW_FIELDS) {
      try {
        if (Object.hasOwn(value, field)) safeValue[field] = value[field]
      } catch {
        unreadable.add(field)
      }
    }
    const recovered = recoverWorkflowOnLoad(safeValue)
    for (const field of WORKFLOW_FIELDS) {
      if (unreadable.has(field)) {
        warn(`workflow.${field} getter threw; reset to ${recovered[field]}`)
        continue
      }
      const fieldValue = safeValue[field]
      if (fieldValue !== undefined && fieldValue !== recovered[field]) {
        warn(`workflow.${field} had invalid value ${summarizeInvalidFieldValue(fieldValue)}; reset to ${recovered[field]}`)
      }
    }
    return recovered
  }
  // DSH/Comsmokit forbids nesting a volatile field inside an enclosing volatile
  // schema. Marking the whole validated config as one root volatile reference
  // is both legal and exactly what the config service needs: Loader commits a
  // volatile-only edit in place via updateVolatile() rather than restarting the
  // plugin, so active tool restrictions are retained.
  // The field-level defaults below only take effect on the degraded path where
  // `Schema.any` / `Schema.transform` are unavailable. With them, the transform inner
  // is `Schema.any()`, so the authoritative defaults live in `validateRoleConfig` /
  // `recoverWorkflowOnLoad` — keep both in sync when adding a field.
  const dshRoleSchema = role => {
    const base = Schema.object({
      runner: def(looseLeaf(Schema.const('dsh_subagent')), 'dsh_subagent'),
      provider: def(looseLeaf(Schema.string()), 'inherit'),
      model: def(looseLeaf(Schema.string()), 'inherit'),
      reasoningEffort: def(looseLeaf(Schema.union(SCHEMA_EFFORTS)), DEFAULT_CONFIG.roles[role].reasoningEffort),
    })
    const validated = hasTransform
      ? Schema.transform(looseLeaf(base), value => resolveRoleInLoader(role, value), true)
      : base
    return def(validated, { ...DEFAULT_CONFIG.roles[role] })
  }
  const roleSchema = role => {
    const allowed = ROLE_ALLOWED_RUNNERS[role]
    if (!allowed.includes('pureagy')) return dshRoleSchema(role)
    const base = Schema.object({
      runner: def(looseLeaf(Schema.union(allowed)), DEFAULT_CONFIG.roles[role].runner),
      provider: looseLeaf(Schema.string()),
      model: looseLeaf(Schema.string()),
      reasoningEffort: looseLeaf(Schema.union(SCHEMA_EFFORTS)),
      totalTimeoutSec: looseLeaf(Schema.natural().min(30).max(7200)),
    })
    const validated = hasTransform
      ? Schema.transform(looseLeaf(base), value => resolveRoleInLoader(role, value), true)
      : base
    return def(validated, { ...DEFAULT_CONFIG.roles[role] })
  }
  const workflowBase = Schema.object({
    defaultReviewRounds: def(looseLeaf(Schema.natural().min(1).max(20)), 2),
    defaultDesignRounds: def(looseLeaf(Schema.natural().min(1).max(20)), 2),
    maxActiveShards: def(looseLeaf(Schema.natural().min(1).max(20)), DEFAULT_MAX_ACTIVE_SHARDS),
  })
  const workflowNode = hasTransform
    ? Schema.transform(looseLeaf(workflowBase), value => resolveWorkflowInLoader(value), true)
    : workflowBase
  const rolesBase = Schema.object(Object.fromEntries(CONFIG_ROLES.map(role => [role, roleSchema(role)])))
  // A non-object `roles` container (legacy or hand-edited config) must not fail Loader
  // validation either: the union lets it through untouched so `apply()` reports and
  // recovers it, while a plain object still resolves every role through its own schema.
  const rolesNode = typeof Schema.any === 'function' ? Schema.union([rolesBase, Schema.any()]) : rolesBase
  // The root object schema stays non-strict: Schemastery keeps unknown top-level
  // keys (`merge(result, data)`), so a legacy persisted `budgets` block reaches
  // `apply()` and is stripped by `readHostConfig()` migration.
  return markVolatile(def(Schema.object({
    roles: def(rolesNode, {}),
    workflow: def(workflowNode, { ...DEFAULT_CONFIG.workflow }),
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
  const resolveHostConfig = (raw, label) => {
    try {
      return normalizePureConfig(migrateLegacyConfig(raw))
    } catch (error) {
      const dropped = []
      const recovered = recoverConfigOnLoad(raw, (role, field, value) => {
        dropped.push(`roles.${role}.${field}=${summarizeInvalidFieldValue(value)}`)
      })
      const droppedNote = dropped.length > 0 ? `; dropped invalid field(s): ${dropped.join(', ')}` : ''
      ctx.logger?.warn?.(`dsh-pure config ${label} fell back after validation error: ${error instanceof Error ? error.message : String(error)}${droppedNote}`)
      return recovered
    }
  }
  const readHostConfig = (label = 'reload') => {
    const raw = config && typeof config.get === 'function' ? config.get() : config
    return resolveHostConfig(raw, label)
  }
  let current
  try {
    current = readHostConfig('load')
  } catch (error) {
    ctx.logger?.warn?.(`dsh-pure config load fell back after host config.get() error: ${error instanceof Error ? error.message : String(error)}`)
    current = DEFAULT_CONFIG
  }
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
        applyConfig(readHostConfig('loader volatile update'))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure config rejected volatile update: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).catch(() => {})
  })

  // Support legacy/embedder config hot-reload events if emitted by host.
  // Queued on the same serial chain so an in-flight save() cannot overwrite a newer host update.
  let pendingExternal
  let hasPendingExternal = false
  const drainExternal = () => {
    if (!hasPendingExternal) return
    const next = pendingExternal
    hasPendingExternal = false
    try {
      applyConfig(resolveHostConfig(next, 'config update'))
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure config rejected volatile update: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  ctx.on?.('config/update', next => {
    pendingExternal = next
    hasPendingExternal = true
    enqueue(drainExternal).catch(() => {})
  })
}
