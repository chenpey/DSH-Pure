/**
 * EasyDev in-process update runner (`plugin/lib/update-run.js`).
 *
 * The settings card's `update/run` RPC updates the installed `@local/easydev`
 * package from GitHub and runs the freshly installed `easydev-sync --apply`.
 * EasyDev is mounted through DSH's session preset, which HMR cannot replace
 * in-process (`unmanaged-plugin`), so the new version only takes effect after
 * a full DSH restart. Therefore this module:
 *  - updates on disk only (no HMR trigger, no pluginManager call),
 *  - records completion in Host-process memory as `pendingRestart` (stored on
 *    `globalThis` under a symbol so it survives module re-instantiation in the
 *    same process) and exposes it on every `update/check` until DSH restarts,
 *  - delegates the update sequence to `scripts/easydev-update.mjs` so the
 *    settings card and the terminal CLI share one implementation.
 *
 * Pure Node built-ins plus local helpers only: the root-scoped settings RPC
 * imports it without Cordis or preset-isolated services.
 */
import { spawn as spawnProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRecord } from './shared.js'

export const EASYDEV_PACKAGE_NAME = '@local/easydev'
export const UPDATE_TIMEOUT_MS = 180_000

const UPDATE_STATE_SYMBOL = Symbol.for('easydev.updateState')
/**
 * Process-memory state. Cleared when DSH restarts, which is exactly when the
 * newly installed code becomes active and the restart notice should vanish.
 */
export const defaultUpdateState = (globalThis[UPDATE_STATE_SYMBOL] ??= { inFlight: false, pendingRestart: null })

const MAX_OUTPUT_CHARS = 2000
const MAX_ANCESTOR_LEVELS = 8
const UPDATE_CHILD_GRACE_MS = 3_000
const UPDATE_CHILD_SETTLE_MS = 5_000

/** pnpm JS entries bundled with the DSH desktop runtime, relative to an ancestor of the node binary. */
const RUNTIME_PNPM_PATHS = [
  join('Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
  join('runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
]

/** `npm_execpath` basenames that are a pnpm JS entry runnable through node. */
const PNPM_JS_ENTRY_RE = /^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu

function truncateText(text, max) {
  const value = typeof text === 'string' ? text.trim() : ''
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

export function packageDir(profileDir) {
  return join(profileDir, 'node_modules', ...EASYDEV_PACKAGE_NAME.split('/'))
}

export function updateScriptPath(profileDir) {
  return join(packageDir(profileDir), 'scripts', 'easydev-update.mjs')
}

/** Installed EasyDev version in the profile, or '' when unreadable. */
export function readInstalledVersion(profileDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(packageDir(profileDir), 'package.json'), 'utf8'))
    return typeof parsed?.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
}

function defaultReadPackage(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function looksLikeProfileDir(dir, { exists, readPackage }) {
  if (typeof dir !== 'string' || dir === '') return false
  const manifestFile = join(dir, 'package.json')
  if (!exists(manifestFile) || !exists(join(dir, 'node_modules'))) return false
  try {
    const parsed = readPackage(manifestFile)
    return isRecord(parsed) && isRecord(parsed.dsh) && Object.hasOwn(parsed.dsh, 'profile')
  } catch {
    return false
  }
}

/**
 * Resolve the DSH profile directory: Context `profileContext.dir` first, then
 * walking up from this module file, then the Host cwd, then
 * `$DSH_HOME/profiles/desktop` when that profile exists.
 * @returns {string | null} absolute directory or null.
 */
export function resolveProfileDir({
  ctx,
  moduleUrl = import.meta.url,
  env = process.env,
  exists = existsSync,
  readPackage = defaultReadPackage,
  home = homedir(),
} = {}) {
  const profileContext = typeof ctx?.get === 'function' ? ctx.get('profileContext') : ctx?.profileContext
  const fromContext = profileContext?.dir
  if (looksLikeProfileDir(fromContext, { exists, readPackage })) return fromContext
  try {
    let dir = dirname(fileURLToPath(moduleUrl))
    for (let level = 0; level < 12; level += 1) {
      if (looksLikeProfileDir(dir, { exists, readPackage })) return dir
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // An artificial module URL in tests or a non-file URL falls through.
  }
  if (looksLikeProfileDir(process.cwd(), { exists, readPackage })) return process.cwd()
  const dshHome = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : join(home, '.dsh')
  const fallback = join(dshHome, 'profiles', 'desktop')
  return looksLikeProfileDir(fallback, { exists, readPackage }) ? fallback : null
}

/**
 * Locate the pnpm JS entry bundled with the DSH desktop runtime by walking up
 * from the node executable (or the Electron binary acting as Node).
 * @returns {string | null} absolute pnpm entry path or null.
 */
export function resolveBundledPnpm({ env = process.env, execPath = process.execPath, exists = existsSync } = {}) {
  const bases = []
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === 'string' ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : ''
  if (override !== '') bases.push(override)
  if (typeof execPath === 'string' && execPath !== '') bases.push(execPath)
  for (const base of bases) {
    let dir = dirname(base)
    for (let level = 0; level < MAX_ANCESTOR_LEVELS; level += 1) {
      for (const relative of RUNTIME_PNPM_PATHS) {
        const candidate = join(dir, relative)
        if (exists(candidate)) return candidate
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const npmExec = typeof env?.npm_execpath === 'string' ? env.npm_execpath.trim() : ''
  if (npmExec !== '' && PNPM_JS_ENTRY_RE.test(basename(npmExec)) && exists(npmExec)) return npmExec
  return null
}

function isPidAlive(pid, { kill = process.kill } = {}) {
  if (!Number.isSafeInteger(pid) || pid === 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function parsePidFromText(text) {
  const match = typeof text === 'string' ? text.trim().match(/^(\d+)$/) : null
  if (match === null) return null
  const pid = Number(match[1])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

function hasActivePluginManagerRun(profileDir, { isAlive = isPidAlive, platform = process.platform } = {}) {
  const runFile = join(profileDir, '.plugin-manager', 'run.json')
  if (!existsSync(runFile)) return false
  try {
    const parsed = JSON.parse(readFileSync(runFile, 'utf8'))
    const pid = parsed?.pid
    const grouped = parsed?.grouped
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof grouped !== 'boolean') return true
    const target = grouped && platform !== 'win32' ? -pid : pid
    return isAlive(target)
  } catch {
    return true
  }
}

/**
 * Acquire DSH's shared `package.json.lock` in `profileDir` and verify no live
 * `.plugin-manager/run.json` run is active before mutating the profile.
 */
export async function withProfileLock(profileDir, operation, { isAlive = isPidAlive, platform = process.platform } = {}) {
  const lockPath = join(profileDir, 'package.json.lock')
  const makeBusyError = () => Object.assign(new Error('profile package.json.lock is held by another operation'), { code: 'profile-locked' })
  let acquired = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      acquired = true
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stale = false
      try {
        const holderPid = parsePidFromText(readFileSync(lockPath, 'utf8'))
        if (holderPid !== null && !isAlive(holderPid)) {
          await unlink(lockPath).catch(() => {})
          stale = true
        }
      } catch {
        stale = false
      }
      if (!stale || attempt === 1) throw makeBusyError()
    }
  }
  try {
    if (hasActivePluginManagerRun(profileDir, { isAlive, platform })) throw makeBusyError()
    return await operation()
  } finally {
    if (acquired) await unlink(lockPath).catch(() => {})
  }
}

function killProcessTree(child, signal, { platform = process.platform, kill = process.kill } = {}) {
  const pid = child?.pid
  if (platform === 'win32') {
    try { child?.kill?.(signal) } catch {}
    return
  }
  let groupKilled = false
  if (Number.isInteger(pid) && pid > 0) {
    try {
      kill(-pid, signal)
      groupKilled = true
    } catch {
      groupKilled = false
    }
  }
  if (!groupKilled) {
    try { child?.kill?.(signal) } catch {}
  }
}

/**
 * Run the installed `easydev-update.mjs` wrapper asynchronously: it performs
 * `pnpm update @local/easydev` and then runs the freshly installed
 * `easydev-sync --apply`. Returns `{ ok: true, before, after }` or
 * `{ ok: false, code, detail }`.
 */
export function runInstalledUpdate({
  profileDir,
  pnpmPath,
  env = process.env,
  execPath = process.execPath,
  spawn = spawnProcess,
  platform = process.platform,
  kill = process.kill,
  timeoutMs = UPDATE_TIMEOUT_MS,
  killGraceMs = UPDATE_CHILD_GRACE_MS,
  killSettleMs = UPDATE_CHILD_SETTLE_MS,
  readVersion = readInstalledVersion,
} = {}) {
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === 'string' ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : ''
  const nodeExec = override !== '' ? override : execPath
  const before = readVersion(profileDir)
  return new Promise((resolvePromise) => {
    let settled = false
    let timedOut = false
    let stdoutText = ''
    let stderrText = ''
    let timer = null
    let killTimer = null
    let settleTimer = null
    const timeoutResult = () => ({
      ok: false,
      code: 'update-timeout',
      detail: `更新超时（${Math.round(timeoutMs / 1000)} 秒）`,
    })
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (killTimer !== null) clearTimeout(killTimer)
      if (settleTimer !== null) clearTimeout(settleTimer)
      resolvePromise(result)
    }
    let child
    try {
      child = spawn(nodeExec, [updateScriptPath(profileDir)], {
        cwd: profileDir,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1', npm_execpath: pnpmPath },
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ ok: false, code: 'update-failed', detail: error instanceof Error ? error.message : String(error) })
      return
    }
    const escalateToKill = () => {
      killProcessTree(child, 'SIGKILL', { platform, kill })
      if (killSettleMs > 0) {
        settleTimer = setTimeout(() => { finish(timeoutResult()) }, killSettleMs)
      } else {
        finish(timeoutResult())
      }
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child, 'SIGTERM', { platform, kill })
        if (killGraceMs > 0) {
          killTimer = setTimeout(escalateToKill, killGraceMs)
        } else {
          escalateToKill()
        }
      }, timeoutMs)
    }
    child.stdout?.on?.('data', (chunk) => {
      if (stdoutText.length < MAX_OUTPUT_CHARS * 2) stdoutText += String(chunk)
    })
    child.stderr?.on?.('data', (chunk) => {
      if (stderrText.length < MAX_OUTPUT_CHARS * 2) stderrText += String(chunk)
    })
    child.on?.('error', (error) => {
      if (timedOut) {
        finish(timeoutResult())
        return
      }
      finish({ ok: false, code: 'update-failed', detail: error instanceof Error ? error.message : String(error) })
    })
    child.on?.('close', (status) => {
      if (timedOut) {
        finish(timeoutResult())
        return
      }
      if (status !== 0) {
        const err = truncateText(stderrText, MAX_OUTPUT_CHARS)
        const out = truncateText(stdoutText, MAX_OUTPUT_CHARS)
        const detail = err !== '' ? err : out
        finish({
          ok: false,
          code: 'update-failed',
          detail: detail === '' ? `退出码 ${status ?? 'null'}` : `退出码 ${status ?? 'null'}：${detail}`,
        })
        return
      }
      finish({ ok: true, before, after: readVersion(profileDir) })
    })
  })
}

/**
 * Build the Host updater bound to one profile and process-memory state.
 * Injectable boundaries (`profileDir`, `pnpmPath`, `spawn`, `env`, `state`,
 * `now`, `isAlive`) keep tests local without touching a real profile.
 */
export function createProfileUpdater({
  ctx,
  state = defaultUpdateState,
  env = process.env,
  execPath = process.execPath,
  exists = existsSync,
  spawn,
  platform = process.platform,
  kill = process.kill,
  now = Date.now,
  timeoutMs = UPDATE_TIMEOUT_MS,
  profileDir = undefined,
  pnpmPath = undefined,
  readVersion = readInstalledVersion,
  isAlive = isPidAlive,
} = {}) {
  const resolveProfile = () => (typeof profileDir === 'string' && profileDir !== ''
    ? profileDir
    : resolveProfileDir({ ctx, env, exists }))
  const resolvePnpm = () => (typeof pnpmPath === 'string' && pnpmPath !== ''
    ? pnpmPath
    : resolveBundledPnpm({ env, execPath, exists }))
  return {
    getPendingRestart() {
      return state.pendingRestart === null ? null : { ...state.pendingRestart }
    },
    /** Attach the persistent pending-restart notice to an `update/check` result. */
    decorateCheck(result) {
      if (state.pendingRestart === null) return result
      return { ...result, pendingRestart: { ...state.pendingRestart } }
    },
    async runUpdate() {
      if (state.inFlight === true) {
        throw Object.assign(new Error('EasyDev 正在更新，请稍候再试。'), { code: 'update-in-progress' })
      }
      if (state.pendingRestart !== null) {
        throw Object.assign(new Error('EasyDev 已在本机更新完成，请先重启 DSH 使新版本生效。'), { code: 'restart-required' })
      }
      const dir = resolveProfile()
      if (typeof dir !== 'string' || dir === '') {
        throw new Error('当前环境无法自动更新 EasyDev（找不到 DSH profile 目录）；请在终端运行 `dsh plugin --profile desktop exec easydev-update`。')
      }
      const pnpm = resolvePnpm()
      if (typeof pnpm !== 'string' || pnpm === '') {
        throw new Error('当前环境找不到随 DSH 安装的 pnpm；请在终端运行 `dsh plugin --profile desktop exec easydev-update`。')
      }
      state.inFlight = true
      try {
        const execute = () => runInstalledUpdate({
          profileDir: dir,
          pnpmPath: pnpm,
          env,
          execPath,
          ...(typeof spawn === 'function' ? { spawn } : {}),
          platform,
          kill,
          timeoutMs,
          readVersion,
        })
        let result
        try {
          result = await withProfileLock(dir, execute, { isAlive, platform })
        } catch (error) {
          if (error?.code === 'profile-locked') {
            throw new Error('另一个插件管理操作正在进行，请稍候再试。')
          }
          throw error
        }
        if (!result?.ok) {
          const detail = typeof result?.detail === 'string' && result.detail !== '' ? result.detail : '未知错误'
          if (result?.code === 'update-timeout') throw new Error(`更新 EasyDev 超时：${detail}`)
          throw new Error(`更新 EasyDev 失败：${detail}`)
        }
        const before = typeof result.before === 'string' ? result.before : ''
        const after = typeof result.after === 'string' ? result.after : ''
        if (before === after) {
          return { status: 'up-to-date', current: after === '' ? null : after }
        }
        if (after === '') {
          throw new Error('更新 EasyDev 后无法读取已安装版本，请检查 profile 的 node_modules/@local/easydev。')
        }
        const pendingRestart = { from: before, to: after, updatedAt: now() }
        state.pendingRestart = pendingRestart
        return {
          status: 'updated',
          from: before,
          to: after,
          restartRequired: true,
          pendingRestart: { ...pendingRestart },
        }
      } finally {
        state.inFlight = false
      }
    },
  }
}
