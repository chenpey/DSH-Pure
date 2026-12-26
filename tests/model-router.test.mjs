/**
 * Regression contract for the pure model router (`plugin/lib/model-router.js`):
 * window matching, zoned time parts, route picking, sticky candidate rotation,
 * routing resolution, next switch calculation and the failover classifier.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getZonedParts,
  isFailoverError,
  matchRoute,
  matchTimeWindow,
  nextSwitchAt,
  orderCandidates,
  parseHhMm,
  pickRoute,
  resolveRouting,
} from '../plugin/lib/model-router.js'
import { normalizePureConfig } from '../plugin/config.js'

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
// Asia/Shanghai has no DST, so local wall-clock -> epoch ms is plain arithmetic.
const shanghaiMs = (y, m, d, hour, minute = 0) => Date.UTC(y, m - 1, d, hour, minute) - SHANGHAI_OFFSET_MS

const routes = () => [
  {
    name: 'weekday-peak',
    days: [1, 2, 3, 4, 5],
    windows: [['09:00', '12:00'], ['14:00', '18:00']],
    candidates: [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-eco-1214' }],
  },
  { name: 'night', windows: [['22:00', '02:00']], candidates: [{ provider: 'agy', model: 'gemini-helium-high' }] },
  { name: 'off-peak', candidates: [{ provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' }] },
]

test('parseHhMm accepts only 00:00..23:59 "HH:MM" and returns minutes', () => {
  assert.equal(parseHhMm('00:00'), 0)
  assert.equal(parseHhMm('09:00'), 540)
  assert.equal(parseHhMm('18:30'), 1110)
  assert.equal(parseHhMm('23:59'), 1439)
  for (const bad of ['24:00', '9:00', '09:60', '0900', '09:00:00', '', null, undefined, 930, {}]) {
    assert.equal(parseHhMm(bad), null, `parseHhMm(${JSON.stringify(bad)}) must be null`)
  }
})

test('matchTimeWindow is left-closed/right-open, spans midnight, and treats omitted windows as all day', () => {
  const morning = [['09:00', '12:00']]
  assert.equal(matchTimeWindow(morning, parseHhMm('09:00')), true, 'start is inclusive')
  assert.equal(matchTimeWindow(morning, parseHhMm('11:59')), true)
  assert.equal(matchTimeWindow(morning, parseHhMm('12:00')), false, 'end is exclusive')
  assert.equal(matchTimeWindow(morning, parseHhMm('08:59')), false)

  const night = [['22:00', '02:00']]
  assert.equal(matchTimeWindow(night, parseHhMm('22:00')), true)
  assert.equal(matchTimeWindow(night, parseHhMm('23:59')), true)
  assert.equal(matchTimeWindow(night, parseHhMm('00:00')), true)
  assert.equal(matchTimeWindow(night, parseHhMm('01:59')), true)
  assert.equal(matchTimeWindow(night, parseHhMm('02:00')), false)
  assert.equal(matchTimeWindow(night, parseHhMm('12:00')), false)

  assert.equal(matchTimeWindow(undefined, 0), true, 'omitted windows = all day')
  assert.equal(matchTimeWindow([], 1439), true, 'empty windows = all day')
  // Several windows: any match wins; unparsable spans are ignored, never widened.
  assert.equal(matchTimeWindow([['09:00', '12:00'], ['14:00', '18:00']], parseHhMm('14:30')), true)
  assert.equal(matchTimeWindow([['09:00', '12:00'], ['14:00', '18:00']], parseHhMm('13:00')), false)
  assert.equal(matchTimeWindow([['9:00', '12:00']], parseHhMm('10:00')), false)
})

test('matchRoute requires days AND windows to match, and a route without either matches everything', () => {
  const [weekdayPeak, night, offPeak] = routes()
  const mondayMorning = getZonedParts(shanghaiMs(2024, 3, 4, 10), 'Asia/Shanghai')
  const saturdayMorning = getZonedParts(shanghaiMs(2024, 3, 9, 10), 'Asia/Shanghai')
  const mondayNight = getZonedParts(shanghaiMs(2024, 3, 4, 1), 'Asia/Shanghai')
  assert.equal(mondayMorning.isoWeekday, 1)
  assert.equal(saturdayMorning.isoWeekday, 6)

  assert.equal(matchRoute(weekdayPeak, mondayMorning), true)
  assert.equal(matchRoute(weekdayPeak, saturdayMorning), false, 'days must match too')
  assert.equal(matchRoute(weekdayPeak, mondayNight), false)
  assert.equal(matchRoute(night, mondayNight), true, 'cross-midnight window matches after midnight')
  assert.equal(matchRoute(night, mondayMorning), false)
  assert.equal(matchRoute(offPeak, saturdayMorning), true, 'fallback route matches every moment')
  assert.equal(matchRoute(offPeak, mondayMorning), true)

  // `days` only (no windows) = whole day; `windows` only (no days) = every day.
  assert.equal(matchRoute({ days: [6, 7] }, saturdayMorning), true)
  assert.equal(matchRoute({ windows: [['09:00', '12:00']] }, saturdayMorning), true)
  assert.equal(matchRoute({ windows: [['09:00', '12:00']] }, mondayNight), false)
})

test('pickRoute takes the first matching route in order and `null` when nothing matches', () => {
  const list = routes()
  const mondayMorning = getZonedParts(shanghaiMs(2024, 3, 4, 10), 'Asia/Shanghai')
  const mondayNight = getZonedParts(shanghaiMs(2024, 3, 4, 1), 'Asia/Shanghai')
  const saturdayAfternoon = getZonedParts(shanghaiMs(2024, 3, 9, 15), 'Asia/Shanghai')
  assert.equal(pickRoute(list, mondayMorning).name, 'weekday-peak')
  assert.equal(pickRoute(list, mondayNight).name, 'night')
  assert.equal(pickRoute(list, saturdayAfternoon).name, 'off-peak', 'fallback last route wins')
  // Without a fallback route, an unmatched moment yields no route at all.
  assert.equal(pickRoute(list.slice(0, 2), saturdayAfternoon), null)
  assert.equal(pickRoute([], mondayMorning), null)
})

test('getZonedParts returns ISO weekdays and minutes independent of the host locale and time zone', () => {
  // 2024-03-04T02:30Z is Monday 10:30 in Shanghai and Sunday 21:30 in New York.
  const instant = Date.UTC(2024, 2, 4, 2, 30)
  assert.deepEqual(getZonedParts(instant, 'Asia/Shanghai'), { isoWeekday: 1, minutes: 630 })
  assert.deepEqual(getZonedParts(instant, 'America/New_York'), { isoWeekday: 7, minutes: 1290 })

  // 2024-03-03T17:00Z: Monday 01:00 in Shanghai, Sunday 12:00 in New York.
  const nearMidnight = Date.UTC(2024, 2, 3, 17, 0)
  assert.deepEqual(getZonedParts(nearMidnight, 'Asia/Shanghai'), { isoWeekday: 1, minutes: 60 })
  assert.deepEqual(getZonedParts(nearMidnight, 'America/New_York'), { isoWeekday: 7, minutes: 720 })
  // Sunday is 7, never 0, and Saturday 2024-03-09 is 6.
  assert.equal(getZonedParts(Date.UTC(2024, 2, 10, 4, 0), 'UTC').isoWeekday, 7)
  assert.equal(getZonedParts(Date.UTC(2024, 2, 9, 4, 0), 'UTC').isoWeekday, 6)
  assert.equal(getZonedParts(Date.UTC(2024, 2, 4, 4, 0), 'UTC').isoWeekday, 1)
})

test('getZonedParts stays correct across DST transitions', () => {
  // America/New_York springs forward on 2024-03-10 (02:00 EST -> 03:00 EDT):
  // 06:30Z is still EST (01:30) and 07:30Z is already EDT (03:30).
  assert.deepEqual(getZonedParts(Date.UTC(2024, 2, 10, 6, 30), 'America/New_York'), { isoWeekday: 7, minutes: 90 })
  assert.deepEqual(getZonedParts(Date.UTC(2024, 2, 10, 7, 30), 'America/New_York'), { isoWeekday: 7, minutes: 210 })
  assert.deepEqual(getZonedParts(Date.UTC(2024, 2, 10, 11, 30), 'America/New_York'), { isoWeekday: 7, minutes: 450 })
  // Falling back on 2024-11-03 repeats 01:30 local time.
  assert.deepEqual(getZonedParts(Date.UTC(2024, 10, 3, 5, 30), 'America/New_York'), { isoWeekday: 7, minutes: 90 })
  assert.deepEqual(getZonedParts(Date.UTC(2024, 10, 3, 6, 30), 'America/New_York'), { isoWeekday: 7, minutes: 90 })
})

test('orderCandidates is a deterministic rotation: stable per key, spread across keys', () => {
  const candidates = [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' }]
  const first = orderCandidates(candidates, 'sess-a|dev|logical')
  const again = orderCandidates(candidates, 'sess-a|dev|logical')
  assert.deepEqual(again, first, 'same key must produce the same order')
  assert.equal(first.length, 3)
  assert.deepEqual([...first].sort((a, b) => a.model.localeCompare(b.model)), candidates, 'rotation keeps every candidate exactly once')

  const prefixed = new Set()
  for (let index = 0; index < 24; index++) {
    prefixed.add(orderCandidates(candidates, `sess-${index}|dev|logical`)[0].model)
  }
  assert.ok(prefixed.size > 1, 'different keys must spread the preferred candidate')

  assert.deepEqual(orderCandidates([], 'k'), [])
})

test('resolveRouting returns a provider-ready binding plus the routing trace', () => {
  const models = normalizePureConfig({ models: { logical: { timeZone: 'Asia/Shanghai', routes: routes() } } }).models
  const roleConfig = { provider: 'auto', model: 'logical', reasoningEffort: 'high' }
  const nowMs = shanghaiMs(2024, 3, 4, 10) // Monday morning -> weekday-peak

  const plan = resolveRouting({ roleConfig, models, nowMs, sessionId: 'sess-1', role: 'dev' })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.binding, {
    provider: 'magpie',
    model: 'opendesign/deepseek-v4.1-flash-eco-1214',
    reasoningEffort: 'high',
  })
  assert.equal(plan.trace.logicalModel, 'logical')
  assert.equal(plan.trace.routeName, 'weekday-peak')
  assert.equal(plan.trace.timeZone, 'Asia/Shanghai')
  assert.equal(plan.trace.candidates.length, 1)
  assert.equal(plan.trace.ordered.length, 1)

  // Night route resolves an agy candidate: effort pinned to the candidate, timeout defaults to 1200.
  const night = resolveRouting({ roleConfig, models, nowMs: shanghaiMs(2024, 3, 4, 1), sessionId: 'sess-1', role: 'dev' })
  assert.equal(night.ok, true)
  assert.deepEqual(night.binding, {
    provider: 'agy',
    model: 'gemini-helium-high',
    reasoningEffort: 'inherit',
    totalTimeoutSec: 1200,
  })
})

test('resolveRouting fails closed with NO_MODEL / NO_ROUTE / INVALID_TIMEZONE', () => {
  const models = normalizePureConfig({ models: { logical: { routes: routes() } } }).models
  const roleConfig = { provider: 'auto', model: 'logical', reasoningEffort: 'high' }
  const nowMs = shanghaiMs(2024, 3, 4, 10)

  const noModel = resolveRouting({ roleConfig: { ...roleConfig, model: 'missing' }, models, nowMs, sessionId: 's', role: 'dev' })
  assert.equal(noModel.ok, false)
  assert.equal(noModel.code, 'NO_MODEL')

  const noRouteModels = { logical: { routes: routes().slice(0, 2) } }
  const noRoute = resolveRouting({ roleConfig, models: noRouteModels, nowMs: shanghaiMs(2024, 3, 9, 15), sessionId: 's', role: 'dev' })
  assert.equal(noRoute.ok, false)
  assert.equal(noRoute.code, 'NO_ROUTE')

  const badZoneModels = { logical: { timeZone: 'Mars/Olympus', routes: routes() } }
  const badZone = resolveRouting({ roleConfig, models: badZoneModels, nowMs, sessionId: 's', role: 'dev' })
  assert.equal(badZone.ok, false)
  assert.equal(badZone.code, 'INVALID_TIMEZONE')
})

test('resolveRouting pins the preferred candidate per session+role+logical model', () => {
  const twoCandidates = [
    { candidates: [{ provider: 'magpie', model: 'a' }, { provider: 'magpie', model: 'b' }, { provider: 'magpie', model: 'c' }] },
  ]
  const models = normalizePureConfig({ models: { logical: { routes: twoCandidates } } }).models
  const roleConfig = { provider: 'auto', model: 'logical', reasoningEffort: 'high' }
  const nowMs = shanghaiMs(2024, 3, 4, 10)
  const first = resolveRouting({ roleConfig, models, nowMs, sessionId: 'sess-1', role: 'dev' })
  const second = resolveRouting({ roleConfig, models, nowMs: nowMs + 3_600_000, sessionId: 'sess-1', role: 'dev' })
  assert.deepEqual(second.trace.ordered, first.trace.ordered, 'same session/role/model stays on the same order')
  assert.deepEqual(second.binding, first.binding)

  const otherRole = resolveRouting({ roleConfig, models, nowMs, sessionId: 'sess-1', role: 'review' })
  const otherSession = resolveRouting({ roleConfig, models, nowMs, sessionId: 'sess-2', role: 'dev' })
  const preferredModels = new Set([first.binding.model, otherRole.binding.model, otherSession.binding.model])
  assert.ok(preferredModels.size > 1, 'role and session are part of the sticky key')
  // Without a session id the key degrades to role|logicalModel and stays stable.
  const noSession = resolveRouting({ roleConfig, models, nowMs, sessionId: null, role: 'dev' })
  const noSessionAgain = resolveRouting({ roleConfig, models, nowMs: nowMs + 60_000, sessionId: null, role: 'dev' })
  assert.deepEqual(noSessionAgain.trace.ordered, noSession.trace.ordered)
})

test('nextSwitchAt reports the next whole-minute route change and rounds sub-minute clocks up', () => {
  const models = normalizePureConfig({ models: { logical: { timeZone: 'Asia/Shanghai', routes: routes() } } }).models

  // Monday 08:30:37 -> the next change is Monday 09:00 local (weekday-peak starts).
  const beforePeak = shanghaiMs(2024, 3, 4, 8, 30) + 37_000
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: beforePeak }), shanghaiMs(2024, 3, 4, 9))

  // Monday 12:00:37 is already past the 12:00 exclusive end -> the next change is the
  // second peak window at 14:00 the same day.
  const afterPeak = shanghaiMs(2024, 3, 4, 12, 0) + 37_000
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: afterPeak }), shanghaiMs(2024, 3, 4, 14))

  // Sub-minute clocks: the baseline is the route in effect NOW, so 08:59:37 is
  // still off-peak and the change lands on the 09:00 minute boundary.
  const justBeforePeak = shanghaiMs(2024, 3, 4, 8, 59) + 37_000
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: justBeforePeak }), shanghaiMs(2024, 3, 4, 9))

  // Same rounding with a single peak window: past 12:00:37 the next change is Tuesday 09:00.
  const shortPeak = normalizePureConfig({
    models: {
      logical: {
        timeZone: 'Asia/Shanghai',
        routes: [
          { name: 'peak', windows: [['09:00', '12:00']], candidates: [{ provider: 'magpie', model: 'a' }] },
          { name: 'off', candidates: [{ provider: 'magpie', model: 'b' }] },
        ],
      },
    },
  }).models
  assert.equal(nextSwitchAt({ models: shortPeak, logicalModel: 'logical', nowMs: afterPeak }), shanghaiMs(2024, 3, 5, 9))

  // Friday 18:30 (after the peak window) -> the night route starts at 22:00 the same day.
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: shanghaiMs(2024, 3, 8, 18, 30) }), shanghaiMs(2024, 3, 8, 22))

  // A single fallback route never switches, and unknown models report null.
  const flat = normalizePureConfig({ models: { logical: { routes: [{ candidates: [{ provider: 'magpie', model: 'a' }] }] } } }).models
  assert.equal(nextSwitchAt({ models: flat, logicalModel: 'logical', nowMs: beforePeak }), null)
  assert.equal(nextSwitchAt({ models, logicalModel: 'missing', nowMs: beforePeak }), null)
})

test('isFailoverError classifies quota/unavailability failures case-insensitively and lets the blacklist win', () => {
  const envelope = (message, code) => ({
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'DshPureDelegationError', ...(code ? { code } : {}) } },
  })

  // Failover-eligible: quota/unavailability class and the two switchable agy failures.
  assert.equal(isFailoverError(envelope('HTTP 429 Too Many Requests', 'PROVIDER_ERROR')), true)
  assert.equal(isFailoverError(envelope('quota exhausted for this key')), true)
  assert.equal(isFailoverError(envelope('rate limit reached')), true)
  assert.equal(isFailoverError(envelope('rate_limit reached')), true)
  assert.equal(isFailoverError(envelope('insufficient credits')), true)
  assert.equal(isFailoverError(envelope('model temporarily unavailable')), true)
  assert.equal(isFailoverError(envelope('upstream overloaded')), true)
  for (const status of ['500', '502', '503', '504']) {
    assert.equal(isFailoverError(envelope(`upstream returned HTTP ${status}`)), true, `HTTP ${status}`)
  }
  assert.equal(isFailoverError(envelope('socket hang up (ECONNRESET)')), true)
  assert.equal(isFailoverError(envelope('connect ETIMEDOUT')), true)
  assert.equal(isFailoverError(envelope('request timeout after 1200s')), true)
  assert.equal(isFailoverError(envelope('agy 启动失败：spawn failed', 'AGY_START_FAILED')), true)
  assert.equal(isFailoverError(envelope('run exceeded deadline', 'AGY_TIMEOUT')), true)
  assert.equal(isFailoverError(envelope('Model magpie/x is not in Host subagentModelSelection allowlist', 'MODEL_NOT_AUTHORIZED')), true)
  // Case-insensitive matching on both allow and deny lists.
  assert.equal(isFailoverError(envelope('error', 'MoDeL_NoT_AuThOrIzEd')), true)
  assert.equal(isFailoverError(new Error('Upstream Is Overloaded')), true)
  assert.equal(isFailoverError('ETIMEDOUT while connecting'), true)

  // Never fail over: caller/config/concurrency errors, even when the text mentions quota.
  for (const code of [
    'INVALID_ARGS',
    'INVALID_ROLE',
    'INVALID_CWD',
    'INVALID_CONFIG',
    'STORAGE_ERROR',
    'CONCURRENCY_LIMIT_REACHED',
    'MISSING_PARENT_SESSION',
    'CHILD_ID_MISMATCH',
    'UNKNOWN_ROLE',
  ]) {
    assert.equal(isFailoverError(envelope('failed', code)), false, `${code} must not fail over`)
  }
  assert.equal(isFailoverError(envelope('quota check failed', 'CONCURRENCY_LIMIT_REACHED')), false, 'blacklist beats the whitelist')
  assert.equal(isFailoverError(envelope('failed', 'concurrency_limit_reached')), false, 'blacklist is case-insensitive too')

  // Unlisted failures default to no failover.
  assert.equal(isFailoverError(envelope('model returned malformed output')), false)
  assert.equal(isFailoverError(envelope('prompt rejected by policy')), false)
  assert.equal(isFailoverError(null), false)
  assert.equal(isFailoverError(undefined), false)
  assert.equal(isFailoverError(''), false)
})
