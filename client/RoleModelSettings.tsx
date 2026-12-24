/**
 * DSH-Pure role model settings page (`RoleModelSettings.tsx`).
 *
 * Rendered from the Plugins page bundle card via `plugins.bundle.config`,
 * backed by the owner-only Host RPC channel `/dsh-pure` (`config/get`,
 * `config/save`, `models/list`). It loads the configuration on mount so the
 * form is visible immediately; the model catalog loads independently and never
 * blocks editing or saving.
 *
 * Layout: three core scenarios — 设计 (design + designReview), 开发 (dev +
 * review), 独立审查 (standaloneReview) — plus the workflow rounds card and the
 * read-only support roles (scout, research).
 *
 * Runner constraints stay enforced here and on the Host:
 *  - `dev` / `scout` / `research`: `dsh_subagent` only.
 *  - `design` / `designReview` / `review` / `standaloneReview`: `pureagy` or
 *    `dsh_subagent`.
 *  - pureagy couples model and reasoning effort: the agy model slug carries its
 *    tier suffix, so pureagy roles are pinned to `reasoningEffort: inherit` and
 *    only `dsh_subagent` roles expose the effort selector.
 *  - `delegate_review` selects `designReview` (stage "design"), `review`
 *    (stage "dev") or `standaloneReview` (stage omitted / "standalone").
 */
import React, { useState, useCallback, useEffect } from 'react'
import type { HostSettingsRpcClient } from './index.tsx'
import {
  numericRuleFor,
  isValidNumericText,
  isActiveNumericDraft,
  listInvalidNumericDrafts,
} from './numeric-drafts.js'

interface RoleMeta {
  key: string
  label: string
  desc: string
  core: boolean
  pureagy: boolean
}

const ROLE_META: readonly RoleMeta[] = [
  { key: 'design', label: '设计', desc: '架构与方案设计', core: true, pureagy: true },
  { key: 'designReview', label: '设计审查', desc: '评审设计文档与契约', core: true, pureagy: true },
  { key: 'dev', label: '开发', desc: '编码实现与测试', core: true, pureagy: false },
  { key: 'review', label: '开发审查', desc: '审查实现与代码终审', core: true, pureagy: true },
  { key: 'standaloneReview', label: '独立审查', desc: '不绑定设计/开发的独立审查任务', core: true, pureagy: true },
  { key: 'scout', label: '侦察', desc: '本地只读快速侦察', core: false, pureagy: false },
  { key: 'research', label: '调研', desc: '只读联网深度调研', core: false, pureagy: false },
]
const AUX_ROLES = ROLE_META.filter(role => !role.core)

interface ScenarioMeta {
  key: string
  title: string
  hint: string
  roles: readonly RoleMeta[]
}

function roleMeta(key: string): RoleMeta {
  return ROLE_META.find(meta => meta.key === key) as RoleMeta
}

const SCENARIOS: readonly ScenarioMeta[] = [
  { key: 'design', title: '设计', hint: '设计模型 + 对应的设计审查模型', roles: [roleMeta('design'), roleMeta('designReview')] },
  { key: 'dev', title: '开发', hint: '开发模型 + 对应的开发审查模型', roles: [roleMeta('dev'), roleMeta('review')] },
  { key: 'standaloneReview', title: '独立审查', hint: '单独发起的审查任务（delegate_review 不带 stage）', roles: [roleMeta('standaloneReview')] },
]
const DSH_EFFORTS = ['inherit', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const PUREAGY_EFFORT = 'inherit'

interface DshModelOption {
  model: string
  modelName: string
  authorized: boolean
}

interface DshModelGroup {
  provider: string
  providerName: string
  models: DshModelOption[]
}

/** Encode one exact Host route for a `<select>` value; `inherit` stays literal. */
function encodeDshRoute(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

function decodeDshRoute(value: string): { provider: string; model: string } | null {
  if (value === 'inherit') return { provider: 'inherit', model: 'inherit' }
  try {
    const parsed = JSON.parse(value)
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { provider: parsed[0], model: parsed[1] }
    }
  } catch {}
  return null
}

/**
 * Reasoning-effort choices for one DSH route: the live adapter efforts from the
 * Host catalog, minus the retired `off` level. DSH subagent roles default to
 * `high`, so an unrecognized or unsupported saved value falls back to `high`.
 */
function dshReasoningOptions(catalog: any[], provider: string, model: string): string[] {
  if (provider === 'inherit' && model === 'inherit') return DSH_EFFORTS
  const entry = catalog.find((item: any) => String(item?.provider ?? '') === provider && String(item?.model ?? '') === model)
  const supported = new Set(
    (Array.isArray(entry?.reasoningEfforts) ? entry.reasoningEfforts : [])
      .map((effort: any) => String(effort?.id ?? ''))
      .filter((id: string) => id.length > 0 && id.toLowerCase() !== 'off' && DSH_EFFORTS.includes(id)),
  )
  if (supported.size === 0) return DSH_EFFORTS
  return DSH_EFFORTS.filter(effort => effort === 'inherit' || supported.has(effort))
}

function snapshotConfig(config: any): string {
  try {
    return JSON.stringify({
      roles: config?.roles ?? {},
      workflow: config?.workflow ?? {},
    })
  } catch {
    return ''
  }
}

export function RoleModelSettings({ rpc }: { rpc: HostSettingsRpcClient }) {
  const [config, setConfig] = useState<any>(null)
  const [models, setModels] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [modelsLoading, setModelsLoading] = useState(true)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'success' | 'warn'; text: string } | null>(null)
  const [baseline, setBaseline] = useState<string>('')
  // Keep raw numeric text while editing so clearing a field never writes 0/NaN;
  // validity gates Save instead.
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({})

  const loadConfig = useCallback(async () => {
    setLoading(true)
    setError(null)
    setNotice(null)
    try {
      const cfg = await rpc.getConfig()
      setConfig(cfg)
      setBaseline(snapshotConfig(cfg))
      setNumericDrafts({})
    } catch (err: any) {
      setError(err?.message ?? String(err))
    } finally {
      setLoading(false)
    }
  }, [rpc])

  const loadModels = useCallback(async () => {
    setModelsLoading(true)
    setModelsError(null)
    try {
      const mdl = await rpc.listModels()
      setModels(mdl)
    } catch (err: any) {
      setModelsError(err?.message ?? String(err))
    } finally {
      setModelsLoading(false)
    }
  }, [rpc])

  const refreshAll = useCallback(() => {
    // Config and catalog are independent: a slow `agy models` subprocess must
    // never delay showing the form.
    void loadConfig()
    void loadModels()
  }, [loadConfig, loadModels])

  useEffect(() => {
    void loadConfig()
    void loadModels()
  }, [loadConfig, loadModels])

  const updateRoleField = (role: string, patch: Record<string, unknown>) => {
    if (patch.runner !== undefined && patch.runner !== 'pureagy') {
      // Drop the now-hidden timeout draft when leaving pureagy; otherwise an
      // empty/invalid value would keep Save disabled with no visible field.
      setNumericDrafts(prev => {
        const key = `roles.${role}.totalTimeoutSec`
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    }
    setNotice(null)
    setConfig((prev: any) => {
      if (!prev) return prev
      const current = prev.roles[role]
      const nextRunner = (patch.runner ?? current.runner) as string
      let nextRole: Record<string, unknown>
      if (nextRunner === 'pureagy') {
        // pureagy model and reasoning effort travel together (slug suffix).
        nextRole = {
          runner: 'pureagy',
          model: patch.model !== undefined ? patch.model : (current.runner === 'pureagy' ? current.model : ''),
          reasoningEffort: 'inherit',
          totalTimeoutSec: patch.totalTimeoutSec ?? (current.runner === 'pureagy' ? current.totalTimeoutSec : 1200),
        }
      } else {
        // Switching a role onto DSH subagents starts from the default effort
        // (high); an existing DSH role keeps its own choice unless it is retired.
        const rawEffort = String(patch.reasoningEffort ?? (current.runner === 'dsh_subagent' ? current.reasoningEffort : 'high'))
        nextRole = {
          runner: 'dsh_subagent',
          provider: patch.provider !== undefined ? patch.provider : (current.runner === 'dsh_subagent' ? current.provider : 'inherit'),
          model: patch.model !== undefined ? patch.model : (current.runner === 'dsh_subagent' ? current.model : 'inherit'),
          reasoningEffort: DSH_EFFORTS.includes(rawEffort) ? rawEffort : 'high',
        }
      }
      return { ...prev, roles: { ...prev.roles, [role]: nextRole } }
    })
  }

  const updateWorkflowField = (field: 'defaultDesignRounds' | 'defaultReviewRounds', value: number) => {
    setNotice(null)
    setConfig((prev: any) => {
      if (!prev) return prev
      return {
        ...prev,
        workflow: {
          ...(prev.workflow ?? { defaultDesignRounds: 2, defaultReviewRounds: 2 }),
          [field]: value,
        },
      }
    })
  }

  const updateNumericDraft = (key: string, raw: string, commit: (value: number) => void) => {
    setNumericDrafts(prev => ({ ...prev, [key]: raw }))
    const rule = numericRuleFor(key)
    if (rule && isValidNumericText(raw, rule)) {
      commit(Number(raw))
    }
  }

  const handleSave = async () => {
    if (!config || saving) return
    const invalidKeys = listInvalidNumericDrafts(numericDrafts, config)
    if (invalidKeys.length > 0) {
      setError(`存在未完成或非法的数字输入（${invalidKeys.join('、')}），请修正后再保存。`)
      return
    }
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await rpc.saveConfig({
        roles: config.roles,
        workflow: config.workflow,
      })
      const persisted = saved?.persisted === true
      if (saved && typeof saved === 'object' && saved.roles && saved.workflow) {
        const { persisted: _p, ...nextConfig } = saved
        setConfig(nextConfig)
        setBaseline(snapshotConfig(nextConfig))
      } else if (config) {
        setBaseline(snapshotConfig(config))
      }
      setNumericDrafts({})
      setNotice(
        persisted
          ? { kind: 'success', text: '配置已保存并热更新，无需重启或重新加载。' }
          : { kind: 'warn', text: '配置已在内存热更新，但 Host 未提供 configEditor，重启后不会保留。' },
      )
    } catch (err: any) {
      setError(err?.message ?? String(err))
    } finally {
      setSaving(false)
    }
  }

  const dshAuthorized = Array.isArray(models?.dshAuthorized) ? models.dshAuthorized : []
  const dshCatalog = Array.isArray(models?.dshCatalog) ? models.dshCatalog : []
  const dshAuthorizedSource = models?.dshAuthorizedSource ?? 'unknown'
  const dshSelectionEnabled: boolean | null = typeof models?.dshSelectionEnabled === 'boolean' ? models.dshSelectionEnabled : null
  const agyModels = Array.isArray(models?.pureagyCli?.models) ? models.pureagyCli.models : []
  const agyError = models?.pureagyCli?.error ?? null
  // DSH subagent model options mirror the official Plugins → 子智能体 page:
  // the live Host model catalog supplies provider/model display names, while
  // `subagentModelSelection` decides which exact routes are authorized.
  const dshAuthorizedKeys = new Set(dshAuthorized.map((entry: any) => encodeDshRoute(String(entry?.provider ?? ''), String(entry?.model ?? ''))))
  const dshGroupMap = new Map<string, { provider: string; providerName: string; models: Map<string, DshModelOption> }>()
  const addDshOption = (provider: string, model: string, providerName: string, modelName: string, authorized: boolean) => {
    if (!provider || !model) return
    let group = dshGroupMap.get(provider)
    if (!group) {
      group = { provider, providerName: providerName || provider, models: new Map() }
      dshGroupMap.set(provider, group)
    }
    const existing = group.models.get(model)
    if (existing) {
      if (existing.modelName === model && modelName && modelName !== model) existing.modelName = modelName
      if (authorized) existing.authorized = true
      return
    }
    group.models.set(model, { model, modelName: modelName || model, authorized })
  }
  for (const entry of dshCatalog) {
    const provider = String(entry?.provider ?? '')
    const model = String(entry?.model ?? '')
    addDshOption(
      provider,
      model,
      String(entry?.providerName ?? provider),
      String(entry?.modelName ?? model),
      dshAuthorizedKeys.has(encodeDshRoute(provider, model)),
    )
  }
  for (const entry of dshAuthorized) {
    const provider = String(entry?.provider ?? '')
    const model = String(entry?.model ?? '')
    addDshOption(provider, model, provider, entry?.label ? String(entry.label) : model, true)
  }
  const dshGroups: DshModelGroup[] = [...dshGroupMap.values()].map(group => ({
    provider: group.provider,
    providerName: group.providerName,
    models: [...group.models.values()],
  }))
  const workflow = config?.workflow ?? { defaultDesignRounds: 2, defaultReviewRounds: 2 }
  const dirty = Boolean(config) && snapshotConfig(config) !== baseline
  const invalidNumericKeys = config ? listInvalidNumericDrafts(numericDrafts, config) : []
  const saveDisabled = loading || saving || !config || !dirty || invalidNumericKeys.length > 0
  const numericInvalid = (key: string): boolean => {
    if (!config || !isActiveNumericDraft(key, config)) return false
    const raw = numericDrafts[key]
    if (raw === undefined) return false
    const rule = numericRuleFor(key)
    return rule !== null && !isValidNumericText(raw, rule)
  }

  const renderRoleCard = (meta: RoleMeta) => {
    const rc = config?.roles?.[meta.key]
    if (!rc) {
      return (
        <article key={meta.key} className={`dsh-pure-card dsh-pure-role--${meta.key}`} data-role={meta.key}>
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
    const dshEffortChoices = rc.reasoningEffort === 'off' || dshEffortOptions.includes(rc.reasoningEffort)
      ? dshEffortOptions
      : [...dshEffortOptions, rc.reasoningEffort]
    const dshEffortValue = dshEffortChoices.includes(rc.reasoningEffort) ? rc.reasoningEffort : 'high'
    return (
      <article key={meta.key} className={`dsh-pure-card dsh-pure-role--${meta.key}`} data-role={meta.key}>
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
                onClick={() => updateRoleField(meta.key, { runner: 'dsh_subagent' })}
              >
                DSH 子代理
              </button>
              <button
                type="button"
                className="dsh-pure-seg"
                aria-pressed={rc.runner === 'pureagy'}
                onClick={() => updateRoleField(meta.key, { runner: 'pureagy' })}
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
                  const nextEffort = nextOptions.includes(String(rc.reasoningEffort)) ? rc.reasoningEffort : 'high'
                  updateRoleField(meta.key, { provider: route.provider, model: route.model, reasoningEffort: nextEffort })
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
              {!isDshInherit && !dshCurrentRouteAuthorized && (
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
                onChange={e => updateRoleField(meta.key, { reasoningEffort: e.target.value })}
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
              <input
                className="dsh-pure-input"
                type="text"
                value={rc.model}
                placeholder="留空使用 agy 默认模型"
                list={`dsh-pure-agy-models-${meta.key}`}
                onChange={e => updateRoleField(meta.key, { model: e.target.value })}
              />
              <datalist id={`dsh-pure-agy-models-${meta.key}`}>
                {agyModels.map((slug: string) => <option key={slug} value={slug} />)}
              </datalist>
              {agyError && (
                <span className="dsh-pure-inline-note dsh-pure-inline-note--warn">
                  模型目录暂不可用，可手动填写模型名（如 gemini-…-high）。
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
                onChange={e => updateNumericDraft(`roles.${meta.key}.totalTimeoutSec`, e.target.value, value => updateRoleField(meta.key, { totalTimeoutSec: value }))}
              />
            </label>
          </>
        )}
      </article>
    )
  }

  return (
    <div className="dsh-pure-page">
      <div className="dsh-pure-hero">
        <div className="dsh-pure-hero-main">
          <h4 className="dsh-pure-title">模型与运行配置</h4>
          <p className="dsh-pure-subtitle">
            按设计、开发、独立审查三个场景指定模型与执行器：设计/开发各自带一个对应的审查模型。保存后立即热更新到当前 Host，不撤除正在运行的子代理限制。
          </p>
        </div>
        <div className="dsh-pure-actions">
          {loading && <span className="dsh-pure-chip"><span className="dsh-pure-spinner" aria-hidden="true" />正在加载配置…</span>}
          {!loading && modelsLoading && <span className="dsh-pure-chip"><span className="dsh-pure-spinner" aria-hidden="true" />正在加载模型目录…</span>}
          {config && !loading && dirty && <span className="dsh-pure-chip dsh-pure-chip--dirty">● 有未保存的更改</span>}
          {config && !loading && !dirty && notice === null && <span className="dsh-pure-chip dsh-pure-chip--ok">✓ 已与 Host 同步</span>}
          <button type="button" className="dsh-pure-btn" onClick={refreshAll} disabled={loading || saving} aria-busy={loading}>
            {loading ? <span className="dsh-pure-spinner" aria-hidden="true" /> : <span aria-hidden="true">↻</span>}
            重新加载
          </button>
          <button type="button" className="dsh-pure-btn dsh-pure-btn--primary" onClick={handleSave} disabled={saveDisabled} aria-busy={saving}>
            {saving && <span className="dsh-pure-spinner" aria-hidden="true" />}
            保存更改
          </button>
        </div>
      </div>

      {error && (
        <div className="dsh-pure-alert dsh-pure-alert--error" role="alert">
          <span>{error}</span>
          {!config && (
            <button type="button" className="dsh-pure-btn dsh-pure-btn--link" onClick={refreshAll} disabled={loading}>重试</button>
          )}
        </div>
      )}
      {notice && (
        <div className={`dsh-pure-alert dsh-pure-alert--${notice.kind}`} role="status">{notice.text}</div>
      )}
      {invalidNumericKeys.length > 0 && (
        <div className="dsh-pure-alert dsh-pure-alert--error" role="alert">
          存在未完成或非法的数字输入（{invalidNumericKeys.join('、')}），请修正后再保存。
        </div>
      )}
      {modelsError && (config || !error) && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          模型目录加载失败：{modelsError}。PureAGY 模型名仍可在卡片中手动填写。
        </div>
      )}
      {agyError && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          Antigravity CLI（<code>agy models</code>）不可用：{agyError}。PureAGY 角色的模型名可手动填写。
        </div>
      )}
      {models && dshSelectionEnabled === false && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          官方「子智能体」设置当前关闭了「允许 Agent 为子智能体选择模型」：DSH 子代理角色只能使用「与父 Agent 相同（inherit）」。到 插件 → 子智能体 开启并勾选模型后保存，再点「重新加载」即可在这里选择。
        </div>
      )}
      {models && dshSelectionEnabled !== false && dshAuthorized.length === 0 && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          没有读取到已授权的子智能体模型（官方「子智能体」设置未开启或 Host 未提供授权列表）：DSH 子代理角色目前只能使用「与父 Agent 相同（inherit）」。模型目录中未授权的选项在下拉框里显示为不可选。
        </div>
      )}
      {dshAuthorizedSource === 'catalog_fallback' && (
        <div className="dsh-pure-alert dsh-pure-alert--warn" role="status">
          DSH 模型列表来自通用 modelCatalog，未经过 subagentModelSelection 授权校验，仅作预览；派发时仍会按授权白名单 fail-closed 拒绝。
        </div>
      )}

      {!config && loading && (
        <>
          <div className="dsh-pure-section-head">
            <span className="dsh-pure-section-title">核心场景</span>
            <span className="dsh-pure-section-hint">正在读取 Host 配置…</span>
          </div>
          <div className="dsh-pure-grid" aria-hidden="true">
            {ROLE_META.filter(meta => meta.core).map(meta => <div key={meta.key} className="dsh-pure-skeleton" />)}
          </div>
        </>
      )}

      {!config && !loading && !error && (
        <div className="dsh-pure-alert dsh-pure-alert--error" role="status">
          未能读取 DSH-Pure 配置。请确认 Host 插件已启用并重新加载本页面，然后点击「重试」。
        </div>
      )}

      {config && (
        <>
          <div className="dsh-pure-section-head">
            <span className="dsh-pure-section-title">核心场景</span>
            <span className="dsh-pure-section-hint">设计 → 设计审查 / 开发 → 开发审查 / 独立审查</span>
          </div>
          {SCENARIOS.map(scenario => (
            <section key={scenario.key} className="dsh-pure-scenario" data-scenario={scenario.key}>
              <div className="dsh-pure-section-head">
                <span className="dsh-pure-section-title">{scenario.title}</span>
                <span className="dsh-pure-section-hint">{scenario.hint}</span>
              </div>
              <div className="dsh-pure-grid">{scenario.roles.map(renderRoleCard)}</div>
            </section>
          ))}

          <article className="dsh-pure-workflow">
            <div className="dsh-pure-workflow-copy">
              <div className="dsh-pure-section-title">工作流软预算</div>
              <p className="dsh-pure-section-hint">puredev 的默认审查轮次上限，可由任务或用户显式覆盖。</p>
            </div>
            <div className="dsh-pure-workflow-fields">
              <label className="dsh-pure-field">
                <span className="dsh-pure-label">默认设计审查轮次</span>
                <input
                  className="dsh-pure-input"
                  type="number"
                  min={1}
                  max={20}
                  aria-invalid={numericInvalid('workflow.defaultDesignRounds')}
                  value={numericDrafts['workflow.defaultDesignRounds'] ?? String(workflow.defaultDesignRounds)}
                  onChange={e => updateNumericDraft('workflow.defaultDesignRounds', e.target.value, value => updateWorkflowField('defaultDesignRounds', value))}
                />
              </label>
              <label className="dsh-pure-field">
                <span className="dsh-pure-label">默认代码终审轮次</span>
                <input
                  className="dsh-pure-input"
                  type="number"
                  min={1}
                  max={20}
                  aria-invalid={numericInvalid('workflow.defaultReviewRounds')}
                  value={numericDrafts['workflow.defaultReviewRounds'] ?? String(workflow.defaultReviewRounds)}
                  onChange={e => updateNumericDraft('workflow.defaultReviewRounds', e.target.value, value => updateWorkflowField('defaultReviewRounds', value))}
                />
              </label>
            </div>
          </article>

          <div className="dsh-pure-section-head">
            <span className="dsh-pure-section-title">辅助角色</span>
            <span className="dsh-pure-section-hint">按需启用的只读支持角色</span>
          </div>
          <div className="dsh-pure-grid">{AUX_ROLES.map(renderRoleCard)}</div>

          <p className="dsh-pure-footnote">
            Runner 说明：PureAGY 是受信任的 Host 只读执行器，仅设计/审查类角色可选，调用后返回 runId，用 pureagy_wait / pureagy_cancel 管理；PureAGY 角色的模型名后缀即推理深度（如 gemini-…-high），因此推理深度固定 inherit，只有 DSH 子代理角色可选档位。开发、侦察、调研固定使用 DSH 子代理。Agent 发起审查时用 delegate_review(stage="design") 走设计审查模型、stage="dev" 走开发审查模型，不带 stage 走独立审查模型。
          </p>
        </>
      )}
    </div>
  )
}
