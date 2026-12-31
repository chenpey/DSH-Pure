/**
 * Materialize the effective compaction thresholds into the Host
 * `preset-easydev` declaration (`plugin/lib/compaction-sync.js`).
 *
 * `easydev-config` is persisted through `configEditor` on the root row; the
 * compaction thresholds live in the preset's `compaction-basic` plugin, which
 * the host reads from the preset declaration. This module merges the effective
 * `modelPolicies` into `configEditor.configuration().inherited` (the bundle
 * baseline, never a blind `cordis.patch.yml` write) and only calls
 * `editor.edit()` when the effective declaration actually differs, so an
 * unchanged save causes zero preset generations.
 *
 * Nothing here throws: a failing/absent host API is reported as a structured
 * `CompactionSyncResult` so an `easydev-config` save is never rolled back just
 * because the preset could not be rewritten.
 */
import { getService } from '../ctx-service.js'
import { isPlainObject } from './shared.js'
import { DEFAULT_THRESHOLD_RATIO, resolveEffectiveModelPolicies } from './compaction-policy.js'

const PRESET_ENTRY_ID = 'preset-easydev'
const COMPACTION_PLUGIN_ID = 'compaction-basic'
const COMPACTION_PLUGIN_NAME = '@deepseek-ai/dsh-compaction-basic'

/**
 * Deterministic deep equality for config declarations: `Object.is` fast path,
 * arrays compared in order, plain objects compared by key set (key order is
 * irrelevant) with `undefined` values ignored — the shape the Loader compares
 * after a YAML round-trip. Non-plain values (expressions, class instances)
 * only match by reference.
 */
export function canonicalDeepEqual(a, b) {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) {
      if (!canonicalDeepEqual(a[index], b[index])) return false
    }
    return true
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  const aKeys = Object.keys(a).filter(key => a[key] !== undefined).sort()
  const bKeys = Object.keys(b).filter(key => b[key] !== undefined).sort()
  if (aKeys.length !== bKeys.length) return false
  for (let index = 0; index < aKeys.length; index += 1) {
    if (aKeys[index] !== bKeys[index]) return false
    if (!canonicalDeepEqual(a[aKeys[index]], b[bKeys[index]])) return false
  }
  return true
}

function skipped(policyCount, reason, message) {
  return { status: 'skipped', policyCount, reason, message }
}

function clonePolicy(policy) {
  return { provider: policy.provider, model: policy.model, thresholdRatio: policy.thresholdRatio }
}

/**
 * Recursively patch every compaction-basic plugin inside a preset `plugins`
 * tree, descending into `cordis:group`/`group: true` children. Only the spine
 * down to `compaction-basic.config` is shallow-cloned: sibling plugins,
 * expression objects and unrelated config keys keep their original values so
 * the host sees a minimal, merge-friendly declaration.
 */
function patchCompactionPlugins(plugins, buildPolicyList) {
  if (!Array.isArray(plugins)) return null
  let found = false
  let policyCount = 0
  const next = plugins.map(entry => {
    if (!isPlainObject(entry)) return entry
    if (Array.isArray(entry.config) && (entry.group === true || entry.name === 'cordis:group')) {
      const patched = patchCompactionPlugins(entry.config, buildPolicyList)
      if (!patched || !patched.found) return entry
      found = true
      if (patched.policyCount > 0) policyCount = patched.policyCount
      return { ...entry, config: patched.plugins }
    }
    if (entry.id !== COMPACTION_PLUGIN_ID && entry.name !== COMPACTION_PLUGIN_NAME) return entry
    found = true
    const currentConfig = isPlainObject(entry.config) ? entry.config : null
    const baseThresholdRatio = typeof currentConfig?.thresholdRatio === 'number' && Number.isFinite(currentConfig.thresholdRatio)
      ? currentConfig.thresholdRatio
      : DEFAULT_THRESHOLD_RATIO
    const policies = buildPolicyList(baseThresholdRatio)
    policyCount = policies.length
    const nextConfig = { ...(currentConfig ?? {}) }
    if (policies.length > 0) nextConfig.modelPolicies = policies.map(clonePolicy)
    else delete nextConfig.modelPolicies
    // Nothing to write and no config object to shallow-clone: keep the entry as-is.
    if (currentConfig === null && policies.length === 0) return entry
    return { ...entry, config: nextConfig }
  })
  return { plugins: next, found, policyCount }
}

function buildNextDeclaration(inherited, buildPolicyList) {
  const patched = patchCompactionPlugins(inherited?.plugins, buildPolicyList)
  if (!patched || !patched.found) return null
  return { declaration: { ...inherited, plugins: patched.plugins }, policyCount: patched.policyCount }
}

/**
 * Sync the effective compaction `modelPolicies` into the host `preset-easydev`
 * declaration. Returns a compact `CompactionSyncResult`:
 *
 * ```ts
 * interface CompactionSyncResult {
 *   status: 'synced' | 'unchanged' | 'skipped' | 'failed'
 *   policyCount: number
 *   reason?: 'no_config_editor' | 'no_configuration_api' | 'preset_entry_not_found'
 *     | 'compaction_plugin_not_found' | 'edit_failed'
 *   message?: string
 * }
 * ```
 */
export async function syncPresetCompactionPolicies(ctx, { dshCatalog = [], overrides = [] } = {}) {
  const buildPolicyList = baseThresholdRatio => resolveEffectiveModelPolicies({ dshCatalog, overrides, baseThresholdRatio })
  // Best-effort count for the "cannot inspect the preset" outcomes: what the
  // declared fallback ratio (0.68) would materialize.
  let previewCount = 0
  try {
    previewCount = buildPolicyList(DEFAULT_THRESHOLD_RATIO).length
  } catch {
    previewCount = 0
  }
  const editor = getService(ctx, 'configEditor')
  if (!editor || typeof editor.edit !== 'function') {
    return skipped(previewCount, 'no_config_editor', 'Host 未提供 configEditor，无法把压缩阈值写入预设 easydev。')
  }
  if (typeof editor.configuration !== 'function') {
    return skipped(previewCount, 'no_configuration_api', '当前 DSH 版本不提供 configEditor.configuration()，压缩阈值未写入预设。')
  }
  let policyCount = previewCount
  try {
    const rows = editor.configuration()
    const row = (Array.isArray(rows) ? rows : []).find(item => item?.entry?.options?.id === PRESET_ENTRY_ID)
    if (!row || !isPlainObject(row.inherited)) {
      return skipped(policyCount, 'preset_entry_not_found', '未在 Host 配置中找到 preset-easydev 条目，压缩阈值未写入预设。')
    }
    const inherited = row.inherited
    const initial = buildNextDeclaration(inherited, buildPolicyList)
    if (!initial) {
      return skipped(policyCount, 'compaction_plugin_not_found', '预设 easydev 中未找到 compaction-basic 插件，压缩阈值未写入预设。')
    }
    policyCount = initial.policyCount
    const override = isPlainObject(row.override) && Object.keys(row.override).length > 0 ? row.override : null
    const current = row.entry?.options?.config ?? (override ? { ...inherited, ...override } : inherited)
    if (canonicalDeepEqual(current, initial.declaration)) {
      return { status: 'unchanged', policyCount }
    }
    await editor.edit(row.entry, (_curr, latestInherited) => {
      // Always rebuild on the latest inherited baseline so a bundle upgrade
      // that landed between the read and the edit is never masked by stale data.
      const base = isPlainObject(latestInherited) ? latestInherited : inherited
      const chosen = buildNextDeclaration(base, buildPolicyList) ?? initial
      // The recomputed declaration may carry a different number of policies
      // (e.g. the inherited fallback ratio changed meanwhile): report that count.
      policyCount = chosen.policyCount
      return chosen.declaration
    })
    return { status: 'synced', policyCount }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try {
      ctx?.logger?.warn?.(`easydev compaction sync: failed to write preset compaction policies: ${message}`)
    } catch {
      // A throwing logger must not turn the structured failure into a rejection.
    }
    return { status: 'failed', policyCount, reason: 'edit_failed', message }
  }
}
