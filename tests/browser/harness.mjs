#!/usr/bin/env node
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { normalizeEasyDevConfig } from '../../plugin/config.js'
import { createModelCatalog } from '../../plugin/lib/model-catalog.js'
import { registerAgyFeed } from '../../plugin/lib/agy/index.js'
import { registerTodoFeed } from '../../plugin/lib/todo-feeds.js'
import { createSettingsRpcHandler } from '../../plugin/settings-rpc.js'
import { compareVersions } from '../../plugin/lib/update-check.js'

const BROWSER_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(BROWSER_DIR, '../..')
const BUNDLE_PATH = join(PACKAGE_ROOT, 'client', 'bundle.js')
const LOOPBACK = '127.0.0.1'

// `contextWindow` drives the per-model compaction recommendation
// (`recommendThresholdRatio`): 200K → 68%, 1M → 40%, 1.05M → 38%.
const CATALOG_GROUPS = [
  { id: 'deepseek-account', name: 'DeepSeek 官方', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 200000, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] },
  { id: 'magpie', name: 'Magpie', models: [{ id: 'opendesign/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', contextWindow: 1000000 }, { id: 'opendesign/kimi-k3.2-flash', name: 'Kimi K3.2 Flash', contextWindow: 1050000 }] },
]

/**
 * Fake `preset-easydev` declaration mirroring the real `cordis.patch.yml`
 * entry (compaction-basic inside the `compaction` group with its siblings).
 * The drift guard below keeps the fixture aligned with the shipped patch.
 */
const PRESET_INHERITED = () => ({
  id: 'easydev',
  name: 'EasyDev',
  description: '全栈工程模式：侦察 / 设计 / 开发 / 审查 / 调研 5 角色隔离协作，支持多模型分时路由与安全护栏。',
  order: 4.5,
  plugins: [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a software engineer assistant in EasyDev full-stack mode.', complete: true } },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.68 } },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
      ],
    },
    {
      id: 'easydev-runtime',
      name: 'cordis:group',
      group: true,
      isolate: { easydevService: true },
      config: [{ id: 'easydev-service', name: '@local/easydev/easydev-service' }],
    },
  ],
})

const PATCH_YAML = readFileSync(join(PACKAGE_ROOT, 'cordis.patch.yml'), 'utf8')
if (!/id: compaction-basic\n\s+name: '@deepseek-ai\/dsh-compaction-basic'\n\s+config:\n\s+thresholdRatio: 0\.68/u.test(PATCH_YAML)) {
  throw new Error('tests/browser/harness.mjs: cordis.patch.yml compaction-basic fixture drifted (expected thresholdRatio: 0.68)')
}

export async function loadPlaywright() {
  try { return await import('playwright-core') } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find package 'playwright-core'/u.test(String(err))) {
      console.error('Missing browser test dependencies. Run:\n  npm --prefix tests/browser install')
      process.exit(1)
    }
    throw err
  }
}

async function buildReactShim() {
  const { build } = await import('esbuild')
  const res = await build({
    stdin: {
      contents: "import * as React from 'react'\nimport { createRoot } from 'react-dom/client'\nwindow.__EASYDEV_REACT__ = React\nwindow.__EASYDEV_REACT_DOM__ = { createRoot }",
      resolveDir: BROWSER_DIR,
      loader: 'js',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2020', logLevel: 'silent',
  })
  return res.outputFiles[0].text
}

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>EasyDev Browser Harness</title><style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#fff;color:#1f2328}
.bar{display:flex;gap:8px;align-items:center;padding:10px 16px;border-bottom:1px solid #d0d7de;background:#f6f8fa}
.bar button{padding:4px 10px;cursor:pointer}.bar button[aria-pressed="true"]{font-weight:700}
#root{max-width:960px;margin:0 auto;padding:16px}
</style></head><body>
<nav class="bar">
  <button data-panel="settings">设置页</button><button data-panel="todo-dock">任务 Dock</button><button data-panel="agy">Agy 运行</button>
  <span style="margin-left:auto">会话:</span><button data-session="session-A">session-A</button><button data-session="session-B">session-B</button>
</nav><main id="root"></main>
<script src="/react-shim.js"></script>
<script>const loaded=[];window.__ModuleLoader__={load(d){loaded.push(d)}};</script>
<script src="/bundle.js"></script>
<script>
const React=window.__EASYDEV_REACT__,{createRoot}=window.__EASYDEV_REACT_DOM__,slotsMap=new Map();
const post=(u,b)=>fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(r=>r.json());
const ctx={
  slots:{inject(_n,cb){return cb()},register(def,Comp){
    // Key by slot name + id: the session panel and the composer dock each host
    // several registrations, so a loose fallback would overwrite a sibling.
    const k=def.name==='plugins.bundle.config'?'settings'
      :def.name==='conversation.session.panel.section'?(def.id==='easydev-agy'?'agy':null)
      :def.name==='conversation.input.dock'?(def.id==='easydev-todo-dock'?'todo-dock':null)
      :null;
    if(!k)return()=>{};
    slotsMap.set(k,Comp);return()=>slotsMap.delete(k)
  }},
  connection:{rpc:{call:(channel,method,payload)=>post('/rpc',{channel,method,payload})}},
};
loaded[0].factory(n=>{if(n==='react')return React;throw new Error('unexpected require: '+n)}).apply(ctx);
const qs=new URLSearchParams(location.search),st={panel:qs.get('panel')||'settings',sessionId:qs.get('session')||'session-A'},root=createRoot(document.getElementById('root'));
function render(){
  document.querySelectorAll('[data-panel]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.panel===st.panel)));
  document.querySelectorAll('[data-session]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.session===st.sessionId)));
  const C=slotsMap.get(st.panel),el=C?React.createElement(C,{sessionId:st.sessionId}):null;
  // The dock sits inside the host composer stack (flex column, gap 6px) right
  // above the composer card; the fake stack supplies the same custom properties
  // ConversationContent declares so the official card geometry is exercised.
  root.render(st.panel==='todo-dock'
    ?React.createElement('div',{className:'fake-composer-stack',style:{display:'flex',flexDirection:'column',gap:'6px','--dsh-composer-side-clearance':'16px','--dsh-composer-dock-inset':'8px','--dsh-composer-card-max-width':'912px'}},
      el,React.createElement('div',{className:'fake-composer-card',style:{height:'48px',background:'#eee'}}))
    :el);
}
document.querySelectorAll('[data-panel]').forEach(b=>b.addEventListener('click',()=>{st.panel=b.dataset.panel;render()}));
document.querySelectorAll('[data-session]').forEach(b=>b.addEventListener('click',()=>{st.sessionId=b.dataset.session;render()}));
render();
</script></body></html>`

async function readJson(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

const EMPTY_TODO_SNAPSHOT = Object.freeze({
  version: 0,
  nextSeq: 1,
  updatedAt: null,
  items: [],
  summary: { total: 0, pending: 0, inProgress: 0, blocked: 0, done: 0, skipped: 0, activeRuns: 0, failedItems: 0 },
})

/**
 * Mirror the Host's `update/check` derivation: `hasUpdate` compares the manifest
 * against the installed version (falling back to the running one) and
 * `restartRequired` is true when the installed version is strictly newer than
 * the running version. Malformed fixtures stay quiet instead of throwing.
 */
function deriveUpdateState(state) {
  const installed = typeof state.installed === 'string' ? state.installed : ''
  const current = typeof state.current === 'string' ? state.current : ''
  const latest = typeof state.latest === 'string' && state.latest !== '' ? state.latest : null
  const baseline = installed !== '' ? installed : current
  let hasUpdate = false
  let restartRequired = false
  try {
    hasUpdate = latest !== null && baseline !== '' && compareVersions(latest, baseline) > 0
    restartRequired = installed !== '' && current !== '' && compareVersions(installed, current) > 0
  } catch {
    // A fixture with a non-version string: keep the conservative defaults.
  }
  return { ...state, installed, latest, hasUpdate, restartRequired }
}

export async function startHarness({ initialConfig = {}, agyRuns = {}, todos = {}, update = {}, runUpdate } = {}) {
  let config = normalizeEasyDevConfig(initialConfig)
  const agyState = new Map(Object.entries(structuredClone(agyRuns)))
  const todoState = new Map(Object.entries(structuredClone(todos)))
  const agyListCalls = []
  const todoGetCalls = []
  let rpcFault = null
  let updateState = deriveUpdateState({
    current: '0.33.1',
    installed: '',
    latest: '0.33.1',
    checkedAt: 42,
    ...update,
  })
  const updateRunCalls = []
  // Live in-flight flag: `update/check` reports it as `updating` (like the real
  // Host) so a card remounted while the run is pending recovers its busy state.
  let updateInFlight = false

  // Fake `configEditor` for the preset-easydev compaction sync: `configuration()`
  // reports the preset row (`inherited` = bundle baseline, `entry.options.config`
  // = current declaration) and `edit(entry, change)` records + applies the new
  // declaration, mirroring how the settings card materializes `modelPolicies`.
  const presetInherited = PRESET_INHERITED()
  let presetOverride = null
  const presetEdits = []
  const currentPresetDeclaration = () => presetOverride ?? presetInherited
  const configEditor = {
    configuration() {
      return [{
        entry: {
          options: {
            id: 'preset-easydev',
            name: '@local/easydev/presets/easydev',
            config: structuredClone(currentPresetDeclaration()),
          },
        },
        inherited: structuredClone(presetInherited),
        ...(presetOverride ? { override: structuredClone(presetOverride) } : {}),
      }]
    },
    async edit(entry, change) {
      if (entry?.options?.id !== 'preset-easydev') {
        throw new Error(`configEditor cannot locate Loader entry "${entry?.options?.id}"`)
      }
      const latestInherited = structuredClone(presetInherited)
      const current = structuredClone(currentPresetDeclaration())
      const next = typeof change === 'function' ? await change(current, latestInherited) : change
      if (!next || typeof next !== 'object') throw new Error('preset-easydev config must be an object')
      presetEdits.push(structuredClone(next))
      presetOverride = structuredClone(next)
      return next
    },
  }
  const readPresetModelPolicies = () => {
    const declaration = currentPresetDeclaration()
    const group = (declaration?.plugins ?? []).find(item => item?.id === 'compaction')
    const basic = (group?.config ?? []).find(item => item?.id === 'compaction-basic')
    return structuredClone(basic?.config?.modelPolicies ?? [])
  }

  const fakeCtx = {
    easydevConfig: {
      get: () => structuredClone(config),
      updateWithMeta: async next => { config = normalizeEasyDevConfig(next); return { config: structuredClone(config), persisted: true } },
    },
    modelController: { catalog: async () => ({ groups: CATALOG_GROUPS }) },
    subagentModelSelection: { allowedRoutes: () => CATALOG_GROUPS.flatMap(g => g.models.map(m => ({ provider: g.id, model: m.id }))) },
    configEditor,
  }
  const catalog = createModelCatalog(fakeCtx, {
    listAgyModels: async () => ({ available: true, models: ['gemini-2.5-pro-high'], entries: [{ model: 'gemini-2.5-pro-high', label: 'Gemini 2.5 Pro High' }], error: null }),
  })
  const rpcHandler = createSettingsRpcHandler({
    ...catalog,
    checkUpdate: async () => ({ ...structuredClone(updateState), updating: updateInFlight }),
    runUpdate: async () => {
      // Marked before the first await: the moment `runUpdate` is called the
      // Host is in flight, so an `update/check` arriving next sees `updating`.
      updateInFlight = true
      updateRunCalls.push('run')
      try {
        const result = typeof runUpdate === 'function'
          ? await runUpdate(updateState)
          : { status: 'up-to-date', before: updateState.current, after: updateState.current }
        if (result?.status === 'updated') {
          // Mirror the Host: a pnpm update replaces the profile's installed version
          // on disk while the running version stays put, so `installed` moves to
          // the new version and `restartRequired` is re-derived live.
          updateState = deriveUpdateState({
            ...updateState,
            ...(typeof result.after === 'string' && result.after !== '' ? { installed: result.after } : {}),
          })
        }
        return result
      } finally {
        updateInFlight = false
      }
    },
  })

  const disposeFeed = registerAgyFeed({
    async listRuns(sessionId) { agyListCalls.push(sessionId); return structuredClone(agyState.get(sessionId) ?? { running: [], history: [] }) },
    async cancelRun(sessionId, runId) {
      const entry = agyState.get(sessionId)
      const idx = entry?.running?.findIndex(r => r.runId === runId) ?? -1
      if (idx < 0) { const e = new Error(`not found: ${runId}`); e.code = 'AGY_RUN_NOT_FOUND'; throw e }
      const [row] = entry.running.splice(idx, 1)
      entry.history.unshift({ ...row, status: 'canceled', createdAt: row.startedAt, endedAt: Date.now(), durationMs: 1000, errorCode: null, outputSummary: '' })
      return { runId, status: 'canceled', terminal: true, canceled: true }
    },
  })
  const disposeTodoFeed = registerTodoFeed({
    async getSnapshot(sessionId) {
      todoGetCalls.push(sessionId)
      return structuredClone(todoState.get(sessionId) ?? EMPTY_TODO_SNAPSHOT)
    },
  })

  const reactShim = await buildReactShim()
  const server = createServer(async (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (req.method === 'GET' && pathname === '/') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HARNESS_HTML)
    if (req.method === 'GET' && pathname === '/react-shim.js') return res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }).end(reactShim)
    if (req.method === 'GET' && pathname === '/bundle.js') return res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }).end(readFileSync(BUNDLE_PATH, 'utf8'))
    if (req.method === 'POST' && pathname === '/rpc') {
      const body = await readJson(req)
      const fault = rpcFault ? await rpcFault(body.method, body.payload) : null
      if (fault?.delayMs) await new Promise(r => setTimeout(r, fault.delayMs))
      const result = fault?.response ?? await rpcHandler(body.method, body.payload, undefined, { principal: { kind: 'owner' } })
      // A page reload (or a client HMR remount) aborts the old request: never
      // write to a destroyed response, the socket is already gone.
      if (res.destroyed || res.writableEnded) return undefined
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    }
    res.writeHead(404).end('Not Found')
  })

  await new Promise(r => server.listen(0, LOOPBACK, r))
  const { port } = server.address()
  return {
    url: `${'http:'}//${LOOPBACK}:${port}`,
    getConfig: () => structuredClone(config),
    getPresetDeclaration: () => structuredClone(currentPresetDeclaration()),
    getPresetModelPolicies: readPresetModelPolicies,
    getPresetEdits: () => structuredClone(presetEdits),
    getAgyListCalls: () => [...agyListCalls],
    getTodoCalls: () => [...todoGetCalls],
    getUpdateState: () => structuredClone(updateState),
    getUpdateRunCalls: () => [...updateRunCalls],
    setAgyRuns: (sessionId, snapshot) => {
      if (snapshot === undefined) agyState.delete(sessionId)
      else agyState.set(sessionId, structuredClone(snapshot))
    },
    setTodoSnapshot: (sessionId, snapshot) => {
      if (snapshot === undefined) todoState.delete(sessionId)
      else todoState.set(sessionId, structuredClone(snapshot))
    },
    setRpcFault: fn => { rpcFault = fn },
    async close() { disposeFeed(); disposeTodoFeed(); await new Promise(r => server.close(r)) },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const headed = process.argv.includes('--headed')
  const { chromium } = await loadPlaywright()
  const harness = await startHarness()
  const browser = await chromium.launch({ channel: 'chrome', headless: !headed })
  const page = await browser.newPage()
  await page.goto(harness.url)
  console.log(`EasyDev browser harness ready at ${harness.url} (${headed ? 'headed' : 'headless'})`)
  const shutdown = async () => { await browser.close().catch(() => {}); await harness.close(); process.exit(0) }
  browser.on('disconnected', shutdown)
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
