# EasyDev 全链路效率与编排优化方案（修订版 v7 · 0.51.8 结项对齐）

> **适用基线**：制定于 `@local/easydev` `0.48.2`，已对齐落地至 `0.51.8` · DSH `>=0.4.0-rc.1`  
> **制定原则**：正确性与安全优先（对齐 `rules/base.md` 最高原则）、实测数据驱动优先级、先修确定性编排缺陷再做数据门控的工具层优化、每一步显式区分 **实测证据 / 代码实证 / 理论推断**。
>
> **执行结项状态（截至 `0.51.8`，基于 7 天真实遥测 `4,793` 事件 / `216` 会话，`npm run audit:report -- --all-rotations --since 7d`）**：
> - **Phase 0（P0-1 / P0-2 / P1-3 / P1-4）**：**已全部落地**；实测 7 天内 `SPEC_NOT_APPROVED=0`、`missing_stage_with_spec_ref=0`、`designOutputOutcome: written=4`。
> - **Phase 1（全链路埋点 + 离线聚合 + 脱敏早于溢盘单测）**：**已全部落地**（含 `scripts/audit-report.mjs` / `npm run audit:report` 与 `tests/optimization-phase012.test.mjs` 安全探针回归测试）。
> - **Phase 2（P2-6 / P2-7 / 规则微调）**：**已落地**；仅 **P2-5（高累积 references 文档瘦身）** 为可选后续项（当前 14 份 `skills/easydev/references/` 合计 `139,876 B ≈ 136.6 KiB`，其中 6 份 >15 KB，7 天内 `read` 占工具 I/O `36.3%`、`bash/doc_read` 占 `5.6%`）。
> - **Phase 3（`easydev_search` / 测试折叠 / 无损清洗）**：**按实测数据正式关闭（不做）**——7 天实测 `grep` 截断率 `0%`（占全量 `11.7%`）、`bash/test` 仅占全量 `0.4%`（`largeOutput=0`）、`bash largeOutput=69` 主要来自 `cat`/`sed`/`git diff` 等大段文本而非 ANSI 进度条。
> - **Phase 4（按模型自动压缩阈值 + 加载/保存自动物化）**：**已全部落地并经真实宿主保存验证**（设置页保存回执绿色正常：`压缩阈值无变化，未重建预设`，零预设抖动）。

> **修订记录 v6 → v7**（2026-12-31，合并自洽性核查与 3 项高 ROI 补充）：
> 1. **P1-3 工具无关切分**：消除 §2 与 §3 P1-3 的措辞冲突——`rules/base.md` 仅写工具无关表述（“已有并行调研在途时”），将 `delegate_research`/`delegate_scout` 具体工具名限定在 `skills/easydev/references/debug.md`。
> 2. **P0-2 JSON 截断 Fail-Closed + `design-prompt.md` 源头减体积**：显式覆盖实测 `risks` 第 5 条截断场景（仅对孤立反斜杠做容错转义；遇 JSON 语法截断/不完整或 shape 校验失败一律 fail-closed 不落盘，回退 `overflowPath` 并标记 `DESIGN_OUTPUT_TRUNCATED`）；同步在 `design-prompt.md` 增加“按路径+符号/行号引用、禁止在 JSON 字段大段粘贴现有源码”约束，从源头压低 `agy` 墙钟耗时、output tokens 及 `\escape`/截断概率。
> 3. **P0-2 DSH `outputPath` 改为必选支持**：DSH design 路径直接复用同一套原子写 + `write-guard.js` 校验落盘纯 Markdown（不再以 `INVALID_ARGS` 拒收），保障 `roles.design` 配置 `auto`（`agy` + DSH）路由时的故障转移透明性。
> 4. **Phase 1 `dispatch_rejected` 细化 `reasonClass`**：新增白名单 `reasonClass: 'missing_stage_with_spec_ref'`，区分“审批拦截成功（`SPEC_NOT_APPROVED` 归零）”与“文档/工具描述生效后模型尝试漏传 `stage` 频次下降”。

> **修订记录 v5 → v6**（2026-12-31，响应独立审查 verdict=`revise`：4×P1 + 3×P2 + 1×P3）：
> 1. **P1-4 重写**为「同冻结快照整仓完整检查恰好 1 次 + 唯一责任归属」，删除「CI watch 兜底」；修正归因——T3 S74 主代理整仓检查是规程要求的**那一次**（不是浪费），真正重复仅约 1 步 / ~0.28M billed tokens；补 `npm run compose-rules` 生成同步。
> 2. **P0-2 重写**：保留 design 的 **JSON schema 契约**（不做 Markdown 输出、不改 schema），改为「容错转义解析 + 插件在**结算前钩子**代写 `design.md`」；明确 `wait_agent` 的 `agyResults[]` 载荷、`blockedQuestions` 必须原样保留、DSH 默认 `roles.design = inherit` 路径、写盘护栏（禁写回 `[REDACTED]`、原子写、符号链/覆盖策略）、同步面。
> 3. **P0-1 修正** `SPEC_NOT_APPROVED` 提示：**禁止**对 `standaloneReview` 原审 `send_message` 续聊（续聊强制沿用原 role，永远不落 G4 指纹），必须新派发 `delegate_review(stage: "design", specRef)`；`resolveRoleForArgs` 用 `normalizeSpecRef` 判非空；补齐 stage 语义同步面（工具 description、persona、references、README、client、两处测试）。
> 4. **Phase 1 埋点修正**：删「补齐 `durationMs`」重复项（`settlement` 已有）；补 `onAgySettled` 写统一 `settlement`、前置拒绝（`SPEC_NOT_APPROVED`/`INVALID_ARGS` 等）脱敏审计、会话级 `wait_cycle`、`record()` 分发与 ring 容量 200 评估，确保 §4「审批健康」「质量底线」可采集。
> 5. **Phase 4 修正**：引用 `cordis.patch.yml:148–149` 的 Loader 限制（preset-internal rows 不可编辑），前置探针改写为「是否支持根级/运行时注入 compaction 策略」，禁以重载 `preset-easydev` 为代价；补 client/`build:client` 同步清单。
> 6. **其余**：P2-5 根因改为「渐进披露执行不足 + 精简高累积文档」（references 实测 ~117 KiB）；P2-6 覆盖纯 DSH 与混合 race 两条超时分支；P1-3 与 `rules/base.md` 重试条款对齐；`delegation-boundary.js:24`、`ledger.py bump` 位置参数；展开 `easydev_search` 的 6 处注册清单；量化区间去重改为 **~28–33 步 / ~8–9 分钟 / ~6.3–7.0M billed tokens**（97.7% 为 cacheRead）。
> 7. **复审非阻断提示已并入**：Phase 1 需在 `agy-provider.js:548–557` 向 `onRunSettled` 透传 `durationMs`/`toolCallCount`/`structured`/`text` 长度；P0-2 区分首轮 `EEXIST` 与续聊自覆盖；同步面路径更正为 `plugin/role-delegation.js`；§2 补 `rules/base.md` 工具无关断言（`tests/client-contract.test.mjs:608–610`）。

**证据标签约定**：
- `[实测证据]`：来自真实会话全链路轨迹（134 步、55.4 分钟、21.38M billed input tokens、终态 278.9k 上下文）的量化归因；按步级 `usage` 估算，97.7% 为 cacheRead（口径见附录）。
- `[代码实证]`：已直接核对 `easydev` 仓库源码或 DSH 宿主运行包确认的事实。
- `[理论推断]`：基于多轮上下文累积机制或静态架构推导出的判断，尚未经大样本实测验证。
- `[待实测验证]`：需通过扩展后的 Phase 1 埋点（多形态会话采样）或一次性探针量化确认的前提。

---

## 1. 背景与核心问题重排（基于真实会话复盘）

### 1.1 为什么要把优先级从“工具输出层”前移到“流程编排层”？

- **实测冲击**：在一次完整的“诊断问答 + 中小规模改动”真实会话（134 步、55.4 分钟、21.38M billed input tokens）中，v3/v4 重点讨论的 **分叉 A（`easydev_search`）、分叉 B（测试折叠）、无损清洗、Phase 4（压缩阈值）命中收益几乎全部为 0**（主会话与 `dev` 子代理调用内置 `grep` 均为 0 次；测试日志已被 `> /tmp/*.log` 消化；终态上下文 278.9k 未触发 1M 模型压缩，全程无 compaction 事件）。
- **真正的大头在流程编排层**：4 个确定性编排缺陷与纪律缺口（`delegate_review` 缺省 `stage` 误路由、设计 JSON 溢出后主代理 12 步手工转抄、无 Playwright 时 CDP 探针反复重试、零改动下重复验证），扣除 P0-1/P0-2 下游上下文重叠后合计约 **28–33 步（~21%–25%）、8–9 分钟（~15%）、6.3–7.0M billed input tokens（~30%–33%）**（97.7% 为 cacheRead），且修复它们**不削弱任何质量门**（P0-1 反而修复了审批可信度漏洞）。
- **边界提醒（防单样本过拟合）**：本次复盘为 `N = 1` 的中小型会话形态。因此策略是**“编排层 P0/P1 缺陷立刻前置修复 + 埋点扩到编排层 + 工具层分叉 A/B 与压缩策略转为按多形态会话数据门控”**，而不是永久废弃工具层与压缩策略。

### 1.2 已核实的核心问题清单（按实测影响排序）

1. **[P0-1] `delegate_review` 缺省 `stage` 静默落入 `standaloneReview`，导致设计审批不落盘**
   - `[代码实证]` `plugin/lib/delegation-boundary.js:79–89` 中 `resolveRoleForArgs` 在 `stage` 缺省时一律路由到 `standaloneReview`；`plugin/role-delegation.js:796–797` 的 `resolveDesignReviewSpecContext` 仅在 `role === 'designReview'` 时生成 `specContext`。结果：即使调用方传了 `specRef` 且审查给出 `approve`，审批指纹也不会写入，后续 `delegate_dev` 触发 `SPEC_NOT_APPROVED`。
   - `[代码实证]` **续聊无法挽救**：`plugin/lib/agy-provider.js:598–599` 附近 `if (continueFrom) { role = continueFrom.role … }` 强制沿用原 role；`role-delegation.js:506–507` 的 `handleDesignReviewSettled` 与 DSH 侧 `dsh-subagent-provider.js` 只在 `role === 'designReview'` 结算时才写审批记录——对 `standaloneReview` 原审 `send_message` 续多少轮都刷不出指纹，只能**新派发** `delegate_review(stage: "design", specRef)`。
   - `[实测证据]` 触发了 15 步排错（读插件源码、尝试解 session 日志）+ 补跑第 3 轮设计审，并把 `ledger d` 耗到 3/3 上限，浪费约 **13–15 步、~3.4M billed tokens（16%）**。
   - `[代码实证]` 同步面不止代码：`delegation-boundary.js:567` 工具 `description` 写着 `omit or pass "standalone"`、`cordis.patch.yml:30` persona（进入系统提示）、`skills/easydev/references/{roles.md:10, audit.md:7, design.md:62}`、`skills/easydev/README.md:21`、`client/RoleModelSettings.tsx:29,79`、`tests/settings-scenarios.test.mjs:95–99`、`tests/client-contract.test.mjs:590`（断言工具描述含 `omit or pass "standalone"`）。
2. **[P0-2] `agy` 设计产物以超大 JSON 溢出 `/tmp`，主代理多轮手工转抄 `design.md`**
   - `[代码实证]` `plugin/lib/delegation-boundary.js:24` 规定 `design` 只读（无 `write`/`edit`，保护设计阶段只读隔离）；`plugin/lib/agy-provider.js:43` 把 `design` 纳入 `STRUCTURED_SHAPE_ROLES`；`plugin/lib/prompts/design-prompt.md:22` 与 `design.schema.json` 强制 design 只输出**单个 JSON 对象**，`plugin/lib/role-prompt.js:338 validateAgyStructuredShape` 校验形状、`normalizeBlockedQuestions` 从 JSON 提取 `blockedQuestions` 驱动未决决策阻断门禁——**不能改成 Markdown 输出**。
   - `[代码实证]` `delegate_design` 只返回异步派发回执；设计产物经 `wait_agent` 的 `agyResults[]` 交付，超预算时由 `agy-provider.js:149 spillOverflowOutput` + `compactTerminalForWait` 落盘 `/tmp/easydev-agy-overflow-*/<runId>.json` 并截断 `text`。`plugin/config.js:60–72` 默认 `roles.design = inherit`（DSH 子代理，不走 design-prompt/design.schema，由宿主 `wait_agent` 交付文本）。
   - `[实测证据]` 46KB 设计 JSON 溢出 `/tmp` 且含非法 `\escape`（同时出现 `risks` 第 5 条被截断），主代理花 **12 步**分段提取 7 个字段拼写 `design.md`，并将 ~25k tokens 的转抄文本带入后续 62 步，浪费约 **10–12 步、~3.2M tokens（15%）与 ~15k output tokens**；同时 `agy` 自身生成 46KB JSON 也显著拉长了等待墙钟（约 12k–15k output tokens）。
3. **[P1-3] 临时探针缺少“先测能力 + 失败即止损”纪律，与并行调研撞车**
   - `[实测证据]` 无 Playwright 时连写 4 版 CDP 探针、连续失败 5 次直至超时弃用，耗时 **6.0 分钟（占 T1 阶段的 54%）、9 步、~0.75M tokens**，而同期派发的 `research` 已先给出根因。
   - `[代码实证]` `rules/base.md:27`「确定性报错不重试，瞬时错误最多重试 2 次」与 `rules/base.md:21`「同一问题累计修复 3 次未解必须暂停」——新纪律需与之对齐（确定性失败 0 重试）。
4. **[P1-4] 验证去重的真实缺口：规则已存在，但晚段零改动下仍重复执行同一套检查**
   - `[代码实证]` 既有规则已经写死职责：`rules/base.md:18`「检查分两步：改后跑受影响快查，**交前跑仓库完整检查**……不重跑未失效同范围检查」；`skills/easydev/references/engineering.md:23`「**分片不代整仓完整检查**；同冻结快照整仓检查只跑一次（集成后即交前）」；`roles.md:47`「整仓检查由主代理停写后协调」。
   - `[实测证据]` 本次 T3 S74 主代理的 `build + check:dist + npm test` 是规程要求的**那一次**整仓验收检查（**不是浪费**；`dev` 子代理自查不能替代，因 `engineering.md:23` 明确“分片不代整仓完整检查”）；真正的重复只有 T4 S4（`npm ci --ignore-scripts` + `check:dist` + `npm test`，在 `git status` 零改动下重跑；该步 billed 275,242 tokens）与 T4 S3 里重复的 `version.mjs check`：合计约 **1 步、~0.28M billed tokens、<1 分钟**。另 `rules/base.md:41` 默认不 commit/push，本地交付前**没有 CI 可兜底**。
5. **[P2-5/6/7] 渐进披露执行不足、纯 DSH `wait_agent` 超时无进度、小 Schema 摩擦**
   - `[代码实证]` `skills/easydev/references/` 共 14 个文件（磁盘实测 **119,850 B ≈ 117 KiB**：`design.md` 21,148 B、`review-bar.md` 17,399 B、`full.md` 12,526 B、`engineering.md` 12,092 B、`agy.md` 11,923 B、`roles.md` 11,513 B、`triage.md` 8,974 B、`review.md` 8,168 B 等）。而 `full.md:9` **已经**要求「按阶段按需加载（禁开局通读全手册）：建账/分派仅读本页、`triage.md` 与 `roles.md`……命中再读」——本次会话 ~43.4k 字符是一次性 `cat` 了 8 份文件，**违反既有规则**，不是“常驻加载”。
   - `[代码实证]` `plugin/lib/unified-control.js:409,471–475` 中，仅在有 `agy` 运行时才在 `timedOut: true` 时附带 `runningAgy`；纯 DSH 子代理在途时直接透传宿主 `wait_agent`，仅返回裸 `{"timedOut": true}`；混合 race 分支同样只补 `runningAgy`、没有 DSH 摘要。
   - `[代码实证]` `skills/easydev/scripts/ledger.py` 的 `bump` 是**位置参数** `bump {d,r,attempt} --dir DIR`（不是 `--kind`）；`easydev_todo` 的 `init` 需要 `items` 字段（传 `todos` 会报 `INVALID_ARGS`）。
6. **[工具层与压缩层遗留约束 — 待多样本数据门控]**
   - `[代码实证]` `plugin/lib/audit-log.js:5–13` 仍仅记 4 类事件（`guard`/`routing`/`dispatch`/`settlement`），其中 `settlement` **已含** `durationMs` 与 `toolCallCount`（`audit-log.js:11,148–167`）。真正的采集缺口是：`onAgySettled`（`role-delegation.js:471`）**从不写 `settlement`**（只有 DSH 的 `onTurnSettled` 在 `:421` 写）；`recordDispatchSuccess` 首行 `if (!result || result.isError) return`（`:670`）使所有前置拒绝不落审计；`DEFAULT_AUDIT_RING_CAPACITY = 200`（`audit-log.js:24`）。工具侧：DSH 内置 `grep` 仅 3 参数；`cordis.patch.yml:46` 设 `maxSpillBytes: 1`；`cordis.patch.yml:84–95` 全局 `thresholdRatio: 0.68` 未区分 1M 主力与 272K 阶梯价模型；`cordis.patch.yml:148–149` 已记载宿主限制「config schema row stays at the profile root … **preset-internal rows are not editable Loader entries**」。

---

## 2. 目标架构（编排治理前置 + 全链路埋点 + 工具/压缩按需兜底）

```mermaid
flowchart LR
    A["Phase 0 编排层止血<br/>(P0-1 审批路由 / P0-2 结算钩子代写 design.md<br/>P1-3 探针止损 / P1-4 整仓检查恰好 1 次)"] --> B["Phase 1 扩展埋点<br/>(tool_io + agy settlement<br/>+ dispatch_rejected + wait_cycle)"]
    B --> C{"多形态会话数据<br/>(N >= 3 类形态 / 基线采样)"}
    C -->|"检索/测试成瓶颈"| D["Phase 3 工具层分叉<br/>(easydev_search / 测试折叠 / 无损清洗)"]
    C -->|"使用 272K 阶梯价或超长会话"| E["Phase 4 按模型自动压缩<br/>(内置默认分档 + 设置页可配)"]
    B --> F["Phase 2 轻量打磨<br/>(渐进披露执行 + references 精简 / wait 进度回传 / Schema 对齐)"]
```

所有新增观测与落盘逻辑继续遵守 EasyDev 安全红线：**不放宽 `maxSpillBytes: 1`，所有路径与内容均先经 `path-guard.js` / `result-guard.js` 校验脱敏，绝不向审计日志写入命令原文、代码原文或未脱敏敏感路径**。

> **规则/产物同步约束**：任何改动 `rules/base.md` 的步骤（P1-3、P1-4、Phase 2 规则微调）完成后必须运行 `npm run compose-rules` 重新生成 `rules/AGENTS.md`（生成物首行 `<!-- easydev:managed source=rules/base.md+rules/profile-fullstack.md -->`，`scripts/compose-rules.mjs` 与 `tests/rules-sync` 会校验），并纳入同一次改动；改动 `client/*.tsx` 后必须运行 `npm run build:client` 重建 `client/bundle.js`（`tests/client-contract.test.mjs` 校验）。另：`rules/base.md` 必须保持**工具无关**措辞——`tests/client-contract.test.mjs:608–610` 断言其不含 `delegate_review`/`delegate_dev`/`delegate_design` 等工具名，P1-3/P1-4 的 `rules/base.md` 文本不得写入任何具体工具名（含 `delegate_research`/`delegate_scout`）。

---

## 3. 分阶段优化路线（按“省得最多 ÷ 改动最小 ÷ 质量无损”排序）

### Phase 0：编排层 P0/P1 确定性缺陷与规则止血（最高优先，立即收益）

#### P0-1：修复 `delegate_review` 缺省 `stage` 的静默误路由、报错指引与 stage 语义同步
- **为什么这么做**：杜绝“审过了却没落审批记录 → `SPEC_NOT_APPROVED` → 15 步排错 + 补审”的纯浪费，同时守住 G4 审批机制的可信度。
- **关键架构纠偏（为什么不能把“带 `specRef` 缺省 `stage`”静默默认成 `design`）**：
  - `[代码实证]` `plugin/lib/delegation-boundary.js:564–572` 显示 `stage: "dev"` 与 `stage: "standalone"` 的审查同样合法传入 `specRef`（`outOfSpecCount` 机器计数基准）。若静默默认 `design`，会把带规格书的独立/开发代码审误路由成设计审。
- **实施规格**：
  1. **派发边界 Fail-Fast（`plugin/lib/delegation-boundary.js` 的 `resolveRoleForArgs`）**：当 `role === 'review'`、`normalizeSpecRef(args?.specRef) !== ''`（防纯空白/空白串漏网）、且 `stage` 缺省时，**直接返回 `INVALID_ARGS`**，提示：“传入 `specRef` 时必须显式指定 `stage`（设计审 `'design'`、开发审 `'dev'`、独立审 `'standalone'`），避免静默落入 `standaloneReview` 导致设计过审指纹未落盘”。未传 `specRef`（含空串/纯空白）时保持现状（`{}` → `standaloneReview`）。
  2. **修正 `SPEC_NOT_APPROVED` 文案（`plugin/role-delegation.js:775–779`，白名单失败原因格式不变）**：明确写出「**不要**对 `standaloneReview` 原审 `send_message` 续聊——续聊强制沿用原 role（`agy-provider.js:598–599`），永远刷不出 G4 审批指纹；必须**新派发** `delegate_review(stage: "design", specRef: "<path>")` 复核一次刷新指纹」。
  3. **同步面（一次性改齐）**：
     - 工具 `description`（`delegation-boundary.js:567`）：把 `omit or pass "standalone"` 改为「`stage` 省略仅在**未传 `specRef`** 时等价于 `standalone`；传入 `specRef` 时必须显式声明 `stage`」；
     - `cordis.patch.yml:30` persona（系统提示）同口径；
     - `skills/easydev/references/{roles.md:10, audit.md:7, design.md:62}`、`skills/easydev/README.md:21`；
     - `client/RoleModelSettings.tsx:29,79`（stage 语义说明文案）；
     - `tests/client-contract.test.mjs:590`（断言工具描述含 `omit or pass "standalone"` 需同步改写）、`tests/settings-scenarios.test.mjs:95–99`（现有 `{}`/`standalone`/`design`/`dev`/非法值断言保持通过）。
  4. **单测**：`resolveRoleForArgs('review', { specRef: 'scratch/t1/design.md' })` → 拒绝（`ok:false` + 明确 reason）；`{ specRef: '   ' }` 与 `{}` 仍 → `standaloneReview`；`{ stage: 'standalone', specRef }` → `standaloneReview`。

#### P0-2：由 EasyDev 插件在结算前钩子代写 `design.md`（保持 `design` 只读隔离，消灭 12 步手工转抄）
- **为什么这么做**：消除 46KB 设计 JSON 溢出 `/tmp` 与非法 `\escape` 导致的主代理手工搬运，避免 ~25k tokens 转抄内容污染后续数十轮上下文，同时从源头压低 `agy` 侧生成耗时与 output tokens 消耗。
- **关键架构纠偏（两条，均 `[代码实证]`）**：
  - 不给 `design` 子代理开 `write` 权限：`ROLE_TOOL_ALLOWLISTS.design`（`delegation-boundary.js:24`）刻意不含 `write`/`edit`，`agy` 的 `design` 运行在只读沙箱下；放开会破坏“设计阶段绝不改代码库”的隔离边界。
  - **不改 design 的输出契约**：`design-prompt.md:22` + `design.schema.json` + `validateAgyStructuredShape`（`role-prompt.js:338`）要求 design 只回单个 JSON 对象；`blockedQuestions` 由 JSON 提取并驱动未决决策阻断门禁。**放弃“直接输出结构化 Markdown”的想法**，保留 JSON schema。
- **实施规格（插件代写，零权限扩张）**：
  1. **`delegate_design` 新增可选参数 `outputPath`（`plugin/lib/delegation-boundary.js`）**：严格校验位于当前工作区内、非工作区根、非 `.git`、非敏感路径（`isSensitivePath`）、符号链接逃逸按 `resolveRealWithTail` 判定；推荐 `scratch/<task-id>/design.md`。
  2. **容错解析 + 截断 Fail-Closed + 源头减体积（不改 schema）**：
     - 仅对 JSON 字符串内未构成合法转义的孤立反斜杠做字面量转义修复后再 parse，修复后仍须通过 `validateAgyStructuredShape` + `normalizeBlockedQuestions`；
     - **截断 Fail-Closed**：遇模型输出触顶导致的 JSON 语法截断/不完整或 shape 校验失败，**严禁拼装写入残缺 `design.md`**——一律回退 `overflowPath` 并在 `warnings` 明确标记 `DESIGN_OUTPUT_TRUNCATED`（防止如实测中 `risks` 第 5 条截断的半成品流入设计审）；
     - 渲染器按 `skills/easydev/references/design.md` 要求的产物格式输出（首行 `版本: vN｜冻结时间: <ISO>`、正文《冻结施工规格》各章节、文末 alternatives 附录），模板版本写成固定常量（模板变更不得默默改变已审指纹语义）；
     - **源头减体积（`plugin/lib/prompts/design-prompt.md`）**：增加紧凑性约束——以「文件路径 + 符号名/行号」引用现有实现，禁止在 JSON 字段内大段粘贴现有源码或原始长正则，同时压低 `agy` 生成墙钟、output tokens 及 `\escape`/截断概率。
  3. **落盘时机与双 Runner 必选支持**：在**结算前钩子**写入——agy 走 `onAgyBeforeSettle`（`role-delegation.js:492` 附近已有 G3/G4 钩子，在 `agy-provider.settle()` 发布终态之前运行，守住“`wait_agent` 永不返回未审计结果”）；DSH design 路径（默认 `roles.design = inherit`，`config.js:60–72`）在 `dsh-subagent-provider.js` 结算钩子**同样必选支持**（直接复用原子写 + `write-guard.js` 校验落盘纯 Markdown 终态回复，确保 `roles.design` 配置 `auto` 路由在 `agy` ↔ DSH 间故障转移时完全透明、不因 `INVALID_ARGS` 中断 failover）。仅 `status === 'completed'` 才写；`send_message` 续聊继承同一 `outputPath`，每轮完成覆盖（内容 hash 变化使既有 G4 指纹自然失效）。
  4. **写盘安全**：原子写（临时文件 + rename）；复用 `plugin/guard/write-guard.js` 的固定前缀密钥/网关占位符拦截；**禁止把 `[REDACTED:<Rule>]` 脱敏标记写回工作区**（因此不做“对原文脱敏后落盘”——要么拦截报错、要么不写并回退 `overflowPath` 提示）；`outputPath` 已存在且内容不同时：首轮（`continuedFrom` 为空）返回 `EEXIST` 类错误，由主代理换路径或显式覆盖；`send_message` 续聊轮允许覆盖**本 run 上一轮自己写出**的同一 `outputPath`（区分自有产物与既有文件），禁静默覆盖他人文件。
  5. **回传载荷（交付链是 `wait_agent`，不是 `delegate_design` 的 tool result）**：`wait_agent` 的 `agyResults[]` 保留 `runId`/`status`/`terminal`/`role`/`blockedQuestions`/`nextRequiredStep`/`warnings` 等控制面字段，仅把大体积 `text`/`structured.value` 替换为摘要 `{ outputPath, bytes, sections, openQuestions, blockedQuestions, truncatedFields }`；**`blockedQuestions` 原样保留**（未决问题门禁不可裁剪）。落盘失败时回退现有 `overflowPath` 机制并在 `warnings` 明示。
  6. **主代理规程同步**：收到 `outputPath` 后仅 1 次 `read`（大文件分段）核对关键契约与 `openQuestions`/`blockedQuestions`，直接进入 `delegate_review(stage: "design", specRef: outputPath)`。
  7. **同步面**：`plugin/lib/delegation-boundary.js`、`plugin/role-delegation.js`、`plugin/lib/{agy-provider,dsh-subagent-provider}.js`（结算钩子）、`plugin/lib/prompts/design-prompt.md`、`cordis.patch.yml`、`skills/easydev/references/{agy,design,roles,full}.md`、`tests/{agy-provider,role-delegation,role-prompt}.test.mjs`。
  8. **本轮增补（0.50.x 未发布，历史见 CHANGELOG）**：截断时不再只留 `overflowPath`——`renderTruncatedDesignDraft` 把原始输出（结算时 `pendingResult.text` 即完整原始输出；`overflowPath` 只在 publish 后的 wait 阶段由溢出落盘生成，结算前不读取）渲染为带「设计输出（截断稿 · 仅供回收）」横幅的草稿并原子写入 `outputPath`（首轮 `EEXIST` 拒写、续聊自有稿可覆盖）；终态仍保留 `structured.ok: false`，新增 `designOutputTruncated: true` 与 `designOutputOutcome: 'truncated_salvaged' | 'truncated' | 'written' | 'write_failed'`（结算审计透传），截断稿严禁作为冻结设计或送审。`design-prompt.md` 同步补输出体量目标（正文 ≤ 6 KB、`change_manifest` 每文件一行、不复述 brief 已给事实）。

#### P1-3：临时探针“先测能力 + 失败即止损”纪律（纯规则补丁）
- **为什么这么做**：消除“无现成工具链时盲写多版临时脚本反复超时”的高额时间与上下文浪费（本次单次即耗 6.0 分钟）。
- **实施规格（`rules/base.md` 保持工具无关措辞 + `skills/easydev/references/debug.md` 补充具体工具名；改完 `npm run compose-rules`）**：
  1. **先测能力再动手**：准备写浏览器/网络/环境探针脚本前，先用 1 条轻量命令确认依赖是否就绪（如 `node -e` 查 playwright 是否可加载、`curl --version`）；缺依赖属**确定性失败 0 重试**，直接切换静态分析/等调研/明确安装依赖，禁止手搓多版底层协议脚本硬扛。
  2. **并行调研不撞车**：
     - 写入 `rules/base.md`（工具无关）：已有并行的联网或只读调研在途时，不新开需要自建临时工具链的重型本地探针，优先做低成本只读核对或等待调研结论；
     - 写入 `skills/easydev/references/debug.md`（工具细化）：明确指向已派发 `delegate_research` 或 `delegate_scout` 在途场景。
  3. **两次失败即止损（与既有重试条款对齐）**：同一临时探针的**瞬时/超时类失败最多 2 次**（对齐 `rules/base.md:27`「确定性报错不重试，瞬时错误最多重试 2 次」），探针须带硬超时（建议 ≤15 s，最长 60 s）；第 2 次仍失败立即停止重试，切换为静态代码分析、最小复现或等待调研结果。

#### P1-4：验证去重（把“整仓检查恰好 1 次”的唯一责任归属写死，不削弱质量门）
- **为什么这么做**：晚段单步上下文可达 250k–300k tokens，零改动下重复跑同一套测试/构建每多 1 步都是纯浪费；但同时必须**保住**「交前整仓完整检查」这道质量门（`rules/base.md:18`、`engineering.md:23`），不能靠“主代理只抽查”或“CI 兜底”绕开。
- **实施规格（改 `rules/base.md` 与 `skills/easydev/references/engineering.md`；改完 `npm run compose-rules`）**：
  1. **不变式**：同一冻结快照的**整仓完整检查恰好执行 1 次**，并在交付物附「命令 + 执行目录 + 退出码」证据；`dev` 分片自查**不替代**整仓检查（保持 `engineering.md:23` 现有语义）。
  2. **唯一责任归属（单分片 `W=1` 时二选一，在 brief 里明确说清）**：
     - ① `dev` 在停写前跑完仓库完整检查并回报可复核证据，主代理验收时核对 `git status`/`git diff` 相对 dev 停写后**零新增改动**，即**直接复用该证据、不再重跑**（对齐 `rules/base.md:18`「不重跑未失效同范围检查」）；或
     - ② `dev` 只跑受影响模块快查，主代理在停写后交付前统一跑 **1 次**整仓完整检查。
     多分片或主代理亲自改代码时，一律由主代理在集成后跑 1 次。
  3. **禁止二次重跑**：整仓检查全绿之后若 `git status`/`git diff` 无新改动，交付前禁止再执行同一套测试/构建/`version check`/`npm ci` 镜像；push/CI 相关需求只补跑**本地尚未覆盖**的检查（如 `version.test.mjs`、其他包的 reset 测试），其余直接观察 CI 结果。**删除“其余交由 CI watch 兜底”**（`rules/base.md:41` 默认不 commit/push，本地交付前没有 CI 兜底）。
  4. **保留** `rules/base.md:19` 的前端页面验证要求，本条不影响它。

---

### Phase 1：扩展版干净基线埋点（覆盖编排层 + 工具层，跑满多形态样本）

- **为什么这么做**：
  本次实测证明**只埋 `tool_io.modelChars` 视野太窄**——设计转抄、审批排错、`wait_agent` 盲等、重复验证在纯工具字符数里看不到，或会被误归因为“bash 输出多”。必须把编排层与工具层放进同一套白名单审计事件流，用 3–4 天跨多形态任务（诊断问答、大仓跨模块改造、重测试任务）的样本验证 Phase 0 收益并决定 Phase 3 是否开工。
- **依据与证据**：
  - `[代码实证]` `plugin/lib/audit-log.js` 已具备 2 MiB 轮转、3 代备份与白名单清洗模式；`plugin/guard.js:209–214` 已挂载 `tools/execute` 与 `tools/post-execute`。
  - `[代码实证]` 采集缺口：`settlement` 已有 `durationMs`/`toolCallCount`（`audit-log.js:11,148–167`）；`onAgySettled`（`role-delegation.js:471`）不写 settlement；`recordDispatchSuccess`（`:669–670`）对 `isError` 早退；`DEFAULT_AUDIT_RING_CAPACITY = 200`（`audit-log.js:24`）。
- **实施规格（改动 `plugin/lib/audit-log.js` + `plugin/guard.js` + `plugin/role-delegation.js`）**：
  1. **工具层事件 `tool_io`（脱敏后采集，绝不记原文）**：
     - 通用字段：`ts`, `kind: 'tool_io'`, `sessionId`, `tool`, `rulesVersion`（`AGENTS.md` 短哈希）, `valueChars`, `modelChars`（含 `modelCharsSource: 'content' | 'estimated'`）, `compactedChars`（基线期 `null`）。
     - `bash` 专属：`commandClass`（`test` | `build` | `git` | `doc_read` | `probe` | `other`，区分 `cat/sed` 读文档与真实测试刷屏）、`isSimpleCommand`（`classifierVersion: 'v1_simple'`）、`exitCode`。
     - `grep` 专属：`matchCount`、`truncated`（`matchCount > grepMaxMatches`）。
     - `read` 专属：`hasRange`、`returnedLines`、`totalLines`、`isRepeatRead`（按文件内存哈希 + 重叠行区间 `[startLine, endLine]` 判定，单会话 LRU 上限 256）。
     - 本轮增补（0.50.x）：`commandSummary`（仅 `bash`/`execute`，命令首行去控制字符、脱敏后 ≤120 字符，不落原始长命令）与 `largeOutput: true`（仅本次触发运行期大输出提示时）；`read`/`write`/`edit` 刻意不落路径摘要。运行期强约束：`tools/execute` 在脱敏后对非 error 且带 `content` 数组的超限结果追加一条模型可见提示（`bash`/`execute` >8192 字符、`read`/`read_image`/`grep`/`glob` >32768 字符），只克隆 `content` 追加文本块，不改 `value`、不改 `isError` 结果或无 `content` 的结果。
  2. **编排层采集面（修正后，确保 §4 指标可采集）**：
     - **`settlement`（复用 + 补齐）**：不再“补齐 `durationMs`/`toolCallCount`”（已有）；新增 **`onAgySettled` 写统一 `settlement`**（`runner: 'agy'`，带 `structured.value.verdict`、`durationMs`、`toolCallCount`、`outputChars`），使 §4「独立审查打回率」能覆盖 agy 审查（实现上需在 `plugin/lib/agy-provider.js:548–557` 向 `onRunSettled` 透传 `durationMs`/`toolCallCount`/`structured`/`text` 长度——现载荷只有 `runId/status/role/provider/model/errorCode/warnings`）；补 `outputChars`（子代理最终产物字符数）、`specApprovalOutcome`（`approved` | `rejected` | `skipped_wrong_stage` | `none`）。DSH 代码审无结构化 verdict 时记 `verdict: null` 并在聚合时单列（不计入打回率分母，口径写入验收脚本）。
     - **前置拒绝审计**：`recordDispatchSuccess` 的 `isError` 早退（`role-delegation.js:670`）导致 P0-1 的 `INVALID_ARGS` 与 G4 的 `SPEC_NOT_APPROVED`/`SPEC_MODIFIED_AFTER_REVIEW`/`SPEC_FILE_UNREADABLE`/`SENSITIVE_PATH` 都不落审计——新增脱敏 `dispatch_rejected` 事件（白名单字段：`ts, kind, sessionId, role, stage?, code, reasonClass`，**禁记 prompt 与路径原文**），其中单独设立白名单 **`reasonClass: 'missing_stage_with_spec_ref'`**，既能验证 `SPEC_NOT_APPROVED` 归零，也能观测工具描述/persona 改进后模型尝试漏传 `stage` 的频次变化。
     - **`wait_cycle`（会话级独立事件）**：记录 `wait_agent` 超时次数与在途角色（不塞进单 run 的 `dispatch`/`settlement`）；同步扩展 `audit-log.js:217–226` 的 `record()` 分发与白名单清洗。
     - **`settlement.designOutputOutcome`（本轮增补）**：DSH 与 agy 设计落盘结果统一透传为 `written` | `write_failed` | `empty` | `truncated_salvaged` | `truncated`（白名单有界 32 字符）。
     - **`compaction`（上下文健康，本轮新增）**：`plugin/lib/compaction-telemetry.js` 把宿主 `session/event` 的 `compaction/start|summary|end|prune` 映射为白名单审计事件 `{ kind: 'compaction', sessionId, event, compactionId, sourceCommandId?, turn, error?, shadowedCount?, shadowedTokenCount?, omittedCount? }`（`error` 仅代码样式白名单 `/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/` 才记录、自由文本省略，telemetry 与审计清洗同规则；`recordCompaction`，进控制 ring、不进 `toolIoRing`），用于统计压缩触发率与循环压缩；「≥30 任务采样」本身是后续观察窗口，本轮只落可执行的数据源。
     - **`todo_gate`（本轮增补，回合结束兜底）**：`agent/turn-stopping` 待验收闸门的注入/跳过遥测，白名单 `{ ts, kind: 'todo_gate', sessionId, turn, pendingIds（≤8 项、每项 ≤64 字符）, injected, reason? }`（`reason` ∈ `injected` / `already_nudged` / `no_agent_inject` / `aborted` / `no_session` / `no_pending` / `snapshot_failed` / `inject_failed`，与 `plugin/lib/todo-turn-gate.js` 同一枚举，未知值省略）；进控制 ring、不进 `toolIoRing`，常规 `no_pending` 回合不落审计；用于观测「待验收项未关闭即收尾」的触发频次与闸门续步后的关闭率。
     - **环形缓冲容量**：每工具一条 `tool_io` 会迅速冲刷 `DEFAULT_AUDIT_RING_CAPACITY = 200` 的内存 ring——评估提高容量、给 `tool_io` 单独 ring 或采样；验收脚本一律从落盘 JSONL 按 `ts`/`sessionId` 聚合（落盘不受 ring 限制）。
  3. **一次性安全探针（已完成）**：
     - 已在 `tests/optimization-phase012.test.mjs` 补齐 >250 条 `grep` 命中下 `tools/execute` 脱敏严格早于 `spillStore` 写盘的回归单测，并同步落地离线聚合脚本 `scripts/audit-report.mjs`（`npm run audit:report`）及对应单测。

---

### Phase 2：高确定性轻量打磨（P2 项，低风险随迭代推进）

1. **[P2-5] 强化渐进披露执行 + 精简高累积文档（保持单一事实源，不删约束）**
   - **为什么这么做**：references 磁盘实测 ~117 KiB；本次会话 ~43.4k 字符（≈16.7k tokens）被读入并随后续步重复计费。但根因是**渐进披露执行不到位**——`full.md:9` 已要求按阶段按需加载，本次却一次性 `cat` 了 8 份文件，不是“常驻加载”。
   - **约束与做法**：**严禁删除任何硬性约束或质量门，保持单一事实源（不拆双份）**；① 在 `skills/easydev/SKILL.md` 与入口处强化“开局只读 `triage`+`full`+`roles`，其余命中才读”的执行（可列显式禁令：禁开局批量 `cat` 多份 references）；② 精简高累积文档（`design.md` 21KB、`review-bar.md` 17KB、`full.md` 12.5KB、`engineering.md` 12KB、`agy.md` 11.9KB、`roles.md` 11.5KB）的重复表述与低频示例，长文件加可跳读索引；**不承诺“每文件 1–2KB”**。目标将典型 full 轨道实际读取量压降 30%–50%（预计额外节省 ~3%–5% billed tokens），以 Phase 1 `bash` 的 `doc_read` 实测为准。
2. **[P2-6] `wait_agent` 超时附带 DSH 子代理进度摘要（两条分支都要）**
   - **为什么这么做**：消除纯 DSH 子代理在途时 `wait_agent` 仅返回 `{"timedOut": true}` 导致的 300s 盲等不确定性与额外 `list_agents` 轮询。
   - **实施规格**：在 `plugin/lib/unified-control.js` 复用现有 `createUnifiedControlContentMiddleware`（不动 DSH 严格校验的 `value: { timedOut: true }`），覆盖**两条** `timedOut === true` 分支：① 纯 DSH 等待（`:409` 附近）追加文本摘要；② 混合 race 分支（`:471–475`，现有 `runningAgy` 之外）并附 `runningDsh` 字段。摘要字段：`name` / `role` / 已运行秒数 / `toolCallCount`。
3. **[P2-7] 消除小 Schema / CLI 摩擦**
   - `easydev_todo` 的 schema description 与文档明确 `init` 用 `items`（不是 `todos`）；`ledger.py --help`/文档补 `bump {d,r,attempt} --dir DIR` 为**位置参数**的示例；减少无谓的参数重试步数。
4. **低风险规则微调（原 v3 Phase 2，与 P1-3/P1-4 合并进 `rules/base.md`，改完 `npm run compose-rules`）**：
   - 跑测试优先简洁输出模式（`pytest -q`、`--test-reporter=dot`）；低频精确符号可合并 `a|b` 检索，截断即拆搜。

---

### Phase 3：工具输出层优化（已按 7 天实测数据正式关闭）

> **门控结论（2027-01-01，7 天 `4,793` 事件 / `216` 会话实测）**：`grep` 截断率 `0%`（占工具 I/O `11.7%`、`read` 重复率 `9.3%`）、`bash/test` 仅占全量 `0.4%`（`largeOutput=0`）、`bash largeOutput=69` 主要来自 `cat`/`sed`/`git diff` 等代码与文档整段读取而非 ANSI/重复行刷屏。三项均未构成真实瓶颈，按门控原则**正式搁置不做**；下方设计规格仅留作历史备忘。

- **通用无损清洗**：剥离 ANSI 控制符、`\r` 进度条与连续重复行；风险极低，可在基线采完后顺手启用。
- **分叉 A（精简版 `easydev_search`）**：仅当多形态采样证明内置 `grep` 截断率与紧邻重叠 `read` 占比成为显著瓶颈时启动。动工前须先验证复用宿主 `rg` 二进制的可行性（守住零外部依赖）；首版仅补 `filesOnly` / `context(<=5)` / `maxPerFile` / `exclude(仅取反)`；同步完成 6 处注册与安全补丁：① `delegation-boundary.js` `buildDelegationTools` 工具定义；② `cordis.patch.yml` `tool-policy.allow`；③ `plugin/policy.js` `OWN_TOOLS`；④ `delegation-boundary.js` `ROLE_TOOL_ALLOWLISTS`；⑤ 子代理宿主权限放行（参照 `easydev_git_read` 的注册方式）；⑥ `plugin/guard.js` `PATH_TOOLS` + `plugin/guard/result-guard.js` 的 `LOCAL_CONTENT_TOOLS`/`filterSensitivePaths` 安全补丁。采用单角色替换 A/B 灰度。
- **分叉 B（测试通过行折叠器）**：仅当采样证明单一简单测试命令在 `bash` `modelChars` 中占比居首时启动。先从 `command-guard.js` 抽取纯词法函数，严格限定 `isSimpleCommand && exitCode === 0 && 已执行用例数 >= 1`，保留 `stderr` 与所有告警/失败行，`git diff` 及失败输出一律透传。

---

### Phase 4：按模型可配置的上下文自动压缩策略（已落地：设置页按模型编辑与物化）

- **交付状态（本次迭代已实现）**：设置页「核心场景自动压缩阈值」与「辅助角色」两个区块按精确 `provider/model` 编辑 DSH 上下文自动压缩 `thresholdRatio`，推荐值由模型上下文窗口自动带入并作为默认生效值，用户可改（15–90 整数百分比）或一键「恢复推荐」；**只持久化用户的显式覆盖**（`easydev-config.compaction.modelPolicies`），加载时（Host 加载 `easydev-settings-rpc` 即自动物化，全新安装/升级/目录新增模型后无需先点保存）与保存时都会把生效阈值（覆盖 ?? 推荐）物化进宿主 `preset-easydev` 的 `compaction-basic.modelPolicies`。角色卡片底部只读透显当前生效阈值（`.easydev-card-compaction`），`agy` 卡片提示由 agy 宿主管理。
- **推荐值与触发点（已核实公式，`[代码实证]`）**：`T = floor(min(W × r, W − 32768))`（与宿主 `compaction-basic` 引擎一致，`src/config.ts`）；推荐 `r = min(W × 0.68, 400000) / W` 取两位小数并钳制 `[0.15, 0.90]`，`W ≤ 65536` 或缺窗口不推荐（沿用默认 68%）。纯函数在 `plugin/lib/compaction-policy.js`（零 Node 内置依赖，Host 与 esbuild 客户端共用）。

| 典型窗口 $W$ | 推荐 `thresholdRatio` | 触发点 $T$ | 说明 |
| --- | --- | --- | --- |
| 200K（200,000） | **0.68** | ≈ 136K | 保持现网行为，等于回落值 0.68 时不写入预设 |
| 1M（1,000,000） | **0.40** | ≈ 400K | 对齐 400K 自动压缩线 |
| 1.05M（1,050,000） | **0.38** | ≈ 399K | 400K 线不随窗口放大 |
| 2M / 4M | **0.20** / **0.15** | ≈ 400K / ≈ 600K | 下限 15% 钳制 |
| ≤ 64K 或缺窗口 | 无推荐 | — | 只读说明「缺少窗口信息或窗口 ≤ 64K，沿用预设默认 68%」 |

- **核心架构事实（`[代码实证]`）**：
  - 主会话不在 7 张角色卡片里（核心阈值表因此列全部可压缩目录模型，覆盖主会话与 `inherit` 角色）；`provider: 'auto'` 路由背后可挂多个不同窗口模型；`provider: 'agy'` 不受 DSH `compaction-basic` 管辖（agy 自管压缩）。
  - 宿主 `@deepseek-ai/dsh-compaction-basic` 只按**精确** `provider+model` 匹配 `modelPolicies`，非法条目会让 preset 挂载失败，故配置面 fail-closed：`compaction` 只含 `{ modelPolicies }`（0..64 条，每条 `{ provider, model, thresholdRatio }`），拒绝 `provider: inherit|auto|agy`、`model: inherit`、未知字段、重复对、越界或超过两位小数；`cordis.patch.yml` 的 `compaction-basic.config.thresholdRatio: 0.68` 继续作未匹配回落，**不新增全局 `defaultRatio`**。
  - 预设内 `compaction-basic` 位于 `cordis:group`/`group: true` 的 `compaction` 组（`cordis.patch.yml:77–95`），与 `command-compact`、`tool-result-pruner` 同级。
  - 物化不直接读写 `cordis.patch.yml`：`configEditor.configuration()` 取 `entry.options.id === 'preset-easydev'` 行的 `inherited` 为底，仅浅克隆到 `compaction-basic.config` 的脊柱（保留兄弟插件、表达式对象与其它 config 键），`canonicalDeepEqual` 等价则跳过 `editor.edit()`（零 preset 代际抖动），否则 `editor.edit(entry, (_curr, latestInherited) => nextDeclaration)`；任何异常都不重抛，`easydev-config` 已保存不因 sync 失败回滚，UI 常驻警告点名 `compactionSync.message`。这取代了旧版「只能从根级服务注入、不能改 preset 内嵌插件」的保守假设，同时保持「保存配置不重载 preset」不变量（`.volatile()` 根配置照旧）。
  - **加载时自动物化（`plugin/lib/compaction-bootstrap.js`）**：`easydev-settings-rpc` 的 `apply()` 经 `ctx.inject(['loader', 'configEditor', 'easydevConfig'])` 调 `createCompactionBootstrap({ ctx, catalog, getConfig, logger }).run()`——先 `loader.await()` 等 Host Loader 各 fiber 就绪，再读 `readDshModelCatalog()`（`createModelCatalog` 新增只读方法，复用 30s TTL 缓存、不触发 `refresh`），`overrides` 每次尝试都从当前 `easydev-config.compaction.modelPolicies` 重读，再调 `syncPresetCompactionPolicies`。`synced` 记一条 `logger.info`、`unchanged` 静默（幂等，后续每次加载零写盘）；目录不可用 / `preset_entry_not_found` / `compaction_plugin_not_found` / `edit_failed` 按 `[300, 1200, 3000]` 毫秒有界重试（最多 3 次重试、共 4 次尝试，`setTimeout` 句柄 `unref()`），用尽后 `logger.warn` 降级并返回带 `attempts` 的结构化结果；无 `configEditor` / `configuration()` 立即跳过、零定时器零副作用；`run()` 永不抛，并发调用共享同一 in-flight promise。`0.68` 仅为未匹配路由 / 同步被跳过时的回落；保存时同步路径不变。
  - 生效值等于回落值 0.68 的条目不写入 `modelPolicies`，全空则删除该键：纯 200K 默认配置不产生任何 preset 覆盖。
- **接口面（已落地）**：`models/list` 的 `dshCatalog[]` 条目带 `contextWindow`（`modelController.catalog()` 自带窗口优先，缺失时有界并发（上限 4）`try/catch` 用 `llm.resolveModelInfo(provider, model)` 的 `context.contextWindow` 回填，单模型失败只告警并省略该字段）；目录读取实例级 30 秒 TTL 缓存 + in-flight 去重，`models/list { refresh: true }` 绕过并刷新。**只读 `compactionSummary` 已移除（0.50.x）**——设置页由 `models/list` 的 `dshCatalog` + `config.compaction` 现算，`config/get` 仅附只读 `routing`，`config/save` 附紧凑 `compactionSync`（`{ status: 'synced' | 'unchanged' | 'skipped' | 'failed', policyCount, reason?, message? }`）；`routing` / `compactionSync`（及旧字段 `compactionSummary`）回传按未知顶层键被拒绝。客户端草稿键 `compaction.<provider>/<model>`（整数百分比），`snapshotConfig` 含 `compaction` 并排除只读字段，保存载荷 `{ roles, workflow, models, compaction }`；改 `client/*.tsx` 后已 `npm run build:client` 重建 `client/bundle.js`。
- **真实宿主验证（已通过，`v0.51.8`）**：真实 DSH 宿主 Plugins 设置页保存返回绿色横幅「配置已保存，已应用到当前 Host，后续派发即用新配置（压缩阈值无变化，未重建预设）」，确认 `compaction-bootstrap` 与 `compaction-sync` 的 `canonicalDeepEqual` 幂等跳过生效，无 `skipped`/`failed` 警告且不触发 preset 重建。
- **本次刻意省略（演进触发条件）**：不做全局 `defaultRatio` 编辑项；不支持 provider/model 前缀或通配匹配；不做 272K/1.05M 阶梯价悬崖（tariff cliff）自动识别——推荐公式只看窗口，不读计费表；不管理 `provider: 'agy'`；`RoleCard.tsx` 只读透显、卡片内不放可编辑输入；`easydev_get_config` 不输出 compaction；不新增 RPC 端点（只用 `config/get`、`config/save`、`models/list`）；`modelPolicies` 上限 64 条；缺窗口或窗口 `≤ 64K` 的模型只读、不进可编辑行（需宿主目录先给出窗口）。

---

## 4. 上线验收指标、样本量门槛与回滚标准

每次变更对比前后数据，需覆盖**多形态样本（至少 3 类任务形态、每期 ≥ 30 个完整任务；Phase 0 确定性缺陷修复先由单测 + 2–3 次真实会话复测验收）**，效率提升与质量底线同时达标：

| 维度 | 指标 | 数据来源 | 达标预期 | 触发回滚/收紧条件 |
| --- | --- | --- | --- | --- |
| **编排效率（新增主指标）** | 单任务总步数 / 墙钟耗时 / 计费输入 Token | 会话用量 + 编排埋点 | **Phase 0 显著下降** | 持平或出现新误拦截 |
| **审批健康（新增）** | `SPEC_NOT_APPROVED` 因漏传 `stage` 触发率 & `missing_stage_with_spec_ref` 拦截频次 | `audit-events.jsonl` 的 `dispatch_rejected`（Phase 1 新增，**旧 4 类事件采不到**） | `SPEC_NOT_APPROVED` **降至 0**；`missing_stage_with_spec_ref` 同步趋近 0 | 误伤合法 `standalone`/`dev` 带 `specRef` 审查 |
| **设计交接（新增）** | 设计落盘后主代理转抄步数 / `agy` 设计产物字节数 | 会话轨迹 + `settlement.outputChars` + `settlement.designOutputOutcome`（截断回收可观测） | **转抄从 ~12 步降至 1–2 步**；设计 JSON 体积与截断率明显下降 | 生成的 `design.md` 出现字段截断、`blockedQuestions` 丢失或格式损坏 |
| **质量底线** | 独立审查打回率（P0/P1） | `settlement.verdict`（Phase 1 需补 `onAgySettled` 写 `settlement`；DSH 代码审 `verdict: null` 单列不计分母） | 持平或下降（**绝不削弱设计审/代码审**） | 较基线显著上升 |
| **工具效率** | 单任务工具输出 `modelChars`（P50 / P90） | `tool_io` 聚合（从落盘 JSONL 统计，非内存 ring） | 持平或下降 | Phase 3 上线后无收益则下线 |
| **上下文健康** | 自动压缩触发率 / 272K 阶梯价越界率 / 循环压缩 | `audit-events.jsonl` 的 `compaction` 审计事件（`event`/`shadowedCount`/`shadowedTokenCount`/`omittedCount`，本轮新增）+ 会话日志（≥30 任务采样为后续观察窗口） | 阶梯价 0 误触发 | 频繁循环压缩或越界率上升 |

---

## 5. 明确暂不采纳的事项

1. **绝不削弱或砍掉设计审（`designReview`）与代码审（`review`）质量门，也不把交前整仓验证责任外推**
   - **依据**：`[实测证据]` 尽管等待子代理/审查占用了大量墙钟时间（本次约 25 分钟），但设计审真实捕获了高价值 P1 逻辑缺陷（`isManagedAccessPolicy` 过严误判真实策略响应），质量门完全回本；`[代码实证]` `rules/base.md:18/38`、`engineering.md:23` 要求交前整仓检查且默认不 push，不能由 dev 自查或 CI 兜底替代。
2. **在多形态采样数据证明瓶颈前，暂不投入分叉 A（`easydev_search`）、分叉 B（测试折叠）与盲目调小 `grepMaxMatches` / `readLimit`**
   - **依据**：`[实测证据]` 本次会话中三者命中收益 ≈ 0；`[代码实证]` 仓内核心文件普遍超 1100 行，硬砍 `readLimit` 反增串行轮次。
3. **不改写 Bash 命令接入外部 `rtk` 二进制，不做 Rust 原生文件索引**
   - **依据**：`[代码实证]` `package.json` 零运行时第三方依赖与 Windows 11 兼容性约束。
4. **不放开 `bash-sandbox` 的 `maxSpillBytes: 1`（不为保留完整测试日志落盘未脱敏原文）**
   - **依据**：`[代码实证]` `cordis.patch.yml:46` 安全红线；若未来确需日志落盘，只能放在 `result-guard.js` 脱敏之后。
5. **不将全局 `thresholdRatio` 一刀切调低（如全局 `0.25`）**
   - **依据**：`[代码实证]` `cordis.patch.yml:84–95`；全局调低会误杀 200K 渠道，须走 Phase 4 按模型差异化治理。
6. **暂不将跨会话 `Handoff Snapshot` 纳入前期阶段**
   - **依据**：在编排层止血与多形态埋点完成前属于额外工作流复杂度，留作远期可选扩展。
7. **不改变 `design` 的 JSON schema 输出契约、不放开 `design` 子代理写权限**
   - **依据**：`[代码实证]` `design-prompt.md:22` / `design.schema.json` / `validateAgyStructuredShape` 强约束 JSON，`blockedQuestions` 由 JSON 提取并驱动未决决策门禁（G1）；`ROLE_TOOL_ALLOWLISTS.design`（`delegation-boundary.js:24`）刻意不含 `write`/`edit`。写盘统一由插件在结算前钩子代写，不以重载 `preset-easydev` 或放权为代价。

---

## 附录：预期收益与覆盖范围参考

> `[实测证据 + 理论推断]` 以下区分“本次会话实测归因”与“泛化预期”，不作为跨所有仓库形态的刚性承诺。
>
> **归因口径**：按步级 `usage` 统计，被删步骤按其整段上下文计费 + 其内容不再被后续步骤重复 cache-read 估算；97.7% of billed input 为 cacheRead，实际账单节省更受 output tokens 与墙钟影响；P0-1 与 P0-2 在后续步骤的上下文缩减存在下游重叠，已从汇总区间中扣除。

| 阶段 | 核心举措 | 预期收益形态 | 质量影响 |
| --- | --- | --- | --- |
| **Phase 0（已落地）** | P0-1 审批路由 + P0-2 插件代写 `design.md`（含截断回收/标题归一化/DSH 版本头守卫）+ P1-3 探针止损 + P1-4 整仓检查恰好 1 次 | 类似“诊断+中小改动”会话可省 **~28–33 步（~21%–25%）、~8–9 分钟（~15%）、~6.3–7.0M billed input tokens（~30%–33%）**；7 天实测 `SPEC_NOT_APPROVED=0`、`designOutputOutcome: written=4` | **P0-1 提升审批可信度**，P0-2 减少人工抄错并拦截残缺截断产物，质量门零削弱 |
| **Phase 2（主体已落地，P2-5 可选）** | `wait_agent` 进度回传 + Schema 对齐 + 规则微调（已落地）；references 瘦身 P2-5（待选） | 减少盲等不确定性与参数摩擦；若继续做 P2-5 预计再降 doc 读取量 | 中性（保持单一事实源，不删约束） |
| **Phase 3（数据门控 · 已关闭）** | `easydev_search` / 测试通过行折叠 / 无损清洗 | 7 天 4,793 事件实测 `grep` 截断率 `0%`、`bash/test` 占比 `0.4%`，未触发门槛，正式搁置 | — |
| **Phase 4（已落地并实机验证）** | 按模型可配置的自动压缩阈值（设置页按模型推荐/覆盖 + 加载时与保存时物化进 `preset-easydev` 的 `compaction-basic.modelPolicies`） | 1M 模型默认 40%（≈ 400K 线）、1.05M 38%、200K 保持 68%，守住 1M 模型 ~400K 有效注意力区 | 防止超长会话失焦与小窗口过早压缩；真实宿主保存已核验幂等跳过、零预设抖动 |
