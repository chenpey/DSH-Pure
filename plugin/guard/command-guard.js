/**
 * Pure-JS command & write-payload guardrail for DSH-Pure
 * (replaces the external Python `check_command.py` subprocess).
 *
 * Positioning (Goal):
 *  Low-latency heuristic guardrail against accidental LLM mistakes and tool-hang
 *  retry loops:
 *  1. Anti-hang / empty-output retry loops: interactive commands, non-batch `top`,
 *     un-timeouted network/probe commands, late-stage `</dev/null` pipe truncation.
 *  2. Accidental destructive ops: disk/device writes, `rm -rf` outside
 *     disposable/temp targets, `find -delete`/`-exec rm`, recursive root/home
 *     `chmod`/`chown`, destructive `git`, and `curl|sh`.
 *  3. Accidental secret & `.env` exposure across `bash` and `write`/`edit` payloads.
 *  4. DSH-Pure contract: blocks direct `bash` invocations of the bundled runner.
 *
 * Explicit Non-Goal (Security Boundary):
 *  This module is NOT an adversarial security sandbox and deliberately does NOT
 *  implement a full Bash grammar parser (no arithmetic context tracking, heredoc
 *  state machines, `case` pattern syntax, ANSI-C `$'...'` quoting, or `eval`/
 *  wrapper emulation). True execution isolation against adversarial or
 *  prompt-injected commands is enforced by the DSH OS sandbox. Do not expand
 *  heuristic lexers here to chase adversarial shell-grammar corner cases.
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, relative, resolve } from 'node:path'
import { AGY_RUNNER_REL_DIR, BUNDLED_AGY_RUNNER, isPlainObject } from '../lib/shared.js'
import { GATEWAY_PLACEHOLDER_RE, findFixedSecret, loadRulePack, testRegex } from './rules.js'
import { cwdOf, isSensitivePath, isStrictSubpath, normalizePath, resolvedPathWithSuffix } from './path-guard.js'

const MAX_CMD_DEPTH = 4

// --- DSH-Pure direct agy_run.py bash block ---
const escapeRegExpSource = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

// `AGY_RUNNER_REL_DIR` is POSIX-normalized; command strings may use either
// separator, so the flexible form matches `/` or `\` runs between segments.
const AGY_RUNNER_DIR_RE = AGY_RUNNER_REL_DIR.split('/').map(escapeRegExpSource).join('/')
const AGY_RUNNER_DIR_FLEX_RE = AGY_RUNNER_REL_DIR.split('/').map(escapeRegExpSource).join('[\\\\/]+')

const DIRECT_AGY_RUNNER_RE = /(?:^|[\s"'`;&|(\\/<>=:,{}\[\]])agy_run\.py(?:$|[\s"'`;&|)<>=:,{}\[\]])/iu
const DIRECT_AGY_MODULE_RE = /(?:^|[\s"'`;&|(])(?:-[A-Za-z]*m\s*|--module(?:=|\s*))['"]?agy_run(?:$|\.|[\s"'`;&|)<>=])/iu
const DIRECT_AGY_GLOB_RE = new RegExp(
  `(?:^|[\\s"'\`;&|(\\\\/<>=])(?:${AGY_RUNNER_DIR_RE}/[^\\s"'\`;&|)]*\\.py`
  + `|agy_run[*?\\[\\]][^\\s"'\`;&|)]*\\.py`
  + `|agy_run\\.p[*?\\[\\]][^\\s"'\`;&|)]*`
  + `|agy_[*?\\[\\]][^\\s"'\`;&|)]*\\.py`
  + `|agy[*?\\[\\]][^\\s"'\`;&|)]*\\.py`
  + `|a[*?\\[\\]]y_run[^\\s"'\`;&|)]*\\.py`
  + `|agy_r[*?\\[\\]]n\\.py)`
  + `(?:$|[\\s"'\`;&|)<>=])`,
  'iu',
)
const READONLY_INSPECT_RE = /^\s*(?:git\s+(?:diff|log|show|grep|blame|status|ls-files|commit|tag|notes)\b|(?:grep|rg|cat|ls|stat|head|tail|wc|file)\b)/u
const PYTHON_INTERPRETER_RE = /(?:^|[\s;&|(])(?:[^\s;&|]*\/)?(?:python(?:\d+(?:\.\d+)*)?|py)(?:\s|$)/iu
const AGY_RUNNER_MODULE_TOKEN_RE = /(?:^|[\s"'`;&|(\\/<>=:,{}\[\]])agy_run(?:$|[\s"'`;&|)<>=:,{}\[\]])/iu
const PUREAGY_SCRIPTS_PATH_RE = new RegExp(AGY_RUNNER_DIR_FLEX_RE, 'iu')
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
const ENV_REDIRECT_RE = /(?<![<>&0-9])\d*<(?![<&])\s*['"]?([^\s;|&<>()'"]+)/gu
const TIMEOUT_DURATION_RE = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)[smhdSMHD]?$/u
// `ssh -i` names an identity key, and ssh keeps those directly under `.ssh`; a credential
// container such as `~/.aws/credentials` is never an identity key.
const IDENTITY_KEY_PATH_RE = /(?:^|\/)\.ssh\/[^/]+$/u
// Shell separators, quotes and `=` split an argument token into independently checked
// fragments, so a nested quote or separator cannot hide a path spelling from a regex that is
// anchored to the end of the value (`IdentityFile=".env"`, `cat .env;id`, `-oX=~/.aws/x`).
const ARG_FRAGMENT_SPLIT_RE = /[\s"';|&()<>=]+/u

/**
 * True only when `value` normalizes (`~`, `..`, relative) to a file directly under `.ssh`
 * and its symlink-resolved form still does. Normalization is what rejects
 * `~/.ssh/../.aws/credentials`, resolution is what rejects a `.ssh/` entry that links into
 * another credential directory.
 */
function isIdentityKeyPath(value, cwd) {
  const norm = normalizePath(value, cwd)
  if (!norm) return false
  const underSsh = p => IDENTITY_KEY_PATH_RE.test(String(p).replaceAll('\\', '/'))
  if (!underSsh(norm)) return false
  const resolved = resolvedPathWithSuffix(norm)
  return resolved !== undefined && underSsh(resolved)
}

function isSimpleReadOnlyInspection(command) {
  if (/[$`|;&><\n]/u.test(command)) return false
  if (/(?:^|\s)(?:-c|--exec|-exec|-e|--output|--ext-diff|--textconv|--pre|-O|--open-files-in-pager)(?:\s|=|$)/u.test(command)) return false
  return READONLY_INSPECT_RE.test(command)
}

export function isDirectAgyRunnerBashCommand(command, bundledRunnerPath = BUNDLED_AGY_RUNNER) {
  if (typeof command !== 'string' || command.trim().length === 0) return false
  const joined = command.replace(/\\\r?\n/gu, '')
  const unescaped = joined.replace(/\\(.)/gu, '$1')
  const quoteCollapsed = unescaped.replace(/["']/gu, '')
  // Check read-only inspection against all three views so quoted/escaped flags
  // like `rg "--pre"` or `rg --p\re` cannot evade the dangerous-flag denylist.
  if (isSimpleReadOnlyInspection(joined) && isSimpleReadOnlyInspection(unescaped) && isSimpleReadOnlyInspection(quoteCollapsed)) {
    return false
  }
  for (const view of [joined, unescaped, quoteCollapsed]) {
    if (DIRECT_AGY_RUNNER_RE.test(view) || DIRECT_AGY_MODULE_RE.test(view) || DIRECT_AGY_GLOB_RE.test(view)) {
      return true
    }
    if (bundledRunnerPath && view.includes(bundledRunnerPath)) return true
    const hasPython = PYTHON_INTERPRETER_RE.test(view)
    const mentionsRunnerModule = AGY_RUNNER_MODULE_TOKEN_RE.test(view)
    const mentionsScriptsDir = PUREAGY_SCRIPTS_PATH_RE.test(view)
    if (hasPython && mentionsRunnerModule) return true
    if (mentionsScriptsDir && (hasPython || PYTHON_GLOB_SCRIPT_RE.test(view) || SCRIPT_GLOB_RE.test(view) || SHELL_EXECUTION_RE.test(view))) {
      return true
    }
  }
  return false
}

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
    if (two === '<&' || two === '>&' || two === '&>' || (two === '|&' && !seps.includes('|&'))) {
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

/**
 * Lightweight scan for `$(...)` and backtick command substitutions outside
 * single quotes. Intentionally heuristic (no full Bash grammar state machine).
 */
function matchClosingParen(text, openIndex) {
  let depth = 0
  let quote = null
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") { if (ch === "'") quote = null; continue }
    if (ch === '\\') { i++; continue }
    if (quote === '"') { if (ch === '"') quote = null; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function collectCommandSubstitutions(command) {
  const found = []
  let singleQuoted = false
  let doubleQuoted = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (ch === '\\' && !singleQuoted && i + 1 < command.length) { i++; continue }
    if (singleQuoted) { if (ch === "'") singleQuoted = false; continue }
    if (ch === "'" && !doubleQuoted) { singleQuoted = true; continue }
    if (ch === '"') { doubleQuoted = !doubleQuoted; continue }
    if (ch === '$' && command[i + 1] === '(') {
      const end = matchClosingParen(command, i + 1)
      if (end > 0) {
        found.push(command.slice(i + 2, end))
        i = end
      }
      continue
    }
    if (ch === '`') {
      let end = -1
      for (let k = i + 1; k < command.length; k++) {
        if (command[k] === '\\') { k++; continue }
        if (command[k] === '`') { end = k; break }
      }
      if (end > 0) {
        found.push(command.slice(i + 1, end))
        i = end
      }
    }
  }
  return found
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

export function checkCommand(command, { cwd = process.cwd(), pack = undefined, platform = process.platform, depth = 0 } = {}) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined
  if (depth > MAX_CMD_DEPTH) return '命令嵌套过深，已阻断。'
  const activePack = pack === undefined
    ? (() => { try { return loadRulePack() } catch { return null } })()
    : pack

  const secretHit = findFixedSecret(command, activePack)
  if (secretHit) return `命令行包含疑似敏感凭据（${secretHit}），已阻断。`

  // Nested substitutions (`$(...)`, backticks) run as real commands of their own.
  for (const nested of collectCommandSubstitutions(command)) {
    const nestedError = checkCommand(nested, { cwd, pack: activePack, platform, depth: depth + 1 })
    if (nestedError) return nestedError
  }

  const statements = splitOutsideQuotes(command, ['&&', '||', ';', '\n', '&'])
  for (const stmt of statements) {
    const stages = splitOutsideQuotes(stmt, ['|&', '|'])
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

      // Check `< .env*` and `< <sensitive-path>` input redirects
      ENV_REDIRECT_RE.lastIndex = 0
      let redir
      while ((redir = ENV_REDIRECT_RE.exec(seg)) !== null) {
        if (activePack && testRegex(activePack.envFile.regex, redir[1])) {
          return `拒绝重定向读取环境变量文件 \`${redir[1]}\`。`
        }
        if (activePack && isSensitivePath(redir[1], cwd, activePack)) {
          return `拒绝重定向读取敏感凭据路径 \`${redir[1]}\`。`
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

      // Recursively inspect `sh -c` / `bash -lc` / `zsh -c` / `sh -ce`
      if (SHELL_CMDS.has(base)) {
        const cIdx = args.findIndex(a => a === '-c' || /^-[^-]*c[^-]*$/u.test(a))
        if (cIdx >= 0 && typeof args[cIdx + 1] === 'string') {
          const nested = checkCommand(args[cIdx + 1], { cwd, pack: activePack, platform, depth: depth + 1 })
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
        const rmErr = checkRm(args, cwd, activePack)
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
      if ((base.startsWith('python') || base === 'node' || base === 'nodejs') && args.some(a => INLINE_ENV_LITERAL_RE.test(a) || (activePack && testRegex(activePack.sensitiveDir.regex, a)))) {
        return '拒绝在内联脚本中直接访问 `.env` 或敏感凭据目录。'
      }
      // Plan A invariant — no ssh/scp option parsing anywhere:
      //  1. `.env` is checked on every token of `clean` for every command, in every spelling
      //     (the token itself, each fragment split on whitespace/quotes/shell separators/`=`,
      //     and for an option token every suffix starting at a `.`), and is never exempted.
      //  2. `isSensitivePath` is exempted only for (a) `ssh-add`/`ssh-keygen` as a whole and
      //     (b) `clean[1]` of `ssh`/`scp` when `clean[0]` is exactly `-i` and that value is
      //     non-empty, not a flag, and still resolves directly under `.ssh`. Every other
      //     position (`-v -i`, `-p 2222 -i`, `scp -r dist -i`, `- -i`, `-ri -i`), attached
      //     value (`-i<key>`, `-F<path>`) and combined flag (`-vi`) is fail-closed; an
      //     identity key stays usable by putting `-i` first.
      // Residual gap: a remote command string is only scanned as one token, so a literal
      // `.env` spelling inside it (`ssh host "cat .env"`) is denied by the sweep, while a
      // computed or encoded remote path (`ssh host 'cat $(echo .e)nv'`) stays opaque here
      // and is left to the OS sandbox.
      if (activePack) {
        const allowSafe = CREDENTIAL_SAFE_READERS.has(base) && !/>/u.test(seg)
        const deny = target => `拒绝通过 \`${base}\` 访问敏感文件或凭据目录（\`${basename(target) || target}\`）。`
        const clean = stripRedirects(args)
        const isIdentityTool = base === 'ssh-add' || base === 'ssh-keygen'
        // The only identity-key exemption: `ssh`/`scp` whose *first* argument is a standalone
        // `-i` followed by a non-flag value. No option table and no option parsing.
        const identityIndex = (base === 'ssh' || base === 'scp')
          && clean[0] === '-i'
          && typeof clean[1] === 'string'
          && clean[1].length > 0
          && !clean[1].startsWith('-')
          ? 1
          : -1
        // Windows separators must match the pack's `/` boundary.
        const envFileHit = value => testRegex(activePack.envFile.regex, String(value).replaceAll('\\', '/'))
        // 1. `.env` sweep: never exempted, so it runs before any other consideration. The pack
        //    regex is end-anchored, so a quote/separator inside a token (`IdentityFile=".env"`,
        //    `cat .env;id`) hides the hit from the whole-token view; every fragment is tested
        //    on its own and an option token is also probed at each suffix starting at a `.`
        //    (`-vF.env`, `-oIdentityFile=.env`, `-iC:/app/.env`).
        for (const token of clean) {
          const normalized = token.replaceAll('\\', '/')
          const isOption = normalized.startsWith('-')
          for (const view of [normalized, ...normalized.split(ARG_FRAGMENT_SPLIT_RE)]) {
            if (!view) continue
            if (envFileHit(view)) return deny(view)
            if (!isOption) continue
            for (let k = view.indexOf('.'); k >= 0; k = view.indexOf('.', k + 1)) {
              if (envFileHit(view.slice(k))) return deny(view.slice(k))
            }
          }
        }
        // 2. `isSensitivePath`, exempted only by the two cases above.
        const sensitive = view => isSensitivePath(view, cwd, activePack, { allowSafeCredentialPaths: allowSafe })
        for (let i = 0; i < clean.length; i++) {
          const rawArg = clean[i]
          if (rawArg.startsWith('-')) {
            // Option tokens are never exempt. A view that itself starts with `-` is a flag,
            // not a path (`-o` resolved against the cwd is noise), so the value-shaped views
            // are the suffixes that do not start with `-`: `-F<path>`, `-i<key>`,
            // `-oIdentityFile=<path>`, `-o` plus a quoted value, and — once the cwd is a
            // credential directory — a bare relative name such as `-Fcredentials`.
            const normalized = rawArg.replaceAll('\\', '/')
            for (let k = 1; k < normalized.length; k++) {
              const view = normalized.slice(k)
              if (!view || view.startsWith('-')) continue
              if (sensitive(view)) return deny(view)
            }
            continue
          }
          if (rawArg.includes('://')) continue
          if (isIdentityTool) continue
          if (i === identityIndex && isIdentityKeyPath(rawArg, cwd)) continue
          // A non-option token is checked whole *and* after `=`: keeping only the post-`=`
          // part would drop the credential directory of `~/.ssh/key=1`.
          if (sensitive(rawArg)) return deny(rawArg)
          const eq = rawArg.indexOf('=')
          if (eq >= 0) {
            const tail = rawArg.slice(eq + 1)
            if (tail && sensitive(tail)) return deny(tail)
          }
        }
      }
    }
  }
  return undefined
}

/**
 * Known boundary: `bash` redirection / heredoc overwrites never reach `checkWritePayload`.
 */
export function checkWritePayload(exec, pack) {
  const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
  // Skip-only branch: disk stat/read failures or files >2MB never short-circuit the checks below.
  if (exec?.name === 'write'
    && typeof args.content === 'string'
    && typeof args.file_path === 'string'
    && args.file_path.trim().length > 0) {
    // `normalizePath` expands `~` like the path guard does; a plain `resolve` would
    // look up a literal `~/...` under the cwd, find nothing and silently skip the
    // redaction write-back comparison.
    const targetPath = normalizePath(args.file_path, cwdOf(exec))
    let diskText = null
    try {
      if (targetPath !== undefined) {
        const st = statSync(targetPath)
        if (st.isFile() && st.size <= 2 * 1024 * 1024) diskText = readFileSync(targetPath, 'utf8')
      }
    } catch { /* skip the disk comparison only; the payload checks below still run */ }
    if (diskText !== null) {
      const knownNames = new Set(
        [...(pack?.fixed ?? []), ...(pack?.contextual ?? []), pack?.contextualSecret]
          .filter(Boolean)
          .map(r => r.name),
      )
      // `[REDACTED:<Rule>]` multiset per known rule; unknown markers (e.g. doc examples)
      // are ignored, and the literal regex keeps no shared `lastIndex` state.
      const countKnown = text => {
        const counts = new Map()
        for (const m of text.matchAll(/\[REDACTED:([^\]\n]+)\]/gu)) {
          if (knownNames.has(m[1])) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
        }
        return counts
      }
      const payloadCounts = countKnown(args.content)
      const diskCounts = countKnown(diskText)
      for (const [name, count] of payloadCounts) {
        if (count > (diskCounts.get(name) ?? 0)) {
          return '整文件写入会让脱敏标记计数增加，疑似把脱敏视图写回磁盘；请重新读取原始文件，或改用 edit 增量修改。'
        }
      }
    }
  }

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
    // Gateway (Magpie) placeholders are reversible only inside the gateway pipeline; a
    // placeholder baked into a file can never be restored, so refuse to write it.
    if (GATEWAY_PLACEHOLDER_RE.test(text)) {
      return '写入内容包含疑似网关脱敏占位符，写入会把不可还原的占位符固化进文件，已阻断。'
    }
    const hit = findFixedSecret(text, pack)
    if (hit) return `写入内容包含疑似敏感凭据（${hit}），已阻断。`
  }
  return undefined
}
