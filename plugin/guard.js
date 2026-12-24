/**
 * DSH-Pure lightweight pure-JS guard (`guard.js`).
 *
 * Replaces the external 5,200-line Python `check_command.py` subprocess with a
 * zero-cold-start in-process Node guard, relying on DSH's OS sandbox (Seatbelt)
 * as the backstop for deep interpreter/shell evasion while enforcing:
 *  1. Anti-hang: blocks interactive commands, non-batch `top`, un-timeouted
 *     network/probe commands, and truncated late-stage `</dev/null` pipes.
 *  2. Dangerous operations: blocks disk/device writes, destructive `rm -rf`
 *     outside disposable/temp targets, `find -delete`/`-exec rm`, recursive
 *     root/home `chmod`/`chown`, destructive `git`, and `curl|sh`.
 *  3. Secret & `.env` protection: blocks `.env*` and credential-dir access
 *     across path tools and `bash`, blocks full `env`/`printenv` dumps, scans
 *     commands and `write`/`edit` payloads for secrets, and redacts tool
 *     outputs using `guards/redaction-rules.json` (+ `.sha256`).
 *  4. DSH-Pure contract: blocks direct `bash` invocations of `agy_run.py`.
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-pure-guard'
export const inject = ['tools']

const PACK_FILE = fileURLToPath(new URL('../guards/redaction-rules.json', import.meta.url))
const HASH_FILE = fileURLToPath(new URL('../guards/redaction-rules.sha256', import.meta.url))
const BUNDLED_AGY_RUNNER = fileURLToPath(new URL('../skills/easyagy/scripts/agy_run.py', import.meta.url))

const PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'grep', 'glob'])
const WRITE_TOOLS = new Set(['write', 'edit'])
const LOCAL_CONTENT_TOOLS = new Set([
  'read', 'read_image', 'grep', 'glob', 'bash', 'write', 'edit', 'skill', 'cua_run_code',
])
const WEB_CONTENT_TOOLS = new Set(['web_search', 'web_fetch'])

const CHUNK_SIZE = 32768
const CHUNK_OVERLAP = 4096
const MAX_CMD_DEPTH = 4

// --- DSH-Pure direct agy_run.py bash block ---
const DIRECT_AGY_RUNNER_RE = /(?:^|[\s"'`;&|(\\/<>=:,{}\[\]])agy_run\.py(?:$|[\s"'`;&|)<>=:,{}\[\]])/iu
const DIRECT_AGY_MODULE_RE = /(?:^|[\s"'`;&|(])(?:-[A-Za-z]*m\s*|--module(?:=|\s*))['"]?agy_run(?:$|\.|[\s"'`;&|)<>=])/iu
const DIRECT_AGY_GLOB_RE = /(?:^|[\s"'`;&|(\\/<>=])(?:skills\/easyagy\/scripts\/[^\s"'`;&|)]*\.py|agy_run[*?\[\]][^\s"'`;&|)]*\.py|agy_run\.p[*?\[\]][^\s"'`;&|)]*|agy_[*?\[\]][^\s"'`;&|)]*\.py|agy[*?\[\]][^\s"'`;&|)]*\.py|a[*?\[\]]y_run[^\s"'`;&|)]*\.py|agy_r[*?\[\]]n\.py)(?:$|[\s"'`;&|)<>=])/iu
const READONLY_INSPECT_RE = /^\s*(?:git\s+(?:diff|log|show|grep|blame|status|ls-files)\b|(?:grep|rg|cat|ls|stat|head|tail|wc|file)\b)/u
const PYTHON_INTERPRETER_RE = /(?:^|[\s;&|(])(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)*(?:[^\s;&|]*\/)?(?:python(?:\d+(?:\.\d+)*)?|py)(?:\s|$)/iu
const AGY_RUNNER_MODULE_TOKEN_RE = /(?:^|[\s"'`;&|(\\/<>=:,{}\[\]])agy_run(?:$|[\s"'`;&|)<>=:,{}\[\]])/iu
const EASYAGY_SCRIPTS_PATH_RE = /skills[\\/]+easyagy[\\/]+scripts/iu
const PYTHON_GLOB_SCRIPT_RE = /(?:^|[\s;&|(])python(?:\d+(?:\.\d+)*)?\s+[^\s;&|]*[*?\[\]][^\s;&|]*\.py(?:$|[\s;&|)<>=])/iu
const SCRIPT_GLOB_RE = /(?:^|[\s;&|(])(?:\.\/)?[^\s;&|]*[*?\[\]][^\s;&|]*\.py(?:$|[\s;&|)<>=])/iu
const SHELL_EXECUTION_RE = /(?:^|[\s;&|(])(?:sh|bash|zsh|dash|ksh|source|eval|exec)\b/iu

// --- Lightweight command guard tables ---
const INTERACTIVE_CMDS = new Set([
  'vim', 'vi', 'nano', 'emacs', 'less', 'more', 'htop', 'script', 'telnet', 'ftp',
])
const STDIN_FILTER_CMDS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'jq', 'cat', 'head', 'tail', 'wc',
  'sort', 'uniq', 'cut', 'tr', 'tee', 'xargs',
])
const PREFIX_WRAPPERS = new Set([
  'sudo', 'doas', 'env', 'command', 'exec', 'nohup', 'nice', 'time', 'rtk', 'stdbuf', 'setsid',
])
const SHELL_CMDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
const PIPE_SHELL_TARGETS = new Set([...SHELL_CMDS, 'eval', 'su', 'source', '.'])
const SAFE_DEV_SINKS = new Set(['/dev/null', '/dev/zero', '/dev/stdout', '/dev/stderr', '/dev/tty'])
const DISKUTIL_DESTRUCTIVE = new Set([
  'erasedisk', 'erasevolume', 'eraseoptical', 'partitiondisk', 'reformat',
  'zerodisk', 'randomdisk', 'secureerase', 'mergepartitions', 'splitpartition',
])
const RM_DISPOSABLE_DIRS = new Set([
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.cache',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.vite', '.parcel-cache', '.output', '.eggs',
  '.venv', 'venv', 'node_modules', 'dist', 'build', 'target', 'out', 'htmlcov', 'coverage', 'scratch',
])
const RM_TEMP_ROOTS = ['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp']
const RM_MACOS_TMP_RE = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/.+/u
const RM_TEMP_NAME_RE = /^\.?(?:tmp|temp)(?:[-_.].*)?$/u
const RM_EXPANSION_RE = /[$`*?\[\]{}]/u
const CREDENTIAL_SAFE_READERS = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'stat', 'ls', 'diff'])
const ENV_SENSITIVE_NAME_RE = /(?:SECRET|TOKEN|PASS(?:WD|WORD)?|KEY|AUTH|CRED(?:ENTIAL)?|COOKIE|SESSION|PRIVATE|CERT|SIG(?:NATURE|NING)?|WEBHOOK|DSN|JWT|BEARER|OAUTH|PEM|PROXY|(?:DATABASE|DB|POSTGRES|MYSQL|REDIS|MONGO|AMQP)_?UR[IL]|(?:^|_)PAT(?:$|_))/iu
const ENV_FILTER_ANCHORED_RE = /^\^([A-Za-z_][A-Za-z0-9_]*)=$/u
const INLINE_ENV_LITERAL_RE = /(?<![\w.])\.env(?!\.(?:example|sample|template|dist)\b)(?![A-Za-z0-9_])/iu
const STDIN_DEVNULL_RE = /(?<![<>&0-9])0?<\s*\/dev\/null(?=$|[\s;|&)<>])/u
const ENV_REDIRECT_RE = /(?<![<>&0-9])0?<(?![<&])\s*['"]?([^\s;|&<>()'"]+)/gu
const TIMEOUT_DURATION_RE = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)[smhdSMHD]?$/u
const SECRET_PLACEHOLDERS = new Set(['AKIAIOSFODNN7EXAMPLE'])

function isSimpleReadOnlyInspection(command) {
  if (/[$`|;&><\n]/u.test(command)) return false
  if (/(?:^|\s)(?:-c|--exec|-exec|-e|--output|--ext-diff|--textconv)(?:\s|=|$)/u.test(command)) return false
  return READONLY_INSPECT_RE.test(command)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isDirectAgyRunnerBashCommand(command, bundledRunnerPath = BUNDLED_AGY_RUNNER) {
  if (typeof command !== 'string' || command.trim().length === 0) return false
  const joined = command.replace(/\\\r?\n/gu, '')
  if (isSimpleReadOnlyInspection(joined)) return false
  const unescaped = joined.replace(/\\(.)/gu, '$1')
  const quoteCollapsed = unescaped.replace(/["']/gu, '')
  for (const view of [joined, unescaped, quoteCollapsed]) {
    if (DIRECT_AGY_RUNNER_RE.test(view) || DIRECT_AGY_MODULE_RE.test(view) || DIRECT_AGY_GLOB_RE.test(view)) {
      return true
    }
    if (bundledRunnerPath && view.includes(bundledRunnerPath)) return true
    const hasPython = PYTHON_INTERPRETER_RE.test(view)
    const mentionsRunnerModule = AGY_RUNNER_MODULE_TOKEN_RE.test(view)
    const mentionsScriptsDir = EASYAGY_SCRIPTS_PATH_RE.test(view)
    if (hasPython && mentionsRunnerModule) return true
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
  return Object.freeze({ enableChecker })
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

// ============================================================================
// Lightweight pure-JS command & write guard
// ============================================================================

function splitOutsideQuotes(text, seps) {
  const ordered = [...seps].sort((a, b) => b.length - a.length)
  const parts = []
  let buf = ''
  let quote = null
  let atWordStart = true
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      buf += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < text.length) {
        buf += text.slice(i, i + 2)
        i++
        continue
      }
      buf += ch
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\\' && i + 1 < text.length) {
      buf += text.slice(i, i + 2)
      i++
      atWordStart = false
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      buf += ch
      atWordStart = false
      continue
    }
    if (atWordStart && ch === '#') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl - 1
      atWordStart = true
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '<&' || two === '>&' || two === '&>') {
      buf += two
      i++
      atWordStart = true
      continue
    }
    let matched = null
    for (const sep of ordered) {
      if (text.startsWith(sep, i)) {
        if (sep === '|' && text.startsWith('||', i)) continue
        matched = sep
        break
      }
    }
    if (matched !== null) {
      if (buf.trim()) parts.push(buf.trim())
      buf = ''
      i += matched.length - 1
      atWordStart = true
      continue
    }
    buf += ch
    atWordStart = /\s/u.test(ch) || ';|&()<>'.includes(ch)
  }
  if (buf.trim()) parts.push(buf.trim())
  return parts
}

function tokenize(segment) {
  const tokens = []
  let cur = ''
  let inToken = false
  let quote = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        cur += segment[i + 1]
        i++
      } else if (ch === '"') {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (/\s/u.test(ch)) {
      if (inToken) {
        tokens.push(cur)
        cur = ''
        inToken = false
      }
      continue
    }
    inToken = true
    if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[i + 1]
      i++
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else {
      cur += ch
    }
  }
  if (inToken) tokens.push(cur)
  return tokens
}

function stripRedirects(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^(?:\d*|&)[<>]+$/u.test(a)) {
      i++
      continue
    }
    if (/^(?:\d*|&)[<>]/u.test(a)) continue
    out.push(a)
  }
  return out
}

function unwrapCommand(tokens) {
  let i = 0
  let hasTimeout = false
  let envIndex = -1
  while (i < tokens.length) {
    let tok = tokens[i]
    if (/^(?:\d*|&)[<>]+$/u.test(tok)) {
      i += 2
      continue
    }
    if (/^(?:\d*|&)[<>]/u.test(tok)) {
      i++
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(tok)) {
      i++
      continue
    }
    tok = tok.replace(/^[({!]+/u, '')
    if (!tok) {
      i++
      continue
    }
    const base = basename(tok)
    if (base === 'timeout' || base === 'gtimeout') {
      i++
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i]
        i += (flag === '-k' || flag === '-s' || flag === '--kill-after' || flag === '--signal') ? 2 : 1
      }
      if (i < tokens.length && TIMEOUT_DURATION_RE.test(tokens[i])) {
        const val = Number.parseFloat(tokens[i].replace(/[smhdSMHD]$/u, ''))
        if (Number.isFinite(val) && val > 0) hasTimeout = true
        i++
      }
      continue
    }
    if (PREFIX_WRAPPERS.has(base)) {
      i++
      if (base === 'env') {
        envIndex = i
        while (i < tokens.length && tokens[i].startsWith('-')) {
          const f = tokens[i]
          if (f === '--') { i++; break }
          i += (f === '-u' || f === '-C' || f === '-S' || f === '--unset' || f === '--chdir') ? 2 : 1
        }
        continue
      }
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const f = tokens[i]
        i += (f === '-u' || f === '-g' || f === '-n' || f === '-C') ? 2 : 1
      }
      continue
    }
    return { base, args: tokens.slice(i + 1), hasTimeout, envDump: false }
  }
  const envDump = envIndex >= 0 && !tokens.slice(envIndex).some(t => t === '-h' || t === '--help' || t === '--version')
  return { base: '', args: [], hasTimeout, envDump }
}

function findFixedSecret(text, pack) {
  if (typeof text !== 'string' || text.length === 0 || !pack) return undefined
  for (const rule of pack.fixed) {
    rule.regex.lastIndex = 0
    const match = rule.regex.exec(text)
    if (match && !SECRET_PLACEHOLDERS.has(match[0])) return rule.name
  }
  return undefined
}

function isPositiveNumber(val, integerOnly = false) {
  if (typeof val !== 'string' || val.length === 0) return false
  if (integerOnly) return /^\d+$/u.test(val) && Number.parseInt(val, 10) >= 1
  const n = Number(val)
  return Number.isFinite(n) && n > 0
}

function topIsBatch(args, platform = process.platform) {
  const clean = stripRedirects(args)
  if (platform === 'darwin') {
    for (let i = 0; i < clean.length; i++) {
      const a = clean[i]
      const val = a === '-l' ? clean[i + 1] : (a.startsWith('-l') ? a.slice(2) : undefined)
      if (val !== undefined) return isPositiveNumber(val, true) && Number.parseInt(val, 10) <= 20
    }
    return false
  }
  if (platform === 'linux') {
    let hasB = false
    let validN = false
    for (let i = 0; i < clean.length; i++) {
      const a = clean[i]
      if (a === '--batch' || (a.startsWith('-') && !a.startsWith('--') && a.includes('b'))) hasB = true
      if (a === '-n' || a === '--iterations') {
        const v = clean[i + 1]
        if (isPositiveNumber(v, true) && Number.parseInt(v, 10) <= 20) validN = true
        i++
      } else if (a.startsWith('--iterations=')) {
        const v = a.slice('--iterations='.length)
        if (isPositiveNumber(v, true) && Number.parseInt(v, 10) <= 20) validN = true
      } else if (/^-[^-]*n\d+$/u.test(a)) {
        const v = a.slice(a.indexOf('n') + 1)
        if (isPositiveNumber(v, true) && Number.parseInt(v, 10) <= 20) validN = true
      }
    }
    return hasB && validN
  }
  return false
}

function checkNetworkTimeout(base, args, hasTimeout) {
  if (hasTimeout) return undefined
  if (base === 'ssh' || base === 'scp') {
    return `远程命令 \`${base}\` 必须加外层硬超时（如 \`timeout 30\` / \`gtimeout 30\`），防止阻塞。`
  }
  const specs = {
    curl: { shorts: ['-m'], longs: ['--max-time'], intOnly: false, hint: '`-m 15` / `--max-time 15`' },
    wget: { shorts: ['-T'], longs: ['--timeout'], intOnly: false, hint: '`-T 15` / `--timeout=15`' },
    nc: { shorts: ['-w', '-G'], longs: [], intOnly: false, hint: '`-w 5`' },
    ping: { shorts: ['-c'], longs: [], intOnly: true, hint: '`-c 4`' },
  }
  const spec = specs[base]
  if (!spec) return undefined
  const clean = stripRedirects(args)
  for (let i = 0; i < clean.length; i++) {
    const a = clean[i]
    if (a === '--') break
    if (spec.shorts.includes(a) || spec.longs.includes(a)) {
      if (isPositiveNumber(clean[i + 1], spec.intOnly)) return undefined
      return `网络命令 \`${base}\` 的超时参数必须为正数（如 ${spec.hint}）。`
    }
    for (const s of spec.shorts) {
      if (a.startsWith(s) && a.length > s.length) {
        if (isPositiveNumber(a.slice(s.length), spec.intOnly)) return undefined
        return `网络命令 \`${base}\` 的超时参数必须为正数（如 ${spec.hint}）。`
      }
    }
    for (const l of spec.longs) {
      if (a.startsWith(`${l}=`)) {
        if (isPositiveNumber(a.slice(l.length + 1), spec.intOnly)) return undefined
        return `网络命令 \`${base}\` 的超时参数必须为正数（如 ${spec.hint}）。`
      }
    }
  }
  return `网络命令 \`${base}\` 必须显式设置硬超时（如 ${spec.hint} 或外层 \`timeout\`），防止卡死。`
}

function isStrictSubpath(target, root) {
  const rel = relative(root, target)
  return rel.length > 0 && rel !== '.' && rel !== '..' && !rel.startsWith('..') && !isAbsolute(rel)
}

function isCriticalTarget(raw, cwd) {
  const stripped = raw.trim().replace(/\/+(?:\*+|\.\*)\/*$/u, '') || (raw.trim().startsWith('/') ? '/' : '.')
  if (stripped === '/' || stripped === '~' || stripped === '$HOME' || stripped === '${HOME}' || stripped === '.' || stripped === '..') {
    return true
  }
  if (RM_EXPANSION_RE.test(stripped)) return false
  const resolved = normalizePath(stripped, cwd)
  if (!resolved) return false
  const real = resolvedPathWithSuffix(resolved) ?? resolved
  if (real === '/') return true
  const home = resolve(homedir())
  if (real === home || isStrictSubpath(home, real)) return true
  const cwdReal = resolvedPathWithSuffix(resolve(cwd)) ?? resolve(cwd)
  if (real === cwdReal || isStrictSubpath(cwdReal, real)) return true
  return false
}

function isDisposableRmTarget(raw, cwd, pack) {
  if (!raw || RM_EXPANSION_RE.test(raw)) return false
  const resolved = normalizePath(raw, cwd)
  if (!resolved) return false
  const real = resolvedPathWithSuffix(resolved) ?? resolved
  if (real.split('/').includes('.git')) return false
  if (pack && isSensitivePath(real, cwd, pack, { allowSafeCredentialPaths: false })) return false
  if (RM_MACOS_TMP_RE.test(real) || RM_TEMP_ROOTS.some(r => isStrictSubpath(real, r))) return true
  const cwdReal = resolvedPathWithSuffix(resolve(cwd)) ?? resolve(cwd)
  if (!isStrictSubpath(real, cwdReal)) return false
  const relParts = relative(cwdReal, real).split('/').filter(Boolean)
  return relParts.some(p => RM_DISPOSABLE_DIRS.has(p) || RM_TEMP_NAME_RE.test(p))
}

function checkRm(args, cwd, pack) {
  const clean = stripRedirects(args)
  let recursive = false
  const targets = []
  let afterDash = false
  for (const a of clean) {
    if (!afterDash && a === '--') { afterDash = true; continue }
    if (!afterDash && a.startsWith('-')) {
      if (a === '--recursive' || (!a.startsWith('--') && /[rR]/u.test(a.slice(1)))) recursive = true
      continue
    }
    targets.push(a)
  }
  if (!recursive) return undefined
  for (const t of targets) {
    if (isCriticalTarget(t, cwd)) {
      return `拒绝递归删除根目录、家目录、当前工作目录或其上级 \`${t}\`。`
    }
  }
  if (targets.length > 0 && targets.every(t => isDisposableRmTarget(t, cwd, pack))) return undefined
  return `拒绝递归删除非临时/非可重建目标（${targets.slice(0, 3).join('、') || 'rm -r'}）；如确需删除请由用户手工执行。`
}

function checkDiskAndPerms(base, args, cwd) {
  if (base === 'dd') {
    for (const a of stripRedirects(args)) {
      if (a.startsWith('of=')) {
        const dest = a.slice(3).replace(/^\/+/u, '/')
        if (dest.startsWith('/dev/') && !SAFE_DEV_SINKS.has(dest) && !/^\/dev\/(?:fd|pts|shm)\//u.test(dest)) {
          return `禁止写入磁盘/设备节点 \`${dest}\`。`
        }
      }
    }
  }
  if (base === 'mkfs' || base.startsWith('mkfs.') || base.startsWith('newfs_') || base === 'wipefs' || base === 'blkdiscard') {
    return `禁止格式化或擦除磁盘设备 \`${base}\`。`
  }
  if (base === 'diskutil') {
    const pos = stripRedirects(args).filter(a => !a.startsWith('-')).map(a => a.toLowerCase())
    if (pos[0] && (DISKUTIL_DESTRUCTIVE.has(pos[0]) || pos[0].startsWith('erase') || (pos[0] === 'apfs' && pos[1] && /^(?:delete|erase)/u.test(pos[1])))) {
      return `禁止执行破坏性磁盘操作 \`diskutil ${pos.slice(0, 2).join(' ')}\`。`
    }
  }
  if (base === 'chmod' || base === 'chown' || base === 'chgrp') {
    const clean = stripRedirects(args)
    const recursive = clean.some(a => a === '--recursive' || (a.startsWith('-') && !a.startsWith('--') && a.includes('R')))
    if (recursive) {
      const targets = clean.filter(a => !a.startsWith('-')).slice(1)
      for (const t of targets) {
        if (isCriticalTarget(t, cwd)) return `禁止对根目录/家目录/工作目录递归修改权限或属主 \`${t}\`。`
      }
    }
  }
  return undefined
}

function checkGit(args) {
  const clean = stripRedirects(args)
  let i = 0
  while (i < clean.length && clean[i].startsWith('-')) {
    const f = clean[i]
    i += (f === '-C' || f === '-c' || f === '--git-dir' || f === '--work-tree') ? 2 : 1
  }
  const sub = clean[i]
  if (!sub) return undefined
  const rest = clean.slice(i + 1)
  if (sub === 'reset' && rest.includes('--hard')) return '拒绝执行不可逆的 `git reset --hard`。'
  if (sub === 'clean' && rest.some(a => a === '--force' || (/^-[^-]*f/u.test(a))) && !rest.some(a => a === '--dry-run' || /^-[^-]*n/u.test(a))) {
    return '拒绝执行不可逆的 `git clean -f`。'
  }
  if (sub === 'push' && rest.some(a => a === '--force' || a === '-f' || a.startsWith('--force-with-lease') || (a.startsWith('+') && a.length > 1))) {
    return '拒绝执行强推 `git push --force`。'
  }
  if (sub === 'branch' && (rest.some(a => /^-[^-]*D/u.test(a)) || (rest.some(a => a === '-d' || a === '--delete') && rest.some(a => a === '-f' || a === '--force')))) {
    return '拒绝强制删除分支 `git branch -D`。'
  }
  if (sub === 'rebase' || sub === 'filter-branch') return `拒绝改写提交历史的 \`git ${sub}\`。`
  if (sub === 'stash' && rest.some(a => a === 'drop' || a === 'clear')) return '拒绝不可逆的 `git stash drop/clear`。'
  if (sub === 'worktree' && rest[0] === 'remove' && rest.some(a => a === '-f' || a === '--force')) {
    return '拒绝强制删除工作树 `git worktree remove --force`。'
  }
  return undefined
}

function isSafeEnvPipe(stages, segIdx) {
  if (segIdx + 1 >= stages.length) return false
  const nextTokens = stripRedirects(tokenize(stages[segIdx + 1]))
  if (nextTokens.length === 0) return false
  const cmd = basename(nextTokens[0])
  if (cmd !== 'grep' && cmd !== 'egrep') return false
  const pattern = nextTokens.slice(1).find(t => !t.startsWith('-'))
  if (!pattern) return false
  const m = ENV_FILTER_ANCHORED_RE.exec(pattern)
  return m !== null && !ENV_SENSITIVE_NAME_RE.test(m[1])
}

export function checkCommand(command, { cwd = process.cwd(), pack = loadRulePack(), platform = process.platform, depth = 0 } = {}) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined
  if (depth > MAX_CMD_DEPTH) return '命令嵌套过深，已阻断。'

  const secretHit = findFixedSecret(command, pack)
  if (secretHit) return `命令行包含疑似敏感凭据（${secretHit}），已阻断。`

  const statements = splitOutsideQuotes(command, ['&&', '||', ';', '\n'])
  for (const stmt of statements) {
    const stages = splitOutsideQuotes(stmt, ['|'])
    const stageBases = stages.map(s => unwrapCommand(tokenize(s)).base)
    for (let i = 0; i < stageBases.length; i++) {
      if (stageBases[i] === 'curl' || stageBases[i] === 'wget') {
        if (stageBases.slice(i + 1).some(b => PIPE_SHELL_TARGETS.has(b))) {
          return '拒绝将网络下载内容直接管道交给 shell 执行（`curl|sh`）。'
        }
      }
    }

    for (let segIdx = 0; segIdx < stages.length; segIdx++) {
      const seg = stages[segIdx]
      const tokens = tokenize(seg)
      const { base, args, hasTimeout, envDump } = unwrapCommand(tokens)

      if (segIdx > 0 && STDIN_FILTER_CMDS.has(base) && STDIN_DEVNULL_RE.test(seg)) {
        return `管道非首段的 \`${base}\` 带 \`</dev/null\` 会截断上游输出导致空结果，请移除该重定向。`
      }

      // Check `< .env*` input redirects
      ENV_REDIRECT_RE.lastIndex = 0
      let redir
      while ((redir = ENV_REDIRECT_RE.exec(seg)) !== null) {
        if (pack && testRegex(pack.envFile.regex, redir[1])) {
          return `拒绝重定向读取环境变量文件 \`${redir[1]}\`。`
        }
      }

      if (envDump) {
        if (!isSafeEnvPipe(stages, segIdx)) return '拒绝打印全部环境变量（可能暴露密钥）。'
        continue
      }
      if (!base) continue

      if (base === 'printenv') {
        const vars = stripRedirects(args).filter(a => !a.startsWith('-'))
        if (vars.length === 0) {
          if (!isSafeEnvPipe(stages, segIdx)) return '拒绝打印全部环境变量（可能暴露密钥）。'
        } else if (vars.some(v => ENV_SENSITIVE_NAME_RE.test(v))) {
          return '拒绝读取疑似敏感环境变量。'
        }
      }

      // Recursively inspect `sh -c` / `bash -lc` / `zsh -c`
      if (SHELL_CMDS.has(base)) {
        const cIdx = args.findIndex(a => a === '-c' || /^-[^-]*c$/u.test(a))
        if (cIdx >= 0 && typeof args[cIdx + 1] === 'string') {
          const nested = checkCommand(args[cIdx + 1], { cwd, pack, platform, depth: depth + 1 })
          if (nested) return nested
        }
      }

      // 1. Anti-hang
      if (INTERACTIVE_CMDS.has(base)) {
        return `禁止执行交互式命令 \`${base}\`（会阻塞卡死），请改用非交互替代方案。`
      }
      if (base === 'top' && !topIsBatch(args, platform)) {
        const hint = platform === 'darwin' ? 'macOS 请用 `top -l 1`' : 'Linux 请用 `top -b -n 1`'
        return `禁止无批处理参数执行 \`top\`（${hint}）。`
      }
      const netErr = checkNetworkTimeout(base, args, hasTimeout)
      if (netErr) return netErr

      // 2. Dangerous operations
      const diskErr = checkDiskAndPerms(base, args, cwd)
      if (diskErr) return diskErr
      if (base === 'rm') {
        const rmErr = checkRm(args, cwd, pack)
        if (rmErr) return rmErr
      }
      if (base === 'find') {
        const clean = stripRedirects(args)
        if (clean.includes('-delete')) return '拒绝批量删除命令 `find -delete`。'
        const execIdx = clean.findIndex(a => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir')
        if (execIdx >= 0 && ['rm', 'rmdir', 'shred'].includes(basename(clean[execIdx + 1] ?? ''))) {
          return '拒绝批量删除命令 `find -exec rm`。'
        }
      }
      if (base === 'git') {
        const gitErr = checkGit(args)
        if (gitErr) return gitErr
      }

      // 3. Secrets & .env access via bash
      if ((base.startsWith('python') || base === 'node' || base === 'nodejs') && args.some(a => INLINE_ENV_LITERAL_RE.test(a) || (pack && testRegex(pack.sensitiveDir.regex, a)))) {
        return '拒绝在内联脚本中直接访问 `.env` 或敏感凭据目录。'
      }
      const keyCmd = (base === 'ssh' || base === 'scp') && args.includes('-i') || base === 'ssh-add' || base === 'ssh-keygen'
      if (!keyCmd && pack) {
        const allowSafe = CREDENTIAL_SAFE_READERS.has(base) && !/>/u.test(seg)
        for (const rawArg of stripRedirects(args)) {
          if (rawArg.startsWith('-') || rawArg.includes('://')) continue
          const candidate = rawArg.includes('=') ? rawArg.split('=').slice(1).join('=') : rawArg
          if (!candidate) continue
          if (testRegex(pack.envFile.regex, candidate) || isSensitivePath(candidate, cwd, pack, { allowSafeCredentialPaths: allowSafe })) {
            return `拒绝通过 \`${base}\` 访问敏感文件或凭据目录（\`${basename(candidate) || candidate}\`）。`
          }
        }
      }
    }
  }
  return undefined
}

export function checkWritePayload(exec, pack) {
  const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
  const texts = []
  for (const key of ['content', 'new_string', 'newText', 'ReplacementContent']) {
    if (typeof args[key] === 'string') texts.push(args[key])
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (!isPlainObject(item)) continue
      for (const key of ['new_string', 'newText', 'content', 'ReplacementContent']) {
        if (typeof item[key] === 'string') texts.push(item[key])
      }
      if (Array.isArray(item.lines)) {
        for (const line of item.lines) {
          if (typeof line === 'string') texts.push(line)
        }
      }
    }
  }
  for (const text of texts) {
    const hit = findFixedSecret(text, pack)
    if (hit) return `写入内容包含疑似敏感凭据（${hit}），已阻断。`
  }
  return undefined
}

// ============================================================================
// Output redaction & sensitive path filtering (post-execute / execute)
// ============================================================================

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
          reason: 'DSH-Pure 护栏拒绝经 bash 直接执行 agy_run.py。请改用角色委派工具 delegate_design / delegate_review 与 easyagy_wait / easyagy_cancel。',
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

  if (!cfg.enableChecker) return

  // Pure-JS command & write-content guardrail (zero Python subprocess)
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.name === 'bash') {
      if (pack === undefined) {
        return { kind: 'deny', reason: 'dsh-pure guard: redaction rules unavailable (fail-closed).' }
      }
      const cmd = isPlainObject(exec?.arguments) ? exec.arguments.command : ''
      const denied = checkCommand(cmd, { cwd: cwdOf(exec), pack })
      if (denied) return { kind: 'deny', reason: denied }
      return next()
    }
    if (WRITE_TOOLS.has(exec?.name)) {
      if (pack === undefined) {
        return { kind: 'deny', reason: 'dsh-pure guard: redaction rules unavailable (fail-closed).' }
      }
      const denied = checkWritePayload(exec, pack)
      if (denied) return { kind: 'deny', reason: denied }
      return next()
    }
    return next()
  })
}

export const __testing = Object.freeze({
  BUNDLED_AGY_RUNNER,
  CHUNK_SIZE,
  CHUNK_OVERLAP,
  PATH_TOOLS,
  WRITE_TOOLS,
  LOCAL_CONTENT_TOOLS,
  WEB_CONTENT_TOOLS,
  replacePatternChunked,
  isSafeCredentialTail,
  tokenize,
  splitOutsideQuotes,
  topIsBatch,
})
