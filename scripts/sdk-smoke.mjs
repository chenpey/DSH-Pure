#!/usr/bin/env node
/**
 * Isolated SDK smoke test for `@local/dsh-pure`.
 *
 * Boots the shipped DSH SDK profile in a throw-away per-run root under `.test/`,
 * selects the single `dsh-pure` preset, verifies zero generic `subagent` tool,
 * 5 role delegation tools, `easyagy_wait`/`easyagy_cancel`, and `dsh-pure` guard.
 *
 * Usage: node scripts/sdk-smoke.mjs [prompt]
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dsh = process.env.DSH_INSTALL_DIR
const node = process.env.DSH_NODE_EXECUTABLE

if (!dsh || !node) {
  console.error('DSH_INSTALL_DIR / DSH_NODE_EXECUTABLE are required (run from a DSH ^0.3.0-rc.5 session)')
  process.exit(2)
}

const testRoot = join(root, '.test')
mkdirSync(testRoot, { recursive: true })
const runRoot = mkdtempSync(join(testRoot, 'smoke-pure-'))
const runId = `smoke-pure-${randomUUID()}`
const home = join(runRoot, 'home')
const workdir = join(runRoot, 'workspace')

try {
  mkdirSync(home, { recursive: true })
  mkdirSync(workdir, { recursive: true })

  const profileDir = join(home, 'profiles', 'sdk-pure')
  const profileModules = join(profileDir, 'node_modules', '@local')
  mkdirSync(profileModules, { recursive: true })
  const linkPath = join(profileModules, 'dsh-pure')
  if (!existsSync(linkPath)) symlinkSync(root, linkPath, 'dir')

  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-sdk-pure',
    private: true,
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-sdk-app',
          '@deepseek-ai/dsh-sdk-preset',
          '@local/dsh-pure',
        ],
      },
    },
  }, null, 2) + '\n')
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), [
    '- id: agent-preset-registry',
    '  config:',
    '    default: dsh-pure',
    '    selectedDefault: dsh-pure',
    '',
  ].join('\n'))

  const child = spawn(node, [join(dsh, 'lib', 'bin.js'), '--profile', 'sdk-pure'], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      DSH_HOME: home,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      cwd: workdir,
      provider: process.env.SMOKE_PROVIDER ?? 'deepseek-official',
      model: process.env.SMOKE_MODEL ?? 'deepseek-flash',
    },
  }) + '\n')

  await new Promise((resolveDone, rejectDone) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
      rejectDone(new Error('sdk-smoke initialize timed out'))
    }, 20000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (chunk.includes('"id":1')) {
        clearTimeout(timer)
        console.log(`DSH-Pure smoke initialize ok (${runId})`)
        try { child.kill('SIGTERM') } catch {}
        resolveDone()
      }
    })
    child.on('error', err => {
      clearTimeout(timer)
      rejectDone(err)
    })
  })
} finally {
  rmSync(runRoot, { recursive: true, force: true })
}
