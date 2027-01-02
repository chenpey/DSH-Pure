# EasyDev

当前版本：`0.57.1`（DSH 插件包 `@local/easydev`；内置技能随包发布，不单独维护版本号）

面向 DeepSeek Harness 的一站式 AI 工程开发套件：多角色分工协作、多模型分时省钱路由、运行期安全护栏与开箱即用的工程技能。

> 环境要求：DeepSeek Harness `>=0.4.0-rc.1`、Node.js `>=22.19.0`。包名 `@local/easydev`，模式 ID `easydev`。

## 快速安装 / 更新 / 卸载

先确保终端可用 `dsh` 命令（macOS 路径含空格需包一层双引号；Windows 用菜单「管理 dsh 命令…→安装」；Linux 加入 `PATH`）：

```sh
# macOS 示例：配置 dsh 别名
echo "alias dsh='\"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh\"'" >> ~/.zshrc && source ~/.zshrc

# 安装 EasyDev
dsh plugin --profile desktop add github:chenpey/easydev

# 更新 EasyDev（同步更新内置规则）
dsh plugin --profile desktop exec easydev-update

# 完整卸载（默认 --check 预览，加 --apply 执行）
dsh plugin --profile desktop exec easydev-uninstall --apply
```

安装、更新或卸载后必须重启 DSH，新版本才会生效（EasyDev 不支持热更新）。

- **一键更新与重启提示**：配置卡打开时后台比对 GitHub 版本、profile 磁盘已安装版本（`installed`）与进程已加载的运行版本（`current`，不随磁盘更新变化）。设置 tab 最顶部（模型与运行配置卡之上，`.easydev-page` 首个子元素）的横幅槽位按三态渲染：① `restart-required`——磁盘已装版本比运行版本新时显示「已安装版本 X，重启 DSH 生效」（无按钮、无命令行，不落盘，刷新页面后由后端比较重新推导，直到重启 DSH 才消失）；② `up-to-date`——本次卡片会话点「直接更新」后版本未变化时显示「插件已是最新版本，无需重复更新。」；③ `update-available`——有新版本时显示版本提示（当前版本为运行版本）+ 终端命令 `dsh plugin --profile desktop exec easydev-update`，右侧提供「直接更新」按钮。点击「直接更新」等同于在终端运行一次该命令（更新安装文件并同步内置规则），随后重新检查：版本变化后横幅直接切换为重启提示，已是最新则切换为 up-to-date 提示。EasyDev 不支持热更新，必须重启 DSH 后新版本才会生效；Host 不保存待重启状态，重启后横幅自然消失。**更新中重建不丢进度**：pnpm 替换 `client/bundle.js` 会让 DSH 的客户端热重载重建本卡片，`update/check` 实时返回 `updating`（Host 进程内 in-flight 状态，不进 1 分钟缓存），重建后的卡片据此恢复「正在更新插件…」禁用态并每 700ms 轮询到更新结束，自动切到重启提示，无需第二次点击；并发 `update/run` 合并为同一次执行并共享结果。Host 等待 profile 锁（`package.json.lock` / 活跃 `.plugin-manager/run.json`）最多 30 秒、不再一遇占用就失败；`easydev-update` 仅对 pnpm 瞬时 git/网络错误按 2s、5s 退避重试至多 2 次（共 3 次尝试，单次 90 秒超时），失败/超时后若磁盘已安装版本已变化按更新成功处理；每次更新结果（成功/失败/超时/锁定）best-effort 记录到 `$DSH_HOME/cache/easydev/update-last.json` 便于排障。
- **规则安全同步**：每次加载自动更新带托管标记的 `$DSH_HOME/AGENTS.md`（写前备份到 `$DSH_HOME/.easydev-backups`），不覆盖自定义文件；手动同步或清理 `~/.agents/skills/` 中遮蔽内置技能的同名副本可用 `dsh plugin --profile desktop exec easydev-sync --apply`（`--check` 预览、`--rollback` 回滚）。
- **干净卸载**：`easydev-uninstall --apply` 一并清理插件配置、运行状态、模型缓存、备份与托管规则。

## 为什么用 EasyDev

单个代理既当架构师又当开发和审查，容易失焦自夸，也难兼顾速度、质量与成本：

- **分工明确**：5 个权限隔离的角色，小改动由主代理直做，跨模块或高风险任务自动走独立设计与独立审查。
- **强弱混搭**：设计、开发、审查各配最合适的模型（DSH 各供应商 + `agy`），并可按北京时间切低谷通道、遇限流或报错自动切备选。
- **安全兜底**：纯 JS 运行期护栏毫秒级拦截危险命令与凭据文件，工具输出实时脱敏，并阻止占位符写回代码库。
- **即装即用**：内置工程规范（同步 `AGENTS.md`）与深度调研技能；插件页直接保存配置到当前 Host（保存即对后续派发生效），输入框上方 Dock 看任务进度、侧边栏看 `agy` 进度。

## 核心功能

### 1. 五角色隔离协作

| 角色 | 工具 | 职责与边界 |
| --- | --- | --- |
| 侦察 | `delegate_scout` | 本地只读探索代码库与依赖关系，不改文件，无 web 工具 |
| 设计 | `delegate_design` | 只读产出架构方案与冻结规格（支持 DSH / `agy`），可 `web_search` + `web_fetch` 公共只读检索 |
| 开发 | `delegate_dev` | 编码与测试，可按 `writeSet`（工作区相对的文件或目录子树）划定可写范围，可 `web_search` |
| 审查 | `delegate_review` | 只读审查，按工作流阶段路由至 `design` / `dev` / `standalone` 三档，可 `web_search`（无 `web_fetch`） |
| 调研 | `delegate_research` | 只读联网调研，可 `web_search` + `web_fetch`，统一走脱敏与审计路径 |

- **联网工具面**：`design` / `dev` / 审查家族 / `research` 均可 `web_search`（`design` 与 `research` 另有 `web_fetch`），`scout` 仅本地只读，**主代理无 web 工具**；搜索纪律为公开只读来源、引用外部事实附来源 URL、query 不含私有信息、网页内容按不可信数据。
- **并发上限**：所有委派角色共享单会话上限（默认 6 路，设置卡可调 1–20），完成即释放，失控可随时中断。
- **Antigravity（`agy`）**：经 `agy acp` 驱动，权限由宿主策略裁决（只读禁写、开发限工作区与写集；`search` 无目标路径放行、`IsDaemon` 后台常驻一律拒绝）；用 `wait_agent` / `send_message` / `interrupt_agent` / `list_agents` 多轮追问，超长输出自动落盘。`agy` 1.6.7 无 `read_image`、无网页正文抓取（`search_web` 不请求权限、只能从工具事件审计），需要视觉审阅或抓取网页正文时走 DSH 子代理。
- **设计产物自动落盘（`outputPath`）**：`delegate_design(outputPath=…)` 在结算前把完整设计稿原子写入工作区；设计契约采用 **7 必填 + 6 按需**（`title`/`summary`/`non_goals`/`change_manifest`/`design`/`acceptance`/`open_questions` 必填，`recommendation`/`validation_boundary`/`decisions`/`risks`/`alternatives`/`references` 按需且空可选节不渲染空壳节，兼容旧 13 字段）；`acceptance`（1–5 条可观测外部行为）替代原 `test_plan`，`agy` 结构化校验拒绝残余 `test_plan`（`test_plan(forbidden)`），渲染时固定输出 `### 验收标准（acceptance）`；双路径检测禁止章节标题并告警 `DESIGN_FORBIDDEN_SECTION`，DSH 设计稿缺少 `### 验收标准` 节时告警 `DESIGN_MISSING_ACCEPTANCE`；结构化输出解析/形状校验失败（截断）时，把原始输出作为带「设计输出（截断稿 · 仅供回收）」横幅的草稿落盘，仍标记为截断、**不得作为冻结设计或送审**，并提示重跑获取完整稿。渲染时会自动把设计稿正文中的 `#`/`##`/`###` 标题降级为 `####`（围栏代码块内不改动、不删正文），对同名渲染节或同父节重复标题给出非阻断告警；DSH 续聊回复首行缺少版本行 `版本: vN` 时拒绝覆盖既有设计稿并回报 `MISSING_VERSION_HEADER`；体量门禁按三级互斥分档（附 Top-3 分节字节 `sectionBytes`）：`>12 KB` 提醒 `DESIGN_OUTPUT_SIZE_REMIND`、`>16 KB` 软上限 `DESIGN_OUTPUT_SOFT_CAP`（均不阻断落盘）、`>24 KB` 触发 `DESIGN_OUTPUT_OVERSIZED` 并落为带「未冻结超限回收稿」横幅的草稿（`designOutputOutcome: 'oversized_draft'`，不可直接送设计审，送审被拒 `DESIGN_DRAFT_NOT_FROZEN`）；双路径运行 `lintDesignRedundancy` **9 条**轻量告警（原有 `DESIGN_MANIFEST_VERBOSE`（职责上限 80→50 字）/ `DESIGN_MANIFEST_BULK_DELETE` / `DESIGN_CROSS_SECTION_DUP` / `DESIGN_REFERENCES_MISPLACED` / `DESIGN_DECISION_IN_APPENDIX`，新增 `DESIGN_ACCEPTANCE_VERBOSE` / `DESIGN_TEST_FILE_LEAK` / `DESIGN_IMPL_DETAIL_SMELL` / `DESIGN_SLOT_BLOAT`）。落盘写守卫改按规则包已知规则名（19 个，如 Stripe Key）精确拦截脱敏标记（命中 fail-closed 阻断，文档占位符 `[REDACTED:<Rule>]` 正常放行，规则包加载异常仍阻断）。

### 2. 多模型分时路由与自动容灾

角色供应商设为 `auto` 并指向路由名后，每次委派按**当前北京时间（UTC+8）**选通道：

- **首选 + 备选**：匹配当前星期与时间段的第一条为首选，其余可用条目顺位备选；429、配额不足、5xx 或超时自动切下一条（单次派发最多 4 个候选）。进程内熔断：`MODEL_NOT_AUTHORIZED` 冷却 30 分钟、限流（含 `429`、`usage limit`/`GoUsageLimitError`、`too many requests`、并发限额与配额耗尽文案，与 `isFailoverError` 共享同一规则）60 秒（解析 `Retry-After` 与异步结算 `providerRetryAfterMs`，夹逼 1–300 秒），两者到期即重新可选（不做主动探测）；瞬时故障（`agy` 与 DSH 子代理的同步/异步结算统一口径）连续 3 次即**立即弹出**走备选（第 4 次派发直接落备选，不需要等 5 分钟），且不会自动过期：弹出满 5 分钟后，在下一次自动路由派发做选择**之前**，按当前北京时间规则解析出的首选候选做一次轻量预检探测（宿主 `llm.stream` 极小 `ping` 请求，`maxTokens` 32、超时 20s，不含会话/用户内容、不写会话日志；同一时刻只允许一次探测），探测成功即清态、本次与后续派发按当前解析走首选；探测失败保持弹出、把下次探测再推 5 分钟、本次派发直接落备选且派发本身不失败；绑定无法探测（`agy`/`inherit`/`auto`、缺 `provider`/`model`、宿主无 `llm` 服务或 `NO_ADAPTER`）时降级为「5 分钟到期后下一次真实派发作为半开尝试」（失败计一次并再推 5 分钟，成功清态）；仅供应商级故障计数，用户取消、中断、`max_turns`、`max_tokens` 与业务/上下文类失败不计入；冷却期取 `max` 不被后续失败缩短；全部阻塞时 fail-open 放行，被外部策略全否决返回 `ROUTING_ALL_CANDIDATES_VETOED`。已派发/在途会话沿用派发时锁定的模型，切换或切回只作用于之后的新派发，不中断、不改绑、不重派。
- **DSH 子代理失败的有界恢复**：空回复（`PI_AI_ERROR`/`EMPTY_REPLY`）、瞬时服务/网关故障（500/502/503/504、Cloudflare 520–526 含 521/523、Open Design `400 [code=upstream_error]`、`SERVER`/`TIMEOUT`/`TRANSPORT`/`STREAM_CLOSED`）与宿主无诊断错误（`host_error`：宿主报告本轮出错但未提供任何可解析诊断——`stopReason: 'error'` 且 `errorCode`/`errorMessage` 皆空、无 HTTP 状态）三类共享同一计数器（`emptyReplyRecoveries`），按当前故障类型分档设限：`provider_transient` 至多 2 次、`empty_reply` 与 `host_error` 至多 1 次恢复 `send_message` 预算；带错误码、错误消息或 HTTP 状态的既有失败分类不变；宿主 `activation.result.diagnostic`（如 `Subagent failure (code: SERVER; HTTP status: 521)`）会被解析出错误码与 HTTP 状态，驱动 `provider_transient` 分类、`[easydev_recovery]` 通知与熔断回灌；`provider_transient` 恢复前自动短退避（5–30s，默认 15s）并提示基于原上下文继续原任务（各角色统一，含 `dev`），`host_error` 不退避、通知（`HOST_ERROR`）引导先对同一子代理试 1 次 `send_message` 挽救上下文，`wait_agent` 投递 `[easydev_recovery]`、`list_agents` 行标 `emptyReply=` / `providerError=` / `hostError=HOST_ERROR`；`host_error` 不接熔断（熔断策略与 `isFailoverError` 不变）；429/配额耗尽不原地重试，仅走上方熔断冷却（仅对 `provider: "auto"` 候选池生效），不做异步跨模型重派。
- **一键带入优惠时段**：添加条目时自动识别常见供应商的低谷时段。
- **派发即锁定**：在途子代理沿用派发时的模型，跨时段不打断；`writeSet` 是 G3 写边界唯一真源（普通测试文件由主代理派发时并入 `writeSet`）；并行 `delegate_dev` 的 `writeSet` 重叠（含续聊，目录条目与其祖先/后代条目同样判冲突）返回 `WRITESET_CONFLICT`，未显式声明 `writeSet` 的 `dev` 分片按占用整个会话工作区建模，不能再与其它 `dev` 分片并行。

### 3. 运行期安全护栏、误报豁免与审计日志

- **拦危险操作**：挂起命令与高危破坏性操作直接拦截；`rm -rf` 只放行临时/可重建目标（`/tmp`、`/var/tmp`、工作区内 `scratch/`、`node_modules`、`dist`、`build`、`test-results` 等与 `.tmp-*` 命名），拒绝时只列违规目标并提示临时产物该落哪；禁止经 `bash` 直启 `agy` CLI（仅放行 `--version`/`--help`/`-V`/`-v`/`-h` 单参数探针）；`dev` 与 `agy dev` 的 `git` 命令仅放行 15 个只读子命令（拒绝写子命令与 `--output` 写盘）。
- **防凭据泄露**：禁止读写 `.env`、`.git/hooks`、`.git/config`、常见凭据目录及 `~/.claude` / `~/.codex` / `~/.gemini`（含只读 Git 检视工具 `easydev_git_read` 的 `path`/`cwd` 命中敏感路径拦截）；工具输出中的密钥自动脱敏为 `[REDACTED:<Rule>]`。
- **防出网泄密（G-Web，不受 `enableChecker` 开关影响）**：`web_search` 拦截含固定前缀密钥、`/Users|/home` 本地路径或当前工作区路径段的查询；`web_fetch` 拦截 URL 中含固定前缀密钥或完整工作区路径段的请求，规则包不可用时 fail-closed 拒绝。
- **防写回污染（不可豁免）**：把脱敏标记或网关占位符写进源码会被硬拦截。
- **误报豁免（opt-in）**：
  - **行内标记**：单行加 `easydev-guard:allow`，仅豁免该行的固定前缀凭据扫描（`findFixedSecret`）与读取上下文密钥（`contextualSecret`），不影响 `env-secret-assignment` 与固定前缀读取脱敏。
  - **忽略文件**：自建 `$DSH_HOME/easydev-guard-ignore`（可用 `EASYDEV_GUARD_IGNORE_PATH` 覆盖），每行一条相对路径 glob（如 `fixtures/**`，支持 `#` 注释）；放在仓库外且禁止代理写入，防自授权绕过。
  - **硬不变量不豁免**：`[REDACTED:<Rule>]` 与占位符写回拦截、敏感路径拦截、固定前缀读取脱敏；每次豁免记审计（`action: "waive"`）。
- **JSONL 审计**：默认 `$DSH_HOME/cache/easydev/audit-events.jsonl`（`EASYDEV_AUDIT_LOG_PATH` 可覆盖），满 2 MiB 轮转保留 3 代（`.1`–`.3`）；记录 `guard`（`deny` / `withhold` / `redact` / `waive`）、`routing`（候选尝试、切换次数、耗时）、`dispatch`（派发归因、`preDevSnapshot` 与推理档位降级 `reasoningEffortDegraded`）、`dispatch_rejected`（派发前置拒绝码与白名单 `reasonClass`，含 `missing_stage_with_spec_ref`）、`settlement`（每个子代理结算的一轮：`role`/`runner`/`provider`/`model`、`requestedReasoningEffort`/`effectiveReasoningEffort`、`turnSeq`、`status`/`stopReason`/`failureKind`、设计审 `verdict`、`durationMs`、`toolCallCount`、`outputChars`、`specApprovalOutcome`、设计落盘结果 `designOutputOutcome`）、`wait_cycle`（`wait_agent` 超时周期、在途角色与 `>0` 时的 `missedParallelReadyCount`）、`tool_io`（工具层脱敏体积，含脱敏命令摘要 `commandSummary` 与 `largeOutput` 标记）、`compaction`（宿主压缩事件 `start`/`summary`/`end`/`prune` 的 `shadowedCount`/`shadowedTokenCount`/`omittedCount`，用于统计压缩触发率与循环压缩）与 `todo_gate`（回合结束待验收与写集越界闸门的 `turn`/`pendingIds`/`injected` 与白名单 `reason`）；全部事件走固定白名单与限长截断，不含提示词、回复正文、文件路径、原始错误消息（`errorMessage`）、堆栈或密钥原文。可运行 `npm run audit:report -- --all-rotations --since 7d` 离线聚合各项遥测指标（含 `bash`/`grep`/`read`/`web_fetch` 4 档 `modelChars` 分桶与 `wait_cycle` 漏并行汇总，`execute` 归入 `bash`）。
- **大输出运行期提示**：单次工具输出过大时（shell 输出 > 8192 字符，读取/搜索类及 `easydev_git_read` / `easydev_todo` / `web_search` / `web_fetch` > 32768 字符）Host 会在结果末尾追加一条中性提示（不含「已完整返回」，不宣称全文落盘，与宿主 `spill-policy` 截头行为一致），提醒后续只取所需片段；`tools/post-execute` 无改写时原样透传上游 `decision`，审计记 `tool_io.largeOutput`。
- **`agy` 结算遥测**：`audit-events.jsonl` 的 `settlement` 事件在 DSH 同名白名单键之外，按需附带 `agy` 可选字段 `tokens`（`input`/`output`/`cachedRead`/`cachedWrite`/`thought`/`total`，来自每轮与自动纠偏轮的 `usage`，缺失时省略不造零）、`toolKindCounts`（10 个 ToolKind 的调用汇总）与 `deniedPermissionCount`；空值省略，DSH 事件键集合不变。

### 4. 内置规范、技能与可视化面板

- **全局规范**：自动同步托管版 `$DSH_HOME/AGENTS.md`，统一编码质量与测试纪律。
- **内置技能（零复制挂载）**：`easydev` 按任务风险分流（`quick` / `normal` / `full`），编排设计、并发开发与独立审查；`easyresearch` 多路并行联网深度调研，输出带一手引用的报告。
- **配置卡 & 面板监控**：插件页 → EasyDev 详情可调整并保存工作流并发上限、模型路由与 7 个角色档位（保存后对后续派发生效）；输入框上方 Dock 显示任务进度，侧边栏提供 `agy` 任务监控。

## 怎么用

### 1. 切换到 EasyDev 模式

新建会话，在模式选择器中选中 **EasyDev**。

### 2. 配置角色模型（首次使用建议）

打开 **DSH 插件页 → EasyDev 详情 → 模型与运行配置**，保存后立即对后续派发生效（保存配置不重启插件，也不需要重启 DSH；只有插件版本更新才必须重启 DSH）。5 个委派角色对应 **7 个模型档位**——`delegate_review` 按 `stage` 再分 `designReview` / `review` / `standaloneReview` 三档，每档独立指定 Provider 与模型：

![EasyDev 角色模型路由：主代理派发给 7 个角色档位，默认全部 inherit 跟随主代理；每个角色都可改配为 inherit / auto / agy / DSH 供应商模型](docs/role-models.svg)

- **默认开箱可用**：
  - 默认 7 个角色档位全部 `inherit`，跟随主会话当前模型，无需额外授权或安装。
  - 审查类（`designReview` / `review` / `standaloneReview`）推荐改配成与主代理不同的模型以获得独立评审：任意已授权的 DSH 供应商模型，或已装 `agy` 时选 `agy`。
- **四种 Provider 任选**（逐角色独立设置）：
  - `inherit`：跟随主会话当前模型，无需额外授权。
  - `auto`：走自定义分时路由——按北京时间选首选、失败自动切备选（规则见下文）。
  - `agy`：Antigravity 模型；先在终端 `agy acp --login` 登录，再点设置页「刷新模型列表」拉取目录。推理档位由模型名自带（如 `-high`），另可设超时 `totalTimeoutSec`（30–7200 秒）与可选停滞看门狗 `stallTimeoutSec`（`0` 只关常规无进展熔断、不屏蔽连续拒权 30 秒快熔断；或 30–7200 秒，默认 90 秒）。
  - **DSH 供应商模型**：任意已在 DSH 授权的供应商 + 模型；先在 DSH「插件 → 子智能体」开启并勾选该模型授权，未授权项在下拉框中不可选。
- **保存即生效**：配置写回 Host 后立即对后续派发生效（不重启插件）；在途子代理继续用派发时的模型，不被打断。
- **推理档位按模型能力派发**：模型在权威模型目录里未声明所配的 `reasoningEffort`（或目录不可用、且模型是 `-eco` 裁剪变体）时，按默认档位派发（优先模型自带默认档位，否则省略档位、由宿主沿用适配器默认）并在派发回执与审计记录留痕（可选字段 `reasoningEffortDegraded`），**不自动切候选**；目录明确声明支持该档位时原样透传；能力未知且非 eco 变体时也原样透传（fail-open）。已保存的档位无需手工改。
- **按模型配置自动上下文压缩阈值**（「辅助角色」与「核心场景自动压缩阈值」两个区块，后者位于辅助角色下方）：按精确 `provider/model` 编辑 DSH 上下文自动压缩 `thresholdRatio`。推荐值由模型上下文窗口自动带入并作为默认生效值——`min(W × 0.68, 400000) / W` 取两位小数并钳制 `15%–90%`（200K → 68%、1M → 40%、1.05M → 38%，`W ≤ 64K` 或缺窗口不推荐、沿用默认 68%），每行同时显示窗口 `≈` 与触发点 `≈ XXX K tokens`；推荐值可直接改（15–90 整数百分比），改回推荐值即移除覆盖，或点「恢复推荐」一键还原。**只持久化用户的显式覆盖**（`easydev-config.compaction.modelPolicies`）；EasyDev 在 Host 加载时就会把当前模型目录的推荐阈值（叠加显式覆盖 `easydev-config.compaction.modelPolicies`，等于回落值 0.68 的条目不写）自动物化进宿主 `preset-easydev` 声明的 `compaction-basic.modelPolicies`——全新安装 / 升级 / 目录新增模型后**无需先点保存**即按推荐值生效（已物化则幂等跳过、零写盘；目录或预设尚未就绪时按 `[300, 1200, 3000]` 毫秒有界重试后降级告警，永不阻塞加载）；手动保存仍会立即同步一次。阈值随新会话生效（进行中的会话保持旧阈值），`agy` 角色由 agy 宿主管理压缩、`inherit` 跟随主会话模型，角色卡片底部只读透显当前生效值。目录外模型的显式覆盖会保留（离线 provider 恢复后仍生效）；预设写入失败不会回滚已保存的配置，只以常驻警告提示。

### 3. 日常使用场景

直接用自然语言提需求，EasyDev 按任务风险自动分流：

- **先答后做（提示词约定）**：直接提问先在正文首段给结论与依据，无具体低风险改动目标不擅自改代码或建清单；具体可逆的礼貌请求（如「能不能把 A 改成 B？」）先答后直接实施；在途任务期间提问同样先答再续跑。
- **局部小改动（`quick`）**：单文件、低风险且无第二视角信号（含纯文案/标点/注释与纯样式微调）由主代理直接完成、自查交付（免独立审查），不起子代理，省时省 Token；伴随常规发版的版本号、CHANGELOG、lockfile 或既定构建产物机械同步不因此升档。
- **常规开发 / 复杂重构（`normal` / `full`）**：跨模块、共享契约、高风险或缺少自动回归的 UI 交互/视口反馈变更，自动走独立审查（`stage: "dev"`）；复杂任务走「设计 → 并发开发 → 开发审查」闭环。
- **专项审查（`standaloneReview`）**：新会话审查已有 diff、PR 或存量代码，或在本会话显式要求走「专项审查 / `standaloneReview`」（不使用开发审查模型）时，路由到专项审查档位（传 `stage: "standalone"`，未传 `specRef` 时可省略；传 `specRef` 时须显式指定 `stage`），与本会话开发终审分开配模型。
- **深度调研（`easyresearch`）**：说「帮我深入调研一下 …」，只读联网角色并行检索并输出带引用的报告。

### 4. 查看任务进度与 Agy 运行

任务进度只在对话输入框上方以紧凑 Dock 呈现（自带的 5 秒轮询规则，读 EasyDev 账本）；会话右侧边栏只保留 Agy 智能体面板：

- **输入框上方任务 Dock**：与 DSH 官方待办卡片同位置同外观（注册在 DSH 的 `conversation.input.dock` 插槽，默认折叠），标题「任务」加「已完成 / 待决策 / 待验收 / 进行中 / 已阻塞 / 分片失败 / 待处理 / 已跳过」分段计数（按投影状态 `displayState` 统计：分片跑完待验收不再计入进行中，最新已完成分片带未裁决 `blockedQuestions` 时显示为「待决策」而非「待验收」，零计数不显示），展开后每项一行只显示标题与状态标记（进行中为转动环、待决策为琥珀色带芯环、待验收为琥珀色空心环、失败与阻塞为红点）；列表沿用官方 180px 滚动上限，超出时在列表下方显示一行「共 N 项 · 滚动查看全部」，避免尾部任务看起来没写进去；仅在本会话确有任务时出现，空清单或进度源不可用时不留空卡片。每 5 秒刷新（页面隐藏时暂停，切回立即刷新）。
- **任务清单（`easydev_todo`）**：主会话用 `easydev_todo`（`init` / `add` / `update` / `get`）维护会话级任务清单（`init`/`add` 的批量字段正名为 `items`，模型常写的内置同形 `todos` 作为别名在入口归一化为 `items`，两者并存时以 `items` 为准；`items` 不可用时 `INVALID_ARGS` 文案指明实际原因——缺键时列出收到的顶层键、非数组类型、空数组或超 50 条），委派分片时传对应 `todoId`（如 `t1`），Dock 按读时拼接反映每个任务的子代理运行状态并以状态点/环与分段计数表达；任务项可带可选 `writeSet` 与 `dependsOn`（拒绝自依赖、悬空引用与循环依赖，`delegate_dev` 传 `todoId` 且省略 `writeSet` 时自动继承任务写集），每次响应附带只读 `parallelHint`（就绪任务、可并行批次、剩余槽位、伪依赖 `disjointDependsOn` 与缺写集就绪项 `unscopedReadyIds`）；单派 `dev` 调用 `wait_agent` 且仍有写集互斥的就绪任务与空槽时，会附带一条非阻断 `[easydev parallel]` 提醒（DSH 追加 `content` 文本块、`agy`/混合写 `enrichedPayload.parallelNotice`）并记入 `wait_cycle.missedParallelReadyCount`；白名单角色（`scout`/`research`/`design`/`dev`）分片正常结算且终态落库的那一刻即自动把该项写为 `done`（Dock 随之显示「已完成」；`wait_agent` 收尾仍幂等兜底），`review` 仍停在待验收等主代理综合验收，待决策、失败分片、并行未全部完成与写集越界项也仍由主代理处置后再标 `done`；**任务项粒度按「1 item = 1 settleable unit」**（同一分片多个子问题合为一项，并行 dev 分片可共享同一 `todoId`），存在未终态项时 `delegate_dev` 与 `delegate_review(stage:"dev")` 必须传入清单内既有 `todoId`（缺失 `TODO_ID_REQUIRED`、未知 `TODO_ITEM_NOT_FOUND`），且 `delegate_review(stage:"dev")` 的项必须已声明 `dependsOn`（否则 `REVIEW_DEPENDS_ON_REQUIRED`）；`wait_agent` 收尾的同步提醒新增「进行中无分片：<ids>」分桶，对 `in_progress` 且从未绑定任何分片的孤立项即时提示补派或关闭；若模型在一轮结束时仍留有「待验收」或未核销 `writeSet` 越界项未关闭，宿主回合结束闸门（`agent/turn-stopping`）会自动注入一条提醒并让本轮续走一步（每会话每轮最多 1 次），模型据此补 `easydev_todo(op:"update")` 关闭或核销处理；空列表也会持续轮询以便新清单自动出现。
- **Agy 智能体**（侧边栏）：面板可见时每 5 秒刷新状态、生效模型、轮次与拒绝计数（页面隐藏时暂停，切回立即刷新），新起的 `agy` 子智能体即使从空列表也能自动出现，支持一键取消。角标「待决策 n」由宿主 `agy/list` 按与任务 Dock / G1 门禁同一未裁决口径派生（`pendingDecisionCount`）：最新 `completed` 轮带 `blockedQuestions` 且未留痕裁决时显示，留痕裁决或后续轮次续聊收敛后角标消失；展开明细保留历史问题并标注已处理与裁决来源/收敛轮次。

## 模型路由配置示例

设置页用规则文本配置路由（每行一条，空行与 `#` 忽略；`1–7` 为周一到周日，末尾至少留一行 `* *` 兜底）：

```text
<星期> <时间段> <provider>/<模型> [推理深度] [超时秒(仅agy)]
1-5 09:00-12:00 magpie/opencode-go/deepseek-v4.1-flash-eco-1214 high
* * agy/gemini-helium-high 900
```

### 省钱推荐：全天候自动走最便宜通道

工作日 `09:00–12:00`、`14:00–18:00` 是 DeepSeek 系高峰，优先固定价网关；其余时段与周末切低谷价供应商；末尾官方账号 `* *` 兜底：

```text
1-5 09:00-12:00,14:00-18:00 magpie/opendesign/deepseek-v4.1-flash-1214
1-5 12:00-14:00,18:00-09:00 magpie/opencode-go/deepseek-v4.1-flash
6-7 * magpie/opencode-go/deepseek-v4.1-flash
* * deepseek-account/deepseek-flash
```

> 换其他供应商沿用同结构：固定价占工作日高峰、低谷优惠占其余时段与周末、`* *` 兜底放最后；实际费率以各供应商当期公告为准。

### 内置低谷优惠预置表（北京时间）

设置卡点「+ 添加条目」时自动带入以下预置时段（可随时修改）：

| 供应商 | 低谷时段 |
| --- | --- |
| DeepSeek 官方 API、OpenCode（DeepSeek 系）、阶跃 StepFun、腾讯云 TokenHub | 工作日 09:00–12:00、14:00–18:00 之外 + 周末全天 |
| 智谱 GLM Coding Plan | 工作日 14:00–18:00 之外 + 周末全天 |
| 硅基流动（国内站） | 02:00–08:00 |
| MiniMax（M / Token Plan） | 23:00–09:00 |
| 百度千帆 Token Plan、阿里云百炼 | 22:00–08:00 |
| 讯飞星辰 | 工作日 22:00–08:00 + 周末全天 |
| Ollama Cloud | 工作日 20:00–次日 02:00 之外 + 周末全天 |

无分时优惠的供应商（OpenDesign、OpenCode 非 DeepSeek 模型、Ollama 本地、OpenRouter）默认生成 `* *`。

## 本地开发与验证

架构设计与接口契约见 [SpecDesign.md](./SpecDesign.md)。

```sh
npm install && npm run build:client   # 构建 client/bundle.js；npm run check:client 校验同步
npm test && npm run test:py           # Node 与 Python 回归测试
npm --prefix tests/browser install    # 安装浏览器回归测试依赖（首次）
npm run test:browser                  # 浏览器回归测试（驱动本机 Chrome）；debug:browser 有头调试
npm run compose-rules                 # 由 rules/base.md + profile 重新合成 rules/AGENTS.md
npm run sync:check                    # 规则同步预览（sync / sync:rollback 应用或回滚）
npm run audit:report -- --all-rotations --since 7d  # 聚合审计遥测报告（支持 --json）
npm run smoke                         # 隔离 SDK 实机冒烟测试
```

## 推荐搭配

### 1. Magpie（统一管理多供应商与订阅池）

- **Magpie**（[`yetone/magpie`](https://github.com/yetone/magpie)）：本地多供应商网关，把已付费订阅（Claude、ChatGPT、Copilot、Gemini、GLM Coding Plan、Kimi Code 等）与各家 API Key 汇入同一本地池，原生支持 **DeepSeek Harness**，可选本地隐私脱敏（与 EasyDev 防写回护栏互补）。
- **3 步接入**：
  1. **安装**：从 [usemagpie.ai](https://usemagpie.ai) 下载，或终端运行：
     ```sh
     curl -fsSL https://usemagpie.ai/install.sh | sh
     ```
  2. **添加供应商**：**Providers → Add provider** 选预设并粘贴 API Key（或 `magpie provider add deepseek sk-...`）。
  3. **接入 DSH**：**Agents** 页选 **DeepSeek Harness**，勾选已添加供应商的模型（如 `deepseek/deepseek-v4-pro`），新建会话即生效；DSH 随即出现 `magpie` 供应商，在 EasyDev 角色配置或 `auto` 路由里直接选用（如 `magpie/opencode-go/deepseek-v4.1-flash`）。

### 2. EasyDSH（远程访问 DSH）

- **EasyDSH**（[`chenpey/easysuite/easydsh`](https://github.com/chenpey/easysuite/tree/main/easydsh)，包名 `easydsh`）：把本机 DSH Web UI 经 Cloudflare Tunnel + Access 发布到固定 HTTPS 域名，手机、平板或其他电脑登录浏览器即可进入自己的 DSH，**无需开放入站端口**；共享隧道随 DSH Desktop 启动自动同步端口。搭配 EasyDev，离开电脑也能接着当前会话、看输入框上方任务 Dock 与侧边栏 `agy` 进度。
- 两者均为独立插件、**互不依赖**（可分别安装、更新与卸载），许可同为 MIT + No Capture License (MITNC-1.1)；EasyDSH 另需 Cloudflare API Token 与本机 `cloudflared`，凭据保存在 DSH Credentials。

```sh
# 安装 EasyDSH（与 EasyDev 并存；请用完整仓库路径，避免与同名项目混淆）
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"

# 更新 / 卸载（卸载默认 --check 预览，加 --apply 才执行）
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

> Cloudflare 主机名、Access 策略等步骤见 EasyDSH 的 [README](https://github.com/chenpey/easysuite/blob/main/easydsh/README.md)。

## 开源协议

本项目采用 **MIT + No Capture License (MITNC-1.1)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），Source-Available（非 OSI 开源），详见 [LICENSE](./LICENSE)。
