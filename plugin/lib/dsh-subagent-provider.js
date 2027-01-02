/**
 * DSH native subagent provider for role delegation
 * (`plugin/lib/dsh-subagent-provider.js`).
 *
 * Owns everything DSH-`subagents`-specific, symmetric to
 * `agy/subagent-provider.js` on the agy side:
 *  - `onAgentCreated`: the `subagent/descriptor` / stored-record truth table and
 *    its three-layer fail-closed lockdown;
 *  - `dispatch`: `subagents.startActivation` with `delivery: "parent"`, childId
 *    reservation before activation and reconciliation on a mismatched childId;
 *  - `countActive`: per parent-session active shard count (including the
 *    store-record reconciliation of untracked handles).
 *
 * The parent-session concurrency cap, dispatch locks and pending placeholders
 * belong to the router in `plugin/role-delegation.js`, not here.
 */
import { randomUUID } from 'node:crypto'
import { relative, resolve, sep } from 'node:path'
import { CONFIG_ROLES, EFFORTS } from '../config.js'
import { getService } from '../ctx-service.js'
import { cwdOf } from '../guard/path-guard.js'
import { checkCommand } from '../guard/command-guard.js'
import { classifySession } from './session-classifier.js'
import { dshRoleRulesHeader, reviewDiffBriefHeader, specRefBriefHeader } from './role-prompt.js'
import { isRecord, isStrictlyInside, resolveRealWithTail } from './shared.js'
import { captureWriteSetBaseline, resolveGitRepoRoot } from './git-snapshot.js'
import { DESIGN_HARD_CAP_BYTES, inspectDesignMarkdown, renderOversizedDesignDraft, verifyDesignManifestAnchors, writeDesignFileAtomically } from './design-output.js'
import {
  REVIEW_ROLES,
  ROLE_TOOL_ALLOWLISTS,
  buildDshAgentOptions,
  hashSpecFile,
  isPathInWriteSet,
  makeJsonToolResult,
  makeToolError,
  resolveDelegationScope,
  resolveWriteSetTargets,
  roleModelOf,
  roleSlugFor,
  roleToolLabel,
} from './delegation-boundary.js'

const WRITE_TOOLS = new Set(['write', 'edit'])

// Empty reply / PI_AI_ERROR, model-service/gateway `provider_transient` and the
// diagnostic-less `host_error` failures are the recoverable classes the control
// plane offers a bounded recovery for. All three share the single persisted
// `emptyReplyRecoveries` counter on each `subagent-*` record, while the cap
// depends on the current `failureKind`: `provider_transient` allows 2 rounds
// (`MAX_DSH_PROVIDER_TRANSIENT_RECOVERIES`), whereas `empty_reply` and
// `host_error` stay capped at 1 (`MAX_DSH_EMPTY_REPLY_RECOVERIES`).
export const MAX_DSH_EMPTY_REPLY_RECOVERIES = 1
export const MAX_DSH_PROVIDER_TRANSIENT_RECOVERIES = 2
export function maxRecoveriesForFailureKind(failureKind) {
  return failureKind === 'provider_transient'
    ? MAX_DSH_PROVIDER_TRANSIENT_RECOVERIES
    : MAX_DSH_EMPTY_REPLY_RECOVERIES
}
export const RECOVERABLE_DSH_FAILURE_KINDS = Object.freeze(['empty_reply', 'provider_transient', 'host_error'])
const EMPTY_REPLY_ERROR_CODES = new Set(['PI_AI_ERROR', 'EMPTY_REPLY'])
// Shared by the message -> errorCode derivation and the `failureKind`
// classification below so both always agree on what an empty reply looks like.
const EMPTY_REPLY_MESSAGE_RE = /pi_ai_error|an empty reply|empty reply/iu
// `provider_transient`: gateway 5xx (Cloudflare 520-526 included: 500/502/503/504
// + 520-526, never 501/505), timeouts and transport drops. 4xx (401/403/400/404
// and even 429) deliberately stay out of the recovery class — except the Open
// Design relay error below.
const PROVIDER_TRANSIENT_ERROR_CODES = new Set(['server', 'timeout', 'transport', 'stream_closed'])
const PROVIDER_TRANSIENT_STATUS_RE = /^5(?:0[0234]|2[0-6])$/u
const PROVIDER_TRANSIENT_MESSAGE_RE = /^(?:5(?:0[0234]|2[0-6]))\b|\bHTTP\s*5(?:0[0234]|2[0-6])\b/iu
// Open Design's amr-link wraps relay/upstream failures as HTTP 400 with
// `[code=upstream_error]`: a server-side transient, never a request-shape error.
const UPSTREAM_RELAY_ERROR_RE = /\[code=upstream_error\]/iu
// The DSH Host's `activation.result` resolves to `{ output, stopReason,
// diagnostic? }` (`captureLocalResult` in the Host app bundle), not the older
// `errorCode`/`errorMessage`/`status` fields. Failed turns carry the fixed
// template `Subagent failure (code: <CODE>[; HTTP status: <NNN>])` in
// `diagnostic` (e.g. `Subagent failure (code: SERVER; HTTP status: 521)`), while
// a user abort carries `The user stopped this subagent.` (never matches).
const DSH_DIAGNOSTIC_FAILURE_RE = /^Subagent failure \(code: ([^;()]+?)(?:; HTTP status: (\d{3}))?\)$/u
const DSH_DIAGNOSTIC_HTTP_STATUS_RE = /\bHTTP status:?\s*(5\d{2})\b/iu
// `errorCode` is the only free-form token echoed into the recovery notice, so
// it is whitelisted here; the raw `errorMessage` never reaches the model.
const SAFE_RECOVERY_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/u
// User cancels and turn/step limits are never recoverable provider failures.
const NON_RECOVERABLE_DSH_STOP_REASONS = new Set(['aborted', 'interrupted', 'canceled', 'cancelled', 'user', 'max_turns', 'max_tokens'])
// shortcut: 100 parent sessions x 20 notices, in-memory only; move to a
// store-backed outbox only if one host process ever hosts more parents.
const MAX_PENDING_RECOVERY_SESSIONS = 100
const MAX_PENDING_RECOVERY_PER_SESSION = 20
const DSH_DELIVERY_CREDIT_TTL_MS = 60_000
const MAX_DSH_DELIVERY_CREDITS_PER_SESSION = 8

function normalizeStoredWriteSet(raw) {
  if (raw === undefined || raw === null) return { ok: true, paths: null }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: 'invalid stored writeSet shape (expected non-empty array or null)' }
  }
  const paths = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return { ok: false, reason: 'invalid stored writeSet entry' }
    }
    paths.push(item.trim())
  }
  return { ok: true, paths }
}

function formatWriteSetDenyReason(attempted, writeSet) {
  return `writeSet 硬拦截：禁止写入白名单外路径（${attempted}）。`
    + `允许写入的路径（目录条目覆盖其下全部文件）：${writeSet.join(', ')}。`
    + '严禁使用 bash（如 sed -i、重定向或脚本）绕过写入；若确需越界改动，请立即停写并在终态汇报给主代理。'
}

// Structured error codes only: UPPER_SNAKE_CASE codes or well-known errno
// values. Bare uppercase words (HTTP / API / LLM / EOF) must never be taken
// for an error code, or the todo badge would show a meaningless abbreviation.
const SNAKE_ERROR_CODE_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/u
const ERRNO_ERROR_CODE_RE = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b/u

// The reviewer's final text arrives either in `activation.result.output` or in
// `subagent/end.lastAssistantMessage`; both are content-block arrays.
function extractDshAssistantText(payload, source) {
  const blocks = source === 'subagent/end' ? payload?.lastAssistantMessage : payload?.output
  if (!Array.isArray(blocks)) return null
  const texts = blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
  return texts.length === 0 ? null : texts.join('\n')
}

function extractDshFailureDetail(payload, rejectedError = null) {
  const rawStop = typeof payload?.stopReason === 'string' && payload.stopReason.trim() !== ''
    ? payload.stopReason.trim()
    : undefined
  const diagnostic = typeof payload?.diagnostic === 'string' ? payload.diagnostic.trim() : ''
  const diagnosticMatch = diagnostic === '' ? null : DSH_DIAGNOSTIC_FAILURE_RE.exec(diagnostic)
  const codeCandidates = [
    payload?.errorCode,
    payload?.error?.code,
    payload?.error?.info?.code,
    payload?.code,
    rejectedError?.code,
    rejectedError?.info?.code,
  ]
  let errorCode = null
  for (const candidate of codeCandidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '' && candidate.trim().toLowerCase() !== 'error') {
      errorCode = candidate.trim()
      break
    }
  }
  if (errorCode === null && diagnosticMatch) errorCode = diagnosticMatch[1].trim()
  const msgCandidates = [
    payload?.errorMessage,
    payload?.error?.message,
    payload?.message,
    typeof payload?.error === 'string' ? payload.error : null,
    rejectedError instanceof Error ? rejectedError.message : (typeof rejectedError === 'string' ? rejectedError : null),
  ]
  let errorMessage = ''
  for (const candidate of msgCandidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      errorMessage = candidate.trim()
      break
    }
  }
  if (errorMessage === '' && diagnostic !== '') errorMessage = diagnostic
  if (!errorCode && errorMessage) {
    const emptyReply = EMPTY_REPLY_MESSAGE_RE.exec(errorMessage)
    if (emptyReply) {
      errorCode = emptyReply[0].toLowerCase() === 'pi_ai_error' ? 'PI_AI_ERROR' : 'EMPTY_REPLY'
    } else {
      const matched = SNAKE_ERROR_CODE_RE.exec(errorMessage) ?? ERRNO_ERROR_CODE_RE.exec(errorMessage)
      if (matched && matched[1]) errorCode = matched[1]
    }
  }
  // Single trust boundary: `failureKind` is normalized here once and every
  // downstream module trusts it verbatim. `retryAfterMs` / `httpStatus` are
  // persistence and backoff helpers of the same normalization.
  const stopLower = rawStop === undefined ? '' : rawStop.toLowerCase()
  const isEmptyReply = (errorCode !== null && EMPTY_REPLY_ERROR_CODES.has(errorCode))
    || (errorMessage !== '' && EMPTY_REPLY_MESSAGE_RE.test(errorMessage))
  const rawRetryAfter = payload?.providerRetryAfterMs ?? payload?.error?.providerRetryAfterMs
  const retryAfterMs = typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
    ? rawRetryAfter
    : null
  const rawStatus = payload?.status ?? payload?.error?.status ?? payload?.error?.info?.status
  let httpStatus = Number.isInteger(rawStatus) ? rawStatus : null
  if (httpStatus === null && diagnosticMatch && diagnosticMatch[2] !== undefined) {
    httpStatus = Number(diagnosticMatch[2])
  }
  if (httpStatus === null && errorMessage !== '') {
    const matched = /^(5\d{2})\b/u.exec(errorMessage)
      ?? /\bHTTP\s*(5\d{2})\b/iu.exec(errorMessage)
      ?? DSH_DIAGNOSTIC_HTTP_STATUS_RE.exec(errorMessage)
    if (matched) httpStatus = Number(matched[1])
  }
  const isProviderTransient = (errorCode !== null && PROVIDER_TRANSIENT_ERROR_CODES.has(errorCode.toLowerCase()))
    || (httpStatus !== null && PROVIDER_TRANSIENT_STATUS_RE.test(String(httpStatus)))
    || (errorMessage !== '' && PROVIDER_TRANSIENT_MESSAGE_RE.test(errorMessage))
    || (errorMessage !== '' && UPSTREAM_RELAY_ERROR_RE.test(errorMessage))
  // `host_error`: the Host reported an error stop with no parsable diagnostic
  // at all (no code, no message, no HTTP status). Every classified failure
  // above wins, so existing conclusions are unchanged.
  const isHostError = rawStop === 'error'
    && errorCode === null
    && errorMessage === ''
    && httpStatus === null
  const failureKind = rawStop === 'completed' || NON_RECOVERABLE_DSH_STOP_REASONS.has(stopLower)
    ? null
    : (isEmptyReply
      ? 'empty_reply'
      : (isProviderTransient ? 'provider_transient' : (isHostError ? 'host_error' : null)))
  return { stopReason: rawStop, errorCode, errorMessage, failureKind, retryAfterMs, httpStatus }
}

// Persisted only alongside a `provider_transient` failure: the backoff hint the
// later recovery `send_message` reads back from the record.
function transientRetryAfterField(detail) {
  return detail.failureKind === 'provider_transient' && detail.retryAfterMs !== null
    ? { retryAfterMs: detail.retryAfterMs }
    : {}
}

/**
 * Role-split control-plane guidance for one recoverable settlement
 * (`empty_reply` / `provider_transient` / `host_error`). Only normalized safe
 * fields (`name`, `role`, `errorCode`, `recoveryAttempts`, `failureKind`) may
 * appear here — the raw `errorMessage` is never echoed into the model content.
 */
function formatRecoveryNotice({ name, role, errorCode, recoveryAttempts, failureKind }) {
  const transient = failureKind === 'provider_transient'
  const hostError = failureKind === 'host_error'
  const label = hostError
    ? 'HOST_ERROR'
    : (typeof errorCode === 'string' && SAFE_RECOVERY_CODE_RE.test(errorCode)
      ? errorCode
      : (transient ? 'HTTP 5xx' : 'EMPTY_REPLY'))
  const target = hostError
    ? `DSH 子代理 ${name}（role=${role}）因宿主报告本轮出错但未提供可解析诊断（${label}）失败`
    : (transient
      ? `DSH 子代理 ${name}（role=${role}）因模型服务/网关暂时故障（${label}，如 52x/超时）失败`
      : `DSH 子代理 ${name}（role=${role}）因模型空回复（${label}）失败`)
  const cap = maxRecoveriesForFailureKind(failureKind)
  const budget = `${recoveryAttempts}/${cap}`
  if (recoveryAttempts >= cap) {
    // All failure kinds share the same stop guidance; only the target wording differs.
    const exhaustTarget = hostError
      ? `DSH 子代理 ${name}（role=${role}）以宿主无诊断错误结束（${label}）失败`
      : (transient
        ? `DSH 子代理 ${name}（role=${role}）因模型服务/网关故障（${label}）失败`
        : target)
    if (role === 'dev') {
      return `[easydev_recovery] ${exhaustTarget}，恢复预算 ${budget} 已耗尽：立即停续并禁止重派新分片；转主代理直接核对 git diff 与测试结果后按规程降级收尾，后续 delegate_review(stage:"dev") 照常执行。`
    }
    if (role === 'scout') {
      return `[easydev_recovery] ${exhaustTarget}，恢复预算 ${budget} 已耗尽：立即停续，禁止再次 send_message；可由主代理在只读范围核对或至多新起 1 次 scout 分片。`
    }
    if (role === 'research') {
      return `[easydev_recovery] ${exhaustTarget}，恢复预算 ${budget} 已耗尽：立即停续，禁止再次 send_message；至多再新起 1 次 delegate_research 分片，仍失败/无外网则暂停报用户，禁止主代理自行联网替代。`
    }
    return `[easydev_recovery] ${exhaustTarget}，恢复预算 ${budget} 已耗尽：立即停续，禁止再次 send_message；至多再新起 1 次同角色独立分片；该分片仍失败或无法派发则暂停并按 AGENTS.md §1 交用户决定，获授权自查须标「自查（非独立）」，禁止未授权由主代理直接替代。`
  }
  if (hostError) {
    return `[easydev_recovery] ${target}；恢复预算 ${budget}。先对同一子代理试 1 次 send_message(agent:"${name}", message:"上一轮因宿主报告出错但未提供可解析诊断中断，请基于已有上下文收敛输出并给出结论，勿重复已完成的检索。") 续做原任务；宿主拒绝续聊或续轮再失败则立即停续并按耗尽口径降级。`
  }
  if (transient) {
    const transientTail = recoveryAttempts + 1 >= cap
      ? '这是最后 1 次恢复机会，若宿主拒绝续聊或续轮再失败，立即停止续轮并按耗尽口径降级。'
      : '若续轮仍因瞬时故障失败，还可再试 1 次；若宿主拒绝续聊或预算耗尽则按耗尽口径降级。'
    return `[easydev_recovery] ${target}，恢复预算 ${budget}。不要立即重派新分片：对同一子代理执行 1 次 send_message(agent:"${name}", message:"上一轮因模型服务/网关暂时故障中断，请基于已有上下文继续完成原任务并输出结论，勿重复已完成的步骤。") 续做原任务（插件会在恢复 send_message 前自动短退避）；${transientTail}`
  }
  return role === 'dev'
    ? `[easydev_recovery] ${target}；恢复预算 ${budget}。禁止重派新分片：对同一子代理执行 1 次 send_message(agent:"${name}", message:"仅汇总已完成改动、验证结果与未竟事项，禁止再修改文件或重跑全套命令。") 催收汇总；若宿主拒绝续聊或续轮再次空回复，立即停续并转主代理核对工作区与测试结果，后续 delegate_review(stage:"dev") 照常执行。`
    : `[easydev_recovery] ${target}；恢复预算 ${budget}。已保留前序上下文：优先执行 1 次 send_message(agent:"${name}", message:"上一轮因模型空回复中断，请基于已有上下文直接继续完成原任务并输出结论，勿重复已完成的只读检索。") 继续完成原任务，勿直接拆片重派。`
}

/**
 * Model-facing `[easydev_writeset]` notice for one dev turn whose bash/execute
 * side effects escaped the shard's writeSet. Only already-redacted paths and
 * counts from `git-snapshot.auditWriteSetChanges` may appear here — sensitive
 * paths are counted, never named.
 */
function formatWriteSetViolationNotice({ name, role, violation }) {
  const visible = Array.isArray(violation.paths) ? violation.paths : []
  const hiddenText = violation.sensitiveCount > 0
    ? `其中 ${violation.sensitiveCount} 项敏感路径已隐匿（不列出文件名）。`
    : ''
  const pathText = visible.length > 0
    ? `越界路径（相对工作区）：${visible.join(', ')}${violation.truncated === true ? ' …（已截断）' : ''}。`
    : ''
  const headText = violation.headChanged === true ? '检测到 HEAD 变动（疑似违规提交）。' : ''
  return `[easydev_writeset] DSH 子代理 ${name}（role=${role}）在 writeSet 之外产生净变更（共 ${violation.totalCount} 项）。${hiddenText}${pathText}${headText}`
    + '已记录 writeSetViolation 并阻断自动流转：核对 git diff 并回滚/确认越界改动后，用 easydev_todo(op:"update", id, decision:"parent: <摘要>") 核销；未核销前阻断同 todoId 的标 done、delegate_review(stage:"dev") 与下游派发。'
}

function formatDesignOutputNotice({ name, result }) {
  const archiveSuffix = typeof result?.archivedTo === 'string' && result.archivedTo !== '' ? `（旧版已归档至 ${result.archivedTo}）` : ''
  if (result?.ok && (result.oversized === true || result.code === 'DESIGN_OUTPUT_OVERSIZED')) {
    const warnings = Array.isArray(result.warnings) ? result.warnings.filter(w => typeof w === 'string' && w.trim() !== '') : []
    const warnSuffix = warnings.length > 0 ? ` 告警：${warnings.join('；')}。` : ''
    return `[easydev_design_output] DSH 子代理 ${name}（role=design）产出超过硬上限，已保存为未冻结超限回收稿 ${result.outputPath}（${result.bytes} bytes，原始 ${result.rawBytes ?? result.bytes} bytes；DESIGN_OUTPUT_OVERSIZED）${archiveSuffix}。不得直接进设计审，请拆主题或压缩后重跑（须保留首行版本头）。${warnSuffix}`
  }
  if (result?.ok) {
    const warnings = Array.isArray(result.warnings) ? result.warnings.filter(w => typeof w === 'string' && w.trim() !== '') : []
    const warnSuffix = warnings.length > 0 ? ` 告警：${warnings.join('；')}。` : ''
    return `[easydev_design_output] DSH 子代理 ${name}（role=design）已自动写入 ${result.outputPath}（${result.bytes} bytes）${archiveSuffix}。${warnSuffix}`
  }
  return `[easydev_design_output] DSH 子代理 ${name}（role=design）未能写入 ${result?.outputPath ?? 'outputPath'}（${result?.code ?? 'WRITE_FAILED'}）：${result?.reason ?? '写入失败'}`
}

function parseBindingFromRecord(record) {
  if (!record || typeof record !== 'object') return { provider: '', model: '' }
  if (typeof record.provider === 'string' && record.provider.trim() !== '') {
    return { provider: record.provider.trim(), model: typeof record.model === 'string' ? record.model : '' }
  }
  const combined = typeof record.model === 'string' ? record.model.trim() : ''
  if (!combined || combined === 'inherit') return { provider: '', model: '' }
  const slash = combined.indexOf('/')
  if (slash > 0) {
    return { provider: combined.slice(0, slash), model: combined.slice(slash + 1) }
  }
  return { provider: '', model: combined }
}

// The only dispatch blocker this guard removes: the Host rejects an effort the
// model never declared (`UNSUPPORTED_REASONING_EFFORT`), which is not a failover
// class, so the candidate list was never even tried.
//
// Fallback heuristic for the "eco" naming convention: eco variants are
// capability-trimmed models whose catalog entry frequently declares no
// reasoning efforts at all. Only a standalone `eco` segment counts, so slugs
// like `economic-...` never match.
const ECO_VARIANT_MODEL_RE = /-eco(?:$|[-@/])/iu
function isEcoVariantModel(model) {
  return typeof model === 'string' && ECO_VARIANT_MODEL_RE.test(model)
}

/**
 * Single decision point for a dispatch's reasoning-effort degrade. Returns
 * `null` (keep the configured effort) or `{ effectiveConfig, degraded }`:
 *  1. `known === true` and the declared efforts do not contain the configured
 *     one — including the "declares no efforts at all" shape — -> degrade; the
 *     model's own `defaultEffort` wins when it is a legal effort AND the model
 *     declares it, otherwise the effort becomes `'inherit'` (omitted by
 *     `buildDshAgentOptions`, so the Host uses the adapter default).
 *  2. `known === false` (catalog unavailable/fallback) AND the model is an eco
 *     variant -> degrade the same way: the capability data is missing, and an
 *     eco slug is a known capability-trimmed variant.
 *  3. otherwise -> no degrade. A positive catalog signal always wins, and an
 *     unknown non-eco model is fail-open: never silently drop a configured effort.
 * The candidate list is never re-ordered and failover is never triggered here.
 */
async function resolveReasoningEffortDegrade(easydevService, roleCfg) {
  const requested = typeof roleCfg?.reasoningEffort === 'string' ? roleCfg.reasoningEffort : ''
  if (!requested || requested === 'inherit') return null
  let support = null
  if (typeof easydevService?.resolveDshReasoningSupport === 'function') {
    try {
      support = await easydevService.resolveDshReasoningSupport({ provider: roleCfg.provider, model: roleCfg.model })
    } catch {
      support = null // a failing capability lookup must never break the dispatch
    }
  }
  const efforts = Array.isArray(support?.efforts) ? support.efforts : []
  let reason = null
  if (support?.known === true) {
    if (efforts.includes(requested)) return null
    reason = efforts.length === 0 ? 'catalog_no_efforts' : 'catalog_missing_efforts'
  } else if (isEcoVariantModel(roleCfg.model)) {
    reason = 'eco_variant_fallback'
  } else {
    return null
  }
  const defaultEffort = typeof support?.defaultEffort === 'string' ? support.defaultEffort : ''
  // Only adopt the catalog's default when the model actually declares it too:
  // a self-contradictory entry (defaultEffort outside its own `efforts`) must
  // not dispatch a level the Host would reject.
  const effective = defaultEffort !== ''
    && defaultEffort !== requested
    && EFFORTS.includes(defaultEffort)
    && efforts.includes(defaultEffort)
    ? defaultEffort
    : 'inherit'
  const model = roleModelOf(roleCfg)
  const fallbackNote = effective === 'inherit' ? '省略档位、沿用适配器默认' : `默认档位 ${effective}`
  return {
    effectiveConfig: { ...roleCfg, reasoningEffort: effective },
    degraded: {
      requested,
      effective,
      reason,
      model,
      notice: `模型 ${model} 未声明推理档位 ${requested}，已按${fallbackNote}派发（未自动切候选）。`,
    },
  }
}

export function createDshSubagentProvider({ ctx, getStore, getHandles, getEasyDevService, presetId, now = () => Date.now(), onRunSettled = null, onDevDispatch = null, onDevSettled = null, onDesignReviewSettled = null, onTurnSettled = null, onTerminalPersisted = null }) {
  // Child session id -> parent session id, filled at dispatch time. Untracked
  // handles are reconciled against the store record on demand.
  const handleParents = new Map()
  // Child session id -> { id, writeSet: string[] | null, cwd }, cached at
  // dispatch/resume time for ALL active dev shards (writeSet: null = whole cwd).
  const handleDevShards = new Map()
  // Child session id -> agent alias name, for O(1) active send_message lookup.
  const handleNames = new Map()
  // Child session id -> { provider, model } retained across cold-resumes so
  // follow-up turns report the concrete binding to routeBreaker.
  const handleBindings = new Map()
  // Child session id -> { requestedReasoningEffort, effectiveReasoningEffort },
  // 派发期写入供本轮结算遥测，在结算、失败回滚或 dispose 时删除，冷续聊缺失时记 null。
  const turnEffortByChild = new Map()
  // Child session id -> active turn metadata, consumed synchronously on the
  // first settlement path (`activation.result` or `subagent/end`) so double
  // host signals never double-count in `routeBreaker`.
  const activeTurns = new Map()
  // Child session ids currently between `reserveSubagent` and `handlesMap.set`.
  // Always cleared in `finally` so early returns (e.g. CHILD_ID_MISMATCH) never leak.
  const startingChildIds = new Set()
  // Child session ids whose live handles were released at terminal settlement
  // while their async G3/G4 audit and `store.updateSubagentStatus` persistence
  // are still in flight. Kept symmetric with `startingChildIds` so read-time
  // todo snapshots never project `interrupted` during the persistence window
  // and `wait_agent` can await persistence before building reminders/notices.
  const settlingByChild = new Map()
  const trackSettling = (childId, parentSessionId, runWork) => {
    let entry = settlingByChild.get(childId)
    if (!entry) {
      entry = { parentSessionId: parentSessionId ?? null, promises: new Set() }
      settlingByChild.set(childId, entry)
    } else if (!entry.parentSessionId && parentSessionId) {
      entry.parentSessionId = parentSessionId
    }
    let pending
    pending = Promise.resolve()
      .then(runWork)
      .finally(() => {
        entry.promises.delete(pending)
        if (entry.promises.size === 0 && settlingByChild.get(childId) === entry) {
          settlingByChild.delete(childId)
        }
      })
    entry.promises.add(pending)
    return pending
  }
  const getSettlingChildIds = () => new Set(settlingByChild.keys())
  const waitSettlingForParent = async (parentSessionId, { timeoutMs = 2500 } = {}) => {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return
    const pending = []
    for (const entry of settlingByChild.values()) {
      if (entry.parentSessionId === null || entry.parentSessionId === parentSessionId) {
        for (const p of entry.promises) pending.push(p)
      }
    }
    if (pending.length === 0) return
    const all = Promise.allSettled(pending)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await all
      return
    }
    let timer = null
    try {
      await Promise.race([
        all,
        new Promise(resolve => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }
  // Parent session id -> FIFO of unread `[easydev_recovery]` notices, queued
  // once per recoverable (`empty_reply` / `provider_transient` / `host_error`)
  // settlement and drained by `wait_agent`. Bounded: a parent may stop waiting altogether.
  const pendingEmptyReplyNotices = new Map()
  // Parent session id -> FIFO of unread `[easydev_writeset]` notices, queued
  // once per dev settlement that produced an out-of-writeSet violation and
  // drained by `wait_agent` (same bounded pattern as the recovery notices).
  const pendingWriteSetNotices = new Map()
  // Parent session id -> FIFO of unread `[easydev_design_output]` notices.
  const pendingDesignOutputNotices = new Map()
  // Parent session id -> unconsumed persisted DSH terminal settlement count.
  const pendingDshSettlements = new Map()
  // Parent session id -> Set of settlement signal waiter callbacks `(aborted?) => boolean`.
  const dshSettleWaiters = new Map()
  // Parent session id -> { count, at } credits recorded when a pure DSH wait_agent
  // delivers a result before `notifyTerminalPersisted` fires.
  const dshDeliveryCredits = new Map()

  const hasPendingDshSettlement = parentSessionId => (
    typeof parentSessionId === 'string'
    && parentSessionId.length > 0
    && (pendingDshSettlements.get(parentSessionId) ?? 0) > 0
  )

  const consumeDshSettlement = parentSessionId => {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return false
    const count = pendingDshSettlements.get(parentSessionId) ?? 0
    if (count <= 0) return false
    if (count <= 1) pendingDshSettlements.delete(parentSessionId)
    else pendingDshSettlements.set(parentSessionId, count - 1)
    return true
  }

  const recordDshSettlementDelivery = parentSessionId => {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return
    const ts = now()
    const existing = dshDeliveryCredits.get(parentSessionId)
    if (existing) dshDeliveryCredits.delete(parentSessionId)
    if (existing && (ts - existing.at) <= DSH_DELIVERY_CREDIT_TTL_MS) {
      dshDeliveryCredits.set(parentSessionId, {
        count: Math.min(MAX_DSH_DELIVERY_CREDITS_PER_SESSION, existing.count + 1),
        at: ts,
      })
      return
    }
    if (dshDeliveryCredits.size >= MAX_PENDING_RECOVERY_SESSIONS) {
      const oldestKey = dshDeliveryCredits.keys().next().value
      if (oldestKey !== undefined) dshDeliveryCredits.delete(oldestKey)
    }
    dshDeliveryCredits.set(parentSessionId, { count: 1, at: ts })
  }

  const waitDshSettlementSignal = ({ parentSessionId, timeoutMs = 30_000, signal = null } = {}) => {
    if (hasPendingDshSettlement(parentSessionId)) {
      return Promise.resolve({ settled: true, timedOut: false, aborted: false })
    }
    if (signal?.aborted) {
      return Promise.resolve({ settled: false, timedOut: false, aborted: true })
    }
    return new Promise(resolve => {
      let done = false
      let timer = null
      let waiters = null

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
        if (waiters) {
          waiters.delete(onNotify)
          if (waiters.size === 0 && dshSettleWaiters.get(parentSessionId) === waiters) {
            dshSettleWaiters.delete(parentSessionId)
          }
          waiters = null
        }
      }

      const finish = outcome => {
        if (done) return
        done = true
        cleanup()
        resolve(outcome)
      }

      const onNotify = (aborted = false) => {
        if (done) return false
        if (aborted === true) {
          finish({ settled: false, timedOut: false, aborted: true })
          return true
        }
        if (hasPendingDshSettlement(parentSessionId)) {
          finish({ settled: true, timedOut: false, aborted: false })
          return true
        }
        return false
      }

      const onAbort = () => {
        finish({ settled: false, timedOut: false, aborted: true })
      }

      if (typeof parentSessionId === 'string' && parentSessionId.length > 0) {
        waiters = dshSettleWaiters.get(parentSessionId)
        if (!waiters) {
          waiters = new Set()
          dshSettleWaiters.set(parentSessionId, waiters)
        }
        waiters.add(onNotify)
      }

      timer = setTimeout(() => {
        finish({ settled: false, timedOut: true, aborted: false })
      }, timeoutMs)
      // Keep this timer ref'd: it is awaited via Promise.race in the mixed
      // wait_agent path, so unref'ing it lets an otherwise idle event loop drain
      // before the timeout fires (same regression class as probeBindingViaLlm).

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  const enqueueEmptyReplyNotice = (parentSessionId, notice) => {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return
    let queue = pendingEmptyReplyNotices.get(parentSessionId)
    if (!queue) {
      if (pendingEmptyReplyNotices.size >= MAX_PENDING_RECOVERY_SESSIONS) {
        const oldestKey = pendingEmptyReplyNotices.keys().next().value
        if (oldestKey !== undefined) pendingEmptyReplyNotices.delete(oldestKey)
      }
      queue = []
      pendingEmptyReplyNotices.set(parentSessionId, queue)
    }
    if (queue.length >= MAX_PENDING_RECOVERY_PER_SESSION) queue.shift()
    queue.push(notice)
  }

  const enqueueWriteSetNotice = (parentSessionId, notice) => {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return
    let queue = pendingWriteSetNotices.get(parentSessionId)
    if (!queue) {
      if (pendingWriteSetNotices.size >= MAX_PENDING_RECOVERY_SESSIONS) {
        const oldestKey = pendingWriteSetNotices.keys().next().value
        if (oldestKey !== undefined) pendingWriteSetNotices.delete(oldestKey)
      }
      queue = []
      pendingWriteSetNotices.set(parentSessionId, queue)
    }
    if (queue.length >= MAX_PENDING_RECOVERY_PER_SESSION) queue.shift()
    queue.push(notice)
  }

  const enqueueDesignOutputNotice = (parentSessionId, notice) => {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return
    let queue = pendingDesignOutputNotices.get(parentSessionId)
    if (!queue) {
      if (pendingDesignOutputNotices.size >= MAX_PENDING_RECOVERY_SESSIONS) {
        const oldestKey = pendingDesignOutputNotices.keys().next().value
        if (oldestKey !== undefined) pendingDesignOutputNotices.delete(oldestKey)
      }
      queue = []
      pendingDesignOutputNotices.set(parentSessionId, queue)
    }
    if (queue.length >= MAX_PENDING_RECOVERY_PER_SESSION) queue.shift()
    queue.push(notice)
  }

  /**
   * Notify the caller that a terminal run record is persisted (`await
   * updateSubagentStatus` already completed, including any `writeSetViolation`
   * patch). Best-effort: sync throws and async rejections must never affect
   * settlement or the caller's return value.
   */
  const notifyTerminalPersisted = ({ parentSessionId = null, childId, status }) => {
    if (typeof onTerminalPersisted === 'function') {
      try {
        const pending = onTerminalPersisted({ parentSessionId, childId, status })
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      } catch { /* best-effort */ }
    }
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return
    const credit = dshDeliveryCredits.get(parentSessionId)
    if (credit) {
      if ((now() - credit.at) <= DSH_DELIVERY_CREDIT_TTL_MS) {
        if (credit.count <= 1) dshDeliveryCredits.delete(parentSessionId)
        else dshDeliveryCredits.set(parentSessionId, { count: credit.count - 1, at: credit.at })
        return
      }
      dshDeliveryCredits.delete(parentSessionId)
    }
    const prev = pendingDshSettlements.get(parentSessionId) ?? 0
    if (prev > 0) {
      pendingDshSettlements.delete(parentSessionId)
    } else if (pendingDshSettlements.size >= MAX_PENDING_RECOVERY_SESSIONS) {
      const oldestKey = pendingDshSettlements.keys().next().value
      if (oldestKey !== undefined) pendingDshSettlements.delete(oldestKey)
    }
    pendingDshSettlements.set(parentSessionId, prev + 1)
    const waiters = dshSettleWaiters.get(parentSessionId)
    if (waiters && waiters.size > 0) {
      for (const wake of [...waiters]) {
        try {
          if (wake(false) === true) break
        } catch { /* best-effort */ }
      }
    }
  }

  const clearPendingEmptyReplyNotice = childId => {
    for (const [parentSessionId, queue] of pendingEmptyReplyNotices) {
      const index = queue.findIndex(notice => notice.childId === childId)
      if (index < 0) continue
      queue.splice(index, 1)
      if (queue.length === 0) pendingEmptyReplyNotices.delete(parentSessionId)
    }
  }

  /**
   * Single-consumption settlement of the active turn entry (shared by
   * `activation.result` and `subagent/end`, whichever arrives first; the entry
   * is removed so the other signal is a no-op). Runs the G3 dev writeSet audit,
   * the G4 designReview spec settlement and the `onTurnSettled` telemetry hook
   * *before* the caller persists the terminal status, and returns the audit
   * violation plus the turn sequence (or `null` when nothing was consumed).
   */
  const consumeTurnForSettlement = async (childId, source, { status, stopReason, errorCode, errorMessage, failureKind = null, retryAfterMs = null }, payload = null) => {
    const turn = activeTurns.get(childId)
    if (!turn) return null
    activeTurns.delete(childId)
    turnEffortByChild.delete(childId)
    const parentSessionId = handleParents.get(childId) ?? null
    if (status === 'failed') {
      const payloadKeys = payload && typeof payload === 'object' ? Object.keys(payload).sort().join(',') : typeof payload
      // An `Error` payload (`activation.result.reject`) has no enumerable own
      // keys, so summarize it by name/length only — never the raw message or stack.
      const payloadErrorName = payload instanceof Error ? payload.name : 'none'
      const payloadErrorMessageLength = payload instanceof Error ? payload.message.length : 0
      ctx.logger?.debug?.(
        `easydev role-delegation: dsh settlement probe childId=${childId} source=${source} status=${status} stopReason=${String(stopReason ?? '')} errorCode=${String(errorCode ?? '')} payloadErrorName=${payloadErrorName} payloadErrorMessageLength=${payloadErrorMessageLength} payloadKeys=[${payloadKeys}]`,
      )
      if (RECOVERABLE_DSH_FAILURE_KINDS.includes(failureKind)) {
        enqueueEmptyReplyNotice(parentSessionId, {
          childId,
          name: handleNames.get(childId) ?? childId,
          role: turn.role,
          errorCode,
          failureKind,
        })
      }
    }
    if (typeof onRunSettled === 'function') {
      try {
        onRunSettled({
          childId,
          source,
          provider: turn.provider,
          model: turn.model,
          role: turn.role,
          status,
          stopReason,
          errorCode,
          errorMessage,
          retryAfterMs,
        })
      } catch {}
    }
    let writeSetViolation = null
    if (turn.role === 'dev' && turn.devTracked === true && typeof onDevSettled === 'function') {
      try {
        writeSetViolation = (await onDevSettled({
          parentSessionId,
          id: childId,
          cwd: turn.cwd ?? null,
          writeSet: turn.writeSet ?? null,
          baseline: turn.writeSetBaseline ?? null,
          status,
        })) ?? null
      } catch (error) {
        ctx.logger?.warn?.(`easydev role-delegation: dev writeSet audit failed for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (writeSetViolation) {
        enqueueWriteSetNotice(parentSessionId, {
          name: handleNames.get(childId) ?? childId,
          role: turn.role,
          violation: writeSetViolation,
        })
      }
    }
    const assistantText = extractDshAssistantText(payload, source)
    const outputChars = typeof assistantText === 'string' ? assistantText.length : 0
    let ownsOutputPath = turn.ownsOutputPath === true
    let designOutputOutcome = null
    if (turn.role === 'design' && turn.outputTarget && status === 'completed') {
      if (typeof assistantText === 'string' && assistantText.trim() !== '') {
        const isContinuationOverwrite = turn.turnSeq > 1 && turn.ownsOutputPath === true
        const inspection = inspectDesignMarkdown(assistantText)
        const anchorCheck = verifyDesignManifestAnchors(turn.outputTarget.workspaceReal, { markdown: assistantText })
        for (const msg of [...anchorCheck.blocking, ...anchorCheck.warnings]) {
          if (!inspection.warnings.includes(msg)) inspection.warnings.push(msg)
        }
        if (isContinuationOverwrite && !inspection.hasVersionHeader) {
          designOutputOutcome = 'write_failed'
          enqueueDesignOutputNotice(parentSessionId, {
            name: handleNames.get(childId) ?? childId,
            result: {
              ok: false,
              outputPath: turn.outputTarget.outputPath,
              code: 'MISSING_VERSION_HEADER',
              reason: '续聊回复首行缺少「版本: vN｜冻结时间: …」，已拒绝覆盖既有设计稿；请要求设计者输出完整新版后再落盘。',
            },
          })
        } else if (inspection.oversized) {
          const draft = renderOversizedDesignDraft(assistantText, {
            bytes: inspection.bytes,
            hardCapBytes: DESIGN_HARD_CAP_BYTES,
            sectionBytes: inspection.sectionBytes,
          })
          const writeRes = writeDesignFileAtomically({
            workspaceReal: turn.outputTarget.workspaceReal,
            targetReal: turn.outputTarget.targetReal,
            outputPath: turn.outputTarget.outputPath,
            content: draft,
            allowOverwrite: isContinuationOverwrite,
            archiveExisting: turn.outputTarget.archiveExisting === true,
          })
          if (writeRes.ok) {
            ownsOutputPath = true
            designOutputOutcome = 'oversized_draft'
            enqueueDesignOutputNotice(parentSessionId, {
              name: handleNames.get(childId) ?? childId,
              result: {
                ...writeRes,
                oversized: true,
                code: 'DESIGN_OUTPUT_OVERSIZED',
                rawBytes: inspection.bytes,
                warnings: inspection.warnings,
              },
            })
          } else {
            designOutputOutcome = 'write_failed'
            enqueueDesignOutputNotice(parentSessionId, {
              name: handleNames.get(childId) ?? childId,
              result: { ok: false, outputPath: turn.outputTarget.outputPath, code: writeRes.code, reason: writeRes.reason },
            })
          }
        } else {
          const writeRes = writeDesignFileAtomically({
            workspaceReal: turn.outputTarget.workspaceReal,
            targetReal: turn.outputTarget.targetReal,
            outputPath: turn.outputTarget.outputPath,
            content: assistantText,
            allowOverwrite: isContinuationOverwrite,
            archiveExisting: turn.outputTarget.archiveExisting === true,
          })
          if (writeRes.ok) {
            ownsOutputPath = true
            designOutputOutcome = 'written'
            enqueueDesignOutputNotice(parentSessionId, {
              name: handleNames.get(childId) ?? childId,
              result: inspection.warnings.length > 0 ? { ...writeRes, warnings: inspection.warnings } : writeRes,
            })
          } else {
            designOutputOutcome = 'write_failed'
            enqueueDesignOutputNotice(parentSessionId, {
              name: handleNames.get(childId) ?? childId,
              result: { ok: false, outputPath: turn.outputTarget.outputPath, code: writeRes.code, reason: writeRes.reason },
            })
          }
        }
      } else {
        designOutputOutcome = 'empty'
        enqueueDesignOutputNotice(parentSessionId, {
          name: handleNames.get(childId) ?? childId,
          result: { ok: false, outputPath: turn.outputTarget.outputPath, code: 'DESIGN_OUTPUT_EMPTY', reason: '设计输出为空，已拒绝写入 outputPath。' },
        })
      }
    }
    let designVerdict = null
    let specApprovalOutcome = 'none'
    if (turn.role === 'designReview' && turn.specContext && typeof onDesignReviewSettled === 'function') {
      try {
        const settled = await onDesignReviewSettled({
          parentSessionId,
          childId,
          status,
          specContext: turn.specContext,
          assistantText,
        })
        if (settled && typeof settled === 'object') {
          designVerdict = settled.verdict ?? null
          specApprovalOutcome = settled.specApprovalOutcome ?? 'none'
        } else {
          designVerdict = settled ?? null
          specApprovalOutcome = designVerdict === 'approve' ? 'approved' : (designVerdict ? 'rejected' : 'none')
        }
      } catch (error) {
        designVerdict = null
        specApprovalOutcome = 'none'
        ctx.logger?.warn?.(`easydev role-delegation: designReview spec settlement failed for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Settlement telemetry runs after the G4 callback and before the caller
    // writes the terminal status, so polling the record never races the event.
    // Only normalized metadata leaves this function — never the raw payload.
    const turnMeta = {
      childId,
      parentSessionId,
      role: turn.role,
      provider: turn.provider,
      model: turn.model,
      status,
      stopReason,
      failureKind,
      turnSeq: turn.turnSeq,
      durationMs: Math.max(0, now() - turn.startedAt),
      toolCallCount: turn.toolCallCount,
      outputChars,
      specApprovalOutcome,
      ...(designOutputOutcome ? { designOutputOutcome } : {}),
      requestedReasoningEffort: turn.requestedReasoningEffort,
      effectiveReasoningEffort: turn.effectiveReasoningEffort,
      verdict: designVerdict,
    }
    try {
      await onTurnSettled?.(turnMeta)
    } catch {}
    return { writeSetViolation, turnSeq: turn.turnSeq, ...(ownsOutputPath ? { ownsOutputPath: true } : {}) }
  }
  // Per-agent disposer for the writeSet pre-execute guard so re-entrant
  // `agent/created` calls replace rather than stack duplicate hooks.
  const writeSetDisposers = new WeakMap()
  // Per-agent disposer for the `tools/execute` counter hook (own table, never
  // shared with `writeSetDisposers`).
  const executeDisposers = new WeakMap()

  /**
   * Fail-closed lockdown for an unverified or aborted subagent.
   */
  const lockDownSubagent = (agent, reason) => {
    let allowFailed = false
    let denyFailed = false
    let hookFailed = false
    const restrict = agent.ctx?.tools?.restrict
    const on = agent.ctx?.on
    try {
      if (typeof restrict !== 'function') throw new Error('tools.restrict is not available')
      restrict.call(agent.ctx.tools, { allow: [] })
    } catch (error) {
      allowFailed = true
      ctx.logger?.warn?.(`easydev role-delegation: lockdown layer 1 restrict({ allow: [] }) failed for subagent ${agent?.id}: ${error instanceof Error ? error.message : String(error)} (reason: ${reason})`)
      try {
        if (typeof restrict !== 'function') throw new Error('tools.restrict is not available')
        const visible = agent.ctx?.tools?.getAll?.(agent)?.map(t => t.name) ?? []
        if (visible.length > 0) restrict.call(agent.ctx.tools, { deny: visible })
      } catch (denyError) {
        denyFailed = true
        ctx.logger?.warn?.(`easydev role-delegation: lockdown layer 2 restrict({ deny }) failed for subagent ${agent?.id}: ${denyError instanceof Error ? denyError.message : String(denyError)} (reason: ${reason})`)
      }
    }
    try {
      if (typeof on !== 'function') throw new Error('ctx.on is not available')
      on.call(agent.ctx, 'tools/pre-execute', async () => ({
        kind: 'deny',
        reason: `easydev fail-closed: ${reason}`,
      }))
    } catch (error) {
      hookFailed = true
      ctx.logger?.warn?.(`easydev role-delegation: lockdown layer 3 tools/pre-execute hook failed for subagent ${agent?.id}: ${error instanceof Error ? error.message : String(error)} (reason: ${reason})`)
    }
    if (allowFailed && denyFailed && hookFailed) {
      ctx.logger?.warn?.(`easydev role-delegation: all three lockdown layers failed for subagent ${agent?.id} (reason: ${reason}); subagent may remain unlocked`)
    }
  }

  /**
   * Register the unified `tools/pre-execute` guard for every DSH `dev` subagent
   * (idempotent via `writeSetDisposers`): enforces G-Git read-only git rules on
   * `bash` regardless of `enableChecker`, and enforces `writeSet` on `write`/`edit`
   * whenever a non-null `writeSet` is present.
   */
  const attachDevPreExecuteGuard = (agent, childId, record, writeSet) => {
    const storedWriteSetCwd = typeof record.writeSetCwd === 'string' && record.writeSetCwd.trim().length > 0
      ? record.writeSetCwd.trim()
      : null
    if (typeof agent.ctx?.on !== 'function') {
      const reason = `cannot enforce dev pre-execute guard for dev subagent ${childId}: ctx.on is not available`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    const prevDisposer = writeSetDisposers.get(agent)
    if (typeof prevDisposer === 'function') {
      writeSetDisposers.delete(agent)
      try { prevDisposer() } catch {}
    }
    const warnedEscapedEntries = new Set()
    const warnEscapedEntry = entry => {
      if (warnedEscapedEntries.has(entry)) return
      warnedEscapedEntries.add(entry)
      ctx.logger?.warn?.(`easydev role-delegation: ignoring stored writeSet entry "${entry}" for subagent ${childId} because it escapes writeSet base cwd`)
    }
    let pinnedBaseCwdReal = null
    let pinnedAllowedReals = null
    if (writeSet !== null && storedWriteSetCwd) {
      let baseCwdResolved
      try {
        baseCwdResolved = resolveRealWithTail(storedWriteSetCwd)
      } catch {
        baseCwdResolved = undefined
      }
      if (typeof baseCwdResolved !== 'string' || baseCwdResolved === '') {
        const reason = `cannot resolve stored writeSetCwd for dev subagent ${childId}`
        lockDownSubagent(agent, reason)
        throw new Error(`easydev fail-closed: ${reason}`)
      }
      pinnedBaseCwdReal = baseCwdResolved
      pinnedAllowedReals = resolveWriteSetTargets(pinnedBaseCwdReal, writeSet, { onIgnored: warnEscapedEntry })
    }
    let disposer
    try {
      disposer = agent.ctx.on('tools/pre-execute', async (exec, next) => {
        if (exec?.name === 'bash') {
          const args = isRecord(exec?.arguments) ? exec.arguments : {}
          const cmd = typeof args.command === 'string' ? args.command : ''
          const execCwd = exec?.agent?.session?.header?.cwd
          const runtimeCwd = typeof execCwd === 'string' && execCwd.length > 0
            ? execCwd
            : (cwdOf({ agent }) ?? storedWriteSetCwd ?? record.cwd ?? process.cwd())
          const denied = checkCommand(cmd, { cwd: runtimeCwd, gitReadOnly: true })
          if (denied) return { kind: 'deny', reason: denied }
          return next()
        }
        if (writeSet === null || !WRITE_TOOLS.has(exec?.name)) return next()
        const args = isRecord(exec?.arguments) ? exec.arguments : {}
        const rawPath = args.file_path
        if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
          return {
            kind: 'deny',
            reason: formatWriteSetDenyReason('<missing file_path>', writeSet),
          }
        }
        try {
          const execCwd = exec?.agent?.session?.header?.cwd
          const runtimeCwd = typeof execCwd === 'string' && execCwd.length > 0 ? execCwd : cwdOf({ agent })
          const execCwdReal = resolveRealWithTail(runtimeCwd)
          const baseCwdReal = pinnedBaseCwdReal ?? execCwdReal
          const allowedReals = pinnedAllowedReals ?? resolveWriteSetTargets(baseCwdReal, writeSet, { onIgnored: warnEscapedEntry })
          const targetReal = resolveRealWithTail(rawPath.trim(), { baseDir: execCwdReal })
          if (!targetReal || !isStrictlyInside(baseCwdReal, targetReal, { allowSame: false })) {
            return { kind: 'deny', reason: formatWriteSetDenyReason(rawPath.trim(), writeSet) }
          }
          if (!isPathInWriteSet(allowedReals, targetReal)) {
            const relPosix = relative(baseCwdReal, targetReal).split(sep).join('/')
            return { kind: 'deny', reason: formatWriteSetDenyReason(relPosix, writeSet) }
          }
          return next()
        } catch {
          return { kind: 'deny', reason: formatWriteSetDenyReason(rawPath.trim(), writeSet) }
        }
      })
    } catch (error) {
      const reason = `failed to register dev pre-execute guard for dev subagent ${childId}: ${error instanceof Error ? error.message : String(error)}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (typeof disposer === 'function') {
      writeSetDisposers.set(agent, disposer)
      agent.ctx?.effect?.(() => () => {
        if (writeSetDisposers.get(agent) === disposer) {
          writeSetDisposers.delete(agent)
          try { disposer() } catch {}
        }
      })
    }
  }

  /**
   * Handle `agent/created` serially before step 1 using the single truth table.
   */
  const onAgentCreated = async ({ agent }) => {
    if (!agent || typeof agent !== 'object') return { action: 'ignore' }

    // Scope to easydev preset when host exposes agentPresets.composedPreset
    try {
      const presets = getService(ctx, 'agentPresets')
      if (presets && typeof presets.composedPreset === 'function' && agent.ctx) {
        const activePreset = presets.composedPreset(agent.ctx)
        if (activePreset && activePreset !== presetId) {
          return { action: 'ignore', reason: `different preset (${activePreset})` }
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`easydev role-delegation: composedPreset probe failed, continuing fail-closed: ${error instanceof Error ? error.message : String(error)}`)
    }

    let classification
    try {
      classification = classifySession(agent)
    } catch (error) {
      const reason = `session classification failed: ${error instanceof Error ? error.message : String(error)}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (classification.kind === 'main' || classification.kind === 'user_fork_root') {
      return { action: 'allow', kind: classification.kind }
    }

    if (classification.childIdMismatch) {
      const reason = `managed subagent descriptor childId (${classification.childId}) does not match session id (${agent?.session?.id ?? agent?.id})`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    const childId = classification.childId
    if (!childId) {
      const reason = 'managed subagent is missing childId in subagent/descriptor'
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    let record
    try {
      record = await getStore().getSubagent(childId)
    } catch (error) {
      const reason = `storage unavailable while verifying subagent ${childId}: ${error instanceof Error ? error.message : String(error)}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    if (!record) {
      const reason = `no role record found in storage for managed subagent ${childId}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    if (record.status === 'aborted') {
      const reason = `subagent ${childId} was aborted`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }

    // Valid managed subagent: require a known role and restrict tools to the
    // strict intersection of stored allowedTools (when present) and the static
    // role allowlist so tampered or empty records never widen privileges.
    if (typeof record.role !== 'string' || !Object.hasOwn(ROLE_TOOL_ALLOWLISTS, record.role)) {
      const reason = `subagent ${childId} has unknown or invalid role "${String(record.role)}"`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (record.allowedTools !== undefined && record.allowedTools !== null && !Array.isArray(record.allowedTools)) {
      const reason = `subagent ${childId} has invalid allowedTools shape`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    const roleAllow = ROLE_TOOL_ALLOWLISTS[record.role]
    const roleAllowSet = new Set(roleAllow)
    const allow = Array.isArray(record.allowedTools)
      ? record.allowedTools.filter(tool => typeof tool === 'string' && roleAllowSet.has(tool))
      : roleAllow

    try {
      agent.ctx.tools.restrict({ allow: [...allow] })
    } catch (error) {
      const offered = agent.ctx?.tools?.getAll?.(agent)?.map(t => t.name) ?? []
      const subset = allow.filter(tool => offered.includes(tool))
      if (subset.length === 0) {
        const reason = `failed to apply tools.restrict for role ${record.role}: ${error instanceof Error ? error.message : String(error)}`
        lockDownSubagent(agent, reason)
        throw new Error(`easydev fail-closed: ${reason}`)
      }
      try {
        agent.ctx.tools.restrict({ allow: subset })
      } catch (subsetError) {
        const reason = `failed to apply fallback tools.restrict for role ${record.role}: ${subsetError instanceof Error ? subsetError.message : String(subsetError)}`
        lockDownSubagent(agent, reason)
        throw new Error(`easydev fail-closed: ${reason}`)
      }
    }

    const writeSetCheck = normalizeStoredWriteSet(record.writeSet)
    if (!writeSetCheck.ok) {
      const reason = `subagent ${childId} has ${writeSetCheck.reason}`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (
      record.writeSetCwd !== undefined
      && record.writeSetCwd !== null
      && (typeof record.writeSetCwd !== 'string' || record.writeSetCwd.trim().length === 0)
    ) {
      const reason = `subagent ${childId} has invalid stored writeSetCwd`
      lockDownSubagent(agent, reason)
      throw new Error(`easydev fail-closed: ${reason}`)
    }
    if (record.role === 'dev') {
      attachDevPreExecuteGuard(agent, childId, record, writeSetCheck.paths)
    }

    // Best-effort settlement telemetry: count each `tools/execute` hop executed
    // inside this managed subagent session onto the active turn entry. A
    // registration failure never blocks dispatch and never locks the subagent
    // down; the counter simply stays at whatever it already accumulated.
    const prevExecuteDisposer = executeDisposers.get(agent)
    if (typeof prevExecuteDisposer === 'function') {
      executeDisposers.delete(agent)
      try { prevExecuteDisposer() } catch {}
    }
    try {
      const executeDisposer = agent.ctx.on('tools/execute', (exec, next) => {
        const turn = activeTurns.get(childId)
        if (turn) turn.toolCallCount += 1
        return next()
      })
      if (typeof executeDisposer === 'function') {
        executeDisposers.set(agent, executeDisposer)
        agent.ctx?.effect?.(() => () => {
          if (executeDisposers.get(agent) === executeDisposer) {
            executeDisposers.delete(agent)
            try { executeDisposer() } catch {}
          }
        })
      }
    } catch (error) {
      ctx.logger?.warn?.(`easydev role-delegation: tools/execute counter hook failed for subagent ${childId}: ${error instanceof Error ? error.message : String(error)}`)
    }

    return { action: 'restricted', childId, role: record.role, allow }
  }

  /**
   * Dispatch a `dsh_subagent` role delegation (parent delivery, immediate return).
   */
  const dispatch = async (agent, role, roleCfg, args, signal = null, onHandleRegistered = null, extra = {}) => {
    if (!CONFIG_ROLES.includes(role)) {
      return makeToolError(`Unknown EasyDev role: ${String(role)}`, 'INVALID_ROLE')
    }
    const subagents = getService(ctx, 'subagents')
    if (!subagents || typeof subagents.startActivation !== 'function') {
      return makeToolError('DSH subagents service is unavailable', 'SUBAGENTS_UNAVAILABLE')
    }

    // 1. Pre-check Host subagentModelSelection allowlist
    const allowCheck = await getEasyDevService().validateDshModelAllowlist(roleCfg.provider, roleCfg.model)
    if (!allowCheck.ok) {
      return makeToolError(allowCheck.reason, 'MODEL_NOT_AUTHORIZED')
    }

    // 1b. Capability-aware reasoning-effort degrade, before `buildDshAgentOptions`
    //     turns the binding into `agentOptions` the Host would reject.
    const effortDegrade = await resolveReasoningEffortDegrade(getEasyDevService(), roleCfg)
    const dispatchCfg = effortDegrade ? effortDegrade.effectiveConfig : roleCfg

    const store = getStore()
    const allowedTools = [...ROLE_TOOL_ALLOWLISTS[role]]
    const roleSlug = roleSlugFor(role)
    const model = roleModelOf(roleCfg)
    const childId = `easydev-${roleSlug}-${randomUUID()}`
    const parentSessionId = agent?.session?.id ?? agent?.id ?? null
    const requestedName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : null
    if (requestedName !== null && (!/^[a-z][a-z0-9-]{0,31}$/u.test(requestedName) || requestedName === 'lead')) {
      return makeToolError('name must be 1-32 lower-case letters, digits or hyphens, starting with a letter, and must not be "lead"', 'INVALID_ARGS')
    }
    const agentName = requestedName ?? `${roleSlug}-${childId.slice(-6)}`
    const label = typeof args?.description === 'string' && args.description.trim()
      ? args.description.trim()
      : `EasyDev ${role}`
    const rawPromptText = typeof args?.prompt === 'string' ? args.prompt : ''
    if (!rawPromptText.trim()) {
      return makeToolError(`${roleToolLabel(role)} requires a non-empty prompt`, 'INVALID_ARGS')
    }
    const scope = resolveDelegationScope(agent, role, args)
    if (!scope.ok) {
      return makeToolError(scope.reason, scope.code)
    }
    const specRef = scope.specRef
    const specContext = extra?.specContext ?? null
    const reviewDiff = REVIEW_ROLES.has(role) ? (extra?.reviewDiff ?? null) : null
    const header = (REVIEW_ROLES.has(role)
      ? `${specRef === '' ? '' : specRefBriefHeader(specRef, 'review', null, { dshDesignVerdict: role === 'designReview' })}${reviewDiffBriefHeader(reviewDiff, { runner: 'dsh' })}`
      : (role === 'dev' ? specRefBriefHeader(specRef, 'dev', scope.writeSet) : ''))
      + dshRoleRulesHeader(role)
    const promptText = header === '' ? rawPromptText : `${header}${rawPromptText}`

    let resolvedCwd = scope.cwd
    try { resolvedCwd = resolveRealWithTail(scope.cwd) ?? scope.cwd } catch { resolvedCwd = scope.cwd }
    const writeSetCwd = scope.writeSet ? resolvedCwd : null
    const devWriteSet = Array.isArray(scope.writeSet) && scope.writeSet.length > 0 ? scope.writeSet : null
    // Every dev shard registers a sibling-attribution window (`writeSet: null`
    // shards are attributed by their cwd); only a non-null writeSet gets a
    // fingerprinted baseline and the G3 audit.
    const devTracked = role === 'dev'
    const devAudit = devTracked && devWriteSet !== null
    const devCwd = writeSetCwd ?? resolvedCwd
    // G3 baseline: captured strictly before `subagents.startActivation` so the
    // turn's net worktree changes are diffed against the pre-dispatch state.
    const writeSetBaseline = devAudit
      ? await captureWriteSetBaseline(scope.cwd, { warn: message => ctx.logger?.warn?.(`easydev role-delegation: ${message}`) })
      : null
    const devRepoRoot = devAudit
      ? (writeSetBaseline?.repoRoot ?? null)
      : (devTracked ? await resolveGitRepoRoot(scope.cwd) : null)
    const specRecordFields = specContext
      ? {
          specRef: specContext.specRef,
          specPathKey: specContext.specPathKey,
          ...(typeof specContext.sha256 === 'string' && specContext.sha256 !== '' ? { specSha256: specContext.sha256 } : {}),
        }
      : {}
    const outputTarget = scope.outputTarget ?? null
    const outputRecordFields = outputTarget
      ? {
          outputPath: outputTarget.outputPath,
          outputTargetReal: outputTarget.targetReal,
          outputWorkspaceReal: outputTarget.workspaceReal,
        }
      : {}

    // 2. Pre-allocate & persist childId BEFORE startActivation (fail-closed if storage fails)
    let activation
    let effectiveChildId = childId
    startingChildIds.add(childId)
    try {
      try {
        await store.reserveSubagent({
          childId,
          parentSessionId,
          role,
          name: agentName,
          cwd: resolvedCwd,
          runner: 'dsh_subagent',
          model,
          allowedTools,
          writeSet: scope.writeSet,
          writeSetCwd,
          ...(scope.todoId ? { todoId: scope.todoId } : {}),
          ...specRecordFields,
          ...outputRecordFields,
          preDevSnapshot: extra?.preDevSnapshot ?? null,
        })
      } catch (error) {
        return makeToolError(
          `Failed to persist role record before starting subagent: ${error instanceof Error ? error.message : String(error)}`,
          'STORAGE_ERROR',
        )
      }
      if (devTracked && typeof onDevDispatch === 'function') {
        try {
          onDevDispatch({
            parentSessionId,
            id: childId,
            cwd: devCwd,
            writeSet: devWriteSet,
            repoRoot: devRepoRoot,
          })
        } catch (error) {
          ctx.logger?.warn?.(`easydev role-delegation: onDevDispatch failed for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 3. Start activation with delivery: "parent", do NOT await activation.result.
      try {
        const agentOptions = buildDshAgentOptions(dispatchCfg)
        const activationSignal = signal ?? new AbortController().signal
        activation = await subagents.startActivation({
          provider: 'spawn',
          agentPreset: presetId,
          childId,
          name: agentName,
          label,
          prompt: [{ type: 'text', text: promptText }],
          parent: agent,
          delivery: 'parent',
          signal: activationSignal,
          cwd: scope.cwd,
          ...(agentOptions ? { agentOptions } : {}),
        })
      } catch (error) {
        // Roll back handle tables the host may have written via `onSubagentStart`
        // before this failure (idempotent, scoped to this attempt's childId).
        getHandles().delete(childId)
        handleParents.delete(childId)
        handleNames.delete(childId)
        handleDevShards.delete(childId)
        handleBindings.delete(childId)
        turnEffortByChild.delete(childId)
        activeTurns.delete(childId)
        if (devTracked && typeof onDevSettled === 'function') {
          try { await onDevSettled({ parentSessionId, id: childId, cwd: devCwd, writeSet: devWriteSet, baseline: null, status: 'failed' }) } catch { /* best-effort window cleanup */ }
        }
        try { await store.updateSubagentStatus(childId, 'aborted') } catch { /* best-effort rollback */ }
        return makeToolError(
          `Failed to start ${role} subagent: ${error instanceof Error ? error.message : String(error)}`,
          'START_FAILED',
        )
      }

      effectiveChildId = activation?.childId ?? childId
      if (effectiveChildId !== childId) {
        startingChildIds.add(effectiveChildId)
        try {
          await store.reserveSubagent({
            childId: effectiveChildId,
            parentSessionId,
            role,
            name: agentName,
            cwd: resolvedCwd,
            runner: 'dsh_subagent',
            model,
            allowedTools,
            writeSet: scope.writeSet,
            writeSetCwd,
            ...(scope.todoId ? { todoId: scope.todoId } : {}),
            ...specRecordFields,
            ...outputRecordFields,
          })
          await store.updateSubagentStatus(childId, 'aborted')
          turnEffortByChild.delete(childId)
          activeTurns.delete(childId)
          if (devTracked && typeof onDevDispatch === 'function') {
            try {
              onDevDispatch({
                parentSessionId,
                id: effectiveChildId,
                cwd: devCwd,
                writeSet: devWriteSet,
                repoRoot: devRepoRoot,
                replacesId: childId,
              })
            } catch (error) {
              ctx.logger?.warn?.(`easydev role-delegation: onDevDispatch failed for ${effectiveChildId}: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        } catch (error) {
          const reason = `failed to reconcile mismatched childId ${effectiveChildId}: ${error instanceof Error ? error.message : String(error)}`
          ctx.logger?.warn?.(`easydev role-delegation: ${reason}`)
          try { await activation?.dispose?.() } catch {}
          try {
            const subagentsSvc = getService(ctx, 'subagents')
            if (subagentsSvc && typeof subagentsSvc.interrupt === 'function') {
              subagentsSvc.interrupt(effectiveChildId, { kind: 'user' })
            }
          } catch {}
          if (devTracked && typeof onDevSettled === 'function') {
            try { await onDevSettled({ parentSessionId, id: childId, cwd: devCwd, writeSet: devWriteSet, baseline: null, status: 'failed' }) } catch { /* best-effort window cleanup */ }
          }
          turnEffortByChild.delete(childId)
          turnEffortByChild.delete(effectiveChildId)
          try { await store.updateSubagentStatus(childId, 'aborted') } catch {}
          return makeToolError(reason, 'CHILD_ID_MISMATCH')
        }
      }
      const handlesMap = getHandles()
      handlesMap.set(effectiveChildId, activation)
    } finally {
      startingChildIds.delete(childId)
      if (effectiveChildId !== childId) startingChildIds.delete(effectiveChildId)
    }
    if (typeof parentSessionId === 'string' && parentSessionId.length > 0) {
      handleParents.set(effectiveChildId, parentSessionId)
    }
    handleNames.set(effectiveChildId, agentName)
    const concreteBinding = { provider: roleCfg?.provider ?? '', model: roleCfg?.model ?? '' }
    handleBindings.set(effectiveChildId, concreteBinding)
    // Effort telemetry: the configured (`roleCfg`) vs the actually dispatched
    // value (`dispatchCfg`, degraded when `resolveReasoningEffortDegrade` fired).
    turnEffortByChild.set(effectiveChildId, {
      requestedReasoningEffort: typeof roleCfg?.reasoningEffort === 'string' ? roleCfg.reasoningEffort : null,
      effectiveReasoningEffort: typeof dispatchCfg?.reasoningEffort === 'string' ? dispatchCfg.reasoningEffort : null,
    })
    if (role === 'dev') {
      handleDevShards.set(effectiveChildId, {
        id: effectiveChildId,
        writeSet: devWriteSet,
        cwd: devCwd,
      })
    }
    onHandleRegistered?.()

    if (activation?.result && typeof activation.result.then === 'function') {
      const effort = turnEffortByChild.get(effectiveChildId)
      // The first-turn entry is created from the dispatch-time baseline and
      // specContext (captured before `startActivation`) so a later assignment
      // (e.g. an early `subagent/start` during activation) can never drop them.
      activeTurns.set(effectiveChildId, {
        ...concreteBinding,
        role,
        cwd: devCwd,
        writeSet: devWriteSet,
        devTracked,
        writeSetBaseline,
        specContext,
        outputTarget,
        ownsOutputPath: false,
        startedAt: now(),
        turnSeq: 1,
        toolCallCount: 0,
        requestedReasoningEffort: effort?.requestedReasoningEffort ?? null,
        effectiveReasoningEffort: effort?.effectiveReasoningEffort ?? null,
      })
      activation.result.then(
        childResult => trackSettling(effectiveChildId, parentSessionId, async () => {
          // Release the shard slot immediately at terminal settlement; `settlingByChild`
          // bridges the gap until `store.updateSubagentStatus` persists so snapshots
          // never flicker to `interrupted` and `wait_agent` can await persistence.
          getHandles().delete(effectiveChildId)
          const detail = extractDshFailureDetail(childResult)
          const stopReason = detail.stopReason
          const finalStatus = stopReason === undefined || stopReason === 'completed' ? 'completed' : 'failed'
          const outcome = await consumeTurnForSettlement(
            effectiveChildId,
            'activation.result',
            { status: finalStatus, stopReason, errorCode: detail.errorCode, errorMessage: detail.errorMessage, failureKind: detail.failureKind, retryAfterMs: detail.retryAfterMs },
            childResult,
          )
          try {
            // Only the signal that actually consumed the turn entry writes the
            // terminal status: a late `subagent/end` already persisted the audit
            // verdict and must not be overwritten/cleared here.
            if (outcome !== null) {
              await store.updateSubagentStatus(effectiveChildId, finalStatus, {
                ...(stopReason && stopReason !== 'completed' ? { stopReason } : {}),
                ...(finalStatus === 'failed' && detail.errorCode ? { errorCode: detail.errorCode } : {}),
                ...(finalStatus === 'failed' && detail.failureKind ? { failureKind: detail.failureKind } : {}),
                ...(finalStatus === 'failed' ? transientRetryAfterField(detail) : {}),
                ...(outcome.writeSetViolation ? { writeSetViolation: outcome.writeSetViolation } : {}),
                ...(outcome.ownsOutputPath ? { ownsOutputPath: true } : {}),
                ...(outcome.turnSeq ? { turnSeq: outcome.turnSeq } : {}),
              })
              // Only after the terminal write is persisted can a read-time
              // snapshot see `completed` / `writeSetViolation`.
              notifyTerminalPersisted({ parentSessionId, childId: effectiveChildId, status: finalStatus })
            }
          } catch {} finally {
            getHandles().delete(effectiveChildId)
            handleParents.delete(effectiveChildId)
            handleDevShards.delete(effectiveChildId)
            handleNames.delete(effectiveChildId)
            handleBindings.delete(effectiveChildId)
            turnEffortByChild.delete(effectiveChildId)
          }
        }),
        rejectedError => trackSettling(effectiveChildId, parentSessionId, async () => {
          getHandles().delete(effectiveChildId)
          const detail = extractDshFailureDetail(null, rejectedError)
          const outcome = await consumeTurnForSettlement(
            effectiveChildId,
            'activation.result.reject',
            { status: 'failed', stopReason: detail.stopReason ?? 'error', errorCode: detail.errorCode, errorMessage: detail.errorMessage, failureKind: detail.failureKind, retryAfterMs: detail.retryAfterMs },
            rejectedError,
          )
          try {
            if (outcome !== null) {
              await store.updateSubagentStatus(effectiveChildId, 'failed', {
                stopReason: detail.stopReason ?? 'error',
                ...(detail.errorCode ? { errorCode: detail.errorCode } : {}),
                ...(detail.failureKind ? { failureKind: detail.failureKind } : {}),
                ...transientRetryAfterField(detail),
                ...(outcome.writeSetViolation ? { writeSetViolation: outcome.writeSetViolation } : {}),
                ...(outcome.turnSeq ? { turnSeq: outcome.turnSeq } : {}),
              })
              notifyTerminalPersisted({ parentSessionId, childId: effectiveChildId, status: 'failed' })
            }
          } catch {} finally {
            getHandles().delete(effectiveChildId)
            handleParents.delete(effectiveChildId)
            handleDevShards.delete(effectiveChildId)
            handleNames.delete(effectiveChildId)
            handleBindings.delete(effectiveChildId)
            turnEffortByChild.delete(effectiveChildId)
          }
        }),
      )
    } else {
      // Without a settlement promise a handle would occupy a shard slot forever.
      // Settlement unknown: write failed before releasing handles so concurrent reads never flicker.
      if (devTracked && typeof onDevSettled === 'function') {
        try { await onDevSettled({ parentSessionId, id: effectiveChildId, cwd: devCwd, writeSet: devWriteSet, baseline: null, status: 'failed' }) } catch { /* best-effort window cleanup */ }
      }
      try {
        await store.updateSubagentStatus(effectiveChildId, 'failed')
        notifyTerminalPersisted({ parentSessionId, childId: effectiveChildId, status: 'failed' })
      } catch {} finally {
        getHandles().delete(effectiveChildId)
        handleParents.delete(effectiveChildId)
        handleDevShards.delete(effectiveChildId)
        handleNames.delete(effectiveChildId)
        handleBindings.delete(effectiveChildId)
        turnEffortByChild.delete(effectiveChildId)
      }
    }

    store.runLazyGc().catch(() => {})

    if (effortDegrade) {
      // The degrade audit trail is NOT written here: the single `dispatch` event
      // is emitted once by `recordDispatchSuccess` in `plugin/role-delegation.js`
      // (which merges these four keys next to `preDevSnapshot`), so a host that
      // only injects `internals.auditLog` keeps the trail and one dispatch never
      // produces two events on the same dispatchId.
      ctx.logger?.warn?.(`easydev role-delegation: ${effortDegrade.degraded.notice}`)
    }

    const reviewDiffSummary = reviewDiff
      ? {
          baseRef: reviewDiff.baseRef,
          baseSource: reviewDiff.baseSource,
          ...(reviewDiff.baseAdvanced === true ? { baseAdvanced: true, head: reviewDiff.head } : {}),
          mode: reviewDiff.mode,
          diffBytes: reviewDiff.diffBytes ?? 0,
          truncated: reviewDiff.truncated === true,
          ...(reviewDiff.diffPath ? { diffPath: reviewDiff.diffPath } : {}),
        }
      : null

    return makeJsonToolResult({
      childId: effectiveChildId,
      agentId: agentName,
      name: agentName,
      role,
      runner: 'dsh_subagent',
      model,
      ...(outputTarget ? { outputPath: outputTarget.outputPath } : {}),
      ...(extra?.preDevSnapshot ? { preDevSnapshot: extra.preDevSnapshot } : {}),
      ...(reviewDiffSummary ? { reviewDiff: reviewDiffSummary } : {}),
      ...(effortDegrade ? { reasoningEffortDegraded: effortDegrade.degraded } : {}),
      ...(role === 'dev'
        ? { nextRequiredStep: 'delegate_review(stage:"dev")' }
        : (role === 'design' ? { nextRequiredStep: 'delegate_review(stage:"design")' } : {})),
    })
  }

  /**
   * Count this parent session's active DSH subagent shards. Handles whose
   * parent is not cached yet are reconciled from their store record, and the
   * resolved owner is cached so later counts avoid the storage round trip.
   */
  const countActive = async parentSessionId => {
    const store = getStore()
    const handlesMap = getHandles()
    let activeDsh = 0
    const unknownChildIds = []
    for (const childId of handlesMap.keys()) {
      const owner = handleParents.get(childId)
      if (owner === undefined) {
        unknownChildIds.push(childId)
      } else if (owner === parentSessionId) {
        activeDsh++
      }
    }
    if (unknownChildIds.length > 0) {
      const records = await Promise.all(unknownChildIds.map(id => store.getSubagent(id)))
      for (let i = 0; i < unknownChildIds.length; i++) {
        const record = records[i]
        const owner = record?.parentSessionId ?? null
        if (owner && handlesMap.has(unknownChildIds[i])) {
          handleParents.set(unknownChildIds[i], owner)
          if (typeof record?.name === 'string' && record.name.length > 0) {
            handleNames.set(unknownChildIds[i], record.name)
          }
          if (record?.role === 'dev') {
            const devCwd = record.writeSetCwd ?? record.cwd ?? null
            const devWs = Array.isArray(record.writeSet) && record.writeSet.length > 0 ? record.writeSet : null
            handleDevShards.set(unknownChildIds[i], { id: unknownChildIds[i], writeSet: devWs, cwd: devCwd })
          }
        }
        if (owner === parentSessionId) activeDsh++
      }
    }
    return activeDsh
  }

  /**
   * All active `dev` shards (both scoped and unrestricted `writeSet: null`)
   * owned by `parentSessionId`, reconciling untracked handles from storage.
   */
  const listActiveDevShards = async parentSessionId => {
    const store = getStore()
    const handlesMap = getHandles()
    const out = []
    const unknownChildIds = []
    for (const childId of handlesMap.keys()) {
      const owner = handleParents.get(childId)
      if (owner === undefined) {
        unknownChildIds.push(childId)
      } else if (owner === parentSessionId) {
        const entry = handleDevShards.get(childId)
        if (entry) out.push(entry)
      }
    }
    if (unknownChildIds.length > 0) {
      const records = await Promise.all(unknownChildIds.map(id => store.getSubagent(id)))
      for (let i = 0; i < unknownChildIds.length; i++) {
        const record = records[i]
        const owner = record?.parentSessionId ?? null
        if (owner && handlesMap.has(unknownChildIds[i])) {
          handleParents.set(unknownChildIds[i], owner)
          if (typeof record?.name === 'string' && record.name.length > 0) {
            handleNames.set(unknownChildIds[i], record.name)
          }
          if (record?.role === 'dev') {
            const devCwd = record.writeSetCwd ?? record.cwd ?? null
            const devWs = Array.isArray(record.writeSet) && record.writeSet.length > 0 ? record.writeSet : null
            const entry = { id: unknownChildIds[i], writeSet: devWs, cwd: devCwd }
            handleDevShards.set(unknownChildIds[i], entry)
            if (owner === parentSessionId) out.push(entry)
          }
        }
      }
    }
    return out
  }

  const listActiveWriteSets = async parentSessionId => {
    const entries = await listActiveDevShards(parentSessionId)
    return entries.filter(e => Array.isArray(e.writeSet) && e.writeSet.length > 0 && Boolean(e.cwd))
  }

  const childIdFromEvent = payload => {
    // Real host `SubagentRunInfo` carries `id`; `runId` is a per-activation UUID
    // that never matches a childId, so it is deliberately not read here.
    const raw = payload?.childId ?? payload?.sessionId ?? payload?.id ?? payload?.agent?.session?.id ?? payload?.agent?.id ?? null
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
  }

  /**
   * Lifecycle hook for `subagent/start`: re-registers handles on cold resume
   * (via send_message, browser UI, or any host wake path) so slot counts and
   * parallel dev writeSet checks stay accurate.
   */
  const onSubagentStart = async payload => {
    const childId = childIdFromEvent(payload)
    if (!childId) return
    const handlesMap = getHandles()
    if (handlesMap.has(childId)) return
    let record
    try {
      record = await getStore().getSubagent(childId)
    } catch {
      return
    }
    if (!record || record.status === 'aborted') return
    handlesMap.set(childId, { childId, resumed: true })
    if (typeof record.parentSessionId === 'string' && record.parentSessionId.length > 0) {
      handleParents.set(childId, record.parentSessionId)
    }
    if (typeof record.name === 'string' && record.name.length > 0) {
      handleNames.set(childId, record.name)
    }
    const binding = handleBindings.get(childId) ?? parseBindingFromRecord(record)
    if (binding.provider || binding.model) handleBindings.set(childId, binding)
    const devWriteSet = Array.isArray(record.writeSet) && record.writeSet.length > 0 ? record.writeSet : null
    const devCwd = record.writeSetCwd ?? record.cwd ?? null
    const devTracked = record.role === 'dev' && typeof devCwd === 'string' && devCwd.length > 0
    const devAudit = devTracked && devWriteSet !== null
    // Cold-resume new turn: capture a fresh baseline (the previous turn's entry
    // was consumed at settlement) and rebuild the turn entry for this round.
    let writeSetBaseline = null
    if (devTracked) {
      if (devAudit) {
        writeSetBaseline = await captureWriteSetBaseline(devCwd, { warn: message => ctx.logger?.warn?.(`easydev role-delegation: ${message}`) })
      }
      const devRepoRoot = devAudit
        ? (writeSetBaseline?.repoRoot ?? null)
        : await resolveGitRepoRoot(devCwd)
      if (typeof onDevDispatch === 'function') {
        try {
          onDevDispatch({
            parentSessionId: record.parentSessionId ?? null,
            id: childId,
            cwd: devCwd,
            writeSet: devWriteSet,
            repoRoot: devRepoRoot,
          })
        } catch (error) {
          ctx.logger?.warn?.(`easydev role-delegation: onDevDispatch failed for ${childId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    // designReview cold resume: rebuild `specContext` from the persisted
    // canonical `specPathKey` (never re-resolve `displayPath`/basename) and
    // recompute the current on-disk sha256 so a reviewed v2 refreshes the lock.
    let specContext = null
    if (record.role === 'designReview' && typeof record.specPathKey === 'string' && record.specPathKey !== '') {
      const hashed = hashSpecFile(record.specPathKey)
      specContext = {
        specRef: typeof record.specRef === 'string' && record.specRef !== '' ? record.specRef : record.specPathKey,
        specPathKey: record.specPathKey,
        targetReal: record.specPathKey,
        sha256: hashed.ok ? hashed.sha256 : null,
      }
    }
    const outputTarget = record.role === 'design'
      && typeof record.outputPath === 'string' && record.outputPath !== ''
      && typeof record.outputTargetReal === 'string' && record.outputTargetReal !== ''
      && typeof record.outputWorkspaceReal === 'string' && record.outputWorkspaceReal !== ''
      ? {
          outputPath: record.outputPath,
          targetReal: record.outputTargetReal,
          workspaceReal: record.outputWorkspaceReal,
        }
      : null
    // 派发期写入供本轮结算遥测，在结算、失败回滚或 dispose 时删除，冷续聊缺失时记 null。
    const effort = turnEffortByChild.get(childId) ?? null
    activeTurns.set(childId, {
      ...binding,
      role: record.role ?? '',
      cwd: devCwd,
      writeSet: devWriteSet,
      devTracked,
      writeSetBaseline,
      specContext,
      outputTarget,
      ownsOutputPath: record.ownsOutputPath === true,
      startedAt: now(),
      turnSeq: (record.turnSeq ?? 0) + 1,
      toolCallCount: 0,
      requestedReasoningEffort: effort?.requestedReasoningEffort ?? null,
      effectiveReasoningEffort: effort?.effectiveReasoningEffort ?? null,
    })
    if (record.role === 'dev') {
      handleDevShards.set(childId, {
        id: childId,
        writeSet: devWriteSet,
        cwd: devCwd,
      })
      // Note: real Host `subagent/start` emits `SubagentRunInfo` without an `agent`
      // handle; cold-resumed children are announced through `agent/created`, where
      // `onAgentCreated` attaches `attachDevPreExecuteGuard` for every non-aborted `dev`.
    }
    if (record.status !== 'active') {
      try { await getStore().updateSubagentStatus(childId, 'active') } catch { /* best-effort */ }
    }
  }

  /**
   * Lifecycle hook for `subagent/end`: idempotently releases handles and dev
   * shard tracking when a cold-resumed (or initially spawned) subagent ends.
   */
  const onSubagentEnd = async payload => {
    const childId = childIdFromEvent(payload)
    if (!childId) return
    const knownParentId = handleParents.get(childId) ?? null
    return trackSettling(childId, knownParentId, async () => {
      // Release the shard slot immediately at terminal settlement.
      getHandles().delete(childId)
      const detail = extractDshFailureDetail(payload)
      const stopReason = detail.stopReason
      const finalStatus = stopReason === undefined || stopReason === 'completed' ? 'completed' : 'failed'
      const outcome = await consumeTurnForSettlement(
        childId,
        'subagent/end',
        { status: finalStatus, stopReason, errorCode: detail.errorCode, errorMessage: detail.errorMessage, failureKind: detail.failureKind, retryAfterMs: detail.retryAfterMs },
        payload,
      )
      getHandles().delete(childId)
      handleParents.delete(childId)
      handleDevShards.delete(childId)
      handleNames.delete(childId)
      handleBindings.delete(childId)
      turnEffortByChild.delete(childId)
      // The first signal owns the terminal status write; the late signal must
      // neither overwrite it nor drop the audit verdict computed here.
      if (outcome === null) return
      try {
        const record = await getStore().getSubagent(childId)
        if (!record) return
        const parentSessionId = typeof record.parentSessionId === 'string' && record.parentSessionId.length > 0
          ? record.parentSessionId
          : null
        const violation = outcome.writeSetViolation ?? null
        if (record.status === 'active') {
          await getStore().updateSubagentStatus(childId, finalStatus, {
            ...(stopReason && stopReason !== 'completed' ? { stopReason } : {}),
            ...(finalStatus === 'failed' && detail.errorCode ? { errorCode: detail.errorCode } : {}),
            ...(finalStatus === 'failed' && detail.failureKind ? { failureKind: detail.failureKind } : {}),
            ...(finalStatus === 'failed' ? transientRetryAfterField(detail) : {}),
            ...(violation ? { writeSetViolation: violation } : {}),
            ...(outcome.ownsOutputPath ? { ownsOutputPath: true } : {}),
            ...(outcome.turnSeq ? { turnSeq: outcome.turnSeq } : {}),
          })
        } else if (violation) {
          // The other settlement signal already persisted the terminal status:
          // attach this turn's violation without rewriting that status.
          await getStore().updateSubagentStatus(childId, record.status, { writeSetViolation: violation })
        }
        // Terminal status + audit verdict are persisted now, so a read-time
        // snapshot can project `completed` / `writeSetViolation`; a failed
        // persistence never triggers the callback.
        notifyTerminalPersisted({ parentSessionId, childId, status: finalStatus })
      } catch { /* best-effort */ }
    })
  }

  /**
   * Resolve a DSH `send_message` target (`agent` name or childId) for a parent
   * session so `unified-control.js` can pre-reserve a shard slot and check dev
   * writeSet overlap before a settled subagent is cold-resumed.
   */
  const resolveSubagentForSendMessage = async (parentSessionId, agentRef) => {
    if (typeof agentRef !== 'string' || agentRef.trim().length === 0) return { matched: false }
    const ref = agentRef.trim()
    const handlesMap = getHandles()
    if (handlesMap.has(ref) && handleParents.get(ref) === parentSessionId) {
      return { matched: true, active: true, childId: ref }
    }
    for (const childId of handlesMap.keys()) {
      if (handleParents.get(childId) === parentSessionId && handleNames.get(childId) === ref) {
        return { matched: true, active: true, childId }
      }
    }
    let records
    try {
      records = await getStore().listSubagentsByParent(parentSessionId)
    } catch {
      return { matched: false }
    }
    let best = null
    for (const rec of (records ?? [])) {
      if (!rec || rec.status === 'aborted') continue
      if (rec.childId !== ref && rec.name !== ref) continue
      if (!best || (rec.createdAt ?? 0) > (best.createdAt ?? 0)) best = rec
    }
    if (!best) return { matched: false }
    const binding = parseBindingFromRecord(best)
    return {
      matched: true,
      active: handlesMap.has(best.childId),
      childId: best.childId,
      name: best.name ?? null,
      role: best.role ?? null,
      status: best.status ?? null,
      failureKind: best.failureKind ?? null,
      retryAfterMs: best.retryAfterMs ?? null,
      emptyReplyRecoveries: best.emptyReplyRecoveries ?? 0,
      writeSet: Array.isArray(best.writeSet) && best.writeSet.length > 0 ? best.writeSet : null,
      cwd: best.writeSetCwd ?? best.cwd ?? null,
      provider: binding.provider,
      model: binding.model,
    }
  }

  /**
   * Whether `parentSessionId` still has an unread `[easydev_recovery]` notice
   * queued by a recoverable (`empty_reply` / `provider_transient` / `host_error`) settlement.
   */
  const hasPendingEmptyReplyNotices = parentSessionId => (
    (pendingEmptyReplyNotices.get(parentSessionId)?.length ?? 0) > 0
  )

  /**
   * Drain `parentSessionId`'s queued recovery notices into model-facing text.
   * `recoveryAttempts` is read from the persisted record at drain time (single
   * source of truth, shared by `empty_reply`, `provider_transient` and `host_error`), never
   * tracked in memory.
   */
  const drainEmptyReplyNoticeText = async parentSessionId => {
    const queue = pendingEmptyReplyNotices.get(parentSessionId)
    if (!queue || queue.length === 0) return ''
    const store = getStore()
    // Snapshot and drop the session key before the first `await`: anything
    // queued (or cleared) while storage is read belongs to the next batch, so
    // counts never mismatch and no fresh notice is swallowed.
    const batch = queue.slice()
    pendingEmptyReplyNotices.delete(parentSessionId)
    let records
    try {
      records = await Promise.all(batch.map(notice => store.getSubagent(notice.childId)))
    } catch {
      records = batch.map(() => undefined)
    }
    return batch
      .map((notice, index) => formatRecoveryNotice({
        name: notice.name,
        role: notice.role,
        errorCode: notice.errorCode,
        recoveryAttempts: records[index]?.emptyReplyRecoveries ?? 0,
        // Entries queued before `provider_transient` existed default to empty_reply.
        failureKind: notice.failureKind ?? 'empty_reply',
      }))
      .join('\n')
  }

  /**
   * Whether `parentSessionId` still has an unread `[easydev_writeset]` notice
   * queued by a dev settlement that produced an out-of-writeSet violation.
   */
  const hasPendingWriteSetNotices = parentSessionId => (
    (pendingWriteSetNotices.get(parentSessionId)?.length ?? 0) > 0
  )

  /**
   * Drain `parentSessionId`'s queued `[easydev_writeset]` notices into
   * model-facing text. Paths were already redacted/hidden by
   * `git-snapshot.auditWriteSetChanges`, so no raw sensitive filename can leak.
   */
  const drainWriteSetNoticeText = parentSessionId => {
    const queue = pendingWriteSetNotices.get(parentSessionId)
    if (!queue || queue.length === 0) return ''
    pendingWriteSetNotices.delete(parentSessionId)
    return queue.map(formatWriteSetViolationNotice).join('\n')
  }

  const hasPendingDesignOutputNotices = parentSessionId => (
    (pendingDesignOutputNotices.get(parentSessionId)?.length ?? 0) > 0
  )

  const drainDesignOutputNoticeText = parentSessionId => {
    const queue = pendingDesignOutputNotices.get(parentSessionId)
    if (!queue || queue.length === 0) return ''
    pendingDesignOutputNotices.delete(parentSessionId)
    return queue.map(formatDesignOutputNotice).join('\n')
  }

  const activeSummaries = parentSessionId => {
    const currentMs = now()
    const out = []
    for (const [childId, turn] of activeTurns) {
      if (handleParents.get(childId) !== parentSessionId) continue
      out.push({
        childId,
        name: handleNames.get(childId) ?? childId,
        role: turn.role ?? '',
        elapsedSec: Math.max(0, Math.round((currentMs - turn.startedAt) / 1000)),
        toolCallCount: turn.toolCallCount ?? 0,
      })
    }
    return out
  }

  /**
   * Persisted recoverable failures (`empty_reply` / `provider_transient` /
   * `host_error`) of `parentSessionId` that are no longer tracked by a live handle, for
   * `list_agents` row annotation (covers parents woken by the host's own failure
   * notice and cross-restart cold reads).
   * A host row is named, so only the newest non-aborted record of that name
   * speaks for it (same rule as `resolveSubagentForSendMessage`): a shard that
   * replaced an older same-name failure never inherits its annotation.
   * Storage failures degrade silently to "no rows annotated".
   */
  const listEmptyReplyFailedRows = async parentSessionId => {
    let records
    try {
      records = await getStore().listSubagentsByParent(parentSessionId)
    } catch {
      return []
    }
    const latestByName = new Map()
    for (const rec of (records ?? [])) {
      if (!rec || rec.status === 'aborted') continue
      if (typeof rec.name !== 'string' || rec.name === '') continue
      const prev = latestByName.get(rec.name)
      if (!prev || (rec.createdAt ?? 0) > (prev.createdAt ?? 0)) latestByName.set(rec.name, rec)
    }
    const handlesMap = getHandles()
    const rows = []
    for (const best of latestByName.values()) {
      if (best.status !== 'failed') continue
      if (!RECOVERABLE_DSH_FAILURE_KINDS.includes(best.failureKind)) continue
      if (handlesMap.has(best.childId)) continue
      const recoveryAttempts = best.emptyReplyRecoveries ?? 0
      const recoveryCap = maxRecoveriesForFailureKind(best.failureKind)
      rows.push({
        childId: best.childId,
        name: best.name,
        role: best.role ?? null,
        errorCode: best.errorCode ?? null,
        failureKind: best.failureKind,
        recoveryAttempts,
        recoveryCap,
        exhausted: recoveryAttempts >= recoveryCap,
      })
    }
    return rows
  }

  const dispose = () => {
    turnEffortByChild.clear()
    settlingByChild.clear()
    const allWaiters = []
    for (const waiters of dshSettleWaiters.values()) {
      for (const wake of waiters) allWaiters.push(wake)
    }
    dshSettleWaiters.clear()
    pendingDshSettlements.clear()
    dshDeliveryCredits.clear()
    for (const wake of allWaiters) {
      try { wake(true) } catch { /* best-effort */ }
    }
  }

  return {
    onAgentCreated,
    onSubagentStart,
    onSubagentEnd,
    dispatch,
    countActive,
    listActiveDevShards,
    listActiveWriteSets,
    resolveSubagentForSendMessage,
    hasPendingEmptyReplyNotices,
    drainEmptyReplyNoticeText,
    hasPendingWriteSetNotices,
    drainWriteSetNoticeText,
    hasPendingDesignOutputNotices,
    drainDesignOutputNoticeText,
    activeSummaries,
    listEmptyReplyFailedRows,
    clearPendingEmptyReplyNotice,
    consumeDshSettlement,
    waitDshSettlementSignal,
    recordDshSettlementDelivery,
    getStartingChildIds: () => new Set(startingChildIds),
    getSettlingChildIds,
    waitSettlingForParent,
    dispose,
  }
}
