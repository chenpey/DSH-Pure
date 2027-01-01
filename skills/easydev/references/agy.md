# `agy` provider（ACP 适配器与角色工具契约）

目录：[配置与模型](#配置与模型) · [权限与执行边界](#权限与执行边界) · [等待、取消与追问](#等待取消与追问) · [16 KiB 预算与溢出落盘](#16-kib-预算与溢出落盘) · [产物映射与审查对接](#产物映射与审查对接)

角色配置 `provider: "agy"` 时走 Host 内嵌 `agy acp` 适配器（ACP v1），**必须**经语义角色工具调用（[roles.md](roles.md)），严禁主/子代理通过 `bash` 直接启动 `agy` CLI 或 `agy acp`。7 个配置档均支持 `provider: "agy"`（含 `dev`）；默认全部 `inherit`，需要独立模型时按角色改配。Host 内部实现细节见 `SpecDesign.md` §3.3。

## 配置与模型

- 角色配置形状、取值范围与默认值见 [environment.md](environment.md#模型与运行配置)（`provider: "agy"` 的 `model`、`reasoningEffort`、`totalTimeoutSec`）。
- 实际生效模型与档位通过回执与终态的 `effectModel` / `effectThoughtLevel` 返回，与请求不完全匹配时写入 `warnings`。
- 返回 `AGY_NOT_AUTHENTICATED` 时，请用户先在终端运行 `agy` 或 `agy acp --login` 登录。

## 权限与执行边界

- **权限策略**：Host 强制钉死 ACP `mode: 'default'`，由 `session/request_permission` 回调裁决：
  - 只读角色：拒绝 `edit`/`delete`/`move`；`execute` 始终仅放行 `plugin/guard/readonly-shell.js` 可证明只读（含 `rg --files`、常用 `git` 只读查看参数及尾部字面 `2>/dev/null`）且通过 `commandCheck` 的命令（macOS 下另叠加 `sandbox-exec` OS 只读沙箱作为写操作纵深防御）；
  - `dev`（`workspace-write`）：编辑须落在 `cwd` 内（`/tmp` 等 `cwd` 之外路径一律拒绝）且（给定时）命中 `writeSet`（硬拦截精确文件与目录子树，含声明目录下的新建文件；写集契约见 [roles.md#开发角色](roles.md#开发角色)），命令经 `commandCheck` 审核；`execute` 命令写入不在权限回调内逐路径拦截，由 G3 在结算时以加固只读 git 事后硬核对 `writeSet` 越界（见下方「写集越界事后核对」）；
  - `read`/`search` 允许工作区及内置技能只读目录（`PACKAGE_ROOT/skills/`，经 realpath 归一化以兼容符号链接安装路径）；`search` 无目标路径时直接放行（工作区/联网搜索），带路径仍走工作区 containment 校验；`read` 缺目标路径一律拒绝；`extraReadRoots`（仅宿主放行的 spill diff 补丁）按真实路径校验。
  - `execute` 先要求非空 `CommandLine`，**`IsDaemon` 真值一律拒绝（`daemon_denied`，不触发自动纠偏）**，再经只读白名单与 `commandCheck` 审核；`BypassSandbox` 等 bypass 键拒绝；`fetch` 按角色 `canFetch`（白名单含 `web_fetch` 的角色即 `design` 与 `research` 放行，其余 `fetch_denied`）；`switch_mode` 与未知/`other` 工具类型归 `unknown_kind` 拒绝。
  - **`search_web` 残余风险（agy 1.6.7）**：`agy` 内置 `search_web` 不请求 ACP 权限、客户端不可硬阻断，只能靠提示/规则禁用私有信息与 `toolKindCounts.search` 事件审计；`agy` 1.6.7 无 `read_image`、无网页正文抓取（`fetch` 工具不可用），视觉审阅与正文抓取走 DSH 子代理；涉密或禁外发仓禁配 `agy`。无 Path 的 `search` 全角色放行在当前 agy 1.6.7 近乎不可达（无文件系统 search 工具、`search_web` 不发 `session/request_permission`），属前向兼容；**若未来 agy 版本出现「发 `session/request_permission` 且省略 `Path`」的文件系统搜索工具，需复核并收窄该放行**（潜在跨 cwd 读取风险）。
  - **agentic/调度工具残余风险（agy 1.6.7 三轮 ACP 探针实测）**：`update_steps`/`manage_task`/`schedule`/`ask_question`/`invoke_subagent`/`swarm`/`manage_subagents`/`send_message`/`read_board` 上报 `kind: "other"` 且**不发送 `session/request_permission`**，权限层无法拦截（`schedule` 还会打断后续 prompt 并使会话失效）；`run_workflow` **会发** `session/request_permission`（`kind: "other"`），被主机 `unknown_kind` 拒绝即被拦（走权限通道，非无权限通道）；`invoke_subagent`/`swarm` 派生的子代理/worker 自身工具调用仍走同一权限请求（worker 的 `run_command` `ls -la` 走 `kind: "execute"` 被拒即失败，`swarm` 之后可观察到 `read_board`）。`define_subagent` 仍未验证（模型未调用）。缓解：只读角色经 `READONLY_ACCESS_RULE` 禁用 orchestration/subagent 工具、`toolKindCounts.other` 计入 `audit-events.jsonl` 供审计；`agy` dev 提示已含该禁令（`composeAgyPrompt` 注入），结算 `warnings` 在 `toolKindCounts.other > 0` 时主动告警。真实 Host 派发下只读 `run_command` 成功路径已实测（`wc -c package.json`/`git log -n 1 --oneline` 放行成功，`deniedPermissionCount=0`）。
  - **材料落盘边界**：交给 `agy` 只读角色（`design`/`review`/`review*`/`scout`/`research`）的材料必须落在工作区内（如 `scratch/<task-id>/`，交付前清理或 `.gitignore` 忽略）；`read`/`search` 白名单 = `cwd` 内 + 内置只读技能目录（`PACKAGE_ROOT/skills/`）+ 本次审查由宿主放行的 spill diff 补丁（`extraReadRoots`，唯一无需主代理搬入工作区的例外）；工作区外路径（`/tmp`、`$TMPDIR` 其它目录等）会被 `read` 权限拒绝（`path_outside_workspace`）并**立即终止本轮且不可续聊**（空文本结算为 `AGY_TOOL_DENIED`，`isHandleResumable` 为 false，只能新起分片）。
- **只读 Shell 提示层纪律（T3）**：`READONLY_ACCESS_RULE` 注入 `agy` 只读角色（`scout` / `research` 经模板前置，其余角色随审查模板），列高频被拒形态（`sed`/`awk`/`node`/`python`/`find`/`rg -a`/`--count-matches`/`git --text`/`--no-index`/`git log -1`〔改 `git log -n 1`〕/`||`/`echo $?`/`$`/未引号 glob/引号内 `-` 开头值）与替代写法（看片段用 `read_file` + offset/limit 代 `sed -n`、字节数用单命令 `wc -c <file>`、避免触发沙箱失败导致的必拒 `BypassSandbox` 重试）；`plugin/guard/readonly-shell.js` 硬白名单零放宽。
- **简报与降级**：审查材料以 Host 自动捕获为主，自动脱敏 diff 快照的捕获范围、落盘与降级标记统一见 [roles.md](roles.md) 的「自动脱敏 diff 快照」条。派发 `design` 或补交材料时在 brief 附变更文件列表与 `git diff --stat`（或精简 diff），减少只读角色用 shell 探路；不传 `specRef`（含用户裁决开闸）时的规格工作区内可读要求见 [design.md#收敛与施工闸](design.md#收敛与施工闸)。`agy` CLI 不可用时按 [能力降级](workspace.md#能力降级与审查包) 处置或改配 DSH provider / `'inherit'`。**涉密或禁外发仓禁配 `agy`**。
- **规格与并发**：`delegate_dev` / `delegate_review` 可传 `specRef`（`delegate_dev` 另支持 `writeSet`），Host 在 brief 头部注入约束；`agy` 角色在派发边界前置校验 `specRef` 须位于当前工作区内（工作区外路径直接返回 `INVALID_ARGS`，避免运行中途 `AGY_TOOL_DENIED`）；设计审、续审与后续 `dev`/代码审须共用同一工作区内路径（G4 过审记录按会话 + 路径键存取，跨路径副本不命中）。`specRef` 作用域、G4 四失败码与两路径设计审记录值/过审状态机统一见 [design.md#收敛与施工闸](design.md#收敛与施工闸)；`agy` 路径的结构化过审判据为 `status: "completed"`、`structured.ok === true`、`structured.shape?.ok === true`、`structured.value.verdict === "approve"`、`blockedQuestions` 为空且 `summary` 不以 `[条件放行]` 起头（`verdict: "approve"` 但 `summary` 以该前缀起头的载荷 fail-closed 判 `conditional_pass`）。`agy` 与 DSH 子代理共享 `workflow.maxActiveShards` 在途硬上限，退避遵 [parallel.md](parallel.md#并行执行)。
- **写集越界事后核对（G3）**：`dev`（`writeSet` 非空）结算时 Host 在 `settle()` 终态发布前以加固只读 git 比对本轮发起的净变更，越出 `writeSet` 即写入 `writeSetViolation` 并从终态移除 `nextRequiredStep`；核对口径、敏感路径脱敏、不误报范围与阻断/核销解锁流程统一见 [roles.md#开发角色](roles.md#开发角色)。

## 等待、取消与追问

- **收取与取消**：派发立即返回 `{ runId, agentId, name?, provider: 'agy', model, effectModel, effectThoughtLevel, timeoutSec, ... }`；通用控制面与结构化 `value` 约束见 [environment.md#分派与监督](environment.md#分派与监督)。有在途 `agy` 运行且省略 `timeout_ms` 时，Host 默认等待 `180000` ms（180s，终态到达立即返回）；等待耗时的 `design`/`review` 任务时可显式传 `timeout_ms: 180000` 或 `300000`，避免 30s 短超时反复轮询浪费主会话上下文与缓存。`agy` 载荷在返回的 JSON 文本 content 中：`wait_agent` 的 `agyResults` / `runningAgy` / `pendingAgyResults`、`send_message` 的 `runId` / `round` / `continuedFrom`、`interrupt_agent` 的 `canceled` / `status` / `idempotent`；`list_agents` 的 `agy` 行 `status` 是宿主枚举（运行中 `running`，其余 `inactive`），真实 agy 状态见 `description` 里的 `agyStatus=<status>`。
- **同会话追问**：对**已终态**的 `agy` 运行调 `send_message(agent, message)` 在同一 agy 会话发起下一轮，返回**新的** `runId`（同时作为 `messageId`）再用 `wait_agent` 收取；继承源运行的 `role`/`mode`/`cwd`/权限范围，模型与超时取当前配置（`provider: "auto"` 按当前时段优先匹配同模型 agy 候选）。同一会话同时仅允许一个在途追问。
- **常见状态与错误码**：
  - `timedOut: true`（`wait_agent`）：本轮等待窗口内尚无新终态，可继续 `wait_agent` 或用 `list_agents` 检查状态；
  - `AGY_RUN_NOT_TERMINAL`：源运行或同会话追问仍在途，先 `wait_agent` 到终态；
  - `AGY_RUN_NOT_FOUND` / `AGY_SESSION_NOT_FOUND` / `AGY_CONTINUE_UNAVAILABLE`：句柄已回收、进程重启、会话失效或角色当前已非 `agy`，改为重新派发对应角色工具；
  - `AGY_OWNERSHIP_DENIED`：`parentSessionId` 归属不符。

## 16 KiB 预算与溢出落盘

- 终态含 `status`（`completed`/`failed`/`canceled`/`timed_out`）、`text`、`warnings` 与容错提取的 `structured: { ok, value?, error? }`（`ok` 仅代表 JSON 解析成功）。
- **两级截断与落盘**：终态超 **16 KiB** 时标 `truncated: true`：① 若 `structured.ok === true`，先置空重复的 `text` 完整保留 `structured.value`；② 仍超预算或非结构化时省略 `structured`、截断 `text` 并将完整内容落盘返回 `overflowPath` 与 `overflowBytes`——**主代理必须用内置 `read` 分段读取 `overflowPath` 拿完整输出，严禁凭截断前缀拼凑规格**。
- **空输出与自动恢复**：`completed` 但 `text` 为空时改判 `status: 'failed'`（`AGY_TOOL_DENIED` 或 `AGY_EMPTY_OUTPUT`，附 `lastDenied` 与 `warnings`）。首轮因只读 shell 白名单摩擦触发 `AGY_TOOL_DENIED` 且未超时时，Host 自动在同会话发起最多 2 次纠偏续轮（恢复成功标 `autoRecovered: true`；越界/写操作/`BypassSandbox`/高危命令不重试）。
- **后置提醒**：`design` 终态仅在 `status === 'completed'` 时附 `nextRequiredStep: 'delegate_review(stage:"design")'`；`dev` 终态附 `nextRequiredStep: 'delegate_review(stage:"dev")'`（G3 检出 `writeSet` 越界时移除，见 [权限与执行边界](#权限与执行边界)）。

## 产物映射与审查对接

- **`design` 落盘（支持 `outputPath` 直写）**：派发 `delegate_design` 时可传工作区内 `outputPath`（如 `scratch/<task-id>/design.md`），宿主在结算前钩子将通过 `write-guard.js` 校验的 `structured.value` 按统一模板原子落盘（首行自动写入 `版本: vN｜冻结时间: <ISO>`）：`agy` 路径在 `wait_agent` 的 `agyResults[]` 顶置 `outputPath` 并将 `structured.value` 替换为精简摘要 `{ outputPath, bytes, sections, openQuestions, blockedQuestions, truncatedFields }`（免去大段正文回传撑爆上下文，保留 `blockedQuestions`）；DSH 路径通过 `[easydev_design_output]` 提示送达；未传 `outputPath` 时按 [设计产物](design.md#设计产物) 由主代理从 `structured.value` 落 `design.md`（首行 `版本: vN｜冻结时间: <时间>`）：先核必填字段齐全且 `open_questions` 已裁决清零，顶部落《冻结施工规格》（`title`、`summary`、`recommendation`、`non_goals`、`validation_boundary`、`change_manifest`、`design`、`test_plan`、`decisions`、`risks`、`open_questions`、`references`；存在未裁决 `blockedQuestions` 时另渲染 `### 待决策问题（blockedQuestions）`），`alternatives` 沉入文末 `## 附录：已排除备选方案（施工忽略，严禁实现）`；缺必填节不代写。
- **`review` 映射**：审查模板运行时通过 `{{REVIEW_BAR}}` 注入 [审查标准](review-bar.md) 原文，主代理只落盘不改写：
  - `verdict` → 结论：`verdict: "approve"` 覆盖纯 P3（高价值建议、`out-of-spec`、设计阶段反膨胀 `simplification` 与显式精简，无 `[条件放行]`）与设计审非核心施工期核销 `P2`（不阻断、无 `[条件放行]`）；代码审确定性局部 `P2` 免再审直交带 `[条件放行]`；设计审条件放行补丁为**阻断态**——本轮 `verdict: "revise"` 且 `summary` 以 `[条件放行]` 起头并列精确补丁锚点（DSH 末行 `reject`），写回后对原审 `send_message` 1 次快速续审零偏离（计 1 轮 `d`，`d` 不足走 `d/2` 触顶裁决）才给不带该前缀的 `approve`，续审轮 `summary` 不要以 `[条件放行]` 起头（否则 fail-closed 判 `conditional_pass`）；口径以 [review-bar.md#3-定级](review-bar.md#3-定级) 与 [design.md#设计审查与建议通道](design.md#设计审查与建议通道) 为准。设计审（`stage: "design"` 带 `specRef`）的 G4 过审联动与记录值见上方「规格与并发」；升版或条件放行补丁后对原审 `send_message` 续审，Host 在新轮按当前磁盘重算 `sha256` 刷新指纹（`extra` 透传），通过即放行；
  - `findings` → 按 [review-bar.md#2-阻断门槛](review-bar.md#2-阻断门槛) 的首轮 P3 建议通道保留合法 P3（含 `out-of-spec`、显式精简/建议与设计阶段反膨胀例外，各自适用范围以该条为准；精简模式按 `category: "simplification"` 末行汇总 `精简：约可净减 N 行`）；`P0–P2` 附 `reachability`/`e2eImpact`；
  - `unknowns` → 潜在 P0/P1 待验证风险（≤2 条）；`coverage` → 覆盖账；
  - 带 `specRef` 且 `out-of-spec` 发现 `N > 0` 时终态附 `outOfSpecCount` 与 `outOfSpecNotice`。
- **终审新实例 vs 续审复用**：`full` 修复后终审必须新起 **1 次** `delegate_review(stage: "dev", specRef)`（见 [review.md](review.md#单次合并终审与条件放行)）；同审查者增量续审（设计 `d≥2` 增量复审与触顶后授权补轮确认、`full` 原审中间复审〔含交原审核证的争议项，需独立复核者除外〕、`normal` 非条件放行局部 P2 定向复审）默认对上轮 `runId`（或 `name`）调 `send_message(agent, message)`（免重发冷启动模板，仍按规程计 `d`/`r` 预算或审次；续轮 message 仍须附本轮修订/修复 diff、上轮必关项及对应复审范围与 `r≥2` 防漂移口径；遇 `AGY_RUN_NOT_FOUND`/`AGY_SESSION_NOT_FOUND`/`AGY_CONTINUE_UNAVAILABLE` 按对应 `stage` 回退新派发 `delegate_review`，代码复审传 `stage: "dev"`、设计复审传 `stage: "design"`，`normal` 首审未指定 `stage` 则沿用首审口径）；续聊消息固定模板与续聊优先矩阵见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)（唯一来源）。
- **agy settlement 遥测字段（T4）**：`agy` 结算写入 `audit-events.jsonl` 的 `settlement` 事件在 DSH 同名键之外按需附带可选字段——`deniedPermissionCount`（非负整数）、`tokens`（`input`/`output`/`cachedRead`/`cachedWrite`/`thought`/`total` 6 键，来自 `prompt()` 返回 `usage`，普通轮与自动纠偏续轮逐键累加，`usage` 缺失优雅省略、不造零）、`toolKindCounts`（按 10 个 ToolKind `read`/`edit`/`delete`/`move`/`search`/`execute`/`think`/`fetch`/`switch_mode`/`other` 汇总本轮 `toolCalls`，缺失/未知归 `other`，仅留 `>0` 键，跨纠偏轮折叠）；空值省略，DSH 结算键集合不受影响；`tokens` / `toolKindCounts` / `deniedPermissionCount` 的实际载体是 `wait_agent` 终态载荷（`agyResults[]`）、持久化运行记录与侧边栏 `agy/list`（`listRuns`），并经 `onRunSettled` 落 `audit-events.jsonl`；`list_agents` 行只含 `name`/`status`/`description`（不含这三个字段）。
