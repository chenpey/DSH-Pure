/**
 * Pure numeric-draft helpers shared by RoleModelSettings and its unit tests.
 * Kept as plain ESM so Node can import them directly (the TSX build bundles
 * them unchanged).
 */
import {
  MIN_THRESHOLD_PERCENT,
  MAX_THRESHOLD_PERCENT,
} from '../plugin/lib/compaction-policy.js'

/** @typedef {{ min: number, max: number }} NumericRule */

/** Per-role agy timeout key; the capture group is the role name. */
const ROLE_TIMEOUT_KEY_RE = /^roles\.([A-Za-z0-9]+)\.totalTimeoutSec$/u
/** Per-model compaction threshold key: `compaction.<provider>/<model>`. */
const COMPACTION_KEY_PREFIX = 'compaction.'
const COMPACTION_PROVIDER_RE = /^[a-z][a-z0-9._-]*$/iu

/**
 * Draft key of one compaction threshold row. `provider` never contains `/`
 * (`PROVIDER_ID_RE`), so the first `/` after the prefix separates the pair and
 * model ids that carry `/` stay intact.
 */
export function compactionDraftKey(provider, model) {
  return `${COMPACTION_KEY_PREFIX}${provider}/${model}`
}

/**
 * Parse a compaction draft key back into `{ provider, model }`; `null` for any
 * other key (including malformed compaction keys).
 * @param {string} key
 * @returns {{ provider: string, model: string } | null}
 */
export function parseCompactionDraftKey(key) {
  if (typeof key !== 'string' || !key.startsWith(COMPACTION_KEY_PREFIX)) return null
  const rest = key.slice(COMPACTION_KEY_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0 || slash === rest.length - 1) return null
  const provider = rest.slice(0, slash)
  const model = rest.slice(slash + 1)
  if (!COMPACTION_PROVIDER_RE.test(provider)) return null
  return { provider, model }
}

/**
 * @param {string} key
 * @returns {NumericRule | null}
 */
export function numericRuleFor(key) {
  if (
    key === 'workflow.defaultDesignRounds'
    || key === 'workflow.defaultReviewRounds'
    || key === 'workflow.maxActiveShards'
  ) {
    return { min: 1, max: 20 }
  }
  if (ROLE_TIMEOUT_KEY_RE.test(key)) return { min: 30, max: 7200 }
  // Compaction thresholds are edited as whole percentages 15..90 (`0.15..0.90`).
  if (parseCompactionDraftKey(key)) return { min: MIN_THRESHOLD_PERCENT, max: MAX_THRESHOLD_PERCENT }
  return null
}

/**
 * @param {string} raw
 * @param {NumericRule} rule
 * @returns {boolean}
 */
export function isValidNumericText(raw, rule) {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const value = Number(raw)
  return Number.isFinite(value) && Number.isInteger(value) && value >= rule.min && value <= rule.max
}

/**
 * A timeout draft is only visible/editable while that role uses the agy
 * provider. Ignore drafts hidden by a provider switch so they cannot lock Save.
 * Compaction drafts are always live (their row is always rendered).
 * @param {string} key
 * @param {any} config
 * @returns {boolean}
 */
export function isActiveNumericDraft(key, config) {
  const match = ROLE_TIMEOUT_KEY_RE.exec(key)
  if (!match) return true
  return config?.roles?.[match[1]]?.provider === 'agy'
}

/**
 * Is this one draft invalid right now? Drives both the per-field
 * `aria-invalid` flag and the Save gate, so the two can never disagree.
 * @param {Record<string, string>} drafts
 * @param {string} key
 * @param {any} config
 * @returns {boolean}
 */
export function isInvalidNumericDraft(drafts, key, config) {
  if (!isActiveNumericDraft(key, config)) return false
  const raw = drafts?.[key]
  if (raw === undefined) return false
  const rule = numericRuleFor(key)
  return rule !== null && !isValidNumericText(raw, rule)
}

/**
 * @param {Record<string, string>} drafts
 * @param {any} config
 * @returns {string[]}
 */
export function listInvalidNumericDrafts(drafts, config) {
  return Object.keys(drafts).filter(key => isInvalidNumericDraft(drafts, key, config))
}
