/**
 * agy provider facade for role delegation (`plugin/lib/agy/subagent-provider.js`).
 *
 * Symmetric to `dsh-subagent-provider.js`: it owns everything agy-specific
 * business wiring while `agy/provider.js` stays business-free (only Node
 * built-ins + `./acp-client.js`):
 *  - injects the EasyDev permission policy (role allowlist → `canWrite`/
 *    `canShell` + workspace `writeSet`), the shared command guard, and the
 *    design JSON backslash repair helper;
 *  - composes the agy prompt through `role-prompt.js`;
 *  - exposes the same per-parent-session `countActive` query as the DSH provider.
 */
import { join } from 'node:path'
import { createAgyProvider } from './provider.js'
import { canUseMacOsReadOnlySandbox } from './acp-client.js'
import { buildAgyPermissionPolicy } from './permission.js'
import { PACKAGE_ROOT, resolveRealWithTail } from '../shared.js'
import { checkCommand } from '../../guard/command-guard.js'
import { loadRulePack, redactText } from '../../guard/rules.js'
import { repairIsolatedBackslashesInJson } from '../design-output.js'

// Normalise the bundled skills root through symlinks so a symlinked package
// install does not make the extraReadRoot containment check reject in-workspace
// symlinks that point at the bundled skills directory.
const BUNDLED_SKILLS_ROOT = resolveRealWithTail(join(PACKAGE_ROOT, 'skills')) ?? join(PACKAGE_ROOT, 'skills')
import { composeAgyFollowUp, composeAgyPrompt, composeAgyRecoveryPrompt, validateAgyStructuredShape } from '../role-prompt.js'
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
  validateAgySpecRef,
} from '../delegation-boundary.js'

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

export function createAgySubagentProvider({ getStore, now, agyBin, clientFactory, roleConfigFor, onRunSettled = null, onBeforeSettle = null }) {
  const roleCapabilities = role => {
    const allowlist = ROLE_TOOL_ALLOWLISTS[role]
    const canWrite = allowlist.includes('write') || allowlist.includes('edit')
    const canShell = allowlist.includes('bash')
    const canFetch = allowlist.includes('web_fetch')
    const readOnlySandbox = !canWrite && !canShell && canUseMacOsReadOnlySandbox()
    return { canWrite, canShell, canFetch, readOnlySandbox }
  }
  const agy = createAgyProvider({
    getStore,
    now,
    agyBin,
    clientFactory,
    readOnlySandboxFor: ({ role }) => roleCapabilities(role).readOnlySandbox,
    permissionPolicyFor: ({ role, cwd, writeSet, extraReadRoots = [] }) => {
      const { canWrite, canShell, canFetch, readOnlySandbox } = roleCapabilities(role)
      const roots = [BUNDLED_SKILLS_ROOT]
      if (Array.isArray(extraReadRoots)) {
        for (const root of extraReadRoots) {
          if (typeof root === 'string' && root.trim() !== '') roots.push(root)
        }
      }
      return buildAgyPermissionPolicy({
        cwd,
        canWrite,
        canShell,
        canFetch,
        writeSet,
        commandCheck: checkCommand,
        readOnlySandbox,
        extraReadRoots: roots,
        gitReadOnly: role === 'dev',
      })
    },
    makeToolError,
    makeJsonToolResult,
    resolveWorkspaceCwd,
    roleModelOf,
    reviewRoles: REVIEW_ROLES,
    validateAgyStructuredShape,
    repairJson: repairIsolatedBackslashesInJson,
    // Follow-up rounds reuse the conversation's template instead of re-sending it.
    composeFollowUpPrompt: composeAgyFollowUp,
    composeRecoveryPrompt: composeAgyRecoveryPrompt,
    sanitizeText: sanitizeDeniedText,
    onRunSettled,
    onBeforeSettle,
  })

  const parentSessionIdOf = agent => agent?.session?.id ?? agent?.id

  const dispatch = async (agent, role, roleCfg, args, signal = null, onHandleRegistered = null, extra = {}) => {
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) {
      return makeToolError(scope.reason, scope.code)
    }
    if (scope.specRef) {
      const specCheck = validateAgySpecRef(scope.cwd, scope.specRef)
      if (!specCheck.ok) {
        return makeToolError(specCheck.reason, 'INVALID_ARGS')
      }
    }
    const rawPromptText = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!rawPromptText.trim()) {
      return makeToolError(`${roleToolLabel(role)} requires a non-empty prompt`, 'INVALID_ARGS')
    }
    const reviewDiff = extra?.reviewDiff ?? null
    const promptText = composeAgyPrompt({
      role,
      promptText: rawPromptText,
      specRef: scope.specRef,
      writeSet: scope.writeSet,
      reviewDiff,
    })
    const mode = role === 'design' ? 'design' : (REVIEW_ROLES.has(role) ? 'review' : role)
    return agy.dispatchAgy({
      agent,
      role,
      roleCfg,
      args: { ...args, cwd: scope.cwd, specRef: scope.specRef, todoId: scope.todoId },
      promptText,
      mode,
      roleSlug: roleSlugFor(role),
      writeSet: scope.writeSet,
      hasSpecRef: scope.specRef !== '',
      onHandleRegistered,
      preDevSnapshot: extra?.preDevSnapshot ?? null,
      reviewDiff,
      specContext: extra?.specContext ?? null,
      writeSetBaseline: extra?.writeSetBaseline ?? null,
      outputTarget: scope.outputTarget ?? null,
      signal,
    })
  }

  return {
    dispatch,
    wait: (agent, args) => agy.handleAgyWait({ parentSessionId: parentSessionIdOf(agent), args }),
    cancel: (agent, args) => agy.handleAgyCancel({ parentSessionId: parentSessionIdOf(agent), args }),
    continue: (agent, args, onHandleRegistered = null, extra = null) => agy.handleAgyContinue({ agent, args, roleConfigFor, onHandleRegistered, extra }),
    validateContinueArgs: args => agy.validateAgyContinueArgs(args),
    getContinueMeta: (parentSessionId, runId) => agy.getContinueMeta(parentSessionId, runId),
    getContinueWriteSet: (parentSessionId, runId) => agy.getContinueWriteSet(parentSessionId, runId),
    resolveTarget: (parentSessionId, agentRef) => agy.resolveTarget(parentSessionId, agentRef),
    listAgentRows: parentSessionId => agy.listAgentRows(parentSessionId),
    hasPendingOrActive: parentSessionId => agy.hasPendingOrActive(parentSessionId),
    activeSummaries: parentSessionId => agy.activeSummaries(parentSessionId),
    collectSettledRuns: (parentSessionId, maxBytes) => agy.collectSettledRuns(parentSessionId, maxBytes),
    waitAny: options => agy.waitAny(options),
    listRuns: parentSessionId => agy.listRuns(parentSessionId),
    listActiveHandles: parentSessionId => agy.listActiveHandles().filter(h => h.parentSessionId === parentSessionId),
    cancelRun: (parentSessionId, runId) => agy.cancelRun(parentSessionId, runId),
    countActive: parentSessionId => agy.listActiveHandles().filter(h => h.parentSessionId === parentSessionId).length,
    listActiveDevShards: parentSessionId => agy.listActiveHandles()
      .filter(h => h.parentSessionId === parentSessionId && h.role === 'dev')
      .map(h => ({
        id: h.runId,
        writeSet: Array.isArray(h.writeSet) && h.writeSet.length > 0 ? h.writeSet : null,
        cwd: h.cwd ?? null,
      })),
    listActiveWriteSets: parentSessionId => agy.listActiveHandles()
      .filter(h => h.parentSessionId === parentSessionId && h.role === 'dev' && Array.isArray(h.writeSet) && h.writeSet.length > 0)
      .map(h => ({ id: h.runId, writeSet: h.writeSet, cwd: h.cwd ?? null })),
    abortAll: () => agy.abortAll(),
  }
}
