/**
 * Lightweight append-only JSONL audit & routing telemetry log
 * (`plugin/lib/audit-log.js`).
 *
 * Records audit events without ever persisting raw prompts, file contents,
 * or secret values (fixed key whitelists, bounded strings/counts, unknown keys
 * dropped):
 *  - `guard`:    `{ ts, kind: 'guard', sessionId, dispatchId?, trigger?, tool, action, ruleId, summary }`
 *  - `routing`:  `{ ts, kind: 'routing', sessionId, dispatchId?, trigger?, role, logicalModel, attempts, resolved, failoverCount, totalLatencyMs, status }`
 *  - `dispatch`: `{ ts, kind: 'dispatch', sessionId, dispatchId, trigger, role, provider, model, reasoningEffortDegraded?, preDevSnapshot? }`
 *    where `reasoningEffortDegraded` is `{ requested, effective, reason, model }` (bounded lengths)
 *  - `settlement`: `{ ts, kind: 'settlement', sessionId, childId, todoId, role, runner, provider, model, requestedReasoningEffort, effectiveReasoningEffort, turnSeq, status, stopReason, failureKind, verdict, durationMs, toolCallCount, outputChars, specApprovalOutcome, designOutputOutcome }`
 *    plus optional agy-only `deniedPermissionCount?` (non-negative integer),
 *    `tokens?` (whitelisted `input`/`output`/`cachedRead`/`cachedWrite`/
 *    `thought`/`total` non-negative integers) and `toolKindCounts?`
 *    (whitelisted 10 ACP `ToolKind` keys, positive integers only); each is
 *    omitted when null/empty so DSH rows keep the fixed key set
 *    (one subagent turn: whitelisted keys only, never prompt/reply text,
 *    paths, `errorMessage` or stacks; strings truncate instead of dropping)
 *  - `tool_io`: tool-layer telemetry incl. optional redacted `commandSummary`
 *    (first command line, ≤120 chars) and `largeOutput: true` when the guard
 *    appended its large-output runtime hint.
 *  - `compaction`: context-health telemetry mapped from host compaction events
 *    (`compaction/start|summary|end|prune`): `event`, `compactionId`,
 *    `sourceCommandId?`, `turn`, `error?`, `shadowedCount?`,
 *    `shadowedTokenCount?`, `omittedCount?`.
 *  - `dispatch_rejected` / `wait_cycle`: bounded rejection and wait-cycle telemetry.
 *  - `todo_gate`: turn-end gate telemetry (`agent/turn-stopping`): `turn`,
 *    `pendingIds` (≤8 ids, each ≤64 chars), `injected`, optional `reason` from
 *    the fixed enum in `plugin/lib/todo-turn-gate.js`; unknown reasons omitted.
 *
 * Keeps an in-memory ring buffer (default 200 events) for zero-IO inspection
 * and optionally appends to a rotated JSONL file on disk (best-effort: disk
 * failures never break tool execution or routing).
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './shared.js'
import { MAX_GATE_PENDING_IDS, TODO_TURN_GATE_REASONS } from './todo-turn-gate.js'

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

const SETTLEMENT_TOKEN_KEYS = ['input', 'output', 'cachedRead', 'cachedWrite', 'thought', 'total']
const SETTLEMENT_TOOL_KIND_KEYS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']

// agy token counters: 6-key whitelist of non-negative integers; empty -> null
// so the key is omitted from the event.
function sanitizeSettlementTokens(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const out = {}
  for (const key of SETTLEMENT_TOKEN_KEYS) {
    const count = settlementCount(raw[key])
    if (count !== null) out[key] = count
  }
  return Object.keys(out).length > 0 ? out : null
}

// agy tool-kind histogram: 10 ToolKind whitelist, positive integers only;
// empty -> null so the key is omitted from the event.
function sanitizeToolKindCounts(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const out = {}
  for (const key of SETTLEMENT_TOOL_KIND_KEYS) {
    const count = settlementCount(raw[key])
    if (count !== null && count > 0) out[key] = count
  }
  return Object.keys(out).length > 0 ? out : null
}

// Single redaction boundary of a DSH turn settlement: fixed key whitelist,
// bounded strings and non-negative integers only (no implicit string->number
// coercion), unknown keys dropped.
function sanitizeSettlementEvent(raw, nowMs) {
  const deniedPermissionCount = settlementCount(raw?.deniedPermissionCount)
  const tokens = sanitizeSettlementTokens(raw?.tokens)
  const toolKindCounts = sanitizeToolKindCounts(raw?.toolKindCounts)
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
    designOutputOutcome: settlementString(raw?.designOutputOutcome, 32),
    ...(deniedPermissionCount !== null ? { deniedPermissionCount } : {}),
    ...(tokens !== null ? { tokens } : {}),
    ...(toolKindCounts !== null ? { toolKindCounts } : {}),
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
  const missedParallelReadyCount = settlementCount(raw?.missedParallelReadyCount)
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
    ...(missedParallelReadyCount !== null && missedParallelReadyCount > 0
      ? { missedParallelReadyCount }
      : {}),
  }
}

function sanitizeToolIoEvent(raw, nowMs) {
  const commandClass = settlementString(raw?.commandClass, 32)
  const classifierVersion = settlementString(raw?.classifierVersion, 32)
  const matchCount = settlementCount(raw?.matchCount)
  const returnedLines = settlementCount(raw?.returnedLines)
  const totalLines = settlementCount(raw?.totalLines)
  const commandSummary = settlementString(raw?.commandSummary, 120)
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
    ...(commandSummary !== null ? { commandSummary } : {}),
    ...(raw?.largeOutput === true ? { largeOutput: true } : {}),
  }
}

const VALID_TODO_GATE_REASONS = new Set(TODO_TURN_GATE_REASONS)

// Turn-end todo gate telemetry: fixed whitelist, bounded strings/counts, unknown
// keys dropped, unknown reasons omitted (never coerced to a free-text field).
function sanitizeTodoGateEvent(raw, nowMs) {
  const pendingIds = Array.isArray(raw?.pendingIds)
    ? raw.pendingIds
        .filter(id => typeof id === 'string' && id.trim() !== '')
        .map(id => id.trim().slice(0, 64))
        .slice(0, MAX_GATE_PENDING_IDS)
    : []
  const rawReason = settlementString(raw?.reason, 32)
  const reason = rawReason !== null && VALID_TODO_GATE_REASONS.has(rawReason) ? rawReason : null
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'todo_gate',
    sessionId: settlementString(raw?.sessionId, 128),
    turn: Number.isInteger(raw?.turn) && raw.turn >= 0 ? raw.turn : null,
    pendingIds,
    injected: raw?.injected === true,
    ...(reason !== null ? { reason } : {}),
  }
}

const VALID_COMPACTION_EVENTS = new Set(['start', 'summary', 'end', 'prune', 'other'])
// `compaction/end.error` is free text on the host side: only code-shaped values
// (bounded by the regex itself, ≤64 chars) may be recorded; anything else is
// dropped (same rule as `plugin/lib/compaction-telemetry.js`).
const COMPACTION_ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u

// Context-health telemetry: fixed whitelist, bounded strings and non-negative
// integers only, unknown keys dropped.
function sanitizeCompactionEvent(raw, nowMs) {
  const rawEvent = settlementString(raw?.event, 16)
  const event = rawEvent !== null && VALID_COMPACTION_EVENTS.has(rawEvent) ? rawEvent : 'other'
  const compactionId = settlementString(raw?.compactionId, 128)
  const sourceCommandId = settlementString(raw?.sourceCommandId, 128)
  const error = typeof raw?.error === 'string' && COMPACTION_ERROR_CODE_RE.test(raw.error) ? raw.error : null
  const shadowedCount = settlementCount(raw?.shadowedCount)
  const shadowedTokenCount = settlementCount(raw?.shadowedTokenCount)
  const omittedCount = settlementCount(raw?.omittedCount)
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'compaction',
    sessionId: settlementString(raw?.sessionId, 128),
    event,
    compactionId,
    ...(sourceCommandId !== null ? { sourceCommandId } : {}),
    turn: settlementCount(raw?.turn),
    ...(error !== null ? { error } : {}),
    ...(shadowedCount !== null ? { shadowedCount } : {}),
    ...(shadowedTokenCount !== null ? { shadowedTokenCount } : {}),
    ...(omittedCount !== null ? { omittedCount } : {}),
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
      case 'compaction': event = sanitizeCompactionEvent(raw, ts); break
      case 'todo_gate': event = sanitizeTodoGateEvent(raw, ts); break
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
  const recordCompaction = raw => record({ ...raw, kind: 'compaction' })
  const recordTodoGate = raw => record({ ...raw, kind: 'todo_gate' })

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
    recordCompaction,
    recordTodoGate,
    recent,
    summarize,
    clear,
  }
}
