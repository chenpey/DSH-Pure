# full 编排与闭环

目录：[full 编排](#full-编排) · [审查预算](#审查预算) · [账本与交接](#账本与交接) · [审查与修复](#审查与修复) · [停止与受阻](#停止与受阻) · [路径升降级与报告](#路径升降级与报告)

分流、normal 与尝试预算见 [triage](triage.md)。

## full 编排

流程：明验收（缺边界走 [深度追问](clarify.md#深度追问按需触发)）与基线 → 门控设计（[design.md](design.md)，外部终审设计跳过）→ 并发开发验证与文档校准 → 冻结 → 独立并发审 → 核实修复 → 终审（有修兼复审，无修首审即终审）→ 交付。只读 `R`、写片 `W`、初审 `Rev` 与验证批 `V` 按 [parallel.md](parallel.md#并行执行) 并发（高风险过质量闸用独立工作树）。

- **按阶段按需加载（禁开局通读全手册）**：建账/分派仅读本页、[triage.md](triage.md) 与 [roles.md](roles.md)（调 `easydev_get_config` 核配置，遇路由/异常补读 [environment.md](environment.md)）；命中设计门控再读 [design.md](design.md)；施工/验证阶段读 [engineering.md](engineering.md)（纯委派开发时仅指引 `developer` 读）；仅按需触发 [clarify.md](clarify.md)（缺边界）、[parallel.md](parallel.md)（`W≥2`/`M≥2`/`Q≥2`/`F≥6` 或用户指定并发）、[agy.md](agy.md)（用 `agy` 路径）、[workspace.md](workspace.md)（脏基线/工作树/恢复/降级）。

开工按 [environment](environment.md#模型与运行配置) 读取当前预算后 `ledger.py init --dir <任务目录> --d-max <defaultDesignRounds> --r-max <defaultReviewRounds>` 建账（`normal` 升级继已用轮见 [triage](triage.md#normal-流程)），开审前 `bump d|r`、候选修 `bump attempt --issue <号>`；受阻不退；到顶退出 `3` 仅输出单行 JSON。同快照并发审只 `bump r` 1 次。

- **角色与派审**：写入者见 [triage](triage.md#角色与写入者)。有冻结设计委派 `delegate_dev` 时按 [design.md#收敛与施工闸](design.md#收敛与施工闸) 的 `specRef` 分支决定是否传 `specRef`（存在 `construction-notes.md` 时一并附路径，见 [design.md#设计审查与建议通道](design.md#设计审查与建议通道)），并按 `change_manifest` 传入 `writeSet`（**粒度与红测约定**：`writeSet` 文件/目录子树、硬/软约束与红测排除见 [roles.md#开发角色](roles.md#开发角色)；红测前置与 `test_plan` 配额见 [engineering.md#测试硬约束与选择](engineering.md#测试硬约束与选择)）。派 `reviewer` 按 [roles.md](roles.md) 路由 `delegate_review`（施工与终审必传 `stage: "dev"` 及冻结 `specRef`，并传入清单内既有 `todoId`；该项须已声明非空 `dependsOn`，否则 `REVIEW_DEPENDS_ON_REQUIRED`，补声明用 `easydev_todo(op:"update", id, dependsOn:[...])`；工作区外且走 `agy` 时改传工作区内副本，见 [design.md#收敛与施工闸](design.md#收敛与施工闸)）：DSH 路径在 brief 传 [review-bar.md](review-bar.md) 与 [review.md](review.md) 路径（`agy` 路径由宿主自动注入 `review-bar`），主代理免整份预载这两份文件（仅需定级裁决时先 `grep` 定位 `review-bar.md` 的 `## 3. 定级` 仅分段读至 `## 4.` 止）；代码施工审高风险最低「深」。审查材料以 Host 自动捕获为主，自动脱敏 diff 快照的捕获范围、16KiB/512KiB 阈值与 `truncated`/`degraded` 降级标记统一见 [roles.md](roles.md) 的「自动脱敏 diff 快照」条（降级补盘的工作区落盘边界见 [agy.md#权限与执行边界](agy.md#权限与执行边界) 的「材料落盘边界」）；主代理派设计审时随 brief 附**纯事实锚点包**（既有文件路径/符号/行号范围、调研来源与客观事实），**禁附作者自评**、自辩理由或上轮评分（口径见 [design.md#设计审查与建议通道](design.md#设计审查与建议通道)）。派 `delegate_design` 前由主代理先跑只读度量，把**实测事实包**写进 brief（A2）：persona/工具 schema 等字节预算实测值、受影响测试精确位置与断言锚点、相关符号引用点，并要求设计稿任何数字附实测命令或来源、禁估算；送设计审前做**零成本机械预检**（A3）：核对字节/阈值、`change_manifest` 路径存在、测试锚点与锚点符号对照仓库现状，不一致先退修，不消耗 `d` 轮。DSH 路径审查子代理无 shell 工具（`agy` 路径只读 shell 见 [agy.md](agy.md)），主代理手工落盘的 diff/材料**须落在工作区内**（如 `scratch/<task-id>/`；交给 `agy` 只读角色的工作区外路径会被拒并终止本轮，见 [agy.md](agy.md)）。
- **`specRef` 过审门禁（G4，严格零绕过）**：`delegate_dev(specRef)` 在快照与占槽前校验本会话设计过审记录与磁盘 `sha256` 指纹，按四失败码拒绝：未过审（含条件放行轮本身记 `rejected`，故补丁前或续审前直派即此）返回 `SPEC_NOT_APPROVED`、过审后被静默改写返回 `SPEC_MODIFIED_AFTER_REVIEW`、文件缺失/目录/超 2 MiB 返回 `SPEC_FILE_UNREADABLE`、敏感路径返回 `SENSITIVE_PATH`（无 `specRef` 路径零影响）。两路径要点：`agy` 与 DSH 设计审均只在 `status: "completed"` 且通过后才记过审（`agy` 需 `structured.ok`、`shape.ok`、`verdict: "approve"`、零 `blockedQuestions` 且 `summary` 不以 `[条件放行]` 起头；DSH 需审中文件未变、末行唯一 `EASYDEV_DESIGN_VERDICT: approve` 且回复首行不以 `[条件放行]` 起头），否则写 `rejected`（DSH 失败码 `missing_verdict` / `invalid_verdict` / `duplicate_verdict` / `reject` / `conditional_pass`，审中改写或删除文件记 `modified_during_review`）；两路径均优先 `send_message` 续原审。条件放行补丁轮须输出阻断态，`design.md` 升 `v(N+1)` 或按「条件放行」补写后旧指纹自动失效，须经 `delegate_review(stage: "design", specRef)` 或对上轮设计审 `send_message` 续审刷新指纹（计 1 轮 `d`、`bump d`，触顶走 `d/2` 裁决）才可派发 `delegate_dev(specRef)`；设计审记录值、条件放行阻断态细节、`SPEC_NOT_APPROVED` 白名单失败原因、无主代理自签豁免与用户裁决开闸统一见 [design.md#收敛与施工闸](design.md#收敛与施工闸)（外部终审设计走 brief 正文或一次快速确认审）。
- **审查时机**：命中门控先过 [施工闸](design.md#收敛与施工闸)；实施完优先分片并发初审；高风险公共契约被下游依赖前可阶段增量审。非条件放行项全修完冻结终版须新实例走 [单次合并终审](review.md#单次合并终审与条件放行)（跨片/集成改收敛为 1 整包；`agy` 见 [agy.md](agy.md)）。

## 审查预算

设计审查 `d/2`（计设计审、候选评审、升版重审）；施工审核 `r/2`（计阶段增量、初审、复审、终审）。两本账互不占、不退；上限非目标。初/终审留 2 轮，阶段增量 `max(0, r上限-2-已用r)`；终审对照不占轮；以 `ledger.py` 为准。

## 账本与交接

用 `scripts/ledger.py` 在 [任务目录](workspace.md#任务目录与恢复) 维 `ledger.json`（默认单行，`--verbose` 全量）。交接附账本与摘要（目标/验收/范围/授权、基线改动、阶段/模型深度/设计版、`d/2`/`r/2`/尝试余量/规模、问题状态与下一步）。子代理交接标 `角色` 附 [roles.md](roles.md)（`full` 审附 `review.md`）、验收/范围/授权/契约/基线/证据/未决项；并行片补写集，复审补上轮版、修复 diff 与问题号。

- **`notes.md` 交接真源（C1）**：每阶段把目标、冻结契约摘要、审查裁决、验证证据与预算压成 2–5 行写入任务目录 `notes.md`，作为压缩、续聊交接与新会话的唯一交接依据（不重读长文档与 diff）；新任务开新会话，不沿用旧假设。产物清单见 [workspace.md#任务目录与恢复](workspace.md#任务目录与恢复)。
- **精简重复输入（C3）**：设计稿、CHANGELOG、审查报告与交付报告互不复制大段；审查结果只留 verdict/findings/证据锚点，主代理不整段回灌。
- **等待期并行只读准备（A5）**：`wait_agent` 等待期间主代理只做只读准备——校验文档锚点/字节预算/版本断言、准备终验命令清单、起草交付报告骨架与 `notes.md`，不碰 `dev` 的 `writeSet`。
- **流程遥测与数据源（U3）**：每阶段记录耗时/工具数/tokens（含 agy usage）/工具输出字符/被拒命令数；数据源固定为 `~/.dsh/cache/easydev/audit-events.jsonl`（`settlement` / `tool_io` / `wait_cycle`，其中 agy settlement 带 `tokens` / `toolKindCounts` / `deniedPermissionCount`）+ DSH 会话 `session.v4.jsonl.zstd` usage + agy usage；临时提取脚本交付前清理。

## 审查与修复

1. 送审前按基线核全变更（含未跟踪）与同版证据；归属不明先查不撤。
2. **盲审后主代理源码反证核查**：派修前按 [engineering.md#处理审查反馈](engineering.md#处理审查反馈) 做核查并剔除伪阳性；`P0/P1` 排除/降级/转风险仍须审查者核证，兼作者争议附证独立复核并前标“作者有争议、未关闭”。
3. **条件放行单轮收敛 vs 单次合并终审**：零 `P0/P1` 与验收缺口、仅剩满足 [条件放行](review.md#单次合并终审与条件放行) 的确定性局部 `P2` 时，按锚点原地修完、实测通过且主代理逐行核 `git diff` 零越界即**直接交付（免二轮终审，1 轮收敛）**；含 `P0/P1`、验收缺口或非条件放行 `P2` 时，按 [处理反馈](engineering.md#处理审查反馈) 成组修补验（满足同一 `writeSet` 局部修复 4 条件时优先用 `send_message(agent, message)` 复用原 `dev` 子代理以保留前缀缓存，否则新起 `delegate_dev`）后直走新实例 [单次合并终审](review.md#单次合并终审与条件放行)（免中间轮），仅存争议待原审降级/排除或高风险分阶段修时用原审中间复审（`agy` 路径默认用 `send_message` 复用原审会话，续审 message 附修复 diff 并沿用 `r≥2` 防漂移口径，仍 `bump r`，会话失效回退 `delegate_review(stage: "dev", specRef)`；清零仍须新实例终审）。续聊场景矩阵、续聊消息固定模板、C4 上下文上限与 D1 防续聊质量回退护栏统一见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)（唯一来源）。

- **处置与末轮（条件 → 动作）**：
  - 确认 P0/P1、未转残余风险的 P2（合 [审查标准 §3](review-bar.md#3-定级)（主代理仅定位分段读该节，免整份加载）条件者可由主代理记入残余风险后交付）、验收缺口 → 必关补验复审（合条件可条件放行）；末轮未关即停修报**未完成**（验收缺口可报**部分完成/待确认**）。
  - 首轮 P3 一次裁决与代码审条件放行只留一句摘要：P3 通道（常规高价值 P3 仅首轮、同类合并）与例外适用范围（`out-of-spec` 机器信号全轮次，显式精简/建议与设计阶段反膨胀例外仅首轮）见 [审查标准 §2 阻断门槛](review-bar.md#2-阻断门槛)，P3 一次裁决见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)，代码审条件放行见 [review.md#单次合并终审与条件放行](review.md#单次合并终审与条件放行)，定级以 [review-bar.md#3-定级](review-bar.md#3-定级) 为准。
  - 潜在 P0/P1 待验证风险 → 做一次最小确认（不占尝试）；末轮仍含即报**部分完成/待确认**，主代理自查发现的未确认次要线索按需单列。
  - 争议交用户；历史债不扩，按验收标态。
- **规格外形态冻结闸**：凡命中已定稿规格未定义的新输入形态（或审查标记 `specScope: "out-of-spec"`），禁止直接扩写实现分支，只能二选一：① 记入残余边界并更新文档后交付；② 暂停并向用户出选择题（退回规格简单实现 vs 扩规格继续收窄）。同一函数连续 2 轮审查冒出新形态反例时，强制暂停走选项 ②。

## 停止与受阻

- 缺材料/假设错/拆分不当先补证重拆，环境受阻报受阻并续无依赖工作，均不耗尝试。
- 末轮有待修即停报未完成，禁无复审机会修复；`d/2` 到顶按 [触顶裁决](design.md#收敛与施工闸)；`r/2` 耗尽若无 P0/P1/高风险/未验回归、仅剩局部 P2 或范围争议，浓缩选项交用户拍板（接受记遗留或定向补 1 轮），不默认整轮 `extend`；授权后 `ledger.py extend` 沿原账（上限 100）。
- 只读 `review`/`audit` 转修重分流，原审作修前证据不占轮（设计根因命中门控计 `d=1`，实现根因计 `r=1`）。无待修按 [完成边界](engineering.md#完成边界) 交付，不凑轮。
- DSH 子代理以宿主无诊断错误（`host_error` 或等价无诊断失败）结束时的恢复口径（与 `empty_reply`/`provider_transient` 共享 `1/1` `send_message` 预算、耗尽后按角色分档降级）统一见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)；`dev` 严禁重派新分片，不再沿用旧口径新起实例。

## 路径升降级与报告

风险扩大携证升级不刷预算。降级（`full→normal/quick`、`normal→quick`）须同满足：新证推翻原条件且目标全立、未指定原档、无未关必关项/高影响待验证风险/争议；仅减未发生流程不退已用轮。**能力降级≠流程降级**。

报告必含（逐项核销）：
- 状态、改动与验证（含文档校准）、生效模型深度与 `d/2`/`r/2`。
- 问题关闭：首轮 P3 一次裁决去向（采纳 / 不采纳 / 留待以后）按 [engineering.md#处理审查反馈](engineering.md#处理审查反馈) 列，通道、条数上限与例外适用范围见 [审查标准 §2 阻断门槛](review-bar.md#2-阻断门槛)；**主代理记入残余风险的 P2 必须在交付报告显式列出「改契约/扩范围的代价大于收益的理由 + 影响路径 + 绕过方式」**，不得一句“已记残余风险”带过。
- 多写附片边界与派发统计（>2.5× 披露）；启用设计补 [设计报告](design.md#报告)；仅升级/互换/适配释因；`agy` 按 [agy.md](agy.md) 报。
- **红绿证据分轨标注**：每条 bug fix 须写明「改前失败用例名/报错摘要 → 改后通过」，未保留改前失败记录的必须显式标为「仅事后补测」，禁止与红绿验证混写。
- **文档校准对照 `git diff --stat`**：收尾前对照实际 `git diff --stat`，凡最后一次文档编辑之后新增的行为/规则变化必须逐项核销或补写，禁止笼统写"文档已就地校准"。
- **任务清单收尾**：交付前批量 `easydev_todo(op:"update")` 清零已完成项；仍有 `awaiting_review` 项时宿主 `agent/turn-stopping` 闸门会自动注入提醒并让本轮续走一步（每会话每轮最多 1 次），收到即关闭或继续处理后再结束（见 [SKILL.md](../SKILL.md) 全程约束）；`wait_agent` 收尾的 `[easydev_todo]` 同步提醒含「进行中无分片：<ids>」分桶（`in_progress` 且无任何绑定分片），收到即补派分片、绑定 `todoId` 或关闭该项。
