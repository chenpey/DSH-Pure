# EasyResearch（DSH-Pure 内置深度调研技能）

面向复杂主题的多代理并行深度调研技能，适用于宽泛综述、多角度调查与深度横向对比（简单事实查询或日常编码直接处理即可）。

## 挂载方式

随 `@local/dsh-pure` 通过 `dsh-skill-filesystem` 的 `bundledSkillDir: ./skills` 零复制挂载；若旧环境曾在 `~/.agents/skills/easyresearch` 安装过副本，可运行 `npm run sync` 清理遮蔽。

## 使用与流程

在 DSH-Pure 中通过 `delegate_research`（只读联网调研角色，允许 `read` / `read_image` / `glob` / `grep` / `skill` / `web_search` / `web_fetch`，无写文件与 `bash` 权限）并发派发调研子代理，并用 `send_message` / `wait_agent` / `interrupt_agent` 协同。

完整规程见 [SKILL.md](SKILL.md)：
1. **定向与拆解**：陌生/强时效主题先摸底并锚定日期，拆为 3–5 个互不重叠子问题。
2. **并行采集**：并发派发 `delegate_research` 子代理，按 `claim | 来源URL | 原文摘录/数值 | 置信度` 回传。
3. **一手核验与核查**：按「一手优先 → 时效更新 → 口径可比」裁决冲突；高风险/强争议/数据密集主题另派 1 个独立核查子代理。
4. **综合交付**：输出含 2 句话摘要、内联引用与「未决与局限」小节的报告。

## 开源协议

改写自 Google Gemini demolab 的 `skills/deep-research/SKILL.md`（上游以 Apache-2.0 发布，版权归原作者）；本仓库分发版本沿用根目录 [MIT + NO CLAUDE License (MITNC-1.0)](../../LICENSE) 协议，上游归属与许可声明保留于此。
