#!/usr/bin/env node
/**
 * DSH-Pure complete uninstaller (`scripts/dsh-pure-uninstall.mjs`).
 *
 * `dsh plugin remove` only drops the dependency and the bundle selection. Every
 * other trace DSH-Pure wrote stays behind — the rows it owns in the profile's
 * own patch layer, its state domain, the sync backups, the managed global
 * `AGENTS.md` and its temp runs — and a reinstall re-applies that stale config
 * (a persisted `runner:` value from an older schema then fails validation).
 * This script removes all of it in one run:
 *  1. dependency: `pnpm remove` (falls back to the manifest + `node_modules` when
 *     the launcher is not pnpm or pnpm fails), then the `dsh.profile.bundles` entry.
 *  2. profile `cordis.patch.yml`: rows owned by this package (module name under
 *     `@local/dsh-pure`, or one of this package's row ids with no `name`);
 *     every other row, comment and blank line is kept byte for byte.
 *  3. `$DSH_HOME/storages/dsh_pure` (state domain), `$DSH_HOME/.dsh-pure-backups`,
 *     `$DSH_HOME/AGENTS.md` while it still carries the ownership marker.
 *  4. temp artifacts: `dsh-pure-pureagy/`, `pureagy-*` run dirs,
 *     `pureagy-detached-*.log`.
 *
 * Usage (cwd = the profile directory, as `dsh plugin exec` provides):
 *   dsh-pure-uninstall [--check | --apply] [--profile-dir <dir>] [--dsh-home <dir>] [--tmp-dir <dir>]
 * `--check` (default) only prints the plan. Restart DSH afterwards.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const PACKAGE_NAME = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).name
/** Top-level rows this package's own `cordis.patch.yml` inserts into a profile. */
export const OWNED_ROW_IDS = Object.freeze(['preset-dsh-pure', 'pure-client-host', 'pure-config', 'pure-rules-sync', 'pure-settings-rpc'])
const OWNED_MODULE_PREFIX = `${PACKAGE_NAME}/`
const MANAGED_MARKER = '<!-- dsh-pure:managed'
const STORAGE_DOMAIN = 'dsh_pure'
const TEMP_RUN_ROOT = 'dsh-pure-pureagy'
const TEMP_RUN_DIR_RE = /^pureagy-[A-Za-z0-9_]+$/u
const TEMP_DETACHED_LOG_RE = /^pureagy-detached-[A-Za-z0-9_]+\.log$/u

function isInsideDir(parentDir, childPath) {
  const rel = relative(resolve(parentDir), resolve(childPath))
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function lstatOrUndefined(path) {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

function readdirOrEmpty(path) {
  try {
    return readdirSync(path)
  } catch {
    return []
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
    return isInsideDir(realpathSync(parentDir), realpathSync(childPath))
  } catch {
    return false
  }
}

function writeFileAtomic(path, text) {
  const existing = lstatOrUndefined(path)
  const mode = existing?.isFile() === true ? existing.mode & 0o777 : 0o600
  const tmp = `${path}.dsh-pure-uninstall-${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tmp, text, { mode, flag: 'wx' })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch { /* the temp file was never created */ }
    throw error
  }
}

/** Dependency keys that install this package (the key may be an npm alias). */
function ownedDependencyKeys(profileDir, manifest) {
  const dependencies = manifest?.dependencies ?? {}
  const nodeModules = join(profileDir, 'node_modules')
  return Object.keys(dependencies).filter(key => key === PACKAGE_NAME
    || (isInsideDir(nodeModules, join(nodeModules, key))
      && readJson(join(nodeModules, key, 'package.json'))?.name === PACKAGE_NAME))
}

function ownedBundleEntries(manifest, depKeys) {
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return []
  return bundles.filter(name => name === PACKAGE_NAME || depKeys.includes(name))
}

// --- profile patch layer -----------------------------------------------------

function scalarValue(raw) {
  const value = raw.trim()
  if (value.length === 0 || value.startsWith('#')) return ''
  const single = /^'((?:[^']|'')*)'/u.exec(value)
  if (single !== null) return single[1].replaceAll("''", "'")
  const double = /^"((?:[^"\\]|\\.)*)"/u.exec(value)
  if (double !== null) return double[1]
  // `#` only starts a comment after whitespace, so `pure-config#x` stays one scalar.
  const comment = /\s#/u.exec(value)
  return (comment === null ? value : value.slice(0, comment.index)).trim()
}

/**
 * Split a top-level YAML sequence into its preamble, its `- ` item blocks and its
 * trailer. Column-0 comments and blank lines between items are kept in `lead`
 * (never in `body`), so dropping an item cannot drop a neighbouring comment.
 */
function splitPatchItems(lines) {
  const head = []
  const items = []
  let pending = []
  let current = null
  for (const line of lines) {
    if (/^-\s/u.test(line) || line === '-') {
      if (current === null) head.push(...pending)
      current = { lead: current === null ? [] : pending, body: [line] }
      items.push(current)
      pending = []
    } else if (/^(?:#|\s*$|---|\.\.\.\s*$)/u.test(line)) {
      pending.push(line)
    } else if (current === null) {
      head.push(...pending, line)
      pending = []
    } else {
      current.body.push(...pending, line)
      pending = []
    }
  }
  return { head, items, tail: pending }
}

/** Top-level keys of one item's mapping, keyed by their YAML key name. */
function itemTopKeys(body) {
  const keys = new Map()
  const inline = /^-\s+/u.exec(body[0])
  let keyIndent
  if (inline !== null && body[0].slice(inline[0].length).trim().length > 0) {
    keyIndent = inline[0].length
  } else if (body[0].trim() === '-') {
    const next = body.slice(1).find(line => line.trim().length > 0 && !line.trim().startsWith('#'))
    keyIndent = next === undefined ? 2 : /^\s*/u.exec(next)[0].length
  } else {
    return keys
  }
  const lines = inline === null
    ? body
    : [`${' '.repeat(inline[0].length)}${body[0].slice(inline[0].length)}`, ...body.slice(1)]
  for (const line of lines) {
    const match = /^(\s*)(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\w-]*)):(?:\s*(.*))?$/u.exec(line)
    if (match === null || match[1].length !== keyIndent) continue
    const key = match[2] ?? match[3] ?? match[4]
    if (!keys.has(key)) keys.set(key, match[5] ?? '')
  }
  return keys
}

function isOwnedPatchItem(body) {
  const keys = itemTopKeys(body)
  // `insert:` operations belong to a bundle patch, never to this package's user rows.
  if (keys.has('insert')) return false
  if (!keys.has('id')) return false
  const id = scalarValue(keys.get('id'))
  if (id === undefined) return false
  if (keys.has('name')) {
    const name = scalarValue(keys.get('name'))
    return name === PACKAGE_NAME || name.startsWith(OWNED_MODULE_PREFIX)
  }
  return OWNED_ROW_IDS.includes(id)
}

/** Drop the profile patch rows this package owns; everything else stays byte for byte. */
export function rewritePatch(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  const { head, items, tail } = splitPatchItems(lines)
  const removedIds = []
  const kept = new Set()
  for (const item of items) {
    if (isOwnedPatchItem(item.body)) removedIds.push(scalarValue(itemTopKeys(item.body).get('id')))
    else kept.add(item)
  }
  if (removedIds.length === 0) return { text, removedIds }
  const out = [...head]
  for (const item of items) {
    out.push(...item.lead)
    if (kept.has(item)) out.push(...item.body)
  }
  out.push(...tail)
  if (kept.size === 0 && !out.some(line => line.trim() === '[]')) out.push('[]')
  return { text: `${out.join(eol)}${eol}`, removedIds }
}

// --- plan --------------------------------------------------------------------

function defaultDshHome(profileDir, home) {
  // The profile's own `$DSH_HOME/profiles/<name>` layout wins over the ambient
  // DSH_HOME so a stray environment value can never point deletions at another
  // installation's state.
  const parent = dirname(profileDir)
  if (basename(parent) === 'profiles') return dirname(parent)
  const envHome = process.env.DSH_HOME?.trim()
  return envHome !== undefined && envHome.length > 0 ? envHome : join(home, '.dsh')
}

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
  removableDir(join(dshHome, '.dsh-pure-backups'), 'sync backups')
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
      actions.push(content.startsWith(MANAGED_MARKER)
        ? { type: 'remove_path', target: agents, detail: 'managed global rules' }
        : { type: 'keep', target: agents, detail: 'unmanaged AGENTS.md left untouched' })
    }
  } else if (agentsStat?.isSymbolicLink()) {
    actions.push({ type: 'keep', target: agents, detail: 'AGENTS.md is a symlink; remove it yourself if it points at DSH-Pure rules' })
  }
  const runRoot = join(tmpDir, TEMP_RUN_ROOT)
  if (lstatOrUndefined(runRoot)?.isDirectory()) {
    actions.push({ type: 'remove_path', target: runRoot, detail: 'temp run root' })
  }
  for (const name of readdirOrEmpty(tmpDir)) {
    const target = join(tmpDir, name)
    const stat = lstatOrUndefined(target)
    if (stat === undefined) continue
    if (TEMP_DETACHED_LOG_RE.test(name) && stat.isFile()) {
      actions.push({ type: 'remove_path', target, detail: 'detached runner log' })
    } else if (TEMP_RUN_DIR_RE.test(name) && stat.isDirectory()) {
      actions.push({ type: 'remove_path', target, detail: 'temp run dir' })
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
  const dshHome = pick(options.dshHome) ?? resolve(defaultDshHome(profileDir, home))
  const tmpDir = pick(options.tmpDir) ?? resolve(tmpdir())
  const manifest = readJson(join(profileDir, 'package.json'))
  const profile = manifest?.dsh?.profile
  // A DSH profile declares a `dsh.profile` object in its manifest; this package
  // itself (same directory shape, `dsh.bundle` instead) is never a profile.
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile) || manifest.name === PACKAGE_NAME) {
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

function pnpmRemoveInvocation(keys) {
  const npmExecPath = process.env.npm_execpath
  if (!npmExecPath) return null
  const name = basename(npmExecPath)
  if (/^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu.test(name)) return { command: process.execPath, args: [npmExecPath, 'remove', ...keys] }
  // A native pnpm binary works directly; pnpm.cmd on Windows is not spawned
  // through a shell (argument injection), so it falls back to direct removal.
  if (/^pnpm(?:\.exe|\.cmd)?$/iu.test(name)) return { command: npmExecPath, args: ['remove', ...keys] }
  return null
}

function defaultRunPnpm(profileDir, keys) {
  const invocation = pnpmRemoveInvocation(keys)
  if (invocation === null) return { ok: false, skipped: true }
  const result = spawnSync(invocation.command, invocation.args, { cwd: profileDir, encoding: 'utf8' })
  if (result.error !== undefined) return { ok: false, output: result.error.message }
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
    if (changed) writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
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
        const inside = (list, value) => list.some(root => value === root || isInsideDir(root, value))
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
  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** Apply the plan: delete everything `planUninstall()` reported. */
export function applyUninstall(options = {}) {
  const plan = planUninstall(options)
  if (!plan.ok) return { applied: false, error: plan.error, plan, notes: [] }
  const runPnpm = options.runPnpm ?? defaultRunPnpm
  const notes = []
  for (const action of plan.actions) {
    if (action.type === 'remove_dependency') {
      const result = runPnpm(plan.profileDir, action.keys)
      const manifest = readJson(join(plan.profileDir, 'package.json'))
      const residue = action.keys.filter(key => manifest?.dependencies?.[key] !== undefined
        || lstatOrUndefined(join(plan.profileDir, 'node_modules', key)) !== undefined)
      if (residue.length > 0) {
        const skipped = dropDependency(plan.profileDir, residue)
        const reason = result.ok
          ? 'left residue'
          : result.skipped
            ? 'pnpm was not the launcher'
            : `failed: ${result.output || 'unknown error'}`
        notes.push(`pnpm remove ${reason}; removed the dependency entry and node_modules copy directly`)
        for (const path of skipped) notes.push(`left ${path} in place: not a removable copy of ${PACKAGE_NAME}`)
      } else if (!result.ok && !result.skipped) {
        notes.push(`pnpm remove failed: ${result.output || 'unknown error'}`)
      }
    } else if (action.type === 'remove_bundle_entry') {
      dropBundleEntries(plan.profileDir, action.names)
    } else if (action.type === 'remove_bin_shim') {
      for (const shim of action.targets) rmSync(shim, { force: true })
    } else if (action.type === 'remove_patch_row') {
      const patchPath = join(plan.profileDir, 'cordis.patch.yml')
      writeFileAtomic(patchPath, rewritePatch(readFileSync(patchPath, 'utf8')).text)
    } else if (action.type === 'remove_path') {
      rmSync(action.target, { recursive: true, force: true })
    }
  }
  return { applied: true, plan, notes }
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
    console.error(`Usage: dsh-pure-uninstall [--check | --apply] [--profile-dir <dir>] [--dsh-home <dir>] [--tmp-dir <dir>] (invalid argument: ${bad})`)
    process.exit(2)
  }
  const apply = mode === 'apply'
  const plan = planUninstall(options)
  if (!plan.ok) {
    console.error(`dsh-pure-uninstall: ${plan.error}`)
    console.error('Run it through `dsh plugin --profile <name> exec dsh-pure-uninstall --apply` or pass --profile-dir <dir>.')
    process.exit(2)
  }
  const removable = plan.actions.filter(action => action.type !== 'keep')
  for (const action of plan.actions) console.log(`${apply ? '' : '[check] '}${formatAction(action)}`)
  if (removable.length === 0) {
    console.log('dsh-pure-uninstall: nothing to remove.')
    process.exit(0)
  }
  if (!apply) {
    console.log('dsh-pure-uninstall: dry run, nothing was changed. Re-run with --apply.')
    process.exit(0)
  }
  const outcome = applyUninstall(options)
  if (!outcome.applied) {
    console.error(`dsh-pure-uninstall: ${outcome.error}`)
    process.exit(1)
  }
  for (const note of outcome.notes) console.log(`note: ${note}`)
  console.log(`dsh-pure-uninstall: removed ${outcome.plan.actions.filter(action => action.type !== 'keep').length} item(s). Restart DSH.`)
  process.exit(0)
}
