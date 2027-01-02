# `agy` provider（ACP 适配器与角色工具契约）

目录：[配置与模型](#配置与模型) · [权限与执行边界](#权限与执行边界) · [等待、取消与追问](#等待取消与追问) · [16 KiB 预算与溢出落盘](#16-kib-预算与溢出落盘) · [产物映射与审查对接](#产物映射与审查对接)

角色配置 `provider: "agy"` 时走 Host 内嵌 `agy acp` 适配器（ACP v1），**必须**经语义角色工具调用（[roles.md](roles.md)），严禁主/子代理通过 `bash` 直启 `agy` CLI 或 `agy acp`。7 个配置档均支持 `provider: "agy"`（默认全 `inherit`）；**涉密或禁外发仓禁配 `agy`**。Host 实现细节见 `SpecDesign.md` §4。

## 配置与模型

- 配置形状、取值与默认值见 [environment.md#模型与运行配置](environment.md#模型与运行配置)；实际生效模型/档位经 `effectModel`/`effectThoughtLevel` 返回，不完全匹配写 `warnings`。
- 返回 `AGY_NOT_AUTHENTICATED` 时，请用户先在终端运行 `agy` 或 `agy acp --login` 登录。

## 权限与执行边界

- **权限策略**：Host 钉死 ACP `mode: 'default'`，由 `session/request_permission` 裁决：
  - **只读角色**：拒 `edit`/`delete`/`move`；`execute` 仅放行 `plugin/guard/readonly-shell.js` 可证明只读白名单（含 `rg --files`、常用只读 `git`、尾部 `2>/dev/null`）且过 `commandCheck`（macOS 叠加 `sandbox-exec` OS 只读沙箱）。
  - **`dev`（`workspace-write`）**：编辑须在 `cwd` 内且命中 `writeSet`（精确文件与目录子树，契约见 [roles.md#开发角色](roles.md#开发角色)）；命令过 `commandCheck` 且 `git` 仅放行只读子命令；`execute` 越界由 G3 结算事后核对（见 [roles.md#开发角色](roles.md#开发角色)）。
  - **`read`/`search` 白名单与材料落盘边界**：仅放行 `cwd` 内 + 内置技能目录（`PACKAGE_ROOT/skills/`，realpath 归一）+ 宿主放行的 spill diff 补丁（`extraReadRoots`）；`search` 无路径时放行（联网/工作区搜索），`read` 缺路径一律拒。**交付 `agy` 的所有材料（`specRef`、diff、证据、`construction-notes.md`）必须落在工作区内**（如 `scratch/<task-id>/`），工作区外路径触发 `path_outside_workspace` 并立即终止本轮且不可续聊（`AGY_TOOL_DENIED`，`isHandleResumable=false`）；`specRef` 在派发边界前置拒工作区外路径（`INVALID_ARGS`）。
  - **其他类型**：`execute` 要求非空 `CommandLine`、`IsDaemon` 真值一律拒（`daemon_denied`，不自动纠偏）、`BypassSandbox` 等 bypass 键拒；`fetch` 仅 `design`/`research`（`canFetch`）放行，其余 `fetch_denied`；`switch_mode` 与未知/`other` 归 `unknown_kind` 拒。
  - **agy 1.6.7 已知不对称与残余风险**：① 内置 `search_web` 不发 `session/request_permission`，仅靠提示禁私有信息与 `toolKindCounts.search` 审计；无 `read_image`、无网页正文抓取（视觉与正文抓取走 DSH）；无 Path 的 `search` 放行属前向兼容，未来若出现无 Path 文件搜索工具须收窄。② `update_steps`/`manage_task`/`schedule`/`ask_question`/`invoke_subagent`/`swarm`/`manage_subagents`/`send_message`/`read_board` 上报 `kind: "other"` 且**不发权限请求**（`schedule` 会打断后续 prompt 使会话失效；`run_workflow` 发权限请求已被 `unknown_kind` 拦；子代理/worker 自身工具仍走权限请求）。缓解：运行期由 `acp-client.js` 归一化匹配禁用编排工具（`name` 任意 kind，`name` 缺失且 `kind` 为空/`other` 时按 `title`/`toolCallId` 前缀）命中即终止子进程并落 `AGY_FORBIDDEN_TOOL`（非重试、不 failover，`update_steps` 与 `session/load` 零误伤；残留风险：极少数非标准适配器省 `name`+长句 `title`+UUID `toolCallId` 不命中），提示词 `AGY_DEV_SAFETY_RULE`（`dev`）与 `READONLY_ACCESS_RULE`（只读）仍作第一层约束，结算 `warnings` 在 `toolKindCounts.other > 0` 时继续告警并入审计。
- **只读 Shell 提示层纪律（T3）**：`READONLY_ACCESS_RULE` 注入只读角色，列高频被拒形态（`sed`/`awk`/`node`/`python`/`find`/`rg -a`/`--count-matches`/`git --text`/`--no-index`/`git log -1`〔改 `-n 1`〕/`||`/`echo $?`/`$`/未引号 glob/引号内 `-` 开头）与替代写法（`read_file` offset/limit、`wc -c <file>`、避 `BypassSandbox` 重试）；`readonly-shell.js` 硬白名单零放宽。
- **简报、规格与并发**：自动脱敏 diff 快照口径见 [roles.md](roles.md)；派 `design` 或补材附变更文件与 `git diff --stat` 减少探路；不可用按 [能力降级](workspace.md#能力降级与审查包) 处置。`specRef` 作用域、G4 过审记录与 `agy` 过审判据（`completed`、`structured.ok`、`structured.shape?.ok`、`verdict: "approve"`、零 `blockedQuestions` 且 `summary` 不以 `[条件放行]` 起头）统一见 [design.md#收敛与施工闸](design.md#收敛与施工闸)。与 DSH 共享 `workflow.maxActiveShards` 上限，退避遵 [parallel.md#并行执行](parallel.md#并行执行)。

## 等待、取消与追问

- **收取与取消**：派发返 `{ runId, agentId, name?, provider: 'agy', model, effectModel, effectThoughtLevel, timeoutSec, ... }`（通用控制面见 [environment.md#分派与监督](environment.md#分派与监督)）。在途 `agy` 省略 `timeout_ms` 时默认等 `180000` ms（终态立即返回），长任务可传 `180000`/`300000` 避 30s 短轮询。载荷在返回 JSON 文本中：`wait_agent` 含 `agyResults`/`runningAgy`/`pendingAgyResults`、`send_message` 含 `runId`/`round`/`continuedFrom`、`interrupt_agent` 含 `canceled`/`status`/`idempotent`；`list_agents` 真实状态见 `description` 的 `agyStatus=<status>`。
- **同会话追问**：对**已终态** `agy` 调 `send_message(agent, message)` 发起下一轮，返新 `runId` 再 `wait_agent` 收取；继承 `role`/`mode`/`cwd`/权限，模型与超时取当前配置，同会话同时仅允许 1 个在途追问。
- **常见错误码**：`timedOut: true`（继续 `wait_agent` 或 `list_agents`）；`AGY_RUN_NOT_TERMINAL`（先等终态）；`AGY_RUN_NOT_FOUND`/`AGY_SESSION_NOT_FOUND`/`AGY_CONTINUE_UNAVAILABLE`（会话失效/重启/改配，按对应 `stage` 重新派发角色工具）；`AGY_OWNERSHIP_DENIED`（归属不符）。

## 16 KiB 预算与溢出落盘

- 终态含 `status`（`completed`/`failed`/`canceled`/`timed_out`）、`text`、`warnings` 与 `structured: { ok, value?, error? }`（`ok` 仅代表 JSON 解析成功）。
- **两级截断与落盘**：超 **16 KiB** 标 `truncated: true`：① `structured.ok` 时先置空重复 `text` 保留 `structured.value`；② 仍超限或非结构化时省 `structured`、截断 `text` 并落盘返 `overflowPath`/`overflowBytes`——**主代理须用 `read` 分段读 `overflowPath`，禁凭截断前缀拼规格**。
- **空输出与自动恢复**：`completed` 但 `text` 为空改判 `failed`（`AGY_TOOL_DENIED`/`AGY_EMPTY_OUTPUT`，附 `lastDenied`/`warnings`）。首轮因只读 shell 白名单摩擦触发 `AGY_TOOL_DENIED` 且未超时，Host 同会话自动纠偏最多 2 次（成功标 `autoRecovered: true`；越界/写操作/`BypassSandbox`/高危命令不重试）。
- **后置提醒**：`design` 仅 `completed` 附 `nextRequiredStep: 'delegate_review(stage:"design")'`；`dev` 附 `nextRequiredStep: 'delegate_review(stage:"dev")'`（G3 检出越界时移除）。

## 产物映射与审查对接

- **`design` 落盘**：传工作区内 `outputPath` 时宿主结算前原子落盘（首行自动写 `版本: vN｜冻结时间: <ISO>`），`agyResults[]` 顶置 `outputPath` 并返精简摘要 `{ outputPath, bytes, sections, openQuestions, blockedQuestions, truncatedFields }`；未传 `outputPath` 由主代理按 [design.md#设计产物](design.md#设计产物) 从 `structured.value` 落盘（有未裁决 `blockedQuestions` 另渲染 `### 待决策问题（blockedQuestions）`，`alternatives` 沉文末附录，缺必填节不代写）。
- **`review` 映射**：运行时通过 `{{REVIEW_BAR}}` 注入 [review-bar.md](review-bar.md) 原文，主代理只落盘不改写：
  - `verdict`：口径以 [review-bar.md#3-定级](review-bar.md#3-定级) 与 [design.md#设计审查与建议通道](design.md#设计审查与建议通道) 为准——纯 P3（含 `out-of-spec`、显式精简与设计阶段反膨胀例外）与设计审非核心施工期核销 `P2` 给 `approve`（无 `[条件放行]`）；代码审确定性局部 `P2` 给 `approve` + `[条件放行]`；设计审条件放行补丁给 `revise` + `[条件放行]`，写回并续审刷新 `sha256` 指纹后才给无前缀 `approve`。
  - `findings`：按 [review-bar.md#2-阻断门槛](review-bar.md#2-阻断门槛) 保留合法 P3（精简模式末行汇总 `精简：约可净减 N 行`）；`P0–P2` 附 `reachability`/`e2eImpact`。
  - `unknowns` → 待验证风险（≤2 条）；`coverage` → 覆盖账；带 `specRef` 且 `out-of-spec` `N > 0` 附 `outOfSpecCount` 与 `outOfSpecNotice`。
- **终审新实例 vs 续审复用**：`full` 修复后终审必新起 1 次 `delegate_review(stage: "dev", specRef)`（见 [review.md#单次合并终审与条件放行](review.md#单次合并终审与条件放行)）；其余增量复审默认对上轮 `runId`/`name` 调 `send_message`（仍计 `d`/`r`，会话失效按上节错误码按对应 `stage` 回退重派——代码复审传 `stage: "dev"`、设计复审传 `stage: "design"`，`normal` 首审未指定 `stage` 则沿用首审口径）；续聊矩阵与模板见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)。
- **agy settlement 遥测（T4）**：`audit-events.jsonl` 的 `settlement` 按需附 `deniedPermissionCount`、`tokens`（`input`/`output`/`cachedRead`/`cachedWrite`/`thought`/`total` 跨纠偏累加，缺 `usage` 省略不造零）、`toolKindCounts`（10 类 ToolKind 仅留 `>0` 键，跨纠偏折叠）；实际载体为 `wait_agent` `agyResults[]`、持久化记录、侧边栏 `agy/list` 与审计日志（`list_agents` 不含此三字段）。
