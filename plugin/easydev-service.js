/**
 * EasyDev shared Host core service (`easydev-service.js`).
 *
 * Wraps `lib/model-catalog.js` (config read/write + Host/agy model catalog,
 * reused by the root-scoped settings RPC) and provides the shared
 * `easydevAuditLog` JSONL event logger.
 */
import { getService } from './ctx-service.js'
import { createAuditLog, defaultAuditLogPath } from './lib/audit-log.js'
import { createModelCatalog } from './lib/model-catalog.js'

export const name = 'easydev-service'
// All collaborators are optional and resolved through ctx.get() at call time.
export const inject = []

export function createEasyDevService(ctx, internals = {}) {
  return {
    ...createModelCatalog(ctx, internals),
  }
}

export function apply(ctx) {
  const service = createEasyDevService(ctx)
  if (typeof ctx.provide === 'function') {
    ctx.provide('easydevService', service)
  } else {
    ctx.easydevService = service
  }
  if (!getService(ctx, 'easydevAuditLog')) {
    const auditLog = createAuditLog({ filePath: defaultAuditLogPath() })
    if (typeof ctx.provide === 'function') {
      ctx.provide('easydevAuditLog', auditLog)
    } else {
      ctx.easydevAuditLog = auditLog
    }
  }
}
