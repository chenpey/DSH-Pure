/**
 * EasyDev global rules sync core (`plugin/lib/rules-sync-core.js`).
 *
 * The single implementation behind both `plugin/rules-sync.js` (auto mode on
 * profile load) and the `scripts/easydev-sync.mjs` CLI:
 *  1. Take over `$DSH_HOME/AGENTS.md` (including legacy symlinks pointing to
 *     `~/.config/agent-rules/AGENTS.md` or `easy_ai`), writing the composed
 *     `rules/AGENTS.md` with the ownership marker.
 *  2. Safely clean up shadowed skill copies in
 *     `~/.agents/skills/{easydev,pureagy,easyresearch}` so EasyDev's zero-copy
 *     `bundledSkillDir` skills are not shadowed.
 *  3. Enforce strict ownership checks, conflict blocking on unmanaged user edits,
 *     unique timestamped backups with incremental manifests and path-bounded
 *     rollback.
 *
 * Never import from `scripts/`: the Host plugin loads without the CLIs.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { composeRulesText } from './rules-compose.js'
import { MANAGED_MARKER, PACKAGE_ROOT, isStrictlyInside, resolveRealWithTail, writeFileAtomic } from './shared.js'

export { resolveDshHome } from './shared.js'

const SHADOWED_SKILLS = Object.freeze(['easydev', 'puredev', 'pureagy', 'easyresearch'])

const KNOWN_LEGACY_LINK_RE = /(?:^|[\\/])(?:\.config[\\/]agent-rules|easy_ai|DSH-Pure|EasyDev)(?:$|[\\/])/u

function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Canonical containment check: rejects symlinks at the child itself and verifies the
 * realpath of an existing child stays inside the realpath of `parentDir`.
 */
function isRealInsideDir(parentDir, childPath) {
  let parentReal
  try {
    parentReal = realpathSync(parentDir)
  } catch {
    return false
  }
  let st = null
  try {
    st = lstatSync(childPath)
  } catch (err) {
    if (err?.code !== 'ENOENT') return false
  }
  if (st && st.isSymbolicLink()) return false
  let childReal
  try {
    childReal = resolveRealWithTail(childPath)
  } catch {
    return false
  }
  return isStrictlyInside(parentReal, childReal)
}

function isSafeBackupEntryName(name) {
  return typeof name === 'string' && name.length > 0 && !name.includes('/') && !name.includes('\\')
    && name !== '.' && name !== '..'
}

function isKnownLegacyLinkTarget(linkTarget, linkLocation) {
  if (typeof linkTarget !== 'string' || linkTarget.trim().length === 0) return false
  const resolved = resolve(dirname(linkLocation), linkTarget)
  return KNOWN_LEGACY_LINK_RE.test(linkTarget) || KNOWN_LEGACY_LINK_RE.test(resolved)
}

function isManagedAgentsContent(content) {
  if (content.startsWith(MANAGED_MARKER)) return true
  const lines = content.split(/\r?\n/u).slice(0, 8)
  const firstNonEmpty = lines.find(l => l.trim().length > 0)?.trim() ?? ''
  return firstNonEmpty === '# 全局工作规则' && lines.some(l => l.includes('最高原则：正确性与安全优于速度'))
}

function isLegacyManagedAgentsTarget(targetPath) {
  let lst
  try {
    lst = lstatSync(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, managed: true, kind: 'missing' }
    return { exists: true, managed: false, kind: 'other' }
  }
  if (lst.isSymbolicLink()) {
    let link
    try {
      link = readlinkSync(targetPath)
    } catch {
      return { exists: true, managed: false, kind: 'unreadable' }
    }
    const managed = isKnownLegacyLinkTarget(link, targetPath)
    const kind = existsSync(targetPath) ? 'symlink' : 'dangling-symlink'
    return { exists: true, managed, kind, linkTarget: link }
  }
  if (!lst.isFile()) {
    return { exists: true, managed: false, kind: 'other' }
  }
  let content
  try {
    content = readFileSync(targetPath, 'utf8')
  } catch {
    return { exists: true, managed: false, kind: 'unreadable' }
  }
  return {
    exists: true,
    managed: isManagedAgentsContent(content),
    hasMarker: content.startsWith(MANAGED_MARKER),
    kind: 'file',
    sha256: sha256(content),
  }
}

function hasStrictSkillFrontmatter(text, skillName) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  if (!fm) return false
  const nameRe = new RegExp(`^name:\\s*['"]?${skillName}['"]?\\s*$`, 'mu')
  return nameRe.test(fm[1])
}

function inspectShadowedSkillDir(skillDir, skillName) {
  let lst
  try {
    lst = lstatSync(skillDir)
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, managed: true, kind: 'missing' }
    return { exists: true, managed: false, kind: 'other' }
  }
  if (lst.isSymbolicLink()) {
    let link
    try {
      link = readlinkSync(skillDir)
    } catch {
      return { exists: true, managed: false, kind: 'unreadable' }
    }
    const managed = isKnownLegacyLinkTarget(link, skillDir)
    return { exists: true, managed, kind: 'symlink', linkTarget: link }
  }
  if (!lst.isDirectory()) {
    return { exists: true, managed: false, kind: 'other' }
  }
  const skillMd = join(skillDir, 'SKILL.md')
  let mdStat
  try {
    mdStat = lstatSync(skillMd)
  } catch {
    return { exists: true, managed: false, kind: 'unmanaged-dir' }
  }
  if (!mdStat.isFile() || mdStat.isSymbolicLink()) {
    return { exists: true, managed: false, kind: 'unmanaged-dir' }
  }
  let text
  try {
    text = readFileSync(skillMd, 'utf8')
  } catch {
    return { exists: true, managed: false, kind: 'unreadable' }
  }
  const managed = hasStrictSkillFrontmatter(text, skillName)
  return { exists: true, managed, kind: 'dir' }
}

export function planSync({ home = homedir(), dshHome = join(home, '.dsh'), skillsRoot = join(home, '.agents', 'skills'), repoRoot = PACKAGE_ROOT, auto = false } = {}) {
  const dshDir = dshHome
  const agentsTarget = join(dshDir, 'AGENTS.md')
  const backupRoot = join(dshDir, '.easydev-backups')
  const desiredAgents = composeRulesText({
    base: readFileSync(join(repoRoot, 'rules', 'base.md'), 'utf8'),
    profile: readFileSync(join(repoRoot, 'rules', 'profile-fullstack.md'), 'utf8'),
  })

  const agentsInfo = isLegacyManagedAgentsTarget(agentsTarget)
  const conflicts = []
  const actions = []

  if (auto) {
    // Profile-load / update path: only ever (re)write the marked file itself.
    // Legacy symlinks, marker-less files and shadowed skill copies stay with the
    // explicit `easydev-sync --apply` run.
    let skipped
    if (agentsInfo.exists && agentsInfo.kind !== 'file') {
      skipped = agentsInfo.kind === 'unreadable'
        ? `${agentsTarget} could not be read; left untouched`
        : agentsInfo.managed
          ? `${agentsTarget} is a ${agentsInfo.kind}; run easydev-sync --apply to take it over`
          : `${agentsTarget} (${agentsInfo.kind}) is not managed by EasyDev; left untouched`
    } else if (agentsInfo.exists && agentsInfo.hasMarker !== true) {
      skipped = `unmanaged AGENTS.md at ${agentsTarget} (no ownership marker); left untouched`
    } else if (!agentsInfo.exists || agentsInfo.sha256 !== sha256(desiredAgents)) {
      actions.push({
        type: 'write_agents_md',
        target: agentsTarget,
        previousKind: agentsInfo.kind,
        previousLinkTarget: agentsInfo.linkTarget ?? null,
      })
    }
    return {
      ok: true,
      inSync: skipped === undefined && actions.length === 0,
      skipped,
      home,
      dshDir,
      agentsTarget,
      skillsRoot,
      backupRoot,
      desiredAgents,
      actions,
      conflicts,
    }
  }

  if (agentsInfo.exists && !agentsInfo.managed) {
    conflicts.push({
      target: agentsTarget,
      reason: agentsInfo.kind === 'unreadable'
        ? `${agentsTarget} could not be read; refusing to touch it`
        : `Unmanaged user file or symlink at ${agentsTarget}; refusing to overwrite without manual intervention`,
    })
  } else if (!agentsInfo.exists || agentsInfo.kind !== 'file' || agentsInfo.sha256 !== sha256(desiredAgents)) {
    actions.push({
      type: 'write_agents_md',
      target: agentsTarget,
      previousKind: agentsInfo.kind,
      previousLinkTarget: agentsInfo.linkTarget ?? null,
    })
  }

  for (const skill of SHADOWED_SKILLS) {
    const dir = join(skillsRoot, skill)
    const info = inspectShadowedSkillDir(dir, skill)
    if (!info.exists) continue
    if (!info.managed) {
      conflicts.push({
        target: dir,
        reason: `Unmanaged directory or symlink at ${dir} (missing expected ${skill} SKILL.md ownership); refusing to remove`,
      })
    } else {
      actions.push({
        type: 'remove_shadowed_skill',
        skill,
        target: dir,
        previousKind: info.kind,
        previousLinkTarget: info.linkTarget ?? null,
      })
    }
  }

  return {
    ok: conflicts.length === 0,
    inSync: conflicts.length === 0 && actions.length === 0,
    home,
    dshDir,
    agentsTarget,
    skillsRoot,
    backupRoot,
    desiredAgents,
    actions,
    conflicts,
  }
}

/**
 * Apply a `planSync` plan and record backups under `$DSH_HOME/.easydev-backups`.
 * Throws before creating any backup directory or file when an existing backup
 * root is a symlink or its realpath escapes the realpath of `dshHome` (unlike
 * target conflicts, which are returned as `blocked: true`).
 */
export function applySync(options = {}) {
  const plan = planSync(options)
  if (plan.skipped !== undefined) {
    return { applied: false, blocked: false, inSync: false, skipped: plan.skipped, conflicts: [], actions: [], backupDir: null }
  }
  if (!plan.ok) {
    return { applied: false, blocked: true, inSync: false, conflicts: plan.conflicts, actions: plan.actions, backupDir: null }
  }
  if (plan.inSync) {
    return { applied: false, blocked: false, inSync: true, conflicts: [], actions: [], backupDir: null }
  }

  let backupRootStat = null
  try {
    backupRootStat = lstatSync(plan.backupRoot)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (backupRootStat !== null && !isRealInsideDir(plan.dshDir, plan.backupRoot)) {
    throw new Error(`Refusing to write backups to ${plan.backupRoot}: backup root is a symlink or its realpath escapes ${plan.dshDir}`)
  }

  const stamp = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomBytes(4).toString('hex')}`
  const backupDir = join(plan.backupRoot, stamp)
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })

  const manifestPath = join(backupDir, 'manifest.json')
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    entries: [],
  }
  const flushManifest = () => {
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { tempTag: 'easydev-manifest', mode: 0o600 })
  }
  flushManifest()

  try {
    for (const action of plan.actions) {
      if (action.type === 'write_agents_md') {
        mkdirSync(dirname(action.target), { recursive: true })
        const managedSha256 = sha256(plan.desiredAgents)
        if (action.previousKind === 'symlink' || action.previousKind === 'dangling-symlink') {
          manifest.entries.push({
            type: 'symlink',
            target: action.target,
            linkTarget: action.previousLinkTarget,
            managedSha256,
          })
          flushManifest()
        } else if (action.previousKind === 'file') {
          const backupPath = join(backupDir, 'AGENTS.md')
          cpSync(action.target, backupPath)
          manifest.entries.push({
            type: 'file',
            target: action.target,
            backupPath,
            managedSha256,
          })
          flushManifest()
        } else {
          manifest.entries.push({
            type: 'created',
            target: action.target,
            managedSha256,
          })
          flushManifest()
        }
        writeFileAtomic(action.target, plan.desiredAgents, {
          tempTag: 'easydev-sync',
          mode: 0o600,
          preserveMode: false,
          replaceLinkOnWindows: action.previousKind === 'symlink' || action.previousKind === 'dangling-symlink',
        })
      } else if (action.type === 'remove_shadowed_skill') {
        if (action.previousKind === 'symlink') {
          manifest.entries.push({
            type: 'symlink',
            target: action.target,
            linkTarget: action.previousLinkTarget,
          })
          flushManifest()
          rmSync(action.target, { force: true })
        } else if (action.previousKind === 'dir') {
          const backupPath = join(backupDir, 'skills', action.skill)
          mkdirSync(dirname(backupPath), { recursive: true })
          cpSync(action.target, backupPath, { recursive: true })
          manifest.entries.push({
            type: 'dir',
            target: action.target,
            backupPath,
          })
          flushManifest()
          rmSync(action.target, { recursive: true, force: true })
        }
      }
    }
  } catch (error) {
    const originalMessage = error instanceof Error ? error.message : String(error)
    const undo = undoManifestEntries(manifest.entries)
    if (undo.failures.length === 0 && undo.warnings.length === 0) {
      try {
        manifest.rolledBackAt = new Date().toISOString()
        flushManifest()
      } catch (markError) {
        undo.failures.push(`failed to mark manifest as rolled back: ${markError instanceof Error ? markError.message : String(markError)}`)
      }
    }
    const outcome = undo.failures.length > 0
      ? `undo failed or incomplete: ${undo.failures.join('; ')}`
      : undo.warnings.length > 0
        ? `undo of completed actions finished with warnings (some items skipped): ${undo.warnings.join('; ')}`
        : 'undo of completed actions succeeded'
    const applyError = new Error(`${originalMessage}; ${outcome}`)
    applyError.undoWarnings = undo.warnings
    throw applyError
  }

  return { applied: true, blocked: false, inSync: false, conflicts: [], actions: plan.actions, backupDir }
}

function isOwnedManagedContent(targetPath, managedSha256) {
  if (typeof managedSha256 !== 'string') return false
  const state = isLegacyManagedAgentsTarget(targetPath)
  return state.exists && state.kind === 'file' && state.hasMarker === true
    && state.sha256 === managedSha256.toLowerCase()
}

function lstatExists(targetPath) {
  try {
    lstatSync(targetPath)
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
}

/** Byte-for-byte signature of a managed tree (relative path, kind, content hash/link target). */
function treeSignature(root) {
  const lines = []
  const walk = (dir, prefix) => {
    const names = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of names) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        lines.push(`d ${rel}`)
        walk(full, rel)
      } else if (entry.isSymbolicLink()) {
        lines.push(`l ${rel} ${readlinkSync(full)}`)
      } else if (entry.isFile()) {
        lines.push(`f ${rel} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`)
      } else {
        // Sockets/FIFOs/devices are never read (they could block): kind only.
        lines.push(`o ${rel}`)
      }
    }
  }
  walk(root, '')
  return lines.join('\n')
}

/**
 * Best-effort compensating undo for a failed `applySync`, in reverse manifest
 * order. Never deletes or overwrites user content that fails the ownership
 * check; non-fatal skips are reported as warnings, real restore errors as failures.
 * Exported for the sync tests only — it is not part of the package `exports` map.
 */
export function undoManifestEntries(entries) {
  const failures = []
  const warnings = []
  for (const entry of [...entries].reverse()) {
    try {
      if (entry.type === 'created') {
        if (!lstatExists(entry.target)) continue
        if (!isOwnedManagedContent(entry.target, entry.managedSha256)) {
          warnings.push(`left ${entry.target} untouched: target is not the managed content written by this sync`)
          continue
        }
        rmSync(entry.target, { force: true })
      } else if (entry.type === 'file') {
        if (isOwnedManagedContent(entry.target, entry.managedSha256)) {
          const backupText = readFileSync(entry.backupPath, 'utf8')
          writeFileAtomic(entry.target, backupText, {
            tempTag: 'easydev-undo',
            mode: 0o600,
            preserveMode: false,
          })
        } else if (!lstatExists(entry.target)) {
          warnings.push(`left ${entry.target} missing: target disappeared before undo could verify it`)
        } else {
          const current = isLegacyManagedAgentsTarget(entry.target)
          if (current.kind !== 'file' || readFileSync(entry.target, 'utf8') !== readFileSync(entry.backupPath, 'utf8')) {
            warnings.push(`left ${entry.target} untouched: target is not the managed content written by this sync`)
          }
        }
      } else if (entry.type === 'symlink') {
        const current = lstatExists(entry.target) ? lstatSync(entry.target) : null
        if (current === null) {
          mkdirSync(dirname(entry.target), { recursive: true })
          symlinkSync(entry.linkTarget, entry.target)
        } else if (current.isSymbolicLink() && readlinkSync(entry.target) === entry.linkTarget) {
          // Already the original link: the mutation never happened or was reverted.
        } else if (entry.managedSha256 !== undefined && isOwnedManagedContent(entry.target, entry.managedSha256)) {
          // AGENTS.md symlink takeover already replaced the link with our verified
          // managed file; only remove that verified content to restore the link.
          rmSync(entry.target, { force: true })
          symlinkSync(entry.linkTarget, entry.target)
        } else {
          warnings.push(`left ${entry.target} untouched: target exists, cannot recreate symlink`)
        }
      } else if (entry.type === 'dir') {
        // The backup is the authoritative pre-apply copy of a EasyDev-managed
        // shadowed-skill directory. Only restore a missing target or rebuild a
        // half-removed remnant that is a strict subset of the backup; never wipe
        // a target that gained user files or became a symlink or a non-directory.
        if (!lstatExists(entry.target)) {
          mkdirSync(dirname(entry.target), { recursive: true })
          cpSync(entry.backupPath, entry.target, { recursive: true })
          continue
        }
        const targetStat = lstatSync(entry.target)
        if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) {
          warnings.push(`left ${entry.target} untouched: target is not a directory or is a symlink`)
          continue
        }
        let targetSig
        let backupSig
        try {
          targetSig = treeSignature(entry.target)
          backupSig = treeSignature(entry.backupPath)
        } catch (error) {
          warnings.push(`left ${entry.target} untouched: failed to inspect directory tree (${error instanceof Error ? error.message : String(error)})`)
          continue
        }
        if (targetSig === backupSig) continue
        const backupLines = new Set(backupSig === '' ? [] : backupSig.split('\n'))
        const isSubset = (targetSig === '' ? [] : targetSig.split('\n')).every(line => backupLines.has(line))
        if (isSubset) {
          rmSync(entry.target, { recursive: true, force: true })
          cpSync(entry.backupPath, entry.target, { recursive: true })
        } else {
          warnings.push(`left ${entry.target} untouched: target differs from the backup`)
        }
      }
    } catch (error) {
      failures.push(`${entry.type} ${entry.target}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { failures, warnings }
}

function isAllowedRollbackTarget(targetPath, dshHome, skillsRoot) {
  const resolved = resolve(targetPath)
  if (resolved === resolve(dshHome, 'AGENTS.md')) return true
  return SHADOWED_SKILLS.some(skill => resolved === resolve(skillsRoot, skill))
}

export function rollbackSync({ home = homedir(), dshHome = join(home, '.dsh'), skillsRoot = join(home, '.agents', 'skills'), backupId = null } = {}) {
  if (backupId !== null) {
    if (typeof backupId !== 'string' || !backupId || backupId.includes('/') || backupId.includes('\\') || backupId === '.' || backupId === '..') {
      return { rolledBack: false, error: `Invalid backupId: ${String(backupId)}` }
    }
  }
  const backupRoot = join(dshHome, '.easydev-backups')
  if (!existsSync(backupRoot)) {
    return { rolledBack: false, error: `No backup directory found at ${backupRoot}` }
  }
  const backups = readdirSync(backupRoot)
    .filter(name => {
      if (!isSafeBackupEntryName(name)) return false
      const dir = join(backupRoot, name)
      try {
        const st = lstatSync(dir)
        if (st.isSymbolicLink() || !st.isDirectory()) return false
      } catch {
        return false
      }
      return existsSync(join(dir, 'manifest.json'))
    })
    .sort()
  if (backups.length === 0) {
    return { rolledBack: false, error: 'No backups available to roll back' }
  }

  const chosen = backupId !== null ? backupId : backups.at(-1)

  const backupDir = join(backupRoot, chosen)
  if (!isRealInsideDir(backupRoot, backupDir)) {
    return { rolledBack: false, error: `Backup path escapes backup root or is a symlink: ${chosen}` }
  }
  const manifestPath = join(backupDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return { rolledBack: false, error: `Backup manifest missing: ${manifestPath}` }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { rolledBack: false, error: `Backup manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.entries)) {
    return { rolledBack: false, error: 'Backup manifest has an invalid shape (entries must be an array)' }
  }
  const entries = [...manifest.entries].reverse()
  const ALLOWED_ENTRY_TYPES = new Set(['created', 'file', 'dir', 'symlink'])

  // Pre-validate manifest entry bounds/shapes even on idempotent already-rolled-back manifests
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.target !== 'string' || !isAllowedRollbackTarget(entry.target, dshHome, skillsRoot)) {
      return { rolledBack: false, error: `Refusing to roll back out-of-bounds target: ${String(entry?.target)}` }
    }
    if (!ALLOWED_ENTRY_TYPES.has(entry.type)) {
      return { rolledBack: false, error: `Refusing to roll back unknown entry type: ${String(entry.type)}` }
    }
  }
  if (typeof manifest.rolledBackAt === 'string' && manifest.rolledBackAt.length > 0) {
    return { rolledBack: true, alreadyRolledBack: true, backupId: chosen, restoredCount: 0 }
  }

  // Pre-validate payloads + ownership before deleting or mutating any target
  const agentsTargetResolved = resolve(dshHome, 'AGENTS.md')
  const warnings = []
  const alreadyRestored = new Set()
  for (const entry of entries) {
    if (entry.type === 'symlink') {
      if (typeof entry.linkTarget !== 'string' || entry.linkTarget.length === 0) {
        return { rolledBack: false, error: 'Refusing to roll back symlink entry with missing/invalid linkTarget' }
      }
    }
    if (entry.type === 'file' || entry.type === 'dir') {
      if (typeof entry.backupPath !== 'string' || !isRealInsideDir(backupDir, entry.backupPath)) {
        return { rolledBack: false, error: `Refusing to read out-of-bounds backupPath: ${String(entry.backupPath)}` }
      }
      let backupStat
      try {
        backupStat = lstatSync(entry.backupPath)
      } catch {
        return { rolledBack: false, error: `Backup payload missing before restore: ${entry.backupPath}` }
      }
      if (entry.type === 'file' && !backupStat.isFile()) {
        return { rolledBack: false, error: `Backup payload is not a regular file before restore: ${entry.backupPath}` }
      }
      if (entry.type === 'dir' && !backupStat.isDirectory()) {
        return { rolledBack: false, error: `Backup payload is not a directory before restore: ${entry.backupPath}` }
      }
    }
    // Ownership check on the current target: never rm -rf user-created/edited
    // content that appeared after `--apply`. Anchor against the hash recorded at
    // apply time so cross-version upgrades can still roll back cleanly.
    const resolvedTarget = resolve(entry.target)
    if (resolvedTarget === agentsTargetResolved) {
      const currentState = isLegacyManagedAgentsTarget(entry.target)
      if (currentState.exists) {
        const hasRecordedHash = Object.hasOwn(entry, 'managedSha256') && entry.managedSha256 !== undefined
        if (hasRecordedHash && (typeof entry.managedSha256 !== 'string' || !/^[0-9a-f]{64}$/iu.test(entry.managedSha256))) {
          return {
            rolledBack: false,
            error: `Refusing to roll back ${entry.target}: backup manifest has invalid managedSha256`,
          }
        }
        const expectedHash = hasRecordedHash ? entry.managedSha256.toLowerCase() : null
        const isOwned = expectedHash !== null
          ? (currentState.kind === 'file' && currentState.hasMarker === true && currentState.sha256 === expectedHash)
          : (currentState.kind === 'file' && currentState.hasMarker === true)
        if (!isOwned) {
          // A crash between manifest flush and writeFileAtomic (or our own undo)
          // can leave the target byte-identical to the backup: already restored.
          let matchesBackup = false
          if (entry.type === 'file' && currentState.kind === 'file') {
            try {
              matchesBackup = readFileSync(entry.target).equals(readFileSync(entry.backupPath))
            } catch {
              matchesBackup = false
            }
          }
          if (matchesBackup) {
            alreadyRestored.add(entry)
            continue
          }
          return {
            rolledBack: false,
            error: `Refusing to roll back ${entry.target}: current file was modified outside EasyDev management, or was already restored to its pre-sync content by the automatic undo of a failed apply; restore it manually from the backup if needed`,
          }
        }
        if (expectedHash === null) {
          warnings.push(`legacy backup ${chosen} has no managedSha256; verified marker only`)
        }
      }
    } else {
      // Shadowed skill target: after `--apply` it should be absent; if a user
      // recreated it later, refuse to wipe it without manual cleanup.
      let existing = null
      try {
        existing = lstatSync(entry.target)
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return { rolledBack: false, error: `Refusing to roll back ${entry.target}: cannot inspect current target` }
        }
      }
      if (existing !== null) {
        return {
          rolledBack: false,
          error: `Refusing to roll back ${entry.target}: target was recreated after sync, restored by an earlier rollback whose rolledBackAt marker could not be saved, or left by an interrupted apply; move or remove it manually first`,
        }
      }
    }
  }

  for (const entry of entries) {
    if (alreadyRestored.has(entry)) continue
    try {
      mkdirSync(dirname(entry.target), { recursive: true })
      if (entry.type === 'file') {
        const backupText = readFileSync(entry.backupPath, 'utf8')
        writeFileAtomic(entry.target, backupText, {
          tempTag: 'easydev-rollback',
          mode: 0o600,
          preserveMode: false,
        })
      } else {
        rmSync(entry.target, { recursive: true, force: true })
        if (entry.type === 'symlink') {
          symlinkSync(entry.linkTarget, entry.target)
        } else if (entry.type === 'dir') {
          cpSync(entry.backupPath, entry.target, { recursive: true })
        }
        // type === 'created': already removed by rmSync above
      }
    } catch (error) {
      return {
        rolledBack: false,
        error: `Failed to restore ${entry.target}: ${error instanceof Error ? error.message : String(error)}`,
        ...(warnings.length > 0 ? { warnings } : {}),
      }
    }
  }
  let markerPersisted = true
  try {
    manifest.rolledBackAt = new Date().toISOString()
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { tempTag: 'easydev-manifest', mode: 0o600 })
  } catch (error) {
    markerPersisted = false
    warnings.push(`failed to mark manifest as rolled back: ${error instanceof Error ? error.message : String(error)}`)
  }
  return {
    rolledBack: true,
    backupId: chosen,
    restoredCount: entries.length,
    markerPersisted,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
