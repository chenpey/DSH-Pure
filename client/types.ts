/**
 * Shared client-side RPC faces (`client/types.ts`).
 *
 * Types only — no runtime code, so importing them never pulls the slot
 * registration entry (`client/index.tsx`) into a sibling component and the
 * client dependency graph stays acyclic.
 */

/** Host RPC face consumed by the Plugins-page settings card. */
export interface HostSettingsRpcClient {
  transport: 'connection-rpc'
  getConfig(): Promise<any>
  saveConfig(config: any): Promise<any>
  listModels(options?: { refresh?: boolean }): Promise<any>
}

/** Session-scoped command RPC face consumed by the Context Audit view. */
export interface PureRpcClient {
  getAudit(): Promise<any>
}
