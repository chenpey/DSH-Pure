/**
 * Strict read-only shell allowlist (`plugin/guard/readonly-shell.js`).
 *
 * Positioning (Security Boundary) — deliberately NOT the same thing as
 * `command-guard.js`:
 *  - `command-guard.js` is a low-latency heuristic guardrail (anti-hang /
 *    accidental destruction / secret exposure) and may tokenize loosely.
 *  - This module is a **strict, fail-closed** allowlist that answers exactly one
 *    question: "is this command *provably* read-only?" Any doubt (quotes,
 *    globs, braces, unknown short flag, path escaping cwd) is a `false`.
 *
 * agy has no dedicated grep tool (it shells out via `run_command`, often wrapped
 * in `rtk`), so read-only roles need this narrow allowlist for search/read
 * pipelines. It consumes the same cwd realpath primitives as the rest of
 * `plugin/guard/` and must stay inside the security boundary.
 */
import { resolve } from 'node:path'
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
    booleanShort: 'niIrRlLcwxvEFPqshHoa',
    valueShort: { e: 'text', A: 'digits', B: 'digits', C: 'digits', m: 'digits' },
    long: ['--include', '--exclude', '--exclude-dir', '--color', '--no-color', '--line-number', '--ignore-case', '--recursive', '--count', '--files-with-matches', '--invert-match', '--fixed-strings', '--extended-regexp', '--word-regexp', '--only-matching'],
  },
  rg: {
    booleanShort: 'nilcwxvFESoqshH',
    valueShort: { e: 'text', A: 'digits', B: 'digits', C: 'digits', m: 'digits', g: 'text', t: 'text', T: 'text' },
    long: ['--glob', '--type', '--type-not', '--no-heading', '--heading', '--hidden', '--no-ignore', '--color', '--no-color', '--line-number', '--ignore-case', '--count', '--files-with-matches', '--fixed-strings', '--invert-match', '--smart-case', '--max-count'],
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
    booleanShort: 'urqwbiEyc',
    valueShort: {},
    long: ['--unified', '--recursive', '--brief', '--ignore-all-space', '--color'],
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
// git readonly subcommands get their own tiny flag spec (no `-c`/`-C`/`-O`).
const GIT_FLAG_SPEC = {
  booleanShort: 'pni',
  valueShort: { n: 'digits', U: 'digits' },
  long: ['--oneline', '--stat', '--name-only', '--no-color', '--cached', '--staged', '--line-number', '--unified', '--ignore-case'],
}
const READONLY_SHELL_VERBS = new Set(Object.keys(FLAG_SPECS))
const FORBIDDEN_SHELL_TOKENS = new Set([
  'sed', 'awk', 'python', 'node', 'sh', 'bash', 'env', 'xargs',
  'mv', 'cp', 'touch', 'tee', 'curl', 'wget', 'dd', 'ln', 'chmod', 'chown', 'truncate',
])
const FORBIDDEN_OPTION_PREFIXES = [
  '-exec', '-ok', '-delete', '-fprint', '-fls',
]
const WILDCARD_RE = /[*?[]/
const SHELL_METACHAR_RE = /[><`$;&\r\n]/

// Strip ONLY one clean, fully-paired quote wrapper. Any token that still carries
// a quote or a backslash after that is `null` (rejected): the shell concatenates
// quoted fragments, so `cat ''/etc/passwd` runs `cat /etc/passwd` while a naive
// lexical `resolve(cwd, token)` would call it a workspace-relative path.
function stripQuotes(token) {
  if (typeof token !== 'string' || token.length === 0) return null
  if (token.includes("'") || token.includes('"') || token.includes('\\')) {
    const first = token[0]
    if (token.length < 3 || (first !== "'" && first !== '"') || token[token.length - 1] !== first) return null
    const inner = token.slice(1, -1)
    if (inner === '' || /['"\\]/.test(inner)) return null
    return inner
  }
  return token
}

function matchesValueShape(value, shape) {
  if (shape === 'digits') return /^\d+$/.test(value)
  return value.length > 0
}

/**
 * Validate one `-...` token against a verb's flag spec, parsing short clusters
 * letter by letter. Returns `null` when rejected, otherwise `{ needsValue }`
 * (true when a value-taking short flag ended the token, so the next token is
 * that flag's value).
 */
function checkFlag(token, spec) {
  if (token.startsWith('--')) {
    const allowed = spec.long.some(flag => token === flag || token.startsWith(`${flag}=`))
    return allowed ? { needsValue: false } : null
  }
  const cluster = token.slice(1)
  if (cluster === '') return null
  for (let i = 0; i < cluster.length; i++) {
    const letter = cluster[i]
    if (spec.booleanShort.includes(letter)) continue
    if (Object.hasOwn(spec.valueShort, letter)) {
      const shape = spec.valueShort[letter]
      const attached = cluster.slice(i + 1)
      if (attached === '') return { needsValue: true, shape }
      const value = stripQuotes(attached)
      if (value === null || !matchesValueShape(value, shape)) return null
      return { needsValue: false }
    }
    return null
  }
  return { needsValue: false }
}

/**
 * Best-effort, fail-closed check that a shell command is provably read-only.
 * agy has no dedicated grep tool (it shells out via `run_command`, often wrapped
 * in `rtk`), so read-only roles need a narrow allowlist for search/read pipelines.
 */
export function isReadOnlyShellCommand(command, { cwd } = {}) {
  try {
    if (typeof command !== 'string' || command.trim() === '') return false
    if (typeof cwd !== 'string' || cwd.trim() === '') return false
    if (SHELL_METACHAR_RE.test(command)) return false

    const cwdReal = resolveRealWithTail(cwd)
    if (typeof cwdReal !== 'string' || cwdReal === '') return false

    const segments = command.split('|')
    for (const rawSegment of segments) {
      const trimmed = rawSegment.trim()
      if (trimmed === '') return false // rejects leading/trailing `|` and `||`
      let tokens = trimmed.split(/\s+/)
      if (tokens[0] === 'rtk') tokens = tokens.slice(1)
      if (tokens.length === 0) return false

      const verb = tokens[0]
      const verbBase = verb.slice(verb.lastIndexOf('/') + 1)
      if (FORBIDDEN_SHELL_TOKENS.has(verb) || FORBIDDEN_SHELL_TOKENS.has(verbBase) || /^python\d+$/.test(verbBase)) return false

      let flagSpec
      if (verb === 'git') {
        if (!GIT_READONLY_SUBCOMMANDS.has(tokens[1])) return false
        flagSpec = GIT_FLAG_SPEC
      } else if (READONLY_SHELL_VERBS.has(verb)) {
        flagSpec = FLAG_SPECS[verb]
      } else {
        return false
      }

      for (let i = 0; i < tokens.length; i++) {
        const raw = tokens[i]
        const unquoted = stripQuotes(raw)
        if (unquoted === null) return false
        const wasQuoted = unquoted !== raw
        if (unquoted.startsWith('~')) return false
        if (unquoted.startsWith('-')) {
          if (FORBIDDEN_OPTION_PREFIXES.some(prefix => unquoted.startsWith(prefix))) return false
          if (unquoted === '--output' || unquoted.startsWith('--output=')) return false
          const flag = checkFlag(unquoted, flagSpec)
          if (flag === null) return false
          if (flag.needsValue) {
            // A value-taking short flag ended the token: validate the next token
            // as its value instead of path-checking it.
            const next = tokens[i + 1]
            if (next === undefined) return false
            const value = stripQuotes(next)
            if (value === null || !matchesValueShape(value, flag.shape)) return false
            i++
          }
          continue
        }
        if (/^\d+$/.test(unquoted) || unquoted === '.') continue
        // Globs can expand onto symlinks escaping cwd; never skip realpath checks.
        if (WILDCARD_RE.test(unquoted)) return false
        // Brace expansion is shell-side and invisible to the lexical path check:
        // `cat {.,}/etc/passwd` runs `cat /etc/passwd` under bash/zsh. Braces
        // inside a quote wrapper are literal, so only unquoted ones are refused.
        if (!wasQuoted && /[{}]/.test(unquoted)) return false
        const targetReal = resolveRealWithTail(resolve(cwd, unquoted))
        if (typeof targetReal !== 'string' || targetReal === '') return false
        if (!isStrictlyInside(cwdReal, targetReal, { allowSame: true })) return false
      }
    }
    return true
  } catch {
    return false
  }
}
