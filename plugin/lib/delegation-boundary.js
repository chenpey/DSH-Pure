/**
 * Stateless role-delegation boundary (`plugin/lib/delegation-boundary.js`).
 *
 * Everything here is pure: role tables, argument validation (workspace `cwd`,
 * `writeSet`, `specRef`), the discriminated role-config → DSH/Host option
 * mapping, tool result envelopes, and the 9 tool definitions. No service
 * access, no locks, no handles — so both providers
 * (`agy-subagent-provider.js` / `dsh-subagent-provider.js`) validate the exact
 * same boundary and this module is independently testable.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { REVIEW_STAGE_ROLES, ROLES } from '../config.js'
import { isStrictlyInside, resolveRealWithTail } from './shared.js'
import { normalizeSpecRef } from './role-prompt.js'

const REVIEW_ALLOWLIST = Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill'])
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
  research: Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill', 'web_search', 'web_fetch']),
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
  return { ok: false, unknown: true, reason: `Unknown DSH-Pure role: ${String(role)}` }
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
    error: { message, info: { name: 'DshPureDelegationError', code } },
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
    const requestedReal = resolveRealWithTail(resolve(sessionCwd, rawCwd.trim()))
    if (!isStrictlyInside(sessionReal, requestedReal, { allowSame: true })) {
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
const UNSAFE_PATH_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/u

export function resolveWriteSet(workspaceCwd, rawWriteSet) {
  if (rawWriteSet === undefined || rawWriteSet === null) {
    return { ok: true, paths: null }
  }
  if (!Array.isArray(rawWriteSet) || rawWriteSet.length === 0 || rawWriteSet.length > WRITE_SET_MAX_ITEMS) {
    return { ok: false, reason: `writeSet must be a non-empty array of 1..${WRITE_SET_MAX_ITEMS} workspace-relative file paths` }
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
      targetReal = resolveRealWithTail(resolve(workspaceReal, trimmed))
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
 * Shared dispatch-argument boundary: `cwd` → `writeSet` → `specRef`, in that
 * order, so this segment of validation reports the same failure code from either
 * provider. Each caller keeps its own remaining checks (e.g. the empty-prompt
 * check) at the position its existing contract requires — dsh checks the prompt
 * before this scope, agy checks it after.
 */
export function resolveDelegationScope(agent, role, args) {
  const cwdResolution = resolveWorkspaceCwd(agent, args?.cwd)
  if (!cwdResolution.ok) return { ok: false, code: 'INVALID_CWD', reason: cwdResolution.reason }
  const writeSetResolution = role === 'dev' ? resolveWriteSet(cwdResolution.cwd, args?.writeSet) : { ok: true, paths: null }
  if (!writeSetResolution.ok) return { ok: false, code: 'INVALID_ARGS', reason: writeSetResolution.reason }
  const specRef = (REVIEW_ROLES.has(role) || role === 'dev') ? normalizeSpecRef(args?.specRef) : ''
  return { ok: true, cwd: cwdResolution.cwd, writeSet: writeSetResolution.paths, specRef }
}

/**
 * Model descriptor for a role, recorded in `pureStateStore` and echoed in the
 * delegation tool result so `pure-audit` can report which models a session
 * actually delegated to (the only authoritative source for that report).
 */
export function roleModelOf(roleCfg) {
  if (roleCfg?.provider === 'agy') return roleCfg.model || ''
  if (roleCfg?.provider === 'inherit' && roleCfg?.model === 'inherit') return 'inherit'
  return `${roleCfg?.provider ?? ''}/${roleCfg?.model ?? ''}`
}

/**
 * Map DSH-Pure's discriminated role config onto the DSH 0.3.0-rc.5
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
export const PURE_TOOL_OUTPUT_SCHEMA = Object.freeze({ type: 'object' })
export function renderPureToolOutput(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}
export function canonicalToolValue(result) {
  if (result?.isError) {
    const info = result.error?.info
    const message = result.error?.message ?? 'dsh-pure tool failed'
    const error = new Error(info?.code ? `[${info.code}] ${message}` : message)
    if (info?.code) error.code = info.code
    throw error
  }
  return result?.value ?? null
}

/**
 * Build the 9 `tools.register()` definitions (5 role tools + pure_get_config +
 * agy_wait / agy_cancel / agy_continue). Pure envelope construction: every
 * `execute` forwards to the injected delegation router and canonicalizes its
 * envelope.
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
    }
    if (role === 'design' || role === 'review') {
      properties.cwd = {
        type: 'string',
        description: 'Optional workspace-relative subdirectory inside the session workspace.',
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
        description: 'Optional list of 1..64 authorized workspace-relative writable paths injected into the prompt header as a soft constraint (not enforced by the sandbox; host verifies git diff after completion).',
      }
    }
    if (role === 'review') {
      properties.stage = {
        type: 'string',
        enum: ['design', 'dev', 'standalone'],
        description: 'Review scenario: "design" for design/architecture, "dev" for implementation/code, omit or "standalone" for a standalone review.',
      }
      properties.specRef = {
        type: 'string',
        description: 'Optional frozen-spec path/identifier: prepended to the review prompt; agy reviews also report machine-counted outOfSpecCount.',
      }
    }
    definitions.push({
      name: toolName,
      description: role === 'review'
        ? `Delegate a task to the DSH-Pure "review" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}). stage:"design" for design/architecture review, stage:"dev" for implementation/code review, omit for a standalone review; optional specRef enables out-of-spec counting.`
        : role === 'dev'
          ? `Delegate a task to the DSH-Pure "dev" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}); optional specRef and writeSet inject frozen-spec and soft writable-file scope prompt headers.`
          : `Delegate a task to the DSH-Pure "${role}" role (allowed tools: ${ROLE_TOOL_ALLOWLISTS[role].join(', ')}).`,
      parameters: {
        type: 'object',
        required: ['prompt'],
        properties,
      },
      output: { schema: PURE_TOOL_OUTPUT_SCHEMA, render: renderPureToolOutput },
      execute: async (args, execCtx) => canonicalToolValue(
        await delegation.dispatchRole(execCtx?.agent, role, args, execCtx?.signal ?? null),
      ),
    })
  }

  definitions.push({
    name: 'pure_get_config',
    description: 'Read the active sanitized DSH-Pure configuration ({ roles, workflow, models, routing }): role providers/models/reasoningEffort, defaultDesignRounds, defaultReviewRounds, maxActiveShards, the models routing table (route name -> ordered entries: a provider/model binding plus optional days/windows availability, where entry order is both priority and failover order), and a read-only per-role routing summary (route, candidates, resolved, nextSwitchAt; null for direct roles).',
    parameters: {
      type: 'object',
      properties: {},
    },
    output: { schema: PURE_TOOL_OUTPUT_SCHEMA, render: renderPureToolOutput },
    execute: async () => canonicalToolValue(delegation.handleGetConfig()),
  })

  definitions.push({
    name: 'agy_wait',
    description: 'Wait up to timeoutSec (default 120s) for a Host-managed agy ACP run by runId.',
    parameters: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string', description: 'Run ID from delegate_design / delegate_review / delegate_dev.' },
        timeoutSec: { type: 'integer', description: 'Poll window in seconds (1-300, default 120; clamped).' },
      },
    },
    output: { schema: PURE_TOOL_OUTPUT_SCHEMA, render: renderPureToolOutput },
    execute: async (args, execCtx) => canonicalToolValue(
      await delegation.handleAgyWait(execCtx?.agent, args),
    ),
  })

  definitions.push({
    name: 'agy_cancel',
    description: 'Cancel a Host-managed agy ACP run by runId (idempotent).',
    parameters: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string', description: 'Run ID from delegate_design / delegate_review / delegate_dev.' },
      },
    },
    output: { schema: PURE_TOOL_OUTPUT_SCHEMA, render: renderPureToolOutput },
    execute: async (args, execCtx) => canonicalToolValue(
      await delegation.handleAgyCancel(execCtx?.agent, args),
    ),
  })

  definitions.push({
    name: 'agy_continue',
    description: 'Send a follow-up round to a SETTLED agy ACP run in the SAME conversation (session/resume, or session/load on builds without resume). Returns a new runId to collect with agy_wait; the follow-up keeps the original role, mode, cwd and permission scope. Fails with AGY_RUN_NOT_TERMINAL while the source run is still in flight and AGY_RUN_NOT_FOUND once its handle is reclaimed (10 min / 32 runs) — re-dispatch instead.',
    parameters: {
      type: 'object',
      required: ['runId', 'prompt'],
      properties: {
        runId: { type: 'string', description: 'Run ID of the settled agy run to continue (the one you collected with agy_wait).' },
        prompt: { type: 'string', description: 'Follow-up message for the same agy conversation.' },
      },
    },
    output: { schema: PURE_TOOL_OUTPUT_SCHEMA, render: renderPureToolOutput },
    execute: async (args, execCtx) => canonicalToolValue(
      await delegation.handleAgyContinue(execCtx?.agent, args),
    ),
  })

  return definitions
}
