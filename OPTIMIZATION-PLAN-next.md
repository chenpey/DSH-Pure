# EasyDev 下一阶段优化演进方案（`OPTIMIZATION-PLAN-next`）

> **严格边界**：本方案**完全不包含** [OPTIMIZATION-PLAN.md](./OPTIMIZATION-PLAN.md)（v0.52.2+ Stage 1–4：12 项缺陷/打磨、E1–E6 硬约束与 `plugin/lib/agy/` 收拢）中的任何事项；所有改造以 Stage 1–4 合并封板后的代码树为前置基线。  
> **核心原则**：
> 1. **Enforced over Told**：凡能通过 Schema、渲染器/静态检查器、Host 门禁与单测锁死的约束，一律下沉为工程硬约束，不依赖提示词自觉或作者自签免责。
> 2. **零外部运行时依赖 & 护栏零绕过**：保持 `@local/easydev` 纯 JS、零 `dependencies`；不重复造 DSH 宿主已有轮子。
> 3. **先取证、再加功能（瘦身优先）**：除确定性 Bug 与设计产物治理外，性能/Token/记忆类增强统一先过 `audit-report` 量化门槛。

---

## 一、与「正在做的优化（Stage 1–4）」对比与影响分析

对照当前工作区在途改动（30 文件 modified + 新建 `plugin/lib/agy/` 7 文件，Stage 1–4 均已落盘），逐项核查对下一阶段方案的影响及原计划成立性：

| 在途优化（Stage 1–4） | 对本方案的直接影响 | 原下一阶段优化项是否仍成立 | 衔接要求 |
| :--- | :--- | :--- | :--- |
| **Stage 1 · E2 (`role-prompt.js:439-449`)**：收紧 `validateAgyStructuredShape('design')` 为 9 字段（含 `test_plan.e2e_cases`）并同步了 3 个测试文件夹具 | **直接契约演进**：本方案要从设计文档彻底移除 `test_plan`，需将 9 字段进一步收敛为 **8 字段**并同步清理刚补齐的 `test_plan` 夹具 | **成立（且需顺序衔接）** | **必须等 Stage 1–4 合入后再启动 Next-Stage 1**，避免在 `role-prompt.js` 与 3 个测试文件上产生合并冲突 |
| **Stage 3 · 方案 A (`plugin/lib/agy/*`)**：删 5 旧 `agy-*.js`，收拢至 `plugin/lib/agy/` 与单一门面 `index.js`；补齐 E1/E3/E5 护栏 | **路径基线更新 + 安全底座增强**：下一阶段所有测试/权限锚点统一以 `plugin/lib/agy/*` 为准；`agy` 侧已无历史护栏欠债 | **全部成立（正向利好）** | 仅需同步 `tests/agy-provider.test.mjs` 的 design 夹具，无需再动 `agy/permission.js` 或 `acp-client.js` |
| **Stage 1/2/4 其余文件**（`todo-turn-gate` / `readonly-shell` / `git-snapshot` / `dsh-subagent-provider` / `unified-control` / `route-breaker` / `command-guard` / `shared`） | **零重叠、零冲突**：与本方案触及的核心文件完全正交 | **全部成立** | 无冲突 |
| **未改动文件**（`plugin/guard.js`、`plugin/lib/design-output.js`、`plugin/policy.js`、`plugin/lib/delegation-boundary.js`、`plugin/guard/result-guard.js`、`plugin/lib/compaction-telemetry.js`、`cordis.patch.yml`） | 本方案的 `guard.js` 文案修复、`design-output.js` 去重/限高、`outline`/压缩快照/`codegraph` 桥接落点均在未改动区 | **100% 成立** | 核验 DSH `0.4.0-rc.2` 宿主已自带 `spill-local`/`spill-policy`（`maxInlineTokens: 12500`）与 `image-offload`，仍坚持不做自研 FTS5 spool |

**结论**：正在做的 Stage 1–4 优化**没有使下一阶段任何核心目标失效**；唯一强耦合点是 Stage 1 刚落地的 `validateAgyStructuredShape('design')` 含 `test_plan.e2e_cases`——因此下一阶段必须在 Stage 1–4 封板后启动，并把“移除 `test_plan`”作为设计契约的显式演进步骤。

---

## 二、问题基线：设计产物为何失控膨胀与重复

以 `scratch/opt-plan/design.md`（`22,714 bytes` = `22.18 KiB`，超 16 KB 上限 **+38.6%**）实测剖析，膨胀并非“真写不下”，而是 **4 个结构性缺陷**叠加：

1. **`test_plan` 放错阶段，直接吃掉 ~5.4 KB（占 16 KB 配额 1/3）**：`### 闭合 E2E 测试计划（test_plan）` 自身占 `3,663 B`（16.1%），还连带把 12 个测试文件拽进 `change_manifest` 再占 `1,709 B`（其中 9 个与 `test_plan` 表格完全双写）。
2. **多节职责重叠，造成 ~3.0–3.5 KB 跨节双写/三写**：
   - `change_manifest` 与 `design` 双写相同参数串、白名单与行号（~1.5 KB）；
   - `decisions` / `risks` / `附录` 反复复述 `design` 正文已写明的机制（如 `notifyTerminalPersisted` 出现 3 次、`agy/index.js` 单例出现 3 次，~0.8 KB）；
   - `change_manifest` 5 个旧文件删除机械铺行（`528 B`）；`references` 把正文用过的 13 处 `file:line` 又抄一遍（~0.5 KB）。
3. **正文混入 21 处脆弱行号与微实现步骤**：既撑大 `design`（`8,657 B`），又会在前置 Stage 改代码后立刻漂移。
4. **软上限带“自签免责口子” + 4 个 PR 混塞单稿**：提示词允许“超限则在摘要末加一句说明原因”，Host 只有非阻断 warning，导致“属必要体量”零阻力过关。

---

## 三、分阶段实施路线（4 个独立阶段）

### Next-Stage 1：设计产物瘦身、去 `test_plan`、工程化防重复 + 护栏/Spill 对齐（PR #1，确定立即可做）

本阶段分三块：**(A) 彻底移除设计文档中的 `test_plan`**、**(B) 工程化防重复与 16 KB/18 KB 硬上限**、**(C) `guard.js` 与宿主 `spill-policy` 对齐**。

#### 1A. 彻底移除设计文档中的 `test_plan`（测试归位施工与验收阶段）

设计文档只锁**架构边界、公共契约、数据归属、非目标与可达失败恢复**；测试选型、用例配额、红测前置与夹具要点统一收口到 `skills/easydev/references/engineering.md`、`delegate_dev` brief 与 `delegate_review(stage: "dev")` 验收闭环。

| 改造点 | 落点文件 | 具体内容 |
| :--- | :--- | :--- |
| **T1 · Schema 与校验收敛（9→8 字段）** | `plugin/lib/prompts/design.schema.json`、`plugin/lib/role-prompt.js` | ① 从 `design.schema.json` 的 `required` 与 `properties` 删除 `test_plan`（保留 `additionalProperties: false`，从 Schema 层硬禁止模型输出 `test_plan`）；<br>② `role-prompt.js#validateAgyStructuredShape('design')` 删除 `test_plan.e2e_cases` 校验，收敛为 8 必填核心字段（`title`、`summary`、`recommendation`、`non_goals`、`validation_boundary`、`change_manifest`、`design`、`open_questions`）；<br>③ 同步更新 `role-prompt.js` L94（DSH 设计模板删“/测试计划”）与 L209（`dev` 施工约束去掉“闭合 E2E 测试计划”，改指 `engineering.md` E2E 优先纪律）。 |
| **T2 · 渲染器移除 + 禁现章节拦截** | `plugin/lib/design-output.js` | ① 从 `RENDERER_SECTION_TITLES` 删 `'闭合 e2e 测试计划'`，删除 `renderDesignMarkdown` 的 `testPlan` 渲染块；<br>② 在 `normalizeDesignBodyMarkdown` 与 `inspectDesignMarkdown` 增加禁现章节检测：若模型在 `design` 正文或 DSH 原文私自写入 `测试计划` / `Test Plan` / `闭合 E2E` 标题，触发 `DESIGN_FORBIDDEN_SECTION` 告警（超过硬上限时直接拒盘）。 |
| **T3 · 提示词与技能文档职责归位** | `plugin/lib/prompts/design-prompt.md`、`skills/easydev/references/{design,engineering,roles,review-bar}.md` | ① `design-prompt.md` 删除 `Closed E2E-first test_plan` 段落，明示“设计稿只声明可观测验收行为，不写测试用例表与测试文件清单”；<br>② `design.md` 删去 `test_plan` 节与审查项；<br>③ `engineering.md`、`roles.md`、`review-bar.md` 将“按 `test_plan` 落红测/核销”改为“按冻结设计契约与 `engineering.md` 测试纪律（E2E 优先、禁白盒防御单测、禁重复校验内部信任区）执行，核销基准为 `change_manifest` + 契约验收点”。 |
| **T4 · 测试夹具同步** | `tests/role-prompt.test.mjs`、`tests/optimization-phase012.test.mjs`、`tests/agy-provider.test.mjs` | 移除 design 夹具中的 `test_plan` 字段，更新 8 字段有序缺失断言，新增含 `test_plan` / 禁现标题的校验回归用例。 |

#### 1B. 工程化避免内容重复 + 16 KB/18 KB 硬上限（Enforced over Told）

仅靠提示词喊“不要重复”已被证实无效。本方案从 **槽位互斥、Schema 硬限、渲染器确定性查重、双阈值门禁与多阶段拆稿** 五层联动根治：

1. **槽位单一归属契约（Single-Home Rule，从结构上消灭重叠位）**

| 字段 / 章节 | 唯一允许承载的内容 | 严禁写入的内容（防双写） |
| :--- | :--- | :--- |
| `summary` + `recommendation` | 目标、顶层约束与选定路线（合计 ≤ 5 句） | 符号名、行号、错误码、逐阶段清单、自签超限理由 |
| `change_manifest` | **纯生产/配置/文档文件索引**（每行：`path` + `action` + `symbols` + 一句话职责 ≤ 80 字符；同目录 ≥3 个纯迁删合并为 1 条模式行） | 普通 `tests/*` 文件（共享测试 harness 除外）、参数串、错误码字面量、import 列表、具体行号 |
| `validation_boundary` | 外部信任边界入口 + 下游信任不变量（≤ 1 KB） | 重复列举具体文件行号或实现细节 |
| `non_goals` | 显式排除范围与 `out-of-spec` 形态 | 重复 `change_manifest` 的 `verify_only` 列表 |
| `design` | **唯一契约正文**：公共签名、数据结构、错误码字面量、状态机不变量、可达失败恢复、兼容迁移 | 重复 `change_manifest` 列表、源码行号级微指令（如 `981/1095 行 catch`）、测试计划、伪代码 |
| `decisions` | **仅放“非显而易见或偏离原计划的权衡理由”**（无则 `[]`） | 复述 `design` 正文已写明的机制本身（**注意**：偏离原计划的决定必须写在这里，严禁藏入附录） |
| `risks` | **仅放“残余/未完全消除的可达风险与缓解”**（无则 `[]`） | 把 `design` 中已实现的主流程机制换个说法再抄一遍 |
| `references` | 外部 URL、上游 RFC 或跨文档依据（纯仓内改动允许 `[]`） | **严禁把正文已引过的仓内 `file:line` 汇总重抄一遍** |
| `alternatives`（附录） | 仅多方案选型时的已排除方案（无则 `[]`） | 当前生效方案的任何约束或放宽理由 |

2. **Schema 硬上限（`plugin/lib/prompts/design.schema.json`）**
   - 为关键字段补充明确约束：`change_manifest[].responsibility` 设 `maxLength: 80`（物理上塞不下参数串和长段解释）；`summary` + `recommendation` 合计预算 `≤ 1,000 B`；`validation_boundary` 预算 `≤ 1,024 B`；并在 `design-prompt.md` 标明按节参考配额（`change_manifest ≤ 3.5 KB`、`design ≤ 7.5 KB`、其余合集 `≤ 3 KB`，中文 UTF-8 按 3 B/字计）。

3. **渲染器/检查器确定性查重（`plugin/lib/design-output.js#lintDesignRedundancy`，纯 JS 零依赖，DSH 与 `agy` 双路径共用）**
   - **`DESIGN_FORBIDDEN_SECTION`**：正文出现 `测试计划` / `Test Plan` / `闭合 E2E` 标题即告警；
   - **`DESIGN_MANIFEST_BLOAT`**：① `change_manifest` 出现普通 `tests/` 文件（排除 `harness`/`fixture`）；② 单条 `responsibility` 超 80 字符或含行号模式（`:NNN` / `NNN 行`）；③ 同目录出现 ≥3 条纯 `delete` 机械行未合并；
   - **`DESIGN_CROSS_SECTION_DUP`**：提取高特征字面量/签名片段（长度 ≥ 16 的反引号片段、全大写错误码常量、参数串），若同一高特征串在 `change_manifest.responsibility` + `design` + `decisions`/`risks` 跨 ≥3 节重复，或 `references` 重复列出 ≥4 个正文已出现的仓内 `path:line`，直接点名告警；
   - **`DESIGN_FRAGILE_LINE_REFS`**：`design` 正文中源码行号引用超过 8 处时告警，要求改用「文件路径 + 导出符号名」锚定，避免前置改动导致行号漂移。

4. **双阈值硬门禁 + 拆除自签免责口子（`plugin/lib/design-output.js` + `plugin/role-delegation.js`）**
   - **拆除免责口子**：从 `design-prompt.md` 与 `skills/easydev/references/design.md` 删除「超限则在摘要末加一句说明原因」的放行条款；
   - **`16 KB` 软上限（`DESIGN_SOFT_CAP_FULL_BYTES`）**：正常落盘，但强制输出**按节降序 `sectionBytes` Top-3 字节与占比** + `lintDesignRedundancy` 告警，主代理可直接定点 `send_message` 精简；
   - **`18 KB` 硬上限（`DESIGN_HARD_CAP_FULL_BYTES = 18 * 1024`，给中文 UTF-8 留 2 KB 缓冲）**：`agy` 与 DSH 双路径超过 18 KB 时，**拒绝落为正式冻结稿**，改为写入带 `## 设计输出（超限草稿 · 不可送审）` 横幅的回收稿，返回错误码 `DESIGN_OUTPUT_OVERSIZED` + Top-3 超标节账单 + 两项唯一合法出路（① 删重返修；② 按 Stage 拆稿）；
   - **G4 联动防绕过**：`delegate_review(stage: "design", specRef)` 与 `delegate_dev(specRef)` 前置校验磁盘体积与超限横幅，命中直接 fail-closed 返回 `SPEC_OVERSIZED`。

5. **多阶段强制拆稿阈值（`skills/easydev/references/{design,full}.md`）**
   - 凡跨 **≥3 个独立 PR/阶段** 或 **>15 个生产改动文件** 的任务，禁止压进单一 `design.md`；改为**按当前待施工 Stage 逐阶段冻结**（`scratch/<task>/design-stage1.md` 等，每份 4–8 KB），必要时配一份 `≤ 4 KB` 的跨阶段公共契约总纲 `design-overview.md`。既自然满足 ≤16 KB，又避免后期阶段微调连坐令整份 G4 `sha256` 失效。

#### 1C. 护栏与 DSH 宿主 `spill-policy` 对齐（对应 `G1`–`G2`）

| 编号 | 落点文件 | 具体内容 |
| :--- | :--- | :--- |
| **G1 · 修复 `largeOutputHint` 文案矛盾** | `plugin/guard.js`（L251–255） | ① 实跑一次 ~55 KB 文本（避开 `cordis.patch.yml:46` `maxSpillBytes: 1` 导致的 `bash` 64 KB 截头）或大 `grep`，确认宿主 `spill-policy` 在 `easydev` preset 下生效；<br>② 删去 `largeOutputHint` 中的「已完整返回」，改为中性提示（避免与宿主 `post-execute` 截断落盘提示互相打架）。 |
| **G2 · 锁死 `post-execute` 不短路宿主 spill** | `plugin/guard.js`（L329–330）、`tests/optimization-phase012.test.mjs` | 补回归测试锁死：当 `tools/execute` 已完成脱敏且 `post-execute` 无新改写时，`applyResultGuard` 原样透传上游 `decision`（不构造新 `{ kind: 'accept', value }` 触发 `dsh-spill-policy` 的 `Object.hasOwn(decision, 'value')` 跳过条件）。 |

---

### Next-Stage 2：审计取证闸门（零改码，用真实数据拍板 Next-Stage 3）

执行既有离线遥测聚合：

```sh
npm run audit:report -- --all-rotations --since 7d
```

按以下量化门槛决定 Next-Stage 3 实际只做哪几项（未达标直接跳过）：

| 候选项 | 观察指标（来源 `audit-report` + 抽样） | 准入实施门槛 | 未达标动作 |
| :--- | :--- | :--- | :--- |
| **O1 · `easydev_outline`** | `read` 占总 `modelChars` 比例、`hasRange: false` 占比、`isRepeatRead` 率 | `read` 占总 `modelChars` `≥ 35%` 且无范围全读占比 `≥ 40%`（宿主 `spill-policy` 明确跳过 `read`） | 暂缓，优先靠提示词引导分段读 |
| **O2 · 下调宿主 `spill-policy.maxInlineTokens`** | `bash` / `grep` / `web_fetch` 的 `largeOutput` 频次与 `10–45 KB` 分布 | `largeOutput` 占同类调用 `≥ 10%` 且大量落在 `10–45 KB` | 沿用宿主默认 `12500` |
| **O3 · 压缩后工程状态快照** | `compaction` 触发频次 + 压缩后 `TODO_ID_REQUIRED` / `todo_gate` 或会话遗忘抽样 | 7 天高频触发压缩，且确认存在压缩后遗忘 `todoId`/`writeSet`/`specRef` | 跳过不做，维持纯遥测 |
| **O4 · 冷启动快照 / `batch_search`** | 新会话前 3 轮重复侦察；同会话串行 `grep`/`glob` 轮次密度 | 抽样确认同轮并发未生效且串行探索占比高 | 保持放弃/暂缓 |

---

### Next-Stage 3：数据达标后的轻量内核增强（PR #2，按 Next-Stage 2 结果裁剪）

仅实施过门槛项，严守零外部依赖与最小权限：

1. **`O1` · `easydev_outline`（带行号多语言只读符号大纲）**：全新纯 JS 工具（非简单包装 `guards/codebase-map.mjs`），接收 1–20 个工作区相对路径，返回类/函数/方法/导出及**精确行号范围**，总输出硬封顶 `≤ 8 KB`，走 `path-guard` 与 `result-guard`，放行给主代理与 `scout`/`design`/`review`/`dev`。
2. **`O2` · 宿主 `spill-policy.maxInlineTokens` 调优**：复用宿主落盘与 `read`/`grep` 反查，验证在 `cordis.patch.yml` 中将阈值下调至 `5000–6000` tokens 的可行性与兼容性。
3. **`O3` · 压缩后确定性工程状态快照（Compaction State Anchor）**：扩展 `plugin/lib/compaction-telemetry.js`，监听 `compaction/end` 后直接从 EasyDev 既有状态源汇总 `≤ 1.5 KB` 确定性状态（活跃 `easydev_todo`、`writeSet`、已过审 `specRef` 路径、未裁决 `blockedQuestions`、在途子代理）重新锚定进上下文。
4. **`O4` · 轻量冷启动快照（低优）**：仅过门槛时做 `<100 ms` / `≤ 1.5 KB` 首轮摘要；`batch_search` 继续暂缓，严禁借道给 `scout`/`design` 扩充 git/shell 权限。

---

### Next-Stage 4：`codegraph` 可选伴侣实验（独立实验分支，默认关闭）

零包内依赖，参考 Magpie / EasyDSH 伴侣模式，单独分支做对照评估：

1. **`C1` · 显式开关桥接（默认 `false`，禁默认 `auto`）**：开启且宿主已挂载 `codegraph_explore` 时，在 `plugin/policy.js` 与 `plugin/lib/delegation-boundary.js` 中**优先放行给 `scout`/`design`/`review`**（隔离大返回块，避免污染主会话窗口），并接入 `plugin/guard/result-guard.js` 脱敏。
2. **`C2` · `codegraph affected` 仅联动“改后快查”**：工作区已有 `.codegraph/codegraph.db` 且显式启用时，用于两步检查第一步精准选单测；交付前第二步整仓完整检查不变。
3. **合入硬门槛**：在中大仓对比「关闭 vs 开启」的**含子代理总 token、总墙钟耗时、漏查/误判率**，三项综合为正且零护栏回退才合入主线。

---

## 四、明确排除项（不做清单）

| 排除项 | 原出处 | 排除理由 |
| :--- | :--- | :--- |
| **自研 SQLite FTS5 输出外化（spool）** | `context-mode` | 与 DSH 宿主 `spill-local` + `spill-policy` 重叠；调低宿主 `maxInlineTokens` 更轻更稳 |
| **任意脚本沙箱执行器（`ctx_execute`）** | `context-mode` | 多语言子进程与凭据透传冲突 `command-guard`/Seatbelt；且原仓为 ELv2 协议 |
| **自建并发命令执行器（`easydev_run_checks`）** | `agy-fast` | 需重接 DSH 沙箱、授权与 `command-guard`，复杂度和风险大于收益 |
| **自建多文件原子写工具（`apply_edits`）** | `agy-fast` | 割裂 DSH 原生 diff/checkpoint UI 与 `write-guard`/`writeSet` 边界 |
| **内嵌 Rust/WASM 解析器进插件包** | `codegraph` | 破坏 EasyDev 零运行时依赖定位 |
| **长会话截图委派规则写进 `AGENTS.md`** | `agy-fast` | 仅在 Antigravity 有证据；DSH 已自带 `dsh-compaction-image-offload`，无 DSH 实测前不加长规则 |

---

## 五、分阶段验收与防回归矩阵

| 阶段 | 合并门槛（均需 `npm test` + `npm run check:client` 全绿） | 重点新增/核验单测 |
| :--- | :--- | :--- |
| **Next-Stage 1** | Stage 1–4 已封板；`test_plan` 全仓零残留引用；`lintDesignRedundancy` + 16 KB/18 KB 双阈值 + G4 `SPEC_OVERSIZED` 全生效；`guard.js` 文案冲突消除且不短路宿主 spill | ① `role-prompt`：8 字段有序缺失断言（不再要求 `test_plan`）；② `design-output`：无 `test_plan` 渲染、`DESIGN_FORBIDDEN_SECTION` / `DESIGN_MANIFEST_BLOAT` / `DESIGN_CROSS_SECTION_DUP` / `DESIGN_FRAGILE_LINE_REFS` 检出、16–18 KB 附 `sectionBytes` 软告警、`>18 KB` 写超限回收稿返 `DESIGN_OUTPUT_OVERSIZED`；③ `role-delegation`：G4 拒收 `SPEC_OVERSIZED`；④ `guard`：`largeOutputHint` 去「已完整返回」、`post-execute` 透传不触发 `value` 跳过 spill；⑤ 实跑 ~55 KB 输出确认宿主 `spill-policy` 生效 |
| **Next-Stage 2** | 产出 7 天 `audit-report` 实测数据与四项准入结论 | 无代码改动 |
| **Next-Stage 3** | 仅合入过门槛项；新增工具 100% 过 `path-guard`/`result-guard` 与 0 外部依赖检查 | 按实际裁剪项补对应行为单测（如 `easydev_outline` 行号提取/敏感拦截/8 KB 封顶；`compaction/end` 快照 ≤1.5 KB） |
| **Next-Stage 4** | 独立实验分支产出总 token / 耗时 / 漏查率对照报告；默认关闭零行为影响 | 关闭态全绿；开启态仅授权角色可见 `codegraph_explore` 且输出过 `result-guard` 脱敏 |
