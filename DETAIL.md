# DSH-Pure（`@local/dsh-pure`）

全栈单模式 DeepSeek Harness 扩展包。唯一可见模式 `dsh-pure` 提供 5 角色委派工具（侦察 / 设计 / 开发 / 审查 / 调研）、只读配置查询 `pure_get_config`、内置规则与纯 JS 护栏，并零复制挂载 `puredev`、`easyresearch` 技能（`agy` 运行改由 `agy acp` 适配器承载）。角色模型与工作流参数可在下方配置卡按「设计 / 开发 / 独立审查」三场景实时热更新。

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add github:chenpey/DSH-Pure
dsh plugin --profile desktop exec dsh-pure-update
dsh plugin --profile desktop exec dsh-pure-uninstall --apply
```

- **自动同步与回滚**：profile 加载时自动同步托管 `$DSH_HOME/AGENTS.md`（未托管文件保持原样），`dsh-pure-update` / `dsh-pure-sync --apply` 同步移除 `~/.agents/skills/` 中的旧版遮蔽托管副本；中途失败自动撤销，回滚保护用户改动（详见 `README.md`）。
- **完整卸载**：`dsh-pure-uninstall`（默认 `--check` 预览，`--apply` 执行）一并清理依赖、profile 配置、存储、备份、托管 `AGENTS.md` 与临时运行目录。

安装、更新、卸载后重启 DSH，新会话生效。完整说明见 [README.md](./README.md) 与 [SpecDesign.md](./SpecDesign.md)。
