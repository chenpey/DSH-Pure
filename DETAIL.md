# DSH-Pure（`@local/dsh-pure`）

单仓全栈 DeepSeek Harness 扩展包。启用后唯一的可见模式 `dsh-pure` 用 5 个角色委派工具（侦察 / 设计 / 开发 / 审查 / 调研）取代通用 `subagent`，并随包挂载 `easydev`、`easyagy`、`easyresearch` 技能与内置规则、护栏。角色的模型与运行参数在下方配置卡按「设计 / 开发 / 独立审查」三场景调整。

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add github:chenpey/DSH-Pure
dsh plugin --profile desktop exec dsh-pure-update
dsh plugin --profile desktop remove @local/dsh-pure
```

安装、更新、卸载后重启 DSH，新会话生效。角色与模型配置见下方配置卡；完整说明见 [README.md](./README.md)。
