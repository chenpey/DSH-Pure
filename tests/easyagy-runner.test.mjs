import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStateStore, SEVEN_DAYS_MS } from '../plugin/state-store.js'
import {
  createRoleDelegation,
  formatGoTimeoutSeconds,
  mapFinalStatusToRunStatus,
  validateControlledRunDir,
} from '../plugin/role-delegation.js'
import { apply as applyConfig, DEFAULT_CONFIG, normalizePureConfig } from '../plugin/config.js'
import { createPureService } from '../plugin/pure-service.js'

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

test('easyagy formats --timeout as Go duration ${sec}s and pre-reserves starting strictly before start', async () => {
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
        const reservedEntries = [...storage.map.entries()].filter(([k]) => k.startsWith('easyagy-'))
        assert.equal(reservedEntries.length, 1, 'runId must already be persisted before start spawns')
        observedStatusBeforeStart = reservedEntries[0][1].status
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[easyagy] STARTED', stderr: '' }
      },
    })

    const parentAgent = { id: 'sess-A', session: { id: 'sess-A', header: { cwd: easyagyRoot }, events: [] } }
    const res = await delegation.dispatchRole(parentAgent, 'design', { prompt: 'Design module Y' })
    assert.equal(res.isError, false)
    assert.equal(observedStatusBeforeStart, 'starting', 'must be pre-reserved as starting before start runs')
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

    // Escaping cwd MUST be rejected
    const badCwd = await delegation.dispatchRole(parentAgent, 'design', { prompt: 'Design', cwd: '/etc' })
    assert.equal(badCwd.isError, true)
    assert.equal(badCwd.error.info.code, 'INVALID_CWD')
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy delegate_review stage routes designReview/review/standaloneReview models separately without --effort', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-review-stages-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    const config = normalizePureConfig({
      roles: {
        designReview: { runner: 'easyagy', model: 'review-a-high', totalTimeoutSec: 900 },
        review: { runner: 'easyagy', model: 'review-b-low', totalTimeoutSec: 600 },
        standaloneReview: { runner: 'easyagy', model: 'review-c-high', totalTimeoutSec: 1200 },
      },
    })
    applyConfig(ctx, config)
    services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
    services.set('pureService', createPureService(ctx))
    const spawned = []
    const delegation = createRoleDelegation(ctx, {
      easyagyRoot,
      spawnRunner: (_py, _runner, args) => {
        spawned.push(args)
        const runDir = args[args.indexOf('--run-dir') + 1]
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 99999, pgid: 99999 }))
        return { status: 0, stdout: '[easyagy] STARTED', stderr: '' }
      },
    })
    const agent = { id: 'sess-R', session: { id: 'sess-R', header: { cwd: easyagyRoot }, events: [] } }

    const designReview = await delegation.dispatchRole(agent, 'review', { prompt: 'Review design', stage: 'design' })
    assert.equal(designReview.isError, false)
    assert.equal(designReview.value.role, 'designReview')
    assert.equal(designReview.value.runner, 'easyagy')
    assert.ok(designReview.value.runId.startsWith('agy-review-'))
    assert.equal(spawned[0][spawned[0].indexOf('--mode') + 1], 'review')
    assert.equal(spawned[0][spawned[0].indexOf('--model') + 1], 'review-a-high')
    const designRec = await services.get('pureStateStore').getEasyagyRun(designReview.value.runId)
    assert.equal(designRec.role, 'designReview')
    assert.equal(designRec.mode, 'review')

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
    const standaloneRec = await services.get('pureStateStore').getEasyagyRun(standaloneReview.value.runId)
    assert.equal(standaloneRec.role, 'standaloneReview')
    assert.equal(standaloneRec.mode, 'review')

    // easyagy couples model and effort: the slug suffix is forwarded verbatim and
    // `--effort` is never passed.
    for (const args of spawned) {
      assert.equal(args.includes('--effort'), false, `easyagy args must not carry --effort: ${args.join(' ')}`)
    }
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy does not spawn runner when storage pre-reservation fails', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-fail-reserve-'))
  try {
    const storage = createMemoryStorage({ failOnSet: true })
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    services.set('pureStateStore', createStateStore(ctx, { activeHandles: new Map() }))
    services.set('pureService', createPureService(ctx))

    let spawned = false
    const delegation = createRoleDelegation(ctx, {
      easyagyRoot,
      spawnRunner: () => {
        spawned = true
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    const parentAgent = { id: 'sess-A', session: { id: 'sess-A', header: { cwd: easyagyRoot }, events: [] } }
    const res = await delegation.dispatchRole(parentAgent, 'design', { prompt: 'Design module' })
    assert.equal(res.isError, true)
    assert.equal(spawned, false, 'spawnRunner must not be called if pre-reservation fails')
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy starting grace window wait does not fail, and cancel respects non-zero runner exit', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-grace-'))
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
      easyagyRoot,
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
    const dirStarting = join(easyagyRoot, 'run-starting')
    mkdirSync(dirStarting, { recursive: true })
    await store.reserveEasyagyRun({ runId: 'run-starting', runDir: dirStarting, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    const wStarting = await delegation.handleEasyagyWait(agent, { runId: 'run-starting' })
    assert.equal(wStarting.isError, false)
    assert.equal(wStarting.value.status, 'starting')
    assert.equal(wStarting.value.terminal, false)
    assert.equal(waitCalled, false)
    assert.equal((await store.getEasyagyRun('run-starting')).status, 'starting')

    // Cancel failure without final.json MUST return tool error and NOT mark canceled
    const dirRunning = join(easyagyRoot, 'run-running')
    mkdirSync(dirRunning, { recursive: true })
    writeFileSync(join(dirRunning, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
    await store.reserveEasyagyRun({ runId: 'run-running', runDir: dirRunning, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updateEasyagyRun('run-running', { status: 'running' })
    const cFail = await delegation.handleEasyagyCancel(agent, { runId: 'run-running' })
    assert.equal(cFail.isError, true)
    assert.equal(cFail.error.info.code, 'EASYAGY_CANCEL_FAILED')
    assert.equal((await store.getEasyagyRun('run-running')).status, 'running')

    // Null parentSessionId record MUST fail closed (deny ownership)
    const dirNullParent = join(easyagyRoot, 'run-null-parent')
    mkdirSync(dirNullParent, { recursive: true })
    await store.reserveEasyagyRun({ runId: 'run-null-parent', runDir: dirNullParent, parentSessionId: null, role: 'design', mode: 'design' })
    const deniedNull = await delegation.handleEasyagyWait(agent, { runId: 'run-null-parent' })
    assert.equal(deniedNull.isError, true)
    assert.equal(deniedNull.error.info.code, 'OWNERSHIP_DENIED')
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

test('mapFinalStatusToRunStatus rejects invalid structured output even when status is SUCCESS', () => {
  assert.equal(
    mapFinalStatusToRunStatus({ status: 'SUCCESS', easyagy: { structured_output_valid: true, runner_exit_code: 0 } }),
    'completed',
  )
  assert.equal(
    mapFinalStatusToRunStatus({ status: 'SUCCESS', easyagy: { structured_output_valid: false, runner_exit_code: 3 } }),
    'failed',
  )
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


test('easyagy wait probe error (abort/timeout) keeps running status', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-wait-err-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      easyagyRoot,
      spawnRunner: () => ({ status: null, stdout: '', stderr: 'aborted', error: new Error('Runner aborted by signal') }),
    })
    const dir = join(easyagyRoot, 'run-running')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
    await store.reserveEasyagyRun({ runId: 'run-running', runDir: dir, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updateEasyagyRun('run-running', { status: 'running' })
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handleEasyagyWait(agent, { runId: 'run-running' })
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'EASYAGY_WAIT_ERROR')
    assert.equal((await store.getEasyagyRun('run-running')).status, 'running')
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy start timeout with supervisor identity keeps starting (not aborted)', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-start-err-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      easyagyRoot,
      spawnRunner: (_py, _runner, args) => {
        const idx = args.indexOf('--run-dir')
        const dir = args[idx + 1]
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 1, pgid: 1 }))
        return { status: null, stdout: '', stderr: '', error: new Error('Runner timed out after 30000ms') }
      },
    })
    const agent = { id: 'sess-A', session: { id: 'sess-A', header: { cwd: easyagyRoot }, events: [] } }
    const res = await delegation.dispatchRole(agent, 'design', { prompt: 'Design module' })
    assert.equal(res.isError, true)
    assert.equal(res.error.info.code, 'EASYAGY_START_FAILED')
    const records = await store.listEasyagyRunsByParent('sess-A')
    assert.equal(records.length, 1)
    assert.equal(records[0].status, 'starting')
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy cancel on aborted record with live supervisor identity invokes runner cancel', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-cancel-aborted-'))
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
      easyagyRoot,
      spawnRunner: (_py, _runner, args) => { calls.push(args); return { status: 0, stdout: '[easyagy] CANCELED', stderr: '' } },
    })
    const dir = join(easyagyRoot, 'run-aborted')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.easyagy-supervisor.json'), JSON.stringify({ runner_pid: 123, pgid: 123 }))
    await store.reserveEasyagyRun({ runId: 'run-aborted', runDir: dir, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updateEasyagyRun('run-aborted', { status: 'aborted' })
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handleEasyagyCancel(agent, { runId: 'run-aborted' })
    assert.equal(res.isError, false)
    assert.equal(res.value.canceled, true)
    assert.equal(res.value.status, 'canceled')
    assert.ok(calls.some(args => args[0] === 'cancel'), 'runner cancel must be invoked for aborted record with live identity')
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy starting grace window keeps starting when heal probe returns EXIT_USAGE(2)', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-probe-2-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map(), now: () => 1_000_000 })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, {
      easyagyRoot,
      now: () => 1_000_000,
      startingGraceMs: 60_000,
      spawnRunner: () => ({ status: 2, stdout: '', stderr: 'EXIT_USAGE: unreadable identity' }),
    })
    const dir = join(easyagyRoot, 'run-half-written')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.easyagy-supervisor.json'), '{half')
    await store.reserveEasyagyRun({ runId: 'run-half-written', runDir: dir, parentSessionId: 'sess-1', role: 'design', mode: 'design' })
    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handleEasyagyWait(agent, { runId: 'run-half-written' })
    assert.equal(res.isError, false)
    assert.equal(res.value.status, 'starting')
    assert.equal((await store.getEasyagyRun('run-half-written')).status, 'starting')
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})

test('easyagy_wait strips duplicated response and exposes final_file for valid structured output', async () => {
  const easyagyRoot = mkdtempSync(join(tmpdir(), 'dsh-pure-test-compact-'))
  try {
    const storage = createMemoryStorage()
    const services = new Map([['storage', storage]])
    const ctx = { get: k => services.get(k), provide: (k, v) => services.set(k, v), on() {}, effect() {}, logger: { warn() {} } }
    applyConfig(ctx, DEFAULT_CONFIG)
    const store = createStateStore(ctx, { activeHandles: new Map() })
    services.set('pureStateStore', store)
    services.set('pureService', createPureService(ctx))
    const delegation = createRoleDelegation(ctx, { easyagyRoot })

    const runDir = join(easyagyRoot, 'run-compact')
    mkdirSync(runDir, { recursive: true })
    const finalPath = join(runDir, 'final.json')
    writeFileSync(finalPath, JSON.stringify({
      status: 'SUCCESS',
      response: 'D'.repeat(200_000),
      structured_output: { verdict: 'approve', findings: [] },
      easyagy: { structured_output_valid: true, runner_exit_code: 0 },
    }))
    await store.reserveEasyagyRun({ runId: 'run-compact', runDir, parentSessionId: 'sess-1', role: 'review', mode: 'review' })
    await store.updateEasyagyRun('run-compact', { status: 'completed' })

    const agent = { id: 'sess-1', session: { id: 'sess-1', events: [] } }
    const res = await delegation.handleEasyagyWait(agent, { runId: 'run-compact' })
    assert.equal(res.isError, false)
    assert.equal(Object.hasOwn(res.value.result, 'response'), false, 'duplicated response must be stripped')
    assert.deepEqual(res.value.result.structured_output, { verdict: 'approve', findings: [] })
    assert.equal(res.value.result.final_file, finalPath)
    assert.ok(Buffer.byteLength(JSON.stringify(res.value), 'utf8') < 32768, 'wait payload must stay bounded')
  } finally {
    rmSync(easyagyRoot, { recursive: true, force: true })
  }
})
