/**
 * DSH-Pure persistent state store backed by DSH `storage` / `storage-domain`.
 *
 * Manages:
 *  1. Subagent role records (`childId` -> role, allowedTools, budget, counts, status)
 *     - Write-back lifecycle: active -> aborted / completed / tripped
 *     - Retention: valid subagent records (active, completed, tripped) live as
 *       long as their Session exists or is archived/auto-archived (archived
 *       sessions can be restored via unarchiveSession).
 *     - 7-day lazy GC ONLY cleans `aborted`, unpublished orphans, and truly
 *       permanently deleted/unrecoverable sessions.
 *  2. easyagy run records (`runId` -> runDir, parentSessionId, role, mode, status)
 *     - Pre-reserved as `starting` BEFORE `agy_run.py start` is invoked.
 *     - Transitions: starting -> running / aborted; running -> completed / failed / canceled / timed_out.
 *     - `running` never GC'd; terminal/aborted retained 7 days for idempotent wait/cancel.
 *  3. Shared in-process `activeHandles: Map<childId, SubagentActivation>`
 *     shared between `role-delegation.js` and `liveness-governor.js`.
 *
 * Fail-closed: any storage read/write error propagates so callers refuse to
 * dispatch or resume unverified subagents.
 */
export const name = 'dsh-pure-state-store'
export const inject = { optional: ['storage', 'sessions'] }

export const STORAGE_DOMAIN = 'dsh-pure'
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

const SUBAGENT_PREFIX = 'subagent:'
const EASYAGY_PREFIX = 'easyagy:'

export const TERMINAL_EASYAGY_STATUSES = Object.freeze(new Set([
  'completed', 'failed', 'canceled', 'timed_out', 'aborted',
]))

/**
 * Shared in-process map of live SubagentActivation handles.
 * Cleared automatically on process restart or session teardown; never persisted.
 */
export const activeHandles = new Map()

/**
 * Resolve a DSH storage domain handle. Fails closed if unavailable.
 */
function resolveDomain(ctx, explicitDomain) {
  if (explicitDomain) return explicitDomain
  const storage = ctx.get?.('storage') ?? ctx.storage
  if (!storage) {
    throw new Error('dsh-pure state-store: DSH storage service is unavailable (fail-closed)')
  }
  if (typeof storage.domain === 'function') {
    return storage.domain(STORAGE_DOMAIN)
  }
  if (typeof storage.get === 'function' && typeof storage.set === 'function') {
    return storage
  }
  throw new Error('dsh-pure state-store: DSH storage service does not implement get/set (fail-closed)')
}

/**
 * Determine whether a session is permanently deleted (unrecoverable).
 * Archived or auto-archived sessions MUST return false (they are recoverable
 * via `unarchiveSession`). If no session probe is available, returns false
 * (fail-safe: never delete role records when deletion cannot be proven).
 */
async function isSessionPermanentlyDeleted(ctx, sessionId) {
  const sessions = ctx.get?.('sessions') ?? ctx.sessions
  if (!sessions) return false
  try {
    if (typeof sessions.isDeleted === 'function') {
      return Boolean(await sessions.isDeleted(sessionId))
    }
    if (typeof sessions.getMeta === 'function') {
      const meta = await sessions.getMeta(sessionId)
      if (meta === null || meta === undefined) return true
      // Archived / auto-archived sessions are still recoverable -> NOT deleted.
      if (meta.archived === true || meta.status === 'archived') return false
      if (meta.deleted === true || meta.status === 'deleted') return true
      return false
    }
    if (typeof sessions.exists === 'function') {
      return !(await sessions.exists(sessionId))
    }
  } catch {
    // Uncertain -> never GC
    return false
  }
  return false
}

export function createStateStore(ctx, options = {}) {
  const now = options.now ?? (() => Date.now())
  const handles = options.activeHandles ?? activeHandles
  const gcIntervalMs = options.gcIntervalMs ?? (60 * 60 * 1000)
  let lastGcAt = 0

  const getDomain = () => resolveDomain(ctx, options.domain)

  const readJson = async key => {
    const domain = getDomain()
    const raw = await domain.get(key)
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'string') return JSON.parse(raw)
    if (typeof raw === 'object') return raw
    throw new Error(`dsh-pure state-store: corrupt record for key ${key}`)
  }

  const writeJson = async (key, value) => {
    const domain = getDomain()
    await domain.set(key, value)
    return value
  }

  const deleteKey = async key => {
    const domain = getDomain()
    if (typeof domain.delete === 'function') {
      await domain.delete(key)
    } else if (typeof domain.remove === 'function') {
      await domain.remove(key)
    } else {
      await domain.set(key, undefined)
    }
  }

  const listKeys = async prefix => {
    const domain = getDomain()
    if (typeof domain.keys === 'function') {
      const keys = await domain.keys(prefix)
      return [...keys].filter(k => typeof k === 'string' && k.startsWith(prefix))
    }
    if (typeof domain.list === 'function') {
      const items = await domain.list(prefix)
      return [...items].map(item => (typeof item === 'string' ? item : item?.key)).filter(k => typeof k === 'string' && k.startsWith(prefix))
    }
    return []
  }

  const store = {
    activeHandles: handles,

    // --- Subagent Role Records ---

    async reserveSubagent(record) {
      if (!record?.childId || typeof record.childId !== 'string') {
        throw new TypeError('reserveSubagent requires a non-empty childId')
      }
      const ts = now()
      const payload = {
        childId: record.childId,
        parentSessionId: record.parentSessionId ?? null,
        role: record.role,
        runner: record.runner ?? 'dsh_subagent',
        status: 'active',
        published: false,
        allowedTools: [...(record.allowedTools ?? [])],
        budget: {
          maxModelSteps: record.budget?.maxModelSteps ?? 20,
          maxToolCalls: record.budget?.maxToolCalls ?? 40,
          maxConsecutiveErrors: record.budget?.maxConsecutiveErrors ?? 3,
        },
        counts: {
          modelSteps: 0,
          toolCalls: 0,
          consecutiveErrors: 0,
          lastErrorSig: null,
        },
        tripReason: null,
        createdAt: ts,
        updatedAt: ts,
      }
      return writeJson(`${SUBAGENT_PREFIX}${record.childId}`, payload)
    },

    async getSubagent(childId) {
      if (typeof childId !== 'string' || childId.length === 0) return undefined
      return readJson(`${SUBAGENT_PREFIX}${childId}`)
    },

    async markSubagentPublished(childId) {
      const existing = await this.getSubagent(childId)
      if (!existing) throw new Error(`subagent record not found: ${childId}`)
      const next = { ...existing, published: true, updatedAt: now() }
      return writeJson(`${SUBAGENT_PREFIX}${childId}`, next)
    },

    async updateSubagentStatus(childId, status, extra = {}) {
      const existing = await this.getSubagent(childId)
      if (!existing) throw new Error(`subagent record not found: ${childId}`)
      // Once tripped, status must remain latched as 'tripped' (fail-closed)
      const finalStatus = existing.status === 'tripped' ? 'tripped' : status
      const next = {
        ...existing,
        ...extra,
        status: finalStatus,
        tripReason: existing.status === 'tripped' ? existing.tripReason : (extra.tripReason ?? existing.tripReason),
        updatedAt: now(),
      }
      return writeJson(`${SUBAGENT_PREFIX}${childId}`, next)
    },

    async updateSubagentCounts(childId, counts) {
      const existing = await this.getSubagent(childId)
      if (!existing) throw new Error(`subagent record not found: ${childId}`)
      const next = {
        ...existing,
        counts: { ...existing.counts, ...counts },
        updatedAt: now(),
      }
      return writeJson(`${SUBAGENT_PREFIX}${childId}`, next)
    },

    async listSubagentsByParent(parentSessionId) {
      const keys = await listKeys(SUBAGENT_PREFIX)
      const results = []
      for (const key of keys) {
        const rec = await readJson(key)
        if (rec && (!parentSessionId || rec.parentSessionId === parentSessionId)) {
          results.push(rec)
        }
      }
      return results
    },

    // --- easyagy Run Records ---

    async reserveEasyagyRun(record) {
      if (!record?.runId || !record?.runDir) {
        throw new TypeError('reserveEasyagyRun requires runId and runDir')
      }
      const ts = now()
      const payload = {
        runId: record.runId,
        runDir: record.runDir,
        parentSessionId: record.parentSessionId ?? null,
        role: record.role,
        mode: record.mode,
        status: 'starting',
        createdAt: ts,
        updatedAt: ts,
        endedAt: null,
      }
      return writeJson(`${EASYAGY_PREFIX}${record.runId}`, payload)
    },

    async getEasyagyRun(runId) {
      if (typeof runId !== 'string' || runId.length === 0) return undefined
      return readJson(`${EASYAGY_PREFIX}${runId}`)
    },

    async updateEasyagyRun(runId, patch) {
      const existing = await this.getEasyagyRun(runId)
      if (!existing) throw new Error(`easyagy run record not found: ${runId}`)
      const ts = now()
      const nextStatus = patch.status ?? existing.status
      const endedAt = TERMINAL_EASYAGY_STATUSES.has(nextStatus)
        ? (patch.endedAt ?? existing.endedAt ?? ts)
        : existing.endedAt
      const next = {
        ...existing,
        ...patch,
        status: nextStatus,
        updatedAt: ts,
        endedAt,
      }
      return writeJson(`${EASYAGY_PREFIX}${runId}`, next)
    },

    async listEasyagyRunsByParent(parentSessionId) {
      const keys = await listKeys(EASYAGY_PREFIX)
      const results = []
      for (const key of keys) {
        const rec = await readJson(key)
        if (rec && (!parentSessionId || rec.parentSessionId === parentSessionId)) {
          results.push(rec)
        }
      }
      return results
    },

    // --- Lazy 7-day GC ---

    async runLazyGc({ force = false } = {}) {
      const ts = now()
      if (!force && ts - lastGcAt < gcIntervalMs) return { subagentsRemoved: 0, easyagyRemoved: 0 }
      lastGcAt = ts
      let subagentsRemoved = 0
      let easyagyRemoved = 0

      // 1. Subagent records: NEVER delete active/completed/tripped for live or archived sessions.
      // Only delete `aborted`, unpublished orphans, or truly permanently deleted sessions after 7 days.
      const subKeys = await listKeys(SUBAGENT_PREFIX)
      for (const key of subKeys) {
        const rec = await readJson(key)
        if (!rec) continue
        const age = ts - (rec.updatedAt ?? rec.createdAt ?? 0)
        if (age < SEVEN_DAYS_MS) continue
        const isAborted = rec.status === 'aborted'
        const isUnpublishedOrphan = rec.published === false && rec.status === 'active'
        const isDeleted = !isAborted && !isUnpublishedOrphan
          ? await isSessionPermanentlyDeleted(ctx, rec.childId)
          : false
        if (isAborted || isUnpublishedOrphan || isDeleted) {
          await deleteKey(key)
          subagentsRemoved++
        }
      }

      // 2. easyagy runs: NEVER delete `running` (or unhealed `starting`).
      // Delete terminal / `aborted` records after 7 days.
      const agyKeys = await listKeys(EASYAGY_PREFIX)
      for (const key of agyKeys) {
        const rec = await readJson(key)
        if (!rec) continue
        if (!TERMINAL_EASYAGY_STATUSES.has(rec.status)) continue
        const refTime = rec.endedAt ?? rec.updatedAt ?? rec.createdAt ?? 0
        if (ts - refTime >= SEVEN_DAYS_MS) {
          await deleteKey(key)
          easyagyRemoved++
        }
      }

      return { subagentsRemoved, easyagyRemoved }
    },
  }

  return store
}

export function apply(ctx) {
  const store = createStateStore(ctx)
  if (typeof ctx.provide === 'function') {
    ctx.provide('pureStateStore', store)
  } else {
    ctx.pureStateStore = store
  }
  ctx.effect?.(() => () => {
    activeHandles.clear()
  })
}
