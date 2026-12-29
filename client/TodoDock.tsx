/**
 * EasyDev composer-dock Todo panel (`client/TodoDock.tsx`).
 *
 * Registered into the public `conversation.input.dock` list slot, where DSH's
 * own `TodoPanel` lives (`id: 'todo'`, `order: 0`), so the session todo list
 * sits directly above the composer card with the official geometry and look.
 * It reads the EasyDev KV ledger through the same `/easydev` `todo/get` RPC and
 * never touches DSH's own `todo_write` / `todos` projection.
 *
 * This dock is the only task-progress surface: the session sidebar panel was
 * removed, so the polling discipline lives here (visibility-aware 5s poll, keeps
 * polling while the list is empty, pauses while `document.hidden`, refreshes on
 * return). `todo/get` still returns notes, runs and per-item details, but the
 * dock renders only the compact official view (title, counts, one line per item
 * with a status marker).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { HostSettingsRpcClient, TodoItemView, TodoSnapshot } from './types.ts'

const POLL_INTERVAL_MS = 5000

/** Projected per-item display state → user-facing Chinese status wording. */
const DISPLAY_STATE_LABEL: Record<string, string> = {
  pending: '待开始',
  in_progress: '进行中',
  running: '分片运行中',
  awaiting_review: '待验收',
  shard_failed: '分片失败',
  blocked: '已阻塞',
  done: '已完成',
  skipped: '已跳过',
}

function displayStateLabel(state: string): string {
  return DISPLAY_STATE_LABEL[state] ?? state
}

interface TodoSnapshotState {
  snapshot: TodoSnapshot | null
  /** True only for an explicit (non-silent) refresh; background polls stay quiet. */
  busy: boolean
  error: string | null
  refresh: (silent?: boolean) => Promise<void>
}

/**
 * Visibility-aware 5s polling of the session todo ledger (same discipline as
 * `AgyRunsPanel.tsx`): polls even when the task list is empty (so a list created
 * mid-session appears automatically), pauses while `document.hidden`, and
 * refreshes immediately when the page becomes visible again.
 */
function useTodoSnapshot(rpc: HostSettingsRpcClient, sessionId?: string): TodoSnapshotState {
  const [snapshot, setSnapshot] = useState<TodoSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const requestSeqRef = useRef(0)
  const appliedSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refresh = useCallback(async (silent = false) => {
    if (!sessionId) return
    const seq = ++requestSeqRef.current
    inFlightRef.current = true
    if (!silent) setBusy(true)
    try {
      const data = await rpc.getTodo(sessionId)
      if (!mountedRef.current || seq < appliedSeqRef.current) return
      appliedSeqRef.current = seq
      setSnapshot(data)
      setError(null)
    } catch (err: any) {
      if (!mountedRef.current || seq < appliedSeqRef.current) return
      appliedSeqRef.current = seq
      setError(err?.message ?? String(err))
    } finally {
      if (seq === requestSeqRef.current) inFlightRef.current = false
      if (!silent && mountedRef.current) setBusy(false)
    }
  }, [rpc, sessionId])

  useEffect(() => { refresh() }, [refresh])

  // Keep polling even when the list is empty so newly initialized tasks appear.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    const tick = () => {
      if (inFlightRef.current) return
      refresh(true)
    }
    const start = () => {
      if (timer !== null || document.hidden) return
      timer = setInterval(tick, POLL_INTERVAL_MS)
    }
    const stop = () => {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        stop()
        return
      }
      refresh(true)
      start()
    }
    start()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refresh])

  return { snapshot, busy, error, refresh }
}

const CHECKLIST_ICON = (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M2.4 4.3l1.15 1.15L5.6 3.2M2.4 8.3l1.15 1.15L5.6 7.2M2.4 12.3l1.15 1.15L5.6 11.2"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M7.6 4.4h6M7.6 8.4h6M7.6 12.4h6"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
  </svg>
)

const CHEVRON_UP_ICON = (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4 10l4-4 4 4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

const CHEVRON_DOWN_ICON = (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/**
 * Map a projected display state onto the compact status language DSH uses in
 * its own todo dock: solid dots for settled states, a spinning ring while work
 * is in flight, a warn ring once a finished shard awaits review.
 */
function dockMarkerModifier(displayState: string): string {
  switch (displayState) {
    case 'done': return 'done'
    case 'blocked':
    case 'shard_failed': return 'error'
    case 'in_progress':
    case 'running': return 'ongoing'
    case 'awaiting_review': return 'awaiting'
    default: return 'idle'
  }
}

/**
 * Header summary, matching the official `completed · in progress · pending`
 * breakdown (plus an explicit blocked segment): zero-count segments are omitted
 * as noise, en-space separators keep the breathing room HTML would collapse.
 */
function dockProgressLabel(items: readonly TodoItemView[]): string {
  let completed = 0
  let active = 0
  let blocked = 0
  let pending = 0
  for (const item of items) {
    if (item.status === 'done' || item.status === 'skipped') completed += 1
    else if (item.status === 'in_progress') active += 1
    else if (item.status === 'blocked') blocked += 1
    else pending += 1
  }
  return [
    ...(completed > 0 ? [`${completed} 已完成`] : []),
    ...(active > 0 ? [`${active} 进行中`] : []),
    ...(blocked > 0 ? [`${blocked} 已阻塞`] : []),
    ...(pending > 0 ? [`${pending} 待处理`] : []),
  ].join('\u2002·\u2002')
}

export function TodoDock({ rpc, sessionId }: { rpc: HostSettingsRpcClient; sessionId?: string }) {
  const { snapshot } = useTodoSnapshot(rpc, sessionId)
  const [collapsed, setCollapsed] = useState(true)

  const items: TodoItemView[] = Array.isArray(snapshot?.items) ? snapshot.items : []
  // Nothing to dock: no session, an unavailable source, or an empty list must
  // not leave an empty card above the composer. The hook keeps polling, so a
  // list created mid-session still pops in on its own.
  if (!sessionId || snapshot === null || snapshot.available === false || items.length === 0) return null

  // The `.easydev-root` wrapper is rendered only together with the card: the
  // host composer stack is a flex column with a 6px gap, so an always-mounted
  // empty wrapper would leave a blank gap above the composer whenever a session
  // has no tasks.
  return (
    <div className="easydev-root">
      <section className="easydev-todo-dock" data-testid="easydev-todo-dock" aria-label="任务">
        <div className="easydev-todo-dock-body">
          <button
            type="button"
            className="easydev-todo-dock-header"
            aria-expanded={!collapsed}
            onClick={() => { setCollapsed(value => !value) }}
          >
            <span className="easydev-todo-dock-lead" aria-hidden="true">{CHECKLIST_ICON}</span>
            <span className="easydev-todo-dock-title">任务</span>
            <span className="easydev-todo-dock-progress">{dockProgressLabel(items)}</span>
            <span className="easydev-todo-dock-chevron" aria-hidden="true">
              {collapsed ? CHEVRON_UP_ICON : CHEVRON_DOWN_ICON}
            </span>
          </button>
          {!collapsed && (
            <ul className="easydev-todo-dock-list">
              {items.map(item => (
                <li
                  key={item.id}
                  className="easydev-todo-dock-item"
                  data-todo-id={item.id}
                  data-status={item.displayState}
                >
                  <span
                    className="easydev-todo-dock-glyph"
                    role="img"
                    aria-label={displayStateLabel(item.displayState)}
                    title={displayStateLabel(item.displayState)}
                  >
                    <span
                      className={`easydev-todo-dock-dot easydev-todo-dock-dot--${dockMarkerModifier(item.displayState)}`}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="easydev-todo-dock-content">{item.title}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  )
}
