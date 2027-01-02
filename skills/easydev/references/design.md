# 设计、计划与多方案

目录：[深度与门控](#深度选择与计划) · [设计前调研](#设计前外部调研先查再设计) · [设计者与隔离](#设计者与隔离) · [设计产物](#设计产物) · [设计审查](#设计审查与建议通道) · [候选评审](#候选方案评审) · [收敛与施工闸](#收敛与施工闸) · [报告](#报告)

只补会改实现的决策；已定直推。澄清见 [clarify](clarify.md#选项式澄清)。

## 深度选择与计划

- **局部/多步**：一句目标与验证，或简短行为/边界/依赖/验证；长任务落盘 `plan.md`（明路径、签名、步骤与预期，禁 TBD）。按可验收行为/稳定接口拆独立写片，明目标、依赖、写集与验证。
- **新行为/多方案**：目标/非目标与实质方案对比（[候选评审](#候选方案评审)）；跨模块重构/协议/迁移补契约、数据归属、兼容、失败恢复与阶段验收。
- **`demo`**：问题、最小方案、≤5 文件/≤200 行与结论；放 `demo/` 标 `throwaway` 用完清；转正重分流（已独立审且契约未变沿用 `d=1`，否则补审）。

## 启用门控

`full` 命中任一即启用独立设计，施工前产冻结且经独立审查的 `design.md`（外部终审设计豁免，见 [设计者与隔离](#设计者与隔离)）：
- **跨边界**：跨 ≥2 具名包/服务，或越接口/协议/数据归属（同包多文件不算）。
- **公共契约/持久数据**：改对外 API/CLI/配置/事件 schema，或表结构/存储格式/存量语义。
- **多阶段施工 / 多方案**：≥2 独立验收阶段，或 ≥2 实质不同方案/要求候选对比。
- **高风险边界**：触 [高风险边界](triage.md#高风险边界) 且改行为/决策/数据流（注释/文案不触发）。

**设计产物双档位**：
- **轻量契约稿（One-Pager / Contract Delta，目标 2–6 KB）**：适用根因明确的高风险缺陷修复、安全加固、单模块增量增强；用 7 必填字段 + 按需 `validation_boundary`，默认不填 `decisions`/`risks`/`alternatives`。
- **完整架构稿（Full Design，目标 6–12 KB）**：仅适用新子系统、跨服务公共契约/持久化迁移、多方案选型。

## 设计前外部调研（先查再设计）

按 `AGENTS.md` §1 触发外部调研；涉新能力、外部协议/第三方集成或技术选型且仓内无现成方案时（非涉密/禁外发仓），主代理在派发 `delegate_design` 前先派 1 轨轻量 `delegate_research`（3–5 次检索；宽主题走 `easyresearch` 多轨）核验成熟开源方案、标准库能力、维护状态与已知坑。

- **脱敏与边界**：按 `AGENTS.md` §4 与 [easyresearch SKILL](../../easyresearch/SKILL.md) 执行（仅通用技术问题，禁带私有代码、内部路径、机密或凭据）。
- **衔接落盘**：将调研证据摘要（结论、来源 URL、置信度与缺口）传入 `delegate_design` brief（必要时存任务目录 `research.md`），在 `design.md`「复用/排除」写清采纳或排除理由、「验证与风险」标注来源与置信度。
- **豁免**：涉密/禁外发仓、纯仓内既有模式局部调整或外部终审设计直接跳过，报告一句说明原因。

## 设计者与隔离

按 [模型配置](environment.md#模型与运行配置) 核 `designer`（`roles.design`，默认 `inherit`；改配 `provider: "agy"` 走 `agy acp`）；不可用按 [能力降级](workspace.md#能力降级与审查包) 停闸。前序 `design`/`demo` 落 `design.md` v1（已独立审计 `d=1`，否则补审）。走 [agy](agy.md) 只按模板字段落盘不改写。隔离见 [review-bar](review-bar.md#审查角色)；`designer` 非 `agy` 且 `provider`/`model`/`reasoningEffort` 全 `inherit`（同主代理路由与深度）时主代理可续施工（标「设计者=主代理」）。

**外部终审设计**：外部交付方案视为已终审定稿，按风险归入 `normal`/`full`，豁免设计门控与 `d/2`，直进施工与内部独立代码审（除非用户要求按 [设计审查](#设计审查与建议通道) 复审）。已有设计文件直接引用不另存副本，仅文本传入时落任务目录 `design.md`（首行 `外部终审设计｜来源: <来源>｜时间: <时间>`，不套 `vN` 行）。施工前核对仓库现状；遇前提错、契约冲突或不可行立即停写回报，禁擅改契约。

## 设计产物

送审前按 [分节落盘](workspace.md#任务目录与恢复) 写 `design.md`，首行 `版本: vN｜冻结时间: <时间>`（未完不填）；派 `delegate_design` 可传工作区内 `outputPath`（如 `scratch/<task-id>/design.md`），由宿主结算前原子落盘（`agy` 顶置 `outputPath` 并返精简摘要 `{ outputPath, bytes, sections, openQuestions, blockedQuestions, truncatedFields }`，DSH 经 `[easydev_design_output]` 送达）。执行者具仓内读写与红绿单测闭环：**禁写逐行内部实现伪代码、局部守卫表达式、正则字面量或变相测试清单**，只锁死契约层锚点并分层隔离决策噪音：

- **顶部《冻结施工规格》（开发必读，7 必填 + 6 按需，空可选节不渲染空壳节）**：
  - **7 必填**：`title`、`summary`（≤3 句 / 180 字，含方案定调，不在正文重复）、`non_goals`（≤5 条×50 字：含不扩写的 `out-of-spec` 形态及禁加的未要求配置/包装层/埋点）、`change_manifest`（每文件一行：精确路径、`modify|create|delete|verify_only`、精确符号名与 ≤50 字职责；仅列生产/配置/文档及共享测试 harness，多模块标明写片分组；`verify_only` 列受影响但不改的使用方）、`design`（1,000–2,500 字：唯一放复杂签名、数据结构、错误码字面量与语义、数据归属/不变量、可达失败恢复与兼容/迁移/回滚，不与 `change_manifest` 双写）、`acceptance`（1–5 条×≤100 字可观测外部行为/边界不变量，禁写用例表与测试文件名，禁另设测试计划章节）、`open_questions`（固定保留，无则显式写“无”）。
  - **6 按需**（空不渲染空壳节）：`recommendation`（单方案可并入 `summary` 省略）、`validation_boundary`（≤2 句 / 150 字，仅外部不可信输入或跨信任边界时填：指明唯一解析校验入口与内部信任区不变量，禁叠加重复守卫与吞错 `try/catch`）、`decisions`（≤3 条、单条 ≤100 字，仅非显而易见权衡或偏离原计划决定，禁藏进 `alternatives`）、`risks`（≤3 条，仅未消除的真实可达高影响风险，禁凑理论风险）、`alternatives`（仅多方案选型必填）、`references`（仅外部 URL 或 `.md` 等跨文档依据，代码锚点放 `change_manifest`/`design`）。施工期核销非核心 P2 由 `construction-notes.md` 承接。
- **产物体量、拆稿与实测来源（A4/D2）**：常规目标 **2–6 KB（轻量）/ 6–12 KB（完整）**；宿主分级（仅作用于 `delegate_design` 自动落盘，附 Top-3 分节字节）：`>12 KB` 提醒 `DESIGN_OUTPUT_SIZE_REMIND`、`>16 KB` 软上限 `DESIGN_OUTPUT_SOFT_CAP`、`>24 KB` `DESIGN_OUTPUT_OVERSIZED` 落未冻结超限回收稿（`oversized_draft`，不可直接送设计审，送审被拒 `DESIGN_DRAFT_NOT_FROZEN`）。跨 **≥3 个无共享状态的独立子系统/独立缺陷主题**（不论总文件数）在设计派发前由主代理分流：根因唯一确定且不改公共契约/并发状态机的局部修补免重设计直入写片；需过闸子项按独立变更边界拆 3–5 KB 轻量契约稿并发派发；确需多阶段冻结仍用 `design-stageN.md`。唯一顶层 `## 冻结施工规格` 块，每事实只写一次，禁重复渲染器生成的顶层标题或复述 `references/*.md` 散文；数字（字节/行数/数量/耗时）须附实测命令或 `file:line`，**禁估算**。
- **底部附录（开发忽略）**：`alternatives` 统一沉入文末 `## 附录：已排除备选方案（施工忽略，严禁实现）`（或独立 `design.decisions.md`），防污染开发上下文。
- `v1` 送审前自检 `verify_only`、单一校验边界、最坏可达失败恢复、边界/并发与验收标准可观测性，并按 [full.md#full-编排](full.md#full-编排) A3 做**设计前零成本机械预检**，不一致先退修再送审。

首次 `v1`，实质改动递增 `v(N+1)` 重审（旧版存 `design.vN.md`）；免重审微调限补上下文或纠事实错，禁改契约/验收/失败路径/数据归属。

## 设计审查与建议通道

独立实例（`delegate_review` 传 `stage: "design"`，用 `roles.designReview`；传 `specRef` 时 `stage` 必填，切勿对 `standaloneReview` `send_message` 企图取过审指纹）按 [review-bar.md](review-bar.md) 定级与 [review.md](review.md) 流程只读审；`specRef` 须为工作区内路径（见 [收敛与施工闸](#收敛与施工闸)）。

- **范围与收口**：导航重点为 ① 验收覆盖；② 公共契约与持久数据兼容；③ 可达失败恢复；④ `verify_only` 遗漏；⑤ 反膨胀删减——**导航重点而非范围上限**，同时核安全/护栏脱敏、`non_goals`、`validation_boundary`、`acceptance` 与 `open_questions` 清零。审查者收口条件（证据位置或**未覆盖处**因、疑似 P0/P1 追至确认或排除、不得以未排除潜在 P0/P1 或未裁决 `open_questions`/`blockedQuestions` 通过、软检查点停扩新面、审查者不自 `interrupt_agent`）见 [review.md#1-范围与覆盖账](review.md#1-范围与覆盖账)。主代理随 brief 附**纯事实锚点包**（文件路径/符号/行号、调研来源与客观事实），**禁附作者自评**或上轮评分，并声明锚点包**不构成**范围上限。DSH 设计审 `host_error` 等故障恢复见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)。
- **硬约束与反膨胀把关（双向松绑）**：遵 [review-bar.md#2-阻断门槛](review-bar.md#2-阻断门槛)；内部信任区重复校验、未要求开关/兼容层/埋点、不可达风险缓解或私写测试计划/白盒碎片单测，以及正面把逐行步骤/正则/变相测试清单写入正文，首轮设计审须按 [设计阶段反膨胀例外](review-bar.md#5-明确不报) 以 P3 `category: "simplification"` 点名删减（非阻断；构成 E2E 缺陷/验收缺口按 §4 正常定级）。反向地，只要契约、边界、不变量与验收闭合，审查者不得以未写内部 helper 写法、字段遍历顺序、正则表达式或内部变量名为由阻断（见 [review-bar.md#5-明确不报](review-bar.md#5-明确不报)）。
- **首轮 P3 在 `design.md` 的落地（R1）**：P3 通道、上限与例外见 [review-bar.md#2-阻断门槛](review-bar.md#2-阻断门槛)，主代理一次裁决（采纳 / 不采纳 / 留待以后）见 [engineering.md#处理审查反馈](engineering.md#处理审查反馈)。无必修项时采纳的 P3 默认记遗留、不触发新审——**`design.md` 任何字节改动都会令 G4 `sha256` 失效，不适用直接改**（改冻结条款走条件放行补丁 + 快速续审或升版重审；不改条款的施工提示走 `construction-notes.md`）。
- **增量复审（`d≥2`）**：**两路径默认续原审**（`agy` 与 DSH 均对上轮设计审调 `send_message`，仍 `bump d`；仅宿主不可续/会话失效、方案转向或触发「重审前置」时新起 `delegate_review(stage: "design")`）；同会话续审免重列完整四列覆盖账矩阵（仍须列本轮核验范围、沿用依据与未覆盖处），新起不免。审查角色仅 `web_search` 无 `web_fetch`，默认不联网（修订引入新外部协议/依赖除外）。附 `v(N-1)→vN` 修订摘要与上轮必关项，只核旧必关项及修订回归，未改章节仅报漏网 P0/P1，不新增 P2/P3（仅新暴露且未裁决 `out-of-spec` 例外，见 [review-bar.md#2-阻断门槛](review-bar.md#2-阻断门槛)）；禁以下沉施工清单名义回写已审 `design.md`。
- **条件放行补丁（计 1 轮 `d`）**：零 P0/P1 但 `design.md` 须按锚点补写确定无歧义补丁（含采纳的反膨胀删减）时，无需升版但**本轮必输出阻断态**（`agy` `revise` + `[条件放行]`、`DSH` 首行 `[条件放行]` + 末行 `reject`，动作见 [review-bar.md#3-定级](review-bar.md#3-定级)）；主代理补写并核零偏离后，须 1 次快速续审（优先 `send_message`，`bump d`；DSH 续审 brief 重申末行 `EASYDEV_DESIGN_VERDICT: approve|reject`）刷新 G4 `sha256` 指纹后方可派 `delegate_dev(specRef)`（默认 `d/2` 含初审 d=1 + 续审 d=2；预算不足走 `d/2` 触顶裁决；方案转向/契约重设/实质分歧仍升版重审；**无主代理自签豁免**）。G4 fail-closed 状态机见下方 [收敛与施工闸](#收敛与施工闸)。
- **`construction-notes.md` 严格边界（R3）**：仅承接两类白名单——① 设计审非核心 P2 `findings` 逐条转写（位置、证据与最小核验方式）；② 主代理采纳且**不改 `design.md` 任何冻结条款**的施工提示。**严禁**写删减覆盖或声明优先于 `design.md`；凡改 `design`/`change_manifest`/`non_goals`/`acceptance`/公共契约/验收/失败路径/数据归属一律以 `design.md` 为准（走条件放行补丁 + 续审或升版重审）。派 `delegate_dev` 与 `delegate_review(stage: "dev")` 均附其工作区内路径；代码审仅核销落实，不当验收基准或 `out-of-spec` 基准。

## 候选方案评审

≥2 实质不同方案或要求候选对比时于设计审查前启用：候选作者按 `designer` 配置且互不可见，冻结 `C1/C2...`（不写实现）；独立 `reviewer` 评估，主代理定权重择优，报采纳/弃因、吸收点与未覆盖风险。

**账内分配**（仅计审，重写不计轮）：纯 `design`/`plan` ≤2 轮；`full` 占 `d/2` 默认 2 轮（上限以 `ledger.py --d-max <defaultDesignRounds>` 为准）；`quick`/`normal` ≤1 轮（要求可 2 轮），转 `full` 计 `d/2`。施工期 `d/2` 不足不挤 `r/2`，停施工交用户。

## 收敛与施工闸

- **开闸**：确认 P0/P1、验收缺口全关且 **`open_questions` 全部裁决清零转入冻结契约或 `non_goals`** 后开闸；牵动契约/持久数据/安全/产品支持并发者按 P1 阻断，其余非核心 P2 落 `construction-notes.md`；首轮 P3 放行；受阻轮不算关闭，未独立审禁开闸。`full` 施工 `delegate_dev(specRef)` 须命中当前 `design.md` 的 G4 过审 `sha256` 指纹，升版或条件放行补丁后须重审/快速续审刷新；**无主代理自签豁免**。
- **G4 校验与设计审记录值（唯一来源）**：`delegate_dev(specRef)` 在快照与占槽前校验本会话 `delegate_review(stage: "design", specRef)` 过审记录为 `status: "approved"` 且磁盘 `sha256` 一致，否则按四失败码拒：未过审（含条件放行轮记 `rejected`）→ `SPEC_NOT_APPROVED`（括号内仅白名单原因）、过审后被改 → `SPEC_MODIFIED_AFTER_REVIEW`、缺失/目录/超 2 MiB → `SPEC_FILE_UNREADABLE`、敏感路径 → `SENSITIVE_PATH`（无 `specRef` 零影响）。设计审记录：审中文件被改/删 → `rejected` + `modified_during_review`（最高优先）；否则仅 `completed` 写记录。`approved` 判据：`agy` 为 `completed`、`structured.ok`、`structured.shape?.ok`、`verdict: "approve"`、`blockedQuestions` 空且 `summary` 不以 `[条件放行]` 起头；DSH 为 `completed`、审中文件未变、末行唯一 `EASYDEV_DESIGN_VERDICT: approve` 且首行不以 `[条件放行]` 起头。其余 `completed` 记 `rejected`：`agy` 存原 `verdict`（带 `[条件放行]` 前缀的 `approve` fail-closed 记 `conditional_pass`，残缺 JSON 记 `null`）；DSH 存 `reject` / `conditional_pass` / `missing_verdict` / `invalid_verdict` / `duplicate_verdict`。
- **`d/2` 触顶裁决与用户裁决开闸（R4）**：耗尽仍有必关项即停，默认不建议同口径 `extend`，浓缩分歧选项交用户拍板（经授权 `extend` 补 1 轮优先 `send_message` 续审）。若用户拍板直接冻结开闸且未授权补审：`delegate_dev` **不传 `specRef`**（`writeSet` 照传），brief 附工作区内规格路径、关键锚点、等价停写约束并标明「**用户裁决开闸，未经 G4**」，后续 `r/2` 代码审照常。
- **工作区内统一路径与字节不变副本（G4）**：设计审、续审、施工与代码审共用**同一工作区内路径**（如 `scratch/<task-id>/design.md`，交付前清理或 `.gitignore` 忽略）。规格若在工作区外，须先**字节不变**复制到工作区内再送审/施工（不传 `specRef` 时亦可完整内联《冻结施工规格》）；根因：`agy` 拒绝任何 `cwd` 外读取（`path_outside_workspace` → 不可续聊 `AGY_TOOL_DENIED`），且 G4 按「会话 + 规范路径键（`canonicalKey`）」索引，**跨路径副本不命中过审记录**。
- **`specRef` 作用域（R5）**：`delegate_dev` 四分支（受 G4 约束）：① 内部设计审 `approved` 且指纹有效 → **必传 `specRef`**；② 外部终审设计 → **不传 `specRef`**（走工作区内路径或 brief 正文，确需传先经 1 次快速确认审）；③ 用户裁决开闸 → **不传 `specRef`**；④ 未过设计审的计划/局部设计（含 `normal` `plan.md`）→ **放 brief 正文、不传 `specRef`**（`writeSet` 照传）。`delegate_review`（不受 G4 约束）：`stage: "design"` **必传 `specRef`**（`agy` 须在工作区内）；`stage: "dev"` 工作区内照传 `specRef`（启用 `outOfSpecCount`），工作区外且走 `agy` 改传工作区内字节不变副本路径（防 `INVALID_ARGS`）。
- **重审前置**：契约不可行或施工审出设计根因，停写关闸升版重审；余 `r<2` 不单开重审，报“设计契约缺陷导致未完成”；重开闸终版须完整施工审。升 `full` 命中门控先停写过闸。

## 报告

补设计状态：启用/门控项（或不启用因）、设计者与模型/深度、`d/2` 消耗、冻结版本与时间、关闭/施工期核销项与 P3 一次裁决去向（采纳 / 不采纳 / 留待以后）、施工闸判定；外部终审设计仅填「沿用外部终审设计（来源/时间），免设计审」。
