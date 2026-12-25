# pureagy 只读驱动（DSH-Pure 角色工具契约）

`design` / `designReview` / `review` / `standaloneReview` 的 `pureagy` 只读执行器**必须**经由受信任 Host 角色工具（[roles.md](roles.md)）调用：**严禁通过 `bash` 直接执行 `agy_run.py`**（`plugin/guard.js` 会在 pre-execute 直接拒绝）。

- **并发上限与轮询**：`delegate_review` 可选传 `specRef`（冻结规格路径/标识）：pureagy runner 会把 `冻结规格（specRef）：…` 头部注入 brief 正文，让 Antigravity 知道冻结规格在哪里，并据此回报 `outOfSpecCount`（仅 pureagy runner 生效；`dsh_subagent` runner 返回 `specRefIgnored: true`）；会话内不再设累计审查硬闸，所有委派角色（开发与审查共用）统一受单会话最多 **`workflow.maxActiveShards`（默认 6，范围 1..20）个在途并发分片**约束（超限报 `CONCURRENCY_LIMIT_REACHED`，分片完成即释放名额，模型按任务规模自主选择 1 到当前上限个分片）。轮询与取消用 `pureagy_wait(runId, timeoutSec=120)` / `pureagy_cancel(runId)`，Host 自动校验 `parentSessionId` 归属、受控临时目录并自愈 `starting`。
- **执行边界**：详见 [pureagy SKILL](../../pureagy/SKILL.md) 与 [environment.md](environment.md)；若 `agy` CLI 不可用，按 [降级](workspace.md#能力降级与审查包) 处置或切换角色 `runner` 为 `dsh_subagent`。涉密/禁外发仓禁配 `pureagy`（`search_web` 不可关；brief 进 Host runner）。

design 按顶层字段分节落 `design.md`（首行 `版本: vN｜冻结时间: <时间>`）；brief 覆必填节，缺节不代写按重试口径处置。review 映射：`verdict`→结论，`findings`→确定发现（`category: "simplification"`→`[建议]`，免 P 级），`unknowns`→待验证风险，`coverage`→覆盖账（brief 要求含「未改使用方」「发现方式」），末行 `精简：约可净减 N 行` 据此汇总（无则 0）；主代理只落盘不改写。终审二阶段新起 review，brief 附一阶段摘要/清单/修复 diff，披露“独立续审实例”，合 1 轮，同遵 [review.md](review.md#终审两阶段)；设计复审（`d≥2`）brief 附修订摘要与上轮必关项，遵 [design.md](design.md#设计审查与建议通道)。
