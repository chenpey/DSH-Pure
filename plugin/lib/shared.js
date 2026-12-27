/**
 * Low-level helpers and constants shared by Host plugins and package CLIs.
 *
 * Pure Node built-ins only: safe to import from `plugin/`, `scripts/` and
 * tests without pulling in Cordis or any Host service.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Package root (the directory holding package.json). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** DSH storage domain name (underscores only: DSH UNIT_NAME_RE forbids hyphens). */
export const STORAGE_DOMAIN = 'easydev'

/** Hard cap for any tool/command payload that crosses into a Session log. */
export const MAX_PAYLOAD_BYTES = 32 * 1024

/** Legal Cordis command / tool name shape. */
export const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/

/** Prefix that marks a file as owned (written) by EasyDev. */
export const MANAGED_MARKER = '<!-- easydev:managed'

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
 * Resolve `targetPath` left-to-right one path segment at a time so any symlink
 * is expanded BEFORE a following `..` is applied (preventing lexical
 * `path.resolve` from collapsing `link/..` away). Non-existent tails are
 * preserved canonically on top of the resolved existing prefix (e.g. macOS
 * `/var` vs `/private/var`).
 *
 * Options:
 *  - `baseDir`: base directory when `targetPath` is relative (default `process.cwd()`).
 *  - `ignoreStatErrors`: treat non-ENOENT `lstat` failures (except `ELOOP`) as
 *    missing rather than throwing (guard semantics).
 *  - `readlinkFallback`: retained for caller compatibility; symlink expansion
 *    always uses `readlinkSync` left-to-right and returns `undefined` past
 *    `maxDepth` instead of throwing.
 *  - `maxDepth`: cap symlink expansions; past it returns `undefined` (when
 *    `ignoreStatErrors` or `readlinkFallback` or finite `maxDepth`) or throws
 *    `ELOOP` (fail-closed, never the unverified raw target).
 */
export function resolveRealWithTail(targetPath, options = {}) {
  const {
    baseDir = undefined,
    ignoreStatErrors = false,
    readlinkFallback = false,
    maxDepth = Infinity,
  } = options
  const maxLinks = Number.isFinite(maxDepth) ? maxDepth : 40
  const failClosedUndefined = ignoreStatErrors || readlinkFallback || Number.isFinite(maxDepth)

  const splitRawSegments = raw => String(raw).split(/[/\\]+/u).filter(s => s.length > 0 && s !== '.')

  const walk = (rawPath, startBase, state) => {
    let current
    let queue
    if (isAbsolute(rawPath)) {
      const root = parse(rawPath).root
      current = root
      queue = splitRawSegments(rawPath.slice(root.length))
    } else {
      const baseResolved = walk(startBase, process.cwd(), state)
      if (baseResolved === undefined) return undefined
      current = baseResolved
      queue = splitRawSegments(rawPath)
    }

    while (queue.length > 0) {
      const seg = queue.shift()
      if (seg === '' || seg === '.') continue
      if (seg === '..') {
        current = dirname(current)
        continue
      }
      const next = join(current, seg)
      let st
      try {
        st = lstatSync(next)
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          current = next
          continue
        }
        if (error?.code === 'ELOOP') {
          if (failClosedUndefined) return undefined
          throw error
        }
        if (ignoreStatErrors) {
          current = next
          continue
        }
        throw error
      }
      if (st.isSymbolicLink()) {
        state.links += 1
        if (state.links > maxLinks) {
          if (failClosedUndefined) return undefined
          const loopErr = new Error(`Too many levels of symbolic links: ${next}`)
          loopErr.code = 'ELOOP'
          throw loopErr
        }
        let linkTarget
        try {
          linkTarget = readlinkSync(next)
        } catch (error) {
          if (failClosedUndefined) return undefined
          throw error
        }
        // Windows junctions / symlinks often return verbatim `\\?\C:\...` or `\\?\UNC\...` targets.
        if (linkTarget.startsWith('\\\\?\\UNC\\')) {
          linkTarget = `\\\\${linkTarget.slice('\\\\?\\UNC\\'.length)}`
        } else if (/^\\\\\?\\[A-Za-z]:\\/u.test(linkTarget)) {
          linkTarget = linkTarget.slice(4)
        }
        if (isAbsolute(linkTarget)) {
          const root = parse(linkTarget).root
          current = root
          queue = [...splitRawSegments(linkTarget.slice(root.length)), ...queue]
        } else {
          // Relative symlink target is resolved against the symlink's parent (`current`).
          queue = [...splitRawSegments(linkTarget), ...queue]
        }
        continue
      }
      current = next
    }
    return current
  }

  return walk(String(targetPath), baseDir ?? process.cwd(), { links: 0 })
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
  tempTag = 'easydev-atomic',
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

