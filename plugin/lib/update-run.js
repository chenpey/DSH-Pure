/**
 * EasyDev in-process update runner (`plugin/lib/update-run.js`).
 *
 * The settings card's `update/run` RPC is the in-page equivalent of running
 * `dsh plugin --profile <profile> exec easydev-update` once: it updates the
 * installed `@local/easydev` package from GitHub and runs the freshly installed
 * `easydev-sync --apply`. EasyDev is mounted through DSH's session preset, which
 * HMR cannot replace in-process (`unmanaged-plugin`), so the new version only
 * takes effect after a full DSH restart. Nothing is recorded in Host memory:
 * `update/check` compares the profile-installed version against the running
 * module version and derives `restartRequired` live, so the settings banner
 * keeps prompting 「已安装版本 X，重启 DSH 生效」 across reloads until DSH restarts.
 *
 * Reliable across a DSH client hot reload: the card can be unmounted and
 * remounted while pnpm is still replacing files (which is what changes the
 * bundle's ctime and triggers `client-hmr`). A second `runUpdate()` therefore
 * joins the in-flight run instead of spawning another update, the profile lock
 * is waited out with a bounded backoff instead of failing on a short-lived
 * holder, and each run's outcome is recorded best-effort under
 * `$DSH_HOME/cache/easydev/update-last.json` for post-mortem diagnostics.
 *
 * Pure Node built-ins plus local helpers only: the root-scoped settings RPC
 * imports it without Cordis or preset-isolated services.
 */
import { spawn as spawnProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRecord, resolveDshHome, writeFileAtomic } from './shared.js'

export const EASYDEV_PACKAGE_NAME = '@local/easydev'
/** Covers `pnpm update` and the freshly installed `easydev-sync --apply`, including pnpm's post-update finalization. */
export const UPDATE_TIMEOUT_MS = 300_000
/** Bounded wait for DSH's shared `package.json.lock` and for a finishing plugin-manager run. */
export const PROFILE_LOCK_WAIT_MS = 30_000

const UPDATE_STATE_SYMBOL = Symbol.for('easydev.updateState')
/**
 * Process-memory lock shared across module re-instantiations in the same Host
 * process, so two in-page updates can never run at the same time. `promise` is
 * the in-flight run: a concurrent `runUpdate()` joins it instead of spawning a
 * second pnpm update.
 */
export const defaultUpdateState = (globalThis[UPDATE_STATE_SYMBOL] ??= { inFlight: false, promise: null })
// A module instance loaded before `promise` existed may have created the shared
// singleton with `{ inFlight }` only; keep the object shape complete.
if (!Object.hasOwn(defaultUpdateState, 'promise')) defaultUpdateState.promise = null

const MAX_OUTPUT_CHARS = 2000
const MAX_ANCESTOR_LEVELS = 8
const UPDATE_CHILD_GRACE_MS = 3_000
const UPDATE_CHILD_SETTLE_MS = 5_000
const LOCK_RETRY_MIN_MS = 50
const LOCK_RETRY_MAX_MS = 500
const RECORD_DETAIL_MAX_CHARS = 2000
const UPDATE_RECORD_SEGMENTS = ['cache', 'easydev', 'update-last.json']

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

function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
}

/**
 * Acquire DSH's shared `package.json.lock` in `profileDir` and verify no live
 * `.plugin-manager/run.json` run is active before mutating the profile.
 *
 * The wait is bounded by `lockWaitMs` (default 30s) with exponential backoff
 * (50ms → 500ms): DSH's plugin manager holds this lock for the duration of an
 * install/update, so a short-lived holder is waited out instead of failing the
 * user's update immediately. A lock whose recorded pid is dead is removed only
 * after a second read confirms the content is unchanged (DSH writes the lock
 * non-atomically, so a momentarily empty/unparsable file counts as held).
 * Only a lock created by this call is ever unlinked.
 */
export async function withProfileLock(
  profileDir,
  operation,
  {
    isAlive = isPidAlive,
    platform = process.platform,
    lockWaitMs = PROFILE_LOCK_WAIT_MS,
    sleep = defaultSleep,
    now = Date.now,
  } = {},
) {
  const lockPath = join(profileDir, 'package.json.lock')
  const makeBusyError = () => Object.assign(new Error('profile package.json.lock is held by another operation'), { code: 'profile-locked' })
  const waitMs = Number.isFinite(lockWaitMs) && lockWaitMs > 0 ? lockWaitMs : 0
  const deadline = now() + waitMs
  let acquired = false
  let delayMs = LOCK_RETRY_MIN_MS
  let immediateRetries = 0
  for (;;) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      acquired = true
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    // EEXIST: clear a stale lock left by a dead owner, otherwise wait a little.
    let cleared = false
    try {
      const first = readFileSync(lockPath, 'utf8')
      const holderPid = parsePidFromText(first)
      if (holderPid !== null && !isAlive(holderPid)) {
        // Confirm the content did not change between the two reads before
        // removing it: a lock that just changed owner must never be deleted.
        if (readFileSync(lockPath, 'utf8') === first) {
          try {
            await unlink(lockPath)
            cleared = true
          } catch (error) {
            cleared = error?.code === 'ENOENT'
          }
        }
      }
    } catch (error) {
      // The holder released the lock between `wx` and this read, or the file is
      // unreadable: retry within the deadline instead of failing outright.
      if (error?.code === 'ENOENT') cleared = true
    }
    // A cleared stale lock (or one released under us) retries at once, even
    // when `lockWaitMs` is 0: the profile is free now. Bound the free retries
    // (`shortcut: 2 immediate retries; 升级触发为实测出现持续争抢`) so a
    // pathological cycle of dead-pid locks still respects the deadline.
    if (cleared && immediateRetries < 2) {
      immediateRetries += 1
      continue
    }
    const remainingMs = deadline - now()
    if (remainingMs <= 0) throw makeBusyError()
    await sleep(Math.min(delayMs, remainingMs))
    delayMs = Math.min(delayMs * 2, LOCK_RETRY_MAX_MS)
  }
  try {
    // Holding our own lock: a DSH plugin-manager run may still be finishing, so
    // wait for it within the same deadline instead of failing immediately.
    let pollMs = LOCK_RETRY_MIN_MS
    while (hasActivePluginManagerRun(profileDir, { isAlive, platform })) {
      const remainingMs = deadline - now()
      if (remainingMs <= 0) throw makeBusyError()
      await sleep(Math.min(pollMs, remainingMs))
      pollMs = Math.min(pollMs * 2, LOCK_RETRY_MAX_MS)
    }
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
 * `{ ok: false, code, detail }`. A non-zero exit or a timeout re-reads the
 * installed version: pnpm can replace the package and still fail afterwards, and
 * a version that actually moved is reported as a successful update.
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
    // A changed installed version means the update landed even when the child
    // exited non-zero or was killed (e.g. pnpm's post-install git step failed).
    const recoveredResult = () => {
      const after = readVersion(profileDir)
      return after !== '' && after !== before ? { ok: true, before, after } : null
    }
    const failureResult = (code, detail) => recoveredResult() ?? { ok: false, code, detail }
    const timeoutResult = () => recoveredResult()
      ?? { ok: false, code: 'update-timeout', detail: `更新超时（${Math.round(timeoutMs / 1000)} 秒）` }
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
      finish(failureResult('update-failed', error instanceof Error ? error.message : String(error)))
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
      finish(failureResult('update-failed', error instanceof Error ? error.message : String(error)))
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
        finish(failureResult(
          'update-failed',
          detail === '' ? `退出码 ${status ?? 'null'}` : `退出码 ${status ?? 'null'}：${detail}`,
        ))
        return
      }
      finish({ ok: true, before, after: readVersion(profileDir) })
    })
  })
}

function versionOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/** One-line failure detail for the record file (never a stack trace). */
function recordDetail(error) {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return truncateText(text, RECORD_DETAIL_MAX_CHARS)
}

/**
 * Persist the outcome of one executed update under `$DSH_HOME/cache/easydev/
 * update-last.json`. Diagnostics only: an unwritable path never changes the
 * update result.
 */
function writeUpdateRecord(recordPath, record) {
  if (typeof recordPath !== 'string' || recordPath === '') return
  try {
    mkdirSync(dirname(recordPath), { recursive: true, mode: 0o700 })
    writeFileAtomic(recordPath, `${JSON.stringify(record, null, 2)}\n`)
  } catch {
    // Best-effort: diagnostics must never turn into an update failure.
  }
}

/**
 * Build the Host updater bound to one profile and the process-memory lock.
 * Injectable boundaries (`profileDir`, `pnpmPath`, `spawn`, `env`, `state`,
 * `isAlive`, `lockWaitMs`, `recordPath`) keep tests local without touching a
 * real profile or `~/.dsh`.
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
  timeoutMs = UPDATE_TIMEOUT_MS,
  profileDir = undefined,
  pnpmPath = undefined,
  readVersion = readInstalledVersion,
  isAlive = isPidAlive,
  lockWaitMs = PROFILE_LOCK_WAIT_MS,
  sleep = defaultSleep,
  now = Date.now,
  recordPath = undefined,
} = {}) {
  const resolveProfile = () => (typeof profileDir === 'string' && profileDir !== ''
    ? profileDir
    : resolveProfileDir({ ctx, env, exists }))
  const resolvePnpm = () => (typeof pnpmPath === 'string' && pnpmPath !== ''
    ? pnpmPath
    : resolveBundledPnpm({ env, execPath, exists }))
  const resolveRecordPath = dir => (typeof recordPath === 'string' && recordPath !== ''
    ? recordPath
    : join(resolveDshHome(homedir(), { profileDir: dir, preferProfile: true, env }), ...UPDATE_RECORD_SEGMENTS))

  /** Execute one update; `state.inFlight`/`state.promise` are owned by the caller. */
  const runUpdateOnce = async (dir, pnpm, targetRecordPath) => {
    const startedAt = Date.now()
    const beforeVersion = versionOrNull(readVersion(dir))
    const record = fields => writeUpdateRecord(targetRecordPath, {
      ok: fields.ok === true,
      status: fields.status ?? null,
      code: fields.code ?? null,
      detail: fields.detail ?? null,
      before: fields.before ?? null,
      after: fields.after ?? null,
      durationMs: Math.max(0, Date.now() - startedAt),
      at: new Date().toISOString(),
    })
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
        result = await withProfileLock(dir, execute, { isAlive, platform, lockWaitMs, sleep, now })
      } catch (error) {
        if (error?.code === 'profile-locked') {
          // Same user-facing message as before; `code` stays machine-readable
          // for the record file.
          throw Object.assign(new Error('另一个插件管理操作正在进行，请稍候再试。'), { code: 'profile-locked' })
        }
        throw error
      }
      if (!result?.ok) {
        const detail = typeof result?.detail === 'string' && result.detail !== '' ? result.detail : '未知错误'
        if (result?.code === 'update-timeout') {
          throw Object.assign(new Error(`更新 EasyDev 超时：${detail}`), { code: 'update-timeout' })
        }
        throw Object.assign(new Error(`更新 EasyDev 失败：${detail}`), { code: 'update-failed' })
      }
      const before = versionOrNull(result.before)
      const after = versionOrNull(result.after)
      if (after === null) {
        if (before === null) {
          const outcome = { status: 'up-to-date', before: null, after: null }
          record({ ok: true, status: outcome.status, before: null, after: null })
          return outcome
        }
        throw Object.assign(
          new Error('更新 EasyDev 后无法读取已安装版本，请检查 profile 的 node_modules/@local/easydev。'),
          { code: 'update-failed' },
        )
      }
      const status = before === after ? 'up-to-date' : 'updated'
      const outcome = { status, before, after }
      record({ ok: true, status, before, after })
      return outcome
    } catch (error) {
      record({
        ok: false,
        code: typeof error?.code === 'string' && error.code !== '' ? error.code : null,
        detail: recordDetail(error),
        before: beforeVersion,
        after: versionOrNull(readVersion(dir)),
      })
      throw error
    }
  }

  return {
    async runUpdate() {
      // Merge concurrent runs: a card remounted mid-update (DSH client HMR
      // swaps the bundle, so the settings card is rebuilt while pnpm is still
      // replacing files) or a second tab joins the in-flight run and receives
      // the very same result instead of spawning a second pnpm update.
      if (state.inFlight === true) {
        if (isThenable(state.promise)) return state.promise
        // Defensive: an external state carrying only `{ inFlight }` has no run
        // to join, so keep refusing rather than starting a parallel update.
        throw Object.assign(new Error('EasyDev 正在更新，请稍候再试。'), { code: 'update-in-progress' })
      }
      // Validation failures never occupy `inFlight`.
      const dir = resolveProfile()
      if (typeof dir !== 'string' || dir === '') {
        throw new Error('当前环境无法自动更新 EasyDev（找不到 DSH profile 目录）；请在终端运行 `dsh plugin --profile desktop exec easydev-update`。')
      }
      const pnpm = resolvePnpm()
      if (typeof pnpm !== 'string' || pnpm === '') {
        throw new Error('当前环境找不到随 DSH 安装的 pnpm；请在终端运行 `dsh plugin --profile desktop exec easydev-update`。')
      }
      // Mark in-flight synchronously, before the first await, so a second call
      // in the same tick joins this run instead of starting another subprocess.
      state.inFlight = true
      const run = (async () => {
        try {
          return await runUpdateOnce(dir, pnpm, resolveRecordPath(dir))
        } finally {
          // Restored on success and failure alike; the shared state never keeps
          // a settled promise around for the next run to join.
          state.inFlight = false
          state.promise = null
        }
      })()
      state.promise = run
      return run
    },
    /** True while an in-page update is running (consumed by `update/check`). */
    isUpdating() {
      return state.inFlight === true
    },
  }
}
