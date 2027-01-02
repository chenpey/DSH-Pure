/**
 * `agy models` parsing, probing and cache management (`plugin/lib/agy/models.js`).
 *
 * Only Node built-ins and `../shared.js` may be imported here so the catalog
 * stays decoupled from the Host service layer and preset-isolated stores.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { resolveDshHome, writeFileAtomic } from '../shared.js'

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
const MAX_AGY_ERROR_CHARS = 1024
const DEFAULT_AGY_MODELS_TTL_MS = 30_000

// Shared default `agy models` cache across `createAgyModelsCatalog` instances
// (root `settings-rpc` + preset-scoped `easydev-service`) so opening the Plugins
// page and querying models inside a session do not spawn duplicate probes.
// Callers injecting custom `listAgyModels`/`now`/`agyModelsTtlMs` — or an
// explicit `agyModelsCachePath` — keep an isolated per-instance cache and never
// touch the on-disk catalog.
const sharedAgyModelsState = { cache: null, inFlight: null }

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

function boundAgyError(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > MAX_AGY_ERROR_CHARS ? `${text.slice(0, MAX_AGY_ERROR_CHARS)}…` : text
}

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

export function createAgyModelsCatalog({ listAgyModels, now, agyModelsTtlMs, agyModelsCachePath, onCacheWriteError } = {}) {
  // Tests/embedders that inject their own probe/clock/TTLs stay hermetic: no
  // module-level cache and no disk cache unless they pass `agyModelsCachePath`.
  const usesDefaultProbe = listAgyModels === undefined
    && now === undefined
    && agyModelsTtlMs === undefined
  const listAgyModelsFn = listAgyModels ?? defaultListAgyModels
  const nowFn = now ?? (() => Date.now())
  const ttlMs = agyModelsTtlMs ?? DEFAULT_AGY_MODELS_TTL_MS
  const resolvedCachePath = agyModelsCachePath !== undefined
    ? agyModelsCachePath
    : (usesDefaultProbe ? defaultAgyModelsCachePath() : null)
  const agyState = (usesDefaultProbe && agyModelsCachePath === undefined)
    ? sharedAgyModelsState
    : { cache: null, inFlight: null }
  // `agyModelsTtlMs: 0` keeps its historical meaning — no caching at all, so
  // every models/list re-probes. Otherwise the in-memory TTL only throttles
  // re-reading the expiry-free disk cache inside one Host process.
  const agyCaching = ttlMs > 0

  const rememberAgyModels = value => {
    if (agyCaching) agyState.cache = { value, expiresAt: nowFn() + ttlMs }
    return value
  }

  // `easydev-models` is user-refreshed, never polled. The disk cache plus in-flight
  // de-duplication keep `agy models` (a ~4s network probe) off the
  // settings-page load path; `{ refresh: true }` re-probes and rewrites it.
  const listAgyModelsCached = ({ refresh = false } = {}) => {
    if (!refresh && agyCaching && agyState.cache && nowFn() < agyState.cache.expiresAt) {
      return Promise.resolve(agyState.cache.value)
    }
    if (agyState.inFlight) return agyState.inFlight
    if (!refresh && agyCaching) {
      const diskCache = readAgyModelsCacheFile(resolvedCachePath)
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
            writeAgyModelsCacheFile(
              resolvedCachePath,
              value.models,
              nowFn(),
              onCacheWriteError,
              Array.isArray(value.entries) ? value.entries : null,
            )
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

  return { listAgyModels: listAgyModelsCached }
}
