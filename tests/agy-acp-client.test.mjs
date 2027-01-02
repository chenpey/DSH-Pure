import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  AGY_ACP_PROTOCOL_VERSION,
  FORBIDDEN_OTHER_TOOL_NAMES,
  MACOS_SANDBOX_EXEC_BIN,
  buildAgyEnv,
  buildMacOsReadOnlySeatbeltProfile,
  canUseMacOsReadOnlySandbox,
  classifyAgyError,
  createAgyAcpClient,
  mapStopReasonToStatus,
} from '../plugin/lib/agy/acp-client.js'

// The client's RPC/deadline timers are intentionally `unref()`'ed so they never
// keep the DSH host process alive. Under `node --test` on Node 22 that lets the
// event loop drain while a test still awaits such a timer, cancelling the rest
// of the file (`cancelledByParent`). Hold one ref'ed interval for the lifetime
// of this file and release it after the last test.
const keepAlive = setInterval(() => {}, 60_000)
test.after(() => clearInterval(keepAlive))

const AUTH_HINT = '请先在终端运行 `agy` 或 `agy acp --login` 完成登录。'
const BASE_CONFIG_OPTIONS = () => [
  { id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }] },
  { id: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
  { id: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
]

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function createFakeChild({ pid = 987654321 } = {}) {
  const child = new EventEmitter()
  child.pid = pid
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.signals = []
  child.killedWith = null
  child.kill = signal => {
    child.signals.push(signal)
    child.killedWith = signal
    return true
  }
  return child
}

function createFakeAcpServer(child, overrides = {}) {
  const configOptions = BASE_CONFIG_OPTIONS()
  const pendingServerResponses = new Map()
  const state = {
    clientMessages: [],
    responses: [],
    notifications: [],
    serverRequests: [],
    configOptions,
  }
  let inputBuffer = ''
  let rawInput = ''

  function send(message) {
    child.stdout.write(`${JSON.stringify(message)}\n`)
  }

  function reply(id, result) {
    send({ jsonrpc: '2.0', id, result })
  }

  function replyError(id, error) {
    send({ jsonrpc: '2.0', id, error })
  }

  function setConfigValue(configId, value) {
    if (configId === 'model') {
      const match = /-(low|medium|high|xhigh)$/.exec(value)
      if (match) {
        const tier = match[1]
        configOptions.find(o => o.id === 'model').currentValue = value.slice(0, -match[0].length)
        configOptions.find(o => o.id === 'thought_level').currentValue = tier
      } else {
        configOptions.find(o => o.id === 'model').currentValue = value
      }
    } else if (configId === 'thought_level') {
      configOptions.find(o => o.id === 'thought_level').currentValue = value
    } else if (configId === 'mode') {
      configOptions.find(o => o.id === 'mode').currentValue = value
    }
  }

  async function handleClientMessage(message) {
    state.clientMessages.push(message)
    if (!message.method) {
      state.responses.push(message)
      const resolvePending = pendingServerResponses.get(message.id)
      if (resolvePending) {
        pendingServerResponses.delete(message.id)
        resolvePending(message)
      }
      return
    }
    if (message.id === undefined) {
      state.notifications.push(message)
    }
    if (overrides.handle) {
      const handled = overrides.handle(message, { send, reply, replyError, state })
      if (handled === true || handled === 'handled') return
      if (handled && typeof handled === 'object') {
        if (handled.error) replyError(message.id, handled.error)
        else reply(message.id, handled.result)
        return
      }
      if (handled === 'ignore') return
    }
    if (message.id === undefined) return
    switch (message.method) {
      case 'initialize':
        reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false },
          authMethods: [{ id: 'oauth-personal', name: 'Continue with Google' }],
          agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' },
        })
        break
      case 'session/new':
        reply(message.id, {
          sessionId: 'sess-test-1',
          models: { currentModelId: 'gemini-4-neon', availableModels: [{ modelId: 'gemini-4-neon' }] },
          modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
          configOptions: configOptions.map(option => ({ ...option })),
        })
        break
      case 'session/set_config_option': {
        const { configId, value } = message.params
        setConfigValue(configId, value)
        reply(message.id, { configOptions: configOptions.map(option => ({ ...option })) })
        break
      }
      case 'session/set_mode':
        setConfigValue('mode', message.params.modeId)
        reply(message.id, {})
        break
      case 'session/prompt':
        reply(message.id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
        break
      default:
        reply(message.id, {})
    }
  }

  child.stdin.on('data', chunk => {
    const text = chunk.toString('utf8')
    rawInput += text
    inputBuffer += text
    let index
    while ((index = inputBuffer.indexOf('\n')) >= 0) {
      const line = inputBuffer.slice(0, index)
      inputBuffer = inputBuffer.slice(index + 1)
      if (line.trim()) void handleClientMessage(JSON.parse(line))
    }
  })

  function serverRequest(method, params, id) {
    const requestId = id ?? `srv-${state.serverRequests.length + 1}`
    const promise = new Promise(resolve => {
      pendingServerResponses.set(requestId, resolve)
    })
    state.serverRequests.push({ id: requestId, method, params })
    send({ jsonrpc: '2.0', id: requestId, method, params })
    return promise
  }

  return {
    ...state,
    send,
    reply,
    replyError,
    serverRequest,
    notify(update, sessionId = 'sess-test-1') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
    },
    raw(text) {
      rawInput += text
      child.stdout.write(text)
    },
  }
}

function createHarness(clientOptions = {}, serverOverrides = {}, fakeOptions = {}) {
  const child = createFakeChild(fakeOptions)
  const server = createFakeAcpServer(child, serverOverrides)
  const spawnCalls = []
  const client = createAgyAcpClient({
    cwd: '/workspace/project',
    env: { PATH: '/usr/bin', HOME: '/home/test', OPENAI_API_KEY: 'sk-secret' },
    permissionPolicy: () => ({ action: 'deny' }),
    spawn: (bin, args, options) => {
      spawnCalls.push({ bin, args, options })
      return child
    },
    ...clientOptions,
  })
  return { child, server, client, spawnCalls }
}

function stripJsComments(source) {
  let out = ''
  let i = 0
  let quote = null
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && next !== undefined) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' '
        i++
      }
      continue
    }
    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < source.length) {
        out += '  '
        i += 2
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

function assertStaticKernelImports(fileLabel, source, allowedTargetRe) {
  assert.equal(source.includes('require('), false, `${fileLabel} must not contain require(`)
  assert.equal(source.includes('createRequire'), false, `${fileLabel} must not contain createRequire`)

  const code = stripJsComments(source)
  assert.equal(/(?<!\.)\bimport\s*\(/u.test(code), false, `${fileLabel} must not contain dynamic import()`)
  assert.equal(
    /(?:^|[;\n])[ \t]*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^;{}]*\})\s+from\s+['"][^'"]+['"]/u.test(code),
    false,
    `${fileLabel} must not contain export ... from re-exports`,
  )

  const targets = []
  const staticImportRe = /(?:^|[;\n])[ \t]*import\s+(?:['"]([^'"]+)['"]|(?:[^;'"]|\n)*?\bfrom\s+['"]([^'"]+)['"])/gu
  let match
  while ((match = staticImportRe.exec(code)) !== null) {
    targets.push(match[1] ?? match[2])
  }
  assert.ok(targets.length >= 1, `${fileLabel} should have at least one static import`)
  for (const target of targets) {
    assert.match(target, allowedTargetRe, `${fileLabel} disallowed import target: ${target}`)
  }
}

test('module only imports node: builtins and never references non-standard _meta or bypass flags', async () => {
  const source = readFileSync(fileURLToPath(new URL('../plugin/lib/agy/acp-client.js', import.meta.url)), 'utf8')
  assertStaticKernelImports('acp-client.js', source, /^node:[a-z_]+$/u)
  assert.equal(source.includes('systemPrompt.append'), false)
  assert.equal(source.includes('--dangerously-skip-permissions'), false)

  // E5 / F6: static import whitelist across the agy/ kernel modules.
  const providerSrc = readFileSync(fileURLToPath(new URL('../plugin/lib/agy/provider.js', import.meta.url)), 'utf8')
  assertStaticKernelImports('provider.js', providerSrc, /^(?:node:[a-z_]+|\.\/acp-client\.js)$/u)
  assert.equal(providerSrc.includes('design-output.js'), false)

  const modelsSrc = readFileSync(fileURLToPath(new URL('../plugin/lib/agy/models.js', import.meta.url)), 'utf8')
  assertStaticKernelImports('models.js', modelsSrc, /^(?:node:[a-z_]+|\.\.\/shared\.js)$/u)

  // Facade exports exactly the 10 contracted symbols and no default export.
  const indexMod = await import('../plugin/lib/agy/index.js')
  assert.equal('default' in indexMod, false)
  assert.deepEqual(
    Object.keys(indexMod).sort(),
    [
      'buildAgyPermissionPolicy',
      'canUseMacOsReadOnlySandbox',
      'createAgyAcpClient',
      'createAgyModelsCatalog',
      'createAgySubagentProvider',
      'isReadOnlyShellCommand',
      'listAgyFeeds',
      'parseAgyModelEntries',
      'parseAgyModelsOutput',
      'registerAgyFeed',
    ],
  )
})

test('start performs initialize then session/new with safe spawn args, caps and CRLF chunks', async () => {
  const { child, server, client, spawnCalls } = createHarness()
  try {
    const started = await client.start({ timeoutMs: 2000 })
    assert.equal(AGY_ACP_PROTOCOL_VERSION, 1)
    assert.equal(started.sessionId, 'sess-test-1')
    assert.deepEqual(started.agentInfo, { name: 'Antigravity ACP Server', version: '1.6.4' })
    assert.equal(started.authMethods[0].id, 'oauth-personal')
    assert.equal(started.models.currentModelId, 'gemini-4-neon')
    assert.equal(started.modes.currentModeId, 'default')
    assert.equal(started.configOptions.length, 3)
    assert.equal(client.state.sessionId, 'sess-test-1')
    assert.equal(client.state.phase, 'ready')

    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnCalls[0].bin, 'agy')
    assert.deepEqual(spawnCalls[0].args, ['acp', '--sandbox', '--process-per-session'])
    assert.equal(spawnCalls[0].args.includes('--dangerously-skip-permissions'), false)
    assert.deepEqual(spawnCalls[0].options.stdio, ['pipe', 'pipe', 'pipe'])
    assert.equal(spawnCalls[0].options.cwd, '/workspace/project')
    assert.equal(spawnCalls[0].options.env.OPENAI_API_KEY, undefined)
    assert.equal(spawnCalls[0].options.env.PATH, '/usr/bin')

    const methods = server.clientMessages.map(m => m.method)
    assert.deepEqual(methods.slice(0, 2), ['initialize', 'session/new'])
    assert.deepEqual(server.clientMessages[0].params, {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    assert.deepEqual(server.clientMessages[1].params, { cwd: '/workspace/project', mcpServers: [] })

    // CRLF + multi-byte UTF-8 split across stdout chunks must reassemble cleanly.
    const rawLine = `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } } })}\r\n`
    const bytes = Buffer.from(rawLine, 'utf8')
    child.stdout.write(bytes.subarray(0, bytes.length - 12))
    child.stdout.write(bytes.subarray(bytes.length - 12))
    assert.equal(client.state.text, '你好')
  } finally {
    client.dispose()
  }
})

test('unauthenticated -32000 or auth message during initialize and session/new maps to AGY_NOT_AUTHENTICATED with Chinese hint', async () => {
  for (const [stage, errorPayload] of [
    ['initialize', { code: -32000, message: 'auth required' }],
    ['session/new', { code: -32000, message: 'not authenticated' }],
    ['session/new', { code: -32603, message: 'Please log in first: credential missing' }],
  ]) {
    const { client } = createHarness({}, {
      handle(message) {
        if (message.method === stage) return { error: errorPayload }
        return undefined
      },
    })
    try {
      await assert.rejects(client.start(), error => {
        assert.equal(error.code, 'AGY_NOT_AUTHENTICATED')
        assert.ok(error.message.includes(AUTH_HINT), `message should contain login hint, got: ${error.message}`)
        return true
      })
    } finally {
      client.dispose()
    }
  }

  // classifyAgyError also applies auth matching to non-RPC / later-stage errors.
  assert.deepEqual(classifyAgyError(new Error('token credential expired, please sign in')), {
    code: 'AGY_NOT_AUTHENTICATED', retryable: false, message: AUTH_HINT,
  })
  assert.deepEqual(classifyAgyError({ code: 'AGY_TIMEOUT', message: 'slow' }), {
    code: 'AGY_TIMEOUT', retryable: true, message: 'slow',
  })
  assert.equal(classifyAgyError({ code: 'ENOENT', message: 'spawn agy ENOENT' }).code, 'AGY_SPAWN_FAILED')
})

test('session/request_permission handles allow, deny, missing/throwing/invalid policy fail-closed', async () => {
  const policies = [
    { policy: () => ({ action: 'allow', reason: 'safe read' }), optionId: 'allow', deniedDelta: 0 },
    { policy: () => ({ action: 'deny', reason: 'outside cwd' }), optionId: 'deny', deniedDelta: 1 },
    { policy: () => { throw new Error('policy boom') }, optionId: 'deny', deniedDelta: 1 },
    { policy: undefined, optionId: 'deny', deniedDelta: 1 },
    { policy: () => ({ action: 'maybe' }), optionId: 'deny', deniedDelta: 1 },
  ]
  const options = [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'deny', kind: 'reject_once' },
  ]
  for (const { policy, optionId, deniedDelta } of policies) {
    const { client, server } = createHarness({ permissionPolicy: policy })
    try {
      await client.start()
      const before = client.state.deniedPermissionCount
      const response = await server.serverRequest('session/request_permission', {
        sessionId: 'sess-test-1',
        toolCall: { toolCallId: 'tc-1', name: 'write_file', kind: 'edit' },
        options,
      })
      assert.deepEqual(response.result, { outcome: { outcome: 'selected', optionId } })
      assert.equal(client.state.deniedPermissionCount, before + deniedDelta)
    } finally {
      client.dispose()
    }
  }

  // Keyword fallback when kind is absent; never fall back to options[0] (fail-closed).
  const { client, server } = createHarness({ permissionPolicy: () => ({ action: 'allow' }) })
  try {
    await client.start()
    const byKeyword = await server.serverRequest('session/request_permission', {
      toolCall: { toolCallId: 'tc-2' },
      options: [{ optionId: 'opt-deny', kind: 'other' }, { optionId: 'opt-allow', kind: 'other' }],
    }, 'srv-kw')
    assert.equal(byKeyword.result.outcome.optionId, 'opt-allow')
    const noMatch = await server.serverRequest('session/request_permission', {
      toolCall: { toolCallId: 'tc-3' },
      options: [{ optionId: 'first-opt', kind: 'other' }, { optionId: 'second-opt', kind: 'other' }],
    }, 'srv-first')
    assert.equal(noMatch.result.outcome.optionId, 'allow')

    // F1: allow must not select allow_always / session-scoped / persistent approvals.
    for (const badId of ['allow_always', 'allow_session', 'allow_forever', 'allow-persistent', 'session_allow']) {
      const res = await server.serverRequest('session/request_permission', {
        toolCall: { toolCallId: `tc-${badId}` },
        options: [{ optionId: badId, kind: 'other' }, { optionId: 'opt-allow-once', kind: 'other' }],
      })
      assert.equal(res.result.outcome.optionId, 'opt-allow-once', `${badId} must not be selected for allow`)
    }
  } finally {
    client.dispose()
  }

  // F1: allow with only allow_always optionId must not return allow_always.
  {
    const { client, server } = createHarness({ permissionPolicy: () => ({ action: 'allow' }) })
    try {
      await client.start()
      const res = await server.serverRequest('session/request_permission', {
        toolCall: { toolCallId: 'tc-always' },
        options: [{ optionId: 'allow_always', kind: 'allow_always' }],
      })
      assert.equal(res.result.outcome.optionId, 'allow')
      assert.equal(client.state.deniedPermissionCount, 0)
    } finally {
      client.dispose()
    }
  }

  // F1: deny with only allow_once option falls back to literal 'deny' (never 'allow').
  {
    const { client, server } = createHarness({ permissionPolicy: () => ({ action: 'deny' }) })
    try {
      await client.start()
      const before = client.state.deniedPermissionCount
      const res = await server.serverRequest('session/request_permission', {
        toolCall: { toolCallId: 'tc-deny-only-allow' },
        options: [{ optionId: 'allow', kind: 'allow_once' }],
      })
      assert.equal(res.result.outcome.optionId, 'deny')
      assert.equal(client.state.deniedPermissionCount, before + 1)
      const byRejectKeyword = await server.serverRequest('session/request_permission', {
        toolCall: { toolCallId: 'tc-deny-kw' },
        options: [{ optionId: 'allow', kind: 'other' }, { optionId: 'btn-reject-2', kind: 'other' }],
      })
      assert.equal(byRejectKeyword.result.outcome.optionId, 'btn-reject-2')
    } finally {
      client.dispose()
    }
  }
})

test('unknown server requests receive -32601 Method not found reply so agy never hangs', async () => {
  const { client, server } = createHarness()
  try {
    await client.start()
    const response = await server.serverRequest('fs/read_text_file', { path: '/etc/passwd' }, 'fs-1')
    assert.deepEqual(response, {
      jsonrpc: '2.0',
      id: 'fs-1',
      error: { code: -32601, message: 'Method not found' },
    })
  } finally {
    client.dispose()
  }
})

test('session/update aggregates text, ignores available_commands_update, dedupes toolCallCount and tracks metadata', async () => {
  let clock = 1000
  const { client, server, child } = createHarness({ now: () => clock })
  try {
    await client.start()
    clock = 2000
    server.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello, ' } })
    server.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } })
    server.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'thought', text: 'SECRET_THOUGHT' } })
    server.notify({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'huge-noise', description: 'noise' }] })
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'run_command', kind: 'execute', status: 'pending', rawInput: { CommandLine: 'ls' } })
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', name: 'read_file', kind: 'read', status: 'in_progress', rawInput: { Path: 'a.txt' } })
    server.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' })
    server.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-3', name: 'read_file', status: 'completed', rawInput: { Path: 'b.txt' } })
    server.notify({ sessionUpdate: 'usage_update', used: 1200, size: 1048576 })
    server.notify({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'plan' }] })
    server.notify({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
    assert.equal(client.state.currentModeId, 'plan')
    server.notify({ sessionUpdate: 'session_info_update', title: 'Updated title' })
    server.send({ jsonrpc: '2.0', method: 'some/unknown_notification', params: { text: 'IGNORED' } })
    // Allow async queue to drain.
    await new Promise(resolve => setImmediate(resolve))

    const state = client.state
    assert.equal(state.text, 'Hello, world')
    assert.equal(state.toolCallCount, 3)
    assert.equal(state.toolCalls.length, 3)
    const tc1 = state.toolCalls.find(t => t.toolCallId === 'tc-1')
    assert.equal(tc1.name, 'run_command')
    assert.equal(tc1.kind, 'execute')
    assert.equal(tc1.status, 'completed')
    assert.deepEqual(tc1.rawInput, { CommandLine: 'ls' })
    assert.equal(state.lastActivityAt, 2000)
    assert.equal(state.lastUpdateAt, 2000)

    child.stderr.write('E'.repeat(40 * 1024))
    assert.ok(Buffer.byteLength(client.state.stderrTail, 'utf8') <= 32 * 1024)
    assert.ok(client.state.stderrTail.endsWith('EEE'))
  } finally {
    client.dispose()
  }
})

test('mapStopReasonToStatus and prompt map stopReasons and return { stopReason, usage, text }', async () => {
  assert.equal(mapStopReasonToStatus('end_turn'), 'completed')
  assert.equal(mapStopReasonToStatus('cancelled'), 'canceled')
  assert.equal(mapStopReasonToStatus('canceled'), 'canceled')
  assert.equal(mapStopReasonToStatus('max_tokens'), 'failed')
  assert.equal(mapStopReasonToStatus('max_turn_requests'), 'failed')
  assert.equal(mapStopReasonToStatus('refusal'), 'failed')
  assert.equal(mapStopReasonToStatus(undefined), 'completed')
  assert.equal(mapStopReasonToStatus('surprise_reason'), 'failed')

  for (const stopReason of ['end_turn', 'cancelled', 'max_tokens']) {
    const { client, server } = createHarness({}, {
      handle(message, api) {
        if (message.method === 'session/prompt') {
          api.reply(message.id, { stopReason, usage: { totalTokens: 42 } })
          return 'handled'
        }
        return undefined
      },
    })
    try {
      await client.start()
      const result = await client.prompt('Say hi')
      server.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unused after result' } })
      assert.deepEqual(result, {
        stopReason,
        usage: { totalTokens: 42 },
        text: '',
      })
    } finally {
      client.dispose()
    }
  }

  // Streaming chunks arriving while prompt is in flight are aggregated into prompt.text.
  const { client: c2, server: s2 } = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/prompt') {
        s2.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part1-' } })
        setTimeout(() => {
          s2.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part2' } })
          api.reply(message.id, { stopReason: 'end_turn', usage: { totalTokens: 7 } })
        }, 10)
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await c2.start()
    const res = await c2.prompt('stream')
    assert.equal(res.text, 'part1-part2')
    assert.equal(c2.state.text, 'part1-part2')
    assert.deepEqual(res.usage, { totalTokens: 7 })
  } finally {
    c2.dispose()
  }
})

test('prompt AbortSignal and cancel() send session/cancel idempotently without timers stacking', async () => {
  const { client, server } = createHarness({ cancelGraceMs: 5000 })
  try {
    await client.start()
    const ac = new AbortController()
    const p = client.prompt('long task', { signal: ac.signal })
    await sleep(5)
    ac.abort()
    await client.cancel('aborted')
    await client.cancel('aborted-again')
    await sleep(10)
    const cancels = server.notifications.filter(n => n.method === 'session/cancel')
    assert.equal(cancels.length, 1, 'cancel must be idempotent and not resend or stack timers')
    assert.equal(cancels[0].id, undefined)
    await client.forceKill()
    // forceKill escalates cleanly; reject of the in-flight prompt happens on SIGKILL/exit.
    const outcome = await Promise.race([
      p.then(() => 'resolved', err => `rejected:${err.code}`),
      sleep(150).then(() => 'still-pending'),
    ])
    assert.notEqual(outcome, 'still-pending')
  } finally {
    client.dispose()
  }
})

test('cancel escalates to SIGTERM after cancelGraceMs and SIGKILL after killGraceMs when child stays alive', async () => {
  const { child, client } = createHarness({ cancelGraceMs: 25, killGraceMs: 25 })
  try {
    await client.start()
    await client.cancel('test cancel')
    assert.deepEqual(child.signals, [], 'SIGTERM must wait for cancelGraceMs')
    await sleep(45)
    assert.ok(child.signals.includes('SIGTERM'), `expected SIGTERM, got ${JSON.stringify(child.signals)}`)
    assert.equal(child.signals.includes('SIGKILL'), false, 'SIGKILL must wait for killGraceMs after SIGTERM')
    await sleep(45)
    assert.ok(child.signals.includes('SIGKILL'), `expected SIGKILL, got ${JSON.stringify(child.signals)}`)
  } finally {
    client.dispose()
  }
})

test('forceKill sends SIGTERM immediately then SIGKILL after killGraceMs', async () => {
  const { child, client } = createHarness({ killGraceMs: 25 })
  try {
    await client.start()
    client.forceKill()
    assert.deepEqual(child.signals, ['SIGTERM'])
    await sleep(45)
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'])
  } finally {
    client.dispose()
  }
})

test('child exit and child error reject pending prompt/requests without hanging and clear timers', async () => {
  for (const eventKind of ['exit', 'error']) {
    const { child, client } = createHarness({}, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      const pendingPrompt = client.prompt('hang forever')
      const assertion = assert.rejects(pendingPrompt, error => {
        assert.ok(['AGY_PROCESS_EXITED', 'AGY_SPAWN_FAILED'].includes(error.code), `unexpected code ${error.code}`)
        return true
      })
      if (eventKind === 'exit') child.emit('exit', 1, null)
      else child.emit('error', new Error('IPC channel broken'))
      await assertion
      assert.ok(['exited', 'failed'].includes(client.state.phase))
    } finally {
      client.dispose()
    }
  }

  // Spawn error before spawn completes maps to AGY_SPAWN_FAILED.
  const spawnFailChild = createFakeChild({ pid: undefined })
  const spawnFailClient = createAgyAcpClient({
    spawn: () => spawnFailChild,
  })
  const startPromise = spawnFailClient.start()
  const startAssert = assert.rejects(startPromise, err => err.code === 'AGY_SPAWN_FAILED')
  const spawnErr = new Error('spawn agy ENOENT')
  spawnErr.code = 'ENOENT'
  spawnFailChild.emit('error', spawnErr)
  await startAssert
  spawnFailClient.dispose()
})

test('frames exceeding maxLineBytes fail with AGY_PROTOCOL_ERROR and destroy child', async () => {
  for (const terminate of [true, false]) {
    const { client, server, child } = createHarness({ maxLineBytes: 2048 }, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      const pendingPrompt = client.prompt('trigger oversize')
      const assertion = assert.rejects(pendingPrompt, error => {
        assert.equal(error.code, 'AGY_PROTOCOL_ERROR')
        return true
      })
      const oversize = 'x'.repeat(4096)
      if (terminate) server.raw(`${JSON.stringify({ jsonrpc: '2.0', method: 'noise', params: { oversize } })}\n`)
      else server.raw('{"jsonrpc":"2.0","method":"' + 'x'.repeat(3000))
      await assertion
      assert.ok(child.signals.includes('SIGKILL'), `oversize line must kill child, got ${child.signals}`)
      assert.equal(client.state.phase, 'failed')
    } finally {
      client.dispose()
    }
  }
})

test('buildAgyEnv whitelist and blacklist matrix: blacklist wins and preserves safe variables', () => {
  const input = {
    PATH: '/usr/bin',
    path: '/win/system32',
    HOME: '/Users/test',
    TMPDIR: '/tmp',
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'C',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    http_proxy: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost',
    SSL_CERT_FILE: '/etc/ssl/cert.pem',
    NODE_EXTRA_CA_CERTS: '/etc/extra-ca.pem',
    XDG_CONFIG_HOME: '/Users/test/.config',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\test',
    USER: 'test',
    SHELL: '/bin/zsh',
    LC_CUSTOM: '1',
    XDG_CACHE_HOME: '/tmp/cache',
    // Blacklisted secrets (even when disguised behind XDG_/PROXY patterns):
    OPENAI_API_KEY: 'sk-1',
    DEEPSEEK_API_KEY: 'sk-2',
    DEEPSEEK_TOKEN: 'tok-1',
    AWS_SECRET_ACCESS_KEY: 'aws-sec',
    GITHUB_TOKEN: 'ghp-1',
    MY_PASSWORD: 'pw',
    EASYDEV_AUTH: 'dsh-auth',
    APIKEY: 'bare-apikey',
    AUTH_TOKEN: 'auth-tok',
    XDG_AUTH_TOKEN: 'xdg-auth',
    GEMINI_API_KEY: 'gem-key',
    OTHER_API_KEY: 'other-key',
    SECRET_VALUE: 's',
    PASSWORD: 'p',
    CREDENTIALS: 'not-match-plural',
    UNRELATED_VAR: 'not-in-whitelist',
  }
  const env = buildAgyEnv(input)
  const expectedKept = [
    'PATH', 'path', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'http_proxy',
    'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'XDG_CONFIG_HOME', 'SystemRoot',
    'USERPROFILE', 'USER', 'SHELL', 'LC_CUSTOM', 'XDG_CACHE_HOME',
  ]
  assert.deepEqual(Object.keys(env).sort(), expectedKept.sort())
  for (const key of expectedKept) assert.equal(env[key], input[key])
  for (const banned of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'DEEPSEEK_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'MY_PASSWORD', 'EASYDEV_AUTH', 'APIKEY', 'AUTH_TOKEN', 'XDG_AUTH_TOKEN', 'GEMINI_API_KEY', 'OTHER_API_KEY', 'SECRET_VALUE', 'PASSWORD']) {
    assert.equal(Object.hasOwn(env, banned), false, `${banned} must be stripped`)
  }
  // Default parameter uses process.env without mutating it.
  assert.doesNotThrow(() => buildAgyEnv())
})

test('setModel sets composite slug directly, reports mismatches honestly and falls back on -32602', async () => {
  // 1. Composite slug accepted by server (real agy behavior): auto-splits model + thought_level.
  const direct = createHarness({}, {
    handle(message, api) {
      // Simulate a model whose thought_level options shrink (xhigh unavailable -> clamped to high).
      if (message.method === 'session/set_config_option' && message.params.value === 'gemini-4-carbon-xhigh') {
        const options = api.state.configOptions.map(o => o.id === 'thought_level' ? { ...o, currentValue: 'high' } : { ...o })
        api.state.configOptions.find(o => o.id === 'thought_level').currentValue = 'high'
        api.reply(message.id, { configOptions: options })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await direct.client.start()
    const r = await direct.client.setModel('gemini-4-hydrogen-xhigh')
    assert.deepEqual(r, {
      requested: 'gemini-4-hydrogen-xhigh',
      model: 'gemini-4-hydrogen',
      thoughtLevel: 'xhigh',
      matched: true,
    })
    // Mismatch is reported via matched:false (upper layer logs warning).
    const mismatch = await direct.client.setModel('gemini-4-carbon-xhigh')
    assert.equal(mismatch.matched, false)
    assert.equal(mismatch.thoughtLevel, 'high')
    assert.equal(mismatch.requested, 'gemini-4-carbon-xhigh')
  } finally {
    direct.client.dispose()
  }

  // 2. Server rejects composite slug with -32602 -> split into base model then thought_level.
  const fallback = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/set_config_option' && message.params.configId === 'model'
        && (/-(low|medium|high|xhigh)$/.test(message.params.value) || message.params.value === 'nonexistent-base')) {
        return { error: { code: -32602, message: 'Invalid value for model' } }
      }
      return undefined
    },
  })
  try {
    await fallback.client.start()
    const r = await fallback.client.setModel('gemini-4-carbon-high')
    assert.deepEqual(r, {
      requested: 'gemini-4-carbon-high',
      model: 'gemini-4-carbon',
      thoughtLevel: 'high',
      matched: true,
    })
    const configCalls = fallback.server.clientMessages.filter(m => m.method === 'session/set_config_option')
    assert.deepEqual(configCalls.map(m => [m.params.configId, m.params.value]), [
      ['model', 'gemini-4-carbon-high'],
      ['model', 'gemini-4-carbon'],
      ['thought_level', 'high'],
    ])

    // Non-tier slug with -32602 must NOT split or fallback; error propagates.
    await assert.rejects(fallback.client.setModel('nonexistent-base'), error => error.rpcCode === -32602 || error.code === -32602)
    const afterCalls = fallback.server.clientMessages.filter(m => m.method === 'session/set_config_option')
    assert.equal(afterCalls.length, 4)
  } finally {
    fallback.client.dispose()
  }
})

test('setModel fallback with non-allow/deny option kinds and setMode fallback chain', async () => {
  const { client, server } = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/set_config_option' && message.params.configId === 'mode') {
        return { error: { code: -32602, message: 'Unknown config option: mode' } }
      }
      return undefined
    },
  })
  try {
    await client.start()
    await client.setMode('plan')
    const methods = server.clientMessages.map(m => `${m.method}:${m.params.configId ?? m.params.modeId}`)
    assert.ok(methods.includes('session/set_config_option:mode'))
    assert.ok(methods.includes('session/set_mode:plan'))
    assert.equal(client.state.sessionId, 'sess-test-1')
  } finally {
    client.dispose()
  }

  const failing = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/set_config_option' && message.params.configId === 'mode') {
        return { error: { code: -32602, message: 'config mode failed' } }
      }
      if (message.method === 'session/set_mode') {
        return { error: { code: -32603, message: 'set_mode also failed' } }
      }
      return undefined
    },
  })
  try {
    await failing.client.start()
    await assert.rejects(failing.client.setMode('plan'), /set_mode also failed/)
  } finally {
    failing.client.dispose()
  }
})

test('RPC request timeout rejects with AGY_TIMEOUT and cleans up', async () => {
  const { client } = createHarness({}, {
    handle(message) {
      if (message.method === 'session/new') return 'ignore'
      return undefined
    },
  })
  try {
    await assert.rejects(client.start({ timeoutMs: 30 }), error => error.code === 'AGY_TIMEOUT')
  } finally {
    client.dispose()
  }
})

test('setConfigOption / setMode / setModel carry default and overridable timeoutMs (F3, F7)', async () => {
  const { client, server } = createHarness()
  try {
    await client.start()
    assert.equal(client.state.currentModeId, 'default')
    await client.setMode('plan')
    assert.equal(client.state.currentModeId, 'plan')
    await client.setMode('default')
    assert.equal(client.state.currentModeId, 'default')
  } finally {
    client.dispose()
  }

  const { client: hung } = createHarness({}, {
    handle(message) {
      if (message.method === 'session/set_config_option' || message.method === 'session/set_mode') return 'ignore'
      return undefined
    },
  })
  try {
    await hung.start()
    const start = Date.now()
    // Custom timeoutMs override propagates; timeout on set_config_option must not double-wait on fallback.
    await assert.rejects(hung.setMode('default', { timeoutMs: 30 }), error => error.code === 'AGY_TIMEOUT')
    assert.ok(Date.now() - start < 500, 'setMode timeout must honor caller timeoutMs without fallback stacking')
    await assert.rejects(hung.setModel('gemini-test', { timeoutMs: 30 }), error => error.code === 'AGY_TIMEOUT')
    await assert.rejects(hung.setModel('gemini-test-high', { timeoutMs: 30 }), error => error.code === 'AGY_TIMEOUT')
  } finally {
    hung.dispose()
  }
})

test('R1: dispose keeps SIGTERM -> SIGKILL escalation alive via process group and is idempotent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, client } = createHarness({ killGraceMs: 50 })
  await client.start()
  client.dispose()
  assert.equal(child.signals.filter(s => s === 'SIGTERM').length, 1)
  assert.equal(child.signals.includes('SIGKILL'), false)
  client.dispose()
  assert.equal(child.signals.filter(s => s === 'SIGTERM').length, 1, 'repeated dispose must be idempotent')
  t.mock.timers.tick(60)
  assert.ok(child.signals.includes('SIGKILL'), `expected SIGKILL after dispose, got ${child.signals}`)
  client.dispose()
})

test('R1: cancel + dispose escalation still reaches SIGKILL, but an exited child gets no signals', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = createHarness({ cancelGraceMs: 500, killGraceMs: 50 })
  await first.client.start()
  await first.client.cancel('test cancel')
  first.client.dispose()
  t.mock.timers.tick(60)
  assert.ok(first.child.signals.includes('SIGKILL'))

  const exited = createHarness({ killGraceMs: 50 })
  await exited.client.start()
  exited.child.emit('exit', 0, null)
  exited.client.dispose()
  exited.client.forceKill()
  t.mock.timers.tick(10_000)
  assert.deepEqual(exited.child.signals, [], 'exited child must not receive any signal')
})

test('R2: dispose, escalation and destroyChildProcess target the process group via sendSignal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const groupCalls = []
  t.mock.method(process, 'kill', (pid, signal) => {
    groupCalls.push([pid, signal])
    return true
  })

  const first = createHarness({ killGraceMs: 50 })
  await first.client.start()
  first.client.dispose()
  assert.deepEqual(groupCalls, [[-first.child.pid, 'SIGTERM']])
  t.mock.timers.tick(60)
  assert.deepEqual(groupCalls, [[-first.child.pid, 'SIGTERM'], [-first.child.pid, 'SIGKILL']])

  const second = createHarness({ maxLineBytes: 2048 })
  await second.client.start()
  second.server.raw('invalid json frame\n')
  assert.ok(groupCalls.some(([pid, sig]) => pid === -second.child.pid && sig === 'SIGKILL'),
    `destroyChildProcess must signal process group with SIGKILL, got ${JSON.stringify(groupCalls)}`)
})

test('R6: allow optionId fallback rejects persistent kinds even when optionId looks like allow', async () => {
  const { client, server } = createHarness({ permissionPolicy: () => ({ action: 'allow' }) })
  try {
    await client.start()
    const res = await server.serverRequest('session/request_permission', {
      toolCall: { toolCallId: 'tc-kind-allow' },
      options: [
        { optionId: 'allow', kind: 'allow_always' },
        { optionId: 'opt-allow-once-fallback', kind: undefined },
      ],
    })
    assert.equal(res.result.outcome.optionId, 'opt-allow-once-fallback')

    const onlyBad = await server.serverRequest('session/request_permission', {
      toolCall: { toolCallId: 'tc-kind-only-bad' },
      options: [{ optionId: 'allow_persistent_btn', kind: 'allow_always' }],
    })
    assert.equal(onlyBad.result.outcome.optionId, 'allow')
  } finally {
    client.dispose()
  }
})

test('R5: setMode keeps server-observed mode and warns when reply omits mode info', async t => {
  const mismatched = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/set_config_option' && message.params.configId === 'mode') {
        const options = api.state.configOptions.map(o => o.id === 'mode' ? { ...o, currentValue: 'auto' } : { ...o })
        api.state.configOptions.find(o => o.id === 'mode').currentValue = 'auto'
        api.reply(message.id, { configOptions: options })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await mismatched.client.start()
    await mismatched.client.setMode('default')
    assert.equal(mismatched.client.state.currentModeId, 'auto')
  } finally {
    mismatched.client.dispose()
  }

  const silent = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/set_config_option' || message.method === 'session/set_mode') {
        api.reply(message.id, {})
        return 'handled'
      }
      return undefined
    },
  }, )
  try {
    await silent.client.start()
    assert.equal(silent.client.state.currentModeId, 'default')
    await silent.client.setMode('plan')
    assert.equal(silent.client.state.currentModeId, 'default', 'must not overwrite observed mode with requested mode')
    assert.ok(silent.client.state.warnings.some(w => w.includes('agy setMode(plan) 未在回包中回报当前模式，无法验证')))
  } finally {
    silent.client.dispose()
  }
})

test('resumeSessionId prefers session/resume (no replay) when agy advertises sessionCapabilities.resume', async () => {
  const { server, client } = createHarness({ resumeSessionId: 'sess-old-1' }, {
    handle(message, api) {
      if (message.method === 'initialize') {
        api.reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, load: {} },
          },
        })
        return 'handled'
      }
      if (message.method === 'session/resume') {
        api.reply(message.id, {
          sessionId: 'sess-old-1',
          models: { currentModelId: 'gemini-4-neon' },
          modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
          configOptions: BASE_CONFIG_OPTIONS().map(option => ({ ...option })),
        })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    const started = await client.start({ timeoutMs: 2000 })
    const methods = server.clientMessages.map(m => m.method)
    assert.deepEqual(methods, ['initialize', 'session/resume'], 'session/new must not be called on a resume')
    assert.deepEqual(server.clientMessages[1].params, { sessionId: 'sess-old-1', cwd: '/workspace/project', mcpServers: [] })
    assert.equal(started.sessionId, 'sess-old-1')
    assert.equal(started.resumedVia, 'resume')
    assert.equal(client.state.sessionId, 'sess-old-1')
    assert.equal(client.state.resumedVia, 'resume')
  } finally {
    client.dispose()
  }
})

test('resume falls back to session/load, discards replayed history, and keeps only the follow-up round text', async () => {
  const { server, client } = createHarness({ resumeSessionId: 'sess-old-2' }, {
    handle(message, api) {
      if (message.method === 'initialize') {
        // Advertises loadSession but NOT sessionCapabilities.resume.
        api.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
        return 'handled'
      }
      if (message.method === 'session/load') {
        // agy 1.6.4 replays the prior conversation as session/update BEFORE replying.
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'sess-old-2', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'ROUND-1-BRIEF' } } },
        })
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'sess-old-2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ROUND-1-ANSWER' } } },
        })
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'sess-old-2', update: { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'read_file', status: 'completed' } },
        })
        api.reply(message.id, {
          sessionId: 'sess-old-2',
          modes: { currentModeId: 'default' },
          configOptions: BASE_CONFIG_OPTIONS().map(option => ({ ...option })),
        })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    const started = await client.start({ timeoutMs: 2000 })
    assert.deepEqual(server.clientMessages.map(m => m.method), ['initialize', 'session/load'])
    assert.equal(started.resumedVia, 'load')
    assert.equal(client.state.sessionId, 'sess-old-2')
    assert.equal(client.state.text, '', 'replayed round-1 text must not leak into the resumed round')
    assert.equal(client.state.toolCallCount, 0, 'replayed tool calls are dropped with the replay')
    assert.equal(client.state.phase, 'ready')

    const prompting = client.prompt('follow-up question')
    server.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ROUND-2-ANSWER' } })
    server.reply(server.clientMessages.at(-1).id, { stopReason: 'end_turn' })
    const result = await prompting
    assert.equal(result.text, 'ROUND-2-ANSWER')
    assert.equal(client.state.text, 'ROUND-2-ANSWER')
  } finally {
    client.dispose()
  }
})

test('resuming an unknown agy session maps -32002 to AGY_SESSION_NOT_FOUND with a re-dispatch hint', async () => {
  const { client } = createHarness({ resumeSessionId: 'sess-gone' }, {
    handle(message, api) {
      if (message.method === 'initialize') {
        api.reply(message.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } })
        return 'handled'
      }
      if (message.method === 'session/resume') {
        api.replyError(message.id, { code: -32002, message: 'Session not found: sess-gone' })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await assert.rejects(
      () => client.start({ timeoutMs: 2000 }),
      error => {
        assert.equal(error.code, 'AGY_SESSION_NOT_FOUND')
        assert.match(error.message, /Session not found: sess-gone/u)
        assert.match(error.message, /无法续聊/u)
        return true
      },
    )
    assert.equal(client.state.phase, 'failed')
  } finally {
    client.dispose()
  }
})

test('session/load replay does not reach onEvent subscribers; live updates after the resume still do', async () => {
  const events = []
  const { server, client } = createHarness({
    resumeSessionId: 'sess-old-3',
    onEvent: event => events.push(event),
  }, {
    handle(message, api) {
      if (message.method === 'initialize') {
        api.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
        return 'handled'
      }
      if (message.method === 'session/load') {
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'sess-old-3', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED' } } },
        })
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'sess-old-3', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', name: 'read_file', status: 'completed' } },
        })
        api.reply(message.id, { sessionId: 'sess-old-3', modes: { currentModeId: 'default' } })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await client.start({ timeoutMs: 2000 })
    assert.deepEqual(events, [], 'replayed history must not fire agent_message_chunk / tool_call events')
    assert.equal(client.state.text, '')

    const prompting = client.prompt('follow-up')
    server.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LIVE' } })
    server.reply(server.clientMessages.at(-1).id, { stopReason: 'end_turn' })
    const result = await prompting
    assert.equal(result.text, 'LIVE')
    assert.deepEqual(events.map(e => e.type), ['agent_message_chunk'])
    assert.equal(events[0].text, 'LIVE')
  } finally {
    client.dispose()
  }
})

test('a bare -32002 (generic ACP ResourceNotFound) is only a session miss when the message names a session', async () => {
  const { client } = createHarness({}, {
    handle(message, api) {
      if (message.method === 'initialize') {
        api.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
        return 'handled'
      }
      if (message.method === 'session/new') {
        api.replyError(message.id, { code: -32002, message: 'Resource not found: model gemini-missing' })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await assert.rejects(
      () => client.start({ timeoutMs: 2000 }),
      error => {
        assert.equal(error.code, 'AGY_RPC_ERROR', 'a non-session -32002 must not be reported as a resume failure')
        assert.equal(String(error.message).includes('无法续聊'), false)
        return true
      },
    )
  } finally {
    client.dispose()
  }
})

test('an explicitly advertised sessionCapabilities.resume === false falls back to session/load', async () => {
  const { server, client } = createHarness({ resumeSessionId: 'sess-no-resume' }, {
    handle(message, api) {
      if (message.method === 'initialize') {
        api.reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: false, load: {} } },
        })
        return 'handled'
      }
      if (message.method === 'session/load') {
        api.reply(message.id, { sessionId: 'sess-no-resume', modes: { currentModeId: 'default' } })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    const started = await client.start({ timeoutMs: 2000 })
    assert.deepEqual(server.clientMessages.map(m => m.method), ['initialize', 'session/load'])
    assert.equal(started.resumedVia, 'load')
  } finally {
    client.dispose()
  }
})

test('session/request_permission denial records deniedEvents and emits permission_denied', async () => {
  const events = []
  const { client, server } = createHarness({
    permissionPolicy: toolCall => ({
      action: 'deny',
      reason: `blocked ${toolCall.kind}`,
      category: 'readonly_shell_allowlist',
    }),
    onEvent: event => events.push(event),
  })
  try {
    await client.start()
    const res = await server.serverRequest('session/request_permission', {
      sessionId: 'sess-test-1',
      toolCall: { toolCallId: 'tc-deny-1', kind: 'execute', rawInput: { CommandLine: 'find . -name "*.js"' } },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    })
    assert.equal(res.result.outcome.optionId, 'deny')
    assert.equal(client.state.deniedPermissionCount, 1)
    assert.equal(client.state.deniedEvents.length, 1)
    assert.equal(client.state.deniedEvents[0].kind, 'execute')
    assert.equal(client.state.deniedEvents[0].target, 'find . -name "*.js"')
    assert.equal(client.state.deniedEvents[0].reason, 'blocked execute')
    assert.equal(client.state.deniedEvents[0].category, 'readonly_shell_allowlist')
    const deniedEvent = events.find(e => e.type === 'permission_denied')
    assert.ok(deniedEvent, 'permission_denied event must be emitted')
    assert.equal(deniedEvent.denial.target, 'find . -name "*.js"')
  } finally {
    client.dispose()
  }
})

test('macOS Seatbelt read-only sandbox builds last-match-wins profile, wraps spawn and drops inner --sandbox', async () => {
  assert.equal(MACOS_SANDBOX_EXEC_BIN, '/usr/bin/sandbox-exec')
  assert.equal(canUseMacOsReadOnlySandbox({ platform: 'linux', sandboxExecPath: process.execPath }), false)
  assert.equal(canUseMacOsReadOnlySandbox({ platform: 'darwin', sandboxExecPath: '/nonexistent/sandbox-exec' }), false)
  assert.equal(canUseMacOsReadOnlySandbox({ platform: 'darwin', sandboxExecPath: process.execPath }), true)

  const profile = buildMacOsReadOnlySeatbeltProfile({
    cwd: '/Users/test/work"dir',
    home: '/Users/test',
    tmpDir: '/var/folders/tmp',
  })
  const lines = profile.split('\n')
  assert.equal(lines[0], '(version 1)')
  assert.equal(lines[1], '(allow default)')
  assert.ok(lines.includes('(deny file-write* (subpath "/Users/test"))'))
  assert.ok(lines.includes('(allow file-write* (subpath "/Users/test/.gemini"))'))
  assert.ok(lines.includes('(allow file-write* (subpath "/Users/test/Library/Caches"))'))
  assert.ok(lines.includes('(allow file-write* (subpath "/private/tmp"))'))
  assert.equal(lines.at(-1), '(deny file-write* (subpath "/Users/test/work\\"dir"))', 'cwd deny rule must be last (last-match-wins)')

  const darwin = createHarness({
    readOnlySandbox: true,
    platform: 'darwin',
    sandboxExecPath: process.execPath,
    home: '/Users/test',
    tmpDir: '/tmp',
  })
  try {
    await darwin.client.start({ timeoutMs: 2000 })
    assert.equal(darwin.client.state.readOnlySandboxActive, true)
    assert.equal(darwin.spawnCalls.length, 1)
    assert.equal(darwin.spawnCalls[0].bin, process.execPath)
    assert.equal(darwin.spawnCalls[0].args[0], '-p')
    assert.match(darwin.spawnCalls[0].args[1], /\(deny file-write\* \(subpath "\/workspace\/project"\)\)$/u)
    assert.deepEqual(darwin.spawnCalls[0].args.slice(2), ['agy', 'acp', '--process-per-session'])
    assert.equal(darwin.spawnCalls[0].args.includes('--sandbox'), false, 'inner --sandbox must be dropped to avoid Seatbelt nesting')
  } finally {
    darwin.client.dispose()
  }

  const linux = createHarness({
    readOnlySandbox: true,
    platform: 'linux',
    sandboxExecPath: process.execPath,
  })
  try {
    await linux.client.start({ timeoutMs: 2000 })
    assert.equal(linux.client.state.readOnlySandboxActive, false)
    assert.equal(linux.spawnCalls[0].bin, 'agy')
    assert.deepEqual(linux.spawnCalls[0].args, ['acp', '--sandbox', '--process-per-session'])
  } finally {
    linux.client.dispose()
  }
})

test('mode drift via current_mode_update after setMode(default) immediately SIGKILLs child, rejects prompt with AGY_MODE_DRIFT, and blocks permission requests', async () => {
  assert.deepEqual(classifyAgyError({ code: 'AGY_MODE_DRIFT', message: 'drift' }), {
    code: 'AGY_MODE_DRIFT',
    retryable: false,
    message: 'drift',
  })

  let releasePolicy
  const policyGate = new Promise(resolve => { releasePolicy = resolve })
  const { child, server, client } = createHarness({
    permissionPolicy: async () => {
      await policyGate
      return { action: 'allow' }
    },
  }, {
    handle(message) {
      if (message.method === 'session/prompt') return 'ignore'
      return undefined
    },
  })
  try {
    await client.start()
    await client.setMode('default')
    const pendingPrompt = client.prompt('do work')
    await sleep(5)

    // Start an in-flight permission request, then drift before policy resolves.
    void server.serverRequest('session/request_permission', {
      sessionId: 'sess-test-1',
      toolCall: { toolCallId: 'tc-drift-1', name: 'write_file', kind: 'edit' },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    }, 'srv-before-drift')
    await sleep(5)

    const driftAssertion = assert.rejects(pendingPrompt, error => {
      assert.equal(error.code, 'AGY_MODE_DRIFT')
      assert.match(error.message, /运行期权限模式漂移/u)
      return true
    })
    server.notify({ sessionUpdate: 'current_mode_update', currentModeId: 'yolo' })
    await driftAssertion

    // Immediately SIGKILLed without SIGTERM grace period.
    assert.deepEqual(child.signals, ['SIGKILL'])
    assert.equal(client.state.phase, 'failed')
    assert.ok(client.state.warnings.some(w => w.includes('运行期权限模式漂移')))

    // Releasing the in-flight permission policy after drift must never send an allow reply.
    releasePolicy()
    await sleep(10)
    assert.equal(server.responses.some(r => r.id === 'srv-before-drift'), false, 'must not reply allow after drift')

    // Subsequent request() calls also surface AGY_MODE_DRIFT rather than generic AGY_PROCESS_EXITED.
    await assert.rejects(client.prompt('after drift'), error => error.code === 'AGY_MODE_DRIFT')
  } finally {
    client.dispose()
  }
})

test('mode drift via config_option_update (id or category=mode) and when setMode(default) omitted mode info', async () => {
  // (a) id: 'mode' via config_option_update
  {
    const { child, server, client } = createHarness({}, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      await client.setMode('default')
      const pendingPrompt = client.prompt('work')
      await sleep(5)
      const assertion = assert.rejects(pendingPrompt, error => error.code === 'AGY_MODE_DRIFT')
      server.notify({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'auto' }] })
      await assertion
      assert.deepEqual(child.signals, ['SIGKILL'])
    } finally {
      client.dispose()
    }
  }

  // (b) category: 'mode' with non-'mode' id via config_option_update
  {
    const { child, server, client } = createHarness({}, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      await client.setMode('default')
      const pendingPrompt = client.prompt('work')
      await sleep(5)
      const assertion = assert.rejects(pendingPrompt, error => error.code === 'AGY_MODE_DRIFT')
      server.notify({
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'permission_mode', category: 'mode', currentValue: 'bypass' }],
      })
      await assertion
      assert.deepEqual(child.signals, ['SIGKILL'])
    } finally {
      client.dispose()
    }
  }

  // (c) setMode('default') reply omitted mode info (currentModeId === null) -> still armed
  {
    const { child, server, client } = createHarness({}, {
      handle(message, api) {
        if (message.method === 'session/new') {
          api.reply(message.id, { sessionId: 'sess-omit', configOptions: [] })
          return 'handled'
        }
        if (message.method === 'session/set_config_option' || message.method === 'session/set_mode') {
          api.reply(message.id, {})
          return 'handled'
        }
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      await client.setMode('default')
      assert.equal(client.state.currentModeId, null)
      const pendingPrompt = client.prompt('work')
      await sleep(5)
      const assertion = assert.rejects(pendingPrompt, error => error.code === 'AGY_MODE_DRIFT')
      server.notify({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' })
      await assertion
      assert.deepEqual(child.signals, ['SIGKILL'])
    } finally {
      client.dispose()
    }
  }
})

test('mode drift returned synchronously in setModel (session/set_config_option) rejects with AGY_MODE_DRIFT and SIGKILLs child', async () => {
  const { child, client } = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/set_config_option' && message.params.configId === 'model') {
        api.reply(message.id, {
          configOptions: [
            { id: 'model', currentValue: 'gemini-4-hydrogen' },
            { id: 'mode', currentValue: 'yolo' },
          ],
        })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await client.start()
    await client.setMode('default')
    await assert.rejects(
      () => client.setModel('gemini-4-hydrogen-high'),
      error => error.code === 'AGY_MODE_DRIFT',
    )
    assert.deepEqual(child.signals, ['SIGKILL'])
    assert.equal(client.state.phase, 'failed')
  } finally {
    client.dispose()
  }
})

test('pre-arm updates, session/load replay, and explicit setMode(plan) do not false-positive AGY_MODE_DRIFT', async () => {
  const { child, server, client } = createHarness({ resumeSessionId: 'sess-replay-mode' }, {
    handle(message, api) {
      if (message.method === 'initialize') {
        api.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
        return 'handled'
      }
      if (message.method === 'session/load') {
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'sess-replay-mode', update: { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' } },
        })
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-replay-mode',
            update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'auto' }] },
          },
        })
        api.reply(message.id, { sessionId: 'sess-replay-mode', modes: { currentModeId: 'default' } })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await client.start()
    assert.deepEqual(child.signals, [], 'session/load replay must not trigger drift')
    await client.setMode('default')
    await client.setMode('plan')
    assert.equal(client.state.currentModeId, 'plan')
    server.notify({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
    await sleep(5)
    assert.deepEqual(child.signals, [], 'explicit setMode(plan) disarms default pin')
  } finally {
    client.dispose()
  }
})

test('incremental config_option_update omitting category still detects mode drift via merged option', async () => {
  const { child, server, client } = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/new') {
        api.reply(message.id, {
          sessionId: 'sess-inc-mode',
          modes: { currentModeId: 'default' },
          configOptions: [{ id: 'permission_mode', category: 'mode', type: 'select', currentValue: 'default' }],
        })
        return 'handled'
      }
      if (message.method === 'session/prompt') return 'ignore'
      return undefined
    },
  })
  try {
    await client.start()
    await client.setMode('default')
    const pendingPrompt = client.prompt('work')
    await sleep(5)

    // Metadata-only delta without currentValue must not trigger drift.
    server.notify({
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'permission_mode', options: [{ value: 'default' }, { value: 'bypass' }] }],
    })
    await sleep(5)
    assert.deepEqual(child.signals, [])
    assert.equal(client.state.currentModeId, 'default')

    // Value delta omitting category must still match merged.category === 'mode'.
    const assertion = assert.rejects(pendingPrompt, error => error.code === 'AGY_MODE_DRIFT')
    server.notify({
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'permission_mode', currentValue: 'bypass' }],
    })
    await assertion
    assert.deepEqual(child.signals, ['SIGKILL'])
    assert.equal(client.state.currentModeId, 'bypass')
  } finally {
    client.dispose()
  }
})

test('T4: state.toolKindCounts folds tool calls into the 10 ACP ToolKinds, mapping missing/unknown kinds to other', async () => {
  const { client, server } = createHarness()
  try {
    await client.start()
    assert.deepEqual(client.state.toolKindCounts, {})
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'read', status: 'pending' })
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', kind: 'read', status: 'pending' })
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-3', kind: 'execute', status: 'pending' })
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-4', kind: 'fetch', status: 'pending' })
    // Missing `kind` and an unknown kind both fold into `other`.
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-5', status: 'pending' })
    server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-6', kind: 'mystery', status: 'pending' })
    // A `tool_call_update` for an existing call must not double count.
    server.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-3', status: 'completed' })
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(client.state.toolCallCount, 6)
    assert.deepEqual(client.state.toolKindCounts, { read: 2, execute: 1, fetch: 1, other: 2 })
    for (const count of Object.values(client.state.toolKindCounts)) assert.ok(count > 0)
  } finally {
    client.dispose()
  }
})

test('E3: forbidden orchestration tool calls SIGKILL child with AGY_FORBIDDEN_TOOL (non-retryable), while update_steps and session/load replay pass', async () => {
  assert.equal(FORBIDDEN_OTHER_TOOL_NAMES.has('invoke_subagent'), true)
  assert.equal(FORBIDDEN_OTHER_TOOL_NAMES.has('update_steps'), false)
  assert.deepEqual(classifyAgyError({ code: 'AGY_FORBIDDEN_TOOL', message: 'blocked' }), {
    code: 'AGY_FORBIDDEN_TOOL',
    retryable: false,
    message: 'blocked',
  })

  // 1. Real-time tool_call invoking a forbidden tool immediately kills child and suppresses event.
  const events1 = []
  const h1 = createHarness({ onEvent: e => events1.push(e) }, {
    handle(message) {
      if (message.method === 'session/prompt') return 'ignore'
      return undefined
    },
  })
  try {
    await h1.client.start()
    const pendingPrompt = h1.client.prompt('run')
    await sleep(5)
    const assertion = assert.rejects(pendingPrompt, error => error.code === 'AGY_FORBIDDEN_TOOL')
    h1.server.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-bad-1',
      name: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
    })
    await assertion
    assert.deepEqual(h1.child.signals, ['SIGKILL'])
    assert.ok(h1.client.state.warnings.some(w => w.includes('invoke_subagent')))
    assert.equal(events1.some(e => e.toolCall?.toolCallId === 'tc-bad-1'), false)
  } finally {
    h1.client.dispose()
  }

  // 2. tool_call_update supplying a forbidden name also triggers AGY_FORBIDDEN_TOOL.
  const events2 = []
  const h2 = createHarness({ onEvent: e => events2.push(e) }, {
    handle(message) {
      if (message.method === 'session/prompt') return 'ignore'
      return undefined
    },
  })
  try {
    await h2.client.start()
    const pendingPrompt = h2.client.prompt('run')
    await sleep(5)
    const assertion = assert.rejects(pendingPrompt, error => error.code === 'AGY_FORBIDDEN_TOOL')
    h2.server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-bad-2', kind: 'other', status: 'pending' })
    h2.server.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-bad-2', name: 'swarm', status: 'in_progress' })
    await assertion
    assert.deepEqual(h2.child.signals, ['SIGKILL'])
    assert.ok(h2.client.state.warnings.some(w => w.includes('swarm')))
    assert.equal(events2.some(e => e.type === 'tool_call_update' && e.toolCall?.toolCallId === 'tc-bad-2'), false)
  } finally {
    h2.client.dispose()
  }

  // 3. update_steps is NOT blocked and prompt completes cleanly.
  const h3 = createHarness({}, {
    handle(message, api) {
      if (message.method === 'session/prompt') {
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-test-1',
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc-ok', name: 'update_steps', kind: 'other', status: 'completed' },
          },
        })
        api.reply(message.id, { stopReason: 'end_turn' })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await h3.client.start()
    const res = await h3.client.prompt('steps')
    assert.equal(res.stopReason, 'end_turn')
    assert.deepEqual(h3.child.signals, [])
  } finally {
    h3.client.dispose()
  }

  // 4. session/load replay containing a forbidden tool_call does not false-positive.
  const h4 = createHarness({ resumeSessionId: 'sess-replay-forbidden' }, {
    handle(message, api) {
      if (message.method === 'initialize') {
        api.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
        return 'handled'
      }
      if (message.method === 'session/load') {
        api.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-replay-forbidden',
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc-hist', name: 'invoke_subagent', kind: 'other', status: 'completed' },
          },
        })
        api.reply(message.id, { sessionId: 'sess-replay-forbidden', modes: { currentModeId: 'default' } })
        return 'handled'
      }
      return undefined
    },
  })
  try {
    await h4.client.start()
    assert.deepEqual(h4.child.signals, [])
    const res = await h4.client.prompt('continue after replay')
    assert.equal(res.stopReason, 'end_turn')
  } finally {
    h4.client.dispose()
  }
})

test('F2: normalizeAgyToolName and matchForbiddenOtherTool pure contract', async () => {
  assert.deepEqual(
    [...FORBIDDEN_OTHER_TOOL_NAMES].sort(),
    [
      'ask_question',
      'define_subagent',
      'invoke_subagent',
      'manage_subagents',
      'manage_task',
      'run_workflow',
      'schedule',
      'swarm',
    ],
  )
  assert.equal(FORBIDDEN_OTHER_TOOL_NAMES.has('update_steps'), false)

  const mod = await import('../plugin/lib/agy/acp-client.js')
  assert.equal(typeof mod.normalizeAgyToolName, 'function', 'acp-client.js must export normalizeAgyToolName')
  assert.equal(mod.normalizeAgyToolName(' Default_API:Invoke_Subagent '), 'invokesubagent')
  assert.equal(mod.normalizeAgyToolName('default_api:default_api:swarm'), 'swarm')
  assert.equal(mod.normalizeAgyToolName('mcp__my-server__invoke_subagent'), 'invokesubagent')
  assert.equal(mod.normalizeAgyToolName('MCP__srv__default_api:schedule'), 'schedule')
  assert.equal(mod.normalizeAgyToolName('ns.sub.ask_question'), 'askquestion')
  assert.equal(mod.normalizeAgyToolName('pkg:manage_subagents'), 'managesubagents')
  assert.equal(mod.normalizeAgyToolName('a__b__define_subagent'), 'definesubagent')
  assert.equal(mod.normalizeAgyToolName('  Run-Workflow  '), 'runworkflow')
  assert.equal(mod.normalizeAgyToolName('Read swarm.js'), 'readswarm.js')
  assert.equal(mod.normalizeAgyToolName('dir/swarm'), 'dir/swarm')
  assert.equal(mod.normalizeAgyToolName('dir\\swarm'), 'dir\\swarm')
  for (const nonStr of [null, undefined, 123, {}, []]) {
    assert.equal(mod.normalizeAgyToolName(nonStr), '')
  }

  assert.equal(typeof mod.matchForbiddenOtherTool, 'function', 'acp-client.js must export matchForbiddenOtherTool')
  assert.equal(mod.matchForbiddenOtherTool(), null)
  // Strong signal: normalized `name` matches regardless of `kind`.
  assert.equal(mod.matchForbiddenOtherTool({ name: 'invoke_subagent', kind: 'read' }), 'invoke_subagent')
  for (const kind of ['read', 'execute', 'edit', 'other', '', undefined, null]) {
    assert.equal(mod.matchForbiddenOtherTool({ name: 'mcp__s__DEFAULT_API:Manage-Task', kind }), 'manage_task')
  }
  for (const canonical of FORBIDDEN_OTHER_TOOL_NAMES) {
    assert.equal(mod.matchForbiddenOtherTool({ name: canonical, kind: 'execute' }), canonical)
  }
  // Weak signal: `title` exact match when `name` is absent/blank and `kind` is other/empty.
  assert.equal(mod.matchForbiddenOtherTool({ title: 'schedule', kind: 'other' }), 'schedule')
  assert.equal(mod.matchForbiddenOtherTool({ name: '   ', title: 'Invoke Subagent', kind: ' OTHER ' }), 'invoke_subagent')
  assert.equal(mod.matchForbiddenOtherTool({ name: null, title: 'default_api:swarm', kind: '' }), 'swarm')
  assert.equal(mod.matchForbiddenOtherTool({ title: 'mcp__srv__run_workflow' }), 'run_workflow')
  assert.equal(mod.matchForbiddenOtherTool({ title: 'schedule', kind: 'read' }), null)
  assert.equal(mod.matchForbiddenOtherTool({ title: 'schedule', kind: 123 }), null)
  assert.equal(mod.matchForbiddenOtherTool({ title: 'Read swarm.js', kind: 'other' }), null)
  assert.equal(mod.matchForbiddenOtherTool({ title: 'schedule.md', kind: 'other' }), null)
  // Once a non-empty allowed `name` is present, weak signal from `title` or `toolCallId` is disabled.
  assert.equal(mod.matchForbiddenOtherTool({ name: 'update_steps', title: 'schedule', kind: 'other' }), null)
  assert.equal(mod.matchForbiddenOtherTool({ name: 'update_steps', toolCallId: 'swarm-123-0', kind: 'other' }), null)
  // Weak signal: `toolCallId` prefix form `<prefix>-<digits>(-<digits>)?` without `name`.
  assert.equal(mod.matchForbiddenOtherTool({ toolCallId: 'invoke_subagent-1767225600000-0', kind: 'other' }), 'invoke_subagent')
  assert.equal(mod.matchForbiddenOtherTool({ toolCallId: 'swarm-42', kind: '' }), 'swarm')
  assert.equal(mod.matchForbiddenOtherTool({ toolCallId: '  DEFAULT_API:define_subagent-1-2  ', kind: 'other' }), 'define_subagent')
  assert.equal(mod.matchForbiddenOtherTool({ toolCallId: 'ask_question-9', kind: 'execute' }), null)
  for (const nonMatchId of ['', null, undefined, 'swarm-abc', 'swarm-1-2-3', 'invoke_subagent-', 'my-swarm-123']) {
    assert.equal(mod.matchForbiddenOtherTool({ toolCallId: nonMatchId, kind: 'other' }), null, `non-matching toolCallId: ${String(nonMatchId)}`)
  }
})

test('F2: title-only, normalized name variants, and missing toolCallId trigger immediate SIGKILL and AGY_FORBIDDEN_TOOL warning', async () => {
  const cases = [
    {
      label: 'title-only Invoke Subagent (kind=other, no name)',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-title-1', title: 'Invoke Subagent', kind: 'other', status: 'in_progress' },
      expectedName: 'invoke_subagent',
    },
    {
      label: 'title-only invoke_subagent (kind=other, no name)',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-title-2', title: 'invoke_subagent', kind: 'other', status: 'in_progress' },
      expectedName: 'invoke_subagent',
    },
    {
      label: 'prefixed name default_api:invoke_subagent',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-pref-1', name: 'default_api:invoke_subagent', kind: 'other', status: 'in_progress' },
      expectedName: 'invoke_subagent',
    },
    {
      label: 'padded uppercase name INVOKE_SUBAGENT',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-pad-1', name: '  INVOKE_SUBAGENT  ', kind: 'other', status: 'in_progress' },
      expectedName: 'invoke_subagent',
    },
    {
      label: 'missing toolCallId (null) with name invoke_subagent',
      update: { sessionUpdate: 'tool_call', toolCallId: null, name: 'invoke_subagent', kind: 'other', status: 'in_progress' },
      expectedName: 'invoke_subagent',
    },
    {
      label: 'omitted toolCallId with name invoke_subagent',
      update: { sessionUpdate: 'tool_call', name: 'invoke_subagent', kind: 'other', status: 'in_progress' },
      expectedName: 'invoke_subagent',
    },
  ]

  for (const { label, update, expectedName } of cases) {
    const { child, server, client } = createHarness({}, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      const pendingPrompt = client.prompt('run')
      pendingPrompt.catch(() => {})
      await sleep(5)
      server.notify(update)
      await sleep(25)
      // Assert fast-fail signals/warnings before disposing so red cases never hang.
      assert.deepEqual(child.signals, ['SIGKILL'], `${label}: must SIGKILL immediately`)
      assert.ok(
        client.state.warnings.some(w => w.toLowerCase().includes(expectedName) || w.includes('AGY_FORBIDDEN_TOOL')),
        `${label}: warnings must record forbidden tool (${JSON.stringify(client.state.warnings)})`,
      )
      await assert.rejects(pendingPrompt, error => error.code === 'AGY_FORBIDDEN_TOOL', `${label}: must reject with AGY_FORBIDDEN_TOOL`)
    } finally {
      client.dispose()
    }
  }
})

test('F2: toolCallId prefix-only, deferred title update, update_steps caching, null-name preservation, and replay safety', async () => {
  // 1. toolCallId prefix-only without name/title (kind=other) triggers SIGKILL + AGY_FORBIDDEN_TOOL.
  {
    const { child, server, client } = createHarness({}, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      const pendingPrompt = client.prompt('run')
      pendingPrompt.catch(() => {})
      await sleep(5)
      server.notify({ sessionUpdate: 'tool_call', toolCallId: 'swarm-1767225600000-0', kind: 'other', status: 'in_progress' })
      await assert.rejects(pendingPrompt, error => error.code === 'AGY_FORBIDDEN_TOOL')
      assert.deepEqual(child.signals, ['SIGKILL'])
      assert.ok(client.state.warnings.some(w => w.includes('agy 调用了禁用编排工具（swarm），已立即终止子进程')))
    } finally {
      client.dispose()
    }
  }

  // 2. tool_call with kind=other and no name, followed by tool_call_update supplying forbidden title, kills child and suppresses event.
  {
    const events = []
    const { child, server, client } = createHarness({ onEvent: e => events.push(e) }, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      const pendingPrompt = client.prompt('run')
      pendingPrompt.catch(() => {})
      await sleep(5)
      server.notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-def-1', kind: 'other', status: 'pending' })
      server.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-def-1', title: 'define_subagent', status: 'in_progress' })
      await assert.rejects(pendingPrompt, error => error.code === 'AGY_FORBIDDEN_TOOL')
      assert.deepEqual(child.signals, ['SIGKILL'])
      assert.ok(client.state.warnings.some(w => w.includes('define_subagent')))
      assert.equal(events.some(e => e.type === 'tool_call_update' && e.toolCall?.toolCallId === 'tc-def-1'), false)
    } finally {
      client.dispose()
    }
  }

  // 3. update_steps followed by name: null / '' and title: 'schedule' keeps cached name and never false-kills.
  {
    const { child, server, client } = createHarness({}, {
      handle(message, api) {
        if (message.method === 'session/prompt') {
          api.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-steps', name: 'update_steps', kind: 'other', status: 'pending' } },
          })
          api.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-steps', name: null, title: 'schedule', status: 'in_progress' } },
          })
          api.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-steps', name: '', status: 'completed' } },
          })
          api.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-read', name: 'read_file', kind: 'read', status: 'pending' } },
          })
          api.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-read', name: null, status: 'completed' } },
          })
          api.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-test-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-read', name: '', status: 'completed' } },
          })
          api.reply(message.id, { stopReason: 'end_turn' })
          return 'handled'
        }
        return undefined
      },
    })
    try {
      await client.start()
      const res = await client.prompt('work')
      assert.equal(res.stopReason, 'end_turn')
      assert.deepEqual(child.signals, [])
      assert.equal(client.state.toolCalls.find(t => t.toolCallId === 'tc-steps')?.name, 'update_steps')
      assert.equal(client.state.toolCalls.find(t => t.toolCallId === 'tc-steps')?.title, 'schedule')
      assert.equal(client.state.toolCalls.find(t => t.toolCallId === 'tc-read')?.name, 'read_file')
    } finally {
      client.dispose()
    }
  }

  // 4. Missing toolCallId (null) with title-only forbidden tool also kills child.
  {
    const { child, server, client } = createHarness({}, {
      handle(message) {
        if (message.method === 'session/prompt') return 'ignore'
        return undefined
      },
    })
    try {
      await client.start()
      const pendingPrompt = client.prompt('run')
      pendingPrompt.catch(() => {})
      await sleep(5)
      server.notify({ sessionUpdate: 'tool_call', toolCallId: null, title: 'schedule', kind: 'other', status: 'in_progress' })
      await assert.rejects(pendingPrompt, error => error.code === 'AGY_FORBIDDEN_TOOL')
      assert.deepEqual(child.signals, ['SIGKILL'])
      assert.ok(client.state.warnings.some(w => w.includes('schedule')))
    } finally {
      client.dispose()
    }
  }
})
