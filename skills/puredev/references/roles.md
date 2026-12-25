# 子代理角色（DSH-Pure）

主会话不挂载通用 `subagent`，按语义角色调用 5 个专用委派工具（均 `delivery: "parent"` 立即返回，结果由 DSH completion notice 异步投递）：

| 语义角色 | 委派工具与配置档 | 允许 Runner | 角色规范 |
| --- | --- | --- | --- |
| scout（侦察） | `delegate_scout`（`roles.scout`） | 仅 `dsh_subagent` | 本地只读侦察（`read`/`glob`/`grep`） |
| designer（设计） | `delegate_design`（`roles.design`） | `pureagy` / `dsh_subagent` | 见下方「设计角色」 |
| developer（开发） | `delegate_dev`（`roles.dev`） | 仅 `dsh_subagent` | 见下方「开发角色」 |
| reviewer（审查） | `delegate_review`：`stage: "design"` → `roles.designReview`；`stage: "dev"` → `roles.review`（开发/代码终审必填）；省略或 `"standalone"` → `roles.standaloneReview` | `pureagy` / `dsh_subagent` | [role-review.md](role-review.md) |
| researcher（调研） | `delegate_research`（`roles.research`） | 仅 `dsh_subagent` | 只读联网调研（`web_search`/`web_fetch`） |

- `dsh_subagent` 由 `send_message`/`list_agents`/`interrupt_agent`/`wait_agent` 监督，按角色白名单 `tools.restrict` 隔离；无步数/调用数熔断上限。
- `pureagy` 由受信任 Host Runner 启动，`pureagy_wait`/`pureagy_cancel` 管理，禁经 `bash` 直启 `agy_run.py`；推理深度固定 `inherit`（模型名后缀即档位）。
- 7 个配置档与工作流软预算（默认 `defaultDesignRounds: 2` / `defaultReviewRounds: 2`）在插件页配置卡实时热更新，详见 [environment.md](environment.md#模型与运行配置)。

## 角色共性约束

子代理只履行本角色，不重做分流、不派子任务、不重置预算、不宣布完成；材料不足或新风险回报主代理，不直接向用户提问。

## 设计角色

负责设计决策与权衡；独立设计时不改业务代码。审查者不得兼任设计者或实现者；设计者经交接兼任实现者时施工阶段转按「开发角色」执行。

- 读需求、架构、契约、调用方与测试；遵交接授权与范围。
- 命中门控按 [设计产物](design.md#设计产物) 撰/修 `design.md`（只锁高代价边界、`v1` 送审前自检）并冻结送审，不自宣通过；候选作者（`C1/C2`）互不可见，仅出权衡对比。

**返回**：设计产物路径、关键权衡与已知风险。

## 开发角色

- 先读约定、目标、直接调用方、测试/冻结设计，核 Git 基线/改动；读/测/范围遵 `AGENTS.md` §1/§2/§6。
- 按冻结设计与 `AGENTS.md` §5 做最小完整改动，同步调用方与文档；刻意简化留 `shortcut: <上限>, <升级条件>` 注释。
- 用仓库脚本验证，阻塞设硬超时，记命令、退出码、关键输出与版本；建树片仅报片内验证（轻量隔离禁构建/测试），[整仓检查](engineering.md#验证调度与证据)由主代理停写后协调。
- 权限被拒不绕过；不提交/推送/改索引、不触生产数据；并行片严守写集；修复上限遵 `AGENTS.md` §1，到限即停。
- 范围外不动，不擅改设计；设计阻塞或新风险报主代理。送审前自检未改调用方、0/负/limit±1 边界、错误分支、新增导出测试与文档校准，成组修完一次送审。

**返回**：实际写入文件清单（核写集不越白名单）、改动与路径、验证证据、失败尝试/剩余问题、范围/契约变化；完成后停写供审。
