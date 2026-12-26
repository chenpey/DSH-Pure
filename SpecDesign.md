# DSH-Pure 设计规格（`SpecDesign.md`）

- **包名 / 模式 ID**：`@local/dsh-pure` / `dsh-pure`
- **运行底座**：DeepSeek Harness `>=0.3.0-rc.5`，Node `>=22.19.0`
- **版本**：`v0.16.1`

DSH-Pure 是面向 DeepSeek Harness 的全栈单模式扩展包，在模式选择器中仅暴露唯一预设 `dsh-pure`，提供 5 角色委派隔离、受信任 `pureagy` Host Runner、纯 JS 运行期护栏、内置规则与技能，以及 Plugins 页配置卡与会话审计面板。

---

## 1. 全景架构与控制流

```mermaid
flowchart LR
    Root["DSH-Pure"]

    Root --> M1["唯一模式与零绕过"]
    M1 --> M1a["唯一可见预设 dsh-pure"]
    M1 --> M1b["5 角色委派 + pure_get_config + subagent-control + pureagy_wait/cancel"]
    M1 --> M1c["engines.dsh >=0.3.0-rc.5"]

    Root --> M2["状态持久化与角色隔离"]
    M2 --> M2a["DSH storage/storage-domain 持久化"]
    M2 --> M2b["先预留 childId 落盘再 startActivation"]
    M2 --> M2c["agent/created 按 subagent/descriptor 真理表 fail-closed 裁剪"]
    M2 --> M2d["Config 声明 .volatile() 原地热更新"]

    Root --> M3["统一在途分片并发上限"]
    M3 --> M3a["workflow.maxActiveShards (默认 6, 范围 1..20, 全角色共享)"]
    M3 --> M3b["超限返回 CONCURRENCY_LIMIT_REACHED; 完成即释放槽位"]
    M3 --> M3c["失控由 interrupt_agent / pureagy_cancel 终止"]

    Root --> M4["受信任 pureagy Host Runner"]
    M4 --> M4a["先预留 starting + hardDeadlineAt 再启动 agy_run.py"]
    M4 --> M4b["pureagy_wait(120s) / pureagy_cancel 归属校验与 starting 自愈"]
    M4 --> M4c["guard.js 拦截经 bash 直启 agy_run.py"]

    Root --> M5["原生 UI 与通信"]
    M5 --> M5a["Plugins 页配置卡: /dsh-pure owner-only RPC (512 KiB)"]
    M5 --> M5b["会话审计面板: pure-audit 命令 (4 KiB 目标 / 32 KiB 上限)"]

    Root --> M6["护栏、规则与技能"]
    M6 --> M6a["纯 JS 启发式防呆/防卡死护栏 + 写回护栏 + redaction-rules.json"]
    M6 --> M6b["bundledSkillDir 零复制挂载 Skills + rules-sync 自动同步 AGENTS.md"]
```

### 端到端控制流

```mermaid
flowchart LR
    Dev["开发者"] --> SettingsUI["Plugins 页配置卡 (plugins.bundle.config)"]
    SettingsUI <-->|"/dsh-pure RPC (512 KiB)"| SettingsRpc["settings-rpc.js (owner-only)"]
    SettingsRpc <--> Svc["模型目录与配置 (lib/model-catalog.js)"]
    Svc <--> HostCfg["DSH Profile Config (.volatile) + subagentModelSelection"]

    Dev --> AuditUI["会话面板审计 (pure-audit)"]
    AuditUI <-->|"commands Remote (JSON-in-text)"| Cmds["Session Commands (commands.js, recordInput=false)"]
    Cmds <--> Svc2["pure-service.js (model-catalog + audit-aggregator)"]

    Dev --> Pure["唯一模式: dsh-pure (5 角色委派 + pure_get_config + subagent-control + pureagy_wait/cancel)"]
    Pure -->|"局部单点改动"| Direct["主会话直出 (fs / fs-search / bash + 护栏)"]
    Pure -->|"delegate_scout / dev / design / review / research"| RoleDel["角色委派层 (role-delegation.js)"]

    RoleDel -->|"runner = dsh_subagent"| PreAlloc["1. 预留 childId + 预检 allowlist + 落盘 storage"]
    PreAlloc --> StartAct["2. startActivation (delivery=parent) 立即返回"]
    StartAct --> Created["3. agent/created 校验 subagent/descriptor 并施加 tools.restrict"]

    RoleDel -.->|"runner = pureagy"| PureAgy["预留 starting + hardDeadlineAt -> agy_run.py start -> pureagy_wait / cancel"]

    Storage[("DSH storage/storage-domain")] <--> PreAlloc
    Storage <--> Created
    Storage <--> PureAgy
```

---

## 2. 目录结构

```text
DSH-Pure/
├── cordis.patch.yml                # 声明唯一可见预设 dsh-pure、tool-policy 白名单与 bundledSkillDir
├── package.json                    # @local/dsh-pure，engines.dsh: ">=0.3.0-rc.5"
├── index.js / icon.svg / locale/   # 包入口、图标与中英文文案
├── README.md / DETAIL.md           # 使用说明与 DSH 插件详情页简介
├── SpecDesign.md                   # 本文档（架构与契约规格）
├── plugin/                         # DSH Host Cordis 插件层
│   ├── preset.js                   # dsh-pure 预设注册入口
│   ├── config.js                   # runner 判别联合 Schema (.volatile()) + configEditor 持久化
│   ├── rules-sync.js               # profile 加载时自动同步托管 $DSH_HOME/AGENTS.md
│   ├── pure-service.js             # Host 共享服务（组合 model-catalog + audit-aggregator）
│   ├── commands.js                 # 注册 pure-config / pure-models / pure-audit（JSON 信封）
│   ├── settings-rpc.js             # Plugins 页 owner-only RPC（/dsh-pure）
│   ├── state-store.js              # 会话角色白名单与 pureagy run 持久化存储
│   ├── role-delegation.js          # 5 角色委派工具 + pure_get_config + pureagy_wait/cancel + agent/created 裁剪
│   ├── policy.js                   # 主会话工具白名单
│   ├── guard.js & guard/           # 纯 JS 护栏（rules / path-guard / command-guard / result-guard）
│   ├── ctx-service.js              # 可选服务访问器（ctx.get）
│   ├── lib/                        # shared / session-classifier / model-catalog / audit-aggregator / pureagy-runner / rules-sync-core / rules-compose
│   └── preset-locale/dsh-pure/     # 预设中英文文案
├── client/                         # Web 客户端原生 React 组件（esbuild 编译生成 client/bundle.js）
│   ├── index.tsx                   # 注册 plugins.bundle.config 配置卡与会话侧栏审计
│   ├── RoleModelSettings.tsx       # 三场景 7 角色配置与工作流参数表单
│   ├── RoleCard.tsx / SettingsStatusBanners.tsx / dsh-model-helpers.ts
│   ├── ContextAuditPanel.tsx       # 会话上下文与委派审计视图
│   └── role-meta.ts / ctx-helper.ts / styles.ts / numeric-drafts.js / bundle.js
├── rules/                          # 规则源（base.md + profile-fullstack.md → AGENTS.md）
├── guards/                         # codebase-map.mjs 与 redaction-rules.json (+ sha256 / golden)
├── skills/                         # 零复制挂载的内置技能（puredev / pureagy / easyresearch）
├── scripts/                        # build-client / compose-rules / sync-review-bar / dsh-pure-sync / update / uninstall / sdk-smoke
└── tests/                          # Node 回归测试（Python 测试在 skills/*/tests/）
```

---

## 3. 核心机制与契约

### 3.1 角色委派、隔离与状态持久化

1. **主会话工具面**：主会话仅暴露官方基础工具、5 个语义角色委派工具、只读配置查询工具 `pure_get_config`、`@deepseek-ai/dsh-tool-subagent-control`（`send_message` / `list_agents` / `interrupt_agent` / `wait_agent`）与 `pureagy_wait` / `pureagy_cancel`。

| 角色委派工具 | 支持 Runner | 子代理 `tools.restrict` 白名单 | 用途 |
| --- | --- | --- | --- |
| `delegate_scout` | `dsh_subagent` | `read` `glob` `grep` | 本地只读侦察 |
| `delegate_design` | `pureagy` / `dsh_subagent` | `read` `read_image` `glob` `grep` `skill` | 架构设计与方案评审 |
| `delegate_dev` | `dsh_subagent` | `read` `read_image` `write` `edit` `glob` `grep` `bash` `skill` | 可写开发与测试 |
| `delegate_review` | `pureagy` / `dsh_subagent` | `read` `read_image` `glob` `grep` `skill` | 独立只读审查（按 `stage` 路由） |
| `delegate_research` | `dsh_subagent` | `read` `read_image` `glob` `grep` `skill` `web_search` `web_fetch` | 只读联网调研 |

2. **`delegate_review` 三场景路由**：`stage: "design"` → `roles.designReview`（设计审查）；`stage: "dev"` → `roles.review`（开发/代码终审）；省略或 `"standalone"` → `roles.standaloneReview`（独立审查）。`dsh_subagent` 对应 childId 前缀分别为 `pure-design-review-`、`pure-review-`、`pure-standalone-review-`。
3. **只读配置查询 `pure_get_config`**：仅暴露给主会话，实时返回脱敏的 `{ roles, workflow }`，供主代理在委派前核验角色路由/推理深度，并在初始化 `puredev` 账本时读取 `workflow.defaultDesignRounds`、`defaultReviewRounds` 与 `maxActiveShards`。
4. **`agent/created` 单一真理表**：
   - 无 `subagent/descriptor` → 主会话，按主模式白名单放行；
   - 有 `subagent/descriptor` 且同时满足：① `header.origin` 为空（任何非空 `origin`，包括 `subagent`、`side`、`rewind` 等一律直接拒斥）；② descriptor 的 `childId` 不等于当前会话 ID，且非本会话自有事件（优先扫描事件取 `seq`：`session.isOwnSeq(seq) === true` 视为自有；显式 `false` 视为权威的继承证据；其余结论不明时才回退到 `seq < inheritedEventCount`，且 `inheritedEventCount` 缺失即判为自有；`isOwnSeq` 仅在 `seq` 存在时调用；仅当 `seq` 缺失时要求显式 verified fork 元数据，此时以属性回退取得的 descriptor 不算继承证据）；③ 匹配已验证的用户 fork 独立根会话条件（显式 verified 元数据或 `isSeeded === true && inheritedEventCount > 0`）→ 作为独立根会话放行；
   - 其余带 `subagent/descriptor` 的会话一律按受管子会话执行 fail-closed 校验：若 `descriptor.childId !== sessionId`、`childId` 缺失、查询 `storage(childId)` 故障/缺记录、`status === "aborted"` 或 `record.role` 非法，立即锁定（deny-all）并抛错；`record.allowedTools` 非法类型（既非数组也非 `null`/`undefined`）同样立即锁定并抛错；有效记录按 `record.allowedTools ∩ ROLE_TOOL_ALLOWLISTS[record.role]`（缺省或为 `null` 时取完整角色白名单，空数组保持空集不回退扩权）施加 `tools.restrict`。主策略（`policy.js`）在预设探针或会话分类异常时同样 fail-closed 锁定。
5. **Delivery 与返回语义**：`delegate_*` 统一使用 `startActivation(..., { delivery: "parent" })`，立即返回 JSON `{ childId, name, role, runner, model }`，完成结果通过 DSH completion notice 异步投递。`dev` 返回附带 `nextRequiredStep: 'delegate_review(stage:"dev")'`；`design`（以及 `pureagy_wait` 终态 `completed` 的 `design` 运行）附带 `nextRequiredStep: 'delegate_review(stage:"design")'`。
6. **状态持久化与 GC**：子代理记录状态流转为 `active` → `aborted` / `completed` / `failed`。有效且可恢复的 Session（含归档会话）永久保留角色记录；7 天惰性 GC 仅清理 `aborted` 记录及已永久删除、无在线 handle 的 Session 记录。

### 3.2 统一在途分片并发上限

- 每个父会话由 `plugin/role-delegation.js` 实施统一的**在途并发分片硬上限** `workflow.maxActiveShards`（整数 `1..20`，默认 `6`，`.volatile()` 热更新后对下一次派发生效）。
- 开发、审查与全部委派角色共享该在途槽位（统计活跃 `dsh_subagent` handle、未终态 `pureagy` run 及派发中占位）；完成或取消后立即释放槽位。
- 缺失 `parentSessionId` 返回 `MISSING_PARENT_SESSION`（fail-closed）；超限返回 `CONCURRENCY_LIMIT_REACHED`（主代理须先等待现有分片完成或合并分片再续派）。
- 失控子代理由主代理调用 `interrupt_agent` 终止，`pureagy` 运行由 `pureagy_cancel` 终止。工作流审查轮次遵循 `workflow.defaultDesignRounds` / `defaultReviewRounds`（默认 2 轮）软约定。

### 3.3 `pureagy` 受信任 Host Runner

- **执行边界**：由 Host 直接以参数白名单、最小环境变量、临时只读 `settings.json`、`agy --sandbox` 与 JSON Schema 校验运行 `agy_run.py`。
- **预留与超时**：启动前先在 `storage` 预留 `{ runId, runDir, parentSessionId, role, runner: "pureagy", model, status: "starting", hasSpecRef, hardDeadlineAt }`（`--timeout` 格式化为 `${totalTimeoutSec}s`，硬截止含 30s grace + 60s 缓冲）；启动成功转 `running`，无 supervisor/终态产物失败转 `aborted`。
- **`starting` 自愈**：`pureagy_wait` / `pureagy_cancel` 均接受 `starting` 与 `running`。访问 `starting` 时依据 `final.json`、supervisor identity 与短 `wait` 探针纠正状态：进程存活转 `running`；有终态产物转对应终态；超宽限期（60s）无 live lock/identity/终态产物（或探针退出码 2 且超宽限期）转 `aborted` 纳入 7 天 GC；有 identity 但探针返回非 0/非 2 错误码或 `wait` 探测失联超宽限期转 `failed`。
- **等待、去重与载荷上限**：`pureagy_wait(runId, timeoutSec=120)` 校验 `parentSessionId` 归属与受控临时根目录；`final.json` 已落盘时直接读产物结算；同 `(runId, timeoutSec)` 在 15 秒内重复等待返回上次非终态结果并标 `deduped: true`。有效结构化成功唯一谓词为 `status === "SUCCESS" && structured_output_valid === true && runner_exit_code === 0`。模型可见结果压缩至 6 KiB UTF-8 以内（运行中 `progress` 截断至 1024 字符），完整产物保留在磁盘 `final_file`。
- **统一审查标准注入**：`skills/pureagy/assets/review-prompt.md` 通过 `{{REVIEW_BAR}}` 注入 `skills/pureagy/assets/review-bar.md`（由 `scripts/sync-review-bar.mjs` 原样同步自 `skills/puredev/references/review-bar.md`，并由契约测试校验一致），确保 `pureagy` 与 `dsh_subagent` 共用同一阻断门槛、8 类缺陷定义与不报清单；`review.schema.json` 支持可选 `reachability`、`e2eImpact` 与 `specScope`。
- **规格锚定与规格外形态信号（`specRef` / `writeSet`）**：`delegate_dev` 支持可选 `specRef` 与 `writeSet`（1..64 条经 `resolveRealWithTail` 校验严格落在工作区内的相对路径），在开发子代理正文头部注入 `冻结规格（specRef）` 施工反偏离约束与 `授权写集（writeSet）` 提示词软约束（声明未列入文件及前置 E2E 红测只读，非沙箱强制，停写后由主代理核 `git diff` 兜底）；`delegate_review` 传入 `specRef`（单行归一、上限 512 字符）时，`pureagy` 与 `dsh_subagent` 均在审查正文头部注入 `冻结规格（specRef）：<path>` 与 `specScope: "out-of-spec"` 指示，其中 `pureagy` 在有效结构化成功且 `out-of-spec` 条数 `N > 0` 时额外返回 `outOfSpecCount` 与 `outOfSpecNotice`。`pureagy` 设计模式（`design.schema.json` + `design-prompt.md`）强制结构化输出 `non_goals`、`validation_boundary`（单次边界校验）、`change_manifest` 与闭合 `test_plan`（`budget` / `e2e_cases` / `do_not_test`）。

### 3.4 配置 Schema、RPC 与审计协议

- **角色与工作流 Config（`.volatile()`）**：顶层字段为 `roles`（7 个角色档：`scout` / `design` / `designReview` / `dev` / `review` / `standaloneReview` / `research`）与 `workflow`（`defaultDesignRounds`、`defaultReviewRounds`、`maxActiveShards`，均为 `1..20` 整数）。
  - `runner: "dsh_subagent"`：`{ runner, provider, model, reasoningEffort }`，派发前经 Host `subagentModelSelection` 白名单预检；`reasoningEffort` 支持 `inherit|none|minimal|low|medium|high|xhigh|max`（默认 `high`）。
  - `runner: "pureagy"`：`{ runner, model, reasoningEffort: "inherit", totalTimeoutSec }`，推理档位随模型名后缀传递。
  - **加载恢复与写入严格边界**：Cordis Loader `Schema.transform`、`apply()` 启动加载及热更新（`loader/volatile-update` / `config/update`）对持久化中的旧版/未知/越界字段按字段回退默认并输出告警（跨角色非法 `runner` 整角色回退默认），避免升级阻断插件启动；所有写入路径（`normalizePureConfig`、`updateWithMeta`、`/dsh-pure` `config/save`、`/pure-config save`）始终严格校验并拒绝未知或非法键。
- **Plugins 页配置卡（`plugins.bundle.config`）**：通过 `plugin/settings-rpc.js` 在 `connection.rpc.handle('/dsh-pure', ...)` 提供 owner-only RPC（`config/get`、`config/save`、`models/list`，请求上限 64 KiB、响应上限 512 KiB，不写会话日志）。`agy models`（一次约 4 秒的网络探测）只在持久缓存 `$DSH_HOME/cache/dsh-pure/agy-models.json` 不存在/不可用时才执行；该缓存无有效期，唯一续期方式是 `models/list { refresh: true }`（设置卡「刷新模型列表」按钮，重探成功后重写缓存并重新拉取列表），进程内另有 30 秒内存复用仅用于减少重复读盘。缓存只保存 slug（读取时按 slug 字符集复校验、去重、上限 500 条）。按「设计 / 开发 / 独立审查」三场景与辅助角色分组；模型下拉与官方子智能体设置同源（`modelController.catalog()` + `subagentModelSelection.allowedRoutes()`，`catalog_fallback` 仅作未授权预览）。PureAGY 角色的模型字段是 `<select>`（「留空使用 agy 默认模型」+ `agy models` 目录全部 slug；配置值不在目录时额外保留该值并标注），目录不可用（`agy` 缺失/离线/目录为空）时回退为手填文本框。目录可用时不能手填目录外模型，`agy models` 新增的模型需点「刷新模型列表」后才会出现在选项中。
- **会话审计与命令（`plugin/commands.js`）**：注册 `pure-config`、`pure-models`、`pure-audit`，全部设 `recordInput: false`、采用 `schemaVersion: 1` JSON 输入/输出信封，入参在 `JSON.parse` 前硬限 64 KiB UTF-8 字节、输出硬限 32 KiB（`pure-models` 信封同 `models/list` 支持 `refresh: true` 强制重探，非布尔值报错）。会话面板仅在手动刷新时调用 `pure-audit`（目标 ≤4 KiB）：优先读取 `ctx.sessionProjections`（回退 `ctx.tokenMeter`）统计启发式 token/上下文分布，以受限并发（4）读取子 Session 并释放 `SessionObservation` 租约，输出最近 ≤12 条 `delegations` 摘要与 `hasDevWithoutReview` 告警；子代理会话返回 `session/agent-busy` 时由客户端映射为父会话查看提示。
- **Web 客户端构建**：`client/index.tsx` 及兄弟模块经 `scripts/build-client.mjs`（esbuild）生成 `client/bundle.js`，由 `npm run check:client` 与 `npm test` 校验同步。

### 3.5 运行期护栏与 Preset 参数

- **纯 JS 护栏（`plugin/guard.js` + `plugin/guard/`）**：
  - `tools/pre-execute`：依次执行 `agy_run.py` 直启拦截、敏感路径（`.env`/凭据目录）拦截、写回护栏（`checkWritePayload`，阻断 `[REDACTED:<Rule>]` 计数增长、网关占位符与固定前缀密钥写入，始终启用）与 bash 启发式防呆/防卡死护栏（交互命令、无超时网络命令、破坏性操作等，受 `enableChecker` 控制）。
  - `tools/execute` & `tools/post-execute`：基于 `guards/redaction-rules.json` 对工具输出执行不可逆 `[REDACTED:<Rule>]` 脱敏。
- **Preset 参数（`cordis.patch.yml`）**：`agent-instructions.maxBytes: 65536`；`bash-sandbox`（`timeoutMs: 60000` / `maxTimeoutMs: 600000` / `maxSpillBytes: 1`）；`compaction-basic.thresholdRatio: 0.68`；`tool-result-pruner`（`thresholdChars: 8192` / `headChars: 4096` / `tailChars: 1024`）；`tool-policy.allow` 含官方基础工具、5 个委派工具、`pure_get_config`、`pureagy_wait`/`pureagy_cancel`、4 个 subagent-control 工具与 `cua_run_code`。

---

## 4. 安全边界与联动建议

- **护栏与沙箱分工**：`command-guard.js` 定位为低延迟启发式防呆与防卡死护栏，对抗性执行隔离由 DSH OS 沙箱承担。
- **脱敏分工**：本地守卫提供不可逆 `[REDACTED:<Rule>]` 脱敏（PEM 块、固定前缀、上下文键名、`.env` 赋值，fail-closed）；网关侧（Magpie）负责可逆占位符代换（`/\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/`）与出网 PII/NER/OCR/流式还原；Web 侧（`web_search`/`web_fetch`）执行 PEM 块与固定前缀脱敏。未知键名与无模式随机密钥属于残余边界。
  - **JS/TS 源码标识符留白前提**：仅当匹配头（行前缀 + 裸键名 + 分隔符）属 JS/TS 语法位置且整行 `(`/`)` 配平（忽略字符串/注释内括号，CRLF 视作行尾）时，未加引号值才按源码标识符留白。允许位置：`const`/`let`/`var` 声明（含 `: 类型` 注解，不含 `declare const x = …`）；`function <name>(`（函数名可省略）参数默认值；`return {` / `export default {` 对象属性；修饰符（`public`/`private`/`protected`/`static`/`abstract`/`override`/`readonly`/`declare`，可带 `constructor(`）引出的字段；缩进属性行（camelCase 键、值小写开头或 `Type<Arg>` 泛型，且行内以 `,`/`;`/`)`/`//` 续行）。
  - **允许的值形态**：不含数字、`<64` 字符、仅 `[A-Za-z_$.]`（`.` 连接限定名）的标识符 / 成员链 / 本行闭合调用 / `Type<Arg>` 泛型，且后不紧跟单词字符；该残余边界仅影响「仅 `[A-Za-z_$]`、不含数字、大小写混合」令牌。
  - **仍强制脱敏**：含数字令牌、加引号的键或值、非标识符键、括号未配平（含远处多余 `)`）、值后跟散文、`declare const x = …`、bash `export`/`declare -x`/`readonly VAR=…`、`;` 或转义 `\n` 后的赋值、缩进属性中的 snake_case 键或大写/非标识符值（`Type<Arg>` 泛型除外；声明与字段位置的 snake_case 键仍按源码标识符留白），以及以 JS 关键字开头的 YAML/日志散文赋值（如 `return error from auth api_key=…`）。
- **CUA 与高敏会话**：高敏任务建议关闭 `ui-cua` 或使用独立 profile。
- **Magpie 联动建议**：保持 `Redact: true`，关闭 `RedactShape`；启用 `RedactPersonal` 或本地守卫模型时，将角色委派使用的 `custom/<provider>/<model>` 加入 `RedactAllow`；`SkipsRedaction` 仅授予可信本机/内网模型。
