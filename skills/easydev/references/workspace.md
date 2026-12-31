# 工作区、产物与能力降级

模型与派发见 [模型配置](environment.md#模型与运行配置)。

## 宿主适配与能力降级

用户禁委派优先；跨供应商只传必要代码与证据，不传凭证或完整会话。

### 能力降级与审查包
`agy` 路径只看角色 `provider === 'agy'`（[agy.md](agy.md)），走 `agy acp` 适配器而不要求宿主子代理。独立隔离实例正常审；继承上下文的派发按原档审并披露“上下文隔离受限”，仍审改分离；同实例或无委派能力暂停交用户选改配置/停止/授权自查，获授权后对抗自查并交 `review_pack.md`（需求验收、基线版本、完整 diff、调用方契约、验证结果、未决风险与预算），标“自查（非独立）”，不称闭环。

## 基线与敏感快照

开工跑 `git status --short --untracked-files=all` 记基线。干净已跟踪文件复用；任务相关已有修改、未跟踪文件或无 Git 时在任务目录 `baseline/` 存首次原内容不覆盖；归属不明先查，禁擅自 `stash`/`reset`/`checkout`。

**敏感原内容保护**：含凭证或个人数据文件（如 `.env`）**严禁写入公开/同步 artifact 目录**；须存确认不同步的系统私有临时目录（目录 `0700`、文件 `0600`，核父目录链与目标非软链），并在账本/报告记路径；无法确认暂停写入。

## 任务目录与恢复

- 非敏感记录优先宿主 scratch/产物目录，否则系统临时目录 `easydev/<repo-id>/<task-id>/`；**但任何交给 `agy` 只读角色的材料**（`specRef`、审查证据、diff 材料等）**都须落在当前工作区内**（如 `scratch/<task-id>/`，交付前清理或 `.gitignore` 忽略）——工作区外路径会被只读围栏拒绝并终止本轮（`AGY_TOOL_DENIED`，不可续聊）；`agy` 边界还会前置拒绝工作区外 `specRef` 路径。交付 `agy`（含不传 `specRef` 的用户裁决开闸）的冻结规格与 `construction-notes.md` 须落当前工作区内，否则触发 `path_outside_workspace` → 不可续聊 `AGY_TOOL_DENIED`，字节不变副本/完整内联操作见 [design.md#收敛与施工闸](design.md#收敛与施工闸)；**送设计审的 `design.md` 也须先落工作区内并贯穿审/续审/施工/代码审同一路径**（G4 指纹键口径见 [design.md#收敛与施工闸](design.md#收敛与施工闸)）。产物含 `ledger.json`、`plan.md`、`baseline/`、`design.md`/`design.vN.md`、`construction-notes.md`、`findings.md`、`review_pack.md`；`demo/` 标 `throwaway`。
- **分节落盘**：长产物完一节即追加，中断续写，未完不送审。恢复须凭账本与 `findings.md` 路径；缺失或无法核基线/预算时暂停报受阻，不默认新任务。

## 工作区隔离与分支收尾

- **创建**：优先原生隔离，回退 `git worktree add`（基准遵 `AGENTS.md` §7）；分片须核同一基线（含已保护改动），无法还原留原区串行。
- **收尾**：通完整验证再呈选项（本地合并 / 推送 PR / 保留）。优先独立集成分支验后快进目标分支（记原 SHA），合并重验失败即停：集成分支修后重快进，目标分支快进失败经授权以原 SHA 重建或 `git revert`，禁丢未记录提交；仅清本任务工作树，禁擅用 `--force`。
