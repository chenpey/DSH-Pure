/**
 * DSH-Pure zero-context-overhead audit view (`ContextAuditPanel.tsx`).
 *
 * Displays token usage, heuristic context breakdown (explicitly labeled as
 * estimation), tool call counts/latencies, per-role child session stats, and
 * easyagy run summary. Never fetches or renders raw prompts or tool outputs.
 */
import React, { useState, useCallback } from 'react'
import type { PureRpcClient } from './index.tsx'

function numberText(value: unknown): string {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '0'
}

function roleLabel(role: string): string {
  if (role === 'design') return '设计'
  if (role === 'designReview') return '设计审查'
  if (role === 'dev') return '开发'
  if (role === 'review') return '开发审查'
  if (role === 'standaloneReview') return '独立审查'
  if (role === 'scout') return '侦察'
  if (role === 'research') return '调研'
  return role
}

export function ContextAuditPanel({
  rpc,
  onError,
}: {
  rpc: PureRpcClient
  onError: (message: string | null) => void
}) {
  const [audit, setAudit] = useState<any>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    setBusy(true)
    onError(null)
    try {
      const data = await rpc.getAudit()
      setAudit(data)
    } catch (err: any) {
      onError(err?.message ?? String(err))
    } finally {
      setBusy(false)
    }
  }, [rpc, onError])

  if (!audit) {
    return (
      <div className="dsh-pure-audit">
        <div className="dsh-pure-audit-toolbar">
          <span className="dsh-pure-section-hint">零上下文开销审计：仅统计 Token 汇总、工具调用与各角色耗时，不导出原文、不自动轮询。</span>
          <button type="button" className="dsh-pure-btn" disabled={busy} onClick={refresh} aria-busy={busy}>
            {busy && <span className="dsh-pure-spinner" aria-hidden="true" />}
            {busy ? '聚合中...' : '生成审计快照'}
          </button>
        </div>
      </div>
    )
  }

  const roles = Object.entries(audit.byRole ?? {}) as Array<[string, any]>
  const missingSessions = roles.filter(([, stats]) => (stats?.missingSessions ?? 0) > 0)
  const easy = audit.easyagy ?? {}

  return (
    <div className="dsh-pure-audit">
      <div className="dsh-pure-audit-toolbar">
        <span className="dsh-pure-section-hint">数据源：{audit.tokenSource} · 会话级只读快照</span>
        <button type="button" className="dsh-pure-btn" disabled={busy} onClick={refresh} aria-busy={busy}>
          {busy && <span className="dsh-pure-spinner" aria-hidden="true" />}
          {busy ? '刷新中...' : '刷新'}
        </button>
      </div>

      {audit.mainSessionMissing && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          主会话不可读或尚未加载：Token 与主会话工具统计不可用（仅显示已记录的子代理统计）。
        </div>
      )}

      {audit.tokenUsage && (
        <div className="dsh-pure-audit-grid">
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">输入 Token</div>
            <div className="dsh-pure-stat-value">{numberText(audit.tokenUsage.inputTokens)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">缓存读取</div>
            <div className="dsh-pure-stat-value">{numberText(audit.tokenUsage.cachedInputTokens)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">缓存写入</div>
            <div className="dsh-pure-stat-value">{numberText(audit.tokenUsage.cacheWriteTokens ?? 0)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">输出 Token</div>
            <div className="dsh-pure-stat-value">{numberText(audit.tokenUsage.outputTokens)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">轮次</div>
            <div className="dsh-pure-stat-value">{numberText(audit.turnsCount)}</div>
          </div>
        </div>
      )}

      {audit.contextBreakdown && (
        <section className="dsh-pure-audit-section">
          <div className="dsh-pure-audit-section-title">上下文组成 <span className="dsh-pure-audit-sub">启发式估算</span></div>
          <div className="dsh-pure-audit-grid">
            <div className="dsh-pure-stat">
              <div className="dsh-pure-stat-label">System</div>
              <div className="dsh-pure-stat-value">{numberText(audit.contextBreakdown.systemTokens)}</div>
            </div>
            <div className="dsh-pure-stat">
              <div className="dsh-pure-stat-label">Tools</div>
              <div className="dsh-pure-stat-value">{numberText(audit.contextBreakdown.toolsTokens)}</div>
            </div>
            <div className="dsh-pure-stat">
              <div className="dsh-pure-stat-label">Messages</div>
              <div className="dsh-pure-stat-value">{numberText(audit.contextBreakdown.messagesTokens)}</div>
            </div>
          </div>
          {audit.contextBreakdown.estimationNote && (
            <div className="dsh-pure-audit-empty">{audit.contextBreakdown.estimationNote}</div>
          )}
        </section>
      )}

      <section className="dsh-pure-audit-section">
        <div className="dsh-pure-audit-section-title">主会话工具统计</div>
        <div className="dsh-pure-audit-grid">
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">调用</div>
            <div className="dsh-pure-stat-value">{numberText(audit.mainTools?.totalCalls ?? 0)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">错误</div>
            <div className="dsh-pure-stat-value">{numberText(audit.mainTools?.totalErrors ?? 0)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">总耗时</div>
            <div className="dsh-pure-stat-value">{numberText(audit.mainTools?.totalDurationMs ?? 0)} ms</div>
          </div>
        </div>
      </section>

      <section className="dsh-pure-audit-section">
        <div className="dsh-pure-audit-section-title">子代理角色统计</div>
        {roles.length === 0 ? (
          <div className="dsh-pure-audit-empty">暂无子代理记录</div>
        ) : (
          <div className="dsh-pure-table-wrap">
            <table className="dsh-pure-table">
              <thead>
                <tr>
                  <th>角色</th>
                  <th>次数</th>
                  <th>工具（错）</th>
                  <th>工具/墙钟 ms</th>
                  <th>Token 入/出</th>
                </tr>
              </thead>
              <tbody>
                {roles.map(([role, stats]) => (
                  <tr key={role}>
                    <td>{roleLabel(role)}{stats.missingSessions > 0 ? ' *' : ''}</td>
                    <td>{numberText(stats.runs)}</td>
                    <td>{numberText(stats.toolCalls)}({numberText(stats.toolErrors ?? 0)})</td>
                    <td>{numberText(stats.toolDurationMs ?? 0)}/{numberText(stats.wallDurationMs ?? 0)}</td>
                    <td>{numberText(stats.inputTokens ?? 0)}/{numberText(stats.outputTokens ?? 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {missingSessions.length > 0 && (
          <div className="dsh-pure-audit-empty">
            * 部分子会话当前不可读，对应工具调用、Token 与工具耗时未计入。
          </div>
        )}
      </section>

      <section className="dsh-pure-audit-section">
        <div className="dsh-pure-audit-section-title">EasyAGY 运行统计</div>
        <div className="dsh-pure-audit-grid">
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">总计</div>
            <div className="dsh-pure-stat-value">{numberText(easy.total ?? 0)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">运行中</div>
            <div className="dsh-pure-stat-value">{numberText((easy.starting ?? 0) + (easy.running ?? 0))}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">完成</div>
            <div className="dsh-pure-stat-value">{numberText(easy.completed ?? 0)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">取消</div>
            <div className="dsh-pure-stat-value">{numberText(easy.canceled ?? 0)}</div>
          </div>
          <div className="dsh-pure-stat">
            <div className="dsh-pure-stat-label">失败</div>
            <div className="dsh-pure-stat-value">{numberText(easy.failed ?? 0)}</div>
          </div>
        </div>
      </section>
    </div>
  )
}
