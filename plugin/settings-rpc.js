/**
 * DSH-Pure settings Host RPC (`plugin/settings-rpc.js`).
 *
 * Exposes the plugin's configuration and model catalog on DSH's authenticated
 * generic Connection channel (`/dsh-pure`) so the Plugins-page settings card
 * works without an active Session and does not write `command/run` records
 * into any Session log.
 *
 * Only owner Peers may read or save configuration. All inputs are validated
 * here and again by `pureConfig` before reaching storage.
 */
import { createModelCatalog } from './lib/model-catalog.js'
import { getService } from './ctx-service.js'
import { isPlainObject } from './lib/shared.js'

export const name = 'dsh-pure-settings-rpc'
// `connection` is resolved at call time / via optional ctx.inject so the
// plugin still loads in headless profiles without a Web connection.
export const inject = []

export const SETTINGS_RPC_CHANNEL = '/dsh-pure'
export const SETTINGS_REQUEST_MAX_BYTES = 64 * 1024
const SETTINGS_RESPONSE_MAX_BYTES = 32 * 1024

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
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
 * Endpoints: `config/get`, `config/save` `{ config }`, `models/list`.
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
        value = service.getConfig()
      } else if (method === 'config/save') {
        if (!isPlainObject(payload) || !isPlainObject(payload.config)) {
          return failure('dsh-pure/invalid-args', 'config/save requires a { config } object')
        }
        value = await service.saveConfig(payload.config)
      } else if (method === 'models/list') {
        value = await service.listModels()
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
  // `pureService` would require. The `agy models` cache lives inside each
  // `createModelCatalog` instance, so this handler and the preset-scoped
  // `pureService` do NOT share it (one `agy models` run per instance).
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
