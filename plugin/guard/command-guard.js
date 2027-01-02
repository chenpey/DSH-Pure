/**
 * Pure-JS command guardrail for EasyDev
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
 *  3. Accidental secret exposure on the `bash` surface (`write`/`edit` payloads
 *     are guarded separately in `./write-guard.js`).
 *
 * Explicit Non-Goal (Security Boundary):
 *  This module is NOT an adversarial security sandbox and deliberately does NOT
 *  implement a full Bash grammar parser (no arithmetic context tracking, heredoc
 *  state machines, `case` pattern syntax, ANSI-C `$'...'` quoting, or `eval`/
 *  wrapper emulation). True execution isolation against adversarial or
 *  prompt-injected commands is enforced by the DSH OS sandbox. Do not expand
 *  heuristic lexers here to chase adversarial shell-grammar corner cases.
 */
import { homedir } from 'node:os'
import { basename, relative, resolve } from 'node:path'
import { findFixedSecret, loadRulePack, testRegex } from './rules.js'
import { expandHomePath, isSensitivePath, isStrictSubpath, normalizePath, resolvedPathWithSuffix } from './path-guard.js'

const MAX_CMD_DEPTH = 4

// Read-only git subcommands permitted for dev subagents under G-Git.
// `symbolic-ref` is deliberately omitted because it can mutate refs.
export const DEV_GIT_SUBCOMMANDS = Object.freeze(new Set([
  'diff', 'log', 'show', 'status', 'grep', 'blame', 'ls-files',
  'rev-parse', 'describe', 'rev-list', 'merge-base', 'ls-tree',
  'check-ignore', 'cat-file', 'shortlog',
]))
const GIT_TWO_TOKEN_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix'])
const GIT_OUTPUT_OPT_SUBCMDS = new Set(['diff', 'log', 'show'])
const AGY_PROBE_FLAGS = new Set(['--version', '--help', '-V', '-v', '-h'])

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
const SHORT_C_FLAG_RE = /^-[a-zA-Z]*c[a-zA-Z]*$/u
const SHELL_VALUE_FLAGS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file'])
const PIPE_SHELL_TARGETS = new Set([...SHELL_CMDS, 'eval', 'su', 'source', '.'])
const SAFE_DEV_SINKS = new Set(['/dev/null', '/dev/zero', '/dev/stdout', '/dev/stderr', '/dev/tty'])
const DISKUTIL_DESTRUCTIVE = new Set([
  'erasedisk', 'erasevolume', 'eraseoptical', 'partitiondisk', 'reformat',
  'zerodisk', 'randomdisk', 'secureerase', 'mergepartitions', 'splitpartition',
])
const RM_DISPOSABLE_DIRS = new Set([
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.cache',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.vite', '.parcel-cache', '.output', '.eggs',
  '.venv', 'venv', 'node_modules', 'dist', 'build', 'target', 'out', 'htmlcov', 'coverage',
  'test-results', 'playwright-report', 'scratch',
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
// Standalone redirect operators (own token) skip the following target token; `>|` is Bash's
// noclobber-override redirect and must swallow its target like `>` does. Attached forms
// (`>.env`, `>|out.txt`) carry the target in the same token and are skipped on their own.
const STANDALONE_REDIRECT_RE = /^(?:\d*|&)(?:[<>]+|>\|)$/u
const ATTACHED_REDIRECT_RE = /^(?:\d*|&)[<>]/u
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
  const expanded = expandHomePath(value)
  const norm = normalizePath(value, cwd)
  if (!expanded || !norm) return false
  const underSsh = p => IDENTITY_KEY_PATH_RE.test(String(p).replaceAll('\\', '/'))
  if (!underSsh(norm)) return false
  const resolved = resolvedPathWithSuffix(expanded, { baseDir: cwd })
  return resolved !== undefined && underSsh(resolved)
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
    // `>|` is Bash's noclobber-override redirect operator, not a pipe: keep the pair in
    // one statement so the redirect target is still visible to the output-redirect scan.
    if (two === '<&' || two === '>&' || two === '&>' || two === '>|' || (two === '|&' && !seps.includes('|&'))) {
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

function extractShellInlineCommand(args) {
  let cIdx = -1
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (typeof a !== 'string') return null
    if (a === '--' || a === '-') return null
    if (SHELL_VALUE_FLAGS.has(a)) {
      i++
      continue
    }
    if (SHORT_C_FLAG_RE.test(a)) {
      cIdx = i
      break
    }
    if (!a.startsWith('-') && !a.startsWith('+')) return null
  }
  if (cIdx < 0) return null
  let i = cIdx + 1
  while (i < args.length) {
    const a = args[i]
    if (typeof a !== 'string') return null
    if (a === '--' || a === '-') {
      i++
      break
    }
    if (SHELL_VALUE_FLAGS.has(a)) {
      i += 2
      continue
    }
    if (a.length > 1 && (a.startsWith('-') || a.startsWith('+'))) {
      i++
      continue
    }
    break
  }
  return typeof args[i] === 'string' ? args[i] : null
}

function stripRedirects(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (STANDALONE_REDIRECT_RE.test(a)) {
      i++
      continue
    }
    if (ATTACHED_REDIRECT_RE.test(a)) continue
    out.push(a)
  }
  return out
}

/**
 * Extract output redirect target paths (`>`, `>>`, `>|`, `2>`, `&>`, `&>>`, `>&word`, `<>`) from
 * a single shell segment outside quotes, ignoring fd duplications (`2>&1`, `>&2`, `>&-`).
 */
function extractOutputRedirectTargets(segment) {
  const targets = []
  let quote = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") { if (ch === "'") quote = null; continue }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\\') { i++; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    let opEnd = -1
    let isFdDupForm = false
    if (ch === '&' && segment[i + 1] === '>') {
      opEnd = segment[i + 2] === '>' ? i + 3 : i + 2
    } else if (ch === '>') {
      if (segment[i + 1] === '&') {
        opEnd = i + 2
        isFdDupForm = true
      } else {
        opEnd = (segment[i + 1] === '>' || segment[i + 1] === '|') ? i + 2 : i + 1
      }
    }
    if (opEnd < 0) continue
    let j = opEnd
    while (j < segment.length && /\s/u.test(segment[j])) j++
    let target = ''
    let tq = null
    while (j < segment.length) {
      const c = segment[j]
      if (tq === "'") {
        if (c === "'") tq = null
        else target += c
        j++
        continue
      }
      if (tq === '"') {
        if (c === '\\' && j + 1 < segment.length) { target += segment[j + 1]; j += 2; continue }
        if (c === '"') tq = null
        else target += c
        j++
        continue
      }
      if (/\s/u.test(c) || ';|&()<>'.includes(c)) break
      if (c === '\\' && j + 1 < segment.length) { target += segment[j + 1]; j += 2; continue }
      if (c === "'" || c === '"') { tq = c; j++; continue }
      target += c
      j++
    }
    if (target.length > 0 && !(isFdDupForm && /^(?:\d+|-)$/u.test(target))) {
      targets.push(target)
    }
    i = j - 1
  }
  return targets
}

/**
 * Extract input redirect target paths (`<`, `0<`, `3<`, …) from a single shell segment
 * outside quotes with the same quote/backslash semantics as the output scanner. Here-doc /
 * here-string runs (`<<`, `<<<`), fd duplications (`<&`) and read-write redirects (`<>`,
 * still covered by the output scanner) are not input redirect reads.
 */
function extractInputRedirectTargets(segment) {
  const targets = []
  let quote = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") { if (ch === "'") quote = null; continue }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\\') { i++; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch !== '<') continue
    if (segment[i + 1] === '<') {
      while (segment[i + 1] === '<') i++
      continue
    }
    if (segment[i + 1] === '&' || segment[i + 1] === '>') continue
    let j = i + 1
    while (j < segment.length && /\s/u.test(segment[j])) j++
    let target = ''
    let tq = null
    while (j < segment.length) {
      const c = segment[j]
      if (tq === "'") {
        if (c === "'") tq = null
        else target += c
        j++
        continue
      }
      if (tq === '"') {
        if (c === '\\' && j + 1 < segment.length) { target += segment[j + 1]; j += 2; continue }
        if (c === '"') tq = null
        else target += c
        j++
        continue
      }
      if (/\s/u.test(c) || ';|&()<>'.includes(c)) break
      if (c === '\\' && j + 1 < segment.length) { target += segment[j + 1]; j += 2; continue }
      if (c === "'" || c === '"') { tq = c; j++; continue }
      target += c
      j++
    }
    if (target.length > 0) targets.push(target)
    i = j - 1
  }
  return targets
}

/**
 * Local path candidates of a `file://` URL (protocol header, `localhost` host, query/fragment,
 * percent-encoding, and the leading `/` of a Windows drive path). Any other spelling yields `[]`.
 */
function fileUrlLocalPaths(value) {
  const raw = String(value)
  if (raw.slice(0, 7).toLowerCase() !== 'file://') return []
  let rest = raw.slice(7)
  if (/^localhost\//iu.test(rest)) rest = rest.slice('localhost'.length)
  const cut = rest.search(/[?#]/u)
  if (cut >= 0) rest = rest.slice(0, cut)
  if (rest.length === 0) return []
  let decoded = rest
  try {
    decoded = decodeURIComponent(rest)
  } catch { /* keep the raw spelling when the percent-encoding is malformed */ }
  const paths = []
  for (const candidate of [decoded, rest]) {
    const local = /^\/[A-Za-z]:[\\/]/u.test(candidate) ? candidate.slice(1) : candidate
    if (local.length > 0 && !paths.includes(local)) paths.push(local)
  }
  return paths
}

function unwrapCommand(tokens) {
  let i = 0
  let hasTimeout = false
  let envIndex = -1
  while (i < tokens.length) {
    let tok = tokens[i]
    if (STANDALONE_REDIRECT_RE.test(tok)) {
      i += 2
      continue
    }
    if (ATTACHED_REDIRECT_RE.test(tok)) {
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

const BINARY_GREP_CMDS = new Set(['grep', 'egrep'])
const GREP_VALUE_SHORT = new Set(['e', 'f', 'A', 'B', 'C', 'm', 'd', 'D'])
const GREP_VALUE_LONG = new Set([
  '--regexp', '--file', '--after-context', '--before-context', '--context',
  '--max-count', '--directories', '--devices', '--label',
  '--include', '--exclude', '--exclude-dir', '--exclude-from', '--binary-files',
  '--group-separator',
])

// shortcut: only covers `grep`/`egrep` with explicit `-a`/`--text`, raise when
// another real hang lands outside these forms; leaves out non-`-a` binary scans,
// `--binary-files=text` without `-a`, `ggrep`/`gegrep`, `rg -a`, `git grep -a`,
// `xargs grep -a`, `grep -r` directory accumulation, and `sed`/`awk`/`perl` regexes.
function checkBinaryRegexGrep(base, args, hasTimeout) {
  if (hasTimeout || !BINARY_GREP_CMDS.has(base)) return undefined
  const clean = stripRedirects(args)
  let hasTextFlag = false
  let hasFixedFlag = false
  for (let i = 0; i < clean.length; i++) {
    const a = clean[i]
    if (a === '--') break
    if (a === '--text') {
      hasTextFlag = true
      continue
    }
    if (a === '--fixed-strings') {
      hasFixedFlag = true
      continue
    }
    if (GREP_VALUE_LONG.has(a)) {
      i++
      continue
    }
    if (a.startsWith('--')) continue
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]
        if (GREP_VALUE_SHORT.has(ch)) {
          if (j === a.length - 1) i++
          break
        }
        if (ch === 'a') hasTextFlag = true
        else if (ch === 'F') hasFixedFlag = true
      }
    }
  }
  if (hasTextFlag && !hasFixedFlag) {
    return `二进制文本搜索 \`${base} -a\` / \`--text\` 默认走正则引擎极易超时卡死，请加 \`-F\` / \`--fixed-strings\` 改用固定字符串搜索（写权限侧也可加外层 \`timeout 15\`）。`
  }
  return undefined
}

function isCriticalTarget(raw, cwd) {
  const stripped = raw.trim().replace(/\/+(?:\*+|\.\*)\/*$/u, '') || (raw.trim().startsWith('/') ? '/' : '.')
  if (stripped === '/' || stripped === '~' || stripped === '$HOME' || stripped === '${HOME}' || stripped === '.' || stripped === '..') {
    return true
  }
  if (RM_EXPANSION_RE.test(stripped)) return false
  const expanded = expandHomePath(stripped)
  const resolved = normalizePath(stripped, cwd)
  if (!expanded || !resolved) return false
  const real = resolvedPathWithSuffix(expanded, { baseDir: cwd }) ?? resolved
  if (real === '/') return true
  const home = resolve(homedir())
  if (real === home || isStrictSubpath(home, real)) return true
  const cwdReal = resolvedPathWithSuffix(resolve(cwd)) ?? resolve(cwd)
  if (real === cwdReal || isStrictSubpath(cwdReal, real)) return true
  return false
}

function isDisposableRmTarget(raw, cwd, pack) {
  if (!raw || RM_EXPANSION_RE.test(raw)) return false
  const expanded = expandHomePath(raw)
  if (!expanded) return false
  const real = resolvedPathWithSuffix(expanded, { baseDir: cwd })
  if (!real) return false
  if (real.split('/').includes('.git')) return false
  if (pack && isSensitivePath(raw, cwd, pack, { allowSafeCredentialPaths: false })) return false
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
  const blocked = targets.filter(t => !isDisposableRmTarget(t, cwd, pack))
  if (targets.length > 0 && blocked.length === 0) return undefined
  // Name only the offending targets: a compliant sibling (`/tmp/...`) must not be
  // reported as blocking, or the fix looks like it has to include that path too.
  const listed = (blocked.length > 0 ? blocked : targets).slice(0, 3).join('、') || 'rm -r'
  return `拒绝递归删除非临时/非可重建目标（${listed}）；临时产物请建在 \`/tmp\`、\`scratch/\` 或命名为 \`.tmp-*\` 后直接 \`rm -rf\`，已有目录如确需删除请由用户手工执行。`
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

function checkGit(args, { gitReadOnly = false } = {}) {
  const clean = stripRedirects(args)
  let i = 0
  while (i < clean.length && clean[i].startsWith('-')) {
    const f = clean[i]
    if (f === '--') { i++; break }
    i += GIT_TWO_TOKEN_FLAGS.has(f) ? 2 : 1
  }
  const sub = clean[i]
  if (!sub) return undefined
  const rest = clean.slice(i + 1)
  if (gitReadOnly) {
    if (!DEV_GIT_SUBCOMMANDS.has(sub)) {
      return `dev 子代理仅允许只读 git 子命令（禁止 \`git ${sub}\`）；提交、切分支与历史变更须由主代理执行。`
    }
    if (GIT_OUTPUT_OPT_SUBCMDS.has(sub)) {
      for (const tok of rest) {
        if (tok === '--') break
        if (tok === '--output' || tok.startsWith('--output=')) {
          return `dev 子代理禁止使用 \`git ${sub} --output\` 写文件。`
        }
      }
    }
    return undefined
  }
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
  // An output redirect on the dumping stage replaces fd 1 before the pipe, e.g.
  // `printenv > out.txt | grep "^PATH="` writes the whole environment to out.txt and
  // leaves grep reading EOF — unsafe unless every redirect only targets a safe sink.
  if (extractOutputRedirectTargets(stages[segIdx]).some(t => !SAFE_DEV_SINKS.has(t))) return false
  if (segIdx + 1 >= stages.length) return false
  const nextTokens = stripRedirects(tokenize(stages[segIdx + 1]))
  if (nextTokens.length !== 2) return false
  const cmd = basename(nextTokens[0])
  if (cmd !== 'grep' && cmd !== 'egrep') return false
  const m = ENV_FILTER_ANCHORED_RE.exec(nextTokens[1])
  return m !== null && !ENV_SENSITIVE_NAME_RE.test(m[1])
}

function extractLineHeredocs(line, initialQuote) {
  const heredocs = []
  let quote = initialQuote
  let atWordStart = quote === null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) {
        i++
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\\' && i + 1 < line.length) {
      i++
      atWordStart = false
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      atWordStart = false
      continue
    }
    if (atWordStart && ch === '#') break
    if (ch === '<' && line[i + 1] === '<') {
      if (line[i + 2] === '<') {
        i += 2
        atWordStart = true
        continue
      }
      let j = i + 2
      let stripTabs = false
      if (line[j] === '-') {
        stripTabs = true
        j++
      }
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++
      let delim = ''
      let quoted = false
      let dq = null
      while (j < line.length) {
        const c = line[j]
        if (dq === "'") {
          if (c === "'") dq = null
          else delim += c
          j++
          continue
        }
        if (dq === '"') {
          if (c === '\\' && j + 1 < line.length && (line[j + 1] === '"' || line[j + 1] === '\\')) {
            delim += line[j + 1]
            j += 2
            continue
          }
          if (c === '"') dq = null
          else delim += c
          j++
          continue
        }
        if (c === ' ' || c === '\t' || ';|&()<>'.includes(c)) break
        if (c === '\\' && j + 1 < line.length) {
          quoted = true
          delim += line[j + 1]
          j += 2
          continue
        }
        if (c === "'" || c === '"') {
          quoted = true
          dq = c
          j++
          continue
        }
        delim += c
        j++
      }
      if (dq === null && delim.length > 0) {
        heredocs.push({ delim, stripTabs, quoted })
      }
      i = j - 1
      atWordStart = true
      continue
    }
    atWordStart = /\s/u.test(ch) || ';|&()<>'.includes(ch)
  }
  return { heredocs, endQuote: quote }
}

/**
 * Conservative whole-line scan: a heredoc header keeps its body whenever any word on the
 * line names a shell target, including inside substitutions, compound-statement keywords
 * (`then bash`, `do sh`), and function headers (`foo() { sh`), or when a plain `$VAR`
 * expansion (e.g. `$SHELL <<'EOF'`) makes the invoked command statically unknown.
 */
function lineInvokesShell(line) {
  if (/\$(?!\()/u.test(line)) return true
  for (const token of tokenize(line)) {
    for (const word of token.split(/[^A-Za-z0-9_./+-]+/u)) {
      if (word.length > 0 && PIPE_SHELL_TARGETS.has(basename(word))) return true
    }
  }
  return false
}

/**
 * Strip closed quoted-delimiter heredoc data bodies (`<<'EOF'`, `<<"EOF"`,
 * `<<-'EOF'`, `<<\EOF`) before statement/substitution parsing so multiline
 * literals such as `git commit -F - <<'MSG'` are not misread as shell commands
 * or paths. Unquoted heredocs, shell-fed heredocs, and unclosed heredocs keep
 * their bodies (fail-closed), as do header lines that leave a quote string open
 * or end with a continuation/operator character (`\`, `|`, `|&`, `&&`, `>`, `<`),
 * where the heredoc body start position is not statically known; `findFixedSecret()`
 * still scans the raw input.
 */
function stripQuotedHeredocBodies(command) {
  if (!command.includes('<<') || !command.includes('\n')) return command
  const lines = command.split(/\r?\n/u)
  const out = []
  let quote = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const { heredocs, endQuote } = extractLineHeredocs(line, quote)
    quote = endQuote
    out.push(line)
    if (heredocs.length === 0) continue
    const keepAllBodies = endQuote !== null || lineInvokesShell(line) || /[\\|&<>]\s*$/u.test(line)
    let cursor = i + 1
    let aborted = false
    for (const hd of heredocs) {
      let closeIdx = -1
      for (let k = cursor; k < lines.length; k++) {
        const candidate = hd.stripTabs ? lines[k].replace(/^\t+/u, '') : lines[k]
        if (candidate === hd.delim) {
          closeIdx = k
          break
        }
      }
      if (closeIdx === -1) {
        for (let k = cursor; k < lines.length; k++) out.push(lines[k])
        cursor = lines.length
        aborted = true
        break
      }
      if (!hd.quoted || keepAllBodies) {
        for (let k = cursor; k <= closeIdx; k++) out.push(lines[k])
      }
      cursor = closeIdx + 1
    }
    i = cursor - 1
    if (aborted) break
  }
  return out.join('\n')
}

export function checkCommand(command, { cwd = process.cwd(), pack = undefined, platform = process.platform, depth = 0, gitReadOnly = false } = {}) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined
  if (depth > MAX_CMD_DEPTH) return '命令嵌套过深，已阻断。'
  let activePack = pack
  if (activePack === undefined) {
    try {
      activePack = loadRulePack()
    } catch (error) {
      return `安全规则包加载失败，命令护栏已按 fail-closed 拒绝执行：${error instanceof Error ? error.message : String(error)}`
    }
  }
  if (!activePack) {
    return '安全规则包不可用，命令护栏已按 fail-closed 拒绝执行。'
  }

  const secretHit = findFixedSecret(command, activePack)
  if (secretHit) return `命令行包含疑似敏感凭据（${secretHit}），已阻断。`

  const inspectable = stripQuotedHeredocBodies(command)

  // Nested substitutions (`$(...)`, backticks) run as real commands of their own.
  for (const nested of collectCommandSubstitutions(inspectable)) {
    const nestedError = checkCommand(nested, { cwd, pack: activePack, platform, depth: depth + 1, gitReadOnly })
    if (nestedError) return nestedError
  }

  const statements = splitOutsideQuotes(inspectable, ['&&', '||', ';', '\n', '&'])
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
      for (const inTarget of extractInputRedirectTargets(seg)) {
        for (const view of [inTarget, ...fileUrlLocalPaths(inTarget)]) {
          if (testRegex(activePack.envFile.regex, view.replaceAll('\\', '/'))) {
            return `拒绝重定向读取环境变量文件 \`${view}\`。`
          }
          if (isSensitivePath(view, cwd, activePack)) {
            return `拒绝重定向读取敏感凭据路径 \`${view}\`。`
          }
        }
      }

      // Check `>`, `>>`, `>|`, `2>`, `&>`, `&>>` output redirect targets
      for (const outTarget of extractOutputRedirectTargets(seg)) {
        if (SAFE_DEV_SINKS.has(outTarget)) continue
        if (testRegex(activePack.envFile.regex, outTarget.replaceAll('\\', '/'))) {
          return `拒绝重定向写入环境变量文件 \`${outTarget}\`。`
        }
        if (isSensitivePath(outTarget, cwd, activePack, { allowSafeCredentialPaths: false })) {
          return `拒绝重定向写入敏感路径 \`${outTarget}\`。`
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

      // Recursively inspect `sh -c` / `bash -lc` / `zsh -c` / `sh -ce` (including `--` and trailing flags)
      if (SHELL_CMDS.has(base)) {
        const inline = extractShellInlineCommand(stripRedirects(args))
        if (inline !== null) {
          const nested = checkCommand(inline, { cwd, pack: activePack, platform, depth: depth + 1, gitReadOnly })
          if (nested) return nested
        }
      }

      // G-Agy: block direct `agy` execution via bash (allow single-flag version/help probes only).
      if (base === 'agy') {
        const clean = stripRedirects(args)
        if (!(clean.length === 1 && AGY_PROBE_FLAGS.has(clean[0]))) {
          return '禁止在 bash 中直接调用 `agy` 执行子代理或任务，请使用 EasyDev 的 delegate_* 工具派发（仅放行 `agy --version`/`--help` 等单参数探针）。'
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
      const grepErr = checkBinaryRegexGrep(base, args, hasTimeout)
      if (grepErr) return grepErr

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
        const gitErr = checkGit(args, { gitReadOnly })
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
              const eqPos = view.indexOf('=')
              const fileCandidates = [
                ...fileUrlLocalPaths(view),
                ...(eqPos >= 0 && !view.slice(0, eqPos).includes('://') ? fileUrlLocalPaths(view.slice(eqPos + 1)) : []),
              ]
              if (fileCandidates.length > 0) {
                for (const candidate of [view, ...fileCandidates]) {
                  if (envFileHit(candidate)) return deny(candidate)
                  if (sensitive(candidate)) return deny(candidate)
                }
                continue
              }
              if (sensitive(view)) return deny(view)
            }
            continue
          }
          const eq = rawArg.indexOf('=')
          const fileCandidates = [
            ...fileUrlLocalPaths(rawArg),
            ...(eq >= 0 && !rawArg.slice(0, eq).includes('://') ? fileUrlLocalPaths(rawArg.slice(eq + 1)) : []),
          ]
          if (fileCandidates.length > 0) {
            for (const view of [rawArg, ...fileCandidates]) {
              if (envFileHit(view)) return deny(view)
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
