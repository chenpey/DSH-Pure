#!/usr/bin/env node
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { normalizeEasyDevConfig } from '../../plugin/config.js'
import { createModelCatalog } from '../../plugin/lib/model-catalog.js'
import { registerAgyFeed } from '../../plugin/lib/agy-feeds.js'
import { registerTodoFeed } from '../../plugin/lib/todo-feeds.js'
import { createSettingsRpcHandler } from '../../plugin/settings-rpc.js'

const BROWSER_DIR = dirname(fileURLToPath(import.meta.url))
const BUNDLE_PATH = join(resolve(BROWSER_DIR, '../..'), 'client', 'bundle.js')
const LOOPBACK = '127.0.0.1'

const CATALOG_GROUPS = [
  { id: 'deepseek-account', name: 'DeepSeek 官方', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] },
  { id: 'magpie', name: 'Magpie', models: [{ id: 'opendesign/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214' }, { id: 'opendesign/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' }] },
]

const DEFAULT_AUDITS = {
  'session-A': { tokenSource: 'mock-session-A', turnsCount: 3, tokenUsage: { inputTokens: 12345, cachedInputTokens: 4000, cacheWriteTokens: 0, outputTokens: 890 }, mainTools: { totalCalls: 4, totalErrors: 0, totalDurationMs: 210 }, byRole: {}, delegations: [], agy: { total: 0, running: 0, completed: 0, canceled: 0, failed: 0 } },
  'session-B': { tokenSource: 'mock-session-B', turnsCount: 1, tokenUsage: { inputTokens: 999, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 111 }, mainTools: { totalCalls: 1, totalErrors: 0, totalDurationMs: 50 }, byRole: {}, delegations: [], agy: { total: 0, running: 0, completed: 0, canceled: 0, failed: 0 } },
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
/* ?layout=panel mimics the DSH Session panel: one scrolling aside with direct
   section children (same class-level specificity as the host CSS), so the
   audit section's sticky rule can be exercised against the real structure. */
#dsh-panel{display:none}
body[data-layout="panel"] #root{display:none}
body[data-layout="panel"] #dsh-panel{display:block;margin:12px}
.panel{position:relative;box-sizing:border-box;width:320px;height:420px;overflow-y:auto;overscroll-behavior:contain;padding:6px 8px;border-right:2px solid transparent;border-radius:16px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 4px 16px rgba(0,0,0,.12)}
.section{position:relative;padding:4px 0 6px}
.panel > .section + .section{margin-top:2px;padding-top:8px;border-top:.5px solid rgba(0,0,0,.12)}
.mock-rows{display:flex;flex-direction:column;gap:6px}
.mock-row{display:flex;align-items:center;height:36px;padding:0 8px;border:1px solid rgba(0,0,0,.08);border-radius:8px;background:#fafafa;font-size:12px}
</style></head><body>
<nav class="bar">
  <button data-panel="settings">设置页</button><button data-panel="todo">任务进度</button><button data-panel="audit">上下文审计</button><button data-panel="agy">Agy 运行</button>
  <span style="margin-left:auto">会话:</span><button data-session="session-A">session-A</button><button data-session="session-B">session-B</button>
</nav><main id="root"></main>
<aside class="panel" data-session-panel="docked" id="dsh-panel">
  <section class="section" data-session-panel-section="easydev-todo"><div class="mock-rows" id="mock-todo-rows"></div></section>
  <section class="section" data-session-panel-section="easydev-agy"><div class="mock-rows" id="mock-agy-rows"></div></section>
  <section class="section" data-session-panel-section="easydev"></section>
</aside>
<script src="/react-shim.js"></script>
<script>const loaded=[];window.__ModuleLoader__={load(d){loaded.push(d)}};</script>
<script src="/bundle.js"></script>
<script>
const React=window.__EASYDEV_REACT__,{createRoot}=window.__EASYDEV_REACT_DOM__,slotsMap=new Map();
const post=(u,b)=>fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(r=>r.json());
const ctx={
  slots:{inject(_n,cb){return cb()},register(def,Comp){const k=def.name==='plugins.bundle.config'?'settings':(def.id==='easydev-todo'?'todo':(def.id==='easydev'?'audit':'agy'));slotsMap.set(k,Comp);return()=>slotsMap.delete(k)}},
  connection:{rpc:{call:(channel,method,payload)=>post('/rpc',{channel,method,payload})}},
  remote:{commands:{execute:(sessionId,line)=>post('/command',{sessionId,line})}},
};
loaded[0].factory(n=>{if(n==='react')return React;throw new Error('unexpected require: '+n)}).apply(ctx);
const qs=new URLSearchParams(location.search),layout=qs.get('layout')==='panel'?'panel':'page',st={panel:qs.get('panel')||(layout==='panel'?'audit':'settings'),sessionId:qs.get('session')||'session-A'},root=createRoot(layout==='panel'?document.querySelector('[data-session-panel-section="easydev"]'):document.getElementById('root'));
if(layout==='panel'){
  document.body.dataset.layout='panel';
  for(const [hostId,prefix] of [['mock-todo-rows','任务行'],['mock-agy-rows','运行行']]){
    const host=document.getElementById(hostId);
    for(let i=1;i<=6;i+=1){const row=document.createElement('div');row.className='mock-row';row.textContent=prefix+' '+i;host.appendChild(row)}
  }
}
function render(){
  document.querySelectorAll('[data-panel]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.panel===st.panel)));
  document.querySelectorAll('[data-session]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.session===st.sessionId)));
  const C=slotsMap.get(st.panel);root.render(C?React.createElement(C,{sessionId:st.sessionId}):null);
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

export async function startHarness({ initialConfig = {}, audits = DEFAULT_AUDITS, agyRuns = {}, todos = {}, update = {} } = {}) {
  let config = normalizeEasyDevConfig(initialConfig)
  const auditMap = new Map(Object.entries(structuredClone(audits)))
  const agyState = new Map(Object.entries(structuredClone(agyRuns)))
  const todoState = new Map(Object.entries(structuredClone(todos)))
  const agyListCalls = []
  const todoGetCalls = []
  let rpcFault = null

  const fakeCtx = {
    easydevConfig: {
      get: () => structuredClone(config),
      updateWithMeta: async next => { config = normalizeEasyDevConfig(next); return { config: structuredClone(config), persisted: true } },
    },
    modelController: { catalog: async () => ({ groups: CATALOG_GROUPS }) },
    subagentModelSelection: { allowedRoutes: () => CATALOG_GROUPS.flatMap(g => g.models.map(m => ({ provider: g.id, model: m.id }))) },
  }
  const catalog = createModelCatalog(fakeCtx, {
    listAgyModels: async () => ({ available: true, models: ['gemini-2.5-pro-high'], entries: [{ model: 'gemini-2.5-pro-high', label: 'Gemini 2.5 Pro High' }], error: null }),
  })
  const rpcHandler = createSettingsRpcHandler({
    ...catalog,
    checkUpdate: async () => ({ current: '0.33.1', latest: '0.33.1', hasUpdate: false, checkedAt: 42, ...update }),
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
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    }
    if (req.method === 'POST' && pathname === '/command') {
      const { sessionId } = await readJson(req)
      const data = auditMap.get(sessionId)
      const env = data
        ? { ok: true, value: { commandId: 'cmd-1', result: { kind: 'success', text: JSON.stringify({ schemaVersion: 1, ok: true, data }) } } }
        : { ok: false, error: { code: 'session/agent-busy', message: 'session/agent-busy: busy' } }
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(env))
    }
    res.writeHead(404).end('Not Found')
  })

  await new Promise(r => server.listen(0, LOOPBACK, r))
  const { port } = server.address()
  return {
    url: `${'http:'}//${LOOPBACK}:${port}`,
    getConfig: () => structuredClone(config),
    getAgyListCalls: () => [...agyListCalls],
    getTodoCalls: () => [...todoGetCalls],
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
