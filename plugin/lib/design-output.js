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
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isSensitivePath } from '../guard/path-guard.js'
import { loadRulePack } from '../guard/rules.js'
import { checkWritePayload } from '../guard/write-guard.js'
import { isStrictlyInside, resolveRealWithTail } from './shared.js'

export const DESIGN_RENDER_TEMPLATE_VERSION = 'v1'
export const DESIGN_OUTPUT_PATH_MAX_CHARS = 256
// Host-side automatic soft-cap warnings uniformly check 16 KB (the `full` cap);
// the 8 KB local-change cap stays prompt- and A3-precheck-enforced so
// `delegate_design` does not need an extra scope parameter.
export const DESIGN_SOFT_CAP_FULL_BYTES = 16 * 1024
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
  '闭合 e2e 测试计划',
  '关键决策',
  '可达风险',
  '未决问题',
  '待决策问题',
  '参考依据',
  '附录：已排除备选方案',
])
const UNSAFE_PATH_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/u
const REDACTED_MARKER_RE = /\[REDACTED:[^\]\n]+\]/u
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
 * Read-only, fence-aware static inspector for raw Markdown design outputs
 * (used on the DSH path before/after atomic write). Never mutates content.
 */
export function inspectDesignMarkdown(markdown, { softCapBytes = DESIGN_SOFT_CAP_FULL_BYTES } = {}) {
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
  if (Number.isFinite(softCapBytes) && softCapBytes > 0 && bytes > softCapBytes) {
    addWarning(`体积 ${bytes} bytes 超过软上限 ${softCapBytes} bytes（请核对摘要是否说明原因或精简重复内容）`)
  }

  return { hasVersionHeader, bytes, warnings }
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

  lines.push('### 单一校验边界（validation_boundary）', '', String(value?.validation_boundary ?? '').trim() || '（无）', '')
  sections.push('单一校验边界（validation_boundary）')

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

  const testPlan = value?.test_plan && typeof value.test_plan === 'object' ? value.test_plan : null
  if (testPlan) {
    lines.push('### 闭合 E2E 测试计划（test_plan）', '')
    sections.push('闭合 E2E 测试计划（test_plan）')
    if (typeof testPlan.budget === 'string' && testPlan.budget.trim() !== '') {
      lines.push(`- **用例预算**：${testPlan.budget.trim()}`)
    }
    const cases = Array.isArray(testPlan.e2e_cases) ? testPlan.e2e_cases : []
    if (cases.length > 0) {
      lines.push('', '| 入口 | 场景 | 预期 | 目标测试文件 |')
      lines.push('| --- | --- | --- | --- |')
      for (const c of cases) {
        lines.push(`| ${escapeCell(c?.entrypoint)} | ${escapeCell(c?.scenario)} | ${escapeCell(c?.expected)} | \`${escapeCell(c?.target_test_file)}\` |`)
      }
    }
    const doNotTest = Array.isArray(testPlan.do_not_test) ? testPlan.do_not_test : []
    if (doNotTest.length > 0) {
      lines.push('', '**显式禁测清单（do_not_test）**：')
      for (const item of doNotTest) lines.push(`- ${String(item).trim()}`)
    }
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

  return {
    markdown: `${lines.join('\n').trimEnd()}\n`,
    sections,
    truncatedFields: [],
    warnings: renderWarnings,
    templateVersion: DESIGN_RENDER_TEMPLATE_VERSION,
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
    '## 设计输出（截断稿 · 仅供回收）',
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
 * Guard and atomically write a rendered `design.md` file on behalf of the Host.
 * Enforces `write-guard.js`, forbids `[REDACTED:<Rule>]` markers, re-verifies
 * symlink containment, enforces `EEXIST` on round 1 when content differs, and
 * uses temp-file + atomic rename.
 */
export function writeDesignFileAtomically({ targetReal, workspaceReal, outputPath, content, allowOverwrite = false }) {
  if (typeof content !== 'string' || content.trim() === '') {
    return { ok: false, code: 'DESIGN_OUTPUT_EMPTY', reason: '设计产出内容为空，拒绝落盘' }
  }
  if (REDACTED_MARKER_RE.test(content)) {
    return { ok: false, code: 'DESIGN_WRITE_GUARD_BLOCKED', reason: '设计产出包含 [REDACTED:<Rule>] 脱敏标记，禁止写入磁盘' }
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

  if (exists && !allowOverwrite) {
    try {
      const existing = readFileSync(targetReal, 'utf8')
      if (existing === content) {
        return { ok: true, outputPath, bytes, unchanged: true }
      }
    } catch { /* fall through to EEXIST */ }
    return {
      ok: false,
      code: 'EEXIST',
      reason: `outputPath (${outputPath}) 已存在不同内容，首轮设计拒绝静默覆盖（EEXIST）；请更换路径或清理后重试`,
    }
  }

  const parentDir = dirname(targetReal)
  const tmpPath = join(parentDir, `.easydev-design-tmp-${process.pid}-${randomUUID()}`)
  try {
    mkdirSync(parentDir, { recursive: true })
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmpPath, targetReal)
    return { ok: true, outputPath, bytes }
  } catch (error) {
    try { rmSync(tmpPath, { force: true }) } catch { /* best-effort */ }
    return {
      ok: false,
      code: 'WRITE_FAILED',
      reason: `设计稿原子落盘失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
