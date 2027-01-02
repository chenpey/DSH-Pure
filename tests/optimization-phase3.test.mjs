/**
 * Wave 0 red tests for EasyDev Phase 3 (scratch/opt3-landing/design.md v3):
 *  1. 7+6 structured design shape validation (`validateAgyStructuredShape`)
 *  2. Optional section omission in `renderDesignMarkdown`
 *  3. Dual-path lint parity (4 new rules + 50-char manifest responsibility cap)
 *  4. Three-tier size gates (12 / 16 / 24 KiB, mutually exclusive)
 *  5. Precise write-guard redaction marker blocking
 *  6. Single-source oversized/salvage draft exports
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as designOutput from '../plugin/lib/design-output.js'
import { validateAgyStructuredShape } from '../plugin/lib/role-prompt.js'

const FROZEN_AT = '2027-01-02T00:00:00.000Z'

function makeMinimalDesign(overrides = {}) {
  return {
    title: 'Phase 3 Sample',
    summary: 'Compact summary for contract checks.',
    non_goals: [],
    change_manifest: [
      { path: 'plugin/lib/sample.js', action: 'modify', symbols: 'sampleFn', responsibility: 'Handle sample contract' },
    ],
    design: 'Expose a stable contract without implementation trivia.',
    acceptance: ['Returns structured output matching the frozen schema'],
    open_questions: [],
    ...overrides,
  }
}

function makeFullLegacyDesign(overrides = {}) {
  return makeMinimalDesign({
    recommendation: 'Keep the single minimal approach.',
    validation_boundary: 'Entrypoint only.',
    decisions: [{ decision: 'Use Map', rationale: 'Predictable lookup cost' }],
    risks: [{ risk: 'Long labels', impact: 'Minor warning', mitigation: 'Shorten text' }],
    references: [{ path: 'README.md', why: 'Baseline docs' }],
    alternatives: [{ option: 'List', pros: 'Simple', cons: 'Linear scan', when_to_choose: 'Tiny sets' }],
    ...overrides,
  })
}

function hasWarningCode(warnings, code) {
  return Array.isArray(warnings) && warnings.some(w => new RegExp(`\\b${code}\\b`, 'u').test(String(w)))
}

function assertDualPathLint(payload, code, expected, label) {
  const rendered = designOutput.renderDesignMarkdown(payload, { version: 3, frozenAt: FROZEN_AT })
  const inspected = designOutput.inspectDesignMarkdown(rendered.markdown)
  assert.equal(
    hasWarningCode(rendered.warnings, code),
    expected,
    `[agy/render] ${label}: expected ${code}=${expected}, warnings=${JSON.stringify(rendered.warnings)}`,
  )
  assert.equal(
    hasWarningCode(inspected.warnings, code),
    expected,
    `[dsh/inspect] ${label}: expected ${code}=${expected}, warnings=${JSON.stringify(inspected.warnings)}`,
  )
}

function docOfExactBytes(targetBytes) {
  const prefix = [
    `版本: v3｜冻结时间: ${FROZEN_AT}`,
    '',
    '# Size Gate Doc',
    '',
    '## 冻结施工规格',
    '',
    '### 详细契约与设计',
    '',
  ].join('\n')
  const suffix = '\n\n### 验收标准（acceptance）\n\n- Stays within declared tier\n'
  const padBytes = targetBytes - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(suffix, 'utf8')
  assert.ok(padBytes > 0, `targetBytes ${targetBytes} must exceed fixture overhead`)
  const doc = `${prefix}${'a'.repeat(padBytes)}${suffix}`
  assert.equal(Buffer.byteLength(doc, 'utf8'), targetBytes, 'fixture byte length must match target exactly')
  return doc
}

test('shape 7+6: accepts minimal 7 required, legacy 13 fields, empty optional strings; rejects bad types and test_plan', () => {
  const cases = [
    ['minimal 7 required', makeMinimalDesign(), true, []],
    ['legacy 13 fields', makeFullLegacyDesign(), true, []],
    ['empty validation_boundary & recommendation', makeMinimalDesign({ validation_boundary: '', recommendation: '' }), true, []],
    ['non-string recommendation', makeMinimalDesign({ recommendation: 123 }), false, ['recommendation']],
    ['non-string validation_boundary', makeMinimalDesign({ validation_boundary: 42 }), false, ['validation_boundary']],
    ['non-array decisions', makeMinimalDesign({ decisions: 'x' }), false, ['decisions']],
    ['non-array risks', makeMinimalDesign({ risks: 'x' }), false, ['risks']],
    ['non-array alternatives', makeMinimalDesign({ alternatives: 'x' }), false, ['alternatives']],
    ['non-array references', makeMinimalDesign({ references: 'x' }), false, ['references']],
    ['empty acceptance array', makeMinimalDesign({ acceptance: [] }), false, ['acceptance']],
    ['forbidden test_plan key', makeMinimalDesign({ test_plan: [] }), false, ['test_plan(forbidden)']],
  ]
  for (const [label, payload, ok, expectedMissing] of cases) {
    const res = validateAgyStructuredShape('design', payload)
    assert.equal(res.ok, ok, `${label}: expected ok=${ok}, got ${JSON.stringify(res)}`)
    if (ok) {
      assert.deepEqual(res.missing, [], `${label}: expected empty missing list`)
    } else {
      for (const key of expectedMissing) {
        assert.ok(res.missing.includes(key), `${label}: missing should include ${key}, got ${JSON.stringify(res.missing)}`)
      }
    }
  }
})

test('render omission: minimal 7 fields omit empty optional sections; validation_boundary renders when non-empty', () => {
  const { markdown } = designOutput.renderDesignMarkdown(makeMinimalDesign(), { version: 3, frozenAt: FROZEN_AT })
  for (const required of [
    '### 显式非目标（non_goals）',
    '### 变更锚点清单（change_manifest）',
    '### 验收标准（acceptance）',
    '### 未决问题（open_questions）',
  ]) {
    assert.ok(markdown.includes(required), `minimal render must keep ${required}`)
  }
  const emptyListMatches = markdown.match(/^- （无）$/gmu) ?? []
  assert.ok(emptyListMatches.length >= 2, `empty non_goals and open_questions must render "- （无）", got ${emptyListMatches.length}`)
  for (const omitted of [
    '### 单一校验边界',
    '### 唯一推荐方案',
    '### 关键决策',
    '### 可达风险',
    '### 参考依据（references）',
    '## 附录',
  ]) {
    assert.equal(markdown.includes(omitted), false, `minimal render must omit empty optional section ${omitted}`)
  }

  const withVb = designOutput.renderDesignMarkdown(
    makeMinimalDesign({ validation_boundary: 'vb' }),
    { version: 3, frozenAt: FROZEN_AT },
  )
  assert.ok(withVb.markdown.includes('### 单一校验边界（validation_boundary）'), 'non-empty validation_boundary must render heading')
  assert.ok(withVb.markdown.includes('\nvb\n'), 'non-empty validation_boundary must render value')
})

test('dual-path lint: DESIGN_ACCEPTANCE_VERBOSE boundary (140 vs 141)', () => {
  assertDualPathLint(makeMinimalDesign({ acceptance: ['a'.repeat(141)] }), 'DESIGN_ACCEPTANCE_VERBOSE', true, '141 chars')
  assertDualPathLint(makeMinimalDesign({ acceptance: ['a'.repeat(140)] }), 'DESIGN_ACCEPTANCE_VERBOSE', false, '140 chars')
})

test('dual-path lint: DESIGN_TEST_FILE_LEAK detection and exemptions', () => {
  const row = (path, responsibility = 'Handle cache') => [{ path, action: 'modify', symbols: 'fn', responsibility }]
  const cases = [
    ['manifest test file', makeMinimalDesign({ change_manifest: row('tests/cache.test.mjs') }), true],
    ['body spec file outside fence', makeMinimalDesign({ design: 'Avoid referencing tests/foo.spec.js directly.' }), true],
    ['exempt harness path', makeMinimalDesign({ change_manifest: row('tests/shared-harness.mjs') }), false],
    ['exempt shared fixture label', makeMinimalDesign({ change_manifest: row('tests/cache.test.mjs', '共享夹具') }), false],
    ['exempt fixture label in same row', makeMinimalDesign({ change_manifest: row('tests/cache.test.mjs', 'Shared fixture helper') }), false],
    ['exempt fenced code block', makeMinimalDesign({ design: 'Example:\n```js\nimport "tests/a.test.mjs"\n```' }), false],
  ]
  for (const [label, payload, expected] of cases) {
    assertDualPathLint(payload, 'DESIGN_TEST_FILE_LEAK', expected, label)
  }
})

test('dual-path lint: DESIGN_IMPL_DETAIL_SMELL threshold (>=3 hits) and path false-positive guard', () => {
  const threeHits = [
    'Regex /^ab+c$/u checks the token.',
    'Normalize via x.trim().replace(a, b) before compare.',
    "Guard with typeof a === 'string' && a.length > 0.",
  ].join('\n')
  const twoHits = [
    'Regex /^ab+c$/u checks the token.',
    'Normalize via x.trim().replace(a, b) before compare.',
  ].join('\n')
  const pathsOnly = 'Touch plugin/lib/util.js and invoke /usr/bin/git, plus plugin/lib/other.js and /usr/local/bin/node.'
  assertDualPathLint(makeMinimalDesign({ design: threeHits }), 'DESIGN_IMPL_DETAIL_SMELL', true, '3 impl hits')
  assertDualPathLint(makeMinimalDesign({ design: twoHits }), 'DESIGN_IMPL_DETAIL_SMELL', false, '2 impl hits')
  assertDualPathLint(makeMinimalDesign({ design: pathsOnly }), 'DESIGN_IMPL_DETAIL_SMELL', false, 'ordinary paths')
})

test('dual-path lint: DESIGN_SLOT_BLOAT requires body section and >45% non-body share above 10 KiB', () => {
  const bloated = makeMinimalDesign({
    summary: 's'.repeat(9200),
    design: 'd'.repeat(2000),
  })
  assertDualPathLint(bloated, 'DESIGN_SLOT_BLOAT', true, 'body present and summary dominates >10 KiB')

  const customNoBody = [
    `版本: v3｜冻结时间: ${FROZEN_AT}`,
    '',
    '# Custom Doc',
    '',
    '### Alpha',
    '',
    'a'.repeat(6000),
    '',
    '### Beta',
    '',
    'b'.repeat(6000),
    '',
    '### 验收标准',
    '',
    '- Custom sections stay exempt',
    '',
  ].join('\n')
  const inspected = designOutput.inspectDesignMarkdown(customNoBody)
  assert.equal(
    hasWarningCode(inspected.warnings, 'DESIGN_SLOT_BLOAT'),
    false,
    `custom sections without body section must not trigger DESIGN_SLOT_BLOAT, warnings=${JSON.stringify(inspected.warnings)}`,
  )
})

test('dual-path lint: DESIGN_MANIFEST_VERBOSE cap narrowed from 80 to 50 chars', () => {
  const mk = n => makeMinimalDesign({
    change_manifest: [{ path: 'plugin/lib/sample.js', action: 'modify', symbols: 'sampleFn', responsibility: 'r'.repeat(n) }],
  })
  assertDualPathLint(mk(51), 'DESIGN_MANIFEST_VERBOSE', true, '51 chars')
  assertDualPathLint(mk(50), 'DESIGN_MANIFEST_VERBOSE', false, '50 chars')
})

test('size gates: mutually exclusive 12 / 16 / 24 KiB thresholds in inspectDesignMarkdown', () => {
  const cases = [
    [12288, { remind: false, soft: false, over: false }],
    [12289, { remind: true, soft: false, over: false }],
    [16385, { remind: false, soft: true, over: false }],
    [24576, { remind: false, soft: true, over: false }],
    [24577, { remind: false, soft: false, over: true }],
  ]
  for (const [bytes, exp] of cases) {
    const res = designOutput.inspectDesignMarkdown(docOfExactBytes(bytes))
    assert.equal(res.bytes, bytes, `bytes=${bytes}: inspected byte count mismatch`)
    assert.equal(hasWarningCode(res.warnings, 'DESIGN_OUTPUT_SIZE_REMIND'), exp.remind, `bytes=${bytes}: remind mismatch, warnings=${JSON.stringify(res.warnings)}`)
    assert.equal(hasWarningCode(res.warnings, 'DESIGN_OUTPUT_SOFT_CAP'), exp.soft, `bytes=${bytes}: soft_cap mismatch, warnings=${JSON.stringify(res.warnings)}`)
    assert.equal(hasWarningCode(res.warnings, 'DESIGN_OUTPUT_OVERSIZED'), exp.over, `bytes=${bytes}: oversized warning mismatch, warnings=${JSON.stringify(res.warnings)}`)
    assert.equal(Boolean(res.oversized), exp.over, `bytes=${bytes}: oversized flag expected ${exp.over}, got ${res.oversized}`)
    assert.equal(hasWarningCode(res.warnings, 'DESIGN_SLOT_BLOAT'), false, `bytes=${bytes}: body-dominant fixture must not trigger DESIGN_SLOT_BLOAT`)
  }
})

test('write guard: blocks known redacted rule name while allowing doc placeholders and unknown names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-opt3-guard-'))
  try {
    const valid = designOutput.validateDesignOutputPath(dir, 'scratch/t1/design.md')
    assert.equal(valid.ok, true, 'workspace-relative design output path must be valid')
    const base = `版本: v3｜冻结时间: ${FROZEN_AT}\n\n# Guard Sample\n`

    const blocked = designOutput.writeDesignFileAtomically({
      ...valid.target,
      content: `${base}[REDACTED:Stripe Key]\n`,
      allowOverwrite: true,
    })
    assert.equal(blocked.ok, false, 'known rule marker [REDACTED:Stripe Key] must be blocked')
    assert.equal(blocked.code, 'DESIGN_WRITE_GUARD_BLOCKED', 'blocked code must be DESIGN_WRITE_GUARD_BLOCKED')

    for (const marker of ['[REDACTED:<Rule>]', '[REDACTED:<name>]', '[REDACTED:AWS]']) {
      const allowed = designOutput.writeDesignFileAtomically({
        ...valid.target,
        content: `${base}${marker}\n`,
        allowOverwrite: true,
      })
      assert.equal(allowed.ok, true, `placeholder/unknown marker ${marker} must be allowed, got ${JSON.stringify(allowed)}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('oversized salvage draft: single-source constants, banner rendering, and isSalvageDesignDraft', () => {
  assert.equal(designOutput.DESIGN_REMIND_CAP_BYTES, 12288, 'DESIGN_REMIND_CAP_BYTES must be 12288')
  assert.equal(designOutput.DESIGN_HARD_CAP_BYTES, 24576, 'DESIGN_HARD_CAP_BYTES must be 24576')
  assert.equal(typeof designOutput.TRUNCATED_DESIGN_DRAFT_HEADING, 'string', 'TRUNCATED_DESIGN_DRAFT_HEADING must be exported as string')
  assert.ok(designOutput.TRUNCATED_DESIGN_DRAFT_HEADING.trim() !== '', 'TRUNCATED_DESIGN_DRAFT_HEADING must be non-empty')
  assert.equal(typeof designOutput.OVERSIZED_DESIGN_DRAFT_HEADING, 'string', 'OVERSIZED_DESIGN_DRAFT_HEADING must be exported as string')
  assert.ok(designOutput.OVERSIZED_DESIGN_DRAFT_HEADING.trim() !== '', 'OVERSIZED_DESIGN_DRAFT_HEADING must be non-empty')
  assert.notEqual(
    designOutput.TRUNCATED_DESIGN_DRAFT_HEADING,
    designOutput.OVERSIZED_DESIGN_DRAFT_HEADING,
    'truncated and oversized draft headings must differ',
  )

  assert.equal(typeof designOutput.renderOversizedDesignDraft, 'function', 'renderOversizedDesignDraft must be exported')
  const rawDraft = designOutput.renderOversizedDesignDraft('# 正文\n内容', {
    bytes: 30000,
    hardCapBytes: 24576,
    sectionBytes: { totalBytes: 30000, sections: [{ title: '详细契约与设计', bytes: 20000, pct: 66.7 }] },
  })
  const draftText = typeof rawDraft === 'string' ? rawDraft : (rawDraft?.markdown ?? rawDraft?.content)
  assert.equal(typeof draftText, 'string', 'renderOversizedDesignDraft must return markdown text (or { markdown/content })')
  assert.equal(
    draftText.split('\n')[0],
    designOutput.OVERSIZED_DESIGN_DRAFT_HEADING,
    'oversized draft first line must match OVERSIZED_DESIGN_DRAFT_HEADING',
  )
  assert.ok(draftText.includes('DESIGN_OUTPUT_OVERSIZED'), 'oversized draft must include DESIGN_OUTPUT_OVERSIZED')
  assert.ok(
    draftText.includes('20000') || draftText.includes('详细契约与设计'),
    'oversized draft must include top section breakdown',
  )

  assert.equal(typeof designOutput.isSalvageDesignDraft, 'function', 'isSalvageDesignDraft must be exported')
  assert.equal(
    designOutput.isSalvageDesignDraft(`\uFEFF\n\n${draftText}`),
    true,
    'isSalvageDesignDraft must accept oversized draft with BOM and leading blank lines',
  )
  assert.equal(
    designOutput.isSalvageDesignDraft('## 设计输出（截断稿 · 仅供回收）\n\n> DESIGN_OUTPUT_TRUNCATED\n'),
    true,
    'isSalvageDesignDraft must recognize truncated draft heading',
  )
  assert.equal(
    designOutput.isSalvageDesignDraft(`版本: v3｜冻结时间: ${FROZEN_AT}\n\n# Normal Frozen Doc\n`),
    false,
    'isSalvageDesignDraft must return false for normal frozen design doc',
  )
})
