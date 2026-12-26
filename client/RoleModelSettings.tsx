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
 * review), 独立审查 (standaloneReview) — plus the workflow card (review rounds +
 * per-session active shard cap `workflow.maxActiveShards`) and the read-only
 * support roles (scout, research).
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
import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import type { HostSettingsRpcClient } from './index.tsx'

import { ROLE_META, type RoleMeta } from './role-meta.ts'
import {
  numericRuleFor,
  isValidNumericText,
  isInvalidNumericDraft,
  listInvalidNumericDrafts,
} from './numeric-drafts.js'
import {
  DSH_EFFORTS,
  buildDshModelGroups,
  snapshotConfig,
  filterEquivalentDrafts,
  collectRunnerMemory,
  resolveDshEffort,
} from './dsh-model-helpers.ts'
import { RoleCard } from './RoleCard.tsx'
import { SettingsStatusBanners } from './SettingsStatusBanners.tsx'

const EMPTY_LIST: any[] = []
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
  const latestConfigRef = useRef<any>(null)
  latestConfigRef.current = config
  const latestDraftsRef = useRef<Record<string, string>>({})
  latestDraftsRef.current = numericDrafts
  const lastPureagyRef = useRef<Record<string, { model: string; totalTimeoutSec: number }>>({})
  const lastDshRef = useRef<Record<string, { provider: string; model: string; reasoningEffort: string }>>({})

  const loadConfig = useCallback(async () => {
    setLoading(true)
    setError(null)
    setNotice(null)
    try {
      const cfg = await rpc.getConfig()
      const memory = collectRunnerMemory(cfg)
      lastPureagyRef.current = memory.pureagy
      lastDshRef.current = memory.dsh
      setConfig(cfg)
      setBaseline(snapshotConfig(cfg))
      setNumericDrafts({})
    } catch (err: any) {
      setError(err?.message ?? String(err))
    } finally {
      setLoading(false)
    }
  }, [rpc])

  const loadModels = useCallback(async (refresh = false) => {
    setModelsLoading(true)
    setModelsError(null)
    try {
      // Cached reads return immediately; only the explicit refresh button pays
      // for a fresh `agy models` network probe (~4s).
      const mdl = await rpc.listModels(refresh ? { refresh: true } : undefined)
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

  const refreshModels = useCallback(() => {
    void loadModels(true)
  }, [loadModels])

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
    setError(null)
    setConfig((prev: any) => {
      if (!prev) return prev
      const current = prev.roles[role]
      const nextRunner = (patch.runner ?? current.runner) as string
      let nextRole: Record<string, unknown>
      if (nextRunner === 'pureagy') {
        if (current.runner === 'dsh_subagent') {
          lastDshRef.current[role] = {
            provider: String(current.provider ?? 'inherit'),
            model: String(current.model ?? 'inherit'),
            reasoningEffort: resolveDshEffort(current.reasoningEffort),
          }
        }
        // pureagy model and reasoning effort travel together (slug suffix).
        const remembered = current.runner === 'pureagy' ? null : lastPureagyRef.current[role]
        nextRole = {
          runner: 'pureagy',
          model: patch.model !== undefined ? patch.model : (current.runner === 'pureagy' ? current.model : (remembered?.model ?? '')),
          reasoningEffort: 'inherit',
          totalTimeoutSec: patch.totalTimeoutSec ?? (current.runner === 'pureagy' ? current.totalTimeoutSec : (remembered?.totalTimeoutSec ?? 1200)),
        }
        lastPureagyRef.current[role] = { model: nextRole.model as string, totalTimeoutSec: nextRole.totalTimeoutSec as number }
      } else {
        if (current.runner === 'pureagy') {
          lastPureagyRef.current[role] = {
            model: String(current.model ?? ''),
            totalTimeoutSec: current.totalTimeoutSec ?? 1200,
          }
        }
        // Switching back to a DSH subagent restores its remembered route and
        // effort (or starts from the default effort high).
        const rememberedDsh = current.runner === 'dsh_subagent' ? current : lastDshRef.current[role]
        const rawEffort = String(patch.reasoningEffort ?? (rememberedDsh ? rememberedDsh.reasoningEffort : 'high'))
        nextRole = {
          runner: 'dsh_subagent',
          provider: patch.provider !== undefined ? patch.provider : (rememberedDsh ? rememberedDsh.provider : 'inherit'),
          model: patch.model !== undefined ? patch.model : (rememberedDsh ? rememberedDsh.model : 'inherit'),
          reasoningEffort: DSH_EFFORTS.includes(rawEffort) ? rawEffort : 'high',
        }
        lastDshRef.current[role] = {
          provider: String(nextRole.provider),
          model: String(nextRole.model),
          reasoningEffort: String(nextRole.reasoningEffort),
        }
      }
      return { ...prev, roles: { ...prev.roles, [role]: nextRole } }
    })
  }

  const updateWorkflowField = (field: 'defaultDesignRounds' | 'defaultReviewRounds' | 'maxActiveShards', value: number) => {
    setNotice(null)
    setError(null)
    setConfig((prev: any) => {
      if (!prev) return prev
      return {
        ...prev,
        workflow: {
          ...(prev.workflow ?? { defaultDesignRounds: 2, defaultReviewRounds: 2, maxActiveShards: 6 }),
          [field]: value,
        },
      }
    })
  }

  const updateNumericDraft = (key: string, raw: string, commit: (value: number) => void) => {
    setError(null)
    setNotice(null)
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
    const submittedSnapshot = snapshotConfig(config)
    try {
      const saved = await rpc.saveConfig({
        roles: config.roles,
        workflow: config.workflow,
      })
      const persisted = saved?.persisted === true
      let nextConfig: any = null
      if (saved && typeof saved === 'object' && saved.roles && saved.workflow) {
        const { persisted: _p, ...rest } = saved
        nextConfig = rest
      }
      const currentConfig = latestConfigRef.current
      const remainingDrafts = filterEquivalentDrafts(latestDraftsRef.current, currentConfig)
      const remainingInvalid = listInvalidNumericDrafts(remainingDrafts, currentConfig).length > 0
      const editedDuringSave = snapshotConfig(currentConfig) !== submittedSnapshot
        || Object.keys(remainingDrafts).length > 0

      // Baseline always tracks what Host just saved (B), even when local state
      // diverged during the save (e.g. user reverted to A) — otherwise config
      // would falsely equal baseline and lock Save while Host runs B.
      const savedBaseline = nextConfig ?? config
      if (savedBaseline) setBaseline(snapshotConfig(savedBaseline))

      if (!editedDuringSave) {
        if (nextConfig) setConfig(nextConfig)
        setNumericDrafts({})
        setNotice(
          persisted
            ? { kind: 'success', text: '配置已保存并热更新，无需重启或重新加载。' }
            : { kind: 'warn', text: '配置已在内存热更新，但 Host 未提供 configEditor，重启后不会保留。' },
        )
      } else {
        setNumericDrafts(remainingDrafts)
        const editorWarn = 'Host 未提供 configEditor，重启后不会保留。'
        const head = remainingInvalid
          ? '保存期间有未完成的修改，请确认后再保存'
          : '已保存提交时的配置；保存期间产生的新修改尚未保存，请确认后再保存一次'
        setNotice({
          kind: 'warn',
          text: persisted ? `${head}。` : `${head}；${editorWarn}`,
        })
      }
    } catch (err: any) {
      setError(err?.message ?? String(err))
    } finally {
      setSaving(false)
    }
  }

  const dshAuthorized = Array.isArray(models?.dshAuthorized) ? models.dshAuthorized : EMPTY_LIST
  const dshCatalog = Array.isArray(models?.dshCatalog) ? models.dshCatalog : EMPTY_LIST
  const dshAuthorizedSource = models?.dshAuthorizedSource ?? 'unknown'
  const dshSelectionEnabled: boolean | null = typeof models?.dshSelectionEnabled === 'boolean' ? models.dshSelectionEnabled : null
  const agyModels = Array.isArray(models?.pureagyCli?.models) ? models.pureagyCli.models : EMPTY_LIST
  const agyError = models?.pureagyCli?.error ?? null
  // `catalog_fallback` is an unverified preview list: dispatch still fail-closes
  // against the subagentModelSelection allowlist, so those entries must never be
  // rendered as selectable authorized routes.
  const dshAuthorizedSelectable = useMemo(
    () => (dshAuthorizedSource === 'catalog_fallback' ? [] : dshAuthorized),
    [dshAuthorizedSource, dshAuthorized],
  )
  const { authorizedKeys: dshAuthorizedKeys, groups: dshGroups } = useMemo(
    () => buildDshModelGroups(dshCatalog, dshAuthorizedSelectable),
    [dshCatalog, dshAuthorizedSelectable],
  )

  const workflow = config?.workflow ?? { defaultDesignRounds: 2, defaultReviewRounds: 2, maxActiveShards: 6 }
  const dirty = Boolean(config) && snapshotConfig(config) !== baseline
  const invalidNumericKeys = config ? listInvalidNumericDrafts(numericDrafts, config) : []
  const saveDisabled = loading || saving || !config || !dirty || invalidNumericKeys.length > 0
  // Same predicate as the Save gate, so `aria-invalid` and the blocked Save
  // button can never disagree.
  const numericInvalid = (key: string): boolean => isInvalidNumericDraft(numericDrafts, key, config)

  const renderRoleCard = (meta: RoleMeta) => (
    <RoleCard
      key={meta.key}
      meta={meta}
      rc={config?.roles?.[meta.key]}
      dshCatalog={dshCatalog}
      dshAuthorizedKeys={dshAuthorizedKeys}
      dshGroups={dshGroups}
      agyModels={agyModels}
      agyError={agyError}
      numericDrafts={numericDrafts}
      modelsReady={models !== null}
      numericInvalid={numericInvalid}
      onUpdateRoleField={updateRoleField}
      onUpdateNumericDraft={updateNumericDraft}
    />
  )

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
          <button
            type="button"
            className="dsh-pure-btn"
            onClick={refreshModels}
            disabled={saving || modelsLoading}
            aria-busy={modelsLoading}
            title="重新执行 agy models 并更新本地模型缓存（约 4 秒）"
          >
            {modelsLoading ? <span className="dsh-pure-spinner" aria-hidden="true" /> : <span aria-hidden="true">↻</span>}
            刷新模型列表
          </button>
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

      <SettingsStatusBanners
        error={error}
        notice={notice}
        invalidNumericKeys={invalidNumericKeys}
        modelsError={modelsError}
        agyError={agyError}
        hasConfig={Boolean(config)}
        loading={loading}
        hasModels={Boolean(models)}
        dshSelectionEnabled={dshSelectionEnabled}
        dshAuthorizedCount={dshAuthorizedSelectable.length}
        dshAuthorizedSource={dshAuthorizedSource}
        onRetry={refreshAll}
      />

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
        <div className="dsh-pure-alert dsh-pure-alert--error" role="alert">
          <span>未能读取 DSH-Pure 配置。请确认 Host 插件已启用，或点击「重试」。</span>
          <button type="button" className="dsh-pure-btn dsh-pure-btn--link" onClick={refreshAll}>重试</button>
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
              <div className="dsh-pure-section-title">工作流软预算与并发上限</div>
              <p className="dsh-pure-section-hint">审查轮次是 puredev 的默认上限，可由任务或用户显式覆盖；单会话并发分片上限是硬上限，开发、审查与全部委派角色共用。</p>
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
              <label className="dsh-pure-field">
                <span className="dsh-pure-label">单会话并发分片上限</span>
                <input
                  className="dsh-pure-input"
                  type="number"
                  min={1}
                  max={20}
                  aria-invalid={numericInvalid('workflow.maxActiveShards')}
                  value={numericDrafts['workflow.maxActiveShards'] ?? String(workflow.maxActiveShards ?? 6)}
                  onChange={e => updateNumericDraft('workflow.maxActiveShards', e.target.value, value => updateWorkflowField('maxActiveShards', value))}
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
