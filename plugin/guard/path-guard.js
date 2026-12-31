/**
 * Sensitive path detection (`.env*`, credential directories, `.git`, and
 * user-owned guard ignore config) for the EasyDev guard. Shared by the path
 * tools, the bash guard and the result filter.
 */
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isStrictlyInside, resolveRealWithTail } from '../lib/shared.js'
import { loadRulePack, testRegex } from './rules.js'
import { defaultGuardIgnorePath } from './waiver.js'

const GIT_ALWAYS_PROTECTED_CHILDREN = new Set(['hooks', 'config'])
const MAX_GIT_WALK_UP = 32

/** Working directory of a tool call (session header cwd, else process cwd). */
export function cwdOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

export function expandHomePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return undefined
  if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(1))
  }
  if (rawPath === '$HOME' || rawPath.startsWith('$HOME/') || rawPath.startsWith('$HOME\\')) {
    return join(homedir(), rawPath.slice('$HOME'.length))
  }
  if (rawPath === '${HOME}' || rawPath.startsWith('${HOME}/') || rawPath.startsWith('${HOME}\\')) {
    return join(homedir(), rawPath.slice('${HOME}'.length))
  }
  if (/^%USERPROFILE%(?:$|[/\\])/iu.test(rawPath)) {
    return join(homedir(), rawPath.slice('%USERPROFILE%'.length))
  }
  return rawPath
}

export function normalizePath(rawPath, cwd = process.cwd()) {
  const candidate = expandHomePath(rawPath)
  if (candidate === undefined) return undefined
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

function isProtectedGitTail(tailParts) {
  if (tailParts.length === 0) return false
  if (GIT_ALWAYS_PROTECTED_CHILDREN.has(tailParts[0])) return true
  // Submodule gitdirs live under `.git/modules/<name...>/hooks` or `.../config`.
  if (tailParts[0] === 'modules' && tailParts.length >= 3) {
    for (let i = 2; i < tailParts.length; i++) {
      if (GIT_ALWAYS_PROTECTED_CHILDREN.has(tailParts[i])) return true
    }
  }
  return false
}

function hitsHomeOnlyCredentialDir(candidate, pack) {
  const home = homedir()
  if (typeof home !== 'string' || home.length === 0) return false
  const homeNorm = resolve(home).replaceAll('\\', '/').replace(/\/+$/u, '')
  const candNorm = candidate.replaceAll('\\', '/')
  const cmpHome = process.platform === 'darwin' || process.platform === 'win32' ? homeNorm.toLowerCase() : homeNorm
  const cmpCand = process.platform === 'darwin' || process.platform === 'win32' ? candNorm.toLowerCase() : candNorm
  if (!cmpCand.startsWith(`${cmpHome}/`)) return false
  const firstSegment = cmpCand.slice(cmpHome.length + 1).split('/')[0]
  return pack.homeOnlyCredentialDirNames.has(firstSegment)
}

function hitsGuardIgnoreFile(candidate) {
  const ignorePath = defaultGuardIgnorePath()
  if (!ignorePath) return false
  const cmp = s => (process.platform === 'darwin' || process.platform === 'win32' ? s.toLowerCase() : s)
  const candNorm = cmp(resolve(candidate))
  if (candNorm === cmp(resolve(ignorePath))) return true
  const resolvedIgnore = resolvedPathWithSuffix(ignorePath)
  return resolvedIgnore !== undefined && candNorm === cmp(resolve(resolvedIgnore))
}

function pathIsSensitive(candidate, pack, allowSafeCredentialPaths) {
  const normalized = candidate.replaceAll('\\', '/')
  if (testRegex(pack.envFile.regex, normalized)) return true
  if (hitsHomeOnlyCredentialDir(normalized, pack)) return true
  if (!allowSafeCredentialPaths && hitsGuardIgnoreFile(normalized)) return true
  const parts = normalized.split('/').filter(Boolean)
  const lowerParts = parts.map(part => part.toLowerCase())
  for (let index = 0; index < parts.length; index++) {
    const lower = lowerParts[index]
    if (lower === '.git') {
      if (!allowSafeCredentialPaths) return true
      const tailLower = lowerParts.slice(index + 1)
      if (isProtectedGitTail(tailLower)) return true
      continue
    }
    if (pack.credentialDirNames.has(lower)) {
      if (allowSafeCredentialPaths && isSafeCredentialTail(parts[index], parts.slice(index + 1), pack)) continue
      return true
    }
    if (pack.credentialSubpaths.some(segments => (
      index + segments.length <= lowerParts.length
      && segments.every((segment, offset) => lowerParts[index + offset] === segment)
    ))) return true
  }
  return false
}

/**
 * Walk up from `cwd` to locate an enclosing `.git` gitdir pointer file
 * (worktree / submodule / `--separate-git-dir`) so writes to it or reads of
 * its `hooks`/`config` are protected even from repository subdirectories.
 */
function resolveGitPointerDir(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  let current = resolve(cwd)
  for (let depth = 0; depth < MAX_GIT_WALK_UP; depth++) {
    const dotGit = join(current, '.git')
    try {
      const st = lstatSync(dotGit)
      if (st.isDirectory()) return undefined
      if (st.isFile() && st.size <= 4096) {
        const firstLine = readFileSync(dotGit, 'utf8').split(/\r?\n/u)[0]?.trim() ?? ''
        const match = /^gitdir:\s*(.+)$/iu.exec(firstLine)
        if (!match) return undefined
        const target = resolve(dirname(dotGit), match[1].trim())
        return resolvedPathWithSuffix(target) ?? target
      }
    } catch { /* no .git at this level; keep walking up */ }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

function hitsResolvedGitDir(candidate, gitDir, allowSafeCredentialPaths) {
  if (!gitDir || !candidate) return false
  const rel = relative(gitDir, candidate)
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return false
  if (!allowSafeCredentialPaths) return true
  if (rel.length === 0) return false
  const tailLower = rel.split(/[\\/]/u).filter(Boolean).map(p => p.toLowerCase())
  return isProtectedGitTail(tailLower)
}

/**
 * Canonicalize the nearest existing ancestor of `pathStr` and re-append the
 * missing tail, so a not-yet-created path still compares canonically.
 * Guard semantics: any `lstat` failure counts as "missing" (returns `undefined`
 * when the walk reaches the filesystem root), a failed `realpath` falls back to
 * a single raw `readlink` hop, capped at 16 hops.
 */
export function resolvedPathWithSuffix(pathStr, options = {}) {
  return resolveRealWithTail(pathStr, {
    ...options,
    ignoreStatErrors: true,
    readlinkFallback: true,
    maxDepth: 16,
  })
}

export function isSensitivePath(rawPath, cwd = process.cwd(), pack = loadRulePack(), options = {}) {
  const allowSafeCredentialPaths = options.allowSafeCredentialPaths !== false
  const expanded = expandHomePath(rawPath)
  if (expanded === undefined) return false
  const normalized = normalizePath(rawPath, cwd)
  if (normalized === undefined) return false
  if (pathIsSensitive(normalized, pack, allowSafeCredentialPaths)) return true
  // Resolve left-to-right from the un-collapsed path so `link/..` expands `link` before `..`.
  const resolved = resolvedPathWithSuffix(expanded, { baseDir: cwd })
  if (resolved === undefined) {
    // Fail-closed when a symlink chain cannot be resolved (ELOOP / >16 hops / readlink error).
    return true
  }
  if (pathIsSensitive(resolved, pack, allowSafeCredentialPaths)) {
    return true
  }
  const gitDir = resolveGitPointerDir(cwd)
  if (gitDir !== undefined) {
    if (hitsResolvedGitDir(normalized, gitDir, allowSafeCredentialPaths)) return true
    if (hitsResolvedGitDir(resolved, gitDir, allowSafeCredentialPaths)) return true
  }
  return false
}

/**
 * Strict containment: `target` is inside `root` and is not `root` itself.
 * On top of the shared `isStrictlyInside` this also rejects relative results
 * starting with `..` (e.g. a sibling named `..cache`), never less strict.
 */
export function isStrictSubpath(target, root) {
  return isStrictlyInside(root, target) && !relative(root, target).startsWith('..')
}
