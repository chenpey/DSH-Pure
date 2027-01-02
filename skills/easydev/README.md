# EasyDev（EasyDev 内置全栈工作流编排）

- **版本**：随 `@local/easydev` 包发布，不单独维护版本号（见仓库根 [README](../../README.md) 的「当前版本」与 `package.json`）
- **许可**：沿用仓库根 [MIT + No Capture License (MITNC-1.1)](../../LICENSE)

面向跨模块/公共契约变更、高风险边界、独立设计与审查、复杂排障的按需开发编排，通过 `@local/easydev/bundled-skills` 提供者随 `@local/easydev` 零复制注册。

## 分流路径

| 路径 | 适用场景 |
| --- | --- |
| `quick` | 局部明确、低风险且无第二视角信号（含纯文案/标点/注释与纯样式微调；伴随常规发版的版本号、CHANGELOG、lockfile 或既定构建产物机械同步不升档）：最小实现、公开行为测试、自查（免独立审查；中途触及跨模块/高风险/第二视角信号自动升级） |
| `normal` | 影响有界且具第二视角信号（含缺自动验证的 UI 交互/视口反馈变更）：实现、验证、一次独立定向审查（确定性局部 P2 优先条件放行单轮收敛） |
| `full` | 高风险、重大外部契约/持久数据影响或影响未明：门控设计、独立审查、有限修复与复审 |
| `design` / `plan` / `debug` / `review` / `audit` / `demo` | 对应只读设计、计划、排障诊断（需修复时按实现任务分流）、审查/瘦身审计或独立目录实验 |

## 核心机制

- **渐进式披露**：[SKILL.md](SKILL.md) 负责入口分流与 `quick` 闭环；细则按路径与角色从 `references/` 按需加载。
- **审改分离与预算**：主代理控制分流与账本（`scripts/ledger.py`），通过 5 角色工具委派子代理，开工与建账前调用 `easydev_get_config` 读取当前生效的 `{ roles, workflow, models, routing }`（默认设计/施工审查软预算各 2 轮，并发分片上限默认 6）。
- **三场景模型配置**：在 **DSH 插件页 → EasyDev 详情 → 模型与运行配置** 调整 7 个角色档（`design`、`designReview`、`dev`、`review`、`standaloneReview`、`scout`、`research`），保存后对后续派发生效。`delegate_review` 按 `stage` 路由：`stage: "design"` → `designReview`（设计审查）、`stage: "dev"` → `review`（开发审查）、`stage: "standalone"`（无 `specRef` 时可省略；传 `specRef` 时 `stage` 必填；用户显式要求走专项审查时即使审本会话改动也传 `"standalone"`）→ `standaloneReview`（专项审查）。

## 文档索引

- **入口与主流程**：[SKILL.md](SKILL.md)、[roles.md](references/roles.md)、[triage.md](references/triage.md)、[full.md](references/full.md)
- **独立审查**：[review-bar.md](references/review-bar.md)、[review.md](references/review.md)
- **专项细则**：[parallel.md](references/parallel.md)、[design.md](references/design.md)、[engineering.md](references/engineering.md)、[audit.md](references/audit.md)、[debug.md](references/debug.md)、[clarify.md](references/clarify.md)
- **环境与工具**：[environment.md](references/environment.md)、[workspace.md](references/workspace.md)、[agy.md](references/agy.md)、[ledger.py](scripts/ledger.py)
- **测试与变更**：[tests/README.md](tests/README.md)、[CHANGELOG.md](CHANGELOG.md)
