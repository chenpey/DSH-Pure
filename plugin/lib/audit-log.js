/**
 * Lightweight append-only JSONL audit & routing telemetry log
 * (`plugin/lib/audit-log.js`).
 *
 * Records four event kinds without ever persisting raw prompts, file contents,
 * or secret values:
 *  - `guard`:    `{ ts, kind: 'guard', sessionId, dispatchId?, trigger?, tool, action, ruleId, summary }`
 *  - `routing`:  `{ ts, kind: 'routing', sessionId, dispatchId?, trigger?, role, logicalModel, attempts, resolved, failoverCount, totalLatencyMs, status }`
 *  - `dispatch`: `{ ts, kind: 'dispatch', sessionId, dispatchId, trigger, role, provider, model, reasoningEffortDegraded?, preDevSnapshot? }`
 *    where `reasoningEffortDegraded` is `{ requested, effective, reason, model }` (bounded lengths)
 *  - `settlement`: `{ ts, kind: 'settlement', sessionId, childId, todoId, role, runner, provider, model, requestedReasoningEffort, effectiveReasoningEffort, turnSeq, status, stopReason, failureKind, verdict, durationMs, toolCallCount }`
 *    (one DSH subagent turn: whitelisted keys only, never prompt/reply text,
 *    paths, `errorMessage` or stacks; strings truncate instead of dropping)
 *
 * Keeps an in-memory ring buffer (default 200 events) for zero-IO inspection
 * and optionally appends to a rotated JSONL file on disk (best-effort: disk
 * failures never break tool execution or routing).
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './shared.js'

export const DEFAULT_AUDIT_LOG_MAX_BYTES = 2 * 1024 * 1024
export const DEFAULT_AUDIT_RING_CAPACITY = 200
export const DEFAULT_AUDIT_MAX_BACKUPS = 3
const MAX_SUMMARY_CHARS = 160

export function defaultAuditLogPath(env = process.env) {
  const override = env?.EASYDEV_AUDIT_LOG_PATH?.trim()
  if (override) return override
  return join(resolveDshHome(undefined, { env }), 'cache', 'easydev', 'audit-events.jsonl')
}

function truncateSummary(text) {
  if (typeof text !== 'string') return ''
  const singleLine = text.replace(/[\r\n]+/gu, ' ').trim()
  return singleLine.length > MAX_SUMMARY_CHARS
    ? `${singleLine.slice(0, MAX_SUMMARY_CHARS - 1)}…`
    : singleLine
}

const VALID_TRIGGERS = new Set(['user', 'delegation', 'followup', 'recovery'])

function sanitizeAttribution(raw) {
  const out = {}
  if (typeof raw?.dispatchId === 'string' && raw.dispatchId.trim() !== '') {
    out.dispatchId = raw.dispatchId.trim().slice(0, 128)
  }
  if (typeof raw?.trigger === 'string' && VALID_TRIGGERS.has(raw.trigger)) {
    out.trigger = raw.trigger
  }
  return out
}

function sanitizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null
  const ref = typeof raw.ref === 'string' && raw.ref.trim() !== '' ? raw.ref.trim().slice(0, 64) : null
  if (!ref) return null
  return {
    kind: raw.kind === 'stash_commit' ? 'stash_commit' : 'head',
    ref,
    ...(typeof raw.head === 'string' && raw.head.trim() !== '' ? { head: raw.head.trim().slice(0, 64) } : {}),
    dirty: raw.dirty === true,
  }
}

function sanitizeGuardEvent(raw, nowMs) {
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'guard',
    sessionId: typeof raw?.sessionId === 'string' && raw.sessionId ? raw.sessionId : null,
    ...sanitizeAttribution(raw),
    tool: typeof raw?.tool === 'string' ? raw.tool : 'unknown',
    action: raw?.action === 'deny' || raw?.action === 'withhold' || raw?.action === 'redact' || raw?.action === 'waive' ? raw.action : 'deny',
    ruleId: typeof raw?.ruleId === 'string' && raw.ruleId ? raw.ruleId : 'unknown',
    summary: truncateSummary(raw?.summary ?? ''),
  }
}

function sanitizeRoutingEvent(raw, nowMs) {
  const attempts = Array.isArray(raw?.attempts)
    ? raw.attempts.slice(0, 16).map(item => ({
        provider: typeof item?.provider === 'string' ? item.provider : '',
        model: typeof item?.model === 'string' ? item.model : '',
        outcome: typeof item?.outcome === 'string' ? item.outcome : 'unknown',
        ...(typeof item?.code === 'string' && item.code ? { code: item.code } : {}),
        ...(typeof item?.latencyMs === 'number' && Number.isFinite(item.latencyMs) ? { latencyMs: Math.max(0, Math.round(item.latencyMs)) } : {}),
      }))
    : []
  const resolved = raw?.resolved && typeof raw.resolved === 'object'
    ? {
        provider: typeof raw.resolved.provider === 'string' ? raw.resolved.provider : '',
        model: typeof raw.resolved.model === 'string' ? raw.resolved.model : '',
      }
    : null
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'routing',
    sessionId: typeof raw?.sessionId === 'string' && raw.sessionId ? raw.sessionId : null,
    ...sanitizeAttribution(raw),
    role: typeof raw?.role === 'string' ? raw.role : 'unknown',
    logicalModel: typeof raw?.logicalModel === 'string' ? raw.logicalModel : '',
    attempts,
    resolved,
    failoverCount: Number.isInteger(raw?.failoverCount) && raw.failoverCount >= 0 ? raw.failoverCount : 0,
    totalLatencyMs: typeof raw?.totalLatencyMs === 'number' && Number.isFinite(raw.totalLatencyMs)
      ? Math.max(0, Math.round(raw.totalLatencyMs))
      : 0,
    status: raw?.status === 'ok' ? 'ok' : 'error',
  }
}

function sanitizeDispatchEvent(raw, nowMs) {
  const preDevSnapshot = sanitizeSnapshot(raw?.preDevSnapshot)
  const degraded = raw?.reasoningEffortDegraded && typeof raw.reasoningEffortDegraded === 'object'
    ? {
        requested: String(raw.reasoningEffortDegraded.requested).slice(0, 32),
        effective: String(raw.reasoningEffortDegraded.effective).slice(0, 32),
        reason: String(raw.reasoningEffortDegraded.reason).slice(0, 40),
        model: String(raw.reasoningEffortDegraded.model).slice(0, 200),
      }
    : null
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'dispatch',
    sessionId: typeof raw?.sessionId === 'string' && raw.sessionId ? raw.sessionId : null,
    dispatchId: typeof raw?.dispatchId === 'string' && raw.dispatchId.trim() !== '' ? raw.dispatchId.trim().slice(0, 128) : null,
    trigger: typeof raw?.trigger === 'string' && VALID_TRIGGERS.has(raw.trigger) ? raw.trigger : 'delegation',
    role: typeof raw?.role === 'string' ? raw.role : 'unknown',
    provider: typeof raw?.provider === 'string' ? raw.provider : 'unknown',
    model: typeof raw?.model === 'string' ? raw.model : '',
    ...(degraded ? { reasoningEffortDegraded: degraded } : {}),
    ...(preDevSnapshot ? { preDevSnapshot } : {}),
  }
}

function settlementString(value, maxChars) {
  return typeof value === 'string' && value !== '' ? value.slice(0, maxChars) : null
}

function settlementCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

// Single redaction boundary of a DSH turn settlement: fixed key whitelist,
// bounded strings and non-negative integers only (no implicit string->number
// coercion), unknown keys dropped.
function sanitizeSettlementEvent(raw, nowMs) {
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'settlement',
    sessionId: settlementString(raw?.sessionId, 128),
    childId: settlementString(raw?.childId, 128),
    todoId: settlementString(raw?.todoId, 200),
    role: settlementString(raw?.role, 200),
    runner: settlementString(raw?.runner, 200),
    provider: settlementString(raw?.provider, 200),
    model: settlementString(raw?.model, 200),
    requestedReasoningEffort: settlementString(raw?.requestedReasoningEffort, 200),
    effectiveReasoningEffort: settlementString(raw?.effectiveReasoningEffort, 200),
    status: settlementString(raw?.status, 32),
    stopReason: settlementString(raw?.stopReason, 32),
    failureKind: settlementString(raw?.failureKind, 32),
    verdict: settlementString(raw?.verdict, 32),
    turnSeq: settlementCount(raw?.turnSeq),
    durationMs: settlementCount(raw?.durationMs),
    toolCallCount: settlementCount(raw?.toolCallCount),
    outputChars: settlementCount(raw?.outputChars),
    specApprovalOutcome: settlementString(raw?.specApprovalOutcome, 32),
  }
}

const VALID_REVIEW_STAGES = new Set(['design', 'dev', 'standalone'])
const VALID_MODEL_CHARS_SOURCES = new Set(['content', 'estimated'])

function sanitizeDispatchRejectedEvent(raw, nowMs) {
  const rawStage = settlementString(raw?.stage, 32)
  const stage = rawStage !== null && VALID_REVIEW_STAGES.has(rawStage) ? rawStage : null
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'dispatch_rejected',
    sessionId: settlementString(raw?.sessionId, 128),
    role: settlementString(raw?.role, 64),
    ...(stage !== null ? { stage } : {}),
    reasonClass: settlementString(raw?.reasonClass, 64),
    code: settlementString(raw?.code, 64),
    runner: settlementString(raw?.runner, 32),
  }
}

function sanitizeWaitCycleEvent(raw, nowMs) {
  const activeRoles = Array.isArray(raw?.activeRoles)
    ? raw.activeRoles.map(r => settlementString(r, 32)).filter(Boolean).slice(0, 16)
    : []
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'wait_cycle',
    sessionId: settlementString(raw?.sessionId, 128),
    timeoutMs: settlementCount(raw?.timeoutMs),
    waitedMs: settlementCount(raw?.waitedMs),
    timedOut: raw?.timedOut === true,
    settledCount: settlementCount(raw?.settledCount),
    activeCount: settlementCount(raw?.activeCount),
    activeRoles,
    mode: settlementString(raw?.mode, 32),
  }
}

function sanitizeToolIoEvent(raw, nowMs) {
  const commandClass = settlementString(raw?.commandClass, 32)
  const classifierVersion = settlementString(raw?.classifierVersion, 32)
  const matchCount = settlementCount(raw?.matchCount)
  const returnedLines = settlementCount(raw?.returnedLines)
  const totalLines = settlementCount(raw?.totalLines)
  const rawSource = settlementString(raw?.modelCharsSource, 16)
  const modelCharsSource = rawSource !== null && VALID_MODEL_CHARS_SOURCES.has(rawSource) ? rawSource : null
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'tool_io',
    sessionId: settlementString(raw?.sessionId, 128),
    tool: settlementString(raw?.tool, 64) ?? 'unknown',
    rulesVersion: settlementString(raw?.rulesVersion, 32),
    durationMs: settlementCount(raw?.durationMs),
    inputChars: settlementCount(raw?.inputChars),
    outputChars: settlementCount(raw?.outputChars),
    valueChars: settlementCount(raw?.valueChars),
    modelChars: settlementCount(raw?.modelChars),
    modelCharsSource,
    compactedChars: raw?.compactedChars === null || raw?.compactedChars === undefined ? null : settlementCount(raw?.compactedChars),
    isError: raw?.isError === true,
    ...(commandClass !== null ? { commandClass } : {}),
    ...(typeof raw?.isSimpleCommand === 'boolean' ? { isSimpleCommand: raw.isSimpleCommand } : {}),
    ...(classifierVersion !== null ? { classifierVersion } : {}),
    ...(Number.isInteger(raw?.exitCode) ? { exitCode: raw.exitCode } : {}),
    ...(matchCount !== null ? { matchCount } : {}),
    ...(typeof raw?.truncated === 'boolean' ? { truncated: raw.truncated } : {}),
    ...(typeof raw?.hasRange === 'boolean' ? { hasRange: raw.hasRange } : {}),
    ...(returnedLines !== null ? { returnedLines } : {}),
    ...(totalLines !== null ? { totalLines } : {}),
    ...(typeof raw?.isRepeatRead === 'boolean' ? { isRepeatRead: raw.isRepeatRead } : {}),
  }
}

export function createAuditLog(options = {}) {
  const filePath = options.filePath ?? null
  const maxBytes = options.maxBytes ?? DEFAULT_AUDIT_LOG_MAX_BYTES
  const maxBackups = Number.isInteger(options.maxBackups) && options.maxBackups >= 1
    ? options.maxBackups
    : DEFAULT_AUDIT_MAX_BACKUPS
  const ringCapacity = options.ringCapacity ?? DEFAULT_AUDIT_RING_CAPACITY
  const toolIoRingCapacity = options.toolIoRingCapacity ?? DEFAULT_AUDIT_RING_CAPACITY
  const now = typeof options.now === 'function' ? options.now : (() => Date.now())
  const ring = []
  const toolIoRing = []
  let dirReady = false

  const rotateFile = () => {
    for (let i = maxBackups - 1; i >= 1; i--) {
      try { renameSync(`${filePath}.${i}`, `${filePath}.${i + 1}`) } catch { /* missing or concurrent */ }
    }
    try { renameSync(filePath, `${filePath}.1`) } catch { /* concurrent rotation */ }
  }

  const writeLine = line => {
    if (!filePath) return
    try {
      if (!dirReady) {
        mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
        dirReady = true
      }
      try {
        const st = statSync(filePath)
        if (st.isFile() && st.size >= maxBytes) {
          rotateFile()
        }
      } catch { /* file does not exist yet */ }
      try {
        appendFileSync(filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 })
      } catch (err) {
        if (err?.code === 'ENOENT') {
          // Directory may have been removed after initial creation; recreate and retry once.
          mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
          dirReady = true
          appendFileSync(filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 })
        } else {
          throw err
        }
      }
    } catch { /* best-effort: never disrupt tool execution or routing */ }
  }

  const record = raw => {
    const ts = now()
    let event
    switch (raw?.kind) {
      case 'routing': event = sanitizeRoutingEvent(raw, ts); break
      case 'dispatch': event = sanitizeDispatchEvent(raw, ts); break
      case 'settlement': event = sanitizeSettlementEvent(raw, ts); break
      case 'dispatch_rejected': event = sanitizeDispatchRejectedEvent(raw, ts); break
      case 'wait_cycle': event = sanitizeWaitCycleEvent(raw, ts); break
      case 'tool_io': event = sanitizeToolIoEvent(raw, ts); break
      default: event = sanitizeGuardEvent(raw, ts); break
    }
    if (event.kind === 'tool_io') {
      toolIoRing.push(event)
      if (toolIoRing.length > toolIoRingCapacity) toolIoRing.shift()
    } else {
      ring.push(event)
      if (ring.length > ringCapacity) ring.shift()
    }
    writeLine(JSON.stringify(event))
    return event
  }

  const recordGuard = raw => record({ ...raw, kind: 'guard' })
  const recordRouting = raw => record({ ...raw, kind: 'routing' })
  const recordDispatch = raw => record({ ...raw, kind: 'dispatch' })
  const recordSettlement = raw => record({ ...raw, kind: 'settlement' })
  const recordDispatchRejected = raw => record({ ...raw, kind: 'dispatch_rejected' })
  const recordWaitCycle = raw => record({ ...raw, kind: 'wait_cycle' })
  const recordToolIo = raw => record({ ...raw, kind: 'tool_io' })

  const recent = ({ sessionId = null, kind = null, limit = 50 } = {}) => {
    const source = kind === 'tool_io' ? toolIoRing : ring
    const filtered = source.filter(ev =>
      (sessionId === null || ev.sessionId === sessionId)
      && (kind === null || ev.kind === kind))
    return limit > 0 ? filtered.slice(-limit) : filtered
  }

  const summarize = (sessionId = null) => {
    const events = sessionId === null ? ring : ring.filter(ev => ev.sessionId === sessionId)
    let guardDeny = 0
    let guardWithhold = 0
    let guardRedact = 0
    let guardWaive = 0
    let routingTotal = 0
    let routingOk = 0
    let routingFailovers = 0
    for (const ev of events) {
      if (ev.kind === 'guard') {
        if (ev.action === 'deny') guardDeny++
        else if (ev.action === 'withhold') guardWithhold++
        else if (ev.action === 'redact') guardRedact++
        else if (ev.action === 'waive') guardWaive++
      } else if (ev.kind === 'routing') {
        routingTotal++
        if (ev.status === 'ok') routingOk++
        routingFailovers += ev.failoverCount
      }
    }
    return {
      guard: { deny: guardDeny, withhold: guardWithhold, redact: guardRedact, waive: guardWaive },
      routing: { total: routingTotal, ok: routingOk, failovers: routingFailovers },
    }
  }

  const clear = () => { ring.length = 0; toolIoRing.length = 0 }

  return {
    filePath,
    record,
    recordGuard,
    recordRouting,
    recordDispatch,
    recordSettlement,
    recordDispatchRejected,
    recordWaitCycle,
    recordToolIo,
    recent,
    summarize,
    clear,
  }
}
