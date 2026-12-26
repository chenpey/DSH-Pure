# pureagy 只读驱动（DSH-Pure 角色工具契约）

`design` / `designReview` / `review` / `standaloneReview` 的 `pureagy` 只读执行器**必须**经由受信任 Host 角色工具（[roles.md](roles.md)）调用：**严禁通过 `bash` 直接执行 `agy_run.py`**（`plugin/guard.js` 会在 pre-execute 直接拒绝）。

- **规格指针、并发上限与轮询**：`delegate_review` 可选传 `specRef`（冻结规格路径/标识）：`pureagy` 与 `dsh_subagent` 均会将 `冻结规格（specRef）：…` 头部注入审查 brief，其中 `outOfSpecCount` 机器计数仅 `pureagy` runner 返回。并发分片上限与超限退避统一遵 [parallel.md](parallel.md#并行执行)。轮询与取消用 `pureagy_wait(runId, timeoutSec=120)` / `pureagy_cancel(runId)`，Host 自动校验 `parentSessionId` 归属、受控临时目录并自愈 `starting`。
- **执行边界**：详见 [pureagy SKILL](../../pureagy/SKILL.md) 与 [environment.md](environment.md)；若 `agy` CLI 不可用，按 [降级](workspace.md#能力降级与审查包) 处置或切换角色 `runner` 为 `dsh_subagent`。涉密/禁外发仓禁配 `pureagy`（`search_web` 不可关；brief 进 Host runner）。

design 按顶层字段分节落 `design.md`（首行 `版本: vN｜冻结时间: <时间>`）；brief 覆必填节，缺节不代写按重试口径处置。review 映射：`verdict`→结论，`findings`→确定发现（`category: "simplification"`→`[建议]`，免 P 级），`unknowns`→待验证风险，`coverage`→覆盖账（brief 要求含「未改使用方」「发现方式」）；`reachability`/`e2eImpact` 随发现落盘；brief 要求精简时末行 `精简：约可净减 N 行` 据 `simplification` 汇总（无则 0）。pureagy 模板经 `{{REVIEW_BAR}}` 注入 [审查标准](review-bar.md) 同步副本，与 `dsh_subagent` 同一口径；主代理只落盘不改写。终审二阶段新起 review，brief 附一阶段摘要/清单/修复 diff，披露“独立续审实例”，合 1 轮，同遵 [review.md](review.md#终审两阶段)；设计复审（`d≥2`）brief 附修订摘要与上轮必关项，遵 [design.md](design.md#设计审查与建议通道)。
