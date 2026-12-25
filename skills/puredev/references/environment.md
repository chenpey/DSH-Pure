# 模型与环境（DSH-Pure）

宿主能力、基线与产物见 [workspace](workspace.md#宿主适配与能力降级)；7 个角色配置档与 `delegate_review` 的 `stage` 路由单一定义见 [roles.md](roles.md)。

## 模型与运行配置

角色配置由 `plugin/config.js`（`.volatile()` 热更新）统一管理，入口为 **DSH 插件页 → DSH-Pure 详情 → 模型与运行配置**（`plugins.bundle.config`）或 `pure-config` 命令：

- `runner: "dsh_subagent"`：`{ runner, provider, model, reasoningEffort }`，派发前自动预检 Host `subagentModelSelection` 白名单。
- `runner: "pureagy"`：`{ runner, model, reasoningEffort, totalTimeoutSec }`（无 DSH `provider` 字段，不走 Host allowlist）；`reasoningEffort` 固定 `inherit`（模型名后缀即档位）。
- 无步数/工具调用/连续同错熔断预算（无 `budgets` 字段）；失控子代理由主代理 `interrupt_agent` 终止。
- 工作流默认软预算（`workflow`）：`defaultDesignRounds: 2`、`defaultReviewRounds: 2`（用户或任务显式指定时可覆盖）。主代理在委派前与建账前调用只读工具 `pure_get_config` 读取当前生效的 `{ roles, workflow }`，建账时传入 `ledger.py init --d-max <defaultDesignRounds> --r-max <defaultReviewRounds>`（未读取时按默认 2 轮）。
- 单会话在途并发分片硬上限：`workflow.maxActiveShards`（`pure_get_config` 返回，默认 6），编排与退避规程见 [parallel](parallel.md#并行执行)。

## 分派与监督

- 监督 DSH 子代理：`list_agents`、`wait_agent`、`send_message`、`interrupt_agent`。
- 监督 `pureagy` 运行：`pureagy_wait(runId, timeoutSec=120)`、`pureagy_cancel(runId)`。
- **fail-closed 兜底**：模型不在 Host 白名单、storage 不可用、子代理记录缺失或 `aborted` 均停派报受阻，禁止静默降级或绕过。
