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
  listAgyRuns(sessionId: string): Promise<AgyRunsSnapshot>
  cancelAgyRun(sessionId: string, runId: string): Promise<any>
  getTodo(sessionId: string): Promise<TodoSnapshot>
  checkUpdate(options?: { refresh?: boolean }): Promise<UpdateCheckResult>
  runUpdate(): Promise<UpdateRunResult>
}

/**
 * `update/check`: live Host version comparison (nothing persisted). `latest ===
 * null` with `error` means the check itself failed (the card stays silent about
 * it); `hasUpdate` is only ever true for a strictly newer published version
 * compared against `installed` (falling back to `current` when unknown).
 * `current` is the running (module-loaded) version and never changes while the
 * Host is up; `installed` is the version present in the profile on disk (`''`
 * when unreadable); `restartRequired` is derived live from `installed > current`.
 */
export interface UpdateCheckResult {
  current: string
  installed?: string
  latest: string | null
  hasUpdate: boolean
  restartRequired?: boolean
  checkedAt: number
  error?: string
}

/**
 * `update/run`: run the installed `easydev-update` script once (update files +
 * sync rules), exactly like the terminal command. The new code loads only
 * after a DSH restart; the client then re-runs `update/check` and lets the top
 * banner carry the restart prompt 「已安装版本 X，重启 DSH 生效」 (derived from
 * the disk-vs-running comparison, nothing persisted).
 */
export interface UpdateRunResult {
  status: 'updated' | 'up-to-date'
  before: string | null
  after: string | null
}

/** One in-flight agy run (`agy/list` → `running[]`). */
export interface AgyRunningRow {
  runId: string
  role: string
  /** Follow-up rounds only: 1-based round number and the round it continues. */
  round?: number
  continuedFrom?: string | null
  model: string
  effectModel: string | null
  effectThoughtLevel: string | null
  startedAt: number
  elapsedSec: number
  toolCallCount: number
  lastToolLabel: string | null
  deniedPermissionCount: number
  lastDeniedTarget?: string | null
  lastDeniedReason?: string | null
  autoRecovering?: boolean
}

/** Structured blocking question returned by a role that needs a human decision. */
export interface BlockedQuestion {
  question: string
  options?: string[]
  default?: string
}

/** One terminal agy run (`agy/list` → `history[]`). */
export interface AgyHistoryRow {
  runId: string
  role: string
  model: string
  /** Follow-up rounds only: 1-based round number and the round it continues. */
  round?: number
  continuedFrom?: string | null
  /** completed | failed | canceled | timed_out | aborted ... */
  status: string
  errorCode: string | null
  effectModel: string | null
  effectThoughtLevel?: string | null
  createdAt: number | null
  endedAt: number | null
  durationMs: number | null
  toolCallCount?: number
  deniedPermissionCount?: number
  lastDeniedTarget?: string | null
  lastDeniedReason?: string | null
  autoRecovered?: boolean
  resumable?: boolean
  resumeMethod?: string | null
  blockedQuestions?: BlockedQuestion[]
  /**
   * Host-derived unresolved decision count: equal to `blockedQuestions.length`
   * while the round is still unresolved, `0` once a recorded `decision` or a
   * follow-up round converged it. Derived by `agy/list` with the same rule as
   * the TodoDock / G1 gate and only present on rows carrying `blockedQuestions`.
   */
  pendingDecisionCount?: number
  /**
   * Why a historical `blockedQuestions` row now counts as handled: `decision`
   * names the recorded decision source, `continued` the converging follow-up
   * round (`null` when unlabelled). Omitted while unresolved or unknown.
   */
  decisionResolution?: { by: 'decision'; source: string } | { by: 'continued'; round: number | null }
  outputSummary?: string
  outputTruncated?: boolean
}

/** `agy/list` value for one session; `available: false` means no feed is registered. */
export interface AgyRunsSnapshot {
  sessionId: string
  available: boolean
  running: AgyRunningRow[]
  history: AgyHistoryRow[]
  truncated?: boolean
}

/** One bound subagent/agy run joined at read time for a todo item. */
export interface TodoRunSummary {
  id: string
  provider: 'dsh_subagent' | 'agy' | string
  role: string
  status: string
  round?: number
  createdAt: number | null
  endedAt: number | null
  elapsedSec?: number
  toolCallCount?: number
  errorCode?: string | null
  /** Completed agy runs only: how many `blockedQuestions` the run reported. */
  blockedQuestionCount?: number
}

/** One todo item with read-time projected shard status. */
export interface TodoItemView {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'blocked' | 'done' | 'skipped'
  note?: string
  createdAt: number | null
  updatedAt: number | null
  displayState: 'pending' | 'in_progress' | 'running' | 'awaiting_review' | 'needs_decision' | 'shard_failed' | 'blocked' | 'done' | 'skipped'
  activeRunCount: number
  hasFailedRuns: boolean
  latestRunStatus: string | null
  unresolvedDecisionCount: number
  stale: boolean
  runs: TodoRunSummary[]
}

/** `todo/get` value for one session; `available: false` means no feed is registered. */
export interface TodoSnapshot {
  sessionId: string
  available: boolean
  version: number
  nextSeq: number
  updatedAt: number | null
  items: TodoItemView[]
  summary: {
    total: number
    pending: number
    inProgress: number
    blocked: number
    done: number
    skipped: number
    activeRuns: number
    failedItems: number
  }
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
  entries: RouteEntryConfig[]
  /** Optional raw rule text preserving `#` comments for UI display (ignored by runtime router). */
  ruleText?: string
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

/**
 * `config/save` → `compactionSync`: outcome of materializing the effective
 * per-model compaction thresholds into the Host `preset-easydev` declaration.
 * `policyCount` is the number of `modelPolicies` entries in the preset.
 * Read-only — never sent back to `config/save`.
 */
export interface CompactionSyncResult {
  status: 'synced' | 'unchanged' | 'skipped' | 'failed'
  policyCount: number
  reason?: 'no_config_editor' | 'no_configuration_api' | 'preset_entry_not_found' | 'compaction_plugin_not_found' | 'edit_failed'
  message?: string
}

/**
 * One read-only per-model compaction row (`config/get` / `config/save` →
 * `compactionSummary`). Read-only — never sent back to `config/save`.
 */
export interface CompactionSummaryEntry {
  provider: string
  model: string
  /** Context window in tokens; `null` when the catalog has none. */
  window: number | null
  recommendedRatio: number | null
  thresholdRatio: number
  thresholdTokens: number | null
  source: 'override' | 'recommended' | 'fallback'
  inCatalog: boolean
}
