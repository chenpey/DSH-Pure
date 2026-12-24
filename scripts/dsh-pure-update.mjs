#!/usr/bin/env node
/**
 * Short wrapper around `pnpm update @local/dsh-pure` for a DSH profile.
 * Run through `dsh plugin --profile <name> exec dsh-pure-update` (cwd = profile dir).
 * After a successful update it runs the *newly installed* `dsh-pure-sync --apply`
 * so the managed `$DSH_HOME/AGENTS.md` and the shadowed skill copies follow the
 * updated rules without waiting for the next profile load. The sync runs in a
 * fresh process because pnpm may have swapped the package directory under us.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

const profileDir = process.cwd()
const packageDir = join(profileDir, 'node_modules', '@local', 'dsh-pure')
const packageFile = join(packageDir, 'package.json')

/** `$DSH_HOME` of this profile: `<dshHome>/profiles/<name>` wins over the ambient env. */
function resolveDshHome() {
  const parent = dirname(profileDir)
  if (basename(parent) === 'profiles') return resolve(dirname(parent))
  const env = process.env.DSH_HOME?.trim()
  return env !== undefined && env.length > 0 ? resolve(env) : join(homedir(), '.dsh')
}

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
  console.error('usage: dsh-pure-update [--version]')
  process.exit(2)
}

const before = readVersion()
const npmExecPath = process.env.npm_execpath
const pnpmJsEntry = npmExecPath
  && /^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu.test(basename(npmExecPath))
if (!npmExecPath) {
  console.error('dsh-pure-update: 请在 dsh plugin 环境中运行（例如 dsh plugin --profile desktop exec dsh-pure-update）')
  process.exit(1)
}

// pnpm's npm_execpath is a JS entry runnable via node; other launchers (native pnpm binary,
// or npm/yarn exec paths) are rejected explicitly instead of being fed to node.
let command = process.execPath
let commandArgs = [npmExecPath, 'update', '@local/dsh-pure']
if (!pnpmJsEntry) {
  if (/^pnpm(?:\.exe|\.cmd)?$/iu.test(basename(npmExecPath))) {
    command = npmExecPath
    commandArgs = ['update', '@local/dsh-pure']
  } else {
    console.error(`dsh-pure-update: npm_execpath 不是 pnpm 入口（${npmExecPath}）；请通过 pnpm 执行 dsh-pure-update`)
    process.exit(1)
  }
}

const result = spawnSync(command, commandArgs, {
  cwd: profileDir,
  stdio: 'inherit',
  env: process.env,
})
if (result.error) {
  console.error(`dsh-pure-update: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) process.exit(result.status ?? 1)

const after = readVersion()
if (after === '') {
  console.log('DSH-Pure 版本：未知（未找到已安装的 @local/dsh-pure）')
} else if (before === after) {
  console.log(`DSH-Pure 版本未变化：${after}`)
} else {
  console.log(`DSH-Pure 已更新：${before || '未知'} → ${after}`)
}

// The update may have changed the bundled rules: run the freshly installed sync
// tool in its own process so the updated rules and logic are the ones applied.
const syncScript = join(packageDir, 'scripts', 'dsh-pure-sync.mjs')
if (!existsSync(syncScript)) {
  console.warn(`dsh-pure-update: 未找到 ${syncScript}，跳过全局规则同步`)
} else {
  const synced = spawnSync(process.execPath, [syncScript, '--apply'], {
    cwd: profileDir,
    stdio: 'inherit',
    env: { ...process.env, DSH_HOME: resolveDshHome() },
  })
  if (synced.error) console.warn(`dsh-pure-update: 全局规则同步失败：${synced.error.message}`)
  else if (synced.status !== 0) console.warn(`dsh-pure-update: 全局规则同步未完成（dsh-pure-sync 退出码 ${synced.status ?? 'null'}）`)
}
