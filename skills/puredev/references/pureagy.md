# pureagy 只读驱动（DSH-Pure 角色工具契约）

在 DSH-Pure 中，设计/审查（`design` / `designReview` / `review` / `standaloneReview` 四个 pureagy 可选配置档）的 `pureagy` 只读执行器**必须**经由受信任 Host 角色工具调用：**严禁通过 `bash` 直接执行 `agy_run.py`**（`plugin/guard.js` 会在 pre-execute 直接拒绝）。

- **调用入口**：
  - 架构设计：`delegate_design`（当 `roles.design.runner == "pureagy"` 时由 Host 启动 `agy_run.py --mode design`，立即返回 `runId`）。
  - 设计审查：`delegate_review` 传 `stage: "design"`（当 `roles.designReview.runner == "pureagy"` 时由 Host 启动 `agy_run.py --mode review`，立即返回 `runId`）。
  - 开发 / 代码终审：`delegate_review` 传 `stage: "dev"`（当 `roles.review.runner == "pureagy"` 时由 Host 启动 `agy_run.py --mode review`，立即返回 `runId`）。
  - 独立审查任务：`delegate_review` 省略 stage 或传 `stage: "standalone"`（当 `roles.standaloneReview.runner == "pureagy"` 时走同一路径）。
  - 审查可选传 `specRef`（冻结规格路径/标识）；连续未通过达上限会被 `REVIEW_GATE_TRIPPED` 拒绝，用户执行 `/pure-review-unlock` 解锁。
  - 轮询与取消：`pureagy_wait(runId, timeoutSec=120)` / `pureagy_cancel(runId)`；Host 自动校验 `parentSessionId` 归属与受控临时目录，并自愈 `starting` 状态。
- **模型与档位**：在 DSH 插件页 DSH-Pure 详情配置卡中只设置 `roles.design` / `roles.designReview` / `roles.review` / `roles.standaloneReview` 的 `model`（取自 `agy models`，如 `gemini-…-high`）；pureagy 模型与推理深度绑定，`reasoningEffort` 固定 `inherit`、不单独设档，Host 也不会传 `--effort`。
- **执行边界与红线**：详见 [pureagy SKILL](../../pureagy/SKILL.md) 与 [environment.md](environment.md)；若 `agy` CLI 不可用，按 [降级](workspace.md#能力降级与审查包) 处置或切换角色 `runner` 为 `dsh_subagent`。

design 按顶层字段分节落 `design.md`（首行 `版本: vN｜冻结时间: <时间>`）；brief 覆必填节，缺节不代写按重试口径处置。review 映射：`verdict`→结论，`findings`→确定发现（`category: "simplification"`→`[建议]`，免 P 级），`unknowns`→待验证风险，`coverage`→覆盖账（brief 要求含「未改使用方」「发现方式」），末行 `精简：约可净减 N 行` 据此汇总（无则 0）；主代理只落盘不改写。终审二阶段新起 review，brief 附一阶段摘要/清单/修复 diff，披露“独立续审实例”，合 1 轮，同遵 [review.md](review.md#终审两阶段)；设计复审（`d≥2`）brief 附修订摘要与上轮必关项，遵 [design.md](design.md#设计审查与建议通道)。涉密/禁外发仓禁配 `pureagy` runner（`search_web` 不可关；brief 进 Host runner）。
