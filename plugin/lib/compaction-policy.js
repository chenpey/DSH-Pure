/**
 * Pure contextual-compaction threshold policy shared by the Host
 * (`plugin/config.js`, `plugin/lib/compaction-sync.js`, `plugin/settings-rpc.js`)
 * and the Web client (bundled by esbuild into `client/bundle.js`).
 *
 * Zero Node built-in imports on purpose: the client imports this module by
 * relative path, so esbuild inlines it into the browser bundle.
 *
 * The trigger-point formula mirrors the host compaction-basic engine
 * (`Math.floor(Math.min(window * ratio, window - 32768))`).
 */

/** Tokens the host reserves for the response/tool budget before compaction. */
export const HEADROOM_TOKENS = 32768
/** Fallback ratio declared in `cordis.patch.yml` (`compaction-basic.config.thresholdRatio`). */
export const DEFAULT_THRESHOLD_RATIO = 0.68
/** 1M models are recommended 400K tokens (40%); larger windows hold that line. */
export const RECOMMENDED_MAX_TOKENS = 400_000
export const MIN_THRESHOLD_RATIO = 0.15
export const MAX_THRESHOLD_RATIO = 0.90
export const MIN_THRESHOLD_PERCENT = 15
export const MAX_THRESHOLD_PERCENT = 90
/** At or below this window the headroom reserve leaves no useful compaction room. */
export const MIN_COMPACTABLE_WINDOW = 65536

const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value)
const round2 = value => Math.round(value * 100) / 100

/**
 * Recommended `thresholdRatio` for a model context window, or `null` when the
 * window cannot be compacted usefully (missing or `<= 65536` tokens).
 *
 * `Math.min(W * 0.68, 400_000) / W` keeps the 0.68 fallback for small windows,
 * pins 1M+ models to a 400K trigger line and never dips below 15%.
 */
export function recommendThresholdRatio(window) {
  if (!isFiniteNumber(window) || window <= MIN_COMPACTABLE_WINDOW) return null
  const raw = Math.min(window * DEFAULT_THRESHOLD_RATIO, RECOMMENDED_MAX_TOKENS) / window
  const rounded = round2(raw)
  if (rounded < MIN_THRESHOLD_RATIO) return MIN_THRESHOLD_RATIO
  if (rounded > MAX_THRESHOLD_RATIO) return MAX_THRESHOLD_RATIO
  return rounded
}

/**
 * Token count at which `compaction-basic` triggers for `window`/`ratio`, or
 * `null` for an unusable window or ratio. Matches the host engine formula.
 */
export function thresholdTokensFor(window, ratio) {
  if (!isFiniteNumber(window) || window <= HEADROOM_TOKENS) return null
  if (!isFiniteNumber(ratio) || ratio <= 0 || ratio > 1) return null
  return Math.floor(Math.min(window * ratio, window - HEADROOM_TOKENS))
}

/** `0.4` → `40` (the UI edits whole percentages only). */
export function ratioToPercent(ratio) {
  return Math.round(ratio * 100)
}

/** `55` → `0.55`. */
export function percentToRatio(percent) {
  return Math.round(percent) / 100
}

/**
 * Internal map key for one `provider+model` pair. UI draft keys use
 * `compaction.<provider>/<model>` instead (`PROVIDER_ID_RE` never contains `/`).
 */
export function compactionModelKey(provider, model) {
  return `${provider}\0${model}`
}

/**
 * Compact token label: `400000` → `400K`, `1048576` → `1.05M` (trailing zeros
 * trimmed). Invalid input renders an empty string.
 */
export function formatTokenCount(tokens) {
  if (!isFiniteNumber(tokens) || tokens < 0) return ''
  if (tokens >= 1_000_000) {
    const scaled = Math.round((tokens / 1_000_000) * 100) / 100
    return `${scaled.toFixed(2).replace(/\.?0+$/u, '')}M`
  }
  return `${Math.round(tokens / 1000)}K`
}

const FORBIDDEN_PROVIDERS = new Set(['agy', 'inherit', 'auto'])

/** Code-point lexicographic order (deterministic across locales). */
function codePointCompare(a, b) {
  const left = a[Symbol.iterator]()
  const right = b[Symbol.iterator]()
  for (;;) {
    const l = left.next()
    const r = right.next()
    if (l.done && r.done) return 0
    if (l.done) return -1
    if (r.done) return 1
    const lc = l.value.codePointAt(0)
    const rc = r.value.codePointAt(0)
    if (lc !== rc) return lc < rc ? -1 : 1
  }
}

/** Unique DSH catalog models keyed by `provider\0model` (agy/inherit/auto skipped). */
function catalogModelsById(dshCatalog) {
  const map = new Map()
  for (const entry of Array.isArray(dshCatalog) ? dshCatalog : []) {
    const provider = typeof entry?.provider === 'string' ? entry.provider : ''
    const model = typeof entry?.model === 'string' ? entry.model : ''
    // `PROVIDER_ID_RE` is case-insensitive: `AGY`/`Inherit` are the same reserved
    // providers as their lowercase spellings.
    if (!provider || !model || FORBIDDEN_PROVIDERS.has(provider.toLowerCase()) || model === 'inherit') continue
    const key = compactionModelKey(provider, model)
    if (map.has(key)) continue
    map.set(key, {
      provider,
      model,
      window: isFiniteNumber(entry.contextWindow) ? entry.contextWindow : null,
    })
  }
  return map
}

function overridesByKey(overrides) {
  const map = new Map()
  for (const policy of Array.isArray(overrides) ? overrides : []) {
    const provider = typeof policy?.provider === 'string' ? policy.provider : ''
    const model = typeof policy?.model === 'string' ? policy.model : ''
    const thresholdRatio = policy?.thresholdRatio
    if (!provider || !model || !isFiniteNumber(thresholdRatio)) continue
    map.set(compactionModelKey(provider, model), { provider, model, thresholdRatio })
  }
  return map
}

/**
 * Effective `modelPolicies` to materialize into the preset:
 *  - every catalog model with a usable window (`> 65536`) resolves to
 *    `override ?? recommendation`; entries equal to the preset fallback ratio
 *    are omitted (the inherited default already covers them);
 *  - catalog models without a usable window materialize nothing (nor overrides);
 *  - explicit overrides for models outside the catalog are kept unless they
 *    equal the fallback ratio, so an offline provider keeps its threshold.
 * Sorted by `provider`/`model` for a deterministic declaration.
 */
export function resolveEffectiveModelPolicies({
  dshCatalog = [],
  overrides = [],
  baseThresholdRatio = DEFAULT_THRESHOLD_RATIO,
} = {}) {
  const base = isFiniteNumber(baseThresholdRatio) ? baseThresholdRatio : DEFAULT_THRESHOLD_RATIO
  const catalog = catalogModelsById(dshCatalog)
  const policyOverrides = overridesByKey(overrides)
  const effective = new Map()
  for (const [key, entry] of catalog) {
    const recommended = recommendThresholdRatio(entry.window)
    if (recommended === null) continue
    const override = policyOverrides.get(key)
    const thresholdRatio = override ? override.thresholdRatio : recommended
    if (thresholdRatio === base) continue
    effective.set(key, Object.freeze({ provider: entry.provider, model: entry.model, thresholdRatio }))
  }
  for (const [key, policy] of policyOverrides) {
    if (catalog.has(key)) continue
    if (policy.thresholdRatio === base) continue
    effective.set(key, Object.freeze({ provider: policy.provider, model: policy.model, thresholdRatio: policy.thresholdRatio }))
  }
  return Object.freeze(
    [...effective.values()].sort(
      (a, b) => codePointCompare(a.provider, b.provider) || codePointCompare(a.model, b.model),
    ),
  )
}

/**
 * Read-only per-model view for `config/get` / `config/save`
 * (`compactionSummary`): every unique catalog model plus out-of-catalog
 * explicit overrides. `source` is `override` when an explicit policy wins,
 * `recommended` when the window-derived recommendation applies and `fallback`
 * when the preset default (0.68) is all that is left. Catalog models without a
 * usable window materialize nothing (even with a stored override), so they
 * report the fallback — only out-of-catalog overrides stay `override`.
 */
export function buildCompactionSummary({
  dshCatalog = [],
  overrides = [],
  baseThresholdRatio = DEFAULT_THRESHOLD_RATIO,
} = {}) {
  const base = isFiniteNumber(baseThresholdRatio) ? baseThresholdRatio : DEFAULT_THRESHOLD_RATIO
  const catalog = catalogModelsById(dshCatalog)
  const policyOverrides = overridesByKey(overrides)
  const rows = []
  for (const [key, entry] of catalog) {
    const recommendedRatio = recommendThresholdRatio(entry.window)
    const override = policyOverrides.get(key)
    // No usable window → nothing is materialized for this model, so a stored
    // override is not effective at runtime: report the inherited fallback.
    const usable = recommendedRatio !== null
    const thresholdRatio = usable ? (override ? override.thresholdRatio : recommendedRatio) : base
    rows.push(Object.freeze({
      provider: entry.provider,
      model: entry.model,
      window: entry.window,
      recommendedRatio,
      thresholdRatio,
      thresholdTokens: usable ? thresholdTokensFor(entry.window, thresholdRatio) : null,
      source: !usable ? 'fallback' : override ? 'override' : 'recommended',
      inCatalog: true,
    }))
  }
  for (const [key, policy] of policyOverrides) {
    if (catalog.has(key)) continue
    rows.push(Object.freeze({
      provider: policy.provider,
      model: policy.model,
      window: null,
      recommendedRatio: null,
      thresholdRatio: policy.thresholdRatio,
      thresholdTokens: null,
      source: 'override',
      inCatalog: false,
    }))
  }
  rows.sort((a, b) => codePointCompare(a.provider, b.provider) || codePointCompare(a.model, b.model))
  return Object.freeze(rows)
}
