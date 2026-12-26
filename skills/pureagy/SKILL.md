---
name: pureagy
description: >-
  Use local Antigravity CLI (agy, personal Google AI Pro plan) via DSH-Pure's
  trusted Host Runner for read-only design proposals or independent design/code
  review. Use when the user asks Gemini, agy, or Antigravity to design
  something or review a design, architecture, code, or diff.
metadata:
  version: "0.14.0-dsh-pure"
---

# pureagy（DSH-Pure 收口版）

在 **DSH-Pure** 中，`pureagy` 作为**受信任 Host Runner 路径**由插件直接编排，不经 `bash` 启动。**只用 `agy`**，绝不改用 `gemini`（企业 Code Assist）或 `gemini-api`（API key 计费）。

## 强制调用路径（硬护栏生效）

- **设计任务**：调用 `delegate_design`（当 `design` 角色配置 `runner: "pureagy"` 时由 Host 自动预留 `runId`/`runDir` 并以 `--timeout ${totalTimeoutSec}s` + `30s` grace 启动 `agy_run.py start`）。
- **审查任务**：调用 `delegate_review`：`stage: "design"` → `designReview`（设计审查）、`stage: "dev"` → `review`（开发/代码终审，**必须显式传 `stage: "dev"`**）、省略或 `stage: "standalone"` → `standaloneReview`（独立审查）；对应角色配置 `runner: "pureagy"` 时走同一受信任 Host Runner 路径。
- **轮询与取消**：使用 `pureagy_wait(runId, timeoutSec=120)` 与 `pureagy_cancel(runId)`。Host 会校验 `runId` 存在、归属当前会话且 `runDir` 位于受控临时根目录内；`starting` 状态崩溃会在首次 `wait`/`cancel` 时基于 runner 锁与终态产物自愈。
- **严禁经 `bash` 直接执行 `agy_run.py`**：`plugin/guard.js` 的 `tools/pre-execute` 护栏会直接拒绝模型命令中的 `agy_run.py` 调用。

## 准备与红线

- 只交付设计/审查结果，不自动改代码；需要写入或修改仓库时，先给用户看结果并获明确授权。
- **不要覆盖 runner 的安全隔离**：Host Runner 已强制只读沙箱、写入/命令/URL/MCP deny、最小环境白名单与 init 校验。
- **联网查询边界**：`design`/`review` 可选 `search_web` 公开只读检索，无法可靠关闭；需要零外部查询或含敏感信息时，切回 `dsh_subagent` 或不要使用本 skill。
- **严禁在 prompt/brief 中放入密钥、令牌、PII 或敏感代码摘录**；长上下文通过工作区文件路径引用。

## 收尾判定与展示

- 唯一可展示的结构化成功：`result.status == "SUCCESS"`、`result.pureagy.structured_output_valid == true` 且 `result.pureagy.runner_exit_code == 0`。
- 若 `status == "SUCCESS"` 但 `structured_output_valid == false`，须人工读 `response`，不得当结构化报告展示。
- 非成功终态（`ERROR`、`TIMED_OUT`、`CANCELED`、`NO_RESULT`、`START_FAILED`、`aborted`）如实报告错误原因并交用户决定下一步；不自动重试或改写代码。
- 展示字段：
  - `design`：`title`、`summary`、`recommendation`、`non_goals`、`validation_boundary`、`change_manifest`、`design`、`test_plan`（`budget` / `e2e_cases` / `do_not_test`）、`alternatives`、`decisions`、`risks`、`open_questions`、`references`。
  - `review`：`verdict`、`summary`、逐条 `findings`（严重度、类别、标题、证据、影响、建议、置信度；可选 `reachability`、`e2eImpact` 与 `specScope`：`in-spec`/`out-of-spec`，`delegate_review` 传 `specRef` 时 `out-of-spec` 计入 `outOfSpecCount`/`outOfSpecNotice`，仅记残余边界或上呈用户、禁据此扩写实现）、`coverage`、`unknowns`。
