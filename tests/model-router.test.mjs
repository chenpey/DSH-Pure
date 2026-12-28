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
  resolveRouting,
  ROUTING_TIME_ZONE,
} from '../plugin/lib/model-router.js'
import { normalizeEasyDevConfig } from '../plugin/config.js'
import {
  breakerKeyOf,
  classifyFailoverTier,
  createRouteBreaker,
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
  assert.equal(isFailoverError(envelope('model returned malformed output')), false)
  assert.equal(isFailoverError(envelope('prompt rejected by policy')), false)
  assert.equal(isFailoverError(null), false)
  assert.equal(isFailoverError(undefined), false)
  assert.equal(isFailoverError(''), false)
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

test('route-breaker: tiered cooldowns, half-open recovery, fail-open, and canAttempt veto', () => {
  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const a = { backend: 'dsh', provider: 'magpie', model: 'cand-a' }
  const b = { backend: 'dsh', provider: 'magpie', model: 'cand-b' }
  const c = { backend: 'agy', provider: 'agy', model: 'cand-c' }

  // Transient requires 2 consecutive failures before opening 30s cooldown.
  const t1 = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  assert.equal(t1.cooldownMs, 0)
  assert.equal(breaker.isCoolingDown(a), false)
  const t2 = breaker.recordFailure(a, { message: 'HTTP 503 Service Unavailable' })
  assert.equal(t2.cooldownMs, 30_000)
  assert.equal(breaker.isCoolingDown(a), true)

  // Rate limit opens immediately for 60s (or Retry-After).
  const rl = breaker.recordFailure(b, { message: 'HTTP 429 Too Many Requests Retry-After: 15' })
  assert.equal(rl.cooldownMs, 15_000)
  assert.equal(breaker.isCoolingDown(b), true)

  // Auth opens immediately for 30m.
  const auth = breaker.recordFailure(c, { code: 'MODEL_NOT_AUTHORIZED' })
  assert.equal(auth.cooldownMs, 30 * 60_000)
  assert.equal(breaker.isCoolingDown(c), true)

  // All three cooling down -> fail-open returns all veto-surviving candidates.
  const failOpen = breaker.selectCandidates([a, b, c])
  assert.equal(failOpen.allCoolingDown, true)
  assert.equal(failOpen.candidates.length, 3)

  // canAttempt veto excludes cand-c even during fail-open.
  const vetoed = breaker.selectCandidates([a, b, c], {
    canAttempt: binding => breakerKeyOf(binding) !== breakerKeyOf(c),
  })
  assert.equal(vetoed.allCoolingDown, true)
  assert.deepEqual(vetoed.candidates.map(x => x.model), ['cand-a', 'cand-b'])
  assert.equal(vetoed.vetoed.length, 1)

  // Advance 16s -> cand-b exits 15s cooldown (half-open); cand-a still cooling.
  clock += 16_000
  const afterB = breaker.selectCandidates([a, b])
  assert.equal(afterB.allCoolingDown, false)
  assert.deepEqual(afterB.candidates.map(x => x.model), ['cand-b'])
  assert.equal(afterB.skippedCoolingDown.length, 1)

  // Single success on cand-b clears its breaker state.
  breaker.recordSuccess(b)
  assert.equal(breaker.isCoolingDown(b), false)
  assert.equal(Object.hasOwn(breaker.snapshot(), breakerKeyOf(b)), false)

  // Monotonic cooldown invariant: a subsequent transient failure must never shorten
  // an existing 30m auth cooldown (e.g. during fail-open retries).
  const beforeShorten = breaker.snapshot()[breakerKeyOf(c)].cooldownUntil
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

test('route-breaker: asyncSettlement transient failures use 5-minute cooldown while sync transient stays 30s', () => {
  let clock = 1_000_000
  const breaker = createRouteBreaker({ now: () => clock })
  const asyncCand = { backend: 'dsh', provider: 'magpie', model: 'async-cand' }
  const syncCand = { backend: 'dsh', provider: 'magpie', model: 'sync-cand' }

  // Sync transient: 2 consecutive failures -> 30s cooldown.
  assert.equal(breaker.recordFailure(syncCand, { code: 'PI_AI_ERROR', message: 'empty reply' }).cooldownMs, 0)
  assert.equal(breaker.recordFailure(syncCand, { code: 'PI_AI_ERROR', message: 'empty reply' }).cooldownMs, 30_000)

  // Async settlement transient: 1st failure does not trip; 2nd consecutive opens 5-minute (300_000ms) cooldown.
  const first = breaker.recordFailure(asyncCand, { code: 'PI_AI_ERROR', message: 'empty reply' }, clock, { asyncSettlement: true })
  assert.equal(first.cooldownMs, 0)
  assert.equal(breaker.isCoolingDown(asyncCand), false)

  const second = breaker.recordFailure(asyncCand, { code: 'PI_AI_ERROR', message: 'empty reply' }, clock, { asyncSettlement: true })
  assert.equal(second.cooldownMs, 5 * 60_000)
  assert.equal(breaker.isCoolingDown(asyncCand), true)

  // After 60s, sync candidate has exited cooldown, while async candidate is still cooling down.
  clock += 60_000
  assert.equal(breaker.isCoolingDown(syncCand), false)
  assert.equal(breaker.isCoolingDown(asyncCand), true)

  // After 5m + 1ms, async candidate exits cooldown and a subsequent success clears its breaker state.
  clock += 4 * 60_000 + 1
  assert.equal(breaker.isCoolingDown(asyncCand), false)
  breaker.recordSuccess(asyncCand)
  assert.equal(Object.hasOwn(breaker.snapshot(), breakerKeyOf(asyncCand)), false)
})
