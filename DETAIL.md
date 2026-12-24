# DSH-Pure（`@local/dsh-pure`）

单仓全栈 DeepSeek Harness 扩展包。启用后唯一的可见模式 `dsh-pure` 用 5 个角色委派工具（侦察 / 设计 / 开发 / 审查 / 调研）取代通用 `subagent`，并随包挂载 `puredev`、`pureagy`、`easyresearch` 技能与内置规则、护栏。角色的模型与运行参数在下方配置卡按「设计 / 开发 / 独立审查」三场景调整。

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add github:chenpey/DSH-Pure
dsh plugin --profile desktop exec dsh-pure-update
dsh plugin --profile desktop exec dsh-pure-uninstall --apply
```

卸载用 `dsh-pure-uninstall`（默认 `--check` 只打印计划）：它移除依赖与 `node_modules`、`dsh.profile.bundles` 条目、profile `cordis.patch.yml` 中属于本包的行（含保存的角色配置）、`$DSH_HOME/storages/dsh_pure`、`$DSH_HOME/.dsh-pure-backups`、带托管标记的 `$DSH_HOME/AGENTS.md` 与临时运行产物；`dsh plugin remove` 只移除依赖与 bundle 选择，其余痕迹会留下。

托管的 `$DSH_HOME/AGENTS.md` 由 `plugin/rules-sync.js` 在每次 profile 加载时自动写入/刷新（只写带托管标记的文件；未托管文件、符号链接与目录一律不动，只告警；遮蔽副本清理在 `dsh-pure-update` / `dsh-pure-sync --apply` 里）；`dsh-pure-update` 更新成功后会用新装的 `dsh-pure-sync --apply` 跑一次完整同步（含遮蔽副本清理与旧软链接管）。

安装、更新、卸载后重启 DSH，新会话生效。角色与模型配置见下方配置卡；完整说明见 [README.md](./README.md)。
