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
 * Zoned wall-clock parts for `nowMs` in `timeZone` (omitted = host time zone).
 * The ISO weekday is derived from `Date.UTC(y, m-1, d)` rather than a locale
 * `weekday` name, so it cannot drift with the host locale. Throws when
 * `timeZone` is not a valid IANA zone (callers report `INVALID_TIMEZONE`).
 */
export function getZonedParts(nowMs, timeZone) {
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

/** Provider-ready binding for one entry: never `'auto'`, effort falls back to the role's. */
function bindingOf(entry, roleConfig) {
  const binding = {
    provider: entry.provider,
    model: entry.model ?? '',
    reasoningEffort: entry.reasoningEffort ?? roleConfig?.reasoningEffort ?? 'inherit',
  }
  if (entry.provider === 'agy') {
    binding.totalTimeoutSec = entry.totalTimeoutSec ?? AGY_DEFAULT_TIMEOUT_SEC
  }
  return Object.freeze(binding)
}

/**
 * Resolve one delegation call: route name -> available entries in configured
 * order -> binding list. Returns `{ ok: true, binding, trace }` or
 * `{ ok: false, code, message }` with `code` in NO_MODEL / NO_ROUTE /
 * INVALID_TIMEZONE. `trace.candidates` keeps the configured order of the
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
  const timeZone = modelDef.timeZone
  let zoned
  try {
    zoned = getZonedParts(nowMs, timeZone)
  } catch (error) {
    return {
      ok: false,
      code: 'INVALID_TIMEZONE',
      message: `逻辑模型 "${logicalModel}" 的 timeZone "${String(timeZone)}" 无效：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const eligible = availableEntries(modelDef.entries, zoned)
  // Only reachable from a hand-built/stale `models` object: a validated config
  // always carries an always-available entry, so this set is never empty.
  if (eligible.length === 0) {
    return { ok: false, code: 'NO_ROUTE', message: `角色 ${String(role)} 的路由 "${logicalModel}" 在当前时段没有可用条目（至少保留一条始终可用的条目）` }
  }
  const ordered = eligible.map(entry => bindingOf(entry, roleConfig))
  return {
    ok: true,
    binding: ordered[0],
    trace: {
      logicalModel,
      candidates: [...eligible],
      ordered,
      timeZone: timeZone ?? null,
    },
  }
}

/**
 * First minute boundary (at or after `nowMs`) whose available entry set differs
 * from the set available now; `null` when no change occurs inside the scan
 * window.
 */
export function nextSwitchAt({ models, logicalModel, nowMs }) {
  const modelDef = models && typeof models === 'object' && Object.hasOwn(models, logicalModel)
    ? models[logicalModel]
    : undefined
  if (!modelDef || !Number.isFinite(nowMs)) return null
  const entries = Array.isArray(modelDef.entries) ? modelDef.entries : []
  if (entries.length === 0) return null
  const timeZone = modelDef.timeZone
  // The available set is signed by the ordered indexes of the matching entries.
  const signatureAt = ms => entries
    .flatMap((entry, index) => (matchEntry(entry, getZonedParts(ms, timeZone)) ? [index] : []))
    .join(',')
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
  'MISSING_PARENT_SESSION',
  'CHILD_ID_MISMATCH',
  'UNKNOWN_ROLE',
  'SUBAGENTS_UNAVAILABLE',
])
// Quota/unavailability class failures are worth another candidate. Matched
// case-insensitively; `MODEL_NOT_AUTHORIZED` means "this candidate is not
// delegatable", `AGY_START_FAILED` is the only switchable agy failure (runtime
// failures settle asynchronously after a success envelope).
const FAILOVER_PATTERNS = Object.freeze([
  /\b429\b/u,
  /quota/u,
  /rate[ _-]?limit/u,
  /insufficient/u,
  /unavailable/u,
  /overloaded/u,
  /\b50[0234]\b/u,
  /econnreset/u,
  /etimedout/u,
  /timeout/u,
  /agy_start_failed/u,
  /agy_timeout/u,
  /model_not_authorized/u,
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
 * Read-only per-role routing summary shared by `pure_get_config` and the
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
        nextSwitchAt: nextSwitchAt({ models, logicalModel: plan.trace.logicalModel, nowMs }),
      }
    } catch (error) {
      routing[role] = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  return routing
}
