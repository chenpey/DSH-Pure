#!/usr/bin/env node
/**
 * Phase 0 Live DSH Probes (`scripts/phase0-probes.mjs`).
 *
 * Target runtime: DeepSeek Harness `^0.3.0-rc.5`.
 *
 * What is automatable without a model call:
 *  - A live SDK stdio smoke (`scripts/sdk-smoke.mjs`) that boots an isolated
 *    profile, performs JSON-RPC `initialize`, and creates an Agent under the
 *    `dsh-pure` preset. That exercises preset registration/mount, every
 *    `dsh-pure` plugin activation (including DSH ToolDefinition output
 *    contracts), `agent/created`, and main-session policy.
 *
 * What still requires a live DSH session + model call (release gates):
 *  - Probe 1 subagent/descriptor truth table against real subagent spawn/fork
 *    and `.volatile()` + archive/unarchive behaviour.
 *  - Probe 2 cold recovery and restart with no live handle + interrupt()
 *    authority across a real subagent activation.
 *  - Probe 3 command lifecycle logging + tokenMeter/child-session aggregation
 *    through a real session.
 *  - Probe 4 easyagy Host Runner start/wait/cancel/self-heal against the
 *    installed `agy` CLI and real process locks.
 *
 * Exit codes: 0 all probes passed; 1 a live check failed; 2 live DSH not
 * configured; 3 live smoke passed but manual/live-model probes remain.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const PROBES = Object.freeze([
  {
    id: 'probe-1',
    title: 'subagent/descriptor truth table + agent/created tools.restrict + .volatile() + archive non-GC',
    checks: [
      'main session (no subagent/descriptor) allowed',
      'verified user fork independent root allowed',
      'ordinary user fork (isSeeded, no origin) always carries inheritedEventCount > 0',
      'seeded managed subagent with header.origin === "subagent" is never treated as a user fork root',
      'cold-recovered managed subagent retains header.origin === "subagent" (never becomes user_fork_root)',
      'isSeeded without a positive inheritedEventCount is not exempted as a user fork root',
      'descriptor-bearing session with missing storage record fails closed',
      'tools.restrict runs before step 1 reads tool face',
      '.volatile() config edit does not tear down active restriction',
      'archive/unarchiveSession does not GC role records',
    ],
  },
  {
    id: 'probe-2',
    title: 'Cold recovery + plugin restart (no handle) + three-layer hard circuit breaker',
    checks: [
      'cold-recovered subagent preserves persisted counts',
      'after plugin restart (activeHandles empty), threshold trip calls ctx.subagents.interrupt() with ancestor or trusted user authority',
      'child tools/pre-execute synchronously denies all tools once tripped',
      'subsequent cold recovery agent/created fails closed on tripped status',
    ],
  },
  {
    id: 'probe-3',
    title: 'Commands Remote JSON-in-text / pure-audit / @Remote feasibility',
    checks: [
      'pure-config, pure-models, pure-audit all have recordInput=false',
      'command/done log side-effect bounded <=32 KiB and no secrets',
      'pure-audit aggregates via session projections/tool events/child sessions, <=4 KiB target, zero raw prompt/output',
      'detect whether formal @Remote descriptor is available for @local/dsh-pure',
    ],
  },
  {
    id: 'probe-4',
    title: 'easyagy Host Runner pre-reserve starting + self-healing + ownership',
    checks: [
      '--timeout formatted as ${totalTimeoutSec}s (hard cutoff +30s grace)',
      'runId -> runDir persisted as starting before agy_run.py start',
      'starting crash self-heals via runner lock / supervisor identity / final.json / grace expiry',
      'cross-session runId and escaped runDir rejected',
      'terminal/aborted records retained 7 days for idempotent wait/cancel',
    ],
  },
])

export function detectLiveDsh(env = process.env) {
  const dshDir = env.DSH_INSTALL_DIR ?? null
  const nodeBin = env.DSH_NODE_EXECUTABLE ?? null
  const cliEntry = env.DSH_CLI_ENTRY ?? (dshDir ? join(dshDir, 'lib', 'bin.js') : null)
  const cliEntryVisible = Boolean(cliEntry && existsSync(cliEntry))
  return {
    dshInstallDir: dshDir,
    dshNodeExecutable: nodeBin,
    dshCliEntry: cliEntry,
    liveDshReady: Boolean(nodeBin && cliEntry && (cliEntryVisible || env.DSH_CLI_ENTRY)),
    cliEntryVisible,
  }
}

function runSdkSmoke(env) {
  return new Promise(resolveRun => {
    const reportDir = mkdtempSync(join(tmpdir(), 'dsh-pure-smoke-report-'))
    const reportFile = join(reportDir, 'report.json')
    const child = spawn(process.execPath, [join(ROOT, 'scripts', 'sdk-smoke.mjs')], {
      cwd: ROOT,
      env: { ...env, DSH_SMOKE_REPORT: reportFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { if (stdout.length < 8192) stdout += chunk })
    child.stderr.on('data', chunk => { if (stderr.length < 8192) stderr += chunk })
    const settle = result => {
      let details = null
      try { details = JSON.parse(readFileSync(reportFile, 'utf8')) } catch { details = null }
      rmSync(reportDir, { recursive: true, force: true })
      resolveRun({ ...result, details })
    }
    child.on('error', error => settle({ ok: false, code: null, stdout, stderr: `${stderr}\n${String(error)}` }))
    child.on('exit', (code, signal) => settle({
      ok: code === 0,
      code,
      signal,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    }))
  })
}

async function main() {
  const live = detectLiveDsh()
  if (!live.liveDshReady) {
    console.log(JSON.stringify({
      ...live,
      executed: false,
      probes: PROBES.map(probe => ({ ...probe, status: 'not_executed', executed: false })),
      hint: 'Set DSH_INSTALL_DIR + DSH_NODE_EXECUTABLE (or DSH_CLI_ENTRY) inside a DSH ^0.3.0-rc.5 environment.',
    }, null, 2))
    console.error('\nPhase 0 live Host probes NOT executed: no live DSH runtime configured.')
    console.error('Unit/integration contract regression tests run via `npm test`.')
    process.exit(2)
  }

  const smoke = await runSdkSmoke(process.env)
  const probes = PROBES.map(probe => {
    if (probe.id === 'probe-1' && smoke.ok) {
      const details = smoke.details
      return {
        ...probe,
        status: 'partial',
        executed: true,
        verified: {
          sdkInitialize: true,
          presetMountAndAgentCreation: true,
          liveToolSurface: details?.tools ?? null,
          genericSubagentAbsent: Array.isArray(details?.tools) && !details.tools.includes('subagent'),
          descriptorOrphanFailClosed: details?.orphanProbe ?? null,
          seededForkBoundary: details?.forkProbe ?? null,
        },
        pending: [
          'valid managed subagent tools.restrict before first step',
          'cold recovery of a real managed subagent (resume path) preserves header.origin === "subagent"',
          'verified user fork independent root in the real Web UI fork flow',
          '.volatile() config edit retention',
          'archive/unarchive non-GC',
        ],
      }
    }
    if (probe.id === 'probe-3' && smoke.ok && smoke.details?.commandProbe?.ok === true) {
      const commandProbe = smoke.details.commandProbe
      return {
        ...probe,
        status: 'partial',
        executed: true,
        verified: {
          commandNames: commandProbe.names,
          recordInputFalse: commandProbe.recordInputFalse,
          doneTextPersisted: commandProbe.doneTextPersisted,
          maxDoneBytes: commandProbe.maxDoneBytes,
          auditDataBytes: commandProbe.commands?.['pure-audit']?.dataBytes ?? null,
          configSavePersisted: commandProbe.configSave?.persisted === true,
        },
        pending: ['formal @Remote pureService descriptor availability / client transport migration'],
      }
    }
    return {
      ...probe,
      status: 'not_executed',
      executed: false,
      note: 'Requires a live DSH session + model/subagent activation (manual Phase 0 gate; see FULLSTACK_DESIGN.md §5).',
    }
  })

  const passedAll = probes.every(probe => probe.status === 'passed')
  console.log(JSON.stringify({
    ...live,
    executed: true,
    liveSmoke: {
      ok: smoke.ok,
      code: smoke.code,
      signal: smoke.signal,
      stdout: smoke.stdout,
      stderr: smoke.stderr,
      details: smoke.details,
    },
    probes,
    passedAll,
  }, null, 2))

  if (!smoke.ok) {
    console.error('\nPhase 0 live SDK smoke FAILED (see liveSmoke.stderr).')
    process.exit(1)
  }
  if (!passedAll) {
    console.error('\nPhase 0 live SDK smoke passed, but live-model/subagent probes remain manual release gates (exit 3).')
    process.exit(3)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exit(1)
  })
}
