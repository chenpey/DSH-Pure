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
import { TODO_ID_RE, makeJsonToolResult, makeToolError, normalizeTodoId } from './delegation-boundary.js'
import { isPlainObject } from './shared.js'

export { TODO_ID_RE, normalizeTodoId }
export const TODO_STATUSES = Object.freeze(['pending', 'in_progress', 'blocked', 'done', 'skipped'])
export const TODO_STATUS_SET = Object.freeze(new Set(TODO_STATUSES))
export const NON_TERMINAL_TODO_STATUSES = Object.freeze(new Set(['pending', 'in_progress', 'blocked']))
export const MAX_TODO_ITEMS = 50
export const MAX_TODO_TITLE_CHARS = 240
export const MAX_TODO_NOTE_CHARS = 500
export const DEFAULT_STALE_THRESHOLD_MS = 10 * 60 * 1000

const FAILED_RUN_STATUSES = new Set(['failed', 'timed_out', 'interrupted'])
const ACTIVE_RUN_STATUSES = new Set(['running', 'starting'])
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu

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

function validateNewItem(raw, index) {
  if (!isPlainObject(raw)) return { ok: false, reason: `items[${index}] 必须是对象` }
  const title = normalizeTitle(raw.title)
  if (!title.ok) return { ok: false, reason: `items[${index}]: ${title.reason}` }
  const status = normalizeStatus(raw.status, 'pending')
  if (!status.ok) return { ok: false, reason: `items[${index}]: ${status.reason}` }
  const note = normalizeNote(raw.note)
  if (!note.ok) return { ok: false, reason: `items[${index}]: ${note.reason}` }
  return { ok: true, item: { title: title.value, status: status.value, note: note.value } }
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

function deriveDisplayState(item, runs) {
  const activeRunCount = runs.filter(r => ACTIVE_RUN_STATUSES.has(r.status)).length
  const hasFailedRuns = runs.some(r => FAILED_RUN_STATUSES.has(r.status))
  const latestRun = runs.length > 0 ? runs[runs.length - 1] : null
  const latestRunStatus = latestRun ? latestRun.status : null

  let displayState
  if (item.status === 'done') displayState = 'done'
  else if (item.status === 'skipped') displayState = 'skipped'
  else if (item.status === 'blocked') displayState = 'blocked'
  else if (activeRunCount > 0) displayState = 'running'
  else if (latestRunStatus === 'completed') displayState = 'awaiting_review'
  else if (latestRunStatus !== null && FAILED_RUN_STATUSES.has(latestRunStatus)) displayState = 'shard_failed'
  else if (item.status === 'in_progress') displayState = 'in_progress'
  else displayState = 'pending'

  return { displayState, activeRunCount, hasFailedRuns, latestRunStatus }
}

export function createTodoManager({
  getStore,
  getActiveDshIds = () => new Set(),
  getStartingDshIds = () => new Set(),
  getActiveAgyHandles = () => new Map(),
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

  const formatToolResponse = (sessionId, record) => {
    const items = Array.isArray(record?.items) ? record.items : []
    return makeJsonToolResult({
      sessionId,
      version: Number.isInteger(record?.version) ? record.version : 0,
      nextSeq: Number.isInteger(record?.nextSeq) ? record.nextSeq : 1,
      updatedAt: record?.updatedAt ?? null,
      items,
      summary: summarizeItems(items),
    })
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

    if (op === 'get') {
      try {
        const record = await store.getTodoList(sessionId)
        return formatToolResponse(sessionId, record)
      } catch (error) {
        return makeToolError(
          `读取任务清单失败：${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
    }

    if (op === 'init') {
      if (!Array.isArray(args.items) || args.items.length === 0 || args.items.length > MAX_TODO_ITEMS) {
        return makeToolError(`init 需要 1..${MAX_TODO_ITEMS} 条任务 items`, 'INVALID_ARGS')
      }
      if (args.replace !== undefined && typeof args.replace !== 'boolean') {
        return makeToolError('init 的 replace 参数必须是布尔值', 'INVALID_ARGS')
      }
      const validated = []
      for (let i = 0; i < args.items.length; i++) {
        const check = validateNewItem(args.items[i], i)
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
          let nextSeq = Number.isInteger(existing?.nextSeq) && existing.nextSeq >= 1 ? existing.nextSeq : 1
          const items = validated.map(entry => ({
            id: `t${nextSeq++}`,
            title: entry.title,
            status: entry.status,
            ...(entry.note ? { note: entry.note } : {}),
            createdAt: ts,
            updatedAt: ts,
          }))
          const version = (Number.isInteger(existing?.version) ? existing.version : 0) + 1
          const record = {
            sessionId,
            version,
            nextSeq,
            createdAt: existing?.createdAt ?? ts,
            updatedAt: ts,
            items,
          }
          return { write: true, record, result: formatToolResponse(sessionId, record) }
        })
        return outcome
      } catch (error) {
        return makeToolError(
          `初始化任务清单失败：${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
    }

    if (op === 'add') {
      const rawItems = Array.isArray(args.items)
        ? args.items
        : (args.title !== undefined ? [{ title: args.title, status: args.status, note: args.note }] : null)
      if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_TODO_ITEMS) {
        return makeToolError(`add 需要非空 items 数组（或单条 title），最多 ${MAX_TODO_ITEMS} 条`, 'INVALID_ARGS')
      }
      const validated = []
      for (let i = 0; i < rawItems.length; i++) {
        const check = validateNewItem(rawItems[i], i)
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
          let nextSeq = Number.isInteger(existing?.nextSeq) && existing.nextSeq >= 1 ? existing.nextSeq : 1
          const added = validated.map(entry => ({
            id: `t${nextSeq++}`,
            title: entry.title,
            status: entry.status,
            ...(entry.note ? { note: entry.note } : {}),
            createdAt: ts,
            updatedAt: ts,
          }))
          const version = (Number.isInteger(existing?.version) ? existing.version : 0) + 1
          const record = {
            sessionId,
            version,
            nextSeq,
            createdAt: existing?.createdAt ?? ts,
            updatedAt: ts,
            items: [...prevItems, ...added],
          }
          return { write: true, record, result: formatToolResponse(sessionId, record) }
        })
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
        : (args.id !== undefined ? [{ id: args.id, status: args.status, title: args.title, note: args.note }] : null)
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
        if (!hasChange) {
          return makeToolError(`updates[${i}] (${idRes.todoId}) 至少需要 status / title / note 之一`, 'INVALID_ARGS')
        }
        normalized.push(patch)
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
            return next
          })
          const version = (Number.isInteger(existing.version) ? existing.version : 0) + 1
          const record = {
            ...existing,
            version,
            updatedAt: ts,
            items: nextItems,
          }
          return { write: true, record, result: formatToolResponse(sessionId, record) }
        })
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

    const activeDshIds = getActiveDshIds() ?? new Set()
    const startingDshIds = getStartingDshIds() ?? new Set()
    const activeAgyMap = getActiveAgyHandles(sessionId) ?? new Map()
    const nowMs = now()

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
        if (activeDshIds.has(rec.childId)) status = 'running'
        else if (startingDshIds.has(rec.childId)) status = 'starting'
        else status = 'interrupted'
      }
      const createdAt = Number.isFinite(rec.createdAt) ? rec.createdAt : null
      const endedAt = ACTIVE_RUN_STATUSES.has(status) || status === 'interrupted'
        ? null
        : (Number.isFinite(rec.updatedAt) ? rec.updatedAt : null)
      const errorCode = typeof rec.stopReason === 'string' && rec.stopReason !== '' && rec.stopReason !== 'completed'
        ? safeText(rec.stopReason)
        : null
      pushRun(todoId, {
        id: rec.childId,
        provider: 'dsh_subagent',
        role: rec.role ?? '',
        status,
        createdAt,
        endedAt,
        ...(errorCode ? { errorCode } : {}),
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
      })
    }

    for (const list of runsByTodoId.values()) {
      list.sort((a, b) => {
        const diff = (a.createdAt ?? 0) - (b.createdAt ?? 0)
        if (diff !== 0) return diff
        return String(a.id).localeCompare(String(b.id))
      })
    }

    const rawItems = Array.isArray(todoRecord?.items) ? todoRecord.items : []
    const items = rawItems.map(item => {
      const runs = runsByTodoId.get(item.id) ?? []
      const { displayState, activeRunCount, hasFailedRuns, latestRunStatus } = deriveDisplayState(item, runs)
      const refTime = Number.isFinite(item.updatedAt) ? item.updatedAt : (todoRecord?.updatedAt ?? nowMs)
      const stale = item.status === 'in_progress'
        && activeRunCount === 0
        && (nowMs - refTime) >= staleThresholdMs
      return {
        id: item.id,
        title: safeText(item.title ?? ''),
        status: item.status,
        ...(typeof item.note === 'string' && item.note !== '' ? { note: safeText(item.note) } : {}),
        createdAt: item.createdAt ?? null,
        updatedAt: item.updatedAt ?? null,
        displayState,
        activeRunCount,
        hasFailedRuns,
        latestRunStatus,
        stale,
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

  return {
    handleTodo,
    getSnapshot,
  }
}
