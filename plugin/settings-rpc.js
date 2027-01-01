/**
 * EasyDev settings Host RPC (`plugin/settings-rpc.js`).
 *
 * Exposes the plugin's configuration and model catalog on DSH's authenticated
 * generic Connection channel (`/easydev`) so the Plugins-page settings card
 * works without an active Session and does not write `command/run` records
 * into any Session log.
 *
 * It also serves the session sidebar's agy run card (`agy/list`, `agy/cancel`):
 * preset-isolated agy runs are read through the shared `lib/agy-feeds.js`
 * registry instead of a root-realm `easydevStateStore` (which never exists here).
 *
 * `update/check` reports whether a newer EasyDev exists on GitHub and whether
 * an in-page update is waiting for a DSH restart (`lib/update-check.js`):
 * `current` is the running module version (read once at import), `installed`
 * is read from the profile on disk, and `restartRequired` is derived live from
 * `installed > current` — nothing is persisted, so a reload keeps prompting.
 * Every answer also carries a live `updating` flag from the updater: a settings
 * card rebuilt by DSH's client HMR while an update is running recovers its busy
 * state and polls until the run finishes.
 * `update/run` performs that update through
 * `lib/update-run.js` (pnpm update + freshly installed `easydev-sync --apply`,
 * the same sequence as the terminal `easydev-update` command). EasyDev is
 * preset-mounted, so the new version takes effect only after a full DSH
 * restart; the client banner carries that restart prompt.
 *
 * Only owner Peers may read or save configuration. All inputs are validated
 * here and again by `easydevConfig` before reaching storage.
 */
import { listAgyFeeds } from './lib/agy-feeds.js'
import { listTodoFeeds } from './lib/todo-feeds.js'
import { annotatePendingDecisions } from './lib/todo-manager.js'
import { createModelCatalog } from './lib/model-catalog.js'
import { createCompactionBootstrap } from './lib/compaction-bootstrap.js'
import { buildRoutingSummary } from './lib/model-router.js'
import { createUpdateChecker } from './lib/update-check.js'
import {
  createProfileUpdater,
  readInstalledVersion as readProfileInstalledVersion,
  resolveProfileDir,
} from './lib/update-run.js'
import { getService } from './ctx-service.js'
import { isPlainObject } from './lib/shared.js'

export const name = 'easydev-settings-rpc'
// `connection` is resolved at call time / via optional ctx.inject so the
// plugin still loads in headless profiles without a Web connection.
export const inject = []

export const SETTINGS_RPC_CHANNEL = '/easydev'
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
 * Pick the todo snapshot for one session: iterate `listTodoFeeds()` and take
 * the first snapshot with items or a non-zero version (the same feed selection
 * `todo/get` uses, so `agy/list` annotation judges against the snapshot the
 * todo Dock sees). With `bestEffort`, a throwing feed is skipped instead of
 * failing the caller: the Agy panel badge is advisory metadata and must never
 * be taken down by a broken todo store. Returns the chosen snapshot, or `null`
 * when no feed answered.
 */
async function pickTodoSnapshot(sessionId, { bestEffort = false } = {}) {
  let chosen = null
  for (const feed of listTodoFeeds()) {
    let snapshot
    try {
      snapshot = await feed.getSnapshot(sessionId)
    } catch (error) {
      if (bestEffort) continue
      throw error
    }
    if (!chosen) chosen = snapshot
    if ((snapshot?.items?.length ?? 0) > 0 || (snapshot?.version ?? 0) > 0) return snapshot
  }
  return chosen
}

/**
 * Build the `/easydev` endpoint handler over an EasyDevService-like face.
 * Endpoints: `config/get`, `config/save` `{ config }`, `models/list`
 * `{ refresh? }`, `update/check` `{ refresh? }`, `update/run` `{}`,
 * `agy/list` `{ sessionId }`, `agy/cancel` `{ sessionId, runId }`.
 */
export function createSettingsRpcHandler(service) {
  return async (method, payload, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return failure('easydev/forbidden', 'EasyDev settings require owner access')
    }
    if (byteLength(payload) > SETTINGS_REQUEST_MAX_BYTES) {
      return failure('easydev/invalid-args', `EasyDev settings request exceeds ${SETTINGS_REQUEST_MAX_BYTES} bytes`)
    }
    try {
      signal?.throwIfAborted?.()
      let value
      if (method === 'config/get') {
        const config = service.getConfig()
        // Read-only routing summary so the settings card can show what is live
        // right now. `config/get` never reads the model catalog. `config/save`
        // still rejects unknown top-level keys, so the client snapshots only
        // `roles`/`workflow`/`models`/`compaction` and never sends `routing` or
        // `compactionSync` back.
        value = {
          ...config,
          routing: buildRoutingSummary(config, Date.now()),
        }
      } else if (method === 'config/save') {
        if (!isPlainObject(payload)) {
          return failure('easydev/invalid-args', 'config/save payload must be an object')
        }
        if (!isPlainObject(payload.config)) {
          return failure('easydev/invalid-args', 'config/save requires payload.config to be an object')
        }
        const extraKeys = Object.keys(payload).filter(k => k !== 'config')
        if (extraKeys.length > 0) {
          const shown = extraKeys.slice(0, 5).map(key => {
            const clean = key.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').slice(0, 64)
            return key.length > 64 ? `${clean}…` : clean
          })
          const more = extraKeys.length > shown.length ? ` (+${extraKeys.length - shown.length} more)` : ''
          return failure('easydev/invalid-args', `config/save unexpected top-level key(s): ${shown.join(', ')}${more}`)
        }
        // The service returns the saved config plus read-only `routing` and
        // `compactionSync`; the RPC passes that result through untouched.
        value = await service.saveConfig(payload.config)
      } else if (method === 'models/list') {
        if (payload?.refresh !== undefined && typeof payload.refresh !== 'boolean') {
          return failure('easydev/invalid-args', 'models/list payload.refresh must be a boolean')
        }
        // `refresh: true` forces a fresh `agy models` probe, bypassing the cache.
        value = await service.listModels({ refresh: payload?.refresh === true })
      } else if (method === 'update/check') {
        if (payload?.refresh !== undefined && typeof payload.refresh !== 'boolean') {
          return failure('easydev/invalid-args', 'update/check payload.refresh must be a boolean')
        }
        // Read-only comparison; `refresh: true` bypasses the in-process
        // one-minute cache.
        value = await service.checkUpdate({ refresh: payload?.refresh === true })
      } else if (method === 'update/run') {
        if (payload !== undefined && (!isPlainObject(payload) || Object.keys(payload).length > 0)) {
          return failure('easydev/invalid-args', 'update/run payload must be an empty object')
        }
        if (typeof service.runUpdate !== 'function') {
          return failure('easydev/unavailable', '当前环境不支持在设置页更新 EasyDev；请在终端运行 `dsh plugin --profile desktop exec easydev-update`。')
        }
        value = await service.runUpdate()
      } else if (method === 'agy/list') {
        if (!isPlainObject(payload) || !isAgyId(payload.sessionId)) {
          return failure('easydev/invalid-args', 'agy/list requires payload.sessionId to be a non-empty string')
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
          // Only rows carrying `blockedQuestions` need the todo snapshot, so the
          // steady-state poll (no pending questions) stays free of extra storage
          // reads. Reading the snapshot is best-effort: a failing todo store
          // degrades to "no todo items" and the unbound chain rule still
          // converges follow-up rounds instead of failing `agy/list`.
          let todoItems = []
          if (merged.some(row => Array.isArray(row?.blockedQuestions) && row.blockedQuestions.length > 0)) {
            const todoSnapshot = await pickTodoSnapshot(sessionId, { bestEffort: true })
            todoItems = Array.isArray(todoSnapshot?.items) ? todoSnapshot.items : []
          }
          value = {
            sessionId,
            available: true,
            running: [...running.values()].sort((a, b) => b.startedAt - a.startedAt),
            history: annotatePendingDecisions(merged, todoItems),
            ...(truncated ? { truncated: true } : {}),
          }
        }
      } else if (method === 'agy/cancel') {
        if (!isAgyId(payload?.sessionId) || !isAgyId(payload?.runId)) {
          return failure('easydev/invalid-args', 'agy/cancel requires payload.sessionId and payload.runId to be non-empty strings')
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
          return failure('easydev/not-found', `未找到 agy 运行：${payload.runId}`)
        }
        value = canceled
      } else if (method === 'todo/get') {
        if (!isPlainObject(payload) || !isAgyId(payload.sessionId)) {
          return failure('easydev/invalid-args', 'todo/get requires payload.sessionId to be a non-empty string')
        }
        const sessionId = payload.sessionId
        const feeds = listTodoFeeds()
        if (feeds.length === 0) {
          value = {
            sessionId,
            available: false,
            version: 0,
            nextSeq: 1,
            updatedAt: null,
            items: [],
            summary: {
              total: 0,
              pending: 0,
              inProgress: 0,
              blocked: 0,
              done: 0,
              skipped: 0,
              activeRuns: 0,
              failedItems: 0,
            },
          }
        } else {
          value = { ...(await pickTodoSnapshot(sessionId)), available: true }
        }
      } else {
        return failure('easydev/unknown-method', `Unknown EasyDev settings method: ${String(method)}`)
      }
      if (byteLength(value) > SETTINGS_RESPONSE_MAX_BYTES) {
        return failure('easydev/response-too-large', `EasyDev settings response exceeds ${SETTINGS_RESPONSE_MAX_BYTES} bytes`)
      }
      return { ok: true, value }
    } catch (error) {
      if (signal?.aborted) throw error
      return failure('easydev/request-failed', error instanceof Error ? error.message : String(error))
    }
  }
}

export function apply(ctx) {
  // Root-scoped: only a `model-catalog` is built here, so this scope never pulls
  // in the preset-isolated `easydevStateStore` that a full `easydevService` would
  // require. Default `agy models` reads share the module-level
  // TTL cache in `model-catalog.js` with the preset-scoped `easydevService`.
  // One update checker per apply(): its one-minute cache lives on the instance, so
  // the `check` method must stay bound to it (never passed unbound).
  // `current` stays the running version (the checker's default, read once at
  // module import): a hoisted pnpm update overwrites `node_modules/@local/easydev`
  // in place, so re-reading disk per check would report the new version before
  // DSH has restarted into it. The profile on disk is injected separately as
  // `installed`, from which the checker derives `restartRequired` live.
  const readInstalledVersion = () => {
    try {
      const dir = resolveProfileDir({ ctx })
      return typeof dir === 'string' && dir !== '' ? readProfileInstalledVersion(dir) : ''
    } catch {
      return ''
    }
  }
  const updater = createProfileUpdater({ ctx })
  // `updating` rides every `update/check` answer live, so a settings card that
  // DSH's client HMR rebuilt mid-update recovers its busy state from the Host.
  const checker = createUpdateChecker({
    readInstalledVersion,
    isUpdating: () => updater.isUpdating(),
  })
  const catalog = createModelCatalog(ctx)
  const handler = createSettingsRpcHandler({
    ...catalog,
    async checkUpdate(options) {
      return checker.check(options)
    },
    async runUpdate() {
      // Drop the pre-update answer before the runner starts and again when it
      // finishes: a card remounted mid-update polls `update/check` while pnpm
      // replaces files and must never be served the pre-update comparison from
      // the one-minute cache (nor keep a mid-update frame cached afterwards).
      checker.invalidate()
      try {
        return await updater.runUpdate()
      } finally {
        // The installed version may have changed: the next check must re-read it.
        checker.invalidate()
      }
    },
  })
  // Materialize the current catalog's recommended compaction thresholds (plus
  // the user's explicit `easydev-config.compaction.modelPolicies` overrides)
  // once this Host loads, so a fresh install / upgrade / new catalog model
  // gets the per-model thresholds without saving the settings card first.
  // `run()` never throws and skips without side effects when the Host has no
  // `configEditor`.
  const bootstrap = createCompactionBootstrap({
    ctx,
    catalog,
    getConfig: () => getService(ctx, 'easydevConfig')?.get() ?? null,
    logger: ctx.logger,
  })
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
    // Same inject mechanism for the load-time compaction bootstrap: the Host
    // only invokes the callback once `loader` / `configEditor` / `easydevConfig`
    // are available. `run()` swallows every error, so `void` is safe here.
    ctx.inject(['loader', 'configEditor', 'easydevConfig'], () => { void bootstrap.run() })
  } else {
    register(ctx)
  }
}
