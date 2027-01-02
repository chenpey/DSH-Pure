/**
 * EasyDev role model settings page (`RoleModelSettings.tsx`).
 *
 * Rendered from the Plugins page bundle card via `plugins.bundle.config`,
 * backed by the owner-only Host RPC channel `/easydev` (`config/get`,
 * `config/save`, `models/list`, `update/check`, `update/run`). It loads the
 * configuration on mount so the form is visible immediately; the model catalog
 * and the update banner load independently and never block editing or saving.
 * Updating from the banner runs the installed update script once (same as the
 * terminal command) and then re-runs `update/check`; the top banner carries the
 * restart prompt 「已安装版本 X，重启 DSH 生效」 (derived live from the disk
 * vs running version, nothing persisted across reloads), while an up-to-date
 * run shows 「插件已是最新版本，无需重复更新。」 in that same banner slot.
 *
 * Layout: three core scenarios — 设计 (design + designReview), 开发 (dev +
 * review), 专项审查 (standaloneReview) — plus the workflow card (review rounds +
 * per-session active shard cap `workflow.maxActiveShards`), the read-only
 * support roles (scout, research) with their compaction table, and the
 * per-model core compaction table (核心场景自动压缩阈值) below the aux module.
 *
 * Provider rules stay enforced here and on the Host:
 *  - All 7 roles accept `provider`: `'inherit'`, `'auto'` (按模型路由), `'agy'`,
 *    or a DSH provider id. `'auto'` roles name a route from `config.models`
 *    instead of a concrete model and carry no timeout.
 *  - `agy` couples model and reasoning effort: the agy model slug carries its
 *    tier suffix, so `agy` roles are pinned to `reasoningEffort: inherit` and
 *    expose `totalTimeoutSec`; non-`agy` roles expose DSH effort and never send
 *    `totalTimeoutSec`.
 *  - `delegate_review` selects `designReview` (stage "design"), `review`
 *    (stage "dev") or `standaloneReview` (stage "standalone", or omitted when
 *    `specRef` is not set).
 */
import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import type { HostSettingsRpcClient, UpdateCheckResult } from './types.ts'

import { ROLE_META, type RoleMeta } from './role-meta.ts'
import {
  numericRuleFor,
  isValidNumericText,
  isInvalidNumericDraft,
  listInvalidNumericDrafts,
  compactionDraftKey,
} from './numeric-drafts.js'
import {
  buildDshModelGroups,
  buildCompactionRows,
  snapshotConfig,
  filterEquivalentDrafts,
  normalizeProviderSwitch,
  validateLogicalModels,
  autoRoleModelErrors,
  renameLogicalModel,
  renameRoutingDraft,
  resolveCompactionScopeModels,
  resolveRoleCompactionReadout,
} from './dsh-model-helpers.ts'
import { percentToRatio, recommendThresholdRatio } from '../plugin/lib/compaction-policy.js'
import {
  applyStagedPicks,
  hasRoutingComments,
  parseRoutingText,
  routingDraftErrors as collectRoutingDraftErrors,
} from './routing-text.ts'
import { RoleCard } from './RoleCard.tsx'
import { CompactionSection } from './CompactionSection.tsx'
import { ModelRoutingSettings } from './ModelRoutingSettings.tsx'
import { SettingsStatusBanners, UpdateBanner } from './SettingsStatusBanners.tsx'
import { NOTICE_FADE_MS, noticeAutoDismisses, noticeTtlMs, type Notice } from './notice-timing.ts'

const EMPTY_LIST: any[] = []
const AUX_ROLES = ROLE_META.filter(role => !role.core)
// While the Host reports an in-page update running (`update/check` → `updating`),
// the card polls the (cache-backed) check so a card rebuilt by DSH's client HMR
// mid-update recovers the busy state and the final restart banner on its own.
// The Host invalidates its version cache before and after `update/run`, so each
// poll gets the base comparison plus the live `updating` flag. Five consecutive
// failed polls stop the loop instead of retrying forever; polling failures never
// surface an error banner (`runUpdate` owns the error surface).
const UPDATE_POLL_MS = 700
const UPDATE_POLL_MAX_FAILURES = 5

/**
 * A transient manifest-check failure must not wipe the banner already on
 * screen (e.g. the busy update-available banner while an update is running, or
 * the error line of a failed run). Keep the last valid comparison and only
 * carry the live `updating` flag from the degraded answer; a degraded answer
 * that still proves a restart is required (installed > running) is shown as-is.
 */
function keepUpdateBanner(prev: UpdateCheckResult | null, next: UpdateCheckResult): UpdateCheckResult {
  if (next.error && next.restartRequired !== true
    && prev?.hasUpdate === true && typeof prev.latest === 'string' && prev.latest !== '') {
    return { ...prev, updating: next.updating }
  }
  return next
}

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
  { key: 'standaloneReview', title: '专项审查', hint: '单独发起或显式指定的专项审查（已有 diff / PR / 存量代码，或不使用开发审查模型时；delegate_review 传 stage="standalone"，无 specRef 时可省略）', roles: [roleMeta('standaloneReview')] },
]

/**
 * Drop the staged 「添加条目」 picks a save just folded into the rule text. A
 * pick whose staged value changed while the save was in flight is kept, so it
 * still counts as an unsaved change.
 */
function clearAppliedPicks(
  picks: Record<string, string>,
  applied: Record<string, string>,
): Record<string, string> {
  let changed = false
  const next: Record<string, string> = { ...picks }
  for (const [name, value] of Object.entries(applied)) {
    if (Object.hasOwn(picks, name) && picks[name] === value) {
      delete next[name]
      changed = true
    }
  }
  return changed ? next : picks
}

/**
 * Save-result notice: distinguishes `persisted` from the preset compaction sync
 * outcome. `synced`/`unchanged` (or no sync result) auto-dismiss; a missing
 * persistence layer, a skipped sync (`no_config_editor`, `preset_entry_not_found`
 * …) and a failed preset edit stay on screen naming the sync message.
 */
function buildSaveNotice({
  persisted,
  compactionSync,
  appliedNote,
}: {
  persisted: boolean
  compactionSync: any
  appliedNote: string
}): Notice {
  if (!persisted) {
    return { kind: 'warn', text: '配置已应用到内存，但 Host 未提供 configEditor，重启 DSH 后不会保留。', persistent: true }
  }
  const status = compactionSync?.status
  if (status === 'synced') {
    return {
      kind: 'success',
      text: `配置已保存，已应用到当前 Host，后续派发即用新配置；压缩阈值已同步至预设（${compactionSync.policyCount} 条，对新会话生效，进行中会话保持旧阈值）。${appliedNote}`,
    }
  }
  if (status === 'unchanged' || status === undefined || status === null) {
    return {
      kind: 'success',
      text: `配置已保存，已应用到当前 Host，后续派发即用新配置（压缩阈值无变化，未重建预设）。${appliedNote}`,
    }
  }
  if (status === 'skipped') {
    return {
      kind: 'warn',
      text: `配置已保存，已应用到当前 Host，但压缩阈值未写入预设：${compactionSync.message ?? '预设当前不可用'}。`,
      persistent: true,
    }
  }
  return {
    kind: 'warn',
    text: `配置已保存，但写入预设压缩阈值失败（原预设已保留）：${compactionSync.message ?? '未知错误'}`,
    persistent: true,
  }
}

export function RoleModelSettings({ rpc }: { rpc: HostSettingsRpcClient }) {
  const [config, setConfig] = useState<any>(null)
  const [models, setModels] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [modelsLoading, setModelsLoading] = useState(true)
  const [modelsError, setModelsError] = useState<string | null>(null)
  // Host-reported update state (`update/check` + `update/run`); `null` until it answers.
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null)
  const [updating, setUpdating] = useState(false)
  // Local-only flag: the last 「直接更新」 run reported up-to-date. Rendered by
  // `UpdateBanner` in the same top slot; never persisted.
  const [upToDate, setUpToDate] = useState(false)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const updateBusyRef = useRef(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  // The notice object whose fade-out has started; compare by identity so a
  // freshly raised notice is never rendered already fading.
  const [fadingNotice, setFadingNotice] = useState<Notice | null>(null)
  const [baseline, setBaseline] = useState<string>('')
  // Keep raw numeric text while editing so clearing a field never writes 0/NaN;
  // validity gates Save instead.
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({})
  // Rule textarea text per route: kept out of the config until it parses, so a
  // half-typed line is visible as an unsaved change instead of silently editing
  // the route's entries.
  const [routingDrafts, setRoutingDrafts] = useState<Record<string, string>>({})
  // 「添加条目」 picks that are still card state (route name → generated rule
  // lines). They are part of the form the user sees, so Save folds them into the
  // rule text instead of storing the previous text unchanged.
  const [routePicks, setRoutePicks] = useState<Record<string, string>>({})
  // Bumped whenever the staged picks are dropped from the parent side
  // (「重新加载」), so every route card resets its 「添加条目」 row in step.
  const [pickEpoch, setPickEpoch] = useState(0)
  const latestConfigRef = useRef<any>(null)
  latestConfigRef.current = config
  const latestDraftsRef = useRef<Record<string, string>>({})
  latestDraftsRef.current = numericDrafts
  const latestRoutingDraftsRef = useRef<Record<string, string>>({})
  latestRoutingDraftsRef.current = routingDrafts

  const configModels = config?.models && typeof config.models === 'object' && !Array.isArray(config.models) ? config.models : {}
  // Local mirror of the Host rule-text grammar: every draft line that still
  // fails to parse blocks Save, for the routes still present in `models`.
  const routingDraftErrors = collectRoutingDraftErrors(routingDrafts, configModels)
  // A staged pick that would change a route's rule text is an unsaved change of
  // its own (nothing else in the form has to be touched for it).
  const stagedPickDirty = config !== null
    && applyStagedPicks(configModels, routingDrafts, routePicks).applied.length > 0

  const loadConfig = useCallback(async () => {
    setLoading(true)
    setError(null)
    setNotice(null)
    try {
      const cfg = await rpc.getConfig()
      setConfig(cfg)
      setBaseline(snapshotConfig(cfg))
      setNumericDrafts({})
      setRoutingDrafts({})
      setRoutePicks({})
      setPickEpoch(prev => prev + 1)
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

  // Update check: one background check per card mount (the Host caches the
  // comparison for 1 minute, so reopening the card is cheap). A failed check
  // stays silent — a reminder must never become an error banner or block the
  // form. If the Host reports an in-page update already running (this card was
  // rebuilt by DSH's client HMR while pnpm was replacing bundle files), restore
  // the busy state so the polling effect below follows the run to completion.
  useEffect(() => {
    let alive = true
    rpc.checkUpdate()
      .then(result => {
        if (!alive || !result) return
        setUpdate(prev => keepUpdateBanner(prev, result))
        if (result.updating === true) setUpdating(true)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [rpc])

  // Follow a running in-page update while `updating` is true: poll the cheap
  // `update/check` (no refresh) and stop as soon as the Host reports it is done
  // (which also delivers the fresh installed/restartRequired frame). Nothing is
  // rendered on a failed poll; repeated failures just end the loop.
  useEffect(() => {
    if (updating !== true) return undefined
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    let failures = 0
    const poll = async () => {
      timer = null
      try {
        const next = await rpc.checkUpdate()
        if (!alive) return
        failures = 0
        if (next) {
          setUpdate(prev => keepUpdateBanner(prev, next))
          if (next.updating !== true) {
            setUpdating(false)
            return
          }
        }
      } catch {
        if (!alive) return
        failures += 1
        if (failures >= UPDATE_POLL_MAX_FAILURES) {
          // The card's own runUpdate() still owns the busy state until it
          // settles (finally sets `updating` false); never re-enable the
          // button while updateBusyRef still swallows clicks.
          if (!updateBusyRef.current) setUpdating(false)
          return
        }
      }
      if (!alive) return
      timer = setTimeout(() => { void poll() }, UPDATE_POLL_MS)
    }
    timer = setTimeout(() => { void poll() }, UPDATE_POLL_MS)
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [rpc, updating])

  const handleUpdate = useCallback(async () => {
    if (updateBusyRef.current) return
    updateBusyRef.current = true
    setUpdating(true)
    setUpdateError(null)
    setUpToDate(false)
    // A refresh that still reports an in-flight Host update is not final: the
    // polling effect keeps driving the run instead of ending the busy state.
    let stillUpdating = false
    try {
      // The in-page equivalent of running the terminal update command once.
      const result = await rpc.runUpdate()
      if (result?.status === 'up-to-date') setUpToDate(true)
      const installedAfter = result?.status === 'updated' && typeof result.after === 'string' && result.after !== ''
        ? result.after
        : ''
      let refreshed = false
      try {
        // `updated` and `up-to-date` both re-read the live comparison: the Host
        // derives `installed`/`restartRequired` from the profile on disk vs the
        // running module version, so the restart prompt is carried by the banner
        // (not by an ordinary notice) and survives a page reload.
        const next = await rpc.checkUpdate({ refresh: true })
        if (next) {
          setUpdate(prev => keepUpdateBanner(prev, next))
          refreshed = true
          stillUpdating = next.updating === true
        }
      } catch {
        // A failed refresh must never discard the last known update state.
      }
      // The files are on disk even if that follow-up check failed: fall back to
      // the install result so the banner still says 「已安装版本 X，重启 DSH 生效」
      // instead of leaving the stale update-available prompt clickable.
      if (!stillUpdating && !refreshed && installedAfter !== '') {
        setUpdate(prev => {
          if (prev === null) return prev
          return prev.current === installedAfter
            ? { ...prev, installed: installedAfter, restartRequired: false, hasUpdate: false }
            : { ...prev, installed: installedAfter, restartRequired: true, hasUpdate: false }
        })
      }
    } catch (err: any) {
      setUpdateError(err?.message ?? String(err))
    } finally {
      updateBusyRef.current = false
      if (stillUpdating) setUpdating(true)
      else setUpdating(false)
    }
  }, [rpc])

  // Transient save notices fade out over the last NOTICE_FADE_MS of their TTL
  // and unmount at the end; persistent save warnings (!persisted or
  // editedDuringSave) stay on screen until cleared by an edit, reload, or save.
  useEffect(() => {
    if (!notice || !noticeAutoDismisses(notice)) {
      setFadingNotice(prev => (prev === null ? prev : null))
      return
    }
    const ttl = noticeTtlMs(notice.kind)
    const fadeTimer = setTimeout(() => setFadingNotice(notice), Math.max(0, ttl - NOTICE_FADE_MS))
    const hideTimer = setTimeout(() => {
      setFadingNotice(null)
      setNotice(null)
    }, ttl)
    return () => {
      clearTimeout(fadeTimer)
      clearTimeout(hideTimer)
    }
  }, [notice])

  const updateRoleField = (role: string, patch: Record<string, unknown>) => {
    if (patch.provider !== undefined && patch.provider !== 'agy') {
      // Drop the now-hidden timeout draft when leaving agy; otherwise an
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
    // Derive catalogs from current `models` state here (outside `setConfig`) so
    // the updater closure never captures stale or forward-declared variables.
    const agyModels = (Array.isArray(models?.agyCatalog) ? models.agyCatalog : EMPTY_LIST).map((item: any) => String(item.model))
    const dshCatalogForSwitch = Array.isArray(models?.dshCatalog) ? models.dshCatalog : EMPTY_LIST
    setConfig((prev: any) => {
      if (!prev) return prev
      const current = prev.roles[role] ?? {}
      const nextRole: Record<string, unknown> = patch.provider !== undefined && patch.provider !== current.provider
        ? {
            ...normalizeProviderSwitch({
              nextProvider: String(patch.provider),
              roleConfig: current,
              agyModels,
              dshCatalog: dshCatalogForSwitch,
            }),
            ...patch,
          }
        : { ...current, ...patch }
      if (nextRole.provider === 'agy') {
        if (nextRole.model === 'inherit' || nextRole.model == null) nextRole.model = ''
        nextRole.reasoningEffort = 'inherit'
        nextRole.totalTimeoutSec ??= 1200
      } else {
        delete nextRole.totalTimeoutSec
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

  // --- Per-model contextual compaction thresholds ---------------------------
  // Replace or drop one `config.compaction.modelPolicies` entry (`ratio === null`
  // drops it). Entries stay sorted by provider/model so the saved payload is
  // deterministic; equality with the recommended value is normalized by the
  // caller (no redundant overrides are stored).
  const setCompactionOverride = (provider: string, model: string, ratio: number | null) => {
    setConfig((prev: any) => {
      if (!prev) return prev
      const policies = Array.isArray(prev.compaction?.modelPolicies) ? prev.compaction.modelPolicies : []
      const next = policies.filter((policy: any) => !(policy?.provider === provider && policy?.model === model))
      if (ratio !== null) next.push({ provider, model, thresholdRatio: ratio })
      next.sort((a: any, b: any) => (
        a.provider === b.provider
          ? (a.model < b.model ? -1 : a.model > b.model ? 1 : 0)
          : (a.provider < b.provider ? -1 : 1)
      ))
      return { ...prev, compaction: { ...(prev.compaction ?? {}), modelPolicies: next } }
    })
  }

  /**
   * One compaction percentage edit. The draft keeps the raw text so an invalid
   * or empty value blocks Save and drives `aria-invalid`; a valid whole
   * percentage 15..90 commits as `percent / 100`, and typing the recommended
   * value removes the override instead of storing a redundant one.
   */
  const updateCompactionDraft = (provider: string, model: string, raw: string) => {
    setError(null)
    setNotice(null)
    const key = compactionDraftKey(provider, model)
    setNumericDrafts(prev => ({ ...prev, [key]: raw }))
    const rule = numericRuleFor(key)
    if (!rule || !isValidNumericText(raw, rule)) return
    const catalogEntry = dshCatalog.find((item: any) => item?.provider === provider && item?.model === model)
    const recommended = recommendThresholdRatio(catalogEntry?.contextWindow)
    const ratio = percentToRatio(Number(raw))
    setCompactionOverride(provider, model, ratio === recommended ? null : ratio)
  }

  /** 「恢复推荐」: drop the draft and the explicit override (back to the recommendation). */
  const resetCompactionOverride = (provider: string, model: string) => {
    setError(null)
    setNotice(null)
    const key = compactionDraftKey(provider, model)
    setNumericDrafts(prev => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setCompactionOverride(provider, model, null)
  }

  const updateModels = (nextModels: Record<string, any>) => {
    setNotice(null)
    setError(null)
    setConfig((prev: any) => (prev ? { ...prev, models: nextModels } : prev))
    setRoutingDrafts(prev => {
      const next: Record<string, string> = {}
      for (const [name, text] of Object.entries(prev)) {
        if (Object.hasOwn(nextModels, name)) next[name] = text
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }

  const renameRoute = (from: string, to: string): boolean => {
    const current = latestConfigRef.current
    const models = current?.models && typeof current.models === 'object' && !Array.isArray(current.models)
      ? current.models
      : null
    if (!current || !models || Object.hasOwn(models, to)) return false
    setNotice(null)
    setError(null)
    setConfig((prev: any) => (prev ? { ...prev, models: renameLogicalModel(prev.models ?? {}, from, to) } : prev))
    // The rule draft moves with the card: an unparsed draft must keep blocking
    // Save under the new name instead of silently reverting to committed entries.
    setRoutingDrafts(prev => renameRoutingDraft(prev, from, to))
    return true
  }

  const handleRoutingDraft = (name: string, text: string) => {
    setNotice(null)
    setError(null)
    setRoutingDrafts(prev => ({ ...prev, [name]: text }))
    const parsed = parseRoutingText(text)
    // Only a clean parse reaches the config; the draft keeps the raw text so
    // the user sees the broken line and Save stays disabled until it parses.
    if (parsed.errors.length > 0) return
    const normalizedText = text.replace(/\r\n/gu, '\n')
    setConfig((prev: any) => {
      if (!prev) return prev
      const models = prev.models && typeof prev.models === 'object' && !Array.isArray(prev.models) ? prev.models : {}
      if (!Object.hasOwn(models, name)) return prev
      const nextRoute: Record<string, any> = { ...models[name], entries: parsed.entries }
      if (hasRoutingComments(normalizedText)) nextRoute.ruleText = normalizedText
      else delete nextRoute.ruleText
      return { ...prev, models: { ...models, [name]: nextRoute } }
    })
  }

  const handleRoutePick = useCallback((name: string, staged: string) => {
    setRoutePicks(prev => {
      const has = Object.hasOwn(prev, name)
      if (staged === '') {
        if (!has) return prev
        const next = { ...prev }
        delete next[name]
        return next
      }
      if (has && prev[name] === staged) return prev
      return { ...prev, [name]: staged }
    })
  }, [])

  const handleSave = async () => {
    if (!config || saving) return
    const invalidKeys = listInvalidNumericDrafts(numericDrafts, config)
    if (invalidKeys.length > 0) {
      setError(`存在未完成或非法的数字输入（${invalidKeys.join('、')}），请修正后再保存。`)
      return
    }
    // A 「添加条目」 pick that was never written into the rule text is still part
    // of the form the card shows: fold it in before validating and submitting so
    // Save can never store the previous rules while the card shows a new model.
    const staged = applyStagedPicks(config.models, routingDrafts, routePicks)
    const submitted = staged.applied.length > 0 ? { ...config, models: staged.models } : config
    const appliedPicks: Record<string, string> = Object.fromEntries(
      staged.applied.map(name => [name, routePicks[name]]),
    )
    // Same rules as the Host (`normalizeEasyDevConfig`) plus every unparsed rule
    // draft line, surfaced locally so a broken routing config never reaches
    // `config/save` as a raw English error.
    const routingIssues = [
      ...validateLogicalModels(submitted.models).map(issue => issue.message),
      ...autoRoleModelErrors(submitted.roles, submitted.models).map(issue => issue.message),
      ...collectRoutingDraftErrors(staged.drafts, submitted.models),
    ]
    if (routingIssues.length > 0) {
      // A blocked save writes nothing — not even the fold-in above, which stays
      // staged so the next Save (or 「+ 添加条目」) applies it for real.
      setError(`模型路由配置有误，请修正后再保存：${routingIssues.join('；')}。`)
      return
    }
    if (staged.applied.length > 0) {
      setConfig(submitted)
      setRoutingDrafts(staged.drafts)
      // Keep the "latest" refs in step with the state Save is about to submit,
      // so the in-flight edit check below compares against what was sent.
      latestConfigRef.current = submitted
      latestRoutingDraftsRef.current = staged.drafts
    }
    setSaving(true)
    setError(null)
    setNotice(null)
    const submittedSnapshot = snapshotConfig(submitted)
    const routingDraftsSnapshot = JSON.stringify(staged.drafts)
    try {
      // `models` and `compaction` must ride along: `config/save` replaces the
      // whole config, so omitting `compaction` would wipe the compaction
      // overrides. `routing` and `compactionSync` are read-only Host fields and
      // are rejected by `config/save`, so they are never sent back.
      const saved = await rpc.saveConfig({
        roles: submitted.roles,
        workflow: submitted.workflow,
        models: submitted.models ?? {},
        compaction: submitted.compaction ?? { modelPolicies: [] },
      })
      const persisted = saved?.persisted === true
      const compactionSync = saved?.compactionSync && typeof saved.compactionSync === 'object'
        ? saved.compactionSync
        : null
      let nextConfig: any = null
      if (saved && typeof saved === 'object' && saved.roles && saved.workflow && saved.models) {
        // `compactionSync` describes the save itself and is stripped from the
        // config state (it must never reach the snapshot); the read-only
        // `routing` summary stays available for rendering.
        const { persisted: _p, compactionSync: _sync, ...rest } = saved
        nextConfig = rest
      }
      const currentConfig = latestConfigRef.current
      const remainingDrafts = filterEquivalentDrafts(latestDraftsRef.current, currentConfig, dshCatalog)
      const remainingInvalid = listInvalidNumericDrafts(remainingDrafts, currentConfig).length > 0
      const editedDuringSave = snapshotConfig(currentConfig) !== submittedSnapshot
        || Object.keys(remainingDrafts).length > 0
        || JSON.stringify(latestRoutingDraftsRef.current) !== routingDraftsSnapshot

      // Baseline always tracks what Host just saved (B), even when local state
      // diverged during the save (e.g. user reverted to A) — otherwise config
      // would falsely equal baseline and lock Save while Host runs B.
      const savedBaseline = nextConfig ?? config
      if (savedBaseline) setBaseline(snapshotConfig(savedBaseline))

      // The staged picks this save folded into the rule text are no longer
      // pending; a pick the user changed while the save was in flight stays.
      setRoutePicks(prev => clearAppliedPicks(prev, appliedPicks))
      if (!editedDuringSave) {
        if (nextConfig) setConfig(nextConfig)
        setNumericDrafts({})
        setRoutingDrafts({})
        const appliedNote = staged.applied.length > 0 ? '已把「添加条目」的选择写入路由规则。' : ''
        setNotice(buildSaveNotice({ persisted, compactionSync, appliedNote }))
      } else {
        setNumericDrafts(remainingDrafts)
        const editorWarn = 'Host 未提供 configEditor，重启 DSH 后不会保留。'
        const head = remainingInvalid
          ? '保存期间有未完成的修改，请确认后再保存'
          : '已保存提交时的配置；保存期间产生的新修改尚未保存，请确认后再保存一次'
        setNotice({
          kind: 'warn',
          text: persisted ? `${head}。` : `${head}；${editorWarn}`,
          persistent: true,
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
  const agyCatalog = Array.isArray(models?.agyCatalog) ? models.agyCatalog : EMPTY_LIST
  const agyStatus = models?.agyStatus ?? null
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
  const logicalModels: string[] = Object.keys(configModels)
  const dirty = Boolean(config) && snapshotConfig(config) !== baseline
  // A pending rule draft is an unsaved change while it fails to parse or parses
  // to entries that differ from the config; a draft that canonicalizes to the
  // committed entries must not claim "未保存" (Save stays disabled then).
  const routingDraftDirty = Object.entries(routingDrafts).some(([name, text]) => {
    if (!Object.hasOwn(configModels, name)) return false
    const parsed = parseRoutingText(text)
    return parsed.errors.length > 0
      || JSON.stringify(parsed.entries) !== JSON.stringify(configModels[name]?.entries ?? [])
  })
  const invalidNumericKeys = config ? listInvalidNumericDrafts(numericDrafts, config) : []
  const saveDisabled = loading || saving || !config || !(dirty || stagedPickDirty) || invalidNumericKeys.length > 0 || routingDraftErrors.length > 0
  // Same predicate as the Save gate, so `aria-invalid` and the blocked Save
  // button can never disagree.
  const numericInvalid = (key: string): boolean => isInvalidNumericDraft(numericDrafts, key, config)
  // In-viewport mirror of the top status banners. The actions live in a sticky
  // footer now, so a Save / 刷新模型列表 pressed at the bottom of the page must
  // report its result right there; the full text (and the retry link) stays in
  // SettingsStatusBanners at the top. Precedence mirrors that banner order.
  const toolbarStatus = error
    ? { kind: 'error', text: error }
    : invalidNumericKeys.length > 0
      ? { kind: 'error', text: `存在未完成或非法的数字输入（${invalidNumericKeys.join('、')}），请修正后再保存。` }
      : modelsError
        ? { kind: 'warn', text: `模型目录加载失败：${modelsError}` }
        : notice
          ? { kind: notice.kind === 'success' ? 'ok' : 'warn', text: notice.text }
          : null

  // --- Per-model compaction tables ------------------------------------------
  // One record (`config.compaction.modelPolicies`) and one draft namespace
  // (`compaction.<provider>/<model>`) shared by both sections, so the core and
  // aux tables always show/edit the same thresholds.
  const compactionOverrides: any[] = Array.isArray(config?.compaction?.modelPolicies)
    ? config.compaction.modelPolicies
    : EMPTY_LIST
  const coreCompactionScope = resolveCompactionScopeModels({ scope: 'core', roles: config?.roles, models: configModels })
  const auxCompactionScope = resolveCompactionScopeModels({ scope: 'aux', roles: config?.roles, models: configModels })
  // 核心场景 lists every compactable catalog model (the main session and
  // `inherit` roles can run any of them) plus the core roles' concrete models
  // and explicit out-of-catalog overrides.
  const coreCompactionRows = buildCompactionRows({
    directModels: coreCompactionScope.directModels,
    catalog: dshCatalog,
    overrides: compactionOverrides,
    includeCatalog: true,
  })
  // 辅助角色 lists its own direct/route models; models it reaches through
  // `inherit` are already in the core table, so they fold into one collapsed
  // <details> that edits the same rows instead of repeating the table.
  const auxCompactionRows = buildCompactionRows({
    directModels: auxCompactionScope.directModels,
    catalog: dshCatalog,
    overrides: compactionOverrides,
  })
  const auxDirectKeys = new Set(
    auxCompactionScope.directModels.map(item => compactionDraftKey(item.provider, item.model)),
  )
  const sharedCompactionRows = auxCompactionScope.hasInherit
    ? coreCompactionRows.filter(row => row.editable && !auxDirectKeys.has(compactionDraftKey(row.provider, row.model)))
    : []
  const sharedCompactionOverrideCount = sharedCompactionRows.filter(row => row.overrideRatio !== null).length
  const auxAllAgy = auxCompactionScope.hasAgy
    && auxCompactionScope.directModels.length === 0
    && !auxCompactionScope.hasInherit

  const renderRoleCard = (meta: RoleMeta) => (
    <RoleCard
      key={meta.key}
      meta={meta}
      rc={config?.roles?.[meta.key]}
      dshCatalog={dshCatalog}
      dshAuthorizedKeys={dshAuthorizedKeys}
      dshGroups={dshGroups}
      agyCatalog={agyCatalog}
      agyStatus={agyStatus}
      logicalModels={logicalModels}
      numericDrafts={numericDrafts}
      modelsReady={models !== null}
      numericInvalid={numericInvalid}
      compactionReadout={resolveRoleCompactionReadout({
        roleConfig: config?.roles?.[meta.key],
        models: configModels,
        dshCatalog,
        overrides: compactionOverrides,
      }).text}
      onUpdateRoleField={updateRoleField}
      onUpdateNumericDraft={updateNumericDraft}
    />
  )

  return (
    <div className="easydev-page">
      {/* Top of the settings tab, above the hero card: an available update is
          the one message that concerns the whole page, not the form below. */}
      <UpdateBanner update={update} upToDate={upToDate} updating={updating} error={updateError} onUpdate={handleUpdate} />

      <div className="easydev-hero">
        <div className="easydev-hero-main">
          <h4 className="easydev-title">模型与运行配置</h4>
          <p className="easydev-subtitle">
            按设计、开发、专项审查三个场景指定 Provider 与模型：设计/开发各自带一个对应的审查模型。保存后立即应用到当前 Host，不撤除正在运行的子代理限制。
          </p>
        </div>
      </div>

      <SettingsStatusBanners
        error={error}
        notice={notice}
        noticeFading={noticeAutoDismisses(notice) && fadingNotice === notice}
        invalidNumericKeys={invalidNumericKeys}
        modelsError={modelsError}
        agyStatus={agyStatus}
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
          <div className="easydev-section-head">
            <span className="easydev-section-title">核心场景</span>
            <span className="easydev-section-hint">正在读取 Host 配置…</span>
          </div>
          <div className="easydev-grid" aria-hidden="true">
            {ROLE_META.filter(meta => meta.core).map(meta => <div key={meta.key} className="easydev-skeleton" />)}
          </div>
        </>
      )}

      {!config && !loading && !error && (
        <div className="easydev-alert easydev-alert--error" role="alert">
          <span>未能读取 EasyDev 配置。请确认 Host 插件已启用，或点击「重试」。</span>
          <button type="button" className="easydev-btn easydev-btn--link" onClick={refreshAll}>重试</button>
        </div>
      )}

      {config && (
        <>
          <article className="easydev-workflow">
            <div className="easydev-workflow-copy">
              <div className="easydev-section-title">工作流软预算与并发上限</div>
              <p className="easydev-section-hint">审查轮次是 easydev 的默认上限，可由任务或用户显式覆盖；单会话并发分片上限是硬上限，开发、审查与全部委派角色共用。</p>
            </div>
            <div className="easydev-workflow-fields">
              <label className="easydev-field">
                <span className="easydev-label">默认设计审查轮次</span>
                <input
                  className="easydev-input"
                  type="number"
                  min={1}
                  max={20}
                  aria-invalid={numericInvalid('workflow.defaultDesignRounds')}
                  value={numericDrafts['workflow.defaultDesignRounds'] ?? String(workflow.defaultDesignRounds)}
                  onChange={e => updateNumericDraft('workflow.defaultDesignRounds', e.target.value, value => updateWorkflowField('defaultDesignRounds', value))}
                />
              </label>
              <label className="easydev-field">
                <span className="easydev-label">默认代码终审轮次</span>
                <input
                  className="easydev-input"
                  type="number"
                  min={1}
                  max={20}
                  aria-invalid={numericInvalid('workflow.defaultReviewRounds')}
                  value={numericDrafts['workflow.defaultReviewRounds'] ?? String(workflow.defaultReviewRounds)}
                  onChange={e => updateNumericDraft('workflow.defaultReviewRounds', e.target.value, value => updateWorkflowField('defaultReviewRounds', value))}
                />
              </label>
              <label className="easydev-field">
                <span className="easydev-label">单会话并发分片上限</span>
                <input
                  className="easydev-input"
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

          <section className="easydev-scenario" data-scenario="modelRouting">
            <ModelRoutingSettings
              models={configModels}
              routing={config.routing ?? null}
              dshCatalog={dshCatalog}
              agyCatalog={agyCatalog}
              drafts={routingDrafts}
              pickEpoch={pickEpoch}
              onDraftChange={handleRoutingDraft}
              onPickChange={handleRoutePick}
              onRenameRoute={renameRoute}
              onChange={updateModels}
            />
          </section>

          <div className="easydev-section-head">
            <span className="easydev-section-title">核心场景</span>
            <span className="easydev-section-hint">设计 → 设计审查 / 开发 → 开发审查 / 专项审查</span>
          </div>
          {SCENARIOS.map(scenario => (
            <section key={scenario.key} className="easydev-scenario" data-scenario={scenario.key}>
              <div className="easydev-section-head">
                <span className="easydev-section-title">{scenario.title}</span>
                <span className="easydev-section-hint">{scenario.hint}</span>
              </div>
              <div className="easydev-grid">{scenario.roles.map(renderRoleCard)}</div>
            </section>
          ))}

          <div className="easydev-section-head">
            <span className="easydev-section-title">辅助角色</span>
            <span className="easydev-section-hint">按需启用的只读支持角色</span>
          </div>
          <div className="easydev-grid">{AUX_ROLES.map(renderRoleCard)}</div>
          <CompactionSection
            scope="aux"
            rows={auxCompactionRows.filter(row => row.editable)}
            readOnlyRows={auxCompactionRows.filter(row => !row.editable)}
            sharedRows={sharedCompactionRows}
            sharedOverrideCount={sharedCompactionOverrideCount}
            allAgy={auxAllAgy}
            numericDrafts={numericDrafts}
            numericInvalid={numericInvalid}
            onDraftChange={updateCompactionDraft}
            onResetRecommended={resetCompactionOverride}
          />

          <div className="easydev-section-head">
            <span className="easydev-section-title">核心场景自动压缩阈值</span>
            <span className="easydev-section-hint">按模型（provider/model）推荐并可直接修改</span>
          </div>
          <CompactionSection
            scope="core"
            rows={coreCompactionRows.filter(row => row.editable)}
            readOnlyRows={coreCompactionRows.filter(row => !row.editable)}
            numericDrafts={numericDrafts}
            numericInvalid={numericInvalid}
            onDraftChange={updateCompactionDraft}
            onResetRecommended={resetCompactionOverride}
          />

          <p className="easydev-footnote">
            Provider 说明：全部 7 个角色均可选继承父会话（inherit）、按模型路由（auto）、Antigravity (agy) 或 DSH provider。默认全部 inherit（跟随主会话）；审查类推荐改配成与主代理不同的模型以获得独立评审。选「按模型路由」时，模型填写的是 models 中的路由名，解析与 failover 规则见上方「模型路由」。agy 调用后返回 runId，与 DSH 子代理共用统一控制面（wait_agent / send_message / interrupt_agent / list_agents）；agy 模型名后缀即推理深度（如 gemini-…-high），因此推理深度显示「随模型档位」（配置固定 inherit），仅 agy 角色设置超时。非 agy 角色走 DSH 子代理，可选推理档位且不携带 totalTimeoutSec。Agent 发起审查时用 delegate_review(stage="design") 走设计审查模型、stage="dev" 走开发审查模型，stage="standalone"（无 specRef 时可省略）走专项审查模型（用户显式要求走专项审查时，即使审本会话变更也传 stage="standalone"）；传 specRef 时 stage 必填。
          </p>
        </>
      )}

      {/* Sticky footer: the role/routing form is long, so the dirty chip and the
          reload/save buttons stay pinned to the bottom of the scroll viewport
          instead of forcing a scroll back to the hero. */}
      <div className="easydev-toolbar" role="group" aria-label="保存与重新加载">
        {/* Sighted-user mirror only: the live top banner already announces this
            to assistive tech, so this copy stays out of the a11y tree. */}
        {toolbarStatus && (
          <span
            className={`easydev-toolbar-status easydev-toolbar-status--${toolbarStatus.kind}`}
            title={toolbarStatus.text}
            aria-hidden="true"
          >
            {toolbarStatus.text}
          </span>
        )}
        {loading && <span className="easydev-chip"><span className="easydev-spinner" aria-hidden="true" />正在加载配置…</span>}
        {!loading && modelsLoading && <span className="easydev-chip"><span className="easydev-spinner" aria-hidden="true" />正在加载模型目录…</span>}
        {config && !loading && (dirty || routingDraftDirty || stagedPickDirty) && <span className="easydev-chip easydev-chip--dirty">● 有未保存的更改</span>}
        {config && !loading && !dirty && !routingDraftDirty && !stagedPickDirty && notice === null && <span className="easydev-chip easydev-chip--ok">✓ 已与 Host 同步</span>}
        <button
          type="button"
          className="easydev-btn"
          onClick={refreshModels}
          disabled={saving || modelsLoading}
          aria-busy={modelsLoading}
          title="重新执行 agy models 并更新本地模型缓存（约 4 秒）"
        >
          {modelsLoading ? <span className="easydev-spinner" aria-hidden="true" /> : <span aria-hidden="true">↻</span>}
          刷新模型列表
        </button>
        <button type="button" className="easydev-btn" onClick={refreshAll} disabled={loading || saving} aria-busy={loading}>
          {loading ? <span className="easydev-spinner" aria-hidden="true" /> : <span aria-hidden="true">↻</span>}
          重新加载
        </button>
        <button type="button" className="easydev-btn easydev-btn--primary" onClick={handleSave} disabled={saveDisabled} aria-busy={saving}>
          {saving && <span className="easydev-spinner" aria-hidden="true" />}
          保存更改
        </button>
      </div>
    </div>
  )
}
