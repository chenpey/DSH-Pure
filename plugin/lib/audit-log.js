/**
 * Lightweight append-only JSONL audit & routing telemetry log
 * (`plugin/lib/audit-log.js`).
 *
 * Records two event kinds without ever persisting raw prompts, file contents,
 * or secret values:
 *  - `guard`:   `{ ts, kind: 'guard', sessionId, tool, action, ruleId, summary }`
 *  - `routing`: `{ ts, kind: 'routing', sessionId, role, logicalModel, attempts, resolved, failoverCount, totalLatencyMs, status }`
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

function sanitizeGuardEvent(raw, nowMs) {
  return {
    ts: Number.isFinite(raw?.ts) ? raw.ts : nowMs,
    kind: 'guard',
    sessionId: typeof raw?.sessionId === 'string' && raw.sessionId ? raw.sessionId : null,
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

export function createAuditLog(options = {}) {
  const filePath = options.filePath ?? null
  const maxBytes = options.maxBytes ?? DEFAULT_AUDIT_LOG_MAX_BYTES
  const maxBackups = Number.isInteger(options.maxBackups) && options.maxBackups >= 1
    ? options.maxBackups
    : DEFAULT_AUDIT_MAX_BACKUPS
  const ringCapacity = options.ringCapacity ?? DEFAULT_AUDIT_RING_CAPACITY
  const now = typeof options.now === 'function' ? options.now : (() => Date.now())
  const ring = []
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
    const event = raw?.kind === 'routing'
      ? sanitizeRoutingEvent(raw, ts)
      : sanitizeGuardEvent(raw, ts)
    ring.push(event)
    if (ring.length > ringCapacity) ring.shift()
    writeLine(JSON.stringify(event))
    return event
  }

  const recordGuard = raw => record({ ...raw, kind: 'guard' })
  const recordRouting = raw => record({ ...raw, kind: 'routing' })

  const recent = ({ sessionId = null, kind = null, limit = 50 } = {}) => {
    const filtered = ring.filter(ev =>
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

  const clear = () => { ring.length = 0 }

  return {
    filePath,
    record,
    recordGuard,
    recordRouting,
    recent,
    summarize,
    clear,
  }
}
