/**
 * Stateless role-delegation boundary (`plugin/lib/delegation-boundary.js`).
 *
 * Everything here is pure: role tables, argument validation (workspace `cwd`,
 * `writeSet`, `specRef`), the discriminated role-config → DSH/Host option
 * mapping, tool result envelopes, and the 8 tool definitions. No service
 * access, no locks, no handles — so both providers
 * (`agy-subagent-provider.js` / `dsh-subagent-provider.js`) validate the exact
 * same boundary and this module is independently testable.
 */
import { lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { REVIEW_STAGE_ROLES, ROLES } from '../config.js'
import { isStrictlyInside, resolveRealWithTail } from './shared.js'
import { normalizeSpecRef } from './role-prompt.js'

const REVIEW_ALLOWLIST = Object.freeze(['read', 'read_image', 'glob', 'grep', 'easydev_git_read'])
export const REVIEW_ROLES = new Set(['review', 'designReview', 'standaloneReview'])

export const ROLE_TOOL_ALLOWLISTS = Object.freeze({
  scout: Object.freeze(['read', 'glob', 'grep']),
  design: Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill']),
  dev: Object.freeze(['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'bash', 'skill']),
  review: REVIEW_ALLOWLIST,
  // designReview / standaloneReview are review model profiles selected by
  // `delegate_review` stage="design" / omitted-or-"standalone".
  designReview: REVIEW_ALLOWLIST,
  standaloneReview: REVIEW_ALLOWLIST,
  research: Object.freeze(['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch']),
})

/**
 * Concise capability matrix contrasting EasyDev's two execution runners.
 * Used for contract verification and documentation alignment.
 */
export const RUNNER_CAPABILITIES = Object.freeze({
  dsh_subagent: Object.freeze({
    resumable: true,
    resumeMechanism: 'dsh_session_message',
    streamProgress: false,
    permissionBoundary: 'tools.restrict + pre-execute writeSet',
    readOnlySandbox: 'host_sandbox',
    structuredOutput: false,
    isolatedProcess: false,
  }),
  agy: Object.freeze({
    resumable: true,
    resumeMechanism: 'acp_session_resume_or_load',
    streamProgress: true,
    permissionBoundary: 'acp_request_permission + readonly-shell + writeSet',
    readOnlySandbox: 'macos_seatbelt_plus_allowlist',
    structuredOutput: true,
    isolatedProcess: true,
  }),
})

// Single role metadata table: childId slug and model-facing label per profile.
const ROLE_META = Object.freeze({
  designReview: Object.freeze({ slug: 'design-review', label: 'delegate_review (stage="design")' }),
  standaloneReview: Object.freeze({ slug: 'standalone-review', label: 'delegate_review (standalone)' }),
})

export function roleSlugFor(role) {
  return ROLE_META[role]?.slug ?? role
}

export function roleToolLabel(role) {
  return ROLE_META[role]?.label ?? `delegate_${role}`
}

/**
 * Resolve a delegation call to its configured model profile.
 * `delegate_review` keeps its single tool surface and selects `designReview`
 * (stage "design"), `review` (stage "dev") or `standaloneReview` (stage
 * omitted / "standalone").
 */
export function resolveRoleForArgs(role, args) {
  if (role === 'designReview' || role === 'standaloneReview') return { ok: true, role }
  if (role === 'review') {
    const stage = args?.stage
    if (stage === undefined || stage === null || stage === '') return { ok: true, role: REVIEW_STAGE_ROLES.standalone }
    if (stage === 'design' || stage === 'dev' || stage === 'standalone') return { ok: true, role: REVIEW_STAGE_ROLES[stage] }
    return { ok: false, unknown: false, reason: 'delegate_review stage must be "design", "dev" or "standalone"' }
  }
  if (ROLES.includes(role)) return { ok: true, role }
  return { ok: false, unknown: true, reason: `Unknown EasyDev role: ${String(role)}` }
}

export const ROLE_TOOL_NAMES = Object.freeze({
  scout: 'delegate_scout',
  design: 'delegate_design',
  dev: 'delegate_dev',
  review: 'delegate_review',
  research: 'delegate_research',
})

export function makeToolError(message, code = 'DELEGATION_ERROR') {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'EasyDevDelegationError', code } },
  }
}

export function makeJsonToolResult(payload) {
  return {
    isError: false,
    value: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  }
}

/**
 * Validate an optional workspace-relative `cwd` against the active session
 * workspace. Shared by the agy provider and dsh_subagent delegation so
 * the tool schema and both providers agree on the same boundary.
 */
export function resolveWorkspaceCwd(agent, rawCwd) {
  const sessionCwd = agent?.session?.header?.cwd
  if (rawCwd === undefined || rawCwd === null) {
    return { ok: true, cwd: typeof sessionCwd === 'string' && sessionCwd.trim().length > 0 ? sessionCwd : process.cwd() }
  }
  if (typeof sessionCwd !== 'string' || sessionCwd.trim().length === 0) {
    return { ok: false, reason: 'Session workspace cwd is unavailable for an explicit cwd override' }
  }
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    return { ok: false, reason: 'cwd must be a non-empty workspace-relative path' }
  }
  try {
    const sessionReal = resolveRealWithTail(sessionCwd)
    const requestedReal = resolveRealWithTail(rawCwd.trim(), { baseDir: sessionReal })
    if (!requestedReal || !isStrictlyInside(sessionReal, requestedReal, { allowSame: true })) {
      return { ok: false, reason: 'Requested cwd escapes active session workspace' }
    }
    return { ok: true, cwd: requestedReal }
  } catch (error) {
    return { ok: false, reason: `Invalid cwd: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * Validate an optional `writeSet` (authorized workspace-relative writable file
 * paths for `delegate_dev`) once at the tool boundary so prompt headers carry
 * canonical, single-line workspace-confined paths.
 */
export const WRITE_SET_MAX_ITEMS = 64
export const WRITE_SET_PATH_MAX_CHARS = 256
export const TODO_DEPENDS_ON_MAX_ITEMS = 16
const UNSAFE_PATH_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/u

export function resolveWriteSet(workspaceCwd, rawWriteSet) {
  if (rawWriteSet === undefined || rawWriteSet === null) {
    return { ok: true, paths: null }
  }
  if (!Array.isArray(rawWriteSet) || rawWriteSet.length === 0 || rawWriteSet.length > WRITE_SET_MAX_ITEMS) {
    return { ok: false, reason: `writeSet must be a non-empty array of 1..${WRITE_SET_MAX_ITEMS} workspace-relative file or directory paths` }
  }
  let workspaceReal
  try {
    workspaceReal = resolveRealWithTail(workspaceCwd)
  } catch (error) {
    return { ok: false, reason: `Invalid workspace cwd for writeSet: ${error instanceof Error ? error.message : String(error)}` }
  }
  const seen = new Set()
  const paths = []
  for (const item of rawWriteSet) {
    if (typeof item !== 'string' || UNSAFE_PATH_CONTROL_RE.test(item)) {
      return { ok: false, reason: 'writeSet entries must be single-line strings without control characters' }
    }
    const trimmed = item.trim()
    if (!trimmed || item.length > WRITE_SET_PATH_MAX_CHARS || isAbsolute(trimmed)) {
      return { ok: false, reason: `writeSet entries must be non-empty workspace-relative paths (<= ${WRITE_SET_PATH_MAX_CHARS} chars)` }
    }
    let targetReal
    try {
      targetReal = resolveRealWithTail(trimmed, { baseDir: workspaceReal })
    } catch (error) {
      return { ok: false, reason: `Invalid writeSet path: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (targetReal === workspaceReal) {
      return { ok: false, reason: 'writeSet path must point inside active session workspace (not workspace root)' }
    }
    if (!isStrictlyInside(workspaceReal, targetReal, { allowSame: false })) {
      return { ok: false, reason: 'writeSet path escapes active session workspace' }
    }
    const rel = relative(workspaceReal, targetReal).split(sep).join('/')
    if (!seen.has(rel)) {
      seen.add(rel)
      paths.push(rel)
    }
  }
  return { ok: true, paths }
}

/**
 * Compile writeSet entries into runtime-enforced absolute targets.
 *
 * This is the single runtime fence invariant for both enforcement points (DSH
 * `tools/pre-execute` and agy `permissionPolicy`): every compiled target is
 * strictly inside `baseCwdReal`, so tampered, escaping or unresolvable entries
 * are dropped (fail-closed) and reported through `onIgnored`. `entries` are
 * canonical paths already validated by `resolveWriteSet`.
 */
export function resolveWriteSetTargets(baseCwdReal, entries, { onIgnored } = {}) {
  const targets = []
  const seen = new Set()
  for (const entry of entries) {
    let entryReal
    try {
      entryReal = resolveRealWithTail(entry, { baseDir: baseCwdReal })
    } catch {
      entryReal = undefined
    }
    if (typeof entryReal !== 'string' || entryReal === '' || !isStrictlyInside(baseCwdReal, entryReal, { allowSame: false })) {
      onIgnored?.(entry)
      continue
    }
    if (seen.has(entryReal)) continue
    seen.add(entryReal)
    targets.push(entryReal)
  }
  return targets
}

/**
 * Subtree-aware writeSet membership for a canonical `targetReal` that the caller
 * already verified as strictly inside the writeSet base cwd.
 *
 * Per entry, in this order: (1) skip anything that is not the entry itself or a
 * descendant (`src/a.js2`, `src2/x`, parent directories); (2) accept an exact
 * hit with zero filesystem calls; (3) accept a strict descendant only when the
 * entry is an existing directory or does not exist yet (`ENOENT`) — a regular
 * file, symlink, `ENOTDIR` or any other errno (EACCES/ELOOP/EPERM) fails closed,
 * so an authorized file never covers `src/a.js/x` and a post-dispatch symlink
 * swap cannot widen the grant.
 */
export function isPathInWriteSet(allowedReals, targetReal) {
  for (const entryReal of allowedReals) {
    if (!isStrictlyInside(entryReal, targetReal, { allowSame: true })) continue
    if (!isStrictlyInside(entryReal, targetReal, { allowSame: false })) return true
    try {
      if (lstatSync(entryReal).isDirectory()) return true
    } catch (error) {
      if (error?.code === 'ENOENT') return true
    }
  }
  return false
}

/**
 * Detect path overlaps between an incoming `dev` shard and currently
 * active/pending `dev` shards in the same parent session.
 *
 * A `dev` shard with `writeSet === null` (no explicit writeSet) is modeled as
 * occupying its entire `cwd` directory (`<整个工作区>`). Two canonical paths
 * conflict when they are identical or one is strictly inside the other
 * (directory vs child file), so all four combinations (scoped/unscoped) share
 * one rule while disjoint git worktrees never false-positive.
 */
export const WHOLE_WORKSPACE_LABEL = '<整个工作区>'

export function findWriteSetConflicts(incomingPaths, incomingCwd, activeEntries) {
  if (incomingPaths !== null && (!Array.isArray(incomingPaths) || incomingPaths.length === 0)) return []
  if (!Array.isArray(activeEntries) || activeEntries.length === 0) return []
  let incomingBase
  try {
    incomingBase = resolveRealWithTail(incomingCwd)
  } catch {
    return []
  }
  const caseFold = process.platform === 'darwin' || process.platform === 'win32'
  const norm = p => (caseFold ? p.toLowerCase() : p)
  const incomingCanonical = []
  if (incomingPaths === null) {
    incomingCanonical.push({ raw: WHOLE_WORKSPACE_LABEL, real: norm(incomingBase) })
  } else {
    for (const raw of incomingPaths) {
      try {
        incomingCanonical.push({
          raw,
          real: norm(resolveRealWithTail(raw, { baseDir: incomingBase })),
        })
      } catch {
        // Unresolvable incoming path is rejected by resolveWriteSet; skip defensively here.
      }
    }
  }
  if (incomingCanonical.length === 0) return []
  const conflicts = []
  for (const active of activeEntries) {
    const isUnrestricted = active?.writeSet === null
    if (!isUnrestricted && (!Array.isArray(active?.writeSet) || active.writeSet.length === 0)) continue
    let activeBase
    try {
      activeBase = resolveRealWithTail(active.cwd || incomingCwd)
    } catch {
      continue
    }
    const activeCanonical = []
    if (isUnrestricted) {
      activeCanonical.push({ raw: WHOLE_WORKSPACE_LABEL, real: norm(activeBase) })
    } else {
      for (const activeRaw of active.writeSet) {
        try {
          activeCanonical.push({
            raw: activeRaw,
            real: norm(resolveRealWithTail(activeRaw, { baseDir: activeBase })),
          })
        } catch {
          continue
        }
      }
    }
    for (const act of activeCanonical) {
      for (const inc of incomingCanonical) {
        if (
          inc.real === act.real
          || isStrictlyInside(inc.real, act.real, { allowSame: false })
          || isStrictlyInside(act.real, inc.real, { allowSame: false })
        ) {
          conflicts.push({
            incoming: inc.raw,
            existing: act.raw,
            ownerId: active.id ?? null,
          })
        }
      }
    }
  }
  return conflicts
}

/**
 * Shared dispatch-argument boundary: `cwd` → `writeSet` → `specRef`, in that
 * order, so this segment of validation reports the same failure code from either
 * provider. Each caller keeps its own remaining checks (e.g. the empty-prompt
 * check) at the position its existing contract requires — dsh checks the prompt
 * before this scope, agy checks it after.
 */
export const TODO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/u

/**
 * Validate an optional explicit `todoId` for delegation binding.
 */
export function normalizeTodoId(raw) {
  if (raw === undefined || raw === null) return { ok: true, todoId: null }
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'todoId must be a non-empty string matching /^[a-zA-Z0-9_-]{1,64}$/' }
  }
  const trimmed = raw.trim()
  if (!TODO_ID_RE.test(trimmed)) {
    return { ok: false, reason: 'todoId must be 1..64 characters of letters, digits, "_" or "-"' }
  }
  return { ok: true, todoId: trimmed }
}

export function resolveDelegationScope(agent, role, args) {
  const cwdResolution = resolveWorkspaceCwd(agent, args?.cwd)
  if (!cwdResolution.ok) return { ok: false, code: 'INVALID_CWD', reason: cwdResolution.reason }
  const writeSetResolution = role === 'dev' ? resolveWriteSet(cwdResolution.cwd, args?.writeSet) : { ok: true, paths: null }
  if (!writeSetResolution.ok) return { ok: false, code: 'INVALID_ARGS', reason: writeSetResolution.reason }
  const todoIdResolution = normalizeTodoId(args?.todoId)
  if (!todoIdResolution.ok) return { ok: false, code: 'INVALID_ARGS', reason: todoIdResolution.reason }
  const specRef = (REVIEW_ROLES.has(role) || role === 'dev') ? normalizeSpecRef(args?.specRef) : ''
  return { ok: true, cwd: cwdResolution.cwd, writeSet: writeSetResolution.paths, specRef, todoId: todoIdResolution.todoId }
}

/**
 * Validate `specRef` for `agy` roles at the dispatch boundary: `agy` denies
 * any read/search outside `cwd` (resulting in a non-resumable `AGY_TOOL_DENIED`
 * mid-run), so out-of-workspace paths (including `/tmp/...`, `../...`, `~/...`,
 * or symlinks escaping `cwd`) must fail fast with `INVALID_ARGS` before
 * consuming a shard slot or review round.
 */
export function validateAgySpecRef(workspaceCwd, specRef) {
  if (typeof specRef !== 'string' || specRef.trim() === '') return { ok: true }
  const trimmed = specRef.trim()
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return {
      ok: false,
      reason: `agy 角色禁止读取工作区外路径，specRef 必须位于当前工作区内（当前：${trimmed}）；请将规格文件放入工作区内（如 scratch/<task-id>/design.md）后重传，或改用 DSH provider。`,
    }
  }
  let workspaceReal
  let targetReal
  try {
    workspaceReal = resolveRealWithTail(workspaceCwd)
    targetReal = resolveRealWithTail(trimmed, { baseDir: workspaceReal })
  } catch (error) {
    return {
      ok: false,
      reason: `specRef 路径无法解析：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!targetReal || !isStrictlyInside(workspaceReal, targetReal, { allowSame: true })) {
    return {
      ok: false,
      reason: `agy 角色禁止读取工作区外路径，specRef 必须位于当前工作区内（当前：${trimmed}）；请将规格文件放入工作区内（如 scratch/<task-id>/design.md）后重传，或改用 DSH provider。`,
    }
  }
  return { ok: true }
}

/**
 * Model descriptor for a role, recorded in `easydevStateStore` and echoed in the
 * delegation tool result to reflect which model a delegation actually used.
 */
export function roleModelOf(roleCfg) {
  if (roleCfg?.provider === 'agy') return roleCfg.model || ''
  if (roleCfg?.provider === 'inherit' && roleCfg?.model === 'inherit') return 'inherit'
  return `${roleCfg?.provider ?? ''}/${roleCfg?.model ?? ''}`
}

/**
 * Map EasyDev's discriminated role config onto the DSH 0.3.0-rc.5
 * `startActivation({ agentOptions })` contract. Inherit fields are omitted so
 * the Host merges them over the parent's current route.
 */
export function buildDshAgentOptions(roleCfg) {
  const hasEffort = Boolean(roleCfg.reasoningEffort && roleCfg.reasoningEffort !== 'inherit')
  if (roleCfg.provider === 'inherit' && roleCfg.model === 'inherit' && !hasEffort) return undefined
  return {
    ...(roleCfg.provider !== 'inherit' ? { provider: roleCfg.provider } : {}),
    ...(roleCfg.model !== 'inherit' ? { model: roleCfg.model } : {}),
    ...(hasEffort ? { reasoningEffort: roleCfg.reasoningEffort } : {}),
  }
}

// DSH 0.3.0-rc.5 `tools.register()` requires a ToolDefinition with a mandatory
// `output: { schema, render }`; tool bodies return the canonical value and
// throw on failure (the Host materializes the isError envelope).
export const EASYDEV_TOOL_OUTPUT_SCHEMA = Object.freeze({ type: 'object' })
export function renderEasyDevToolOutput(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}
export function canonicalToolValue(result) {
  if (result?.isError) {
    const info = result.error?.info
    const message = result.error?.message ?? 'easydev tool failed'
    const error = new Error(info?.code ? `[${info.code}] ${message}` : message)
    if (info?.code) error.code = info.code
    throw error
  }
  return result?.value ?? null
}

/**
 * Build the 8 `tools.register()` definitions (5 role tools + easydev_get_config
 * + easydev_git_read + easydev_todo).
 * Subagent lifecycle control (`wait_agent` / `send_message` / `interrupt_agent` /
 * `list_agents`) is unified across DSH and agy via `unified-control.js`.
 * Pure envelope construction: every `execute` forwards to the injected
 * delegation router and canonicalizes its envelope.
 */
export function buildDelegationTools(delegation) {
  const definitions = []

  for (const role of ROLES) {
    const toolName = ROLE_TOOL_NAMES[role]
    const properties = {
      prompt: { type: 'string', description: 'Task prompt or brief.' },
      description: { type: 'string', description: 'Short label for this delegation.' },
      name: {
        type: 'string',
        description: 'Optional agent name: 1-32 lower-case letters, digits or hyphens, letter first; "lead" reserved.',
      },
      todoId: {
        type: 'string',
        description: 'Optional explicit easydev_todo item id (e.g. "t1") to associate this delegated run with in the session progress panel; use separate todoIds for parallel non-dev shards (e.g. multi-shard review/scout) when tracking them independently.',
      },
    }
    if (role === 'design' || role === 'review') {
      properties.cwd = {
        type: 'string',
        description: role === 'review'
          ? 'Optional workspace-relative subdirectory inside the session workspace. Required when the session workspace is a multi-repo parent directory (not itself a git repo) so auto diff snapshot and easydev_git_read target the intended repository.'
          : 'Optional workspace-relative subdirectory inside the session workspace.',
      }
    }
    if (role === 'dev') {
      properties.specRef = {
        type: 'string',
        description: 'Optional frozen-spec path/identifier: prepended as a hard anti-drift implementation header to the dev prompt.',
      }
      properties.writeSet = {
        type: 'array',
        minItems: 1,
        maxItems: WRITE_SET_MAX_ITEMS,
        items: { type: 'string', maxLength: WRITE_SET_PATH_MAX_CHARS },
        description: 'Optional list of 1..64 authorized workspace-relative writable file or directory paths. A directory entry authorizes its entire subtree (including files created later). Enforced as the hard write/edit boundary on both DSH and agy and injected into the prompt header; bash/shell writes remain a soft constraint verified via git diff after completion.',
      }
    }
    if (role === 'review') {
      properties.stage = {
        type: 'string',
        enum: ['design', 'dev', 'standalone'],
        description: 'Review routing by workflow stage: "design" for design/architecture review after design work; "dev" ONLY for pre-delivery code review of changes implemented in THIS session (after delegate_dev or direct edits); omit or pass "standalone" for user-initiated standalone reviews (e.g. reviewing existing diff/PR/commit/codebase when this session did not author the changes, or when the user asks for an independent/standalone review).',
      }
      properties.specRef = {
        type: 'string',
        description: 'Optional frozen-spec path/identifier: prepended to the review prompt; agy reviews also report machine-counted outOfSpecCount.',
      }
      properties.baseRef = {
        type: 'string',
        description: 'Optional safe git ref (e.g. HEAD, main, commit SHA) used as baseline for the auto-captured read-only diff snapshot (resolved in cwd). Defaults to the latest delegate_dev preDevSnapshot (for stage:"dev") or HEAD.',
      }
    }
    definitions.push({
      name: toolName,
      description: role === 'review'
        ? `Delegate a read-only review task to the EasyDev "review" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}). Route by workflow stage: stage:"design" for design/architecture review; stage:"dev" ONLY for pre-delivery review of edits made in THIS session; omit stage or pass stage:"standalone" for user-initiated standalone reviews (existing diff/PR/codebase or explicit standalone review request); optional specRef enables out-of-spec counting.`
        : role === 'dev'
          ? `Delegate a task to the EasyDev "dev" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}); optional specRef and writeSet inject frozen-spec headers and enforce write/edit file-or-directory-subtree scope (bash writes remain soft-constrained).`
          : `Delegate a task to the EasyDev "${role}" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}).`,
      parameters: {
        type: 'object',
        required: ['prompt'],
        properties,
      },
      output: { schema: EASYDEV_TOOL_OUTPUT_SCHEMA, render: renderEasyDevToolOutput },
      execute: async (args, execCtx) => canonicalToolValue(
        await delegation.dispatchRole(execCtx?.agent, role, args, execCtx?.signal ?? null),
      ),
    })
  }

  definitions.push({
    name: 'easydev_get_config',
    description: 'Read active sanitized EasyDev config ({ roles, workflow, models, routing }): role routes/effort, round/shard limits, model routing table, and per-role routing summary.',
    parameters: {
      type: 'object',
      properties: {},
    },
    output: { schema: EASYDEV_TOOL_OUTPUT_SCHEMA, render: renderEasyDevToolOutput },
    execute: async () => canonicalToolValue(delegation.handleGetConfig()),
  })

  definitions.push({
    name: 'easydev_git_read',
    description: 'Read-only, shell-free git inspection (status, diff, show, log, blame) for review and verification. Paths are strictly confined to the active workspace, refs are validated against flag injection, and all output is redacted and size-bounded.',
    parameters: {
      type: 'object',
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['status', 'diff', 'show', 'log', 'blame'],
          description: 'Read-only git operation to execute.',
        },
        ref: {
          type: 'string',
          description: 'Optional safe git ref (or a..b / a...b range for diff/log).',
        },
        baseRef: {
          type: 'string',
          description: 'Optional base git ref for diff (cannot be combined with ref).',
        },
        targetRef: {
          type: 'string',
          description: 'Optional target git ref for diff (cannot be combined with ref).',
        },
        path: {
          type: 'string',
          description: 'Workspace-relative file or directory path (required for blame; no pathspec magic or wildcards).',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace-relative subdirectory inside the session workspace. Pass it explicitly when the session workspace is a multi-repo parent directory (not itself a git repo) so git reads target the intended repository.',
        },
        staged: {
          type: 'boolean',
          description: 'For diff: inspect staged (--cached) changes.',
        },
        statOnly: {
          type: 'boolean',
          description: 'For diff/show: return --stat summary only.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'For log: maximum commit count (1..50, default 20).',
        },
        startLine: {
          type: 'integer',
          minimum: 1,
          description: 'For blame: 1-based start line (max 200-line span).',
        },
        endLine: {
          type: 'integer',
          minimum: 1,
          description: 'For blame: 1-based inclusive end line (max 200-line span).',
        },
        maxBytes: {
          type: 'integer',
          minimum: 1024,
          maximum: 65536,
          description: 'Maximum UTF-8 bytes to return (1024..65536, default 32768).',
        },
      },
    },
    output: { schema: EASYDEV_TOOL_OUTPUT_SCHEMA, render: renderEasyDevToolOutput },
    execute: async (args, execCtx) => canonicalToolValue(
      await delegation.handleGitRead(execCtx?.agent, args),
    ),
  })

  definitions.push({
    name: 'easydev_todo',
    description: 'Manage the session-scoped development todo list (init / add / update / get). Use init for >=3-step tasks, update incrementally (single or batch) as work progresses, get after compaction to recover task IDs, and pass todoId to delegate_* tools to link subagent runs.',
    parameters: {
      type: 'object',
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['init', 'add', 'update', 'get'],
          description: 'Todo operation: init (create/replace list), add (append items), update (batch or single patch), or get (read current list).',
        },
        replace: {
          type: 'boolean',
          description: 'For init: must be true to replace an existing list that still has open tasks (never resets task ID sequence).',
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string', description: 'Concise task title (1..240 chars).' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'blocked', 'done', 'skipped'] },
              note: { type: 'string', description: 'Optional 1-line note or evidence (<=500 chars).' },
              writeSet: {
                type: 'array',
                minItems: 1,
                maxItems: WRITE_SET_MAX_ITEMS,
                items: { type: 'string', maxLength: WRITE_SET_PATH_MAX_CHARS },
                description: 'Optional workspace-relative writable file or directory paths for this task (a directory entry authorizes its entire subtree); automatically inherited by delegate_dev(todoId) when writeSet is omitted.',
              },
              dependsOn: {
                type: 'array',
                maxItems: TODO_DEPENDS_ON_MAX_ITEMS,
                items: { type: 'string' },
                description: 'Optional list of prerequisite todoIds (e.g. ["t1"]) that must finish before this task is ready.',
              },
            },
          },
          description: 'For init / add: list of tasks to create or append.',
        },
        updates: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'string', description: 'Target task id (e.g. "t1").' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'blocked', 'done', 'skipped'] },
              title: { type: 'string' },
              note: { type: 'string' },
              writeSet: {
                type: ['array', 'null'],
                items: { type: 'string', maxLength: WRITE_SET_PATH_MAX_CHARS },
                description: 'Optional updated writeSet (file or directory paths; directory entries cover their subtree; pass null to clear).',
              },
              dependsOn: {
                type: ['array', 'null'],
                maxItems: TODO_DEPENDS_ON_MAX_ITEMS,
                items: { type: 'string' },
                description: 'Optional updated prerequisite todoIds (pass null or [] to clear).',
              },
            },
          },
          description: 'For update: batch of item patches.',
        },
        id: { type: 'string', description: 'Shorthand for single-item update: target task id.' },
        title: { type: 'string', description: 'Shorthand for single-item add/update: task title.' },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'blocked', 'done', 'skipped'],
          description: 'Shorthand for single-item add/update: task status.',
        },
        note: { type: 'string', description: 'Shorthand for single-item add/update: 1-line note/evidence.' },
        writeSet: {
          type: ['array', 'null'],
          items: { type: 'string', maxLength: WRITE_SET_PATH_MAX_CHARS },
          description: 'Shorthand for single-item add/update: optional workspace-relative writeSet (file or directory paths; directory entries cover their subtree).',
        },
        dependsOn: {
          type: ['array', 'null'],
          maxItems: TODO_DEPENDS_ON_MAX_ITEMS,
          items: { type: 'string' },
          description: 'Shorthand for single-item add/update: optional prerequisite todoIds.',
        },
      },
    },
    output: { schema: EASYDEV_TOOL_OUTPUT_SCHEMA, render: renderEasyDevToolOutput },
    execute: async (args, execCtx) => canonicalToolValue(
      await delegation.handleTodo(execCtx?.agent, args),
    ),
  })

  return definitions
}
