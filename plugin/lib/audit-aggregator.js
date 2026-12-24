/**
 * Session audit aggregation (`pure-audit` / ContextAuditPanel data source).
 *
 * Depends only on the preset-isolated `pureStateStore` plus read-only session
 * services; never returns prompts, model output or tool output.
 */
import { getService } from '../ctx-service.js'
import { MAX_PAYLOAD_BYTES, isPlainObject, readSessionEvents } from './shared.js'

export const AUDIT_TARGET_BYTES = 4096

// shortcut: 12 delegation rows, raise only after the client panel asks for a
// full list and the audit payload budget can absorb it.
const AUDIT_DELEGATION_LIMIT = 12
// Roles that must be paired with an independent review before delivery.
const AUDIT_DEV_ROLES = Object.freeze(new Set(['dev', 'design']))
const AUDIT_REVIEW_ROLES = Object.freeze(new Set(['review', 'designReview', 'standaloneReview']))

/**
 * Compute tool call counts and latency totals from session events.
 * Supports DSH rc.5 `SessionEvent` (`{type, data, time}`, tool/result carries
 * `data.message.toolCallId/isError`) as well as legacy flat test/event shapes.
 * Never extracts tool arguments or tool outputs.
 */
function aggregateToolEvents(events) {
  const startTimes = new Map()
  const byTool = new Map()
  let totalCalls = 0
  let totalErrors = 0
  let totalDurationMs = 0

  for (const ev of events ?? []) {
    if (!ev || typeof ev !== 'object') continue
    const data = isPlainObject(ev.data) ? ev.data : ev
    const type = ev.type
    const timestamp = typeof ev.time === 'number'
      ? ev.time
      : (typeof data.timestamp === 'number' ? data.timestamp : null)
    if (type === 'tool/call') {
      const id = data.callId ?? data.id ?? ev.callId ?? ev.id
      const toolName = typeof data.name === 'string' ? data.name : 'unknown'
      totalCalls++
      const bucket = byTool.get(toolName) ?? { calls: 0, errors: 0, totalMs: 0 }
      bucket.calls++
      byTool.set(toolName, bucket)
      if (id !== undefined && timestamp !== null) startTimes.set(id, { toolName, ts: timestamp })
    } else if (type === 'tool/result') {
      const message = data.message && typeof data.message === 'object' ? data.message : null
      const id = data.callId ?? data.id ?? ev.callId ?? ev.id ?? message?.toolCallId
      const started = id !== undefined ? startTimes.get(id) : undefined
      const toolName = typeof data.name === 'string' ? data.name : (started?.toolName ?? 'unknown')
      const bucket = byTool.get(toolName) ?? { calls: 0, errors: 0, totalMs: 0 }
      const isError = data.isError === true || ev.isError === true || message?.isError === true
      if (isError) {
        totalErrors++
        bucket.errors++
      }
      let durationMs = typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)
        ? data.durationMs
        : (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? ev.durationMs : null)
      if (durationMs === null && started && timestamp !== null) {
        durationMs = Math.max(0, timestamp - started.ts)
      }
      if (durationMs !== null) {
        totalDurationMs += durationMs
        bucket.totalMs += durationMs
      }
      byTool.set(toolName, bucket)
    }
  }

  return {
    totalCalls,
    totalErrors,
    totalDurationMs: Math.round(totalDurationMs),
    byTool: Object.fromEntries(
      [...byTool.entries()]
        .sort((a, b) => b[1].calls - a[1].calls)
        .slice(0, 20)
        .map(([k, v]) => [k, { calls: v.calls, errors: v.errors, totalMs: Math.round(v.totalMs) }]),
    ),
  }
}

// shortcut: 4 concurrent cold child-session reads, raise only after a measured
// large-fanout refresh shows this is the bottleneck.
const CHILD_AUDIT_CONCURRENCY = 4

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const run = async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  }
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, () => run()),
  )
  const failed = settled.find(entry => entry.status === 'rejected')
  if (failed) throw failed.reason
  return results
}

/**
 * DSH rc.5 `sessionQuery.observeSession()` returns a disposable
 * `SessionObservation` lease. Release it after the audit has copied the data
 * it needs; tolerate both Symbol.dispose (the real contract) and legacy
 * dispose()/close() shims.
 */
function releaseAuditObservation(observation) {
  try {
    if (typeof observation?.[Symbol.dispose] === 'function') observation[Symbol.dispose]()
    else if (typeof observation?.dispose === 'function') observation.dispose()
    else if (typeof observation?.close === 'function') observation.close()
  } catch { /* releasing a read lease is best-effort */ }
}

function safeNumber(value) {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** Extract token usage/context breakdown from DSH projections or legacy tokenMeter shims. */
function extractTokenUsage(tokenMeter, session, events, ctx = null) {
  if (!session) {
    return {
      source: 'unavailable',
      tokenUsage: null,
      contextBreakdown: null,
      turnsCount: 0,
      turnTotals: null,
    }
  }

  let tokenUsageRaw = null
  let breakdownRaw = null
  let source = 'unavailable'

  // DSH 0.3.0-rc.5: token usage and context breakdown are registered session
  // projections; `ctx.tokenMeter` exposes measurement methods, not these two
  // wire values, so read the projection snapshot when available.
  const projections = ctx ? getService(ctx, 'sessionProjections') : undefined
  if (projections && typeof projections.getProjections === 'function') {
    try {
      // `getProjections` accepts a Session or ReadonlySessionData. A
      // sessionQuery observation carries its own immutable projection snapshot
      // (and `data` as the ReadonlySessionData fallback).
      let snapshot = null
      if (session.projections && typeof session.projections === 'object'
        && session.projections.values && typeof session.projections.values === 'object') {
        snapshot = session.projections
      } else {
        const subject = typeof session.readonlyView === 'function'
          ? session
          : (session.data && typeof session.data === 'object' ? session.data : null)
        if (subject) snapshot = projections.getProjections(subject, ['tokenUsage', 'contextBreakdown'])
      }
      if (snapshot?.values?.tokenUsage && typeof snapshot.values.tokenUsage === 'object') {
        tokenUsageRaw = snapshot.values.tokenUsage
        source = 'ctx.sessionProjections'
      }
      if (snapshot?.values?.contextBreakdown && typeof snapshot.values.contextBreakdown === 'object') {
        breakdownRaw = snapshot.values.contextBreakdown
      }
    } catch { /* fall through to legacy shims */ }
  }

  // Legacy/embedded tokenMeter contract used by earlier specs and unit tests.
  if (!tokenUsageRaw && tokenMeter) {
    if (typeof tokenMeter.tokenUsage === 'function') {
      try { tokenUsageRaw = tokenMeter.tokenUsage(session) } catch { tokenUsageRaw = null }
    } else if (tokenMeter.tokenUsage && typeof tokenMeter.tokenUsage === 'object') {
      tokenUsageRaw = tokenMeter.tokenUsage
    }
    if (tokenUsageRaw) source = 'ctx.tokenMeter'
  }
  if (!breakdownRaw && tokenMeter) {
    if (typeof tokenMeter.contextBreakdown === 'function') {
      try { breakdownRaw = tokenMeter.contextBreakdown(session) } catch { breakdownRaw = null }
    } else if (tokenMeter.contextBreakdown && typeof tokenMeter.contextBreakdown === 'object') {
      breakdownRaw = tokenMeter.contextBreakdown
    }
  }

  let derivedTurns = []
  if (tokenMeter && typeof tokenMeter.deriveTurnTokenUsage === 'function') {
    try { derivedTurns = tokenMeter.deriveTurnTokenUsage(events) ?? [] } catch { derivedTurns = [] }
  }

  const safeUsage = tokenUsageRaw && typeof tokenUsageRaw === 'object'
    ? {
        inputTokens: safeNumber(tokenUsageRaw.inputTokens ?? tokenUsageRaw.uncachedInputTokens),
        cachedInputTokens: safeNumber(tokenUsageRaw.cachedInputTokens ?? tokenUsageRaw.cacheReadTokens),
        cacheWriteTokens: safeNumber(tokenUsageRaw.cacheWriteTokens),
        outputTokens: safeNumber(tokenUsageRaw.outputTokens),
      }
    : null

  const safeBreakdown = breakdownRaw && typeof breakdownRaw === 'object'
    ? {
        systemTokens: safeNumber(breakdownRaw.system ?? breakdownRaw.systemTokens),
        toolsTokens: safeNumber(breakdownRaw.tools ?? breakdownRaw.toolsTokens),
        messagesTokens: safeNumber(breakdownRaw.messages ?? breakdownRaw.messageTokens),
        isHeuristicEstimate: true,
        estimationNote: 'Heuristic estimate from DSH contextBreakdown projection/tokenMeter; not billing or exact attribution.',
      }
    : null

  let turnInput = 0
  let turnOutput = 0
  for (const t of Array.isArray(derivedTurns) ? derivedTurns : []) {
    turnInput += safeNumber(t?.inputTokens)
    turnOutput += safeNumber(t?.outputTokens)
  }

  let turnsCount = Array.isArray(derivedTurns) ? derivedTurns.length : 0
  let turnTotals = turnsCount > 0 ? { inputTokens: turnInput, outputTokens: turnOutput } : null

  // Actual DSH projection path: derive per-turn totals conservatively from
  // assistant/message usage (never from turn/end, which has no usage field).
  if (!turnTotals && source === 'ctx.sessionProjections' && Array.isArray(events)) {
    let input = 0
    let output = 0
    const turns = new Set()
    for (const ev of events) {
      if (!ev || ev.type !== 'assistant/message') continue
      const data = ev.data && typeof ev.data === 'object' ? ev.data : ev
      const usage = data.usage
      if (!usage || typeof usage !== 'object') continue
      turns.add(data.turn ?? ev.seq ?? turns.size)
      input += safeNumber(usage.inputTokens ?? usage.uncachedInputTokens)
      output += safeNumber(usage.outputTokens)
    }
    if (turns.size > 0) {
      turnsCount = turns.size
      turnTotals = { inputTokens: input, outputTokens: output }
    }
  }

  return {
    source,
    tokenUsage: safeUsage,
    contextBreakdown: safeBreakdown,
    turnsCount,
    turnTotals,
  }
}

export function createAuditAggregator(ctx, internals = {}) {
  const now = internals.now ?? (() => Date.now())

  return {
    async getAudit(agentOrSession) {
      const tokenMeter = getService(ctx, 'tokenMeter')
      const store = getService(ctx, 'pureStateStore')
      const sessions = getService(ctx, 'sessions')
      const sessionQuery = getService(ctx, 'sessionQuery')

      const loadAuditSession = async id => {
        if (!id) return { session: null, release: null }
        if (sessions && typeof sessions.get === 'function') {
          try {
            const live = await sessions.get(id)
            if (live) return { session: live, release: null }
          } catch { /* fall through to cold query */ }
        }
        // DSH rc.5 cold sessions are not in ctx.sessions; sessionQuery exposes
        // a live-preferred SessionObservation lease with the full event log.
        if (sessionQuery && typeof sessionQuery.observeSession === 'function') {
          try {
            const observation = await sessionQuery.observeSession(id)
            if (observation) {
              return { session: observation, release: () => releaseAuditObservation(observation) }
            }
          } catch { /* missing/unreadable session */ }
        }
        return { session: null, release: null }
      }

      let session = null
      let sessionId = null
      let mainRelease = null
      if (typeof agentOrSession === 'string') {
        sessionId = agentOrSession
        const loaded = await loadAuditSession(sessionId)
        session = loaded.session
        mainRelease = loaded.release
      } else if (agentOrSession && typeof agentOrSession === 'object') {
        session = agentOrSession.session ?? null
        sessionId = session?.id ?? agentOrSession.sessionId ?? agentOrSession.id ?? null
        if (!session && sessionId) {
          const loaded = await loadAuditSession(sessionId)
          session = loaded.session
          mainRelease = loaded.release
        }
      }

      try {
        const mainEvents = await readSessionEvents(session)
        const mainTokens = extractTokenUsage(tokenMeter, session, mainEvents, ctx)
        const mainTools = aggregateToolEvents(mainEvents)
        const nowMs = now()

        // Cross-subagent aggregation: read child sessions mapped in state-store
        const roleStats = {}
        const childRecords = store && sessionId ? await store.listSubagentsByParent(sessionId) : []
        // Cold child reads are independent; use bounded concurrency instead of
        // adding one session-query round-trip per child serially. Each child's
        // observation lease is released as soon as its stats are copied.
        const childReads = await mapWithConcurrency(childRecords, CHILD_AUDIT_CONCURRENCY, async rec => {
          const loaded = await loadAuditSession(rec.childId)
          try {
            if (!loaded.session) return { rec, missing: true }
            const childEvents = await readSessionEvents(loaded.session)
            return {
              rec,
              missing: false,
              tools: aggregateToolEvents(childEvents),
              tokens: extractTokenUsage(tokenMeter, loaded.session, childEvents, ctx),
            }
          } finally {
            loaded.release?.()
          }
        })
        for (const read of childReads) {
          const rec = read.rec
          const role = rec.role ?? 'unknown'
          const bucket = roleStats[role] ?? {
            runs: 0,
            active: 0,
            completed: 0,
            failed: 0,
            aborted: 0,
            missingSessions: 0,
            toolCalls: 0,
            toolErrors: 0,
            toolDurationMs: 0,
            wallDurationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
          }
          bucket.runs++
          if (rec.status === 'active') bucket.active++
          else if (rec.status === 'completed') bucket.completed++
          else if (rec.status === 'failed') bucket.failed++
          else if (rec.status === 'aborted') bucket.aborted++
          if (typeof rec.createdAt === 'number') {
            const endMs = rec.status === 'active'
              ? nowMs
              : (typeof rec.updatedAt === 'number' ? rec.updatedAt : nowMs)
            bucket.wallDurationMs += Math.max(0, Math.round(endMs - rec.createdAt))
          }

          if (read.missing) {
            bucket.missingSessions++
          } else {
            bucket.toolCalls += read.tools.totalCalls
            bucket.toolErrors += read.tools.totalErrors
            bucket.toolDurationMs += read.tools.totalDurationMs
            bucket.inputTokens += Number(read.tokens.tokenUsage?.inputTokens ?? read.tokens.turnTotals?.inputTokens ?? 0)
            bucket.outputTokens += Number(read.tokens.tokenUsage?.outputTokens ?? read.tokens.turnTotals?.outputTokens ?? 0)
          }
          roleStats[role] = bucket
        }

        const pureagyRuns = store && sessionId ? await store.listPureagyRunsByParent(sessionId) : []
        const pureagySummary = {
          total: pureagyRuns.length,
          starting: pureagyRuns.filter(r => r.status === 'starting').length,
          running: pureagyRuns.filter(r => r.status === 'running').length,
          completed: pureagyRuns.filter(r => r.status === 'completed').length,
          failed: pureagyRuns.filter(r => r.status === 'failed' || r.status === 'timed_out' || r.status === 'aborted').length,
          canceled: pureagyRuns.filter(r => r.status === 'canceled').length,
        }

        // Delegation rows: the authoritative "which runner/model did this session
        // delegate to" record, merged from subagent and pureagy state records.
        const delegationRecords = [
          ...childRecords.map(rec => ({
            id: rec.childId,
            role: rec.role ?? 'unknown',
            runner: rec.runner ?? 'dsh_subagent',
            model: rec.model ?? null,
            status: rec.status ?? 'unknown',
            createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : null,
          })),
          ...pureagyRuns.map(rec => ({
            id: rec.runId,
            role: rec.role ?? 'unknown',
            runner: rec.runner ?? 'pureagy',
            model: rec.model ?? null,
            status: rec.status ?? 'unknown',
            createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : null,
          })),
        ]
        // Newest first; records without createdAt sort last. `createdAt` is only
        // used for ordering and is not shipped in the audit payload.
        const delegations = [...delegationRecords]
          .sort((a, b) => {
            if (a.createdAt === null || b.createdAt === null) {
              return a.createdAt === b.createdAt ? 0 : (a.createdAt === null ? 1 : -1)
            }
            return b.createdAt - a.createdAt
          })
          .slice(0, AUDIT_DELEGATION_LIMIT)
          .map(({ id, role, runner, model, status }) => ({ id, role, runner, model, status }))

        // Pairing check — contract text for FULLSTACK_DESIGN.md:
        //  1. Ignored delegations never need a review: any `aborted` record (any
        //     role/runner) — a dispatch that failed or rolled back produced nothing —
        //     and a `pureagy` `design` run that ended `failed`/`canceled`/`timed_out`,
        //     which produced no design to review (`pureagy_wait` likewise only asks
        //     for `delegate_review(stage:"design")` once the run is `completed`).
        //     `dev` failures are NOT ignored: partial edits still need a review.
        //  2. `maxCreatedAt` is the greatest `createdAt` among the remaining
        //     dev/design records (a missing `createdAt` counts as -Infinity, so
        //     undated records only matter when nothing else is dated), and
        //     `latestDevs` is EVERY remaining dev/design record tied at that
        //     `maxCreatedAt` — a `createdAt` tie is never resolved by record order.
        //  3. A delegation counts as reviewed only when a `completed` review record
        //     exists whose `createdAt` (missing counts as 0) is >= `maxCreatedAt` AND
        //     whose stage pairs with it: `standaloneReview` covers both `dev` and
        //     `design`; `review` pairs with `dev` only; `designReview` pairs with
        //     `design` only.
        //  4. Every delegation in `latestDevs` must be covered; no dev/design record
        //     at all -> false (nothing to pair).
        // `hasDevWithoutReview` is therefore true when at least one newest dev/design
        // delegation is not covered by a completed, later, stage-matched review.
        // It is computed from the full record list before any payload trimming, so
        // dropping delegation rows below never changes the flag.
        const isIgnoredDelegation = rec => rec.status === 'aborted'
          || (rec.role === 'design' && rec.runner === 'pureagy'
            && (rec.status === 'failed' || rec.status === 'canceled' || rec.status === 'timed_out'))
        const completedReviews = delegationRecords.filter(
          rec => rec.status === 'completed' && AUDIT_REVIEW_ROLES.has(rec.role),
        )
        const pendingDevs = delegationRecords.filter(
          rec => AUDIT_DEV_ROLES.has(rec.role) && !isIgnoredDelegation(rec),
        )
        const maxCreatedAt = pendingDevs.reduce(
          (max, rec) => Math.max(max, rec.createdAt ?? -Infinity),
          -Infinity,
        )
        const latestDevs = pendingDevs.filter(rec => (rec.createdAt ?? -Infinity) === maxCreatedAt)
        const reviewCovers = (review, delegation) => {
          if ((review.createdAt ?? 0) < maxCreatedAt) return false
          if (review.role === 'review') return delegation.role === 'dev'
          if (review.role === 'designReview') return delegation.role === 'design'
          return true // standaloneReview covers both dev and design
        }
        const hasDevWithoutReview = latestDevs.length > 0
          && latestDevs.some(delegation => !completedReviews.some(review => reviewCovers(review, delegation)))

        const audit = {
          sessionId,
          mainSessionMissing: !session,
          generatedAt: new Date(nowMs).toISOString(),
          tokenSource: mainTokens.source,
          tokenUsage: mainTokens.tokenUsage,
          contextBreakdown: mainTokens.contextBreakdown,
          turnsCount: mainTokens.turnsCount,
          turnTotals: mainTokens.turnTotals,
          mainTools,
          byRole: roleStats,
          pureagy: pureagySummary,
          delegations,
          hasDevWithoutReview,
        }

        // Enforce compact payload. Detail is trimmed before aggregate stats: drop
        // the delegation rows first (flagged for the panel), then the byTool
        // breakdown, and only then fail on the hard cap.
        let bytes = Buffer.byteLength(JSON.stringify(audit), 'utf8')
        if (bytes > AUDIT_TARGET_BYTES && audit.delegations.length > 0) {
          audit.delegations = []
          audit.delegationsTruncated = true
          bytes = Buffer.byteLength(JSON.stringify(audit), 'utf8')
        }
        if (bytes > AUDIT_TARGET_BYTES && Object.keys(audit.mainTools.byTool).length > 8) {
          const entries = Object.entries(audit.mainTools.byTool).slice(0, 8)
          audit.mainTools = { ...audit.mainTools, byTool: Object.fromEntries(entries), truncated: true }
          bytes = Buffer.byteLength(JSON.stringify(audit), 'utf8')
        }
        if (bytes > MAX_PAYLOAD_BYTES) {
          throw new Error(`dsh-pure audit payload exceeded ${MAX_PAYLOAD_BYTES} bytes (${bytes})`)
        }
        return audit
      } finally {
        mainRelease?.()
      }
    },
  }
}
