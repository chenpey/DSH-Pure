import { createHash } from 'node:crypto'
import { getService } from './ctx-service.js'
import { STORAGE_DOMAIN } from './lib/shared.js'
/**
 * EasyDev persistent state store backed by DSH 0.3.0-rc.5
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
 *  2. agy run records (`runId` -> parentSessionId, role, provider, model, status)
 *     - Pre-reserved as `running` before the ACP session starts; settled by the in-memory provider.
 *     - Non-terminal records are marked `failed` (`host_restart`) at plugin startup.
 *     - Non-terminal records are never GC'd; terminal records are retained 7 days.
 *  3. Per-instance in-process `activeHandles: Map<childId, SubagentActivation>`
 *     shared between `role-delegation.js` and the state store through
 *     the `easydevStateStore` service (never a module-level singleton).
 *
 * Fail-closed: any storage read/write error propagates so callers refuse to
 * dispatch or resume unverified subagents.
 */
export const name = 'easydev-state-store'
// Cordis inject is a service-key array; optional probes use ctx.get().
export const inject = ['storage']

// DSH storage `UNIT_NAME_RE` is /^[a-z][a-z0-9_]*$/ — the domain name must use
// underscores rather than the package-style hyphen (shared constant).
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
export const TODO_GC_GRACE_MS = 24 * 60 * 60 * 1000

// DSH per-record storage keys must be path-safe (/^[a-zA-Z0-9_-]+$/);
// no colon (or other separator outside that set) may appear in the prefix.
const SUBAGENT_PREFIX = 'subagent-'
const AGY_PREFIX = 'agy-'
const TODO_PREFIX = 'todo-'
export const SPEC_PREFIX = 'spec-'
const SAFE_RECORD_KEY_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/u

function todoStorageKey(sessionId) {
  const trimmed = sessionId.trim()
  if (SAFE_RECORD_KEY_SEGMENT_RE.test(trimmed)) return `${TODO_PREFIX}${trimmed}`
  return `${TODO_PREFIX}h-${createHash('sha256').update(trimmed).digest('hex').slice(0, 32)}`
}

/**
 * Storage key for a session-scoped spec approval record: the path key is
 * hashed away so the key never leaks directory structure and stays strictly
 * isolated per parent session.
 */
export function specStorageKey(sessionId, canonicalPathKey) {
  const digest = createHash('sha256').update(`${sessionId}\0${canonicalPathKey}`).digest('hex').slice(0, 32)
  return `${SPEC_PREFIX}${digest}`
}

/** Optional spec-fingerprint fields persisted on subagent- / agy- records. */
function specRecordFields(record) {
  const pick = value => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null)
  const specRef = pick(record.specRef)
  const specPathKey = pick(record.specPathKey)
  const specSha256 = pick(record.specSha256)
  return {
    ...(specRef ? { specRef } : {}),
    ...(specPathKey ? { specPathKey } : {}),
    ...(specSha256 ? { specSha256 } : {}),
  }
}

export const TERMINAL_AGY_STATUSES = Object.freeze(new Set([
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
      throw new TypeError('easydev storage record must be a plain object')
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
 * (`subagent-` / `agy-`) and lets the backend use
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
  throw new Error('easydev state-store: DSH storageDomain/storage is unavailable (fail-closed)')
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
    throw new Error(`easydev state-store: corrupt record for key ${key}`)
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
      ctx.logger?.warn?.('easydev state-store: storage domain does not support keys()/list(); record enumeration (GC/audit) is unavailable')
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
          throw new Error(`easydev state-store: subagent record already exists for ${record.childId} (status=${String(existing.status)}); refusing to overwrite`)
        }
        let normalizedWriteSet = null
        if (record.writeSet !== undefined && record.writeSet !== null) {
          if (!Array.isArray(record.writeSet) || record.writeSet.length === 0) {
            throw new TypeError('reserveSubagent writeSet must be a non-empty array of paths or null')
          }
          normalizedWriteSet = []
          for (const item of record.writeSet) {
            if (typeof item !== 'string' || item.trim().length === 0) {
              throw new TypeError('reserveSubagent writeSet entries must be non-empty strings')
            }
            normalizedWriteSet.push(item.trim())
          }
        }
        let normalizedWriteSetCwd = null
        if (record.writeSetCwd !== undefined && record.writeSetCwd !== null) {
          if (typeof record.writeSetCwd !== 'string' || record.writeSetCwd.trim().length === 0) {
            throw new TypeError('reserveSubagent writeSetCwd must be a non-empty string or null')
          }
          normalizedWriteSetCwd = record.writeSetCwd.trim()
        }
        const ts = now()
        const normalizedTodoId = typeof record.todoId === 'string' && record.todoId.trim().length > 0
          ? record.todoId.trim()
          : null
        const normalizedName = typeof record.name === 'string' && record.name.trim().length > 0
          ? record.name.trim()
          : null
        const normalizedCwd = typeof record.cwd === 'string' && record.cwd.trim().length > 0
          ? record.cwd.trim()
          : null
        const specFields = specRecordFields(record)
        const normalizedOutputPath = typeof record.outputPath === 'string' && record.outputPath.trim().length > 0
          ? record.outputPath.trim()
          : null
        const normalizedOutputTargetReal = typeof record.outputTargetReal === 'string' && record.outputTargetReal.trim().length > 0
          ? record.outputTargetReal.trim()
          : null
        const normalizedOutputWorkspaceReal = typeof record.outputWorkspaceReal === 'string' && record.outputWorkspaceReal.trim().length > 0
          ? record.outputWorkspaceReal.trim()
          : null
        const payload = {
          childId: record.childId,
          parentSessionId: record.parentSessionId ?? null,
          role: record.role,
          runner: record.runner ?? 'dsh_subagent',
          model: record.model ?? null,
          status: 'active',
          allowedTools: [...(record.allowedTools ?? [])],
          writeSet: normalizedWriteSet,
          writeSetCwd: normalizedWriteSetCwd,
          ...(normalizedName ? { name: normalizedName } : {}),
          ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
          ...(normalizedTodoId ? { todoId: normalizedTodoId } : {}),
          ...(normalizedOutputPath ? { outputPath: normalizedOutputPath } : {}),
          ...(normalizedOutputTargetReal ? { outputTargetReal: normalizedOutputTargetReal } : {}),
          ...(normalizedOutputWorkspaceReal ? { outputWorkspaceReal: normalizedOutputWorkspaceReal } : {}),
          ...(record.ownsOutputPath === true ? { ownsOutputPath: true } : {}),
          ...specFields,
          ...(record.preDevSnapshot && typeof record.preDevSnapshot === 'object' ? { preDevSnapshot: record.preDevSnapshot } : {}),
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
        const record = { ...existing, ...extra, status }
        if (status === 'active' || status === 'completed') {
          if (!Object.hasOwn(extra, 'stopReason')) delete record.stopReason
          if (!Object.hasOwn(extra, 'errorCode')) delete record.errorCode
          if (!Object.hasOwn(extra, 'failureKind')) delete record.failureKind
          if (!Object.hasOwn(extra, 'retryAfterMs')) delete record.retryAfterMs
          if (!Object.hasOwn(extra, 'writeSetViolation')) delete record.writeSetViolation
        }
        // The recovery budget (`empty_reply`, `provider_transient`, and
        // `host_error` share the `emptyReplyRecoveries` counter with per-kind
        // caps: 2 for `provider_transient`, 1 for `empty_reply`/`host_error`)
        // survives error and cold-resume states and resets only on a completed turn.
        if (status === 'completed' && !Object.hasOwn(extra, 'emptyReplyRecoveries')) {
          delete record.emptyReplyRecoveries
        }
        return { write: true, record }
      })
    },

    async listSubagentsByParent(parentSessionId) {
      const keys = await listKeys(SUBAGENT_PREFIX)
      // shortcut: DSH's real domain table enumerates from memory; legacy shims
      // may still read per key, so fetch concurrently to avoid O(N) serial I/O.
      const records = await Promise.all(keys.map(key => readJson(key)))
      return records.filter(rec => rec && (!parentSessionId || rec.parentSessionId === parentSessionId))
    },

    // --- agy Run Records ---

    async reserveAgyRun(record) {
      if (!record?.runId || typeof record.runId !== 'string') {
        throw new TypeError('reserveAgyRun requires a non-empty runId')
      }
      const key = `${AGY_PREFIX}${record.runId}`
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        if (existing) {
          throw new Error(`easydev state-store: agy run already exists for ${record.runId}; refusing to overwrite`)
        }
        const ts = now()
        const createdAt = Number.isFinite(record.createdAt) ? record.createdAt : ts
        const normalizedTodoId = typeof record.todoId === 'string' && record.todoId.trim().length > 0
          ? record.todoId.trim()
          : null
        const payload = {
          runId: record.runId,
          parentSessionId: record.parentSessionId ?? null,
          role: record.role,
          provider: 'agy',
          model: record.model ?? '',
          status: 'running',
          createdAt,
          updatedAt: ts,
          endedAt: null,
          ...(normalizedTodoId ? { todoId: normalizedTodoId } : {}),
          ...specRecordFields(record),
          ...(Number.isInteger(record.round) && record.round > 1
            ? { round: record.round, continuedFrom: record.continuedFrom ?? null }
            : {}),
          ...(record.preDevSnapshot && typeof record.preDevSnapshot === 'object' ? { preDevSnapshot: record.preDevSnapshot } : {}),
        }
        return writeJson(key, payload)
      })
    },

    async getAgyRun(runId) {
      if (typeof runId !== 'string' || runId.length === 0) return undefined
      return readJson(`${AGY_PREFIX}${runId}`)
    },

    async updateAgyRun(runId, patch, { onlyIfNonTerminal = false } = {}) {
      const key = `${AGY_PREFIX}${runId}`
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        if (!existing) throw new Error(`agy run record not found: ${runId}`)
        if (onlyIfNonTerminal && TERMINAL_AGY_STATUSES.has(existing.status)) {
          return existing
        }
        const ts = now()
        const nextStatus = patch.status ?? existing.status
        const endedAt = TERMINAL_AGY_STATUSES.has(nextStatus)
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

    async listAgyRunsByParent(parentSessionId) {
      const keys = await listKeys(AGY_PREFIX)
      // shortcut: see listSubagentsByParent — real DSH domain reads are in-memory;
      // legacy shims fetch concurrently.
      const records = await Promise.all(keys.map(key => readJson(key)))
      return records.filter(rec => rec && (!parentSessionId || rec.parentSessionId === parentSessionId))
    },

    async abortStaleAgyRuns() {
      let keys
      try {
        keys = await listKeys(AGY_PREFIX)
      } catch (error) {
        ctx.logger?.warn?.(`easydev state-store: abortStaleAgyRuns could not list agy runs: ${error instanceof Error ? error.message : String(error)}`)
        return { scanned: 0, aborted: 0 }
      }
      let scanned = 0
      let aborted = 0
      for (const key of keys) {
        try {
          const rec = await readJson(key)
          if (!rec) continue
          scanned++
          if (TERMINAL_AGY_STATUSES.has(rec.status)) continue
          await store.updateAgyRun(rec.runId, { status: 'failed', stopReason: 'host_restart' }, { onlyIfNonTerminal: true })
          aborted++
        } catch (error) {
          ctx.logger?.warn?.(`easydev state-store: abortStaleAgyRuns skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { scanned, aborted }
    },

    // --- Session Todo Records ---

    async getTodoList(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return undefined
      return readJson(todoStorageKey(sessionId))
    },

    async mutateTodoList(sessionId, mutator) {
      if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
        throw new TypeError('mutateTodoList requires a non-empty sessionId')
      }
      const key = todoStorageKey(sessionId)
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        const outcome = await mutator(existing)
        if (!outcome || outcome.write !== true) {
          return outcome?.result
        }
        const finalRecord = { ...outcome.record, updatedAt: outcome.record.updatedAt ?? now() }
        await writeJson(key, finalRecord)
        return outcome.result !== undefined ? outcome.result : finalRecord
      })
    },

    // --- Spec Approval Records (`spec-`) ---

    async getSpecApproval(sessionId, canonicalPathKey) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
      if (typeof canonicalPathKey !== 'string' || canonicalPathKey.length === 0) return undefined
      return readJson(specStorageKey(sessionId, canonicalPathKey))
    },

    async upsertSpecApproval(sessionId, canonicalPathKey, record) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('upsertSpecApproval requires a non-empty sessionId')
      }
      if (typeof canonicalPathKey !== 'string' || canonicalPathKey.length === 0) {
        throw new TypeError('upsertSpecApproval requires a non-empty canonicalPathKey')
      }
      const key = specStorageKey(sessionId, canonicalPathKey)
      return withKeyLock(key, async () => {
        const existing = await readJson(key)
        const ts = now()
        const createdAt = Number.isFinite(existing?.createdAt) ? existing.createdAt : ts
        const next = {
          ...existing,
          ...record,
          sessionId,
          specPathKey: canonicalPathKey,
          createdAt,
          updatedAt: ts,
        }
        return writeJson(key, next)
      })
    },

    // --- Lazy GC ---

    async runLazyGc({ force = false } = {}) {
      const ts = now()
      if (!force && ts - lastGcAt < gcIntervalMs) {
        return { subagentsRemoved: 0, agyRemoved: 0, todosRemoved: 0, specsRemoved: 0 }
      }
      let subagentsRemoved = 0
      let agyRemoved = 0
      let todosRemoved = 0
      let specsRemoved = 0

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
          ctx.logger?.warn?.(`easydev state-store: GC skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 2. agy runs: NEVER delete non-terminal (`running`) records.
      // Delete terminal (including `aborted`) records after 7 days.
      const agyKeys = await listKeys(AGY_PREFIX)
      for (const key of agyKeys) {
        try {
          await withKeyLock(key, async () => {
            const rec = await readJson(key)
            if (!rec) return
            if (!TERMINAL_AGY_STATUSES.has(rec.status)) return
            const refTime = rec.endedAt ?? rec.updatedAt ?? rec.createdAt ?? 0
            if (ts - refTime >= SEVEN_DAYS_MS) {
              await deleteKey(key)
              agyRemoved++
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`easydev state-store: GC skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 3. Todo records: NEVER expire on a 7-day TTL (archived sessions can be
      // restored via unarchiveSession). Require a minimum 24h grace window so a
      // freshly created or unpersisted live session is never wiped on a cold
      // `sessionPersistence.stat` miss, then delete only once
      // `isSessionPermanentlyDeleted` proves the session is permanently gone.
      const todoKeys = await listKeys(TODO_PREFIX)
      for (const key of todoKeys) {
        try {
          await withKeyLock(key, async () => {
            const rec = await readJson(key)
            if (!rec) return
            const age = ts - (rec.updatedAt ?? rec.createdAt ?? 0)
            if (age < TODO_GC_GRACE_MS) return
            const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.length > 0
              ? rec.sessionId
              : key.slice(TODO_PREFIX.length)
            if (!sessionId) return
            const isDeleted = await isSessionPermanentlyDeleted(ctx, sessionId)
            if (isDeleted) {
              await deleteKey(key)
              todosRemoved++
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`easydev state-store: GC skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 4. Spec approval records: session-scoped fingerprints expire after 7
      // days of inactivity (never tied to session lifecycle proofs).
      const specKeys = await listKeys(SPEC_PREFIX)
      for (const key of specKeys) {
        try {
          await withKeyLock(key, async () => {
            const rec = await readJson(key)
            if (!rec) return
            const age = ts - (rec.updatedAt ?? rec.createdAt ?? 0)
            if (age >= SEVEN_DAYS_MS) {
              await deleteKey(key)
              specsRemoved++
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`easydev state-store: GC skipped ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      lastGcAt = ts
      return { subagentsRemoved, agyRemoved, todosRemoved, specsRemoved }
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
    ctx.provide('easydevStateStore', store)
  } else {
    ctx.easydevStateStore = store
  }
  ctx.effect?.(() => () => {
    store.activeHandles.clear()
    void Promise.resolve(store.close()).catch(() => {})
  })
}
