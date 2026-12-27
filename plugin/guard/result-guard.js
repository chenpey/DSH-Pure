/**
 * Output redaction and sensitive-path filtering for tool results, shared by
 * the `tools/execute` and `tools/post-execute` hooks.
 */
import { isRecord } from '../lib/shared.js'
import { sanitizeContent, sanitizeErrorObject, sanitizeJson } from './rules.js'
import { cwdOf, isSensitivePath } from './path-guard.js'
import { isPathGuardIgnored } from './waiver.js'

const LOCAL_CONTENT_TOOLS = new Set([
  'read', 'read_image', 'grep', 'glob', 'bash', 'write', 'edit', 'skill', 'cua_run_code',
])
const WEB_CONTENT_TOOLS = new Set(['web_search', 'web_fetch'])

function filterSensitivePaths(tool, value, cwd, pack) {
  if ((tool !== 'grep' && tool !== 'glob') || !isRecord(value)) return { value, changed: false }
  let changed = false
  const clone = structuredClone(value)
  if (tool === 'grep' && Array.isArray(clone.matches)) {
    const matches = clone.matches.filter(match =>
      !(isRecord(match) && typeof match.path === 'string' && isSensitivePath(match.path, cwd, pack)))
    if (matches.length !== clone.matches.length) {
      clone.matches = matches
      changed = true
    }
  }
  if (tool === 'glob' && Array.isArray(clone.paths)) {
    const paths = clone.paths.filter(pathItem =>
      !(typeof pathItem === 'string' && isSensitivePath(pathItem, cwd, pack)))
    if (paths.length !== clone.paths.length) {
      clone.paths = paths
      changed = true
    }
  }
  return { value: clone, changed }
}

/**
 * Single decision core for both result hooks. The hooks only adapt envelopes
 * (`withhold` vs `withheldToolResult`, re-render, `additionalContexts`).
 *
 * `candidate` carries what the calling hook considers the tool output:
 *  - `hasValue`: the result exposes a structured `value`
 *  - `value`: that value (only meaningful when `hasValue`)
 *  - `content`: the content blocks to sanitize
 *
 * Returns one of:
 *  - `{ kind: 'unsupported' }`  tool not covered by redaction
 *  - `{ kind: 'unchanged' }`    nothing to redact
 *  - `{ kind: 'withhold', reason }`
 *  - `{ kind: 'value', value, content?, meta? }`  (`content`/`meta` only in `execute` mode)
 *  - `{ kind: 'content', content?, error? }`      (`error` only in `execute` mode; `content` always set in `post-execute` mode)
 */
export function evaluateToolResult({ exec, result, candidate, pack, logger, mode, onWaiver = null }) {
  const tool = exec?.name
  const isLocal = LOCAL_CONTENT_TOOLS.has(tool)
  const isWeb = WEB_CONTENT_TOOLS.has(tool)
  if (!isLocal && !isWeb) return { kind: 'unsupported' }
  if (pack === undefined) return { kind: 'withhold', reason: 'redaction rules are unavailable' }
  let patterns = isLocal ? pack.local : pack.web
  const cwd = cwdOf(exec)
  try {
    const args = isRecord(exec?.arguments) ? exec.arguments : {}
    if (tool === 'read' || tool === 'read_image') {
      const value = candidate.hasValue ? candidate.value : result?.value
      const inputPath = typeof value?.path === 'string' ? value.path : args.file_path
      if (typeof inputPath === 'string' && isSensitivePath(inputPath, cwd, pack)) {
        return { kind: 'withhold', reason: 'sensitive path' }
      }
      if (tool === 'read' && typeof inputPath === 'string' && isPathGuardIgnored(inputPath, cwd)) {
        patterns = pack.web
        if (typeof onWaiver === 'function') {
          onWaiver({ ruleId: 'guard_ignore', summary: 'read contextual rules waived by guard-ignore' })
        }
      }
    }
    if (tool === 'grep' || tool === 'glob') {
      if (typeof args.path === 'string' && isSensitivePath(args.path, cwd, pack, { allowSafeCredentialPaths: true })) {
        return { kind: 'withhold', reason: 'sensitive path' }
      }
    }
    if (candidate.hasValue) {
      const filtered = filterSensitivePaths(tool, candidate.value, cwd, pack)
      const sanitized = sanitizeJson(filtered.value, patterns)
      if (filtered.changed || sanitized.changed) {
        if (mode !== 'execute') return { kind: 'value', value: sanitized.value }
        // `execute` mode owns the rendered envelope: re-render from the
        // sanitized value so redacted text never resurrects in `content`/`meta`.
        let content = sanitizeContent(candidate.content, patterns).content
        let meta
        if (typeof exec?.definition?.output?.render === 'function') {
          content = sanitizeContent(exec.definition.output.render(exec.arguments, sanitized.value), patterns).content
        } else if (filtered.changed) {
          return { kind: 'withhold', reason: 'filtered result could not be re-rendered' }
        }
        if (typeof exec?.definition?.output?.presentationMeta === 'function') {
          meta = exec.definition.output.presentationMeta(exec.arguments, sanitized.value)
        }
        return { kind: 'value', value: sanitized.value, content, meta }
      }
    }
    const sanitizedContent = sanitizeContent(candidate.content, patterns)
    const decision = { kind: 'content' }
    let changed = false
    if (sanitizedContent.changed) {
      decision.content = sanitizedContent.content
      changed = true
    }
    if (mode === 'execute' && result?.isError) {
      const error = sanitizeErrorObject(result.error, patterns)
      if (error !== result.error) {
        decision.error = error
        changed = true
      }
    }
    return changed ? decision : { kind: 'unchanged' }
  } catch (error) {
    logger?.warn?.(`easydev guard withheld a result after redaction error: ${error instanceof Error ? error.message : String(error)}`)
    return { kind: 'withhold', reason: 'redaction failed closed' }
  }
}
