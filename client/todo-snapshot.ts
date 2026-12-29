/**
 * Shared EasyDev todo snapshot polling (`client/todo-snapshot.ts`).
 *
 * Both client surfaces that read the session todo ledger over the out-of-band
 * `/easydev` `todo/get` Host RPC share this hook: the sidebar progress panel
 * (`TodoProgressPanel.tsx`) and the compact composer dock (`TodoDock.tsx`), so
 * the two views never diverge on polling discipline or status wording.
 *
 * Visibility-aware 5s polling (same discipline as `AgyRunsPanel.tsx`): polls
 * even when the task list is empty (so a list created mid-session appears
 * automatically), pauses while `document.hidden`, and refreshes immediately
 * when the page becomes visible again.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HostSettingsRpcClient, TodoSnapshot } from './types.ts'

export const POLL_INTERVAL_MS = 5000

/** Projected per-item display state → user-facing Chinese status wording. */
export const DISPLAY_STATE_LABEL: Record<string, string> = {
  pending: '待开始',
  in_progress: '进行中',
  running: '分片运行中',
  awaiting_review: '待验收',
  shard_failed: '分片失败',
  blocked: '已阻塞',
  done: '已完成',
  skipped: '已跳过',
}

export function displayStateLabel(state: string): string {
  return DISPLAY_STATE_LABEL[state] ?? state
}

export interface TodoSnapshotState {
  snapshot: TodoSnapshot | null
  /** True only for an explicit (non-silent) refresh; background polls stay quiet. */
  busy: boolean
  error: string | null
  refresh: (silent?: boolean) => Promise<void>
}

export function useTodoSnapshot(rpc: HostSettingsRpcClient, sessionId?: string): TodoSnapshotState {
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
