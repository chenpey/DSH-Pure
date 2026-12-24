# EasyAgy（DSH-Pure 内置只读执行器）

- **版本**：`0.13.0-dsh-pure`（与 [SKILL.md](SKILL.md) 一致）
- **挂载方式**：随 `@local/dsh-pure` 通过 `dsh-skill-filesystem` 的 `bundledSkillDir: ./skills` 零复制挂载，无需手工复制到 `~/.agents/skills/easyagy`。

## 在 DSH-Pure 中的调用方式

在 DSH-Pure 模式下，`easyagy` 仅作为**受信任 Host Runner 路径**运行：

- **设计 / 架构评审**：调用 `delegate_design`（`roles.design.runner == "easyagy"`）。
- **独立代码终审**：调用 `delegate_review`（`roles.review.runner == "easyagy"`）。
- **等待 / 取消**：调用 `easyagy_wait(runId, timeoutSec=45)` / `easyagy_cancel(runId)`。
- **运行护栏**：`plugin/guard.js` 会在 `tools/pre-execute` 拒绝模型经 `bash` 直接调用 `agy_run.py`。

## 验证

在仓库根目录执行：

```sh
npm test        # 含 easyagy runner 预留、自愈、归属校验与 guard 阻断测试
npm run test:py # 运行 skills/easyagy/tests Python 测试套件
```

## 开源协议

沿用仓库根 [MIT + NO CLAUDE License (MITNC-1.0)](../../LICENSE)。
