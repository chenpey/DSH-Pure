/**
 * Minimal, strictly scoped false-positive waiver helpers for the EasyDev guard
 * (`plugin/guard/waiver.js`).
 *
 * Hard invariants (NEVER waived here or by callers):
 *  - `[REDACTED:<Rule>]` write-back detection
 *  - Gateway (Magpie) reversible placeholder (`{{...}}`) write blocking
 *  - Sensitive path blocking (`.env*`, credential dirs, `.git/hooks`, etc.)
 *  - Fixed-prefix redaction on tool outputs (reads/grep/bash)
 *
 * Supported opt-ins:
 *  1. Single-line inline marker `easydev-guard:allow` (waives `findFixedSecret`
 *     in `write-guard.js` and `contextualSecret` in `rules.js` on that line).
 *  2. User-owned ignore file at `$DSH_HOME/easydev-guard-ignore` (or
 *     `EASYDEV_GUARD_IGNORE_PATH` override) with simple glob patterns
 *     (waives `findFixedSecret` in `write-guard.js` and contextual rules on
 *     `read` results in `result-guard.js`). Kept outside the repository so
 *     neither an agent nor an untrusted repo can self-waive guardrails.
 */
import { readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { isStrictlyInside, resolveDshHome, resolveRealWithTail } from '../lib/shared.js'

export const INLINE_ALLOW_MARKER = 'easydev-guard:allow'
export const GUARD_IGNORE_FILENAME = 'easydev-guard-ignore'
const MAX_IGNORE_BYTES = 64 * 1024
const MAX_PATTERN_CHARS = 256
const MAX_WILDCARDS_PER_PATTERN = 8
const MAX_PATTERNS = 200

export function defaultGuardIgnorePath(env = process.env) {
  const override = env?.EASYDEV_GUARD_IGNORE_PATH?.trim()
  if (override) return resolve(override)
  return join(resolveDshHome(undefined, { env }), GUARD_IGNORE_FILENAME)
}

export function hasInlineAllowMarker(line) {
  return typeof line === 'string' && line.includes(INLINE_ALLOW_MARKER)
}

/**
 * Replace lines containing `easydev-guard:allow` with empty lines (preserving
 * line breaks, including bare `\r`, `\r\n`, and `\n`) for write-side
 * `findFixedSecret` scanning.
 */
export function stripInlineAllowLines(text) {
  if (typeof text !== 'string' || !text.includes(INLINE_ALLOW_MARKER)) return text
  const parts = text.split(/(\r\n|\r|\n)/u)
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i].includes(INLINE_ALLOW_MARKER)) parts[i] = ''
  }
  return parts.join('')
}

function globToRegExp(pattern) {
  const raw = pattern.trim().replaceAll('\\', '/').replace(/^\.\//u, '')
  if (raw.length === 0 || raw.length > MAX_PATTERN_CHARS) return null
  // Collapse runs of 3+ stars to `**` to bound regex backtracking.
  const normalized = raw.replace(/\*{3,}/gu, '**')
  let wildcards = 0
  let src = '^'
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    if (ch === '*') {
      wildcards++
      if (wildcards > MAX_WILDCARDS_PER_PATTERN) return null
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          src += '(?:.*/)?'
          i += 2
        } else {
          src += '.*'
          i += 1
        }
      } else {
        src += '[^/]*'
      }
    } else if (ch === '?') {
      wildcards++
      if (wildcards > MAX_WILDCARDS_PER_PATTERN) return null
      src += '[^/]'
    } else if (/[.+^${}()|[\]\\]/u.test(ch)) {
      src += `\\${ch}`
    } else {
      src += ch
    }
  }
  src += '$'
  return new RegExp(src, 'u')
}

function loadIgnorePatterns(ignorePath) {
  if (typeof ignorePath !== 'string' || ignorePath.length === 0) return []
  try {
    const st = statSync(ignorePath)
    if (!st.isFile() || st.size > MAX_IGNORE_BYTES) return []
    const raw = readFileSync(ignorePath, 'utf8')
    const patterns = []
    for (const rawLine of raw.split(/\r\n|\r|\n/u)) {
      const line = rawLine.trim()
      if (line.length === 0 || line.startsWith('#')) continue
      const re = globToRegExp(line)
      if (re) patterns.push(re)
      if (patterns.length >= MAX_PATTERNS) break
    }
    return patterns
  } catch {
    return []
  }
}

/**
 * Returns true if `filePath` is strictly inside `cwd` and matches an entry in
 * `$DSH_HOME/easydev-guard-ignore` (or `options.ignoreFilePath` /
 * `EASYDEV_GUARD_IGNORE_PATH`). Fail-closed (returns false) on any error.
 */
export function isPathGuardIgnored(filePath, cwd, options = {}) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) return false
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return false
  const ignorePath = typeof options.ignoreFilePath === 'string' && options.ignoreFilePath.trim().length > 0
    ? options.ignoreFilePath.trim()
    : defaultGuardIgnorePath(options.env)
  const patterns = loadIgnorePatterns(ignorePath)
  if (patterns.length === 0) return false
  let realCwd
  let realTarget
  try {
    realCwd = resolveRealWithTail(cwd)
    realTarget = resolveRealWithTail(filePath, { baseDir: realCwd })
  } catch {
    return false
  }
  if (!realCwd || !realTarget || !isStrictlyInside(realCwd, realTarget, { allowSame: false })) {
    return false
  }
  const rel = relative(realCwd, realTarget)
  const relPosix = rel.split(sep).join('/')
  return patterns.some(re => re.test(relPosix))
}
