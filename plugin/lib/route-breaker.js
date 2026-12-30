/**
 * Lightweight in-memory circuit breaker for time-window model routing
 * (`plugin/lib/route-breaker.js`).
 *
 * Designed for single-user / low-concurrency delegation (up to 6 active shards):
 *  - `auth` (`MODEL_NOT_AUTHORIZED`): 1 failure -> 30m cooldown.
 *  - `rate_limit` (`429`, `quota`, `rate_limit`, `insufficient`, plus the rest of
 *    `QUOTA_RATE_LIMIT_RE` such as `usage limit` / `too many requests` /
 *    `concurrency limit`): 1 failure -> 60s cooldown (or parsed `Retry-After`,
 *    clamped to `maxRetryAfterMs`).
 *  - `transient` (`5xx`, `timeout`, `overloaded`, `unavailable`, `ECONNRESET`,
 *    `AGY_START_FAILED`, `AGY_TIMEOUT`): 2 consecutive failures -> 30s cooldown
 *    (90s for async settlements); a `Retry-After` here can only extend it.
 *  - Half-open probe: once `cooldownUntil <= nowMs`, the binding is eligible
 *    again; a single success resets its failure count and cooldown.
 *  - Fail-open: if every available candidate is currently in cooldown, all
 *    candidates are returned in configured order so a recovered upstream is
 *    never permanently masked.
 */
import { QUOTA_RATE_LIMIT_RE } from './model-router.js'

export const DEFAULT_BREAKER_OPTIONS = Object.freeze({
  authCooldownMs: 30 * 60_000,
  rateLimitCooldownMs: 60_000,
  transientCooldownMs: 30_000,
  asyncTransientCooldownMs: 90_000,
  transientThreshold: 2,
  minRetryAfterMs: 1_000,
  maxRetryAfterMs: 300_000,
})

const AUTH_RE = /model_not_authorized/iu
// Same rule as `isFailoverError` so a failure that can fail over is tiered consistently.
const RATE_LIMIT_RE = QUOTA_RATE_LIMIT_RE
const RETRY_AFTER_TEXT_RE = /retry[-_ ]after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?/iu

/** Extract a clamped Retry-After duration in ms from an error/result envelope, or null. */
export function parseRetryAfterMs(resultOrError, {
  minRetryAfterMs = DEFAULT_BREAKER_OPTIONS.minRetryAfterMs,
  maxRetryAfterMs = DEFAULT_BREAKER_OPTIONS.maxRetryAfterMs,
} = {}) {
  const clamp = ms => Math.min(maxRetryAfterMs, Math.max(minRetryAfterMs, Math.round(ms)))
  if (resultOrError && typeof resultOrError === 'object') {
    const directMs = resultOrError.retryAfterMs ?? resultOrError.error?.retryAfterMs ?? resultOrError.error?.info?.retryAfterMs
    if (typeof directMs === 'number' && Number.isFinite(directMs) && directMs > 0) {
      return clamp(directMs)
    }
    const directSec = resultOrError.retryAfterSec ?? resultOrError.retryAfter ?? resultOrError.error?.retryAfterSec ?? resultOrError.error?.info?.retryAfterSec
    if (typeof directSec === 'number' && Number.isFinite(directSec) && directSec > 0) {
      return clamp(directSec * 1000)
    }
    const headers = resultOrError.headers ?? resultOrError.response?.headers ?? resultOrError.error?.headers
    if (headers) {
      const raw = typeof headers.get === 'function'
        ? headers.get('retry-after')
        : (headers['retry-after'] ?? headers['Retry-After'])
      if (raw !== undefined && raw !== null) {
        const numeric = Number(raw)
        if (Number.isFinite(numeric) && numeric > 0) return clamp(numeric * 1000)
      }
    }
  }
  const text = extractText(resultOrError)
  const match = RETRY_AFTER_TEXT_RE.exec(text)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = (match[2] ?? 's').toLowerCase()
  return clamp(unit === 'ms' ? amount : amount * 1000)
}

function extractText(resultOrError) {
  const parts = []
  const push = value => {
    if (typeof value === 'string' && value.trim() !== '') parts.push(value)
  }
  if (resultOrError && typeof resultOrError === 'object') {
    push(resultOrError.error?.info?.code)
    push(resultOrError.error?.info?.name)
    push(resultOrError.error?.message)
    push(resultOrError.code)
    push(resultOrError.message)
    if (Array.isArray(resultOrError.content)) {
      for (const item of resultOrError.content) push(item?.text)
    }
  } else {
    push(resultOrError)
  }
  return parts.join('\n')
}

/**
 * Classify a failover-eligible failure into a breaker tier (`auth`,
 * `rate_limit`, or `transient`) and extract any Retry-After hint.
 * Callers should gate with `isFailoverError(resultOrError)` first.
 */
export function classifyFailoverTier(resultOrError, options = {}) {
  const text = extractText(resultOrError)
  const retryAfterMs = parseRetryAfterMs(resultOrError, options)
  if (AUTH_RE.test(text)) return { kind: 'auth', retryAfterMs }
  if (RATE_LIMIT_RE.test(text)) return { kind: 'rate_limit', retryAfterMs }
  return { kind: 'transient', retryAfterMs }
}

/**
 * Canonical key for a concrete provider/model binding. Intentionally keyed
 * by `provider + model` (ignoring `reasoningEffort`/`totalTimeoutSec`) so
 * upstream quota/auth outages cool down the underlying model across tiers.
 */
export function breakerKeyOf(binding) {
  if (!binding || typeof binding !== 'object') return ''
  return `${binding.provider ?? ''}\u0000${binding.model ?? ''}`
}

export function createRouteBreaker(options = {}) {
  const cfg = { ...DEFAULT_BREAKER_OPTIONS, ...options }
  const now = typeof options.now === 'function' ? options.now : (() => Date.now())
  const states = new Map()

  const isCoolingDown = (binding, nowMs = now()) => {
    const key = typeof binding === 'string' ? binding : breakerKeyOf(binding)
    const state = states.get(key)
    return state !== undefined && state.cooldownUntil > nowMs
  }

  const recordSuccess = (binding) => {
    const key = typeof binding === 'string' ? binding : breakerKeyOf(binding)
    if (key) states.delete(key)
  }

  const recordFailure = (binding, resultOrError, nowMs = now(), failureOpts = {}) => {
    const key = typeof binding === 'string' ? binding : breakerKeyOf(binding)
    if (!key) return null
    const tier = classifyFailoverTier(resultOrError, cfg)
    const prev = states.get(key)
    const consecutiveFails = (prev?.consecutiveFails ?? 0) + 1
    let cooldownMs = 0
    if (tier.kind === 'auth') {
      cooldownMs = cfg.authCooldownMs
    } else if (tier.kind === 'rate_limit') {
      cooldownMs = tier.retryAfterMs ?? cfg.rateLimitCooldownMs
    } else if (consecutiveFails >= cfg.transientThreshold) {
      const baseTransientCooldown = failureOpts?.asyncSettlement === true
        ? cfg.asyncTransientCooldownMs
        : cfg.transientCooldownMs
      cooldownMs = tier.retryAfterMs !== null
        ? Math.max(baseTransientCooldown, tier.retryAfterMs)
        : baseTransientCooldown
    }
    const prevUntil = prev?.cooldownUntil ?? 0
    const next = {
      consecutiveFails,
      kind: tier.kind,
      lastFailureAt: nowMs,
      cooldownUntil: cooldownMs > 0 ? Math.max(nowMs + cooldownMs, prevUntil) : prevUntil,
    }
    states.set(key, next)
    return { ...next, cooldownMs }
  }

  /**
   * Filter ordered bindings by optional external veto (`canAttempt`) and active
   * cooldowns. When every veto-surviving binding is cooling down, fails open by
   * returning all veto-surviving bindings in original order.
   */
  const selectCandidates = (ordered, { nowMs = now(), canAttempt = null } = {}) => {
    const eligible = []
    const vetoed = []
    for (const binding of ordered ?? []) {
      if (typeof canAttempt === 'function') {
        let allowed = true
        try {
          allowed = canAttempt(binding) !== false
        } catch {
          allowed = false
        }
        if (!allowed) {
          vetoed.push(binding)
          continue
        }
      }
      eligible.push(binding)
    }
    const ready = []
    const coolingDown = []
    for (const binding of eligible) {
      if (isCoolingDown(binding, nowMs)) coolingDown.push(binding)
      else ready.push(binding)
    }
    if (ready.length > 0) {
      return { candidates: ready, skippedCoolingDown: coolingDown, vetoed, allCoolingDown: false }
    }
    return { candidates: eligible, skippedCoolingDown: [], vetoed, allCoolingDown: eligible.length > 0 }
  }

  const snapshot = (nowMs = now()) => {
    const out = {}
    for (const [key, state] of states) {
      out[key] = {
        ...state,
        coolingDown: state.cooldownUntil > nowMs,
        remainingMs: Math.max(0, state.cooldownUntil - nowMs),
      }
    }
    return out
  }

  const clear = () => { states.clear() }

  return {
    isCoolingDown,
    recordSuccess,
    recordFailure,
    selectCandidates,
    snapshot,
    clear,
  }
}
