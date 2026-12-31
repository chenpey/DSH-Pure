/**
 * Pure model-catalog, route-encoding, and reasoning-effort helpers for
 * `RoleModelSettings.tsx` and `RoleCard.tsx`.
 */
import { numericRuleFor, isValidNumericText, isActiveNumericDraft, parseCompactionDraftKey } from './numeric-drafts.js'
import { roleLabel } from './role-meta.ts'
import {
  DEFAULT_THRESHOLD_RATIO,
  formatTokenCount,
  ratioToPercent,
  recommendThresholdRatio,
  thresholdTokensFor,
} from '../plugin/lib/compaction-policy.js'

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
      models: config?.models ?? {},
      // Only the user's explicit compaction overrides are part of the form;
      // `routing`, `compactionSummary` and `compactionSync` are read-only Host
      // fields and stay outside the snapshot.
      compaction: { modelPolicies: compactionOverrides(config) },
    })
  } catch {
    return ''
  }
}

/** `config.compaction.modelPolicies` of any config-shaped object (`[]` when absent). */
function compactionOverrides(config: any): any[] {
  const policies = config?.compaction?.modelPolicies
  return Array.isArray(policies) ? policies : []
}

/** One compaction threshold record for `provider`/`model` (`undefined` when absent). */
function compactionPolicyOf(config: any, provider: string, model: string): any {
  return compactionOverrides(config).find(policy => policy?.provider === provider && policy?.model === model)
}

/** The catalog entry of one model (`undefined` when the catalog does not list it). */
function catalogEntryOf(dshCatalog: any, provider: string, model: string): any {
  return (Array.isArray(dshCatalog) ? dshCatalog : [])
    .find((item: any) => item?.provider === provider && item?.model === model)
}

function contextWindowOfEntry(entry: any): number | null {
  const window = entry?.contextWindow
  return typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : null
}

/** Catalog window of one model (`null` when the catalog has no usable window). */
function catalogContextWindow(dshCatalog: any, provider: string, model: string): number | null {
  return contextWindowOfEntry(catalogEntryOf(dshCatalog, provider, model))
}

/**
 * Committed effective ratio for one model, mirroring what the host materializes:
 * a catalog model with a usable window uses `override ?? recommendation`; a
 * catalog model without one (or with `window <= 64K`) keeps the preset fallback
 * even when an override is stored; an out-of-catalog explicit override stays
 * effective (it is materialized as-is).
 */
function committedCompactionRatio(config: any, dshCatalog: any, provider: string, model: string): number {
  const recommended = recommendThresholdRatio(catalogContextWindow(dshCatalog, provider, model))
  const override = compactionPolicyOf(config, provider, model)?.thresholdRatio
  const custom = typeof override === 'number' && Number.isFinite(override)
  if (catalogEntryOf(dshCatalog, provider, model) !== undefined) {
    if (recommended === null) return DEFAULT_THRESHOLD_RATIO
    return custom ? override : recommended
  }
  return custom ? override : (recommended ?? DEFAULT_THRESHOLD_RATIO)
}

/**
 * Drop valid numeric drafts whose numeric value already equals the current
 * config field (e.g. `"02"` committed as 2). Invalid, non-equivalent, or
 * inactive drafts are kept. Compaction drafts compare against the committed
 * effective percentage of that model, with the same rules the host materializes
 * (`committedCompactionRatio`).
 */
export function filterEquivalentDrafts(
  drafts: Record<string, string> | null | undefined,
  config: any,
  dshCatalog?: any,
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [key, raw] of Object.entries(drafts ?? {})) {
    const rule = numericRuleFor(key)
    if (!rule || !isActiveNumericDraft(key, config)) continue
    const compactionKey = parseCompactionDraftKey(key)
    if (compactionKey) {
      if (isValidNumericText(raw, rule)) {
        const effective = committedCompactionRatio(config, dshCatalog, compactionKey.provider, compactionKey.model)
        if (Number(raw) === ratioToPercent(effective)) continue
      }
      next[key] = raw
      continue
    }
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
  if (nextProvider === 'auto') {
    // `auto` routes through `config.models`, so the role model is a logical model
    // name (picked in the routing panel next) — never the DSH `'inherit'` model.
    return { provider: 'auto', model: '', reasoningEffort }
  }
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

export interface RoutingProviderOption {
  provider: string
  providerName: string
  models: Array<{ model: string; modelName: string }>
}

/**
 * 「添加条目」 provider option label: the catalog display name plus the real
 * provider id when they differ, because the rule text takes the id
 * (`<provider>/<model>`), not the display name.
 */
export function routingProviderLabel(provider: string, providerName: string): string {
  const id = String(provider ?? '')
  const name = String(providerName ?? '')
  if (name === '' || id === '') return name === '' ? id : name
  // The display name already spells the id as its own token (`Antigravity (agy)`),
  // so repeating it in parentheses would only add noise. A bare substring is not
  // enough (`deepseek-account` still needs to show `deepseek` as its provider id).
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const carriesId = new RegExp(`(^|[^A-Za-z0-9._-])${escaped}([^A-Za-z0-9._-]|$)`, 'u').test(name)
  return name === id || carriesId ? name : `${name}（${id}）`
}

/**
 * 「添加条目」 model option label: the catalog display name plus the exact
 * `provider/model` written into the rule text, so look-alike names (a free
 * variant next to a paid one, two gateways carrying the same brand) stay
 * distinguishable and the choice can be read off the rule text afterwards.
 */
export function routingModelLabel(provider: string, model: string, modelName: string): string {
  const id = `${String(provider ?? '')}/${String(model ?? '')}`
  const name = String(modelName ?? '')
  return name === '' || name === model ? id : `${name} · ${id}`
}

/**
 * Entry `provider`/`model` choices for the routing editor, merged from the
 * live `models/list` catalogs (`dshCatalog` + `agyCatalog`). No provider id is
 * hardcoded: a provider is offered only when one of the catalogs reports it.
 */
export function buildRoutingProviderOptions(dshCatalog: any[], agyCatalog: any[]): RoutingProviderOption[] {
  const byProvider = new Map<string, { provider: string; providerName: string; models: Map<string, string> }>()
  const entries = [
    ...(Array.isArray(dshCatalog) ? dshCatalog : []),
    ...(Array.isArray(agyCatalog) ? agyCatalog : []),
  ]
  for (const entry of entries) {
    const provider = String(entry?.provider ?? '')
    const model = String(entry?.model ?? '')
    if (!provider || !model) continue
    let group = byProvider.get(provider)
    if (!group) {
      group = { provider, providerName: String(entry?.providerName ?? '') || provider, models: new Map() }
      byProvider.set(provider, group)
    }
    if (group.models.has(model)) continue
    group.models.set(model, String(entry?.modelName ?? '') || model)
  }
  return [...byProvider.values()].map(group => ({
    provider: group.provider,
    providerName: group.providerName,
    models: [...group.models].map(([model, modelName]) => ({ model, modelName })),
  }))
}

/**
 * An entry with neither `days` nor `windows` is available at every moment. Every
 * `models.<name>.entries[]` needs at least one of these, and they must all come
 * after the time-windowed entries (a later time-windowed entry could never win).
 */
export function routingEntryIsAlwaysAvailable(entry: any): boolean {
  const days = Array.isArray(entry?.days) ? entry.days : []
  const windows = Array.isArray(entry?.windows) ? entry.windows : []
  return days.length === 0 && windows.length === 0
}

/** Rename one route, keeping the entry order; unknown names are a no-op. */
export function renameLogicalModel(models: any, from: string, to: string): Record<string, any> {
  const source = models && typeof models === 'object' && !Array.isArray(models) ? models : {}
  if (from === to || !Object.hasOwn(source, from)) return source
  const next: Record<string, any> = {}
  for (const [name, entry] of Object.entries(source)) {
    // defineProperty: a prototype-polluting rename target must not rewrite the
    // prototype instead of creating an own key.
    Object.defineProperty(next, name === from ? to : name, {
      value: entry, enumerable: true, writable: true, configurable: true,
    })
  }
  return next
}

/**
 * Move one route's rule-text draft along with a rename, so an unparsed draft
 * keeps gating Save instead of being dropped by the rename. Absent source or
 * `from === to` is a no-op.
 */
export function renameRoutingDraft(drafts: Record<string, string>, from: string, to: string): Record<string, string> {
  const source = drafts && typeof drafts === 'object' ? drafts : {}
  if (from === to || !Object.hasOwn(source, from)) return source
  const next: Record<string, string> = {}
  for (const [name, text] of Object.entries(source)) {
    // Same prototype-pollution guard as `renameLogicalModel`.
    Object.defineProperty(next, name === from ? to : name, {
      value: text, enumerable: true, writable: true, configurable: true,
    })
  }
  return next
}

/** Host `PROVIDER_ID_RE` (`plugin/config.js`), mirrored for local pre-save hints. */
export const PROVIDER_ID_RE = /^[a-z][a-z0-9._-]*$/iu
/** Host `SAFE_MODEL_RE` (`plugin/config.js`), mirrored for local pre-save hints. */
export const SAFE_MODEL_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+$/u
/** Host `HH:MM` window regex (spec §1.1). */
const HH_MM_RE = /^([01]\d|2[0-3]):[0-5]\d$/u

export interface RoutingIssue {
  /** Route (`models` key) the issue belongs to; `''` for a malformed `models` block. */
  model: string
  message: string
}

/**
 * Local pre-save hints for `config.models`, mirroring the Host rules. The Host
 * (`normalizeEasyDevConfig`) stays the single validation boundary; these messages
 * only stop a locally broken routing config from being submitted blind.
 */
export function validateLogicalModels(models: any): RoutingIssue[] {
  const issues: RoutingIssue[] = []
  if (models === undefined || models === null) return issues
  if (typeof models !== 'object' || Array.isArray(models)) {
    return [{ model: '', message: 'models 必须是按路由名分组的对象' }]
  }
  for (const [name, entry] of Object.entries(models)) {
    const push = (message: string) => issues.push({ model: name, message })
    if (name === 'inherit' || !SAFE_MODEL_RE.test(name)) {
      push(`路由名「${name}」不合法：不能为空、不能含空白或控制字符，也不能取 inherit`)
      continue
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      push(`路由「${name}」必须是对象`)
      continue
    }
    // Mirrors the Host `assertOnlyKeys(raw, ['entries', 'ruleText'])`: `timeZone`
    // retired (windows are always Beijing time); optional `ruleText` preserves
    // `#` comment lines for UI display.
    const unknownKeys = Object.keys(entry).filter(key => key !== 'entries' && key !== 'ruleText')
    if (unknownKeys.length > 0) {
      push(`路由「${name}」含未知字段「${unknownKeys.join('、')}」（只支持 entries / ruleText；时间固定北京时间，已退役的 timeZone 请删除）`)
    }
    if (entry.ruleText !== undefined && (typeof entry.ruleText !== 'string' || entry.ruleText.includes('\0') || entry.ruleText.length > 65536)) {
      push(`路由「${name}」的 ruleText 必须是合法字符串（不超过 65536 字符）`)
    }
    if (!Array.isArray(entry.entries) || entry.entries.length === 0) {
      push(`路由「${name}」还没有条目：至少写一条始终可用条目（如 * * provider/model）`)
      continue
    }
    entry.entries.forEach((item: any, index: number) => {
      const label = `路由「${name}」条目 ${index + 1}`
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        push(`${label}必须是对象`)
        return
      }
      const provider = typeof item.provider === 'string' ? item.provider : ''
      const model = typeof item.model === 'string' ? item.model : ''
      if (provider === '') push(`${label} 的 provider 不能为空`)
      else if (provider === 'auto' || provider === 'inherit') push(`${label} 的 provider 不能为 auto 或 inherit`)
      else if (!PROVIDER_ID_RE.test(provider)) push(`${label} 的 provider「${provider}」不是合法 provider id（需字母开头，只含字母、数字、. _ -）`)
      if (model === 'inherit') push(`${label} 的 model 不能为 inherit`)
      if (provider === 'agy') {
        if (model.startsWith('-')) push(`${label} 的 model 不能以 - 开头`)
        if (model !== '' && !SAFE_MODEL_RE.test(model)) push(`${label} 的 model 不能含空白或控制字符`)
        if (item.totalTimeoutSec !== undefined) {
          const timeout = item.totalTimeoutSec
          if (!Number.isInteger(timeout) || timeout < 30 || timeout > 7200) {
            push(`${label} 的 totalTimeoutSec 必须是 30..7200 的整数`)
          }
        }
      } else {
        if (model === '') push(`${label} 的 model 不能为空`)
        else if (!SAFE_MODEL_RE.test(model)) push(`${label} 的 model 不能含空白或控制字符`)
        if (item.totalTimeoutSec !== undefined) push(`${label} 不是 agy 条目，不能设置 totalTimeoutSec`)
      }
      // `reasoningEffort` is optional; when present it follows the same
      // provider branch the Host validates roles with.
      if (item.reasoningEffort !== undefined) {
        const effort = String(item.reasoningEffort)
        if (provider === 'agy') {
          if (effort !== 'inherit') push(`${label} 的 provider 为 agy，reasoningEffort 只能留空或 inherit`)
        } else if (!DSH_EFFORTS.includes(effort)) {
          push(`${label} 的 reasoningEffort 必须是 ${DSH_EFFORTS.join(' / ')} 之一`)
        }
      }
      if (item.days !== undefined) {
        const days = item.days
        const daysValid = Array.isArray(days) && days.length > 0
          && days.every((day: any) => Number.isInteger(day) && day >= 1 && day <= 7)
        if (!daysValid) push(`${label} 的 days 必须是非空的 1..7 整数数组（1 = 周一）`)
      }
      if (item.windows !== undefined) {
        const windows = item.windows
        const windowsValid = Array.isArray(windows) && windows.length > 0
          && windows.every((window: any) => (
            Array.isArray(window) && window.length === 2
            && typeof window[0] === 'string' && HH_MM_RE.test(window[0])
            && typeof window[1] === 'string' && HH_MM_RE.test(window[1])
            && window[0] !== window[1]
          ))
        if (!windowsValid) push(`${label} 的时间窗必须是 [HH:MM, HH:MM] 且起止不同`)
      }
    })
    // At least one always-available entry, and every one of them after the
    // time-windowed entries: a time-windowed entry listed after an
    // always-available one could never become the first available pick.
    const always = entry.entries.map((item: any) => routingEntryIsAlwaysAvailable(item))
    if (!always.includes(true)) {
      push(`路由「${name}」至少需要一条始终可用的条目（不写星期也不写时间段）`)
    } else if (always.slice(always.indexOf(true) + 1).includes(false)) {
      push(`路由「${name}」始终可用条目必须排在所有带时间条件的条目之后`)
    }
  }
  return issues
}

/**
 * Cross-field hints for `provider: 'auto'` roles: the referenced route must
 * exist in `models`, and the role must not carry an agy-only timeout.
 */
export function autoRoleModelErrors(roles: any, models: any): RoutingIssue[] {
  const issues: RoutingIssue[] = []
  const known = models && typeof models === 'object' && !Array.isArray(models) ? models : {}
  const entries = roles && typeof roles === 'object' && !Array.isArray(roles) ? Object.entries(roles) : []
  for (const [role, raw] of entries) {
    const rc: any = raw
    if (rc?.provider !== 'auto') continue
    const label = `角色「${roleLabel(role)}」（${role}）`
    const model = typeof rc.model === 'string' ? rc.model : ''
    if (model === '') {
      issues.push({ model: '', message: `${label}选择「按模型路由」，但未指定路由` })
    } else if (model === 'inherit' || !SAFE_MODEL_RE.test(model)) {
      issues.push({ model: '', message: `${label}的路由名「${model}」不合法：不能为 inherit，也不能含空白或控制字符` })
    } else if (!Object.hasOwn(known, model)) {
      issues.push({ model, message: `${label}选择「按模型路由」，但路由「${model}」未在模型路由中定义` })
    }
    if (rc.reasoningEffort !== undefined && !DSH_EFFORTS.includes(String(rc.reasoningEffort))) {
      issues.push({ model, message: `${label}的推理深度必须是 ${DSH_EFFORTS.join(' / ')} 之一` })
    }
    if (rc.totalTimeoutSec !== undefined) {
      issues.push({ model, message: `${label}选择「按模型路由」，不能设置超时（超时随 agy 条目）` })
    }
  }
  return issues
}

// --- Contextual compaction thresholds (per provider/model) -------------------

/** Role profiles shown in the 核心场景 area. */
export const COMPACTION_CORE_ROLES = ['design', 'designReview', 'dev', 'review', 'standaloneReview'] as const
/** Role profiles shown in the 辅助角色 area. */
export const COMPACTION_AUX_ROLES = ['scout', 'research'] as const

export interface CompactionDirectModel {
  provider: string
  model: string
  role: string
  roleLabel: string
}

export interface CompactionScopeResolution {
  scope: 'core' | 'aux'
  /** Concrete DSH models the scope's roles dispatch to (direct or via `auto` routes). */
  directModels: CompactionDirectModel[]
  /** At least one role uses `agy` (its compaction is owned by the agy host). */
  hasAgy: boolean
  /** At least one role follows the parent session model (`inherit`). */
  hasInherit: boolean
}

/**
 * Resolve which concrete DSH models one settings area (`core` = 核心场景,
 * `aux` = 辅助角色) dispatches to, so the compaction tables can show the models
 * those roles actually hit:
 *  - a concrete DSH provider/model joins `directModels`;
 *  - `auto` resolves the logical route's entries (`config.models[role.model]`):
 *    DSH entries join `directModels`, `agy` entries set `hasAgy`;
 *  - `inherit` sets `hasInherit`; `agy` sets `hasAgy`.
 */
export function resolveCompactionScopeModels({
  scope,
  roles,
  models,
}: {
  scope: 'core' | 'aux'
  roles: any
  models?: any
}): CompactionScopeResolution {
  const roleKeys: readonly string[] = scope === 'aux' ? COMPACTION_AUX_ROLES : COMPACTION_CORE_ROLES
  const directModels: CompactionDirectModel[] = []
  const seen = new Set<string>()
  let hasAgy = false
  let hasInherit = false
  const pushDirect = (provider: string, model: string, role: string) => {
    if (!provider || !model) return
    const key = `${provider}\0${model}`
    if (seen.has(key)) return
    seen.add(key)
    directModels.push({ provider, model, role, roleLabel: roleLabel(role) })
  }
  for (const role of roleKeys) {
    const rc = roles?.[role]
    if (!rc) continue
    const provider = String(rc.provider ?? 'inherit')
    if (provider === 'agy') {
      hasAgy = true
      continue
    }
    if (provider === 'inherit') {
      hasInherit = true
      continue
    }
    if (provider === 'auto') {
      const route = typeof rc.model === 'string' && models && typeof models === 'object' ? models[rc.model] : undefined
      for (const entry of Array.isArray(route?.entries) ? route.entries : []) {
        const entryProvider = String(entry?.provider ?? '')
        const entryModel = String(entry?.model ?? '')
        if (entryProvider === 'agy') {
          hasAgy = true
          continue
        }
        if (!entryProvider || !entryModel || entryProvider === 'inherit' || entryProvider === 'auto' || entryModel === 'inherit') continue
        pushDirect(entryProvider, entryModel, role)
      }
      continue
    }
    const model = String(rc.model ?? '')
    if (model === '' || model === 'inherit') {
      // A concrete provider without a picked model still follows the main session.
      hasInherit = true
      continue
    }
    pushDirect(provider, model, role)
  }
  return { scope, directModels, hasAgy, hasInherit }
}

export interface CompactionRow {
  provider: string
  model: string
  modelName: string
  /** Context window in tokens, `null` when the catalog has no usable window. */
  window: number | null
  recommendedRatio: number | null
  overrideRatio: number | null
  /**
   * Committed effective ratio, following the host materialization rules:
   * catalog model with a usable window → `override ?? recommendation`;
   * catalog model without one → preset fallback (68%, a stored override is not
   * materialized); out-of-catalog override → the override itself.
   */
  effectiveRatio: number
  /** `window > 65536`: the row carries an editable percentage input. */
  editable: boolean
  /** The model is listed in the live DSH catalog (otherwise catalog-less). */
  inCatalog: boolean
  /** Labels of the roles that dispatch to this model directly. */
  roles: string[]
}

/**
 * Build the compaction table rows for one scope.
 *  - `includeCatalog` (核心场景): every catalog model joins the table, because
 *    the main session and `inherit` roles can run any of them;
 *  - `directModels` (both scopes) add the scope's concrete models even when the
 *    catalog does not list them;
 *  - explicit overrides annotate matching rows everywhere, and with
 *    `includeCatalog` also add out-of-catalog models so the core table still
 *    shows/removes an offline provider's override.
 * Rows with `window <= 65536` or without a window are not editable
 * (`editable: false`); editable rows sort first, then by provider/model.
 */
export function buildCompactionRows({
  directModels = [],
  catalog = [],
  overrides = [],
  includeCatalog = false,
}: {
  directModels?: CompactionDirectModel[]
  catalog?: any[]
  overrides?: any[]
  includeCatalog?: boolean
} = {}): CompactionRow[] {
  const rows = new Map<string, { provider: string; model: string; modelName: string; window: number | null; overrideRatio: number | null; inCatalog: boolean; roles: string[] }>()
  const ensure = (provider: string, model: string, modelName?: string) => {
    const key = `${provider}\0${model}`
    let row = rows.get(key)
    if (!row) {
      const catalogEntry = catalogEntryOf(catalog, provider, model)
      row = {
        provider,
        model,
        modelName: String(modelName ?? catalogEntry?.modelName ?? model) || model,
        window: contextWindowOfEntry(catalogEntry),
        overrideRatio: null,
        // Catalog membership (not merely "has a window") decides whether a
        // stored override can be effective: catalog models without a usable
        // window materialize nothing.
        inCatalog: catalogEntry !== undefined,
        roles: [],
      }
      rows.set(key, row)
    }
    return row
  }
  if (includeCatalog) {
    for (const entry of Array.isArray(catalog) ? catalog : []) {
      const provider = String(entry?.provider ?? '')
      const model = String(entry?.model ?? '')
      if (!provider || !model || provider === 'agy' || provider === 'inherit' || provider === 'auto' || model === 'inherit') continue
      ensure(provider, model, entry?.modelName)
    }
  }
  for (const direct of Array.isArray(directModels) ? directModels : []) {
    const provider = String(direct?.provider ?? '')
    const model = String(direct?.model ?? '')
    if (!provider || !model) continue
    const row = ensure(provider, model)
    const label = String(direct?.roleLabel ?? direct?.role ?? '')
    if (label && !row.roles.includes(label)) row.roles.push(label)
  }
  for (const policy of Array.isArray(overrides) ? overrides : []) {
    const provider = String(policy?.provider ?? '')
    const model = String(policy?.model ?? '')
    const ratio = policy?.thresholdRatio
    if (!provider || !model || typeof ratio !== 'number' || !Number.isFinite(ratio)) continue
    const key = `${provider}\0${model}`
    if (!rows.has(key)) {
      // Out-of-catalog overrides only join the core table (which owns the
      // 目录外显式覆盖 rows); the aux table shows just its own models.
      if (!includeCatalog) continue
      ensure(provider, model)
    }
    ensure(provider, model).overrideRatio = ratio
  }
  const list: CompactionRow[] = [...rows.values()].map(row => {
    const recommendedRatio = recommendThresholdRatio(row.window)
    const editable = recommendedRatio !== null
    // Catalog models: a usable window materializes `override ?? recommendation`,
    // without one nothing is materialized and the preset fallback applies (a
    // stored override stays inactive). An out-of-catalog override is materialized
    // as the effective value.
    const effectiveRatio = row.inCatalog
      ? (recommendedRatio === null
        ? DEFAULT_THRESHOLD_RATIO
        : (row.overrideRatio ?? recommendedRatio))
      : (row.overrideRatio ?? recommendedRatio ?? DEFAULT_THRESHOLD_RATIO)
    return {
      provider: row.provider,
      model: row.model,
      modelName: row.modelName,
      window: row.window,
      recommendedRatio,
      overrideRatio: row.overrideRatio,
      effectiveRatio,
      editable,
      inCatalog: row.inCatalog,
      roles: row.roles,
    }
  })
  return list.sort((a, b) => {
    if (a.editable !== b.editable) return a.editable ? -1 : 1
    if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1
    if (a.model !== b.model) return a.model < b.model ? -1 : 1
    return 0
  })
}

/**
 * `ratio%（≈ 400K，推荐/已自定义）`, or `未知窗口（沿用默认 68%）` without a
 * usable window. Catalog models without a usable window materialize nothing, so
 * a stored override never shows as effective there; only an out-of-catalog
 * override reads `X%（已自定义）`.
 */
function compactionModelReadout(provider: string, model: string, dshCatalog: any, overrides: any[]): string {
  const inCatalog = catalogEntryOf(dshCatalog, provider, model) !== undefined
  const window = catalogContextWindow(dshCatalog, provider, model)
  const recommended = recommendThresholdRatio(window)
  const override = (Array.isArray(overrides) ? overrides : [])
    .find((policy: any) => policy?.provider === provider && policy?.model === model)?.thresholdRatio
  const custom = typeof override === 'number' && Number.isFinite(override)
  if (inCatalog) {
    if (recommended === null) return '未知窗口（沿用默认 68%）'
    const effective = custom ? override : recommended
    const percent = ratioToPercent(effective)
    const suffix = custom ? '已自定义' : '推荐'
    const tokens = thresholdTokensFor(window, effective)
    return tokens === null
      ? `${percent}%（${suffix}）`
      : `${percent}%（≈ ${formatTokenCount(tokens)}，${suffix}）`
  }
  if (!custom) return '未知窗口（沿用默认 68%）'
  return `${ratioToPercent(override)}%（已自定义）`
}

export interface RoleCompactionReadout {
  kind: 'agy' | 'inherit' | 'auto-agy' | 'auto-model' | 'auto-models' | 'model' | 'unknown'
  /** Full display line for the card footer (`''` for a missing role config). */
  text: string
}

/**
 * Read-only compaction readout for one role card (`.easydev-card-compaction`):
 *  - `agy`: `自动压缩：由 agy 宿主管理`
 *  - `inherit`: `自动压缩：跟随主会话模型`
 *  - `auto`: all-agy routes say `由 agy 宿主管理（按模型路由）`; a single DSH
 *    route entry shows that model's ratio; several DSH entries point at the
 *    threshold table below (`按路由生效模型（N 个 DSH 模型，见下方阈值表）`);
 *  - concrete DSH model: `自动压缩：40%（≈ 400K，推荐）` / `…已自定义` /
 *    `自动压缩：未知窗口（沿用默认 68%）`.
 */
export function resolveRoleCompactionReadout({
  roleConfig,
  models,
  dshCatalog = [],
  overrides = [],
}: {
  roleConfig: any
  models?: any
  dshCatalog?: any[]
  overrides?: any[]
}): RoleCompactionReadout {
  if (!roleConfig) return { kind: 'unknown', text: '' }
  const provider = String(roleConfig.provider ?? 'inherit')
  if (provider === 'agy') return { kind: 'agy', text: '自动压缩：由 agy 宿主管理' }
  if (provider === 'inherit') return { kind: 'inherit', text: '自动压缩：跟随主会话模型' }
  if (provider === 'auto') {
    const route = typeof roleConfig.model === 'string' && models && typeof models === 'object'
      ? models[roleConfig.model]
      : undefined
    const entries = Array.isArray(route?.entries) ? route.entries : []
    const dshEntries = entries.filter((entry: any) => {
      const entryProvider = String(entry?.provider ?? '')
      const entryModel = String(entry?.model ?? '')
      return Boolean(entryProvider) && Boolean(entryModel)
        && entryProvider !== 'agy' && entryProvider !== 'inherit' && entryProvider !== 'auto'
        && entryModel !== 'inherit'
    })
    const hasAgy = entries.some((entry: any) => String(entry?.provider ?? '') === 'agy')
    if (dshEntries.length === 0 && hasAgy) {
      return { kind: 'auto-agy', text: '自动压缩：由 agy 宿主管理（按模型路由）' }
    }
    if (dshEntries.length === 1) {
      const only = dshEntries[0]
      return {
        kind: 'auto-model',
        text: `自动压缩：${compactionModelReadout(String(only.provider), String(only.model), dshCatalog, overrides)}`,
      }
    }
    return {
      kind: 'auto-models',
      text: `自动压缩：按路由生效模型（${dshEntries.length} 个 DSH 模型，见下方阈值表）`,
    }
  }
  const model = String(roleConfig.model ?? '')
  if (model === '' || model === 'inherit') return { kind: 'inherit', text: '自动压缩：跟随主会话模型' }
  return {
    kind: 'model',
    text: `自动压缩：${compactionModelReadout(provider, model, dshCatalog, overrides)}`,
  }
}
