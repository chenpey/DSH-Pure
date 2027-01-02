/**
 * EasyDev configuration schema and volatile runtime config service.
 *
 * Roles, workflow limits, model routing tables and per-model contextual
 * compaction overrides are strictly validated via `normalizeEasyDevConfig`.
 * `.volatile()` metadata lets in-place config edits never dispose/re-mount the
 * preset or drop active tool restrictions.
 */
import { createRequire } from 'node:module'
import { getService } from './ctx-service.js'
import { isPlainObject } from './lib/shared.js'

export const name = 'easydev-config'
// Cordis inject declarations are service-key arrays; configEditor is read
// opportunistically via ctx.get() so config still loads without it.
export const inject = []

// Delegation roles exposed as tools (5) plus the review model profiles
// (designReview for `stage: "design"`, standaloneReview for a standalone review).
export const ROLES = Object.freeze(['scout', 'design', 'dev', 'review', 'research'])
export const CONFIG_ROLES = Object.freeze(['scout', 'design', 'designReview', 'dev', 'review', 'standaloneReview', 'research'])
// `delegate_review` stage -> configured model profile. Omitting the stage is a
// standalone review; `dev` stays the development/code review profile.
export const REVIEW_STAGE_ROLES = Object.freeze({ design: 'designReview', dev: 'review', standalone: 'standaloneReview' })
export const EFFORTS = Object.freeze(['inherit', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
export const DEFAULT_ROLE_EFFORT = 'high'
// Per-parent-session in-flight shard cap shared by every delegated role
// (dev, review and all auxiliary roles). Config default + upper bound; the
// live value is read from `workflow.maxActiveShards` on every dispatch.
export const DEFAULT_MAX_ACTIVE_SHARDS = 6
// agy couples model and reasoning effort: the agy model slug carries its
// tier suffix (e.g. `-high`), so the only effort EasyDev forwards is "inherit".
const AGY_PROVIDER = 'agy'
const AGY_DEFAULT_TIMEOUT_SEC = 1200
// `provider: 'auto'` selects a logical model from `models` instead of a concrete
// provider; the concrete provider is resolved per delegation call.
const AUTO_PROVIDER = 'auto'
const PROVIDER_ID_RE = /^[a-z][a-z0-9._-]*$/iu
const ROLE_FIELDS = Object.freeze(['provider', 'model', 'reasoningEffort', 'totalTimeoutSec', 'stallTimeoutSec'])
const WORKFLOW_FIELDS = Object.freeze(['defaultReviewRounds', 'defaultDesignRounds', 'maxActiveShards'])
// Routing windows are always evaluated in Beijing time (`ROUTING_TIME_ZONE` in
// `lib/model-router.js`). Optional `ruleText` preserves `#` comments in the UI
// without affecting runtime routing (which reads `entries` only).
const MODEL_FIELDS = Object.freeze(['entries', 'ruleText'])
const MAX_RULE_TEXT_CHARS = 65536
const ENTRY_FIELDS = Object.freeze(['provider', 'model', 'reasoningEffort', 'totalTimeoutSec', 'stallTimeoutSec', 'days', 'windows'])
const TOP_FIELDS = Object.freeze(['roles', 'workflow', 'models', 'compaction'])
// `compaction.modelPolicies` is materialized into the host
// `@deepseek-ai/dsh-compaction-basic` plugin, which matches routes by exact
// `provider+model` only: an illegal entry fails the preset mount, so the same
// provider/model charset rules as roles and routing entries apply here.
const COMPACTION_FIELDS = Object.freeze(['modelPolicies'])
const COMPACTION_POLICY_FIELDS = Object.freeze(['provider', 'model', 'thresholdRatio'])
// `shortcut: 64 per-model overrides; 升级触发为真实需要导入超过 64 个模型的策略表`.
const MAX_COMPACTION_POLICIES = 64
const MIN_COMPACTION_THRESHOLD_RATIO = 0.15
const MAX_COMPACTION_THRESHOLD_RATIO = 0.90
// Providers EasyDev or agy own themselves: `agy` runs its own compaction, while
// `inherit`/`auto` never name a concrete DSH route to match.
const RESERVED_COMPACTION_PROVIDERS = Object.freeze(['inherit', 'auto', 'agy'])
const SAFE_MODEL_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+$/u
const HH_MM_RE = /^([01]\d|2[0-3]):[0-5]\d$/u

function assertOnlyKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`easydev config ${label} has unknown field "${key}"`)
    }
  }
}

// Every role profile defaults to `inherit` (follow the parent session model), so
// the package works out of the box without an extra agy login or per-model
// authorization. Review profiles are meant to be re-pointed at a model that
// differs from the main agent's for an independent verdict.
const DSH_DEFAULT_ROLE = Object.freeze({
  provider: 'inherit',
  model: 'inherit',
  reasoningEffort: 'inherit',
})

export const DEFAULT_CONFIG = Object.freeze({
  roles: Object.freeze({
    scout: DSH_DEFAULT_ROLE,
    design: DSH_DEFAULT_ROLE,
    designReview: DSH_DEFAULT_ROLE,
    dev: DSH_DEFAULT_ROLE,
    review: DSH_DEFAULT_ROLE,
    standaloneReview: DSH_DEFAULT_ROLE,
    research: DSH_DEFAULT_ROLE,
  }),
  workflow: Object.freeze({
    defaultReviewRounds: 2,
    defaultDesignRounds: 2,
    maxActiveShards: DEFAULT_MAX_ACTIVE_SHARDS,
  }),
  // No logical models by default: model routing stays disabled until configured.
  models: Object.freeze({}),
  // Per-model contextual-compaction overrides. Empty by default: the host's
  // `compaction-basic.config.thresholdRatio` (0.68) stays the fallback and the
  // per-window recommendation is derived at save time.
  compaction: Object.freeze({ modelPolicies: Object.freeze([]) }),
})

function validateSafeString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw new TypeError(`easydev config ${label} must be a string`)
  }
  if (value.includes('\0')) {
    throw new TypeError(`easydev config ${label} must not contain NUL`)
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new TypeError(`easydev config ${label} must be a non-empty string`)
  }
  return value.trim()
}

function validateEffort(value, label, allowedEfforts = EFFORTS) {
  const effort = validateSafeString(value ?? DEFAULT_ROLE_EFFORT, label)
  if (!allowedEfforts.includes(effort)) {
    throw new TypeError(`easydev config ${label} must be one of: ${allowedEfforts.join(', ')}`)
  }
  return effort
}

/**
 * Validate one `provider` + `model`/`reasoningEffort`(+ `totalTimeoutSec`) binding.
 * Shared verbatim by role configs (`roles.<role>`) and routing entries
 * (`models.<name>.entries[]`), so both sides agree on the agy vs
 * DSH provider rules; callers add their own extra constraints on top.
 *
 * `allowOmittedEffort` is the routing-entry contract: a role always carries a
 * concrete effort (omitted -> `DEFAULT_ROLE_EFFORT`), while an entry may omit
 * it to inherit the role's effort at dispatch time (see `bindingOf` in
 * `lib/model-router.js`). `agy` entries stay pinned to `inherit` either way.
 */
function validateProviderBinding(provider, merged, label, { allowOmittedEffort = false } = {}) {
  if (provider !== AGY_PROVIDER) {
    if (Object.hasOwn(merged, 'totalTimeoutSec') && merged.totalTimeoutSec !== undefined) {
      throw new TypeError(`easydev config ${label} with provider "${provider}" must not specify totalTimeoutSec`)
    }
    if (Object.hasOwn(merged, 'stallTimeoutSec') && merged.stallTimeoutSec !== undefined) {
      throw new TypeError(`easydev config ${label} with provider "${provider}" must not specify stallTimeoutSec`)
    }
    const model = validateSafeString(merged.model ?? 'inherit', `${label}.model`)
    if (allowOmittedEffort) {
      // Only an absent field means "inherit the role's effort"; an explicit
      // `null` is a bad value, never a silent fallback to the default.
      if (merged.reasoningEffort === undefined) return Object.freeze({ provider, model })
      if (merged.reasoningEffort === null) {
        throw new TypeError(`easydev config ${label}.reasoningEffort must be one of: ${EFFORTS.join(', ')}`)
      }
    }
    const reasoningEffort = validateEffort(merged.reasoningEffort ?? DEFAULT_ROLE_EFFORT, `${label}.reasoningEffort`, EFFORTS)
    return Object.freeze({ provider, model, reasoningEffort })
  }
  // provider === 'agy': model slug carries the tier, so effort is pinned to "inherit".
  const model = validateSafeString(merged.model ?? '', `${label}.model`, { allowEmpty: true })
  if (model === 'inherit') {
    throw new TypeError(`easydev config ${label}.model must not be "inherit" when provider is "agy" (use "" for the agy default model)`)
  }
  if (model.startsWith('-')) {
    throw new TypeError(`easydev config ${label}.model must not start with "-"`)
  }
  if (model && !SAFE_MODEL_RE.test(model)) {
    throw new TypeError(`easydev config ${label}.model must not contain whitespace or control characters`)
  }
  const rawEffort = merged.reasoningEffort ?? 'inherit'
  if (rawEffort !== 'inherit') {
    throw new TypeError(`easydev config ${label}.reasoningEffort must be "inherit" when provider is "agy"`)
  }
  const totalTimeoutSec = merged.totalTimeoutSec ?? AGY_DEFAULT_TIMEOUT_SEC
  if (!Number.isInteger(totalTimeoutSec) || totalTimeoutSec < 30 || totalTimeoutSec > 7200) {
    throw new TypeError(`easydev config ${label}.totalTimeoutSec must be an integer in 30..7200`)
  }
  const hasStallTimeout = Object.hasOwn(merged, 'stallTimeoutSec') && merged.stallTimeoutSec !== undefined
  if (hasStallTimeout) {
    const stallTimeoutSec = merged.stallTimeoutSec
    if (!Number.isInteger(stallTimeoutSec) || (stallTimeoutSec !== 0 && (stallTimeoutSec < 30 || stallTimeoutSec > 7200))) {
      throw new TypeError(`easydev config ${label}.stallTimeoutSec must be 0 or an integer in 30..7200`)
    }
    return Object.freeze({ provider, model, reasoningEffort: 'inherit', totalTimeoutSec, stallTimeoutSec })
  }
  return Object.freeze({ provider, model, reasoningEffort: 'inherit', totalTimeoutSec })
}

export function validateRoleConfig(role, raw) {
  if (!CONFIG_ROLES.includes(role)) {
    throw new TypeError(`easydev config unknown role: ${String(role)}`)
  }
  if (raw !== undefined && !isPlainObject(raw)) {
    throw new TypeError(`easydev config roles.${role} must be an object`)
  }
  const merged = raw === undefined ? DEFAULT_CONFIG.roles[role] : raw
  assertOnlyKeys(merged, ROLE_FIELDS, `roles.${role}`)
  const provider = validateSafeString(merged.provider ?? 'inherit', `roles.${role}.provider`)
  if (!PROVIDER_ID_RE.test(provider)) {
    throw new TypeError(`easydev config roles.${role}.provider ${summarizeInvalidFieldValue(provider)} is not a valid provider id`)
  }
  if (provider === AUTO_PROVIDER) {
    // Syntax-level only: `model` is a logical model name here. The cross-field
    // rule (it must exist in `models`) lives in `normalizeEasyDevConfig`, which
    // sees both blocks; this function is also called per role from the loader
    // schema transform without `models`.
    if (Object.hasOwn(merged, 'totalTimeoutSec') && merged.totalTimeoutSec !== undefined) {
      throw new TypeError(`easydev config roles.${role} with provider "${provider}" must not specify totalTimeoutSec`)
    }
    if (Object.hasOwn(merged, 'stallTimeoutSec') && merged.stallTimeoutSec !== undefined) {
      throw new TypeError(`easydev config roles.${role} with provider "${provider}" must not specify stallTimeoutSec`)
    }
    const model = validateSafeString(merged.model ?? '', `roles.${role}.model`)
    if (model === 'inherit') {
      throw new TypeError(`easydev config roles.${role}.model must not be "inherit" when provider is "auto"`)
    }
    if (!SAFE_MODEL_RE.test(model)) {
      throw new TypeError(`easydev config roles.${role}.model must not contain whitespace or control characters`)
    }
    const reasoningEffort = validateEffort(merged.reasoningEffort ?? DEFAULT_ROLE_EFFORT, `roles.${role}.reasoningEffort`, EFFORTS)
    return Object.freeze({ provider, model, reasoningEffort })
  }
  return validateProviderBinding(provider, merged, `roles.${role}`)
}

/** Logical model name (a `models` key): SAFE_MODEL_RE, never `inherit`. */
function validateModelName(key) {
  if (key === 'inherit') {
    throw new TypeError('easydev config models key must not be "inherit"')
  }
  if (!SAFE_MODEL_RE.test(key)) {
    throw new TypeError('easydev config models key must not contain whitespace or control characters')
  }
  return key
}

function validateDays(days, label) {
  if (!Array.isArray(days) || days.length === 0) {
    throw new TypeError(`easydev config ${label} must be a non-empty array of ISO weekdays 1..7`)
  }
  const unique = new Set()
  for (const day of days) {
    if (!Number.isInteger(day) || day < 1 || day > 7) {
      throw new TypeError(`easydev config ${label} must contain integers in 1..7 (1 = Monday)`)
    }
    unique.add(day)
  }
  return Object.freeze([...unique])
}

function validateWindows(windows, label) {
  if (!Array.isArray(windows) || windows.length === 0) {
    throw new TypeError(`easydev config ${label} must be a non-empty array of [start, end] pairs`)
  }
  const out = []
  for (const window of windows) {
    if (!Array.isArray(window) || window.length !== 2 || typeof window[0] !== 'string' || typeof window[1] !== 'string') {
      throw new TypeError(`easydev config ${label} entries must be [start, end] "HH:MM" string pairs`)
    }
    const [start, end] = window
    if (!HH_MM_RE.test(start) || !HH_MM_RE.test(end)) {
      throw new TypeError(`easydev config ${label} entries must be "HH:MM" in 00:00..23:59`)
    }
    if (start === end) {
      throw new TypeError(`easydev config ${label} entries must have different start and end (use one span instead of two)`)
    }
    // start > end is a cross-midnight window and is allowed.
    out.push(Object.freeze([start, end]))
  }
  return Object.freeze(out)
}

function validateEntry(raw, label) {
  if (!isPlainObject(raw)) {
    throw new TypeError(`easydev config ${label} must be an object`)
  }
  assertOnlyKeys(raw, ENTRY_FIELDS, label)
  const provider = validateSafeString(raw.provider ?? '', `${label}.provider`)
  if (provider === AUTO_PROVIDER || provider === 'inherit') {
    throw new TypeError(`easydev config ${label}.provider must be a real provider, not "${provider}"`)
  }
  if (!PROVIDER_ID_RE.test(provider)) {
    throw new TypeError(`easydev config ${label}.provider ${summarizeInvalidFieldValue(provider)} is not a valid provider id`)
  }
  const binding = validateProviderBinding(provider, raw, label, { allowOmittedEffort: true })
  if (binding.model === 'inherit') {
    throw new TypeError(`easydev config ${label}.model must not be "inherit"`)
  }
  if (provider !== AGY_PROVIDER && !SAFE_MODEL_RE.test(binding.model)) {
    throw new TypeError(`easydev config ${label}.model must not contain whitespace or control characters`)
  }
  // Key order is frozen: provider, model, [reasoningEffort], [totalTimeoutSec], [days], [windows].
  const entry = { ...binding }
  if (raw.days !== undefined) entry.days = validateDays(raw.days, `${label}.days`)
  if (raw.windows !== undefined) entry.windows = validateWindows(raw.windows, `${label}.windows`)
  return Object.freeze(entry)
}

/** An entry with neither `days` nor `windows` is available at every moment. */
const isAlwaysAvailableEntry = entry => entry.days === undefined && entry.windows === undefined

function validateModelEntry(key, raw) {
  const label = `models.${key}`
  if (!isPlainObject(raw)) {
    throw new TypeError(`easydev config ${label} must be an object`)
  }
  assertOnlyKeys(raw, MODEL_FIELDS, label)
  const model = {}
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    throw new TypeError(`easydev config ${label}.entries must be a non-empty array`)
  }
  model.entries = Object.freeze(raw.entries.map((entry, index) => validateEntry(entry, `${label}.entries[${index}]`)))
  if (!model.entries.some(isAlwaysAvailableEntry)) {
    throw new TypeError(`easydev config ${label}.entries must contain at least one always-available entry (no days and no windows)`)
  }
  // Every time-windowed entry must come before the first always-available one:
  // an always-available entry matches every moment, so a time-windowed entry
  // listed after it could never become the preferred (first available) one.
  const firstAlwaysAvailable = model.entries.findIndex(isAlwaysAvailableEntry)
  if (!model.entries.slice(firstAlwaysAvailable).every(isAlwaysAvailableEntry)) {
    throw new TypeError(`easydev config ${label}.entries must list all time-windowed entries before the first always-available entry`)
  }
  if (raw.ruleText !== undefined) {
    if (typeof raw.ruleText !== 'string' || raw.ruleText.includes('\0') || raw.ruleText.length > MAX_RULE_TEXT_CHARS) {
      throw new TypeError(`easydev config ${label}.ruleText must be a NUL-free string of at most ${MAX_RULE_TEXT_CHARS} chars`)
    }
    const normalizedRuleText = raw.ruleText.replace(/\r\n/gu, '\n')
    if (normalizedRuleText.length > 0) model.ruleText = normalizedRuleText
  }
  return Object.freeze(model)
}

function normalizeModels(rawModels) {
  if (rawModels === undefined) return DEFAULT_CONFIG.models
  if (!isPlainObject(rawModels)) {
    throw new TypeError('easydev config models must be an object')
  }
  const models = {}
  for (const [key, raw] of Object.entries(rawModels)) {
    validateModelName(key)
    // defineProperty keeps a `__proto__` key an own data property instead of
    // mutating the prototype.
    Object.defineProperty(models, key, {
      value: validateModelEntry(key, raw),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return Object.freeze(models)
}

/**
 * Validate one compaction threshold: a finite number in `[0.15, 0.90]` with at
 * most two decimals (`0.4`/`0.68`), normalized to `Math.round(v * 100) / 100`.
 * The UI edits whole percentages 15..90, so this keeps one representation and
 * no floating drift.
 */
function validateCompactionThresholdRatio(value, label) {
  const message = `easydev config ${label} must be a finite number in ${MIN_COMPACTION_THRESHOLD_RATIO}..${MAX_COMPACTION_THRESHOLD_RATIO} with at most two decimals`
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(message)
  if (value < MIN_COMPACTION_THRESHOLD_RATIO || value > MAX_COMPACTION_THRESHOLD_RATIO) throw new TypeError(message)
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) throw new TypeError(message)
  return Math.round(value * 100) / 100
}

/**
 * Validate `config.compaction` (only `{ modelPolicies }`). Entries carry exactly
 * `{ provider, model, thresholdRatio }`; `provider` is a real DSH provider id
 * (never `inherit`/`auto`/`agy`), `model` is a non-empty safe slug other than
 * `inherit`, the `(provider, model)` pair is unique and at most 64 entries are
 * accepted. Key order is frozen.
 */
export function normalizeCompaction(raw) {
  if (raw === undefined) return DEFAULT_CONFIG.compaction
  if (!isPlainObject(raw)) {
    throw new TypeError('easydev config compaction must be an object')
  }
  assertOnlyKeys(raw, COMPACTION_FIELDS, 'compaction')
  const policiesInput = raw.modelPolicies
  if (policiesInput === undefined) return DEFAULT_CONFIG.compaction
  if (!Array.isArray(policiesInput)) {
    throw new TypeError('easydev config compaction.modelPolicies must be an array')
  }
  if (policiesInput.length > MAX_COMPACTION_POLICIES) {
    throw new TypeError(`easydev config compaction.modelPolicies must contain at most ${MAX_COMPACTION_POLICIES} entries`)
  }
  const seen = new Set()
  const modelPolicies = policiesInput.map((item, index) => {
    const label = `compaction.modelPolicies[${index}]`
    if (!isPlainObject(item)) {
      throw new TypeError(`easydev config ${label} must be an object`)
    }
    assertOnlyKeys(item, COMPACTION_POLICY_FIELDS, label)
    const provider = validateSafeString(item.provider, `${label}.provider`)
    if (!PROVIDER_ID_RE.test(provider)) {
      throw new TypeError(`easydev config ${label}.provider ${summarizeInvalidFieldValue(provider)} is not a valid provider id`)
    }
    // `PROVIDER_ID_RE` is case-insensitive: `AGY`/`Inherit`/`Auto` are the same
    // reserved providers as their lowercase spellings.
    if (RESERVED_COMPACTION_PROVIDERS.includes(provider.toLowerCase())) {
      throw new TypeError(`easydev config ${label}.provider must be a real DSH provider, not "${provider}"`)
    }
    const model = validateSafeString(item.model, `${label}.model`)
    if (model === 'inherit') {
      throw new TypeError(`easydev config ${label}.model must not be "inherit"`)
    }
    if (!SAFE_MODEL_RE.test(model)) {
      throw new TypeError(`easydev config ${label}.model must not contain whitespace or control characters`)
    }
    const key = `${provider}\0${model}`
    if (seen.has(key)) {
      throw new TypeError(`easydev config compaction.modelPolicies has duplicate policy for "${provider}/${model}"`)
    }
    seen.add(key)
    const thresholdRatio = validateCompactionThresholdRatio(item.thresholdRatio, `${label}.thresholdRatio`)
    return Object.freeze({ provider, model, thresholdRatio })
  })
  return Object.freeze({ modelPolicies: Object.freeze(modelPolicies) })
}

export function normalizeEasyDevConfig(raw = {}) {
  if (!isPlainObject(raw)) {
    throw new TypeError('easydev config must be an object')
  }
  const input = raw
  for (const key of Object.keys(input)) {
    if (!TOP_FIELDS.includes(key)) {
      throw new TypeError(`easydev config has unknown top-level field "${key}"`)
    }
  }
  if (input.roles !== undefined && !isPlainObject(input.roles)) {
    throw new TypeError('easydev config roles must be an object')
  }
  if (input.workflow !== undefined && !isPlainObject(input.workflow)) {
    throw new TypeError('easydev config workflow must be an object')
  }
  const rolesInput = input.roles ?? {}
  const workflowInput = input.workflow ?? {}
  for (const key of Object.keys(rolesInput)) {
    if (!CONFIG_ROLES.includes(key)) throw new TypeError(`easydev config roles has unknown role "${key}"`)
  }
  assertOnlyKeys(workflowInput, WORKFLOW_FIELDS, 'workflow')
  // `models` first: `provider: 'auto'` roles reference logical models by name.
  const models = normalizeModels(input.models)

  const roles = {}
  for (const role of CONFIG_ROLES) {
    const roleCfg = validateRoleConfig(role, rolesInput[role])
    if (roleCfg.provider === AUTO_PROVIDER && !Object.hasOwn(models, roleCfg.model)) {
      throw new TypeError(`easydev config roles.${role}.model "${roleCfg.model}" must reference a logical model defined in models`)
    }
    roles[role] = roleCfg
  }

  const defaultReviewRounds = workflowInput.defaultReviewRounds ?? DEFAULT_CONFIG.workflow.defaultReviewRounds
  const defaultDesignRounds = workflowInput.defaultDesignRounds ?? DEFAULT_CONFIG.workflow.defaultDesignRounds
  if (!Number.isInteger(defaultReviewRounds) || defaultReviewRounds < 1 || defaultReviewRounds > 20) {
    throw new TypeError('easydev config workflow.defaultReviewRounds must be an integer in 1..20')
  }
  if (!Number.isInteger(defaultDesignRounds) || defaultDesignRounds < 1 || defaultDesignRounds > 20) {
    throw new TypeError('easydev config workflow.defaultDesignRounds must be an integer in 1..20')
  }
  const maxActiveShards = workflowInput.maxActiveShards ?? DEFAULT_CONFIG.workflow.maxActiveShards
  if (!Number.isInteger(maxActiveShards) || maxActiveShards < 1 || maxActiveShards > 20) {
    throw new TypeError('easydev config workflow.maxActiveShards must be an integer in 1..20')
  }
  const compaction = normalizeCompaction(input.compaction)

  return Object.freeze({
    roles: Object.freeze(roles),
    workflow: Object.freeze({ defaultReviewRounds, defaultDesignRounds, maxActiveShards }),
    models,
    compaction,
  })
}

const summarizeInvalidFieldValue = value => {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string') return `string(length=${value.length})`
  if (type === 'number' || type === 'boolean') return String(value)
  return type
}

/**
 * Build a Cordis/Schemastery provider-validated schema with `.volatile()`
 * so Host config edits update in-place without tearing down tool restrictions.
 *
 * DSH/Comsmokit forbids nesting a volatile field inside an enclosing volatile
 * schema. Marking the whole validated config as one root volatile reference
 * is both legal and exactly what the config service needs: Loader commits a
 * volatile-only edit in place via updateVolatile() rather than restarting the
 * plugin, so active tool restrictions are retained.
 */
export function buildCordisConfigSchema(Schema) {
  if (!Schema || typeof Schema.object !== 'function') return null
  const markVolatile = node => (typeof node?.volatile === 'function' ? node.volatile() : node)
  const def = (node, value) => (typeof node?.default === 'function' ? node.default(value) : node)
  const hasTransform = typeof Schema.transform === 'function'

  const roleSchema = role => {
    // When Schema.transform is available, avoid field-level defaults on `base`:
    // they would inject the role's original provider defaults (e.g. `model: 'inherit'`)
    // before `validateRoleConfig` runs when a user edits YAML to switch providers.
    const base = hasTransform
      ? Schema.object({
          provider: Schema.string(),
          model: Schema.string(),
          reasoningEffort: Schema.union(EFFORTS),
          totalTimeoutSec: Schema.natural().min(30).max(7200),
          stallTimeoutSec: Schema.natural().max(7200),
        })
      : Schema.object({
          provider: def(Schema.string(), DEFAULT_CONFIG.roles[role].provider),
          model: def(Schema.string(), DEFAULT_CONFIG.roles[role].model),
          reasoningEffort: def(Schema.union(EFFORTS), DEFAULT_CONFIG.roles[role].reasoningEffort),
          totalTimeoutSec: Schema.natural().min(30).max(7200),
          stallTimeoutSec: Schema.natural().max(7200),
        })
    const validated = hasTransform
      ? Schema.transform(base, value => validateRoleConfig(role, value), true)
      : base
    return def(validated, { ...DEFAULT_CONFIG.roles[role] })
  }
  const workflowBase = Schema.object({
    defaultReviewRounds: def(Schema.natural().min(1).max(20), DEFAULT_CONFIG.workflow.defaultReviewRounds),
    defaultDesignRounds: def(Schema.natural().min(1).max(20), DEFAULT_CONFIG.workflow.defaultDesignRounds),
    maxActiveShards: def(Schema.natural().min(1).max(20), DEFAULT_MAX_ACTIVE_SHARDS),
  })
  const rolesBase = Schema.object(Object.fromEntries(CONFIG_ROLES.map(role => [role, roleSchema(role)])))
  const anyLeaf = () => (typeof Schema.any === 'function' ? Schema.any() : Schema.object({}))
  const modelsNode = def(
    hasTransform ? Schema.transform(anyLeaf(), value => normalizeModels(value), true) : anyLeaf(),
    DEFAULT_CONFIG.models,
  )
  // Same shape as `models`: an opaque leaf whose transform is the single
  // validation boundary (`normalizeCompaction`).
  const compactionNode = def(
    hasTransform ? Schema.transform(anyLeaf(), value => normalizeCompaction(value), true) : anyLeaf(),
    DEFAULT_CONFIG.compaction,
  )
  const rootBase = Schema.object({
    roles: def(rolesBase, {}),
    workflow: def(workflowBase, { ...DEFAULT_CONFIG.workflow }),
    models: modelsNode,
    compaction: compactionNode,
  })
  const rootValidated = hasTransform
    ? Schema.transform(rootBase, value => normalizeEasyDevConfig(value), true)
    : rootBase
  return markVolatile(def(rootValidated, {}))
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
    console.warn(`[easydev] Config schema export disabled (volatile metadata unavailable): ${_cordisConfigError}`)
  } catch { /* console may be unavailable */ }
}
export const Config = _cordisConfigSchema

/**
 * Cordis plugin entry: exposes `ctx.easydevConfig` with volatile in-place updates
 * and optional `configEditor.edit()` persistence.
 */
export function apply(ctx, config = {}) {
  // With the exported root-volatile Config schema, Cordis passes a stable
  // Volatile ref; unit tests may pass a plain object.
  const resolveHostConfig = (raw, label) => {
    try {
      return normalizeEasyDevConfig(raw)
    } catch (error) {
      ctx.logger?.warn?.(`easydev config ${label} fell back to defaults after validation error: ${error instanceof Error ? error.message : String(error)}`)
      return DEFAULT_CONFIG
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
    ctx.logger?.warn?.(`easydev config load fell back after host config.get() error: ${error instanceof Error ? error.message : String(error)}`)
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
      if (!CONFIG_ROLES.includes(role)) throw new TypeError(`Unknown EasyDev role: ${String(role)}`)
      return current.roles[role]
    },
    async updateWithMeta(nextRaw, { persist = true, entryId = 'easydev-config' } = {}) {
      return enqueue(async () => {
        const validated = normalizeEasyDevConfig(nextRaw)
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
    ctx.provide('easydevConfig', service)
  } else {
    ctx.easydevConfig = service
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
        ctx.logger?.warn?.(`easydev config rejected volatile update: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).catch(() => {})
  })
}
