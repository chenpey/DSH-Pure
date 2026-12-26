/**
 * Logical-model routing editor (`ModelRoutingSettings.tsx`).
 *
 * Edits `config.models` (spec §1): each logical model owns ordered `routes`
 * (optional `days` / `windows`) which in turn own ordered `candidates`
 * (`provider` / `model` / optional `reasoningEffort`). Provider and model
 * choices come from the live `models/list` catalogs (`dshCatalog` +
 * `agyCatalog`) — no provider id is hardcoded here. The single 兜底 route
 * (neither `days` nor `windows`) is badged and must stay unique and last.
 *
 * The read-only `config.routing` summary (only when the Host RPC provides it)
 * is rendered for reference and is never written back to `config/save`.
 */
import React, { useMemo, useState } from 'react'
import {
  ROUTING_DAY_LABELS,
  buildRoutingProviderOptions,
  dshReasoningOptions,
  renameLogicalModel,
  routingRouteIsFallback,
  validateLogicalModels,
  type RoutingIssue,
  type RoutingProviderOption,
} from './dsh-model-helpers.ts'
import { roleLabel } from './role-meta.ts'
import type { LogicalModelsConfig, RoleRoutingSummary } from './types.ts'

export interface ModelRoutingSettingsProps {
  models: LogicalModelsConfig
  /** Read-only Host summary (`config.routing`); absent until the Host provides it. */
  routing: Record<string, RoleRoutingSummary> | null
  dshCatalog: any[]
  agyCatalog: any[]
  onChange: (nextModels: LogicalModelsConfig) => void
}

function moveItem<T>(list: T[], index: number, delta: number): T[] {
  const target = index + delta
  if (target < 0 || target >= list.length) return list
  const next = [...list]
  next[index] = list[target]
  next[target] = list[index]
  return next
}

/** First selectable provider/model pair; empty fields when no catalog is loaded. */
function defaultCandidate(providerOptions: RoutingProviderOption[]): Record<string, string> {
  const option = providerOptions.find(item => item.models.length > 0) ?? providerOptions[0]
  return { provider: option?.provider ?? '', model: option?.models[0]?.model ?? '' }
}

/**
 * Candidate provider switch: keep the model when the new provider offers it,
 * and drop the previous provider's private field — a provider that is only in
 * the agy catalog carries its effort in the model slug (no `reasoningEffort`),
 * while a DSH catalog provider never carries the agy-only `totalTimeoutSec`.
 */
function candidateProviderSwitch(
  provider: string,
  candidate: any,
  providerOptions: RoutingProviderOption[],
  dshCatalog: any[],
): Record<string, any> {
  const models = providerOptions.find(item => item.provider === provider)?.models ?? []
  const model = models.some(item => item.model === candidate.model) ? candidate.model : (models[0]?.model ?? '')
  const next: Record<string, any> = { ...candidate, provider, model }
  if (dshCatalog.some(entry => String(entry?.provider ?? '') === provider)) delete next.totalTimeoutSec
  else delete next.reasoningEffort
  return next
}

function bindingText(value: any): string {
  if (!value) return '—'
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    const provider = value.provider ? String(value.provider) : ''
    const model = value.model ? String(value.model) : ''
    if (provider || model) return `${provider}/${model}`
  }
  return '—'
}

function nextSwitchText(value: any): string {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toLocaleString() : '—'
}

/** Read-only per-role routing summary as reported by the Host (`config.routing`). */
function RoutingSummary({ routing }: { routing: Record<string, any> }) {
  const rows = Object.entries(routing).filter(([, summary]) => Boolean(summary) && typeof summary === 'object')
  return (
    <article className="dsh-pure-workflow">
      <div className="dsh-pure-workflow-copy">
        <div className="dsh-pure-section-title">当前生效摘要（只读）</div>
        <p className="dsh-pure-section-hint">由 Host 在 config/get 中按当前时间计算；仅供查看，不会随保存回传给 config/save。「首选候选」按角色 + 逻辑模型计算，不是会话级——实际派发还会叠加父会话 id，同一会话内恒定。</p>
      </div>
      {rows.length === 0 ? (
        <p className="dsh-pure-inline-note">当前没有角色使用「按模型路由」。</p>
      ) : (
        <div className="dsh-pure-table-wrap">
          <table className="dsh-pure-table">
            <thead>
              <tr>
                <th>角色</th>
                <th>逻辑模型</th>
                <th>生效路由</th>
                <th>首选候选</th>
                <th>本次解析</th>
                <th>下次切换</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([role, summary]) => (
                <tr key={role}>
                  <td>{roleLabel(role)}</td>
                  {summary.error
                    ? <td colSpan={5}>{String(summary.error)}</td>
                    : (
                      <>
                        <td>{summary.logicalModel ? String(summary.logicalModel) : '—'}</td>
                        <td>{summary.activeRoute ? String(summary.activeRoute) : '—'}</td>
                        <td>
                          {bindingText(summary.preferred)}
                          {Array.isArray(summary.candidates) && summary.candidates.length > 1
                            ? `（共 ${summary.candidates.length} 个候选）`
                            : ''}
                        </td>
                        <td>{bindingText(summary.resolved)}</td>
                        <td>{nextSwitchText(summary.nextSwitchAt)}</td>
                      </>
                    )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </article>
  )
}

interface LogicalModelCardProps {
  name: string
  entry: any
  issues: RoutingIssue[]
  providerOptions: RoutingProviderOption[]
  dshCatalog: any[]
  onRename: (nextName: string) => boolean
  onDelete: () => void
  onChangeEntry: (nextEntry: any) => void
}

function LogicalModelCard({
  name,
  entry,
  issues,
  providerOptions,
  dshCatalog,
  onRename,
  onDelete,
  onChangeEntry,
}: LogicalModelCardProps) {
  const [nameDraft, setNameDraft] = useState(name)
  const [nameHint, setNameHint] = useState<string | null>(null)
  const routes: any[] = Array.isArray(entry?.routes) ? entry.routes : []

  const commitName = () => {
    const next = nameDraft.trim()
    if (next === name) {
      setNameDraft(name)
      setNameHint(null)
      return
    }
    if (next === '') {
      setNameDraft(name)
      setNameHint('逻辑模型名不能为空')
      return
    }
    if (!onRename(next)) {
      setNameDraft(name)
      setNameHint(`逻辑模型「${next}」已存在`)
      return
    }
    setNameHint(null)
  }

  const replaceRoutes = (nextRoutes: any[]) => onChangeEntry({ ...entry, routes: nextRoutes })
  const setTimeZone = (value: string) => {
    const next: Record<string, any> = { ...entry }
    if (value === '') delete next.timeZone
    else next.timeZone = value
    onChangeEntry(next)
  }
  const updateRouteField = (index: number, key: string, value: unknown) => {
    replaceRoutes(routes.map((route, i) => {
      if (i !== index) return route
      const next: Record<string, any> = { ...route }
      if (value === undefined) delete next[key]
      else next[key] = value
      return next
    }))
  }
  const updateCandidate = (ri: number, ci: number, patch: (candidate: any) => any) => {
    const candidates: any[] = Array.isArray(routes[ri]?.candidates) ? routes[ri].candidates : []
    updateRouteField(ri, 'candidates', candidates.map((item, i) => (i === ci ? patch(item) : item)))
  }
  const toggleDay = (ri: number, day: number) => {
    const days: number[] = Array.isArray(routes[ri]?.days) ? routes[ri].days : []
    const next = days.includes(day) ? days.filter(item => item !== day) : [...days, day].sort((a, b) => a - b)
    updateRouteField(ri, 'days', next.length > 0 ? next : undefined)
  }

  return (
    <div className="dsh-pure-card" data-logical-model={name}>
      <header className="dsh-pure-card-head">
        <span className="dsh-pure-role-name">逻辑模型</span>
        <code className="dsh-pure-role-key">{name}</code>
        <button type="button" className="dsh-pure-btn" onClick={onDelete}>删除逻辑模型</button>
      </header>

      <div className="dsh-pure-workflow-fields">
        <label className="dsh-pure-field">
          <span className="dsh-pure-label">逻辑模型名</span>
          <input
            className="dsh-pure-input"
            type="text"
            value={nameDraft}
            onChange={e => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={e => { if (e.key === 'Enter') commitName() }}
          />
        </label>
        <label className="dsh-pure-field">
          <span className="dsh-pure-label">时区（可选，留空 = Host 本地时区）</span>
          <input
            className="dsh-pure-input"
            type="text"
            placeholder="Asia/Shanghai"
            value={typeof entry?.timeZone === 'string' ? entry.timeZone : ''}
            onChange={e => setTimeZone(e.target.value)}
          />
        </label>
      </div>
      {nameHint && <span className="dsh-pure-inline-note dsh-pure-inline-note--warn">{nameHint}</span>}

      {routes.length === 0 && (
        <span className="dsh-pure-inline-note dsh-pure-inline-note--warn">该逻辑模型没有路由（routes 不能为空）。</span>
      )}

      {routes.map((route, ri) => {
        const isFallback = routingRouteIsFallback(route)
        const days: number[] = Array.isArray(route?.days) ? route.days : []
        const windows: any[] = Array.isArray(route?.windows) ? route.windows : []
        const candidates: any[] = Array.isArray(route?.candidates) ? route.candidates : []
        return (
          <div key={ri} className="dsh-pure-card" data-route={ri}>
            <header className="dsh-pure-card-head">
              <span className="dsh-pure-role-name">路由 {ri + 1}</span>
              {isFallback && <span className="dsh-pure-static-tag">兜底路由</span>}
              <button
                type="button"
                className="dsh-pure-btn"
                onClick={() => replaceRoutes(moveItem(routes, ri, -1))}
                disabled={ri === 0}
                title="上移路由"
              >
                ↑
              </button>
              <button
                type="button"
                className="dsh-pure-btn"
                onClick={() => replaceRoutes(moveItem(routes, ri, 1))}
                disabled={ri === routes.length - 1}
                title="下移路由"
              >
                ↓
              </button>
              <button
                type="button"
                className="dsh-pure-btn"
                onClick={() => replaceRoutes(routes.filter((_, i) => i !== ri))}
              >
                删除路由
              </button>
            </header>
            <span className="dsh-pure-inline-note">
              {isFallback
                ? '兜底路由：既无星期也无时间段，其它路由都不命中时使用；必须唯一且位于末位。'
                : '按星期与时间段命中（星期与时间段同时设置时需两者都命中）。'}
            </span>

            <div className="dsh-pure-workflow-fields">
              <label className="dsh-pure-field">
                <span className="dsh-pure-label">路由名（可选，仅用于展示 / 日志）</span>
                <input
                  className="dsh-pure-input"
                  type="text"
                  placeholder="weekday-peak"
                  value={typeof route?.name === 'string' ? route.name : ''}
                  onChange={e => updateRouteField(ri, 'name', e.target.value === '' ? undefined : e.target.value)}
                />
              </label>
            </div>

            <div className="dsh-pure-field">
              <span className="dsh-pure-label">星期（不选 = 任意天）</span>
              <div className="dsh-pure-actions">
                {ROUTING_DAY_LABELS.map((label, index) => (
                  <label key={label} className="dsh-pure-static-tag">
                    <input
                      type="checkbox"
                      checked={days.includes(index + 1)}
                      onChange={() => toggleDay(ri, index + 1)}
                    />
                    {`周${label}`}
                  </label>
                ))}
              </div>
            </div>

            <div className="dsh-pure-field">
              <span className="dsh-pure-label">时间段（HH:MM，左闭右开；起 &gt; 止 = 跨午夜；不设 = 全天）</span>
              {windows.map((window, wi) => (
                <div key={wi} className="dsh-pure-workflow-fields">
                  <label className="dsh-pure-field">
                    <span className="dsh-pure-label">开始</span>
                    <input
                      className="dsh-pure-input"
                      type="text"
                      placeholder="09:00"
                      value={String(window?.[0] ?? '')}
                      onChange={e => updateRouteField(ri, 'windows', windows.map((item, i) => (
                        i === wi ? [e.target.value, String(item?.[1] ?? '')] : item
                      )))}
                    />
                  </label>
                  <label className="dsh-pure-field">
                    <span className="dsh-pure-label">结束</span>
                    <input
                      className="dsh-pure-input"
                      type="text"
                      placeholder="18:00"
                      value={String(window?.[1] ?? '')}
                      onChange={e => updateRouteField(ri, 'windows', windows.map((item, i) => (
                        i === wi ? [String(item?.[0] ?? ''), e.target.value] : item
                      )))}
                    />
                  </label>
                  <button
                    type="button"
                    className="dsh-pure-btn"
                    onClick={() => {
                      const next = windows.filter((_, i) => i !== wi)
                      updateRouteField(ri, 'windows', next.length > 0 ? next : undefined)
                    }}
                  >
                    删除
                  </button>
                </div>
              ))}
              <div className="dsh-pure-actions">
                <button
                  type="button"
                  className="dsh-pure-btn dsh-pure-btn--link"
                  onClick={() => updateRouteField(ri, 'windows', [...windows, ['09:00', '18:00']])}
                >
                  + 添加时间段
                </button>
              </div>
            </div>

            <div className="dsh-pure-field">
              <span className="dsh-pure-label">候选（按顺序尝试；首个为同一会话的恒定首选）</span>
              {candidates.length === 0 && (
                <span className="dsh-pure-inline-note dsh-pure-inline-note--warn">该路由没有候选（candidates 不能为空）。</span>
              )}
              {candidates.map((candidate, ci) => {
                const option = providerOptions.find(item => item.provider === candidate?.provider)
                const modelOptions = option?.models ?? []
                const effortOptions = dshCatalog.some(entry => String(entry?.provider ?? '') === String(candidate?.provider ?? ''))
                  ? dshReasoningOptions(dshCatalog, String(candidate?.provider ?? ''), String(candidate?.model ?? ''))
                  : null
                const currentEffort = typeof candidate?.reasoningEffort === 'string' ? candidate.reasoningEffort : ''
                return (
                  <div key={ci} className="dsh-pure-card" data-candidate={ci}>
                    <header className="dsh-pure-card-head">
                      <span className="dsh-pure-role-name">候选 {ci + 1}</span>
                      <button
                        type="button"
                        className="dsh-pure-btn"
                        onClick={() => updateRouteField(ri, 'candidates', moveItem(candidates, ci, -1))}
                        disabled={ci === 0}
                        title="上移候选"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="dsh-pure-btn"
                        onClick={() => updateRouteField(ri, 'candidates', moveItem(candidates, ci, 1))}
                        disabled={ci === candidates.length - 1}
                        title="下移候选"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="dsh-pure-btn"
                        onClick={() => updateRouteField(ri, 'candidates', candidates.filter((_, i) => i !== ci))}
                      >
                        删除
                      </button>
                    </header>
                    <div className="dsh-pure-workflow-fields">
                      <label className="dsh-pure-field">
                        <span className="dsh-pure-label">Provider</span>
                        <select
                          className="dsh-pure-input"
                          value={String(candidate?.provider ?? '')}
                          onChange={e => updateCandidate(
                            ri,
                            ci,
                            item => candidateProviderSwitch(e.target.value, item, providerOptions, dshCatalog),
                          )}
                        >
                          {!candidate?.provider && <option value="">未选择 Provider</option>}
                          {providerOptions.map(item => (
                            <option key={item.provider} value={item.provider}>{item.providerName}</option>
                          ))}
                          {candidate?.provider && !option && (
                            <option value={candidate.provider}>{`${candidate.provider}（不在当前模型目录）`}</option>
                          )}
                        </select>
                      </label>
                      <label className="dsh-pure-field">
                        <span className="dsh-pure-label">模型</span>
                        {modelOptions.length > 0 ? (
                          <select
                            className="dsh-pure-input"
                            value={String(candidate?.model ?? '')}
                            onChange={e => updateCandidate(ri, ci, item => ({ ...item, model: e.target.value }))}
                          >
                            {!candidate?.model && <option value="">未选择模型</option>}
                            {candidate?.model && !modelOptions.some(item => item.model === candidate.model) && (
                              <option value={candidate.model}>{`${candidate.model}（不在当前模型目录）`}</option>
                            )}
                            {modelOptions.map(item => (
                              <option key={item.model} value={item.model}>{item.modelName}</option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className="dsh-pure-input"
                            type="text"
                            placeholder="未读取到该 Provider 的模型目录，可手动填写"
                            value={String(candidate?.model ?? '')}
                            onChange={e => updateCandidate(ri, ci, item => ({ ...item, model: e.target.value }))}
                          />
                        )}
                      </label>
                      <label className="dsh-pure-field">
                        <span className="dsh-pure-label">推理深度</span>
                        {effortOptions ? (
                          <select
                            className="dsh-pure-input"
                            value={currentEffort}
                            onChange={e => updateCandidate(ri, ci, item => ({ ...item, reasoningEffort: e.target.value }))}
                          >
                            <option value="">随角色</option>
                            {currentEffort !== '' && !effortOptions.includes(currentEffort) && (
                              <option value={currentEffort}>{`${currentEffort}（当前模型不支持）`}</option>
                            )}
                            {effortOptions.map(effort => (
                              <option key={effort} value={effort}>{effort}</option>
                            ))}
                          </select>
                        ) : (
                          <input className="dsh-pure-input" value="随模型档位" disabled readOnly />
                        )}
                      </label>
                    </div>
                  </div>
                )
              })}
              <div className="dsh-pure-actions">
                <button
                  type="button"
                  className="dsh-pure-btn dsh-pure-btn--link"
                  onClick={() => updateRouteField(ri, 'candidates', [...candidates, defaultCandidate(providerOptions)])}
                >
                  + 添加候选
                </button>
              </div>
            </div>
          </div>
        )
      })}

      <div className="dsh-pure-actions">
        <button type="button" className="dsh-pure-btn" onClick={() => replaceRoutes([...routes, { candidates: [defaultCandidate(providerOptions)] }])}>
          + 添加路由
        </button>
      </div>

      {issues.length > 0 && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          {issues.map(issue => <span key={issue.message}>{issue.message}</span>)}
        </div>
      )}
    </div>
  )
}

export function ModelRoutingSettings({ models, routing, dshCatalog, agyCatalog, onChange }: ModelRoutingSettingsProps) {
  const safeModels = models && typeof models === 'object' && !Array.isArray(models) ? models : {}
  const entries = useMemo(() => Object.entries(safeModels), [safeModels])
  const providerOptions = useMemo(() => buildRoutingProviderOptions(dshCatalog, agyCatalog), [dshCatalog, agyCatalog])
  const issues = useMemo(() => validateLogicalModels(safeModels), [safeModels])
  const blockIssues = issues.filter(issue => issue.model === '')

  const addModel = () => {
    let index = entries.length + 1
    let name = `new-model-${index}`
    while (Object.hasOwn(safeModels, name)) {
      index += 1
      name = `new-model-${index}`
    }
    onChange({ ...safeModels, [name]: { routes: [{ candidates: [defaultCandidate(providerOptions)] }] } })
  }

  return (
    <>
      <div className="dsh-pure-section-head">
        <span className="dsh-pure-section-title">模型路由（逻辑模型 → 时间段 → 供应商）</span>
        <span className="dsh-pure-section-hint">
          角色 Provider 选「按模型路由」后，派发时按这里的 routes / candidates 解析真实供应商；兜底路由必须唯一且位于末位。
        </span>
      </div>

      {routing && typeof routing === 'object' && <RoutingSummary routing={routing} />}

      {blockIssues.length > 0 && (
        <div className="dsh-pure-alert dsh-pure-alert--error" role="alert">
          {blockIssues.map(issue => <span key={issue.message}>{issue.message}</span>)}
        </div>
      )}

      <div className="dsh-pure-actions">
        <button type="button" className="dsh-pure-btn" onClick={addModel}>+ 添加逻辑模型</button>
      </div>

      {entries.length === 0 ? (
        <p className="dsh-pure-inline-note">
          当前未定义逻辑模型：没有 models 时，全部角色保持直连 Provider，行为与之前一致。
        </p>
      ) : (
        entries.map(([name, entry]) => (
          <LogicalModelCard
            key={name}
            name={name}
            entry={entry}
            issues={issues.filter(issue => issue.model === name)}
            providerOptions={providerOptions}
            dshCatalog={dshCatalog}
            onRename={nextName => {
              if (Object.hasOwn(safeModels, nextName)) return false
              onChange(renameLogicalModel(safeModels, name, nextName))
              return true
            }}
            onDelete={() => {
              const next = { ...safeModels }
              delete next[name]
              onChange(next)
            }}
            onChangeEntry={nextEntry => onChange({ ...safeModels, [name]: nextEntry })}
          />
        ))
      )}
    </>
  )
}
