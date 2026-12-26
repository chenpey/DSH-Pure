#!/usr/bin/env node
/**
 * Sync the shared review standard into the pureagy assets.
 *
 * Source of truth: `skills/puredev/references/review-bar.md`, the region between
 * `<!-- review-bar:begin -->` and `<!-- review-bar:end -->`. It is copied verbatim
 * to `skills/pureagy/assets/review-bar.md`, which `agy_run.py` injects into the
 * review prompt via `{{REVIEW_BAR}}`, so every reviewer uses the same rubric.
 *
 * Usage: node scripts/sync-review-bar.mjs [--check]
 * Exit codes: 0 in sync / written; 1 out of sync (--check) or bad source; 2 bad args.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE_ROOT } from '../plugin/lib/shared.js'
import { isMainModule } from './lib/cli-utils.mjs'

export const REVIEW_BAR_SOURCE = join(PACKAGE_ROOT, 'skills', 'puredev', 'references', 'review-bar.md')
export const REVIEW_BAR_ASSET = join(PACKAGE_ROOT, 'skills', 'pureagy', 'assets', 'review-bar.md')

const BEGIN = '<!-- review-bar:begin -->'
const END = '<!-- review-bar:end -->'

export function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, '\n')
}

export function extractReviewBar(text) {
  const normalized = normalizeLineEndings(text)
  const begin = normalized.indexOf(BEGIN)
  const end = normalized.indexOf(END)
  if (begin < 0 || end < 0 || end < begin || normalized.indexOf(BEGIN, begin + 1) >= 0 || normalized.indexOf(END, end + 1) >= 0) {
    throw new Error(`review-bar.md must contain exactly one ${BEGIN} ... ${END} region`)
  }
  const body = normalized.slice(begin + BEGIN.length, end).trim()
  if (!body) {
    throw new Error(`review-bar.md ${BEGIN} ... ${END} region must not be empty`)
  }
  return `${body}\n`
}

export function isReviewBarInSync(sourceText, assetText) {
  return typeof assetText === 'string' && normalizeLineEndings(assetText) === extractReviewBar(sourceText)
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    console.error('Usage: node scripts/sync-review-bar.mjs [--check]')
    process.exit(2)
  }
  let expected
  try {
    expected = extractReviewBar(readFileSync(REVIEW_BAR_SOURCE, 'utf8'))
  } catch (error) {
    console.error(`sync-review-bar: ${error.message}`)
    process.exit(1)
  }
  let current = null
  try {
    current = readFileSync(REVIEW_BAR_ASSET, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const normalizedCurrent = current === null ? null : normalizeLineEndings(current)
  if (args[0] === '--check') {
    if (normalizedCurrent === expected) {
      console.log(`sync-review-bar: ${REVIEW_BAR_ASSET} is in sync`)
    } else {
      console.error(`sync-review-bar: ${REVIEW_BAR_ASSET} is out of sync; run node scripts/sync-review-bar.mjs`)
      process.exit(1)
    }
  } else if (current === expected) {
    console.log(`sync-review-bar: ${REVIEW_BAR_ASSET} is in sync`)
  } else {
    writeFileSync(REVIEW_BAR_ASSET, expected, 'utf8')
    console.log(`sync-review-bar: wrote ${REVIEW_BAR_ASSET}`)
  }
}
