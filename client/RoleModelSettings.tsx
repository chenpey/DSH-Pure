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

const ROLES = ['scout', 'design', 'dev', 'review', 'research'] as const
const EASYAGY_ROLES = new Set(['design', 'review'])
const EFFORTS = ['inherit', 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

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

  const loadAll = useCallback(async () => {
    setBusy(true)
    onError(null)
    setSavedNotice(null)
    try {
      const [cfg, mdl] = await Promise.all([rpc.getConfig(), rpc.listModels()])
      setConfig(cfg)
      setModels(mdl)
    } catch (err: any) {
      onError(err?.message ?? String(err))
    } finally {
      setBusy(false)
    }
  }, [rpc, onError])

  const updateRoleField = (role: string, patch: Record<string, unknown>) => {
    setConfig((prev: any) => {
      if (!prev) return prev
      const current = prev.roles[role]
      const nextRunner = (patch.runner ?? current.runner) as string
      let nextRole: Record<string, unknown>
      if (nextRunner === 'easyagy') {
        nextRole = {
          runner: 'easyagy',
          model: patch.model !== undefined ? patch.model : (current.runner === 'easyagy' ? current.model : ''),
          reasoningEffort: patch.reasoningEffort ?? current.reasoningEffort ?? 'medium',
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

  const handleSave = async () => {
    if (!config) return
    setBusy(true)
    onError(null)
    setSavedNotice(null)
    try {
      const saved = await rpc.saveConfig(config)
      setConfig(saved)
      setSavedNotice('配置已热更新并持久化（不撤除当前限制）')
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

  const dshModels = models?.dshAuthorized ?? []
  const agyModels = models?.easyagyCli?.models ?? []

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" disabled={busy} onClick={loadAll}>刷新</button>
        <button type="button" disabled={busy} onClick={handleSave}>保存配置</button>
      </div>

      {savedNotice && <div style={{ color: '#15803d', fontSize: 12 }}>{savedNotice}</div>}

      {ROLES.map(role => {
        const rc = config.roles[role]
        const bc = config.budgets[role]
        const allowEasyagy = EASYAGY_ROLES.has(role)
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
                      value={rc.totalTimeoutSec}
                      onChange={e => updateRoleField(role, { totalTimeoutSec: Number(e.target.value) })}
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
                  {EFFORTS.map(eff => <option key={eff} value={eff}>{eff}</option>)}
                </select>
              </label>

              <label>
                Max Model Steps
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={bc.maxModelSteps}
                  onChange={e => updateBudgetField(role, 'maxModelSteps', Number(e.target.value))}
                />
              </label>

              <label>
                Max Tool Calls
                <input
                  type="number"
                  min={1}
                  max={2000}
                  value={bc.maxToolCalls}
                  onChange={e => updateBudgetField(role, 'maxToolCalls', Number(e.target.value))}
                />
              </label>
            </div>
          </fieldset>
        )
      })}
    </div>
  )
}
