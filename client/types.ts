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

/** `roles.<role>.provider` sentinel: resolve through `config.models` (spec §1). */
export type AutoProvider = 'auto'

/**
 * One `models.<name>.entries[]` binding; `days`/`windows` are the entry's own
 * availability window and are both omitted for an always-available entry.
 */
export interface RouteEntryConfig {
  provider: string
  model: string
  reasoningEffort?: string
  /** agy entries only. */
  totalTimeoutSec?: number
  /** ISO weekdays 1..7 (1 = 周一); omitted/empty = any day. */
  days?: number[]
  /** `[HH:MM, HH:MM]` pairs; omitted/empty = all day. */
  windows?: Array<[string, string]>
}

/** One route (`models.<name>`): ordered entries = priority + failover chain. */
export interface RouteConfig {
  timeZone?: string
  entries: RouteEntryConfig[]
}

/** The whole `config.models` block, keyed by route name. */
export type LogicalModelsConfig = Record<string, RouteConfig>

/**
 * Read-only per-role routing summary the Host may return on `config/get`
 * (`config.routing`); `null` for direct-provider roles, `{ error }` when the
 * routing plan cannot be evaluated. Never sent back to `config/save`.
 */
export interface RoleRoutingSummary {
  route?: string
  /** Entries available right now, in configuration order. */
  candidates?: Array<{ provider: string; model: string }>
  /** The complete binding this role resolves to right now. */
  resolved?: RouteEntryConfig | null
  nextSwitchAt?: number | null
  error?: string
}
