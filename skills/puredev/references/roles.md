# 子代理角色（DSH-Pure）

在 DSH-Pure 中，主会话不挂载通用 `subagent` 工具；主代理按语义角色直接调用 5 个专用角色委派工具（全部为 `delivery: "parent"` 立即返回，完成结果由 DSH completion notice 异步投递）：

| 语义角色 | DSH-Pure 委派工具 | 允许 Runner | 角色规范 |
| --- | --- | --- | --- |
| scout（侦察） | `delegate_scout` | `dsh_subagent` | 本地只读快速侦察（`read`/`glob`/`grep`） |
| designer（设计） | `delegate_design` | `pureagy` / `dsh_subagent` | [role-design.md](role-design.md) |
| developer（开发） | `delegate_dev` | 仅 `dsh_subagent` | [role-dev.md](role-dev.md) |
| reviewer（审查） | `delegate_review`（`stage: "design"` 设计审查 → `roles.designReview`；`stage: "dev"` 开发审查 → `roles.review`；省略或 `stage: "standalone"` 独立审查 → `roles.standaloneReview`） | `pureagy` / `dsh_subagent` | [role-review.md](role-review.md) |
| researcher（调研） | `delegate_research` | `dsh_subagent` | 只读联网调研（`web_search`/`web_fetch`） |

- `dsh_subagent` 角色由 `@deepseek-ai/dsh-tool-subagent-control`（`send_message` / `list_agents` / `interrupt_agent` / `wait_agent`）监督，并按角色白名单 `tools.restrict` 限制工具面；没有步数/工具调用熔断上限。
- `pureagy` 角色（仅 `design` / `designReview` / `review` / `standaloneReview`）由受信任 Host Runner 启动，使用 `pureagy_wait` / `pureagy_cancel` 管理，禁止经 `bash` 直启 `agy_run.py`；其推理深度固定 `inherit`，档位由模型名后缀决定。
- 角色模型在 **DSH 插件页 → DSH-Pure → 模型与运行配置**（`plugins.bundle.config`，或 `pure-config` 命令）中实时热更新，默认设计/审查软预算均为 `2` 轮（`workflow.defaultDesignRounds: 2` / `workflow.defaultReviewRounds: 2`）；主代理通过 `pure-config get` 读取后传给 `ledger.py init --d-max/--r-max` 生效。
