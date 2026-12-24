# EasyResearch

面向复杂主题的多代理并行深度调研技能，适用于宽泛综述、多角度调查与深度横向对比（简单事实查询或日常编码直接处理即可）。

## 安装

```bash
# 在 easy_ai 仓库根目录执行
python3 scripts/install.py --skills --apply
```

安装器将 `SKILL.md` 与 `LICENSE` 部署到 `~/.agents/skills/easyresearch`（Antigravity 自动创建软链到 `~/.gemini/config/skills/easyresearch`），三宿主均可用。

## 使用与流程

DSH 下可用 `/easyresearch <主题>` 或自然语言触发；Antigravity 与 OpenCode 按宿主方式触发。调研子代理按宿主新开上下文并发派发（DSH/OpenCode 用 `subagent`，Antigravity 用通用 `invoke_subagent`；主会话无联网工具时委派具备联网能力的只读调研子代理采集并由主代理综合落盘）。

完整规程见 [SKILL.md](SKILL.md)：
1. **定向与拆解**：陌生/强时效主题先摸底并锚定日期，拆为 3–5 个互不重叠子问题（慢速模型收紧为 2–3 个）。
2. **并行采集**：并发派发调研子代理（禁改代码/装依赖），每轨硬上限 12 步，按 `claim | 来源URL | 原文摘录/数值 | 置信度` 回传。
3. **一手核验与核查**：按「一手优先 → 时效更新 → 口径可比」裁决冲突；高风险/强争议/数据密集主题另派 1 个独立核查子代理（仅传证据包）。
4. **综合交付**：输出含 2 句话摘要、内联引用与「未决与局限」小节的报告。

当前没有离线行为验收；门禁只校验技能文本约束。

## 来源与许可

改写自 Google Gemini demolab 的 `skills/deep-research/SKILL.md`，沿用根目录 [Apache-2.0](../LICENSE) 协议。
