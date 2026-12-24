/**
 * DSH-Pure Session Commands Remote interface (`commands.js`).
 *
 * Registers three legal command names matching `/^[a-z][a-z0-9_-]*$/`:
 *  - `pure-config` (`op: "get" | "save"`)
 *  - `pure-models` (`op: "list"`, optional)
 *  - `pure-audit`  (`op: "audit"`, optional)
 *
 * Contract (§4.4):
 *  - ALL three commands set `recordInput: false` (still acknowledging that DSH
 *    logs `command/done` with `result.text`, so outputs are minimized, never
 *    carry secrets/credentials, and are hard-capped at 32 KiB).
 *  - Both `rawInput` and `CommandResult.text` use versioned JSON envelopes
 *    (`schemaVersion: 1`).
 */
export const name = 'dsh-pure-commands'
export const inject = ['commands', 'pureService']

export const SCHEMA_VERSION = 1
export const MAX_RESULT_BYTES = 32768
export const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/

export const COMMAND_NAMES = Object.freeze({
  CONFIG: 'pure-config',
  MODELS: 'pure-models',
  AUDIT: 'pure-audit',
})

function encodeEnvelope(envelope) {
  const text = JSON.stringify(envelope)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_RESULT_BYTES) {
    const overflow = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      error: `Command result exceeded hard cap (${bytes} > ${MAX_RESULT_BYTES} bytes)`,
    })
    return { text: overflow }
  }
  return { text }
}

function okResult(data) {
  return encodeEnvelope({ schemaVersion: SCHEMA_VERSION, ok: true, data })
}

function errorResult(message) {
  return encodeEnvelope({
    schemaVersion: SCHEMA_VERSION,
    ok: false,
    error: typeof message === 'string' ? message : String(message),
  })
}

export function parseCommandEnvelope(rawInput, { allowEmpty = false, defaultOp = null } = {}) {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (trimmed === '') {
    if (allowEmpty) return { ok: true, envelope: { schemaVersion: SCHEMA_VERSION, op: defaultOp } }
    return { ok: false, error: 'Missing JSON input envelope (expected {"schemaVersion":1,"op":...})' }
  }
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: 'Invalid JSON input envelope' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Input envelope must be a JSON object' }
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported schemaVersion: ${JSON.stringify(parsed.schemaVersion)} (expected ${SCHEMA_VERSION})`,
    }
  }
  const op = parsed.op ?? defaultOp
  if (typeof op !== 'string' || op.trim().length === 0) {
    return { ok: false, error: 'Missing or invalid "op" in input envelope' }
  }
  return { ok: true, envelope: { ...parsed, op } }
}

export function apply(ctx) {
  const commands = ctx.get?.('commands') ?? ctx.commands
  const service = ctx.get?.('pureService') ?? ctx.pureService
  if (!commands || typeof commands.register !== 'function') {
    throw new Error('dsh-pure commands requires ctx.commands.register')
  }
  if (!service) {
    throw new Error('dsh-pure commands requires ctx.pureService')
  }

  const disposers = []

  disposers.push(commands.register({
    name: COMMAND_NAMES.CONFIG,
    description: 'DSH-Pure role/model/budget config RPC (JSON envelope)',
    recordInput: false,
    async execute(_agent, rawInput) {
      const parsed = parseCommandEnvelope(rawInput, { allowEmpty: false })
      if (!parsed.ok) return errorResult(parsed.error)
      const { op, config } = parsed.envelope
      try {
        if (op === 'get') {
          return okResult(service.getConfig())
        }
        if (op === 'save') {
          if (config === undefined) {
            return errorResult('op "save" requires a "config" object')
          }
          const saved = await service.saveConfig(config)
          return okResult(saved)
        }
        return errorResult(`Unsupported pure-config op: ${op}`)
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    },
  }))

  disposers.push(commands.register({
    name: COMMAND_NAMES.MODELS,
    description: 'DSH-Pure authorized DSH + Antigravity CLI models RPC (JSON envelope)',
    recordInput: false,
    async execute(_agent, rawInput) {
      const parsed = parseCommandEnvelope(rawInput, { allowEmpty: true, defaultOp: 'list' })
      if (!parsed.ok) return errorResult(parsed.error)
      if (parsed.envelope.op !== 'list') {
        return errorResult(`Unsupported pure-models op: ${parsed.envelope.op}`)
      }
      try {
        return okResult(await service.listModels())
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    },
  }))

  disposers.push(commands.register({
    name: COMMAND_NAMES.AUDIT,
    description: 'DSH-Pure zero-context-overhead session audit RPC (JSON envelope)',
    recordInput: false,
    async execute(agent, rawInput) {
      const parsed = parseCommandEnvelope(rawInput, { allowEmpty: true, defaultOp: 'audit' })
      if (!parsed.ok) return errorResult(parsed.error)
      if (parsed.envelope.op !== 'audit') {
        return errorResult(`Unsupported pure-audit op: ${parsed.envelope.op}`)
      }
      try {
        return okResult(await service.getAudit(agent))
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    },
  }))

  ctx.effect?.(() => () => {
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  })
}
