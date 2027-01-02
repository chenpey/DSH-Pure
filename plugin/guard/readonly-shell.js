/**
 * Strict read-only shell allowlist (`plugin/guard/readonly-shell.js`).
 *
 * Positioning (Security Boundary) — deliberately NOT the same thing as
 * `command-guard.js`:
 *  - `command-guard.js` is a low-latency heuristic guardrail (anti-hang /
 *    accidental destruction / secret exposure) and may tokenize loosely.
 *  - This module is a **strict, fail-closed** allowlist that answers exactly one
 *    question: "is this command *provably* read-only?" Any doubt (unrecognized
 *    quoting/escaping, unquoted globs, braces, unknown short flag, path escaping
 *    cwd) is a `false`. Quoting is parsed with a quote-aware lexer — quoted
 *    content is literal data, unquoted content is whatever the shell expands.
 *
 * agy has no dedicated grep tool (it shells out via `run_command`, often wrapped
 * in `rtk`), so read-only roles need this narrow allowlist for search/read
 * pipelines. It consumes the same cwd realpath primitives as the rest of
 * `plugin/guard/` and must stay inside the security boundary.
 */
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isStrictlyInside, resolveRealWithTail } from '../lib/shared.js'

const GIT_READONLY_SUBCOMMANDS = new Set([
  'diff', 'log', 'show', 'status', 'grep', 'blame', 'ls-files', 'rev-parse', 'describe',
])
// Per-verb flag allowlists.
//   booleanShort: single letters that take NO value (`-r`, `-n`, `-F`).
//   valueShort:   single letter -> value shape name (`'digits'` | `'text'`).
//   long:         long flags, matched exactly or as `--flag=value` only.
// Short clusters (`-rn`, `-A3`, `-n 20`) are parsed LETTER BY LETTER, so an
// unknown letter is rejected instead of matching a allowlisted flag prefix:
// `sort -uo./evil.txt` must die on the unknown `o`, `grep -if/etc/passwd` on `f`.
const FLAG_SPECS = {
  grep: {
    booleanShort: 'niIrlLcwxvEFPqshHoa',
    valueShort: { e: 'text', A: 'digits', B: 'digits', C: 'digits', m: 'digits' },
    long: ['--include', '--exclude', '--exclude-dir', '--color', '--no-color', '--line-number', '--ignore-case', '--recursive', '--count', '--files-with-matches', '--invert-match', '--fixed-strings', '--extended-regexp', '--word-regexp', '--only-matching'],
  },
  rg: {
    booleanShort: 'nilcwxvFESoqshH',
    valueShort: { e: 'text', A: 'digits', B: 'digits', C: 'digits', m: 'digits', g: 'text', t: 'text', T: 'text' },
    long: ['--files', '--glob', '--type', '--type-not', '--no-heading', '--heading', '--hidden', '--no-ignore', '--color', '--no-color', '--line-number', '--ignore-case', '--count', '--files-with-matches', '--fixed-strings', '--invert-match', '--smart-case', '--max-count'],
  },
  cat: {
    booleanShort: 'nbsETAavet',
    valueShort: {},
    long: ['--number', '--number-nonblank', '--squeeze-blank', '--show-ends', '--show-tabs'],
  },
  ls: {
    booleanShort: 'laRhtrd1FSA',
    valueShort: {},
    long: ['--color', '--no-color', '--all', '--human-readable', '--recursive', '--directory'],
  },
  stat: {
    booleanShort: 'fL',
    valueShort: { c: 'text' },
    long: ['--format', '--printf', '--dereference'],
  },
  head: {
    booleanShort: 'qv',
    valueShort: { n: 'digits', c: 'digits' },
    long: ['--lines', '--bytes', '--quiet', '--silent', '--verbose'],
  },
  tail: {
    booleanShort: 'qv',
    valueShort: { n: 'digits', c: 'digits' },
    long: ['--lines', '--bytes', '--quiet', '--silent', '--verbose'],
  },
  wc: {
    booleanShort: 'lwcmL',
    valueShort: {},
    long: ['--lines', '--words', '--bytes', '--chars', '--max-line-length'],
  },
  file: {
    booleanShort: 'biLh',
    valueShort: {},
    long: ['--brief', '--mime', '--mime-type', '--mime-encoding'],
  },
  pwd: { booleanShort: '', valueShort: {}, long: [] },
  echo: { booleanShort: 'neE', valueShort: {}, long: [] },
  printf: { booleanShort: '', valueShort: {}, long: [] },
  diff: {
    booleanShort: 'uqwbiEyc',
    valueShort: {},
    long: ['--unified', '--brief', '--ignore-all-space', '--color'],
  },
  sort: {
    booleanShort: 'nrufbhVcsd',
    valueShort: { k: 'text', t: 'text' },
    long: ['--numeric-sort', '--reverse', '--unique', '--ignore-case', '--human-numeric-sort', '--version-sort', '--key', '--field-separator', '--stable', '--check'],
  },
  nl: { booleanShort: 'nwsvI', valueShort: { b: 'text' }, long: [] },
  cut: { booleanShort: '', valueShort: { d: 'text', f: 'text', c: 'text', b: 'text' }, long: ['--delimiter', '--fields', '--characters', '--bytes', '--output-delimiter'] },
  tr: { booleanShort: 'dsc', valueShort: {}, long: [] },
}
for (const verb of ['egrep', 'fgrep']) FLAG_SPECS[verb] = FLAG_SPECS.grep
// git readonly subcommands get their own flag spec (no `-c`/`-o`/`--output`; a single cwd-contained `-C <dir>` before the subcommand is handled separately).
const GIT_FLAG_SPEC = {
  booleanShort: 'pnisbwlFEq',
  valueShort: { n: 'digits', U: 'digits', e: 'text' },
  long: [
    '--oneline', '--stat', '--shortstat', '--numstat', '--name-only', '--name-status',
    '--no-patch', '--decorate', '--word-diff', '--no-color', '--cached', '--staged',
    '--line-number', '--unified', '--ignore-case', '--others', '--exclude-standard',
    '--ignored', '--modified', '--deleted', '--short', '--porcelain', '--branch',
    '--untracked-files', '--show-toplevel', '--abbrev-ref', '--graph', '--all',
    '--summary', '--check', '--quiet', '--ignore-space-change', '--ignore-all-space',
    '--files-with-matches', '--count', '--fixed-strings', '--extended-regexp',
    '--word-regexp', '--format', '--pretty', '--since', '--until', '--no-merges',
    '--first-parent', '--tags', '--abbrev',
  ],
}
const READONLY_SHELL_VERBS = new Set(Object.keys(FLAG_SPECS))
const FORBIDDEN_SHELL_TOKENS = new Set([
  'sed', 'awk', 'python', 'node', 'sh', 'bash', 'env', 'xargs',
  'mv', 'cp', 'touch', 'tee', 'curl', 'wget', 'dd', 'ln', 'chmod', 'chown', 'truncate',
])
const FORBIDDEN_OPTION_PREFIXES = [
  '-exec', '-ok', '-delete', '-fprint', '-fls',
]
const MAX_SEGMENTS = 6
const SEARCH_VERBS = new Set(['grep', 'egrep', 'fgrep', 'rg'])
const GLOB_LONG_FLAGS = new Set(['--include', '--exclude', '--exclude-dir', '--glob'])
const DIGIT_LONG_FLAGS = new Set(['--max-count', '--lines', '--bytes', '--unified'])
const NO_VALUE_LONG_FLAGS = new Set(['--files', '--no-patch', '--name-status', '--numstat', '--shortstat'])
const STDERR_DEVNULL = '2>/dev/null'

function matchesValueShape(value, shape) {
  if (shape === 'digits') return /^\d+$/.test(value)
  return value.length > 0
}

const isSeparator = ch => ch === ' ' || ch === '\t'
const isOperatorChar = ch => ch === ';' || ch === '|' || ch === '&'
// Characters the shell itself interprets outside quotes, so they end an
// unquoted token before the operator/escape rules get to see them.
const isRefusedMetachar = ch => ch === '>' || ch === '<' || ch === '(' || ch === ')' || ch === '`' || ch === '$'

/**
 * Quote-aware lexer: one token list per command segment, or `null` for anything
 * it cannot recognize unambiguously (callers treat that as "deny").
 *
 * This replaces the previous global metacharacter regex + `split('|')` +
 * `split(/\s+/)` + one-wrapper `stripQuotes`, all of which cut straight through
 * quotes: a search pattern like `"a|b"` or a read-only chain like
 * `ls -la && ls -la src` could never be proven read-only even though the shell
 * would only ever hand them to one read-only verb.
 *
 * Token = `{ value, quoted }`, `value` already unquoted/unescaped.
 */
function scanCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return null
  if (command.includes('\n') || command.includes('\r')) return null

  const segments = []
  let tokens = []
  const closeSegment = () => {
    if (tokens.length === 0) return false // `ls |`, `| ls`, `ls &&`, `&& &&`
    if (segments.length >= MAX_SEGMENTS) return false
    segments.push(tokens)
    tokens = []
    return true
  }

  let i = 0
  while (i < command.length) {
    const ch = command[i]
    if (isSeparator(ch)) {
      i++
      continue
    }
    // Operators are recognized only outside quotes.
    if (isOperatorChar(ch)) {
      if (ch === '&' && command[i + 1] !== '&') return null // background `&`
      if (ch === '|' && command[i + 1] === '|') return null // `||` stays denied
      if (!closeSegment()) return null
      i += ch === '&' ? 2 : 1
      continue
    }
    // Allow ONLY the exact unquoted stderr discard `2>/dev/null` after a command
    // token and followed by end-of-string, whitespace, or an operator. Any other
    // `>` / `<` redirection stays refused (fail-closed).
    if (tokens.length > 0 && command.startsWith(STDERR_DEVNULL, i)) {
      const afterIdx = i + STDERR_DEVNULL.length
      const after = command[afterIdx]
      if (after === undefined || isSeparator(after) || isOperatorChar(after)) {
        i = afterIdx
        continue
      }
    }
    if (isRefusedMetachar(ch)) return null

    if (ch === "'" || ch === '"') {
      const quote = ch
      let value = ''
      let j = i + 1
      let closed = false
      while (j < command.length) {
        const c = command[j]
        if (c === quote) {
          closed = true
          break
        }
        if (quote === '"') {
          if (c === '\\') {
            // `\"` stays refused (fail-closed): a quote hidden behind a
            // backslash is not something we can prove literal.
            if (command[j + 1] === '"') return null
            // `\\` inside double quotes represents a single literal backslash;
            // advance past both chars so a trailing `\\` before `"` is not
            // misread as `\"`.
            if (command[j + 1] === '\\') {
              value += '\\'
              j += 2
              continue
            }
            // bash keeps the backslash before anything else inside double
            // quotes, so `"foo\.bar"` is the literal `foo\.bar`.
            value += '\\'
            j++
            continue
          }
          if (c === '`' || c === '$') return null // substitution / expansion
        }
        value += c
        j++
      }
      if (!closed || value === '') return null
      const after = command[j + 1]
      // A quote must open and close exactly one whole token: `'foo'bar` is
      // refused because the shell would concatenate the fragments.
      if (after !== undefined && !isSeparator(after) && !isOperatorChar(after)) return null
      tokens.push({ value, quoted: true })
      i = j + 1
      continue
    }

    let value = ''
    let j = i
    while (j < command.length) {
      const c = command[j]
      if (isSeparator(c) || isOperatorChar(c) || isRefusedMetachar(c)) break
      value += c
      j++
    }
    // Quotes, escapes, `~` and globs are expanded by the shell itself, so an
    // unquoted token carrying them cannot be statically proven read-only. Glob
    // characters keep working on `-flag` tokens (`--include=*.js`): a flag value
    // is validated by the verb's flag spec and never expanded into a path.
    if (/['"\\]/.test(value) || value.startsWith('~')) return null
    if (!value.startsWith('-') && /[*?[\]{}]/.test(value)) return null
    tokens.push({ value, quoted: false })
    i = j
  }

  if (!closeSegment()) return null
  return segments
}

/**
 * Validate one `-...` token against a verb's flag spec, parsing short clusters
 * letter by letter. Returns `null` when rejected, otherwise `{ needsValue,
 * shape?, suppliesPattern }` (`needsValue`: true when a value-taking short flag
 * ended the token, so the next token is that flag's value; `suppliesPattern`:
 * true only when an actual pattern-supplying flag like `-e`/`-f`/`--regexp`
 * was parsed — never when `e`/`f` appears inside an attached value like `-tperl`).
 */
function checkFlag(token, spec) {
  if (token.startsWith('--')) {
    const eqIdx = token.indexOf('=')
    const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token
    if (!spec.long.includes(flagName)) return null
    if (eqIdx >= 0) {
      if (NO_VALUE_LONG_FLAGS.has(flagName)) return null
      const val = token.slice(eqIdx + 1)
      if (val === '' || val.startsWith('~') || /[{}]/.test(val)) return null
      if (!GLOB_LONG_FLAGS.has(flagName) && /[*?[\]]/.test(val)) return null
      if (DIGIT_LONG_FLAGS.has(flagName) && !/^\d+$/.test(val)) return null
      if (flagName === '--color' && !/^(always|never|auto)$/.test(val)) return null
      if (flagName === '--word-diff' && !/^(color|plain|porcelain|none)$/.test(val)) return null
      if (flagName === '--decorate' && !/^(short|full|auto|no)$/.test(val)) return null
    }
    // `--files` switches `rg` into file-listing mode with NO pattern slot, so
    // every positional argument that follows must go through the cwd path check.
    return { needsValue: false, suppliesPattern: flagName === '--regexp' || flagName === '--file' || flagName === '--files' }
  }
  const cluster = token.slice(1)
  if (cluster === '') return null
  let suppliesPattern = false
  for (let i = 0; i < cluster.length; i++) {
    const letter = cluster[i]
    if (spec.booleanShort.includes(letter)) {
      if (letter === 'e' || letter === 'f') suppliesPattern = true
      continue
    }
    if (Object.hasOwn(spec.valueShort, letter)) {
      if (letter === 'e' || letter === 'f') suppliesPattern = true
      const shape = spec.valueShort[letter]
      const attached = cluster.slice(i + 1)
      if (attached === '') return { needsValue: true, shape, suppliesPattern }
      if (!matchesValueShape(attached, shape)) return null
      return { needsValue: false, suppliesPattern }
    }
    return null
  }
  return { needsValue: false, suppliesPattern }
}

/**
 * Best-effort, fail-closed check that a shell command is provably read-only.
 * agy has no dedicated grep tool (it shells out via `run_command`, often wrapped
 * in `rtk`), so read-only roles need a narrow allowlist for search/read pipelines.
 */
function isGitDirContained(gitBaseReal, cwdReal) {
  // `git -C <dir>` discovers its repository by walking `dirname` upwards from
  // `<dir>`, so every level up to cwd is checked: the first `.git` found (dir,
  // symlink, or `gitdir:` pointer) and that gitdir's `commondir` pointer must
  // all resolve inside cwd. Reaching cwd without any `.git` stays allowed (same
  // as a bare `git` with no enclosing repository in cwd).
  let current = gitBaseReal
  for (;;) {
    const dotGit = join(current, '.git')
    try {
      lstatSync(dotGit)
    } catch (err) {
      if (err?.code !== 'ENOENT') return false
      const parent = dirname(current)
      if (parent === current || !isStrictlyInside(cwdReal, parent, { allowSame: true })) return true
      current = parent
      continue
    }
    const dotGitReal = resolveRealWithTail(dotGit)
    if (typeof dotGitReal !== 'string' || dotGitReal === '' || !isStrictlyInside(cwdReal, dotGitReal, { allowSame: true })) {
      return false
    }
    let targetStat
    try { targetStat = statSync(dotGitReal) } catch { return false }
    let effectiveGitDir = dotGitReal
    if (targetStat.isFile()) {
      let firstLine = ''
      try { firstLine = readFileSync(dotGitReal, 'utf8').split(/\r?\n/u)[0]?.trim() ?? '' } catch { return false }
      const match = /^gitdir:\s*(.+)$/iu.exec(firstLine)
      if (!match) return false
      // `gitdir:` is relative to the directory holding `.git`, i.e. `current`.
      const targetReal = resolveRealWithTail(match[1].trim(), { baseDir: current })
      if (typeof targetReal !== 'string' || targetReal === '' || !isStrictlyInside(cwdReal, targetReal, { allowSame: true })) {
        return false
      }
      effectiveGitDir = targetReal
    }
    // `commondir` (submodules / linked worktrees) redirects git at a shared
    // gitdir, so its pointer must stay inside cwd as well.
    const commonDir = join(effectiveGitDir, 'commondir')
    let commonExists = true
    try {
      lstatSync(commonDir)
    } catch (err) {
      if (err?.code !== 'ENOENT') return false
      commonExists = false
    }
    if (commonExists) {
      const commonReal = resolveRealWithTail(commonDir)
      if (typeof commonReal !== 'string' || commonReal === '' || !isStrictlyInside(cwdReal, commonReal, { allowSame: true })) {
        return false
      }
      let commonFirstLine = ''
      try { commonFirstLine = readFileSync(commonReal, 'utf8').split(/\r?\n/u)[0]?.trim() ?? '' } catch { return false }
      if (commonFirstLine === '') return false
      const commonTarget = resolveRealWithTail(commonFirstLine, { baseDir: effectiveGitDir })
      if (typeof commonTarget !== 'string' || commonTarget === '' || !isStrictlyInside(cwdReal, commonTarget, { allowSame: true })) {
        return false
      }
    }
    return true
  }
}

export function isReadOnlyShellCommand(command, { cwd } = {}) {
  try {
    if (typeof cwd !== 'string' || cwd.trim() === '') return false
    const segments = scanCommand(command)
    if (segments === null) return false

    const cwdReal = resolveRealWithTail(cwd)
    if (typeof cwdReal !== 'string' || cwdReal === '') return false

    for (const scanned of segments) {
      // `rtk` (agy wraps many commands in it) is only stripped as the literal
      // unquoted first token.
      const tokens = scanned[0].value === 'rtk' && scanned[0].quoted === false ? scanned.slice(1) : scanned
      if (tokens.length === 0 || tokens[0].quoted) return false

      const verb = tokens[0].value
      const verbBase = verb.slice(verb.lastIndexOf('/') + 1)
      if (FORBIDDEN_SHELL_TOKENS.has(verb) || FORBIDDEN_SHELL_TOKENS.has(verbBase) || /^python\d+$/.test(verbBase)) return false

      let flagSpec
      let isSearchSegment = false
      let firstPositional = 1
      let segmentBaseDir = cwdReal
      if (verb === 'git') {
        let subIndex = 1
        if (tokens[1]?.value === '-C' && tokens[1].quoted === false) {
          const dirToken = tokens[2]
          if (!dirToken || dirToken.value.startsWith('~') || dirToken.value.startsWith('-')) return false
          if (!dirToken.quoted && /[*?[\]{}]/.test(dirToken.value)) return false
          const gitBaseReal = resolveRealWithTail(dirToken.value, { baseDir: cwdReal })
          if (typeof gitBaseReal !== 'string' || gitBaseReal === '') return false
          if (!isStrictlyInside(cwdReal, gitBaseReal, { allowSame: true })) return false
          segmentBaseDir = gitBaseReal
          subIndex = 3
        }
        if (!isGitDirContained(segmentBaseDir, cwdReal)) return false
        const subToken = tokens[subIndex]
        if (!subToken || subToken.quoted || !GIT_READONLY_SUBCOMMANDS.has(subToken.value)) return false
        flagSpec = GIT_FLAG_SPEC
        isSearchSegment = subToken.value === 'grep'
        firstPositional = subIndex + 1
      } else if (READONLY_SHELL_VERBS.has(verb)) {
        flagSpec = FLAG_SPECS[verb]
        isSearchSegment = SEARCH_VERBS.has(verb)
      } else {
        return false
      }
      let patternSupplied = false
      let patternSeen = false
      let endOfOptions = false

      // Options may legally follow positionals (`rg "<dir>" --files`,
      // `grep "<file>" -e x`), so the pattern slot must be decided BEFORE the
      // positional loop below. With a single pass the leading positional was
      // already consumed as the search pattern (and therefore skipped the cwd
      // path check) while the pattern-supplying flag was parsed later, letting
      // those two commands enumerate/search paths outside the workspace.
      for (let i = firstPositional; i < tokens.length; i++) {
        const token = tokens[i]
        if (token.value === '--') break
        if (!token.value.startsWith('-')) continue
        if (FORBIDDEN_OPTION_PREFIXES.some(prefix => token.value.startsWith(prefix))) return false
        if (token.value === '--output' || token.value.startsWith('--output=')) return false
        const flag = checkFlag(token.value, flagSpec)
        if (flag === null) return false
        if (flag.suppliesPattern) patternSupplied = true
        // A value-taking short flag owns the next token (`-t js`, `-e foo`).
        if (flag.needsValue) i += 1
      }

      for (let i = firstPositional; i < tokens.length; i++) {
        const token = tokens[i]
        const value = token.value
        if (value.startsWith('~')) return false
        // A bare `--` only ends option parsing (`git diff HEAD -- <paths>`); it
        // runs nothing, and every later token still goes through the positional
        // path checks below.
        if (value === '--') {
          endOfOptions = true
          continue
        }
        if (!endOfOptions && value.startsWith('-')) {
          if (FORBIDDEN_OPTION_PREFIXES.some(prefix => value.startsWith(prefix))) return false
          if (value === '--output' || value.startsWith('--output=')) return false
          const flag = checkFlag(value, flagSpec)
          if (flag === null) return false
          if (flag.suppliesPattern) patternSupplied = true
          if (flag.needsValue) {
            // A value-taking short flag ended the token: the next token is its
            // value, validated by shape only (never path-checked).
            const next = tokens[i + 1]
            if (next === undefined) return false
            if (!matchesValueShape(next.value, flag.shape)) return false
            i++
          }
          continue
        }
        // The first positional of a search verb is its PATTERN, not a path. A
        // quoted pattern is literal data the shell never expands, so only the
        // unquoted case falls through to the strict path checks below. The slot
        // must be settled BEFORE the `.` shortcut: otherwise a `.` pattern
        // leaves `patternSeen` unset and the next argument (`rg . "/etc/passwd"`)
        // is still treated as the pattern instead of a path.
        const isPatternSlot = isSearchSegment && !patternSupplied && !patternSeen && i >= firstPositional
        if (isPatternSlot) {
          patternSeen = true
          if (token.quoted) continue
        }
        if (value === '.') continue
        // An unquoted positional (including a `-`-leading token after `--`, which
        // the lexer deliberately lets through) carrying wildcards or braces is
        // refused: bash/zsh expand those itself, so the path we would stat is not
        // the path that runs (`cat -- -{a,/../..}/etc/passwd`).
        if (!token.quoted && /[*?[\]{}]/.test(value)) return false
        // A quoted, numeric, or plain path can still be a symlink pointing out of
        // cwd (`cat escape-link/secret.txt`, `cat sub/escape-link/../secret.txt`,
        // `cat 1`), so realpath ownership is always checked left-to-right before
        // collapsing `..`.
        const targetReal = resolveRealWithTail(value, { baseDir: segmentBaseDir })
        if (typeof targetReal !== 'string' || targetReal === '') return false
        if (!isStrictlyInside(cwdReal, targetReal, { allowSame: true })) return false
      }
    }
    return true
  } catch {
    return false
  }
}
