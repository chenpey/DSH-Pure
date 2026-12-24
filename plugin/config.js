/**
 * DSH-Pure configuration schema and volatile runtime config service.
 *
 * Uses a discriminated union per role (`runner: "dsh_subagent"` vs
 * `runner: "easyagy"`), with `.volatile()` metadata so in-place config edits
 * never dispose/re-mount the preset or drop active tool restrictions.
 */
export const name = 'dsh-pure-config'
export const inject = { optional: ['configEditor'] }

export const ROLES = Object.freeze(['scout', 'design', 'dev', 'review', 'research'])
export const EASYAGY_ELIGIBLE_ROLES = Object.freeze(['design', 'review'])
export const EFFORTS = Object.freeze(['inherit', 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export const ROLE_ALLOWED_RUNNERS = Object.freeze({
  scout: Object.freeze(['dsh_subagent']),
  design: Object.freeze(['easyagy', 'dsh_subagent']),
  dev: Object.freeze(['dsh_subagent']),
  review: Object.freeze(['easyagy', 'dsh_subagent']),
  research: Object.freeze(['dsh_subagent']),
})

export const DEFAULT_ROLE_BUDGETS = Object.freeze({
  scout: Object.freeze({ maxModelSteps: 12, maxToolCalls: 24, maxConsecutiveErrors: 3 }),
  design: Object.freeze({ maxModelSteps: 20, maxToolCalls: 40, maxConsecutiveErrors: 3 }),
  dev: Object.freeze({ maxModelSteps: 40, maxToolCalls: 80, maxConsecutiveErrors: 3 }),
  review: Object.freeze({ maxModelSteps: 20, maxToolCalls: 40, maxConsecutiveErrors: 3 }),
  research: Object.freeze({ maxModelSteps: 16, maxToolCalls: 12, maxConsecutiveErrors: 3 }),
})

export const DEFAULT_CONFIG = Object.freeze({
  roles: Object.freeze({
    scout: Object.freeze({
      runner: 'dsh_subagent',
      provider: 'inherit',
      model: 'inherit',
      reasoningEffort: 'low',
    }),
    design: Object.freeze({
      runner: 'easyagy',
      model: '',
      reasoningEffort: 'medium',
      totalTimeoutSec: 1200,
    }),
    dev: Object.freeze({
      runner: 'dsh_subagent',
      provider: 'inherit',
      model: 'inherit',
      reasoningEffort: 'medium',
    }),
    review: Object.freeze({
      runner: 'easyagy',
      model: '',
      reasoningEffort: 'high',
      totalTimeoutSec: 1200,
    }),
    research: Object.freeze({
      runner: 'dsh_subagent',
      provider: 'inherit',
      model: 'inherit',
      reasoningEffort: 'medium',
    }),
  }),
  budgets: DEFAULT_ROLE_BUDGETS,
  workflow: Object.freeze({
    defaultReviewRounds: 2,
    defaultDesignRounds: 2,
  }),
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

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

function validateEffort(value, label) {
  const effort = validateSafeString(value ?? 'inherit', label)
  if (!EFFORTS.includes(effort)) {
    throw new TypeError(`dsh-pure config ${label} must be one of: ${EFFORTS.join(', ')}`)
  }
  return effort
}

export function validateRoleConfig(role, raw) {
  if (!ROLES.includes(role)) {
    throw new TypeError(`dsh-pure config unknown role: ${String(role)}`)
  }
  const merged = isPlainObject(raw) ? raw : DEFAULT_CONFIG.roles[role]
  const runner = validateSafeString(merged.runner ?? DEFAULT_CONFIG.roles[role].runner, `roles.${role}.runner`)
  const allowed = ROLE_ALLOWED_RUNNERS[role]
  if (!allowed.includes(runner)) {
    throw new TypeError(`dsh-pure config roles.${role}.runner "${runner}" is not allowed (allowed: ${allowed.join(', ')})`)
  }
  if (runner === 'dsh_subagent') {
    if (Object.hasOwn(merged, 'totalTimeoutSec') && merged.totalTimeoutSec !== undefined) {
      throw new TypeError(`dsh-pure config roles.${role} with runner "dsh_subagent" must not specify totalTimeoutSec`)
    }
    const provider = validateSafeString(merged.provider ?? 'inherit', `roles.${role}.provider`)
    const model = validateSafeString(merged.model ?? 'inherit', `roles.${role}.model`)
    const reasoningEffort = validateEffort(merged.reasoningEffort ?? DEFAULT_CONFIG.roles[role].reasoningEffort, `roles.${role}.reasoningEffort`)
    return Object.freeze({ runner, provider, model, reasoningEffort })
  }
  // runner === 'easyagy': MUST NOT carry DSH provider field
  if (Object.hasOwn(merged, 'provider') && merged.provider !== undefined) {
    throw new TypeError(`dsh-pure config roles.${role} with runner "easyagy" must not specify DSH provider`)
  }
  const model = validateSafeString(merged.model ?? '', `roles.${role}.model`, { allowEmpty: true })
  if (model.startsWith('-')) {
    throw new TypeError(`dsh-pure config roles.${role}.model must not start with "-"`)
  }
  const reasoningEffort = validateEffort(merged.reasoningEffort ?? 'medium', `roles.${role}.reasoningEffort`)
  const totalTimeoutSec = merged.totalTimeoutSec ?? 1200
  if (!Number.isInteger(totalTimeoutSec) || totalTimeoutSec < 30 || totalTimeoutSec > 7200) {
    throw new TypeError(`dsh-pure config roles.${role}.totalTimeoutSec must be an integer in 30..7200`)
  }
  return Object.freeze({ runner, model, reasoningEffort, totalTimeoutSec })
}

export function validateBudgetConfig(role, raw) {
  const defaults = DEFAULT_ROLE_BUDGETS[role]
  const merged = isPlainObject(raw) ? raw : defaults
  const maxModelSteps = merged.maxModelSteps ?? defaults.maxModelSteps
  const maxToolCalls = merged.maxToolCalls ?? defaults.maxToolCalls
  const maxConsecutiveErrors = merged.maxConsecutiveErrors ?? defaults.maxConsecutiveErrors
  if (!Number.isInteger(maxModelSteps) || maxModelSteps < 1 || maxModelSteps > 500) {
    throw new TypeError(`dsh-pure config budgets.${role}.maxModelSteps must be an integer in 1..500`)
  }
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 1 || maxToolCalls > 2000) {
    throw new TypeError(`dsh-pure config budgets.${role}.maxToolCalls must be an integer in 1..2000`)
  }
  if (!Number.isInteger(maxConsecutiveErrors) || maxConsecutiveErrors < 1 || maxConsecutiveErrors > 20) {
    throw new TypeError(`dsh-pure config budgets.${role}.maxConsecutiveErrors must be an integer in 1..20`)
  }
  return Object.freeze({ maxModelSteps, maxToolCalls, maxConsecutiveErrors })
}

export function normalizePureConfig(raw = {}) {
  if (raw !== null && raw !== undefined && !isPlainObject(raw)) {
    throw new TypeError('dsh-pure config must be an object')
  }
  const input = raw ?? {}
  const rolesInput = isPlainObject(input.roles) ? input.roles : {}
  const budgetsInput = isPlainObject(input.budgets) ? input.budgets : {}
  const workflowInput = isPlainObject(input.workflow) ? input.workflow : {}

  const roles = {}
  const budgets = {}
  for (const role of ROLES) {
    roles[role] = validateRoleConfig(role, rolesInput[role])
    budgets[role] = validateBudgetConfig(role, budgetsInput[role])
  }

  const defaultReviewRounds = workflowInput.defaultReviewRounds ?? DEFAULT_CONFIG.workflow.defaultReviewRounds
  const defaultDesignRounds = workflowInput.defaultDesignRounds ?? DEFAULT_CONFIG.workflow.defaultDesignRounds
  if (!Number.isInteger(defaultReviewRounds) || defaultReviewRounds < 1 || defaultReviewRounds > 20) {
    throw new TypeError('dsh-pure config workflow.defaultReviewRounds must be an integer in 1..20')
  }
  if (!Number.isInteger(defaultDesignRounds) || defaultDesignRounds < 1 || defaultDesignRounds > 20) {
    throw new TypeError('dsh-pure config workflow.defaultDesignRounds must be an integer in 1..20')
  }

  return Object.freeze({
    roles: Object.freeze(roles),
    budgets: Object.freeze(budgets),
    workflow: Object.freeze({ defaultReviewRounds, defaultDesignRounds }),
  })
}

/**
 * Build a Cordis/Schemastery discriminated-union schema with `.volatile()`
 * so Host config edits update in-place without tearing down tool restrictions.
 */
export function buildCordisConfigSchema(Schema) {
  if (!Schema || typeof Schema.object !== 'function') return null
  const markVolatile = node => (typeof node?.volatile === 'function' ? node.volatile() : node)
  const dshSubagentSchema = role => Schema.object({
    runner: Schema.const('dsh_subagent').required(),
    provider: Schema.string().default('inherit'),
    model: Schema.string().default('inherit'),
    reasoningEffort: Schema.union(EFFORTS).default(DEFAULT_CONFIG.roles[role].reasoningEffort),
  })
  const easyagySchema = role => Schema.object({
    runner: Schema.const('easyagy').required(),
    model: Schema.string().default(''),
    reasoningEffort: Schema.union(EFFORTS).default(DEFAULT_CONFIG.roles[role].reasoningEffort),
    totalTimeoutSec: Schema.natural().min(30).max(7200).default(1200),
  })
  const roleSchema = role => {
    const allowed = ROLE_ALLOWED_RUNNERS[role]
    const base = allowed.includes('easyagy')
      ? Schema.intersect([
          Schema.object({ runner: Schema.union(allowed).default(DEFAULT_CONFIG.roles[role].runner) }),
          Schema.union([dshSubagentSchema(role), easyagySchema(role)]),
        ])
      : dshSubagentSchema(role)
    return markVolatile(base)
  }
  const budgetSchema = role => markVolatile(Schema.object({
    maxModelSteps: Schema.natural().min(1).max(500).default(DEFAULT_ROLE_BUDGETS[role].maxModelSteps),
    maxToolCalls: Schema.natural().min(1).max(2000).default(DEFAULT_ROLE_BUDGETS[role].maxToolCalls),
    maxConsecutiveErrors: Schema.natural().min(1).max(20).default(DEFAULT_ROLE_BUDGETS[role].maxConsecutiveErrors),
  }))

  return markVolatile(Schema.object({
    roles: markVolatile(Schema.object(Object.fromEntries(ROLES.map(role => [role, roleSchema(role)])))),
    budgets: markVolatile(Schema.object(Object.fromEntries(ROLES.map(role => [role, budgetSchema(role)])))),
    workflow: markVolatile(Schema.object({
      defaultReviewRounds: Schema.natural().min(1).max(20).default(2),
      defaultDesignRounds: Schema.natural().min(1).max(20).default(2),
    })),
  }))
}

/**
 * Cordis plugin entry: exposes `ctx.pureConfig` with volatile in-place updates
 * and optional `configEditor.edit()` persistence.
 */
export function apply(ctx, config = {}) {
  let current = normalizePureConfig(config)
  const listeners = new Set()

  const service = {
    isVolatile: true,
    get() {
      return current
    },
    getRole(role) {
      if (!ROLES.includes(role)) throw new TypeError(`Unknown DSH-Pure role: ${String(role)}`)
      return current.roles[role]
    },
    getBudget(role) {
      if (!ROLES.includes(role)) throw new TypeError(`Unknown DSH-Pure role: ${String(role)}`)
      return current.budgets[role]
    },
    async update(nextRaw, { persist = true, entryId = 'pure-config' } = {}) {
      const validated = normalizePureConfig(nextRaw)
      if (persist) {
        const editor = ctx.get?.('configEditor')
        if (editor && typeof editor.edit === 'function') {
          await editor.edit(entryId, validated)
        }
      }
      current = validated
      for (const listener of [...listeners]) {
        try { listener(current) } catch { /* listener error must not break update */ }
      }
      return current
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

  // Support Cordis volatile config hot-reload events if emitted by host.
  ctx.on?.('config/update', next => {
    try {
      current = normalizePureConfig(next)
      for (const listener of [...listeners]) {
        try { listener(current) } catch {}
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure config rejected volatile update: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
