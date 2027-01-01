# EasyDev

面向 DeepSeek Harness 的一站式 AI 工程开发套件——将探索、设计、编码、审查与调研交给专职角色协作，配合多模型分时省钱路由与全链路安全护栏，让复杂开发更稳、更快、更省。

## 核心亮点

- **专事专办，审改分离**：内置侦察、设计、开发、审查、调研 5 个隔离角色，各自仅获最小必要权限。小改动直接高效完成；跨模块或高风险改动自动走独立设计与审查，避免「自己写自己夸」。
- **多模型混搭，分时省钱**：不同角色可按需搭配最合适的模型（同时支持 DSH 供应商与 Antigravity `agy`），并可配置按北京时间的分时路由与自动故障切换——低谷走便宜通道、限流自动切备选。
- **全链路安全护栏**：内置纯 JS 运行期防护，自动拦截危险命令与 `.env`/凭据路径，工具输出实时脱敏并阻止占位符误写回代码，零外部依赖、无冷启动延迟。
- **开箱即用，透明可控**：自动同步全局工程规范（`AGENTS.md`），内置 `easydev` 全栈开发编排与 `easyresearch` 多路并行深度调研技能；对话输入框上方随时查看任务进度，侧边栏跟踪 `agy` 运行状态。

## 快速上手

直接在下方配置卡调整**工作流并发上限**、**模型路由规则**、**各角色模型**与**按模型自动压缩阈值**，保存后对后续派发生效（压缩阈值随新会话生效）。

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add github:chenpey/easydev
dsh plugin --profile desktop exec easydev-update
dsh plugin --profile desktop exec easydev-uninstall --apply
```

- 每次启动会自动同步托管版 `$DSH_HOME/AGENTS.md`（不覆盖用户自定义文件）；更新时同步清理遮蔽内置技能的旧副本，全程自动备份、支持回滚。
- 也可以在插件页 EasyDev 配置卡顶部的更新横幅点击「直接更新」一键更新并同步规则（等同于终端运行 `dsh plugin --profile desktop exec easydev-update`）；更新后横幅切换为「已安装版本 X，重启 DSH 生效」（只要磁盘已装版本比运行版本新就一直显示，刷新页面后由后端比较重新推导），点更新但版本未变化时同一横幅位置显示「插件已是最新版本，无需重复更新。」。
- 卸载默认 `--check` 预览、`--apply` 执行，一次性清理配置、缓存、状态与托管规则。

安装、更新或卸载后必须重启 DSH，新版本才会生效。更多用法与省钱路由模板见 [README.md](./README.md)，完整技术规格见 [SpecDesign.md](./SpecDesign.md)。

## 搭配推荐

- **EasyDSH**（[`chenpey/easysuite/easydsh`](https://github.com/chenpey/easysuite/tree/main/easydsh)，包名 `easydsh`）：把本机 DSH Web UI 经 Cloudflare Tunnel + Access 发布到固定 HTTPS 域名，手机、平板或另一台电脑的浏览器即可远程进入自己的 DSH，无需开放入站端口。与 EasyDev 同为独立 DSH 插件、互不依赖，可并存安装：

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
```

