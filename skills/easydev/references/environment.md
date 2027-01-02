# 模型与环境（EasyDev）

宿主能力、基线与产物见 [workspace](workspace.md#宿主适配与能力降级)；7 个角色配置档与 `delegate_review` 的 `stage` 路由单一定义见 [roles.md](roles.md)。

## 模型与运行配置

角色配置由 `plugin/config.js`（`.volatile()` 原地更新，不重载插件）统一管理，入口为 **DSH 插件页 → EasyDev 详情 → 模型与运行配置**（`plugins.bundle.config`）或 `easydev-config` 命令：

- 默认值：7 个角色档位全部 `{ provider: 'inherit', model: 'inherit', reasoningEffort: 'inherit' }`（跟随主会话模型，无需额外安装或授权）；审查类推荐改配成与主代理不同的模型以获得独立评审。
- DSH 子代理路径（`provider: 'inherit'` 或 DSH provider id）：`{ provider, model, reasoningEffort }`，不含 `totalTimeoutSec`/`stallTimeoutSec`；非 inherit 模型路由在派发前自动预检 Host `subagentModelSelection` 白名单。
- `agy` 路径（`provider: 'agy'`）：`{ provider, model, reasoningEffort, totalTimeoutSec, stallTimeoutSec? }`（`model` 为 `''` 或安全 slug，不能为 `'inherit'`；`reasoningEffort` 固定 `inherit`，模型 slug 后缀即档位；`totalTimeoutSec` 为 `30..7200` 整数、默认 `1200`；可选 `stallTimeoutSec` 为 `0` 关闭或 `30..7200` 整数、默认 90s 无进展熔断（`0` 只关常规无进展熔断 `AGY_STALLED`，不屏蔽连续 ≥2 次权限拒权后 30s 的快熔断 `AGY_STALLED_AFTER_DENY`，`totalTimeoutSec` 总超时始终生效））。走 `agy acp` ACP 适配器，不走 DSH `subagentModelSelection` allowlist，权限由 ACP `session/request_permission` 策略裁决（详见 [agy.md](agy.md)）。
- 无步数硬熔断；失控子代理（无论 DSH 或 `agy`）均由主代理统一调用 `interrupt_agent(agent)` 终止。
- 工作流默认软预算（`workflow`）：`defaultDesignRounds: 2`、`defaultReviewRounds: 2`（用户或任务显式指定时可覆盖）。主代理在委派前与建账前调用只读工具 `easydev_get_config` 读取当前生效的 `{ roles, workflow, models, routing }`（`models` 为路由表：路由名 → 有序条目 `entries`，条目含 `provider`/`model` 与可选的 `reasoningEffort`/`totalTimeoutSec`/`stallTimeoutSec`/`days`/`windows`，顺序即优先级与同一调用内的 failover 链，每个路由至少一条始终可用条目且排在所有带时间条件的条目之后；`routing` 是只读的每角色摘要 `{ route, candidates, resolved, nextSwitchAt }`，按路由 + 当前时间的可用条目计算，直连角色为 `null`、解析失败降级 `{ error }`，且不会随 `config/save` 回传），建账时传入 `ledger.py init --d-max <defaultDesignRounds> --r-max <defaultReviewRounds>`（未读取时按默认 2 轮）。
- 单会话在途并发分片硬上限：`workflow.maxActiveShards`（`easydev_get_config` 返回，默认 6），编排与退避规程见 [parallel](parallel.md#并行执行)。

## 分派与监督

- 统一控制面（DSH 与 `agy` 子代理通用）：`list_agents`、`wait_agent`、`send_message`、`interrupt_agent`；`agent` 可传回执的 `agentId`/`runId` 或 `name`。各工具的结构化 `value` 只有宿主 schema 内的字段（`wait_agent`: `{ timedOut }`、`send_message`: `{ messageId }`、`interrupt_agent`: `{ accepted }`、`list_agents`: `{ running, limit, agents }`）；`agy` 载荷字段、续聊语义与状态映射见 [agy.md](agy.md#等待取消与追问)。
- **fail-closed 兜底**：模型不在 Host 白名单、storage 不可用、子代理记录缺失或 `aborted` 均停派报受阻，禁止静默降级或绕过。
