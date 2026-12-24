# 模型与环境（DSH-Pure）

宿主能力、基线与产物见 [workspace](workspace.md#宿主适配与能力降级)。

## 模型与预算配置

在 DSH-Pure 中，5 个委派角色的模型、推理深度与运行时熔断预算由插件 Config（`plugin/config.js`，`.volatile()` 热更新）统一管理，通过会话侧栏 UI 或 `pure-config` 命令读写：

- `runner: "dsh_subagent"`：`{ runner, provider, model, reasoningEffort }`，派发前自动预检 Host `subagentModelSelection` 白名单；`scout`、`dev`、`research` 仅允许 `dsh_subagent`。
- `runner: "easyagy"`：`{ runner, model, reasoningEffort, totalTimeoutSec }`（无 DSH `provider` 字段，不参与 Host allowlist 预检）；仅 `design`、`review` 可选。
- 运行时硬熔断预算（`budgets.<role>`）：`maxModelSteps`、`maxToolCalls`、`maxConsecutiveErrors`（默认 3 次连续同错），触发后经三层硬熔断立即锁存 `tripped` 并中止。
- 工作流默认软预算（`workflow`）：`defaultDesignRounds: 2`、`defaultReviewRounds: 2`（用户或任务显式指定时可覆盖）。主代理建账前用 `pure-config get` 读取 `data.workflow`，并以 `ledger.py init --d-max <defaultDesignRounds> --r-max <defaultReviewRounds>` 传入；未读取时按默认 2 轮。

## 分派与监督

- 派发：`delegate_scout` / `delegate_design` / `delegate_dev` / `delegate_review` / `delegate_research`。
- 监督 DSH 子代理：`list_agents`、`wait_agent`、`send_message`、`interrupt_agent`。
- 监督 `easyagy` 运行：`easyagy_wait(runId, timeoutSec=45)`、`easyagy_cancel(runId)`。
- **兜底与重试**：模型不在 Host 白名单、storage 不可用、子代理触发 `tripped` 熔断均 fail-closed 停派报受阻，禁止静默降级或绕过。
