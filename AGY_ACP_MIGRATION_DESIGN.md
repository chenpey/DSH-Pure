# DSH-Pure `agy acp` 迁移：方案分析与详细设计

> 本文件是 `AGY_ACP_MIGRATION_PLAN.md` 的**分析 + 详细设计**落地版。
> 所有关于 `agy` 协议的结论均来自本机 `agy 1.6.4` 的实测探针（见 §1），非推测。

---

## 1. 实测基线（`agy 1.6.4` / ACP protocolVersion 1）

探针结论（本机真实运行，非文档推断）：

| 项 | 实测结果 |
| :--- | :--- |
| `agy acp` 存在 | ✅ `--sandbox --process-per-session --login --add-dir --agent --stdio` 等 flag 均存在 |
| `initialize` | 返回 `protocolVersion:1`、`agentCapabilities.{loadSession,sessionCapabilities{resume,close,load,list,...},promptCapabilities,mcpCapabilities,auth}`、`authMethods[3]`、`agentInfo{name:"Antigravity ACP Server",version:"1.6.4"}` |
| `session/new` | 入参 `{cwd, mcpServers:[]}`；返回 `sessionId`、`models.{availableModels,currentModelId}`、`modes.{currentModeId,availableModes}`、`configOptions[3]` |
| `configOptions` | `model`(select，值为 base slug，如 `gemini-4-neon`)、`thought_level`(select，`low/medium/high/xhigh`)、`mode`(select，`default/accept-edits/auto/plan`) |
| `session/set_config_option` | 入参 `{sessionId, configId, value}`；未知 `configId` → 错误 `-32602 "Unknown config option: X"` |
| 模型 tier 语义 | `set_config_option(model, "gemini-4-hydrogen-high")` 被自动拆解为 `model=gemini-4-hydrogen` + `thought_level=high`（**复合 slug 可直接下发**） |
| tier 可用性随模型变化 | `claude-opus-5-5` 的 `thought_level` 选项收缩为 `[low,medium,high]`（无 `xhigh`） |
| `session/set_model` / `session/set_mode` | 均可用（`set_model` 返回 `{}`，`set_config_option` 返回完整 `configOptions`） |
| `session/load` | 可用，返回完整 session 元信息（支持多轮复用）；**先把整段历史以 `session/update` 在响应之前回放**（`user_message_chunk` / `agent_message_chunk` / `tool_call`） |
| `session/resume` | 可用（`agentCapabilities.sessionCapabilities.resume`），入参同 load `{sessionId, cwd, mcpServers:[]}`，返回同 load；**不回放历史**，跨进程记忆保留（实测第 2 轮正确复述第 1 轮令牌） |
| `session/load` 未知会话 | JSON-RPC 错误 `-32002 "Session not found: <id>"`；`-32002` 是通用 ResourceNotFound，仅当报文含 `session` 且处于续聊上下文才映射为 `AGY_SESSION_NOT_FOUND`（首轮仍为 `AGY_START_FAILED`） |
| `session/cancel` | 以**通知**（无 id）形式发送，被接受 |
| `session/prompt` 结果 | `{stopReason:"end_turn", usage:{inputTokens,outputTokens,cachedReadTokens,cachedWriteTokens,thoughtTokens,totalTokens}}` |
| `session/update` 通知类型 | `agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`usage_update`、`config_option_update`、`current_mode_update`、`session_info_update`、`available_commands_update` |
| **权限回调** | `session/request_permission` 入参 `{sessionId, toolCall:{toolCallId,name,args,status,kind,title,locations,rawInput,content}, options:[{optionId:"allow",kind:"allow_once"},{optionId:"deny",kind:"reject_once"}]}` |
| 实际工具面 | `read_file`(kind=`read`, rawInput.Path)、`write_file`(kind=`edit`, rawInput.{Path,Content,Overwrite})、`run_command`(kind=`execute`, rawInput.{CommandLine,WaitMsBeforeAsync,toolSummary}) |
| 权限触发条件 | **工作区内读取不触发**；工作区外读取触发；`write_file` 触发；`run_command` 触发。工作区是否在 `~/.gemini/antigravity-cli/settings.json.trustedWorkspaces` 中**不影响** edit/execute 是否触发回调 |
| 拒绝生效 | 回 `deny` 后 `tool_call_update.status="failed"`，**文件未被创建**（`/tmp` 与受信工作区两侧均验证） |
| `--sandbox` 效果 | 不改变回调时机，但拒绝信息更明确（`permission check failed for command ... user denied permission ...`） |
| `agy models` | 输出为 **带 tier 后缀的复合 slug**（`gemini-4-neon-high\tGemini Neon (High)`），23 条 |
| 启动开销 | `initialize` + `session/new` ≈ 0.5s（本地回环） |

---

## 2. 对原方案的分析结论

### 2.1 方向正确、予以保留的部分
1. **走 `agy acp` 而非裸模型代理** —— 符合 Antigravity 合规红线，实测可行。
2. **废除 `runner` 二元结构、统一为 `provider`** —— 目录、配置、UI 三处分裂确实存在（`config.js:56-64`、`client/role-meta.ts:18-26`、`plugin/lib/pureagy-runner.js`），统一后 `PUREAGY_ELIGIBLE_ROLES` / `ROLE_ALLOWED_RUNNERS` 可整体删除。
3. **删除 `agy_run.py` + `/tmp` 目录 + `flock` + `final.json` 轮询** —— 纯 JS + 内存句柄后，`starting` 自愈、`hardDeadlineAt` 磁盘补算、`validateControlledRunDir` 等约 400 行状态机代码可整体消失。
4. **随 `agy_run.py` 删除而根治 `command-guard.js` 的 `grep`/`sed` 误拦** —— 误拦根因确为 `isDirectAgyRunnerBashCommand`（`command-guard.js:119-149`：只读豁免正则不含 `sed`、禁管道/`$`、黑名单含 `-e`），删除规则即根治。
5. **移除 `scripts/sync-review-bar.mjs` + `skills/pureagy/`** —— `review-bar.md` 单一真源。

### 2.2 与原方案不同的 7 处修正（均有实测或代码依据）

#### 修正 1｜`session/request_permission` 是**唯一**的权限边界，`mode` 必须显式钉死为 `default`
原方案只提了"绝不传 `--dangerously-skip-permissions`、始终 `--sandbox`"，**遗漏了 `mode`**。
实测：会话初始 `mode` 来自用户全局设置，`availableModes` 含 `accept-edits` / `auto` / `plan`。
- `accept-edits` = "Approve file edits in the workspace without asking"
- `auto` = "Approve edits and safe commands"
- `plan` 模式会**把文件写到 `~/.gemini/antigravity-cli/brain/<sessionId>/`（工作区外）且不请求权限**

→ **设计新增**：`session/new` 后**必须** `session/set_config_option(mode, 'default')`（并有 `session/set_mode` 兜底），否则只读角色的"只读"承诺不成立。同时权限策略必须对**工作区外任何路径的写请求** fail-closed 拒绝（含 `brain/` 目录）。

#### 修正 2｜`reasoningEffort` 对 `agy` 仍应是「按模型档位」，但**不可硬编码 `inherit` 忽略校验**
原方案要求 `reasoningEffort` 固定规范化为 `'inherit'`。实测：`agy` 的模型是 **(base model) × (thought_level)** 二维，且 `thought_level` 的**可用值随模型收缩**（claude 系无 `xhigh`）。
→ 设计保留 `reasoningEffort: 'inherit'` 的配置语义（因为 tier 已编码在 `agy models` 的复合 slug 中，UI 不重复暴露），但**运行时必须**：
1. 用 `set_config_option(model, slug)` 下发复合 slug；
2. 读取返回的 `configOptions` 得到**实际生效**的 `model` + `thought_level`；
3. 若实际值 ≠ 请求值（如用户选了 `claude-opus-5-5-xhigh` 之类越界档位）→ 记 `warnings` 并在返回结构中暴露 `effectModel` / `effectThoughtLevel`，**不静默降级**。

#### 修正 3｜原方案内部自相矛盾：`workspace-write` 策略要复用 `command-guard.js`，却同时要求 `agy-provider.js` 不依赖 DSH-Pure 业务常量
`plugin/guard/command-guard.js:checkCommand()` 是 DSH-Pure 的业务守卫（含 `.env`/凭据规则、仓内约定）。
→ **设计解法**：`agy-acp-client.js` / `agy-provider.js` 保持**零业务依赖**，权限判定通过**注入的纯函数**完成：
```js
permissionPolicy(toolCall) // (toolCall) => { action:'allow'|'deny', reason? }
```
由 `plugin/lib/agy-permission.js`（DSH-Pure 业务侧）构造，内部按需调用 `command-guard.checkCommand`。
这样"可独立拆包"与"复用仓库守卫"不再冲突。

#### 修正 4｜`writeSet` 对 `agy` 只能软约束 shell，必须显式声明并收紧
原方案 §3.1 说 shell 请求"复用 `checkCommand()` 审核"。但 `checkCommand` 是**危险操作守卫**，不是路径白名单：`echo x > /workspace/外部文件` 不会被它拦。
→ **设计**：
- `readonly` 策略（scout/design/designReview/review/standaloneReview/research）：`execute`/`edit`/`delete`/`move` **一律 Deny**；`read`/`search` 仅放行 `cwd` 内路径。这 6 个角色本就不需要 shell，语义完备。
- `workspace-write` 策略（仅 `dev`）：`edit` 必须落在 `cwd` 内且（若给了 `writeSet`）落在 `writeSet` 白名单内；`execute` 走注入的 `commandCheck`。
- **并在结果与文档中明示**：`agy` 的 `dev` 分片，`writeSet` 对 shell 写入仅软约束（与 `dsh_subagent` 现状一致——后者 `writeSet` 也是 Prompt 级软约束，`role-delegation.js:493-501`）。这是**既有语义的平移**，不是新增劣化。

#### 修正 5｜令牌：`pureagy_wait` / `pureagy_cancel` 更名为 `agy_wait` / `agy_cancel`
原方案给了二选一。选择**直接更名且不留别名**：别名会永久固化"pureagy"概念，且 `cordis.patch.yml:33,145-146` 的 persona 与 `tool-policy.allow` 每会话都会注入 system prompt。更名是机械改动（grep 可穷举）。

#### 修正 6｜业务 Prompt 模板的落位不是 `skills/puredev/references/`，而是 `plugin/lib/prompts/`
`skills/puredev/references/*.md` 是**技能文档**（给人/模型读的规范），运行期 JS 直接读它会把"文档"与"运行时代码"绑死。
→ 放 `plugin/lib/prompts/{common,design,review}-prompt.md`（`package.json#files` 已含 `plugin`），由 `role-delegation.js` 组装成**纯文本**后交给 `agy-provider`。`agy-provider` 不读任何模板。
`review-bar.md` 仍保留 `skills/puredev/references/review-bar.md` 为单一真源，由 `role-delegation.js` 在组装 `review` 提示词时注入（与 `design`/`review` 共用一条路径，`dsh_subagent` 侧**行为不变**）。

#### 修正 7｜状态存储不合并进 `subagent-` 表，而是 `pureagy-` → `agy-` 独立表 + 启动期对账
原方案 §4.4 主张合并到 `subagent-` 表。但 `subagent-` 表被 `agent/created` 真值表（`role-delegation.js:393-424`）按 `childId` 强依赖，合表会引入"agy 运行记录被当成 DSH 子代理"的误判面。
→ **设计**：`pureagy-` 前缀改名 `agy-`，字段大幅精简（不再有 `runDir` / `hardDeadlineAt`），并新增**启动期对账**：插件 `apply()` 时把所有非终态 `agy` 记录置 `failed`（因进程级句柄已随旧实例消失）。这替代了原方案"从磁盘 `final.json` 补算"的全部复杂度。

### 2.3 原方案遗漏的 4 项（设计已补齐）
1. **`available_commands_update` 噪声**：每次 `session/prompt` 后服务端都会推一条含 10+ 斜杠命令的大通知；客户端必须忽略，否则进度/文本聚合会被污染。
2. **服务端→客户端请求必须应答**：任何带 `id` 的未知方法若不应答，`agy` 会挂起。除 `session/request_permission` 外一律回 `-32601 Method not found`。
3. **`stopReason` 语义**：结果不是"成功/失败"布尔，`end_turn`/`cancelled`/`max_tokens`/`refusal` 的映射必须写死（原方案只给了 `status` 枚举，未给映射）。
4. **未登录的可观测点**：`initialize` 在本机已登录时**不会**报错。因此"未登录快速失败"不能只挂在 `initialize`，必须对**任意阶段**的 `-32000` 及 `auth|login|sign in|not logged` 文案做统一识别，并给出可执行提示。

### 2.4 原方案中"无需改动"但实测需小改的 2 处
- `plugin/lib/model-catalog.js`：`models/list` **不能**把 agy 模型并进 `dshCatalog`——`validateDshModelAllowlist()`（`model-catalog.js:409-434`）会拿 `dshCatalog` 校验 `subagentModelSelection` 授权，混入后会污染 DSH 授权判定。改为**并列下发** `agyCatalog`（与 `dshCatalog` 同构）+ `agyStatus`。
- `plugin/policy.js`：`OWN_TOOLS`（`policy.js:16-21`）必须同步更名，否则主会话工具白名单与运行时不一致。

---

## 3. 目标架构（落地版）

```
plugin/role-delegation.js            业务调度（Prompt 组装 / specRef / writeSet / 并发上限 / outOfSpec）
  ├── plugin/config.js               { provider, model, reasoningEffort, totalTimeoutSec? }
  ├── plugin/lib/model-catalog.js    dshCatalog + agyCatalog + agyStatus
  ├── plugin/lib/agy-provider.js     ★零业务★ 运行句柄 / 结果提取 / 等待与取消
  │     ├── plugin/lib/agy-acp-client.js   ★零业务★ ACP v1 JSON-RPC(NDJSON/stdio) + 进程托管
  │     └── (注入) plugin/lib/agy-permission.js  DSH-Pure 业务权限策略（唯一调用 command-guard 处）
  ├── plugin/lib/prompts/*.md        业务提示词模板（仅 agy 路径消费）
  └── provider !== 'agy' ──► subagents.startActivation({ provider:'spawn', ... })（不变）
```

**依赖方向铁律**：`agy-acp-client.js` **只 import `node:*`**；`agy-provider.js` **只 import `node:*` + `./agy-acp-client.js`**（见上方依赖图这一条边）。
（可拆包判据：`grep -n "^import" plugin/lib/agy-acp-client.js` 只出现 `node:` 前缀；`grep -n "^import" plugin/lib/agy-provider.js` 只出现 `node:` 前缀与 `./agy-acp-client.js`。**不得**出现 `plugin/guard/*`、`plugin/config.js`、`plugin/role-delegation.js`、`role-prompt.js`。）

---

## 4. 详细设计

### 4.1 `plugin/lib/agy-acp-client.js`（新增）

#### 导出
```js
export const AGY_ACP_PROTOCOL_VERSION = 1
export function buildAgyEnv(baseEnv = process.env)          // → 净化后的 env 对象
export function classifyAgyError(error)                     // → { code, retryable, message }
export function mapStopReasonToStatus(stopReason, warnings?)// → 'completed'|'canceled'|'failed'（落地时并入本模块）
export function createAgyAcpClient(options)                 // → client
```

#### `buildAgyEnv(baseEnv)`
白名单透传（大小写不敏感匹配）：
`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`TMPDIR`、`TMP`、`TEMP`、`LANG`、`LC_*`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`、`NO_PROXY`、`*_PROXY`、`XDG_*`、以及 win32 的 `SystemRoot`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`COMSPEC`。
**明确剥离**：任何键名匹配 `/(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)(?:$|_)/i` 的变量（先白名单后黑名单，黑名单优先）。

#### `createAgyAcpClient({ cwd, agyBin='agy', args, env, now, logger, onEvent, permissionPolicy, spawn })`
- `args` 默认 `['acp', '--sandbox', '--process-per-session']`。
- `spawn(agyBin, args, { cwd, env: buildAgyEnv(env ?? process.env), stdio:['pipe','pipe','pipe'], detached: process.platform !== 'win32' })`。
- 帧协议：stdout 按 `\n` 切分 → `JSON.parse`；单行上限 `MAX_LINE_BYTES = 8 * 1024 * 1024`，超限 → 销毁并以 `AGY_PROTOCOL_ERROR` 失败。`stderr` 保留 `MAX_STDERR_BYTES = 32 * 1024` 环形尾部。
- 请求：`#request(method, params, { timeoutMs })` → `id` 单调递增，`Map<id, {resolve, reject, timer}>`。
- 服务端→客户端请求（带 `id` 且有 `method`）：
  - `session/request_permission` → `await permissionPolicy(params.toolCall)` → `{ outcome: { outcome:'selected', optionId } }`；`allow` → 选 `kind:"allow_once"` 的 optionId（实测为 `"allow"`），`deny` → 选 `kind:"reject_once"` 的 optionId（实测为 `"deny"`）；策略抛错 → **fail-closed** 选 deny。策略缺省 → deny。统计 `deniedPermissionCount`。
  - 其他任何带 `id` 的方法 → `{ error: { code: -32601, message: 'Method not found' } }`（**必须应答**）。
- 通知（无 `id`）：`session/update` → 归一为内部事件；未知通知忽略。

#### 方法（client 形状）
```js
start({ timeoutMs = 30_000 })
  // initialize → session/new；返回 { sessionId, models, modes, configOptions, authMethods }
setModel(slug)     // set_config_option(model, slug) → { model, thoughtLevel, requested, matched }
setMode(modeId)    // set_config_option(mode, modeId)，失败回退 session/set_mode
prompt(text, { signal }) // 发送 session/prompt，等待最终 result
cancel(reason)     // 发送 session/cancel 通知（不等待）
dispose()          // 关 stdio；可选 kill
// 只读状态
get state() // { sessionId, phase, text, toolCalls[], toolCallCount, deniedPermissionCount, warnings[], lastActivityAt, lastUpdateAt, stderrTail }
```

#### 取消/超时/清理（`cancel()` + `forceKill()`）
1. 发 `session/cancel` 通知（fire-and-forget）。
2. 宽限 `CANCEL_GRACE_MS = 5_000` 等子进程自然退出。
3. 未退出 → `process.kill(-pid, 'SIGTERM')`（`detached` 时按进程组；否则 `child.kill('SIGTERM')`）。
4. 再等 `KILL_GRACE_MS = 2_000` 未退出 → `SIGKILL`。
5. 关闭 stdin/stdout；`unref` 计时器；确保 `child` 的 `exit` 后**清空所有 pending 请求**（reject 为 `AGY_PROCESS_EXITED`），绝不悬挂 Promise。

#### 错误码（`client` 抛出/返回的 `error.code`）
`AGY_SPAWN_FAILED`、`AGY_PROCESS_EXITED`、`AGY_NOT_AUTHENTICATED`、`AGY_PROTOCOL_ERROR`、`AGY_TIMEOUT`、`AGY_CANCELED`、`AGY_RPC_ERROR`（带 `rpcCode`/`rpcMessage`）。

`AGY_NOT_AUTHENTICATED` 判定：RPC error `code === -32000` 或 message 匹配 `/auth(?:enticat|orize)?|log\s*in|sign\s*in|not\s+logged|credential/i`。
用户可见消息固定为：`请先在终端运行 \`agy\` 或 \`agy acp --login\` 完成登录。`

#### `stopReason` → 状态映射
`end_turn` → `completed`；`cancelled`/`canceled` → `canceled`；`max_tokens`/`max_turn_requests`/`refusal` → `failed`；缺省 → `completed`；其他未知 → `failed` 并记 warning。

---

### 4.2 `plugin/lib/agy-provider.js`（新增，零业务）

#### 导出
```js
export const AGY_RUN_DEFAULTS = Object.freeze({ timeoutSec: 1200, minTimeoutSec: 30, maxTimeoutSec: 7200, waitMaxSec: 300, waitDedupMs: 15000, resultMaxBytes: 16384 })
export function extractAgyStructuredOutput(text)   // → { ok, value, error }  (容错 JSON 围栏提取)
export function mapStopReasonToStatus(stopReason)  // → 'completed'|'failed'|'canceled'|'timed_out'
export function createAgyProvider(options)         // → { dispatchAgy, handleAgyWait, handleAgyCancel, handleAgyContinue, validateAgyContinueArgs, listActiveHandles, listRuns, cancelRun, disposeAll, abortAll }
```

**句柄保留策略（落地决定，经两轮审查后定稿）**：运行**结算时立即**从 `listActiveHandles()` 移除（`listActiveHandles()` 只返回非终态句柄），并发槽位立刻释放；已结算句柄**有界保留**在 provider 实例的 Map 中，以支持「终态后再 `agy_wait` 取回结果」与「`agy_cancel` 幂等返回 `idempotent:true`」：
`SETTLED_RETENTION_MS = 10 分钟`、`SETTLED_MAX_HANDLES = 32`（超期或超量按 `settledAt` 从旧到新淘汰，并同步清 `waitDedup`；活跃句柄不参与淘汰）。被淘汰后 `agy_wait` 返回 `AGY_RUN_NOT_FOUND`（文案提示改从审计视图取结果）。启动失败则**物理删除** Map 记录并落库 `failed`。
`shortcut: 32 条 / 10 分钟上限, 若单会话长时间驻留并频繁调度再调参`。

**多轮追问（`agy_continue`，后续增补）**：句柄在 `client.start()` 成功后记下 ACP `sessionId`（`handle.acpSessionId`）；`handleAgyContinue` 校验归属 / 终态 / 会话可达后，复用 `dispatchAgy` 起一个**新 runId + 新子进程**，把 `resumeSessionId` 交给 `createAgyAcpClient`，由 `doStart` 依 `initialize` 通告的 `sessionCapabilities.resume` 决定用 `session/resume` 还是 `session/load`；恢复完成后客户端清空轮次累积器（`session/load` 的回放发生在响应之前，实测 agy 1.6.4），终态 `text` 取 `session/prompt` 的本轮增量。`role` / `mode` / `cwd` / `writeSet` / `roleSlug` / `hasSpecRef` 继承源句柄，`round` 从 1 起逐轮 +1 并在派发回执与终态载荷带 `round` / `continuedFrom`。

#### `createAgyProvider` 注入项
```js
{
  getStore,                 // () => state-store
  now,                      // () => Date.now()
  agyBin = 'agy',
  clientFactory,            // (opts) => client  （测试注入 mock；默认 createAgyAcpClient）
  permissionPolicyFor,      // ({ role, cwd, writeSet }) => (toolCall) => {action, reason}
  makeToolError,            // 复用 role-delegation 的统一错误信封
  makeJsonToolResult,
  resolveWorkspaceCwd,      // 复用 role-delegation 的 cwd 校验
  roleModelOf,              // 复用
  writer: {                 // 结构化提取所需的最小元信息（不含业务常量）
    hasSpecRef, specMode,   // 由 role-delegation 传入
  },
}
```

#### 运行句柄（`Map<runId, handle>`）
```js
handle = {
  runId, role, model, cwd, parentSessionId,
  status: 'running' | 'completed' | 'failed' | 'canceled' | 'timed_out',
  client, deadlineAt, startedAt, settledAt,
  result: null,            // 终态结果对象
  settle(reason),          // 幂等结算：清定时器、写存储、删句柄、释放并发槽
}
```
- `runId = agy-${roleSlug}-${randomUUID()}`，`roleSlug` 取角色 slug（`design` / `design-review` / `standalone-review` / `review` / `dev` / `scout` / `research`）——**不要**用 `mode`，否则 `designReview` 与 `standaloneReview` 在审计里都变成 `agy-review-*` 无法区分。
- 超时由 `setTimeout(deadlineMs)` 驱动，触发 → `client.cancel()` + `forceKill()` → 状态 `timed_out`。
- **句柄必须只在终态结算时从 Map 中删除**，保证 `countActiveShards` 准确。

#### `dispatchAgy({ agent, role, roleCfg, args, promptText, ... })`
1. 校验 `cwd`（`resolveWorkspaceCwd`）、`writeSet`（仅 `dev`）；
2. 写存储 `store.reserveAgyRun({ runId, parentSessionId, role, model, status:'running', createdAt })`；
3. 建 client → `start()` → `setMode('default')` → 若 `roleCfg.model` 非空 `setModel(slug)` → `setTimeout` 死线 → 后台 `client.prompt(promptText)`（**不 await**）；
4. 立即返回 `{ runId, role, model, effectModel, effectThoughtLevel, timeoutSec, hardDeadlineSec }`；
5. 启动失败（spawn/握手/登录/建模失败）→ 存储标 `failed`、删句柄、**释放并发槽**，返回 `makeToolError(..., 'AGY_START_FAILED')` 并附 `info.runId`。

#### `handleAgyWait({ parentSessionId, agent, args })`
- `runId` 必填；`timeoutSec` 夹 `1..300`，默认 `120`。
- 句柄不存在 → `AGY_RUN_NOT_FOUND`；`handle.parentSessionId !== parentSessionId` → `AGY_OWNERSHIP_DENIED`。
- 已结算 → 直接返回终态 payload；否则等待 `Promise.race([settlePromise, sleep(timeoutSec)])`。
- 非终态返回 `{ runId, status:'running', terminal:false, progress:{ elapsedSec, lastActivityAt, toolCallCount, lastToolLabel } }`。
- **15 秒同 `(runId, timeoutSec)` 去重**：窗口按该次等待**起始**时刻计（长超时返回 `running` 后可立即续等；同一 runId 有在途等待时并发重复等待直接去重；已终态则直接返回终态，不被去重遮蔽），去重时返回 `{ deduped:true, hint }`。
- 结果体积预算 **16 KiB**（两级降级：先丢弃重复 `text` 保留 `structured.value`；仍超预算时按需将完整输出落盘至临时目录并返回 `overflowPath`/`overflowBytes`，同时二分截断 `text`）。

#### 终态 payload（统一形状）
```js
{
  runId, status, terminal: true,
  role, model,
  effectModel, effectThoughtLevel,
  ...(errorCode ? { errorCode } : {}), // 空文本结算改判 failed：AGY_TOOL_DENIED / AGY_EMPTY_OUTPUT
  text,                       // 聚合的 agent_message_chunk 文本
  durationMs, toolCallCount, deniedPermissionCount,
  structured: { ok, value?, error? },
  warnings: [...],
  ...(specRef 相关) outOfSpecCount, outOfSpecNotice,
  ...(mode === 'design' && status === 'completed' ? { nextRequiredStep: 'delegate_review(stage:"design")' } : {}),
  ...(mode === 'dev' ? { nextRequiredStep: 'delegate_review(stage:"dev")' } : {}),
}
```

#### `handleAgyCancel({ parentSessionId, agent, args })`
- 幂等：已终态 → `{ runId, status, canceled:false, idempotent:true }`。
- 否则 `handle.cancel()` → `{ runId, status:'canceled', canceled:true }`。

---

### 4.3 `plugin/lib/agy-permission.js`（新增，业务侧）

```js
export function buildAgyPermissionPolicy({ cwd, canWrite, canShell, writeSet, commandCheck })
export function resolveToolCallPath(toolCall)   // → string|null
```
- 角色能力判定**不按角色名硬编码**，而是由 `role-delegation.js` 从 `ROLE_TOOL_ALLOWLISTS[role]` 解析出 `{ canWrite, canShell }` 布尔值传入，避免循环 import：
  - `canWrite = allowlist 含 'write' 或 'edit'`；`canShell = allowlist 含 'bash'`。
  - `commandCheck` **刻意不默认绑定** `checkCommand`——缺失即 deny，保证"没接上业务守卫时默认拒绝"。
- 决策表（fail-closed，`default → deny`）：

| `toolCall.kind` | readonly | workspace-write |
| :--- | :--- | :--- |
| `read` | 路径在 `cwd` 内 → allow，否则 deny；**无路径 → deny** | 同左 |
| `search` | 有路径且在 `cwd` 内 → allow；**无路径 → deny**（实测 agy 无独立 search 工具，检索走 `execute`，真发来即 fail-closed） | 同左 |
| `think` | **无条件 allow**（纯思考步骤，无副作用） | 同左 |
| `edit`, `delete`, `move` | deny | 路径在 `cwd` 内 **且**（无 `writeSet` 或命中白名单）→ allow，否则 deny |
| `execute` | **仅** `isReadOnlyShellCommand(cmd, { cwd })` 为真 **且** `commandCheck` 通过 → allow，否则 deny | `commandCheck(CommandLine, { cwd })` 返回 `undefined` → allow，否则 deny |
| `fetch` | deny | deny（agy 不走宿主网络策略） |
| 其他/未知 | deny | deny |

#### `isReadOnlyShellCommand(command, { cwd })`（实测驱动的补充设计，两轮审查后定稿）
**为什么必须有**：实测 agy 的代码检索不是独立工具，而是 `run_command` 里的 `rtk grep -rnF "needle" .`。若只读角色一律 deny `execute`，`design`/`review` 将**完全无法 grep 代码库**，能力弱于 `dsh_subagent`（后者有 `glob`/`grep`）。
判定（**全部满足才 allow，任何不确定项一律 false**）：
1. 按 `|` 分段（出现 `||` 即出现空段 → 拒）；每段首 token 必须命中只读动词白名单：
   `grep egrep fgrep rg cat ls stat head tail wc file pwd echo printf nl sort cut tr diff`；
   首 token 为 `rtk` 时剥掉再看下一个 token（agy 的包装器）。
   `git` 仅当第二个 token ∈ `{diff,log,show,status,grep,blame,ls-files,rev-parse,describe}`（因此 `git -c core.pager=…`、`git --no-pager …`、`git -O…` 这类全局选项注入被直接挡掉）。
   > `find` 与 `uniq` **刻意不在白名单**：`find` 的谓词面过大（历史绕过全出自它：`-execdir`/`-fprintf`/`-delete`），`uniq [IN [OUT]]` 的第二操作数是输出文件。
2. **选项必须是"按动词的旗标白名单"内的项**，其余 `-` token 一律拒。为什么要白名单而不是黑名单：审查实证 `rg --pre=sh`（用 `sh` 执行被搜到的仓内文件）、`sort --compress-program=<prog>`、`sort -T<dir>`、`file -C`、`grep -f<file>`、`wc --files0-from=<file>` 这类**附着值旗标**能穿透任何固定黑名单。长旗标只接受 `flag` 或 `flag=` 形态，不做裸前缀匹配。
3. 每个 pipe 段的**动词位置**再过一遍 `FORBIDDEN_SHELL_TOKENS`（`mv cp touch tee curl wget dd ln chmod chown truncate sed awk python node sh bash env xargs` 等）；**只作用于动词位**，不作用于参数/pattern（否则 `grep -e "curl" src` 会被误拒）。
4. 出现即拒的元字符：`>`、`<`、`` ` ``、`$`、`;`、`&`、换行、回车。
5. **路径约束**：任何**非选项 token**（`-` 开头 / 纯数字 / `.` 除外）一律 `resolveRealWithTail(resolve(cwd, token))` + `isStrictlyInside(cwdReal, …, { allowSame: true })`；`~` 开头一律拒（不展开）；**含 `*`/`?`/`[` 的非选项 token 直接拒**（shell 展开会命中 cwd 外的符号链接）。选项值里的 glob（如 `--include=*.js`）走第 2 条白名单，不受此限。
6. 判定为真后**仍要**过 `commandCheck(cmd, { cwd })`（业务守卫）才最终 allow。
7. 硬闸门：`rawInput`/`args` 中出现真值化的 `bypass|dangerously|skip[-_ ]?permission` 键 → **所有角色所有 kind 一律 deny**（实测 agy 在沙箱内 `run_command` 失败后会带 `rawInput.BypassSandbox: true` 重试）。

> 能力缺口说明：只读角色仍不能运行会写盘或需要解释器的命令——这是刻意的边界，不是遗漏。

- 路径来源：`toolCall.rawInput?.Path ?? toolCall.args?.Path ?? toolCall.locations?.[0]?.path`；缺路径的写操作 → deny。
- 路径归一：`resolveRealWithTail` + `isStrictlyInside(cwdReal, targetReal, { allowSame:false })`（复用 `plugin/lib/shared.js`）。
- 每次 deny 生成 `{ action:'deny', reason }`，reason 为中文可读句，进 `warnings` 与审计。

---

### 4.4 `plugin/config.js`

- 删除：`PUREAGY_ELIGIBLE_ROLES`、`ROLE_ALLOWED_RUNNERS`、`ROLE_FIELDS.pureagy`、`PUREAGY_EFFORT`、`runner` 字段。
- `ROLE_FIELDS = { provider, model, reasoningEffort, totalTimeoutSec }`。
- `provider` 允许值：`'inherit'`、`'agy'`、任意 DSH provider id（`/^[a-z][a-z0-9._-]*$/i`）。**7 个角色全部允许 `'agy'`**（`dev` 也允许，符合原方案；权限收紧见 §4.3）。
- 校验：
  - `provider === 'agy'`：`model` 为空串或匹配 `SAFE_MODEL_RE` 且不以 `-` 开头；`reasoningEffort` 必须 `'inherit'`；`totalTimeoutSec` 整数 `30..7200`（默认 1200）。
  - `provider !== 'agy'`：沿用现有 DSH 校验（`model` ∈ `{'inherit', slug}`、`reasoningEffort` ∈ `EFFORTS`、禁止 `totalTimeoutSec`）。
  - 当 `provider === 'inherit'` 时禁止 `'agy'` 之外的非 inherit `model`？——保持现状不改。
- `migrateLegacyRoleConfig(role, raw)`：
  - `runner === 'pureagy'` → `{ provider:'agy', model: raw.model ?? '', reasoningEffort:'inherit', totalTimeoutSec: raw.totalTimeoutSec ?? 1200 }`，剥离 `runner`。
  - `runner === 'dsh_subagent'` → 剥离 `runner`，其余原样。
  - 无 `runner` → 原样。
- `DEFAULT_CONFIG.roles`：现有 pureagy 的 4 个角色默认保持 `{ provider:'agy', model:'', reasoningEffort:'inherit', totalTimeoutSec:1200 }`（**行为不变**）；`scout`/`dev`/`research` 默认 `{ provider:'inherit', model:'inherit', reasoningEffort:'inherit' }`。
- `recoverRoleConfigOnLoad`：不再因 `runner` 非法整角色回落；改为按上述 provider 校验回落字段级。

### 4.5 `plugin/lib/model-catalog.js`
`listModels({ refresh })` 返回：
```js
{
  dshAuthorizedSource, dshAuthorized, dshSelectionEnabled, dshDefaultRoute, dshCatalogSource, dshCatalog,
  agyCatalog: [{ provider:'agy', providerName:'Antigravity (agy)', model:'<slug>', modelName:'<label or slug>' }],
  agyStatus: { available: boolean, models: string[], error: string|null },
}
```
- 删除 `pureagyCli` 字段（前端同步改）。
- `agyCatalog` 的 `modelName` 从 `agy models` 第二列标签取（解析器需保留 label）；解析失败回落 slug。
- `parseAgyModelsOutput` 保持导出与现有纯函数语义（`tests/commands-audit.test.mjs` 覆盖），新增同源 `parseAgyModelEntries` 返回 `{model, label}`。

### 4.6 `plugin/state-store.js`
- `pureagy-` 前缀 → `agy-`；删除 `TERMINAL_PUREAGY_STATUSES`，改 `TERMINAL_AGY_STATUSES = {'completed','failed','canceled','timed_out','aborted'}`。
- 记录字段精简为 `{ runId, parentSessionId, role, provider:'agy', model, status, createdAt, updatedAt, endedAt }`（删 `runDir` / `hardDeadlineAt` / `runner`）。
- API 更名：`reserveAgyRun` / `getAgyRun` / `updateAgyRun` / `listAgyRunsByParent` / `abortStaleAgyRuns()`。
- `abortStaleAgyRuns()`：把所有非终态 `agy` 记录置 `failed`（`stopReason:'host_restart'`），在 `role-delegation.apply()` 时调用一次。
- GC：`agy` 记录按 `endedAt ?? updatedAt ?? createdAt` ≥7 天删除（同现有语义）；`runLazyGc()` 返回值 `pureagyRemoved` → `agyRemoved`。

### 4.7 `plugin/role-delegation.js`
- 删除全部 `pureagy-runner.js` import 与再导出；改为 import `plugin/lib/agy-provider.js` + `plugin/lib/agy-permission.js` + `plugin/lib/role-prompt.js`。
- `dispatchRole` 路由：`roleCfg.provider === 'agy'` → 新增 `dispatchAgyRole(...)` → `agy-provider.dispatchAgy(...)`；否则 `dispatchDshSubagent(...)`（一字不改）。
- 业务 Prompt 组装**独立成 `plugin/lib/role-prompt.js`**（`role-delegation.js` 保持可读；`agy-provider` 只接收组装好的纯文本）：
  - 导出 `composeAgyPrompt` / `extractReviewBar` / `normalizeSpecRef` / `specRefBriefHeader` / `validateAgyStructuredShape`；
  - `design` / `review*` 走 `plugin/lib/prompts/` 模板，替换 `{{COMMON_RULES}}`、`{{COMMON_WEB_SEARCH_INTRO}}`、`{{COMMON_WEB_SEARCH_OUTRO}}`、`{{ACCESS_RULE}}`（只读文案）、`{{OUTPUT_SCHEMA}}`（inlined schema 原文）、`{{REVIEW_BAR}}`；
  - 模板之后另起一段附 **nonce 围栏**的 brief（`<!-- agy:brief:begin nonce=... -->`），brief 内容不做任何模板替换（防注入）；
  - `dev` / `scout` / `research` **不套模板**，仅 `specRefBriefHeader` + `promptText`；
  - `dsh_subagent` 路径保持**完全不变**（只 agy 路径消费模板）。
- `outOfSpecCount` 统计上移到 **`plugin/lib/agy-provider.js`**（终态结算时算，输入为 `options.reviewRoles` + `handle.hasSpecRef`），`role-delegation.js` 只负责把 `specRef` 透传下去。
  > 与 §4.2 一致；原先写"上移到 role-delegation"是笔误，已订正（功能等价，但计数与终态 payload 同处一地更好维护）。
- `countActiveShards`：`activeDsh(handles) + activeAgy(agyProvider.listActiveHandles() 中属本 parent 的) + pendingDispatches`。
- 工具：`agy_wait` / `agy_cancel` 取代 `pureagy_wait` / `pureagy_cancel`（工具描述同步更新）。
- 删除 `LEGACY_PUREAGY_TTL_MS` 与全部磁盘补算逻辑。

### 4.8 `plugin/policy.js`
`OWN_TOOLS`：`pureagy_wait`→`agy_wait`、`pureagy_cancel`→`agy_cancel`。其余不变。

### 4.9 `plugin/guard/`
- `command-guard.js`：删除 `isDirectAgyRunnerBashCommand` 及其 7 个专属正则（`AGY_RUNNER_DIR_RE`…`PUREAGY_SCRIPTS_PATH_RE` 中仅被其使用的部分）、`READONLY_INSPECT_RE`、`AGY_RUNNER_MODULE_TOKEN_RE`、`PYTHON_GLOB_SCRIPT_RE`、`SCRIPT_GLOB_RE`、`SHELL_EXECUTION_RE`（若 `checkCommand` 未引用）。
- `guard.js:149-161` 删除 `isDirectAgyRunnerBashCommand` 调用分支。
- `lib/shared.js`：删除 `BUNDLED_AGY_RUNNER` 与 `AGY_RUNNER_REL_DIR`。

### 4.10 `client/`
- `role-meta.ts`：删 `pureagy:boolean`。
- `RoleCard.tsx`：删 runner segmented 开关；Provider 下拉含 `inherit` + `agy` + DSH provider 列表；选中 `agy` 时：模型下拉取 `agyCatalog`（空目录回落自由文本 + 告警），`reasoningEffort` 置灰显示「随模型档位」，显示 `totalTimeoutSec` 数字输入。
- `RoleModelSettings.tsx`：删 `lastPureagyRef`/`lastDshRef`，改为单一 `updateRoleField(role, patch)` 校验；`agyStatus` 横幅。
- `dsh-model-helpers.ts`：删 `collectRunnerMemory`；新增 `normalizeProviderSwitch({ nextProvider, roleConfig, agyModels, dshCatalog })` 纯函数（对象入参；按目标 provider 的目录归一旧 model，见 §7.5）
- `numeric-drafts.js`：`isActiveNumericDraft` 由 `runner==='pureagy'` 改 `provider==='agy'`。
- `ContextAuditPanel.tsx`：`audit.pureagy` → `audit.agy`，文案改「Antigravity (agy) 委派」。
- 改完 `npm run build:client && npm run check:client`。

### 4.11 删除清单
`skills/pureagy/`（整目录）、`plugin/lib/pureagy-runner.js`、`scripts/sync-review-bar.mjs`、`tests/pureagy-runner.test.mjs`（由新测试取代）。

### 4.12 `package.json` / 文档
- `scripts`：删 `test:py`（其唯一 Python 目标是 `skills/pureagy/tests`；**保留** `skills/puredev/scripts/ledger.py` 的 pytest 目标 → 改为 `"test:py": "python3 -m pytest skills/puredev/tests/test_ledger.py"`）、删 `sync:review-bar`。
- `files`：删 `scripts/sync-review-bar.mjs`、`skills` 保留。
- `description`、`README.md`、`SpecDesign.md`、`cordis.patch.yml`（persona 第 33 行、`tool-policy.allow` 第 145-146 行、description 第 12/27/29 行）、`plugin/preset-locale/dsh-pure/{en,zh}.json`、`DETAIL.md`、`skills/puredev/references/{pureagy.md→agy.md,roles.md,design.md,review.md,environment.md,full.md,parallel.md}`、`skills/puredev/SKILL.md` 同步更新。

---

## 5. 测试设计

| 测试文件 | 覆盖 |
| :--- | :--- |
| `tests/agy-acp-client.test.mjs`（新增） | 用**内存 fake ACP server**（伪造 ChildProcess 的 stdio streams，不 spawn 真进程）覆盖：握手成功/未登录 `-32000`、`session/request_permission` allow+deny、未知服务端请求回 `-32601`、流式 `agent_message_chunk` 聚合、`run_command` 拒绝、`stopReason` 映射、超时取消→SIGTERM→SIGKILL、进程异常退出后 pending 请求不悬挂、超大行保护、env 净化白名单/黑名单 |
| `tests/agy-permission.test.mjs`（新增） | readonly 全矩阵、workspace-write + `writeSet` 命中/越界、`execute` 走 `commandCheck`、缺路径 fail-closed、`~/.gemini/.../brain/` 路径拒绝 |
| `tests/agy-provider.test.mjs`（新增） | 句柄生命周期、并发槽释放、超时→`timed_out`、取消幂等、`wait` 15s 去重与 6 KiB 预算、`AGY_OWNERSHIP_DENIED`、结构化提取（合法/漂移/非 JSON）、`outOfSpecCount` 仅在带 `specRef` 的 review 角色计数、启动失败不泄漏槽位 |
| `tests/role-delegation.test.mjs`（改） | 移除 pureagy 磁盘状态机相关断言；新增 `provider==='agy'` 路由、`agy_wait`/`agy_cancel`、6 分片跨 provider 混算 |
| `tests/presets-config.test.mjs`（改） | 新 schema、`migrateLegacyRoleConfig`（pureagy→agy / dsh_subagent→剥离 runner）、非法组合拒绝 |
| `tests/review-bar.test.mjs`（改） | 模板迁到 `plugin/lib/prompts/` 后仍注入共享标准；删除 sync 脚本相关断言 |
| `tests/guard.test.mjs`（改） | 删除 `agy_run.py` 拦截断言；新增「`grep`/`sed` 查看历史文件不再被误拦」回归 |
| `tests/client-contract.test.mjs`、`tests/settings-scenarios.test.mjs`、`tests/commands-audit.test.mjs`（改） | 跟随字段更名（`pureagyCli`→`agyStatus`、`agyCatalog`、`agy_wait`） |

**不写**：真实 spawn `agy` 的自动化测试（需本机凭据与网络，进不了 CI）。真实链路用一次性手工冒烟（本次已执行，见 §1）。

---

## 6. 验收
1. `npm test` 全绿
2. `npm run check:client` 通过（bundle 与 TSX 同步）
3. `npm run sync:check` 通过
4. `npm run smoke` 通过
5. `grep -rn "pureagy\|agy_run\|runner:" plugin client/*.tsx plugin/lib client tests scripts` 无残留（历史文档 `AGY_ACP_*.md` 除外）
6. 真实冒烟：`design`（agy）一轮 → `agy_wait` 取回结构化输出；`review`（agy，带 specRef）→ `outOfSpecCount` 正确；`agy_cancel` 生效且槽位释放

### 4.13 `plugin/lib/prompts/*` 落地细节
- `common-prompt.md` 三段用 HTML 注释段标记分隔：`agy:section:common-rules` / `agy:section:common-web-search-intro` / `agy:section:common-web-search-outro`（`pureagy:*` 标记已全部改名 `agy:*`）。
- 新增占位符：`{{ACCESS_RULE}}`（原 "You are read-only" 整段抽成可替换片段）、`{{OUTPUT_SCHEMA}}`（因为 `agy acp` **没有** `--json-schema` 服务端强校验，schema 必须内联进提示词）。
- `design.schema.json` / `review.schema.json` 的 `title` 由 `pureagy *` 改为 `agy *`，其余字段一字未改（`review.schema.json` 的 `findings[].specScope` 仍是 `outOfSpecCount` 的唯一数据源）。

---

## 7. 落地结果（实测证据）

### 7.1 自动化验证
| 检查 | 结果 |
| :--- | :--- |
| `npm test`（370 例） | **370 pass / 0 fail** |
| `npm run check:client` | `client/bundle.js matches client/index.tsx` |
| `npm run sync:check` | `{ "ok": true, "inSync": true }` |
| 新增单测 | `agy-acp-client` 16 例、`agy-permission` 6 例、`agy-provider` 10 例、`role-prompt` 6 例（合计 38 例，全部用 fake ACP server / fake client，**不 spawn 真 agy**） |

### 7.2 真机端到端冒烟（真实 `agy acp --sandbox --process-per-session`）
1. **review 角色 + `specRef`**：`dispatchAgy` → 9.1s 后 `agy_wait` 取回
   `status:'completed'`、`structured.ok:true`、`structured.value:{verdict:'approve',...}`、`text` 为纯 JSON、`activeHandles` 已清空。
2. **design 角色 + 模型档位 + 只读拒绝**：`model:'gemini-4-neon-low'` →
   `effectModel:'gemini-4-neon'`、`effectThoughtLevel:'low'`（复合 slug 拆解生效）；
   提示词要求写文件 → `toolCallCount:1`、`deniedPermissionCount:1`、**工作区未生成该文件**、
   `nextRequiredStep:'delegate_review(stage:"design")'`。
   （即 §2.2 修正 1/2 与 §4.3 只读策略在真机链路上确证。）

### 7.3 与本文档的其他落地偏差（均已在代码注释中说明）
1. `AGY_WAIT_ERROR` **不存在**：新实现按场景返回具体码（`AGY_RUN_NOT_FOUND` / `AGY_OWNERSHIP_DENIED` / `INVALID_ARGS`）。`cordis.patch.yml:36` 的 persona 已改为真实语义（轮询同一 `runId` 直到 `terminal:true`），不再引用该码。
2. `validateAgyStructuredShape` **已接线**（第一轮审查后）：经 `options.validateAgyStructuredShape` 注入 `agy-provider`（保持零业务依赖），终态 payload 保留 `structured.{ok,value,error}` 契约并**追加** `structured.shape`；只对 schema 角色（`design`/`review`/`designReview`/`standaloneReview`）产出，`shape.ok === false` 只追加 warning、不丢弃数据。
3. `mapStopReasonToStatus` **只有一份实现**（`agy-acp-client.js` 导出，`agy-provider.js` import 复用）；未知 stopReason 只产出一条告警。
4. 协议层的 `session/set_config_option(mode)` 由 `agy-provider` 显式调用（`start() → setMode('default') → setModel(slug) → prompt()`），`start()` 本身不隐式钉 mode。
5. `plugin/lib/rules-sync-core.js:38` 的 `SHADOWED_SKILLS` **刻意保留** `'pureagy'`：它是升级期清理 `~/.agents/skills/pureagy` 遗留遮蔽技能的名单，删掉会让老用户残留失效技能。
6. `scripts/dsh-pure-uninstall.mjs` **刻意保留** `dsh-pure-pureagy/`、`pureagy-*`、`pureagy-detached-*.log` 的清理路径（标注 `legacy … (removed in v0.18)`），用于卸载时回收旧版遗留。

### 7.4 审查后的加固（第二轮真机冒烟新发现）
1. **`BypassSandbox` 逃逸口（已关闭）**：真机冒烟观测到 —— 当沙箱内 `run_command` 失败时，**`agy` 会自动用 `rawInput.BypassSandbox: true` 重试同一条命令**。这会击穿"始终 `--sandbox`"的合规底线。
   - 处置：`plugin/lib/agy-permission.js` 在 kind 分派**之前**先做 `findBypassRequest(toolCall)` 硬闸门，凡 `rawInput`/`args` 中出现真值化的 `bypass|dangerously|skip[-_ ]?permission` 键，**所有角色、所有 kind 一律 deny**（假的/falsy 值不受影响）。
   - 回归：`tests/agy-permission.test.mjs` 的 `sandbox/permission bypass flags are denied…` 用例。
2. **`run_command` 依赖 PTY**：在受限执行环境里 agy 报 `failed to create PTY: operation not permitted`（sandboxed 与 `BypassSandbox: true` 两条路径都失败）。这是**宿主环境约束**而非本适配器缺陷；`isReadOnlyShellCommand` 白名单在 PTY 可用的环境里才产生收益，PTY 不可用时只读角色退化为「只能按路径读文件」。`prompts/common-prompt.md` 已写明"工具不可用时记录缺口"。
3. **审查修复项全量回归**：`npm test` **382 pass / 0 fail**；`npm run check:client` 通过。
   - 修复清单：权限选项 fail-closed（去掉 `options[0]` 兜底）、agy 分片计数去重、`setMode/setModel` 请求超时 + deadline 早建、终态 `client.dispose()` 释放子进程、已结算句柄有界回收（`SETTLED_RETENTION_MS=10min` / `SETTLED_MAX_HANDLES=32`）、只读 shell 白名单 + 无路径 `search` 改 deny、`currentModeId === 'default'` 断言、`validateAgyStructuredShape` 经注入接线、超时走取消宽限、`mapStopReasonToStatus` 去重 + warning 透传、`runId` 改用角色 slug、`search_web` 文案条件化。

### 7.5 第四轮（阻断级）审查后的修复
第四轮独立审查给出 `block`（1×P0、2×P1、2×P2），全部已修复并有回归用例：

| 级别 | 问题 | 修复 |
| :--- | :--- | :--- |
| **P0** | 只读 shell **短旗标前缀放行**：`isAllowedFlag` 用 `token.startsWith(flag)`，`sort -uo./evil.txt` 命中 `-u`、`grep -if/etc/passwd` 命中 `-i`，且选项 token 跳过路径校验 → 只读角色可写盘/读外部文件 | 改为**按字母解析短旗标簇**：每个动词声明 `booleanShort`（无值字母）与 `valueShort`（带值字母 → 值形状 `digits`/`text`）。未知字母直接拒（`-uo` 死在 `o`，`-if` 死在 `f`）。长旗标仍只接受 `flag` 或 `flag=value` |
| **P0** | `stripQuotes` 只剥成对首尾引号 → `cat ''/etc/passwd` 被 `resolve(cwd, token)` 当作工作区相对路径，而 shell 实际执行 `cat /etc/passwd` | `stripQuotes` 对「含引号/反斜杠但不是干净成对包裹」的 token 返回 `null` 并**拒绝**；剥离后内层仍含 `'`/`"`/`\` 也拒 |
| **P1** | `insideCwd` 恒为 `allowSame: false` → `read`/`search` 指向工作区根（`Path: "."`）被误拒，与 shell 侧 `allowSame: true` 自相矛盾 | `insideCwd(rawPath, { allowSame })` 参数化：`read`/`search` 传 `true`，`edit`/`delete`/`move` 保持 `false`（根目录永不可写） |
| **P1** | 前端跨 provider 切换**残留旧 model**：DSH→agy 带旧 DSH slug、agy→DSH 带旧 agy slug、inherit→具体厂商留下 `model:'inherit'` 的半继承非法组合 | `normalizeProviderSwitch` 接收 `agyModels`/`dshCatalog`，按目标 provider 的目录归一（不命中则回落 `''` 或该 provider 首模型） |
| **P2** | `agy-provider.js` 对 **failed/canceled/timed_out 的 design** 仍下发 `nextRequiredStep`，与 `audit-aggregator.js` 的配对契约矛盾 | 改为 `handle.mode === 'design' && handle.status === 'completed'`；`dev` 保持不变（部分写盘仍须审查） |
| **P2** | 磁盘缓存只存 `models` 字符串数组，**label 丢失** → Host 重启后 `agyCatalog[].modelName` 退化为裸 slug | 缓存并存 `entries`（`{model,label}`）；读取时还原；**旧格式缓存（仅 models）仍可加载**，label 回落 slug |
| 提示词口径 | `READONLY_ACCESS_RULE` 写「never run commands」，与放开只读 shell 相矛盾，可能让 agy 主动放弃 `rtk grep` 检索 | 改为「只读代码检索是被允许且被期待的；宿主权限策略只放行可证明只读的命令，其余一律拒绝；被拒时改用允许的只读形式或记录缺口」。**硬边界仍在 `agy-permission.js`，提示词只做说明** |

### 7.6 收尾复审（`approve`）与残留项收口
第四次独立审查（`block` → 修复后）的收尾复审给出 **`approve`**，5 条必核项 5/5 闭环。reviewer 同时列出的 4 条非阻断项已一并收口：

| 项 | 问题 | 处置 |
| :--- | :--- | :--- |
| P3 文案冲突 | `common-web-search-outro` 仍写 "run no commands"，与新版 `READONLY_ACCESS_RULE`（允许只读检索）自相矛盾，会让 agy 在 design/review 里仍按字面放弃 `rtk grep` | 改为 "run no state-changing or non-read-only command" |
| **P2 安全残余（out-of-spec）** | 花括号展开绕过：`cat {.,}/etc/passwd` 在 bash/zsh 下展开成 `cat /etc/passwd`，而词法路径检查只看到 `{.,}/etc/passwd`（cwd 内） | **非引号包裹**的 token 含 `{` 或 `}` 一律拒；**引号包裹**的花括号是字面量，`grep -E "x{2}" src` 继续放行 |
| P3 输入校验 | 缓存 `label` 无长度上限，且注释声称「不能注入任意字符串」过强 | `MAX_AGY_LABEL_CHARS = 120` 截断；注释改为「slug 才是被校验的标识符」 |
| P3 健壮性 | 缓存写盘失败时若 `ctx.logger.warn` 自身抛错，会把刚拿到的目录降级成 `unavailable` | `onError` 调用外包一层 try/catch；新增「缓存不可写仍返回目录且告警可见」回归用例 |
| P3 文档漂移 | §4.10 仍写旧的三参 `normalizeProviderSwitch(role, nextProvider, current)` | 已改为对象入参签名并与 §7.5 对齐 |

**最终状态**：`npm test` **395/395**、`npm run check:client` 通过、`npm run sync:check` 通过。
