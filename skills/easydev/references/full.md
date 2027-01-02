# full 编排与闭环

目录：[full 编排](#full-编排) · [审查预算](#审查预算) · [账本与交接](#账本与交接) · [审查与修复](#审查与修复) · [停止与受阻](#停止与受阻) · [路径升降级与报告](#路径升降级与报告)

分流、normal 与尝试预算见 [triage](triage.md)。

## full 编排

流程：明验收（缺边界走 [clarify](clarify.md#深度追问按需触发)）与基线 → 门控设计（[design.md](design.md)，外部终审设计跳过）→ 并发开发验证与文档校准 → 冻结 → 独立并发审 → 核实修复 → 终审（有修兼复审，无修首审即终审）→ 交付。只读 `R`、写片 `W`、初审 `Rev` 与验证批 `V` 按 [parallel.md](parallel.md#并行执行) 并发（高风险过质量闸用独立工作树）。

- **按阶段按需加载（禁开局通读）**：建账/分派仅读本页、[triage.md](triage.md) 与 [roles.md](roles.md)（调 `easydev_get_config` 核配置，遇路由/异常补读 [environment.md](environment.md)）；命中设计门控读 [design.md](design.md)；施工/验证读 [engineering.md](engineering.md)（纯委派开发仅指引 `developer` 读）；按需加载 [clarify.md](clarify.md)、[parallel.md](parallel.md)、[agy.md](agy.md)、[workspace.md](workspace.md)。

开工按 [environment](environment.md#模型与运行配置) 读预算后 `ledger.py init --dir <任务目录> --d-max <defaultDesignRounds> --r-max <defaultReviewRounds>` 建账（`normal` 升级续已用轮见 [triage](triage.md#normal-流程)），开审前 `bump d|r`、候选修 `bump attempt --issue <号>`；受阻不退；到顶退出 `3` 仅输出单行 JSON。同快照并发审只 `bump r` 1 次。

- **角色与派审**：写入者见 [triage](triage.md#角色与写入者)。派 `delegate_design` 前，若任务跨 ≥3 个无共享状态的独立子系统/独立缺陷主题（不论总文件数），主代理须先做主题分流：根因唯一确定且不改公共契约/并发状态机的局部修补免重设计直入写片（红测 + 独立审兜底），需过闸子项按独立变更边界拆 3–5 KB 轻量契约稿并发派发（见 [design.md#设计产物](design.md#设计产物)）。派发时主代理先跑只读度量，把**实测事实包**（字节预算、测试断言锚点、相关符号引用）写入 brief（A2），要求设计稿数字均附实测来源、禁估算；送设计审前做**零成本机械预检**（A3：核字节/阈值、`change_manifest` 路径与测试/符号锚点，不一致先退修不耗 `d` 轮），送审 brief 附**纯事实锚点包**、**禁附作者自评**（见 [design.md#设计审查与建议通道](design.md#设计审查与建议通道)）。委派 `delegate_dev` 按 [design.md#收敛与施工闸](design.md#收敛与施工闸) 决定是否传 `specRef`（有 `construction-notes.md` 一并附路径），并按 `change_manifest` 将生产/文档/共享测试 harness 及受影响普通测试路径显式并入 `writeSet`（设计锁 What=`acceptance`、施工定 How；`writeSet` 唯一真源与红测排除见 [roles.md#开发角色](roles.md#开发角色)，红测前置与测试纪律见 [engineering.md#测试硬约束与选择](engineering.md#测试硬约束与选择)）。派 `delegate_review` 施工/终审必传 `stage: "dev"`、`specRef` 与已声明非空 `dependsOn` 的清单内既有 `todoId`（缺失返 `REVIEW_DEPENDS_ON_REQUIRED`）；DSH 路径在 brief 传 [review-bar.md](review-bar.md) 与 [review.md](review.md) 路径，`agy` 自动注入 `review-bar`，主代理免整份预载（需查定级仅 `grep` 定位 `## 3. 定级` 分段读）；代码施工审高风险最低「深」。审查 diff 由 Host 自动脱敏捕获，降级补盘须落在工作区内（捕获口径见 [roles.md](roles.md)，落盘边界见 [agy.md#权限与执行边界](agy.md#权限与执行边界)）。
- **`specRef` 过审门禁（G4，零绕过）**：`delegate_dev(specRef)` 强制校验本会话 `delegate_review(stage: "design", specRef)` 已 `approved` 且磁盘 `sha256` 未变（两路径均优先 `send_message` 续原审，条件放行补丁须先补写并快速续审刷新指纹，无主代理自签豁免），四失败码与完整状态机见 [design.md#收敛与施工闸](design.md#收敛与施工闸)。
- **审查时机**：命中门控先过 [施工闸](design.md#收敛与施工闸)；实施完优先分片并发初审；高风险公共契约被下游依赖前可阶段增量审。非条件放行项全修完冻结终版须新实例走 [单次合并终审](review.md#单次合并终审与条件放行)。

## 审查预算

设计审 `d/2`（含设计审、候选评审、升版重审）；施工审 `r/2`（含阶段增量、初审、复审、终审）。两本账互不占、不退；上限非目标。**按产物分账**：只读评估/审计报告与后续施工规格不得混占同一 `d` 轮，通过 `ledger.py bump d --scope <产物>`（如 `audit-report` vs `impl-spec`）独立计次；送设计审前由宿主自动跑机械预检（路径/符号缺失返 `DESIGN_PRECHECK_FAILED`，不耗 `d` 轮）。初/终审留 2 轮，阶段增量 `max(0, r上限-2-已用r)`；终审对照不占轮；以 `ledger.py` 为准。

## 账本与交接

用 `scripts/ledger.py` 在 [任务目录](workspace.md#任务目录与恢复) 维 `ledger.json`（默认单行，`--verbose` 全量）。交接附账本与 `notes.md` 摘要（目标/验收/范围/授权、基线改动、阶段/模型深度/设计版、`d/2`/`r/2`/尝试余量/规模、问题状态与下一步；交接真源 C1 与产物清单见 [workspace.md#任务目录与恢复](workspace.md#任务目录与恢复)）；子代理交接标 `角色` 附 [roles.md](roles.md)（`full` 审附 `review.md`）、验收/范围/授权/契约/基线/证据/未决项，并行片补写集，复审补上轮版、修复 diff 与问题号。

- **精简重复输入（C3）**：设计稿、CHANGELOG、审查报告与交付报告互不复制大段；审查结果只留 verdict/findings/证据锚点，主代理不整段回灌。
- **等待期并行只读准备（A5）**：`wait_agent` 等待期主代理仅做只读准备（校验文档锚点/字节预算/版本断言、备终验命令、起草交付骨架与 `notes.md`），不碰 `dev` 的 `writeSet`。
- **流程遥测（U3）**：每阶段记录耗时/工具数/tokens（含 agy usage）/工具输出字符/被拒命令数，数据源固定为 `~/.dsh/cache/easydev/audit-events.jsonl`（`settlement`/`tool_io`/`wait_cycle`）+ 会话 usage；临时脚本交付前清理。

## 审查与修复

1. 送审前按基线核全变更（含未跟踪）与同版证据；归属不明先查不撤。
2. **盲审后主代理源码反证核查**：派修前按 [engineering.md#处理审查反馈](engineering.md#处理审查反馈) 剔除伪阳性；`P0/P1` 排除/降级/转风险仍须审查者核证，兼作者争议附证独立复核并前标“作者有争议、未关闭”。
3. **条件放行单轮收敛 vs 单次合并终审**：零 `P0/P1` 与验收缺口、仅剩满足 [条件放行](review.md#单次合并终审与条件放行) 的局部 `P2` 时，按锚点修完实测零越界直交（免二轮终审）；含必关项时成组修补验（合 4 条件优先 `send_message` 复用原 `dev`，续聊矩阵/模板/C4/D1 统一见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)），修完直走新实例 [单次合并终审](review.md#单次合并终审与条件放行)（仅争议待原审核证或高风险分阶段修时用原审中间续审，清零仍须新实例终审）。

- **处置与末轮**：
  - 确认 P0/P1、未转残余风险的 P2（合 [review-bar.md#3-定级](review-bar.md#3-定级) 可由主代理记残余风险后交付）、验收缺口 → 必关补验复审；末轮未关即停修报**未完成**（验收缺口可报**部分完成/待确认**）。
  - 首轮 P3（含 `out-of-spec`、显式精简与设计阶段反膨胀例外）不阻断、一次裁决不触发新审，口径见 [review-bar.md#2-阻断门槛](review-bar.md#2-阻断门槛) 与 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)。
  - 潜在 P0/P1 待验证风险 → 做一次最小确认（不占尝试）；末轮仍含报**部分完成/待确认**。争议交用户；历史债不扩。
- **规格外形态冻结闸**：命中已定稿规格未定义的新输入形态（或 `specScope: "out-of-spec"`），禁直接扩写实现分支，只能二选一：① 记入残余边界并更新文档后交付；② 暂停出选择题（退回规格简单实现 vs 扩规格收窄）。同一函数连续 2 轮审查冒出新形态反例时，强制暂停走 ②。

## 停止与受阻

- 缺材料/假设错/拆分不当先补证重拆，环境受阻报受阻并续无依赖工作，均不耗尝试。
- 末轮有待修即停报未完成，禁无复审机会修复；`d/2` 到顶走 [触顶裁决](design.md#收敛与施工闸)；`r/2` 耗尽若无 P0/P1/高风险/未验回归、仅剩局部 P2 或范围争议，浓缩选项交用户拍板（接受记遗留或定向补 1 轮），不默认整轮 `extend`；授权后 `ledger.py extend` 沿原账（上限 100）。
- 只读 `review`/`audit` 转修重分流，原审作修前证据不占轮（设计根因命中门控计 `d=1`，实现根因计 `r=1`）。无待修按 [完成边界](engineering.md#完成边界) 交付，不凑轮。
- DSH 子代理以 `empty_reply`/`provider_transient`/`host_error` 结束时，严禁直接重派新分片（`dev` 耗尽严禁重派），恢复预算与按角色降级口径统一见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)。

## 路径升降级与报告

风险扩大携证升级不刷预算。降级（`full→normal/quick`、`normal→quick`）须同满足：新证推翻原条件且目标全立、未指定原档、无未关必关项/高影响待验证风险/争议；仅减未发生流程不退已用轮。**能力降级≠流程降级**。

报告必含（逐项核销）：
- 状态、改动与验证（含文档校准）、生效模型深度与 `d/2`/`r/2`。
- 问题关闭：首轮 P3 一次裁决去向（见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)）；**记入残余风险的 P2 须显式列「改契约/扩范围代价大于收益的理由 + 影响路径 + 绕过方式」**，不得一句带过。
- 多写附片边界与派发统计（>2.5× 披露）；启用设计补 [设计报告](design.md#报告)；仅升级/互换/适配释因；`agy` 按 [agy.md](agy.md) 报。
- **红绿证据分轨标注**：每条 bug fix 写明「改前失败用例名/报错摘要 → 改后通过」，未留改前失败记录须标「仅事后补测」，禁混写。
- **文档校准对照 `git diff --stat`**：收尾对照实际 `git diff --stat`，最后一次文档编辑之后新增的行为/规则变化须逐项核销或补写，禁笼统写"文档已就地校准"。
- **任务清单收尾**：交付前批量 `easydev_todo(op:"update")` 清零已完成项；遇 `agent/turn-stopping` 提醒或 `wait_agent`「进行中无分片」提醒按 [roles.md#待决策闭环](roles.md#待决策闭环) 关闭或补派后再结束。
