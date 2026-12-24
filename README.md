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
dsh plugin --profile desktop remove @local/dsh-pure
```

`dsh-pure-update` 封装 `pnpm update @local/dsh-pure`，并在完成后打印版本变化或 `DSH-Pure 版本未变化：<当前版本>`。安装、更新、卸载后重启 DSH，新会话生效。

## 核心特性

- **唯一可见模式 `dsh-pure`**：移除通用 `subagent` 工具防止绕过，暴露 5 个角色委派工具（`delegate_scout`、`delegate_design`、`delegate_dev`、`delegate_review`、`delegate_research`）、`@deepseek-ai/dsh-tool-subagent-control` 与 `easyagy_wait` / `easyagy_cancel`。
- **状态持久化与强隔离**：基于 DSH `storage` / `storage-domain` 持久化子代理角色/预算/熔断锁存与 `easyagy` 运行映射；`agent/created` 按 `subagent/descriptor` 单一真理表 fail-closed 校验；归档/取消归档不清理角色记录。
- **三层联动硬熔断**：`modelSteps` + `toolCalls` + 连续 3 次同错触发；锁存 `tripped` + 有 handle 走 `dispose()`、无 handle 走 `ctx.subagents.interrupt()`（优先 exact live ancestor，次选 Host trusted `user`）+ 子 Agent `tools/pre-execute` 全拒。
- **受信任 Host `easyagy` Runner**：`--timeout` 格式化为 `${totalTimeoutSec}s`（+30s grace）；启动前预留 `starting` 并在 `wait`/`cancel` 自愈；强校验 `parentSessionId` 归属与受控临时目录；`plugin/guard.js` 拒绝经 `bash` 直接调用 `agy_run.py`；`easyagy_wait` 模型可见结果压在 pruner 的 8192 字符阈值以下（6 KiB 上限、`response` ≤4K 字符、超限回退仅保留标量摘要与 `final_file`）。
- **同仓规则、护栏与零复制 Skills**：内置 `rules/`、`guards/` 与 `skills/{easydev,easyagy,easyresearch}`（经 `bundledSkillDir` 零复制挂载）；`scripts/dsh-pure-sync.mjs` 安全同步 `~/.dsh/AGENTS.md` 并清理旧 `~/.agents/skills/` 遮蔽副本。
- **原生 Session Panel UI 与零上下文开销审计**：`client/index.tsx` 是唯一手写源码，`npm run build:client` 用 esbuild 生成 `client/bundle.js`（DSH `window.__ModuleLoader__` 工厂，由 `npm test` 校验产物同步），注册到 `conversation.session.panel.section`，通过 Commands Remote（`pure-config` / `pure-models` / `pure-audit`，均设 `recordInput: false`、32 KiB 限长、不轮询）与 Host 通信；切换会话时重建 RPC 客户端并重置面板缓存。注意 DSH 仍会把 `command/done` 的 `result.text` 写入会话日志（`recordInput: false` 只保护输入），因此结果已最小化并限长 32 KiB；`pure-audit` 复用 DSH session projection / `ctx.tokenMeter` 与子 Session 聚合（冷子会话受限并发且释放 `SessionObservation` 租约），不返回原文。

## 本地开发与验证

```sh
npm install           # 安装 esbuild 开发依赖（仅构建/测试客户端产物需要）
npm run build:client  # 由 client/*.tsx 单源重新生成 client/bundle.js
npm test              # 运行全部 Node 单元与集成回归测试
npm run test:py       # 运行内置 guards 与 skills 的 pytest 回归测试
npm run compose-rules # 重新合成 rules/AGENTS.md
npm run sync:check    # 干跑检查 ~/.dsh/AGENTS.md 与旧技能清理计划
npm run sync          # 应用安全迁移（自动备份）
npm run sync:rollback # 回滚最近一次迁移备份
npm run probe         # Phase 0 探针：live SDK 配置下自动跑隔离 profile smoke；完整 live-model 探针仍为发布闸门（exit 3）
npm run smoke         # 隔离 SDK 冒烟：JSON-RPC initialize + dsh-pure preset 挂载 + 工具面/命令/描述符 fail-closed 实机校验
```

## 开源协议

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），详见 [LICENSE](./LICENSE)。
