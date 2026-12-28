# EasyDev

当前版本：`0.34.0`（DSH 插件包 `@local/easydev`；内置技能随包发布，不单独维护版本号）

面向 DeepSeek Harness 的一站式 AI 工程开发套件——把**多角色分工协作**、**多模型分时省钱路由**、**运行期安全护栏**与**开箱即用的工程技能**融为一体，让日常开发更省心，复杂项目更可控。

> 环境要求：DeepSeek Harness `>=0.3.0-rc.5`、Node.js `>=22.19.0`。包名 `@local/easydev`，模式 ID `easydev`。

## 快速安装 / 更新 / 卸载

先确保终端可用 `dsh` 命令（macOS 路径含空格需包一层双引号；Windows 用菜单「管理 dsh 命令…→安装」；Linux 加入 `PATH`）：

```sh
# macOS 示例：配置 dsh 别名
echo "alias dsh='\"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh\"'" >> ~/.zshrc && source ~/.zshrc

# 安装 EasyDev
dsh plugin --profile desktop add github:chenpey/easydev

# 更新 EasyDev（同步更新内置规则）
dsh plugin --profile desktop exec easydev-update

# 完整卸载（默认 --check 预览，加 --apply 执行）
dsh plugin --profile desktop exec easydev-uninstall --apply
```

安装、更新或卸载后重启 DSH，在新会话生效。

- **更新提醒**：插件页 EasyDev 配置卡打开时会在后台检查 GitHub 上 `package.json` 的版本，有新版本时在配置页顶部显示横幅提示（只提醒、不自动更新，更新仍用 `easydev-update`）。
- **规则安全同步**：每次加载会自动更新带托管标记的 `$DSH_HOME/AGENTS.md`（写前自动备份到 `$DSH_HOME/.easydev-backups`），绝不覆盖你的自定义文件。如需手动同步或清理 `~/.agents/skills/` 中遮蔽内置技能的同名副本，可运行 `dsh plugin --profile desktop exec easydev-sync --apply`（支持 `--check` 预览与 `--rollback` 回滚）。
- **干净卸载**：`easydev-uninstall --apply` 会一并清理插件配置、运行状态、模型缓存、备份与托管规则。

## 为什么用 EasyDev

单个 AI 代理「既当架构师又当开发和审查」时，容易在复杂任务里丢失焦点、盲目自夸，也很难兼顾速度、质量与成本。EasyDev 通过一套清晰机制解决这些问题：

- **分工明确，质量更稳**：把工作拆给 5 个权限隔离的专业角色——小改动由主代理直接快速完成，跨模块或高风险任务自动进入独立设计与独立审查流程，减少回归与漏改。
- **强弱混搭，自动省钱**：设计、开发、审查可分别指定最合适的模型（支持 DSH 各供应商与 Antigravity `agy`），还可按北京时间自动切换低谷优惠通道，遇到限流或报错自动顺次切换备选模型。
- **安全兜底，防呆防泄密**：纯 JS 运行期护栏毫秒级拦截危险命令与 `.env`/凭据文件，工具输出实时脱敏，并阻止脱敏占位符误写回代码库。
- **即装即用，全程透明**：内置工程规范（自动同步 `AGENTS.md`）与深度调研能力；所有配置可在 DSH 插件页实时热更新，会话侧边栏随时查看上下文开销审计与 `agy` 运行进度。

## 核心功能

### 1. 五角色隔离协作

| 角色 | 工具 | 职责与边界 |
| --- | --- | --- |
| 侦察 | `delegate_scout` | 只读探索代码库与依赖关系，不改文件 |
| 设计 | `delegate_design` | 只读产出架构方案与冻结规格（支持 DSH / `agy`） |
| 开发 | `delegate_dev` | 编码与测试，可按 `writeSet` 划定可写范围 |
| 审查 | `delegate_review` | 只读审查，按工作流阶段路由至 `design` / `dev` / `standalone` 三档 |
| 调研 | `delegate_research` | 唯一开放联网检索的角色，统一走脱敏与审计路径 |

- **并发加速与防失控**：所有委派角色共享单会话并发上限（默认 6 路，可在设置卡调整 1–20），完成即释放，失控任务可随时中断。
- **原生集成 Antigravity (`agy`)**：按需通过 `agy acp` 协议驱动，权限由宿主策略严格裁决（只读角色禁写、开发角色限工作区与写集），支持通过统一控制面（`wait_agent` / `send_message` / `interrupt_agent` / `list_agents`）多轮追问与超长输出自动落盘。

### 2. 多模型分时路由与自动容灾

在插件设置页将任意角色的供应商设为 `auto` 并指向自定义路由名，每次委派都会按**当前北京时间（UTC+8）**自动选出最合适的可用通道：

- **按顺序优先 + 熔断容灾**：匹配当前星期与时间段的第一条规则为首选，其余可用条目自动作为备选；遇到 429 限流、配额不足、5xx 或超时自动切到下一条（单次派发默认最多尝试 4 个候选，即 1 次首选 + 3 次故障转移）。内置进程内熔断器：鉴权失败（`MODEL_NOT_AUTHORIZED`）冷却 30 分钟、限流冷却 60 秒（支持解析 `Retry-After`，夹逼至 1–300 秒）、瞬时故障连续 2 次冷却 30 秒，到期自动半开探测；若所有候选均在冷却则自动 fail-open 放行，若被外部策略全部否决则返回 `ROUTING_ALL_CANDIDATES_VETOED`。
- **一键带入优惠时段**：设置页添加条目时自动识别常见供应商的低谷时段，几秒配好省钱策略。
- **派发即锁定**：正在运行的子代理全程沿用派发时的模型，跨时段切换不会中途打断；并行 `delegate_dev` 若 `writeSet` 路径重叠（含续聊），会直接返回 `WRITESET_CONFLICT` 防止写冲突。

### 3. 运行期安全护栏、误报豁免与审计日志

- **防卡死与防误删**：拦截挂起命令与高危破坏性操作。
- **凭据与密钥防泄露**：禁止直接读写 `.env`、`.git/hooks`、`.git/config`、常见凭据目录及用户主目录下的 `~/.claude` / `~/.codex` / `~/.gemini`，对工具输出中的密钥自动脱敏为 `[REDACTED:<Rule>]`。
- **防写回污染（不可豁免）**：硬拦截把脱敏标记或网关占位符误写入源码文件的行为。
- **误报豁免（opt-in）**：
  - **行内标记**：在测试夹具等单行添加 `easydev-guard:allow`，仅豁免该行的写入固定前缀凭据扫描（`findFixedSecret`）与读取上下文密钥规则（`contextualSecret`，不对 `env-secret-assignment` 或固定前缀读取脱敏生效）。
  - **用户级忽略文件**：手工创建 `$DSH_HOME/easydev-guard-ignore`（可通过环境变量 `EASYDEV_GUARD_IGNORE_PATH` 覆盖），每行一条相对路径 glob（如 `fixtures/**`，支持 `#` 注释）。忽略文件放在仓库外部且禁止代理写入，防止仓库自授权绕过。
  - **硬不变量永不豁免**：`[REDACTED:<Rule>]` 写回拦截、网关占位符写回拦截、敏感路径拦截与固定前缀读取脱敏均不受上述豁免影响；每次豁免都会记入审计日志（`action: "waive"`）。
- **JSONL 决策审计日志**：默认写入 `$DSH_HOME/cache/easydev/audit-events.jsonl`（可通过 `EASYDEV_AUDIT_LOG_PATH` 覆盖），单文件满 2 MiB 自动轮转保留最近 3 代（`.1`–`.3`）。记录 `guard`（`deny` / `withhold` / `redact` / `waive`）与 `routing`（候选尝试、切换次数与耗时）事件，绝不落盘原始提示词、文件内容或密钥原文。

### 4. 内置规范、技能与可视化面板

- **全局工程规范**：自动同步托管版 `$DSH_HOME/AGENTS.md`，统一编码质量与测试纪律。
- **内置技能（零复制挂载）**：
  - `easydev`：按任务风险自动分流（`quick` / `normal` / `full`），协调设计、并发开发与独立审查。
  - `easyresearch`：面向复杂主题的多路并行联网深度调研，输出带一手引用的结构化报告。
- **插件页配置卡 & 会话审计**：在 **DSH 插件页 → EasyDev 详情** 实时热更新工作流预算、模型路由与 7 个角色档位；会话侧边栏提供上下文审计与 `agy` 任务监控卡片。

## 怎么用

### 1. 切换到 EasyDev 模式

安装并重启 DSH 后，新建会话时在模式选择器中选中 **EasyDev** 即可启用。

### 2. 配置角色模型（首次使用建议）

打开 **DSH 插件页 → EasyDev 详情 → 模型与运行配置**，所有改动保存后立即热更新，无需重启：

- **默认开箱可用**：`design` / `designReview` / `review` / `standaloneReview` 默认走 `agy`，`dev` / `scout` / `research` 默认继承父会话（`inherit`）。
- **按需搭配模型**：可为每个角色选择 `inherit`（跟随主会话）、`auto`（按模型路由）、`agy`（Antigravity）或任意已在 DSH 授权的供应商模型。
  - 若使用 **`agy`**：请先在终端完成 `agy` 登录（如 `agy acp --login`），点击设置页「刷新模型列表」即可拉取可用模型目录。
  - 若为 DSH 子代理指定**独立供应商模型**：请先在 DSH 自身的子智能体设置里开启并勾选对应模型的授权。

### 3. 日常使用场景

直接用自然语言提需求即可，EasyDev 会按任务风险自动分流：

- **局部小改动（`quick`）**：单文件/低风险且无第二视角信号（含纯样式微调）由主代理直接完成，不额外起子代理，省时省 Token。
- **常规开发 / 复杂重构（`normal` / `full`）**：跨模块、共享契约、高风险或缺少自动回归覆盖的 UI 交互/视口反馈变更，会自动触发独立审查（`stage: "dev"`；复杂任务走「设计 → 并发开发 → 开发审查」完整闭环）。
- **单独审查已有代码或 PR（`standaloneReview`）**：新开会话直接要求审查当前 diff、PR 或存量代码时，会路由到「独立审查」档位（省略 `stage` 或传 `stage: "standalone"`），与本会话开发终审的模型分开配置。
- **深度联网调研（`easyresearch`）**：需要做技术选型、对比方案或查最新一手文档时，直接说「帮我深入调研一下 …」，会通过只读联网角色并行检索并输出带引用的报告。

### 4. 查看进度与成本审计

在会话右侧边栏随时查看两个内置面板：

- **EasyDev 审计**：点击刷新查看主会话与各角色的上下文占用、Token 消耗、**缓存命中率**及委派明细；若存在开发/设计委派但尚未完成审查，会显示黄色提醒。
- **Agy 智能体**：有 `agy` 任务在途时每 5 秒自动刷新状态、生效模型、轮次与拒绝计数，支持在侧边栏一键取消。

## 模型路由配置示例

在插件设置页可直接用简洁的规则文本配置路由（每行一条，空行与 `#` 忽略；`1–7` 代表周一到周日，至少保留一行 `* *` 兜底放在末尾）：

```text
<星期> <时间段> <provider>/<模型> [推理深度] [超时秒(仅agy)]
1-5 09:00-12:00 magpie/opencode-go/deepseek-v4.1-flash-eco-1214 high
* * agy/gemini-helium-high 900
```

### 省钱推荐：全天候自动走最便宜通道

工作日 `09:00–12:00`、`14:00–18:00` 是 DeepSeek 系高峰时段，优先走全天固定价网关；其余时段（含周末全天）切到低谷价供应商；末尾放官方账号 `* *` 兜底容灾：

```text
1-5 09:00-12:00,14:00-18:00 magpie/opendesign/deepseek-v4.1-flash-1214
1-5 12:00-14:00,18:00-09:00 magpie/opencode-go/deepseek-v4.1-flash
6-7 * magpie/opencode-go/deepseek-v4.1-flash
* * deepseek-account/deepseek-flash
```

> 换用其他供应商时沿用同样结构：固定价占工作日高峰、低谷优惠占其余时段与周末、兜底通道以 `* *` 放最后。实际费率以各供应商当期公告为准。

### 内置低谷优惠预置表（北京时间）

设置卡点击「+ 添加条目」时会自动带入以下预置时段（可随时手动修改）：

| 供应商 | 低谷时段 |
| --- | --- |
| DeepSeek 官方 API、OpenCode（DeepSeek 系）、阶跃 StepFun、腾讯云 TokenHub | 工作日 09:00–12:00、14:00–18:00 之外 + 周末全天 |
| 智谱 GLM Coding Plan | 工作日 14:00–18:00 之外 + 周末全天 |
| 硅基流动（国内站） | 02:00–08:00 |
| MiniMax（M / Token Plan） | 23:00–09:00 |
| 百度千帆 Token Plan、阿里云百炼 | 22:00–08:00 |
| 讯飞星辰 | 工作日 22:00–08:00 + 周末全天 |
| Ollama Cloud | 工作日 20:00–次日 02:00 之外 + 周末全天 |

无分时优惠的供应商（如 OpenDesign、OpenCode 非 DeepSeek 模型、Ollama 本地、OpenRouter）默认生成 `* *`。

## 本地开发与验证

完整架构设计与接口契约见 [SpecDesign.md](./SpecDesign.md)。

```sh
npm install && npm run build:client   # 构建 client/bundle.js；npm run check:client 校验同步
npm test && npm run test:py           # 运行 Node 与 Python 回归测试
npm --prefix tests/browser install    # 安装浏览器回归测试依赖（首次）
npm run test:browser                  # 浏览器回归测试（驱动本机 Google Chrome）；debug:browser 有头调试
npm run compose-rules                 # 从 rules/base.md + profile 重新合成 rules/AGENTS.md
npm run sync:check                    # 规则同步预览（sync / sync:rollback 应用或回滚）
npm run smoke                         # 隔离 SDK 实机冒烟测试
```

## 推荐搭配

### 1. Magpie（统一管理多供应商与订阅池）

- **Magpie**（[`yetone/magpie`](https://github.com/yetone/magpie)）：本地多供应商网关与模型管理工具，把你已付费的订阅（Claude、ChatGPT、Copilot、Gemini、GLM Coding Plan、Kimi Code 等）和各家 API Key 汇聚到同一个本地池里，原生支持 **DeepSeek Harness**，并可选开启本地隐私脱敏（与 EasyDev 的防写回护栏互补）。
- **最小可用方案（3 步接入 DSH + EasyDev）**：
  1. **安装 Magpie**：从 [usemagpie.ai](https://usemagpie.ai) 下载客户端，或在终端运行一键安装：
     ```sh
     curl -fsSL https://usemagpie.ai/install.sh | sh
     ```
  2. **添加供应商**：打开 Magpie → **Providers → Add provider**，选择预设供应商并粘贴 API Key（或登录已有订阅）；也可在终端直接添加，例如：
     ```sh
     magpie provider add deepseek sk-...
     ```
  3. **为 DeepSeek Harness 配置模型**：切到 **Agents** 页，找到 **DeepSeek Harness**，在模型列表中选择已添加供应商的模型（如 `deepseek/deepseek-v4-pro`），新建会话即生效。接入后，DSH 中会出现 `magpie` 供应商及其模型，直接在 EasyDev 设置页的角色或 `auto` 分时路由里选用即可（如 `magpie/opencode-go/deepseek-v4.1-flash`）。

### 2. EasyDSH（远程访问 DSH）

- **EasyDSH**（`chenpey/easysuite` 仓库内的 [`easydsh`](https://github.com/chenpey/easysuite/tree/main/easydsh) 目录，包名 `easydsh`）：把本机 DSH Web UI 经 Cloudflare Tunnel + Access 发布到一个固定 HTTPS 域名，手机、平板或另一台电脑的浏览器登录后即可直接进入自己的 DSH，**无需开放入站端口**，共享隧道随 DSH Desktop 启动自动同步端口。搭配 EasyDev 使用时，离开电脑也能接着当前会话，查看侧边栏的上下文审计与 `agy` 任务进度。
- 两者同为独立 DSH 插件、**互不依赖**（EasyDSH 自身文档未提及 EasyDev，可分别安装、更新与卸载），许可同为 MIT + No Capture License (MITNC-1.1)，环境要求相近（DSH `>=0.3.0-rc.4`、Node.js `>=22.19.0`）。EasyDSH 需自备 Cloudflare API Token 与本机 `cloudflared`，凭据保存在 DSH Credentials。

```sh
# 安装 EasyDSH（与 EasyDev 并存；请用完整仓库路径，避免与同名项目混淆）
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"

# 更新 / 卸载（卸载默认 --check 预览，加 --apply 才执行）
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

> 本节是 EasyDev 侧的搭配推荐；EasyDSH 的 Cloudflare 主机名、Access 策略等配置步骤见其 [README](https://github.com/chenpey/easysuite/blob/main/easydsh/README.md)。

## 开源协议

本项目采用 **MIT + No Capture License (MITNC-1.1)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），Source-Available（非 OSI 开源），详见 [LICENSE](./LICENSE)。
