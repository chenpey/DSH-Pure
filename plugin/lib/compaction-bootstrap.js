/**
 * Load-time compaction bootstrap (`plugin/lib/compaction-bootstrap.js`).
 *
 * The per-model thresholds only materialize into the Host `preset-easydev`
 * declaration through `syncPresetCompactionPolicies`. Running that sync only on
 * `config/save` means a fresh install, an upgrade, or a new model in the
 * catalog keeps every model on the preset fallback (`0.68`) until the user
 * happens to open the settings card and save. This bootstrap runs the same
 * sync once when the Host loads the settings RPC plugin, so the recommended
 * thresholds (`1M → 0.40`, `1.05M → 0.38`, …) are live with zero clicks.
 *
 * It is deliberately fail-open and idempotent:
 *  - it waits for the Host Loader (`loader.await()`) so `agent-preset`, `llm`
 *    and `modelController` are mounted before the catalog is read;
 *  - an already materialized declaration is `unchanged` (zero `editor.edit()`
 *    calls, no preset generation churn), so every later load is a no-op;
 *  - a transient oracle (catalog still unavailable, `preset-easydev` row or
 *    `compaction-basic` plugin not mounted yet, a failing `editor.edit()`) is
 *    retried a bounded number of times with unref'd timers, then degrades to a
 *    warning — never a throw, never a rejected promise;
 *  - without `configEditor` / `configuration()` (older Host, plain test
 *    doubles) it returns immediately with zero timers and zero side effects.
 */
import { getService } from '../ctx-service.js'
import { syncPresetCompactionPolicies } from './compaction-sync.js'

/**
 * Retry backoff for the load-time sync: 3 retries (4 attempts in total).
 * Short enough to land before the user reaches a session, long enough to ride
 * out a Host still mounting preset fibers.
 */
export const COMPACTION_BOOTSTRAP_RETRY_DELAYS_MS = Object.freeze([300, 1200, 3000])

/** Unref'd so a pending retry never keeps the Host process alive on exit. */
function defaultSleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer?.unref?.()
  })
}

// Sync outcomes that only mean "the preset is mid-mount, try again shortly".
const RETRYABLE_SYNC_REASONS = new Set(['preset_entry_not_found', 'compaction_plugin_not_found'])
// Permanent: the Host simply has no editable preset surface.
const PERMANENT_SYNC_REASONS = new Set(['no_config_editor', 'no_configuration_api'])

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the load-time compaction bootstrap.
 *
 * `catalog` must expose `readDshModelCatalog()` (the TTL-cached catalog read
 * of `createModelCatalog`); `getConfig` returns the current `easydev-config`
 * (re-read on every attempt so a concurrent save is honored); `delaysMs` and
 * `sleep` are injectable for tests.
 *
 * @returns {{ run: () => Promise<object> }} `run()` never throws and shares one
 *   in-flight promise across concurrent calls (no duplicate preset writes).
 */
export function createCompactionBootstrap({
  ctx,
  catalog,
  getConfig,
  logger = null,
  delaysMs = COMPACTION_BOOTSTRAP_RETRY_DELAYS_MS,
  sleep = defaultSleep,
} = {}) {
  const warn = message => {
    try {
      logger?.warn?.(message)
    } catch {
      // A throwing logger must never turn a degraded bootstrap into a rejection.
    }
  }
  const info = message => {
    try {
      logger?.info?.(message)
    } catch {
      // Same isolation for the informational log line.
    }
  }

  const runOnce = async () => {
    let attempts = 0
    try {
      // (a) Without an editable preset surface there is nothing to sync: bail
      // out before scheduling any timer (older Host, plain test doubles).
      const editor = getService(ctx, 'configEditor')
      if (!editor || typeof editor.edit !== 'function') {
        return { status: 'skipped', reason: 'no_config_editor', attempts }
      }
      if (typeof editor.configuration !== 'function') {
        return { status: 'skipped', reason: 'no_configuration_api', attempts }
      }
      // (b) Wait for every Host Loader fiber (`agent-preset`, `llm`,
      // `modelController`, `compaction-basic`) to settle. A missing or failing
      // loader is not fatal: the catalog read below retries instead.
      try {
        const loader = getService(ctx, 'loader')
        if (loader && typeof loader.await === 'function') await loader.await()
      } catch {
        // Ignore: the attempt loop reports an unavailable catalog.
      }
      const delays = Array.isArray(delaysMs) ? delaysMs : []
      for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        attempts = attempt + 1
        let result
        try {
          // (c1) Read the current catalog through the 30s TTL cache: an
          // unavailable/empty catalog is retried, then degraded to a warning
          // (the preset fallback still applies).
          const readCatalog = typeof catalog?.readDshModelCatalog === 'function'
            ? catalog.readDshModelCatalog.bind(catalog)
            : null
          const dshCatalog = readCatalog ? await readCatalog() : null
          const models = Array.isArray(dshCatalog?.models) ? dshCatalog.models : []
          if (!readCatalog || models.length === 0 || dshCatalog?.source === 'unavailable') {
            if (attempt < delays.length) {
              await sleep(delays[attempt])
              continue
            }
            warn(`easydev compaction bootstrap: DSH model catalog unavailable after ${attempts} attempt(s); per-model thresholds keep the preset fallback.`)
            return { status: 'skipped', reason: 'catalog_unavailable', attempts }
          }
          // (c2) Re-read `easydev-config` every attempt so a save that raced
          // the load contributes its explicit overrides.
          const config = typeof getConfig === 'function' ? getConfig() : null
          const overrides = config?.compaction?.modelPolicies ?? []
          result = await syncPresetCompactionPolicies(ctx, { dshCatalog: models, overrides })
        } catch (error) {
          // An unexpected throw is a retryable failure, never a rejection.
          result = { status: 'failed', policyCount: 0, reason: 'bootstrap_failed', message: messageOf(error) }
        }
        if (result?.status === 'synced') {
          info(`easydev compaction bootstrap: materialized ${result.policyCount} compaction model polic${result.policyCount === 1 ? 'y' : 'ies'} into preset-easydev.`)
          return { status: 'synced', policyCount: result.policyCount, attempts }
        }
        if (result?.status === 'unchanged') {
          // Steady state on every subsequent load: already materialized, zero writes.
          return { status: 'unchanged', policyCount: result.policyCount, attempts }
        }
        const reason = result?.reason
        if (result?.status === 'skipped' && PERMANENT_SYNC_REASONS.has(reason)) {
          return { ...result, attempts }
        }
        const retryable = result?.status === 'failed' || (result?.status === 'skipped' && RETRYABLE_SYNC_REASONS.has(reason))
        if (retryable && attempt < delays.length) {
          await sleep(delays[attempt])
          continue
        }
        // Retries exhausted (or an unrecognized outcome): degrade with a warning
        // and hand the structured sync result back with the attempt count.
        warn(`easydev compaction bootstrap: compaction threshold sync ${result?.status ?? 'failed'} (${reason ?? 'unknown'})${result?.message ? `: ${result.message}` : ''} after ${attempts} attempt(s).`)
        return { ...(result ?? { status: 'failed', policyCount: 0, reason: 'bootstrap_failed' }), attempts }
      }
      // The loop always returns; this is only a defensive fallback.
      return { status: 'failed', policyCount: 0, reason: 'bootstrap_failed', attempts }
    } catch (error) {
      warn(`easydev compaction bootstrap: unexpected failure: ${messageOf(error)}`)
      return { status: 'failed', policyCount: 0, reason: 'bootstrap_failed', message: messageOf(error), attempts }
    }
  }

  // Concurrent `run()` calls (e.g. a Host that injects the plugin twice in one
  // tick) share one in-flight attempt chain instead of racing duplicate writes.
  let inFlight = null
  const run = () => {
    if (!inFlight) {
      inFlight = runOnce().finally(() => { inFlight = null })
    }
    return inFlight
  }
  return { run }
}
