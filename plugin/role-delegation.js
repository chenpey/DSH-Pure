/**
 * EasyDev role delegation routing and tool registration
 * (`plugin/role-delegation.js`).
 *
 * Three layers, deliberately separated:
 *  - `plugin/lib/delegation-boundary.js` — stateless boundary: role tables,
 *    argument validation, tool result envelopes and the 8 tool definitions;
 *  - `plugin/lib/dsh-subagent-provider.js` — DSH native subagent provider
 *    (`agent/created` truth table, `subagents.startActivation` dispatch);
 *  - `plugin/lib/agy/subagent-provider.js` — agy provider facade over the
 *    business-free `plugin/lib/agy/provider.js`.
 *
 * This module routes a role to its provider by `provider` (or, for
 * `provider: 'auto'`, resolves the route through `plugin/lib/model-router.js`
 * on every call and fails over between the entries available now),
 * enforces the per-parent-session concurrency cap under a dispatch lock,
 * registers the tools on the Cordis context, and publishes the preset-realm
 * agy runs to the root-realm `/easydev` RPC via `plugin/lib/agy/index.js`.
 */
import { readFileSync } from 'node:fs'
import { CONFIG_ROLES, DEFAULT_MAX_ACTIVE_SHARDS } from './config.js'
import { getService } from './ctx-service.js'
import {
  REVIEW_ROLES,
  ROLE_TOOL_ALLOWLISTS,
  buildDelegationTools,
  findWriteSetConflicts,
  hashSpecFile,
  makeJsonToolResult,
  makeToolError,
  normalizeTodoId,
  resolveDelegationScope,
  resolveRoleForArgs,
  resolveSpecRefTarget,
  validateAgySpecRef,
} from './lib/delegation-boundary.js'
import { buildRoutingSummary, isFailoverError, resolveRouting } from './lib/model-router.js'
import { createRouteBreaker } from './lib/route-breaker.js'
import { createAgySubagentProvider, registerAgyFeed } from './lib/agy/index.js'
import { registerTodoFeed } from './lib/todo-feeds.js'
import { createDshSubagentProvider, RECOVERABLE_DSH_FAILURE_KINDS } from './lib/dsh-subagent-provider.js'
import { parseDshDesignVerdict } from './lib/role-prompt.js'
import { createTodoManager, TODO_ID_REQUIRED_ROLES } from './lib/todo-manager.js'
import {
  auditWriteSetChanges,
  capturePreDevSnapshot,
  captureReviewDiffSnapshot,
  captureWriteSetBaseline,
  executeGitRead,
  isSafeSingleGitRef,
  resolveGitRepoRoot,
} from './lib/git-snapshot.js'
import { createUnifiedControlContentMiddleware, createUnifiedControlMiddleware } from './lib/unified-control.js'
import {
  DESIGN_HARD_CAP_BYTES,
  designSizeTierWarning,
  isSalvageDesignDraft,
  renderDesignMarkdown,
  renderOversizedDesignDraft,
  renderTruncatedDesignDraft,
  verifyDesignManifestAnchors,
  writeDesignFileAtomically,
} from './lib/design-output.js'
import { executeMeasure } from './lib/measure.js'
import { createCompactionTelemetry } from './lib/compaction-telemetry.js'
import { createTodoTurnGate } from './lib/todo-turn-gate.js'

export const name = 'easydev-role-delegation'
// Cordis inject is a service-key array; agentPresets/subagents are optional
// and resolved through ctx.get() at call time.
export const inject = ['tools', 'easydevConfig', 'easydevStateStore', 'easydevService']
export const DEFAULT_MAX_FAILOVER_ATTEMPTS = 4
export { DEFAULT_MAX_ACTIVE_SHARDS, REVIEW_ROLES, ROLE_TOOL_ALLOWLISTS, resolveRoleForArgs }

// Bounded timeout for the lightweight pre-check probe that decides whether an
// ejected binding recovered once its 5-minute probe window is due.
export const DEFAULT_ROUTE_PROBE_TIMEOUT_MS = 20_000

/**
 * Pre-check probe for an ejected binding via the Host `llm.stream` service.
 * This is a real but tiny model request (`ping`, `maxTokens` 32) containing no
 * session or user content, so its cost is negligible; it never writes to the
 * session log.
 *
 * Returns `'ok'` | `'failed'` | `'unsupported'` and never throws:
 *  - `'unsupported'`: the binding cannot be probed (`agy`/`inherit`/`auto`, a
 *    missing provider/model, no `llm.stream` service, or a `NO_ADAPTER` failure
 *    code). Callers fall back to "real dispatch after the window is half-open".
 *  - `'ok'`: a finish chunk with a non-error/non-aborted kind arrived.
 *  - `'failed'`: error/aborted finish, stream ended without a finish, any
 *    thrown error, or the timeout elapsed.
 */
export async function probeBindingViaLlm(binding, { llm, timeoutMs = DEFAULT_ROUTE_PROBE_TIMEOUT_MS, maxTokens = 32 } = {}) {
  const provider = typeof binding?.provider === 'string' ? binding.provider.trim() : ''
  const model = typeof binding?.model === 'string' ? binding.model.trim() : ''
  if (!provider || !model) return 'unsupported'
  if (provider === 'agy' || provider === 'inherit' || provider === 'auto') return 'unsupported'
  if (!llm || typeof llm.stream !== 'function') return 'unsupported'
  const controller = new AbortController()
  let timer = null
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve('failed')
    }, timeoutMs)
    // Keep this timer ref'd: it is awaited via Promise.race below, so unref'ing it
    // lets an otherwise idle event loop drain before the timeout fires.
  })
  const probe = (async () => {
    try {
      const stream = await llm.stream({
        provider,
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        maxTokens,
        signal: controller.signal,
      })
      let outcome = null
      for await (const chunk of stream) {
        if (chunk?.type !== 'finish') continue
        const reason = chunk.reason ?? {}
        if (reason.failure?.code === 'NO_ADAPTER') {
          outcome = 'unsupported'
          break
        }
        outcome = reason.kind === 'error' || reason.kind === 'aborted' ? 'failed' : 'ok'
        break
      }
      // A stream that ends without any finish chunk counts as a failed probe.
      return outcome ?? 'failed'
    } catch (error) {
      const code = error?.code ?? error?.info?.code
      return code === 'NO_ADAPTER' ? 'unsupported' : 'failed'
    }
  })()
  try {
    return await Promise.race([probe, timeoutPromise])
  } catch {
    return 'failed'
  } finally {
    clearTimeout(timer)
  }
}

export function createRoleDelegation(ctx, internals = {}) {
  let handles = internals.activeHandles ?? null
  const now = internals.now ?? (() => Date.now())
  const presetId = internals.presetId ?? 'easydev'
  const maxActiveShardsOverride = internals.maxActiveShards ?? null
  if (maxActiveShardsOverride !== null
    && (!Number.isInteger(maxActiveShardsOverride) || maxActiveShardsOverride < 1 || maxActiveShardsOverride > 20)) {
    throw new Error(`easydev role-delegation: maxActiveShards must be an integer in 1..20, got ${String(maxActiveShardsOverride)}`)
  }
  const maxFailoverAttempts = internals.maxFailoverAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS
  if (!Number.isInteger(maxFailoverAttempts) || maxFailoverAttempts < 1 || maxFailoverAttempts > 20) {
    throw new Error(`easydev role-delegation: maxFailoverAttempts must be an integer in 1..20, got ${String(maxFailoverAttempts)}`)
  }
  const routeBreaker = internals.routeBreaker ?? createRouteBreaker({ now })
  const canAttempt = typeof internals.canAttempt === 'function' ? internals.canAttempt : null
  const probeBinding = typeof internals.probeBinding === 'function'
    ? internals.probeBinding
    : binding => probeBindingViaLlm(binding, {
      llm: getService(ctx, 'llm'),
      timeoutMs: internals.probeTimeoutMs ?? DEFAULT_ROUTE_PROBE_TIMEOUT_MS,
    })
  const snapshotFn = typeof internals.capturePreDevSnapshot === 'function' ? internals.capturePreDevSnapshot : capturePreDevSnapshot
  const reviewDiffFn = typeof internals.captureReviewDiffSnapshot === 'function' ? internals.captureReviewDiffSnapshot : captureReviewDiffSnapshot
  const gitReadFn = typeof internals.executeGitRead === 'function' ? internals.executeGitRead : executeGitRead
  const getAuditLog = () => internals.auditLog ?? getService(ctx, 'easydevAuditLog') ?? null
  const pendingDispatches = new Map()
  const pendingDevShards = new Map()
  const dispatchLocks = new Map()
  const latestPreDevSnapshots = new Map()

  const withDispatchLock = (sessionId, fn) => {
    const prev = dispatchLocks.get(sessionId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const release = () => {
      if (dispatchLocks.get(sessionId) === cleanup) dispatchLocks.delete(sessionId)
    }
    const cleanup = run.then(release, release)
    dispatchLocks.set(sessionId, cleanup)
    return run
  }

  const getStore = () => {
    const store = getService(ctx, 'easydevStateStore')
    if (!store) throw new Error('easydev role-delegation: easydevStateStore is unavailable (fail-closed)')
    return store
  }

  // Share the per-store handle map owned by `easydevStateStore`; never a module
  // singleton, so overlapping plugin instances/reloads cannot clear each other.
  const getHandles = () => {
    if (handles) return handles
    const store = getStore()
    if (!(store.activeHandles instanceof Map)) store.activeHandles = new Map()
    handles = store.activeHandles
    return handles
  }

  const getConfig = () => {
    const cfg = getService(ctx, 'easydevConfig')
    if (!cfg) throw new Error('easydev role-delegation: easydevConfig is unavailable')
    return cfg
  }

  const getEasyDevService = () => {
    const svc = getService(ctx, 'easydevService')
    if (!svc) throw new Error('easydev role-delegation: easydevService is unavailable')
    return svc
  }

  // User/control stopReasons must never trip the model circuit breaker.
  const NON_BREAKER_DSH_STOP_REASONS = new Set(['aborted', 'interrupted', 'canceled', 'cancelled', 'user', 'max_turns', 'max_tokens'])

  const onDshSettled = ({ provider, model, status, stopReason, errorCode, errorMessage, retryAfterMs = null }) => {
    if (!provider || provider === 'inherit' || provider === 'auto') return
    const binding = { provider, model: model ?? '' }
    if (status === 'completed') {
      routeBreaker.recordSuccess(binding)
      return
    }
    if (status !== 'failed') return
    const normalizedStop = typeof stopReason === 'string' ? stopReason.trim().toLowerCase() : ''
    if (normalizedStop && NON_BREAKER_DSH_STOP_REASONS.has(normalizedStop)) return
    const envelope = {
      code: errorCode || stopReason || 'DSH_RUNTIME_ERROR',
      message: errorMessage || '',
      ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs } : {}),
    }
    // Same gate as onAgySettled: only provider-level failures (quota / 5xx /
    // timeout / empty reply) may trip the breaker; business or context errors
    // (max_tokens, tool errors, ...) must leave the model pool untouched.
    if (isFailoverError(envelope)) {
      routeBreaker.recordFailure(binding, envelope, now())
    }
  }

  // --- G3 dev writeSet windows (per parent session) ---------------------------
  // Each in-flight dev turn registers `{ id, cwd, repoRoot, writeSet, startedAt,
  // endedAt }`; settlement extracts time-overlapping siblings on the same
  // canonical `repoRoot` as `peerWriteSets` and drops the session table once no
  // dev turn is in flight (O(concurrent shards), settlement order independent).
  const devShardWindows = new Map()
  let pendingDevWindowSeq = 0

  const registerDevWindow = (parentSessionId, { id, cwd, repoRoot, writeSet, replacesId = null }) => {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return null
    if (typeof id !== 'string' || id.length === 0) return null
    let map = devShardWindows.get(parentSessionId)
    if (!map) {
      map = new Map()
      devShardWindows.set(parentSessionId, map)
    }
    if (typeof replacesId === 'string' && replacesId !== id) map.delete(replacesId)
    const window = {
      id,
      cwd,
      repoRoot: repoRoot ?? null,
      writeSet: Array.isArray(writeSet) && writeSet.length > 0 ? writeSet : null,
      startedAt: now(),
      endedAt: null,
    }
    map.set(id, window)
    return window
  }

  const rekeyDevWindow = (parentSessionId, window, id) => {
    if (!window || typeof id !== 'string' || id.length === 0 || window.id === id) return
    const map = devShardWindows.get(parentSessionId)
    if (map?.get(window.id) === window) {
      map.delete(window.id)
      window.id = id
      map.set(id, window)
    }
  }

  const releaseDevWindow = (parentSessionId, window) => {
    if (!window) return
    const map = devShardWindows.get(parentSessionId)
    if (map?.get(window.id) === window) {
      map.delete(window.id)
      if (map.size === 0) devShardWindows.delete(parentSessionId)
    }
  }

  /**
   * G3 settlement audit: diff the dev turn's net worktree changes against its
   * per-turn baseline (fail-open on non-git), attribute overlapping sibling dev
   * writeSets, then close this window. Returns the violation (or `null`).
   */
  const auditDevWriteSet = async ({ parentSessionId, id, cwd, writeSet, baseline }) => {
    const map = devShardWindows.get(parentSessionId)
    const self = map?.get(id) ?? null
    const repoRoot = baseline?.repoRoot ?? null
    const peers = []
    if (map && self) {
      for (const peer of map.values()) {
        if (peer.id === id) continue
        if (peer.repoRoot !== repoRoot) continue
        if (peer.endedAt === null || peer.endedAt >= self.startedAt) peers.push(peer)
      }
    }
    let violation = null
    if (baseline && Array.isArray(writeSet) && writeSet.length > 0) {
      const audit = await auditWriteSetChanges({
        cwd,
        writeSet,
        baseline,
        peerWriteSets: peers,
        options: { warn: message => ctx.logger?.warn?.(`easydev role-delegation: ${message}`) },
      })
      if (audit?.status === 'ok' && audit.violation) violation = audit.violation
    }
    if (self) self.endedAt = now()
    if (map && [...map.values()].every(window => window.endedAt !== null)) devShardWindows.delete(parentSessionId)
    return violation
  }

  /**
   * G4 designReview settlement: recompute the spec file's on-disk sha256 and
   * persist the session-scoped `spec-` approval record. A file deleted or
   * modified during the review is always `rejected/modified_during_review`.
   * Returns the persisted verdict (`approve`/`reject`/`conditional_pass`/
   * `missing_verdict`/`invalid_verdict`/`duplicate_verdict`/
   * `modified_during_review`, or `null` on an early exit) for the settlement
   * telemetry.
   */
  const handleDesignReviewSettled = async ({ parentSessionId, runId, status, source, specContext, structured = null, blockedQuestions = [], assistantText = null }) => {
    if (!specContext || typeof specContext.sha256 !== 'string' || specContext.sha256 === '') return null
    const postHash = hashSpecFile(specContext.targetReal)
    const modifiedDuringReview = !postHash.ok || postHash.sha256 !== specContext.sha256
    let record
    if (modifiedDuringReview) {
      record = {
        specRef: specContext.specRef,
        sha256: specContext.sha256,
        status: 'rejected',
        source,
        verdict: 'modified_during_review',
        runId,
      }
    } else if (source === 'agy_design_review') {
      if (status !== 'completed') return null
      // A design-review conditional-pass round must stay blocking: the `[条件放行]`
      // summary prefix marks a draft that still needs the patch plus one quick
      // follow-up re-review, so it can never approve the fingerprint as-is. The
      // `typeof === 'string'` guard keeps legacy payloads without `summary` approvable.
      const hasConditionalPassPrefix = typeof structured?.value?.summary === 'string'
        && structured.value.summary.trimStart().startsWith('[条件放行]')
      const approved = structured?.ok === true
        && structured?.shape?.ok === true
        && structured.value?.verdict === 'approve'
        && blockedQuestions.length === 0
        && !hasConditionalPassPrefix
      const verdict = approved
        ? 'approve'
        : (structured?.value?.verdict === 'approve'
          ? (hasConditionalPassPrefix
            ? 'conditional_pass'
            : (blockedQuestions.length > 0
              ? 'blocked_questions'
              : (structured?.shape?.ok !== true ? 'invalid_shape' : 'rejected')))
          : (typeof structured?.value?.verdict === 'string' ? structured.value.verdict : null))
      record = {
        specRef: specContext.specRef,
        sha256: specContext.sha256,
        status: approved ? 'approved' : 'rejected',
        source,
        verdict,
        runId,
      }
    } else {
      // DSH designReview approves only through the strict last-line verdict
      // marker of the final reply; anything else fails closed.
      if (status !== 'completed') return null
      const parsed = parseDshDesignVerdict(assistantText)
      record = {
        specRef: specContext.specRef,
        sha256: specContext.sha256,
        status: parsed.approved ? 'approved' : 'rejected',
        source,
        verdict: parsed.verdict,
        runId,
      }
    }
    try {
      await getStore().upsertSpecApproval(parentSessionId, specContext.specPathKey, record)
    } catch (error) {
      ctx.logger?.warn?.(`easydev role-delegation: failed to persist spec approval for ${specContext.specPathKey}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return {
      verdict: record.verdict ?? null,
      specApprovalOutcome: record.status === 'approved' ? 'approved' : 'rejected',
    }
  }

  // Late-bound: the DSH/agy providers are created before the todo manager, and
  // this hook only fires once a terminal run record is persisted. Fire-and-
  // forget so todo auto-complete can never delay or break settlement.
  let todoManager = null
  const onTerminalPersisted = ({ parentSessionId, status }) => {
    if (status !== 'completed') return
    if (typeof parentSessionId !== 'string' || parentSessionId.trim() === '') return
    try {
      const pending = todoManager?.autoCompleteSettled(parentSessionId)
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch { /* best-effort: todo auto-complete never breaks settlement */ }
  }

  const dsh = createDshSubagentProvider({
    ctx,
    getStore,
    getHandles,
    getEasyDevService,
    presetId,
    now,
    onRunSettled: onDshSettled,
    onDevDispatch: payload => registerDevWindow(payload.parentSessionId, payload),
    onDevSettled: ({ parentSessionId, id, cwd, writeSet, baseline }) => auditDevWriteSet({
      parentSessionId,
      id,
      cwd,
      writeSet,
      baseline,
    }),
    onDesignReviewSettled: ({ parentSessionId, childId, status, specContext, assistantText }) => handleDesignReviewSettled({
      parentSessionId,
      runId: childId,
      status,
      source: 'dsh_design_review',
      specContext,
      assistantText,
    }),
    // Settlement telemetry: one redacted `settlement` audit event per settled
    // DSH turn. Telemetry must never break settlement, G3/G4 or `wait_agent`,
    // and `recordSettlement?.()` stays optional for audit stubs.
    onTurnSettled: async turnMeta => {
      try {
        const rec = await getStore().getSubagent(turnMeta.childId).catch(() => null)
        getAuditLog()?.recordSettlement?.({
          sessionId: turnMeta.parentSessionId,
          childId: turnMeta.childId,
          todoId: rec?.todoId ?? null,
          role: turnMeta.role,
          runner: 'dsh_subagent',
          provider: turnMeta.provider,
          model: turnMeta.model,
          requestedReasoningEffort: turnMeta.requestedReasoningEffort,
          effectiveReasoningEffort: turnMeta.effectiveReasoningEffort,
          turnSeq: turnMeta.turnSeq,
          status: turnMeta.status,
          stopReason: turnMeta.stopReason,
          failureKind: turnMeta.failureKind,
          verdict: turnMeta.verdict,
          durationMs: turnMeta.durationMs,
          toolCallCount: turnMeta.toolCallCount,
          outputChars: turnMeta.outputChars ?? 0,
          specApprovalOutcome: turnMeta.specApprovalOutcome ?? 'none',
          designOutputOutcome: turnMeta.designOutputOutcome ?? null,
        })
      } catch {}
    },
    onTerminalPersisted,
  })
  /**
   * Current concrete binding of a role for a follow-up round: config saved
   * since the previous round (model / `totalTimeoutSec`) takes effect on the
   * next round, and a
   * `provider: 'auto'` role re-resolves its route for the current time window.
   * The continuation must stay on agy, so the agy entry matching the source
   * run's model wins (round 1 may have failed over past `ordered[0]`), else the
   * first agy entry available now; only a route with no agy entry at all falls
   * back to `ordered[0]` so the provider reports the real provider switch.
   * Throws with the routing message when no entry is available right now.
   */
  const roleConfigFor = (role, hint = {}) => {
    const cfg = getConfig()
    const roleCfg = cfg.getRole(role)
    if (roleCfg?.provider !== 'auto') return roleCfg
    const plan = resolveRouting({
      roleConfig: roleCfg,
      models: cfg.get()?.models ?? {},
      nowMs: now(),
      role,
    })
    if (!plan.ok) throw new Error(plan.message)
    const ordered = plan.trace?.ordered ?? [plan.binding]
    const agyBindings = ordered.filter(binding => binding.provider === 'agy')
    if (agyBindings.length === 0) return plan.binding
    return agyBindings.find(binding => binding.model === hint.model) ?? agyBindings[0]
  }

  const onAgySettled = ({ parentSessionId, runId, role, todoId = null, round = 1, provider, model, status, errorCode, durationMs = 0, toolCallCount = 0, deniedPermissionCount = 0, tokens = null, toolKindCounts = null, structured = null, textLength = 0, specApprovalOutcome = 'none', designOutputOutcome = null, settledVerdict }) => {
    try {
      const effectiveVerdict = settledVerdict !== undefined
        ? (typeof settledVerdict === 'string' ? settledVerdict : null)
        : (typeof structured?.value?.verdict === 'string' ? structured.value.verdict : null)
      getAuditLog()?.recordSettlement?.({
        sessionId: parentSessionId ?? null,
        childId: runId ?? null,
        todoId: todoId ?? null,
        role: role ?? '',
        runner: 'agy',
        provider: provider ?? 'agy',
        model: model ?? '',
        turnSeq: round ?? 1,
        status: status ?? 'unknown',
        stopReason: errorCode ?? status ?? null,
        failureKind: errorCode ?? null,
        verdict: effectiveVerdict,
        durationMs,
        toolCallCount,
        deniedPermissionCount: deniedPermissionCount ?? 0,
        tokens: tokens ?? null,
        toolKindCounts: toolKindCounts ?? null,
        outputChars: textLength ?? 0,
        specApprovalOutcome: specApprovalOutcome ?? 'none',
        designOutputOutcome: designOutputOutcome ?? null,
      })
    } catch {}
    const binding = { provider: provider ?? 'agy', model: model ?? '' }
    if (status === 'completed') {
      routeBreaker.recordSuccess(binding)
      onTerminalPersisted({ parentSessionId, status })
      return
    }
    // User cancellations and non-routing failures (e.g. tool denials) must never
    // trip the model circuit breaker; only structured timeout/failover codes count.
    if (status !== 'timed_out' && status !== 'failed') return
    const code = errorCode || (status === 'timed_out' ? 'AGY_TIMEOUT' : '')
    if (!code) return
    const envelope = { code, message: '' }
    if (isFailoverError(envelope)) {
      routeBreaker.recordFailure(binding, envelope, now())
    }
  }

  // G3/G4 agy settlement hook: runs inside `agy/provider.js#settle()` before the
  // terminal payload is published and persisted, so `wait_agent` never returns
  // an un-audited result and the store already carries `writeSetViolation`.
  const onAgyBeforeSettle = async (handle, pendingResult) => {
    const outcome = {}
    if (handle.role === 'dev') {
      const violation = await auditDevWriteSet({
        parentSessionId: handle.parentSessionId,
        id: handle.runId,
        cwd: handle.cwd,
        writeSet: handle.writeSet,
        baseline: handle.writeSetBaseline,
      })
      if (violation) {
        outcome.writeSetViolation = violation
        outcome.suppressNextRequiredStep = true
      }
    } else if (handle.role === 'design' && handle.outputTarget && handle.status === 'completed') {
      const structured = pendingResult?.structured
      const target = handle.outputTarget
      const allowOverwrite = (handle.round ?? 1) > 1 && handle.ownsOutputPath === true
      if (structured?.ok === true && structured?.shape?.ok === true && structured.value && typeof structured.value === 'object') {
        const rendered = renderDesignMarkdown(structured.value, {
          version: handle.round ?? 1,
          frozenAt: new Date(now()).toISOString(),
        })
        const renderedBytes = rendered.sectionBytes?.totalBytes ?? Buffer.byteLength(rendered.markdown, 'utf8')
        const designWarnings = Array.isArray(rendered.warnings) ? [...rendered.warnings] : []
        const anchorCheck = verifyDesignManifestAnchors(target.workspaceReal, { markdown: rendered.markdown, structured: structured.value })
        for (const msg of [...anchorCheck.blocking, ...anchorCheck.warnings]) {
          if (!designWarnings.includes(msg)) designWarnings.push(msg)
        }
        const tierWarning = designSizeTierWarning(renderedBytes, rendered.sectionBytes)
        if (tierWarning && !designWarnings.includes(tierWarning)) {
          designWarnings.push(tierWarning)
        }
        if (renderedBytes > DESIGN_HARD_CAP_BYTES) {
          const draft = renderOversizedDesignDraft(rendered.markdown, {
            bytes: renderedBytes,
            hardCapBytes: DESIGN_HARD_CAP_BYTES,
            sectionBytes: rendered.sectionBytes,
          })
          const writeRes = writeDesignFileAtomically({
            workspaceReal: target.workspaceReal,
            targetReal: target.targetReal,
            outputPath: target.outputPath,
            content: draft,
            allowOverwrite,
            archiveExisting: target.archiveExisting === true,
          })
          outcome.suppressNextRequiredStep = true
          if (writeRes.ok) {
            outcome.ownsOutputPath = true
            outcome.designOutputOutcome = 'oversized_draft'
            outcome.oversizedDesignOutput = {
              outputPath: writeRes.outputPath,
              ...(writeRes.archivedTo ? { archivedTo: writeRes.archivedTo } : {}),
              bytes: renderedBytes,
              draftBytes: writeRes.bytes,
              hardCapBytes: DESIGN_HARD_CAP_BYTES,
              topSections: Array.isArray(rendered.sectionBytes?.sections) ? rendered.sectionBytes.sections.slice(0, 3) : [],
            }
            outcome.warnings = designWarnings
          } else {
            outcome.designOutputOutcome = 'write_failed'
            outcome.warnings = [...designWarnings, `DESIGN_OUTPUT_WRITE_FAILED (${writeRes.code}): ${writeRes.reason}`]
          }
        } else {
          const writeRes = writeDesignFileAtomically({
            workspaceReal: target.workspaceReal,
            targetReal: target.targetReal,
            outputPath: target.outputPath,
            content: rendered.markdown,
            allowOverwrite,
            archiveExisting: target.archiveExisting === true,
          })
          if (writeRes.ok) {
            outcome.ownsOutputPath = true
            outcome.designOutputOutcome = 'written'
            outcome.designOutputSummary = {
              outputPath: writeRes.outputPath,
              ...(writeRes.archivedTo ? { archivedTo: writeRes.archivedTo } : {}),
              bytes: writeRes.bytes,
              sections: rendered.sections,
              openQuestions: Array.isArray(structured.value.open_questions) ? structured.value.open_questions : [],
              blockedQuestions: Array.isArray(pendingResult?.blockedQuestions) ? pendingResult.blockedQuestions : [],
              truncatedFields: rendered.truncatedFields,
            }
            if (designWarnings.length > 0) {
              outcome.warnings = designWarnings
            }
          } else {
            outcome.designOutputOutcome = 'write_failed'
            outcome.warnings = [`DESIGN_OUTPUT_WRITE_FAILED (${writeRes.code}): ${writeRes.reason}`]
          }
        }
      } else {
        // Salvage the full raw model output (`pendingResult.text` already holds
        // it at settle time; the overflow spill only happens later during wait)
        // as a clearly-bannered draft so the main agent never has to transcribe
        // it by hand. The banner keeps it out of design review.
        const rawText = typeof pendingResult?.text === 'string' ? pendingResult.text : ''
        const sourceBytes = rawText === '' ? 0 : Buffer.byteLength(rawText, 'utf8')
        const draft = renderTruncatedDesignDraft(rawText, { sourceBytes, source: 'text' })
        if (draft !== null) {
          const writeRes = writeDesignFileAtomically({
            workspaceReal: target.workspaceReal,
            targetReal: target.targetReal,
            outputPath: target.outputPath,
            content: draft,
            allowOverwrite,
            archiveExisting: target.archiveExisting === true,
          })
          if (writeRes.ok) {
            outcome.ownsOutputPath = true
            outcome.truncatedDesignOutput = {
              outputPath: writeRes.outputPath,
              ...(writeRes.archivedTo ? { archivedTo: writeRes.archivedTo } : {}),
              bytes: writeRes.bytes,
            }
            outcome.designOutputOutcome = 'truncated_salvaged'
            const archiveNote = writeRes.archivedTo ? `（旧版已归档至 ${writeRes.archivedTo}）` : ''
            outcome.warnings = [`DESIGN_OUTPUT_TRUNCATED: 结构化输出解析或形状校验失败；已把原始输出作为截断稿落盘（${writeRes.outputPath}）${archiveNote}，仅供回收、不得作为冻结设计，请重跑 delegate_design(outputPath=…) 获取完整稿。`]
          } else {
            outcome.designOutputOutcome = 'truncated'
            outcome.warnings = [
              'DESIGN_OUTPUT_TRUNCATED: 结构化设计输出解析或形状校验失败，已拒绝写入 outputPath，请查看原始输出或 overflowPath。',
              `DESIGN_OUTPUT_WRITE_FAILED (${writeRes.code}): ${writeRes.reason}`,
            ]
          }
        } else {
          outcome.designOutputOutcome = 'truncated'
          outcome.warnings = ['DESIGN_OUTPUT_TRUNCATED: 结构化设计输出解析或形状校验失败，已拒绝写入 outputPath，请查看原始输出或 overflowPath。']
        }
      }
    } else if (handle.role === 'designReview' && handle.specContext) {
      const settled = await handleDesignReviewSettled({
        parentSessionId: handle.parentSessionId,
        runId: handle.runId,
        status: handle.status,
        source: 'agy_design_review',
        specContext: handle.specContext,
        structured: pendingResult?.structured ?? null,
        blockedQuestions: Array.isArray(pendingResult?.blockedQuestions) ? pendingResult.blockedQuestions : [],
      })
      if (settled && typeof settled === 'object') {
        outcome.specApprovalOutcome = settled.specApprovalOutcome ?? 'none'
        outcome.settledVerdict = settled.verdict ?? null
      }
    }
    return outcome
  }

  const agy = createAgySubagentProvider({
    getStore,
    now,
    agyBin: internals.agyBin,
    clientFactory: internals.agyClientFactory,
    roleConfigFor,
    onRunSettled: onAgySettled,
    onBeforeSettle: onAgyBeforeSettle,
  })

  todoManager = createTodoManager({
    getStore,
    getActiveDshIds: () => new Set(getHandles().keys()),
    getStartingDshIds: () => dsh.getStartingChildIds(),
    getSettlingDshIds: () => dsh.getSettlingChildIds(),
    getActiveAgyHandles: sessionId => new Map(
      agy.listActiveHandles(sessionId).map(entry => [entry.runId, entry]),
    ),
    getSlotBudget: async sessionId => ({
      activeShards: await countActiveShards(sessionId),
      maxActiveShards: resolveMaxActiveShards(),
    }),
    now,
  })

  const countActiveShards = async parentSessionId => {
    const activeDsh = await dsh.countActive(parentSessionId)
    const activeAgy = agy.countActive(parentSessionId)
    const pending = pendingDispatches.get(parentSessionId) ?? 0
    return activeDsh + activeAgy + pending
  }

  // `workflow.maxActiveShards` (config default 6) is read on every dispatch so a
  // `.volatile()` config edit takes effect without re-mounting the preset. The
  // `internals.maxActiveShards` override stays for tests/embedders and wins over
  // config; a config value that is not a positive integer fails closed.
  const resolveMaxActiveShards = () => {
    if (maxActiveShardsOverride !== null) return maxActiveShardsOverride
    const cfg = getConfig()
    const configured = typeof cfg.get === 'function' ? cfg.get()?.workflow?.maxActiveShards : undefined
    const value = configured ?? DEFAULT_MAX_ACTIVE_SHARDS
    // Same 1..20 range as `normalizeEasyDevConfig`; only embedder/test fakes can
    // reach an out-of-range value here, and that fails closed instead of
    // silently falling back to the default cap.
    if (!Number.isInteger(value) || value < 1 || value > 20) {
      throw new Error(`easydev role-delegation: workflow.maxActiveShards must be an integer in 1..20, got ${String(value)}`)
    }
    return value
  }

  /**
   * Reserve one in-flight shard slot for `parentSessionId` under the dispatch
   * lock, and (when `incomingDevScope` is provided for a `dev` shard) verify
   * that it does not overlap any currently active or pending `dev` shard
   * (treating `writeSet: null` as occupying its entire `cwd`).
   * Returns the fail-closed error (if any) plus an idempotent release.
   */
  const reserveShardSlot = async (parentSessionId, maxActiveShards, incomingDevScope = null) => {
    let slotError = null
    let releasePending = null
    await withDispatchLock(parentSessionId, async () => {
      let activeCount
      try {
        activeCount = await countActiveShards(parentSessionId)
      } catch (error) {
        slotError = makeToolError(
          `Storage unavailable while checking active shard concurrency: ${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
        return
      }
      if (activeCount >= maxActiveShards) {
        slotError = makeToolError(
          `当前会话并发分片已达上限（${maxActiveShards} 个在途分片，开发与审查共用）；请等待现有分片完成后再派发，或按任务规模合并为更少分片。`,
          'CONCURRENCY_LIMIT_REACHED',
        )
        return
      }
      if (incomingDevScope && typeof incomingDevScope.cwd === 'string' && incomingDevScope.cwd.length > 0) {
        let activeEntries
        try {
          const [activeDshDevs, activeAgyDevs] = await Promise.all([
            dsh.listActiveDevShards(parentSessionId),
            Promise.resolve(agy.listActiveDevShards(parentSessionId)),
          ])
          const pendingDevs = [...(pendingDevShards.get(parentSessionId) ?? [])]
          activeEntries = [...activeDshDevs, ...activeAgyDevs, ...pendingDevs]
        } catch (error) {
          slotError = makeToolError(
            `Storage unavailable while checking parallel writeSet overlap: ${error instanceof Error ? error.message : String(error)}`,
            'STORAGE_ERROR',
          )
          return
        }
        const conflicts = findWriteSetConflicts(incomingDevScope.writeSet ?? null, incomingDevScope.cwd, activeEntries)
        if (conflicts.length > 0) {
          const detail = conflicts
            .slice(0, 5)
            .map(c => `${c.incoming} 冲突于在途分片 ${c.ownerId ?? 'pending'} (${c.existing})`)
            .join('；')
          slotError = makeToolError(
            `并行 dev 分片写集重叠，拒绝派发（防止并发覆盖）：${detail}。未传 writeSet 的 dev 分片视为占用整个工作区，请为并行分片补传互不相交的 writeSet 或等待在途分片完成。`,
            'WRITESET_CONFLICT',
          )
          return
        }
      }
      pendingDispatches.set(parentSessionId, (pendingDispatches.get(parentSessionId) ?? 0) + 1)
      let pendingDevToken = null
      if (incomingDevScope && typeof incomingDevScope.cwd === 'string' && incomingDevScope.cwd.length > 0) {
        pendingDevToken = {
          id: 'pending',
          writeSet: Array.isArray(incomingDevScope.writeSet) && incomingDevScope.writeSet.length > 0 ? incomingDevScope.writeSet : null,
          cwd: incomingDevScope.cwd,
        }
        let set = pendingDevShards.get(parentSessionId)
        if (!set) {
          set = new Set()
          pendingDevShards.set(parentSessionId, set)
        }
        set.add(pendingDevToken)
      }
      // Release exactly once, either as soon as the dispatch is registered
      // in handlesMap (so it is not double-counted) or in finally.
      let released = false
      releasePending = () => {
        if (released) return
        released = true
        const next = (pendingDispatches.get(parentSessionId) ?? 1) - 1
        if (next <= 0) pendingDispatches.delete(parentSessionId)
        else pendingDispatches.set(parentSessionId, next)
        if (pendingDevToken !== null) {
          const set = pendingDevShards.get(parentSessionId)
          if (set) {
            set.delete(pendingDevToken)
            if (set.size === 0) pendingDevShards.delete(parentSessionId)
          }
        }
      }
    })
    return { slotError, releasePending }
  }

  // One dispatch attempt against one concrete binding (never `provider: 'auto'`).
  const dispatchWithBinding = (agent, role, binding, args, signal, releasePending, extra = {}) => (
    binding.provider === 'agy'
      ? agy.dispatch(agent, role, binding, args, signal, releasePending, extra)
      : dsh.dispatch(agent, role, binding, args, signal, releasePending, extra)
  )

  const stageOf = (role, args) => ((role === 'review' || REVIEW_ROLES.has(role)) && typeof args?.stage === 'string' && args.stage.trim() !== '' ? args.stage.trim() : null)

  const recordDispatchRejected = ({ sessionId = null, role = '', stage = null, code = 'DELEGATION_ERROR', reasonClass = null, runner = null }) => {
    try {
      getAuditLog()?.recordDispatchRejected?.({
        sessionId,
        role,
        ...(stage ? { stage } : {}),
        code,
        reasonClass: reasonClass ?? String(code || 'unknown').toLowerCase(),
        ...(runner ? { runner } : {}),
      })
    } catch {}
  }

  const recordDispatchSuccess = ({ sessionId, result, role, provider, model, trigger = 'delegation', preDevSnapshot = null }) => {
    if (!result || result.isError) return
    if (role === 'dev' && preDevSnapshot) {
      if (latestPreDevSnapshots.size >= 100 && !latestPreDevSnapshots.has(sessionId)) {
        const oldestKey = latestPreDevSnapshots.keys().next().value
        if (oldestKey !== undefined) latestPreDevSnapshots.delete(oldestKey)
      }
      latestPreDevSnapshots.set(sessionId, preDevSnapshot)
    }
    const val = result.value ?? {}
    const dispatchId = val.runId ?? val.childId ?? val.agentId ?? null
    // Capability-aware effort degrade travels on the receipt; audit only the
    // four-key payload (no model-facing `notice`) on this same dispatch event.
    const degrade = val.reasoningEffortDegraded
    const reasoningEffortDegraded = degrade && typeof degrade === 'object'
      ? { requested: degrade.requested, effective: degrade.effective, reason: degrade.reason, model: degrade.model }
      : null
    getAuditLog()?.recordDispatch?.({
      sessionId,
      dispatchId,
      trigger,
      role,
      provider: val.provider ?? provider,
      model: val.model ?? model ?? '',
      ...(preDevSnapshot ? { preDevSnapshot } : {}),
      ...(reasoningEffortDegraded ? { reasoningEffortDegraded } : {}),
    })
  }

  const describeFailure = input => {
    if (input && typeof input === 'object') {
      const code = input.error?.info?.code ?? input.code
      const message = input.error?.message ?? input.message ?? ''
      return [code, message].filter(Boolean).join(': ')
    }
    return String(input)
  }

  const failureCodeOf = input => (
    input && typeof input === 'object'
      ? (input.error?.info?.code ?? input.code ?? '')
      : ''
  )

  const resolveIncomingDevScope = (agent, role, args) => {
    if (role !== 'dev') return null
    if (typeof args?.prompt !== 'string' || args.prompt.trim().length === 0) return null
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) return null
    return {
      writeSet: Array.isArray(scope.writeSet) && scope.writeSet.length > 0 ? scope.writeSet : null,
      cwd: scope.cwd,
    }
  }

  const precheckAgySpecRef = (agent, role, args) => {
    if (typeof args?.specRef !== 'string' || args.specRef.trim() === '') return null
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) return makeToolError(scope.reason, scope.code)
    const specCheck = validateAgySpecRef(scope.cwd, scope.specRef)
    if (!specCheck.ok) return makeToolError(specCheck.reason, 'INVALID_ARGS')
    return null
  }

  // Whitelisted rejection reasons only: the stored verdict is mapped here, so a
  // legacy or unexpected value can never leak a raw reply into the error text.
  const SPEC_REJECTION_REASONS = new Map([
    ['modified_during_review', '（上次设计审查期间规格文件被改动或删除：modified_during_review）'],
    ['reject', '（上次设计审查结论为不通过：reject）'],
    ['revise', '（上次设计审查结论为需修订：revise）'],
    ['conditional_pass', '（上次设计审查标为条件放行，须先按锚点补写设计稿并经快速续审刷新指纹：conditional_pass）'],
    ['block', '（上次设计审查结论为阻断：block）'],
    ['missing_verdict', '（上次 DSH 设计审查回复缺少末行结论标记 EASYDEV_DESIGN_VERDICT：missing_verdict）'],
    ['invalid_verdict', '（上次 DSH 设计审查结论标记格式非法或不在最后非空行：invalid_verdict）'],
    ['duplicate_verdict', '（上次 DSH 设计审查回复出现多次结论标记：duplicate_verdict）'],
  ])

  const formatSpecRejectionReason = record => {
    if (!record) return ''
    return SPEC_REJECTION_REASONS.get(record.verdict) ?? '（上次设计审查未通过）'
  }

  /**
   * G4 pre-dispatch approval gate for `delegate_dev(specRef)`: the spec file must
   * have an `approved` session-scoped `spec-` record whose sha256 still matches
   * the bytes on disk. Runs after the provider-specific `precheckAgySpecRef`
   * and strictly before snapshots/shard-slot reservation.
   */
  const precheckSpecApproval = async (agent, role, args, parentSessionId) => {
    if (role !== 'dev') return null
    if (typeof args?.specRef !== 'string' || args.specRef.trim() === '') return null
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) return makeToolError(scope.reason, scope.code)
    const target = resolveSpecRefTarget(scope.cwd, scope.specRef)
    if (!target.ok) return makeToolError(target.reason, target.code)
    const hashed = hashSpecFile(target.targetReal)
    if (!hashed.ok) return makeToolError(hashed.reason, hashed.code)
    let record
    try {
      record = await getStore().getSpecApproval(parentSessionId, target.canonicalKey)
    } catch (error) {
      return makeToolError(
        `读取规格过审记录失败：${error instanceof Error ? error.message : String(error)}`,
        'STORAGE_ERROR',
      )
    }
    if (!record || record.status !== 'approved') {
      return makeToolError(
        `规格文件 ${target.displayPath} 尚未通过设计审查${formatSpecRejectionReason(record)}；请经 delegate_review(stage:"design", specRef:"${target.displayPath}") 过审（DSH 路径须在最终回复末行输出 EASYDEV_DESIGN_VERDICT: approve）或仅对上轮 designReview 续审（send_message）；切勿对 standaloneReview 实例 send_message（必须新派 delegate_review(stage:"design", specRef)），过审后再派发 delegate_dev。`,
        'SPEC_NOT_APPROVED',
      )
    }
    if (record.sha256 !== hashed.sha256) {
      return makeToolError(
        `规格文件 ${target.displayPath} 在设计过审后被修改（sha256 不一致）；请经 delegate_review(stage:"design", specRef) 或 send_message 续审刷新指纹后再派发 delegate_dev。`,
        'SPEC_MODIFIED_AFTER_REVIEW',
      )
    }
    return null
  }

  /**
   * Build the `designReview` spec fingerprint context for one dispatch: a
   * sensitive path rejects the dispatch (`SENSITIVE_PATH`), while a missing or
   * unreadable spec file never blocks dispatch (`sha256: null` — no approvable
   * fingerprint can be produced from it).
   */
  const resolveDesignReviewSpecContext = (agent, role, args) => {
    if (role !== 'designReview') return { specContext: null, error: null }
    if (typeof args?.specRef !== 'string' || args.specRef.trim() === '') return { specContext: null, error: null }
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) return { specContext: null, error: makeToolError(scope.reason, scope.code) }
    const target = resolveSpecRefTarget(scope.cwd, scope.specRef)
    if (!target.ok) return { specContext: null, error: makeToolError(target.reason, target.code) }
    const hashed = hashSpecFile(target.targetReal)
    if (hashed.ok) {
      let specText = ''
      let salvageDraft = false
      try {
        specText = readFileSync(target.targetReal, 'utf8')
        salvageDraft = isSalvageDesignDraft(specText)
      } catch {
        salvageDraft = false
      }
      if (salvageDraft) {
        return {
          specContext: null,
          error: makeToolError(`设计稿 ${target.displayPath} 为未冻结回收稿，不得直接送审；请拆主题或压缩重跑冻结后再审。`, 'DESIGN_DRAFT_NOT_FROZEN'),
        }
      }
      // Deterministic A3 precheck before consuming a design-review round:
      // block concrete missing manifest paths or missing delete/verify_only symbols.
      const precheck = verifyDesignManifestAnchors(scope.cwd, { markdown: specText })
      if (!precheck.ok) {
        return {
          specContext: null,
          error: makeToolError(
            `设计稿 ${target.displayPath} 未通过送审前机械预检（不消耗 d 轮），请先修正以下锚点后重派：\n- ${precheck.blocking.join('\n- ')}`,
            'DESIGN_PRECHECK_FAILED',
          ),
        }
      }
    }
    return {
      specContext: {
        specRef: target.displayPath,
        specPathKey: target.canonicalKey,
        targetReal: target.targetReal,
        sha256: hashed.ok ? hashed.sha256 : null,
      },
      error: null,
    }
  }

  /**
   * Build the provider `extra` for one concrete binding: the agy side gets a
   * fresh G3 baseline for scoped dev shards (DSH captures its own before
   * `startActivation`), and both providers receive the designReview
   * `specContext`.
   */
  const buildDispatchExtra = async ({ binding, agent, role, args, parentSessionId, preDevSnapshot, reviewDiff, specContext }) => {
    const extra = { preDevSnapshot, reviewDiff }
    if (specContext) extra.specContext = specContext
    let devWindow = null
    if (role === 'dev' && binding.provider === 'agy') {
      const scope = resolveDelegationScope(agent, role, args)
      if (scope.ok && Array.isArray(scope.writeSet) && scope.writeSet.length > 0) {
        const baseline = await captureWriteSetBaseline(scope.cwd, {
          warn: message => ctx.logger?.warn?.(`easydev role-delegation: ${message}`),
        })
        devWindow = registerDevWindow(parentSessionId, {
          id: `pending-dev-${++pendingDevWindowSeq}`,
          cwd: scope.cwd,
          repoRoot: baseline?.repoRoot ?? null,
          writeSet: scope.writeSet,
        })
        extra.writeSetBaseline = baseline
      } else if (scope.ok) {
        // Unscoped dev shards are not audited, but still register a
        // sibling-attribution window (attributed by its cwd) so concurrent
        // scoped shards in the same repo never blame its changes.
        devWindow = registerDevWindow(parentSessionId, {
          id: `pending-dev-${++pendingDevWindowSeq}`,
          cwd: scope.cwd,
          repoRoot: await resolveGitRepoRoot(scope.cwd),
        })
      }
    }
    return { extra, devWindow }
  }

  /**
   * Reconcile a pending agy dev window with the dispatched run: keep it (re-keyed
   * to the runId) on success, drop it when the dispatch returned an error.
   */
  const reconcileDevWindow = (parentSessionId, devWindow, result) => {
    if (!devWindow) return
    if (result?.isError) releaseDevWindow(parentSessionId, devWindow)
    else rekeyDevWindow(parentSessionId, devWindow, result?.value?.runId)
  }

  /**
   * `provider: 'auto'`: resolve the route on this call, run a bounded
   * pre-check probe when the currently resolved preferred candidate is ejected
   * and its probe window is due, then filter out vetoed or blocked bindings
   * (failing open when every candidate is blocked) and try up to
   * `maxFailoverAttempts` bindings in configured order. The probe decides
   * recovery before selection; it is never the real dispatch and its failure
   * never fails this call.
   */
  const dispatchRoutedRole = async (agent, effectiveRole, roleCfg, args, signal, parentSessionId, maxActiveShards, incomingWriteSet, captureSnapshots = null, specContext = null) => {
    const startedAt = now()
    const cfg = getConfig()
    const plan = resolveRouting({
      roleConfig: roleCfg,
      models: cfg.get()?.models ?? {},
      nowMs: startedAt,
      role: effectiveRole,
    })
    const reviewStage = stageOf(effectiveRole, args)
    if (!plan.ok) {
      const code = `ROUTING_${plan.code}`
      getAuditLog()?.recordRouting?.({
        sessionId: parentSessionId,
        role: effectiveRole,
        logicalModel: roleCfg.model ?? '',
        attempts: [],
        resolved: null,
        failoverCount: 0,
        totalLatencyMs: 0,
        status: 'error',
      })
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code })
      return makeToolError(plan.message, code)
    }
    // Pre-check probe: only the currently resolved preferred candidate, only
    // when ejected and its probe window is due, only once (single flight).
    const preferred = plan.trace.ordered[0]
    const probeAt = now()
    if (preferred && routeBreaker.probeDue(preferred, probeAt) && routeBreaker.beginProbe(preferred, probeAt)) {
      let outcome = 'unsupported'
      try {
        outcome = await probeBinding(preferred)
      } catch {
        outcome = 'unsupported'
      }
      try {
        if (outcome === 'ok') routeBreaker.completeProbe(preferred, { ok: true, nowMs: now() })
        else if (outcome === 'failed') routeBreaker.completeProbe(preferred, { ok: false, nowMs: now() })
        else routeBreaker.releaseProbe(preferred)
      } catch { /* a probe bookkeeping failure must never fail the dispatch */ }
    }
    const selection = routeBreaker.selectCandidates(plan.trace.ordered, { nowMs: now(), canAttempt })
    if (selection.candidates.length === 0) {
      getAuditLog()?.recordRouting?.({
        sessionId: parentSessionId,
        role: effectiveRole,
        logicalModel: plan.trace.logicalModel,
        attempts: selection.vetoed.map(b => ({
          provider: b.provider,
          model: b.model,
          outcome: 'vetoed',
          code: 'ROUTING_CANDIDATE_VETOED',
        })),
        resolved: null,
        failoverCount: 0,
        totalLatencyMs: Math.max(0, now() - startedAt),
        status: 'error',
      })
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: 'ROUTING_ALL_CANDIDATES_VETOED' })
      return makeToolError(
        `模型路由：角色 ${effectiveRole} 的逻辑模型 "${roleCfg.model}" 所有候选均被策略否决`,
        'ROUTING_ALL_CANDIDATES_VETOED',
      )
    }
    const candidates = selection.candidates.slice(0, maxFailoverAttempts)
    const failures = []
    const attempts = []
    let failoverCount = 0
    // Lazy and memoized: the snapshots are only captured after the agy specRef
    // precheck passes for some candidate, and every candidate shares the result.
    let snapshots = null
    // G4 approval gate: runs once, after the routed agy candidate's own
    // `precheckAgySpecRef` (original INVALID_ARGS precedence preserved) and
    // strictly before snapshots/shard-slot reservation.
    let specApprovalChecked = false
    let specApprovalError = null
    for (const binding of candidates) {
      const attemptStart = now()
      const bindingRunner = binding.provider === 'agy' ? 'agy' : 'dsh_subagent'
      if (binding.provider === 'agy') {
        const agySpecError = precheckAgySpecRef(agent, effectiveRole, args)
        if (agySpecError) {
          const code = failureCodeOf(agySpecError) || 'INVALID_ARGS'
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code, latencyMs: 0 })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code, runner: 'agy' })
          return agySpecError
        }
      }
      if (!specApprovalChecked) {
        specApprovalChecked = true
        specApprovalError = await precheckSpecApproval(agent, effectiveRole, args, parentSessionId)
      }
      if (specApprovalError) {
        const code = failureCodeOf(specApprovalError) || 'SPEC_NOT_APPROVED'
        attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code, latencyMs: 0 })
        getAuditLog()?.recordRouting?.({
          sessionId: parentSessionId,
          role: effectiveRole,
          logicalModel: plan.trace.logicalModel,
          attempts,
          resolved: null,
          failoverCount,
          totalLatencyMs: Math.max(0, now() - startedAt),
          status: 'error',
        })
        recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code, runner: bindingRunner })
        return specApprovalError
      }
      if (snapshots === null) {
        snapshots = captureSnapshots ? await captureSnapshots() : { err: null, preDevSnapshot: null, reviewDiff: null }
        if (snapshots.err) {
          const code = failureCodeOf(snapshots.err) || 'SNAPSHOT_ERROR'
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code, latencyMs: 0 })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code, runner: bindingRunner })
          return snapshots.err
        }
      }
      const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards, incomingWriteSet)
      if (slotError) {
        const code = failureCodeOf(slotError) || 'CONCURRENCY_LIMIT_REACHED'
        getAuditLog()?.recordRouting?.({
          sessionId: parentSessionId,
          role: effectiveRole,
          logicalModel: plan.trace.logicalModel,
          attempts,
          resolved: null,
          failoverCount,
          totalLatencyMs: Math.max(0, now() - startedAt),
          status: 'error',
        })
        recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code, runner: bindingRunner })
        return slotError
      }
      let devWindow = null
      try {
        const built = await buildDispatchExtra({
          binding,
          agent,
          role: effectiveRole,
          args,
          parentSessionId,
          preDevSnapshot: snapshots.preDevSnapshot,
          reviewDiff: snapshots.reviewDiff,
          specContext,
        })
        devWindow = built.devWindow
        const result = await dispatchWithBinding(agent, effectiveRole, binding, args, signal, releasePending, built.extra)
        reconcileDevWindow(parentSessionId, devWindow, result)
        devWindow = null
        const latencyMs = Math.max(0, now() - attemptStart)
        if (!result?.isError) {
          // Both agy and dsh_subagent settle asynchronously and call routeBreaker.recordSuccess
          // on actual completion via onAgySettled / onDshSettled (never on dispatch alone).
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'ok', latencyMs })
          const dispatchId = result.value?.runId ?? result.value?.childId ?? result.value?.agentId ?? null
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            dispatchId,
            trigger: 'delegation',
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: { provider: binding.provider, model: binding.model },
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'ok',
          })
          recordDispatchSuccess({
            sessionId: parentSessionId,
            result,
            role: effectiveRole,
            provider: binding.provider,
            model: binding.model,
            trigger: 'delegation',
            preDevSnapshot: snapshots.preDevSnapshot,
          })
          if (typeof args?.todoId === 'string' && args.todoId.trim() !== '') {
            try { await todoManager.markInProgressIfPending(parentSessionId, args.todoId) } catch { /* best-effort */ }
          }
          return result
        }
        const code = failureCodeOf(result)
        if (!isFailoverError(result)) {
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code, latencyMs })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: code || 'DELEGATION_ERROR', runner: bindingRunner })
          return result
        }
        routeBreaker.recordFailure(binding, result, now())
        attempts.push({ provider: binding.provider, model: binding.model, outcome: 'failover', code, latencyMs })
        failoverCount++
        failures.push(`${binding.provider}/${binding.model} → ${describeFailure(result)}`)
      } catch (error) {
        releaseDevWindow(parentSessionId, devWindow)
        devWindow = null
        const latencyMs = Math.max(0, now() - attemptStart)
        const code = failureCodeOf(error)
        if (!isFailoverError(error)) {
          attempts.push({ provider: binding.provider, model: binding.model, outcome: 'error', code, latencyMs })
          getAuditLog()?.recordRouting?.({
            sessionId: parentSessionId,
            role: effectiveRole,
            logicalModel: plan.trace.logicalModel,
            attempts,
            resolved: null,
            failoverCount,
            totalLatencyMs: Math.max(0, now() - startedAt),
            status: 'error',
          })
          return makeToolError(
            `角色 ${effectiveRole} 的候选 ${binding.provider}/${binding.model} 派发失败：${error instanceof Error ? error.message : String(error)}`,
            'DELEGATION_ERROR',
          )
        }
        routeBreaker.recordFailure(binding, error, now())
        attempts.push({ provider: binding.provider, model: binding.model, outcome: 'failover', code, latencyMs })
        failoverCount++
        failures.push(`${binding.provider}/${binding.model} → ${describeFailure(error)}`)
      } finally {
        releasePending?.()
      }
    }
    getAuditLog()?.recordRouting?.({
      sessionId: parentSessionId,
      role: effectiveRole,
      logicalModel: plan.trace.logicalModel,
      attempts,
      resolved: null,
      failoverCount,
      totalLatencyMs: Math.max(0, now() - startedAt),
      status: 'error',
    })
    recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: 'ROUTING_ALL_CANDIDATES_FAILED' })
    return makeToolError(
      `模型路由：角色 ${effectiveRole} 的逻辑模型 "${roleCfg.model}" 全部候选均失败（${failures.join('；')}）`,
      'ROUTING_ALL_CANDIDATES_FAILED',
    )
  }

  const dispatchRole = async (agent, role, args, signal = null) => {
    const rawStage = stageOf(role, args)
    const resolved = resolveRoleForArgs(role, args)
    if (!resolved.ok) {
      const code = resolved.unknown ? 'INVALID_ROLE' : 'INVALID_ARGS'
      recordDispatchRejected({
        sessionId: agent?.session?.id ?? agent?.id ?? null,
        role: String(role ?? ''),
        stage: rawStage,
        code,
        reasonClass: resolved.reasonClass ?? (resolved.unknown ? 'unknown_role' : 'invalid_stage'),
      })
      return makeToolError(resolved.reason, code)
    }
    const effectiveRole = resolved.role
    const roleCfg = getConfig().getRole(effectiveRole)
    let maxActiveShards
    try {
      maxActiveShards = resolveMaxActiveShards()
    } catch (error) {
      return makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_CONFIG')
    }
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    // Fail-closed: the active-shard cap is per parent session, so a dispatch without a
    // parent session id has no attribution and is refused instead of skipping the cap.
    if (typeof parentSessionId !== 'string' || parentSessionId.trim().length === 0) {
      return makeToolError('Cannot dispatch a delegated role without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }
    const reviewStage = stageOf(effectiveRole, args)
    const directRunner = roleCfg.provider === 'agy' ? 'agy' : (roleCfg.provider === 'auto' ? null : 'dsh_subagent')
    const requestedName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : null
    if (requestedName !== null && (!/^[a-z][a-z0-9-]{0,31}$/u.test(requestedName) || requestedName === 'lead')) {
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: 'INVALID_ARGS', reasonClass: 'invalid_name', runner: directRunner })
      return makeToolError('name must be 1-32 lower-case letters, digits or hyphens, starting with a letter, and must not be "lead"', 'INVALID_ARGS')
    }

    // Review baseRef shape validation is pure (no git call), so it stays ahead of
    // the todo gate, routing and snapshot capture to keep its INVALID_ARGS precedence.
    const rawBaseRef = args?.baseRef
    const hasExplicitBaseRef = rawBaseRef !== undefined && rawBaseRef !== null && rawBaseRef !== ''
    if (REVIEW_ROLES.has(effectiveRole) && hasExplicitBaseRef && !isSafeSingleGitRef(rawBaseRef)) {
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: 'INVALID_ARGS', reasonClass: 'invalid_base_ref', runner: directRunner })
      return makeToolError('delegate_review 的 baseRef 必须是合法且安全的 git ref（不能以 "-" 开头或含非法字符）', 'INVALID_ARGS')
    }

    // Pure todoId shape validation stays ahead of any todo storage read.
    const todoIdResolution = normalizeTodoId(args?.todoId)
    if (!todoIdResolution.ok) {
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: 'INVALID_ARGS', reasonClass: 'invalid_todo_id', runner: directRunner })
      return makeToolError(todoIdResolution.reason, 'INVALID_ARGS')
    }
    const explicitTodoId = todoIdResolution.todoId
    // B2/G1/G2/G3 dispatch gates and dev writeSet inheritance share ONE todo
    // read: only an explicit todoId or a todoId-required role triggers it
    // (other roles without todoId do zero reads); storage failures fail closed.
    const needsTodoRead = explicitTodoId !== null || TODO_ID_REQUIRED_ROLES.has(effectiveRole)
    let effectiveArgs = args
    let todoRecord = null
    if (needsTodoRead) {
      try {
        todoRecord = (await getStore().getTodoList(parentSessionId)) ?? null
      } catch (error) {
        recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: 'STORAGE_ERROR', runner: directRunner })
        return makeToolError(
          `读取任务清单失败：${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
      if (explicitTodoId !== null) {
        const todoItem = Array.isArray(todoRecord?.items)
          ? todoRecord.items.find(item => item.id === explicitTodoId)
          : null
        if (
          effectiveRole === 'dev'
          && (args?.writeSet === undefined || args?.writeSet === null)
          && Array.isArray(todoItem?.writeSet)
          && todoItem.writeSet.length > 0
        ) {
          effectiveArgs = { ...args, writeSet: todoItem.writeSet }
        }
      }
    }

    if (roleCfg.provider === 'agy') {
      const agySpecError = precheckAgySpecRef(agent, effectiveRole, effectiveArgs)
      if (agySpecError) {
        recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: failureCodeOf(agySpecError) || 'INVALID_ARGS', runner: 'agy' })
        return agySpecError
      }
    }

    // B1/B2/G1/G2/G3 gate: strictly before snapshots, shard-slot reservation and
    // any provider start. The already-read `todoRecord` is reused (single read).
    if (needsTodoRead) {
      const gate = await todoManager.checkDispatchGates(parentSessionId, explicitTodoId, effectiveRole, { todoRecord })
      if (!gate.ok) {
        recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: gate.code || 'TODO_GATE_BLOCKED', runner: directRunner })
        return makeToolError(gate.reason, gate.code)
      }
    }

    const incomingDevScope = resolveIncomingDevScope(agent, effectiveRole, effectiveArgs)

    // G4 designReview spec fingerprint context: rejects SENSITIVE_PATH/INVALID_ARGS
    // before snapshots and slots; a missing spec file never blocks designReview.
    const { specContext, error: designReviewSpecError } = resolveDesignReviewSpecContext(agent, effectiveRole, effectiveArgs)
    if (designReviewSpecError) {
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: failureCodeOf(designReviewSpecError) || 'INVALID_ARGS', runner: directRunner })
      return designReviewSpecError
    }

    // Adapted lazily: snapshots run only after the provider-specific boundary
    // prechecks pass (agy specRef above, routed candidates inside
    // dispatchRoutedRole) and at most once per dispatch (shared across candidates).
    let snapshots = null
    const captureSnapshots = async () => {
      if (snapshots !== null) return snapshots
      if (effectiveRole === 'dev') {
        let preDevSnapshot = null
        const scope = resolveDelegationScope(agent, effectiveRole, effectiveArgs)
        if (scope.ok) {
          try { preDevSnapshot = await snapshotFn(scope.cwd) } catch { preDevSnapshot = null }
        }
        snapshots = { err: null, preDevSnapshot, reviewDiff: null }
        return snapshots
      }
      if (REVIEW_ROLES.has(effectiveRole)) {
        let reviewDiff = null
        if (effectiveRole !== 'designReview' || hasExplicitBaseRef) {
          const scope = resolveDelegationScope(agent, effectiveRole, args)
          if (scope.ok) {
            const prevSnap = effectiveRole === 'review' ? latestPreDevSnapshots.get(parentSessionId) : null
            const baseRef = hasExplicitBaseRef ? rawBaseRef.trim() : (prevSnap?.ref ?? 'HEAD')
            const baseSource = hasExplicitBaseRef ? 'explicit' : (prevSnap?.ref ? 'preDevSnapshot' : 'HEAD')
            try {
              reviewDiff = await reviewDiffFn(scope.cwd, {
                baseRef,
                baseSource,
                fallbackToHead: !hasExplicitBaseRef,
                now,
              })
            } catch {
              reviewDiff = null
            }
            if (hasExplicitBaseRef && (!reviewDiff || reviewDiff.unavailable === true)) {
              snapshots = {
                err: makeToolError(
                  reviewDiff?.reason ?? `delegate_review 指定的 baseRef "${baseRef}" 无法在当前仓库解析`,
                  reviewDiff?.code ?? 'BASE_REF_UNRESOLVED',
                ),
              }
              return snapshots
            }
            if (reviewDiff?.unavailable === true) reviewDiff = null
          }
        }
        snapshots = { err: null, preDevSnapshot: null, reviewDiff }
        return snapshots
      }
      snapshots = { err: null, preDevSnapshot: null, reviewDiff: null }
      return snapshots
    }

    if (roleCfg.provider === 'auto') {
      return dispatchRoutedRole(agent, effectiveRole, roleCfg, effectiveArgs, signal, parentSessionId, maxActiveShards, incomingDevScope, captureSnapshots, specContext)
    }

    // G4 dev approval gate: after the direct agy `precheckAgySpecRef` above and
    // strictly before snapshots / shard-slot reservation.
    const specApprovalError = await precheckSpecApproval(agent, effectiveRole, effectiveArgs, parentSessionId)
    if (specApprovalError) {
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: failureCodeOf(specApprovalError) || 'SPEC_NOT_APPROVED', runner: directRunner })
      return specApprovalError
    }

    const captured = await captureSnapshots()
    if (captured.err) {
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: failureCodeOf(captured.err) || 'SNAPSHOT_ERROR', runner: directRunner })
      return captured.err
    }
    const { preDevSnapshot, reviewDiff } = captured

    const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards, incomingDevScope)
    if (slotError) {
      recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: failureCodeOf(slotError) || 'CONCURRENCY_LIMIT_REACHED', runner: directRunner })
      return slotError
    }
    let devWindow = null
    try {
      const built = await buildDispatchExtra({
        binding: roleCfg,
        agent,
        role: effectiveRole,
        args: effectiveArgs,
        parentSessionId,
        preDevSnapshot,
        reviewDiff,
        specContext,
      })
      devWindow = built.devWindow
      const result = await dispatchWithBinding(agent, effectiveRole, roleCfg, effectiveArgs, signal, releasePending, built.extra)
      reconcileDevWindow(parentSessionId, devWindow, result)
      devWindow = null
      if (result?.isError) {
        recordDispatchRejected({ sessionId: parentSessionId, role: effectiveRole, stage: reviewStage, code: failureCodeOf(result) || 'DELEGATION_ERROR', runner: directRunner })
      } else {
        recordDispatchSuccess({
          sessionId: parentSessionId,
          result,
          role: effectiveRole,
          provider: roleCfg.provider,
          model: roleCfg.model,
          trigger: 'delegation',
          preDevSnapshot,
        })
        if (typeof effectiveArgs?.todoId === 'string' && effectiveArgs.todoId.trim() !== '') {
          try { await todoManager.markInProgressIfPending(parentSessionId, effectiveArgs.todoId) } catch { /* best-effort */ }
        }
      }
      return result
    } catch (error) {
      releaseDevWindow(parentSessionId, devWindow)
      throw error
    } finally {
      releasePending?.()
    }
  }

  /**
   * Follow-up round on a settled agy run. A continuation is a real in-flight
   * shard (fresh process, fresh deadline), so it takes one slot from the same
   * `workflow.maxActiveShards` cap as a dispatch and releases it as soon as the
   * new handle is registered (`onHandleRegistered`), or on any early failure.
   */
  const handleAgyContinue = async (agent, args) => {
    let maxActiveShards
    try {
      maxActiveShards = resolveMaxActiveShards()
    } catch (error) {
      return makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_CONFIG')
    }
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    if (typeof parentSessionId !== 'string' || parentSessionId.trim().length === 0) {
      return makeToolError('Cannot continue an agy run without a valid parentSessionId', 'MISSING_PARENT_SESSION')
    }
    // Reject malformed args before taking a slot: at the concurrency cap an
    // empty prompt must report INVALID_ARGS, not CONCURRENCY_LIMIT_REACHED.
    const argsError = agy.validateContinueArgs(args)
    if (argsError !== null) return argsError
    const continueMeta = agy.getContinueMeta?.(parentSessionId, args?.runId) ?? null
    const incomingDevScope = continueMeta?.role === 'dev' && typeof continueMeta.cwd === 'string' && continueMeta.cwd.length > 0
      ? { writeSet: continueMeta.writeSet ?? null, cwd: continueMeta.cwd }
      : null
    const { slotError, releasePending } = await reserveShardSlot(parentSessionId, maxActiveShards, incomingDevScope)
    if (slotError) return slotError
    let devWindow = null
    try {
      // G3/G4 follow-up context: a dev continuation captures a fresh per-turn
      // baseline (the previous round's baseline is stale), a designReview
      // continuation recomputes the current on-disk sha256. Both ride the
      // internal `extra` (4th arg) into the new agy handle.
      const extra = {}
      if (continueMeta?.role === 'dev' && typeof continueMeta.cwd === 'string' && continueMeta.cwd.length > 0) {
        if (Array.isArray(continueMeta.writeSet) && continueMeta.writeSet.length > 0) {
          const baseline = await captureWriteSetBaseline(continueMeta.cwd, {
            warn: message => ctx.logger?.warn?.(`easydev role-delegation: ${message}`),
          })
          devWindow = registerDevWindow(parentSessionId, {
            id: `pending-dev-${++pendingDevWindowSeq}`,
            cwd: continueMeta.cwd,
            repoRoot: baseline?.repoRoot ?? null,
            writeSet: continueMeta.writeSet,
          })
          extra.writeSetBaseline = baseline
        } else {
          devWindow = registerDevWindow(parentSessionId, {
            id: `pending-dev-${++pendingDevWindowSeq}`,
            cwd: continueMeta.cwd,
            repoRoot: await resolveGitRepoRoot(continueMeta.cwd),
          })
        }
      }
      if (continueMeta?.role === 'designReview' && continueMeta.specContext) {
        const specContext = continueMeta.specContext
        const hashed = hashSpecFile(specContext.targetReal)
        extra.specContext = { ...specContext, sha256: hashed.ok ? hashed.sha256 : null }
      }
      const result = await agy.continue(agent, args, releasePending, Object.keys(extra).length > 0 ? extra : null)
      reconcileDevWindow(parentSessionId, devWindow, result)
      devWindow = null
      recordDispatchSuccess({
        sessionId: parentSessionId,
        result,
        role: result?.value?.role ?? 'unknown',
        provider: 'agy',
        model: result?.value?.model ?? '',
        trigger: 'followup',
      })
      return result
    } catch (error) {
      releaseDevWindow(parentSessionId, devWindow)
      throw error
    } finally {
      releasePending?.()
    }
  }

  const handleGetConfig = () => {
    try {
      const config = getEasyDevService().getConfig()
      return makeJsonToolResult({
        roles: config.roles,
        workflow: config.workflow,
        models: config.models,
        routing: buildRoutingSummary(config, now()),
      })
    } catch (error) {
      return makeToolError(
        `Failed to read EasyDev config: ${error instanceof Error ? error.message : String(error)}`,
        'CONFIG_UNAVAILABLE',
      )
    }
  }

  const handleGitRead = async (agent, args) => {
    const scope = resolveDelegationScope(agent, 'review', { cwd: args?.cwd })
    if (!scope.ok) return makeToolError(scope.reason, scope.code)
    const res = await gitReadFn(scope.cwd, args)
    if (!res?.ok) return makeToolError(res?.reason ?? 'git read failed', res?.code ?? 'GIT_READ_FAILED')
    return makeJsonToolResult(res)
  }

  const handleMeasure = async (agent, args) => {
    const scope = resolveDelegationScope(agent, 'scout', { cwd: args?.cwd })
    if (!scope.ok) return makeToolError(scope.reason, scope.code)
    const res = executeMeasure(scope.cwd, args)
    if (!res?.ok) return makeToolError(res?.reason ?? 'measure failed', res?.code ?? 'MEASURE_FAILED')
    return makeJsonToolResult(res)
  }

  /**
   * Pre-reserve a shard slot and check dev writeSet conflicts before DSH's
   * native `send_message` cold-resumes a settled subagent. Already-active
   * subagents pass through without taking a second slot.
   */
  const reserveDshSendMessage = async (agent, agentRef) => {
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    if (typeof parentSessionId !== 'string' || parentSessionId.trim().length === 0) {
      return { slotError: null, releasePending: null }
    }
    const target = await dsh.resolveSubagentForSendMessage(parentSessionId, agentRef)
    if (!target.matched || target.active) {
      return { slotError: null, releasePending: null }
    }
    let maxActiveShards
    try {
      maxActiveShards = resolveMaxActiveShards()
    } catch (error) {
      return {
        slotError: makeToolError(error instanceof Error ? error.message : String(error), 'INVALID_CONFIG'),
        releasePending: null,
      }
    }
    const fallbackCwd = agent?.session?.header?.cwd ?? null
    const targetCwd = target.cwd ?? (typeof fallbackCwd === 'string' && fallbackCwd.length > 0 ? fallbackCwd : null)
    const incomingDevScope = target.role === 'dev' && targetCwd
      ? { writeSet: target.writeSet ?? null, cwd: targetCwd }
      : null
    const slot = await reserveShardSlot(parentSessionId, maxActiveShards, incomingDevScope)
    if (slot.slotError) return slot
    // Recovery accounting only applies to a settled recoverable failure
    // (`empty_reply` / `provider_transient` / `host_error`, sharing the
    // persisted `emptyReplyRecoveries` counter with per-kind cap: 2 for
    // `provider_transient`, 1 for `empty_reply`/`host_error`); the count is
    // persisted by `recordDshEmptyReplyRecovery` once the host accepts.
    const recoveryTarget = target.status === 'failed'
      && RECOVERABLE_DSH_FAILURE_KINDS.includes(target.failureKind)
      ? {
          childId: target.childId,
          parentSessionId,
          role: target.role,
          name: target.name,
          provider: target.provider,
          model: target.model,
          failureKind: target.failureKind,
          retryAfterMs: target.retryAfterMs ?? null,
          nextCount: (target.emptyReplyRecoveries ?? 0) + 1,
        }
      : null
    return recoveryTarget ? { ...slot, recoveryTarget } : slot
  }

  /**
   * Persist one consumed recovery round after the host accepted `send_message`:
   * drop the unread `[easydev_recovery]` notice for that child, atomically bump
   * `emptyReplyRecoveries` (shared counter across `empty_reply`,
   * `provider_transient` and `host_error` with per-kind caps 1/2/1), and audit
   * the recovery dispatch. Never called when a reservation was refused or the
   * host rejected the call.
   */
  const recordDshEmptyReplyRecovery = async ({ childId, parentSessionId, role, provider, model, nextCount }) => {
    dsh.clearPendingEmptyReplyNotice(childId)
    try {
      await getStore().mutateSubagent(childId, existing => {
        if (!existing || existing.status === 'completed' || existing.status === 'aborted') return { write: false }
        const record = { ...existing, emptyReplyRecoveries: Math.max(existing.emptyReplyRecoveries ?? 0, nextCount) }
        return { write: true, record, result: record }
      })
    } catch (error) {
      ctx.logger?.warn?.(`easydev role-delegation: failed to persist empty-reply recovery count for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    getAuditLog()?.recordDispatch?.({
      sessionId: parentSessionId,
      dispatchId: childId,
      trigger: 'recovery',
      role,
      provider: provider || 'unknown',
      model: model || '',
    })
  }

  const checkMissedParallelReady = async (parentSessionId, cwd = '') => {
    const [activeDshDevs, activeAgyDevs] = await Promise.all([
      typeof dsh.listActiveDevShards === 'function' ? dsh.listActiveDevShards(parentSessionId) : [],
      typeof agy.listActiveDevShards === 'function' ? Promise.resolve(agy.listActiveDevShards(parentSessionId)) : [],
    ])
    const activeDevShards = [
      ...(Array.isArray(activeDshDevs) ? activeDshDevs : []),
      ...(Array.isArray(activeAgyDevs) ? activeAgyDevs : []),
    ]
    return todoManager.getMissedParallelReady(parentSessionId, { activeDevShards, cwd })
  }

  return {
    get activeHandles() { return getHandles() },
    routeBreaker,
    onAgentCreated: dsh.onAgentCreated,
    onSubagentStart: dsh.onSubagentStart,
    onSubagentEnd: dsh.onSubagentEnd,
    reserveDshSendMessage,
    recordDshEmptyReplyRecovery,
    hasPendingDshEmptyReplyNotices: parentSessionId => dsh.hasPendingEmptyReplyNotices(parentSessionId),
    drainDshEmptyReplyNoticeText: parentSessionId => dsh.drainEmptyReplyNoticeText(parentSessionId),
    hasPendingWriteSetNotices: parentSessionId => dsh.hasPendingWriteSetNotices(parentSessionId),
    drainWriteSetNoticeText: parentSessionId => dsh.drainWriteSetNoticeText(parentSessionId),
    hasPendingDesignOutputNotices: parentSessionId => dsh.hasPendingDesignOutputNotices(parentSessionId),
    drainDesignOutputNoticeText: parentSessionId => dsh.drainDesignOutputNoticeText(parentSessionId),
    listDshEmptyReplyRows: parentSessionId => dsh.listEmptyReplyFailedRows(parentSessionId),
    activeDshSummaries: parentSessionId => dsh.activeSummaries(parentSessionId),
    checkMissedParallelReady,
    getAuditLog,
    dispatchRole,
    handleGetConfig,
    handleGitRead,
    handleMeasure,
    handleTodo: todoManager.handleTodo,
    getTodoSnapshot: sessionId => todoManager.getSnapshot(sessionId),
    getTodoSyncReminder: sessionId => todoManager.getSyncReminder(sessionId),
    autoCompleteSettledTodos: sessionId => todoManager.autoCompleteSettled(sessionId),
    getStartingDshIds: () => dsh.getStartingChildIds(),
    getSettlingDshIds: () => dsh.getSettlingChildIds(),
    waitSettlingDsh: (parentSessionId, options) => dsh.waitSettlingForParent(parentSessionId, options),
    handleAgyWait: agy.wait,
    handleAgyCancel: agy.cancel,
    handleAgyContinue,
    resolveAgyTarget: (parentSessionId, agentRef) => agy.resolveTarget(parentSessionId, agentRef),
    listAgyAgentRows: parentSessionId => agy.listAgentRows(parentSessionId),
    hasAgyPendingOrActive: parentSessionId => agy.hasPendingOrActive(parentSessionId),
    activeAgySummaries: parentSessionId => agy.activeSummaries(parentSessionId),
    collectSettledAgyRuns: (parentSessionId, maxBytes) => agy.collectSettledRuns(parentSessionId, maxBytes),
    waitAnyAgy: options => agy.waitAny(options),
    countActiveDsh: parentSessionId => dsh.countActive(parentSessionId),
    consumeDshSettlement: parentSessionId => dsh.consumeDshSettlement(parentSessionId),
    waitDshSettlementSignal: options => dsh.waitDshSettlementSignal(options),
    recordDshSettlementDelivery: parentSessionId => dsh.recordDshSettlementDelivery(parentSessionId),
    listAgyRuns: parentSessionId => agy.listRuns(parentSessionId),
    cancelAgyRun: (parentSessionId, runId) => agy.cancelRun(parentSessionId, runId),
    abortAgyRuns: () => agy.abortAll(),
    dispose: () => dsh.dispose(),
  }
}

export function apply(ctx) {
  const delegation = createRoleDelegation(ctx)
  const tools = getService(ctx, 'tools')
  const disposers = []
  // Preset realm owns the agy runs and session todos; the root-realm `/easydev`
  // handler reads them through shared `lib/agy/index.js` and `lib/todo-feeds.js`.
  const disposeAgyFeed = registerAgyFeed({
    listRuns: sessionId => delegation.listAgyRuns(sessionId),
    cancelRun: (sessionId, runId) => delegation.cancelAgyRun(sessionId, runId),
  })
  const disposeTodoFeed = registerTodoFeed({
    getSnapshot: sessionId => delegation.getTodoSnapshot(sessionId),
  })

  // Reconcile non-terminal agy rows left by a previous Host process (best-effort).
  void Promise.resolve()
    .then(() => getService(ctx, 'easydevStateStore')?.abortStaleAgyRuns?.())
    .catch(error => ctx.logger?.warn?.(`easydev role-delegation: abortStaleAgyRuns failed: ${error instanceof Error ? error.message : String(error)}`))

  // Register `agent/created` listener (serial awaited before step 1)
  ctx.on('agent/created', async payload => delegation.onAgentCreated(payload))
  // Re-register handles & dev writeSet accounting on DSH cold-resume paths
  // (send_message / browser UI wake) and release idempotently on end.
  const disposeSubagentStart = ctx.on('subagent/start', async payload => delegation.onSubagentStart(payload))
  if (typeof disposeSubagentStart === 'function') disposers.push(disposeSubagentStart)
  const disposeSubagentEnd = ctx.on('subagent/end', async payload => delegation.onSubagentEnd(payload))
  if (typeof disposeSubagentEnd === 'function') disposers.push(disposeSubagentEnd)
  // Context-health telemetry: host `compaction/*` session events become bounded
  // `compaction` audit records (`plugin/lib/compaction-telemetry.js`).
  const disposeCompactionTelemetry = ctx.on('session/event', createCompactionTelemetry({
    getAuditLog: () => getService(ctx, 'easydevAuditLog'),
  }))
  if (typeof disposeCompactionTelemetry === 'function') disposers.push(disposeCompactionTelemetry)
  // Turn-end hard gate: when the model is about to end a turn while todo items
  // are still `awaiting_review`, inject one model-visible nudge through
  // `agent.inject` (host `agent/turn-stopping` is serial-awaited before the
  // loop re-checks its `nextStep` inbox, so the loop takes one more step).
  // At most one injection per session per turn; every failure is swallowed.
  const todoTurnGate = createTodoTurnGate({
    getSnapshot: sessionId => delegation.getTodoSnapshot(sessionId),
    getSyncReminder: sessionId => delegation.getTodoSyncReminder(sessionId),
    logger: ctx.logger,
    recordAudit: event => getService(ctx, 'easydevAuditLog')?.recordTodoGate?.(event),
  })
  const disposeTodoTurnGate = ctx.on('agent/turn-stopping', payload => todoTurnGate.onTurnStopping(payload))
  if (typeof disposeTodoTurnGate === 'function') disposers.push(disposeTodoTurnGate)

  // Bridge DSH's 4 native subagent control tools across both DSH and agy runs.
  // The execute half keeps `value` inside each host tool's strict output schema;
  // the post-execute half installs the rich agy payload as the model-facing content.
  const disposeUnifiedControl = ctx.on('tools/execute', createUnifiedControlMiddleware({ delegation }))
  if (typeof disposeUnifiedControl === 'function') disposers.push(disposeUnifiedControl)
  const disposeUnifiedControlContent = ctx.on('tools/post-execute', createUnifiedControlContentMiddleware({ delegation }))
  if (typeof disposeUnifiedControlContent === 'function') disposers.push(disposeUnifiedControlContent)

  // Register the 8 tools: 5 role delegation tools + easydev_get_config + easydev_git_read + easydev_todo
  if (tools && typeof tools.register === 'function') {
    for (const definition of buildDelegationTools(delegation)) {
      disposers.push(tools.register(definition))
    }
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('easydevRoleDelegation', delegation)
  } else {
    ctx.easydevRoleDelegation = delegation
  }

  ctx.effect?.(() => () => {
    try { delegation.dispose?.() } catch {}
    try { delegation.abortAgyRuns() } catch {}
    try { disposeAgyFeed() } catch {}
    try { disposeTodoFeed() } catch {}
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  })
}
