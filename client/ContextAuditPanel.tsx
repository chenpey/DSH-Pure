/**
 * DSH-Pure zero-context-overhead audit view (`ContextAuditPanel.tsx`).
 *
 * Displays token usage, heuristic context breakdown (explicitly labeled as
 * estimation), tool call counts/latencies, per-role child session stats, and
 * easyagy run summary. Never fetches or renders raw prompts or tool outputs.
 */
import React, { useState, useCallback } from 'react'
import type { PureRpcClient } from './index.tsx'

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
      <div>
        <p style={{ fontSize: 12, opacity: 0.8 }}>
          零上下文开销审计：仅统计 Token 汇总、工具调用与各角色耗时，不导出原文、不自动轮询。
        </p>
        <button type="button" disabled={busy} onClick={refresh}>
          {busy ? '聚合中...' : '刷新审计快照'}
        </button>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span>数据源：{audit.tokenSource}</span>
        <button type="button" disabled={busy} onClick={refresh}>
          {busy ? '刷新中...' : '刷新'}
        </button>
      </div>

      {audit.mainSessionMissing && (
        <div role="status" style={{ color: '#b45309', fontSize: 11 }}>
          主会话不可读或尚未加载：Token 与主会话工具统计不可用（仅显示已记录的子代理统计）。
        </div>
      )}

      {audit.tokenUsage && (
        <section>
          <strong>Token 用量</strong>
          <div>
            Input: {audit.tokenUsage.inputTokens} | CacheRead: {audit.tokenUsage.cachedInputTokens} | CacheWrite: {audit.tokenUsage.cacheWriteTokens ?? 0} | Output: {audit.tokenUsage.outputTokens}
          </div>
          <div>Turns: {audit.turnsCount}</div>
        </section>
      )}

      {audit.contextBreakdown && (
        <section>
          <strong>上下文组成（启发式估算）</strong>
          <div>
            System: {audit.contextBreakdown.systemTokens} | Tools: {audit.contextBreakdown.toolsTokens} | Messages: {audit.contextBreakdown.messagesTokens}
          </div>
          <div style={{ fontSize: 11, opacity: 0.7 }}>
            {audit.contextBreakdown.estimationNote}
          </div>
        </section>
      )}

      <section>
        <strong>主会话工具统计</strong>
        <div>
          Calls: {audit.mainTools?.totalCalls ?? 0} | Errors: {audit.mainTools?.totalErrors ?? 0} | Duration: {audit.mainTools?.totalDurationMs ?? 0}ms
        </div>
      </section>

      <section>
        <strong>子代理角色统计</strong>
        {Object.keys(audit.byRole ?? {}).length === 0 ? (
          <div style={{ opacity: 0.7 }}>暂无子代理记录</div>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th align="left">角色</th>
                <th align="right">次数</th>
                <th align="right">步数</th>
                <th align="right">工具(错)</th>
                <th align="right">工具/墙钟ms</th>
                <th align="right">Token(in/out)</th>
                <th align="right">熔断</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(audit.byRole).map(([role, stats]: [string, any]) => (
                <tr key={role}>
                  <td>{role}{stats.missingSessions > 0 ? ` *` : ''}</td>
                  <td align="right">{stats.runs}</td>
                  <td align="right">{stats.modelSteps}</td>
                  <td align="right">{stats.toolCalls}({stats.toolErrors ?? 0})</td>
                  <td align="right">{stats.toolDurationMs ?? 0}/{stats.wallDurationMs ?? 0}</td>
                  <td align="right">{stats.inputTokens ?? 0}/{stats.outputTokens ?? 0}</td>
                  <td align="right">{stats.tripped}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {Object.values(audit.byRole ?? {}).some((s: any) => (s?.missingSessions ?? 0) > 0) && (
          <div style={{ fontSize: 11, opacity: 0.7 }}>
            * 部分子会话当前不可读，对应 Token 与工具耗时未计入。
          </div>
        )}
      </section>

      <section>
        <strong>easyagy 运行统计</strong>
        <div>
          Total: {audit.easyagy?.total ?? 0} | Starting: {audit.easyagy?.starting ?? 0} | Running: {audit.easyagy?.running ?? 0} | Completed: {audit.easyagy?.completed ?? 0} | Canceled: {audit.easyagy?.canceled ?? 0} | Failed: {audit.easyagy?.failed ?? 0}
        </div>
      </section>
    </div>
  )
}
