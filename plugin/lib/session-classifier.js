/**
 * Session classification shared by `policy.js` and `role-delegation.js`.
 *
 * Pure read-only predicates over an Agent/Session handle: nothing here touches
 * storage, tools or the Host, so importing it never pulls in the pureagy runner.
 */
import { readSessionEventsSync } from './shared.js'

/**
 * Find the latest `subagent/descriptor` event persisted during `agents.create()` setup,
 * along with its non-negative integer sequence number when available from DSH SessionEvent records.
 * Scans events in reverse order first so an own appended descriptor always wins over an
 * inherited ancestor descriptor in the seed prefix, and `seq` is preserved even when
 * `session.subagentDescriptor` is also exposed; falls back to the property only when
 * no descriptor event is present in the event stream.
 */
function findSubagentDescriptorEntry(agent, events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev && typeof ev === 'object' && ev.type === 'subagent/descriptor') {
      // DSH SessionEvent stores the descriptor payload under `.data`; older
      // shims/tests used `.descriptor` or a flat event object.
      const descriptor = ev.descriptor ?? ev.data ?? ev
      const seq = Number.isInteger(ev.seq) && ev.seq >= 0 ? ev.seq : null
      return { descriptor, seq }
    }
  }
  if (agent?.session?.subagentDescriptor && typeof agent.session.subagentDescriptor === 'object') {
    return { descriptor: agent.session.subagentDescriptor, seq: null }
  }
  return null
}

function hasExplicitVerifiedForkMeta(agent, events) {
  const session = agent?.session
  const header = session?.header
  if (header && typeof header === 'object') {
    const forkMeta = header.userForkRoot ?? header.fork
    if (forkMeta && typeof forkMeta === 'object' && forkMeta.verified === true && forkMeta.isIndependentRoot === true) {
      return true
    }
  }
  for (const ev of events) {
    if (ev && typeof ev === 'object' && ev.type === 'session/fork') {
      const meta = ev.meta ?? ev.data ?? ev
      if (meta && meta.origin === 'user' && meta.independentRoot === true && meta.verified === true) {
        return true
      }
    }
  }
  return false
}

function isVerifiedUserForkRootWithMeta(agent, explicitVerified) {
  const session = agent?.session
  const header = session?.header
  // Authoritative origin guard comes first: any non-null origin (`subagent`,
  // `side`, `rewind`, etc.) must never be exempted, even by legacy fork metadata.
  if (header && typeof header === 'object' && header.origin !== undefined && header.origin !== null) {
    return false
  }
  if (explicitVerified) {
    return true
  }
  if (header && typeof header === 'object' && header.isSeeded === true) {
    // DSH rc.5 `buildForkCreation()` requires a fork boundary event, so an
    // ordinary user fork always inherits at least one event. Requiring the
    // positive count keeps seeded-but-unproven hosts on the managed side.
    const inherited = session?.inheritedEventCount
    if (typeof inherited === 'number' && Number.isFinite(inherited) && inherited > 0) return true
  }
  return false
}

/**
 * Strictly verify whether an agent carries DSH-verified user fork independent
 * root session metadata. Never guesses from agent name, label, or storage records.
 */
export function isVerifiedUserForkRoot(agent) {
  const events = readSessionEventsSync(agent?.session)
  return isVerifiedUserForkRootWithMeta(agent, hasExplicitVerifiedForkMeta(agent, events))
}

/**
 * Single truth table for `agent/created` (§3.1.4):
 *  1. No `subagent/descriptor` -> `{ kind: 'main' }`
 *  2. Has `subagent/descriptor` + inherited (non-self, non-own-seq) + verified user fork root -> `{ kind: 'user_fork_root' }`
 *  3. Has `subagent/descriptor`, all other cases -> `{ kind: 'managed_subagent', childId }`
 */
export function classifySession(agent) {
  const session = agent?.session
  const events = readSessionEventsSync(session)
  const entry = findSubagentDescriptorEntry(agent, events)
  if (!entry) {
    return { kind: 'main', childId: null, descriptor: null }
  }
  const { descriptor, seq } = entry
  const descriptorChildId = descriptor.childId ?? descriptor.sessionId ?? null
  const sessionId = session?.id ?? agent?.id ?? null
  const isSelfById = Boolean(descriptorChildId && sessionId && descriptorChildId === sessionId)
  // In DSH rc.5, `subagent/descriptor` carries no childId; a true user fork
  // only inherits the descriptor in its seed prefix (`seq < inheritedEventCount`),
  // whereas a managed subagent created its own descriptor (`seq >= inheritedEventCount`
  // or `session.isOwnSeq(seq) === true`). When `seq` is absent (`null`), only
  // explicit verified fork metadata can exempt the session.
  const inherited = session?.inheritedEventCount
  const inheritedCount = typeof inherited === 'number' && Number.isFinite(inherited) ? inherited : null
  const ownSeq = seq !== null && typeof session?.isOwnSeq === 'function' ? session.isOwnSeq(seq) : null
  const isOwnDescriptorEvent = seq !== null && (
    ownSeq === true
    // An explicit `isOwnSeq(seq) === false` is authoritative proof that the event was
    // inherited, so only an inconclusive answer falls back to the inherited count —
    // where an unknown count means inheritance cannot be proven and stays managed.
    || (ownSeq !== false && (inheritedCount === null || seq >= inheritedCount))
  )
  const explicitVerified = hasExplicitVerifiedForkMeta(agent, events)
  const canExemptWithoutSeq = seq !== null || explicitVerified
  if (!isSelfById && !isOwnDescriptorEvent && canExemptWithoutSeq && isVerifiedUserForkRootWithMeta(agent, explicitVerified)) {
    return { kind: 'user_fork_root', childId: null, descriptor }
  }
  const childIdMismatch = Boolean(descriptorChildId && sessionId && descriptorChildId !== sessionId)
  const childId = descriptorChildId ?? sessionId ?? null
  return { kind: 'managed_subagent', childId, childIdMismatch, descriptor }
}
