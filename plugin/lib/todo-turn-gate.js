/**
 * Turn-end hard gate for open `awaiting_review` todos
 * (`plugin/lib/todo-turn-gate.js`).
 *
 * The host emits `agent/turn-stopping` (`@mode serial`, waited before the loop
 * decides to break) once every step whose model reply schedules no `nextStep`.
 * Injecting a user message with `agent.inject(...)` splices it into the
 * `next-step` inbox, so the loop's `nextStep.length === 0` re-check turns false
 * and the model gets one more step that sees the reminder.
 *
 * The gate only builds that message and enforces the
 * "one nudge per session per turn" anti-loop rule; `plugin/role-delegation.js`
 * wires it into the host event. Every failure is swallowed: the listener must
 * never block or throw into the host's turn end.
 */
import { randomUUID } from 'node:crypto'

/** `UserMessage.source.kind` marker of the injected gate message. */
export const TODO_TURN_GATE_SOURCE_KIND = 'easydev-todo-gate'
/** Pending ids listed in the injected text and the audit record (rest counted in `total`). */
export const MAX_GATE_PENDING_IDS = 8
/** Skip/inject reason enum shared with the `todo_gate` audit whitelist. */
export const TODO_TURN_GATE_REASONS = Object.freeze([
  'injected',
  'already_nudged',
  'no_agent_inject',
  'aborted',
  'no_session',
  'no_pending',
  'snapshot_failed',
  'inject_failed',
])
// shortcut: 64 sessions remembered for per-turn dedup, LRU eviction; evicting a
// session can allow a second nudge in the same turn of that evicted session
// (it never suppresses the first nudge of a reused turn). Upgrade to a
// per-session turn stamp on the todo record if long-lived hosts accumulate many
// settled sessions.
const MAX_TRACKED_SESSIONS = 64

/**
 * Select the todo ids still waiting for acceptance in a `todo/get` snapshot:
 * `displayState === 'awaiting_review'` with no active run and no failed run.
 * Returns the first `MAX_GATE_PENDING_IDS` ids plus the real pending count.
 */
export function pendingAwaitingReviewIds(snapshot) {
  const items = Array.isArray(snapshot?.items) ? snapshot.items : []
  const pending = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (item.displayState !== 'awaiting_review') continue
    if ((item.activeRunCount ?? 0) !== 0) continue
    if (item.hasFailedRuns === true) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (id === '') continue
    pending.push(id)
  }
  return { ids: pending.slice(0, MAX_GATE_PENDING_IDS), total: pending.length }
}

/**
 * Select open todo ids carrying an unresolved `writeSetViolation` (not `done`
 * or `skipped`, no active run). `unlinkedInProgress` items without violations
 * stay excluded.
 */
export function pendingWriteSetViolationIds(snapshot) {
  const items = Array.isArray(snapshot?.items) ? snapshot.items : []
  const pending = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (item.status === 'done' || item.status === 'skipped') continue
    if (item.hasWriteSetViolation !== true) continue
    if ((item.activeRunCount ?? 0) !== 0) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (id === '') continue
    pending.push(id)
  }
  return { ids: pending.slice(0, MAX_GATE_PENDING_IDS), total: pending.length }
}

/**
 * Build the model-visible gate text: the open awaiting-review ids, any
 * unresolved writeSet-violation ids, the close/reconcile instruction, the
 * optional existing sync reminder line and the "injected automatically, at
 * most once per turn" footer.
 */
export function buildTurnGateText({
  ids = [],
  total = ids.length,
  violationIds = [],
  violationTotal = violationIds.length,
  reminder = null,
} = {}) {
  const extra = typeof reminder === 'string' && reminder.trim() !== '' ? reminder.trim() : null
  const footer = '本条由宿主回合结束闸门（agent/turn-stopping）自动注入，每轮最多 1 次。'
  if (ids.length === 0 && violationIds.length > 0) {
    const vListed = violationIds.join(', ')
    const vCount = Number.isInteger(violationTotal) && violationTotal > violationIds.length ? `，共 ${violationTotal} 项` : ''
    const header = `[easydev_todo] 交付前闸门：存在未核销的 writeSet 越界项（${vListed}${vCount}）`
    const action = '请先核对 git diff 并回滚或确认越界改动，再用 easydev_todo(op:"update", updates:[{id:"<id>",decision:"parent: <摘要>"}]) 核销后再结束本轮。'
    return [header, action, ...(extra ? [extra] : []), footer].join('\n')
  }
  const listed = ids.join(', ')
  const count = Number.isInteger(total) && total > ids.length ? `，共 ${total} 项` : ''
  const header = `[easydev_todo] 交付前闸门：仍有待验收项未关闭（${listed}${count}）`
  const action = '请先确认验证/审查已通过，再用 easydev_todo(op:"update", updates:[{id:"<id>",status:"done"}]) 关闭这些待验收项；若仍在处理，继续处理后再结束本轮。'
  const violationLine = violationIds.length > 0
    ? (() => {
        const vListed = violationIds.join(', ')
        const vCount = Number.isInteger(violationTotal) && violationTotal > violationIds.length ? `，共 ${violationTotal} 项` : ''
        return `[easydev_todo] 另存在未核销的 writeSet 越界改动（${vListed}${vCount}）：请先核对 git diff 并回滚或确认越界改动，再用 easydev_todo(op:"update", updates:[{id:"<id>",decision:"parent: <摘要>"}]) 核销。`
      })()
    : null
  return [header, action, ...(violationLine ? [violationLine] : []), ...(extra ? [extra] : []), footer].join('\n')
}

function resolveSessionId(agent) {
  const raw = agent?.session?.id ?? agent?.id
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
}

/**
 * Factory returning the `agent/turn-stopping` listener. All collaborators are
 * injectable so the pure gate can be unit tested without a host runtime.
 *
 * `recordAudit` is called best-effort for every skipped/injected outcome except
 * the regular `no_pending` turns (kept out of the bounded audit ring).
 */
export function createTodoTurnGate({
  getSnapshot = null,
  getSyncReminder = null,
  makeMessageId = randomUUID,
  logger = null,
  recordAudit = null,
} = {}) {
  const lastNudgedTurn = new Map()
  const audit = event => {
    try { recordAudit?.(event) } catch { /* best-effort observability only */ }
  }
  const warn = message => {
    try { logger?.warn?.(`easydev todo turn gate: ${message}`) } catch { /* best-effort */ }
  }
  // LRU-ish: refresh insertion order, then evict the oldest over capacity.
  const rememberTurn = (sessionId, turn) => {
    if (lastNudgedTurn.has(sessionId)) lastNudgedTurn.delete(sessionId)
    lastNudgedTurn.set(sessionId, turn)
    while (lastNudgedTurn.size > MAX_TRACKED_SESSIONS) {
      lastNudgedTurn.delete(lastNudgedTurn.keys().next().value)
    }
  }

  const onTurnStopping = async payload => {
    const turn = Number.isInteger(payload?.turn) ? payload.turn : null
    try {
      const agent = payload?.agent
      if (!agent || typeof agent.inject !== 'function') {
        audit({ sessionId: resolveSessionId(agent), turn, pendingIds: [], injected: false, reason: 'no_agent_inject' })
        return { injected: false, reason: 'no_agent_inject' }
      }
      if (payload?.signal?.aborted === true) {
        audit({ sessionId: resolveSessionId(agent), turn, pendingIds: [], injected: false, reason: 'aborted' })
        return { injected: false, reason: 'aborted' }
      }
      const sessionId = resolveSessionId(agent)
      if (!sessionId) {
        audit({ sessionId: null, turn, pendingIds: [], injected: false, reason: 'no_session' })
        return { injected: false, reason: 'no_session' }
      }
      if (turn !== null && lastNudgedTurn.get(sessionId) === turn) {
        audit({ sessionId, turn, pendingIds: [], injected: false, reason: 'already_nudged' })
        return { injected: false, reason: 'already_nudged' }
      }
      if (typeof getSnapshot !== 'function') {
        warn('snapshot source unavailable')
        audit({ sessionId, turn, pendingIds: [], injected: false, reason: 'snapshot_failed' })
        return { injected: false, reason: 'snapshot_failed' }
      }
      let snapshot
      try {
        snapshot = await getSnapshot(sessionId)
      } catch (error) {
        warn(`snapshot failed: ${error instanceof Error ? error.message : String(error)}`)
        audit({ sessionId, turn, pendingIds: [], injected: false, reason: 'snapshot_failed' })
        return { injected: false, reason: 'snapshot_failed' }
      }
      const awaiting = pendingAwaitingReviewIds(snapshot)
      const violations = pendingWriteSetViolationIds(snapshot)
      const pendingIds = [...new Set([...awaiting.ids, ...violations.ids])].slice(0, MAX_GATE_PENDING_IDS)
      if (pendingIds.length === 0) {
        // Regular turn ends without open awaiting-review or violation items stay unaudited.
        return { injected: false, reason: 'no_pending' }
      }
      let reminder = null
      if (typeof getSyncReminder === 'function') {
        try {
          const text = await getSyncReminder(sessionId)
          if (typeof text === 'string' && text.trim() !== '') reminder = text
        } catch { /* the extra sync reminder line is optional */ }
      }
      let messageId = null
      try {
        const generated = makeMessageId()
        if (typeof generated === 'string' && generated.trim() !== '') messageId = generated
      } catch { /* fall back to a host-safe random id below */ }
      const message = {
        id: messageId ?? randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: buildTurnGateText({
            ids: awaiting.ids,
            total: awaiting.total,
            violationIds: violations.ids,
            violationTotal: violations.total,
            reminder,
          }),
        }],
        source: { kind: TODO_TURN_GATE_SOURCE_KIND },
      }
      // Record the turn BEFORE injecting so a re-entrant turn-stopping (or an
      // inject that throws after splicing) can never double-inject.
      if (turn !== null) rememberTurn(sessionId, turn)
      try {
        await agent.inject(message)
      } catch (error) {
        warn(`inject failed: ${error instanceof Error ? error.message : String(error)}`)
        audit({ sessionId, turn, pendingIds, injected: false, reason: 'inject_failed' })
        return { injected: false, reason: 'inject_failed' }
      }
      audit({ sessionId, turn, pendingIds, injected: true, reason: 'injected' })
      return { injected: true, reason: 'injected', pendingIds }
    } catch (error) {
      warn(`turn-stopping gate failed: ${error instanceof Error ? error.message : String(error)}`)
      return { injected: false, reason: 'inject_failed' }
    }
  }

  return { onTurnStopping }
}
