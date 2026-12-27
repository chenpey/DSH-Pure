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
 * the generated line(s) into the rule text (still freely editable there).
 * Both selects label every option with the id the rule text actually takes
 * (`routingProviderLabel` / `routingModelLabel`), so look-alike display names
 * stay distinguishable; a model whose lines are already in the rule text is
 * marked as such, and the row previews the exact line(s) 「+ 添加条目」 writes.
 * Nothing is pre-selected for the user: a freshly added route has `entries: []`
 * (an empty rule text) and both selects start on a placeholder, so neither the
 * rule text nor the row carries a catalog guess that has to be deleted before
 * adding a real entry, or that reads like the user's own choice.
 * 「+ 添加条目」 writes the pick into the rule text right away; a pick the user
 * chose but never added is reported up (`onPickChange`) so Save folds it in
 * instead of storing the previous rules unchanged, and the row says whether the
 * current pick is already in the rule text. A pick is consumed as soon as its
 * line is in the rule text (`pickStaged`), so a line deleted from the text
 * afterwards is never written back by the next save; `pickEpoch` resets the row
 * when the parent drops its staged picks (「重新加载」). Cards are keyed by a
 * stable internal id, so renaming a route never remounts it (which would reset
 * that pick and drop the input focus mid-interaction). Every rule-draft write
 * resolves a pending route-name edit first (`commitName`), so a click that
 * triggers the name blur can never write the draft under the pre-rename name.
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
  routingModelLabel,
  routingProviderLabel,
  validateLogicalModels,
  type RoutingIssue,
  type RoutingProviderOption,
} from './dsh-model-helpers.ts'
import { formatRoutingEntries, insertRoutingLines, parseRoutingText, routingLineKey, routingLineKeySet } from './routing-text.ts'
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
  /** Bumped when the parent drops its staged picks (「重新加载」). */
  pickEpoch: number
  onDraftChange: (name: string, text: string) => void
  /**
   * The card's current 「添加条目」 pick as generated rule lines (`''` = nothing
   * staged). Save folds it into the rule text, so a pick can never be dropped.
   */
  onPickChange: (name: string, staged: string) => void
  /** Rename a route and carry its rule draft along; `false` when the name is taken. */
  onRenameRoute: (from: string, to: string) => boolean
  onChange: (nextModels: LogicalModelsConfig) => void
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
  /** Bumped by 「重新加载」: reset the row's pick instead of leaving it stale. */
  pickEpoch: number
  onDraftChange: (name: string, text: string) => void
  onPickChange: (name: string, staged: string) => void
  onRename: (nextName: string) => boolean
  onDelete: () => void
}

function RouteCard({
  name,
  entry,
  issues,
  providerOptions,
  drafts,
  pickEpoch,
  onDraftChange,
  onPickChange,
  onRename,
  onDelete,
}: RouteCardProps) {
  const [nameDraft, setNameDraft] = useState(name)
  const [nameHint, setNameHint] = useState<string | null>(null)
  const nameHintId = useId()
  // 「添加条目」的选择：空串 = 还没选；不回退到目录第一项，免得下拉显示一个
  // 并非用户所选的默认值。
  const [pickProvider, setPickProvider] = useState('')
  const [pickModel, setPickModel] = useState('')
  // `true` once the user changed either select, until that pick reaches the rule
  // text (see `stagedPick` below).
  const [pickStaged, setPickStaged] = useState(false)
  // Last name this card already asked the parent to commit: the blur handler
  // and a click that triggers that blur can both run before the rename renders.
  const acceptedRenameRef = useRef<string | null>(null)
  // The card keeps one React key across a rename (see `routeKey` in
  // `ModelRoutingSettings`), so the committed name can change under it — keep
  // the draft in sync (e.g. it was trimmed on commit). Typing never changes
  // `name`, so this cannot fight the input.
  useEffect(() => { setNameDraft(name); setNameHint(null); acceptedRenameRef.current = null }, [name])
  // 「重新加载」 drops the parent's staged picks: reset the row so the card and
  // the staged state can never disagree about what a save would write.
  useEffect(() => { setPickProvider(''); setPickModel(''); setPickStaged(false) }, [pickEpoch])
  const current = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}
  const entries: RouteEntryConfig[] = Array.isArray(current.entries) ? current.entries : []
  const ruleText = drafts[name] ?? formatRoutingEntries(entries)
  const ruleErrors = parseRoutingText(ruleText).errors
  const writable = providerOptions.flatMap(option => option.models.map(item => `${option.provider}/${item.model}`))
  const pickedProvider = providerOptions.find(option => option.provider === pickProvider)
  const pickedModels = pickedProvider?.models ?? []
  const pickedModel = pickedModels.some(item => item.model === pickModel) ? pickModel : ''
  const pickedPreset = pickedProvider && pickedModel !== ''
    ? discountPresetFor(pickedProvider.provider, pickedModel)
    : null
  /** Rule lines 「+ 添加条目」 writes for one catalog model. */
  const linesForModel = (provider: string, model: string): string[] =>
    formatRoutingEntries(routingEntriesForModel(provider, model)).split('\n').filter(line => line !== '')
  // Rule lines already in the textarea, keyed exactly like `insertRoutingLines`
  // dedupes them, so "already there" and "still to write" can never disagree.
  const ruleLineKeys = useMemo(() => routingLineKeySet(ruleText), [ruleText])
  /** The lines of `lines` that 「+ 添加条目」 would still write (deduped, in order). */
  const missingLines = (lines: string[]): string[] => {
    const seen = new Set(ruleLineKeys)
    const missing: string[] = []
    for (const raw of lines) {
      const key = routingLineKey(raw)
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      missing.push(raw.trim())
    }
    return missing
  }
  // Lines 「+ 添加条目」 writes for the current pick.
  const pickLines = pickedProvider && pickedModel !== ''
    ? linesForModel(pickedProvider.provider, pickedModel)
    : []
  const pickKey = pickLines.join('\n')
  const pickLabel = pickedProvider && pickedModel !== '' ? `${pickedProvider.provider}/${pickedModel}` : ''
  const missingPickLines = missingLines(pickLines)
  // Every line of the pick is already in the rule text, so adding it would no-op.
  const pickInRules = pickLines.length > 0 && missingPickLines.length === 0
  // Model options carry the exact `provider/model` id the rule text needs (the
  // catalog display names alone are ambiguous: "… 1214" vs "… 1214 Free", or the
  // same brand through two gateways) and flag the ones already in the rule text.
  const modelChoices = pickedProvider
    ? pickedProvider.models.map(item => {
        const lines = linesForModel(pickedProvider.provider, item.model)
        return {
          model: item.model,
          label: routingModelLabel(pickedProvider.provider, item.model, item.modelName),
          inRules: lines.length > 0 && missingLines(lines).length === 0,
        }
      })
    : []
  // A pick is staged for Save only while the user's own selection is still
  // missing from the rule text: the fallback pick (first catalog entry) is not a
  // choice, and once the line landed in the rule text (「+ 添加条目」 or a save
  // that folded it in) the pick is consumed — deleting that line from the text
  // afterwards must not make the next save write it back.
  const stagedPick = pickStaged && !pickInRules ? pickKey : ''

  useEffect(() => {
    onPickChange(name, stagedPick)
    // A rename changes `name`: drop the old key and report under the new one.
    return () => onPickChange(name, '')
  }, [name, stagedPick, onPickChange])
  useEffect(() => {
    // The pick reached the rule text (or was chosen while already there): it is
    // no longer staged, even if the line is deleted from the text later.
    if (pickInRules) setPickStaged(false)
  }, [pickInRules, pickKey])

  /**
   * Commit the pending route-name edit and return the name this card's rule
   * draft must be written under. The name input commits on blur, but the click
   * on 「+ 添加条目」 is what triggers that blur, and its handler can run before
   * the rename has re-rendered the card; writing the draft under the pre-rename
   * name made `handleRoutingDraft` drop it silently (the config has no such
   * route). Deleting a route deliberately keeps `name`: the parent's `onDelete`
   * builds from the same render's `models`, so both sides stay consistent.
   */
  const commitName = (): string => {
    const next = nameDraft.trim()
    if (next === name) {
      setNameDraft(name)
      setNameHint(null)
      return name
    }
    if (next === '') {
      setNameDraft(name)
      setNameHint('路由名不能为空')
      return name
    }
    if (acceptedRenameRef.current !== next) {
      if (!onRename(next)) {
        setNameDraft(name)
        setNameHint(`路由「${next}」已存在`)
        return name
      }
      acceptedRenameRef.current = next
    }
    setNameHint(null)
    return next
  }

  const addEntry = () => {
    if (pickLines.length === 0 || pickInRules) return
    // Written through the rule draft, so the new lines are visible, editable,
    // and gated by the same parse/Save rules as hand-typed ones. The pick is
    // consumed here, so it is no longer staged for Save.
    setPickStaged(false)
    onDraftChange(commitName(), insertRoutingLines(ruleText, pickLines))
  }

  const presetHint = !pickedProvider
    ? providerOptions.length === 0
      ? '未读取到模型目录：请手动在规则文本里填写 provider/model。'
      : '选好供应商与模型后点「+ 添加条目」，条目就会写入上面的规则文本；有分时优惠的供应商会自动带入其低谷时段。'
    : pickedModel === ''
      ? '再选一个模型，然后点「+ 添加条目」。'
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
                onChange={e => { setPickProvider(e.target.value); setPickModel(''); setPickStaged(true) }}
              >
                <option value="" disabled>选择供应商</option>
                {providerOptions.map(option => (
                  <option key={option.provider} value={option.provider}>
                    {routingProviderLabel(option.provider, option.providerName)}
                  </option>
                ))}
              </select>
              <select
                className="dsh-pure-input"
                aria-label="模型"
                value={pickedModel}
                disabled={!pickedProvider}
                onChange={e => { setPickModel(e.target.value); setPickStaged(true) }}
              >
                <option value="" disabled>{pickedProvider ? '选择模型' : '先选供应商'}</option>
                {modelChoices.map(item => (
                  <option key={item.model} value={item.model}>
                    {item.inRules ? `${item.label}（已在规则文本中）` : item.label}
                  </option>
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
                  : stagedPick !== ''
                    ? `当前选择「${pickLabel}」还没写入规则文本：点「+ 添加条目」立即写入，直接保存也会一并写入。`
                    : `当前选择「${pickLabel}」还没写入规则文本：点「+ 添加条目」才会加进上面的规则。`}
              </span>
            )}
            {missingPickLines.length > 0 && (
              <span className="dsh-pure-inline-note">{`点「+ 添加条目」将写入：${missingPickLines.join('；')}`}</span>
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
  pickEpoch,
  onDraftChange,
  onPickChange,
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
    // A new route starts empty: no catalog guess lands in its rule text, so
    // nothing has to be deleted before adding the entries the user wants.
    onChange({ ...safeModels, [name]: { entries: [] } })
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
            pickEpoch={pickEpoch}
            onDraftChange={onDraftChange}
            onPickChange={onPickChange}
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
