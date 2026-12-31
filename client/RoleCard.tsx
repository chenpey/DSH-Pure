/**
 * Single role configuration card for `RoleModelSettings.tsx`.
 */
import React from 'react'
import type { RoleMeta } from './role-meta.ts'
import {
  encodeDshRoute,
  decodeDshRoute,
  dshReasoningOptions,
  resolveDshEffort,
  effortForRouteOptions,
  type DshModelGroup,
} from './dsh-model-helpers.ts'

export interface RoleCardProps {
  meta: RoleMeta
  rc: any
  dshCatalog: any[]
  dshAuthorizedKeys: Set<string>
  dshGroups: DshModelGroup[]
  agyCatalog: Array<{ model: string; modelName?: string }>
  agyStatus: { available: boolean; models?: string[]; error?: string | null } | null
  /** Keys of `config.models`: the routes a `provider: 'auto'` role can pick. */
  logicalModels: string[]
  numericDrafts: Record<string, string>
  modelsReady: boolean
  numericInvalid: (key: string) => boolean
  /** Read-only compacted-threshold line (`resolveRoleCompactionReadout`); `''` hides the row. */
  compactionReadout?: string
  onUpdateRoleField: (role: string, patch: Record<string, unknown>) => void
  onUpdateNumericDraft: (key: string, raw: string, commit: (value: number) => void) => void
}

export function RoleCard({
  meta,
  rc,
  dshCatalog,
  dshAuthorizedKeys,
  dshGroups,
  agyCatalog,
  agyStatus,
  logicalModels,
  numericDrafts,
  modelsReady,
  numericInvalid,
  compactionReadout,
  onUpdateRoleField,
  onUpdateNumericDraft,
}: RoleCardProps) {
  if (!rc) {
    return (
      <article className={`easydev-card easydev-role--${meta.key}`} data-role={meta.key}>
        <header className="easydev-card-head">
          <span className="easydev-role-dot" aria-hidden="true" />
          <span className="easydev-role-name">{meta.label}</span>
          <code className="easydev-role-key">{meta.key}</code>
        </header>
        <div className="easydev-alert easydev-alert--warn" role="status">
          当前配置缺少此角色的字段，请点击「重新加载」；若仍缺失，请检查 Host 插件版本。
        </div>
      </article>
    )
  }

  const isAgy = rc.provider === 'agy'
  const isAuto = rc.provider === 'auto'
  const providerValue = rc.provider ?? 'inherit'
  const dshProviders: Array<{ provider: string; providerName: string }> = []
  const seenProviders = new Set<string>()
  for (const entry of dshCatalog) {
    const provider = String(entry?.provider ?? '')
    if (!provider || provider === 'inherit' || provider === 'agy' || seenProviders.has(provider)) continue
    seenProviders.add(provider)
    dshProviders.push({ provider, providerName: String(entry?.providerName ?? provider) || provider })
  }
  const providerKnown = providerValue === 'inherit' || providerValue === 'agy' || providerValue === 'auto'
    || dshProviders.some(item => item.provider === providerValue)

  const isDshInherit = rc.model === 'inherit' || rc.model === ''
  const dshCurrentRouteKey = encodeDshRoute(String(rc.provider ?? ''), String(rc.model ?? ''))
  // A concrete DSH provider with a stale `'inherit'`/`''` model shows an explicit
  // empty placeholder instead of falling back to the provider's first catalog
  // model, so the user can pick (and save) a real model without a phantom selection.
  const fallbackDshModel = dshGroups.find(group => group.provider === providerValue)?.models[0]?.model ?? ''
  const dshSelectValue = providerValue === 'inherit'
    ? 'inherit'
    : isDshInherit
      ? ''
      : dshCurrentRouteKey
  const dshCurrentRouteAuthorized = dshAuthorizedKeys.has(dshCurrentRouteKey)
  const dshCurrentRouteInGroups = dshGroups.some(group => (
    group.provider === rc.provider && group.models.some(item => item.model === rc.model)
  ))
  const dshEffortOptions = dshReasoningOptions(dshCatalog, String(rc.provider ?? ''), String(rc.model ?? ''))
  // `off` is retired on the Host (migrated to `high` before config/get), so an
  // unsupported saved value is simply shown as an extra, labelled option.
  const currentEffort = resolveDshEffort(rc.reasoningEffort)
  const dshEffortChoices = dshEffortOptions.includes(currentEffort)
    ? dshEffortOptions
    : [...dshEffortOptions, currentEffort]
  const dshEffortValue = currentEffort

  const agyModels = agyCatalog.map(item => String(item.model))

  // One card-level footnote instead of notes inside a field: a note placed in
  // the `<label class="easydev-field">` grid stretches that field's row and
  // pushes the card's later rows out of line with the sibling card's, and it
  // also leaks into the control's accessible name. The 按模型路由 rules live
  // once in the 模型路由 section, so the card keeps only what is local to it.
  const cardNote = isAuto
    ? { text: '按模型路由：派发时按路由条目解析真实 Provider 与模型；本角色不设超时。', warn: false }
    : isAgy && agyModels.length === 0
      ? {
          text: agyStatus?.error || agyStatus?.available === false
            ? '模型目录暂不可用，可手动填写模型名（如 gemini-…-high）。'
            : '未读取到 agy 模型目录，可手动填写模型名（如 gemini-…-high）。',
          warn: true,
        }
      : !isAgy && !isAuto && !isDshInherit && modelsReady && !dshCurrentRouteAuthorized
        ? {
            text: '当前配置的模型不在官方「子智能体」授权列表中，派发时会被拒绝；请改选已授权模型或在 插件 → 子智能体 中勾选它。',
            warn: true,
          }
        : null

  return (
    <article className={`easydev-card easydev-role--${meta.key}`} data-role={meta.key}>
      <header className="easydev-card-head">
        <span className="easydev-role-dot" aria-hidden="true" />
        <span className="easydev-role-name">{meta.label}</span>
        <code className="easydev-role-key">{meta.key}</code>
      </header>
      <p className="easydev-role-desc">{meta.desc}</p>

      <label className="easydev-field">
        <span className="easydev-label">Provider</span>
        <select
          className="easydev-input"
          value={providerValue}
          onChange={e => onUpdateRoleField(meta.key, { provider: e.target.value })}
        >
          <option value="inherit">继承父会话</option>
          <option value="auto">按模型路由</option>
          <option value="agy">Antigravity (agy)</option>
          {dshProviders.map(item => (
            <option key={item.provider} value={item.provider}>{item.providerName}</option>
          ))}
          {!providerKnown && <option value={providerValue}>{providerValue}（当前配置）</option>}
        </select>
      </label>

      {isAgy ? (
        <>
          <label className="easydev-field">
            <span className="easydev-label">模型</span>
            {/* A datalist filters its options by the current input value (Chromium
                splits it into word tokens), so an already-filled slug hides the rest
                of the catalog. A `<select>` lists every slug; without a catalog
                fall back to the free-text input. */}
            {agyModels.length > 0 ? (
              <select
                className="easydev-input"
                value={rc.model}
                onChange={e => onUpdateRoleField(meta.key, { model: e.target.value })}
              >
                <option value="">留空使用 agy 默认模型</option>
                {/* Keep a configured value that is not in the catalog selectable (and
                    visible) instead of silently showing the first option. */}
                {rc.model && !agyModels.includes(rc.model) && (
                  <option value={rc.model}>{rc.model}（不在当前模型目录）</option>
                )}
                {agyCatalog.map(item => (
                  <option key={item.model} value={item.model}>{item.modelName || item.model}</option>
                ))}
              </select>
            ) : (
              <input
                className="easydev-input"
                type="text"
                value={rc.model}
                placeholder="留空使用 agy 默认模型"
                onChange={e => onUpdateRoleField(meta.key, { model: e.target.value })}
              />
            )}
          </label>
          {agyStatus?.available === false && (
            <div className="easydev-alert easydev-alert--warn" role="status">
              Antigravity (agy) 当前不可用{agyStatus.error ? `：${agyStatus.error}` : '（未安装或未登录）'}。
              请先在终端运行 `agy` 或 `agy acp --login` 完成登录。
            </div>
          )}
          <label className="easydev-field">
            <span className="easydev-label">推理深度</span>
            <input className="easydev-input" value="随模型档位" disabled readOnly />
          </label>
          <label className="easydev-field">
            <span className="easydev-label">超时（秒）</span>
            <input
              className="easydev-input"
              type="number"
              min={30}
              max={7200}
              aria-invalid={numericInvalid(`roles.${meta.key}.totalTimeoutSec`)}
              value={numericDrafts[`roles.${meta.key}.totalTimeoutSec`] ?? String(rc.totalTimeoutSec ?? 1200)}
              onChange={e => onUpdateNumericDraft(
                `roles.${meta.key}.totalTimeoutSec`,
                e.target.value,
                value => onUpdateRoleField(meta.key, { totalTimeoutSec: value }),
              )}
            />
          </label>
        </>
      ) : isAuto ? (
        <>
          <label className="easydev-field">
            <span className="easydev-label">路由</span>
            {/* Same rule as the agy slug field: a catalog-backed `<select>` while
                `config.models` defines at least one route, free text otherwise
                (a routing config can be typed in before it exists). */}
            {logicalModels.length > 0 ? (
              <select
                className="easydev-input"
                value={rc.model}
                onChange={e => onUpdateRoleField(meta.key, { model: e.target.value })}
              >
                <option value="">未选择路由</option>
                {rc.model && !logicalModels.includes(rc.model) && (
                  <option value={rc.model}>{rc.model}（未在模型路由中定义）</option>
                )}
                {logicalModels.map(name => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            ) : (
              <input
                className="easydev-input"
                type="text"
                value={rc.model}
                placeholder="路由名（需在模型路由中定义）"
                onChange={e => onUpdateRoleField(meta.key, { model: e.target.value })}
              />
            )}
          </label>
          <label className="easydev-field">
            <span className="easydev-label">推理深度</span>
            <select
              className="easydev-input"
              value={dshEffortValue}
              onChange={e => onUpdateRoleField(meta.key, { reasoningEffort: e.target.value })}
            >
              {dshEffortChoices.map(effort => (
                <option key={effort} value={effort}>
                  {dshEffortOptions.includes(effort) ? effort : `${effort}（当前模型不支持）`}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : (
        <>
          <label className="easydev-field">
            <span className="easydev-label">模型</span>
            <select
              className="easydev-input"
              value={dshSelectValue}
              onChange={e => {
                const route = decodeDshRoute(e.target.value)
                if (!route) return
                const nextOptions = dshReasoningOptions(dshCatalog, route.provider, route.model)
                const nextEffort = effortForRouteOptions(nextOptions, rc.reasoningEffort)
                onUpdateRoleField(meta.key, { provider: route.provider, model: route.model, reasoningEffort: nextEffort })
              }}
            >
              {providerValue === 'inherit' && <option value="inherit">与父 Agent 相同（inherit，继承主代理）</option>}
              {providerValue !== 'inherit' && isDshInherit && (
                <option value="">
                  {fallbackDshModel
                    ? '未选择模型（当前为 inherit/空，请选择具体模型）'
                    : '未选择模型（当前厂商目录为空）'}
                </option>
              )}
              {dshGroups.map(group => (
                <optgroup key={group.provider} label={group.providerName}>
                  {group.models.map(item => {
                    const routeKey = encodeDshRoute(group.provider, item.model)
                    const isCurrent = !isDshInherit && routeKey === dshCurrentRouteKey
                    return (
                      <option key={item.model} value={routeKey} disabled={!item.authorized && !isCurrent}>
                        {`${item.modelName} · ${group.providerName}${item.authorized || isCurrent ? '' : '（未授权）'}`}
                      </option>
                    )
                  })}
                </optgroup>
              ))}
              {isDshInherit || dshCurrentRouteInGroups ? null : (
                <option value={dshCurrentRouteKey}>{`${rc.provider}/${rc.model}（当前配置）`}</option>
              )}
            </select>
          </label>
          <label className="easydev-field">
            <span className="easydev-label">推理深度</span>
            <select
              className="easydev-input"
              value={dshEffortValue}
              onChange={e => onUpdateRoleField(meta.key, { reasoningEffort: e.target.value })}
            >
              {dshEffortChoices.map(effort => (
                <option key={effort} value={effort}>
                  {dshEffortOptions.includes(effort) ? effort : `${effort}（当前模型不支持）`}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {cardNote && (
        <p className={`easydev-inline-note${cardNote.warn ? ' easydev-inline-note--warn' : ''}`}>
          {cardNote.text}
        </p>
      )}
      {/* Read-only compaction readout at the card bottom: a dedicated element
          outside the `.easydev-field` grid and distinct from
          `.easydev-inline-note`, so the field rows and note alignment of every
          sibling card stay untouched. Editable thresholds live in the
          per-model table below the scenario cards. */}
      {compactionReadout && (
        <p className="easydev-card-compaction">{compactionReadout}</p>
      )}
    </article>
  )
}
