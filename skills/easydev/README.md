# EasyDev（DSH-Pure 内置全栈工作流编排）

- **版本**：2.51.0（与 [SKILL.md](SKILL.md) 一致）
- **许可**：沿用仓库根 [MIT + NO CLAUDE License (MITNC-1.0)](../../LICENSE)

面向跨模块/公共契约变更、高风险边界、独立设计与审查、排障的按需开发编排（日常局部低风险编码直接走全局 `AGENTS.md`）。

## 挂载方式

随 `@local/dsh-pure` 通过 `dsh-skill-filesystem` 的 `bundledSkillDir: ./skills` 零复制挂载；若旧环境曾在 `~/.agents/skills/easydev` 安装过副本，可运行 `npm run sync`（自动备份与安全清理）。

## 使用与架构

默认按风险自动分流，也可显式指定路径：

| 路径 | 适用场景 |
| --- | --- |
| `quick` | 局部明确、低风险：最小实现、公开行为测试、自查 |
| `normal` | 影响有界且需第二视角：实现、验证、一次独立定向审查（仅局部 P2 可原地修一次） |
| `full` | 高风险、重大外部契约/持久数据影响或影响未明：门控设计、独立审查、有限修复与复审 |
| `design` / `plan` / `debug` / `review` / `audit` / `demo` | 对应只读设计、计划、排障、审查/瘦身审计或独立目录实验 |

> 外部终审设计按风险归入 `normal` 或 `full`，豁免设计门控与 `d/2`，直接施工并走内部独立代码审查（见 [design.md](references/design.md#设计者与隔离)）。

核心机制：
- **渐进式披露**：L0 入口 [SKILL.md](SKILL.md) 管分流与 `quick` 闭环；L1/L2 规则按路径与角色按需加载。
- **审改分离与预算**：主代理管分流与账本（`scripts/ledger.py`），通过 DSH-Pure 5 角色工具（`delegate_scout` / `delegate_design` / `delegate_dev` / `delegate_review` / `delegate_research`）派发子代理；同根因最多修 3 次，默认设计审查软预算 `d/2`、施工审查软预算 `r/2`（DSH 插件页 DSH-Pure 配置卡中的 `workflow` 是默认值来源：主代理可用 `pure-config get` 读取 `data.workflow` 后，以 `ledger.py init --d-max <n> --r-max <n>` 传入；也可用 `extend` 严格上调）。

## 角色与模型配置

角色 Runner、模型与推理深度统一在 **DSH 插件页 → DSH-Pure 详情 → 模型与运行配置** 卡片（`plugins.bundle.config`，也支持 `pure-config` 命令）中配置（判别联合 Schema + `.volatile()` 热更新）：
- 设置页按三个核心场景分组：**设计**（`design` 设计 + `designReview` 设计审查）、**开发**（`dev` 开发 + `review` 开发审查/代码终审）、**独立审查**（`standaloneReview`）；辅助角色 `scout`（侦察）、`research`（调研）单列。共 7 个配置档。
- `delegate_review` 用可选 `stage` 选择模型档：`stage: "design"` → `designReview`；`stage: "dev"` → `review`；**省略或 `stage: "standalone"` → `standaloneReview`**。开发/施工审查与代码终审必须显式传 `stage: "dev"`。
- `design` / `designReview` / `review` / `standaloneReview` 支持 `easyagy`（受信任 Host Runner）或 `dsh_subagent`。
- `scout` / `dev` / `research` 仅允许 `dsh_subagent`。
- `easyagy` 角色的推理深度固定 `inherit`（模型名后缀即档位，如 `gemini-…-high`）；只有 `dsh_subagent` 角色可选 `reasoningEffort` 档位。已不再有步数/工具调用/连续同错的熔断预算。
- 不再使用旧版 `~/.config/easydev/models.json` 或多宿主 `install.py`。

## 规则与维护索引

- **入口与主流程**：[SKILL.md](SKILL.md)、[roles.md](references/roles.md)、[triage.md](references/triage.md)、[full.md](references/full.md)
- **角色规范**：[role-dev.md](references/role-dev.md)、[role-review.md](references/role-review.md)、[role-design.md](references/role-design.md)
- **专项细则**：[parallel.md](references/parallel.md)、[design.md](references/design.md)、[engineering.md](references/engineering.md)、[review.md](references/review.md)、[audit.md](references/audit.md)、[untrusted-code.md](references/untrusted-code.md)、[debug.md](references/debug.md)、[clarify.md](references/clarify.md)
- **环境与工具**：[environment.md](references/environment.md)、[workspace.md](references/workspace.md)、[easyagy.md](references/easyagy.md)、[ledger.py](scripts/ledger.py)
- **维护**：[tests/README.md](tests/README.md)、[CHANGELOG.md](CHANGELOG.md)
