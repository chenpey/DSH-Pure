/**
 * Pure model-catalog, route-encoding, and reasoning-effort helpers for
 * `RoleModelSettings.tsx` and `RoleCard.tsx`.
 */

export const DSH_EFFORTS = ['inherit', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const PUREAGY_EFFORT = 'inherit'

export interface DshModelOption {
  model: string
  modelName: string
  authorized: boolean
}

export interface DshModelGroup {
  provider: string
  providerName: string
  models: DshModelOption[]
}

/** Encode one exact Host route for a `<select>` value; `inherit` stays literal. */
export function encodeDshRoute(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

export function decodeDshRoute(value: string): { provider: string; model: string } | null {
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
export function dshReasoningOptions(catalog: any[], provider: string, model: string): string[] {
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

/**
 * Build provider-grouped DSH subagent model options mirroring the official
 * Plugins → 子智能体 page: live Host catalog supplies display names while
 * `subagentModelSelection` decides which exact routes are authorized.
 */
export function buildDshModelGroups(
  dshCatalog: any[],
  dshAuthorized: any[],
): { authorizedKeys: Set<string>; groups: DshModelGroup[] } {
  const authorizedKeys = new Set(
    dshAuthorized.map((entry: any) => encodeDshRoute(String(entry?.provider ?? ''), String(entry?.model ?? ''))),
  )
  const groupMap = new Map<string, { provider: string; providerName: string; models: Map<string, DshModelOption> }>()
  const addOption = (provider: string, model: string, providerName: string, modelName: string, authorized: boolean) => {
    if (!provider || !model) return
    let group = groupMap.get(provider)
    if (!group) {
      group = { provider, providerName: providerName || provider, models: new Map() }
      groupMap.set(provider, group)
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
    addOption(
      provider,
      model,
      String(entry?.providerName ?? provider),
      String(entry?.modelName ?? model),
      authorizedKeys.has(encodeDshRoute(provider, model)),
    )
  }
  for (const entry of dshAuthorized) {
    const provider = String(entry?.provider ?? '')
    const model = String(entry?.model ?? '')
    addOption(provider, model, provider, entry?.label ? String(entry.label) : model, true)
  }
  const groups: DshModelGroup[] = [...groupMap.values()].map(group => ({
    provider: group.provider,
    providerName: group.providerName,
    models: [...group.models.values()],
  }))
  return { authorizedKeys, groups }
}

export function snapshotConfig(config: any): string {
  try {
    return JSON.stringify({
      roles: config?.roles ?? {},
      workflow: config?.workflow ?? {},
    })
  } catch {
    return ''
  }
}
