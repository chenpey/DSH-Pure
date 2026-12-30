/**
 * EasyDev update check (`plugin/lib/update-check.js`).
 *
 * The Plugins-page settings card asks the Host whether a newer EasyDev exists on
 * GitHub and shows a banner when there is one. This module only performs the
 * read-only comparison (the settings card's update button uses the separate
 * `plugin/lib/update-run.js` flow); it never installs or reloads anything.
 *
 * The check reads the published `package.json` of the EasyDev repo (a plain
 * static file, no API rate limit) and compares its `version` with the installed
 * package version. Every failure path — offline Host, GitHub hiccup, non-JSON
 * body, malformed version — degrades to `{ latest: null, hasUpdate: false,
 * error }`, never a throw: a reminder must never turn into an error banner.
 *
 * Pure Node built-ins only, so both the root-realm settings RPC and tests can
 * import it without Cordis or any Host service.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE_ROOT } from './shared.js'

export const UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/chenpey/easydev/main/package.json'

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
  const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  return String(manifest?.version ?? '')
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
 * `timeoutMs`, `readLocalVersion`.
 *
 * `check({ refresh })` returns `{ current, latest, hasUpdate, checkedAt, error? }`.
 * Both successful and failed answers are cached on this instance for `ttlMs`, so
 * a briefly offline Host neither re-asks GitHub on every card mount nor loses
 * the cached "no update" answer; `{ refresh: true }` bypasses and rewrites it.
 */
export function createUpdateChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS
  const timeoutMs = internals.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const manifestUrl = internals.manifestUrl ?? UPDATE_MANIFEST_URL
  const now = internals.now ?? Date.now
  const readLocalVersion = internals.readLocalVersion ?? defaultReadLocalVersion
  let cached = null

  const failed = (checkedAt, current, error) => ({ current, latest: null, hasUpdate: false, checkedAt, error })

  const probe = async checkedAt => {
    let current
    try {
      current = readLocalVersion()
    } catch (error) {
      // A packaging error (missing/unreadable package.json): stay silent.
      return failed(checkedAt, '', shortMessage(error))
    }
    // `internals.fetch` is optional; `globalThis.fetch` is read HERE, at call
    // time, so replacing it later (host runtime or test) takes effect.
    const fetchImpl = internals.fetch ?? ((url, init) => globalThis.fetch(url, init))
    try {
      const response = await fetchImpl(manifestUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      })
      if (!response?.ok) {
        return failed(checkedAt, current, `manifest request failed with HTTP ${response?.status ?? 'error'}`)
      }
      let manifest
      try {
        manifest = await response.json()
      } catch (error) {
        return failed(checkedAt, current, `manifest is not valid JSON: ${shortMessage(error)}`)
      }
      const latest = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
      if (!VERSION_RE.test(latest)) {
        return failed(checkedAt, current, 'manifest version is missing or not a valid x.y.z version')
      }
      return { current, latest, hasUpdate: compareVersions(latest, current) > 0, checkedAt }
    } catch (error) {
      // Offline host, DNS failure, abort timeout, invalid local version, ...
      return failed(checkedAt, current, shortMessage(error))
    }
  }

  return {
    async check(options = {}) {
      const checkedAt = now()
      if (options?.refresh !== true && cached && checkedAt - cached.checkedAt < ttlMs) return cached
      const result = await probe(checkedAt)
      cached = result
      return result
    },
    /** Drop the cached comparison after an in-page update so the next check reads the new installed version. */
    invalidate() {
      cached = null
    },
  }
}
