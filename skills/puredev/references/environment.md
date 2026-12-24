# 模型与环境（DSH-Pure）

宿主能力、基线与产物见 [workspace](workspace.md#宿主适配与能力降级)。

## 模型与运行配置

在 DSH-Pure 中，5 个委派工具角色加 `designReview` 设计审查、`standaloneReview` 独立审查两个审查模型档共 7 个配置档的模型与推理深度，由插件 Config（`plugin/config.js`，`.volatile()` 热更新）统一管理；用户界面在 **DSH 插件页 → DSH-Pure 详情 → 模型与运行配置**（`plugins.bundle.config`，打开自动加载），也可用 `pure-config` 命令读写：

- 七个配置档（设置页按三场景分组）：设计场景 `design`（设计）+ `designReview`（设计审查）；开发场景 `dev`（开发）+ `review`（开发审查/代码终审）；独立审查场景 `standaloneReview`；辅助 `scout`（侦察）、`research`（调研）。
- `delegate_review` 的可选 `stage` 选择模型档：`stage: "design"` → `roles.designReview`；`stage: "dev"` → `roles.review`；省略或 `stage: "standalone"` → `roles.standaloneReview`。**设计审查用 `stage: "design"`，开发/施工审查与代码终审必须显式 `stage: "dev"`，独立审查任务省略 stage。**
- `runner: "dsh_subagent"`：`{ runner, provider, model, reasoningEffort }`，派发前自动预检 Host `subagentModelSelection` 白名单；`scout`、`dev`、`research` 仅允许 `dsh_subagent`。
- `runner: "pureagy"`：`{ runner, model, reasoningEffort, totalTimeoutSec }`（无 DSH `provider` 字段，不参与 Host allowlist 预检）；`design`、`designReview`、`review`、`standaloneReview` 可选。pureagy 模型与推理深度绑定：`reasoningEffort` 固定 `inherit`（模型名后缀即档位，如 `gemini-…-high`），不单独设档。
- 已不再有步数/工具调用/连续同错的熔断预算（无 `budgets` 字段）；失控子代理由主代理 `interrupt_agent` 终止。
- 工作流默认软预算（`workflow`）：`defaultDesignRounds: 2`、`defaultReviewRounds: 2`（用户或任务显式指定时可覆盖）。主代理建账前用 `pure-config get` 读取 `data.workflow`，并以 `ledger.py init --d-max <defaultDesignRounds> --r-max <defaultReviewRounds>` 传入；未读取时按默认 2 轮。

## 分派与监督

- 派发：`delegate_scout` / `delegate_design` / `delegate_dev` / `delegate_review` / `delegate_research`。
- 监督 DSH 子代理：`list_agents`、`wait_agent`、`send_message`、`interrupt_agent`。
- 监督 `pureagy` 运行：`pureagy_wait(runId, timeoutSec=45)`、`pureagy_cancel(runId)`。
- **兜底与重试**：模型不在 Host 白名单、storage 不可用、子代理记录缺失或 `aborted` 均 fail-closed 停派报受阻，禁止静默降级或绕过。
