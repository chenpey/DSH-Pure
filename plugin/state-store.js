import { getService } from './ctx-service.js'
import { STORAGE_DOMAIN } from './lib/shared.js'
/**
 * DSH-Pure persistent state store backed by DSH 0.3.0-rc.5
 * `ctx.storageDomain` (the schema-validated KV domain form over `ctx.storage`).
 *
 * Manages:
 *  1. Subagent role records (`childId` -> role, runner, model, allowedTools, status)
 *     - Write-back lifecycle: active -> aborted / completed / failed
 *     - Retention: valid subagent records (active, completed) live as
 *       long as their Session exists or is archived/auto-archived (archived
 *       sessions can be restored via unarchiveSession).
 *     - 7-day lazy GC ONLY cleans `aborted` records and records whose session
 *       is truly permanently deleted/unrecoverable (never a live handle).
 *  2. pureagy run records (`runId` -> runDir, parentSessionId, role, runner, model, status)
 *     - Pre-reserved as `starting` BEFORE `agy_run.py start` is invoked.
 *     - Transitions: starting -> running / aborted; running -> completed / failed / canceled / timed_out.
 *     - `running` never GC'd; terminal/aborted retained 7 days for idempotent wait/cancel.
 *  3. Session review-gate records (`review-gate-<sessionId>` -> counters)
 *     - `{ sessionId, consecutiveRevise, dshReviewDispatches, updatedAt }`.
 *     - Read/increment/reset under the per-key lock; zeroed by the user-facing
 *       `/pure-review-unlock` command; 7-day lazy GC.
 *  4. Per-instance in-process `activeHandles: Map<childId, SubagentActivation>`
 *     shared between `role-delegation.js` and the state store through
 *     the `pureStateStore` service (never a module-level singleton).
 *
 * Fail-closed: any storage read/write error propagates so callers refuse to
 * dispatch or resume unverified subagents.
 */
export const name = 'dsh-pure-state-store'
// Cordis inject is a service-key array; optional probes use ctx.get().
export const inject = ['storage']

// DSH storage `UNIT_NAME_RE` is /^[a-z][a-z0-9_]*$/ — the domain name must use
// underscores rather than the package-style hyphen (shared constant).
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

// DSH per-record storage keys must be path-safe (/^[a-zA-Z0-9_-]+$/);
// no colon (or other separator outside that set) may appear in the prefix.
const SUBAGENT_PREFIX = 'subagent-'
const PUREAGY_PREFIX = 'pureagy-'
const REVIEW_GATE_PREFIX = 'review-gate-'

const reviewGateKey = sessionId => `${REVIEW_GATE_PREFIX}${String(sessionId).replace(/[^a-zA-Z0-9_-]/gu, '_')}`

export const TERMINAL_PUREAGY_STATUSES = Object.freeze(new Set([
  'completed', 'failed', 'canceled', 'timed_out', 'aborted',
]))

/**
 * Duck-typed DSH `DomainSpec` for `ctx.storageDomain.open()`.
 *
 * `@deepseek-ai/dsh-storage-domain` validates records through `valueSchema.parse`
 * at the durable read boundary and exposes a `KvTable` with synchronous reads
 * and durable `put`/`delete`. We deliberately avoid importing host packages so
 * the plugin remains loadable in zero-dependency unit tests; a plain object with
 * a `parse` method satisfies the runtime contract.
 */
const RECORD_VALUE_SCHEMA = Object.freeze({
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('dsh-pure storage record must be a plain object')
    }
    return value
  },
})

const STORAGE_DOMAIN_SPEC = Object.freeze({
  name: STORAGE_DOMAIN,
  version: 1,
  layout: 'per-record',
  tables: Object.freeze({
    records: Object.freeze({ valueSchema: RECORD_VALUE_SCHEMA }),
  }),
})

/**
 * Adapt a DSH `Domain` handle to the small async KV surface used internally.
 * A single `records` table keeps the record key space
 * (`subagent-` / `pureagy-` / `review-gate-`) and lets the backend use
 * per-record storage for sparse, long-lived records.
 */
function createDshDomainAdapter(domain) {
  const table = domain.table('records')
  return {
    __dshDomain: domain,
    get(key) {
      return table.get(key)
    },
    async set(key, value) {
      await table.put(key, value)
      return value
    },
    async delete(key) {
      return table.delete(key)
    },
    async keys(prefix = '') {
      return [...table.keys()].filter(key => typeof key === 'string' && key.startsWith(prefix))
    },
    async list(prefix = '') {
      return [...table.entries()]
        .filter(([key]) => typeof key === 'string' && key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }))
    },
  }
}

/**
 * Resolve a KV domain handle. Supports:
 *   1. Explicitly injected domain (tests / embedders).
 *   2. Real DSH rc.5 `ctx.storageDomain.open(DomainSpec)` (or `ctx.storage.domain.open`).
 *   3. Legacy direct `storage.domain(name)` / `storage.get/set` shims used by
 *      older integrations and unit-test memory fakes.
 * Fails closed if no usable storage form is available.
 */
async function resolveDomain(ctx, explicitDomain) {
  if (explicitDomain) return explicitDomain

  const storage = getService(ctx, 'storage')
  let domainMember
  if (storage) {
    try {
      domainMember = storage.domain
    } catch {
      // The domain form may not be mounted; give the dedicated service a chance.
      domainMember = undefined
    }
  }
  if (typeof domainMember === 'function') {
    const legacy = domainMember.call(storage, STORAGE_DOMAIN)
    if (legacy) return legacy
  }
  if (storage && typeof storage.get === 'function' && typeof storage.set === 'function') {
    return storage
  }

  let facility = getService(ctx, 'storageDomain')
  if (!facility && domainMember && typeof domainMember.open === 'function') {
    facility = domainMember
  }
  if (facility && typeof facility.open === 'function') {
    const domain = await facility.open(STORAGE_DOMAIN_SPEC)
    return createDshDomainAdapter(domain)
  }
  throw new Error('dsh-pure state-store: DSH storageDomain/storage is unavailable (fail-closed)')
}

/**
 * Determine whether a session is permanently deleted (unrecoverable).
 * Archived or auto-archived sessions MUST return false (they are recoverable
 * via `unarchiveSession`). If no authoritative probe is available, returns
 * false (fail-safe: never delete role records when deletion cannot be proven).
 */
async function isSessionPermanentlyDeleted(ctx, sessionId) {
  const workspace = getService(ctx, 'workspaceRegistry')
  try {
    if (Array.isArray(workspace?.archivedSessionIds) && workspace.archivedSessionIds.includes(sessionId)) {
      return false
    }
  } catch { /* uncertain -> never GC */ }

  const sessions = getService(ctx, 'sessions')
  if (sessions) {
    if (typeof sessions.get === 'function') {
      try {
        if (await sessions.get(sessionId)) return false
      } catch { /* fall through to explicit deletion probes */ }
    }
    try {
      if (typeof sessions.isDeleted === 'function') {
        return Boolean(await sessions.isDeleted(sessionId))
      }
    } catch {
      return false
    }
    if (typeof sessions.getMeta === 'function') {
      try {
        const meta = await sessions.getMeta(sessionId)
        // Missing meta is NOT proof of permanent deletion: cold/unloaded or archived
        // sessions may legitimately return null/undefined. Only explicit delete evidence counts.
        if (meta === null || meta === undefined) return false
        if (meta.archived === true || meta.status === 'archived') return false
        if (meta.deleted === true || meta.status === 'deleted') return true
        return false
      } catch {
        return false
      }
    }
  }

  // DSH rc.5 persistence is authoritative for cold sessions: a stored snapshot
  // means recoverable; absence after the live-session miss means deleted.
  const persistence = getService(ctx, 'sessionPersistence')
  if (persistence && typeof persistence.stat === 'function') {
    try {
      const snapshot = await persistence.stat(sessionId)
      // DSH 0.3.0-rc.5 `stat()` returns undefined for an absent session; shims
      // may return null instead. Both mean "no stored snapshot"; a thrown
      // error still fails safe (never GC).
      return snapshot === undefined || snapshot === null
    } catch {
      return false
    }
  }
  return false
}

export function createStateStore(ctx, options = {}) {
  const now = options.now ?? (() => Date.now())
  const handles = options.activeHandles ?? new Map()
  const gcIntervalMs = options.gcIntervalMs ?? (60 * 60 * 1000)
  let lastGcAt = 0

  let domainPromise = null
  let openedDshDomain = null
  let closePromise = null
  const getDomain = async () => {
    if (options.domain) return options.domain
    // Do not race a close() drain: DSH rejects opening a domain name that is
    // still open or closing (`already-open`).
    if (closePromise) await closePromise
    if (!domainPromise) {
      const pending = resolveDomain(ctx).then(domain => {
        openedDshDomain = domain.__dshDomain ?? null
        return domain
      })
      domainPromise = pending
      // One transient open() failure (startup race / I/O) must not poison
      // every later state read until the process restarts.
      pending.catch(() => {
        if (domainPromise === pending) domainPromise = null
      })
    }
    return domainPromise
  }

  const readJson = async key => {
    const domain = await getDomain()
    const raw = await domain.get(key)
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'string') return JSON.parse(raw)
    if (typeof raw === 'object') return raw
    throw new Error(`dsh-pure state-store: corrupt record for key ${key}`)
  }

  const writeJson = async (key, value) => {
    const domain = await getDomain()
    await domain.set(key, value)
    return value
  }

  const deleteKey = async key => {
    const domain = await getDomain()
    if (typeof domain.delete === 'function') {
      await domain.delete(key)
    } else if (typeof domain.remove === 'function') {
      await domain.remove(key)
    } else {
      await domain.set(key, undefined)
    }
  }

  let warnedNoEnumeration = false
  const listKeys = async prefix => {
    const domain = await getDomain()
    if (typeof domain.keys === 'function') {
      const keys = await domain.keys(prefix)
      return [...keys].filter(k => typeof k === 'string' && k.startsWith(prefix))
    }
    if (typeof domain.list === 'function') {
      const items = await domain.list(prefix)
      return [...items].map(item => (typeof item === 'string' ? item : item?.key)).filter(k => typeof k === 'string' && k.startsWith(prefix))
    }
    if (!warnedNoEnumeration) {
      warnedNoEnumeration = true
      ctx.logger?.warn?.('dsh-pure state-store: storage domain does not support keys()/list(); record enumeration (GC/audit) is unavailable')
    }
    return []
  }

  const keyLocks = new Map()
  const withKeyLock = (key, fn) => {
    const prev = keyLocks.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const release = () => {
      if (keyLocks.get(key) === cleanup) keyLocks.delete(key)
    }
    const cleanup = run.then(release, release)
    keyLocks.set(key, cleanup)
    return run
  }

  const store = {
    activeHandles: handles,

    // --- Subagent Role Records ---

    async reserveSubagent(record) {
      if (!record?.childId || typeof record.childId !== 'string') {
        throw new TypeError('reserveSubagent requires a non-empty childId')
      }
      const key = `${SUBAGENT_PREFIX}${record.childId}`
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        if (existing) {
          throw new Error(`dsh-pure state-store: subagent record already exists for ${record.childId} (status=${String(existing.status)}); refusing to overwrite`)
        }
        const ts = now()
        const payload = {
          childId: record.childId,
          parentSessionId: record.parentSessionId ?? null,
          role: record.role,
          runner: record.runner ?? 'dsh_subagent',
          model: record.model ?? null,
          status: 'active',
          allowedTools: [...(record.allowedTools ?? [])],
          createdAt: ts,
          updatedAt: ts,
        }
        return writeJson(key, payload)
      })
    },

    async getSubagent(childId) {
      if (typeof childId !== 'string' || childId.length === 0) return undefined
      return readJson(`${SUBAGENT_PREFIX}${childId}`)
    },

    async mutateSubagent(childId, mutator) {
      if (typeof childId !== 'string' || childId.length === 0) {
        throw new TypeError('mutateSubagent requires a non-empty childId')
      }
      const key = `${SUBAGENT_PREFIX}${childId}`
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        const outcome = await mutator(existing)
        if (!outcome || outcome.write !== true) {
          return outcome?.result
        }
        const finalRecord = { ...outcome.record, updatedAt: now() }
        await writeJson(key, finalRecord)
        return outcome.result !== undefined ? outcome.result : finalRecord
      })
    },

    async updateSubagentStatus(childId, status, extra = {}) {
      return this.mutateSubagent(childId, existing => {
        if (!existing) throw new Error(`subagent record not found: ${childId}`)
        return { write: true, record: { ...existing, ...extra, status } }
      })
    },

    async listSubagentsByParent(parentSessionId) {
      const keys = await listKeys(SUBAGENT_PREFIX)
      // shortcut: DSH's real domain table enumerates from memory; legacy shims
      // may still read per key, so fetch concurrently to avoid O(N) serial I/O.
      const records = await Promise.all(keys.map(key => readJson(key)))
      return records.filter(rec => rec && (!parentSessionId || rec.parentSessionId === parentSessionId))
    },

    // --- Session Review Gate Records ---

    async getReviewGate(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
      return readJson(reviewGateKey(sessionId))
    },

    async updateReviewGate(sessionId, mutator) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('updateReviewGate requires a non-empty sessionId')
      }
      const key = reviewGateKey(sessionId)
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        const current = existing ?? { sessionId, consecutiveRevise: 0, dshReviewDispatches: 0, updatedAt: now() }
        const patch = await mutator(current)
        if (!patch) return current
        const next = { ...current, ...patch, sessionId, updatedAt: now() }
        return writeJson(key, next)
      })
    },

    async resetReviewGate(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('resetReviewGate requires a non-empty sessionId')
      }
      const key = reviewGateKey(sessionId)
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        const next = {
          ...existing,
          sessionId,
          consecutiveRevise: 0,
          dshReviewDispatches: 0,
          updatedAt: now(),
        }
        return writeJson(key, next)
      })
    },

    // --- pureagy Run Records ---

    async reservePureagyRun(record) {
      if (!record?.runId || !record?.runDir) {
        throw new TypeError('reservePureagyRun requires runId and runDir')
      }
      const key = `${PUREAGY_PREFIX}${record.runId}`
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        if (existing) {
          throw new Error(`dsh-pure state-store: pureagy run already exists for ${record.runId}; refusing to overwrite`)
        }
        const ts = now()
        const payload = {
          runId: record.runId,
          runDir: record.runDir,
          parentSessionId: record.parentSessionId ?? null,
          role: record.role,
          runner: 'pureagy',
          model: record.model ?? null,
          status: 'starting',
          hasSpecRef: Boolean(record.hasSpecRef),
          gateSettled: false,
          createdAt: ts,
          updatedAt: ts,
          endedAt: null,
        }
        return writeJson(key, payload)
      })
    },

    async getPureagyRun(runId) {
      if (typeof runId !== 'string' || runId.length === 0) return undefined
      return readJson(`${PUREAGY_PREFIX}${runId}`)
    },

    async updatePureagyRun(runId, patch) {
      const key = `${PUREAGY_PREFIX}${runId}`
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        if (!existing) throw new Error(`pureagy run record not found: ${runId}`)
        const ts = now()
        const nextStatus = patch.status ?? existing.status
        const endedAt = TERMINAL_PUREAGY_STATUSES.has(nextStatus)
          ? (patch.endedAt ?? existing.endedAt ?? ts)
          : existing.endedAt
        const next = {
          ...existing,
          ...patch,
          status: nextStatus,
          updatedAt: ts,
          endedAt,
        }
        return writeJson(key, next)
      })
    },

    /**
     * Atomically claim the one-shot review-gate settlement of a pureagy run.
     * Read-check-write runs under the per-key lock, so concurrent `pureagy_wait`
     * calls for the same runId cannot double-count the verdict.
     * Returns true only for the first caller; missing records claim nothing.
     */
    async claimPureagyGateSettled(runId) {
      if (typeof runId !== 'string' || runId.length === 0) return false
      const key = `${PUREAGY_PREFIX}${runId}`
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        if (!existing || existing.gateSettled === true) return false
        await writeJson(key, { ...existing, gateSettled: true, updatedAt: now() })
        return true
      })
    },

    async listPureagyRunsByParent(parentSessionId) {
      const keys = await listKeys(PUREAGY_PREFIX)
      // shortcut: see listSubagentsByParent — real DSH domain reads are in-memory;
      // legacy shims fetch concurrently.
      const records = await Promise.all(keys.map(key => readJson(key)))
      return records.filter(rec => rec && (!parentSessionId || rec.parentSessionId === parentSessionId))
    },

    // --- Lazy 7-day GC ---

    async runLazyGc({ force = false } = {}) {
      const ts = now()
      if (!force && ts - lastGcAt < gcIntervalMs) return { subagentsRemoved: 0, pureagyRemoved: 0, reviewGatesRemoved: 0 }
      let subagentsRemoved = 0
      let pureagyRemoved = 0
      let reviewGatesRemoved = 0

      // 1. Subagent records: NEVER delete active/completed records for live or
      // archived sessions. Only delete `aborted` records, or records whose session
      // is proven permanently deleted, after 7 days. A record without a live handle
      // is still only removed once `isSessionPermanentlyDeleted` proves the session gone.
      // Each decision+delete runs under the per-key lock and re-reads the record (no TOCTOU).
      const subKeys = await listKeys(SUBAGENT_PREFIX)
      for (const key of subKeys) {
        try {
          await withKeyLock(key, async () => {
            const rec = await readJson(key)
            if (!rec) return
            const age = ts - (rec.updatedAt ?? rec.createdAt ?? 0)
            if (age < SEVEN_DAYS_MS) return
            const isAborted = rec.status === 'aborted'
            const isLiveHandle = handles.has(rec.childId)
            const isDeleted = !isAborted && !isLiveHandle
              ? await isSessionPermanentlyDeleted(ctx, rec.childId)
              : false
            if (isAborted || isDeleted) {
              await deleteKey(key)
              subagentsRemoved++
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-pure state-store: GC skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 2. pureagy runs: NEVER delete `running` (or unhealed `starting`).
      // Delete terminal / `aborted` records after 7 days.
      const agyKeys = await listKeys(PUREAGY_PREFIX)
      for (const key of agyKeys) {
        try {
          await withKeyLock(key, async () => {
            const rec = await readJson(key)
            if (!rec) return
            if (!TERMINAL_PUREAGY_STATUSES.has(rec.status)) return
            const refTime = rec.endedAt ?? rec.updatedAt ?? rec.createdAt ?? 0
            if (ts - refTime >= SEVEN_DAYS_MS) {
              await deleteKey(key)
              pureagyRemoved++
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-pure state-store: GC skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 3. Review gate records: delete after 7 days since last update.
      const gateKeys = await listKeys(REVIEW_GATE_PREFIX)
      for (const key of gateKeys) {
        try {
          await withKeyLock(key, async () => {
            const rec = await readJson(key)
            if (!rec) return
            const age = ts - (rec.updatedAt ?? rec.createdAt ?? 0)
            if (age >= SEVEN_DAYS_MS) {
              await deleteKey(key)
              reviewGatesRemoved++
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-pure state-store: GC skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      lastGcAt = ts
      return { subagentsRemoved, pureagyRemoved, reviewGatesRemoved }
    },

    /** Release the opened DSH domain (if any). Idempotent. */
    async close() {
      if (closePromise) return closePromise
      closePromise = (async () => {
        const pending = domainPromise
        domainPromise = null
        if (pending) {
          // Let an in-flight open settle so its handle is tracked and closed
          // here. Dropping it would leak the domain name as `already-open` on
          // the next open().
          try { await pending } catch { /* open failed: nothing to close */ }
        }
        const domain = openedDshDomain
        openedDshDomain = null
        if (domain && typeof domain.close === 'function') await domain.close()
      })().finally(() => { closePromise = null })
      return closePromise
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
    store.activeHandles.clear()
    void Promise.resolve(store.close()).catch(() => {})
  })
}
