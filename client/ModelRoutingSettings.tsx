/**
 * Route editor (`ModelRoutingSettings.tsx`).
 *
 * Edits `config.models`: one card per route (`models.<route>` = ordered
 * `entries[]`). Each entry is one line of rule text —
 * `<星期> <时间段> <provider>/<模型> [推理深度] [超时秒]` — parsed by
 * `client/routing-text.ts`; the order of the lines is the priority and the
 * failover chain, and at least one always-available (`* *`) entry must come
 * last. Rule times are always Beijing time (UTC+8): the config has no
 * `timeZone` field, so there is no time-zone input.
 *
 * `provider/model` choices come from the live `models/list` catalogs
 * (`dshCatalog` + `agyCatalog`) — no provider id is hardcoded here. The
 * 「添加条目」row picks one of those `provider/model` pairs and pre-fills the
 * provider's off-peak window from `client/provider-discounts.ts`, then writes
 * the generated line(s) into the rule text (still freely editable there). The
 * pick is card-local state: only 「+ 添加条目」 puts it into the rule text and
 * therefore into the saved config, so the row says whether the current pick is
 * already in the rule text instead of no-op'ing silently. Cards are keyed by a
 * stable internal id, so renaming a route never remounts it (which would reset
 * that pick and drop the input focus mid-interaction).
 *
 * The rule textarea text is owned by `RoleModelSettings` (`drafts`), so a
 * half-typed line still counts as an unsaved change and gates Save.
 *
 * The read-only `config.routing` summary (only when the Host RPC provides it)
 * is rendered for reference and is never written back to `config/save`.
 */
import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  buildRoutingProviderOptions,
  validateLogicalModels,
  type RoutingIssue,
  type RoutingProviderOption,
} from './dsh-model-helpers.ts'
import { formatRoutingEntries, insertRoutingLines, parseRoutingText } from './routing-text.ts'
import { discountPresetFor, routingEntriesForModel } from './provider-discounts.ts'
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

/** `nextSwitchAt` is an epoch ms; always render it in Beijing time like the rules. */
function nextSwitchText(value: any): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  // `hourCycle: 'h23'` (not `hour12: false`) pins midnight to 00:00 on every ICU build.
  const text = new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  return text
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
                <th>下次切换（北京）</th>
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
  name: string
  entry: any
  issues: RoutingIssue[]
  providerOptions: RoutingProviderOption[]
  drafts: Record<string, string>
  onDraftChange: (name: string, text: string) => void
  onRename: (nextName: string) => boolean
  onDelete: () => void
}

function RouteCard({
  name,
  entry,
  issues,
  providerOptions,
  drafts,
  onDraftChange,
  onRename,
  onDelete,
}: RouteCardProps) {
  const [nameDraft, setNameDraft] = useState(name)
  const [nameHint, setNameHint] = useState<string | null>(null)
  const nameHintId = useId()
  // 「添加条目」的选择：空串 = 还没手动选过，回退到当前目录的第一项。
  const [pickProvider, setPickProvider] = useState('')
  const [pickModel, setPickModel] = useState('')
  // The card keeps one React key across a rename (see `routeKey` in
  // `ModelRoutingSettings`), so the committed name can change under it — keep
  // the draft in sync (e.g. it was trimmed on commit). Typing never changes
  // `name`, so this cannot fight the input.
  useEffect(() => { setNameDraft(name); setNameHint(null) }, [name])
  const current = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}
  const entries: RouteEntryConfig[] = Array.isArray(current.entries) ? current.entries : []
  const ruleText = drafts[name] ?? formatRoutingEntries(entries)
  const ruleErrors = parseRoutingText(ruleText).errors
  const writable = providerOptions.flatMap(option => option.models.map(item => `${option.provider}/${item.model}`))
  const pickedProvider = providerOptions.find(option => option.provider === pickProvider) ?? providerOptions[0]
  const pickedModels = pickedProvider?.models ?? []
  const pickedModel = pickedModels.some(item => item.model === pickModel) ? pickModel : (pickedModels[0]?.model ?? '')
  const pickedPreset = pickedProvider && pickedModel !== ''
    ? discountPresetFor(pickedProvider.provider, pickedModel)
    : null
  // Lines 「+ 添加条目」 would write for the current pick. The pick itself is card
  // state only: nothing reaches the rule text (or the saved config) until the
  // button is pressed, so the row states that explicitly instead of silently
  // doing nothing when the line is already there (e.g. the default first entry).
  const pickLines = pickedProvider && pickedModel !== ''
    ? formatRoutingEntries(routingEntriesForModel(pickedProvider.provider, pickedModel)).split('\n').filter(line => line !== '')
    : []
  const pickLabel = pickedProvider && pickedModel !== '' ? `${pickedProvider.provider}/${pickedModel}` : ''
  const pickInRules = pickLines.length > 0 && insertRoutingLines(ruleText, pickLines) === ruleText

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

  const addEntry = () => {
    if (pickLines.length === 0 || pickInRules) return
    // Written through the rule draft, so the new lines are visible, editable,
    // and gated by the same parse/Save rules as hand-typed ones.
    onDraftChange(name, insertRoutingLines(ruleText, pickLines))
  }

  const presetHint = !pickedProvider
    ? '未读取到模型目录：请手动在规则文本里填写 provider/model。'
    : pickedPreset
      ? `${pickedPreset.label}：${pickedPreset.detail}${pickedPreset.spans.length > 0 ? '（已按此预填，可在规则文本里改）' : ''}`
      : '未收录该供应商（按 provider id / 模型名首段精确匹配），按始终可用（* *）添加；要分时优惠可在规则文本里手写时间段。'

  return (
    <div className="dsh-pure-card" data-route={name}>
      {/* The route name is the card title: naming comes first, so there is no
          「路由 1 / 路由 2」 numbering to keep in sync with the real key. */}
      <header className="dsh-pure-card-head dsh-pure-route-head">
        <label className="dsh-pure-route-name">
          <span className="dsh-pure-label">路由名</span>
          <input
            className="dsh-pure-input"
            type="text"
            value={nameDraft}
            placeholder="例如 deepseek-v4.1-flash"
            spellCheck={false}
            aria-invalid={nameHint !== null || undefined}
            aria-describedby={nameHint !== null ? nameHintId : undefined}
            onChange={e => {
              setNameDraft(e.target.value)
              if (nameHint !== null) setNameHint(null)
            }}
            onBlur={commitName}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                commitName()
              } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                setNameDraft(name)
                setNameHint(null)
              }
            }}
          />
        </label>
        <button type="button" className="dsh-pure-btn" aria-label={`删除路由 ${name}`} onClick={onDelete}>删除路由</button>
      </header>
      {nameHint && <span id={nameHintId} role="status" className="dsh-pure-inline-note dsh-pure-inline-note--warn">{nameHint}</span>}

      <label className="dsh-pure-field">
        <span className="dsh-pure-label">规则（每行一条：星期 时间段 provider/模型 [推理深度] [超时秒]；时间固定按北京时间 UTC+8）</span>
        <textarea
          className="dsh-pure-input"
          rows={Math.max(3, ruleText.split(/\r?\n/u).length, entries.length)}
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

      <div className="dsh-pure-route-add">
        <span className="dsh-pure-label">添加条目（选中供应商与模型，自动带入其优惠时段）</span>
        {providerOptions.length === 0 ? (
          <span className="dsh-pure-inline-note">{presetHint}</span>
        ) : (
          <>
            <div className="dsh-pure-route-add-row">
              <select
                className="dsh-pure-input"
                aria-label="供应商"
                value={pickedProvider?.provider ?? ''}
                onChange={e => { setPickProvider(e.target.value); setPickModel('') }}
              >
                {providerOptions.map(option => (
                  <option key={option.provider} value={option.provider}>{option.providerName}</option>
                ))}
              </select>
              <select
                className="dsh-pure-input"
                aria-label="模型"
                value={pickedModel}
                onChange={e => setPickModel(e.target.value)}
              >
                {pickedModels.map(item => (
                  <option key={item.model} value={item.model}>{item.modelName}</option>
                ))}
              </select>
              <button
                type="button"
                className="dsh-pure-btn"
                onClick={addEntry}
                disabled={pickLines.length === 0 || pickInRules}
              >
                + 添加条目
              </button>
            </div>
            {pickLabel !== '' && (
              <span className="dsh-pure-inline-note">
                {pickInRules
                  ? `「${pickLabel}」已在规则文本中，无需重复添加。`
                  : `当前选择「${pickLabel}」还没写入规则文本：点「+ 添加条目」才会加进上面的规则。`}
              </span>
            )}
            <span className="dsh-pure-inline-note">{presetHint}</span>
          </>
        )}
      </div>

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
  // Stable per-route React key: keying a card by its name means a rename
  // unmounts and remounts it, which silently drops the card's own 「添加条目」
  // selection (it falls back to the first catalog provider) and the name input
  // focus — and a click whose mousedown triggered the rename hits a detached
  // button, so the picked entry never reaches the rule text. The key moves with
  // the rename instead.
  const routeKeysRef = useRef(new Map<string, string>())
  const nextRouteKeyRef = useRef(0)
  const routeKey = (name: string): string => {
    const existing = routeKeysRef.current.get(name)
    if (existing !== undefined) return existing
    nextRouteKeyRef.current += 1
    const key = `route-${nextRouteKeyRef.current}`
    routeKeysRef.current.set(name, key)
    return key
  }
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
        entries.map(([name, entry]) => (
          <RouteCard
            key={routeKey(name)}
            name={name}
            entry={entry}
            issues={issues.filter(issue => issue.model === name)}
            providerOptions={providerOptions}
            drafts={drafts}
            onDraftChange={onDraftChange}
            onRename={nextName => {
              const accepted = onRenameRoute(name, nextName)
              // A rename keeps the card mounted: carry its stable key over so the
              // next render resolves the new name to the same instance.
              if (accepted) {
                const key = routeKeysRef.current.get(name)
                if (key !== undefined) {
                  routeKeysRef.current.delete(name)
                  routeKeysRef.current.set(nextName, key)
                }
              }
              return accepted
            }}
            onDelete={() => {
              routeKeysRef.current.delete(name)
              const next = { ...safeModels }
              delete next[name]
              onChange(next)
            }}
          />
        ))
      )}
    </>
  )
}
