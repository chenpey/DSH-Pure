import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildClientBundle } from '../scripts/build-client.mjs'
import { composeRulesText } from '../scripts/compose-rules.mjs'
import {
  numericRuleFor,
  isActiveNumericDraft,
  isInvalidNumericDraft,
  listInvalidNumericDrafts,
  compactionDraftKey,
  parseCompactionDraftKey,
} from '../client/numeric-drafts.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('client bundle registers the Plugins settings card, the todo dock and the agy session panel with host RPC', async () => {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load(definition) { loaded.push(definition) } } }
  const bundleUrl = `${pathToFileURL(join(ROOT, 'client', 'bundle.js')).href}?t=${Date.now()}`
  await import(bundleUrl)

  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, '@local/easydev')
  assert.equal(typeof loaded[0].factory, 'function')

  const ReactStub = {
    createElement() { return null },
    useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
    useEffect() {},
  }
  const exports = loaded[0].factory(name => {
    assert.equal(name, 'react')
    return ReactStub
  })
  assert.equal(exports.name, 'easydev-client')
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots', 'connection'])
  assert.equal(exports.BUNDLE_ID, '@local/easydev')
  assert.equal(exports.SETTINGS_RPC_CHANNEL, '/easydev')
  assert.equal(
    exports.default,
    undefined,
    'client plugin must not export a bare default function that shadows named inject',
  )

  const calls = []
  const registrations = []
  const ctx = {
    slots: {
      inject(name, callback) {
        assert.ok(
          name === 'plugins.bundle.config'
            || name === 'conversation.session.panel.section'
            || name === 'conversation.input.dock',
          `unexpected slot ${name}`,
        )
        return callback()
      },
      register(definition, component) {
        registrations.push({ definition, component })
        assert.equal(typeof component, 'function')
        return () => {}
      },
    },
    connection: {
      rpc: {
        async call(channel, endpoint, payload) {
          calls.push({ kind: 'host', channel, endpoint, payload })
          return { ok: true, value: { channel, endpoint, payload } }
        },
      },
    },
  }
  exports.apply(ctx)

  const settingsRegistration = registrations.find(item => item.definition.name === 'plugins.bundle.config')
  // The session panel slot hosts the agy section only (the sidebar Todo panel is
  // gone), so lookups still key on `definition.id` rather than on the slot name.
  const sessionPanelRegistrations = registrations.filter(
    item => item.definition.name === 'conversation.session.panel.section',
  )
  const agyRegistration = sessionPanelRegistrations.find(item => item.definition.id === 'easydev-agy')
  // The compact composer dock registers into the public `conversation.input.dock`
  // list slot that DSH's own TodoPanel occupies (`id: 'todo'`, order 0).
  const dockRegistrations = registrations.filter(item => item.definition.name === 'conversation.input.dock')
  assert.equal(settingsRegistration?.definition.key, '@local/easydev')
  assert.equal(
    sessionPanelRegistrations.length,
    1,
    'the session panel registers exactly the agy section',
  )
  assert.equal(
    sessionPanelRegistrations.some(item => item.definition.id === 'easydev-todo'),
    false,
    'the sidebar Todo progress panel must stay removed: the composer dock is the only todo surface',
  )
  assert.equal(agyRegistration?.definition.id, 'easydev-agy')
  assert.equal(agyRegistration?.definition.order, 55)
  assert.equal(agyRegistration?.definition.label(), 'Agy 智能体')
  assert.equal(dockRegistrations.length, 1, 'the input dock registers exactly the compact todo dock')
  assert.equal(dockRegistrations[0].definition.id, 'easydev-todo-dock')
  assert.equal(dockRegistrations[0].definition.order, 10)
  assert.equal(registrations.length, 3, 'the client registers settings, the todo dock and the agy panel')

  // Global settings use the authenticated Host Connection channel, not session commands.
  const hostRpc = exports.createHostRpcClient(ctx)
  assert.equal(hostRpc.transport, 'connection-rpc')
  const cfg = await hostRpc.getConfig()
  assert.deepEqual(cfg, { channel: '/easydev', endpoint: 'config/get', payload: {} })
  const saved = await hostRpc.saveConfig({ roles: {} })
  assert.deepEqual(saved, { channel: '/easydev', endpoint: 'config/save', payload: { config: { roles: {} } } })
  const models = await hostRpc.listModels()
  assert.deepEqual(models, { channel: '/easydev', endpoint: 'models/list', payload: {} })
  const refreshedModels = await hostRpc.listModels({ refresh: true })
  assert.deepEqual(refreshedModels, { channel: '/easydev', endpoint: 'models/list', payload: { refresh: true } })
  // Agy runs stay on the same Host channel (no `/command` envelope).
  const agyRuns = await hostRpc.listAgyRuns('session-A')
  assert.deepEqual(agyRuns, { channel: '/easydev', endpoint: 'agy/list', payload: { sessionId: 'session-A' } })
  const canceled = await hostRpc.cancelAgyRun('session-A', 'run-1')
  assert.deepEqual(canceled, {
    channel: '/easydev',
    endpoint: 'agy/cancel',
    payload: { sessionId: 'session-A', runId: 'run-1' },
  })
  const todo = await hostRpc.getTodo('session-A')
  assert.deepEqual(todo, {
    channel: '/easydev',
    endpoint: 'todo/get',
    payload: { sessionId: 'session-A' },
  })
  assert.equal(calls.filter(item => item.kind === 'host').length, 7)
  assert.equal(calls.filter(item => item.kind === 'command').length, 0)

  const failingHost = {
    connection: {
      rpc: { async call() { return { ok: false, error: { code: 'easydev/forbidden', message: 'owner only', details: {} } } } },
    },
  }
  await assert.rejects(() => exports.createHostRpcClient(failingHost).getConfig(), /owner only/)
  await assert.rejects(
    () => exports.createHostRpcClient({}).listModels(),
    /connection/,
  )

})

test('update/check rides the shared host RPC channel with an optional refresh flag', async () => {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load(definition) { loaded.push(definition) } } }
  // Unique query: the bundle registers itself through `window.__ModuleLoader__`,
  // which only runs on a fresh module instance.
  const bundleUrl = `${pathToFileURL(join(ROOT, 'client', 'bundle.js')).href}?update=${Date.now()}`
  await import(bundleUrl)

  const ReactStub = {
    createElement() { return null },
    useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
    useEffect() {},
    useRef(value) { return { current: value } },
  }
  const exports = loaded[0].factory(name => {
    assert.equal(name, 'react')
    return ReactStub
  })

  const calls = []
  const hostRpc = exports.createHostRpcClient({
    connection: {
      rpc: {
        async call(channel, endpoint, payload) {
          calls.push({ channel, endpoint, payload })
          return { ok: true, value: { channel, endpoint, payload } }
        },
      },
    },
  })
  // The reminder check sends an empty payload unless a refresh was asked for,
  // exactly like `listModels`.
  const plain = await hostRpc.checkUpdate()
  assert.deepEqual(plain, { channel: '/easydev', endpoint: 'update/check', payload: {} })
  const refreshed = await hostRpc.checkUpdate({ refresh: true })
  assert.deepEqual(refreshed, { channel: '/easydev', endpoint: 'update/check', payload: { refresh: true } })
  const noRefresh = await hostRpc.checkUpdate({ refresh: false })
  assert.deepEqual(noRefresh.payload, {})
  const updated = await hostRpc.runUpdate()
  assert.deepEqual(updated, { channel: '/easydev', endpoint: 'update/run', payload: {} })
  assert.equal(calls.length, 4)
})

test('client bundle is generated from the TSX single source and stays in sync', async () => {
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  const built = await buildClientBundle()
  assert.equal(bundle, built, 'run `npm run build:client` after editing client/*.tsx')
  assert.match(bundle, /Generated by scripts\/build-client\.mjs/u)
})

test('transient save notices auto-dismiss after a TTL while persistent and state warnings stay on screen', async () => {
  const { noticeTtlMs, noticeAutoDismisses, NOTICE_FADE_MS } = await import('../client/notice-timing.ts')
  const { EASYDEV_STYLES } = await import('../client/styles.ts')
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const banners = readFileSync(join(ROOT, 'client', 'SettingsStatusBanners.tsx'), 'utf8')
  const stylesSource = readFileSync(join(ROOT, 'client', 'styles.ts'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')

  // Both transient kinds eventually go away, but a warning stays up longer than
  // a plain success confirmation, and the fade window is a tail of the TTL.
  const successTtl = noticeTtlMs('success')
  const warnTtl = noticeTtlMs('warn')
  assert.ok(successTtl >= 3000 && successTtl <= 8000, `success notice TTL ${successTtl} must be readable but short`)
  assert.ok(warnTtl >= 8000 && warnTtl <= 20000, `warn notice TTL ${warnTtl} must outlive the success one`)
  assert.ok(NOTICE_FADE_MS > 0 && NOTICE_FADE_MS < successTtl)
  // Persistent save warnings (!persisted / editedDuringSave) never auto-dismiss.
  assert.equal(noticeAutoDismisses(null), false)
  assert.equal(noticeAutoDismisses({ kind: 'success', text: 'ok' }), true)
  assert.equal(noticeAutoDismisses({ kind: 'warn', text: 'transient' }), true)
  assert.equal(noticeAutoDismisses({ kind: 'warn', text: 'stay', persistent: true }), false)

  // The settings page arms a fade timer and an unmount timer per transient
  // notice, clears fadingNotice when idle or persistent, and drops both timers
  // on change or unmount.
  assert.match(settings, /if \(!notice \|\| !noticeAutoDismisses\(notice\)\) \{\s*setFadingNotice\(prev => \(prev === null \? prev : null\)\)/u)
  assert.match(settings, /const fadeTimer = setTimeout\(\(\) => setFadingNotice\(notice\), Math\.max\(0, ttl - NOTICE_FADE_MS\)\)/u)
  assert.match(settings, /const hideTimer = setTimeout\(\(\) => \{\s*setFadingNotice\(null\)\s*setNotice\(null\)\s*\}, ttl\)/u)
  assert.match(settings, /clearTimeout\(fadeTimer\)[\s\S]{0,80}clearTimeout\(hideTimer\)/u)
  assert.match(settings, /noticeFading=\{noticeAutoDismisses\(notice\) && fadingNotice === notice\}/u)
  // Both non-persisted and editedDuringSave save warnings are marked persistent
  // so they never auto-hide and falsely flip the hero chip to 已与 Host 同步.
  assert.match(settings, /Host 未提供 configEditor，重启 DSH 后不会保留。', persistent: true/u)
  assert.match(settings, /text: persisted \? `\$\{head\}。` : `\$\{head\}；\$\{editorWarn\}`,\s*persistent: true,/u)

  // Only the transient save notice fades: state-derived warnings and errors
  // must never carry fade/opacity-0 rules, and CSS transition duration stays
  // single-sourced from NOTICE_FADE_MS.
  assert.equal(banners.match(/easydev-alert--notice/gu)?.length, 1, 'only the notice banner may carry the fading class')
  assert.match(banners, /easydev-alert--notice\$\{noticeFading \? ' is-fading' : ''\}/u)
  const errorBlock = EASYDEV_STYLES.match(/\.easydev-alert--error\s*\{[^}]*\}/u)
  const warnBlock = EASYDEV_STYLES.match(/\.easydev-alert--warn\s*\{[^}]*\}/u)
  assert.ok(errorBlock && warnBlock, 'persistent error and warn alert rules must exist')
  assert.ok(!/transition|opacity\s*:\s*0|easydev-alert--notice/u.test(errorBlock[0]), 'error alert rule must never fade')
  assert.ok(!/transition|opacity\s*:\s*0|easydev-alert--notice/u.test(warnBlock[0]), 'warn alert rule must never fade')
  assert.match(stylesSource, /transition: opacity \$\{NOTICE_FADE_MS\}ms ease-in;/u, 'styles.ts must derive fade duration from NOTICE_FADE_MS')
  assert.match(EASYDEV_STYLES, new RegExp(`\\.easydev-alert--notice \\{\\s*transition: opacity ${NOTICE_FADE_MS}ms ease-in;`, 'u'))
  assert.match(EASYDEV_STYLES, /\.easydev-alert--notice\.is-fading \{\s*opacity: 0;/u)
  // Reduced motion drops the fade and keeps the notice readable until unmount.
  assert.match(EASYDEV_STYLES, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,400}\.easydev-alert--notice \{ transition: none; \}[\s\S]{0,200}\.easydev-alert--notice\.is-fading \{ opacity: 1; \}/u)

  // The generated bundle carries the same wiring.
  assert.match(bundle, /noticeAutoDismisses\(notice\)/u)
  assert.match(bundle, /noticeTtlMs\(notice\.kind\)/u)
  assert.ok(bundle.includes('easydev-alert--notice'), 'generated bundle must carry the fading notice class')
  assert.ok(bundle.includes('is-fading'), 'generated bundle must carry the fade-out class')
})

test('client source keeps Plugins settings registration and validated numeric drafts', () => {
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  const source = readFileSync(join(ROOT, 'client', 'index.tsx'), 'utf8')
  assert.match(source, /slots\.inject\('plugins\.bundle\.config'/u)
  assert.match(source, /key: BUNDLE_ID/u)
  // The compact todo dock joins the same composer dock slot DSH's own TodoPanel
  // uses, and reads the EasyDev ledger instead of the host `todos` projection.
  assert.match(source, /slots\.inject\('conversation\.input\.dock'/u)
  assert.match(source, /id: 'easydev-todo-dock'/u)
  assert.match(source, /order: 10/u)
  // The sidebar Todo progress panel is removed: `index.tsx` must not mention the
  // old component or register the `easydev-todo` session panel section (a plain
  // `easydev-todo` substring check would be fooled by `easydev-todo-dock`).
  assert.ok(!source.includes('TodoProgressPanel'), 'the sidebar Todo panel component must stay removed')
  assert.ok(!source.includes("id: 'easydev-todo'"), 'the sidebar easydev-todo session panel must not be re-registered')
  assert.ok(source.includes("id: 'easydev-agy'"), 'index.tsx must keep the agy session panel registration')
  assert.ok(bundle.includes('conversation.input.dock'), 'generated bundle must carry the input dock registration')
  assert.ok(bundle.includes('easydev-todo-dock'), 'generated bundle must carry the dock card markup')
  // Sidebar-panel-only markers (source unavailable copy, progress bar, status
  // pills) must not survive in the generated bundle.
  for (const removed of ['任务进度源不可用', 'easydev-todo-progress', 'easydev-todo-pill']) {
    assert.ok(!bundle.includes(removed), `generated bundle must not carry the removed sidebar panel marker ${removed}`)
  }
  const dock = readFileSync(join(ROOT, 'client', 'TodoDock.tsx'), 'utf8')
  // The doc comments above name both host APIs to record the decision; only
  // real calls would defect, so the assertions stay on code-level patterns.
  assert.ok(!/useProjection\s*\(/u.test(dock), 'EasyDev must read its own ledger, not the host todos projection')
  assert.ok(!/['"]todo_write['"]/u.test(dock), 'EasyDev must not drive the host todo_write tool')
  // The dock owns the polling discipline inline now that it is the only surface.
  assert.match(dock, /POLL_INTERVAL_MS = 5000/u)
  assert.match(dock, /document\.hidden/u)
  assert.match(dock, /visibilitychange/u)
  assert.match(dock, /useTodoSnapshot\(rpc, sessionId\)/u)
  assert.match(bundle, /visibilitychange/u)
  assert.match(bundle, /createHostRpcClient\(ctx\)/u)
  assert.match(bundle, /isValidNumericText/u)
  assert.match(bundle, /listInvalidNumericDrafts\(numericDrafts, config\)/u)
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  const modelHelpers = readFileSync(join(ROOT, 'client', 'dsh-model-helpers.ts'), 'utf8')
  const statusBanners = readFileSync(join(ROOT, 'client', 'SettingsStatusBanners.tsx'), 'utf8')
  const roleMetaSource = readFileSync(join(ROOT, 'client', 'role-meta.ts'), 'utf8')
  for (const [name, text] of [['RoleModelSettings.tsx', settings], ['RoleCard.tsx', roleCard]]) {
    assert.ok(!text.includes('Number(e.target.value)'), `${name} must not write 0/NaN on clear`)
  }
  assert.match(settings, /normalizeProviderSwitch\(\{\s*nextProvider: String\(patch\.provider\),\s*roleConfig: current,\s*agyModels,\s*dshCatalog: dshCatalogForSwitch,?\s*\}\)/u)
  assert.ok(!settings.includes('patch.runner') && !roleCard.includes('rc.runner'), 'client must not read or write role.runner')
  // Role labels are shared by the settings page and the audit table, so they
  // live in client/role-meta.ts; the settings page must import them from there.
  assert.match(settings, /import \{ ROLE_META, type RoleMeta \} from '\.\/role-meta\.ts'/u)
  for (const [key, label] of [
    ['design', '设计'],
    ['designReview', '设计审查'],
    ['dev', '开发'],
    ['review', '开发审查'],
    ['standaloneReview', '专项审查'],
    ['scout', '侦察'],
    ['research', '调研'],
  ]) {
    assert.ok(
      roleMetaSource.includes(`key: '${key}', label: '${label}'`),
      `client/role-meta.ts must declare ${key} → ${label}`,
    )
    assert.ok(bundle.includes(label), `generated bundle must carry the ${label} role label`)
  }
  assert.ok(!settings.includes('Commands (Manual Refresh)'), 'the old session-panel settings chrome is gone')

  // DSH subagent model options mirror the official 子智能体 settings page:
  // Host catalog for display names + live subagentModelSelection authorization.
  assert.match(settings, /dshSelectionEnabled/u)
  assert.match(statusBanners, /dshSelectionEnabled/u)
  assert.match(settings, /dshCatalog/u)
  assert.match(roleCard, /<optgroup key=\{group\.provider\} label=\{group\.providerName\}>/u)
  assert.match(roleCard, /与父 Agent 相同（inherit，继承主代理）/u)
  assert.match(roleCard, /未授权/u)
  assert.match(modelHelpers, /export function dshReasoningOptions/u)
  assert.match(modelHelpers, /id\.toLowerCase\(\) !== 'off'/u)
  assert.match(roleCard, /effortForRouteOptions\(nextOptions, rc\.reasoningEffort\)/u)
  assert.match(roleCard, /const currentEffort = resolveDshEffort\(rc\.reasoningEffort\)/u)
  assert.ok(!settings.includes('DSH Provider') && !roleCard.includes('DSH Provider'), 'the free-text DSH Provider input is replaced by the official-style model select')
  assert.match(bundle, /dshSelectionEnabled/u)
  assert.match(bundle, /dshCatalog/u)
  assert.match(bundle, /与父 Agent 相同（inherit，继承主代理）/u)

  // Three core scenarios grouped as 设计 / 开发 / 专项审查; the circuit-breaker
  // budget section is gone and agy effort is pinned to inherit.
  assert.match(settings, /title: '设计', hint: '设计模型 \+ 对应的设计审查模型'/u)
  assert.match(settings, /title: '开发', hint: '开发模型 \+ 对应的开发审查模型'/u)
  assert.match(settings, /title: '专项审查'/u)
  assert.ok(!settings.includes('熔断预算'), 'budget section must be removed')
  assert.ok(!/config\?\.budgets|saved\.budgets|budgets\./u.test(settings), 'client must not read or write config.budgets')
  assert.ok(!settings.includes('modelTierConflict'), 'the tier conflict gate is gone with coupled agy model/effort')
  // `off` is retired (the Host migrates it to `high` before config/get).
  assert.ok(
    !settings.includes("rc.reasoningEffort === 'off'") && !roleCard.includes("rc.reasoningEffort === 'off'"),
    'the client must not special-case the retired off effort',
  )
  const dshEffortsLine = modelHelpers.split('\n').find(line => line.startsWith('export const DSH_EFFORTS ='))
  assert.ok(dshEffortsLine && !dshEffortsLine.includes("'off'"), 'DSH_EFFORTS must not offer off')
  assert.match(modelHelpers, /reasoningEffort: 'inherit'/u, 'agy switch helper must pin reasoningEffort to inherit')
  assert.ok(!/last[A-Za-z0-9_]*Ref/u.test(settings), 'dual runner memory refs must be removed')
  assert.ok(!bundle.includes('熔断预算'), 'generated bundle must not contain the budget section')
  assert.ok(bundle.includes('专项审查'), 'generated bundle must carry the standalone review profile')

  const stylesSource = readFileSync(join(ROOT, 'client', 'styles.ts'), 'utf8')
  for (const [name, text] of [['styles.ts', stylesSource], ['bundle.js', bundle]]) {
    assert.ok(text.includes('.easydev-table-wrap'), `${name} must keep .easydev-table-wrap for ModelRoutingSettings`)
    assert.ok(text.includes('.easydev-table {'), `${name} must keep .easydev-table for ModelRoutingSettings`)
  }
  assert.match(roleMetaSource, /export function roleLabel\(role: string\): string/u)
  assert.match(roleMetaSource, /key: 'standaloneReview', label: '专项审查'/u)
  assert.equal(numericRuleFor('budgets.design.maxToolCalls'), null)
  assert.equal(numericRuleFor('budgets.review.maxModelSteps'), null)
})

test('agy session panel lists runs with an always-on 5s poll and keeps the run fields reachable', () => {
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  const source = readFileSync(join(ROOT, 'client', 'index.tsx'), 'utf8')
  const panel = readFileSync(join(ROOT, 'client', 'AgyRunsPanel.tsx'), 'utf8')
  const types = readFileSync(join(ROOT, 'client', 'types.ts'), 'utf8')

  // The section mounts the panel keyed by session id, so a session switch drops
  // the previous snapshot, and it reads runs over the Host channel only.
  assert.match(source, /import \{ AgyRunsPanel \} from '\.\/AgyRunsPanel\.tsx'/u)
  assert.match(source, /key=\{`agy:\$\{sessionId \?\? 'none'\}`\}/u)
  assert.match(source, /<AgyRunsPanel key=\{`agy:\$\{sessionId \?\? 'none'\}`\} rpc=\{rpc\} sessionId=\{sessionId\} \/>/u)
  assert.match(source, /id: 'easydev-agy',\s*\n\s*order: 55,\s*\n\s*label: \(\) => 'Agy 智能体',/u)
  assert.match(source, /listAgyRuns: \(sessionId: string\) => invoke\('agy\/list', \{ sessionId \}\)/u)
  assert.match(source, /cancelAgyRun: \(sessionId: string, runId: string\) => invoke\('agy\/cancel', \{ sessionId, runId \}\)/u)

  // Types carry the row contract the Host returns.
  for (const field of [
    'listAgyRuns(sessionId: string): Promise<AgyRunsSnapshot>',
    'cancelAgyRun(sessionId: string, runId: string): Promise<any>',
    'export interface AgyRunningRow',
    'export interface AgyHistoryRow',
    'export interface AgyRunsSnapshot',
  ]) {
    assert.ok(types.includes(field), `client/types.ts must declare ${field}`)
  }

  for (const [name, text] of [['AgyRunsPanel.tsx', panel], ['bundle.js', bundle]]) {
    // Poll every 5 seconds while the panel is mounted and the page is visible
    // (esbuild may print the literal as `5e3` in the generated bundle). The
    // tick must NOT be gated on anything already running: a run can start from
    // an empty list, and nothing pushes new runs to the panel.
    assert.match(text, /POLL_INTERVAL_MS = (?:5000|5e3)/u)
    assert.match(text, /setInterval\(tick, POLL_INTERVAL_MS\)/u)
    assert.match(text, /if \(inFlightRef\.current\) return[\s\S]{0,40}refresh\(true\)/u)
    assert.ok(!text.includes('hasRunning'), `${name} must not gate the poll on an in-flight run`)
    // Hidden pages pause the tick and refresh right away when visible again.
    assert.ok(text.includes('visibilitychange'), `${name} must pause polling while the page is hidden`)
    assert.match(text, /document\.hidden/u)
    assert.match(text, /\}, \[refresh\]\)/u)
    // Expanded row fields and the states the contract asks for.
    for (const marker of [
      'effectModel',
      'deniedPermissionCount',
      'errorCode',
      'outputSummary',
      'easydev-agy-row',
      'easydev-agy-summary',
      'easydev-agy-output',
      '取消',
      '暂无 Agy 运行',
      '摘要已截断',
      '缺少会话 ID，无法读取 Agy 运行。',
      'Agy 运行源不可用（预设未加载或正在重载）。',
      '会话级 · 每 5 秒自动刷新（页面隐藏时暂停）',
    ]) {
      assert.ok(text.includes(marker), `${name} must carry ${marker}`)
    }
  }
  // Role names come from the shared metadata module, not a local ladder.
  assert.match(panel, /import \{ roleLabel \} from '\.\/role-meta\.ts'/u)
  assert.match(panel, /\{roleLabel\(row\.role\)\}/u)
  // Follow-up round lineage: summary pill for round > 1, detail line for all rounds.
  for (const [name, text] of [['AgyRunsPanel.tsx', panel], ['bundle.js', bundle]]) {
    assert.ok(text.includes('easydev-agy-round'), `${name} must carry the round pill style`)
    assert.ok(text.includes('续自'), `${name} must render which round a follow-up continues from`)
    assert.ok(text.includes('lastDeniedTarget'), `${name} must surface lastDeniedTarget`)
    assert.ok(text.includes('lastDeniedReason'), `${name} must surface lastDeniedReason`)
    assert.ok(text.includes('最近拒绝'), `${name} must render the 最近拒绝 detail row`)
    assert.ok(text.includes('autoRecovering'), `${name} must surface autoRecovering`)
    assert.ok(text.includes('自动纠偏中…'), `${name} must render the in-flight recovery badge`)
    assert.ok(text.includes('autoRecovered'), `${name} must surface autoRecovered`)
    assert.ok(text.includes('已自动纠偏 1 次'), `${name} must render the auto-recovery badge`)
  }
  assert.match(panel, /\{row\.round !== null && row\.round > 1 && \(/u)
  assert.match(panel, /<span className="easydev-agy-detail-label">轮次<\/span>/u)
  const agyTypes = readFileSync(join(ROOT, 'client', 'types.ts'), 'utf8')
  assert.match(agyTypes, /round\?: number/u)
  assert.match(agyTypes, /continuedFrom\?: string \| null/u)
  assert.match(agyTypes, /lastDeniedTarget\?: string \| null/u)
  assert.match(agyTypes, /lastDeniedReason\?: string \| null/u)
  assert.match(agyTypes, /autoRecovering\?: boolean/u)
  assert.match(agyTypes, /autoRecovered\?: boolean/u)
  // Status dot modifier and Chinese status text.
  assert.match(panel, /easydev-agy-status easydev-agy-status--\$\{statusKind\(row\.status\)\}/u)
  assert.match(panel, /running: '运行中'/u)
  assert.match(panel, /completed: '已完成'/u)
  assert.match(panel, /failed: '失败'/u)
  assert.match(panel, /canceled: '已取消'/u)
  assert.match(panel, /timed_out: '超时'/u)
  assert.match(panel, /aborted: '已中止'/u)
  // The cancel button sits inside <summary> and must not fold the row; it also
  // refreshes once right after the Host accepts the cancel.
  assert.match(panel, /e\.preventDefault\(\)\s*\n\s*e\.stopPropagation\(\)/u)
  assert.match(panel, /await rpc\.cancelAgyRun\(sessionId, runId\)/u)
  // Concurrent cancels are tracked per runId so one settled request cannot
  // re-enable another row that is still canceling.
  assert.match(panel, /const \[cancelingIds, setCancelingIds\] = useState<Set<string>>\(\(\) => new Set\(\)\)/u)
  assert.match(panel, /setCancelingIds\(prev => new Set\(prev\)\.add\(runId\)\)/u)
  assert.match(panel, /const next = new Set\(prev\)\s*\n\s*next\.delete\(runId\)/u)
  assert.match(panel, /disabled=\{cancelingIds\.has\(row\.runId\)\}/u)
  assert.match(panel, /cancelingIds\.has\(row\.runId\) \? '取消中\.\.\.' : '取消'/u)
  assert.equal(panel.includes('cancelingId === row.runId'), false)
  // Errors are announced and keep the last snapshot on screen.
  assert.match(panel, /role="alert" className="easydev-alert easydev-alert--error"/u)
  assert.match(panel, /\.toLocaleString\(\)/u)
})

test('settings page orders workflow budget → model routing → core scenarios → aux roles', () => {
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  // Only the `{config && (...)}` body is ordered; the loading skeleton above it
  // still owns the first 核心场景 heading.
  const body = settings.slice(settings.indexOf('{config && ('))
  const workflowIdx = body.indexOf('className="easydev-workflow"')
  const routingIdx = body.indexOf('data-scenario="modelRouting"')
  const coreIdx = body.indexOf('核心场景')
  const auxIdx = body.indexOf('辅助角色')
  const footnoteIdx = body.indexOf('className="easydev-footnote"')
  assert.ok(workflowIdx >= 0 && routingIdx >= 0 && coreIdx >= 0 && auxIdx >= 0 && footnoteIdx >= 0)
  assert.ok(workflowIdx < routingIdx, 'the workflow budget card must come before model routing')
  assert.ok(routingIdx < coreIdx, 'model routing must come before the core scenarios')
  assert.ok(coreIdx < auxIdx, 'core scenarios must come before the aux roles')
  assert.ok(auxIdx < footnoteIdx, 'the footnote stays last')
  // The 核心场景自动压缩阈值 table now sits below the 辅助角色 module: aux roles
  // and their table come first, then the core compaction table.
  const coreCompactionTitleIdx = body.indexOf('核心场景自动压缩阈值')
  const auxScopeIdx = body.indexOf('scope="aux"')
  const coreScopeIdx = body.indexOf('scope="core"')
  assert.ok(coreCompactionTitleIdx > auxIdx, 'the core compaction table heading must come after the aux roles')
  assert.ok(auxScopeIdx >= 0 && coreScopeIdx >= 0)
  assert.ok(auxScopeIdx < coreScopeIdx, 'the aux compaction table must come before the core compaction table')
  assert.ok(coreCompactionTitleIdx < coreScopeIdx, 'the core compaction heading precedes its own table')
})

test('hidden non-agy timeout drafts no longer lock Save', () => {
  const config = {
    roles: {
      design: { provider: 'agy', totalTimeoutSec: 1200 },
      designReview: { provider: 'agy', totalTimeoutSec: 1200 },
      standaloneReview: { provider: 'agy', totalTimeoutSec: 1200 },
      review: { provider: 'inherit', model: 'inherit' },
    },
  }
  const drafts = {
    'roles.design.totalTimeoutSec': '',
    'roles.designReview.totalTimeoutSec': '5',
    'roles.standaloneReview.totalTimeoutSec': 'abc',
    'roles.review.totalTimeoutSec': '',
  }
  assert.equal(isActiveNumericDraft('roles.review.totalTimeoutSec', config), false)
  assert.equal(isActiveNumericDraft('roles.design.totalTimeoutSec', config), true)
  assert.equal(isActiveNumericDraft('roles.designReview.totalTimeoutSec', config), true)
  assert.equal(isActiveNumericDraft('roles.standaloneReview.totalTimeoutSec', config), true)
  assert.deepEqual(
    listInvalidNumericDrafts(drafts, config),
    ['roles.design.totalTimeoutSec', 'roles.designReview.totalTimeoutSec', 'roles.standaloneReview.totalTimeoutSec'],
  )
  // Switching roles away from agy hides their timeout drafts.
  const switched = {
    roles: {
      ...config.roles,
      design: { provider: 'inherit', model: 'inherit' },
      designReview: { provider: 'openai', model: 'gpt-5' },
      standaloneReview: { provider: 'inherit', model: 'inherit' },
    },
  }
  assert.deepEqual(listInvalidNumericDrafts(drafts, switched), [])
  // Retired budget keys have no numeric rule at all.
  assert.equal(numericRuleFor('budgets.design.maxToolCalls'), null)
})

test('the per-field invalid flag and the Save gate share one predicate', () => {
  const config = {
    roles: {
      design: { provider: 'agy', totalTimeoutSec: 1200 },
      review: { provider: 'inherit', model: 'inherit' },
    },
  }
  const drafts = {
    'roles.design.totalTimeoutSec': '',
    'roles.review.totalTimeoutSec': '',
    'workflow.defaultDesignRounds': '0',
  }
  assert.equal(isInvalidNumericDraft(drafts, 'roles.design.totalTimeoutSec', config), true)
  // Hidden agy timeout draft: neither flagged nor blocking.
  assert.equal(isInvalidNumericDraft(drafts, 'roles.review.totalTimeoutSec', config), false)
  // In-range workflow rounds are valid; out-of-range is not.
  assert.equal(isInvalidNumericDraft(drafts, 'workflow.defaultDesignRounds', config), true)
  assert.equal(isInvalidNumericDraft({ 'workflow.defaultDesignRounds': '3' }, 'workflow.defaultDesignRounds', config), false)
  // A key with no draft, or no numeric rule at all, is never invalid.
  assert.equal(isInvalidNumericDraft({}, 'roles.design.totalTimeoutSec', config), false)
  assert.equal(isInvalidNumericDraft({ 'budgets.design.maxToolCalls': 'x' }, 'budgets.design.maxToolCalls', config), false)
  // The shard cap shares the 1..20 rule with the workflow rounds.
  assert.deepEqual(numericRuleFor('workflow.maxActiveShards'), { min: 1, max: 20 })
  assert.equal(isInvalidNumericDraft({ 'workflow.maxActiveShards': '0' }, 'workflow.maxActiveShards', config), true)
  assert.equal(isInvalidNumericDraft({ 'workflow.maxActiveShards': '21' }, 'workflow.maxActiveShards', config), true)
  assert.equal(isInvalidNumericDraft({ 'workflow.maxActiveShards': '8' }, 'workflow.maxActiveShards', config), false)
  assert.deepEqual(listInvalidNumericDrafts(drafts, config), [
    'roles.design.totalTimeoutSec',
    'workflow.defaultDesignRounds',
  ])
})

test('persona, base rules and easydev skill require an independent review before delivery', () => {
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(yaml, /`delegate_review` with stage: "dev" is REQUIRED before reporting completion/u)
  assert.match(yaml, /design work is reviewed with stage: "design"/u)
  assert.match(yaml, /pasted by the user or an external source are reference only and never replace `delegate_review`/u)
  assert.match(yaml, /`nextRequiredStep`/u)
  assert.match(yaml, /collect it with `wait_agent` until `terminal:true`/u)
  // The new bullets must keep the persona `prefix: |-` block indentation intact
  // and must not close the block early (`complete: true` stays after them).
  const lines = yaml.split('\n')
  const prefixStart = lines.findIndex(line => line.trimEnd() === '              prefix: |-')
  assert.ok(prefixStart >= 0, 'persona prefix block scalar must exist')
  const prefixEnd = lines.findIndex((line, index) => index > prefixStart && line.trim() === 'complete: true')
  assert.ok(prefixEnd > prefixStart, 'persona prefix block must stay closed by complete: true')
  for (const line of lines.slice(prefixStart + 1, prefixEnd)) {
    if (line.trim() === '') continue
    assert.match(line, /^ {16}/u, `persona prefix line must stay inside the 16-space block: ${line}`)
  }
  const triageBullet = lines.find(line => line.startsWith('                - Follow easydev triage'))
  assert.ok(triageBullet && triageBullet.includes('`delegate_review`'), 'the triage bullet must sit at top-level indent')
  assert.match(yaml, /for standalone reviews or 专项审查 requests pass stage: "standalone" \(or omit without specRef; stage is required with specRef\) to route to `standaloneReview`/u)
  const boundarySource = readFileSync(join(ROOT, 'plugin', 'lib', 'delegation-boundary.js'), 'utf8')
  assert.match(boundarySource, /"dev" \(开发审查, roles\.review\) ONLY for default pre-delivery code review of changes implemented in THIS session/u)
  assert.match(boundarySource, /"standalone" \(专项审查, roles\.standaloneReview; or omit without specRef\) for user-initiated standalone reviews OR whenever the user explicitly asks for 专项审查\/单独审查\/standaloneReview \(even for THIS session\\'s changes\)\. Required when specRef is set\./u)

  // The tool-agnostic floor rule lives in rules/base.md and reaches AGENTS.md
  // through `npm run compose-rules`.
  const base = readFileSync(join(ROOT, 'rules', 'base.md'), 'utf8')
  const composed = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8')
  const profile = readFileSync(join(ROOT, 'rules', 'profile-fullstack.md'), 'utf8')
  const floorRule = '改动前按需求难易与风险走正常分派/分流流程；跨模块、共享契约或高风险改动在交付前必须有独立审查，外部或用户转贴的复核、审计只作参考、不能替代独立审查。'
  assert.ok(base.includes(floorRule), 'rules/base.md must carry the review floor rule')
  assert.ok(!base.includes('护栏') && !base.includes('加强档'), 'rules/base.md must not use internal jargon (护栏 / 加强档)')
  assert.ok(!composed.includes('护栏') && !composed.includes('加强档'), 'rules/AGENTS.md must not use internal jargon (护栏 / 加强档)')
  assert.ok(base.includes('「自查（非独立）」'), 'rules/base.md must keep the self-check marking rule')
  const writeToolRule = '**写文件走专用文件工具**'
  assert.ok(base.includes(writeToolRule), 'rules/base.md must carry the write-tool discipline rule')
  assert.ok(composed.includes(writeToolRule), 'rules/AGENTS.md must carry the write-tool discipline rule')
  assert.ok(composed.includes(floorRule), 'rules/AGENTS.md must be regenerated with `npm run compose-rules`')
  assert.ok(profile.includes('因本次改动而失效的导入/变量随改动清理'))
  assert.ok(composed.includes('因本次改动而失效的导入/变量随改动清理'))
  assert.ok(base.includes('目标仓库有既有浏览器回归入口则必跑并附结果'))
  assert.ok(base.includes('调研查询仅用通用技术问题'))
  assert.equal(composed, composeRulesText(), 'rules/AGENTS.md must match the composed rules')
  for (const toolName of ['delegate_review', 'delegate_dev', 'delegate_design']) {
    assert.ok(!base.includes(toolName), `rules/base.md must stay tool-agnostic (found ${toolName})`)
  }

  const skill = readFileSync(join(ROOT, 'skills', 'easydev', 'SKILL.md'), 'utf8')
  assert.ok(
    skill.includes('外部或用户转贴的复核、审计边界见 `AGENTS.md` §1') &&
      skill.includes('不能替代独立审查 `delegate_review`'),
    'skills/easydev/SKILL.md must point to the global pasted-review rule and keep delegate_review mandatory',
  )
  assert.ok(skill.includes('仅要 `debug` 诊断时只读'), 'debug must be diagnostic-only when no repair is requested')
})

test('always-on persona and delegation tool schema byte budgets and single-source contracts', async () => {
  const { buildDelegationTools } = await import('../plugin/lib/delegation-boundary.js')
  const bytes = text => Buffer.byteLength(text, 'utf8')

  // Decode the persona `prefix: |-` block the same way the Host loads it.
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const lines = yaml.split('\n')
  const prefixStart = lines.findIndex(line => line.trimEnd() === '              prefix: |-')
  const prefixEnd = lines.findIndex((line, index) => index > prefixStart && line.trim() === 'complete: true')
  assert.ok(prefixStart >= 0 && prefixEnd > prefixStart, 'persona prefix block must stay closed by complete: true')
  const persona = lines
    .slice(prefixStart + 1, prefixEnd)
    .map(line => (line.trim() === '' ? '' : line.slice(16)))
    .join('\n')

  // Budget + anchors: the always-on persona keeps hard constraints and tool
  // bridges only, and must not re-absorb tool-schema payload detail.
  assert.ok(bytes(persona) <= 3000, `decoded persona must stay <= 3000 B, got ${bytes(persona)}`)
  for (const anchor of [
    /delegated subagent/,
    /`\[easydev_recovery\]`/,
    /`emptyReply=`/,
    /`hostError=`/,
    /`workflow\.maxActiveShards` is an upper bound/,
    /fan out by disjoint `writeSet` waves \(never by doc stage order\)/,
    /`W>=2` parallel `dev` shards/,
    /BEFORE calling `wait_agent`/,
    /`delegate_review` with stage: "dev" is REQUIRED before reporting completion/,
    /blockedQuestions/,
    /NOT converged/,
  ]) {
    assert.match(persona, anchor, `persona must keep the anchor ${anchor}`)
  }
  for (const restated of ['{ timedOut }', 'agyResults', 'easydev_get_config', 'PI_AI_ERROR', 'easydev_decision']) {
    assert.equal(persona.includes(restated), false, `persona must not restate ${restated}`)
  }

  const delegation = {
    dispatchRole: async () => ({}),
    handleGetConfig: () => ({}),
    handleGitRead: async () => ({}),
    handleMeasure: async () => ({}),
    handleTodo: async () => ({}),
  }
  const tools = buildDelegationTools(delegation)
  const sizeOf = tool => bytes(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  const sizes = new Map(tools.map(tool => [tool.name, sizeOf(tool)]))
  const subagentOnlyTools = new Set(['easydev_git_read', 'easydev_measure'])
  const sevenToolBytes = [...sizes].filter(([name]) => !subagentOnlyTools.has(name)).reduce((sum, [, size]) => sum + size, 0)
  const allToolBytes = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  assert.ok(sevenToolBytes <= 7400, `main-session 7 tool schemas must stay <= 7400 B, got ${sevenToolBytes}`)
  assert.ok(allToolBytes <= 10200, `all 9 tool schemas must stay <= 10200 B, got ${allToolBytes}`)
  assert.ok(sizes.get('easydev_measure') <= 900, `easydev_measure schema must stay <= 900 B, got ${sizes.get('easydev_measure')}`)
  assert.ok(sizes.get('easydev_todo') <= 2500, `easydev_todo schema must stay <= 2500 B, got ${sizes.get('easydev_todo')}`)
  for (const tool of tools.filter(item => item.name.startsWith('delegate_'))) {
    const todoIdBytes = bytes(tool.parameters.properties.todoId.description)
    assert.ok(todoIdBytes <= 80, `${tool.name}.todoId.description must stay <= 80 B, got ${todoIdBytes}`)
  }

  // writeSet single source: the full contract lives on delegate_dev.writeSet,
  // the three easydev_todo copies only point at it.
  const writeSet = tools.find(tool => tool.name === 'delegate_dev').parameters.properties.writeSet.description
  assert.match(writeSet, /1\.\.64/u)
  assert.match(writeSet, /subtree/u)
  assert.match(writeSet, /bash/u)
  assert.match(writeSet, /skills\/easydev\/references\/roles\.md/u)
  const todo = tools.find(tool => tool.name === 'easydev_todo')
  const todoProps = todo.parameters.properties
  for (const [label, description] of [
    ['items[].writeSet', todoProps.items.items.properties.writeSet.description],
    ['updates[].writeSet', todoProps.updates.items.properties.writeSet.description],
    ['writeSet', todoProps.writeSet.description],
  ]) {
    assert.ok(description.includes('delegate_dev.writeSet'), `${label} must point at delegate_dev.writeSet`)
  }
  assert.match(todo.description, /done only after verification or review passes/u)
  assert.match(todo.description, /batch-update .* via op:"update" before reporting completion/u)
})

test('todo hard constraints: tool schema todoId/dependsOn anchors, untouched persona budget, and todo-manager exports', async () => {
  const bytes = text => Buffer.byteLength(text, 'utf8')
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const lines = yaml.split('\n')
  const prefixStart = lines.findIndex(line => line.trimEnd() === '              prefix: |-')
  const prefixEnd = lines.findIndex((line, index) => index > prefixStart && line.trim() === 'complete: true')
  assert.ok(prefixStart >= 0 && prefixEnd > prefixStart, 'persona prefix block must stay closed by complete: true')
  const persona = lines
    .slice(prefixStart + 1, prefixEnd)
    .map(line => (line.trim() === '' ? '' : line.slice(16)))
    .join('\n')
  assert.ok(bytes(persona) <= 2993, `persona must stay <= 2993 B (measured 2937 B, no todo bullet appended), got ${bytes(persona)}`)
  assert.equal(persona.includes('1 item = 1 settleable unit'), false, 'persona must not absorb the todo bullet')

  const { buildDelegationTools } = await import('../plugin/lib/delegation-boundary.js')
  const tools = buildDelegationTools({
    dispatchRole: async () => ({}),
    handleGetConfig: () => ({}),
    handleGitRead: async () => ({}),
    handleTodo: async () => ({}),
  })
  const byName = name => tools.find(tool => tool.name === name)
  const originalDescription = 'Optional easydev_todo item id (e.g. "t1") to link this run.'
  for (const name of ['delegate_scout', 'delegate_design', 'delegate_research']) {
    assert.equal(byName(name).parameters.properties.todoId.description, originalDescription, `${name}.todoId.description must stay unchanged`)
  }
  const devTodoId = byName('delegate_dev').parameters.properties.todoId.description
  const reviewTodoId = byName('delegate_review').parameters.properties.todoId.description
  assert.equal(devTodoId, 'easydev_todo id (e.g. "t1"); required when open todos exist.')
  assert.equal(reviewTodoId, 'easydev_todo id; stage:"dev" requires todoId (open) & dependsOn.')
  assert.ok(bytes(devTodoId) <= 60, `delegate_dev.todoId.description must stay <= 60 B, got ${bytes(devTodoId)}`)
  assert.ok(bytes(reviewTodoId) <= 64, `delegate_review.todoId.description must stay <= 64 B, got ${bytes(reviewTodoId)}`)

  const todoDescription = byName('easydev_todo').description
  assert.ok(todoDescription.includes('1 item = 1 settleable unit'), 'easydev_todo.description must pin the 1 item = 1 settleable unit rule')
  assert.match(todoDescription, /stage:"dev" review MUST set dependsOn/u)
  assert.match(todoDescription, /dev & stage:"dev" review require todoId when open/u)
  assert.match(todoDescription, /done only after verification or review passes/u)
  assert.match(todoDescription, /batch-update .* via op:"update" before reporting completion/u)
  assert.ok(bytes(todoDescription) <= 289, `easydev_todo.description must stay <= 289 B (net reduction), got ${bytes(todoDescription)}`)

  const todoManagerSource = readFileSync(join(ROOT, 'plugin', 'lib', 'todo-manager.js'), 'utf8')
  for (const token of ['unlinkedInProgress', 'TODO_ID_REQUIRED', 'REVIEW_DEPENDS_ON_REQUIRED', 'TODO_ITEM_NOT_FOUND']) {
    assert.ok(todoManagerSource.includes(token), `todo-manager.js must contain ${token}`)
  }
  const { TODO_ID_REQUIRED_ROLES } = await import('../plugin/lib/todo-manager.js')
  assert.ok(TODO_ID_REQUIRED_ROLES instanceof Set, 'TODO_ID_REQUIRED_ROLES must be exported as a Set')
  assert.equal(Object.isFrozen(TODO_ID_REQUIRED_ROLES), true, 'TODO_ID_REQUIRED_ROLES must be frozen')
  assert.deepEqual([...TODO_ID_REQUIRED_ROLES].sort(), ['dev', 'review'])
})

test('pending-decision closure across persona, skill, roles and dock', () => {
  const skill = readFileSync(join(ROOT, 'skills', 'easydev', 'SKILL.md'), 'utf8')
  assert.ok(skill.includes('终态带 `blockedQuestions`'), 'SKILL.md must mark blockedQuestions terminal results as unconverged')
  assert.ok(skill.includes('references/roles.md#待决策闭环'), 'SKILL.md must link to the roles.md pending-decision closure section')

  const rolesDoc = readFileSync(join(ROOT, 'skills', 'easydev', 'references', 'roles.md'), 'utf8')
  assert.ok(rolesDoc.includes('## 待决策闭环'), 'roles.md must document the pending-decision closure section')
  assert.ok(rolesDoc.includes('未裁决即未收敛'), 'roles.md must keep the single-source convergence rule')
  assert.ok(rolesDoc.includes('[easydev_decision]'), 'roles.md must name the runtime decision notice marker')

  const dock = readFileSync(join(ROOT, 'client', 'TodoDock.tsx'), 'utf8')
  assert.ok(dock.includes("needs_decision: '待决策'"), 'TodoDock must label needs_decision as 待决策')
  assert.ok(dock.includes("return 'decision'"), 'TodoDock must map needs_decision to the decision dock marker')

  const styles = readFileSync(join(ROOT, 'client', 'styles.ts'), 'utf8')
  assert.ok(styles.includes('.easydev-todo-dock-dot--decision'), 'styles.ts must style the decision dock dot')

  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  assert.ok(bundle.includes('待决策'), 'bundle.js must stay in sync with the 待决策 label')
  assert.ok(bundle.includes('easydev-todo-dock-dot--decision'), 'bundle.js must stay in sync with the decision dock dot class')

  const unifiedControl = readFileSync(join(ROOT, 'plugin', 'lib', 'unified-control.js'), 'utf8')
  assert.ok(unifiedControl.includes('[easydev_decision]'), 'unified-control.js must emit the [easydev_decision] notice')
  assert.ok(unifiedControl.includes('decisionNotice'), 'unified-control.js must expose decisionNotice in the model-facing payload')

  const todoManager = readFileSync(join(ROOT, 'plugin', 'lib', 'todo-manager.js'), 'utf8')
  for (const token of ['needs_decision', 'unresolvedDecisionCount', 'blockedQuestionCount']) {
    assert.ok(todoManager.includes(token), `todo-manager.js must project ${token}`)
  }
})

test('question-first response order and action gate across composed rules, persona, skill and triage', () => {
  // Structural contract only: pin where each rule lives and the invariants it
  // must keep. Deliberately NO prose-wording substrings (no three-state intent
  // taxonomy, no "未获明确改动指令" style phrases, no section-ordering lock):
  // prompt-following quality is not backed by static unit tests, and locking
  // Chinese sentences makes legitimate rewording fail while proving nothing.
  const bytes = text => Buffer.byteLength(text, 'utf8')
  const base = readFileSync(join(ROOT, 'rules', 'base.md'), 'utf8')
  const composed = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8')
  for (const anchor of ['**问句先答**', '禁止零正文直接调工具', '在途任务等待期间收到提问']) {
    assert.ok(base.includes(anchor), `rules/base.md must carry the response-order invariant (${anchor})`)
    assert.ok(composed.includes(anchor), `rules/AGENTS.md must be regenerated with the response-order invariant (${anchor})`)
  }
  // The global floor rule stays tool-agnostic; tool-level wording belongs to
  // the always-on persona and the easydev skill references instead.
  for (const toolName of ['wait_agent', 'delegate_review', 'delegate_dev', 'delegate_research', 'delegate_scout', 'easydev_todo']) {
    assert.ok(!base.includes(toolName), `rules/base.md must stay tool-agnostic (found ${toolName})`)
  }

  // Always-on persona: the mid-flight question exception must sit on the same
  // bullet as the `wait_agent` collection instruction, and stay within budget.
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const lines = yaml.split('\n')
  const prefixStart = lines.findIndex(line => line.trimEnd() === '              prefix: |-')
  const prefixEnd = lines.findIndex((line, index) => index > prefixStart && line.trim() === 'complete: true')
  assert.ok(prefixStart >= 0 && prefixEnd > prefixStart, 'persona prefix block must stay closed by complete: true')
  const persona = lines
    .slice(prefixStart + 1, prefixEnd)
    .map(line => (line.trim() === '' ? '' : line.slice(16)))
    .join('\n')
  assert.ok(bytes(persona) <= 3000, `decoded persona must stay <= 3000 B, got ${bytes(persona)}`)
  const waitBullet = persona.split('\n').find(line => line.includes('collect it with `wait_agent` until `terminal:true`'))
  assert.ok(waitBullet, 'persona must keep the wait_agent collection instruction')
  assert.ok(
    waitBullet.includes('Answer any mid-flight user question in text before resuming `wait_agent`.'),
    'persona must answer a mid-flight user question in text before resuming wait_agent, on the same bullet',
  )

  // Skill entry stays a single dedup pointer; triage.md is the single source
  // and must state both orthogonal rules (response order + action authorization)
  // plus the read-only research/scout channels allowed when answering only.
  const skill = readFileSync(join(ROOT, 'skills', 'easydev', 'SKILL.md'), 'utf8')
  assert.ok(skill.includes('[意图判定](references/triage.md#意图判定)'), 'SKILL.md must link the triage intent section')
  const triage = readFileSync(join(ROOT, 'skills', 'easydev', 'references', 'triage.md'), 'utf8')
  assert.ok(triage.includes('## 意图判定'), 'triage.md must document the intent section')
  const sectionStart = triage.indexOf('## 意图判定')
  const nextHeading = triage.indexOf('\n## ', sectionStart + 1)
  const intentSection = triage.slice(sectionStart, nextHeading === -1 ? undefined : nextHeading)
  for (const rule of ['回应顺序', '行动授权']) {
    assert.ok(intentSection.includes(rule), `intent section must state the ${rule} rule`)
  }
  for (const readOnlyChannel of ['delegate_scout', 'delegate_research']) {
    assert.ok(
      intentSection.includes(readOnlyChannel),
      `intent section must keep the read-only ${readOnlyChannel} channel available when answering only`,
    )
  }
})

test('persona, rules, easydev references and allowlists enforce research-before-design and web tool containment', async () => {
  const { ROLE_TOOL_ALLOWLISTS } = await import('../plugin/role-delegation.js')
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(yaml, /Research-before-design & proactive web lookup/u)
  assert.match(yaml, /proactively dispatch `delegate_research` first \(do not wait for 3 failed fix attempts\)/u)
  assert.match(yaml, /before re-fixing a defect/u)

  // Main session policy allowlist must keep web tools off the main agent.
  const allowStart = yaml.indexOf('              allow:\n')
  assert.ok(allowStart >= 0, 'tool-policy allowlist must exist in cordis.patch.yml')
  const allowBlock = yaml.slice(allowStart, yaml.indexOf('\n\n', allowStart))
  assert.doesNotMatch(allowBlock, /^\s*-\s*web_(?:search|fetch)\s*$/mu, 'main session allowlist must not expose web tools')

  // T6 web tool matrix: scout and the main session stay local-only; design and
  // research hold web_search + web_fetch; dev and the review roles hold
  // web_search only.
  const webExpectation = {
    scout: [],
    design: ['web_search', 'web_fetch'],
    dev: ['web_search'],
    review: ['web_search'],
    designReview: ['web_search'],
    standaloneReview: ['web_search'],
    research: ['web_search', 'web_fetch'],
  }
  for (const [role, tools] of Object.entries(ROLE_TOOL_ALLOWLISTS)) {
    const expected = webExpectation[role]
    assert.ok(Array.isArray(expected), `allowlist matrix must cover role ${role}`)
    assert.equal(tools.includes('web_search'), expected.includes('web_search'), `role ${role} web_search mismatch`)
    assert.equal(tools.includes('web_fetch'), expected.includes('web_fetch'), `role ${role} web_fetch mismatch`)
    if (role === 'research') {
      assert.ok(!tools.includes('write') && !tools.includes('edit') && !tools.includes('bash'), 'research role must stay read-only')
      assert.equal(tools.includes('skill'), false, 'research role must not expose skill')
    }
    if (role === 'review' || role === 'designReview' || role === 'standaloneReview') {
      assert.equal(tools.includes('skill'), false, `${role} must not expose skill`)
      for (const forbidden of ['bash', 'write', 'edit']) {
        assert.equal(tools.includes(forbidden), false, `${role} must stay read-only (${forbidden})`)
      }
    }
    if (role === 'dev' || role === 'design') {
      assert.equal(tools.includes('skill'), true, `${role} retains skill`)
    }
  }

  // Base rules stay tool-agnostic and propagate into rules/AGENTS.md.
  const base = readFileSync(join(ROOT, 'rules', 'base.md'), 'utf8')
  const composed = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8')
  assert.ok(base.includes('主动先委派只读联网调研查一手依据，不必等到连续修复 3 次失败才触发'))
  assert.ok(composed.includes('主动先委派只读联网调研查一手依据，不必等到连续修复 3 次失败才触发'))
  assert.ok(base.includes('**先查成熟方案**') && composed.includes('**先查成熟方案**'))
  assert.ok(base.includes('开发子代理遇 ② 回报主代理'))
  assert.ok(!base.includes('delegate_research'), 'rules/base.md must stay tool-agnostic')

  const designRef = readFileSync(join(ROOT, 'skills', 'easydev', 'references', 'design.md'), 'utf8')
  assert.ok(designRef.includes('## 设计前外部调研（先查再设计）'))
  assert.ok(designRef.includes('delegate_research'))

  const debugRef = readFileSync(join(ROOT, 'skills', 'easydev', 'references', 'debug.md'), 'utf8')
  assert.ok(debugRef.includes('仅诊断时只读') && debugRef.includes('外部事实核验按 `AGENTS.md` §1'))
  assert.ok(debugRef.includes('先查成熟方案'))
  assert.ok(debugRef.includes('delegate_research'))
})

test('client service lookups and role labels are single-sourced helpers', () => {
  const index = readFileSync(join(ROOT, 'client', 'index.tsx'), 'utf8')
  const ctxHelper = readFileSync(join(ROOT, 'client', 'ctx-helper.ts'), 'utf8')
  const roleMetaSource = readFileSync(join(ROOT, 'client', 'role-meta.ts'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')

  // One context-shape probe, three call sites.
  assert.match(ctxHelper, /export function getClientService\(ctx: any, name: string\): any/u)
  assert.match(ctxHelper, /typeof ctx\?\.get === 'function' \? ctx\.get\(name\) : ctx\?\.\[name\]/u)
  assert.match(index, /import \{ getClientService \} from '\.\/ctx-helper\.ts'/u)
  assert.equal(
    index.split('typeof ctx?.get').length - 1,
    0,
    'client/index.tsx must not re-inline the context-shape probe',
  )
  for (const service of ['connection', 'slots']) {
    assert.ok(index.includes(`getClientService(ctx, '${service}')`), `index.tsx must resolve ${service} via getClientService`)
  }
  assert.match(bundle, /getClientService/u)

  // 7 roles, one table.
  for (const key of ['design', 'designReview', 'dev', 'review', 'standaloneReview', 'scout', 'research']) {
    assert.ok(roleMetaSource.includes(`key: '${key}'`), `role-meta.ts must declare ${key}`)
  }
})

test('easydev full.md documents spec-out-of-form freeze gate and evidence/doc calibration rules', () => {
  const full = readFileSync(join(ROOT, 'skills', 'easydev', 'references', 'full.md'), 'utf8')
  for (const phrase of [
    '规格外形态冻结闸',
    'out-of-spec',
    '退回规格简单实现',
    '同一函数连续 2 轮',
    '改前失败用例名/报错摘要 → 改后通过',
    '仅事后补测',
    'git diff --stat',
    '最后一次文档编辑之后新增的行为/规则变化',
  ]) {
    assert.ok(full.includes(phrase), `full.md must include "${phrase}"`)
  }
})

test('review prompting tells the reviewer to mark specScope so out-of-spec findings are machine-visible', () => {
  const reviewPrompt = readFileSync(join(ROOT, 'plugin', 'lib', 'prompts', 'review-prompt.md'), 'utf8')
  const roleReview = readFileSync(join(ROOT, 'skills', 'easydev', 'references', 'review-bar.md'), 'utf8')
  for (const phrase of ['specScope', 'out-of-spec', 'in-spec']) {
    assert.ok(reviewPrompt.includes(phrase), `review-prompt.md must mention ${phrase}`)
    assert.ok(roleReview.includes(phrase), `review-bar.md must mention ${phrase}`)
  }
  assert.ok(roleReview.includes('不要求扩写实现分支'), 'review-bar.md must keep the no-widening rule')
})

test('client model helpers are unit-tested directly', async () => {
  const helpers = await import('../client/dsh-model-helpers.ts')
  assert.deepEqual(helpers.decodeDshRoute(helpers.encodeDshRoute('prov', 'm"odel')), { provider: 'prov', model: 'm"odel' })
  assert.equal(helpers.decodeDshRoute('inherit')?.provider, 'inherit')
  assert.equal(helpers.decodeDshRoute('not-json'), null)
  const { authorizedKeys, groups } = helpers.buildDshModelGroups(
    [{ provider: 'p', model: 'm1', reasoningEfforts: [{ id: 'high' }, { id: 'off' }] }],
    [{ provider: '', model: 'no-prov' }, { provider: 'p', model: 'm1' }],
  )
  assert.equal(authorizedKeys.size, 2)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].models.length, 1)

  // P1-5: equivalent numeric drafts ("1200"/"01200") are cleaned up without
  // leaving phantom unsaved changes, while invalid or differing drafts stay.
  const numericCfg = {
    roles: { design: { provider: 'agy', model: 'gemini-pro-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 } },
    workflow: { defaultDesignRounds: 2, defaultReviewRounds: 2, maxActiveShards: 6 },
  }
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'roles.design.totalTimeoutSec': '01200' }, numericCfg), {})
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'workflow.defaultDesignRounds': '2' }, numericCfg), {})
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'workflow.maxActiveShards': '6' }, numericCfg), {})
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'workflow.maxActiveShards': '8' }, numericCfg),
    { 'workflow.maxActiveShards': '8' },
  )
  assert.deepEqual(
    helpers.filterEquivalentDrafts({
      'roles.design.totalTimeoutSec': '',
      'workflow.defaultDesignRounds': '3',
    }, numericCfg),
    { 'roles.design.totalTimeoutSec': '', 'workflow.defaultDesignRounds': '3' },
  )
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'roles.design.totalTimeoutSec': '1200' }, numericCfg), {})

  // normalizeProviderSwitch: pure function, schema-exact in both directions.
  assert.equal(helpers.collectRunnerMemory, undefined, 'collectRunnerMemory must be removed')
  const fromDsh = { provider: 'openai', model: 'inherit', reasoningEffort: 'high' }
  const toAgy = helpers.normalizeProviderSwitch({ nextProvider: 'agy', roleConfig: fromDsh, agyModels: ['gemini-x-high'] })
  assert.deepEqual(toAgy, { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  // Catalog-matching slug and existing timeout are kept when switching to agy.
  assert.deepEqual(
    helpers.normalizeProviderSwitch({
      nextProvider: 'agy',
      roleConfig: { provider: 'p', model: 'gemini-x-high', totalTimeoutSec: 1800 },
      agyModels: ['gemini-x-high'],
    }),
    { provider: 'agy', model: 'gemini-x-high', reasoningEffort: 'inherit', totalTimeoutSec: 1800 },
  )
  // Leaving agy drops totalTimeoutSec as an own key (not undefined) and maps '' -> 'inherit'.
  const agyTerminal = { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1800 }
  const leftAgy = helpers.normalizeProviderSwitch({ nextProvider: 'inherit', roleConfig: agyTerminal })
  assert.deepEqual(leftAgy, { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' })
  assert.equal(Object.hasOwn(leftAgy, 'totalTimeoutSec'), false)
  assert.equal(Object.hasOwn(helpers.normalizeProviderSwitch({ nextProvider: 'p', roleConfig: agyTerminal }), 'totalTimeoutSec'), false)
  // Already in terminal provider state: idempotent and non-mutating.
  assert.deepEqual(helpers.normalizeProviderSwitch({ nextProvider: 'agy', roleConfig: agyTerminal, agyModels: ['gemini-x-high'] }), agyTerminal)
  assert.deepEqual(helpers.normalizeProviderSwitch({ nextProvider: 'inherit', roleConfig: leftAgy }), leftAgy)
  assert.deepEqual(agyTerminal, { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1800 })
  assert.deepEqual(fromDsh, { provider: 'openai', model: 'inherit', reasoningEffort: 'high' })

  // Cross-provider switching never carries a stale model across providers.
  const magpieCatalog = [
    { provider: 'magpie', model: 'deepseek-v4' },
    { provider: 'magpie', model: 'deepseek-r1' },
    { provider: 'other', model: 'other-model' },
  ]
  // 1. DSH -> agy: stale DSH model not in agyModels falls back to agy default ''.
  const magpieRole = { provider: 'magpie', model: 'deepseek-v4', reasoningEffort: 'high' }
  const magpieToAgy = helpers.normalizeProviderSwitch({
    nextProvider: 'agy',
    roleConfig: magpieRole,
    agyModels: ['gemini-2.5-pro-high'],
    dshCatalog: magpieCatalog,
  })
  assert.deepEqual(magpieToAgy, { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 })
  assert.ok(Object.hasOwn(magpieToAgy, 'totalTimeoutSec'))
  // 2. agy -> concrete DSH provider: stale agy slug replaced by first model of that provider.
  const staleAgyRole = { provider: 'agy', model: 'gemini-4-neon-high', reasoningEffort: 'inherit', totalTimeoutSec: 1500 }
  const agyToMagpie = helpers.normalizeProviderSwitch({
    nextProvider: 'magpie',
    roleConfig: staleAgyRole,
    agyModels: ['gemini-4-neon-high'],
    dshCatalog: magpieCatalog,
  })
  assert.deepEqual(agyToMagpie, { provider: 'magpie', model: 'deepseek-v4', reasoningEffort: 'inherit' })
  assert.equal(Object.hasOwn(agyToMagpie, 'totalTimeoutSec'), false)
  // Existing DSH model already belonging to the target provider is preserved.
  assert.equal(
    helpers.normalizeProviderSwitch({
      nextProvider: 'magpie',
      roleConfig: { provider: 'other', model: 'deepseek-r1', reasoningEffort: 'low' },
      dshCatalog: magpieCatalog,
    }).model,
    'deepseek-r1',
  )
  // 3. inherit -> concrete DSH provider: model leaves 'inherit' for first catalog model;
  //    empty/missing catalog for that provider fails safe to 'inherit'.
  const inheritRole = { provider: 'inherit', model: 'inherit', reasoningEffort: 'medium' }
  const inheritToMagpie = helpers.normalizeProviderSwitch({
    nextProvider: 'magpie',
    roleConfig: inheritRole,
    dshCatalog: magpieCatalog,
  })
  assert.deepEqual(inheritToMagpie, { provider: 'magpie', model: 'deepseek-v4', reasoningEffort: 'medium' })
  assert.notEqual(inheritToMagpie.model, 'inherit')
  assert.deepEqual(
    helpers.normalizeProviderSwitch({ nextProvider: 'magpie', roleConfig: inheritRole, dshCatalog: [] }),
    { provider: 'magpie', model: 'inherit', reasoningEffort: 'medium' },
  )
  assert.equal(helpers.normalizeProviderSwitch({ nextProvider: 'magpie', roleConfig: inheritRole }).model, 'inherit')
  // 4. DSH -> agy where old model hits agyModels keeps the original slug.
  assert.deepEqual(
    helpers.normalizeProviderSwitch({
      nextProvider: 'agy',
      roleConfig: { provider: 'magpie', model: 'gemini-2.5-pro-high', reasoningEffort: 'high' },
      agyModels: ['gemini-2.5-pro-high'],
    }),
    { provider: 'agy', model: 'gemini-2.5-pro-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 },
  )
  // 5. Idempotency: applying the same provider switch again yields the same object.
  assert.deepEqual(
    helpers.normalizeProviderSwitch({ nextProvider: 'agy', roleConfig: magpieToAgy, agyModels: ['gemini-2.5-pro-high'] }),
    magpieToAgy,
  )
  assert.deepEqual(
    helpers.normalizeProviderSwitch({ nextProvider: 'magpie', roleConfig: agyToMagpie, dshCatalog: magpieCatalog }),
    agyToMagpie,
  )
  assert.deepEqual(
    helpers.normalizeProviderSwitch({ nextProvider: 'magpie', roleConfig: inheritToMagpie, dshCatalog: magpieCatalog }),
    inheritToMagpie,
  )
  // 6. Inputs are never mutated (even when frozen).
  const frozenRole = Object.freeze({ provider: 'agy', model: 'gemini-4-neon-high', reasoningEffort: 'inherit', totalTimeoutSec: 900 })
  const frozenCatalog = Object.freeze(magpieCatalog.map(entry => Object.freeze(entry)))
  helpers.normalizeProviderSwitch({ nextProvider: 'magpie', roleConfig: frozenRole, dshCatalog: frozenCatalog })
  assert.deepEqual(staleAgyRole, { provider: 'agy', model: 'gemini-4-neon-high', reasoningEffort: 'inherit', totalTimeoutSec: 1500 })
  assert.deepEqual(magpieRole, { provider: 'magpie', model: 'deepseek-v4', reasoningEffort: 'high' })
  assert.deepEqual(inheritRole, { provider: 'inherit', model: 'inherit', reasoningEffort: 'medium' })

  assert.equal(helpers.resolveDshEffort(''), 'high')
  assert.equal(helpers.resolveDshEffort(null), 'high')
  assert.equal(helpers.resolveDshEffort('medium'), 'medium')
  assert.equal(helpers.effortForRouteOptions(['inherit', 'low', 'medium'], ''), 'inherit')
  assert.equal(helpers.effortForRouteOptions(['inherit', 'low', 'high'], 'medium'), 'high')
  assert.equal(helpers.effortForRouteOptions(['inherit', 'low', 'high'], 'low'), 'low')

  // Source contracts: loadConfig no longer hydrates runner memory and numeric draft edits clear stale banners.
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const loadSlice = settings.slice(settings.indexOf('const loadConfig ='), settings.indexOf('const loadModels ='))
  assert.ok(!loadSlice.includes('Memory') && !loadSlice.includes('Ref.current ='))
  const draftFnSlice = settings.slice(settings.indexOf('const updateNumericDraft ='), settings.indexOf('const handleSave ='))
  assert.match(draftFnSlice, /setError\(null\)/u)
})

test('workflow.maxActiveShards is rendered and bound on the settings page', () => {
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  assert.match(settings, /aria-invalid=\{numericInvalid\('workflow\.maxActiveShards'\)\}/u)
  assert.match(settings, /numericDrafts\['workflow\.maxActiveShards'\] \?\? String\(workflow\.maxActiveShards \?\? 6\)/u)
  assert.match(settings, /updateNumericDraft\('workflow\.maxActiveShards', e\.target\.value, value => updateWorkflowField\('maxActiveShards', value\)\)/u)
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  assert.ok(bundle.includes('workflow.maxActiveShards'), 'the built bundle must carry the new numeric field')
  assert.ok(bundle.includes('单会话并发分片上限'), 'the built bundle must render the shard-cap label')
})

test('RoleCard gates unauthorized-model warning on modelsReady', () => {
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  assert.match(roleCard, /!isDshInherit && modelsReady && !dshCurrentRouteAuthorized/u)
})

test('RoleCard lists the agyCatalog in a select and falls back to free text when empty', () => {
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const banners = readFileSync(join(ROOT, 'client', 'SettingsStatusBanners.tsx'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  assert.match(settings, /models\?\.agyCatalog/u)
  assert.match(settings, /models\?\.agyStatus/u)
  assert.ok(!settings.includes('agyCli') && !banners.includes('agyCli'))
  assert.match(banners, /agyStatus/u)
  assert.match(roleCard, /value="inherit">继承父会话<\/option>/u)
  assert.match(roleCard, /value="agy">Antigravity \(agy\)<\/option>/u)
  assert.ok(!roleCard.includes('aria-pressed'), 'runner segmented toggle must be gone')
  // A datalist filters options by the current value in Chromium, hiding the catalog.
  assert.equal(roleCard.includes('<datalist'), false, 'the agy model field must not use a value-filtered datalist')
  assert.equal(bundle.includes('<datalist'), false, 'the built bundle must not ship a datalist for the agy model field')
  assert.match(roleCard, /<option value="">留空使用 agy 默认模型<\/option>/u)
  // A configured value outside the catalog keeps its own option instead of
  // silently rendering the first entry (the pre-select datalist-era bug).
  assert.match(roleCard, /rc\.model && !agyModels\.includes\(rc\.model\)[\s\S]*?不在当前模型目录/u)
  assert.match(roleCard, /agyModels\.length > 0 \? \([\s\S]*?<select[\s\S]*?\) : \([\s\S]*?<input/u)
  assert.ok(bundle.includes('不在当前模型目录'), 'the built bundle must carry the out-of-catalog option')
  assert.ok(bundle.includes('未读取到 agy 模型目录'), 'the built bundle must explain the empty-catalog fallback')
})

test('handleSave updates baseline to saved config even when editedDuringSave is true', () => {
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const saveSlice = settings.slice(settings.indexOf('const handleSave ='), settings.indexOf('const dshAuthorized ='))
  const ifIdx = saveSlice.indexOf('if (!editedDuringSave)')
  const baselineIdx = saveSlice.indexOf('setBaseline(snapshotConfig(savedBaseline))')
  assert.ok(ifIdx >= 0, 'handleSave must branch on editedDuringSave')
  assert.ok(baselineIdx !== -1 && baselineIdx < ifIdx, 'savedBaseline must be set before branching on editedDuringSave')
  assert.equal(saveSlice.slice(ifIdx).includes('setBaseline('), false, 'branch bodies must not overwrite baseline inconsistently')
})

test('catalog_fallback is a preview: its routes are never authorized and banners do not double up', async () => {
  const helpers = await import('../client/dsh-model-helpers.ts')
  // What the settings page passes when the Host reports `catalog_fallback`: the
  // preview entries are not an allowlist, so every option stays unauthorized.
  const preview = helpers.buildDshModelGroups(
    [{ provider: 'p', model: 'm1', modelName: 'Model 1' }],
    [],
  )
  assert.equal(preview.authorizedKeys.size, 0)
  assert.equal(preview.groups[0].models[0].authorized, false)

  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  assert.match(settings, /dshAuthorizedSource === 'catalog_fallback' \? \[\] : dshAuthorized/u)
  assert.match(settings, /buildDshModelGroups\(dshCatalog, dshAuthorizedSelectable\)/u)
  assert.match(settings, /dshAuthorizedCount=\{dshAuthorizedSelectable\.length\}/u)

  const banners = readFileSync(join(ROOT, 'client', 'SettingsStatusBanners.tsx'), 'utf8')
  assert.match(banners, /dshAuthorizedSource !== 'catalog_fallback' && dshAuthorizedCount === 0/u, 'the no-allowlist banner must not double up with the catalog_fallback banner')
})

test('client model routing: auto provider switch, models save payload and routing helpers', async () => {
  const helpers = await import('../client/dsh-model-helpers.ts')

  // `auto` routes through `config.models`: the role model is a route name,
  // never the DSH `'inherit'` model, and never carries an agy timeout.
  const fromAgy = { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 900 }
  const agyToAuto = helpers.normalizeProviderSwitch({ nextProvider: 'auto', roleConfig: fromAgy, agyModels: ['gemini-x-high'] })
  assert.deepEqual(agyToAuto, { provider: 'auto', model: '', reasoningEffort: 'inherit' })
  assert.equal(Object.hasOwn(agyToAuto, 'totalTimeoutSec'), false)
  const fromDsh = { provider: 'openai', model: 'inherit', reasoningEffort: 'high' }
  assert.deepEqual(
    helpers.normalizeProviderSwitch({
      nextProvider: 'auto',
      roleConfig: fromDsh,
      dshCatalog: [{ provider: 'openai', model: 'gpt-5' }],
    }),
    { provider: 'auto', model: '', reasoningEffort: 'high' },
  )
  assert.deepEqual(helpers.normalizeProviderSwitch({ nextProvider: 'auto', roleConfig: fromDsh }).model, '')
  // Idempotent and non-mutating, like every other provider switch.
  assert.deepEqual(helpers.normalizeProviderSwitch({ nextProvider: 'auto', roleConfig: agyToAuto }), agyToAuto)
  assert.deepEqual(fromDsh, { provider: 'openai', model: 'inherit', reasoningEffort: 'high' })

  // `models` joins the dirty/baseline snapshot: a routing edit must mark the
  // form dirty and must survive the save round-trip.
  assert.notEqual(
    helpers.snapshotConfig({ roles: {}, workflow: {}, models: { 'm-a': { entries: [] } } }),
    helpers.snapshotConfig({ roles: {}, workflow: {}, models: {} }),
  )
  assert.equal(
    helpers.snapshotConfig({ roles: {}, workflow: {}, models: { 'm-a': { entries: [] } } }),
    helpers.snapshotConfig({ roles: {}, workflow: {}, models: { 'm-a': { entries: [] } } }),
  )
  // The read-only Host summary is deliberately outside the snapshot.
  assert.equal(
    helpers.snapshotConfig({ roles: {}, workflow: {}, models: {}, routing: { dev: { error: 'x' } } }),
    helpers.snapshotConfig({ roles: {}, workflow: {}, models: {} }),
  )

  // Entry provider/model options come from the live catalogs only.
  const providerOptions = helpers.buildRoutingProviderOptions(
    [
      { provider: 'prov-a', providerName: 'A 云', model: 'm1', modelName: 'Model 1' },
      { provider: 'prov-a', model: 'm1' },
      { provider: 'prov-a', model: 'm2' },
      { provider: '', model: 'skipped' },
      { provider: 'prov-a', model: '' },
    ],
    [{ provider: 'prov-slug', providerName: 'Slug 云', model: 'slug-high', modelName: 'Slug High' }],
  )
  assert.deepEqual(providerOptions.map(option => option.provider), ['prov-a', 'prov-slug'])
  assert.deepEqual(providerOptions[0].models, [
    { model: 'm1', modelName: 'Model 1' },
    { model: 'm2', modelName: 'm2' },
  ])
  assert.deepEqual(providerOptions[1].models, [{ model: 'slug-high', modelName: 'Slug High' }])

  // 「添加条目」 option labels carry the exact provider/model the rule text takes:
  // the display names alone are ambiguous ("… 1214" vs "… 1214 Free", or one
  // brand through two gateways), and the provider id may differ from its name.
  assert.equal(helpers.routingProviderLabel('magpie', 'Magpie'), 'Magpie（magpie）')
  assert.equal(helpers.routingProviderLabel('prov-a', 'prov-a'), 'prov-a', 'a provider named after its id is not repeated')
  assert.equal(helpers.routingProviderLabel('agy', 'Antigravity (agy)'), 'Antigravity (agy)', 'a name already carrying the id is not repeated')
  assert.equal(helpers.routingProviderLabel('deepseek', 'deepseek-account'), 'deepseek-account（deepseek）', 'a bare substring is not the id')
  assert.equal(helpers.routingProviderLabel('ai', 'openai'), 'openai（ai）', 'a bare substring is not the id')
  assert.equal(helpers.routingProviderLabel('magpie', ''), 'magpie')
  assert.equal(helpers.routingProviderLabel('magpie', undefined), 'magpie')
  assert.equal(helpers.routingProviderLabel('', 'Anon'), 'Anon')
  assert.equal(
    helpers.routingModelLabel('magpie', 'opencode-go/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
    'DeepSeek V4.1 Flash · magpie/opencode-go/deepseek-v4.1-flash',
  )
  assert.equal(
    helpers.routingModelLabel('magpie', 'opencode-go/deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash 1214 Free'),
    'DeepSeek V4.1 Flash 1214 Free · magpie/opencode-go/deepseek-v4.1-flash-free',
  )
  assert.equal(helpers.routingModelLabel('magpie', 'glm-5.4', 'glm-5.4'), 'magpie/glm-5.4', 'a bare id is not repeated')
  assert.equal(helpers.routingModelLabel('magpie', 'glm-5.4', ''), 'magpie/glm-5.4')

  // An entry with neither days nor windows is available at every moment.
  assert.equal(helpers.routingEntryIsAlwaysAvailable({ provider: 'p', model: 'm' }), true)
  assert.equal(helpers.routingEntryIsAlwaysAvailable({ days: [], windows: [] }), true)
  assert.equal(helpers.routingEntryIsAlwaysAvailable({ days: [1] }), false)
  assert.equal(helpers.routingEntryIsAlwaysAvailable({ windows: [['09:00', '12:00']] }), false)

  // Rename keeps entry order and leaves other routes alone.
  const models = { 'm-a': { entries: [] }, 'm-b': { entries: [] } }
  assert.deepEqual(Object.keys(helpers.renameLogicalModel(models, 'm-a', 'm-z')), ['m-z', 'm-b'])
  assert.equal(helpers.renameLogicalModel(models, 'missing', 'm-z'), models)
  assert.deepEqual(models, { 'm-a': { entries: [] }, 'm-b': { entries: [] } })

  // Local pre-save hints mirror the Host `models.<route>.entries[]` rules.
  const validModels = {
    'm-a': {
      entries: [
        { provider: 'prov-a', model: 'm1', days: [1, 2, 3, 4, 5], windows: [['09:00', '12:00'], ['23:00', '02:00']] },
        { provider: 'prov-a', model: 'm2', reasoningEffort: 'high' },
      ],
    },
  }
  assert.deepEqual(helpers.validateLogicalModels(validModels), [])
  assert.deepEqual(helpers.validateLogicalModels(undefined), [])
  assert.deepEqual(helpers.validateLogicalModels({}), [])
  const messagesOf = value => helpers.validateLogicalModels(value).map(issue => issue.message)
  const alwaysAvailable = { provider: 'p', model: 'm' }

  assert.match(helpers.validateLogicalModels('nope')[0].message, /models 必须是按路由名分组的对象/u)
  assert.match(messagesOf({ inherit: { entries: [alwaysAvailable] } }).join(), /路由名「inherit」不合法/u)
  assert.match(messagesOf({ 'm-a': { entries: [] } }).join(), /路由「m-a」还没有条目：至少写一条始终可用条目/u)
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'p', model: 'm', days: [1] }] } }).join(),
    /路由「m-a」至少需要一条始终可用的条目（不写星期也不写时间段）/u,
  )
  assert.match(
    messagesOf({ 'm-a': { entries: [alwaysAvailable, { provider: 'p', model: 'm', days: [1] }] } }).join(),
    /路由「m-a」始终可用条目必须排在所有带时间条件的条目之后/u,
  )
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'p', model: 'm', days: [0, 8] }, alwaysAvailable] } }).join(),
    /条目 1 的 days 必须是非空的 1\.\.7 整数数组/u,
  )
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'p', model: 'm', windows: [['9:00', '12:00']] }, alwaysAvailable] } }).join(),
    /条目 1 的时间窗必须是 \[HH:MM, HH:MM\] 且起止不同/u,
  )
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'p', model: 'm', windows: [['09:00', '09:00']] }, alwaysAvailable] } }).join(),
    /条目 1 的时间窗必须是 \[HH:MM, HH:MM\] 且起止不同/u,
  )
  assert.match(messagesOf({ 'm-a': { entries: ['nope'] } }).join(), /条目 1必须是对象/u)
  const entryMessages = messagesOf({
    'm-a': { entries: [{ provider: 'auto', model: 'inherit', totalTimeoutSec: 60 }, alwaysAvailable] },
  }).join()
  assert.match(entryMessages, /条目 1 的 provider 不能为 auto 或 inherit/u)
  assert.match(entryMessages, /条目 1 的 model 不能为 inherit/u)
  // The client mirror also checks the provider id shape and unknown route keys
  // (Host `PROVIDER_ID_RE` / `assertOnlyKeys(raw, ['entries'])`).
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: '9bad', model: 'm' }, alwaysAvailable] } }).join(),
    /条目 1 的 provider「9bad」不是合法 provider id/u,
  )
  assert.match(
    messagesOf({ 'm-a': { timeZone: 'Asia/Shanghai', entries: [alwaysAvailable] } }).join(),
    /路由「m-a」含未知字段「timeZone」（只支持 entries \/ ruleText；时间固定北京时间，已退役的 timeZone 请删除）/u,
  )
  assert.deepEqual(messagesOf({ 'm-a': { entries: [alwaysAvailable] } }), [], 'a valid route carries only entries')
  assert.match(entryMessages, /条目 1 不是 agy 条目，不能设置 totalTimeoutSec/u)
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'p', model: 'bad model' }, alwaysAvailable] } }).join(),
    /条目 1 的 model 不能含空白或控制字符/u,
  )
  // An empty model is only legal on the slug-carrying provider (agy rule).
  assert.deepEqual(messagesOf({ 'm-a': { entries: [{ provider: 'agy', model: '' }] } }), [])
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'p', model: '' }, alwaysAvailable] } }).join(),
    /条目 1 的 model 不能为空/u,
  )
  // Optional fields keep the Host's provider branch when present.
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'agy', model: '', reasoningEffort: 'high' }] } }).join(),
    /provider 为 agy，reasoningEffort 只能留空或 inherit/u,
  )
  assert.deepEqual(messagesOf({ 'm-a': { entries: [{ provider: 'agy', model: '', reasoningEffort: 'inherit' }] } }), [])
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'agy', model: '', totalTimeoutSec: 10 }] } }).join(),
    /条目 1 的 totalTimeoutSec 必须是 30\.\.7200 的整数/u,
  )
  assert.deepEqual(messagesOf({ 'm-a': { entries: [{ provider: 'agy', model: '', totalTimeoutSec: 900 }] } }), [])
  assert.match(
    messagesOf({ 'm-a': { entries: [{ provider: 'p', model: 'm', reasoningEffort: 'off' }, alwaysAvailable] } }).join(),
    /条目 1 的 reasoningEffort 必须是 inherit \/ none \/ minimal \/ low \/ medium \/ high \/ xhigh \/ max 之一/u,
  )
  assert.deepEqual(messagesOf({ 'm-a': { entries: [{ provider: 'p', model: 'm', days: [1] }, alwaysAvailable] } }), [])

  // Cross-field: a `provider: 'auto'` role must reference a defined route.
  assert.deepEqual(helpers.autoRoleModelErrors({ dev: { provider: 'auto', model: 'm-a' } }, validModels), [])
  assert.deepEqual(helpers.autoRoleModelErrors({ dev: { provider: 'inherit', model: 'inherit' } }, {}), [])
  const missingModel = helpers.autoRoleModelErrors({ dev: { provider: 'auto', model: 'm-b' } }, validModels)
  assert.equal(missingModel.length, 1)
  assert.match(missingModel[0].message, /角色「开发」（dev）.*路由「m-b」未在模型路由中定义/u)
  assert.match(
    helpers.autoRoleModelErrors({ dev: { provider: 'auto', model: '' } }, validModels)[0].message,
    /未指定路由/u,
  )
  assert.match(
    helpers.autoRoleModelErrors({ dev: { provider: 'auto', model: 'm-a', totalTimeoutSec: 1200 } }, validModels)[0].message,
    /不能设置超时（超时随 agy 条目）/u,
  )
  assert.match(
    helpers.autoRoleModelErrors({ dev: { provider: 'auto', model: 'inherit' } }, validModels)[0].message,
    /路由名「inherit」不合法/u,
  )
  assert.match(
    helpers.autoRoleModelErrors({ dev: { provider: 'auto', model: 'm-a', reasoningEffort: 'off' } }, validModels)[0].message,
    /推理深度必须是/u,
  )

  // Source contracts: the save payload carries `models`, never the read-only
  // `routing` summary, and the settings page wires the routing panel in.
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  const routingPanel = readFileSync(join(ROOT, 'client', 'ModelRoutingSettings.tsx'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  assert.match(settings, /saveConfig\(\{\s*roles: submitted\.roles,\s*workflow: submitted\.workflow,\s*models: submitted\.models \?\? \{\},\s*compaction: submitted\.compaction \?\? \{ modelPolicies: \[\] \},?\s*\}\)/u)
  assert.ok(!/saveConfig\(\{[\s\S]{0,200}routing/u.test(settings), 'config/save must never send the read-only routing summary')
  assert.match(settings, /saved\.roles && saved\.workflow && saved\.models/u)
  assert.match(settings, /validateLogicalModels\(submitted\.models\)/u)
  assert.match(settings, /autoRoleModelErrors\(submitted\.roles, submitted\.models\)/u)
  assert.match(settings, /<ModelRoutingSettings[\s\S]*?onChange=\{updateModels\}/u)
  assert.match(settings, /<RoleCard[\s\S]*?logicalModels=\{logicalModels\}/u)
  // A rule draft that does not parse is an unsaved change and blocks Save; the
  // per-route error list comes from `routing-text.ts` so the render gate and the
  // pre-save check of the pick-merged drafts can never disagree.
  assert.match(settings, /const routingDraftErrors = collectRoutingDraftErrors\(routingDrafts, configModels\)/u)
  assert.match(settings, /\.\.\.collectRoutingDraftErrors\(staged\.drafts, submitted\.models\)/u)
  assert.match(settings, /const saveDisabled = [^\n]*routingDraftErrors\.length > 0/u)
  assert.match(settings, /\(dirty \|\| routingDraftDirty \|\| stagedPickDirty\)/u)
  assert.match(settings, /!dirty && !routingDraftDirty && !stagedPickDirty && notice === null/u)
  // Renaming a route carries its unparsed rule draft along (never silently drops it).
  assert.match(settings, /onRenameRoute=\{renameRoute\}/u)
  assert.match(routingPanel, /onRename=\{nextName => \{\s*const accepted = onRenameRoute\(name, nextName\)/u)
  const renamedDraft = helpers.renameRoutingDraft({ 'new-route-1': 'broken line', other: '* * prov-a/m1' }, 'new-route-1', 'renamed')
  assert.deepEqual(renamedDraft, { renamed: 'broken line', other: '* * prov-a/m1' })
  assert.equal(helpers.renameRoutingDraft(renamedDraft, 'missing', 'x'), renamedDraft, 'unknown source is a no-op')
  assert.equal(helpers.renameRoutingDraft(renamedDraft, 'renamed', 'renamed'), renamedDraft, 'same name is a no-op')
  assert.match(roleCard, /<option value="auto">按模型路由<\/option>/u)
  assert.match(roleCard, /providerValue === 'inherit' \|\| providerValue === 'agy' \|\| providerValue === 'auto'/u)
  assert.match(roleCard, /<span className="easydev-label">路由<\/span>/u)
  // No provider id is hardcoded in the routing panel: options come from the catalogs.
  assert.ok(!/['"]agy['"]|['"]magpie['"]/u.test(routingPanel), 'the routing panel must not hardcode provider ids')
  assert.match(routingPanel, /buildRoutingProviderOptions\(dshCatalog, agyCatalog\)/u)
  assert.match(routingPanel, /模型路由（路由 → 模型 \+ 可用时间）/u)
  assert.match(routingPanel, /parseRoutingText\(ruleText\)\.errors/u)
  assert.match(routingPanel, /formatRoutingEntries/u)
  assert.match(routingPanel, /路由名/u)
  // The route name is the card title: 「路由名 [input] … 删除路由」 on the header
  // row, with no 「路由 1 / 路由 2」 numbering and no duplicate name pill.
  assert.ok(!routingPanel.includes('路由 {index + 1}'), 'route cards must not number routes')
  assert.ok(!routingPanel.includes('index={index}'), 'route cards no longer take a positional index')
  assert.match(routingPanel, /<header className="easydev-card-head easydev-route-head">\s*<label className="easydev-route-name">\s*<span className="easydev-label">路由名<\/span>\s*<input/u)
  assert.ok(!routingPanel.includes('easydev-workflow-fields'), 'the route name is no longer a separate field row')
  assert.ok(!routingPanel.includes('easydev-role-key'), 'the duplicate route-name pill is gone')
  assert.ok(!/routes|兜底路由/u.test(routingPanel), 'the routing panel must not keep the removed routes/兜底 wording')
  // Routing windows are always Beijing time: no time-zone input survives, and
  // the 「添加条目」row prefills the matched provider's off-peak window.
  assert.ok(!routingPanel.includes('时区'), 'the routing panel must not offer a time-zone input')
  assert.match(routingPanel, /北京时间 UTC\+8/u, 'the routing panel must state the fixed Beijing time')
  assert.match(routingPanel, /添加条目/u)
  assert.match(routingPanel, /discountPresetFor/u)
  assert.match(routingPanel, /routingEntriesForModel/u)
  assert.match(routingPanel, /insertRoutingLines/u)
  // A route card keeps one instance across a rename: keying it by the route name
  // remounted it, which reset the 「添加条目」 pick back to the first catalog
  // provider (and lost the name focus), so a Kimi pick silently saved DeepSeek.
  assert.ok(!/key=\{name\}/u.test(routingPanel), 'route cards must not be keyed by the route name')
  assert.match(routingPanel, /key=\{routeKey\(name\)\}/u)
  assert.match(routingPanel, /routeKeysRef\.current\.set\(nextName, key\)/u, 'the stable key must follow a rename')
  // The pick is card state only: pressing 「+ 添加条目」 is what writes it into the
  // rule text, so the row must say so and skip the button when the line is
  // already there instead of no-op'ing silently.
  assert.match(routingPanel, /disabled=\{pickLines\.length === 0 \|\| pickInRules\}/u)
  assert.match(routingPanel, /还没写入规则文本/u, 'an un-added pick must be called out in the row')
  assert.match(routingPanel, /已在规则文本中，无需重复添加/u)
  // Picking a model and pressing Save must store it: the card reports its pick
  // up (only once the user actually changed the selects) and Save folds it into
  // the rule text, so the staged selection can never be dropped silently.
  assert.match(routingPanel, /const stagedPick = pickStaged && !pickInRules \? pickKey : ''/u)
  assert.match(routingPanel, /onPickChange\(name, stagedPick\)/u)
  assert.match(routingPanel, /return \(\) => onPickChange\(name, ''\)/u)
  assert.match(routingPanel, /onPickChange=\{onPickChange\}/u)
  // Both selects mark the pick as staged. Nothing is pre-selected for the user:
  // a fresh route has an empty rule text and both selects sit on a placeholder
  // option, so no catalog guess lands in the rules or reads as a real choice.
  assert.match(routingPanel, /onChange=\{e => \{ setPickProvider\(e\.target\.value\); setPickModel\(''\); setPickStaged\(true\) \}\}/u)
  assert.match(routingPanel, /onChange=\{e => \{ setPickModel\(e\.target\.value\); setPickStaged\(true\) \}\}/u)
  assert.match(routingPanel, /onChange\(\{ \.\.\.safeModels, \[name\]: \{ entries: \[\] \} \}\)/u, 'a new route must start with no entries')
  assert.ok(!routingPanel.includes('defaultEntry'), 'no catalog entry is guessed for a new route')
  assert.ok(!routingPanel.includes('?? providerOptions[0]'), 'the provider select must not fall back to the first catalog provider')
  assert.ok(!routingPanel.includes('pickedModels[0]?.model'), 'the model select must not fall back to the first provider model')
  assert.match(routingPanel, /<option value="" disabled>选择供应商<\/option>/u)
  assert.match(routingPanel, /<option value="" disabled>\{pickedProvider \? '选择模型' : '先选供应商'\}<\/option>/u)
  // Both selects label options with the id the rule text takes, not just the
  // catalog display name; models already in the rule text are flagged, and the
  // row previews exactly the line(s) 「+ 添加条目」 would still write (the keys of
  // `insertRoutingLines`, so an already-present line is never promised again).
  assert.match(routingPanel, /routingProviderLabel\(option\.provider, option\.providerName\)/u)
  assert.match(routingPanel, /routingModelLabel\(pickedProvider\.provider, item\.model, item\.modelName\)/u)
  assert.match(routingPanel, /\{item\.inRules \? `\$\{item\.label\}（已在规则文本中）` : item\.label\}/u)
  assert.match(routingPanel, /const ruleLineKeys = useMemo\(\(\) => routingLineKeySet\(ruleText\), \[ruleText\]\)/u)
  assert.match(routingPanel, /const missingPickLines = missingLines\(pickLines\)/u)
  assert.match(routingPanel, /const pickInRules = pickLines\.length > 0 && missingPickLines\.length === 0/u)
  assert.match(routingPanel, /inRules: lines\.length > 0 && missingLines\(lines\)\.length === 0/u)
  assert.match(routingPanel, /\{missingPickLines\.length > 0 && \(/u)
  assert.match(routingPanel, /点「\+ 添加条目」将写入：\$\{missingPickLines\.join\('；'\)\}/u)
  assert.match(routingPanel, /disabled=\{!pickedProvider\}/u, 'the model select stays disabled until a provider is picked')
  // The pick is consumed once its line is in the rule text, so a line deleted
  // from the text afterwards is never written back by the next save; 「+ 添加条目」
  // consumes it directly too.
  assert.match(routingPanel, /if \(pickInRules\) setPickStaged\(false\)/u)
  assert.match(routingPanel, /setPickStaged\(false\)\n\s+onDraftChange\(commitName\(\), insertRoutingLines\(ruleText, pickLines\)\)/u)
  // The row's hint never promises a write that would not happen.
  assert.match(routingPanel, /stagedPick !== ''\n\s+\? `当前选择「\$\{pickLabel\}」还没写入规则文本：点「\+ 添加条目」立即写入，直接保存也会一并写入。`\n\s+: `当前选择「\$\{pickLabel\}」还没写入规则文本：点「\+ 添加条目」才会加进上面的规则。`/u)
  assert.match(settings, /onPickChange=\{handleRoutePick\}/u)
  assert.match(settings, /const staged = applyStagedPicks\(config\.models, routingDrafts, routePicks\)/u)
  assert.match(settings, /models: submitted\.models \?\? \{\}/u, 'Save must submit the pick-merged models')
  assert.match(settings, /const saveDisabled = [^\n]*!\(dirty \|\| stagedPickDirty\)/u, 'a staged pick alone must enable Save')
  assert.match(settings, /\(dirty \|\| routingDraftDirty \|\| stagedPickDirty\)/u)
  // A blocked save writes nothing: the fold-in is applied only after the local
  // validation gate, and only to what is actually submitted.
  assert.ok(
    settings.indexOf('const routingIssues = [') < settings.indexOf('if (staged.applied.length > 0) {'),
    'the staged fold-in must be applied to state only after the local validation gate',
  )
  // 「重新加载」 drops the staged picks and resets every card's picker row.
  assert.match(settings, /setRoutePicks\(\{\}\)\n\s+setPickEpoch\(prev => prev \+ 1\)/u)
  assert.match(settings, /pickEpoch=\{pickEpoch\}/u)
  assert.match(routingPanel, /pickEpoch=\{pickEpoch\}/u)
  assert.match(routingPanel, /useEffect\(\(\) => \{ setPickProvider\(''\); setPickModel\(''\); setPickStaged\(false\) \}, \[pickEpoch\]\)/u)
  // A pending 路由名 edit is committed before the rule draft is written, so the
  // draft can never land under the pre-rename name and be dropped as unknown.
  assert.match(routingPanel, /onDraftChange\(commitName\(\), insertRoutingLines\(ruleText, pickLines\)\)/u)
  assert.match(routingPanel, /const commitName = \(\): string =>/u)
  // Route name input guards IME composition Enter, links validation hints via
  // ARIA, and differentiates delete buttons by route name.
  assert.match(routingPanel, /!e\.nativeEvent\.isComposing/u, 'Enter during IME composition must not commit rename')
  assert.match(routingPanel, /aria-invalid=\{nameHint !== null \|\| undefined\}/u)
  assert.match(routingPanel, /aria-describedby=\{nameHint !== null \? nameHintId : undefined\}/u)
  assert.match(routingPanel, /aria-label=\{`删除路由 \$\{name\}`\}/u)
  assert.ok(bundle.includes('按模型路由'), 'the built bundle must carry the auto provider option')
  assert.ok(bundle.includes('模型路由配置有误'), 'the built bundle must carry the local routing validation hint')
  assert.ok(bundle.includes('路由名'), 'the built bundle must carry the routing panel')
  assert.ok(bundle.includes('easydev-route-name'), 'the built bundle must carry the inline route-name header')
})

test('client routing-text: rule parsing, formatting round-trip and per-line errors', async () => {
  const { parseRoutingText, formatRoutingEntries } = await import('../client/routing-text.ts')
  const { normalizeEasyDevConfig } = await import('../plugin/config.js')
  const normalizeEntries = entries => normalizeEasyDevConfig({ models: { r: { entries } } }).models.r.entries
  const errorsOf = text => parseRoutingText(text).errors

  // An empty textarea is a legal parse: `entries: []` is then flagged by
  // `validateLogicalModels` («还没有条目») instead of by a special case.
  assert.deepEqual(parseRoutingText(''), { entries: [], errors: [] })
  assert.deepEqual(parseRoutingText('\n# 注释行\n   \n'), { entries: [], errors: [] })
  assert.deepEqual(parseRoutingText('# note\n1-5 09:00-12:00 prov-a/m1'), {
    entries: [{ provider: 'prov-a', model: 'm1', days: [1, 2, 3, 4, 5], windows: [['09:00', '12:00']] }],
    errors: [],
  })

  // Round-trip (closed form): normalized -> text -> parsed -> normalized.
  const src = normalizeEntries([
    { provider: 'prov-a', model: 'opendesign/m1', reasoningEffort: 'high', days: [1, 2, 3, 4, 5], windows: [['09:00', '12:00'], ['23:00', '02:00']] },
    { provider: 'agy', model: 'gemini-helium-high', totalTimeoutSec: 900 },
    { provider: 'agy', model: '' },
    { provider: 'prov-a', model: 'm2', reasoningEffort: 'none' },
  ])
  const text = formatRoutingEntries(src)
  // Text shape: `days` compressed, effort kept, the agy default effort and the
  // 1200 default timeout omitted, a non-default 900 kept.
  assert.equal(text, [
    '1-5 09:00-12:00,23:00-02:00 prov-a/opendesign/m1 high',
    '* * agy/gemini-helium-high 900',
    '* * agy/',
    '* * prov-a/m2 none',
  ].join('\n'))
  const parsed = parseRoutingText(text)
  assert.deepEqual(parsed.errors, [])
  assert.deepEqual(normalizeEntries(parsed.entries), src)
  assert.equal(formatRoutingEntries(parsed.entries), text)

  // Day compression: runs of two or more, never a lone day.
  assert.equal(
    formatRoutingEntries([
      { provider: 'prov-a', model: 'm1', days: [1, 2, 3, 4, 5] },
      { provider: 'prov-a', model: 'm2', days: [6, 7] },
      { provider: 'prov-a', model: 'm3', days: [1, 3, 5] },
    ]),
    ['1-5 * prov-a/m1', '6-7 * prov-a/m2', '1,3,5 * prov-a/m3'].join('\n'),
  )

  // Per-line errors carry the `第 <行号> 行：` prefix and empty the parsed entries.
  assert.match(
    errorsOf('1 *').join(),
    /^第 1 行：至少需要 3 段：<星期> <时间段> <provider>\/<模型>$/u,
  )
  assert.match(
    errorsOf('0-8 * prov-a/m1').join(),
    /^第 1 行：星期「0-8」不合法（用 \* 或 1-7 的 a 或 a-b，逗号分隔）$/u,
  )
  assert.match(
    errorsOf('5-1 * prov-a/m1').join(),
    /^第 1 行：星期「5-1」不合法（用 \* 或 1-7 的 a 或 a-b，逗号分隔）$/u,
  )
  assert.match(
    errorsOf('* 09:00-09:00 prov-a/m1').join(),
    /^第 1 行：时间段「09:00-09:00」不合法（用 \* 或 HH:MM-HH:MM 逗号分隔，起止不同）$/u,
  )
  assert.match(
    errorsOf('* 9:00-12:00 prov-a/m1').join(),
    /^第 1 行：时间段「9:00-12:00」不合法（用 \* 或 HH:MM-HH:MM 逗号分隔，起止不同）$/u,
  )
  assert.match(
    errorsOf('* * auto/m1').join(),
    /^第 1 行：provider「auto」不合法（需真实 provider id，且不能是 auto\/inherit）$/u,
  )
  assert.match(
    errorsOf('* * 9bad/m1').join(),
    /^第 1 行：provider「9bad」不合法（需真实 provider id，且不能是 auto\/inherit）$/u,
  )
  // A bare provider is the empty-slug form: legal for agy only.
  assert.deepEqual(errorsOf('* * agy/'), [])
  assert.match(errorsOf('* * prov-a/').join(), /^第 1 行：模型不能为空（agy 可留空写作 agy\/）$/u)
  assert.match(errorsOf('* * prov-a').join(), /^第 1 行：模型不能为空（agy 可留空写作 agy\/）$/u)
  assert.match(errorsOf('* * prov-a/inherit').join(), /^第 1 行：模型不能为 inherit$/u)
  assert.match(
    errorsOf('* * prov-a/m1 bogus').join(),
    /^第 1 行：推理深度「bogus」不合法（可选：inherit\/none\/minimal\/low\/medium\/high\/xhigh\/max）$/u,
  )
  assert.match(errorsOf('* * agy/gemini-helium-high high').join(), /^第 1 行：agy 条目的推理深度只能是 inherit$/u)
  assert.match(errorsOf('* * prov-a/m1 900').join(), /^第 1 行：只有 agy 条目可以写超时秒$/u)
  assert.match(errorsOf('* * agy/gemini-helium-high 5').join(), /^第 1 行：超时秒必须是 30\.\.7200 的整数$/u)
  assert.match(errorsOf('* * agy/gemini-helium-high 9000').join(), /^第 1 行：超时秒必须是 30\.\.7200 的整数$/u)
  assert.match(errorsOf('* * prov-a/m1 high high').join(), /^第 1 行：推理深度重复$/u)
  assert.match(errorsOf('* * agy/gemini-helium-high 900 900').join(), /^第 1 行：超时秒重复$/u)
  assert.match(errorsOf('* * prov-a/m1 high extra').join(), /^第 1 行：无法识别的内容「extra」$/u)
  assert.deepEqual(errorsOf('* * prov-a/m1 900 high'), ['第 1 行：只有 agy 条目可以写超时秒'])
  // Line numbers count the ignored blank/comment lines.
  assert.deepEqual(errorsOf('# 注释\n\n* * prov-a/m1 high extra'), ['第 3 行：无法识别的内容「extra」'])
  // Any error discards the whole parse.
  assert.deepEqual(parseRoutingText('* * prov-a/m1\n* * prov-a/'), {
    entries: [],
    errors: ['第 2 行：模型不能为空（agy 可留空写作 agy/）'],
  })
})

test('client provider-discounts: exact provider/prefix matching, boundary truth table and legal rule lines', async () => {
  const { DISCOUNT_PRESETS, discountPresetFor, routingEntriesForModel } = await import('../client/provider-discounts.ts')
  const { formatRoutingEntries, parseRoutingText, insertRoutingLines, routingLineKey, routingLineKeySet } = await import('../client/routing-text.ts')
  const { normalizeEasyDevConfig } = await import('../plugin/config.js')
  const { matchEntry, getZonedParts } = await import('../plugin/lib/model-router.js')

  // Beijing wall clock -> epoch ms (Asia/Shanghai has no DST).
  const bjMs = (y, m, d, hour, minute = 0) => Date.UTC(y, m - 1, d, hour, minute) - 8 * 3_600_000
  const timedEntriesOf = (provider, model) => parseRoutingText(
    formatRoutingEntries(routingEntriesForModel(provider, model)),
  ).entries.filter(entry => entry.days !== undefined || entry.windows !== undefined)
  const activeAt = (provider, model, at) => timedEntriesOf(provider, model)
    .filter(entry => matchEntry(entry, getZonedParts(at))).length

  // Two passes, both exact whitelists: provider id first, then the model's
  // leading path segment (`opendesign/deepseek-...` -> `opendesign`), plus
  // optional model-tail matching when only specific models carry peak pricing.
  assert.equal(discountPresetFor('deepseek-account', 'deepseek-flash')?.id, 'deepseek-official')
  assert.equal(discountPresetFor('magpie', 'opendesign/deepseek-v4.1-flash-1214')?.id, 'opendesign')
  assert.equal(discountPresetFor('magpie', 'opencode-go/deepseek-v4.1-flash')?.id, 'opencode-deepseek')
  assert.equal(discountPresetFor('opencode-go', 'deepseek-v4-pro')?.id, 'opencode-deepseek')
  assert.equal(discountPresetFor('opencode', 'deepseek-v4.1-flash-1214')?.id, 'opencode-deepseek')
  assert.equal(discountPresetFor('magpie', 'opencode-go/kimi-k3.2-flash')?.id, 'opencode')
  assert.equal(discountPresetFor('opencode-go', 'glm-5.3')?.id, 'opencode')
  assert.equal(discountPresetFor('magpie', 'opencode-go/deepseekish-1')?.id, 'opencode', 'modelPattern requires exact deepseek token')
  // A direct `opencode`/`opencode-go` entry whose model name still carries a
  // vendor segment resolves through the same model tail as the gateway form.
  assert.equal(discountPresetFor('opencode', 'deepseek/deepseek-v4.1-flash')?.id, 'opencode-deepseek')
  assert.equal(discountPresetFor('opencode-go', 'opencode/deepseek-v4-pro')?.id, 'opencode-deepseek')
  assert.equal(discountPresetFor('opencode', 'opencode-go/kimi-k3.2-flash')?.id, 'opencode')
  assert.equal(discountPresetFor('ollama-cloud', 'deepseek-v4-pro')?.id, 'ollama-cloud')
  assert.equal(discountPresetFor('ollama-local', 'llama3')?.id, 'ollama')
  assert.equal(discountPresetFor('z-ai', 'glm-4.5')?.id, 'zhipu-coding-plan')
  assert.equal(discountPresetFor('qianfan', 'glm-5.3')?.id, 'qianfan', 'the provider id wins over a model prefix')

  // No guessing: bare model names on third-party gateways, international sites
  // and look-alike provider ids must not inherit another vendor's window.
  for (const [provider, model] of [
    ['magpie', 'deepseek-chat'],
    ['magpie', 'glm-4.5'],
    ['magpie', 'glmm-model'],
    ['magpie', 'astronomy-7b'],
    ['magpie', 'minimaximal-1'],
    ['siliconflow-intl', 'deepseek-ai/DeepSeek-V4.1-Flash'],
    ['zhipu-api-payg', 'glm-5.3'],
    ['deepseek-azure', 'deepseek-v4'],
  ]) {
    assert.equal(discountPresetFor(provider, model), null, `${provider}/${model} must not be guessed`)
  }
  assert.equal(discountPresetFor('agy', 'gemini-helium-high'), null, 'unknown vendors fall back to always-available')
  assert.equal(discountPresetFor('', ''), null)
  assert.equal(discountPresetFor('magpie', 42), null)
  // A bare model name (no `vendor/` segment) is never matched by the prefix pass.
  assert.equal(discountPresetFor('magpie', 'deepseek'), null, 'a bare deepseek model name is not the official API')
  assert.equal(discountPresetFor('magpie', 'glm'), null, 'a bare glm model name is not the Zhipu plan')
  // A provider id doubles as a model prefix, so a gateway exposing
  // `deepseek-account/x` or `zhipu-ai/x` still hits.
  assert.equal(discountPresetFor('gateway-x', 'deepseek-account/x')?.id, 'deepseek-official')
  assert.equal(discountPresetFor('gateway-x', 'zhipu-ai/x')?.id, 'zhipu-coding-plan')
  assert.equal(discountPresetFor('gateway-x', 'ollama_cloud/x')?.id, 'ollama-cloud')

  // Every declared name must still resolve to its own preset: a later rule can
  // never hijack an earlier vendor's provider id or prefix.
  const sampleModelFor = preset => (preset.id === 'opencode-deepseek' ? 'deepseek-v4.1-flash' : 'any-model')
  for (const preset of DISCOUNT_PRESETS) {
    const sampleModel = sampleModelFor(preset)
    for (const provider of preset.providers) {
      assert.equal(discountPresetFor(provider, sampleModel)?.id, preset.id, `provider ${provider} -> ${preset.id}`)
    }
    for (const prefix of preset.prefixes) {
      assert.equal(discountPresetFor('gateway-x', `${prefix}/${sampleModel}`)?.id, preset.id, `prefix ${prefix}/ -> ${preset.id}`)
    }
  }

  // Generated entry shapes: a vendor without time-of-day discounts yields one
  // always-available entry, a windowed vendor yields one entry per span.
  assert.deepEqual(routingEntriesForModel('deepseek-account', 'deepseek-flash'), [
    { provider: 'deepseek-account', model: 'deepseek-flash', days: [1, 2, 3, 4, 5], windows: [['12:00', '14:00'], ['18:00', '09:00']] },
    { provider: 'deepseek-account', model: 'deepseek-flash', days: [6, 7] },
  ])
  assert.deepEqual(routingEntriesForModel('magpie', 'opencode-go/deepseek-v4.1-flash'), [
    { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash', days: [1, 2, 3, 4, 5], windows: [['12:00', '14:00'], ['18:00', '09:00']] },
    { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash', days: [6, 7] },
  ])
  assert.deepEqual(routingEntriesForModel('magpie', 'opencode-go/kimi-k3.2-flash'), [
    { provider: 'magpie', model: 'opencode-go/kimi-k3.2-flash' },
  ])
  assert.deepEqual(routingEntriesForModel('opencode', 'deepseek/deepseek-v4.1-flash'), [
    { provider: 'opencode', model: 'deepseek/deepseek-v4.1-flash', days: [1, 2, 3, 4, 5], windows: [['12:00', '14:00'], ['18:00', '09:00']] },
    { provider: 'opencode', model: 'deepseek/deepseek-v4.1-flash', days: [6, 7] },
  ])
  assert.deepEqual(routingEntriesForModel('magpie', 'opendesign/deepseek-v4.1-flash-1214'), [
    { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214' },
  ])
  assert.deepEqual(routingEntriesForModel('', 'm1'), [], 'a provider is required')
  assert.deepEqual(routingEntriesForModel('prov-a', ''), [], 'a model is required')

  // Boundary truth table in Beijing time (2024-03-04 is Monday, 03-09 Saturday,
  // 03-10 Sunday): 1 = inside the off-peak window, 0 = peak / outside.
  const table = [
    ['deepseek-account', 'deepseek-flash', [2024, 3, 4, 8, 59], 1],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 4, 9, 0], 0],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 4, 12, 0], 1],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 4, 13, 59], 1],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 4, 14, 0], 0],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 4, 17, 59], 0],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 4, 18, 0], 1],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 5, 1, 0], 1],
    ['deepseek-account', 'deepseek-flash', [2024, 3, 9, 10, 0], 1],
    ['magpie', 'opencode-go/deepseek-v4.1-flash', [2024, 3, 4, 9, 0], 0],
    ['magpie', 'opencode-go/deepseek-v4.1-flash', [2024, 3, 4, 12, 0], 1],
    ['magpie', 'opencode-go/deepseek-v4.1-flash', [2024, 3, 4, 14, 0], 0],
    ['magpie', 'opencode-go/deepseek-v4.1-flash', [2024, 3, 4, 18, 0], 1],
    ['magpie', 'opencode-go/deepseek-v4.1-flash', [2024, 3, 9, 10, 0], 1],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 4, 19, 59], 1],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 4, 20, 0], 0],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 5, 1, 59], 0],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 5, 2, 0], 1],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 9, 0, 30], 0],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 9, 2, 0], 1],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 9, 23, 59], 1],
    ['ollama-cloud', 'deepseek-v4-pro', [2024, 3, 10, 23, 59], 1],
    ['zhipu', 'glm-5.3', [2024, 3, 4, 13, 59], 1],
    ['zhipu', 'glm-5.3', [2024, 3, 4, 14, 0], 0],
    ['zhipu', 'glm-5.3', [2024, 3, 4, 17, 59], 0],
    ['zhipu', 'glm-5.3', [2024, 3, 4, 18, 0], 1],
    ['zhipu', 'glm-5.3', [2024, 3, 9, 15, 0], 1],
    ['xfyun', 'spark-x', [2024, 3, 4, 21, 59], 0],
    ['xfyun', 'spark-x', [2024, 3, 4, 22, 0], 1],
    ['xfyun', 'spark-x', [2024, 3, 9, 3, 0], 1],
    ['xfyun', 'spark-x', [2024, 3, 9, 23, 0], 1],
    ['siliconflow', 'deepseek-ai/DeepSeek-V4.1-Flash', [2024, 3, 4, 1, 59], 0],
    ['siliconflow', 'deepseek-ai/DeepSeek-V4.1-Flash', [2024, 3, 4, 2, 0], 1],
    ['siliconflow', 'deepseek-ai/DeepSeek-V4.1-Flash', [2024, 3, 4, 7, 59], 1],
    ['siliconflow', 'deepseek-ai/DeepSeek-V4.1-Flash', [2024, 3, 4, 8, 0], 0],
    ['minimax', 'M4', [2024, 3, 4, 22, 59], 0],
    ['minimax', 'M4', [2024, 3, 4, 23, 0], 1],
    ['minimax', 'M4', [2024, 3, 4, 8, 59], 1],
    ['minimax', 'M4', [2024, 3, 4, 9, 0], 0],
    ['qianfan', 'glm-5.3', [2024, 3, 4, 21, 59], 0],
    ['qianfan', 'glm-5.3', [2024, 3, 4, 22, 0], 1],
    ['qianfan', 'glm-5.3', [2024, 3, 4, 7, 59], 1],
    ['qianfan', 'glm-5.3', [2024, 3, 4, 8, 0], 0],
    ['stepfun', 'step-5-preview', [2024, 3, 4, 12, 0], 1],
    ['stepfun', 'step-5-preview', [2024, 3, 4, 14, 0], 0],
    ['tencent-tokenhub', 'deepseek-x', [2024, 3, 4, 9, 0], 0],
    ['tencent-tokenhub', 'deepseek-x', [2024, 3, 9, 9, 0], 1],
  ]
  for (const [provider, model, [y, m, d, h, mi], expected] of table) {
    const at = `${y}-${m}-${d} ${h}:${String(mi).padStart(2, '0')} 北京时间`
    assert.equal(activeAt(provider, model, bjMs(y, m, d, h, mi)), expected, `${provider}/${model} @ ${at}`)
  }

  // One full Beijing week at minute resolution: every preset must leave each
  // minute covered by at most one of its timed entries, otherwise the same
  // provider/model would land in the candidate list (and the failover chain)
  // twice at that minute.
  const week = []
  for (let minute = 0; minute < 7 * 24 * 60; minute += 1) {
    week.push(getZonedParts(Date.UTC(2024, 2, 4, 0, 0) + minute * 60_000))
  }
  // Every preset must also generate rule text the Host accepts once a trailing
  // always-available entry is present — the prefill can never produce text that
  // Save would reject.
  for (const preset of DISCOUNT_PRESETS) {
    const provider = preset.providers[0]
    const lines = formatRoutingEntries(routingEntriesForModel(provider, sampleModelFor(preset))).split('\n')
    assert.ok(lines.length >= 1, `${preset.id} generates at least one line`)
    const text = insertRoutingLines('* * fallback/always', lines)
    assert.deepEqual(parseRoutingText(text).errors, [], `${preset.id} lines parse`)
    const entries = parseRoutingText(text).entries
    assert.doesNotThrow(
      () => normalizeEasyDevConfig({ models: { r: { entries } } }),
      `${preset.id} lines are accepted by the Host schema`,
    )
    // Order invariant: the always-available entries form the tail, so no
    // time-windowed line can be shadowed by one placed before it.
    const alwaysIndexes = entries
      .map((entry, index) => (entry.days === undefined && entry.windows === undefined ? index : -1))
      .filter(index => index >= 0)
    assert.ok(alwaysIndexes.length >= 1, `${preset.id} keeps an always-available line`)
    assert.equal(alwaysIndexes[0], entries.length - alwaysIndexes.length, `${preset.id} keeps the always-available lines last`)
    const timed = entries.filter(entry => entry.days !== undefined || entry.windows !== undefined)
    const overlapped = week.filter(zoned => timed.filter(entry => matchEntry(entry, zoned)).length > 1)
    assert.equal(overlapped.length, 0, `${preset.id} timed entries never overlap within a Beijing week`)
  }

  // insertRoutingLines keeps timed lines before always-available ones, appends
  // always-available lines last, is idempotent, keeps comments/blank lines and
  // returns the text untouched when there is nothing new.
  assert.equal(
    insertRoutingLines('* * fallback/always', ['1-5 09:00-12:00 prov-a/m1']),
    ['1-5 09:00-12:00 prov-a/m1', '* * fallback/always'].join('\n'),
  )
  assert.equal(
    insertRoutingLines('1-5 09:00-12:00 prov-a/m1\n* * fallback/always', ['* * prov-a/m2']),
    ['1-5 09:00-12:00 prov-a/m1', '* * fallback/always', '* * prov-a/m2'].join('\n'),
  )
  // Pressing the button twice must not duplicate the line, even when the
  // hand-written line carries extra spaces or tabs (the text is left as-is).
  const once = insertRoutingLines('* * fallback/always', ['1-5 09:00-12:00 prov-a/m1'])
  assert.equal(insertRoutingLines(once, ['1-5 09:00-12:00 prov-a/m1']), once, 'duplicate insert is a no-op')
  const spaced = ['1-5  09:00-12:00\tprov-a/m1', '* * fallback/always'].join('\n')
  assert.equal(insertRoutingLines(spaced, ['1-5 09:00-12:00 prov-a/m1']), spaced, 'whitespace-only differences still dedupe')
  assert.equal(insertRoutingLines(once, ['  ', '']), once, 'blank input leaves the text untouched')
  // Comments and the user's blank separator lines survive; a timed line lands
  // before the first always-available line, after the existing timed ones.
  assert.equal(
    insertRoutingLines('# 分组注释\n1-5 09:00-12:00 prov-a/m1\n\n* * fb/x', ['6-7 * prov-a/m2']),
    '# 分组注释\n1-5 09:00-12:00 prov-a/m1\n\n6-7 * prov-a/m2\n* * fb/x',
  )
  // No always-available anchor yet: the line is appended at the end.
  assert.equal(insertRoutingLines('1-5 09:00-12:00 prov-a/m1', ['6-7 * prov-a/m2']), '1-5 09:00-12:00 prov-a/m1\n6-7 * prov-a/m2')
  assert.equal(insertRoutingLines('', ['* * prov-a/m1']), '* * prov-a/m1')
  // The rule-line keys the 「添加条目」 preview shares with `insertRoutingLines`:
  // whitespace-normalized, blank lines dropped, so the preview promises only the
  // lines a click would really still write.
  assert.equal(routingLineKey('  1-5  09:00-12:00\tprov-a/m1 '), '1-5 09:00-12:00 prov-a/m1')
  assert.equal(routingLineKey('   '), '')
  assert.deepEqual(
    [...routingLineKeySet('# 分组注释\n1-5 09:00-12:00  prov-a/m1\n\n* * fallback/always\n')],
    ['# 分组注释', '1-5 09:00-12:00 prov-a/m1', '* * fallback/always'],
  )
  assert.deepEqual([...routingLineKeySet('')], [])
  assert.deepEqual([...routingLineKeySet(undefined)], [])
  assert.equal(insertRoutingLines('\n\n', ['* * prov-a/m1']), '* * prov-a/m1')
  // Trailing blank lines are noise once the text is rewritten.
  assert.equal(insertRoutingLines('1-5 09:00-12:00 prov-a/m1\n\n', ['6-7 * prov-a/m2']), '1-5 09:00-12:00 prov-a/m1\n6-7 * prov-a/m2')
  // The prefilled DeepSeek off-peak lines land ahead of an existing fallback.
  assert.equal(
    insertRoutingLines('* * magpie/fallback', formatRoutingEntries(routingEntriesForModel('deepseek-account', 'deepseek-flash')).split('\n')),
    [
      '1-5 12:00-14:00,18:00-09:00 deepseek-account/deepseek-flash',
      '6-7 * deepseek-account/deepseek-flash',
      '* * magpie/fallback',
    ].join('\n'),
  )
})

test('client routing-text: a staged 「添加条目」 pick reaches the saved rule text instead of being dropped', async () => {
  const { applyStagedPicks, formatRoutingEntries, routingDraftErrors } =
    await import('../client/routing-text.ts')
  const { normalizeEasyDevConfig } = await import('../plugin/config.js')

  // The reported defect: the card showed a freshly picked model
  // (`magpie/opendesign/kimi-k3.2-flash`) while its rule text still held the
  // route's previous line (`* * deepseek-account/deepseek-flash`); pressing Save
  // stored the old line and the pick vanished with no warning.
  const models = {
    'deepseek-v4.1-flash': {
      entries: [
        { provider: 'deepseek-account', model: 'deepseek-flash' },
        { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214' },
      ],
    },
    'kimi-k3.2-flash': { entries: [{ provider: 'deepseek-account', model: 'deepseek-flash' }] },
  }
  const stagedLine = '* * magpie/opendesign/kimi-k3.2-flash'
  const merged = applyStagedPicks(models, {}, { 'kimi-k3.2-flash': stagedLine })
  assert.deepEqual(merged.applied, ['kimi-k3.2-flash'])
  assert.equal(
    merged.drafts['kimi-k3.2-flash'],
    ['* * deepseek-account/deepseek-flash', stagedLine].join('\n'),
    'the staged line lands in the rule text and leaves the existing line in place',
  )
  assert.deepEqual(merged.models['kimi-k3.2-flash'].entries, [
    { provider: 'deepseek-account', model: 'deepseek-flash' },
    { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash' },
  ])
  // The other route is untouched, and the merged entries are Host-valid.
  assert.deepEqual(merged.models['deepseek-v4.1-flash'], models['deepseek-v4.1-flash'])
  assert.doesNotThrow(() => normalizeEasyDevConfig({ models: merged.models }))
  assert.deepEqual(Object.keys(merged.drafts), ['kimi-k3.2-flash'])

  // A pick the rule text already contains is a no-op, so re-saving is stable.
  const again = applyStagedPicks(merged.models, merged.drafts, { 'kimi-k3.2-flash': stagedLine })
  assert.deepEqual(again.applied, [])
  assert.equal(again.drafts['kimi-k3.2-flash'], merged.drafts['kimi-k3.2-flash'])
  assert.deepEqual(again.models, merged.models)

  // A timed prefill line keeps the config order rule: it goes before the route's
  // always-available entry, never after it.
  const timed = '1-5 09:00-12:00 magpie/opendesign/kimi-k3.2-flash'
  const timedMerge = applyStagedPicks(models, {}, { 'kimi-k3.2-flash': timed })
  assert.equal(
    timedMerge.drafts['kimi-k3.2-flash'],
    [timed, '* * deepseek-account/deepseek-flash'].join('\n'),
  )
  assert.doesNotThrow(() => normalizeEasyDevConfig({ models: timedMerge.models }))

  // Nothing staged / unknown route / blank pick: nothing is written.
  assert.deepEqual(applyStagedPicks(models, {}, {}).applied, [])
  assert.deepEqual(applyStagedPicks(models, {}, { 'no-such-route': stagedLine }).applied, [])
  assert.deepEqual(applyStagedPicks(models, {}, { 'kimi-k3.2-flash': '  \n ' }).applied, [])
  // A draft that already carries the line survives the merge untouched.
  const withDraft = applyStagedPicks(models, { 'kimi-k3.2-flash': `# 备注\n${stagedLine}\n* * deepseek-account/deepseek-flash` }, { 'kimi-k3.2-flash': stagedLine })
  assert.deepEqual(withDraft.applied, [])
  assert.equal(withDraft.drafts['kimi-k3.2-flash'], `# 备注\n${stagedLine}\n* * deepseek-account/deepseek-flash`)

  // A draft that still fails to parse is left for the draft gate (the save is
  // blocked with its own per-line error) instead of being half-merged.
  const broken = { 'kimi-k3.2-flash': '1 *' }
  const brokenMerge = applyStagedPicks(models, broken, { 'kimi-k3.2-flash': stagedLine })
  assert.deepEqual(brokenMerge.applied, [])
  assert.equal(brokenMerge.drafts['kimi-k3.2-flash'], '1 *')
  assert.deepEqual(brokenMerge.models, models)
  assert.deepEqual(routingDraftErrors(broken, models), [
    '路由「kimi-k3.2-flash」第 1 行：至少需要 3 段：<星期> <时间段> <provider>/<模型>',
  ])
  // Draft errors are reported only for routes the config still has, and a clean
  // draft yields none.
  assert.deepEqual(routingDraftErrors({ gone: '1 *', 'kimi-k3.2-flash': formatRoutingEntries(models['kimi-k3.2-flash'].entries) }, models), [])
  assert.deepEqual(routingDraftErrors({}, models), [])
  assert.deepEqual(routingDraftErrors({ x: '1 *' }, null), [])
})

test('routing # comment lines persist in ruleText while staying ignored at runtime', async () => {
  const { normalizeEasyDevConfig } = await import('../plugin/config.js')
  const { validateLogicalModels } = await import('../client/dsh-model-helpers.ts')
  const { hasRoutingComments, routeRuleText, applyStagedPicks } = await import('../client/routing-text.ts')

  const commentedText = [
    '# 1-5 09:00-12:00,14:00-18:00 magpie/opendesign/deepseek-v4.1-flash-1214',
    '1-5 12:00-14:00,18:00-09:00 magpie/opencode-go/deepseek-v4.1-flash',
    '6-7 * magpie/opencode-go/deepseek-v4.1-flash',
    '* * deepseek-account/deepseek-flash',
  ].join('\n')

  assert.equal(hasRoutingComments(commentedText), true)
  assert.equal(hasRoutingComments('* * deepseek-account/deepseek-flash'), false)

  const route = {
    entries: [
      { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash', days: [1, 2, 3, 4, 5], windows: [['12:00', '14:00'], ['18:00', '09:00']] },
      { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash', days: [6, 7] },
      { provider: 'deepseek-account', model: 'deepseek-flash' },
    ],
    ruleText: commentedText,
  }
  assert.deepEqual(validateLogicalModels({ r: route }), [])
  const normalized = normalizeEasyDevConfig({ models: { r: route } })
  assert.equal(normalized.models.r.ruleText, commentedText)
  assert.equal(normalized.models.r.entries.length, 3)
  assert.equal(routeRuleText(normalized.models.r), commentedText)

  const merged = applyStagedPicks({ r: normalized.models.r }, {}, { r: '* * magpie/fallback' })
  assert.equal(hasRoutingComments(merged.models.r.ruleText), true)
  assert.ok(merged.models.r.ruleText.includes('# 1-5 09:00-12:00,14:00-18:00 magpie/opendesign/deepseek-v4.1-flash-1214'))
  assert.equal(merged.models.r.entries.length, 4)
})

test('P0 contracts: runner capabilities, preDevSnapshot, blockedQuestions, friction summary and cross-file lock', async () => {
  const { RUNNER_CAPABILITIES, ROLE_TOOL_ALLOWLISTS } = await import('../plugin/lib/delegation-boundary.js')
  const { capturePreDevSnapshot } = await import('../plugin/lib/git-snapshot.js')
  const { createAuditLog } = await import('../plugin/lib/audit-log.js')

  assert.ok(RUNNER_CAPABILITIES.dsh_subagent && RUNNER_CAPABILITIES.agy)
  assert.equal(RUNNER_CAPABILITIES.agy.resumeMechanism, 'acp_session_resume_or_load')
  assert.equal(await capturePreDevSnapshot('/nonexistent/easydev-path-for-test'), null)

  const log = createAuditLog()
  const ev = log.recordDispatch({
    sessionId: 's1',
    dispatchId: 'child-1',
    trigger: 'delegation',
    role: 'dev',
    provider: 'dsh_subagent',
    model: 'inherit',
    preDevSnapshot: { kind: 'head', ref: 'abc1234', head: 'abc1234', dirty: false },
  })
  assert.equal(ev.kind, 'dispatch')
  assert.equal(ev.dispatchId, 'child-1')
  assert.equal(ev.trigger, 'delegation')
  assert.equal(ev.preDevSnapshot?.ref, 'abc1234')

  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  const agyPanel = readFileSync(join(ROOT, 'client', 'AgyRunsPanel.tsx'), 'utf8')
  const rolesDoc = readFileSync(join(ROOT, 'skills', 'easydev', 'references', 'roles.md'), 'utf8')
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')

  for (const [name, text] of [['AgyRunsPanel.tsx', agyPanel], ['bundle.js', bundle]]) {
    assert.ok(text.includes('可续聊'), `${name} must render 可续聊 badge`)
    assert.ok(text.includes('续聊方式'), `${name} must render 续聊方式 detail`)
    assert.ok(text.includes('待决策问题'), `${name} must render 待决策问题 detail`)
  }

  // Cross-file consistency lock across cordis.patch.yml, delegation-boundary.js and roles.md.
  for (const role of Object.keys(ROLE_TOOL_ALLOWLISTS)) {
    assert.ok(rolesDoc.includes(role), `roles.md should document role ${role}`)
  }
  assert.ok(yaml.includes('delegate_review') && yaml.includes('delegate_dev') && yaml.includes('delegate_design'))
})

test('RoleCard shows an explicit empty placeholder for a concrete DSH provider with inherit/empty model', () => {
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  // A concrete provider with inherit/empty model must select the placeholder
  // instead of silently displaying (and pre-selecting) the first catalog model.
  assert.match(
    roleCard,
    /const dshSelectValue = providerValue === 'inherit'\s*\n\s*\? 'inherit'\s*\n\s*: isDshInherit\s*\n\s*\? ''\s*\n\s*: dshCurrentRouteKey/u,
  )
  assert.equal(roleCard.includes('encodeDshRoute(String(rc.provider ?? \'\'), fallbackDshModel)'), false)
  assert.match(
    roleCard,
    /\{providerValue !== 'inherit' && isDshInherit && \([\s\S]*?<option value="">[\s\S]*?未选择模型（当前为 inherit\/空，请选择具体模型）[\s\S]*?未选择模型（当前厂商目录为空）[\s\S]*?<\/option>[\s\S]*?\)\}/u,
  )
  // The unauthorized-model warning condition stays gated on !isDshInherit.
  assert.match(roleCard, /!isDshInherit && modelsReady && !dshCurrentRouteAuthorized/u)
  assert.ok(bundle.includes('未选择模型（当前为 inherit/空，请选择具体模型）'))
})

test('client compaction: draft keys, snapshot, equivalent drafts, scope resolution and readouts', async () => {
  const helpers = await import('../client/dsh-model-helpers.ts')

  // Draft keys: `<provider>/<model>` keeps model ids that carry `/` intact.
  assert.equal(
    compactionDraftKey('magpie', 'opendesign/deepseek-v4.1-flash'),
    'compaction.magpie/opendesign/deepseek-v4.1-flash',
  )
  assert.deepEqual(parseCompactionDraftKey('compaction.magpie/opendesign/deepseek-v4.1-flash'), {
    provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash',
  })
  assert.equal(parseCompactionDraftKey('workflow.maxActiveShards'), null)
  assert.equal(parseCompactionDraftKey('compaction.magpie/'), null)
  assert.equal(parseCompactionDraftKey('compaction./model'), null)
  assert.equal(parseCompactionDraftKey('compaction.9bad/model'), null)
  assert.deepEqual(numericRuleFor('compaction.magpie/glm-5'), { min: 15, max: 90 })
  assert.equal(numericRuleFor('compaction.magpie/'), null)

  const cfg = {
    roles: {},
    workflow: { defaultDesignRounds: 2, defaultReviewRounds: 2, maxActiveShards: 6 },
    models: {},
    compaction: { modelPolicies: [{ provider: 'magpie', model: 'glm-5', thresholdRatio: 0.55 }] },
  }
  // Invalid/empty drafts block Save and never count as equivalent.
  for (const bad of ['', '10', '91', '55.5', 'abc']) {
    assert.equal(
      isInvalidNumericDraft({ 'compaction.magpie/glm-5': bad }, 'compaction.magpie/glm-5', cfg),
      true,
      `draft ${JSON.stringify(bad)} must be invalid`,
    )
  }
  assert.equal(isInvalidNumericDraft({ 'compaction.magpie/glm-5': '55' }, 'compaction.magpie/glm-5', cfg), false)
  assert.deepEqual(
    listInvalidNumericDrafts({ 'compaction.magpie/glm-5': '10', 'compaction.magpie/glm-5.1': '' }, cfg),
    ['compaction.magpie/glm-5', 'compaction.magpie/glm-5.1'],
  )

  // Snapshot carries compaction and excludes the read-only host fields.
  const base = { roles: {}, workflow: {}, models: {}, compaction: { modelPolicies: [] } }
  assert.notEqual(
    helpers.snapshotConfig({ ...base, compaction: { modelPolicies: [{ provider: 'magpie', model: 'glm-5', thresholdRatio: 0.55 }] } }),
    helpers.snapshotConfig(base),
  )
  assert.equal(helpers.snapshotConfig({ ...base, compaction: undefined }), helpers.snapshotConfig(base))
  assert.equal(
    helpers.snapshotConfig({
      ...base,
      routing: { dev: { error: 'x' } },
      compactionSync: { status: 'synced', policyCount: 1 },
    }),
    helpers.snapshotConfig(base),
  )

  // Equivalent drafts compare against the committed effective percentage
  // (host materialization rules: override ?? recommendation on a usable catalog
  // window, preset fallback otherwise, out-of-catalog override as-is).
  const catalog = [
    { provider: 'magpie', model: 'glm-5', modelName: 'GLM 5', contextWindow: 1_000_000 },
    { provider: 'magpie', model: 'glm-5.1', modelName: 'GLM 5.1', contextWindow: 200_000 },
    { provider: 'magpie', model: 'small', modelName: 'Small', contextWindow: 32_000 },
    { provider: 'magpie', model: 'no-window', modelName: 'No Window' },
  ]
  assert.deepEqual(
    helpers.filterEquivalentDrafts({
      'compaction.magpie/glm-5': '55', // equals the override
      'compaction.magpie/glm-5.1': '68', // equals the recommendation (200K → 0.68)
      'compaction.magpie/unknown': '68', // unknown model → fallback 0.68
      'compaction.magpie/small': '40', // no recommendation → fallback 0.68 → kept
      'compaction.magpie/missing': '',
    }, cfg, catalog),
    { 'compaction.magpie/small': '40', 'compaction.magpie/missing': '' },
  )
  // A catalog model without a usable window keeps the 68% fallback even when an
  // override is stored, so only a draft equal to 68% is redundant there.
  const noWindowCfg = {
    ...cfg,
    compaction: { modelPolicies: [{ provider: 'magpie', model: 'no-window', thresholdRatio: 0.5 }] },
  }
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'compaction.magpie/no-window': '50' }, noWindowCfg, catalog),
    { 'compaction.magpie/no-window': '50' },
  )
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'compaction.magpie/no-window': '68' }, noWindowCfg, catalog),
    {},
  )
  // An out-of-catalog override IS materialized, so it is the committed value.
  const ghostCfg = {
    ...cfg,
    compaction: { modelPolicies: [{ provider: 'offline', model: 'ghost', thresholdRatio: 0.5 }] },
  }
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'compaction.offline/ghost': '50' }, ghostCfg, catalog),
    {},
  )
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'compaction.offline/ghost': '68' }, ghostCfg, catalog),
    { 'compaction.offline/ghost': '68' },
  )
  // Without an override the recommendation decides (1M → 40%).
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'compaction.magpie/glm-5': '40' }, { ...cfg, compaction: { modelPolicies: [] } }, catalog),
    {},
  )
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'compaction.magpie/glm-5': '45' }, { ...cfg, compaction: { modelPolicies: [] } }, catalog),
    { 'compaction.magpie/glm-5': '45' },
  )

  // Scope resolution: core vs aux, direct / auto / inherit / agy.
  const roles = {
    design: { provider: 'magpie', model: 'glm-5', reasoningEffort: 'high' },
    designReview: { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' },
    dev: { provider: 'auto', model: 'route-dev', reasoningEffort: 'high' },
    review: { provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' },
    standaloneReview: { provider: 'magpie', model: 'glm-5', reasoningEffort: 'high' },
    scout: { provider: 'auto', model: 'route-aux', reasoningEffort: 'high' },
    research: { provider: 'agy', model: 'gemini-2.5-pro-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 },
  }
  const models = {
    'route-dev': {
      entries: [
        { provider: 'magpie', model: 'glm-5' },
        { provider: 'magpie', model: 'glm-5.1' },
        { provider: 'agy', model: 'gemini-helium-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 },
      ],
    },
    'route-aux': { entries: [{ provider: 'magpie', model: 'glm-5.1' }] },
    'route-agy': { entries: [{ provider: 'agy', model: 'gemini-helium-high', reasoningEffort: 'inherit', totalTimeoutSec: 1200 }] },
  }
  const core = helpers.resolveCompactionScopeModels({ scope: 'core', roles, models })
  assert.equal(core.scope, 'core')
  assert.equal(core.hasInherit, true)
  assert.equal(core.hasAgy, true)
  assert.deepEqual(core.directModels.map(item => `${item.provider}/${item.model}:${item.role}`), [
    'magpie/glm-5:design',
    'magpie/glm-5.1:dev',
  ])
  const aux = helpers.resolveCompactionScopeModels({ scope: 'aux', roles, models })
  assert.equal(aux.hasInherit, false)
  assert.equal(aux.hasAgy, true)
  assert.deepEqual(aux.directModels.map(item => `${item.provider}/${item.model}:${item.role}`), [
    'magpie/glm-5.1:scout',
  ])
  const allAgyAux = helpers.resolveCompactionScopeModels({
    scope: 'aux',
    roles: { scout: { provider: 'agy', model: '' }, research: { provider: 'agy', model: '' } },
    models,
  })
  assert.deepEqual(allAgyAux.directModels, [])
  assert.equal(allAgyAux.hasAgy, true)
  assert.equal(allAgyAux.hasInherit, false)

  // Table rows: catalog models + direct models + out-of-catalog overrides.
  // A stored override on a catalog model without a usable window is NOT
  // materialized: the row shows the 68% fallback and stays non-editable while
  // keeping `overrideRatio` for display/removal. An out-of-catalog override is
  // materialized as-is and is what the row shows.
  const overrides = [
    { provider: 'offline', model: 'ghost', thresholdRatio: 0.5 },
    { provider: 'magpie', model: 'no-window', thresholdRatio: 0.5 },
    // An editable row's override is materialized, so it wins over the recommendation.
    { provider: 'magpie', model: 'glm-5', thresholdRatio: 0.55 },
  ]
  const coreRows = helpers.buildCompactionRows({ directModels: core.directModels, catalog, overrides, includeCatalog: true })
  const editable = coreRows.filter(row => row.editable)
  assert.deepEqual(editable.map(row => `${row.provider}/${row.model}`), ['magpie/glm-5', 'magpie/glm-5.1'])
  assert.equal(editable[0].recommendedRatio, 0.4)
  assert.equal(editable[0].overrideRatio, 0.55)
  assert.equal(editable[0].effectiveRatio, 0.55, 'an editable row uses override ?? recommendation')
  assert.equal(editable[0].inCatalog, true)
  assert.ok(editable[0].roles.includes('设计'))
  assert.equal(editable[1].recommendedRatio, 0.68)
  const readOnly = coreRows.filter(row => !row.editable)
  assert.deepEqual(
    readOnly.map(row => `${row.provider}/${row.model}`),
    ['magpie/no-window', 'magpie/small', 'offline/ghost'],
  )
  assert.equal(readOnly.every(row => row.recommendedRatio === null), true)
  const rowOf = (rows, provider, model) => rows.find(row => row.provider === provider && row.model === model)
  const noWindowRow = rowOf(coreRows, 'magpie', 'no-window')
  assert.equal(noWindowRow.inCatalog, true)
  assert.equal(noWindowRow.editable, false)
  assert.equal(noWindowRow.effectiveRatio, 0.68, 'catalog model without a window keeps the 68% fallback')
  assert.equal(noWindowRow.overrideRatio, 0.5, 'the stored override stays available for display/removal')
  const smallRow = rowOf(coreRows, 'magpie', 'small')
  assert.equal(smallRow.inCatalog, true)
  assert.equal(smallRow.effectiveRatio, 0.68)
  const ghostRow = rowOf(coreRows, 'offline', 'ghost')
  assert.equal(ghostRow.inCatalog, false)
  assert.equal(ghostRow.editable, false)
  assert.equal(ghostRow.effectiveRatio, 0.5, 'an out-of-catalog override is materialized as the effective value')
  assert.equal(ghostRow.overrideRatio, 0.5)
  // Aux rows never pull in the whole catalog: only its own direct models.
  const auxRows = helpers.buildCompactionRows({ directModels: aux.directModels, catalog, overrides })
  assert.deepEqual(auxRows.map(row => `${row.provider}/${row.model}`), ['magpie/glm-5.1'])

  // RoleCard readouts.
  const readout = args => helpers.resolveRoleCompactionReadout({ dshCatalog: catalog, models, ...args })
  assert.deepEqual(readout({ roleConfig: { provider: 'agy', model: '' } }), { kind: 'agy', text: '自动压缩：由 agy 宿主管理' })
  assert.deepEqual(readout({ roleConfig: { provider: 'inherit', model: 'inherit' } }), { kind: 'inherit', text: '自动压缩：跟随主会话模型' })
  assert.deepEqual(readout({ roleConfig: { provider: 'magpie', model: 'glm-5' } }), { kind: 'model', text: '自动压缩：40%（≈ 400K，推荐）' })
  assert.deepEqual(
    readout({ roleConfig: { provider: 'magpie', model: 'glm-5' }, overrides: [{ provider: 'magpie', model: 'glm-5', thresholdRatio: 0.55 }] }),
    { kind: 'model', text: '自动压缩：55%（≈ 550K，已自定义）' },
  )
  assert.deepEqual(readout({ roleConfig: { provider: 'magpie', model: 'ghost' } }), { kind: 'model', text: '自动压缩：未知窗口（沿用默认 68%）' })
  assert.deepEqual(readout({ roleConfig: { provider: 'magpie', model: 'small' } }), { kind: 'model', text: '自动压缩：未知窗口（沿用默认 68%）' })
  // Catalog model without a usable window: a stored override is not materialized,
  // so the readout still shows the 68% fallback rather than 「已自定义」.
  assert.deepEqual(
    readout({
      roleConfig: { provider: 'magpie', model: 'no-window' },
      overrides: [{ provider: 'magpie', model: 'no-window', thresholdRatio: 0.5 }],
    }),
    { kind: 'model', text: '自动压缩：未知窗口（沿用默认 68%）' },
  )
  // Out-of-catalog override IS materialized → shown as the custom value.
  assert.deepEqual(
    readout({
      roleConfig: { provider: 'offline', model: 'ghost' },
      overrides: [{ provider: 'offline', model: 'ghost', thresholdRatio: 0.5 }],
    }),
    { kind: 'model', text: '自动压缩：50%（已自定义）' },
  )
  assert.deepEqual(readout({ roleConfig: { provider: 'auto', model: 'route-single' } }), { kind: 'auto-models', text: '自动压缩：按路由生效模型（0 个 DSH 模型，见下方阈值表）' })
  assert.deepEqual(
    readout({ roleConfig: { provider: 'auto', model: 'route-aux' } }),
    { kind: 'auto-model', text: '自动压缩：68%（≈ 136K，推荐）' },
  )
  assert.deepEqual(
    readout({ roleConfig: { provider: 'auto', model: 'route-dev' } }),
    { kind: 'auto-models', text: '自动压缩：按路由生效模型（2 个 DSH 模型，见下方阈值表）' },
  )
  assert.deepEqual(
    readout({ roleConfig: { provider: 'auto', model: 'route-agy' } }),
    { kind: 'auto-agy', text: '自动压缩：由 agy 宿主管理（按模型路由）' },
  )
  assert.deepEqual(readout({ roleConfig: undefined }), { kind: 'unknown', text: '' })

  // Source + bundle contracts: both sections render CompactionSection and the
  // role card carries the dedicated read-only row.
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  const section = readFileSync(join(ROOT, 'client', 'CompactionSection.tsx'), 'utf8')
  const stylesSource = readFileSync(join(ROOT, 'client', 'styles.ts'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  assert.match(settings, /import \{ CompactionSection \} from '\.\/CompactionSection\.tsx'/u)
  assert.match(settings, /<CompactionSection\s+scope="core"/u)
  assert.match(settings, /<CompactionSection\s+scope="aux"/u)
  assert.match(settings, /filterEquivalentDrafts\(latestDraftsRef\.current, currentConfig, dshCatalog\)/u)
  assert.match(settings, /compaction: submitted\.compaction \?\? \{ modelPolicies: \[\] \}/u)
  assert.ok(!/saveConfig\(\{[\s\S]{0,200}(routing|compactionSummary|compactionSync)/u.test(settings), 'config/save must never send read-only compaction fields')
  // The read-only compaction summary was removed Host-side: the client no
  // longer consumes or types it, and `config/get` / `config/save` carry only
  // `routing` (plus `compactionSync` on save).
  const clientTypes = readFileSync(join(ROOT, 'client', 'types.ts'), 'utf8')
  assert.equal(settings.includes('compactionSummary'), false, 'RoleModelSettings.tsx must not reference compactionSummary')
  assert.equal(clientTypes.includes('CompactionSummaryEntry'), false, 'client/types.ts must not declare CompactionSummaryEntry')
  assert.ok(clientTypes.includes('CompactionSyncResult'), 'compactionSync result type must stay')
  assert.match(roleCard, /compactionReadout && \(\s*\n\s*<p className="easydev-card-compaction">\{compactionReadout\}<\/p>/u)
  assert.ok(!roleCard.includes("easydev-inline-note easydev-card-compaction"), 'the card readout must not reuse the inline-note class')
  assert.match(section, /data-compaction-scope=\{scope\}/u)
  assert.match(section, /data-compaction-row=\{`\$\{row\.provider\}\/\$\{row\.model\}`\}/u)
  assert.match(section, /aria-label=\{`上下文压缩阈值 \$\{row\.provider\}\/\$\{row\.model\}`\}/u)
  assert.match(section, /与核心场景共用同一批模型阈值（共 \$\{sharedRows\.length\} 个，已自定义 \$\{sharedOverrideCount\} 个），展开可在此直接修改/u)
  assert.match(section, /当前辅助角色均使用 Antigravity \(agy\)，上下文压缩由 agy 宿主管理。/u)
  assert.match(section, /缺少窗口信息或窗口 ≤ 64K，沿用预设默认 68%/u)
  assert.match(section, /按模型（provider\/model）全局生效，所有使用该模型的角色与主会话共用同一阈值；保存后对新会话生效，进行中的会话保持旧阈值。/u)
  assert.match(section, /恢复推荐/u)
  // Read-only rows keep a removal entry and explain why the value is inactive.
  assert.match(section, /移除覆盖/u)
  assert.match(section, /不在当前模型目录（恢复上线后按此阈值生效）/u)
  assert.match(section, /已保存的自定义值未生效/u)
  assert.match(
    section,
    /!row\.editable && row\.overrideRatio !== null && !row\.inCatalog && \([\s\S]{0,120}OUT_OF_CATALOG_NOTE/u,
  )
  assert.match(
    section,
    /!row\.editable && \(row\.inCatalog \|\| row\.overrideRatio === null\) && \([\s\S]{0,120}NO_WINDOW_NOTE/u,
  )
  assert.ok(
    section.includes("!row.editable && row.inCatalog && row.overrideRatio !== null"),
    'an inactive stored override on a catalog row must be called out',
  )
  for (const [name, text] of [['styles.ts', stylesSource], ['bundle.js', bundle]]) {
    for (const marker of ['.easydev-compaction {', '.easydev-compaction-row {', '.easydev-compaction-shared {', '.easydev-card > .easydev-card-compaction {']) {
      assert.ok(text.includes(marker), `${name} must carry ${marker}`)
    }
  }
  for (const marker of ['上下文压缩阈值', '恢复推荐', '移除覆盖', 'easydev-card-compaction', 'easydev-compaction-shared']) {
    assert.ok(bundle.includes(marker), `generated bundle must carry ${marker}`)
  }
})
