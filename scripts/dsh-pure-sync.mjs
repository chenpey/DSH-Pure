#!/usr/bin/env node
/**
 * DSH-Pure safe migrator & sync tool (`scripts/dsh-pure-sync.mjs`).
 *
 * Responsibilities (Phase 1.3):
 *  1. Take over `~/.dsh/AGENTS.md` (including legacy symlinks pointing to
 *     `~/.config/agent-rules/AGENTS.md` or `easy_ai`), writing the composed
 *     `rules/AGENTS.md` with ownership marker.
 *  2. Safely clean up shadowed skill copies in
 *     `~/.agents/skills/{puredev,pureagy,easyresearch}` so DSH-Pure's zero-copy
 *     `bundledSkillDir` skills are not shadowed.
 *  3. Enforce strict ownership checks, conflict blocking on unmanaged user edits,
 *     unique timestamped backups with incremental manifests, path-bounded
 *     `--rollback`, and strict CLI argument validation.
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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeRulesText } from './compose-rules.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SHADOWED_SKILLS = Object.freeze(['puredev', 'pureagy', 'easyresearch'])
const MANAGED_MARKER = '<!-- dsh-pure:managed'

/** `$DSH_HOME` when set, otherwise `~/.dsh`; shared by the CLI, the plugin and the update wrapper. */
export function resolveDshHome(home = homedir()) {
  const env = process.env.DSH_HOME?.trim()
  return env !== undefined && env.length > 0 ? resolve(env) : join(home, '.dsh')
}
const KNOWN_LEGACY_LINK_RE = /(?:^|[\\/])(?:\.config[\\/]agent-rules|easy_ai|DSH-Pure)(?:$|[\\/])/u

function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

function isInsideDir(parentDir, childPath) {
  const rel = relative(resolve(parentDir), resolve(childPath))
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Canonical containment check: rejects symlinks at the child itself and verifies the
 * realpath of an existing child stays inside the realpath of `parentDir`.
 */
function resolveRealWithTail(targetPath) {
  const abs = resolve(targetPath)
  const tail = []
  let probe = abs
  for (;;) {
    try {
      lstatSync(probe)
      break
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
      const parent = dirname(probe)
      if (parent === probe) return abs
      tail.unshift(basename(probe))
      probe = parent
    }
  }
  const realBase = realpathSync(probe)
  return tail.length > 0 ? join(realBase, ...tail) : realBase
}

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
  const rel = relative(parentReal, childReal)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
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

export function planSync({ home = homedir(), dshHome = join(home, '.dsh'), skillsRoot = join(home, '.agents', 'skills'), repoRoot = REPO_ROOT, auto = false } = {}) {
  const dshDir = dshHome
  const agentsTarget = join(dshDir, 'AGENTS.md')
  const backupRoot = join(dshDir, '.dsh-pure-backups')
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
    // explicit `dsh-pure-sync --apply` run.
    let skipped
    if (agentsInfo.exists && agentsInfo.kind !== 'file') {
      skipped = agentsInfo.kind === 'unreadable'
        ? `${agentsTarget} could not be read; left untouched`
        : agentsInfo.managed
          ? `${agentsTarget} is a ${agentsInfo.kind}; run dsh-pure-sync --apply to take it over`
          : `${agentsTarget} (${agentsInfo.kind}) is not managed by DSH-Pure; left untouched`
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
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  }
  flushManifest()

  for (const action of plan.actions) {
    if (action.type === 'write_agents_md') {
      mkdirSync(dirname(action.target), { recursive: true })
      if (action.previousKind === 'symlink' || action.previousKind === 'dangling-symlink') {
        manifest.entries.push({
          type: 'symlink',
          target: action.target,
          linkTarget: action.previousLinkTarget,
        })
        flushManifest()
      } else if (action.previousKind === 'file') {
        const backupPath = join(backupDir, 'AGENTS.md')
        cpSync(action.target, backupPath)
        manifest.entries.push({
          type: 'file',
          target: action.target,
          backupPath,
        })
        flushManifest()
      } else {
        manifest.entries.push({
          type: 'created',
          target: action.target,
        })
        flushManifest()
      }
      const tmp = `${action.target}.dsh-pure-sync-${randomBytes(4).toString('hex')}`
      try {
        writeFileSync(tmp, plan.desiredAgents, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        try {
          // rename(2) replaces the link itself, so taking over a symlink has no
          // window where AGENTS.md is missing.
          renameSync(tmp, action.target)
        } catch (error) {
          // Only a Windows-style refusal to replace an existing link may fall back
          // to unlink + rename; any other failure leaves the original untouched.
          const replacingLink = action.previousKind === 'symlink' || action.previousKind === 'dangling-symlink'
          const linkRefusal = ['EPERM', 'EACCES', 'EEXIST'].includes(error?.code)
          if (process.platform !== 'win32' || !replacingLink || !linkRefusal) throw error
          rmSync(action.target, { force: true })
          renameSync(tmp, action.target)
        }
      } catch (error) {
        try {
          rmSync(tmp, { force: true })
        } catch { /* nothing to clean */ }
        throw error
      }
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

  return { applied: true, blocked: false, inSync: false, conflicts: [], actions: plan.actions, backupDir }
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
  const backupRoot = join(dshHome, '.dsh-pure-backups')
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

  // Pre-validate all entries before deleting or mutating any target
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.target !== 'string' || !isAllowedRollbackTarget(entry.target, dshHome, skillsRoot)) {
      return { rolledBack: false, error: `Refusing to roll back out-of-bounds target: ${String(entry?.target)}` }
    }
    if (!ALLOWED_ENTRY_TYPES.has(entry.type)) {
      return { rolledBack: false, error: `Refusing to roll back unknown entry type: ${String(entry.type)}` }
    }
    if (entry.type === 'symlink') {
      if (typeof entry.linkTarget !== 'string' || entry.linkTarget.length === 0) {
        return { rolledBack: false, error: 'Refusing to roll back symlink entry with missing/invalid linkTarget' }
      }
    }
    if (entry.type === 'file' || entry.type === 'dir') {
      if (typeof entry.backupPath !== 'string' || !isRealInsideDir(backupDir, entry.backupPath)) {
        return { rolledBack: false, error: `Refusing to read out-of-bounds backupPath: ${String(entry.backupPath)}` }
      }
      if (!existsSync(entry.backupPath)) {
        return { rolledBack: false, error: `Backup payload missing before restore: ${entry.backupPath}` }
      }
    }
  }

  for (const entry of entries) {
    mkdirSync(dirname(entry.target), { recursive: true })
    rmSync(entry.target, { recursive: true, force: true })
    if (entry.type === 'symlink') {
      symlinkSync(entry.linkTarget, entry.target)
    } else if (entry.type === 'file') {
      cpSync(entry.backupPath, entry.target)
    } else if (entry.type === 'dir') {
      cpSync(entry.backupPath, entry.target, { recursive: true })
    }
    // type === 'created': already removed by rmSync above
  }
  return { rolledBack: true, backupId: chosen, restoredCount: entries.length }
}

function isMainModule() {
  if (!process.argv[1]) return false
  const self = fileURLToPath(import.meta.url)
  const normalize = path => (process.platform === 'win32' ? path.toLowerCase() : path)
  try {
    return normalize(realpathSync(process.argv[1])) === normalize(realpathSync(self))
  } catch {
    return normalize(resolve(process.argv[1])) === normalize(resolve(self))
  }
}

if (isMainModule()) {
  const rawArgs = process.argv.slice(2)
  const ALLOWED_FLAGS = new Set(['--check', '--apply', '--rollback'])
  const unknown = rawArgs.filter(a => !ALLOWED_FLAGS.has(a))
  if (unknown.length > 0 || rawArgs.length > 1) {
    console.error(`Usage: dsh-pure-sync [--check | --apply | --rollback] (invalid args: ${rawArgs.join(' ')})`)
    process.exit(2)
  }
  const mode = rawArgs[0] ?? '--check'
  const options = { dshHome: resolveDshHome() }
  if (mode === '--rollback') {
    const res = rollbackSync(options)
    if (!res.rolledBack) {
      console.error(`dsh-pure-sync rollback failed: ${res.error}`)
      process.exit(1)
    }
    console.log(`dsh-pure-sync rolled back backup ${res.backupId} (${res.restoredCount} entries restored)`)
    process.exit(0)
  }
  if (mode === '--apply') {
    const res = applySync(options)
    if (res.blocked) {
      console.error('dsh-pure-sync blocked due to unmanaged conflicts:')
      for (const c of res.conflicts) console.error(`- ${c.target}: ${c.reason}`)
      process.exit(2)
    }
    if (res.inSync) {
      console.log('dsh-pure-sync: already in sync.')
    } else {
      console.log(`dsh-pure-sync: applied ${res.actions.length} action(s). Backup: ${res.backupDir}`)
    }
    process.exit(0)
  }
  // --check
  const plan = planSync(options)
  console.log(JSON.stringify({
    ok: plan.ok,
    inSync: plan.inSync,
    actions: plan.actions,
    conflicts: plan.conflicts,
  }, null, 2))
  process.exit(plan.ok ? 0 : 2)
}
