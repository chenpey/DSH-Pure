/**
 * Session-scoped Todo & read-time shard projection (`plugin/lib/todo-manager.js`).
 *
 * Single source of truth:
 *  - Explicit task items live under `todo-<sessionId>` in `easydevStateStore`
 *    (serialized per session via `mutateTodoList` / `withKeyLock`).
 *  - Subagent & agy runs carry an optional explicit `todoId` on their own
 *    records (`subagent-` / `agy-`). Nothing writes run state back into the
 *    todo record; `getSnapshot(sessionId)` joins directly against stored run
 *    records plus live in-memory handles at read time.
 */
import { loadRulePack, redactText } from '../guard/rules.js'
import {
  TODO_DEPENDS_ON_MAX_ITEMS,
  TODO_ID_RE,
  findWriteSetConflicts,
  makeJsonToolResult,
  makeToolError,
  normalizeTodoId,
  resolveWorkspaceCwd,
  resolveWriteSet,
} from './delegation-boundary.js'
import { isPlainObject } from './shared.js'

export { TODO_ID_RE, normalizeTodoId }
export const TODO_STATUSES = Object.freeze(['pending', 'in_progress', 'blocked', 'done', 'skipped'])
export const TODO_STATUS_SET = Object.freeze(new Set(TODO_STATUSES))
export const NON_TERMINAL_TODO_STATUSES = Object.freeze(new Set(['pending', 'in_progress', 'blocked']))
const TERMINAL_TODO_STATUSES = Object.freeze(new Set(['done', 'skipped']))
export const MAX_TODO_ITEMS = 50
export const MAX_TODO_DEPENDS_ON = TODO_DEPENDS_ON_MAX_ITEMS
export const MAX_TODO_TITLE_CHARS = 240
export const MAX_TODO_NOTE_CHARS = 500
export const DECISION_SOURCES = Object.freeze(['user', 'parent', 'default'])
export const MAX_DECISION_SUMMARY_CHARS = 500
export const DEFAULT_STALE_THRESHOLD_MS = 10 * 60 * 1000
/** Roles whose normal settlement may auto-complete the bound todo item; `review` is never auto-done. */
export const AUTO_DONE_RUN_ROLES = Object.freeze(['scout', 'research', 'design', 'dev'])
/** Roles that must bind an existing todoId whenever the session list has open items. */
export const TODO_ID_REQUIRED_ROLES = Object.freeze(new Set(['dev', 'review']))

const FAILED_RUN_STATUSES = new Set(['failed', 'timed_out', 'interrupted'])
const ACTIVE_RUN_STATUSES = new Set(['running', 'starting'])
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu
const DECISION_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/gu
const DECISION_RE = /^(user|parent|default)\s*[:：]\s*(.+)$/u

let cachedRedactionPack
function defaultSanitizeText(text) {
  if (typeof text !== 'string' || text === '') return text
  if (!cachedRedactionPack) {
    try { cachedRedactionPack = loadRulePack() } catch { return '[REDACTED:rules-unavailable]' }
  }
  return redactText(text, cachedRedactionPack.local)
}

function normalizeTitle(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: '任务 title 必须是非空字符串' }
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').trim()
  if (cleaned.length === 0) return { ok: false, reason: '任务 title 不能为空' }
  if (cleaned.length > MAX_TODO_TITLE_CHARS) {
    return { ok: false, reason: `任务 title 不能超过 ${MAX_TODO_TITLE_CHARS} 字符` }
  }
  return { ok: true, value: cleaned }
}

function normalizeNote(raw) {
  if (raw === undefined) return { ok: true, provided: false, value: '' }
  if (raw === null) return { ok: true, provided: true, value: '' }
  if (typeof raw !== 'string') return { ok: false, reason: '任务 note 必须是字符串或 null' }
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').trim()
  if (cleaned.length > MAX_TODO_NOTE_CHARS) {
    return { ok: false, reason: `任务 note 不能超过 ${MAX_TODO_NOTE_CHARS} 字符` }
  }
  return { ok: true, provided: true, value: cleaned }
}

/**
 * Parse an optional `decision` argument on the tool boundary:
 * `"user|parent|default: <summary>"`. Control characters are stripped, the
 * summary must be 1..500 chars, and it is redacted via `safeText` before it
 * can ever be persisted.
 */
export function normalizeDecision(raw, safeText) {
  if (raw === undefined) return { ok: true, provided: false, value: null }
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'decision 必须是 "user|parent|default: <摘要>" 字符串' }
  }
  const cleaned = raw.replace(DECISION_CONTROL_RE, ' ').trim()
  const match = DECISION_RE.exec(cleaned)
  if (!match) {
    return { ok: false, reason: 'decision 必须匹配 "user|parent|default: <摘要>" 格式（来源仅允许 user / parent / default）' }
  }
  const summary = match[2].trim()
  if (summary.length === 0 || summary.length > MAX_DECISION_SUMMARY_CHARS) {
    return { ok: false, reason: `decision 摘要必须为 1..${MAX_DECISION_SUMMARY_CHARS} 字符` }
  }
  const redacted = typeof safeText === 'function' ? safeText(summary) : defaultSanitizeText(summary)
  return { ok: true, provided: true, value: { source: match[1], summary: redacted } }
}

function normalizeStatus(raw, defaultValue = null) {
  if (raw === undefined || (raw === null && defaultValue !== null)) {
    return defaultValue !== null
      ? { ok: true, provided: false, value: defaultValue }
      : { ok: false, reason: `任务 status 必须是 ${TODO_STATUSES.join(' / ')} 之一` }
  }
  if (typeof raw !== 'string' || !TODO_STATUS_SET.has(raw)) {
    return { ok: false, reason: `任务 status 必须是 ${TODO_STATUSES.join(' / ')} 之一` }
  }
  return { ok: true, provided: true, value: raw }
}

function normalizeDependsOn(raw) {
  if (raw === undefined) return { ok: true, provided: false, value: null }
  if (raw === null) return { ok: true, provided: true, value: null }
  if (!Array.isArray(raw)) return { ok: false, reason: 'dependsOn 必须是任务 ID 数组或 null' }
  if (raw.length > MAX_TODO_DEPENDS_ON) {
    return { ok: false, reason: `dependsOn 最多包含 ${MAX_TODO_DEPENDS_ON} 项` }
  }
  const seen = new Set()
  const out = []
  for (const entry of raw) {
    const idRes = normalizeTodoId(entry)
    if (!idRes.ok || !idRes.todoId) {
      return { ok: false, reason: `dependsOn 包含无效任务 ID: ${String(entry)}` }
    }
    if (!seen.has(idRes.todoId)) {
      seen.add(idRes.todoId)
      out.push(idRes.todoId)
    }
  }
  return { ok: true, provided: true, value: out.length > 0 ? out : null }
}

function normalizeTodoWriteSet(raw, cwd) {
  if (raw === undefined) return { ok: true, provided: false, value: null }
  if (raw === null) return { ok: true, provided: true, value: null }
  const res = resolveWriteSet(cwd, raw)
  if (!res.ok) return { ok: false, reason: res.reason }
  return { ok: true, provided: true, value: res.paths }
}

function validateNewItem(raw, index, cwd) {
  if (!isPlainObject(raw)) return { ok: false, reason: `items[${index}] 必须是对象` }
  let clientId = null
  if (raw.id !== undefined && raw.id !== null) {
    const idRes = normalizeTodoId(raw.id)
    if (!idRes.ok || !idRes.todoId) {
      return { ok: false, reason: `items[${index}]: id 无效（仅允许 1..64 位字母、数字、_ 或 -）` }
    }
    clientId = idRes.todoId
  }
  const title = normalizeTitle(raw.title)
  if (!title.ok) return { ok: false, reason: `items[${index}]: ${title.reason}` }
  const status = normalizeStatus(raw.status, 'pending')
  if (!status.ok) return { ok: false, reason: `items[${index}]: ${status.reason}` }
  const note = normalizeNote(raw.note)
  if (!note.ok) return { ok: false, reason: `items[${index}]: ${note.reason}` }
  const writeSet = normalizeTodoWriteSet(raw.writeSet, cwd)
  if (!writeSet.ok) return { ok: false, reason: `items[${index}]: ${writeSet.reason}` }
  const dependsOn = normalizeDependsOn(raw.dependsOn)
  if (!dependsOn.ok) return { ok: false, reason: `items[${index}]: ${dependsOn.reason}` }
  return {
    ok: true,
    item: {
      ...(clientId ? { clientId } : {}),
      title: title.value,
      status: status.value,
      note: note.value,
      writeSet: writeSet.value,
      dependsOn: dependsOn.value,
    },
  }
}

function formatTodoIdLabel(id, aliasById) {
  const alias = aliasById?.get(id)
  return alias && alias !== id ? `${id} (提交 id: ${alias})` : id
}

function allocateBatchItems(validated, startSeq, ts) {
  const seenClientIds = new Set()
  const clientToCanonical = new Map()
  const canonicalToAlias = new Map()
  let nextSeq = startSeq
  const allocated = []
  for (let i = 0; i < validated.length; i++) {
    const entry = validated[i]
    if (entry.clientId) {
      if (seenClientIds.has(entry.clientId)) {
        return { ok: false, reason: `items 中存在重复本地别名 id: ${entry.clientId}` }
      }
      seenClientIds.add(entry.clientId)
    }
    const id = `t${nextSeq++}`
    if (entry.clientId) {
      clientToCanonical.set(entry.clientId, id)
      canonicalToAlias.set(id, entry.clientId)
    }
    allocated.push({ entry, id })
  }
  const items = allocated.map(({ entry, id }) => {
    let dependsOn = entry.dependsOn
    if (Array.isArray(dependsOn) && dependsOn.length > 0 && clientToCanonical.size > 0) {
      const seenDeps = new Set()
      const mapped = []
      for (const dep of dependsOn) {
        const resolved = clientToCanonical.get(dep) ?? dep
        if (!seenDeps.has(resolved)) {
          seenDeps.add(resolved)
          mapped.push(resolved)
        }
      }
      dependsOn = mapped
    }
    return {
      id,
      title: entry.title,
      status: entry.status,
      ...(entry.note ? { note: entry.note } : {}),
      ...(entry.writeSet ? { writeSet: entry.writeSet } : {}),
      ...(dependsOn ? { dependsOn } : {}),
      createdAt: ts,
      updatedAt: ts,
    }
  })
  const idMap = clientToCanonical.size > 0 ? Object.fromEntries(clientToCanonical) : null
  return { ok: true, items, nextSeq, idMap, canonicalToAlias }
}

function validateDependsOnRefs(allItems, itemsToCheck = allItems, aliasById = null) {
  const depsById = new Map()
  for (const item of allItems) {
    depsById.set(item.id, Array.isArray(item.dependsOn) ? item.dependsOn : [])
  }
  for (const item of itemsToCheck) {
    const deps = depsById.get(item.id) ?? []
    for (const depId of deps) {
      if (depId === item.id) {
        return { ok: false, reason: `任务 ${formatTodoIdLabel(item.id, aliasById)} 的 dependsOn 不能包含自身` }
      }
      if (!depsById.has(depId)) {
        return { ok: false, reason: `任务 ${formatTodoIdLabel(item.id, aliasById)} 的 dependsOn 引用了不存在的任务 ID: ${depId}` }
      }
    }
  }
  const state = new Map()
  const stack = []
  const dfs = id => {
    state.set(id, 1)
    stack.push(id)
    for (const depId of (depsById.get(id) ?? [])) {
      const s = state.get(depId) ?? 0
      if (s === 1) return stack.slice(stack.indexOf(depId))
      if (s === 0) {
        const hit = dfs(depId)
        if (hit) return hit
      }
    }
    stack.pop()
    state.set(id, 2)
    return null
  }
  const checkedIds = new Set(itemsToCheck.map(item => item.id))
  for (const item of allItems) {
    if ((state.get(item.id) ?? 0) === 0) {
      const cycle = dfs(item.id)
      if (cycle) {
        // Prefer naming the item the caller actually touched, then print the
        // cycle starting from that item.
        const anchor = cycle.find(id => checkedIds.has(id)) ?? cycle[0]
        const offset = cycle.indexOf(anchor)
        const path = [...cycle.slice(offset), ...cycle.slice(0, offset), anchor]
        return { ok: false, reason: `任务 ${formatTodoIdLabel(anchor, aliasById)} 的 dependsOn 存在循环依赖：${path.join(' → ')}` }
      }
    }
  }
  return { ok: true }
}

function computeRemainingSlots(slotBudget) {
  const maxActiveShards = Number.isInteger(slotBudget?.maxActiveShards) ? slotBudget.maxActiveShards : null
  const activeShards = Number.isInteger(slotBudget?.activeShards) ? slotBudget.activeShards : 0
  const remainingSlots = maxActiveShards !== null ? Math.max(0, maxActiveShards - activeShards) : null
  return { maxActiveShards, remainingSlots }
}

function getReadyPendingItems(items) {
  const doneIds = new Set(
    items.filter(it => TERMINAL_TODO_STATUSES.has(it.status)).map(it => it.id),
  )
  return items.filter(it => (
    it.status === 'pending'
    && (!Array.isArray(it.dependsOn) || it.dependsOn.every(dep => doneIds.has(dep)))
  ))
}

function computeParallelHint(items, cwd, slotBudget) {
  const readyItems = getReadyPendingItems(items)
  const readyTodoIds = readyItems.map(it => it.id)
  const scopedReady = readyItems.filter(it => Array.isArray(it.writeSet) && it.writeSet.length > 0)
  const conflictPairs = []
  for (let i = 0; i < scopedReady.length; i++) {
    for (let j = i + 1; j < scopedReady.length; j++) {
      const a = scopedReady[i]
      const b = scopedReady[j]
      const conflicts = findWriteSetConflicts(b.writeSet, cwd, [{ id: a.id, writeSet: a.writeSet, cwd }])
      if (conflicts.length > 0) conflictPairs.push([a.id, b.id])
    }
  }
  const { maxActiveShards, remainingSlots } = computeRemainingSlots(slotBudget)
  const batchCap = remainingSlots !== null ? remainingSlots : scopedReady.length
  const selected = []
  const readyBatch = []
  for (const item of scopedReady) {
    if (readyBatch.length >= batchCap) break
    const conflicts = findWriteSetConflicts(item.writeSet, cwd, selected)
    if (conflicts.length === 0) {
      selected.push({ id: item.id, writeSet: item.writeSet, cwd })
      readyBatch.push(item.id)
    }
  }
  const itemsById = new Map(items.map(it => [it.id, it]))
  const disjointDependsOn = []
  const seenDisjoint = new Set()
  for (const b of items) {
    if (b.status !== 'pending') continue
    if (!Array.isArray(b.dependsOn) || b.dependsOn.length === 0) continue
    if (!Array.isArray(b.writeSet) || b.writeSet.length === 0) continue
    for (const depId of b.dependsOn) {
      const a = itemsById.get(depId)
      if (!a || TERMINAL_TODO_STATUSES.has(a.status)) continue
      if (!Array.isArray(a.writeSet) || a.writeSet.length === 0) continue
      const key = `${a.id}\0${b.id}`
      if (seenDisjoint.has(key)) continue
      const conflicts = findWriteSetConflicts(b.writeSet, cwd, [{ id: a.id, writeSet: a.writeSet, cwd }])
      if (conflicts.length === 0) {
        seenDisjoint.add(key)
        disjointDependsOn.push([a.id, b.id])
      }
    }
  }
  const unscopedReadyIds = (
    readyItems.length >= 2
    && readyBatch.length === 0
    && (remainingSlots === null || remainingSlots > 0)
  )
    ? readyItems.filter(it => !Array.isArray(it.writeSet) || it.writeSet.length === 0).map(it => it.id)
    : []
  return {
    advisory: true,
    readyTodoIds,
    readyBatch,
    conflictPairs,
    remainingSlots,
    maxActiveShards,
    disjointDependsOn,
    unscopedReadyIds,
  }
}

function summarizeItems(items) {
  const summary = { total: items.length, pending: 0, inProgress: 0, blocked: 0, done: 0, skipped: 0 }
  for (const item of items) {
    if (item.status === 'pending') summary.pending++
    else if (item.status === 'in_progress') summary.inProgress++
    else if (item.status === 'blocked') summary.blocked++
    else if (item.status === 'done') summary.done++
    else if (item.status === 'skipped') summary.skipped++
  }
  return summary
}

/**
 * Latest completed run carrying unresolved `blockedQuestions` for an item.
 *
 * `runs` is canonicalized to `createdAt asc, id asc` with `aborted` filtered
 * out; the latest `completed` run decides, so later `running`/`starting`/
 * `failed`/`timed_out`/`interrupted` rounds never mask an earlier unresolved
 * completed round, while a newer clean `completed` round converges it.
 */
export function getUnresolvedDecisionRun(item, runs) {
  if (item?.status === 'skipped') return null
  if (!Array.isArray(runs) || runs.length === 0) return null
  const sorted = runs
    .filter(run => run.status !== 'aborted')
    .sort((a, b) => {
      const diff = (a.createdAt ?? 0) - (b.createdAt ?? 0)
      if (diff !== 0) return diff
      return String(a.id ?? '').localeCompare(String(b.id ?? ''))
    })
  let latestCompletedRun = null
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (sorted[i].status === 'completed') {
      latestCompletedRun = sorted[i]
      break
    }
  }
  if (!latestCompletedRun) return null
  if ((latestCompletedRun.blockedQuestionCount ?? 0) <= 0) return null
  if (item?.decision?.runId === latestCompletedRun.id) return null
  return latestCompletedRun
}

const DECISION_CLOSED_TODO_STATUSES = new Set(['done', 'skipped', 'blocked'])

function canonicalDecisionRuns(runs) {
  if (!Array.isArray(runs)) return []
  return runs
    .filter(run => isPlainObject(run) && run.status !== 'aborted')
    .slice()
    .sort((a, b) => {
      const diff = (a.createdAt ?? 0) - (b.createdAt ?? 0)
      if (diff !== 0) return diff
      return String(a.id ?? '').localeCompare(String(b.id ?? ''))
    })
}

/** Follow-up convergence: round 1 / missing round stays unlabelled (`null`). */
function continuedResolution(round) {
  return { by: 'continued', round: Number.isInteger(round) && round > 1 ? round : null }
}

function boundDecisionResolution(item, runs, runId) {
  if (item.decision?.runId === runId) {
    return { by: 'decision', source: typeof item.decision.source === 'string' ? item.decision.source : '' }
  }
  const index = runs.findIndex(run => run.id === runId)
  if (index < 0) return null
  for (let i = index + 1; i < runs.length; i++) {
    if (runs[i].status === 'completed') return continuedResolution(runs[i].round)
  }
  return null
}

/**
 * Derive per-row pending-decision state for `agy/list` history rows using the
 * SAME single source of truth as the todo Dock (`deriveDisplayState`) and the
 * G1 gate (`checkDispatchGates` / `done` guard): `getUnresolvedDecisionRun`.
 *
 * - Todo-bound rows (runId belongs to some `todoItems[].runs[].id`, any
 *   provider) are judged by their item: only an open item whose unresolved run
 *   is this row keeps `pendingDecisionCount = blockedQuestions.length`; any
 *   other row of that item is handled, with `decisionResolution` naming the
 *   `decision` record or the next completed round when one exists.
 * - Unbound rows are linked by `continuedFrom` into chains; only a chain's last
 *   `completed` row can be unresolved, earlier `completed` rows converge on the
 *   next `completed` row. `failed` / `timed_out` / `canceled` / `running`
 *   rounds never participate (they never mask an unresolved completed round).
 *
 * Pure: neither `history` nor `todoItems` is mutated, and rows without
 * `blockedQuestions` are returned untouched (the wire shape only grows for
 * rows that actually carry historical questions). Tolerates empty / malformed
 * `todoItems` and missing `runs` fields.
 */
export function annotatePendingDecisions(history, todoItems = []) {
  if (!Array.isArray(history)) return []
  const rowsWithQuestions = history.filter(row => (
    isPlainObject(row) && Array.isArray(row.blockedQuestions) && row.blockedQuestions.length > 0
  ))
  if (rowsWithQuestions.length === 0) return history.slice()

  const items = Array.isArray(todoItems) ? todoItems.filter(isPlainObject) : []
  // runId -> owning item (all providers): a row whose runId is bound to a todo
  // item is judged by that item, everything else by its `continuedFrom` chain.
  const itemByRunId = new Map()
  for (const item of items) {
    if (!Array.isArray(item.runs)) continue
    for (const run of item.runs) {
      const id = isPlainObject(run) && typeof run.id === 'string' && run.id !== '' ? run.id : null
      if (id && !itemByRunId.has(id)) itemByRunId.set(id, item)
    }
  }

  const annotations = new Map()
  const itemStates = new Map()
  const stateOfItem = item => {
    let state = itemStates.get(item)
    if (!state) {
      const runs = canonicalDecisionRuns(item.runs)
      state = {
        runs,
        unresolved: DECISION_CLOSED_TODO_STATUSES.has(item.status)
          ? null
          : getUnresolvedDecisionRun(item, runs),
      }
      itemStates.set(item, state)
    }
    return state
  }

  for (const row of rowsWithQuestions) {
    const boundItem = typeof row.runId === 'string' ? itemByRunId.get(row.runId) : undefined
    if (!boundItem) continue
    const { runs, unresolved } = stateOfItem(boundItem)
    if (unresolved && unresolved.id === row.runId) {
      annotations.set(row, { pendingDecisionCount: row.blockedQuestions.length })
      continue
    }
    const resolution = boundDecisionResolution(boundItem, runs, row.runId)
    annotations.set(row, {
      pendingDecisionCount: 0,
      ...(resolution ? { decisionResolution: resolution } : {}),
    })
  }

  // Unbound rows: link by `continuedFrom` (only when the predecessor is itself
  // an unbound history row; a missing predecessor starts its own chain).
  const unbound = []
  const unboundByRunId = new Map()
  for (const row of history) {
    if (!isPlainObject(row)) continue
    const runId = typeof row.runId === 'string' && row.runId !== '' ? row.runId : null
    if (runId && itemByRunId.has(runId)) continue
    const node = { row, runId }
    unbound.push(node)
    if (runId && !unboundByRunId.has(runId)) unboundByRunId.set(runId, node)
  }
  if (unbound.length > 0) {
    const parents = new Map()
    const findRoot = node => {
      let root = node
      while (parents.has(root) && parents.get(root) !== root) root = parents.get(root)
      let current = node
      while (current !== root) {
        const next = parents.get(current) ?? root
        parents.set(current, root)
        current = next
      }
      return root
    }
    const union = (a, b) => {
      const rootA = findRoot(a)
      const rootB = findRoot(b)
      if (rootA !== rootB) parents.set(rootA, rootB)
    }
    for (const node of unbound) {
      if (!node.runId) continue
      const previousId = typeof node.row.continuedFrom === 'string' ? node.row.continuedFrom : null
      if (!previousId || previousId === node.runId) continue
      const previous = unboundByRunId.get(previousId)
      if (previous) union(node, previous)
    }
    const chains = new Map()
    for (const node of unbound) {
      const root = findRoot(node)
      let chain = chains.get(root)
      if (!chain) {
        chain = []
        chains.set(root, chain)
      }
      chain.push(node)
    }
    for (const chain of chains.values()) {
      const completed = chain
        .filter(node => node.row.status === 'completed')
        .sort((a, b) => {
          const diff = (a.row.createdAt ?? 0) - (b.row.createdAt ?? 0)
          if (diff !== 0) return diff
          return String(a.row.runId ?? '').localeCompare(String(b.row.runId ?? ''))
        })
      const lastCompleted = completed[completed.length - 1] ?? null
      for (let i = 0; i < completed.length; i++) {
        const row = completed[i].row
        if (!Array.isArray(row.blockedQuestions) || row.blockedQuestions.length === 0) continue
        if (completed[i] === lastCompleted) {
          annotations.set(row, { pendingDecisionCount: row.blockedQuestions.length })
          continue
        }
        // The next completed round (not the newest row) is what resolved it.
        const next = completed[i + 1] ?? null
        annotations.set(row, {
          pendingDecisionCount: 0,
          ...(next ? { decisionResolution: continuedResolution(next.row.round) } : {}),
        })
      }
      // Non-completed rows never decide convergence: only `completed` does, so
      // a failed/timed_out/canceled/running row with questions is handled.
      for (const node of chain) {
        const row = node.row
        if (row.status === 'completed') continue
        if (!Array.isArray(row.blockedQuestions) || row.blockedQuestions.length === 0) continue
        annotations.set(row, { pendingDecisionCount: 0 })
      }
    }
  }

  return history.map(row => {
    const annotation = annotations.get(row)
    return annotation ? { ...row, ...annotation } : row
  })
}

/**
 * Non-aborted dev runs carrying a `writeSetViolation` that has not been
 * resolved by a later `decision` (`run.endedAt ?? run.createdAt` must be
 * strictly newer than `item.decision.resolvedAt`).
 */
export function getUnresolvedWriteSetViolationRuns(item, runs) {
  if (!Array.isArray(runs) || runs.length === 0) return []
  const resolvedAt = item?.decision?.resolvedAt ?? -1
  return runs.filter(run => (
    run.role === 'dev'
    && run.status !== 'aborted'
    && Boolean(run.writeSetViolation)
    && (run.endedAt ?? run.createdAt ?? 0) > resolvedAt
  ))
}

function isFailedRunSuperseded(failedRun, runs) {
  // Parallel `dev` shards share a todoId and role, so a sibling dev shard's
  // completion must never mask another shard's failure until the lead accepts
  // the todo (`done`/`skipped`). For non-dev roles, only a strictly sequential
  // same-role retry that started AFTER the failed run actually ended
  // (`other.createdAt > failedRun.endedAt`) supersedes it; overlapping parallel
  // shards (`other.createdAt <= failedRun.endedAt`) and `interrupted` runs
  // (`endedAt === null`) are never masked.
  if (!failedRun || failedRun.role === 'dev') return false
  if (!Number.isFinite(failedRun.endedAt)) return false
  return runs.some(other => (
    other !== failedRun
    && other.role === failedRun.role
    && other.status === 'completed'
    && Number.isFinite(other.createdAt)
    && other.createdAt > failedRun.endedAt
  ))
}

function deriveDisplayState(item, runs) {
  const activeRunCount = runs.filter(r => ACTIVE_RUN_STATUSES.has(r.status)).length
  const isTerminal = TERMINAL_TODO_STATUSES.has(item.status)
  const hasFailedRuns = !isTerminal && runs.some(r => (
    FAILED_RUN_STATUSES.has(r.status) && !isFailedRunSuperseded(r, runs)
  ))
  const latestRun = runs.length > 0 ? runs[runs.length - 1] : null
  const latestRunStatus = latestRun ? latestRun.status : null
  const decisionEligible = item.status !== 'done' && item.status !== 'skipped' && item.status !== 'blocked'
  const unresolvedDecisionRun = getUnresolvedDecisionRun(item, runs)
  const unresolvedDecisionCount = decisionEligible && unresolvedDecisionRun
    ? (unresolvedDecisionRun.blockedQuestionCount ?? 0)
    : 0

  let displayState
  if (item.status === 'done') displayState = 'done'
  else if (item.status === 'skipped') displayState = 'skipped'
  else if (item.status === 'blocked') displayState = 'blocked'
  else if (activeRunCount > 0) displayState = 'running'
  else if (unresolvedDecisionRun) displayState = 'needs_decision'
  else if (latestRunStatus === 'completed') displayState = 'awaiting_review'
  else if (latestRunStatus !== null && FAILED_RUN_STATUSES.has(latestRunStatus)) displayState = 'shard_failed'
  else if (item.status === 'in_progress') displayState = 'in_progress'
  else displayState = 'pending'

  return { displayState, activeRunCount, hasFailedRuns, latestRunStatus, unresolvedDecisionCount }
}

export function createTodoManager({
  getStore,
  getActiveDshIds = () => new Set(),
  getStartingDshIds = () => new Set(),
  getSettlingDshIds = () => new Set(),
  getActiveAgyHandles = () => new Map(),
  getSlotBudget = null,
  now = () => Date.now(),
  sanitizeText = defaultSanitizeText,
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
} = {}) {
  const safeText = value => {
    if (typeof value !== 'string' || value === '') return value
    try {
      const redacted = sanitizeText(value)
      return typeof redacted === 'string' ? redacted : '[REDACTED]'
    } catch {
      return '[REDACTED]'
    }
  }

  const sessionIdOf = agent => {
    const id = agent?.session?.id ?? agent?.id ?? null
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
  }

  const resolveTodoCwd = agent => {
    const resolved = resolveWorkspaceCwd(agent, undefined)
    return resolved.ok ? resolved.cwd : process.cwd()
  }

  /**
   * Project stored subagent/agy records into per-todo run views. Shared by
   * `getSnapshot` and the write/dispatch gates so both see identical run
   * predicates (`blockedQuestionCount` / `writeSetViolation` / status).
   */
  const buildRunsByTodoId = (sessionId, subagents, agyRuns) => {
    const activeDshIds = getActiveDshIds() ?? new Set()
    const startingDshIds = getStartingDshIds() ?? new Set()
    const settlingDshIds = getSettlingDshIds() ?? new Set()
    const activeAgyMap = getActiveAgyHandles(sessionId) ?? new Map()
    const runsByTodoId = new Map()
    const pushRun = (todoId, run) => {
      let list = runsByTodoId.get(todoId)
      if (!list) {
        list = []
        runsByTodoId.set(todoId, list)
      }
      list.push(run)
    }

    for (const rec of (subagents ?? [])) {
      if (!rec || rec.status === 'aborted') continue
      if (typeof rec.todoId !== 'string' || rec.todoId.trim() === '') continue
      const todoId = rec.todoId.trim()
      let status = rec.status
      if (status === 'active') {
        if (activeDshIds.has(rec.childId) || settlingDshIds.has(rec.childId)) status = 'running'
        else if (startingDshIds.has(rec.childId)) status = 'starting'
        else status = 'interrupted'
      }
      const createdAt = Number.isFinite(rec.createdAt) ? rec.createdAt : null
      const endedAt = ACTIVE_RUN_STATUSES.has(status) || status === 'interrupted'
        ? null
        : (Number.isFinite(rec.updatedAt) ? rec.updatedAt : null)
      const errorCode = typeof rec.errorCode === 'string' && rec.errorCode !== ''
        ? safeText(rec.errorCode)
        : (typeof rec.stopReason === 'string' && rec.stopReason !== '' && rec.stopReason !== 'completed'
            ? safeText(rec.stopReason)
            : null)
      pushRun(todoId, {
        id: rec.childId,
        provider: 'dsh_subagent',
        role: rec.role ?? '',
        status,
        createdAt,
        endedAt,
        ...(errorCode ? { errorCode } : {}),
        ...(rec.writeSetViolation ? { writeSetViolation: rec.writeSetViolation } : {}),
      })
    }

    for (const rec of (agyRuns ?? [])) {
      if (!rec || rec.status === 'aborted') continue
      if (typeof rec.todoId !== 'string' || rec.todoId.trim() === '') continue
      const todoId = rec.todoId.trim()
      const live = activeAgyMap.get(rec.runId) ?? null
      let status = rec.status
      if (status === 'running') {
        status = live ? 'running' : 'interrupted'
      }
      const createdAt = Number.isFinite(rec.createdAt) ? rec.createdAt : null
      const endedAt = status === 'running' || status === 'interrupted'
        ? null
        : (Number.isFinite(rec.endedAt) ? rec.endedAt : null)
      const errorCode = typeof rec.errorCode === 'string' && rec.errorCode !== ''
        ? safeText(rec.errorCode)
        : (typeof rec.stopReason === 'string' && rec.stopReason !== '' ? safeText(rec.stopReason) : null)
      const blockedQuestionCount = Array.isArray(rec.blockedQuestions) ? rec.blockedQuestions.length : 0
      pushRun(todoId, {
        id: rec.runId,
        provider: 'agy',
        role: rec.role ?? '',
        status,
        ...(Number.isInteger(rec.round) && rec.round > 1 ? { round: rec.round } : {}),
        createdAt,
        endedAt,
        ...(live ? { elapsedSec: live.elapsedSec, toolCallCount: live.toolCallCount } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(blockedQuestionCount > 0 ? { blockedQuestionCount } : {}),
        ...(rec.verificationMissing === true ? { verificationMissing: true } : {}),
        ...(rec.writeSetViolation ? { writeSetViolation: rec.writeSetViolation } : {}),
      })
    }

    for (const list of runsByTodoId.values()) {
      list.sort((a, b) => {
        const diff = (a.createdAt ?? 0) - (b.createdAt ?? 0)
        if (diff !== 0) return diff
        return String(a.id).localeCompare(String(b.id))
      })
    }
    return runsByTodoId
  }

  const readSessionRuns = async sessionId => {
    const store = getStore()
    const [subagents, agyRuns] = await Promise.all([
      store.listSubagentsByParent(sessionId),
      store.listAgyRunsByParent(sessionId),
    ])
    return buildRunsByTodoId(sessionId, subagents, agyRuns)
  }

  const compactItemView = (item, { includeNote = false } = {}) => ({
    id: item.id,
    title: item.title,
    status: item.status,
    ...(includeNote && item.note ? { note: item.note } : {}),
    ...(Array.isArray(item.dependsOn) && item.dependsOn.length > 0 ? { dependsOn: item.dependsOn } : {}),
    ...(item.decision ? { decision: item.decision } : {}),
  })

  const formatToolResponse = async (sessionId, record, cwd, { op = 'get', idMap = null, changedIds = null } = {}) => {
    const items = Array.isArray(record?.items) ? record.items : []
    let slotBudget = null
    if (typeof getSlotBudget === 'function') {
      try { slotBudget = await getSlotBudget(sessionId) } catch { slotBudget = null }
    }
    const summary = summarizeItems(items)
    const parallelHint = computeParallelHint(items, cwd, slotBudget)
    const version = Number.isInteger(record?.version) ? record.version : 0
    const nextSeq = Number.isInteger(record?.nextSeq) ? record.nextSeq : 1
    const updatedAt = record?.updatedAt ?? null
    const changedItems = changedIds instanceof Set
      ? items.filter(item => changedIds.has(item.id))
      : null
    const payload = {
      sessionId,
      version,
      nextSeq,
      updatedAt,
      items,
      ...(idMap ? { idMap } : {}),
      ...(op === 'update' && changedItems ? { updated: changedItems.map(it => compactItemView(it, { includeNote: true })) } : {}),
      ...(op === 'add' && changedItems ? { added: changedItems.map(it => compactItemView(it)) } : {}),
      summary,
      parallelHint,
    }
    // Keep model-facing text compact on mutating ops so repeated updates never
    // echo the entire list + notes into context (op:"get" returns full items).
    const modelView = op === 'update' && changedItems
      ? {
          version,
          summary,
          updated: changedItems.map(it => compactItemView(it, { includeNote: true })),
          parallelHint,
        }
      : (op === 'add' && changedItems
          ? {
              version,
              summary,
              ...(idMap ? { idMap } : {}),
              added: changedItems.map(it => compactItemView(it)),
              parallelHint,
            }
          : (op === 'init'
              ? {
                  version,
                  summary,
                  ...(idMap ? { idMap } : {}),
                  items: items.map(it => compactItemView(it)),
                  parallelHint,
                }
              : payload))
    return {
      isError: false,
      value: payload,
      content: [{ type: 'text', text: JSON.stringify(modelView) }],
    }
  }

  const handleTodo = async (agent, args) => {
    const sessionId = sessionIdOf(agent)
    if (!sessionId) {
      return makeToolError('Cannot manage todos without a valid sessionId', 'MISSING_SESSION')
    }
    if (!isPlainObject(args) || typeof args.op !== 'string') {
      return makeToolError('easydev_todo requires op: "init" | "add" | "update" | "get"', 'INVALID_ARGS')
    }
    const store = getStore()
    const op = args.op
    const cwd = resolveTodoCwd(agent)

    if (op === 'get') {
      try {
        const record = await store.getTodoList(sessionId)
        return await formatToolResponse(sessionId, record, cwd)
      } catch (error) {
        return makeToolError(
          `读取任务清单失败：${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
    }

    // Models routinely emit the built-in todo shape (`todos`) instead of `items`; `items` stays canonical and wins when both are present.
    const pickItemsArg = () => (args.items !== undefined ? args.items : args.todos)
    // Name why the payload was rejected: key drift is the common cause and a bare required-count does not say so.
    const whyItemsRejected = () => {
      const value = pickItemsArg()
      if (value === undefined) {
        const keys = Object.keys(args).filter(key => key !== 'op')
        return `缺少 items（实际收到键：${keys.length > 0 ? keys.join('、') : '无'}）`
      }
      if (!Array.isArray(value)) return `items 必须是数组，实际为 ${value === null ? 'null' : typeof value}`
      if (value.length === 0) return 'items 为空数组'
      return `items 共 ${value.length} 条，超过上限 ${MAX_TODO_ITEMS}`
    }

    if (op === 'init') {
      const rawItems = pickItemsArg()
      if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_TODO_ITEMS) {
        return makeToolError(`init 需要 1..${MAX_TODO_ITEMS} 条任务 items：${whyItemsRejected()}`, 'INVALID_ARGS')
      }
      if (args.replace !== undefined && typeof args.replace !== 'boolean') {
        return makeToolError('init 的 replace 参数必须是布尔值', 'INVALID_ARGS')
      }
      const validated = []
      for (let i = 0; i < rawItems.length; i++) {
        const check = validateNewItem(rawItems[i], i, cwd)
        if (!check.ok) return makeToolError(check.reason, 'INVALID_ARGS')
        validated.push(check.item)
      }
      const allowReplace = args.replace === true
      try {
        const outcome = await store.mutateTodoList(sessionId, existing => {
          const prevItems = Array.isArray(existing?.items) ? existing.items : []
          const hasOpen = prevItems.some(item => NON_TERMINAL_TODO_STATUSES.has(item.status))
          if (hasOpen && !allowReplace) {
            return {
              write: false,
              result: makeToolError(
                '当前会话仍有未完成任务，默认拒绝覆盖；若确认重建清单请显式传 replace: true（重建不会重置任务 ID 序号）',
                'TODO_REPLACE_REQUIRED',
              ),
            }
          }
          const ts = now()
          // Never reset nextSeq on replace: historical runs keep unique todoId linkage.
          const startSeq = Number.isInteger(existing?.nextSeq) && existing.nextSeq >= 1 ? existing.nextSeq : 1
          const batch = allocateBatchItems(validated, startSeq, ts)
          if (!batch.ok) {
            return { write: false, result: makeToolError(batch.reason, 'INVALID_ARGS') }
          }
          const refCheck = validateDependsOnRefs(batch.items, batch.items, batch.canonicalToAlias)
          if (!refCheck.ok) {
            return { write: false, result: makeToolError(refCheck.reason, 'INVALID_ARGS') }
          }
          const version = (Number.isInteger(existing?.version) ? existing.version : 0) + 1
          const record = {
            sessionId,
            version,
            nextSeq: batch.nextSeq,
            createdAt: existing?.createdAt ?? ts,
            updatedAt: ts,
            items: batch.items,
          }
          return { write: true, record, result: { ok: true, record, idMap: batch.idMap } }
        })
        if (outcome && outcome.ok === true && outcome.record) {
          return await formatToolResponse(sessionId, outcome.record, cwd, { op: 'init', idMap: outcome.idMap })
        }
        return outcome
      } catch (error) {
        return makeToolError(
          `初始化任务清单失败：${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
    }

    if (op === 'add') {
      const candidateItems = pickItemsArg()
      const rawItems = Array.isArray(candidateItems)
        ? candidateItems
        : (args.title !== undefined
            ? [{ title: args.title, status: args.status, note: args.note, writeSet: args.writeSet, dependsOn: args.dependsOn }]
            : null)
      if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_TODO_ITEMS) {
        return makeToolError(
          `add 需要非空 items 数组（或单条 title），最多 ${MAX_TODO_ITEMS} 条：${whyItemsRejected()}`,
          'INVALID_ARGS',
        )
      }
      const validated = []
      for (let i = 0; i < rawItems.length; i++) {
        const check = validateNewItem(rawItems[i], i, cwd)
        if (!check.ok) return makeToolError(check.reason, 'INVALID_ARGS')
        validated.push(check.item)
      }
      try {
        const outcome = await store.mutateTodoList(sessionId, existing => {
          const prevItems = Array.isArray(existing?.items) ? existing.items : []
          if (prevItems.length + validated.length > MAX_TODO_ITEMS) {
            return {
              write: false,
              result: makeToolError(`任务总数超过上限（${MAX_TODO_ITEMS} 条）`, 'TODO_LIMIT_EXCEEDED'),
            }
          }
          const ts = now()
          const startSeq = Number.isInteger(existing?.nextSeq) && existing.nextSeq >= 1 ? existing.nextSeq : 1
          const batch = allocateBatchItems(validated, startSeq, ts)
          if (!batch.ok) {
            return { write: false, result: makeToolError(batch.reason, 'INVALID_ARGS') }
          }
          const added = batch.items
          const nextItems = [...prevItems, ...added]
          const refCheck = validateDependsOnRefs(nextItems, added, batch.canonicalToAlias)
          if (!refCheck.ok) {
            return { write: false, result: makeToolError(refCheck.reason, 'INVALID_ARGS') }
          }
          const version = (Number.isInteger(existing?.version) ? existing.version : 0) + 1
          const record = {
            sessionId,
            version,
            nextSeq: batch.nextSeq,
            createdAt: existing?.createdAt ?? ts,
            updatedAt: ts,
            items: nextItems,
          }
          return { write: true, record, result: { ok: true, record, idMap: batch.idMap, changedIds: new Set(added.map(it => it.id)) } }
        })
        if (outcome && outcome.ok === true && outcome.record) {
          return await formatToolResponse(sessionId, outcome.record, cwd, { op: 'add', idMap: outcome.idMap, changedIds: outcome.changedIds })
        }
        return outcome
      } catch (error) {
        return makeToolError(
          `追加任务失败：${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
    }

    if (op === 'update') {
      const rawUpdates = Array.isArray(args.updates)
        ? args.updates
        : (args.id !== undefined
            ? [{ id: args.id, status: args.status, title: args.title, note: args.note, writeSet: args.writeSet, dependsOn: args.dependsOn, decision: args.decision }]
            : null)
      if (!Array.isArray(rawUpdates) || rawUpdates.length === 0 || rawUpdates.length > MAX_TODO_ITEMS) {
        return makeToolError('update 需要非空 updates 数组（或单条 id + 更新字段）', 'INVALID_ARGS')
      }
      const normalized = []
      const seenIds = new Set()
      for (let i = 0; i < rawUpdates.length; i++) {
        const entry = rawUpdates[i]
        if (!isPlainObject(entry)) return makeToolError(`updates[${i}] 必须是对象`, 'INVALID_ARGS')
        const idRes = normalizeTodoId(entry.id)
        if (!idRes.ok || !idRes.todoId) {
          return makeToolError(`updates[${i}]: id 无效`, 'INVALID_ARGS')
        }
        if (seenIds.has(idRes.todoId)) {
          return makeToolError(`updates 中存在重复 id: ${idRes.todoId}`, 'INVALID_ARGS')
        }
        seenIds.add(idRes.todoId)
        const patch = { id: idRes.todoId }
        let hasChange = false
        if (entry.status !== undefined) {
          const st = normalizeStatus(entry.status)
          if (!st.ok) return makeToolError(`updates[${i}]: ${st.reason}`, 'INVALID_ARGS')
          patch.status = st.value
          hasChange = true
        }
        if (entry.title !== undefined) {
          const ti = normalizeTitle(entry.title)
          if (!ti.ok) return makeToolError(`updates[${i}]: ${ti.reason}`, 'INVALID_ARGS')
          patch.title = ti.value
          hasChange = true
        }
        if (entry.note !== undefined) {
          const no = normalizeNote(entry.note)
          if (!no.ok) return makeToolError(`updates[${i}]: ${no.reason}`, 'INVALID_ARGS')
          patch.note = no.value
          patch.hasNote = true
          hasChange = true
        }
        if (entry.writeSet !== undefined) {
          const ws = normalizeTodoWriteSet(entry.writeSet, cwd)
          if (!ws.ok) return makeToolError(`updates[${i}]: ${ws.reason}`, 'INVALID_ARGS')
          patch.writeSet = ws.value
          patch.hasWriteSet = true
          hasChange = true
        }
        if (entry.dependsOn !== undefined) {
          const dep = normalizeDependsOn(entry.dependsOn)
          if (!dep.ok) return makeToolError(`updates[${i}]: ${dep.reason}`, 'INVALID_ARGS')
          if (Array.isArray(dep.value) && dep.value.includes(idRes.todoId)) {
            return makeToolError(`updates[${i}] (${idRes.todoId}): dependsOn 不能包含自身`, 'INVALID_ARGS')
          }
          patch.dependsOn = dep.value
          patch.hasDependsOn = true
          hasChange = true
        }
        if (entry.decision !== undefined) {
          const decision = normalizeDecision(entry.decision, safeText)
          if (!decision.ok) return makeToolError(`updates[${i}]: ${decision.reason}`, 'INVALID_ARGS')
          patch.decision = decision.value
          hasChange = true
        }
        if (!hasChange) {
          return makeToolError(`updates[${i}] (${idRes.todoId}) 至少需要 status / title / note / writeSet / dependsOn / decision 之一`, 'INVALID_ARGS')
        }
        normalized.push(patch)
      }
      const gatePatches = normalized.filter(patch => patch.status === 'done' || patch.decision)
      let runsByTodoId = null
      if (gatePatches.length > 0) {
        try {
          runsByTodoId = await readSessionRuns(sessionId)
        } catch (error) {
          return makeToolError(
            `读取会话运行记录失败：${error instanceof Error ? error.message : String(error)}`,
            'STORAGE_ERROR',
          )
        }
      }
      try {
        const outcome = await store.mutateTodoList(sessionId, existing => {
          if (!existing || !Array.isArray(existing.items) || existing.items.length === 0) {
            return {
              write: false,
              result: makeToolError('当前会话尚未初始化任务清单，请先调用 init 或 add', 'TODO_NOT_FOUND'),
            }
          }
          const byId = new Map(existing.items.map(item => [item.id, item]))
          for (const patch of normalized) {
            if (!byId.has(patch.id)) {
              return {
                write: false,
                result: makeToolError(`未找到任务 id: ${patch.id}`, 'TODO_ITEM_NOT_FOUND'),
              }
            }
          }
          for (const patch of gatePatches) {
            if (patch.status !== 'done' || patch.decision) continue
            const item = byId.get(patch.id)
            const runs = runsByTodoId.get(patch.id) ?? []
            const effectiveItem = { ...item, status: patch.status }
            if (getUnresolvedDecisionRun(effectiveItem, runs)) {
              return {
                write: false,
                result: makeToolError(
                  `任务 ${patch.id} 存在未裁决的 blockedQuestions，不能标记 done；请先用 easydev_todo(op:"update", decision:"user|parent|default: <摘要>") 留痕裁决，或先 send_message 续聊收敛。`,
                  'UNRESOLVED_DECISIONS',
                ),
              }
            }
            if (getUnresolvedWriteSetViolationRuns(effectiveItem, runs).length > 0) {
              return {
                write: false,
                result: makeToolError(
                  `任务 ${patch.id} 存在未核销的写集越界（writeSetViolation），不能标记 done；请核对 git diff 并回滚/确认后用 easydev_todo(op:"update", decision:"parent: <摘要>") 核销。`,
                  'WRITESET_VIOLATION',
                ),
              }
            }
          }
          const ts = now()
          const patchMap = new Map(normalized.map(p => [p.id, p]))
          const nextItems = existing.items.map(item => {
            const patch = patchMap.get(item.id)
            if (!patch) return item
            const next = {
              ...item,
              ...(patch.status !== undefined ? { status: patch.status } : {}),
              ...(patch.title !== undefined ? { title: patch.title } : {}),
              updatedAt: ts,
            }
            if (patch.hasNote) {
              if (patch.note) next.note = patch.note
              else delete next.note
            }
            if (patch.hasWriteSet) {
              if (patch.writeSet) next.writeSet = patch.writeSet
              else delete next.writeSet
            }
            if (patch.hasDependsOn) {
              if (patch.dependsOn) next.dependsOn = patch.dependsOn
              else delete next.dependsOn
            }
            if (patch.decision) {
              const runs = runsByTodoId.get(item.id) ?? []
              const latestRun = runs.length > 0 ? runs[runs.length - 1] : null
              const unresolvedRun = getUnresolvedDecisionRun(item, runs)
              const violationRuns = getUnresolvedWriteSetViolationRuns(item, runs)
              const runId = unresolvedRun?.id
                ?? (violationRuns.length > 0 ? violationRuns[violationRuns.length - 1].id : null)
                ?? latestRun?.id
                ?? null
              next.decision = {
                runId,
                source: patch.decision.source,
                summary: patch.decision.summary,
                resolvedAt: ts,
              }
            }
            return next
          })
          const refCheck = validateDependsOnRefs(nextItems, nextItems.filter(item => patchMap.has(item.id)))
          if (!refCheck.ok) {
            return { write: false, result: makeToolError(refCheck.reason, 'INVALID_ARGS') }
          }
          const version = (Number.isInteger(existing.version) ? existing.version : 0) + 1
          const record = {
            ...existing,
            version,
            updatedAt: ts,
            items: nextItems,
          }
          return { write: true, record, result: { ok: true, record, changedIds: new Set(normalized.map(p => p.id)) } }
        })
        if (outcome && outcome.ok === true && outcome.record) {
          return await formatToolResponse(sessionId, outcome.record, cwd, { op: 'update', changedIds: outcome.changedIds })
        }
        return outcome
      } catch (error) {
        return makeToolError(
          `更新任务失败：${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
    }

    return makeToolError(`未知 op: ${String(op)}（支持 init / add / update / get）`, 'INVALID_ARGS')
  }

  /**
   * Read-time join for the `/easydev` `todo/get` RPC. Reads storage records
   * directly (`listSubagentsByParent` + `listAgyRunsByParent`), filters out
   * `aborted` runs, cross-checks live handles for in-flight runs, and redacts
   * user/model-authored titles and notes.
   */
  const getSnapshot = async (sessionId) => {
    const store = getStore()
    const [todoRecord, subagents, agyRuns] = await Promise.all([
      store.getTodoList(sessionId),
      store.listSubagentsByParent(sessionId),
      store.listAgyRunsByParent(sessionId),
    ])

    const nowMs = now()
    const runsByTodoId = buildRunsByTodoId(sessionId, subagents, agyRuns)

    const rawItems = Array.isArray(todoRecord?.items) ? todoRecord.items : []
    const items = rawItems.map(item => {
      const runs = runsByTodoId.get(item.id) ?? []
      const { displayState, activeRunCount, hasFailedRuns, latestRunStatus, unresolvedDecisionCount } = deriveDisplayState(item, runs)
      const refTime = Number.isFinite(item.updatedAt) ? item.updatedAt : (todoRecord?.updatedAt ?? nowMs)
      const stale = item.status === 'in_progress'
        && activeRunCount === 0
        && (nowMs - refTime) >= staleThresholdMs
      const unlinkedInProgress = item.status === 'in_progress'
        && activeRunCount === 0
        && runs.length === 0
      const hasWriteSetViolation = getUnresolvedWriteSetViolationRuns(item, runs).length > 0
      return {
        id: item.id,
        title: safeText(item.title ?? ''),
        status: item.status,
        ...(typeof item.note === 'string' && item.note !== '' ? { note: safeText(item.note) } : {}),
        ...(Array.isArray(item.writeSet) && item.writeSet.length > 0 ? { writeSet: item.writeSet } : {}),
        ...(Array.isArray(item.dependsOn) && item.dependsOn.length > 0 ? { dependsOn: item.dependsOn } : {}),
        ...(item.decision ? { decision: item.decision } : {}),
        createdAt: item.createdAt ?? null,
        updatedAt: item.updatedAt ?? null,
        displayState,
        activeRunCount,
        hasFailedRuns,
        hasWriteSetViolation,
        latestRunStatus,
        unresolvedDecisionCount,
        stale,
        unlinkedInProgress,
        runs,
      }
    })

    const summary = {
      ...summarizeItems(rawItems),
      activeRuns: items.reduce((acc, item) => acc + item.activeRunCount, 0),
      failedItems: items.filter(item => item.hasFailedRuns).length,
    }

    return {
      sessionId,
      version: Number.isInteger(todoRecord?.version) ? todoRecord.version : 0,
      nextSeq: Number.isInteger(todoRecord?.nextSeq) ? todoRecord.nextSeq : 1,
      updatedAt: todoRecord?.updatedAt ?? null,
      items,
      summary,
    }
  }

  /**
   * Auto-advance a `pending` todo item to `in_progress` when a delegated shard
   * referencing its `todoId` is successfully dispatched. Dispatch only ever
   * advances `pending → in_progress`. Normal settlement of a whitelisted
   * non-review role (`AUTO_DONE_RUN_ROLES`) is auto-written to `done` by
   * `autoCompleteSettled` as soon as the terminal run record is persisted;
   * `wait_agent` wrap-up still calls it as an idempotent fallback, while
   * `review` stays `awaiting_review` for the main agent's explicit acceptance.
   */
  const markInProgressIfPending = async (sessionId, todoId) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return false
    if (typeof todoId !== 'string' || todoId.trim() === '') return false
    const targetId = todoId.trim()
    const store = getStore()
    const outcome = await store.mutateTodoList(sessionId.trim(), existing => {
      if (!existing || !Array.isArray(existing.items)) return { write: false, result: false }
      const idx = existing.items.findIndex(item => item.id === targetId)
      if (idx < 0 || existing.items[idx].status !== 'pending') return { write: false, result: false }
      const ts = now()
      const nextItems = existing.items.map((item, i) => (
        i === idx ? { ...item, status: 'in_progress', updatedAt: ts } : item
      ))
      const version = (Number.isInteger(existing.version) ? existing.version : 0) + 1
      return { write: true, record: { ...existing, version, updatedAt: ts, items: nextItems }, result: true }
    })
    return outcome === true
  }

  /**
   * Shared auto-complete predicate for one `in_progress` item joined with its
   * projected runs: it must project `displayState === 'awaiting_review'` (no
   * active run, no unresolved `blockedQuestions`, latest run `completed`) and
   * carry neither `hasFailedRuns` (an uncovered parallel shard failure) nor an
   * unresolved `writeSetViolation` (`deriveDisplayState` ignores the latter),
   * and its latest run role must be in `AUTO_DONE_RUN_ROLES`. Used by both the
   * lock-free pre-check and the locked re-check so the two can never drift.
   */
  const isAutoCompleteCandidate = (item, runs) => {
    if (item?.status !== 'in_progress') return false
    const { displayState, hasFailedRuns } = deriveDisplayState(item, runs)
    if (displayState !== 'awaiting_review' || hasFailedRuns) return false
    if (getUnresolvedWriteSetViolationRuns(item, runs).length > 0) return false
    const latestRun = runs.length > 0 ? runs[runs.length - 1] : null
    if (latestRun?.verificationMissing === true) return false
    return Boolean(latestRun)
      && latestRun.status === 'completed'
      && AUTO_DONE_RUN_ROLES.includes(latestRun.role)
  }

  /**
   * Batch-complete `in_progress` todo items whose latest settled run completed
   * under a whitelisted non-review role (`AUTO_DONE_RUN_ROLES`). A candidate
   * must satisfy `isAutoCompleteCandidate`. The lock-free `getSnapshot` pass is
   * only a cheap pre-check: inside the single `mutateTodoList` lock the
   * candidates are re-evaluated against freshly read run records, because run
   * reservations (`reserveSubagent` / `reserveAgyRun` / `onSubagentStart`) do
   * not take the `todo-<sid>` lock and a newly dispatched shard on the same
   * `todoId` must keep the item open. Zero candidates writes nothing (version
   * unchanged); a batch is persisted in a single mutate with `version + 1`,
   * preserving every unrelated item field. Returns the todoIds actually
   * written to `done`.
   */
  const autoCompleteSettled = async (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return []
    const sid = sessionId.trim()
    const snap = await getSnapshot(sid)
    const candidateIds = new Set()
    for (const item of (snap?.items ?? [])) {
      if (!isAutoCompleteCandidate(item, Array.isArray(item.runs) ? item.runs : [])) continue
      candidateIds.add(item.id)
    }
    if (candidateIds.size === 0) return []
    const store = getStore()
    const completed = await store.mutateTodoList(sid, async existing => {
      if (!existing || !Array.isArray(existing.items)) return { write: false, result: [] }
      const runsByTodoId = await readSessionRuns(sid)
      const ts = now()
      const doneIds = []
      const nextItems = existing.items.map(item => {
        if (!candidateIds.has(item.id)) return item
        if (!isAutoCompleteCandidate(item, runsByTodoId.get(item.id) ?? [])) return item
        doneIds.push(item.id)
        return { ...item, status: 'done', updatedAt: ts }
      })
      if (doneIds.length === 0) return { write: false, result: [] }
      const version = (Number.isInteger(existing.version) ? existing.version : 0) + 1
      return { write: true, record: { ...existing, version, updatedAt: ts, items: nextItems }, result: doneIds }
    })
    return Array.isArray(completed) ? completed : []
  }

  /**
   * Build a concise 1-line sync reminder for the main agent when open todo
   * items remain after a delegated shard settles. Returns `null` when the
   * session has no todo list or every item is already terminal.
   */
  const getSyncReminder = async (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
    const snap = await getSnapshot(sessionId.trim())
    if (!snap || !Array.isArray(snap.items) || snap.items.length === 0) return null
    const open = snap.items.filter(item => NON_TERMINAL_TODO_STATUSES.has(item.status))
    if (open.length === 0) return null
    const needsDecision = []
    const awaitingReview = []
    const writeSetViolations = []
    const shardFailed = []
    const unlinkedInProgress = []
    const staleItems = []
    const otherOpen = []
    for (const item of open) {
      if (item.displayState === 'needs_decision') needsDecision.push(item.id)
      else if (item.hasWriteSetViolation) writeSetViolations.push(item.id)
      else if (item.displayState === 'awaiting_review') awaitingReview.push(item.id)
      else if (item.displayState === 'shard_failed') shardFailed.push(item.id)
      else if (item.unlinkedInProgress) unlinkedInProgress.push(item.id)
      else if (item.stale) staleItems.push(item.id)
      else otherOpen.push(item.id)
    }
    const parts = []
    if (needsDecision.length > 0) parts.push(`待决策：${needsDecision.join(', ')}`)
    if (awaitingReview.length > 0) parts.push(`待验收：${awaitingReview.join(', ')}`)
    if (writeSetViolations.length > 0) parts.push(`写集越界：${writeSetViolations.join(', ')}`)
    if (shardFailed.length > 0) parts.push(`分片失败：${shardFailed.join(', ')}`)
    if (unlinkedInProgress.length > 0) parts.push(`进行中无分片：${unlinkedInProgress.join(', ')}`)
    if (staleItems.length > 0) parts.push(`可能未同步：${staleItems.join(', ')}`)
    if (otherOpen.length > 0) parts.push(`未完成：${otherOpen.join(', ')}`)
    return `[easydev_todo] 尚有 ${open.length}/${snap.items.length} 项未关闭（${parts.join('；')}）。验收通过或状态变化后请及时调用 easydev_todo(op:"update") 同步，交付前清零已完成项。`
  }

  /**
   * Dispatch-time gate (B1/B2/G1/G2/G3) for any `delegate_*` call. Requires an
   * existing todoId for `dev`/`review` while open items remain, rejects unknown
   * ids for those roles, requires non-empty `dependsOn` for review(stage:"dev"),
   * and validates upstream/own unresolved decisions and writeSet violations.
   * Reads the session todo list at most once (a pre-read record can be reused
   * via `options.todoRecord` to merge with dev writeSet inheritance).
   * Returns `{ ok: true }` or `{ ok: false, code, reason }`.
   */
  const checkDispatchGates = async (sessionId, todoId, role, options = {}) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return { ok: true }
    const targetId = typeof todoId === 'string' && todoId !== '' ? todoId : null
    const requiresTodoId = TODO_ID_REQUIRED_ROLES.has(role)
    if (targetId === null && !requiresTodoId) return { ok: true }
    const store = getStore()
    let todoRecord = options?.todoRecord
    if (todoRecord === undefined) {
      try {
        todoRecord = await store.getTodoList(sessionId)
      } catch (error) {
        return {
          ok: false,
          code: 'STORAGE_ERROR',
          reason: `读取任务清单失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
    const items = Array.isArray(todoRecord?.items) ? todoRecord.items : []
    if (items.length === 0) return { ok: true }
    if (targetId === null) {
      const open = items.filter(item => NON_TERMINAL_TODO_STATUSES.has(item.status))
      if (open.length === 0) return { ok: true }
      const roleLabel = role === 'review' ? 'delegate_review(stage:"dev")' : 'delegate_dev'
      const openSample = open.slice(0, 5).map(item => item.id).join(', ')
      return {
        ok: false,
        code: 'TODO_ID_REQUIRED',
        reason: `当前会话任务清单仍有未完成项，派发 ${roleLabel} 时必须显式传入 todoId；请先调用 easydev_todo(op:"get") 查看未关闭项 ID（如 ${openSample}），或用 easydev_todo(op:"add") 新增对应项后重传 todoId。`,
      }
    }
    const itemsById = new Map(items.map(item => [item.id, item]))
    const item = itemsById.get(targetId)
    if (!item) {
      if (!requiresTodoId) return { ok: true }
      const roleLabel = role === 'review' ? 'delegate_review(stage:"dev")' : 'delegate_dev'
      return {
        ok: false,
        code: 'TODO_ITEM_NOT_FOUND',
        reason: `未找到任务 todoId "${targetId}"：派发 ${roleLabel} 传入的 todoId 必须属于当前会话任务清单；请先调用 easydev_todo(op:"get") 核对有效 ID，或用 easydev_todo(op:"add") 新增对应项后再派发。`,
      }
    }
    const deps = Array.isArray(item.dependsOn) ? item.dependsOn : []
    if (role === 'review' && deps.length === 0) {
      return {
        ok: false,
        code: 'REVIEW_DEPENDS_ON_REQUIRED',
        reason: `任务 ${targetId} 未声明前置依赖（dependsOn），不能直接派发 delegate_review(stage:"dev")；请先调用 easydev_todo(op:"update", id:"${targetId}", dependsOn:["<前置开发项ID>"]) 声明其上游开发/收尾项后再派发。`,
      }
    }

    let runsByTodoId
    try {
      runsByTodoId = await readSessionRuns(sessionId)
    } catch (error) {
      return {
        ok: false,
        code: 'STORAGE_ERROR',
        reason: `读取会话运行记录失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }

    const unsatisfied = []
    for (const depId of deps) {
      const dep = itemsById.get(depId)
      const depRuns = runsByTodoId.get(depId) ?? []
      if (dep && getUnresolvedDecisionRun(dep, depRuns)) {
        return {
          ok: false,
          code: 'UNRESOLVED_DECISIONS',
          reason: `前置任务 ${depId} 存在未裁决的 blockedQuestions；请先用 easydev_todo(op:"update", id:"${depId}", decision:"parent: <摘要>") 留痕裁决后再派发。`,
        }
      }
      if (dep && getUnresolvedWriteSetViolationRuns(dep, depRuns).length > 0) {
        return {
          ok: false,
          code: 'WRITESET_VIOLATION',
          reason: `前置任务 ${depId} 存在未核销的写集越界（writeSetViolation）；请核对 git diff 并用 easydev_todo(op:"update", id:"${depId}", decision:"parent: <摘要>") 核销后再派发。`,
        }
      }
      if (!dep || (dep.status !== 'done' && dep.status !== 'skipped')) {
        unsatisfied.push(`${depId}(${dep ? dep.status : 'missing'})`)
      }
    }
    if (unsatisfied.length > 0) {
      return {
        ok: false,
        code: 'DEPENDENCY_NOT_SATISFIED',
        reason: `前置依赖未满足：${unsatisfied.join(', ')}（需为 done 或 skipped）；请先完成前置任务或将其标为 skipped 后再派发。`,
      }
    }

    const itemRuns = runsByTodoId.get(targetId) ?? []
    const unresolvedRun = getUnresolvedDecisionRun(item, itemRuns)
    if (unresolvedRun && role !== unresolvedRun.role) {
      return {
        ok: false,
        code: 'UNRESOLVED_DECISIONS',
        reason: `任务 ${targetId} 存在未裁决的 blockedQuestions（角色 ${String(unresolvedRun.role)}），跨角色推进前需先留痕裁决。`,
      }
    }
    if (role === 'review' && getUnresolvedWriteSetViolationRuns(item, itemRuns).length > 0) {
      return {
        ok: false,
        code: 'WRITESET_VIOLATION',
        reason: `任务 ${targetId} 存在未核销的写集越界（writeSetViolation），阻断同 todoId 的代码审查；请先核对并核销。`,
      }
    }
    return { ok: true }
  }

  const getMissedParallelReady = async (sessionId, { activeDevShards = [], cwd = '' } = {}) => {
    const empty = { count: 0, readyIds: [] }
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return empty
    const sid = sessionId.trim()
    if (!Array.isArray(activeDevShards) || activeDevShards.length !== 1) return empty
    const activeDev = activeDevShards[0]
    if (!Array.isArray(activeDev?.writeSet) || activeDev.writeSet.length === 0) return empty
    if (typeof getSlotBudget !== 'function') return empty
    let slotBudget = null
    try { slotBudget = await getSlotBudget(sid) } catch { slotBudget = null }
    const { remainingSlots } = computeRemainingSlots(slotBudget)
    if (remainingSlots === null || remainingSlots < 1) return empty
    let record = null
    try { record = await getStore().getTodoList(sid) } catch { return empty }
    const items = Array.isArray(record?.items) ? record.items : []
    if (items.length === 0) return empty
    const scopedReady = getReadyPendingItems(items)
      .filter(it => Array.isArray(it.writeSet) && it.writeSet.length > 0)
    if (scopedReady.length === 0) return empty
    const effectiveCwd = cwd || activeDev.cwd || ''
    const selected = [...activeDevShards]
    const readyIds = []
    for (const item of scopedReady) {
      if (readyIds.length >= remainingSlots) break
      const conflicts = findWriteSetConflicts(item.writeSet, effectiveCwd, selected)
      if (conflicts.length === 0) {
        selected.push({ id: item.id, writeSet: item.writeSet, cwd: effectiveCwd })
        readyIds.push(item.id)
      }
    }
    return { count: readyIds.length, readyIds }
  }

  return {
    handleTodo,
    getSnapshot,
    markInProgressIfPending,
    autoCompleteSettled,
    getSyncReminder,
    checkDispatchGates,
    getMissedParallelReady,
  }
}
