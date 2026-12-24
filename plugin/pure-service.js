/**
 * DSH-Pure shared Host core service (`pure-service.js`).
 *
 * Thin composition of two independently usable parts:
 *  - `lib/model-catalog.js`: config read/write + Host/agy model catalog
 *    (no preset-isolated dependency, so the root-scoped settings RPC reuses it)
 *  - `lib/audit-aggregator.js`: session audit aggregation over the isolated
 *    `pureStateStore` + read-only session services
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
import { createAuditAggregator, AUDIT_TARGET_BYTES } from './lib/audit-aggregator.js'
import { createModelCatalog } from './lib/model-catalog.js'

export const name = 'dsh-pure-service'
// All collaborators are optional and resolved through ctx.get() at call time.
export const inject = []

export { AUDIT_TARGET_BYTES }

export function createPureService(ctx, internals = {}) {
  return {
    ...createModelCatalog(ctx, internals),
    ...createAuditAggregator(ctx, internals),
  }
}

export function apply(ctx) {
  const service = createPureService(ctx)
  if (typeof ctx.provide === 'function') {
    ctx.provide('pureService', service)
  } else {
    ctx.pureService = service
  }
}
