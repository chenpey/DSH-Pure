#!/usr/bin/env node
/**
 * DSH-Pure safe migrator & sync tool (`scripts/dsh-pure-sync.mjs`).
 *
 * Responsibilities (Phase 1.3):
 *  1. Take over `~/.dsh/AGENTS.md` (including legacy symlinks pointing to
 *     `~/.config/agent-rules/AGENTS.md` or `easy_ai`), writing the composed
 *     `rules/AGENTS.md` with ownership marker.
 *  2. Safely clean up legacy shadowed skill copies in
 *     `~/.agents/skills/{easydev,easyagy,easyresearch}` so DSH-Pure's zero-copy
 *     `bundledSkillDir` skills are not shadowed.
 *  3. Enforce ownership checks, conflict blocking on unmanaged user edits,
 *     timestamped backups, `--check`, `--apply`, and `--rollback`.
 */
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeRulesText } from './compose-rules.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const LEGACY_SKILLS = Object.freeze(['easydev', 'easyagy', 'easyresearch'])
const MANAGED_MARKER = '<!-- dsh-pure:managed'

function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

function isLegacyManagedAgentsTarget(targetPath) {
  if (!existsSync(targetPath)) {
    try {
      const lst = lstatSync(targetPath)
      if (!lst.isSymbolicLink()) return { exists: false, managed: true, kind: 'missing' }
      const link = readlinkSync(targetPath)
      return { exists: true, managed: true, kind: 'dangling-symlink', linkTarget: link }
    } catch {
      return { exists: false, managed: true, kind: 'missing' }
    }
  }
  const lst = lstatSync(targetPath)
  if (lst.isSymbolicLink()) {
    const link = readlinkSync(targetPath)
    const isKnownLegacy = link.includes('agent-rules') || link.includes('easy_ai') || link.includes('DSH-Pure')
    return { exists: true, managed: isKnownLegacy, kind: 'symlink', linkTarget: link }
  }
  if (!lst.isFile()) {
    return { exists: true, managed: false, kind: 'other' }
  }
  const content = readFileSync(targetPath, 'utf8')
  const isManaged = content.startsWith(MANAGED_MARKER)
    || content.includes('全局工作规则')
    || content.includes('easy_ai')
  return { exists: true, managed: isManaged, kind: 'file', sha256: sha256(content) }
}

function inspectLegacySkillDir(skillDir, skillName) {
  let lst
  try {
    lst = lstatSync(skillDir)
  } catch {
    return { exists: false, managed: true, kind: 'missing' }
  }
  if (lst.isSymbolicLink()) {
    const link = readlinkSync(skillDir)
    const managed = link.includes('easy_ai') || link.includes('DSH-Pure') || link.includes(skillName)
    return { exists: true, managed, kind: 'symlink', linkTarget: link }
  }
  if (!lst.isDirectory()) {
    return { exists: true, managed: false, kind: 'other' }
  }
  const skillMd = join(skillDir, 'SKILL.md')
  if (!existsSync(skillMd)) {
    return { exists: true, managed: false, kind: 'unmanaged-dir' }
  }
  const text = readFileSync(skillMd, 'utf8')
  const hasFrontmatter = text.includes(`name: ${skillName}`)
  return { exists: true, managed: hasFrontmatter, kind: 'dir' }
}

export function planSync({ home = homedir(), repoRoot = REPO_ROOT } = {}) {
  const dshDir = join(home, '.dsh')
  const agentsTarget = join(dshDir, 'AGENTS.md')
  const skillsRoot = join(home, '.agents', 'skills')
  const backupRoot = join(dshDir, '.dsh-pure-backups')
  const desiredAgents = composeRulesText({
    base: readFileSync(join(repoRoot, 'rules', 'base.md'), 'utf8'),
    profile: readFileSync(join(repoRoot, 'rules', 'profile-fullstack.md'), 'utf8'),
  })

  const agentsInfo = isLegacyManagedAgentsTarget(agentsTarget)
  const conflicts = []
  const actions = []

  if (agentsInfo.exists && !agentsInfo.managed) {
    conflicts.push({
      target: agentsTarget,
      reason: `Unmanaged user file or symlink at ${agentsTarget}; refusing to overwrite without manual intervention`,
    })
  } else if (!agentsInfo.exists || agentsInfo.kind !== 'file' || agentsInfo.sha256 !== sha256(desiredAgents)) {
    actions.push({
      type: 'write_agents_md',
      target: agentsTarget,
      previousKind: agentsInfo.kind,
      previousLinkTarget: agentsInfo.linkTarget ?? null,
    })
  }

  for (const skill of LEGACY_SKILLS) {
    const dir = join(skillsRoot, skill)
    const info = inspectLegacySkillDir(dir, skill)
    if (!info.exists) continue
    if (!info.managed) {
      conflicts.push({
        target: dir,
        reason: `Unmanaged directory at ${dir} (missing expected ${skill} SKILL.md ownership); refusing to remove`,
      })
    } else {
      actions.push({
        type: 'remove_legacy_skill',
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
  if (!plan.ok) {
    return { applied: false, blocked: true, conflicts: plan.conflicts, actions: plan.actions, backupDir: null }
  }
  if (plan.inSync) {
    return { applied: false, blocked: false, inSync: true, conflicts: [], actions: [], backupDir: null }
  }

  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const backupDir = join(plan.backupRoot, stamp)
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })

  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    entries: [],
  }

  for (const action of plan.actions) {
    if (action.type === 'write_agents_md') {
      mkdirSync(dirname(action.target), { recursive: true })
      if (action.previousKind === 'symlink' || action.previousKind === 'dangling-symlink') {
        manifest.entries.push({
          type: 'symlink',
          target: action.target,
          linkTarget: action.previousLinkTarget,
        })
        rmSync(action.target, { force: true })
      } else if (action.previousKind === 'file') {
        const backupPath = join(backupDir, 'AGENTS.md')
        cpSync(action.target, backupPath)
        manifest.entries.push({
          type: 'file',
          target: action.target,
          backupPath,
        })
      } else {
        manifest.entries.push({
          type: 'created',
          target: action.target,
        })
      }
      writeFileSync(action.target, plan.desiredAgents, 'utf8')
    } else if (action.type === 'remove_legacy_skill') {
      if (action.previousKind === 'symlink') {
        manifest.entries.push({
          type: 'symlink',
          target: action.target,
          linkTarget: action.previousLinkTarget,
        })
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
        rmSync(action.target, { recursive: true, force: true })
      }
    }
  }

  writeFileSync(join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return { applied: true, blocked: false, inSync: false, conflicts: [], actions: plan.actions, backupDir }
}

export function rollbackSync({ home = homedir(), backupId = null } = {}) {
  const backupRoot = join(home, '.dsh', '.dsh-pure-backups')
  if (!existsSync(backupRoot)) {
    return { rolledBack: false, error: `No backup directory found at ${backupRoot}` }
  }
  const backups = readdirSync(backupRoot).sort()
  if (backups.length === 0) {
    return { rolledBack: false, error: 'No backups available to roll back' }
  }
  const chosen = backupId ?? backups.at(-1)
  const backupDir = join(backupRoot, chosen)
  const manifestPath = join(backupDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return { rolledBack: false, error: `Backup manifest missing: ${manifestPath}` }
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  for (const entry of [...(manifest.entries ?? [])].reverse()) {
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
  return { rolledBack: true, backupId: chosen, restoredCount: (manifest.entries ?? []).length }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2))
  if (args.has('--rollback')) {
    const res = rollbackSync()
    if (!res.rolledBack) {
      console.error(`dsh-pure-sync rollback failed: ${res.error}`)
      process.exit(1)
    }
    console.log(`dsh-pure-sync rolled back backup ${res.backupId} (${res.restoredCount} entries restored)`)
    process.exit(0)
  }
  if (args.has('--apply')) {
    const res = applySync()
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
  // Default / --check
  const plan = planSync()
  console.log(JSON.stringify({
    ok: plan.ok,
    inSync: plan.inSync,
    actions: plan.actions,
    conflicts: plan.conflicts,
  }, null, 2))
  process.exit(plan.ok ? 0 : 2)
}
