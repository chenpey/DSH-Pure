/**
 * 供应商「低谷 / 优惠时段」预置表（`client/provider-discounts.ts`）。
 *
 * 只服务于路由设置卡的「添加条目」按钮：选中 `provider/model` 后按该表预填
 * 规则文本里的星期 / 时间段，生成的行写进规则文本后仍可自由修改，Host
 * `normalizePureConfig` 依旧是唯一校验边界（本表不参与校验，也不写配置）。
 *
 * 全部时段均为**北京时间（UTC+8，固定）**。`spans` 为空表示该供应商没有分时
 * 优惠：生成的是一条始终可用条目（`* *`）。
 *
 * 命中是**白名单精确匹配**，不做子串/前缀猜测：先看 provider id，再看模型名
 * 首段（`opendesign/deepseek-...` → `opendesign`），都不在名单里就返回 `null`
 * （按始终可用处理）。这样第三方网关下的裸模型名（如 `magpie/deepseek-chat`、
 * `magpie/glm-4.5`）不会被误套官方限时优惠，国际站 `siliconflow-intl` 也不会误用
 * 国内站窗口。新增供应商时把它的 provider id / 模型首段显式加进名单即可。
 *
 * 时段来源为各供应商公开定价页（2026-01 复核），多为限时活动，以官方当期
 * 说明为准；`detail` 里逐条写明了口径与例外。
 */
import type { RouteEntryConfig } from './types.ts'

/** 一条规则行的时间条件：省略 `days` = 每天，省略 `windows` = 全天。 */
export interface DiscountSpan {
  /** ISO 周序号 1..7（1 = 周一）。 */
  days?: number[]
  /** `[HH:MM, HH:MM]`，`start > end` 表示跨午夜。 */
  windows?: Array<[string, string]>
}

export interface ProviderDiscountPreset {
  id: string
  /** 展示名（写进 UI 提示）。 */
  label: string
  /**
   * 精确命中的 provider id（小写）与模型名首段（小写，`opendesign/x` → `opendesign`）；
   * 均不含子串猜测。每个 provider id 同时也当作模型首段可命中（网关把某个供应商
   * 暴露成 `deepseek-account/x` 这类前置段时不会漏），无需两处重复写。
   */
  providers: string[]
  prefixes: string[]
  /** 优惠时段；空数组 = 无分时优惠（生成始终可用条目）。 */
  spans: DiscountSpan[]
  /** 给用户看的说明：优惠口径、时效与例外。 */
  detail: string
}

// 「高峰互补」型：高峰 = 工作日 09:00-12:00 与 14:00-18:00，其余 + 周末全天为低谷。
const WEEKDAY_PEAK_COMPLEMENT: DiscountSpan[] = [
  { days: [1, 2, 3, 4, 5], windows: [['12:00', '14:00'], ['18:00', '09:00']] },
  { days: [6, 7] },
]

export const DISCOUNT_PRESETS: readonly ProviderDiscountPreset[] = [
  {
    id: 'opendesign',
    label: 'OpenDesign',
    providers: ['opendesign'],
    prefixes: ['opendesign'],
    spans: [],
    detail: '全天统一费率，不区分高峰与闲时（限时谷价属活动折算），按始终可用处理。',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    providers: ['opencode', 'opencode-go'],
    prefixes: ['opencode', 'opencode-go'],
    spans: [],
    detail: '按量 credits 或订阅额度（Go）计费，无分时优惠；限时促销价按官方公告。',
  },
  {
    id: 'ollama-cloud',
    label: 'Ollama Cloud',
    providers: ['ollama-cloud', 'ollama_cloud'],
    prefixes: ['ollama-cloud'],
    spans: [
      { days: [1], windows: [['00:00', '20:00']] },
      { days: [2, 3, 4, 5], windows: [['02:00', '20:00']] },
      { days: [6], windows: [['02:00', '00:00']] },
      { days: [7] },
    ],
    detail: '低谷 = 工作日 UTC 12:00-18:00（北京 20:00-次日 02:00）之外 + 周末全天；仅部分模型有 Off-Peak 价。',
  },
  {
    id: 'ollama',
    label: 'Ollama（本地）',
    providers: ['ollama', 'ollama-local'],
    prefixes: ['ollama'],
    spans: [],
    detail: '本地运行自有硬件，全天免费，无时段限制（始终可用）。',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    providers: ['openrouter'],
    prefixes: ['openrouter'],
    spans: [],
    detail: '无分时折扣；`:free` 模型只限流（日额度按 UTC 午夜 = 北京 08:00 重置），按始终可用处理。',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow（国内站）',
    providers: ['siliconflow'],
    prefixes: ['siliconflow'],
    spans: [{ windows: [['02:00', '08:00']] }],
    detail: '国内站每日 02:00-08:00 夜间 5 折；国际站（siliconflow-intl / .com）窗口不同，未收录，请按模型页标注手写。',
  },
  {
    id: 'zhipu-coding-plan',
    label: '智谱 GLM Coding Plan',
    providers: ['zhipu', 'bigmodel', 'zai', 'z-ai', 'zhipu-ai', 'glm'],
    prefixes: ['zhipu', 'bigmodel', 'glm', 'z-ai', 'zai'],
    spans: [{ days: [1, 2, 3, 4, 5], windows: [['18:00', '14:00']] }, { days: [6, 7] }],
    detail: '非高峰按 50% 积分抵扣：高峰 = 工作日 14:00-18:00，其余与周末全天为非高峰（仅 Coding Plan 额度）。',
  },
  {
    id: 'minimax-code',
    label: 'MiniMax（M / Token Plan）',
    providers: ['minimax', 'minimax-code'],
    prefixes: ['minimax'],
    spans: [{ windows: [['23:00', '09:00']] }],
    detail: '闲时每日 23:00-次日 09:00 按 0.5 倍扣除额度（限时活动）。',
  },
  {
    id: 'stepfun',
    label: '阶跃 StepFun',
    providers: ['stepfun'],
    prefixes: ['stepfun'],
    spans: WEEKDAY_PEAK_COMPLEMENT,
    detail: '低谷约为高峰 5 折：高峰 = 工作日（不含法定节假日）09:00-12:00、14:00-18:00，其余与周末为低谷（节假日未单列）。',
  },
  {
    id: 'qianfan',
    label: '百度千帆 Token Plan',
    providers: ['qianfan'],
    prefixes: ['qianfan'],
    spans: [{ windows: [['22:00', '08:00']] }],
    detail: '闲时每日 22:00-次日 08:00 低至 2 折（限时活动，按套餐积分）。',
  },
  {
    id: 'bailian',
    label: '阿里云百炼',
    providers: ['bailian', 'dashscope'],
    prefixes: ['bailian', 'dashscope'],
    spans: [{ windows: [['22:00', '08:00']] }],
    detail: '错峰时段每日 22:00-次日 08:00 限时折扣（仅部分模型，国内站以账单页说明为准）。',
  },
  {
    id: 'tencent-tokenhub',
    label: '腾讯云 TokenHub（DeepSeek 系）',
    providers: ['tokenhub', 'tencent-tokenhub'],
    prefixes: ['tokenhub'],
    spans: WEEKDAY_PEAK_COMPLEMENT,
    detail: '工作日 09:00-12:00、14:00-18:00 为高峰，其余与周末全天为空闲时段（口径未提法定节假日）。',
  },
  {
    id: 'xfyun-astron',
    label: '讯飞星辰（MaaS）',
    providers: ['xfyun', 'astron', 'xfyun-astron'],
    prefixes: ['xfyun', 'astron'],
    // Weekday nights only in the first span: a daily `22:00-08:00` would overlap
    // the weekend span on Saturday/Sunday nights, putting the same model into the
    // candidate list twice.
    spans: [{ days: [1, 2, 3, 4, 5], windows: [['22:00', '08:00']] }, { days: [6, 7] }],
    detail: '波谷 = 夜间 22:00-次日 08:00 + 周末与节假日全天，计费系数 0.8（工作日 08:00-22:00 为高峰）。',
  },
  {
    id: 'deepseek-official',
    label: 'DeepSeek 官方 API',
    providers: ['deepseek', 'deepseek-account', 'deepseek-official'],
    prefixes: ['deepseek'],
    spans: WEEKDAY_PEAK_COMPLEMENT,
    detail: '空闲时段单价为高峰的 5 折：高峰 = 工作日（不含中国法定节假日）09:00-12:00、14:00-18:00，其余含周末全天为低谷（节假日未单列）。',
  },
]

/**
 * 模型名里的供应商首段：`opendesign/deepseek-x` → `opendesign`；不带 `/` 的裸模型名
 * 返回空串（首段匹配只针对网关式 `vendor/model` 名称，裸名一律不猜）。
 */
function modelPrefix(model: string): string {
  const name = String(model ?? '').trim().toLowerCase()
  const slash = name.indexOf('/')
  if (slash <= 0) return ''
  return name.slice(0, slash).trim()
}

/** 选中 `provider/model` 后命中的预置项；未收录的供应商返回 `null`。 */
export function discountPresetFor(provider: string, model: string): ProviderDiscountPreset | null {
  const providerKey = String(provider ?? '').trim().toLowerCase()
  if (providerKey !== '') {
    const byProvider = DISCOUNT_PRESETS.find(preset => preset.providers.includes(providerKey))
    if (byProvider) return byProvider
  }
  const prefix = modelPrefix(model)
  if (prefix === '') return null
  // provider id 同时可作为模型首段命中，两个名单因此天然对称。
  return DISCOUNT_PRESETS.find(preset => preset.prefixes.includes(prefix) || preset.providers.includes(prefix)) ?? null
}

/**
 * 「添加条目」为一条 `provider/model` 生成的条目：命中带时段的预置项时，每个
 * 时段一条（含 `days` / `windows`）；无分时优惠或未收录时是一条始终可用条目。
 */
export function routingEntriesForModel(provider: string, model: string): RouteEntryConfig[] {
  const providerId = String(provider ?? '').trim()
  const modelId = String(model ?? '').trim()
  if (providerId === '' || modelId === '') return []
  const spans = discountPresetFor(providerId, modelId)?.spans ?? []
  if (spans.length === 0) return [{ provider: providerId, model: modelId }]
  return spans.map(span => {
    const entry: RouteEntryConfig = { provider: providerId, model: modelId }
    if (Array.isArray(span.days) && span.days.length > 0) entry.days = [...span.days]
    if (Array.isArray(span.windows) && span.windows.length > 0) {
      entry.windows = span.windows.map(([start, end]) => [start, end])
    }
    return entry
  })
}
