# 设计、计划与多方案

只补会改实现的决策；已定直推。澄清见 [clarify](clarify.md#选项式澄清)。

## 深度选择与计划

- **局部/多步**：一句目标与验证，或简短行为/边界/依赖/验证；长任务落盘 `plan.md`（明路径、签名、步骤与预期，禁 TBD）。按可验收行为/稳定接口拆独立写片，明目标、依赖、写集与验证。
- **新行为/多方案**：目标/非目标与实质方案对比（[候选评审](#候选方案评审)）；跨模块重构/协议/迁移补契约、数据归属、兼容、失败恢复与阶段验收。
- **`demo`**：问题、最小方案、≤5 文件/≤200 行与结论；放 `demo/` 标 `throwaway` 用完清；转正重分流（已独立审且契约未变沿用 `d=1`，否则补审）。

## 启用门控

`full` 命中任一即启用独立设计，施工前产冻结且经独立审查的 `design.md`（外部终审设计豁免本门控，见 [设计者与隔离](#设计者与隔离)）：
- **跨边界**：跨 ≥2 具名包/服务，或越接口/协议/数据归属（同包多文件不算）。
- **公共契约/持久数据**：改对外 API/CLI/配置/事件 schema，或表结构/存储格式/存量语义。
- **多阶段施工 / 多方案**：≥2 独立验收阶段，或 ≥2 实质不同方案/要求候选对比。
- **高风险边界**：触 [高风险边界](triage.md#高风险边界) 且改行为/决策/数据流（注释/文案不触发）。

## 设计前外部调研（先查再设计）

按 `AGENTS.md` §1 触发外部调研；涉新能力、外部协议/第三方集成或技术选型且仓内无现成方案时（非涉密/禁外发仓），主代理在派发 `delegate_design` 前先派 1 轨轻量 `delegate_research`（3–5 次检索；宽主题走 `easyresearch` 多轨）核验是否已有成熟开源方案、标准库能力、维护状态与已知坑。

- **脱敏与边界**：按 `AGENTS.md` §4 与 [easyresearch SKILL](../../easyresearch/SKILL.md) 执行（仅通用技术问题，不带私有代码、内部路径、业务机密或凭据；查询渠道与只读边界见该技能）。
- **衔接落盘**：将调研证据摘要（结论、来源 URL、置信度与缺口）传入 `delegate_design` brief（必要时存任务目录 `research.md`），并在 `design.md` 的「复用/排除」写清采纳或排除成熟方案的理由、在「验证与风险」标注外部结论来源与置信度。
- **豁免**：涉密/禁外发仓、纯仓内既有模式局部调整或外部终审设计直接跳过，在报告中一句话说明跳过原因。

## 设计者与隔离

按 [模型配置](environment.md#模型与运行配置) 核 `designer`（`roles.design`，默认 `inherit` 走主代理路由；改配 `provider: "agy"` 时走 `agy acp` 适配器）；不可用按 [能力降级](workspace.md#能力降级与审查包) 停闸。前序 `design`/`demo` 落 `design.md` v1（已独立审计 `d=1`，否则补审）。走 [agy](agy.md) 时只按模板字段落盘不改写。隔离见 [review-bar](review-bar.md#审查角色)；`designer` 为非 `agy` 路径、`reasoningEffort` 为 `inherit` 且 `provider`/`model` 均 `inherit`（同主代理路由与深度；DSH 角色默认 `reasoningEffort` 为 `inherit`，若显式指定其他深度即不算同路由）时主代理可续施工（标「设计者=主代理」）。

**外部终审设计**：外部交付的设计方案视为已终审定稿，按风险归入 `normal` 或 `full`，豁免设计门控与 `d/2`，直接进入施工与内部独立代码审查（除非用户明确要求按 [设计审查](#设计审查与建议通道) 复审）。已有设计文件直接引用原文件不另存副本，仅文本传入时落盘为任务目录 `design.md`（首行 `外部终审设计｜来源: <来源>｜时间: <时间>`，不套用下方 `vN` 版本行）。施工前核对仓库现状；遇前提错误、契约冲突或不可行时立即停写回报，不擅自修改设计契约。

## 设计产物

送审前按 [分节落盘](workspace.md#任务目录与恢复) 写 `design.md`，首行 `版本: vN｜冻结时间: <时间>`（未完不填）；派发 `delegate_design` 时可传工作区内可选参数 `outputPath`（如 `scratch/<task-id>/design.md`），由宿主在结算前钩子将通过安全校验的输出直接原子落盘（`agy` 路径在 `wait_agent` 的 `agyResults[]` 顶置 `outputPath` 并返回精简摘要 `{ outputPath, bytes, sections, openQuestions, blockedQuestions, truncatedFields }`，DSH 路径通过 `[easydev_design_output]` 送达，避免长设计稿全文回灌主上下文）。**禁写逐行内部实现伪代码**，但面向轻量开发模型（Flash）必须锁死**声明式施工锚点**并分层隔离决策噪音：

- **顶部《冻结施工规格》（开发必读）**：① 摘要与唯一推荐方案（合计 ≤ 5 句，不在契约正文重复）；② 复用/排除与**显式非目标（`non_goals`：含不扩写的 `out-of-spec` 形态及禁加的未要求配置/包装层/埋点）**；③ **单一校验边界（`validation_boundary`，Parse, don't validate：指明唯一外部输入解析校验入口及下游内部信任区不变量，内部调用链禁叠加重复类型/空值防御与吞错 `try/catch`）**；④ **变更锚点清单（`change_manifest`：每文件一行，列精确路径、`modify|create|delete|verify_only` 动作、精确符号名与一句话职责；`verify_only` 显式列出受影响但保持不改的使用方）**；⑤ **详细契约（`design`）**：唯一放置复杂接口签名、数据结构、错误码字面量与语义、数据归属/不变量、可达失败恢复与兼容/迁移/回滚（不与 `change_manifest` 双写）；⑥ **闭合 E2E 测试计划（`test_plan`：用例硬配额 `budget`、走真实公开/集成入口的 `e2e_cases`、仅限测试层面的显式禁测清单 `do_not_test`）**；⑦ **未决问题（`open_questions`）**固定保留（无未决显式写“无”）；`decisions`/`risks`/`alternatives` 仅在有实质内容时填写（JSON 路径无则填 `[]`，DSH 原文路径可省略；`risks` 仅限真实可达入口，允许空列表、禁凑理论极端风险；多方案选型任务必写 `alternatives`）。设计审非核心 P2 的施工期核销项由审后 `construction-notes.md` 承接（见 [设计审查与建议通道](#设计审查与建议通道)）。
- **产物体量与实测来源（A4/D2）**：不设下限，软上限为**局部改动 ≤ 8 KB、`full` 任务 ≤ 16 KB**（超限在摘要末尾一句说明原因，不硬拒；宿主自动超限告警统一按 16 KB 兜底，局部 8 KB 由提示词与 A3 预检把关）；唯一顶层 `## 冻结施工规格` 块（已排除备选方案置于文末附录），每事实只写一次，禁重复顶层标题（渲染器生成的 `## 冻结施工规格`/`### 摘要` 等不得在 `design` 字段内重复出现）、禁复述 `references/*.md` 已有散文；必填「**实测数据（命令/来源）**」——任何数字（字节/行数/数量/耗时）须附实测命令或 `file:line` 来源，**禁估算**。
- **底部附录（开发忽略）**：`alternatives`（已排除备选方案）统一沉入文末 `## 附录：已排除备选方案（施工忽略，严禁实现）`（或独立存 `design.decisions.md`），防备选方案污染开发上下文。
- `v1` 送审前自检未改调用方（核 `verify_only`）、单一校验边界、最坏可达失败恢复、边界/并发与 E2E 验收可测性；并按 [full.md#full 编排](full.md#full-编排) 的 A3 做**设计前零成本机械预检**（字节/阈值、`change_manifest` 路径存在、测试与符号锚点对照仓库现状），不一致先退修再送审。

首次 `v1`，实质改动递增 `v(N+1)` 重审（旧版存 `design.vN.md`）；免重审微调限补上下文或纠事实错，禁改契约/验收/失败路径/数据归属。

## 设计审查与建议通道

独立实例（`delegate_review` 传 `stage: "design"`，使用 `roles.designReview` 模型；传 `specRef` 时 `stage` 必填，不可省略且切勿对 `standaloneReview` 实例 `send_message` 企图获取过审指纹）按 [review-bar.md](review-bar.md) 定级与 [review.md](review.md) 流程（含强度选择）做设计方向只读审。送审 `specRef` 须用**工作区内路径**（送审路径与 G4 指纹键口径见 [收敛与施工闸](#收敛与施工闸)）。

- **设计审范围与收口**：导航重点为 ① 验收覆盖；② 公共契约与持久数据兼容；③ 可达失败恢复；④ 未改调用方（`verify_only`）遗漏；⑤ 反膨胀删减——**导航重点而非范围上限**，并须同时按 [review-bar.md](review-bar.md) 核安全边界与护栏脱敏、`non_goals`、`validation_boundary`、`test_plan` 闭合与 `open_questions` 清零。审查者侧收口条件（覆盖账每行证据位置或**显式未覆盖因**、疑似 P0/P1 追至确认或排除、**不得以未排除的潜在 P0/P1 或未裁决 `open_questions`/`blockedQuestions` 作为通过结论**、达到软检查点仍未闭环时**停止扩散新搜索面**、**审查者不得自行 `interrupt_agent`**〔由主代理决定〕）统一见 [review.md#1-范围与覆盖账](review.md#1-范围与覆盖账)。主代理派设计审时随 brief 附**纯事实锚点包**（既有文件路径/符号/行号范围、调研来源与客观事实），**禁附作者自评**、自辩理由或上轮评分，并声明锚点包**不构成**审查范围上限。DSH 设计审以 `host_error`（或等价无诊断失败）结束时的恢复口径统一见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)。
- **硬约束与反膨胀把关**：遵 [阻断门槛](review-bar.md#2-阻断门槛)；不满足门槛的内部实现细节默认静默不报（仅潜在 P0/P1 记待验证风险）。若设计含内部信任区重复防御校验、未要求的配置开关/兼容层/埋点、不可达风险缓解，或违背 E2E 原则的白盒碎片测试计划，审查者须按 [review-bar 设计阶段反膨胀例外](review-bar.md#5-明确不报) 在开闸前以 P3 `category: "simplification"` 列出删减建议（防过度防御流入施工期）；该例外仅在首轮设计审输出，主代理按下方首轮 P3 一次裁决处理，非阻断（构成 E2E 缺陷/验收缺口按 §4 正常定级）。
- **首轮 P3 建议通道在 design.md 的落地（R1）**：首轮设计审（`d=1`）的 P3 条件、条数上限与各例外适用范围以 [review-bar.md §2 阻断门槛](review-bar.md#2-阻断门槛) 首轮 P3 建议通道为准；仅含非阻断 P3 **且无需补写 `design.md`** 时一律给 `approve` 且绝不触发新一轮审查，`summary` 不需要 `[条件放行]` 前缀。主代理对每条 P3 的**一次裁决**（采纳 / 不采纳 / 留待以后并记理由，落 `findings.md` 与最终报告）统一见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)。**设计稿特例**：无必修项时裁决采纳的 P3 默认记遗留（不触发新一轮审查），仅**代码文件**的注释/文案类零行为改动可直接改并由主代理逐行核 `git diff` 确认零行为变化后交付——**`design.md` 任何字节改动都会触发 G4 `sha256` 失效，不适用直接改**（需改冻结条款走下方条件放行补丁 + 快速续审或升版重审；不改冻结条款的施工提示走 `construction-notes.md`）。
- **增量复审（`d≥2`）**：**两路径默认续原审**——`agy` 路径对上轮审查 `runId`（或 `name`）调 `send_message` 续审，**DSH 路径对上轮设计审子代理**调 `send_message` 续审（仍计 `d` 轮、建账路径仍 `bump d`；仅当 Host 不可续/会话失效、方案整体转向或触发下方「重审前置」时才新起 `delegate_review(stage: "design")`）；**同会话续审**可免重列首轮完整四列覆盖账矩阵，但仍须列本轮核验范围、沿用上轮未改范围的依据与未覆盖处，新起实例不免；默认不联网（审查角色——DSH designReview 与 `agy` 路径——**仅支持 `web_search`** 公共只读检索，**无 `web_fetch`/网页正文抓取**，需抓正文先走 `delegate_research`；非必需不主动联网），除修订引入新的外部协议/依赖需核一手依据；附 `v(N-1)→vN` 修订摘要与上轮必关项，只核销旧必关项及修订回归，未改章节仅新报漏网 P0/P1，不新增任何 P2/P3（仅保留本轮新暴露且未被上轮裁决的 `out-of-spec` 机器信号），P3 禁令与裁决口径见 [review-bar.md#3-定级](review-bar.md#3-定级) 与 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)，严禁以下沉施工清单名义回写已审 `design.md`。
- **条件放行（补写后须快速续审，计 1 轮 d）**：方案方向可行、无 `P0/P1` 时，剩余缺锚点、边界补注或按首轮 P3 通道采纳的过度防御删减只要属于确定无歧义补丁，审查者直接给核验条件标**「条件放行」**（该类补丁仅需续审刷新指纹、无需升版；**本轮须输出阻断态**：`agy` 给 `verdict: "revise"` 且 `summary` 以 `[条件放行]` 起头并列精确补丁锚点，DSH 末行给 `EASYDEV_DESIGN_VERDICT: reject`；补写并 1 次快速续审零偏离后才给不带 `[条件放行]` 前缀的 `approve`，续审轮 `summary` 不要以 `[条件放行]` 起头，否则被 fail-closed 判 `conditional_pass`，DSH 续审回复首行同样不要以 `[条件放行]` 起头）；主代理补写冻结并核对零偏离后，必须经 1 次快速续审（优先对上轮设计审 `send_message`，不可续则 `delegate_review(stage: "design", specRef)`）核对补丁零偏离并刷新 G4 `sha256` 指纹，方可过 `delegate_dev(specRef)`；该续审计 1 轮 `d`（`bump d`）。补丁写回 `design.md` 后磁盘 `sha256` 变化，旧过审指纹自动失效；条件放行轮本身记 `rejected`（`agy` 结算对 `verdict: "approve"` 且 `summary` 以 `[条件放行]` 起头的载荷 fail-closed 判 `conditional_pass`；DSH 路径同样 fail-closed：DSH 设计审回复首行以 `[条件放行]` 起头而末行给 `approve` 的，结算按不通过记 `conditional_pass`），故补丁前或续审前直派 `delegate_dev(specRef)` 走 `SPEC_NOT_APPROVED`，已过审规格事后被改走 `SPEC_MODIFIED_AFTER_REVIEW`；默认 `defaultDesignRounds=2` 时初审 d=1 + 续审 d=2 收口且余量 0，预算不足按 `d/2` 触顶裁决；初次审查无需补丁且未改写 `design.md` 时 d=1 直接开闸；DSH 续审（含 `d≥2` 与条件放行）brief 须重申末行 `EASYDEV_DESIGN_VERDICT: approve|reject`；涉方案转向、公共契约重设或实质分歧仍升版重审；无主代理自签豁免。
- **`construction-notes.md` 严格边界（R3）**：设计审非核心 P2 的 `findings` 逐条转写（位置、证据与最小核验方式）与主代理采纳的 P3 中**不改变 `design.md` 任何冻结条款**的施工期执行提示落盘任务目录 `construction-notes.md`，仅此两类白名单，**严禁**写入删减类覆盖（不要实现 `design.md` 某条）或声明「与 `design.md` 冲突时以 `construction-notes.md` 为准」；凡涉及 `design.md` 条款变更（`design` 的契约签名/配置项、`change_manifest` 的施工锚点、`non_goals`、`test_plan` 的 `budget`/`e2e_cases`/`do_not_test`、公共契约、验收、失败路径、数据归属）一律以 `design.md` 为准，走条件放行补丁 + 快速续审刷新指纹（计 1 轮 `d`）或 `v(N+1)` 升版重审；派发 `delegate_dev` 与 `delegate_review(stage: "dev")` 时 brief 均附 `construction-notes.md` 路径（与规格同落工作区内），代码审仅用它核验施工期核销项是否落实，不得将 `construction-notes.md` 当冻结验收基准或 `out-of-spec` 形态基准。

## 候选方案评审

≥2 实质不同方案或要求候选对比时于设计审查前启用：候选作者按 `designer` 配置且互不可见，冻结 `C1/C2...`（不写实现）；独立 `reviewer` 评估，主代理定权重择优，报采纳/弃因、吸收点与未覆盖风险。

**账内分配**（仅计审，重写不计轮）：纯 `design`/`plan` ≤2 轮；`full` 占 `d/2` 默认 2 轮（初审 + 至多一次续审；初审无需改动则只用 1 轮）；上限以 `ledger.py --d-max <defaultDesignRounds>` 为准；`quick`/`normal` ≤1 轮（要求可 2 轮），转 `full` 计 `d/2`。施工期 `d/2` 不足不挤 `r/2`，停施工交用户。

## 收敛与施工闸

- **开闸**：确认 P0/P1 与验收缺口全关，且 **`open_questions` 已全部裁决清零并转入冻结契约或 `non_goals`**（严禁携带未决疑问下发开发角色自行猜测）后开闸；牵动契约/持久数据/安全或产品支持并发的缺陷按 P1 阻断，其余非核心 P2 落盘任务目录 `construction-notes.md` 施工期核销（见 [设计审查与建议通道](#设计审查与建议通道)）；首轮 P3 放行。受阻轮不算关闭，未独立审查禁开闸。开闸同时核对 `design.md` 已由独立设计审（`delegate_review(stage: "design", specRef)`）过审并记录当前 `sha256` 指纹：`full` 施工的 `delegate_dev(specRef)` 以该指纹为准，规格升版 `v(N+1)` 或条件放行补丁改写后须升版重审/快速续审（均计 1 轮 `d`，续审计 `bump d`）刷新指纹，未刷新返回 `SPEC_NOT_APPROVED` / `SPEC_MODIFIED_AFTER_REVIEW`；无主代理自签豁免，外部终审设计免设计审（`delegate_dev` 不传 `specRef` 走 brief 正文，确需传则先经一次快速确认审）。
- **G4 校验与设计审记录值（唯一来源）**：`delegate_dev(specRef)` 在快照与占槽前校验本会话 `delegate_review(stage: "design", specRef)` 的设计过审记录存在、`status: "approved"` 且当前磁盘 `sha256` 与过审指纹一致，不满足按四失败码拒绝：未过审（含条件放行轮记 `rejected`）返回 `SPEC_NOT_APPROVED`、过审后被静默改写返回 `SPEC_MODIFIED_AFTER_REVIEW`、文件缺失/目录/超 2 MiB 返回 `SPEC_FILE_UNREADABLE`、敏感路径返回 `SENSITIVE_PATH`（无 `specRef` 路径零影响）；`SPEC_NOT_APPROVED` 括号内仅附白名单化失败原因。设计审记录（`delegate_review(stage: "design", specRef)`）：审中文件被改/删 → `status: "rejected"` 且 `verdict: "modified_during_review"`（最高优先，可盖过 approve 标记）；否则仅 `status === "completed"` 才写记录（失败/取消/超时不写）；`completed` 且未通过 → `status: "rejected"`，`agy` 路径 `verdict` 存原 `structured.value.verdict` 字符串（如 `revise` / `block` / `insufficient_evidence`，或 `blockedQuestions` 非空时的 `approve`），`verdict === "approve"` 但 `summary` 以 `[条件放行]` 起头时 fail-closed 记 `verdict: "conditional_pass"`，或 `null`（残缺/未解析 JSON），DSH 路径 `verdict` 取 `reject` / `conditional_pass` / `missing_verdict` / `invalid_verdict` / `duplicate_verdict`；两路径仅以下过审判据写 `approved` 指纹：`agy` 为 `status: "completed"`、`structured.ok === true`、`structured.shape?.ok === true`、`structured.value.verdict === "approve"`、`blockedQuestions` 为空且 `summary` 不以 `[条件放行]` 起头，DSH 为 `status: "completed"`、审中文件未变且最终回复最后非空行唯一 `EASYDEV_DESIGN_VERDICT: approve`（回复首行以 `[条件放行]` 起头而末行给 `approve` 的按不通过记 `conditional_pass`）。
- **`d/2` 触顶裁决**：耗尽仍有未决必关项即停，默认不建议同口径 `extend`，浓缩分歧选项交用户拍板冻结开闸（经授权补轮/extend 后必要时补 1 轮确认，优先用 `send_message` 续审，两路径均可续原审）。
- **用户裁决开闸（R4，不传 `specRef`）**：当 `d/2` 耗尽、用户拍板直接冻结开闸且未授权 `extend` 补审刷新指纹时，不修改 Host、不新增主代理自签豁免接口：`delegate_dev` **不传 `specRef`**（`writeSet` 照传），brief 中提供冻结规格路径、关键锚点与等价施工停写约束，并显式标明「**用户裁决开闸，未经 G4**」；后续 `r/2` 代码审查照常执行。不传 `specRef` 时冻结规格仍必须对 `dev` 可读：若规格位于 `dev` 的 `cwd` 工作区之外，主代理须先**字节不变**复制到工作区内（如 `scratch/<task-id>/design.md`，保持版本行与 `sha256` 不变，交付前清理或 `.gitignore` 忽略），或将顶部《冻结施工规格》必读正文完整内联进 brief，brief 仅传工作区内路径。根因：`agy` 权限策略拒绝任何 `cwd` 外读取（`path_outside_workspace`）并立即结算为不可续聊的 `AGY_TOOL_DENIED`；后续 `delegate_review(stage: "dev")` 复用同一工作区内路径。
- **送审路径与指纹键（G4）**：设计审、续审、施工与代码审共用**同一条工作区内路径**；`design.md` 若落在工作区外（任务目录默认可能在工作区外），须先**字节不变**复制到工作区内再送审（如 `scratch/<task-id>/design.md`，保持版本行，交付前清理或 `.gitignore` 忽略）。G4 过审记录按「会话 + 规范路径键（`canonicalKey`）」存取并校验磁盘 `sha256`：**跨路径副本不命中过审记录**（即使字节完全相同），须在新路径重做一次设计审（或对上轮审查续审）才可派发。
- **`specRef` 作用域（R5）**：`delegate_dev` 的 `specRef` 四分支（唯一受 G4 `precheckSpecApproval` 约束）：① 内部设计审 `approved` 且磁盘 `sha256` 指纹有效 → **必传 `specRef`**；② 外部终审设计 → **不传 `specRef`**（走工作区内路径或 brief 正文，确需传则先经 1 次快速确认审）；③ `d/2` 触顶用户裁决开闸 → **不传 `specRef`**（按上方工作区内字节不变副本路径或完整内联 + 等价停写约束）；④ 未过设计审的计划/设计（含 `normal` 路径 `plan.md` 或局部设计）→ **放 brief 正文、不传 `specRef`**（`writeSet` 按需照传）。`delegate_review` 的 `specRef` 规则（不受 G4 `precheckSpecApproval` 约束）：`stage: "design"` **必传 `specRef`**（G4 过审记录写入与指纹结算路径，`agy` 路径须位于工作区内）；`stage: "dev"` 工作区内照传 `specRef`（注入冻结基准头并启用 `outOfSpecCount` 机器计数），工作区外且走 `agy` 路径则不传工作区外原路径（防前置 `INVALID_ARGS`），改传按上方复制到工作区内的字节不变副本路径。
- **重审前置**：契约不可行或施工审出设计根因，停写关闸升版重审（升版后旧过审指纹自动失效，重审通过即刷新）；余 `r<2` 不单开重审，报“设计契约缺陷导致未完成”；重开闸后终版须完整施工审。升 `full` 命中门控先停写过闸。

## 报告

补设计状态：启用/门控项（或不启用因）、设计者与模型/深度、`d/2` 消耗、冻结版本与时间、关闭/施工期核销项与 P3 一次裁决去向（采纳 / 不采纳 / 留待以后）、施工闸判定；外部终审设计仅填「沿用外部终审设计（来源/时间），免设计审」（免填设计者与模型）。
