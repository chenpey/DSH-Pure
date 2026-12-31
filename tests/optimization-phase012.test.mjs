/**
 * Regression & wiring-level integration tests for OPTIMIZATION_PLAN.md Phase 0, 1, 2:
 *  - P0-1: `delegate_review` missing `stage` with `specRef` fail-fast + `dispatch_rejected`
 *  - P0-2: `design-output.js` + real DSH `delegate_design(outputPath)` settlement,
 *    cold-resume round-2 overwrite, and `[easydev_design_output]` drain
 *  - Phase 1: `audit-log.js` `toolIoRing` + whitelist anti-leak, `guard.js` real host
 *    `exec.arguments`/`file_path` + `valueChars`/`modelChars`/`modelCharsSource`/`compactedChars`
 *    + line-range overlap `isRepeatRead`
 *  - P2-6: `unified-control.js` DSH timeout progress summary (real `activeDshSummaries` shape),
 *    mixed-race `agy` winner `runningDsh`, and `wait_cycle` `activeCount`/`activeRoles`
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createEasyDevService } from '../plugin/easydev-service.js'
import { apply as applyGuard, classifyBashCommand } from '../plugin/guard.js'
import { createAuditLog } from '../plugin/lib/audit-log.js'
import { resolveRoleForArgs } from '../plugin/lib/delegation-boundary.js'
import {
  DESIGN_RENDER_TEMPLATE_VERSION,
  renderDesignMarkdown,
  repairIsolatedBackslashesInJson,
  validateDesignOutputPath,
  writeDesignFileAtomically,
} from '../plugin/lib/design-output.js'
import {
  createUnifiedControlContentMiddleware,
  createUnifiedControlMiddleware,
} from '../plugin/lib/unified-control.js'
import { createRoleDelegation } from '../plugin/role-delegation.js'
import { createStateStore } from '../plugin/state-store.js'

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) { map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

function createFakeAgyClient(sessionId = 'fake-acp-session') {
  const state = {
    sessionId,
    text: '',
    toolCallCount: 0,
    deniedPermissionCount: 0,
    currentModeId: null,
    warnings: [],
    lastActivityAt: Date.now(),
    toolCalls: [],
  }
  let resolvePrompt
  const promptPromise = new Promise(r => { resolvePrompt = r })
  const client = {
    state,
    finish(text = '', stopReason = 'end_turn') {
      state.text = text
      resolvePrompt({ stopReason })
    },
    async start() { return { sessionId } },
    async setMode(mode) { state.currentModeId = mode; return {} },
    async setModel(slug) { return { model: slug, thoughtLevel: 'high', requested: slug, matched: true } },
    async prompt() { return promptPromise },
    cancel() { client.finish(state.text, 'cancelled') },
    forceKill() {},
    dispose() {},
  }
  return client
}

function makeAgyClientFactory() {
  const clients = []
  let seq = 0
  const agyClientFactory = (opts = {}) => {
    const sid = opts?.resumeSessionId || `fake-acp-session-${++seq}`
    const client = createFakeAgyClient(sid)
    clients.push(client)
    return client
  }
  return { agyClientFactory, clients }
}

function makeDelegationHarness({ config = DEFAULT_CONFIG, subagents = null, agyClientFactory = null, auditLog = createAuditLog(), now = () => 1_700_000_000_000 } = {}) {
  const services = new Map()
  const ctx = {
    get(key) { return services.get(key) },
    provide(key, val) { services.set(key, val) },
    on() {},
    effect() {},
    logger: { warn() {} },
  }
  const storage = createMemoryStorage()
  services.set('storage', storage)
  if (subagents) services.set('subagents', subagents)
  applyConfig(ctx, config)
  const store = createStateStore(ctx, { now, activeHandles: new Map() })
  services.set('easydevStateStore', store)
  services.set('easydevAuditLog', auditLog)
  services.set('easydevService', createEasyDevService(ctx))
  const delegation = createRoleDelegation(ctx, {
    activeHandles: store.activeHandles,
    now,
    auditLog,
    ...(agyClientFactory ? { agyClientFactory } : {}),
  })
  return { ctx, storage, store, delegation, auditLog }
}

test('P0-1 & P1-4: resolveRoleForArgs fail-fast and dispatch_rejected coverage across direct and routed paths', async () => {
  const rejected = resolveRoleForArgs('review', { specRef: 'scratch/t1/design.md' })
  assert.equal(rejected.ok, false)
  assert.match(rejected.reason, /stage/u)
  assert.equal(rejected.reasonClass, 'missing_stage_with_spec_ref')

  assert.deepEqual(resolveRoleForArgs('review', { stage: 'design', specRef: 'scratch/t1/design.md' }), {
    ok: true,
    role: 'designReview',
  })
  assert.deepEqual(resolveRoleForArgs('review', { stage: 'dev', specRef: 'scratch/t1/design.md' }), {
    ok: true,
    role: 'review',
  })
  assert.deepEqual(resolveRoleForArgs('review', {}), {
    ok: true,
    role: 'standaloneReview',
  })

  // Wiring test: direct + provider:"auto" routed dispatch_rejected with SPEC_NOT_APPROVED and stage
  const ws = mkdtempSync(join(tmpdir(), 'easydev-p14-'))
  try {
    mkdirSync(join(ws, 'scratch', 't1'), { recursive: true })
    writeFileSync(join(ws, 'scratch', 't1', 'design.md'), '# spec\n', 'utf8')
    const parent = { session: { id: 'sess-p14', header: { cwd: ws } } }
    const routedConfig = {
      ...DEFAULT_CONFIG,
      models: {
        'dev-route': { entries: [{ provider: 'openai', model: 'gpt-5' }] },
      },
      roles: {
        ...DEFAULT_CONFIG.roles,
        dev: { provider: 'auto', model: 'dev-route', reasoningEffort: 'inherit' },
      },
    }
    const { delegation, auditLog } = makeDelegationHarness({ config: routedConfig })

    // 1. Missing stage with specRef -> dispatch_rejected(missing_stage_with_spec_ref)
    const r1 = await delegation.dispatchRole(parent, 'review', { prompt: 'check', specRef: 'scratch/t1/design.md' })
    assert.equal(r1.isError, true)
    // 2. Invalid baseRef with stage:"dev" -> dispatch_rejected with stage:"dev"
    const r2 = await delegation.dispatchRole(parent, 'review', { prompt: 'check', stage: 'dev', baseRef: '--evil' })
    assert.equal(r2.isError, true)
    // 3. Routed dev with unapproved specRef -> dispatch_rejected(SPEC_NOT_APPROVED)
    const r3 = await delegation.dispatchRole(parent, 'dev', { prompt: 'build', specRef: 'scratch/t1/design.md' })
    assert.equal(r3.isError, true)
    assert.equal(r3.error?.info?.code, 'SPEC_NOT_APPROVED')

    const rejections = auditLog.recent({ sessionId: 'sess-p14', kind: 'dispatch_rejected' })
    assert.equal(rejections.length, 3)
    assert.equal(rejections[0].reasonClass, 'missing_stage_with_spec_ref')
    assert.equal(rejections[1].stage, 'dev')
    assert.equal(rejections[1].reasonClass, 'invalid_base_ref')
    assert.equal(rejections[2].code, 'SPEC_NOT_APPROVED')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('P0-2: repairIsolatedBackslashesInJson repairs invalid escapes while keeping valid ones', () => {
  const broken = '{"regex": "^\\d+\\.\\s+\\w+$", "ok": "line1\\nline2\\t\\u0041\\\\end"}'
  assert.throws(() => JSON.parse(broken))
  const { repaired, changed } = repairIsolatedBackslashesInJson(broken)
  assert.equal(changed, true)
  const parsed = JSON.parse(repaired)
  assert.equal(parsed.regex, '^\\d+\\.\\s+\\w+$')
  assert.equal(parsed.ok, 'line1\nline2\tA\\end')

  // Truncated JSON remains fail-closed.
  const truncated = '{"regex": "\\d+'
  const res = repairIsolatedBackslashesInJson(truncated)
  assert.throws(() => JSON.parse(res.repaired))
})

test('P0-2: validateDesignOutputPath, renderDesignMarkdown header line, and writeDesignFileAtomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-design-out-'))
  try {
    assert.equal(validateDesignOutputPath(dir, '../escape.md').ok, false)
    assert.equal(validateDesignOutputPath(dir, '/etc/passwd').ok, false)
    assert.equal(validateDesignOutputPath(dir, '.git/config').ok, false)
    assert.equal(validateDesignOutputPath(dir, '.env').code, 'SENSITIVE_PATH')

    const valid = validateDesignOutputPath(dir, 'scratch/t1/design.md')
    assert.equal(valid.ok, true)
    assert.equal(valid.target.outputPath, 'scratch/t1/design.md')

    const rendered = renderDesignMarkdown({
      title: 'Cache Layer',
      summary: 'Introduce bounded LRU cache.',
      recommendation: 'Use Map-based LRU.',
      non_goals: ['No Redis cluster'],
      validation_boundary: 'CLI entrypoint only',
      change_manifest: [
        { path: 'src/cache.js', action: 'create', symbols: 'createLru', responsibility: 'LRU store' },
      ],
      design: 'Keep keys hashed.',
      test_plan: {
        budget: '2 E2E',
        e2e_cases: [{ entrypoint: 'createLru', scenario: 'evicts oldest', expected: 'size <= max', target_test_file: 'tests/cache.test.mjs' }],
        do_not_test: ['private helpers'],
      },
      decisions: [{ decision: 'Map over array', rationale: 'O(1) delete/set' }],
      risks: [],
      open_questions: [],
      references: [{ path: 'src/index.js', why: 'caller' }],
      alternatives: [{ option: 'Linked list', pros: 'classic', cons: 'extra boilerplate', when_to_choose: 'never' }],
    }, { version: 1, frozenAt: '2026-12-31T00:00:00.000Z' })
    assert.equal(rendered.templateVersion, DESIGN_RENDER_TEMPLATE_VERSION)
    assert.match(rendered.markdown, /^版本: v1｜冻结时间: 2026-12-31T00:00:00\.000Z\n\n# Cache Layer/u)
    assert.match(rendered.markdown, /## 附录：已排除备选方案/u)

    const blockedRedacted = writeDesignFileAtomically({
      ...valid.target,
      content: `${rendered.markdown}\n[REDACTED:AWS]\n`,
    })
    assert.equal(blockedRedacted.ok, false)
    assert.equal(blockedRedacted.code, 'DESIGN_WRITE_GUARD_BLOCKED')

    const first = writeDesignFileAtomically({ ...valid.target, content: rendered.markdown, allowOverwrite: false })
    assert.equal(first.ok, true)
    assert.equal(readFileSync(valid.target.targetReal, 'utf8'), rendered.markdown)

    const same = writeDesignFileAtomically({ ...valid.target, content: rendered.markdown, allowOverwrite: false })
    assert.equal(same.ok, true)
    assert.equal(same.unchanged, true)

    const conflict = writeDesignFileAtomically({ ...valid.target, content: `${rendered.markdown}\nextra\n`, allowOverwrite: false })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.code, 'EEXIST')

    const overwrite = writeDesignFileAtomically({ ...valid.target, content: `${rendered.markdown}\nupdated\n`, allowOverwrite: true })
    assert.equal(overwrite.ok, true)
    assert.match(readFileSync(valid.target.targetReal, 'utf8'), /updated/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-2 & P1-1 wiring: DSH delegate_design(outputPath) writes design.md, drains notice, and overwrites on cold-resume round 2', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-dsh-design-'))
  try {
    const subagents = {
      async startActivation(opts) {
        const id = opts.id ?? opts.childId
        return {
          id,
          childId: id,
          name: opts.name,
          result: new Promise(() => {}),
        }
      },
    }
    const { delegation, store } = makeDelegationHarness({ subagents })
    const parent = { session: { id: 'sess-dsh-design', header: { cwd: ws } } }

    const res = await delegation.dispatchRole(parent, 'design', {
      prompt: 'Design the widget',
      name: 'designer-1',
      outputPath: 'scratch/t1/design.md',
    })
    assert.equal(res.isError, false)
    assert.equal(res.value.outputPath, 'scratch/t1/design.md')
    const childId = res.value.childId

    // Verify state-store persisted outputPath + targetReal + workspaceReal
    const storedBefore = await store.getSubagent(childId)
    assert.equal(storedBefore.outputPath, 'scratch/t1/design.md')
    assert.ok(storedBefore.outputTargetReal && storedBefore.outputWorkspaceReal)

    // Settle round 1 through real DSH subagent/end payload (`lastAssistantMessage` blocks)
    await delegation.onSubagentEnd({
      id: childId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '版本: v1｜冻结时间: 2026-12-31T00:00:00Z\n\n# Widget v1\n' }],
    })

    const written1 = readFileSync(join(ws, 'scratch', 't1', 'design.md'), 'utf8')
    assert.match(written1, /# Widget v1/u)
    const storedAfter1 = await store.getSubagent(childId)
    assert.equal(storedAfter1.ownsOutputPath, true)

    // Unified-control content middleware drains [easydev_design_output] on wait_agent
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const waitDecision = await contentMw(
      { name: 'wait_agent', agent: parent },
      { isError: false, value: { timedOut: false } },
      async () => ({ kind: 'accept', content: [{ type: 'text', text: 'settled' }] }),
    )
    assert.ok(waitDecision.content.some(c => /\[easydev_design_output\].*scratch\/t1\/design\.md/u.test(c.text)))

    // Simulate cold resume (round 2 via send_message): onSubagentStart rebuilds outputTarget from store
    await delegation.onSubagentStart({ id: childId })
    await delegation.onSubagentEnd({
      id: childId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '版本: v2｜冻结时间: 2026-12-31T01:00:00Z\n\n# Widget v2\n' }],
    })
    const written2 = readFileSync(join(ws, 'scratch', 't1', 'design.md'), 'utf8')
    assert.match(written2, /# Widget v2/u)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('Phase 1 & P2-6: audit-log isolates tool_io, enforces whitelist anti-leak, and records spec fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-audit-'))
  const filePath = join(dir, 'audit.jsonl')
  try {
    const log = createAuditLog({ filePath, ringCapacity: 5, toolIoRingCapacity: 3 })
    log.recordDispatchRejected({
      sessionId: 's1',
      role: 'review',
      stage: 'design',
      reasonClass: 'missing_stage_with_spec_ref',
      code: 'INVALID_ARGS',
      runner: 'agy',
      prompt: 'SECRET_PROMPT_MUST_NOT_LEAK',
      file_path: '/etc/shadow',
    })
    log.recordSettlement({
      sessionId: 's1',
      childId: 'c1',
      todoId: 't1',
      role: 'designReview',
      runner: 'agy',
      status: 'completed',
      verdict: 'approve',
      outputChars: 4321,
      specApprovalOutcome: 'approved',
    })
    log.recordWaitCycle({
      sessionId: 's1',
      timeoutMs: 30000,
      waitedMs: 1200,
      timedOut: false,
      settledCount: 1,
      activeCount: 1,
      activeRoles: ['dev'],
      mode: 'agy',
      rawOutput: 'SECRET_WAIT_RAW_OUTPUT',
    })
    for (let i = 0; i < 10; i++) {
      log.recordToolIo({
        sessionId: 's1',
        tool: 'bash',
        rulesVersion: 'abc123def456',
        durationMs: 10 + i,
        inputChars: 20,
        outputChars: 100,
        valueChars: 90,
        modelChars: 100,
        modelCharsSource: 'content',
        compactedChars: null,
        isError: false,
        commandClass: 'test',
        isSimpleCommand: true,
        classifierVersion: 'v1_simple',
        exitCode: 0,
        command: 'SECRET_BASH_CMD',
        file_path: 'SECRET_PATH',
        rawOutput: 'SECRET_RAW_OUTPUT',
      })
    }

    const controlEvents = log.recent({ sessionId: 's1' })
    assert.equal(controlEvents.length, 3)
    assert.equal(controlEvents[0].kind, 'dispatch_rejected')
    assert.equal(controlEvents[0].stage, 'design')
    assert.equal(controlEvents[1].outputChars, 4321)
    assert.equal(controlEvents[1].specApprovalOutcome, 'approved')
    assert.equal(controlEvents[2].kind, 'wait_cycle')
    assert.deepEqual(controlEvents[2].activeRoles, ['dev'])

    const toolEvents = log.recent({ sessionId: 's1', kind: 'tool_io' })
    assert.equal(toolEvents.length, 3)
    assert.equal(toolEvents[0].valueChars, 90)
    assert.equal(toolEvents[0].modelChars, 100)
    assert.equal(toolEvents[0].modelCharsSource, 'content')
    assert.equal(toolEvents[0].compactedChars, null)

    const rawJsonl = readFileSync(filePath, 'utf8')
    assert.equal(rawJsonl.trim().split('\n').length, 13)
    for (const secret of ['SECRET_PROMPT_MUST_NOT_LEAK', 'SECRET_WAIT_RAW_OUTPUT', 'SECRET_BASH_CMD', 'SECRET_PATH', 'SECRET_RAW_OUTPUT', '/etc/shadow']) {
      assert.equal(rawJsonl.includes(secret), false, `audit JSONL must strip unknown key containing ${secret}`)
    }

    log.clear()
    assert.equal(log.recent().length, 0)
    assert.equal(log.recent({ kind: 'tool_io' }).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 1 & P1-2/P1-3/P2-2: guard.js reads host exec.arguments/file_path, emits spec tool_io fields, and checks read range overlap', async () => {
  assert.deepEqual(classifyBashCommand('npm test'), {
    commandClass: 'test',
    isSimpleCommand: true,
    classifierVersion: 'v1_simple',
  })
  assert.deepEqual(classifyBashCommand('npm run build'), {
    commandClass: 'build',
    isSimpleCommand: true,
    classifierVersion: 'v1_simple',
  })
  assert.deepEqual(classifyBashCommand('git status -s'), {
    commandClass: 'git',
    isSimpleCommand: true,
    classifierVersion: 'v1_simple',
  })
  assert.deepEqual(classifyBashCommand('cat README.md'), {
    commandClass: 'doc_read',
    isSimpleCommand: true,
    classifierVersion: 'v1_simple',
  })
  assert.deepEqual(classifyBashCommand('rg foo src && ls'), {
    commandClass: 'probe',
    isSimpleCommand: false,
    classifierVersion: 'v1_simple',
  })

  const handlers = new Map()
  const ctx = {
    logger: { warn() {} },
    on(event, fn) { handlers.set(event, fn) },
  }
  const order = []
  const toolIoEvents = []
  const fakeAudit = {
    recordGuard(ev) { order.push(['guard', ev.action]) },
    recordToolIo(ev) {
      order.push(['tool_io', ev.tool])
      toolIoEvents.push(ev)
    },
  }
  applyGuard(ctx, {}, { auditLog: fakeAudit })
  const execHook = handlers.get('tools/execute')

  // 1. Real host shape: exec.arguments + file_path + offset/limit; redaction runs BEFORE tool_io
  const rawSecret = 'AKIAIOSFODNN7EXAMPLE'
  const res1 = await execHook(
    { name: 'read', arguments: { file_path: 'src/app.js', offset: 1, limit: 50 }, agent: { session: { id: 'sess-1' } } },
    async () => ({ isError: false, value: `key=${rawSecret}` }),
  )
  assert.doesNotMatch(String(res1.value), /AKIAIOSFODNN7EXAMPLE/u)
  assert.equal(order[0][0], 'guard')
  assert.equal(order[1][0], 'tool_io')
  assert.equal(toolIoEvents[0].isRepeatRead, false)
  assert.equal(toolIoEvents[0].hasRange, true)
  assert.ok(toolIoEvents[0].inputChars > 0)
  assert.equal(toolIoEvents[0].modelCharsSource, 'estimated')
  assert.equal(toolIoEvents[0].compactedChars, null)
  assert.equal(toolIoEvents[0].modelChars, toolIoEvents[0].valueChars)

  // 2. Non-overlapping read of same file (lines 51..100) is NOT a repeat read
  await execHook(
    { name: 'read', arguments: { file_path: 'src/app.js', offset: 51, limit: 50 }, agent: { session: { id: 'sess-1' } } },
    async () => ({ isError: false, value: 'ok', content: [{ type: 'text', text: 'chunk2' }] }),
  )
  assert.equal(toolIoEvents[1].isRepeatRead, false)
  assert.equal(toolIoEvents[1].modelCharsSource, 'content')

  // 3. Overlapping read (lines 40..60) IS a repeat read
  await execHook(
    { name: 'read', arguments: { file_path: 'src/app.js', offset: 40, limit: 21 }, agent: { session: { id: 'sess-1' } } },
    async () => ({ isError: false, value: 'ok' }),
  )
  assert.equal(toolIoEvents[2].isRepeatRead, true)

  // 4. Empty sessionId does NOT share a default bucket
  await execHook(
    { name: 'read', arguments: { file_path: 'src/app.js', offset: 1, limit: 10 }, agent: {} },
    async () => ({ isError: false, value: 'ok' }),
  )
  assert.equal(toolIoEvents[3].isRepeatRead, undefined)

  // 5. Real host bash command uses exec.arguments.command
  await execHook(
    { name: 'bash', arguments: { command: 'npm test' }, agent: { session: { id: 'sess-1' } } },
    async () => ({ isError: false, value: { exitCode: 0, stdout: 'pass' } }),
  )
  assert.equal(toolIoEvents[4].commandClass, 'test')
  assert.equal(toolIoEvents[4].isSimpleCommand, true)
  assert.equal(toolIoEvents[4].exitCode, 0)
})

test('P2-6 & P1-7/P1-8/P2-1: unified-control formats real DSH summaries, attaches runningDsh on mixed agy timeout, and records accurate wait_cycle', async () => {
  const auditLog = createAuditLog()
  const dshRow = { childId: 'easydev-dev-1', name: 'dev-1', role: 'dev', elapsedSec: 42, toolCallCount: 7 }
  const agyRow = { runId: 'agy-1', name: 'design-1', role: 'design', status: 'running' }

  // Case A: pure DSH timeout
  const dshDelegation = {
    getAuditLog: () => auditLog,
    hasAgyPendingOrActive: () => false,
    activeDshSummaries: () => [dshRow],
  }
  const execMw1 = createUnifiedControlMiddleware({ delegation: dshDelegation })
  const contentMw1 = createUnifiedControlContentMiddleware({ delegation: dshDelegation })
  const exec1 = { name: 'wait_agent', arguments: { timeout_ms: 30_000 }, agent: { session: { id: 'parent-1' } } }
  const rawResult1 = await execMw1(exec1, async () => ({
    isError: false,
    value: { timedOut: true },
    content: [{ type: 'text', text: 'timed out' }],
  }))
  const decision1 = await contentMw1(exec1, rawResult1, async () => ({ kind: 'accept', content: rawResult1.content }))
  assert.equal(decision1.content.length, 2)
  assert.match(decision1.content[1].text, /\[easydev_progress\].*dev-1\(dev, elapsed=42s, tools=7\)/u)

  // Case B: mixed race where agy timer expires first -> must attach runningDsh AND record real activeCount/activeRoles (not remaining)
  const mixedDelegation = {
    getAuditLog: () => auditLog,
    hasAgyPendingOrActive: () => true,
    collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
    countActiveDsh: async () => 1,
    activeDshSummaries: () => [dshRow],
    activeAgySummaries: () => [agyRow],
    waitAnyAgy: async () => ({ timedOut: true, results: [], remaining: 0, running: [agyRow] }),
  }
  const execMw2 = createUnifiedControlMiddleware({ delegation: mixedDelegation })
  const contentMw2 = createUnifiedControlContentMiddleware({ delegation: mixedDelegation })
  const exec2 = { name: 'wait_agent', arguments: { timeout_ms: 30_000 }, agent: { session: { id: 'parent-1' } } }
  const rawResult2 = await execMw2(exec2, () => new Promise(() => {})) // DSH never resolves; agy wins
  assert.deepEqual(rawResult2.value, { timedOut: true })
  const decision2 = await contentMw2(exec2, rawResult2, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
  const parsedPayload = JSON.parse(decision2.content[0].text)
  assert.equal(parsedPayload.timedOut, true)
  assert.equal(parsedPayload.runningAgy.length, 1)
  assert.equal(parsedPayload.runningDsh.length, 1)
  assert.equal(parsedPayload.runningDsh[0].name, 'dev-1')

  // Case C: mixed race where DSH timer expires first -> must attach runningAgy + runningDsh AND emit mixed wait_cycle
  const mixedDshFirstDelegation = {
    getAuditLog: () => auditLog,
    hasAgyPendingOrActive: () => true,
    collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
    countActiveDsh: async () => 1,
    activeDshSummaries: () => [dshRow],
    activeAgySummaries: () => [agyRow],
    waitAnyAgy: () => new Promise(() => {}), // agy never resolves; DSH wins
  }
  const execMw3 = createUnifiedControlMiddleware({ delegation: mixedDshFirstDelegation })
  const contentMw3 = createUnifiedControlContentMiddleware({ delegation: mixedDshFirstDelegation })
  const exec3 = { name: 'wait_agent', arguments: { timeout_ms: 30_000 }, agent: { session: { id: 'parent-1' } } }
  const rawResult3 = await execMw3(exec3, async () => ({
    isError: false,
    value: { timedOut: true },
    content: [{ type: 'text', text: 'dsh timed out' }],
  }))
  assert.deepEqual(rawResult3.value, { timedOut: true })
  const decision3 = await contentMw3(exec3, rawResult3, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
  const parsedPayload3 = JSON.parse(decision3.content[0].text)
  assert.equal(parsedPayload3.timedOut, true)
  assert.equal(parsedPayload3.runningAgy.length, 1)
  assert.equal(parsedPayload3.runningDsh.length, 1)
  assert.equal(parsedPayload3.runningAgy[0].role, 'design')
  assert.equal(parsedPayload3.runningDsh[0].name, 'dev-1')

  const waitEvents = auditLog.recent({ sessionId: 'parent-1', kind: 'wait_cycle' })
  assert.equal(waitEvents.length, 3)
  assert.equal(waitEvents[0].mode, 'dsh')
  assert.equal(waitEvents[0].activeCount, 1)
  assert.deepEqual(waitEvents[0].activeRoles, ['dev'])
  assert.equal(waitEvents[1].mode, 'mixed')
  assert.equal(waitEvents[1].timedOut, true)
  assert.equal(waitEvents[1].activeCount, 2)
  assert.deepEqual(waitEvents[1].activeRoles, ['design', 'dev'])
  assert.equal(waitEvents[2].mode, 'mixed')
  assert.equal(waitEvents[2].timedOut, true)
  assert.equal(waitEvents[2].activeCount, 2)
  assert.deepEqual(waitEvents[2].activeRoles, ['design', 'dev'])

  // Case D: payload !== undefined path drains [easydev_design_output] once and does not repeat on second call
  let drainedOnce = false
  const drainDelegation = {
    ...mixedDshFirstDelegation,
    hasPendingDesignOutputNotices: () => !drainedOnce,
    drainDesignOutputNoticeText: async () => {
      if (drainedOnce) return null
      drainedOnce = true
      return '[easydev_design_output] 设计稿已落盘到 scratch/d1/design.md'
    },
  }
  const execMw4 = createUnifiedControlMiddleware({ delegation: drainDelegation })
  const contentMw4 = createUnifiedControlContentMiddleware({ delegation: drainDelegation })
  const r4a = await execMw4(exec3, async () => ({ isError: false, value: { timedOut: true }, content: [] }))
  const d4a = await contentMw4(exec3, r4a, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
  const p4a = JSON.parse(d4a.content[0].text)
  assert.match(p4a.dshDesignOutputNotice, /\[easydev_design_output\].*scratch\/d1\/design\.md/u)
  const r4b = await execMw4(exec3, async () => ({ isError: false, value: { timedOut: true }, content: [] }))
  const d4b = await contentMw4(exec3, r4b, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
  const p4b = JSON.parse(d4b.content[0].text)
  assert.equal(Object.hasOwn(p4b, 'dshDesignOutputNotice'), false, 'second call must not repeat drained design output notice')
})

test('P0-2 agy wiring: delegate_design(outputPath) repair + v1/v2 overwrite + EEXIST non-overwrite + truncated fail-closed + agy settlement', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-p02-agy-'))
  let overflowFile = null
  try {
    const agyConfig = {
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        design: { ...DEFAULT_CONFIG.roles.design, provider: 'agy', model: 'des-high' },
      },
    }
    const { agyClientFactory, clients } = makeAgyClientFactory()
    const auditLog = createAuditLog()
    let clock = 1_700_000_000_000
    const { delegation } = makeDelegationHarness({ config: agyConfig, agyClientFactory, auditLog, now: () => clock })
    t.after(() => delegation.abortAgyRuns())
    const parent = { id: 'p-agy-design', session: { id: 'p-agy-design', header: { cwd: ws } } }

    // 1. Round 1 with isolated backslash in JSON + blockedQuestions -> repairs JSON, writes v1, preserves top-level blockedQuestions/nextRequiredStep, records runner:'agy' settlement with real metrics
    const d1 = await delegation.dispatchRole(parent, 'design', { prompt: 'Design v1', outputPath: 'scratch/agy/design.md' })
    assert.equal(d1.isError, false, JSON.stringify(d1.error ?? {}))
    const brokenJson = '{"summary":"Use regex \\d+ matcher","recommendation":"Keep it simple","open_questions":["Q1"],"blockedQuestions":[{"question":"Need user pick"}]}'
    clock += 2500
    clients[0].state.toolCallCount = 3
    clients[0].finish(brokenJson)
    const w1 = await delegation.handleAgyWait(parent, { runId: d1.value.runId })
    assert.equal(w1.value.terminal, true)
    assert.equal(w1.value.outputPath, 'scratch/agy/design.md')
    assert.equal(w1.value.text, '')
    assert.deepEqual(w1.value.blockedQuestions, [{ question: 'Need user pick' }])
    assert.equal(w1.value.nextRequiredStep, 'delegate_review(stage:"design")')
    assert.deepEqual(w1.value.structured.value.blockedQuestions, [{ question: 'Need user pick' }])
    assert.deepEqual(w1.value.structured.value.openQuestions, ['Q1'])
    const v1Disk = readFileSync(join(ws, 'scratch/agy/design.md'), 'utf8')
    assert.match(v1Disk, /版本: v1｜冻结时间: 2023-11-14T22:13:22\.500Z/u)
    assert.match(v1Disk, /Use regex \\d\+ matcher/u)
    const agySettlements = auditLog.recent({ sessionId: 'p-agy-design', kind: 'settlement' })
    assert.equal(agySettlements.length, 1)
    assert.equal(agySettlements[0].runner, 'agy')
    assert.equal(agySettlements[0].role, 'design')
    assert.equal(agySettlements[0].verdict, null)
    assert.equal(agySettlements[0].durationMs, 2500)
    assert.equal(agySettlements[0].toolCallCount, 3)
    assert.equal(agySettlements[0].outputChars, brokenJson.length)
    assert.equal(agySettlements[0].specApprovalOutcome, 'none')

    // 2. Round 2 via handleAgyContinue inherits outputTarget + ownsOutputPath=true -> overwrites with v2
    clock += 60_000
    const d2 = await delegation.handleAgyContinue(parent, { runId: d1.value.runId, prompt: 'Update to v2' })
    assert.equal(d2.isError, false, JSON.stringify(d2.error ?? {}))
    clients[1].finish(JSON.stringify({ summary: 'v2 summary', recommendation: 'v2 rec', open_questions: [] }))
    const w2 = await delegation.handleAgyWait(parent, { runId: d2.value.runId })
    assert.equal(w2.value.terminal, true)
    assert.equal(w2.value.outputPath, 'scratch/agy/design.md')
    const v2Disk = readFileSync(join(ws, 'scratch/agy/design.md'), 'utf8')
    assert.match(v2Disk, /版本: v2｜冻结时间:/u)
    assert.match(v2Disk, /v2 summary/u)

    // 3. Round 1 against pre-existing file -> EEXIST warning, ownsOutputPath stays false, so round 2 still refuses overwrite
    mkdirSync(join(ws, 'scratch/pre'), { recursive: true })
    writeFileSync(join(ws, 'scratch/pre/design.md'), 'ORIGINAL_DO_NOT_TOUCH\n', 'utf8')
    const e1 = await delegation.dispatchRole(parent, 'design', { prompt: 'Try overwrite', outputPath: 'scratch/pre/design.md' })
    assert.equal(e1.isError, false)
    clients[2].finish(JSON.stringify({ summary: 'round 1 attempt', recommendation: 'rec' }))
    const we1 = await delegation.handleAgyWait(parent, { runId: e1.value.runId })
    assert.equal(we1.value.terminal, true)
    assert.ok(we1.value.warnings.some(w => w.includes('DESIGN_OUTPUT_WRITE_FAILED (EEXIST)')))
    assert.equal(readFileSync(join(ws, 'scratch/pre/design.md'), 'utf8'), 'ORIGINAL_DO_NOT_TOUCH\n')
    const e2 = await delegation.handleAgyContinue(parent, { runId: e1.value.runId, prompt: 'Round 2 still must not overwrite' })
    assert.equal(e2.isError, false)
    clients[3].finish(JSON.stringify({ summary: 'round 2 attempt', recommendation: 'rec2' }))
    const we2 = await delegation.handleAgyWait(parent, { runId: e2.value.runId })
    assert.equal(we2.value.terminal, true)
    assert.ok(we2.value.warnings.some(w => w.includes('DESIGN_OUTPUT_WRITE_FAILED (EEXIST)')))
    assert.equal(readFileSync(join(ws, 'scratch/pre/design.md'), 'utf8'), 'ORIGINAL_DO_NOT_TOUCH\n')

    // 4. Truncated >16 KiB malformed JSON -> emits DESIGN_OUTPUT_TRUNCATED, never creates file, and spills the raw output to overflowPath
    const t1 = await delegation.dispatchRole(parent, 'design', { prompt: 'Truncated output', outputPath: 'scratch/trunc/design.md' })
    assert.equal(t1.isError, false)
    clients[4].finish(`{"summary":"${'x'.repeat(20_000)}`)
    const wt1 = await delegation.handleAgyWait(parent, { runId: t1.value.runId })
    assert.equal(wt1.value.terminal, true)
    assert.ok(wt1.value.warnings.some(w => w.includes('DESIGN_OUTPUT_TRUNCATED')))
    assert.equal(existsSync(join(ws, 'scratch/trunc/design.md')), false)
    assert.equal(typeof wt1.value.overflowPath, 'string')
    assert.ok(existsSync(wt1.value.overflowPath))
    overflowFile = wt1.value.overflowPath
  } finally {
    rmSync(ws, { recursive: true, force: true })
    if (typeof overflowFile === 'string' && overflowFile !== '') rmSync(overflowFile, { force: true })
  }
})

test('P0-2 security: symlink escape rejected at validation and pre-write symlink swap rejected atomically', () => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-p02-sym-ws-'))
  const outside = mkdtempSync(join(tmpdir(), 'easydev-p02-sym-out-'))
  try {
    // 1. Symlink directory pointing outside workspace is rejected by validateDesignOutputPath
    symlinkSync(outside, join(ws, 'escape-dir'))
    const vEscape = validateDesignOutputPath(ws, 'escape-dir/design.md')
    assert.equal(vEscape.ok, false)
    assert.equal(vEscape.code, 'INVALID_ARGS')

    // 2. Pre-write symlink swap after validation is caught by writeDesignFileAtomically
    mkdirSync(join(ws, 'safe-dir'), { recursive: true })
    const vSafe = validateDesignOutputPath(ws, 'safe-dir/design.md')
    assert.equal(vSafe.ok, true)
    symlinkSync(join(outside, 'pwned.md'), join(ws, 'safe-dir/design.md'))
    const wSwap = writeDesignFileAtomically({
      workspaceReal: vSafe.target.workspaceReal,
      targetReal: vSafe.target.targetReal,
      outputPath: vSafe.target.outputPath,
      content: '# should never escape\n',
      allowOverwrite: false,
    })
    assert.equal(wSwap.ok, false)
    assert.equal(wSwap.code, 'INVALID_ARGS')
    assert.equal(existsSync(join(outside, 'pwned.md')), false)
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('Round 2 P2 regressions: guard cwd path normalization, agy designReview rejection verdicts, and audit-log enum allowlists', async t => {
  // 1. guard.js trackRepeatRead normalizes relative/dot/absolute paths against cwd
  const ws = mkdtempSync(join(tmpdir(), 'easydev-r2-p2-'))
  try {
    const auditLog = createAuditLog()
    const handlers = new Map()
    const ctx = {
      get() { return null },
      on(ev, fn) { handlers.set(ev, fn) },
      logger: { warn() {} },
    }
    applyGuard(ctx, {}, { auditLog })
    const onExecute = handlers.get('tools/execute')
    const makeReadExec = file_path => ({
      name: 'read',
      arguments: { file_path, start_line: 1, end_line: 20 },
      agent: { session: { id: 'sess-cwd-norm', header: { cwd: ws } } },
    })
    const fakeOk = async () => ({ isError: false, value: { returnedLines: 20 }, content: [{ type: 'text', text: 'abc' }] })
    await onExecute(makeReadExec('src/app.js'), fakeOk)
    await onExecute(makeReadExec('./src/app.js'), fakeOk)
    await onExecute(makeReadExec(join(ws, 'src/app.js')), fakeOk)
    const ioEvents = auditLog.recent({ sessionId: 'sess-cwd-norm', kind: 'tool_io' })
    assert.equal(ioEvents.length, 3)
    assert.equal(ioEvents[0].isRepeatRead, false)
    assert.equal(ioEvents[1].isRepeatRead, true)
    assert.equal(ioEvents[2].isRepeatRead, true)

    // 2. audit-log.js enum allowlists for dispatch_rejected.stage & tool_io.modelCharsSource
    auditLog.recordDispatchRejected({ sessionId: 's-enum', role: 'review', stage: 'design', reasonClass: 'x', code: 'Y', runner: 'dsh' })
    auditLog.recordDispatchRejected({ sessionId: 's-enum', role: 'review', stage: 'bogus_stage', reasonClass: 'x', code: 'Y', runner: 'dsh' })
    const rejEvents = auditLog.recent({ sessionId: 's-enum', kind: 'dispatch_rejected' })
    assert.equal(rejEvents[0].stage, 'design')
    assert.equal(Object.hasOwn(rejEvents[1], 'stage'), false)

    auditLog.recordToolIo({ sessionId: 's-enum', tool: 'read', modelCharsSource: null })
    auditLog.recordToolIo({ sessionId: 's-enum', tool: 'read', modelCharsSource: 'bogus' })
    auditLog.recordToolIo({ sessionId: 's-enum', tool: 'read', modelCharsSource: 'content' })
    const enumIo = auditLog.recent({ sessionId: 's-enum', kind: 'tool_io' })
    assert.equal(enumIo[0].modelCharsSource, null)
    assert.equal(enumIo[1].modelCharsSource, null)
    assert.equal(enumIo[2].modelCharsSource, 'content')

    // 3. agy designReview rejected with blockedQuestions or invalid shape does not write verdict:'approve'
    mkdirSync(join(ws, 'scratch/rev'), { recursive: true })
    writeFileSync(join(ws, 'scratch/rev/design.md'), '# spec\n', 'utf8')
    const agyRevConfig = {
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        designReview: { ...DEFAULT_CONFIG.roles.designReview, provider: 'agy', model: 'rev-high' },
      },
    }
    const { agyClientFactory, clients } = makeAgyClientFactory()
    const { delegation, storage } = makeDelegationHarness({ config: agyRevConfig, agyClientFactory, auditLog })
    t.after(() => delegation.abortAgyRuns())
    const parent = { id: 'p-agy-rev', session: { id: 'p-agy-rev', header: { cwd: ws } } }
    const listSpec = () => [...storage.map.entries()].filter(([k]) => k.startsWith('spec-')).map(([, v]) => v)

    const r1 = await delegation.dispatchRole(parent, 'designReview', { prompt: 'review', specRef: 'scratch/rev/design.md' })
    assert.equal(r1.isError, false)
    clients[0].finish(JSON.stringify({ verdict: 'approve', findings: [], blockedQuestions: [{ question: 'Pick A or B?' }] }))
    await delegation.handleAgyWait(parent, { runId: r1.value.runId })
    assert.equal(listSpec()[0].status, 'rejected')
    assert.equal(listSpec()[0].verdict, 'blocked_questions')

    const r2 = await delegation.dispatchRole(parent, 'designReview', { prompt: 'review', specRef: 'scratch/rev/design.md' })
    assert.equal(r2.isError, false)
    clients[1].finish(JSON.stringify({ verdict: 'approve' }))
    await delegation.handleAgyWait(parent, { runId: r2.value.runId })
    assert.equal(listSpec()[0].status, 'rejected')
    assert.equal(listSpec()[0].verdict, 'invalid_shape')

    const r3 = await delegation.dispatchRole(parent, 'designReview', { prompt: 'review', specRef: 'scratch/rev/design.md' })
    assert.equal(r3.isError, false)
    clients[2].finish(JSON.stringify({ verdict: 'approve', findings: [], summary: '[条件放行] 补丁锚点：回写 design.md 后复核' }))
    await delegation.handleAgyWait(parent, { runId: r3.value.runId })
    assert.equal(listSpec()[0].status, 'rejected')
    assert.equal(listSpec()[0].verdict, 'conditional_pass')

    // settlement audit events must mirror the rejection verdicts (never verdict:'approve' with specApprovalOutcome:'rejected')
    const revSettlements = auditLog.recent({ sessionId: 'p-agy-rev', kind: 'settlement' })
    assert.equal(revSettlements.length, 3)
    assert.deepEqual(revSettlements.map(e => e.runner), ['agy', 'agy', 'agy'])
    assert.deepEqual(revSettlements.map(e => e.verdict), ['blocked_questions', 'invalid_shape', 'conditional_pass'])
    assert.deepEqual(revSettlements.map(e => e.specApprovalOutcome), ['rejected', 'rejected', 'rejected'])
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
