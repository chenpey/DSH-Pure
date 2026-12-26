/**
 * Route editor (`ModelRoutingSettings.tsx`).
 *
 * Edits `config.models`: one card per route (`models.<route>` = optional
 * `timeZone` + ordered `entries[]`). Each entry is one line of rule text —
 * `<星期> <时间段> <provider>/<模型> [推理深度] [超时秒]` — parsed by
 * `client/routing-text.ts`; the order of the lines is the priority and the
 * failover chain, and at least one always-available (`* *`) entry must come
 * last. `provider/model` choices come from the live `models/list` catalogs
 * (`dshCatalog` + `agyCatalog`) — no provider id is hardcoded here.
 *
 * The rule textarea text is owned by `RoleModelSettings` (`drafts`), so a
 * half-typed line still counts as an unsaved change and gates Save.
 *
 * The read-only `config.routing` summary (only when the Host RPC provides it)
 * is rendered for reference and is never written back to `config/save`.
 */
import React, { useMemo, useState } from 'react'
import {
  buildRoutingProviderOptions,
  validateLogicalModels,
  type RoutingIssue,
  type RoutingProviderOption,
} from './dsh-model-helpers.ts'
import { formatRoutingEntries, parseRoutingText } from './routing-text.ts'
import { roleLabel } from './role-meta.ts'
import type { LogicalModelsConfig, RouteEntryConfig, RoleRoutingSummary } from './types.ts'

export interface ModelRoutingSettingsProps {
  models: LogicalModelsConfig
  /** Read-only Host summary (`config.routing`); absent until the Host provides it. */
  routing: Record<string, RoleRoutingSummary> | null
  dshCatalog: any[]
  agyCatalog: any[]
  /** Rule textarea drafts keyed by route name (`RoleModelSettings` owns them). */
  drafts: Record<string, string>
  onDraftChange: (name: string, text: string) => void
  /** Rename a route and carry its rule draft along; `false` when the name is taken. */
  onRenameRoute: (from: string, to: string) => boolean
  onChange: (nextModels: LogicalModelsConfig) => void
}

/** First selectable `provider/model` as the entry of a freshly added route. */
function defaultEntry(providerOptions: RoutingProviderOption[]): RouteEntryConfig[] {
  const option = providerOptions.find(item => item.models.length > 0)
  const model = option?.models[0]?.model
  return option && model ? [{ provider: option.provider, model }] : []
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
        <p className="dsh-pure-section-hint">由 Host 在 config/get 中按当前时间计算；仅供查看，不会随保存回传给 config/save。「本次解析」为当前可用条目中的第一条，「可用条目」为当前时段可用的条目数。</p>
      </div>
      {rows.length === 0 ? (
        <p className="dsh-pure-inline-note">当前没有角色使用「按模型路由」。</p>
      ) : (
        <div className="dsh-pure-table-wrap">
          <table className="dsh-pure-table">
            <thead>
              <tr>
                <th>角色</th>
                <th>路由</th>
                <th>本次解析</th>
                <th>可用条目</th>
                <th>下次切换</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([role, summary]) => (
                <tr key={role}>
                  <td>{roleLabel(role)}</td>
                  {summary.error
                    ? <td colSpan={4}>{String(summary.error)}</td>
                    : (
                      <>
                        <td>{summary.route ? String(summary.route) : '—'}</td>
                        <td>{bindingText(summary.resolved)}</td>
                        <td>{Array.isArray(summary.candidates) ? String(summary.candidates.length) : '—'}</td>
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

interface RouteCardProps {
  index: number
  name: string
  entry: any
  issues: RoutingIssue[]
  providerOptions: RoutingProviderOption[]
  drafts: Record<string, string>
  onDraftChange: (name: string, text: string) => void
  onRename: (nextName: string) => boolean
  onDelete: () => void
  onChangeEntry: (nextEntry: any) => void
}

function RouteCard({
  index,
  name,
  entry,
  issues,
  providerOptions,
  drafts,
  onDraftChange,
  onRename,
  onDelete,
  onChangeEntry,
}: RouteCardProps) {
  const [nameDraft, setNameDraft] = useState(name)
  const [nameHint, setNameHint] = useState<string | null>(null)
  const current = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}
  const entries: RouteEntryConfig[] = Array.isArray(current.entries) ? current.entries : []
  const ruleText = drafts[name] ?? formatRoutingEntries(entries)
  const ruleErrors = parseRoutingText(ruleText).errors
  const writable = providerOptions.flatMap(option => option.models.map(item => `${option.provider}/${item.model}`))

  const commitName = () => {
    const next = nameDraft.trim()
    if (next === name) {
      setNameDraft(name)
      setNameHint(null)
      return
    }
    if (next === '') {
      setNameDraft(name)
      setNameHint('路由名不能为空')
      return
    }
    if (!onRename(next)) {
      setNameDraft(name)
      setNameHint(`路由「${next}」已存在`)
      return
    }
    setNameHint(null)
  }

  const setTimeZone = (value: string) => {
    const next: Record<string, any> = { ...current }
    if (value === '') delete next.timeZone
    else next.timeZone = value
    onChangeEntry(next)
  }

  return (
    <div className="dsh-pure-card" data-route={name}>
      <header className="dsh-pure-card-head">
        <span className="dsh-pure-role-name">路由 {index + 1}</span>
        <code className="dsh-pure-role-key">{name}</code>
        <button type="button" className="dsh-pure-btn" onClick={onDelete}>删除路由</button>
      </header>

      <div className="dsh-pure-workflow-fields">
        <label className="dsh-pure-field">
          <span className="dsh-pure-label">路由名</span>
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
            value={typeof current.timeZone === 'string' ? current.timeZone : ''}
            onChange={e => setTimeZone(e.target.value)}
          />
        </label>
      </div>
      {nameHint && <span className="dsh-pure-inline-note dsh-pure-inline-note--warn">{nameHint}</span>}

      <label className="dsh-pure-field">
        <span className="dsh-pure-label">规则（每行一条：星期 时间段 provider/模型 [推理深度] [超时秒]）</span>
        <textarea
          className="dsh-pure-input"
          rows={Math.max(3, entries.length)}
          spellCheck={false}
          placeholder={'1-5 09:00-12:00 prov-a/model-b high\n* * prov-a/model-a'}
          value={ruleText}
          onChange={e => onDraftChange(name, e.target.value)}
        />
      </label>
      {ruleErrors.length > 0 && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="alert">
          {ruleErrors.map(line => <span key={line}>{line}</span>)}
        </div>
      )}

      <details className="dsh-pure-field">
        <summary className="dsh-pure-label">{`可写 provider/model（${writable.length} 个，来自当前模型目录）`}</summary>
        <div className="dsh-pure-actions">
          {writable.length === 0
            ? <span className="dsh-pure-inline-note">未读取到模型目录，可手动填写 provider/model。</span>
            : writable.map(item => <code key={item} className="dsh-pure-static-tag">{item}</code>)}
        </div>
      </details>

      {issues.length > 0 && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          {issues.map(issue => <span key={issue.message}>{issue.message}</span>)}
        </div>
      )}
    </div>
  )
}

export function ModelRoutingSettings({
  models,
  routing,
  dshCatalog,
  agyCatalog,
  drafts,
  onDraftChange,
  onRenameRoute,
  onChange,
}: ModelRoutingSettingsProps) {
  const safeModels = models && typeof models === 'object' && !Array.isArray(models) ? models : {}
  const entries = useMemo(() => Object.entries(safeModels), [safeModels])
  const providerOptions = useMemo(() => buildRoutingProviderOptions(dshCatalog, agyCatalog), [dshCatalog, agyCatalog])
  const issues = useMemo(() => validateLogicalModels(safeModels), [safeModels])
  const blockIssues = issues.filter(issue => issue.model === '')

  const addRoute = () => {
    let index = entries.length + 1
    let name = `new-route-${index}`
    while (Object.hasOwn(safeModels, name)) {
      index += 1
      name = `new-route-${index}`
    }
    onChange({ ...safeModels, [name]: { entries: defaultEntry(providerOptions) } })
  }

  return (
    <>
      <div className="dsh-pure-section-head">
        <span className="dsh-pure-section-title">模型路由（路由 → 模型 + 可用时间）</span>
        <span className="dsh-pure-section-hint">
          角色 Provider 选「按模型路由」后，派发时按这里每个路由的条目顺序解析真实供应商：顺序 = 优先级与 failover 链，当前时段可用的第一条即首选，失败顺次尝试后续可用条目；每个路由至少要有一条始终可用条目（不写星期也不写时间段，写作 * *），且必须排在最后。
        </span>
      </div>

      {routing && typeof routing === 'object' && <RoutingSummary routing={routing} />}

      {blockIssues.length > 0 && (
        <div className="dsh-pure-alert dsh-pure-alert--error" role="alert">
          {blockIssues.map(issue => <span key={issue.message}>{issue.message}</span>)}
        </div>
      )}

      <div className="dsh-pure-actions">
        <button type="button" className="dsh-pure-btn" onClick={addRoute}>+ 添加路由</button>
      </div>

      {entries.length === 0 ? (
        <p className="dsh-pure-inline-note">
          当前未定义路由：没有 models 时，全部角色保持直连 Provider，行为与之前一致。
        </p>
      ) : (
        entries.map(([name, entry], index) => (
          <RouteCard
            key={name}
            index={index}
            name={name}
            entry={entry}
            issues={issues.filter(issue => issue.model === name)}
            providerOptions={providerOptions}
            drafts={drafts}
            onDraftChange={onDraftChange}
            onRename={nextName => onRenameRoute(name, nextName)}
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
