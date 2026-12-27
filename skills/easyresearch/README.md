# EasyResearch（EasyDev 内置深度调研技能）

面向复杂主题的多代理并行深度调研技能，适用于宽泛综述、多角度调查与横向对比，随 `@local/easydev` 经 `@local/easydev/bundled-skills` 零复制注册。

## 使用与流程

通过只读联网调研角色 `delegate_research`（`read` / `read_image` / `glob` / `grep` / `web_search` / `web_fetch`）并发采集，配合 `send_message` / `wait_agent` / `interrupt_agent` 协同。完整规程见 [SKILL.md](SKILL.md)：

1. **定向与拆解**：陌生或强时效主题先摸底并锚定日期，拆为 3–5 个互不重叠子问题。
2. **并行采集**：并发派发 `delegate_research` 子代理，按 `claim | 来源URL | 原文摘录/数值 | 置信度` 回传。
3. **一手核验与核查**：按「一手优先 → 时效更新 → 口径可比」裁决冲突；高风险或数据密集主题另派独立核查子代理。
4. **综合交付**：输出含 2 句话摘要、内联引用与「未决与局限」的报告。

## 来源与开源协议

- **上游来源**：Google Gemini demolab 的 `skills/deep-research/SKILL.md` — <https://github.com/google-gemini/demolab/blob/main/skills/deep-research/SKILL.md>
- **上游许可**：Apache License 2.0，Copyright Google LLC（许可证全文见 [LICENSE](LICENSE)）。
- **变更声明（Apache-2.0 §4(b)）**：被修改文件本身已在 [SKILL.md](SKILL.md) 的 frontmatter 内以 YAML 注释标注「改写自上游、改写者与查看位置」（YAML 注释不进技能目录与模型上下文）；本页与 [LICENSE](LICENSE) 提供完整归属与许可全文。
- **本地改写**：EasyDev 角色委派版（作者 `chenpey`），改写为通过只读联网角色 `delegate_research` 并发调研；本仓库分发版本沿用根目录 [MIT + No Capture License (MITNC-1.1)](../../LICENSE)。
- **版本**：技能不单独维护版本号，随 `@local/easydev` 包发布（见仓库根 [README](../../README.md) 的「当前版本」与 `package.json`）。
