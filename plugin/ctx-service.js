/**
 * Optional-service accessor that works with both Cordis scoped contexts and
 * plain test doubles.
 *
 * In a real Cordis context, reading an uninjected service property throws
 * ("cannot get property ... without inject"), while `ctx.get(name)` safely
 * resolves optional services. Never write `ctx.get('x') ?? ctx.x`: the right
 * side runs on a miss and throws in production.
 */
export function getService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}
