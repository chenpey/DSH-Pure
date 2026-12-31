/**
 * EasyDev session-scoped Agy run list (`AgyRunsPanel.tsx`).
 *
 * Renders the session's in-flight and terminal agy runs as one expandable row
 * per run, mirroring the native 子智能体 rows (status dot, role, model, elapsed
 * and tool-call count; `<details>` exposes the effect model, denied permission
 * count, error code, run id, timestamps and the output summary).
 *
 * Reads the read-only `agy/list` Host RPC and stays off the `/command` channel,
 * so it is neither logged nor blocked by a busy session. There is no push
 * channel for agy runs, so polling is a light 5s tick that stays on for as long
 * as the panel is mounted and the page is visible: a run can start at any
 * moment, including from an empty list, and an idle panel that stopped polling
 * would never surface it. Ticks pause while the page is hidden and resume with
 * an immediate refresh once it is visible again.
 */
import React, { useState, useCallback, useEffect, useRef } from 'react'
import type { AgyHistoryRow, AgyRunningRow, AgyRunsSnapshot, BlockedQuestion, HostSettingsRpcClient } from './types.ts'
import { roleLabel } from './role-meta.ts'

const POLL_INTERVAL_MS = 5000

const STATUS_TEXT: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消',
  timed_out: '超时',
  aborted: '已中止',
}

/** Chinese status label; unknown statuses stay as the raw Host string. */
function statusText(status: string): string {
  return STATUS_TEXT[status] ?? status
}

/** Status-dot modifier: unknown terminal states share the neutral `other` dot. */
function statusKind(status: string): string {
  return status === 'running' || status === 'completed' || status === 'failed' || status === 'canceled'
    ? status
    : 'other'
}

function elapsedText(seconds: number | null): string {
  return seconds === null ? '—' : `${seconds}s`
}

/** Display shape shared by running and terminal rows so one row template covers both. */
interface AgyRowView {
  key: string
  runId: string
  status: string
  role: string
  model: string
  effectModel: string | null
  effectThoughtLevel: string | null
  deniedPermissionCount: number
  lastDeniedTarget: string | null
  lastDeniedReason: string | null
  autoRecovering: boolean
  autoRecovered: boolean
  errorCode: string | null
  toolCallCount: number
  startedAt: number | null
  endedAt: number | null
  elapsedText: string
  outputSummary: string
  outputTruncated: boolean
  round: number | null
  continuedFrom: string | null
  resumable: boolean
  resumeMethod: string | null
  blockedQuestions: BlockedQuestion[]
  pendingDecisionCount: number
  decisionResolution: { by: 'decision'; source: string } | { by: 'continued'; round: number | null } | null
}

function runningRowView(row: AgyRunningRow): AgyRowView {
  return {
    key: `running:${row.runId}`,
    runId: row.runId,
    status: 'running',
    role: row.role,
    model: row.model,
    effectModel: row.effectModel,
    effectThoughtLevel: row.effectThoughtLevel,
    deniedPermissionCount: row.deniedPermissionCount,
    lastDeniedTarget: row.lastDeniedTarget ?? null,
    lastDeniedReason: row.lastDeniedReason ?? null,
    autoRecovering: row.autoRecovering === true,
    autoRecovered: false,
    errorCode: null,
    toolCallCount: row.toolCallCount,
    startedAt: row.startedAt,
    endedAt: null,
    elapsedText: elapsedText(row.elapsedSec),
    outputSummary: '',
    outputTruncated: false,
    round: row.round ?? null,
    continuedFrom: row.continuedFrom ?? null,
    resumable: false,
    resumeMethod: null,
    blockedQuestions: [],
    pendingDecisionCount: 0,
    decisionResolution: null,
  }
}

function historyRowView(row: AgyHistoryRow): AgyRowView {
  return {
    key: `history:${row.runId}`,
    runId: row.runId,
    status: row.status,
    role: row.role,
    model: row.model,
    effectModel: row.effectModel,
    effectThoughtLevel: row.effectThoughtLevel ?? null,
    deniedPermissionCount: row.deniedPermissionCount ?? 0,
    lastDeniedTarget: row.lastDeniedTarget ?? null,
    lastDeniedReason: row.lastDeniedReason ?? null,
    autoRecovering: false,
    autoRecovered: row.autoRecovered === true,
    errorCode: row.errorCode,
    toolCallCount: row.toolCallCount ?? 0,
    startedAt: row.createdAt,
    endedAt: row.endedAt,
    elapsedText: elapsedText(row.durationMs === null ? null : Math.round(row.durationMs / 1000)),
    outputSummary: row.outputSummary ?? '',
    outputTruncated: row.outputTruncated === true,
    round: row.round ?? null,
    continuedFrom: row.continuedFrom ?? null,
    resumable: row.resumable === true,
    resumeMethod: row.resumeMethod ?? null,
    blockedQuestions: Array.isArray(row.blockedQuestions) ? row.blockedQuestions : [],
    // Older Hosts (and existing fixtures) omit `pendingDecisionCount`: fall
    // back to the historical behaviour of counting the raw questions.
    pendingDecisionCount: typeof row.pendingDecisionCount === 'number'
      ? row.pendingDecisionCount
      : (Array.isArray(row.blockedQuestions) ? row.blockedQuestions.length : 0),
    decisionResolution: row.decisionResolution ?? null,
  }
}

/** One-line note under the retained historical questions once a row is handled. */
function decisionResolutionText(row: AgyRowView): string {
  if (!row.decisionResolution) return '已处理'
  if (row.decisionResolution.by === 'decision') return `已留痕裁决（${row.decisionResolution.source}）`
  const round = row.decisionResolution.round
  return typeof round === 'number' && Number.isInteger(round) && round > 0
    ? `已由第 ${round} 轮续聊收敛`
    : '已由后续轮次续聊收敛'
}

function effectModelText(row: AgyRowView): string {
  if (!row.effectModel) return '—'
  return row.effectThoughtLevel ? `${row.effectModel} · ${row.effectThoughtLevel}` : row.effectModel
}

function timeText(at: number | null): string {
  return at === null ? '—' : new Date(at).toLocaleString()
}

/** Follow-up rounds are labelled with their 1-based round number; round 1 stays unlabelled. */
function roundText(row: AgyRowView): string {
  const suffix = row.autoRecovering ? '（自动纠偏中…）' : (row.autoRecovered ? '（已自动纠偏 1 次）' : '')
  if (row.round === null || row.round <= 1) return `首轮${suffix}`
  return row.continuedFrom ? `第 ${row.round} 轮（续自 ${row.continuedFrom}）${suffix}` : `第 ${row.round} 轮${suffix}`
}

export function AgyRunsPanel({
  rpc,
  sessionId,
}: {
  rpc: HostSettingsRpcClient
  sessionId?: string
}) {
  const [snapshot, setSnapshot] = useState<AgyRunsSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [cancelingIds, setCancelingIds] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const requestSeqRef = useRef(0)
  const appliedSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // `silent` is the background poll: it must not flip the manual refresh button.
  const refresh = useCallback(async (silent = false) => {
    if (!sessionId) return
    const seq = ++requestSeqRef.current
    inFlightRef.current = true
    if (!silent) setBusy(true)
    try {
      const data = await rpc.listAgyRuns(sessionId)
      // A slower, older response must never overwrite a newer snapshot.
      if (!mountedRef.current || seq < appliedSeqRef.current) return
      appliedSeqRef.current = seq
      setSnapshot(data)
      setError(null)
    } catch (err: any) {
      // Keep the previous snapshot on screen; only the alert changes.
      if (!mountedRef.current || seq < appliedSeqRef.current) return
      appliedSeqRef.current = seq
      setError(err?.message ?? String(err))
    } finally {
      if (seq === requestSeqRef.current) inFlightRef.current = false
      if (!silent && mountedRef.current) setBusy(false)
    }
  }, [rpc, sessionId])

  useEffect(() => { refresh() }, [refresh])

  const running = Array.isArray(snapshot?.running) ? snapshot.running : []
  const history = Array.isArray(snapshot?.history) ? snapshot.history : []

  // Keep the 5s tick on while the panel is mounted and the page is visible:
  // a new run can start from an empty list, and nothing pushes it to us.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    // A tick never stacks behind a slower in-flight request; explicit calls
    // (mount, cancel read-back, becoming visible) always go through.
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
      // Catch up immediately instead of waiting out the first hidden interval.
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

  const handleCancel = useCallback(async (runId: string) => {
    if (!sessionId) return
    setCancelingIds(prev => new Set(prev).add(runId))
    try {
      await rpc.cancelAgyRun(sessionId, runId)
      if (!mountedRef.current) return
      // The Host flips the row to a terminal state; read it back right away
      // instead of waiting for the next poll tick (which may have stopped).
      await refresh(true)
    } catch (err: any) {
      if (!mountedRef.current) return
      setError(err?.message ?? String(err))
    } finally {
      if (mountedRef.current) {
        setCancelingIds(prev => {
          const next = new Set(prev)
          next.delete(runId)
          return next
        })
      }
    }
  }, [rpc, sessionId, refresh])

  if (!sessionId) {
    return (
      <div className="easydev-audit-empty">缺少会话 ID，无法读取 Agy 运行。</div>
    )
  }

  const rows = [...running.map(runningRowView), ...history.map(historyRowView)]

  return (
    <div className="easydev-agy">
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
        <div className="easydev-audit-empty">Agy 运行源不可用（预设未加载或正在重载）。</div>
      )}

      {snapshot?.available !== false && snapshot !== null && rows.length === 0 && (
        <div className="easydev-audit-empty">暂无 Agy 运行</div>
      )}

      {rows.map(row => (
        <details key={row.key} className="easydev-agy-row">
          <summary className="easydev-agy-summary">
            <span
              className={`easydev-agy-status easydev-agy-status--${statusKind(row.status)}`}
              role="img"
              aria-label={statusText(row.status)}
              title={statusText(row.status)}
            />
            <span className="easydev-agy-role">{roleLabel(row.role)}</span>
            <span className="easydev-agy-model">{row.model || '—'}</span>
            {row.round !== null && row.round > 1 && (
              <span className="easydev-agy-round">第 {row.round} 轮</span>
            )}
            {row.resumable && (
              <span className="easydev-agy-resumable">可续聊</span>
            )}
            {row.pendingDecisionCount > 0 && (
              <span className="easydev-agy-blocked">待决策 {row.pendingDecisionCount}</span>
            )}
            <span className="easydev-agy-meta">
              <span className="easydev-agy-elapsed">{row.elapsedText}</span>
              <span className="easydev-agy-tools">工具 {row.toolCallCount}</span>
            </span>
            {row.status === 'running' && (
              <button
                type="button"
                className="easydev-btn"
                disabled={cancelingIds.has(row.runId)}
                onClick={(e) => {
                  // The button sits inside <summary>: stop the row from folding.
                  e.preventDefault()
                  e.stopPropagation()
                  handleCancel(row.runId)
                }}
              >
                {cancelingIds.has(row.runId) ? '取消中...' : '取消'}
              </button>
            )}
          </summary>
          <div className="easydev-agy-details">
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">生效模型</span>
              <span className="easydev-agy-detail-value">{effectModelText(row)}</span>
            </div>
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">拒绝授权</span>
              <span className="easydev-agy-detail-value">{row.deniedPermissionCount}</span>
            </div>
            {(row.lastDeniedTarget || row.lastDeniedReason) && (
              <div className="easydev-agy-detail-line">
                <span className="easydev-agy-detail-label">最近拒绝</span>
                <span className="easydev-agy-detail-value">
                  {[row.lastDeniedTarget, row.lastDeniedReason].filter(Boolean).join(' — ')}
                </span>
              </div>
            )}
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">错误码</span>
              <span className="easydev-agy-detail-value">{row.errorCode || '—'}</span>
            </div>
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">runId</span>
              <span className="easydev-agy-detail-value">{row.runId}</span>
            </div>
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">轮次</span>
              <span className="easydev-agy-detail-value">{roundText(row)}</span>
            </div>
            {row.resumeMethod && (
              <div className="easydev-agy-detail-line">
                <span className="easydev-agy-detail-label">续聊方式</span>
                <span className="easydev-agy-detail-value">{row.resumeMethod}</span>
              </div>
            )}
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">状态</span>
              <span className="easydev-agy-detail-value">{statusText(row.status)}（{row.status}）</span>
            </div>
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">开始 / 结束</span>
              <span className="easydev-agy-detail-value">{timeText(row.startedAt)} → {timeText(row.endedAt)}</span>
            </div>
            {row.blockedQuestions.length > 0 && (
              <div className="easydev-agy-detail-line">
                <span className="easydev-agy-detail-label">
                  {row.pendingDecisionCount > 0 ? '待决策问题' : '历史待决策问题（已处理）'}
                </span>
                <div className="easydev-agy-detail-value">
                  <ul className="easydev-agy-questions">
                    {row.blockedQuestions.map((item, idx) => (
                      <li key={idx}>
                        <div>{item.question}</div>
                        {Array.isArray(item.options) && item.options.length > 0 && (
                          <div className="easydev-audit-sub">选项：{item.options.join(' / ')}</div>
                        )}
                        {item.default && (
                          <div className="easydev-audit-sub">默认：{item.default}</div>
                        )}
                      </li>
                    ))}
                  </ul>
                  {row.pendingDecisionCount === 0 && (
                    <div className="easydev-audit-sub">{decisionResolutionText(row)}</div>
                  )}
                </div>
              </div>
            )}
            <div className="easydev-agy-detail-line">
              <span className="easydev-agy-detail-label">输出摘要</span>
              <div className="easydev-agy-detail-value">
                {row.outputSummary
                  ? (
                    <>
                      <pre className="easydev-agy-output">{row.outputSummary}</pre>
                      {row.outputTruncated && <span className="easydev-audit-sub">（摘要已截断）</span>}
                    </>
                  )
                  : '—'}
              </div>
            </div>
          </div>
        </details>
      ))}
    </div>
  )
}
