/**
 * DSH-Pure Session Sidebar Slot (`client/index.tsx`).
 *
 * Transport priority (§4.4):
 *  1. Formal `@Remote` service if mounted by the DSH Host (`ctx.remote?.pureService`).
 *  2. Session Commands Remote (`pure-config`, `pure-models`, `pure-audit`) using
 *     versioned JSON envelopes (`schemaVersion: 1`).
 *
 * Strict anti-polling discipline: commands append `command/run` and `command/done`
 * (including `result.text`) to the session log, so this sidebar NEVER polls on a
 * timer. It loads ONLY when the user opens a tab or clicks Refresh/Save.
 */
import React, { useState, useCallback } from 'react'
import { RoleModelSettings } from './RoleModelSettings.tsx'
import { ContextAuditPanel } from './ContextAuditPanel.tsx'

export const SCHEMA_VERSION = 1

export interface PureRpcClient {
  transport: 'remote' | 'commands'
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

export function createPureRpcClient(host: {
  remote?: { pureService?: any }
  executeCommand?: (line: string) => Promise<{ text: string }>
}): PureRpcClient {
  // Prefer formal @Remote when available (avoids command/done session log writes)
  const remoteSvc = host?.remote?.pureService
  if (remoteSvc && typeof remoteSvc.getConfig === 'function') {
    return {
      transport: 'remote',
      getConfig: () => remoteSvc.getConfig(),
      saveConfig: (config: any) => remoteSvc.saveConfig(config),
      listModels: () => remoteSvc.listModels(),
      getAudit: () => remoteSvc.getAudit(),
    }
  }

  const exec = host?.executeCommand
  if (typeof exec !== 'function') {
    throw new Error('DSH-Pure sidebar requires either @Remote pureService or executeCommand')
  }

  const invoke = async (cmd: string, payload: Record<string, unknown>) => {
    const line = `/${cmd} ${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload })}`
    const result = await exec(line)
    return parseEnvelopeText(result?.text ?? '')
  }

  return {
    transport: 'commands',
    getConfig: () => invoke('pure-config', { op: 'get' }),
    saveConfig: (config: any) => invoke('pure-config', { op: 'save', config }),
    listModels: () => invoke('pure-models', { op: 'list' }),
    getAudit: () => invoke('pure-audit', { op: 'audit' }),
  }
}

export function DshPureSidebar({ host }: { host: any }) {
  const [tab, setTab] = useState<'settings' | 'audit'>('settings')
  const [rpc] = useState(() => createPureRpcClient(host))
  const [error, setError] = useState<string | null>(null)

  const handleError = useCallback((msg: string | null) => setError(msg), [])

  return (
    <div className="dsh-pure-sidebar" style={{ padding: 12, fontFamily: 'system-ui, sans-serif' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <strong>DSH-Pure</strong>
        <span style={{ fontSize: 11, opacity: 0.7 }}>
          {rpc.transport === 'remote' ? '@Remote' : 'Commands (Manual Refresh)'}
        </span>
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

      {tab === 'settings'
        ? <RoleModelSettings rpc={rpc} onError={handleError} />
        : <ContextAuditPanel rpc={rpc} onError={handleError} />}
    </div>
  )
}

/**
 * DSH Client Slot registration entry.
 */
export function registerClientSlots(registry: any) {
  if (!registry || typeof registry.registerSlot !== 'function') return () => {}
  return registry.registerSlot({
    id: 'dsh-pure-sidebar',
    location: 'session-sidebar',
    title: 'DSH-Pure',
    component: DshPureSidebar,
  })
}

export default DshPureSidebar
