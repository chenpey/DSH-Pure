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

function readVersion() {
  try {
    const parsed = JSON.parse(readFileSync(packageFile, 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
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

const result = spawnSync(command, commandArgs, {
  cwd: profileDir,
  stdio: 'inherit',
  env: process.env,
})
if (result.error) {
  console.error(`easydev-update: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) process.exit(result.status ?? 1)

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
