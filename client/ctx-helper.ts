/**
 * DSH client context helper (`ctx-helper.ts`).
 *
 * DSH hands a plugin either a Cordis context (`ctx.get(name)`) or a plain
 * object of services (`ctx[name]`), depending on the host version. Every
 * client service lookup goes through this helper so the two shapes are read
 * the same way everywhere.
 */

/** Read one DSH client service from either context shape. */
export function getClientService(ctx: any, name: string): any {
  return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
}
