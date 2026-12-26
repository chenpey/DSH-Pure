# PureAgy（DSH-Pure 内置只读执行器）

- **版本**：`0.14.0-dsh-pure`（与 [SKILL.md](SKILL.md) 一致）
- **挂载方式**：随 `@local/dsh-pure` 经 `bundledSkillDir: ./skills` 零复制挂载。

## 调用方式

在 DSH-Pure 模式下，`pureagy` 通过受信任 Host Runner 路径运行：

- **架构设计**：调用 `delegate_design`（`roles.design.runner == "pureagy"`，以 `--mode design` 启动）。
- **独立审查**：调用 `delegate_review` 并按 `stage` 路由——`stage: "design"` → `roles.designReview`、`stage: "dev"` → `roles.review`（开发/代码终审必填）、省略或 `"standalone"` → `roles.standaloneReview`。`review-prompt.md` 通过 `{{REVIEW_BAR}}` 注入与 `puredev` 共享的 [review-bar.md](assets/review-bar.md)（由 `npm run sync:review-bar` 同步），保证两类 runner 定级口径一致。
- **等待 / 取消**：调用 `pureagy_wait(runId, timeoutSec=120)` / `pureagy_cancel(runId)`。

## 验证与许可

```sh
npm run sync:review-bar # 同步共享审查标准到 assets/review-bar.md（仅校验用 -- --check）
npm test                # Host runner 预留、自愈、归属校验、审查标准同步与 guard 测试
npm run test:py         # skills/pureagy/tests Python 测试套件
```

沿用仓库根 [MIT + NO CLAUDE License (MITNC-1.0)](../../LICENSE)。
