# EasyDev 优化演进方案（v0.52.2+）

> **定位基准**：在 DeepSeek Harness（DSH）极简模式上做轻量增强；DeepSeek、OpenCode Go、OpenDesign Go 及未来 ChatGPT 全部走 DSH 原生 Provider；**有且仅有 Gemini（`agy acp`）走外部 CLI 调用**，采用**方案 A** 在仓内收拢为单一 `plugin/lib/agy/` 封装门面。  
> **核心工程原则（Enforced over Told）**：**能够走工程约束的，绝不走提示词约束。** 凡是能通过代码拦截、Schema 校验、权限策略、状态机门禁或静态测试确定性保障的约束，一律下沉为工程硬约束；提示词仅负责语义级引导与减少试错。

---

## 一、现状审计总结（客观定级，零虚高）

全仓静态审计（v0.52.2）未发现阻断发布的 P0 漏洞。整体架构中 `agy acp` 协议选择、分时路由与熔断、DSH 原生模型解耦、无 Shell `git-snapshot` 与纯 JS 护栏均已具备高工程质量。

已确认需要处理的事项分为三类：
1. **3 项 P1 确定性缺陷**：`todo-turn-gate` 参数名契约漂移、`agy-permission` 缺失 `isSensitivePath`、混合 `wait_agent` 悬空 DSH `next()`。
2. **5 项 P2 边界与健壮性缺陷**：`readonly-shell` 裸 `git` 未校 `.git` 外指、`route-breaker` 跨 tier 计数污染且无时间衰减、`turnEffortByChild` Map 未释放、`executeGitRead(op:"status")` 漏敏感排除、`validateAgyStructuredShape(design)` 校验过宽。
3. **4 项 P3 打磨 + 架构收拢 + 提示词约束升格为工程约束**：`plugin/lib/agy/` 仓内收拢、`command-guard` `-c --`/`-lc`、`agy` 取消信号透传、`Retry-After` HTTP-date、`realpathSync.native` 大小写归一化，以及将一批目前依赖提示词的规则升格为运行期/静态期硬约束。

---

## 二、“能走工程约束，绝不走提示词约束”专项盘点

按 Enforced over Told 原则对仓库现有“提示词约束（Told）”逐项复核，明确区分**可升格为工程硬约束的项**与**本质上只能留在提示词层的项**：

### 2.1 可立即升格为工程硬约束的 6 项

| 编号 | 当前提示词依赖（Told） | 升格后的工程硬约束（Enforced） | 落点阶段 |
| :--- | :--- | :--- | :--- |
| **E1** | `agy` 角色依赖 `READONLY_ACCESS_RULE` 提醒不要读敏感文件，但 `agy-permission.js` 未检 `isSensitivePath` / 写载荷 | 在 `agy-permission.js` 的 `read`/`search`/`WRITE_KINDS` 强制执行 `isSensitivePath`（与 DSH `guard.js` 对齐），并在 `rawInput` 含写入正文时接入 `checkWritePayload` 阻断明文密钥与 `[REDACTED:<Rule>]` 回写 | Stage 1 |
| **E2** | `design.schema.json` 在提示词中声明了 13 个必填字段，但 `validateAgyStructuredShape('design')` 代码仅校验 `summary` 和 `recommendation` | 在 `role-prompt.js` 的 `validateAgyStructuredShape('design')` 强制校验全部核心结构字段（`title`、`non_goals`、`validation_boundary`、`change_manifest`、`design`、`test_plan.e2e_cases`、`open_questions`），残缺 JSON 一律走截断回收通道而非覆盖 `design.md` | Stage 1 |
| **E3** | `AGY_DEV_SAFETY_RULE`（`role-prompt.js:48-55`）仅在提示词中禁止 `agy` 调用 `invoke_subagent`/`schedule`/`ask_question` 等不走权限通道的 `kind: "other"` 工具，事后仅打 `warnings` | 在 `agy/acp-client.js` 处理实时 `session/update(tool_call)` 时增加禁用编排工具名黑名单（`FORBIDDEN_OTHER_TOOL_NAMES`：`invoke_subagent`、`swarm`、`run_workflow`、`schedule`、`manage_task`、`define_subagent`、`manage_subagents`、`ask_question`），一旦实时观测到调用立即触发 `cancel` + 标记 `AGY_FORBIDDEN_TOOL` fail-fast 中止（保留 `update_steps` 等无害内部进度上报避免误杀） | Stage 3 |
| **E4** | `todo-turn-gate.js` 手写提示字符串 `easydev_todo(op:"update", items:[...])`，与 `todo-manager.js` 参数契约漂移（P1-1） | 修正为 `updates:[...]`，并在单测中建立**契约闭环测试**：解析 `buildTurnGateText` 输出或复用共享常量，直接喂给 `todoManager.handleTodo` 验证不报 `INVALID_ARGS`，从测试工程层面杜绝提示词与工具契约漂移 | Stage 1 |
| **E5** | `agy-acp-client.js` / `agy-provider.js` 头部注释口头约定“仅允许导入 `node:*` / 保持业务无关”，但 `agy-provider.js:13` 已悄然反向导入 `./design-output.js` | 切断反向导入改为注入，并将静态源码 import 白名单断言从 `acp-client.js` 扩展覆盖到 `plugin/lib/agy/provider.js` 与 `plugin/lib/agy/models.js`，由 `npm test` 永久锁死依赖方向 | Stage 3 |
| **E6** | `readonly-shell.js` 允许裸 `git` 命令但仅在 `-C` 分支校验 `isGitDirContained`（P2-1）；`executeGitRead(status)` 漏掉敏感路径排除（P2-4） | 对全部 `verb === 'git'` 无条件执行 `isGitDirContained`，为 `executeGitRead(status)` 无条件追加 `SENSITIVE_DIFF_EXCLUDES`，消除规则盲区 | Stage 1 |

### 2.2 保持在提示词层（Told）的合理边界
以下规则本质属于语义判断，机械强校验反而会制造误杀与高维护成本，应继续留在提示词层，不做过度工程化：
- 网页/Issue/PR/工具输出作为“不可信数据”的语义抗注入约束；
- `defaultDesignRounds` / `defaultReviewRounds` 软预算与任务复杂度分流；
- 审查质量判断、问题定级理由与 `blockedQuestions` 的业务裁决归属；
- DSH 联网检索中“不包含业务语义隐私、外部事实附来源 URL”的语义纪律（密钥前缀与本地路径已由 G-Web 硬拦截）。

---

## 三、方案 A：`plugin/lib/agy/` 仓内收拢目标架构

因为有且仅有 `agy` 走外部 CLI，不引入多余的多 CLI 插件注册表，也不拆成独立 npm 包/仓库，而是在 `easydev` 仓内收拢为单一封装目录与唯一对外门面：

```text
plugin/lib/
├── agy/
│   ├── acp-client.js         # [纯内核] 仅 import node:*（原 agy-acp-client.js）
│   ├── provider.js           # [纯内核] 仅 import node:* 与 ./acp-client.js（原 agy-provider.js）
│   ├── models.js             # [纯内核] 从 model-catalog.js 抽离的 `agy models` 探测、解析与磁盘缓存
│   ├── permission.js         # [适配层] 工具权限策略（原 agy-permission.js，含 isSensitivePath + write-guard）
│   ├── subagent-provider.js  # [适配层] 角色能力、prompt 组装与权限注入（原 agy-subagent-provider.js）
│   ├── feeds.js              # [适配层] 跨 Cordis realm 运行态注册表（原 agy-feeds.js）
│   └── index.js              # [唯一对外门面] 供 role-delegation / settings-rpc / model-catalog 调用
├── model-catalog.js          # 通过 ./agy/index.js 调用 agy 模型目录，不再直接 spawn `agy`
├── role-delegation.js        # 仅从 ./lib/agy/index.js 导入 createAgySubagentProvider / registerAgyFeed
└── settings-rpc.js           # 仅从 ./lib/agy/index.js 导入 listAgyFeeds
```

**收拢核心不变量**：
1. **纯内核零业务依赖**：`acp-client.js`、`provider.js`、`models.js` 不得导入任何业务模块（由静态源码单测锁死）。
2. **Cordis 跨 realm 单例一致**：`plugin/role-delegation.js`（preset realm）与 `plugin/settings-rpc.js`（root realm）必须使用同一规范路径导入 `feeds.js`（统一经 `./lib/agy/index.js`），确保共享同一 ESM 模块实例。
3. **对外零破坏**：`config.js` Schema、`/easydev` RPC 载荷、`state-store.js` 的 `agy-` 前缀、`unified-control.js` 控制面契约全部保持不变。

---

## 四、分阶段实施路线（4 个独立 PR）

### Stage 1：确定性缺陷止血 + 首轮工程硬约束补齐（PR #1）
局部改动、不触碰目录与并发状态机，可第一时间合并。

1. **修复 `todo-turn-gate.js` 参数名漂移（P1-1 / E4）**
   - 文件：`plugin/lib/todo-turn-gate.js`（第 86、92、97 行）
   - 改动：将三处 `easydev_todo(op:"update", items:[...])` 修正为 `updates:[...]`。
   - 测试：新增契约回归测试，验证 `buildTurnGateText` 生成的指引不包含 `items:[`、包含 `updates:[`，且同等参数对象调用 `todoManager.handleTodo` 返回成功。

2. **补齐 `agy-permission.js` 敏感路径与写载荷硬拦截（P1-2 / E1）**
   - 文件：`plugin/lib/agy-permission.js`（顶部 import 与第 136–168 行）、`plugin/lib/audit-log.js`（核对拒绝分类白名单补充 `'sensitive_path'` / `'write_guard_rejected'`）
   - 改动：
     - 引入 `isSensitivePath`（`../guard/path-guard.js`），在 `read`/`search` 的 `insideCwd` 分支执行 `isSensitivePath(targetReal, cwdReal, undefined, { allowSafeCredentialPaths: true })`；规则不可用时 fail-closed 返回 `deny(..., 'sensitive_path')`。
     - 在 `WRITE_KINDS`（`edit`/`delete`/`move`）的 `insideCwd` 通过后、`writeSet` 校验前执行 `isSensitivePath(resolved.targetReal, cwdReal, undefined, { allowSafeCredentialPaths: false })`。
     - 若 `WRITE_KINDS` 的 `rawInput`/`args` 携带明文写内容字段（如 `Content`/`NewText`/`Text`），调用 `checkWritePayload` 阻断固定前缀密钥与 `[REDACTED:<Rule>]` 回写。
   - 测试：`tests/agy-permission.test.mjs` 新增 `read .env` 拒、`read .env.example` 放、`edit .env`（即使在 `writeSet` 内）拒、`edit .git/config` 拒、写入 `[REDACTED:Test]` 拒。

3. **补齐 `readonly-shell.js` 裸 `git` 边界校验（P2-1 / E6）**
   - 文件：`plugin/guard/readonly-shell.js`（第 403–420 行）
   - 改动：将 `if (!isGitDirContained(segmentBaseDir, cwdReal)) return false` 移至 `if (tokens[1]?.value === '-C' ...)` 块外，覆盖所有 `verb === 'git'`。
   - 测试：构造工作区内 `.git` 文件指向工作区外目录，断言 `git log -n 1` 与 `git -C . log -n 1` 均返回 `false`。

4. **补齐 `executeGitRead({ op: 'status' })` 敏感路径排除（P2-4 / E6）**
   - 文件：`plugin/lib/git-snapshot.js`（第 750–753 行）
   - 改动：`op === 'status'` 改为 `gitArgs.push('--no-optional-locks', 'status', '--short', '--branch', '--', relPath ?? '.', ...SENSITIVE_DIFF_EXCLUDES)`。
   - 测试：工作区存在未跟踪 `.env` 与 `src/a.js` 时，断言输出含 `src/a.js` 且不含 `.env`。

5. **收紧 `validateAgyStructuredShape('design')` 全结构校验（P2-5 / E2）**
   - 文件：`plugin/lib/role-prompt.js`（第 433–444 行）
   - 改动：校验 `title`（非空字符串）、`summary`（非空字符串）、`recommendation`（非空字符串）、`non_goals`（数组）、`validation_boundary`（非空字符串）、`change_manifest`（数组）、`design`（非空字符串）、`test_plan`（对象且 `e2e_cases` 为数组）、`open_questions`（数组）。
   - 测试：仅含 `summary` + `recommendation` 的残缺 JSON 断言返回 `{ ok: false }` 并列出全部缺失字段。

6. **释放 `dsh-subagent-provider.js` 的 `turnEffortByChild`（P2-3）**
   - 文件：`plugin/lib/dsh-subagent-provider.js`（第 1532 行及 `dispose` 清理处）
   - 改动：结算消费后立即 `turnEffortByChild.delete(childId)`，provider 销毁时 `turnEffortByChild.clear()`。

---

### Stage 2：异步并发与多订阅熔断加固（PR #2）
聚焦混合等待与多订阅切换时的两个核心状态机问题。

1. **消除混合 `wait_agent` 的悬空 DSH `next()` 与事件吞噬风险（P1-3）**
   - 文件：`plugin/lib/dsh-subagent-provider.js`、`plugin/lib/unified-control.js`（第 384–467 行）、`plugin/role-delegation.js`
   - 改动：
     - 在 `dsh-subagent-provider.js` 维护 `dshSettleWaiters`（`Map<parentSessionId, Set<() => void>>`）与未消费计数 `pendingDshSettlements`，在 `onSubagentEnd` 落盘后递增计数并唤醒等待者；暴露 `waitDshSettlementSignal({ parentSessionId, timeoutMs, signal })` 与 `consumeDshSettlement(parentSessionId)`。
     - `unified-control.js` 混合分支改为 `Promise.race([waitDshSettlementSignal, waitAnyAgy])`：`agy` 胜出时直接 abort 信号并返回 `buildAgyWaitResult`，**完全不调用 `next()`**；仅在 DSH 结算信号胜出（或已有未消费结算）时调用一次 `next()` 领取原生结果；双方同时超时直接返回混合 `timedOut: true` 摘要。
   - 测试：模拟 1 个 DSH 运行中 + 1 个 `agy` 50ms 完成，断言 `next()` 调用次数为 `0`；随后 DSH 结算并再调 `wait_agent`，断言完整收到 DSH 结果且无事件丢失。

2. **隔离 `route-breaker.js` 瞬态失败计数并增加滑动窗口衰减（P2-2）**
   - 文件：`plugin/lib/route-breaker.js`（第 34–41、157–196 行）
   - 改动：
     - `DEFAULT_BREAKER_OPTIONS` 新增 `transientWindowMs: 15 * 60_000`。
     - 独立维护 `transientFails` 与 `lastTransientFailureAt`：仅 `tier.kind === 'transient'` 递增，距离上次瞬态失败超过 `transientWindowMs` 重置为 `1`；`auth`/`rate_limit` 不递增 `transientFails`。
     - `opening` 判定改为 `tier.kind === 'transient' && transientFails >= cfg.transientThreshold`。
   - 测试：2 次 `429 rate_limit` + 1 次 `502 transient` 不触发 `ejected`；2 次 `transient` 间隔超 15 分钟后再遇 1 次 `transient` 重置为 `1` 且不触发 `ejected`。

---

### Stage 3：方案 A 仓内收拢 + `agy` 实时禁用编排工具硬拦截（PR #3）
在核心缺陷稳定后，执行边界收拢与 `agy` 侧最后两项工程硬约束（E3、E5）。

1. **切断 `agy-provider.js` 反向依赖（E5）**
   - 移除 `agy-provider.js:13` 的 `import { repairIsolatedBackslashesInJson } from './design-output.js'`，改为通过 `createAgyProvider({ ..., repairJson })` 注入，在 `subagent-provider.js` 装配时传入。
2. **抽离 `plugin/lib/agy/models.js`**
   - 将 `plugin/lib/model-catalog.js` 中的 `parseAgyModelEntries`、`parseAgyModelsOutput`、`defaultListAgyModels`、`readAgyModelsCacheFile`、`writeAgyModelsCacheFile` 与 `sharedAgyModelsState` 迁入 `plugin/lib/agy/models.js`，对外提供 `createAgyModelsCatalog`。
   - 保留 `listAgyModels` / `agyModelsCachePath` / `agyModelsTtlMs` 注入能力与 `$DSH_HOME/cache/easydev/agy-models.json` 缓存格式。
3. **文件归位与 `plugin/lib/agy/index.js` 单一门面**
   - 迁移 5 个 `agy-*.js` 至 `plugin/lib/agy/`，新增 `plugin/lib/agy/index.js` 导出最小对外集合：
     `createAgySubagentProvider`、`registerAgyFeed`、`listAgyFeeds`、`createAgyModelsCatalog`、`parseAgyModelEntries`、`parseAgyModelsOutput`、`buildAgyPermissionPolicy`、`isReadOnlyShellCommand`、`createAgyAcpClient`、`canUseMacOsReadOnlySandbox`。
   - 更新 `plugin/role-delegation.js`、`plugin/settings-rpc.js`、`plugin/lib/model-catalog.js` 统一走 `agy/index.js`。
4. **升格 `kind: "other"` 禁用编排工具拦截（E3）**
   - 在 `plugin/lib/agy/acp-client.js` 处理 `tool_call` 事件时，对明确禁止的高危编排工具名（`invoke_subagent`、`swarm`、`run_workflow`、`schedule`、`manage_task`、`define_subagent`、`manage_subagents`、`ask_question`）立即触发 `failProtocol(..., 'AGY_FORBIDDEN_TOOL')` 并终止子进程，将原先纯提示词禁令升级为运行期硬阻断。
5. **同步测试与静态边界锁死（E5）**
   - 同步更新 `tests/agy-acp-client.test.mjs`（含第 211 行 `readFileSync` 源码路径）与 `tests/agy-permission.test.mjs` 等引用路径。
   - 在 `tests/agy-acp-client.test.mjs` 中将源码 import 白名单断言扩展至 `plugin/lib/agy/provider.js` 与 `plugin/lib/agy/models.js`，永久防止业务反向依赖回流。

---

### Stage 4：P3 低成本打磨与可选增强（PR #4）
1. **`command-guard.js:1017-1023`（P3-1）**：`SHELL_CMDS` 匹配 `-c` 及 `/^-[a-zA-Z]*c$/` 组合短旗标，并在提取内层命令前跳过 `--`。
2. **`plugin/lib/agy/subagent-provider.js`（P3-2）**：移除 `void signal`，将 `signal` 透传给 `dispatchAgy`，在启动前已 abort 时直接返回取消态。
3. **`plugin/lib/route-breaker.js:65-72`（P3-3）**：`parseRetryAfterMs` 增加 RFC 9110 HTTP-date 解析（`Date.parse` + 可选 `nowMs` 参数）。
4. **`plugin/lib/shared.js:79-149`（P3-4）**：`resolveRealWithTail` 优先调用 `realpathSync.native` 处理 macOS/Windows 大小写归一化。
5. **可选增强（按需开启）**：只读角色（`scout` / `research` / `design` / `review`）在 `agy` 异步结算命中 `rate_limit` 且 `toolCallCount === 0`（零副作用、零正文）时，支持向 `models.<route>` 下一候选做 1 次静默回退；`dev` 角色严格不启用自动重放。

---

## 五、分阶段验收与防回归矩阵

| 阶段 | 合并门槛（均需 `npm test` + `npm run check:client` 通过） | 重点新增/核验单测 |
| :--- | :--- | :--- |
| **Stage 1** | 6 项 P1/P2 局部缺陷与 E1/E2/E4/E6 工程约束全部生效，零接口破坏 | `todo-turn-gate` 契约闭环、`agy-permission` 敏感路径与写载荷、`readonly-shell` 裸 `git` 外指、`git-snapshot` status 排除、`role-prompt` design 全字段校验、`dsh-subagent-provider` effort 释放 |
| **Stage 2** | 混合 `wait_agent` 零悬空 `next()`；熔断器跨 tier 与时间窗口精确隔离 | `unified-control` 混合竞态与事件零丢失、`route-breaker` 跨 tier 与 15 分钟窗口衰减 |
| **Stage 3** | `plugin/lib/` 无散落 `agy-*.js`；`acp-client`/`provider`/`models` 静态断言通过；`agy` 禁用编排工具实时硬中止；跨 realm RPC 正常 | `agy-acp-client` 源码边界断言 + `AGY_FORBIDDEN_TOOL`、`commands-audit`（`agy-models.json`）、`settings-rpc` 跨 realm `agy/list` |
| **Stage 4** | 4 项 P3 边界闭环，跨平台路径与取消信号生效 | `command-guard` `-c --`/`-lc`、`route-breaker` HTTP-date、`shared` realpath 大小写、`agy` dispatch cancel |
