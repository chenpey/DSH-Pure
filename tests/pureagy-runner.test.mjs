import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStateStore, SEVEN_DAYS_MS } from '../plugin/state-store.js'
import {
  createRoleDelegation,
  formatGoTimeoutSeconds,
  isValidStructuredSuccess,
  mapFinalStatusToRunStatus,
  validateControlledRunDir,
} from '../plugin/role-delegation.js'
import { apply as applyConfig, DEFAULT_CONFIG, normalizePureConfig } from '../plugin/config.js'
import { createPureService } from '../plugin/pure-service.js'
import { createPureagyRunner } from '../plugin/lib/pureagy-runner.js'

function createMemoryStorage({ failOnSet = false } = {}) {
  const map = new Map()
  return {
    map,
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) {
      if (failOnSet) throw new Error('storage write failed')
      map.set(k, v)
    },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

test('pureagy formats --timeout as Go duration ${sec}s and pre-reserves starting strictly before start', async () => {
  assert.equal(formatGoTimeoutSeconds(1200), '1200s')
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-agy-'))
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
      pureagyRoot,
      spawnRunner: (_py, _runner, args) => {
        capturedCliArgs = args
        const runDirIdx = args.indexOf('--run-dir')
        const runDir = args[runDirIdx + 1]
        const reservedEntries = [...storage.map.entries()].filter(([k]) => k.startsWith('pureagy-'))
        assert.equal(reservedEntries.length, 1, 'runId must already be persisted before start spawns')
        observedStatusBeforeStart = reservedEntries[0][1].status
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      },
    })

    const parentAgent = { id: 'sess-A', session: { id: 'sess-A', header: { cwd: pureagyRoot }, events: [] } }
    const res = await delegation.dispatchRole(parentAgent, 'design', { prompt: 'Design module Y' })
    assert.equal(res.isError, false)
    assert.equal(observedStatusBeforeStart, 'starting', 'must be pre-reserved as starting before start runs')
    assert.equal(res.value.runner, 'pureagy')
    assert.equal(res.value.timeout, '1200s')
    assert.equal(res.value.hardDeadlineSec, 1230)
    // Default design profile has no model slug configured.
    assert.equal(res.value.model, null)
    assert.equal(res.value.nextRequiredStep, 'delegate_review(stage:"design")')
    assert.ok(capturedCliArgs.includes('start'))
    assert.ok(capturedCliArgs.includes('1200s'))

    const rec = await store.getPureagyRun(res.value.runId)
    assert.equal(rec.status, 'running')
    assert.equal(rec.parentSessionId, 'sess-A')
    assert.equal(rec.runner, 'pureagy', 'run record must persist the runner for audit attribution')
    assert.equal(rec.model, null, 'run record must persist the model for audit attribution')

    // Cross-session ownership MUST be denied
    const otherAgent = { id: 'sess-B', session: { id: 'sess-B', events: [] } }
    const denied = await delegation.handlePureagyWait(otherAgent, { runId: res.value.runId })
    assert.equal(denied.isError, true)
    assert.match(denied.error.message, /does not belong/)

    // Escaping cwd MUST be rejected
    const badCwd = await delegation.dispatchRole(parentAgent, 'design', { prompt: 'Design', cwd: '/etc' })
    assert.equal(badCwd.isError, true)
    assert.equal(badCwd.error.info.code, 'INVALID_CWD')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy runner bounds long runId and storage error text in ownership and dispatch errors', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-bounded-ids-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => ({ status: 0, stdout: '[pureagy] STARTED', stderr: '' }),
    })
    const agent = { id: 'sess-bounded', session: { id: 'sess-bounded', header: { cwd: pureagyRoot }, events: [] } }
    const longRunId = `agy-missing-${'x'.repeat(4096)}`

    const missing = await delegation.handlePureagyWait(agent, { runId: longRunId })
    assert.equal(missing.isError, true)
    assert.equal(missing.error.info.code, 'RUN_NOT_FOUND')
    assert.ok(missing.error.message.length < 1024, `RUN_NOT_FOUND message must be bounded (got ${missing.error.message.length})`)

    const dir = join(pureagyRoot, 'run-owned-by-other')
    mkdirSync(dir, { recursive: true })
    const otherAgent = { id: 'sess-other', session: { id: 'sess-other', header: { cwd: pureagyRoot }, events: [] } }
    const wrongRunId = `${longRunId}-other`
    await store.reservePureagyRun({ runId: wrongRunId, runDir: dir, parentSessionId: 'sess-bounded', role: 'design', mode: 'design' })
    const denied = await delegation.handlePureagyWait(otherAgent, { runId: wrongRunId })
    assert.equal(denied.isError, true)
    assert.equal(denied.error.info.code, 'OWNERSHIP_DENIED')
    assert.ok(denied.error.message.length < 1024, `OWNERSHIP_DENIED message must be bounded (got ${denied.error.message.length})`)

    const longMessage = `STORAGE_BOOM ${'e'.repeat(4096)}`
    storage.set = async () => { throw new Error(longMessage) }
    const reserveFailed = await delegation.dispatchRole(agent, 'design', { prompt: 'Design module' })
    assert.equal(reserveFailed.isError, true)
    assert.equal(reserveFailed.error.info.code, 'STORAGE_ERROR')
    assert.ok(reserveFailed.error.message.length < 1024, `STORAGE_ERROR message must be bounded (got ${reserveFailed.error.message.length})`)
    assert.ok(reserveFailed.error.message.includes('STORAGE_BOOM'))
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy delegate_review stage routes designReview/review/standaloneReview models separately without --effort', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-review-stages-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    const config = normalizePureConfig({
      roles: {
        designReview: { runner: 'pureagy', model: 'review-a-high', totalTimeoutSec: 900 },
        review: { runner: 'pureagy', model: 'review-b-low', totalTimeoutSec: 600 },
        standaloneReview: { runner: 'pureagy', model: 'review-c-high', totalTimeoutSec: 1200 },
      },
    })
    applyConfig(ctx, config)
    services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
    services.set('pureService', createPureService(ctx))
    const spawned = []
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: (_py, _runner, args) => {
        spawned.push(args)
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[pureagy] STARTED', stderr: '' }
      },
    })
    const agent = { id: 'sess-R', session: { id: 'sess-R', header: { cwd: pureagyRoot }, events: [] } }

    const designReview = await delegation.dispatchRole(agent, 'review', { prompt: 'Review design', stage: 'design' })
    assert.equal(designReview.isError, false)
    assert.equal(designReview.value.role, 'designReview')
    assert.equal(designReview.value.runner, 'pureagy')
    assert.equal(designReview.value.model, 'review-a-high')
    // A review run closes the pairing loop, so it never asks for another review.
    assert.equal(Object.hasOwn(designReview.value, 'nextRequiredStep'), false)
    assert.ok(designReview.value.runId.startsWith('agy-review-'))
    assert.equal(spawned[0][spawned[0].indexOf('--mode') + 1], 'review')
    assert.equal(spawned[0][spawned[0].indexOf('--model') + 1], 'review-a-high')
    const designRec = await services.get('pureStateStore').getPureagyRun(designReview.value.runId)
    assert.equal(designRec.role, 'designReview')
    assert.equal(designRec.runner, 'pureagy')
    assert.equal(designRec.model, 'review-a-high')

    const devReview = await delegation.dispatchRole(agent, 'review', { prompt: 'Review code', stage: 'dev' })
    assert.equal(devReview.isError, false)
    assert.equal(devReview.value.role, 'review')
    assert.equal(spawned[1][spawned[1].indexOf('--model') + 1], 'review-b-low')

    // Omitting the stage is a standalone review.
    const standaloneReview = await delegation.dispatchRole(agent, 'review', { prompt: 'Standalone review' })
    assert.equal(standaloneReview.isError, false)
    assert.equal(standaloneReview.value.role, 'standaloneReview')
    assert.equal(spawned[2][spawned[2].indexOf('--mode') + 1], 'review')
    assert.equal(spawned[2][spawned[2].indexOf('--model') + 1], 'review-c-high')
    const standaloneRec = await services.get('pureStateStore').getPureagyRun(standaloneReview.value.runId)
    assert.equal(standaloneRec.role, 'standaloneReview')

    // pureagy couples model and effort: the slug suffix is forwarded verbatim and
    // `--effort` is never passed.
    for (const args of spawned) {
      assert.equal(args.includes('--effort'), false, `pureagy args must not carry --effort: ${args.join(' ')}`)
    }
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy does not spawn runner when storage pre-reservation fails', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-fail-reserve-'))
  try {
    const storage = createMemoryStorage({ failOnSet: true })
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
    services.set('pureService', createPureService(ctx))

    let spawned = false
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => {
        spawned = true
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    const parentAgent = { id: 'sess-A', session: { id: 'sess-A', header: { cwd: pureagyRoot }, events: [] } }
    const res = await delegation.dispatchRole(parentAgent, 'design', { prompt: 'Design module' })
    assert.equal(res.isError, true)
    assert.equal(spawned, false, 'spawnRunner must not be called if pre-reservation fails')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy starting grace window wait does not fail, and cancel respects non-zero runner exit', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-grace-'))
  try {
    let clock = 1_000_000
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map(), now: () => clock })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))

    let waitCalled = false
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      now: () => clock,
      startingGraceMs: 60_000,
      spawnRunner: (_py, _runner, args) => {
        if (args[0] === 'wait') {
          waitCalled = true
          return { status: 2, stdout: '', stderr: 'EXIT_USAGE: missing supervisor identity' }
        }
        if (args[0] === 'cancel') {
          return { status: 1, stdout: '', stderr: 'cancel timed out' }
        }
        return { status: 0, stdout: '', stderr: '' }
      },
    })

    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }

    // Within 60s grace window, no supervisor identity yet -> returns starting, does NOT invoke wait or mark failed
    const dirStarting = join(pureagyRoot, 'run-starting')
    mkdirSync(dirStarting, { recursive: true })
    await store.reservePureagyRun({ runId: 'run-starting', runDir: dirStarting, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    const wStarting = await delegation.handlePureagyWait(agent, { runId: 'run-starting' })
    assert.equal(wStarting.isError, false)
    assert.equal(wStarting.value.status, 'starting')
    assert.equal(wStarting.value.terminal, false)
    assert.equal(waitCalled, false)
    assert.equal((await store.getPureagyRun('run-starting')).status, 'starting')

    // Cancel failure without final.json MUST return tool error and NOT mark canceled
    const dirRunning = join(pureagyRoot, 'run-running')
    mkdirSync(dirRunning, { recursive: true })
    writeFileSync(join(dirRunning, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
    await store.reservePureagyRun({ runId: 'run-running', runDir: dirRunning, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updatePureagyRun('run-running', { status: 'running' })
    const cFail = await delegation.handlePureagyCancel(agent, { runId: 'run-running' })
    assert.equal(cFail.isError, true)
    assert.equal(cFail.error.info.code, 'PUREAGY_CANCEL_FAILED')
    assert.equal((await store.getPureagyRun('run-running')).status, 'running')

    // Null parentSessionId record MUST fail closed (deny ownership)
    const dirNullParent = join(pureagyRoot, 'run-null-parent')
    mkdirSync(dirNullParent, { recursive: true })
    await store.reservePureagyRun({ runId: 'run-null-parent', runDir: dirNullParent, parentSessionId: null, role: 'design', mode: 'design' })
    const deniedNull = await delegation.handlePureagyWait(agent, { runId: 'run-null-parent' })
    assert.equal(deniedNull.isError, true)
    assert.equal(deniedNull.error.info.code, 'OWNERSHIP_DENIED')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy starting crash self-heals to running, terminal, or aborted past grace window', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-heal-'))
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
      pureagyRoot,
      now: () => clock,
      startingGraceMs: 60_000,
      spawnRunner: (_py, _runner, args) => {
        if (args[0] === 'wait') return { status: 0, stdout: '[pureagy] WAIT status=running', stderr: '' }
        return { status: 0, stdout: '', stderr: '' }
      },
    })

    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }

    // Case 1: starting + final.json present -> self-heals to completed
    const dirDone = join(pureagyRoot, 'run-done')
    mkdirSync(dirDone, { recursive: true })
    writeFileSync(join(dirDone, 'final.json'), JSON.stringify({ status: 'SUCCESS', pureagy: { structured_output_valid: true, runner_exit_code: 0 } }))
    await store.reservePureagyRun({ runId: 'run-done', runDir: dirDone, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    const wDone = await delegation.handlePureagyWait(agent, { runId: 'run-done' })
    assert.equal(wDone.isError, false)
    assert.equal(wDone.value.status, 'completed')
    assert.equal((await store.getPureagyRun('run-done')).status, 'completed')

    // Case 2: starting + supervisor identity + live lock -> self-heals to running
    const dirLive = join(pureagyRoot, 'run-live')
    mkdirSync(dirLive, { recursive: true })
    writeFileSync(join(dirLive, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 1234, pgid: 1234 }))
    await store.reservePureagyRun({ runId: 'run-live', runDir: dirLive, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    const wLive = await delegation.handlePureagyWait(agent, { runId: 'run-live', timeoutSec: 1 })
    assert.equal(wLive.isError, false)
    assert.equal(wLive.value.status, 'running')
    assert.equal((await store.getPureagyRun('run-live')).status, 'running')

    // Case 3: starting + no identity + past grace (60s) -> self-heals to aborted -> eligible for 7-day GC
    const dirStuck = join(pureagyRoot, 'run-stuck')
    mkdirSync(dirStuck, { recursive: true })
    await store.reservePureagyRun({ runId: 'run-stuck', runDir: dirStuck, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    clock += 65_000
    const wStuck = await delegation.handlePureagyWait(agent, { runId: 'run-stuck' })
    assert.equal(wStuck.isError, false)
    assert.equal(wStuck.value.status, 'aborted')

    // Verify 7-day GC cleans terminal/aborted but preserves running
    clock += SEVEN_DAYS_MS + 1000
    const gc = await store.runLazyGc({ force: true })
    assert.equal(gc.pureagyRemoved, 2)
    assert.ok(await store.getPureagyRun('run-live'), 'running pureagy run must NEVER be GCd')
    assert.equal(await store.getPureagyRun('run-done'), undefined)
    assert.equal(await store.getPureagyRun('run-stuck'), undefined)
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('mapFinalStatusToRunStatus rejects invalid structured output even when status is SUCCESS', () => {
  assert.equal(
    mapFinalStatusToRunStatus({ status: 'SUCCESS', pureagy: { structured_output_valid: true, runner_exit_code: 0 } }),
    'completed',
  )
  assert.equal(
    mapFinalStatusToRunStatus({ status: 'SUCCESS', pureagy: { structured_output_valid: false, runner_exit_code: 3 } }),
    'failed',
  )
  // The shared predicate behind run status and out-of-spec counting.
  assert.equal(isValidStructuredSuccess({ status: 'SUCCESS', pureagy: { structured_output_valid: true, runner_exit_code: 0 } }), true)
  assert.equal(isValidStructuredSuccess({ status: 'SUCCESS', pureagy: { structured_output_valid: true, runner_exit_code: 1 } }), false)
  assert.equal(isValidStructuredSuccess({ status: 'SUCCESS', pureagy: { structured_output_valid: false, runner_exit_code: 0 } }), false)
  assert.equal(isValidStructuredSuccess({ status: 'FAILED', pureagy: { structured_output_valid: true, runner_exit_code: 0 } }), false)
  assert.equal(isValidStructuredSuccess({ status: 'SUCCESS' }), false)
  assert.equal(isValidStructuredSuccess(null), false)
})

test('validateControlledRunDir handles macOS symlinked TMPDIR and rejects traversal and dangling symlinks', () => {
  const realBase = mkdtempSync(join(tmpdir(), 'dsh-pure-path-'))
  const outside = mkdtempSync(join(tmpdir(), 'dsh-pure-outside-'))
  try {
    const realRoot = join(realBase, 'real-root')
    const symlinkRoot = join(realBase, 'link-root')
    mkdirSync(realRoot, { recursive: true })
    symlinkSync(realRoot, symlinkRoot)

    // macOS /var -> /private/var equivalent: symlinked root + non-existent runDir must succeed
    assert.equal(validateControlledRunDir(join(symlinkRoot, 'valid-run'), symlinkRoot).ok, true)
    assert.equal(validateControlledRunDir('/etc/passwd', realRoot).ok, false)
    assert.equal(validateControlledRunDir(join(realRoot, '..', 'escape'), realRoot).ok, false)

    const linkPath = join(realRoot, 'sym-run')
    symlinkSync(outside, linkPath)
    assert.equal(validateControlledRunDir(linkPath, realRoot).ok, false)

    const danglingPath = join(realRoot, 'dangling-run')
    symlinkSync(join(outside, 'does-not-exist'), danglingPath)
    assert.equal(validateControlledRunDir(danglingPath, realRoot).ok, false)
  } finally {
    rmSync(realBase, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})


test('pureagy wait probe error (abort/timeout) keeps running status', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-wait-err-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => ({ status: null, stdout: '', stderr: 'aborted', error: new Error('Runner aborted by signal') }),
    })
    const dir = join(pureagyRoot, 'run-running')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
    await store.reservePureagyRun({ runId: 'run-running', runDir: dir, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updatePureagyRun('run-running', { status: 'running' })
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handlePureagyWait(agent, { runId: 'run-running' })
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'PUREAGY_WAIT_ERROR')
    // The detached run is still alive: the message must steer the caller back to
    // the SAME runId instead of letting it start a duplicate run.
    assert.ok(res.error.message.startsWith('pureagy wait did not complete: '), 'original message prefix must stay intact')
    assert.match(res.error.message, /same runId run-running/)
    assert.match(res.error.message, /do not start a new run/)
    assert.equal((await store.getPureagyRun('run-running')).status, 'running')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy start timeout with supervisor identity keeps starting (not aborted)', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-start-err-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: (_py, _runner, args) => {
        const idx = args.indexOf('--run-dir')
        const dir = args[idx + 1]
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 1, pgid: 1 }))
        return { status: null, stdout: '', stderr: '', error: new Error('Runner timed out after 30000ms') }
      },
    })
    const agent = { id: 'sess-A', session: { id: 'sess-A', header: { cwd: pureagyRoot }, events: [] } }
    const res = await delegation.dispatchRole(agent, 'design', { prompt: 'Design module' })
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'PUREAGY_START_FAILED')
    const records = await store.listPureagyRunsByParent('sess-A')
    assert.equal(records.length, 1)
    assert.equal(records[0].status, 'starting')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy cancel on aborted record with live supervisor identity invokes runner cancel', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-cancel-aborted-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const calls = []
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: (_py, _runner, args) => { calls.push(args); return { status: 0, stdout: '[pureagy] CANCELED', stderr: '' } },
    })
    const dir = join(pureagyRoot, 'run-aborted')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
    await store.reservePureagyRun({ runId: 'run-aborted', runDir: dir, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updatePureagyRun('run-aborted', { status: 'aborted' })
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handlePureagyCancel(agent, { runId: 'run-aborted' })
    assert.equal(res.isError, false)
    assert.equal(res.value.canceled, true)
    assert.equal(res.value.status, 'canceled')
    assert.ok(calls.some(args => args[0] === 'cancel'), 'runner cancel must be invoked for aborted record with live identity')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy starting grace window keeps starting when heal probe returns EXIT_USAGE(2)', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-probe-2-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map(), now: () => 1_000_000 })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      now: () => 1_000_000,
      startingGraceMs: 60_000,
      spawnRunner: () => ({ status: 2, stdout: '', stderr: 'EXIT_USAGE: unreadable identity' }),
    })
    const dir = join(pureagyRoot, 'run-half-written')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.pureagy-supervisor.json'), '{half')
    await store.reservePureagyRun({ runId: 'run-half-written', runDir: dir, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handlePureagyWait(agent, { runId: 'run-half-written' })
    assert.equal(res.isError, false)
    assert.equal(res.value.status, 'starting')
    assert.equal((await store.getPureagyRun('run-half-written')).status, 'starting')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy_wait strips duplicated response and exposes final_file for valid structured output', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-compact-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, { pureagyRoot })

    const runDir = join(pureagyRoot, 'run-compact')
    mkdirSync(runDir, { recursive: true })
    const finalPath = join(runDir, 'final.json')
    writeFileSync(finalPath, JSON.stringify({
      status: 'SUCCESS',
      response: 'D'.repeat(200_000),
      structured_output: { verdict: 'approve', findings: [] },
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
    }))
    await store.reservePureagyRun({ runId: 'run-compact', runDir, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updatePureagyRun('run-compact', { status: 'completed' })

    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handlePureagyWait(agent, { runId: 'run-compact' })
    assert.equal(res.isError, false)
    assert.equal(Object.hasOwn(res.value.result, 'response'), false, 'duplicated response must be stripped')
    assert.deepEqual(res.value.result.structured_output, { verdict: 'approve', findings: [] })
    assert.equal(res.value.result.final_file, finalPath)
    assert.equal(res.value.model, null, 'a run reserved without a model slug reports null')
    assert.equal(Object.hasOwn(res.value, 'nextRequiredStep'), false, 'review runs never ask for another review')
    assert.ok(Buffer.byteLength(JSON.stringify(res.value), 'utf8') < 32768, 'wait payload must stay bounded')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy_wait reports the dispatched model and the design pairing reminder on both final.json paths', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-wait-model-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))

    const finalPayload = JSON.stringify({
      status: 'SUCCESS',
      structured_output: { verdict: 'approve', findings: [] },
      pureagy: { structured_output_valid: true, runner_exit_code: 0 },
    })
    // The wait probe itself completes a still-running design run on disk.
    let liveRunDir = null
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => {
        writeFileSync(join(liveRunDir, 'final.json'), finalPayload)
        return { status: 0, stdout: '[pureagy] WAIT status=completed', stderr: '' }
      },
    })
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }

    // Path A: the record is already terminal, so final.json is read directly.
    const doneDir = join(pureagyRoot, 'run-design-done')
    mkdirSync(doneDir, { recursive: true })
    writeFileSync(join(doneDir, 'final.json'), finalPayload)
    await store.reservePureagyRun({ runId: 'run-design-done', runDir: doneDir, parentSessionId: 'sess-1', role: 'design', model: 'design-x-high' })
    await store.updatePureagyRun('run-design-done', { status: 'completed' })
    const done = await delegation.handlePureagyWait(agent, { runId: 'run-design-done' })
    assert.equal(done.isError, false)
    assert.equal(done.value.terminal, true)
    assert.equal(done.value.model, 'design-x-high')
    assert.equal(done.value.nextRequiredStep, 'delegate_review(stage:"design")')

    // Path B: the wait probe finishes the run and final.json appears afterwards.
    liveRunDir = join(pureagyRoot, 'run-design-live')
    mkdirSync(liveRunDir, { recursive: true })
    writeFileSync(join(liveRunDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 42, pgid: 42 }))
    await store.reservePureagyRun({ runId: 'run-design-live', runDir: liveRunDir, parentSessionId: 'sess-1', role: 'design', model: 'design-y-high' })
    await store.updatePureagyRun('run-design-live', { status: 'running' })
    const live = await delegation.handlePureagyWait(agent, { runId: 'run-design-live' })
    assert.equal(live.isError, false)
    assert.equal(live.value.status, 'completed')
    assert.equal(live.value.model, 'design-y-high')
    assert.equal(live.value.nextRequiredStep, 'delegate_review(stage:"design")')

    // Only a completed design run asks for a review; see the dedicated
    // non-completed terminal test below for failed/canceled/aborted/timed_out.

    // A review run reports its model but never asks for a further review.
    const reviewDir = join(pureagyRoot, 'run-review-done')
    mkdirSync(reviewDir, { recursive: true })
    writeFileSync(join(reviewDir, 'final.json'), finalPayload)
    await store.reservePureagyRun({ runId: 'run-review-done', runDir: reviewDir, parentSessionId: 'sess-1', role: 'review', model: 'review-b-low' })
    await store.updatePureagyRun('run-review-done', { status: 'completed' })
    const review = await delegation.handlePureagyWait(agent, { runId: 'run-review-done' })
    assert.equal(review.isError, false)
    assert.equal(review.value.model, 'review-b-low')
    assert.equal(Object.hasOwn(review.value, 'nextRequiredStep'), false)
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy_wait omits the design pairing reminder for non-completed terminal runs', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-wait-noncomplete-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }

    // Path A: the record is already terminal, so final.json is read directly.
    const failedDir = join(pureagyRoot, 'run-design-failed')
    mkdirSync(failedDir, { recursive: true })
    writeFileSync(join(failedDir, 'final.json'), JSON.stringify({ status: 'FAILED', error: 'runner crashed' }))
    await store.reservePureagyRun({ runId: 'run-design-failed', runDir: failedDir, parentSessionId: 'sess-1', role: 'design', model: 'design-z-high' })
    await store.updatePureagyRun('run-design-failed', { status: 'failed' })
    const direct = createRoleDelegation(ctx, { pureagyRoot })
    const failed = await direct.handlePureagyWait(agent, { runId: 'run-design-failed' })
    assert.equal(failed.isError, false)
    assert.equal(failed.value.terminal, true)
    assert.equal(failed.value.status, 'failed')
    assert.equal(failed.value.model, 'design-z-high')
    assert.equal(Object.hasOwn(failed.value, 'nextRequiredStep'), false, 'a failed design run has no design to review')

    // An aborted design run (startup failure / rollback) likewise asks for nothing.
    const abortedDir = join(pureagyRoot, 'run-design-aborted')
    mkdirSync(abortedDir, { recursive: true })
    await store.reservePureagyRun({ runId: 'run-design-aborted', runDir: abortedDir, parentSessionId: 'sess-1', role: 'design', model: 'design-a-high' })
    await store.updatePureagyRun('run-design-aborted', { status: 'aborted' })
    const aborted = await direct.handlePureagyWait(agent, { runId: 'run-design-aborted' })
    assert.equal(aborted.isError, false)
    assert.equal(aborted.value.status, 'aborted')
    assert.equal(Object.hasOwn(aborted.value, 'nextRequiredStep'), false, 'an aborted design run has no design to review')

    // Path B: the wait probe surfaces a canceled design run.
    let probeRunDir = null
    const probeDelegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => {
        writeFileSync(join(probeRunDir, 'final.json'), JSON.stringify({ status: 'CANCELED' }))
        return { status: 0, stdout: '[pureagy] WAIT status=canceled', stderr: '' }
      },
    })
    probeRunDir = join(pureagyRoot, 'run-design-canceled')
    mkdirSync(probeRunDir, { recursive: true })
    writeFileSync(join(probeRunDir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 7, pgid: 7 }))
    await store.reservePureagyRun({ runId: 'run-design-canceled', runDir: probeRunDir, parentSessionId: 'sess-1', role: 'design', model: 'design-w-high' })
    await store.updatePureagyRun('run-design-canceled', { status: 'running' })
    const canceled = await probeDelegation.handlePureagyWait(agent, { runId: 'run-design-canceled' })
    assert.equal(canceled.isError, false)
    assert.equal(canceled.value.status, 'canceled')
    assert.equal(canceled.value.model, 'design-w-high')
    assert.equal(Object.hasOwn(canceled.value, 'nextRequiredStep'), false, 'a canceled design run has no design to review')
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy runner bounds long host error messages in tool results', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-long-err-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const longMessage = `HOST_ERR_PREFIX spawn failed: ${'/very/long/path/segment'.repeat(1500)}`
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => ({ status: null, stdout: '', stderr: '', error: new Error(longMessage) }),
    })
    const agent = { id: 'sess-long-err', session: { id: 'sess-long-err', header: { cwd: pureagyRoot }, events: [] } }

    const dir = join(pureagyRoot, 'run-long-err')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.pureagy-supervisor.json'), JSON.stringify({ runner_pid: 321, pgid: 321 }))
    await store.reservePureagyRun({ runId: 'run-long-err', runDir: dir, parentSessionId: 'sess-long-err', role: 'review', mode: 'review' })
    await store.updatePureagyRun('run-long-err', { status: 'running' })
    const waited = await delegation.handlePureagyWait(agent, { runId: 'run-long-err' })
    assert.equal(waited.isError, true)
    assert.equal(waited.error.info.code, 'PUREAGY_WAIT_ERROR')
    assert.ok(waited.content[0].text.length < 8192, `wait result must stay below pruner threshold (got ${waited.content[0].text.length})`)
    assert.ok(waited.error.message.startsWith('pureagy wait did not complete: HOST_ERR_PREFIX spawn failed: '))
    assert.ok(waited.error.message.includes(longMessage.slice(0, 200)), 'message prefix must survive truncation')

    const started = await delegation.dispatchRole(agent, 'design', { prompt: 'Design module' })
    assert.equal(started.isError, true)
    assert.equal(started.error.info.code, 'PUREAGY_START_FAILED')
    assert.ok(started.content[0].text.length < 8192, `start result must stay below pruner threshold (got ${started.content[0].text.length})`)
    assert.ok(started.error.message.includes('HOST_ERR_PREFIX spawn failed: '))

    const originalGet = store.getPureagyRun.bind(store)
    store.getPureagyRun = async () => { throw new Error(longMessage) }
    try {
      const storageErr = await delegation.handlePureagyWait(agent, { runId: 'run-long-err' })
      assert.equal(storageErr.isError, true)
      assert.equal(storageErr.error.info.code, 'STORAGE_ERROR')
      assert.ok(storageErr.content[0].text.length < 8192)
      assert.ok(storageErr.error.message.startsWith('Storage unavailable: HOST_ERR_PREFIX spawn failed: '))
    } finally {
      store.getPureagyRun = originalGet
    }
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})

test('pureagy runner bounds oversized role and tampered stored runId in error messages', async () => {
  const pureagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-bounded-runner-fields-'))
  try {
    const makeToolError = (message, code) => ({
      isError: true,
      content: [{ type: 'text', text: `Error: ${message}` }],
      error: { message, info: { code } },
    })
    const runner = createPureagyRunner({
      ctx: {},
      getStore: () => ({}),
      pureagyRoot,
      makeToolError,
      makeJsonToolResult: value => ({ isError: false, value }),
      reviewRoles: new Set(),
    })
    const invalidRole = await runner.dispatchPureagy({ id: 'p' }, 'r'.repeat(8192), {}, { prompt: 'hi' })
    assert.equal(invalidRole.error.info.code, 'INVALID_ROLE')
    assert.ok(invalidRole.error.message.length < 256, `INVALID_ROLE message must be bounded (got ${invalidRole.error.message.length})`)

    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      pureagyRoot,
      spawnRunner: () => ({ status: null, stdout: '', stderr: '', error: new Error('probe failed') }),
    })
    const runDir = join(pureagyRoot, 'run-tampered-id')
    mkdirSync(runDir, { recursive: true })
    await store.reservePureagyRun({ runId: 'real-run-id', runDir, parentSessionId: 'sess-tampered', role: 'design', mode: 'design' })
    await store.updatePureagyRun('real-run-id', { status: 'running' })
    const tamperedRunId = `tampered-${'z'.repeat(8192)}`
    const originalGet = store.getPureagyRun.bind(store)
    store.getPureagyRun = async id => ({ ...(await originalGet(id)), runId: tamperedRunId })

    const agent = { id: 'sess-tampered', session: { id: 'sess-tampered', events: [] } }
    const waited = await delegation.handlePureagyWait(agent, { runId: 'real-run-id' })
    assert.equal(waited.isError, true)
    assert.equal(waited.error.info.code, 'PUREAGY_WAIT_ERROR')
    assert.ok(waited.error.message.length < 1024, `tampered runId interpolation must be bounded (got ${waited.error.message.length})`)
    assert.ok(waited.error.message.includes(tamperedRunId.slice(0, 256)))
  } finally {
    rmSync(pureagyRoot, { recursive: true, force: true })
  }
})
