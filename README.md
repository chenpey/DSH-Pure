# DSH-Pure (`@local/dsh-pure`)

单仓全栈 DeepSeek Harness 扩展包（面向 `engines.dsh: "^0.3.0-rc.5"`，Node `>=22.19.0`）。

- 最低运行底座：DSH `0.3.0-rc.5`（`engines.dsh: ^0.3.0-rc.5`）；Node `>=22.19.0`
- 包名 / 唯一可见模式 ID：`@local/dsh-pure` / `dsh-pure`

## 安装 / 更新 / 卸载

### 1. 准备 `dsh` 命令

- **macOS（zsh）**：路径含空格，别名值内需再包一层双引号：
  ```sh
  echo "alias dsh='\"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh\"'" >> ~/.zshrc && source ~/.zshrc
  ```
- **Windows**：在 DSH Desktop 应用菜单选择「管理 dsh 命令…」→「安装」，或按 DSH 跨平台 CLI 约定设置别名。
- **Linux**：把 DSH CLI 的 `dsh` 放进 `PATH`，或设置对应 shell 别名。Linux CLI 路径仍待真机核验。

### 2. 安装、更新或卸载

```sh
dsh plugin --profile desktop add github:chenpey/DSH-Pure
dsh plugin --profile desktop exec dsh-pure-update
dsh plugin --profile desktop exec dsh-pure-uninstall --apply
```

`dsh-pure-update` 封装 `pnpm update @local/dsh-pure`，并在完成后打印版本变化或 `DSH-Pure 版本未变化：<当前版本>`。安装、更新、卸载后重启 DSH，新会话生效。

**文档随安装与更新自动同步**：插件在每次 profile 加载时（`plugin/rules-sync.js`，行 `pure-rules-sync`）把本包的 `rules/base.md` + `rules/profile-fullstack.md` 合成写入托管的 `$DSH_HOME/AGENTS.md` —— 缺失或与当前规则不一致才写（原子替换），写前备份到 `$DSH_HOME/.dsh-pure-backups`。**自动同步只处理这一份带托管标记的文件**：profile 加载时只检查 `$DSH_HOME/AGENTS.md`，没有托管标记的文件、符号链接与目录一律不动并记一条警告；`~/.agents/skills/{puredev,pureagy,easyresearch}` 遮蔽副本不在加载路径里，由 `dsh-pure-update` 与 `dsh-pure-sync --apply` 清理。`dsh-pure-update` 更新成功后会以新装包里的 `dsh-pure-sync --apply` 跑一次完整同步（含遮蔽副本清理与旧软链接管），不必等重启；需要预览或回滚时运行 `dsh plugin --profile desktop exec dsh-pure-sync --check|--rollback`（同样遵循 `$DSH_HOME`）。注意：手动删掉带托管标记的 `AGENTS.md` 后，下次 profile 加载会重新写回；想保留自己的规则就改用不带该标记的文件。

**卸载用 `dsh-pure-uninstall`**（默认 `--check` 只打印计划，`--apply` 才动手）：它一次清掉插件在本机写入的全部内容 —— 依赖与 `node_modules`（先 `pnpm remove`，launcher 不是 pnpm 时直接改 manifest 与目录）、`dsh.profile.bundles` 条目、profile `cordis.patch.yml` 里属于本包的行（含你在配置卡保存的角色配置；其余行与注释原样保留）、`$DSH_HOME/storages/dsh_pure`、`$DSH_HOME/.dsh-pure-backups`、带托管标记的 `$DSH_HOME/AGENTS.md`，以及临时产物 `dsh-pure-pureagy/`、`pureagy-*` 运行目录与 `pureagy-detached-*.log`。不带托管标记的 `AGENTS.md` 与符号链接只报告不动。

`dsh plugin --profile desktop remove` 只移除依赖与 bundle 选择，profile patch 里的配置行、state、备份、`AGENTS.md` 与临时运行都会留下，重装后旧配置会重新生效 —— 因此卸载走上面的 `dsh-pure-uninstall`。

## 项目架构脑图

```mermaid
mindmap
  root((DSH-Pure v0.11.1))
    1. 宿主装配与根服务
      单一可见预设 dsh-pure (plugin/preset.js, 禁通用 subagent)
      官方工具基座 (bash-sandbox / fs / fs-search / web / skill / subagent-control)
      上下文压缩 (compaction-basic 0.68 + tool-result-pruner 8192)
      根域服务 (pure-config / pure-rules-sync / pure-settings-rpc / pure-client-host)
      隔离运行时组 pure-runtime (pureStateStore / pureService / commands / role-delegation)
    2. 5 角色委派与并发控制
      5 个委派工具 (delegate_scout / design / dev / review / research)
      双执行器路由 (dsh_subagent + pureagy Host Runner)
      异步控制 (pureagy_wait / pureagy_cancel + subagent-control)
      统一模型目录共享缓存 (plugin/lib/model-catalog.js)
      6 分片在途并发上限 (开发与审查共用, 完成后立即释放, 模型自主选 1-6 分片)
    3. 纯 JS 护栏、策略与状态
      工具白名单策略 (plugin/policy.js, 20 个允许工具)
      纯 JS 命令与路径护栏 (plugin/guard/command-guard.js / rules.js / path-guard.js)
      结果脱敏 (plugin/guard/result-guard.js + guards/redaction-rules.json + .sha256)
      纯 JS 代码库地图 (guards/codebase-map.mjs, 零 Python 依赖)
      持久化状态库 (plugin/state-store.js: 子代理/pureagy 生命周期与 7 天 GC)
    4. 斜杠命令与零开销审计
      /pure-audit (audit-aggregator.js + session-classifier.js, 零原文泄漏)
      /pure-config 与 /pure-models (Session 级 JSON 信封回退 RPC)
    5. Web UI 面板
      插件设置页 (RoleModelSettings.tsx + RoleCard.tsx + SettingsStatusBanners.tsx + dsh-model-helpers.ts)
      会话侧边审计面板 (ContextAuditPanel.tsx)
      打包构建 (client/index.tsx -> client/bundle.js)
    6. 内置规则与零拷贝 Skills
      全局规则自动同步 (rules/base.md + profile-fullstack.md -> AGENTS.md)
      skills/puredev (quick/normal/full 分诊、账本与 references)
      skills/pureagy (Antigravity CLI 协议与执行封装)
      skills/easyresearch (结构化只读联网调研)
    7. 运维 CLI 与测试体系
      运维 CLI (dsh-pure-sync / dsh-pure-update / dsh-pure-uninstall)
      构建与探针 (build-client / compose-rules / sdk-smoke / phase0-probes)
      全量回归测试 (14 个 Node 测试套件 + skills pytest)
```

## 核心特性

- **唯一可见模式 `dsh-pure`**：移除通用 `subagent` 工具防止绕过，暴露 5 个角色委派工具（`delegate_scout`、`delegate_design`、`delegate_dev`、`delegate_review`、`delegate_research`）、`@deepseek-ai/dsh-tool-subagent-control` 与 `pureagy_wait` / `pureagy_cancel`。`delegate_review` 支持 `stage: "design" | "dev" | "standalone"`：`stage: "design"` 选 `roles.designReview`（设计审查）、`stage: "dev"` 选 `roles.review`（开发审查）、省略或 `stage: "standalone"` 选 `roles.standaloneReview`（独立审查），三个审查档各自独立配置。
- **状态持久化与强隔离**：基于 DSH `storage` / `storage-domain` 持久化子代理角色/工具白名单与 `pureagy` 运行映射；`agent/created` 按 `subagent/descriptor` 单一真理表 fail-closed 校验（缺记录 / storage 失败 / `aborted` 即锁定并按角色白名单 `tools.restrict`）；归档/取消归档不清理角色记录。
- **无运行时熔断预算、统一 6 分片在途并发上限**：不设步数、工具调用数、连续同错上限，也不设会话级累计审查硬闸；开发、审查与全部委派角色共用单会话 **最多 6 个在途并发分片**的硬上限（超限返回可恢复错误 `CONCURRENCY_LIMIT_REACHED`，分片完成后立即释放槽位），由模型根据任务规模与模块耦合度自主选择 1–6 个分片，返工收敛遵循 `workflow.defaultDesignRounds` / `defaultReviewRounds` 软约定，失控子代理由主代理 `interrupt_agent` 终止。
- **受信任 Host `pureagy` Runner**：`--timeout` 格式化为 `${totalTimeoutSec}s`（+30s grace）；启动前预留 `starting` 并在 `wait`/`cancel` 自愈；强校验 `parentSessionId` 归属与受控临时目录；`plugin/guard.js` 拒绝经 `bash` 直接调用 `agy_run.py`；`pureagy_wait` 模型可见结果压在 pruner 的 8192 字符阈值以下（6 KiB 上限、`response` ≤4K 字符、超限回退仅保留标量摘要与 `final_file`）；`final.json` 已落盘时直接读产物结算而不 spawn 探测，同 `(runId, timeoutSec)` 15 秒内重复等待复用上次结果并标 `deduped`，终态一律按 `status === 'SUCCESS' && structured_output_valid && runner_exit_code === 0` 判定有效成功，`delegate_review` 可传 `specRef` 让 pureagy 终态回报规格外条数（`outOfSpecCount`，dsh_subagent runner 返回 `specRefIgnored: true`）。
- **彻底纯 JS 护栏与零复制 Skills**：`plugin/guard.js` 在 Host 进程内纯 JS 执行防卡死（交互命令/无超时网络命令）、高危操作（磁盘/根目录/非临时 `rm -rf`/破坏性 `git`/`curl|sh`）、`.env`/凭据目录拦截与输出脱敏（基于 `guards/redaction-rules.json`），零 Python 子进程冷启动开销（命令/路径/结果脱敏子模块位于 `plugin/guard/`，按需代码库导出地图脚本 `guards/codebase-map.mjs` 同样为纯 Node JS 实现）。**脱敏分工边界**：本地侧是不可逆的 `[REDACTED:<Rule>]` 脱敏（`read`/`grep`/`glob`/`write`/`edit` 拦截 + bash 护栏 + 工具结果收口，覆盖 PEM 块、固定前缀、上下文键名与 `.env` 赋值，统一 `[REDACTED:<Rule>]`，fail-closed）；网关侧（Magpie）负责可逆占位符代换（形状 `/\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/`）与出网 PII/NER/图片 OCR/流式还原，本地守卫绝不仿造该形状，并拦截把该形状写进文件；Web 侧（`web_search`/`web_fetch`）同样执行 PEM 块与固定前缀脱敏，但不跑本地上下文规则；残余边界是键名非闭集 —— 未知字段名或非模式化随机值的密钥无法保证被本地规则识别。内置 `rules/` 与 `skills/{puredev,pureagy,easyresearch}`（经 `bundledSkillDir` 零复制挂载）；`scripts/dsh-pure-sync.mjs` 安全同步 `~/.dsh/AGENTS.md` 并清理旧 `~/.agents/skills/` 遮蔽副本（同步核心在 `plugin/lib/rules-sync-core.js`，Host 插件与 CLI 共用）。**写回护栏**：整文件 `write` 若使任一已知规则名的 `[REDACTED:<Rule>]` 标记计数高于磁盘原文件即阻断（疑似把脱敏视图写回磁盘，提示重新读取原文件或改用 `edit`）；目标超过 2 MiB、非普通文件或读盘失败只跳过该项比对，`heredoc`/`bash` 重定向与 `edit` 增量写入不在该检查覆盖内。
- **Plugins 页配置卡与会话上下文审计**：`client/index.tsx` 是 Web 客户端入口（与 `RoleModelSettings.tsx`、`RoleCard.tsx`、`SettingsStatusBanners.tsx`、`dsh-model-helpers.ts`、`ContextAuditPanel.tsx`、`role-meta.ts`、`ctx-helper.ts`、`numeric-drafts.js`、`styles.ts` 等手写模块），`npm run build:client` 用 esbuild 生成 `client/bundle.js`（DSH `window.__ModuleLoader__` 工厂，由 `npm test` 校验产物同步）。模型与运行配置页注册到 `plugins.bundle.config`（`key: '@local/dsh-pure'`），在「插件 → DSH-Pure」详情中按三个核心场景分组编辑：**设计**（设计 + 设计审查）、**开发**（开发 + 开发审查）、**独立审查**，另有工作流审查轮次与辅助角色（侦察/调研），共 7 个配置档；`pureagy` 角色的推理深度固定 `inherit`（模型名后缀即档位，不单独设档），只有 `dsh_subagent` 角色可选 `reasoningEffort`。`dsh_subagent` 角色的模型下拉与官方「子智能体」设置页同源：`models/list` 经 Host `modelController.catalog()`（或 `llm` 注册表）读取提供方/模型显示名并按提供方分组，同时读取 `subagentModelSelection.allowedRoutes()` 标记授权；`inherit` 表示「与父 Agent 相同」，未授权模型显示为不可选，官方开关关闭时只能继承父 Agent；推理深度下拉按所选模型在目录中的受支持档位裁剪，剔除已退役的 `off`，未设置、切换模型后不支持或无法识别的值一律回落 `high`。打开即自动读取配置、独立的模型目录加载不阻塞表单，保存后 `.volatile()` 热更新；Host 侧 `plugin/settings-rpc.js` 经 owner-only 认证通道 `/dsh-pure` 提供 `config/get`、`config/save`、`models/list`（不写 Session 日志）。会话面板 `conversation.session.panel.section` 只保留会话级「上下文审计」，经 `pure-audit` 命令手动刷新，复用 DSH session projection / `ctx.tokenMeter` 与子 Session 聚合（冷子会话受限并发且释放 `SessionObservation` 租约），不返回原文；审计快照新增「委派与审查」区（最近 ≤12 条委派记录的 `role/runner/model/status` 与 `hasDevWithoutReview` 警告，超 4 KiB 先裁该明细并标注截断）；子代理会话无法执行 commands，客户端把 `session/agent-busy` 映射为“请在父会话查看”的中文提示；注意 DSH 仍会把 `command/done` 的 `result.text` 写入会话日志（`recordInput: false` 只保护输入），因此结果已最小化并限长 32 KiB。会话命令共三个：`pure-config` / `pure-models` / `pure-audit`。

## 本地开发与验证

```sh
npm install           # 安装 esbuild 开发依赖（仅构建/测试客户端产物需要）
npm run build:client  # 由 client/index.tsx 及其兄弟模块重新生成 client/bundle.js
npm test              # 运行全部 Node 单元与集成回归测试
npm run test:py       # 运行 skills/pureagy/tests 与 skills/puredev/tests/test_ledger.py 的 pytest 回归测试（代码地图已改为 Node 测试，在 npm test 中运行）
npm run compose-rules # 重新合成 rules/AGENTS.md
npm run sync:check    # 干跑检查 ~/.dsh/AGENTS.md 与旧技能清理计划
npm run sync          # 应用安全迁移（自动备份）
npm run sync:rollback # 回滚最近一次迁移备份
npm run probe         # Phase 0 探针：live SDK 配置下自动跑隔离 profile smoke；完整 live-model 探针仍为发布闸门（exit 3）
npm run smoke         # 隔离 SDK 冒烟：JSON-RPC initialize + dsh-pure preset 挂载 + 工具面/命令/描述符 fail-closed 实机校验
```

## 开源协议

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），详见 [LICENSE](./LICENSE)。
