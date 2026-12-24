/**
 * DSH-Pure Session Panel section (`client/index.tsx`).
 *
 * Single source of the Web client. `scripts/build-client.mjs` compiles this
 * file (and the two panel components) into `client/bundle.js`, the
 * `window.__ModuleLoader__` factory that DSH's `dsh.client` entry serves.
 *
 * Transport: DSH 0.3.0-rc.5 `ctx.remote.commands.execute(sessionId, line, [])`
 * for the `pure-config` / `pure-models` / `pure-audit` commands. Their
 * `command/done` result text is envelope-bounded (32 KiB hard Host cap, audit
 * data <= 4 KiB) and this sidebar never polls: data loads only when the user
 * opens the panel or clicks Refresh/Save.
 */
import React, { useState, useCallback, useMemo, useEffect } from 'react'
import { RoleModelSettings } from './RoleModelSettings.tsx'
import { ContextAuditPanel } from './ContextAuditPanel.tsx'

export const SCHEMA_VERSION = 1

export interface PureRpcClient {
  transport: 'commands'
  getConfig(): Promise<any>
  saveConfig(config: any): Promise<any>
  listModels(): Promise<any>
  getAudit(): Promise<any>
}

export function parseEnvelopeText(text: string): any {
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Invalid DSH-Pure RPC response schemaVersion (expected ${SCHEMA_VERSION})`)
  }
  if (!parsed.ok) {
    throw new Error(parsed.error || 'DSH-Pure RPC returned an error')
  }
  return parsed.data
}

/**
 * RPC over DSH's Commands Remote. `ctx.remote.commands.execute` resolves a
 * RemoteResult whose value is the CommandExecution carrying result.text.
 */
export function createCommandRpcClient(ctx: any, sessionId: string | undefined): PureRpcClient {
  async function invoke(cmd: string, payload: Record<string, unknown>) {
    if (!sessionId) throw new Error('DSH-Pure requires an active session')
    const line = `/${cmd} ${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload })}`
    const remote = typeof ctx?.get === 'function' ? ctx.get('remote') : ctx?.remote
    const commands = remote?.commands
    if (!commands || typeof commands.execute !== 'function') {
      throw new Error('DSH-Pure requires the commands Remote')
    }
    const result = await commands.execute(sessionId, line, [])
    if (!result || result.ok !== true) {
      const message = result?.error?.message ?? 'DSH-Pure command failed'
      throw new Error(message)
    }
    const execution = result.value
    const text = execution?.result && typeof execution.result.text === 'string'
      ? execution.result.text
      : ''
    return parseEnvelopeText(text)
  }

  return {
    transport: 'commands',
    getConfig: () => invoke('pure-config', { op: 'get' }),
    saveConfig: (config: any) => invoke('pure-config', { op: 'save', config }),
    listModels: () => invoke('pure-models', { op: 'list' }),
    getAudit: () => invoke('pure-audit', { op: 'audit' }),
  }
}

function createSidebarComponent(ctx: any) {
  return function DshPureSidebar(props: { sessionId?: string }) {
    const sessionId = props?.sessionId
    const [tab, setTab] = useState<'settings' | 'audit'>('settings')
    const [error, setError] = useState<string | null>(null)
    // Rebuild on sessionId: a reused slot must never keep an RPC client closed
    // over the previous session.
    const rpc = useMemo(() => createCommandRpcClient(ctx, sessionId), [ctx, sessionId])
    // Clear transient errors and remount both panels when the session
    // changes, so cached audit snapshots and settings drafts never leak.
    useEffect(() => { setError(null) }, [sessionId])
    const handleError = useCallback((message: string | null) => setError(message), [])

    return (
      <div className="dsh-pure-sidebar" style={{ padding: 12, fontFamily: 'system-ui, sans-serif' }}>
        <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <strong>DSH-Pure</strong>
          <span style={{ fontSize: 11, opacity: 0.7 }}>Commands (Manual Refresh)</span>
        </header>
        <nav style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <button type="button" onClick={() => setTab('settings')} aria-pressed={tab === 'settings'}>
            角色与预算
          </button>
          <button type="button" onClick={() => setTab('audit')} aria-pressed={tab === 'audit'}>
            上下文审计
          </button>
        </nav>
        {error && (
          <div role="alert" style={{ color: '#b91c1c', marginBottom: 8, fontSize: 12 }}>
            {error}
          </div>
        )}
        {/* Both panels stay mounted across tab switches (preserving drafts),
            but are keyed by session so cached audit/config state resets. */}
        <div style={{ display: tab === 'settings' ? 'block' : 'none' }}>
          <RoleModelSettings key={`settings:${sessionId ?? 'none'}`} rpc={rpc} onError={handleError} />
        </div>
        <div style={{ display: tab === 'audit' ? 'block' : 'none' }}>
          <ContextAuditPanel key={`audit:${sessionId ?? 'none'}`} rpc={rpc} onError={handleError} />
        </div>
      </div>
    )
  }
}

export const name = 'dsh-pure-client'
export const inject = ['slots', 'remote', 'remote.commands']

/**
 * DSH 0.3.0-rc.5 Client Slot registration entry.
 *
 * Must NOT export a bare `default` function: Cordis / DSH client module loader
 * unwraps `mod.default ?? mod`, so a bare `export default apply` drops the
 * sibling named `inject` array and crashes with `cannot get property "slots"
 * without inject`.
 */
export function apply(ctx: any) {
  const slots = typeof ctx?.get === 'function' ? ctx.get('slots') : ctx?.slots
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
    throw new Error('dsh-pure client: slots service is unavailable')
  }
  const Section = createSidebarComponent(ctx)
  slots.inject('conversation.session.panel.section', () => {
    return slots.register({
      name: 'conversation.session.panel.section',
      id: 'dsh-pure',
      order: 50,
      label: () => 'DSH-Pure',
    }, Section)
  })
}
