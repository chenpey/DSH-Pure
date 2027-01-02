#!/usr/bin/env node
/**
 * Offline aggregator for EasyDev's `audit-events.jsonl` telemetry log.
 *
 * Reads on-disk JSONL (not bounded by the in-memory 200-event ring) and
 * summarizes the §4 acceptance metrics from `OPTIMIZATION_PLAN.md`:
 *  - Approval health (`dispatch_rejected`, `missing_stage_with_spec_ref`, `SPEC_NOT_APPROVED`)
 *  - Design handoff & review quality (`settlement`: `designOutputOutcome`, `verdict` excluding null)
 *  - Tool I/O efficiency (`tool_io`: per-tool `modelChars`, bash `commandClass`, `grep` truncation, `read` repeat rate, `largeOutput`)
 *  - Wait cycles, todo gate, guard actions, routing failovers, and context compaction health
 *
 * Usage:
 *   node scripts/audit-report.mjs [--file <path>] [--all-rotations] [--since <7d|24h|ISO>] [--session <id>] [--top <N>] [--json]
 */
import { existsSync, readFileSync } from 'node:fs'
import { DEFAULT_AUDIT_MAX_BACKUPS, defaultAuditLogPath } from '../plugin/lib/audit-log.js'
import { isMainModule } from './lib/cli-utils.mjs'

export const TOOL_IO_BUCKET_TOOLS = Object.freeze(['bash', 'grep', 'read', 'web_fetch'])
export const TOOL_IO_BUCKET_KEYS = Object.freeze(['lt8k', '8kTo16k', '16kTo45k', 'gt45k'])

export const PHASE5A_GATE_THRESHOLDS = Object.freeze({
  windowDays: 7,
  minValidSessions: 10,
  minToolCalls: 50,
  minLongSessions: 10,
  longSessionMinModelChars: 46080,
  o1ReadSharePct: 35,
  o1UnrangedReadPct: 40,
  o2MidBucketSharePct: 15,
})

function toolIoBucketKey(modelChars) {
  if (modelChars < 8192) return 'lt8k'
  if (modelChars < 16384) return '8kTo16k'
  if (modelChars <= 46080) return '16kTo45k'
  return 'gt45k'
}

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*([smhdw])$/iu
const DURATION_UNITS_MS = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
}

export function parseSinceArg(raw, nowMs = Date.now()) {
  if (raw === null || raw === undefined || raw === '') return null
  const text = String(raw).trim()
  if (/^\d+$/u.test(text)) {
    const num = Number(text)
    return Number.isFinite(num) ? num : null
  }
  const match = DURATION_RE.exec(text)
  if (match) {
    const amount = Number(match[1])
    const unit = match[2].toLowerCase()
    return Math.round(nowMs - amount * DURATION_UNITS_MS[unit])
  }
  const parsed = Date.parse(text)
  if (!Number.isNaN(parsed)) return parsed
  throw new Error(`Invalid --since value: ${raw} (use e.g. 7d, 24h, 2026-12-31, or epoch ms)`)
}

export function parseCliArgs(argv, nowMs = Date.now()) {
  const opts = {
    file: null,
    allRotations: false,
    sinceMs: null,
    sessionId: null,
    top: 10,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--all-rotations') {
      opts.allRotations = true
    } else if (arg === '--file' || arg === '-f') {
      opts.file = argv[++i] ?? null
    } else if (arg.startsWith('--file=')) {
      opts.file = arg.slice('--file='.length)
    } else if (arg === '--since') {
      opts.sinceMs = parseSinceArg(argv[++i], nowMs)
    } else if (arg.startsWith('--since=')) {
      opts.sinceMs = parseSinceArg(arg.slice('--since='.length), nowMs)
    } else if (arg === '--session') {
      opts.sessionId = argv[++i] ?? null
    } else if (arg.startsWith('--session=')) {
      opts.sessionId = arg.slice('--session='.length)
    } else if (arg === '--top') {
      const n = Number(argv[++i])
      if (Number.isInteger(n) && n >= 1) opts.top = n
    } else if (arg.startsWith('--top=')) {
      const n = Number(arg.slice('--top='.length))
      if (Number.isInteger(n) && n >= 1) opts.top = n
    } else if (!arg.startsWith('-') && opts.file === null) {
      opts.file = arg
    }
  }
  return opts
}

export function resolveAuditFiles(basePath, { allRotations = false, maxBackups = DEFAULT_AUDIT_MAX_BACKUPS } = {}) {
  const files = []
  if (allRotations) {
    for (let i = maxBackups; i >= 1; i--) {
      const rotated = `${basePath}.${i}`
      if (existsSync(rotated)) files.push(rotated)
    }
  }
  if (existsSync(basePath)) files.push(basePath)
  return files
}

export function parseAuditJsonl(text) {
  const events = []
  let parseErrors = 0
  if (typeof text !== 'string' || text === '') return { events, parseErrors }
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed)
      } else {
        parseErrors++
      }
    } catch {
      parseErrors++
    }
  }
  return { events, parseErrors }
}

function inc(map, key, delta = 1) {
  const k = key ?? 'unknown'
  map.set(k, (map.get(k) ?? 0) + delta)
}

function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function mapToSortedEntries(map) {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
}

function pct(part, total) {
  if (!total) return 0
  return Math.round((part / total) * 1000) / 10
}

export function summarizeAuditEvents(rawEvents, { sinceMs = null, sessionId = null, top = 10 } = {}) {
  const events = rawEvents.filter(ev => {
    if (sinceMs !== null && (!Number.isFinite(ev.ts) || ev.ts < sinceMs)) return false
    if (sessionId !== null && ev.sessionId !== sessionId) return false
    return true
  })

  const byKind = new Map()
  const sessions = new Set()
  let firstTs = null
  let lastTs = null

  // Approval health
  const rejectedByCode = new Map()
  const rejectedByReason = new Map()
  let missingStageWithSpecRef = 0
  let specNotApproved = 0
  const specApprovalOutcome = new Map()

  // Settlement & design handoff & review quality
  const settlementByRoleRunner = new Map()
  const designOutputOutcome = new Map()
  const reviewVerdicts = new Map()
  let reviewNullVerdictCount = 0
  let reviewWithVerdictTotal = 0
  let reviewRejectedCount = 0

  // Tool I/O
  const toolStats = new Map()
  const toolIoBuckets = Object.fromEntries(
    TOOL_IO_BUCKET_TOOLS.map(tool => [tool, { total: 0, lt8k: 0, '8kTo16k': 0, '16kTo45k': 0, gt45k: 0 }]),
  )
  const sessionModelChars = new Map()
  const bashByClass = new Map()
  const largeBashSummaries = new Map()
  let totalToolModelChars = 0
  let grepTotal = 0
  let grepTruncated = 0
  let readTotal = 0
  let readHasRange = 0
  let readRepeatChecked = 0
  let readRepeatHits = 0

  // Wait cycles
  let waitTotal = 0
  let waitTimedOut = 0
  let missedParallelCycles = 0
  let missedParallelReadyTotal = 0
  const waitByMode = new Map()
  const waitedMsList = []

  // Todo gate / guard / routing
  let todoGateTotal = 0
  let todoGateInjected = 0
  const todoGateReasons = new Map()
  const guardByAction = new Map()
  const guardByRule = new Map()
  let routingTotal = 0
  let routingError = 0
  let routingFailovers = 0

  // Compaction
  const compactionByEvent = new Map()
  const compactionSessions = new Set()
  const compactionStartBySession = new Map()
  const compactionErrors = new Map()
  let totalShadowedCount = 0
  let totalShadowedTokens = 0

  for (const ev of events) {
    const kind = typeof ev.kind === 'string' ? ev.kind : 'unknown'
    inc(byKind, kind)
    if (typeof ev.sessionId === 'string' && ev.sessionId) sessions.add(ev.sessionId)
    if (Number.isFinite(ev.ts)) {
      if (firstTs === null || ev.ts < firstTs) firstTs = ev.ts
      if (lastTs === null || ev.ts > lastTs) lastTs = ev.ts
    }

    if (kind === 'dispatch_rejected') {
      const code = ev.code ?? 'unknown'
      const reasonClass = ev.reasonClass ?? 'none'
      inc(rejectedByCode, code)
      inc(rejectedByReason, reasonClass)
      if (reasonClass === 'missing_stage_with_spec_ref') missingStageWithSpecRef++
      if (code === 'SPEC_NOT_APPROVED') specNotApproved++
    } else if (kind === 'settlement') {
      const role = ev.role ?? 'unknown'
      const runner = ev.runner ?? 'unknown'
      const bucketKey = `${role} (${runner})`
      let bucket = settlementByRoleRunner.get(bucketKey)
      if (!bucket) {
        bucket = { role, runner, count: 0, durations: [], outputChars: [] }
        settlementByRoleRunner.set(bucketKey, bucket)
      }
      bucket.count++
      if (Number.isFinite(ev.durationMs)) bucket.durations.push(ev.durationMs)
      if (Number.isFinite(ev.outputChars)) bucket.outputChars.push(ev.outputChars)

      if (ev.specApprovalOutcome) inc(specApprovalOutcome, ev.specApprovalOutcome)
      if (ev.designOutputOutcome) inc(designOutputOutcome, ev.designOutputOutcome)

      const isReviewRole = role === 'designReview' || role === 'review' || role === 'standaloneReview'
      if (isReviewRole) {
        if (typeof ev.verdict === 'string' && ev.verdict !== '') {
          reviewWithVerdictTotal++
          inc(reviewVerdicts, ev.verdict)
          if (ev.verdict !== 'approve') reviewRejectedCount++
        } else {
          reviewNullVerdictCount++
        }
      }
    } else if (kind === 'tool_io') {
      const tool = ev.tool ?? 'unknown'
      const modelChars = Number.isFinite(ev.modelChars) ? ev.modelChars : 0
      totalToolModelChars += modelChars
      if (ev.sessionId) inc(sessionModelChars, ev.sessionId, modelChars)

      let ts = toolStats.get(tool)
      if (!ts) {
        ts = { tool, count: 0, totalModelChars: 0, modelCharsList: [], largeOutput: 0, errors: 0 }
        toolStats.set(tool, ts)
      }
      ts.count++
      ts.totalModelChars += modelChars
      ts.modelCharsList.push(modelChars)
      if (ev.largeOutput === true) ts.largeOutput++
      if (ev.isError === true) ts.errors++

      const bucketTool = tool === 'execute' ? 'bash' : tool
      if (Object.hasOwn(toolIoBuckets, bucketTool)) {
        const bucket = toolIoBuckets[bucketTool]
        bucket.total++
        bucket[toolIoBucketKey(modelChars)]++
      }

      if (tool === 'bash' || tool === 'execute') {
        const cls = ev.commandClass ?? 'other'
        let bc = bashByClass.get(cls)
        if (!bc) {
          bc = { commandClass: cls, count: 0, totalModelChars: 0, simpleCount: 0, largeOutput: 0 }
          bashByClass.set(cls, bc)
        }
        bc.count++
        bc.totalModelChars += modelChars
        if (ev.isSimpleCommand === true) bc.simpleCount++
        if (ev.largeOutput === true) {
          bc.largeOutput++
          if (typeof ev.commandSummary === 'string' && ev.commandSummary) {
            inc(largeBashSummaries, ev.commandSummary)
          }
        }
      } else if (tool === 'grep') {
        grepTotal++
        if (ev.truncated === true) grepTruncated++
      } else if (tool === 'read') {
        readTotal++
        if (ev.hasRange === true) readHasRange++
        if (typeof ev.isRepeatRead === 'boolean') {
          readRepeatChecked++
          if (ev.isRepeatRead) readRepeatHits++
        }
      }
    } else if (kind === 'wait_cycle') {
      waitTotal++
      if (ev.timedOut === true) waitTimedOut++
      if (Number.isFinite(ev.missedParallelReadyCount) && ev.missedParallelReadyCount > 0) {
        missedParallelCycles++
        missedParallelReadyTotal += Math.floor(ev.missedParallelReadyCount)
      }
      const mode = ev.mode ?? 'unknown'
      let wm = waitByMode.get(mode)
      if (!wm) {
        wm = { mode, count: 0, timedOut: 0 }
        waitByMode.set(mode, wm)
      }
      wm.count++
      if (ev.timedOut === true) wm.timedOut++
      if (Number.isFinite(ev.waitedMs)) waitedMsList.push(ev.waitedMs)
    } else if (kind === 'todo_gate') {
      todoGateTotal++
      if (ev.injected === true) todoGateInjected++
      inc(todoGateReasons, ev.reason ?? 'unspecified')
    } else if (kind === 'guard') {
      inc(guardByAction, ev.action ?? 'unknown')
      inc(guardByRule, ev.ruleId ?? 'unknown')
    } else if (kind === 'routing') {
      routingTotal++
      if (ev.status !== 'ok') routingError++
      if (Number.isFinite(ev.failoverCount)) routingFailovers += ev.failoverCount
    } else if (kind === 'compaction') {
      const ce = ev.event ?? 'other'
      inc(compactionByEvent, ce)
      if (ev.sessionId) {
        compactionSessions.add(ev.sessionId)
        if (ce === 'start') inc(compactionStartBySession, ev.sessionId)
      }
      if (Number.isFinite(ev.shadowedCount)) totalShadowedCount += ev.shadowedCount
      if (Number.isFinite(ev.shadowedTokenCount)) totalShadowedTokens += ev.shadowedTokenCount
      if (typeof ev.error === 'string' && ev.error) inc(compactionErrors, ev.error)
    }
  }

  const toolsRanked = [...toolStats.values()]
    .sort((a, b) => b.totalModelChars - a.totalModelChars || b.count - a.count)
    .slice(0, top)
    .map(t => ({
      tool: t.tool,
      count: t.count,
      totalModelChars: t.totalModelChars,
      sharePct: pct(t.totalModelChars, totalToolModelChars),
      p50ModelChars: percentile(t.modelCharsList, 50),
      p90ModelChars: percentile(t.modelCharsList, 90),
      largeOutput: t.largeOutput,
      errors: t.errors,
    }))

  const bashTotalModelChars = [...bashByClass.values()].reduce((acc, b) => acc + b.totalModelChars, 0)
  const bashLargeOutputTotal = [...bashByClass.values()].reduce((acc, b) => acc + b.largeOutput, 0)
  const bashClasses = [...bashByClass.values()]
    .sort((a, b) => b.totalModelChars - a.totalModelChars || b.count - a.count)
    .map(b => ({
      ...b,
      shareOfBashPct: pct(b.totalModelChars, bashTotalModelChars),
      shareOfAllToolsPct: pct(b.totalModelChars, totalToolModelChars),
    }))

  const settlements = [...settlementByRoleRunner.values()]
    .sort((a, b) => b.count - a.count || a.role.localeCompare(b.role))
    .map(s => ({
      role: s.role,
      runner: s.runner,
      count: s.count,
      p50DurationMs: percentile(s.durations, 50),
      p90DurationMs: percentile(s.durations, 90),
      avgOutputChars: s.outputChars.length > 0
        ? Math.round(s.outputChars.reduce((a, b) => a + b, 0) / s.outputChars.length)
        : null,
    }))

  const sessionTotals = [...sessionModelChars.values()]
  const loopCompactionSessions = [...compactionStartBySession.entries()]
    .filter(([, count]) => count >= 3)
    .map(([sid, count]) => ({ sessionId: sid, starts: count }))

  // Data-driven Phase 3 / P2-5 gate signals
  const grepModelChars = toolStats.get('grep')?.totalModelChars ?? 0
  const bashTestModelChars = bashByClass.get('test')?.totalModelChars ?? 0
  const docReadModelChars = bashByClass.get('doc_read')?.totalModelChars ?? 0
  const readModelChars = toolStats.get('read')?.totalModelChars ?? 0

  // Phase 5A decision gate (single threshold source: PHASE5A_GATE_THRESHOLDS)
  const T = PHASE5A_GATE_THRESHOLDS
  const dayMs = DURATION_UNITS_MS.d
  const windowHasBounds = firstTs !== null && lastTs !== null
  const windowSpanMs = windowHasBounds ? Math.max(0, lastTs - firstTs) : 0
  const windowWithinTarget = windowHasBounds ? windowSpanMs <= T.windowDays * dayMs : false
  const windowInfo = {
    targetDays: T.windowDays,
    firstTs,
    lastTs,
    spanDays: windowHasBounds ? Math.round((windowSpanMs / dayMs) * 100) / 100 : 0,
    withinTarget: windowWithinTarget,
    exceedsTargetWindow: windowHasBounds ? !windowWithinTarget : false,
  }

  const validSessions = sessions.size
  let longSessions = 0
  for (const sid of sessions) {
    if (compactionSessions.has(sid) || (sessionModelChars.get(sid) ?? 0) >= T.longSessionMinModelChars) {
      longSessions++
    }
  }
  const meetsMinSessions = validSessions >= T.minValidSessions
  const meetsMinLongSessions = meetsMinSessions && longSessions >= T.minLongSessions
  const sampleInfo = {
    validSessions,
    longSessions,
    meetsMinSessions,
    meetsMinLongSessions,
    windowWithinTarget: windowInfo.withinTarget,
  }

  const o1ReadSharePct = pct(readModelChars, totalToolModelChars)
  const o1UnrangedReadCount = readTotal - readHasRange
  const o1UnrangedReadPct = pct(o1UnrangedReadCount, readTotal)
  const o1SampleSufficient = meetsMinSessions && readTotal >= T.minToolCalls
  const o1MetricsMet = o1ReadSharePct >= T.o1ReadSharePct && o1UnrangedReadPct >= T.o1UnrangedReadPct

  const o2BashBucket = toolIoBuckets.bash
  const o2GrepBucket = toolIoBuckets.grep
  const o2WebFetchBucket = toolIoBuckets.web_fetch
  const o2Total = o2BashBucket.total + o2GrepBucket.total + o2WebFetchBucket.total
  const o2Mid = o2BashBucket['16kTo45k'] + o2GrepBucket['16kTo45k'] + o2WebFetchBucket['16kTo45k']
  const o2MidBucketSharePct = pct(o2Mid, o2Total)
  const o2SampleSufficient = meetsMinSessions && o2Total >= T.minToolCalls
  const o2MetricsMet = o2MidBucketSharePct >= T.o2MidBucketSharePct

  const o3SampleSufficient = meetsMinLongSessions
  const o3MetricsMet = compactionSessions.size > 0

  const explorationCalls = readTotal + grepTotal + (toolStats.get('glob')?.count ?? 0)
  const o4SampleSufficient = meetsMinSessions && explorationCalls >= T.minToolCalls

  const phase5aGate = {
    window: windowInfo,
    sample: sampleInfo,
    candidates: {
      o1EasydevOutline: {
        id: 'O1',
        sampleSufficient: o1SampleSufficient,
        sampleCount: readTotal,
        minSample: T.minToolCalls,
        metrics: {
          readSharePct: o1ReadSharePct,
          unrangedReadCount: o1UnrangedReadCount,
          unrangedReadPct: o1UnrangedReadPct,
        },
        thresholds: {
          minValidSessions: T.minValidSessions,
          minToolCalls: T.minToolCalls,
          readSharePct: T.o1ReadSharePct,
          unrangedReadPct: T.o1UnrangedReadPct,
        },
        metricsMet: o1MetricsMet,
        verdict: !sampleInfo.windowWithinTarget || !o1SampleSufficient
          ? 'defer_insufficient_sample'
          : (o1MetricsMet ? 'pass' : 'fail'),
        fallbackAction: '暂缓，优化分段读引导',
      },
      o2SpillPolicy: {
        id: 'O2',
        sampleSufficient: o2SampleSufficient,
        sampleCount: o2Total,
        minSample: T.minToolCalls,
        metrics: {
          totalCalls: o2Total,
          midBucketCount: o2Mid,
          midBucketSharePct: o2MidBucketSharePct,
          byTool: {
            bash: pct(o2BashBucket['16kTo45k'], o2BashBucket.total),
            grep: pct(o2GrepBucket['16kTo45k'], o2GrepBucket.total),
            web_fetch: pct(o2WebFetchBucket['16kTo45k'], o2WebFetchBucket.total),
          },
        },
        thresholds: {
          minValidSessions: T.minValidSessions,
          minToolCalls: T.minToolCalls,
          midBucketSharePct: T.o2MidBucketSharePct,
          requiresPresetIsolationCheck: true,
        },
        metricsMet: o2MetricsMet,
        verdict: !sampleInfo.windowWithinTarget || !o2SampleSufficient
          ? 'defer_insufficient_sample'
          : (o2MetricsMet ? 'needs_manual_check' : 'fail'),
        fallbackAction: '不可隔离或未达标即放弃，沿用默认 12500',
      },
      o3CompactionSnapshot: {
        id: 'O3',
        sampleSufficient: o3SampleSufficient,
        sampleCount: longSessions,
        minSample: T.minLongSessions,
        metrics: {
          longSessions,
          sessionsWithCompaction: compactionSessions.size,
          compactionSessionRatePct: pct(compactionSessions.size, longSessions),
          totalCompactionStarts: compactionByEvent.get('start') ?? 0,
          loopCompactionSessionCount: loopCompactionSessions.length,
        },
        thresholds: {
          minValidSessions: T.minValidSessions,
          minLongSessions: T.minLongSessions,
          requiresManualForgottenCheck: true,
        },
        metricsMet: o3MetricsMet,
        verdict: !sampleInfo.windowWithinTarget || !o3SampleSufficient
          ? 'defer_insufficient_sample'
          : (o3MetricsMet ? 'needs_manual_check' : 'fail'),
        fallbackAction: '跳过不做，维持纯遥测',
      },
      o4ColdStartBatchSearch: {
        id: 'O4',
        sampleSufficient: o4SampleSufficient,
        sampleCount: explorationCalls,
        minSample: T.minToolCalls,
        metrics: {
          explorationCalls,
          waitCycles: waitTotal,
          missedParallelCycles,
          missedParallelRatePct: pct(missedParallelCycles, waitTotal),
          missedParallelReadyTotal,
        },
        thresholds: {
          minValidSessions: T.minValidSessions,
          minToolCalls: T.minToolCalls,
          requiresManualSampling: true,
        },
        metricsMet: null,
        verdict: !sampleInfo.windowWithinTarget || !o4SampleSufficient
          ? 'defer_insufficient_sample'
          : 'needs_manual_check',
        fallbackAction: '保持暂缓/放弃（严禁借道给 scout/design 扩 git/shell 权限）',
      },
    },
  }

  return {
    overview: {
      totalEvents: events.length,
      sessionCount: sessions.size,
      firstTs,
      lastTs,
      byKind: Object.fromEntries(mapToSortedEntries(byKind)),
    },
    approvalHealth: {
      dispatchRejectedTotal: byKind.get('dispatch_rejected') ?? 0,
      missingStageWithSpecRef,
      specNotApproved,
      byCode: Object.fromEntries(mapToSortedEntries(rejectedByCode)),
      byReasonClass: Object.fromEntries(mapToSortedEntries(rejectedByReason)),
      specApprovalOutcome: Object.fromEntries(mapToSortedEntries(specApprovalOutcome)),
    },
    settlements: {
      total: byKind.get('settlement') ?? 0,
      byRoleRunner: settlements,
      designOutputOutcome: Object.fromEntries(mapToSortedEntries(designOutputOutcome)),
      reviewQuality: {
        withVerdictTotal: reviewWithVerdictTotal,
        rejectedCount: reviewRejectedCount,
        rejectionRatePct: pct(reviewRejectedCount, reviewWithVerdictTotal),
        nullVerdictCount: reviewNullVerdictCount,
        byVerdict: Object.fromEntries(mapToSortedEntries(reviewVerdicts)),
      },
    },
    toolIo: {
      totalEvents: byKind.get('tool_io') ?? 0,
      totalModelChars: totalToolModelChars,
      perSessionP50ModelChars: percentile(sessionTotals, 50),
      perSessionP90ModelChars: percentile(sessionTotals, 90),
      topTools: toolsRanked,
      bash: {
        totalModelChars: bashTotalModelChars,
        largeOutputTotal: bashLargeOutputTotal,
        byClass: bashClasses,
        topLargeSummaries: mapToSortedEntries(largeBashSummaries).slice(0, top).map(([summary, count]) => ({ summary, count })),
      },
      grep: {
        total: grepTotal,
        truncated: grepTruncated,
        truncatedRatePct: pct(grepTruncated, grepTotal),
        shareOfAllToolsPct: pct(grepModelChars, totalToolModelChars),
      },
      read: {
        total: readTotal,
        hasRange: readHasRange,
        hasRangeRatePct: pct(readHasRange, readTotal),
        repeatChecked: readRepeatChecked,
        repeatHits: readRepeatHits,
        repeatRatePct: pct(readRepeatHits, readRepeatChecked),
        shareOfAllToolsPct: pct(readModelChars, totalToolModelChars),
      },
      buckets: Object.fromEntries(
        TOOL_IO_BUCKET_TOOLS.map(tool => {
          const b = toolIoBuckets[tool]
          return [tool, { ...b, midBucketSharePct: pct(b['16kTo45k'], b.total) }]
        }),
      ),
    },
    orchestration: {
      waitCycle: {
        total: waitTotal,
        timedOut: waitTimedOut,
        timeoutRatePct: pct(waitTimedOut, waitTotal),
        p50WaitedMs: percentile(waitedMsList, 50),
        p90WaitedMs: percentile(waitedMsList, 90),
        byMode: [...waitByMode.values()].sort((a, b) => b.count - a.count),
        missedParallelCycles,
        missedParallelRatePct: pct(missedParallelCycles, waitTotal),
        missedParallelReadyTotal,
      },
      todoGate: {
        total: todoGateTotal,
        injected: todoGateInjected,
        byReason: Object.fromEntries(mapToSortedEntries(todoGateReasons)),
      },
      guard: {
        byAction: Object.fromEntries(mapToSortedEntries(guardByAction)),
        topRules: mapToSortedEntries(guardByRule).slice(0, top).map(([ruleId, count]) => ({ ruleId, count })),
      },
      routing: {
        total: routingTotal,
        errors: routingError,
        failovers: routingFailovers,
      },
    },
    compaction: {
      totalEvents: byKind.get('compaction') ?? 0,
      sessionsWithCompaction: compactionSessions.size,
      byEvent: Object.fromEntries(mapToSortedEntries(compactionByEvent)),
      totalShadowedCount,
      totalShadowedTokens,
      errors: Object.fromEntries(mapToSortedEntries(compactionErrors)),
      loopCompactionSessions,
    },
    gateSignals: {
      easydevSearch: {
        grepSharePct: pct(grepModelChars, totalToolModelChars),
        grepTruncatedRatePct: pct(grepTruncated, grepTotal),
        readRepeatRatePct: pct(readRepeatHits, readRepeatChecked),
      },
      testFolding: {
        bashTestSharePct: pct(bashTestModelChars, totalToolModelChars),
        bashTestShareOfBashPct: pct(bashTestModelChars, bashTotalModelChars),
      },
      losslessClean: {
        bashLargeOutputTotal,
      },
      docSlimming: {
        docReadSharePct: pct(docReadModelChars, totalToolModelChars),
        readSharePct: pct(readModelChars, totalToolModelChars),
      },
    },
    phase5aGate,
  }
}

function fmtIso(ts) {
  return Number.isFinite(ts) ? new Date(ts).toISOString() : '-'
}

function fmtNum(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : '-'
}

function fmtMs(ms) {
  if (!Number.isFinite(ms)) return '-'
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}

function fmtKv(obj) {
  const entries = Object.entries(obj)
  return entries.length === 0 ? '(none)' : entries.map(([k, v]) => `${k}=${v}`).join(', ')
}

export function formatAuditReport(summary, { files = [], parseErrors = 0 } = {}) {
  const lines = []
  const ov = summary.overview
  lines.push('=== EasyDev Audit Telemetry Report ===')
  lines.push(`Files: ${files.length > 0 ? files.join(', ') : '(in-memory)'}`)
  lines.push(`Events: ${fmtNum(ov.totalEvents)} (parseErrors=${parseErrors}) | Sessions: ${fmtNum(ov.sessionCount)}`)
  lines.push(`Window: ${fmtIso(ov.firstTs)} .. ${fmtIso(ov.lastTs)}`)
  lines.push(`By kind: ${fmtKv(ov.byKind)}`)

  lines.push('')
  lines.push('--- 1. Approval Health (P0-1 / G4) ---')
  const ah = summary.approvalHealth
  lines.push(`dispatch_rejected=${ah.dispatchRejectedTotal} | SPEC_NOT_APPROVED=${ah.specNotApproved} | missing_stage_with_spec_ref=${ah.missingStageWithSpecRef}`)
  lines.push(`By code: ${fmtKv(ah.byCode)}`)
  lines.push(`specApprovalOutcome: ${fmtKv(ah.specApprovalOutcome)}`)

  lines.push('')
  lines.push('--- 2. Design Handoff & Review Quality (P0-2 / §4) ---')
  const st = summary.settlements
  lines.push(`designOutputOutcome: ${fmtKv(st.designOutputOutcome)}`)
  const rq = st.reviewQuality
  lines.push(`Reviews with verdict: ${rq.withVerdictTotal} (rejected=${rq.rejectedCount}, rate=${rq.rejectionRatePct}%) | null verdict (excluded)=${rq.nullVerdictCount}`)
  if (Object.keys(rq.byVerdict).length > 0) lines.push(`Verdicts: ${fmtKv(rq.byVerdict)}`)
  for (const row of st.byRoleRunner) {
    lines.push(`  - ${row.role} [${row.runner}]: n=${row.count}, p50=${fmtMs(row.p50DurationMs)}, p90=${fmtMs(row.p90DurationMs)}, avgOut=${fmtNum(row.avgOutputChars)} chars`)
  }

  lines.push('')
  lines.push('--- 3. Tool I/O Efficiency (Phase 1 / Phase 3 Gate) ---')
  const io = summary.toolIo
  lines.push(`tool_io=${fmtNum(io.totalEvents)} | total modelChars=${fmtNum(io.totalModelChars)} | per-session P50=${fmtNum(io.perSessionP50ModelChars)}, P90=${fmtNum(io.perSessionP90ModelChars)}`)
  for (const t of io.topTools) {
    lines.push(`  - ${t.tool}: n=${t.count}, chars=${fmtNum(t.totalModelChars)} (${t.sharePct}%), p50=${fmtNum(t.p50ModelChars)}, p90=${fmtNum(t.p90ModelChars)}, large=${t.largeOutput}, err=${t.errors}`)
  }
  if (io.bash.byClass.length > 0) {
    lines.push(`Bash by class (total=${fmtNum(io.bash.totalModelChars)} chars, largeOutput=${io.bash.largeOutputTotal}):`)
    for (const b of io.bash.byClass) {
      lines.push(`  - ${b.commandClass}: n=${b.count}, chars=${fmtNum(b.totalModelChars)} (${b.shareOfBashPct}% of bash / ${b.shareOfAllToolsPct}% of all), simple=${b.simpleCount}, large=${b.largeOutput}`)
    }
  }
  lines.push(`grep: n=${io.grep.total}, truncated=${io.grep.truncated} (${io.grep.truncatedRatePct}%), share=${io.grep.shareOfAllToolsPct}%`)
  lines.push(`read: n=${io.read.total}, hasRange=${io.read.hasRange} (${io.read.hasRangeRatePct}%), repeat=${io.read.repeatHits}/${io.read.repeatChecked} (${io.read.repeatRatePct}%), share=${io.read.shareOfAllToolsPct}%`)
  const nonEmptyBuckets = TOOL_IO_BUCKET_TOOLS
    .map(tool => [tool, io.buckets?.[tool]])
    .filter(([, b]) => b && b.total > 0)
  if (nonEmptyBuckets.length > 0) {
    lines.push('modelChars buckets (<8KB / 8-16KB / 16-45KB / >45KB):')
    for (const [tool, b] of nonEmptyBuckets) {
      lines.push(`  - ${tool}: n=${b.total}, lt8k=${b.lt8k}, 8kTo16k=${b['8kTo16k']}, 16kTo45k=${b['16kTo45k']} (${b.midBucketSharePct}%), gt45k=${b.gt45k}`)
    }
  }
  if (io.bash.topLargeSummaries.length > 0) {
    lines.push('Top largeOutput bash summaries (redacted):')
    for (const item of io.bash.topLargeSummaries) {
      lines.push(`  - [${item.count}x] ${item.summary}`)
    }
  }

  lines.push('')
  lines.push('--- 4. Orchestration & Context Health ---')
  const wc = summary.orchestration.waitCycle
  lines.push(`wait_cycle: n=${wc.total}, timedOut=${wc.timedOut} (${wc.timeoutRatePct}%), p50=${fmtMs(wc.p50WaitedMs)}, p90=${fmtMs(wc.p90WaitedMs)}, missedParallel=${wc.missedParallelCycles} (${wc.missedParallelRatePct}%, totalReady=${wc.missedParallelReadyTotal})`)
  if (wc.byMode.length > 0) {
    lines.push(`  by mode: ${wc.byMode.map(m => `${m.mode}=${m.count}(to:${m.timedOut})`).join(', ')}`)
  }
  const tg = summary.orchestration.todoGate
  lines.push(`todo_gate: n=${tg.total}, injected=${tg.injected} | reasons: ${fmtKv(tg.byReason)}`)
  lines.push(`guard: ${fmtKv(summary.orchestration.guard.byAction)} | routing: n=${summary.orchestration.routing.total}, err=${summary.orchestration.routing.errors}, failovers=${summary.orchestration.routing.failovers}`)
  const cp = summary.compaction
  lines.push(`compaction: events=${cp.totalEvents}, sessions=${cp.sessionsWithCompaction}, shadowed=${fmtNum(cp.totalShadowedCount)} msgs / ${fmtNum(cp.totalShadowedTokens)} tokens | byEvent: ${fmtKv(cp.byEvent)}`)
  if (Object.keys(cp.errors).length > 0) lines.push(`  compaction errors: ${fmtKv(cp.errors)}`)
  if (cp.loopCompactionSessions.length > 0) {
    lines.push(`  loop-compaction (>=3 starts): ${cp.loopCompactionSessions.map(s => `${s.sessionId}(${s.starts})`).join(', ')}`)
  }

  lines.push('')
  lines.push('--- 5. Phase 3 / P2-5 Gate Snapshot ---')
  const gs = summary.gateSignals
  lines.push(`easydev_search signal: grep share=${gs.easydevSearch.grepSharePct}%, truncated=${gs.easydevSearch.grepTruncatedRatePct}%, read repeat=${gs.easydevSearch.readRepeatRatePct}%`)
  lines.push(`test-folding signal: bash/test share=${gs.testFolding.bashTestSharePct}% of all (${gs.testFolding.bashTestShareOfBashPct}% of bash)`)
  lines.push(`lossless-clean signal: bash largeOutput=${gs.losslessClean.bashLargeOutputTotal}`)
  lines.push(`P2-5 doc-read signal: bash/doc_read=${gs.docSlimming.docReadSharePct}%, read=${gs.docSlimming.readSharePct}%`)

  lines.push('')
  const T = PHASE5A_GATE_THRESHOLDS
  const gate = summary.phase5aGate
  lines.push(`--- 6. Phase 5A Decision Gate (${gate.window.targetDays}d Window) ---`)
  const windowHint = gate.window.exceedsTargetWindow
    ? ` | window exceeds ${gate.window.targetDays}d: pass --since ${gate.window.targetDays}d`
    : ''
  lines.push(
    `spanDays=${gate.window.spanDays} | sessions=${gate.sample.validSessions}/${T.minValidSessions} | longSessions=${gate.sample.longSessions}/${T.minLongSessions}${windowHint}`,
  )
  const formatGateLine = (candidate, detail) => {
    const action = candidate.verdict !== 'pass' ? ` | action: ${candidate.fallbackAction}` : ''
    return `  - ${candidate.id} [${candidate.verdict}] ${candidate.sampleCount}/${candidate.minSample} | ${detail}${action}`
  }
  const { o1EasydevOutline: o1, o2SpillPolicy: o2, o3CompactionSnapshot: o3, o4ColdStartBatchSearch: o4 } = gate.candidates
  lines.push(formatGateLine(
    o1,
    `readShare=${o1.metrics.readSharePct}% (min ${o1.thresholds.readSharePct}%), unrangedRead=${o1.metrics.unrangedReadPct}% (min ${o1.thresholds.unrangedReadPct}%)`,
  ))
  lines.push(formatGateLine(
    o2,
    `midBucket16kTo45k=${o2.metrics.midBucketSharePct}% (min ${o2.thresholds.midBucketSharePct}%), mid=${o2.metrics.midBucketCount}/${o2.metrics.totalCalls}, manual preset isolation check`,
  ))
  lines.push(formatGateLine(
    o3,
    `compactionSessions=${o3.metrics.sessionsWithCompaction}/${o3.metrics.longSessions} (${o3.metrics.compactionSessionRatePct}%), starts=${o3.metrics.totalCompactionStarts}, loops=${o3.metrics.loopCompactionSessionCount}`,
  ))
  lines.push(formatGateLine(
    o4,
    `exploration=${o4.metrics.explorationCalls}, waitCycles=${o4.metrics.waitCycles}, missedParallel=${o4.metrics.missedParallelCycles} (${o4.metrics.missedParallelRatePct}%)`,
  ))
  return `${lines.join('\n')}\n`
}

function printHelp() {
  console.log(`Usage: node scripts/audit-report.mjs [options] [path]

Options:
  -f, --file <path>   Path to audit-events.jsonl (default: ${defaultAuditLogPath()})
  --all-rotations     Also include rotated backups (.1 .. .${DEFAULT_AUDIT_MAX_BACKUPS})
  --since <window>    Filter events since duration (7d, 24h), ISO date, or epoch ms
  --session <id>      Filter events for a single sessionId
  --top <N>           Max rows for top tools / summaries (default: 10)
  --json              Emit machine-readable JSON instead of text report
  -h, --help          Show this help`)
}

if (isMainModule(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    if (opts.help) {
      printHelp()
      process.exit(0)
    }
    const basePath = opts.file ?? defaultAuditLogPath()
    const files = resolveAuditFiles(basePath, { allRotations: opts.allRotations })
    if (files.length === 0) {
      console.error(`Audit log not found: ${basePath}`)
      console.error('Pass --file <path> or set EASYDEV_AUDIT_LOG_PATH to inspect a specific audit-events.jsonl.')
      process.exitCode = 1
    } else {
      const allEvents = []
      let parseErrors = 0
      for (const file of files) {
        const parsed = parseAuditJsonl(readFileSync(file, 'utf8'))
        allEvents.push(...parsed.events)
        parseErrors += parsed.parseErrors
      }
      const summary = summarizeAuditEvents(allEvents, {
        sinceMs: opts.sinceMs,
        sessionId: opts.sessionId,
        top: opts.top,
      })
      if (opts.json) {
        console.log(JSON.stringify({ files, parseErrors, ...summary }, null, 2))
      } else {
        process.stdout.write(formatAuditReport(summary, { files, parseErrors }))
      }
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
