# EasyDev 下一阶段优化演进方案（v0.53.0+ / `OPTIMIZATION-PLAN-next`）

> **基线**：`v0.53.0`（commit `a8b07ca`，已完成 Stage 1–4 缺陷止血、E1–E6 硬约束与 `plugin/lib/agy/` 仓内收拢）。  
> **核心原则**：
> 1. **Enforced over Told**：真正需要硬约束的边界必须在运行时代码（`role-prompt.js`、`design-output.js`、`guard.js`、`todo-manager.js`、`unified-control.js`）中显式校验并覆盖 `agy`/DSH 双路径，不把仅拼进提示词的 JSON Schema 当作运行期强校验。
> 2. **能并行则并行（按写集波次，不按章节序号串行）**：把“写集互斥即可并行”从纯提示词升级为 `todo-manager` 伪依赖提示 + `wait_agent` 漏并行观测。
> 3. **零外部运行时依赖 & 护栏零绕过**：保持 `@local/easydev` 纯 JS、零 `dependencies`；复用 DSH 宿主已有能力，不重复造轮子。
> 4. **小步拆分、先取证再加功能**：性能优化一律补齐统计口径与最小样本门槛后再开工。

---

## 一、问题基线与宿主边界

### 1.1 设计产物膨胀实测（样本：`scratch/opt-plan/design.md`，`22,714 B`）

上轮四阶段全量设计的 `design.md` 达 `22.18 KiB`（超 `full` 16 KB 上限 +38.6%），根因集中在 3 处：
1. **`test_plan` 放错阶段，直接吃掉 ~5.4 KB（16 KB 配额的三分之一）**：`### 闭合 E2E 测试计划` 自身占 `3,663 B`（16.1%），并把 12 个测试文件拽进 `change_manifest` 再占 `1,709 B`（其中 9 个与 `test_plan` 表格双写）。
2. **多节重复与超长职责**：`change_manifest` 与 `design` 双写参数串/白名单（~1.5 KB）；`decisions`/`risks`/`附录` 复述正文机制（~0.8 KB）；5 个旧文件删除机械铺行（`528 B`）；`references` 复抄正文已引过的 13 处 `file:line`（~0.5 KB）。
3. **软上限带“自签免责口子” + 多 PR 混塞单稿**：提示词（含 DSH 模板 `role-prompt.js:96`）允许“超限说明原因”即可放行，且 Host 告警不指出超标节分布，模型难以定点瘦身。

### 1.2 上轮 Stage 1–4 串行执行复盘（为什么能并行却没并行）

核对 `v0.53.0`（`a8b07ca`）全部 30 个改动文件的真实依赖与写集，**Stage 1–4 存在大量可并行空间，但实际按 4 个 Stage 彻底串行跑完了**：

| 真实可并行波次 | 涵盖项（跨原 Stage 1–4） | 生产写集（彼此完全互斥） | 为什么之前被迫串行 |
| :--- | :--- | :--- | :--- |
| **波次 1 · 片 A（护栏/路径线）** | P2-1 + P3-1 + P3-4 | `readonly-shell.js`、`command-guard.js`、`shared.js` | 原计划把 P3-1/P3-4 写在 Stage 4，被机械排到最后 |
| **波次 1 · 片 B（熔断线）** | P2-2 + P3-3（同文件一次改齐） | `route-breaker.js` | 被拆成 Stage 2 与 Stage 4 跑了两轮串行 |
| **波次 1 · 片 C（DSH 控制面线）** | P1-1 + P2-4 + P2-5 + P2-3 + P1-3 | `todo-turn-gate.js`、`git-snapshot.js`、`role-prompt.js`、`dsh-subagent-provider.js`、`unified-control.js` | 被拆成 Stage 1 与 Stage 2 串行 |
| **波次 1 · 片 D（`agy/` 收拢线）** | E1 + Stage 3 收拢 + E3/E5 + P3-2 | `plugin/lib/agy/*`、`model-catalog.js`、`settings-rpc.js` | 原计划拆成 Stage 1 原位改 + Stage 3 迁移 + Stage 4 补 signal 跑了 3 轮 |
| **波次 2 · 汇合收口** | 共享汇合点 + 文档 + 共享测试 | `role-delegation.js`、`SpecDesign.md` + 共享测试文件补齐 | 仅 `role-delegation.js` 是多片汇合点，抽到第 2 波即可 |

**4 个工程根因**：
1. **伪串行 `dependsOn` 绑架排程**：主代理机械按“1 个 Stage = 1 个 todo”建了 `Stage 1 → Stage 2 → Stage 3 → Stage 4` 串行链，`todo-manager.js:222` 的 `computeParallelHint` 只认 `dependsOn`，导致 `readyBatch` 永远只有 1 项。
2. **`parallelHint` 纯建议且零运行期观测**：`todo-manager.js:251` 只返 `advisory: true`；当 `readyBatch.length >= 2` 但主代理只派 1 片就调 `wait_agent` 时，Host 既无提醒也无审计埋点，也未检测“写集零交集却填了 `dependsOn`”的伪依赖。
3. **共享大测试文件制造虚假写集冲突**：生产代码完全无关的改动因共用 `tests/guard.test.mjs` 或 `tests/role-delegation.test.mjs` 触发 `WRITESET_CONFLICT`，被迫退回串行。
4. **`design.md` 缺并行波次信息**：`change_manifest` 仅平铺文件，未按互斥模块标明并行写片边界。

### 1.3 DSH `0.4.0-rc.2` 宿主真实边界（已对照 npm 源码核验）

- **宿主自带大输出落盘**：`@deepseek-ai/dsh-base` 在 profile root 层挂了 `spill-local` + `spill-policy`（`maxInlineTokens: 12500`），在 `tools/post-execute`（`prepend: true`）自动截断超大结果、落盘并附检索路径；`tool-result-pruner` 仅在上下文溢出恢复或摘要超限时触发；`image-offload` 已兜底图片超限重试。
- **EasyDev 两条关键约束**：
  1. `cordis.patch.yml:46` 设了 `maxSpillBytes: 1`（防未脱敏原始 stdout 提前写盘），故 `bash` 单流超 `64,000` 字节会**丢弃开头仅留最后 64 KB 尾部，不会完整落盘**；这 ≤64 KB 经 `guard.js` 脱敏后若仍超 `12500` token，才由 `spill-policy` 截断落盘。
  2. `dsh-spill-policy` 明确跳过 `exec.name === 'read'` 与 `Object.hasOwn(decision, 'value')`——故无范围全读大文件没有任何宿主落盘保护。
- **现存文案矛盾 Bug**：`plugin/guard.js:251-255` 在 `tools/execute` 追加「**已完整返回**」，与后续 `post-execute` 宿主截断及 `bash` 64 KB 截头直接矛盾。

---

## 二、移除 `test_plan` 后的测试设计落地闭环

移除设计文档里的 `test_plan` 不是弱化测试，而是把“验什么（What）”与“怎么测（How）”拆回各自最懂上下文的环节：

```text
[1. 设计阶段 delegate_design]   锁「验什么（What）」：新增轻量 `acceptance`（1–5 条可观测外部行为/不变量）
        │                       不写用例表、不指定测试文件、不抄 do_not_test 模板
        ▼
[2. 派发阶段 主代理]            锁「写集授权 + 并行波次 + 红测前置（Where）」：
        │                       ① `writeSet` 作为 G3 写边界唯一真源：主代理将生产写集 + 受影响测试路径并入 `writeSet`
        │                       ② 多个生产分片共用同一大测试文件时，将共享测试文件归并到其中 1 片或收尾波，避免虚假 WRITESET_CONFLICT
        │                       ③ `W≥2` 并行开发（新功能/Bug）时，按 `parallel.md` 由主代理先串行落最小失败红测并排除于各片 `writeSet`
        │                       ④ 若有高返工夹具要点（假时钟/并发窗口/临时目录），在 `delegate_dev` brief 附 1–2 句提示
        ▼
[3. 施工阶段 delegate_dev]      定「怎么测（How）」并红→绿落地：
        │                       ① 真实读完现有测试文件风格与 helper 后，按冻结设计的 `acceptance` + `validation_boundary` + `non_goals`
        │                         与 `engineering.md` 既有测试纪律（E2E 公开入口优先、表驱动合并、禁白盒防御单测）编写具体测试
        │                       ② 用 `--test-name-pattern` 红绿迭代，收尾跑受影响测试文件全量
        │                       ③ 交付回执逐项核销：`change_manifest`（生产改动）+ `acceptance` 每条对应的「测试文件 + 用例名 + 验证结果」
        ▼
[4. 独立审查 delegate_review]   审「覆盖完整性 + 反膨胀（Verify）」：
        (stage: "dev")          ① 对照 `design.md` 的 `acceptance` 逐条核对真实测试覆盖（缺关键验收覆盖 → P1 / 验收缺口）
                                ② 对照 `validation_boundary` / `non_goals` 与 `engineering.md` 拦截白盒碎片单测或伪测试
                                ③ 交付前由主代理在冻结快照执行恰好 1 次整仓完整检查
```

---

## 三、分阶段实施路线（小 PR 渐进式 + 自身可并行排程）

> **本方案自身并行排程示意**：**PR #1**（改 `guard.js`）、**PR #2**（改 `role-prompt.js`/`design-output.js`/`design.schema.json`/`references/`）与 **PR #3**（改 `todo-manager.js`/`unified-control.js`/`audit-log.js`/`parallel.md`）的生产文件写集**彼此完全互斥**，落地时即可直接同波并行（共享测试文件在收尾波合入）！

### PR #1：护栏提示与宿主 `spill-policy` 对齐（`G1`–`G2`）

| 编号 | 落点文件 | 具体内容 |
| :--- | :--- | :--- |
| **G1 · 修复 `largeOutputHint` 文案** | `plugin/guard.js`（L251–255） | ① 实跑 ~55 KB 文本（或大 `grep`）确认宿主 `spill-policy` 在 `easydev` preset 下生效；<br>② 删除「已完整返回」，且**严禁暗示“全文已落盘可查”**（因 `bash` 设了 `maxSpillBytes: 1`，超 64 KB 被截掉的开头不可回溯）。改为中性提示：`[easydev guard] 本次 ${tool} 输出较大（${modelChars} 字符 > ${limit}）；后续请只取所需片段（...），避免上下文膨胀。` |
| **G2 · 锁死 `post-execute` 不短路宿主 spill** | `plugin/guard.js`（L329–330）、`tests/optimization-phase012.test.mjs` | 补回归测试验证：当 `tools/execute` 已完成脱敏且 `post-execute` 无新改写时，`applyResultGuard` 原样透传上游 `decision`（不构造新 `{ kind: 'accept', value }`，避免触发 `dsh-spill-policy` 的 `Object.hasOwn(decision, 'value')` 跳过逻辑）。 |

---

### PR #2：移除 `test_plan`、新增 `acceptance` 并理顺 `writeSet` 职责（`T1`–`T4`）

| 编号 | 落点文件 | 具体内容 |
| :--- | :--- | :--- |
| **T1 · 代码层显式校验 + 双路径模板对齐** | `plugin/lib/prompts/design.schema.json`、`plugin/lib/role-prompt.js` | ① `design.schema.json` 删除 `test_plan`，新增 `acceptance`（`string[]`，1–5 条可观测外部行为/边界不变量，禁写用例表与测试文件名）；<br>② **代码层显式校验（不依赖 Schema 自动生效）**：`role-prompt.js#validateAgyStructuredShape('design')` 移除 `test_plan.e2e_cases`，新增校验 `acceptance`（非空数组、每项非空字符串、条目数 `1..5`），且若对象携带残余 `test_plan` 键则显式报缺失/非法；<br>③ 同步更新 `role-prompt.js` DSH 模板：**L94** 将“/测试计划”替换为“/验收标准（1–5 条可观测行为）”；**L96** 删除「超限说明原因」免责口子；**L85** 与 **L209** 将 `dev` 写边界明确为「**以 `writeSet` 为唯一写权限真源**，按 `change_manifest` 锁生产改动、按 `acceptance` 与 `engineering.md` 落 E2E 测试」。 |
| **T2 · 渲染器与 DSH 静态检查双路径同步** | `plugin/lib/design-output.js` | ① `RENDERER_SECTION_TITLES` 删 `'闭合 e2e 测试计划'`、增 `'验收标准'`；`renderDesignMarkdown` 删 `testPlan` 块、渲染 `### 验收标准（acceptance）`；<br>② `normalizeDesignBodyMarkdown`（`agy`）与 `inspectDesignMarkdown`（DSH）双路径统一检出正文私写 `测试计划`/`Test Plan`/`闭合 E2E` 标题（发 `DESIGN_FORBIDDEN_SECTION` 告警）；<br>③ DSH 路径在 `inspectDesignMarkdown` 中同步检查是否缺少 `### 验收标准` 节。 |
| **T3 · 规则与测试闭环文档对齐** | `plugin/lib/prompts/design-prompt.md`、`skills/easydev/references/{design,engineering,roles,review-bar,full}.md` | ① `design-prompt.md` 与 `design.md` 删除 `test_plan` 相关条款及“超限说明原因”口子，新增 `acceptance`（1–5 条）约束，写明多阶段拆稿指引（跨 ≥3 独立 PR 或 >15 生产文件按 Stage 独立冻结 `design-stageN.md`）；<br>② **`roles.md:47` 解决 `writeSet` 冲突**：明确 `change_manifest` 仅列生产/配置/文档及共享测试 harness，普通测试文件由主代理在派发 `delegate_dev` 时显式并入 `writeSet`（`writeSet` 为 G3 唯一真源）；<br>③ `engineering.md`、`roles.md:48,51`、`review-bar.md:90` 将测试落点与核销统一收口到「冻结设计的 `acceptance` + `engineering.md` 测试纪律」。 |
| **T4 · 测试夹具与单测同步** | `tests/role-prompt.test.mjs`、`tests/optimization-phase012.test.mjs`、`tests/agy-provider.test.mjs` | 全量更新 design 夹具（`test_plan` → `acceptance: [...]`）；补齐 `validateAgyStructuredShape('design')` 对 `acceptance` 空/超 5 条与残余 `test_plan` 键断言，及双路径 `DESIGN_FORBIDDEN_SECTION` 单测。 |

---

### PR #3：并行排程工程化加强（`P1`–`P3`，让“能并行的真正并行起来”）

| 编号 | 落点文件 | 具体内容 |
| :--- | :--- | :--- |
| **P1 · 伪串行依赖检测 & 缺写集提示** | `plugin/lib/todo-manager.js`（`computeParallelHint`，L218–259） | ① 新增 `disjointDependsOn`：扫描所有声明了 `dependsOn` 的 `pending` 项，若任务 `B` 依赖未完成任务 `A` 且**两者均声明了 `writeSet` 且 `findWriteSetConflicts === []`**（写集完全不相交），在 `parallelHint` 中列出 `[[A, B], ...]`，提示主代理核对是否属于按章节序号误建的伪串行依赖，无真实接口/构建前后置即可解除并行；<br>② 新增 `unscopedReadyIds`：当存在 ≥2 个就绪 `pending` 项却因未填 `writeSet` 导致 `readyBatch` 为空时，显式点名提示补写 `writeSet` 以解锁并行排程。 |
| **P2 · “可并行却只派 1 片就 `wait_agent`”运行期提醒 + 审计遥测** | `plugin/lib/unified-control.js`、`plugin/lib/audit-log.js`、`scripts/audit-report.mjs` | ① 主代理调用 `wait_agent` 且当前仅 1 个在途 `dev` 分片、同时 `parallelHint.readyBatch` 存在**与在途 `dev` 写集零冲突且已就绪的其他 `pending` 任务**且 `remainingSlots >= 1` 时：<br>   - 在 `audit-events.jsonl` 的 `wait_cycle` 记 `missedParallelReadyCount`（`audit-report.mjs` 汇总展示漏并行频次）；<br>   - 在 `wait_agent` 返回的文本中附一行非阻断提示：`[easydev parallel] 仍有 N 个写集互斥的就绪任务（<ids>）可与在途分片并行；非合法串行 S1–S4 时下轮请同轮并发派齐再 wait_agent`。<br>② **刻意不做硬拦截**：合法串行 `S1`–`S4` 或红测前置时仍允许单派，避免死锁或误拦。 |
| **P3 · 按写集波次排期 & 破除共享测试文件冲突** | `skills/easydev/references/parallel.md`、`skills/easydev/references/design.md`、`cordis.patch.yml`（`persona` 精简一句） | ① 明确**按互斥生产写集划分并行波次，禁止机械按文档 Stage 序号串行**；同文件跨阶段的多项小改动合并进同一 `dev` 分片一次改齐；<br>② 明确**共享大测试文件拆分纪律**：多个互斥生产分片共用同一测试文件（如 `tests/guard.test.mjs`、`tests/role-delegation.test.mjs`）时，优先将共享测试写入归并到其中 1 片或独立收尾波，禁止因抢同一个测试文件把所有生产改动退回串行；<br>③ 多模块设计稿在 `change_manifest` 或方案段一句话标明互斥写片分组，直接喂给主代理建 `easydev_todo` 并行批次。 |

---

### PR #4：16 KB 告警升级 + 轻量高信噪比查重（在 PR #2 观察几份新设计稿后再定细度）

> **克制边界**：**取消 18 KB 硬拒绝与 G4 `SPEC_OVERSIZED`**（防误杀历史/手写冻结稿，符合瘦身方向）；**不做全文行号计数告警**（避免与 `design.md:40` “数字必附实测命令或 `file:line`”冲突）。

1. **16 KB 软告警附 Top-3 分节字节账单（`sectionBytes`）**：
   - `plugin/lib/design-output.js`（`agy` 与 DSH 双路径）计算每节 UTF-8 字节数与占比；超 16 KB 时在 warning 直接列出 Top-3 超标节，引导主代理返修一轮或拆 Stage。
2. **代码层显式轻量查重（`lintDesignRedundancy`，严控误报）**：
   - **槽位单一归属**：`change_manifest` 仅列生产/配置/文档/共享 harness（代码层检查单条 `responsibility > 80` 字符或含定位行号、同目录 ≥3 条机械 `delete` 未合并；**不拦正文实测来源的 `file:line`**）；`references` 仅列外部 URL 或跨文档依据；`decisions` 仅写偏离/权衡理由（偏离原计划的决定禁止藏进附录）；
   - **跨节查重第一版仅查整句（≥30 字符）或长参数串重复**：不查普通符号名与文件路径，避免误报。

---

### 阶段 5：审计取证闸门 → 数据驱动轻量增强 & `codegraph` 实验分支

#### 5A. 审计取证补齐与决策闸门（先补分桶、设最小样本量）
- 在 `scripts/audit-report.mjs` 中为 `bash`/`grep`/`read`/`web_fetch` 补齐 `modelChars` 4 档分桶（`<8 KB`、`8–16 KB`、`16–45 KB`、`>45 KB`），并新增 `missedParallelReadyCount` 并行率汇总；
- **最小样本量门槛**：7 天窗口内须满足 **≥ 10 个有效会话** 且对应工具类调用 **≥ 50 次**（压缩类至少 **≥ 10 个长会话**），样本不足则延期决策：

| 候选项 | 准入实施门槛（须先满足最小样本量） | 未达标动作 |
| :--- | :--- | :--- |
| **O1 · `easydev_outline`** | `read` 占总 `modelChars` `≥ 35%` 且无范围读取 `≥ 40%`（宿主 `spill-policy` 跳过 `read`） | 暂缓，优化分段读引导 |
| **O2 · 调低宿主 `spill-policy.maxInlineTokens`** | `bash`/`grep`/`web_fetch` 的 `16–45 KB` 桶占比 `≥ 15%` **且实测确认可在 `easydev` preset 内隔离覆盖而不影响同 profile 其他 preset** | 不可隔离或未达标即放弃，沿用默认 `12500` |
| **O3 · 压缩后确定性工程状态快照** | 高频触发压缩且抽样证实存在压缩后遗忘 `todoId`/`writeSet`/`specRef` | 跳过不做，维持纯遥测 |
| **O4 · 冷启动快照 / `batch_search`** | 抽样确认同轮并发未生效且串行探索占明显耗时 | 保持暂缓/放弃（严禁借道给 `scout`/`design` 扩 git/shell 权限） |

#### 5B. 轻量内核增强（仅实施 5A 过门槛项，零外部依赖）
- **`O1` · `easydev_outline`**：纯 JS 只读工具（输入 1–20 路径，输出类/函数/方法/导出及精确行号，硬封顶 `≤ 8 KB`，走 `path-guard`/`result-guard`，放行给主代理与 `scout`/`design`/`review`/`dev`）。
- **`O2` · 宿主 `spill-policy` 阈值调优**：仅在 preset 隔离可成立且分桶达标时实施。
- **`O3` · 压缩后确定性状态快照**：扩展 `plugin/lib/compaction-telemetry.js`，监听 `compaction/end` 后从既有状态汇总 `≤ 1.5 KB` 活跃 `todoId`/`writeSet`/`specRef`/未裁决 `blockedQuestions` 重新锚定。

#### 5C. `codegraph` 可选伴侣实验（独立分支，默认关闭）
- **零包内依赖**：显式开关默认 `false`（禁默认 `auto`）；开启且宿主已挂 `codegraph_explore` 时，在 `plugin/policy.js` 与 `plugin/lib/delegation-boundary.js` 中**优先放行给 `scout`/`design`/`review`**（隔离大返回块不污染主窗口），并接入 `plugin/guard/result-guard.js` 脱敏。
- **`codegraph affected`**：仅联动改后第一步快查，交付前第二步整仓完整检查不变。
- **合入硬门槛**：在中大仓对比「关闭 vs 开启」的**含子代理总 token、端到端墙钟耗时与漏查率**，三项综合为正且零护栏回退才合入。

---

## 四、明确排除项（不做清单）

| 排除项 | 原出处 | 排除理由 |
| :--- | :--- | :--- |
| **自研 SQLite FTS5 输出外化（spool）** | `context-mode` | 与 DSH 宿主 `spill-local` + `spill-policy` 重复 |
| **任意脚本沙箱执行器（`ctx_execute`）** | `context-mode` | 冲突 `command-guard`/Seatbelt；原仓 ELv2 协议不可混入 |
| **自建并发命令执行器（`easydev_run_checks`）** | `agy-fast` | 重接 DSH 沙箱、授权与 `command-guard` 风险大于收益 |
| **自建多文件原子写工具（`apply_edits`）** | `agy-fast` | 割裂 DSH 原生 diff/checkpoint 与 `write-guard`/`writeSet` |
| **内嵌 Rust/WASM 解析器进插件包** | `codegraph` | 破坏 EasyDev 零运行时依赖定位 |
| **长会话截图委派规则写进 `AGENTS.md`** | `agy-fast` | 仅在 Antigravity 有实测依据；DSH 已自带 `dsh-compaction-image-offload` |
| **设计稿 18 KB 硬拒绝 & 全文行号计数告警** | 初版草案 | 18 KB 硬拒易误杀特殊/历史冻结稿；全文行号计数与 `design.md:40` 实测来源规则冲突 |
| **硬拦截单派 `wait_agent`** | 并行增强备选 | 存在合法串行 `S1`–`S4` 与红测前置，硬拦会造成死锁；改用非阻断提醒 + 审计遥测 |

---

## 五、分阶段验收与防回归矩阵

| 阶段 | 合并门槛（均需 `npm test` + `npm run check:client` 全绿） | 重点新增/核验单测 |
| :--- | :--- | :--- |
| **PR #1** | `guard.js` 文案不含「已完整返回」且不暗示全文可查；`post-execute` 不短路宿主 spill；实机验证 `spill-policy` | `guard.test.mjs`、`optimization-phase012.test.mjs` + 实跑 ~55 KB 验证 |
| **PR #2** | 全仓零残余 `test_plan` 引用；`acceptance`（1–5 条）在代码层与双路径模板全生效；`writeSet` 唯一真源落地零越界冲突 | `role-prompt.test.mjs`、`optimization-phase012.test.mjs`、`agy-provider.test.mjs`、`DESIGN_FORBIDDEN_SECTION` 双路径单测 |
| **PR #3** | `disjointDependsOn` / `unscopedReadyIds` 准确检出；单派 `wait_agent` 有互斥就绪项时记 `missedParallelReadyCount` 并附提醒、无互斥就绪项零噪声 | `todo-progress.test.mjs`（伪依赖与缺写集用例）、`optimization-phase012.test.mjs`（`wait_agent` 漏并行提醒与审计事件断言） |
| **PR #4** | 16 KB 告警附 Top-3 `sectionBytes`；轻量查重零误报（不拦正文实测 `file:line`、不误报正常符号名） | `design-output` 分节字节账单、超长 `responsibility`、3+ 机械 `delete` 与整句重复单测 |
| **阶段 5** | `audit-report` 补齐 4 档分桶 + 漏并行统计并过最小样本量；`codegraph` 实验分支输出含子代理总账 A/B 报告且默认关闭零影响 | `audit-report` 分桶与并行统计单测；过门槛内核项与 `codegraph` 脱敏/隔离单测 |
