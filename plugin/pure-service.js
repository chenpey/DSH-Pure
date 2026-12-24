/**
 * DSH-Pure shared Host core service (`pure-service.js`).
 *
 * Shared by both Host role delegation tools and Session commands (`pure-config`,
 * `pure-models`, `pure-audit`) — and ready for direct wiring into formal
 * `@Remote` descriptors when supported by the DSH host.
 *
 * Audit design (§4.4):
 *  - Reuses `ctx.tokenMeter` (`tokenUsage`, `contextBreakdown`,
 *    `deriveTurnTokenUsage(events)`); NEVER reads token counts from `turn/end`.
 *  - Aggregates tool call counts, tool latencies, and per-role latencies from
 *    `tool/call` & `tool/result` events across main + child sessions.
 *  - Explicitly marks `contextBreakdown` as heuristic estimation.
 *  - Returns ONLY counts, latencies, and token summaries — NEVER prompts,
 *    model outputs, tool outputs, or credentials.
 */
import { spawnSync } from 'node:child_process'
import { normalizePureConfig } from './config.js'

export const name = 'dsh-pure-service'
export const inject = { optional: ['pureConfig', 'pureStateStore', 'tokenMeter', 'sessions', 'subagents', 'modelCatalog'] }

export const AUDIT_TARGET_BYTES = 4096
export const AUDIT_HARD_MAX_BYTES = 32768

function parseAgyModelsOutput(stdout) {
  const models = []
  for (const rawLine of String(stdout ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || /^model\b/i.test(line) || /^[-=]+$/u.test(line)) continue
    const token = line.split(/\s+/u)[0]
    if (token && /^[a-z0-9][a-z0-9._:-]*$/iu.test(token) && !models.includes(token)) {
      models.push(token)
    }
  }
  return models
}

function defaultListAgyModels({ agyBin = 'agy', timeoutMs = 5000 } = {}) {
  try {
    const res = spawnSync(agyBin, ['models'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.error || res.status !== 0) {
      return {
        available: false,
        models: [],
        error: res.error ? res.error.message : `agy models exited with code ${res.status}`,
      }
    }
    return {
      available: true,
      models: parseAgyModelsOutput(res.stdout),
      error: null,
    }
  } catch (error) {
    return {
      available: false,
      models: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Compute tool call counts and latency totals from session events (`tool/call`, `tool/result`).
 * Never extracts tool arguments or tool outputs.
 */
function aggregateToolEvents(events) {
  const startTimes = new Map()
  const byTool = new Map()
  let totalCalls = 0
  let totalErrors = 0
  let totalDurationMs = 0

  for (const ev of events ?? []) {
    if (!ev || typeof ev !== 'object') continue
    const type = ev.type
    if (type === 'tool/call') {
      const id = ev.callId ?? ev.id
      const toolName = typeof ev.name === 'string' ? ev.name : 'unknown'
      const ts = typeof ev.timestamp === 'number' ? ev.timestamp : null
      totalCalls++
      const bucket = byTool.get(toolName) ?? { calls: 0, errors: 0, totalMs: 0 }
      bucket.calls++
      byTool.set(toolName, bucket)
      if (id !== undefined && ts !== null) startTimes.set(id, { toolName, ts })
    } else if (type === 'tool/result') {
      const id = ev.callId ?? ev.id
      const started = id !== undefined ? startTimes.get(id) : undefined
      const toolName = typeof ev.name === 'string' ? ev.name : (started?.toolName ?? 'unknown')
      const bucket = byTool.get(toolName) ?? { calls: 0, errors: 0, totalMs: 0 }
      if (ev.isError === true) {
        totalErrors++
        bucket.errors++
      }
      let durationMs = typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? ev.durationMs : null
      if (durationMs === null && started && typeof ev.timestamp === 'number') {
        durationMs = Math.max(0, ev.timestamp - started.ts)
      }
      if (durationMs !== null) {
        totalDurationMs += durationMs
        bucket.totalMs += durationMs
      }
      byTool.set(toolName, bucket)
    }
  }

  return {
    totalCalls,
    totalErrors,
    totalDurationMs: Math.round(totalDurationMs),
    byTool: Object.fromEntries(
      [...byTool.entries()]
        .sort((a, b) => b[1].calls - a[1].calls)
        .slice(0, 20)
        .map(([k, v]) => [k, { calls: v.calls, errors: v.errors, totalMs: Math.round(v.totalMs) }]),
    ),
  }
}

function readEventsOfSession(session) {
  if (!session) return []
  if (typeof session.getEvents === 'function') return session.getEvents() ?? []
  if (Array.isArray(session.events)) return session.events
  return []
}

function extractTokenUsage(tokenMeter, session, events) {
  if (!tokenMeter) {
    return {
      source: 'unavailable',
      tokenUsage: null,
      contextBreakdown: null,
      turnsCount: 0,
      turnTotals: null,
    }
  }
  const tokenUsage = typeof tokenMeter.tokenUsage === 'function'
    ? tokenMeter.tokenUsage(session)
    : (tokenMeter.tokenUsage ?? null)
  const rawBreakdown = typeof tokenMeter.contextBreakdown === 'function'
    ? tokenMeter.contextBreakdown(session)
    : (tokenMeter.contextBreakdown ?? null)
  const derivedTurns = typeof tokenMeter.deriveTurnTokenUsage === 'function'
    ? (tokenMeter.deriveTurnTokenUsage(events) ?? [])
    : []

  const safeUsage = tokenUsage && typeof tokenUsage === 'object'
    ? {
        inputTokens: Number(tokenUsage.inputTokens ?? tokenUsage.uncachedInputTokens ?? 0),
        cachedInputTokens: Number(tokenUsage.cachedInputTokens ?? tokenUsage.cacheReadTokens ?? 0),
        cacheWriteTokens: Number(tokenUsage.cacheWriteTokens ?? 0),
        outputTokens: Number(tokenUsage.outputTokens ?? 0),
      }
    : null

  const safeBreakdown = rawBreakdown && typeof rawBreakdown === 'object'
    ? {
        systemTokens: Number(rawBreakdown.system ?? rawBreakdown.systemTokens ?? 0),
        toolsTokens: Number(rawBreakdown.tools ?? rawBreakdown.toolsTokens ?? 0),
        messagesTokens: Number(rawBreakdown.messages ?? rawBreakdown.messageTokens ?? 0),
        isHeuristicEstimate: true,
        estimationNote: 'Heuristic estimate from ctx.tokenMeter.contextBreakdown; not billing or exact attribution.',
      }
    : null

  let turnInput = 0
  let turnOutput = 0
  for (const t of Array.isArray(derivedTurns) ? derivedTurns : []) {
    turnInput += Number(t?.inputTokens ?? 0)
    turnOutput += Number(t?.outputTokens ?? 0)
  }

  return {
    source: 'ctx.tokenMeter',
    tokenUsage: safeUsage,
    contextBreakdown: safeBreakdown,
    turnsCount: Array.isArray(derivedTurns) ? derivedTurns.length : 0,
    turnTotals: { inputTokens: turnInput, outputTokens: turnOutput },
  }
}

export function createPureService(ctx, internals = {}) {
  const listAgyModelsFn = internals.listAgyModels ?? defaultListAgyModels

  const getDshAuthorizedModels = async () => {
    const subagents = ctx.get?.('subagents') ?? ctx.subagents
    const catalog = ctx.get?.('modelCatalog') ?? ctx.modelCatalog
    try {
      if (subagents && typeof subagents.listAuthorizedModels === 'function') {
        const list = await subagents.listAuthorizedModels()
        return Array.isArray(list) ? list : []
      }
      if (subagents && typeof subagents.getModelSelectionAllowlist === 'function') {
        const list = await subagents.getModelSelectionAllowlist()
        return Array.isArray(list) ? list : []
      }
      if (catalog && typeof catalog.list === 'function') {
        const list = await catalog.list()
        return Array.isArray(list) ? list : []
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure service: failed to read DSH model allowlist: ${error instanceof Error ? error.message : String(error)}`)
    }
    return []
  }

  return {
    getConfig() {
      const cfgSvc = ctx.get?.('pureConfig') ?? ctx.pureConfig
      return cfgSvc ? cfgSvc.get() : normalizePureConfig({})
    },

    async saveConfig(nextConfig) {
      const cfgSvc = ctx.get?.('pureConfig') ?? ctx.pureConfig
      if (!cfgSvc) throw new Error('dsh-pure config service is unavailable')
      return cfgSvc.update(nextConfig, { persist: true })
    },

    async listModels() {
      const dshModels = await getDshAuthorizedModels()
      const agy = listAgyModelsFn()
      return {
        dshAuthorized: dshModels.map(entry => ({
          provider: String(entry.provider ?? ''),
          model: String(entry.model ?? entry.id ?? ''),
          label: entry.label ? String(entry.label) : undefined,
        })),
        easyagyCli: {
          available: Boolean(agy.available),
          models: [...(agy.models ?? [])],
          error: agy.error ?? null,
        },
      }
    },

    async validateDshModelAllowlist(provider, model) {
      if (provider === 'inherit' && model === 'inherit') {
        return { ok: true }
      }
      const allowlist = await getDshAuthorizedModels()
      if (allowlist.length === 0) {
        // If host exposes an allowlist enforcement API, defer; if empty catalog, allow only inherit
        return {
          ok: false,
          reason: `DSH subagentModelSelection allowlist is empty or unavailable; cannot verify ${provider}/${model}`,
        }
      }
      const matched = allowlist.some(entry => {
        const pOk = provider === 'inherit' || entry.provider === provider
        const mOk = model === 'inherit' || entry.model === model || entry.id === model
        return pOk && mOk
      })
      if (!matched) {
        return {
          ok: false,
          reason: `Model ${provider}/${model} is not in Host subagentModelSelection allowlist`,
        }
      }
      return { ok: true }
    },

    async getAudit(agent) {
      const session = agent?.session ?? null
      const sessionId = session?.id ?? agent?.id ?? null
      const tokenMeter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter
      const store = ctx.get?.('pureStateStore') ?? ctx.pureStateStore
      const sessions = ctx.get?.('sessions') ?? ctx.sessions

      const mainEvents = readEventsOfSession(session)
      const mainTokens = extractTokenUsage(tokenMeter, session, mainEvents)
      const mainTools = aggregateToolEvents(mainEvents)

      // Cross-subagent aggregation: read child sessions mapped in state-store
      const roleStats = {}
      const childRecords = store && sessionId ? await store.listSubagentsByParent(sessionId) : []
      for (const rec of childRecords) {
        const role = rec.role ?? 'unknown'
        const bucket = roleStats[role] ?? {
          runs: 0,
          active: 0,
          completed: 0,
          tripped: 0,
          aborted: 0,
          modelSteps: 0,
          toolCalls: 0,
          toolErrors: 0,
          toolDurationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
        }
        bucket.runs++
        if (rec.status === 'active') bucket.active++
        else if (rec.status === 'completed') bucket.completed++
        else if (rec.status === 'tripped') bucket.tripped++
        else if (rec.status === 'aborted') bucket.aborted++
        bucket.modelSteps += Number(rec.counts?.modelSteps ?? 0)

        let childSession = null
        if (sessions && typeof sessions.get === 'function') {
          try { childSession = await sessions.get(rec.childId) } catch { childSession = null }
        }
        if (childSession) {
          const childEvents = readEventsOfSession(childSession)
          const childTools = aggregateToolEvents(childEvents)
          const childTokens = extractTokenUsage(tokenMeter, childSession, childEvents)
          bucket.toolCalls += childTools.totalCalls
          bucket.toolErrors += childTools.totalErrors
          bucket.toolDurationMs += childTools.totalDurationMs
          bucket.inputTokens += Number(childTokens.tokenUsage?.inputTokens ?? childTokens.turnTotals?.inputTokens ?? 0)
          bucket.outputTokens += Number(childTokens.tokenUsage?.outputTokens ?? childTokens.turnTotals?.outputTokens ?? 0)
        } else {
          bucket.toolCalls += Number(rec.counts?.toolCalls ?? 0)
        }
        roleStats[role] = bucket
      }

      const easyagyRuns = store && sessionId ? await store.listEasyagyRunsByParent(sessionId) : []
      const easyagySummary = {
        total: easyagyRuns.length,
        starting: easyagyRuns.filter(r => r.status === 'starting').length,
        running: easyagyRuns.filter(r => r.status === 'running').length,
        completed: easyagyRuns.filter(r => r.status === 'completed').length,
        failed: easyagyRuns.filter(r => r.status === 'failed' || r.status === 'timed_out' || r.status === 'aborted').length,
        canceled: easyagyRuns.filter(r => r.status === 'canceled').length,
      }

      const audit = {
        sessionId,
        generatedAt: new Date().toISOString(),
        tokenSource: mainTokens.source,
        tokenUsage: mainTokens.tokenUsage,
        contextBreakdown: mainTokens.contextBreakdown,
        turnsCount: mainTokens.turnsCount,
        turnTotals: mainTokens.turnTotals,
        mainTools,
        byRole: roleStats,
        easyagy: easyagySummary,
      }

      // Enforce compact payload (trim byTool breakdown if approaching 4 KiB target)
      let bytes = Buffer.byteLength(JSON.stringify(audit), 'utf8')
      if (bytes > AUDIT_TARGET_BYTES && Object.keys(audit.mainTools.byTool).length > 8) {
        const entries = Object.entries(audit.mainTools.byTool).slice(0, 8)
        audit.mainTools = { ...audit.mainTools, byTool: Object.fromEntries(entries), truncated: true }
        bytes = Buffer.byteLength(JSON.stringify(audit), 'utf8')
      }
      if (bytes > AUDIT_HARD_MAX_BYTES) {
        throw new Error(`dsh-pure audit payload exceeded ${AUDIT_HARD_MAX_BYTES} bytes (${bytes})`)
      }
      return audit
    },
  }
}

export function apply(ctx) {
  const service = createPureService(ctx)
  if (typeof ctx.provide === 'function') {
    ctx.provide('pureService', service)
  } else {
    ctx.pureService = service
  }
}

export const __testing = Object.freeze({
  parseAgyModelsOutput,
  aggregateToolEvents,
  extractTokenUsage,
})
