---
name: easydev
description: >-
  跨模块或公共契约变更、高风险边界（鉴权/支付与敏感数据/并发与迁移/密码学/CI与IaC/供应链/生产日志）、缺自动回归验证的 UI 交互/视口反馈变更（如跨区域移操作条/改告警与状态渲染条件）、独立代码审查与审计、系统设计与计划、复杂根因排障或并发分片时启用（cross-module, high-risk, ui-interaction, review, design, debug）。日常局部低风险编码（含纯文案/标点/注释/纯样式微调）直接遵配套全局 AGENTS.md，无需启动本技能（显式点名亦启用）。
license: LicenseRef-MITNC-1.1
---

# easydev

> **子代理抑制**：若你作为子代理被委派执行具体角色任务，忽略本技能入口分流，仅按委派简报与角色规程执行。

默认已配套全局 `AGENTS.md`（日常局部低风险改动直接遵之）。`quick` 单写由主代理；`normal`/`full` 写入者见 [triage](references/triage.md#角色与写入者)；角色索引见 [roles](references/roles.md)。

> **渐进式披露（禁开局批量通读）**：禁启动时 `bash cat` 或一次连读全部 `references/*.md`。分流/建账仅读 `triage.md`、`full.md`、`roles.md`；进对应阶段再单读 `design.md`、`engineering.md`、`review.md`、`debug.md`、`agy.md`、`parallel.md` 或 `workspace.md`；主代理查 `review-bar.md` 仅 `grep` 定位 `## 3. 定级` 分段读。
>
> **高频硬契约速查（开局够用，无需预读全部 references）**：① 建账 `ledger.py init --dir <dir> --d-max <d> --r-max <r>`，评估报告与施工规格用 `bump d --scope <产物>` 分账；② `easydev_todo` `init`/`add` 支持局部 `id` 自动映射 `tN`、`update` 仅回变更摘要；③ 侦察/设计数字用 `easydev_measure` 实测；④ `delegate_design` 重写传 `archiveExisting: true`，送审前宿主自动拦 `DESIGN_PRECHECK_FAILED`（不耗 `d`）；⑤ 删源码文件交汇合期主代理（禁 `git rm`），沙箱 loopback 报错标 `[env-sandbox]` 停试。

## 入口与任务分流

用户消息含提问时，先在可见正文首段直答再调工具（含在途 `wait_agent` 期间）；无具体低风险改动目标只答不改（判例见 [意图判定](references/triage.md#意图判定)），具体可逆礼貌请求同轮先答后按下方分流实施。

默认 auto。仅要 `design`/`plan`/`review`/`audit`（只读）或 `demo`（`throwaway`）只交产物，不改码、不跑全查：`design`/`plan`/`demo` 读 [design](references/design.md)，`review`/`audit` 读 [review](references/review.md)（审计加读 [audit](references/audit.md)）。仅要 `debug` 诊断时只读、只交根因/证据/修复建议，读 [debug](references/debug.md#根因排障)；需修复或重构走实现任务分流。

自问四项：**① ≥2 调用方？② 改共享契约且有未改方？③ 缺覆盖该风险面的自动检查（含 UI 交互/视口反馈）？④ 要求独立审查？**（调用方数/文件数不单独定档或升 `full`）任一成立或涉 [高风险边界](references/triage.md#高风险边界) 读 [分流判定](references/triage.md#分流判定)。涉 ≥2 互斥写模块、≥2 只读调查面或 `normal`/`full` 改 ≥6 文件必读 [并行执行](references/parallel.md#并行执行)；单模块单调查面 `quick` 直走下方核心。

| 路径 | 条件与动作 |
| --- | --- |
| quick | 局部低风险、无第二视角信号：实施、验证、自查（免 `delegate_review`） |
| normal | 影响有界、具第二视角信号：独立定向审，至多 1 次局部 P2 复审 |
| [full](references/full.md) | 高风险、重大外部契约/持久数据影响、关键不明或要闭环：门控设计、并发、独立审、有限修 |

外部终审设计按风险归 `normal`/`full`，豁免设计门控与 `d/2`，直进施工与内部独立代码审（见 [design](references/design.md#设计者与隔离)）。

## quick 执行核心

按 `AGENTS.md` §1/§2/§6 读约定、基线、调用方与测试；高代价歧义走 [clarify](references/clarify.md#选项式澄清)。单模块 `quick` 仅读 `AGENTS.md` 与本页；`M≥2`/`Q≥2` 补读 [parallel](references/parallel.md#并行执行)、[environment](references/environment.md#模型与运行配置)、[roles](references/roles.md)；涉性能或未知外部能力补读 [engineering](references/engineering.md#验证调度与证据)。

1. **实施**：遵 `AGENTS.md` §1/§5，同步调用方、契约与文档，列刻意省略项。
2. **中途升级闸**：中途波及第二模块、共享契约、高风险边界或任一第二视角信号即停写，按 [分流判定](references/triage.md#分流判定) 升 `normal`/`full`。
3. **验证与交付**：遵 `AGENTS.md` §6/§8，改后快查、交前全查，明示仅自查、未独立审查。

## 全程约束

- 仅主代理控流程；预算与停止条件禁靠改名/换号绕过。
- 凡委派先核 [模型配置](references/environment.md#模型与运行配置)，未核实不假定 `inherit`。
- 区分自查/独立审查/受阻；无委派能力按 [能力降级](references/workspace.md#能力降级与审查包) 暂停确认，不虚称闭环。
- 外部或用户转贴的复核、审计边界见 `AGENTS.md` §1（不能替代独立审查 `delegate_review`）。
- `full` 账本用 `scripts/ledger.py`（`init`/`bump`/`status`/`extend`）；到顶退出 `3` 即停报用户。
- **任务清单与闭环**：≥3 步且可用 `easydev_todo` 时按 `1 item = 1 settleable unit` 建清单，委派传 `todoId`（存在未终态项时 `dev` 与 `review(stage:"dev")` 必传既有 `todoId`，且 `review(stage:"dev")` 须设非空 `dependsOn`）；白名单角色正常结算自动 `done`，交付前批量 `op:"update"` 清零已完成项，完整门禁与提醒分桶见 [待决策闭环](references/roles.md#待决策闭环)。
- 终态带 `blockedQuestions`（或子代理报「需决策/停写待裁决」）即未收敛：先按 [待决策闭环](references/roles.md#待决策闭环) 裁决或上呈（选项式见 [clarify](references/clarify.md#选项式澄清)），再做 `nextRequiredStep`/续聊/标 `done`。
