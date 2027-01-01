#!/usr/bin/env node
/**
 * Short wrapper around `pnpm update @local/easydev` for a DSH profile.
 * Run through `dsh plugin --profile <name> exec easydev-update` (cwd = profile dir),
 * or spawned by the Host settings RPC (`plugin/lib/update-run.js`, which injects
 * `npm_execpath` pointing at DSH's bundled pnpm).
 * After a successful update it runs the *newly installed* `easydev-sync --apply`
 * so the managed `$DSH_HOME/AGENTS.md` and the shadowed skill copies follow the
 * updated rules without waiting for the next profile load. The sync runs in a
 * fresh process because pnpm may have swapped the package directory under us.
 * EasyDev is mounted through DSH's session preset, so the updated code takes
 * effect only after a full DSH restart; the script prints that reminder after
 * a version change.
 *
 * Reliability:
 *  - pnpm output is captured (encoding/pipe/attempt timeout) and re-printed
 *    verbatim on the wrapper's stdout/stderr, so it stays visible in the
 *    terminal/Host while the wrapper can classify the failure.
 *  - Only transient failures (git/network fetch errors) are retried, with a
 *    bounded attempt count and short backoff; deterministic failures exit at
 *    once without running the sync.
 *  - After every failed attempt the installed version is read back: pnpm can
 *    replace the package and still exit non-zero, and a version that actually
 *    moved is treated as a successful update (no retry, sync still runs).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { homedir } from 'node:os'
import { PNPM_BINARY_RE, PNPM_CMD_LAUNCHER_RE, PNPM_JS_ENTRY_RE, resolveDshHome } from './lib/cli-utils.mjs'
import { PACKAGE_ROOT } from '../plugin/lib/shared.js'

const PACKAGE_NAME = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).name
const profileDir = process.cwd()
const packageDir = join(profileDir, 'node_modules', ...PACKAGE_NAME.split('/'))
const packageFile = join(packageDir, 'package.json')

// One pnpm attempt is bounded: a stuck git fetch must not hang the wrapper (and
// the Host's outer update timeout still covers the retries + sync below).
const ATTEMPT_TIMEOUT_MS = 90_000
const ATTEMPT_MAX_BUFFER = 16 * 1024 * 1024
// Total attempts = 1 + delays.length (3 by default). Overridable for tests /
// troubleshooting via `EASYDEV_UPDATE_RETRY_DELAYS_MS` (comma-separated
// non-negative integers; anything unparsable falls back to the default).
const DEFAULT_RETRY_DELAYS_MS = [2000, 5000]

const TRANSIENT_PNPM_CODES = new Set([
  'ERR_PNPM_GIT_FETCH_FAILED',
  'ERR_PNPM_GIT_RESOLVE_FAILED',
  'ERR_PNPM_META_FETCH_FAIL',
  'ERR_PNPM_TARBALL_FETCH',
])
const TRANSIENT_ERRNOS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
])
// Text pnpm/git print for transient network failures. Deterministic failures
// (`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`, `ERR_PNPM_IGNORED_BUILDS`, usage or
// integrity errors, ...) match none of these and are never retried. pnpm's own
// transient error codes and bare network errnos appear in its stderr text, not
// in `spawnSync`'s error, so both are matched against the captured output too.
const TRANSIENT_OUTPUT_CODE_RE = /\b(?:ERR_PNPM_GIT_FETCH_FAILED|ERR_PNPM_GIT_RESOLVE_FAILED|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_TARBALL_FETCH|ERR_PNPM_FETCH_5\d\d)\b/u
const TRANSIENT_OUTPUT_ERRNO_RE = new RegExp(`\\b(?:${[...TRANSIENT_ERRNOS].join('|')})\\b`, 'u')
const TRANSIENT_PATTERNS = [
  /Could not resolve host/iu,
  /Failed to fetch/iu,
  /Connection reset by peer/iu,
  /RPC failed/iu,
  /remote end hung up/iu,
  /early EOF/iu,
  /unexpected disconnect/iu,
  /network timeout/iu,
  /The requested URL returned error: 5\d\d/iu,
  /\bEPROTO\b/u,
  /\b(?:TLS|SSL)\b[^\n]{0,120}(?:error|fail|handshake|certificate)/iu,
  /(?:error|fail|handshake|certificate)[^\n]{0,120}\b(?:TLS|SSL)\b/iu,
]

function readVersion() {
  try {
    const parsed = JSON.parse(readFileSync(packageFile, 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
}

function parseRetryDelays(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_RETRY_DELAYS_MS
  const parts = raw.split(',').map(part => part.trim())
  if (parts.some(part => !/^\d+$/u.test(part))) return DEFAULT_RETRY_DELAYS_MS
  return parts.map(Number)
}

/** True when a failed attempt looks like a transient git/network error. */
function isTransientFailure({ output, errorCode }) {
  if (typeof errorCode === 'string' && errorCode !== '') {
    if (TRANSIENT_ERRNOS.has(errorCode)) return true
    if (TRANSIENT_PNPM_CODES.has(errorCode)) return true
    if (/^ERR_PNPM_FETCH_5\d\d$/u.test(errorCode)) return true
  }
  if (TRANSIENT_OUTPUT_CODE_RE.test(output)) return true
  if (TRANSIENT_OUTPUT_ERRNO_RE.test(output)) return true
  return TRANSIENT_PATTERNS.some(pattern => pattern.test(output))
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') {
  console.log(readVersion() || '未知')
  process.exit(0)
}
if (args.length > 0) {
  console.error('usage: easydev-update [--version]')
  process.exit(2)
}

const before = readVersion()
const npmExecPath = process.env.npm_execpath
const pnpmJsEntry = npmExecPath && PNPM_JS_ENTRY_RE.test(basename(npmExecPath))
if (!npmExecPath) {
  console.error('easydev-update: 请在 dsh plugin 环境中运行（例如 dsh plugin --profile desktop exec easydev-update）')
  process.exit(1)
}

// pnpm's npm_execpath is a JS entry runnable via node; other launchers (native pnpm binary,
// or npm/yarn exec paths) are rejected explicitly instead of being fed to node.
let command = process.execPath
let commandArgs = [npmExecPath, 'update', PACKAGE_NAME]
if (!pnpmJsEntry) {
  const launcher = basename(npmExecPath)
  if (PNPM_BINARY_RE.test(launcher)) {
    command = npmExecPath
    commandArgs = ['update', PACKAGE_NAME]
  } else if (PNPM_CMD_LAUNCHER_RE.test(launcher)) {
    // Windows `pnpm.cmd` is a shell wrapper: spawning it without a shell fails
    // (EINVAL on Node >= 22.19) and a shell would be an injection surface, so it is
    // reported instead of attempted. Other non-pnpm launchers keep the generic error.
    console.error(`easydev-update: 检测到 Windows pnpm.cmd（${npmExecPath}）：它是 shell 包装脚本，不经 shell 无法直接启动；请通过 pnpm 的 JS 入口（pnpm.cjs / pnpm.mjs）或合适的 shell 运行 easydev-update，或直接运行 pnpm update ${PACKAGE_NAME} 后执行 easydev-sync --apply`)
    process.exit(1)
  } else {
    console.error(`easydev-update: npm_execpath 不是 pnpm 入口（${npmExecPath}）；请通过 pnpm 执行 easydev-update`)
    process.exit(1)
  }
}

const retryDelaysMs = parseRetryDelays(process.env.EASYDEV_UPDATE_RETRY_DELAYS_MS)
const totalAttempts = 1 + retryDelaysMs.length
let lastStatus = null
let updated = false

for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
  const captured = spawnSync(command, commandArgs, {
    cwd: profileDir,
    encoding: 'utf8',
    // Capture so the failure can be classified; the captured output is written
    // back below so the terminal/Host still sees pnpm's own messages.
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: ATTEMPT_TIMEOUT_MS,
    maxBuffer: ATTEMPT_MAX_BUFFER,
    env: process.env,
  })
  const stdout = typeof captured.stdout === 'string' ? captured.stdout : ''
  const stderr = typeof captured.stderr === 'string' ? captured.stderr : ''
  if (stdout !== '') process.stdout.write(stdout)
  if (stderr !== '') process.stderr.write(stderr)

  if (!captured.error && captured.status === 0) {
    updated = true
    break
  }

  // Read the installed version back before deciding anything: pnpm may have
  // replaced the package and still failed afterwards (post-install git step,
  // killed child). A version that moved means the update landed.
  const afterAttempt = readVersion()
  if (afterAttempt !== '' && afterAttempt !== before) {
    const reason = captured.error ? captured.error.message : `退出码 ${captured.status ?? 'null'}`
    console.error(`easydev-update: pnpm 退出异常（${reason}），但已安装版本已从 ${before || '未知'} 变为 ${afterAttempt}，视为更新成功`)
    updated = true
    break
  }

  lastStatus = captured.status ?? 1
  const transient = isTransientFailure({
    output: `${stdout}\n${stderr}`,
    errorCode: captured.error?.code,
  })
  if (captured.error && !transient) {
    // Non-transient spawn failure keeps the original behaviour: report and stop.
    console.error(`easydev-update: ${captured.error.message}`)
    process.exit(1)
  }
  if (!transient || attempt === totalAttempts) {
    if (captured.error) console.error(`easydev-update: ${captured.error.message}`)
    break
  }
  const delayMs = retryDelaysMs[attempt - 1]
  console.error(`easydev-update: 第 ${attempt} 次尝试失败（共 ${totalAttempts} 次，瞬时错误），将于 ${delayMs}ms 后重试`)
  if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
}

if (!updated) process.exit(lastStatus ?? 1)

const after = readVersion()
if (after === '') {
  console.log(`EasyDev 版本：未知（未找到已安装的 ${PACKAGE_NAME}）`)
} else if (before === after) {
  console.log(`EasyDev 版本未变化：${after}`)
} else {
  console.log(`EasyDev 已更新：${before || '未知'} → ${after}`)
  console.log('必须重启 DSH，新版本才会生效。')
}

// The update may have changed the bundled rules: run the freshly installed sync
// tool in its own process so the updated rules and logic are the ones applied.
const syncScript = join(packageDir, 'scripts', 'easydev-sync.mjs')
if (!existsSync(syncScript)) {
  console.warn(`easydev-update: 未找到 ${syncScript}，跳过全局规则同步`)
} else {
  const synced = spawnSync(process.execPath, [syncScript, '--apply'], {
    cwd: profileDir,
    stdio: 'inherit',
    env: { ...process.env, DSH_HOME: resolveDshHome(homedir(), { profileDir, preferProfile: true }) },
  })
  if (synced.error) console.warn(`easydev-update: 全局规则同步失败：${synced.error.message}`)
  else if (synced.status !== 0) console.warn(`easydev-update: 全局规则同步未完成（easydev-sync 退出码 ${synced.status ?? 'null'}）`)
}
