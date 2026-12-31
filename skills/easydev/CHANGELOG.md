# 更新日志

版本变更记录。最近一次更新见 [README](README.md)。

## 0.51.0 更新说明（2026-12-31）

按中版本升级：`@local/easydev` 0.50.1→0.51.0。两批「强约束优先」的编排/上下文/观测优化合并发布：① 上一批 5 项落地——模型目录缓存与并发回填、移除无消费方的只读 `compactionSummary`、design 溢出截断稿自动落盘、guard 大输出运行期提示与审计增强（`tool_io.commandSummary`/`largeOutput`、`compaction` 事件）、规则兜底；② 本批待验收回合结束闸门——`agent/turn-stopping` 硬门自动注入提醒并续一步，根治「已完成但忘标 todo done」滞留待验收。含 RPC 契约变更（移除 `compactionSummary`）与新增审计事件/字段，旧 `roles`/`workflow`/`models`/`compaction` 配置与既有调用方兼容。

- **模型目录性能与契约净删（`plugin/lib/model-catalog.js`、`plugin/settings-rpc.js`、`plugin/lib/compaction-policy.js`、`client/types.ts` 等 + 重建 `client/bundle.js`）**：`getDshModelCatalog` 加实例级 30s TTL 缓存 + in-flight 去重（仅缓存非 `unavailable`；`models/list { refresh: true }` 真绕过：generation 计数保证在途旧读取不覆盖新缓存）；`fillContextWindows` 改有界并发 4（保序、单模型失败只 warn 并省略）；`saveConfig(nextConfig)` 恢复单参、单次目录读取仅服务 `compactionSync`。移除无消费方的只读 `compactionSummary`（`config/get` 仅 `{...config, routing}`、`config/save` 仅附 `compactionSync`、删除 `getCompactionSummary`/`buildCompactionSummary` 与客户端类型/注释；设置页本就由 `models/list` 的 `dshCatalog` + `config.compaction` 现算）；`config/save` 仍按未知顶层键拒绝回传 `routing`/`compactionSync`/`compactionSummary`。
- **design 输出溢出截断稿（`plugin/lib/design-output.js`、`plugin/role-delegation.js`、`plugin/lib/agy-provider.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/lib/prompts/design-prompt.md`）**：新增 `renderTruncatedDesignDraft`（标题「设计输出（截断稿 · 仅供回收）」+ `DESIGN_OUTPUT_TRUNCATED` + 不得作为冻结设计 + 重跑指引；256 KiB UTF-8 安全截断；空文本返回 null）。agy design 结构化输出不可用时从 `pendingResult.text`（结算时即完整原始输出）生成截断稿并按既有 `writeDesignFileAtomically` 守卫落盘（首轮 EEXIST 不覆盖、续聊仅覆盖自有产物）；`structured.ok` 保持 `false`、终态新增 `designOutputTruncated: true`、warning 带 `DESIGN_OUTPUT_TRUNCATED`；写失败给双 warning。`settlement` 审计新增 `designOutputOutcome`（agy：`written`/`truncated_salvaged`/`truncated`/`write_failed`；DSH：`written`/`write_failed`/`empty`）；`design-prompt.md` 加输出体量约束（正文目标 ≤ 6 KB、`change_manifest` 每文件一行、不复述 brief）。
- **guard 大输出运行期提示 + 审计增强（`plugin/guard.js`、`plugin/lib/audit-log.js`、`plugin/lib/compaction-telemetry.js` 新增）**：`tools/execute` 脱敏后对**非 error 且带 `content` 数组**的结果按阈值超限追加一条模型可见提示块（`bash`/`execute` > 8192 字符；`read`/`read_image`/`grep`/`glob` > 32768 字符），不改 `value`、克隆 `content`；`tool_io` 新增 `largeOutput: true` 与脱敏 `commandSummary`（仅 shell 类、首行、去控制字符、先脱敏后截 ≤120；`pack` 不可用 fail-closed 省略；不落路径）。新增 `compaction` 审计事件（`role-delegation.apply()` 监听 `session/event` 的 `compaction/*`；白名单 `event: start|summary|end|prune|other`、`compactionId`、`sourceCommandId?`、`turn`、`shadowedCount`、`shadowedTokenCount`、`omittedCount`、`error` 仅代码样式白名单 `/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/`，自由文本省略；异常全吞），作为「上下文健康」采样数据源。
- **待验收回合结束闸门（`plugin/lib/todo-turn-gate.js` 新增、`plugin/role-delegation.js`、`plugin/lib/audit-log.js`）**：宿主在每轮最终答复落定前串行触发 `agent/turn-stopping`（`@deepseek-ai/dsh-agent`，payload `{ agent, turn, signal }`）；EasyDev 监听并在本会话 todo 快照仍有 `displayState === 'awaiting_review'`（且 `activeRunCount === 0`、`hasFailedRuns !== true`）项时，经 `agent.inject` 注入一条 `{ id, role:'user', content:[{type:'text',text}], source:{kind:'easydev-todo-gate'} }` 到 `next-step`，使回合多走一步强制提醒关闭（`[easydev_todo] 交付前闸门：仍有待验收项未关闭（…）` + 既有 `getSyncReminder` 文案 + `easydev_todo(op:"update", items:[{id:"<id>",status:"done"}])` 指引 + 每轮最多 1 次脚注）。每会话每 `turn` 最多注入 1 次（LRU 64 会话；`inject` 前先记 turn 防重入/防坏 inject 循环）；`signal` 中止、无 `agent.inject`、无会话、`getSnapshot` 抛错/缺失、`inject` 抛错一律安全跳过不阻断宿主；`pendingIds` 截断 8 而 `total` 保留真实数。新增 `todo_gate` 审计事件（`sessionId/turn/pendingIds/injected/reason?`，reason 8 值枚举单一来源：`injected`/`already_nudged`/`no_agent_inject`/`aborted`/`no_session`/`no_pending`/`snapshot_failed`/`inject_failed`，`no_pending` 不落审计；进控制 ring 不进 `toolIoRing`）。与 `wait_agent` 的被动 `maybeTodoReminder` 互补。
- **规则兜底（`rules/base.md` + 重生成 `rules/AGENTS.md`、`skills/easydev/SKILL.md`、`skills/easydev/references/{debug,engineering,full}.md`）**：`rules/base.md` 新增工具无关的「宽输出/长文档先取头部或计数确认形态再全量；收到运行期大输出提示后改用片段/落盘」；`debug.md` 探针纪律补「④ 宽输出先小后大」；`engineering.md` 补「长输出克制」；`SKILL.md`/`full.md` 补 1 句回合结束闸门说明（保留既有字面断言）。
- **测试与验证**：`tests/presets-config.test.mjs`（目录缓存 TTL/in-flight/refresh 并发两读与旧结果不回写/失败不缓存/并发窗口回填；compaction 校验/推荐/生效策略/摘要口径移除）、`tests/settings-rpc.test.mjs`（`config/get` 不读目录且无 summary、`config/save` 单次目录读取 + `compactionSync` + 拒收只读键）、`tests/optimization-phase012.test.mjs`（design 截断稿落盘/EEXIST 续聊/outcome 白名单；guard 阈值边界 8192/8193、32768/32769、`grep/glob/read_image`、error 信封、`pack` 缺失 fail-closed；compaction 四事件映射 + `error` 白名单；`recordTodoGate` 白名单）、`tests/role-delegation.test.mjs`（todo 闸门纯函数、安全降级、真实 `apply` 接线与跨会话隔离、消息形状/去重/审计序列）、`tests/client-contract.test.mjs`（`compactionSummary` 移除后的契约断言）、`tests/guard.test.mjs`/`tests/commands-audit.test.mjs` 跟进。收尾实测（`/Users/chenpey/workspace/easydev`）：`npm test` **672/672**、`npm run test:browser` **26/26**（零 console/page error、零 ≥400 响应）、`npm run check:client` 通过、`node scripts/compose-rules.mjs --check` 通过、`python3 skills/easydev/tests/test_ledger.py` **7/7**（本机无 pytest 模块，用其 stdlib 直跑入口；ledger 未改，CI 安装 pytest 后跑同一文件）。独立审查（stage: dev）：上一批 `approve（条件放行）`，1×P2（`refresh` 未绕过在途读）+ 2×P3（不可达 `overflowPath` 回收分支、计划文档残留 `compactionSummary`）+ 审计 `error` 脱敏加固全部修复并补边界用例；本批 `approve` 零 findings（仅 2 条非阻断小注，LRU 注释已修）。
- **文档 / 版本**：`SpecDesign.md`（RPC 契约、目录缓存/并发、截断稿与 `designOutputOutcome`、`compaction` 与 `todo_gate` 审计、guard 大输出提示、§3.7 回合结束闸门、§4.1 强制项）、`README.md`（对外行为与审计字段）、`OPTIMIZATION_PLAN.md`（Phase 1 埋点补 `commandSummary`/`largeOutput`/`compaction`/`todo_gate`、P0-2 截断回收、§4 上下文健康数据源）；`package.json`、`package-lock.json`（顶层与 `packages[""]`）0.50.1→0.51.0；`README.md` 当前版本 `0.51.0`、`SpecDesign.md` 版本 `v0.51.0`。
- **刻意省略与未验证项**：移除 `compactionSummary` 属插件内 RPC 只读字段（自身客户端同步改动，无外部消费方）；`read/write/edit` 不落路径摘要；`llm` 回退路径目录读取仍串行；未在真实 DSH 宿主实测回合结束闸门的 `agent.inject` 续步往返与 guard 提示在真实 transcript 的呈现（依据宿主 `app.asar` 源码前提 + 测试替身/harness 验证）；「上下文健康 ≥30 任务采样」仍为后续观察窗口（本轮仅交付 `compaction` 审计数据源）；目录缓存为 `createModelCatalog` 实例级（root 与 preset 作用域各一份，不跨 realm 共享）。

## 0.50.1 更新说明（2026-12-31）

按小版本（修订）升级：`@local/easydev` 0.50.0→0.50.1。设置页两块模块上下换位：把「核心场景自动压缩阈值」区块整体下移到「辅助角色」模块之后，配置卡自上而下改为「更新横幅 → 工作流软预算与并发上限 → 模型路由 → 核心场景（设计 / 开发 / 独立审查三场景角色卡）→ 辅助角色（标题 + scout/research 角色卡 + 其压缩阈值表）→ 核心场景自动压缩阈值表 → Provider 说明」。只调整区块顺序，表内容、共享数据（`config.compaction.modelPolicies` 与 `compaction.<provider>/<model>` 草稿键）、回显与保存逻辑、角色卡片只读透显均不变；「见下方阈值表」等方向性文案在新顺序下仍成立（各表仍在全部角色卡下方）。不新增配置项、RPC 字段或工具。

- **布局（`client/RoleModelSettings.tsx` + 重建 `client/bundle.js`）**：JSX 中 `辅助角色` 标题 + `AUX_ROLES` 卡片 + `CompactionSection scope="aux"` 与 `核心场景自动压缩阈值` 标题 + `CompactionSection scope="core"` 两个整块互换位置；文件头布局注释同步。`data-compaction-scope="core|aux"`、标题/hint 文案、Props、sticky 操作条与 loading/empty 分支均未改。
- **测试**：`tests/client-contract.test.mjs` 的顺序断言扩展为「核心场景卡片 < 辅助角色 < 核心场景自动压缩阈值标题 < core 表，且 aux 表在 core 表之前」；`tests/browser/ui.test.mjs` 新增视口无关的纵向顺序断言（`getBoundingClientRect().top + scrollY`：设计场景卡 < 辅助角色标题 < aux 表 < 核心场景自动压缩阈值标题 < core 表）。收尾实测：`npm test` **658/658**、`npm run test:browser` **26/26**（零 console/page error、零 ≥400 响应）、`npm run check:client` 通过（`client/bundle.js matches client/index.tsx`）；独立审查（stage: dev）approve、零发现。
- **文档 / 版本**：`README.md` 能力条目改为「「辅助角色」与「核心场景自动压缩阈值」两个区块，后者位于辅助角色下方」；`SpecDesign.md` 自上而下顺序同步；`package.json`、`package-lock.json`（顶层与 `packages[""]`）0.50.0→0.50.1；`README.md` 当前版本与 `SpecDesign.md` 版本同步为 `0.50.1` / `v0.50.1`。
- **刻意省略与未验证项**：未改 `plugin/**`、`cordis.patch.yml`、`rules/**`、样式（`client/styles.ts` 无依赖兄弟顺序的选择器）；未在真实 DSH 宿主上目测新顺序（浏览器回归在仓库 Playwright harness 上验证）；未同步用户主目录 `~/.dsh/AGENTS.md`。

## 0.50.0 更新说明（2026-12-31）

按中版本升级：`@local/easydev` 0.49.0→0.50.0。落地 `OPTIMIZATION_PLAN.md` Phase 4 的「按模型上下文自动压缩阈值」：设置页在「核心场景」与「辅助角色」两处按精确 `provider/model` 编辑 DSH 自动压缩 `thresholdRatio`，推荐值由模型上下文窗口自动带入为默认生效值、可修改；只持久化用户显式覆盖，保存时物化进宿主 `preset-easydev` 声明由 `@deepseek-ai/dsh-compaction-basic` 按路由匹配。新增顶层配置项与 RPC 只读字段，旧的 `roles`/`workflow`/`models` 配置与调用方完全兼容。

- **策略与配置（`plugin/config.js`、`plugin/lib/compaction-policy.js` 新增、`plugin/lib/compaction-sync.js` 新增）**：`easydev-config` 新增顶层 `compaction: { modelPolicies: [{ provider, model, thresholdRatio }] }`（仅存显式覆盖；`normalizeCompaction` 校验仅允许 `modelPolicies`、≤64 条、仅真实 DSH provider（拒绝 `inherit`/`auto`/`agy`，大小写不敏感）、`model` 非空且非 `inherit`、`(provider, model)` 唯一、比例 `0.15–0.90` 且最多两位小数并归一化，固定键序冻结；`buildCordisConfigSchema` 同步加节点，root 仍唯一 `.volatile()`，缺省配置向后兼容）。纯函数 `recommendThresholdRatio`（`min(W×0.68, 400000)/W` 取两位小数、钳制 `[0.15, 0.90]`，`W ≤ 65536` 返回 `null`）、`thresholdTokensFor`（`floor(min(W×r, W−32768))`，与宿主引擎公式一致）、`formatTokenCount`、`resolveEffectiveModelPolicies`（目录内可压缩模型取 `覆盖 ?? 推荐`、等于回落 0.68 的条目不写、目录外覆盖保留、按 `provider/model` code-point 排序）、`buildCompactionSummary`（目录内无可用窗口时如实报 `fallback` 68%，目录外覆盖保留 `override`）；模块零 Node 内置依赖，Host 与 Web client 共用同一份（esbuild 内联进 `client/bundle.js`）。物化 `syncPresetCompactionPolicies(ctx, { dshCatalog, overrides })` 经 `configEditor.configuration()` 取 `preset-easydev` 的 `inherited`（当前 bundle 声明）为底、递归下钻 `cordis:group` 找到 `compaction-basic` 后只浅克隆到其 `config` 脊柱（保留兄弟插件/表达式/其它 config 键），`canonicalDeepEqual` 等价则跳过 `editor.edit()`（不重建 preset 代际），`edit()` 回调内按最新 `latestInherited` 重算并同步 `policyCount`；`configEditor`/`configuration`/preset 行/插件缺失或 `edit()` 失败一律不重抛，返回 `CompactionSyncResult`（`synced`/`unchanged`/`skipped`/`failed` + `reason` + `message`），`easydev-config` 保存不回滚。
- **目录窗口与设置 RPC（`plugin/lib/model-catalog.js`、`plugin/settings-rpc.js`）**：`getDshModelCatalog()` 为 `dshCatalog` 条目补 `contextWindow`（`modelController.catalog()` 路径逐模型 `llm.resolveModelInfo(...).context.contextWindow` try/catch 回填，失败仅 warn 并省略字段；`llm`/`modelCatalog` 路径同样保留）。`config/get` 附只读 `compactionSummary`；`config/save` 改调 `saveConfig(config, { includeCompactionSummary: true })`，在同一次目录读取内完成物化与摘要（`saveConfig` 默认返回形状不变，`plugin/commands.js` 的 32 KiB 上限不受影响），`config/save` 仍拒绝回传 `compactionSummary`/`compactionSync`/`routing` 等只读键。
- **设置页 UI（`client/CompactionSection.tsx` 新增、`client/RoleModelSettings.tsx`、`client/RoleCard.tsx`、`client/dsh-model-helpers.ts`、`client/numeric-drafts.js`、`client/styles.ts`、`client/types.ts`、重建 `client/bundle.js`）**：「核心场景」区新增「核心场景自动压缩阈值」区块，按模型列出全部可压缩目录模型（主会话与 `inherit` 角色可落到的任一模型）+ 核心角色具体/路由模型 + 目录外显式覆盖；「辅助角色」区渲染自身 direct/路由模型，与核心区经 `inherit` 重叠的模型折进可展开的 `<details class="easydev-compaction-shared">`（展开同样可直接修改）。每行显示窗口、百分比输入（15–90 整数、`aria-invalid` 与草稿阻塞保存一致）、`触发点 ≈ XXX K tokens`、`推荐 NN%`、`已自定义`、「恢复推荐」；只读行（目录外覆盖、目录内无窗口/≤64K 模型）给出原因提示（「不在当前模型目录（恢复上线后按此阈值生效）」/「缺少窗口信息或窗口 ≤ 64K，沿用预设默认 68%」+「已保存的自定义值未生效」）并提供「移除覆盖」；`RoleCard` 底部新增只读透显（`自动压缩：40%（≈ 400K，推荐）` / `跟随主会话模型` / `由 agy 宿主管理` / 路由模型数）。`snapshotConfig` 纳入 `compaction` 并排除只读字段；保存载荷严格 `{ roles, workflow, models, compaction }`；保存通知区分阈值已同步预设 / 无变化未重建预设 / Host 不支持同步 / 写入预设失败（原预设已保留），既有 `Host 未提供 configEditor，重启 DSH 后不会保留。` 文案不变。
- **测试与验证**：`tests/presets-config.test.mjs`（`compaction` 校验正反例、schema 节点、推荐/触发点边界、生效策略与摘要口径、`syncPresetCompactionPolicies` 全诊断与不重抛、`latestInherited` 漂移后 `policyCount`）、`tests/settings-rpc.test.mjs`（`models/list` 窗口回填与失败隔离、`config/get` 摘要、`config/save` 单次目录读取 + 回退分支 + 拒绝只读键回传）、`tests/client-contract.test.mjs`（草稿键/规则、`snapshotConfig`、等价草稿、作用域解析、行构建与只读行、`RoleCard` 透显、saveConfig 载荷与 bundle 合同）、`tests/browser/harness.mjs`（目录 `contextWindow` 200K/1M/1.05M、假 `configEditor` 的 `configuration()` + `preset-easydev` `edit()` 记录与漂移守卫）、`tests/browser/ui.test.mjs`（推荐值渲染 → 改 1M 模型 55% → 保存同步假 preset → 重载保留 → 「恢复推荐」回 40% → 非法输入禁保存 → 目录外只读覆盖「移除覆盖」→ 480px 窄视口无溢出）。收尾实测：`npm test` **658/658**、`npm run test:browser` **26/26**（零 console/page error、零 ≥400 响应）、`npm run check:client` 通过（`client/bundle.js matches client/index.tsx`）。独立审查（stage: dev）approve（条件放行）：无 P0/P1，2×P2（目录内无可用窗口模型的覆盖在摘要/UI 误显生效；只读行缺移除入口）+ 3×P3（单次保存重复读目录、保留 provider 大小写绕过、edit 回调 `policyCount` 未同步）全部修复并补测，主代理逐行核对 diff 零越界。
- **文档 / 版本**：`README.md`（新增「按模型配置自动上下文压缩阈值」条目与当前版本 `0.50.0`）、`SpecDesign.md`（§2 目录、§3.4 配置/物化/接口/UI/通知契约、§3.5 预设参数，版本 `v0.50.0`）、`OPTIMIZATION_PLAN.md`（Phase 4 重写为已落地现状 + 已核实宿主事实 + 刻意省略 + `[待实测验证]`）；`package.json`、`package-lock.json`（顶层与 `packages[""]`）0.49.0→0.50.0。
- **刻意省略与未验证项**：不做全局 `defaultRatio` 编辑、不做前缀/通配匹配、不做 272K 阶梯价等 tariff-cliff 自动识别（可手改值）、不管理 `agy` 压缩、`easydev_get_config` 不输出 compaction、不直接读写 `cordis.patch.yml`（持久化只走 `configEditor`）；未改 `cordis.patch.yml`、`plugin/commands.js`、`plugin/role-delegation.js`、`scripts/build-client.mjs`、`rules/**`；**未在真实 DSH 宿主上实测写盘一次**（`preset-easydev` 的 `entry.options.config` 是否总是合并后完整配置、真实 `configEditor.edit()` 写入后 preset 重挂行为属 `[待实测验证]`，代码已按 `entry.options.config ?? inherited+override` 兜底）；未同步用户主目录 `~/.dsh/AGENTS.md`；未在真实会话上复测新会话生效时机。

## 0.49.0 更新说明（2026-12-31）

按中版本升级：`@local/easydev` 0.48.2→0.49.0。落地 `OPTIMIZATION_PLAN.md` 的 Phase 0/1/2：编排层止血（`delegate_review` 缺省 `stage` fail-fast、`delegate_design(outputPath)` 插件代写 `design.md`、探针与整仓检查纪律）、扩展埋点（`tool_io`/`dispatch_rejected`/`wait_cycle` 与 agy `settlement`）与轻量打磨（`wait_agent` 超时进度摘要、`easydev_todo`/`ledger.py` 口径、references 精简与渐进披露）；经 3 轮独立审查（1×P0 + 9×P1 + 6×P2 + 1×P3 全部修复）。

- **P0-1 审批路由（`plugin/lib/delegation-boundary.js`、`plugin/role-delegation.js`、`cordis.patch.yml`、`client/RoleModelSettings.tsx` + `client/bundle.js`、`skills/easydev/references/{roles,audit,design}.md`、`README.md`、`SpecDesign.md`）**：`resolveRoleForArgs` 对 `delegate_review` 传入非空 `specRef`（经 `normalizeSpecRef`）却缺省 `stage` 时改为 fail-fast 返回 `INVALID_ARGS`（`reasonClass: 'missing_stage_with_spec_ref'`），未传/纯空白 `specRef` 仍等价 `standalone`，`stage: "dev"/"standalone"/"design"` 与续聊路径不受影响；`SPEC_NOT_APPROVED` 文案明确禁止对 `standaloneReview` 原审 `send_message` 续聊（续聊沿用原 role 永不落 G4 指纹），必须新派 `delegate_review(stage: "design", specRef)`；工具 description、persona、references、client/bundle、两处测试与 `README.md`/`SpecDesign.md` 同步为「未传 `specRef` 时可省略；传 `specRef` 时 `stage` 必填」。
- **P0-2 设计落盘（`plugin/lib/design-output.js` 新增、`plugin/lib/delegation-boundary.js`、`plugin/role-delegation.js`、`plugin/lib/{agy-provider,agy-subagent-provider,dsh-subagent-provider,unified-control}.js`、`plugin/state-store.js`、`plugin/lib/prompts/design-prompt.md`、`skills/easydev/references/{agy,design,roles,full}.md`）**：`delegate_design` 新增可选 `outputPath`（工作区内、非根、非 `.git`、非敏感路径、符号链逃逸校验），保持 `design` 只读隔离与 JSON schema 输出契约不变，由插件在结算前钩子代写 `design.md`（`agy` 走 `onAgyBeforeSettle`、DSH 结算钩子同样必选支持，`auto`/`inherit` 路由透明）：仅对 `JSON.parse` 失败后的孤立反斜杠做容错修复，截断/shape 失败 fail-closed 不落盘并记 `DESIGN_OUTPUT_TRUNCATED`、回退 `overflowPath`；渲染器首行输出 `版本: vN｜冻结时间: <ISO>`；同目录原子写 + `write-guard.js` 拦截、`[REDACTED:]` 禁写回工作区、首轮 `EEXIST` 拒覆盖、`send_message` 续聊仅覆盖自有产物（`outputPath`/`outputTargetReal`/`outputWorkspaceReal`/`ownsOutputPath` 持久化并在冷恢复重建）；`wait_agent` 的 `agyResults[]` 顶置 `outputPath`、`structured.value` 换精简摘要并原样保留 `blockedQuestions`/`nextRequiredStep`/`warnings`，DSH 路径经 `[easydev_design_output]` 提示投递；`design-prompt.md` 增紧凑性约束（引用路径+符号/行号，禁大段粘贴源码）。
- **P1-3/P1-4 规则（`rules/base.md` + 重生成 `rules/AGENTS.md`、`skills/easydev/references/{debug,engineering}.md`）**：新增探针纪律（先测能力、缺依赖确定性失败 0 重试；已有并行只读/联网调研在途时不新开自建重型探针，工具名细化落 `debug.md`；探针瞬时/超时失败最多 2 次即止损并带硬超时）；验证去重写明「同一冻结快照整仓完整检查恰好 1 次 + 命令/目录/退出码证据、`W=1` 在 brief 二选一归属、`W≥2` 或主代理自写一律主代理集成后跑 1 次、全绿零改动后禁重跑同套测试/构建/`npm ci`」，消除 `engineering.md` 自相矛盾；`rules/base.md` 保持工具无关。
- **Phase 1 埋点（`plugin/guard.js`、`plugin/lib/audit-log.js`、`plugin/lib/agy-provider.js`、`plugin/role-delegation.js`）**：`audit-log` 新增 `tool_io`（`guard.js` 读真实宿主 `exec.arguments`/`file_path`，`valueChars`/`modelChars`/`modelCharsSource`/`compactedChars` 与 bash 命令分类、`read` 行区间重叠 `isRepeatRead` 按 `cwdOf` 规范化路径；独立 `toolIoRing`，脱敏严格早于记录，`maxSpillBytes: 1` 未放宽）、`dispatch_rejected`（直连与 `provider:'auto'` 路由全覆盖，含 `outputPath` 与 `missing_stage_with_spec_ref`，`stage`/`modelCharsSource` 枚举白名单）、`wait_cycle`（四模式真实在途 `activeCount` + 有界 `activeRoles`），`onAgySettled` 写统一 `settlement`（`runner:'agy'`，`durationMs`/`toolCallCount`/`outputChars`/`specApprovalOutcome`），`designReview` 被拒时 `verdict` 依序映射 `conditional_pass`/`blocked_questions`/`invalid_shape` 且永不再回写 `approve`。
- **Phase 2 打磨（`plugin/lib/unified-control.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/lib/delegation-boundary.js`、`skills/easydev/{SKILL.md,references/*.md,scripts/ledger.py}`）**：`wait_agent` 超时进度摘要改读 `activeSummaries` 真实字段（`name`/`role`/`elapsedSec`/`toolCallCount`），混合 race 的 agy 胜出与 DSH 超时两条分支均附 `runningDsh`（严守 DSH 严格 `value: { timedOut: true }`）；`easydev_todo` 说明明确 `init` 用 `items`、`ledger.py` 帮助写明 `bump {d,r,attempt} --dir DIR` 位置参数；`SKILL.md` 强化渐进披露禁令，长 references 补目录锚点（未删任何硬性约束或质量门）。
- **测试与验证**：`tests/optimization-phase012.test.mjs` 新增 10 条接线级回归（P0-1 fail-fast 与 `dispatch_rejected`、P0-2 纯函数与 DSH/agy 双路径落盘、v1/v2 覆盖、EEXIST 不越权、截断 fail-closed + `overflowPath`、符号链逃逸、agy `settlement` 指标、Phase 1 白名单防泄漏与 `tool_io` 字段、混合 race 双分支与 `wait_cycle`、Round 2 P2 回归）；`tests/{guard,role-delegation,client-contract,settings-scenarios}.test.mjs` 按新契约同步。收尾实测：`npm test` **648/648**、`npm run test:browser` **24/24**、`npm run check:client` 通过、`node scripts/compose-rules.mjs --check` 通过、`python3 skills/easydev/tests/test_ledger.py` **7/7**（本机无 `pytest` 模块，用其 stdlib 直跑入口）；独立审查 3 轮（4 分片/轮）最终 approve，1×P0 + 9×P1 + 6×P2 + 1×P3 全部修复，余 2 条 P2 测试断言缺口已在交付前补齐。
- **版本**：`package.json`、`package-lock.json`（顶层与 `packages[""]`）0.48.2→0.49.0；`README.md` 当前版本 `0.49.0`、`SpecDesign.md` 版本 `v0.49.0`；生成物 `rules/AGENTS.md`、`client/bundle.js` 已随源重建。
- **刻意省略与未验证项**：Phase 3（`easydev_search`/测试折叠/无损清洗）与 Phase 4（按模型压缩阈值）按计划门控未动；`OPTIMIZATION_PLAN.md` 纳入仓库作为方案基线；未同步用户主目录 `~/.dsh/AGENTS.md`；未实跑真实会话复测（需按 §4 多形态样本另立观测）。

## 0.48.2 更新说明（2026-12-31）

按小版本（修订）升级：`@local/easydev` 0.48.1→0.48.2。行为变更三处 + 规则文本去重校准：① **设计审条件放行补丁改阻断态**——仍需回写 `design.md` 的条件放行轮不再直接给 `approve`（`agy` 给 `verdict: "revise"` 且 `summary` 以 `[条件放行]` 起头列补丁锚点，DSH 末行 `reject`），补写并经 1 次快速续审零偏离后才写 `approved` 指纹；`agy` 结算对 `verdict: "approve"` 且 `summary` 以 `[条件放行]` 起头的载荷 fail-closed 记 `verdict: "conditional_pass"`（新增同名白名单失败原因），DSH 侧同样 fail-closed——设计审回复首行以 `[条件放行]` 起头而末行给 `approve` 的结算按不通过记 `conditional_pass`（`conditional_pass` 现由 agy 与 DSH 两条路径都可能落盘）；② **`out-of-spec` 全轮次**——`specScope: "out-of-spec"` 机器信号不受 P3 静默约束、不占 5 条上限、全轮次允许，复审与终审仅限本轮新暴露且未被上轮裁决的规格外形态（插件代码未改，`agy-provider` 本就不看轮次）；③ **`host_error` 恢复口径单源**——唯一来源收口到 `engineering.md#处理审查反馈`，`full.md`/`design.md` 改指针，persona 与任务清单标注补 `hostError=`。不新增工具、配置项或存储 schema；`client/**`、`rules/**`、`guards/**`、`plugin/state-store.js`、`plugin/lib/agy-provider.js` 未改。

- **设计审条件放行改阻断态（`plugin/role-delegation.js`、`plugin/lib/prompts/review-prompt.md`、`plugin/lib/role-prompt.js`）**：`handleDesignReviewSettled` 的 `agy_design_review` 分支新增 `[条件放行]` 前缀守卫（`typeof summary === 'string' && summary.trimStart().startsWith('[条件放行]')`，无 `summary` 的既有载荷仍可过审），命中即 fail-closed 不写 `approved`，并把该轮 `verdict` 落为 `conditional_pass`（仍 `status: 'rejected'`，故补丁前/续审前直派 `delegate_dev(specRef)` 走 `SPEC_NOT_APPROVED`）；`SPEC_REJECTION_REASONS` 新增 `conditional_pass` 白名单原因；`SPEC_NOT_APPROVED` 文案只追加「或对上轮设计审 send_message 续审过审」，`DSH 路径须在最终回复末行输出 EASYDEV_DESIGN_VERDICT: approve` 整段不变。`review-prompt.md` 的 `approve` 条目补「设计审在 `design.md` 仍需补丁时不得给 `approve`，须走 `revise` 并在 `summary` 带 `[条件放行]` 前缀与补丁锚点」，`revise` 条目补条件放行补丁例子；`DSH_DESIGN_VERDICT_LINE` 的「无需升版重审」改为「当前设计稿无需再补写或修订（含条件放行补丁：须先补写设计稿并经快速续审通过后再给 approve，本轮输出 reject；仅含非阻断 P3 且无需补写 design.md、或转入 construction-notes.md 的非核心 P2 仍输出 approve）」（同为单行，`approve`/`reject` 两标记同行同序）。**DSH 侧同步 fail-closed**：`parseDshDesignVerdict` 在末行标记校验通过后追加首个非空行前缀判定（容忍行首 `` ` ``/`*`/`_`/`#`/`>`/空白装饰与全角 `【条件放行】`），`approve` 且首行带 `[条件放行]` 即返回 `{ ok: false, approved: false, verdict: 'conditional_pass' }`，结算沿用既有 `parsed.approved ? 'approved' : 'rejected'` 落 `status: 'rejected'` + `verdict: 'conditional_pass'`（`reject` 仍记 `reject`，正文中间提及该前缀不误伤，本次未改 `plugin/role-delegation.js`（结算本就透传 `parsed.verdict`）、`plugin/state-store.js` schema 与 `plugin/lib/agy-provider.js`），`conditional_pass` 现由 `agy` 与 DSH 两条路径都可能落盘；`DSH_DESIGN_VERDICT_LINE` 同笔追加一句条件放行补丁轮首行须以 `[条件放行]` 起头且末行 `reject`、首行带该前缀而末行 `approve` 一律按 `conditional_pass` 阻断（仍单行、`approve`/`reject` 两标记同行同序、新增句不再出现标记字样）。
- **`host_error` 恢复口径单源（`skills/easydev/references/{engineering,full,design}.md`、`cordis.patch.yml`）**：`engineering.md#处理审查反馈` 新增 `host_error` 条（与 `empty_reply`/`provider_transient` 共享 `1/1` `send_message` 预算、`list_agents` 行追加 `hostError=HOST_ERROR, recovery=<n>/1`、耗尽后严格按该节上文的角色分档降级），成为三类失败恢复的唯一来源；`full.md#停止与受阻` 与 `design.md` 的「再新起实例并设尝试上限」表述改为指向该节的指针（保留 `host_error` 字面）。persona 增补 `` `hostError=` `` 标注并同笔以 `task size & module independence` 腾出字节（persona 2999/3000 B）。
- **规则文本去重与措辞校准（`skills/easydev/references/{review-bar,design,full,agy,review,engineering,triage,roles,workspace,debug}.md`、`SKILL.md`）**：去重为单源并保留全部字面断言——首轮 P3 建议通道定义与 `P3 通道唯一来源` 落 `review-bar.md` §2，复审/终审 P3 禁令（`严禁新增 P3`/`上轮已裁决的 P3 不重提`/`主代理一次裁决后审查者不追/不追问裁决结果`）落 §3 末条且各恰好 1 次；主代理「一次裁决」落 `engineering.md#处理审查反馈`（`design.md` 只留设计稿 G4 特例，`triage.md` 第 3 步链接改指该节）；`specRef` 四分支 + G4 四失败码 + 两路径设计审记录值/过审状态机落 `design.md#收敛与施工闸`（`full.md` 保四失败码与两路径要点，`agy.md` 只留 agy 前置 `INVALID_ARGS` 与 agy 结构化过审判据，`workspace.md` 删路径键复述）；自动脱敏 diff 快照（16KiB/512KiB/`truncated`/`degraded`）落 `roles.md` 新条（`full.md`/`agy.md` 改指针）；G3 写集越界事后硬核对落 `roles.md#开发角色`（`agy.md` 只留 settle 时点与移除 `nextRequiredStep`）；`easydev_todo` 白名单自动完成与角色共性约束落 `roles.md`（`SKILL.md:45` 保留一句规则 + 指针，`review-bar.md#审查角色` 保留锚点 + 一句指针）。锚点修正：P3 通道误指 `review-bar.md#3-定级` 的链接（`full.md`、`engineering.md`、`agy.md`、`review.md`、`design.md`）改回 `#2-阻断门槛`，P2 残余风险处真指向 `#3-定级` 的不动；`review-bar.md` 注入区四禁令字面各 1 次、`最多 5 条`/`不受 P3 静默约束`/`（已按 §2 记入待验证风险的潜在 P0/P1 除外）`/`` `construction-notes.md` `` 各 1 次且仍无相对 `.md` 链接。措辞：`review-bar.md` P2 行与 `full.md#路径升降级与报告` 各补一句——记入残余风险的 P2 必须在交付报告显式列出「改契约/扩范围的代价大于收益的理由 + 影响路径 + 绕过方式」；`debug.md` 脱敏红线改指 `AGENTS.md` §4 与运行期 `guards/redaction-rules.json`；`review.md` 终审段补 `full` 路径限定词并指向 `triage.md#normal-流程` 与 `agy.md#产物映射与审查对接` 的 `normal` 续审规则；`plugin/lib/role-prompt.js` 的写文件工具纪律行与 `delegate_dev.writeSet` 描述改述「bash 越界写入结算时硬核对（G3）」（保留 `bash`/`subtree`/`1..64`/`roles.md` 字面与字节预算）；`design.md` 设计审收口收敛为指针（仍含 `纯事实锚点包`/`禁附作者自评`/`未覆盖处`），`full.md` 处置/报告段与 `engineering.md` 完成边界拆成列表。
- **测试与验证**：新增/更新回归集中在 `tests/{role-delegation,agy-provider,review-bar,role-prompt,client-contract}.test.mjs`（G4 双路径条件放行与 `conditional_pass`、DSH 首行 `[条件放行]` 前缀 fail-closed 与续审不误杀、`out-of-spec` 第 2 轮续审、persona `hostError=` 锚点、DSH 末行精确整行）；收尾实测 `npm test` **638/638**（0 fail / 0 skipped）、`npm run check:client` 通过（`client/bundle.js matches client/index.tsx`）、`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/` 下 171 条带锚点链接逐个核对目标文件确有同名标题（0 断链）；规则文本合计 `wc -c` 125,063 B → 124,704 B（`review-bar.md` 注入区 15,156 B → 14,653 B）。
- **版本**：`package.json`、`package-lock.json`（顶层与 `packages[""]`）0.48.1→0.48.2；`README.md` 当前版本 `0.48.2`、`SpecDesign.md` 版本 `v0.48.2`（`SpecDesign.md` §3.1/§4.1 已含 `[条件放行]` 前缀守卫与 `conditional_pass` 取值，本次另在 DSH 过审判据处补「回复首行以 `[条件放行]` 起头按不通过记 `conditional_pass`」并注明该取值现由两路径共同落盘）。。
- **刻意省略与未验证项**：不改 `locale/`、`DETAIL.md`、`index.js`、`skills/easydev/README.md`（无版本字面）、`rules/**`、`client/**`、`guards/**`，不重建生成物；不改 `review-prompt.md` 的 P2 残余风险语义、`engineering.md` 的 `host_error` 单源条；未跑浏览器回归（本次零 UI 改动）；改前失败的逐条红测证据由包 A 实现侧留痕，本次只复跑改后全量；未同步用户主目录 `~/.dsh/AGENTS.md`；未 `git commit` / `git push`。

## 0.48.1 更新说明（2026-12-31）

按小版本（修订）升级：`@local/easydev` 0.48.0→0.48.1。修复并行分片下已完成子代理的 todo 项长时间挂在橙色「待验收」环的问题：白名单角色分片**正常结算且终态落库的那一刻**即 best-effort 自动把绑定 todo 写为 `done`，不再等主代理 `wait_agent` 返回；`wait_agent` 收尾仍保留幂等兜底，过滤口径（`review`、待决策、失败分片、在途并行分片、写集越界不自动完成）不变。不新增工具、配置、存储 schema、RPC 字段，`plugin/lib/unified-control.js` 未改，`client/**` 未改。

- **DSH 终态落库回调（`plugin/lib/dsh-subagent-provider.js`）**：`createDshSubagentProvider` 新增可选内部参数 `onTerminalPersisted = null`，经内部 `notifyTerminalPersisted({ parentSessionId, childId, status })` 转发（同步异常与返回 Promise 的 reject 一律吞掉，绝不影响结算与返值）。触发点严格位于 `await updateSubagentStatus(...)`（含 `writeSetViolation` / `stopReason` / `failureKind` / `turnSeq` 附加）成功完成之后（落库抛错时不触发回调）：`activation.result` 成功与 reject 两条路径、真实宿主 `subagent/end` 首到信号路径（`parentSessionId` 取 `record.parentSessionId`），以及无 `activation.result` 的失败兜底分支；`onRunSettled` 仍只做熔断器，`onTurnSettled` 遥测仍在落库前，均不替代本回调。
- **agy 终态载荷补 `parentSessionId`（`plugin/lib/agy-provider.js`）**：`publish()` 调用的 `onRunSettled` 载荷新增 `parentSessionId: handle.parentSessionId`（在 `onBeforeSettle` 与 `updateAgyRun` 落库之后发布）；`disposeAll` 同步 teardown 路径（`skipAsyncHooks`）此时落库是 best-effort，触发为 no-op 且不抛错。
- **接线与晚绑定（`plugin/role-delegation.js`）**：`todoManager` 改为 provider 创建前声明 `let todoManager = null`、随后赋值，新增 `onTerminalPersisted` 仅在 `status === 'completed'` 且 `parentSessionId` 为非空字符串时 fire-and-forget 调用 `todoManager.autoCompleteSettled(parentSessionId)`（`.catch(() => {})` + 同步 try/catch）；DSH provider 传入该回调，`onAgySettled` 在 `completed` 分支（`routeBreaker.recordSuccess` 之后）复用同一回调。判定逻辑复用既有过滤口径（单次 `mutateTodoList`、无候选零写入、`version` 仅 +1）；返回对象的 `autoCompleteSettledTodos` 等引用不变。
- **`autoCompleteSettled` 锁内重查候选（`plugin/lib/todo-manager.js`，独立审查 P2）**：抽出共用谓词 `isAutoCompleteCandidate(item, runs)`（`status === 'in_progress'`、`deriveDisplayState` 得 `awaiting_review` 且 `!hasFailedRuns`、无未核销 `writeSetViolation`、最新 run `completed` 且 `role ∈ AUTO_DONE_RUN_ROLES`）。锁外 `getSnapshot` 仅作免加锁快路径（无候选直接返回 `[]`）；进入单次 `mutateTodoList` 后用 `readSessionRuns` 重读运行记录并以同一谓词重查候选——fire-and-forget 触发后若在快照与落盘之间主代理对同 `todoId` 派发新分片/冷续（`reserveSubagent`/`reserveAgyRun`/`onSubagentStart` 不持 `todo-<sid>` 锁），新在途分片不会被误写 `done` 而被 `deriveDisplayState` 的 `done` 短路掩盖；锁内无候选零写入、`version` 不变。过滤口径未放宽。
- **回归测试（红→绿）**：`tests/role-delegation.test.mjs` 新增 2 条聚焦用例——①「分片结算落库即自动完成白名单 todo（DSH `activation.result` / 真实 `subagent/end`（无 `childId` 键）与 agy `design`/`dev`，均不调用 `wait_agent`，含迟到 `activation.result` 不重复写、`review` 保持 `awaiting_review`）」；②「结算自动 done 不放宽门禁：`blockedQuestions`（`needs_decision`）、`writeSetViolation`、同 `todoId` 并行分片未全部完成、失败分片均不自动完成且无候选时不写 todo」。改前红：两条新用例在旧实现下超时失败（`timed out after 5000ms waiting for t1 auto-done after activation.result`、`timed out after 5000ms waiting for t2 auto-done after the last sibling settles`），改后两条均通过。既有用例按新契约更新（不删负例）：`tests/role-delegation.test.mjs` 的 `wait_agent` 自动完成用例改为「agy/DSH 结算即自动 `done`，`wait_agent` 不再写已自动完成的项；另以 store 直落已结算白名单 run 保留 `wait_agent` 幂等兜底、`isError`/`timedOut` 不自动完成与 `review` 仍待验收的断言」；`tests/todo-progress.test.mjs` 的 agy 续聊用例在 r1 结算自动 `done` 后重开为 `in_progress` 再观察 r2 `running` 与合并，两条冷续/恢复用例的完成断言由 `awaiting_review` 改为确定性等待自动 `done`。改后定向 `node --test tests/role-delegation.test.mjs tests/todo-progress.test.mjs` **139/139**、`npm test` **637/637**。`tests/todo-progress.test.mjs` 另新增 1 条确定性竞态回归 `autoCompleteSettled re-checks candidates under the todo lock so a shard dispatched after the snapshot keeps the item in_progress`（包装 `mutateTodoList` 在真实 mutator 前注入同 `todoId` 的新 `reserveSubagent` running 分片，断言返回 `[]`、无 `version` 增长、项保持 `in_progress`/`running`；无注入对照组仍写 `done`）：修 `autoCompleteSettled` 前红（`a shard reserved between snapshot and persist must block auto-done`，actual `['t1']`），修后绿。
- **文档 / 版本**：`README.md` 当前版本 `0.48.1` 与 §4 任务清单自动完成口径、`SpecDesign.md` 版本 `v0.48.1` 与 §3.6 状态推导段落（结算落库回调时点 + `wait_agent` 幂等兜底）、`skills/easydev/SKILL.md` 全程约束同步；`package.json`、`package-lock.json`（顶层与 `packages[""]`）0.48.0→0.48.1。
- **刻意省略与未覆盖项**：不改 `autoCompleteSettled` 过滤口径、`unified-control.js`、Dock/`client/**`（读快照自然显示绿点，未重建 `client/bundle.js`，未跑浏览器回归）；不新增配置开关、工具或依赖；未同步用户主目录 `~/.dsh/AGENTS.md`；独立审查（只读环境）未亲自复跑测试，红→绿与通过数由实现侧实测提供、主代理复核。

## 0.48.0 更新说明（2026-12-31）

按中版本升级：`@local/easydev` 0.47.2→0.48.0。设计审耗时优化落地的可观测与失败兜底：审计新增脱敏的 DSH 单轮结算事件 `kind: 'settlement'`（每个 DSH 子代理「结算的一轮」写 1 条：`durationMs`、`toolCallCount`、`turnSeq`、`requestedReasoningEffort`、`effectiveReasoningEffort`、`status`/`stopReason`/`failureKind`、设计审 `verdict`）；DSH 子代理以宿主无可解析诊断的 `stopReason: 'error'` 结束时兜底归类 `host_error` 并纳入既有 `1/1` 恢复预算（不接熔断）；同时收敛 `references/{design,review,full}.md` 的设计审范围与收口、强度限定、两路径续原审、并行检索与纯事实锚点包口径，并修复 `activation.result` reject 分支落库漏写 `stopReason` 与 settlement probe 对 `Error` 载荷取不到摘要两处缺陷。无新工具、配置 schema、存储 schema 或 RPC 契约变更，`client/**` 与 `review-bar.md` 未改。

- **审计新增 `kind: 'settlement'`（`plugin/lib/audit-log.js`）**：新增 `recordSettlement(raw)` 与私有 `sanitizeSettlementEvent(raw, nowMs)`，18 键白名单 `ts, kind, sessionId, childId, todoId, role, runner, provider, model, requestedReasoningEffort, effectiveReasoningEffort, turnSeq, status, stopReason, failureKind, verdict, durationMs, toolCallCount`；`sessionId`/`childId` 限长 128，`todoId`/`role`/`runner`/`provider`/`model`/`requestedReasoningEffort`/`effectiveReasoningEffort` 限长 200，`status`/`stopReason`/`failureKind`/`verdict` 限长 32；`turnSeq`/`durationMs`/`toolCallCount` 仅采非负有限数字（`Math.floor`，字符串不隐式转数字，否则 `null`），缺失/非法一律 `null`，未知键丢弃；不含提示词、回复正文、文件路径、`errorMessage` 或堆栈。`record()` 增加 `settlement` 分支，头注释改为四种事件；`summarize`、ring 容量、`recent` 与 2 MiB 轮转语义不变。
- **DSH 单轮结算遥测（`plugin/lib/dsh-subagent-provider.js`、`plugin/role-delegation.js`）**：`activeTurns` 条目新增 `startedAt`、`turnSeq`（首轮 `1`，冷续 `(record.turnSeq ?? 0) + 1` 并经 `updateSubagentStatus` extra 持久化回记录）、`toolCallCount`（`onAgentCreated` 在 `agent.ctx` 注册 `tools/execute` 计数中间件累加，独立 WeakMap 保存 disposer、注册失败 best-effort 不阻断派发）与 `requestedReasoningEffort`/`effectiveReasoningEffort`（派发期取 `roleCfg.reasoningEffort` 与实际派发值，冷续复用闭包缓存，缺失为 `null` 不二次探测）。`consumeTurnForSettlement` 在 G4 回调之后、调用方 `updateSubagentStatus` 写终态之前经 `onTurnSettled` 写出 1 条 settlement（单次消费去重、双宿主信号不重复），`role-delegation.js` 先 `getStore().getSubagent(childId)` 取 `todoId` 再以 `getAuditLog()?.recordSettlement?.(...)` 落审计（`try/catch`，缺失或抛错静默，不影响结算、G3/G4 与 `wait_agent`）；`handleDesignReviewSettled` 改为直接返回 `record.verdict ?? null`（`approve`/`reject`/`missing_verdict`/`invalid_verdict`/`duplicate_verdict`/`modified_during_review`，早退为 `null`）供 `verdict` 字段使用。
- **失败归类兜底 `host_error` 与两处结算修复（`plugin/lib/dsh-subagent-provider.js`、`plugin/lib/unified-control.js`、`plugin/role-delegation.js`）**：`extractDshFailureDetail` 新增兜底——仅 `rawStop === 'error'` 且 `errorCode` 空、`errorMessage` 空、`httpStatus === null` 时归一化为 `failureKind: 'host_error'`，排在 `NON_RECOVERABLE_DSH_STOP_REASONS`、`empty_reply`、`provider_transient` 之后，既有带 `errorCode`/`errorMessage`/`httpStatus` 的分类结论不变；导出冻结常量 `RECOVERABLE_DSH_FAILURE_KINDS = Object.freeze(['empty_reply', 'provider_transient', 'host_error'])` 三处共用（`consumeTurnForSettlement` 通知门、`listEmptyReplyFailedRows` 行过滤、`reserveDshSendMessage` recoveryTarget）。`host_error` 与两类共享 `emptyReplyRecoveries` 的 `1/1` 预算（`retryAfterMs` 恒 `null`、不退避），`formatRecoveryNotice` 自成第三路（`label` 固定 `HOST_ERROR`、文案「宿主报告本轮出错但未提供可解析诊断」、`恢复预算 a/1`、指导先对同一子代理试 1 次 `send_message` 基于已有上下文收敛，耗尽口径复用），`list_agents` 后缀新增 `hostError=HOST_ERROR, recovery=<n>/1[, exhausted]`（既有 `emptyReply=`/`providerError=` 逐字不变）。**不接熔断**（无 `errorCode` 失败组 `{ code: 'error', message: '' }` 不命中 `isFailoverError`，`model-router.js` 未改）。另修：`activation.result` reject 分支落库补 `stopReason`（`detail.stopReason ?? 'error'`）与 `turnSeq`；结算 debug probe 对 `Error` 载荷追加 `payloadErrorName`/`payloadErrorMessageLength`（不打印 message/stack）。
- **规则文本收敛（`skills/easydev/references/{design,review,full}.md`，`review-bar.md` 未改）**：`design.md` 新增「设计审范围与收口」（5 项导航重点「**导航重点而非范围上限**」、并核安全边界/`non_goals`/`validation_boundary`/`test_plan` 闭合与 `open_questions` 清零、收口条件与不得以未排除的潜在 P0/P1 或未裁决 `open_questions`/`blockedQuestions` 作通过结论、软检查点停止扩散新搜索面且审查者不得自行 `interrupt_agent`、事实锚点包**禁附作者自评**且**不构成**审查范围上限、DSH 无诊断错误 `host_error` 先试 1 次 `send_message`）；增量复审改为**两路径默认续原审**（DSH 对上轮设计审子代理 `send_message`），同会话续审可免重列首轮完整四列覆盖账但仍报本轮核验范围/沿用上轮未改范围的依据/未覆盖处，默认不联网（仅 `agy` 路径有联网工具），`d/2` 触顶续审两路径均可，条件放行 DSH 续审 brief 须重申末行 `EASYDEV_DESIGN_VERDICT`；`review.md` §1 并行批量检索 + 覆盖账逐行证据或显式未覆盖因 + 收口口径 + 同会话免完整覆盖账，§3 强度限定为**代码施工审**高风险最低「深」、**设计审默认「标准」**、仅命中高风险边界的**风险路径**局部用「深」；`full.md` 补纯事实锚点包（禁作者自评、不构成范围上限）、两路径优先 `send_message` 续原审（DSH 对上轮设计审子代理）与 `host_error` 先试 1 次 `send_message`。
- **回归测试（红→绿）**：`tests/role-delegation.test.mjs` 新增 5 条 E2E（designReview approve 单轮只写 1 条脱敏 settlement 且双 `subagent/end` 去重；冷续同 `childId` 第 2 轮 `turnSeq: 2`；`host_error` 归类/通知/事件/`list_agents` 标注/恢复预算与 `routeBreaker` 无记录，同时断言既有 `INVALID_REQUEST`/`HTTP 400`/`aborted`/`status:400` 分类不变；`activation.result` reject 落库含 `stopReason` 且 probe 只输出 `payloadErrorName=Error`/`payloadErrorMessageLength=` 不含 message 原文；`tools/execute` 两次计数 `toolCallCount: 2`、降级 effort 的 requested/effective 与记录 `todoId`）、`tests/guard.test.mjs` 新增 1 条 settlement 脱敏边界用例（超长截断、负数/浮点/`NaN`/`Infinity`/字符串数字、未知键与 `errorMessage`/`prompt`/`stack` 哨兵不入 JSONL 与 `recent()`）、`tests/review-bar.test.mjs` 新增 1 条规则契约断言。改前 6 条新用例全红（`tests/role-delegation.test.mjs` 新增 5 条 + `tests/guard.test.mjs` 新增 1 条），`tests/review-bar.test.mjs` 新用例改前以 `design.md must include "导航重点而非范围上限"` 失败；改后 `node --test tests/role-delegation.test.mjs tests/guard.test.mjs` **225/225**、`node --test tests/review-bar.test.mjs` **10/10**、`npm test` **634/634**。
- **验证**：`npm test` **634/634**（0 fail / 0 skipped）；`npm run check:client` 通过（`client/bundle.js matches client/index.tsx`）；`npm run compose-rules -- --check` 通过（`rules/AGENTS.md` 最新）；`npm run test:py` 本机缺 `pytest`（`No module named pytest`）未执行，本次无 Python 改动。
- **文档 / 版本**：`README.md` 当前版本 `0.48.0`、§2 有界恢复补 `host_error` 三类共享 1/1 预算与 `hostError=HOST_ERROR` 标注、不接熔断口径、§3 JSONL 审计枚举补 `dispatch` 与 `settlement` 及脱敏红线；`SpecDesign.md` 版本 `v0.48.0`、§3.1 第 6/7/8 条补 `failureKind: 'host_error'`、持久化 `turnSeq`、settlement 18 键字段与「`consumeTurnForSettlement` 内 G4 回调后、`updateSubagentStatus` 写终态前」时序、§3.2 补 `host_error` 归一化顺序/三类恢复通知/共享常量/不接熔断/`list_agents` 标注与 reject/probe 修复、§4.1 Enforced 第 9 条补 G4 结算返回 `verdict` 供 settlement 事件使用；`package.json`（0.47.2→0.48.0）与 `package-lock.json`（顶层与 `packages[""]`）版本同步。
- **刻意省略与未执行项**：**effort/模型配对回测未执行**——本地仅 2 组带已知 P0/P1 标注的配对样本，低于 ≥8 组门槛（本次只让回测可观测：settlement 记录 requested/effective effort 与 `durationMs`）；**末行 verdict 出站提醒未做**——G4 现存记录 2/2 `approved`、0 格式失败（受每路径只留最新值限制），未达 >10% 触发阈值（本次保留真实 `parsed.verdict` 含 `missing_verdict`/`invalid_verdict`/`duplicate_verdict`/`modified_during_review` 供后续统计）；**`host_error` 不接熔断**（缺载荷依据，`model-router.js`/`isFailoverError` 未改）。另：不改代码施工审（`stage: "dev"`）续审默认与 `r/2` 口径；不改 `audit-log.js` 的 `summarize`/ring/`recent`/轮转；不新增独立脚本或硬数字读取预算；不改 `client/**`、`rules/**`、`guards/**`、`plugin/state-store.js`（`extra` 合并已支持 `turnSeq`，无 schema 变更）、`review-bar.md`、`skills/easydev/references/{triage,agy,environment,roles,workspace,engineering,parallel,clarify,debug,audit}.md`；未跑浏览器回归（本次零前端改动）。

## 0.47.2 更新说明（2026-12-31）

按小版本（修订）升级：`@local/easydev` 0.47.1→0.47.2。修复 `probeBindingViaLlm` 预检超时定时器被 `unref()` 导致事件循环提前排空：CI `node --test`（Node 22）里 `probeBindingViaLlm` 用例报 `cancelledByParent`（`Promise resolution is still pending but the event loop has already resolved`），同文件后续 11 条用例被连带取消，`test` job 自 0.46.0 起持续失败（0.46.0 / 0.46.1 / 0.47.0 / 0.47.1 均红，0.45.0 为绿）；独立 `node` 进程顶层 `await` 同一调用则以退出码 13 报告 unsettled top-level await。

- **修复（`plugin/role-delegation.js`）**：删除 `probeBindingViaLlm` 超时定时器的 `timer.unref?.()`。该定时器经 `Promise.race([probe, timeoutPromise])` 被 `await`，必须保持 ref 才能在无其它句柄时等到超时触发；`finally` 已 `clearTimeout`，默认 20s 上限与 `controller.abort()` 语义不变。其它 `unref()` 使用点（`plugin/lib/agy-acp-client.js`、`plugin/lib/agy-provider.js` 的运行/强制终止定时器）不被 await，保持不动。
- **回归测试（`tests/role-delegation.test.mjs`）**：新增「probeBindingViaLlm timeout resolves in a process whose event loop has no other pending handle」——用 `spawnSync(process.execPath, ['--input-type=module', '-e', …])` 在无其它句柄的隔离子进程里对挂起流以 `timeoutMs: 20` 调 `probeBindingViaLlm`，断言退出码 0、返回 `'failed'` 且耗时有界。改前红（该用例失败：子进程退出并报 unsettled top-level await）→ 改后绿。
- **验证**：`node --test --test-name-pattern "probeBindingViaLlm" tests/role-delegation.test.mjs` 改前 1 pass / 1 fail → 改后 2/2；`npm test` 627/627；`npm run check:client` 与 `npm run compose-rules -- --check` 通过。无工具、配置 schema、存储 schema、RPC 契约或 `client/**` 改动；`README.md`、`SpecDesign.md`、`package.json`、`package-lock.json` 版本同步为 0.47.2。

## 0.47.1 更新说明（2026-12-31）

按小版本（修订）升级：`@local/easydev` 0.47.0→0.47.1。修复主代理委派子代理后 run 正常结算只把 todo 派生为「待验收」、主代理常忘记逐项 `easydev_todo update status:"done"` 导致任务栏长期挂黄色待验收环的问题：`wait_agent` 收尾按 role 放行自动把白名单角色正常结算的 todo 项批量写 `done`，`review` 仍停在待验收由主代理综合后显式验收。不新增工具/配置/存储 schema，不改 `client/**`（Dock 直接读快照 `status`/`displayState`，自动 `done` 后自然显示绿点「已完成」），不改 `easydev_todo` 提醒分桶与 G1/G2 门禁。

- **宿主纯函数（`plugin/lib/todo-manager.js`）**：新增导出常量 `AUTO_DONE_RUN_ROLES = Object.freeze(['scout', 'research', 'design', 'dev'])` 与 `autoCompleteSettled(sessionId)`（`createTodoManager` 返回对象新增同名方法）——非字符串/空白 `sessionId` 或 `getSnapshot` 投影后无候选时直接返回 `[]` 且零写入（`version` 不变）；候选须同时满足 `status === 'in_progress'`、`displayState === 'awaiting_review'`（隐含无在途 run、无未裁决 `blockedQuestions`、最新 run `completed`）、`!hasFailedRuns`、`!hasWriteSetViolation`（`deriveDisplayState` 不看后者，显式排除），且最新 run（`runs[runs.length - 1]`，`createdAt asc, id asc`）`status === 'completed'`、`role` 在白名单内；命中则单次 `store.mutateTodoList` 批量写 `status:'done'` + `updatedAt`（`version` 仅 +1、顶层 `updatedAt` 同步，`title`/`note`/`writeSet`/`dependsOn`/`decision` 等其余字段原样保留），mutator 内无实际改动时 `{ write: false, result: [] }`，返回实际完成的 todoId 数组。`review`/未知角色、`needs_decision`、`shard_failed`、`hasFailedRuns`、`hasWriteSetViolation` 与 `pending`/`blocked`/`done`/`skipped` 项均不自动完成；`getSyncReminder`、`deriveDisplayState` 与 G1/G2 校验逻辑不变，`markInProgressIfPending` JSDoc 校准为现状口径。
- **控制面中间件与对外暴露（`plugin/lib/unified-control.js`、`plugin/role-delegation.js`）**：`createUnifiedControlContentMiddleware` 的 `maybeTodoReminder` 保留既有门禁（仅 `wait_agent`、`isError === true` 或 `value.timedOut === true` 不触发、`getTodoSyncReminder` 存在性检查），在 `getTodoSyncReminder(parentSessionId)` 之前 best-effort 调用 `delegation.autoCompleteSettledTodos?.(parentSessionId)`（自动完成失败不影响 reminder 与 `wait_agent` 结果）；DSH 纯文本 content 分支与 agy JSON 载荷分支复用同一处，被自动完成的项不再出现在本次 `[easydev_todo]` 提醒里。`createRoleDelegation` 返回对象在 `getTodoSyncReminder` 旁暴露 `autoCompleteSettledTodos: sessionId => todoManager.autoCompleteSettled(sessionId)`。
- **测试与验证（红→绿）**：`tests/todo-progress.test.mjs` 新增 1 条聚焦用例（白名单 4 角色覆盖 DSH subagent 与 agy 两 provider，`review`、`needs_decision`、`shard_failed`、并行未覆盖失败分片、`writeSetViolation`、`pending`/`blocked`/`done` 与无候选零写入，单次写入与 `version + 1`，`AUTO_DONE_RUN_ROLES` 冻结值）；`tests/role-delegation.test.mjs` 最小改写既有 `todoReminder` 用例为「白名单角色 completed 经 `wait_agent` 收尾自动 `done` 且不再列出、`review` 完成项仍待验收并留在提醒中、`isError`/`timedOut` 不自动完成」（DSH 与 agy 两分支；原用 `design` 完成项断言 `待验收：t1` 的两条断言按新契约改为自动完成 + 无 `todoReminder`）。改前红：`node --test tests/todo-progress.test.mjs tests/role-delegation.test.mjs` **2 fail / 128 pass**（`AUTO_DONE_RUN_ROLES is not iterable`；`auto-completed design item must not linger in the todoReminder: true !== false`）；改后定向 **130/130**、`npm test` **626/626**、`npm run check:client` 通过（`client/bundle.js` 未改）。
- **文档 / 版本**：`SpecDesign.md` §3.6 状态推导段落就地改写自动完成口径（保留 `displayState` 顺序与 G1/G2 不变）、版本 `v0.47.1`；`skills/easydev/SKILL.md` 全程约束、`skills/easydev/references/roles.md` 待决策闭环、`README.md` 任务清单与版本同步；`package.json`、`package-lock.json`（顶层与 `packages[""]`）0.47.0→0.47.1。
- **刻意省略与未覆盖**：不改 `client/**` 与 `tests/browser/ui.test.mjs`（Dock 直接读快照，未重建 `client/bundle.js`，未跑浏览器回归）；不改 `easydev_todo` schema、提醒分桶与 G1/G2 门禁；不改 `getSyncReminder`/`deriveDisplayState`；自动完成只在 `wait_agent` 收尾触发（不在子代理结算回调中反写），`timedOut: true` 或 `isError: true` 的 `wait_agent` 不触发。

## 0.47.0 更新说明（2026-12-31）

按中版本升级：`@local/easydev` 0.46.1→0.47.0。新增审查「首轮 P3 非阻断建议通道 + 主代理一次裁决」这套规则能力（首轮最多 5 条、复审与终审不新增也不重提、只有 P3 时一律 `approve`、审查者不追裁决结果），并一次性收口四条实质矛盾（设计审 P2 不再回写已过审 `design.md`、`d/2` 触顶用户裁决开闸有可执行路径、`specRef` 必传口径统一并分清 `delegate_dev`/`delegate_review` 作用域、设计审默认轮数对齐 `d=2`）、六条小口径与两处跨文档重复定义。唯一 JS 改动为 `plugin/lib/role-prompt.js` 一处提示词字面；不新增工具/配置/存储 schema，不改 Host 校验与门禁行为。

- **P3 首轮建议通道与一次裁决（`skills/easydev/references/review-bar.md`、`review-prompt.md`、`design.md`、`review.md`、`full.md`、`engineering.md`、`roles.md`、`triage.md`、`workspace.md`、`agy.md`）**：`review-bar` §2 新增「首轮 P3 建议通道」（须同时满足精确位置+明确改法、可见收益明确、不命中 §5 硬排除；常规最多 5 条同类合并；`out-of-spec`、§5 设计阶段反膨胀例外、brief 显式精简/建议三类不占上限且仅首轮生效；复审与终审严禁新增 P3 且上轮已裁决不重提；审查者不追问裁决结果；仅含非阻断 P3 一律 `approve` 且不加 `[条件放行]`）。§3 P3 处置栏、§5 输出范围、§6 `confidence`（补「已按 §2 记入待验证风险的潜在 P0/P1 除外」）与「返回」段同步；`review-prompt.md` verdict 映射对齐纯 P3 approve；`design.md` 原「增量复审禁新开 P2（改记 `[建议]`/下沉施工清单）」与旧两态建议通道改写并入首轮通道（消除 `[建议]` 双轨），一次裁决统一为「采纳 / 不采纳 / 留待以后」。
- **设计审 P2 与 `construction-notes.md`（`design.md`、`review-bar.md` §3、`workspace.md`、`review.md`、`full.md`）**：G4 在 `delegate_dev(specRef)` 校验磁盘 `sha256`，审后回写 `design.md` 必失效；设计审非核心 P2 改为不阻断（`verdict: "approve"`、`findings` 仍列位置与最小核验方式）并由主代理落盘任务目录 `construction-notes.md` 施工期核销；该文件仅允许「施工期核销项」与「不改变 `design.md` 冻结条款的执行提示」两类，严禁删减类覆盖或「冲突以 notes 为准」，条款变更仍走 `design.md` 条件放行补丁 + 快速续审刷新指纹或 `v(N+1)` 升版重审；居住契约/持久数据/安全/产品支持并发的设计审缺陷仍按 P1 阻断。
- **`d/2` 触顶用户裁决开闸（`design.md` 收敛与施工闸、`full.md`、`agy.md`、`triage.md`、`roles.md`）**：不新增主代理放行接口；`delegate_dev` 不传 `specRef`（`writeSet` 照传），brief 写入冻结规格路径、关键锚点与等价停写约束并显式标「用户裁决开闸，未经 G4」；规格在工作区外时须先字节不变复制到工作区内或把《冻结施工规格》完整内联，否则 `agy` dev 读 `cwd` 外路径会 `path_outside_workspace` → 不可续聊 `AGY_TOOL_DENIED`；后续 `r/2` 代码审照常。
- **`specRef` 口径与 G4 去重（`design.md` 施工闸为唯一权威，`full.md`/`agy.md`/`roles.md`/`triage.md` 一句 + 链接）**：`delegate_dev` 四分支（内部设计审过审必传 / 外部终审不传 / 用户裁决开闸不传 / 未过审计划放 brief）与 `delegate_review` 作用域（`stage: "design"` 必传；`stage: "dev"` 工作区内照传、工作区外且 `agy` 改传工作区内副本）；`agy.md` 只保留 agy 专属 G4 记录值映射（`modified_during_review` 优先、`completed` 才写记录、未过审 `verdict` 存原字符串或 `null`、DSH 四枚举）并修正旧「`revise`/`block` 均写 `modified_during_review`」误述；`full.md` G4 段压成一句 + 链接。
- **条件放行口径与去重（`review-bar.md` §3、`review.md`、`design.md`）**：免二轮直交的条件放行明标「仅代码审 `stage: "dev"` / `normal`」；设计审条件放行补丁须快速续审刷新 G4 `sha256` 并计 1 轮 `d`（`review-bar` 共享区内写纯文本 `design.md`，该区间禁相对链接）；`agy.md`/`full.md` 只留一句 + 链接。
- **送审路径与 G4 指纹键（`design.md`、`agy.md`、`workspace.md`）**：设计审、续审、施工与代码审共用同一工作区内路径；`design.md` 在工作区外时先字节不变复制再送审；G4 过审记录按「会话 + `canonicalKey`」存取，跨路径字节副本不命中过审记录，须在新路径重审（闭合「外部原件过审后又用工作区内副本派 `agy` dev」的残余边界）。
- **设计审轮数与自动 diff 快照（`design.md` 候选方案评审、`full.md`、`agy.md`、`roles.md`）**：`full` 占 `d/2` 默认 2 轮（初审 + 至多一次续审；初审无需改动只用 1 轮），实际上限以 `ledger.py --d-max <defaultDesignRounds>` 为准；审查材料改为以 Host 自动捕获为主（非设计审及显式 `baseRef` 的设计审自动捕获脱敏 diff 快照：≤16KiB 内联、超限落盘临时 patch、>512KiB 或 git 溢出标 `truncated`、git 步骤失败标 `degraded`，仅缺失/降级/截断或需补充材料时手工落盘；设计审未显式传 `baseRef` 不自动捕获）。
- **DSH 设计审结论标记与全局规则豁免（`plugin/lib/role-prompt.js`、`tests/role-prompt.test.mjs`、`rules/base.md` → 重新生成 `rules/AGENTS.md`）**：`DSH_DESIGN_VERDICT_LINE` 中「无需重审」改为「无需升版重审」（条件放行补丁仅需续审刷新指纹、无需升版，故给 `approve`），`review-bar` 共享区用语义等价的「DSH 设计审同样给 `approve`」表述（该区间不得出现 `EASYDEV_DESIGN_VERDICT` 字面，由 `role-prompt.js` 唯一承载）；`rules/base.md` §1 逐字新增「局部低风险且未命中第二视角信号的改动走自查；」。
- **测试与验证（红→绿）**：`tests/review-bar.test.mjs` 既有 8 条保留 + 新增 1 条聚焦契约（共享区无相对链接、纯文本 `construction-notes.md`、首轮 P3 上限 5 条与复审终审不新增、`上轮已裁决的 P3 不重提`、§6 待验证风险例外、三审查角色注入、已退场 `施工期必办项` 正则非恒真），`tests/role-prompt.test.mjs` 精确整行同步；改前红（新契约用例 `shared region must reference construction-notes.md as plain text` 失败，8 pass/1 fail）→ 改后 `node --test tests/review-bar.test.mjs tests/role-prompt.test.mjs` 23/23、`npm test` 625/625、`npm run compose-rules -- --check` 通过。流程记录：设计审 d=3/3（v1、v2 驳回 → v3 `approve`）、代码审 r=1/3 `approve` + `[条件放行]`（2 条确定性局部 P2 原地修完、主代理逐行核 `git diff` 零越界直交，免二轮终审）。
- **刻意省略与未覆盖**：不改 `plugin/role-delegation.js`、`plugin/lib/git-snapshot.js`、`plugin/lib/delegation-boundary.js`、两份 prompt schema、`skills/easydev/SKILL.md`、`SpecDesign.md` 的 Host 实现描述、`client/**`；不发新工具/配置开关/依赖；G4 过审记录仍绑定路径键（跨路径副本要求新路径重审，不改存储键）；未同步用户主目录 `~/.dsh/AGENTS.md`（随插件安装/更新或 `npm run sync` 生效）；未跑浏览器回归（本次零前端改动）。

## 0.46.1 更新说明（2026-12-31）

按小版本（修订）升级：`@local/easydev` 0.46.0→0.46.1。修复设计阶段 Agy 运行返回 `blockedQuestions` 后，用户已决策、主代理已续聊收敛或已 `easydev_todo` 留痕裁决，Agy 面板该历史行仍永久显示「待决策 n」角标的 UI 缺陷（方案 A：由宿主 `agy/list` 输出与任务 Dock / G1 同一未裁决口径的派生状态，面板角标只在真正未裁决的那一轮显示；展开明细保留历史问题并标注已处理与裁决来源/收敛轮次）。无新工具、无配置 schema 变更，`agy/list` 仅对带 `blockedQuestions` 的行追加两个派生字段，不改 `agy-provider.js` 的 `listRuns` 契约。

- **根因**：`client/AgyRunsPanel.tsx` 原先无条件按 `row.blockedQuestions.length > 0` 渲染「待决策 n」角标，而 `blockedQuestions` 是 `plugin/lib/agy-provider.js` 结算时写入 run 记录的终态快照，此后没有任何清除路径；续聊 `send_message` 新建 runId 一轮并继承 `todoId`、`easydev_todo(op:"update", decision:…)` 只写 todo item 的 `decision`，都不回写旧 run 记录。任务 Dock 侧 `getUnresolvedDecisionRun` 派生的 `needs_decision` 会正常收敛，两端口径分裂导致角标残留。
- **宿主纯函数（`plugin/lib/todo-manager.js`）**：新增导出 `annotatePendingDecisions(history, todoItems = [])`——不修改入参、返回新数组，仅对 `Array.isArray(row.blockedQuestions) && row.blockedQuestions.length > 0` 的行输出 `pendingDecisionCount` 与可选 `decisionResolution`（无 `blockedQuestions` 的行原样返回、不新增字段）。判定复用已导出的 `getUnresolvedDecisionRun`（与 Dock `deriveDisplayState`、G1 `done`/派发门禁同源）：todo 绑定行（`runId` 落在任一 `todoItems[].runs[].id`，含所有 provider）按 item 判定——`status` 非 `done`/`skipped`/`blocked` 且未裁决 run 即本行时 `pendingDecisionCount = row.blockedQuestions.length`，其余行记 0 并尽量给 `decisionResolution`（`item.decision.runId === row.runId` → `{ by:'decision', source }`；否则在规范序 `createdAt asc, id asc` 中取排在本行之后的下一个 `completed` run → `{ by:'continued', round }`，`round` 缺省或 ≤1 记 `null`；都无则省略，客户端显示泛化「已处理」）；未绑定行只在未绑定行之间按 `continuedFrom` 归链（前驱缺失自成链），链上最后一个 `completed` 行带 `blockedQuestions` 时未裁决，其余更早 `completed` 行记 0 并指向紧随其后的 `completed` 行；失败/超时/取消/运行中轮不参与、不掩盖未裁决。容忍空/畸形 `todoItems` 与缺失 `runs`。
- **宿主 RPC 聚合（`plugin/settings-rpc.js`）**：`agy/list` 在合并去重、排序、截断到 `AGY_HISTORY_LIMIT` 后的 `history` 上调用 `annotatePendingDecisions`（`running` 行不动）；仅当至少一行带非空 `blockedQuestions` 时才读取 todo 快照（常态轮询零额外存储读），feed 选择抽为模块级 `pickTodoSnapshot` 与 `todo/get` 共用（遍历 `listTodoFeeds()` 取首个 `items.length > 0 || version > 0` 的快照，`todo/get` 既有行为不变）；todo feed 读取 best-effort try/catch，单 feed 失败跳过、全部失败时 `todoItems` 退化为 `[]`（角标是辅助信息，不得让 todo 存储异常拖垮 Agy 面板；未绑定链规则仍能收敛续聊轮次）；`sessionId/available/running/truncated`、owner 校验、入参校验与响应体积上限不变。
- **客户端（`client/types.ts`、`client/AgyRunsPanel.tsx`，重建 `client/bundle.js`）**：`AgyHistoryRow` 增可选 `pendingDecisionCount` / `decisionResolution`（`AgyRunningRow` 不加）；`AgyRowView` 增 `pendingDecisionCount: number` 与 `decisionResolution | null`，`runningRowView` 填 `0`/`null`，`historyRowView` 对缺省字段回退旧行为（按 `blockedQuestions.length` 计数，兼容旧 Host 与既有夹具）；摘要行角标改为仅 `pendingDecisionCount > 0` 时显示「待决策 n」（class `easydev-agy-blocked` 不变）；展开明细保留历史问题列表，未裁决标签仍为「待决策问题」，已处理（`pendingDecisionCount === 0`）改为「历史待决策问题（已处理）」并在列表下方输出一行 `.easydev-audit-sub` 说明：`已留痕裁决（source）` / `已由第 N 轮续聊收敛` / `已由后续轮次续聊收敛` / 无 `decisionResolution` 时 `已处理`。未改 `client/styles.ts`。
- **测试与验证（红→绿）**：`tests/settings-rpc.test.mjs` 新增 3 组 `agy/list` 用例（11 个表驱动判定场景：未裁决、留痕裁决收敛、续聊收敛、新一轮再提问、早先轮的裁决不清除新一轮未裁决、失败轮不掩盖、终态 `done` 无留痕、未绑定链单轮/续轮/跳过失败轮的下一 `completed`、空 todo 快照退化；另含 todo feed 抛错仍 `ok:true`、无 `blockedQuestions` 行原样返回且零 todo 读取）；`tests/browser/ui.test.mjs` 新增 3 条真实浏览器回归（未裁决行角标与完整问题列表；已裁决行无角标 + 历史标签 + `已留痕裁决（user）`；续聊收敛行无角标 + `已由第 2 轮续聊收敛`，clean 轮无历史问题块）。红测证据（旧代码）：`node --test tests/settings-rpc.test.mjs` **2 fail / 12 pass**（`unresolved item keeps the blockedQuestions count and carries no resolution → r1: {} !== { pendingDecisionCount: 3 }`；`agy/list stays ok when every todo feed throws ... without a todo snapshot the unbound chain rule still surfaces the unresolved round: {} !== { pendingDecisionCount: 3 }`），新浏览器用例在旧 bundle 下 **2 fail / 1 pass**（`a decided round must not keep the 待决策 badge: 1 !== 0`、`a converged round must not keep the 待决策 badge: 1 !== 0`）。改后 `node --test tests/settings-rpc.test.mjs` **14/14**、`npm run build:client` 与 `npm run check:client` 通过、`npm run test:browser` **24/24**（含新增 3 条）、`node --test tests/client-contract.test.mjs tests/codebase-map.test.mjs` 通过。
- **文档 / 版本**：`README.md` §4「Agy 智能体」补角标派生口径；`SpecDesign.md` §3.3 `agy/list` 描述与 §4.1 Told 第 2 条同步 `pendingDecisionCount` / `decisionResolution`（绑定 todo 用 `getUnresolvedDecisionRun`，未绑定按 `continuedFrom` 链最新 `completed`，失败轮不掩盖，仅带 `blockedQuestions` 的行输出，todo 快照读取 best-effort 且无 `blockedQuestions` 行时不读）；`package.json`（0.46.0→0.46.1）、`package-lock.json`（顶层与 `packages[""]`）、`README.md` 与 `SpecDesign.md` 当前版本同步。
- **刻意省略与未覆盖**：不改 `plugin/lib/agy-provider.js` 的 `listRuns` 契约（`blockedQuestions` 仍是终态快照，不回写旧 run 记录）；不改 `client/styles.ts`（复用既有 `.easydev-audit-sub`）；未改 `rules/**`、`skills/easydev/references/**` 与 `cordis.patch.yml`；Agy 运行中行（`running[]`）不参与派生；`decisionResolution` 只区分「留痕裁决」与「后续轮次续聊收敛」两类，不回溯历史裁决摘要正文；旧库中 `done`/`skipped`/`blocked` 的 todo 项无 `decision` 时只显示泛化「已处理」；不新增配置开关。

### 同期复核修复：规则整理、凭据目录单一来源与 DSH 设计审严格结论标记

- **全局规则（`rules/base.md` → 重新生成 `rules/AGENTS.md`）**：去除「护栏」「加强档」等内部术语；合并两条重叠的调研/先查成熟方案规则为单一「先查成熟方案」条目（保留既有测试锚点与外部库/API/错误码的主动调研触发）。
- **guards 去重与凭据目录单一来源（`guards/redaction-rules.json`、`guards/redaction-rules.sha256`、`plugin/guard/rules.js`、`plugin/guard/path-guard.js`、`plugin/lib/git-snapshot.js`）**：`contextualSecret.keyNames` 删除被 `secret`/`token` 覆盖的 `client[_-]?secret`、`refresh[_-]?token`、`access[_-]?token`；凭据目录改为 JSON 三份清单（`credentialDirNames` / 新增 `homeOnlyCredentialDirNames` / 新增 `credentialSubpaths`）单一来源，`loadRulePack()` 一次校验并动态编译等价 `sensitiveDir` 正则，`path-guard`、`git-snapshot` 去除硬编码；sha256 同步。
- **设计条件放行文档对齐（`skills/easydev/references/design.md`、`full.md`、`agy.md`、`SpecDesign.md`）**：删除“免重审/默认单轮收敛/常态 d=1/或条件放行冻结”等与 G4 指纹矛盾表述；明确补丁写回 `design.md` 后须做 1 次快速续审刷新 `sha256` 指纹且计 1 轮 `d`（默认 2 轮预算下 d=1+d=2 余量 0，预算不足走 `d/2` 触顶裁决）；代码审条件放行单轮收敛不变。
- **DSH 设计审严格结论标记与结算修复（`plugin/lib/role-prompt.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/role-delegation.js`）**：DSH `designReview` + `specRef` brief 注入末行唯一结论标记契约 `EASYDEV_DESIGN_VERDICT: approve|reject`；Host 从 `activation.result.output` 与 `subagent/end.lastAssistantMessage` 提取文本，仅全文恰好 1 次且最后非空行全行匹配 `approve` 且审中文件未变才写 `approved`，否则写 `rejected` 与 `reject`/`missing_verdict`/`invalid_verdict`/`duplicate_verdict`（`modified_during_review` 优先）；`SPEC_NOT_APPROVED` 仅附白名单原因不回显原回复；顺带修复真实宿主 `subagent/start`/`subagent/end` 载荷 `id` 字段未被 `childIdFromEvent` 读取导致冷续不刷新 G4 指纹的问题（明确不取 `runId`）。agy 结构化审查路径与 config/工具/存储 schema 不变。
- **测试与独立审查**：`npm test` **624/624**（`tests/guard.test.mjs`、`tests/role-prompt.test.mjs`、`tests/role-delegation.test.mjs`、`tests/client-contract.test.mjs` 等增量；红测 6 fail → 全绿）、`npm run check:client`、`node scripts/compose-rules.mjs --check` 通过；设计审 d=2/3 approve（v1 的 1 P1「真实宿主 payload.id」修复后关闭）、代码审 r=1/3 approve 零发现。未跑浏览器回归（本次零前端改动）。
- **刻意省略**：未新增配置开关/工具/依赖；未改存储字段（沿用 `verdict: string | null`）；不改 `unified-control.js`；未闭合代码围栏内裸末行标记按末行全行匹配算法判定，登记为 `out-of-spec` 残余边界。

## 0.46.0 更新说明（2026-12-30）

按中版本升级：`@local/easydev` 0.45.0→0.46.0（0.45.1 未单独发布，其路由熔断/恢复修复与本次 G1–G4 轻量硬门禁合并发布）。新增 G1–G4 四项机制硬执行，把原属提示词软约定（Told）的高频失效面升级为 Enforced；不引入 8 阶段状态机/自动 DAG、不新增工具或配置开关，`client/**`、`rules/**` 与 `client/bundle.js` 未改动（`npm run check:client` 通过，无需重建）。

- **G1 blockedQuestions 验收与派发门禁（`plugin/lib/todo-manager.js`、`plugin/lib/delegation-boundary.js`、`plugin/state-store.js`）**：`easydev_todo(op:"update")` 新增可选字符串字段 `decision: "user|parent|default: <摘要>"`（500 字符、控制字符清理、`safeText` 脱敏、非法格式 `INVALID_ARGS`；schema 增量压缩后实测 easydev_todo 2486 B ≤ 2500 B）。存在未裁决 `blockedQuestions` 或未核销 `writeSetViolation` 的项，标 `done` 与跨角色/下游派发被硬拦截（`UNRESOLVED_DECISIONS` 优先于 `WRITESET_VIOLATION`），同次带 `decision` 可原子核销；未裁决判定取最近 `completed` 轮（同 todoId 后续 `running`/`failed`/`timed_out`/`interrupted` 轮不掩盖），`send_message` 续轮无问题自动收敛，旧记录缺字段安全兼容；`getSnapshot` 投影 `runs[].writeSetViolation`、`item.hasWriteSetViolation`、`item.decision`，`[easydev_todo]` 同步提醒新增「写集越界」分桶。
- **G2 dependsOn 派发前轻校验（`plugin/role-delegation.js`、`plugin/lib/todo-manager.js`）**：全 5 个委派角色显式携带 `todoId` 时，在快照与占槽前单次读取 todo 校验 `dependsOn` 全部 `done`/`skipped`（缺失/悬空依赖 `DEPENDENCY_NOT_SATISFIED`，上游未裁决 `UNRESOLVED_DECISIONS`，上游未核销越界 `WRITESET_VIOLATION`）；`send_message` 续聊豁免；`parallelHint` 维持 `advisory: true`，不做自动 DAG 调度；无绕过开关。
- **G3 bash/execute 侧 writeSet 事后硬核对（`plugin/lib/git-snapshot.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/lib/agy-provider.js`、`plugin/lib/agy-subagent-provider.js`、`plugin/role-delegation.js`、`plugin/lib/unified-control.js`）**：dev 结算时以只读加固 git 比对派发前后净变更（DSH 首轮基线在 `dispatch` 内早于 `startActivation` 采集并绑定 `activeTurns`，冷续在 `onSubagentStart` 采集，双结算信号单次消费且后到信号不覆盖 `writeSetViolation`；agy `settle()` 引入 `settling`/`finalized` 门禁，`onBeforeSettle` 与 `updateAgyRun` 落盘后才发布终态，异常仍 `finally` 终结）；既有未变脏文件/未跟踪/ignored 不误报，`writeSet:null` dev 分片也登记 `devShardWindows` 归因窗口（不采基线不审计）以避免同仓不同子目录并发误报，非 git fail-open，敏感路径 fail-closed 仅计数不泄露路径，超 20 条截断；越界写入 `writeSetViolation`、agy 移除 `nextRequiredStep`、DSH 经 wait_agent 投递 `[easydev_writeset]`/`dshWriteSetNotice`，并阻断同 `todoId` 的 `done` / `delegate_review(stage:"dev")` / 下游派发（`WRITESET_VIOLATION`，可用 `decision` 核销）；无 `todoId` 仅标记/提示不硬锁 review。
- **G4 specRef 规格指纹与过审校验（`plugin/lib/delegation-boundary.js`、`plugin/state-store.js`、`plugin/role-delegation.js`、providers）**：新增会话级 `spec-` 记录（`specRef`/`specPathKey`/sha256/status/source/verdict，7 天 GC `specsRemoved`，节流早退返回 `specsRemoved: 0`）；仅显式传 `specRef` 的 `delegate_dev` 校验已过审且未被静默改写（`SPEC_FILE_UNREADABLE`/`SENSITIVE_PATH`/`SPEC_NOT_APPROVED`/`SPEC_MODIFIED_AFTER_REVIEW`，2 MiB 上限）；agy designReview 需 `structured.ok && shape.ok && verdict==='approve' && 零 blockedQuestions`，DSH 按 `completed` 且审中文件 sha256 未变过审，审中改动/删除写 `rejected modified_during_review`；续审经 `extra` 全链透传刷新 sha256，DSH 冷续按 `specPathKey` 重建；外部终审设计/条件放行补丁严格零绕过（改写过 specRef 必须经 `send_message`/`delegate_review(stage:"design")` 刷新指纹，外部终审设计走 brief 正文或一次快速确认审）；无 `specRef` 的 quick/normal 路径零影响。
- **测试与独立审查（红→绿）**：新增/校准 G1–G4 表驱动 E2E（`tests/todo-progress.test.mjs`、`tests/role-delegation.test.mjs`、`tests/agy-provider.test.mjs`），覆盖 12 项既有异步结算短等待校准、G3 真实临时 git 仓越界/误报矩阵/DSH 双结算顺序、G4 双 provider 过审与续审/7 天 GC、agy 延迟/异常 `onBeforeSettle` 不提前终结；设计审查 d=2/3 approve（v2 修订 3 P1+2 P2+1 P3），代码审查 r=2/3 approve（r=1 报 1 P1+1 P2 已修复并补回归；红测证据：`DSH double settlement (end-then-result): expected writeSetViolation`、`unscoped-first: scoped shard must attribute sibling cwd edits to the unscoped window`）；`npm test` **616/616**、`npm run check:client`、`npm run sync:check` 通过；`npm run test:py` 因本机缺 `pytest` 未执行（无 Python 改动）。
- **文档 / 版本**：`SpecDesign.md` §2/§3.1/§3.2/§3.3/§3.6/§4.1 与 `skills/easydev/references/{roles,full,design,agy}.md` 同步 G1–G4 契约/错误码/恢复口径；`package.json`（0.45.0→0.46.0）、`package-lock.json`、`README.md`、`SpecDesign.md` 当前版本同步。刻意省略：无新工具/配置开关/新状态机；不改 `client/**`/`rules/**`。

### 合入未发布 0.45.1 草案：路由熔断与恢复修复

修复 EasyDev 模型路由熔断「从未切换候选」的缺陷（宿主真实 `activation.result` 诊断形状没被解析），并按用户校正后的策略实现「连续 3 次供应商级失败立即弹出 → 5 分钟后下一次派发前对当前解析首选做轻量预检探测」。无新配置 schema、工具集、RPC 契约或宿主严格 `value` schema 变更。

- **根因**：DSH 宿主 `activation.result` 现网 resolve 形状是 `{ output, stopReason, diagnostic? }`（`captureLocalResult`），失败时形如 `diagnostic: 'Subagent failure (code: SERVER; HTTP status: 521)'`、用户中止时形如 `diagnostic: 'The user stopped this subagent.'`，不再提供 `errorCode/errorMessage/error.message/status`。`extractDshFailureDetail` 只读旧字段，导致 `errorCode=null`、`failureKind=null`；`onDshSettled` 构造出 `{ code: 'error', message: '' }` 后 `isFailoverError` 为 false，`routeBreaker.recordFailure` 从未被调用，连续 4 次派发全部停在 `ordered[0]`（子代理记录只有 `status:'failed', stopReason:'error'`，无 `errorCode/failureKind`，父会话也没有 `[easydev_recovery]` 通知）。
- **宿主诊断解析（`plugin/lib/dsh-subagent-provider.js`）**：`extractDshFailureDetail` 在既有字段候选之后补 `payload.diagnostic` 解析——固定模板 `/^Subagent failure \(code: ([^;()]+?)(?:; HTTP status: (\d{3}))?\)$/u` 回退 `errorCode`；`errorMessage` 为空时回退为 `diagnostic` 原文；`httpStatus` 无旧来源时取模板中的 `HTTP status: N`，`errorMessage` 回退正则补一条 `/\bHTTP status:?\s*(5\d{2})\b/iu`。`failureKind` 推导与 `NON_RECOVERABLE_DSH_STOP_REASONS` 边界不变：`SERVER + 521` 仍归 `provider_transient` 并驱动恢复通知与熔断回灌；`The user stopped this subagent.`（不匹配故障模板）不成为 `errorCode`、不设 `failureKind`、不入队通知、不计熔断失败；不新增导出。
- **熔断器（`plugin/lib/route-breaker.js`）**：默认 `authCooldownMs` 30 分钟、`rateLimitCooldownMs` 60 秒、`transientThreshold: 3`、`transientProbeIntervalMs: 5 * 60_000`，删除 `asyncTransientCooldownMs`/`transientCooldownMs`/`probeLeaseMs` 与 `recordFailure` 的 `asyncSettlement` 分支；状态改为 `{ consecutiveFails, kind, lastFailureAt, cooldownUntil, ejected, nextProbeAt, probe }`。连续 3 次瞬时失败即 `ejected`（`nextProbeAt = now + 5 分钟`），弹出期间任何新派发立刻走备选且不自动过期；`isBlocked` 综合 `cooldownUntil`、弹出探测窗与在途 `probe` 标记。新增 `probeDue(binding, nowMs)`、`beginProbe(binding, nowMs)`（单飞认领，重复返回 false）、`completeProbe(binding, { ok, nowMs })`（`ok === true` 删态；失败清标记并把 `nextProbeAt`/`cooldownUntil` 各推 5 分钟、`lastFailureAt = nowMs`，**不递增 `consecutiveFails`**）、`releaseProbe(binding)`（仅清 `probe` 标记，供无法探测时降级为「下一次真实派发半开尝试」）。`recordFailure` 保留冷却 `max` 不缩短与 `Retry-After` 只延长不缩短：弹出窗内老 run 的失败不推迟已排定 `nextProbeAt`，达到探测窗后的真实失败（降级半开尝试失败）才再推 5 分钟；探测在途时老 run 结算不清 `probe` 标记。`selectCandidates` 恢复原始签名/语义（配置顺序、按 `isBlocked` 过滤、`skippedCoolingDown`、全部阻塞时 fail-open），`snapshot` 追加 `ejected`/`nextProbeAt`/`probe`/`probing` 与按阻塞上限计算的 `remainingMs`。`rate_limit`（1 次 → 60s 或 `Retry-After` 1–300s）与 `auth`（1 次 → 30 分钟）保持到期即重新可选、不做主动探测。
- **失败分类白名单（`plugin/lib/model-router.js`）**：`FAILOVER_PATTERNS` 增补 `/^transport$/mu`、`/^stream_closed$/mu` 两条独立码行匹配——它们已是 `provider_transient` 码表成员，原先 `isFailoverError` 不认导致这类失败进不了熔断；其余模式与 `NON_FAILOVER_CODES` 不动。
- **路由预检探测（`plugin/role-delegation.js`）**：新增导出 `DEFAULT_ROUTE_PROBE_TIMEOUT_MS = 20_000` 与 `probeBindingViaLlm(binding, { llm, timeoutMs, maxTokens = 32 })`——仅当 `provider`/`model` 非空、`provider` 非 `agy`/`inherit`/`auto` 且宿主 `llm.stream` 可用时继续，否则 `'unsupported'`；以 `AbortController` + `setTimeout`（`unref`）+ `Promise.race` 保证最多等 `timeoutMs` 即返回 `'failed'`，绝不外抛。请求为宿主 `@deepseek-ai/dsh-llm` 的极小 `ping`（`messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }]`、`maxTokens` 32），不含任何会话/用户内容、费用极小、不写会话日志；finish `kind` 为 `error`/`aborted` 或流无 finish/抛错为 `'failed'`，`reason.failure?.code === 'NO_ADAPTER'`（含抛出 `NO_ADAPTER`）为 `'unsupported'`，其余 finish 为 `'ok'`。`createRoleDelegation` 支持 `internals.probeBinding`/`probeTimeoutMs` 注入，默认经 `getService(ctx, 'llm')` 走真实 prober。`dispatchRoutedRole` 在 `resolveRouting` 成功之后、`selectCandidates` 之前，仅当该次解析首选 `plan.trace.ordered[0]` 满足 `probeDue` 且 `beginProbe` 成功时执行一次探测：`'ok'` → `completeProbe({ ok: true })` 清态；`'failed'` → `completeProbe({ ok: false })` 保持弹出并推后 5 分钟（本次派发随后直接落备选且派发成功）；`'unsupported'`/探测抛错 → `releaseProbe` 降级为真实派发半开尝试；随后用 `now()` 重新 `selectCandidates(plan.trace.ordered, { nowMs: now(), canAttempt })` 并恢复 `selection.candidates.slice(0, maxFailoverAttempts)`。`onDshSettled`/`onAgySettled` 仅去掉 `asyncSettlement` 选项（不再持有/释放探针标记）；派发时锁定绑定、在途句柄与续聊路径未改动，切换/切回只作用于之后的新派发。
- **测试（红→绿）**：先补诊断解析用例，旧代码下 `node --test tests/model-router.test.mjs tests/role-delegation.test.mjs` 为 **109 pass / 15 fail**（宿主诊断 521 的 `errorCode` 实际 `undefined` 期望 `'SERVER'`、第 4 次派发仍停首选、`/^transport$/mu` 不命中、熔断默认值/半开断言失败等）；校正后策略的新用例在隔离 `/tmp` 副本对旧熔断器（HEAD `route-breaker.js`）跑出 **20 pass / 6 fail**（缺 `ejected/nextProbeAt/probeDue/beginProbe/completeProbe`，`DEFAULT_BREAKER_OPTIONS.transientThreshold` 2≠3），对禁用预检探测的副本跑出 **97 pass / 5 fail**（`llm.stream` 调用数实际 0 期望 1，覆盖探测成功/失败/并发单飞/`NO_ADAPTER`/在途隔离）。修正后 `node --test tests/model-router.test.mjs tests/role-delegation.test.mjs` **128/128** 通过。覆盖要点：真实诊断 521 的 `errorCode/failureKind/stopReason` + debug probe `errorCode=SERVER` + `[easydev_recovery]` 投递 + `list_agents` 行 `providerError=SERVER, recovery=0/1`；用户中止诊断不设 `failureKind`/`errorCode`、不入队通知、不计熔断；事故 E2E（4 次派发都在 5 分钟内，第 4 次直接 fallback，`llm.stream` 调用 0）；+4:59 仍 fallback 不探测、+5:00 预检探测（断言 `llm.stream` 参数 `provider/model/messages:[{role:'user',content:[{type:'text',text:'ping'}]}]/maxTokens=32/AbortSignal`）成功后同一派发与后续都走首选、状态清空；探测失败（finish `{ kind:'error', failure:{ code:'HTTP_521' } }`）时同一派发成功落备选、不递增 `consecutiveFails`、`nextProbeAt`/`cooldownUntil` 推后 5 分钟、+4:59 不再探测、+5:00 再探；并发单飞（A 探测挂起时 B 走备选且 `llm.stream` 仅 1 次，A 成功后走首选、C 仍首选）；降级（无 `llm` 服务与 `NO_ADAPTER`：不延长弹出、真实派发半开尝试，失败再推 5 分钟、成功清态，不永久卡备选）；在途隔离（备选上保持 active 的会话 A 在探测恢复首选后记录/model 不变、无新增 `startActivation`/dispose/interrupt，后结算仍记备选）；熔断器单测（ejected/nextProbeAt/`probeDue`/`beginProbe` 单飞/`completeProbe` 成功失败/`releaseProbe`/弹出窗内老 run 失败不推迟探测、窗到真实失败再推 5 分钟/探测在途老 run 结算不清标记/`rate_limit` 与 `auth` 到期不探测/fail-open/冷却取 `max` 不缩短）；`probeBindingViaLlm` 单测（unsupported 守卫、finish 映射、无 finish、抛错与 `NO_ADAPTER` 映射、20s 默认超时与 `AbortSignal`、超时返回 `failed`）。全量 `npm test` **607/607** 通过（0 skipped/failed，含同工作区并发会话的新增用例），`npm run check:client` 通过。
- **文档 / 版本**：`README.md` §2 重写熔断与 DSH 恢复条目（3 次立即弹出走备选、5 分钟后下一次派发前对当前解析首选做 `llm.stream` 极小预检探测、成功清态/失败再等 5 分钟且本次走备选、不自动过期、探测不可用时降级为真实派发半开、`rate_limit`/`auth` 不变、已派发会话锁定不受影响、宿主 `activation.result.diagnostic` 解析保留）；`SpecDesign.md` §3.1 同步 `errorCode` 口径、结算回灌与弹出/探测/降级语义、`extractDshFailureDetail` 的 `diagnostic` 解析与 `httpStatus` 来源（保留并发会话的 G1/G2/G3 等 hunk），全文件无残留 90 秒/连续 2 次/异步 90 秒/探针租约旧口径；原 `package.json`（0.45.0→0.45.1）、`package-lock.json`、`README.md` 与 `SpecDesign.md` 版本同步已合并到本次 0.46.0 发布；本小节路由/熔断/探测修复与对应文档随 0.46.0 一并发布。
- **刻意省略与未覆盖**：探测是真实极小模型请求（`ping`、`maxTokens` 32、超时 20s；不含/不记会话内容），但探测失败本次会直接落备选、单次派发最多额外等待 20s；不做异步结算后的跨模型自动重派；429/配额不原地重试、只走 `rate_limit` 熔断；弹出与探测状态仍为进程内内存（DSH 重启即清态，多实例不共享）；绑定无法探测（无 `llm` 服务、`NO_ADAPTER`、`agy`/`inherit`/`auto`）按降级口径走真实派发半开；无新增配置 schema 或开关（`probeTimeoutMs`/`probeBinding` 仅测试/嵌入注入）；未改 `client/**`、`rules/**`、`client/bundle.js`；`skills/easydev/references/*.md` 未发现仍写死旧瞬时阈值/90 秒冷却的文案（仅 `engineering.md` 提及 rate_limit 1 次 60s，仍准确）。

## 0.45.0 更新说明（2026-12-30）

按中版本升级：`@local/easydev` 0.44.9→0.45.0。新增 `agy` 路径调研角色只读联网能力（`research` 放行 ACP `fetch`，其余角色仍 fail-closed 拒绝），并将 `agy` 同会话追问的不可信数据围栏提示改为独立 `agy:followup:begin/end` 口径；工具集、配置 schema、RPC 契约不变，`client/bundle.js` 无需重建。

- **`agy` 调研路径只读联网（`plugin/lib/agy-permission.js`、`plugin/lib/agy-subagent-provider.js`）**：`buildAgyPermissionPolicy` 新增 `canFetch`（默认 `false`，缺省维持原 fail-closed 拒绝）；`roleCapabilities` 由角色工具白名单推导 `canFetch = allowlist.includes('web_fetch')`（仅 `research` 为 `true`）并注入 `permissionPolicyFor`。`kind === 'fetch'` 仅在 `canFetch === true` 时放行，其余角色仍返回 `fetch_denied`；带 `BypassSandbox` 的 fetch 仍被拦截，`research` 的写/删除/移动与只读 shell 白名单约束不变。`agy` 内置 `search_web` 不请求权限（实测 `kind` 为 `search`、无 `Path`），本分支只裁决 URL `fetch`；`delegate_research` 的 DSH 与 `agy` 两条路径均支持只读联网。
- **追问围栏提示校正（`plugin/lib/role-prompt.js`、`plugin/lib/prompts/common-prompt.md`）**：`composeAgyFollowUp` 改用独立 `FOLLOWUP_GUIDANCE`，按本轮 nonce 指明 `agy:followup:begin` / `agy:followup:end` 围栏（不再复用 brief 的 `agy:brief:begin/end` 指引）；`common-prompt.md` 同步说明首轮 brief 与续轮 follow-up 各自的围栏标记与本轮 nonce，围栏内仍一律视为不可信数据。仅影响模板角色（`design` / `review*`）的追问轮提示词，追问正文、角色模板与输出 schema 不变。
- **规则文档校准（`skills/easydev/references/{agy,design,roles,review-bar,triage}.md`、`skills/easyresearch/SKILL.md`、`SpecDesign.md`）**：`agy.md` / `roles.md` / `easyresearch/SKILL.md` / `SpecDesign.md` 同步 `research` 的只读联网口径；`triage.md` 与 `AGENTS.md` §1「问句先答」及「任务明确直接做」对齐并精简；`design.md` / `review-bar.md` 统一 `[建议]` 以 P3 口径输出；`roles.md` 的校验边界与 E2E 测试改为引用 `engineering.md`。
- **测试**：`tests/agy-permission.test.mjs` 新增 fetch 仅 `canFetch` 放行、`BypassSandbox` 仍拒绝、未授权与只读编辑仍拒绝；`tests/role-delegation.test.mjs` 新增 agy 调研派发放行 fetch 且禁写、非调研角色 fetch 仍 `fetch_denied`。`npm test` 594/594 通过、`npm run check:client` 通过。
- **文档 / 版本**：`SpecDesign.md` 校正 `agy` 权限策略中 `fetch` 仅 `research` 放行的口径；`package.json`（0.44.9→0.45.0）、`package-lock.json`（顶层与 `packages[""]`）、`README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.44.9 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.8→0.44.9。仅加固更新检查缓存的并发失效语义，RPC 接口、客户端、工具集、配置 schema、规则与权限面均不变，`client/bundle.js` 无需重建。

- **缓存失效防在途回填（`plugin/lib/update-check.js`）**：`createUpdateChecker()` 新增 `generation` 计数——`check()` 在 `await probe()` 前捕获 `startedAt = generation`，仅当 `startedAt === generation` 才写缓存；`invalidate()` 改为 `generation += 1; cached = null`。`update/run` 结束后（`plugin/settings-rpc.js` `finally` 调 `invalidate()`），更新前已发出、仍在等待 GitHub manifest 的在途 `update/check`（成功/失败/超时）不再把更新前答案写回缓存再撑 1 分钟 TTL；`{ refresh: true }` 与缓存命中语义不变。
- **测试（红→绿）**：`tests/update-check.test.mjs` 新增 `invalidate() keeps an in-flight check from re-caching its pre-update answer`（挂起首个 manifest 响应，更新磁盘版本并 `invalidate()` 后再放行，断言在途结果未被缓存、下一次 `check()` 重新取到 `installed` 新版本与 `restartRequired: true`）；临时移除 `generation` 守卫该用例失败（`fetches` 1≠2），恢复后通过。`npm test` 593/593 通过。
- **文档 / 版本**：`SpecDesign.md` 在「`update/run` 完成/失败后使 checker 缓存失效」处补充 generation 作废语义；`package.json`（0.44.8→0.44.9）、`package-lock.json`（顶层与 `packages[""]`）、`README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.44.8 更新说明（2026-12-30）

空发版（修订号 +1）：`@local/easydev` 0.44.7→0.44.8。无代码、RPC、工具集、配置 schema、规则与权限面变化，`client/bundle.js` 无需重建；仅刷新版本串以便经由页面「直接更新」拉取。

- **版本 / 文档**：`package.json`（0.44.7→0.44.8）、`package-lock.json`（顶层与 `packages[""]`）、`README.md` 与 `SpecDesign.md` 的「当前版本」同步。`client/**`、`plugin/**`、`rules/**`、`skills/easydev/**` 正文与测试均未改动。

## 0.44.7 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.6→0.44.7。修复设置页点「直接更新」后、未重启 DSH 前「当前版本」被磁盘新版覆盖而误显示已是最新的问题，并把重启提示与 up-to-date 提示统一收进设置 tab 顶部更新横幅槽位；工具集、配置 schema、规则与权限面均不变。

- **`update/check` 版本口径与实时推导（`plugin/lib/update-check.js`、`plugin/settings-rpc.js`、`plugin/lib/update-run.js`）**：运行版本改为模块 import 时从 `PACKAGE_ROOT/package.json` 读一次并缓存为常量 `RUNNING_VERSION`（`defaultReadLocalVersion` 返回它；hoisted 同路径下更新后不再随磁盘变化）；`createUpdateChecker` 新增可注入 `readInstalledVersion`（默认 `() => ''`）；结果形状扩展为 `{ current, installed, latest, hasUpdate, restartRequired, checkedAt, error? }`——`current` 为运行版本，`installed` 为 profile 磁盘已安装版本（读不到/非法为 `''`），`hasUpdate` 与 `installed`（为空时回退 `current`）比较、严格更大才 true，`restartRequired` 实时推导为 `installed > current`，网络/HTTP/非法 manifest 等失败分支同样返回 `installed` 与 `restartRequired`（离线仍提示重启），永不抛错、版本串非法不抛错、仍不落盘任何重启状态（`pendingRestart` 不变量保持）。`settings-rpc.js` 删除「磁盘优先」的 `readLocalVersion` 覆盖，改为注入 `resolveProfileDir({ ctx })` + `readInstalledVersion(dir)`（目录不可解析/读取失败 → `''`），保留 `runUpdate` 后 `checker.invalidate()`。
- **设置页横幅三态与更新流程（`client/SettingsStatusBanners.tsx`、`client/RoleModelSettings.tsx`、`client/types.ts`，重建 `client/bundle.js`）**：`UpdateBanner` 在 `.easydev-page` 首个子元素的同一槽位（`data-testid="easydev-update-banner"` + `data-state`）渲染三态——`restart-required`（`restartRequired && installed`，优先级最高）「已安装版本 X，重启 DSH 生效」（无「直接更新」按钮、无命令行）；`up-to-date`（不落盘的本地标志）「插件已是最新版本，无需重复更新。」；`update-available` 维持原版本提示（当前=运行版本）+「直接更新」按钮 + 终端命令 + 失败行。`handleUpdate` 点更新后统一 `update/check { refresh: true }` 刷新（`updated` 不再写普通 notice「插件已更新，必须重启 DSH，新版本才会生效。」，重启提示由横幅承担；`up-to-date` 不再写普通 notice，改设本地 `upToDate` 标志交给横幅，新一轮更新开始时清掉、`restartRequired` 优先；刷新 check 失败/异常保留已有 `update` 状态且不误报更新失败），保留 `updateError` 横幅内展示、按钮恢复与 `updateBusyRef` 并发锁。
- **测试（红→绿）**：`tests/update-check.test.mjs` 按新结果形状补齐断言并新增 installed 驱动 `hasUpdate`/`restartRequired`、离线仍提示重启、installed 读不到/非法/抛错回退 `current`、profile 磁盘更新后 `current` 不变 / `installed` 变化 / `restartRequired` 翻转 / manifest 更高时 `hasUpdate` 仍 true 的 applied 用例与 `no persisted restart state` 断言；`tests/browser/harness.mjs` 的 `updateState` 支持 `installed`/`restartRequired` 并复刻 Host 语义在 `runUpdate` 后重算；`tests/browser/ui.test.mjs` 按新文案/新位置重写横幅三态、无按钮/无命令行、reload 仍显示重启横幅、up-to-date 横幅位与失败用例；`tests/settings-rpc.test.mjs` 同步 `update/check` 返回形状。`node --test tests/update-check.test.mjs` 改前 **8 fail / 4 pass** → 改后 **12/12** 通过；`tests/browser/ui.test.mjs` 更新用例在旧 `client/bundle.js` 上 **5/5 fail** → 重建后 **5/5** 通过；`npm test` **592/592** 通过、`npm run test:browser` **20/20** 通过、`npm run check:client` 通过。
- **文档 / 版本**：`README.md`、`DETAIL.md`、`SpecDesign.md` 校准「当前=运行版本」、`update/check` 新字段语义与横幅三态文案/放置；`package.json`（0.44.6→0.44.7）、`package-lock.json`、`README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.44.6 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.5→0.44.6。仅一处提示文案调整，RPC/更新流程/工具集/配置 schema/规则与权限面均不变。

- **up-to-date 提示文案（`client/RoleModelSettings.tsx`、`client/types.ts`，重建 `client/bundle.js`）**：点「直接更新」但版本未变化时的提示由「插件已是最新版本，无需重启。」改为「插件已是最新版本，无需重复更新。」；`updated` 成功提示「插件已更新，必须重启 DSH，新版本才会生效。」、失败提示与横幅文案均不变。
- **测试 / 文档 / 版本**：`tests/browser/ui.test.mjs` up-to-date 用例断言改为新文案；`README.md`、`DETAIL.md`、`SpecDesign.md` 同步新文案；`package.json`（0.44.5→0.44.6）、`package-lock.json`、`README.md` 与 `SpecDesign.md` 版本同步。`npm test`、`npm run check:client`、`npm run test:browser` 通过。

## 0.44.5 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.4→0.44.5。设置页一键更新简化为「跑一次终端命令 + 成功后提示必须重启 DSH」，移除 0.44.4 的 `pendingRestart` 持久重启状态与相关文案；工具集、配置 schema、规则与权限面均不变。

- **一键更新简化并对齐 EasyDSH 0.15.2（`plugin/lib/update-run.js`、`plugin/settings-rpc.js`、`client/SettingsStatusBanners.tsx`、`client/RoleModelSettings.tsx`、`client/types.ts`、`client/styles.ts`、`scripts/easydev-update.mjs`，重建 `client/bundle.js`）**：`update/run` 只做一次与终端 `dsh plugin --profile desktop exec easydev-update` 等价的更新（pnpm update + 新版 `easydev-sync --apply`），返回 `{ status: 'updated' | 'up-to-date', before, after }`；移除 Host 进程内存的 `pendingRestart` 状态、`decorateCheck`/`getPendingRestart`、重复更新的 `restart-required` 拒绝，以及前端持久重启提示分支与 `.easydev-restart-notice` 样式（Host 仅保留进程内 `inFlight` 锁防并发）。横幅文案对齐 EasyDSH：「EasyDev 有新版本 X（当前 Y），在终端运行下面命令获取更新：」+ 末行可整行复制的终端命令，右侧按钮「直接更新」（更新中「正在更新插件…」并禁用）；成功后收起横幅并提示「插件已更新，必须重启 DSH，新版本才会生效。」，已是最新时收起横幅并提示「插件已是最新版本，无需重启。」；失败仍在横幅内显示 Host 错误并可重试；CLI 输出保持「必须重启 DSH，新版本才会生效。」。
- **去除「热更新」表述（`client/RoleModelSettings.tsx`、`README.md`、`DETAIL.md`、`SpecDesign.md`、`skills/easydev/README.md`、`skills/easydev/references/environment.md`、`roles.md`、`plugin/role-delegation.js` 注释）**：配置卡说明句改为「保存后立即应用到当前 Host，不撤除正在运行的子代理限制」；保存成功提示改为「配置已保存，已应用到当前 Host，后续派发即用新配置」；未持久化告警改为「重启 DSH 后不会保留」；文档统一表述为「保存后对后续派发生效（不重启插件；只有插件版本更新才必须重启 DSH）」。
- **`update/check` 版本读取源修正（`plugin/settings-rpc.js`）**：`createUpdateChecker` 注入 `readLocalVersion`，优先读取 profile 磁盘上 `node_modules/@local/easydev/package.json` 的版本（读不到时回退加载包的 `PACKAGE_ROOT/package.json`），修复 pnpm isolated 布局更新后刷新页面仍读到旧 `PACKAGE_ROOT` 版本、更新横幅重现的问题；`tests/update-check.test.mjs` 新增模拟包目录切换用例。
- **测试**：`tests/update-run.test.mjs` 去掉 pendingRestart/decorateCheck/重复更新拒绝断言并改断言 `{ status, before, after }`；`tests/update-check.test.mjs` 改为断言 `update/check` 不带任何持久重启状态并新增 profile 读盘版本用例；`tests/settings-rpc.test.mjs`、`tests/browser/harness.mjs` 同步新返回结构（更新成功后 `update/check` 读到磁盘新版本）；`tests/browser/ui.test.mjs` 断言横幅文案与按钮对齐 EasyDSH、点击后仅出现「插件已更新，必须重启 DSH，新版本才会生效。」提示且刷新后不保留，并新增 up-to-date 提示用例；`npm test` **590/590** 通过、`npm run check:client` 通过、`npm run test:browser` **19/19** 通过。
- **文档 / 版本**：`README.md`、`DETAIL.md`、`SpecDesign.md` 校准为「直接更新 = 终端命令一次，成功后提示必须重启 DSH」；`package.json`（0.44.4→0.44.5）、`package-lock.json`、`README.md` 与 `SpecDesign.md` 版本同步。

## 0.44.4 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.3→0.44.4。工具集、配置 schema、规则与权限面不变；新增设置页「一键更新到 X」与持久重启提示，配套 EasyDSH 0.15.1 的「自写插件」列表排除 `@local/easydev`，由 EasyDev 自己的页面独立管理更新提醒。真实起因：EasyDev 通过 DSH 会话预设加载（HMR 报 `unmanaged-plugin`），经 EasyDSH 通用热重载更新后虽然磁盘已是新版，但 Host 进程仍运行旧模块，且旧版页面只提示「在终端运行 easydev-update」、不持续提示重启，容易误以为刷新页面即可生效。

- **Host 更新执行器与持久状态（`plugin/lib/update-run.js`、`plugin/settings-rpc.js`、`plugin/lib/update-check.js`）**：新增 `createProfileUpdater` 与 owner-only RPC `update/run`（空对象请求体校验；非 owner 仍拒绝）。解析 profile（`profileContext.dir` → 模块路径 → 宿主 cwd → `$DSH_HOME/profiles/desktop`）与 DSH 随附 bundled pnpm，以 `package.json.lock` 与 `.plugin-manager/run.json` 护栏串行调用已安装的 `scripts/easydev-update.mjs`（复用与 CLI 相同的流程：`pnpm update @local/easydev` 后用新版 `easydev-sync --apply` 同步规则），设置 `ELECTRON_RUN_AS_NODE=1` 与 `npm_execpath`，带 180s 超时与进程组终止，不触发 `hmr.reconcileProfile()`、不调用 `pluginManager.updateBundle`。版本变化后仅在 Host 进程内存（`globalThis[Symbol.for('easydev.updateState')]`）记录 `pendingRestart: { from, to, updatedAt }`，由 `update/check` 每次附带（包括离线/检查失败结果）；`update/run` 结束（成功或失败）后使 checker 缓存失效，DSH 重启后内存清空、提示自然消失。重复更新（进行中或已待重启）拒绝并释放 `inFlight`，失败/超时保留错误明细。
- **设置页更新横幅与持久重启提示（`client/RoleModelSettings.tsx`、`client/SettingsStatusBanners.tsx`、`client/types.ts`、`client/index.tsx`、`client/styles.ts`、重建 `client/bundle.js`）**：`HostSettingsRpcClient` 新增 `runUpdate()`；有新版时横幅提供「更新到 X」主按钮（更新中显示「正在更新…」并禁用，点击由 ref + state 双重防重入），保留可复制的终端命令 `dsh plugin --profile desktop exec easydev-update` 作为备选；失败时在横幅内显示 Host 错误并恢复可点击；更新成功后切换为持久 `role="alert"` 展示「EasyDev 已更新至 X，请重启 DSH 使新版本生效」，跨页面刷新/切换一直保留直到 DSH 重启。`scripts/easydev-update.mjs` 在版本变化后也打印同一重启提示。
- **测试与验证**：新增 `tests/update-run.test.mjs`（成功更新/持久提示/重复更新拒绝、up-to-date 不设提示、失败清理锁与状态、profile 锁占用拒绝、profile/pnpm 解析）；扩充 `tests/settings-rpc.test.mjs`（`update/run` owner-only/参数校验/不可用降级）、`tests/update-check.test.mjs`（`apply` 在离线检查下仍附带 `pendingRestart`，清空后消失）、`tests/client-contract.test.mjs`、`tests/easydev-update.test.mjs`、`tests/browser/harness.mjs` 与 `tests/browser/ui.test.mjs`（真实点击更新按钮→持久提示→刷新/切换保留、失败恢复可重试）。`npm test` **589/589** 通过，`npm run check:client` 通过，`node --test tests/browser/ui.test.mjs` **18/18** 通过。独立 `delegate_review(stage:"dev")` 因当前 Host 报 `domain 'easydev' is already open` 未能执行，本轮为自查（非独立）。
- **文档 / 版本**：`README.md`、`DETAIL.md`、`SpecDesign.md` 校准为一键更新与持久重启提示语义；`package.json`（0.44.3→0.44.4）、`package-lock.json`、`README.md` 与 `SpecDesign.md` 版本同步。配套 EasyDSH 0.15.1 已同步将其「自写插件」列表与更新白名单排除 `@local/easydev`。

## 0.44.3 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.2→0.44.3。无工具移除、无工具 JSON schema / 配置 schema / RPC 契约或宿主严格 `value` schema 变更；新增 DSH 子代理瞬时服务/网关故障的有界恢复闭环（与空回复共享 1/1 恢复预算），并补齐 Cloudflare 52x、Open Design `400 [code=upstream_error]` 与 Open Code Go / Open Design 429/配额/限流文案的故障分类与路由熔断。真实起因：Open Design 源站异常经 Cloudflare 返回 521/523（`code: SERVER`、`Retry-After: 120`），宿主 `llm-retry` 因 `Retry-After` 超过默认 `maxDelayMs`（10s）零重试直接失败，EasyDev 的 5xx 正则（仅 `50[0234]`）与空回复恢复均未覆盖，子代理直接停死。

- **P1 机制 · `provider_transient` 有界恢复与共享预算（`plugin/lib/dsh-subagent-provider.js`、`state-store.js`、`role-delegation.js`、`lib/unified-control.js`、`cordis.patch.yml`）**：`failureKind` 扩展为 `'empty_reply' | 'provider_transient'`（`completed` 与 `aborted`/`interrupted`/`canceled`/`cancelled`/`user`/`max_turns`/`max_tokens` 恒为 `null`；`empty_reply` 优先；429/QUOTA/4xx 不在 `provider_transient` 内），返回并持久化辅助字段 `retryAfterMs`（`active`/`completed` 清除）与 `httpStatus`。`provider_transient` 命中 `500/502/503/504`、`520–526`、`SERVER`/`TIMEOUT`/`TRANSPORT`/`STREAM_CLOSED` 精确码或 Open Design `[code=upstream_error]`（即使 `errorCode` 为 `INVALID_REQUEST`），与 `empty_reply` **共享** `emptyReplyRecoveries` 计数（1/1 上限，跨 `failed`/`active`/重启保留，仅 `completed` 清零）。恢复通知对所有角色（含 `dev`）统一提示基于已有上下文「继续完成原任务」（不套用空回复 `dev` 的「仅汇总/禁止再修改文件」），恢复 `send_message` 在宿主 `next()` 前执行可中止短退避（默认 15s，范围 5–30s，由 `retryAfterMs` 截断）；满槽/`WRITESET_CONFLICT`/宿主拒绝不扣额度且照常释放预留。通知与 `list_agents` 只拼经 `/^[A-Za-z0-9_-]{1,40}$/` 消毒的 `errorCode`，不拼原始 `errorMessage`；`list_agents` 非 `running` 行对 `provider_transient` 追加 `providerError=<code>, recovery=<n>/1[, exhausted]`（`empty_reply` 的 `emptyReply=` 与原提示文案逐字不变，宿主 `value` schema 与 `status` 枚举不变）。persona 恢复条款同步覆盖 `providerError=`（解码后 2,988 B，≤3,000 B，既有锚点保留）。
- **P1 机制 · 5xx、Open Design 400 与配额/限流分类与熔断（`plugin/lib/model-router.js`、`route-breaker.js`、`role-delegation.js`）**：`FAILOVER_PATTERNS` 补 `500/502/503/504` + `520–526`、独立 `SERVER` 码行（`/^server$/mu`）、`connection...refused`、`[code=upstream_error]` 与共享导出 `QUOTA_RATE_LIMIT_RE`（覆盖 `429`、`quota`、`rate limit`、`usage limit`/`GoUsageLimitError`/`FreeUsageLimitError`、`insufficient`、`too many requests`/`too many concurrent`、`concurrency limit`、`available balance`、`out of budget/credits`、`balance exhausted`；刻意不含裸 `limit reached` 避免误伤上下文/token 上限）。`route-breaker` 复用 `QUOTA_RATE_LIMIT_RE` 作 `rate_limit` 分档（**1 次失败即冷却**默认 60s 或截断在 1s–300s 的 `Retry-After`/`providerRetryAfterMs`，替代原需 2 次才冷却的 `transient` 档误归）；`transient` 档 `Retry-After` 只延长不缩短 30s/90s 基础冷却；`onDshSettled` 透传正有限 `retryAfterMs` 并把 `max_tokens` 加入 `NON_BREAKER_DSH_STOP_REASONS`。`NON_FAILOVER_CODES` 黑名单优先级不变；429/`QUOTA` 只做熔断冷却（作用域仍为 `provider: "auto"` 候选池），不在子代理侧做 `send_message` 重试。
- **测试与独立审查（红→绿证据）**：`tests/model-router.test.mjs` 与 `tests/role-delegation.test.mjs` 新增故障分类、熔断分档/截断与端到端恢复用例（含三种 523 载荷形态、`dev` 非汇总续做与额度扣减边界、共享预算 1/1 耗尽、`provider:'auto'` 冷却切换候选、`400 [code=upstream_error]` 恢复与普通 400 不误判），并将原「5xx 不分类」边界断言更新为「503 归 `provider_transient`、400/401 不恢复」。两轮实施均先红后绿，完整 `npm test` **582/582** 通过（0 skipped/failed）；两轮独立开发审查（`delegate_review(stage:"dev")`）均裁定 `approve`（首轮 1 条规格外 P3 记残余边界，次轮 0 findings）。
- **刻意省略与文档 / 版本**：不做异步结算后的跨模型自动重派，不做 429/QUOTA 的子代理重试、401/403 `AUTH` 熔断与纯 errno 恢复；未改 `client/**`（无需重建 `client/bundle.js`）与 `rules/**`。`SpecDesign.md`、`skills/easydev/references/engineering.md`、根 `README.md`（熔断与 DSH 子代理恢复说明）就地校准；`package.json`（0.44.2→0.44.3）、`package-lock.json`、根 `README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.44.2 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.1→0.44.2。无工具移除、无工具 JSON schema / 配置 schema / RPC 契约或运行时代码变更；在全局规则、常驻人设与排障手册中补齐「先查成熟方案」触发节点（新能力定方案前与缺陷复修前），并补充结构性契约断言。

- **全局规则（`rules/base.md` §1，同步生成物 `rules/AGENTS.md`，10,122 B）**：保留原有调研/3 次暂停条款不动，紧随其后新增「**先查成熟方案**」条款（涉密/禁外发仓与仓内既有模式局部复用豁免）：① 新能力或新机制，定方案前调研；② 同一缺陷的上次修复经复验或用户反馈仍未解决（含复发、A↔B 回归；本轮笔误与红测迭代不计），再改代码前先列原症状、已试改法与失败证据，再调研同类根因与成熟解法；动手前用一两句交代采纳/不采纳什么、与上次改法有何不同；查无依据则先补复现或观测证据，不换个猜想盲改；开发子代理遇 ② 回报主代理。保持工具无关。
- **常驻人设（`cordis.patch.yml`）**：收紧 `Research-before-design & proactive web lookup` 非锚点措辞，同时覆盖 `new features/`delegate_design`` 与 `before re-fixing a defect`，解码后 2,971 B（≤3,000 B 上限，余量 29 B）。
- **排障手册与契约测试（`skills/easydev/references/debug.md`、`tests/client-contract.test.mjs`）**：`debug.md`「根因排障」末尾追加单源引用「复修同一缺陷先过 `AGENTS.md` §1『先查成熟方案』」；`client-contract.test.mjs` 补充对应结构锚点断言。
- **版本**：`package.json`（0.44.1→0.44.2）、`package-lock.json`、根 `README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.44.1 更新说明（2026-12-30）

按小版本（修订）升级：`@local/easydev` 0.44.0→0.44.1。无工具移除、无工具 JSON schema / 配置 schema / RPC 契约或运行时代码变更；在全局「问句先答」规则中补充关键前提核验条款。

- **全局规则（`rules/base.md` §1，同步生成物 `rules/AGENTS.md`，9,536 B）**：在「**问句先答**」内新增一句「用户提方案或问可行性时，先核对其依赖的关键前提；不成立则首段直接指出，无问题不硬凑。」保持工具无关，不改动 `review-bar.md` 与 `agy` 模板。
- **版本**：`package.json`（0.44.0→0.44.1）、`package-lock.json`、根 `README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.44.0 更新说明（2026-12-30）

按中版本升级：`@local/easydev` 0.43.0→0.44.0（0.43.1 未发布，其规则改向与本次机制修复合并发布）。无工具移除、无工具 JSON schema / 配置 schema / RPC 契约变更、除本次 P1 机制外无运行时代码变更；**补齐「问句先答」回应顺序与行动判据**——真实事故是在途 `wait_agent` 期间用户插问被工具调用挤掉（助手零正文直接调工具），且本版首稿的「咨询/改动/混合」**三态审批门按句式分类在中文里不稳**（「能不能把 timeout 从 60 改成 120？」这类礼貌请求被判「混合→先确认」多一轮，「这为什么坏了？」被判「咨询→不动手」而用户其实要修），也与 `rules/base.md` §1「任务明确直接做」、`clarify.md`「其余按惯例或低成本可逆默认值推进」冲突；同时「不派子代理」误伤 `delegate_scout` / `delegate_research` 只读通道。改向为**两条正交规则**：① 回应顺序不变量（含提问的消息先出可见正文再调工具，含在途 `wait_agent`）；② 单一行动授权判据（有无具体且低代价可逆的改动目标）。纯提示词规则 + 结构化契约回归守卫，机制层不做问句检测或硬拦截。

- **P0 规则文本 · 全局常驻硬约束（`rules/base.md` §1，生成物 `rules/AGENTS.md` 由 `npm run compose-rules` 重生成）**：把本版首稿的「**问句先答**」整条重写——用户消息含提问（问原因、问可行性、问现状或报障）时，先在**可见正文首段**直答结论与依据，禁止零正文直接调工具（可执行的输出格式约束，取代首稿「禁止用『正在调用工具』状态盖过提问」这类模型碰不到的前端渲染约束）；在途任务等待期间收到提问，同样先正文直答再续跑；无具体改动目标，或目标不明、涉公共契约与架构取舍、高代价不可逆时只答不改（不改代码、不派写入代理、不建实施清单、不跑全量检查；核实现状与根因所需的只读读取与只读调研不在此限），答完给下一步选项；具体且低代价可逆的请求（如「能不能把 A 改成 B？」）同轮首段直答后直接按正常分派/分流实施。该条随 `~/.dsh/AGENTS.md` 每轮常驻注入，保持工具无关（不含 `delegate_*` / `wait_agent` / `easydev_todo` 等工具名）。
- **P0 规则文本 · 常驻 persona 在途例外（`cordis.patch.yml`）**：在 `wait_agent` 统一控制面那条 bullet 的回收指令（collect it with `wait_agent` until `terminal:true` (never dispatch a second run);）之后紧接补一句英文「Answer any mid-flight user question in text before resuming `wait_agent`.」，把真实事故链路（在途等待期间用户插问）落到**常驻层**，而非唯一的懒加载 `triage.md`。为腾出字节精简两处冗余英文：首句由「You are a helpful software engineer assistant operating in EasyDev full-stack mode.」改为「You are a software engineer assistant in EasyDev full-stack mode.」（−18 B）；控制面括号句去掉 `BOTH` / `subagents` / `the returned` / `waits` 等冗余词，改为 for DSH and `agy` runs (pass `agentId`/`runId`/`name`; omit `timeout_ms` or use `180000`–`300000` for long `design`/`review`)（−38 B），合计 −56 B，新增句 +74 B，**node 实测解码后 persona 2,955 B → 2,973 B**（仍 ≤3,000 B，余量 27 B，上限未上调）；既有锚点语句（`delegated subagent`、`[easydev_recovery]`、`emptyReply=`、`workflow.maxActiveShards` is an upper bound、`W>=2` parallel `dev` shards、`BEFORE calling wait_agent`、`delegate_review` with stage: "dev" is REQUIRED before reporting completion、`blockedQuestions`、`NOT converged`）逐条保留。
- **P0 规则文本 · 入口去重指针与单一来源（`skills/easydev/SKILL.md`、`skills/easydev/references/triage.md`）**：`SKILL.md`「入口与任务分流」的「开局先判意图…」整行替换为 1 行去重指针（提问先在可见正文首段直答再调工具、含在途 `wait_agent`；无具体低风险改动目标则只答不改；具体可逆的礼貌请求同轮先答后按分流实施；链接 `triage.md#意图判定`），不再重复三态定义；`triage.md` 的 `## 意图判定` 小节整节重写为该主题**单一来源**，去掉三态审批门，改为两条正交规则（**回应顺序（无条件）**、**行动授权（单一判据：有无具体且低代价可逆的改动目标）**），并重排判例（「为什么不能包在 EasyDev 里？」「现在为什么不支持 X？」→ 只答不改；「这为什么坏了？」→ 先答已知线索 + 只读排障、未获授权不改码；「能不能把 timeout 默认值从 60s 改成 120s？」→ 同轮先答后直接实施；「能不能加个开关？」「能不能改成随包发布？」「要不要重构一下？」→ 先答可行性与取舍再用选项式澄清确认）。「只答不改」收窄为「不改代码、不派写入代理、不建实施清单、不跑全量检查」，**恢复 `delegate_scout` / `delegate_research` 只读查证与 `debug.md#根因排障` 排障通道**（需核实未知事实或根因时允许只读读取与只读调研/侦察，仍须先交代已知线索再查）。
- **P0 契约回归测试（`tests/client-contract.test.mjs`）**：本版首稿的 `question-first intent gate across composed rules, skill and triage` 重写为结构化守卫 `question-first response order and action gate across composed rules, persona, skill and triage`——删掉锁死中文散文措辞的断言（`纯咨询不动手`、`禁止把问句当任务直接开工`、`未获明确改动指令不动手`、`未获明确改动指令不改代码`、三态标题 `**咨询**`/`**改动**`/`**混合**`、`## 意图判定` 先于 `## 分流判定` 的段落顺序断言），改为覆盖真实结构契约：`rules/base.md` 与生成物 `rules/AGENTS.md` 的核心不变量锚点（`**问句先答**`、`禁止零正文直接调工具`、`在途任务等待期间收到提问`）；`rules/base.md` 保持工具无关（`wait_agent` / `delegate_review` / `delegate_research` / `easydev_todo` 均不出现）；persona 解码后 ≤3,000 B 且在途先答条款与 `wait_agent` 回收指令同处同一条 bullet；`SKILL.md` 含 `[意图判定](references/triage.md#意图判定)`、`triage.md` 的 `## 意图判定` 小节含「回应顺序」「行动授权」两条规则且保留 `delegate_scout` / `delegate_research` 只读通道。用例注释写明为何不再断言散文子串（提示词遵循率不由静态单测背书）；既有断言零删改。
- **P1 机制 · 推理档位能力感知降级（`plugin/lib/model-catalog.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/role-delegation.js`、`plugin/lib/audit-log.js`）**：修掉「用户显式保存了某推理档位、而路由首条候选模型并未声明该档位时，派发直接失败且从不尝试后续候选」的缺陷——宿主抛 `UNSUPPORTED_REASONING_EFFORT` 既不命中 `FAILOVER_PATTERNS` 也不在 `NON_FAILOVER_CODES`，`isFailoverError` 为假，于是 `attempts: 1`、`failoverCount: 0` 直接返回（`designReview` / `standaloneReview` 已实证同因）。① 新增窄查询 `resolveDshReasoningSupport({ provider, model, catalog })`（导出并挂到 `easydevService`，与 `listModels` 同级，供 DI/测试桩掉）：返回 `{ known, source, efforts, defaultEffort }`；**只有权威来源**（`modelController.catalog()` 归一化后的 `reasoningEfforts[]` / `defaultReasoningEffort`）且目录条目存在时 `known` 才为 true，此时 `efforts` 为空即判「不支持」；走回退路径（`llm` 注册表、legacy `modelCatalog` 垫片）返回 `source: 'catalog_fallback'`、`known: false`（**fail-open，不擅自丢档位**）；`inherit` / 目录读失败 / 抛错一律 `known: false`，不向上冒泡异常。② 派发侧在授权预检之后、`buildDshAgentOptions` 之前做单一决策：`reasoningEffort === 'inherit'` 不动；`known === true` 且声明档位不含所配档位（含「声明为空」这一 eco 形态）→ 降级，`defaultEffort` 同时满足「在合法 `EFFORTS` 枚举内、属于该模型实际声明的 `efforts`、且不等于当前值」才用它，否则置 `'inherit'`（复用既有「inherit 即省略」语义，宿主沿用适配器默认；目录自相矛盾时不会派发一个不被接受的档位）；`known === false` 且 model 命中 eco 变体命名（兜底启发式，仅独立段 `-eco`，如 `…-flash-eco`、`…-eco-1214`，不匹配 `economic` 之类子串）→ 同样降级；其余（`known: false` 且非 eco）→ 原样透传。**目录的正向信号优先**：权威目录声明该 eco 模型支持所配档位时不降级。③ 留痕：派发回执新增可选字段 `reasoningEffortDegraded: { requested, effective, reason, model, notice }`（`reason` ∈ `catalog_no_efforts` / `catalog_missing_efforts` / `eco_variant_fallback`）；审计侧**同一条** dispatch 事件由 `plugin/role-delegation.js` 的 `recordDispatchSuccess` 合并写入（四键 `requested` / `effective` / `reason` / `model`、无 `notice`；与 `preDevSnapshot` 同一行），不再二次记账——同一次派发只落一条 `dispatch` 事件（`plugin/lib/audit-log.js` 的 `sanitizeDispatchEvent` 按 additive 白名单保留该字段并按 32/32/40/200 截断，字段缺失时事件不增键），并同时写一条 `logger.warn`；文案一句话说明「模型 <model> 未声明推理档位，已按默认档位派发（未自动切候选）」。**不自动切候选、不改错误码、不改 `FAILOVER_PATTERNS` / `NON_FAILOVER_CODES`（把该错误加进 failover 会把健康模型打进冷却）、不改工具 JSON schema、不改 config schema 与 RPC 契约。** 用户侧已保存的 `high` 无需手工改，降级后即可派发；如需满档，建议把路由首条换成声明支持 `high` 的模型（第二候选 `…/kimi-k3.2-flash` 本就可跑通）。
- **文档校准**：`README.md` §3 该条改标为「先答后做（提示词约定）」——诚实标注为提示词约定，不再暗示机制强制；`SpecDesign.md` §4.1 Told 第 5 项改为「问句先答与行动判据（正文先于工具、按有无具体低风险改动目标决定只答不改或先答后做）：单一来源 `skills/easydev/references/triage.md#意图判定`，常驻层全局 `AGENTS.md` §1 与 `cordis.patch.yml` persona 各落一条；机制层不做问句检测或硬拦截」；本次 P1 机制的降级口径同步写入 `skills/easydev/references/roles.md`、根 `README.md` 与 `SpecDesign.md` §3.1（含 fail-open 边界）。
- **未改项**：`plugin/**`（除本 P1 机制的四处改动——`plugin/lib/model-catalog.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/role-delegation.js` 与 `plugin/lib/audit-log.js` 的 additive 白名单——外无其他运行时代码变更：无 pre-execute 拦截、无轮次提示注入）、`client/**`（未重建 `client/bundle.js`）、工具 JSON schema、配置 schema、RPC 契约、`skills/easydev/references/{debug,clarify}.md`（仅在 `triage.md` 中引用；`roles.md` 已按上方校准新增 1 句）、`package.json` / `package-lock.json`（随本中版本 0.43.0→0.44.0 同步）。

## 0.43.0 更新说明（2026-12-30）

按中版本升级：`@local/easydev` 0.42.5→0.43.0。**待决策闭环**：P0 文本规则（persona + SKILL + `roles.md`）与 P1 机制（`wait_agent` 模型面 `[easydev_decision]` 提示 + 任务 Dock「待决策」派生状态与计数），把 `agy` 终态 `blockedQuestions` 从报表字段升级为阻塞状态；`blockedQuestions` 数据 schema、裁决生命周期、`nextRequiredStep` 与 `todo/get` 的 `summary` 均未改。

- **P1 机制 · `wait_agent` 决策提示（`plugin/lib/unified-control.js`）**：新增纯函数 `buildDecisionNotice(payload)` 与常量 `DECISION_NOTICE_MAX_RUNS=3` / `DECISION_NOTICE_MAX_QUESTIONS_PER_RUN=2` / `DECISION_NOTICE_QUESTION_MAX_CHARS=80` / `DECISION_NOTICE_MAX_CHARS=1200`。仅当 `exec.name === 'wait_agent'`、`result.isError !== true`、模型面载荷 `agyResults` 至少一个 run 的 `blockedQuestions` 非空时，在 `tools/post-execute` 写入的模型面 JSON 载荷追加 `decisionNotice`（`[easydev_decision] 本批 <runs> 个 run 存在待决策问题（共 <total> 条），未裁决前不得进入下一步或交付：<runId>/<role>：<question>…。<处置>`；处置尾句固定为「①可逆且等于该项 default、不动契约/可见行为/成本量级 → 自行裁决并 `send_message` 续聊原 run；②其余与进度同轮上呈用户（≤3 条、带 `[推荐]` 与未答默认）；③裁决留痕后再做 `nextRequiredStep` 或标 `done`」）。题目/角色名内连续空白折叠为单空格，单题超 80 字符截断加 `…`，每 run 最多 2 题、每批最多 3 个 run（超出折叠为 `等 n 条`，n 为完整条数），整条超 1200 字符截断加 `…`。注入键序为 `decisionNotice → dshRecoveryNotice → todoReminder`，与既有载荷统一走 `redactControlPayload` 脱敏；宿主严格 `value` 仍只有 `{ timedOut }`；无 `blockedQuestions`、DSH-only、`timedOut: true` 且无 `agyResults` 三类一律不注入。
- **P1 机制 · 任务投影与同步提醒（`plugin/lib/todo-manager.js`）**：`deriveDisplayState` 新增派生状态 `needs_decision`（判定顺序：`done` → `skipped` → `blocked` → `running` → **`completed` 且 `unresolvedDecisionCount > 0` → `needs_decision`** → `awaiting_review` → `shard_failed` → `in_progress` → `pending`）；`runs[]` 新增可选整数 `blockedQuestionCount`（来源持久化 `blockedQuestions.length`，仅 >0 时出现，不区分运行状态，不做字段级校验/截断）；item 投影新增 `unresolvedDecisionCount`（仅 `item.status` 非 `done`/`skipped`/`blocked` 且最新 run 为 `completed` 时取该 run 的 `blockedQuestionCount`，否则 `0`；`done` 项上的未裁决问题只经计数可审计，不推翻显式验收）。`[easydev_todo]` 同步提醒新增「待决策：<ids>」分桶并排首位（`待决策 → 待验收 → 分片失败 → 可能未同步`）。`todo/get` 的 `summary`、`easydev_todo` 工具 JSON schema/返回值、`blockedQuestions` schema 与 `nextRequiredStep` 均未改。
- **P1 客户端（`client/types.ts`、`client/TodoDock.tsx`、`client/styles.ts`，重建 `client/bundle.js`）**：`TodoRunSummary` 增可选 `blockedQuestionCount`，`TodoItemView.displayState` 增 `'needs_decision'` 并新增 `unresolvedDecisionCount: number`（`TodoSnapshot.summary` 未变）；Dock 状态文案新增「待决策」，状态点新增 `.easydev-todo-dock-dot--decision`（并入 14px 环几何组，琥珀色描边 `--dsw-alias-state-warn-primary`，保留 `::after` 28% 实心圆芯，区别于「待验收」空心环与「已阻塞/分片失败」实心红点）；折叠头部计数分段顺序变为 `已完成 / 待决策 / 待验收 / 进行中 / 已阻塞 / 分片失败 / 待处理 / 已跳过`（零计数省略、`\u2002·\u2002` 分隔不变）。
- **P0 规则文本（`cordis.patch.yml` persona、`skills/easydev/SKILL.md`、`skills/easydev/references/roles.md`）**：persona 解码后 2,705 → 2,955 B（仍在 3,000 B 预算内）末尾追加 1 条硬约束——终态带 `blockedQuestions`（或子代理报「需决策/停写待裁决」）即未收敛，须先裁决或上呈，再做 `nextRequiredStep`/续聊/标 `done`；`SKILL.md`「全程约束」新增 1 条；`roles.md` 在「角色共性约束」后新增 `## 待决策闭环`（收口检查 / 归属分流 / 顺序 / 留痕 / 子代理不向用户提问），作为 `agy` 与 DSH 双通道处置顺序的单一来源。
- **测试**（三文件既有断言零删改）：`tests/todo-progress.test.mjs` 新增 1 条端到端用例（`needs_decision` / `unresolvedDecisionCount` / `runs[].blockedQuestionCount`、同步提醒「待决策：t1」排在「待验收」之前、续聊收敛回落 `awaiting_review` 且历史 run 保留审计计数、失败后继 run 优先 `shard_failed`）；`tests/role-delegation.test.mjs` 新增 1 条 `decisionNotice` 回归（注入文本以 `[easydev_decision]` 开头并含 runId/role/问题、空白折叠、80 字符截断、每 run >2 题与 >3 run 折叠、键序 `decisionNotice` 在 `todoReminder` 之前、`value` 仍为 `{ timedOut }`、三类不注入）；`tests/browser/ui.test.mjs` 夹具补 `unresolvedDecisionCount: 0`，Dock 用例追加 `needs_decision` 项（行 `aria-label`/`title` 为「待决策」、`--decision` 标记类）与折叠头部分段顺序断言（`已完成 → 待决策 → 待验收`）。
- **文档 / 版本**：`README.md` 当前版本与任务 Dock 说明同步（待决策分段顺序与琥珀色带芯环）；`SpecDesign.md` §3.3 补 `decisionNotice`/`[easydev_decision]` 触发条件、截断与键序，§3.6 补 `runs[].blockedQuestionCount`、`needs_decision` 推导与 `unresolvedDecisionCount` 口径、待决策提醒分桶、Dock 分段与 `.easydev-todo-dock-dot--decision`，§4.1 校准「`blockedQuestions` 机制只负责送达与投影、处置执行属流程规则」分工；`package.json`（0.42.5→0.43.0）与 `package-lock.json`（顶层与 `packages[""]`）同步。未改 `plugin/lib/agy-provider.js`、`plugin/state-store.js`、`rules/**`、`skills/easydev/references/clarify.md`。

## 0.42.5 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.42.4→0.42.5。无工具移除、无工具 JSON schema 结构 / 配置 schema / RPC 契约变更，每轮常驻注入零新增文本；**更新提醒横幅文案改为「在终端运行下面命令获取更新」表述**，删除「更新方式不变，」。

- **更新提醒横幅（`client/SettingsStatusBanners.tsx`，重建 `client/bundle.js`）**：中文文案由「EasyDev 有新版本 X（当前 Y）。更新方式不变，在终端运行：」改为「EasyDev 有新版本 X（当前 Y），在终端运行下面命令获取更新：」；`<br />` 换行、独占末行且其后无标点、可整行复制的 `<code>dsh plugin --profile desktop exec easydev-update</code>` 与横幅位置/样式均未改。
- **测试（`tests/browser/ui.test.mjs`）**：横幅用例文案断言同步为「（当前 0.34.5），在终端运行下面命令获取更新：」+ 换行 + 命令，位置与几何断言未改。
- **文档 / 版本**：`README.md`、`SpecDesign.md` 同步「当前版本」；两处仅泛述「有新版本横幅提示」、未逐字引用该文案，无需校准；`package.json`（0.42.4→0.42.5）、`package-lock.json` 同步。

## 0.42.4 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.42.3→0.42.4。无工具移除、无工具 JSON schema 结构 / 配置 schema / RPC 契约变更，每轮常驻注入零新增文本；**审查自动 Diff 快照新增「基线已落后于 `HEAD`」信号**——同会话 `delegate_dev` 之后若 `HEAD` 被并发会话或手动提交推进，不再把这段无关提交静默算进本次改动范围；同时修正输入框上方任务 Dock 的进度口径（分片跑完待验收不再计入「进行中」）并为溢出列表补总数提示。

- **快照信号（`plugin/lib/git-snapshot.js`）**：基线取自 `preDevSnapshot` 且其 SHA ≠ 当前 `HEAD` 时附带 `baseAdvanced: true`（复用已捕获的 `headSha` 与 `effectiveBaseRef`，不新增 git 调用）；基线优先级（显式 `baseRef` > `preDevSnapshot` > `HEAD`）不变，显式 `baseRef` 与 `HEAD` 基线不标记。
- **回执与审查简报（`plugin/lib/agy-provider.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/lib/role-prompt.js`）**：仅当 `baseAdvanced` 为真时，派发回执 `reviewDiff` 透出 `{ baseAdvanced: true, head }`，审查 brief 基线行后追加一行「该基线之后 HEAD 已前进到 <head>；较基线多出的提交不属于本次改动范围，除非 brief 明确列为审查对象，请勿计入本次审查」；`HEAD` 未前进时回执与简报逐字节不变，工具描述、persona、常驻提示词未改。
- **测试（`tests/role-delegation.test.mjs`）**：`captureReviewDiffSnapshot` 用例新增 3 组断言（`preDevSnapshot` 过期标记、与 `HEAD` 一致不标记、显式 `baseRef` 不标记）；degraded 用例新增 brief 提示行有/无断言；Option A 端到端用例断言 DSH 回执与简报、agy 显式基线回执与简报均按预期。
- **文档 / 版本**：`SpecDesign.md` §3.1「自动只读 Diff 快照（方案 A）」同步该信号与零常驻开销口径；`package.json`（0.42.3→0.42.4）、`package-lock.json`、根 `README.md` 与 `SpecDesign.md` 的「当前版本」同步。
- **任务 Dock 进度口径与长列表提示（`client/TodoDock.tsx`、`client/styles.ts`、`client/bundle.js` 重建）**：头部进度计数改按投影 `displayState` 分桶——分片跑完待验收（`awaiting_review`）不再算作「进行中」，新增「待验收 / 分片失败 / 已跳过」分段（`skipped` 不再并入「已完成」，未知值回退「待处理」），与逐项状态点/环口径一致；分段顺序 `已完成 / 待验收 / 进行中 / 已阻塞 / 分片失败 / 待处理 / 已跳过`、零计数省略与 `\u2002·\u2002` 连接不变。展开列表沿用官方 180px 滚动上限，溢出时在列表下方显示一行「共 N 项 · 滚动查看全部」（`.easydev-todo-dock-more`，按 `scrollHeight - clientHeight > 1` 判定，展开/折叠/条数变化与 `ResizeObserver` 复测，折叠时不渲染、条数回落到不溢出即消失），修复 11 项清单只露 7 行、新增分片任务落在折叠线下被误判为「未写入」。
- **测试（`tests/browser/ui.test.mjs`）**：更新两条既有头部断言（新增待验收/分片失败/已跳过分段，`skipped` 不再并入已完成），几何用例补溢出提示文案与折叠后不渲染断言；新增 1 条长清单用例（2 已完成 + 5 待验收 + 4 待处理 → 头部不含「进行中」、提示「共 11 项 · 滚动查看全部」、滚到底部可见最新一项、下一轮 5s 轮询拿到缩短快照后提示消失）。
- **文档**：根 `README.md` 与 `SpecDesign.md` §3.6 同步 Dock 分段口径与溢出提示；`todo/get`、`summary`、工具 schema 与 RPC 契约未改。

## 0.42.3 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.42.2→0.42.3。无工具移除、无工具 JSON schema 结构 / 配置 schema / RPC 契约 / 运行时代码变更；**压缩每轮常驻注入的规则与工具说明文本并收敛到单一来源**（主会话常驻 EasyDev 注入 18,526 B → 9,852 B，约 −47%；DSH 子代理每轮同省 persona 的 6.0 KB；每次 `agy` 设计/审查派发再省 180 B），消除 persona ↔ 工具 schema ↔ 全局 `AGENTS.md` ↔ 运行时提示之间的互相复述。

- **persona（`cordis.patch.yml` `prefix`）8,738 B → 2,705 B**：只保留不加载 `easydev` 技能也须生效的硬约束与工具桥接句——子代理抑制（DSH 子代理以同一 `agentPreset: easydev` 启动，同享此段）、通用 `subagent` 缺席与五个 `delegate_*` 角色工具 + 禁经 `bash` 直启 `agy` CLI、四个控制工具统一驱动 DSH 与 `agy`（`wait_agent` 收至 `terminal:true`、`AGY_RUN_NOT_FOUND` 先查 `list_agents`、`nextRequiredStep` 必做）、`[easydev_recovery]`/`emptyReply=` 原样遵照且禁重派失败 `dev` 分片、`workflow.maxActiveShards` 为上限而非目标与 `W>=2` 并行 `dev` 分片在 `wait_agent` 前同轮派齐、`Follow easydev triage` 的 stage 三值路由与外部转贴复核不可替代（低风险豁免改引全局 `AGENTS.md` §1）、`Research-before-design` 与 `delegate_research` 唯一联网渠道（脱敏边界引全局 `AGENTS.md` §1 & §4）；删除 5 条 delegate 子项、4 条控制工具用法与宿主 `value` 字段说明、空回复分角色决策树、`easydev_get_config` 与 `easydev_todo` 整段（分别改由工具 schema 与运行时 `[easydev_recovery]`/`nextRequiredStep`/`todoReminder`/`CONCURRENCY_LIMIT_REACHED` 承载）、沙箱尾句。
- **工具定义文本收敛（`plugin/lib/delegation-boundary.js`，结构零改动）**：主会话 7 工具 9,788 B → 7,147 B（全 8 工具 11,628 B → 8,795 B，`easydev_todo` 3,173 B → 2,477 B，`delegate_*.todoId` 237 B → 59 B ×5）。`writeSet` 完整契约单一来源收敛到 `delegate_dev.writeSet`（`easydev_todo` 三处指向它并指向 `skills/easydev/references/roles.md`）；`stage` 路由收敛到 `delegate_review.stage`（两条锁定短语逐字保留）；`easydev_todo` 顶层 description 承接生命周期纪律（`init` ≥3 步、并行非 dev 独立 `todoId`、验收/审查通过后才标 `done`、交付前批量 `update` 清零）；各 `delegate_*` 顶层补齐角色职责 + `tools:` 清单；`easydev_git_read` 顶层与 `cwd` 精简。JSON schema 的 `name`/`required`/`properties` 键集合/`type`/`enum`/`minItems`/`maxItems`/`maxLength`/`minimum`/`maximum`/`output` 与 `execute` 转发全部未变。
- **`agy` 只读模板去重（`plugin/lib/role-prompt.js`、`plugin/lib/prompts/common-prompt.md`）**：删除 `READONLY_ACCESS_RULE` 中与 `common-web-search-intro` 重复的 `search_web` 可用性单句（−191 B），`common-web-search-intro` 首句改为 `for public, read-only sources`（+11 B）作为唯一 web 搜索权威；`browser/URL`、`download`、`MCP`、`orchestration/subagent` 禁令、非 shell 工具缺口句与 `read`/`search` 工作区边界句均原样保留。
- **测试（`tests/client-contract.test.mjs`、`tests/role-prompt.test.mjs`）**：新增 1 条常驻字节预算与单一来源守卫（persona ≤3,000 B、主会话 7 工具 ≤7,400 B、全 8 工具 ≤9,200 B、`easydev_todo` ≤2,500 B、`delegate_*.todoId` ≤80 B，并断言 persona 不再复述 `{ timedOut }`/`agyResults`/`easydev_get_config`/`PI_AI_ERROR`、`easydev_todo` 三处 `writeSet` 指向 `delegate_dev.writeSet`）；`role-prompt` 断言改为 `# Rules` / `# Web search` 分段校验（`# Rules` 不含 `search_web`、保留 5 条只读边界子句，`# Web search` 含 `public, read-only`），覆盖 design 与 3 个 review profile。
- **文档 / 版本**：`rules/**`（含生成物 `rules/AGENTS.md`）、`skills/easydev/references/**`、`review-bar.md`、运行时提示文本、`client/**` 均未改动（本次无对外行为、配置、RPC 或 schema 结构变化）；`package.json`（0.42.2→0.42.3）、`package-lock.json`、根 `README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.42.2 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.42.1→0.42.2。无工具移除、无配置 schema / RPC 契约变更（`easydev_todo` 与 `todo/get` 数据面不变）；**移除右侧会话面板的任务进度分区（`easydev-todo`），任务进度只在输入框上方 `conversation.input.dock` 的 Todo Dock 呈现**，消除同一清单在两处同时显示；`Agy 智能体` 侧栏分区与 DSH 原生「子智能体」面板保持不变。

- **客户端注册（`client/index.tsx`）**：移除 `conversation.session.panel.section` 的 `easydev-todo`（order 45）注册、`createTodoSection()` 与 `TodoProgressPanel` 导入；保留 `conversation.input.dock` 的 `easydev-todo-dock`（order 10）与 `conversation.session.panel.section` 的 `easydev-agy`（order 55）。
- **代码收敛（`client/TodoDock.tsx`，删除 `client/TodoProgressPanel.tsx` 与 `client/todo-snapshot.ts`）**：`TodoDock` 成为唯一 todo surface，原共享轮询 hook（5s、隐藏暂停/切回立即刷新、空列表仍轮询、in-flight/seq 防重入、失败保留旧快照）与 `displayState` 中文文案内联进 `TodoDock.tsx`；渲染结构/几何/外观/aria 不变；`client/styles.ts` 删除侧栏详细面板专用 `.easydev-todo*` 规则（保留 `.easydev-todo-dock*` 与 Agy 共用的 `.easydev-audit*`）；`client/bundle.js` 重建（176608→163605 字节）。
- **测试（`tests/browser/{harness,ui}.test.mjs`、`tests/client-contract.test.mjs`）**：浏览器回归删掉 4 条侧栏进度面板用例，补充 1 条 Todo Dock 守护用例（隐藏暂停/恢复立即刷新、瞬时 `todo/get` 失败保留现有卡片、切会话清空旧任务），共 15 条；harness 去掉旧 `todo` 面板映射；契约测试注册数 4→3、`session.panel.section` 2→1 并显式断言不存在 `easydev-todo` 注册，bundle 不含侧栏旧标记（`任务进度源不可用`/`easydev-todo-progress`/`easydev-todo-pill`）。
- **文档**（`SpecDesign.md`、`README.md`、`DETAIL.md`）：同步「任务进度只在输入框上方 Dock，侧边栏只保留 Agy 面板」、文件树与 §3.6；`Agy 智能体` 与 DSH 原生子智能体描述未变。
- **版本**：`package.json`（0.42.1→0.42.2）、`package-lock.json`、根 `README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.42.1 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.42.0→0.42.1。无工具移除、无配置 schema / RPC 契约变更；**清理存量规则体系的 8 处口径冲突/缺口与 6 组重复，纳入“因本次改动而失效的导入/变量随改动清理”，并收紧审查输出契约（仅 P0–P2 条件必填 `reachability`/`e2eImpact`、`category` 枚举）与空回复耗尽角色提示**。

- **全局规则与最小完整改动（`rules/base.md`、`rules/profile-fullstack.md`、`rules/AGENTS.md` 生成，8734 B）**：profile §5 补“因本次改动而失效的导入/变量随改动清理”；base §1 将前端页面验证的“有既有回归入口必跑并附结果、隔离端口、不得以纯单测替代”上移为全局强制项，并明确“仅要 debug 诊断结论”同属只读；base §4 补调研查询脱敏边界（仅通用技术问题，禁夹带私有代码、内部路径、业务机密或凭据）；调研触发句保持工具无关。
- **debug 与任务分流（`skills/easydev/SKILL.md`、`skills/easydev/README.md`、`skills/easydev/references/debug.md`、`triage.md`、`roles.md`、`SpecDesign.md`）**：debug 仅诊断时只读、只交根因/证据/修复建议，需修复或重构按实现任务走 quick/normal/full；`stage:"dev"` 统一为“本会话改动后的交付前审，含初审、阶段增量与终审”；同步根因排障与修复回归分段。
- **审查标准唯一来源（`skills/easydev/references/review-bar.md`、`design.md`、`review.md`、`audit.md`、`full.md`）**：设计阶段反膨胀例外纳入唯一来源 §1/§2/§3/§4/§5 闭环，按 P3 `category:"simplification"` 输出（不升 P0–P2、不阻断）；返回/输出/处置/报告口径同步，修正纯 P3 在 verdict 与输出侧被丢弃；P2 条件放行条件统一（含不改数据/状态语义、不引入新依赖、无未排除潜在 P0/P1）；历史问题静默只约束增量审，`standalone`/`audit` 被审存量即本次范围，P3 行同步限定；lean 审计不再单独“允许翻历史债”。
- **审查 schema 与提示词（`plugin/lib/prompts/review-prompt.md`、`review.schema.json`、`tests/review-bar.test.mjs`）**：删除模板内与 review-bar 重复的英文严重度/静默 rubric 与 verdict 条件清单，模板只保留证据、格式、`specScope`、unknowns 与字段/Verdict 映射；verdict `approve` 承接纯非阻断 P3（含设计反膨胀），`revise` 显式不因 P3-only 触发；schema `category` 增 8 类 + `simplification` 枚举，P0–P2 通过条件 `required` 强制 `reachability`/`e2eImpact`（P3 保留宽松）；新增设计反膨胀输出契约断言。
- **空回复耗尽角色分流（`plugin/lib/dsh-subagent-provider.js`、`cordis.patch.yml` persona、`skills/easydev/references/engineering.md`、`SpecDesign.md`）**：`1/1` 耗尽提示不再统一允许“主代理直接完成”；`dev` 保留核 diff/测试与 `delegate_review`，`scout` 可由主代理只读核对，审查/设计类至多再新起 1 次同角色独立分片、仍失败暂停交用户授权自查并标「自查（非独立）」，`research` 至多再新起 1 次 `delegate_research`、仍失败暂停；`tests/role-delegation.test.mjs` 新增中间件级回归覆盖。
- **去重与契约单一来源（`skills/easydev/references/{roles,engineering,full,parallel,agy,environment,design,debug}.md`、`review.md`、`SKILL.md`）**：writeSet/红测/写集粒度契约收敛至 `roles.md#开发角色`（含 `change_manifest` 全量纳入、红测排除与同目录逐文件、bash 软约束核 diff、临时探针），其余文件只留阶段增量并链接；源码反证核查唯一判据收敛至 `engineering.md#处理审查反馈`；前端自动验证 base 为强制规范、engineering 只留入口样例/工具/`console.error`+`pageerror` 增量；agy 配置形状与环境控制面收敛至 `environment.md`/`agy.md` 各单一来源；docs 清理外部复核、低风险豁免、联网调研触发与脱敏的重复复述。
- **账本预算参数（`skills/easydev/references/full.md`、`triage.md`、`environment.md`）**：full 与 triage 建账命令补 `--d-max <defaultDesignRounds>` / `--r-max <defaultReviewRounds>`，与非默认 workflow 预算一致（`ledger.py` 默认值不变）。
- **测试**：`npm test` 564/564 通过；Python ledger 测试 7/7 通过（隔离 `uv --with pytest`；系统 `python3` 未安装 pytest）；`node scripts/compose-rules.mjs --check`、`npm run check:client`、`git diff --check` 通过。新增空回复耗尽角色提示回归与设计反膨胀/verdict 静态契约断言。
- **版本**：`package.json`（0.42.0→0.42.1）、`package-lock.json`、根 `README.md` 与 `SpecDesign.md` 的「当前版本」同步。

## 0.42.0 更新说明（2026-12-29）

按中版本升级：`@local/easydev` 0.41.2→0.42.0。**新增对话输入框上方任务 Todo Dock（复用 DSH 官方 `conversation.input.dock` 位置与外观），最低 DSH 版本提升至 `>=0.4.0-rc.1`**；无工具移除、无配置 schema / RPC 契约破坏（继续以既有 KV 账本 + `/easydev` `todo/get` 为唯一真相源，不接入官方 `todo_write` / `todos` 投影）。

- **输入框上方紧凑 Dock（`client/TodoDock.tsx`，新文件）**：向 DSH 公开 list slot `conversation.input.dock` 注册 `easydev-todo-dock`（`order: 10`；官方 `TodoPanel` 为 `todo`/0、队列为 `queue`/20），位于输入框卡片上方；默认折叠，标题「任务」+ 清单图标 + 折叠箭头（`aria-expanded`），进度摘要 `已完成 / 进行中 / 已阻塞 / 待处理`（零计数省略、`\u2002·\u2002` 连接），展开后逐项一行只显示标题与状态标记（`displayState` 映射官方状态点/运行环：done 绿点、in_progress/running 旋转环、awaiting_review 琥珀环、blocked/shard_failed 红点、pending/skipped 灰点，`role="img"` 播报中文状态）；无 `sessionId`、快照未到、`available: false` 或清单为空时返回 `null`（不在输入框上方留空卡片或多余 flex 间距）。
- **共享轮询 hook（`client/todo-snapshot.ts`，新文件）**：把原 `TodoProgressPanel.tsx` 内联的可见性感知 5 秒轮询逻辑迁出为 `useTodoSnapshot(rpc, sessionId)` 并迁出 `displayStateLabel`；`TodoProgressPanel.tsx` 改为消费该 hook，DOM/class/文案/aria/轮询语义零变化。两个 surface 读同一份 `/easydev` `todo/get` 快照，但各自独立定时器（同时挂载时每 5 秒各发一次本地 RPC）。
- **样式与依赖（`client/styles.ts`、`client/index.tsx`、`package.json`）**：新增 `.easydev-todo-dock*` 样式逐项对照官方 `TodoPanel.module.css` 复刻几何/表面（`--dsh-composer-*` 宽度/居中 token、`--dsw-*` 圆角/菜单表面/阴影/描边/滚动条 token，全部带 fallback；body `6px 12px`、header `gap: 10px`、列表 `max-height: 180px` 滚动、单行 ellipsis、focus-visible、`prefers-reduced-motion` 停旋转）；`client/index.tsx` 新增 `createTodoDockSection` 与 `slots.inject('conversation.input.dock', ...)` 注册，原侧栏两条 `conversation.session.panel.section` 不变；`package.json` `dsh.client.inject` 增补 `@deepseek-ai/dsh-client-ui-conversation`；`client/bundle.js` 重建（176608 字节）。
- **DSH 最低版本提升**：`engines.dsh`、`package-lock.json`、根 `README.md`、`SpecDesign.md` 与 `scripts/sdk-smoke.mjs` 提示统一为 `>=0.4.0-rc.1`（新 dock 依赖该版本存在的 `conversation.input.dock` slot 契约与官方 token；`tests/presets-config.test.mjs` 下限断言同步）。
- **测试（`tests/browser/ui.test.mjs`、`tests/browser/harness.mjs`、`tests/client-contract.test.mjs`、`tests/presets-config.test.mjs`）**：新增 2 条浏览器回归（空态隐藏/5s 轮询出现/`available:false` 隐藏；默认折叠+展开、7 种状态点/环标签、宽度随 `--dsh-composer-*` token 公式（含改 token 与窄屏）、左右居中、距 composer 6px、列表 180px 可滚动、reduced-motion、chevron 方向）与 harness `todo-dock` 面板（按 slot+id 精确映射，避免覆盖 sibling；模拟 `.composerStack` 6px gap 与 composer 卡片）；契约测试补 dock 注册（该 slot 恰 1 条、id/order）、客户端源码无 `useProjection(`/`todo_write` 代码级调用、两 surface 共用 `useTodoSnapshot` 等断言；既有断言零删改。
- **文档**（`SpecDesign.md`、`README.md`、`DETAIL.md`）：同步 `0.42.0`、输入框上方 Dock 说明（位置/外观/状态点/空态/轮询）与运行底座 `>=0.4.0-rc.1`。
- **版本**：`package.json`（0.41.2→0.42.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.41.2 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.41.1→0.41.2。无工具移除、无配置 schema / RPC 契约变更；**修复 `delegate_dev` 的 `writeSet` 目录条目在两个强制点上按精确集合相等判定、目录条目永不命中文件导致白名单整片静默全拒的缺陷**，改为统一子树语义（精确文件 + 已存在/新建目录子树），安全不变量（工作区围栏、`/tmp` 拒绝、`bash` 软约束）一律不放宽。

- **共享编译与匹配 helper（`plugin/lib/delegation-boundary.js`）**：新增导出 `resolveWriteSetTargets(baseCwdReal, entries, { onIgnored })`（唯一运行时围栏：逐条 `resolveRealWithTail` 解析，仅接受严格位于 `baseCwdReal` 内的目标，按插入序去重，越界/根/不可解析条目经 `onIgnored` 上报并 fail-closed 丢弃）与 `isPathInWriteSet(allowedReals, targetReal)`（步 1 `allowSame: true` 跳过前缀近邻与父目录；步 2 精确命中零文件系统调用直接放行；步 3 严格后代仅当 `lstatSync(entryReal)` 为已存在目录或 `ENOENT` 放行，普通文件/软链/`ENOTDIR`/其他 errno 一律跳过 fail-closed——`src/a.js` 永不授权 `src/a.js/x`）。`resolveWriteSet` 的 `INVALID_ARGS` 文案与 `delegate_dev` / `easydev_todo` 的 schema 描述同步为「文件或目录路径 + 目录条目授权整棵子树」。
- **DSH 强制点（`plugin/lib/dsh-subagent-provider.js`）**：`onAgentCreated` 在 `storedWriteSetCwd` 存在时一次性钉死 `baseCwdReal` 与编译后的 `allowedReals`（`storedWriteSetCwd` 不可解析经 `lockDownSubagent` fail-closed 抛错；越界存储条目仍只告警一次），堵住派发后用 `bash` 把尚未创建的 writeSet 条目替换成软链扩权，并省掉每次 `write`/`edit` 重跑最多 64 次 `resolveRealWithTail`；`storedWriteSetCwd === null` 保留调用期解析路径。守卫由 `allowedReal.has(targetReal)` 改为 `isPathInWriteSet(allowedReals, targetReal)`，deny 文案补「（目录条目覆盖其下全部文件）」（保留写集清单原样回显、`bash` 与终态汇报子句）。
- **agy 强制点（`plugin/lib/agy-permission.js`）**：`buildAgyPermissionPolicy` 的 `writeSetRel` Set 与逐字相对路径比对改为 `allowedReals = hasWriteSet ? resolveWriteSetTargets(cwdReal, writeSet) : []` + `isPathInWriteSet(allowedReals, resolved.targetReal)`，`write_outside_writeset` 的 deny 文案补允许路径与子树说明（category 不变）；直接调用方传入工作区根或越界条目时 `allowedReals = []`，一切写入 fail-closed。
- **指引层校准（`plugin/lib/role-prompt.js`、提示词与技能文档）**：dev 提示词头 `写集硬约束` 行保持单行并写明「目录条目授权其整棵子树」「未列入路径只读」「限定写集下 `write`/`edit` 写不了 `/tmp` 与未列入路径——一次性临时探针走 `bash` 并清理，或请主代理把工作区内 `.tmp-*`/`scratch/` 纳入 writeSet」；`cordis.patch.yml` 主代理人格、`SpecDesign.md`、`README.md` 与 `skills/easydev/references/{full,roles,engineering,parallel,agy}.md` 同步子树语义与写集粒度约定（小范围/固定范围或目录内含前置只读红测时列逐文件，独占整模块子树时才用目录条目）；`engineering.md`「验证调度与证据」新增「证据抽取/校验脚本先落盘再执行」纪律。
- **测试（`tests/role-delegation.test.mjs`、`tests/agy-permission.test.mjs`、`tests/role-prompt.test.mjs`）**：新增 4 条 E2E / 公开契约用例（0 个新测试文件）——DSH 目录子树正常路径、DSH 对抗围栏（前缀近邻、文件当目录、工作区外逃逸软链、工作区内软链改道、派发后植入软链）、agy 目录子树放行与表驱动拒绝（含直接传根/越界 writeSet 的 fail-closed）、dev 提示词头行序与单行格式；既有断言零删改。
- **agy 只读角色材料路径边界加固（`plugin/lib/role-prompt.js`、`plugin/lib/agy-provider.js`）**：只读角色模板 `READONLY_ACCESS_RULE` 末尾追加一句路径边界提示——`read`/`search` 只接受工作区根（`cwd`）内的目标，外加宿主显式放行的内置只读技能目录与本次审查随简报提供的 diff 补丁；工作区外路径（`/tmp`、`$TMPDIR` 其它目录等）会被宿主权限策略拒绝，且与 shell 一样单次被拒即结束本轮、无法重试，需要工作区外材料时记为 gap 并基于可读证据继续；`EMPTY_OUTPUT_WARNINGS.AGY_TOOL_DENIED` 与结算里带 `lastDenied` 的 warning 同口径补「若最近被拒的目标位于工作区之外，请由主代理把该材料放到工作区内（如 `scratch/<task-id>/`）后重跑，不要原样重试」。**未改动 `reviewDiffBriefHeader`**（其「优先用 `read` 分段读取该补丁文件」属既有正确行为：`reviewDiff.patch` 已由宿主经 `extraReadRoots` 放行）；`skills/easydev/references/{agy,full,workspace}.md` 与 `SpecDesign.md` §3.3 同步「交给 `agy` 只读角色的材料须落在工作区内」口径，并写明 `read`/`search` 白名单 = `cwd` + 内置只读技能目录 + 本次审查 spill diff 补丁，工作区外路径被拒并直接结束本轮（`AGY_TOOL_DENIED`，不可续聊）；测试在既有 `composeAgyPrompt` 与 `AGY_TOOL_DENIED` 用例内追加断言（0 个新文件），既有断言零删改。
- **版本**：`package.json`（0.41.1→0.41.2）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.41.1 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.41.0→0.41.1。无工具移除、无配置 schema / RPC 契约变更；**撤除 Web 端输入框「插入换行」按钮，迁移到 EasyDSH 插件**（`easydsh` 0.11.11 起注册 `conversation.input.right`、`id: easydsh-newline`）。该按钮与 easydev 的开发工作流职责无关，受众是经手机/平板浏览器远程访问 DSH 的用户，归入远程访问插件更合适。

- **移除（删除 `client/NewlineButton.tsx`，`client/index.tsx` 去掉 import 与注册，重建 `client/bundle.js`）**：不再注册 `conversation.input.right`（`id: easydev-newline`），easydev 不再向 DSH 输入框注入任何界面；`client/bundle.js` 回到 164124 字节。
- **测试（`tests/client-contract.test.mjs`、`tests/browser/harness.mjs`、`tests/browser/ui.test.mjs`）**：移除换行按钮的契约 mock/断言、浏览器 harness `newline` 面板与 390×844 用例（浏览器回归回到 16 条）；0.40.1 规则断言与 0.41.0 空回复恢复闭环用例保持不变。
- **文档**（`README.md`、`SpecDesign.md`）：删除特性条目、`client/NewlineButton.tsx` 目录项、`client/index.tsx` 注释与 §3.4 实现条目。
- **版本**：`package.json`（0.41.0→0.41.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.41.0 更新说明（2026-12-29）

按中版本升级：`@local/easydev` 0.40.1→0.41.0。无工具移除、无配置 schema / RPC 破坏；**新增 DSH 子代理空回复（`PI_AI_ERROR` / `EMPTY_REPLY`）失败的控制面恢复闭环**，把原先只能靠主代理临场拆片重派的瞬时故障，收敛为「至多 1 次 `send_message` 续聊/催收」的有界恢复。起因：DSH 宿主对模型空回复不在 turn 内自动重试（同批另一分片遇 tool-call 入参 JSON 非法却被宿主步内重试 9 次后成功），而宿主注入父会话的失败通知不带错误码，主代理只能人工拆片重派。

- **结算边界归一化（`plugin/lib/dsh-subagent-provider.js`）**：`extractDshFailureDetail` 新增 `failureKind: 'empty_reply' | null`（`stopReason` 非 `completed` 且不在 `aborted`/`interrupted`/`canceled`/`cancelled`/`user`/`max_turns`/`max_tokens`，并命中 `PI_AI_ERROR`/`EMPTY_REPLY` 码或 `/pi_ai_error|an empty reply|empty reply/iu` 消息；同一正则常量兼作 message→`errorCode` 衍生）；导出 `MAX_DSH_EMPTY_REPLY_RECOVERIES = 1`。失败结算按父会话单次入队 1 条待投递提示（有界 `100 会话 × 20 条`，`activation.result` 与 `subagent/end` 双信号经 `activeTurns` 天然去重）。
- **持久字段（`plugin/state-store.js`）**：`subagent-*` 记录新增可选 `failureKind`（仅 `'empty_reply'`）与 `emptyReplyRecoveries`（非负整数）；`failureKind` 随 `active`/`completed` 清除，`emptyReplyRecoveries` 跨 `failed`/`active` 与宿主重启保留、仅 `completed` 清除；`stopReason`/`errorCode` 既有清态语义不变。
- **控制面投递（`plugin/lib/unified-control.js` + `plugin/role-delegation.js`）**：`wait_agent` 模型可见 text 追加 `[easydev_recovery]` 提示（`value` 严格不变；`timedOut: true` 仍投递但不注入 `todoReminder`；agy/混合路径写入脱敏载荷字段 `dshRecoveryNotice`），按角色分流——只读角色（`scout`/`design`/`review`/`designReview`/`standaloneReview`/`research`）建议 1 次 `send_message` 基于原上下文续做；`dev` 禁止重派、仅催收汇总（禁改文件、禁重跑全套命令）；`1/1` 耗尽改为停续指令。`list_agents` 非 `running` 行 `description` 追加 `emptyReply=<code|EMPTY_REPLY>, recovery=<n>/1[, exhausted]`（只按同名最新非 aborted 记录标注，宿主严格 `value` schema 与 `status` 枚举不变）。`send_message` 复用既有并发槽位/写集预检，仅宿主放行成功（`!res?.isError`）才原子持久化 `emptyReplyRecoveries`、清未读提示并以 `auditLog.recordDispatch({ trigger: 'recovery', … })` 留痕；满槽/`WRITESET_CONFLICT`/拒续不扣额度。插件层不做后台自动续聊或自动重派（宿主未暴露该 API 且无法抑制 `delivery:'parent'` 通知，避免与主代理竞态）。
- **规程（`cordis.patch.yml` 与 `skills/easydev/references/engineering.md`）**：主会话 persona 追加 1 条约束（收到 `[easydev_recovery]` 或 `list_agents` 标注时按角色至多 1 次 `send_message`，`1/1` 耗尽或拒续立即停续）；工程规程保留 `dev` 既有不变量原文并补只读分片对称续聊条。
- **测试（`tests/role-delegation.test.mjs`、`tests/todo-progress.test.mjs`）**：新增 6 条 E2E（只读/dev 正向闭环与 `timedOut` 投递、message-only 匹配与 `1/1` 耗尽+90s 熔断、不可恢复 stopReason/满槽/写集冲突/宿主拒绝/中途 interrupt 边界、跨进程重启与 todo 投影、同名分片只标最新、drain 窗口内新入队不丢）。
- **文档**（`SpecDesign.md` §3.1.6/§3.2、`README.md` 与 `SpecDesign.md` 版本镜像）：同步 `0.41.0` 与持久字段/恢复闭环契约。
- **版本**：`package.json`（0.40.1→0.41.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.40.1 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.40.0→0.40.1。无工具移除、无配置 schema / RPC 契约变更；**只改规则与委派简报文案**：把「写文件走专用文件工具（`write`/`edit`），不要用 shell heredoc / 内嵌脚本改仓库文件」写成全局规则并对每个 `dev` 分片注入委派头。起因：近 92 个会话统计里 `write` 仅 33 次，同期 bash 落盘 220 次（python/node heredoc 补丁 149、`cat > f <<EOF` 49、重定向 19、`sed -i`/`tee` 3，命令长度中位 1220 字符、p90 4383、最长 22708），一次 2.3 KB 单行 heredoc 参数因 JSON 收尾转义出错被宿主 `JSON.parse` 拒绝。

- **全局规则（`rules/base.md` §2，重新合成 `rules/AGENTS.md`）**：新增「**写文件走专用文件工具**」条目——新建或整文件重写用文件写入工具（如 `write`）、局部替换用编辑工具（如 `edit`）；不要把仓库文件写/改塞进 shell 命令（`cat > f <<EOF`、`python3 - <<EOF` 内嵌脚本、`sed -i`）；确需多行脚本时先用文件工具落盘再执行；`/tmp`、`scratch/` 下的临时探针不受此限。措辞不含 `delegate_*` 工具名，保持 `rules/base.md` 的 tool-agnostic 约束；由既有 `rules-sync` 同步到 `$DSH_HOME/AGENTS.md`，主代理与各子代理（含 `dev`/review/scout/research）均生效。
- **dev 委派头（`plugin/lib/role-prompt.js` `specRefBriefHeader`）**：`mode === 'dev'` 时在写集硬约束之后无条件追加一行「写文件工具纪律」（DSH `write` / `edit`，禁用 shell heredoc 与内嵌解释器脚本，注明 bash 写入不在 writeSet 强约束内）；`review`/`design` 等只读角色（`ROLE_TOOL_ALLOWLISTS` 无 `write`/`edit`）不注入。DSH 子代理与 `agy` 两条路径共用该头，既有「冻结规格 → 施工硬约束 → 授权写集 → 写集硬约束」的行序与锚定断言不变。
- **测试**（`tests/role-prompt.test.mjs`、`tests/client-contract.test.mjs`）：`specRefBriefHeader` 断言 dev 头在写集块后含「写文件工具纪律」且 `write`/`edit` 齐备、`specRef === ''` 时仍输出该行、review/design 头不受影响；`composeAgyPrompt` dev 路径断言含该行；契约测试断言 `rules/base.md` 与 `rules/AGENTS.md` 均含「**写文件走专用文件工具**」。
- **文档**（`SpecDesign.md` 与根 `README.md` 的版本镜像）：同步 `0.40.1`；规则与委派头正文无对外契约变化，其余文档无需校准。
- **版本**：`package.json`（0.40.0→0.40.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.40.0 更新说明（2026-12-29）

按中版本升级：`@local/easydev` 0.39.1→0.40.0。无工具移除、无配置 schema / RPC 契约破坏；**新增 Web 端输入框「插入换行」按钮**（仅在浏览器 Web 端渲染，DSH Desktop 桌面客户端不显示也没有首帧闪现），解决手机软键盘「换行」被 DSH 输入框的 Enter=发送硬绑定直接发出去的问题。

- **输入框换行按钮（`client/NewlineButton.tsx`、`client/index.tsx`，重建 `client/bundle.js`）**：注册进 session 级 list slot `conversation.input.right`（`id: 'easydev-newline'`、`order: 90`），位于右侧工具组——DSH 的该 slot 实际渲染在模型入口之前，按钮以 flex `order: 1` 排到模型入口之后、蓝色发送键之前（视觉位置同方案 B；DOM/Tab 顺序仍为「换行 → 模型」）；32px 圆钮（`--dsw-alias-state-business-primary` 淡蓝底 + 描边 + `↵` 图标，`aria-label`/`title`「插入换行」，`onMouseDown` 阻止默认以保住编辑器焦点）。点击时经注册项 `inject(sessionId)` 解析 `sessions.scope(sessionId)` → `conversation.input.for(actx)` 的 composer shell，调用 `shell.paste('\n')` 在草稿光标处插入恰好 1 个换行（与粘贴多行文本同一路径，草稿 `white-space: pre-wrap` 正常折行），随后 `shell.focus()` 归还焦点继续输入；**从不调用 `submit`**，软键盘的 Enter=发送语义不变。`draftInitializationBlocked()`（`adjudicating` / `submitting` / `sending`；代理运行中仍可排队时 phase 为 `plain` 不受阻）或 `sessionAcceptsInsertion() === false`（会话已移除或不可续聊子代理）时不粘贴并经 `shell.notify('error', …)` 提示；宿主旧版 shell 缺 `paste` 方法时提示「宿主版本不支持」而非静默无反应。**仅 Web 端**：以 DSH 自身的桌面探测 `!('dshDesktop' in globalThis)` 判定，DSH Desktop（Electron）由 `lib/preload-app.cjs` 在 preload 顶层同步注入 `dshDesktop`，首帧即可判定为桌面端并返回 `null`（list slot 条目包在 `display: contents` 锚点里，空渲染不占 flex 间距），Web 浏览器不跑 preload 故按钮正常出现。
- **独立审查**：两轮 `delegate_review(stage:"dev")`——首轮 `insufficient_evidence`（审查者被沙箱挡住无法读取解包 DSH 源码，无 findings），主代理补齐解包源码证据（slot 声明/渲染顺序、`SlotOutlet` 列表锚点、`runInject` 首参、`slots.inject` 声明订阅、`SessionInputShell.paste` 与 `$composerLayout`、`frozen(phase)` 三态、`preload-app.cjs` 的 `exposeInMainWorld("dshDesktop")`）后第 2 轮 **approve，0 findings**；据此补了 flex `order` 定位、宿主缺 `paste` 的提示与 `order === 90` 断言。
- **测试**（`tests/client-contract.test.mjs`、`tests/browser/harness.mjs`、`tests/browser/ui.test.mjs`）：契约测试扩 mock `slots.inject` 白名单与 `sessions` / `conversation` / fake shell，断言换行按钮注册 `id` / `order: 90` / 唯一、`insertNewline()` 调 `paste(['\n'])` + `focus=1` + 无 notify、未知 session 返回 false、blocked 与 `accepts=false` 不粘贴且给出对应 `notify('error', …)`，源码级断言 slot 名、`id`、`dshDesktop` 守卫、`shell.paste('\n')`、无 `submit` 与 bundle 含新样式类；浏览器 harness 新增 `newline` 面板（mock 输入框工具条 + 记录 paste/focus/notify 与 `submit` 探针），新增 1 条 390×844 视口用例覆盖按钮可访问名/尺寸 32×32/位于发送键左侧/点击插入 1 个换行且无 submit/两种错误提示/`window.dshDesktop={}` 后按钮消失并可恢复（浏览器回归共 17 条）。
- **文档**（`README.md`、`SpecDesign.md`）：根 `README.md` §4 新增「输入框换行按钮（仅 Web 端）」条目；`SpecDesign.md` 目录结构补 `client/NewlineButton.tsx` 并更新 `client/index.tsx` 注释，§3.4 新增实现条目（slot / order / flex order 取舍 / 插入路径 / 守卫与提示 / 仅 Web 端判定）。
- **版本**：`package.json`（0.39.1→0.40.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.39.1 更新说明（2026-12-29）

按小版本（修订）升级：`@local/easydev` 0.39.0→0.39.1。无工具移除、无配置 schema / RPC 契约破坏；**一处行为收紧（参数回撤）**：`agy` 与 DSH 子代理**异步结算**的瞬时故障冷却由 5 分钟下调为 90 秒（同步派发瞬时故障仍为 30 秒）。

- **冷却时长回撤（`plugin/lib/route-breaker.js`）**：`DEFAULT_BREAKER_OPTIONS.asyncTransientCooldownMs` 由 `5 * 60_000`（300 秒）改为 `90_000`（90 秒）；`recordFailure(binding, resultOrError, nowMs, { asyncSettlement: true })` 命中瞬时档且连续 2 次时的冷却随之下调，冷却仍只增不减（`Math.max(nowMs + cooldownMs, prevUntil)`）、到期半开探测、`recordSuccess` 清态不变；`transientCooldownMs`（30 秒）、`authCooldownMs`（30 分钟）、`rateLimitCooldownMs`（60 秒 / `Retry-After` 夹逼 1–300 秒）均未改动。
- **变更日志补记（0.39.0 记录校正）**：0.39.0 的头条只写了 DSH 异步结算新纳入熔断，遗漏了同期另一处对外行为变化——`agy` 异步结算的瞬时故障冷却由 0.38.0 的 30 秒改为 5 分钟（现为 90 秒）；DSH 异步结算失败在 0.38.0 及之前**完全不进**熔断器（派发成功即记 `recordSuccess`），不存在 30 秒→5 分钟的迁移。三段口径：0.38.0 同步/`agy` 异步均 30 秒 → 0.39.0 异步 5 分钟、同步 30 秒 → 0.39.1 异步 90 秒、同步 30 秒。
- **测试**（`tests/model-router.test.mjs`、`tests/role-delegation.test.mjs`）：异步结算冷却断言改为 `90_000`（同步仍 `30_000`），到期判定改为 `90s + 1ms` 出冷却；DSH 熔断回归用例的「已过 30 秒同步冷却仍处于异步冷却」取样点由 120 秒改为 60 秒（60s < 90s 仍命中异步冷却，> 30s 已越过同步冷却）。
- **文档**（`SpecDesign.md` §3.2、根 `README.md` §2）：异步结算瞬时故障冷却统一改为 90 秒。
- **版本**：`package.json`（0.39.0→0.39.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.39.0 更新说明（2026-12-29）

按中版本升级：`@local/easydev` 0.38.0→0.39.0。无工具移除、无配置 schema / RPC 契约破坏；**一处对外行为变化**：DSH 子代理的异步结算失败现回灌模型路由熔断器（瞬时故障连续 2 次冷却 5 分钟），并把结构化错误码透出到任务进度投影与侧边栏徽标。

- **DSH 异步结算回灌熔断器（`plugin/lib/dsh-subagent-provider.js`、`plugin/role-delegation.js`、`plugin/lib/route-breaker.js`、`plugin/lib/model-router.js`）**：`createDshSubagentProvider` 新增 `onRunSettled` 回调与进程内 `activeTurns` / `handleBindings`：每轮结算先 `activeTurns.delete` 再回调，同轮 `activation.result` 与 `subagent/end` 双信号只计数 1 次；冷续轮由 `subagent/start` 重新登记、`subagent/end` 结算；`dispatchRoutedRole` 移除「DSH 派发即刻 `recordSuccess`」的不对称逻辑，成功一律由异步结算回调记成功。`route-breaker.js` 新增 `asyncTransientCooldownMs`（5 分钟）：`recordFailure(binding, resultOrError, nowMs, { asyncSettlement: true })` 命中瞬时档且连续 2 次时取 5 分钟冷却，同步派发仍 30 秒，冷却仍只增不减。`onDshSettled` 失败先排除 `aborted` / `interrupted` / `canceled` / `cancelled` / `user` / `max_turns`，再经 `isFailoverError` 门控后回灌；`FAILOVER_PATTERNS` 补 `/pi_ai_error/`、`/empty_reply/`、`/empty reply/`；`onAgySettled` 同步传入 `asyncSettlement: true`。熔断仅作用于 `provider: "auto"` 候选池，直配单一模型的角色不受影响；失败结算另输出 1 条结构化 debug 探测日志（仅 `childId` / `source` / `status` / `stopReason` / `errorCode` / `payloadKeys`，不含 prompt 与错误正文）。
- **残留错误状态清理与错误码透出（`plugin/state-store.js`、`plugin/lib/todo-manager.js`、`plugin/lib/dsh-subagent-provider.js`）**：`updateSubagentStatus` 在状态切回 `active` 或 `completed` 时自动删除旧的 `stopReason` 与 `errorCode`（本次调用显式传入时除外），冷续成功后侧边栏不再残留旧错误标签；`todo-manager.js` 的 DSH 运行投影优先展示 `rec.errorCode`、缺省回退非 `completed` 的 `rec.stopReason` 再省略字段（与 `agy` 投影一致）；新增 `extractDshFailureDetail` 从宿主结算载荷 / rejection 取结构化 `code`，或从文案识别 `PI_AI_ERROR` / `EMPTY_REPLY`、UPPER_SNAKE_CASE 码与常见 errno（`ECONNRESET` / `ECONNREFUSED` / `ETIMEDOUT` / `ENOTFOUND` / `EAI_AGAIN` / `EPIPE`），裸大写词（`HTTP` / `API` / `LLM`）不再被误当错误码写入记录或徽标。
- **独立审查修复**：两轮独立审查共 2 条 P1 + 2 条 P2 全部修复——`onDshSettled` 未经 `isFailoverError` 门控导致 `max_tokens` / 工具错误等非供应商失败误熔断主模型、`todo-progress` 新增用例对省略字段断言 `null` 必败、错误码回退正则过宽误抓裸大写词、`handleBindings` 结算后未清理在长会话内单调增长。
- **主代理恢复规程（`skills/easydev/references/engineering.md`）**：在「处理审查反馈」补 DSH 子代理末轮 `PI_AI_ERROR` / 空回复的处理口径——不直接重派新分片，优先对同一子代理调 1 次 `send_message` 仅催收汇总（禁止再改文件或重跑全套命令），续聊失败立即转主代理自行核对工作区改动与测试结果；独立审查（`delegate_review`）照常执行。
- **测试**（`tests/model-router.test.mjs`、`tests/todo-progress.test.mjs`、`tests/role-delegation.test.mjs`）：新增 4 条回归——异步结算 5 分钟冷却 vs 同步 30 秒冷却与到期 `recordSuccess` 清态、冷续清除残留 `stopReason` / `errorCode` 与投影 `errorCode` 优先及回退 `stopReason`、同轮双信号去重 + 非熔断 `stopReason` 过滤 + 连续 2 次异步失败触发 5 分钟冷却切备选 + 探测日志与错误码提取 + 冷续成功清熔断、非路由失败（`max_tokens` / 上下文与工具错误）不熔断且 `HTTP 503` 不落 `errorCode` 但按 5xx 计数并切备选。
- **文档**（`SpecDesign.md`、`README.md`）：§3.1.6 补 `updateSubagentStatus` 清态与 `errorCode` / `stopReason` 口径，§3.2 补 DSH 异步结算去重与熔断回灌（含 `isFailoverError` 门控与 5 分钟冷却），§3.6 补运行投影 `errorCode` 优先与回退规则；根 `README.md` §2 熔断段补异步结算 5 分钟冷却与「仅供应商级故障计数」说明。
- **版本**：`package.json`（0.38.0→0.39.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.38.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.37.1→0.38.0。无工具移除、无配置 schema / RPC 契约破坏；新增 `agy` 角色 `specRef` 边界前置校验与 `easydev_todo` 状态防漏同步（派发自动推进 `pending → in_progress`、`wait_agent` 回注 `todoReminder`），并修正 `hasFailedRuns` / `summary.failedItems` 的失败误吞与终态不归零。

- **`agy` 角色 `specRef` 边界前置校验（`plugin/lib/delegation-boundary.js`、`plugin/role-delegation.js`、`plugin/lib/agy-subagent-provider.js`）**：新增 `validateAgySpecRef`，要求 `specRef` 严格位于当前工作区内（拒绝 `/tmp/...`、`../...`、`~/...` 与逃逸软链）；`precheckAgySpecRef` 在 `dispatchRole` 覆盖直配 `provider: "agy"`，并在 `dispatchRoutedRole` 逐候选覆盖 `provider: "auto"` 命中的 `agy` 候选，一律先于快照捕获（`dev` 的 `preDevSnapshot`、审查系 `reviewDiff` 与 `BASE_REF_UNRESOLVED` 判定，含大 diff 落盘临时补丁）与占槽，越界直接返回 `INVALID_ARGS`（不再先报 `CONCURRENCY_LIMIT_REACHED` / `WRITESET_CONFLICT`），避免运行中途因越界路径触发不可恢复的 `AGY_TOOL_DENIED`；快照捕获改为惰性且每次派发至多一次（多路由候选共享同一结果），`agy-subagent-provider.js` 内再作一次纵深校验。
- **`easydev_todo` 状态防漏同步（`plugin/lib/todo-manager.js`、`plugin/role-delegation.js`、`plugin/lib/unified-control.js`、`cordis.patch.yml`、`skills/easydev/SKILL.md`、`skills/easydev/references/parallel.md`）**：`delegate_*` 带 `todoId` 派发成功时由 `markInProgressIfPending` 自动把 `pending` 项推进为 `in_progress`（绝不自动标 `done`，不改动 `done` / `blocked` / 已是 `in_progress` 的项）；新增 `getSyncReminder`（经 `getTodoSyncReminder` 暴露）生成 1 行 `[easydev_todo]` 同步提醒，`wait_agent` 在非错误、非 `timedOut` 且会话仍有未关闭 todo 时经 `tools/post-execute` 注入 `todoReminder`（`agy` 走 JSON 载荷字段 `todoReminder`，DSH 走追加文本 content）；`cordis.patch.yml` / `SKILL.md` / `parallel.md` 补闭环口径（派发自动推进、交付前批量 `easydev_todo(op:"update")` 清零已完成项）与「并行非 `dev` 分片独立跟踪时各用独立 `todoId`」约定（`delegate_*` 的 `todoId` 参数描述同步）。
- **失败收敛与终态归零（`plugin/lib/todo-manager.js`、`client/TodoProgressPanel.tsx`，重建 `client/bundle.js`）**：`hasFailedRuns` 与 `summary.failedItems` 在任务进入终态（`done` / `skipped`）后归零并移出失败项计数，历史失败记录仍保留在 `runs[]` 供审计；非终态下，并行 `dev` 分片、`interrupted` 分片（无 `endedAt`）、时间重叠的并行非 `dev` 分片（`other.createdAt <= failedRun.endedAt`）与同毫秒边界（`createdAt === endedAt`）的完成均不再误吞失败；仅非 `dev` 角色在失败结束之后发起的严格串行重试并完成（`other.createdAt > failedRun.endedAt`）才视为已覆盖。客户端对终态（`done` / `skipped`）项隐藏「含失败分片」徽标。
- **独立审查 P2 修复**：两轮独立审查共 3 条 P2 全部修复——`agy` `specRef` 边界校验顺序（`INVALID_ARGS` 先于占槽、写集冲突与快照捕获）、并行非 `dev` 分片失败被兄弟分片误吞、`provider: "auto"` 命中 `agy` 候选时仍在 `specRef` 预检前捕获快照。
- **测试**（`tests/role-delegation.test.mjs`、`tests/todo-progress.test.mjs`）：新增 7 条回归——`agy` 越界 `specRef` 拒绝与工作区内路径放行、P2-1 校验顺序（直配 review/dev 与 routed 候选，含「被拒请求不触发快照捕获」的计数断言）、`wait_agent` 注入 `todoReminder`（agy / DSH，`timedOut` 与全部完成时不注入；结算等待改为轮询 `completed` 投影的确定性等待）、`todoId` 自动推进 `pending → in_progress`、终态归零与串行重试覆盖、`getTodoSyncReminder` 文案与空/终态返回 `null`、P2-2 并行/中断/同毫秒边界不误吞（含 `summary.failedItems` 计数）。
- **文档**（`SpecDesign.md`、`skills/easydev/references/{agy,workspace,parallel}.md`、`cordis.patch.yml`、`skills/easydev/SKILL.md`）：§3.3 补 `specRef` 边界前置校验（直配与 `provider: "auto"` 候选同序）与惰性快照捕获口径，§3.6 补自动推进、`todoReminder`、失败收敛与终态徽标守卫口径；技能文档补 `specRef` 文件须落在工作区内的落盘指引与并行非 `dev` 独立 `todoId` 约定。
- **版本**：`package.json`（0.37.1→0.38.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.37.1 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.37.0→0.37.1。无工具移除、无配置 schema / RPC 契约破坏；修复独立审查发现的 7 条缺陷（3 条 P1 安全护栏绕过 + 4 条 P2），并加固子代理启动失败的句柄回滚路径。

- **安全护栏收紧（`plugin/guard/command-guard.js`）**：① `env`/`printenv` 管道白名单仅接受无选项的 `grep`/`egrep '^SAFE_VAR=$'`，拒绝 `-v`/`--invert-match`/`-e`/`--regexp`/`-f`/`--file`/`-A|-B|-C` 等选项；② `file://` URL 先还原为本地路径候选（去 `localhost` 主机、截 `?`/`#`、百分号解码、Windows 盘符去前导 `/`，覆盖裸 URL、`--url=` 与 `url=`/`target=`/`src=` 等带 `=` 形态）再参与 `.env` 与敏感凭据路径检查，非 `file://` 的 `://` 参数维持原放行语义；③ 输入重定向改用引号/反斜杠感知扫描，跳过 `<<`/`<<<`/`<&`/`<>`，含空格或转义空格的 `cat < "my project/.env"`、`cat < 'my project/.ssh/id_rsa'` 不再绕过；`cat < .env.example`、`cat < /dev/null`、`ssh ssh://user@host` 等既有放行保持不变。
- **审查快照敏感路径（`plugin/lib/git-snapshot.js`）**：`captureReviewDiffSnapshot` 的 `git status --short` 追加 `-- .` 与 `SENSITIVE_DIFF_EXCLUDES` pathspec 排除，未跟踪/已修改的 `.env`、`.ssh/id_rsa` 等敏感文件名不再进入审查 brief，仅存在敏感文件变更时快照正确返回 `empty: true`（`easydev_git_read` 工具参数与返回结构不变）。
- **真实 git 状态命令修复（`plugin/lib/git-snapshot.js`）**：`--no-optional-locks` 是 git 全局选项，放在子命令之后会被真实 `git status` 拒绝（`unknown option`），导致 `capturePreDevSnapshot` 取不到快照、`captureReviewDiffSnapshot` 恒定降级 `status`、`easydev_git_read(op:"status")` 失败；三处统一改为置于 `status` 子命令前，并由真实 git 临时仓回归验证。
- **子代理启动失败回滚（`plugin/lib/dsh-subagent-provider.js`）**：`startActivation` 抛错时除把记录标为 `aborted` 外，幂等清理宿主若已提前触发 `subagent/start` 写入的句柄/父会话/名称/开发分片表项，避免失败启动占用并发槽位与写集。
- **agy 等待进度（`plugin/lib/agy-provider.js`）**：`handleAgyWait` 在自动纠偏续轮在途时返回的 `progress.toolCallCount` 改用 `toolCallCountOf(handle)`，不再漏计 `priorToolCallCount` 而回退或归零。
- **客户端（`client/RoleCard.tsx`、`client/AgyRunsPanel.tsx`，重建 `client/bundle.js`）**：具体 DSH provider 搭配 `model: "inherit"`/空串时模型下拉显示空选中与显式占位项（`未选择模型（当前为 inherit/空，请选择具体模型）`，目录为空时为 `未选择模型（当前厂商目录为空）`），不再误显首个目录模型且可直接选择保存；侧栏 Agy 面板并发取消按 `runId` 集合追踪「取消中...」禁用态，先返回的取消不再解除另一条运行中任务的禁用态。
- **测试**（`tests/guard.test.mjs`、`tests/role-delegation.test.mjs`、`tests/agy-provider.test.mjs`、`tests/client-contract.test.mjs`、`tests/browser/ui.test.mjs`）：补 env 管道选项、`file://` 与 `key=file://` 敏感路径、含空格输入重定向、审查快照 `status` 排除与真实 git 敏感文件过滤、`startActivation` 失败回滚、自动纠偏在途等待计数、角色卡占位与并发取消的回归；浏览器回归新增 2 条。
- **文档**（`SpecDesign.md`）：同步护栏收紧、审查快照 `status` 排除、`startActivation` 回滚、`agy` 等待进度、配置卡占位与并发取消口径。
- **版本**：`package.json`（0.37.0→0.37.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.37.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.36.5→0.37.0（**含破坏性命令面移除**）。**移除会话「上下文审计 / EasyDev 审计」前后端功能**（含 Session 命令 `easydev-audit` 与侧边栏审计面板）；`plugin/lib/audit-log.js`（`$DSH_HOME/cache/easydev/audit-events.jsonl` 护栏/路由日志）、`easydev-config`、`easydev-models` 与侧边栏「任务进度 / Agy 智能体」两个面板保持不变。

- **后端清理**：删除 `plugin/lib/audit-aggregator.js` 与 `plugin/lib/shared.js` 中不再使用的异步 `readSessionEvents`；`plugin/easydev-service.js` 仅组合模型目录与配置服务；`plugin/commands.js` 移除 `easydev-audit`；`plugin/lib/agy-provider.js` 的 `AGY_RUN_NOT_FOUND` 提示与 `handleAgyContinue` 对齐（不再指向已删审计视图或误导调用 `list_agents` 查历史，改为指引侧边栏 Agy 智能体面板或重新派发）。
- **前端清理**：删除 `client/ContextAuditPanel.tsx`；`client/index.tsx` 移除 `createCommandRpcClient` / `createAuditSection` / `remote.commands` 注入（`inject` 收敛为 `['slots', 'connection']`）；`client/types.ts` 移除 `EasyDevRpcClient`；`client/styles.ts` 删除审计专用样式与底部吸附规则，保留 `TodoProgressPanel` / `AgyRunsPanel` 共享布局类及 `ModelRoutingSettings` 所需的 `.easydev-table-wrap` / `.easydev-table`，并同步重建 `client/bundle.js`。
- **测试、冒烟与文档对齐**：清理 `tests/commands-audit.test.mjs`、`tests/client-contract.test.mjs`（新增 `.easydev-table*` 护栏）、`tests/browser/{harness,ui}.test.mjs`、`tests/agy-provider.test.mjs` 与 `scripts/sdk-{smoke,tool-surface-probe}.mjs` 中的 `easydev-audit` 断言；同步更新 `cordis.patch.yml`、`plugin/preset-locale/easydev/{zh,en}.json`、`README.md`、`DETAIL.md`、`SpecDesign.md` 与 `package.json` 描述。
- **版本**：`package.json`（0.36.5→0.37.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.36.5 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.36.4→0.36.5。无工具移除、无配置 schema / RPC 契约破坏；**一处行为收紧**：未显式声明 `writeSet` 的 `dev` 分片现按占用整个会话工作区参与并行冲突检测，不能再与其它 `dev` 分片并行派发（返回 `WRITESET_CONFLICT`，需显式 `writeSet` 或等待在途分片结束）。

- **任务写集与依赖（`plugin/lib/todo-manager.js`、`plugin/lib/delegation-boundary.js`）**：`easydev_todo` 任务项新增可选 `writeSet` 与 `dependsOn`（上限 16，工具 schema 与处理器共用 `TODO_DEPENDS_ON_MAX_ITEMS` 单一常量）；`init` / `add` / `update` 拒绝自依赖、悬空引用（同批前向引用与既有 ID 合法）与多节点循环依赖（全图 DFS，错误消息以本次操作项起始并给出环路径，失败不落盘）；`update` 传 `null` 清除字段。每次 `init` / `add` / `update` / `get` 响应附带只读 `parallelHint`（`readyTodoIds`、`readyBatch`、`conflictPairs`、`remainingSlots`、`maxActiveShards`）。
- **写集自动继承**：`delegate_dev` 传 `todoId` 且省略 `writeSet` 时自动继承该任务的 `writeSet`（显式 `writeSet` 优先，任务无写集则不继承）。
- **并行冲突检测与槽位（`plugin/role-delegation.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/lib/agy-provider.js`、`plugin/lib/agy-subagent-provider.js`、`plugin/state-store.js`）**：无 `writeSet` 的 `dev` 分片按占用整个会话工作区建模（`writeSet === null`，不相交的 git worktree 不误报）；`send_message` 指向已结算 DSH 子代理（冷恢复）时先走同一槽位/写集预检；新增宿主 `subagent/start` / `subagent/end` 钩子把冷恢复分片重新计入在途与冲突表并幂等清理；子代理记录补充 `name` / `cwd`（读取侧向后兼容，旧记录缺字段时按 `null` 处理）。
- **提示词与技能文档**：`cordis.patch.yml` 主会话指引补 `easydev_todo` 的 `writeSet` / `dependsOn` / `parallelHint` 与「同轮派发全部就绪互斥分片」说明；`skills/easydev/references/parallel.md` 片数判据改为工作量/开销定性标准。
- **测试**（`tests/todo-progress.test.mjs`、`tests/role-delegation.test.mjs`）：覆盖 `writeSet` / `dependsOn` CRUD 与校验（含上限、自依赖、悬空、循环与失败不落盘）、`parallelHint` 与槽位截断、`delegate_dev(todoId)` 继承/冲突/显式覆盖、并发上限与 `writeSet` 冲突四组合（含不相交 worktree 不误报）、`subagent/start|end` 钩子与 `send_message` 预检。
- **文档**（`SpecDesign.md` §3.2/§3.6、`README.md` §2/§4）：补并行写集互斥、`send_message` 冷恢复预留、`writeSet` / `dependsOn` / `parallelHint` 与写集继承口径。
- **版本**：`package.json`（0.36.4→0.36.5）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

注：本次提交一并包含上一版未发布的 0.36.4 审计区紧凑化改动（见下方 0.36.4 条目）。

## 0.36.4 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.36.3→0.36.4。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：把固定在侧边栏底部的「EasyDev 审计」区块（未生成快照态）压缩到约一半高度。

- **去掉冗余内层标题行**（`client/index.tsx`、`client/styles.ts`）：删除审计区自带的「上下文审计 / 会话级 · 手动刷新」一行（区段标题已由宿主面板的「EasyDev 审计」承担），并删除随之失效的 `.easydev-audit-head` / `.easydev-audit-title` 规则（`.easydev-audit-sub` 仍被 Agy / Todo 面板使用，保留）。
- **单行工具条**（`client/ContextAuditPanel.tsx`、`client/styles.ts`）：审计区两处工具条加 `easydev-audit-toolbar--tight` 修饰符——`flex-wrap: nowrap`，提示文案 `flex:1 1 auto; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis` 单行省略并加 `title` 给全量文案（未生成快照那句与「数据源：… · 会话级只读快照」那句），按钮收紧到 `height: 28px; padding: 0 10px; font-size: 12px`。修饰符只作用于审计区：`easydev-todo` / `easydev-agy` 复用的 `.easydev-audit-toolbar` 保持 `flex-wrap: wrap` + 32px 按钮 + 换行提示（不再被单行截断）。
- **实测高度**（mock 宿主同构面板 320px 宽，本机 Chrome）：审计 section 98.5px → **43px**（-56%）；提示 54px/3 行 → 18px/1 行（`scrollWidth 496 > clientWidth 200`，确实被省略号截断）；按钮 32px → 28px；叠上宿主自己的区块标题行与内边距后整块约 66px（原约 121px）。生成快照后的统计区排布不变（仍受面板 60% 上限约束并在区块内滚动）。
- **测试**（`tests/browser/ui.test.mjs`，+85 行断言，无新增用例）：生成快照前断言无 `.easydev-audit-head`、提示单行（`clientHeight <= 20` 且被截断）且 `title` 含「不自动轮询」、审计 section 高度 `<= 50`、审计按钮 `<= 30`；快照后断言工具条仍单行且带 `--tight`、`.easydev-audit-grid` 正常；并在既有 `?panel=agy` / `?panel=todo` 用例加护栏 `assertSharedToolbarUntouched`（裸 `.easydev-audit-toolbar` 仍在、无 `--tight`、按钮计算高 `=== 32`、提示 `white-space !== 'nowrap'`），确保紧凑样式不外溢到另外两个区块。
- **文档**（`SpecDesign.md` §3 会话审计段、`README.md` §4）：补紧凑排版口径（内层标题行删除、单行省略 + `title`、审计区 28px 按钮、修饰符不外溢），并把「滚到面板任一端仍能看到标题行」明确为「宿主面板的区块标题行」。
- **版本**：`package.json`（0.36.3→0.36.4）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.36.3 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.36.2→0.36.3。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：`rm -rf` 护栏的拒绝提示只列真正违规的目标，并告知临时产物的合规落点。

- **护栏提示归因与指引**（`plugin/guard/command-guard.js` `checkRm`）：先按 `isDisposableRmTarget` 过滤出违规目标，提示只列违规项（最多 3 个；`rm -rf` 无目标时仍回退 `rm -r`），同批合规目标（如 `/tmp/...`）不再被算作阻塞原因；放行条件由 `targets.every(...)` 改写为 `blocked.length === 0`，判定等价、未放宽删除护栏。文案补合规落点：临时产物建在 `/tmp`、`scratch/` 或命名为 `.tmp-*` 后可直接 `rm -rf`，已有目录如确需删除仍由用户手工执行。
- **规则与文档**：`rules/base.md` §1 新增一条——临时探针与中间产物落在 `/tmp`、`scratch/` 或 `.tmp-*` 命名目录，且清理不要与文档写入拼在同一条命令（护栏整条命令先判后跑，一条被拒会连带丢掉同批写入）；`rules/AGENTS.md` 由 `npm run compose-rules` 重生成；`README.md` §3「拦危险操作」补 `rm -rf` 放行范围与拒绝提示口径（`SpecDesign.md` 只泛述护栏，无需改动）。
- **测试**（`tests/guard.test.mjs`）：新增 `checkRm` 用例——混合目标只列 `.probe`（合规的 `/tmp/easydev-probe` 不出现在提示中）、超 3 个违规目标截断、提示宣称的落点确实放行（`scratch`、`.tmp-probe`、`src/scratch .tmp-probe`），且未放宽（`.probe`、`/outside/scratch`、`../scratch`、`scratch/*` 仍被拦）。
- **独立审查**：`delegate_review`（stage `dev`）approve，0 findings：确认放行条件与旧逻辑数学等价、三种归因情形正确、文案与 `isDisposableRmTarget` 判定一致、`rules/base.md` 保持 tool-agnostic、`rules/AGENTS.md` 与合成结果一致。
- **测试结果**：`node --test tests/guard.test.mjs` 108 项通过；`tests/guard.test.mjs` + `rules-sync` + `easydev-sync` + `client-contract` 173 项通过；`node scripts/compose-rules.mjs --check`、`npm run check:client` 通过；`npm test` 549 项 544 通过，5 个失败全在 `tests/role-delegation.test.mjs` 与 `tests/todo-progress.test.mjs`（并行会话在途的 todo/派发改动，与本包改动无关）。
- **版本**：`package.json`（0.36.2→0.36.3）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.36.2 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.36.1→0.36.2。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：会话侧边栏的「EasyDev 审计」区块从面板中部移到最末，并固定（吸附）在侧边栏滚动面板底部。

- **注册顺序**（`client/index.tsx`）：审计区块 `conversation.session.panel.section`（id `easydev`）的 `order` 由 50 改为 500，排在宿主内置区块与 activity 之后（Environment 0、Change requests 100、Subagents 200、Side conversations 220、Shared tasks 250、Background jobs 300、Computer use 400；activity 默认 200），渲染为面板最后一块；`easydev-todo`(45)、`easydev-agy`(55) 未动。
- **贴底固定**（`client/styles.ts`、`client/index.tsx`，重生成 `client/bundle.js`）：新增 `aside[data-session-panel] > [data-session-panel-section="easydev"]:last-child` 规则（`position: sticky; bottom: 0; z-index: 1; box-sizing: border-box; max-height: var(--easydev-audit-max-h, 60vh/60dvh); overflow-y: auto; background: var(--dsw-alias-bg-layer-1, #fff)`）——宿主 `aside[data-session-panel]` 是面板滚动容器、每个区块是其直接子元素，最后一块 sticky 贴底后上方区块滚动时审计区恒显在面板底部，底色取面板同色不透明色遮住滚动其下的内容。高度上限不由视口决定：`createAuditSection` 量面板后把 60%（下限 80px）写到区块的 `--easydev-audit-max-h`（卸载清除；`60dvh` 只是不在面板内渲染时的兜底），基准取面板**解析后的 `max-height`**——宿主 `.panel` 只有 `max-height` 没有定高，`clientHeight` 随内容伸缩且依赖本上限，直接用它会让上限与快照高度互为因果（实测仅剩审计区的新会话会被压死在 80px），因此只在 `max-height` 解析为 `none`（定高面板）时回退 `clientHeight`，值未变时不重写以避开 `ResizeObserver` 自触发循环；除 `ResizeObserver(panel)` 外还监听窗口 `resize`（max-height 变大时短面板尺寸不变、观察器不回调），卸载时解除监听并清除变量，因此多行输入/附件抬高 composer 让面板变矮时上限同步收紧，展开的审计快照在区块内滚动而不会高出面板、把自己的标题行与折叠/刷新按钮顶出可视区；宿主标题行折叠仍可把该区块收成一行。`:last-child` 限定只有确实渲染在最后才吸附：存量拖拽顺序（localStorage `dsh.sessionPanel.sectionOrder`）或手动拖离末位后该区块按普通区块渲染（若宿主在它之后另有 `display:none` 隐藏空自定义区块，同样退化为普通区块）。
- **测试**：`tests/client-contract.test.mjs` 同步 `order` 断言 50→500，新增「贴底规则同时出现在 `client/styles.ts` 与 `client/bundle.js`」用例（含 `:last-child`、`box-sizing`、`max-height: var(--easydev-audit-max-h, 60dvh)` 与 `ResizeObserver`/`setProperty`/`removeProperty` 断言）；`tests/browser/harness.mjs` 新增 `?layout=panel` 布局（按宿主真实结构搭 `aside[data-session-panel]` 滚动面板 + 3 个直接子区块，默认布局不变）；`tests/browser/ui.test.mjs` 新增 3 条面板用例（①贴底：计算样式 `sticky`/`bottom: 0px`、审计区块为面板最后一个区块、面板滚到顶时贴底且整体可见、滚到底时仍在流式最后且完整可见、长快照区块内滚动且高度不超过面板 60%；②短面板：面板压到 240px 时滚到顶/底两端审计区块都完整落在面板可视区内，面板改高到 320px 后上限经 `ResizeObserver` 跟着抬高；③非末位：在审计区之后追加区块后它退回 `relative`、`max-height: none`）。
- **文档**（`SpecDesign.md` §3 会话审计段、`README.md` §4「查看进度与成本审计」）：补审计区块 `order: 500` 与贴底规则、`60dvh` 上限与拖拽顺序优先（localStorage `dsh.sessionPanel.sectionOrder`）的口径。
- **独立审查**：`delegate_review`（stage `dev`）3 轮 3 个独立实例（`agy` `gemini-helium-high`，预算 r=3/3，第 3 轮按用户授权追加）：第 1 轮 approve + 2 条 P2（短面板/高 composer 下 `60dvh` 配默认 `content-box` 会把标题行顶出可视区；存量拖拽顺序下非末位仍 sticky）→ 改 `:last-child` + `border-box` + 组件按面板高度发布 `--easydev-audit-max-h`；第 2 轮 revise + 1 条 P1（宿主 `.panel` 只有 `max-height` 没有定高，`panel.clientHeight` 被本上限反向决定，只显示审计区的新会话被锁死在 80px）→ 基准改读解析后的 `max-height`（`none` 才回退 `clientHeight`）+ 值未变不重写；第 3 轮新实例单次合并终审 approve + 1 条局部 P2（`max-height` 恢复变大时 `ResizeObserver` 不回调、上限留旧值）→ 按条件放行原地补窗口 `resize` 监听与回归。审查角色只读未复跑测试，测试/截图证据来自主代理实跑。
- **测试结果**：`node --test tests/*.test.mjs` 544 项通过；`npm run test:browser` 19 项通过（本机 Chrome，新增 4 条会话面板用例，零 console 报错/无 ≥400 响应）；`npm run check:client`、`node scripts/compose-rules.mjs --check` 通过；宿主同构 `?layout=panel` mock 面板截图目视（贴底、短面板、仅 `max-height` 形态、滚到底）。红绿证据：P1 用例改前 `cap='80px' !== '360px'`（实测稳态 `auditHeight=80 / auditScrollHeight=871`）、改后 `cap=360px`；`resize` 监听用例去掉监听后 `waitForFunction` 30s 超时、恢复后通过。
- **已知边界**：真实 DSH Web GUI 需配对（本地 GUI 显示「连接到此 Host」）未能实测——暗色主题下 `--dsw-alias-bg-layer-1` 遮罩观感、真实 `scrollbar-gutter` 槽位与宿主拖拽重排交互仅在宿主同构 mock 面板验证；composer 变矮但窗口未触发 `resize` 时上限保留旧值（折叠再展开或切会话恢复，已记入 `SpecDesign.md` 残余边界）；读者在 DSH 面板拖拽过顺序（localStorage `dsh.sessionPanel.sectionOrder`）时该顺序仍优先，审计区留在原位且不吸附。
- **版本**：`package.json`（0.36.1→0.36.2）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.36.1 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.36.0→0.36.1。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：7 个角色档位默认 Provider 由「`design` / `designReview` / `review` / `standaloneReview` 走 `agy`」改为全部 `inherit`（跟随主代理），默认配置不再依赖本机安装 agy；已保存过 agy 配置的用户不受影响（`DEFAULT_CONFIG` 仅在字段缺省时兜底，不回写）。

- **默认值**（`plugin/config.js`）：`DEFAULT_CONFIG.roles` 7 档（`scout` / `design` / `designReview` / `dev` / `review` / `standaloneReview` / `research`）全部指向 `DSH_DEFAULT_ROLE`（`provider`/`model`/`reasoningEffort` 均为 `inherit`），删除已无引用的 `AGY_DEFAULT_ROLE`。`AGY_DEFAULT_TIMEOUT_SEC` 保留（`validateProviderBinding` 仍用作 agy 绑定的缺省超时）；agy 派发路径、模型路由、`provider` 校验、RPC 契约零改动，agy 在默认值与推荐位上不做任何特殊对待。
- **设置页文案**（`client/RoleModelSettings.tsx`，重生成 `client/bundle.js`）：Provider 说明脚注补「默认全部 inherit（跟随主会话）；审查类推荐改配成与主代理不同的模型以获得独立评审。」，其余文字与交互未动。
- **示意图**（`docs/role-models.svg`）：两卡统一为「默认跟随主代理（inherit）」——右卡标题改「默认跟随主代理（inherit）· 设计与审查类」、副标改「默认同 inherit；推荐换成独立模型做评审」，4 个角色徽标由 `agy` 改 `inherit`，卡内描边/竖条/强调条与左卡同色；底部 inherit 卡改「（全部 7 个角色默认）」，auto / agy / DSH 三卡一字未动（agy 不加推荐角标）；脚注补「审查类推荐改配成与主代理不同的模型」；`<desc>` 与副标题同步。
- **文档**（`README.md`、`SpecDesign.md`、`skills/easydev/references/{roles,agy,design,environment}.md`）：默认值口径统一为「7 档全部 `inherit`，审查类推荐改配成与主代理不同的模型（任意已授权 DSH 供应商模型，或已装 agy 时选 `agy`）」。
- **测试**：`tests/presets-config.test.mjs`（默认值用例改 inherit 并新增「无角色默认 `agy`」回归护栏）、`tests/settings-scenarios.test.mjs`、`tests/settings-rpc.test.mjs`（4 行默认值断言）同步新默认；agy 校验规则与 `reasoningEffort` 固定 `inherit` 的用例原样保留。
- **独立审查**：`delegate_review`（stage `dev`）结论 approve，P0–P2 为 0、无规格外项（静态核查零行为漂移、文案口径、SVG 坐标与版本同步；只读审查未自行复跑测试与截图，测试/截图证据来自主代理实跑）。
- **测试结果**：`node --test tests/*.test.mjs` 543 项全部通过；`npm run check:client`、`node scripts/compose-rules.mjs --check` 通过；`docs/role-models.svg` 经本机 Chrome 无头渲染 980×756 目视核对无溢出/重叠。
- **版本**：`package.json`（0.36.0→0.36.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.36.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.35.4→0.36.0。无破坏性变更（无工具移除、无配置 schema 破坏；`delegate_*` 的 `todoId` 为可选参数，`/easydev` 仅新增只读端点）：新增会话任务进度系统——主会话工具 `easydev_todo`、侧边栏「任务进度」面板与 `/easydev` `todo/get` 读时拼接，子代理运行记录支持可选 `todoId` 显式绑定并在面板实时聚合分片状态。

- **主会话工具 `easydev_todo`**（`plugin/lib/delegation-boundary.js`、`plugin/role-delegation.js`、`plugin/policy.js`、`cordis.patch.yml`）：`init` / `add` / `update`（单条或批量原子）/ `get`；存在未完成任务时 `init` 默认拒绝覆盖（`TODO_REPLACE_REQUIRED`），`replace: true` 重建不重置 `nextSeq`。仅主会话（`OWN_TOOLS` 与 `tool-policy.allow` 加入，`ROLE_TOOL_ALLOWLISTS` 7 角色均不含，子代理不可见）。参数校验含 1..50 条上限、title 240 / note 500 字符、控制字符清洗、`status` 非法（含 `null`）拒绝、重复/未知 id 拒绝（`TODO_LIMIT_EXCEEDED` / `TODO_NOT_FOUND` / `TODO_ITEM_NOT_FOUND`）。
- **存储与 GC**（`plugin/state-store.js`）：按 `todo-<sessionId>` 存入现有 `STORAGE_DOMAIN` KV 表，`withKeyLock` 内原子读改写并持久化 `version` / `updatedAt` / 单调 `nextSeq`；宿主 `sessionId` 含 `[a-zA-Z0-9_-]` 以外字符时自动编码为 `todo-h-<sha256 前 32 位>`（`todoStorageKey`，读写与 GC 同一映射）。`runLazyGc` 单独遍历 `todo-` 前缀：不设 7 天 TTL，经 24 小时冷启动保护窗（`TODO_GC_GRACE_MS`）后仅在 `isSessionPermanentlyDeleted` 确认会话永久删除时清理（归档可恢复会话永久保留），GC 取记录内 `rec.sessionId` 反推会话。
- **读时拼接与 `todo/get`**（`plugin/lib/todo-manager.js`、`plugin/lib/todo-feeds.js`、`plugin/settings-rpc.js`）：直接读取 `subagent-` / `agy-` 存储记录，先过滤 `aborted`，再按 `todoId` 聚合 1 对多运行；`active` / `running` 记录结合活体句柄与 `startingChildIds` 核对（失联投影 `interrupted`）；`hasFailedRuns` 与派发顺序无关；`completed` 分片投影 `awaiting_review`（与任务验收 `done` 区分）；`in_progress` 且无在途分片超 10 分钟标 `stale`；标题/备注/错误码经 `guard/rules.js` 脱敏；owner-only 鉴权 + 多 feed 按注册序取首个非空快照，无 feed 时返回 `available:false` 空快照。
- **`todoId` 显式绑定与生命周期**（`plugin/lib/agy-provider.js`、`plugin/lib/agy-subagent-provider.js`、`plugin/lib/dsh-subagent-provider.js`、`plugin/role-delegation.js`）：5 个 `delegate_*` 新增可选 `todoId`（`^[a-zA-Z0-9_-]{1,64}$`，非法 `INVALID_ARGS`），写入 `subagent-` / `agy-` 持久化记录；agy 续聊（`send_message` → `handleAgyContinue`）自动继承源运行 `todoId`；DSH 启动窗口以 `startingChildIds` + `try/finally` 覆盖 `reserveSubagent` 到 `handlesMap.set`，`CHILD_ID_MISMATCH` 等提前返回零残留；DSH settle 三条路径改为先落终态再 `finally` 删句柄（`handleWriteSets` 同步清理）。
- **侧边栏「任务进度」面板**（`client/TodoProgressPanel.tsx`、`client/index.tsx`、`client/styles.ts`、`client/types.ts`，重生成 `client/bundle.js`）：注册 `conversation.session.panel.section`（id `easydev-todo`、order 45）；面板可见时每 5 秒轮询（页面隐藏暂停、切回立即刷新、空列表也持续轮询以便新清单自动出现），进度条与状态点带完整 aria，条目显示状态 pill、「含失败分片」/「可能未同步」标记与运行胶囊；RPC 失败单条 `role="alert"` 且保留上次快照，`available:false` 显示源不可用提示，支持手动刷新与切会话整体重置。
- **规格与文档**（`SpecDesign.md`、`cordis.patch.yml`、`skills/easydev/SKILL.md`、`README.md`、`DETAIL.md`）：新增 §3.6 会话任务进度系统；§1 全景图与 §3.1 主会话工具面补 `easydev_todo`；§3.4 `/easydev` 端点枚举补 `todo/get`；§3.5 `tool-policy.allow` 补 `easydev_todo`；§2 目录树与工具计数 7→8；README/DETAIL 侧栏面板说明更新为三个面板（任务进度 / EasyDev 审计 / Agy 智能体）。
- **测试**：新增 `tests/todo-progress.test.mjs`（13 项：工具隔离、CRUD 与 replace 守卫、nextSeq 跨重启单调、启动窗口零残留、双顺序 `hasFailedRuns`、aborted/interrupted/stale 投影、agy 续聊继承、RPC 鉴权/脱敏/多 feed 选择、GC 7 天与 24h 宽限、`status:null` 拒绝与哈希键精确公式、上限与非法 id 拒绝）；`tests/browser/ui.test.mjs` 新增 4 条 todo 面板用例（空面板 5s 轮询拾取、隐藏暂停/恢复即刷/切会话重置、running+stale 态与手动刷新、RPC 失败保留快照与 `available:false` 提示）；`tests/role-delegation.test.mjs` 注册工具数 7→8；`tests/client-contract.test.mjs` 同步 3 个 section 与 7 次 host RPC。
- **独立审查**：`delegate_review`（stage `standalone`）3 轮 × 4 分片共 12 个独立实例；终审 4 分片全通过、无 P0–P2 确定缺陷；上轮残余非阻断项（文档枚举、哈希公式断言、校验分支/多 feed 单测、面板低频分支 E2E、`DETAIL.md`/`README.md` 校准）已在本版补齐；全量 `npm test` 顺带发现并修复既有新增用例一处随机失败（agy 续聊用例固定时钟致两轮 `createdAt` 相同、按随机 runId 排序，改为推进时钟）。
- **测试结果**：`npm test` 543 项通过（`tests/todo-progress.test.mjs` 连续 5 次全绿）；`npm run test:browser` 15 项通过（本机 Google Chrome 实测）；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过。
- **版本**：`package.json`（0.35.4→0.36.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.35.4 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.35.3→0.35.4。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：命令护栏在 Anti-hang 区块新增「无 `-F`/超时的 `grep -a` 二进制正则扫描」拦截，把原先要等 DSH 90s 超时（SIGTERM）的卡死命令变成执行前毫秒级拒绝。

- **命令护栏**（`plugin/guard/command-guard.js`）：新增 `checkBinaryRegexGrep(base, args, hasTimeout)`，接在 `checkNetworkTimeout` 之后；`base` 为 `grep`/`egrep`，带 `-a`/`--text`（短簇或长选项）、未带 `-F`/`--fixed-strings` 且 `!hasTimeout` 时拦截，报错文案主推只读/可写两 lane 通用的 `-F` / `--fixed-strings`，并注明写权限侧可加外层 `timeout 15`。扫描先 `stripRedirects`、遇 `--` 停扫；`-e/-f/-A/-B/-C/-m/-d/-D` 与带值长选项（含 `--group-separator`）按值感知跳过，不误拦 `grep -eapple file`、`grep -fa patterns.txt file`、`grep -A2 foo file` 等；`shortcut:` 注释记录残余边界（无 `-a` 的大二进制扫描、无 `-a` 的 `--binary-files=text`、`ggrep`/`gegrep`、`rg -a`、`git grep -a`、`xargs grep -a`、`grep -r`、`sed`/`awk`/`perl` 正则）。
- **测试**（`tests/guard.test.mjs`）：`pure-JS checkCommand enforces anti-hang rules` 新增 16 条应拦（原报错整条管道、`grep -aoE`、`egrep -a --text`、`grep --text`、`cat bin | grep -a`、`LC_ALL=C`/`env`/`bash -c`、`command grep -a`、`-- -F`、`-e -F`、`-m 12`/`-m12`、`-ra`、`--regexp=foo`、`--group-separator -F`）与 19 条应放行（`-a -F`、`-aF`、`-F -a`、`egrep -F -a`、`--fixed-strings`、`--group-separator=X -F`、`timeout 15`/`gtimeout 15`/`timeout -k 5 15`，以及 `-eapple`、`-fa`、`-A2`、`-dread`、`-e -a`、`--regexp -a`、`-e PAT -F`、`--text -e -a -F`、`-rn`、普通 `grep ERROR` 等防误伤用例）。
- **文档**（`SpecDesign.md`）：§3.5 护栏能力清单补入「无 `-F`/超时的 `grep -a` 二进制正则扫描」。
- **独立审查**：`delegate_review`（stage `dev`）结论 approve with findings，无阻断缺陷；建议项（`--group-separator=X` 放行用例、`-m12` 附着值拦截用例）已在本版补齐。
- **测试**：`node --test tests/guard.test.mjs` 107 项通过；`npm run check:client` 与 `node scripts/compose-rules.mjs --check` 通过；`npm test` 530 项中 529 项通过，唯一失败 `tests/role-delegation.test.mjs:798`（`registered.size` 8 !== 7）由另一会话在途的 todo 工具注册所致，与本次改动无关、未在本提交内修改。
- **版本**：`package.json`（0.35.3→0.35.4）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.35.3 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.35.2→0.35.3。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：EasyDev 设置 tab 的「有新版本」更新提示移到设置 tab 最顶部（「模型与运行配置」卡之上），其余状态横幅与底部浮动操作条的摘要逻辑不变。

- **更新横幅位置**（`client/SettingsStatusBanners.tsx`、`client/RoleModelSettings.tsx`，重生成 `client/bundle.js`）：更新提示从 `SettingsStatusBanners` 拆为独立导出的 `UpdateBanner({ update })`，渲染为 `.easydev-page` 首个元素、位于 `.easydev-hero`（模型与运行配置卡）之上；显示条件（`update.hasUpdate && update.latest`）、类名（`easydev-alert--warn`）、`role="status"` 与「命令独占末行、可整行复制」的 DOM 均逐字保留，无更新时返回 `null` 不占位。`SettingsStatusBanners` 其余 8 条横幅（error / notice / 非法数字草稿 / 模型目录加载失败 / agy 不可用 / DSH 子智能体未授权三条）的顺序与触发条件未动，`SettingsStatusBannersProps` 移除 `update`；底部 `toolbarStatus` 摘要优先级未动（本来不含更新横幅）。
- **浏览器回归**（`tests/browser/ui.test.mjs`）：原更新横幅用例追加位置断言——横幅是 `.easydev-page` 的 `firstElementChild`、前序兄弟数为 0，且 `banner.bottom <= hero.top + 1`（位于模型与运行配置卡之上）；保留原「命令独占末行」断言。改前红（`update banner must be the first element of .easydev-page`）、改后绿。
- **文档**（`README.md`、`SpecDesign.md`）：更新提醒位置校准为「设置 tab 最顶部（模型与运行配置卡之上）」，`SpecDesign.md` 配置卡「自上而下」列表补上更新横幅仅在存在新版本时位于最前。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）结论 approve、findings 0（审查方只读环境未重跑动态命令，由主代理实跑）。
- **测试**：`npm test` 530 项通过；`npm run test:browser` 11 项通过（本机 Google Chrome 实测）；`npm run check:client` 通过。
- **版本**：`package.json`（0.35.2→0.35.3）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.35.2 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.35.1→0.35.2。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：命令护栏放行 Playwright 测试产物目录、审查快照在非 Git 目录下的报错带出实际检查目录并提示显式传 `cwd`，同时把 `delegate_review` / `easydev_git_read` 的多仓父目录用法补进参数说明与文档。

- **命令护栏**（`plugin/guard/command-guard.js`）：`RM_DISPOSABLE_DIRS` 增加 `test-results`、`playwright-report`，工作区内 `rm -rf test-results playwright-report`（含 `packages/app/playwright-report` 这类子目录路径）放行，Playwright 产物可自行清理。判定仍走 `isDisposableRmTarget`（无展开符、解析符号链接后不含 `.git`、不命中敏感路径、严格位于工作区或临时根内），未放宽既有拦截：`rm -rf test-results/*`、`rm -rf ../test-results`、`rm -rf /outside/test-results` 与 `src`、任意目录名继续被拒（对照实测：改前 `rm -rf test-results` 被拦、改后放行，`dist` 与其余边界不变）。
- **审查快照报错**（`plugin/lib/git-snapshot.js`）：非 Git 目录 / HEAD 不可解析两处的 `BASE_REF_UNRESOLVED` 原因文案抽为 `notGitRepoReason`，回显实际检查的 `cwd` 并补充「若目标仓库位于子目录中，请显式传入 cwd 参数」；fail-closed 语义不变（`!fallbackToHead` 返回 `BASE_REF_UNRESOLVED`，`fallbackToHead` 返回 `null`），仓内无旧文案字面量匹配。
- **委派与只读 Git 参数说明**（`plugin/lib/delegation-boundary.js`、`skills/easydev/references/roles.md`、`SpecDesign.md`）：`delegate_review` 的 `cwd` 描述补充「会话根目录为多仓父目录（自身不是 Git 仓库）时需显式传入，自动 diff 快照与 `easydev_git_read` 才会命中目标子仓库」，`baseRef` 标注 `(resolved in cwd)`；`easydev_git_read` 的 `cwd` 描述同口径补充；`roles.md` 的 reviewer 行与 `SpecDesign.md` §3.1 同步该用法。
- **测试**（`tests/guard.test.mjs`、`tests/role-delegation.test.mjs`）：新增 `rm -rf test-results playwright-report`、`rm -rf packages/app/playwright-report` 放行断言与 `test-results/*`、`../test-results`、`/outside/test-results` 仍被拦断言；新增非 Git 目录 `BASE_REF_UNRESOLVED` 回显 `cwd` 路径与 `cwd` 指引的断言；`delegate_review` 的 diff 快照 mock 改为记录实际收到的 `cwd`，并断言多仓父目录下显式 `cwd` 已解析为目标子仓库。
- **独立审查**：`delegate_review`（stage `standalone`，agy `gemini-helium-high`）结论 approve、findings 0；审查提出的 2 项非阻断观察（`easydev_git_read` 的 `cwd` 描述与 `SpecDesign.md` 未同步多仓提示；新增名字的拦截边界与 diff 快照 `cwd` 透传缺断言）已在本版补齐。
- **测试**：`npm test` 530 项通过；`npm run check:client` 与 `node scripts/compose-rules.mjs --check` 通过；`npm run test:browser` 与 `skills/easydev/tests/test_ledger.py` 未运行（本次未触及浏览器 UI 与技能 Python 代码）。
- **版本**：`package.json`（0.35.1→0.35.2）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.35.1 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.35.0→0.35.1。无破坏性变更（无工具移除、无配置 schema / RPC 契约变化）：配置卡角色卡的说明文字统一外置为卡片级脚注，同场景同排卡片等高、字段行逐行对齐；「按模型路由」规则说明收敛到模型路由区一处并恢复 failover 的错误类别限定。

- **卡片对齐**（`client/RoleCard.tsx`、`client/styles.ts`，重生成 `client/bundle.js`）：`.easydev-grid` 改 `align-items: stretch`（同场景兄弟卡片等高）；三类说明（按模型路由脚注、agy 模型目录告警、DSH 未授权告警）从 `<label class="easydev-field">` 内移到卡片末尾的卡片级脚注（`cardNote`，warn 用 `easydev-inline-note--warn`），新增 `.easydev-card[data-role] > .easydev-inline-note { margin: 0 0 0 66px }`（对齐控件列 = 标签列 58px + gap 8px）。修前 700px 两列下 `设计` 高 206 vs `设计审查` 240.75，且「推理深度」行相差 70.75px；修后两卡等高、前 3 行字段 top 一致。副作用：说明文本不再混入 `<select>/<input>` 的可访问名称。
- **文案去重**（`client/ModelRoutingSettings.tsx`、`client/RoleModelSettings.tsx`、`client/RoleCard.tsx`）：「按模型路由」机制说明原在卡片脚注、模型路由区 hint、页脚 `Provider 说明` 三处重复；规则全文归到模型路由区 hint，并补回 `plugin/lib/model-router.js` `isFailoverError` 的「额度或不可用类失败」failover 限定（原页脚有此限定，迁移时曾丢失），卡片脚注压缩为「按模型路由：派发时按路由条目解析真实 Provider 与模型；本角色不设超时。」，页脚改为指针「选「按模型路由」时，模型填写的是 models 中的路由名，解析与 failover 规则见上方「模型路由」。」，其余说明（inherit/agy/DSH、runId 与控制面、推理深度、`delegate_review` stage）逐句保留。
- **浏览器回归**（`tests/browser/ui.test.mjs`）：新增用例 `card notes stay out of the field grid and sibling cards line up`——断言 designReview / dev / scout 三张卡的脚注均不在 field 网格内、留在卡片内、左缘对齐控件列，并断言设计 / 开发 / 辅助角色三组双卡行同排底边相等、共享字段行 top 逐行相等；就绪等待改为角色卡可见 +「正在加载模型目录…」隐藏，避免骨架屏与 `models/list` 竞态。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）三轮：首轮 approve（卡片对齐，0 findings）；第二轮 approve 附 2 处 P2（模型路由区文案丢失 failover 错误类别限定、新用例等待条件存在骨架屏竞态）；按建议修复后第三轮 approve、findings 0。审查方为只读环境未跑动态命令，由主代理实跑。
- **测试**：`npm test` 530 项通过；`npm run test:browser` 11 项通过（本机 Google Chrome 实测，新增用例改前红、改后绿，单独连跑 3 次稳定）；`npm run check:client` 通过；`skills/easydev/tests/test_ledger.py` 未运行（本次未触及技能 Python 代码）。
- **版本**：`package.json`（0.35.0→0.35.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.35.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.34.6→0.35.0。无破坏性变更（无工具移除、无配置 schema / RPC 契约破坏）：`quick` 档「纯文案/标点/注释与纯样式微调免独立审查」写入全局规则、常驻 persona、内置技能与说明文档，四处口径对称收紧；配置卡更新横幅把更新命令放到独立一行，整行复制即可直接执行。

- **规则与分流口径**（`rules/base.md` → 生成物 `rules/AGENTS.md`、`cordis.patch.yml` L39、`skills/easydev/SKILL.md`、`skills/easydev/references/triage.md`、`README.md`、`skills/easydev/README.md`）：
  - 免审范围收紧为「低风险局部改动中，纯文案/标点/注释与纯样式微调（仅改配色/字号/间距且不动区域归属与条件渲染）」，去掉「等低风险局部改动」的开放措辞，与 `triage.md` 纯样式微调限定一致；`floorRule` 原文与工具无关措辞不变。
  - `rules/base.md`、`cordis.patch.yml` persona、`triage.md` 三处统一「伴随常规发版的版本号、CHANGELOG、lockfile 或既定构建产物机械同步不因此升档」；`triage.md` 的「文案/标点/注释」对齐为「纯文案/标点/注释」；persona 同步给出样式微调的英文限定（color/font-size/spacing only, without moving regions or changing conditional rendering）。
  - `README.md` 与 `skills/easydev/README.md` 的 `quick` 档说明补齐「纯文案/标点/注释」与「机械同步不升档」口径，消除文档残留。
- **更新横幅**（`client/SettingsStatusBanners.tsx`，重生成 `client/bundle.js`）：横幅改为 `<span>` + `<br />`，文案改为「更新方式不变，在终端运行：」后换行，`<code>dsh plugin --profile desktop exec easydev-update</code>` 独占末行且其后无任何标点或文字，可整行选中直接粘贴到终端执行。
- **浏览器回归**（`tests/browser/ui.test.mjs`）：用例改为断言横幅 `innerText` 中 `<code>` 命令独占末行且其后无尾随内容（沿用 0.34.6 起可注入的 `startHarness({ update })`）。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）结论 approve、findings 0（核对三处口径对称、`rules/base.md` 工具无关且 `floorRule` 原文保留、`rules/AGENTS.md` 7708 字节合成一致、`cordis.patch.yml` 12776 字节远低于 `maxBytes: 65536` 与 16 空格缩进完好、五处版本镜像齐全）；审查方因只读命令白名单未跑动态命令，由主代理实跑。
- **测试**：`npm test` 530 项通过；`npm run test:browser` 10 项通过（本机 Google Chrome 实测）；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过（`rules/AGENTS.md` 7708 字节）；`skills/easydev/tests/test_ledger.py` 未运行（本次未触及技能 Python 代码）。
- **版本**：`package.json`（0.34.6→0.35.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.34.6 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.34.5→0.34.6。无破坏性变更（无工具、配置 schema 或 RPC 契约变更）：配置卡更新横幅去掉命令后的句号，命令行可整行选中直接复制到终端执行。

- **更新横幅**（`client/SettingsStatusBanners.tsx`，重生成 `client/bundle.js`）：删除 `easydev-update` 命令 `</code>` 之后的句号，横幅以 `<code>dsh plugin --profile desktop exec easydev-update</code>` 结尾，整行选中即得可直接执行的命令。
- **浏览器回归**（`tests/browser/ui.test.mjs`、`tests/browser/harness.mjs`）：`startHarness({ update })` 可注入 `update/check` 结果（默认仍为 `hasUpdate: false`，且返回值改为真实契约字段 `current/latest/hasUpdate/checkedAt`）；新增 1 条用例断言横幅 `<code>` 文本为完整命令且整条横幅以 `exec easydev-update` 结尾（改前红：末尾带 `。`；改后绿）。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）结论 approve、findings 0（静态核对 L92 仅删除句号、底部粘性条摘要镜像不含更新横幅无需同步、harness 新默认 `hasUpdate: false` 不影响既有 9 条用例、无旧字段 `updateAvailable` 耦合、版本号各处已同步）；审查方因只读命令白名单未跑动态命令，由主代理实跑。
- **测试**：`npm run test:browser` 10 项通过（本机 Google Chrome 实测，含新增用例：改前红、改后绿）；`npm test` 530 项通过；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 未运行（本次未触及技能 Python 代码）。
- **版本**：`package.json`（0.34.5→0.34.6）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.34.5 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.34.4→0.34.5。无破坏性变更（无工具、配置 schema、RPC 契约或客户端行为变更）：浏览器回归不再静默漏掉 4xx/5xx 响应，自动页面验证规则补齐临时预览页的 favicon 与失败响应定位口径。

- **浏览器回归测试**（`tests/browser/ui.test.mjs`）：`withPage()` 新增 `page.on('response')` 监听，把 `status >= 400` 的响应以 `http <status>: <url>` 与 `pageerror` / `console.error` 合并写入断言失败输出，4xx/5xx 不再是看不出具体 URL 的「页面报错」；监听按 page context 隔离，`harness.mjs` 的 RPC 故障注入仍返回 HTTP 200，既有 9 条用例不受影响。
- **规则**（`rules/base.md`，同步 `rules/AGENTS.md`）：前端页面/UI 交互/布局变更的自动页面验证中补充——临时预览页须加 `<link rel="icon" href="data:,">`（避免 favicon 404 假阳性）并同步记录 `status >= 400` 的响应 URL 便于定位 4xx/5xx。
- **独立审查**：`delegate_review`（standalone，agy `gemini-helium-high`，1 分片）结论 approve、findings 0（静态核对 `rules/AGENTS.md` 与 `composeRulesText()` 合成结果逐字节一致、新句作用域无冲突、response 监听不误伤既有用例）；审查方因只读命令白名单未跑动态命令，由主代理补跑。
- **测试**：`node scripts/compose-rules.mjs --check` 通过（`rules/AGENTS.md` 7449 字节）；`node --test tests/rules-sync.test.mjs` 11 项通过；`npm test` 通过；`npm run check:client` 通过；`npm run test:browser` 9 项通过（本机 Google Chrome 实测）；`skills/easydev/tests/test_ledger.py` 未运行（本次未触及技能 Python 代码）。
- **版本**：`package.json`（0.34.4→0.34.5）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.34.4 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.34.3→0.34.4。无破坏性变更（无工具、配置 schema 或 RPC 契约变更）：`agy` 运行期权限模式从 `default` 发生漂移时立即中止子进程并返回新错误码 `AGY_MODE_DRIFT`（不可重试、不触发 `provider: "auto"` 故障转移或熔断、禁止续聊），堵住钉死的 `mode=default` 可被运行期悄悄改回 `auto` / `accept-edits` / `plan` 的缺口。

- **客户端漂移检测与立即强杀**（`plugin/lib/agy-acp-client.js`）：`AGY_ERROR_CODES` 新增 `AGY_MODE_DRIFT`（`classifyAgyError` 返回 `retryable: false`，不命中模型路由的故障转移模式）。`failProtocol(message, code = 'AGY_PROTOCOL_ERROR')` 扩展自定义错误码：置 `transportClosed` / `phase = 'failed'`、记录 `transportError`、清理定时器、reject 全部在途请求，并经 `destroyChildProcess()` 直接 `SIGKILL`（不走取消 5s 宽限与 forceKill 2s 宽限）；后续 `request()` 直接返回保留的 `transportError`（不降级为 `AGY_PROCESS_EXITED`）。武装时机：`setMode('default')` 成功且当前模式为未回报或 `default` 时置 `pinnedModeId = 'default'`（`start()` / `session/load` 历史回放不武装，回放到的模式不误报），显式切非 `default` 模式即解除武装。检测覆盖 `current_mode_update` 与 `mergeConfigOptions`（`config_option_update` 通知与 `session/set_config_option` 同步回包；按合并后的 option 判定 `id === 'mode'` 或 `category === 'mode'`，服务端只发省略 `category` 的增量 delta 也能检出，仅含元数据无 `currentValue` 的 delta 不触发），漂移即记 warning 并 `failProtocol(..., 'AGY_MODE_DRIFT')`；`setConfigOption` 合并后已有 `transportError` 直接抛出，`setMode` 不对 `AGY_MODE_DRIFT` 回退 `session/set_mode`。`handleServerRequest` 在 `await permissionPolicy(...)` 前后各检一次 `transportClosed || childExited`，漂移后不再向 stdin 写回 allow。
- **Provider 保留错误码与禁止续聊**（`plugin/lib/agy-provider.js`）：`dispatchAgy` 启动 catch 与 `attemptReadOnlyShellRecovery` catch 遇到 `AGY_MODE_DRIFT` 原样保留（不改写为 `AGY_START_FAILED` / `AGY_TOOL_DENIED`，避免 `provider: "auto"` 故障转移或熔断）；`NON_RESUMABLE_FAILURE_CODES` 新增 `AGY_MODE_DRIFT`，`isHandleResumable` 返回 false，`handleAgyContinue` 以 `AGY_CONTINUE_UNAVAILABLE`（权限模式漂移）拒绝续聊；`dev` 角色失败仍保持 `nextRequiredStep: 'delegate_review(stage:"dev")'`。
- **回归测试**（`tests/agy-acp-client.test.mjs`、`tests/agy-provider.test.mjs`）：客户端新增 5 组——`current_mode_update` 漂移立即 SIGKILL 并阻断在途 `session/request_permission` 回包、`config_option_update`（`id: 'mode'` / `category: 'mode'` 及 `setMode('default')` 未回报模式仍武装）、`setModel` 同步回包漂移、武装前 / `session/load` 回放 / 显式 `setMode('plan')` 不误报、省略 `category` 的增量 `config_option_update` 经合并对象检出；Provider 新增 M1–M3——启动期 `setModel` 漂移保留 `AGY_MODE_DRIFT` 且 `isFailoverError === false`、运行期 dev/design 漂移结算与 `handleAgyContinue` 拒绝、只读自动纠偏中遇到漂移不覆盖为 `AGY_TOOL_DENIED`。
- **文档**：`SpecDesign.md` §3.3（协议与进程边界、常见错误码、多轮追问）与 §4.1 Enforced 清单校准运行期模式漂移即中止、`AGY_MODE_DRIFT` 语义与不可续聊失败码。
- **独立审查**：`delegate_review`（standalone，agy `gemini-helium-high`，1 分片，深/静态）结论 approve、findings 0；报出的唯一残余风险为「服务端只发省略 `category` 的非 `mode` id 增量 option 会漏检」，已改为按合并后 option 判定并补回归用例（该 1 行代码与用例为审查后增量，主代理自查（非独立）+ 全量测试覆盖）。未实测真实 `agy acp` 进程的漂移强杀与 stderr/exit 竞态时序。
- **测试**：本机 `npm test` 530 项全部通过（Node v24.21.0）；`npm run check:client` 与 `node scripts/compose-rules.mjs --check` 通过；`npm run test:browser` 与 `npm run test:py` 未运行（本次未触及 `client/` 与技能 Python 代码）。
- **版本**：`package.json`（0.34.3→0.34.4）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.34.3 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.34.2→0.34.3。无破坏性变更（无工具、配置 schema 或 RPC 契约变更）：修复会话侧栏「Agy 智能体」在空列表或上一批运行刚结束时停止轮询，导致新起的 agy 子智能体不自动出现、必须手动点「刷新」的问题。

- **Agy 侧栏轮询修复**（`client/AgyRunsPanel.tsx`，重生成 `client/bundle.js`）：删除 `hasRunning` 门控——此前仅当快照里存在在途运行才每 5 秒轮询，`running` 一旦为空（空列表，或上一批运行刚全部终态）轮询即永久停止，而 agy 运行没有推送通道，此后新派发的运行只能靠手动刷新发现；现为面板挂载且页面可见时恒定每 5 秒轮询，页面隐藏（`document.hidden`）时暂停定时器，`visibilitychange` 回到可见立即刷新一次并重启；后台 tick 在 `inFlightRef` 有未返回请求时跳过（挂载刷新、取消后回读、切回可见等显式调用不受限）；以请求序号 `appliedSeqRef` 保证慢旧响应不覆盖新快照/新告警（成功与失败分支都推进）。提示文案改为「会话级 · 每 5 秒自动刷新（页面隐藏时暂停）」。服务端未改：`agyProvider` 在 spawn 时即同步注册句柄，`listActiveHandles()` 在 ACP 会话建立前就能读到新运行。
- **浏览器回归测试**（`tests/browser/harness.mjs`、`tests/browser/ui.test.mjs`）：harness 新增 `setAgyRuns(sessionId, snapshot)`；原 agy 用例断言由「结束后停止轮询」改为「结束后轮询继续（每 5 秒 +1 次）」；新增 3 条用例——空列表面板在新 agy 运行启动后一个 5 秒轮询内自动出现（不点刷新）、`document.hidden` 期间不轮询且切回可见立即刷新一次、慢旧响应不抹掉新失败告警。修复前「空闲面板自动出现」与「旧响应清告警」两条真实失败（超时 / `0 !== 1`），修复后全通过。
- **契约测试**（`tests/client-contract.test.mjs`）：断言同步为「无 `hasRunning` 门控 + `setInterval(tick, POLL_INTERVAL_MS)` + `visibilitychange`/`document.hidden` + 新提示文案」。
- **文档**：`README.md`「查看进度与成本审计」与 `SpecDesign.md`（M5c、§3.4 会话审计段）校准为「面板可见时恒定每 5 秒轮询、页面隐藏暂停、切回立即刷新」。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）1 轮，结论 approve，报 1 项 P2——`refresh` 的 catch 分支未推进 `appliedSeqRef`，较慢的旧响应会覆盖新错误并清空告警；已在 catch 守卫后补 `appliedSeqRef.current = seq` 并新增竞态回归用例，审查方判定无需二轮。
- **测试**：`npm test` 522 项全部通过；`npm run test:browser` 9 项全部通过（本机 Google Chrome 实测）；`npm run check:client` 通过；`skills/easydev/tests/test_ledger.py` 未运行（本次未触及技能 Python 代码）。
- **版本**：`package.json`（0.34.2→0.34.3）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.34.2 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.34.1→0.34.2。无代码逻辑、配置 schema、工具或 RPC 契约变更：更新提醒横幅去掉 profile 说明，README 补角色模型示意图并精简其余说明。

- **更新提醒横幅**（`client/SettingsStatusBanners.tsx`，重生成 `client/bundle.js`）：有新版本时提示「…在终端运行 `dsh plugin --profile desktop exec easydev-update`。」，删除句末「（profile 名按你的安装 profile 替换）」这句说明；其余告警横幅与文案未改动。
- **README 角色模型示意图**（`README.md`、`docs/role-models.svg`、`package.json`）：「怎么用 → 配置角色模型」一节加详并内嵌示意图——主代理派发给 7 个角色档位（`design` / `designReview` / `review` / `standaloneReview` 默认 `agy`，`dev` / `scout` / `research` 默认 `inherit`），以及可逐角色改配的 4 种 Provider（`inherit` / `auto` 分时路由 / `agy` / DSH 已授权供应商模型）；正文补充 5 个委派角色对应 7 个模型档位（`delegate_review` 按 `stage` 分三档）、`agy` 需先 `agy acp --login` 并刷新目录、推理档位随模型名自带与 `totalTimeoutSec` 30–7200、DSH 子智能体模型需先授权、保存即热更新且不打断在途子代理。示意图为纯静态 SVG（无脚本），`package.json` 的 `files` 增加 `docs/role-models.svg`。
- **README 精简**：保持原有章节与顺序不变，压缩「快速安装」「为什么用 EasyDev」「核心功能」「怎么用」「模型路由配置示例」「推荐搭配」等处的长句与重复限定语（9.1k→8.5k 字符，且已含新增的角色模型说明与图片行）；命令、错误码、环境变量、路径与行为约束全部保留。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）一轮：结论 approve 但报 1 项 P2——精简时把 `SPDX-License-Identifier: LicenseRef-MITNC-1.1` 误写成 `MITNC-1.1`（与 `LICENSE` 冲突）；已改回 `LicenseRef-MITNC-1.1`，复跑 `tests/settings-scenarios.test.mjs` 8 项通过。
- **测试**：`npm test` 522 项全部通过；`npm run test:browser` 6 项全部通过（本机 Google Chrome 实测）；`npm run check:client` 通过；`docs/role-models.svg` 经 Chrome 实际渲染核对；`skills/easydev/tests/test_ledger.py` 未运行（本次未触及技能 Python 代码，本机 python3 无 pytest）。
- **版本**：`package.json`（0.34.1→0.34.2）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.34.1 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.34.0→0.34.1。无破坏性变更（无工具、配置 schema 或 RPC 契约变更）：命令护栏不再把引用定界符 heredoc 正文当作 shell 命令解析，修复 `git commit -F - <<'MSG'` 等误报；规则补充「修 A 致 B 回归、再修 B 致 A 回归」的同一冲突根因暂停口径。

- **命令护栏**（`plugin/guard/command-guard.js`）：`checkCommand()` 在命令替换与语句拆分前，先由 `stripQuotedHeredocBodies()` 剥离闭合且定界符被引用（`<<'EOF'`、`<<"EOF"`、`<<-'EOF'`、`<<\EOF`）的 heredoc 正文，正文里的 `.git/gitdir:/commondir` 一类路径、反引号、`$(...)`、撇号不再被误读为 shell 命令；`findFixedSecret()` 仍扫原始输入。fail-closed 保留正文的情形：未引用定界符（`<<EOF`）与未闭合 heredoc；header 行任何位置出现 shell 目标词（`then bash`、`do sh`、`foo() { sh`、`/bin/sh`、`$(bash <<'EOF'`、`x=$(sh <<'EOF'`、反引号、`<(...)`）或未知 `$VAR` 展开（`$SHELL <<'EOF'`）；header 行以续行/运算符结尾（`\`、`|`、`|&`、`&&`、`>`、`<`）或仍处在未闭合引号串中；header 行上的重定向与链式命令；`<<<` here-string 不视为 heredoc。取舍：整行切词把独立词 `.`（`source` 内建）视为 shell 目标，`git -C . commit -F - <<'MSG'` 等仍保留正文（与 0.34.0 基线一致，fail-closed）；解释器命令（`python3`/`node` 等）与函数定义间接调用按文件头非目标未扩展。
- **规则**（`rules/base.md`，同步 `rules/AGENTS.md`）：「同一问题累计修复 3 次未解必须暂停」后补充——修 A 致 B 回归、再修 B 致 A 回归计为同一冲突根因，满 2 个来回即暂停并列出冲突不变量。
- **回归测试**（`tests/guard.test.mjs`）：新增 1 条 test（4 条 allowed + 20 条 blocked），覆盖四种引用定界符正文放行，以及固定凭据、未引用/未闭合 heredoc、shell-fed、行尾重定向与链式命令、4 类行尾续行、命令替换内 shell-fed、`then`/`do` 复合语句、`$SHELL`、闭合后尾随命令、`<<<` 的情形。
- **文档**：`SpecDesign.md` §3.5 补充多行 heredoc 剥离与 fail-closed 边界及 `.` 取舍。
- **独立审查**：`delegate_review`（agy `gemini-helium-high`）2 轮。首轮（standalone）报 2 P1 + 1 P2：行尾反斜杠续行、命令替换内 shell-fed heredoc、复合语句关键字/函数定义头导致的 fail-open；修复后复审（stage `dev`，含 HEAD→工作区完整 diff）approve、findings 0，3 项必关项均判定已关闭；审查为静态复核，主代理另行实测各构造（HEAD 全部拦截、修复后全部拦截且原 allowed 用例仍放行）。
- **测试**：`npm test` 522 项全部通过；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过（`rules/AGENTS.md` 与合成结果一致）；`skills/easydev/tests/test_ledger.py` 7 项通过（本机 python3 无 pytest，按文件内置 stdlib runner 运行）。
- **版本**：`package.json`（0.34.0→0.34.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.34.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.33.3→0.34.0。无破坏性变更（无工具移除、无配置 schema/RPC 契约变更；只读 shell 白名单放宽一项 `git -C <dir>`，同时把 `.git`/`gitdir:`/`commondir` 的仓库边界收紧到 cwd 内）：新增浏览器回归测试套件与 CI `browser-test` job，只读角色可放行 cwd 内的 `git -C <dir>`，规则与技能补充前端页面变更交付前的自动浏览器验证。

- **浏览器回归测试套件与 CI**（`tests/browser/`、`package.json`、`.github/workflows/ci.yml`）：新增 `harness.mjs`（仅监听 `127.0.0.1:0`，用真实 `plugin/` 模块 + 本地 mock Host RPC 渲染 `client/bundle.js`，无外网依赖，`close()` 释放 feed 与 server）与 `ui.test.mjs` 6 条用例（配置页读写与重载持久化、模型路由改名保持输入焦点与暂存聚焦、暂存折入规则并持久化、0.33.0 底部粘性操作条在 1024×520 视口吸底、审计面板切换会话不残留旧快照、agy 面板点取消不折叠 `<details>` 且 5s 轮询在无在途运行后停止），每条用例均断言零 `pageerror`/`console.error`；`tests/browser/` 自带 `package.json` + `package-lock.json`（`playwright-core@1.66.1`、react/react-dom 18.3.1），依赖 `tests/browser/node_modules` 已被 `.gitignore` 的 `node_modules/` 覆盖；`package.json` 新增 `test:browser`（`node --test tests/browser/ui.test.mjs`，不进入 `npm test` 的 `tests/*.test.mjs` glob）与 `debug:browser`；CI 新增 `browser-test` job：SHA-256 checkout、Node 22、`setup-node` 多行 `cache-dependency-path` 同时覆盖根与 `tests/browser` 锁文件、`npm ci` + `npm --prefix tests/browser ci`、打印 `google-chrome --version` 后运行 `npm run test:browser`。
- **只读 shell 护栏放行 `git -C <dir>`**（`plugin/guard/readonly-shell.js`）：只读角色允许单个位于子命令前、未加引号的 `-C <dir>`，要求目标目录 realpath 落在 cwd 内；随后从该目录向上逐级查找第一个 `.git`（目录、symlink 或 `gitdir:` 指针，`gitdir:` 相对该层解析），要求其 realpath 与有效 gitdir 内的 `commondir` 指针全部解析到 cwd 内，任一环节非 `ENOENT` 出错即 fail-closed 拒绝；`.git` 之后的 `<subcommand>` 仍在 `GIT_READONLY_SUBCOMMANDS` 内校验，位置参数改以该目录为基准解析（`git -C easysuite diff -- ../src/a.js` 允许、`../../outside/...` 拒绝）。`-c`/`--git-dir`/`--work-tree`/`--exec-path`/`--output`、多 `-C`、`-Cdir` 粘连、引号 `-C`、`~`、未加引号 glob 与 `..`/symlink 逃逸仍拒绝；非 git 动词语义不变。
- **规则与技能补充前端页面自动验证**：`rules/base.md`（并同步 `rules/AGENTS.md`，由 `compose-rules` 合成）新增「涉及前端页面、UI 交互或布局变更时，交付前自动执行页面验证：优先跑目标仓库既有浏览器回归脚本；无浏览器测试且改动影响可见交互/布局时，在本地预览服务下用可用浏览器工具实测核心交互、视口可见性与零控制台/页面报错，结束即清理临时进程；环境缺失无法实测时须列入『未验证项』」；`skills/easydev/references/engineering.md` 给出三步验证调度（既有浏览器入口必跑 → 隔离端口 + 浏览器工具实测 → 均不可用时不得以纯单测充当页面已验，须列待人工核对项）；`skills/easydev/references/debug.md` 要求页面渲染/样式布局/DOM 交互排障优先在真实浏览器复现并采集 Console/Network/DOM 证据。
- **文档**：`SpecDesign.md` §3.3 补充 `git -C <dir>` 放行及其 `.git`/`gitdir:`/`commondir` 的 cwd 边界；根 `README.md` 本地开发小节补 `npm run test:browser` / `npm run debug:browser` 与首次安装依赖命令。
- **回归测试**（`tests/agy-permission.test.mjs`）：新增 `git -C <dir>` 用例，覆盖 6 条 allow（`.`、子目录、`rtk` 前缀、引号目录、多段链、cwd 内的 `..` 相对路径）与 14 条 deny（绝对/`..`/`~` 路径、symlink 与 `sub/symlink/..`、`../../outside` 路径、非只读子命令、`-C` 与 `-c`/第二 `-C` 组合、缺参数、引号 `-C`、`-Cdir` 粘连、未加引号 glob），并补 `.git` 边界断言：`normal-sub` / `in-cwd-sub` / `normal-sub/nested` / `commondir-ok` 允许，`symlink-git-sub` / `external-gitdir-sub` 及其 `nested` 子目录、`commondir-escape` 拒绝。
- **独立审查**：`delegate_review`（agy `gemini-helium-high`，各轮新起独立实例）共 5 轮 7 个分片。第 1 轮（2 分片）报 P1：CI 缺 `tests/browser/package-lock.json` 使 `npm ci` 必败；P2：agy 面板用例两处 HTTP 竞态。第 2 轮（1 分片）确认两项关闭，0 findings。第 3 轮（2 分片）0 findings，但把 `git -C` 新增的 `.git` 指向 cwd 外列为待验证风险。第 4 轮（1 分片）确认该风险成立并报 P1（`isGitDirContained` 遇 `ENOENT` 直接放行，`git -C <sub-repo>/<subdir>` 可绕过 `.git` 校验）与 P2（未校验 `commondir` 指针）；改为向上逐级查找并校验 `gitdir:`/`commondir` 后，第 5 轮终审（stage `dev`）approve，findings 0，两项必关项均判定「已关闭」。
- **测试**：`npm test` 521 项全部通过；`npm run test:browser` 6 项全部通过（本机 Google Chrome 实测）；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 7 项通过（本机无 pytest，按文件内置 stdlib runner 运行）。CI `browser-test` job 未在 GitHub Actions 上实跑（`playwright-core@1.66.1` 与 ubuntu-latest 系统 Chrome 的 CDP 兼容性待首次 CI 确认）。
- **版本**：`package.json`（0.33.3→0.34.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.33.3 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.33.2→0.33.3。无破坏性变更（无工具、配置 schema 或 RPC 契约变更）：仅缩短更新提醒的 Host 侧版本检查缓存，让新版本发布后更快看到横幅。

- **更新提醒缓存缩短**（`plugin/lib/update-check.js`）：`DEFAULT_TTL_MS` 由 10 分钟改为 60 秒，成功与失败结果共用这一 TTL（`refresh: true` 仍绕过并重写）。`raw.githubusercontent.com` 在新提交推送后即时返回新版本，因此发布后最多 1 分钟即可在配置卡顶部看到提醒；单次配置卡挂载最多 1 个请求，1 分钟 TTL 的流量可忽略。其余语义不变：离线/非 2xx/非 JSON/版本非法仍静默降级为 `{ latest: null, hasUpdate: false, error }` 不抛错，5 秒 `AbortSignal.timeout`，`hasUpdate` 仅在远程版本严格大于本包版本时为真。
- **文档与注释**：`SpecDesign.md` §3.4 的缓存时长改为 1 分钟；`plugin/settings-rpc.js`、`client/RoleModelSettings.tsx`、`tests/settings-rpc.test.mjs` 中的相关注释同步。
- **回归测试**（`tests/update-check.test.mjs`）：原缓存用例改为不注入 `ttlMs`、直接验证默认 60 秒 TTL（59 秒命中、61 秒重取、`refresh` 绕过）；新增默认 TTL 同样缓存失败结果（manifest 缺 version 与网络失败）的用例。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）一轮 approve，findings 0。
- **测试**：`npm test` 521 项全部通过；`npm run check:client` 通过（`client/bundle.js` 无需重建）。
- **版本**：`package.json`（0.33.2→0.33.3）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.33.2 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.33.1→0.33.2。无破坏性变更（无工具或配置 schema 变更；`/easydev` RPC 新增只读端点 `update/check`，既有端点行为不变）：插件页 EasyDev 配置卡打开时检查 GitHub 上 `package.json` 的版本，有新版本时在配置卡顶部横幅提醒。**只提醒、不更新**——更新方式仍为终端 `dsh plugin --profile <profile> exec easydev-update`。

- **Host 侧版本检查**（`plugin/lib/update-check.js`、`plugin/settings-rpc.js`）：新增 `UPDATE_MANIFEST_URL`（GitHub raw `package.json`）、`compareVersions`（`x.y.z[-pre]`：三段数值比较，预发布低于同号正式版；两预发布之间仅词法排序，以 `shortcut:` 注释留痕）与 `createUpdateChecker({ fetch, now, ttlMs, timeoutMs, manifestUrl, readLocalVersion })`；`check({ refresh })` 返回 `{ current, latest, hasUpdate, checkedAt, error? }`，请求由 5 秒 `AbortSignal.timeout` 限定，成功与失败结果都在实例内缓存 10 分钟（`refresh: true` 绕过并重取）；离线、非 2xx、非 JSON、版本缺失或非法的任一失败都静默降级为 `{ latest: null, hasUpdate: false, error }`，不抛错。`/easydev` 新增 `update/check`（`refresh` 非布尔先返回 `easydev/invalid-args`；仍走 owner-only 鉴权与 64 KiB/512 KiB 限额）；`apply(ctx)` 每次构建一个 checker 并由闭包绑定其 `check`，缓存跨 RPC 生效。
- **配置卡提醒横幅**（`client/RoleModelSettings.tsx`、`client/SettingsStatusBanners.tsx`、`client/index.tsx`、`client/types.ts`、`client/bundle.js`）：`HostSettingsRpcClient` 增 `checkUpdate(options?)` 与 `UpdateCheckResult`；配置卡挂载时后台调一次 `update/check`（不轮询、不随「重新加载」重复、失败静默、`alive` 守卫防止卸载后 setState），`hasUpdate && latest` 时在顶部横幅末尾以 `easydev-alert--warn` / `role="status"` 提示「EasyDev 有新版本 {latest}（当前 {current}）」并给出更新命令；hero、底部 sticky 操作条摘要与保存/刷新逻辑均未改动。
- **文档**：根 `README.md` 增「更新提醒」条目；`SpecDesign.md` §3.4 的 RPC 清单加入 `update/check` 与提醒语义（打开检查一次、10 分钟缓存、失败静默、不做更新动作、不写会话日志）。
- **回归测试**：新增 `tests/update-check.test.mjs` 7 条（版本比较表、有新版本、同/旧版不提示、四类失败降级、TTL 缓存与 `refresh`、RPC 路由与参数校验/非 owner 拒绝、`apply()` 真实端点接线，先红后绿）；`tests/settings-rpc.test.mjs` 与 `tests/client-contract.test.mjs` 各加 1 条（单例 checker 缓存命中、bundle 内 `checkUpdate` 走 `/easydev` `update/check`）。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）一轮通过，findings 0；审查未亲跑测试与构建，也未在真实 Web UI 复核横幅排版。
- **版本**：`package.json`（0.33.1→0.33.2）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`npm test` 519 项全部通过；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 未运行（本机 python3 无 pytest）。

## 0.33.1 更新说明（2026-12-28）

按小版本（修订）升级：`@local/easydev` 0.33.0→0.33.1。无代码逻辑、配置 schema、工具或 RPC 契约变更；补齐 0.33.0 分流策略收紧在技能发现入口、常驻 persona 提示词与说明文档中的全部对齐点。

- **技能发现与常驻提示对齐**（`skills/easydev/SKILL.md`、`cordis.patch.yml`）：`SKILL.md` frontmatter `description` 补充「缺自动回归验证的 UI 交互/视口反馈变更（如跨区域移操作条/改告警与状态渲染条件）」，并明确纯样式微调仍走日常低风险直改，避免主代理在加载技能前即漏触发；`cordis.patch.yml` 的 `persona.prefix` 同步将 `normal`-signal 改动（含缺少 E2E 自动验证的 UI 交互/布局反馈改动）纳入 `delegate_review(stage: "dev")` 必选范围。
- **说明文档对齐**（`skills/easydev/README.md`、`README.md`）：同步补充 `quick` 的第二视角信号与纯样式微调边界，以及 `normal` 路径对缺自动校验 UI 交互变更的独立审查与局部 P2 条件放行单轮收敛说明。
- **版本**：`package.json`（0.33.0→0.33.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.33.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.32.0→0.33.0。无破坏性变更（无工具移除、无配置 schema/RPC 契约破坏）：模型与运行配置页的操作条改为底部粘性浮动条，并在条内就近镜像保存/刷新状态；同步收紧内置 easydev 技能的分流判定（UI 交互/视口反馈缺自动检查升 `normal`）。

- **配置页浮动操作条**（`client/RoleModelSettings.tsx`、`client/styles.ts`、`client/bundle.js`）：把「刷新模型列表 / 重新加载 / 保存更改」按钮与「● 有未保存的更改 / ✓ 已与 Host 同步 / 加载中」提示从 `.easydev-hero` 移出，改为 `.easydev-page` 末尾的 `.easydev-toolbar`（`position: sticky; bottom: 10px; z-index: 20`，半透明底 + 毛玻璃 + 阴影，≤520px 收紧间距与对齐）吸底显示，修改下方模型路由与角色卡片时无需滚回顶部即可保存。不放进 hero 是刻意的：hero 的 `overflow: hidden` 会自身成为 sticky 滚动容器而使吸附失效。按钮事件、`disabled`、`aria-busy`、文案与 dirty/同步判定与移出前逐字一致。
- **底栏就地状态反馈**（`client/RoleModelSettings.tsx`、`client/styles.ts`）：`.easydev-toolbar` 首位新增两行截断摘要 `.easydev-toolbar-status`（`--ok` / `--warn` / `--error`），优先级与顶部 `SettingsStatusBanners` 一致：错误 > 非法数字草稿 > 模型目录加载失败 > 保存结果提示（含 `!persisted` 与「保存期间有新修改」持久化告警）；`title` 带全文，`aria-hidden` 避免与顶部 live region 重复播报。修复操作条移到底部后，在页面下方点保存/刷新失败时当前视口无反馈、`notice` 期间底栏状态 chip 空白 5 秒的问题；顶部横幅保留权威全文与重试入口。
- **内置 easydev 技能分流收紧**（`skills/easydev/SKILL.md`、`skills/easydev/references/triage.md`）：入口四问第 ③ 项由「无改前检查拦回归？」收紧为「缺覆盖该风险面的自动检查（含 UI 交互/视口反馈）？」；明确 ③ 以能校验本次风险面为准，类型/lint 或静态字符串单测不替代 UI 交互与视口反馈验证；纯样式微调（仅改配色/字号/间距且不动区域归属与条件渲染）仍豁免走 `quick`，但跨区域迁移操作入口/反馈区（如顶栏↔底栏/sticky/弹窗）及修改状态/告警/提示渲染条件或时序须升 `normal`；`normal` 第 2 步补充：仅因单模块 UI 交互/反馈缺自动验证升 `normal` 且无高风险时，按 `review.md`「轻」强度定向核验操作-反馈同屏可见性、条件渲染空窗与遮挡，局部 P2 优先走条件放行单轮收敛。
- **文档**：`SpecDesign.md` 校准配置卡说明（底部粘性浮动操作条、状态摘要镜像的优先级与 `aria-hidden` 约定、不放进 `.easydev-hero` 的原因）。
- **回归测试**：`tests/settings-scenarios.test.mjs` 新增「settings actions live in a sticky footer that mirrors save/refresh status」（sticky 底部定位、bundle 含 `easydev-toolbar-status`、hero 不含按钮/`easydev-actions`、`toolbarStatus` 覆盖 error/invalidNumericKeys/modelsError/notice 四类来源）。
- **独立审查**：`delegate_review`（stage `dev`，agy `gemini-helium-high`）两轮。首轮有条件放行并报 1 条 P2（底栏缺少保存/刷新错误与告警的就近反馈），按建议补齐状态镜像与回归断言后第二轮复核通过（P0/P1/P2 = 0）。技能分流文本为另一会话所作，未纳入本次独立审查，仅做引用锚点与一致性静态核对。
- **版本**：`package.json`（0.32.0→0.33.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`npm test` 510 项全部通过；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 全部通过（本机未安装 pytest，按 stdlib 直接调用）。

## 0.32.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.31.0→0.32.0。无破坏性变更（无工具移除、无既有配置/RPC 契约破坏；新增字段与工具均可选/隔离授予）：`delegate_review` 自动附带只读脱敏 Git Diff 快照（方案 A），新增只读无 shell 工具 `easydev_git_read`（方案 B，仅授予 review 三档角色），同步加固全部 git 调用与敏感路径/临时目录边界；另新增审计摩擦摘要、模型路由 `ruleText` 注释保留、`blockedQuestions` 结构化待决策问题、agy 续聊信息展示与 5s 轮询。

- **审查自动 Diff 快照（方案 A）**（`plugin/lib/git-snapshot.js`、`plugin/role-delegation.js`、`plugin/lib/role-prompt.js`、`plugin/lib/{dsh-subagent-provider,agy-subagent-provider,agy-provider}.js`）：`delegate_review`（`dev`/`standalone`/省略 stage，以及显式传 `baseRef` 的 `design`）按「显式 `baseRef` > 同会话最近 `delegate_dev` 前置快照 > HEAD」选择基线并自动捕获脱敏快照；≤16 KiB 内联，超限落盘 `mkdtemp` 0700 目录内 0600 文件（24 小时惰性清理，`lstat`+uid 校验），落盘路径仅对该文件本体经 `extraReadRoots` 放行给 agy；DSH 路径以随机 nonce 围栏 + 围栏加宽隔离不可信仓库内容；显式 `baseRef` 不可解析返回 `BASE_REF_UNRESOLVED` 拒绝派发；捕获步骤失败标记 `degraded` 并在简报明示，不再把失败折叠成「无改动」。
- **只读无 shell 工具 `easydev_git_read`（方案 B）**（`plugin/lib/git-snapshot.js`、`plugin/lib/delegation-boundary.js`、`plugin/role-delegation.js`）：支持 `status | diff | show | log | blame`；严格校验安全 ref/range 与工作区路径（拒绝 pathspec 魔术语法 `:`/`:(` 与通配符 `*?[]`，经 `resolveRealWithTail` + `isSensitivePath` 拦截，固定经 `--` 传参）；输出 `1024..65536` 字节截断与 fail-closed 脱敏（含 stderr）；仅加入 `REVIEW_ALLOWLIST`（`review`/`designReview`/`standaloneReview`），主会话工具面与其它角色不含。
- **git 调用加固与快照方式变更**（`plugin/lib/git-snapshot.js`）：全部 `execFile('git', ...)` 前置 `SAFE_GIT_GLOBAL_ARGS`（`--no-pager`、`-c core.fsmonitor=false`、`-c diff.external=`、`-c core.hooksPath=<null>`）；`diff`/`show` 追加 `--no-ext-diff --no-textconv`、`blame` 追加 `--no-textconv`、`status` 追加 `--no-optional-locks`；`diff`/`show`/`log` 无条件附加由规则包派生的 `SENSITIVE_DIFF_EXCLUDES`（`.env*`、凭据目录、`.config/gh|gcloud`、`.git`，`icase`）；`capturePreDevSnapshot` 不再调用 `git stash create`（避免仓库可控 `filter.<driver>.clean` 执行），改为 HEAD + dirty 锚点。
- **审计与面板**（`plugin/lib/audit-log.js`、`plugin/lib/audit-aggregator.js`、`client/ContextAuditPanel.tsx`、`client/AgyRunsPanel.tsx`、`client/bundle.js`）：审计聚合新增 `friction`（guard deny/waive、agy 工具/权限拒绝、路由故障转移、低缓存命中角色）、`hasDevWithoutReview`、`delegationsTruncated`；`dispatchId`/`trigger`/`preDevSnapshot` 留痕；agy 面板展示可续聊 / 续聊方式 / 待决策问题，轮询间隔 4s→5s。
- **模型路由配置**（`plugin/config.js`、`client/*`）：模型条目新增可选 `ruleText` 保留 `#` 注释（运行期路由仍只读 `entries`；Host 校验 NUL、≤65536 字符并归一 CRLF→LF）。
- **提示词与 schema**（`plugin/lib/prompts/{review,design}.{prompt.md,schema.json}`）：新增可选 `blockedQuestions`（design 与 review）及 `reachability` / `e2eImpact` / `specScope`（review）。
- **文档**：`SpecDesign.md` 新增 §4.1 Runner 能力矩阵与 Enforced/Told 治理清单，§3.1 校准主会话工具面（`easydev_git_read` 仅在 review 角色白名单）、自动 Diff 快照与只读工具说明；`skills/easydev/references/roles.md`、`README.md` 同步。
- **独立审查**：多轮独立只读静态审查（4 分片 → 2 分片 → 单分片合并终审）；P1/P2 全部关闭，终审 P0/P1/P2 = 0；剩余 3 条 P3（主会话工具面文档失真、快照捕获失败静默为空、`roles.md` 弱断言）已在本版修复并补回归测试。
- **版本**：`package.json`（0.31.0→0.32.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`npm test` 509 项全部通过；`npm run check:client` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 7 项通过（本机未安装 pytest，按 stdlib 直接调用）。

## 0.31.0 更新说明（2026-12-28）

按中版本升级：`@local/easydev` 0.30.4→0.31.0。无破坏性变更（无工具移除、无配置 schema/RPC 契约破坏）：新增会话审计 `byRole` 缓存 token 聚合与面板缓存命中率展示，`wait_agent` 对在途 `agy` 运行的默认等待由 30s 提升至 180s，并按工作流阶段澄清 `delegate_review` 三档路由口径；同步重组根 `README.md`。

- **`wait_agent` 默认等待提升至 180s**（`plugin/lib/unified-control.js`）：新增 `DEFAULT_AGY_WAIT_TIMEOUT_MS = 180_000`，有在途 `agy` 运行且省略 `timeout_ms`（或传 `null`）时默认等待由 30s 提升至 180s，终态到达立即返回；显式 `timeout_ms` 仍按 `[10000, 3600000]` 校验，DSH 子代理路径、`value` 输出 schema 与错误码不变。文档同步：`SpecDesign.md` §3.3、`skills/easydev/references/agy.md`、`cordis.patch.yml` persona（建议长任务显式传 `180000`–`300000`）。
- **会话审计缓存命中率**（`plugin/lib/audit-aggregator.js`、`client/ContextAuditPanel.tsx`、`client/bundle.js`）：`easydev-audit` 的 `byRole` 每个角色新增 `cachedInputTokens` / `cacheWriteTokens`（缺失归 0，不回退 `turnTotals`）；面板主统计新增「缓存命中率」卡、子代理表新增「缓存读/命中率」列，命中率 = `cached / (input + cached + cacheWrite)`，非有限值或总量 ≤ 0 显示 `—`。口径写入 `SpecDesign.md` §3.4。
- **`delegate_review` 三场景语义澄清**（`plugin/lib/delegation-boundary.js` 工具描述、`cordis.patch.yml` persona、`skills/easydev/references/roles.md`、`SpecDesign.md` §3.1、`client/role-meta.ts`、`client/RoleModelSettings.tsx`、`client/bundle.js`）：明确按**工作流阶段**而非对象类型路由——`stage: "design"` 设计审；`stage: "dev"` 仅限本会话实施代码改动后的交付前终审；省略或 `"standalone"` 为用户单独发起的独立审查（已有 diff/PR/存量代码、本会话未改动代码，或用户显式要求独立审查）。路由实现（`resolveRoleForArgs`/`REVIEW_STAGE_ROLES`）未改动。
- **局部修复复用原 `dev` 子代理**（`skills/easydev/references/engineering.md`、`full.md`）：满足 4 项条件（原 `dev` 子代理仍可续聊、修复严格落在原 `writeSet` 内、待修项已过源码反证核查且目标明确、该子代理累计修复追问 ≤ 2 轮）时优先 `send_message` 原地修复以复用前缀缓存，否则新起 `delegate_dev`。
- **文档**（`README.md`）：重组为「快速安装 / 更新 / 卸载 → 为什么用 EasyDev → 怎么用（切换模式 / 配置角色模型 / 日常使用场景 / 查看进度与成本审计）→ 模型路由配置示例 → 开发 → 推荐搭配」，新增 Magpie 接入指引，推荐搭配中保留 EasyDSH；`delegate_review` 角色表改为按工作流阶段路由，审计面板说明补「缓存命中率」。
- **回归测试**：`tests/role-delegation.test.mjs`（`wait_agent` 默认 180s / `null` 同默认 / 显式 15s 生效）；`tests/commands-audit.test.mjs`（`byRole` 缓存字段断言、`tokenUsage` 缺失时 input/output 回退 `turnTotals` 且缓存字段为 0、冷子会话带 `projections` 夹具）；`tests/client-contract.test.mjs`（persona 与工具描述新文案断言）。
- **独立审查**：`standaloneReview` 独立审计未提交变更（代码/技能/规格共 16 文件），P0/P1/P2 = 0，不阻断；`README.md` 重排发生在本次审计之后，仅作静态核对，未纳入独立审查。
- **版本**：`package.json`（0.30.4→0.31.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`node --test tests/*.test.mjs` 501 项全部通过；`node scripts/build-client.mjs --check` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 7 项通过（本机未安装 pytest，按 stdlib 直接调用）。

## 0.30.4 更新说明（2026-12-27）

按小版本（修订）升级：`@local/easydev` 0.30.3→0.30.4。无工具面、RPC 契约或配置键变更；集中修复命令/路径护栏绕过与 fail-open、只读 agy 权限边界、agy 启停生命周期与统一控制面脱敏，并校准配置 schema、路由摘要与文档口径。

- **命令护栏**（`plugin/guard/command-guard.js`）：
  - 规则包缺失/损坏/哈希不符时 `checkCommand` 改为 fail-closed 拒绝（此前静默跳过 `.env`、凭据路径与固定前缀密钥检查）。
  - 全量环境变量导出的管道白名单（`isSafeEnvPipe`）拒绝导出段自身带非安全汇输出重定向，修复 `printenv > out.txt | grep "^PATH="`、`env >| out.txt | grep "^PATH="` 等把全部环境变量明文写入普通文件却因下游 `grep` 形状被放行的绕过（`2>/dev/null` 等安全汇仍放行）。
  - 输出重定向目标（`>`/`>>`/`>|`/`N>`/`&>`/`&>>`/`>&word`/`<>`/`<>word`/`N<>word`）逐一校验 `envFile` 与 `isSensitivePath`（不做凭证路径放行），仅 `>&N`/`>&-` 与安全汇（`/dev/null` 等）放行；`splitOutsideQuotes` 不再把 `>|`（noclobber 覆盖重定向）当作管道切开，且 `stripRedirects`/`unwrapCommand` 统一以 `STANDALONE_REDIRECT_RE`/`ATTACHED_REDIRECT_RE` 把 `>|`（含 `1>|`/`2>|`/`>|word`）与其目标 token 一并剥离（避免 `printenv/env >| out.txt` 绕过全量环境变量导出护栏或 `rm -rf dist >| out.txt` 误拦）；修复 `echo x > .env`、`> .git/hooks/pre-commit`、`>&~/.dsh/easydev-guard-ignore`、`<> .env` 等绕过。
- **符号链接与 `..` 路径解析**（`plugin/lib/shared.js`、`plugin/guard/path-guard.js`、`plugin/guard/readonly-shell.js`、`plugin/guard/waiver.js`、`plugin/lib/agy-permission.js`、`plugin/lib/delegation-boundary.js`、`plugin/lib/dsh-subagent-provider.js`）：`resolveRealWithTail` 改为自左向右逐段解析符号链接后再处理 `..`（含 Windows `\\?\`/UNC 前缀），文件工具敏感路径拦截、`rm -rf` 可重建目录判定、身份密钥 `-i` 位置校验、只读 shell 白名单 cwd 归属与 `easydev-guard-ignore` 豁免均改用真实路径并在解析失败/越界时 fail-closed；修复 `symlink/../target` 绕过。
- **只读 agy 权限边界**（`plugin/lib/agy-permission.js`、`plugin/lib/agy-subagent-provider.js`、`plugin/lib/agy-acp-client.js`、`SpecDesign.md` §3.3、`skills/easydev/references/{agy,roles}.md`）：去掉 macOS `readOnlySandbox` 跳过 `readonly-shell.js` 白名单的例外，只读角色在所有平台先过只读白名单再经 `commandCheck`（macOS Seatbelt 仅作写操作纵深防御）；新增 `extraReadRoots` 允许只读角色 `read`/`search` 访问随包发布的 `skills/`，写操作仍限 cwd 与 writeSet。
- **agy 运行生命周期**（`plugin/lib/agy-provider.js`）：
  - 启动期超时/取消单路径收口（`handle.starting`），避免 `timed_out`/取消被 catch 覆写为 `AGY_START_FAILED`、丢句柄与对路由熔断器双重计数；用户取消返回 `AGY_CANCELED`，不触发 failover。
  - `deadline` 超时保留 `cancelGraceMs` 宽限期后再 `forceKill`/`dispose`，晚到结算清理宽限定时器；`disposeAll` 清理宽限定时器。
  - `AGY_RUN_ID_RE` 补齐 `research` 前缀（7 档一致），已回收/未知 `agy-research-*` 返回 `AGY_RUN_NOT_FOUND`。
  - 启动期失败/超时持久化 `errorMessage` 并在历史记录透出；最新运行因 `AGY_TOOL_DENIED` / `AGY_EMPTY_OUTPUT` 失败的会话拒绝续聊。
- **统一控制面脱敏**（`plugin/lib/unified-control.js`）：`wait_agent` / `send_message` / `interrupt_agent` 的 agy 富载荷在写入模型可见 `content` 前按规则包 `sanitizeJson`（覆盖嵌套字段），规则包不可用时 fail-closed 返回 `REDACTION_UNAVAILABLE`；修复此前绕过 `guard.js` 本地脱敏的问题。
- **配置 schema 与路由摘要**（`plugin/config.js`、`plugin/lib/model-router.js`）：`roleSchema` 移除 `provider`/`model`/`reasoningEffort` 字段级默认，避免 Schemastery `Schema.transform` 在 `validateRoleConfig` 前注入跨 provider 默认（手改 profile YAML 切 provider 报错；省略 `provider` 的部分对象统一按 `validateRoleConfig` 的 `inherit` 处理）；`nextSwitchAt` 改用解析后的 binding 签名并接收 `roleConfig`，不再误报互补时段切换。
- **技能账本**（`skills/easydev/scripts/ledger.py`）：按 `os.name == 'nt'` 切换 `msvcrt`/`fcntl` 文件锁（30s 超时、50ms 轮询），补 `O_BINARY`、无 `O_NOFOLLOW` 平台的 `islink` 回退、`os.replace` 的 Windows `PermissionError` 重试与 stdout/stderr UTF-8 配置。
- **文档校准**：`README.md`（`easydev-guard:allow` 仅豁免写入固定前缀扫描与读取 `contextual-secret`，不豁免 `env-secret-assignment` 与固定前缀读取脱敏）、`skills/easydev/references/{triage,design}.md`（DSH 默认角色 `reasoningEffort: 'inherit'`，`high` 仅在省略字段时兜底）、`skills/easydev/references/{agy,roles}.md` 与 `SpecDesign.md` §3.3 只读 shell 边界口径。
- **回归测试**：`tests/guard.test.mjs`、`tests/agy-permission.test.mjs`、`tests/agy-provider.test.mjs`、`tests/role-delegation.test.mjs`、`tests/model-router.test.mjs`、`tests/presets-config.test.mjs` 补对应断言（含 mock 模拟 Schemastery inner default 执行顺序、`>|` 的 `printenv/env >| out.txt` 拦截与 `rm -rf dist >| out.txt` 放行；`rm -rf` 逃逸用例改用非临时、非敏感系统目录 `/usr/share` 作为解析目标，避免 `tmpdir()` 被按设计视为可重建临时目录）。
- **独立审查**：6 分片只读全仓审查 → 5 分片复审 → 1 次单次合并终审，共 3 轮；P1/P2 全部关闭，终审通过。
- **版本**：`package.json`（0.30.3→0.30.4）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`node --test tests/*.test.mjs` 499 项全部通过；`node scripts/build-client.mjs --check` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 7 项通过（本机未安装 pytest，按 stdlib 直接调用）。

## 0.30.3 更新说明（2026-12-27）

按小版本（修订）升级：`@local/easydev` 0.30.2→0.30.3。修复统一控制面 4 个工具的输出违反 DSH 严格输出 schema 导致 `INVALID_TOOL_OUTPUT`（`wait_agent` / `list_agents` / `send_message` / `interrupt_agent` 在 agy 路径上返回结果被宿主拒收、结果对主代理不可达），并修复 GitHub Actions 在本仓库 SHA-256 对象格式下 checkout 失败。

- **统一控制面输出契约**（`plugin/lib/unified-control.js`、`plugin/role-delegation.js`）：DSH 0.4.0-rc.1 对 `wait_agent` / `send_message` / `interrupt_agent` / `list_agents` 的 `value` 做 `additionalProperties: false` 严格校验（分别只允许 `{ timedOut }`、`{ messageId }`、`{ accepted }`，`list_agents` 的 `agents[].status` 限定为 `running|inactive|corrupt|unsupported|unavailable`）。现 `value` 只写宿主声明字段；EasyDev 的 agy 载荷（`agyResults` / `runningAgy` / `pendingAgyResults`、续聊回执 `runId` / `round` / `continuedFrom`、取消细节 `canceled` / `status` / `idempotent`）改由新增的 `createUnifiedControlContentMiddleware`（`tools/post-execute`）写入模型可见的 JSON 文本 `content`。`list_agents` 的 agy 行 `status` 归一为 `running` / `inactive`，真实 agy 状态写在其 `description` 的 `agyStatus=<status>`。
- **提示词与文档口径**（`cordis.patch.yml` persona、`SpecDesign.md` §3.1/§3.3、`skills/easydev/references/{agy,environment}.md`）：同步说明 `value` 与 JSON 文本 `content` 的分工。
- **CI checkout**（`.github/workflows/ci.yml`）：本仓库对象格式为 `extensions.objectformat=sha256`，`actions/checkout` 以 SHA-1 `git init` 后按提交 id 抓取必然失败，改为 `git init --object-format=sha256` + 按 `GITHUB_REF` 名称抓取 + detached checkout。
- **Node 22 测试稳定性**（`tests/agy-acp-client.test.mjs`、`tests/agy-provider.test.mjs`）：两个测试文件各自持有 1 个 ref 的 keep-alive interval（末个用例后清除），避免事件循环在等待产品刻意 `unref()` 的 RPC / 等待 / 截止定时器时提前排空、后续用例被 `cancelledByParent` 连带取消（首次 CI 实跑 434 通过 / 57 cancelled 即此因）。
- **回归测试**（`tests/role-delegation.test.mjs`）：新增宿主 schema 断言助手 `assertHostControlValue`，覆盖 4 个工具在 agy 路径上的 `value`；断言富载荷经 post-execute content 投递且每次调用只投递一次；并覆盖终态 agy 行在 `list_agents` 归一为 `inactive` 且 `description` 带 `agyStatus=completed`。
- **版本**：`package.json`（0.30.2→0.30.3）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`node --test tests/*.test.mjs` 491 项全部通过；`node scripts/build-client.mjs --check` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 7 项通过（本机未安装 pytest，按 stdlib 直接调用）。

## 0.30.2 更新说明（2026-12-27）

按小版本（修订）升级：`@local/easydev` 0.30.1→0.30.2。修复 DSH 宿主加载 `easydev` preset 时因 `easydevAuditLog` 未声明隔离域导致新建会话失败的问题，无配置 schema、工具或 RPC 契约变更。

- **修复 preset 隔离域声明与 guard 挂载位置**（`cordis.patch.yml`）：在 `easydev-runtime.isolate` 中补充 `easydevAuditLog: true`，并将 `@local/easydev/guard` 移入 `easydev-runtime.config` 与 `easydev-role-delegation` 共享同一隔离域中的 `easydevAuditLog` 服务，解决 `agent-preset/invalid: Preset services require isolate realms: easydevAuditLog`。
- **回归测试**（`tests/policy.test.mjs`）：补充断言校验 `cordis.patch.yml` 中 `easydev-runtime.isolate` 完整覆盖全部 4 个 preset 服务（`easydevStateStore`、`easydevService`、`easydevRoleDelegation`、`easydevAuditLog`）。
- **版本**：`package.json`（0.30.1→0.30.2）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.30.1 更新说明（2026-12-27）

按小版本（修订）升级：`@local/easydev` 0.30.0→0.30.1。仅新增「搭配推荐」文档与版本号同步，无代码、配置 schema、工具或 RPC 契约变更。

- **推荐搭配 EasyDSH**（根 `README.md` 新增「推荐搭配：EasyDSH（远程访问 DSH）」小节；`DETAIL.md` 新增「搭配推荐」小节）：介绍 [`chenpey/easysuite/easydsh`](https://github.com/chenpey/easysuite/tree/main/easydsh)（包名 `easydsh`）——把本机 DSH Web UI 经 Cloudflare Tunnel + Access 发布到一个固定 HTTPS 域名，手机、平板或另一台电脑的浏览器登录后即可直接进入自己的 DSH，无需开放入站端口；给出其官方安装 / 更新 / 卸载三条 `dsh plugin --profile desktop` 命令（安装用 `github:chenpey/easysuite#main&path:/easydsh`，凭据保存在 DSH Credentials）；并说明两者同为独立 DSH 插件、互不依赖（EasyDSH 侧文档未提及 EasyDev，本推荐为 EasyDev 侧建议）、许可同为 MIT + No Capture License (MITNC-1.1)。
- **版本**：`package.json`（0.30.0→0.30.1）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：本次仅文档改动，仍复核 `node --test tests/*.test.mjs`（491 项全部通过）、`node scripts/build-client.mjs --check` 与 `node scripts/compose-rules.mjs --check`。

## 0.30.0 更新说明（2026-12-27）

按中版本升级：`@local/easydev` 0.29.1→0.30.0。含**破坏性工具面收缩**（主会话移除 `agy_wait` / `agy_cancel` / `agy_continue`，工具面 22→19）与 6 项能力增强，并新增 GitHub Actions CI 门禁。

- **统一子代理控制面**（新增 `plugin/lib/unified-control.js`）：主会话不再暴露 `agy_wait` / `agy_cancel` / `agy_continue`（`plugin/policy.js` 的 `OWN_TOOLS`、`cordis.patch.yml` 的 `tool-policy.allow` 与 `persona.prefix`、`scripts/sdk-smoke.mjs` 必选/禁止清单同步），改由 DSH 原生 `wait_agent` / `send_message` / `interrupt_agent` / `list_agents` 经 `tools/execute` 中间件同时桥接 DSH 子代理与 `agy` 运行（中间件返回值仍经 `guard` 的 `tools/post-execute` 脱敏）：`wait_agent` 按原生契约校验 `timeout_ms`（安全整数 `10000..3600000`，`null`/缺省取 30000，否则 `WAIT_INVALID_TIMEOUT`），先立即排空已终态未收取的 agy 结果（16 KiB 预算，超出部分保持 pending），纯 agy 在途时等待首个终态，DSH 与 agy 混合在途时以关联 `AbortController` 做 `Promise.race`；`send_message` 命中 agy 走同会话续聊并校验终态、归属与 `maxActiveShards`；`interrupt_agent` 幂等取消且**不丢弃**尚未被收取的终态载荷；`list_agents` 合并 agy 运行行并同步 `running` 计数与 `Subagent capacity: running=N` 文本头。`plugin/lib/agy-provider.js` 新增 `agentId` / `collected` 收集态与 `resolveTarget`（`agy-<role>-<uuid>` 严格识别 + `parentSessionId` 归属校验）/ `listAgentRows` / `hasPendingOrActive` / `activeSummaries` / `collectSettledRuns` / `waitAny`，`agy` 运行 `name` 与 DSH 同规则校验（拒 `lead`）。内部 `handleAgyWait` / `handleAgyCancel` / `handleAgyContinue` 保留，侧栏 `agy/list` / `agy/cancel` RPC 不变。
- **并行 writeSet 冲突检测**（`plugin/lib/delegation-boundary.js`、`plugin/role-delegation.js`）：新增 `findWriteSetConflicts`（`resolveRealWithTail` 规范路径 + 精确重合与父子目录包含 + darwin/win32 大小写折叠），在 `withDispatchLock` 内跨 DSH 在途、agy 在途与 pending 统一校验，命中 fail-closed 返回 `WRITESET_CONFLICT`（不触发故障转移）；`send_message` 续聊继承的 `writeSet` 同样参与校验。
- **路由熔断器与跳数上限**（新增 `plugin/lib/route-breaker.js`）：`auth`（`MODEL_NOT_AUTHORIZED`）1 次冷却 30 分钟、`rate_limit`（429 / quota / rate_limit / insufficient）1 次冷却 60 秒（优先解析 `Retry-After`，夹逼 1–300 秒）、`transient`（5xx / timeout / overloaded / unavailable / `AGY_START_FAILED` / `AGY_TIMEOUT`）连续 2 次冷却 30 秒；冷却期取 `max` 不被后续失败缩短，到期半开探测、单次成功重置；全部候选均在冷却时自动 fail-open，被 `canAttempt` 全部否决返回 `ROUTING_ALL_CANDIDATES_VETOED`；新增 `maxFailoverAttempts`（默认 4，即最多 4 个候选尝试）；agy 异步终态仅按结构化 `status`（`timed_out` / `failed`）与 `errorCode` 回灌，用户取消与工具拒绝不计为模型故障。
- **护栏与路由 JSONL 审计日志**（新增 `plugin/lib/audit-log.js`，注册为 `easydevAuditLog` 服务）：默认写入 `$DSH_HOME/cache/easydev/audit-events.jsonl`（`EASYDEV_AUDIT_LOG_PATH` 可覆盖，目录 0700 / 文件 0600），单文件 2 MiB 轮转并保留最近 3 代，另留 200 条内存环；记录 guard `deny` / `withhold` / `redact` / `waive` 与 routing 的候选尝试、切换次数与耗时；字段白名单，不落盘 prompt、文件内容或密钥原文，摘要中的路径先经 `redactText`。
- **敏感路径扩展与 fail-closed**（`plugin/guard/path-guard.js`、`guards/redaction-rules.json`）：读写拦截 `.git/hooks`、`.git/config`、`.git-credentials`，写侧拦截整个 `.git` 目录；从 cwd 向上解析 worktree / submodule / `--separate-git-dir` 的 `gitdir:` 指针并继承同等保护，`.git/modules/<name>/{hooks,config}` 同等拦截；符号链接链不可解析（ELOOP / 超 16 跳）按 fail-closed 拒绝；`~/.claude`、`~/.codex`、`~/.gemini` 仅家目录拦截（项目级放行），规则包与 `guards/redaction-rules.sha256` 同步更新。
- **最小误报豁免**（新增 `plugin/guard/waiver.js`）：行内标记 `easydev-guard:allow` 仅豁免当行（`\r\n` / `\r` / `\n` 均按行切分）的写入固定前缀扫描与读取上下文脱敏；用户级忽略文件 `$DSH_HOME/easydev-guard-ignore`（`EASYDEV_GUARD_IGNORE_PATH` 可覆盖，位于仓库外且禁止代理写入）按相对路径 glob 豁免写入固定前缀与 `read` 结果的上下文规则，模式长度、通配符数量与条数均有上限；硬不变量永不豁免（`[REDACTED:<Rule>]` 写回、网关 `{{...}}` 占位符、敏感路径、读取侧固定前缀脱敏）；每次豁免记入审计日志（`action: "waive"`）。
- **CI 门禁**（`.github/workflows/ci.yml`、`package-lock.json`、`scripts/compose-rules.mjs`）：Node 22 + Python 3.12，`permissions: contents: read`，`timeout-minutes: 10`，依次执行 `npm ci`、`npm test`、`npm run check:client`、`node scripts/compose-rules.mjs --check`、`npm run test:py`；`compose-rules.mjs` 新增 `--check` 漂移校验（漂移或缺文件时置非 0 退出码）；新增 `package-lock.json` 锁定 `esbuild` 依赖树。
- **文档与文案**：根 `README.md` 补误报豁免、审计日志、熔断参数与 `WRITESET_CONFLICT` 说明；`SpecDesign.md` 与 `skills/easydev/references/{agy,roles,environment,parallel,design,full,triage,review}.md` 统一为统一控制面口径；`client/RoleModelSettings.tsx` 设置卡脚注与 `client/bundle.js` 同步；`locale/{zh,en}.json` 插件简介改写为能力概述。
- **版本**：`package.json`（0.29.1→0.30.0）、`package-lock.json`、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`node --test tests/*.test.mjs` 491 项全部通过；`node scripts/build-client.mjs --check` 通过；`node scripts/compose-rules.mjs --check` 通过；`skills/easydev/tests/test_ledger.py` 7 项全部通过（本机未安装 pytest，按 stdlib 直接调用；CI 内由 `pip install pytest` 后 `npm run test:py` 覆盖）。

## 0.29.1 更新说明（2026-12-27）

按小版本（修订）升级：`@local/easydev` 0.29.0→0.29.1。仅更新插件页说明文案，无代码、配置 schema、工具或 RPC 契约变更。

- **插件说明扩写**（`locale/zh.json`、`locale/en.json`）：`meta.description` 由一句扩为四句简介（五角色隔离协作、DSH/`agy` 分时省钱路由与自动切换、纯 JS 运行期安全护栏、全局规范同步与内置技能），并补上与 README 一致的安装、更新、卸载三条 `dsh plugin` 命令。
- **版本**：`package.json`（0.29.0→0.29.1）、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。

## 0.29.0 更新说明（2026-12-27）

按中版本升级：`@local/easydev` 0.28.1→0.29.0。内置技能挂载从 `dsh-skill-filesystem` 的 `bundledSkillDir: ./skills` 改为包内自研提供者 `@local/easydev/bundled-skills`（零复制）；配置 schema、既有工具与 RPC 契约保持兼容，仅新增插件模块与子路径导出。

- **新增 `@local/easydev/bundled-skills` 提供者**（`plugin/bundled-skills.js`、`package.json` 的 `./bundled-skills` 导出）：以 `PACKAGE_ROOT` 绝对路径注册 `easydev` / `easyresearch` 两个内置技能（`provider: "easydev-bundled"`、`source: "bundled"`、`rank: 600`），`list`/`get` 直接读取 `skills/<name>/SKILL.md`，零复制且不依赖进程 cwd；frontmatter 解析支持折叠/字面/引号/纯量 description，ENOENT/ENOTDIR 与解析失败按持久失败处理（`complete: true`、`get` 返回 `undefined` 并触发 `invalidate`），其余读错误使 `complete: false` 并由 `get` 重抛，warn 按技能名去重；`ctx.effect` 负责注销 provider。
- **修复技能挂载随 cwd 漂移并遮蔽 DSH 内置技能**（`cordis.patch.yml`）：移除 `dsh-skill-filesystem` 的 `bundledSkillDir: ./skills`（该路径按 `process.cwd()` 解析，且会覆盖 `DSH_BUNDLED_SKILL_DIR`），改为挂载 `easydev-bundled-skills`，使 EasyDev 内置技能与 DSH 自带技能同时可见。
- **探针与测试**（`scripts/sdk-tool-surface-probe.mjs`、`scripts/sdk-smoke.mjs`、`tests/bundled-skills.test.mjs`、`tests/presets-config.test.mjs`）：live 冒烟新增 `skillProbe`，断言技能目录含 `easydev` / `easyresearch`、加载结果 `provider` / `source` / `contentLength` 与 `resourceBasePath` 以 `/skills/<name>` 结尾；新增 provider 单测（真实双技能加载、frontmatter 变体、相对 `skillsRoot` 拒绝、缺失/损坏技能的持久失败语义与 warn 去重），并更新装配断言（导出、挂载项、禁止 `bundledSkillDir`、inject 数组）。
- **文档校准**：`SpecDesign.md`、`skills/easydev/README.md`、`skills/easyresearch/README.md`、`plugin/lib/rules-sync-core.js` 注释与 `cordis.patch.yml` 头部注释改为 `@local/easydev/bundled-skills` 口径。
- **版本**：`package.json`（0.28.1→0.29.0）、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步。
- **测试**：`node --test tests/*.test.mjs` 478 项全部通过；`node scripts/build-client.mjs --check` 通过；live `scripts/sdk-smoke.mjs` 需在 DSH 运行环境执行。

## 0.28.1 更新说明（2026-12-27）

按小版本（修订）升级：`@local/easydev` 0.28.0→0.28.1。仅补许可合规声明与归属措辞，无行为、配置、工具或 RPC 契约变更。

- **Apache-2.0 §4(b) 变更声明**（`skills/easyresearch/SKILL.md`）：frontmatter 内新增一行 YAML 注释，声明该文件改写自 `google-gemini/demolab` 的 `skills/deep-research/SKILL.md`（Apache-2.0，Copyright Google LLC）、改写者 `chenpey`，并指向同目录 `README.md` 与 `LICENSE`；YAML 注释不进入技能目录与模型上下文，正文零增量。
- **归属措辞细化**（`skills/easyresearch/README.md`）：上游许可一条明确为 `Copyright Google LLC`，并补「变更声明（Apache-2.0 §4(b)）」条目说明声明位置与归属全文出处。
- **版本**：`package.json`（0.28.0→0.28.1）、`SpecDesign.md` 与根 `README.md` 的「当前版本」同步，技能 README 仍只写指针不写字面量。

## 0.28.0 更新说明（2026-12-27）

按中版本升级：`@local/easydev` 0.27.1→0.28.0。本次只收敛 `skills/easydev` 技能指令的上下文注入开销（三项纯 Markdown 文案规程变更）并统一版本号口径，无运行时代码、提示词模板、JSON Schema、配置、工具或 RPC 契约改动。**版本号单源**：`package.json` 为唯一真源，`SpecDesign.md` 与根 `README.md` 的「当前版本」为镜像；技能不再单独维护版本号——`skills/easydev/SKILL.md`（原独立 `2.x` 串）与 `skills/easyresearch/SKILL.md`（原 `1.6.0-easydev`）均移除 `metadata.version`，`skills/easydev/README.md` 改为指向包版本。**来源信息出 Skill、入 README**：`skills/easyresearch/SKILL.md` 同时移除 `metadata.author` 与 `metadata.origin`，上游链接、上游 Apache-2.0 许可与本地改写说明统一由 `skills/easyresearch/README.md` 承载；旧 `2.x` 条目仅作历史保留。

- **`review.md` 主代理免整份预载护栏 + 消除硬编码行号**（`skills/easydev/references/{review,full,triage,engineering}.md`）：`review.md` 文首新增引用块，明示本文件与 `review-bar.md` 面向独立审查者（审查者仍照常读全），主代理调度仅传路径（`agy` 自动注入 `review-bar`），确需核定级或条件放行口径时先 `grep` 定位标题再分段读对应小节（如 `## 3. 定级` 至 `## 4.`），禁整份读入主会话；`full.md`、`triage.md`、`engineering.md` 共 4 处硬编码的 review-bar §3 行号区间统一改为标题锚点定位分段读（`review-bar.md#3-定级` 锚点与残余风险口径不变，`review-bar.md` 及其共享标记区间未动）。
- **`full`/`normal` 分阶段按需加载斩断参考手册链式瀑布读**（`skills/easydev/references/{full,triage}.md`）：`full.md` 新增「按阶段按需加载（禁开局通读全手册）」条目、`triage.md` 的 `normal 流程` 顶部新增「按需加载」引用块——开局只读本页与必读角色/配置页，其余手册（`design.md`、`engineering.md`、`parallel.md`、`agy.md`、`workspace.md`、`clarify.md`）仅在命中触发条件时补读。
- **同审查者增量续审在 `agy` 路径默认 `agy_continue`**（`skills/easydev/references/{agy,full,triage,design,review}.md`）：`agy.md` 收口「终审新实例 vs 续审复用」单一对照规则——`full` 修复后终审仍必须新起 1 次 `delegate_review(stage: "dev", specRef)`（禁以 `agy_continue` 替代）；`full` 原审中间复审、设计 `d≥2` 增量复审与触顶后授权补轮确认、`normal` 非条件放行局部 P2 定向复审默认对上轮 `runId` 调 `agy_continue`，仍计 `d`/`r` 预算或审次，续轮 prompt 须附本轮修订/修复 diff、上轮必关项及对应复审范围与 `r≥2` 防漂移口径，遇 `AGY_RUN_NOT_FOUND`/`AGY_SESSION_NOT_FOUND`/`AGY_CONTINUE_UNAVAILABLE` 按对应 `stage` 回退新派发 `delegate_review`。

## 0.27.1 更新说明（2026-12-27）

按小版本（修订）升级：`@local/easydev` 0.27.0→0.27.1。仅补写本更新日志并把 `SpecDesign.md` 的版本号同步到 `0.27.1`，无代码、配置 schema、工具或 RPC 契约变更。

## 0.27.0 更新说明（2026-12-27）

按中版本升级：`@local/easydev` 0.26.0→0.27.0（**含破坏性变更**，见下）。移除全部旧版本配置兼容层，加固卸载脚本，并为只读 `agy` 角色加上 macOS 只读沙箱与有界 shell 纠偏。

- **破坏性：删除旧配置兼容层**（`plugin/config.js`）：删除 `runner`→`provider`、旧路由 `routes[].candidates[]`→`entries[]`、旧 `budgets` / `timeZone` / `off` 的迁移与逐字段恢复（`migrateLegacy*`、`recover*OnLoad`、`LEGACY_EFFORTS`、`stripUnknownRoleFields`、`defaultLoaderWarn` 及旧 `config/update` 热重载监听）。Cordis Loader `Schema.transform` 与所有写入路径统一走 `normalizeEasyDevConfig` 严格校验，遇未知/非法键直接抛 `TypeError` 拒绝；仅当损坏配置绕过 Schema 进入 `apply()` / `loader/volatile-update`（或宿主 `config.get()` 抛错）时才告警并整体回退 `DEFAULT_CONFIG`。
- **破坏性：规则同步与备份严格化**（`plugin/lib/rules-sync-core.js`）：`SHADOWED_SKILLS` 收窄为 `['easydev', 'easyresearch']`；删除旧软链接管（`KNOWN_LEGACY_LINK_RE` 与 `.config/agent-rules` / `easy_ai` / 旧名路径识别），符号链接一律判非托管；托管 `AGENTS.md` 必须带 `<!-- easydev:managed` 标记（删除无标记 `# 全局工作规则` 启发式）；`rollbackSync` 强制要求 64 位 hex `managedSha256`，不再为无该字段的旧备份降级为仅验标记。
- **破坏性：agy 模型磁盘缓存严格格式**（`plugin/lib/model-catalog.js`）：缓存固定为 `{ savedAt, models, entries }`，缺 `entries` 或 `entries` 未覆盖有效 `models` 的旧格式文件一律视为 cache miss 并重新探测 `agy models`，不再回退裸 slug 标签；写入侧始终写全 `entries`。
- **清理遗留与文档校准**：卸载器删除 v0.18 前 `pureagy` 临时目录/日志清理逻辑；删除 `AGY_ACP_MIGRATION_DESIGN.md` 与 `AGY_ACP_MIGRATION_PLAN.md`；移除 `.gitattributes` / `.gitignore` 中指向已删路径的条目及 `model-router.js` / `session-classifier.js` 旧注释；`SpecDesign.md`、`README.md`、`skills/easydev/references/environment.md` 同步严格校验、缓存契约与沙箱说明；测试夹具同步为严格格式。
- **卸载脚本加固**（`scripts/easydev-uninstall.mjs`）：① 托管 `AGENTS.md` 与 `composeRulesText()` 逐字节比对——仅完全一致才删除，带标记但被用户修改则保留并提示；② `pnpm remove --offline --ignore-scripts`：超时 15s→60s、`maxBuffer` 10 MiB、拒绝以 `-` 开头的 key，超时/失败回退直删时若存在 `pnpm-lock.yaml` 在 notes 提示手动 `pnpm install`；③ 清理当前用户 `<tmpdir>/easydev-agy-overflow[-<uid>]`（校验非软链接、目录、位于 tmpDir 内且 POSIX 下属主为当前 uid）；④ `applyUninstall` 逐 action（含逐个 bin shim）错误隔离并返回 `failures`，CLI 有失败项时 stderr 汇总并以退出码 1 退出。
- **agy 只读角色 macOS Seatbelt 沙箱**（`plugin/lib/agy-acp-client.js`、`agy-provider.js`、`agy-subagent-provider.js`、`agy-permission.js`）：macOS 下只读角色（无 `write` / `edit` / `bash` 权限）改由 `/usr/bin/sandbox-exec -p <profile> agy …` 启动（去掉内层 `--sandbox` 避免嵌套），Seatbelt 规则锁死 `cwd` 与 `$HOME` 写权限、仅放行 `~/.gemini`、`~/Library/Caches`、`~/Library/Application Support/antigravity-cli` 与临时目录；只读沙箱生效时 `execute` 跳过只读命令白名单、仅由 `commandCheck` 审核（写权限由 OS 沙箱保证）；非 macOS 或可写角色仍用 `agy acp --sandbox --process-per-session`。
- **有界只读 shell 纠偏与白名单**：只读角色因 shell 白名单被拒且空输出时，同会话纠偏续轮由 1 次改为最多 2 次（`MAX_READONLY_SHELL_RECOVERIES`），末次明确要求不再调 shell、直接输出结论（`plugin/lib/role-prompt.js` 的 `finalAttempt` 模板）；`plugin/guard/readonly-shell.js` 扩充只读 git/grep 子命令 flag 白名单（`--others`、`--exclude-standard`、`--porcelain`、`--untracked-files` 等，仍禁 `-c` / `-C` / `-o` / `--output`）。
- **测试**：`node --test tests/*.test.mjs` 474 项全部通过；`node scripts/build-client.mjs --check` 通过。

## 0.22.0 更新说明（2026-12-27）

按次版本（Minor）升级：`@local/dsh-pure` 0.21.1→0.22.0（**无破坏性变更**：配置 schema、既有工具与 RPC 契约全部保持兼容，本次只新增能力与一处 UI 展示）。

- **新增 `agy_continue(runId, prompt)` 同会话多轮追问**：对已终态的 agy 运行在同一 ACP 会话里发起下一轮。Host 每轮新起 `agy acp` 子进程并按 agy 通告的能力恢复会话 —— `agentCapabilities.sessionCapabilities.resume` 存在且不为 `false` 时用 `session/resume`（**不回放历史**），否则用 `session/load`（会先以 `session/update` 回放整段历史再回包，回放内容被丢弃且不再外发 `onEvent`）；恢复后照旧钉死 `mode=default` 并重下发配置模型。`role` / `mode` / `cwd` / `writeSet` 权限范围继承源运行，回执是**新的** `runId`，终态仍用 `agy_wait` 收取。
- **轮次血缘与载荷**：`round` 从 1 起逐轮 +1 并总是锚定该 ACP 会话的**最新一轮**（误传旧轮 `runId` 也会得到正确的 `round` / `continuedFrom`）；`round > 1` 的派发回执、终态载荷、`agy/list` 行（running 与 history，含 store-only 行）与 `pureStateStore` agy 记录都带 `round` / `continuedFrom`。终态 `text` 取 `session/prompt` 返回的本轮增量，回放不会串进新一轮。
- **路由、并发与校验**：`provider: "auto"` 角色按当前时段重新解析路由并优先复用与源运行同模型（其次首个可用）的 agy 条目，完全无 agy 候选才报 `AGY_CONTINUE_UNAVAILABLE`；续聊占一个 `workflow.maxActiveShards` 槽位（句柄注册即释放占位，结算释放槽位），同一 `acpSessionId` 由带归属令牌的占坑互斥（并发追问只有一次起进程），畸形入参在占槽前即报 `INVALID_ARGS`。
- **新增错误码**：`AGY_RUN_NOT_TERMINAL`（源运行在途或同会话已有在途追问）、`AGY_CONTINUE_UNAVAILABLE`（无 ACP 会话 / 角色已改投其他 provider）、`AGY_SESSION_NOT_FOUND`（agy 侧会话已不存在，提示重新派发角色工具；**仅续聊上下文**，首轮启动失败仍为 `AGY_START_FAILED` 以保住路由 failover 语义）。
- **白名单与可观测性**：`agy_continue` 加入 `plugin/policy.js` 的 `OWN_TOOLS`、`cordis.patch.yml` 的 `tool-policy.allow` 与 preset persona；侧栏「Agy 智能体」卡片为追问轮次显示「第 N 轮」徽标与「轮次（续自 …）」明细；启动失败现在把 `errorCode` 写入存储记录，历史行不再显示 `errorCode: null`。
- **文档校准**：删除「agy 运行是一次性外部进程、不支持续聊」的旧表述；`SpecDesign.md` §3.3、`README.md`、`AGY_ACP_MIGRATION_DESIGN.md`（补记 `session/resume` 与 `session/load` 回放时序的实测结论）、`skills/puredev/references/{agy,roles,environment}.md` 同步新能力。

## 0.21.1 更新说明（2026-12-26）

按小版本（修订）升级：`@local/dsh-pure` 0.21.0→0.21.1。无配置 schema / 工具 / RPC 破坏性变更，只提升 `agy_wait` 终态载荷的可用性。

- **`agy_wait` 终态预算 6 KiB → 16 KiB**（`AGY_RUN_DEFAULTS.resultMaxBytes = 16384`），压缩改为两级降级：① `structured.ok === true` 时先只丢弃与 `structured.value` 重复的 `text`（零写盘），完整保留结构化结果；② 仍超预算（或未解析出 JSON）时才把 `structured` 换成省略说明，并把完整输出**按需**落盘到 `<tmpdir>/dsh-pure-agy-overflow[-<uid>]/<runId>.{json,txt}`（目录 `0700` / 文件 `0600`、`wx` 不覆盖既有文件、`AGY_OVERFLOW_RETENTION_MS` 24 小时惰性清理），随二分截断后的 `text` 返回 `overflowPath` 与 `overflowBytes`——主代理用内置 `read` 分段读取 `overflowPath` 即得完整结果，不再凭截断前缀拼凑规格。同一句柄的溢出一旦落盘即按 `handle.overflowSpill` 记忆，重复 `agy_wait` 不重写；落盘失败降级为 `warnings` 提示，不影响等待本身返回。
- `createAgyProvider({ overflowDir })` 可注入溢出目录（测试/嵌入方隔离用），缺省 `defaultOverflowDir()`。
- 文档校准：`SpecDesign.md` §3.3、`AGY_ACP_MIGRATION_DESIGN.md`、`skills/puredev/references/agy.md`（新预算、两级降级与 `overflowPath`）。
- **回滚**：无配置与 RPC schema 变化；回退到 0.21.0 会忽略 `overflowPath` / `overflowBytes` 并按 6 KiB 重新压缩，已落盘文件由 24 小时惰性清理回收。

## 0.21.0 更新说明（2026-12-26）

按中版本升级：`@local/dsh-pure` 0.20.0→0.21.0（**无破坏性变更**：配置 schema、既有工具与 RPC 契约全部保持兼容，本次只新增能力与 UI 调整）。

- **新增「Agy 智能体」会话侧边栏卡片**：注册 `conversation.session.panel.section`（`id: 'dsh-pure-agy'`、`order: 55`），复刻原生「子智能体」行样式（状态点、角色中文名、模型、已耗时、工具调用数）；展开可见 `effectModel` / `effectThoughtLevel`、`deniedPermissionCount`、`errorCode`、`runId`、起止时间与输出摘要（≤400 字符，超出标「摘要已截断」），运行中行内可一键取消。仅在存在在途运行时每 4 秒轮询，全部终态自动停止轮询；不使用 `/command` 通道，不写会话日志，也不受子会话 `session/agent-busy` 限制。
- **`/dsh-pure` RPC 新增 `agy/list` 与 `agy/cancel`**（沿用 owner-only、64 KiB 请求 / 512 KiB 响应上限与既有错误信封）：`agy/list { sessionId }` 返回 `{ sessionId, available, running[], history[] }`（`history` 按 `endedAt ?? createdAt` 降序、最多 20 条并带 `truncated`，不外泄完整 `text` / `structured`）；`agy/cancel { sessionId, runId }` 复用 `agy_cancel` 的归属校验，runId 不存在返回 `dsh-pure/not-found`。数据来源：在途读 `agyProvider.listActiveHandles()`（新增 `lastToolLabel` / `effectModel` / `effectThoughtLevel` / `deniedPermissionCount`），历史读 `pureStateStore.listAgyRunsByParent`；因 `pureStateStore` / `pureRoleDelegation` 隔离在 preset 域而 RPC handler 在 root 域，preset 侧通过 `plugin/lib/agy-feeds.js` 的模块级只读 feed 注册表把数据交给 handler。
- **设置页分区重排**：Plugins 页配置卡自上而下改为「工作流软预算与并发上限 → 模型路由 → 核心场景（设计 / 开发 / 独立审查）→ 辅助角色 → Provider 说明」，字段内容与保存门控不变。
- **插件说明精简**：`DETAIL.md` 删除「模型路由配置（可选）」章节，字段语义与最小示例仍保留在 `README.md`「模型路由（可选）」。

## 0.20.0 更新说明（2026-12-27）

按中版本升级：`@local/dsh-pure` 0.19.1→0.20.0（含破坏性配置 schema 变更，见下）。模型路由从三层（`models.<逻辑模型>` → `routes[]` → `candidates[]`）扁平化为两层（`models.<路由名>` → 有序 `entries[]`），用户面向术语统一为「路由」。

- **破坏性：配置 schema 变更**：`models.<k>.routes[].candidates[]` → `models.<k>.entries[]`，条目为 `{ provider, model, reasoningEffort?, totalTimeoutSec?, days?, windows? }`（`days`/`windows` 归属条目自身，两者都省略 = 始终可用）；`route.name` 与 `routes`/`candidates` 字段删除，写入端 `normalizePureConfig` 直接报 `unknown field "routes"`，不做新旧字段并存兼容层；`models` / `roles.*.provider` / `roles.*.model` / `workflow` 字段名与语义不变。
- **读取路径自动迁移**：加载与热重载先经幂等的 `migrateLegacyModelEntry` 把旧 `routes[].candidates[]` 转成 `entries[]`（每个候选继承所属 route 的 `days`/`windows`，丢弃 route `name`），再走既有的逐条/整路由恢复与告警（Cordis `modelsNode` transform 同样先迁移）；旧持久化配置升级后可直接读取，无需手改。
- **语义变化**：删除会话哈希黏性轮转（`matchRoute` / `pickRoute` / `orderCandidates`），改为「当前可用条目按配置顺序取首条 + 同一次调用内顺次 failover」；校验从「兜底路由唯一且末位」改为「`entries` 非空 + 至少一条始终可用条目 + 始终可用条目必须排在所有带时间条件的条目之后」；旧同 route 多候选由轮转变为固定优先级，旧兜底 route 候选成为始终可用的最低优先级条目（failover 范围扩大）。
- **可观测变化**：`routing` 每角色摘要收口为 `{ route, candidates, resolved, nextSwitchAt }`（删除 `activeRoute` / `preferred` / `logicalModel`；`candidates` 为当前可用条目，`resolved` 为本次解析结果）；`resolveRouting` 去掉 `sessionId` 参数，只保留 `NO_MODEL` / `INVALID_TIMEZONE` / `NO_ROUTE` 三个 fail-closed 返回码。
- **设置卡**：每个路由一张卡（路由名 + 时区 + 一个类 Crontab 规则文本框，每行 `<星期> <时间段> <provider>/<模型> [推理深度] [超时秒]`）+ 简化摘要表（角色 / 路由 / 本次解析 / 可用条目 / 下次切换）；规则文本解析失败时逐行提示、不写回配置，并作为未保存草稿参与顶部状态与保存门控。
- **回滚**：未保存前磁盘仍是旧 schema，回退代码可直接读取；在设置卡保存过一次后磁盘即为新 schema，回退旧版代码需手工把 `entries` 还原为 `routes[].candidates[]`（同一 `days`/`windows` 的连续条目合并为一个 route 的 `candidates`，最后一条始终可用条目作为兜底 route）。

## 0.18.0 更新说明（2026-12-26）

按中版本升级：`@local/dsh-pure` 0.17.0→0.18.0（含破坏性变更，见下）。
破坏性：角色配置移除 `runner` 字段（旧 `runner: "pureagy"` 自动迁移为 `provider: "agy"`）；`pureagy_wait`/`pureagy_cancel` 更名为 `agy_wait`/`agy_cancel`；`models/list` 的 `pureagyCli` 改为 `agyStatus` + `agyCatalog`；审计字段 `pureagy` 改为 `agy`；包内删除 `skills/pureagy/`、`plugin/lib/pureagy-runner.js`、`scripts/sync-review-bar.mjs` 与 npm 脚本 `sync:review-bar`。

### `agy` provider（`agy acp`）迁移

- DSH-Pure 废除旧版只读 runner 二元结构与 Python `agy_run.py` 进程托管，统一以角色 `provider` 路由：非 `'agy'` 走 DSH 子代理，`'agy'` 走 `agy acp`（ACP v1 stdio）适配器；配置形状改为 `{ provider, model, reasoningEffort, totalTimeoutSec }`（`provider === 'agy'` 时 `reasoningEffort` 固定 `'inherit'`）。原 `pureagy` 技能与 runner 脚本随包删除，包内仅保留 `puredev` 与 `easyresearch` 技能（`SHADOWED_SKILLS` 与卸载器仍保留 `pureagy` 遗留清理项）。
- 监督工具更名并收敛为 `agy_wait` / `agy_cancel`：基于内存运行句柄、归属校验、15 秒同参去重、6 KiB 终态载荷预算与幂等取消；不再有磁盘 `final_file` 兜底。`specRef` 与 `writeSet` 软约束保留，`agy` 审查终态按 `specScope: "out-of-spec"` 计数返回 `outOfSpecCount`。
- 业务提示词模板迁至 `plugin/lib/prompts/`；审查标准继续以 `references/review-bar.md` 标记区间为单一真源，运行时直接注入 `{{REVIEW_BAR}}` 占位，删除 `sync-review-bar` 同步脚本。冷路径参考由 `references/pureagy.md` 更名并重写为 [agy.md](references/agy.md)。下方历史版本条目保留当时的 `pureagy` 名称与脚本路径，仅作历史记录。

## 2.52.0 更新说明（2026-12-26）

针对“独立设计指导 Flash 级轻量模型落地开发”收紧设计锚点契约、单次边界防错与闭合 E2E 测试矩阵，在 `delegate_dev` 补齐 `specRef` 与 `writeSet` 提示词软约束头注入，并升级审查高信噪快收敛规程。按中版本升级：PureDev 2.51.0→2.52.0、Pureagy 0.13.0-dsh-pure→0.14.0-dsh-pure。

- **Pureagy 0.14.0-dsh-pure**（`pureagy/assets/design.schema.json`、`pureagy/assets/design-prompt.md`、`pureagy/SKILL.md`）：新增必填结构化施工锚点 `non_goals`、`validation_boundary`（Parse, don't validate 单次边界防错）、`change_manifest`（`modify|create|delete|verify_only` 路径与符号签名锚点）与闭合 `test_plan`（`budget` / 真实入口 `e2e_cases` / `do_not_test` 禁测清单）取代开放式 `validation_plan`；清理诱导过度工程与碎片白盒单测的提示词，`risks` 仅保留真实入口可达的 E2E 风险（允许 `[]`）。
- **PureDev 2.52.0 & Host `delegate_dev` 提示词约束注入**（`puredev/references/{design,pureagy,roles,engineering,full,triage}.md`、`plugin/{role-delegation.js,lib/pureagy-runner.js}`）：`design.md` 落盘分层（顶部《冻结施工规格》+ `open_questions` 开闸清零，`alternatives` 沉底归入施工忽略附录；6 KiB 截断必读 `final_file`）；推广 E2E 红测前置（将红测排除在 `writeSet` 外以提示词声明只读、非沙箱强制，停写由主代理核 `git diff` 兜底）；`roles.md`/`engineering.md` 对齐单次边界校验与表驱动 E2E 反膨胀；`delegate_dev` 支持 `specRef` 与 `writeSet`（Tool Schema 声明 `1..64` 条、`<=256` 字符并校验不越界/不为工作区根）并在子代理 brief 头部注入施工与写集提示词软约束。
- **审查高信噪快速收敛**（`puredev/references/{review-bar,review,pureagy,full,triage,design,engineering}.md`、`pureagy/assets/{review-bar,review-prompt}.md`）：阻断门槛收紧为仅 `confidence: "high"`（对应 `≥80/100` 闭合铁证），非阻断项（`"medium"`/`"low"` 次要推测与 P3）默认静默丢弃不上报（显式保留 `specScope: "out-of-spec"` 条目以 P3 写入 `findings` 维持 `outOfSpecCount` 机器信号）；新增主代理派修前 30 秒源码反证核查（Falsification Check）剔除上游 `validation_boundary` 已拦伪阳性；将 1–3 条确定性局部 `P2` 统一纳入「条件放行」（原地修验、核 diff 零越界直交，免二轮派审）并对齐非局部 `P2` 残余风险通道；将修复后终审由两次串行运行合并为单次运行兼顾终版审查与旧项核销。

## 2.51.0 更新说明（2026-12-23）

命令守卫接入最小宿主能力画像，按宿主事实精准跳过已由执行器保证的字面 `</dev/null` 要求；pureagy 无 job 工具的 detached `wait` 轮询窗口收口为单一常量，原生 job 等待预算保持独立口径，并校准 pureagy/puredev 在旧版插件宿主下的协作口径。按中版本升级：PureDev 2.50.0→2.51.0、Pureagy 0.11.0→0.12.0；EasyResearch 未变。

- **宿主能力画像**（`agent-hooks/check_command.py`、`test_check_command.py`、`agent-hooks/README.md`）：顶层可选对象 `hostCapabilities`（仅宿主静态配置，禁止模型工具参数注入；缺失/非对象/非布尔 `true` 一律按 false）。`stdinDevnull: true` 时在 `_EvalContext` 记录能力位并令 `evaluate_command(check_stdin=False)`，只跳过字面 `</dev/null` 的 `stdin.missing`（含嵌套 `bash -c`）；`stdin.pipe_truncated`、`interactive.blocked`/`interactive.top`、`network.timeout`、凭据/secret/不可逆业务确认与 D0 全部保留。请求结束恢复能力位，复用的上下文不泄漏；旧版 checker 忽略未知字段。
- **Pureagy 0.12.0**（`pureagy/scripts/agy_run.py`、`pureagy/tests/test_pureagy.py`、`pureagy/SKILL.md`、`pureagy/README.md`）：无 job 工具的 detached `wait` 轮询窗口收口为 `DEFAULT_WAIT_TIMEOUT = "45s"`——`wait --timeout` 缺省值（原 30s）与 `start` 输出的 `poll:` 提示共用该常量，低于旧版插件宿主前台默认 60 秒超时；宿主更短时调低 `--timeout` 或提高 bash `timeoutMs`。原生 job 工具的 `job_output(wait=true, timeout_ms=120000)` 保持独立：它是一次可由结算/steer 提前结束的阻塞等待预算，不受 bash 前台 60 秒限制，不套用 45s。明确区分原生 DSH 后台工具与旧版插件固定工具模式（无 `job_*`，走 `start` + `wait`）；新增默认窗口常量与 `start` 提示回归。
- **PureDev 2.51.0**（`puredev/references/environment.md`、`puredev/SKILL.md`）：旧版插件固定预设映射写死：`developer → worker`、`reviewer`/`designer → reviewer`、联网调研轨 `→ researcher`；原生 DSH 仍按宿主可写/只读约定选预设。
- **验证**：`bash scripts/check.sh` 全项通过（pytest **1253 项**）。
- **版本串**：PureDev 2.51.0 与 Pureagy 0.12.0 同步各自 `SKILL.md`、README 与根 `README.md`。
## 2.50.0 更新说明（2026-12-23）

补齐命令守卫的灾难级破坏硬拒绝、对外副作用确认与凭据/环境变量精确化；按中版本升级：PureDev 2.49.0→2.50.0（Pureagy 运行时未变，不升版；EasyResearch 未变）。

- **D0 破坏性硬拒绝**（`agent-hooks/check_command.py`、`test_check_command.py`、`agent-hooks/README.md`）：新增不可豁免 `deny` 规则 `destructive.disk_write`（`dd of=/dev/<非安全汇>`、`mkfs*`/`newfs_*`/`wipefs`/`blkdiscard`、`diskutil` 破坏子命令，含重定向/大小写/软链/`apfs` 等边界）、`destructive.rm_root`（递归删除 `/`、家目录及祖先、`cwd` 及祖先与 `/*`、`~/*`、`**/*`、`~/*/..` 等 glob/规范化边界；`cwd/*` 保留原判定）、`destructive.root_permissions`（`chmod/chown/chgrp -R` 含 `--rec` 前缀与 `--reference/--from` 解析；不确定的 `~`/`$HOME` 走独立 `force_ask destructive.root_permissions_uncertain`）。D0 在 stdin 检查前判定并立即返回，不带 `fixed_command`。
- **D2 对外操作确认**：新增 `network.pipe_to_shell`（`curl`/`wget` 管道/命令组/嵌套组/多语句/多段交给 shell/eval/su/source）与 `git.push_force`（`--force`/`-f`/`--force-with-lease*`/`+refspec`/`--repo` 取值；普通 push 仍 `git.push`）。
- **P3 凭据与环境过滤精确化**：凭据读取仅对原始命令词直接属于只读白名单且无未批准写重定向、全部候选为无害文件（`.ssh/config`、`known_hosts(.old)`、精确 `*.pub`、`.aws/config` 或单语句 `ls`）时放行，保留花括号/`realpath`/探测上限/隐藏 HOME 等 fail-closed；`env`/`printenv` 仅对严格单变量锚定 `grep`/`egrep` 过滤放行（拒 `-0`/`--null`/`-S`/`--split-string`、动态 flag、包装器、写 stdout 重定向与敏感变量名）。建议本机 `allow.json` 移除 `credential.*` 让精确规则生效。
- **Pureagy 测试健壮性**（`pureagy/tests/test_pureagy.py`）：`_spawn` 子进程 exec 前将 `SIGINT`/`SIGTERM`/`SIGHUP` 复位为 `SIG_DFL`，避免后台非交互 shell 继承 `SIG_IGN` 导致取消用例超时；生产 runner 未改，不升版。
- **验证**：`bash scripts/check.sh` 全项通过（pytest **1250 项**）。
- **版本串**：PureDev 2.50.0 同步 `puredev/SKILL.md`、根 `README.md` 与本段。

## 2.49.0 更新说明（2026-12-23）

完成 `easy_ai` 与旧版插件的解耦：收回命令守卫豁免策略到 `check_command.py`、将 DSH 守卫桥接插件与旧版插件角色规则基线迁回旧版插件（0.8.0）、将各技能中的旧版插件方言改写为通用能力降级，并修复 2 处守卫边界绕过。按中版本升级：PureDev 2.48.0→2.49.0、Pureagy 0.10.0→0.11.0、EasyResearch 1.4.0→1.5.0。

- **命令守卫与最小契约**（`agent-hooks/check_command.py`、`test_check_command.py`、`agent-hooks/README.md`）：新增顶层可选 stdin `exemptRules`（仅宿主静态配置，与 `allow.json` 合并并走同一套受保护规则与延迟审计）；修复 `$DSH_NODE_EXECUTABLE` 归类绕过并收紧为结构性信任：仅当整条命令（含所有嵌套层）没有其他可能改写该变量的文本（字面/引号反斜杠拆分赋值、`printf -v`/`export`/`read`/`declare` 动态变量名、`env "$A$B=..."` 以及 `bash -c`/命令组/子 shell/命令与进程替换继承的外层污点）且命令词前无变量展开时才按 `node` 检查，否则 `force_ask wrapper.dynamic_command`；修复 `edits[].lines` 非 `list[str]` 时漏检，改为 fail-closed `hook.invalid_payload`。
- **迁出旧版插件专有内容与退役清理**（`scripts/sync-manifest.json`、`scripts/install.py`、`scripts/test_install.py`、`scripts/check_repo.py`、`scripts/check.sh`）：移除 `dsh-plugins/easyai-command-guard/`（迁入旧版插件仓库的 `plugins/easyai-command-guard/`）、旧版插件的 `agent-rules/` 规则片段（由旧版插件 0.8.0 内置两档基线）与 `puredev/references/` 中的旧版插件文档；`install.py` 新增按历史 SHA-256 精确匹配的旧文件退役清理（走 backup/`--rollback` 管道，保护用户手改文件；仅 `--rules`/`--all` 或默认 rules 组件的 `--apply` 触发，`--skills` 不触发，`--check` 只报 DIFF 不删除；删除前在锁内二次校验哈希，不匹配时用 `link(2)` 排他放回原路径、不覆盖并发重建的文件/软链，并记录 skipped 使自动/手动回滚不恢复未实际变更的目标）。
- **通用能力降级与文档精简**：`puredev`、`easyresearch`、`pureagy` 去除旧版插件专有绑定改为按能力特征降级；全仓 README 精简并梳理顺序。迁移提示：应先将旧版插件升至 `0.8.0` 并重启，再运行 `install.py --all --apply`（否则旧版插件会静默丢失已挂载的角色规则）；曾从本仓本地 link 安装 `dsh-plugins/easyai-command-guard` 的 DSH profile 需先移除旧依赖并改为安装旧版插件仓库的 `plugins/easyai-command-guard`。
- **版本串**：PureDev 2.49.0、Pureagy 0.11.0、EasyResearch 1.5.0 同步各自 `SKILL.md`、根 `README.md`、`pureagy/README.md` 与本段。

## 2.48.0 更新说明（2026-12-23）

修正 pureagy 对 `agy models` 模型名的假设：`agy 1.6.2` 的模型清单直接给出带档位后缀的 slug（如 `gemini-helium-high`），此前 runner 与 PureDev 配置校验都会把这类合法名字拒绝；按中版本升级：PureDev 2.47.0→2.48.0（配置校验接受带档位后缀的 pureagy slug），Pureagy 0.9.0→0.10.0（runner 原样透传，`--effort` 须与后缀同档）。规则总账与各棘轮上限不变。

- **pureagy runner**（`pureagy/scripts/agy_run.py`）：移除对带档位后缀 `--model` 的拒绝，原样接受 `agy models` 列出的 slug（如 `gemini-helium-high`）；`--effort` 可省略，若与模型名后缀冲突则 exit 2 且不创建 run_dir。更新 `--help`、`pureagy/SKILL.md` 与 `pureagy/README.md` 调用口径。
- **PureDev 配置校验**（`scripts/models.py`）：`pureagy/<slug>` 允许带档位后缀；仍拒绝空白/控制字符、以 `-` 开头的 slug 及 `developer` 使用 `pureagy/`。同步 `puredev/README.md` 示例与 `puredev/references/{pureagy,environment,roles}.md` 路由说明。
- **测试**（`pureagy/tests/test_pureagy.py`、`puredev/tests/test_models_config.py`）：原「拒绝档位后缀」用例翻转为接受 `gemini-helium-high` 等 `agy models` slug；补 `--model ...-high --effort high` 同档通过、与 `--effort low` 冲突在产物前 exit 2、带后缀 slug 的 PureDev 配置通过校验等回归。
- **验证**：`bash scripts/check.sh` 全项通过（pytest **1211 项** + node --test **14 项**）。
- **版本串**：2.48.0 同步 `puredev/SKILL.md`、根 `README.md` 与本段；Pureagy 0.10.0 同步 `pureagy/SKILL.md`、`pureagy/README.md`、根 `README.md`。

## 2.47.0 更新说明（2026-12-22）

命令守卫降噪收敛：保留安全的 `git.commit` 默认免弹与远端跟踪分支 DWIM，撤销启发式 shell 变量追踪，并为 DSH 桥接补跨规则豁免防护与审计对齐；按中版本升级：PureDev 2.46.0→2.47.0（新增 `exemptRules` 配置/审计行为；Pureagy 0.9.0 另行独立计版，见下）。规则总账与各棘轮上限不变。

- **DSH 守卫桥接**（`dsh-plugins/easyai-command-guard/`）：新增 `exemptRules`（默认 `["git.commit"]`）与脱敏审计；`check_command.py` 的 JSON 输出新增 `force_ask_rules`（去重保序，含嵌套片段），桥接只有在全部未豁免 `force_ask` 规则都命中 `exemptRules` 且无受保护规则时才 `next()`；仅在 `next()` 返回 allow 后写审计，脱敏对齐 Python `_audit_exempt`（引号/pathlike/SECRET_PATTERNS）。
- **命令守卫**（`agent-hooks/check_command.py`、`test_check_command.py`）：保留远端跟踪分支 DWIM（唯一匹配，拒 glob/已跟踪/工作区同名路径）；撤销同一命令内 mktemp 变量免确认与静态命令变量解析（多轮审计显示启发式 shell 变量追踪无法可靠覆盖 printf -v/eval/数组/nameref/条件赋值/builtin/trap/hash/算术等改写通道），回到对变量展开的 fail-closed 确认。`Decision` 增加 `force_ask_rules` 字段（默认空，序列化进 JSON）；修复 `case … esac` 后语句漏检（`esac` 被误当分支模式吞掉后续命令）。
- **Pureagy 0.9.0**（独立计版，`pureagy/scripts/agy_run.py`、`pureagy/SKILL.md`、`pureagy/README.md`）：`--timeout` 默认 15m→30m（design/review 同，仍可显式指定更大值）；补充超时说明与轮询口径：宿主有主动进度通知就等通知，没有时每 2 分钟轮询一次（原 30–60 秒）；调用方把 elapsed/last_step/quiet 转述给用户，有新 step 继续等，连续 STALL 且无新事件才问用户取消/续跑。新增默认值回归测试（CLI 默认、`--print-timeout` 与 `meta.timeout` 均为 30m）。
- **验证**：`bash scripts/check.sh` 全项通过（pytest **1207 项** + node --test **14 项**）。
- **版本串**：2.47.0 同步 `puredev/SKILL.md`、根 `README.md` 与本段。

## 2.46.0 更新说明（2026-12-22）

新增旧版插件分层规则片段与安装部署；按中版本升级：PureDev 2.45.1→2.46.0（Pureagy 运行时未变，不升版）。规则总账不含新片段，既有上限不变。

- **旧版插件规则片段**（旧版插件仓库的 `agent-rules/` 下 `core.md`、`engineering.md`、`scripts/sync-manifest.json`、`scripts/test_install.py`）：`core.md` 为全角色安全红线，`engineering.md` 为可写角色工程红线；安装器作为共享文件复制到 `~/.config/agent-rules/` 的旧版插件规则目录，不改 Desktop profile、不默认启用。`rules.json` 部署为 `~/.dsh/` 下的旧版插件规则文件：旧版插件 ≥ 0.4.0 的 persona 在显式 `extraRulesFiles` 未配置时自动读取，按 mode 给 orchestrator/worker 挂 core+engineering、reviewer/researcher 只挂 `core.md`（批 B 探针确认 profile 不能深改嵌套 preset 行，故改走通用顶层文件）。
- **验证**：定向 `pytest scripts/test_install.py -k 'all_install_and_check or manifest'` 31 项通过；交付前跑全量门禁。需旧版插件 ≥ 0.4.0 的 `extraRulesFiles`/顶层规则文件能力，未推送/未更新线上插件前不生效。
- **Pureagy 0.8.0**（独立计版，`pureagy/scripts/agy_run.py`、`pureagy/SKILL.md`、`pureagy/README.md`）：新增无 `job_*` 宿主可用的 `start`/`wait`/`cancel` 进程托管。`start` 复用原 runner 的 run-dir 排他 flock 与信号处理，detach 后同步交接身份与 pid；`wait` 以锁判活并给 RUNNING/STALL/FINISHED；`cancel` 仅对持有锁且 PID 匹配进程组发 SIGTERM 并等单终态。新增 3 项回归（成功轮询/超时运行/取消单终态、启动失败同步返回与缺身份报错）；`SKILL_MAX_BYTES.pureagy` 调至 `6500 B`。Linux bwrap detached 存活未实测，文档明确降级口径。
- **可选 DSH 守卫桥接**（独立 `@local/easyai-command-guard@0.1.0`，`dsh-plugins/easyai-command-guard/`）：Host-only bundle，通过 `tools/pre-execute` 拦截 `bash`/`write`/`edit` 并调用 `check_command.py`；`force_ask` 映射原生 `ask`，`deny`/`fix` 附 `fixed_command` 时降级为带修复命令的拒绝（DSH 不允许改写已记录参数），超时/取消/非法输出/启动失败均显式处理。默认 `command: ''` 不注册监听、零工具增量；不塞进旧版插件核心。11 项 Node 回归通过（真实 checker 的 ask/fix/密钥写入/Hashline、非法输出、超时、输出超限、abort）。真实 Desktop 插件安装/弹窗渲染未在会话内验证，需 Plugins → Add plugin 本地目录安装。
- **版本串**：PureDev 2.46.0 同步 `puredev/SKILL.md`、根 `README.md` 与本段；Pureagy 0.8.0 同步 `pureagy/SKILL.md`、`pureagy/README.md` 与根 `README.md`。

## 2.45.1 更新说明（2026-12-22）

修复共享命令守卫对旧版插件 Hashline 编辑载荷的密钥漏扫；按小版本升级：PureDev 2.45.0→2.45.1（Pureagy 运行时未变，不升版）。规则文档未变，预算不扩容。

- **写入扫描**（`agent-hooks/check_command.py`、`agent-hooks/test_check_command.py`）：`edits[].lines`（`list[str]`）纳入写入文本提取，覆盖 `at`/`from..to`/`after`/`before` 四种 Hashline 编辑；新增密钥拒写与普通编辑/删除放行回归。`agent-hooks/README.md` 补充载荷说明。
- **验证**：定向 `pytest agent-hooks/test_check_command.py -k 'hashline or write_edit_tools_scan'` 6 项通过；交付前跑全量门禁。
- **版本串**：2.45.1 同步 `puredev/SKILL.md`、根 `README.md` 与本段。
- **EasyResearch 1.4.0**（独立计版，`easyresearch/SKILL.md`、README）：补旧版插件只读联网口径：主会话无 web 工具时跳过直搜、所有联网与核查轨显式指定旧版联网调研预设，子代理只回压缩证据由主代理综合落盘；`scripts/check_repo.py` 将该技能文本上限调至 `5500 B`，PureDev 规则账不变。

## 2.45.0 更新说明（2026-12-22）

补齐 PureDev 在旧版插件模式下的派发与交接契约；按中版本升级：PureDev 2.44.1→2.45.0（Pureagy 运行时未变，不升版）。新增旧版插件冷页文档，规则总账上限由 `45000 B` 调至 `47000 B`，其余场景上限不变。

- **旧版插件方言**（旧版插件冷页文档、`environment.md`、`full.md`、`puredev/README.md`）：无 `list_subagent_models` 且 `subagent` 支持旧版插件预设时，开发显式派 worker 预设，审查与非 pureagy 设计派只读 reviewer 预设，pureagy 角色仍走原驱动；按 `models.json` 直传路由字段，回执只核受理，实际模型取子会话记录或标未知，拒绝/报错零重试停派。交接首段要求子代理先读 `role-*.md`，reviewer 缺 bash 时由主代理落盘完整 diff 并传可读路径；designer 只交正文、主代理原样落盘，转实现切回 worker。
- **版本串**：2.45.0 同步 `puredev/SKILL.md`、根 `README.md`、`puredev/README.md` 与 `puredev/CHANGELOG.md`；`scripts/check_repo.py` 登记冷页并更新总账上限。

## 2.44.1 更新说明（2026-12-22）

修复命令守卫 `--host` 可选值缺少 `pi` 导致 Pi 扩展调用被 fail-closed 阻断的问题；按小版本升级：PureDev 2.44.0→2.44.1（Pureagy 运行时未变，不升版）。规则正文未变，规则总账与各棘轮上限均不扩容。

- **守卫修复**（`agent-hooks/check_command.py`、`agent-hooks/README.md`）：`--host` choices 补 `pi`（该值仍不参与分流），Pi 侧 `~/.pi/agent/extensions/enforce-noninteractive.ts` 的 `--host pi` 调用恢复可用；README 同步取值列表与 Pi 调用方说明，新增 `test_pi_host_accepts_command_payload` 回归测试。
- **验证**：`bash scripts/check.sh` 全项通过（§10 pytest **1197 项**）。
- **版本串**：2.44.1 同步 `puredev/SKILL.md` 的 `metadata.version`、根 `README.md` 技能表与本段。

## 2.44.0 更新说明（2026-12-20）

完成规则文档语义去重与门禁减负，补齐三宿主安装诊断、命令守卫跨平台边界与账本安全，并按仓库口径同步恢复关键流程约束；按中版本升级（新增守卫/安装能力与规则契约补正）：PureDev `2.43.0→2.44.0`，Pureagy 维持 `0.7.2`。规则总账上限收紧至 `45000 B`、`normal 并发` `20500 B`、`full 并发` `30500 B`、`reviewer (full)` `7000 B`，`SKILL.md` 维持 `3800 B`。

- **规则文档去重与契约校准**（`puredev/SKILL.md`、`puredev/references/*.md`）：压缩重复规则并保留安全、授权、验证与恢复边界；恢复委派交接`范围/授权`、候选对比触发条件、现有测试难证时的真实入口验证、待验证风险四要素、任务相关基线范围及 `scratch/产物目录`。
- **命令护栏与代码地图**（`agent-hooks/check_command.py`、`codebase_map.py`、README）：`top` 按 Linux/macOS 平台严格解析短长选项、带值参数和 `-w/--width` 可选参数，限制迭代次数并对未知选项与其他平台 fail-closed；`codebase_map` 过滤点目录并支持大写扩展名；补平台、绕过与大小写回归测试。
- **安装、账本与门禁**（`scripts/install.py`、`check.sh`、`check_repo.py`、`puredev/scripts/ledger.py`）：拒绝技能树末级软链/目录，新增跨宿主模型回退诊断与冲突汇总；账本以 `O_NOFOLLOW`/`O_NONBLOCK` 原子拒绝软链、FIFO 等非普通文件并公开 `extend` 上限 `100`；Node 跳过汇总与 bench 对齐，并纳入 Pureagy README 版本一致性检查。
- **验证**：`bash scripts/check.sh` 全项通过（§10 pytest **1196 项**）。
- **版本串**：2.44.0 同步 `puredev/SKILL.md` 的 `metadata.version`、根 `README.md` 技能表与本段。

## 2.43.0 更新说明（2026-12-19）

优化 `full` 施工阶段审查收敛机制与复审防漂移，在不降低交付质量（严防修复引入新缺陷）的前提下避免开发-审查多轮拉锯；按中版本升级（施工复审口径、条件放行与 `r/5` 触顶处置有行为变化）：PureDev 2.42.0→2.43.0（Pureagy 运行时未变，不升版）。规则总账上限维持 50000 B、`SKILL.md` 维持 3800 B、各场景闭包与冷页棘轮均不扩容。

- **施工审查收敛与防回归**（`puredev/references/full.md`、`review.md`、`role-review.md`、`role-dev.md`、`pureagy.md`）：
  - **消除冗余中间复审**：必关项全修且无争议时直走新实例「终审两阶段」（兼复审），仅存争议待原审降级/排除或高风险分阶段修复时使用原审中间复审，常规路径保留盲审防回归同时直省 1 轮。
  - **复审防漂移（`r≥2`）**：本次修复 diff 及受其影响的调用路径全口径阻断新缺陷/回归（P0–P2 均必关）；上轮已审且本轮未改代码仅可新报漏网 P0/P1 与验收缺口，禁新开阻断 P2（改记 `[建议]`/P3），并同步 `pureagy` 复审/终审 brief 口径。
  - **P2 失败路径门槛与严控条件放行**：确定 P2 须给具体失败路径（无失败路径的防御性加固/偏好归 `[建议]`/P3）；条件放行严格限定于无 P0/P1、不触高风险/契约/数据/并发的单点无逻辑分叉确定性补丁，主代理逐行核 diff 且实测通过即交付（越界或动及逻辑分支即取消放行转终审）。
  - **送审前自检与 `r/5` 触顶分级**：开发送审前自检未改调用方、`0/负/limit±1` 边界、错误分支、新增导出测试与文档校准并成组送审；`r/5` 耗尽若无 P0/P1/高风险/未验回归、仅剩局部 P2 或范围争议，优先浓缩选项交用户拍板，不默认整轮 `extend`。
- **CI 兼容修复**（`scripts/models.py`、`pureagy/tests/test_pureagy.py`、`puredev/tests/test_models_config.py`）：`parse_json_text` 显式限制 JSON 嵌套深度（Python 3.12 的 C 解码器不再抛 `RecursionError`），并补边界与字符串内括号回归；缩小非 UTF-8 run-dir 测试的 `abspath` 伪造范围，避免 Python 3.12 `Path.resolve` 受影响。
- **验证**：`bash scripts/check.sh` 全项通过（§10 pytest **1191 项**）。
- **版本串**：2.43.0 同步 `puredev/SKILL.md` 的 `metadata.version`、根 `README.md` 技能表与本段。

## 2.42.0 更新说明（2026-12-19）

优化 `full` 设计阶段收敛机制，在不降低设计质量的前提下避免设计-审查多轮拉锯；按中版本升级（设计闸、复审口径与触顶处置有行为变化）：PureDev 2.41.0→2.42.0（Pureagy 运行时未变，不升版）。规则总账上限维持 50000 B、`SKILL.md` 维持 3800 B、各场景闭包与冷页棘轮均不扩容。

- **设计收敛与施工闸**（`puredev/references/design.md`、`role-design.md`、`full.md`、`pureagy.md`）：
  - **施工闸阻断分级**：仅确认 P0/P1、验收缺口及牵动契约/持久数据/安全并发的高代价 P2（按 P1 处置）阻断施工闸；其余局部设计期 P2 写入 `design.md`「施工期必办项」带入开发交接并在 `r/5` 施工审查核销。
  - **增量复审（`d≥2`）**：送审附 `v(N-1)→vN` 修订摘要与上轮必关项，只核销旧必关项及本次修订回归，未改章节仅可新报漏网 P0/P1、禁新开 P2（同步至 `pureagy` 复审 brief 口径）。
  - **条件放行**：剩余必关项为确定无歧义补丁时，审查者可给核验条件并标「条件放行」，按条件补写冻结经主代理核对即开闸，免 `v(N+1)` 重审。
  - **粒度控制与 `v1` 自检**：`design.md` 只锁高代价边界、禁写内部实现与伪代码（缺内部实现细节不作为 P1/P2），`v1` 送审前自检未改调用方、最坏失败恢复、边界/并发与验收可测性。
  - **`d/3` 触顶裁决**：`d/3` 耗尽默认不建议同口径 `extend`，优先将剩余分歧浓缩为选项交用户拍板后冻结开闸（必要时仅补 1 轮最终确认）。
- **验证**：`bash scripts/check.sh` 全项通过。
- **版本串**：2.42.0 同步 `puredev/SKILL.md` 的 `metadata.version`、根 `README.md` 技能表与本段。

## 2.41.0 更新说明（2026-12-19）

基于配套全局规则与 `full` 并发提速对规则文档做精简，并放宽并发策略；按中版本升级（并发编排与规则契约有行为变化）：PureDev 2.40.2→2.41.0（Pureagy 运行时未变，不升版）。规则总账上限收紧至 50000 B（原 55200 B）、`SKILL.md` 体量上限收紧至 3800 B（原 4000 B）、`normal 并发` 22000 B、`full 并发` 32500 B（原 41200 B，将 `review.md` 归位至 `reviewer` 子代理）。

- **规则瘦身与并发放宽**（`puredev/SKILL.md`、`puredev/references/`、`scripts/check_repo.py`）：移除无全局规则兜底 `standalone.md` 及相关引用（默认配套安装全局 `AGENTS.md`）；`parallel.md` 移除 `S5` 高风险串行限制并将 `W`/`R`/`Rev` 并发上限统一放开至 6 片（受总活跃上限 ≤6 仲裁）；`full.md` 将 `review.md` 归位至 `reviewer` 子代理并去重 `triage`/`engineering`/`workspace`/`environment`/`design` 跨文件重复规则；同步收紧体量与场景闭包棘轮。
- **测试**（`scripts/test_install.py`）：运行时文件集契约改以 `references/triage.md` 校验。
- **验证**：`bash scripts/check.sh` 全项通过（§10 pytest **1190 项**）。
- **版本串**：2.41.0 同步 `puredev/SKILL.md` 的 `metadata.version`、根 `README.md` 技能表与本段。

## 2.40.2 更新说明（2026-12-19）

修复命令守卫安全边界并收敛重复测试；按小版本升级：PureDev 2.40.1→2.40.2（Pureagy 运行时未变，不升版）。规则正文未变，规则总账上限维持 55200 B、`SKILL.md` 体量上限 4000 B 与各场景闭包棘轮均不扩容。

- **守卫修复**（`agent-hooks/check_command.py`）：`.env` 系列文件与行内字面量匹配改为大小写不敏感；网络命令超时参数要求为正的有限数值（`ping -c` 仅接受正整数），拒绝 0、负数、`nan` 与非数字；补充 `docker rmi -f/--force`、`pulumi destroy`、`aws s3 rm --recursive`、`git worktree` 全局选项前置与 `git commit` 选项解析边界。
- **基准、测试与文档**（`bench/`、`scripts/test_install.py`、`pureagy/tests/`、`puredev/README.md`、`puredev/references/pureagy.md`）：基准隐藏检查改用临时空 `pytest.ini`；参数化合并守卫、安装、pureagy 与 bench 测试矩阵；修正 Antigravity hook 配置说明（移除已不存在的 `--host`）与 pureagy 模型档位后缀（补 `-none`）。
- **验证**：`bash scripts/check.sh` 全项通过（§10 pytest **1190 项**）。
- **版本串**：2.40.2 同步 `puredev/SKILL.md` 的 `metadata.version`、根 `README.md` 技能表与本段。

## 2.40.1 更新说明（2026-12-19）

对门禁、守卫、pureagy、账本与测试做一轮行为保持的瘦身重构与文档收口；按小版本升级：PureDev 2.40.0→2.40.1，Pureagy 0.7.1→0.7.2。规则正文未变，规则总账上限维持 55200 B（实测 54914 B）、`SKILL.md` 体量上限 4000 B 与各场景闭包棘轮均不扩容。

- **门禁收敛**（`scripts/check.sh`、`scripts/check_repo.py`）：原内联 shell/Python 静态检查迁入 `scripts/check_repo.py` 单一脚本，保留技能体量与版本一致性、全仓 Markdown 链接与锚点、README bash 块、模型内联示例、Python 3.9 静态检查、清单与许可、红线与预算棘轮等全部检查；`check.sh` 保留行尾空白、`-I -S` 导入、`AGENTS.md` 合成 diff、测试套件登记与 `pytest` 调度。测试文件登记收口为单源校验。
- **守卫与 pureagy 瘦身**（`agent-hooks/check_command.py`、`pureagy/scripts/agy_run.py`、`pureagy/assets/common-prompt.md`）：合并命令扫描、转义解码与审计脱敏辅助函数并保持判定行为；pureagy 抽出共享提示词片段 `assets/common-prompt.md` 供 design/review 模板注入，统一 `--model`/`--resume-conversation` 参数校验与 warning 分类统计，退出码与输出契约不变。
- **账本、测试与文档**（`puredev/scripts/ledger.py`、`scripts/install.py`、`bench/run_bench.py` 及各测试）：`extend` 事件 `note` 改为确定性排序 JSON；压缩重复样板并将守卫/pureagy 用例参数化为矩阵；`puredev/CHANGELOG.md` 历史条目归档为里程碑表，`pureagy/README.md` 去除陈旧变更段。
- **验证**：`bash scripts/check.sh` 全项通过（§10 pytest **1207 项**）。
- **版本串**：2.40.1 同步 `puredev/SKILL.md` 的 `metadata.version`、根 `README.md` 技能表与本段；Pureagy 0.7.2 同步 `pureagy/SKILL.md`、`pureagy/README.md` 与根 `README.md`。

## 2.40.0 更新说明（2026-12-19）

落地审计后续批次 A/B/C（P3 收口、门禁增强与测试债、6 文件瘦身重构），并合并上一轮未发版的深度审计修复；按中版本升级（新增门禁/工具能力与规则补正，无破坏性公共契约变更）：PureDev 2.39.0→2.40.0，Pureagy 0.7.0→0.7.1（小版本，输出有界化与文档口径修正），EasyResearch 1.3.0→1.3.1（小版本，文档明示无离线行为验收）。规则总账上限维持 55200 B（实测 54914 B），各场景闭包与 SKILL 体量棘轮不扩容。

- **审计后续 A 批（P3 收口）**：`bench/run_bench.py` 区分断言失败与执行失败并记录 `check_error`，新增默认关闭的 `--fail-on-infra`；`agent-hooks/codebase_map.py` 统一 git/walk 深度上限、先过滤共享优先再按 10k 候选安全上限截断并补 Kotlin/Swift/C#/PHP 声明；`pureagy/scripts/agy_run.py` 对展示字段截断（含 START model 与 schema 警告）、非 JSON 与重复事件警告按类前 3 条 + 汇总，`events.ndjson` 原文与退出码/结构化规则不变；`pureagy/SKILL.md`/README 参数以 `--help` 为准且 README 不入安装树；`easyresearch/README.md` 明示当前无离线行为验收；`puredev` 规程补正整仓检查单源、探针路径/规模自报（含用例数）、demo 规模/清理/转正分流。
- **审计后续 B 批（门禁与测试债）**：`scripts/check.sh` §4 改用 `git ls-files` 全仓 Markdown（排除任务夹具），支持引用式/折叠式/快捷式链接、多行定义、平衡括号 URL、脚注排除、`file://` 本地路径校验与单次读缓存；§10 默认 profile 复用 §7b 校验过的合成字节，§7b 精确断言保留；迁移 `pureagy`/`agent-hooks`/`puredev` 测试中的私有直测与常量 tripwire 至公开入口/行为边界，保留故障注入类并注明原因。
- **审计后续 C 批（瘦身重构，full 设计闸）**：设计审查 `d=3/3`、施工初审四片与整包终审 `r=2/5` 零必关项；6 文件 4 写片净减 510 行（生产 −172、测试 −338），`check_command.py` 删死函数、仅 6 处允许站点抽重定向剥离、ANSI-C 严格路径保持 `\U00110000` ValueError/`\U99999999` OverflowError、git 三选项表六段互斥重建、`eval_nested` 8 站点薄闭包；`test_pureagy.py` 独立 34+4 键表与 `_run_finalize` 11 站点；`bench/test_bench.py` 抽测试助手但保留 14 次参考解 CLI；`scripts/install.py` 合并 `file`/`managed_file` 等价分支且 `validate_action` 不动，`test_install.py` 六站点复用 `backup_dirs` 并防假绿；高风险/负收益候选均拒绝。
- **深度审计修复（2026-12-19）**：安装器状态/清单严格校验、技能树 containment、回滚前置、参数互斥与中途失败自动回滚；命令守卫补齐 eval/busybox/fish/find-exec 递归、工具分类 fail-closed、凭据花括号/软链 realpath、timeout 三态、git branch 强删与 6s 预算/请求级缓存；pureagy 增加非有限数/孤代理保行净化、run-dir flock、result 后收尾上界、`--resume-conversation`、fake settings 契约与模型后缀校验；bench 对称计量、passed 基线/`--baseline`/共同任务交集与薄 check 加固；ledger issue 归一/严格 schema、gate/design 计数规程与 standalone 映射校准；check.sh 收口静默放行、§4/§7b/§11 单源与 py39 静态门禁。规则总账维持 55200 B 不扩容，实测 54946 B。
- **守卫等价形态**（`agent-hooks/check_command.py`）：补齐 shell 控制关键字/`case` 标签/函数定义头、所有命令的 `.env` 输入重定向、`doas`/`su`/`stdbuf`/`setsid` 包装及取值选项、相对凭据目录、`python -m ...ledger extend` 识别；git 提交扫描失败改成明确 `git.commit_scan_failed` deny；deny 提前返回也保留管道 `</dev/null` 提示；heredoc 同名正文不再误导修复位置；豁免审计日志对疑似凭据/高熵值掩码；临时根不再信任任意 `TMPDIR`。
- **守卫判断边界续修**（`agent-hooks/check_command.py`）：`case` 模式标签支持粘连关键字、转义、进程替换、extglob、前导 `(`、后续分支与跨行 extglob 模式，复合体 stdin 继承覆盖体内命令且只认 closer 首段；`sudo`/`env`/`xargs` 短选项簇、`env -S` 专用静态 argv 解析（含注释/`\c` 终止与 ANSI-C 解码）、`env -`/`--` 与选项值解析、未知 Python 长选项识别补齐；语句切分不再把注释内分隔符或单词 `[...]` 当分隔符并保留 `[[ ]]` 条件体；审计日志改为引号感知分词并对命中高熵的路径整值脱敏（含 `cwd`），相对凭据目录与内联代码裸 `.ssh` 触发确认；新增 `wrapper.env_split_unparsed` 受保护 force_ask，管道未解析 env -S 仍保留 `</dev/null` 提示。
- **安装、账本与 CI**（`scripts/install.py`、`puredev/scripts/ledger.py`、`.github/workflows/checks.yml`、`scripts/check.sh`）：`__pycache__` 只按目录组件剪枝；apply/rollback 失败干净报错并保留备份，manifest 原子写/结构校验、staging 后改名；新目录权限不随 umask 放宽；apply/rollback 使用稳定文件锁；ledger 拒重复键/越界计数并禁止 extend 下调上限，`--verbose` 统一输出 `{ledger, remaining}`（init/bump/extend 原裸账本形状变更）；models/skill_version/install-state 的深嵌套或不可哈希输入干净拒绝；CI 最小权限并固定 action SHA 与 PyYAML/pytest 版本；门禁恢复 `python -I -S` 无第三方依赖信号。
- **pureagy、bench 与文档**：stdout 进度统一转义不可信控制字符，review 展示补齐 schema 字段；研究验收裁剪 URL 尾随强调/闭括号、按围栏长度闭合、非 UTF-8 报告走标准 FAIL 块；safe-path prompt 明示 `.`/空串；同步 tests README、模型负例、脑图四问与 CHANGELOG 说明。
- **验证入口**：2.39.0 条目曾列出的 `bash scripts/smoke-install.sh`、`bash puredev/tests/cases/version-gate/run.sh`、`bash puredev/tests/cases/models-config/run.sh` 已随测试迁移删除；当前统一由 `bash scripts/check.sh` 取代，安装契约由 `scripts/test_install.py` 承接，版本/模型用例由 `puredev/tests/test_skill_version.py`、`puredev/tests/test_models_config.py` 承接。
- **三宿主与 L1–L9 瘦身**：支持 DSH / Antigravity / OpenCode 三宿主规则入口、技能链接与角色代理；PureDev 工作区丢弃与 commit 一律确认，补齐审计修复；完成 L1–L9 瘦身（L9 依三宿主决定保留多宿主分支）：删除 bench/research、sync-agent-rules.sh、ruff.toml，models.py 只留 schema/validator，frontmatter、版本与预算门禁收敛到单一实现。规则总账上限仍为 55200 B（实测 55143 B，删除 notes 条款、压缩 environment 段抵消新增宿主路由），不升版。

## 2.39.0 更新说明（2026-12-18）

给高风险「深」审补上受控黑盒探针与领域失败检查点；按中版本升级（新增审查流程能力）：PureDev 2.38.0→2.39.0。规则总账上限维持 55200 B（实测 55199 B），不新增脚本或常驻上下文，quick/normal 路径不变。

- **深审探针**（`references/review.md` §3）：审查者只提探针，写入者隔离执行并回传命令、退出码与输出；限 1 个临时文件、≤4 用例、≤12 断言、≤150 行，仅经公开入口/API，不 import 既有 tests。只把可由需求/不变量推出的失败判缺陷，规格未定义记「待验证风险」；禁改软断言，确认修复后转正式回归测试。`audit` 无写入者仍只静态追踪。
- **失败检查点**（`references/review.md` §3）：高风险深审增补解析边界（空/截断/编码/长度±1）、数值（溢出/舍入/0/负）、鉴权（对象归属/租户/密钥入日志）、并发（重复提交/超卖/ABA）四类；测试有效性同时核对删除/跳过/放宽的断言与新增导出是否被测。
- **预算与校验**：不升 `MAX_TOTAL`；为容纳新规则对 `references/review.md` 等量压缩（删去 §4 反例示例、收紧重复措辞及示例）。规则总账 55138→55199 B，full 闭包 41014→41075 B，normal/quick 与常驻规则不变。版本串同步到 PureDev 2.39.0。
- **验证**：`bash scripts/check.sh`（§11 pytest 401 项）、`bash scripts/smoke-install.sh`、`bash puredev/tests/cases/version-gate/run.sh`、`bash puredev/tests/cases/models-config/run.sh` 全通过。

## 2.38.0 更新说明（2026-12-18）

仅支持 DSH 的规则与技能压缩：去掉其它宿主适配与构建期分支，按全局规则去重、拆分角色与低频审查专档，并精简 pureagy 入口；保留 pureagy 作为 DSH 内的可选只读 Gemini 设计/审查工具。

- **单宿主安装**（`scripts/sync-manifest.json`、`scripts/install.py`）：清单升 v2，删除 `hosts`/`links` 与 `--hosts`；固定安装 `~/.dsh/AGENTS.md` 软链与共享 `~/.agents/skills`。删除 Pi/Antigravity/Codex 规则与适配器，`agent-hooks/check_command.py` 收敛为无宿主参数的通用守卫（移除 Pi 自动回写与 Antigravity sleep 规则）。
- **去重复述**（`puredev/SKILL.md`、`references/roles.md`）：`quick` 核心只保留技能增量与 `AGENTS.md` 指针；新增 `references/standalone.md` 兜底；按 `role-dev.md`、`role-review.md`、`role-design.md` 拆分角色，子代理只读本角色文件；`triage.md` 的尝试预算指向 §1。
- **DSH 环境**（`environment.md`、`workspace.md`、`easyresearch/SKILL.md`、`pureagy/SKILL.md`）：删除 Pi/Antigravity/Codex 说明；DSH 派发用 `subagent` 新上下文，`subagent_fork` 只算隔离受限；EasyResearch 内联 DSH 工具并删除 `references/host-adaptation.md`。
- **按需专档**（`review.md` 拆分 `audit.md`、`untrusted-code.md`）：常规审查不加载全仓审计、瘦身审计与不可信代码隔离细则；普通审查页 6553→5404 B。
- **pureagy 入口减法**（`pureagy/SKILL.md`）：删参数表、退出码表与底层隔离机制，只保留调用姿势、不可覆盖红线与终态判定；8015→5094 B。
- **门禁与预算**（`scripts/check.sh`、脑图）：`PUREDEV_MAX_SIZE` 5350→4000 B；总量上限维持 55200 B（拆分/兜底后实测 55138 B）；normal 并发 31400→24500 B、full 并发 49400→41200 B，新增角色文件与冷页单页棘轮；Pureagy SKILL 上限 5300 B；移除多宿主 frontmatter 与 EasyResearch references 预算，改为去重、单宿主与专档红线检查。
- **测试**：`scripts/test_install.py` 重写为单宿主安装契约；`smoke-install.sh` 去掉宿主软链；`check_command` host 模式测试与 Pi TS 测试移除；bench 同步校验去掉宿主探测。
- **验证**：`bash scripts/check.sh` 全项通过（§11 pytest **401 项**）；`bash scripts/smoke-install.sh` 通过；`pureagy/tests/test_pureagy.py` 97 项通过。
- **版本串**：2.38.0 同步 `puredev/SKILL.md`、`puredev/README.md`、脑图 alt/标题与眉标、根 `README.md` 与本段；Pureagy 0.7.0 与 EasyResearch 1.3.0 同步各自 SKILL/README 与根 README。

## 2.37.0 更新说明（2026-12-18）

修正 pureagy 只读桥接的模型族/档位写法：`model` 只写模型族，不再携带 `-high` 等档位后缀；档位只由 `reasoning_effort`（pureagy runner 的 `--effort`）负责，并在 PureDev 配置校验与 pureagy runner 两层拒绝旧的后缀写法。按中版本升级：PureDev 2.36.0→2.37.0，Pureagy 0.5.2→0.6.0。

- **配置校验**（`scripts/models.py`）：`pureagy/` 的 `model` 若以 `-low/-medium/-high/-xhigh/-max` 结尾即报配置错误，提示模型族与 `reasoning_effort` 分开写；宿主完整 ID 不受影响，`role_overrides` 走同一校验。
- **pureagy runner**（`pureagy/scripts/agy_run.py`）：`--model` 同样拒绝带档位后缀的组合 slug（即使未传 `--effort`），在创建 run_dir 前 exit 2；正确调用是 `--model gemini-4-neon --effort high`，`--effort` 继续独立透传。
- **文档校准**（`puredev/references/pureagy.md`、`environment.md`、`puredev/README.md`、脑图、`pureagy/SKILL.md`、`pureagy/README.md`）：示例改为 `pureagy/gemini-4-neon` + `reasoning_effort: high`；说明 `agy models` 的 `族-档` 是组合显示，在线核对取模型族，不得把档位后缀写进 `model`。
- **门禁与预算**（`scripts/check.sh`、脑图）：`MAX_TOTAL` 54900→55200 B（实测 55035）；`full 并发` 49300→49400 B（实测 49318）；`COLD_PAGE_CAP` 1500→1700 B（pureagy.md 1641）；`normal 并发` 31357、`roles.md` 5265 不变；脑图总账文案同步 55200。
- **测试**：`pureagy/tests/test_pureagy.py` 新增 `test_cli_rejects_effort_suffixed_model_names`（95→96）：红测旧 runner 返回 0，修后 high-only、high、xhigh、max 均 exit 2 且无 run_dir，族名 + effort 成功并原样传入；`puredev/tests/cases/models-config/run.sh` 正例改用 `pureagy/gemini-4-neon`，新增后缀拒绝用例（红测 2 项「应被拒绝却通过」，修后通过）。
- **验证**：`bash scripts/check.sh` 全项通过（`§11` pytest **419 项**）；`bash scripts/smoke-install.sh` 通过。
- **版本串**：2.37.0 同步 `puredev/SKILL.md` 的 `metadata.version`、`puredev/README.md` 的「当前版本」与脑图 alt、根 `README.md` 技能表、`puredev/assets/puredev-mindmap.svg` 的 `<title>` 与 `PUREDEV` 眉标，以及本段；Pureagy 0.6.0 同步 `pureagy/SKILL.md`、`pureagy/README.md` 与根 `README.md`。

## 2.36.0 更新说明（2026-12-18）

给 PureDev 只读角色加一层薄桥接：`models.json` 里 `model` 写 `pureagy/<agy slug>` 的 `reviewer`/`designer` 改由 pureagy 的 `agy_run.py` 只读驱动（沿用 pureagy 现成 runner 与安全边界）；`developer` 的 `pureagy/` 在配置校验期直接拒绝。执行细则不复制进 PureDev，单独放冷路径 `references/pureagy.md`；pureagy skill 本身与 schema 未改。

- **路由与校验**（`scripts/models.py`、`agent-hooks/pi/apply-model.ts`）：`pureagy/<agy slug>` 仍按完整 ID 校验；`validate_role` / `validate_role_partial` 按角色拒绝 `developer` 的 `pureagy/`（含 `role_overrides`）；Pi 适配器对 developer 的 `pureagy/` 给出明确提示并保留原模型。
- **冷路径桥接**（`puredev/references/pureagy.md`，新增并登记 `COLD_PAGES`）：只接 reviewer/designer（`review`/`design` 模式）；effort `off`→`none`、`minimal`→`low`（报告注明）、`inherit` 不传；runner 先找 `../pureagy/scripts/agy_run.py` 再找 `~/.agents/skills/pureagy/scripts/agy_run.py`，找不到报受阻；执行/权限/成功判据/退出码/STALL 指回 pureagy SKILL；design 全字段模板落盘、review 字段映射；pureagy 无状态（无 `--resume`），终审二阶段改为新起一次 review 并披露「独立续审实例」；同 cwd 串行；涉密或禁止外发查询的仓库不得配置。
- **最小入口与链接**（`references/environment.md`、`roles.md`、`design.md`、`review.md`、`parallel.md`、`workspace.md`、`full.md`、`README.md`）：environment.md 只加字段说明与一句路由；能力判据改为看 pureagy runner；其余链接到冷页。
- **门禁与预算**（`scripts/check.sh`）：`normal 并发` 30700→31400 B、`full 并发` 48300→49300 B、`子代理 roles.md` 5150→5300 B、`MAX_TOTAL` 52300→54900 B（`SKILL.md` 5299 B 仍 ≤5350）；pureagy 冷页 1482 B 未扩容 `COLD_PAGE_CAP`；脑图总账上限与卡片同步。
- **测试**（`puredev/tests/cases/models-config/run.sh`）：新增 reviewer/designer 接受 `pureagy/`、developer 的配置与 `role_overrides` 拒绝、用户配置含 developer `pureagy/` 时暂停分派等用例。
- **审计修正**：明确 `--model` 只收去掉 `pureagy/` 前缀后的 slug；pureagy 角色跳过 subagent doctor 且宿主在线模型列表只约束宿主子代理模型；`category: "simplification"` 的 findings 映射为 `[建议]` 并汇总 `精简：约可净减 N 行`；design 缺节按重试口径处置；slug 拒绝空白、`-` 开头与 NUL；`validate_role*` 的 `role_name` 加默认值保持外部调用兼容；`review.md` 的二阶段细节只留 pureagy.md 单源，撤回 `COLD_PAGE_CAP` 扩容。
- **验证**：`bash scripts/check.sh` 全项通过（`§11` pytest **419 项**）；`bash scripts/smoke-install.sh`、`bash puredev/tests/cases/version-gate/run.sh`、`bash puredev/tests/cases/models-config/run.sh` 通过。
- **版本串**：2.36.0 同步 `SKILL.md` 的 `metadata.version`、`puredev/README.md` 的「当前版本」与脑图 alt、根 `README.md` 技能表、`puredev/assets/puredev-mindmap.svg` 的 `<title>` 与 `PUREDEV` 眉标，以及本段。

## 2.35.0 更新说明（2026-12-16）

让 Pi 宿主对 stdin `</dev/null` 写法错误（首段缺封闭、管道尾段误贴）直接回写完整修复命令；审计后补齐嵌套命令与边界安全，避免内层片段被当成整条命令。新增自动回写能力，按中版本从 2.34.0 升至 2.35.0。

- **Pi 自动修正 stdin 写法**（`agent-hooks/check_command.py`）：`stdin.pipe_truncated` 携带整条 `fixed_command`，`reason` 给完整改写命令（保留 `; echo ...` 等后续语句）；Pi 按修好的命令重算，只有除写法修正外无其它判定才返回 `fix` 直接执行，命中 `git.push` 等 `force_ask` 时不自动改写。首段缺 stdin 且尾段误贴时，`_close_head_stage` 先用同一套安全删除去尾段再补首段，一次收敛为 `cmd </dev/null | ...`；混合修正的 `fix` 文案统一为「已自动修正 stdin 写法」。
- **嵌套与边界审计修复**（同上）：所有递归 `evaluate_command`（heredoc、`$()`、反引号、`<()`/`>()`、子 shell、`sh -c`）显式 `report_fix=False`，内层 `stdin.pipe_truncated` 不再携带可被顶层回写的 `fixed_command`。管道检测先剥注释，带注释或反引号的语句不做字符串改写；`STDIN_DEVNULL_RE` 尾部收紧为 `(?=$|[\s;|&)<>])`，不误伤 `</dev/null.bak`；`_drop_late_stage_redirect` 只删被判为 stdin 过滤命令的尾段，保留非过滤段的显式重定向；引号内同形文本与掩码命中数不一致时退回 deny。
- **豁免审计去重与放行口径**（同上）：`evaluate_command` 用 `pending_audits` 收集 `confirm_exempt`，`evaluate_payload` 只在最终 `decision is None`（含返回 `fix` 之前）统一落盘一次；最终被 deny / force_ask 阻断的命令，即使中间某条语句命中了豁免也不记审计。写工具路径不变。
- **测试**（`agent-hooks/test_check_command.py`）：`agent-hooks/test_check_command.py` 352 项通过；新增嵌套五形态、注释/反引号边界、`/dev/null.bak`、多段过滤/非过滤、missing+tail 一次修复、混合修正文案、Pi 审计去重与阻断时不写审计的用例。
- **版本串**：2.35.0 同步 `SKILL.md` 的 `metadata.version`、`puredev/README.md` 的「当前版本」与脑图 alt、根 `README.md` 技能表、`puredev/assets/puredev-mindmap.svg` 的 `<title>` 与 `PUREDEV` 眉标，以及本段。规则正文未变，规则总账与场景闭包棘轮不变。
- **验证**：`bash scripts/check.sh` 全项通过（`§11` pytest **419 项**）；`bash scripts/smoke-install.sh` 通过。

## 历史版本归档（0.1.0 – 2.34.0）

完整逐版本变更记录见 `git log`；以下为各阶段核心演进里程碑：

| 版本区间 | 核心演进 |
| --- | --- |
| `2.30.0 – 2.34.0` | 引入 `pureagy` 只读设计/审查技能、`easyresearch` 并行调研技能与 `scripts/models.py` 跨供应商模型配置；拆分 `puredev/references/` 冷热按需加载并建立场景闭包字节棘轮。 |
| `2.20.0 – 2.29.0` | 建立三宿主（DSH / Antigravity / OpenCode）统一安装器 `scripts/install.py` 与 `sync-manifest.json`；补齐 `agent-hooks/check_command.py` 静态命令守卫与 `codebase_map.py`。 |
| `2.0.0 – 2.19.0` | 确立 `quick / normal / full / gate` 分流模型、并行子代理角色切片（`developer` / `reviewer` / `designer`）、账本预算脚本 `ledger.py` 与离线行为基准 `bench/`。 |
| `0.1.0 – 1.x` | 初始 `AGENTS.md` 常驻规则、单文件 `puredev/SKILL.md` 工作流与基础自动化门禁 `scripts/check.sh`。 |
