/**
 * Context-health compaction telemetry (`plugin/lib/compaction-telemetry.js`).
 *
 * The host emits `compaction/*` session events (`start` / `summary` / `end` /
 * `prune`); this module maps them into the bounded `compaction` audit record
 * (`plugin/lib/audit-log.js` `recordCompaction`), which is the machine-readable
 * half of the "上下文健康" sampling signal (compaction trigger rate, shadowed
 * tokens, repeated/looping compaction). Sampling itself stays a later
 * observation window — nothing here counts or decides anything.
 */

/** Session-event types mapped to the `compaction` audit `event` enum. */
const COMPACTION_EVENT_KINDS = new Map([
  ['compaction/start', 'start'],
  ['compaction/summary', 'summary'],
  ['compaction/end', 'end'],
  ['compaction/prune', 'prune'],
])

// `compaction/end.error` is host free text in general (it may carry a path or
// message excerpt): only code-shaped values are safe to record. The audit
// sanitizer enforces the same whitelist as the last boundary.
const COMPACTION_ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

function finiteCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

/**
 * Map one host session event to a `compaction` audit payload, or `null` for any
 * non-compaction event. The host payload may sit under `event.payload` or
 * directly on `event`; unknown/missing fields degrade to omission (never throws).
 */
export function compactionAuditEvent(sessionId, event) {
  const type = typeof event?.type === 'string' ? event.type : ''
  if (!type.startsWith('compaction/')) return null
  const kind = COMPACTION_EVENT_KINDS.get(type) ?? 'other'
  const body = event && typeof event.payload === 'object' && event.payload !== null ? event.payload : (event ?? {})
  const payload = {
    kind: 'compaction',
    sessionId: nonEmptyString(sessionId),
    event: kind,
    compactionId: nonEmptyString(body.compactionId),
    turn: finiteCount(body.turn),
  }
  const sourceCommandId = nonEmptyString(body.sourceCommandId)
  if (sourceCommandId !== null) payload.sourceCommandId = sourceCommandId
  const error = nonEmptyString(body.error)
  if (error !== null && COMPACTION_ERROR_CODE_RE.test(error)) payload.error = error
  if (Array.isArray(body.shadowedSeqs)) {
    const shadowedCount = finiteCount(body.shadowedSeqs.length)
    if (shadowedCount !== null) payload.shadowedCount = shadowedCount
  }
  const shadowedTokenCount = finiteCount(body.shadowedTokenCount)
  if (shadowedTokenCount !== null) payload.shadowedTokenCount = shadowedTokenCount
  if (Array.isArray(body.omittedSeqs)) {
    const omittedCount = finiteCount(body.omittedSeqs.length)
    if (omittedCount !== null) payload.omittedCount = omittedCount
  }
  return payload
}

/**
 * Build the `session/event` listener: telemetry must never break session event
 * delivery, so every failure is swallowed and a missing audit log is a no-op.
 */
export function createCompactionTelemetry({ getAuditLog }) {
  return (session, event) => {
    try {
      const payload = compactionAuditEvent(session?.id, event)
      if (!payload) return
      const auditLog = typeof getAuditLog === 'function' ? getAuditLog() : null
      auditLog?.recordCompaction?.(payload)
    } catch { /* telemetry is best-effort */ }
  }
}
