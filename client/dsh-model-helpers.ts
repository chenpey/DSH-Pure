/**
 * Pure model-catalog, route-encoding, and reasoning-effort helpers for
 * `RoleModelSettings.tsx` and `RoleCard.tsx`.
 */
import { numericRuleFor, isValidNumericText, isActiveNumericDraft } from './numeric-drafts.js'

export const DSH_EFFORTS = ['inherit', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const AGY_EFFORT = 'inherit'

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

/**
 * Drop valid numeric drafts whose numeric value already equals the current
 * config field (e.g. `"02"` committed as 2). Invalid, non-equivalent, or
 * inactive drafts are kept.
 */
export function filterEquivalentDrafts(
  drafts: Record<string, string> | null | undefined,
  config: any,
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [key, raw] of Object.entries(drafts ?? {})) {
    const rule = numericRuleFor(key)
    if (!rule || !isActiveNumericDraft(key, config)) continue
    const timeoutMatch = /^roles\.([A-Za-z0-9]+)\.totalTimeoutSec$/u.exec(key)
    const value = key === 'workflow.defaultDesignRounds'
      ? config?.workflow?.defaultDesignRounds
      : key === 'workflow.defaultReviewRounds'
        ? config?.workflow?.defaultReviewRounds
        : key === 'workflow.maxActiveShards'
          ? config?.workflow?.maxActiveShards
          : timeoutMatch
            ? config?.roles?.[timeoutMatch[1]]?.totalTimeoutSec
            : undefined
    if (
      isValidNumericText(raw, rule) && value !== undefined && Number(raw) === value
    ) continue
    next[key] = raw
  }
  return next
}

/**
 * Normalize one role config for a provider switch. Returns a fresh 4-field role
 * object (never mutates `roleConfig`) so non-`agy` roles never carry the
 * `totalTimeoutSec` field and `agy` roles never carry `'inherit'` as model.
 */
export function normalizeProviderSwitch(
  { nextProvider, roleConfig, agyModels, dshCatalog }: {
    nextProvider: string
    roleConfig: any
    agyModels?: string[]
    dshCatalog?: any[]
  },
): Record<string, unknown> {
  const current = roleConfig ?? {}
  const currentModel = typeof current.model === 'string' ? current.model : ''
  const reasoningEffort = current.reasoningEffort ?? 'inherit'
  if (nextProvider === 'agy') {
    const slugs = Array.isArray(agyModels) ? agyModels : []
    return {
      provider: 'agy',
      model: currentModel !== '' && currentModel !== 'inherit' && slugs.includes(currentModel) ? currentModel : '',
      reasoningEffort: 'inherit',
      totalTimeoutSec: current.totalTimeoutSec ?? 1200,
    }
  }
  if (nextProvider === 'inherit') {
    return {
      provider: 'inherit',
      model: 'inherit',
      reasoningEffort,
    }
  }
  const catalog = Array.isArray(dshCatalog) ? dshCatalog : []
  const providerModels = catalog
    .filter(entry => entry?.provider === nextProvider && typeof entry?.model === 'string' && entry.model !== '')
    .map(entry => entry.model)
  return {
    provider: nextProvider,
    model: currentModel !== '' && currentModel !== 'inherit' && providerModels.includes(currentModel)
      ? currentModel
      : (providerModels[0] ?? 'inherit'),
    reasoningEffort,
  }
}

/** Fallback effort for a DSH role (`''`/nullish → `'high'`). */
export function resolveDshEffort(value: unknown): string {
  return value != null && String(value).trim() !== '' ? String(value).trim() : 'high'
}

/** Pick a reasoning effort supported by the target route's option list. */
export function effortForRouteOptions(options: string[], value: unknown): string {
  const effort = value ? String(value) : ''
  if (options.includes(effort)) return effort
  if (options.includes('high')) return 'high'
  return options.includes('inherit') ? 'inherit' : (options[0] ?? 'high')
}
