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

- **第 1 层** `roles.<role>`：`provider: auto` + `model: <逻辑模型名>`（禁止 `totalTimeoutSec`，`reasoningEffort` 仍取 `EFFORTS`）。直连角色（`agy` / `inherit` / 具体 provider）不受 `models` 影响。
- **第 2 层** `models.<逻辑模型名>`：`timeZone?` + 有序 `routes`（`name?` / `days?` / `windows?` / `candidates`）；既无 `days` 又无 `windows` 的兜底路由必须**唯一且位于末位**，候选禁用 `provider: auto|inherit` 与 `model: inherit`。
- **解析时机**：每次委派调用时求值（加载期不固化）。`plugin/lib/model-router.js` 的纯函数按时间窗选路由（`days` 与 `windows` 需同时命中，支持跨午夜）、按 `sha1(sessionId|role|logicalModel)` 黏性轮转候选并生成可直接交给 provider 的冻结绑定（`agy` 候选 `totalTimeoutSec` 缺省 1200、`reasoningEffort` 取候选值否则回落角色值）。
- **failover**：`plugin/role-delegation.js` 顺序尝试 `ordered`，每次尝试独立占位/释放并发槽位（`releasePending` 幂等，因此 failover 后 `maxActiveShards` 仍精确生效）；仅额度/不可用类失败继续下一个候选，否则立即返回，全部失败聚合为 `ROUTING_ALL_CANDIDATES_FAILED`。`agy` 只有启动期失败（`AGY_START_FAILED`）可切换。
- **跨字段校验位置**：`provider: auto` 的 `model` 必须存在 `models` 键，该规则只在 `normalizePureConfig`（先 models 后 roles）与 `recoverConfigOnLoad`（两阶段恢复）中执行；`validateRoleConfig` 只做语法层检查，避免加载期被逐角色调用时把合法角色静默回退成默认值。
- **可观测**：`pure_get_config` 返回 `{ roles, workflow, models, routing }`，`routing` 为每角色只读摘要（直连角色 `null`，计算失败降级 `{ error }`）；`config/save` 仍拒绝未知顶层键，UI 不得回传 `routing`。
- 字段语义与最小示例见 [README.md](./README.md)「模型路由（可选）」。
