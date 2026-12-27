/**
 * EasyDev shared Host core service (`easydev-service.js`).
 *
 * Thin composition of two independently usable parts:
 *  - `lib/model-catalog.js`: config read/write + Host/agy model catalog
 *    (no preset-isolated dependency, so the root-scoped settings RPC reuses it)
 *  - `lib/audit-aggregator.js`: session audit aggregation over the isolated
 *    `easydevStateStore` + read-only session services
 *
 * Audit design (§4.4):
 *  - Reads DSH rc.5 `ctx.sessionProjections` (`tokenUsage`, `contextBreakdown`)
 *    and falls back to legacy `ctx.tokenMeter` shims; NEVER reads token counts
 *    from `turn/end`.
 *  - Aggregates tool call counts, tool latencies, and per-role latencies from
 *    `tool/call` & `tool/result` events across main + child sessions.
 *  - Explicitly marks `contextBreakdown` as heuristic estimation.
 *  - Returns ONLY counts, latencies, and token summaries — NEVER prompts,
 *    model outputs, tool outputs, or credentials.
 */
import { getService } from './ctx-service.js'
import { createAuditAggregator, AUDIT_TARGET_BYTES } from './lib/audit-aggregator.js'
import { createAuditLog, defaultAuditLogPath } from './lib/audit-log.js'
import { createModelCatalog } from './lib/model-catalog.js'

export const name = 'easydev-service'
// All collaborators are optional and resolved through ctx.get() at call time.
export const inject = []

export { AUDIT_TARGET_BYTES }

export function createEasyDevService(ctx, internals = {}) {
  return {
    ...createModelCatalog(ctx, internals),
    ...createAuditAggregator(ctx, internals),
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
