/**
 * DSH-Pure shared Host core service (`pure-service.js`).
 *
 * Shared by both Host role delegation tools and Session commands (`pure-config`,
 * `pure-models`, `pure-audit`) — and ready for direct wiring into formal
 * `@Remote` descriptors when supported by the DSH host.
 *
 * Audit design (§4.4):
 *  - Reads DSH rc.5 `ctx.sessionProjections` (`tokenUsage`, `contextBreakdown`)
 *    and falls back to legacy `ctx.tokenMeter` shims; NEVER reads token counts
 *    from `turn/end`.
 *  - Aggregates tool call counts, tool latencies, and per-role latencies from
 *    `tool/call` & `tool/result` events across main + child sessions.
 *  - Explicitly marks `contextBreakdown` as heuristic estimation.
 *  - Returns ONLY counts, latencies, and token summaries — NEVER prompts,
 *    model outputs, tool outputs, or credentials.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizePureConfig } from './config.js'
import { getService } from './ctx-service.js'

const execFileAsync = promisify(execFile)

export const name = 'dsh-pure-service'
// All collaborators are optional and resolved through ctx.get() at call time.
export const inject = []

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

async function defaultListAgyModels({ agyBin = 'agy', timeoutMs = 5000 } = {}) {
  try {
    const { stdout } = await execFileAsync(agyBin, ['models'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    })
    return {
      available: true,
      models: parseAgyModelsOutput(stdout),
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
 * Compute tool call counts and latency totals from session events.
 * Supports DSH rc.5 `SessionEvent` (`{type, data, time}`, tool/result carries
 * `data.message.toolCallId/isError`) as well as legacy flat test/event shapes.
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
    const data = ev.data && typeof ev.data === 'object' && !Array.isArray(ev.data) ? ev.data : ev
    const type = ev.type
    const timestamp = typeof ev.time === 'number'
      ? ev.time
      : (typeof data.timestamp === 'number' ? data.timestamp : null)
    if (type === 'tool/call') {
      const id = data.callId ?? data.id ?? ev.callId ?? ev.id
      const toolName = typeof data.name === 'string' ? data.name : 'unknown'
      totalCalls++
      const bucket = byTool.get(toolName) ?? { calls: 0, errors: 0, totalMs: 0 }
      bucket.calls++
      byTool.set(toolName, bucket)
      if (id !== undefined && timestamp !== null) startTimes.set(id, { toolName, ts: timestamp })
    } else if (type === 'tool/result') {
      const message = data.message && typeof data.message === 'object' ? data.message : null
      const id = data.callId ?? data.id ?? ev.callId ?? ev.id ?? message?.toolCallId
      const started = id !== undefined ? startTimes.get(id) : undefined
      const toolName = typeof data.name === 'string' ? data.name : (started?.toolName ?? 'unknown')
      const bucket = byTool.get(toolName) ?? { calls: 0, errors: 0, totalMs: 0 }
      const isError = data.isError === true || ev.isError === true || message?.isError === true
      if (isError) {
        totalErrors++
        bucket.errors++
      }
      let durationMs = typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)
        ? data.durationMs
        : (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? ev.durationMs : null)
      if (durationMs === null && started && timestamp !== null) {
        durationMs = Math.max(0, timestamp - started.ts)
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

async function readEventsOfSession(session) {
  if (!session) return []
  if (typeof session.getEvents === 'function') return session.getEvents() ?? []
  if (Array.isArray(session.events)) return session.events
  // DSH 0.3.0-rc.5 Session: snapshotEvents() is sync; readEvents() is async.
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents() ?? []
  if (typeof session.readEvents === 'function') {
    try { return (await session.readEvents()) ?? [] } catch { return [] }
  }
  return []
}

// shortcut: 4 concurrent cold child-session reads, raise only after a measured
// large-fanout refresh shows this is the bottleneck.
const CHILD_AUDIT_CONCURRENCY = 4

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const run = async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  }
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, () => run()),
  )
  const failed = settled.find(entry => entry.status === 'rejected')
  if (failed) throw failed.reason
  return results
}

/**
 * DSH rc.5 `sessionQuery.observeSession()` returns a disposable
 * `SessionObservation` lease. Release it after the audit has copied the data
 * it needs; tolerate both Symbol.dispose (the real contract) and legacy
 * dispose()/close() shims.
 */
function releaseAuditObservation(observation) {
  try {
    if (typeof observation?.[Symbol.dispose] === 'function') observation[Symbol.dispose]()
    else if (typeof observation?.dispose === 'function') observation.dispose()
    else if (typeof observation?.close === 'function') observation.close()
  } catch { /* releasing a read lease is best-effort */ }
}

function safeNumber(value) {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** Extract token usage/context breakdown from DSH projections or legacy tokenMeter shims. */
function extractTokenUsage(tokenMeter, session, events, ctx = null) {
  if (!session) {
    return {
      source: 'unavailable',
      tokenUsage: null,
      contextBreakdown: null,
      turnsCount: 0,
      turnTotals: null,
    }
  }

  let tokenUsageRaw = null
  let breakdownRaw = null
  let source = 'unavailable'

  // DSH 0.3.0-rc.5: token usage and context breakdown are registered session
  // projections; `ctx.tokenMeter` exposes measurement methods, not these two
  // wire values, so read the projection snapshot when available.
  const projections = ctx ? getService(ctx, 'sessionProjections') : undefined
  if (projections && typeof projections.getProjections === 'function') {
    try {
      // `getProjections` accepts a Session or ReadonlySessionData. A
      // sessionQuery observation carries its own immutable projection snapshot
      // (and `data` as the ReadonlySessionData fallback).
      let snapshot = null
      if (session.projections && typeof session.projections === 'object'
        && session.projections.values && typeof session.projections.values === 'object') {
        snapshot = session.projections
      } else {
        const subject = typeof session.readonlyView === 'function'
          ? session
          : (session.data && typeof session.data === 'object' ? session.data : null)
        if (subject) snapshot = projections.getProjections(subject, ['tokenUsage', 'contextBreakdown'])
      }
      if (snapshot?.values?.tokenUsage && typeof snapshot.values.tokenUsage === 'object') {
        tokenUsageRaw = snapshot.values.tokenUsage
        source = 'ctx.sessionProjections'
      }
      if (snapshot?.values?.contextBreakdown && typeof snapshot.values.contextBreakdown === 'object') {
        breakdownRaw = snapshot.values.contextBreakdown
      }
    } catch { /* fall through to legacy shims */ }
  }

  // Legacy/embedded tokenMeter contract used by earlier specs and unit tests.
  if (!tokenUsageRaw && tokenMeter) {
    if (typeof tokenMeter.tokenUsage === 'function') {
      try { tokenUsageRaw = tokenMeter.tokenUsage(session) } catch { tokenUsageRaw = null }
    } else if (tokenMeter.tokenUsage && typeof tokenMeter.tokenUsage === 'object') {
      tokenUsageRaw = tokenMeter.tokenUsage
    }
    if (tokenUsageRaw) source = 'ctx.tokenMeter'
  }
  if (!breakdownRaw && tokenMeter) {
    if (typeof tokenMeter.contextBreakdown === 'function') {
      try { breakdownRaw = tokenMeter.contextBreakdown(session) } catch { breakdownRaw = null }
    } else if (tokenMeter.contextBreakdown && typeof tokenMeter.contextBreakdown === 'object') {
      breakdownRaw = tokenMeter.contextBreakdown
    }
  }

  let derivedTurns = []
  if (tokenMeter && typeof tokenMeter.deriveTurnTokenUsage === 'function') {
    try { derivedTurns = tokenMeter.deriveTurnTokenUsage(events) ?? [] } catch { derivedTurns = [] }
  }

  const safeUsage = tokenUsageRaw && typeof tokenUsageRaw === 'object'
    ? {
        inputTokens: safeNumber(tokenUsageRaw.inputTokens ?? tokenUsageRaw.uncachedInputTokens),
        cachedInputTokens: safeNumber(tokenUsageRaw.cachedInputTokens ?? tokenUsageRaw.cacheReadTokens),
        cacheWriteTokens: safeNumber(tokenUsageRaw.cacheWriteTokens),
        outputTokens: safeNumber(tokenUsageRaw.outputTokens),
      }
    : null

  const safeBreakdown = breakdownRaw && typeof breakdownRaw === 'object'
    ? {
        systemTokens: safeNumber(breakdownRaw.system ?? breakdownRaw.systemTokens),
        toolsTokens: safeNumber(breakdownRaw.tools ?? breakdownRaw.toolsTokens),
        messagesTokens: safeNumber(breakdownRaw.messages ?? breakdownRaw.messageTokens),
        isHeuristicEstimate: true,
        estimationNote: 'Heuristic estimate from DSH contextBreakdown projection/tokenMeter; not billing or exact attribution.',
      }
    : null

  let turnInput = 0
  let turnOutput = 0
  for (const t of Array.isArray(derivedTurns) ? derivedTurns : []) {
    turnInput += safeNumber(t?.inputTokens)
    turnOutput += safeNumber(t?.outputTokens)
  }

  let turnsCount = Array.isArray(derivedTurns) ? derivedTurns.length : 0
  let turnTotals = turnsCount > 0 ? { inputTokens: turnInput, outputTokens: turnOutput } : null

  // Actual DSH projection path: derive per-turn totals conservatively from
  // assistant/message usage (never from turn/end, which has no usage field).
  if (!turnTotals && source === 'ctx.sessionProjections' && Array.isArray(events)) {
    let input = 0
    let output = 0
    const turns = new Set()
    for (const ev of events) {
      if (!ev || ev.type !== 'assistant/message') continue
      const data = ev.data && typeof ev.data === 'object' ? ev.data : ev
      const usage = data.usage
      if (!usage || typeof usage !== 'object') continue
      turns.add(data.turn ?? ev.seq ?? turns.size)
      input += safeNumber(usage.inputTokens ?? usage.uncachedInputTokens)
      output += safeNumber(usage.outputTokens)
    }
    if (turns.size > 0) {
      turnsCount = turns.size
      turnTotals = { inputTokens: input, outputTokens: output }
    }
  }

  return {
    source,
    tokenUsage: safeUsage,
    contextBreakdown: safeBreakdown,
    turnsCount,
    turnTotals,
  }
}

function normalizeDshCatalogEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const provider = String(raw.provider ?? '')
  const model = String(raw.model ?? raw.id ?? '')
  if (!provider || !model) return null
  const providerName = String(raw.providerName ?? raw.providerDisplayName ?? provider)
  const modelName = String(raw.modelName ?? raw.modelLabel ?? raw.label ?? raw.name ?? model)
  const reasoning = raw.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : null
  const efforts = Array.isArray(reasoning?.efforts)
    ? reasoning.efforts
      .map(effort => ({ id: String(effort?.id ?? ''), name: String(effort?.name ?? effort?.id ?? '') }))
      .filter(effort => effort.id.length > 0 && effort.id.toLowerCase() !== 'off')
    : []
  const entry = { provider, providerName, model, modelName }
  if (efforts.length > 0) entry.reasoningEfforts = efforts
  // `off` is retired in DSH-Pure (DSH subagent roles default to `high`); never
  // surface it as a default hint either.
  if (typeof reasoning?.defaultEffort === 'string' && reasoning.defaultEffort
    && reasoning.defaultEffort.toLowerCase() !== 'off') {
    entry.defaultReasoningEffort = reasoning.defaultEffort
  }
  return entry
}

/** Flatten `modelController.catalog()` groups (or a legacy flat list) into UI options. */
function normalizeDshCatalog(result) {
  const entries = []
  const seen = new Set()
  const push = raw => {
    const entry = normalizeDshCatalogEntry(raw)
    if (!entry) return
    const key = `${entry.provider}\0${entry.model}`
    if (seen.has(key)) return
    seen.add(key)
    entries.push(entry)
  }
  if (Array.isArray(result)) {
    for (const raw of result) push(raw)
  } else if (result && typeof result === 'object' && Array.isArray(result.groups)) {
    for (const group of result.groups) {
      const provider = String(group?.id ?? group?.provider ?? '')
      const providerName = String(group?.name ?? group?.providerName ?? provider)
      for (const model of Array.isArray(group?.models) ? group.models : []) {
        push({
          provider,
          providerName,
          model: model?.id ?? model?.model ?? '',
          modelName: model?.name ?? model?.modelName ?? model?.label ?? model?.id ?? '',
          reasoning: model?.reasoning,
        })
      }
    }
  }
  return entries
}

export function createPureService(ctx, internals = {}) {
  const listAgyModelsFn = internals.listAgyModels ?? defaultListAgyModels
  const now = internals.now ?? (() => Date.now())
  const agyModelsTtlMs = internals.agyModelsTtlMs ?? 30_000
  let agyModelsCache = null
  let agyModelsInFlight = null

  // `pure-models` is user-refreshed, never polled. A short TTL plus in-flight
  // de-duplication prevents repeated `agy models` subprocesses when the panel
  // is refreshed or several tabs ask at once.
  const listAgyModelsCached = () => {
    if (agyModelsTtlMs > 0 && agyModelsCache && now() < agyModelsCache.expiresAt) {
      return Promise.resolve(agyModelsCache.value)
    }
    if (agyModelsInFlight) return agyModelsInFlight
    agyModelsInFlight = Promise.resolve()
      .then(() => listAgyModelsFn())
      .then(result => {
        const value = result && typeof result === 'object'
          ? result
          : { available: false, models: [], error: 'listAgyModels returned an invalid result' }
        // Cache only successful catalog reads: a transient `agy` timeout or a
        // just-fixed PATH/login must not keep showing the failure for 30s.
        if (agyModelsTtlMs > 0 && value.available === true) {
          agyModelsCache = { value, expiresAt: now() + agyModelsTtlMs }
        }
        return value
      })
      .finally(() => { agyModelsInFlight = null })
    return agyModelsInFlight
  }

  const getDshAuthorizedModels = async ({ allowCatalogFallback = false } = {}) => {
    const subagents = getService(ctx, 'subagents')
    const selection = getService(ctx, 'subagentModelSelection')
    const catalog = getService(ctx, 'modelCatalog')
    const readDefaultRoute = () => {
      if (!selection || typeof selection.defaultRoute !== 'function') return undefined
      try {
        const route = selection.defaultRoute()
        if (route && typeof route.provider === 'string' && route.provider && typeof route.model === 'string' && route.model) {
          return { provider: route.provider, model: route.model }
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure service: failed to read DSH default subagent route: ${error instanceof Error ? error.message : String(error)}`)
      }
      return undefined
    }
    try {
      // Compatibility with shims/tests that expose an explicit allowlist method.
      if (subagents && typeof subagents.listAuthorizedModels === 'function') {
        const list = await subagents.listAuthorizedModels()
        return { models: Array.isArray(list) ? list : [], source: 'allowlist', enabled: true, defaultRoute: readDefaultRoute() }
      }
      if (subagents && typeof subagents.getModelSelectionAllowlist === 'function') {
        const list = await subagents.getModelSelectionAllowlist()
        return { models: Array.isArray(list) ? list : [], source: 'allowlist', enabled: true, defaultRoute: readDefaultRoute() }
      }
      // DSH 0.3.x Host setting service. `allowedRoutes()` returns the live
      // authorized routes, or undefined when explicit selection is disabled.
      if (selection && typeof selection.allowedRoutes === 'function') {
        const routes = selection.allowedRoutes()
        const defaultRoute = readDefaultRoute()
        if (Array.isArray(routes)) {
          return {
            models: routes
              .map(route => ({ provider: String(route?.provider ?? ''), model: String(route?.model ?? '') }))
              .filter(route => route.provider.length > 0 && route.model.length > 0),
            source: 'allowlist',
            enabled: true,
            defaultRoute,
          }
        }
        // `allowedRoutes()` returned undefined: the official setting is off, so
        // only parent inheritance is authorized. A generic catalog must never
        // be presented as an authorized allowlist.
        return { models: [], source: 'allowlist', enabled: false, defaultRoute }
      }
      if (allowCatalogFallback && catalog && typeof catalog.list === 'function') {
        const list = await catalog.list()
        return { models: Array.isArray(list) ? list : [], source: 'catalog_fallback', enabled: null, defaultRoute: readDefaultRoute() }
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-pure service: failed to read DSH model allowlist: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { models: [], source: 'unavailable', enabled: null, defaultRoute: readDefaultRoute() }
  }

  // Same model catalog the official Plugins → 子智能体 settings page uses:
  // `modelController.catalog()` builds provider groups (display names and live
  // reasoning efforts) from the Host LLM registry. Fall back to the `llm`
  // registry itself and then to the legacy `modelCatalog` shim.
  const getDshModelCatalog = async () => {
    const controller = getService(ctx, 'modelController')
    if (controller && typeof controller.catalog === 'function') {
      try {
        return { models: normalizeDshCatalog(await controller.catalog()), source: 'modelController' }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure service: failed to read modelController catalog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const llm = getService(ctx, 'llm')
    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      try {
        const models = []
        const providers = await llm.listProviders()
        for (const provider of Array.isArray(providers) ? providers : []) {
          const providerId = String(provider?.id ?? '')
          if (!providerId) continue
          const providerName = String(provider?.name ?? providerId)
          // One failing provider must not hide the others (same isolation as the official catalog).
          let listed
          try {
            listed = await llm.listModels(providerId)
          } catch (error) {
            ctx.logger?.warn?.(`dsh-pure service: failed to list models for provider "${providerId}": ${error instanceof Error ? error.message : String(error)}`)
            continue
          }
          for (const model of Array.isArray(listed) ? listed : []) {
            const modelId = String(model?.id ?? '')
            if (!modelId) continue
            let resolved
            if (typeof llm.resolveModelInfo === 'function') {
              try {
                resolved = await llm.resolveModelInfo(providerId, modelId)
              } catch (error) {
                ctx.logger?.warn?.(`dsh-pure service: failed to resolve model "${providerId}/${modelId}": ${error instanceof Error ? error.message : String(error)}`)
              }
            }
            models.push(normalizeDshCatalogEntry({
              provider: providerId,
              providerName,
              model: modelId,
              modelName: model?.name ?? resolved?.name ?? modelId,
              reasoning: resolved?.reasoning,
            }))
          }
        }
        return { models, source: 'llm' }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure service: failed to read llm model catalog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const catalog = getService(ctx, 'modelCatalog')
    if (catalog && typeof catalog.list === 'function') {
      try {
        return { models: normalizeDshCatalog(await catalog.list()), source: 'catalog_fallback' }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pure service: failed to read legacy modelCatalog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { models: [], source: 'unavailable' }
  }

  return {
    getConfig() {
      const cfgSvc = getService(ctx, 'pureConfig')
      return cfgSvc ? cfgSvc.get() : normalizePureConfig({})
    },

    async saveConfig(nextConfig) {
      const cfgSvc = getService(ctx, 'pureConfig')
      if (!cfgSvc) throw new Error('dsh-pure config service is unavailable')
      if (typeof cfgSvc.updateWithMeta === 'function') {
        const { config, persisted } = await cfgSvc.updateWithMeta(nextConfig, { persist: true })
        return { ...config, persisted }
      }
      const saved = await cfgSvc.update(nextConfig, { persist: true })
      return { ...saved, persisted: Boolean(cfgSvc.lastPersisted) }
    },

    lastSavePersisted() {
      const cfgSvc = getService(ctx, 'pureConfig')
      return Boolean(cfgSvc?.lastPersisted)
    },

    async listModels() {
      const [dshAuth, agy, dshCatalog] = await Promise.all([
        getDshAuthorizedModels({ allowCatalogFallback: true }),
        listAgyModelsCached(),
        getDshModelCatalog(),
      ])
      const dshModels = dshAuth.models
      return {
        dshAuthorizedSource: dshAuth.source,
        dshAuthorized: dshModels.map(entry => ({
          provider: String(entry.provider ?? ''),
          model: String(entry.model ?? entry.id ?? ''),
          label: entry.label ? String(entry.label) : undefined,
        })),
        dshSelectionEnabled: dshAuth.enabled,
        dshDefaultRoute: dshAuth.defaultRoute ?? null,
        dshCatalogSource: dshCatalog.source,
        dshCatalog: dshCatalog.models,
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
      // Security: authorization pre-check MUST ONLY trust dedicated subagent allowlist APIs,
      // never generic modelCatalog.list()
      const { models: allowlist } = await getDshAuthorizedModels({ allowCatalogFallback: false })
      if (allowlist.length === 0) {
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

    async getAudit(agentOrSession) {
      const tokenMeter = getService(ctx, 'tokenMeter')
      const store = getService(ctx, 'pureStateStore')
      const sessions = getService(ctx, 'sessions')
      const sessionQuery = getService(ctx, 'sessionQuery')

      const loadAuditSession = async id => {
        if (!id) return { session: null, release: null }
        if (sessions && typeof sessions.get === 'function') {
          try {
            const live = await sessions.get(id)
            if (live) return { session: live, release: null }
          } catch { /* fall through to cold query */ }
        }
        // DSH rc.5 cold sessions are not in ctx.sessions; sessionQuery exposes
        // a live-preferred SessionObservation lease with the full event log.
        if (sessionQuery && typeof sessionQuery.observeSession === 'function') {
          try {
            const observation = await sessionQuery.observeSession(id)
            if (observation) {
              return { session: observation, release: () => releaseAuditObservation(observation) }
            }
          } catch { /* missing/unreadable session */ }
        }
        return { session: null, release: null }
      }

      let session = null
      let sessionId = null
      let mainRelease = null
      if (typeof agentOrSession === 'string') {
        sessionId = agentOrSession
        const loaded = await loadAuditSession(sessionId)
        session = loaded.session
        mainRelease = loaded.release
      } else if (agentOrSession && typeof agentOrSession === 'object') {
        session = agentOrSession.session ?? null
        sessionId = session?.id ?? agentOrSession.sessionId ?? agentOrSession.id ?? null
        if (!session && sessionId) {
          const loaded = await loadAuditSession(sessionId)
          session = loaded.session
          mainRelease = loaded.release
        }
      }

      try {
        const mainEvents = await readEventsOfSession(session)
        const mainTokens = extractTokenUsage(tokenMeter, session, mainEvents, ctx)
        const mainTools = aggregateToolEvents(mainEvents)
        const nowMs = Date.now()

        // Cross-subagent aggregation: read child sessions mapped in state-store
        const roleStats = {}
        const childRecords = store && sessionId ? await store.listSubagentsByParent(sessionId) : []
        // Cold child reads are independent; use bounded concurrency instead of
        // adding one session-query round-trip per child serially. Each child's
        // observation lease is released as soon as its stats are copied.
        const childReads = await mapWithConcurrency(childRecords, CHILD_AUDIT_CONCURRENCY, async rec => {
          const loaded = await loadAuditSession(rec.childId)
          try {
            if (!loaded.session) return { rec, missing: true }
            const childEvents = await readEventsOfSession(loaded.session)
            return {
              rec,
              missing: false,
              tools: aggregateToolEvents(childEvents),
              tokens: extractTokenUsage(tokenMeter, loaded.session, childEvents, ctx),
            }
          } finally {
            loaded.release?.()
          }
        })
        for (const read of childReads) {
          const rec = read.rec
          const role = rec.role ?? 'unknown'
          const bucket = roleStats[role] ?? {
            runs: 0,
            active: 0,
            completed: 0,
            failed: 0,
            aborted: 0,
            missingSessions: 0,
            toolCalls: 0,
            toolErrors: 0,
            toolDurationMs: 0,
            wallDurationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
          }
          bucket.runs++
          if (rec.status === 'active') bucket.active++
          else if (rec.status === 'completed') bucket.completed++
          else if (rec.status === 'failed') bucket.failed++
          else if (rec.status === 'aborted') bucket.aborted++
          if (typeof rec.createdAt === 'number') {
            const endMs = rec.status === 'active'
              ? nowMs
              : (typeof rec.updatedAt === 'number' ? rec.updatedAt : nowMs)
            bucket.wallDurationMs += Math.max(0, Math.round(endMs - rec.createdAt))
          }

          if (read.missing) {
            bucket.missingSessions++
          } else {
            bucket.toolCalls += read.tools.totalCalls
            bucket.toolErrors += read.tools.totalErrors
            bucket.toolDurationMs += read.tools.totalDurationMs
            bucket.inputTokens += Number(read.tokens.tokenUsage?.inputTokens ?? read.tokens.turnTotals?.inputTokens ?? 0)
            bucket.outputTokens += Number(read.tokens.tokenUsage?.outputTokens ?? read.tokens.turnTotals?.outputTokens ?? 0)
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
          mainSessionMissing: !session,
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
      } finally {
        mainRelease?.()
      }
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
