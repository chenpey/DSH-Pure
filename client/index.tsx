/**
 * EasyDev Web client (`client/index.tsx`).
 *
 * Entry point of the Web client; `scripts/build-client.mjs` compiles this file
 * with its sibling modules (`RoleModelSettings.tsx`, `ContextAuditPanel.tsx`,
 * `AgyRunsPanel.tsx`, `role-meta.ts`, `ctx-helper.ts`, `numeric-drafts.js`,
 * `styles.ts`, `types.ts`) into `client/bundle.js`.
 *
 * Surfaces:
 *  - `plugins.bundle.config` keyed by `@local/easydev`: the global role/model
 *    settings page inside the Plugins bundle detail. It talks to the Host over
 *    the authenticated generic Connection channel `/easydev` (`plugin/settings-rpc.js`),
 *    so it needs no Session and writes no `command/run` log records.
 *  - `conversation.session.panel.section` `easydev`: the session-scoped Context
 *    Audit view. Audit data is inherently per-Session and keeps using the
 *    `easydev-audit` command envelope (manual refresh, never polled).
 *  - `conversation.session.panel.section` `easydev-agy`: the session-scoped Agy
 *    run list, read over the same `/easydev` Host channel (`agy/list`) so it
 *    stays off the command log and is not blocked by a busy session.
 */
import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import type { HostSettingsRpcClient, EasyDevRpcClient } from './types.ts'
import { RoleModelSettings } from './RoleModelSettings.tsx'
import { ContextAuditPanel } from './ContextAuditPanel.tsx'
import { AgyRunsPanel } from './AgyRunsPanel.tsx'
import { TodoProgressPanel } from './TodoProgressPanel.tsx'
import { EASYDEV_STYLES } from './styles.ts'
import { getClientService } from './ctx-helper.ts'

// Internal only: `plugin/commands.js` owns the envelope contract on the Host.
const SCHEMA_VERSION = 1
export const BUNDLE_ID = '@local/easydev'
export const SETTINGS_RPC_CHANNEL = '/easydev'

// The RPC faces live in `./types.ts` (types only) so sibling components never
// import this entry module back; re-exported here to keep the existing surface.
export type { HostSettingsRpcClient, EasyDevRpcClient }

function parseEnvelopeText(text: string): any {
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Invalid EasyDev RPC response schemaVersion (expected ${SCHEMA_VERSION})`)
  }
  if (!parsed.ok) {
    throw new Error(parsed.error || 'EasyDev RPC returned an error')
  }
  return parsed.data
}

/**
 * Settings RPC over DSH's generic Connection channel. The channel is
 * owner-only on the Host and returns `{ ok, value | error }`, which this
 * client unwraps into a thrown Error or the plain value.
 */
export function createHostRpcClient(ctx: any): HostSettingsRpcClient {
  async function invoke(endpoint: string, payload: Record<string, unknown>) {
    const connection = getClientService(ctx, 'connection')
    const rpc = connection?.rpc
    if (!rpc || typeof rpc.call !== 'function') {
      throw new Error('EasyDev 需要 Host 连接服务（connection）才能读写配置')
    }
    const result = await rpc.call(SETTINGS_RPC_CHANNEL, endpoint, payload)
    if (!result || result.ok !== true) {
      throw new Error(result?.error?.message ?? 'EasyDev 配置请求失败')
    }
    return result.value
  }
  return {
    transport: 'connection-rpc',
    getConfig: () => invoke('config/get', {}),
    saveConfig: (config: any) => invoke('config/save', { config }),
    listModels: (options?: { refresh?: boolean }) => invoke('models/list', options?.refresh ? { refresh: true } : {}),
    listAgyRuns: (sessionId: string) => invoke('agy/list', { sessionId }),
    cancelAgyRun: (sessionId: string, runId: string) => invoke('agy/cancel', { sessionId, runId }),
    getTodo: (sessionId: string) => invoke('todo/get', { sessionId }),
    checkUpdate: (options?: { refresh?: boolean }) => invoke('update/check', options?.refresh ? { refresh: true } : {}),
  }
}

// Client-side fallback only. DSH's Session Controller refuses to execute
// commands on subagent sessions (`session.header.origin === 'subagent'`) and
// rejects with `session/agent-busy`; the Host-side audit aggregator reads
// sub-sessions directly and is not subject to that restriction. Map that one
// transport code to an actionable hint so a user who opened a delegated
// sub-session gets guidance instead of the raw English transport error.
const SUBAGENT_BUSY_CODE = 'session/agent-busy'
// The Host side is not verified to raise this code only on subagent sessions,
// so the hint covers a busy session as well.
const SUBAGENT_BUSY_HINT = '子代理会话或会话正忙时无法在此生成审计快照，请在父会话查看上下文审计。'

/**
 * RemoteResult.error shape is not contractually fixed (Host may put the code in
 * `code` as a string, list or record, and/or prefix it onto `message`), so
 * detect the subagent refusal on both faces and fall back to the original
 * message for every other error.
 */
function errorCodeTokens(code: any): string[] {
  if (Array.isArray(code)) return code.map(String)
  if (typeof code === 'string') return [code]
  if (code && typeof code === 'object') return Object.values(code).map(String)
  return []
}

/**
 * Token-exact match on `error.code` (no substring/joined matching, so an
 * unrelated code such as `x/session/agent-busy` stays untouched) plus a
 * bounded prefix match on `message` (`code`, `code:...`, `code ...`).
 */
function describeCommandError(error: any): string {
  const rawMessage = typeof error?.message === 'string' ? error.message : ''
  const isBusyCode = errorCodeTokens(error?.code).some(token => token === SUBAGENT_BUSY_CODE)
  const isBusyMessage = rawMessage === SUBAGENT_BUSY_CODE
    || rawMessage.startsWith(`${SUBAGENT_BUSY_CODE}:`)
    || rawMessage.startsWith(`${SUBAGENT_BUSY_CODE} `)
  if (isBusyCode || isBusyMessage) return SUBAGENT_BUSY_HINT
  return rawMessage || 'EasyDev command failed'
}

/**
 * RPC over DSH's Commands Remote for the session-scoped audit view.
 * `ctx.remote.commands.execute` resolves a RemoteResult whose value is the
 * CommandExecution carrying result.text.
 */
export function createCommandRpcClient(ctx: any, sessionId: string | undefined): EasyDevRpcClient {
  async function invoke(cmd: string, payload: Record<string, unknown>) {
    if (!sessionId) throw new Error('EasyDev requires an active session')
    const line = `/${cmd} ${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload })}`
    const remote = getClientService(ctx, 'remote')
    const commands = remote?.commands
    if (!commands || typeof commands.execute !== 'function') {
      throw new Error('EasyDev requires the commands Remote')
    }
    const result = await commands.execute(sessionId, line, [])
    if (!result || result.ok !== true) {
      throw new Error(describeCommandError(result?.error))
    }
    const execution = result.value
    const text = execution?.result && typeof execution.result.text === 'string'
      ? execution.result.text
      : ''
    return parseEnvelopeText(text)
  }

  // `/easydev-config` and `/easydev-models` stay available on the Host for other
  // clients; this view only needs the session-scoped audit snapshot.
  return { getAudit: () => invoke('easydev-audit', { op: 'audit' }) }
}

function createSettingsSection(rpc: HostSettingsRpcClient) {
  return function EasyDevSettingsSection(props: { view?: string }) {
    // DSH host slot contract: the Plugins list card renders with
    // `view: 'summary'` and must stay empty; only the bundle detail page (no
    // `view`) mounts the settings form. Do not delete.
    if (props?.view === 'summary') return null
    return (
      <div className="easydev-root">
        <style>{EASYDEV_STYLES}</style>
        <RoleModelSettings rpc={rpc} />
      </div>
    )
  }
}

function createAuditSection(ctx: any) {
  return function EasyDevAuditSection(props: { sessionId?: string }) {
    const sessionId = props?.sessionId
    const [error, setError] = useState<string | null>(null)
    // Rebuild on sessionId: a reused slot must never keep an RPC client closed
    // over the previous session.
    const rpc = useMemo(() => createCommandRpcClient(ctx, sessionId), [ctx, sessionId])
    // Clear transient errors and remount the audit view when the session
    // changes so cached snapshots never leak between sessions.
    useEffect(() => { setError(null) }, [sessionId])
    const handleError = useCallback((message: string | null) => setError(message), [])
    const rootRef = useRef<HTMLDivElement | null>(null)

    // The sticky rule in `styles.ts` caps this section at a share of the *panel*
    // height. CSS cannot read that height: the host resets its composer/viewport
    // height vars on `.panel > .section`, and a tall composer shrinks the panel
    // below any viewport-based cap, which would let the section overflow its own
    // scroll container and clip its own title row. So measure the panel here and
    // republish the cap whenever the panel or the window resizes. Re-run per
    // sessionId since a reused slot remounts the root.
    useEffect(() => {
      const root = rootRef.current
      const panel = root?.closest<HTMLElement>('aside[data-session-panel]')
      const section = root?.closest<HTMLElement>('[data-session-panel-section]')
      if (!panel || !section) return
      const apply = () => {
        // DSH's panel sets only max-height (no height), so panel.clientHeight is
        // content-driven and depends on this very cap: read the resolved
        // max-height first and fall back to clientHeight for a fixed-height
        // panel (whose max-height resolves to none).
        const cssMax = parseFloat(getComputedStyle(panel).maxHeight)
        const basis = Number.isFinite(cssMax) && cssMax > 0 ? cssMax : panel.clientHeight
        if (basis <= 0) return
        // 80px floor: in a tiny panel the section must still show its title row
        // and refresh button rather than collapse into an unusable sliver.
        const next = `${Math.max(80, Math.round(basis * 0.6))}px`
        // Skip no-op writes: re-setting an identical value would still nudge
        // layout and could re-trigger this observer's own resize loop.
        if (section.style.getPropertyValue('--easydev-audit-max-h') !== next) section.style.setProperty('--easydev-audit-max-h', next)
      }
      apply()
      const observer = new ResizeObserver(apply)
      observer.observe(panel)
      // A taller max-height does not resize a short panel, so the observer stays
      // quiet when the window grows back after shrinking it; re-run on resize.
      window.addEventListener('resize', apply)
      return () => {
        window.removeEventListener('resize', apply)
        observer.disconnect()
        section.style.removeProperty('--easydev-audit-max-h')
      }
    }, [sessionId])

    return (
      <div ref={rootRef} className="easydev-root easydev-audit">
        <style>{EASYDEV_STYLES}</style>
        <header className="easydev-audit-head">
          <span className="easydev-audit-title">上下文审计</span>
          <span className="easydev-audit-sub">会话级 · 手动刷新</span>
        </header>
        {error && (
          <div role="alert" className="easydev-alert easydev-alert--error">
            {error}
          </div>
        )}
        <ContextAuditPanel key={`audit:${sessionId ?? 'none'}`} rpc={rpc} onError={handleError} />
      </div>
    )
  }
}

function createTodoSection(ctx: any) {
  return function EasyDevTodoSection(props: { sessionId?: string }) {
    const sessionId = props?.sessionId
    const rpc = useMemo(() => createHostRpcClient(ctx), [ctx])

    return (
      <div className="easydev-root easydev-audit">
        <style>{EASYDEV_STYLES}</style>
        <TodoProgressPanel key={`todo:${sessionId ?? 'none'}`} rpc={rpc} sessionId={sessionId} />
      </div>
    )
  }
}

function createAgySection(ctx: any) {
  return function EasyDevAgySection(props: { sessionId?: string }) {
    const sessionId = props?.sessionId
    // The Host channel client is session-independent (`sessionId` travels in
    // each payload), so one memo per ctx suffices; the panel below is remounted
    // per session by `key`.
    const rpc = useMemo(() => createHostRpcClient(ctx), [ctx])

    return (
      <div className="easydev-root easydev-audit">
        <style>{EASYDEV_STYLES}</style>
        <AgyRunsPanel key={`agy:${sessionId ?? 'none'}`} rpc={rpc} sessionId={sessionId} />
      </div>
    )
  }
}

export const name = 'easydev-client'
export const inject = ['slots', 'connection', 'remote', 'remote.commands']

/**
 * DSH 0.3.0-rc.5 Client Slot registration entry.
 *
 * Must NOT export a bare `default` function: Cordis / DSH client module loader
 * unwraps `mod.default ?? mod`, so a bare `export default apply` drops the
 * sibling named `inject` array and crashes with `cannot get property "slots"
 * without inject`.
 */
export function apply(ctx: any) {
  const slots = getClientService(ctx, 'slots')
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
    throw new Error('easydev client: slots service is unavailable')
  }
  const SettingsSection = createSettingsSection(createHostRpcClient(ctx))
  slots.inject('plugins.bundle.config', () => {
    return slots.register({
      name: 'plugins.bundle.config',
      key: BUNDLE_ID,
    }, SettingsSection)
  })
  const TodoSection = createTodoSection(ctx)
  slots.inject('conversation.session.panel.section', () => {
    return slots.register({
      name: 'conversation.session.panel.section',
      id: 'easydev-todo',
      order: 45,
      label: () => '任务进度',
    }, TodoSection)
  })
  const AuditSection = createAuditSection(ctx)
  slots.inject('conversation.session.panel.section', () => {
    return slots.register({
      name: 'conversation.session.panel.section',
      id: 'easydev',
      // Past every built-in section and activity (Computer use 400, default
      // 200) so the audit section renders last; `styles.ts` then sticks it to
      // the bottom of the scrolling panel.
      order: 500,
      label: () => 'EasyDev 审计',
    }, AuditSection)
  })
  const AgySection = createAgySection(ctx)
  slots.inject('conversation.session.panel.section', () => {
    return slots.register({
      name: 'conversation.session.panel.section',
      id: 'easydev-agy',
      order: 55,
      label: () => 'Agy 智能体',
    }, AgySection)
  })
}
