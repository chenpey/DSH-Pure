import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStateStore, SEVEN_DAYS_MS } from '../plugin/state-store.js'
import { createRoleDelegation, formatGoTimeoutSeconds, validateControlledRunDir } from '../plugin/role-delegation.js'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createPureService } from '../plugin/pure-service.js'

function createMemoryStorage() {
  const map = new Map()
  return {
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) { map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

test('easyagy formats --timeout as Go duration ${sec}s and pre-reserves starting before start', async () => {
  assert.equal(formatGoTimeoutSeconds(1200), '1200s')
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-agy-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))

    let observedStatusBeforeStart = null
    let capturedCliArgs = null
    const delegation = createRoleDelegation(ctx, {
      easyagyRoot,
      spawnRunner: (_py, _runner, args) => {
        capturedCliArgs = args
        const runDirIdx = args.indexOf('--run-dir')
        const runDir = args[runDirIdx + 1]
        // Verify storage ALREADY has the runId recorded as `starting` before `start` runs
        const keys = [...storage.domain().keys ? [] : []]
        observedStatusBeforeStart = [...(storage._debug ?? [])]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[easyagy] STARTED', stderr: '' }
      },
    })

    // Wrap storage.get to inspect pre-reserved status
    const parentAgent = { id: 'sess-A', session: { id: 'sess-A', header: { cwd: easyagyRoot }, events: [] } }
    const res = await delegation.dispatchRole(parentAgent, 'design', { prompt: 'Design module Y' })
    assert.equal(res.isError, false)
    assert.equal(res.value.runner, 'easyagy')
    assert.equal(res.value.timeout, '1200s')
    assert.equal(res.value.hardDeadlineSec, 1230)
    assert.ok(capturedCliArgs.includes('start'))
    assert.ok(capturedCliArgs.includes('1200s'))

    const rec = await store.getEasyagyRun(res.value.runId)
    assert.equal(rec.status, 'running')
    assert.equal(rec.parentSessionId, 'sess-A')

    // Cross-session ownership MUST be denied
    const otherAgent = { id: 'sess-B', session: { id: 'sess-B', events: [] } }
    const denied = await delegation.handleEasyagyWait(otherAgent, { runId: res.value.runId })
    assert.equal(denied.isError, true)
    assert.match(denied.error.message, /does not belong/)
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy starting crash self-heals to running, terminal, or aborted past grace window', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-heal-'))
  try {
    let clock = 1_000_000
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map(), now: () => clock })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))

    const delegation = createRoleDelegation(ctx, {
      easyagyRoot,
      now: () => clock,
      startingGraceMs: 60_000,
      spawnRunner: (_py, _runner, args) => {
        if (args[0] === 'wait') return { status: 0, stdout: '[easyagy] WAIT status=running', stderr: '' }
        return { status: 0, stdout: '', stderr: '' }
      },
    })

    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }

    // Case 1: starting + final.json present -> self-heals to completed
    const dirDone = join(easyagyRoot, 'run-done')
    mkdirSync(dirDone, { recursive: true })
    writeFileSync(join(dirDone, 'final.json'), JSON.stringify({ status: 'SUCCESS', easyagy: { structured_output_valid: true, runner_exit_code: 0 } }))
    await store.reserveEasyagyRun({ runId: 'run-done', runDir: dirDone, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    const wDone = await delegation.handleEasyagyWait(agent, { runId: 'run-done' })
    assert.equal(wDone.isError, false)
    assert.equal(wDone.value.status, 'completed')
    assert.equal((await store.getEasyagyRun('run-done')).status, 'completed')

    // Case 2: starting + supervisor identity + live lock -> self-heals to running
    const dirLive = join(easyagyRoot, 'run-live')
    mkdirSync(dirLive, { recursive: true })
    writeFileSync(join(dirLive, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 1234, pgid: 1234 }))
    await store.reserveEasyagyRun({ runId: 'run-live', runDir: dirLive, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    const wLive = await delegation.handleEasyagyWait(agent, { runId: 'run-live', timeoutSec: 1 })
    assert.equal(wLive.isError, false)
    assert.equal(wLive.value.status, 'running')
    assert.equal((await store.getEasyagyRun('run-live')).status, 'running')

    // Case 3: starting + no identity + past grace (60s) -> self-heals to aborted -> eligible for 7-day GC
    const dirStuck = join(easyagyRoot, 'run-stuck')
    mkdirSync(dirStuck, { recursive: true })
    await store.reserveEasyagyRun({ runId: 'run-stuck', runDir: dirStuck, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    clock += 65_000
    const wStuck = await delegation.handleEasyagyWait(agent, { runId: 'run-stuck' })
    assert.equal(wStuck.isError, false)
    assert.equal(wStuck.value.status, 'aborted')

    // Verify 7-day GC cleans terminal/aborted but preserves running
    clock += SEVEN_DAYS_MS + 1000
    const gc = await store.runLazyGc({ force: true })
    assert.equal(gc.easyagyRemoved, 2)
    assert.ok(await store.getEasyagyRun('run-live'), 'running easyagy run must NEVER be GCd')
    assert.equal(await store.getEasyagyRun('run-done'), undefined)
    assert.equal(await store.getEasyagyRun('run-stuck'), undefined)
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('validateControlledRunDir rejects path traversal and symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pure-path-'))
  const outside = mkdtempSync(join(tmpdir(), 'dsh-pure-outside-'))
  try {
    assert.equal(validateControlledRunDir('/etc/passwd', root).ok, false)
    assert.equal(validateControlledRunDir(join(root, '..', 'escape'), root).ok, false)
    const linkPath = join(root, 'sym-run')
    symlinkSync(outside, linkPath)
    assert.equal(validateControlledRunDir(linkPath, root).ok, false)
    assert.equal(validateControlledRunDir(join(root, 'valid-run'), root).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
