/**
 * Crontab-style routing rule text (`client/routing-text.ts`).
 *
 * One line per `models.<route>.entries[]` item:
 *
 *   <星期> <时间段> <provider>/<模型> [推理深度] [超时秒]
 *
 * `*` omits `days`/`windows`. This is a local pre-save mirror of the Host
 * grammar — `plugin/config.js` (`normalizePureConfig`) stays the single
 * validation boundary; these errors only gate Save and give per-line feedback.
 *
 * Types come from `./types.ts` via `import type` so Node can strip them when
 * the test suite loads this module directly.
 */
import type { RouteEntryConfig } from './types.ts'
import { DSH_EFFORTS, PROVIDER_ID_RE, SAFE_MODEL_RE } from './dsh-model-helpers.ts'

const HH_MM = '([01]\\d|2[0-3]):[0-5]\\d'
const WINDOW_RE = new RegExp(`^(${HH_MM})-(${HH_MM})$`, 'u')
const DAY_RANGE_RE = /^([1-7])-([1-7])$/u
const DAY_RE = /^[1-7]$/u
const TIMEOUT_RE = /^\d+$/u

/** `*` → `[]` (omit days); invalid token → `null`. Result is deduped + ascending. */
function parseDaysToken(token: string): number[] | null {
  if (token === '*') return []
  const days = new Set<number>()
  for (const part of token.split(',')) {
    const range = DAY_RANGE_RE.exec(part)
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])]
      if (from > to) return null
      for (let day = from; day <= to; day += 1) days.add(day)
      continue
    }
    if (!DAY_RE.test(part)) return null
    days.add(Number(part))
  }
  return [...days].sort((a, b) => a - b)
}

/** `*` → `[]` (omit windows); invalid token → `null`. `start > end` is cross-midnight. */
function parseWindowsToken(token: string): Array<[string, string]> | null {
  if (token === '*') return []
  const windows: Array<[string, string]> = []
  for (const part of token.split(',')) {
    const match = WINDOW_RE.exec(part)
    if (!match) return null
    const start = match[1]
    const end = match[3]
    if (start === end) return null
    windows.push([start, end])
  }
  return windows
}

/** `1,2,3,4,5` → `1-5`, `6,7` → `6-7`, `1,3,5` → `1,3,5`; input is deduped + sorted. */
function compressDays(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  const parts: string[] = []
  let index = 0
  while (index < sorted.length) {
    let end = index
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end += 1
    parts.push(index === end ? String(sorted[index]) : `${sorted[index]}-${sorted[end]}`)
    index = end + 1
  }
  return parts.join(',')
}

function formatWindows(windows: Array<[string, string]>): string {
  return windows.map(([start, end]) => `${start}-${end}`).join(',')
}

/**
 * Parse the rule textarea. Any error yields `entries: []` (the caller must not
 * write a half-parsed route back to the config); an empty text is legal and
 * parses to `entries: []` — `validateLogicalModels` then flags the empty route.
 */
export function parseRoutingText(text: string): { entries: RouteEntryConfig[]; errors: string[] } {
  const entries: RouteEntryConfig[] = []
  const errors: string[] = []
  String(text ?? '').split(/\r?\n/u).forEach((rawLine, lineIndex) => {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) return
    const prefix = `第 ${lineIndex + 1} 行：`
    const errorStart = errors.length
    const tokens = line.split(/\s+/u)
    if (tokens.length < 3) {
      errors.push(`${prefix}至少需要 3 段：<星期> <时间段> <provider>/<模型>`)
      return
    }
    const days = parseDaysToken(tokens[0])
    if (days === null) {
      errors.push(`${prefix}星期「${tokens[0]}」不合法（用 * 或 1-7 的 a 或 a-b，逗号分隔）`)
      return
    }
    const windows = parseWindowsToken(tokens[1])
    if (windows === null) {
      errors.push(`${prefix}时间段「${tokens[1]}」不合法（用 * 或 HH:MM-HH:MM 逗号分隔，起止不同）`)
      return
    }
    // Split on the FIRST slash only: the model may itself contain slashes
    // (`opendesign/...`). A bare provider is legal only for the empty-slug
    // provider, which the model rule below enforces.
    const target = tokens[2]
    const slash = target.indexOf('/')
    const provider = slash < 0 ? target : target.slice(0, slash)
    const model = slash < 0 ? '' : target.slice(slash + 1)
    if (provider === 'auto' || provider === 'inherit' || !PROVIDER_ID_RE.test(provider)) {
      errors.push(`${prefix}provider「${provider}」不合法（需真实 provider id，且不能是 auto/inherit）`)
      return
    }
    if (model === 'inherit') {
      errors.push(`${prefix}模型不能为 inherit`)
      return
    }
    if (provider !== 'agy' && model === '') {
      errors.push(`${prefix}模型不能为空（agy 可留空写作 agy/）`)
      return
    }
    if (provider === 'agy' && model.startsWith('-')) {
      errors.push(`${prefix}模型不能以 - 开头`)
      return
    }
    if (model !== '' && !SAFE_MODEL_RE.test(model)) {
      errors.push(`${prefix}模型不能含空白或控制字符`)
      return
    }

    let reasoningEffort: string | undefined
    let totalTimeoutSec: number | undefined
    tokens.slice(3).forEach((token, tokenIndex) => {
      if (TIMEOUT_RE.test(token)) {
        if (totalTimeoutSec !== undefined) errors.push(`${prefix}超时秒重复`)
        else totalTimeoutSec = Number(token)
        return
      }
      if (DSH_EFFORTS.includes(token)) {
        if (reasoningEffort !== undefined) errors.push(`${prefix}推理深度重复`)
        else reasoningEffort = token
        return
      }
      if (reasoningEffort === undefined && totalTimeoutSec === undefined && tokenIndex === 0) {
        errors.push(`${prefix}推理深度「${token}」不合法（可选：${DSH_EFFORTS.join('/')}）`)
        return
      }
      errors.push(`${prefix}无法识别的内容「${token}」`)
    })
    if (reasoningEffort !== undefined && provider === 'agy' && reasoningEffort !== 'inherit') {
      errors.push(`${prefix}agy 条目的推理深度只能是 inherit`)
    }
    if (totalTimeoutSec !== undefined) {
      if (provider !== 'agy') errors.push(`${prefix}只有 agy 条目可以写超时秒`)
      else if (!Number.isInteger(totalTimeoutSec) || totalTimeoutSec < 30 || totalTimeoutSec > 7200) {
        errors.push(`${prefix}超时秒必须是 30..7200 的整数`)
      }
    }
    if (errors.length !== errorStart) return

    const entry: RouteEntryConfig = { provider, model }
    if (reasoningEffort !== undefined) entry.reasoningEffort = reasoningEffort
    if (totalTimeoutSec !== undefined) entry.totalTimeoutSec = totalTimeoutSec
    if (days.length > 0) entry.days = days
    if (windows.length > 0) entry.windows = windows
    entries.push(entry)
  })
  return errors.length > 0 ? { entries: [], errors } : { entries, errors }
}

/**
 * Render entries back into rule text. `days`/`windows` are omitted as `*`, a
 * non-default effort is appended, and `totalTimeoutSec` is written only for the
 * slug-carrying provider and only when it differs from the Host default (1200).
 */
export function formatRoutingEntries(entries: RouteEntryConfig[]): string {
  const list = Array.isArray(entries) ? entries : []
  return list.map(entry => {
    const days = Array.isArray(entry.days) && entry.days.length > 0 ? compressDays(entry.days) : '*'
    const windows = Array.isArray(entry.windows) && entry.windows.length > 0 ? formatWindows(entry.windows) : '*'
    const parts = [days, windows, `${entry.provider}/${entry.model}`]
    const effort = typeof entry.reasoningEffort === 'string' ? entry.reasoningEffort : ''
    if (effort !== '' && !(entry.provider === 'agy' && effort === 'inherit')) parts.push(effort)
    if (entry.provider === 'agy' && Number.isInteger(entry.totalTimeoutSec) && entry.totalTimeoutSec !== 1200) {
      parts.push(String(entry.totalTimeoutSec))
    }
    return parts.join(' ')
  }).join('\n')
}

/** `* *` in the first two tokens = no `days` and no `windows` (always available). */
function isAlwaysAvailableLine(line: string): boolean {
  const lineTokens = line.trim().split(/\s+/u)
  return lineTokens.length >= 2 && lineTokens[0] === '*' && lineTokens[1] === '*'
}

/**
 * Insert generated rule lines into the rule text while keeping the config
 * order valid: time-windowed lines go right before the first always-available
 * line, always-available lines go last (a timed line listed after an
 * always-available one could never win). A line whose trimmed text is already
 * present is skipped, so pressing「+ 添加条目」twice is idempotent; blank lines
 * the user typed are preserved, and when nothing new is added the text is
 * returned unchanged.
 */
export function insertRoutingLines(text: string, added: string[]): string {
  const source = String(text ?? '')
  const lines = source === '' ? [] : source.split(/\r?\n/u)
  // Trailing blank lines are invisible noise once we rewrite the text.
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  // Dedupe on a whitespace-normalized key so a hand-written line with extra
  // spaces/tabs is recognised as the same rule; the text itself is untouched.
  const keyOf = line => line.trim().replace(/\s+/gu, ' ')
  const present = new Set(lines.map(keyOf).filter(line => line !== ''))
  const fresh: string[] = []
  for (const raw of added) {
    const line = String(raw ?? '').trim()
    if (line === '' || present.has(keyOf(line))) continue
    present.add(keyOf(line))
    fresh.push(line)
  }
  if (fresh.length === 0) return source
  for (const line of fresh) {
    if (isAlwaysAvailableLine(line)) {
      lines.push(line)
      continue
    }
    const firstAlways = lines.findIndex(existing => isAlwaysAvailableLine(existing))
    if (firstAlways === -1) lines.push(line)
    else lines.splice(firstAlways, 0, line)
  }
  return lines.join('\n')
}
