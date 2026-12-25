# 模型与环境（DSH-Pure）

宿主能力、基线与产物见 [workspace](workspace.md#宿主适配与能力降级)；7 个角色配置档与 `delegate_review` 的 `stage` 路由单一定义见 [roles.md](roles.md)。

## 模型与运行配置

角色配置由 `plugin/config.js`（`.volatile()` 热更新）统一管理，入口为 **DSH 插件页 → DSH-Pure 详情 → 模型与运行配置**（`plugins.bundle.config`）或 `pure-config` 命令：

- `runner: "dsh_subagent"`：`{ runner, provider, model, reasoningEffort }`，派发前自动预检 Host `subagentModelSelection` 白名单。
- `runner: "pureagy"`：`{ runner, model, reasoningEffort, totalTimeoutSec }`（无 DSH `provider` 字段，不走 Host allowlist）；`reasoningEffort` 固定 `inherit`（模型名后缀即档位）。
- 无步数/工具调用/连续同错熔断预算（无 `budgets` 字段）；失控子代理由主代理 `interrupt_agent` 终止。
- 工作流默认软预算（`workflow`）：`defaultDesignRounds: 2`、`defaultReviewRounds: 2`（用户或任务显式指定时可覆盖）。主代理建账前用 `pure-config get` 读取 `data.workflow`，以 `ledger.py init --d-max <defaultDesignRounds> --r-max <defaultReviewRounds>` 传入；未读取时按默认 2 轮。
- 单会话在途并发分片硬上限：`workflow.maxActiveShards`（整数 `1..20`，默认 6），即 [parallel](parallel.md#并行执行) 的 `C`，同样从 `pure-config get` 的 `data.workflow.maxActiveShards` 读取（缺失按 6）；超限派发返回 `CONCURRENCY_LIMIT_REACHED`。

## 分派与监督

- 监督 DSH 子代理：`list_agents`、`wait_agent`、`send_message`、`interrupt_agent`。
- 监督 `pureagy` 运行：`pureagy_wait(runId, timeoutSec=120)`、`pureagy_cancel(runId)`。
- **fail-closed 兜底**：模型不在 Host 白名单、storage 不可用、子代理记录缺失或 `aborted` 均停派报受阻，禁止静默降级或绕过。
