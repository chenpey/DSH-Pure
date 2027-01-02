/**
 * Host-side design output rendering, validation and atomic persistence
 * (`plugin/lib/design-output.js`).
 *
 * Keeps the `design` role strictly read-only while letting the Host materialize
 * a validated `design.md` at an optional workspace-relative `outputPath` during
 * pre-settlement:
 *  - `validateDesignOutputPath`: workspace-confined, non-root, non-`.git`,
 *    non-sensitive (`isSensitivePath`), symlink-escape checked.
 *  - `repairIsolatedBackslashesInJson`: lightweight recovery for unescaped
 *    backslashes (e.g. regex literals like `\d`, `\s`) inside JSON string
 *    values; truncated or structurally invalid JSON remains fail-closed.
 *  - `renderDesignMarkdown`: deterministic Markdown layout matching
 *    `design.schema.json` and `skills/easydev/references/design.md`.
 *  - `writeDesignFileAtomically`: guarded by `write-guard.js` + `[REDACTED:]`
 *    ban, EEXIST-protected on round 1, temp-file + atomic rename.
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { isSensitivePath } from '../guard/path-guard.js'
import { loadRulePack } from '../guard/rules.js'
import { checkWritePayload, findKnownRedactedMarker } from '../guard/write-guard.js'
import { isStrictlyInside, resolveRealWithTail } from './shared.js'

export const DESIGN_RENDER_TEMPLATE_VERSION = 'v1'
export const DESIGN_OUTPUT_PATH_MAX_CHARS = 256
// Three-tier host-side size gates: remind (12 KiB), soft cap (16 KiB), hard cap (24 KiB).
export const DESIGN_REMIND_CAP_BYTES = 12 * 1024
export const DESIGN_SOFT_CAP_FULL_BYTES = 16 * 1024
export const DESIGN_HARD_CAP_BYTES = 24 * 1024
export const TRUNCATED_DESIGN_DRAFT_HEADING = '## 设计输出（截断稿 · 仅供回收）'
export const OVERSIZED_DESIGN_DRAFT_HEADING = '## 设计输出（未冻结超限回收稿 · 不可直接进设计审）'
export const DESIGN_ACCEPTANCE_MAX_CHARS = 140
export const DESIGN_IMPL_DETAIL_MIN_HITS = 3
export const DESIGN_SLOT_BLOAT_MIN_BYTES = 10 * 1024
export const DESIGN_SLOT_BLOAT_MAX_PCT = 45
export const DESIGN_BODY_SECTION_RE = /^(?:\d+[.、]\s*)?(?:详细契约与设计|详细契约|契约与设计|契约|详细设计|设计正文|design)(?:\s*[（(][^）)]*[）)])?$/iu
export const DESIGN_VERSION_LINE_RE = /^版本[:：]\s*[vV]\d+/u
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/u
const ATX_HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u
const RENDERER_SECTION_TITLES = new Set([
  '冻结施工规格',
  '摘要',
  '唯一推荐方案',
  '显式非目标',
  '单一校验边界',
  '变更锚点清单',
  '详细契约与设计',
  '验收标准',
  '关键决策',
  '可达风险',
  '未决问题',
  '待决策问题',
  '参考依据',
  '附录：已排除备选方案',
])
const FORBIDDEN_DESIGN_SECTION_RE = /(?:测试计划|闭合\s*e2e|\btest[\s_-]*plan\b)/iu
const DESIGN_MISSING_ACCEPTANCE_WARNING = 'DESIGN_MISSING_ACCEPTANCE: 缺少「### 验收标准」节（请补充 1–5 条可观测外部行为/边界不变量）'
// shortcut: heuristic lint thresholds for 16 KB design docs; tune with observed false-positive rates.
const DESIGN_MANIFEST_RESP_MAX_CHARS = 50
const DESIGN_MANIFEST_BULK_DELETE_MIN = 3
const DESIGN_DUP_SENTENCE_MIN_CHARS = 30
const DESIGN_DUP_PARAM_MIN_CHARS = 30
const DESIGN_LINT_MAX_PER_RULE = 3
const PATH_TOKEN_RE = /[A-Za-z0-9_.@/*-]+/gu
const TEST_FILE_MATCH_RE = /(?:^|\/)(?:__tests__\/[A-Za-z0-9_.*-]+|test_[A-Za-z0-9_-]+\.py|[A-Za-z0-9_.-]+\.(?:test|spec)\.[A-Za-z0-9]+)$/u
const TEST_FILE_EXEMPT_RE = /(?:harness|fixture|helper|mock|test-util|共享夹具|测试夹具)/iu
const REGEX_LITERAL_RE = /(?:^|[^A-Za-z0-9_.:/-])(\/(?!\*)(?:\\.|[^/\\\n])+\/[dgimsuvy]*)(?=$|[^A-Za-z0-9_./-])/gu
const REGEX_META_RE = /[\^$.*+?()[\]{}|\\]/u
const CHAINED_CALL_RE = /\.[A-Za-z_$][A-Za-z0-9_$]*\([^()\n]*\)\.[A-Za-z_$][A-Za-z0-9_$]*\(/gu
const TYPEOF_GUARD_RE = /\btypeof\s+(?:[A-Za-z_$][A-Za-z0-9_$.]*|\([A-Za-z_$][A-Za-z0-9_$.]*\))\s*(?:===|!==)\s*['"][A-Za-z]+['"]\s*(?:&&|\|\|)/gu
const MANIFEST_LINE_REF_RE = /(?::L?\d+(?:-\d+)?|#L\d+(?:-L?\d+)?|\bL\d+(?:[-–]\d+)?\b)/u
const LONG_PARAM_RE = /(?:\([^()\n]{28,}\)|\{[^{}\n]{28,}\})/gu
const MANIFEST_HEADING_RE = /change_manifest|变更(?:锚点)?清单/iu
const URL_RE = /https?:\/\//iu
const HAN_RE = /\p{Script=Han}/gu
const REFERENCES_HEADING_RE = /参考依据|\breferences\b/iu
const ALTERNATIVES_HEADING_RE = /附录.*备选|已排除备选|\balternatives\b/iu
const VALID_REF_URL_RE = /^https?:\/\//iu
const VALID_REF_DOC_EXT_RE = /\.(?:md|mdx|markdown|txt|rst|adoc|pdf|rfc)$/iu
const REF_EMPTY_PLACEHOLDER_RE = /^(?:（无）|\(none\)|-)$/iu
const REF_LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/u
const CJK_LEADING_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const APPENDIX_DECISION_RE = /(?:已采纳该方案|已采纳此方案|已采纳本方案|已采纳方案|偏离原计划|偏离计划|覆盖原计划|改按此方案|已决定采用|adopted decision|deviation from (?:the )?plan)/iu
const ALTERNATIVE_FIELDS = ['option', 'pros', 'cons', 'when_to_choose']

function formatForbiddenSectionWarning(rawTitle) {
  return `DESIGN_FORBIDDEN_SECTION: 检测到禁止章节标题「${rawTitle}」（请改用「验收标准（acceptance）」1–5 条可观测行为，不要在设计稿中写测试计划/用例表）`
}
const UNSAFE_PATH_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/u
const HEX_4_RE = /^[0-9a-fA-F]{4}$/u
const VALID_JSON_SINGLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't'])

/**
 * Validate an optional `outputPath` for `delegate_design`.
 */
export function validateDesignOutputPath(workspaceCwd, rawOutputPath) {
  if (rawOutputPath === undefined || rawOutputPath === null) {
    return { ok: true, target: null }
  }
  if (typeof rawOutputPath !== 'string' || UNSAFE_PATH_CONTROL_RE.test(rawOutputPath)) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'outputPath must be a single-line string without control characters' }
  }
  const trimmed = rawOutputPath.trim()
  if (!trimmed || rawOutputPath.length > DESIGN_OUTPUT_PATH_MAX_CHARS) {
    return { ok: false, code: 'INVALID_ARGS', reason: `outputPath must be a non-empty workspace-relative path (<= ${DESIGN_OUTPUT_PATH_MAX_CHARS} chars)` }
  }
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\') || isAbsolute(trimmed)) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'outputPath must be a workspace-relative path (not absolute or ~)' }
  }
  let workspaceReal
  let targetReal
  try {
    workspaceReal = resolveRealWithTail(workspaceCwd)
    targetReal = resolveRealWithTail(trimmed, { baseDir: workspaceReal })
  } catch (error) {
    return { ok: false, code: 'INVALID_ARGS', reason: `Invalid outputPath: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!targetReal || targetReal === workspaceReal || !isStrictlyInside(workspaceReal, targetReal, { allowSame: false })) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'outputPath must point to a file strictly inside the active session workspace' }
  }
  const rel = relative(workspaceReal, targetReal).split(sep).join('/')
  const segments = rel.split('/')
  if (segments.includes('.git')) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'outputPath must not target .git metadata' }
  }
  let sensitive
  try {
    sensitive = isSensitivePath(targetReal, workspaceReal, undefined, { allowSafeCredentialPaths: false })
  } catch {
    sensitive = true
  }
  if (sensitive) {
    return { ok: false, code: 'SENSITIVE_PATH', reason: 'outputPath hits sensitive path guard' }
  }
  return {
    ok: true,
    target: {
      outputPath: rel,
      targetReal,
      workspaceReal,
    },
  }
}

/**
 * Repair isolated unescaped backslashes inside JSON string literals (e.g. regex
 * tokens like `\d`, `\s`, `\.` written verbatim by a model inside a JSON string).
 * Does NOT attempt to close truncated JSON; callers must still `JSON.parse`
 * the output and fail closed on any remaining SyntaxError.
 */
export function repairIsolatedBackslashesInJson(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.includes('\\')) {
    return { repaired: rawJson, changed: false }
  }
  let out = ''
  let inString = false
  let changed = false
  for (let i = 0; i < rawJson.length; i++) {
    const ch = rawJson[i]
    if (!inString) {
      out += ch
      if (ch === '"') inString = true
      continue
    }
    if (ch === '"') {
      inString = false
      out += ch
      continue
    }
    if (ch === '\\') {
      const next = rawJson[i + 1]
      if (next === undefined) {
        out += ch
        continue
      }
      if (VALID_JSON_SINGLE_ESCAPES.has(next)) {
        out += ch + next
        i += 1
        continue
      }
      if (next === 'u' && HEX_4_RE.test(rawJson.slice(i + 2, i + 6))) {
        out += rawJson.slice(i, i + 6)
        i += 5
        continue
      }
      out += '\\\\'
      changed = true
      continue
    }
    out += ch
  }
  return { repaired: out, changed }
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ').trim()
}

function normalizeDuplicateHeadingKey(rawTitle) {
  return String(rawTitle ?? '')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase()
}

function normalizeSectionCollisionKey(rawTitle) {
  return normalizeDuplicateHeadingKey(rawTitle)
    .replace(/[（(][^）)]*[）)]\s*$/u, '')
    .trim()
}

function updateFenceState(line, fence) {
  if (!fence) {
    const open = FENCE_OPEN_RE.exec(line)
    if (open) return { char: open[1][0], length: open[1].length }
    return null
  }
  const closeRe = new RegExp(`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.length},}[ \t]*$`, 'u')
  return closeRe.test(line) ? null : fence
}

/**
 * Fence-aware normalization for the `design` Markdown body inside
 * `renderDesignMarkdown`:
 *  - Demotes `#` / `##` / `###` headings outside code fences to `####` so the
 *    rendered document keeps a single top-level `## 冻结施工规格` block.
 *  - Emits non-destructive warnings on headings that collide with renderer
 *    section titles or repeat under the same parent section (evaluated on the
 *    post-demotion heading level while preserving parenthetical qualifiers).
 *  - Never deletes body paragraphs or touches lines inside fenced code blocks.
 */
export function normalizeDesignBodyMarkdown(markdown) {
  if (typeof markdown !== 'string' || markdown === '') {
    return { markdown: '', warnings: [] }
  }
  const lines = markdown.replace(/\r\n/gu, '\n').split('\n')
  const out = []
  const warnings = []
  const seenWarnings = new Set()
  const addWarning = msg => {
    if (!seenWarnings.has(msg)) {
      seenWarnings.add(msg)
      warnings.push(msg)
    }
  }
  const stack = []
  const seenByParent = new Map()
  let fence = null

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence)
    if (fence || nextFence) {
      fence = nextFence
      out.push(line)
      continue
    }
    const match = ATX_HEADING_RE.exec(line)
    if (!match) {
      out.push(line)
      continue
    }
    const rawLevel = match[1].length
    const demotedLevel = rawLevel < 4 ? 4 : rawLevel
    const rawTitle = match[2].trim()
    const dupKey = normalizeDuplicateHeadingKey(rawTitle)
    const collisionKey = normalizeSectionCollisionKey(rawTitle)

    if (FORBIDDEN_DESIGN_SECTION_RE.test(rawTitle)) {
      addWarning(formatForbiddenSectionWarning(rawTitle))
    }
    if (RENDERER_SECTION_TITLES.has(collisionKey)) {
      addWarning(`DESIGN_HEADING_COLLISION: design 字段包含与渲染器标准节同名的标题「${rawTitle}」（已自动降级为 ####，未删除正文）`)
    }

    while (stack.length > 0 && stack[stack.length - 1].rawLevel >= rawLevel) {
      stack.pop()
    }
    const parentPath = stack.map(s => `${s.rawLevel}:${s.key}`).join('>')
    const bucketKey = `${parentPath}|${demotedLevel}`
    let siblings = seenByParent.get(bucketKey)
    if (!siblings) {
      siblings = new Set()
      seenByParent.set(bucketKey, siblings)
    }
    const isSameDemotedParent = stack.length > 0
      && stack[stack.length - 1].demotedLevel === demotedLevel
      && stack[stack.length - 1].key === dupKey
    if (siblings.has(dupKey) || isSameDemotedParent) {
      addWarning(`DESIGN_DUPLICATE_HEADING: design 字段在同一父节下出现重复标题「${rawTitle}」`)
    } else {
      siblings.add(dupKey)
    }
    stack.push({ rawLevel, demotedLevel, key: dupKey })

    out.push(`${'#'.repeat(demotedLevel)} ${rawTitle}`)
  }

  return { markdown: out.join('\n'), warnings }
}

/**
 * Compute UTF-8 byte breakdown per top-level `## ` / `### ` section outside
 * fenced code blocks (including nested `####+` headings and code blocks).
 */
export function computeDesignSectionBytes(markdown) {
  if (typeof markdown !== 'string' || markdown === '') {
    return { totalBytes: 0, sections: [] }
  }
  const text = markdown.replace(/\r\n/gu, '\n')
  const totalBytes = Buffer.byteLength(text, 'utf8')
  const lines = text.split('\n')
  const rawSections = []
  let current = null
  let fence = null

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence)
    if (fence || nextFence) {
      fence = nextFence
      if (current) current.lines.push(line)
      continue
    }
    const match = ATX_HEADING_RE.exec(line)
    if (match && (match[1].length === 2 || match[1].length === 3)) {
      if (current) rawSections.push(current)
      current = { title: match[2].trim(), lines: [line] }
      continue
    }
    if (current) current.lines.push(line)
  }
  if (current) rawSections.push(current)

  const sections = rawSections
    .map(sec => {
      const bytes = Buffer.byteLength(sec.lines.join('\n'), 'utf8')
      const pct = totalBytes > 0 ? Math.round((bytes / totalBytes) * 1000) / 10 : 0
      return { title: sec.title, bytes, pct }
    })
    .sort((a, b) => b.bytes - a.bytes)

  return { totalBytes, sections }
}

function formatTop3Sections(sectionBytes) {
  const top3 = Array.isArray(sectionBytes?.sections) ? sectionBytes.sections.slice(0, 3) : []
  if (top3.length === 0) return ''
  return top3.map(s => `「${s.title}」${s.bytes}B(${s.pct}%)`).join('、')
}

/**
 * Format the `DESIGN_OUTPUT_SOFT_CAP` warning with Top-3 section byte shares.
 */
export function formatSoftCapWarning(bytes, softCapBytes, sectionBytes) {
  const top3Text = formatTop3Sections(sectionBytes)
  if (top3Text === '') {
    return `DESIGN_OUTPUT_SOFT_CAP: 体积 ${bytes} bytes 超过软上限 ${softCapBytes} bytes（请精简重复内容或按 Stage 拆稿）`
  }
  return `DESIGN_OUTPUT_SOFT_CAP: 体积 ${bytes} bytes 超过软上限 ${softCapBytes} bytes（Top-3 分节：${top3Text}；请精简重复内容或按 Stage 拆稿）`
}

/**
 * Single-source mutually exclusive size-tier warning shared by
 * `inspectDesignMarkdown` (DSH) and `onAgyBeforeSettle` (agy).
 */
export function designSizeTierWarning(
  bytes,
  sectionBytes,
  {
    remindCapBytes = DESIGN_REMIND_CAP_BYTES,
    softCapBytes = DESIGN_SOFT_CAP_FULL_BYTES,
    hardCapBytes = DESIGN_HARD_CAP_BYTES,
  } = {},
) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null
  const top3Text = formatTop3Sections(sectionBytes)
  const top3Prefix = top3Text === '' ? '' : `Top-3 分节：${top3Text}；`
  if (Number.isFinite(hardCapBytes) && hardCapBytes > 0 && bytes > hardCapBytes) {
    return `DESIGN_OUTPUT_OVERSIZED: 体积 ${bytes} bytes 超过硬上限 ${hardCapBytes} bytes（${top3Prefix}未冻结超限回收稿，不得直接进设计审，请拆主题或压缩后重跑）`
  }
  if (Number.isFinite(softCapBytes) && softCapBytes > 0 && bytes > softCapBytes) {
    return formatSoftCapWarning(bytes, softCapBytes, sectionBytes)
  }
  if (Number.isFinite(remindCapBytes) && remindCapBytes > 0 && bytes > remindCapBytes) {
    return `DESIGN_OUTPUT_SIZE_REMIND: 体积 ${bytes} bytes 超过提醒线 ${remindCapBytes} bytes（${top3Prefix}建议收敛至目标区间或按主题拆分）`
  }
  return null
}

function splitMarkdownTableRow(line) {
  let trimmed = line.trim()
  if (!trimmed.startsWith('|')) return null
  trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const cells = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

function stripCellCodeTicks(cell) {
  return String(cell ?? '').trim().replace(/^`+|`+$/gu, '').trim()
}

function extractManifestRowsFromMarkdown(lines) {
  const rows = []
  let inManifest = false
  let fence = null
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence)
    if (fence || nextFence) {
      fence = nextFence
      continue
    }
    const heading = ATX_HEADING_RE.exec(line)
    if (heading && (heading[1].length === 2 || heading[1].length === 3)) {
      inManifest = MANIFEST_HEADING_RE.test(heading[2].trim())
      continue
    }
    if (!inManifest) continue
    const cells = splitMarkdownTableRow(line)
    if (!cells || cells.length < 4) continue
    if (cells.every(c => /^:?-{1,}:?$/u.test(c))) continue
    const first = stripCellCodeTicks(cells[0])
    if (cells[0] === '路径' || first.toLowerCase() === 'path') continue
    rows.push({
      path: first,
      action: stripCellCodeTicks(cells[1]).toLowerCase(),
      symbols: cells[2].trim(),
      resp: cells[3].trim(),
    })
  }
  return rows
}

function extractReferenceTargetFromLine(rawLine) {
  const itemMatch = REF_LIST_ITEM_RE.exec(rawLine)
  if (!itemMatch) return ''
  const body = itemMatch[1].trim()
  if (body === '' || REF_EMPTY_PLACEHOLDER_RE.test(body)) return ''
  const tickMatch = /^`([^`\n]+)`/u.exec(body)
  if (tickMatch) return tickMatch[1].trim()
  const linkMatch = /\[[^\]]*\]\(([^)\s]+)\)/u.exec(body)
  if (linkMatch) return linkMatch[1].trim()
  const angleUrlMatch = /<(https?:\/\/[^>\s]+)>/iu.exec(body)
  if (angleUrlMatch) return angleUrlMatch[1].trim()
  if (CJK_LEADING_RE.test(body)) return ''
  const token = body.split(/[\s：,，。;；]/u)[0].replace(/:+$/u, '')
  if (token !== '' && (token.includes('/') || token.includes('.'))) return token
  return ''
}

function isAllowedReferencePath(rawPath) {
  if (VALID_REF_URL_RE.test(rawPath)) return true
  const stripped = rawPath
    .replace(/#.*$/u, '')
    .replace(/:L?\d+(?:-L?\d+)?$/iu, '')
  return VALID_REF_DOC_EXT_RE.test(stripped)
}

function parseNonFenceSections(lines) {
  const sections = []
  let current = null
  let fence = null
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence)
    if (fence || nextFence) {
      fence = nextFence
      continue
    }
    const heading = ATX_HEADING_RE.exec(line)
    if (heading && (heading[1].length === 2 || heading[1].length === 3)) {
      if (current) sections.push(current)
      current = { idx: sections.length, title: heading[2].trim(), lines: [] }
      continue
    }
    if (current) current.lines.push(line)
  }
  if (current) sections.push(current)
  return sections
}

function previewSnippet(text) {
  const chars = Array.from(text)
  return chars.length > 48 ? `${chars.slice(0, 48).join('')}…` : text
}

function isAcceptanceHeading(rawTitle) {
  return normalizeSectionCollisionKey(rawTitle) === '验收标准' || /\bacceptance\b/iu.test(rawTitle)
}

function stripFencedCodeLines(rawText) {
  if (typeof rawText !== 'string' || rawText === '') return []
  const lines = rawText.replace(/\r\n/gu, '\n').split('\n')
  const out = []
  let fence = null
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence)
    if (fence || nextFence) {
      fence = nextFence
      continue
    }
    out.push(line)
  }
  return out
}

function extractAcceptanceItemsFromSections(sections) {
  const items = []
  for (const sec of sections) {
    if (!isAcceptanceHeading(sec.title)) continue
    let current = null
    for (const rawLine of sec.lines) {
      if (ATX_HEADING_RE.test(rawLine)) continue
      const itemMatch = REF_LIST_ITEM_RE.exec(rawLine)
      if (itemMatch) {
        if (current !== null) items.push(current)
        current = itemMatch[1].trim()
        continue
      }
      if (rawLine.trim() === '') {
        if (current !== null) {
          items.push(current)
          current = null
        }
        continue
      }
      if (current !== null && /^\s+/u.test(rawLine)) {
        current = `${current} ${rawLine.trim()}`
      }
    }
    if (current !== null) items.push(current)
  }
  return items
}

function selectDesignBodyLines(sections, structured) {
  if (typeof structured?.design === 'string') {
    return stripFencedCodeLines(structured.design)
  }
  const matched = sections.filter(sec => DESIGN_BODY_SECTION_RE.test(sec.title))
  const chosen = matched.length > 0
    ? matched
    : sections.filter(sec => (
      !MANIFEST_HEADING_RE.test(sec.title)
      && !isAcceptanceHeading(sec.title)
      && !REFERENCES_HEADING_RE.test(sec.title)
      && !ALTERNATIVES_HEADING_RE.test(sec.title)
      && normalizeSectionCollisionKey(sec.title) !== '冻结施工规格'
    ))
  return chosen.flatMap(sec => sec.lines)
}

/**
 * Lightweight redundancy and manifest lint for rendered or raw Markdown design
 * outputs. Never scans `design` body prose for `file:line` references.
 */
export function lintDesignRedundancy({ markdown, structured = null, sectionBytes = null } = {}) {
  const text = typeof markdown === 'string' ? markdown.replace(/\r\n/gu, '\n') : ''
  const lines = text === '' ? [] : text.split('\n')
  const warnings = []

  // Rule 1 & Rule 2 inspect change_manifest only (never design body prose).
  const manifestRows = Array.isArray(structured?.change_manifest)
    ? structured.change_manifest.map(item => ({
      path: stripCellCodeTicks(item?.path),
      action: stripCellCodeTicks(item?.action).toLowerCase(),
      resp: String(item?.responsibility ?? '').trim(),
    }))
    : extractManifestRowsFromMarkdown(lines)

  let verboseCount = 0
  const deleteCountsByDir = new Map()
  for (const row of manifestRows) {
    if (verboseCount < DESIGN_LINT_MAX_PER_RULE) {
      const respLen = Array.from(row.resp).length
      const tooLong = respLen > DESIGN_MANIFEST_RESP_MAX_CHARS
      const hasLineRef = MANIFEST_LINE_REF_RE.test(row.resp)
      if (tooLong || hasLineRef) {
        const reason = tooLong && hasLineRef
          ? `职责超 ${DESIGN_MANIFEST_RESP_MAX_CHARS} 字（${respLen}）且含行号引用`
          : (tooLong ? `职责超 ${DESIGN_MANIFEST_RESP_MAX_CHARS} 字（${respLen}）` : '职责含行号引用')
        warnings.push(`DESIGN_MANIFEST_VERBOSE: change_manifest 项「${row.path || '（空）'}」${reason}（请仅写一句职责，行号/签名放 design 正文）`)
        verboseCount += 1
      }
    }
    if (row.action === 'delete' && row.path !== '') {
      const normalizedPath = row.path.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
      const dir = posix.dirname(normalizedPath)
      deleteCountsByDir.set(dir, (deleteCountsByDir.get(dir) ?? 0) + 1)
    }
  }

  let bulkDeleteCount = 0
  for (const [dir, count] of deleteCountsByDir) {
    if (bulkDeleteCount >= DESIGN_LINT_MAX_PER_RULE) break
    if (count >= DESIGN_MANIFEST_BULK_DELETE_MIN) {
      warnings.push(`DESIGN_MANIFEST_BULK_DELETE: change_manifest 目录「${dir}」有 ${count} 条 delete 未合并（请合并为一条目录级或模式级描述）`)
      bulkDeleteCount += 1
    }
  }

  // Rule 3: cross-section duplicates outside fences (distinct ##/### sections).
  const sections = parseNonFenceSections(lines)
  const seenSentences = new Map()
  const seenParams = new Map()
  const emittedDupKeys = new Set()
  const emittedSentenceTexts = []
  let dupCount = 0

  for (const sec of sections) {
    if (dupCount >= DESIGN_LINT_MAX_PER_RULE) break
    for (const rawLine of sec.lines) {
      if (dupCount >= DESIGN_LINT_MAX_PER_RULE) break
      if (ATX_HEADING_RE.test(rawLine)) continue
      const stripped = rawLine
        .replace(/^\s*(?:[-*+]|\d+\.|>)\s+/u, '')
        .replace(/\*\*|__/gu, '')
      for (const part of stripped.split(/(?:[。！？；\n]+|\.\s+)/u)) {
        if (dupCount >= DESIGN_LINT_MAX_PER_RULE) break
        const norm = part.replace(/\s+/gu, ' ').trim()
        if (norm === '' || /^[\s|:-]+$/u.test(norm) || URL_RE.test(norm)) continue
        if (Array.from(norm).length < DESIGN_DUP_SENTENCE_MIN_CHARS) continue
        if (!(/\s/u.test(norm) || (norm.match(HAN_RE)?.length ?? 0) >= 6)) continue
        const prev = seenSentences.get(norm)
        if (!prev) {
          seenSentences.set(norm, sec)
        } else if (prev.idx !== sec.idx && !emittedDupKeys.has(norm)) {
          emittedDupKeys.add(norm)
          emittedSentenceTexts.push(norm)
          warnings.push(`DESIGN_CROSS_SECTION_DUP: 分节「${prev.title}」与「${sec.title}」存在重复内容「${previewSnippet(norm)}」（每事实只写一次）`)
          dupCount += 1
        }
      }
    }
  }

  for (const sec of sections) {
    if (dupCount >= DESIGN_LINT_MAX_PER_RULE) break
    for (const rawLine of sec.lines) {
      if (dupCount >= DESIGN_LINT_MAX_PER_RULE) break
      if (ATX_HEADING_RE.test(rawLine)) continue
      for (const match of rawLine.matchAll(LONG_PARAM_RE)) {
        if (dupCount >= DESIGN_LINT_MAX_PER_RULE) break
        const norm = match[0].replace(/\s+/gu, ' ').trim()
        if (Array.from(norm).length < DESIGN_DUP_PARAM_MIN_CHARS) continue
        if (!/[,:]/u.test(norm) || URL_RE.test(norm)) continue
        const prev = seenParams.get(norm)
        if (!prev) {
          seenParams.set(norm, sec)
        } else if (
          prev.idx !== sec.idx
          && !emittedDupKeys.has(norm)
          && !emittedSentenceTexts.some(sentence => sentence.includes(norm))
        ) {
          emittedDupKeys.add(norm)
          warnings.push(`DESIGN_CROSS_SECTION_DUP: 分节「${prev.title}」与「${sec.title}」存在重复内容「${previewSnippet(norm)}」（每事实只写一次）`)
          dupCount += 1
        }
      }
    }
  }

  // Rule 4: references should only contain external URLs or cross-doc paths.
  let refCount = 0
  const referenceTargets = Array.isArray(structured?.references)
    ? structured.references.map(r => String(r?.path ?? '').trim()).filter(p => p !== '')
    : sections
      .filter(sec => REFERENCES_HEADING_RE.test(sec.title))
      .flatMap(sec => sec.lines.map(extractReferenceTargetFromLine))
      .filter(p => p !== '')

  for (const rawPath of referenceTargets) {
    if (refCount >= DESIGN_LINT_MAX_PER_RULE) break
    if (!isAllowedReferencePath(rawPath)) {
      warnings.push(`DESIGN_REFERENCES_MISPLACED: references 项「${rawPath}」疑似仓内代码或非跨文档路径（references 仅列外部 URL 或 .md 等跨文档依据，代码锚点请放 change_manifest 或 design 正文）`)
      refCount += 1
    }
  }

  // Rule 5: appendix alternatives must not hide adopted decisions or deviations from plan.
  let decisionInAppendixCount = 0
  if (Array.isArray(structured?.alternatives)) {
    for (const alt of structured.alternatives) {
      if (decisionInAppendixCount >= DESIGN_LINT_MAX_PER_RULE) break
      let hitText = ''
      for (const field of ALTERNATIVE_FIELDS) {
        const value = String(alt?.[field] ?? '').trim()
        if (value !== '' && APPENDIX_DECISION_RE.test(value)) {
          hitText = value
          break
        }
      }
      if (hitText !== '') {
        warnings.push(`DESIGN_DECISION_IN_APPENDIX: 附录备选方案包含疑似已采纳或偏离原计划的决定「${previewSnippet(hitText)}」（偏离/权衡决定必须放「关键决策（decisions）」，禁止藏进附录）`)
        decisionInAppendixCount += 1
      }
    }
  } else {
    for (const sec of sections) {
      if (decisionInAppendixCount >= DESIGN_LINT_MAX_PER_RULE) break
      if (!ALTERNATIVES_HEADING_RE.test(sec.title)) continue
      for (const rawLine of sec.lines) {
        if (decisionInAppendixCount >= DESIGN_LINT_MAX_PER_RULE) break
        if (ATX_HEADING_RE.test(rawLine)) continue
        const cleaned = rawLine.replace(/^\s*(?:[-*+]|\d+\.|>)\s+/u, '').trim()
        if (cleaned !== '' && APPENDIX_DECISION_RE.test(cleaned)) {
          warnings.push(`DESIGN_DECISION_IN_APPENDIX: 附录备选方案包含疑似已采纳或偏离原计划的决定「${previewSnippet(cleaned)}」（偏离/权衡决定必须放「关键决策（decisions）」，禁止藏进附录）`)
          decisionInAppendixCount += 1
        }
      }
    }
  }

  // Rule 6: DESIGN_ACCEPTANCE_VERBOSE (> 140 chars per acceptance item).
  let acceptanceVerboseCount = 0
  const acceptanceItems = Array.isArray(structured?.acceptance)
    ? structured.acceptance.map(item => String(item ?? '').trim())
    : extractAcceptanceItemsFromSections(sections)
  for (const item of acceptanceItems) {
    if (acceptanceVerboseCount >= DESIGN_LINT_MAX_PER_RULE) break
    if (item === '' || REF_EMPTY_PLACEHOLDER_RE.test(item)) continue
    const len = Array.from(item).length
    if (len > DESIGN_ACCEPTANCE_MAX_CHARS) {
      warnings.push(`DESIGN_ACCEPTANCE_VERBOSE: 验收标准条「${previewSnippet(item)}」超 ${DESIGN_ACCEPTANCE_MAX_CHARS} 字（${len}）（请精简为可观测外部行为或边界不变量）`)
      acceptanceVerboseCount += 1
    }
  }

  // Rule 7: DESIGN_TEST_FILE_LEAK across manifestRows[].path and non-fence design body.
  const bodyLines = selectDesignBodyLines(sections, structured)
  const seenTestFiles = new Set()
  let testLeakCount = 0
  const pushTestLeak = token => {
    if (testLeakCount >= DESIGN_LINT_MAX_PER_RULE || seenTestFiles.has(token)) return
    seenTestFiles.add(token)
    warnings.push(`DESIGN_TEST_FILE_LEAK: 检测到测试文件路径「${token}」（设计稿仅锁外部行为验收标准，请勿列出具体测试文件；共享夹具/harness/mock 可豁免）`)
    testLeakCount += 1
  }
  for (const row of manifestRows) {
    if (testLeakCount >= DESIGN_LINT_MAX_PER_RULE) break
    if (row.path === '' || TEST_FILE_EXEMPT_RE.test(row.path) || TEST_FILE_EXEMPT_RE.test(row.resp) || URL_RE.test(row.path) || URL_RE.test(row.resp)) continue
    for (const m of row.path.matchAll(PATH_TOKEN_RE)) {
      if (testLeakCount >= DESIGN_LINT_MAX_PER_RULE) break
      const token = m[0].replace(/\.+$/u, '')
      if (TEST_FILE_MATCH_RE.test(token)) pushTestLeak(token)
    }
  }
  for (const rawLine of bodyLines) {
    if (testLeakCount >= DESIGN_LINT_MAX_PER_RULE) break
    if (ATX_HEADING_RE.test(rawLine) || TEST_FILE_EXEMPT_RE.test(rawLine) || URL_RE.test(rawLine)) continue
    for (const m of rawLine.matchAll(PATH_TOKEN_RE)) {
      if (testLeakCount >= DESIGN_LINT_MAX_PER_RULE) break
      const token = m[0].replace(/\.+$/u, '')
      if (TEST_FILE_EXEMPT_RE.test(token)) continue
      if (TEST_FILE_MATCH_RE.test(token)) pushTestLeak(token)
    }
  }

  // Rule 8: DESIGN_IMPL_DETAIL_SMELL (>= 3 hits in non-fence design body; keeps inline backticks).
  const implHits = []
  for (const rawLine of bodyLines) {
    if (ATX_HEADING_RE.test(rawLine)) continue
    const scanLine = rawLine.replace(/https?:\/\/\S+/giu, ' ')
    for (const m of scanLine.matchAll(REGEX_LITERAL_RE)) {
      const lit = m[1]
      const body = lit.slice(1, lit.lastIndexOf('/'))
      if (body !== '' && REGEX_META_RE.test(body)) implHits.push(lit)
    }
    for (const m of scanLine.matchAll(CHAINED_CALL_RE)) {
      implHits.push(m[0])
    }
    for (const m of scanLine.matchAll(TYPEOF_GUARD_RE)) {
      implHits.push(m[0].trim())
    }
  }
  if (implHits.length >= DESIGN_IMPL_DETAIL_MIN_HITS) {
    const samples = implHits.slice(0, 3).map(previewSnippet).join('、')
    warnings.push(`DESIGN_IMPL_DETAIL_SMELL: design 正文检测到 ${implHits.length} 处疑似实现层细节（样例：${samples}；请上收至契约/签名/不变量层）`)
  }

  // Rule 9: DESIGN_SLOT_BLOAT (only when totalBytes > 10 KiB and a body section exists).
  const effectiveSectionBytes = sectionBytes && typeof sectionBytes === 'object'
    ? sectionBytes
    : computeDesignSectionBytes(text)
  const totalBytes = effectiveSectionBytes.totalBytes ?? 0
  const allByteSections = Array.isArray(effectiveSectionBytes.sections) ? effectiveSectionBytes.sections : []
  const hasBodySection = allByteSections.some(sec => DESIGN_BODY_SECTION_RE.test(sec.title))
  if (totalBytes > DESIGN_SLOT_BLOAT_MIN_BYTES && hasBodySection) {
    const nonBodySections = allByteSections.filter(sec => (
      !DESIGN_BODY_SECTION_RE.test(sec.title)
      && normalizeSectionCollisionKey(sec.title) !== '冻结施工规格'
    ))
    const nonBodyBytes = nonBodySections.reduce((sum, sec) => sum + (sec.bytes ?? 0), 0)
    const pct = totalBytes > 0 ? Math.round((nonBodyBytes / totalBytes) * 1000) / 10 : 0
    if (nonBodyBytes / totalBytes > DESIGN_SLOT_BLOAT_MAX_PCT / 100) {
      const top2 = nonBodySections
        .slice(0, 2)
        .map(s => `「${s.title}」${s.bytes}B(${s.pct}%)`)
        .join('、')
      warnings.push(`DESIGN_SLOT_BLOAT: 非正文槽位占比 ${pct}%（${nonBodyBytes}B/${totalBytes}B > ${DESIGN_SLOT_BLOAT_MAX_PCT}%；Top-2：${top2}；请压缩非核心槽位）`)
    }
  }

  return warnings
}

/**
 * Read-only, fence-aware static inspector for raw Markdown design outputs
 * (used on the DSH path before/after atomic write). Never mutates content.
 */
export function inspectDesignMarkdown(
  markdown,
  {
    remindCapBytes = DESIGN_REMIND_CAP_BYTES,
    softCapBytes = DESIGN_SOFT_CAP_FULL_BYTES,
    hardCapBytes = DESIGN_HARD_CAP_BYTES,
  } = {},
) {
  const text = typeof markdown === 'string' ? markdown : ''
  const bytes = Buffer.byteLength(text, 'utf8')
  const lines = text.replace(/\r\n/gu, '\n').split('\n')
  const firstNonEmpty = lines.find(l => l.trim() !== '') ?? ''
  const hasVersionHeader = DESIGN_VERSION_LINE_RE.test(firstNonEmpty.trim())

  const warnings = []
  const seenWarnings = new Set()
  const addWarning = msg => {
    if (!seenWarnings.has(msg)) {
      seenWarnings.add(msg)
      warnings.push(msg)
    }
  }

  const stack = []
  const seenByParent = new Map()
  let frozenBlockCount = 0
  let hasAcceptanceSection = false
  let fence = null

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence)
    if (fence || nextFence) {
      fence = nextFence
      continue
    }
    const match = ATX_HEADING_RE.exec(line)
    if (!match) continue
    const level = match[1].length
    const rawTitle = match[2].trim()
    const dupKey = normalizeDuplicateHeadingKey(rawTitle)
    const collisionKey = normalizeSectionCollisionKey(rawTitle)
    const isTopFrozenHeading = level === 2 && collisionKey === '冻结施工规格'

    if (isTopFrozenHeading) {
      frozenBlockCount += 1
    }
    if (collisionKey === '验收标准') {
      hasAcceptanceSection = true
    }
    if (FORBIDDEN_DESIGN_SECTION_RE.test(rawTitle)) {
      addWarning(formatForbiddenSectionWarning(rawTitle))
    }

    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop()
    }
    // Kept on raw heading levels: the DSH path writes Markdown verbatim (no
    // demotion), so nested headings with the same title are legitimate.
    const parentPath = stack.map(s => `${s.level}:${s.key}`).join('>')
    const bucketKey = `${parentPath}|${level}`
    let siblings = seenByParent.get(bucketKey)
    if (!siblings) {
      siblings = new Set()
      seenByParent.set(bucketKey, siblings)
    }
    if (siblings.has(dupKey)) {
      if (!isTopFrozenHeading) {
        addWarning(`同父节下存在重复标题「${rawTitle}」`)
      }
    } else {
      siblings.add(dupKey)
    }
    stack.push({ level, key: dupKey })
  }

  if (frozenBlockCount > 1) {
    addWarning(`检测到 ${frozenBlockCount} 个顶层「## 冻结施工规格」块（应唯一）`)
  }
  if (text.trim() !== '' && !hasAcceptanceSection) {
    addWarning(DESIGN_MISSING_ACCEPTANCE_WARNING)
  }
  const sectionBytes = computeDesignSectionBytes(text)
  const oversized = Number.isFinite(hardCapBytes) && hardCapBytes > 0 && bytes > hardCapBytes
  const tierWarning = designSizeTierWarning(bytes, sectionBytes, { remindCapBytes, softCapBytes, hardCapBytes })
  if (tierWarning) {
    addWarning(tierWarning)
  }
  for (const w of lintDesignRedundancy({ markdown: text, sectionBytes })) {
    addWarning(w)
  }

  return { hasVersionHeader, bytes, warnings, sectionBytes, oversized }
}

/**
 * Deterministically render a validated `design.schema.json` object into a
 * structured `design.md` document.
 */
export function renderDesignMarkdown(value, { version = 1, frozenAt } = {}) {
  const sections = []
  const lines = []
  const versionNum = Number.isInteger(version) && version >= 1 ? version : 1
  const frozenStamp = typeof frozenAt === 'string' && frozenAt.trim() !== '' ? frozenAt.trim() : new Date().toISOString()
  lines.push(`版本: v${versionNum}｜冻结时间: ${frozenStamp}`, '')
  const title = typeof value?.title === 'string' && value.title.trim() !== '' ? value.title.trim() : 'Design Proposal'
  lines.push(`# ${title}`, '')
  lines.push('## 冻结施工规格', '')
  sections.push('冻结施工规格')

  if (typeof value?.summary === 'string' && value.summary.trim() !== '') {
    lines.push('### 摘要', '', value.summary.trim(), '')
    sections.push('摘要')
  }
  if (typeof value?.recommendation === 'string' && value.recommendation.trim() !== '') {
    lines.push('### 唯一推荐方案', '', value.recommendation.trim(), '')
    sections.push('唯一推荐方案')
  }

  lines.push('### 显式非目标（non_goals）', '')
  sections.push('显式非目标（non_goals）')
  const nonGoals = Array.isArray(value?.non_goals) ? value.non_goals : []
  if (nonGoals.length === 0) lines.push('- （无）', '')
  else {
    for (const item of nonGoals) lines.push(`- ${String(item).trim()}`)
    lines.push('')
  }

  if (typeof value?.validation_boundary === 'string' && value.validation_boundary.trim() !== '') {
    lines.push('### 单一校验边界（validation_boundary）', '', value.validation_boundary.trim(), '')
    sections.push('单一校验边界（validation_boundary）')
  }

  lines.push('### 变更锚点清单（change_manifest）', '')
  sections.push('变更锚点清单（change_manifest）')
  const manifest = Array.isArray(value?.change_manifest) ? value.change_manifest : []
  if (manifest.length === 0) {
    lines.push('（无）', '')
  } else {
    lines.push('| 路径 | 动作 | 符号 | 职责 |')
    lines.push('| --- | --- | --- | --- |')
    for (const item of manifest) {
      lines.push(`| \`${escapeCell(item?.path)}\` | ${escapeCell(item?.action)} | ${escapeCell(item?.symbols)} | ${escapeCell(item?.responsibility)} |`)
    }
    lines.push('')
  }

  const renderWarnings = []
  if (typeof value?.design === 'string' && value.design.trim() !== '') {
    const normalized = normalizeDesignBodyMarkdown(value.design.trim())
    lines.push('### 详细契约与设计', '', normalized.markdown, '')
    sections.push('详细契约与设计')
    for (const w of normalized.warnings) renderWarnings.push(w)
  }

  lines.push('### 验收标准（acceptance）', '')
  sections.push('验收标准（acceptance）')
  const acceptance = Array.isArray(value?.acceptance) ? value.acceptance : []
  if (acceptance.length === 0) lines.push('- （无）', '')
  else {
    for (const item of acceptance) lines.push(`- ${String(item).trim()}`)
    lines.push('')
  }

  const decisions = Array.isArray(value?.decisions) ? value.decisions : []
  if (decisions.length > 0) {
    lines.push('### 关键决策（decisions）', '')
    sections.push('关键决策（decisions）')
    for (const d of decisions) {
      lines.push(`- **${String(d?.decision ?? '').trim()}**：${String(d?.rationale ?? '').trim()}`)
    }
    lines.push('')
  }

  const risks = Array.isArray(value?.risks) ? value.risks : []
  if (risks.length > 0) {
    lines.push('### 可达风险（risks）', '')
    sections.push('可达风险（risks）')
    for (const r of risks) {
      lines.push(`- **${String(r?.risk ?? '').trim()}**（影响：${String(r?.impact ?? '').trim()}；缓解：${String(r?.mitigation ?? '').trim()}）`)
    }
    lines.push('')
  }

  const openQuestions = Array.isArray(value?.open_questions) ? value.open_questions : []
  lines.push('### 未决问题（open_questions）', '')
  sections.push('未决问题（open_questions）')
  if (openQuestions.length === 0) {
    lines.push('- （无）', '')
  } else {
    for (const q of openQuestions) lines.push(`- ${String(q).trim()}`)
    lines.push('')
  }

  const blocked = Array.isArray(value?.blockedQuestions) ? value.blockedQuestions : []
  if (blocked.length > 0) {
    lines.push('### 待决策问题（blockedQuestions）', '')
    sections.push('待决策问题（blockedQuestions）')
    for (const b of blocked) {
      const opts = Array.isArray(b?.options) && b.options.length > 0 ? `（选项：${b.options.join(' / ')}）` : ''
      const def = typeof b?.default === 'string' && b.default.trim() !== '' ? ` [默认：${b.default.trim()}]` : ''
      lines.push(`- ${String(b?.question ?? '').trim()}${opts}${def}`)
    }
    lines.push('')
  }

  const refs = Array.isArray(value?.references) ? value.references : []
  if (refs.length > 0) {
    lines.push('### 参考依据（references）', '')
    sections.push('参考依据（references）')
    for (const ref of refs) {
      lines.push(`- \`${String(ref?.path ?? '').trim()}\`：${String(ref?.why ?? '').trim()}`)
    }
    lines.push('')
  }

  const alternatives = Array.isArray(value?.alternatives) ? value.alternatives : []
  if (alternatives.length > 0) {
    lines.push('## 附录：已排除备选方案（施工忽略，严禁实现）', '')
    sections.push('附录：已排除备选方案')
    for (const alt of alternatives) {
      lines.push(`- **${String(alt?.option ?? '').trim()}**：优点：${String(alt?.pros ?? '').trim()}；缺点：${String(alt?.cons ?? '').trim()}；适用场景：${String(alt?.when_to_choose ?? '').trim()}`)
    }
    lines.push('')
  }

  const markdown = `${lines.join('\n').trimEnd()}\n`
  const sectionBytes = computeDesignSectionBytes(markdown)
  const seenWarnings = new Set(renderWarnings)
  for (const w of lintDesignRedundancy({ markdown, structured: value, sectionBytes })) {
    if (!seenWarnings.has(w)) {
      seenWarnings.add(w)
      renderWarnings.push(w)
    }
  }

  return {
    markdown,
    sections,
    truncatedFields: [],
    warnings: renderWarnings,
    templateVersion: DESIGN_RENDER_TEMPLATE_VERSION,
    sectionBytes,
  }
}

/**
 * Render the raw (truncated) model output as a recoverable draft on disk when
 * the structured design payload failed to parse or validate
 * (`DESIGN_OUTPUT_TRUNCATED`). The banner makes the file unusable as a frozen
 * design on purpose: the recovered text must never enter a design review.
 * Returns `null` when there is no raw content to salvage.
 */
const MAX_TRUNCATED_DESIGN_DRAFT_BYTES = 256 * 1024

function truncateUtf8ByBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  let out = ''
  let used = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return { text: out, truncated: true }
}

export function renderTruncatedDesignDraft(rawText, { sourceBytes, source } = {}) {
  if (typeof rawText !== 'string' || rawText.trim() === '') return null
  const { text, truncated } = truncateUtf8ByBytes(rawText, MAX_TRUNCATED_DESIGN_DRAFT_BYTES)
  const sourceLabel = typeof source === 'string' && source !== '' ? source : 'text'
  const sourceSuffix = Number.isFinite(sourceBytes) ? `（${Math.max(0, Math.floor(sourceBytes))} 字节）` : ''
  const header = [
    TRUNCATED_DESIGN_DRAFT_HEADING,
    '',
    '> DESIGN_OUTPUT_TRUNCATED：结构化输出解析或形状校验失败；本文件是原始输出的回收稿，**不能作为冻结设计**，不得进入设计审或施工。请重跑 `delegate_design(outputPath=…)` 获取完整稿后再送审。',
    `> 来源：${sourceLabel}${sourceSuffix}`,
    '',
    '---',
    '',
    '',
  ].join('\n')
  return `${header}${text}${truncated ? '\n…[已截断]\n' : '\n'}`
}

/**
 * Wrap an oversized (> 24 KiB) design draft with the non-frozen salvage banner
 * so it can be recovered without entering design review directly.
 */
export function renderOversizedDesignDraft(content, { bytes, hardCapBytes = DESIGN_HARD_CAP_BYTES, sectionBytes = null } = {}) {
  if (typeof content !== 'string' || content.trim() === '') return null
  const { text, truncated } = truncateUtf8ByBytes(content, MAX_TRUNCATED_DESIGN_DRAFT_BYTES)
  const resolvedBytes = Number.isFinite(bytes) ? Math.max(0, Math.floor(bytes)) : Buffer.byteLength(content, 'utf8')
  const top3Text = formatTop3Sections(sectionBytes)
  const header = [
    OVERSIZED_DESIGN_DRAFT_HEADING,
    '',
    `> DESIGN_OUTPUT_OVERSIZED：体积 ${resolvedBytes} bytes 超过硬上限 ${hardCapBytes} bytes；本文件是**未冻结超限回收稿**，**不可直接进设计审**或施工。请拆主题或压缩精简后，携带首行版本头重新运行 \`delegate_design(outputPath=…)\`。`,
    ...(top3Text !== '' ? [`> Top-3 分节：${top3Text}`] : []),
    '',
    '---',
    '',
    '',
  ].join('\n')
  return `${header}${text}${truncated ? '\n…[已截断]\n' : '\n'}`
}

/**
 * Identify whether a Markdown file on disk is a non-frozen salvage draft
 * (truncated or oversized) by matching its first non-empty line (after BOM).
 */
export function isSalvageDesignDraft(text) {
  if (typeof text !== 'string' || text === '') return false
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const firstNonEmpty = withoutBom.replace(/\r\n/gu, '\n').split('\n').find(l => l.trim() !== '')
  if (firstNonEmpty === undefined) return false
  const heading = firstNonEmpty.trim()
  return heading === TRUNCATED_DESIGN_DRAFT_HEADING || heading === OVERSIZED_DESIGN_DRAFT_HEADING
}

const MANIFEST_GLOB_OR_PATTERN_RE = /[*?[\]{}<>\s]/u
const BACKTICK_SYMBOL_RE = /`([A-Za-z_$][A-Za-z0-9_$]{2,80})`/gu
const NEW_SYMBOL_HINT_RE = /(?:新增|新建|\bnew\b|\badd(?:ed)?\b|\bcreate(?:d)?\b)/iu
const MANIFEST_CHECK_MAX_BYTES = 2 * 1024 * 1024
const MANIFEST_NON_SYMBOL_WORDS = new Set([
  'modify', 'create', 'delete', 'verify_only', 'true', 'false', 'null', 'undefined',
  'string', 'number', 'boolean', 'object', 'array', 'async', 'await', 'return', 'export', 'import',
])

function extractCheckableSymbols(symbolsCell) {
  if (typeof symbolsCell !== 'string' || symbolsCell.trim() === '') return []
  const out = []
  const seen = new Set()
  for (const match of symbolsCell.matchAll(BACKTICK_SYMBOL_RE)) {
    const sym = match[1]
    if (MANIFEST_NON_SYMBOL_WORDS.has(sym.toLowerCase()) || seen.has(sym)) continue
    // Skip symbols explicitly annotated right next to them as newly introduced.
    const around = symbolsCell.slice(Math.max(0, match.index - 16), Math.min(symbolsCell.length, match.index + match[0].length + 18))
    if (NEW_SYMBOL_HINT_RE.test(around)) continue
    seen.add(sym)
    out.push(sym)
  }
  return out
}

/**
 * Deterministic host-side precheck (A3) against `change_manifest`:
 *  - `modify` / `delete` / `verify_only` concrete file paths MUST exist on disk
 *    (`DESIGN_MANIFEST_PATH_MISSING`, blocking).
 *  - Backticked symbols declared on `delete` / `verify_only` files MUST exist
 *    in the file (`DESIGN_MANIFEST_SYMBOL_MISSING`, blocking).
 *  - Backticked symbols on `modify` files (excluding newly-annotated ones) are
 *    emitted as non-blocking `DESIGN_MANIFEST_SYMBOL_UNVERIFIED` warnings so
 *    newly added helpers on existing files never false-block design review.
 *  - `create` paths that already exist emit a non-blocking warning.
 */
export function verifyDesignManifestAnchors(workspaceReal, { markdown = '', structured = null } = {}) {
  if (typeof workspaceReal !== 'string' || workspaceReal.trim() === '') {
    return { ok: true, blocking: [], warnings: [] }
  }
  let wsReal
  try {
    wsReal = resolveRealWithTail(workspaceReal)
  } catch {
    return { ok: true, blocking: [], warnings: [] }
  }
  const text = typeof markdown === 'string' ? markdown.replace(/\r\n/gu, '\n') : ''
  const lines = text === '' ? [] : text.split('\n')
  const manifestRows = Array.isArray(structured?.change_manifest)
    ? structured.change_manifest.map(item => ({
        path: stripCellCodeTicks(item?.path),
        action: stripCellCodeTicks(item?.action).toLowerCase(),
        symbols: String(item?.symbols ?? '').trim(),
      }))
    : extractManifestRowsFromMarkdown(lines)

  const blocking = []
  const warnings = []
  if (manifestRows.length === 0) return { ok: true, blocking, warnings }

  let pack = null
  try {
    pack = loadRulePack()
  } catch {
    // Fail-closed: if sensitivity rules cannot be loaded, never stat/read workspace files.
    return { ok: true, blocking, warnings }
  }

  const fileTextCache = new Map()
  for (const row of manifestRows) {
    const rawPath = row.path.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
    if (rawPath === '' || MANIFEST_GLOB_OR_PATTERN_RE.test(rawPath) || isAbsolute(rawPath)) continue
    if (!['modify', 'delete', 'verify_only', 'create'].includes(row.action)) continue
    let targetReal
    try {
      targetReal = resolveRealWithTail(rawPath, { baseDir: wsReal })
    } catch {
      continue
    }
    if (!targetReal || !isStrictlyInside(wsReal, targetReal, { allowSame: false })) continue
    const relSegments = relative(wsReal, targetReal).split(sep)
    if (relSegments.includes('.git')) continue
    let sensitive = true
    try {
      sensitive = isSensitivePath(rawPath, wsReal, pack, { allowSafeCredentialPaths: false })
        || isSensitivePath(targetReal, wsReal, pack, { allowSafeCredentialPaths: false })
    } catch {
      sensitive = true
    }
    if (sensitive) continue
    let st = null
    try {
      st = statSync(targetReal)
    } catch (error) {
      if (error?.code !== 'ENOENT') continue
    }
    if (row.action === 'create') {
      if (st !== null) {
        warnings.push(`DESIGN_MANIFEST_CREATE_EXISTS: change_manifest 声明 create 的路径「${rawPath}」已存在于磁盘`)
      }
      continue
    }
    if (st === null) {
      blocking.push(`DESIGN_MANIFEST_PATH_MISSING: change_manifest 声明 ${row.action} 的路径「${rawPath}」在工作区中不存在`)
      continue
    }
    if (!st.isFile() || st.size > MANIFEST_CHECK_MAX_BYTES) continue
    const symbols = extractCheckableSymbols(row.symbols)
    if (symbols.length === 0) continue
    let content = fileTextCache.get(targetReal)
    if (content === undefined) {
      try {
        content = readFileSync(targetReal, 'utf8')
      } catch {
        content = null
      }
      fileTextCache.set(targetReal, content)
    }
    if (typeof content !== 'string') continue
    for (const sym of symbols) {
      if (!content.includes(sym)) {
        if (row.action === 'verify_only' || row.action === 'delete') {
          blocking.push(`DESIGN_MANIFEST_SYMBOL_MISSING: ${row.action} 目标「${rawPath}」中未找到声明符号 \`${sym}\``)
        } else {
          warnings.push(`DESIGN_MANIFEST_SYMBOL_UNVERIFIED: modify 目标「${rawPath}」中未找到既有符号 \`${sym}\`（若为新增符号请标注“新增”）`)
        }
      }
    }
  }
  return { ok: blocking.length === 0, blocking, warnings }
}

/**
 * Guard and atomically write a rendered `design.md` file on behalf of the Host.
 * Enforces `write-guard.js`, forbids known `[REDACTED:<Rule>]` markers, re-verifies
 * symlink containment, enforces `EEXIST` on round 1 when content differs (unless
 * `archiveExisting: true` rotates the prior version to `<stem>.vN<ext>`), and
 * uses temp-file + atomic rename.
 */
function pickArchivePath(targetReal, existingContent) {
  const dir = dirname(targetReal)
  const ext = extname(targetReal)
  const stem = basename(targetReal, ext)
  const firstNonEmpty = String(existingContent ?? '').replace(/\r\n/gu, '\n').split('\n').find(l => l.trim() !== '') ?? ''
  const vMatch = /^版本[:：]\s*[vV](\d+)/u.exec(firstNonEmpty.trim())
  const startVersion = vMatch ? Math.max(1, Number(vMatch[1])) : 1
  for (let n = startVersion; n < startVersion + 99; n++) {
    const candidate = join(dir, `${stem}.v${n}${ext}`)
    try {
      statSync(candidate)
    } catch (error) {
      if (error?.code === 'ENOENT') return candidate
      return null
    }
  }
  return null
}

export function writeDesignFileAtomically({ targetReal, workspaceReal, outputPath, content, allowOverwrite = false, archiveExisting = false, renameFile = renameSync }) {
  if (typeof content !== 'string' || content.trim() === '') {
    return { ok: false, code: 'DESIGN_OUTPUT_EMPTY', reason: '设计产出内容为空，拒绝落盘' }
  }
  let pack
  try {
    pack = loadRulePack()
  } catch (error) {
    return {
      ok: false,
      code: 'DESIGN_WRITE_GUARD_BLOCKED',
      reason: `无法加载写守卫脱敏规则，按 fail-closed 拒绝落盘：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const redactedRule = findKnownRedactedMarker(content, pack)
  if (redactedRule) {
    return {
      ok: false,
      code: 'DESIGN_WRITE_GUARD_BLOCKED',
      reason: `设计产出包含 [REDACTED:${redactedRule}] 脱敏标记，禁止写入磁盘`,
    }
  }
  const guardReason = checkWritePayload(
    {
      name: 'write',
      arguments: { file_path: targetReal, content },
      agent: { session: { header: { cwd: workspaceReal } } },
    },
    pack,
  )
  if (guardReason) {
    return { ok: false, code: 'DESIGN_WRITE_GUARD_BLOCKED', reason: guardReason }
  }

  // Re-verify symlink containment immediately before writing.
  let currentReal
  try {
    currentReal = resolveRealWithTail(outputPath, { baseDir: workspaceReal })
  } catch (error) {
    return { ok: false, code: 'INVALID_ARGS', reason: `outputPath 校验失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!currentReal || currentReal !== targetReal || !isStrictlyInside(workspaceReal, currentReal, { allowSame: false })) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'outputPath 路径在写前发生变化或逃逸工作区，拒绝落盘' }
  }

  const bytes = Buffer.byteLength(content, 'utf8')
  let exists = false
  try {
    const st = statSync(targetReal)
    if (!st.isFile()) {
      return { ok: false, code: 'EEXIST', reason: `outputPath (${outputPath}) 已存在且不是普通文件，拒绝覆盖` }
    }
    exists = true
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { ok: false, code: 'WRITE_FAILED', reason: `无法检查 outputPath (${outputPath})：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  let archiveReal = null
  let archivedTo = null
  if (exists && !allowOverwrite) {
    let existing = null
    try {
      existing = readFileSync(targetReal, 'utf8')
      if (existing === content) {
        return { ok: true, outputPath, bytes, unchanged: true }
      }
    } catch { /* fall through to EEXIST */ }
    if (archiveExisting === true && existing !== null) {
      archiveReal = pickArchivePath(targetReal, existing)
      if (!archiveReal) {
        return {
          ok: false,
          code: 'WRITE_FAILED',
          reason: `无法为既有设计稿 ${outputPath} 分配归档路径`,
        }
      }
    } else {
      return {
        ok: false,
        code: 'EEXIST',
        reason: `outputPath (${outputPath}) 已存在不同内容，首轮设计拒绝静默覆盖（EEXIST）；请传 archiveExisting: true 自动归档旧版，或更换路径后重试`,
      }
    }
  }

  const parentDir = dirname(targetReal)
  const tmpPath = join(parentDir, `.easydev-design-tmp-${process.pid}-${randomUUID()}`)
  try {
    mkdirSync(parentDir, { recursive: true })
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  } catch (error) {
    try { rmSync(tmpPath, { force: true }) } catch { /* best-effort */ }
    return {
      ok: false,
      code: 'WRITE_FAILED',
      reason: `设计稿临时文件写入失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }

  if (archiveReal !== null) {
    try {
      renameFile(targetReal, archiveReal)
      archivedTo = relative(workspaceReal, archiveReal).split(sep).join('/')
    } catch (error) {
      try { rmSync(tmpPath, { force: true }) } catch { /* best-effort */ }
      return {
        ok: false,
        code: 'WRITE_FAILED',
        reason: `归档既有设计稿失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  try {
    renameFile(tmpPath, targetReal)
    return { ok: true, outputPath, bytes, ...(archivedTo ? { archivedTo } : {}) }
  } catch (error) {
    try { rmSync(tmpPath, { force: true }) } catch { /* best-effort */ }
    let rollbackNote = ''
    if (archiveReal !== null && archivedTo !== null) {
      try {
        renameFile(archiveReal, targetReal)
      } catch (rbErr) {
        rollbackNote = `（旧版已移至 ${archivedTo}，自动回滚失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}）`
      }
    }
    return {
      ok: false,
      code: 'WRITE_FAILED',
      reason: `设计稿原子落盘失败：${error instanceof Error ? error.message : String(error)}${rollbackNote}`,
    }
  }
}
