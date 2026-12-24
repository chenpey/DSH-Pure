/**
 * DSH-Pure automatic guard adapter (`guard.js`).
 *
 * Defaults to the in-repo `guards/check_command.py` and
 * `guards/redaction-rules.json` (+ `.sha256`).
 *
 * Adds the DSH-Pure bash pre-execute guardrail (§4.3):
 *  - Rejects any model `bash` command that attempts to directly invoke
 *    `agy_run.py` (by basename, relative/absolute path, quoted/escaped path,
 *    or python invocation), enforcing that `easyagy` runs go strictly through
 *    Host role tools (`delegate_design` / `delegate_review` + `easyagy_wait` /
 *    `easyagy_cancel`).
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-pure-guard'
export const inject = ['tools']

const BUNDLED_CHECKER = fileURLToPath(new URL('../guards/check_command.py', import.meta.url))
const PACK_FILE = fileURLToPath(new URL('../guards/redaction-rules.json', import.meta.url))
const HASH_FILE = fileURLToPath(new URL('../guards/redaction-rules.sha256', import.meta.url))
const BUNDLED_AGY_RUNNER = fileURLToPath(new URL('../skills/easyagy/scripts/agy_run.py', import.meta.url))

const CHECKER_TOOLS = new Set(['bash', 'write', 'edit'])
const PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'grep', 'glob'])
const LOCAL_CONTENT_TOOLS = new Set([
  'read', 'read_image', 'grep', 'glob', 'bash', 'write', 'edit', 'skill', 'cua_run_code',
])
const WEB_CONTENT_TOOLS = new Set(['web_search', 'web_fetch'])

const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_MAX_OUTPUT_BYTES = 65536
const DEFAULT_PROBE_TIMEOUT_MS = 8000
const CHUNK_SIZE = 32768
const CHUNK_OVERLAP = 4096

// Matches direct invocations of agy_run.py (basename, relative/absolute path,
// redirects, variable assignments, quoted/escaped path, python -m/-um/-magy_run, or globs).
const DIRECT_AGY_RUNNER_RE = /(?:^|[\s"'`;&|(\\/<>=:,{}\[\]])agy_run\.py(?:$|[\s"'`;&|)<>=:,{}\[\]])/iu
const DIRECT_AGY_MODULE_RE = /(?:^|[\s"'`;&|(])(?:-[A-Za-z]*m\s*|--module(?:=|\s*))['"]?agy_run(?:$|\.|[\s"'`;&|)<>=])/iu
const DIRECT_AGY_GLOB_RE = /(?:^|[\s"'`;&|(\\/<>=])(?:skills\/easyagy\/scripts\/[^\s"'`;&|)]*\.py|agy_run[*?\[\]][^\s"'`;&|)]*\.py|agy_run\.p[*?\[\]][^\s"'`;&|)]*|agy_[*?\[\]][^\s"'`;&|)]*\.py|agy[*?\[\]][^\s"'`;&|)]*\.py|a[*?\[\]]y_run[^\s"'`;&|)]*\.py|agy_r[*?\[\]]n\.py)(?:$|[\s"'`;&|)<>=])/iu
const READONLY_INSPECT_RE = /^\s*(?:git\s+(?:diff|log|show|grep|blame|status|ls-files)\b|(?:grep|rg|cat|ls|stat|head|tail|wc|file)\b)/u
// Interpreter invocation, including env/assignment prefixes and absolute paths.
const PYTHON_INTERPRETER_RE = /(?:^|[\s;&|(])(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)*(?:[^\s;&|]*\/)?(?:python(?:\d+(?:\.\d+)*)?|py)(?:\s|$)/iu
// The runner module name without the `.py` suffix (e.g. `python3 -c "import agy_run"`).
const AGY_RUNNER_MODULE_TOKEN_RE = /(?:^|[\s"'`;&|(\\/<>=:,{}\[\]])agy_run(?:$|[\s"'`;&|)<>=:,{}\[\]])/iu
const EASYAGY_SCRIPTS_PATH_RE = /skills[\\/]+easyagy[\\/]+scripts/iu
// `python3 *.py`, `python3 a*.py` — a wildcard script passed directly to Python.
const PYTHON_GLOB_SCRIPT_RE = /(?:^|[\s;&|(])python(?:\d+(?:\.\d+)*)?\s+[^\s;&|]*[*?\[\]][^\s;&|]*\.py(?:$|[\s;&|)<>=])/iu
// Any wildcard Python script path, e.g. `./a*.py` or `*.py` after `cd`.
const SCRIPT_GLOB_RE = /(?:^|[\s;&|(])(?:\.\/)?[^\s;&|]*[*?\[\]][^\s;&|]*\.py(?:$|[\s;&|)<>=])/iu
// Shells or direct execution combined with an easyagy scripts path.
const SHELL_EXECUTION_RE = /(?:^|[\s;&|(])(?:sh|bash|zsh|dash|ksh|source|eval|exec)\b/iu

/**
 * Conservative exemption for simple read-only inspection commands that merely *mention*
 * the runner path (e.g. `git diff -- skills/easyagy/scripts/agy_run.py`). Any shell
 * composition/execution features keep the command blocked.
 */
function isSimpleReadOnlyInspection(command) {
  if (/[$`|;&><\n]/u.test(command)) return false
  if (/(?:^|\s)(?:-c|--exec|-exec|-e|--output|--ext-diff|--textconv)(?:\s|=|$)/u.test(command)) return false
  return READONLY_INSPECT_RE.test(command)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasNul(value) {
  return typeof value === 'string' && value.includes('\0')
}

function validatePathString(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0 || hasNul(value)) {
    throw new TypeError(`dsh-pure guard ${label} must be a non-empty string without NUL`)
  }
  return value
}

/**
 * Returns true if a bash command attempts to directly invoke `agy_run.py`.
 * Only blocks bash tool calls; Host role tools spawn `agy_run.py` directly
 * outside `bash` and are unaffected.
 * Note: static pattern check covers common direct/redirect/quoted/glob/-m forms;
 * arbitrary indirect execution via external scripts cannot be statically decided.
 */
export function isDirectAgyRunnerBashCommand(command, bundledRunnerPath = BUNDLED_AGY_RUNNER) {
  if (typeof command !== 'string' || command.trim().length === 0) return false
  // Join bash line continuations first (e.g. `agy_\<newline>run.py`).
  const joined = command.replace(/\\\r?\n/gu, '')
  if (isSimpleReadOnlyInspection(joined)) return false
  // Collapse simple backslash escapes and intra-word quotes (e.g. agy""_run.py, agy\_run.py)
  const unescaped = joined.replace(/\\(.)/gu, '$1')
  const quoteCollapsed = unescaped.replace(/["']/gu, '')
  for (const view of [joined, unescaped, quoteCollapsed]) {
    if (DIRECT_AGY_RUNNER_RE.test(view) || DIRECT_AGY_MODULE_RE.test(view) || DIRECT_AGY_GLOB_RE.test(view)) {
      return true
    }
    if (bundledRunnerPath && view.includes(bundledRunnerPath)) {
      return true
    }
    const hasPython = PYTHON_INTERPRETER_RE.test(view)
    const mentionsRunnerModule = AGY_RUNNER_MODULE_TOKEN_RE.test(view)
    const mentionsScriptsDir = EASYAGY_SCRIPTS_PATH_RE.test(view)
    // `PYTHONPATH=skills/easyagy/scripts python3 -c "import agy_run"` and
    // `python3 -c "import agy_run"` bypass a `.py`/`-m`-only pattern.
    if (hasPython && mentionsRunnerModule) return true
    // `cd skills/easyagy/scripts && python3 *.py start` and any interpreter /
    // shell / wildcard-script execution that reaches the easyagy scripts dir.
    if (mentionsScriptsDir && (hasPython || PYTHON_GLOB_SCRIPT_RE.test(view) || SCRIPT_GLOB_RE.test(view) || SHELL_EXECUTION_RE.test(view))) {
      return true
    }
  }
  return false
}

export function normalizeConfig(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('dsh-pure guard config must be an object')
  const enableChecker = config.enableChecker ?? true
  if (typeof enableChecker !== 'boolean') throw new TypeError('dsh-pure guard enableChecker must be a boolean')
  const checkerPath = config.checkerPath === undefined ? undefined : validatePathString(config.checkerPath, 'checkerPath')
  const pythonPath = config.pythonPath === undefined ? undefined : validatePathString(config.pythonPath, 'pythonPath')
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) {
    throw new TypeError('dsh-pure guard timeoutMs must be an integer in 1..600000')
  }
  const maxOutputBytes = config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1024 || maxOutputBytes > 4194304) {
    throw new TypeError('dsh-pure guard maxOutputBytes must be an integer in 1024..4194304')
  }
  return Object.freeze({
    enableChecker,
    ...(checkerPath === undefined ? {} : { checkerPath }),
    ...(pythonPath === undefined ? {} : { pythonPath }),
    timeoutMs,
    maxOutputBytes,
  })
}

function compileRule(pattern) {
  if (!isPlainObject(pattern) || typeof pattern.name !== 'string' || typeof pattern.regex !== 'string') {
    throw new Error('dsh-pure redaction rule has invalid shape')
  }
  const flags = typeof pattern.flags === 'string' ? pattern.flags : ''
  return Object.freeze({
    name: pattern.name,
    regex: new RegExp(pattern.regex, flags),
  })
}

export function loadRulePack({ packFile = PACK_FILE, hashFile = HASH_FILE } = {}) {
  const raw = readFileSync(packFile)
  const hashLine = readFileSync(hashFile, 'utf8').trim().split(/\s+/u)[0].toLowerCase()
  if (!/^[0-9a-f]{64}$/u.test(hashLine)) throw new Error('dsh-pure redaction pack hash file is invalid')
  const digest = createHash('sha256').update(raw).digest('hex')
  if (digest !== hashLine) throw new Error('dsh-pure redaction pack hash mismatch')
  const data = JSON.parse(raw.toString('utf8'))
  if (data.version !== '1' || !Array.isArray(data.fixedPrefixPatterns) || !Array.isArray(data.contextualPatterns)) {
    throw new Error('dsh-pure redaction pack has an unsupported schema/version')
  }
  const fixed = data.fixedPrefixPatterns.map(compileRule)
  const contextual = data.contextualPatterns.map(compileRule)
  return Object.freeze({
    version: data.version,
    fixed,
    contextual,
    local: [...fixed, ...contextual],
    web: fixed,
    envFile: compileRule({ name: 'env-file', ...data.envFile }),
    sensitiveDir: compileRule({ name: 'credential-dir', ...data.sensitiveDir }),
    credentialDirNames: new Set((data.credentialDirNames ?? []).map(n => String(n).toLowerCase())),
    safeCredentialPaths: data.safeCredentialPaths ?? {},
  })
}

function testRegex(regex, text) {
  regex.lastIndex = 0
  return regex.test(text)
}

function normalizePath(rawPath, cwd = process.cwd()) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return undefined
  let candidate = rawPath
  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = join(homedir(), candidate.slice(1))
  }
  return isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate)
}

function isSafeCredentialTail(nameStr, tail, pack) {
  const kind = nameStr.toLowerCase()
  const lowerTail = tail.map(part => part.toLowerCase())
  if (kind === '.ssh' && tail.length === 1) {
    const safe = (pack.safeCredentialPaths['.ssh'] ?? [])
      .map(value => String(value).toLowerCase())
      .filter(value => !value.includes('*'))
    return safe.includes(lowerTail[0]) || (lowerTail[0].length > 4 && lowerTail[0].endsWith('.pub'))
  }
  if (kind === '.aws' && tail.length === 1) {
    const safe = (pack.safeCredentialPaths['.aws'] ?? [])
      .map(value => String(value).toLowerCase())
      .filter(value => !value.includes('*'))
    return safe.includes(lowerTail[0])
  }
  return false
}

function pathIsSensitive(candidate, pack, allowSafeCredentialPaths) {
  const normalized = candidate.replaceAll('\\', '/')
  if (testRegex(pack.envFile.regex, normalized)) return true
  const parts = normalized.split('/').filter(Boolean)
  for (let index = 0; index < parts.length; index++) {
    const lower = parts[index].toLowerCase()
    if (pack.credentialDirNames.has(lower)) {
      if (allowSafeCredentialPaths && isSafeCredentialTail(parts[index], parts.slice(index + 1), pack)) continue
      return true
    }
    if (lower === '.config' && index + 1 < parts.length) {
      const next = parts[index + 1].toLowerCase()
      if (next === 'gh' || next === 'gcloud') return true
    }
  }
  return false
}

function resolvedPathWithSuffix(pathStr, depth = 0) {
  if (depth > 16) return undefined
  let probe = pathStr
  const tail = []
  for (;;) {
    try {
      lstatSync(probe)
      break
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return undefined
      tail.unshift(basename(probe))
      probe = parent
    }
  }
  let resolved
  try {
    resolved = realpathSync(probe)
  } catch {
    try {
      const target = readlinkSync(probe)
      const targetPath = resolve(dirname(probe), target)
      resolved = resolvedPathWithSuffix(targetPath, depth + 1)
      if (resolved === undefined) resolved = targetPath
    } catch {
      return undefined
    }
  }
  return tail.length > 0 ? join(resolved, ...tail) : resolved
}

export function isSensitivePath(rawPath, cwd = process.cwd(), pack = loadRulePack(), options = {}) {
  const allowSafeCredentialPaths = options.allowSafeCredentialPaths !== false
  const normalized = normalizePath(rawPath, cwd)
  if (normalized === undefined) return false
  if (pathIsSensitive(normalized, pack, allowSafeCredentialPaths)) return true
  const resolved = resolvedPathWithSuffix(normalized)
  return resolved !== undefined && pathIsSensitive(resolved, pack, allowSafeCredentialPaths)
}

export function buildCheckerPayload(exec) {
  const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
  let input = args
  if (exec?.name === 'edit' && typeof args.new_string === 'string') {
    input = {
      ...args,
      file_path: args.file_path,
      content: args.new_string,
    }
  }
  const payload = {
    toolName: exec?.name,
    input,
    policyProfile: 'auto',
    hostCapabilities: { stdinDevnull: true },
  }
  const cwd = exec?.agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd.length > 0) payload.cwd = cwd
  return payload
}

export async function mapAutoVerdict(verdict, next) {
  if (verdict === undefined) return next()
  switch (verdict?.decision) {
    case 'allow':
      return next()
    case 'deny':
    case 'fix': {
      const reason = typeof verdict.reason === 'string' && verdict.reason
        ? verdict.reason
        : 'dsh-pure auto guard denied the call.'
      const fixed = typeof verdict.fixed_command === 'string' ? verdict.fixed_command : ''
      if (!fixed) return { kind: 'deny', reason }
      return {
        kind: 'deny',
        reason: `${reason}\n修复后的完整命令：${fixed}\n预执行钩子不能改写已记录/已展示的参数；请按修复后的命令重新调用。`,
      }
    }
    case 'force_ask':
      return {
        kind: 'deny',
        reason: 'dsh-pure auto guard returned force_ask, violating the automatic profile contract (fail-closed).',
      }
    default:
      return {
        kind: 'deny',
        reason: `dsh-pure auto guard returned unknown decision ${JSON.stringify(verdict?.decision)} (fail-closed).`,
      }
  }
}

function replacePatternChunked(text, regex, replacement) {
  if (text.length === 0) return text
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  const global = new RegExp(regex.source, flags)
  const matches = []
  let position = 0
  while (position < text.length) {
    const scanStart = Math.max(0, position - CHUNK_OVERLAP)
    let windowEnd = Math.min(text.length, position + CHUNK_SIZE + CHUNK_OVERLAP)
    let found = []
    for (;;) {
      const window = text.slice(scanStart, windowEnd)
      global.lastIndex = 0
      found = []
      let extend = false
      let match
      while ((match = global.exec(window)) !== null) {
        if (match[0].length === 0) {
          global.lastIndex++
          continue
        }
        const start = scanStart + match.index
        const end = start + match[0].length
        const lastEnd = matches.at(-1)?.end ?? 0
        if (start < Math.max(position, lastEnd)) {
          if (scanStart > 0 && start < position && start >= lastEnd) global.lastIndex = match.index + 1
          continue
        }
        if (end === windowEnd && windowEnd < text.length) {
          extend = true
          break
        }
        found.push({ start, end })
      }
      if (!extend) break
      windowEnd = Math.min(text.length, windowEnd + CHUNK_OVERLAP)
    }
    for (const match of found) {
      if (match.start >= (matches.at(-1)?.end ?? 0)) matches.push(match)
    }
    position += CHUNK_SIZE
  }
  if (matches.length === 0) return text
  let output = ''
  let last = 0
  for (const match of matches) {
    output += text.slice(last, match.start) + replacement
    last = match.end
  }
  return output + text.slice(last)
}

export function redactText(text, patterns) {
  if (typeof text !== 'string' || text.length === 0) return text
  let output = text
  for (const pattern of patterns) {
    output = replacePatternChunked(output, pattern.regex, `[REDACTED:${pattern.name}]`)
  }
  return output
}

function sanitizeJson(value, patterns) {
  if (typeof value === 'string') {
    const text = redactText(value, patterns)
    return { value: text, changed: text !== value }
  }
  if (Array.isArray(value)) {
    let changed = false
    const items = value.map(item => {
      const result = sanitizeJson(item, patterns)
      if (result.changed) changed = true
      return result.value
    })
    return { value: changed ? items : value, changed }
  }
  if (isPlainObject(value)) {
    let changed = false
    const output = {}
    for (const [key, child] of Object.entries(value)) {
      const result = sanitizeJson(child, patterns)
      if (result.changed) changed = true
      output[key] = result.value
    }
    return { value: changed ? output : value, changed }
  }
  return { value, changed: false }
}

function sanitizeContent(content, patterns) {
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const output = content.map(block => {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      const text = redactText(block.text, patterns)
      if (text !== block.text) {
        changed = true
        return { ...block, text }
      }
    }
    return block
  })
  return { content: changed ? output : content, changed }
}

function filterSensitivePaths(tool, value, cwd, pack) {
  if ((tool !== 'grep' && tool !== 'glob') || !isPlainObject(value)) return { value, changed: false }
  let changed = false
  const clone = structuredClone(value)
  if (tool === 'grep' && Array.isArray(clone.matches)) {
    const matches = clone.matches.filter(match =>
      !(isPlainObject(match) && typeof match.path === 'string' && isSensitivePath(match.path, cwd, pack)))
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

function cwdOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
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

function sanitizeErrorObject(error, patterns) {
  if (!isPlainObject(error)) return error
  const sanitized = sanitizeJson(error, patterns)
  return sanitized.changed ? sanitized.value : error
}

function sanitizeToolResult(exec, result, pack, logger) {
  const tool = exec?.name
  const isLocal = LOCAL_CONTENT_TOOLS.has(tool)
  const isWeb = WEB_CONTENT_TOOLS.has(tool)
  if (!isLocal && !isWeb) return result
  if (pack === undefined) return withheldToolResult('redaction rules are unavailable')
  const patterns = isLocal ? pack.local : pack.web
  const cwd = cwdOf(exec)
  try {
    const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
    if (tool === 'read' || tool === 'read_image') {
      const value = result?.value
      const inputPath = typeof value?.path === 'string' ? value.path : args.file_path
      if (typeof inputPath === 'string' && isSensitivePath(inputPath, cwd, pack)) {
        return withheldToolResult('sensitive path')
      }
    }
    if (tool === 'grep' || tool === 'glob') {
      if (typeof args.path === 'string' && isSensitivePath(args.path, cwd, pack, { allowSafeCredentialPaths: true })) {
        return withheldToolResult('sensitive path')
      }
    }
    if (result === null || typeof result !== 'object') return result
    if (!result.isError && Object.hasOwn(result, 'value')) {
      const filtered = filterSensitivePaths(tool, result.value, cwd, pack)
      const sanitized = sanitizeJson(filtered.value, patterns)
      if (filtered.changed || sanitized.changed) {
        const value = sanitized.value
        let content = sanitizeContent(result.content, patterns).content
        let meta
        if (typeof exec?.definition?.output?.render === 'function') {
          content = exec.definition.output.render(exec.arguments, value)
          content = sanitizeContent(content, patterns).content
        } else if (filtered.changed) {
          return withheldToolResult('filtered result could not be re-rendered')
        }
        if (typeof exec?.definition?.output?.presentationMeta === 'function') {
          meta = exec.definition.output.presentationMeta(exec.arguments, value)
        }
        const { meta: _oldMeta, content: _oldContent, ...rest } = result
        return {
          ...rest,
          value,
          ...(content === undefined ? {} : { content }),
          ...(meta === undefined ? {} : { meta }),
        }
      }
    }
    const sanitizedContent = sanitizeContent(result.content, patterns)
    let output = sanitizedContent.changed ? { ...result, content: sanitizedContent.content } : result
    if (result.isError) {
      const error = sanitizeErrorObject(result.error, patterns)
      if (error !== result.error) output = { ...output, error }
    }
    return output
  } catch (error) {
    logger?.warn?.(`dsh-pure guard withheld a result after redaction error: ${error instanceof Error ? error.message : String(error)}`)
    return withheldToolResult('redaction failed closed')
  }
}

async function applyResultGuard(exec, result, next, pack, logger) {
  const decision = await next()
  if (decision.kind !== 'accept') return decision
  const tool = exec?.name
  const isLocal = LOCAL_CONTENT_TOOLS.has(tool)
  const isWeb = WEB_CONTENT_TOOLS.has(tool)
  if (!isLocal && !isWeb) return decision
  if (pack === undefined) return withhold('redaction rules are unavailable')
  const patterns = isLocal ? pack.local : pack.web
  const cwd = cwdOf(exec)
  try {
    const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
    if (tool === 'read' || tool === 'read_image') {
      const value = Object.hasOwn(decision, 'value') ? decision.value : result?.value
      const inputPath = typeof value?.path === 'string' ? value.path : args.file_path
      if (typeof inputPath === 'string' && isSensitivePath(inputPath, cwd, pack)) {
        return withhold('sensitive path')
      }
    }
    if (tool === 'grep' || tool === 'glob') {
      if (typeof args.path === 'string' && isSensitivePath(args.path, cwd, pack, { allowSafeCredentialPaths: true })) {
        return withhold('sensitive path')
      }
    }
    const hasValue = Object.hasOwn(decision, 'value')
      || (result !== null && typeof result === 'object' && !result.isError && Object.hasOwn(result, 'value'))
    if (hasValue) {
      const value = Object.hasOwn(decision, 'value') ? decision.value : result.value
      const filtered = filterSensitivePaths(tool, value, cwd, pack)
      const sanitized = sanitizeJson(filtered.value, patterns)
      if (filtered.changed || sanitized.changed) {
        return {
          kind: 'accept',
          value: sanitized.value,
          ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
        }
      }
    }
    const finalContent = decision.content ?? result?.content
    const sanitized = sanitizeContent(finalContent, patterns)
    if (!sanitized.changed) return decision
    return {
      kind: 'accept',
      content: sanitized.content,
      ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
    }
  } catch (error) {
    logger?.warn?.(`dsh-pure guard withheld a result after redaction error: ${error instanceof Error ? error.message : String(error)}`)
    return withhold('redaction failed closed')
  }
}

function checkerPathOf(cfg, env = process.env) {
  return cfg.checkerPath
    ?? env.DSH_PURE_CHECKER_PATH
    ?? env.EASYAI_CHECK_COMMAND
    ?? BUNDLED_CHECKER
}

function parsePythonVersion(text) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text))
  return match === null ? undefined : { major: Number(match[1]), minor: Number(match[2]) }
}

export function resolveRuntimePython({
  platform = process.platform,
  runtimeRoot,
  dshHome = process.env.DSH_HOME,
  home = homedir(),
  exists = existsSync,
} = {}) {
  const root = runtimeRoot ?? join(dshHome && dshHome.trim().length > 0 ? dshHome : join(home, '.dsh'), 'dsh-runtimes', 'dsh-primary-runtime')
  let info
  try {
    info = JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8'))
  } catch {
    return undefined
  }
  const version = parsePythonVersion(info?.python)
  const versionName = version === undefined ? undefined : `python${version.major}.${version.minor}`
  const names = platform === 'win32'
    ? [
        ...(versionName === undefined ? [] : [`dependencies/python/${versionName}.exe`]),
        'dependencies/python/python.exe',
        'dependencies/python/Scripts/python.exe',
        'dependencies/python/bin/python.exe',
      ]
    : [
        ...(versionName === undefined ? [] : [`dependencies/python/bin/${versionName}`]),
        'dependencies/python/bin/python3',
      ]
  for (const nameItem of names) {
    const candidate = join(root, ...nameItem.split('/'))
    if (exists(candidate)) return candidate
  }
  return undefined
}

export function pythonCandidates(cfg, options = {}) {
  const env = options.env ?? process.env
  const candidates = []
  const add = value => {
    if (typeof value === 'string' && value.length > 0 && !candidates.includes(value)) candidates.push(value)
  }
  add(cfg.pythonPath)
  add(env.DSH_PURE_PYTHON_PATH)
  add(resolveRuntimePython(options))
  add(options.platform === 'win32' ? 'python' : 'python3')
  add('python')
  return candidates
}

function parseCheckerResult(stdout) {
  const raw = stdout.trim()
  if (raw === '') return { kind: 'allow' }
  try {
    const value = JSON.parse(raw)
    if (!isPlainObject(value) || typeof value.decision !== 'string') {
      return { kind: 'error', message: 'checker JSON has no string decision' }
    }
    return { kind: 'verdict', verdict: value }
  } catch {
    return { kind: 'error', message: 'checker output is not valid JSON' }
  }
}

// shortcut: each guarded bash/write/edit call currently cold-starts Python
// (probeChecker at plugin load; runChecker per call). This is bounded by
// timeoutMs/maxOutputBytes and keeps the checker zero-state; if profiling shows
// edit-heavy latency, evolve this to a persistent JSON-RPC worker.
function runChecker(cfg, payload, signal) {
  return new Promise(resolvePromise => {
    let settled = false
    let timedOut = false
    let overflow = false
    let total = 0
    const out = []
    const err = []
    let timer = null
    let child = null
    const finish = result => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolvePromise(result)
    }
    const kill = () => {
      if (child === null || child.killed) return
      try { child.kill('SIGKILL') } catch {}
    }
    const onAbort = () => {
      kill()
      finish({ kind: 'cancel' })
    }
    if (signal?.aborted) {
      finish({ kind: 'cancel' })
      return
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    try {
      child = spawn(cfg.pythonPath, [cfg.checkerPath, '--mode', 'json'], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      finish({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
      return
    }
    timer = setTimeout(() => {
      timedOut = true
      kill()
    }, cfg.timeoutMs)
    timer.unref?.()
    child.stdout.on('data', chunk => {
      total += chunk.length
      if (total > cfg.maxOutputBytes) {
        overflow = true
        kill()
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', chunk => {
      if (err.reduce((sum, item) => sum + item.length, 0) < 4096) err.push(chunk)
    })
    child.on('error', error => finish({ kind: 'error', message: error instanceof Error ? error.message : String(error) }))
    child.on('close', (code, signalName) => {
      if (signal?.aborted) {
        finish({ kind: 'cancel' })
        return
      }
      if (timedOut) {
        finish({ kind: 'error', message: `checker timed out after ${cfg.timeoutMs}ms` })
        return
      }
      if (overflow) {
        finish({ kind: 'error', message: `checker output exceeded ${cfg.maxOutputBytes} bytes` })
        return
      }
      if (code !== 0) {
        const stderr = Buffer.concat(err).toString('utf8').trim().slice(0, 500)
        finish({
          kind: 'error',
          message: `checker exited ${code === null ? `by signal ${signalName}` : `with code ${code}`}${stderr ? `: ${stderr}` : ''}`,
        })
        return
      }
      finish(parseCheckerResult(Buffer.concat(out).toString('utf8')))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
  })
}

function probeChecker(cfg) {
  const payload = {
    toolName: 'bash',
    input: { command: '$CMD' },
    policyProfile: 'auto',
    hostCapabilities: { stdinDevnull: true },
  }
  const probe = spawnSync(cfg.pythonPath, [cfg.checkerPath, '--mode', 'json'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: cfg.probeTimeoutMs,
    maxBuffer: cfg.maxOutputBytes + 1,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (probe.error) return { ok: false, reason: probe.error.code ?? probe.error.message }
  if (probe.signal) return { ok: false, reason: `signal ${probe.signal}` }
  if (probe.status !== 0) return { ok: false, reason: `exit ${probe.status}` }
  const out = (probe.stdout ?? '').trim()
  if (out === '') return { ok: true }
  try {
    const parsed = JSON.parse(out)
    return { ok: false, reason: `auto profile probe returned ${String(parsed?.decision)}` }
  } catch {
    return { ok: false, reason: 'auto profile probe returned invalid JSON' }
  }
}

export function apply(ctx, config = {}, internals = {}) {
  const cfg = { ...normalizeConfig(config), probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS }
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
          reason: 'DSH-Pure 护栏拒绝经 bash 直接执行 agy_run.py。请改用角色委派工具 delegate_design / delegate_review 与 easyagy_wait / easyagy_cancel。',
        }
      }
    }
    return next()
  })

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

  if (!cfg.enableChecker) return

  const registerCheckerFailClosed = reason => {
    logger?.warn?.(`dsh-pure auto guard fail-closed: ${reason}`)
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (!CHECKER_TOOLS.has(exec?.name)) return next()
      return { kind: 'deny', reason: `dsh-pure auto guard unavailable (fail-closed): ${reason}` }
    })
  }

  let checkerPath
  let active
  const attempts = []
  try {
    checkerPath = checkerPathOf(cfg)
  } catch (error) {
    registerCheckerFailClosed(`cannot resolve checker path: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  if (!existsSync(checkerPath)) {
    registerCheckerFailClosed(`checker not found at ${checkerPath}`)
    return
  }
  for (const pythonPath of pythonCandidates(cfg, { env: process.env })) {
    const candidate = { ...cfg, pythonPath, checkerPath, probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS }
    const result = probeChecker(candidate)
    if (result.ok) {
      active = candidate
      break
    }
    attempts.push(`${pythonPath}: ${result.reason}`)
  }
  if (active === undefined) {
    registerCheckerFailClosed(`no usable Python/checker with automatic profile (${attempts.join('; ') || 'none'})`)
    return
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!CHECKER_TOOLS.has(exec?.name)) return next()
    const result = await runChecker(active, buildCheckerPayload(exec), exec.signal)
    if (result.kind === 'allow') return mapAutoVerdict(result.verdict, next)
    if (result.kind === 'cancel') return { kind: 'cancel' }
    if (result.kind === 'error') {
      return { kind: 'deny', reason: `dsh-pure auto guard failed closed: ${result.message}` }
    }
    if (result.kind === 'verdict') return mapAutoVerdict(result.verdict, next)
    return { kind: 'deny', reason: 'dsh-pure auto guard failed closed: unknown result' }
  })
}

export const __testing = Object.freeze({
  BUNDLED_CHECKER,
  BUNDLED_AGY_RUNNER,
  CHUNK_SIZE,
  CHUNK_OVERLAP,
  CHECKER_TOOLS,
  PATH_TOOLS,
  LOCAL_CONTENT_TOOLS,
  WEB_CONTENT_TOOLS,
  checkerPathOf,
  parseCheckerResult,
  runChecker,
  probeChecker,
  replacePatternChunked,
  isSafeCredentialTail,
})
