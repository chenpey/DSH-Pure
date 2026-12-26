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

## 模型路由配置（可选）

- **第 1 层** `roles.<role>`：`provider: auto` + `model: <路由名>`（禁止 `totalTimeoutSec`，`reasoningEffort` 仍取 `EFFORTS`）。直连角色（`agy` / `inherit` / 具体 provider）不受 `models` 影响。
- **第 2 层** `models.<路由名>`：`timeZone?` + 有序 `entries[]`（`provider` / `model` / `reasoningEffort?` / `totalTimeoutSec?` / `days?` / `windows?`）。条目顺序即优先级与同一调用内的 failover 链；`days`（ISO 1..7）与 `windows`（`[HH:MM, HH:MM]`，起≠止，起 > 止 = 跨午夜）都可省略，两者都省 = 始终可用。**至少一条始终可用条目，且所有始终可用条目必须排在所有带时间条件的条目之后**（否则被遮蔽的带时间条目永远无法成为首选）。条目禁用 `provider: auto|inherit` 与 `model: inherit`，`totalTimeoutSec` 仅 agy 且为 30..7200 的整数（缺省 1200）。写路径拒绝旧字段 `routes`；字段常量收敛为 `MODEL_FIELDS = ['timeZone', 'entries']` 与 `ENTRY_FIELDS = ['provider', 'model', 'reasoningEffort', 'totalTimeoutSec', 'days', 'windows']`。
- **解析时机**：每次委派调用时求值（加载期不固化）。`plugin/lib/model-router.js` 的 `availableEntries(entries, zoned)`（经 `matchEntry` 按 `days` 与 `windows` 同时命中筛选，保持配置顺序）给出当前可用条目；`resolveRouting({ roleConfig, models, nowMs, role })`（已去掉 `sessionId`）取可用集合首条为首选、其余为 ordered 链并生成可直接交给 provider 的冻结绑定（`agy` 条目 `totalTimeoutSec` 缺省 1200、`reasoningEffort` 取条目值否则回落角色值）。`matchRoute` / `pickRoute` / `orderCandidates` 已删除：**没有黏性哈希轮转**，同一时刻总是从同一条可用条目开始。
- **failover**：`plugin/role-delegation.js` 顺序尝试 `ordered`，每次尝试独立占位/释放并发槽位（`releasePending` 幂等，因此 failover 后 `maxActiveShards` 仍精确生效）；仅额度/不可用类失败继续下一个可用条目，否则立即返回，可用条目全部失败聚合为 `ROUTING_ALL_CANDIDATES_FAILED`。`agy` 只有启动期失败（`AGY_START_FAILED`）可切换。
- **解析边界**：`resolveRouting` 只保留 `NO_MODEL`（路由未在 `models` 中定义）、`INVALID_TIMEZONE` 与 `NO_ROUTE`（当前时段可用集合为空，在「至少一条始终可用」写/读校验之后仅能由手造或陈旧 `models` 触发）三个 fail-closed 返回码；下游信任已归一化配置，不再叠加防御分支。`nextSwitchAt` 以「可用条目下标有序串」为签名逐分钟扫描，最多 `MAX_SWITCH_SCAN_DAYS` 天。
- **加载恢复与迁移**：`recoverModelsOnLoad` 先对每个键执行幂等迁移 `migrateLegacyModelEntry`（旧 `routes[].candidates[]` → `entries[]`，候选继承所属 route 的 `days`/`windows`，丢弃 route `name`），再交给 `recoverModelOnLoad` 逐条/整路由丢弃并聚合告警（`timeZone` 非法、`entries` 非数组、条目非法、无可用条目、缺始终可用条目、顺序违规）；`migrateLegacyConfig` 与 Cordis `modelsNode` transform 都走同一迁移，因此旧持久化配置升级后可直接读取。迁移语义：旧同 route 多候选由会话哈希轮转变为固定优先级，旧兜底 route 候选成为始终可用的最低优先级条目（failover 范围随之扩大）。
- **跨字段校验位置**：`provider: auto` 的 `model` 必须存在 `models` 键，该规则只在 `normalizePureConfig`（先 models 后 roles）与 `recoverConfigOnLoad`（两阶段恢复）中执行；`validateRoleConfig` 只做语法层检查，避免加载期被逐角色调用时把合法角色静默回退成默认值。
- **可观测**：`pure_get_config` 返回 `{ roles, workflow, models, routing }`，`routing` 为每角色只读摘要 `{ route, candidates, resolved, nextSwitchAt }`（直连角色 `null`，计算失败降级 `{ error }`）；`config/save` 仍拒绝未知顶层键，UI 不得回传 `routing`。
- **客户端**：`client/routing-text.ts` 的 `parseRoutingText` / `formatRoutingEntries` 承载设置卡的类 Crontab 规则文本（`<星期> <时间段> <provider>/<模型> [推理深度] [超时秒]`），`client/dsh-model-helpers.ts` 的 `validateLogicalModels` / `autoRoleModelErrors` 只做本地提交前门控与逐行反馈，Host 的 `normalizePureConfig` 是唯一写路径校验边界。
- 字段语义与最小示例见 [README.md](./README.md)「模型路由（可选）」。
