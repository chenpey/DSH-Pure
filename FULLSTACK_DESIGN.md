# DSH-Pure 全栈开发模式详细设计文档（v0.12.0 · 基于 v3.5 三场景设置校准）

> **核心定位**：将原旧版插件与 `easy_ai` 的核心能力融合为单一项目 **`DSH-Pure`**（`@local/dsh-pure`），仅面向 DeepSeek Harness（`engines.dsh: ">=0.3.0-rc.5"`），在 DSH 模式选择器中**仅暴露 1 个单纯模式 `dsh-pure`**。
> 本版在 v3.5（三场景设置、去熔断预算、`pureagy` 固定 `inherit`）之上同步校准至 `v0.12.0` 现行实现：统一在途分片并发上限（默认 6，可配置项 `workflow.maxActiveShards`；缺 `parentSessionId` fail-closed + 非终态 `hardDeadlineAt` 先查 `final.json` 再惰性 `timed_out`）、`engines.dsh` 仅设下界 `>=0.3.0-rc.5`、`specRef` 注入 brief 头部、`settings-rpc` 独立 512 KiB 通道与全量模型目录、`catalog_fallback` 预览未授权、`pure-audit` 优先 `ctx.sessionProjections`、以及纯 JS 启发式防呆/防卡死护栏边界（不维护完整 Bash 解析器，对抗隔离交由 DSH OS 沙箱）。
> v3.4 历史说明（除 §2 表第 2、5 项被 v3.5 取代外仍有效）：基于 v3.3 的接口级校准，修正第五轮审阅发现的剩余问题：Commands 结果日志副作用与输入协议、归档 Session 的角色记录生命周期、`pureagy` run 先预留后启动、`delegate_*` 的 delivery/返回语义、fork 后 `subagent/descriptor` 判定，以及 `agy_run.py` 直启护栏。

- **运行底座**：`engines.dsh: ">=0.3.0-rc.5"`（只设下界、不设上界），Node `>=22.19.0`
- **单一仓库 / 包名 / 唯一可见模式**：`DSH-Pure` / `@local/dsh-pure` / **`dsh-pure`**
- **文档版本**：v0.12.0（基于 v3.5 三场景设置与去熔断预算校准，2026-12-25）

---

## 1. 全景架构图

```mermaid
flowchart LR
    Root["DSH-Pure v0.12.0"]

    Root --> M1["唯一模式与零绕过"]
    M1 --> M1a["DSH 内只暴露 1 个模式 dsh-pure"]
    M1 --> M1b["移除通用 subagent 工具防绕过"]
    M1 --> M1c["暴露 5 角色委派 + subagent-control + pureagy_wait/cancel"]
    M1 --> M1d["engines.dsh 下界 >=0.3.0-rc.5"]

    Root --> M2["状态持久化与强隔离"]
    M2 --> M2a["DSH storage/storage-domain 持久化"]
    M2 --> M2b["预留 childId 落盘再 startActivation 失败回滚"]
    M2 --> M2c["agent/created 有 descriptor 默认子会话校验; 仅已验证用户 fork root 豁免"]
    M2 --> M2d["归档不清理角色记录; 仅 GC 7 天前 aborted/真实删除会话"]
    M2 --> M2e["Config 声明 .volatile() 原地更新不撤限制"]

    Root --> M3["统一在途分片并发上限 (默认 6)"]
    M3 --> M3a["已移除运行时熔断预算与会话级审查硬闸"]
    M3 --> M3b["单会话在途硬上限 workflow.maxActiveShards (默认 6, 全角色共享; 缺 parentSessionId fail-closed)"]
    M3 --> M3c["超限返回 CONCURRENCY_LIMIT_REACHED; 模型自主选 1-N 分片"]
    M3 --> M3d["非终态 pureagy 带 hardDeadlineAt; 超期先查 final.json 再惰性 timed_out"]

    Root --> M4["原生 UI 与真实接口契约"]
    M4 --> M4a["Plugins 配置卡走 /dsh-pure owner-only RPC (64 KiB 请求 / 512 KiB 响应)"]
    M4 --> M4b["models/list 全量返回不截断; catalog_fallback 一律按未授权渲染"]
    M4 --> M4c["会话面板走 /pure-audit (优先 sessionProjections, 4 KiB 零原文)"]
    M4 --> M4d["/pure-config /pure-models /pure-audit 均 recordInput=false 且 32 KiB 上限"]

    Root --> M5["pureagy 受信任 Host Runner"]
    M5 --> M5a["--timeout 格式化为 Go duration + 30s grace; 500ms 管道兜底 settle"]
    M5 --> M5b["先预留 starting 再 start; 强校验归属与受控 runDir"]
    M5 --> M5c["final.json 上限 8 MiB; wait 结果压在 6 KiB 内; 15s 短窗去重"]
    M5 --> M5d["specRef 注入 brief 头部并回报 outOfSpecCount; 宽限超期转 failed"]

    Root --> M6["单仓融合、护栏与安全迁移"]
    M6 --> M6a["纯 JS 启发式防呆/防卡死护栏 (command-guard.js; 对抗隔离交 OS 沙箱)"]
    M6 --> M6b["独立写回护栏 (不随 enableChecker 关闭) + redaction-rules.json 脱敏"]
    M6 --> M6c["纯 JS guards/codebase-map.mjs + bundledSkillDir 零复制挂载 Skills"]
    M6 --> M6d["dsh-pure-sync / update / uninstall (优先 profile 推导 DSH_HOME)"]
```

---

## 2. v3.4 审阅修订清单（含 v3.3 接口校准）

| 校准项 | 旧稿偏差 | v3.4 修订后契约 |
|---|---|---|
| **1. Commands Remote 与日志/输入契约** | `pure/config` 含 `/` 不合法；只返回文本；只对写操作 `recordInput:false`；未说明 `command/done` 也会持久化 `result.text`；未定义输入 JSON | 会话侧栏 Slot 使用合法命令名 `pure-config` / `pure-models` / `pure-audit`；输入 `rawInput` 与输出 `result.text` 都使用版本化 JSON 信封；三个命令都设 `recordInput:false`；不接受轮询、结果最小化并限长 32 KiB；读密集查询优先正式 `@Remote`；命令的 `command/run` / `command/done` 日志副作用显式接受 |
| **2. 角色状态 TTL / 归档** | 7 天删除 `completed` 记录；把归档与删除并列，DSH 归档可通过 `unarchiveSession` 恢复 | 有效子会话的角色记录（`active` / `completed` / `failed`）随 Session 存续与可恢复期保留；归档与自动归档不触发 GC；7 天惰性 GC 仅清理 `aborted` 记录，以及真实持久化删除、不可恢复的 Session（未发布记录同样需 `isSessionPermanentlyDeleted` 证成且无在线 handle）；写回时机为 active → aborted/completed/failed（v3.5 去掉 `tripped`） |
| **3. 主/子会话判定与 fork** | 依赖晚于 `agent/created` 的父 catalog，后改为只凭 `subagent/descriptor`，又因增加额外条件留下漏判边界 | 有 `subagent/descriptor` 即**默认按受管子会话** fail-closed 检查；唯一豁免是明确匹配到已验证的用户 fork 独立根会话元数据；不再把“角色记录/live tree”作为前置条件；无可靠 fork 信号则拒绝子会话 fork，仍不依赖父 catalog |
| **4. pureagy Host Runner 契约** | 裸 `1200` 非法 duration；`start` 后才写 `runId → runDir`；缺所有权；SKILL 禁止只是软约束；`starting` 崩溃可能永久卡住 | `${totalTimeoutSec}s`（实际硬截止含 30s grace）；启动前写 `runId/runDir` 为 `starting`，成功 `running`、失败 `aborted`；`wait/cancel` 接受 `starting` 并通过 runner 锁/终态产物自愈，超时转 `aborted` 纳入 7 天 GC；终态记录保留 7 天；`wait/cancel` 校验归属与受控路径；`guard.js` 拒绝 bash 直接执行 `agy_run.py`；SKILL 收口到角色工具 |
| **5. 熔断控制权与 handle 共享（v3.5 已移除）** | 未说明无 handle 时 `interrupt()` 的 authority 及 role-delegation 与 governor 如何共享 handle | **v3.5 删除整条熔断链路**：无 `liveness-governor.js`、无 `budgets`、无 `tripped`；`activeHandles: Map<childId, SubagentActivation>` 仍保留在 `pureStateStore`，供 role-delegation 与 GC 判定在线句柄 |
| **6. `delegate_*` delivery / 返回语义** | 未定义立即返回还是等待子代理结果 | 五个角色工具统一 `startActivation(..., delivery:"parent")`，立即返回 `{childId,name,role,runner}`，不等待 `result` Promise；完成结果走 DSH completion notice，启动失败直接返回工具错误 |

---

## 3. 总体架构与单仓目录

### 3.1 单仓模块目录结构

```text
DSH-Pure/
├── cordis.patch.yml                # 仅声明唯一可见预设 dsh-pure + bundledSkillDir + 不暴露通用 subagent
├── package.json                    # @local/dsh-pure，engines.dsh: ">=0.3.0-rc.5"
├── index.js                        # 包入口占位（插件经 exports 子路径加载）
├── icon.svg                        # 包图标
├── locale/                         # 包级中英文文案（en.json / zh.json）
├── README.md                       # 安装/更新/卸载与本地验证说明
├── DETAIL.md                       # DSH 插件详情页精简说明
├── LICENSE                         # MIT + NO CLAUDE License (MITNC-1.0)
├── FULLSTACK_DESIGN.md             # 本文档
├── .gitattributes                  # 标记 client/bundle.js 为生成物 (-diff -text)
├── plugin/                         # DSH Host Cordis 插件层
│   ├── preset.js                   # 唯一预设 dsh-pure 注册入口
│   ├── config.js                   # Cordis Config (.volatile() runner 判别校验 Schema) + configEditor 持久化
│   ├── rules-sync.js               # profile 加载时自动写入/刷新托管 $DSH_HOME/AGENTS.md（auto 模式，核心在 lib/rules-sync-core.js）
│   ├── pure-service.js             # Host 共享核心服务（组合 lib/model-catalog.js + lib/audit-aggregator.js）
│   ├── commands.js                 # 注册 pure-config · pure-models · pure-audit（JSON 输入输出、日志限长；前两者为兼容兜底）
│   ├── settings-rpc.js             # Plugins 页配置 Host RPC（/dsh-pure owner-only config/get · config/save · models/list；复用 lib/model-catalog.js）
│   ├── state-store.js              # 基于 DSH storage/storage-domain 的会话角色/工具白名单 + pureagy run 映射库
│   ├── role-delegation.js          # 5 角色委派工具（parent delivery 立即返回） + pureagy_wait/cancel + 共享 activeHandles + agent/created 裁剪
│   ├── policy.js                   # 主模式工具白名单（严禁暴露通用 subagent）
│   ├── guard.js                    # 薄装配层：装配 tools/pre-execute · execute · post-execute hook 并再导出公共 API
│   ├── guard/rules.js              # 脱敏规则包加载/校验与 redactText/sanitize 原语
│   ├── guard/path-guard.js         # 敏感路径判定（.env/凭据目录/realpath 回退）
│   ├── guard/command-guard.js      # 命令表/tokenize/checkCommand/checkWritePayload + bash 直启 agy_run.py 拒绝
│   ├── guard/result-guard.js       # 工具结果脱敏决策核（execute 与 post-execute 共用）
│   ├── ctx-service.js              # 可选服务访问器（ctx.get 单通道）
│   ├── lib/shared.js               # 跨 plugin/scripts 的公共常量与纯函数（isPlainObject/路径包含/事件读取/resolveDshHome）
│   ├── lib/session-classifier.js   # 会话归类与 subagent/descriptor 判定（policy 与 role-delegation 共用）
│   ├── lib/model-catalog.js        # 配置读写 + Host/agy 模型目录（不依赖隔离态 pureStateStore）
│   ├── lib/audit-aggregator.js     # 会话审计聚合（依赖 pureStateStore + 只读会话服务）
│   ├── lib/pureagy-runner.js       # Host pureagy Runner（受控 runDir、start/wait/cancel 子进程与自愈）
│   ├── lib/rules-sync-core.js      # 规则安全同步核心（plan/apply/rollback + 归属校验/备份/原子写）
│   ├── lib/rules-compose.js        # rules/AGENTS.md 合成
│   └── preset-locale/dsh-pure/     # 唯一预设中英文文案
├── client/                         # DSH Client Slot 原生 React 组件（Plugins 页配置卡 + 会话上下文审计）
│   ├── index.tsx                   # Web 客户端入口：plugins.bundle.config 配置卡（/dsh-pure RPC）+ 会话侧栏审计（commands）
│   ├── RoleModelSettings.tsx       # 三场景（设计/开发/独立审查）+ 辅助角色共 7 个模型配置档与工作流轮次配置
│   ├── RoleCard.tsx                # 单角色模型/执行器/超时配置卡片
│   ├── SettingsStatusBanners.tsx   # 配置页状态与告警横幅
│   ├── dsh-model-helpers.ts        # 模型分组、路由编解码与推理档位纯函数
│   ├── ContextAuditPanel.tsx       # 零上下文开销审计视图（借鉴 pi-context-view）
│   ├── role-meta.ts                # 统一角色元数据与中文标签（配置卡与审计面板共用）
│   ├── ctx-helper.ts               # 客户端可选服务访问器
│   ├── styles.ts                   # 使用 --dsw-* 主题 token 的组件样式（明暗主题自适应）
│   ├── numeric-drafts.js           # 共享数字草稿校验纯函数（可直测）
│   └── bundle.js                   # 生成物：scripts/build-client.mjs 编译输出（禁止手改）
├── rules/                          # 原 easy_ai/agent-rules（DSH 专属单一规则源）
│   ├── base.md                     # 安全与执行底线
│   ├── profile-fullstack.md        # 工程风格（含 Ponytail 最小实现 + shortcut:）
│   └── AGENTS.md                   # 自动合成产物（经安全迁移器同步至 ~/.dsh/AGENTS.md）
├── guards/                         # 纯 JS 代码库导出地图与脱敏规则源（命令守卫已内聚至 plugin/guard.js）
│   ├── codebase-map.mjs            # 纯 JS 按需代码库导出地图（零外部依赖）
│   ├── redaction-rules.json        # 唯一脱敏规则源
│   ├── redaction-rules.sha256      # 脱敏规则源完整性哈希
│   └── redaction-golden.json       # 脱敏回归金样例
├── skills/                         # 通过 dsh-skill-filesystem bundledSkillDir 零复制挂载
│   ├── puredev/                    # 全栈工作流编排（架构契约门禁 + 审修软预算 + 调角色委派工具）
│   ├── pureagy/                    # 未修改 agy 无头 CLI 只读执行器（agy_run.py + 收口后的 SKILL.md）
│   └── easyresearch/               # 联网深度调研编排（调 delegate_research）
├── scripts/                        # 规则合成/安全迁移器/探针与冒烟
│   ├── compose-rules.mjs           # 薄 CLI：合成 rules/AGENTS.md（核心在 plugin/lib/rules-compose.js）
│   ├── build-client.mjs            # esbuild 由 client/index.tsx + 兄弟模块生成 client/bundle.js（--check 校验同步）
│   ├── dsh-pure-sync.mjs           # 安全迁移器 CLI（plan/apply/rollback 在 plugin/lib/rules-sync-core.js）
│   ├── dsh-pure-update.mjs         # 包更新封装脚本（更新后以新装包跑 dsh-pure-sync --apply）
│   ├── dsh-pure-uninstall.mjs      # 完整卸载器（依赖/选择/patch 行/state/备份/AGENTS.md/临时运行）
│   ├── lib/cli-utils.mjs           # CLI 公共 helper（isMainModule/pnpm 入口正则/共享常量再导出）
│   ├── lib/uninstall-patch.mjs     # profile cordis.patch.yml 中本包归属行的解析与移除
│   ├── sdk-tool-surface-probe.mjs  # 隔离 SDK 冒烟加载的工具面/命令/描述符探针插件
│   └── sdk-smoke.mjs               # 隔离 SDK 冒烟脚本（initialize + 工具面/命令实机校验）
└── tests/                          # Node 回归测试（Python 测试位于 skills/*/tests/）
```

**脱敏分工边界（本地 / 网关 / Web）**：本地侧是不可逆的 `[REDACTED:<Rule>]` 脱敏 —— `read`/`grep`/`glob`/`write`/`edit` 拦截 + bash 护栏 + 工具结果收口，覆盖 PEM 块、固定前缀、上下文键名与 `.env` 赋值，统一输出 `[REDACTED:<Rule>]` 且 fail-closed；网关侧（Magpie）负责可逆占位符代换（形状 `/\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/`）与出网 PII/NER/图片 OCR/流式还原，本地守卫绝不仿造该形状，并拦截把该形状写进文件（`checkWritePayload`）；Web 侧（`web_search`/`web_fetch`）同样执行 PEM 块与固定前缀脱敏，但不跑本地上下文规则；残余边界是键名非闭集，未知字段名或非模式化随机值的密钥无法保证被本地规则识别。

### 3.2 端到端架构与控制流图

```mermaid
flowchart LR
    Dev["开发者"] --> SettingsUI["Plugins 页 DSH-Pure 配置卡 (plugins.bundle.config)"]
    SettingsUI <-->|"/dsh-pure RPC (512 KiB): config/get · save · models/list"| SettingsRpc["settings-rpc.js (owner-only)"]
    SettingsRpc <--> Svc["模型目录与配置 (lib/model-catalog.js)"]
    Svc <--> HostCfg["DSH Profile Config (.volatile) + subagentModelSelection"]

    Dev --> AuditUI["会话面板 DSH-Pure 审计 (pure-audit)"]
    AuditUI <-->|"commands Remote (JSON-in-text, 4 KiB)"| Cmds["Session Commands (commands.js, recordInput=false)"]
    Cmds <--> Svc2["pure-service.js (model-catalog + audit-aggregator)"]

    Dev --> Pure["DSH 唯一模式: dsh-pure (5 角色委派 + subagent-control + pureagy_wait/cancel)"]
    Pure -->|"单点局部改动"| Direct["主会话直出 (read/write/edit/bash + 启发式护栏)"]
    Pure -->|"delegate_scout / dev / design / review / research"| RoleDel["角色委派层 (role-delegation.js, 在途分片上限默认 6 可配置)"]

    RoleDel -->|"runner = dsh_subagent"| PreAlloc["1. 预留 childId + 预检 allowlist + 落盘 storage"]
    PreAlloc --> StartAct["2. startActivation (delivery=parent) 立即返回"]
    StartAct --> Created["3. agent/created 校验 subagent/descriptor 并施加 tools.restrict"]
    Created --> Gov["4. 无运行时熔断; 失控由 interrupt_agent 终止"]

    RoleDel -.->|"runner = pureagy (受信任 Host Runner)"| PureAgy["预留 starting + hardDeadlineAt -> agy_run.py start -> pureagy_wait(120s) / cancel"]

    Storage[("DSH storage/storage-domain (归档不 GC; 7 天清理 aborted/已删会话)")] <--> PreAlloc
    Storage <--> Created
    Storage <--> PureAgy
```

---

## 4. 核心机制实施规格

### 4.1 角色委派、`subagent/descriptor` 判定与 `state-store` 契约

1. **零绕过工具面**：主会话不挂载通用 `dsh-tool-subagent`，仅暴露 5 个角色委派工具（`delegate_scout`、`delegate_design`、`delegate_dev`、`delegate_review`、`delegate_research`）、`@deepseek-ai/dsh-tool-subagent-control` 与 `pureagy_wait` / `pureagy_cancel`。

| 角色委派工具 | 允许 Runner | 子代理 `tools.restrict` 硬裁剪白名单 | 说明 |
|---|---|---|---|
| `delegate_scout` | `dsh_subagent` | `read` `glob` `grep` | 纯本地只读侦察，极速低价模型 |
| `delegate_design` | `pureagy` / `dsh_subagent` | `read` `read_image` `glob` `grep` `skill` | 架构契约设计与评审 |
| `delegate_dev` | 仅 `dsh_subagent` | `read` `read_image` `write` `edit` `glob` `grep` `bash` `skill` | 可写编码与测试，`enableChecker: true` |
| `delegate_review` | `pureagy` / `dsh_subagent` | `read` `read_image` `glob` `grep` `skill` | 审查（按 stage：设计审查 `designReview` / 开发审查 `review` / 独立审查 `standaloneReview`） |
| `delegate_research` | `dsh_subagent` | `read` `read_image` `glob` `grep` `skill` `web_search` `web_fetch` | 只读联网调研，无写、无 bash |

2. **`agent/created` 主/子会话判定**：
   - DSH 在 `agents.create()` setup 阶段先持久化子会话自身的 **`subagent/descriptor`** 事件，随后再串行 `await` 触发 `agent/created`（冷恢复时该事件仍在会话日志中）。
   - **单一真理表**：
     1. 无 `subagent/descriptor` → 主会话，放行；
     2. 有 `subagent/descriptor`，且**明确匹配到已验证的 DSH 用户 fork 独立根会话元数据** → 作为独立根会话放行；
     3. 有 `subagent/descriptor`，其余所有情况 → **默认按受管子会话处理**，强制检查 `storage(childId)`；缺记录、`storage` 故障或 `status === "aborted"` 一律 fail-closed，有效记录则立即施加 `tools.restrict`（v3.5 去掉 `tripped` 分支与计数恢复）。
   - **不再把“storage 有记录或属于 live subagent tree”作为进入子会话检查的前置条件**。父会话离线、live tree 不可得或 storage 丢记录时，不能因此漏判；唯一豁免必须是上述已验证的 fork 元数据，不能靠 agent name、label 或角色记录猜测。若某版本 DSH 无法可靠提供 fork 证明，则一律按第 3 条 fail-closed（把子会话 fork 视为不支持）。
   - 仍不依赖延迟写入的父 catalog。
3. **`state-store` 持久化与生命周期（DSH `storage` / `storage-domain`）**：
   - **状态写回时机**：`active`（预分配写入）→ `aborted`（`startActivation` 异常回滚写回） / `completed`（监听子代理正常完成事件写回） / `failed`（子代理结果 Promise 拒绝时写回）。记录含 `childId/parentSessionId/role/runner/model/status/allowedTools/createdAt/updatedAt`（v3.5 去掉 `budget/counts/tripReason` 与 `tripped` 状态；`published` 字段与 `markSubagentPublished` 写入已移除；`runner`/`model` 由委派预分配写入并被 `pure-audit` 的委派摘要与工具返回消费，缺省 `dsh_subagent` / `null`）。
   - **保留策略（不破坏正常冷恢复）**：只要对应的子 Session 仍存在且可恢复，其角色记录（`active` / `completed` / `failed`）**永久保留、不按 7 天删除**；归档与自动归档只是可逆隐藏，可通过 `unarchiveSession` 恢复，**不得清理角色记录**。7 天惰性 GC **仅清理** `aborted` 记录，以及**真实持久化删除、已不可恢复**的子 Session 记录（无在线 handle 的存活记录同样需 `isSessionPermanentlyDeleted` 证成，避免误删在线子代理的记录）。
   - **`storage` 不可用**：任何读写异常均按 fail-closed 处理，拒绝派发或恢复子会话。
4. **委派工具的返回与 delivery 契约**：
   - 五个 `delegate_*` 使用 `ctx.subagents.startActivation({..., delivery: "parent"})`，**立即返回纯 JSON** `{childId, name, role, runner, model}`，不等待 `result` Promise、不阻塞主会话；子代理完成结果由 DSH completion notice 异步投递。启动/校验失败直接返回工具错误。`dev` 返回附带 `nextRequiredStep: 'delegate_review(stage:"dev")'`；`design`（任一 runner）返回附带 `nextRequiredStep: 'delegate_review(stage:"design")'`，`pureagy_wait` 终态仅在 `status === "completed"` 且 role 为 `design` 时附带同一提示（failed/canceled/timed_out/aborted 不带）；`pureagy_wait` 终态回传 `model`，`PUREAGY_WAIT_ERROR` 文案追加“重试同一 runId，勿重开新 run”提示。
   - 主控使用 `dsh-tool-subagent-control` 的 `send_message` / `list_agents` / `interrupt_agent` / `wait_agent` 进行干预；`pureagy` 委派工具按 §4.3 返回 `runId`，使用 `pureagy_wait` / `pureagy_cancel`。

### 4.2 运行时熔断预算（v3.5 已整体移除）

- **结论**：不再存在 `budgets` 配置、`liveness-governor.js`、`modelStep/toolCall/连续同错` 计数、`tripped` 锁存、熔断时的 `dispose()`/`subagents.interrupt()`、以及子 Agent `tools/pre-execute` 全拒。DSH 自带预设（`chat` / `standard` / `minimal` / `cordis` / `ptc`）同样没有这类上限，DSH 只有子代理递归深度 `maxDepth`、单次工具调用超时与上下文压缩阈值。
- **保留的隔离能力**：`agent/created` fail-closed（缺记录 / storage 故障 / `aborted`）+ 角色白名单 `tools.restrict`；`pureStateStore.activeHandles: Map<childId, SubagentActivation>` 继续供 role-delegation 与 GC 判定在线句柄。
- **统一在途分片并发上限（默认 6，配置项 `workflow.maxActiveShards`，替代旧会话级审查硬闸）**：已彻底移除旧的会话级审查硬闸（`dsh_subagent` 3 次派发上限、`pureagy` 连续 2 次 `revise`/`block` 上限、`/pure-review-unlock` 命令与 `review-gate-*` 存储）。现由 `plugin/role-delegation.js` 对每个父会话实施统一的**在途并发上限**：配置项 `workflow.maxActiveShards`（整数 `1..20`，默认 `DEFAULT_MAX_ACTIVE_SHARDS = 6`，Plugins 配置卡「单会话并发分片上限」可改，`.volatile()` 热更新后下一次派发生效）——开发、审查与全部委派角色共用该数量的在途槽位（统计活跃 `dsh_subagent` handle + 未终态 `pureagy` run + 正在派发的占位），子任务完成或取消后立即释放槽位，超限时返回 `CONCURRENCY_LIMIT_REACHED`（错误文案带当前上限值）。`createRoleDelegation(ctx, { maxActiveShards })` 的内部覆盖值仅供测试/嵌入方使用，优先于配置（同样限 1..20 整数）；配置值非 1..20 整数时以 `INVALID_CONFIG` fail-closed。派发前先要求 `parentSessionId` 非空，缺失即返回 `MISSING_PARENT_SESSION` fail-closed（不再跳过并发检查）；`pureagy` 派发在 run 记录落库后即撤掉 `pending` 占位以避免双计数；启动失败且无 supervisor identity / `final.json` 时直接落 `aborted`（有 artifacts 则保留 `starting` 自愈并在错误消息中返回 `runId`），`cancel` 确认 runner 已死且无 `final.json`、或 `wait` 超过宽限期后仍找不到 `runDir` / identity 时落终态释放槽位。模型应根据任务规模与文件耦合度自主决定派发 1–N 个分片（N 为当前配置上限，默认 6），不强制打满。
- **失控处置**：主代理用 `interrupt_agent` 终止子代理；`pureagy` 运行用 `pureagy_cancel`（超时仍由 `totalTimeoutSec` + 30s grace 约束）。
- **热更新与工作流软预算**：角色 Config 全量声明 `.volatile()` 原地更新不撤限制；`workflow.defaultReviewRounds: 2` / `defaultDesignRounds: 2` 仍为 `puredev` 可覆盖的工作流软预算；`workflow.maxActiveShards`（默认 6，范围 `1..20`）是硬上限，同样随 `.volatile()` 热更新，由 `role-delegation.js` 在每次派发时读取。

### 4.3 `pureagy` 受信任 Host 执行与接口契约

- **安全边界**：明确列为**受信任 Host Runner 路径**（不经过 DSH `dsh-bash-sandbox` 与 bash auto guard），安全防线由 Host 参数预检 + `agy_run.py` 环境白名单 + 临时只读 `settings.json` + `agy --sandbox` + deny 写/命令/URL + JSON Schema 校验组成；无原始模型代理、无 OAuth 复用。
- **参数与持久映射契约**：
  - **`--timeout` 格式**：配置整数 `totalTimeoutSec`（如 `1200`）必须格式化为 Go-style duration 字符串 **`${totalTimeoutSec}s`**（如 `1200s`），并明确 runner 实际硬截止为 `timeout + grace`（默认 grace `30s`）。
  - **`runId → runDir` 先预留后启动**：调用 `agy_run.py start` **之前**先生成唯一 `runId` 与受控 `runDir`，在 DSH `storage` 落盘 `{ runId, runDir, parentSessionId, role, runner: "pureagy", model, status: "starting", hasSpecRef, hardDeadlineAt, createdAt, updatedAt, endedAt }`（`hasSpecRef = specRef !== ""`，其中 `specRef` 先做单行化与 512 字符截断；`hardDeadlineAt = now + (totalTimeoutSec + 30 + 60)s`）；`start` 成功后更新 `status: "running"` 并立即返回 `runId`，失败则更新为 `aborted`。这样可消除“runner 已启动、映射尚未落盘时插件崩溃”的窗口，保证重启后后台任务仍可 `wait`/`cancel`。
  - **`pureagy_wait` 终态、短窗去重与规格外信号**：
    - 若 `final.json` 已落盘，`pureagy_wait` 直接读产物 → 更新记录状态 → 返回终态，不再 spawn `wait` 探测（也避免探针异常把已落盘的终态挡住）；`wait` 与 `cancel` 进入终态时清掉该 `runId` 的去重记忆。
    - 同 `(runId, timeoutSec)` 在 `15_000 ms` 内重复调用且当前未进入终态时，不重启 `agy_run.py wait`，直接返回上次非终态结果并附加 `deduped: true` 与 `hint`（实例级内存 Map，非模块级单例）。
    - 「有效成功」唯一谓词 `isValidStructuredSuccess(finalJson)` = `status === "SUCCESS"` && `pureagy` 为对象 && `structured_output_valid === true` && `runner_exit_code === 0`；`mapFinalStatusToRunStatus` 与 `outOfSpecCount` 统计共用它，`runner_exit_code !== 0` 的产物一律按 `failed` 处理且不计数。
    - 规格外形态信号：`delegate_review` 可选 `specRef`（冻结规格路径/标识）。该指针随 brief **注入 Antigravity 正文头部**（`冻结规格（specRef）：<path>`；review 模式追加一行「未在冻结规格/简报定义的输入形态标 `specScope: "out-of-spec"`」），记录里只落布尔 `hasSpecRef`（`specRef` 归一化为单行并截断到 512 字符，防止向 brief 注入额外行）；终态在 `isValidStructuredSuccess` 且 `hasSpecRef === true`、`findings[].specScope === "out-of-spec"` 条数 `N > 0` 时，在返回对象附加 `outOfSpecCount: N` 与 `outOfSpecNotice: "${N} 条 out-of-spec：禁止直接扩写分支，只能记入残余边界或上呈用户二选一"`；未传 `specRef` 或缺失 `specScope` 一律按 in-spec 不附加。
  - **`starting` 崩溃自愈**：`pureagy_wait` / `pureagy_cancel` 必须同时接受 `starting` 与 `running` 记录。首次访问 `starting` 时，通过 runDir 的 runner 锁/supervisor identity、`meta.json`、`final.json`（或 runner 自身的短 `wait` 探测）纠正状态：进程锁存活则更新为 `running`；已有终态产物则更新为对应终态；若超过宽限期仍无 live lock、无 runner identity、无终态产物，则更新为 `failed` 并纳入 7 天 GC。宽限期应基于 runner 既有 `SUPERVISOR_START_TIMEOUT`（15 秒）加余量（如 60 秒），不要另造 PID 猜测；`starting` 上的 cancel 也必须幂等并只操作已锁定归属的 runDir。
  - **终态 run 记录**：`running` 永不 GC；`starting` 经上述自愈后转为 `running`、终态或 `aborted`；终态/aborted 记录保留 7 天，便于 `pureagy_wait` / `pureagy_cancel` 幂等查询，之后清理。
  - **非终态 `progress` 上限**：`pureagy_wait` 仍在运行时回显的 `progress`（runner stdout 前 4 行）截断到 `1024` 字符（按码点裁剪并加 `…`），防止单行输出把结果顶过 pruner 阈值。
  - **所有权与路径强校验**：`pureagy_wait(runId, timeoutSec=120)` 与 `pureagy_cancel(runId)` 必须查 `storage` 校验 `runId` 存在、归属当前 `parentSessionId` 且 `runDir` 位于受控临时根目录内，绝不信任模型传入的任意路径。
  - **`pureagy_wait` 模型可见结果上限与非终态 TTL**：`final.json` 单文件读取上限 `8 MiB`；压缩后的 `final.json` 投影必须低于 tool-result-pruner 的 `8192` 字符阈值（`cordis.patch.yml` `thresholdChars: 8192`），当前收紧为 `6 KiB` UTF-8 bytes。是否省略重复的 `response` 由唯一谓词 `isValidStructuredSuccess` 决定（`runner_exit_code !== 0` 不算有效结论，仍保留 response 摘录）；`pureagy` 块先投影为标量白名单再测字节数（仅在 `!structuredValid` 时额外保留最多 3 条 ≤200 码点的 `warnings` 辅助诊断）；非结构化 `response` 取 `min(4 * 1024 字符, 剩余字节预算)`（按 UTF-8 字节裁剪且不切半个多字节字符）；仍超限时回退为元数据摘要（保留 `verdict`/`summary`/`final_file` 及读取提示 `hint`），完整产物留在磁盘 `final_file`。预留记录持久化 `hardDeadlineAt = now + (totalTimeoutSec + 30 + 60)s`（旧记录回退 `7290s`），计入在途分片（上限 `workflow.maxActiveShards`，默认 6）前对超期非终态记录先检查 `final.json` 结算真实终态，无产物才以 `onlyIfNonTerminal` 惰性置 `timed_out`；`defaultSpawnRunner` 超时 `SIGKILL` 后若后代进程占用 stdio 管道，`500ms` 后强制销毁管道并 settle 防止槽位泄漏。
  - **收口 `skills/pureagy/SKILL.md` 与运行护栏**：明确在 `DSH-Pure` 中设计/审查必须通过 `delegate_design`/`delegate_review` + `pureagy_wait`/`pureagy_cancel` 调用。除了技能文本约束，`plugin/guard.js` 的 bash `tools/pre-execute` 还要拒绝模型命令中直接执行包内 `agy_run.py`（含等价绝对路径/脚本名）的调用，使该收口成为 DSH-Pure 内的可执行护栏；Host 角色工具直接启动 runner 的路径不受此 bash guard 影响。

### 4.4 runner 判别校验 Config Schema 与 UI 通信协议

- **配置 UI（Plugins 页 bundle 配置卡，全局无 Session）**：
  - 配置页注册到 DSH `plugins.bundle.config` slot（`key: '@local/dsh-pure'`，仅 `view: 'page'`），显示在「插件 → 已安装插件 → DSH-Pure」详情页描述与组件行之间；宿主侧对应 `package.json.dsh.client.inject` 增加 `@deepseek-ai/dsh-client-connection`、`@deepseek-ai/dsh-client-ui-plugin-manager`。
  - 全局配置不走 Session Commands：`plugin/settings-rpc.js` 在 `ctx.inject(['connection', 'webServer'], ...)` 作用域内通过 DSH 通用认证通道 `connection.rpc.handle('/dsh-pure', ...)` 注册物理路由（只注入 `connection` 会因作用域缺 `webServer` 抛出 `RPC channels require a WebServer`，表现为 POST 落入静态回退返回 405）并暴露 `config/get`、`config/save`（`{ config }`）、`models/list`；仅 `peer.principal.kind === 'owner'` 可调用，请求上限 64 KiB、响应上限 512 KiB（超限返回 `dsh-pure/response-too-large`），失败返回 `{ ok:false, error:{ code, message, details } }`；设置页走独立通道不写 Session 日志，因此 `models/list` 完整返回模型目录不做截断（`pureagyCli.error` 另截断至 1024 字符）。`dshAuthorizedSource === "catalog_fallback"` 只是未校验预览：客户端一律按未授权渲染（不可选），派发仍由 allowlist fail-closed 拒绝。该通道不写任何 Session 日志，也不要求活动会话。
  - 配置卡挂载后立即 `config/get` 渲染表单，`models/list` 独立并行加载（`agy models` 慢或不可用不阻塞表单/保存），支持显式「重新加载」与「保存更改」；不轮询。保存结果经 `pureConfig.updateWithMeta(..., { persist: true })` 热更新并返回 `persisted`。
  - `RoleModelSettings.tsx` 使用 `--dsw-*` 主题 token 与 CSS 状态样式（加载骨架、未保存/已同步状态、内联错误），按三个核心场景分区：**设计**（`design` + `designReview`）、**开发**（`dev` + `review`）、**独立审查**（`standaloneReview`），另有「工作流软预算与并发上限」（`defaultDesignRounds` / `defaultReviewRounds` 与 `maxActiveShards`）与「辅助角色」（`scout` / `research`）。`pureagy` 卡片只读展示 `reasoningEffort: inherit`（随模型名后缀），`dsh_subagent` 卡片保留推理深度下拉；`dsh_subagent` 的模型选择改为与官方「子智能体」设置页同源的下拉：`models/list` 返回 `dshCatalog`（Host `modelController.catalog()` 的提供方分组、显示名；缺服务时回退 `llm` 注册表或兼容 `modelCatalog`）、`dshAuthorized`/`dshSelectionEnabled`/`dshDefaultRoute`（Host `subagentModelSelection` 实时授权），下拉固定含「与父 Agent 相同（inherit，继承主代理）」，仅已授权路由可选，未授权模型置灰并标注，官方开关关闭或授权列表为空时给出提示并只允许 `inherit`；推理深度下拉取所选模型目录的 `reasoningEfforts` 并按 `DSH_EFFORTS` 裁剪，`off` 在 Host 归一化与客户端双重剔除，未设置、切换模型后不支持或无法识别的值回落 `high`（已保存但不支持的值仍显示并标注「当前模型不支持」）；保存 payload 只有 `{ roles, workflow }`。
- **通信协议（会话面板审计 Commands Remote）**：
  - `plugin/lib/model-catalog.js` 承载配置读写与 Host/agy 模型目录（不依赖隔离态 `pureStateStore`，根层 `settings-rpc.js` 直接复用，避免实例化第二份 pureService）；`plugin/lib/audit-aggregator.js` 承载审计聚合；`plugin/pure-service.js` 只做两者组合并提供 `pureService` 服务。
  - `plugin/commands.js` 注册合法命令名（匹配 `/^[a-z][a-z0-9_-]*$/`）：**`pure-config`**、**`pure-models`**、**`pure-audit`**（前两者保留给工作流/兼容调用；会话面板只使用 **`pure-audit`**）。
  - **输入协议**：`commands.execute(agent, line, ...)` 的 `line` 使用 `/pure-config <JSON>` 形式；`rawInput` 必须是版本化 JSON 信封。`pure-config` 支持 `{"schemaVersion":1,"op":"get"}` 与 `{"schemaVersion":1,"op":"save","config":{...}}`；`pure-models` / `pure-audit` 的 `op` 可省略（默认分别为 `list` / `audit`）。解析失败返回结构化错误，不修改配置。
  - **输出协议**：`CommandResult.text` 固定输出 `{"schemaVersion":1,"ok":true,"data":...}`（失败为 `{"schemaVersion":1,"ok":false,"error":"..."}`）；UI 必须校验 `schemaVersion` 并解析 JSON。
  - **Commands 日志副作用与限流**：DSH 每次执行都会追加 `command/run` 与 `command/done`，且 `command/done` 会原样持久化 `result.text`；`recordInput:false` 只避免把 `rawInput` 写入 `command/run`，**不能避免结果写入会话日志**。因此三个命令都设 `recordInput:false`；返回值必须是最小必要数据、不得包含密钥/凭据，并设硬上限（32 KiB，超出返回明确错误）。会话面板审计只在用户点击生成/刷新时调用，禁止轮询渲染。
  - 会话面板 `conversation.session.panel.section`（`id: dsh-pure`）只保留会话级「上下文审计」；模型与运行配置已迁至 Plugins 页配置卡。审计的 `byRole` 桶不再含 `tripped` 与 `modelSteps`（计数随熔断器移除），面板表格相应去掉「步数」「熔断」两列。
- **`pure-audit` 数据源与聚合口径**：
  - **不要从 `turn/end` 取用量**：DSH 的 `turn/end` 只有 `{turn, reason}`；token 用量在 `assistant/message.usage`。优先读取 DSH 注册的 session projection（`ctx.sessionProjections` 的 `tokenUsage` / `contextBreakdown`），不可用时回退 `ctx.tokenMeter` 旧契约（`tokenUsage`、`contextBreakdown`、`deriveTurnTokenUsage(events)`）；`tokenSource` 字段如实回报 `ctx.sessionProjections` / `ctx.tokenMeter` / `unavailable`。不重新实现 tokenizer，也不用 `turn/end` 猜用量（DSH `dsh-token-meter` 的 README 亦如此约定）。
  - 工具调用数、工具耗时、各角色耗时来自 `tool/call` / `tool/result` 与 `state-store` 的角色映射；跨子代理统计必须读取对应子 Session，不能只读主会话日志。
  - `contextBreakdown` 的 system/tools/message 与“静态基线/历史/工具输出”均属启发式估算，不是账单或精确归因；UI 必须标注估算口径。只输出计数、耗时和 token 汇总，不返回 prompt、模型输出或工具原文；目标 ≤4 KiB，并受统一 32 KiB 硬上限保护。
  - **冷子会话读取**：子会话统计以受限并发（当前 4）读取 `sessionQuery.observeSession()`；该调用返回带 `[Symbol.dispose]()` 的 `SessionObservation` 租约，聚合复制完成后必须在 `finally` 中释放（兼容 `dispose()`/`close()` 旧 shim），避免“刷新审计”泄漏观察句柄。
  - **委派与审查摘要**：`pure-audit` 输出 `delegations`（最近 ≤12 条新→旧的 `{id, role, runner, model, status}`，合并子代理与 pureagy run 记录）与 `hasDevWithoutReview`：忽略 `status === "aborted"` 的记录（任意角色/runner），以及 `runner === "pureagy"` 的 `design` 运行中 `status` 为 `failed`/`canceled`/`timed_out` 者（未产出可审设计，`pureagy_wait` 同样只在 `completed` 时提示 `delegate_review`）；`dev` 的 `failed` 记录仍保留（可能已有部分改动待审）。取 `createdAt` 最大的一组并列委派（`createdAt` 相同者全部纳入，不按记录顺序取舍），其中每一条都必须被覆盖：仅当存在 `status === "completed"`、`createdAt >=` 该最大 `createdAt` 且 stage 配对的审查记录才算已审查（`standaloneReview` 覆盖两者，`review` 只配对 `dev`，`designReview` 只配对 `design`）；任一并列委派未被覆盖即为 `true`，没有 dev/design 记录为 `false`；按截断前全量记录计算。载荷只带面板渲染的字段（不含 `generatedAt`/`turnTotals`/`isHeuristicEstimate`、`mainTools.byTool` 与 `byRole` 的分状态计数）；预算按 `AUDIT_TARGET_BYTES`（4096）预留 64 B 的 command 信封，超预算时先清空 `delegations` 并置 `delegationsTruncated: true`，只有连同聚合字段仍超 `MAX_PAYLOAD_BYTES`（32 KiB）才抛错。`ContextAuditPanel.tsx` 渲染「委派与审查」区，并在 `hasDevWithoutReview` 为真时给出醒目警告。
  - **子代理会话限制（客户端兜底）**：DSH 的 commands Remote 拒绝在 `origin === "subagent"` 的子代理会话执行命令（`RemoteError('session/agent-busy')`），宿主侧聚合器直读 `sessions.get()`/`sessionQuery.observeSession()` 不受此限。客户端 `createCommandRpcClient.invoke()` 精确匹配该错误码 token（`error.code` 为字符串/数组元素/对象值中恰等于 `session/agent-busy`；`message` 仅接受等于该码或以 `session/agent-busy:` / `session/agent-busy ` 开头），映射为中文提示“子代理会话或会话正忙时无法在此生成审计快照，请在父会话查看上下文审计。”，其它错误原文透传；`delegationsTruncated` 且列表为空时面板只显示截断提示，不显示“暂无委派记录”。
- **审查门禁（常驻规则 + 人格 + 工具提示）**：`rules/base.md` 写入工具无关底线——跨模块、共享契约或高风险改动交付前必须有独立审查，外部/用户转贴的复核与审计只作参考、不能替代，未审须授权并标「自查（非独立）」；`cordis.patch.yml` 的 `persona.prefix` 给出工具级要求（`delegate_dev`/直接改后必须 `delegate_review(stage:"dev")`、设计用 `stage:"design"`、遵从 `nextRequiredStep`、`PUREAGY_WAIT_ERROR` 重试同一 `runId`）；工具返回与 `pure-audit` 委派摘要提供可核验的 `model`/角色记录。
- **Web 客户端单源构建**：`client/index.tsx` 是 Web 客户端入口，与 `RoleModelSettings.tsx`、`ContextAuditPanel.tsx`、`role-meta.ts`、`ctx-helper.ts`、`numeric-drafts.js`、`styles.ts` 等兄弟模块一起由 `scripts/build-client.mjs` 用 esbuild 编译（React 外置）并包成 DSH `window.__ModuleLoader__.load({id, factory})` 工厂输出 `client/bundle.js`；`npm test` 校验产物与源同步（`--check`），禁止手工维护第二份实现。
- **runner 判别校验 Config（`.volatile()`；先套 runner 默认值，再经共享的 `migrateLegacyRoleConfig` 迁移旧字段，最后由 `validateRoleConfig` 校验并补全 runner 对应字段，避免联合分支默认值串字段，也避免 Loader 在 `apply()` 前拒绝旧持久化配置）**：
  - `runner: "dsh_subagent"` → `{ runner, provider, model, reasoningEffort }`（参与 Host `subagentModelSelection` 白名单预检；`reasoningEffort` 可选 `inherit|none|minimal|low|medium|high|xhigh|max`，**默认 `high`**；`off` 已移除，旧值迁移为 `high`）；
  - `runner: "pureagy"` → `{ runner, model, reasoningEffort, totalTimeoutSec }`（无 DSH `provider` 字段，不参与 Host allowlist 预检；`reasoningEffort` 只允许 `inherit`，Host 不传 `--effort`，档位由模型名后缀决定）；
  - 5 个委派工具角色（`scout` / `design` / `dev` / `review` / `research`）加 `designReview` 设计审查与 `standaloneReview` 独立审查两个审查模型档，共 **7 个配置角色**（`scout` / `design` / `designReview` / `dev` / `review` / `standaloneReview` / `research`）；`dev` / `scout` / `research` 仅允许 `runner: "dsh_subagent"`，`design` / `designReview` / `review` / `standaloneReview` 可选 `pureagy` 或 `dsh_subagent`。顶层字段只有 `roles` 与 `workflow`（`workflow` 含 `defaultReviewRounds`、`defaultDesignRounds` 与 `maxActiveShards`，均为 `1..20` 整数，`maxActiveShards` 默认 6），`budgets` 已移除（旧配置的 `budgets` 在读取/热更新路径由 `migrateLegacyConfig` 剥离，写入路径严格拒绝）。
  - `delegate_review` 可选 `stage: "design" | "dev" | "standalone"`：`stage: "design"` → `designReview`（设计/架构评审），`stage: "dev"` → `review`（实现/代码终审），**省略或 `"standalone"` → `standaloneReview`（独立审查）**；三者 `pureagy` 模式仍为 `review`，`dsh_subagent` 的 childId 前缀分别为 `pure-design-review-` / `pure-review-` / `pure-standalone-review-`，记录与工具白名单按所选档独立保存。旧持久化配置缺少 `designReview` / `standaloneReview` 时由默认值补齐，`roles.review` 语义保持为开发审查。

### 4.5 运行期护栏与 preset 配置快照（v0.12.0 校准）

- **纯 JS 护栏（`plugin/guard.js` + `plugin/guard/`）**：零 Python 子进程；钩子分别是 `tools/execute` 与 `tools/post-execute`（工具结果脱敏/收回），以及四条 `tools/pre-execute`（runner 直启拒绝、敏感路径拦截、**写回护栏**、bash 命令护栏——只有最后一条受 `enableChecker` 控制）。
  - **定位与非目标（安全边界）**：`plugin/guard/command-guard.js` 是**低延迟启发式防呆与防卡死护栏**——防止模型陷入无尽等待或空输出反复重试（交互命令、非批处理 `top`、无超时网络命令、管道后段 `</dev/null` 截断）、防止误操作（`rm -rf`、破坏性 `git`/`diskutil`、`curl|sh`）、防止误读 `.env`/凭据目录与直启 `agy_run.py`。它**不是对抗性安全沙箱，刻意不维护完整 Bash 语法解析器**（不建模算术上下文、heredoc 状态机、`case` 语法、`$'...'` 引用或 `eval`/`xargs`/`busybox` 模拟）；对抗性执行隔离由 **DSH OS 沙箱**兜底。
  - **写回护栏与 `enableChecker` 解耦**：`enableChecker` 只控制 bash 命令护栏；`write`/`edit` 的 `checkWritePayload`（`[REDACTED:<Rule>]` 计数增加拦截 + 网关占位符禁止写入 + 固定前缀密钥拦截）始终注册，关闭命令检查器不会关闭脱敏写回不变量。
  - **路径归一**：`checkWritePayload` 用 `normalizePath` 展开 `~/`，与路径护栏同一口径；否则 `~/...` 会被 `resolve(cwd, …)` 拼成不存在的路径而静默跳过磁盘比对。
  - **轻量命令拆分**：`splitOutsideQuotes` 处理单双引号、`#` 注释与后台符 `&`（`&&` 为语句分隔符、`&>`/`>&`/`<&` 保留、`|&` 为管道分隔符），`checkCommand` 做基础 `$(...)`/反引号、`sh -ce` 与敏感路径输入重定向（`< .env`、`2<.env`、`4<~/.aws/credentials`）检查。
  - **直启检查豁免收窄**：`isDirectAgyRunnerBashCommand` 在 `joined`/`unescaped`/`quoteCollapsed` 三个视图同时校验非执行类命令豁免（白名单覆盖只读检查 `git diff/log/show/grep/blame/status/ls-files`、`grep/rg/cat/ls/stat/head/tail/wc/file` 及无危险选项的 `git commit/tag/notes`），排除 `--pre`/`-O`/`--open-files-in-pager`（含引号/反斜杠变体）与 `-c/--exec/-exec/-e/--output/--ext-diff/--textconv`。
- **preset 运行参数（`cordis.patch.yml`）**：`agent-instructions.maxBytes: 65536`；`bash-sandbox` 的 `timeoutMs: 60000` / `maxTimeoutMs: 600000` / `maxSpillBytes: 1`（超限输出不再落盘成文件，直接截断回传）；`compaction-basic.thresholdRatio: 0.68`；`tool-result-pruner` 的 `thresholdChars: 8192` / `headChars: 4096` / `tailChars: 1024`；`tool-policy.allow` 含 `cua_run_code`、5 个委派工具、`pureagy_wait/cancel` 与 4 个 subagent-control 工具，且不含通用 `subagent`。
- **授权边界一致性**：`dshRoleSchema`（`dev`/`scout`/`research`）与 `roleSchema` 一样套 `Schema.transform(validateRoleConfig(role, migrateLegacyRoleConfig(...)))`，遗留 `off` 档在 Schemastery 阶段即迁移为 `high`。

---

## 5. Phase 0 实机探针与分阶段实施计划

> **状态（v0.12.0）**：Phase 0–3 已全部落地并进入维护期，下列排期与探针清单是当时的执行记录（阶段工期/探针措辞保留原文，行为以 §4 与代码为准）。`scripts/phase0-probes.mjs` 已删除，实机 SDK 冒烟由 `npm run smoke` 承担；本节的 `@Remote`、`tokenMeter` 等表述亦属当时口径（现状见 §4.4/§4.5）。

### Phase 0：冻结基线 + 3 项活跃实机探针（探针 2 已随 v3.5 移除；半天）
1. **冻结工作区基线**：提交/整理原旧版插件仓库的未提交修改与删除。
2. **探针 1（`subagent/descriptor` 判定 + `agent/created` 强裁剪 + `storage`）**：验证“无 descriptor 放行、descriptor 默认进入子会话检查、仅已验证用户 fork root 豁免”的单一真理表，并验证 storage 丢失/父会话离线时仍 fail-closed；实测**用户从子会话 fork 出的独立根会话**是否继承 descriptor，并确认可可靠识别的 fork 信号（若无则明确拒绝子会话 fork）；强制断言**冷恢复受管子代理始终保留 `header.origin === "subagent"`**，**普通用户 fork 的 `inheritedEventCount` 必然 > 0**，且 `isSeeded` 但无正向继承计数或带 `origin: "subagent"` 的会话绝不被豁免为 user fork root；验证 `tools.restrict` 早于首步读取工具面；验证 `.volatile()` 编辑不撤限制；验证归档/取消归档不会触发角色记录 GC。
3. **探针 2（已随 v3.5 移除）**：原「冷恢复 + 插件重启后的三层硬熔断」探针作废（Phase 0 探针脚本 `scripts/phase0-probes.mjs` 亦于 v0.12.0 删除，实机校验由 `npm run smoke` 承担）。剩余探针 1/3/4 继续覆盖 descriptor 判定、命令协议与 pureagy Runner。
4. **探针 3（Commands Remote JSON-in-text / 正式 `@Remote` 可行性）**：验证会话侧栏 Slot 调用 `pure-config` / `pure-models` / `pure-audit`、输入 JSON 信封与 `configEditor.edit()`；确认 `command/run`、`command/done`（含 `result.text`）被写入会话日志的副作用，并验证不轮询、结果上限与最小化策略；验证 `pure-audit` 从 `tokenMeter`/tool events/子 Session 聚合且不返回原文、目标 ≤4 KiB；确认是否具备正式 `@Remote` 装配条件。
5. **探针 4（`pureagy` Host Runner 与重启恢复）**：验证 `${totalTimeoutSec}s` 参数、**启动前写入 `starting` 的 `runId → runDir`** 后调用 `start`、归属与受控路径校验、重启后的 `wait(120s)`/`cancel` 及 `--timeout` 进程清理；验证 `starting` 崩溃后由 wait/cancel 根据 runner 锁与 `meta.json`/`final.json` 自愈为 running/终态/aborted，以及终态记录 7 天保留与清理。

### Phase 1：单仓融合、旧技能清理与安全迁移器（1–2 天）
1. 更名 `@local/dsh-pure`，`engines.dsh` 设下界 `>=0.3.0-rc.5`；迁入 `easy_ai` 的 `rules/`、`guards/`、`skills/{puredev,pureagy,easyresearch}`（更新 `pureagy/SKILL.md` 收口调用路径，舍弃 `bench/` 与多宿主脚本）。
2. `dsh-skill-filesystem` 配置 `bundledSkillDir` 挂载包内 `skills/`；`plugin/guard.js` 在 Host 进程内纯 JS 执行命令/写入/路径守卫，并加载同仓 `guards/redaction-rules.json`。
3. 实现 `plugin/lib/rules-sync-core.js`（归属校验、冲突阻断、备份、`--check`、`--rollback`）与薄 CLI `scripts/dsh-pure-sync.mjs`：接管 `~/.dsh/AGENTS.md`（含旧软链），并安全清理 `~/.agents/skills/{puredev,pureagy,easyresearch}` 受管遮蔽副本。`plugin/rules-sync.js`（行 `pure-rules-sync`）在每次 profile 加载时以 `auto` 模式调用同一套 `planSync/applySync`：只写带托管标记的 `AGENTS.md`（缺失或过期才写，原子替换），符号链接、未托管文件与遮蔽技能副本留给显式 `dsh-pure-sync --apply`；`dsh-pure-update` 更新成功后以新装包里的 `dsh-pure-sync --apply` 子进程跑一次完整同步，因此安装与更新无需手工 sync。
4. 在 `plugin/guard.js` 的 bash pre-execute 增加 DSH-Pure 专属规则：拒绝模型直接经 `bash` 执行包内 `agy_run.py`（含等价绝对路径/脚本名）；Host 角色工具直启 runner 不受影响，并补充回归测试。

### Phase 2：角色委派与会话侧栏 UI（2–3 天）
1. 实现 `plugin/config.js`、`plugin/pure-service.js`、`plugin/commands.js` 与 `plugin/state-store.js`。
2. 实现 `plugin/role-delegation.js`（5 角色委派 + `pureagy_wait/cancel` + 移除通用 `subagent` + `subagent/descriptor` 判定 + `tools.restrict` + fail-closed + `delivery:"parent"` 立即返回契约）。
3. 挂载 `dsh-tool-subagent-control`；v3.5 起不再有 `plugin/liveness-governor.js` 与熔断预算。
4. 实现 `client/`（Plugins 页三场景配置卡 + 零上下文开销审计视图）；`pure-audit` 按 §4.4 复用 session projection（回退 `ctx.tokenMeter`）/tool events/子 Session 聚合，不导出原文。

### Phase 3：工作流对齐、门禁验证与旧仓退役（1–2 天）
1. 升级 `skills/puredev/` 与 `skills/easyresearch/` 对接 5 角色委派、`pureagy_wait/cancel` 与默认 `2` 轮审修软预算。
2. 跑通全量测试：`npm test`（零通用 `subagent`、主会话不误杀、用户 fork 根会话不误杀、descriptor-bearing 缺记录/父离线 fail-closed、归档/取消归档不清角色记录、子会话冷恢复 fail-closed、`delegate_*` parent delivery 立即返回、`delegate_review` 三档 stage 路由、`pureagy` 先预留后启动/`starting` 自愈与归属校验且不传 `--effort`、bash 直启 `agy_run.py` 拒绝、`pure-audit` 数据源/4 KiB 限长/日志副作用单测）+ `npm run smoke` + Python `pytest` + 3 个真实全栈任务回归。
3. 卸载旧版远程插件依赖、启用 `@local/dsh-pure`，归档退役原 `easy_ai` 仓库（保留回滚窗口）。

---

## 6. 架构止损线与已知风险

- **止损线（Phase 0 决定）**：若 Phase 0 任一核心探针（`subagent/descriptor` 判定、`agent/created` 强裁剪、pureagy Runner 归属与自愈）需要侵入式宿主补丁或表现不稳定，立即切回 **备选 A（2–3 个最小内部预设）**，绝不上线脆弱的运行时状态机。
- **无运行时熔断上限（v3.5 已接受）**：删除步数/工具调用/连续同错熔断后，失控子代理由主代理 `interrupt_agent` 或 `pureagy_cancel` 终止；DSH 自带预设同样没有此类上限。
- **CUA 只读穿透**：高敏任务需手动关闭 `ui-cua` 或切独立 profile。
- **Commands 日志副作用**：会话侧栏经 commands 调用会向 Session 日志写入 `command/run` / `command/done`（`command/done` 含 `result.text`）；已通过不轮询、最小化/限长结果与优先 `@Remote` 缓解，但这是 commands 方案必须显式接受的代价。
- **脱敏分工与残余边界**：本地守卫是不可逆的 `[REDACTED:<Rule>]` 脱敏（PEM 块、固定前缀、上下文键名、`.env` 赋值，fail-closed），网关（Magpie）侧才是可逆占位符代换（形状 `/\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/`）与出网 PII/NER/图片 OCR/流式还原；本地守卫绝不仿造该形状，`checkWritePayload` 直接拦截把该形状写进文件；Web 侧（`web_search`/`web_fetch`）只做 PEM 块与固定前缀脱敏，不跑本地上下文规则。残余边界：键名非闭集，未知字段名或非模式化随机值的密钥不保证被本地规则识别。
- **Magpie 侧联动配置建议**：保持 `Redact: true`；关闭 `RedactShape`（避免同形假值跨 SSE 分片未还原、以及假值落入 `tool_calls` 参数）；启用 `RedactPersonal` 或本地守卫模型时，把 DSH-Pure 角色委派使用的 `custom/<provider>/<model>` 写入 `RedactAllow`；`knownSpans` 在跨请求场景可能污染文件路径与工具参数，写文件密集链路少依赖；`SkipsRedaction` 只给可信本机/内网模型。
- **刻意省略项**：不做 `agy` OpenAI 兼容代理；不另起独立 `ui/server.mjs` 本地 Web 服务；不复制内置 Skills 到 `~/.agents/skills/`；不迁入 `bench/`；不支持 OpenCode / Antigravity 宿主分发。
