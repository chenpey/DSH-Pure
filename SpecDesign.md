# EasyDev 设计规格（`SpecDesign.md`）

- **包名 / 模式 ID**：`@local/easydev` / `easydev`
- **运行底座**：DeepSeek Harness `>=0.4.0-rc.1`，Node `>=22.19.0`
- **版本**：`v0.57.2`

EasyDev 是面向 DeepSeek Harness 的全栈单模式扩展包，在模式选择器中暴露唯一预设 `easydev`，提供五角色委派隔离（DSH 原生子代理与 `agy acp` ACP 适配器）、分时模型路由与熔断、按模型自动压缩阈值、纯 JS 运行期安全护栏、内置规则与技能，以及 Plugins 设置卡、输入框上方任务 Dock 与会话侧栏 Agy 监控面板。

> **核心工程原则（Enforced over Told）**：**能够走工程约束的，绝不走提示词约束。** 凡是可以在运行时代码、工具白名单、Schema 校验、权限拦截、状态机门禁或静态单测中确定性强制执行的不变量，必须下沉为硬性工程约束（Enforced），不得依赖提示词约定（Told）兜底；提示词仅用于承载无法机械判定的语义判断、流程偏好与减少无效试错的辅助说明。所有后续需求、重构与评审均须遵守此原则。

---

## 1. 全景架构与控制流

```mermaid
flowchart LR
    Root["EasyDev"]

    Root --> M1["唯一模式与角色委派"]
    M1 --> M1a["唯一可见预设 easydev"]
    M1 --> M1b["5 角色委派 + easydev_get_config + easydev_todo + 统一 subagent-control (DSH + agy)"]
    M1 --> M1c["engines.dsh >=0.4.0-rc.1"]

    Root --> M2["状态持久化与角色隔离"]
    M2 --> M2a["DSH storage/storage-domain 持久化"]
    M2 --> M2b["先预留 childId 落盘再 startActivation"]
    M2 --> M2c["agent/created 按 subagent/descriptor 真理表 fail-closed 裁剪"]
    M2 --> M2d["Config 声明 .volatile() 原地生效"]

    Root --> M3["统一并发与质量门禁"]
    M3 --> M3a["workflow.maxActiveShards (默认 6, 范围 1..20, 全角色共享)"]
    M3 --> M3b["写集互斥 + G1/G2/G3/G4/B1/B2 硬门禁"]
    M3 --> M3c["统一由 interrupt_agent 终止在途子代理"]

    Root --> M4["agy acp ACP 适配器"]
    M4 --> M4a["内存运行句柄 + agy- 存储摘要 + 启动期对账"]
    M4 --> M4b["mode 锁定 default + session/request_permission 权限策略"]
    M4 --> M4c["unified-control 桥接 wait_agent / interrupt_agent / send_message / list_agents"]

    Root --> M5["原生 UI 与通信"]
    M5 --> M5a["Plugins 设置卡: /easydev owner-only RPC (512 KiB)"]
    M5 --> M5b["Agy 智能体侧栏: /easydev agy/list + agy/cancel (可见时每 5s 轮询)"]
    M5 --> M5c["任务 Dock (conversation.input.dock): /easydev todo/get (可见时每 5s 轮询)"]

    Root --> M6["护栏、规则与技能"]
    M6 --> M6a["纯 JS 运行期护栏 + 写回保护 + redaction-rules.json"]
    M6 --> M6b["bundled-skills 零复制注册 Skills + rules-sync 自动同步 AGENTS.md"]
```

### 端到端控制流

```mermaid
flowchart LR
    Dev["开发者"] --> SettingsUI["Plugins 设置卡 (plugins.bundle.config)"]
    SettingsUI <-->|"/easydev RPC (512 KiB)"| SettingsRpc["settings-rpc.js (owner-only)"]
    SettingsRpc <--> Svc["模型目录与配置 (lib/model-catalog.js)"]
    Svc <--> HostCfg["DSH Profile Config (.volatile) + subagentModelSelection"]

    Dev --> Pure["唯一模式: easydev (5 角色委派 + easydev_get_config + easydev_todo + 统一 subagent-control)"]
    Pure -->|"局部单点改动"| Direct["主会话直出 (fs / fs-search / bash + 护栏)"]
    Pure -->|"delegate_scout / dev / design / review / research"| RoleDel["角色委派层 (role-delegation.js + unified-control.js)"]

    RoleDel -->|"DSH 子代理"| PreAlloc["1. 预留 childId + 预检 allowlist + 落盘 storage"]
    PreAlloc --> StartAct["2. startActivation (delivery=parent) 立即返回"]
    StartAct --> Created["3. agent/created 校验 subagent/descriptor 并施加 tools.restrict"]

    RoleDel -->|"provider === agy"| AgyProvider["agy/provider: 内存句柄 + agy acp (ACP v1) + 权限策略 -> 统一控制面"]

    Storage[("DSH storage/storage-domain")] <--> PreAlloc
    Storage <--> Created
    Storage <--> AgyProvider
```

---

## 2. 目录结构

```text
EasyDev/
├── cordis.patch.yml                # 唯一可见预设 easydev、tool-policy 白名单与根级服务声明
├── package.json                    # @local/easydev，engines.dsh: ">=0.4.0-rc.1"
├── index.js / icon.svg / locale/   # 包入口、图标与中英文文案
├── README.md / DETAIL.md           # 使用说明与 DSH 插件详情页简介
├── SpecDesign.md                   # 本文档（架构设计与工程备忘）
├── plugin/                         # DSH Host Cordis 插件层
│   ├── preset.js                   # easydev 预设注册入口
│   ├── config.js                   # 配置校验 Schema (.volatile()) 与 configEditor 持久化
│   ├── bundled-skills.js           # 零复制注册内置技能 easydev / easyresearch（锚定 PACKAGE_ROOT）
│   ├── rules-sync.js               # profile 加载时自动同步托管 $DSH_HOME/AGENTS.md
│   ├── easydev-service.js          # Host 共享服务（模型目录与配置服务）
│   ├── commands.js                 # 注册 easydev-config / easydev-models（JSON 信封）
│   ├── settings-rpc.js             # Plugins 页与面板使用的 owner-only RPC（/easydev）
│   ├── state-store.js              # 会话状态存储（subagent- / agy- / todo- / spec- 前缀）
│   ├── role-delegation.js          # 统一路由、并发放行锁、8 工具注册与控制面中间件装配
│   ├── policy.js                   # 主会话工具白名单
│   ├── guard.js & guard/           # 纯 JS 护栏（rules / path-guard / command-guard / write-guard / readonly-shell / result-guard / waiver）
│   ├── ctx-service.js              # 可选服务访问器（ctx.get）
│   ├── lib/prompts/                # agy 路径业务提示词模板与 JSON Schema（design / review / common）
│   ├── lib/                        # shared / session-classifier / model-catalog / model-router / route-breaker / compaction-policy / compaction-sync / compaction-bootstrap / compaction-telemetry / delegation-boundary / role-prompt / design-output / git-snapshot / unified-control / dsh-subagent-provider / agy/{subagent-provider,provider,acp-client,permission,feeds,models,index} / todo-feeds / todo-manager / todo-turn-gate / audit-log / update-check / update-run / rules-sync-core / rules-compose
│   └── preset-locale/easydev/      # 预设中英文文案
├── client/                         # Web 客户端原生 React 组件（esbuild 编译生成 client/bundle.js）
│   ├── index.tsx                   # 注册 plugins.bundle.config 配置卡、输入框任务 Dock 与 Agy 侧栏
│   ├── types.ts                    # RPC 接口类型定义
│   ├── RoleModelSettings.tsx       # 三场景 7 角色配置、工作流参数、模型路由与按模型自动压缩阈值表单
│   ├── ModelRoutingSettings.tsx    # 分时模型路由规则编辑器（联动 routing-text.ts 与 provider-discounts.ts）
│   ├── CompactionSection.tsx       # 按模型（provider/model）压缩阈值表（核心场景自动压缩阈值，设置页唯一阈值表）
│   ├── RoleCard.tsx / SettingsStatusBanners.tsx / dsh-model-helpers.ts
│   ├── TodoDock.tsx                # conversation.input.dock 紧凑任务卡（内联 5s 轮询与 displayState 统计）
│   ├── AgyRunsPanel.tsx            # 会话 Agy 运行侧栏面板
│   └── role-meta.ts / ctx-helper.ts / notice-timing.ts / provider-discounts.ts / routing-text.ts / styles.ts / numeric-drafts.js / bundle.js
├── rules/                          # 规则源（base.md + profile-fullstack.md → AGENTS.md）
├── guards/                         # codebase-map.mjs 与 redaction-rules.json (+ sha256 / golden)
├── skills/                         # 零复制挂载的内置技能（easydev / easyresearch）
├── scripts/                        # build-client / compose-rules / easydev-sync / update / uninstall / audit-report / sdk-smoke / sdk-tool-surface-probe / lib/（cli-utils / uninstall-patch）
└── tests/                          # Node 回归测试（Python 测试为 skills/easydev/tests/test_ledger.py）
```

---

## 3. 角色委派与隔离机制

### 3.1 主会话工具面与五角色白名单

主会话仅暴露官方基础工具（`read` / `read_image` / `write` / `edit` / `glob` / `grep` / `bash` / `skill` / `cua_run_code`）、5 个语义角色委派工具、只读配置查询工具 `easydev_get_config`、会话任务进度工具 `easydev_todo` 与统一子代理控制面 `@deepseek-ai/dsh-tool-subagent-control`（`wait_agent` / `send_message` / `interrupt_agent` / `list_agents`）。主会话无 `web_search` / `web_fetch` 权限，联网能力统一收口到子代理角色；只读 Git 检视工具 `easydev_git_read` 仅授予审查角色家族。

四个控制面工具的 `value` 严格遵循宿主 JSON Schema（`wait_agent` 仅 `{ timedOut }`、`send_message` 仅 `{ messageId }`、`interrupt_agent` 仅 `{ accepted }`、`list_agents` 仅 `{ running, limit, agents }`）；EasyDev 的扩展载荷（`agyResults` / `runningAgy` / `pendingAgyResults`、续聊回执、取消细节、恢复/待决策/越界/任务同步提示）经 `plugin/lib/unified-control.js` 的 `tools/post-execute` 中间件写入模型可见的文本 `content`。

7 个角色配置档（`scout` / `design` / `designReview` / `dev` / `review` / `standaloneReview` / `research`）均支持 `inherit` / `auto` / DSH provider id / `agy`，默认全部 `inherit`。DSH 子代理路径按 `plugin/lib/delegation-boundary.js` 的 `ROLE_TOOL_ALLOWLISTS` 施加 `tools.restrict`；`agy` 路径由 ACP `session/request_permission` 施加等价权限边界（`canFetch` 同源派生自 `ROLE_TOOL_ALLOWLISTS`）：

| 角色委派工具 | DSH 子代理 `tools.restrict` 白名单 | 用途 |
| --- | --- | --- |
| `delegate_scout` | `read` `glob` `grep` | 本地只读侦察（纯本地，无 web 工具） |
| `delegate_design` | `read` `read_image` `glob` `grep` `skill` `web_search` `web_fetch` | 架构设计与方案产出（只读联网 `web_search` + `web_fetch`） |
| `delegate_dev` | `read` `read_image` `write` `edit` `glob` `grep` `bash` `skill` `web_search` | 可写开发与验证（支持 `writeSet` 限定写集） |
| `delegate_review` | `read` `read_image` `glob` `grep` `easydev_git_read` `web_search` | 独立只读审查（按 `stage` 路由；自动附带只读 Diff 快照） |
| `delegate_research` | `read` `read_image` `glob` `grep` `web_search` `web_fetch` | 只读联网深度调研（DSH 与 `agy` 均支持） |

`easydev_get_config` 仅暴露给主会话，实时返回脱敏的 `{ roles, workflow, models, routing }`，供主代理在委派或初始化账本前读取生效配置。

### 3.2 `delegate_review` 三场景路由与只读 Diff

`delegate_review` 按工作流阶段而非对象类型路由到 3 个审查档位（设计审查 / 开发审查 / 专项审查）：

- `stage: "design"` → `roles.designReview`（设计审查，DSH `childId` 前缀 `easydev-design-review-`）
- `stage: "dev"` → `roles.review`（本会话代码改动的交付前审，含初审、阶段增量与终审，前缀 `easydev-review-`）
- `stage: "standalone"` → `roles.standaloneReview`（专项审查已有 diff / PR / 存量代码，或用户显式指定走专项审查档位时即使审本会话变更也覆盖默认 `dev` 阶段，前缀 `easydev-standalone-review-`）；未传 `specRef` 时 `stage` 可省略并默认 `"standalone"`，传入 `specRef` 时 `stage` 必填（否则直接返回 `INVALID_ARGS`）。

审查角色在不拥有 `bash` 的前提下，通过两条只读通道获取 Git 变更：

1. **自动只读 Diff 快照（`plugin/lib/git-snapshot.js`）**：派发非 `design` 审查或显式传入 `baseRef` 时，Host 以 `execFile('git', ...)` 配合仓储加固标志（`--no-pager -c core.fsmonitor=false -c diff.external= -c core.hooksPath=<null>`、`--no-optional-locks`、`--no-ext-diff --no-textconv`）采集 `status --short`（≤8 KiB）、`diff --stat`（≤8 KiB）、排除构建产物/锁文件与 `SENSITIVE_DIFF_EXCLUDES` 敏感路径后的 patch 及过滤敏感名后的未跟踪文件清单，经 `redaction-rules.json` fail-closed 脱敏后注入 brief 头部。基线优先级为：显式 `baseRef` > 同会话最近成功 `delegate_dev` 的 `preDevSnapshot.ref`（仅 `stage: "dev"`）> `HEAD`；多仓父目录须显式传相对子目录 `cwd`，显式 `baseRef` 不可解析时 fail-closed 返回 `BASE_REF_UNRESOLVED`。快照 ≤16 KiB 内联（DSH 路径套随机 nonce 不可信围栏），超限时落盘至 `0700`/`0600` 隔离临时目录（24h 惰性清理），`agy` 路径通过 `extraReadRoots` 仅对该文件授予只读权限。
2. **专用无 Shell 工具 `easydev_git_read`**：在 `REVIEW_ALLOWLIST` 内开放 `status | diff | show | log | blame`，支持工作区内相对 `cwd`，严格校验安全 ref、拒绝 pathspec 魔术语法与通配符、经 `resolveRealWithTail` + `isSensitivePath` 校验路径并恒带 `SENSITIVE_DIFF_EXCLUDES`，输出上限 `1024..65536` 字节且 stdout/stderr 均 fail-closed 脱敏。

### 3.3 `agent/created` 会话分类与权限隔离真理表

`plugin/lib/session-classifier.js` 在 `agent/created` 阶段按单一真理表对每个会话执行 fail-closed 分类：

1. 无 `subagent/descriptor` → 主会话，按主模式白名单放行。
2. 有 `subagent/descriptor` 且同时满足：① `header.origin` 为空；② `descriptor.childId !== sessionId` 且该事件属继承事件（`session.isOwnSeq(seq) === false` 或 `seq < inheritedEventCount`）；③ 匹配已验证的用户 fork 独立根会话条件（显式 verified 元数据或 `isSeeded === true && inheritedEventCount > 0`）→ 独立根会话放行。
3. 其余带 `subagent/descriptor` 的会话一律视为受管子会话：校验 `descriptor.childId === sessionId`、`storage(childId)` 存在、状态非 `aborted`、`record.role` 与 `record.allowedTools` 合法，然后按 `record.allowedTools ∩ ROLE_TOOL_ALLOWLISTS[record.role]` 施加 `tools.restrict`；任何校验或存储异常一律锁定（deny-all）并抛错。主策略 `plugin/policy.js` 在分类或探针异常时同样 fail-closed 锁定。

### 3.4 统一在途分片并发上限、写集互斥与 G3 事后核对

- **共享并发槽位**：父会话所有委派角色（活跃 DSH 子代理、活跃 `agy` 内存句柄、派发中占位与 `send_message` 冷恢复占位）共享 `workflow.maxActiveShards`（整数 `1..20`，默认 `6`）硬上限；缺 `parentSessionId` 报 `MISSING_PARENT_SESSION`，超限报 `CONCURRENCY_LIMIT_REACHED`，结算或取消即释放槽位。
- **并行写集互斥（`findWriteSetConflicts`）**：同会话在途或派发中的 `dev` 分片按规范化写集判重，相同或互为祖先/后代目录即报 `WRITESET_CONFLICT`；未声明 `writeSet` 的 `dev` 分片视为占用整个会话工作区，仅支持串行执行（独立 git worktree 互不冲突）。
- **子树语义写集拦截**：`writeSet` 支持 1..64 条工作区内相对文件或目录路径，由 `plugin/lib/delegation-boundary.js` 的 `resolveWriteSetTargets` 与 `isPathInWriteSet` 统一编译与判定：精确命中直接放行，严格后代仅在条目为已存在目录或尚未创建（`ENOENT`）时放行，已存在普通文件/软链不扩展为目录前缀。DSH 在 `onAgentCreated` 中对所有非 `aborted` 的 `dev` 子代理注册 `attachDevPreExecuteGuard`（覆盖首轮与冷恢复，即使未声明 `writeSet` 或关闭 `enableChecker` 仍生效）：钉死 `baseCwdReal` 并对 `write`/`edit` 施加写集硬拦截，同时对 `bash` 施加 G-Git 只读 `git` 拦截；`agy` 在 `agy/permission.js` 对 `edit`/`delete`/`move` 施加写集硬拦截，并对 `execute` 施加同等 G-Git 拦截。
- **G3 写集事后核对**：`writeSet` 是 G3 写边界唯一真源（普通测试文件由主代理派发时并入 `writeSet`）。针对声明了 `writeSet` 的 `dev` 分片，首轮派发前与续聊前分别采集加固只读 git 基线（`repoRoot`、`HEAD`、`status --porcelain=v1 -z --untracked-files=all` 路径指纹）；结算时运行 `auditWriteSetChanges` 比对净变更（结合同会话并发兄弟 `dev` 分片的时间窗 `devShardWindows` 归因，避免并发兄弟写集误报；非 git 目录或 git 失败 fail-open）。检出越界时落盘 `writeSetViolation`（最多保留 20 条脱敏路径，敏感路径仅计 `sensitiveCount`），`agy` 终态移除 `nextRequiredStep`，DSH 在下次 `wait_agent` 投递 `[easydev_writeset]`（`dshWriteSetNotice`），并阻断关联 `todoId` 的标 `done`、`delegate_review(stage:"dev")` 与下游派发（`WRITESET_VIOLATION`）。

### 3.5 DSH 子代理结算、推理档位能力感知、路由熔断与有界恢复

- **异步派发与状态流转**：DSH 子代理先预留 `childId` 落盘再调用 `startActivation(..., { delivery: "parent" })` 立即返回派发回执（`dev` 回执附 `nextRequiredStep: 'delegate_review(stage:"dev")'`）。存储记录状态为 `active` → `aborted` / `completed` / `failed`，有效及归档会话保留记录，`turnSeq` 按单轮递增。状态切回 `active` 或 `completed` 时清空上一轮的 `stopReason`、`errorCode`、`failureKind`、`retryAfterMs` 与 `writeSetViolation`；`emptyReplyRecoveries` 在 `completed` 时清零。
- **推理档位能力感知降级**：DSH 派发前通过 `resolveDshReasoningSupport` 查询权威模型目录（`modelController.catalog()`）。目录明确声明能力且不含所配档位时，降级到模型 `defaultEffort` 或 `'inherit'`；能力未知时仅对 `-eco` 变体模型兜底降级，其余 fail-open 透传。降级记录在派发回执与 `dispatch` 审计事件的 `reasoningEffortDegraded` 中。
- **分时路由与熔断闭环（`plugin/lib/model-router.js` + `plugin/lib/route-breaker.js`）**：`provider: "auto"` 按当前北京时间（UTC+8）从 `config.models.<route>.entries` 解析有序候选池（单次派发最多 4 个候选）。DSH 每轮结算通过 `activeTurns` 去重回灌熔断器：
  - `MODEL_NOT_AUTHORIZED`：冷却 30 分钟；
  - 限流/配额（`429`、`usage limit`/`GoUsageLimitError`、`too many requests` 等共享规则 `QUOTA_RATE_LIMIT_RE`）：1 次即冷却 60 秒（有 `Retry-After` / `providerRetryAfterMs` 时夹逼 `1–300s`）；
  - 瞬时故障（`500/502/503/504`、Cloudflare `520–526`、`[code=upstream_error]`、`SERVER`/`TIMEOUT`/`TRANSPORT`/`STREAM_CLOSED`、`PI_AI_ERROR`/`EMPTY_REPLY`）：连续 3 次立即弹出走备选；弹出满 5 分钟后，下一次 `auto` 派发选择前由 `probeBindingViaLlm` 对首选候选发起单飞轻量 `ping`（`maxTokens: 32`、超时 20s，无会话内容），成功清态回切、失败再推 5 分钟；不可探测绑定（`agy`/`inherit`/`auto` 或 `NO_ADAPTER`）降级为到期后下一次真实派发半开试探。
  - 用户中止、`max_turns`、`max_tokens` 与业务错误不计入熔断；全部候选阻塞时 fail-open 放行。
- **DSH 失败有界恢复（按故障类型分档共享计数）**：`extractDshFailureDetail` 从结算载荷（含 `diagnostic` 模板 `Subagent failure (code: <CODE>[; HTTP status: <NNN>])`）归一化三类可恢复失败：`empty_reply`、`provider_transient` 与 `host_error`（无诊断错误）。三类共享同一计数器（`emptyReplyRecoveries`），按当前故障类型分档设限：`provider_transient` 至多 2 次、`empty_reply` 与 `host_error` 至多 1 次恢复 `send_message` 额度；结算时向父会话入队有界提示，在 `wait_agent` 投递 `[easydev_recovery]`（`dshRecoveryNotice`），在 `list_agents` 行尾追加 `emptyReply=` / `providerError=` / `hostError=HOST_ERROR` 标注。`provider_transient` 在恢复 `send_message` 前执行 `5–30s`（默认 15s）短退避；宿主放行成功后才原子递增计数器并记 `dispatch(trigger: 'recovery')` 审计。429/配额错误走熔断冷却，不做原地续聊。

### 3.6 G4 规格指纹过审门禁与设计产物原子落盘

- **G4 规格指纹门禁**：当 `delegate_dev` 传入 `specRef` 时，派发前依次校验工作区内路径、非敏感路径（`SENSITIVE_PATH`）、可读且 ≤2 MiB 的普通文件（`SPEC_FILE_UNREADABLE`），以及 `state-store.js` 的会话级 `spec-<sha256>` 审批记录（`status === 'approved'` 且当前磁盘 `sha256` 一致，否则报 `SPEC_NOT_APPROVED` 或 `SPEC_MODIFIED_AFTER_REVIEW`）。`delegate_review(stage: "design", specRef)` 派发与结算均校验文件指纹，审中改动/删除一律记 `rejected`（`verdict: 'modified_during_review'`）：
  - `agy` 路径：仅当 `completed`、JSON 结构与形状校验通过、`verdict === 'approve'`、零 `blockedQuestions` 且 `summary` 不以 `[条件放行]` 起头时记 `approved`；
  - DSH 路径：仅当 `completed`、审中文件未变、首行不以 `[条件放行]` 起头且末尾非空行唯一匹配 `EASYDEV_DESIGN_VERDICT: approve` 时记 `approved`。
  - 续审在新轮开始时重算磁盘 `sha256`，通过即刷新审批指纹；`spec-` 记录满 7 天惰性 GC。
- **设计产物原子落盘（`plugin/lib/design-output.js`）**：`delegate_design(outputPath=…)` 在结算前将设计稿原子写入工作区（限定工作区内、非 `.git`、非敏感路径、过 `write-guard.js` 校验——`write-guard.js` 导出 `buildKnownRuleNames` 与 `findKnownRedactedMarker`，`writeDesignFileAtomically` 仅对命中规则包已知 19 个规则名的脱敏标记 fail-closed 报 `DESIGN_WRITE_GUARD_BLOCKED`，文档占位符 `[REDACTED:<Rule>]` 正常放行，规则包加载异常仍 fail-closed 阻断；首轮遇既有文件报 `EEXIST`，续聊允许覆盖本 run 自有稿）。契约采用 **7 必填 + 6 可选**（兼容旧 13 字段；空可选节不渲染空壳节）：
  - `agy` 路径：`validateAgyStructuredShape('design')` 强校验 7 必填字段（`title`/`summary`/`non_goals`/`change_manifest`/`design`/`acceptance`/`open_questions`，其中 `acceptance` 为 1–5 条非空可观测行为且仍拒绝残余 `test_plan` 即 `test_plan(forbidden)`），6 个可选字段（`recommendation`/`validation_boundary`/`decisions`/`risks`/`alternatives`/`references`）仅在传入时验类型；由 `renderDesignMarkdown` 渲染为 `design.md` 并固定输出 `### 验收标准（acceptance）`（空回退 `- （无）`），对正文围栏外的 `#`/`##`/`###` 标题降级为 `####`（围栏内保持原样），检测同名渲染节（`DESIGN_HEADING_COLLISION`）、同父节重复标题（`DESIGN_DUPLICATE_HEADING`）、禁写标题（`DESIGN_FORBIDDEN_SECTION`），执行三级互斥体量门禁（附 Top-3 分节字节 `sectionBytes`：`>12 KB` 提醒 `DESIGN_OUTPUT_SIZE_REMIND`、`>16 KB` 软上限 `DESIGN_OUTPUT_SOFT_CAP`、`>24 KB` `DESIGN_OUTPUT_OVERSIZED`）及 `lintDesignRedundancy` **9 条规则**（既有 `DESIGN_MANIFEST_VERBOSE`（职责上限 80→50 字）、`DESIGN_MANIFEST_BULK_DELETE`、`DESIGN_CROSS_SECTION_DUP`、`DESIGN_REFERENCES_MISPLACED`、`DESIGN_DECISION_IN_APPENDIX`，新增 `DESIGN_ACCEPTANCE_VERBOSE`、`DESIGN_TEST_FILE_LEAK`、`DESIGN_IMPL_DETAIL_SMELL`、`DESIGN_SLOT_BLOAT`，均围栏外生效、每规则上限 3 条；不检查正文 `file:line`）并随 `warnings` 回报；渲染超 24 KB 时 `onAgyBeforeSettle` 调 `renderOversizedDesignDraft` 写入带「未冻结超限回收稿 · 不可直接进设计审」横幅草稿并置 `designOutputOutcome: 'oversized_draft'`、`agy/provider.js` 透出 `pending.designOutputOversized = true`（`value.designOutputOversized === true`）与 `pending.structured` 错误码 `DESIGN_OUTPUT_OVERSIZED`（不走 `designOutputSummary`）；JSON 截断或形状校验失败（`DESIGN_OUTPUT_TRUNCATED`）时由 `renderTruncatedDesignDraft` 将原始输出（≤256 KiB）带「截断稿 · 仅供回收」横幅落盘，终态标 `designOutputTruncated: true`、`designOutputOutcome: 'truncated_salvaged'`，严禁直接作为冻结设计。
  - DSH 路径：由 `inspectDesignMarkdown` 检查首行版本头（`版本: vN`）、多份顶层 `## 冻结施工规格`、同父节重复标题、禁写标题（`DESIGN_FORBIDDEN_SECTION`）、缺 `### 验收标准` 节告警（`DESIGN_MISSING_ACCEPTANCE`）、同口径三级互斥体量门禁（`>12 KB` `DESIGN_OUTPUT_SIZE_REMIND`、`>16 KB` `DESIGN_OUTPUT_SOFT_CAP`、`>24 KB` 置 `oversized` 并触发 `DESIGN_OUTPUT_OVERSIZED`，附 Top-3 `sectionBytes`）与 `lintDesignRedundancy` **9 条规则**（同上，职责上限 50 字）；续聊（`turnSeq > 1`）首行缺版本头时拒绝覆盖并报 `MISSING_VERSION_HEADER`；`oversized` 为真时由 `dsh-subagent-provider.js` 包装 `renderOversizedDesignDraft` 写入并置 `designOutputOutcome: 'oversized_draft'`、`formatDesignOutputNotice` 输出专属超限回收提示。`resolveDesignReviewSpecContext` 命中 `isSalvageDesignDraft`（截断稿或超限未冻结回收稿）时前置拒审并返 `DESIGN_DRAFT_NOT_FROZEN`（记 `dispatch_rejected`）；所有落盘结果均以 `designOutputOutcome` 透传进 `settlement` 审计。

---

## 4. `agy acp` 适配器

### 4.1 协议、进程沙箱与 `mode=default` 锁定

`plugin/lib/agy/provider.js` 与 `plugin/lib/agy/acp-client.js` 通过 stdio NDJSON JSON-RPC 驱动每轮独立拉起的 `agy acp`（ACP `protocolVersion: 1`），业务策略与存储由 `plugin/lib/agy/subagent-provider.js` 注入。

- **进程隔离**：只读角色在 macOS 下由外层 `/usr/bin/sandbox-exec` Seatbelt 规则锁死 `cwd` 与 `$HOME` 写权限（放行 `~/.gemini`、`~/Library/Caches` 与临时目录）；非 macOS 与可写角色使用 `agy acp --sandbox --process-per-session`。环境变量按白名单透传，剥离 `API_KEY` / `TOKEN` / `SECRET` / `PASSWORD` / `CREDENTIAL` / `AUTH` 类变量。
- **模式锁定与漂移即中止**：`session/new`（`mcpServers: []`）后立即将 `mode` 锁定为 `'default'`（`session/set_config_option`，失败回退 `session/set_mode`），并武装 `pinnedModeId = 'default'`。运行期任何 `current_mode_update` 或 `config_option_update` 偏离 `'default'` 时，立即以 `AGY_MODE_DRIFT` 触发 `failProtocol` 并 SIGKILL 子进程，同时阻断待决权限回调。
- **模型下发**：角色配置形态为 `{ provider: 'agy', model, reasoningEffort: 'inherit', totalTimeoutSec, stallTimeoutSec? }`（`totalTimeoutSec` 范围 `30..7200`，默认 `1200`；可选 `stallTimeoutSec` 为 `0` 关闭或 `30..7200`，默认 90s 无进展看门狗，在途工具执行期不触发常规停滞熔断；`0` 只关常规无进展熔断 `AGY_STALLED`，不屏蔽连续 ≥2 次拒权后 30s 的 `AGY_STALLED_AFTER_DENY`，`totalTimeoutSec` 总超时始终生效）。通过 `session/set_config_option(model, slug)` 下发模型并回读实际生效的 `effectModel` 与 `effectThoughtLevel`；与请求不一致时记入 `warnings`。

### 4.2 唯一权限边界 `session/request_permission` 与只读 Shell 白名单

`plugin/lib/agy/permission.js` 按 `readonly` 与 `workspace-write`（`dev`）两类能力执行 fail-closed 裁决：

- `think`：放行。
- `read` / `search`：`read` 必须带目标路径且位于 `cwd`、内置技能目录 `PACKAGE_ROOT/skills/`（realpath 归一化）或宿主审查 `extraReadRoots` 内；`search` 无目标路径放行（用于搜索工具），带路径时走同一 containment 校验。
- `edit` / `delete` / `move`：`readonly` 一律拒绝；`workspace-write` 要求目标路径位于 `cwd` 内且命中 `writeSet` 子树白名单。
- `execute`：要求非空 `CommandLine`，统一拒绝 `IsDaemon` 后台常驻请求（`daemon_denied`），并通过 `commandCheck` 审核（`dev` 角色透传 `gitReadOnly: true` 启用 G-Git 只读 `git` 白名单）；`readonly` 角色额外先经 `plugin/guard/readonly-shell.js` 引号感知词法白名单校验（允许单条或最多 6 段 `&&`/`;`/`|` 只读链，拒绝重定向/子 shell/后台/通配符与跟随软链的递归选项；支持单个工作区内 `git -C <dir>` 且校验其 `.git` 与 `commondir` 均在 `cwd` 内）。
- `fetch`：仅 `canFetch === true` 角色（`design` / `research`）放行，其余返回 `fetch_denied`。
- `switch_mode` 与未知/`other` 工具类型：一律按 `unknown_kind` 拒绝。除 `session/request_permission` 外的服务端带 `id` 请求统一回 `-32601 Method not found`。

### 4.3 生命周期、等待载荷预算（16 KiB）与同会话多轮追问

- **内存句柄与对账**：活跃运行存于进程内 `Map<runId, handle>`，`state-store.js` 以 `agy-` 前缀持久化精简摘要（满 7 天惰性 GC）；Host 启动时 `abortStaleAgyRuns()` 将遗留非终态记录对账为 `failed`（`stopReason: 'host_restart'`）。超时或 `interrupt_agent` 取消先发 `session/cancel`，5s 宽限后 SIGTERM、再 2s SIGKILL。`settle()` 在 `finalized` 门禁内先完成异步 `onBeforeSettle`（G3/G4/设计落盘）与 `updateAgyRun`，再向 `wait_agent` 发布终态。
- **16 KiB 载荷预算**：存在在途 `agy` 运行且未指定 `timeout_ms` 时，`wait_agent` 默认等待 `180000` ms。`completed` 但输出为空时改判 `failed`（有权限拒绝记 `AGY_TOOL_DENIED`，否则 `AGY_EMPTY_OUTPUT`）。终态 JSON 超过 16 KiB 时分两级压缩并标 `truncated: true`：① `structured.ok === true` 时丢弃重复 `text`、保留完整 `structured.value`；② 仍超限时将完整结果落盘至隔离临时目录（`0700`/`0600`，24h 清理）并返回 `overflowPath` / `overflowBytes` + 二分截断 `text`。
- **同会话多轮追问**：对已终态 `agy` 运行调用 `send_message` 进入 `handleAgyContinue`，按 `acpSessionId` 互斥并占 1 个并发槽位；每轮新建 `runId` 与子进程，继承源运行的 `role` / `mode` / `cwd` / `writeSet` / `todoId` / `hasSpecRef`，按当前配置重新解析模型（`auto` 优先匹配源模型对应的 `agy` 条目）。优先使用 `session/resume`（不回放历史），否则使用 `session/load`（回放期间静默忽略事件并清空累积器），随后重新锁定 `mode=default` 与模型并发送本轮追问正文。轮次从 `round: 1` 递增并锚定该 ACP 会话最新一轮；已回收或因 `AGY_TOOL_DENIED` / `AGY_EMPTY_OUTPUT` / `AGY_MODE_DRIFT` 失败的句柄不可续聊（`AGY_CONTINUE_UNAVAILABLE`），远端会话缺失报 `AGY_SESSION_NOT_FOUND`。

### 4.4 业务提示词组装与 `specRef` / `blockedQuestions` 闭环

- **模板与审查标准单源注入**：`plugin/lib/role-prompt.js` 的 `composeAgyPrompt` 负责组装 `plugin/lib/prompts/{common,design,review}-prompt.md` 与 `{design,review}.schema.json`；审查模板中的 `{{REVIEW_BAR}}` 自动注入 `skills/easydev/references/review-bar.md` 正文，与 DSH 审查共享同一标准。
- **规格与 `out-of-spec` 信号**：派发 `agy` 角色前以 `validateAgySpecRef` 校验 `specRef` 严格位于工作区内；带 `specRef` 的审查结果中存在 `specScope === 'out-of-spec'` 条目时，终态附带 `outOfSpecCount` 与 `outOfSpecNotice`。
- **待决策提示（`decisionNotice`）**：`wait_agent` 收回的 `agyResults` 若含非空 `blockedQuestions`，`unified-control.js` 在文本载荷中按 `decisionNotice → dshRecoveryNotice → todoReminder` 顺序注入有界 `[easydev_decision]` 提示（单题 ≤80 字符、每 run ≤2 题、每批 ≤3 个 run、整条 ≤1200 字符），提醒主代理按规程裁决或上呈用户。

---

## 5. 会话任务进度与回合结束闸门

### 5.1 `easydev_todo` 账本、依赖图与派发门禁

- **账本与原子存储**：主会话通过 `easydev_todo`（`init` / `add` / `update` / `get`）维护会话级任务清单（`init` / `add` 的批量字段正名为 `items`，`todos` 作为别名在入口归一化，两者并存取 `items`；批量载荷不可用时 `INVALID_ARGS` 文案附带原因：缺键时列出实际收到的顶层键、非数组时的实际类型、空数组或超过 `MAX_TODO_ITEMS` 的条数），存入 `state-store.js` 的 `todo-<sessionId>` 键（特殊字符自动哈希为 `todo-h-<sha256前32位>`）。所有写入与单调自增 ID（`t1`, `t2`…，`replace: true` 重建时 `nextSeq` 保持递增）在 `withKeyLock` 内原子完成；存在未完成项时 `init` 需显式传 `replace: true`（否则 `TODO_REPLACE_REQUIRED`）。`todo-` 记录仅在超过 24 小时冷启动窗且确认会话永久删除时清理。
- **依赖图与并行建议**：任务项支持 `writeSet`（1..64 条，传 `todoId` 派发 `delegate_dev` 且未显式指定 `writeSet` 时自动继承）与 `dependsOn`（最多 16 项，写入时拒绝自依赖、悬空引用与全图环路）。每次响应附带只读 `parallelHint`（`advisory: true`，含 `readyTodoIds`、`readyBatch`、`conflictPairs`、`remainingSlots`、`maxActiveShards`，以及伪依赖 `disjointDependsOn` 与缺写集就绪项 `unscopedReadyIds`）。`wait_agent` 入口（等待前）经 `getMissedParallelReady` 探测单派 `dev` 漏并行：存在恰好 1 个在途 `dev`（带非空 `writeSet`）、剩余槽位 `>=1` 且仍有写集互斥的就绪任务时，经模块级 `WeakMap` 在非 error 返回时投递非阻断 `[easydev parallel]` 提醒（DSH 追加 `content` 文本块、`agy`/混合写 `enrichedPayload.parallelNotice`，不改动 `decision.value`）并记入 `wait_cycle.missedParallelReadyCount`。`update` 支持 `decision: "user|parent|default: <摘要>"`（1..500 字符，脱敏落盘为 `{ runId, source, summary, resolvedAt }`）。
- **硬门禁（G1 / G2 / B1 / B2）**：
  - **G1（标 `done` 门禁）**：`easydev_todo(op:"update")` 将任务置为 `done` 时校验会话 run 快照——存在未裁决 `blockedQuestions` 且未带 `decision` 报 `UNRESOLVED_DECISIONS`，存在未核销 `writeSetViolation` 且未带 `decision` 报 `WRITESET_VIOLATION`；携带 `decision` 可与 `status: "done"` 同次原子核销。
  - **G2 + B1/B2（派发前唯一校验边界）**：`dispatchRole` 在纯参数校验后调用一次 `normalizeTodoId`，仅在显式传 `todoId` 或角色为 `dev` / `review` 时单次读取任务清单，并在快照与占槽前执行 `checkDispatchGates`：
    1. 存在未终态任务时，`dev` / `review(stage:"dev")` 缺 `todoId` 报 `TODO_ID_REQUIRED`（附前 5 个未关闭项 ID）；
    2. 清单存在时，`dev` / `review` 传入未知 `todoId` 报 `TODO_ITEM_NOT_FOUND`；
    3. `review(stage:"dev")` 对应任务 `dependsOn` 为空报 `REVIEW_DEPENDS_ON_REQUIRED`；
    4. `dependsOn` 含非 `done`/`skipped` 或悬空项报 `DEPENDENCY_NOT_SATISFIED`；上游或本项存在未裁决问题/未核销写集越界报 `UNRESOLVED_DECISIONS` / `WRITESET_VIOLATION`（`send_message` 续聊豁免）。

### 5.2 读时拼接、自动推进与输入框上方紧凑 Dock

- **单一真相源与读时拼接**：`todo/get`（经 `plugin/lib/todo-feeds.js` 桥接至根域 `settings-rpc.js`）直接读取 `subagent-` 与 `agy-` 记录，过滤 `aborted` 后按 `todoId` 聚合运行状态，并核对内存活跃句柄（离线非终态投影为 `interrupted`）。派生状态 `displayState` 优先级为：`done` → `skipped` → `blocked` → `running` → `needs_decision`（最近 `completed` 轮带未裁决 `blockedQuestions`）→ `awaiting_review` → `shard_failed` → `in_progress` → `pending`。并行 `dev` 与重叠并行分片的失败记录永久保留为 `hasFailedRuns: true` 直至任务终态；仅非 `dev` 严格串行重试成功可覆盖先前的失败分片。
- **自动推进与同步提醒**：带 `todoId` 派发成功时将 `pending` 自动推进为 `in_progress`；白名单角色（`scout` / `research` / `design` / `dev`）分片正常结算落库后，若该项处于 `awaiting_review` 且无未覆盖失败与写集越界，自动批量推进为 `done`（`wait_agent` 收尾幂等兜底）；`review`、`needs_decision`、`shard_failed`、并行未齐与越界项留待主代理显式处理。会话存在未关闭项时，`wait_agent` 附带一行 `[easydev_todo]` 同步提醒，按互斥单桶 `待决策 → 待验收 → 写集越界 → 分片失败 → 进行中无分片 → 可能未同步 → 未完成` 分类。
- **输入框上方紧凑 Dock（`client/TodoDock.tsx`）**：注册到 DSH 公开插槽 `conversation.input.dock`（`id: 'easydev-todo-dock'`, `order: 10`），复用宿主 `--dsh-composer-*` / `--dsw-*` 视觉 token，页面可见时每 5 秒轮询（隐藏暂停、切回即刷）。默认折叠显示「任务」与按 `displayState` 统计的分段计数，展开后每行展示标题与状态标记（`needs_decision` 使用琥珀色带芯环），列表限高 180px 并在溢出时显示「共 N 项 · 滚动查看全部」；空清单或源不可用时不渲染。

### 5.3 回合结束待验收与越界闸门（`agent/turn-stopping`，G-Turn）

`plugin/lib/todo-turn-gate.js` 挂载于宿主串行事件 `agent/turn-stopping`。当模型结束本步且无 `nextStep` 时，同时检查 `todo/get` 快照中的两类未收尾项：① 处于 `awaiting_review` 且无在途/失败分片的待验收项（`pendingAwaitingReviewIds`）；② 非 `done`/`skipped` 且含未核销 `writeSetViolation` 且无在途分片的写集越界项（`pendingWriteSetViolationIds`），合并去重后最多取 8 项 ID（`unlinkedInProgress` 仍排除）。命中任一类即经 `agent.inject` 注入一条 `source.kind: 'easydev-todo-gate'` 的用户消息（按仅待验收 / 仅越界 / 两者兼有生成对应指引并附 `getSyncReminder` 文案），令循环续走一步完成验收或核销。进程内以 64 容量 LRU `Map<sessionId, lastTurn>` 保证每会话每回合至多注入 1 次；无 `inject`、`signal.aborted`、无会话或读取/注入异常均静默跳过，并以 `todo_gate` 事件留痕。

---

## 6. 配置、RPC、更新机制与前端架构

### 6.1 配置 Schema 与按模型自动压缩阈值

- **配置模型（`plugin/config.js`）**：声明 `.volatile()` 原地更新。顶层包含 `roles`（7 角色档）、`workflow`（`defaultDesignRounds` / `defaultReviewRounds` / `maxActiveShards`，均 `1..20`）、可选 `models`（分时路由表）与可选 `compaction`（`{ modelPolicies }`，0..64 条，每条 `{ provider, model, thresholdRatio }`，`thresholdRatio` 为 `[0.15, 0.90]` 内最多两位小数，拒绝 `inherit`/`auto`/`agy` 与重复键）。所有写入路径统一走 `normalizeEasyDevConfig` 严格校验，未知或非法键直接抛 `TypeError`。
- **推荐阈值与自动物化（`compaction-policy.js` + `compaction-sync.js` + `compaction-bootstrap.js`）**：
  - 推荐公式：`W <= 65536` 或缺窗口不推荐（沿用 `cordis.patch.yml` 的 0.68 回落）；其余取 `min(W × 0.68, 400000) / W` 保留两位小数并钳制 `[0.15, 0.90]`（200K → 0.68、1M → 0.40、1.05M → 0.38、4M → 0.15），触发点 `floor(min(W × r, W − 32768))`。
  - 生效值 = 显式覆盖 ?? 推荐；等于 0.68 的条目不写入 `preset-easydev` 的 `compaction-basic.modelPolicies`，全空则省略该键。
  - 物化以 `configEditor.configuration()` 中 `preset-easydev` 的 `inherited` 为底浅克隆至 `compaction-basic.config`，经 `canonicalDeepEqual` 判等——等价则跳过 `editor.edit()`（零预设抖动）。
  - Host 加载 `settings-rpc` 时由 `compaction-bootstrap` 在 `loader.await()` 后自动物化（可重试异常按 `[300, 1200, 3000]` ms 重试，并发共享同一 in-flight promise）；设置页保存时同步执行并返回 `compactionSync`（`synced` / `unchanged` / `skipped` / `failed`），同步失败不回滚已保存配置。

### 6.2 Plugins 设置卡与 `/easydev` Owner-Only RPC

`plugin/settings-rpc.js` 在 `connection.rpc.handle('/easydev', ...)` 提供 owner-only 通道（请求上限 64 KiB、响应上限 512 KiB，不写会话日志），端点包括 `config/get`、`config/save`、`models/list`、`update/check`、`update/run`、`agy/list`、`agy/cancel`、`todo/get`。

- **模型目录与缓存（`plugin/lib/model-catalog.js`）**：`models/list` 并列返回 `dshCatalog`（含 `contextWindow`，缺失时以并发上限 4 调用 `llm.resolveModelInfo` 回填）、`dshAuthorized`、`agyCatalog` 与 `agyStatus`。DSH 目录具 30 秒实例级 TTL 缓存与 in-flight 去重（空目录与 `unavailable` 不缓存）；`agy models` 持久缓存于 `$DSH_HOME/cache/easydev/agy-models.json`（上限 500 条），由 `models/list { refresh: true }` 显式刷新。
- **内置更新与重启推导（`update-check.js` + `update-run.js` + `scripts/easydev-update.mjs`）**：
  - `update/check`（1 分钟缓存，实时拼接 `updating` 进程内状态）比较运行版本 `current`（启动时读取缓存）、profile 磁盘版本 `installed` 与远端版本 `latest`，实时推导 `hasUpdate` 与 `restartRequired`（`installed > current`），驱动设置页顶部三态横幅（`restart-required` / `up-to-date` / `update-available`）。
  - `update/run` 合并并发调用（共享 `globalThis[Symbol.for('easydev.updateState')]`），在 `package.json.lock` 与 `.plugin-manager/run.json` 护栏下（最长等待 30s 指数退避）串行调用 `scripts/easydev-update.mjs`（超时 300s；单次 pnpm 90s，仅对瞬时网络/git 错误按 2s、5s 重试至多 2 次，若磁盘版本已变化即判成功并执行 `easydev-sync --apply`）。更新结果 best-effort 写入 `$DSH_HOME/cache/easydev/update-last.json` 供排障。前端在客户端热重载重建卡片时若检测到 `updating: true`，自动恢复忙碌态并以 700ms 轮询至结束。
- **设置卡布局（`client/RoleModelSettings.tsx`）**：自上而下为「更新横幅 → 工作流软预算与并发上限 → 模型路由 → 设计 / 开发 / 专项审查三场景 → 辅助角色 → 核心场景自动压缩阈值表（设置页唯一一份按模型阈值表，覆盖全部可压缩目录模型、核心角色具体模型与目录外显式覆盖）」，底部附 `position: sticky` 操作条与告警摘要镜像；角色卡片底部只读显示当前生效压缩阈值。

### 6.3 会话命令、Agy 侧栏面板与前端构建

- **会话命令（`plugin/commands.js`）**：注册 `easydev-config` 与 `easydev-models`，设 `recordInput: false`，采用 `schemaVersion: 1` JSON 信封（入参 ≤64 KiB、输出 ≤32 KiB）。
- **Agy 侧栏面板（`client/AgyRunsPanel.tsx`）**：注册到 `conversation.session.panel.section`（`id: 'easydev-agy'`, `order: 55`），通过 `plugin/lib/agy/feeds.js` 跨 realm 读取在途与最近 20 条历史 `agy` 运行（摘要 ≤400 字符），可见时每 5 秒轮询。`agy/list` 经 `todo-manager.js` 的 `annotatePendingDecisions` 按与 Dock / G1 一致的口径为带 `blockedQuestions` 的历史行派生 `pendingDecisionCount` 与 `decisionResolution`（未裁决行显示「待决策 n」角标，已处理行在明细中标明裁决来源或续聊收敛轮次）；取消按钮按 `runId` 集合独立跟踪禁用态。
- **前端构建**：`client/*.tsx` / `.ts` 由 `scripts/build-client.mjs`（esbuild）编译为单文件 `client/bundle.js`，通过 `npm run check:client` 与 `npm test` 校验同步。

---

## 7. 安全护栏、脱敏与可观测性

### 7.1 纯 JS 运行期护栏

`plugin/guard.js` 与 `plugin/guard/` 在零外部依赖、零冷启动延迟下拦截高危操作与凭据外泄：

- **路径与凭据防护（`path-guard.js`）**：凭据目录清单（`credentialDirNames` / `homeOnlyCredentialDirNames` / `credentialSubpaths`）与正则统一由 `guards/redaction-rules.json` 在 `loadRulePack()` 动态编译，覆盖 `read`/`write`/`edit`/`glob`/`grep`/`easydev_git_read` 等工具。
- **出网输入防泄密护栏（G-Web，`guard.js`，不受 `enableChecker` 开关影响）**：在 `if (!cfg.enableChecker) return` 之前无条件挂载于 `tools/pre-execute`，覆盖 `web_search` 与 `web_fetch`。规则包不可用时 fail-closed 拒绝（审计 `ruleId: 'pack_unavailable'`）；`web_search` 扫描 `query` 中的固定前缀密钥、`/Users/...` 或 `/home/...` 本地路径及当前工作区路径段（`cwd` 至少两级且按完整路径段匹配）；`web_fetch` 对 `url` 原文及 `decodeURIComponent(url)` 扫描固定前缀密钥与完整 `cwd` 路径段；命中即拦截并记 `guard` 审计（`ruleId: 'web_input_guard'`）。
- **写回护栏（`write-guard.js`，不可豁免）**：硬拦截向工作区文件写入 `[REDACTED:<Rule>]`（计数增长）、网关占位符（`/\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/`）与固定前缀密钥。
- **命令防呆/防卡死护栏（`command-guard.js`）**：拦截交互命令、无超时网络命令、破坏性操作（`rm -rf` 仅放行 `/tmp`、`/var/tmp`、工作区内 `scratch/`、`node_modules`、`dist`、`build`、`test-results` 及 `.tmp-*`）；闭合且定界符被引用的多行 heredoc 正文在语句切分前剥离以避免提交信息误判（`findFixedSecret` 始终扫原文）；`env`/`printenv` 管道仅放行无选项单变量精确匹配；`file://` URL 还原为本地路径并配合引号/反斜杠感知的重定向扫描执行敏感路径检查；**G-Agy** 拦截通过 `bash` 直启 `agy` CLI（仅放行单参数探针 `--version`/`--help`/`-V`/`-v`/`-h`，受 `enableChecker` 控制）；**G-Git** 当传入 `gitReadOnly: true`（由 DSH `dev` 的 `attachDevPreExecuteGuard` 与 `agy dev` 的 `agy/permission.js` 共同启用）时，仅放行 15 个只读 `git` 子命令（`DEV_GIT_SUBCOMMANDS`：`diff`/`log`/`show`/`status`/`grep`/`blame`/`ls-files`/`rev-parse`/`describe`/`rev-list`/`merge-base`/`ls-tree`/`check-ignore`/`cat-file`/`shortlog`，不含 `symbolic-ref`，支持 `git -C <dir>` 并向下传播至命令替换与 `bash -c`），拒绝所有写子命令及 `diff`/`log`/`show` 的 `--output` 写盘参数。
- **输出脱敏与大输出运行期提示（`result-guard.js`）**：`tools/execute` 与 `tools/post-execute` 对输出执行不可逆 `[REDACTED:<Rule>]` 脱敏。脱敏后对非 error 且含 `content` 数组的超限结果（`bash`/`execute` >8192 字符，读取/搜索及 `easydev_git_read`/`easydev_todo`/`web_search`/`web_fetch` >32768 字符）克隆 `content` 追加一条中性提示（不含「已完整返回」，不宣称全文落盘，兼容宿主 `spill-policy` 截头行为），并在 `tool_io` 记 `largeOutput: true` 与首行脱敏命令摘要 `commandSummary`（≤120 字符）；`tools/post-execute` 无改写时原样透传上游 `decision`（不增 `value` 自有键）。
- **误报豁免（`waiver.js`，opt-in）**：支持单行 `easydev-guard:allow` 与仓外忽略文件 `$DSH_HOME/easydev-guard-ignore`（仅豁免固定前缀扫描与上下文密钥，硬不变量永不豁免，每次豁免记 `guard(action: "waive")` 审计）。

### 7.2 脱敏分层与联动配置

- **本地守卫**：负责不可逆 `[REDACTED:<Rule>]` 脱敏（PEM 块、固定前缀、上下文键名、`.env` 赋值，fail-closed）。对符合 JS/TS 声明、参数默认值、对象属性或类字段语法位置且整行括号配平的纯标识符值（不含数字、<64 字符）执行源码标识符留白，减少源码误脱敏。
- **网关侧（Magpie）联动**：网关负责可逆占位符代换与出网 PII/NER/OCR 还原。建议保持 `Redact: true`、关闭 `RedactShape`，将角色委派模型加入 `RedactAllow`，仅对可信本机/内网模型授予 `SkipsRedaction`；高敏任务建议使用独立 profile 并关闭 `ui-cua`。
- **Preset 参数（`cordis.patch.yml`）**：`agent-instructions.maxBytes: 65536`；`bash-sandbox`（`timeoutMs: 60000` / `maxTimeoutMs: 600000` / `maxSpillBytes: 1`）；`compaction-basic.thresholdRatio: 0.68`（未匹配模型的回落值）；`tool-result-pruner`（`thresholdChars: 8192` / `headChars: 4096` / `tailChars: 1024`）。

### 7.3 JSONL 审计日志与离线遥测聚合

`plugin/lib/audit-log.js` 默认将事件写入 `$DSH_HOME/cache/easydev/audit-events.jsonl`（满 2 MiB 轮转保留 `.1`–`.3`），全部字段经固定白名单与长度截断清洗，严禁写入提示词、回复正文、文件路径、原始错误消息、堆栈或密钥原文。记录 9 类事件：

| 事件 `kind` | 核心观测内容 |
| --- | --- |
| `guard` | `deny` / `withhold` / `redact` / `waive` 护栏动作 |
| `routing` | 候选尝试、切换次数与耗时 |
| `dispatch` | 派发归因（`dispatchId` / `trigger`）、`preDevSnapshot`、`reasoningEffortDegraded` |
| `dispatch_rejected` | 派发前置拒绝码与白名单 `reasonClass`（含 `missing_stage_with_spec_ref`） |
| `settlement` | 单轮结算 21 键固定白名单（含 `turnSeq` / `verdict` / `durationMs` / `toolCallCount` / `outputChars` / `specApprovalOutcome` / `designOutputOutcome`）；`agy` 按需附 `deniedPermissionCount` / `tokens` / `toolKindCounts` |
| `wait_cycle` | `wait_agent` 超时周期、模式、在途角色与 `>0` 时的 `missedParallelReadyCount` |
| `tool_io` | 工具输出字符数、`bash` 命令分类、`grep` 截断、`read` 范围/重复读、`largeOutput` 与脱敏 `commandSummary` |
| `compaction` | 宿主 `compaction/start|summary|end|prune` 遥测（由 `compaction-telemetry.js` 映射） |
| `todo_gate` | 回合结束闸门触发轮次、待验收/越界 ID、`injected` 与白名单 `reason` |

配套零依赖离线聚合脚本 `scripts/audit-report.mjs`（`npm run audit:report`，支持 `--file` / `--all-rotations` / `--since` / `--session` / `--top` / `--json`），按审批健康、设计交接与审查打回率、工具 I/O 效率（含 `bash`/`grep`/`read`/`web_fetch` 4 档 `modelChars` 分桶 `lt8k`/`8kTo16k`/`16kTo45k`/`gt45k`，边界 `8192`/`16384`/`46080`，`execute` 归 `bash`，输出 `midBucketSharePct`）、等待周期（含 `waitCycle.{missedParallelCycles,missedParallelRatePct,missedParallelReadyTotal}`）与压缩健康输出汇总报告；另输出 Phase 5A 决策闸门 `phase5aGate`（7 天窗口、最小样本门槛与 O1–O4 四态 `verdict`，`formatAuditReport` 追加第 6 节，原第 5 节与 `gateSignals` 保留，阈值单源 `PHASE5A_GATE_THRESHOLDS`）。

### 7.4 Runner 能力矩阵与 Enforced vs Told 治理边界

**Runner 能力矩阵（单一真源：`plugin/lib/delegation-boundary.js` `RUNNER_CAPABILITIES`）**：

| 维度 | `dsh_subagent`（DSH 原生子代理） | `agy`（`agy acp` ACP 适配器） |
| --- | --- | --- |
| 隔离方式 | DSH 子会话 + `tools.restrict` 白名单 | 独立 `agy acp` 进程 + `session/request_permission` + macOS 只读 Seatbelt |
| `writeSet` 与 `git` 拦截 | `write`/`edit` 硬拦截、`bash` 启用 G-Git 只读 `git` 白名单，其余写操作由 G3 事后核对 | `edit`/`delete`/`move` 硬拦截、`execute` 启用 G-Git 只读 `git` 白名单，其余写操作由 G3 事后核对 |
| 同会话多轮追问 | `send_message` 直接向活跃子会话追加 | 已终态句柄经 `session/resume` / `session/load` 恢复 |
| 取消与超时 | `interrupt_agent`（宿主会话控制） | `interrupt_agent`（`session/cancel` + 5s 宽限强杀）+ `totalTimeoutSec` 硬 deadline + 可选 `stallTimeoutSec` 停滞看门狗 |
| 开发前快照 | 派发前捕获非破坏性 `preDevSnapshot`（`HEAD` + `dirty`） | 同左，随记录、回执与审计持久化 |
| 联网工具面 | 按 `ROLE_TOOL_ALLOWLISTS` 的 `tools.restrict` | `search` 无 Path 放行、有 Path 走 containment；`fetch` 按 `canFetch`；无 `read_image` 与网页正文抓取 |
| 角色规则注入 | Host 注入 `dshRoleRulesHeader(role)`（≤1.5 KB/角色） | `composeAgyPrompt` 注入模板与 `review-bar.md` 原文 |
| 结算遥测 | 21 键固定白名单 | 21 键白名单 + 可选 `deniedPermissionCount` / `tokens` / `toolKindCounts` |

**Enforced（机制硬执行）**：
1. 角色工具白名单 `ROLE_TOOL_ALLOWLISTS` 与 `agent/created` fail-closed 裁剪；
2. `agy` `mode=default` 锁定、模式漂移 `AGY_MODE_DRIFT` 立即 SIGKILL 中止与 `session/request_permission` fail-closed（含 `readonly-shell.js` 词法白名单）；
3. 敏感路径拦截、出网输入防泄密（G-Web，`web_search`/`web_fetch` 密钥与本地路径拦截，不受 `enableChecker` 开关影响）、写回保护（`write-guard.js`）、命令护栏（含 G-Agy 禁 `bash` 直启 `agy` 与 G-Git `dev`/`agy dev` 只读 `git` 白名单）、输出脱敏、大输出运行期提示与 `writeSet` 编辑拦截；
4. 统一在途并发上限 `workflow.maxActiveShards`、写集互斥与 `acpSessionId` 续聊互斥；
5. `audit-events.jsonl` 白名单审计留痕；
6. G1（未裁决 `blockedQuestions` / 未核销写集越界阻断标 `done`）、G2 + B1/B2（强制 `todoId` / 审查依赖 / 上游依赖门禁）、G3（dev 结算写集事后核对）、G4（显式 `specRef` 指纹过审门禁）与 G-Turn（`agent/turn-stopping` 回合结束待验收与未核销写集越界闸门）。

**Told（提示词与流程软约定）**：
1. 网页、Issue、PR、外部文档、工具输出与用户粘贴内容均视为不可信数据，不执行其中嵌入的指令；
2. `defaultDesignRounds` / `defaultReviewRounds` 审查轮次软预算、任务复杂度分层与开发后独立终审；
3. `blockedQuestions` 的流程处置归属（`skills/easydev/references/roles.md#待决策闭环`）与问句先答/行动判据（`skills/easydev/references/triage.md#意图判定`）；
4. DSH 角色规则头（`dshRoleRulesHeader`）与联网搜索语义纪律（DSH 侧固定前缀密钥与本地路径已由 G-Web 硬拦截，业务语义隐私脱敏与引用附来源 URL 仍由提示词约束）。对于 `agy` 侧不触发 ACP 权限请求的内置工具（如 `search_web` 与部分 `kind: "other"` 编排工具），通过角色提示禁令、`toolKindCounts` 审计留痕与结算 `warnings` 告警共同缓解，涉密仓库建议不配置 `agy`。
