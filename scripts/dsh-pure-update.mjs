#!/usr/bin/env node
/**
 * Short wrapper around `pnpm update @local/dsh-pure` for a DSH profile.
 * Run through `dsh plugin --profile <name> exec dsh-pure-update` (cwd = profile dir).
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const profileDir = process.cwd()
const packageFile = join(profileDir, 'node_modules', '@local', 'dsh-pure', 'package.json')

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
const pnpm = process.env.npm_execpath
if (!pnpm) {
  console.error('dsh-pure-update: 请在 dsh plugin 环境中运行（例如 dsh plugin --profile desktop exec dsh-pure-update）')
  process.exit(1)
}

const result = spawnSync(process.execPath, [pnpm, 'update', '@local/dsh-pure'], {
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
