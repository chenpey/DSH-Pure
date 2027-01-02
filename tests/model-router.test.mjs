/**
 * Regression contract for the pure model router (`plugin/lib/model-router.js`):
 * window matching, zoned time parts, entry availability, routing resolution,
 * next switch calculation, the routing summary and the failover classifier.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  availableEntries,
  buildRoutingSummary,
  getZonedParts,
  isFailoverError,
  matchEntry,
  matchTimeWindow,
  nextSwitchAt,
  parseHhMm,
  QUOTA_RATE_LIMIT_RE,
  resolveRouting,
  ROUTING_TIME_ZONE,
} from '../plugin/lib/model-router.js'
import { normalizeEasyDevConfig } from '../plugin/config.js'
import {
  breakerKeyOf,
  classifyFailoverTier,
  createRouteBreaker,
  DEFAULT_BREAKER_OPTIONS,
  parseRetryAfterMs,
} from '../plugin/lib/route-breaker.js'

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
// Asia/Shanghai has no DST, so local wall-clock -> epoch ms is plain arithmetic.
const shanghaiMs = (y, m, d, hour, minute = 0) => Date.UTC(y, m - 1, d, hour, minute) - SHANGHAI_OFFSET_MS

// Ordered entries: every time-windowed entry comes before the always-available
// one, exactly as `normalizeEasyDevConfig` requires.
const entries = () => [
  {
    provider: 'magpie',
    model: 'opendesign/deepseek-v4.1-flash-eco-1214',
    days: [1, 2, 3, 4, 5],
    windows: [['09:00', '12:00'], ['14:00', '18:00']],
  },
  { provider: 'agy', model: 'gemini-helium-high', windows: [['22:00', '02:00']] },
  { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' },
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

test('matchEntry requires days AND windows to match, and an entry with neither is always available', () => {
  const [weekdayPeak, night, alwaysAvailable] = entries()
  const mondayMorning = getZonedParts(shanghaiMs(2024, 3, 4, 10), 'Asia/Shanghai')
  const saturdayMorning = getZonedParts(shanghaiMs(2024, 3, 9, 10), 'Asia/Shanghai')
  const mondayNight = getZonedParts(shanghaiMs(2024, 3, 4, 1), 'Asia/Shanghai')
  assert.equal(mondayMorning.isoWeekday, 1)
  assert.equal(saturdayMorning.isoWeekday, 6)

  assert.equal(matchEntry(weekdayPeak, mondayMorning), true)
  assert.equal(matchEntry(weekdayPeak, saturdayMorning), false, 'days must match too')
  assert.equal(matchEntry(weekdayPeak, mondayNight), false)
  assert.equal(matchEntry(night, mondayNight), true, 'cross-midnight window matches after midnight')
  assert.equal(matchEntry(night, mondayMorning), false)
  assert.equal(matchEntry(alwaysAvailable, saturdayMorning), true, 'no days and no windows = always available')
  assert.equal(matchEntry(alwaysAvailable, mondayMorning), true)

  // `days` only (no windows) = whole day; `windows` only (no days) = every day.
  assert.equal(matchEntry({ days: [6, 7] }, saturdayMorning), true)
  assert.equal(matchEntry({ days: [6, 7] }, mondayMorning), false)
  assert.equal(matchEntry({ windows: [['09:00', '12:00']] }, saturdayMorning), true)
  assert.equal(matchEntry({ windows: [['09:00', '12:00']] }, mondayNight), false)
  assert.equal(matchEntry(null, mondayMorning), false, 'a non-object entry never matches')
})

test('availableEntries lists every entry available now in configured order', () => {
  const list = entries()
  const mondayMorning = getZonedParts(shanghaiMs(2024, 3, 4, 10), 'Asia/Shanghai')
  const mondayNight = getZonedParts(shanghaiMs(2024, 3, 4, 1), 'Asia/Shanghai')
  const saturdayAfternoon = getZonedParts(shanghaiMs(2024, 3, 9, 15), 'Asia/Shanghai')

  assert.deepEqual(availableEntries(list, mondayMorning).map(entry => entry.model), [
    'opendesign/deepseek-v4.1-flash-eco-1214',
    'opencode-go/deepseek-v4.1-flash',
  ])
  assert.deepEqual(availableEntries(list, mondayNight).map(entry => entry.model), [
    'gemini-helium-high',
    'opencode-go/deepseek-v4.1-flash',
  ])
  assert.deepEqual(availableEntries(list, saturdayAfternoon).map(entry => entry.model), [
    'opencode-go/deepseek-v4.1-flash',
  ])
  assert.deepEqual(availableEntries([], mondayMorning), [])
  assert.deepEqual(availableEntries(undefined, mondayMorning), [])
})

test('getZonedParts returns ISO weekdays and minutes independent of the host locale and time zone', () => {
  // 2024-03-04T02:30Z is Monday 10:30 in Shanghai and Sunday 21:30 in New York.
  const instant = Date.UTC(2024, 2, 4, 2, 30)
  assert.equal(ROUTING_TIME_ZONE, 'Asia/Shanghai')
  assert.deepEqual(getZonedParts(instant), { isoWeekday: 1, minutes: 630 }, 'the default zone is Beijing time')
  assert.deepEqual(getZonedParts(instant), getZonedParts(instant, 'Asia/Shanghai'))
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

test('getZonedParts rejects a non-finite / non-number instant on every path', () => {
  for (const bad of [NaN, Infinity, -Infinity, '2024-03-04', null, undefined, {}]) {
    assert.throws(() => getZonedParts(bad), RangeError, `getZonedParts(${String(bad)}) must throw a RangeError`)
    assert.throws(() => getZonedParts(bad, 'UTC'), RangeError, `getZonedParts(${String(bad)}, 'UTC') must throw a RangeError`)
  }
})

test('the Beijing fast path agrees with Intl across a full week', () => {
  // Asia/Shanghai has no DST, so `getZonedParts` short-circuits to fixed +8h
  // arithmetic; cross-check it against an independent Intl formatter.
  const reference = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  for (let minute = 0; minute < 7 * 24 * 60; minute += 17) {
    const ms = Date.UTC(2024, 2, 4, 0, 0) + minute * 60_000
    const parts = {}
    for (const part of reference.formatToParts(new Date(ms))) parts[part.type] = part.value
    const weekday = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day))).getUTCDay()
    assert.deepEqual(getZonedParts(ms, 'Asia/Shanghai'), {
      isoWeekday: ((weekday + 6) % 7) + 1,
      minutes: Number(parts.hour) * 60 + Number(parts.minute),
    }, `fast path @ ${new Date(ms).toISOString()}`)
  }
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

test('resolveRouting binds the first available entry and keeps config order for failover', () => {
  const models = normalizeEasyDevConfig({ models: { logical: { entries: entries() } } }).models
  const roleConfig = { provider: 'auto', model: 'logical', reasoningEffort: 'high' }
  const nowMs = shanghaiMs(2024, 3, 4, 10) // Monday morning -> peak entry + the always-available one

  const plan = resolveRouting({ roleConfig, models, nowMs, role: 'dev' })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.binding, {
    provider: 'magpie',
    model: 'opendesign/deepseek-v4.1-flash-eco-1214',
    reasoningEffort: 'high',
  })
  assert.equal(plan.binding, plan.trace.ordered[0], 'the first available entry is the preferred binding')
  assert.equal(plan.trace.logicalModel, 'logical')
  assert.equal(plan.trace.timeZone, 'Asia/Shanghai')
  assert.equal(Object.hasOwn(plan.trace, 'routeName'), false, 'routeName is gone from the trace')
  // The available set keeps config order: peak first, then always-available.
  assert.deepEqual(plan.trace.candidates.map(entry => entry.model), [
    'opendesign/deepseek-v4.1-flash-eco-1214',
    'opencode-go/deepseek-v4.1-flash',
  ])
  assert.deepEqual(plan.trace.ordered.map(binding => `${binding.provider}/${binding.model}`), [
    'magpie/opendesign/deepseek-v4.1-flash-eco-1214',
    'magpie/opencode-go/deepseek-v4.1-flash',
  ])

  // Night resolves the agy entry first (it is available and precedes the always-available
  // one): effort pinned to the entry, timeout defaults to 1200.
  const night = resolveRouting({ roleConfig, models, nowMs: shanghaiMs(2024, 3, 4, 1), role: 'dev' })
  assert.equal(night.ok, true)
  assert.deepEqual(night.binding, {
    provider: 'agy',
    model: 'gemini-helium-high',
    reasoningEffort: 'inherit',
    totalTimeoutSec: 1200,
  })
  assert.deepEqual(night.trace.ordered.map(binding => binding.model), [
    'gemini-helium-high',
    'opencode-go/deepseek-v4.1-flash',
  ])

  // days-only / windows-only entries: only the matching ones enter the available set,
  // and days AND windows must both match when an entry has both.
  const mixed = normalizeEasyDevConfig({
    models: {
      logical: {
        entries: [
          { provider: 'magpie', model: 'weekend', days: [6, 7] },
          { provider: 'magpie', model: 'evening', windows: [['20:00', '23:00']] },
          { provider: 'magpie', model: 'both', days: [6, 7], windows: [['20:00', '23:00']] },
          { provider: 'magpie', model: 'always' },
        ],
      },
    },
  }).models
  const orderedAt = nowMs2 => resolveRouting({ roleConfig, models: mixed, nowMs: nowMs2, role: 'dev' })
    .trace.ordered.map(binding => binding.model)
  assert.deepEqual(orderedAt(shanghaiMs(2024, 3, 9, 21)), ['weekend', 'evening', 'both', 'always'], 'Saturday 21:00')
  assert.deepEqual(orderedAt(shanghaiMs(2024, 3, 9, 9)), ['weekend', 'always'], 'Saturday 09:00')
  assert.deepEqual(orderedAt(shanghaiMs(2024, 3, 8, 21)), ['evening', 'always'], 'Friday 21:00')
  assert.deepEqual(orderedAt(shanghaiMs(2024, 3, 8, 9)), ['always'], 'Friday 09:00')
})

test('resolveRouting fails closed with NO_MODEL / NO_ROUTE and always uses Beijing time', () => {
  const models = normalizeEasyDevConfig({ models: { logical: { entries: entries() } } }).models
  const roleConfig = { provider: 'auto', model: 'logical', reasoningEffort: 'high' }
  const nowMs = shanghaiMs(2024, 3, 4, 10)

  const noModel = resolveRouting({ roleConfig: { ...roleConfig, model: 'missing' }, models, nowMs, role: 'dev' })
  assert.equal(noModel.ok, false)
  assert.equal(noModel.code, 'NO_MODEL')
  assert.equal(noModel.message, '角色 dev 引用的逻辑模型 "missing" 未在 models 中定义')

  // NO_ROUTE is only reachable from a hand-built/stale `models` object (never via
  // `normalizeEasyDevConfig`): a validated route always has an always-available entry.
  const noRouteModels = {
    logical: { entries: [{ provider: 'magpie', model: 'peak', days: [1], windows: [['09:00', '12:00']] }] },
  }
  const noRoute = resolveRouting({ roleConfig, models: noRouteModels, nowMs: shanghaiMs(2024, 3, 9, 15), role: 'dev' })
  assert.equal(noRoute.ok, false)
  assert.equal(noRoute.code, 'NO_ROUTE')
  assert.equal(noRoute.message, '角色 dev 的路由 "logical" 在当前时段没有可用条目（至少保留一条始终可用的条目）')
})

test('an entry without reasoningEffort inherits the role effort; an explicit one wins', () => {
  const models = {
    logical: {
      entries: [
        { provider: 'magpie', model: 'inherits' },
        { provider: 'magpie', model: 'pinned', reasoningEffort: 'high' },
      ],
    },
  }
  const low = resolveRouting({
    roleConfig: { provider: 'auto', model: 'logical', reasoningEffort: 'low' },
    models,
    nowMs: shanghaiMs(2024, 3, 4, 10),
    role: 'dev',
  })
  assert.equal(low.ok, true)
  assert.deepEqual(low.trace.ordered.map(binding => `${binding.model}:${binding.reasoningEffort}`), [
    'inherits:low',
    'pinned:high',
  ])
  // A role that never set an effort is normalized to `high` by the config
  // schema, and the entry inherits exactly that.
  const config = normalizeEasyDevConfig({
    models: { logical: { entries: [{ provider: 'magpie', model: 'inherits' }] } },
    roles: { dev: { provider: 'auto', model: 'logical' } },
  })
  assert.equal(config.roles.dev.reasoningEffort, 'high')
  const defaulted = resolveRouting({
    roleConfig: config.roles.dev,
    models: config.models,
    nowMs: shanghaiMs(2024, 3, 4, 10),
    role: 'dev',
  })
  assert.equal(defaulted.trace.ordered[0].reasoningEffort, 'high')
})

test('resolveRouting collapses entries that resolve to the same binding into one candidate', () => {
  // The same provider/model listed twice (a duplicated rule line, or two spans
  // that both match) must not be retried twice inside one failover chain.
  const models = {
    logical: {
      entries: [
        { provider: 'magpie', model: 'dup', reasoningEffort: 'high' },
        { provider: 'magpie', model: 'dup', reasoningEffort: 'high' },
        { provider: 'magpie', model: 'dup', reasoningEffort: 'low' },
        { provider: 'magpie', model: 'fallback' },
      ],
    },
  }
  const roleConfig = { provider: 'auto', model: 'logical', reasoningEffort: 'high' }
  const plan = resolveRouting({ roleConfig, models, nowMs: shanghaiMs(2024, 3, 4, 10), role: 'dev' })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.trace.ordered.map(binding => `${binding.model}:${binding.reasoningEffort}`), [
    'dup:high',
    'dup:low',
    'fallback:high',
  ])
  assert.equal(plan.trace.candidates.length, 3, 'candidates mirror the deduped chain')

  // Dedupe happens on the *resolved* binding, so an entry that spells out the
  // role's effort and one that omits it (inheriting the same effort) collapse.
  const mixedModels = {
    logical: {
      entries: [
        { provider: 'magpie', model: 'same', reasoningEffort: 'high' },
        { provider: 'magpie', model: 'same' },
        { provider: 'magpie', model: 'fallback' },
      ],
    },
  }
  const mixed = resolveRouting({ roleConfig, models: mixedModels, nowMs: shanghaiMs(2024, 3, 4, 10), role: 'dev' })
  assert.equal(mixed.ok, true)
  assert.deepEqual(mixed.trace.ordered.map(binding => `${binding.model}:${binding.reasoningEffort}`), [
    'same:high',
    'fallback:high',
  ])
  assert.equal(mixed.trace.candidates.length, 2, 'explicit-default and inherited-default efforts are one candidate')
  assert.deepEqual(mixed.trace.ordered.map(binding => binding.reasoningEffort), ['high', 'high'], 'every binding carries a concrete effort')
})

test('nextSwitchAt reports the next whole-minute preferred-binding change and rounds sub-minute clocks up', () => {
  const models = normalizeEasyDevConfig({ models: { logical: { entries: entries() } } }).models

  // Monday 08:30:37 -> the next change is Monday 09:00 local (the peak entry becomes available).
  const beforePeak = shanghaiMs(2024, 3, 4, 8, 30) + 37_000
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: beforePeak }), shanghaiMs(2024, 3, 4, 9))

  // Monday 12:00:37 is already past the 12:00 exclusive end -> the next change is the
  // second peak window at 14:00 the same day.
  const afterPeak = shanghaiMs(2024, 3, 4, 12, 0) + 37_000
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: afterPeak }), shanghaiMs(2024, 3, 4, 14))

  // Sub-minute clocks: the baseline is the available set NOW, so 08:59:37 is
  // still without the peak entry and the change lands on the 09:00 minute boundary.
  const justBeforePeak = shanghaiMs(2024, 3, 4, 8, 59) + 37_000
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: justBeforePeak }), shanghaiMs(2024, 3, 4, 9))

  // Same rounding with a single peak window: past 12:00:37 the next change is Tuesday 09:00.
  const shortPeak = normalizeEasyDevConfig({
    models: {
      logical: {
        entries: [
          { provider: 'magpie', model: 'a', windows: [['09:00', '12:00']] },
          { provider: 'magpie', model: 'b' },
        ],
      },
    },
  }).models
  assert.equal(nextSwitchAt({ models: shortPeak, logicalModel: 'logical', nowMs: afterPeak }), shanghaiMs(2024, 3, 5, 9))

  // Friday 18:30 (after the peak window) -> the night entry becomes available at 22:00 the same day.
  assert.equal(nextSwitchAt({ models, logicalModel: 'logical', nowMs: shanghaiMs(2024, 3, 8, 18, 30) }), shanghaiMs(2024, 3, 8, 22))

  // A single always-available entry never switches, and unknown routes report null.
  const flat = normalizeEasyDevConfig({ models: { logical: { entries: [{ provider: 'magpie', model: 'a' }] } } }).models
  assert.equal(nextSwitchAt({ models: flat, logicalModel: 'logical', nowMs: beforePeak }), null)
  assert.equal(nextSwitchAt({ models, logicalModel: 'missing', nowMs: beforePeak }), null)

  // A route that spells ONE model as complementary spans (weekday off-peak +
  // weekend all day, as the discount presets do) resolves to the same binding
  // across the midnight boundary: no fake switch is reported there.
  const complement = {
    logical: {
      entries: [
        { provider: 'deepseek-account', model: 'deepseek-flash', days: [1, 2, 3, 4, 5], windows: [['12:00', '14:00'], ['18:00', '09:00']] },
        { provider: 'deepseek-account', model: 'deepseek-flash', days: [6, 7] },
        { provider: 'magpie', model: 'fallback' },
      ],
    },
  }
  // Friday 23:00 -> Saturday 00:00 hands over from the weekday span to the
  // weekend span, yet the resolved binding stays deepseek-account, so the next
  // reported change is Monday 09:00 (weekday peak -> fallback), never midnight.
  const fridayNight = nextSwitchAt({ models: complement, logicalModel: 'logical', nowMs: shanghaiMs(2024, 3, 8, 23) })
  assert.equal(fridayNight, shanghaiMs(2024, 3, 11, 9))
  assert.notEqual(fridayNight, shanghaiMs(2024, 3, 9, 0), 'the weekend hand-over at midnight is not a switch')
  // Saturday 10:00 is on the same booking (weekend span), so the next change is
  // still Monday 09:00.
  assert.equal(
    nextSwitchAt({ models: complement, logicalModel: 'logical', nowMs: shanghaiMs(2024, 3, 9, 10) }),
    shanghaiMs(2024, 3, 11, 9),
  )
})

test('buildRoutingSummary reports route/candidates/resolved/nextSwitchAt per role and null for direct roles', () => {
  const config = normalizeEasyDevConfig({
    models: { logical: { entries: entries() } },
    roles: {
      dev: { provider: 'auto', model: 'logical', reasoningEffort: 'high' },
      scout: { provider: 'magpie', model: 'direct-model', reasoningEffort: 'low' },
    },
  })
  const nowMs = shanghaiMs(2024, 3, 4, 10)
  const routing = buildRoutingSummary(config, nowMs)
  assert.deepEqual(Object.keys(routing).sort(), ['design', 'designReview', 'dev', 'research', 'review', 'scout', 'standaloneReview'])
  // Direct roles stay null.
  assert.equal(routing.scout, null)
  assert.equal(routing.research, null)
  const summary = routing.dev
  assert.deepEqual(Object.keys(summary), ['route', 'candidates', 'resolved', 'nextSwitchAt'], 'summary fields are exactly the new set')
  assert.equal(summary.route, 'logical')
  assert.deepEqual(summary.candidates, [
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-eco-1214' },
    { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' },
  ])
  assert.deepEqual({ ...summary.resolved }, {
    provider: 'magpie',
    model: 'opendesign/deepseek-v4.1-flash-eco-1214',
    reasoningEffort: 'high',
  })
  assert.equal(summary.nextSwitchAt, shanghaiMs(2024, 3, 4, 12))
  for (const removed of ['activeRoute', 'preferred', 'logicalModel']) {
    assert.equal(Object.hasOwn(summary, removed), false, `${removed} must be gone from the routing summary`)
  }

  // A role whose route cannot be resolved degrades to { error } instead of throwing.
  const degraded = buildRoutingSummary({
    ...config,
    roles: { ...config.roles, dev: { provider: 'auto', model: 'gone', reasoningEffort: 'high' } },
  }, nowMs)
  assert.equal(Object.hasOwn(degraded.dev, 'error'), true)
  assert.match(degraded.dev.error, /未在 models 中定义/u)
  assert.equal(degraded.scout, null, 'a broken routed role does not affect the others')
})

test('isFailoverError classifies quota/unavailability failures case-insensitively and lets the blacklist win', () => {
  const envelope = (message, code) => ({
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'EasyDevDelegationError', ...(code ? { code } : {}) } },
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
  // Cloudflare/gateway 5xx (520-526), the bare `SERVER` settlement code and the
  // 521 "connection was refused" prose belong to the failover class as well.
  for (const message of [
    'HTTP 521 Web server is down',
    'HTTP 523 Origin is unreachable',
    '523: {"code":null,"message":"Open Design: Cloudflare DNS resolved the origin address, but the origin server is not reachable. (HTTP 523, https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-523/)","param":null,"type":"api_error"}',
    'upstream returned HTTP 520',
    'upstream returned HTTP 525',
    'dial tcp 10.0.0.1:443: connection refused',
  ]) {
    assert.equal(isFailoverError(envelope(message)), true, message)
  }
  assert.equal(isFailoverError({ code: 'SERVER', message: '' }), true, 'bare SERVER settlement code matches on its own line')
  assert.equal(isFailoverError({ code: 'SERVER', message: 'upstream failed' }), true, 'SERVER code matches as a standalone line')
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
    'WRITESET_CONFLICT',
  ]) {
    assert.equal(isFailoverError(envelope('failed', code)), false, `${code} must not fail over`)
  }
  assert.equal(isFailoverError(envelope('quota check failed', 'CONCURRENCY_LIMIT_REACHED')), false, 'blacklist beats the whitelist')
  assert.equal(isFailoverError(envelope('failed', 'concurrency_limit_reached')), false, 'blacklist is case-insensitive too')

  // Unlisted failures default to no failover.
  assert.equal(isFailoverError(envelope('gateway returned HTTP 501 Not Implemented')), false, '501 stays outside the 5xx failover class')
  assert.equal(isFailoverError(envelope('gateway returned HTTP 505 HTTP Version Not Supported')), false, '505 stays outside the 5xx failover class')
  assert.equal(isFailoverError(envelope('the server error in prose without code')), false, 'a prose "server" without a 5xx status never matches')
  assert.equal(isFailoverError(envelope('model returned malformed output')), false)
  assert.equal(isFailoverError(envelope('prompt rejected by policy')), false)
  assert.equal(isFailoverError(null), false)
  assert.equal(isFailoverError(undefined), false)
  assert.equal(isFailoverError(''), false)
})

test('isFailoverError classifies Open Design 400 [code=upstream_error] and the shared quota/rate-limit wording', () => {
  const envelope = (message, code) => ({
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'EasyDevDelegationError', ...(code ? { code } : {}) } },
  })

  // Open Design amr-link relay failures arrive as HTTP 400 [code=upstream_error]:
  // a server-side transient, so the next candidate may survive it.
  for (const message of [
    '400 [code=upstream_error] The request could not be completed.',
    '400: {"message":"[code=upstream_error]"}',
  ]) {
    assert.equal(isFailoverError(envelope(message)), true, message)
  }
  // Open Code Go / Open Design quota + rate-limit wording without a numeric 429.
  for (const message of [
    'GoUsageLimitError',
    'FreeUsageLimitError: Monthly usage limit reached',
    'Too Many Requests',
    'concurrency limit reached',
    'available balance',
    'out of budget',
    'insufficient balance',
    'rate_limit_error',
    'out of credits',
    'balance depleted',
  ]) {
    assert.equal(isFailoverError(envelope(message)), true, message)
  }
  assert.equal(isFailoverError({ code: 'QUOTA', message: 'quota exhausted' }), true)

  // `QUOTA_RATE_LIMIT_RE` is exported as a stateless shared rule (no `g` flag):
  // repeated `.test` calls on the same string must keep returning true.
  assert.equal(QUOTA_RATE_LIMIT_RE instanceof RegExp, true)
  assert.equal(QUOTA_RATE_LIMIT_RE.global, false)
  assert.equal(QUOTA_RATE_LIMIT_RE.test('GoUsageLimitError'), true)
  assert.equal(QUOTA_RATE_LIMIT_RE.test('GoUsageLimitError'), true)

  // Never fail over: a plain HTTP 400 (no [code=upstream_error]) and output/context
  // limit wording that merely contains "limit exceeded".
  assert.equal(isFailoverError(envelope('HTTP 400 invalid parameters')), false, 'plain HTTP 400 must stay a request-shape error')
  assert.equal(isFailoverError(envelope('400: HTTP 400 invalid request body')), false)
  assert.equal(isFailoverError(envelope('context window limit exceeded')), false, 'context window limit must not fail over')
  assert.equal(isFailoverError(envelope('output token limit exceeded (max_tokens)')), false, 'max_tokens wording must not fail over')
  // The blacklist still wins over the new white-list patterns.
  assert.equal(isFailoverError(envelope('400 [code=upstream_error]', 'CONCURRENCY_LIMIT_REACHED')), false, 'blacklist beats [code=upstream_error]')
  assert.equal(isFailoverError(envelope('GoUsageLimitError', 'WRITESET_CONFLICT')), false, 'blacklist beats quota wording')
})

test('isFailoverError classifies the host diagnostic transport/stream_closed code lines as failover-eligible', () => {
  // `dsh-subagent-provider.js` already classes transport/stream_closed as
  // `provider_transient`; the failover gate and breaker back-feed must agree.
  for (const code of ['TRANSPORT', 'STREAM_CLOSED']) {
    assert.equal(isFailoverError({ code, message: '' }), true, `${code} code line matches`)
    assert.equal(isFailoverError({ code, message: `Subagent failure (code: ${code})` }), true, `${code} in the host settlement envelope`)
    assert.equal(isFailoverError({ message: `${code}\nsecond line` }), true, `${code} as a standalone line matches`)
    // A bare word inside prose is still not a standalone code line.
    assert.equal(isFailoverError({ message: `the transport layer reported ${code.toLowerCase()} prose` }), false, `${code} prose stays unmatched`)
  }
  assert.equal(isFailoverError({ code: 'STREAM_CLOSED', message: 'Error: INVALID_ARGS' }), false, 'the blacklist still wins')
})

test('route-breaker: parseRetryAfterMs parses seconds and clamps to [1s, 300s]', () => {
  assert.equal(parseRetryAfterMs({ message: 'HTTP 429 Retry-After: 45' }), 45_000)
  assert.equal(parseRetryAfterMs({ message: 'retry-after: 0.2' }), 1_000)
  assert.equal(parseRetryAfterMs({ message: 'retry-after: 0' }), null)
  assert.equal(parseRetryAfterMs({ message: 'retry-after=999' }), 300_000)
  assert.equal(parseRetryAfterMs({ retryAfterSec: 12 }), 12_000)
  assert.equal(parseRetryAfterMs({ message: 'HTTP 500 Internal Server Error' }), null)
})

test('route-breaker: classifyFailoverTier distinguishes auth, rate_limit, and transient', () => {
  assert.equal(classifyFailoverTier({ code: 'MODEL_NOT_AUTHORIZED' }).kind, 'auth')
  const rl = classifyFailoverTier({ message: 'HTTP 429 Too Many Requests Retry-After: 25' })
  assert.equal(rl.kind, 'rate_limit')
  assert.equal(rl.retryAfterMs, 25_000)
  assert.equal(classifyFailoverTier({ message: 'HTTP 503 Service Unavailable' }).kind, 'transient')
  assert.equal(classifyFailoverTier({ code: 'AGY_TIMEOUT' }).kind, 'transient')
})

test('route-breaker: shared quota/rate-limit wording maps to rate_limit and a short Retry-After never shortens the transient ejection probe window', () => {
  for (const message of ['GoUsageLimitError', 'too many requests', 'usage limit reached', 'concurrency limit reached']) {
    assert.equal(classifyFailoverTier({ message }).kind, 'rate_limit', message)
  }

  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'opencode-go', model: 'cand-a' }
  const b = { backend: 'dsh', provider: 'opencode-go', model: 'cand-b' }
  const c = { backend: 'dsh', provider: 'opencode-go', model: 'cand-c' }
  const d = { backend: 'dsh', provider: 'opencode-go', model: 'cand-d' }
  const e = { backend: 'dsh', provider: 'opencode-go', model: 'cand-e' }

  // 1. One quota/rate-limit failure opens the 60s cooldown immediately — no 2nd failure needed.
  const single = breaker.recordFailure(a, { code: 'RATE_LIMIT', message: '429: Too Many Requests' })
  assert.equal(single.cooldownMs, 60_000)
  assert.equal(single.ejected, false)
  assert.equal(breaker.isCoolingDown(a), true, 'a single rate_limit failure must open the breaker')
  const quota = breaker.recordFailure(b, { message: 'GoUsageLimitError: Monthly usage limit reached' })
  assert.equal(quota.cooldownMs, 60_000)
  assert.equal(breaker.isCoolingDown(b), true, 'GoUsageLimitError must land in the rate_limit tier, not transient')

  // 2. A Retry-After hint is passed through and clamped to [1s, 300s].
  const passThrough = breaker.recordFailure(c, { message: '429: Too Many Requests', retryAfterMs: 120_000 })
  assert.equal(passThrough.cooldownMs, 120_000)
  assert.equal(breaker.isCoolingDown(c, clock + 119_000), true, 'Retry-After: 120s keeps the model cooling at +119s')
  assert.equal(breaker.isCoolingDown(c, clock + 121_000), false, 'the Retry-After cooldown ends after 120s')
  clock += 121_000
  const clamped = breaker.recordFailure(d, { message: '429: Too Many Requests', retryAfterMs: 999_999 })
  assert.equal(clamped.cooldownMs, 300_000, 'a Retry-After above the ceiling is truncated to 300s')
  assert.equal(breaker.isCoolingDown(d, clock + 120_000), true)
  assert.equal(breaker.isCoolingDown(d, clock + 300_001), false)

  // 3. Transient (unified 3-failure ejection): a short Retry-After never shortens the
  //    5-minute probe window, while a longer one still extends the blocked cooldown.
  breaker.recordFailure(e, { message: 'HTTP 503 Service Unavailable', retryAfterMs: 1_000 }, clock)
  breaker.recordFailure(e, { message: 'HTTP 503 Service Unavailable', retryAfterMs: 1_000 }, clock)
  const shortTransient = breaker.recordFailure(e, { message: 'HTTP 503 Service Unavailable', retryAfterMs: 1_000 }, clock)
  assert.equal(shortTransient.cooldownMs, 300_000, 'Retry-After: 1s must not shorten the 5-minute transient window')
  assert.equal(shortTransient.ejected, true)
  assert.equal(breaker.isCoolingDown(e, clock + 299_999), true)
  assert.equal(breaker.isCoolingDown(e, clock + 300_000), false)
  assert.equal(breaker.probeDue(e, clock + 300_000), true)
  // A Retry-After beyond the 5-minute base still extends it (with a raised clamp ceiling)
  // and the probe stays not-due until both the window and the cooldown are reached.
  const wideBreaker = createRouteBreaker({ now: () => clock, maxRetryAfterMs: 900_000 })
  const g = { backend: 'dsh', provider: 'opencode-go', model: 'cand-g' }
  wideBreaker.recordFailure(g, { message: 'HTTP 503 Service Unavailable' }, clock)
  wideBreaker.recordFailure(g, { message: 'HTTP 503 Service Unavailable' }, clock)
  const longTransient = wideBreaker.recordFailure(g, { message: 'HTTP 503 Service Unavailable', retryAfterMs: 450_000 }, clock)
  assert.equal(longTransient.cooldownMs, 450_000, 'a longer Retry-After extends the transient cooldown')
  assert.equal(longTransient.ejected, true)
  assert.equal(wideBreaker.isCoolingDown(g, clock + 300_000), true, 'the extended cooldown still blocks at the 5-minute mark')
  assert.equal(wideBreaker.probeDue(g, clock + 300_000), false, 'the probe is not due while cooldownUntil is in the future')
  assert.equal(wideBreaker.isCoolingDown(g, clock + 449_999), true)
  assert.equal(wideBreaker.isCoolingDown(g, clock + 450_000), false)
  assert.equal(wideBreaker.probeDue(g, clock + 450_000), true)
})

test('route-breaker: ejected transient tier, rate_limit/auth expiry, fail-open, and canAttempt veto', () => {
  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'magpie', model: 'cand-a' }
  const b = { backend: 'dsh', provider: 'magpie', model: 'cand-b' }
  const c = { backend: 'agy', provider: 'agy', model: 'cand-c' }

  // Transient requires 3 consecutive failures, then ejects immediately.
  const t1 = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  assert.equal(t1.cooldownMs, 0)
  assert.equal(t1.ejected, false)
  assert.equal(breaker.isCoolingDown(a), false)
  const t2 = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  assert.equal(t2.cooldownMs, 0)
  assert.equal(t2.ejected, false)
  assert.equal(breaker.isCoolingDown(a), false, '2 consecutive failures stay below transientThreshold=3')
  const t3 = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  assert.equal(t3.cooldownMs, 300_000)
  assert.equal(t3.ejected, true)
  assert.equal(breaker.isCoolingDown(a), true, 'the 3rd consecutive failure ejects the binding immediately')
  assert.equal(breaker.isCoolingDown(a, clock + 299_999), true, 'ejection never auto-expires before the 5-minute probe window')
  assert.equal(breaker.isCoolingDown(a, clock + 300_000), false)
  assert.equal(breaker.probeDue(a, clock + 300_000), true)

  // Rate limit opens immediately for 60s (or Retry-After) and expires without a probe.
  const rl = breaker.recordFailure(b, { message: 'HTTP 429 Too Many Requests Retry-After: 15' })
  assert.equal(rl.cooldownMs, 15_000)
  assert.equal(rl.ejected, false)
  assert.equal(breaker.isCoolingDown(b), true)

  // Auth opens immediately for 30m and expires without a probe.
  const auth = breaker.recordFailure(c, { code: 'MODEL_NOT_AUTHORIZED' })
  assert.equal(auth.cooldownMs, 30 * 60_000)
  assert.equal(auth.ejected, false)
  assert.equal(breaker.isCoolingDown(c), true)

  // All three blocked -> fail-open returns all veto-surviving candidates.
  const failOpen = breaker.selectCandidates([a, b, c])
  assert.equal(failOpen.allCoolingDown, true)
  assert.equal(failOpen.candidates.length, 3)
  assert.equal(breaker.snapshot()[breakerKeyOf(a)].probe, null, 'selecting never claims a probe')

  // canAttempt veto excludes cand-c even during fail-open.
  const vetoed = breaker.selectCandidates([a, b, c], {
    canAttempt: binding => breakerKeyOf(binding) !== breakerKeyOf(c),
  })
  assert.equal(vetoed.allCoolingDown, true)
  assert.deepEqual(vetoed.candidates.map(x => x.model), ['cand-a', 'cand-b'])
  assert.equal(vetoed.vetoed.length, 1)

  // Advance 16s -> cand-b exits its rate_limit cooldown (no probe needed); cand-a still ejected.
  clock += 16_000
  assert.equal(breaker.isCoolingDown(b), false, 'rate_limit expires on time without probing')
  assert.equal(breaker.probeDue(b), false)
  const afterB = breaker.selectCandidates([a, b])
  assert.equal(afterB.allCoolingDown, false)
  assert.deepEqual(afterB.candidates.map(x => x.model), ['cand-b'])
  assert.equal(afterB.skippedCoolingDown.length, 1)
  assert.equal(breaker.snapshot()[breakerKeyOf(b)].probing, false)
  assert.equal(breaker.snapshot()[breakerKeyOf(b)].probe, null)

  // Single success on cand-b clears its breaker state.
  breaker.recordSuccess(b)
  assert.equal(breaker.isCoolingDown(b), false)
  assert.equal(Object.hasOwn(breaker.snapshot(), breakerKeyOf(b)), false)

  // Auth expires on time without probing after 30 minutes.
  assert.equal(breaker.isCoolingDown(c, clock + 29 * 60_000), true)
  assert.equal(breaker.isCoolingDown(c, clock + 30 * 60_000), false, 'auth expires on time without probing')
  assert.equal(breaker.probeDue(c, clock + 30 * 60_000), false)

  // Monotonic cooldown invariant: a subsequent transient failure must never shorten
  // an existing 30m auth cooldown (e.g. during fail-open retries).
  const beforeShorten = breaker.snapshot()[breakerKeyOf(c)].cooldownUntil
  breaker.recordFailure(c, { message: 'HTTP 503 Service Unavailable' })
  breaker.recordFailure(c, { message: 'HTTP 503 Service Unavailable' })
  breaker.recordFailure(c, { message: 'HTTP 503 Service Unavailable' })
  assert.equal(breaker.snapshot()[breakerKeyOf(c)].cooldownUntil, beforeShorten)
})

test('P2-3: nextSwitchAt compares resolved bindings so explicit role effort and omitted inherited effort do not report a false switch', () => {
  const models = {
    logical: {
      entries: [
        { provider: 'magpie', model: 'same-model', reasoningEffort: 'high', days: [1, 2, 3, 4, 5], windows: [['09:00', '12:00']] },
        { provider: 'magpie', model: 'same-model' },
      ],
    },
  }
  const roleConfig = { provider: 'auto', model: 'logical', reasoningEffort: 'high' }
  assert.equal(
    nextSwitchAt({ models, logicalModel: 'logical', nowMs: shanghaiMs(2024, 3, 4, 10), roleConfig }),
    null,
  )
  // When the role's effort differs ('low'), the switch IS real at 12:00.
  assert.equal(
    nextSwitchAt({
      models,
      logicalModel: 'logical',
      nowMs: shanghaiMs(2024, 3, 4, 10),
      roleConfig: { provider: 'auto', model: 'logical', reasoningEffort: 'low' },
    }),
    shanghaiMs(2024, 3, 4, 12),
  )
})

test('route-breaker: defaults use 3-failure ejection with a 5-minute probe interval (sync and async unified)', () => {
  assert.equal(DEFAULT_BREAKER_OPTIONS.transientThreshold, 3)
  assert.equal(DEFAULT_BREAKER_OPTIONS.transientProbeIntervalMs, 5 * 60_000)
  assert.equal(Object.hasOwn(DEFAULT_BREAKER_OPTIONS, 'transientCooldownMs'), false, 'the old 30s transient cooldown is gone')
  assert.equal(Object.hasOwn(DEFAULT_BREAKER_OPTIONS, 'probeLeaseMs'), false, 'the probe lease is gone')
  assert.equal(Object.hasOwn(DEFAULT_BREAKER_OPTIONS, 'asyncTransientCooldownMs'), false, 'the async-only transient cooldown is gone')

  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const candA = { backend: 'dsh', provider: 'magpie', model: 'unified-a' }
  const candB = { backend: 'dsh', provider: 'magpie', model: 'unified-b' }

  // 1st and 2nd consecutive failures count but never eject.
  const first = breaker.recordFailure(candA, { code: 'PI_AI_ERROR', message: 'empty reply' })
  assert.equal(first.cooldownMs, 0)
  assert.equal(first.ejected, false)
  assert.equal(breaker.isCoolingDown(candA), false)
  const second = breaker.recordFailure(candA, { code: 'PI_AI_ERROR', message: 'empty reply' })
  assert.equal(second.cooldownMs, 0)
  assert.equal(second.ejected, false)
  assert.equal(breaker.isCoolingDown(candA), false)

  // 3rd consecutive failure ejects immediately: blocked now and never auto-expires on its own.
  const opened = breaker.recordFailure(candA, { code: 'PI_AI_ERROR', message: 'empty reply' })
  assert.equal(opened.cooldownMs, 300_000)
  assert.equal(opened.ejected, true)
  assert.equal(opened.nextProbeAt, clock + 300_000)
  assert.equal(opened.probe, null)
  assert.equal(breaker.isCoolingDown(candA), true)
  assert.equal(breaker.isCoolingDown(candA, clock + 299_999), true)
  assert.equal(breaker.isCoolingDown(candA, clock + 300_000), false, 'the ejected binding becomes probeable at the 5-minute mark')
  assert.equal(breaker.probeDue(candA, clock + 299_999), false)
  assert.equal(breaker.probeDue(candA, clock + 300_000), true)
  assert.equal(breaker.snapshot(clock + 10_000_000)[breakerKeyOf(candA)].ejected, true, 'ejection never auto-expires without a successful probe')

  // A second binding behaves identically (no async/sync split in threshold or interval).
  assert.equal(breaker.recordFailure(candB, { code: 'PI_AI_ERROR', message: 'empty reply' }).cooldownMs, 0)
  assert.equal(breaker.recordFailure(candB, { code: 'PI_AI_ERROR', message: 'empty reply' }).cooldownMs, 0)
  assert.equal(breaker.recordFailure(candB, { code: 'PI_AI_ERROR', message: 'empty reply' }).cooldownMs, 300_000)
  assert.equal(breaker.isCoolingDown(candB), true)
  breaker.recordSuccess(candB)
  assert.equal(Object.hasOwn(breaker.snapshot(), breakerKeyOf(candB)), false)
})

test('route-breaker: ejected probe API (probeDue/beginProbe single-flight/completeProbe/releaseProbe) and candidate selection', () => {
  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'magpie', model: 'probe-a' }
  const b = { backend: 'dsh', provider: 'magpie', model: 'probe-b' }
  const eject = () => {
    breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' }, clock)
    breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' }, clock)
    return breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' }, clock)
  }

  const ejected = eject()
  assert.equal(ejected.ejected, true)
  assert.equal(ejected.nextProbeAt, clock + 300_000)
  assert.equal(ejected.probe, null)

  // Before the window: selectCandidates skips the ejected binding and claims nothing.
  const cooling = breaker.selectCandidates([a, b], { nowMs: clock + 299_999 })
  assert.deepEqual(cooling.candidates.map(x => x.model), ['probe-b'])
  assert.deepEqual(cooling.skippedCoolingDown.map(x => x.model), ['probe-a'])
  assert.equal(cooling.allCoolingDown, false)
  assert.equal(breaker.probeDue(a, clock + 299_999), false)
  assert.equal(breaker.snapshot()[breakerKeyOf(a)].probe, null, 'selecting never claims a probe')

  // At the 5-minute mark the probe is due; beginProbe claims single-flight.
  const probeAt = clock + 300_000
  assert.equal(breaker.probeDue(a, probeAt), true)
  assert.equal(breaker.beginProbe(a, probeAt), true)
  assert.equal(breaker.beginProbe(a, probeAt), false, 'only one probe may be in flight per binding')
  assert.equal(breaker.probeDue(a, probeAt), false)
  assert.equal(breaker.beginProbe(b, probeAt), false, 'a healthy binding is never probed')
  const probingSnap = breaker.snapshot(probeAt)[breakerKeyOf(a)]
  assert.equal(probingSnap.probe.startedAt, probeAt)
  assert.equal(probingSnap.probing, true)
  assert.equal(probingSnap.coolingDown, true, 'an in-flight probe keeps the binding blocked for real dispatch selection')
  // While the probe is in flight, selection skips it and returns only the fallback.
  const duringProbe = breaker.selectCandidates([a, b], { nowMs: probeAt })
  assert.deepEqual(duringProbe.candidates.map(x => x.model), ['probe-b'])
  assert.deepEqual(duringProbe.skippedCoolingDown.map(x => x.model), ['probe-a'])
  assert.equal(duringProbe.allCoolingDown, false)

  // Failed probe: keeps ejected, pushes nextProbeAt 5 more minutes, does not increment consecutiveFails.
  breaker.completeProbe(a, { ok: false, nowMs: probeAt })
  const failedSnap = breaker.snapshot(probeAt)[breakerKeyOf(a)]
  assert.equal(failedSnap.probe, null)
  assert.equal(failedSnap.probing, false)
  assert.equal(failedSnap.ejected, true)
  assert.equal(failedSnap.consecutiveFails, 3, 'a failed probe never increments consecutiveFails')
  assert.equal(failedSnap.nextProbeAt, probeAt + 300_000)
  assert.equal(failedSnap.cooldownUntil, probeAt + 300_000)
  assert.equal(failedSnap.lastFailureAt, probeAt)
  assert.equal(failedSnap.remainingMs, 300_000)
  assert.equal(breaker.isCoolingDown(a, probeAt), true)
  assert.equal(breaker.isCoolingDown(a, probeAt + 299_999), true)
  assert.equal(breaker.isCoolingDown(a, probeAt + 300_000), false)
  assert.equal(breaker.probeDue(a, probeAt + 299_999), false)
  assert.equal(breaker.probeDue(a, probeAt + 300_000), true)
  assert.deepEqual(breaker.selectCandidates([a, b], { nowMs: probeAt + 1_000 }).candidates.map(x => x.model), ['probe-b'])

  // Successful probe at the next window clears the state and restores preference.
  const nextProbeAt = probeAt + 300_000
  assert.equal(breaker.beginProbe(a, nextProbeAt), true)
  breaker.completeProbe(a, { ok: true, nowMs: nextProbeAt })
  assert.equal(Object.hasOwn(breaker.snapshot(nextProbeAt), breakerKeyOf(a)), false)
  assert.equal(breaker.isCoolingDown(a, nextProbeAt), false)
  assert.equal(breaker.probeDue(a, nextProbeAt), false)
  const restored = breaker.selectCandidates([a, b], { nowMs: nextProbeAt })
  assert.deepEqual(restored.candidates.map(x => x.model), ['probe-a', 'probe-b'])

  // releaseProbe only drops the marker (unsupported-probe degradation): once the
  // window is due, selection treats the binding as a half-open real attempt again.
  eject()
  const degradeAt = clock + 300_000
  assert.equal(breaker.beginProbe(a, degradeAt), true)
  breaker.releaseProbe(a)
  const released = breaker.snapshot(degradeAt)[breakerKeyOf(a)]
  assert.equal(released.probe, null)
  assert.equal(released.probing, false)
  assert.equal(released.ejected, true, 'releaseProbe never clears the ejection')
  assert.equal(released.consecutiveFails, 3)
  assert.equal(breaker.isCoolingDown(a, degradeAt), false, 'released probe lets the real dispatch act as a half-open attempt')
  assert.equal(breaker.probeDue(a, degradeAt), true, 'the probe stays due for a later capable dispatch')
  assert.deepEqual(breaker.selectCandidates([a, b], { nowMs: degradeAt }).candidates.map(x => x.model), ['probe-a', 'probe-b'])
  // releaseProbe no-ops on unknown or probe-less bindings.
  breaker.releaseProbe({ provider: 'nobody', model: 'none' })
  breaker.releaseProbe(b)
  assert.equal(Object.hasOwn(breaker.snapshot(), breakerKeyOf(b)), false)
})

test('route-breaker: old-run failures inside the ejection window keep nextProbeAt; a failure at the probe window pushes it another 5 minutes', () => {
  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'magpie', model: 'window-a' }

  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  const opened = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  const scheduledProbe = opened.nextProbeAt
  assert.equal(scheduledProbe, clock + 300_000)

  // An in-flight older run settling 10s later must NOT push the scheduled probe.
  const inWindow = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' }, clock + 10_000)
  assert.equal(inWindow.ejected, true)
  assert.equal(inWindow.consecutiveFails, 4)
  assert.equal(inWindow.nextProbeAt, scheduledProbe, 'in-window failures never delay the scheduled probe')
  assert.equal(inWindow.cooldownUntil, scheduledProbe, 'in-window old-run failures never extend cooldownUntil past the scheduled probe')
  assert.equal(breaker.probeDue(a, scheduledProbe), true, 'the probe is due exactly at the originally scheduled time')

  // At the probe window, a real half-open attempt failing pushes the next probe another 5 minutes.
  const atWindow = scheduledProbe
  const windowFailure = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' }, atWindow)
  assert.equal(windowFailure.ejected, true)
  assert.equal(windowFailure.consecutiveFails, 5)
  assert.equal(windowFailure.nextProbeAt, atWindow + 300_000)
  assert.equal(windowFailure.cooldownUntil, atWindow + 300_000)
  assert.equal(breaker.isCoolingDown(a, atWindow), true)
  assert.equal(breaker.probeDue(a, atWindow + 299_999), false)
  assert.equal(breaker.probeDue(a, atWindow + 300_000), true)
})

test('route-breaker: an old run settling while a probe is in flight leaves the probe marker intact', () => {
  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'magpie', model: 'probe-old-a' }
  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  const probeAt = clock + 300_000
  assert.equal(breaker.beginProbe(a, probeAt), true)

  // Another already-dispatched run settles while the pre-check probe is in flight.
  const oldSettle = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' }, probeAt)
  assert.equal(oldSettle.probe.startedAt, probeAt, 'an old run settling must not clear the in-flight probe marker')
  assert.equal(breaker.snapshot(probeAt)[breakerKeyOf(a)].probing, true)
  assert.equal(breaker.probeDue(a, probeAt), false)
  assert.equal(breaker.selectCandidates([a], { nowMs: probeAt }).allCoolingDown, true, 'the binding stays blocked while the probe is in flight')

  breaker.completeProbe(a, { ok: true, nowMs: probeAt })
  assert.equal(Object.hasOwn(breaker.snapshot(probeAt), breakerKeyOf(a)), false)
})

test('route-breaker: a success settlement during an in-flight probe keeps the marker and the probe result still lands', () => {
  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'magpie', model: 'probe-success-a' }
  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  const probeAt = clock + 300_000
  assert.equal(breaker.beginProbe(a, probeAt), true)

  // An older run that crossed the window completes while the probe is in flight:
  // recordSuccess must NOT erase the state/probe marker.
  breaker.recordSuccess(a)
  const snap = breaker.snapshot(probeAt)[breakerKeyOf(a)]
  assert.ok(snap, 'the state must survive a success settlement during an in-flight probe')
  assert.equal(snap.probe.startedAt, probeAt)
  assert.equal(snap.probing, true)
  assert.equal(snap.ejected, true)
  assert.equal(breaker.probeDue(a, probeAt), false, 'the in-flight probe still owns the window')
  const during = breaker.selectCandidates([a], { nowMs: probeAt })
  assert.equal(during.allCoolingDown, true, 'real dispatch selection stays blocked while the probe is in flight')
  assert.equal(during.candidates.length, 1)

  // The probe still lands its failure: state stays ejected and the next probe is pushed 5 minutes out.
  breaker.completeProbe(a, { ok: false, nowMs: probeAt })
  const afterFail = breaker.snapshot(probeAt)[breakerKeyOf(a)]
  assert.equal(afterFail.probe, null)
  assert.equal(afterFail.ejected, true)
  assert.equal(afterFail.consecutiveFails, 3)
  assert.equal(afterFail.nextProbeAt, probeAt + 300_000)
  assert.equal(afterFail.cooldownUntil, probeAt + 300_000)
  assert.equal(breaker.isCoolingDown(a, probeAt), true)

  // Once no probe is in flight, recordSuccess clears the state again.
  breaker.recordSuccess(a)
  assert.equal(Object.hasOwn(breaker.snapshot(probeAt), breakerKeyOf(a)), false)
})

test('P2-2: route-breaker isolates transientFails from auth/rate_limit and resets after transientWindowMs', () => {
  assert.equal(DEFAULT_BREAKER_OPTIONS.transientWindowMs, 15 * 60_000)

  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'magpie', model: 'p22-a' }
  const b = { backend: 'dsh', provider: 'magpie', model: 'p22-b' }
  const c = { backend: 'dsh', provider: 'magpie', model: 'p22-c' }

  // 2x 429 + 1x 502 must NOT eject and must report transientFails === consecutiveFails === 1.
  const r1 = breaker.recordFailure(a, { message: 'HTTP 429 Too Many Requests' }, clock)
  assert.equal(r1.transientFails, 0)
  assert.equal(r1.consecutiveFails, 0)
  assert.equal(r1.ejected, false)
  const r2 = breaker.recordFailure(a, { message: 'HTTP 429 Too Many Requests' }, clock + 1_000)
  assert.equal(r2.transientFails, 0)
  assert.equal(r2.consecutiveFails, 0)
  const r3 = breaker.recordFailure(a, { message: 'HTTP 502 Bad Gateway' }, clock + 2_000)
  assert.equal(r3.ejected, false)
  assert.equal(r3.transientFails, 1)
  assert.equal(r3.consecutiveFails, 1)
  assert.equal(r3.lastTransientFailureAt, clock + 2_000)

  // 2x 503 separated by >15m then 1x 503 resets transientFails to 1 and does not eject.
  const t1 = breaker.recordFailure(b, { message: 'HTTP 503 Service Unavailable' }, clock)
  assert.equal(t1.transientFails, 1)
  const t2 = breaker.recordFailure(b, { message: 'HTTP 503 Service Unavailable' }, clock + 60_000)
  assert.equal(t2.transientFails, 2)
  assert.equal(t2.ejected, false)
  const t3 = breaker.recordFailure(b, { message: 'HTTP 503 Service Unavailable' }, clock + 60_000 + 15 * 60_000 + 1)
  assert.equal(t3.transientFails, 1)
  assert.equal(t3.consecutiveFails, 1)
  assert.equal(t3.ejected, false)

  // auth and rate_limit failures after transient failures do not mutate transientFails or lastTransientFailureAt.
  const c1 = breaker.recordFailure(c, { message: 'HTTP 503 Service Unavailable' }, clock)
  assert.equal(c1.transientFails, 1)
  const c2 = breaker.recordFailure(c, { code: 'MODEL_NOT_AUTHORIZED' }, clock + 5_000)
  assert.equal(c2.transientFails, 1)
  assert.equal(c2.consecutiveFails, 1)
  assert.equal(c2.lastTransientFailureAt, clock)
  const c3 = breaker.recordFailure(c, { message: 'HTTP 429 Too Many Requests' }, clock + 10_000)
  assert.equal(c3.transientFails, 1)
  assert.equal(c3.consecutiveFails, 1)
  assert.equal(c3.lastTransientFailureAt, clock)
})

test('P3-3: parseRetryAfterMs and recordFailure parse RFC 9110 HTTP-date relative to injected nowMs', () => {
  const baseNow = Date.UTC(2027, 0, 2, 1, 0, 0)
  const plus45s = new Date(baseNow + 45_000).toUTCString()
  const plus10m = new Date(baseNow + 600_000).toUTCString()
  const minus10s = new Date(baseNow - 10_000).toUTCString()

  // Header HTTP-date: future in-range, future clamped to max, past -> null, invalid -> null.
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': plus45s } }, { nowMs: baseNow }), 45_000)
  assert.equal(parseRetryAfterMs({ headers: { 'Retry-After': plus10m } }, { nowMs: baseNow }), 300_000)
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': minus10s } }, { nowMs: baseNow }), null)
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': 'not-a-date' } }, { nowMs: baseNow }), null)
  // Invalid/past header must NOT fall back to text matching.
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': minus10s }, message: 'Retry-After: 90' }, { nowMs: baseNow }), null)
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': 'bad' }, message: 'Retry-After: 90' }, { nowMs: baseNow }), null)

  // Numeric string header still parses as seconds (with trim); 0 -> null.
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': ' 12 ' } }, { nowMs: baseNow }), 12_000)
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': '0' } }, { nowMs: baseNow }), null)

  // Text fallback HTTP-date.
  assert.equal(parseRetryAfterMs({ message: `HTTP 429 Retry-After: ${plus45s}` }, { nowMs: baseNow }), 45_000)
  assert.equal(parseRetryAfterMs({ message: `HTTP 429 Retry-After: ${plus10m}` }, { nowMs: baseNow }), 300_000)
  assert.equal(parseRetryAfterMs({ message: `HTTP 429 Retry-After: ${minus10s}` }, { nowMs: baseNow }), null)

  // recordFailure uses the injected clock `nowMs` when parsing HTTP-date headers.
  const breaker = createRouteBreaker({ now: () => baseNow })
  const binding = { backend: 'dsh', provider: 'magpie', model: 'p33-http-date' }
  const res = breaker.recordFailure(binding, {
    message: 'HTTP 429 Too Many Requests',
    headers: { 'retry-after': new Date(baseNow + 90_000).toUTCString() },
  }, baseNow)
  assert.equal(res.cooldownMs, 90_000)
  assert.equal(breaker.isCoolingDown(binding, baseNow + 89_000), true)
  assert.equal(breaker.isCoolingDown(binding, baseNow + 90_001), false)
})

test('F2: isFailoverError never fails over on AGY_FORBIDDEN_TOOL even when message contains retryable terms', () => {
  const envelope = (message, code) => ({
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'EasyDevDelegationError', code } },
  })
  for (const message of [
    'upstream unavailable after forbidden tool',
    'request timeout during tool termination',
    'HTTP 503 service error while stopping forbidden tool',
    'HTTP 429 Too Many Requests quota exhausted',
    'GoUsageLimitError',
    '400 [code=upstream_error] ECONNRESET ETIMEDOUT',
  ]) {
    assert.equal(isFailoverError(envelope(message, 'AGY_FORBIDDEN_TOOL')), false, `AGY_FORBIDDEN_TOOL must beat: ${message}`)
  }
  assert.equal(isFailoverError(envelope('rate_limit reached', 'agy_forbidden_tool')), false)
  assert.equal(isFailoverError({ code: 'AGY_FORBIDDEN_TOOL', message: 'unavailable timeout 503' }), false)
  assert.equal(isFailoverError(Object.assign(new Error('HTTP 429 quota exhausted'), { code: 'AGY_FORBIDDEN_TOOL' })), false)
})
