# `agy` provider（ACP 适配器与角色工具契约）

目录：[配置与模型](#配置与模型) · [权限与执行边界](#权限与执行边界) · [等待、取消与追问](#等待取消与追问) · [16 KiB 预算与溢出落盘](#16-kib-预算与溢出落盘) · [产物映射与审查对接](#产物映射与审查对接)

角色配置 `provider: "agy"` 时走 Host 内嵌 `agy acp` 适配器（ACP v1），**必须**经语义角色工具调用（[roles.md](roles.md)），严禁主/子代理通过 `bash` 直接启动 `agy` CLI 或 `agy acp`。7 个配置档均支持 `provider: "agy"`（含 `dev`）；默认全部 `inherit`，需要独立模型时按角色改配。Host 内部实现细节见 `SpecDesign.md` §3.3。

## 配置与模型

- 形状：`{ provider: 'agy', model, reasoningEffort: 'inherit', totalTimeoutSec }`。
  - `model`：`''`（agy 默认模型）或 `agy models` 的安全复合 slug，**不能**写 `'inherit'`；
  - `reasoningEffort`：固定 `'inherit'`（档位由模型 slug 决定）；
  - `totalTimeoutSec`：`30..7200` 整数（默认 `1200`）。
- 实际生效模型与档位通过回执与终态的 `effectModel` / `effectThoughtLevel` 返回，与请求不完全匹配时写入 `warnings`。
- 返回 `AGY_NOT_AUTHENTICATED` 时，请用户先在终端运行 `agy` 或 `agy acp --login` 登录。

## 权限与执行边界

- **权限策略**：Host 强制钉死 ACP `mode: 'default'`，由 `session/request_permission` 回调裁决：
  - 只读角色：拒绝 `edit`/`delete`/`move`；`execute` 始终仅放行 `plugin/guard/readonly-shell.js` 可证明只读（含 `rg --files`、常用 `git` 只读查看参数及尾部字面 `2>/dev/null`）且通过 `commandCheck` 的命令（macOS 下另叠加 `sandbox-exec` OS 只读沙箱作为写操作纵深防御）；
  - `dev`（`workspace-write`）：编辑须落在 `cwd` 内（`/tmp` 等 `cwd` 之外路径一律拒绝）且（给定时）命中 `writeSet`（硬拦截精确文件与目录子树，含声明目录下的新建文件），命令经 `commandCheck` 审核；`writeSet` 对 shell 写入仍为软约束；
  - `read`/`search` 允许工作区及内置技能只读目录（`PACKAGE_ROOT/skills/`），其余工作区外路径、`fetch`、`BypassSandbox` 与未知工具一律拒绝。
  - **材料落盘边界**：交给 `agy` 只读角色（`design`/`review`/`review*`/`scout`/`research`）的材料必须落在工作区内（如 `scratch/<task-id>/`，交付前清理或 `.gitignore` 忽略）；`read`/`search` 白名单 = `cwd` 内 + 内置只读技能目录（`PACKAGE_ROOT/skills/`）+ 本次审查由宿主放行的 spill diff 补丁（`extraReadRoots`，唯一无需主代理搬入工作区的例外）；工作区外路径（`/tmp`、`$TMPDIR` 其它目录等）会被 `read` 权限拒绝（`path_outside_workspace`）并**立即终止本轮且不可续聊**（空文本结算为 `AGY_TOOL_DENIED`，`isHandleResumable` 为 false，只能新起分片）。
- **简报与降级**：派发 `review`/`design` 时在 brief 直接附变更文件列表与 `git diff --stat`（或精简 diff），减少只读角色用 shell 探路。`agy` CLI 不可用时按 [能力降级](workspace.md#能力降级与审查包) 处置或改配 DSH provider / `'inherit'`。**涉密或禁外发仓禁配 `agy`**。
- **规格与并发**：`delegate_dev` / `delegate_review` 可传 `specRef`（`delegate_dev` 另支持 `writeSet`），Host 在 brief 头部注入约束；`agy` 角色在派发边界前置校验 `specRef` 须位于当前工作区内（工作区外路径直接返回 `INVALID_ARGS`，避免运行中途 `AGY_TOOL_DENIED`）。`agy` 与 DSH 子代理共享 `workflow.maxActiveShards` 在途硬上限，退避遵 [parallel.md](parallel.md#并行执行)。

## 等待、取消与追问

- **统一控制面（收取与取消）**：派发立即返回 `{ runId, agentId, name?, provider: 'agy', model, effectModel, effectThoughtLevel, timeoutSec, ... }`，与 DSH 子代理共用 `wait_agent(timeout_ms?)` 收取终态、共用 `interrupt_agent(agent)` 幂等取消、共用 `list_agents()` 查看在途与最近终态列表（`agent` 可传 `runId` 或派发时的 `name`）。有在途 `agy` 运行且省略 `timeout_ms` 时，Host 默认等待 `180000` ms（180s，终态到达立即返回）；等待耗时的 `design`/`review` 任务时可显式传 `timeout_ms: 180000` 或 `300000`，避免 30s 短超时反复轮询浪费主会话上下文与缓存。注意宿主要求输出 `value` 严格符合各工具 schema（`wait_agent` 仅 `{ timedOut }`、`send_message` 仅 `{ messageId }`、`interrupt_agent` 仅 `{ accepted }`），`agy` 载荷在返回的 JSON 文本 content 中：`wait_agent` 的 `agyResults` / `runningAgy` / `pendingAgyResults`、`send_message` 的 `runId` / `round` / `continuedFrom`、`interrupt_agent` 的 `canceled` / `status` / `idempotent`；`list_agents` 的 `agy` 行 `status` 是宿主枚举（运行中 `running`，其余 `inactive`），真实 agy 状态见 `description` 里的 `agyStatus=<status>`。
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
- **后置提醒**：`design` 终态仅在 `status === 'completed'` 时附 `nextRequiredStep: 'delegate_review(stage:"design")'`；`dev` 终态无条件附 `nextRequiredStep: 'delegate_review(stage:"dev")'`。

## 产物映射与审查对接

- **`design` 落盘**：按 [设计产物](design.md#设计产物) 从 `structured.value` 落 `design.md`（首行 `版本: vN｜冻结时间: <时间>`）：先核必填字段齐全且 `open_questions` 已裁决清零，顶部落《冻结施工规格》（`title`、`summary`、`recommendation`、`non_goals`、`validation_boundary`、`change_manifest`、`design`、`test_plan`、`decisions`、`risks`、`references`），`alternatives` 沉入文末 `## 附录：已排除备选方案（施工忽略，严禁实现）`；缺必填节不代写。
- **`review` 映射**：审查模板运行时通过 `{{REVIEW_BAR}}` 注入 [审查标准](review-bar.md) 原文，主代理只落盘不改写：
  - `verdict` → 结论（`verdict: "approve"` 且 `summary` 以 `[条件放行]` 起头时按确定性局部 `P2` 条件放行原地修验直交，免开二审）；
  - `findings` → `confidence: "high"` 确定发现（附 `reachability`/`e2eImpact`；P3 默认静默，仅 `specScope: "out-of-spec"` 或 brief 显式要求时保留；精简模式按 `category: "simplification"` 末行汇总 `精简：约可净减 N 行`）；
  - `unknowns` → 潜在 P0/P1 待验证风险（≤2 条）；`coverage` → 覆盖账；
  - 带 `specRef` 且 `out-of-spec` 发现 `N > 0` 时终态附 `outOfSpecCount` 与 `outOfSpecNotice`。
- **终审新实例 vs 续审复用**：`full` 修复后终审必须新起 **1 次** `delegate_review(stage: "dev", specRef)`（见 [review.md](review.md#单次合并终审与条件放行)）；同审查者增量续审（设计 `d≥2` 增量复审与触顶后授权补轮确认、`full` 原审中间复审〔含交原审核证的争议项，需独立复核者除外〕、`normal` 非条件放行局部 P2 定向复审）默认对上轮 `runId`（或 `name`）调 `send_message(agent, message)`（免重发冷启动模板，仍按规程计 `d`/`r` 预算或审次；续轮 message 仍须附本轮修订/修复 diff、上轮必关项及对应复审范围与 `r≥2` 防漂移口径；遇 `AGY_RUN_NOT_FOUND`/`AGY_SESSION_NOT_FOUND`/`AGY_CONTINUE_UNAVAILABLE` 按对应 `stage` 回退新派发 `delegate_review`，代码复审传 `stage: "dev"`、设计复审传 `stage: "design"`，`normal` 首审未指定 `stage` 则沿用首审口径）。
