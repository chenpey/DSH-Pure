/**
 * Time-window model router (`plugin/lib/model-router.js`).
 *
 * Pure functions, no IO and no service access: `plugin/role-delegation.js`
 * calls `resolveRouting` on every delegation so a routing decision is never
 * baked into the loaded config. Layering:
 *   `roles.<role>` (`provider: 'auto'` + route name) -> `models.<name>` ->
 *   ordered `entries`, each a real `provider`/`model` binding with optional
 *   `days`/`windows` availability (order = priority and failover order).
 */
import { CONFIG_ROLES } from '../config.js'

const MINUTE_MS = 60_000
const MINUTES_PER_DAY = 1440
// Mirrors `AGY_DEFAULT_TIMEOUT_SEC` in `plugin/config.js`; agy entries are
// validated with this default, so this only covers hand-built routers inputs.
const AGY_DEFAULT_TIMEOUT_SEC = 1200
const HH_MM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/u
/**
 * Routing windows are always evaluated in Beijing time (UTC+8, no DST) and are
 * not configurable.
 */
export const ROUTING_TIME_ZONE = 'Asia/Shanghai'
// Asia/Shanghai has had no DST since 1991, so its wall clock is `nowMs + 8h`
// read as UTC. Routing scans `nextSwitchAt` minute by minute, and this plain
// arithmetic is two orders of magnitude cheaper than `Intl.DateTimeFormat`.
const SHANGHAI_OFFSET_MS = 8 * 60 * MINUTE_MS

// `shortcut: 8 天扫描窗口、分钟粒度` — enough to cross any DST/day-of-week
// boundary; upgrade to an analytic route-boundary solve if configs ever need
// longer lookahead.
const MAX_SWITCH_SCAN_DAYS = 8

/** `'HH:MM'` (00:00..23:59) -> minutes since local midnight; invalid -> null. */
export function parseHhMm(text) {
  if (typeof text !== 'string') return null
  const match = HH_MM_RE.exec(text)
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

/**
 * `[start, end)` window match. Omitted/empty `windows` means all day; a window
 * with `start > end` spans midnight (`t >= start || t < end`).
 */
export function matchTimeWindow(windows, minutes) {
  if (windows === undefined || windows === null) return true
  if (!Array.isArray(windows)) return false
  if (windows.length === 0) return true
  if (!Number.isFinite(minutes)) return false
  for (const window of windows) {
    if (!Array.isArray(window) || window.length !== 2) continue
    const start = parseHhMm(window[0])
    const end = parseHhMm(window[1])
    if (start === null || end === null || start === end) continue
    if (start < end) {
      if (minutes >= start && minutes < end) return true
    } else if (minutes >= start || minutes < end) {
      return true
    }
  }
  return false
}

// One formatter per time zone: `nextSwitchAt` walks minutes, so rebuilding the
// formatter per call would dominate routing cost.
const formatterCache = new Map()
function formatterFor(timeZone) {
  const key = timeZone === undefined || timeZone === null ? '' : String(timeZone)
  let formatter = formatterCache.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      ...(key === '' ? {} : { timeZone: key }),
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    formatterCache.set(key, formatter)
  }
  return formatter
}

/**
 * Zoned wall-clock parts for `nowMs` in `timeZone` (omitted = `ROUTING_TIME_ZONE`).
 * The ISO weekday is derived from `Date.UTC(y, m-1, d)` rather than a locale
 * `weekday` name, so it cannot drift with the host locale. Throws a RangeError
 * for a non-finite / non-number `nowMs` (both paths agree) and when an
 * explicitly passed `timeZone` is not a valid IANA zone. `ROUTING_TIME_ZONE`
 * takes the fixed-offset fast path; any other zone goes through `Intl`.
 */
export function getZonedParts(nowMs, timeZone = ROUTING_TIME_ZONE) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new RangeError('Invalid time value')
  }
  if (timeZone === ROUTING_TIME_ZONE) {
    const zoned = new Date(nowMs + SHANGHAI_OFFSET_MS)
    return {
      isoWeekday: ((zoned.getUTCDay() + 6) % 7) + 1,
      minutes: zoned.getUTCHours() * 60 + zoned.getUTCMinutes(),
    }
  }
  const parts = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(nowMs))) {
    parts[part.type] = part.value
  }
  const year = Number(parts.year)
  const month = Number(parts.month)
  const day = Number(parts.day)
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return {
    isoWeekday: ((weekday + 6) % 7) + 1,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  }
}

/** An entry is available when its `days` AND its `windows` both match (absent = any). */
export function matchEntry(entry, zoned) {
  if (!entry || typeof entry !== 'object') return false
  const hasDays = Array.isArray(entry.days) && entry.days.length > 0
  const hasWindows = Array.isArray(entry.windows) && entry.windows.length > 0
  if (!hasDays && !hasWindows) return true
  if (hasDays && !entry.days.includes(zoned.isoWeekday)) return false
  if (hasWindows && !matchTimeWindow(entry.windows, zoned.minutes)) return false
  return true
}

/** Every entry available at `zoned`, in configured order (first = preferred). */
export function availableEntries(entries, zoned) {
  return Array.isArray(entries) ? entries.filter(entry => matchEntry(entry, zoned)) : []
}

/** Identity of one entry's resolved target: same key = same dispatch attempt. */
function bindingKeyOf(entry) {
  return [entry.provider, entry.model ?? '', entry.reasoningEffort ?? '', entry.totalTimeoutSec ?? '', entry.stallTimeoutSec ?? ''].join('\u0000')
}

/** Provider-ready binding for one entry: never `'auto'`, effort falls back to the role's. */
function bindingOf(entry, roleConfig) {
  const binding = {
    provider: entry.provider,
    model: entry.model ?? '',
    reasoningEffort: entry.reasoningEffort ?? roleConfig?.reasoningEffort ?? 'inherit',
  }
  if (entry.provider === 'agy') {
    binding.totalTimeoutSec = entry.totalTimeoutSec ?? AGY_DEFAULT_TIMEOUT_SEC
    if (entry.stallTimeoutSec !== undefined) binding.stallTimeoutSec = entry.stallTimeoutSec
  }
  return Object.freeze(binding)
}

/**
 * Resolve one delegation call: route name -> available entries in configured
 * order -> binding list. Returns `{ ok: true, binding, trace }` or
 * `{ ok: false, code, message }` with `code` in NO_MODEL / NO_ROUTE.
 * `trace.candidates` keeps the configured order of the
 * entries available now, and `trace.ordered` holds the same entries as
 * ready-to-use frozen bindings; `trace.ordered[0]` is the preferred attempt and
 * the rest is the failover order of this call.
 */
export function resolveRouting({ roleConfig, models, nowMs, role }) {
  const logicalModel = typeof roleConfig?.model === 'string' ? roleConfig.model : ''
  const modelDef = models && typeof models === 'object' && Object.hasOwn(models, logicalModel)
    ? models[logicalModel]
    : undefined
  if (!modelDef) {
    return { ok: false, code: 'NO_MODEL', message: `角色 ${String(role)} 引用的逻辑模型 "${logicalModel}" 未在 models 中定义` }
  }
  // Always Beijing time (UTC+8, no DST).
  const zoned = getZonedParts(nowMs)
  // Resolve every available entry to its final binding first: two entries that
  // would dispatch the exact same target (a duplicated rule line, or one line
  // spelling out the role's effort and one omitting it) are one candidate —
  // retrying the same target inside one failover chain only burns attempts.
  const seenBindings = new Set()
  const candidates = []
  const ordered = []
  for (const entry of availableEntries(modelDef.entries, zoned)) {
    const binding = bindingOf(entry, roleConfig)
    const key = bindingKeyOf(binding)
    if (seenBindings.has(key)) continue
    seenBindings.add(key)
    candidates.push(entry)
    ordered.push(binding)
  }
  // Only reachable from a hand-built/stale `models` object: a validated config
  // always carries an always-available entry, so this set is never empty.
  if (ordered.length === 0) {
    return { ok: false, code: 'NO_ROUTE', message: `角色 ${String(role)} 的路由 "${logicalModel}" 在当前时段没有可用条目（至少保留一条始终可用的条目）` }
  }
  return {
    ok: true,
    binding: ordered[0],
    trace: {
      logicalModel,
      candidates,
      ordered,
      timeZone: ROUTING_TIME_ZONE,
    },
  }
}

/**
 * First minute boundary (at or after `nowMs`) whose *preferred binding* differs
 * from the one resolved now; `null` when no change occurs inside the scan
 * window. Comparing the resolved target (not the raw available index set) keeps
 * a route that spells one model as several complementary spans (e.g. weekday
 * off-peak `1-5 12:00-14:00,18:00-09:00` + `6-7 *`) from reporting a fake switch
 * at midnight when the same provider/model simply continues.
 */
export function nextSwitchAt({ models, logicalModel, nowMs, roleConfig = null }) {
  const modelDef = models && typeof models === 'object' && Object.hasOwn(models, logicalModel)
    ? models[logicalModel]
    : undefined
  if (!modelDef || !Number.isFinite(nowMs)) return null
  const entries = Array.isArray(modelDef.entries) ? modelDef.entries : []
  if (entries.length === 0) return null
  // The resolved target is signed by the first available entry's normalized binding
  // so explicit defaults and omitted inherited fields produce the same signature.
  const signatureAt = ms => {
    const zoned = getZonedParts(ms)
    const first = entries.find(entry => matchEntry(entry, zoned))
    return first ? bindingKeyOf(bindingOf(first, roleConfig)) : ''
  }
  const start = Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS
  // Baseline is the set available *now*: with the rounded-up minute as the
  // baseline, a switch within the last 59 seconds (08:59:37 -> 09:00) would be
  // reported as the following one.
  const current = signatureAt(nowMs)
  const limit = start + MAX_SWITCH_SCAN_DAYS * MINUTES_PER_DAY * MINUTE_MS
  for (let ms = start; ms <= limit; ms += MINUTE_MS) {
    if (signatureAt(ms) !== current) return ms
  }
  return null
}

// Blacklist wins over the whitelist: these failures are caller/config/concurrency
// problems, so trying another provider would hide the real cause.
const NON_FAILOVER_CODES = Object.freeze([
  'INVALID_ARGS',
  'INVALID_ROLE',
  'INVALID_CWD',
  'INVALID_CONFIG',
  'STORAGE_ERROR',
  'CONCURRENCY_LIMIT_REACHED',
  'WRITESET_CONFLICT',
  'MISSING_PARENT_SESSION',
  'CHILD_ID_MISMATCH',
  'UNKNOWN_ROLE',
  'SUBAGENTS_UNAVAILABLE',
  'AGY_FORBIDDEN_TOOL',
])
// Quota / rate-limit class wording, shared by `isFailoverError` and the
// `route-breaker.js` `rate_limit` tier so one rule decides both. No `g` flag:
// a stateful regex would alternate `.test` results. `usage[ _-]?limit` covers
// `GoUsageLimitError`, `FreeUsageLimitError` and "Monthly usage limit reached";
// bare "limit reached/exceeded" is deliberately absent so `max_tokens` and
// context-window wording never match.
export const QUOTA_RATE_LIMIT_RE = /\b429\b|quota|rate[ _-]?limit|usage[ _-]?limit|insufficient|too many (?:requests|concurrent)|concurrency[ _-]?limit|available balance|out of (?:budget|credits?|balance)|balance[ _-]?(?:exhausted|depleted)/iu
// Quota/unavailability class failures are worth another candidate. Matched
// case-insensitively; `MODEL_NOT_AUTHORIZED` means "this candidate is not
// delegatable", `AGY_START_FAILED` is the only switchable agy failure (runtime
// failures settle asynchronously after a success envelope).
const FAILOVER_PATTERNS = Object.freeze([
  QUOTA_RATE_LIMIT_RE,
  // Open Design amr-link wraps relay/upstream failures as HTTP 400 with
  // `[code=upstream_error]`: a server-side transient, not a request-shape 400.
  /\[code=upstream_error\]/u,
  /unavailable/u,
  /overloaded/u,
  // 500/502/503/504 plus the Cloudflare gateway 5xx family 520-526 (521/523
  // included; 501/505 are deliberately absent).
  /\b5(?:0[0234]|2[0-6])\b/u,
  // Bare `SERVER` settlement code: `failureText` joins code and message with
  // `\n`, so `^server$` only matches a standalone code line, never the word
  // "server" inside prose.
  /^server$/mu,
  // Same standalone-code-line rule for the other `provider_transient` codes
  // declared in `dsh-subagent-provider.js` (`transport` / `stream_closed`):
  // without these a host diagnostic carrying only those codes never fails over
  // and never feeds the breaker.
  /^transport$/mu,
  /^stream_closed$/mu,
  // 521 wording: "connection was refused" / "connection refused".
  /connection.{0,12}refused/u,
  /econnreset/u,
  /etimedout/u,
  /timeout/u,
  /agy_start_failed/u,
  /agy_timeout/u,
  /model_not_authorized/u,
  // Provider-side empty reply: DSH subagents settle asynchronously, so these
  // surface only via the settlement envelope (errorCode / stopReason / message).
  /pi_ai_error/u,
  /empty_reply/u,
  /empty reply/u,
])

function failureText(resultOrError) {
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
 * True when a delegation failure is a quota/unavailability class error that the
 * next candidate may survive. Unlisted failures return false (no failover).
 */
export function isFailoverError(resultOrError) {
  const text = failureText(resultOrError).toLowerCase()
  if (text === '') return false
  if (NON_FAILOVER_CODES.some(code => text.includes(code.toLowerCase()))) return false
  return FAILOVER_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * Read-only per-role routing summary shared by `easydev_get_config` and the
 * settings RPC `config/get`. Direct roles are `null`; a role whose routing
 * cannot be evaluated reports `{ error }` so callers still succeed.
 */
export function buildRoutingSummary(config, nowMs) {
  const models = config?.models
  const routing = {}
  for (const role of CONFIG_ROLES) {
    const roleCfg = config?.roles?.[role]
    if (!roleCfg || roleCfg.provider !== 'auto') {
      routing[role] = null
      continue
    }
    try {
      const plan = resolveRouting({ roleConfig: roleCfg, models, nowMs, role })
      if (!plan.ok) {
        routing[role] = { error: plan.message }
        continue
      }
      routing[role] = {
        route: plan.trace.logicalModel,
        candidates: plan.trace.ordered.map(binding => ({ provider: binding.provider, model: binding.model })),
        resolved: plan.binding,
        nextSwitchAt: nextSwitchAt({ models, logicalModel: plan.trace.logicalModel, nowMs, roleConfig: roleCfg }),
      }
    } catch (error) {
      routing[role] = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  return routing
}
