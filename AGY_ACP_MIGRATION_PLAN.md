# DSH-Pure `agy acp` 一步到位改造与解耦方案

- **适用仓库**：`@local/dsh-pure`（`v0.17.0`+，Node.js `>=22.19.0`，DSH `>=0.3.0-rc.5`）
- **核心目标**：将 `agy` 适配器彻底去业务化并迁移至官方 **ACP（Agent Client Protocol）**，消除 `agy_run.py`（Python 运行时）与 `pureagy` 特殊分支；在 DSH-Pure 内将 `agy` 提供的模型作为普通 `provider: "agy"` 与其他模型平级组织调度，同时严格满足 Google Gemini / Antigravity 合规条款。

---

## 1. 背景、定位与合规边界

### 1.1 现状问题
当前 `pureagy` 将「`agy` 协议适配」与「DSH-Pure 业务治理」深度耦合在了一起：
- **业务耦合**：`skills/pureagy/assets/` 内置了 `design-prompt.md`、`review-prompt.md`、`common-prompt.md`、两份 JSON Schema 以及经 `scripts/sync-review-bar.mjs` 从 `skills/puredev/references/review-bar.md` 同步的评审标准副本。
- **二等公民调度**：`plugin/config.js` 通过 `runner: 'pureagy' | 'dsh_subagent'` 和 `PUREAGY_ELIGIBLE_ROLES` 硬白名单把 `agy` 限定在只读设计/审查，配置结构、UI 交互（`RoleCard.tsx`）和工具面（`pureagy_wait` / `pureagy_cancel`）全部独立于原生子代理。
- **运维与安全包袱**：仓库中仅剩 `skills/pureagy/scripts/agy_run.py` 依赖 Python；采用 `/tmp/dsh-pure-pureagy` 临时目录 + `flock` + `final.json` 轮询；`plugin/guard/command-guard.js` 为防止模型直调 `agy_run.py` 引入了裸 token 正则，导致 `grep`/`sed` 等只读查看命令被误拦。

### 1.2 Antigravity 合规红线（决定架构选型）
Google 更新后的 Antigravity 条款明确区分了**允许**与**禁止**的外部集成形态：
- **明确允许**：不修改官方 `agy` 二进制、不触碰 OAuth 凭据的前提下，由外部 harness 通过官方支持接口（`agy -p` 无头模式或 `agy acp` 协议）将 `agy` 作为完整子代理/工具进行任务级编排。
- **明确禁止（触发封号/停服）**：
  1. 将 Antigravity 包装为裸模型代理（raw model proxy），接入外部 Agent Loop 做单轮补全；
  2. 提取、读取或借用 `~/.gemini` 中的 OAuth 凭据（如经 CLIProxyAPI 暴露 OpenAI 兼容接口）；
  3. 修改、patch 或绕过官方 `agy` 运行时；
  4. 多用户共享或池化单个个人订阅。

因此，**不可**将 `agy` 包装为 DSH 原生 `ctx.llm` 聊天模型（若需在 DSH 主会话循环内直接用 Gemini，必须使用独立计费的 Gemini API Key）；**正确路径**是在子代理/任务执行层通过 `agy acp` 接入。

### 1.3 本方案必须遵守的 4 条 ACP 实现底线
1. **绝不使用 `_meta.antigravity.systemPrompt.append`** 或非标准 `_meta` 扩展去劫持系统提示词或重放外部聊天历史；角色指令与任务简报一律作为正常 `session/prompt` 内容提交。
2. **绝不传 `--dangerously-skip-permissions`**；始终开启 `--sandbox`，通过标准 `session/request_permission` 回调做确定性权限控制。
3. **坚持“完整子任务委派”**：每次 `delegate_*` 对应一个独立 ACP 任务，由 `agy` 自主完成读库、检索与推理闭环。
4. **不碰凭据、不改二进制**：仅 spawn 本机官方 `agy`，且从子进程环境中剥离 DSH 自身 API Key；认证由用户提前通过交互式 `agy` 或 `agy acp --login` 完成。

---

## 2. 目标分层架构

将现状四层调用链（`role-delegation.js` → `pureagy-runner.js` → `agy_run.py` → `agy -p`）重构为职责单一的两层纯 JS 架构：

```text
DSH-Pure 组织调度层（对所有 provider 一视同仁）
  ├── plugin/config.js            统一角色配置 { provider, model, reasoningEffort, totalTimeoutSec? }
  ├── plugin/lib/model-catalog.js 合并 agy 模型为统一目录中的 provider: "agy" 分组
  ├── plugin/role-delegation.js   统一 Prompt 组装、specRef/writeSet、6 分片并发上限、outOfSpec 统计
  └── client/*                    统一 Provider/Model 选择器与审计面板
            │
            ├── provider !== "agy" ──► DSH 原生 subagents.startActivation({ provider: "spawn", ... })
            └── provider === "agy" ──► 纯 JS AGY ACP 适配器（无业务、可独立拆包）
                                         ├── plugin/lib/agy-provider.js    角色能力→权限策略映射、内存句柄托管
                                         └── plugin/lib/agy-acp-client.js  ACP v1 JSON-RPC 2.0 (NDJSON/stdio)
                                                   │
                                                   └── spawn("agy", ["acp", "--sandbox", "--process-per-session"])
```

### 未来独立拆包预留
`agy-acp-client.js` 与 `agy-provider.js` 不引用任何 `skills/puredev` 模板或 DSH-Pure 业务常量。若 DSH 后续开放自定义 `subagents` provider 注册（类似当前 `provider: 'spawn'`），可将二者连同模型发现逻辑直接抽成独立插件 `@local/dsh-provider-agy`，DSH-Pure 内不再保留任何 `agy` 代码，且可彻底移除异步等待/取消工具，全部走 DSH 原生 `delivery: 'parent'`。

---

## 3. 核心模块详细设计

### 3.1 `plugin/lib/agy-acp-client.js`（纯 JS ACP v1 客户端）

零外部 npm 依赖，仅使用 Node.js 内置 `node:child_process`、`node:readline`、`node:events`。

#### 进程启动与环境隔离
- **启动命令**：`spawn(agyBin, ['acp', '--sandbox', '--process-per-session'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' })`。
- **环境变量白名单**：仅透传基础 POSIX / 代理 / CA 证书变量（`PATH`、`HOME`、`USER`、`TMPDIR`、`LANG`、`LC_*`、`SSL_CERT_*`、`NODE_EXTRA_CA_CERTS`、`*_PROXY`），剥离所有 `*_API_KEY`、`*_TOKEN` 等宿主敏感环境变量。
- **帧协议**：按行读写 NDJSON JSON-RPC 2.0 消息；单行与总缓冲设置上限防止恶意/异常输出撑爆内存；stderr 收集环形尾部缓冲用于排障。

#### ACP 会话生命周期状态机
1. **`initialize`**
   - 发起握手，宣告客户端能力（版本 v1）。
   - 若服务端返回未登录错误（如 `Authentication required` / `-32000`），立即快速失败并返回明确提示：`请先在终端运行 agy 或 agy acp --login 完成登录`。
2. **`session/new`**
   - 传入经 `resolveWorkspaceCwd` 校验通过的绝对路径 `cwd`（禁止 `/`、`$HOME`、`$HOME` 上级及 `~/.gemini`）。
   - 记录返回的 `sessionId` 以及服务端通告的可用模型/模式信息。
3. **`session/set_config_option`（兼容回退 `session/set_model`）**
   - 当角色配置了具体 `model` slug（如 `gemini-4-neon-high`）时，调用配置接口设定模型与思考等级；未指定则沿用 `agy` 默认模型。
4. **`session/request_permission`（服务端→客户端 RPC 拦截）**
   - 客户端注册 `onPermissionRequest(req)` 策略回调，按调用方传入的 `permissionPolicy` 自动回复 `Allow` 或 `Deny`：
     - **`readonly` 策略**（用于 `scout`、`design`、`designReview`、`review`、`standaloneReview`、`research`）：仅放行只读文件读取、目录列举、代码搜索与公开检索类工具；一律 `Deny` 文件写入、编辑、删除、Shell 命令执行与未授权 MCP 调用。
     - **`workspace-write` 策略**（当 `dev` 角色选用 `agy` 时）：
       - 写/改文件请求：校验目标路径严格位于 `cwd` 内；若调用方指定了 `writeSet`，进一步校验目标路径落在 `writeSet` 白名单内，越界直接 `Deny`；
       - Shell 命令请求：直接复用 `plugin/guard/command-guard.js` 的 `checkCommand()` 审核，命中高危/防卡死/凭据规则直接 `Deny`。
5. **`session/prompt` 与流式 `session/update`**
   - 发送完整 prompt，持续接收 `session/update` 通知：
     - 拼接 `agent_message_chunk` 作为最终文本输出；
     - 记录最近一次 `tool_call` / `step` 摘要与活动时间戳，供实时进度查询与卡死检测（stall warning）；
     - 统计调用工具次数与耗时，供会话审计面板汇总。
6. **取消、超时与进程清理**
   - 到达 `totalTimeoutSec` 或外部触发 `AbortSignal` / `cancel()` 时：
     1. 先发送 `session/cancel` 通知（不等待阻塞）；
     2. 宽限期（如 5s）后若子进程未退出，向进程组发送 `SIGTERM`；
     3. 再等 2s 未退出发送 `SIGKILL` 并关闭 stdio 管道，确保绝不泄漏僵尸进程或占用并发分片槽位。

#### 统一返回结构
```js
{
  status: 'completed' | 'failed' | 'canceled' | 'timed_out',
  sessionId: string | null,
  model: string | null,
  text: string,               // 聚合后的完整回复文本
  durationMs: number,
  toolCallCount: number,
  deniedPermissionCount: number,
  warnings: string[],
  error: string | null,
}
```

### 3.2 `plugin/lib/agy-provider.js`（任务托管与结构化提取门面）
- **内存句柄托管**：用实例级 `Map<runId, AgyRunHandle>` 持有在途 ACP 任务（与 `pureStateStore.activeHandles` 同级），不再在 `/tmp` 下创建目录或轮询文件。
- **角色能力映射**：根据 `ROLE_TOOL_ALLOWLISTS[role]` 自动生成 `permissionPolicy`（含 `write`/`edit`/`bash` 权限的映射为 `workspace-write`，其余一律 `readonly`），消除角色名硬编码白名单。
- **结构化输出提取（上移自原 schema 校验）**：
  - 针对 `design` / `review` 等需要结构化消费的场景，由 DSH-Pure 在 Prompt 中要求输出指定 JSON 代码块（含 `verdict`、`findings[].specScope` 等字段）；
  - 任务完成后在 JS 侧做严格 JSON 提取与轻量结构校验（解析失败时保留完整 `text` 并标记 `structuredOutputValid: false`，不丢弃审查结论）。
- **多轮复用预留**：在句柄或会话记录中保留 `acpSessionId`，后续若需第 2 轮修订/复审，可通过 `session/load` 复用上下文。

---

## 4. DSH-Pure 逐模块改造方案

### 4.1 `plugin/config.js`：统一配置 Schema 与无损迁移
- **移除**：`PUREAGY_ELIGIBLE_ROLES`、`ROLE_ALLOWED_RUNNERS`、`ROLE_FIELDS.pureagy` 与 `runner` 字段的二元分裂。
- **统一角色配置结构**（全部 7 个配置角色：`scout`、`design`、`designReview`、`dev`、`review`、`standaloneReview`、`research`）：
  ```js
  {
    provider: 'inherit' | 'agy' | '<dsh-provider-id>',
    model: 'inherit' | '<model-slug>',
    reasoningEffort: 'inherit' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max',
    totalTimeoutSec: 1200, // 可选，仅在 provider === 'agy' 时生效（30..7200，默认 1200）
  }
  ```
- **校验规则**：
  - 当 `provider === 'agy'` 时：`model` 须满足 `SAFE_MODEL_RE` 且不以 `-` 开头；`reasoningEffort` 固定规范化为 `'inherit'`（因 agy slug 自带 tier 后缀）；允许并校验 `totalTimeoutSec`（30..7200）。
  - 当 `provider !== 'agy'` 时：沿用现有 DSH 子代理校验，禁止携带 `totalTimeoutSec`。
- **向后兼容迁移（`migrateLegacyRoleConfig`）**：
  - 旧配置中 `runner === 'pureagy'` → 自动转换为 `{ provider: 'agy', model, reasoningEffort: 'inherit', totalTimeoutSec }` 并剥离 `runner` 字段；
  - 旧配置中 `runner === 'dsh_subagent'` → 剥离 `runner` 字段，保留 `provider` / `model` / `reasoningEffort`。
  - 确保现有用户的持久化配置在升级后零报错平滑启动。

### 4.2 `plugin/lib/model-catalog.js`：统一模型目录
- 保留 `agy models` 本地磁盘缓存（`$DSH_HOME/cache/dsh-pure/agy-models.json`）与 `refresh: true` 主动刷新机制。
- 将 `agy` 模型直接规范化为与 `dshCatalog` 同构的条目：
  ```js
  {
    provider: 'agy',
    providerName: 'Antigravity (agy)',
    model: '<slug>',
    modelName: '<slug>',
    // 不暴露 reasoningEfforts，前端据此自动隐藏/锁定 effort 选项
  }
  ```
- 合并进 `models/list` 的统一 `catalog` 返回（同时可短期保留 `agyStatus: { available, error }` 用于 UI 状态横幅提示未安装/未登录）。

### 4.3 `plugin/role-delegation.js`：业务口径归位与统一调度
1. **业务 Prompt 模板统一收口**：
   - 将原 `skills/pureagy/assets/{design,review,common}-prompt.md` 合并整理进 `skills/puredev/references/`（或 `rules/prompts/`），与 `skills/puredev/references/review-bar.md` 同源管理。
   - 派发 `design` / `review` 时，无论目标模型是 DeepSeek、Kimi 还是 `agy`，均由 `role-delegation.js` 统一注入 `specRef` 冻结头、`writeSet` 约束与共享审查标准。
2. **统一并发控制与派发路由**：
   - `countActiveShards(parentSessionId)` 统计「DSH 子代理活跃句柄 + ACP 在途句柄 + pending 分派数」，继续共享 `workflow.maxActiveShards`（默认 6）并发上限。
   - 派发入口简化为单一判断：`roleCfg.provider === 'agy'` → `agyProvider.dispatch(...)`，否则 → `dispatchDshSubagent(...)`。
   - `outOfSpecCount` 与 `outOfSpecNotice` 逻辑上移至 `role-delegation.js`，只要审查角色带了 `specRef` 且返回了结构化 `findings`，不区分底层 provider 统一计数。
3. **等待/取消工具泛化（兼容过渡）**：
   - 若 DSH Host 暂未开放自定义 `subagents` provider 注册，保留轻量工具 `agy_wait` / `agy_cancel`（或短期保留 `pureagy_wait` / `pureagy_cancel` 别名兼容既有 prompt 与规则，内部改为直接操作内存 ACP 句柄并做 6 KiB 返回截断与 15s 去重）；
   - 一旦 DSH 支持自定义 `subagents` provider 或父会话异步事件推送，直接切换到 `delivery: 'parent'` 并下线等待/取消工具。

### 4.4 `plugin/state-store.js`、`plugin/policy.js` 与 `plugin/guard/command-guard.js`
- **`plugin/state-store.js`**：
  - 废弃复杂的 `pureagyRuns` 状态机（不再持久化 `runDir`、`starting` 阶段自愈与 `hardDeadlineAt` 磁盘补算）；
  - 统一复用到 `subagent-` 记录表（`provider: 'agy'`、`role`、`model`、`status`、`createdAt`、`endedAt`），大幅精简状态存储与 7 天 GC 逻辑。
- **`plugin/policy.js`**：同步更新 `OWN_TOOLS` 白名单（若保留兼容别名则保持不变，若切到 `agy_wait`/`agy_cancel` 或彻底下线则同步删改）。
- **`plugin/guard/command-guard.js`**：
  - 删除 `isDirectAgyRunnerBashCommand`、`DIRECT_AGY_RUNNER_RE`、`DIRECT_AGY_MODULE_RE`、`DIRECT_AGY_GLOB_RE` 及相关只读豁免正则；
  - 随着 `agy_run.py` 被彻底删除，**`grep`/`sed` 查看文件被误拦的缺陷自然根治**。

### 4.5 `client/` 前端配置卡与审计面板
- **`client/role-meta.ts`**：移除每个角色的 `pureagy: boolean` 开关字段，所有 7 个角色均可选任意 provider（含 `agy`）。
- **`client/RoleCard.tsx` & `client/RoleModelSettings.tsx` & `client/dsh-model-helpers.ts`**：
  - 移除「DSH 子代理 / PureAGY」二选一切换按钮与 `lastPureagyRef` 双份记忆状态；
  - 统一为单一 Provider + Model 下拉选择器；当选中的是 `agy` 时，自动将 `reasoningEffort` 置灰/显示为“随模型档位”，并展示 `totalTimeoutSec` 输入框（`client/numeric-drafts.js` 同步改为按 `provider === 'agy'` 判断可见性）。
- **`client/ContextAuditPanel.tsx` & `plugin/lib/audit-aggregator.js`**：将「PureAGY 运行统计」合并入统一的角色委派统计视图（按 `provider/model` 展示次数、耗时与失败率）。
- 改完后执行 `npm run build:client && npm run check:client` 重新产出 `client/bundle.js`。

---

## 5. 文件变更总览

| 操作 | 路径 | 说明 |
| :--- | :--- | :--- |
| **新增** | `plugin/lib/agy-acp-client.js` | 纯 JS ACP v1 JSON-RPC 客户端与进程托管 |
| **新增** | `plugin/lib/agy-provider.js` | 权限策略映射、内存任务句柄与结果提取门面 |
| **新增** | `tests/agy-acp-client.test.mjs` | 基于 mock stdio ACP server 的完整协议单测 |
| **新增** | `tests/agy-provider.test.mjs` | 角色权限拦截、超时/取消与结构化提取单测 |
| **修改** | `plugin/config.js` | 废除 `runner` 分裂与角色白名单，加入旧配置自动迁移 |
| **修改** | `plugin/lib/model-catalog.js` | `agy` 模型并入统一模型目录 |
| **修改** | `plugin/role-delegation.js` | 业务 Prompt 上移、统一按 `provider` 派发与并发计数 |
| **修改** | `plugin/state-store.js` | 合并委派记录表，移除 `pureagyRuns` 自愈逻辑 |
| **修改** | `plugin/policy.js` | 同步主会话工具白名单 |
| **修改** | `plugin/guard/command-guard.js` | 移除 `agy_run.py` 拦截规则（顺带修复 `grep`/`sed` 误拦） |
| **修改** | `plugin/lib/audit-aggregator.js` | 统一按 `provider` 聚合审计指标 |
| **修改** | `client/*` + `client/bundle.js` | 取消双 runner 切换，统一模型选择器与审计展示 |
| **修改** | `package.json`、`README.md`、`cordis.patch.yml` | 移除 `sync:review-bar` 与 `pureagy` Python 测试命令，同步架构文档与规则文案 |
| **删除** | `skills/pureagy/`（整目录） | 移除 `agy_run.py`、模板副本、schema 与 Python 测试 |
| **删除** | `plugin/lib/pureagy-runner.js` | 由 `agy-acp-client.js` + `agy-provider.js` 替代 |
| **删除** | `scripts/sync-review-bar.mjs` | `review-bar.md` 仅留 `skills/puredev/references/review-bar.md` 单一真源 |

---

## 6. 依赖变化、已知代价与缓解措施

### 6.1 依赖变化
- **新增 npm 运行时依赖**：**0**（保持零外部运行时依赖）。
- **净减少外部依赖**：移除执行 `agy` 对本机 `python3` 及 `pureagy` pytest 环境的依赖。
- **外部前置要求**：本机 `agy` CLI 需支持 `agy acp` 子命令，且已通过交互式 `agy` 或 `agy acp --login` 完成登录。

### 6.2 已知代价与工程缓解
| 代价 | 影响 | 缓解措施 |
| :--- | :--- | :--- |
| **无 `--settings` 静态只读隔离** | 若用户全局 `~/.gemini/antigravity-cli/settings.json` 配了 `"toolPermission": "always-proceed"`，`agy acp` 可能不发 `session/request_permission` 直接放行 | 1. 始终传 `--sandbox` 限制工作区越界<br>2. 启动探测/设置页横幅检查并提示用户勿在全局开启 `always-proceed`<br>3. 对所有收到的 `session/request_permission` 严格执行 fail-closed 策略 |
| **无 `--json-schema` 服务端强校验** | 结构化审查结果偶发格式漂移 | Prompt 中固定 JSON 围栏格式；`agy-provider.js` 内置容错 JSON 提取 + 轻量字段校验，解析失败时保留原始文本与告警而不丢数据 |
| **宿主机重载中断长任务** | 插件热重载或 DSH 退出会断开 stdio 管道，中断在途 ACP 任务 | `config.js` 保持 `.volatile()` 原地热更新，避免改配置触发插件重载；仅在进程真正退出时发 `session/cancel` 优雅终止并立即释放并发槽位 |
| **ACP 协议迭代风险** | `agy` 升级可能微调部分通知字段或配置方法名 | 将所有协议细节封装在单一 `agy-acp-client.js` 内，对 `session/set_config_option` / `session/set_model` 做兼容探测 |
| **不能作 DSH 主会话模型** | 受 Antigravity 合规条款限制，仅限子代理任务委派 | 在设置页与文档中明确说明边界；主会话如需用 Gemini 走独立 Gemini API Key |

---

## 7. 分阶段实施路线与验收清单

### Phase 1：纯 JS ACP 客户端与真实链路验证（不触碰现有主流程）
1. 实测本机 `agy acp --help` 确认精确 flags 与协议版本。
2. 实现 `plugin/lib/agy-acp-client.js` 与 `plugin/lib/agy-provider.js`。
3. 编写 `tests/agy-acp-client.test.mjs`（覆盖握手、未登录报错、权限 Allow/Deny、流式进度、超时取消、异常退出清理）并跑一次真实本机 `agy acp --sandbox` 冒烟测试。

### Phase 2：DSH-Pure 统一模型调度与 UI 改造
1. 改造 `plugin/config.js`（统一 schema + `migrateLegacyRoleConfig` 迁移单测）与 `plugin/lib/model-catalog.js`。
2. 将设计/审查 Prompt 模板整合到 `skills/puredev/references/`，改造 `plugin/role-delegation.js`、`plugin/state-store.js`、`plugin/lib/audit-aggregator.js`。
3. 更新 `client/` 全部组件，执行 `npm run build:client && npm run check:client`。

### Phase 3：清理旧资产与全量回归
1. 删除 `skills/pureagy/`、`plugin/lib/pureagy-runner.js`、`scripts/sync-review-bar.mjs`。
2. 清理 `plugin/guard/command-guard.js` 的 `agy_run.py` 拦截规则，验证 `grep`/`sed` 不再被误拦。
3. 更新 `package.json`、`cordis.patch.yml`、`README.md` 与 `SpecDesign.md`，运行：
   - `npm test`（全量 Node 单测）
   - `npm run check:client`（前端产物一致性）
   - `npm run sync:check`（托管规则同步检查）
   - `npm run smoke`（SDK 冒烟）
   - 真实会话端到端验证：`design`（`agy`）、`dev`（`dsh_subagent` 与可选 `agy`）、`review`（`agy`，带 `specRef` 校验 `outOfSpecCount`）、6 分片并发上限与主动取消。
