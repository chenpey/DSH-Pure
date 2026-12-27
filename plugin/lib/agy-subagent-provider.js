/**
 * agy provider facade for role delegation (`plugin/lib/agy-subagent-provider.js`).
 *
 * Symmetric to `dsh-subagent-provider.js`: it owns everything agy-specific
 * business wiring while `agy-provider.js` stays business-free (only Node
 * built-ins + its ACP client):
 *  - injects the DSH-Pure permission policy (role allowlist → `canWrite`/
 *    `canShell` + workspace `writeSet`) and the shared command guard;
 *  - composes the agy prompt through `role-prompt.js`;
 *  - exposes the same per-parent-session `countActive` query as the DSH provider.
 */
import { createAgyProvider } from './agy-provider.js'
import { buildAgyPermissionPolicy } from './agy-permission.js'
import { checkCommand } from '../guard/command-guard.js'
import { loadRulePack, redactText } from '../guard/rules.js'
import { composeAgyFollowUp, composeAgyPrompt, composeAgyRecoveryPrompt, validateAgyStructuredShape } from './role-prompt.js'
import {
  REVIEW_ROLES,
  ROLE_TOOL_ALLOWLISTS,
  makeJsonToolResult,
  makeToolError,
  resolveDelegationScope,
  resolveWorkspaceCwd,
  roleModelOf,
  roleSlugFor,
  roleToolLabel,
} from './delegation-boundary.js'

let cachedRedactionPack
function sanitizeDeniedText(text) {
  if (typeof text !== 'string' || text === '') return text
  // Fail-closed, but self-healing: a pack that cannot be loaded right now is
  // retried on the next call instead of pinning every later denial to the
  // fallback marker for the rest of the process lifetime.
  if (!cachedRedactionPack) {
    try { cachedRedactionPack = loadRulePack() } catch { return '[REDACTED:rules-unavailable]' }
  }
  return redactText(text, cachedRedactionPack.local)
}

export function createAgySubagentProvider({ getStore, now, agyBin, clientFactory, roleConfigFor }) {
  const agy = createAgyProvider({
    getStore,
    now,
    agyBin,
    clientFactory,
    permissionPolicyFor: ({ role, cwd, writeSet }) => buildAgyPermissionPolicy({
      cwd,
      canWrite: ROLE_TOOL_ALLOWLISTS[role].includes('write') || ROLE_TOOL_ALLOWLISTS[role].includes('edit'),
      canShell: ROLE_TOOL_ALLOWLISTS[role].includes('bash'),
      writeSet,
      commandCheck: checkCommand,
    }),
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd,
    roleModelOf,
    reviewRoles: REVIEW_ROLES,
    validateAgyStructuredShape,
    // Follow-up rounds reuse the conversation's template instead of re-sending it.
    composeFollowUpPrompt: composeAgyFollowUp,
    composeRecoveryPrompt: composeAgyRecoveryPrompt,
    sanitizeText: sanitizeDeniedText,
  })

  const parentSessionIdOf = agent => agent?.session?.id ?? agent?.id

  const dispatch = async (agent, role, roleCfg, args, signal = null, onHandleRegistered = null) => {
    void signal
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) {
      return makeToolError(scope.reason, scope.code)
    }
    const rawPromptText = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!rawPromptText.trim()) {
      return makeToolError(`${roleToolLabel(role)} requires a non-empty prompt`, 'INVALID_ARGS')
    }
    const promptText = composeAgyPrompt({ role, promptText: rawPromptText, specRef: scope.specRef, writeSet: scope.writeSet })
    const mode = role === 'design' ? 'design' : (REVIEW_ROLES.has(role) ? 'review' : role)
    return agy.dispatchAgy({
      agent,
      role,
      roleCfg,
      args: { ...args, cwd: scope.cwd, specRef: scope.specRef },
      promptText,
      mode,
      roleSlug: roleSlugFor(role),
      writeSet: scope.writeSet,
      hasSpecRef: scope.specRef !== '',
      onHandleRegistered,
    })
  }

  return {
    dispatch,
    wait: (agent, args) => agy.handleAgyWait({ parentSessionId: parentSessionIdOf(agent), args }),
    cancel: (agent, args) => agy.handleAgyCancel({ parentSessionId: parentSessionIdOf(agent), args }),
    continue: (agent, args, onHandleRegistered = null) => agy.handleAgyContinue({ agent, args, roleConfigFor, onHandleRegistered }),
    validateContinueArgs: args => agy.validateAgyContinueArgs(args),
    listRuns: parentSessionId => agy.listRuns(parentSessionId),
    cancelRun: (parentSessionId, runId) => agy.cancelRun(parentSessionId, runId),
    countActive: parentSessionId => agy.listActiveHandles().filter(h => h.parentSessionId === parentSessionId).length,
    abortAll: () => agy.abortAll(),
  }
}
