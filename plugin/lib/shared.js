/**
 * Low-level helpers and constants shared by Host plugins and package CLIs.
 *
 * Pure Node built-ins only: safe to import from `plugin/`, `scripts/` and
 * tests without pulling in Cordis or any Host service.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Package root (the directory holding package.json). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The trusted pureagy runner this package ships. */
export const BUNDLED_AGY_RUNNER = join(PACKAGE_ROOT, 'skills', 'pureagy', 'scripts', 'agy_run.py')

/** Package-relative POSIX directory of the bundled runner (used to derive guard regexes). */
export const AGY_RUNNER_REL_DIR = relative(PACKAGE_ROOT, dirname(BUNDLED_AGY_RUNNER)).split(sep).join('/')

/** DSH storage domain name (underscores only: DSH UNIT_NAME_RE forbids hyphens). */
export const STORAGE_DOMAIN = 'dsh_pure'

/** Hard cap for any tool/command payload that crosses into a Session log. */
export const MAX_PAYLOAD_BYTES = 32 * 1024

/** Legal Cordis command / tool name shape. */
export const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/

/** Prefix that marks a file as owned (written) by DSH-Pure. */
export const MANAGED_MARKER = '<!-- dsh-pure:managed'

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false
  try {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  } catch {
    return false
  }
}

/**
 * Lenient record check for host-supplied payloads (tool arguments, tool results,
 * session events): any non-null, non-array object counts, so a class instance or a
 * cross-realm object can never silently downgrade a guardrail or an audit count.
 * Use `isPlainObject` for config/JSON validation instead.
 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * True when `child` is inside `parent` by relative-path reasoning
 * (`..` escapes and absolute results are rejected).
 */
export function isStrictlyInside(parent, child, { allowSame = false } = {}) {
  const rel = relative(parent, child)
  if (rel === '') return allowSame
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Resolve the nearest existing ancestor of `targetPath` with `realpathSync`
 * and re-append the missing tail, so a not-yet-created path still compares
 * canonically (e.g. macOS `/var` vs `/private/var`).
 *
 * Options:
 *  - `ignoreStatErrors`: treat every `lstat` failure as "missing" and return
 *    `undefined` when the walk reaches the filesystem root (guard semantics).
 *    Default: only `ENOENT` climbs, other errors throw, root returns the path.
 *  - `readlinkFallback`: when `realpathSync` fails, follow the raw `readlink`
 *    target once per recursion step (guard semantics).
 *  - `maxDepth`: cap the `readlink` recursion depth; past it the result is `undefined`
 *    (fail-closed, never the unverified raw target).
 */
export function resolveRealWithTail(targetPath, options = {}) {
  const { ignoreStatErrors = false, readlinkFallback = false, maxDepth = Infinity } = options
  return resolveRealAt(resolve(targetPath), 0)

  function resolveRealAt(startPath, depth) {
    if (depth > maxDepth) return undefined
    let probe = startPath
    const tail = []
    for (;;) {
      try {
        lstatSync(probe)
        break
      } catch (error) {
        if (!ignoreStatErrors && error?.code !== 'ENOENT') throw error
        const parent = dirname(probe)
        if (parent === probe) return ignoreStatErrors ? undefined : probe
        tail.unshift(basename(probe))
        probe = parent
      }
    }
    let resolved
    try {
      resolved = realpathSync(probe)
    } catch (error) {
      if (!readlinkFallback) throw error
      try {
        const targetPathRaw = readlinkSync(probe)
        const nextPath = resolve(dirname(probe), targetPathRaw)
        // Fail closed: a chain past `maxDepth` (or a walk that hits the filesystem root)
        // yields `undefined` rather than the unverified raw target.
        resolved = resolveRealAt(nextPath, depth + 1)
        if (resolved === undefined) return undefined
      } catch {
        return undefined
      }
    }
    return tail.length > 0 ? join(resolved, ...tail) : resolved
  }
}

function syncSessionEvents(session) {
  if (!session) return undefined
  if (typeof session.getEvents === 'function') return session.getEvents() ?? []
  if (Array.isArray(session.events)) return session.events
  // DSH 0.3.0-rc.5 Session: snapshotEvents() is the synchronous snapshot.
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents() ?? []
  return undefined
}

/** Session events from the synchronous accessors only (guard/classifier callers). */
export function readSessionEventsSync(session) {
  const sync = syncSessionEvents(session)
  if (sync !== undefined) return sync
  if (typeof session?.ownEvents === 'function') return session.ownEvents() ?? []
  return []
}

/** Session events from the synchronous accessors, else the async `readEvents()`. */
export async function readSessionEvents(session) {
  const sync = syncSessionEvents(session)
  if (sync !== undefined) return sync
  if (typeof session?.readEvents === 'function') {
    try {
      return (await session.readEvents()) ?? []
    } catch {
      return []
    }
  }
  if (typeof session?.ownEvents === 'function') return session.ownEvents() ?? []
  return []
}

/**
 * Resolve `$DSH_HOME`.
 *
 * Priority: a DSH profile directory under `<dshHome>/profiles/<name>` wins when
 * `preferProfile` is set (installing/updating/uninstalling must never point at
 * another installation via a stray env value); otherwise a non-empty
 * `DSH_HOME` env value, then `<home>/.dsh`.
 */
export function resolveDshHome(home = homedir(), { profileDir = null, preferProfile = false, env = process.env } = {}) {
  if (preferProfile && typeof profileDir === 'string' && profileDir.length > 0) {
    const parent = dirname(profileDir)
    if (basename(parent) === 'profiles') return resolve(dirname(parent))
  }
  const value = env?.DSH_HOME?.trim()
  return value !== undefined && value.length > 0 ? resolve(value) : join(home, '.dsh')
}

/**
 * Write `text` to `targetPath` through a `wx` temp file and a rename, so a
 * failure never leaves a half-written target behind.
 *
 * Options (callers choose their own semantics; defaults are the neutral
 * "atomic overwrite, 0600" case):
 *  - `tempTag`: infix of the temp file name (`<target>.<tempTag>-<hex>`).
 *  - `mode`: mode of a newly created target, or of every write when
 *    `preserveMode` is false.
 *  - `preserveMode`: keep an existing regular target file's own mode bits.
 *  - `replaceLinkOnWindows`: the caller takes over a symlink at `targetPath`;
 *    a Windows refusal to rename over a link falls back to unlink + rename.
 * Any failure removes the temp file and rethrows with the target untouched.
 */
export function writeFileAtomic(targetPath, text, {
  tempTag = 'dsh-pure-atomic',
  mode = 0o600,
  preserveMode = false,
  replaceLinkOnWindows = false,
} = {}) {
  const existing = preserveMode ? lstatOrUndefined(targetPath) : undefined
  const fileMode = existing?.isFile() === true ? existing.mode & 0o777 : mode
  const tmp = `${targetPath}.${tempTag}-${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: fileMode, flag: 'wx' })
    // `writeFileSync` applies the umask; restore the exact bits when the
    // target's own mode has to survive.
    if (preserveMode) chmodSync(tmp, fileMode)
    try {
      // rename(2) replaces the link itself, so taking over a symlink has no
      // window where AGENTS.md is missing.
      renameSync(tmp, targetPath)
    } catch (error) {
      // Only a Windows-style refusal to replace an existing link may fall back
      // to unlink + rename; any other failure leaves the original untouched.
      if (process.platform !== 'win32' || !replaceLinkOnWindows) throw error
      if (!['EPERM', 'EACCES', 'EEXIST'].includes(error?.code)) throw error
      rmSync(targetPath, { force: true })
      renameSync(tmp, targetPath)
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch { /* nothing to clean */ }
    throw error
  }
}

function lstatOrUndefined(path) {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

