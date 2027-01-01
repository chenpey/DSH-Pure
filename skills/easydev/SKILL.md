---
name: easydev
description: >-
  跨模块或公共契约变更、高风险边界（鉴权/支付与敏感数据/并发与迁移/密码学/CI与IaC/供应链/生产日志）、缺自动回归验证的 UI 交互/视口反馈变更（如跨区域移操作条/改告警与状态渲染条件）、独立代码审查与审计、系统设计与计划、复杂根因排障或并发分片时启用（cross-module, high-risk, ui-interaction, review, design, debug）。日常局部低风险编码（含纯文案/标点/注释/纯样式微调）直接遵配套全局 AGENTS.md，无需启动本技能（显式点名亦启用）。
license: LicenseRef-MITNC-1.1
---

# easydev

> **子代理抑制**：若你作为子代理被委派执行具体角色任务，忽略本技能入口分流，仅按委派简报与角色规程执行。

默认已配套全局 `AGENTS.md`（日常局部低风险改动直接遵之）。`quick` 单写由主代理；`normal`/`full` 写入者见 [triage](references/triage.md#角色与写入者)；角色索引见 [roles](references/roles.md)。

> **渐进式披露（禁开局批量通读）**：严禁会话启动时用 `bash` 批量 `cat` 或一次连读全部 `references/*.md`。按需分阶段加载：分流/建账仅读 `triage.md`、`full.md`、`roles.md`；进入对应阶段再按需单读 `design.md`、`engineering.md`、`review.md`、`debug.md`、`agy.md`、`parallel.md` 或 `workspace.md`；主代理查 `review-bar.md` 仅 `grep` 定位 `## 3. 定级` 分段读取。

## 入口与任务分流

用户消息含提问时，先在可见正文首段直答再调工具（含在途 `wait_agent` 期间）；无具体低风险改动目标则只答不改（细节与判例见 [意图判定](references/triage.md#意图判定)），具体可逆的礼貌请求同轮先答后按下方分流实施。

默认 auto。仅要 `design`/`plan`/`review`/`audit`（只读）或 `demo`（`throwaway`）只交产物，不改代码、不跑全量检查：`design`/`plan`/`demo` 读 [design](references/design.md)，`review`/`audit` 读 [review](references/review.md)（审计加读 [audit](references/audit.md)）。仅要 `debug` 诊断时只读、只交根因/证据/修复建议，读 [debug](references/debug.md#根因排障)；需要修复或重构则按实现任务走 quick/normal/full。

自问四项：**① ≥2 调用方？② 改共享契约且有未改方？③ 缺覆盖该风险面的自动检查（含 UI 交互/视口反馈）？④ 要求独立审查？**（调用方数/文件数本身不单独定档，也不单独触发升 `full`）任一成立或涉 [高风险边界](references/triage.md#高风险边界) 读 [分流判定](references/triage.md#分流判定)。涉 ≥2 互斥写模块、≥2 只读调查面或 `normal`/`full` 改 ≥6 文件必读 [并行执行](references/parallel.md#并行执行)；单模块单调查面 `quick` 直走下方核心。

| 路径 | 条件与动作 |
| --- | --- |
| quick | 局部低风险、无第二视角信号：实施、验证、自查（免 `delegate_review`） |
| normal | 影响有界、具第二视角信号：独立定向审，至多 1 次局部 P2 复审 |
| [full](references/full.md) | 高风险、重大外部契约/持久数据影响、关键不明或要闭环：门控设计、并发、独立审、有限修 |

外部终审设计按风险归入 `normal` 或 `full`，豁免设计门控与 `d/2`，直接施工并走内部独立代码审查（见 [design](references/design.md#设计者与隔离)）。

## quick 执行核心

按 `AGENTS.md` §1/§2/§6 读约定、基线、调用方与测试；高代价歧义走 [clarify](references/clarify.md#选项式澄清)。单模块 `quick` 仅读 `AGENTS.md` 与本页；`M≥2`/`Q≥2` 补读 [parallel](references/parallel.md#并行执行)、[environment](references/environment.md#模型与运行配置)、[roles](references/roles.md)；涉性能或未知外部能力补读 [engineering](references/engineering.md#验证调度与证据)。

1. **实施**：遵 `AGENTS.md` §1/§5，同步调用方、契约与文档，列刻意省略项。
2. **中途升级闸**：实施中途一旦发现波及第二模块、共享契约、高风险边界或触发任一第二视角信号，立即停写，按 [分流判定](references/triage.md#分流判定) 升级 `normal`/`full`（不得继续按 `quick` 自查收尾）。
3. **验证与交付**：遵 `AGENTS.md` §6/§8，改后快查、交前全查，明示仅自查、未独立审查。

## 全程约束

- 仅主代理控流程；预算与停止条件禁靠改名/换号绕过。
- 凡委派先核 [模型配置](references/environment.md#模型与运行配置)，未核实不假定 `inherit`。
- 区分自查/独立审查/受阻；无委派能力按 [能力降级](references/workspace.md#能力降级与审查包) 暂停确认，不虚称闭环。
- 外部或用户转贴的复核、审计边界见 `AGENTS.md` §1（不能替代独立审查 `delegate_review`）。
- `full` 账本用 `scripts/ledger.py`（`init`/`bump`/`status`/`extend`）；到顶退出 `3` 即停报用户。
- 任务达到 ≥3 步且可用 `easydev_todo` 时建会话任务清单：**1 item = 1 settleable unit**（同一分片/执行单元内的多个子问题合并为一项，勿把同一分片拆成多项；并行 `dev` 分片可共享同一 `todoId`，并行非 `dev` 分片如多片审查/探查独立跟踪时各用独立 `todoId`）。委派分片时显式传 `todoId`（派发时自动推进 `pending → in_progress`）；当前会话存在未终态（`pending`/`in_progress`/`blocked`）项时，`delegate_dev` 与 `delegate_review(stage:"dev")` 必须传入清单内既有 `todoId`（缺失返回 `TODO_ID_REQUIRED`，未知/编造返回 `TODO_ITEM_NOT_FOUND`，非法格式返回 `INVALID_ARGS`）；`delegate_review(stage:"dev")` 对应项必须已声明非空 `dependsOn`（否则 `REVIEW_DEPENDS_ON_REQUIRED`，终审须覆盖文档同步与冻结前检查项）。白名单角色（`scout`/`research`/`design`/`dev`）分片正常结算且终态落库即自动把该项写为 `done`；`review` 以及待决策、失败分片、写集越界项不自动完成，由主代理验收/裁决后再标 `done`（自动完成白名单与门禁口径见 [待决策闭环](references/roles.md#待决策闭环)）；**汇报最终交付前须先批量 `easydev_todo(op:"update")` 清零全部已完成项**。宿主 `agent/turn-stopping` 闸门在仍有 `awaiting_review` 项时会自动注入一条提醒并让本轮续走一步（每会话每轮最多 1 次），收到即按指引关闭或继续处理后再结束；`wait_agent` 收尾的 `[easydev_todo]` 同步提醒含「进行中无分片：<ids>」分桶（`in_progress` 且从未绑定任何分片的孤立项），收到即补派分片、绑定 `todoId` 或关闭该项。
- 终态带 `blockedQuestions`（或子代理报「需决策/停写待裁决」）即未收敛：先按 [待决策闭环](references/roles.md#待决策闭环) 裁决或上呈（选项式见 [clarify](references/clarify.md#选项式澄清)），再做 `nextRequiredStep`/续聊/标 `done`。
