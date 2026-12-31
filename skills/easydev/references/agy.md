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
  - `read`/`search` 允许工作区及内置技能只读目录（`PACKAGE_ROOT/skills/`）；`fetch` 仅对 `research` 角色放行，其余角色连同工作区外路径、`BypassSandbox` 与未知工具一律拒绝。
  - **材料落盘边界**：交给 `agy` 只读角色（`design`/`review`/`review*`/`scout`/`research`）的材料必须落在工作区内（如 `scratch/<task-id>/`，交付前清理或 `.gitignore` 忽略）；`read`/`search` 白名单 = `cwd` 内 + 内置只读技能目录（`PACKAGE_ROOT/skills/`）+ 本次审查由宿主放行的 spill diff 补丁（`extraReadRoots`，唯一无需主代理搬入工作区的例外）；工作区外路径（`/tmp`、`$TMPDIR` 其它目录等）会被 `read` 权限拒绝（`path_outside_workspace`）并**立即终止本轮且不可续聊**（空文本结算为 `AGY_TOOL_DENIED`，`isHandleResumable` 为 false，只能新起分片）。
- **简报与降级**：审查材料以 Host 自动捕获为主：非设计审（以及显式传 `baseRef` 的设计审）由 Host 自动捕获脱敏 diff 快照并注入 brief：≤16KiB 内联，超限落盘临时 patch（`agy` 经 `extraReadRoots` 放行），>512KiB 或 git maxBuffer 溢出标 `truncated`，git 步骤失败标 `degraded`；仅当快照缺失/`degraded`/`truncated` 或需补充材料时主代理才手工落盘并在 brief 传工作区内路径；设计审未显式传 `baseRef` 时不自动捕获。派发 `design` 或补交材料时在 brief 附变更文件列表与 `git diff --stat`（或精简 diff），减少只读角色用 shell 探路；不传 `specRef`（含用户裁决开闸）时的规格工作区内可读要求见 [design.md#收敛与施工闸](design.md#收敛与施工闸)。`agy` CLI 不可用时按 [能力降级](workspace.md#能力降级与审查包) 处置或改配 DSH provider / `'inherit'`。**涉密或禁外发仓禁配 `agy`**。
- **规格与并发**：`delegate_dev` / `delegate_review` 可传 `specRef`（`delegate_dev` 另支持 `writeSet`），Host 在 brief 头部注入约束；`agy` 角色在派发边界前置校验 `specRef` 须位于当前工作区内（工作区外路径直接返回 `INVALID_ARGS`，避免运行中途 `AGY_TOOL_DENIED`）；设计审、续审与后续 `dev`/代码审须共用同一工作区内路径（G4 过审记录按会话 + 路径键存取，跨路径副本不命中，见 [design.md#收敛与施工闸](design.md#收敛与施工闸)）。`delegate_dev(specRef)` 另过 G4 指纹门禁：本会话设计审须已 `approved` 且磁盘 `sha256` 一致，否则返回 `SPEC_NOT_APPROVED` / `SPEC_MODIFIED_AFTER_REVIEW`（文件缺失/目录/超 2 MiB `SPEC_FILE_UNREADABLE`，敏感路径 `SENSITIVE_PATH`）；`delegate_review(stage: "design", specRef)` 的设计审记录值：审中文件被改/删 → `status: "rejected"` 且 `verdict: "modified_during_review"`（最高优先，可盖过 approve 标记）；否则仅 `status === "completed"` 才写记录（失败/取消/超时不写）；`completed` 且未通过 → `status: "rejected"`，`agy` 路径 `verdict` 存原 `structured.value.verdict` 字符串（如 `revise` / `block` / `insufficient_evidence`，或 `blockedQuestions` 非空时的 `approve`）或 `null`（残缺/未解析 JSON），DSH 路径 `verdict` 取 `reject` / `missing_verdict` / `invalid_verdict` / `duplicate_verdict`；仅 `status: "completed"`、`structured.ok === true`、`structured.shape?.ok === true`、`structured.value.verdict === "approve"` 且 `blockedQuestions` 为空才写 `approved` 指纹供 `delegate_dev(specRef)` 放行。`specRef` 传参作用域（`delegate_dev` 四分支与 `delegate_review` 规则）见 [design.md#收敛与施工闸](design.md#收敛与施工闸)。`agy` 与 DSH 子代理共享 `workflow.maxActiveShards` 在途硬上限，退避遵 [parallel.md](parallel.md#并行执行)。
- **写集越界事后核对（G3）**：`dev`（`writeSet` 非空）结算时 Host 在 `settle()` 终态发布前以加固只读 git 比对子代理发起的净变更，越出 `writeSet` 即向 `agy-` 记录写入 `writeSetViolation`（`{ detectedAt, paths, totalCount, sensitiveCount, truncated, headChanged? }`；敏感路径只计 `sensitiveCount`、脱敏失败 fail-closed 零路径泄露；非 git/命令失败 fail-open；既有未变脏文件与并发兄弟 dev 写集不误报），并从终态移除 `nextRequiredStep`。关联 `todoId` 且越界未核销时阻断标 `done`、同 `todoId` 的 `delegate_review(stage: "dev")` 与下游派发（`WRITESET_VIOLATION`）；无 `todoId` 仅持久化标记 + 提示，不硬锁 review。主代理核查 `git diff` 回滚/确认后，以 `easydev_todo(op: "update")` 的 `decision` 留痕核销解锁。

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

- **`design` 落盘**：按 [设计产物](design.md#设计产物) 从 `structured.value` 落 `design.md`（首行 `版本: vN｜冻结时间: <时间>`）：先核必填字段齐全且 `open_questions` 已裁决清零，顶部落《冻结施工规格》（`title`、`summary`、`recommendation`、`non_goals`、`validation_boundary`、`change_manifest`、`design`、`test_plan`、`decisions`、`risks`、`references`），`alternatives` 沉入文末 `## 附录：已排除备选方案（施工忽略，严禁实现）`；缺必填节不代写。
- **`review` 映射**：审查模板运行时通过 `{{REVIEW_BAR}}` 注入 [审查标准](review-bar.md) 原文，主代理只落盘不改写：
  - `verdict` → 结论：`verdict: "approve"` 覆盖纯 P3（首轮高价值建议、`out-of-spec`、设计阶段反膨胀 `simplification` 与显式精简，无 `[条件放行]`）与设计审非核心施工期核销 `P2`（不阻断、无 `[条件放行]`）；代码审确定性局部 `P2` 免再审直交与设计审条件放行补丁（写回后须对原审 `send_message` 快速续审刷新 G4 `sha256` 指纹并计 1 轮 `d`，`d` 不足走 `d/2` 触顶裁决）均带 `[条件放行]`；口径以 [review-bar.md#3-定级](review-bar.md#3-定级) 与 [design.md#设计审查与建议通道](design.md#设计审查与建议通道) 为准。设计审（`stage: "design"` 带 `specRef`）的 G4 过审联动与记录值见上方「规格与并发」；升版或条件放行补丁后对原审 `send_message` 续审，Host 在新轮按当前磁盘重算 `sha256` 刷新指纹（`extra` 透传），通过即放行；
  - `findings` → 按 [review-bar.md#3-定级](review-bar.md#3-定级) 的首轮 P3 建议通道保留首轮合法 P3（含 `specScope: "out-of-spec"`、显式精简/建议与设计阶段反膨胀例外；精简模式按 `category: "simplification"` 末行汇总 `精简：约可净减 N 行`）；`P0–P2` 附 `reachability`/`e2eImpact`；
  - `unknowns` → 潜在 P0/P1 待验证风险（≤2 条）；`coverage` → 覆盖账；
  - 带 `specRef` 且 `out-of-spec` 发现 `N > 0` 时终态附 `outOfSpecCount` 与 `outOfSpecNotice`。
- **终审新实例 vs 续审复用**：`full` 修复后终审必须新起 **1 次** `delegate_review(stage: "dev", specRef)`（见 [review.md](review.md#单次合并终审与条件放行)）；同审查者增量续审（设计 `d≥2` 增量复审与触顶后授权补轮确认、`full` 原审中间复审〔含交原审核证的争议项，需独立复核者除外〕、`normal` 非条件放行局部 P2 定向复审）默认对上轮 `runId`（或 `name`）调 `send_message(agent, message)`（免重发冷启动模板，仍按规程计 `d`/`r` 预算或审次；续轮 message 仍须附本轮修订/修复 diff、上轮必关项及对应复审范围与 `r≥2` 防漂移口径；遇 `AGY_RUN_NOT_FOUND`/`AGY_SESSION_NOT_FOUND`/`AGY_CONTINUE_UNAVAILABLE` 按对应 `stage` 回退新派发 `delegate_review`，代码复审传 `stage: "dev"`、设计复审传 `stage: "design"`，`normal` 首审未指定 `stage` 则沿用首审口径）。
