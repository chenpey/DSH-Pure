#!/usr/bin/env node
/**
 * DSH-Pure safe migrator & sync tool — CLI entry (`scripts/dsh-pure-sync.mjs`).
 *
 * The plan/apply/rollback logic (ownership checks, conflict blocking, backups,
 * shadowed skill cleanup) lives in `plugin/lib/rules-sync-core.js`, shared with
 * `plugin/rules-sync.js` so the Host plugin never imports from `scripts/`.
 *
 * Usage:
 *   dsh-pure-sync [--check | --apply | --rollback]
 *
 * Exit codes: 0 in sync / applied / rolled back; 2 unmanaged conflicts or bad
 * arguments; 1 a rollback that could not be performed or a failed apply.
 */
import { homedir } from 'node:os'
import { applySync, planSync, resolveDshHome, rollbackSync } from '../plugin/lib/rules-sync-core.js'
import { isMainModule } from './lib/cli-utils.mjs'

if (isMainModule(import.meta.url)) {
  const rawArgs = process.argv.slice(2)
  const ALLOWED_FLAGS = new Set(['--check', '--apply', '--rollback'])
  const unknown = rawArgs.filter(a => !ALLOWED_FLAGS.has(a))
  if (unknown.length > 0 || rawArgs.length > 1) {
    console.error(`Usage: dsh-pure-sync [--check | --apply | --rollback] (invalid args: ${rawArgs.join(' ')})`)
    process.exit(2)
  }
  const mode = rawArgs[0] ?? '--check'
  // `dsh plugin --profile <name> exec dsh-pure-sync` runs with cwd = profile dir, so
  // derive $DSH_HOME from the profile layout exactly like dsh-pure-update/uninstall.
  const options = { dshHome: resolveDshHome(homedir(), { profileDir: process.cwd(), preferProfile: true }) }
  if (mode === '--rollback') {
    const res = rollbackSync(options)
    if (Array.isArray(res.warnings)) {
      for (const warning of res.warnings) {
        console.error(`dsh-pure-sync warning: ${warning}`)
      }
    }
    if (!res.rolledBack) {
      console.error(`dsh-pure-sync rollback failed: ${res.error}`)
      process.exit(1)
    }
    if (res.markerPersisted === false) {
      console.error(`dsh-pure-sync warning: backup ${res.backupId} was restored on disk, but its manifest could not be marked rolled back; re-running --rollback on this backup will not work automatically (fix the manifest and restore the marker manually before retrying)`)
    }
    if (res.alreadyRolledBack) {
      console.log(`dsh-pure-sync backup ${res.backupId} was already rolled back (0 entries restored)`)
    } else if (Array.isArray(res.warnings) && res.warnings.length > 0) {
      console.log(`dsh-pure-sync rolled back backup ${res.backupId} (${res.restoredCount} entries restored, with ${res.warnings.length} warning(s))`)
    } else {
      console.log(`dsh-pure-sync rolled back backup ${res.backupId} (${res.restoredCount} entries restored)`)
    }
    process.exit(0)
  }
  if (mode === '--apply') {
    let res
    try {
      res = applySync(options)
    } catch (error) {
      console.error(`dsh-pure-sync apply failed: ${error instanceof Error ? error.message : String(error)}`)
      if (Array.isArray(error?.undoWarnings)) {
        for (const warning of error.undoWarnings) {
          console.error(`dsh-pure-sync undo warning: ${warning}`)
        }
      }
      process.exit(1)
    }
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
