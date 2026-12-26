# DSH-Pure (`@local/dsh-pure`)

面向 DeepSeek Harness 的全栈单模式扩展包，提供 5 角色委派隔离、受信任 `pureagy` Host Runner、纯 JS 运行期护栏、内置规则与技能，以及 Plugins 页配置卡与会话审计面板。

- **运行要求**：DSH `>=0.3.0-rc.5`，Node `>=22.19.0`
- **包名 / 模式 ID**：`@local/dsh-pure` / `dsh-pure`

## 安装 / 更新 / 卸载

### 1. 准备 `dsh` 命令

- **macOS（zsh）**：路径含空格，别名值内需包一层双引号：
  ```sh
  echo "alias dsh='\"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh\"'" >> ~/.zshrc && source ~/.zshrc
  ```
- **Windows**：在 DSH Desktop 应用菜单选择「管理 dsh 命令…」→「安装」，或按官方 CLI 约定配置别名。
- **Linux**：将 `dsh` 加入 `PATH` 或配置对应 shell 别名。

### 2. 安装、更新与卸载

```sh
dsh plugin --profile desktop add github:chenpey/DSH-Pure
dsh plugin --profile desktop exec dsh-pure-update
dsh plugin --profile desktop exec dsh-pure-uninstall --apply
```

安装、更新、卸载后重启 DSH，新会话生效：

- **规则自动同步与回滚**：每次 profile 加载时，`plugin/rules-sync.js` 自动把内置规则合成写入带托管标记的 `$DSH_HOME/AGENTS.md`（更新前自动备份至 `$DSH_HOME/.dsh-pure-backups`），未托管文件与符号链接保持原样。显式运行 `dsh plugin --profile desktop exec dsh-pure-sync --apply`（或 `dsh-pure-update`）时还会将 `~/.agents/skills/` 中旧版遮蔽内置技能（`puredev` / `pureagy` / `easyresearch`）的托管副本备份后移除，使零复制挂载的内置技能生效。预览或回滚请运行 `dsh plugin --profile desktop exec dsh-pure-sync --check|--rollback`：回滚会核验当前文件哈希与目标目录，若用户改动过 `AGENTS.md` 或重建了技能目录会拒绝覆盖以防误删；`--apply` 中途失败会自动撤销已完成动作并以退出码 1 报错；旧格式备份降级校验、告警或回滚标记写回失败会通过 stderr 输出 `warning`。
- **完整卸载**：`dsh-pure-uninstall`（默认 `--check` 仅预览，加 `--apply` 执行）会一并清理包依赖、`dsh.profile.bundles` 条目、profile `cordis.patch.yml` 中的本包配置、`$DSH_HOME/storages/dsh_pure`、备份、模型目录缓存（`$DSH_HOME/cache/dsh-pure`）、托管 `AGENTS.md` 及临时运行目录。

完整架构与接口规格见 [SpecDesign.md](./SpecDesign.md)。

## 核心特性

- **单一模式与角色委派**：在 `dsh-pure` 模式下通过 5 个语义角色工具（`delegate_scout`、`delegate_design`、`delegate_dev`、`delegate_review`、`delegate_research`）、只读配置查询工具 `pure_get_config`、`@deepseek-ai/dsh-tool-subagent-control` 与 `pureagy_wait` / `pureagy_cancel` 组织协作。`delegate_review` 支持 `stage: "design" | "dev" | "standalone"` 三档独立审查模型。
- **状态持久化与强隔离**：基于 DSH `storage` / `storage-domain` 持久化子代理角色白名单与 `pureagy` 运行映射；`agent/created` 按 `subagent/descriptor` 真理表执行 fail-closed 校验并施加角色 `tools.restrict`，归档会话保留角色记录。
- **统一在途分片并发上限**：所有委派角色共享单会话在途并发上限 `workflow.maxActiveShards`（`1..20`，默认 `6`，热更新生效），任务完成即释放槽位；审查轮次遵循 `workflow.defaultDesignRounds` / `defaultReviewRounds` 软约定，失控子代理可由 `interrupt_agent` 或 `pureagy_cancel` 终止。
- **受信任 Host `pureagy` Runner 与规格硬锚定**：Host 侧以只读沙箱、参数白名单、先预留 `starting` 与自动自愈方式运行 `agy_run.py`；`pureagy_wait` 支持 15 秒去重与 6 KiB 载荷压缩；`design` 模式强制输出文件/符号级 `change_manifest`、单次校验边界 `validation_boundary` 与闭合 E2E `test_plan`；`review-prompt.md` 注入与 `dsh_subagent` 共享的单一审查标准（`review-bar.md`）；`delegate_dev` 支持 `specRef` / `writeSet` 提示词软约束注入，`delegate_review` 传入 `specRef` 时两类 runner 均注入冻结规格头部（`pureagy` 终态额外回报 `outOfSpecCount`）。
- **纯 JS 运行期护栏与内置技能**：`plugin/guard.js` 在 Host 进程内执行启发式防呆/防卡死命令检查、`.env`/凭据路径拦截、写回护栏与基于 `guards/redaction-rules.json` 的不可逆 `[REDACTED:<Rule>]` 脱敏，并内置 `rules/`、`guards/codebase-map.mjs` 与零复制挂载的 `skills/{puredev,pureagy,easyresearch}`；脱敏仅对 JS/TS 源码位置上「仅 `[A-Za-z_$]`、不含数字、大小写混合」的标识符/成员链/调用留白，其余一律脱敏（边界见 `SpecDesign.md` §4）。
- **原生配置卡与会话审计**：Plugins 页配置卡（`/dsh-pure` owner-only RPC，热更新生效）按「设计 / 开发 / 独立审查」三场景与辅助角色管理 7 个模型档及工作流参数，模型下拉与官方子智能体授权同源；会话面板提供手动刷新的「上下文审计」（`pure-audit`），汇总 Token 分布、子会话耗时及委派审查状态。

## 本地开发与验证

```sh
npm install           # 安装 esbuild 开发依赖
npm run build:client  # 由 client/index.tsx 编译生成 client/bundle.js
npm run check:client  # 校验 client/bundle.js 与源码同步
npm test              # 运行全部 Node 单元与集成回归测试
npm run test:py       # 运行 skills/pureagy 与 skills/puredev/tests/test_ledger.py 的 pytest 测试
npm run compose-rules # 重新合成 rules/AGENTS.md
npm run sync:review-bar # 把 puredev 审查标准同步进 pureagy 复核资产
npm run sync:check    # 干跑检查 ~/.dsh/AGENTS.md 同步计划
npm run sync          # 应用规则同步（自动备份）
npm run sync:rollback # 回滚最近一次同步备份
npm run smoke         # 隔离 SDK 实机冒烟校验
```

## 开源协议

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），详见 [LICENSE](./LICENSE)。
