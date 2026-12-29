/**
 * EasyDev session-scoped Todo progress panel (`TodoProgressPanel.tsx`).
 *
 * Read-only sidebar section backed by the out-of-band `/easydev` `todo/get`
 * Host RPC. The snapshot polling (visibility-aware 5s poll, keeps polling while
 * empty, pauses while `document.hidden`) lives in `todo-snapshot.ts` so the
 * compact composer dock (`TodoDock.tsx`) shares the exact same discipline.
 */
import React from 'react'
import type { HostSettingsRpcClient, TodoItemView, TodoRunSummary } from './types.ts'
import { roleLabel } from './role-meta.ts'
import { displayStateLabel, useTodoSnapshot } from './todo-snapshot.ts'

const RUN_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  starting: '启动中',
  completed: '已完成',
  failed: '失败',
  timed_out: '超时',
  canceled: '已取消',
  interrupted: '已中断',
}

function runStatusLabel(status: string): string {
  return RUN_STATUS_LABEL[status] ?? status
}

function runCapsuleModifier(status: string): string {
  if (status === 'running' || status === 'starting') return ' easydev-todo-run--running'
  if (status === 'failed' || status === 'timed_out' || status === 'interrupted') return ' easydev-todo-run--failed'
  return ''
}

function formatRunCapsule(run: TodoRunSummary): string {
  const parts = [
    roleLabel(run.role || 'dev'),
    run.provider === 'agy' ? 'agy' : 'dsh',
    runStatusLabel(run.status),
  ]
  if (typeof run.round === 'number' && run.round > 1) {
    parts.push(`R${run.round}`)
  }
  if (typeof run.elapsedSec === 'number') {
    parts.push(`${run.elapsedSec}s`)
  }
  if (run.errorCode) {
    parts.push(run.errorCode)
  }
  return parts.join(' · ')
}

export function TodoProgressPanel({
  rpc,
  sessionId,
}: {
  rpc: HostSettingsRpcClient
  sessionId?: string
}) {
  const { snapshot, busy, error, refresh } = useTodoSnapshot(rpc, sessionId)

  if (!sessionId) {
    return (
      <div className="easydev-audit-empty">缺少会话 ID，无法读取任务进度。</div>
    )
  }

  const items: TodoItemView[] = Array.isArray(snapshot?.items) ? snapshot.items : []
  const total = snapshot?.summary?.total ?? items.length
  const completedCount = (snapshot?.summary?.done ?? 0) + (snapshot?.summary?.skipped ?? 0)
  const pct = total > 0 ? Math.round((completedCount / total) * 100) : 0

  return (
    <div className="easydev-todo">
      <div className="easydev-audit-toolbar">
        <span className="easydev-section-hint">会话级 · 每 5 秒自动刷新（页面隐藏时暂停）</span>
        <button type="button" className="easydev-btn" disabled={busy} onClick={() => refresh()} aria-busy={busy}>
          {busy && <span className="easydev-spinner" aria-hidden="true" />}
          {busy ? '刷新中...' : '刷新'}
        </button>
      </div>

      {error && (
        <div role="alert" className="easydev-alert easydev-alert--error">
          {error}
        </div>
      )}

      {snapshot?.available === false && (
        <div className="easydev-audit-empty">任务进度源不可用（预设未加载或正在重载）。</div>
      )}

      {snapshot?.available !== false && snapshot !== null && items.length === 0 && (
        <div className="easydev-audit-empty">暂无任务清单</div>
      )}

      {items.length > 0 && (
        <>
          <div className="easydev-todo-progress">
            <div className="easydev-todo-progress-head">
              <span className="easydev-todo-progress-count">
                进度 {completedCount}/{total}（{pct}%）
              </span>
              <span className="easydev-audit-sub">
                {snapshot?.summary?.activeRuns ? `在途分片 ${snapshot.summary.activeRuns}` : '无在途分片'}
                {snapshot?.summary?.failedItems ? ` · 含失败 ${snapshot.summary.failedItems}` : ''}
              </span>
            </div>
            <div
              className="easydev-todo-bar"
              role="progressbar"
              aria-label="任务完成进度"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuetext={`已完成 ${completedCount}/${total}（${pct}%）`}
            >
              <div className="easydev-todo-bar-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>

          <div className="easydev-todo-list">
            {items.map(item => (
              <div key={item.id} className="easydev-todo-item" data-todo-id={item.id}>
                <div className="easydev-todo-item-head">
                  <span
                    className={`easydev-todo-dot easydev-todo-dot--${item.displayState}`}
                    role="img"
                    aria-label={displayStateLabel(item.displayState)}
                    title={displayStateLabel(item.displayState)}
                  />
                  <span className="easydev-todo-id">{item.id}</span>
                  <span className={`easydev-todo-title${item.status === 'done' || item.status === 'skipped' ? ' easydev-todo-title--done' : ''}`}>
                    {item.title}
                  </span>
                  <span className={`easydev-todo-pill easydev-todo-pill--${item.displayState}`}>
                    {displayStateLabel(item.displayState)}
                  </span>
                  {item.hasFailedRuns && item.displayState !== 'shard_failed' && item.displayState !== 'done' && item.displayState !== 'skipped' && (
                    <span className="easydev-todo-pill easydev-todo-pill--failed-warn">
                      含失败分片
                    </span>
                  )}
                  {item.stale && (
                    <span className="easydev-todo-pill easydev-todo-pill--stale">
                      可能未同步
                    </span>
                  )}
                </div>
                {item.note && (
                  <div className="easydev-todo-note">{item.note}</div>
                )}
                {Array.isArray(item.runs) && item.runs.length > 0 && (
                  <div className="easydev-todo-runs">
                    {item.runs.map(run => (
                      <span
                        key={`${run.provider}:${run.id}`}
                        className={`easydev-todo-run${runCapsuleModifier(run.status)}`}
                        title={run.id}
                      >
                        {formatRunCapsule(run)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
