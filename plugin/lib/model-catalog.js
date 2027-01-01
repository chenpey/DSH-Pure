/**
 * Model-catalog + config surface shared by `settings-rpc.js` (root realm) and
 * `easydev-service.js` (preset-isolated realm).
 *
 * Deliberately depends on no preset-isolated service (`easydevStateStore`), so
 * the root-scoped settings RPC can reuse it without instantiating a second
 * full EasyDevService.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { normalizeEasyDevConfig } from '../config.js'
import { getService } from '../ctx-service.js'
import { syncPresetCompactionPolicies } from './compaction-sync.js'
import { buildRoutingSummary } from './model-router.js'
import { resolveDshHome, writeFileAtomic } from './shared.js'

const execFileAsync = promisify(execFile)

// Status/progress words `agy models` prints before the catalog
// (`Fetching available models...`) are never model slugs.
const AGY_HEADER_WORD_RE = /^(?:models?|name|available|usage|default|provider|id|fetching|loading)$/iu
const AGY_MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._:/@+-]*$/iu
// `shortcut: 500 cached slugs; 升级触发为 agy 目录超过该规模或单条超长`.
const MAX_AGY_CACHED_MODELS = 500
// Display labels only; bounded so a hand-edited cache cannot bloat the RPC
// response. Slugs stay the validated identifier (`AGY_MODEL_SLUG_RE`).
const MAX_AGY_LABEL_CHARS = 120

/** Instance-level TTL of the DSH model catalog read (`config/get` + `models/list` share one read). */
export const CATALOG_CACHE_TTL_MS = 30_000
// `shortcut: 4 concurrent resolveModelInfo calls; 升级触发为存在大目录且 resolveModelInfo 本身成为设置页瓶颈`.
const FILL_CONTEXT_WINDOW_CONCURRENCY = 4

export function parseAgyModelEntries(stdout) {
  const entries = []
  const seen = new Set()
  for (const rawLine of String(stdout ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || /^[-=]+$/u.test(line) || line.endsWith(':')) continue
    // Strip leading bullet / default marker (`* gemini-x`, `- gemini-x`) before
    // extracting the model identifier token.
    const body = line.replace(/^[*•-]\s+/u, '')
    const token = body.split(/\s+/u)[0]
    if (!token || token.endsWith(':') || token.endsWith('.') || AGY_HEADER_WORD_RE.test(token)) continue
    if (AGY_MODEL_SLUG_RE.test(token) && !seen.has(token)) {
      seen.add(token)
      entries.push({ model: token, label: body.slice(token.length).trim() })
    }
  }
  return entries
}

export function parseAgyModelsOutput(stdout) {
  return parseAgyModelEntries(stdout).map(entry => entry.model)
}

const MAX_AGY_ERROR_CHARS = 1024

// `agy models` fetches its catalog over the network (~4s) while the catalog
// changes rarely, so a successful probe is persisted under `$DSH_HOME/cache`
// and reused across Host restarts with NO expiry: the file is a plain local
// cache, and the only way to renew it is the explicit
// `models/list { refresh: true }` call behind the settings card's
// 「刷新模型列表」button.
function defaultAgyModelsCachePath() {
  return join(resolveDshHome(), 'cache', 'easydev', 'agy-models.json')
}

/**
 * Read the persisted catalog; a missing or malformed file is just `null`.
 * The cache format is exactly `{ savedAt, models, entries }`: both arrays are
 * required and `entries` must cover every model, so a file without display
 * entries is treated as a cache miss (and re-probed) instead of half-loaded.
 * Slugs are re-validated against the parser's charset and capped, so a
 * hand-edited cache can never inject arbitrary strings into the RPC response.
 */
function readAgyModelsCacheFile(path) {
  if (!path) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(parsed?.models) || !Array.isArray(parsed?.entries)) return null
    const models = [...new Set(parsed.models.filter(model => typeof model === 'string' && AGY_MODEL_SLUG_RE.test(model)))]
      .slice(0, MAX_AGY_CACHED_MODELS)
    if (models.length === 0) return null
    const labels = new Map(
      parsed.entries
        .filter(entry => entry && typeof entry.model === 'string' && AGY_MODEL_SLUG_RE.test(entry.model))
        .map(entry => [entry.model, typeof entry.label === 'string' ? entry.label.slice(0, MAX_AGY_LABEL_CHARS) : '']),
    )
    if (!models.every(model => labels.has(model))) return null
    return { models, entries: models.map(model => ({ model, label: labels.get(model) })) }
  } catch {
    return null
  }
}

function writeAgyModelsCacheFile(path, models, savedAt, onError, entries = null) {
  if (!path || !Array.isArray(models) || models.length === 0) return
  try {
    const labels = new Map(
      (Array.isArray(entries) ? entries : [])
        .filter(entry => entry && typeof entry.model === 'string' && AGY_MODEL_SLUG_RE.test(entry.model))
        .map(entry => [entry.model, typeof entry.label === 'string' ? entry.label.slice(0, MAX_AGY_LABEL_CHARS) : '']),
    )
    const cacheEntries = models.map(model => ({ model, label: labels.get(model) ?? '' }))
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileAtomic(path, `${JSON.stringify({ savedAt, models, entries: cacheEntries })}\n`, { tempTag: 'easydev-agy-models', mode: 0o600 })
  } catch (error) {
    // A cache write failure must never break models/list, but it must stay visible.
    // The reporter itself is isolated too: a throwing logger must not reject the
    // catalog promise and downgrade a fresh catalog into "unavailable".
    try { onError?.(error) } catch { /* ignore a failing reporter */ }
  }
}

function boundAgyError(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > MAX_AGY_ERROR_CHARS ? `${text.slice(0, MAX_AGY_ERROR_CHARS)}…` : text
}

async function defaultListAgyModels({ agyBin = 'agy', timeoutMs = 5000 } = {}) {
  try {
    const { stdout } = await execFileAsync(agyBin, ['models'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      // On Windows, `agy` is typically a `.cmd` shim which Node refuses to spawn without shell.
      shell: process.platform === 'win32',
    })
    const entries = parseAgyModelEntries(stdout)
    return {
      available: true,
      models: entries.map(entry => entry.model),
      entries,
      error: null,
    }
  } catch (error) {
    return {
      available: false,
      models: [],
      error: boundAgyError(error),
    }
  }
}

/**
 * Context window of one catalog/provider model record: `contextWindow` or
 * `context.contextWindow`, floored to a whole token count. Non-finite or
 * non-positive values are `undefined` (the caller omits the key).
 */
export function extractContextWindow(raw) {
  const value = raw?.contextWindow ?? raw?.context?.contextWindow
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

function normalizeDshCatalogEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const provider = String(raw.provider ?? '')
  const model = String(raw.model ?? raw.id ?? '')
  if (!provider || !model) return null
  const providerName = String(raw.providerName ?? raw.providerDisplayName ?? provider)
  const modelName = String(raw.modelName ?? raw.modelLabel ?? raw.label ?? raw.name ?? model)
  const reasoning = raw.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : null
  const efforts = Array.isArray(reasoning?.efforts)
    ? reasoning.efforts
      .map(effort => ({ id: String(effort?.id ?? ''), name: String(effort?.name ?? effort?.id ?? '') }))
      .filter(effort => effort.id.length > 0 && effort.id.toLowerCase() !== 'off')
    : []
  const entry = { provider, providerName, model, modelName }
  const contextWindow = extractContextWindow(raw)
  if (contextWindow !== undefined) entry.contextWindow = contextWindow
  if (efforts.length > 0) entry.reasoningEfforts = efforts
  // `off` is retired in EasyDev (DSH subagent roles default to `high`); never
  // surface it as a default hint either.
  if (typeof reasoning?.defaultEffort === 'string' && reasoning.defaultEffort
    && reasoning.defaultEffort.toLowerCase() !== 'off') {
    entry.defaultReasoningEffort = reasoning.defaultEffort
  }
  return entry
}

/** Flatten `modelController.catalog()` groups (or a legacy flat list) into UI options. */
function normalizeDshCatalog(result) {
  const entries = []
  const seen = new Set()
  const push = raw => {
    const entry = normalizeDshCatalogEntry(raw)
    if (!entry) return
    const key = `${entry.provider}\0${entry.model}`
    if (seen.has(key)) return
    seen.add(key)
    entries.push(entry)
  }
  if (Array.isArray(result)) {
    for (const raw of result) push(raw)
  } else if (result && typeof result === 'object' && Array.isArray(result.groups)) {
    for (const group of result.groups) {
      const provider = String(group?.id ?? group?.provider ?? '')
      const providerName = String(group?.name ?? group?.providerName ?? provider)
      for (const model of Array.isArray(group?.models) ? group.models : []) {
        push({
          provider,
          providerName,
          model: model?.id ?? model?.model ?? '',
          modelName: model?.name ?? model?.modelName ?? model?.label ?? model?.id ?? '',
          reasoning: model?.reasoning,
          // `modelController.catalog()` does not always carry a window: keep
          // both shapes so `extractContextWindow` can read either one.
          contextWindow: model?.contextWindow,
          context: model?.context,
        })
      }
    }
  }
  return entries
}

// Capability queries may only trust the Host's authoritative catalog
// (`modelController.catalog()`, whose normalization always reflects the live
// `reasoning.efforts` declaration). Every other source can silently omit
// capability data, so it must fail open instead of declaring a model
// "unsupported" and degrading it.
const AUTHORITATIVE_DSH_CATALOG_SOURCES = new Set(['modelController', 'catalog'])
const FALLBACK_DSH_CATALOG_SOURCES = new Set(['llm', 'catalog_fallback'])

/**
 * Narrow capability query: what reasoning efforts does `provider`/`model`
 * declare? Used by dispatch to drop an unsupported effort BEFORE the Host
 * rejects it with `UNSUPPORTED_REASONING_EFFORT` (that error is not a failover
 * class, so one bad effort used to abort the whole dispatch).
 *
 * Returns `{ known, source, efforts, defaultEffort }`:
 *  - `known: true, source: 'catalog'`: the authoritative catalog lists the model;
 *    `efforts: []` then provably means "declares no reasoning efforts".
 *  - `known: false, source: 'catalog_fallback'`: only a fallback source
 *    (`llm` registry / legacy `modelCatalog` shim) was readable — fail open.
 *  - `known: false, source: 'unknown'`: `inherit`, missing ids, a model the
 *    authoritative catalog does not list, or an unreadable catalog — fail open.
 * Never throws: an unusable catalog is just `known: false`.
 */
export function resolveDshReasoningSupport({ provider, model, catalog } = {}) {
  const unknown = source => ({ known: false, source, efforts: [], defaultEffort: null })
  const providerId = typeof provider === 'string' ? provider.trim() : ''
  const modelId = typeof model === 'string' ? model.trim() : ''
  if (!providerId || !modelId || providerId === 'inherit' || modelId === 'inherit') return unknown('unknown')
  const source = typeof catalog?.source === 'string' ? catalog.source : ''
  if (!AUTHORITATIVE_DSH_CATALOG_SOURCES.has(source)) {
    return unknown(FALLBACK_DSH_CATALOG_SOURCES.has(source) ? 'catalog_fallback' : 'unknown')
  }
  const models = Array.isArray(catalog?.models) ? catalog.models : []
  const entry = models.find(candidate => candidate?.provider === providerId && candidate?.model === modelId)
  if (!entry) return unknown('unknown')
  const efforts = Array.isArray(entry.reasoningEfforts)
    ? entry.reasoningEfforts
      .map(effort => String(effort?.id ?? ''))
      .filter(id => id.length > 0)
    : []
  const defaultEffort = typeof entry.defaultReasoningEffort === 'string' && entry.defaultReasoningEffort !== ''
    ? entry.defaultReasoningEffort
    : null
  return { known: true, source: 'catalog', efforts, defaultEffort }
}

const DEFAULT_AGY_MODELS_TTL_MS = 30_000
// Shared default `agy models` cache across `createModelCatalog` instances
// (root `settings-rpc` + preset-scoped `easydev-service`) so opening the Plugins
// page and querying models inside a session do not spawn duplicate probes.
// Callers injecting custom `listAgyModels`/`now`/`agyModelsTtlMs` — or an
// explicit `agyModelsCachePath` — keep an isolated per-instance cache and never
// touch the on-disk catalog.
const sharedAgyModelsState = { cache: null, inFlight: null }

export function createModelCatalog(ctx, internals = {}) {
  const listAgyModelsFn = internals.listAgyModels ?? defaultListAgyModels
  const now = internals.now ?? (() => Date.now())
  const agyModelsTtlMs = internals.agyModelsTtlMs ?? DEFAULT_AGY_MODELS_TTL_MS
  const catalogCacheTtlMs = internals.catalogCacheTtlMs ?? CATALOG_CACHE_TTL_MS
  // Tests/embedders that inject their own probe/clock/TTLs stay hermetic: no
  // module-level cache and no disk cache unless they pass `agyModelsCachePath`.
  const usesDefaultProbe = internals.listAgyModels === undefined
    && internals.now === undefined
    && internals.agyModelsTtlMs === undefined
  const agyModelsCachePath = internals.agyModelsCachePath !== undefined
    ? internals.agyModelsCachePath
    : (usesDefaultProbe ? defaultAgyModelsCachePath() : null)
  const agyState = (usesDefaultProbe && internals.agyModelsCachePath === undefined)
    ? sharedAgyModelsState
    : { cache: null, inFlight: null }
  // `agyModelsTtlMs: 0` keeps its historical meaning — no caching at all, so
  // every models/list re-probes. Otherwise the in-memory TTL only throttles
  // re-reading the expiry-free disk cache inside one Host process.
  const agyCaching = agyModelsTtlMs > 0

  const rememberAgyModels = value => {
    if (agyCaching) agyState.cache = { value, expiresAt: now() + agyModelsTtlMs }
    return value
  }

  // `easydev-models` is user-refreshed, never polled. The disk cache plus in-flight
  // de-duplication keep `agy models` (a ~4s network probe) off the
  // settings-page load path; `{ refresh: true }` re-probes and rewrites it.
  const listAgyModelsCached = ({ refresh = false } = {}) => {
    if (!refresh && agyCaching && agyState.cache && now() < agyState.cache.expiresAt) {
      return Promise.resolve(agyState.cache.value)
    }
    if (agyState.inFlight) return agyState.inFlight
    if (!refresh && agyCaching) {
      const diskCache = readAgyModelsCacheFile(agyModelsCachePath)
      if (diskCache) {
        return Promise.resolve(rememberAgyModels({
          available: true,
          models: diskCache.models,
          entries: diskCache.entries,
          error: null,
        }))
      }
    }
    agyState.inFlight = Promise.resolve()
      .then(() => listAgyModelsFn())
      .then(result => {
        const value = result && typeof result === 'object'
          ? result
          : { available: false, models: [], error: 'listAgyModels returned an invalid result' }
        // Cache only non-empty successful catalog reads: a transient `agy` timeout,
        // warning-only empty output, or just-fixed PATH/login must not stick.
        if (value.available === true && Array.isArray(value.models) && value.models.length > 0) {
          if (agyCaching) {
            writeAgyModelsCacheFile(agyModelsCachePath, value.models, now(), error => {
              ctx.logger?.warn?.(`easydev model-catalog: failed to persist agy models cache: ${error instanceof Error ? error.message : String(error)}`)
            }, Array.isArray(value.entries) ? value.entries : null)
          }
          return rememberAgyModels(value)
        }
        return value
      })
      .catch(error => ({
        available: false,
        models: [],
        error: boundAgyError(error),
      }))
      .finally(() => { agyState.inFlight = null })
    return agyState.inFlight
  }

  const getDshAuthorizedModels = async ({ allowCatalogFallback = false } = {}) => {
    const subagents = getService(ctx, 'subagents')
    const selection = getService(ctx, 'subagentModelSelection')
    const catalog = getService(ctx, 'modelCatalog')
    const readDefaultRoute = () => {
      if (!selection || typeof selection.defaultRoute !== 'function') return undefined
      try {
        const route = selection.defaultRoute()
        if (route && typeof route.provider === 'string' && route.provider && typeof route.model === 'string' && route.model) {
          return { provider: route.provider, model: route.model }
        }
      } catch (error) {
        ctx.logger?.warn?.(`easydev service: failed to read DSH default subagent route: ${error instanceof Error ? error.message : String(error)}`)
      }
      return undefined
    }
    try {
      // DSH 0.3.x Host setting service (authoritative). `allowedRoutes()` returns
      // the live authorized routes, or undefined when explicit selection is disabled.
      if (selection && typeof selection.allowedRoutes === 'function') {
        const routes = selection.allowedRoutes()
        const defaultRoute = readDefaultRoute()
        if (Array.isArray(routes)) {
          return {
            models: routes
              .map(route => ({ provider: String(route?.provider ?? ''), model: String(route?.model ?? '') }))
              .filter(route => route.provider.length > 0 && route.model.length > 0),
            source: 'allowlist',
            enabled: true,
            defaultRoute,
          }
        }
        // `allowedRoutes()` returned undefined: the official setting is off, so
        // only parent inheritance is authorized. A generic catalog must never
        // be presented as an authorized allowlist.
        return { models: [], source: 'allowlist', enabled: false, defaultRoute }
      }
      // Compatibility fallback for shims/tests that expose an explicit allowlist method.
      if (subagents && typeof subagents.listAuthorizedModels === 'function') {
        const list = await subagents.listAuthorizedModels()
        return { models: Array.isArray(list) ? list : [], source: 'allowlist', enabled: true, defaultRoute: readDefaultRoute() }
      }
      if (subagents && typeof subagents.getModelSelectionAllowlist === 'function') {
        const list = await subagents.getModelSelectionAllowlist()
        return { models: Array.isArray(list) ? list : [], source: 'allowlist', enabled: true, defaultRoute: readDefaultRoute() }
      }
      if (allowCatalogFallback && catalog && typeof catalog.list === 'function') {
        const list = await catalog.list()
        return { models: Array.isArray(list) ? list : [], source: 'catalog_fallback', enabled: null, defaultRoute: readDefaultRoute() }
      }
    } catch (error) {
      ctx.logger?.warn?.(`easydev service: failed to read DSH model allowlist: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { models: [], source: 'unavailable', enabled: null, defaultRoute: readDefaultRoute() }
  }

  // Same model catalog the official Plugins → 子智能体 settings page uses:
  // `modelController.catalog()` builds provider groups (display names and live
  // reasoning efforts) from the Host LLM registry. Fall back to the `llm`
  // registry itself and then to the legacy `modelCatalog` shim. Each entry also
  // carries `contextWindow` when the host can resolve it, which drives the
  // per-model compaction recommendation in the settings card.
  const readDshModelCatalog = async () => {
    const llm = getService(ctx, 'llm')
    const resolveModelInfo = llm && typeof llm.resolveModelInfo === 'function' ? llm.resolveModelInfo.bind(llm) : null
    // Fill missing windows with bounded concurrency (order is kept because the
    // entries are mutated in place): a single failing resolve must not hide the
    // others (the key is simply omitted for that model).
    const fillContextWindows = async entries => {
      if (!resolveModelInfo) return entries
      const pending = entries.filter(entry => entry && entry.contextWindow === undefined)
      let cursor = 0
      const worker = async () => {
        while (cursor < pending.length) {
          const entry = pending[cursor]
          cursor += 1
          try {
            const resolved = await resolveModelInfo(entry.provider, entry.model)
            const contextWindow = extractContextWindow(resolved)
            if (contextWindow !== undefined) entry.contextWindow = contextWindow
          } catch (error) {
            ctx.logger?.warn?.(`easydev service: failed to resolve context window for "${entry.provider}/${entry.model}": ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      const workerCount = Math.min(FILL_CONTEXT_WINDOW_CONCURRENCY, pending.length)
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
      return entries
    }
    const controller = getService(ctx, 'modelController')
    if (controller && typeof controller.catalog === 'function') {
      try {
        const models = normalizeDshCatalog(await controller.catalog())
        return { models: await fillContextWindows(models), source: 'modelController' }
      } catch (error) {
        ctx.logger?.warn?.(`easydev service: failed to read modelController catalog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      try {
        const models = []
        const providers = await llm.listProviders()
        for (const provider of Array.isArray(providers) ? providers : []) {
          const providerId = String(provider?.id ?? '')
          if (!providerId) continue
          const providerName = String(provider?.name ?? providerId)
          // One failing provider must not hide the others (same isolation as the official catalog).
          let listed
          try {
            listed = await llm.listModels(providerId)
          } catch (error) {
            ctx.logger?.warn?.(`easydev service: failed to list models for provider "${providerId}": ${error instanceof Error ? error.message : String(error)}`)
            continue
          }
          for (const model of Array.isArray(listed) ? listed : []) {
            const modelId = String(model?.id ?? '')
            if (!modelId) continue
            let resolved
            if (resolveModelInfo) {
              try {
                resolved = await resolveModelInfo(providerId, modelId)
              } catch (error) {
                ctx.logger?.warn?.(`easydev service: failed to resolve model "${providerId}/${modelId}": ${error instanceof Error ? error.message : String(error)}`)
              }
            }
            models.push(normalizeDshCatalogEntry({
              provider: providerId,
              providerName,
              model: modelId,
              modelName: model?.name ?? resolved?.name ?? modelId,
              reasoning: resolved?.reasoning,
              context: resolved?.context ?? model?.context,
              contextWindow: model?.contextWindow,
            }))
          }
        }
        return { models, source: 'llm' }
      } catch (error) {
        ctx.logger?.warn?.(`easydev service: failed to read llm model catalog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const catalog = getService(ctx, 'modelCatalog')
    if (catalog && typeof catalog.list === 'function') {
      try {
        const models = normalizeDshCatalog(await catalog.list())
        return { models: await fillContextWindows(models), source: 'catalog_fallback' }
      } catch (error) {
        ctx.logger?.warn?.(`easydev service: failed to read legacy modelCatalog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { models: [], source: 'unavailable' }
  }

  // Instance-level short TTL cache + in-flight de-duplication: opening the
  // settings card fires `config/get` and `models/list` back to back, and the
  // preset sync plus the ability lookup read the same catalog. Only successful
  // reads are cached (an `unavailable` catalog never sticks, and neither does an
  // empty one: an empty catalog carries no windows, and caching it would pin
  // `models: []` for the whole TTL — same rule as `listAgyModelsCached`), and
  // `{ refresh: true }` (behind the settings card's 「刷新模型列表」 button)
  // bypasses the cache and forces a fresh read. `generation` is monotonic: a
  // refresh never reuses an older in-flight read, and a late stale read can
  // never overwrite a newer result or clear the newer in-flight slot.
  const catalogCache = { value: null, expiresAt: 0, inFlight: null, generation: 0 }
  const getDshModelCatalog = ({ refresh = false } = {}) => {
    if (!refresh && catalogCache.value && now() < catalogCache.expiresAt) return Promise.resolve(catalogCache.value)
    if (!refresh && catalogCache.inFlight) return catalogCache.inFlight
    const generation = ++catalogCache.generation
    const pending = Promise.resolve()
      .then(readDshModelCatalog)
      .then(result => {
        if (result && result.source !== 'unavailable' && Array.isArray(result.models) && result.models.length > 0
          && catalogCacheTtlMs > 0 && generation === catalogCache.generation) {
          catalogCache.value = result
          catalogCache.expiresAt = now() + catalogCacheTtlMs
        }
        return result
      })
      .finally(() => {
        if (generation === catalogCache.generation) catalogCache.inFlight = null
      })
    catalogCache.inFlight = pending
    return pending
  }

  return {
    // Load-time compaction bootstrap reads the same 30s-TTL cached catalog as
    // `models/list` / `saveConfig` (a never-cached read costs an in-flight
    // de-duplicated probe of the Host registry). Internal surface only: it is
    // not an RPC method and `listModels` keeps its exact response shape.
    readDshModelCatalog() {
      return getDshModelCatalog()
    },

    getConfig() {
      const cfgSvc = getService(ctx, 'easydevConfig')
      return cfgSvc ? cfgSvc.get() : normalizeEasyDevConfig({})
    },

    async saveConfig(nextConfig) {
      const cfgSvc = getService(ctx, 'easydevConfig')
      if (!cfgSvc) throw new Error('easydev config service is unavailable')
      // The read-only routing summary rides along so the settings card keeps
      // showing what is live after a save instead of blanking out. Clients strip
      // it from their snapshot: `config/save` rejects unknown top-level keys.
      const withSummary = config => ({ ...config, routing: buildRoutingSummary(config, Date.now()) })
      let saved
      let persisted
      if (typeof cfgSvc.updateWithMeta === 'function') {
        const result = await cfgSvc.updateWithMeta(nextConfig, { persist: true })
        saved = result.config
        persisted = result.persisted
      } else {
        saved = await cfgSvc.update(nextConfig, { persist: true })
        persisted = Boolean(cfgSvc.lastPersisted)
      }
      // Materialize the effective per-model thresholds into the preset
      // declaration. `syncPresetCompactionPolicies` never throws, so a preset
      // failure is reported in `compactionSync` and never rolls back the
      // persisted `easydev-config`. The catalog read is TTL-cached, so the
      // settings page's `models/list` shares it instead of reading twice.
      const overrides = saved?.compaction?.modelPolicies ?? []
      const { models: dshCatalog } = await getDshModelCatalog()
      const compactionSync = await syncPresetCompactionPolicies(ctx, { dshCatalog, overrides })
      return { ...withSummary(saved), persisted, compactionSync }
    },

    async listModels(options = {}) {
      const refresh = options?.refresh === true
      const [dshAuth, agy, dshCatalog] = await Promise.all([
        getDshAuthorizedModels({ allowCatalogFallback: true }),
        listAgyModelsCached({ refresh }),
        getDshModelCatalog({ refresh }),
      ])
      const dshModels = dshAuth.models
      const agyModels = Array.isArray(agy.models) ? agy.models : []
      const agyLabels = new Map(
        (Array.isArray(agy.entries) ? agy.entries : [])
          .filter(entry => entry && typeof entry.model === 'string' && entry.label)
          .map(entry => [entry.model, String(entry.label)]),
      )
      return {
        dshAuthorizedSource: dshAuth.source,
        dshAuthorized: dshModels.map(entry => ({
          provider: String(entry.provider ?? ''),
          model: String(entry.model ?? entry.id ?? ''),
          label: entry.label ? String(entry.label) : undefined,
        })),
        dshSelectionEnabled: dshAuth.enabled,
        dshDefaultRoute: dshAuth.defaultRoute ?? null,
        dshCatalogSource: dshCatalog.source,
        dshCatalog: dshCatalog.models,
        // Keep agy models separate from dshCatalog: mixing them would pollute
        // DSH subagent allowlist validation (design §2.4).
        agyCatalog: agyModels.map(model => ({
          provider: 'agy',
          providerName: 'Antigravity (agy)',
          model,
          modelName: agyLabels.get(model) ?? model,
        })),
        agyStatus: {
          available: Boolean(agy.available),
          models: [...agyModels],
          error: agy.error ? boundAgyError(agy.error) : null,
        },
      }
    },

    // Dispatch-time capability lookup (`easydevService` surface, next to
    // `listModels`) so embedders/tests can stub it through the same service.
    // Fail-open by construction: a throwing catalog read is `known: false`.
    async resolveDshReasoningSupport({ provider, model } = {}) {
      let catalog = null
      try {
        catalog = await getDshModelCatalog()
      } catch (error) {
        ctx.logger?.warn?.(`easydev service: failed to read DSH model catalog for reasoning support: ${error instanceof Error ? error.message : String(error)}`)
        return { known: false, source: 'unknown', efforts: [], defaultEffort: null }
      }
      return resolveDshReasoningSupport({ provider, model, catalog })
    },

    async validateDshModelAllowlist(provider, model) {
      if (provider === 'inherit' && model === 'inherit') {
        return { ok: true }
      }
      // Security: authorization pre-check MUST ONLY trust dedicated subagent allowlist APIs,
      // never generic modelCatalog.list()
      const { models: allowlist } = await getDshAuthorizedModels({ allowCatalogFallback: false })
      if (allowlist.length === 0) {
        return {
          ok: false,
          reason: `DSH subagentModelSelection allowlist is empty or unavailable; cannot verify ${provider}/${model}`,
        }
      }
      const matched = allowlist.some(entry => {
        const pOk = provider === 'inherit' || entry.provider === provider
        const mOk = model === 'inherit' || entry.model === model || entry.id === model
        return pOk && mOk
      })
      if (!matched) {
        return {
          ok: false,
          reason: `Model ${provider}/${model} is not in Host subagentModelSelection allowlist`,
        }
      }
      return { ok: true }
    },
  }
}
