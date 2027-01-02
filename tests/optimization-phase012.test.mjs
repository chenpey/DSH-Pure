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
import { compactionAuditEvent } from '../plugin/lib/compaction-telemetry.js'
import { resolveRoleForArgs } from '../plugin/lib/delegation-boundary.js'
import { createDshSubagentProvider } from '../plugin/lib/dsh-subagent-provider.js'
import {
  computeDesignSectionBytes,
  DESIGN_HARD_CAP_BYTES,
  DESIGN_REMIND_CAP_BYTES,
  DESIGN_RENDER_TEMPLATE_VERSION,
  DESIGN_SOFT_CAP_FULL_BYTES,
  formatSoftCapWarning,
  inspectDesignMarkdown,
  lintDesignRedundancy,
  normalizeDesignBodyMarkdown,
  OVERSIZED_DESIGN_DRAFT_HEADING,
  renderDesignMarkdown,
  renderTruncatedDesignDraft,
  repairIsolatedBackslashesInJson,
  validateDesignOutputPath,
  writeDesignFileAtomically,
} from '../plugin/lib/design-output.js'
import {
  createUnifiedControlContentMiddleware,
  createUnifiedControlMiddleware,
} from '../plugin/lib/unified-control.js'
import { apply as applyRoleDelegation, createRoleDelegation } from '../plugin/role-delegation.js'
import { createStateStore } from '../plugin/state-store.js'
import {
  formatAuditReport,
  parseAuditJsonl,
  parseCliArgs,
  parseSinceArg,
  resolveAuditFiles,
  summarizeAuditEvents,
  TOOL_IO_BUCKET_KEYS,
  TOOL_IO_BUCKET_TOOLS,
} from '../scripts/audit-report.mjs'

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
      acceptance: ['Evicts oldest entry when capacity is exceeded'],
      decisions: [{ decision: 'Map over array', rationale: 'O(1) delete/set' }],
      risks: [],
      open_questions: [],
      references: [{ path: 'src/index.js', why: 'caller' }],
      alternatives: [{ option: 'Linked list', pros: 'classic', cons: 'extra boilerplate', when_to_choose: 'never' }],
    }, { version: 1, frozenAt: '2026-12-31T00:00:00.000Z' })
    assert.equal(rendered.templateVersion, DESIGN_RENDER_TEMPLATE_VERSION)
    assert.match(rendered.markdown, /^版本: v1｜冻结时间: 2026-12-31T00:00:00\.000Z\n\n# Cache Layer/u)
    assert.match(rendered.markdown, /### 验收标准（acceptance）/u)
    assert.equal(rendered.markdown.includes('### 闭合 E2E 测试计划'), false)
    assert.match(rendered.markdown, /## 附录：已排除备选方案/u)

    const knownMarker = '[REDACTED:' + 'Stripe Key]'
    const blockedRedacted = writeDesignFileAtomically({
      ...valid.target,
      content: `${rendered.markdown}\n${knownMarker}\n`,
    })
    assert.equal(blockedRedacted.ok, false)
    assert.equal(blockedRedacted.code, 'DESIGN_WRITE_GUARD_BLOCKED')

    const placeholderPath = validateDesignOutputPath(dir, 'scratch/t1/placeholder.md')
    assert.equal(placeholderPath.ok, true)
    const allowedPlaceholder = writeDesignFileAtomically({
      ...placeholderPath.target,
      content: `${rendered.markdown}\n[REDACTED:<Rule>]\n`,
    })
    assert.equal(allowedPlaceholder.ok, true)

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

test('P0-2: renderTruncatedDesignDraft banners raw output, returns null for empty text, and caps at 256 KiB', () => {
  assert.equal(renderTruncatedDesignDraft('', { sourceBytes: 0, source: 'text' }), null)
  assert.equal(renderTruncatedDesignDraft('   \n', { sourceBytes: 4, source: 'text' }), null)
  assert.equal(renderTruncatedDesignDraft(undefined), null)

  const raw = '{"summary":"Use \\d+ regex","recommendation":"keep'
  const draft = renderTruncatedDesignDraft(raw, { sourceBytes: raw.length, source: 'overflow' })
  assert.match(draft, /设计输出（截断稿 · 仅供回收）/u)
  assert.match(draft, /DESIGN_OUTPUT_TRUNCATED/u)
  assert.match(draft, /不能作为冻结设计/u)
  assert.match(draft, /delegate_design\(outputPath=/u)
  assert.ok(draft.includes(raw), 'raw output body is embedded verbatim')
  assert.match(draft, /来源：overflow（\d+ 字节）/u)
  assert.equal(draft.includes('…[已截断]'), false)

  // > 256 KiB is capped and marked; multi-byte characters are never split.
  const huge = `{"summary":"${'界'.repeat(100_000)}"}`
  assert.ok(Buffer.byteLength(huge, 'utf8') > 256 * 1024)
  const capped = renderTruncatedDesignDraft(huge, { sourceBytes: Buffer.byteLength(huge, 'utf8'), source: 'overflow' })
  assert.match(capped, /…\[已截断\]\n$/u)
  const body = capped.split('---\n\n')[1]
  assert.ok(Buffer.byteLength(body.replace(/\n…\[已截断\]\n$/u, ''), 'utf8') <= 256 * 1024)
  assert.equal(body.includes('\uFFFD'), false, 'a multi-byte character must never be split')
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
        ...(i === 9 ? { commandSummary: `npm test ${'x'.repeat(300)}`, largeOutput: true } : {}),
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
    // New whitelisted fields: bounded `commandSummary` and boolean `largeOutput`.
    assert.equal(Object.hasOwn(toolEvents[0], 'commandSummary'), false)
    assert.equal(Object.hasOwn(toolEvents[0], 'largeOutput'), false)
    assert.equal(toolEvents[2].commandSummary.length, 120, 'commandSummary is bounded to 120 chars')
    assert.equal(toolEvents[2].largeOutput, true)
    assert.deepEqual(Object.keys(toolEvents[2]).filter(key => key === 'commandSummary' || key === 'largeOutput').sort(), ['commandSummary', 'largeOutput'])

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

test('todo_gate audit whitelist: pendingIds bound to 8 x 64 chars, reason enum enforced (unknown omitted), unknown keys dropped, control ring only', () => {
  const log = createAuditLog()
  const recorded = log.recordTodoGate({
    sessionId: 's'.repeat(300),
    turn: 7,
    pendingIds: [
      't10', '', 42, null, '  t11  ',
      `id-${'x'.repeat(200)}`,
      ...Array.from({ length: 10 }, (_, i) => `t${100 + i}`),
    ],
    injected: true,
    reason: 'injected',
    prompt: 'SECRET_PROMPT',
    text: 'SECRET_TEXT',
    nested: { secret: true },
  })
  assert.equal(recorded.kind, 'todo_gate')
  assert.equal(recorded.sessionId.length, 128, 'sessionId is bounded to 128 chars')
  assert.equal(recorded.turn, 7)
  assert.equal(recorded.injected, true)
  assert.equal(recorded.reason, 'injected')
  assert.equal(recorded.pendingIds.length, 8, 'pendingIds are capped at 8')
  assert.equal(recorded.pendingIds[0], 't10')
  assert.equal(recorded.pendingIds[1], 't11', 'non-string/empty ids are dropped before capping')
  assert.equal(recorded.pendingIds[2].length, 64, 'each pending id is bounded to 64 chars')
  for (const dropped of ['prompt', 'text', 'nested']) {
    assert.equal(Object.hasOwn(recorded, dropped), false, `unknown key ${dropped} must be dropped`)
  }
  assert.equal(JSON.stringify(recorded).includes('SECRET'), false)

  // Unknown reasons are omitted instead of coerced to free text.
  const unknownReason = log.recordTodoGate({
    sessionId: 's1', turn: 2, pendingIds: ['t1'], injected: false, reason: 'free text reason',
  })
  assert.equal(Object.hasOwn(unknownReason, 'reason'), false)
  // Every in-enum skip reason survives; non-boolean injected coerces to false; bad turn is null.
  const skipped = log.recordTodoGate({
    sessionId: 's1', turn: 2.5, pendingIds: ['t1'], injected: 'yes', reason: 'already_nudged',
  })
  assert.equal(skipped.injected, false)
  assert.equal(skipped.turn, null)
  assert.equal(skipped.reason, 'already_nudged')
  const negativeTurn = log.recordTodoGate({ sessionId: 's1', turn: -1, pendingIds: [], injected: false, reason: 'aborted' })
  assert.equal(negativeTurn.turn, null)
  assert.deepEqual(negativeTurn.pendingIds, [])

  // todo_gate stays in the control ring and never in the tool_io ring.
  assert.equal(log.recent({ sessionId: 's1', kind: 'todo_gate' }).length, 3)
  assert.equal(log.recent({ kind: 'tool_io' }).length, 0)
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

test('guard large-output runtime hint: bash/execute > 8192 and read > 32768 append a hint block without touching value; tool_io records largeOutput and a redacted commandSummary', async () => {
  const handlers = new Map()
  const ctx = { logger: { warn() {} }, on(event, fn) { handlers.set(event, fn) } }
  const toolIoEvents = []
  const fakeAudit = { recordGuard() {}, recordToolIo(ev) { toolIoEvents.push(ev) } }
  applyGuard(ctx, {}, { auditLog: fakeAudit })
  const execHook = handlers.get('tools/execute')
  const agent = { session: { id: 'sess-large' } }

  // 1. bash above 8192 chars: one hint text block appended; value untouched;
  // commandSummary is first-line only, bounded to 120 chars and redacted.
  const bigBashText = 'o'.repeat(9000)
  const syntheticStripe = `${'sk_' + 'live_'}${'q'.repeat(24)}`
  const bashCommand = `STRIPE_API_KEY=${syntheticStripe} node scripts/report.mjs ${'z'.repeat(160)}\ntail -n 50 app.log`
  const bashResult = await execHook(
    { name: 'bash', arguments: { command: bashCommand }, agent },
    async () => ({ isError: false, value: { exitCode: 0, stdout: 'ok' }, content: [{ type: 'text', text: bigBashText }] }),
  )
  assert.deepEqual(bashResult.value, { exitCode: 0, stdout: 'ok' }, 'value (host schema) must stay untouched')
  assert.equal(bashResult.content.length, 2, 'exactly one hint block is appended')
  assert.equal(bashResult.content[0].text, bigBashText)
  assert.match(bashResult.content[1].text, /^\[easydev guard\] 本次 bash 输出较大（\d+ 字符 > 8192）；后续请只取所需片段（如 head\/grep\/sed -n 或先落盘再按需读取），避免上下文膨胀。$/u)
  assert.equal(bashResult.content[1].text.includes('已完整返回'), false)
  const bashIo = toolIoEvents.at(-1)
  assert.equal(bashIo.largeOutput, true)
  assert.equal(bashIo.commandSummary.length, 120)
  assert.equal(bashIo.commandSummary.includes('\n'), false, 'commandSummary keeps only the first line')
  assert.equal(bashIo.commandSummary.includes(syntheticStripe), false, 'commandSummary must be redacted')
  assert.equal(bashIo.commandSummary.includes('sk_live_'), false)
  assert.match(bashIo.commandSummary, /\[REDACTED:Stripe Key\]/u)

  // 2. execute shares the shell threshold.
  const execResult = await execHook(
    { name: 'execute', arguments: { cmd: 'npm test' }, agent },
    async () => ({ isError: false, value: { exitCode: 1 }, content: [{ type: 'text', text: 'e'.repeat(8300) }] }),
  )
  assert.equal(execResult.content.length, 2)
  assert.match(execResult.content[1].text, /^\[easydev guard\] 本次 execute 输出较大（\d+ 字符 > 8192）；后续请只取所需片段（如 head\/grep\/sed -n 或先落盘再按需读取），避免上下文膨胀。$/u)
  assert.equal(execResult.content[1].text.includes('已完整返回'), false)

  // 3. small output: no hint, no largeOutput field, commandSummary still recorded.
  const small = await execHook(
    { name: 'bash', arguments: { command: 'npm test' }, agent },
    async () => ({ isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'ok' }] }),
  )
  assert.equal(small.content.length, 1)
  const smallIo = toolIoEvents.at(-1)
  assert.equal(Object.hasOwn(smallIo, 'largeOutput'), false)
  assert.equal(smallIo.commandSummary, 'npm test')

  // 4. isError results never get a hint (even with a huge content array).
  const errored = await execHook(
    { name: 'bash', arguments: { command: 'npm test' }, agent },
    async () => ({ isError: true, value: { exitCode: 1 }, content: [{ type: 'text', text: 'x'.repeat(9000) }] }),
  )
  assert.equal(errored.content.length, 1)
  const errIo = toolIoEvents.at(-1)
  assert.equal(errIo.isError, true)
  assert.equal(Object.hasOwn(errIo, 'largeOutput'), false)

  // 5. read uses the wider 32768 threshold and the limit/offset hint variant.
  const readSmall = await execHook(
    { name: 'read', arguments: { file_path: 'src/app.js' }, agent },
    async () => ({ isError: false, value: { returnedLines: 100 }, content: [{ type: 'text', text: 'r'.repeat(20_000) }] }),
  )
  assert.equal(readSmall.content.length, 1, '20000 chars stays under the read threshold')
  const readBig = await execHook(
    { name: 'read', arguments: { file_path: 'src/app.js' }, agent },
    async () => ({ isError: false, value: { returnedLines: 400 }, content: [{ type: 'text', text: 'r'.repeat(33_000) }] }),
  )
  assert.equal(readBig.content.length, 2)
  assert.match(readBig.content[1].text, /^\[easydev guard\] 本次 read 输出较大（\d+ 字符 > 32768）；后续请只取所需片段（使用 limit\/offset 或更窄的 pattern），避免上下文膨胀。$/u)
  assert.equal(readBig.content[1].text.includes('已完整返回'), false)
  const readIo = toolIoEvents.at(-1)
  assert.equal(readIo.largeOutput, true)
  assert.equal(Object.hasOwn(readIo, 'commandSummary'), false, 'non-shell tools never record a command summary')
  assert.equal(Object.hasOwn(readIo, 'path'), false, 'no path ever lands in tool_io')

  // 6. A result without a content array is never modified (value stays as-is).
  const valueOnly = await execHook(
    { name: 'bash', arguments: { command: 'npm test' }, agent },
    async () => ({ isError: false, value: { exitCode: 0, stdout: 'v'.repeat(9000) } }),
  )
  assert.equal(Object.hasOwn(valueOnly, 'content'), false)
  const valueOnlyIo = toolIoEvents.at(-1)
  assert.equal(Object.hasOwn(valueOnlyIo, 'largeOutput'), false)
  assert.equal(valueOnlyIo.modelCharsSource, 'estimated')
})

test('guard large-output boundary thresholds (8192/8193, 32768/32769), grep/glob/read_image variants, error envelopes, and missing rule pack', async () => {
  const handlers = new Map()
  const ctx = { logger: { warn() {} }, on(event, fn) { handlers.set(event, fn) } }
  const toolIoEvents = []
  const fakeAudit = { recordGuard() {}, recordToolIo(ev) { toolIoEvents.push(ev) } }
  applyGuard(ctx, {}, { auditLog: fakeAudit })
  const execHook = handlers.get('tools/execute')
  const agent = { session: { id: 'sess-boundary' } }

  // `modelChars` is the serialized `content` length; build text so the boundary
  // lands exactly on the threshold (hint only when strictly greater).
  const jsonChars = text => JSON.stringify([{ type: 'text', text }]).length
  const textAtModelChars = target => 'o'.repeat(target - jsonChars(''))
  assert.equal(jsonChars(textAtModelChars(8192)), 8192)
  assert.equal(jsonChars(textAtModelChars(8193)), 8193)

  const bashAt = async target => execHook(
    { name: 'bash', arguments: { command: 'npm test' }, agent },
    async () => ({ isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: textAtModelChars(target) }] }),
  )
  const bash8192 = await bashAt(8192)
  assert.equal(bash8192.content.length, 1, '8192 chars stays below the bash hint')
  assert.equal(Object.hasOwn(toolIoEvents.at(-1), 'largeOutput'), false)
  const bash8193 = await bashAt(8193)
  assert.equal(bash8193.content.length, 2, '8193 chars crosses the bash threshold')
  assert.match(bash8193.content[1].text, /^\[easydev guard\] 本次 bash 输出较大（8193 字符 > 8192）；后续请只取所需片段（如 head\/grep\/sed -n 或先落盘再按需读取），避免上下文膨胀。$/u)
  assert.equal(bash8193.content[1].text.includes('已完整返回'), false)
  assert.equal(toolIoEvents.at(-1).largeOutput, true)

  const readAt = async target => execHook(
    { name: 'read', arguments: { file_path: 'src/app.js' }, agent },
    async () => ({ isError: false, value: { returnedLines: 1 }, content: [{ type: 'text', text: textAtModelChars(target) }] }),
  )
  const read32768 = await readAt(32768)
  assert.equal(read32768.content.length, 1, '32768 chars stays below the read hint')
  const read32769 = await readAt(32769)
  assert.equal(read32769.content.length, 2, '32769 chars crosses the read threshold')
  assert.match(read32769.content[1].text, /^\[easydev guard\] 本次 read 输出较大（32769 字符 > 32768）；后续请只取所需片段（使用 limit\/offset 或更窄的 pattern），避免上下文膨胀。$/u)
  assert.equal(read32769.content[1].text.includes('已完整返回'), false)

  // grep / glob / read_image share the 32768 threshold and the limit/offset/pattern hint.
  for (const tool of ['grep', 'glob', 'read_image']) {
    const toolArgs = tool === 'read_image' ? { file_path: 'assets/pic.png' } : { pattern: 'TODO', path: 'src' }
    const res = await execHook(
      { name: tool, arguments: toolArgs, agent },
      async () => ({ isError: false, value: {}, content: [{ type: 'text', text: textAtModelChars(32769) }] }),
    )
    assert.equal(res.content.length, 2, `${tool} must append the hint above 32768 chars`)
    assert.match(
      res.content[1].text,
      new RegExp(`^\\[easydev guard\\] 本次 ${tool} 输出较大（32769 字符 > 32768）；后续请只取所需片段（使用 limit/offset 或更窄的 pattern），避免上下文膨胀。$`, 'u'),
    )
    assert.equal(res.content[1].text.includes('已完整返回'), false)
    assert.equal(toolIoEvents.at(-1).largeOutput, true)
  }

  // An error envelope (`isError: true` or an `error: true` flag) never gets the hint.
  const errorFlag = await execHook(
    { name: 'bash', arguments: { command: 'npm test' }, agent },
    async () => ({ error: true, value: { exitCode: 1 }, content: [{ type: 'text', text: textAtModelChars(9000) }] }),
  )
  assert.equal(errorFlag.content.length, 1, 'an `error: true` envelope never gets a hint')
  assert.equal(Object.hasOwn(toolIoEvents.at(-1), 'largeOutput'), false)

  // Missing rule pack (loadRulePack throws): fail-closed withholding, no
  // commandSummary in tool_io, and nothing throws.
  const noPackHandlers = new Map()
  const noPackCtx = { logger: { warn() {} }, on(event, fn) { noPackHandlers.set(event, fn) } }
  const noPackIo = []
  const noPackAudit = { recordGuard() {}, recordToolIo(ev) { noPackIo.push(ev) } }
  applyGuard(noPackCtx, {}, {
    auditLog: noPackAudit,
    loadRulePack: () => { throw new Error('pack unavailable') },
  })
  const noPackHook = noPackHandlers.get('tools/execute')
  const noPackResult = await noPackHook(
    { name: 'bash', arguments: { command: 'npm test' }, agent },
    async () => ({ isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: textAtModelChars(9000) }] }),
  )
  assert.equal(noPackResult.isError, true, 'a missing rule pack fails closed with a withheld result')
  const noPackEvent = noPackIo.at(-1)
  assert.equal(Object.hasOwn(noPackEvent, 'commandSummary'), false, 'commandSummary is omitted without a rule pack')
  assert.equal(Object.hasOwn(noPackEvent, 'largeOutput'), false)
})

test('compaction telemetry: maps host compaction/* events into bounded audit records', () => {
  assert.equal(compactionAuditEvent('s1', { type: 'tool/result' }), null)
  assert.equal(compactionAuditEvent('s1', { type: 'compaction' }), null)
  assert.equal(compactionAuditEvent('s1', null), null)

  assert.deepEqual(compactionAuditEvent('s1', {
    type: 'compaction/start',
    payload: { compactionId: 'c1', sourceCommandId: 'cmd-7', turn: 4 },
  }), {
    kind: 'compaction', sessionId: 's1', event: 'start', compactionId: 'c1', turn: 4, sourceCommandId: 'cmd-7',
  })
  assert.deepEqual(compactionAuditEvent('s1', {
    type: 'compaction/summary',
    payload: {
      compactionId: 'c1',
      shadowedRange: [1, 8],
      shadowedSeqs: [1, 2, 3],
      shadowedTokenCount: 4200,
      omittedSeqs: [9],
      toolResultLimits: { a: 1 },
    },
  }), {
    kind: 'compaction', sessionId: 's1', event: 'summary', compactionId: 'c1', turn: null,
    shadowedCount: 3, shadowedTokenCount: 4200, omittedCount: 1,
  })
  assert.deepEqual(compactionAuditEvent('s1', {
    type: 'compaction/end',
    payload: { compactionId: 'c1', sourceCommandId: 'cmd-7', turn: 4, error: 'ABORTED' },
  }), {
    kind: 'compaction', sessionId: 's1', event: 'end', compactionId: 'c1', turn: 4,
    sourceCommandId: 'cmd-7', error: 'ABORTED',
  })
  assert.deepEqual(compactionAuditEvent('s1', {
    type: 'compaction/prune',
    payload: { shadowedRange: [2, 3], shadowedSeqs: [1, 2], shadowedTokenCount: 900 },
  }), {
    kind: 'compaction', sessionId: 's1', event: 'prune', compactionId: null, turn: null,
    shadowedCount: 2, shadowedTokenCount: 900,
  })
  // `error` is code-shaped whitelist only: code values are kept, free text
  // (paths / error messages) is omitted from the audit record.
  assert.deepEqual(compactionAuditEvent('s1', {
    type: 'compaction/end',
    payload: { compactionId: 'c1', error: 'E_CONTEXT_OVERFLOW' },
  }), {
    kind: 'compaction', sessionId: 's1', event: 'end', compactionId: 'c1', turn: null, error: 'E_CONTEXT_OVERFLOW',
  })
  const freeTextError = compactionAuditEvent('s1', {
    type: 'compaction/end',
    payload: { compactionId: 'c1', turn: 2, error: 'failed at /Users/x/secret: token=abc' },
  })
  assert.equal(Object.hasOwn(freeTextError, 'error'), false, 'free-text compaction errors must be dropped')
  assert.equal(JSON.stringify(freeTextError).includes('/Users/x/secret'), false)
  // Unknown compaction subtypes and payload-less (top-level) events degrade safely.
  assert.deepEqual(compactionAuditEvent('s1', { type: 'compaction/unknown' }), {
    kind: 'compaction', sessionId: 's1', event: 'other', compactionId: null, turn: null,
  })
  assert.deepEqual(compactionAuditEvent(undefined, { type: 'compaction/start', compactionId: 'c9' }), {
    kind: 'compaction', sessionId: null, event: 'start', compactionId: 'c9', turn: null,
  })
})

test('compaction audit + telemetry wiring: whitelist bounds every field and session/event records under the session', () => {
  const log = createAuditLog()
  const recorded = log.recordCompaction({
    sessionId: 's-wl',
    event: 'summary',
    compactionId: 'c'.repeat(300),
    sourceCommandId: 's'.repeat(300),
    turn: 3.9,
    error: 'failed at /Users/x/secret: SENTINEL_COMPACTION_ERROR',
    shadowedCount: -1,
    shadowedTokenCount: 12.7,
    omittedCount: '3',
    secretExtra: 'SENTINEL_COMPACTION_SECRET',
    prompt: 'SENTINEL_PROMPT',
  })
  assert.equal(recorded.kind, 'compaction')
  assert.equal(recorded.sessionId, 's-wl')
  assert.equal(recorded.event, 'summary')
  assert.equal(recorded.compactionId.length, 128)
  assert.equal(recorded.sourceCommandId.length, 128)
  assert.equal(recorded.turn, 3)
  assert.equal(Object.hasOwn(recorded, 'error'), false, 'free-text errors are dropped by the code whitelist')
  assert.equal(JSON.stringify(recorded).includes('/Users/x/secret'), false)
  assert.equal(JSON.stringify(recorded).includes('SENTINEL_COMPACTION_ERROR'), false)
  assert.equal(recorded.shadowedTokenCount, 12)
  assert.equal(Object.hasOwn(recorded, 'shadowedCount'), false, 'negative counts are dropped')
  assert.equal(Object.hasOwn(recorded, 'omittedCount'), false, 'string counts are never coerced')
  assert.equal(JSON.stringify(recorded).includes('SENTINEL_COMPACTION_SECRET'), false)
  assert.equal(JSON.stringify(recorded).includes('SENTINEL_PROMPT'), false)
  // Code-shaped `error` values are kept; oversized ones exceed the 64-char bound.
  assert.equal(
    log.recordCompaction({ sessionId: 's-wl', event: 'end', error: 'E_CONTEXT_OVERFLOW' }).error,
    'E_CONTEXT_OVERFLOW',
  )
  const oversizedError = log.recordCompaction({ sessionId: 's-wl', event: 'end', error: `E_${'X'.repeat(80)}` })
  assert.equal(Object.hasOwn(oversizedError, 'error'), false, 'code-shaped errors are bounded to 64 chars')
  assert.equal(log.recordCompaction({ sessionId: 's-wl', event: 'bogus' }).event, 'other')
  assert.equal(log.recent({ sessionId: 's-wl', kind: 'compaction' }).length, 4)
  assert.equal(log.recent({ kind: 'compaction' }).length, 4)
  assert.equal(log.recent({ kind: 'tool_io' }).length, 0, 'compaction stays out of the tool_io ring')
  assert.equal(log.recent({ kind: 'guard' }).length, 0)

  // `apply()` wires the host `session/event` hook to the audit log.
  const handlers = new Map()
  const services = new Map([['storage', createMemoryStorage()]])
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    on(event, fn) { handlers.set(event, fn); return () => {} },
    effect() {},
    logger: { warn() {} },
  }
  const auditLog = createAuditLog()
  services.set('easydevAuditLog', auditLog)
  applyConfig(ctx, DEFAULT_CONFIG)
  services.set('easydevStateStore', createStateStore(ctx, { activeHandles: new Map() }))
  services.set('easydevService', createEasyDevService(ctx))
  applyRoleDelegation(ctx)
  const onSessionEvent = handlers.get('session/event')
  assert.equal(typeof onSessionEvent, 'function', 'apply() must register a session/event listener')
  onSessionEvent({ id: 'sess-x' }, {
    type: 'compaction/summary',
    payload: { compactionId: 'c1', shadowedSeqs: [1, 2], shadowedTokenCount: 4200, omittedSeqs: [3] },
  })
  const compactionEvents = auditLog.recent({ sessionId: 'sess-x', kind: 'compaction' })
  assert.equal(compactionEvents.length, 1)
  assert.equal(compactionEvents[0].event, 'summary')
  assert.equal(compactionEvents[0].compactionId, 'c1')
  assert.equal(compactionEvents[0].shadowedCount, 2)
  assert.equal(compactionEvents[0].omittedCount, 1)
  assert.equal(compactionEvents[0].shadowedTokenCount, 4200)

  // Non-compaction events are ignored and a throwing audit log never escapes.
  onSessionEvent({ id: 'sess-x' }, { type: 'message/appended' })
  assert.equal(auditLog.recent({ sessionId: 'sess-x', kind: 'compaction' }).length, 1)
  services.set('easydevAuditLog', { recordCompaction() { throw new Error('audit down') } })
  assert.doesNotThrow(() => onSessionEvent({ id: 'sess-x' }, { type: 'compaction/end', payload: { compactionId: 'c2', turn: 5 } }))
  assert.doesNotThrow(() => onSessionEvent(undefined, { type: 'compaction/start' }))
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
  let caseBNextCalls = 0
  let caseBDshAborted = false
  const mixedDelegation = {
    getAuditLog: () => auditLog,
    hasAgyPendingOrActive: () => true,
    collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
    consumeDshSettlement: () => false,
    recordDshSettlementDelivery: () => {},
    countActiveDsh: async () => 1,
    activeDshSummaries: () => [dshRow],
    activeAgySummaries: () => [agyRow],
    waitDshSettlementSignal: ({ signal }) => new Promise(() => {
      signal?.addEventListener?.('abort', () => { caseBDshAborted = true }, { once: true })
    }),
    waitAnyAgy: async () => ({ timedOut: true, results: [], remaining: 0, running: [agyRow] }),
  }
  const execMw2 = createUnifiedControlMiddleware({ delegation: mixedDelegation })
  const contentMw2 = createUnifiedControlContentMiddleware({ delegation: mixedDelegation })
  const exec2 = { name: 'wait_agent', arguments: { timeout_ms: 30_000 }, agent: { session: { id: 'parent-1' } } }
  const rawResult2 = await execMw2(exec2, () => { caseBNextCalls += 1; return new Promise(() => {}) }) // agy wins; next() must not be called
  assert.equal(caseBNextCalls, 0)
  assert.equal(caseBDshAborted, true)
  assert.deepEqual(rawResult2.value, { timedOut: true })
  const decision2 = await contentMw2(exec2, rawResult2, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
  const parsedPayload = JSON.parse(decision2.content[0].text)
  assert.equal(parsedPayload.timedOut, true)
  assert.equal(parsedPayload.runningAgy.length, 1)
  assert.equal(parsedPayload.runningDsh.length, 1)
  assert.equal(parsedPayload.runningDsh[0].name, 'dev-1')

  // Case C: mixed race where DSH signal times out first -> 0 calls to next(), must attach runningAgy + runningDsh AND emit mixed wait_cycle
  let caseCNextCalls = 0
  let caseCAgyAborted = false
  const mixedDshFirstDelegation = {
    getAuditLog: () => auditLog,
    hasAgyPendingOrActive: () => true,
    collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
    consumeDshSettlement: () => false,
    recordDshSettlementDelivery: () => {},
    countActiveDsh: async () => 1,
    activeDshSummaries: () => [dshRow],
    activeAgySummaries: () => [agyRow],
    waitDshSettlementSignal: async () => ({ settled: false, timedOut: true, aborted: false }),
    waitAnyAgy: ({ signal }) => new Promise(() => {
      signal?.addEventListener?.('abort', () => { caseCAgyAborted = true }, { once: true })
    }), // agy never resolves; DSH signal timeout wins
  }
  const execMw3 = createUnifiedControlMiddleware({ delegation: mixedDshFirstDelegation })
  const contentMw3 = createUnifiedControlContentMiddleware({ delegation: mixedDshFirstDelegation })
  const exec3 = { name: 'wait_agent', arguments: { timeout_ms: 30_000 }, agent: { session: { id: 'parent-1' } } }
  const rawResult3 = await execMw3(exec3, async () => {
    caseCNextCalls += 1
    return {
      isError: false,
      value: { timedOut: true },
      content: [{ type: 'text', text: 'dsh timed out' }],
    }
  })
  assert.equal(caseCNextCalls, 0)
  assert.equal(caseCAgyAborted, true)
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
  const overflowFiles = []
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
    const brokenJson = '{"title":"Regex Design","summary":"Use regex \\d+ matcher","recommendation":"Keep it simple","non_goals":[],"validation_boundary":"entry","change_manifest":[],"design":"matcher body","acceptance":["Matches digit sequences safely"],"open_questions":["Q1"],"blockedQuestions":[{"question":"Need user pick"}]}'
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
    assert.equal(agySettlements[0].designOutputOutcome, 'written')

    // 2. Round 2 via handleAgyContinue inherits outputTarget + ownsOutputPath=true -> overwrites with v2
    clock += 60_000
    const d2 = await delegation.handleAgyContinue(parent, { runId: d1.value.runId, prompt: 'Update to v2' })
    assert.equal(d2.isError, false, JSON.stringify(d2.error ?? {}))
    clients[1].finish(JSON.stringify({
      title: 'Regex Design v2',
      summary: 'v2 summary',
      recommendation: 'v2 rec',
      non_goals: [],
      validation_boundary: 'entry',
      change_manifest: [],
      design: 'matcher v2',
      acceptance: ['Matches v2 pattern'],
      open_questions: [],
    }))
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
    clients[2].finish(JSON.stringify({
      title: 'Round 1',
      summary: 'round 1 attempt',
      recommendation: 'rec',
      non_goals: [],
      validation_boundary: 'entry',
      change_manifest: [],
      design: 'body',
      acceptance: ['Preserves existing file on conflict'],
      open_questions: [],
    }))
    const we1 = await delegation.handleAgyWait(parent, { runId: e1.value.runId })
    assert.equal(we1.value.terminal, true)
    assert.ok(we1.value.warnings.some(w => w.includes('DESIGN_OUTPUT_WRITE_FAILED (EEXIST)')))
    assert.equal(readFileSync(join(ws, 'scratch/pre/design.md'), 'utf8'), 'ORIGINAL_DO_NOT_TOUCH\n')
    const e2 = await delegation.handleAgyContinue(parent, { runId: e1.value.runId, prompt: 'Round 2 still must not overwrite' })
    assert.equal(e2.isError, false)
    clients[3].finish(JSON.stringify({
      title: 'Round 2',
      summary: 'round 2 attempt',
      recommendation: 'rec2',
      non_goals: [],
      validation_boundary: 'entry',
      change_manifest: [],
      design: 'body',
      acceptance: ['Still preserves existing file on round 2'],
      open_questions: [],
    }))
    const we2 = await delegation.handleAgyWait(parent, { runId: e2.value.runId })
    assert.equal(we2.value.terminal, true)
    assert.ok(we2.value.warnings.some(w => w.includes('DESIGN_OUTPUT_WRITE_FAILED (EEXIST)')))
    assert.equal(readFileSync(join(ws, 'scratch/pre/design.md'), 'utf8'), 'ORIGINAL_DO_NOT_TOUCH\n')

    // 4. Truncated >16 KiB malformed JSON -> salvages the raw output as a
    // clearly bannered draft at outputPath (structured stays `ok: false`) while
    // the oversized raw text still spills to overflowPath for the wait payload.
    const t1 = await delegation.dispatchRole(parent, 'design', { prompt: 'Truncated output', outputPath: 'scratch/trunc/design.md' })
    assert.equal(t1.isError, false)
    const truncatedRaw = `{"summary":"${'x'.repeat(20_000)}`
    clients[4].finish(truncatedRaw)
    const wt1 = await delegation.handleAgyWait(parent, { runId: t1.value.runId })
    assert.equal(wt1.value.terminal, true)
    assert.ok(wt1.value.warnings.some(w => w.includes('DESIGN_OUTPUT_TRUNCATED')))
    assert.equal(wt1.value.outputPath, 'scratch/trunc/design.md')
    assert.equal(wt1.value.designOutputTruncated, true)
    assert.equal(wt1.value.structured.ok, false)
    const truncDisk = readFileSync(join(ws, 'scratch/trunc/design.md'), 'utf8')
    assert.match(truncDisk, /设计输出（截断稿 · 仅供回收）/u)
    assert.match(truncDisk, /DESIGN_OUTPUT_TRUNCATED/u)
    assert.match(truncDisk, /不能作为冻结设计/u)
    assert.ok(truncDisk.includes(truncatedRaw), 'raw output is embedded verbatim in the salvaged draft')
    assert.equal(typeof wt1.value.overflowPath, 'string')
    assert.ok(existsSync(wt1.value.overflowPath))
    overflowFiles.push(wt1.value.overflowPath)
    assert.equal(auditLog.recent({ sessionId: 'p-agy-design', kind: 'settlement' }).at(-1).designOutputOutcome, 'truncated_salvaged')

    // 5. Continuation round overwrites its own salvaged draft (ownsOutputPath=true).
    const t2 = await delegation.handleAgyContinue(parent, { runId: t1.value.runId, prompt: 'Truncated retry' })
    assert.equal(t2.isError, false)
    const retryRaw = `{"summary":"${'y'.repeat(20_000)}`
    clients[5].finish(retryRaw)
    const wt2 = await delegation.handleAgyWait(parent, { runId: t2.value.runId })
    assert.equal(wt2.value.terminal, true)
    assert.equal(wt2.value.designOutputTruncated, true)
    assert.equal(wt2.value.outputPath, 'scratch/trunc/design.md')
    overflowFiles.push(wt2.value.overflowPath)
    const retryDisk = readFileSync(join(ws, 'scratch/trunc/design.md'), 'utf8')
    assert.ok(retryDisk.includes(retryRaw), 'round 2 overwrites the round-1 truncated draft')
    assert.equal(retryDisk.includes(truncatedRaw), false)
    assert.equal(auditLog.recent({ sessionId: 'p-agy-design', kind: 'settlement' }).at(-1).designOutputOutcome, 'truncated_salvaged')

    // 6. Truncated output onto an existing file with different content (EEXIST):
    // both warnings are recorded, the existing file stays untouched, outcome `truncated`.
    mkdirSync(join(ws, 'scratch/trunc-pre'), { recursive: true })
    writeFileSync(join(ws, 'scratch/trunc-pre/design.md'), 'KEEP_ORIGINAL\n', 'utf8')
    const t3 = await delegation.dispatchRole(parent, 'design', { prompt: 'Truncated onto existing file', outputPath: 'scratch/trunc-pre/design.md' })
    assert.equal(t3.isError, false)
    clients[6].finish(`{"summary":"${'w'.repeat(20_000)}`)
    const wt3 = await delegation.handleAgyWait(parent, { runId: t3.value.runId })
    assert.equal(wt3.value.terminal, true)
    assert.ok(wt3.value.warnings.some(w => w.includes('DESIGN_OUTPUT_TRUNCATED')))
    assert.ok(wt3.value.warnings.some(w => w.includes('DESIGN_OUTPUT_WRITE_FAILED (EEXIST)')))
    assert.equal(wt3.value.outputPath, undefined, 'no draft path is reported when the salvage write fails')
    assert.equal(readFileSync(join(ws, 'scratch/trunc-pre/design.md'), 'utf8'), 'KEEP_ORIGINAL\n')
    overflowFiles.push(wt3.value.overflowPath)

    // Settlement outcomes across all rounds: written / write_failed / truncated_salvaged / truncated.
    const outcomes = auditLog.recent({ sessionId: 'p-agy-design', kind: 'settlement' })
      .map(event => event.designOutputOutcome)
    assert.deepEqual(outcomes, [
      'written',
      'written',
      'write_failed',
      'write_failed',
      'truncated_salvaged',
      'truncated_salvaged',
      'truncated',
    ])
  } finally {
    rmSync(ws, { recursive: true, force: true })
    for (const overflowFile of overflowFiles) {
      if (typeof overflowFile === 'string' && overflowFile !== '') rmSync(overflowFile, { force: true })
    }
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

test('T4: settlement whitelists agy deniedPermissionCount/tokens/toolKindCounts and keeps DSH key set unchanged', () => {
  const DSH_SETTLEMENT_KEYS_SORTED = [
    'childId', 'designOutputOutcome', 'durationMs', 'effectiveReasoningEffort', 'failureKind', 'kind', 'model',
    'outputChars', 'provider', 'requestedReasoningEffort', 'role', 'runner', 'sessionId',
    'specApprovalOutcome', 'status', 'stopReason', 'todoId', 'toolCallCount', 'ts',
    'turnSeq', 'verdict',
  ]
  const log = createAuditLog()

  // agy settlement: valid values kept, unknown keys / invalid types / non-positive
  // tool-kind counts dropped, token/key values floored to non-negative integers.
  const agy = log.recordSettlement({
    sessionId: 's1',
    childId: 'agy-dev-1',
    role: 'dev',
    runner: 'agy',
    provider: 'agy',
    status: 'completed',
    deniedPermissionCount: 2,
    tokens: {
      input: 100,
      output: 20.9,
      cachedRead: 3,
      cachedWrite: 0,
      thought: 7,
      total: 130,
      secretTokens: 999,
      bogus: '42',
    },
    toolKindCounts: {
      read: 2,
      execute: 1.9,
      other: 1,
      move: 0,
      edit: -1,
      delete: '3',
      bogusKind: 4,
    },
    prompt: 'SECRET_PROMPT',
    file_path: '/etc/shadow',
  })
  assert.equal(agy.deniedPermissionCount, 2)
  assert.deepEqual(agy.tokens, { input: 100, output: 20, cachedRead: 3, cachedWrite: 0, thought: 7, total: 130 })
  assert.deepEqual(agy.toolKindCounts, { read: 2, execute: 1, other: 1 })
  assert.equal(Object.hasOwn(agy.tokens, 'secretTokens'), false)
  assert.equal(Object.hasOwn(agy.toolKindCounts, 'bogusKind'), false)
  assert.equal(Object.hasOwn(agy, 'prompt'), false)
  assert.equal(Object.hasOwn(agy, 'file_path'), false)

  // Empty / invalid value bags and negative counts omit the optional keys entirely.
  const empty = log.recordSettlement({
    sessionId: 's1',
    runner: 'agy',
    status: 'completed',
    deniedPermissionCount: -1,
    tokens: { secretTokens: 5 },
    toolKindCounts: { move: 0, bogusKind: 1 },
  })
  for (const key of ['deniedPermissionCount', 'tokens', 'toolKindCounts']) {
    assert.equal(Object.hasOwn(empty, key), false, `empty agy telemetry must omit ${key}`)
  }

  // DSH settlement (no agy fields) keeps the byte-identical fixed key set.
  const dsh = log.recordSettlement({
    sessionId: 's1',
    childId: 'dsh-1',
    todoId: 't1',
    role: 'dev',
    runner: 'dsh_subagent',
    provider: 'dsh',
    model: 'm1',
    requestedReasoningEffort: 'high',
    effectiveReasoningEffort: 'high',
    turnSeq: 1,
    status: 'completed',
    stopReason: 'end_turn',
    failureKind: null,
    verdict: null,
    durationMs: 10,
    toolCallCount: 2,
    outputChars: 100,
    specApprovalOutcome: 'none',
    designOutputOutcome: null,
  })
  assert.deepEqual(Object.keys(dsh).sort(), DSH_SETTLEMENT_KEYS_SORTED)
  for (const key of ['deniedPermissionCount', 'tokens', 'toolKindCounts']) {
    assert.equal(Object.hasOwn(dsh, key), false)
  }
})


test('P1: normalizeDesignBodyMarkdown demotes headings outside fences, ignores code comments, and warns on collisions and same-parent duplicates only', () => {
  const raw = [
    '## 冻结施工规格',
    '保留正文字段内容，不可删除。',
    '### 接口 A（一）',
    '#### 错误码',
    '```bash',
    '# bash comment must stay untouched',
    '## another comment',
    '```',
    '### 接口 A（二）',
    '#### 错误码',
    '~~~python',
    '# python comment must stay untouched',
    '~~~',
    '### 接口 A（一）',
    '## 分组 C',
    '### 边界条件',
    '#### 边界条件',
  ].join('\n')

  const { markdown, warnings } = normalizeDesignBodyMarkdown(raw)
  assert.match(markdown, /^#### 冻结施工规格$/mu)
  assert.match(markdown, /^#### 接口 A（一）$/mu)
  assert.match(markdown, /^#### 接口 A（二）$/mu)
  assert.match(markdown, /保留正文字段内容，不可删除。/u)
  assert.match(markdown, /^# bash comment must stay untouched$/mu)
  assert.match(markdown, /^## another comment$/mu)
  assert.match(markdown, /^# python comment must stay untouched$/mu)
  assert.ok(warnings.some(w => w.includes('DESIGN_HEADING_COLLISION') && w.includes('冻结施工规格')))
  assert.ok(warnings.some(w => w.includes('DESIGN_DUPLICATE_HEADING') && w.includes('接口 A（一）')))
  assert.ok(warnings.some(w => w.includes('DESIGN_DUPLICATE_HEADING') && w.includes('边界条件')), '### and #### with same title under same parent both demote to #### and must warn')
  // Parenthetical qualifiers stay distinct (`接口 A（一）` vs `接口 A（二）`) and cross-parent subheadings (`#### 错误码`) must NOT warn.
  assert.equal(warnings.some(w => w.includes('接口 A（二）')), false)
  assert.equal(warnings.some(w => w.includes('错误码')), false)

  // Renderer section titles with parenthetical qualifiers still hit the collision set.
  const sectionTitles = normalizeDesignBodyMarkdown('### 显式非目标（non_goals）\n### 摘要（summary）\n')
  assert.match(sectionTitles.markdown, /^#### 显式非目标（non_goals）$/mu)
  assert.ok(sectionTitles.warnings.some(w => w.includes('DESIGN_HEADING_COLLISION') && w.includes('显式非目标（non_goals）')))
  assert.ok(sectionTitles.warnings.some(w => w.includes('DESIGN_HEADING_COLLISION') && w.includes('摘要（summary）')))
  assert.equal(sectionTitles.warnings.some(w => w.includes('DESIGN_DUPLICATE_HEADING')), false)

  const rendered = renderDesignMarkdown({
    title: 'Demo',
    summary: 'Short summary.',
    recommendation: 'Do X.',
    non_goals: [],
    validation_boundary: 'CLI only',
    change_manifest: [],
    design: raw,
    acceptance: ['Preserves body text without deleting content'],
    decisions: [],
    risks: [],
    open_questions: [],
    references: [],
    alternatives: [],
  }, { version: 1, frozenAt: '2026-12-31T00:00:00.000Z' })
  assert.ok(rendered.warnings.length >= 3)
  assert.equal(rendered.markdown.includes('### 验收标准（acceptance）'), true)
  assert.equal(rendered.markdown.includes('### 闭合 E2E 测试计划'), false)
  assert.equal(rendered.markdown.includes('### 可达风险（risks）'), false, 'empty risks section is omitted')
  assert.equal(rendered.markdown.includes('### 未决问题（open_questions）'), true, 'open_questions section is always kept')
})

test('P1: inspectDesignMarkdown detects version line variants, duplicate frozen blocks without double warning, same-parent duplicates, missing acceptance, and >16KB soft cap', () => {
  const clean = [
    '版本：V2｜冻结时间: 2026-12-31T00:00:00Z',
    '',
    '## 冻结施工规格',
    '### 接口 A（一）',
    '#### 错误码',
    '### 接口 A（二）',
    '#### 错误码',
    '### 验收标准',
    '- 可观测行为保持一致',
  ].join('\n')
  const ok = inspectDesignMarkdown(clean)
  assert.equal(ok.hasVersionHeader, true, 'full-width colon and uppercase V must be accepted')
  assert.deepEqual(ok.warnings, [])

  assert.equal(inspectDesignMarkdown('**版本: v1｜冻结时间: 2026-12-31T00:00:00Z**\n').hasVersionHeader, false, 'markdown bold wrapper is not a valid version header')

  const noisy = [
    '# Missing version line',
    '## 冻结施工规格',
    '### 契约',
    '### 契约',
    '## 冻结施工规格',
    'x'.repeat(DESIGN_SOFT_CAP_FULL_BYTES + 128),
  ].join('\n')
  const bad = inspectDesignMarkdown(noisy)
  assert.equal(bad.hasVersionHeader, false)
  assert.ok(bad.warnings.some(w => w.includes('重复标题「契约」')))
  assert.ok(bad.warnings.some(w => w.includes('顶层「## 冻结施工规格」块')))
  assert.equal(bad.warnings.some(w => w.includes('重复标题「冻结施工规格」')), false, 'duplicate top frozen block must not emit a redundant generic duplicate warning')
  assert.ok(bad.warnings.some(w => w.includes('DESIGN_MISSING_ACCEPTANCE')))
  assert.ok(bad.warnings.some(w => w.includes('DESIGN_OUTPUT_SOFT_CAP') && w.includes('Top-3 分节：')))
})

test('P1: DSH and agy end-to-end warning wiring (soft cap, heading collisions, and DSH continuation version-header guard)', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-dsh-p1-'))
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
    const { delegation } = makeDelegationHarness({ subagents })
    const parent = { session: { id: 'sess-dsh-p1', header: { cwd: ws } } }

    const res = await delegation.dispatchRole(parent, 'design', {
      prompt: 'Design feature',
      name: 'designer-p1',
      outputPath: 'scratch/p1/design.md',
    })
    assert.equal(res.isError, false)
    const childId = res.value.childId

    // Round 1: valid write with duplicate sibling heading + >16KB soft cap -> written + both warnings in notice
    const v1Content = [
      '版本: v1｜冻结时间: 2026-12-31T00:00:00Z',
      '',
      '## 冻结施工规格',
      '### 契约',
      'A'.repeat(DESIGN_SOFT_CAP_FULL_BYTES + 64),
      '### 契约',
      'B',
      '### 验收标准',
      '- 输出符合契约',
    ].join('\n')
    await delegation.onSubagentEnd({
      id: childId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: v1Content }],
    })
    assert.equal(readFileSync(join(ws, 'scratch', 'p1', 'design.md'), 'utf8'), v1Content)

    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const wait1 = await contentMw(
      { name: 'wait_agent', agent: parent },
      { isError: false, value: { timedOut: false } },
      async () => ({ kind: 'accept', content: [{ type: 'text', text: 'settled' }] }),
    )
    assert.ok(wait1.content.some(c => (
      c.text.includes('[easydev_design_output]')
      && c.text.includes('告警：')
      && c.text.includes('重复标题「契约」')
      && c.text.includes('DESIGN_OUTPUT_SOFT_CAP')
      && c.text.includes('Top-3 分节：')
    )))

    // Round 2: short reply missing version header -> refuse overwrite, keep v1 intact
    await delegation.onSubagentStart({ id: childId })
    await delegation.onSubagentEnd({
      id: childId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '好的，已按审查意见确认。' }],
    })
    assert.equal(readFileSync(join(ws, 'scratch', 'p1', 'design.md'), 'utf8'), v1Content)

    const wait2 = await contentMw(
      { name: 'wait_agent', agent: parent },
      { isError: false, value: { timedOut: false } },
      async () => ({ kind: 'accept', content: [{ type: 'text', text: 'settled' }] }),
    )
    assert.ok(wait2.content.some(c => c.text.includes('MISSING_VERSION_HEADER')))

    // Round 3: full-width colon + uppercase V version header -> allowed to overwrite
    const v2Content = '版本：V2｜冻结时间: 2026-12-31T01:00:00Z\n\n## 冻结施工规格\n### 摘要\n已精简。\n'
    await delegation.onSubagentStart({ id: childId })
    await delegation.onSubagentEnd({
      id: childId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: v2Content }],
    })
    assert.equal(readFileSync(join(ws, 'scratch', 'p1', 'design.md'), 'utf8'), v2Content)

    // agy path: rendered heading collision + >16KB DESIGN_OUTPUT_SOFT_CAP propagate to outcome.warnings while designOutputOutcome stays 'written'
    const agyConfig = {
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        design: { ...DEFAULT_CONFIG.roles.design, provider: 'agy', model: 'des-high' },
      },
    }
    const { agyClientFactory, clients } = makeAgyClientFactory()
    const agyAudit = createAuditLog()
    const { delegation: agyDelegation } = makeDelegationHarness({ config: agyConfig, agyClientFactory, auditLog: agyAudit })
    t.after(() => agyDelegation.abortAgyRuns())
    const agyParent = { id: 'p-agy-p1', session: { id: 'p-agy-p1', header: { cwd: ws } } }
    const dAgy = await agyDelegation.dispatchRole(agyParent, 'design', { prompt: 'Big design', outputPath: 'scratch/agy-p1/design.md' })
    assert.equal(dAgy.isError, false)
    clients[0].finish(JSON.stringify({
      title: 'Oversized Design',
      summary: 'Short summary.',
      recommendation: 'Use X.',
      non_goals: [],
      validation_boundary: 'CLI only',
      change_manifest: [],
      design: `## 摘要\n\n${'z'.repeat(DESIGN_SOFT_CAP_FULL_BYTES + 128)}`,
      acceptance: ['Renders oversized design with Top-3 section bytes'],
      decisions: [],
      risks: [],
      open_questions: [],
      references: [],
      alternatives: [],
    }))
    const wAgy = await agyDelegation.handleAgyWait(agyParent, { runId: dAgy.value.runId })
    assert.equal(wAgy.value.terminal, true)
    assert.equal(wAgy.value.outputPath, 'scratch/agy-p1/design.md')
    assert.ok(wAgy.value.warnings.some(w => w.includes('DESIGN_HEADING_COLLISION')))
    assert.ok(wAgy.value.warnings.some(w => (
      w.includes('DESIGN_OUTPUT_SOFT_CAP')
      && w.includes('Top-3 分节：')
      && w.includes('「详细契约与设计」')
    )))
    assert.equal(agyAudit.recent({ sessionId: 'p-agy-p1', kind: 'settlement' }).at(-1).designOutputOutcome, 'written')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('Phase 1 safety probe: tools/execute redacts oversized grep (>250 matches) strictly before any downstream spill write or post-execute consumer', async () => {
  const handlers = new Map()
  const ctx = { logger: { warn() {} }, on(event, fn) { handlers.set(event, fn) } }
  const order = []
  const toolIoEvents = []
  const fakeAudit = {
    recordGuard(ev) { order.push(`guard:${ev.action}:${ev.summary}`) },
    recordToolIo(ev) {
      order.push(`tool_io:${ev.tool}`)
      toolIoEvents.push(ev)
    },
  }
  applyGuard(ctx, {}, { auditLog: fakeAudit })
  const execHook = handlers.get('tools/execute')
  const postHook = handlers.get('tools/post-execute')

  const awsSecret = 'AKIAIOSFODNN7EXAMPLE'
  const stripeSecret = `${'sk_' + 'live_'}${'z'.repeat(24)}`
  const matches = Array.from({ length: 260 }, (_, idx) => ({
    file: `src/mod-${idx}.js`,
    line: idx + 1,
    text: idx === 120
      ? `const token = "${awsSecret}"; const stripe = "${stripeSecret}";`
      : `const filler_${idx} = "${'a'.repeat(120)}";`,
  }))
  const rawText = matches.map(m => `${m.file}:${m.line}: ${m.text}`).join('\n')
  assert.ok(rawText.length > 32_768, 'synthetic >250-match grep payload must exceed 32 KiB')

  const spilled = []
  const spillStore = {
    write(payload) {
      order.push('spill:write')
      spilled.push(payload)
    },
  }

  const exec = {
    name: 'grep',
    arguments: { pattern: 'const', path: 'src' },
    agent: { session: { id: 'sess-spill-probe' } },
  }
  const executed = await execHook(exec, async () => ({
    isError: false,
    value: { matchCount: 260, truncated: true, matches },
    content: [{ type: 'text', text: rawText }],
  }))
  // Downstream host spill runs on the output of `tools/execute`.
  spillStore.write(JSON.stringify(executed))
  const postDecision = await postHook(exec, executed, async () => ({
    kind: 'accept',
    value: executed.value,
    content: executed.content,
  }))

  // Strict ordering: guard redaction completes before tool_io and before any spill write.
  assert.equal(order[0], 'guard:redact:execute')
  assert.equal(order[1], 'tool_io:grep')
  assert.equal(order[2], 'spill:write')

  // Neither spilled bytes, returned result, post-execute decision, nor tool_io may retain raw secrets.
  for (const serialized of [
    spilled[0],
    JSON.stringify(executed),
    JSON.stringify(postDecision),
    JSON.stringify(toolIoEvents[0]),
  ]) {
    assert.equal(serialized.includes(awsSecret), false, 'AWS key must never survive to spill/post-execute/audit')
    assert.equal(serialized.includes(stripeSecret), false, 'Stripe key must never survive to spill/post-execute/audit')
  }
  assert.match(spilled[0], /\[REDACTED:AWS Access Key\]/u)
  assert.match(spilled[0], /\[REDACTED:Stripe Key\]/u)
  assert.equal(toolIoEvents[0].matchCount, 260)
  assert.equal(toolIoEvents[0].truncated, true)
  assert.equal(toolIoEvents[0].largeOutput, true)
})

test('Phase 1 audit-report: parses JSONL, filters by since/session, aggregates §4 metrics, and renders report', () => {
  const nowMs = Date.parse('2027-01-01T12:00:00.000Z')
  assert.equal(parseSinceArg('24h', nowMs), nowMs - 86_400_000)
  assert.equal(parseSinceArg('7d', nowMs), nowMs - 7 * 86_400_000)
  assert.equal(parseSinceArg('2026-12-31T00:00:00.000Z', nowMs), Date.parse('2026-12-31T00:00:00.000Z'))
  assert.throws(() => parseSinceArg('not-a-date', nowMs))

  const cli = parseCliArgs(['--file', '/tmp/a.jsonl', '--all-rotations', '--since', '7d', '--session', 's1', '--top', '5', '--json'], nowMs)
  assert.equal(cli.file, '/tmp/a.jsonl')
  assert.equal(cli.allRotations, true)
  assert.equal(cli.sinceMs, nowMs - 7 * 86_400_000)
  assert.equal(cli.sessionId, 's1')
  assert.equal(cli.top, 5)
  assert.equal(cli.json, true)

  const sampleLines = [
    JSON.stringify({ ts: nowMs - 200_000, kind: 'dispatch_rejected', sessionId: 's1', role: 'review', code: 'INVALID_ARGS', reasonClass: 'missing_stage_with_spec_ref' }),
    JSON.stringify({ ts: nowMs - 190_000, kind: 'dispatch_rejected', sessionId: 's1', role: 'dev', code: 'SPEC_NOT_APPROVED', reasonClass: null }),
    JSON.stringify({ ts: nowMs - 180_000, kind: 'settlement', sessionId: 's1', role: 'design', runner: 'agy', durationMs: 12_000, outputChars: 8000, designOutputOutcome: 'written', specApprovalOutcome: 'none', verdict: null }),
    JSON.stringify({ ts: nowMs - 170_000, kind: 'settlement', sessionId: 's1', role: 'design', runner: 'agy', durationMs: 15_000, outputChars: 20_000, designOutputOutcome: 'truncated_salvaged', specApprovalOutcome: 'none', verdict: null }),
    JSON.stringify({ ts: nowMs - 160_000, kind: 'settlement', sessionId: 's1', role: 'designReview', runner: 'agy', durationMs: 5000, outputChars: 1200, specApprovalOutcome: 'approved', verdict: 'approve' }),
    JSON.stringify({ ts: nowMs - 150_000, kind: 'settlement', sessionId: 's1', role: 'review', runner: 'agy', durationMs: 6000, outputChars: 1500, specApprovalOutcome: 'none', verdict: 'revise' }),
    JSON.stringify({ ts: nowMs - 140_000, kind: 'settlement', sessionId: 's1', role: 'review', runner: 'dsh_subagent', durationMs: 4000, outputChars: 900, specApprovalOutcome: 'none', verdict: null }),
    JSON.stringify({ ts: nowMs - 130_000, kind: 'tool_io', sessionId: 's1', tool: 'bash', modelChars: 10_000, commandClass: 'test', isSimpleCommand: true, largeOutput: true, commandSummary: 'npm test' }),
    JSON.stringify({ ts: nowMs - 120_000, kind: 'tool_io', sessionId: 's1', tool: 'bash', modelChars: 2000, commandClass: 'doc_read', isSimpleCommand: true }),
    JSON.stringify({ ts: nowMs - 110_000, kind: 'tool_io', sessionId: 's1', tool: 'grep', modelChars: 3000, truncated: true }),
    JSON.stringify({ ts: nowMs - 100_000, kind: 'tool_io', sessionId: 's1', tool: 'read', modelChars: 5000, hasRange: true, isRepeatRead: true }),
    JSON.stringify({ ts: nowMs - 90_000, kind: 'wait_cycle', sessionId: 's1', mode: 'mixed', timedOut: true, waitedMs: 30_000 }),
    JSON.stringify({ ts: nowMs - 80_000, kind: 'todo_gate', sessionId: 's1', injected: true, reason: 'injected' }),
    JSON.stringify({ ts: nowMs - 70_000, kind: 'compaction', sessionId: 's1', event: 'start', turn: 10 }),
    JSON.stringify({ ts: nowMs - 60_000, kind: 'compaction', sessionId: 's1', event: 'start', turn: 12 }),
    JSON.stringify({ ts: nowMs - 50_000, kind: 'compaction', sessionId: 's1', event: 'start', turn: 14 }),
    JSON.stringify({ ts: nowMs - 40_000, kind: 'compaction', sessionId: 's1', event: 'summary', shadowedCount: 5, shadowedTokenCount: 12_000 }),
    JSON.stringify({ ts: nowMs - 10_000_000, kind: 'tool_io', sessionId: 's-old', tool: 'read', modelChars: 99_999 }),
    'not valid json {',
  ].join('\n')

  const parsed = parseAuditJsonl(sampleLines)
  assert.equal(parsed.parseErrors, 1)
  assert.equal(parsed.events.length, 18)

  const summary = summarizeAuditEvents(parsed.events, { sinceMs: nowMs - 300_000 })
  assert.equal(summary.overview.totalEvents, 17)
  assert.equal(summary.overview.sessionCount, 1)
  assert.equal(summary.approvalHealth.missingStageWithSpecRef, 1)
  assert.equal(summary.approvalHealth.specNotApproved, 1)
  assert.equal(summary.settlements.designOutputOutcome.written, 1)
  assert.equal(summary.settlements.designOutputOutcome.truncated_salvaged, 1)
  // Review rejection rate excludes DSH review with `verdict: null`: 1 rejected / 2 verdicted = 50%.
  assert.equal(summary.settlements.reviewQuality.withVerdictTotal, 2)
  assert.equal(summary.settlements.reviewQuality.rejectedCount, 1)
  assert.equal(summary.settlements.reviewQuality.rejectionRatePct, 50)
  assert.equal(summary.settlements.reviewQuality.nullVerdictCount, 1)
  assert.equal(summary.toolIo.totalModelChars, 20_000)
  assert.equal(summary.toolIo.grep.truncatedRatePct, 100)
  assert.equal(summary.toolIo.read.repeatRatePct, 100)
  assert.equal(summary.toolIo.bash.largeOutputTotal, 1)
  assert.equal(summary.orchestration.waitCycle.timedOut, 1)
  assert.equal(summary.orchestration.todoGate.injected, 1)
  assert.equal(summary.compaction.loopCompactionSessions.length, 1)
  assert.equal(summary.compaction.totalShadowedTokens, 12_000)

  const text = formatAuditReport(summary, { files: ['/tmp/audit.jsonl'], parseErrors: parsed.parseErrors })
  assert.match(text, /EasyDev Audit Telemetry Report/u)
  assert.match(text, /missing_stage_with_spec_ref=1/u)
  assert.match(text, /loop-compaction/u)
  assert.match(text, /Phase 3 \/ P2-5 Gate Snapshot/u)

  // resolveAuditFiles returns backups oldest-first followed by active log.
  const dir = mkdtempSync(join(tmpdir(), 'easydev-audit-rot-'))
  try {
    const base = join(dir, 'audit-events.jsonl')
    writeFileSync(`${base}.2`, '{}\n', 'utf8')
    writeFileSync(`${base}.1`, '{}\n', 'utf8')
    writeFileSync(base, '{}\n', 'utf8')
    assert.deepEqual(resolveAuditFiles(base, { allRotations: false }), [base])
    assert.deepEqual(resolveAuditFiles(base, { allRotations: true }), [`${base}.2`, `${base}.1`, base])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-3: unified-control mixed wait_agent decision table, credits anti-ghost-token, and DSH settlement signal', async () => {
  const parentId = 'p13-parent'
  const dshRow = { childId: 'dsh-1', name: 'dev-1', role: 'dev', elapsedSec: 3, toolCallCount: 1 }
  const agyRow = { runId: 'agy-1', name: 'design-1', role: 'design', status: 'running' }

  // 1. Mixed race: agy wins in 50ms -> 0 calls to next(), dshAbort triggered, returns agy results + runningDsh
  {
    const auditLog = createAuditLog()
    let nextCalls = 0
    let dshAborted = false
    let seenDshTimeout = null
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [dshRow],
      activeAgySummaries: () => [agyRow],
      waitDshSettlementSignal: ({ timeoutMs, signal }) => new Promise(() => {
        seenDshTimeout = timeoutMs
        signal?.addEventListener?.('abort', () => { dshAborted = true }, { once: true })
      }),
      waitAnyAgy: async () => {
        await new Promise(r => setTimeout(r, 50))
        return { timedOut: false, results: [{ runId: 'agy-1', status: 'completed' }], remaining: 0, running: [] }
      },
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const exec = { name: 'wait_agent', arguments: { timeout_ms: 25_000 }, agent: { session: { id: parentId } } }
    const res = await execMw(exec, async () => { nextCalls += 1; return { isError: false, value: { timedOut: false } } })
    const dec = await contentMw(exec, res, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(nextCalls, 0)
    assert.equal(dshAborted, true)
    assert.equal(seenDshTimeout, 25_000)
    assert.equal(payload.agyResults.length, 1)
    assert.equal(payload.runningDsh[0].name, 'dev-1')
  }

  // 2. Mixed race: dsh settled wins -> exact 1 call to next(), agyAbort triggered, single-point claim, no re-credit
  {
    const auditLog = createAuditLog()
    let nextCalls = 0
    let consumeCalls = 0
    let creditCalls = 0
    let agyAborted = false
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => { consumeCalls += 1; return consumeCalls === 2 },
      recordDshSettlementDelivery: () => { creditCalls += 1 },
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [],
      activeAgySummaries: () => [agyRow],
      waitDshSettlementSignal: async () => ({ settled: true, timedOut: false, aborted: false }),
      waitAnyAgy: ({ signal }) => new Promise(() => {
        signal?.addEventListener?.('abort', () => { agyAborted = true }, { once: true })
      }),
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const exec = { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } }
    const res = await execMw(exec, async () => {
      nextCalls += 1
      return { isError: false, value: { timedOut: false }, content: [{ type: 'text', text: 'dsh done' }] }
    })
    assert.equal(nextCalls, 1)
    assert.equal(consumeCalls, 2, 'pre-check returns false, mixed DSH winner claims token once')
    assert.equal(creditCalls, 0, 'mixed dsh winner must not record delivery credit')
    assert.equal(agyAborted, true)
    assert.deepEqual(res.value, { timedOut: false })
  }

  // 3. Mixed race: abort path cleans up both sides, calls next() 0 times, and reports aborted:true / timedOut:false
  {
    const auditLog = createAuditLog()
    const controller = new AbortController()
    let nextCalls = 0
    let dshAborted = false
    let agyAborted = false
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [dshRow],
      activeAgySummaries: () => [agyRow],
      waitDshSettlementSignal: ({ signal }) => new Promise(resolve => {
        signal?.addEventListener?.('abort', () => {
          dshAborted = true
          resolve({ settled: false, timedOut: false, aborted: true })
        }, { once: true })
      }),
      waitAnyAgy: ({ signal }) => new Promise(() => {
        signal?.addEventListener?.('abort', () => { agyAborted = true }, { once: true })
      }),
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const exec = { name: 'wait_agent', arguments: { timeout_ms: 20_000 }, agent: { session: { id: parentId } }, signal: controller.signal }
    const pending = execMw(exec, async () => { nextCalls += 1; return { isError: false, value: { timedOut: false } } })
    setTimeout(() => controller.abort(), 15)
    const res = await pending
    const dec = await contentMw(exec, res, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(nextCalls, 0)
    assert.equal(dshAborted, true)
    assert.equal(agyAborted, true)
    assert.equal(payload.aborted, true)
    assert.deepEqual(res.value, { timedOut: false })
    const abortEvents = auditLog.recent({ sessionId: parentId, kind: 'wait_cycle' })
    assert.equal(abortEvents.length, 1)
    assert.equal(abortEvents[0].timedOut, false)
    assert.equal(abortEvents[0].settledCount, 0)
  }

  // 4. Pre-check before countActiveDsh: consumeDshSettlement()===true -> immediate 1 next(), mode:'mixed', no countActiveDsh or re-consume
  {
    const auditLog = createAuditLog()
    let nextCalls = 0
    let countActiveCalls = 0
    let consumeCalls = 0
    let creditCalls = 0
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => { consumeCalls += 1; return consumeCalls === 1 },
      recordDshSettlementDelivery: () => { creditCalls += 1 },
      countActiveDsh: async () => { countActiveCalls += 1; return 1 },
      activeDshSummaries: () => [],
      activeAgySummaries: () => [agyRow],
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const exec = { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } }
    const res = await execMw(exec, async () => {
      nextCalls += 1
      return { isError: false, value: { timedOut: false }, content: [{ type: 'text', text: 'early dsh' }] }
    })
    assert.equal(nextCalls, 1)
    assert.equal(countActiveCalls, 0)
    assert.equal(consumeCalls, 1)
    assert.equal(creditCalls, 0)
    assert.deepEqual(res.value, { timedOut: false })
    const events = auditLog.recent({ sessionId: parentId, kind: 'wait_cycle' })
    assert.equal(events.length, 1)
    assert.equal(events[0].mode, 'mixed')
  }

  // 5. Real createDshSubagentProvider signals: no onTerminalPersisted required, single winner among waiters, timeout/abort/dispose, credits anti-ghost-token
  {
    let clock = 1_000_000
    const records = new Map()
    const handles = new Map()
    const store = {
      getSubagent: async id => records.get(id) ?? null,
      updateSubagentStatus: async (id, status, patch = {}) => {
        const prev = records.get(id)
        if (prev) records.set(id, { ...prev, status, ...patch })
      },
      listSubagentsByParent: async () => [...records.values()],
      runLazyGc: async () => {},
    }
    const provider = createDshSubagentProvider({
      ctx: { logger: { warn() {}, debug() {} } },
      getStore: () => store,
      getHandles: () => handles,
      getEasyDevService: () => null,
      presetId: 'test',
      now: () => clock,
      // Deliberately omit `onTerminalPersisted` to verify signal still fires.
    })

    const settleChild = async childId => {
      records.set(childId, {
        childId,
        parentSessionId: parentId,
        name: childId,
        role: 'scout',
        status: 'active',
        createdAt: clock,
      })
      await provider.onSubagentStart({ childId })
      await provider.onSubagentEnd({ childId, stopReason: 'completed' })
    }

    // Two waiters: one settlement wakes only one winner (non-consuming); the other waits until next settlement.
    const w1 = provider.waitDshSettlementSignal({ parentSessionId: parentId, timeoutMs: 2_000 })
    const w2 = provider.waitDshSettlementSignal({ parentSessionId: parentId, timeoutMs: 2_000 })
    await settleChild('c-1')
    const firstWinner = await Promise.race([
      w1.then(r => ({ which: 'w1', r })),
      w2.then(r => ({ which: 'w2', r })),
    ])
    assert.equal(firstWinner.which, 'w1')
    assert.deepEqual(firstWinner.r, { settled: true, timedOut: false, aborted: false })
    const w2StillPending = await Promise.race([
      w2.then(() => 'w2'),
      new Promise(r => setTimeout(() => r('pending'), 20)),
    ])
    assert.equal(w2StillPending, 'pending', 'first settlement must wake only one waiter')
    await settleChild('c-2')
    const [r1, r2] = await Promise.all([w1, w2])
    assert.deepEqual(r1, { settled: true, timedOut: false, aborted: false })
    assert.deepEqual(r2, { settled: true, timedOut: false, aborted: false })

    // Non-consuming signals must leave both settlement tokens intact until explicitly consumed.
    assert.equal(provider.consumeDshSettlement(parentId), true)
    assert.equal(provider.consumeDshSettlement(parentId), true)
    assert.equal(provider.consumeDshSettlement(parentId), false)

    // Timeout & abort & dispose
    const timeoutRes = await provider.waitDshSettlementSignal({ parentSessionId: parentId, timeoutMs: 20 })
    assert.deepEqual(timeoutRes, { settled: false, timedOut: true, aborted: false })

    const ac = new AbortController()
    const abortedWait = provider.waitDshSettlementSignal({ parentSessionId: parentId, timeoutMs: 5_000, signal: ac.signal })
    ac.abort()
    assert.deepEqual(await abortedWait, { settled: false, timedOut: false, aborted: true })

    const disposeWait = provider.waitDshSettlementSignal({ parentSessionId: parentId, timeoutMs: 5_000 })
    provider.dispose()
    provider.dispose()
    assert.deepEqual(await disposeWait, { settled: false, timedOut: false, aborted: true })

    // Credits regression (construction-notes #8): pure DSH next() succeeds before persist -> records credit
    // -> later onSubagentEnd consumes credit (no ghost token) -> mixed wait lets agy win in 50ms with 0 next()
    let hasAgy = false
    let mixedNextCalls = 0
    const delegationWithRealDsh = {
      hasAgyPendingOrActive: () => hasAgy,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: p => provider.consumeDshSettlement(p),
      waitDshSettlementSignal: opts => provider.waitDshSettlementSignal(opts),
      recordDshSettlementDelivery: p => provider.recordDshSettlementDelivery(p),
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [dshRow],
      activeAgySummaries: () => [agyRow],
      waitAnyAgy: async () => {
        await new Promise(r => setTimeout(r, 50))
        return { timedOut: false, results: [{ runId: 'agy-1', status: 'completed' }], remaining: 0, running: [] }
      },
    }
    const execMw = createUnifiedControlMiddleware({ delegation: delegationWithRealDsh })
    const pureRes = await execMw(
      { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } },
      async () => ({ isError: false, value: { timedOut: false } }),
    )
    assert.deepEqual(pureRes.value, { timedOut: false })
    await settleChild('c-credit-1')
    assert.equal(provider.consumeDshSettlement(parentId), false, 'credit must absorb late persistence with no ghost token')

    hasAgy = true
    const mixedRes = await execMw(
      { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } },
      async () => { mixedNextCalls += 1; return { isError: false, value: { timedOut: false } } },
    )
    assert.equal(mixedNextCalls, 0)
    assert.deepEqual(mixedRes.value, { timedOut: false })

    // Expired credit is discarded so settlement increments pending normally
    provider.recordDshSettlementDelivery(parentId)
    clock += 60_001
    await settleChild('c-credit-expired')
    assert.equal(provider.consumeDshSettlement(parentId), true)
    assert.equal(provider.consumeDshSettlement(parentId), false)
    provider.dispose()
  }
})

test('PR#2/#4 integration: dual-path DESIGN_FORBIDDEN_SECTION, 16KB sectionBytes Top-3, and lintDesignRedundancy', () => {
  // (a) Dual-path DESIGN_FORBIDDEN_SECTION (fenced headings must never trigger).
  const cases = [
    { title: '测试计划', expectWarn: true },
    { title: '闭合 E2E 测试计划', expectWarn: true },
    { title: 'test_plan', expectWarn: true },
    { title: 'test-plan', expectWarn: true },
    { title: '验收标准', expectWarn: false },
  ]
  for (const { title, expectWarn } of cases) {
    const body = `### ${title}\n\n- item\n\n\`\`\`md\n### 测试计划\n### test_plan\n\`\`\`\n`
    const agyNorm = normalizeDesignBodyMarkdown(body)
    const agyRendered = renderDesignMarkdown({
      title: 'Forbidden Check',
      summary: 's',
      recommendation: 'r',
      non_goals: [],
      validation_boundary: 'entry',
      change_manifest: [],
      design: body,
      acceptance: ['Rejects forbidden section titles'],
      open_questions: [],
    }, { version: 1, frozenAt: '2027-01-01T00:00:00.000Z' })
    const dshDoc = `版本: v1｜冻结时间: 2027-01-01T00:00:00Z\n\n## 冻结施工规格\n### 验收标准\n- ok\n${body}`
    const dshRes = inspectDesignMarkdown(dshDoc)
    const matchFn = w => w.includes('DESIGN_FORBIDDEN_SECTION') && w.includes(`「${title}」`)
    assert.equal(agyNorm.warnings.some(matchFn), expectWarn, `agy normalizeDesignBodyMarkdown: ${title}`)
    assert.equal(agyRendered.warnings.some(matchFn), expectWarn, `agy renderDesignMarkdown: ${title}`)
    assert.equal(dshRes.warnings.some(matchFn), expectWarn, `dsh inspectDesignMarkdown: ${title}`)
    assert.equal(agyNorm.warnings.some(w => w.includes('DESIGN_FORBIDDEN_SECTION') && w.includes('「测试计划」') && title !== '测试计划'), false, 'fenced heading must not warn')
  }

  // (b) 16 KB sectionBytes Top-3 breakdown across both paths.
  const secDoc = [
    '版本: v1｜冻结时间: 2027-01-01T00:00:00Z',
    '',
    '## 冻结施工规格',
    '### Alpha',
    'a'.repeat(10_000),
    '### Beta',
    'b'.repeat(5_000),
    '### Gamma',
    'c'.repeat(2_000),
    '### 验收标准',
    '- ok',
  ].join('\n')
  const computed = computeDesignSectionBytes(secDoc)
  assert.equal(computed.totalBytes, Buffer.byteLength(secDoc, 'utf8'))
  assert.equal(computed.sections[0].title, 'Alpha')
  assert.equal(computed.sections[1].title, 'Beta')
  assert.equal(computed.sections[2].title, 'Gamma')
  const top3Msg = formatSoftCapWarning(computed.totalBytes, DESIGN_SOFT_CAP_FULL_BYTES, computed)
  assert.match(top3Msg, /^DESIGN_OUTPUT_SOFT_CAP: 体积 \d+ bytes 超过软上限 16384 bytes（Top-3 分节：「Alpha」\d+B\([\d.]+%\)、「Beta」\d+B\([\d.]+%\)、「Gamma」\d+B\([\d.]+%\)；请精简重复内容或按 Stage 拆稿）$/u)
  assert.equal(formatSoftCapWarning(17000, DESIGN_SOFT_CAP_FULL_BYTES, { totalBytes: 17000, sections: [] }).includes('Top-3'), false)

  const dshOver = inspectDesignMarkdown(secDoc)
  assert.ok(dshOver.sectionBytes.sections.length >= 4)
  assert.ok(dshOver.warnings.includes(top3Msg))

  const agyOver = renderDesignMarkdown({
    title: 'Big',
    summary: 's',
    recommendation: 'r',
    non_goals: [],
    validation_boundary: 'entry',
    change_manifest: [],
    design: 'x'.repeat(DESIGN_SOFT_CAP_FULL_BYTES + 10),
    acceptance: ['ok'],
    open_questions: [],
  }, { version: 1, frozenAt: '2027-01-01T00:00:00.000Z' })
  assert.equal(agyOver.sectionBytes.sections[0].title, '详细契约与设计')
  assert.match(formatSoftCapWarning(agyOver.sectionBytes.totalBytes, DESIGN_SOFT_CAP_FULL_BYTES, agyOver.sectionBytes), /Top-3 分节：「详细契约与设计」/u)

  // (c) lintDesignRedundancy dual-path checks + zero false positives on body prose.
  const longResp = '负责实现核心模块业务逻辑与状态同步'.repeat(6) // 102 chars (> 80 code points)
  const dupSentence = '该接口在调用超时或远端服务返回异常状态时必须保持幂等并且记录结构化诊断信息以便排查问题'
  const dupParam = '(sessionId: string, activeDevShards: Array<Shard>, cwd: string)'
  const agyLint = renderDesignMarkdown({
    title: 'Lint',
    summary: `${dupSentence}。配置签名 ${dupParam}。`,
    recommendation: 'rec',
    non_goals: [],
    validation_boundary: 'entry',
    change_manifest: [
      { path: 'src/a.js', action: 'modify', symbols: 'fnA', responsibility: longResp },
      { path: 'src/b.js', action: 'modify', symbols: 'fnB', responsibility: '修 foo.js:L12-20 逻辑' },
      { path: 'src/old/1.js', action: 'delete', symbols: '-', responsibility: '删旧文件' },
      { path: 'src/old/2.js', action: 'delete', symbols: '-', responsibility: '删旧文件' },
      { path: './src/old/3.js', action: 'delete', symbols: '-', responsibility: '删旧文件' },
      { path: 'src/other/1.js', action: 'delete', symbols: '-', responsibility: '删旧文件' },
      { path: 'src/other/2.js', action: 'delete', symbols: '-', responsibility: '删旧文件' },
    ],
    design: `${dupSentence}。\n\n参见 plugin/foo.js:42 与 L10-L20 及符号 createRoleDelegation，不该误报。\n签名 ${dupParam}。\n参考链接 https://example.com/very/long/documentation/path/that/exceeds/thirty/chars\n\`\`\`js\n// ${dupSentence}\n\`\`\``,
    acceptance: ['ok'],
    open_questions: [],
  }, { version: 1, frozenAt: '2027-01-01T00:00:00.000Z' })
  assert.ok(agyLint.warnings.some(w => w.includes('DESIGN_MANIFEST_VERBOSE') && w.includes('src/a.js')))
  assert.ok(agyLint.warnings.some(w => w.includes('DESIGN_MANIFEST_VERBOSE') && w.includes('src/b.js')))
  assert.ok(agyLint.warnings.some(w => w.includes('DESIGN_MANIFEST_BULK_DELETE') && w.includes('src/old') && w.includes('3 条')))
  assert.equal(agyLint.warnings.some(w => w.includes('DESIGN_MANIFEST_BULK_DELETE') && w.includes('src/other')), false)
  assert.ok(agyLint.warnings.some(w => w.includes('DESIGN_CROSS_SECTION_DUP') && w.includes('该接口在调用超时')))
  assert.equal(agyLint.warnings.some(w => w.includes('plugin/foo.js:42')), false)
  assert.equal(agyLint.warnings.some(w => w.includes('createRoleDelegation')), false)

  const dshLintDoc = [
    '版本: v1｜冻结时间: 2027-01-01T00:00:00Z',
    '',
    '## 冻结施工规格',
    '### 摘要',
    dupSentence,
    '### 变更锚点清单（change_manifest）',
    '| 路径 | 动作 | 符号 | 职责 |',
    '| --- | --- | --- | --- |',
    `| \`src/a.js\` | modify | fnA | ${longResp} |`,
    '| `src/b.js` | modify | fnB | 改 #L15 处判断 |',
    '| `src/old/1.js` | delete | - | 删除 |',
    '| `src/old/2.js` | delete | - | 删除 |',
    '| `src/old/3.js` | delete | - | 删除 |',
    '### 详细契约与设计',
    `参数：${dupParam}`,
    '参考 plugin/bar.js:88 不应误报；重复链接 https://example.com/very/long/url/should/be/ignored',
    '### 验收标准',
    `- 参数：${dupParam}`,
    `- ${dupSentence}`,
    '- 参考链接 https://example.com/very/long/url/should/be/ignored',
  ].join('\n')
  const dshLint = inspectDesignMarkdown(dshLintDoc)
  assert.ok(dshLint.warnings.some(w => w.includes('DESIGN_MANIFEST_VERBOSE') && w.includes('src/a.js')))
  assert.ok(dshLint.warnings.some(w => w.includes('DESIGN_MANIFEST_VERBOSE') && w.includes('src/b.js')))
  assert.ok(dshLint.warnings.some(w => w.includes('DESIGN_MANIFEST_BULK_DELETE') && w.includes('src/old')))
  assert.ok(dshLint.warnings.some(w => w.includes('DESIGN_CROSS_SECTION_DUP') && w.includes('该接口在调用超时')))
  assert.ok(dshLint.warnings.some(w => w.includes('DESIGN_CROSS_SECTION_DUP') && w.includes('activeDevShards')))
  assert.equal(dshLint.warnings.some(w => w.includes('example.com')), false)
  assert.equal(dshLint.warnings.some(w => w.includes('plugin/bar.js:88')), false)

  // Clean body prose with file:line references emits zero lint warnings.
  assert.deepEqual(lintDesignRedundancy({
    markdown: '### 详细契约与设计\n\n见 plugin/role-delegation.js:574 与 formatSoftCapWarning。\n### 验收标准\n- 正常完成\n',
  }), [])
})

test('PR#3 & 5A integration: wait_agent missed-parallel notice, sparse audit-log, role-delegation checkMissedParallelReady, and audit-report 4-tool buckets', async () => {
  // (d) wait_agent missed parallel notice across DSH, agy/mixed, >5 IDs, isError, zero/missing.
  const seenCwds = []
  const makeWaitCase = ({ missed, hasAgy = false, isError = false, omitCheck = false }) => {
    const auditLog = createAuditLog()
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => hasAgy,
      collectSettledAgyRuns: () => ({ results: hasAgy ? [{ runId: 'agy-1', status: 'completed' }] : [], remaining: 0 }),
      activeDshSummaries: () => [],
      activeAgySummaries: () => [],
      ...(omitCheck ? {} : {
        checkMissedParallelReady: async (sid, cwd) => {
          seenCwds.push([sid, cwd])
          return missed
        },
      }),
    }
    return { auditLog, execMw: createUnifiedControlMiddleware({ delegation }), contentMw: createUnifiedControlContentMiddleware({ delegation }), isError }
  }

  const runWait = async (ctx, execArgs = {}) => {
    const exec = {
      name: 'wait_agent',
      arguments: { timeout_ms: 15_000 },
      agent: { session: { id: 'sess-mp', header: { cwd: '/repo/ws' } } },
      ...execArgs,
    }
    const raw = await ctx.execMw(exec, async () => ({
      isError: ctx.isError,
      value: { timedOut: false },
      content: [{ type: 'text', text: 'done' }],
    }))
    const dec = await ctx.contentMw(exec, raw, async () => ({ kind: 'accept', content: raw.content ?? [{ type: 'text', text: '{}' }] }))
    return { raw, dec, events: ctx.auditLog.recent({ sessionId: 'sess-mp', kind: 'wait_cycle' }) }
  }

  // DSH path with count=2
  const dshHit = await runWait(makeWaitCase({ missed: { count: 2, readyIds: ['t2', 't3'] } }))
  assert.deepEqual(dshHit.raw.value, { timedOut: false })
  assert.equal(Object.hasOwn(dshHit.dec, 'value'), false)
  assert.equal(dshHit.dec.content[1].text, '[easydev parallel] 仍有 2 个写集互斥的就绪任务（t2, t3）可与在途分片并行；非合法串行 S1–S4 时下轮请同轮并发派齐再 wait_agent')
  assert.equal(dshHit.events[0].missedParallelReadyCount, 2)
  assert.deepEqual(seenCwds.at(-1), ['sess-mp', '/repo/ws'])

  // >5 IDs truncation
  const manyHit = await runWait(makeWaitCase({ missed: { count: 6, readyIds: ['t2', 't3', 't4', 't5', 't6', 't7'] } }))
  assert.equal(manyHit.dec.content[1].text, '[easydev parallel] 仍有 6 个写集互斥的就绪任务（t2, t3, t4, t5, t6 等 6 项）可与在途分片并行；非合法串行 S1–S4 时下轮请同轮并发派齐再 wait_agent')
  assert.equal(manyHit.events[0].missedParallelReadyCount, 6)

  // agy/mixed path (payload !== undefined) -> enrichedPayload.parallelNotice
  const agyHit = await runWait(makeWaitCase({ missed: { count: 1, readyIds: ['t4'] }, hasAgy: true }))
  assert.deepEqual(agyHit.raw.value, { timedOut: false })
  assert.equal(Object.hasOwn(agyHit.dec, 'value'), false)
  const agyPayload = JSON.parse(agyHit.dec.content[0].text)
  assert.equal(agyPayload.parallelNotice, '[easydev parallel] 仍有 1 个写集互斥的就绪任务（t4）可与在途分片并行；非合法串行 S1–S4 时下轮请同轮并发派齐再 wait_agent')
  assert.equal(agyHit.events[0].missedParallelReadyCount, 1)

  // isError -> no notice appended
  const errCase = await runWait(makeWaitCase({ missed: { count: 2, readyIds: ['t2', 't3'] }, isError: true }))
  assert.equal(errCase.dec.content.length, 1)

  // count=0 / missing checkMissedParallelReady -> zero noise, sparse audit field omitted
  const zeroCase = await runWait(makeWaitCase({ missed: { count: 0, readyIds: [] } }))
  assert.equal(zeroCase.dec.content.length, 1)
  assert.equal(Object.hasOwn(zeroCase.events[0], 'missedParallelReadyCount'), false)

  const missingCase = await runWait(makeWaitCase({ missed: null, omitCheck: true }))
  assert.equal(missingCase.dec.content.length, 1)
  assert.equal(Object.hasOwn(missingCase.events[0], 'missedParallelReadyCount'), false)

  // (e) audit-log wait_cycle sparse missedParallelReadyCount
  const log = createAuditLog()
  for (const val of [3, 0, -2, undefined, null, '4']) {
    log.recordWaitCycle({ sessionId: 's-sparse', mode: 'dsh', timedOut: false, missedParallelReadyCount: val })
  }
  const sparse = log.recent({ sessionId: 's-sparse', kind: 'wait_cycle' })
  assert.equal(sparse[0].missedParallelReadyCount, 3)
  for (let i = 1; i < sparse.length; i++) {
    assert.equal(Object.hasOwn(sparse[i], 'missedParallelReadyCount'), false, `index ${i} must omit missedParallelReadyCount`)
  }

  // (f) audit-report.mjs 4-tool 4-bucket boundaries, execute->bash, midBucketSharePct, and missedParallel summary
  assert.deepEqual(TOOL_IO_BUCKET_TOOLS, ['bash', 'grep', 'read', 'web_fetch'])
  assert.deepEqual(TOOL_IO_BUCKET_KEYS, ['lt8k', '8kTo16k', '16kTo45k', 'gt45k'])
  const baseTs = Date.parse('2027-01-01T12:00:00.000Z')
  const bucketEvents = [
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'bash', modelChars: 8191 },
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'bash', modelChars: 8192 },
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'execute', modelChars: 16383 },
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'bash', modelChars: 16384 },
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'bash', modelChars: 46080 },
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'bash', modelChars: 46081 },
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'read', modelChars: 1000 },
    { ts: baseTs, kind: 'tool_io', sessionId: 'sb', tool: 'edit', modelChars: 20_000 },
    { ts: baseTs, kind: 'wait_cycle', sessionId: 'sb', mode: 'dsh', timedOut: false, waitedMs: 1000, missedParallelReadyCount: 2 },
    { ts: baseTs, kind: 'wait_cycle', sessionId: 'sb', mode: 'dsh', timedOut: false, waitedMs: 1000, missedParallelReadyCount: 1 },
    { ts: baseTs, kind: 'wait_cycle', sessionId: 'sb', mode: 'dsh', timedOut: false, waitedMs: 1000 },
  ]
  const summary = summarizeAuditEvents(bucketEvents)
  assert.deepEqual(summary.toolIo.buckets.bash, { total: 6, lt8k: 1, '8kTo16k': 2, '16kTo45k': 2, gt45k: 1, midBucketSharePct: 33.3 })
  assert.deepEqual(summary.toolIo.buckets.read, { total: 1, lt8k: 1, '8kTo16k': 0, '16kTo45k': 0, gt45k: 0, midBucketSharePct: 0 })
  assert.deepEqual(summary.toolIo.buckets.grep, { total: 0, lt8k: 0, '8kTo16k': 0, '16kTo45k': 0, gt45k: 0, midBucketSharePct: 0 })
  assert.deepEqual(summary.toolIo.buckets.web_fetch, { total: 0, lt8k: 0, '8kTo16k': 0, '16kTo45k': 0, gt45k: 0, midBucketSharePct: 0 })
  assert.equal(summary.orchestration.waitCycle.missedParallelCycles, 2)
  assert.equal(summary.orchestration.waitCycle.missedParallelRatePct, 66.7)
  assert.equal(summary.orchestration.waitCycle.missedParallelReadyTotal, 3)

  const report = formatAuditReport(summary)
  assert.match(report, /modelChars buckets \(<8KB \/ 8-16KB \/ 16-45KB \/ >45KB\):/u)
  assert.match(report, /- bash: n=6, lt8k=1, 8kTo16k=2, 16kTo45k=2 \(33\.3%\), gt45k=1/u)
  assert.match(report, /- read: n=1, lt8k=1/u)
  assert.equal(report.includes('  - grep: n=0'), false, 'empty buckets must be omitted from report text')
  assert.match(report, /wait_cycle:.*missedParallel=2 \(66\.7%, totalReady=3\)/u)

  // (g) role-delegation checkMissedParallelReady end-to-end wiring via real todoManager + active DSH dev shard
  const ws = mkdtempSync(join(tmpdir(), 'easydev-mp-wire-'))
  try {
    const subagents = {
      async startActivation(opts) {
        const id = opts.id ?? opts.childId
        return { id, childId: id, name: opts.name, result: new Promise(() => {}) }
      },
    }
    const { delegation } = makeDelegationHarness({ subagents })
    const parent = { session: { id: 'sess-mp-wire', header: { cwd: ws } } }
    const init = await delegation.handleTodo(parent, {
      op: 'init',
      items: [
        { title: 'Task A', writeSet: ['src/a.js'] },
        { title: 'Task B', writeSet: ['src/b.js'] },
      ],
    })
    assert.equal(init.isError, false)
    assert.deepEqual(await delegation.checkMissedParallelReady('sess-mp-wire', ws), { count: 0, readyIds: [] })

    const devA = await delegation.dispatchRole(parent, 'dev', {
      prompt: 'Edit A',
      todoId: 't1',
      writeSet: ['src/a.js'],
      name: 'dev-a',
    })
    assert.equal(devA.isError, false, JSON.stringify(devA.error ?? {}))
    assert.deepEqual(await delegation.checkMissedParallelReady('sess-mp-wire', ws), { count: 1, readyIds: ['t2'] })
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('F1: non-consuming waitDshSettlementSignal, parent abort aborted:true/timedOut:false, and mixed claimed===false', async () => {
  const parentId = 'f1-parent'
  const agyRow = { runId: 'agy-1', name: 'design-1', role: 'design', status: 'running' }

  // 1. Provider-level non-consuming signal: two consecutive waits both see settled:true;
  //    consumeDshSettlement then returns true once and false on the second call.
  {
    const clock = 1_000_000
    const records = new Map()
    const handles = new Map()
    const store = {
      getSubagent: async id => records.get(id) ?? null,
      updateSubagentStatus: async (id, status, patch = {}) => {
        const prev = records.get(id)
        if (prev) records.set(id, { ...prev, status, ...patch })
      },
      listSubagentsByParent: async () => [...records.values()],
      runLazyGc: async () => {},
    }
    const provider = createDshSubagentProvider({
      ctx: { logger: { warn() {}, debug() {} } },
      getStore: () => store,
      getHandles: () => handles,
      getEasyDevService: () => null,
      presetId: 'test',
      now: () => clock,
    })
    try {
      records.set('c-f1-1', {
        childId: 'c-f1-1',
        parentSessionId: parentId,
        name: 'c-f1-1',
        role: 'scout',
        status: 'active',
        createdAt: clock,
      })
      await provider.onSubagentStart({ childId: 'c-f1-1' })
      await provider.onSubagentEnd({ childId: 'c-f1-1', stopReason: 'completed' })

      const firstWait = await provider.waitDshSettlementSignal({ parentSessionId: parentId, timeoutMs: 100 })
      const secondWait = await provider.waitDshSettlementSignal({ parentSessionId: parentId, timeoutMs: 100 })
      assert.deepEqual(firstWait, { settled: true, timedOut: false, aborted: false })
      assert.deepEqual(secondWait, { settled: true, timedOut: false, aborted: false })
      assert.equal(provider.consumeDshSettlement(parentId), true)
      assert.equal(provider.consumeDshSettlement(parentId), false)
    } finally {
      provider.dispose()
    }
  }

  // 2. Mixed branch parent abort: payload.aborted===true, value:{timedOut:false}, wait_cycle.timedOut===false.
  {
    const auditLog = createAuditLog()
    const controller = new AbortController()
    let nextCalls = 0
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [],
      activeAgySummaries: () => [agyRow],
      waitDshSettlementSignal: ({ signal }) => new Promise(resolve => {
        signal?.addEventListener?.('abort', () => {
          resolve({ settled: false, timedOut: false, aborted: true })
        }, { once: true })
      }),
      waitAnyAgy: () => new Promise(() => {}),
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const exec = {
      name: 'wait_agent',
      arguments: { timeout_ms: 20_000 },
      agent: { session: { id: parentId } },
      signal: controller.signal,
    }
    const pending = execMw(exec, async () => { nextCalls += 1; return { isError: false, value: { timedOut: false } } })
    setTimeout(() => controller.abort(), 15)
    const res = await pending
    const dec = await contentMw(exec, res, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(nextCalls, 0)
    assert.equal(payload.aborted, true)
    assert.deepEqual(res.value, { timedOut: false })
    assert.equal(auditLog.recent({ sessionId: parentId, kind: 'wait_cycle' })[0].timedOut, false)
  }

  // 3. Mixed branch claimed===false:
  //    (a) immediate agy results -> next()===0, payload carries agyResults/pendingAgyResults, wait_cycle mode:'mixed', timedOut:false
  {
    const auditLog = createAuditLog()
    let nextCalls = 0
    let collectCalls = 0
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => {
        collectCalls += 1
        return collectCalls === 1
          ? { results: [], remaining: 0 }
          : { results: [{ runId: 'agy-1', status: 'completed' }], remaining: 2 }
      },
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [],
      activeAgySummaries: () => [agyRow],
      waitDshSettlementSignal: async () => ({ settled: true, timedOut: false, aborted: false }),
      waitAnyAgy: () => new Promise(() => {}),
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const exec = { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } }
    const res = await execMw(exec, async () => { nextCalls += 1; return { isError: false, value: { timedOut: false } } })
    const dec = await contentMw(exec, res, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(nextCalls, 0)
    assert.equal(collectCalls, 2, 'must enter mixed race and hit claimed===false fallback')
    assert.equal(payload.agyResults[0].runId, 'agy-1')
    assert.equal(payload.pendingAgyResults, 2)
    assert.deepEqual(res.value, { timedOut: false })
    const cycle = auditLog.recent({ sessionId: parentId, kind: 'wait_cycle' })[0]
    assert.equal(cycle.mode, 'mixed')
    assert.equal(cycle.timedOut, false)
    assert.equal(cycle.settledCount, 1)
  }

  //    (b) no immediate agy results -> next()===0, mode:'mixed', timedOut:true, settledCount:0
  {
    const auditLog = createAuditLog()
    let nextCalls = 0
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [],
      activeAgySummaries: () => [agyRow],
      waitDshSettlementSignal: async () => ({ settled: true, timedOut: false, aborted: false }),
      waitAnyAgy: () => new Promise(() => {}),
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const exec = { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } }
    const res = await execMw(exec, async () => { nextCalls += 1; return { isError: false, value: { timedOut: false } } })
    const dec = await contentMw(exec, res, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(nextCalls, 0)
    assert.deepEqual(res.value, { timedOut: true })
    assert.equal(payload.timedOut, true)
    assert.equal(payload.aborted, undefined)
    const cycle = auditLog.recent({ sessionId: parentId, kind: 'wait_cycle' })[0]
    assert.equal(cycle.mode, 'mixed')
    assert.equal(cycle.timedOut, true)
    assert.equal(cycle.settledCount, 0)
  }

  //    (c) parentSignal already aborted when claimed===false -> abort path (mode:'mixed', aborted:true, timedOut:false, settledCount:0)
  {
    const auditLog = createAuditLog()
    const controller = new AbortController()
    let nextCalls = 0
    let collectCalls = 0
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => {
        collectCalls += 1
        return collectCalls === 1
          ? { results: [], remaining: 0 }
          : { results: [{ runId: 'agy-1', status: 'completed' }], remaining: 0 }
      },
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [],
      activeAgySummaries: () => [agyRow],
      waitDshSettlementSignal: async () => {
        controller.abort()
        return { settled: true, timedOut: false, aborted: false }
      },
      waitAnyAgy: () => new Promise(() => {}),
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const exec = {
      name: 'wait_agent',
      arguments: { timeout_ms: 15_000 },
      agent: { session: { id: parentId } },
      signal: controller.signal,
    }
    const res = await execMw(exec, async () => { nextCalls += 1; return { isError: false, value: { timedOut: false } } })
    const dec = await contentMw(exec, res, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(nextCalls, 0)
    assert.equal(collectCalls, 1, 'abort path must return before calling collectSettledAgyRuns a second time')
    assert.equal(payload.aborted, true)
    assert.deepEqual(res.value, { timedOut: false })
    const cycle = auditLog.recent({ sessionId: parentId, kind: 'wait_cycle' })[0]
    assert.equal(cycle.mode, 'mixed')
    assert.equal(cycle.timedOut, false)
    assert.equal(cycle.settledCount, 0)
  }

  // 4. Two-round serial race: round 1 DSH active + agy wins in 50ms with next()===0 and preserves token
  //    (even if DSH settles concurrently), then round 2 with activeDsh===0 retrieves the DSH settlement.
  {
    const clock = 2_000_000
    const records = new Map()
    const handles = new Map()
    const store = {
      getSubagent: async id => records.get(id) ?? null,
      updateSubagentStatus: async (id, status, patch = {}) => {
        const prev = records.get(id)
        if (prev) records.set(id, { ...prev, status, ...patch })
      },
      listSubagentsByParent: async () => [...records.values()],
      runLazyGc: async () => {},
    }
    const provider = createDshSubagentProvider({
      ctx: { logger: { warn() {}, debug() {} } },
      getStore: () => store,
      getHandles: () => handles,
      getEasyDevService: () => null,
      presetId: 'test',
      now: () => clock,
    })
    try {
      const auditLog = createAuditLog()
      let activeDsh = 1
      let countActiveCalls = 0
      let nextCalls = 0
      let dshAborted = false
      const settleChild = async childId => {
        records.set(childId, {
          childId,
          parentSessionId: parentId,
          name: childId,
          role: 'dev',
          status: 'active',
          createdAt: clock,
        })
        await provider.onSubagentStart({ childId })
        await provider.onSubagentEnd({ childId, stopReason: 'completed' })
        activeDsh = 0
      }

      const delegation = {
        getAuditLog: () => auditLog,
        hasAgyPendingOrActive: () => true,
        collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
        consumeDshSettlement: p => provider.consumeDshSettlement(p),
        recordDshSettlementDelivery: p => provider.recordDshSettlementDelivery(p),
        waitDshSettlementSignal: opts => {
          opts.signal?.addEventListener?.('abort', () => { dshAborted = true }, { once: true })
          return provider.waitDshSettlementSignal(opts)
        },
        countActiveDsh: async () => { countActiveCalls += 1; return activeDsh },
        activeDshSummaries: () => (activeDsh > 0 ? [{ childId: 'c-f1-serial', name: 'dev-1', role: 'dev', elapsedSec: 1, toolCallCount: 0 }] : []),
        activeAgySummaries: () => [agyRow],
        waitAnyAgy: async () => {
          await new Promise(r => setTimeout(r, 50))
          return { timedOut: false, results: [{ runId: 'agy-serial-1', status: 'completed' }], remaining: 0, running: [] }
        },
      }
      const execMw = createUnifiedControlMiddleware({ delegation })
      const contentMw = createUnifiedControlContentMiddleware({ delegation })
      const exec = { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } }

      // Round 1: agy wins in 50ms while DSH is still running -> next()===0, dshAbort fired
      const r1 = await execMw(exec, async () => {
        nextCalls += 1
        return { isError: false, value: { timedOut: false }, content: [{ type: 'text', text: 'dsh serial done' }] }
      })
      const d1 = await contentMw(exec, r1, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
      const p1 = JSON.parse(d1.content[0].text)
      assert.equal(nextCalls, 0)
      assert.equal(dshAborted, true)
      assert.equal(p1.agyResults[0].runId, 'agy-serial-1')

      // DSH now settles and activeDsh drops to 0.
      await settleChild('c-f1-serial')
      assert.equal(activeDsh, 0)
      assert.equal(countActiveCalls, 1)

      // Round 2: pre-check 1b retrieves the persisted DSH settlement even though activeDsh===0.
      const r2 = await execMw(exec, async () => {
        nextCalls += 1
        return { isError: false, value: { timedOut: false }, content: [{ type: 'text', text: 'dsh serial done' }] }
      })
      assert.equal(nextCalls, 1)
      assert.equal(countActiveCalls, 1, 'round 2 must drain persisted DSH token via step 1b before countActiveDsh')
      assert.deepEqual(r2.value, { timedOut: false })
      assert.equal(r2.content[0].text, 'dsh serial done')
      assert.equal(provider.consumeDshSettlement(parentId), false)
    } finally {
      provider.dispose()
    }
  }

  // 5. Pure DSH path: !consumeDshSettlement() still calls recordDshSettlementDelivery().
  {
    let creditCalls = 0
    let consumeResult = false
    const delegation = {
      hasAgyPendingOrActive: () => false,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => consumeResult,
      recordDshSettlementDelivery: () => { creditCalls += 1 },
      activeDshSummaries: () => [],
      activeAgySummaries: () => [],
    }
    const execMw = createUnifiedControlMiddleware({ delegation })
    const exec = { name: 'wait_agent', arguments: { timeout_ms: 15_000 }, agent: { session: { id: parentId } } }

    const resNoToken = await execMw(exec, async () => ({ isError: false, value: { timedOut: false } }))
    assert.deepEqual(resNoToken.value, { timedOut: false })
    assert.equal(creditCalls, 1)

    consumeResult = true
    const resWithToken = await execMw(exec, async () => ({ isError: false, value: { timedOut: false } }))
    assert.deepEqual(resWithToken.value, { timedOut: false })
    assert.equal(creditCalls, 1, 'when token is consumed, pure DSH path must not record a delivery credit')
  }
})

function assertNoNonFiniteNumbers(value, path = 'phase5aGate') {
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, `${path} must be a finite number, got ${value}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoNonFiniteNumbers(item, `${path}[${i}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      assertNoNonFiniteNumbers(item, `${path}.${key}`)
    }
  }
}

const PHASE5A_CANDIDATE_KEYS = [
  'o1EasydevOutline',
  'o2SpillPolicy',
  'o3CompactionSnapshot',
  'o4ColdStartBatchSearch',
]

test('F3: phase5aGate empty log defers all candidates with finite numbers and no >7d hint', () => {
  const summary = summarizeAuditEvents([])
  assert.ok(summary.phase5aGate && typeof summary.phase5aGate === 'object', 'summary.phase5aGate must exist')
  const gate = summary.phase5aGate
  assert.equal(gate.window.targetDays, 7)
  assert.equal(gate.window.spanDays, 0)
  assert.equal(gate.window.withinTarget, false)
  assert.equal(gate.window.exceedsTargetWindow, false)
  assert.deepEqual(gate.sample, {
    validSessions: 0,
    longSessions: 0,
    meetsMinSessions: false,
    meetsMinLongSessions: false,
    windowWithinTarget: false,
  })
  for (const key of PHASE5A_CANDIDATE_KEYS) {
    assert.equal(gate.candidates[key]?.verdict, 'defer_insufficient_sample', `${key} must defer on empty log`)
  }
  assertNoNonFiniteNumbers(gate)

  const report = formatAuditReport(summary)
  assert.equal(report.includes('window exceeds 7d: pass --since 7d'), false, 'empty log report must not include >7d hint')
  assert.match(report, /--- 5\. Phase 3 \/ P2-5 Gate Snapshot ---/u)
  assert.match(report, /easydev_search signal: grep share=0%, truncated=0%, read repeat=0%/u)
})

test('F3: phase5aGate O1 pass/fail within 7d window and preserves gateSignals report section', () => {
  const baseTs = Date.parse('2027-01-01T12:00:00.000Z')
  const makeO1Events = ({ unrangedReads, readChars, bashChars, spanMs = 86_400_000 }) => {
    const events = []
    for (let i = 0; i < 50; i++) {
      const sid = `s-${i % 10}`
      const ts = baseTs + (i === 49 ? spanMs : i * 1_000)
      events.push({
        ts,
        kind: 'tool_io',
        sessionId: sid,
        tool: 'read',
        modelChars: readChars,
        hasRange: i >= unrangedReads,
      })
      events.push({
        ts,
        kind: 'tool_io',
        sessionId: sid,
        tool: 'bash',
        modelChars: bashChars,
      })
    }
    return events
  }

  // Pass: 10 sessions, 50 reads, readShare=50% (>=35%), unrangedRead=50% (>=40%) within 1d.
  const passSummary = summarizeAuditEvents(makeO1Events({ unrangedReads: 25, readChars: 1000, bashChars: 1000 }))
  assert.ok(passSummary.phase5aGate, 'phase5aGate must exist for CLI --json pass-through')
  const passGate = passSummary.phase5aGate
  assert.equal(passGate.window.withinTarget, true)
  assert.equal(passGate.window.exceedsTargetWindow, false)
  assert.equal(passGate.sample.validSessions, 10)
  assert.equal(passGate.sample.meetsMinSessions, true)
  const o1Pass = passGate.candidates.o1EasydevOutline
  assert.equal(o1Pass.id, 'O1')
  assert.equal(o1Pass.sampleSufficient, true)
  assert.equal(o1Pass.sampleCount, 50)
  assert.equal(o1Pass.minSample, 50)
  assert.ok(Math.abs(o1Pass.metrics.readSharePct - 50) <= 0.1)
  assert.ok(Math.abs(o1Pass.metrics.unrangedReadPct - 50) <= 0.1)
  assert.equal(o1Pass.metricsMet, true)
  assert.equal(o1Pass.verdict, 'pass')
  assertNoNonFiniteNumbers(passGate)

  // Compatibility: Section 5 + gateSignals remain intact alongside Section 6.
  const passReport = formatAuditReport(passSummary)
  assert.match(passReport, /--- 5\. Phase 3 \/ P2-5 Gate Snapshot ---/u)
  assert.match(passReport, new RegExp(`read=${passSummary.gateSignals.docSlimming.readSharePct}%`, 'u'))
  assert.match(passReport, /--- 6\. Phase 5A Decision Gate \(7d Window\) ---/u)

  // Fail: 10 sessions, 50 reads, readShare=9.1% (<35%), unrangedRead=0% (<40%).
  const failSummary = summarizeAuditEvents(makeO1Events({ unrangedReads: 0, readChars: 100, bashChars: 1000 }))
  const o1Fail = failSummary.phase5aGate.candidates.o1EasydevOutline
  assert.equal(o1Fail.sampleSufficient, true)
  assert.equal(o1Fail.metricsMet, false)
  assert.equal(o1Fail.verdict, 'fail')
})

test('F3: phase5aGate defers all candidates when window exceeds 7d and appends CLI hint', () => {
  const baseTs = Date.parse('2027-01-01T12:00:00.000Z')
  const events = []
  for (let i = 0; i < 50; i++) {
    const sid = `s-${i % 10}`
    const ts = baseTs + (i === 49 ? 23 * 86_400_000 : i * 1_000)
    events.push({ ts, kind: 'tool_io', sessionId: sid, tool: 'read', modelChars: 1000, hasRange: i >= 25 })
    events.push({ ts, kind: 'tool_io', sessionId: sid, tool: 'bash', modelChars: 1000 })
  }
  const summary = summarizeAuditEvents(events)
  const gate = summary.phase5aGate
  assert.ok(gate, 'summary.phase5aGate must exist')
  assert.equal(gate.window.withinTarget, false)
  assert.equal(gate.window.exceedsTargetWindow, true)
  assert.equal(gate.window.spanDays >= 23, true)
  for (const key of PHASE5A_CANDIDATE_KEYS) {
    assert.equal(gate.candidates[key]?.verdict, 'defer_insufficient_sample', `${key} must defer when span > 7d`)
  }
  const report = formatAuditReport(summary)
  assert.match(report, /--- 6\. Phase 5A Decision Gate \(7d Window\) ---/u)
  assert.match(report, /window exceeds 7d: pass --since 7d/u)
})

test('F3: phase5aGate O2, O3, and O4 metrics and verdict semantics', () => {
  const baseTs = Date.parse('2027-01-01T12:00:00.000Z')

  // O2 meets threshold (10/50 = 20% in 16kTo45k across bash/execute/grep/web_fetch) -> needs_manual_check (not pass).
  const o2Tools = ['bash', 'bash', 'execute', 'grep', 'web_fetch']
  const o2PassEvents = []
  for (let i = 0; i < 50; i++) {
    o2PassEvents.push({
      ts: baseTs + i * 1_000,
      kind: 'tool_io',
      sessionId: `s-${i % 10}`,
      tool: o2Tools[i % o2Tools.length],
      modelChars: i < 10 ? 20_000 : 1_000,
    })
  }
  const o2PassSummary = summarizeAuditEvents(o2PassEvents)
  assert.ok(o2PassSummary.phase5aGate, 'summary.phase5aGate must exist')
  const o2Pass = o2PassSummary.phase5aGate.candidates.o2SpillPolicy
  assert.equal(o2Pass.id, 'O2')
  assert.equal(o2Pass.sampleSufficient, true)
  assert.equal(o2Pass.sampleCount, 50)
  assert.equal(o2Pass.metrics.midBucketCount, 10)
  assert.ok(Math.abs(o2Pass.metrics.midBucketSharePct - 20) <= 0.1)
  assert.equal(o2Pass.metricsMet, true)
  assert.equal(o2Pass.verdict, 'needs_manual_check')

  // O2 below threshold (2/50 = 4%) -> fail; insufficient sample (10 calls) -> defer_insufficient_sample.
  const o2FailEvents = o2PassEvents.map((ev, i) => ({ ...ev, modelChars: i < 2 ? 20_000 : 1_000 }))
  const o2Fail = summarizeAuditEvents(o2FailEvents).phase5aGate.candidates.o2SpillPolicy
  assert.equal(o2Fail.sampleSufficient, true)
  assert.equal(o2Fail.metricsMet, false)
  assert.equal(o2Fail.verdict, 'fail')

  const o2DeferEvents = o2PassEvents.slice(0, 10)
  const o2Defer = summarizeAuditEvents(o2DeferEvents).phase5aGate.candidates.o2SpillPolicy
  assert.equal(o2Defer.sampleSufficient, false)
  assert.equal(o2Defer.verdict, 'defer_insufficient_sample')

  // O3 longSessions counts compaction sessions + sessions with cumulative modelChars >= 46080.
  const o3WithCompaction = []
  const o3NoCompaction = []
  for (let s = 0; s < 10; s++) {
    const sid = `ls-${s}`
    if (s < 5) {
      o3WithCompaction.push({ ts: baseTs + s * 1_000, kind: 'compaction', sessionId: sid, event: 'start', turn: 5 })
    } else {
      o3WithCompaction.push({ ts: baseTs + s * 1_000, kind: 'tool_io', sessionId: sid, tool: 'read', modelChars: 46_080 })
    }
    o3NoCompaction.push({ ts: baseTs + s * 1_000, kind: 'tool_io', sessionId: sid, tool: 'read', modelChars: 46_080 })
  }
  const o3GateHit = summarizeAuditEvents(o3WithCompaction).phase5aGate
  assert.equal(o3GateHit.sample.longSessions, 10)
  assert.equal(o3GateHit.sample.meetsMinLongSessions, true)
  assert.equal(o3GateHit.candidates.o3CompactionSnapshot.metrics.sessionsWithCompaction, 5)
  assert.equal(o3GateHit.candidates.o3CompactionSnapshot.metricsMet, true)
  assert.equal(o3GateHit.candidates.o3CompactionSnapshot.verdict, 'needs_manual_check')

  const o3GateMiss = summarizeAuditEvents(o3NoCompaction).phase5aGate
  assert.equal(o3GateMiss.sample.longSessions, 10)
  assert.equal(o3GateMiss.candidates.o3CompactionSnapshot.metricsMet, false)
  assert.equal(o3GateMiss.candidates.o3CompactionSnapshot.verdict, 'fail')

  // O4: metricsMet === null, needs_manual_check once exploration calls >= 50 within 7d window.
  const o4Tools = ['read', 'read', 'grep', 'grep', 'glob']
  const o4Events = Array.from({ length: 50 }, (_, i) => ({
    ts: baseTs + i * 1_000,
    kind: 'tool_io',
    sessionId: `s-${i % 10}`,
    tool: o4Tools[i % o4Tools.length],
    modelChars: 500,
  }))
  const o4 = summarizeAuditEvents(o4Events).phase5aGate.candidates.o4ColdStartBatchSearch
  assert.equal(o4.id, 'O4')
  assert.equal(o4.sampleSufficient, true)
  assert.equal(o4.sampleCount, 50)
  assert.equal(o4.metrics.explorationCalls, 50)
  assert.equal(o4.metricsMet, null)
  assert.equal(o4.verdict, 'needs_manual_check')
})

test('F4: DESIGN_MANIFEST_BULK_DELETE strips backtick action on both paths and preserves structured path case', () => {
  const md = [
    '版本: v1｜冻结时间: 2027-01-01T00:00:00Z',
    '',
    '## 冻结施工规格',
    '### 变更锚点清单（change_manifest）',
    '| 路径 | 动作 | 符号 | 职责 |',
    '| --- | --- | --- | --- |',
    '| `src/old/a.js` | `delete` | - | 删除 |',
    '| `src/old/b.js` | `delete` | - | 删除 |',
    '| `src/old/c.js` | `delete` | - | 删除 |',
  ].join('\n')
  const inspected = inspectDesignMarkdown(md)
  const lintedMd = lintDesignRedundancy({ markdown: md })
  assert.ok(inspected.warnings.some(w => w.includes('DESIGN_MANIFEST_BULK_DELETE') && w.includes('src/old')))
  assert.ok(lintedMd.some(w => w.includes('DESIGN_MANIFEST_BULK_DELETE') && w.includes('src/old')))

  const structuredWarnings = lintDesignRedundancy({
    markdown: '',
    structured: {
      change_manifest: [
        { path: 'src/x/1.js', action: '`delete`', responsibility: '删除' },
        { path: 'src/x/2.js', action: '`delete`', responsibility: '删除' },
        { path: 'src/x/3.js', action: '`delete`', responsibility: '删除' },
      ],
    },
  })
  assert.ok(structuredWarnings.some(w => w.includes('DESIGN_MANIFEST_BULK_DELETE') && w.includes('src/x')))

  // Mixed-case directories in structured change_manifest must not be lowercased and merged.
  const caseWarnings = lintDesignRedundancy({
    markdown: '',
    structured: {
      change_manifest: [
        { path: 'docs/Spec/A.js', action: 'delete', responsibility: '删除' },
        { path: 'docs/Spec/B.js', action: 'delete', responsibility: '删除' },
        { path: 'docs/spec/C.js', action: 'delete', responsibility: '删除' },
      ],
    },
  })
  assert.equal(caseWarnings.some(w => w.includes('DESIGN_MANIFEST_BULK_DELETE')), false)
})

test('F4: rule 4 DESIGN_REFERENCES_MISPLACED flags non-doc references and skips URLs, .md, CJK-leading lines, and fences', () => {
  const badStructured = lintDesignRedundancy({
    markdown: '',
    structured: { references: [{ path: 'src/a.js:12', why: 'x' }] },
  })
  assert.ok(badStructured.some(w => w.includes('DESIGN_REFERENCES_MISPLACED') && w.includes('src/a.js:12')))

  const validStructured = lintDesignRedundancy({
    markdown: '',
    structured: {
      references: [
        { path: 'https://example.com/spec', why: 'external' },
        { path: 'OPTIMIZATION-PLAN-next.md:117-134', why: 'doc' },
        { path: '', why: 'empty ignored' },
      ],
    },
  })
  assert.equal(validStructured.some(w => w.includes('DESIGN_REFERENCES_MISPLACED')), false)

  const mdHit = [
    '### 参考依据（references）',
    '- `plugin/lib/foo.js:12`：说明',
  ].join('\n')
  assert.ok(lintDesignRedundancy({ markdown: mdHit }).some(w => w.includes('DESIGN_REFERENCES_MISPLACED') && w.includes('plugin/lib/foo.js:12')))

  const mdSkip = [
    '### 参考依据（references）',
    '- 详见 OPTIMIZATION-PLAN-next.md:117：说明',
    '```md',
    '- `plugin/lib/fenced.js:9`：围栏内示例',
    '```',
  ].join('\n')
  assert.equal(lintDesignRedundancy({ markdown: mdSkip }).some(w => w.includes('DESIGN_REFERENCES_MISPLACED')), false)
})

test('F4: rule 5 DESIGN_DECISION_IN_APPENDIX flags decision assertions and ignores conditions and normal alternatives', () => {
  const badStructured = lintDesignRedundancy({
    markdown: '',
    structured: {
      alternatives: [{ option: '方案 B（已采纳该方案）', pros: 'p', cons: 'c', when_to_choose: 'w' }],
    },
  })
  assert.ok(badStructured.some(w => w.includes('DESIGN_DECISION_IN_APPENDIX')))

  const condStructured = lintDesignRedundancy({
    markdown: '',
    structured: {
      alternatives: [{ option: '方案 B', pros: 'p', cons: 'c', when_to_choose: '仅当团队已采纳该协议后适用' }],
    },
  })
  assert.equal(condStructured.some(w => w.includes('DESIGN_DECISION_IN_APPENDIX')), false)

  const mdHit = [
    '## 附录：已排除备选方案（施工忽略，严禁实现）',
    '- 方案 C：偏离原计划改为单线程队列',
  ].join('\n')
  assert.ok(lintDesignRedundancy({ markdown: mdHit }).some(w => w.includes('DESIGN_DECISION_IN_APPENDIX')))

  const mdClean = [
    '## 附录：已排除备选方案（施工忽略，严禁实现）',
    '- 方案 C：实现更简单，但在高并发下延迟较高；仅当吞吐极低时考虑',
  ].join('\n')
  assert.equal(lintDesignRedundancy({ markdown: mdClean }).some(w => w.includes('DESIGN_DECISION_IN_APPENDIX')), false)
})

test('PR#3 & 5A: pure agy and mixed wait_agent missed-parallel notice, audit field, and agy dev shard todoManager wiring', async t => {
  const runUnifiedWait = async ({ delegation, sid = 'sess-mp-branch', cwd = '/repo/ws' }) => {
    const execMw = createUnifiedControlMiddleware({ delegation })
    const contentMw = createUnifiedControlContentMiddleware({ delegation })
    const exec = {
      name: 'wait_agent',
      arguments: { timeout_ms: 15_000 },
      agent: { session: { id: sid, header: { cwd } } },
    }
    const raw = await execMw(exec, async () => {
      throw new Error('next() must not be called on pure agy or agy-winner mixed wait')
    })
    const dec = await contentMw(exec, raw, async () => ({
      kind: 'accept',
      content: raw.content ?? [{ type: 'text', text: '{}' }],
    }))
    return { raw, dec, events: delegation.getAuditLog().recent({ sessionId: sid, kind: 'wait_cycle' }) }
  }

  // (1) Pure agy wait branch (hasAgyPendingOrActive=true, activeDsh=0, no immediate settled agy run)
  {
    const auditLog = createAuditLog()
    const seen = []
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 0,
      activeDshSummaries: () => [],
      activeAgySummaries: () => [{ runId: 'agy-1', role: 'dev', status: 'running' }],
      waitAnyAgy: async () => ({
        timedOut: false,
        results: [{ runId: 'agy-1', status: 'completed' }],
        remaining: 1,
        running: [{ runId: 'agy-2', role: 'dev', status: 'running' }],
      }),
      checkMissedParallelReady: async (sid, cwd) => {
        seen.push([sid, cwd])
        return { count: 2, readyIds: ['t2', 't3'] }
      },
    }
    const { raw, dec, events } = await runUnifiedWait({ delegation, sid: 'sess-mp-agy' })
    assert.deepEqual(raw.value, { timedOut: false })
    assert.equal(Object.hasOwn(dec, 'value'), false)
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(
      payload.parallelNotice,
      '[easydev parallel] 仍有 2 个写集互斥的就绪任务（t2, t3）可与在途分片并行；非合法串行 S1–S4 时下轮请同轮并发派齐再 wait_agent',
    )
    assert.equal(events.length, 1)
    assert.equal(events[0].mode, 'agy')
    assert.equal(events[0].missedParallelReadyCount, 2)
    assert.deepEqual(seen, [['sess-mp-agy', '/repo/ws']])
  }

  // (2) Mixed wait branch (agy + DSH both active; agy settles first in race)
  {
    const auditLog = createAuditLog()
    const delegation = {
      getAuditLog: () => auditLog,
      hasAgyPendingOrActive: () => true,
      collectSettledAgyRuns: () => ({ results: [], remaining: 0 }),
      consumeDshSettlement: () => false,
      recordDshSettlementDelivery: () => {},
      countActiveDsh: async () => 1,
      activeDshSummaries: () => [{ id: 'dsh-1', role: 'dev', status: 'active' }],
      activeAgySummaries: () => [{ runId: 'agy-1', role: 'dev', status: 'running' }],
      waitDshSettlementSignal: () => new Promise(() => {}),
      waitAnyAgy: async () => ({
        timedOut: false,
        results: [{ runId: 'agy-1', status: 'completed' }],
        remaining: 0,
        running: [],
      }),
      checkMissedParallelReady: async () => ({ count: 1, readyIds: ['t4'] }),
    }
    const { raw, dec, events } = await runUnifiedWait({ delegation, sid: 'sess-mp-mixed' })
    assert.deepEqual(raw.value, { timedOut: false })
    assert.equal(Object.hasOwn(dec, 'value'), false)
    const payload = JSON.parse(dec.content[0].text)
    assert.equal(
      payload.parallelNotice,
      '[easydev parallel] 仍有 1 个写集互斥的就绪任务（t4）可与在途分片并行；非合法串行 S1–S4 时下轮请同轮并发派齐再 wait_agent',
    )
    assert.equal(events.length, 1)
    assert.equal(events[0].mode, 'mixed')
    assert.equal(events[0].missedParallelReadyCount, 1)
  }

  // (3) Real agy active dev shard wired to todoManager via delegation.checkMissedParallelReady
  const ws = mkdtempSync(join(tmpdir(), 'easydev-mp-agy-wire-'))
  try {
    const agyDevConfig = {
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        dev: { ...DEFAULT_CONFIG.roles.dev, provider: 'agy', model: 'dev-high' },
      },
    }
    const { agyClientFactory } = makeAgyClientFactory()
    const { delegation } = makeDelegationHarness({ config: agyDevConfig, agyClientFactory })
    t.after(() => delegation.abortAgyRuns())
    const parent = { id: 'sess-mp-agy-wire', session: { id: 'sess-mp-agy-wire', header: { cwd: ws } } }
    const init = await delegation.handleTodo(parent, {
      op: 'init',
      items: [
        { title: 'Task A', writeSet: ['src/a.js'] },
        { title: 'Task B', writeSet: ['src/b.js'] },
      ],
    })
    assert.equal(init.isError, false)
    assert.deepEqual(await delegation.checkMissedParallelReady('sess-mp-agy-wire', ws), { count: 0, readyIds: [] })

    const devA = await delegation.dispatchRole(parent, 'dev', {
      prompt: 'Edit A on agy',
      todoId: 't1',
      writeSet: ['src/a.js'],
      name: 'agy-dev-a',
    })
    assert.equal(devA.isError, false, JSON.stringify(devA.error ?? {}))
    assert.deepEqual(await delegation.checkMissedParallelReady('sess-mp-agy-wire', ws), { count: 1, readyIds: ['t2'] })
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('F3: phase5aGate O2 links grep/web_fetch non-zero 16kTo45k buckets to byTool, midBucketSharePct, and section 6 report', () => {
  const baseTs = Date.parse('2027-01-01T12:00:00.000Z')
  const events = []
  const push = (tool, count, midCount) => {
    for (let i = 0; i < count; i++) {
      const idx = events.length
      events.push({
        ts: baseTs + idx * 1_000,
        kind: 'tool_io',
        sessionId: `s-${idx % 10}`,
        tool,
        modelChars: i < midCount ? 20_000 : 1_000,
      })
    }
  }
  // 50 calls across 10 sessions within 7d:
  // bash (20) + execute (10) -> 30 total, 3 mid (10%)
  // grep (10) -> 10 total, 4 mid (40%)
  // web_fetch (10) -> 10 total, 3 mid (30%)
  push('bash', 20, 3)
  push('execute', 10, 0)
  push('grep', 10, 4)
  push('web_fetch', 10, 3)

  const summary = summarizeAuditEvents(events)
  assert.deepEqual(summary.toolIo.buckets.bash, { total: 30, lt8k: 27, '8kTo16k': 0, '16kTo45k': 3, gt45k: 0, midBucketSharePct: 10 })
  assert.deepEqual(summary.toolIo.buckets.grep, { total: 10, lt8k: 6, '8kTo16k': 0, '16kTo45k': 4, gt45k: 0, midBucketSharePct: 40 })
  assert.deepEqual(summary.toolIo.buckets.web_fetch, { total: 10, lt8k: 7, '8kTo16k': 0, '16kTo45k': 3, gt45k: 0, midBucketSharePct: 30 })

  const o2 = summary.phase5aGate.candidates.o2SpillPolicy
  assert.equal(o2.id, 'O2')
  assert.equal(o2.sampleSufficient, true)
  assert.equal(o2.metrics.totalCalls, 50)
  assert.equal(o2.metrics.midBucketCount, 10)
  assert.equal(o2.metrics.midBucketSharePct, 20)
  assert.deepEqual(o2.metrics.byTool, { bash: 10, grep: 40, web_fetch: 30 })
  assert.equal(o2.metricsMet, true)
  assert.equal(o2.verdict, 'needs_manual_check')
  assertNoNonFiniteNumbers(summary.phase5aGate)

  const report = formatAuditReport(summary)
  assert.match(report, /- grep: n=10, lt8k=6, 8kTo16k=0, 16kTo45k=4 \(40%\), gt45k=0/u)
  assert.match(report, /- web_fetch: n=10, lt8k=7, 8kTo16k=0, 16kTo45k=3 \(30%\), gt45k=0/u)
  assert.match(report, /--- 6\. Phase 5A Decision Gate \(7d Window\) ---[\s\S]*?- O2 \[needs_manual_check\] 50\/50 \| midBucket16kTo45k=20% \(min 15%\)/u)
})

test('PR#2/#4: lintDesignRedundancy flags >=30-char body cross-section duplicate once', () => {
  const repeated = '当远端服务返回超时或临时不可用错误时调用方必须执行幂等重试并保留诊断上下文'
  assert.ok(Array.from(repeated).length >= 30, 'fixture sentence must reach the 30-char threshold')
  const markdown = [
    '## 概要',
    `${repeated}。`,
    '',
    '### 实现说明',
    `${repeated}。`,
  ].join('\n')
  const warnings = lintDesignRedundancy({ markdown })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^DESIGN_CROSS_SECTION_DUP:/u)
})

test('PR#2/#4: lintDesignRedundancy returns empty array when duplicate sentence appears only inside code fences', () => {
  const repeated = '当远端服务返回超时或临时不可用错误时调用方必须执行幂等重试并保留诊断上下文'
  assert.ok(Array.from(repeated).length >= 30, 'fixture sentence must reach the 30-char threshold')
  const markdown = [
    '## 概要',
    '本节正文仅描述模块入口。',
    '```js',
    `// ${repeated}`,
    '```',
    '',
    '### 实现说明',
    '本节正文仅描述退出条件。',
    '```js',
    `// ${repeated}`,
    '```',
  ].join('\n')
  assert.deepEqual(lintDesignRedundancy({ markdown }), [])
})

test('Phase 3 wiring: agy >24KB oversized draft, DESIGN_DRAFT_NOT_FROZEN review rejection, agy 12-16KB remind tier, and DSH >24KB salvage notice', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-opt3-wiring-'))
  try {
    // 1. agy >24 KB: writes oversized salvage draft, sets terminal flags, suppresses nextRequiredStep
    const agyConfig = {
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        design: { ...DEFAULT_CONFIG.roles.design, provider: 'agy', model: 'des-high' },
        designReview: { ...DEFAULT_CONFIG.roles.designReview, provider: 'agy', model: 'rev-high' },
      },
    }
    const { agyClientFactory, clients } = makeAgyClientFactory()
    const agyAudit = createAuditLog()
    const { delegation: agyDelegation } = makeDelegationHarness({ config: agyConfig, agyClientFactory, auditLog: agyAudit })
    t.after(() => agyDelegation.abortAgyRuns())
    const agyParent = { id: 'p-agy-opt3', session: { id: 'p-agy-opt3', header: { cwd: ws } } }

    const overPath = 'scratch/opt3/oversized.md'
    const dOver = await agyDelegation.dispatchRole(agyParent, 'design', { prompt: 'Oversized design', outputPath: overPath })
    assert.equal(dOver.isError, false)
    clients[0].finish(JSON.stringify({
      title: 'Oversized Opt3 Design',
      summary: 'Short summary.',
      non_goals: [],
      change_manifest: [],
      design: 'x'.repeat(DESIGN_HARD_CAP_BYTES + 256),
      acceptance: ['Rejects oversized draft from entering design review'],
      open_questions: [],
    }))
    const wOver = await agyDelegation.handleAgyWait(agyParent, { runId: dOver.value.runId })
    assert.equal(wOver.value.terminal, true)
    assert.equal(wOver.value.outputPath, overPath)
    assert.equal(wOver.value.designOutputOutcome, 'oversized_draft')
    assert.equal(wOver.value.designOutputOversized, true)
    assert.equal(wOver.value.structured.ok, false)
    assert.equal(wOver.value.structured.error, 'DESIGN_OUTPUT_OVERSIZED')
    assert.equal(wOver.value.nextRequiredStep, undefined)
    assert.ok(wOver.value.warnings.some(w => w.includes('DESIGN_OUTPUT_OVERSIZED')))
    const agyOverSettlement = agyAudit.recent({ sessionId: 'p-agy-opt3', kind: 'settlement' }).at(-1)
    assert.equal(agyOverSettlement.designOutputOutcome, 'oversized_draft')

    const overDisk = readFileSync(join(ws, overPath), 'utf8')
    const overFirstLine = overDisk.split('\n')[0]
    assert.equal(overFirstLine, OVERSIZED_DESIGN_DRAFT_HEADING)
    assert.equal(overDisk.includes('DESIGN_OUTPUT_OVERSIZED'), true)

    // 2. Submitting the oversized salvage draft to delegate_review(stage:"design") is rejected without spawning a run
    const clientsBeforeReject = clients.length
    const rejReview = await agyDelegation.dispatchRole(agyParent, 'review', {
      stage: 'design',
      prompt: 'Review oversized draft',
      specRef: overPath,
    })
    assert.equal(rejReview.isError, true)
    assert.equal(rejReview.error?.info?.code, 'DESIGN_DRAFT_NOT_FROZEN')
    assert.equal(clients.length, clientsBeforeReject)
    const rejEvent = agyAudit.recent({ sessionId: 'p-agy-opt3', kind: 'dispatch_rejected' }).at(-1)
    assert.equal(rejEvent.code, 'DESIGN_DRAFT_NOT_FROZEN')

    // Control: a normal frozen draft is not blocked by DESIGN_DRAFT_NOT_FROZEN
    const frozenPath = 'scratch/opt3/frozen.md'
    mkdirSync(join(ws, 'scratch/opt3'), { recursive: true })
    writeFileSync(
      join(ws, frozenPath),
      '版本: v1｜冻结时间: 2027-01-02T00:00:00Z\n\n# Frozen Design\n\n### 验收标准\n- Behaves as specified\n',
      'utf8',
    )
    const okReview = await agyDelegation.dispatchRole(agyParent, 'review', {
      stage: 'design',
      prompt: 'Review frozen draft',
      specRef: frozenPath,
    })
    assert.equal(okReview.isError, false)
    clients.at(-1).finish(JSON.stringify({ verdict: 'approve', findings: [], summary: 'Looks good.' }))
    await agyDelegation.handleAgyWait(agyParent, { runId: okReview.value.runId })

    // 3. agy 12-16 KB remind tier: DESIGN_OUTPUT_SIZE_REMIND emitted and designOutputOutcome === 'written'
    const remindPath = 'scratch/opt3/remind.md'
    const dRemind = await agyDelegation.dispatchRole(agyParent, 'design', { prompt: 'Mid-size design', outputPath: remindPath })
    assert.equal(dRemind.isError, false)
    clients.at(-1).finish(JSON.stringify({
      title: 'Remind Tier Design',
      summary: 'Short summary.',
      non_goals: [],
      change_manifest: [],
      design: 'r'.repeat(DESIGN_REMIND_CAP_BYTES + 512),
      acceptance: ['Emits remind warning inside 12-16 KiB window'],
      open_questions: [],
    }))
    const wRemind = await agyDelegation.handleAgyWait(agyParent, { runId: dRemind.value.runId })
    const remindBytes = Buffer.byteLength(readFileSync(join(ws, remindPath), 'utf8'), 'utf8')
    assert.ok(remindBytes > DESIGN_REMIND_CAP_BYTES && remindBytes <= DESIGN_SOFT_CAP_FULL_BYTES, `expected 12289..16384 bytes, got ${remindBytes}`)
    assert.equal(wRemind.value.terminal, true)
    assert.equal(wRemind.value.outputPath, remindPath)
    assert.equal(wRemind.value.designOutputOutcome, 'written')
    assert.ok(wRemind.value.warnings.some(w => w.includes('DESIGN_OUTPUT_SIZE_REMIND')))
    assert.equal(wRemind.value.warnings.some(w => w.includes('DESIGN_OUTPUT_SOFT_CAP')), false)
    assert.equal(wRemind.value.warnings.some(w => w.includes('DESIGN_OUTPUT_OVERSIZED')), false)
    const agyRemindSettlement = agyAudit.recent({ sessionId: 'p-agy-opt3', kind: 'settlement' }).at(-1)
    assert.equal(agyRemindSettlement.designOutputOutcome, 'written')

    // 4. DSH >24 KB: writes oversized salvage draft, sets oversized_draft outcome, emits dedicated notice without "已自动写入"
    const dshAudit = createAuditLog()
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
    const { delegation: dshDelegation } = makeDelegationHarness({ subagents, auditLog: dshAudit })
    const dshParent = { session: { id: 'sess-dsh-opt3', header: { cwd: ws } } }
    const dshOverPath = 'scratch/opt3/dsh-oversized.md'
    const dshRes = await dshDelegation.dispatchRole(dshParent, 'design', {
      prompt: 'DSH oversized design',
      name: 'designer-opt3',
      outputPath: dshOverPath,
    })
    assert.equal(dshRes.isError, false)
    const dshBody = [
      '版本: v1｜冻结时间: 2027-01-02T00:00:00Z',
      '',
      '## 冻结施工规格',
      '### 详细契约与设计',
      'd'.repeat(DESIGN_HARD_CAP_BYTES + 256),
      '### 验收标准',
      '- Writes oversized draft with non-frozen banner',
    ].join('\n')
    await dshDelegation.onSubagentEnd({
      id: dshRes.value.childId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: dshBody }],
    })
    const dshDisk = readFileSync(join(ws, dshOverPath), 'utf8')
    assert.equal(dshDisk.split('\n')[0], OVERSIZED_DESIGN_DRAFT_HEADING)
    assert.equal(dshDisk.includes('DESIGN_OUTPUT_OVERSIZED'), true)
    const dshSettlement = dshAudit.recent({ sessionId: 'sess-dsh-opt3', kind: 'settlement' }).at(-1)
    assert.equal(dshSettlement.designOutputOutcome, 'oversized_draft')

    const contentMw = createUnifiedControlContentMiddleware({ delegation: dshDelegation })
    const waitDecision = await contentMw(
      { name: 'wait_agent', agent: dshParent },
      { isError: false, value: { timedOut: false } },
      async () => ({ kind: 'accept', content: [{ type: 'text', text: 'settled' }] }),
    )
    const notice = waitDecision.content.find(c => c.text.includes('[easydev_design_output]'))
    assert.ok(notice, 'expected [easydev_design_output] notice')
    assert.equal(notice.text.includes('未冻结超限回收稿'), true)
    assert.equal(notice.text.includes('不得直接进设计审'), true)
    assert.equal(notice.text.includes('已自动写入'), false)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
