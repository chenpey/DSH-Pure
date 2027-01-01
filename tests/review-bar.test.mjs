import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { composeAgyPrompt, extractReviewBar, specRefBriefHeader } from '../plugin/lib/role-prompt.js'
import { PACKAGE_ROOT } from '../plugin/lib/shared.js'

const REFS = join(PACKAGE_ROOT, 'skills', 'easydev', 'references')
const REVIEW_BAR_SOURCE = join(REFS, 'review-bar.md')
const PROMPTS_DIR = join(PACKAGE_ROOT, 'plugin', 'lib', 'prompts')
const CATEGORIES = ['functional', 'data', 'reliability', 'security', 'performance', 'architecture', 'compatibility', 'safeguard']

test('review-bar.md is the single source of truth with a clean shared region', () => {
  const source = readFileSync(REVIEW_BAR_SOURCE, 'utf8')
  const expected = extractReviewBar(source)
  assert.equal(extractReviewBar(source.replace(/\n/g, '\r\n')), expected, 'CRLF source must extract identically')
  assert.doesNotMatch(expected, /\]\([^)]*\.md/u, 'shared region must not contain relative links')
  assert.deepEqual(readdirSync(join(PACKAGE_ROOT, 'skills')).sort(), ['easydev', 'easyresearch'], 'skills directory carries only bundled skills')
})

test('extractReviewBar rejects missing, duplicated, or empty markers', () => {
  assert.throws(() => extractReviewBar('no markers'))
  assert.throws(() => extractReviewBar('<!-- review-bar:end --> x <!-- review-bar:begin -->'))
  assert.throws(() => extractReviewBar('<!-- review-bar:begin -->a<!-- review-bar:end --><!-- review-bar:begin -->b<!-- review-bar:end -->'))
  assert.throws(() => extractReviewBar('<!-- review-bar:begin --> \n <!-- review-bar:end -->'))
  assert.equal(extractReviewBar('pre\r\n<!-- review-bar:begin -->\r\n body \r\n<!-- review-bar:end -->post'), 'body\n')
})

test('review standard defines the blocking bar, 8 categories and the explicit do-not-report list', () => {
  const bar = extractReviewBar(readFileSync(REVIEW_BAR_SOURCE, 'utf8'))
  for (const heading of ['## 1. 审查目标', '## 2. 阻断门槛', '## 3. 定级', '## 4. 缺陷类别', '## 5. 明确不报', '## 6. 发现必填项']) {
    assert.ok(bar.includes(heading), heading)
  }
  for (const category of CATEGORIES) assert.ok(bar.includes(`\`${category}\``), category)
  for (const phrase of ['可维护性与代码风格', '精简与重构', '可观测性', '文档', '测试风格与覆盖率数字', '无失败路径的加固', 'shortcut:', '削减校验、安全或护栏不算', '并发不单独成类']) {
    assert.ok(bar.includes(phrase), phrase)
  }
  for (const phrase of ['reachability', 'e2eImpact', '"edge"', '"low"']) assert.ok(bar.includes(phrase), phrase)
})

test('full.md and triage.md align P2 residual-risk handling with review-bar.md', () => {
  const full = readFileSync(join(REFS, 'full.md'), 'utf8')
  const triage = readFileSync(join(REFS, 'triage.md'), 'utf8')
  assert.doesNotMatch(full, /有失败路径 P2/u)
  assert.ok(full.includes('未转残余风险的 P2') && full.includes('review-bar.md#3-定级'))
  assert.ok(triage.includes('需修复的非局部 P2') && triage.includes('review-bar.md#3-定级') && triage.includes('记入残余风险后交付'))
})

test('review template injects the shared standard into composed agy prompts instead of its own severity rubric', () => {
  const prompt = readFileSync(join(PROMPTS_DIR, 'review-prompt.md'), 'utf8')
  assert.ok(prompt.includes('{{REVIEW_BAR}}'))
  assert.doesNotMatch(prompt, /P1 — major|P2 — minor|# Severity/u)

  const composed = composeAgyPrompt({ role: 'review', promptText: 'Review the diff', specRef: '' })
  const bar = extractReviewBar()
  assert.ok(composed.includes(bar.trim()), 'composed review prompt must contain the review-bar body')
  assert.ok(composed.includes('Review the diff'))

  const schema = JSON.parse(readFileSync(join(PROMPTS_DIR, 'review.schema.json'), 'utf8'))
  const item = schema.properties.findings.items
  assert.deepEqual(item.properties.reachability.enum, ['common', 'plausible', 'edge'])
  assert.equal(item.properties.e2eImpact.type, 'string')
  assert.deepEqual(item.properties.category.enum, [...CATEGORIES, 'simplification'])
  const conditional = item.allOf?.find(rule => Array.isArray(rule.if?.properties?.severity?.enum))
  assert.ok(conditional, 'P0–P2 path/impact fields must be required conditionally')
  assert.deepEqual(conditional.if.properties.severity.enum, ['P0', 'P1', 'P2'])
  assert.deepEqual(conditional.then.required, ['reachability', 'e2eImpact'])
  assert.equal(item.additionalProperties, false)
  assert.ok(prompt.includes('sole source for severity'))
  assert.ok(!prompt.includes('>=80/100') && !prompt.includes('High-confidence gate'))
})

test('role-review.md is merged into review-bar.md and no reference is left dangling', () => {
  assert.equal(existsSync(join(REFS, 'role-review.md')), false)
  const docs = [...readdirSync(REFS).map(name => join(REFS, name)), join(PACKAGE_ROOT, 'skills', 'easydev', 'README.md'), join(PACKAGE_ROOT, 'skills', 'easydev', 'SKILL.md')]
  for (const file of docs) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /role-review\.md/u, file)
  }
  const reviewBar = readFileSync(REVIEW_BAR_SOURCE, 'utf8')
  assert.ok(reviewBar.includes('## 审查角色'), 'anchor #审查角色 must exist')
})

test('review convergence bar enforces high-confidence (>=80) blocking, silent non-blocking, conditional pass, and single-pass final review', () => {
  const bar = extractReviewBar(readFileSync(REVIEW_BAR_SOURCE, 'utf8'))
  const prompt = readFileSync(join(PROMPTS_DIR, 'review-prompt.md'), 'utf8')
  assert.ok(bar.includes('≥80/100') && bar.includes('默认静默不报') && bar.includes('条件放行') && bar.includes('不受 P3 静默约束'))
  assert.ok(bar.includes('设计阶段反膨胀例外') && bar.includes('被审存量对象为本次范围'))
  assert.ok(prompt.includes('[条件放行]') && prompt.includes('review standard §3'))
  assert.ok(!prompt.includes('>=80/100') && !prompt.includes('silently'), 'review template must defer severity policy to the injected bar')

  for (const file of readdirSync(REFS).map(name => join(REFS, name))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /#终审两阶段/u, `${file} must not link to retired #终审两阶段 anchor`)
  }
  const reviewFlow = readFileSync(join(REFS, 'review.md'), 'utf8')
  const fullFlow = readFileSync(join(REFS, 'full.md'), 'utf8')
  assert.ok(reviewFlow.includes('### 单次合并终审与条件放行'))
  assert.ok(fullFlow.includes('源码反证核查'))
})

test('design-stage anti-bloat findings survive reporting, output mapping, and verdict selection', () => {
  const bar = extractReviewBar(readFileSync(REVIEW_BAR_SOURCE, 'utf8'))
  assert.ok(
    bar.includes('设计阶段反膨胀例外') && bar.includes('category: "simplification"') && bar.includes('仅首轮'),
    'review-bar.md must carry the authoritative design-stage anti-bloat definition',
  )
  for (const file of ['agy.md', 'engineering.md', 'full.md', 'design.md']) {
    const text = readFileSync(join(REFS, file), 'utf8')
    const coupled = text
      .split('\n')
      .some(line => line.includes('设计阶段反膨胀例外') && /review-bar\.md#(?:2-阻断门槛|3-定级|5-明确不报)/u.test(line))
    assert.ok(
      coupled,
      `${file} must mention the design-stage anti-bloat exception and link review-bar.md on the same line`,
    )
  }
  const prompt = readFileSync(join(PROMPTS_DIR, 'review-prompt.md'), 'utf8')
  assert.ok(prompt.includes('non-blocking `P3` findings permitted by the standard'))
  assert.ok(prompt.includes('design-stage anti-bloat `simplification` items'))
  assert.ok(prompt.includes('non-blocking `P3`-only findings do not trigger `revise`'))
  assert.ok(prompt.includes('a non-blocking `P3`-only result does not need the\n  prefix'))
})

test('P3 channel contract: first-round cap, review freeze, construction-notes boundary and DSH verdict wording', () => {
  const bar = extractReviewBar(readFileSync(REVIEW_BAR_SOURCE, 'utf8'))
  assert.doesNotMatch(bar, /\]\([^)]*\.md/u, 'shared region must not contain relative links')
  assert.ok(bar.includes('`construction-notes.md`'), 'shared region must reference construction-notes.md as plain text')
  assert.ok(bar.includes('最多 5 条'), 'first-round P3 recommendations must be capped at 5')
  assert.ok(bar.includes('上轮已裁决的 P3 不重提'), 're-reviewed findings must not be re-raised')
  assert.ok(bar.includes('主代理一次裁决后审查者不追/不追问裁决结果'), 'reviewers must not chase the adjudication outcome')
  assert.ok(bar.includes('（已按 §2 记入待验证风险的潜在 P0/P1 除外）'), 'medium/low confidence must exempt the pending-risk bucket')

  for (const role of ['review', 'designReview', 'standaloneReview']) {
    const composed = composeAgyPrompt({ role, promptText: 'Review the diff', specRef: 'SPEC.md' })
    assert.ok(composed.includes(bar.trim()), `${role} prompt must carry the current review-bar body`)
    assert.ok(composed.includes('non-blocking `P3`-only findings do not trigger `revise`'), `${role} prompt must keep the verdict mapping`)
    assert.doesNotMatch(composed, /\{\{[A-Z_]+\}\}/u, `${role} prompt must not leave unreplaced placeholders`)
  }

  const dshBrief = specRefBriefHeader('SPEC.md', 'review', null, { dshDesignVerdict: true })
  assert.ok(dshBrief.includes('当前设计稿无需再补写或修订'), 'DSH design verdict line must state that a still-unpatched design draft cannot be approved')
  assert.ok(dshBrief.includes('含条件放行补丁'), 'DSH design verdict line must name the conditional-pass patch case')
  assert.ok(dshBrief.includes('本轮输出 reject'), 'DSH design verdict line must block a conditional-pass patch round')
  assert.equal(dshBrief.includes('无需重审'), false, 'the retired verdict wording must be gone')

  const design = readFileSync(join(REFS, 'design.md'), 'utf8')
  assert.ok(design.includes('construction-notes.md'), 'design.md must receive construction-notes.md')
  assert.ok(design.includes('specRef'), 'design.md must keep the specRef scope')
  assert.doesNotMatch(design, /`?design\.md`?「施工期必办项」/u, 'the retired in-design checklist must not come back')
})

test('code-review partial P2 conditional-pass marker: shared bar fixes the DSH leading-line wording and review.md mirrors it', () => {
  const bar = extractReviewBar(readFileSync(REVIEW_BAR_SOURCE, 'utf8'))
  assert.doesNotMatch(bar, /\]\([^)]*\.md/u, 'shared region must not contain relative links')
  for (const phrase of [
    '结论: [条件放行] approve',
    '不得只写「条件放行」',
    '`verdict: "approve"`',
    '记残余风险交付的 P2',
    '`review.md#单次合并终审与条件放行`',
  ]) {
    assert.ok(bar.includes(phrase), `shared region must carry the conditional-pass marker phrase: ${phrase}`)
  }
  const reviewFlow = readFileSync(join(REFS, 'review.md'), 'utf8')
  assert.ok(reviewFlow.includes('DSH 首行 `结论: [条件放行] approve`'), 'review.md must state the DSH leading-line marker')
  assert.ok(reviewFlow.includes('review-bar.md#3-定级'), 'review.md must link the severity anchor for the marker scope')
})

test('design-review rule convergence: navigation scope, closure bar, intensity, anchor packet and resume phrasing', () => {
  const design = readFileSync(join(REFS, 'design.md'), 'utf8')
  const review = readFileSync(join(REFS, 'review.md'), 'utf8')
  const full = readFileSync(join(REFS, 'full.md'), 'utf8')

  for (const phrase of ['导航重点而非范围上限', 'open_questions', 'blockedQuestions', '禁附作者自评', '未覆盖处', '不构成']) {
    assert.ok(design.includes(phrase), `design.md must include "${phrase}"`)
  }
  for (const phrase of ['代码施工审', '设计审默认「标准」', '风险路径', '并行', '免重列首轮完整四列覆盖账']) {
    assert.ok(review.includes(phrase), `review.md must include "${phrase}"`)
  }
  for (const phrase of ['纯事实锚点包', '禁附作者自评', '两路径', 'host_error']) {
    assert.ok(full.includes(phrase), `full.md must include "${phrase}"`)
  }

  assert.ok(design.includes('construction-notes.md'), 'design.md must keep construction-notes.md')
  assert.ok(design.includes('specRef'), 'design.md must keep the specRef scope')
  assert.equal(design.includes('施工期必办项'), false, 'the retired in-design checklist must not come back')
})
