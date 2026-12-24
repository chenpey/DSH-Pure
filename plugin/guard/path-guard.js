/**
 * Sensitive path detection (`.env*`, credential directories) for the DSH-Pure
 * guard. Shared by the path tools, the bash guard and the result filter.
 */
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isStrictlyInside, resolveRealWithTail } from '../lib/shared.js'
import { loadRulePack, testRegex } from './rules.js'

/** Working directory of a tool call (session header cwd, else process cwd). */
export function cwdOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

export function normalizePath(rawPath, cwd = process.cwd()) {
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

/**
 * Canonicalize the nearest existing ancestor of `pathStr` and re-append the
 * missing tail, so a not-yet-created path still compares canonically.
 * Guard semantics: any `lstat` failure counts as "missing" (returns `undefined`
 * when the walk reaches the filesystem root), a failed `realpath` falls back to
 * a single raw `readlink` hop, capped at 16 hops.
 */
export function resolvedPathWithSuffix(pathStr) {
  return resolveRealWithTail(pathStr, { ignoreStatErrors: true, readlinkFallback: true, maxDepth: 16 })
}

export function isSensitivePath(rawPath, cwd = process.cwd(), pack = loadRulePack(), options = {}) {
  const allowSafeCredentialPaths = options.allowSafeCredentialPaths !== false
  const normalized = normalizePath(rawPath, cwd)
  if (normalized === undefined) return false
  if (pathIsSensitive(normalized, pack, allowSafeCredentialPaths)) return true
  const resolved = resolvedPathWithSuffix(normalized)
  return resolved !== undefined && pathIsSensitive(resolved, pack, allowSafeCredentialPaths)
}

/**
 * Strict containment: `target` is inside `root` and is not `root` itself.
 * On top of the shared `isStrictlyInside` this also rejects relative results
 * starting with `..` (e.g. a sibling named `..cache`), never less strict.
 */
export function isStrictSubpath(target, root) {
  return isStrictlyInside(root, target) && !relative(root, target).startsWith('..')
}
