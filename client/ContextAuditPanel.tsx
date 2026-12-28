/**
 * EasyDev zero-context-overhead audit view (`ContextAuditPanel.tsx`).
 *
 * Displays token usage, heuristic context breakdown (explicitly labeled as
 * estimation), tool call counts/latencies, per-role child session stats,
 * delegation/review coverage, and agy run summary. Never fetches or
 * renders raw prompts or tool outputs.
 */
import React, { useState, useCallback, useEffect, useRef } from 'react'
import type { EasyDevRpcClient } from './types.ts'
import { roleLabel } from './role-meta.ts'

function numberText(value: unknown): string {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '0'
}

function cacheHitRateText(input: unknown, cached: unknown, write: unknown): string {
  const inc = Number(input ?? 0)
  const hit = Number(cached ?? 0)
  const wr = Number(write ?? 0)
  if (!Number.isFinite(inc) || !Number.isFinite(hit) || !Number.isFinite(wr)) return '—'
  const total = inc + hit + wr
  if (total <= 0) return '—'
  return `${((hit / total) * 100).toFixed(1)}%`
}

export function ContextAuditPanel({
  rpc,
  onError,
}: {
  rpc: EasyDevRpcClient
  onError: (message: string | null) => void
}) {
  const [audit, setAudit] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refresh = useCallback(async () => {
    setBusy(true)
    onError(null)
    try {
      const data = await rpc.getAudit()
      if (!mountedRef.current) return
      setAudit(data)
    } catch (err: any) {
      if (!mountedRef.current) return
      onError(err?.message ?? String(err))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [rpc, onError])

  if (!audit) {
    return (
      <div className="easydev-audit">
        <div className="easydev-audit-toolbar easydev-audit-toolbar--tight">
          <span
            className="easydev-section-hint"
            title="零上下文开销审计：仅统计 Token 汇总、工具调用与各角色耗时，不导出原文、不自动轮询。"
          >零上下文开销审计：仅统计 Token 汇总、工具调用与各角色耗时，不导出原文、不自动轮询。</span>
          <button type="button" className="easydev-btn" disabled={busy} onClick={refresh} aria-busy={busy}>
            {busy && <span className="easydev-spinner" aria-hidden="true" />}
            {busy ? '聚合中...' : '生成审计快照'}
          </button>
        </div>
      </div>
    )
  }

  const roles = Object.entries(audit.byRole ?? {}) as Array<[string, any]>
  const missingSessions = roles.filter(([, stats]) => (stats?.missingSessions ?? 0) > 0)
  const agy = audit.agy ?? {}
  // Host may omit the list entirely, or trim it to an empty array while
  // flagging `delegationsTruncated`.
  const delegations: any[] = Array.isArray(audit.delegations) ? audit.delegations : []

  return (
    <div className="easydev-audit">
      <div className="easydev-audit-toolbar easydev-audit-toolbar--tight">
        <span className="easydev-section-hint" title={`数据源：${audit.tokenSource} · 会话级只读快照`}>数据源：{audit.tokenSource} · 会话级只读快照</span>
        <button type="button" className="easydev-btn" disabled={busy} onClick={refresh} aria-busy={busy}>
          {busy && <span className="easydev-spinner" aria-hidden="true" />}
          {busy ? '刷新中...' : '刷新'}
        </button>
      </div>

      {audit.mainSessionMissing && (
        <div className="easydev-alert easydev-alert--warn" role="status">
          主会话不可读或尚未加载：Token 与主会话工具统计不可用（仅显示已记录的子代理统计）。
        </div>
      )}

      {audit.tokenUsage && (
        <div className="easydev-audit-grid">
          <div className="easydev-stat">
            <div className="easydev-stat-label">输入 Token</div>
            <div className="easydev-stat-value">{numberText(audit.tokenUsage.inputTokens)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">缓存读取</div>
            <div className="easydev-stat-value">{numberText(audit.tokenUsage.cachedInputTokens)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">缓存写入</div>
            <div className="easydev-stat-value">{numberText(audit.tokenUsage.cacheWriteTokens ?? 0)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">缓存命中率</div>
            <div className="easydev-stat-value">
              {cacheHitRateText(
                audit.tokenUsage.inputTokens,
                audit.tokenUsage.cachedInputTokens,
                audit.tokenUsage.cacheWriteTokens,
              )}
            </div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">输出 Token</div>
            <div className="easydev-stat-value">{numberText(audit.tokenUsage.outputTokens)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">轮次</div>
            <div className="easydev-stat-value">{numberText(audit.turnsCount)}</div>
          </div>
        </div>
      )}

      {audit.contextBreakdown && (
        <section className="easydev-audit-section">
          <div className="easydev-audit-section-title">上下文组成 <span className="easydev-audit-sub">启发式估算</span></div>
          <div className="easydev-audit-grid">
            <div className="easydev-stat">
              <div className="easydev-stat-label">System</div>
              <div className="easydev-stat-value">{numberText(audit.contextBreakdown.systemTokens)}</div>
            </div>
            <div className="easydev-stat">
              <div className="easydev-stat-label">Tools</div>
              <div className="easydev-stat-value">{numberText(audit.contextBreakdown.toolsTokens)}</div>
            </div>
            <div className="easydev-stat">
              <div className="easydev-stat-label">Messages</div>
              <div className="easydev-stat-value">{numberText(audit.contextBreakdown.messagesTokens)}</div>
            </div>
          </div>
          {audit.contextBreakdown.estimationNote && (
            <div className="easydev-audit-empty">{audit.contextBreakdown.estimationNote}</div>
          )}
        </section>
      )}

      <section className="easydev-audit-section">
        <div className="easydev-audit-section-title">主会话工具统计</div>
        <div className="easydev-audit-grid">
          <div className="easydev-stat">
            <div className="easydev-stat-label">调用</div>
            <div className="easydev-stat-value">{numberText(audit.mainTools?.totalCalls ?? 0)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">错误</div>
            <div className="easydev-stat-value">{numberText(audit.mainTools?.totalErrors ?? 0)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">总耗时</div>
            <div className="easydev-stat-value">{numberText(audit.mainTools?.totalDurationMs ?? 0)} ms</div>
          </div>
        </div>
      </section>

      <section className="easydev-audit-section">
        <div className="easydev-audit-section-title">子代理角色统计</div>
        {roles.length === 0 ? (
          <div className="easydev-audit-empty">暂无子代理记录</div>
        ) : (
          <div className="easydev-table-wrap">
            <table className="easydev-table">
              <thead>
                <tr>
                  <th>角色</th>
                  <th>次数</th>
                  <th>工具（错）</th>
                  <th>工具/墙钟 ms</th>
                  <th>Token 入/出</th>
                  <th>缓存读/命中率</th>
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
                    <td>{numberText(stats.cachedInputTokens ?? 0)} ({cacheHitRateText(stats.inputTokens, stats.cachedInputTokens, stats.cacheWriteTokens)})</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {missingSessions.length > 0 && (
          <div className="easydev-audit-empty">
            * 部分子会话当前不可读，对应工具调用、Token 与工具耗时未计入。
          </div>
        )}
      </section>

      <section className="easydev-audit-section">
        <div className="easydev-audit-section-title">委派与审查</div>
        {audit.hasDevWithoutReview === true && (
          <div className="easydev-alert easydev-alert--warn" role="status">
            存在开发/设计委派但尚无已完成的独立审查记录（应使用 delegate_review(stage:"dev" / "design")）。
          </div>
        )}
        {/* `delegations` is also empty after the 4 KiB trim, so the empty
            placeholder must stay off when the Host flagged truncation. */}
        {delegations.length === 0 && audit.delegationsTruncated !== true && (
          <div className="easydev-audit-empty">暂无委派记录</div>
        )}
        {delegations.length > 0 && (
          <div className="easydev-table-wrap">
            <table className="easydev-table">
              <thead>
                <tr>
                  <th>角色</th>
                  <th>Provider</th>
                  <th>模型</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {delegations.map((item, index) => (
                  <tr key={item?.id ?? index}>
                    <td>{roleLabel(String(item?.role ?? ''))}</td>
                    <td>{item?.provider ?? '—'}</td>
                    <td>{item?.model || '—'}</td>
                    <td>{item?.status ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {audit.delegationsTruncated === true && (
          <div className="easydev-audit-empty">（委派明细已截断以控制审计体积）</div>
        )}
      </section>

      <section className="easydev-audit-section">
        <div className="easydev-audit-section-title">Antigravity (agy) 委派</div>
        <div className="easydev-audit-grid">
          <div className="easydev-stat">
            <div className="easydev-stat-label">总计</div>
            <div className="easydev-stat-value">{numberText(agy.total ?? 0)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">运行中</div>
            <div className="easydev-stat-value">{numberText((agy.starting ?? 0) + (agy.running ?? 0))}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">完成</div>
            <div className="easydev-stat-value">{numberText(agy.completed ?? 0)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">取消</div>
            <div className="easydev-stat-value">{numberText(agy.canceled ?? 0)}</div>
          </div>
          <div className="easydev-stat">
            <div className="easydev-stat-label">失败</div>
            <div className="easydev-stat-value">{numberText(agy.failed ?? 0)}</div>
          </div>
        </div>
      </section>

      {audit.friction && (
        <section className="easydev-audit-section">
          <div className="easydev-audit-section-title">摩擦与异常摘要</div>
          <div className="easydev-audit-grid">
            <div className="easydev-stat">
              <div className="easydev-stat-label">agy 权限拒止</div>
              <div className="easydev-stat-value">{numberText(audit.friction.agyDeniedPermissions ?? 0)}</div>
            </div>
            <div className="easydev-stat">
              <div className="easydev-stat-label">agy 工具拒止失败</div>
              <div className="easydev-stat-value">{numberText(audit.friction.agyToolDenied ?? 0)}</div>
            </div>
            <div className="easydev-stat">
              <div className="easydev-stat-label">护栏拦截 / 豁免</div>
              <div className="easydev-stat-value">
                {numberText(audit.friction.guardDeny ?? 0)} / {numberText(audit.friction.guardWaive ?? 0)}
              </div>
            </div>
            <div className="easydev-stat">
              <div className="easydev-stat-label">路由故障转移</div>
              <div className="easydev-stat-value">{numberText(audit.friction.routingFailovers ?? 0)}</div>
            </div>
          </div>
          {Array.isArray(audit.friction.lowCacheHitRoles) && audit.friction.lowCacheHitRoles.length > 0 && (
            <div className="easydev-audit-empty">
              低缓存命中角色（&lt;20%）：{audit.friction.lowCacheHitRoles.map((r: string) => roleLabel(r)).join('、')}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
