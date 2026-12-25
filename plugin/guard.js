/**
 * DSH-Pure lightweight pure-JS guard (`guard.js`) — thin Cordis assembly layer.
 *
 * Replaces the external 5,200-line Python `check_command.py` subprocess with a
 * zero-cold-start in-process Node guard, relying on DSH's OS sandbox (Seatbelt)
 * as the backstop for deep interpreter/shell evasion. The rules themselves live
 * in `plugin/guard/`:
 *  - `rules.js`         redaction rule pack loading/verification + sanitizers
 *  - `path-guard.js`    sensitive path detection (`.env*`, credential dirs)
 *  - `command-guard.js` anti-hang / dangerous-op / secret bash + write guardrails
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
 * This file only wires the four `tools/*` hooks and adapts their envelopes.
 */
import { basename } from 'node:path'
import { isPlainObject } from './lib/shared.js'
import { loadRulePack, redactText } from './guard/rules.js'
import { cwdOf, isSensitivePath } from './guard/path-guard.js'
import { checkCommand, checkWritePayload, isDirectAgyRunnerBashCommand } from './guard/command-guard.js'
import { evaluateToolResult } from './guard/result-guard.js'

export { checkCommand, checkWritePayload, isDirectAgyRunnerBashCommand, isSensitivePath, loadRulePack, redactText }

export const name = 'dsh-pure-guard'
export const inject = ['tools']

const PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'grep', 'glob'])
const WRITE_TOOLS = new Set(['write', 'edit'])

function normalizeConfig(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('dsh-pure guard config must be an object')
  const enableChecker = config.enableChecker ?? true
  if (typeof enableChecker !== 'boolean') throw new TypeError('dsh-pure guard enableChecker must be a boolean')
  return Object.freeze({ enableChecker })
}

function withhold(reason) {
  return {
    kind: 'block',
    feedback: [{ type: 'text', text: `Result withheld by dsh-pure guard: ${reason}` }],
    info: { name: 'DshPureGuardError', code: 'RESULT_WITHHELD' },
  }
}

function withheldToolResult(reason) {
  const message = `Result withheld by dsh-pure guard: ${reason}`
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, info: { name: 'DshPureGuardError', code: 'RESULT_WITHHELD' } },
  }
}

/** `tools/execute` envelope: returns the (possibly rewritten) tool result. */
function sanitizeToolResult(exec, result, pack, logger) {
  const isObject = result !== null && typeof result === 'object'
  const hasValue = isObject && !result.isError && Object.hasOwn(result, 'value')
  const decision = evaluateToolResult({
    exec,
    result,
    mode: 'execute',
    pack,
    logger,
    candidate: {
      hasValue,
      value: hasValue ? result.value : undefined,
      content: isObject ? result.content : undefined,
    },
  })
  if (decision.kind === 'unsupported' || decision.kind === 'unchanged') return result
  if (decision.kind === 'withhold') return withheldToolResult(decision.reason)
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
async function applyResultGuard(exec, result, next, pack, logger) {
  const decision = await next()
  if (decision.kind !== 'accept') return decision
  const decisionHasValue = Object.hasOwn(decision, 'value')
  const resultHasValue = result !== null && typeof result === 'object' && !result.isError && Object.hasOwn(result, 'value')
  const hasValue = decisionHasValue || resultHasValue
  const outcome = evaluateToolResult({
    exec,
    result,
    mode: 'post-execute',
    pack,
    logger,
    candidate: {
      hasValue,
      value: hasValue ? (decisionHasValue ? decision.value : result.value) : undefined,
      content: decision.content ?? result?.content,
    },
  })
  if (outcome.kind === 'unsupported' || outcome.kind === 'unchanged') return decision
  if (outcome.kind === 'withhold') return withhold(outcome.reason)
  const contexts = decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }
  if (outcome.kind === 'value') return { kind: 'accept', value: outcome.value, ...contexts }
  return { kind: 'accept', content: outcome.content, ...contexts }
}

export function apply(ctx, config = {}, internals = {}) {
  const cfg = normalizeConfig(config)
  const logger = ctx.logger
  const loadPack = internals.loadRulePack ?? loadRulePack
  let pack
  try {
    pack = loadPack()
  } catch (error) {
    pack = undefined
    logger?.warn?.(`dsh-pure guard: static redaction pack unavailable; fail-closed active: ${error instanceof Error ? error.message : String(error)}`)
  }

  ctx.on('tools/post-execute', async (exec, result, next) =>
    applyResultGuard(exec, result, next, pack, logger))
  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    return sanitizeToolResult(exec, result, pack, logger)
  })

  // DSH-Pure exclusive bash pre-execute guardrail: reject direct agy_run.py invocation
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.name === 'bash') {
      const cmd = isPlainObject(exec?.arguments) ? exec.arguments.command : ''
      if (isDirectAgyRunnerBashCommand(cmd)) {
        return {
          kind: 'deny',
          reason: 'DSH-Pure 护栏拒绝经 bash 直接执行 agy_run.py。请改用角色委派工具 delegate_design / delegate_review 与 pureagy_wait / pureagy_cancel。',
        }
      }
    }
    return next()
  })

  // Sensitive path pre-execute guardrail for file/search tools
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!PATH_TOOLS.has(exec?.name)) return next()
    if (pack === undefined) {
      return {
        kind: 'deny',
        reason: 'dsh-pure guard: static redaction rules unavailable; path access is fail-closed.',
      }
    }
    const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
    const value = exec.name === 'read' || exec.name === 'read_image' || exec.name === 'write' || exec.name === 'edit'
      ? args.file_path
      : args.path
    if (typeof value !== 'string' || value.trim().length === 0) return next()
    const cwd = cwdOf(exec)
    const readOnly = exec.name === 'read' || exec.name === 'read_image' || exec.name === 'grep' || exec.name === 'glob'
    if (isSensitivePath(value, cwd, pack, { allowSafeCredentialPaths: readOnly })) {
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
      return { kind: 'deny', reason: 'dsh-pure guard: redaction rules unavailable (fail-closed).' }
    }
    const denied = checkWritePayload(exec, pack)
    if (denied) return { kind: 'deny', reason: denied }
    return next()
  })

  if (!cfg.enableChecker) return

  // Pure-JS command guardrail (zero Python subprocess)
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.name !== 'bash') return next()
    if (pack === undefined) {
      return { kind: 'deny', reason: 'dsh-pure guard: redaction rules unavailable (fail-closed).' }
    }
    const cmd = isPlainObject(exec?.arguments) ? exec.arguments.command : ''
    const denied = checkCommand(cmd, { cwd: cwdOf(exec), pack })
    if (denied) return { kind: 'deny', reason: denied }
    return next()
  })
}
