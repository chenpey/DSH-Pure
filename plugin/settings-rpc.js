/**
 * DSH-Pure settings Host RPC (`plugin/settings-rpc.js`).
 *
 * Exposes the plugin's configuration and model catalog on DSH's authenticated
 * generic Connection channel (`/dsh-pure`) so the Plugins-page settings card
 * works without an active Session and does not write `command/run` records
 * into any Session log.
 *
 * It also serves the session sidebar's agy run card (`agy/list`, `agy/cancel`):
 * preset-isolated agy runs are read through the shared `lib/agy-feeds.js`
 * registry instead of a root-realm `pureStateStore` (which never exists here).
 *
 * Only owner Peers may read or save configuration. All inputs are validated
 * here and again by `pureConfig` before reaching storage.
 */
import { listAgyFeeds } from './lib/agy-feeds.js'
import { createModelCatalog } from './lib/model-catalog.js'
import { buildRoutingSummary } from './lib/model-router.js'
import { getService } from './ctx-service.js'
import { isPlainObject } from './lib/shared.js'

export const name = 'dsh-pure-settings-rpc'
// `connection` is resolved at call time / via optional ctx.inject so the
// plugin still loads in headless profiles without a Web connection.
export const inject = []

export const SETTINGS_RPC_CHANNEL = '/dsh-pure'
export const SETTINGS_REQUEST_MAX_BYTES = 64 * 1024
// Settings RPC is out-of-band (never written to session logs / model context);
// keep a generous ceiling so multi-provider model catalogs never truncate.
const SETTINGS_RESPONSE_MAX_BYTES = 512 * 1024
// agy run ids (`sessionId` / `runId`) share one bound on the RPC boundary.
const AGY_ID_MAX_CHARS = 200
// Keeps the sidebar's history list at the same size as `AGY_UI_HISTORY_LIMIT`
// in `agy-provider.js` even when several feeds are merged.
const AGY_HISTORY_LIMIT = 20

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

function isAgyId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= AGY_ID_MAX_CHARS
}

function byteLength(value) {
  try {
    const text = JSON.stringify(value ?? null)
    return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Build the `/dsh-pure` endpoint handler over a PureService-like face.
 * Endpoints: `config/get`, `config/save` `{ config }`, `models/list`,
 * `agy/list` `{ sessionId }`, `agy/cancel` `{ sessionId, runId }`.
 */
export function createSettingsRpcHandler(service) {
  return async (method, payload, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return failure('dsh-pure/forbidden', 'DSH-Pure settings require owner access')
    }
    if (byteLength(payload) > SETTINGS_REQUEST_MAX_BYTES) {
      return failure('dsh-pure/invalid-args', `DSH-Pure settings request exceeds ${SETTINGS_REQUEST_MAX_BYTES} bytes`)
    }
    try {
      signal?.throwIfAborted?.()
      let value
      if (method === 'config/get') {
        const config = service.getConfig()
        // Read-only routing summary so the settings card can show what is live
        // right now. `config/save` still rejects unknown top-level keys, so the
        // client snapshots only `roles`/`workflow`/`models` and never sends
        // `routing` back.
        value = { ...config, routing: buildRoutingSummary(config, Date.now()) }
      } else if (method === 'config/save') {
        if (!isPlainObject(payload)) {
          return failure('dsh-pure/invalid-args', 'config/save payload must be an object')
        }
        if (!isPlainObject(payload.config)) {
          return failure('dsh-pure/invalid-args', 'config/save requires payload.config to be an object')
        }
        const extraKeys = Object.keys(payload).filter(k => k !== 'config')
        if (extraKeys.length > 0) {
          const shown = extraKeys.slice(0, 5).map(key => {
            const clean = key.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').slice(0, 64)
            return key.length > 64 ? `${clean}…` : clean
          })
          const more = extraKeys.length > shown.length ? ` (+${extraKeys.length - shown.length} more)` : ''
          return failure('dsh-pure/invalid-args', `config/save unexpected top-level key(s): ${shown.join(', ')}${more}`)
        }
        value = await service.saveConfig(payload.config)
      } else if (method === 'models/list') {
        if (payload?.refresh !== undefined && typeof payload.refresh !== 'boolean') {
          return failure('dsh-pure/invalid-args', 'models/list payload.refresh must be a boolean')
        }
        // `refresh: true` forces a fresh `agy models` probe, bypassing the cache.
        value = await service.listModels({ refresh: payload?.refresh === true })
      } else if (method === 'agy/list') {
        if (!isPlainObject(payload) || !isAgyId(payload.sessionId)) {
          return failure('dsh-pure/invalid-args', 'agy/list requires payload.sessionId to be a non-empty string')
        }
        const sessionId = payload.sessionId
        const feeds = listAgyFeeds()
        if (feeds.length === 0) {
          value = { sessionId, available: false, running: [], history: [] }
        } else {
          const running = new Map()
          const history = new Map()
          let truncated = false
          for (const feed of feeds) {
            const snapshot = await feed.listRuns(sessionId)
            if (snapshot.truncated) truncated = true
            // Several feeds may hold rows for the same runId; the first
            // registered feed wins, matching the `agy/cancel` probe order.
            for (const row of snapshot.running) {
              if (!running.has(row.runId)) running.set(row.runId, row)
            }
            for (const row of snapshot.history) {
              if (!history.has(row.runId)) history.set(row.runId, row)
            }
          }
          const merged = [...history.values()]
            .sort((a, b) => (b.endedAt ?? b.createdAt ?? 0) - (a.endedAt ?? a.createdAt ?? 0))
          if (merged.length > AGY_HISTORY_LIMIT) {
            merged.length = AGY_HISTORY_LIMIT
            truncated = true
          }
          value = {
            sessionId,
            available: true,
            running: [...running.values()].sort((a, b) => b.startedAt - a.startedAt),
            history: merged,
            ...(truncated ? { truncated: true } : {}),
          }
        }
      } else if (method === 'agy/cancel') {
        if (!isAgyId(payload?.sessionId) || !isAgyId(payload?.runId)) {
          return failure('dsh-pure/invalid-args', 'agy/cancel requires payload.sessionId and payload.runId to be non-empty strings')
        }
        let canceled = null
        for (const feed of listAgyFeeds()) {
          try {
            canceled = await feed.cancelRun(payload.sessionId, payload.runId)
            break
          } catch (error) {
            // `AGY_RUN_NOT_FOUND` means "not this feed's run": try the next one.
            if (error?.code !== 'AGY_RUN_NOT_FOUND') throw error
          }
        }
        if (canceled === null) {
          return failure('dsh-pure/not-found', `未找到 agy 运行：${payload.runId}`)
        }
        value = canceled
      } else {
        return failure('dsh-pure/unknown-method', `Unknown DSH-Pure settings method: ${String(method)}`)
      }
      if (byteLength(value) > SETTINGS_RESPONSE_MAX_BYTES) {
        return failure('dsh-pure/response-too-large', `DSH-Pure settings response exceeds ${SETTINGS_RESPONSE_MAX_BYTES} bytes`)
      }
      return { ok: true, value }
    } catch (error) {
      if (signal?.aborted) throw error
      return failure('dsh-pure/request-failed', error instanceof Error ? error.message : String(error))
    }
  }
}

export function apply(ctx) {
  // Root-scoped: only a `model-catalog` is built here, so this scope never pulls
  // in `audit-aggregator` or the preset-isolated `pureStateStore` that a full
  // `pureService` would require. Default `agy models` reads share the module-level
  // TTL cache in `model-catalog.js` with the preset-scoped `pureService`.
  const handler = createSettingsRpcHandler(createModelCatalog(ctx))
  // Inject both `connection` and `webServer`: `connection.rpc.handle()`
  // registers a physical route through the caller scope's WebServer service,
  // so a scope with only `connection` fails with "RPC channels require a WebServer".
  const register = scope => {
    const connection = getService(scope, 'connection')
    if (connection && typeof connection.rpc?.handle === 'function') {
      connection.rpc.handle(SETTINGS_RPC_CHANNEL, handler)
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'webServer'], register)
  } else {
    register(ctx)
  }
}
