/**
 * Pure numeric-draft helpers shared by RoleModelSettings and its unit tests.
 * Kept as plain ESM so Node can import them directly (the TSX build bundles
 * them unchanged).
 */

/** @typedef {{ min: number, max: number }} NumericRule */

/**
 * @param {string} key
 * @returns {NumericRule | null}
 */
export function numericRuleFor(key) {
  if (key === 'workflow.defaultDesignRounds' || key === 'workflow.defaultReviewRounds') {
    return { min: 1, max: 20 }
  }
  if (/^roles\.[a-z]+\.totalTimeoutSec$/u.test(key)) return { min: 30, max: 7200 }
  if (/^budgets\.[a-z]+\.maxModelSteps$/u.test(key)) return { min: 1, max: 500 }
  if (/^budgets\.[a-z]+\.maxToolCalls$/u.test(key)) return { min: 1, max: 2000 }
  if (/^budgets\.[a-z]+\.maxConsecutiveErrors$/u.test(key)) return { min: 1, max: 20 }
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

const EASYAGY_TIMEOUT_KEY_RE = /^roles\.([a-z]+)\.totalTimeoutSec$/u

/**
 * A timeout draft is only visible/editable while that role uses the easyagy
 * runner. Ignore drafts hidden by a runner switch so they cannot lock Save.
 * @param {string} key
 * @param {any} config
 * @returns {boolean}
 */
export function isActiveNumericDraft(key, config) {
  const match = EASYAGY_TIMEOUT_KEY_RE.exec(key)
  if (!match) return true
  return config?.roles?.[match[1]]?.runner === 'easyagy'
}

/**
 * @param {Record<string, string>} drafts
 * @param {any} config
 * @returns {string[]}
 */
export function listInvalidNumericDrafts(drafts, config) {
  return Object.keys(drafts).filter(key => {
    if (!isActiveNumericDraft(key, config)) return false
    const rule = numericRuleFor(key)
    return rule !== null && !isValidNumericText(drafts[key], rule)
  })
}
