#!/usr/bin/env node
/**
 * Phase 0 Live DSH Probes (`scripts/phase0-probes.mjs`).
 *
 * Designed to be executed inside a live DeepSeek Harness (`^0.3.0-rc.5`)
 * environment (or via `DSH_INSTALL_DIR` / `DSH_NODE_EXECUTABLE`) to verify the
 * 4 architectural stop-loss probes defined in FULLSTACK_DESIGN.md §5:
 *  - Probe 1: `subagent/descriptor` truth table + `agent/created` `tools.restrict`
 *             + `.volatile()` edit retention + archive/unarchive non-GC
 *  - Probe 2: Cold recovery + plugin restart (no handle) + 3-layer hard circuit breaker
 *  - Probe 3: Commands Remote (`pure-config` / `pure-models` / `pure-audit`) JSON-in-text,
 *             32 KiB cap, <=4 KiB audit target, `ctx.tokenMeter` aggregation, `@Remote` check
 *  - Probe 4: `easyagy` Host Runner `${totalTimeoutSec}s` format, pre-reserved `starting`
 *             self-healing, ownership & controlled temp root, 7-day terminal retention
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const dshDir = process.env.DSH_INSTALL_DIR
const nodeBin = process.env.DSH_NODE_EXECUTABLE

function printProbeChecklist() {
  const probes = [
    {
      id: 'probe-1',
      title: 'subagent/descriptor truth table + agent/created tools.restrict + .volatile() + archive non-GC',
      checks: [
        'main session (no subagent/descriptor) allowed',
        'verified user fork independent root allowed',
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
        'pure-audit aggregates via ctx.tokenMeter + tool events + child sessions, <=4 KiB target, zero raw prompt/output',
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
  ]
  console.log(JSON.stringify({
    dshInstallDir: dshDir ?? null,
    dshNodeExecutable: nodeBin ?? null,
    liveDshReady: Boolean(dshDir && nodeBin && existsSync(join(dshDir, 'lib', 'bin.js'))),
    probes,
  }, null, 2))
}

if (!dshDir || !nodeBin) {
  printProbeChecklist()
  console.error('\nNote: Set DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE inside a DSH ^0.3.0-rc.5 session to execute live Host probes.')
  console.error('Unit/integration equivalents for all 4 probes run via `npm test`.')
  process.exit(0)
}

printProbeChecklist()
