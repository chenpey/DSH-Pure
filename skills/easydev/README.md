# EasyDev

面向跨模块/公共契约变更、高风险边界、独立设计与审查、排障的按需开发编排（日常局部低风险编码直接走全局 `AGENTS.md`）。入口轻量，详细规则按需加载，规则总量受 `scripts/check.sh` 门禁约束。

## 安装

### 本地安装（推荐）

```bash
# 在 easy_ai 仓库根目录执行：安装规则、全部技能与角色代理
python3 scripts/install.py --all --apply
python3 scripts/install.py --all --check
```

仅更新技能与角色代理可用 `--skills --apply`；回滚用 `--rollback`。三宿主入口、冲突保护与 Hooks 说明见仓库根 [README](../README.md)。

### 仅安装技能目录（远端提示词）

直接将以下提示词发给 Agent：

```text
请安装或更新 EasyDev：https://github.com/chenpey/easy_ai/tree/main/easydev
将 SKILL.md、references/ 和 scripts/ 安装到 ~/.agents/skills/easydev（保留本地修改，不安装测试或改模型配置）。
```

> 该方式仅部署技能目录；三宿主规则入口与角色代理仍由仓库根 `scripts/install.py` 管理。

## 使用与架构

默认按风险自动分流，也可显式指定路径：

| 路径 | 适用场景 |
| --- | --- |
| `quick` | 局部明确、低风险：最小实现、公开行为测试、自查 |
| `normal` | 影响有界且需第二视角：实现、验证、一次独立定向审查（仅局部 P2 可原地修一次） |
| `full` | 高风险、重大外部契约/持久数据影响或影响未明：门控设计、独立审查、有限修复与复审 |
| `gate` | 外部传入冻结设计：先审设计再开发自验，交外部终审（重大外部契约/持久数据影响走 `full`） |
| `design` / `plan` / `debug` / `review` / `audit` / `demo` | 对应只读设计、计划、排障、审查/瘦身审计或独立目录实验 |

核心机制：
- **渐进式披露**：L0 入口 [SKILL.md](SKILL.md) 管分流与 `quick` 闭环；L1/L2 规则按路径与角色按需加载。
- **审改分离与预算**：主代理管分流与账本（`scripts/ledger.py`），子代理按 [角色索引](references/roles.md) 履职；同根因最多修 3 次，设计审查 `d/3`、施工审查 `r/5`。

![EasyDev 架构与上下文交接全景：按需激活、渐进式披露、三角色隔离、两本账预算与无损上下文交接](assets/easydev-mindmap.svg)

## 模型配置

默认继承宿主（`inherit`）。如需跨供应商分工，可创建唯一配置文件 `~/.config/easydev/models.json`（普通文件、非软链、≤512 KiB、严格 JSON），修改后执行 `python3 scripts/install.py --skills --apply` 生效：

```json
{
  "developer": {
    "model": "magpie/ollama-cloud/deepseek-v4.1-flash:1214",
    "reasoning_effort": "high"
  },
  "reviewer": {
    "model": "easyagy/gemini-helium-high",
    "reasoning_effort": "high"
  },
  "designer": {
    "model": "easyagy/gemini-4-neon-high",
    "reasoning_effort": "high"
  }
}
```

- 以上示例按 DSH 当前模型清单与 `agy models` 演示；其他宿主请换成该宿主在线清单中的模型 ID。
- `reviewer`/`designer` 可配 `easyagy/<agy models slug>` 调用本机 `agy` 做只读设计/审查（见 [easyagy.md](references/easyagy.md)）；`developer` 不支持 `easyagy/`。
- `reasoning_effort` 须填宿主支持档位；模型 slug 已带档位后缀时须写同档或 `inherit`。

### 宿主映射与切换

切换宿主时按目标宿主改写 `models.json` 并重跑 `--skills --apply`；遇不可映射、宿主拒绝或回执不符均停派报受阻，不静默降级 `inherit`（详规见 [environment.md](references/environment.md#分派与生效核对)）：

| 宿主 / 驱动 | 派发方式与约束 |
| --- | --- |
| **DSH** | `subagent` 新开上下文；有 `list_subagent_models` 时先核对，否则按 `models.json` 直传 `provider`/`model`/`reasoning_effort`；宿主有预设参数时按宿主约定选可写/只读预设；若只读审查子代理无 shell 则由主代理落盘 diff；`subagent_fork` 仅算隔离受限。 |
| **Antigravity** | `invoke_subagent` 调用生成的 `easydev-<role>`；仅支持 `inherit`、`antigravity/flash`、`antigravity/pro` 且 `reasoning_effort=inherit`。 |
| **OpenCode** | `subagent` 传 `easydev-<role>`，模型与 `#<effort>` 写入代理 frontmatter；`model=inherit` 配非 `inherit` effort 会生成 `disabled: true` 并停派。 |
| **easyagy/** | 三宿主一致，跳过宿主路由，走本机 `agy` 只读 runner。 |

## 规则与维护索引

- **入口与主流程**：[SKILL.md](SKILL.md)、[roles.md](references/roles.md)、[triage.md](references/triage.md)、[full.md](references/full.md)、[gate.md](references/gate.md)
- **角色规范**：[role-dev.md](references/role-dev.md)、[role-review.md](references/role-review.md)、[role-design.md](references/role-design.md)
- **专项细则**：[parallel.md](references/parallel.md)、[design.md](references/design.md)、[engineering.md](references/engineering.md)、[review.md](references/review.md)、[audit.md](references/audit.md)、[untrusted-code.md](references/untrusted-code.md)、[debug.md](references/debug.md)、[clarify.md](references/clarify.md)
- **环境与工具**：[environment.md](references/environment.md)、[workspace.md](references/workspace.md)、[easyagy.md](references/easyagy.md)、[ledger.py](scripts/ledger.py)
- **维护**：[tests/README.md](tests/README.md)、[CHANGELOG.md](CHANGELOG.md)
