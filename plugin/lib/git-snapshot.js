/**
 * Non-mutating git snapshot and read-only inspection helpers
 * (`plugin/lib/git-snapshot.js`).
 *
 * Three read-only capabilities, all invoking `execFile('git', ...)` directly
 * with zero shell interpolation and repo-config hardening (`--no-pager`,
 * `-c core.fsmonitor=false`, `-c diff.external=`, `-c core.hooksPath=<null>`,
 * `--no-ext-diff --no-textconv` on diff/show, `--no-textconv` on blame,
 * `--no-optional-locks` on status, plus `isSensitivePath` + rule-pack-derived
 * `:(icase,glob,exclude)` sensitive pathspec excludes):
 *  1. `capturePreDevSnapshot`: captures a non-mutating `HEAD` + `dirty` anchor
 *     before `delegate_dev` (never calls `git stash create`, avoiding
 *     repo-controlled `filter.<driver>.clean` execution).
 *  2. `captureReviewDiffSnapshot`: auto-captures a redacted diff snapshot on
 *     `delegate_review` (inline when <= 16 KiB, else spilled to a unique
 *     `mkdtempSync` `0700` dir / `0600` file with 24h `lstatSync` lazy prune).
 *  3. `executeGitRead`: parameter-validated read-only git inspection
 *     (`status | diff | show | log | blame`) for the `easydev_git_read` tool.
 */
import { execFile as nodeExecFile } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { isSensitivePath } from '../guard/path-guard.js'
import { loadRulePack, redactText } from '../guard/rules.js'
import { isPathInWriteSet, resolveWriteSetTargets } from './delegation-boundary.js'
import { isStrictlyInside, resolveRealWithTail } from './shared.js'

const execFileAsync = promisify(nodeExecFile)
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 3_000
const DEFAULT_REVIEW_DIFF_TIMEOUT_MS = 5_000
const DEFAULT_GIT_READ_TIMEOUT_MS = 5_000
const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu
const SAFE_SINGLE_REF_RE = /^[A-Za-z0-9._/~^-]{1,128}$/u
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/u
const UNSAFE_PATHSPEC_GLOB_RE = /[*?[\]]/u
const REVIEW_DIFF_SUBDIR_PREFIX = 'easydev-review-diff-'
const REVIEW_DIFF_SUBDIR_RE = /^easydev-review-diff-[A-Za-z0-9._-]+$/u
const REVIEW_DIFF_SUMMARY_MAX_BYTES = 8_192
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

// Hardened global git flags applied to every invocation so untrusted repos'
// `.git/config` / `.gitattributes` cannot trigger fsmonitor, hooks, or external
// diff drivers.
export const SAFE_GIT_GLOBAL_ARGS = Object.freeze([
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'diff.external=',
  '-c', `core.hooksPath=${NULL_DEVICE}`,
])

export const REVIEW_DIFF_INLINE_MAX_BYTES = 16_384
export const REVIEW_DIFF_SPILL_MAX_BYTES = 512 * 1024
export const REVIEW_DIFF_RETENTION_MS = 24 * 60 * 60_000
export const GIT_READ_DEFAULT_MAX_BYTES = 32_768
export const GIT_READ_MIN_MAX_BYTES = 1_024
export const GIT_READ_MAX_MAX_BYTES = 65_536
export const GIT_READ_OPS = Object.freeze(['status', 'diff', 'show', 'log', 'blame'])
export const WRITE_SET_BASELINE_MAX_FILES = 200
export const WRITE_SET_HASH_MAX_BYTES = 4_194_304
export const WRITE_SET_VIOLATION_MAX_PATHS = 20
const WRITE_SET_BASELINE_TIMEOUT_MS = 5_000
const WRITE_SET_GIT_MAX_BUFFER = 8 * 1024 * 1024
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

const FALLBACK_CREDENTIAL_NAMES = Object.freeze([
  '.aws', '.docker', '.git-credentials', '.gnupg', '.kube', '.netrc', '.npmrc', '.pypirc', '.ssh',
])
const FALLBACK_CREDENTIAL_SUBPATHS = Object.freeze(['.config/gh', '.config/gcloud'])

function buildSensitiveDiffExcludes() {
  let credNames = FALLBACK_CREDENTIAL_NAMES
  let credSubpaths = FALLBACK_CREDENTIAL_SUBPATHS
  try {
    const pack = loadRulePack()
    if (pack?.credentialDirNames instanceof Set && pack.credentialDirNames.size > 0) {
      credNames = [...pack.credentialDirNames].sort()
    }
    if (Array.isArray(pack?.credentialSubpaths) && pack.credentialSubpaths.length > 0) {
      credSubpaths = pack.credentialSubpaths.map(segments => segments.join('/'))
    }
  } catch {
    // Keep fallback lists at module load; runtime isSensitivePath/redact still fail closed.
  }
  const patterns = [
    ':(icase,glob,exclude)**/.env',
    ':(icase,glob,exclude)**/.env.*',
  ]
  for (const subpath of credSubpaths) {
    patterns.push(`:(icase,glob,exclude)**/${subpath}`)
    patterns.push(`:(icase,glob,exclude)**/${subpath}/**`)
  }
  patterns.push(':(icase,glob,exclude)**/.git/**')
  for (const name of credNames) {
    patterns.push(`:(icase,glob,exclude)**/${name}`)
    patterns.push(`:(icase,glob,exclude)**/${name}/**`)
  }
  return Object.freeze(patterns)
}

export const SENSITIVE_DIFF_EXCLUDES = buildSensitiveDiffExcludes()
export const REVIEW_DIFF_EXCLUDES = Object.freeze([
  ...SENSITIVE_DIFF_EXCLUDES,
  ':(exclude)client/bundle.js',
  ':(exclude)*.lock',
  ':(exclude)package-lock.json',
  ':(exclude)yarn.lock',
  ':(exclude)pnpm-lock.yaml',
])

let cachedRedactionPack = null

function defaultRedact(text) {
  if (typeof text !== 'string' || text === '') return text
  if (!cachedRedactionPack) {
    cachedRedactionPack = loadRulePack()
  }
  return redactText(text, cachedRedactionPack.local)
}

function pruneReviewDiffBaseDir(baseDir, nowMs) {
  try {
    const cutoff = nowMs - REVIEW_DIFF_RETENTION_MS
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null
    for (const name of readdirSync(baseDir)) {
      if (!REVIEW_DIFF_SUBDIR_RE.test(name)) continue
      const fullPath = join(baseDir, name)
      try {
        // Use lstatSync so pre-planted symlinks are never followed or deleted through.
        const st = lstatSync(fullPath)
        if (!st.isDirectory() || st.isSymbolicLink()) continue
        if (currentUid !== null && st.uid !== currentUid) continue
        if (st.mtimeMs < cutoff) rmSync(fullPath, { recursive: true, force: true })
      } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
}

function truncateUtf8(text, maxBytes) {
  if (typeof text !== 'string') return { text: '', bytes: 0, truncated: false }
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (totalBytes <= maxBytes) return { text, bytes: totalBytes, truncated: false }
  let lo = 0
  let hi = text.length
  let best = 0
  while (lo <= hi) {
    let mid = Math.floor((lo + hi) / 2)
    if (mid > 0 && mid < text.length) {
      const code = text.charCodeAt(mid - 1)
      if (code >= 0xd800 && code <= 0xdbff) mid--
    }
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      best = mid
      lo = Math.floor((lo + hi) / 2) + 1
    } else {
      hi = Math.floor((lo + hi) / 2) - 1
    }
  }
  const sliced = text.slice(0, best)
  return { text: sliced, bytes: Buffer.byteLength(sliced, 'utf8'), truncated: true }
}

/**
 * Validate a single git ref (branch, tag, commit SHA, `HEAD~1`, `HEAD^`).
 * Rejects leading `-` (flag injection), `..` ranges, `@{`, `:` pathspecs, and
 * control/shell characters.
 */
export function isSafeSingleGitRef(raw) {
  if (typeof raw !== 'string') return false
  const ref = raw.trim()
  if (ref.length === 0 || ref.length > 128) return false
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.lock')) return false
  if (ref.includes('..') || ref.includes('//') || ref.includes('@{') || ref.includes(':')) return false
  return SAFE_SINGLE_REF_RE.test(ref)
}

/**
 * Validate either a single git ref or a two-sided range (`a..b` / `a...b`).
 */
export function isSafeGitRangeOrRef(raw) {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 260) return false
  const sepMatch = trimmed.includes('...') ? '...' : (trimmed.includes('..') ? '..' : null)
  if (!sepMatch) return isSafeSingleGitRef(trimmed)
  const parts = trimmed.split(sepMatch)
  if (parts.length !== 2) return false
  return isSafeSingleGitRef(parts[0]) && isSafeSingleGitRef(parts[1])
}

async function runGit(args, cwd, { execFile = execFileAsync, timeoutMs = DEFAULT_SNAPSHOT_TIMEOUT_MS, maxBuffer = 256 * 1024 } = {}) {
  const result = await execFile('git', [...SAFE_GIT_GLOBAL_ARGS, ...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
  })
  return typeof result === 'string' ? result : String(result?.stdout ?? '')
}

/**
 * Capture a non-mutating `HEAD` + `dirty` anchor for `cwd`.
 * Deliberately never invokes `git stash create` because staging working-tree
 * files can execute untrusted repo `filter.<driver>.clean` commands.
 * Returns `{ kind: 'head', ref, head, dirty }` or `null`.
 */
export async function capturePreDevSnapshot(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return null
  try {
    const headRaw = (await runGit(['rev-parse', '--verify', 'HEAD'], cwd, options)).trim()
    if (!GIT_SHA_RE.test(headRaw)) return null
    const statusRaw = await runGit(['--no-optional-locks', 'status', '--porcelain'], cwd, options)
    const dirty = statusRaw.trim().length > 0
    return {
      kind: 'head',
      ref: headRaw,
      head: headRaw,
      dirty,
    }
  } catch {
    return null
  }
}

/**
 * G3 writeSet audit: read-only, lock-free baseline and settlement comparison
 * for `bash`/`execute` writes escaping a dev shard's `writeSet`.
 *
 * Everything is fail-open on non-git/unavailable git (returns
 * `{ status: 'skipped', reason }`) and fail-closed on sensitive-path checks or
 * redaction failure (paths are hidden and counted in `sensitiveCount`).
 */
function parseStatusPorcelainZ(raw) {
  const fields = String(raw).split('\0')
  const records = []
  let index = 0
  while (index < fields.length) {
    const field = fields[index]
    index++
    if (field.length < 3) continue
    const xy = field.slice(0, 2)
    const newPath = field.slice(3)
    let oldPath = null
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      oldPath = fields[index] ?? null
      index++
    }
    if (newPath) records.push({ xy, newPath, oldPath })
  }
  return records
}

function parseNameStatusZ(raw) {
  const fields = String(raw).split('\0')
  const paths = []
  let index = 0
  while (index < fields.length) {
    const statusField = fields[index]
    index++
    if (!statusField) continue
    if (statusField[0] === 'R' || statusField[0] === 'C') {
      const oldPath = fields[index]
      const newPath = fields[index + 1]
      index += 2
      if (oldPath) paths.push(oldPath)
      if (newPath) paths.push(newPath)
    } else {
      const path = fields[index]
      index++
      if (path) paths.push(path)
    }
  }
  return paths
}

function writeSetFingerprint(repoRootReal, repoRel, xy) {
  const fullPath = resolve(repoRootReal, repoRel)
  let st
  try {
    st = lstatSync(fullPath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing'
    return 'unstatable'
  }
  if (st.isSymbolicLink()) {
    try {
      return `link:${createHash('sha256').update(readlinkSync(fullPath)).digest('hex')}`
    } catch {
      return 'unstatable'
    }
  }
  if (st.isFile()) {
    if (st.size <= WRITE_SET_HASH_MAX_BYTES) {
      try {
        return `file:${st.size}:${createHash('sha256').update(readFileSync(fullPath)).digest('hex')}`
      } catch {
        return `stat:${st.size}:${Math.trunc(st.mtimeMs)}`
      }
    }
    return `stat:${st.size}:${Math.trunc(st.mtimeMs)}`
  }
  return `dir:${xy}`
}

function collectWriteSetEntries(repoRootReal, statusRaw) {
  const records = parseStatusPorcelainZ(statusRaw)
  const entries = new Map()
  let truncated = false
  for (const record of records) {
    const involved = record.oldPath ? [record.newPath, record.oldPath] : [record.newPath]
    for (const repoRel of involved) {
      if (!repoRel || entries.has(repoRel)) continue
      if (entries.size >= WRITE_SET_BASELINE_MAX_FILES) {
        truncated = true
        continue
      }
      entries.set(repoRel, { xy: record.xy, sig: writeSetFingerprint(repoRootReal, repoRel, record.xy) })
    }
  }
  return { entries, truncated }
}

/**
 * Resolve the canonical git worktree root for `cwd` (covers subdirectories and
 * linked worktrees). Lightweight read-only helper for sibling-attribution
 * windows: returns `null` on non-git/unavailable git (fail-open).
 */
export async function resolveGitRepoRoot(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return null
  const {
    execFile = execFileAsync,
    timeoutMs = WRITE_SET_BASELINE_TIMEOUT_MS,
  } = options
  try {
    const toplevelRaw = (await runGit(['rev-parse', '--show-toplevel'], cwd, {
      execFile,
      timeoutMs,
      maxBuffer: WRITE_SET_GIT_MAX_BUFFER,
    })).trim()
    if (toplevelRaw === '') return null
    return resolveRealWithTail(toplevelRaw)
  } catch {
    return null
  }
}

/**
 * Capture the per-turn writeSet baseline: repo root, HEAD (null for a repo
 * without commits) and a lightweight `{ xy, sig }` fingerprint per dirty path.
 * Returns `null` when `cwd` is not a readable git worktree (fail-open).
 */
export async function captureWriteSetBaseline(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return null
  const {
    execFile = execFileAsync,
    timeoutMs = WRITE_SET_BASELINE_TIMEOUT_MS,
    warn = null,
  } = options
  const gitOpts = { execFile, timeoutMs, maxBuffer: WRITE_SET_GIT_MAX_BUFFER }
  try {
    const repoRoot = await resolveGitRepoRoot(cwd, { execFile, timeoutMs })
    if (repoRoot === null) return null
    let head = null
    try {
      const headRaw = (await runGit(['rev-parse', '--verify', 'HEAD'], cwd, gitOpts)).trim()
      if (GIT_SHA_RE.test(headRaw)) head = headRaw
    } catch {
      head = null
    }
    const statusRaw = await runGit(
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      cwd,
      gitOpts,
    )
    const { entries, truncated } = collectWriteSetEntries(repoRoot, statusRaw)
    if (truncated && typeof warn === 'function') {
      warn(`easydev writeset baseline truncated at ${WRITE_SET_BASELINE_MAX_FILES} dirty files`)
    }
    return { repoRoot, head, entries, truncated }
  } catch {
    return null
  }
}

function isAttributedToPeer(peers, repoRootReal, lexicalAbs, targetReal) {
  for (const peer of peers) {
    if (!peer || peer.repoRoot !== repoRootReal) continue
    let peerCwdReal
    try {
      peerCwdReal = resolveRealWithTail(peer.cwd)
    } catch {
      continue
    }
    if (!isStrictlyInside(peerCwdReal, lexicalAbs, { allowSame: false })) continue
    if (peer.writeSet === null || peer.writeSet === undefined) {
      if (targetReal && isStrictlyInside(peerCwdReal, targetReal, { allowSame: false })) return true
      continue
    }
    if (!Array.isArray(peer.writeSet) || peer.writeSet.length === 0) continue
    if (!targetReal || !isStrictlyInside(peerCwdReal, targetReal, { allowSame: false })) continue
    const peerAllowed = resolveWriteSetTargets(peerCwdReal, peer.writeSet)
    if (isPathInWriteSet(peerAllowed, lexicalAbs) && isPathInWriteSet(peerAllowed, targetReal)) return true
  }
  return false
}

/**
 * Compare the settlement working tree against a captured baseline and report
 * out-of-writeSet changes. Returns `{ status: 'skipped', reason }` (fail-open),
 * `{ status: 'ok', violation: null }`, or
 * `{ status: 'ok', violation: { detectedAt, paths, totalCount, sensitiveCount,
 * truncated, headChanged? } }`.
 */
export async function auditWriteSetChanges({ cwd, writeSet, baseline, peerWriteSets, options } = {}) {
  const {
    execFile = execFileAsync,
    timeoutMs = WRITE_SET_BASELINE_TIMEOUT_MS,
    redact = defaultRedact,
    now = () => Date.now(),
    warn = null,
  } = options ?? {}
  const warnOnce = message => {
    if (typeof warn === 'function') warn(message)
  }
  if (!baseline) {
    warnOnce('easydev writeset audit skipped: no baseline captured')
    return { status: 'skipped', reason: 'write_set_baseline_unavailable' }
  }
  if (baseline.truncated) {
    warnOnce(`easydev writeset baseline was truncated at ${WRITE_SET_BASELINE_MAX_FILES} dirty files`)
  }
  if (!Array.isArray(writeSet) || writeSet.length === 0) {
    return { status: 'skipped', reason: 'write_set_unavailable' }
  }
  let baseCwdReal
  try {
    baseCwdReal = resolveRealWithTail(cwd)
  } catch {
    return { status: 'skipped', reason: 'cwd_unresolvable' }
  }
  const post = await captureWriteSetBaseline(cwd, { execFile, timeoutMs, warn })
  if (!post) {
    warnOnce('easydev writeset audit skipped: git status unavailable')
    return { status: 'skipped', reason: 'git_status_unavailable' }
  }
  const repoRootReal = post.repoRoot
  const headChanged = (post.head ?? null) !== (baseline.head ?? null)
  const changedRepoRels = new Map()
  for (const [repoRel, rec] of post.entries) {
    const prev = baseline.entries.get(repoRel)
    if (!prev || prev.xy !== rec.xy || prev.sig !== rec.sig) changedRepoRels.set(repoRel, rec.xy)
  }
  for (const [repoRel, rec] of baseline.entries) {
    if (!post.entries.has(repoRel)) changedRepoRels.set(repoRel, rec.xy)
  }
  if (headChanged) {
    let diffRaw
    try {
      diffRaw = await runGit(
        ['diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', baseline.head ?? EMPTY_TREE_SHA, 'HEAD'],
        cwd,
        { execFile, timeoutMs, maxBuffer: WRITE_SET_GIT_MAX_BUFFER },
      )
    } catch {
      warnOnce('easydev writeset audit skipped: git diff unavailable')
      return { status: 'skipped', reason: 'git_diff_unavailable' }
    }
    for (const repoRel of parseNameStatusZ(diffRaw)) {
      if (!changedRepoRels.has(repoRel)) changedRepoRels.set(repoRel, 'head')
    }
  }

  const allowedReals = resolveWriteSetTargets(baseCwdReal, writeSet)
  const peers = Array.isArray(peerWriteSets) ? peerWriteSets : []
  const violations = []
  for (const [repoRel] of changedRepoRels) {
    const lexicalAbs = resolve(repoRootReal, repoRel)
    let targetReal = null
    try {
      targetReal = resolveRealWithTail(repoRel, { baseDir: repoRootReal })
    } catch {
      targetReal = null
    }
    const insideBase = local => (
      typeof local === 'string'
      && isStrictlyInside(baseCwdReal, local, { allowSame: false })
    )
    const inOwnWriteSet = insideBase(lexicalAbs)
      && insideBase(targetReal)
      && isPathInWriteSet(allowedReals, lexicalAbs)
      && isPathInWriteSet(allowedReals, targetReal)
    if (inOwnWriteSet) continue
    if (isAttributedToPeer(peers, repoRootReal, lexicalAbs, targetReal)) continue
    violations.push({ lexicalAbs, targetReal })
  }
  if (violations.length === 0) return { status: 'ok', violation: null }

  const totalCount = violations.length
  let sensitiveCount = 0
  let redactionFailed = false
  const displayPaths = []
  for (const violation of violations) {
    let sensitive = !violation.targetReal
    if (!sensitive) {
      try {
        sensitive = isSensitivePath(violation.targetReal, baseCwdReal, undefined, { allowSafeCredentialPaths: false })
          || isSensitivePath(violation.lexicalAbs, baseCwdReal, undefined, { allowSafeCredentialPaths: false })
      } catch {
        sensitive = true
      }
    }
    if (sensitive) {
      sensitiveCount++
      continue
    }
    const inCwd = isStrictlyInside(baseCwdReal, violation.lexicalAbs, { allowSame: false })
    const relFrom = inCwd ? baseCwdReal : repoRootReal
    const relativePosix = relative(relFrom, violation.lexicalAbs).split(sep).join('/')
    const display = inCwd ? relativePosix : `<repo>/${relativePosix}`
    try {
      const redacted = redact(display)
      if (typeof redacted === 'string') displayPaths.push(redacted)
      else redactionFailed = true
    } catch {
      redactionFailed = true
    }
  }
  if (redactionFailed) {
    return {
      status: 'ok',
      violation: {
        detectedAt: now(),
        paths: [],
        totalCount,
        sensitiveCount: totalCount,
        truncated: false,
        ...(headChanged ? { headChanged: true } : {}),
      },
    }
  }
  const truncated = displayPaths.length > WRITE_SET_VIOLATION_MAX_PATHS
  const paths = truncated ? displayPaths.slice(0, WRITE_SET_VIOLATION_MAX_PATHS) : displayPaths
  return {
    status: 'ok',
    violation: {
      detectedAt: now(),
      paths,
      totalCount,
      sensitiveCount,
      truncated,
      ...(headChanged ? { headChanged: true } : {}),
    },
  }
}

/**
 * Auto-capture a read-only, redacted git diff snapshot for `delegate_review`.
 * Returns `null` when `cwd` is not a git repository or redaction fails closed
 * (or `{ unavailable: true, code: 'BASE_REF_UNRESOLVED', ... }` when an
 * explicit `baseRef` with `fallbackToHead: false` cannot be resolved).
 */
export async function captureReviewDiffSnapshot(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return null
  const {
    baseRef = null,
    baseSource = 'HEAD',
    fallbackToHead = true,
    now = () => Date.now(),
    diffDir = tmpdir(),
    inlineMaxBytes = REVIEW_DIFF_INLINE_MAX_BYTES,
    spillMaxBytes = REVIEW_DIFF_SPILL_MAX_BYTES,
    timeoutMs = DEFAULT_REVIEW_DIFF_TIMEOUT_MS,
    execFile = execFileAsync,
    redact = defaultRedact,
  } = options

  const gitOpts = { execFile, timeoutMs, maxBuffer: Math.max(256 * 1024, spillMaxBytes + 128 * 1024) }

  let headSha
  const notGitRepoReason = `当前目录（${cwd}）不是有效的 Git 仓库（无法解析 HEAD），无法基于显式 baseRef 生成 diff 快照；若目标仓库位于子目录中，请显式传入 cwd 参数。`
  try {
    headSha = (await runGit(['rev-parse', '--verify', 'HEAD'], cwd, { execFile, timeoutMs })).trim()
    if (!GIT_SHA_RE.test(headSha)) {
      if (!fallbackToHead) {
        return {
          unavailable: true,
          code: 'BASE_REF_UNRESOLVED',
          baseRef: typeof baseRef === 'string' ? baseRef.trim() : null,
          reason: notGitRepoReason,
        }
      }
      return null
    }
  } catch {
    if (!fallbackToHead) {
      return {
        unavailable: true,
        code: 'BASE_REF_UNRESOLVED',
        baseRef: typeof baseRef === 'string' ? baseRef.trim() : null,
        reason: notGitRepoReason,
      }
    }
    return null
  }

  let effectiveBaseRef = 'HEAD'
  let effectiveBaseSource = baseSource
  if (typeof baseRef === 'string' && baseRef.trim() !== '') {
    const candidate = baseRef.trim()
    if (!isSafeSingleGitRef(candidate)) {
      if (!fallbackToHead) {
        return {
          unavailable: true,
          code: 'BASE_REF_UNRESOLVED',
          baseRef: candidate,
          reason: `baseRef "${candidate}" 格式不合法`,
        }
      }
      return null
    }
    try {
      await runGit(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], cwd, { execFile, timeoutMs })
      effectiveBaseRef = candidate
    } catch {
      if (!fallbackToHead) {
        return {
          unavailable: true,
          code: 'BASE_REF_UNRESOLVED',
          baseRef: candidate,
          reason: `无法在当前仓库解析显式 baseRef "${candidate}"`,
        }
      }
      effectiveBaseRef = 'HEAD'
      effectiveBaseSource = 'HEAD'
    }
  } else {
    effectiveBaseRef = 'HEAD'
    effectiveBaseSource = 'HEAD'
  }

  // The baseline is still pinned to this session's pre-dev snapshot while HEAD
  // has moved on since (concurrent session or manual commit). Flag it so neither
  // the dispatch receipt nor the reviewer brief presents those intervening
  // commits as part of this change set. Only pre-dev baselines can go stale.
  const baseAdvanced = effectiveBaseSource === 'preDevSnapshot' && effectiveBaseRef !== headSha

  let statusShort = ''
  let stat = ''
  let patch = ''
  let untrackedFiles = []
  let diffOverflowedBuffer = false
  // Any git step that fails (except the maxBuffer overflow branch, which keeps
  // the partial diff and sets `truncated`) marks the snapshot degraded so the
  // review brief never presents a failed capture as "no changes".
  const degradedSteps = []

  try {
    statusShort = (await runGit(['--no-optional-locks', 'status', '--short', '--untracked-files=normal', '--', '.', ...SENSITIVE_DIFF_EXCLUDES], cwd, { execFile, timeoutMs })).trimEnd()
  } catch {
    statusShort = ''
    degradedSteps.push('status')
  }

  try {
    stat = (await runGit(['diff', '--no-ext-diff', '--no-textconv', '--stat', effectiveBaseRef, '--', '.', ...REVIEW_DIFF_EXCLUDES], cwd, { execFile, timeoutMs })).trimEnd()
  } catch {
    stat = ''
    degradedSteps.push('stat')
  }

  try {
    patch = await runGit(['diff', '--no-ext-diff', '--no-textconv', effectiveBaseRef, '--', '.', ...REVIEW_DIFF_EXCLUDES], cwd, gitOpts)
  } catch (error) {
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && typeof error?.stdout === 'string') {
      patch = error.stdout
      diffOverflowedBuffer = true
    } else {
      patch = ''
      degradedSteps.push('diff')
    }
  }

  try {
    const rawUntracked = await runGit(['ls-files', '--others', '--exclude-standard'], cwd, { execFile, timeoutMs })
    untrackedFiles = rawUntracked
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, 100)
  } catch {
    untrackedFiles = []
    degradedSteps.push('untracked')
  }

  // Filter out sensitive untracked filenames and redact fail-closed: never
  // surface unredacted diff content or sensitive filenames.
  try {
    untrackedFiles = untrackedFiles
      .filter(file => !isSensitivePath(file, cwd, undefined, { allowSafeCredentialPaths: true }))
      .map(file => redact(file))
    statusShort = truncateUtf8(redact(statusShort), REVIEW_DIFF_SUMMARY_MAX_BYTES).text
    stat = truncateUtf8(redact(stat), REVIEW_DIFF_SUMMARY_MAX_BYTES).text
    patch = redact(patch)
  } catch {
    return null
  }

  const totalDiffBytes = Buffer.byteLength(patch, 'utf8')
  const degradedInfo = degradedSteps.length > 0
    ? { degraded: true, degradedSteps: Object.freeze([...degradedSteps]) }
    : {}
  const hasAnyChange = statusShort.trim().length > 0
    || stat.trim().length > 0
    || totalDiffBytes > 0
    || untrackedFiles.length > 0

  if (!hasAnyChange) {
    return {
      baseRef: effectiveBaseRef,
      baseSource: effectiveBaseSource,
      head: headSha,
      ...(baseAdvanced ? { baseAdvanced: true } : {}),
      empty: true,
      mode: 'empty',
      statusShort: '',
      stat: '',
      untrackedFiles: [],
      diffBytes: 0,
      truncated: false,
      excludedPatterns: REVIEW_DIFF_EXCLUDES,
      ...degradedInfo,
    }
  }

  if (totalDiffBytes <= inlineMaxBytes && !diffOverflowedBuffer) {
    return {
      baseRef: effectiveBaseRef,
      baseSource: effectiveBaseSource,
      head: headSha,
      ...(baseAdvanced ? { baseAdvanced: true } : {}),
      empty: false,
      mode: 'inline',
      statusShort,
      stat,
      untrackedFiles,
      inlineDiff: patch,
      diffBytes: totalDiffBytes,
      truncated: false,
      excludedPatterns: REVIEW_DIFF_EXCLUDES,
      ...degradedInfo,
    }
  }

  const bounded = truncateUtf8(patch, spillMaxBytes)
  const truncated = bounded.truncated || diffOverflowedBuffer
  const fileContent = truncated
    ? `${bounded.text}\n\n# [easydev: diff truncated at ${bounded.bytes} bytes; inspect specific files individually]\n`
    : bounded.text

  try {
    // Use mkdtempSync (0700, unpredictable name) so pre-planted symlinks in
    // shared tmpdir cannot redirect writes or pruning.
    const runDir = mkdtempSync(join(diffDir, REVIEW_DIFF_SUBDIR_PREFIX))
    const filePath = join(runDir, 'review-diff.patch')
    writeFileSync(filePath, fileContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    pruneReviewDiffBaseDir(diffDir, now())
    return {
      baseRef: effectiveBaseRef,
      baseSource: effectiveBaseSource,
      head: headSha,
      ...(baseAdvanced ? { baseAdvanced: true } : {}),
      empty: false,
      mode: 'file',
      statusShort,
      stat,
      untrackedFiles,
      diffPath: filePath,
      diffBytes: Buffer.byteLength(fileContent, 'utf8'),
      totalDiffBytes,
      truncated,
      excludedPatterns: REVIEW_DIFF_EXCLUDES,
      ...degradedInfo,
    }
  } catch {
    // If spilling to disk fails, fall back to a bounded inline preview so the
    // reviewer still gets stat + truncated context.
    const preview = truncateUtf8(patch, inlineMaxBytes)
    return {
      baseRef: effectiveBaseRef,
      baseSource: effectiveBaseSource,
      head: headSha,
      ...(baseAdvanced ? { baseAdvanced: true } : {}),
      empty: false,
      mode: 'inline',
      statusShort,
      stat,
      untrackedFiles,
      inlineDiff: preview.text,
      diffBytes: preview.bytes,
      totalDiffBytes,
      truncated: true,
      excludedPatterns: REVIEW_DIFF_EXCLUDES,
      ...degradedInfo,
    }
  }
}

function resolveGitTargetPath(cwdReal, rawPath, { allowRoot = true } = {}) {
  if (rawPath === undefined || rawPath === null || rawPath === '') return { ok: true, relPath: null }
  if (typeof rawPath !== 'string' || UNSAFE_CONTROL_RE.test(rawPath)) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'path 必须是不含控制字符的单行字符串' }
  }
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || trimmed.length > 512) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'path 必须是非空且不超过 512 字符的路径' }
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'path 不能以 "-" 开头' }
  }
  if (trimmed.startsWith(':') || trimmed.includes(':(') || UNSAFE_PATHSPEC_GLOB_RE.test(trimmed)) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'path 不能包含 pathspec 魔术语法或通配符（:、:(、*、?、[、]）' }
  }
  let targetReal
  try {
    targetReal = resolveRealWithTail(trimmed, { baseDir: cwdReal })
  } catch (error) {
    return { ok: false, code: 'INVALID_ARGS', reason: `path 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!targetReal || !isStrictlyInside(cwdReal, targetReal, { allowSame: allowRoot })) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'path 越出当前工作区边界，拒绝访问' }
  }
  let sensitive = false
  try {
    sensitive = isSensitivePath(targetReal, cwdReal, undefined, { allowSafeCredentialPaths: true })
  } catch {
    return { ok: false, code: 'REDACTION_UNAVAILABLE', reason: '敏感路径守卫规则不可用，fail-closed 拒绝访问' }
  }
  if (sensitive) {
    return { ok: false, code: 'SENSITIVE_PATH', reason: '目标路径命中敏感路径守卫（如 .env / 凭据目录 / .git 敏感文件），拒绝通过 easydev_git_read 访问' }
  }
  const rel = relative(cwdReal, targetReal).split(sep).join('/')
  return { ok: true, relPath: rel === '' ? '.' : rel }
}

/**
 * Execute a parameter-validated read-only git inspection without any shell.
 * Supported ops: `status`, `diff`, `show`, `log`, `blame`.
 */
export async function executeGitRead(cwd, args = {}, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    return { ok: false, code: 'INVALID_CWD', reason: '工作区 cwd 不可用' }
  }
  const op = args?.op
  if (typeof op !== 'string' || !GIT_READ_OPS.includes(op)) {
    return { ok: false, code: 'INVALID_ARGS', reason: `op 必须是 ${GIT_READ_OPS.join(' | ')} 之一` }
  }

  let cwdReal
  try {
    cwdReal = resolveRealWithTail(cwd)
  } catch (error) {
    return { ok: false, code: 'INVALID_CWD', reason: `无效的 cwd：${error instanceof Error ? error.message : String(error)}` }
  }

  const rawMaxBytes = args?.maxBytes
  let maxBytes = GIT_READ_DEFAULT_MAX_BYTES
  if (rawMaxBytes !== undefined && rawMaxBytes !== null) {
    if (!Number.isInteger(rawMaxBytes) || rawMaxBytes < GIT_READ_MIN_MAX_BYTES || rawMaxBytes > GIT_READ_MAX_MAX_BYTES) {
      return { ok: false, code: 'INVALID_ARGS', reason: `maxBytes 必须是 ${GIT_READ_MIN_MAX_BYTES}..${GIT_READ_MAX_MAX_BYTES} 的整数` }
    }
    maxBytes = rawMaxBytes
  }

  const pathCheck = resolveGitTargetPath(cwdReal, args?.path, { allowRoot: op !== 'blame' })
  if (!pathCheck.ok) {
    return { ok: false, code: pathCheck.code ?? 'INVALID_ARGS', reason: pathCheck.reason }
  }
  const relPath = pathCheck.relPath

  const gitArgs = []
  if (op === 'status') {
    gitArgs.push('--no-optional-locks', 'status', '--short', '--branch')
    if (relPath && relPath !== '.') gitArgs.push('--', relPath)
  } else if (op === 'diff') {
    gitArgs.push('diff', '--no-ext-diff', '--no-textconv')
    if (args?.staged === true) gitArgs.push('--cached')
    if (args?.statOnly === true) gitArgs.push('--stat')
    const hasRef = typeof args?.ref === 'string' && args.ref.trim() !== ''
    const hasBase = typeof args?.baseRef === 'string' && args.baseRef.trim() !== ''
    const hasTarget = typeof args?.targetRef === 'string' && args.targetRef.trim() !== ''
    if (hasRef && (hasBase || hasTarget)) {
      return { ok: false, code: 'INVALID_ARGS', reason: 'diff 不能同时指定 ref 与 baseRef/targetRef' }
    }
    if (hasRef) {
      if (!isSafeGitRangeOrRef(args.ref)) {
        return { ok: false, code: 'INVALID_ARGS', reason: 'ref 格式不合法（仅允许安全 git ref 或 a..b / a...b 范围）' }
      }
      gitArgs.push(args.ref.trim())
    } else if (hasBase || hasTarget) {
      if (hasBase && !isSafeSingleGitRef(args.baseRef)) {
        return { ok: false, code: 'INVALID_ARGS', reason: 'baseRef 格式不合法' }
      }
      if (hasTarget && !isSafeSingleGitRef(args.targetRef)) {
        return { ok: false, code: 'INVALID_ARGS', reason: 'targetRef 格式不合法' }
      }
      if (hasBase) gitArgs.push(args.baseRef.trim())
      if (hasTarget) gitArgs.push(args.targetRef.trim())
    }
    gitArgs.push('--', relPath ?? '.', ...SENSITIVE_DIFF_EXCLUDES)
  } else if (op === 'show') {
    const ref = typeof args?.ref === 'string' && args.ref.trim() !== '' ? args.ref.trim() : 'HEAD'
    if (!isSafeSingleGitRef(ref)) {
      return { ok: false, code: 'INVALID_ARGS', reason: 'show 的 ref 格式不合法' }
    }
    gitArgs.push('show', '--no-ext-diff', '--no-textconv', '--no-notes')
    if (args?.statOnly === true) gitArgs.push('--stat', '--format=medium')
    gitArgs.push(ref)
    gitArgs.push('--', relPath ?? '.', ...SENSITIVE_DIFF_EXCLUDES)
  } else if (op === 'log') {
    const rawLimit = args?.limit ?? 20
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
      return { ok: false, code: 'INVALID_ARGS', reason: 'log 的 limit 必须是 1..50 的整数' }
    }
    gitArgs.push('log', `-n`, String(rawLimit), '--oneline', '--decorate=short')
    if (typeof args?.ref === 'string' && args.ref.trim() !== '') {
      if (!isSafeGitRangeOrRef(args.ref)) {
        return { ok: false, code: 'INVALID_ARGS', reason: 'log 的 ref 格式不合法' }
      }
      gitArgs.push(args.ref.trim())
    }
    gitArgs.push('--', relPath ?? '.', ...SENSITIVE_DIFF_EXCLUDES)
  } else if (op === 'blame') {
    if (!relPath || relPath === '.') {
      return { ok: false, code: 'INVALID_ARGS', reason: 'blame 必须指定工作区内的具体文件路径 path' }
    }
    gitArgs.push('blame', '--no-textconv', '--line-porcelain')
    const hasStart = args?.startLine !== undefined && args?.startLine !== null
    const hasEnd = args?.endLine !== undefined && args?.endLine !== null
    if (hasStart || hasEnd) {
      const startLine = args?.startLine
      const endLine = args?.endLine ?? startLine
      if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < startLine || (endLine - startLine) > 200) {
        return { ok: false, code: 'INVALID_ARGS', reason: 'blame 行范围必须是正整数且跨度不超过 200 行' }
      }
      gitArgs.push('-L', `${startLine},${endLine}`)
    }
    if (typeof args?.ref === 'string' && args.ref.trim() !== '') {
      if (!isSafeSingleGitRef(args.ref)) {
        return { ok: false, code: 'INVALID_ARGS', reason: 'blame 的 ref 格式不合法' }
      }
      gitArgs.push(args.ref.trim())
    }
    gitArgs.push('--', relPath)
  }

  const {
    execFile = execFileAsync,
    timeoutMs = DEFAULT_GIT_READ_TIMEOUT_MS,
    redact = defaultRedact,
  } = options

  let rawOutput = ''
  let overflowed = false
  try {
    rawOutput = await runGit(gitArgs, cwdReal, {
      execFile,
      timeoutMs,
      maxBuffer: Math.max(256 * 1024, maxBytes * 2),
    })
  } catch (error) {
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && typeof error?.stdout === 'string') {
      rawOutput = error.stdout
      overflowed = true
    } else {
      const rawDetail = error?.stderr ? String(error.stderr).trim() : (error instanceof Error ? error.message : String(error))
      let detail = 'git command failed'
      try {
        detail = redact(rawDetail) || 'git command failed'
      } catch {
        detail = 'git command failed'
      }
      return { ok: false, code: 'GIT_READ_FAILED', reason: `git ${op} 执行失败：${detail}` }
    }
  }

  let redacted
  try {
    redacted = redact(rawOutput)
  } catch (error) {
    return {
      ok: false,
      code: 'REDACTION_UNAVAILABLE',
      reason: `脱敏规则不可用，fail-closed 拒绝返回 git 输出：${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const bounded = truncateUtf8(redacted, maxBytes)
  return {
    ok: true,
    op,
    ...(relPath ? { path: relPath } : {}),
    output: bounded.text,
    bytes: bounded.bytes,
    truncated: bounded.truncated || overflowed,
  }
}
