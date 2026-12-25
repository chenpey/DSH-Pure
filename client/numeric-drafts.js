/**
 * Pure numeric-draft helpers shared by RoleModelSettings and its unit tests.
 * Kept as plain ESM so Node can import them directly (the TSX build bundles
 * them unchanged).
 */

/** @typedef {{ min: number, max: number }} NumericRule */

/** Per-role pureagy timeout key; the capture group is the role name. */
const PUREAGY_TIMEOUT_KEY_RE = /^roles\.([A-Za-z0-9]+)\.totalTimeoutSec$/u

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
  if (PUREAGY_TIMEOUT_KEY_RE.test(key)) return { min: 30, max: 7200 }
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
 * A timeout draft is only visible/editable while that role uses the pureagy
 * runner. Ignore drafts hidden by a runner switch so they cannot lock Save.
 * @param {string} key
 * @param {any} config
 * @returns {boolean}
 */
export function isActiveNumericDraft(key, config) {
  const match = PUREAGY_TIMEOUT_KEY_RE.exec(key)
  if (!match) return true
  return config?.roles?.[match[1]]?.runner === 'pureagy'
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
