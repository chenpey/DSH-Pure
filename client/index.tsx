/**
 * EasyDev Web client (`client/index.tsx`).
 *
 * Entry point of the Web client; `scripts/build-client.mjs` compiles this file
 * with its sibling modules (`RoleModelSettings.tsx`, `TodoProgressPanel.tsx`,
 * `TodoDock.tsx`, `todo-snapshot.ts`, `AgyRunsPanel.tsx`, `role-meta.ts`,
 * `ctx-helper.ts`, `numeric-drafts.js`, `styles.ts`, `types.ts`) into
 * `client/bundle.js`.
 *
 * Surfaces:
 *  - `plugins.bundle.config` keyed by `@local/easydev`: the global role/model
 *    settings page inside the Plugins bundle detail. It talks to the Host over
 *    the authenticated generic Connection channel `/easydev` (`plugin/settings-rpc.js`),
 *    so it needs no Session and writes no `command/run` log records.
 *  - `conversation.input.dock` `easydev-todo-dock`: the compact session Todo
 *    card above the composer, in the public dock slot DSH's own `TodoPanel`
 *    occupies (`id: 'todo'`, `order: 0`). It reads the same `/easydev`
 *    `todo/get` ledger and never touches DSH's `todo_write` / `todos`
 *    projection.
 *  - `conversation.session.panel.section` `easydev-todo`: the session-scoped
 *    Todo progress view, read over `/easydev` (`todo/get`).
 *  - `conversation.session.panel.section` `easydev-agy`: the session-scoped Agy
 *    run list, read over the same `/easydev` Host channel (`agy/list`) so it
 *    stays off the command log and is not blocked by a busy session.
 */
import React, { useMemo } from 'react'
import type { HostSettingsRpcClient } from './types.ts'
import { RoleModelSettings } from './RoleModelSettings.tsx'
import { AgyRunsPanel } from './AgyRunsPanel.tsx'
import { TodoProgressPanel } from './TodoProgressPanel.tsx'
import { TodoDock } from './TodoDock.tsx'
import { EASYDEV_STYLES } from './styles.ts'
import { getClientService } from './ctx-helper.ts'

export const BUNDLE_ID = '@local/easydev'
export const SETTINGS_RPC_CHANNEL = '/easydev'

// The RPC face lives in `./types.ts` (types only) so sibling components never
// import this entry module back; re-exported here to keep the existing surface.
export type { HostSettingsRpcClient }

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

function createTodoDockSection(ctx: any) {
  return function EasyDevTodoDockSection(props: { sessionId?: string }) {
    const sessionId = props?.sessionId
    const rpc = useMemo(() => createHostRpcClient(ctx), [ctx])

    // No wrapper element here: the dock owns its `.easydev-root` wrapper and
    // renders nothing without tasks, so no empty box lands in the host composer
    // stack (`display: flex` with a 6px gap). The `<style>` element generates no
    // box in that stack either, so it can stay mounted for every session.
    return (
      <>
        <style>{EASYDEV_STYLES}</style>
        <TodoDock key={`todo-dock:${sessionId ?? 'none'}`} rpc={rpc} sessionId={sessionId} />
      </>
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
export const inject = ['slots', 'connection']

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
  const TodoDockSection = createTodoDockSection(ctx)
  slots.inject('conversation.input.dock', () => slots.register({
    name: 'conversation.input.dock',
    id: 'easydev-todo-dock',
    order: 10,
  }, TodoDockSection))
  const TodoSection = createTodoSection(ctx)
  slots.inject('conversation.session.panel.section', () => {
    return slots.register({
      name: 'conversation.session.panel.section',
      id: 'easydev-todo',
      order: 45,
      label: () => '任务进度',
    }, TodoSection)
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
