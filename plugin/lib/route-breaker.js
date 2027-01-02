/**
 * Lightweight in-memory circuit breaker for time-window model routing
 * (`plugin/lib/route-breaker.js`).
 *
 * Designed for single-user / low-concurrency delegation (up to 6 active shards):
 *  - `auth` (`MODEL_NOT_AUTHORIZED`): 1 failure -> 30m cooldown; eligible again
 *    as soon as the cooldown expires (no active probe).
 *  - `rate_limit` (`429`, `quota`, `rate_limit`, `insufficient`, plus the rest of
 *    `QUOTA_RATE_LIMIT_RE` such as `usage limit` / `too many requests` /
 *    `concurrency limit`): 1 failure -> 60s cooldown (or parsed `Retry-After`,
 *    clamped to `maxRetryAfterMs`); eligible again once it expires.
 *  - `transient` (`5xx`, `timeout`, `overloaded`, `unavailable`, `ECONNRESET`,
 *    `AGY_START_FAILED`, `AGY_TIMEOUT`, provider empty replies):
 *    `transientThreshold` (3) consecutive failures *eject* the binding
 *    immediately — it never auto-expires on a timer: while ejected, every new
 *    dispatch skips it. Once `transientProbeIntervalMs` (5m) has passed, the next
 *    dispatch runs a lightweight pre-check probe against the currently resolved
 *    preferred candidate before selecting (never using the real dispatch as the
 *    probe). Probe success clears the state (preferred again); probe failure
 *    keeps it ejected and pushes the next probe 5 minutes out (the real dispatch
 *    falls back to the next candidate, no extra failure count). When a binding
 *    cannot be probed, callers release the probe marker and the binding degrades
 *    to "next real dispatch after the window is a half-open attempt".
 *  - Fail-open: if every available candidate is currently blocked, all
 *    candidates are returned in configured order so a recovered upstream is
 *    never permanently masked.
 */
import { QUOTA_RATE_LIMIT_RE } from './model-router.js'

export const DEFAULT_BREAKER_OPTIONS = Object.freeze({
  authCooldownMs: 30 * 60_000,
  rateLimitCooldownMs: 60_000,
  transientThreshold: 3,
  transientWindowMs: 15 * 60_000,
  transientProbeIntervalMs: 5 * 60_000,
  minRetryAfterMs: 1_000,
  maxRetryAfterMs: 300_000,
})

const AUTH_RE = /model_not_authorized/iu
// Same rule as `isFailoverError` so a failure that can fail over is tiered consistently.
const RATE_LIMIT_RE = QUOTA_RATE_LIMIT_RE
const RETRY_AFTER_TEXT_RE = /retry[-_ ]after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?/iu
const NUMERIC_RETRY_AFTER_RE = /^\d+(?:\.\d+)?$/u
const RETRY_AFTER_HTTP_DATE_RE = /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT\b/u

/** Extract a clamped Retry-After duration in ms from an error/result envelope, or null. */
export function parseRetryAfterMs(resultOrError, {
  minRetryAfterMs = DEFAULT_BREAKER_OPTIONS.minRetryAfterMs,
  maxRetryAfterMs = DEFAULT_BREAKER_OPTIONS.maxRetryAfterMs,
  nowMs = Date.now(),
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
        if (typeof raw === 'number') {
          return Number.isFinite(raw) && raw > 0 ? clamp(raw * 1000) : null
        }
        if (typeof raw === 'string') {
          const trimmed = raw.trim()
          if (trimmed === '') return null
          if (NUMERIC_RETRY_AFTER_RE.test(trimmed)) {
            const numeric = Number(trimmed)
            return Number.isFinite(numeric) && numeric > 0 ? clamp(numeric * 1000) : null
          }
          const parsedDate = Date.parse(trimmed)
          if (!Number.isFinite(parsedDate)) return null
          const delta = parsedDate - nowMs
          return delta > 0 ? clamp(delta) : null
        }
        return null
      }
    }
  }
  const text = extractText(resultOrError)
  const match = RETRY_AFTER_TEXT_RE.exec(text)
  if (match) {
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount <= 0) return null
    const unit = (match[2] ?? 's').toLowerCase()
    return clamp(unit === 'ms' ? amount : amount * 1000)
  }
  const dateMatch = RETRY_AFTER_HTTP_DATE_RE.exec(text)
  if (!dateMatch) return null
  const parsedDate = Date.parse(dateMatch[0])
  if (!Number.isFinite(parsedDate)) return null
  const delta = parsedDate - nowMs
  return delta > 0 ? clamp(delta) : null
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
  const keyOf = binding => (typeof binding === 'string' ? binding : breakerKeyOf(binding))

  const isBlocked = (state, nowMs) => {
    if (state == null) return false
    if (state.cooldownUntil > nowMs) return true
    if (state.ejected === true) {
      // Ejected never auto-expires: blocked until the probe window is reached,
      // and while a pre-check probe is in flight.
      return nowMs < state.nextProbeAt || state.probe != null
    }
    return false
  }

  const isCoolingDown = (binding, nowMs = now()) => isBlocked(states.get(keyOf(binding)), nowMs)

  const recordSuccess = (binding) => {
    const key = keyOf(binding)
    if (!key) return
    const state = states.get(key)
    // Never let a settling old run erase an in-flight pre-check probe (or its
    // pending result): the bounded probe settles the state via `completeProbe`
    // / `releaseProbe`.
    if (state?.probe != null) return
    states.delete(key)
  }

  const recordFailure = (binding, resultOrError, nowMs = now()) => {
    const key = keyOf(binding)
    if (!key) return null
    const tier = classifyFailoverTier(resultOrError, { ...cfg, nowMs })
    const prev = states.get(key)
    const prevTransientFails = prev?.transientFails ?? 0
    const prevLastTransientAt = prev?.lastTransientFailureAt ?? null
    const wasEjected = prev?.ejected === true
    const windowElapsed = wasEjected && nowMs >= (prev.nextProbeAt ?? 0)
    let transientFails = prevTransientFails
    let lastTransientFailureAt = prevLastTransientAt
    if (tier.kind === 'transient') {
      transientFails = (!wasEjected && prevLastTransientAt !== null && (nowMs - prevLastTransientAt) > cfg.transientWindowMs)
        ? 1
        : prevTransientFails + 1
      lastTransientFailureAt = nowMs
    }
    const consecutiveFails = transientFails
    let cooldownMs = 0
    if (tier.kind === 'auth') {
      cooldownMs = cfg.authCooldownMs
    } else if (tier.kind === 'rate_limit') {
      cooldownMs = tier.retryAfterMs ?? cfg.rateLimitCooldownMs
    } else if (transientFails >= cfg.transientThreshold) {
      // An in-window failure from an already-dispatched run keeps the base
      // cooldown at 0 so it never pushes `cooldownUntil` past the scheduled
      // probe (which would delay the actual probe via `isBlocked`/`probeDue`);
      // a `Retry-After` hint is still only ever an extension.
      const transientBase = (!wasEjected || windowElapsed) ? cfg.transientProbeIntervalMs : 0
      cooldownMs = tier.retryAfterMs !== null
        ? Math.max(transientBase, tier.retryAfterMs)
        : transientBase
    }
    const opening = tier.kind === 'transient' && transientFails >= cfg.transientThreshold
    const ejected = wasEjected || opening
    // A failure from an already-dispatched run inside the ejection window must
    // not push the scheduled probe out; a failure at/after the probe window
    // (degraded half-open real attempt) pushes it another full interval.
    const nextProbeAt = (opening && !wasEjected) || (wasEjected && windowElapsed)
      ? nowMs + cfg.transientProbeIntervalMs
      : (prev?.nextProbeAt ?? 0)
    const prevUntil = prev?.cooldownUntil ?? 0
    const next = {
      consecutiveFails,
      transientFails,
      lastTransientFailureAt,
      kind: tier.kind,
      lastFailureAt: nowMs,
      // `cooldownUntil === 0` means the binding is only counting (not open).
      cooldownUntil: cooldownMs > 0 ? Math.max(nowMs + cooldownMs, prevUntil) : prevUntil,
      ejected,
      nextProbeAt,
      // Keep an in-flight probe marker: a settling old run must not clear it.
      probe: prev?.probe ?? null,
    }
    states.set(key, next)
    return { ...next, cooldownMs }
  }

  /** True when the binding is ejected and its 5-minute probe window is due. */
  const probeDue = (binding, nowMs = now()) => {
    const state = states.get(keyOf(binding))
    return state?.ejected === true
      && state.probe == null
      && nowMs >= state.nextProbeAt
      && nowMs >= state.cooldownUntil
  }

  /**
   * Claim the single-flight pre-check probe for `binding`. Returns false when
   * the probe is not due or one is already in flight.
   */
  const beginProbe = (binding, nowMs = now()) => {
    const key = keyOf(binding)
    if (!key || !probeDue(binding, nowMs)) return false
    const state = states.get(key)
    states.set(key, { ...state, probe: { startedAt: nowMs } })
    return true
  }

  /**
   * Settle a claimed probe: `ok === true` clears the binding state; a failed
   * probe keeps the binding ejected, clears the marker and pushes the next
   * probe/cooldown 5 minutes out without incrementing `consecutiveFails`.
   */
  const completeProbe = (binding, { ok, nowMs = now() } = {}) => {
    const key = keyOf(binding)
    const state = key ? states.get(key) : undefined
    if (!state) return
    if (ok === true) {
      states.delete(key)
      return
    }
    states.set(key, {
      ...state,
      probe: null,
      nextProbeAt: Math.max(nowMs + cfg.transientProbeIntervalMs, state.nextProbeAt ?? 0),
      cooldownUntil: Math.max(nowMs + cfg.transientProbeIntervalMs, state.cooldownUntil ?? 0),
      lastFailureAt: nowMs,
    })
  }

  /**
   * Drop only the probe marker. Used when a binding cannot be probed
   * (`unsupported`): the ejection/count stay, but once the window is due
   * `isBlocked` turns false so the next real dispatch acts as a half-open retry.
   */
  const releaseProbe = (binding) => {
    const key = keyOf(binding)
    const state = key ? states.get(key) : undefined
    if (!state || state.probe == null) return
    states.set(key, { ...state, probe: null })
  }

  /**
   * Filter ordered bindings by optional external veto (`canAttempt`) and the
   * blocked state (cooldown, ejection window, or in-flight probe). When every
   * veto-surviving binding is blocked, fails open by returning all
   * veto-surviving bindings in configured order.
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
    const skippedCoolingDown = []
    for (const binding of eligible) {
      if (isBlocked(states.get(keyOf(binding)), nowMs)) skippedCoolingDown.push(binding)
      else ready.push(binding)
    }
    if (ready.length > 0) {
      return { candidates: ready, skippedCoolingDown, vetoed, allCoolingDown: false }
    }
    return { candidates: eligible, skippedCoolingDown: [], vetoed, allCoolingDown: eligible.length > 0 }
  }

  const snapshot = (nowMs = now()) => {
    const out = {}
    for (const [key, state] of states) {
      const blockUntil = state.ejected === true
        ? Math.max(state.nextProbeAt ?? 0, state.cooldownUntil ?? 0)
        : (state.cooldownUntil ?? 0)
      out[key] = {
        ...state,
        coolingDown: isBlocked(state, nowMs),
        probing: state.probe != null,
        remainingMs: Math.max(0, blockUntil - nowMs),
      }
    }
    return out
  }

  const clear = () => { states.clear() }

  return {
    isCoolingDown,
    recordSuccess,
    recordFailure,
    probeDue,
    beginProbe,
    completeProbe,
    releaseProbe,
    selectCandidates,
    snapshot,
    clear,
  }
}
