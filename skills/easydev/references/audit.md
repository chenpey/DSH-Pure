# 全仓审计与瘦身审计

仅 `audit` 或显式 `lean` 加载；常规审走 [review-bar.md](review-bar.md) 与 [review.md](review.md)。

## 全仓审计（`audit`）

按模块/信任边界分片，按 [roles.md](roles.md) 调 `delegate_review`（独立审计传 `stage: "standalone"`，无 `specRef` 时可省略），按 [review-bar.md](review-bar.md) 定级（被审存量即本次范围，历史静默只约束增量审）；另核文档对能力、路径与全局规则声明是否漂移（漂移计确定缺陷）；正文 ≤30 条按严重度排，全量存 `findings.md`，超正文 P0/P1 在摘要明示数量与影响。

## 瘦身审计（`audit lean` / `review lean`）

显式要求瘦身时启用（对应 [review-bar.md](review-bar.md#5-明确不报) 精简项，输出 `category: "simplification"`、P3），只读、正确与安全优先不变；在常规审计基础上追加精简清单（正文仍 ≤30 条，全量存 `findings.md`）。四类各出清单：死代码与未用导出/配置；单实现接口与只转发封装；手写标准库/平台既有能力；可合并近似实现。每条给位置、替换依据与「约可净减 N 行」按净减排序；带触发条件的 `shortcut:` 仅触发满足才列候选，缺触发记 no-trigger（`shortcut:[^,，]*$` 可扫）；无替换证据的删除只记待验证。
