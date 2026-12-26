/**
 * Single role configuration card for `RoleModelSettings.tsx`.
 */
import React from 'react'
import type { RoleMeta } from './role-meta.ts'
import {
  PUREAGY_EFFORT,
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
  agyModels: string[]
  agyError: string | null
  numericDrafts: Record<string, string>
  modelsReady: boolean
  numericInvalid: (key: string) => boolean
  onUpdateRoleField: (role: string, patch: Record<string, unknown>) => void
  onUpdateNumericDraft: (key: string, raw: string, commit: (value: number) => void) => void
}

export function RoleCard({
  meta,
  rc,
  dshCatalog,
  dshAuthorizedKeys,
  dshGroups,
  agyModels,
  agyError,
  numericDrafts,
  modelsReady,
  numericInvalid,
  onUpdateRoleField,
  onUpdateNumericDraft,
}: RoleCardProps) {
  if (!rc) {
    return (
      <article className={`dsh-pure-card dsh-pure-role--${meta.key}`} data-role={meta.key}>
        <header className="dsh-pure-card-head">
          <span className="dsh-pure-role-dot" aria-hidden="true" />
          <span className="dsh-pure-role-name">{meta.label}</span>
          <code className="dsh-pure-role-key">{meta.key}</code>
        </header>
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          当前配置缺少此角色的字段，请点击「重新加载」；若仍缺失，请检查 Host 插件版本。
        </div>
      </article>
    )
  }

  const allowPureagy = meta.pureagy
  const isDshInherit = rc.provider === 'inherit' && rc.model === 'inherit'
  const dshCurrentRouteKey = encodeDshRoute(String(rc.provider ?? ''), String(rc.model ?? ''))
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

  return (
    <article className={`dsh-pure-card dsh-pure-role--${meta.key}`} data-role={meta.key}>
      <header className="dsh-pure-card-head">
        <span className="dsh-pure-role-dot" aria-hidden="true" />
        <span className="dsh-pure-role-name">{meta.label}</span>
        <code className="dsh-pure-role-key">{meta.key}</code>
      </header>
      <p className="dsh-pure-role-desc">{meta.desc}</p>

      <div className="dsh-pure-runner-line">
        <span className="dsh-pure-label" id={`dsh-pure-runner-${meta.key}`}>执行器</span>
        {allowPureagy ? (
          <div className="dsh-pure-segmented" role="group" aria-labelledby={`dsh-pure-runner-${meta.key}`}>
            <button
              type="button"
              className="dsh-pure-seg"
              aria-pressed={rc.runner === 'dsh_subagent'}
              onClick={() => onUpdateRoleField(meta.key, { runner: 'dsh_subagent' })}
            >
              DSH 子代理
            </button>
            <button
              type="button"
              className="dsh-pure-seg"
              aria-pressed={rc.runner === 'pureagy'}
              onClick={() => onUpdateRoleField(meta.key, { runner: 'pureagy' })}
            >
              PureAGY
            </button>
          </div>
        ) : (
          <div>
            <span className="dsh-pure-static-tag">DSH 子代理</span>
            <span className="dsh-pure-static-note">固定</span>
          </div>
        )}
      </div>

      {rc.runner === 'dsh_subagent' ? (
        <>
          <label className="dsh-pure-field">
            <span className="dsh-pure-label">模型</span>
            <select
              className="dsh-pure-input"
              value={isDshInherit ? 'inherit' : dshCurrentRouteKey}
              onChange={e => {
                const route = decodeDshRoute(e.target.value)
                if (!route) return
                const nextOptions = dshReasoningOptions(dshCatalog, route.provider, route.model)
                const nextEffort = effortForRouteOptions(nextOptions, rc.reasoningEffort)
                onUpdateRoleField(meta.key, { provider: route.provider, model: route.model, reasoningEffort: nextEffort })
              }}
            >
              <option value="inherit">与父 Agent 相同（inherit，继承主代理）</option>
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
            {!isDshInherit && modelsReady && !dshCurrentRouteAuthorized && (
              <span className="dsh-pure-inline-note dsh-pure-inline-note--warn">
                当前配置的模型不在官方「子智能体」授权列表中，派发时会被拒绝；请改选已授权模型或在 插件 → 子智能体 中勾选它。
              </span>
            )}
          </label>
          <label className="dsh-pure-field">
            <span className="dsh-pure-label">推理深度</span>
            <select
              className="dsh-pure-input"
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
          <label className="dsh-pure-field">
            <span className="dsh-pure-label">PureAGY 模型</span>
            {/* A datalist filters its options by the current input value (Chromium
                splits it into word tokens), so an already-filled slug hides the rest
                of the catalog. A `<select>` lists every slug; without a catalog
                (`agy` not installed / offline) fall back to the free-text input. */}
            {agyModels.length > 0 ? (
              <select
                className="dsh-pure-input"
                value={rc.model}
                onChange={e => onUpdateRoleField(meta.key, { model: e.target.value })}
              >
                <option value="">留空使用 agy 默认模型</option>
                {/* Keep a configured value that is not in the catalog selectable (and
                    visible) instead of silently showing the first option. */}
                {rc.model && !agyModels.includes(rc.model) && (
                  <option value={rc.model}>{rc.model}（不在当前模型目录）</option>
                )}
                {agyModels.map((slug: string) => (
                  <option key={slug} value={slug}>{slug}</option>
                ))}
              </select>
            ) : (
              <input
                className="dsh-pure-input"
                type="text"
                value={rc.model}
                placeholder="留空使用 agy 默认模型"
                onChange={e => onUpdateRoleField(meta.key, { model: e.target.value })}
              />
            )}
            {/* Only meaningful while the free-text fallback is rendered. */}
            {agyModels.length === 0 && (
              <span className="dsh-pure-inline-note dsh-pure-inline-note--warn">
                {agyError
                  ? '模型目录暂不可用，可手动填写模型名（如 gemini-…-high）。'
                  : '未读取到 agy 模型目录，可手动填写模型名（如 gemini-…-high）。'}
              </span>
            )}
          </label>
          <div className="dsh-pure-runner-line">
            <span className="dsh-pure-label">推理深度</span>
            <div>
              <span className="dsh-pure-static-tag">{PUREAGY_EFFORT}</span>
              <span className="dsh-pure-static-note">随模型名后缀（如 -high）</span>
            </div>
          </div>
          <label className="dsh-pure-field">
            <span className="dsh-pure-label">超时（秒）</span>
            <input
              className="dsh-pure-input"
              type="number"
              min={30}
              max={7200}
              aria-invalid={numericInvalid(`roles.${meta.key}.totalTimeoutSec`)}
              value={numericDrafts[`roles.${meta.key}.totalTimeoutSec`] ?? String(rc.totalTimeoutSec)}
              onChange={e => onUpdateNumericDraft(
                `roles.${meta.key}.totalTimeoutSec`,
                e.target.value,
                value => onUpdateRoleField(meta.key, { totalTimeoutSec: value }),
              )}
            />
          </label>
        </>
      )}
    </article>
  )
}
