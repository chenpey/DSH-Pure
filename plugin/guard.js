/**
 * EasyDev lightweight pure-JS guard (`guard.js`) — thin Cordis assembly layer.
 *
 * Replaces the external 5,200-line Python `check_command.py` subprocess with a
 * zero-cold-start in-process Node guard, relying on DSH's OS sandbox (Seatbelt)
 * as the backstop for deep interpreter/shell evasion. The rules themselves live
 * in `plugin/guard/`:
 *  - `rules.js`         redaction rule pack loading/verification + sanitizers
 *  - `path-guard.js`    sensitive path detection (`.env*`, credential dirs)
 *  - `command-guard.js` anti-hang / dangerous-op / secret bash guardrails
 *  - `write-guard.js`   write/edit payload guardrails (redaction write-back, placeholders, secrets)
 *  - `readonly-shell.js` strict fail-closed read-only shell allowlist (agy read-only roles)
 *  - `result-guard.js`  tool result redaction decision core
 *
 * Redaction boundary (three layers, never blurred):
 *  - Local side (this guard): **irreversible** `[REDACTED:<Rule>]` redaction —
 *    `read`/`grep`/`glob`/`write`/`edit` interception, the bash guardrail and tool-result
 *    sanitizing all emit the same `[REDACTED:<Rule>]` marker, covering PEM blocks,
 *    fixed-prefix keys, contextual key names and `.env` assignments, and failing closed
 *    when the rule pack cannot load.
 *  - Gateway side (Magpie): **reversible** placeholder substitution in the shape
 *    `/\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/`, plus outbound PII/NER/image OCR and
 *    streaming restore. The local guard never mints that shape and refuses to write it
 *    into a file.
 *  - Web tools (`web_search`/`web_fetch`): the same PEM-block and fixed-prefix
 *    redaction, but no local contextual rules.
 *  - Residual boundary: key names are not a closed set — a secret stored under an
 *    unknown field name, or a non-patterned random value, is not guaranteed to be
 *    recognised by the local rules.
 *
 * This file only wires the five `tools/*` hooks and adapts their envelopes.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { getService } from './ctx-service.js'
import { isPlainObject, isRecord, PACKAGE_ROOT } from './lib/shared.js'
import { loadRulePack, redactText, findFixedSecret } from './guard/rules.js'
import { cwdOf, isSensitivePath } from './guard/path-guard.js'
import { checkCommand } from './guard/command-guard.js'
import { checkWritePayload } from './guard/write-guard.js'
import { evaluateToolResult } from './guard/result-guard.js'

export { checkCommand, checkWebInput, checkWritePayload, isSensitivePath, loadRulePack, redactText }

const REPEAT_READ_LRU_MAX = 256
let cachedRulesVersion = null

function getRulesVersion() {
  if (cachedRulesVersion !== null) return cachedRulesVersion
  try {
    const text = readFileSync(join(PACKAGE_ROOT, 'rules', 'AGENTS.md'), 'utf8')
    cachedRulesVersion = createHash('sha256').update(text).digest('hex').slice(0, 12)
  } catch {
    cachedRulesVersion = 'unknown'
  }
  return cachedRulesVersion
}

export function classifyBashCommand(command) {
  if (typeof command !== 'string') {
    return { commandClass: 'other', isSimpleCommand: false, classifierVersion: 'v1_simple' }
  }
  const trimmed = command.trim()
  const isSimpleCommand = trimmed !== '' && !/(&&|\|\||[;|`\n]|\$\()/u.test(trimmed)
  // Strip leading simple ENV=VAL assignments to inspect primary command.
  const primary = trimmed.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)+/u, '')
  let commandClass = 'other'
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|^(?:pytest|python3?\s+-m\s+(?:pytest|unittest)|vitest|jest|mocha|node\s+--test|go\s+test|cargo\s+test|rspec)\b/u.test(primary)) {
    commandClass = 'test'
  } else if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|typecheck|lint|compile|tsc|compose-rules)\b|^(?:tsc|vite|webpack|esbuild|rollup|cargo\s+build|go\s+build|make|cmake)\b/u.test(primary)) {
    commandClass = 'build'
  } else if (/^git\b/u.test(primary)) {
    commandClass = 'git'
  } else if (/^(?:cat|head|tail|sed|awk|less|more|wc|nl)\b/u.test(primary)) {
    commandClass = 'doc_read'
  } else if (/^(?:ls|find|rg|grep|ag|fd|tree|stat|file|which|whereis|pwd|env|printenv|uname|ps|lsof|du|df)\b/u.test(primary)) {
    commandClass = 'probe'
  }
  return { commandClass, isSimpleCommand, classifierVersion: 'v1_simple' }
}

function measureChars(val) {
  if (typeof val === 'string') return val.length
  if (val === null || val === undefined) return 0
  try { return JSON.stringify(val).length } catch { return 0 }
}

const REPEAT_READ_SESSION_MAX = 64
const REPEAT_READ_RANGES_MAX = 32

function extractReadLineRange(args) {
  const rawStart = args.start_line ?? args.startLine ?? args.offset
  const rawEnd = args.end_line ?? args.endLine
  const rawLimit = args.limit
  const start = Number.isInteger(rawStart) && rawStart >= 1 ? rawStart : null
  const end = Number.isInteger(rawEnd) && rawEnd >= 1 ? rawEnd : null
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? rawLimit : null
  if (start !== null && end !== null) return [start, Math.max(start, end)]
  if (start !== null && limit !== null) return [start, start + limit - 1]
  if (start !== null) return [start, Infinity]
  if (limit !== null) return [1, limit]
  return [1, Infinity]
}

function trackRepeatRead(historyBySession, sessionId, rawPath, range, cwd) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return undefined
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return undefined
  const sid = sessionId.trim()
  let lru = historyBySession.get(sid)
  if (lru) {
    historyBySession.delete(sid)
    historyBySession.set(sid, lru)
  } else {
    lru = new Map()
    historyBySession.set(sid, lru)
    if (historyBySession.size > REPEAT_READ_SESSION_MAX) {
      const oldestSid = historyBySession.keys().next().value
      if (oldestSid !== undefined) historyBySession.delete(oldestSid)
    }
  }
  const trimmedPath = rawPath.trim()
  const normalizedPath = typeof cwd === 'string' && cwd.trim() !== '' ? resolve(cwd, trimmedPath) : trimmedPath
  const key = createHash('sha256').update(normalizedPath).digest('hex').slice(0, 24)
  const [s, e] = Array.isArray(range) ? range : [1, Infinity]
  const prevRanges = lru.get(key)
  let isRepeat = false
  if (Array.isArray(prevRanges)) {
    isRepeat = prevRanges.some(([ps, pe]) => s <= pe && ps <= e)
    lru.delete(key)
    const nextRanges = prevRanges.length >= REPEAT_READ_RANGES_MAX ? prevRanges.slice(1) : [...prevRanges]
    nextRanges.push([s, e])
    lru.set(key, nextRanges)
  } else {
    lru.set(key, [[s, e]])
  }
  if (lru.size > REPEAT_READ_LRU_MAX) {
    const oldest = lru.keys().next().value
    if (oldest !== undefined) lru.delete(oldest)
  }
  return isRepeat
}

export const name = 'easydev-guard'
export const inject = ['tools']

const PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'grep', 'glob', 'easydev_git_read'])
const WRITE_TOOLS = new Set(['write', 'edit'])
const WEB_TOOLS = new Set(['web_search', 'web_fetch'])
const LOCAL_HOME_PATH_RE = /(?<![A-Za-z0-9_.-])\/(?:Users|home)\/[^\s"'<>]+/u

function matchCwdSegment(text, cwd) {
  if (typeof text !== 'string' || typeof cwd !== 'string') return false
  const normCwd = cwd.replaceAll('\\', '/').replace(/\/+$/u, '')
  const parts = normCwd.split('/').filter(Boolean)
  if (parts.length < 2) return false
  const normText = text.replaceAll('\\', '/')
  const escaped = normCwd.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])`, 'u').test(normText)
}

function checkWebInput(toolName, args, { cwd, pack } = {}) {
  if (!WEB_TOOLS.has(toolName)) return undefined
  if (!pack) {
    return 'easydev guard: redaction rules unavailable (fail-closed).'
  }
  const safeArgs = isRecord(args) ? args : {}
  if (toolName === 'web_search') {
    const query = typeof safeArgs.query === 'string' ? safeArgs.query : ''
    if (query.trim().length === 0) return undefined
    const secretHit = findFixedSecret(query, pack)
    if (secretHit) return `web_search 查询包含疑似敏感凭据（${secretHit}），已阻断。`
    if (LOCAL_HOME_PATH_RE.test(query) || matchCwdSegment(query, cwd)) {
      return 'web_search 查询包含本地绝对路径或工作区路径，已阻断。请去除本地路径后重试。'
    }
    return undefined
  }
  if (toolName === 'web_fetch') {
    const url = typeof safeArgs.url === 'string' ? safeArgs.url : ''
    if (url.trim().length === 0) return undefined
    const views = [url]
    try {
      const decoded = decodeURIComponent(url)
      if (decoded !== url) views.push(decoded)
    } catch { /* ignore malformed percent-encoding */ }
    for (const view of views) {
      const secretHit = findFixedSecret(view, pack)
      if (secretHit) return `web_fetch URL 包含疑似敏感凭据（${secretHit}），已阻断。`
      if (matchCwdSegment(view, cwd)) {
        return 'web_fetch URL 包含本地工作区路径，已阻断。'
      }
    }
    return undefined
  }
  return undefined
}

function normalizeConfig(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('easydev guard config must be an object')
  const enableChecker = config.enableChecker ?? true
  if (typeof enableChecker !== 'boolean') throw new TypeError('easydev guard enableChecker must be a boolean')
  return Object.freeze({ enableChecker })
}

function sessionIdOf(exec) {
  return exec?.agent?.session?.id ?? exec?.agent?.id ?? null
}

function withhold(reason) {
  return {
    kind: 'block',
    feedback: [{ type: 'text', text: `Result withheld by easydev guard: ${reason}` }],
    info: { name: 'EasyDevGuardError', code: 'RESULT_WITHHELD' },
  }
}

function withheldToolResult(reason) {
  const message = `Result withheld by easydev guard: ${reason}`
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'EasyDevGuardError', code: 'RESULT_WITHHELD' } },
  }
}

function safeAuditSummary(raw, pack, fallback) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback
  if (!pack?.local) return fallback
  return redactText(raw, pack.local)
}

// Runtime large-output hint thresholds (model-visible characters of the
// sanitized result): shell-style output is tight, bounded read/search outputs
// get a wider limit. `shortcut: fixed thresholds; 升级触发为采样显示另有工具类长期超限`.
const LARGE_OUTPUT_LIMITS = new Map([
  ['bash', 8192],
  ['execute', 8192],
  ['read', 32768],
  ['read_image', 32768],
  ['grep', 32768],
  ['glob', 32768],
  ['easydev_git_read', 32768],
  ['easydev_todo', 32768],
  ['web_search', 32768],
  ['web_fetch', 32768],
])
const SHELL_TOOLS = new Set(['bash', 'execute'])

function largeOutputHint(tool, modelChars, limit) {
  if (SHELL_TOOLS.has(tool)) {
    return `[easydev guard] 本次 ${tool} 输出 ${modelChars} 字符（> ${limit}）：已完整返回；后续请只取所需片段（如 head/grep/sed -n 或先落盘再按需读取），避免上下文膨胀。`
  }
  return `[easydev guard] 本次 ${tool} 输出 ${modelChars} 字符（> ${limit}）：已完整返回；后续请只取所需片段（使用 limit/offset 或更窄的 pattern），避免上下文膨胀。`
}

// Redacted first-line command summary for `tool_io` (never the raw long command
// or environment values: redaction runs before truncation through the pack).
function commandSummaryOf(command, pack) {
  if (typeof command !== 'string' || !pack?.local) return null
  const firstLine = command.split(/\r?\n/u)[0] ?? ''
  const cleaned = firstLine.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim()
  if (cleaned === '') return null
  return redactText(cleaned, pack.local).slice(0, 120)
}

/** `tools/execute` envelope: returns the (possibly rewritten) tool result. */
function sanitizeToolResult(exec, result, pack, logger, auditLog = null) {
  const isObject = result !== null && typeof result === 'object'
  const hasValue = isObject && !result.isError && Object.hasOwn(result, 'value')
  const onWaiver = auditLog?.recordGuard
    ? ({ ruleId, summary }) => auditLog.recordGuard({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'waive',
        ruleId,
        summary,
      })
    : null
  const decision = evaluateToolResult({
    exec,
    result,
    mode: 'execute',
    pack,
    logger,
    onWaiver,
    candidate: {
      hasValue,
      value: hasValue ? result.value : undefined,
      content: isObject ? result.content : undefined,
    },
  })
  if (decision.kind === 'unsupported' || decision.kind === 'unchanged') return result
  if (decision.kind === 'withhold') {
    auditLog?.recordGuard?.({
      sessionId: sessionIdOf(exec),
      tool: exec?.name ?? '',
      action: 'withhold',
      ruleId: 'result_withhold',
      summary: 'execute',
    })
    return withheldToolResult(decision.reason)
  }
  auditLog?.recordGuard?.({
    sessionId: sessionIdOf(exec),
    tool: exec?.name ?? '',
    action: 'redact',
    ruleId: 'result_redact',
    summary: 'execute',
  })
  if (decision.kind === 'value') {
    const { meta: _oldMeta, content: _oldContent, ...rest } = result
    return {
      ...rest,
      value: decision.value,
      ...(decision.content === undefined ? {} : { content: decision.content }),
      ...(decision.meta === undefined ? {} : { meta: decision.meta }),
    }
  }
  return {
    ...result,
    ...(Object.hasOwn(decision, 'content') ? { content: decision.content } : {}),
    ...(Object.hasOwn(decision, 'error') ? { error: decision.error } : {}),
  }
}

/** `tools/post-execute` envelope: returns the (possibly rewritten) decision. */
async function applyResultGuard(exec, result, next, pack, logger, auditLog = null) {
  const decision = await next()
  if (decision.kind !== 'accept') return decision
  const decisionHasValue = Object.hasOwn(decision, 'value')
  const resultHasValue = result !== null && typeof result === 'object' && !result.isError && Object.hasOwn(result, 'value')
  const hasValue = decisionHasValue || resultHasValue
  const onWaiver = auditLog?.recordGuard
    ? ({ ruleId, summary }) => auditLog.recordGuard({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'waive',
        ruleId,
        summary,
      })
    : null
  const outcome = evaluateToolResult({
    exec,
    result,
    mode: 'post-execute',
    pack,
    logger,
    onWaiver,
    candidate: {
      hasValue,
      value: hasValue ? (decisionHasValue ? decision.value : result.value) : undefined,
      content: decision.content ?? result?.content,
    },
  })
  if (outcome.kind === 'unsupported' || outcome.kind === 'unchanged') return decision
  if (outcome.kind === 'withhold') {
    auditLog?.recordGuard?.({
      sessionId: sessionIdOf(exec),
      tool: exec?.name ?? '',
      action: 'withhold',
      ruleId: 'result_withhold',
      summary: 'post-execute',
    })
    return withhold(outcome.reason)
  }
  auditLog?.recordGuard?.({
    sessionId: sessionIdOf(exec),
    tool: exec?.name ?? '',
    action: 'redact',
    ruleId: 'result_redact',
    summary: 'post-execute',
  })
  const contexts = decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }
  if (outcome.kind === 'value') return { kind: 'accept', value: outcome.value, ...contexts }
  return { kind: 'accept', content: outcome.content, ...contexts }
}

export function apply(ctx, config = {}, internals = {}) {
  const cfg = normalizeConfig(config)
  const logger = ctx.logger
  const getAuditLog = () => internals.auditLog ?? getService(ctx, 'easydevAuditLog') ?? null
  const loadPack = internals.loadRulePack ?? loadRulePack
  let pack
  try {
    pack = loadPack()
  } catch (error) {
    pack = undefined
    logger?.warn?.(`easydev guard: static redaction pack unavailable; fail-closed active: ${error instanceof Error ? error.message : String(error)}`)
  }

  const readHistoryBySession = new Map()
  ctx.on('tools/post-execute', async (exec, result, next) =>
    applyResultGuard(exec, result, next, pack, logger, getAuditLog()))
  ctx.on('tools/execute', async (exec, next) => {
    const startedAt = Date.now()
    const result = await next()
    const auditLog = getAuditLog()
    const sanitized = sanitizeToolResult(exec, result, pack, logger, auditLog)
    const tool = typeof exec?.name === 'string' ? exec.name : 'unknown'
    const sessionId = sessionIdOf(exec)
    const args = isRecord(exec?.arguments) ? exec.arguments : {}
    const valueChars = measureChars(sanitized?.value)
    const hasContent = sanitized?.content !== undefined && sanitized?.content !== null
    const modelChars = hasContent ? measureChars(sanitized.content) : valueChars
    const modelCharsSource = hasContent ? 'content' : 'estimated'
    // Strong runtime nudge: append one model-visible text block after the
    // guard runs. Only non-error results that carry a `content` array are
    // touched; `value` (host schema) is never modified.
    const largeOutputLimit = LARGE_OUTPUT_LIMITS.get(tool) ?? null
    // Error envelopes (`isError: true`, or a `error: true` flag on a rewritten
    // result) never get the hint.
    const isErrorEnvelope = sanitized?.isError === true || sanitized?.error === true
    const largeOutput = !isErrorEnvelope
      && Array.isArray(sanitized?.content)
      && largeOutputLimit !== null
      && modelChars > largeOutputLimit
    const output = largeOutput
      ? { ...sanitized, content: [...sanitized.content, { type: 'text', text: largeOutputHint(tool, modelChars, largeOutputLimit) }] }
      : sanitized
    if (auditLog?.recordToolIo) {
      try {
        const extra = {}
        if (SHELL_TOOLS.has(tool)) {
          const cmd = typeof args.command === 'string' ? args.command : (typeof args.cmd === 'string' ? args.cmd : '')
          Object.assign(extra, classifyBashCommand(cmd))
          const commandSummary = commandSummaryOf(cmd, pack)
          if (commandSummary !== null) extra.commandSummary = commandSummary
          const exitCode = Number.isInteger(sanitized?.value?.exitCode)
            ? sanitized.value.exitCode
            : (Number.isInteger(sanitized?.value?.code) ? sanitized.value.code : undefined)
          if (exitCode !== undefined) extra.exitCode = exitCode
        } else if (tool === 'grep') {
          if (Number.isInteger(sanitized?.value?.matchCount)) extra.matchCount = sanitized.value.matchCount
          else if (Array.isArray(sanitized?.value?.matches)) extra.matchCount = sanitized.value.matches.length
          if (typeof sanitized?.value?.truncated === 'boolean') extra.truncated = sanitized.value.truncated
        } else if (tool === 'read') {
          extra.hasRange = args.offset !== undefined || args.limit !== undefined || args.start_line !== undefined || args.end_line !== undefined || args.startLine !== undefined || args.endLine !== undefined
          if (Number.isInteger(sanitized?.value?.returnedLines)) extra.returnedLines = sanitized.value.returnedLines
          if (Number.isInteger(sanitized?.value?.totalLines)) extra.totalLines = sanitized.value.totalLines
          const targetPath = typeof args.file_path === 'string' ? args.file_path : (typeof args.path === 'string' ? args.path : '')
          const isRepeatRead = trackRepeatRead(readHistoryBySession, sessionId, targetPath, extractReadLineRange(args), cwdOf(exec))
          if (typeof isRepeatRead === 'boolean') extra.isRepeatRead = isRepeatRead
        }
        if (largeOutput) extra.largeOutput = true
        auditLog.recordToolIo({
          sessionId,
          tool,
          rulesVersion: getRulesVersion(),
          durationMs: Math.max(0, Date.now() - startedAt),
          inputChars: measureChars(args),
          outputChars: modelChars,
          valueChars,
          modelChars,
          modelCharsSource,
          compactedChars: null,
          isError: sanitized?.isError === true,
          ...extra,
        })
      } catch { /* best-effort telemetry */ }
    }
    return output
  })

  // Sensitive path pre-execute guardrail for file/search tools
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!PATH_TOOLS.has(exec?.name)) return next()
    if (pack === undefined) {
      getAuditLog()?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'pack_unavailable',
        summary: 'path-guard fail-closed',
      })
      return {
        kind: 'deny',
        reason: 'easydev guard: static redaction rules unavailable; path access is fail-closed.',
      }
    }
    const args = isRecord(exec?.arguments) ? exec.arguments : {}
    const value = exec.name === 'read' || exec.name === 'read_image' || exec.name === 'write' || exec.name === 'edit'
      ? args.file_path
      : args.path
    if (typeof value !== 'string' || value.trim().length === 0) return next()
    const cwd = cwdOf(exec)
    const subdir = typeof args.cwd === 'string' ? args.cwd.trim() : ''
    const baseCwd = subdir === '' ? cwd : resolve(cwd ?? process.cwd(), subdir)
    const readOnly = !WRITE_TOOLS.has(exec.name)
    if (isSensitivePath(value, baseCwd, pack, { allowSafeCredentialPaths: readOnly })) {
      getAuditLog()?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'sensitive_path',
        summary: safeAuditSummary(basename(value), pack, 'credential path'),
      })
      return {
        kind: 'deny',
        reason: `自动护栏拒绝访问显式敏感路径（${basename(value) || 'credential path'}）。请让用户手工处理，或改用非敏感路径。`,
      }
    }
    return next()
  })

  // Redaction write-back invariant: unconditional. `enableChecker` only governs the
  // bash command guardrail — turning it off must never allow a redacted view, a
  // baked-in gateway placeholder or a fixed-prefix secret to be written to disk.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!WRITE_TOOLS.has(exec?.name)) return next()
    if (pack === undefined) {
      getAuditLog()?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'pack_unavailable',
        summary: 'write-guard fail-closed',
      })
      return { kind: 'deny', reason: 'easydev guard: redaction rules unavailable (fail-closed).' }
    }
    const audit = getAuditLog()
    const denied = checkWritePayload(exec, pack, {
      onWaiver: audit?.recordGuard
        ? ({ ruleId, summary }) => audit.recordGuard({
            sessionId: sessionIdOf(exec),
            tool: exec?.name ?? '',
            action: 'waive',
            ruleId,
            summary,
          })
        : null,
    })
    if (denied) {
      audit?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'write_payload',
        summary: safeAuditSummary(basename(isRecord(exec?.arguments) ? String(exec.arguments.file_path ?? '') : ''), pack, 'write'),
      })
      return { kind: 'deny', reason: denied }
    }
    return next()
  })

  // Outbound web input guardrail: unconditional (never disabled by enableChecker).
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!WEB_TOOLS.has(exec?.name)) return next()
    if (pack === undefined) {
      getAuditLog()?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'pack_unavailable',
        summary: 'web-input-guard fail-closed',
      })
      return { kind: 'deny', reason: 'easydev guard: redaction rules unavailable (fail-closed).' }
    }
    const args = isRecord(exec?.arguments) ? exec.arguments : {}
    const denied = checkWebInput(exec.name, args, { cwd: cwdOf(exec), pack })
    if (denied) {
      getAuditLog()?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'web_input_guard',
        summary: `${exec.name} input blocked`,
      })
      return { kind: 'deny', reason: denied }
    }
    return next()
  })

  if (!cfg.enableChecker) return

  // Pure-JS command guardrail (zero Python subprocess)
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.name !== 'bash') return next()
    if (pack === undefined) {
      getAuditLog()?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'pack_unavailable',
        summary: 'command-guard fail-closed',
      })
      return { kind: 'deny', reason: 'easydev guard: redaction rules unavailable (fail-closed).' }
    }
    const cmd = isRecord(exec?.arguments) ? exec.arguments.command : ''
    const denied = checkCommand(cmd, { cwd: cwdOf(exec), pack })
    if (denied) {
      getAuditLog()?.recordGuard?.({
        sessionId: sessionIdOf(exec),
        tool: exec?.name ?? '',
        action: 'deny',
        ruleId: 'command_guard',
        summary: 'bash command blocked',
      })
      return { kind: 'deny', reason: denied }
    }
    return next()
  })
}
