/**
 * Session classification shared by `policy.js` and `role-delegation.js`.
 *
 * Pure read-only predicates over an Agent/Session handle: nothing here touches
 * storage, tools or the Host, so importing it never pulls in the pureagy runner.
 */
import { readSessionEventsSync } from './shared.js'

/**
 * Find the `subagent/descriptor` event persisted during `agents.create()` setup.
 */
function findSubagentDescriptor(agent) {
  if (agent?.session?.subagentDescriptor && typeof agent.session.subagentDescriptor === 'object') {
    return agent.session.subagentDescriptor
  }
  for (const ev of readSessionEventsSync(agent?.session)) {
    if (ev && typeof ev === 'object' && ev.type === 'subagent/descriptor') {
      // DSH SessionEvent stores the descriptor payload under `.data`; older
      // shims/tests used `.descriptor` or a flat event object.
      return ev.descriptor ?? ev.data ?? ev
    }
  }
  return null
}

/**
 * Strictly verify whether an agent carries DSH-verified user fork independent
 * root session metadata. Never guesses from agent name, label, or storage records.
 */
export function isVerifiedUserForkRoot(agent) {
  const session = agent?.session
  const header = session?.header
  if (header && typeof header === 'object') {
    // Explicit verified fork metadata when a host version supplies it.
    const forkMeta = header.userForkRoot ?? header.fork
    if (forkMeta && typeof forkMeta === 'object' && forkMeta.verified === true && forkMeta.isIndependentRoot === true) {
      return true
    }
    // DSH 0.3.0-rc.5 authoritative classification: subagent children are
    // stamped `origin: "subagent"`; an ordinary user fork is a seeded session
    // with no subagent origin (`isSeeded: true`, `origin` absent). A side or
    // rewind child is likewise not a managed subagent, and DSH forbids a side
    // conversation from a subagent source.
    if (header.origin === 'subagent') return false
    if (header.isSeeded === true) {
      // DSH rc.5 `buildForkCreation()` requires a fork boundary event, so an
      // ordinary user fork always inherits at least one event. Requiring the
      // positive count keeps seeded-but-unproven hosts on the managed side.
      const inherited = session?.inheritedEventCount
      if (typeof inherited === 'number' && inherited > 0) return true
    }
  }
  // Legacy host shims: an explicit session/fork event.
  for (const ev of readSessionEventsSync(session)) {
    if (ev && typeof ev === 'object' && ev.type === 'session/fork') {
      const meta = ev.meta ?? ev.data ?? ev
      if (meta && meta.origin === 'user' && meta.independentRoot === true && meta.verified === true) {
        return true
      }
    }
  }
  return false
}

/**
 * Single truth table for `agent/created` (§4.1.2):
 *  1. No `subagent/descriptor` -> `{ kind: 'main' }`
 *  2. Has `subagent/descriptor` + verified user fork root -> `{ kind: 'user_fork_root' }`
 *  3. Has `subagent/descriptor`, all other cases -> `{ kind: 'managed_subagent', childId }`
 */
export function classifySession(agent) {
  const descriptor = findSubagentDescriptor(agent)
  if (!descriptor) {
    return { kind: 'main', childId: null, descriptor: null }
  }
  if (isVerifiedUserForkRoot(agent)) {
    return { kind: 'user_fork_root', childId: null, descriptor }
  }
  const descriptorChildId = descriptor.childId ?? descriptor.sessionId ?? null
  const sessionId = agent?.session?.id ?? agent?.id ?? null
  const childIdMismatch = Boolean(descriptorChildId && sessionId && descriptorChildId !== sessionId)
  const childId = descriptorChildId ?? sessionId ?? null
  return { kind: 'managed_subagent', childId, childIdMismatch, descriptor }
}
