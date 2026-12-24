/**
 * DSH-Pure 5-role model & budget configuration panel (`RoleModelSettings.tsx`).
 *
 * Cleanly separates:
 *  - DSH Host authorized subagent models (`provider` / `model` / `reasoningEffort`)
 *  - Antigravity CLI (`easyagy`: `model` / `reasoningEffort` / `totalTimeoutSec`, NO DSH `provider`)
 *
 * Enforces role runner constraints (`dev`/`scout`/`research` = `dsh_subagent` only;
 * `design`/`review` = `easyagy` | `dsh_subagent`).
 */
import React, { useState, useCallback } from 'react'
import type { PureRpcClient } from './index.tsx'
import {
  numericRuleFor,
  isValidNumericText,
  isActiveNumericDraft,
  listInvalidNumericDrafts,
} from './numeric-drafts.js'

const ROLES = ['scout', 'design', 'dev', 'review', 'research'] as const
const EASYAGY_ROLES = new Set(['design', 'review'])
const DSH_EFFORTS = ['inherit', 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EASYAGY_EFFORTS = ['inherit', 'none', 'low', 'medium', 'high', 'xhigh', 'max']
const MODEL_TIER_RE = /-(none|low|medium|high|xhigh|max)$/iu

function modelTierConflict(model: unknown, effort: unknown): string | null {
  if (typeof model !== 'string' || model.trim() === '') return null
  const match = MODEL_TIER_RE.exec(model.trim())
  if (!match) return null
  const tier = match[1].toLowerCase()
  if (effort === 'inherit' || effort === tier) return null
  return tier
}

export function RoleModelSettings({
  rpc,
  onError,
}: {
  rpc: PureRpcClient
  onError: (message: string | null) => void
}) {
  const [config, setConfig] = useState<any>(null)
  const [models, setModels] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [savedNotice, setSavedNotice] = useState<string | null>(null)
  // Keep the user's raw numeric text while editing so clearing a field does
  // not silently write 0/NaN into config; validity gates Save instead.
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({})

  const loadAll = useCallback(async () => {
    setBusy(true)
    onError(null)
    setSavedNotice(null)
    try {
      const [cfg, mdl] = await Promise.all([rpc.getConfig(), rpc.listModels()])
      setConfig(cfg)
      setModels(mdl)
      setNumericDrafts({})
    } catch (err: any) {
      onError(err?.message ?? String(err))
    } finally {
      setBusy(false)
    }
  }, [rpc, onError])

  const updateRoleField = (role: string, patch: Record<string, unknown>) => {
    if (patch.runner !== undefined && patch.runner !== 'easyagy') {
      // Drop the now-hidden timeout draft when leaving easyagy; otherwise an
      // empty/invalid value would keep Save disabled with no visible field.
      setNumericDrafts(prev => {
        const key = `roles.${role}.totalTimeoutSec`
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    }
    setConfig((prev: any) => {
      if (!prev) return prev
      const current = prev.roles[role]
      const nextRunner = (patch.runner ?? current.runner) as string
      let nextRole: Record<string, unknown>
      if (nextRunner === 'easyagy') {
        const rawEffort = String(patch.reasoningEffort ?? current.reasoningEffort ?? 'medium')
        const safeEffort = EASYAGY_EFFORTS.includes(rawEffort)
          ? rawEffort
          : (rawEffort === 'off' ? 'none' : rawEffort === 'minimal' ? 'low' : 'medium')
        nextRole = {
          runner: 'easyagy',
          model: patch.model !== undefined ? patch.model : (current.runner === 'easyagy' ? current.model : ''),
          reasoningEffort: safeEffort,
          totalTimeoutSec: patch.totalTimeoutSec ?? (current.runner === 'easyagy' ? current.totalTimeoutSec : 1200),
        }
      } else {
        nextRole = {
          runner: 'dsh_subagent',
          provider: patch.provider !== undefined ? patch.provider : (current.runner === 'dsh_subagent' ? current.provider : 'inherit'),
          model: patch.model !== undefined ? patch.model : (current.runner === 'dsh_subagent' ? current.model : 'inherit'),
          reasoningEffort: patch.reasoningEffort ?? current.reasoningEffort ?? 'medium',
        }
      }
      return { ...prev, roles: { ...prev.roles, [role]: nextRole } }
    })
  }

  const updateBudgetField = (role: string, field: string, value: number) => {
    setConfig((prev: any) => {
      if (!prev) return prev
      return {
        ...prev,
        budgets: {
          ...prev.budgets,
          [role]: { ...prev.budgets[role], [field]: value },
        },
      }
    })
  }

  const updateWorkflowField = (field: 'defaultDesignRounds' | 'defaultReviewRounds', value: number) => {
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
    if (!config) return
    const invalidKeys = listInvalidNumericDrafts(numericDrafts, config)
    if (invalidKeys.length > 0) {
      onError(`存在未完成或非法的数字输入（${invalidKeys.join('、')}），请修正后再保存。`)
      return
    }
    const conflicts = ROLES.filter(role => {
      const rc = (config.roles as any)?.[role]
      return rc?.runner === 'easyagy' && modelTierConflict(rc.model, rc.reasoningEffort) !== null
    })
    if (conflicts.length > 0) {
      onError(`以下角色的模型 tier 与 Reasoning Effort 冲突：${conflicts.join('、')}，请修正后再保存。`)
      return
    }
    setBusy(true)
    onError(null)
    setSavedNotice(null)
    try {
      const saved = await rpc.saveConfig({
        roles: config.roles,
        budgets: config.budgets,
        workflow: config.workflow,
      })
      const persisted = saved?.persisted === true
      if (saved && typeof saved === 'object' && saved.roles && saved.budgets) {
        const { persisted: _p, ...nextConfig } = saved
        setConfig(nextConfig)
      }
      setNumericDrafts({})
      setSavedNotice(
        persisted
          ? '配置已热更新并持久化（不撤除当前限制）'
          : '配置已热更新（仅当前内存生效：Host 未提供 configEditor，重启后不会保留）',
      )
    } catch (err: any) {
      onError(err?.message ?? String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!config) {
    return (
      <div>
        <p style={{ fontSize: 12, opacity: 0.8 }}>点击加载当前会话的角色模型与熔断预算配置（不自动轮询）。</p>
        <button type="button" disabled={busy} onClick={loadAll}>
          {busy ? '加载中...' : '加载配置与模型目录'}
        </button>
      </div>
    )
  }

  const dshModels = Array.isArray(models?.dshAuthorized) ? models.dshAuthorized : []
  const dshAuthorizedSource = models?.dshAuthorizedSource ?? 'unknown'
  const agyModels = Array.isArray(models?.easyagyCli?.models) ? models.easyagyCli.models : []
  const agyError = models?.easyagyCli?.error ?? null
  const workflow = config.workflow ?? { defaultDesignRounds: 2, defaultReviewRounds: 2 }
  const numericInvalid = (key: string): boolean => {
    if (!isActiveNumericDraft(key, config)) return false
    const raw = numericDrafts[key]
    if (raw === undefined) return false
    const rule = numericRuleFor(key)
    return rule !== null && !isValidNumericText(raw, rule)
  }
  const invalidNumericKeys = listInvalidNumericDrafts(numericDrafts, config)
  const tierConflictRoles = ROLES.filter(role => {
    const rc = (config.roles as any)?.[role]
    return rc?.runner === 'easyagy' && modelTierConflict(rc.model, rc.reasoningEffort) !== null
  })
  const saveDisabled = busy || invalidNumericKeys.length > 0 || tierConflictRoles.length > 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" disabled={busy} onClick={loadAll}>刷新</button>
        <button type="button" disabled={saveDisabled} onClick={handleSave}>保存配置</button>
      </div>

      {savedNotice && <div style={{ color: '#15803d', fontSize: 12 }}>{savedNotice}</div>}
      {invalidNumericKeys.length > 0 && (
        <div role="alert" style={{ color: '#b91c1c', fontSize: 12 }}>
          存在未完成或非法的数字输入，修正后才能保存配置。
        </div>
      )}
      {tierConflictRoles.length > 0 && (
        <div role="alert" style={{ color: '#b91c1c', fontSize: 12 }}>
          存在模型 tier 与 Reasoning Effort 冲突，修正后才能保存配置。
        </div>
      )}

      {agyError && (
        <div role="status" style={{ color: '#b45309', fontSize: 12 }}>
          Antigravity CLI (`agy models`) 不可用：{agyError}
        </div>
      )}

      {dshAuthorizedSource === 'catalog_fallback' && (
        <div role="status" style={{ color: '#b45309', fontSize: 12 }}>
          DSH 模型列表来自通用 modelCatalog（未经过 subagentModelSelection 授权校验，仅作预览；派发时仍会按授权白名单 fail-closed）。
        </div>
      )}

      <fieldset style={{ border: '1px solid #d1d5db', borderRadius: 6, padding: 8 }}>
        <legend style={{ fontWeight: 600 }}>工作流软预算（easydev）</legend>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 12 }}>
          <label>
            默认设计审查轮次
            <input
              type="number"
              min={1}
              max={20}
              value={numericDrafts['workflow.defaultDesignRounds'] ?? String(workflow.defaultDesignRounds)}
              aria-invalid={numericInvalid('workflow.defaultDesignRounds')}
              onChange={e => updateNumericDraft('workflow.defaultDesignRounds', e.target.value, value => updateWorkflowField('defaultDesignRounds', value))}
            />
          </label>
          <label>
            默认代码终审轮次
            <input
              type="number"
              min={1}
              max={20}
              value={numericDrafts['workflow.defaultReviewRounds'] ?? String(workflow.defaultReviewRounds)}
              aria-invalid={numericInvalid('workflow.defaultReviewRounds')}
              onChange={e => updateNumericDraft('workflow.defaultReviewRounds', e.target.value, value => updateWorkflowField('defaultReviewRounds', value))}
            />
          </label>
        </div>
      </fieldset>

      {ROLES.map(role => {
        const rc = config.roles?.[role]
        const bc = config.budgets?.[role]
        if (!rc || !bc) {
          return (
            <fieldset key={role} style={{ border: '1px solid #d1d5db', borderRadius: 6, padding: 8 }}>
              <legend style={{ fontWeight: 600 }}>{role}</legend>
              <div style={{ color: '#b45309', fontSize: 12 }}>配置缺少角色 {role} 的字段，请点击“刷新”重新加载完整配置。</div>
            </fieldset>
          )
        }
        const allowEasyagy = EASYAGY_ROLES.has(role)
        const effortOptions = rc.runner === 'easyagy' ? EASYAGY_EFFORTS : DSH_EFFORTS
        const tierConflict = rc.runner === 'easyagy' ? modelTierConflict(rc.model, rc.reasoningEffort) : null
        return (
          <fieldset key={role} style={{ border: '1px solid #d1d5db', borderRadius: 6, padding: 8 }}>
            <legend style={{ fontWeight: 600 }}>{role}</legend>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 12 }}>
              <label>
                Runner
                <select
                  value={rc.runner}
                  disabled={!allowEasyagy}
                  onChange={e => updateRoleField(role, { runner: e.target.value })}
                >
                  <option value="dsh_subagent">dsh_subagent</option>
                  {allowEasyagy && <option value="easyagy">easyagy (Host CLI)</option>}
                </select>
              </label>

              {rc.runner === 'dsh_subagent' ? (
                <>
                  <label>
                    DSH Provider
                    <input
                      type="text"
                      value={rc.provider}
                      list={`dsh-providers-${role}`}
                      onChange={e => updateRoleField(role, { provider: e.target.value })}
                    />
                    <datalist id={`dsh-providers-${role}`}>
                      <option value="inherit" />
                      {[...new Set(dshModels.map((m: any) => m.provider))].map((p: any) => (
                        <option key={String(p)} value={String(p)} />
                      ))}
                    </datalist>
                  </label>
                  <label>
                    DSH Model
                    <input
                      type="text"
                      value={rc.model}
                      list={`dsh-models-${role}`}
                      onChange={e => updateRoleField(role, { model: e.target.value })}
                    />
                    <datalist id={`dsh-models-${role}`}>
                      <option value="inherit" />
                      {dshModels.map((m: any) => (
                        <option key={`${m.provider}/${m.model}`} value={m.model} />
                      ))}
                    </datalist>
                  </label>
                </>
              ) : (
                <>
                  <label>
                    Antigravity CLI Model
                    <input
                      type="text"
                      placeholder="留空用 agy 默认"
                      value={rc.model}
                      list={`agy-models-${role}`}
                      onChange={e => updateRoleField(role, { model: e.target.value })}
                    />
                    <datalist id={`agy-models-${role}`}>
                      {agyModels.map((slug: string) => (
                        <option key={slug} value={slug} />
                      ))}
                    </datalist>
                  </label>
                  <label>
                    Timeout (s, +30s grace)
                    <input
                      type="number"
                      min={30}
                      max={7200}
                      value={numericDrafts[`roles.${role}.totalTimeoutSec`] ?? String(rc.totalTimeoutSec)}
                      aria-invalid={numericInvalid(`roles.${role}.totalTimeoutSec`)}
                      onChange={e => updateNumericDraft(`roles.${role}.totalTimeoutSec`, e.target.value, value => updateRoleField(role, { totalTimeoutSec: value }))}
                    />
                  </label>
                </>
              )}

              <label>
                Reasoning Effort
                <select
                  value={rc.reasoningEffort}
                  onChange={e => updateRoleField(role, { reasoningEffort: e.target.value })}
                >
                  {effortOptions.map(eff => <option key={eff} value={eff}>{eff}</option>)}
                </select>
              </label>

              {tierConflict && (
                <div role="alert" style={{ color: '#b45309', fontSize: 11, gridColumn: '1 / -1' }}>
                  模型名后缀 -{tierConflict} 与 Reasoning Effort “{rc.reasoningEffort}” 冲突：请将 Effort 改为 inherit 或 {tierConflict}，否则保存会被拒绝。
                </div>
              )}

              <label>
                Max Model Steps
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={numericDrafts[`budgets.${role}.maxModelSteps`] ?? String(bc.maxModelSteps)}
                  aria-invalid={numericInvalid(`budgets.${role}.maxModelSteps`)}
                  onChange={e => updateNumericDraft(`budgets.${role}.maxModelSteps`, e.target.value, value => updateBudgetField(role, 'maxModelSteps', value))}
                />
              </label>

              <label>
                Max Tool Calls
                <input
                  type="number"
                  min={1}
                  max={2000}
                  value={numericDrafts[`budgets.${role}.maxToolCalls`] ?? String(bc.maxToolCalls)}
                  aria-invalid={numericInvalid(`budgets.${role}.maxToolCalls`)}
                  onChange={e => updateNumericDraft(`budgets.${role}.maxToolCalls`, e.target.value, value => updateBudgetField(role, 'maxToolCalls', value))}
                />
              </label>

              <label>
                Max Consecutive Errors
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={numericDrafts[`budgets.${role}.maxConsecutiveErrors`] ?? String(bc.maxConsecutiveErrors)}
                  aria-invalid={numericInvalid(`budgets.${role}.maxConsecutiveErrors`)}
                  onChange={e => updateNumericDraft(`budgets.${role}.maxConsecutiveErrors`, e.target.value, value => updateBudgetField(role, 'maxConsecutiveErrors', value))}
                />
              </label>
            </div>
          </fieldset>
        )
      })}
    </div>
  )
}
