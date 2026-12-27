/**
 * DSH-Pure configuration schema and volatile runtime config service.
 *
 * Roles are validated per `provider` (`agy` vs DSH providers): the Cordis
 * schema runs the same `validateRoleConfig` used at load time and applies
 * field-level load recovery. `.volatile()` metadata lets in-place config edits
 * never dispose/re-mount the preset or drop active tool restrictions.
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
// agy couples model and reasoning effort: the agy model slug carries its
// tier suffix (e.g. `-high`), so the only effort DSH-Pure forwards is "inherit".
const AGY_PROVIDER = 'agy'
const AGY_DEFAULT_TIMEOUT_SEC = 1200
// `provider: 'auto'` selects a logical model from `models` instead of a concrete
// provider; the concrete provider is resolved per delegation call.
const AUTO_PROVIDER = 'auto'
const PROVIDER_ID_RE = /^[a-z][a-z0-9._-]*$/iu
const ROLE_FIELDS = Object.freeze(['provider', 'model', 'reasoningEffort', 'totalTimeoutSec'])
const WORKFLOW_FIELDS = Object.freeze(['defaultReviewRounds', 'defaultDesignRounds', 'maxActiveShards'])
// Routing windows are always evaluated in Beijing time (`ROUTING_TIME_ZONE` in
// `lib/model-router.js`); the retired per-route `timeZone` field is dropped by
// migration and rejected on write.
const MODEL_FIELDS = Object.freeze(['entries'])
const ENTRY_FIELDS = Object.freeze(['provider', 'model', 'reasoningEffort', 'totalTimeoutSec', 'days', 'windows'])
const TOP_FIELDS = Object.freeze(['roles', 'workflow', 'models'])
const SAFE_MODEL_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+$/u
const HH_MM_RE = /^([01]\d|2[0-3]):[0-5]\d$/u

function assertOnlyKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`dsh-pure config ${label} has unknown field "${key}"`)
    }
  }
}

const DSH_DEFAULT_ROLE = Object.freeze({
  provider: 'inherit',
  model: 'inherit',
  reasoningEffort: 'inherit',
})
const AGY_DEFAULT_ROLE = Object.freeze({
  provider: AGY_PROVIDER,
  model: '',
  reasoningEffort: 'inherit',
  totalTimeoutSec: AGY_DEFAULT_TIMEOUT_SEC,
})

export const DEFAULT_CONFIG = Object.freeze({
  roles: Object.freeze({
    scout: DSH_DEFAULT_ROLE,
    design: AGY_DEFAULT_ROLE,
    designReview: AGY_DEFAULT_ROLE,
    dev: DSH_DEFAULT_ROLE,
    review: AGY_DEFAULT_ROLE,
    standaloneReview: AGY_DEFAULT_ROLE,
    research: DSH_DEFAULT_ROLE,
  }),
  workflow: Object.freeze({
    defaultReviewRounds: 2,
    defaultDesignRounds: 2,
    maxActiveShards: DEFAULT_MAX_ACTIVE_SHARDS,
  }),
  // No logical models by default: model routing stays disabled until configured.
  models: Object.freeze({}),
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
      throw new TypeError(`dsh-pure config ${label} with provider "${provider}" must not specify totalTimeoutSec`)
    }
    const model = validateSafeString(merged.model ?? 'inherit', `${label}.model`)
    if (allowOmittedEffort) {
      // Only an absent field means "inherit the role's effort"; an explicit
      // `null` is a bad value, never a silent fallback to the default.
      if (merged.reasoningEffort === undefined) return Object.freeze({ provider, model })
      if (merged.reasoningEffort === null) {
        throw new TypeError(`dsh-pure config ${label}.reasoningEffort must be one of: ${EFFORTS.join(', ')}`)
      }
    }
    const reasoningEffort = validateEffort(merged.reasoningEffort ?? DEFAULT_ROLE_EFFORT, `${label}.reasoningEffort`, EFFORTS)
    return Object.freeze({ provider, model, reasoningEffort })
  }
  // provider === 'agy': model slug carries the tier, so effort is pinned to "inherit".
  const model = validateSafeString(merged.model ?? '', `${label}.model`, { allowEmpty: true })
  if (model === 'inherit') {
    throw new TypeError(`dsh-pure config ${label}.model must not be "inherit" when provider is "agy" (use "" for the agy default model)`)
  }
  if (model.startsWith('-')) {
    throw new TypeError(`dsh-pure config ${label}.model must not start with "-"`)
  }
  if (model && !SAFE_MODEL_RE.test(model)) {
    throw new TypeError(`dsh-pure config ${label}.model must not contain whitespace or control characters`)
  }
  const rawEffort = merged.reasoningEffort ?? 'inherit'
  if (rawEffort !== 'inherit') {
    throw new TypeError(`dsh-pure config ${label}.reasoningEffort must be "inherit" when provider is "agy"`)
  }
  const totalTimeoutSec = merged.totalTimeoutSec ?? AGY_DEFAULT_TIMEOUT_SEC
  if (!Number.isInteger(totalTimeoutSec) || totalTimeoutSec < 30 || totalTimeoutSec > 7200) {
    throw new TypeError(`dsh-pure config ${label}.totalTimeoutSec must be an integer in 30..7200`)
  }
  return Object.freeze({ provider, model, reasoningEffort: 'inherit', totalTimeoutSec })
}

export function validateRoleConfig(role, raw) {
  if (!CONFIG_ROLES.includes(role)) {
    throw new TypeError(`dsh-pure config unknown role: ${String(role)}`)
  }
  if (raw !== undefined && !isPlainObject(raw)) {
    throw new TypeError(`dsh-pure config roles.${role} must be an object`)
  }
  const merged = raw === undefined ? DEFAULT_CONFIG.roles[role] : raw
  assertOnlyKeys(merged, ROLE_FIELDS, `roles.${role}`)
  const provider = validateSafeString(merged.provider ?? 'inherit', `roles.${role}.provider`)
  if (!PROVIDER_ID_RE.test(provider)) {
    throw new TypeError(`dsh-pure config roles.${role}.provider ${summarizeInvalidFieldValue(provider)} is not a valid provider id`)
  }
  if (provider === AUTO_PROVIDER) {
    // Syntax-level only: `model` is a logical model name here. The cross-field
    // rule (it must exist in `models`) lives in `normalizePureConfig` and
    // `recoverConfigOnLoad`, which see both blocks; this function is called per
    // role from the loader and `recoverRoleConfigOnLoad` without `models`, so a
    // check here would silently reset valid routed roles to their defaults.
    if (Object.hasOwn(merged, 'totalTimeoutSec') && merged.totalTimeoutSec !== undefined) {
      throw new TypeError(`dsh-pure config roles.${role} with provider "${provider}" must not specify totalTimeoutSec`)
    }
    const model = validateSafeString(merged.model ?? '', `roles.${role}.model`)
    if (model === 'inherit') {
      throw new TypeError(`dsh-pure config roles.${role}.model must not be "inherit" when provider is "auto"`)
    }
    if (!SAFE_MODEL_RE.test(model)) {
      throw new TypeError(`dsh-pure config roles.${role}.model must not contain whitespace or control characters`)
    }
    const reasoningEffort = validateEffort(merged.reasoningEffort ?? DEFAULT_ROLE_EFFORT, `roles.${role}.reasoningEffort`, EFFORTS)
    return Object.freeze({ provider, model, reasoningEffort })
  }
  return validateProviderBinding(provider, merged, `roles.${role}`)
}

/** Logical model name (a `models` key): SAFE_MODEL_RE, never `inherit`. */
function validateModelName(key) {
  if (key === 'inherit') {
    throw new TypeError('dsh-pure config models key must not be "inherit"')
  }
  if (!SAFE_MODEL_RE.test(key)) {
    throw new TypeError('dsh-pure config models key must not contain whitespace or control characters')
  }
  return key
}

function validateDays(days, label) {
  if (!Array.isArray(days) || days.length === 0) {
    throw new TypeError(`dsh-pure config ${label} must be a non-empty array of ISO weekdays 1..7`)
  }
  const unique = new Set()
  for (const day of days) {
    if (!Number.isInteger(day) || day < 1 || day > 7) {
      throw new TypeError(`dsh-pure config ${label} must contain integers in 1..7 (1 = Monday)`)
    }
    unique.add(day)
  }
  return Object.freeze([...unique])
}

function validateWindows(windows, label) {
  if (!Array.isArray(windows) || windows.length === 0) {
    throw new TypeError(`dsh-pure config ${label} must be a non-empty array of [start, end] pairs`)
  }
  const out = []
  for (const window of windows) {
    if (!Array.isArray(window) || window.length !== 2 || typeof window[0] !== 'string' || typeof window[1] !== 'string') {
      throw new TypeError(`dsh-pure config ${label} entries must be [start, end] "HH:MM" string pairs`)
    }
    const [start, end] = window
    if (!HH_MM_RE.test(start) || !HH_MM_RE.test(end)) {
      throw new TypeError(`dsh-pure config ${label} entries must be "HH:MM" in 00:00..23:59`)
    }
    if (start === end) {
      throw new TypeError(`dsh-pure config ${label} entries must have different start and end (use one span instead of two)`)
    }
    // start > end is a cross-midnight window and is allowed.
    out.push(Object.freeze([start, end]))
  }
  return Object.freeze(out)
}

function validateEntry(raw, label) {
  if (!isPlainObject(raw)) {
    throw new TypeError(`dsh-pure config ${label} must be an object`)
  }
  assertOnlyKeys(raw, ENTRY_FIELDS, label)
  const provider = validateSafeString(raw.provider ?? '', `${label}.provider`)
  if (provider === AUTO_PROVIDER || provider === 'inherit') {
    throw new TypeError(`dsh-pure config ${label}.provider must be a real provider, not "${provider}"`)
  }
  if (!PROVIDER_ID_RE.test(provider)) {
    throw new TypeError(`dsh-pure config ${label}.provider ${summarizeInvalidFieldValue(provider)} is not a valid provider id`)
  }
  const binding = validateProviderBinding(provider, raw, label, { allowOmittedEffort: true })
  if (binding.model === 'inherit') {
    throw new TypeError(`dsh-pure config ${label}.model must not be "inherit"`)
  }
  if (provider !== AGY_PROVIDER && !SAFE_MODEL_RE.test(binding.model)) {
    throw new TypeError(`dsh-pure config ${label}.model must not contain whitespace or control characters`)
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
    throw new TypeError(`dsh-pure config ${label} must be an object`)
  }
  assertOnlyKeys(raw, MODEL_FIELDS, label)
  const model = {}
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    throw new TypeError(`dsh-pure config ${label}.entries must be a non-empty array`)
  }
  model.entries = Object.freeze(raw.entries.map((entry, index) => validateEntry(entry, `${label}.entries[${index}]`)))
  if (!model.entries.some(isAlwaysAvailableEntry)) {
    throw new TypeError(`dsh-pure config ${label}.entries must contain at least one always-available entry (no days and no windows)`)
  }
  // Every time-windowed entry must come before the first always-available one:
  // an always-available entry matches every moment, so a time-windowed entry
  // listed after it could never become the preferred (first available) one.
  const firstAlwaysAvailable = model.entries.findIndex(isAlwaysAvailableEntry)
  if (!model.entries.slice(firstAlwaysAvailable).every(isAlwaysAvailableEntry)) {
    throw new TypeError(`dsh-pure config ${label}.entries must list all time-windowed entries before the first always-available entry`)
  }
  return Object.freeze(model)
}

function normalizeModels(rawModels) {
  if (rawModels === undefined) return DEFAULT_CONFIG.models
  if (!isPlainObject(rawModels)) {
    throw new TypeError('dsh-pure config models must be an object')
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
  // `models` first: `provider: 'auto'` roles reference logical models by name.
  const models = normalizeModels(input.models)

  const roles = {}
  for (const role of CONFIG_ROLES) {
    const roleCfg = validateRoleConfig(role, rolesInput[role])
    if (roleCfg.provider === AUTO_PROVIDER && !Object.hasOwn(models, roleCfg.model)) {
      throw new TypeError(`dsh-pure config roles.${role}.model "${roleCfg.model}" must reference a logical model defined in models`)
    }
    roles[role] = roleCfg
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
    models,
  })
}

/**
 * Migrate one legacy persisted role config from `runner` to unified `provider`:
 *  - `runner: 'pureagy'` -> `{ provider: 'agy', model, reasoningEffort: 'inherit', totalTimeoutSec }`
 *    (legacy DSH `provider` is dropped, model defaults to `''`)
 *  - `runner: 'dsh_subagent'` -> strip `runner`, keep provider/model/reasoningEffort
 *  - no `runner` or any other `runner` value -> returned untouched (idempotent)
 * Shared by load-time `migrateLegacyConfig()` and the Cordis Config schema
 * transform, which runs before `apply()` can normalize anything.
 */
export function migrateLegacyRoleConfig(role, raw) {
  if (!isPlainObject(raw)) return raw
  if (raw.runner === 'pureagy') {
    return {
      provider: AGY_PROVIDER,
      model: typeof raw.model === 'string' ? raw.model : '',
      reasoningEffort: 'inherit',
      totalTimeoutSec: raw.totalTimeoutSec ?? AGY_DEFAULT_TIMEOUT_SEC,
    }
  }
  if (raw.runner === 'dsh_subagent') {
    const next = { ...raw }
    delete next.runner
    return next
  }
  return raw
}

/**
 * Migrate one legacy persisted routing table (`models.<route>.routes[].candidates[]`)
 * to the flat `models.<route>.entries[]` schema, and drop the retired per-route
 * `timeZone` (routing windows are always Beijing time). Idempotent:
 *  - non-plain-object -> returned untouched;
 *  - `entries` already present -> a leftover `routes`/`timeZone` key is only dropped
 *    (`entries` wins), otherwise returned untouched;
 *  - otherwise `routes[].candidates[]` -> entries, each candidate inheriting its
 *    route's `days`/`windows`; the route `name` and any other route field are
 *    dropped;
 *  - neither `entries` nor `routes` -> returned untouched apart from the retired
 *    `timeZone` (validation then reports the missing `entries`).
 * Shared by `migrateLegacyConfig()` and `recoverModelsOnLoad()`, because the
 * Cordis `modelsNode` transform never goes through `migrateLegacyConfig()`.
 */
export function migrateLegacyModelEntry(rawEntry) {
  if (!isPlainObject(rawEntry)) return rawEntry
  const legacyKeys = ['routes', 'timeZone'].filter(key => Object.hasOwn(rawEntry, key))
  if (Object.hasOwn(rawEntry, 'entries')) {
    if (legacyKeys.length === 0) return rawEntry
    const next = { ...rawEntry }
    for (const key of legacyKeys) delete next[key]
    return next
  }
  if (!Array.isArray(rawEntry.routes)) {
    if (legacyKeys.length === 0) return rawEntry
    const next = { ...rawEntry }
    delete next.timeZone
    return next
  }
  const entries = rawEntry.routes.flatMap(route => (
    isPlainObject(route) && Array.isArray(route.candidates)
      // A non-object candidate is passed through untouched so `validateEntry`
      // reports "must be an object" instead of a spread over a string/array
      // producing `0`,`1`,… keys.
      ? route.candidates.map(candidate => (isPlainObject(candidate)
        ? {
          ...candidate,
          ...(route.days !== undefined ? { days: route.days } : {}),
          ...(route.windows !== undefined ? { windows: route.windows } : {}),
        }
        : candidate))
      : []
  ))
  return { entries }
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
        value: migrateLegacyRoleConfig(role, rc),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    next.roles = roles
  }
  if (isPlainObject(raw.models)) {
    const models = {}
    for (const [model, mc] of Object.entries(raw.models)) {
      Object.defineProperty(models, model, {
        value: migrateLegacyModelEntry(mc),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    next.models = models
  }
  return next
}

/**
 * Best-effort load-time fallback when a persisted host config fails strict
 * validation (e.g. an unknown/retired field left over from an upgrade).
 * Preserves every valid known role/workflow setting and falls back to defaults
 * only for invalid fields. Never used on write paths.
 */
/**
 * Strip unknown fields (e.g. retired upgrade keys like `maxSteps` or leftover
 * `runner` values that migration did not consume) before strict validation.
 */
function stripUnknownRoleFields(rc, onStripped = null) {
  if (!isPlainObject(rc)) return rc
  const cleaned = {}
  const dropped = []
  for (const [k, v] of Object.entries(rc)) {
    if (ROLE_FIELDS.includes(k)) cleaned[k] = v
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
    for (const field of ROLE_FIELDS) {
      try {
        if (Object.hasOwn(rawRole, field)) safeRole[field] = rawRole[field]
      } catch {
        unreadable.add(field)
      }
    }
    for (const field of unreadable) onDropped?.(role, field, undefined)
    // Per-field recovery in dependency order (`provider` first so model/effort/
    // timeout rules match it): retain valid fields, reset only invalid ones.
    const candidate = {}
    for (const field of ROLE_FIELDS) {
      if (unreadable.has(field) || !Object.hasOwn(safeRole, field) || safeRole[field] === undefined) continue
      const probe = { ...candidate, [field]: safeRole[field] }
      try {
        validateRoleConfig(role, probe)
        candidate[field] = safeRole[field]
      } catch { onDropped?.(role, field, safeRole[field]) }
    }
    return validateRoleConfig(role, candidate)
  }
}

/**
 * Load-time recovery of one routing entry: an unparsable entry is dropped (not
 * rewritten), so a hand-edited entry list never silently widens a route.
 */
function recoverEntryOnLoad(rawEntry, label, onNote) {
  try {
    return validateEntry(rawEntry, label)
  } catch (error) {
    onNote(`${label} dropped (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}

function recoverModelOnLoad(key, rawEntry, onNote) {
  const label = `models.${key}`
  if (!isPlainObject(rawEntry)) {
    onNote(`${label} dropped (must be an object)`)
    return null
  }
  const model = {}
  if (!Array.isArray(rawEntry.entries)) {
    onNote(`${label} dropped (entries must be an array)`)
    return null
  }
  const entries = []
  rawEntry.entries.forEach((rawRoutingEntry, index) => {
    const entry = recoverEntryOnLoad(rawRoutingEntry, `${label}.entries[${index}]`, onNote)
    if (entry) entries.push(entry)
  })
  if (entries.length === 0) {
    onNote(`${label} dropped (no usable entries)`)
    return null
  }
  const firstAlwaysAvailable = entries.findIndex(isAlwaysAvailableEntry)
  if (firstAlwaysAvailable === -1) {
    onNote(`${label} dropped (needs at least one always-available entry (no days and no windows))`)
    return null
  }
  if (!entries.slice(firstAlwaysAvailable).every(isAlwaysAvailableEntry)) {
    onNote(`${label} dropped (always-available entries must come after every time-windowed entry)`)
    return null
  }
  model.entries = Object.freeze(entries)
  return Object.freeze(model)
}

/** Phase 1 of load recovery: recover `models` before any role is resolved. */
function recoverModelsOnLoad(rawModels, onNote = null) {
  if (rawModels === undefined || rawModels === null) return Object.freeze({})
  if (!isPlainObject(rawModels)) {
    onNote?.('models was not an object; routing disabled')
    return Object.freeze({})
  }
  const models = {}
  for (const [key, rawValue] of Object.entries(rawModels)) {
    try {
      validateModelName(key)
    } catch (error) {
      onNote?.(`models.${key} dropped (${error instanceof Error ? error.message : String(error)})`)
      continue
    }
    // Migration must happen here too: the Cordis `modelsNode` transform calls
    // this directly and never goes through `migrateLegacyConfig()`.
    const entry = recoverModelOnLoad(key, migrateLegacyModelEntry(rawValue), onNote ?? (() => {}))
    if (!entry) continue
    Object.defineProperty(models, key, { value: entry, enumerable: true, writable: true, configurable: true })
  }
  return Object.freeze(models)
}

/**
 * Phase 2 of load recovery, shared by the loader root transform and
 * `recoverConfigOnLoad`: an `auto` role whose logical model is absent from the
 * recovered `models` falls back to its default role as a whole.
 */
function recoverAutoRoles(roles, models, onFallback = null) {
  const recovered = {}
  for (const role of CONFIG_ROLES) {
    const roleCfg = roles[role]
    if (roleCfg?.provider === AUTO_PROVIDER && !Object.hasOwn(models, roleCfg.model)) {
      onFallback?.(role, roleCfg.model)
      recovered[role] = DEFAULT_CONFIG.roles[role]
      continue
    }
    recovered[role] = roleCfg
  }
  return Object.freeze(recovered)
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

function recoverConfigOnLoad(raw, onDropped = null, onNote = null) {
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
  // Phase 1: `models` first, because phase 2 resolves `auto` roles against it.
  const models = recoverModelsOnLoad(safeGet(migrated, 'models'), onNote)
  const roles = {}
  const rawRolesValue = safeGet(migrated, 'roles')
  const rawRoles = isPlainObject(rawRolesValue) ? rawRolesValue : {}
  for (const role of CONFIG_ROLES) {
    roles[role] = recoverRoleConfigOnLoad(role, safeGet(rawRoles, role), onDropped)
  }
  // Phase 2: drop the routed roles whose logical model did not survive recovery.
  const recoveredRoles = recoverAutoRoles(roles, models, (role, logicalModel) => {
    onNote?.(`roles.${role} fell back to defaults (logical model "${logicalModel}" is not defined in models)`)
  })
  const workflow = recoverWorkflowOnLoad(safeGet(migrated, 'workflow'))
  return Object.freeze({ roles: recoveredRoles, workflow, models })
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
 * Build a Cordis/Schemastery provider-validated schema with `.volatile()`
 * so Host config edits update in-place without tearing down tool restrictions.
 *
 * Every field-level `Schema.transform` node resolves its inner schema with
 * `Schema.any()` when available: Schemastery resolves the inner schema *before*
 * calling the transform callback, so an inner `Schema.object` would throw on a
 * legacy or hand-edited non-object value (`roles.dev = "inherit"`,
 * `workflow = "default"`) and block plugin startup before the load-time recovery
 * can run. The root transform is wrapped the same way, as a
 * `Schema.union([object, Schema.any()])` inner, so a non-object root also passes
 * through while a plain object still resolves every field schema first.
 * `preserve: true` keeps the callback single-invocation (Schemastery otherwise
 * calls it twice, once with the resolved value and once with the raw one,
 * duplicating warnings). Write paths (`normalizePureConfig` / `updateWithMeta`)
 * remain strictly validated.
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
      const migrated = migrateLegacyRoleConfig(role, value)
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
  // `recoverWorkflowOnLoad` / `recoverModelsOnLoad` — keep both in sync when adding
  // a field.
  const roleSchema = role => {
    const base = Schema.object({
      provider: def(looseLeaf(Schema.string()), DEFAULT_CONFIG.roles[role].provider),
      model: def(looseLeaf(Schema.string()), DEFAULT_CONFIG.roles[role].model),
      reasoningEffort: def(looseLeaf(Schema.union(SCHEMA_EFFORTS)), DEFAULT_CONFIG.roles[role].reasoningEffort),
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
  // `models` is an open map (route names are config data), so its inner is a loose
  // leaf and phase-1 recovery does the per-entry dropping; `recoverModelsOnLoad`
  // migrates legacy `routes[].candidates[]` entries itself, because this transform
  // never goes through `migrateLegacyConfig()`.
  const anyLeaf = () => (typeof Schema.any === 'function' ? Schema.any() : Schema.object({}))
  const modelsNode = def(
    hasTransform
      ? Schema.transform(anyLeaf(), value => recoverModelsOnLoad(value, message => warn(message)), true)
      : anyLeaf(),
    DEFAULT_CONFIG.models,
  )
  // The root object schema stays non-strict: Schemastery keeps unknown top-level
  // keys (`merge(result, data)`), so a legacy persisted `budgets` block reaches
  // `apply()` and is stripped by `readHostConfig()` migration. The root union keeps
  // a non-object root (hand-edited config) from blocking startup; the root transform
  // then applies phase 2 of load recovery, which needs both `roles` and `models` and
  // therefore cannot live in the per-role transform (it has no access to `models`).
  const rootBase = Schema.object({
    roles: def(rolesNode, {}),
    workflow: def(workflowNode, { ...DEFAULT_CONFIG.workflow }),
    models: modelsNode,
  })
  const rootNode = typeof Schema.any === 'function' && hasTransform
    ? Schema.union([rootBase, Schema.any()])
    : rootBase
  const resolveConfigInLoader = value => {
    // A non-object root or `roles` container (legacy/hand-edited config) passes
    // through untouched so `apply()` reports and recovers it.
    if (!isPlainObject(value) || !isPlainObject(value.roles)) return value
    const models = isPlainObject(value.models) ? value.models : DEFAULT_CONFIG.models
    const roles = recoverAutoRoles(value.roles, models, (role, logicalModel) => {
      warn(`roles.${role} fell back to defaults (logical model "${logicalModel}" is not defined in models)`)
    })
    return { ...value, roles }
  }
  const rootValidated = hasTransform
    ? Schema.transform(rootNode, value => resolveConfigInLoader(value), true)
    : rootNode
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
      const notes = []
      const recovered = recoverConfigOnLoad(raw, (role, field, value) => {
        dropped.push(`roles.${role}.${field}=${summarizeInvalidFieldValue(value)}`)
      }, note => notes.push(note))
      const droppedNote = `${dropped.length > 0 ? `; dropped invalid field(s): ${dropped.join(', ')}` : ''}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}`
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
