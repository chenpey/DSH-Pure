import { getService } from './ctx-service.js'
import { COMMAND_NAME_RE, MAX_PAYLOAD_BYTES, isPlainObject } from './lib/shared.js'
/**
 * DSH-Pure Session Commands Remote interface (`commands.js`).
 *
 * Registers four legal command names matching `/^[a-z][a-z0-9_-]*$/`:
 *  - `pure-config` (`op: "get" | "save"`)
 *  - `pure-models` (`op: "list"`, optional)
 *  - `pure-audit`  (`op: "audit"`, optional)
 *  - `pure-review-unlock` (`op: "unlock"`, optional)
 *
 * Contract (§4.4):
 *  - ALL four commands set `recordInput: false` (still acknowledging that DSH
 *    logs `command/done` with `result.text`), so outputs are minimized, never
 *    carry secrets/credentials, and are hard-capped at 32 KiB.
 *  - `pure-config` / `pure-models` are kept as a Session-command fallback (the
 *    Plugins-page settings card talks to `settings-rpc.js` instead); the
 *    session panel only uses `pure-audit`.
 *  - Both `rawInput` and `CommandResult.text` use versioned JSON envelopes
 *    (`schemaVersion: 1`).
 *
 * DSH 0.3.0-rc.5 command definitions use `handler(invocation)` and return a
 * `CommandResult` (`{ kind: 'success' | 'error', text }`). The `execute` alias
 * is retained for local tests/embedders that call the legacy shape directly.
 */
export const name = 'dsh-pure-commands'
export const inject = ['commands', 'pureService']

const SCHEMA_VERSION = 1
export const MAX_RESULT_BYTES = MAX_PAYLOAD_BYTES
export { COMMAND_NAME_RE }

const COMMAND_NAMES = Object.freeze({
  CONFIG: 'pure-config',
  MODELS: 'pure-models',
  AUDIT: 'pure-audit',
  REVIEW_UNLOCK: 'pure-review-unlock',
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
    return { ok: false, text: overflow }
  }
  return { ok: envelope.ok === true, text }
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

function parseCommandEnvelope(rawInput, { allowEmpty = false, defaultOp = null } = {}) {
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
  const commands = getService(ctx, 'commands')
  const service = getService(ctx, 'pureService')
  if (!commands || typeof commands.register !== 'function') {
    throw new Error('dsh-pure commands requires ctx.commands.register')
  }
  if (!service) {
    throw new Error('dsh-pure commands requires ctx.pureService')
  }

  const disposers = []

  // Wrap an internal envelope runner into both DSH rc.5's `handler(invocation)`
  // contract and the legacy `execute(agent, rawInput) -> { text }` test shim.
  const register = ({ name: commandName, description, run }) => {
    const safeRun = async (agent, rawInput) => {
      try {
        return await run(agent, typeof rawInput === 'string' ? rawInput : '')
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    }
    disposers.push(commands.register({
      name: commandName,
      description,
      recordInput: false,
      async handler(invocation) {
        const result = await safeRun(invocation?.agent ?? null, invocation?.rawInput ?? '')
        return result.ok
          ? { kind: 'success', text: result.text }
          : { kind: 'error', text: result.text }
      },
      async execute(agent, rawInput) {
        const result = await safeRun(agent, rawInput)
        return { text: result.text }
      },
    }))
  }

  register({
    name: COMMAND_NAMES.CONFIG,
    description: 'DSH-Pure role/model config RPC (JSON envelope)',
    async run(_agent, rawInput) {
      const parsed = parseCommandEnvelope(rawInput, { allowEmpty: false })
      if (!parsed.ok) return errorResult(parsed.error)
      const { op, config } = parsed.envelope
      try {
        if (op === 'get') {
          return okResult(service.getConfig())
        }
        if (op === 'save') {
          if (!isPlainObject(config)) {
            return errorResult('op "save" requires a non-null "config" object')
          }
          if (!isPlainObject(config.roles) || !isPlainObject(config.workflow)) {
            return errorResult('op "save" requires a complete config with "roles" and "workflow" objects')
          }
          const saved = await service.saveConfig(config)
          // The config service reports persistence; a service stub that omits it
          // is treated as persisted (its update already resolved).
          const persisted = saved?.persisted !== false
          return okResult({ ...saved, persisted })
        }
        return errorResult(`Unsupported pure-config op: ${op}`)
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  register({
    name: COMMAND_NAMES.MODELS,
    description: 'DSH-Pure authorized DSH + Antigravity CLI models RPC (JSON envelope)',
    async run(_agent, rawInput) {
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
  })

  register({
    name: COMMAND_NAMES.AUDIT,
    description: 'DSH-Pure zero-context-overhead session audit RPC (JSON envelope)',
    async run(agent, rawInput) {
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
  })

  register({
    name: COMMAND_NAMES.REVIEW_UNLOCK,
    description: 'DSH-Pure review gate unlock RPC (JSON envelope)',
    async run(agent, rawInput) {
      const parsed = parseCommandEnvelope(rawInput, { allowEmpty: true, defaultOp: 'unlock' })
      if (!parsed.ok) return errorResult(parsed.error)
      if (parsed.envelope.op !== 'unlock') {
        return errorResult(`Unsupported pure-review-unlock op: ${parsed.envelope.op}`)
      }
      try {
        const result = await service.unlockReviewGate(agent)
        return result?.unlocked === true
          ? okResult(result)
          : errorResult(result?.error ?? '审查闸解锁失败')
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    },
  })

  ctx.effect?.(() => () => {
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  })
}
