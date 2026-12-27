#!/usr/bin/env node
/**
 * Isolated SDK smoke test for `@local/easydev`.
 *
 * Boots the shipped DSH SDK profile in a throw-away per-run root under `.test/`
 * and verifies, over the real JSON-RPC stdio protocol:
 *  1. `initialize` succeeds and returns the SDK runtime identity.
 *  2. `session/working-directory/get` creates an Agent under the `easydev`
 *     preset, exercising preset mount, tool registration (including mandatory
 *     DSH ToolDefinition output contracts), `agent/created`, and policy.
 *
 * Manual release gates that require a live model / subagent activation (see
 * SpecDesign.md) remain a human sign-off on top of a real DSH session.
 *
 * Usage:
 *   DSH_INSTALL_DIR=/path/to/dsh DSH_NODE_EXECUTABLE=/path/to/node node scripts/sdk-smoke.mjs
 *   DSH_CLI_ENTRY=/path/to/dsh/lib/bin.js DSH_NODE_EXECUTABLE=... node scripts/sdk-smoke.mjs
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dsh = process.env.DSH_INSTALL_DIR
const node = process.env.DSH_NODE_EXECUTABLE
const cliEntry = process.env.DSH_CLI_ENTRY ?? (dsh ? join(dsh, 'lib', 'bin.js') : null)

if (!node || !cliEntry) {
  console.error('DSH_INSTALL_DIR (+ lib/bin.js) or DSH_CLI_ENTRY and DSH_NODE_EXECUTABLE are required (run from a DSH >=0.3.0-rc.5 environment)')
  process.exit(2)
}
if (!existsSync(cliEntry) && !process.env.DSH_CLI_ENTRY) {
  console.error(`sdk-smoke: DSH CLI entry not found at ${cliEntry}. Inside the packaged app, pass DSH_CLI_ENTRY pointing at app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js and an Electron-as-Node wrapper as DSH_NODE_EXECUTABLE.`)
  process.exit(2)
}

const testRoot = join(root, '.test')
mkdirSync(testRoot, { recursive: true })
const runRoot = mkdtempSync(join(testRoot, 'smoke-easydev-'))
const runId = `smoke-easydev-${randomUUID()}`
const home = join(runRoot, 'home')
const workdir = join(runRoot, 'workspace')

let child = null
try {
  mkdirSync(home, { recursive: true })
  mkdirSync(workdir, { recursive: true })

  const profileDir = join(home, 'profiles', 'sdk-easydev')
  const profileModules = join(profileDir, 'node_modules', '@local')
  mkdirSync(profileModules, { recursive: true })
  const linkPath = join(profileModules, 'easydev')
  if (!existsSync(linkPath)) symlinkSync(root, linkPath, 'dir')

  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-sdk-easydev',
    private: true,
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-sdk-app',
          '@deepseek-ai/dsh-sdk-preset',
          '@local/easydev',
        ],
      },
    },
  }, null, 2) + '\n')
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  const probeOut = join(home, 'tool-surface-probe.json')
  const probePlugin = join(root, 'scripts', 'sdk-tool-surface-probe.mjs')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), [
    '- id: agent-preset-registry',
    '  config:',
    '    default: easydev',
    '    selectedDefault: easydev',
    // A partial role override (only model, provider omitted) must resolve through
    // the root-volatile role schema to a valid provider config. The second role
    // selects the agy provider with its pinned effort/timeout shape.
    '- id: easydev-config',
    '  config:',
    '    roles:',
    '      design:',
    '        model: ""',
    '      review:',
    '        provider: "agy"',
    '        model: ""',
    '        reasoningEffort: inherit',
    '        totalTimeoutSec: 1200',
    '- insert:',
    '    - id: easydev-tool-surface-probe',
    `      name: '${probePlugin.replaceAll("'", "''")}'`,
    '      config:',
    `        outFile: '${probeOut.replaceAll("'", "''")}'`,
    '',
  ].join('\n'))

  child = spawn(node, [cliEntry, '--profile', 'sdk-easydev'], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      DSH_HOME: home,
      // A packaged Desktop build points DSH_NODE_EXECUTABLE at the Electron
      // binary; this makes it behave as Node. Plain Node ignores the variable.
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stderrBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    if (stderrBuf.length < 8192) stderrBuf += chunk
  })

  const pending = new Map()
  let buffer = ''
  let nextId = 1
  let exited = null
  const rejectAll = error => {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }

  child.on('exit', (code, signal) => {
    exited = { code, signal }
    rejectAll(new Error(`sdk-smoke process exited (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim().slice(0, 800)}` : ''}`))
  })
  child.on('error', err => rejectAll(err))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    const lines = buffer.split(/\r?\n/u)
    buffer = lines.pop() ?? ''
    for (const line of lines) handleLine(line)
  })
  child.stdout.on('end', () => {
    if (buffer.trim()) handleLine(buffer)
    buffer = ''
  })

  function handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    if (!msg || typeof msg !== 'object' || msg.id === undefined) return
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.error) entry.reject(new Error(`${entry.method} returned JSON-RPC error: ${JSON.stringify(msg.error)}`))
    else entry.resolve(msg.result)
  }

  function rpc(method, params, timeoutMs = 30_000) {
    if (exited) return Promise.reject(new Error(`sdk-smoke process already exited (code=${exited.code}, signal=${exited.signal})`))
    const id = nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectPromise(new Error(`${method} timed out after ${timeoutMs}ms${stderrBuf ? `: ${stderrBuf.trim().slice(0, 800)}` : ''}`))
      }, timeoutMs)
      timer.unref?.()
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, method })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  const init = await rpc('initialize', {
    cwd: workdir,
    provider: process.env.SMOKE_PROVIDER ?? 'deepseek-official',
    model: process.env.SMOKE_MODEL ?? 'deepseek-flash',
  }, 30_000)
  if (init?.serverInfo?.name !== 'deepseek-harness-sdk-runtime') {
    throw new Error(`initialize returned unexpected serverInfo: ${JSON.stringify(init)}`)
  }
  console.log(`EasyDev smoke initialize ok (${runId})`)

  // Exercises preset mount + all easydev plugin registrations + agent/created
  // + policy. `working-directory/get` creates an Agent without a model turn.
  const wd = await rpc('session/working-directory/get', { sessionId: runId }, 30_000)
  if (!wd || typeof wd.cwd !== 'string' || wd.cwd.length === 0) {
    throw new Error(`session/working-directory/get returned unexpected result: ${JSON.stringify(wd)}`)
  }
  console.log(`EasyDev smoke easydev preset mount + agent creation ok (cwd=${wd.cwd})`)

  // The probe plugin writes the model-facing tool surface after the serial
  // agent/created listeners settle. Verify live zero-generic-subagent isolation.
  let surface = null
  for (let attempt = 0; attempt < 100; attempt++) {
    if (existsSync(probeOut)) {
      try { surface = JSON.parse(readFileSync(probeOut, 'utf8')) } catch { /* retry */ }
      if (surface) break
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  if (!surface) throw new Error('tool-surface probe did not produce a report')
  if (surface.ok !== true) throw new Error(`tool-surface probe failed: ${surface.error ?? 'unknown error'}`)
  if (surface.composedPreset !== 'easydev') {
    throw new Error(`smoke agent composed unexpected preset: ${JSON.stringify(surface.composedPreset)}`)
  }
  const tools = new Set(Array.isArray(surface.tools) ? surface.tools : [])
  for (const required of [
    'delegate_scout', 'delegate_design', 'delegate_dev', 'delegate_review', 'delegate_research',
    'easydev_get_config', 'wait_agent', 'send_message', 'interrupt_agent', 'list_agents',
  ]) {
    if (!tools.has(required)) throw new Error(`live tool surface missing required tool: ${required}`)
  }
  for (const forbidden of ['subagent', 'run_code', 'agy_wait', 'agy_cancel', 'agy_continue']) {
    if (tools.has(forbidden)) throw new Error(`live tool surface exposes forbidden tool: ${forbidden}`)
  }
  if (!surface.orphanProbe || surface.orphanProbe.rejected !== true) {
    throw new Error(`descriptor-bearing orphan subagent was not rejected: ${JSON.stringify(surface.orphanProbe)}`)
  }
  if (!/no role record found|fail-closed/u.test(String(surface.orphanProbe.message))) {
    throw new Error(`orphan subagent failed for an unexpected reason: ${surface.orphanProbe.message}`)
  }
  const forkProbe = surface.forkProbe
  if (!forkProbe || forkProbe.ok !== true) {
    throw new Error(`seeded fork boundary probe failed: ${JSON.stringify(forkProbe)}`)
  }
  if (forkProbe.seededManaged?.rejected !== true) {
    throw new Error(`seeded subagent (origin=subagent) was wrongly treated as a user fork root: ${JSON.stringify(forkProbe.seededManaged)}`)
  }
  if (forkProbe.userFork?.allowed !== true) {
    throw new Error(`ordinary seeded user fork was rejected: ${JSON.stringify(forkProbe.userFork)}`)
  }
  const cmdProbe = surface.commandProbe
  if (!cmdProbe || cmdProbe.ok !== true) {
    throw new Error(`live commands probe failed: ${JSON.stringify(cmdProbe)}`)
  }
  for (const requiredCommand of ['easydev-audit', 'easydev-config', 'easydev-models']) {
    if (!cmdProbe.names?.includes(requiredCommand)) {
      throw new Error(`live command catalog missing ${requiredCommand}: ${JSON.stringify(cmdProbe.names)}`)
    }
  }
  for (const [name, info] of Object.entries(cmdProbe.commands ?? {})) {
    if (info.kind !== 'success' || info.ok !== true || info.schemaVersion !== 1) {
      throw new Error(`live command ${name} returned an unexpected envelope: ${JSON.stringify(info)}`)
    }
    if (info.bytes > 32768) throw new Error(`live command ${name} exceeded 32 KiB cap: ${info.bytes}`)
  }
  if (cmdProbe.recordInputFalse !== true) throw new Error('live command/run events recorded raw input despite recordInput:false')
  if (cmdProbe.doneTextPersisted !== true) throw new Error('live command/done events did not persist result.text')
  if (!cmdProbe.configSave || cmdProbe.configSave.kind !== 'success' || cmdProbe.configSave.ok !== true || cmdProbe.configSave.persisted !== true) {
    throw new Error(`live easydev-config save did not persist through ConfigEditor: ${JSON.stringify(cmdProbe.configSave)}`)
  }
  if (!cmdProbe.configProbe || cmdProbe.configProbe.provider !== 'agy'
    || cmdProbe.configProbe.reviewEffort !== 'inherit'
    || cmdProbe.configProbe.reviewTotalTimeoutSec !== 1200) {
    throw new Error(`agy provider role config was not validated cleanly: ${JSON.stringify(cmdProbe.configProbe)}`)
  }
  if (cmdProbe.maxDoneBytes > 32768) throw new Error(`command/done result exceeded 32 KiB: ${cmdProbe.maxDoneBytes}`)
  const auditBytes = cmdProbe.commands?.['easydev-audit']?.dataBytes
  if (typeof auditBytes !== 'number' || auditBytes > 4096) {
    throw new Error(`easydev-audit data exceeded 4 KiB target: ${auditBytes}`)
  }
  const skillProbe = surface.skillProbe
  if (!skillProbe || skillProbe.ok !== true) {
    throw new Error(`live skills probe failed: ${JSON.stringify(skillProbe)}`)
  }
  for (const requiredSkill of ['easydev', 'easyresearch']) {
    if (!skillProbe.names?.includes(requiredSkill)) {
      throw new Error(`live skill catalog missing bundled skill ${requiredSkill}: ${JSON.stringify(skillProbe.names)}`)
    }
    const loaded = skillProbe.loaded?.[requiredSkill]
    if (!loaded || loaded.found !== true || loaded.provider !== 'easydev-bundled' || loaded.source !== 'bundled' || !(loaded.contentLength > 0)) {
      throw new Error(`live bundled skill ${requiredSkill} failed to load: ${JSON.stringify(loaded)}`)
    }
    if (typeof loaded.resourceBasePath !== 'string' || !loaded.resourceBasePath.endsWith(`/skills/${requiredSkill}`)) {
      throw new Error(`live bundled skill ${requiredSkill} has unexpected resourceBasePath: ${JSON.stringify(loaded)}`)
    }
  }
  console.log(`EasyDev smoke live tool surface ok (${tools.size} tools, no generic subagent; descriptor orphan fail-closed; seeded fork boundary ok)`)
  console.log(`EasyDev smoke live commands ok (recordInput:false, done.text bounded ${cmdProbe.maxDoneBytes}B, audit data ${auditBytes}B, config persisted)`)
  console.log(`EasyDev smoke live bundled skills ok (${skillProbe.names.join(', ')})`)

  if (process.env.DSH_SMOKE_REPORT) {
    writeFileSync(process.env.DSH_SMOKE_REPORT, JSON.stringify({
      ok: true,
      serverInfo: init.serverInfo,
      cwd: wd.cwd,
      composedPreset: surface.composedPreset,
      tools: [...tools].sort(),
      orphanProbe: surface.orphanProbe,
      forkProbe: surface.forkProbe,
      commandProbe: surface.commandProbe,
      skillProbe: surface.skillProbe,
    }, null, 2))
  }

  await rpc('shutdown', {}, 15_000).catch(() => {})
} finally {
  await stopChild(child)
  try { rmSync(runRoot, { recursive: true, force: true }) } catch {}
}

/**
 * Wait for the child to exit after SIGTERM (escalate to SIGKILL after 5s) before
 * removing the temporary HOME/workdir it may still be writing to.
 */
function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
  return new Promise(resolveStop => {
    let done = false
    let killTimer = null
    const finishStop = () => {
      if (done) return
      done = true
      if (killTimer !== null) clearTimeout(killTimer)
      resolveStop()
    }
    proc.once('exit', finishStop)
    try { proc.kill('SIGTERM') } catch { finishStop(); return }
    killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch {}
      setTimeout(finishStop, 500)
    }, 5000)
    killTimer.unref?.()
  })
}
