/**
 * EasyDev update check (`plugin/lib/update-check.js`).
 *
 * The Plugins-page settings card asks the Host whether a newer EasyDev exists on
 * GitHub and shows a banner when there is one. This module only performs the
 * read-only comparison (the settings card's update button uses the separate
 * `plugin/lib/update-run.js` flow); it never installs or reloads anything.
 *
 * Two versions are compared, never persisted:
 *  - `current`   — the RUNNING version, read once at module import from this
 *                  module's own `PACKAGE_ROOT/package.json`. EasyDev is mounted
 *                  through DSH's session preset and cannot be hot-swapped, so a
 *                  pnpm update that overwrites the same hoisted path must never
 *                  change what the live process reports as its version.
 *  - `installed` — the version present in the profile on disk (injected by the
 *                  settings RPC); `''` when unreadable.
 * `hasUpdate` compares the published manifest against `installed` when known,
 * else `current`; `restartRequired` is derived live from
 * `installed > current`, so a page reload keeps prompting until DSH restarts.
 *
 * The check reads the published `package.json` of the EasyDev repo (a plain
 * static file, no API rate limit). Every failure path — offline Host, GitHub
 * hiccup, non-JSON body, malformed version — degrades to
 * `{ installed, restartRequired, latest: null, hasUpdate: false, error }`, never
 * a throw: a reminder must never turn into an error banner.
 *
 * Every answer also carries `updating: boolean`, a live flag injected by the
 * consumer (the settings RPC passes the update runner's `isUpdating()`): it is
 * true while an in-page `update/run` is in flight, including one that started
 * before the settings card was mounted (DSH client HMR rebuilds the card when
 * the bundle files change), so a remounted card can recover its busy state and
 * poll until the run finishes. `updating` is never cached — only the probe's
 * base comparison is — and the contract is that the consumer calls `invalidate()`
 * once when an update starts and once when it ends, so no pre-update or
 * mid-update answer is served from the cache for the following minute.
 *
 * Pure Node built-ins only, so both the root-realm settings RPC and tests can
 * import it without Cordis or any Host service.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE_ROOT } from './shared.js'

export const UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/chenpey/easydev/main/package.json'

/**
 * The version loaded into this process. Read once at import: the profile is a
 * hoisted layout where a pnpm update overwrites `node_modules/@local/easydev`
 * in place, so re-reading disk on every check would report the new version
 * before DSH has actually restarted into it.
 */
export const RUNNING_VERSION = readRunningVersion()

function readRunningVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
    return typeof manifest?.version === 'string' ? manifest.version.trim() : ''
  } catch {
    // A packaging error (missing/unreadable package.json): stay silent.
    return ''
  }
}

// The reminder should appear soon after a release is published (raw.githubusercontent.com
// reflects a push immediately), so the Host-side cache is a single minute: one
// request per card mount at most, and a one-minute TTL costs negligible traffic.
// To go shorter or longer, this is the only constant to touch.
const DEFAULT_TTL_MS = 60 * 1000
// A settings card must render immediately: the reminder is strictly background,
// so the manifest request is dropped rather than left to hang the response.
const DEFAULT_TIMEOUT_MS = 5000

// `shortcut: 只支持 x.y.z[-pre]，预发布只按「低于同号正式版」排序; 升级为完整 semver 预发布优先级（beta.2 < beta.10）时改用 semver 依赖`.
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u

function parseVersion(value) {
  const match = typeof value === 'string' ? VERSION_RE.exec(value.trim()) : null
  if (!match) throw new TypeError(`invalid version: ${String(value)}`)
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? null,
  }
}

/** Normalize a version string; anything missing or malformed becomes `''`. */
function normalizeVersion(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return VERSION_RE.test(trimmed) ? trimmed : ''
}

/**
 * Order two `x.y.z[-pre]` versions: release triples numerically, and a
 * prerelease below its own release (`0.34.0-rc.1 < 0.34.0`). Throws `TypeError`
 * on a malformed version: this is an internal trust zone (every manifest version
 * is regex-checked before it reaches here) and there is no second guard upstream.
 */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] < right.parts[index] ? -1 : 1
  }
  if (left.prerelease === right.prerelease) return 0
  if (left.prerelease === null) return 1
  if (right.prerelease === null) return -1
  // Two prereleases: plain lexical order — enough to keep a rc/beta chain stable.
  return left.prerelease < right.prerelease ? -1 : 1
}

function defaultReadLocalVersion() {
  return RUNNING_VERSION
}

function shortMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/**
 * Build one update checker over its injected boundaries.
 *
 * `internals`: `fetch` (default `globalThis.fetch`, resolved per call so a host
 * or test can swap it), `now` (default `Date.now`), `ttlMs`, `manifestUrl`,
 * `timeoutMs`, `readLocalVersion` (default: the running version),
 * `readInstalledVersion` (default `() => ''`: the version installed in the
 * profile on disk), and `isUpdating` (default `() => false`: whether an in-page
 * update is running; the settings RPC injects the updater's `isUpdating`).
 *
 * `check({ refresh })` returns
 * `{ current, installed, latest, hasUpdate, restartRequired, checkedAt, updating, error? }`.
 * Both successful and failed answers are cached on this instance for `ttlMs`, so
 * a briefly offline Host neither re-asks GitHub on every card mount nor loses
 * the cached "no update" answer (or its `installed`/`restartRequired` frame);
 * `{ refresh: true }` bypasses and rewrites it. `updating` is live on every
 * answer (a throwing `isUpdating` counts as `false`) and never part of the
 * cache. `invalidate()` drops the cached answer after an in-place update, and a
 * check already in flight at that moment never caches its pre-update answer.
 */
export function createUpdateChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS
  const timeoutMs = internals.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const manifestUrl = internals.manifestUrl ?? UPDATE_MANIFEST_URL
  const now = internals.now ?? Date.now
  const readLocalVersion = internals.readLocalVersion ?? defaultReadLocalVersion
  const readInstalledVersion = internals.readInstalledVersion ?? (() => '')
  const isUpdating = internals.isUpdating ?? (() => false)
  let cached = null
  // Bumped by invalidate(): a probe that started before the bump must not write
  // its pre-update answer into the cache after the update finished.
  let generation = 0

  // The update flag is advisory: an unreadable runner state must never break
  // the reminder, so any throw counts as "not updating".
  const readUpdating = () => {
    try {
      return isUpdating() === true
    } catch {
      return false
    }
  }

  const probe = async checkedAt => {
    let current = ''
    try {
      current = normalizeVersion(readLocalVersion())
    } catch (error) {
      // A packaging error (missing/unreadable package.json): stay silent.
      return { current: '', installed: '', latest: null, hasUpdate: false, restartRequired: false, checkedAt, error: shortMessage(error) }
    }
    let installed = ''
    try {
      installed = normalizeVersion(readInstalledVersion())
    } catch {
      // A broken profile read is treated like an unreadable install.
      installed = ''
    }
    // Live-derived restart flag: `installed` is strictly newer than the module
    // actually running in this process.
    const restartRequired = installed !== '' && current !== '' && compareVersions(installed, current) > 0
    // Every failure path keeps `current`/`installed`/`restartRequired`.
    const failed = error => ({ current, installed, latest: null, hasUpdate: false, restartRequired, checkedAt, error })

    // `internals.fetch` is optional; `globalThis.fetch` is read HERE, at call
    // time, so replacing it later (host runtime or test) takes effect.
    const fetchImpl = internals.fetch ?? ((url, init) => globalThis.fetch(url, init))
    try {
      const response = await fetchImpl(manifestUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      })
      if (!response?.ok) {
        return failed(`manifest request failed with HTTP ${response?.status ?? 'error'}`)
      }
      let manifest
      try {
        manifest = await response.json()
      } catch (error) {
        return failed(`manifest is not valid JSON: ${shortMessage(error)}`)
      }
      const latest = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
      if (!VERSION_RE.test(latest)) {
        return failed('manifest version is missing or not a valid x.y.z version')
      }
      // Compare a pending release against what is actually installed on disk
      // once known; `current` only stands in when the profile is unreadable.
      const baseline = installed !== '' ? installed : current
      if (baseline === '') {
        return failed('local EasyDev version is missing or not a valid x.y.z version')
      }
      return { current, installed, latest, hasUpdate: compareVersions(latest, baseline) > 0, restartRequired, checkedAt }
    } catch (error) {
      // Offline host, DNS failure, abort timeout, ...
      return failed(shortMessage(error))
    }
  }

  return {
    async check(options = {}) {
      const checkedAt = now()
      // Only the probe's base comparison is cached; `updating` is read live on
      // every answer so a running update stays visible through the cache.
      if (options?.refresh !== true && cached && checkedAt - cached.checkedAt < ttlMs) {
        return { ...cached, updating: readUpdating() }
      }
      let startedAt = generation
      let result = await probe(checkedAt)
      if (startedAt !== generation) {
        // An update started or finished while the manifest fetch was in flight:
        // the disk snapshot in `result` may predate that invalidation. Probe
        // once more instead of handing a polling card a stale frame as final.
        // If the generation moves again during that probe, keep `updating` true
        // (and cache nothing) so the poll continues to the next fresh check.
        startedAt = generation
        result = await probe(now())
        if (startedAt !== generation) return { ...result, updating: true }
      }
      if (startedAt === generation) cached = result
      return { ...result, updating: readUpdating() }
    },
    /** Drop the cached comparison after an in-page update so the next check re-reads the installed version. */
    invalidate() {
      generation += 1
      cached = null
    },
  }
}
