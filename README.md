# DSH-Pure (`@local/dsh-pure`)

面向 DeepSeek Harness 的全栈单模式扩展包，提供 5 角色委派隔离（DSH 原生子代理与 `agy acp` ACP 适配器）、纯 JS 运行期护栏、内置规则与技能，以及 Plugins 页配置卡与会话审计面板。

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

- **规则自动同步与回滚**：每次 profile 加载时，`plugin/rules-sync.js` 自动把内置规则合成写入带托管标记的 `$DSH_HOME/AGENTS.md`（更新前自动备份至 `$DSH_HOME/.dsh-pure-backups`），未托管文件与符号链接保持原样。显式运行 `dsh plugin --profile desktop exec dsh-pure-sync --apply`（或 `dsh-pure-update`）时还会按 `SHADOWED_SKILLS` 将 `~/.agents/skills/` 中遮蔽技能（`puredev` / `pureagy` / `easyresearch`）的托管副本备份后移除；其中 `pureagy` 仅作为已删除旧技能的**遗留遮蔽清理项**保留在该列表中，包内不再内置 `pureagy` 技能。预览或回滚请运行 `dsh plugin --profile desktop exec dsh-pure-sync --check|--rollback`：回滚会核验当前文件哈希与目标目录，若用户改动过 `AGENTS.md` 或重建了技能目录会拒绝覆盖以防误删；`--apply` 中途失败会自动撤销已完成动作并以退出码 1 报错；旧格式备份降级校验、告警或回滚标记写回失败会通过 stderr 输出 `warning`。
- **完整卸载**：`dsh-pure-uninstall`（默认 `--check` 仅预览，加 `--apply` 执行）会一并清理包依赖、`dsh.profile.bundles` 条目、profile `cordis.patch.yml` 中的本包配置、`$DSH_HOME/storages/dsh_pure`、备份、模型目录缓存（`$DSH_HOME/cache/dsh-pure`）、托管 `AGENTS.md` 及临时运行目录。

完整架构与接口规格见 [SpecDesign.md](./SpecDesign.md)。

## 核心特性

- **单一模式与角色委派**：在 `dsh-pure` 模式下通过 5 个语义角色工具（`delegate_scout`、`delegate_design`、`delegate_dev`、`delegate_review`、`delegate_research`）、只读配置查询工具 `pure_get_config`、`@deepseek-ai/dsh-tool-subagent-control` 与 `agy_wait` / `agy_cancel` / `agy_continue` 组织协作。角色按 `provider` 路由到 DSH 原生子代理或 `agy acp` 适配器；`delegate_review` 支持 `stage: "design" | "dev" | "standalone"` 三档独立审查配置。
- **状态持久化与强隔离**：基于 DSH `storage` / `storage-domain` 持久化子代理角色白名单与 `agy` 运行摘要记录（启动时把遗留非终态 `agy` 记录标记为 `failed`）；DSH 子代理经 `agent/created` 按 `subagent/descriptor` 真理表执行 fail-closed 校验并施加角色 `tools.restrict`，归档会话保留角色记录。
- **统一在途分片并发上限**：所有委派角色共享单会话在途并发上限 `workflow.maxActiveShards`（`1..20`，默认 `6`，热更新生效），任务终态结算即释放槽位；审查轮次遵循 `workflow.defaultDesignRounds` / `defaultReviewRounds` 软约定，失控 DSH 子代理可由 `interrupt_agent` 终止，`agy` 委派由 `agy_cancel` 终止。
- **`agy acp` 适配器与规格硬锚定**：Host 通过 ACP v1（stdio JSON-RPC）按需启动 `agy acp --sandbox --process-per-session`，以**内存运行句柄**跟踪在途与终态结果，并在 `session/new` 后钉死 `mode` 为 `default`；权限统一由 `session/request_permission` 策略裁决（只读角色拒绝写操作、`execute` 仅放行可证明只读命令；开发角色编辑限 `cwd` 与 `writeSet`；两者的命令都经 `commandCheck` 审核）。若首轮因**只读 shell 白名单摩擦**被拒导致空输出且未超时，Host 自动在同一 ACP 会话发起最多 1 次纠偏续轮（`BypassSandbox`、越界路径、写操作及 `commandCheck` 高危拒绝绝不自动重试）；终态载荷带 `lastDenied`（脱敏后的被拒目标与原因）与 `autoRecovered`，并随 `effectModel` / `effectThoughtLevel` / `toolCallCount` / `deniedPermissionCount` 持久化供侧边栏历史回显。`agy_wait` 支持 `parentSessionId` 归属校验、同 `(runId, timeoutSec)` **15 秒去重**与 **16 KiB** 终态载荷预算（两级降级：先丢重复的 `text` 保留 `structured`，仍超预算再把完整输出按需落盘到临时目录并返回 `overflowPath` / `overflowBytes`，标 `truncated: true`）；`agy_cancel` 幂等取消；`agy_continue(runId, prompt)` 对已终态的 `agy` 运行在同一 ACP 会话里追问下一轮（按 agy 通告的能力走 `session/resume`，否则 `session/load`；每轮新 `runId`，继承源运行的 `role` / `mode` / `cwd` / 权限范围并重新钉死 `mode=default`、重下发配置模型，只回传本轮输出文本）。提示词模板位于 `plugin/lib/prompts/`，`review-prompt.md` 在运行时经 `{{REVIEW_BAR}}` 注入单一审查标准（`skills/puredev/references/review-bar.md`）。`design` 提示词要求输出 `change_manifest`、单一校验边界 `validation_boundary`、显式 `non_goals` 与闭合 E2E `test_plan`；`delegate_dev` 传入 `specRef` / `writeSet` 时注入冻结规格与写集头部，且 `writeSet` 在 DSH 路径硬拦截 `write`/`edit`、在 `agy` 路径硬拦截 `edit`/`delete`/`move`（`bash` 写入仍为提示词软约束），`delegate_review` 传入 `specRef` 时注入冻结规格头部，`agy` 审查终态在存在 `specScope: "out-of-spec"` 发现时额外回报 `outOfSpecCount`（模型档位漂移通过 `effectModel` / `effectThoughtLevel` 与 `warnings` 暴露）。
- **纯 JS 运行期护栏与内置技能**：`plugin/guard.js` 在 Host 进程内执行启发式防呆/防卡死命令检查、`.env`/凭据路径拦截、写回护栏与基于 `guards/redaction-rules.json` 的不可逆 `[REDACTED:<Rule>]` 脱敏，并内置 `rules/`、`guards/codebase-map.mjs` 与零复制挂载的 `skills/{puredev,easyresearch}`；脱敏仅对 JS/TS 源码位置上「仅 `[A-Za-z_$]`、不含数字、大小写混合」的标识符/成员链/调用留白，其余一律脱敏（边界见 `SpecDesign.md` §4）。
- **原生配置卡与会话审计**：Plugins 页配置卡（`/dsh-pure` owner-only RPC，热更新生效）自上而下按「工作流软预算与并发上限 → 模型路由 → 设计 / 开发 / 独立审查三场景与辅助角色的 7 个模型档」排列，模型下拉与官方子智能体授权同源，瞬态保存结果以提示条展示并在约 5 秒（成功）/ 10 秒（非持续告警）后自动淡出（`client/notice-timing.ts`），而需要后续处理或描述持续状态的告警（Host 未提供 `configEditor`、保存期间有未保存修改、`agy` 不可用、模型目录加载失败、子智能体授权关闭等）保持常驻直到条件解除或重新保存；会话面板提供手动刷新的「上下文审计」（`pure-audit`），汇总 Token 分布、子会话耗时及委派审查状态，以及「Agy 智能体」卡片（经同一 `/dsh-pure` 通道的 `agy/list` / `agy/cancel`，列出在途与历史 `agy` 运行；仅在存在在途运行时每 4 秒轻轮询，全部终态自动停止）。

## 模型路由（可选）

`roles.<role>.provider: auto` + `model: <路由名>` 让角色在**每次委派调用时**解析到真实供应商，`models` 描述「路由 → 有序条目（provider/model + 该条目自己的可用时间）」。省略 `models` 且没有 `provider: auto` 角色时行为与旧版一致。

```yaml
models:
  deepseek-v4.1-flash:                 # 路由名（键）；角色 provider: auto + model 引用它
    entries:                           # 必需、非空、有序 = 优先级 + failover 链
      - provider: magpie               # 真实 provider id（不得 auto/inherit）
        model: opencode-go/deepseek-v4.1-flash-eco-1214
        reasoningEffort: high          # 可选；省略 = 跟随角色配置；非 agy 取 EFFORTS；agy 只能 inherit
        days: [1, 2, 3, 4, 5]          # 可选；ISO 周序号 1..7（1=周一）；省略 = 任意天
        windows:                       # 可选；省略 = 全天；允许跨午夜（如 ["22:00", "02:00"]）
          - ["09:00", "12:00"]
      - provider: agy                  # 始终可用条目：既不写 days 也不写 windows，必须排在最后
        model: gemini-helium-high
        totalTimeoutSec: 1200          # 仅 agy；整数 30..7200（缺省 1200）
roles:
  dev: { provider: auto, model: deepseek-v4.1-flash, reasoningEffort: high }
```

- **时间固定北京时间（`Asia/Shanghai`，UTC+8）**：路由配置没有 `timeZone` 字段，`days`/`windows` 一律按北京时间解释且不可更改；旧配置里残留的 `timeZone` 在读取路径被丢弃，写路径按未知字段拒绝。
- **顺序即优先级**：一次调用先取「当前时间可用的条目」（时间窗 = 星期与时间段同时命中才可用，都不写 = 始终可用；时间段支持跨午夜），第一条即可用首选，其余是同一调用内的 failover 备选。**没有黏性哈希轮转**：旧版按 `sha1(sessionId|role|logicalModel)` 轮转候选的做法已删除，同一时刻总是从同一条可用条目开始。同一调用里解析结果完全相同的条目（provider / model / 推理深度 / 超时都一致，例如重复写了一行）只保留一条候选，不会对同一目标重复重试。
- **推理深度继承**：条目省略 `reasoningEffort` 时按角色自己的 `reasoningEffort` 派发（角色缺省 `high`）；写了就以条目为准。`agy` 条目固定 `inherit`（模型 slug 自带档位）。
- **本次调用内 failover**：额度/不可用类失败（429、`quota`、rate limit、`insufficient`、`unavailable`、`overloaded`、5xx、网络超时、`MODEL_NOT_AUTHORIZED`、`AGY_START_FAILED`）顺次尝试下一个**可用**条目；`INVALID_*` / `STORAGE_ERROR` / `CONCURRENCY_LIMIT_REACHED` 等立即返回。可用条目全部失败即失败（`ROUTING_ALL_CANDIDATES_FAILED`），不跨路由。
- **`agy` 边界**：只有启动期失败（`AGY_START_FAILED`）可切换；成功封套之后的运行期失败异步结算，不切换。
- **校验与恢复**：路由名（`SAFE_MODEL_RE`，不能取 `inherit`）、`entries`（非空）、条目字段（`provider` 过 `PROVIDER_ID_RE` 且不得 `auto`/`inherit`、禁用 `model: inherit`、非 agy 的 `model` 需过 `SAFE_MODEL_RE`、`reasoningEffort` 可省略（省略 = 跟随角色）/ 非 agy 取 `EFFORTS` / agy 只能 `inherit`、`totalTimeoutSec` 仅 agy 且为 30..7200 的整数、`days` 非空 1..7、`windows` 为 `HH:MM` 且起止不同）以及「**至少一条始终可用条目（既不写 `days` 也不写 `windows`），且所有始终可用条目必须排在所有带时间条件的条目之后**」（否则被遮蔽的带时间条目永远无法成为首选）都在保存时严格校验；写路径同时拒绝旧字段 `routes` 与已退役的 `timeZone`。手改坏值的持久化配置在加载期按 `models` → `roles` 两阶段恢复并聚合告警，不阻断插件启动。
- **旧配置自动迁移（仅读取路径）**：加载与热重载先把旧的 `models.<k>.routes[].candidates[]` 迁移为 `entries[]`——每个候选继承所属 route 的 `days`/`windows`，route `name` 与其它 route 字段被丢弃，已退役的 `timeZone` 一并丢弃（其时间窗从此按北京时间解释）；迁移幂等，再次加载不会二次改写。语义随之变化：旧 route 的多候选 `[A, B]` 从「会话哈希轮转」变为「固定优先级 A → B」；旧兜底 route 的候选成为「始终可用」的最低优先级条目，failover 范围因此扩到始终可用条目。写路径不接受 `routes`，也不做新旧字段并存兼容层。
- **回滚口径**：**未保存前**磁盘上仍是旧 schema，把代码退回 v0.19.1 可直接读取；**一旦在设置卡保存过一次**，`updateWithMeta` 会把归一化后的新 schema 写回 profile 的 `cordis.patch.yml`，此后旧版代码加载会按旧恢复逻辑丢弃 `models.<k>`（`routes must be an array`）并让 `auto` 角色整体回退默认值并告警 —— 回退代码时须手工把 `entries` 还原为 `routes[].candidates[]`（同一 `days`/`windows` 的连续条目合并为一个 route 的 `candidates`，最后一条始终可用条目作为兜底 route）。
- **设置卡（规则文本）**：每个路由一张卡 = 卡头同一行的「路由名」输入框（改名即改 `models` 的键，不给路由编号）+ 一个规则文本框（草稿由设置页持有并纳入未保存/保存门控）+「添加条目」行（下拉选自当前模型目录，选中 `provider/model` 后按 `client/provider-discounts.ts` 的预置表自动带入该供应商的低谷时段并写入规则文本，可继续手工修改；未收录或无分时优惠的供应商按始终可用 `* *` 添加；两个下拉的选项都带规则文本真正要写的 id，供应商显示为「显示名（provider id）」、模型显示为「显示名 · provider/model」，避免同名或同名不同网关的模型分不清，已在规则文本中的模型标注「（已在规则文本中）」，选中后该行还会预览「点「+ 添加条目」将写入：…」，且只列尚未写进规则文本的行，与点击后实际补写的行一致）。点「+ 添加条目」会**立即**把当前选择写进上面的规则文本（随后仍可手工修改）。没点按钮但已经在卡里选好 `provider/model` 时，该选择也属于表单当前状态：**保存时会被折进规则文本并一起落盘**（草稿本身有解析错误时仍按错误拦住保存），因此「选了模型 + 保存」不会把旧规则原样存下去；只有用户真的动过下拉才算暂存选择；两个下拉默认停在占位项（「选择供应商」/「选择模型」，未选供应商时模型下拉禁用），不预选目录里的任何一项，因此没有「看起来已选中却不算选择」的默认值。同理「+ 添加路由」新建的路由初始 `entries: []`、规则文本框为空，不会预填目录里的第一条 `provider/model`（本地校验提示「路由「…」还没有条目：至少写一条始终可用条目」，添加条目或手写规则后才能保存）。该行会标明当前选择是「还没写入规则文本」（用户刚改过下拉的暂存选择：直接保存也会写入）还是「已在规则文本中」（按钮禁用，不静默空转）；暂存选择本身也计为未保存更改，并让「保存更改」可点。选择一旦落进规则文本就被消费（`pickStaged` 清零）：之后再手工删掉那一行，下一次保存不会把它写回来；本地校验拦住保存时不写任何东西，暂存选择原样留着下次再提交；点「重新加载」会连卡片下拉选择一并重置。路由卡用稳定内部 id 作 React key，改名不会卸载重挂卡片，故选中的 `provider/model` 与输入焦点都不会被重置；写规则草稿前会先提交待定的路由名修改（`commitName`），所以「点按钮触发了路由名输入框失焦」这种同一次点击里的改名不会把草稿写到改名前的旧路由名上而被丢弃。每行一条条目：

  ```text
  <星期> <时间段> <provider>/<模型> [推理深度] [超时秒]
  1-5 09:00-12:00 magpie/opencode-go/deepseek-v4.1-flash-eco-1214 high
  1-5 18:00-09:00 magpie/opencode-go/deepseek-v4.1-flash-eco-1214
  * * agy/gemini-helium-high 900
  * * magpie/opencode-go/deepseek-v4.1-flash-eco-1214
  ```

  `星期` = `*`（省略 `days`）或 `1` / `1-5` / `1,3-5` 逗号列表（1 = 周一，`a <= b`）；`时间段` = `*`（省略 `windows`）或 `09:00-12:00` 逗号列表（起≠止，起 > 止 = 跨午夜）；`<provider>/<模型>` 按第一个 `/` 切分（模型可含 `/`，agy 可写作 `agy/` 留空模型）；第 4 / 5 段是可选推理深度与超时秒（仅 agy 可写超时秒）。空行与 `#` 开头的行忽略。至少要有一行 `* *` 形式的始终可用条目，且必须写在最后。逐行错误在文本框下方即时列出（Host 仍是唯一校验边界），文本有错时不写回配置并禁用保存。
- **优惠时段预置表**：`client/provider-discounts.ts` 收录下列供应商的时段优惠（一律北京时间，多为限时活动，以官方当期说明为准）：

  | 供应商 | 低谷时段（北京） |
  | --- | --- |
  | DeepSeek 官方 API | 工作日 09:00-12:00、14:00-18:00 高峰之外 + 周末全天（5 折） |
  | OpenCode（仅 DeepSeek 系） | 同 DeepSeek 口径（以 OpenCode 控制台当期计费为准） |
  | 阶跃 StepFun | 同 DeepSeek 口径 |
  | 腾讯云 TokenHub（DeepSeek 系） | 同 DeepSeek 口径 |
  | 智谱 GLM Coding Plan | 工作日 14:00-18:00 之外 + 周末全天（50% 积分） |
  | 硅基流动（国内站） | 02:00-08:00 |
  | MiniMax（M / Token Plan） | 23:00-09:00 |
  | 百度千帆 Token Plan | 22:00-08:00 |
  | 阿里云百炼 | 22:00-08:00 |
  | 讯飞星辰 | 工作日 22:00-08:00 + 周末全天 |
  | Ollama Cloud | 工作日 UTC 12:00-18:00（北京 20:00-次日 02:00）之外 + 周末全天 |

  另显式收录 **无分时优惠**（生成 `* *` 始终可用条目）的 OpenDesign、OpenCode（非 DeepSeek 模型）、Ollama 本地（含 `ollama-local`）、OpenRouter。命中是**白名单精确匹配**：先比对 provider id，再比对模型名首段（`opendesign/deepseek-...` → `opendesign`），部分供应商还按模型尾段细分（如 `opencode-go/deepseek-*`），都不在名单里就返回「未收录」并按 `* *` 添加——不做子串/前缀猜测，所以第三方网关下的裸模型名（`magpie/deepseek-chat`、`magpie/glm-4.5`）与国际站（`siliconflow-intl`）不会误套别家时段。
- **查看**：`pure_get_config` 返回 `{ roles, workflow, models, routing }`；`routing` 是每角色只读摘要（`route` / `candidates` / `resolved` / `nextSwitchAt`，直连角色为 `null`，解析失败降级 `{ error }`；`candidates` 为当前时段可用条目，`resolved` 为本次解析结果），只读、不可回灌保存。`nextSwitchAt` 是**首选解析结果**下一次变化的整分钟（按北京时间；同一模型拆成多段互补时段时，跨午夜交接不算切换），设置卡按北京时间显示。

## 本地开发与验证

```sh
npm install           # 安装 esbuild 开发依赖
npm run build:client  # 由 client/index.tsx 编译生成 client/bundle.js
npm run check:client  # 校验 client/bundle.js 与源码同步
npm test              # 运行全部 Node 单元与集成回归测试
npm run test:py       # 运行 skills/puredev/tests/test_ledger.py 的 pytest 测试
npm run compose-rules # 重新合成 rules/AGENTS.md
npm run sync:check    # 干跑检查 ~/.dsh/AGENTS.md 同步计划
npm run sync          # 应用规则同步（自动备份）
npm run sync:rollback # 回滚最近一次同步备份
npm run smoke         # 隔离 SDK 实机冒烟校验
```

## 开源协议

本项目采用 **MIT + No Capture License (MITNC-1.1)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），Source-Available（非 OSI 开源），详见 [LICENSE](./LICENSE)。
