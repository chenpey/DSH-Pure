import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { PACKAGE_ROOT } from '../plugin/lib/shared.js'

function collectMarkdownFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__pycache__') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectMarkdownFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
  }
  return out
}

// GitHub-compatible heading slugifier (handles Unicode/CJK + duplicate suffixes).
function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/gu, '-')
}

function extractAnchors(markdown) {
  const anchors = new Set()
  const counts = new Map()
  let inFence = false
  for (const line of markdown.split(/\r?\n/u)) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = /^#{1,6}\s+(.+?)\s*#*$/u.exec(line)
    if (!m) continue
    const base = githubSlug(m[1])
    if (!base) continue
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    anchors.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return anchors
}

function stripCode(markdown) {
  // Remove fenced code blocks first, then strip inline code spans outside
  // markdown links so `[`text`](target)` links are still checked.
  const withoutFences = markdown.replace(/```[\s\S]*?```/gu, '')
  return withoutFences.replace(/(?<!!)\[([^\]]+)\]\(([^)\s]+(?:\s+"[^"]*")?)\)|`[^`\n]+`/gu, (_m, text, target) => {
    if (target !== undefined) return `[${text.replace(/`/gu, '')}](${target})`
    return ''
  })
}

test('all relative markdown links and #anchors in rules/ and skills/ resolve cleanly', () => {
  const files = [
    ...collectMarkdownFiles(join(PACKAGE_ROOT, 'rules')),
    ...collectMarkdownFiles(join(PACKAGE_ROOT, 'skills')),
  ]
  const anchorCache = new Map()
  const anchorsOf = filePath => {
    if (!anchorCache.has(filePath)) {
      anchorCache.set(filePath, extractAnchors(readFileSync(filePath, 'utf8')))
    }
    return anchorCache.get(filePath)
  }

  const broken = []
  const linkRe = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu
  for (const file of files) {
    const content = stripCode(readFileSync(file, 'utf8'))
    for (const match of content.matchAll(linkRe)) {
      const rawTarget = match[1]
      if (/^(?:https?:|mailto:|file:)/iu.test(rawTarget)) continue
      const [filePart, hashPart] = rawTarget.split('#')
      const targetPath = filePart ? resolve(dirname(file), filePart) : file
      if (!existsSync(targetPath)) {
        broken.push(`${relative(PACKAGE_ROOT, file)} -> ${rawTarget} (missing file)`)
        continue
      }
      if (hashPart && targetPath.endsWith('.md')) {
        const anchor = decodeURIComponent(hashPart)
        const anchors = anchorsOf(targetPath)
        if (!anchors.has(anchor)) {
          broken.push(`${relative(PACKAGE_ROOT, file)} -> ${rawTarget} (missing anchor #${anchor})`)
        }
      }
    }
  }
  assert.deepEqual(broken, [], `Broken markdown links/anchors:\n${broken.join('\n')}`)
})

// Non-blocking size-budget warning aligned to the slimdown plan upper bounds
// (core 87,500 + rules 10,700 + entry/secondary 32,800 + prompts 7,600 = 138,600 B).
const DOC_WARN_THRESHOLDS_BYTES = {
  'skills/easydev/references/design.md': 20_200,
  'skills/easydev/references/review-bar.md': 15_300,
  'skills/easydev/references/agy.md': 14_500,
  'skills/easydev/references/roles.md': 13_000,
  'skills/easydev/references/full.md': 11_800,
  'skills/easydev/references/engineering.md': 12_700,
  'rules/base.md': 8_500,
  'rules/profile-fullstack.md': 2_200,
  'skills/easydev/SKILL.md': 6_400,
  'skills/easydev/references/triage.md': 8_100,
  'skills/easydev/references/review.md': 7_100,
  'skills/easydev/references/parallel.md': 4_800,
  'skills/easydev/references/workspace.md': 3_600,
  'skills/easydev/references/debug.md': 2_800,
  'plugin/lib/prompts/common-prompt.md': 2_200,
  'plugin/lib/prompts/review-prompt.md': 5_400,
}

test('doc byte-size budget warning (non-blocking, writes CI step summary on overrun)', () => {
  const overruns = []
  for (const [relPath, limit] of Object.entries(DOC_WARN_THRESHOLDS_BYTES)) {
    const abs = join(PACKAGE_ROOT, relPath)
    assert.ok(existsSync(abs), `tracked doc must exist: ${relPath}`)
    const actual = statSync(abs).size
    if (actual > limit) overruns.push({ relPath, actual, limit, delta: actual - limit })
  }
  if (overruns.length > 0) {
    const lines = [
      '### EasyDev Doc Size Budget Warning (Non-blocking)',
      '',
      '| File | Actual (B) | Threshold (B) | Over (+B) |',
      '|---|---:|---:|---:|',
      ...overruns.map(o => `| \`${o.relPath}\` | ${o.actual} | ${o.limit} | +${o.delta} |`),
      '',
    ]
    console.warn(lines.join('\n'))
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, 'utf8')
    }
  }
})
