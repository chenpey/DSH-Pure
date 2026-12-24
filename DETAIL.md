# DSH-Pure（`@local/dsh-pure`）

单仓全栈 DeepSeek Harness 扩展包。启用后唯一的可见模式 `dsh-pure` 用 5 个角色委派工具（侦察 / 设计 / 开发 / 审查 / 调研）取代通用 `subagent`，并随包挂载 `puredev`、`pureagy`、`easyresearch` 技能与内置规则、护栏。角色的模型与运行参数在下方配置卡按「设计 / 开发 / 独立审查」三场景调整。

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add github:chenpey/DSH-Pure
dsh plugin --profile desktop exec dsh-pure-update
dsh plugin --profile desktop exec dsh-pure-uninstall --apply
```

卸载用 `dsh-pure-uninstall`（默认 `--check` 只打印计划）：它移除依赖与 `node_modules`、`dsh.profile.bundles` 条目、profile `cordis.patch.yml` 中属于本包的行、`$DSH_HOME/storages/dsh_pure`、`$DSH_HOME/.dsh-pure-backups`、带托管标记的 `$DSH_HOME/AGENTS.md` 与临时运行产物；`dsh plugin remove` 只移除依赖与 bundle 选择，其余痕迹会留下。

安装、更新、卸载后重启 DSH，新会话生效。角色与模型配置见下方配置卡；完整说明见 [README.md](./README.md)。
