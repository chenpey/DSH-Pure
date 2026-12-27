#!/usr/bin/env node
/**
 * EasyDev complete uninstaller (`scripts/easydev-uninstall.mjs`).
 *
 * `dsh plugin remove` only drops the dependency and the bundle selection. Every
 * other trace EasyDev wrote stays behind — the rows it owns in the profile's
 * own patch layer, its state domain, the sync backups, the managed global
 * `AGENTS.md`, and its agy overflow directory. This script removes all of it
 * in one run:
 *  1. dependency: `pnpm remove --offline --ignore-scripts` (falls back to the
 *     manifest + `node_modules` when the launcher is not a directly spawnable
 *     pnpm entry — npm/yarn, or Windows `pnpm.cmd`, a shell wrapper we refuse
 *     to spawn — or when pnpm fails/times out), then the `dsh.profile.bundles`
 *     entry.
 *  2. profile `cordis.patch.yml`: rows owned by this package (module name under
 *     `@local/easydev`, or one of this package's row ids with no `name`);
 *     every other row, comment and blank line is kept byte for byte.
 *  3. `$DSH_HOME/storages/easydev` (state domain), `$DSH_HOME/.easydev-backups`,
 *     `$DSH_HOME/cache/easydev` (model catalog cache),
 *     `$DSH_HOME/AGENTS.md` when it matches the unmodified composed rules text
 *     (modified files are kept untouched so user edits are never lost).
 *  4. current user's `<tmpdir>/easydev-agy-overflow[-<uid>]` overflow directory.
 *
 * Usage (cwd = the profile directory, as `dsh plugin exec` provides):
 *   easydev-uninstall [--check | --apply] [--profile-dir <dir>] [--dsh-home <dir>] [--tmp-dir <dir>]
 * `--check` (default) only prints the plan. Restart DSH afterwards.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { composeRulesText } from '../plugin/lib/rules-compose.js'
import { PACKAGE_ROOT, isPlainObject, isStrictlyInside } from '../plugin/lib/shared.js'
import {
  MANAGED_MARKER,
  PNPM_BINARY_RE,
  PNPM_CMD_LAUNCHER_RE,
  PNPM_JS_ENTRY_RE,
  STORAGE_DOMAIN,
  isMainModule,
  resolveDshHome,
  writeFileAtomic,
} from './lib/cli-utils.mjs'

import { OWNED_ROW_IDS, rewritePatch } from './lib/uninstall-patch.mjs'

export { OWNED_ROW_IDS, rewritePatch }

const PACKAGE_NAME = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).name
const UNINSTALL_WRITE_OPTIONS = { tempTag: 'easydev-uninstall', preserveMode: true }

function agyOverflowDirName() {
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : ''
  return `easydev-agy-overflow${uid}`
}

function loadExpectedAgentsText() {
  try {
    return composeRulesText({
      base: readFileSync(join(PACKAGE_ROOT, 'rules', 'base.md'), 'utf8'),
      profile: readFileSync(join(PACKAGE_ROOT, 'rules', 'profile-fullstack.md'), 'utf8'),
    })
  } catch {
    return null
  }
}

function lstatOrUndefined(path) {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** A real child of `parentDir`: never a symlink, and its realpath stays inside. */
function realInside(parentDir, childPath) {
  const stat = lstatOrUndefined(childPath)
  if (stat === undefined || stat.isSymbolicLink()) return false
  try {
    return isStrictlyInside(realpathSync(parentDir), realpathSync(childPath))
  } catch {
    return false
  }
}

/** Dependency keys that install this package (the key may be an npm alias). */
function ownedDependencyKeys(profileDir, manifest) {
  const dependencies = manifest?.dependencies ?? {}
  const nodeModules = join(profileDir, 'node_modules')
  return Object.keys(dependencies).filter(key => key === PACKAGE_NAME
    || (isStrictlyInside(nodeModules, join(nodeModules, key))
      && readJson(join(nodeModules, key, 'package.json'))?.name === PACKAGE_NAME))
}

function ownedBundleEntries(manifest, depKeys) {
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return []
  return bundles.filter(name => name === PACKAGE_NAME || depKeys.includes(name))
}

// --- plan --------------------------------------------------------------------

function planPaths(dshHome, tmpDir) {
  const actions = []
  const removableDir = (target, detail) => {
    const stat = lstatOrUndefined(target)
    if (stat === undefined) return
    if (stat.isDirectory() && realInside(dshHome, target)) {
      actions.push({ type: 'remove_path', target, detail })
    } else {
      actions.push({ type: 'keep', target, detail: `${detail}: symlink or outside \$DSH_HOME, remove it yourself` })
    }
  }
  removableDir(join(dshHome, 'storages', STORAGE_DOMAIN), 'state domain records')
  removableDir(join(dshHome, '.easydev-backups'), 'sync backups')
  removableDir(join(dshHome, 'cache', 'easydev'), 'model catalog cache')

  const agents = join(dshHome, 'AGENTS.md')
  const agentsStat = lstatOrUndefined(agents)
  if (agentsStat?.isFile()) {
    let content
    try {
      content = readFileSync(agents, 'utf8')
    } catch {
      actions.push({ type: 'keep', target: agents, detail: 'AGENTS.md could not be read; left untouched' })
      content = undefined
    }
    if (content !== undefined) {
      const expectedAgents = loadExpectedAgentsText()
      if (expectedAgents !== null && content === expectedAgents) {
        actions.push({ type: 'remove_path', target: agents, detail: 'managed global rules' })
      } else if (content.startsWith(MANAGED_MARKER)) {
        actions.push({
          type: 'keep',
          target: agents,
          detail: 'AGENTS.md has the EasyDev marker but does not match current composed rules (modified or from another version); left untouched — remove it yourself if no longer needed',
        })
      } else {
        actions.push({ type: 'keep', target: agents, detail: 'unmanaged AGENTS.md left untouched' })
      }
    }
  } else if (agentsStat?.isSymbolicLink()) {
    actions.push({ type: 'keep', target: agents, detail: 'AGENTS.md is a symlink; remove it yourself if it points at EasyDev rules' })
  }

  const overflowDir = join(tmpDir, agyOverflowDirName())
  const overflowStat = lstatOrUndefined(overflowDir)
  if (overflowStat !== undefined) {
    const ownedByCurrentUser = typeof process.getuid !== 'function' || overflowStat.uid === process.getuid()
    if (!overflowStat.isSymbolicLink() && overflowStat.isDirectory() && ownedByCurrentUser && realInside(tmpDir, overflowDir)) {
      actions.push({ type: 'remove_path', target: overflowDir, detail: 'agy overflow output directory' })
    } else {
      actions.push({
        type: 'keep',
        target: overflowDir,
        detail: 'agy overflow directory: symlink, outside tmpdir, or not owned by current user; remove it yourself',
      })
    }
  }
  return actions
}

/**
 * Work out everything an uninstall removes, without touching the filesystem.
 * @returns {{ok: boolean, error?: string, profileDir: string, dshHome: string, tmpDir: string, actions: object[]}}
 */
export function planUninstall(options = {}) {
  const home = options.home ?? homedir()
  const pick = value => (typeof value === 'string' && value.trim().length > 0 ? resolve(value) : undefined)
  const profileDir = pick(options.profileDir) ?? resolve(process.cwd())
  // The profile's own `$DSH_HOME/profiles/<name>` layout wins over the ambient
  // DSH_HOME so a stray environment value can never point deletions at another
  // installation's state.
  const dshHome = pick(options.dshHome) ?? resolve(resolveDshHome(home, { profileDir, preferProfile: true }))
  const tmpDir = pick(options.tmpDir) ?? resolve(tmpdir())
  const manifest = readJson(join(profileDir, 'package.json'))
  const profile = manifest?.dsh?.profile
  // A DSH profile declares a `dsh.profile` object in its manifest; this package
  // itself (same directory shape, `dsh.bundle` instead) is never a profile.
  if (!isPlainObject(profile) || manifest.name === PACKAGE_NAME) {
    return { ok: false, error: `not a DSH profile directory: ${profileDir}`, profileDir, dshHome, tmpDir, actions: [] }
  }

  const actions = []
  const depKeys = ownedDependencyKeys(profileDir, manifest)
  if (depKeys.length > 0) actions.push({ type: 'remove_dependency', keys: depKeys, detail: `pnpm remove ${depKeys.join(' ')}` })
  const bundleEntries = ownedBundleEntries(manifest, depKeys)
  if (bundleEntries.length > 0) {
    actions.push({ type: 'remove_bundle_entry', names: bundleEntries, detail: 'dsh.profile.bundles' })
  }
  const binShims = planBinShims(profileDir, depKeys)
  if (binShims.length > 0) actions.push({ type: 'remove_bin_shim', targets: binShims, detail: 'node_modules/.bin' })

  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (existsSync(patchPath)) {
    let patchText
    try {
      patchText = readFileSync(patchPath, 'utf8')
    } catch {
      actions.push({ type: 'keep', target: patchPath, detail: 'cordis.patch.yml could not be read; patch rows left untouched' })
    }
    if (patchText !== undefined) {
      const { removedIds } = rewritePatch(patchText)
      if (removedIds.length > 0) {
        actions.push({ type: 'remove_patch_row', ids: removedIds, detail: 'profile cordis.patch.yml' })
      }
    }
  }

  actions.push(...planPaths(dshHome, tmpDir))
  return { ok: true, profileDir, dshHome, tmpDir, actions }
}

// --- apply -------------------------------------------------------------------

const PNPM_REMOVE_TIMEOUT_MS = 60_000
const PNPM_REMOVE_MAX_BUFFER = 10 * 1024 * 1024

function pnpmRemoveInvocation(keys) {
  const npmExecPath = process.env.npm_execpath
  if (!npmExecPath) return null
  if (!Array.isArray(keys) || keys.length === 0 || keys.some(k => typeof k !== 'string' || k.startsWith('-'))) {
    return null
  }
  const name = basename(npmExecPath)
  // Pass `--offline --ignore-scripts` and keep `...keys` last: uninstalling must
  // never stall waiting on network resolution for other GitHub/registry deps.
  const removeArgs = ['remove', '--offline', '--ignore-scripts', ...keys]
  if (PNPM_JS_ENTRY_RE.test(name)) return { command: process.execPath, args: [npmExecPath, ...removeArgs] }
  // A native pnpm executable (.exe on Windows) runs directly. Windows `pnpm.cmd` is a
  // shell wrapper: it cannot be spawned without a shell (EINVAL on Node >= 22.19) and
  // going through one would be an argument-injection surface, so it is rejected here
  // and the caller falls back to removing the manifest entry and node_modules copy.
  if (PNPM_BINARY_RE.test(name)) return { command: npmExecPath, args: removeArgs }
  return null
}

function defaultRunPnpm(profileDir, keys, { timeoutMs = PNPM_REMOVE_TIMEOUT_MS } = {}) {
  if (!Array.isArray(keys) || keys.length === 0 || keys.some(k => typeof k !== 'string' || k.startsWith('-'))) {
    return {
      ok: false,
      skipped: true,
      reason: 'dependency key is invalid or starts with "-"; refused to pass to pnpm',
    }
  }
  const invocation = pnpmRemoveInvocation(keys)
  if (invocation === null) {
    // `pnpm.cmd` is pnpm, just not spawnable without a shell; say so instead of
    // blaming a non-pnpm launcher.
    const launcher = basename(process.env.npm_execpath ?? '')
    return {
      ok: false,
      skipped: true,
      reason: PNPM_CMD_LAUNCHER_RE.test(launcher)
        ? 'pnpm.cmd is a shell wrapper that cannot be spawned without a shell'
        : 'pnpm was not the launcher',
    }
  }
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: profileDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: PNPM_REMOVE_MAX_BUFFER,
  })
  if (result.error !== undefined) {
    const output = result.error.code === 'ETIMEDOUT'
      ? `timed out after ${timeoutMs / 1000}s`
      : result.error.message
    return { ok: false, output }
  }
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function dropDependency(profileDir, keys) {
  const manifestPath = join(profileDir, 'package.json')
  const manifest = readJson(manifestPath)
  if (manifest?.dependencies !== undefined) {
    let changed = false
    for (const key of keys) {
      if (Object.hasOwn(manifest.dependencies, key)) {
        delete manifest.dependencies[key]
        changed = true
      }
    }
    if (changed) writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, UNINSTALL_WRITE_OPTIONS)
  }
  const nodeModules = join(profileDir, 'node_modules')
  const skipped = []
  for (const key of keys) {
    const installed = join(nodeModules, key)
    const stat = lstatOrUndefined(installed)
    if (stat === undefined) continue
    if (stat.isSymbolicLink()) {
      // pnpm's store link: unlink the link only, never follow it.
      unlinkSync(installed)
      continue
    }
    if (!stat.isDirectory() || !realInside(nodeModules, installed)
      || readJson(join(installed, 'package.json'))?.name !== PACKAGE_NAME) {
      skipped.push(installed)
      continue
    }
    rmSync(installed, { recursive: true, force: true })
  }
  return skipped
}

/**
 * `node_modules/.bin` shims that belong to this package: symlinks whose resolved
 * target sits inside one of our install directories, and shell/Windows wrappers
 * that reach one of our package keys through `../` or `node_modules/`.
 */
function planBinShims(profileDir, keys) {
  const nodeModules = join(profileDir, 'node_modules')
  const names = [...new Set([PACKAGE_NAME, ...keys])]
  const roots = names.map(name => join(nodeModules, name))
  const realRoots = roots.map(root => realpathOrSelf(root))
  const segment = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')
  const wrapperRe = new RegExp(`(?:^|[\\s"'\`=(/])(?:\\.\\./|node_modules/)(?:${segment})/`, 'u')
  const shims = []
  for (const bin of Object.keys(readJson(join(PACKAGE_ROOT, 'package.json'))?.bin ?? {})) {
    for (const candidate of [bin, `${bin}.cmd`, `${bin}.ps1`]) {
      const shim = join(nodeModules, '.bin', candidate)
      const stat = lstatOrUndefined(shim)
      if (stat === undefined) continue
      if (stat.isSymbolicLink()) {
        let link
        try {
          link = readlinkSync(shim)
        } catch {
          continue
        }
        const target = resolve(dirname(shim), link)
        const realTarget = realpathOrSelf(target)
        const inside = (list, value) => list.some(root => isStrictlyInside(root, value, { allowSame: true }))
        if (inside(roots, target) || inside(realRoots, realTarget)) shims.push(shim)
      } else if (stat.isFile()) {
        let text
        try {
          text = readFileSync(shim, 'utf8')
        } catch {
          continue
        }
        if (wrapperRe.test(text.replaceAll('\\', '/'))) shims.push(shim)
      }
    }
  }
  return shims
}

/** `realpathSync` with the lexical path as the fallback for missing targets. */
function realpathOrSelf(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function dropBundleEntries(profileDir, names) {
  const manifestPath = join(profileDir, 'package.json')
  const manifest = readJson(manifestPath)
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return
  const kept = bundles.filter(name => !names.includes(name))
  if (kept.length === bundles.length) return
  manifest.dsh.profile.bundles = kept
  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, UNINSTALL_WRITE_OPTIONS)
}

/** Apply the plan: delete everything `planUninstall()` reported, isolating per-action errors. */
export function applyUninstall(options = {}) {
  const plan = planUninstall(options)
  if (!plan.ok) return { applied: false, error: plan.error, plan, notes: [], failures: [] }
  const runPnpm = options.runPnpm ?? ((dir, keys) => defaultRunPnpm(dir, keys, { timeoutMs: options.pnpmTimeoutMs }))
  const notes = []
  const failures = []
  const recordFailure = (action, error) => {
    const message = error instanceof Error ? error.message : String(error)
    failures.push({ action, error: message })
    notes.push(`failed to ${formatAction(action)}: ${message}`)
  }

  for (const action of plan.actions) {
    if (action.type === 'keep') continue
    if (action.type === 'remove_bin_shim') {
      for (const shim of action.targets) {
        try {
          rmSync(shim, { force: true })
        } catch (error) {
          recordFailure({ type: 'remove_bin_shim', targets: [shim], detail: action.detail }, error)
        }
      }
      continue
    }
    try {
      if (action.type === 'remove_dependency') {
        const result = runPnpm(plan.profileDir, action.keys)
        const manifest = readJson(join(plan.profileDir, 'package.json'))
        const residue = action.keys.filter(key => manifest?.dependencies?.[key] !== undefined
          || lstatOrUndefined(join(plan.profileDir, 'node_modules', key)) !== undefined)
        if (residue.length > 0) {
          const skipped = dropDependency(plan.profileDir, residue)
          const attempt = result.ok
            ? 'pnpm remove left residue'
            : result.skipped
              ? `pnpm remove skipped: ${result.reason ?? 'pnpm was not the launcher'}`
              : `pnpm remove failed: ${result.output || 'unknown error'}`
          notes.push(`${attempt}; removed the dependency entry and node_modules copy directly`)
          if (existsSync(join(plan.profileDir, 'pnpm-lock.yaml'))) {
            notes.push(`pnpm-lock.yaml was not updated; run \`pnpm install\` in ${plan.profileDir} if needed`)
          }
          for (const path of skipped) notes.push(`left ${path} in place: not a removable copy of ${PACKAGE_NAME}`)
        } else if (!result.ok && !result.skipped) {
          notes.push(`pnpm remove failed: ${result.output || 'unknown error'}`)
        }
      } else if (action.type === 'remove_bundle_entry') {
        dropBundleEntries(plan.profileDir, action.names)
      } else if (action.type === 'remove_patch_row') {
        const patchPath = join(plan.profileDir, 'cordis.patch.yml')
        writeFileAtomic(patchPath, rewritePatch(readFileSync(patchPath, 'utf8')).text, UNINSTALL_WRITE_OPTIONS)
      } else if (action.type === 'remove_path') {
        rmSync(action.target, { recursive: true, force: true })
      }
    } catch (error) {
      recordFailure(action, error)
    }
  }
  return { applied: failures.length === 0, plan, notes, failures }
}

// --- CLI ---------------------------------------------------------------------

function formatAction(action) {
  if (action.type === 'keep') return `keep    ${action.target} (${action.detail})`
  if (action.type === 'remove_patch_row') return `remove  ${action.detail}: row ${action.ids.join(', ')}`
  if (action.type === 'remove_dependency') return `remove  dependency ${action.keys.join(', ')} (${action.detail})`
  if (action.type === 'remove_bundle_entry') return `remove  ${action.detail}: ${action.names.join(', ')}`
  if (action.type === 'remove_bin_shim') return `remove  ${action.detail}: ${action.targets.join(', ')}`
  return `remove  ${action.target} (${action.detail})`
}

if (isMainModule(import.meta.url)) {
  const rawArgs = process.argv.slice(2)
  const VALUE_FLAGS = { '--profile-dir': 'profileDir', '--dsh-home': 'dshHome', '--tmp-dir': 'tmpDir' }
  const options = {}
  let mode
  let bad
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index]
    if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = rawArgs[index + 1]
      if (value === undefined || value.length === 0 || value.startsWith('--')) { bad = arg; break }
      options[VALUE_FLAGS[arg]] = value
      index += 1
    } else if (arg === '--check' || arg === '--apply') {
      if (mode !== undefined && mode !== arg.slice(2)) { bad = arg; break }
      mode = arg.slice(2)
    } else {
      bad = arg
      break
    }
  }
  if (bad !== undefined) {
    console.error(`Usage: easydev-uninstall [--check | --apply] [--profile-dir <dir>] [--dsh-home <dir>] [--tmp-dir <dir>] (invalid argument: ${bad})`)
    process.exit(2)
  }
  const apply = mode === 'apply'
  const plan = planUninstall(options)
  if (!plan.ok) {
    console.error(`easydev-uninstall: ${plan.error}`)
    console.error('Run it through `dsh plugin --profile <name> exec easydev-uninstall --apply` or pass --profile-dir <dir>.')
    process.exit(2)
  }
  const removable = plan.actions.filter(action => action.type !== 'keep')
  console.log(`${apply ? '' : '[check] '}target  profile=${plan.profileDir} dshHome=${plan.dshHome}`)
  for (const action of plan.actions) console.log(`${apply ? '' : '[check] '}${formatAction(action)}`)
  if (removable.length === 0) {
    console.log('easydev-uninstall: nothing to remove.')
    process.exit(0)
  }
  if (!apply) {
    console.log('easydev-uninstall: dry run, nothing was changed. Re-run with --apply.')
    process.exit(0)
  }
  const outcome = applyUninstall(options)
  for (const note of outcome.notes) console.log(`note: ${note}`)
  if (!outcome.applied) {
    if (outcome.error) {
      console.error(`easydev-uninstall: ${outcome.error}`)
    } else if (outcome.failures.length > 0) {
      console.error(`easydev-uninstall: ${outcome.failures.length} action(s) failed:`)
      for (const failure of outcome.failures) {
        console.error(`  - ${formatAction(failure.action)}: ${failure.error}`)
      }
    }
    process.exit(1)
  }
  console.log(`easydev-uninstall: removed ${outcome.plan.actions.filter(action => action.type !== 'keep').length} item(s). Restart DSH.`)
  process.exit(0)
}
