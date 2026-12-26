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

/** One `models.<name>.routes[].candidates[]` binding. */
export interface RouteCandidateConfig {
  provider: string
  model: string
  reasoningEffort?: string
  /** agy candidates only. */
  totalTimeoutSec?: number
}

/** One `models.<name>.routes[]` entry; the fallback route has neither `days` nor `windows`. */
export interface RouteConfig {
  name?: string
  /** ISO weekdays 1..7 (1 = 周一). */
  days?: number[]
  windows?: Array<[string, string]>
  candidates: RouteCandidateConfig[]
}

/** One logical model (`models.<name>`). */
export interface LogicalModelConfig {
  timeZone?: string
  routes: RouteConfig[]
}

/** The whole `config.models` block, keyed by logical model name. */
export type LogicalModelsConfig = Record<string, LogicalModelConfig>

/**
 * Read-only per-role routing summary the Host may return on `config/get`
 * (`config.routing`); `null` for direct-provider roles, `{ error }` when the
 * routing plan cannot be evaluated. Never sent back to `config/save`.
 */
export interface RoleRoutingSummary {
  logicalModel?: string
  activeRoute?: string | null
  candidates?: Array<{ provider: string; model: string }>
  /** Deterministic first pick for this role + logical model (not session-scoped). */
  preferred?: { provider: string; model: string } | null
  /** The complete binding this role resolves to right now. */
  resolved?: RouteCandidateConfig | null
  nextSwitchAt?: number | null
  error?: string
}
