#!/usr/bin/env node
/**
 * Deterministically compose `rules/AGENTS.md` from `rules/base.md` and
 * `rules/profile-fullstack.md`.
 *
 * Thin CLI wrapper: the composition itself lives in `plugin/lib/rules-compose.js`
 * so `plugin/rules-sync.js` can use it without importing from `scripts/`.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { composeRulesText } from '../plugin/lib/rules-compose.js'
import { PACKAGE_ROOT } from '../plugin/lib/shared.js'
import { isMainModule } from './lib/cli-utils.mjs'

export { composeRulesText }

if (isMainModule(import.meta.url)) {
  const outputPath = join(PACKAGE_ROOT, 'rules', 'AGENTS.md')
  const text = composeRulesText()
  if (process.argv.includes('--check')) {
    let existing = ''
    try {
      existing = readFileSync(outputPath, 'utf8')
    } catch {
      console.error(`Missing ${outputPath}; run "npm run compose-rules" to generate it.`)
      process.exitCode = 1
    }
    if (process.exitCode !== 1) {
      if (existing !== text) {
        console.error(`${outputPath} is out of date; run "npm run compose-rules" to regenerate it.`)
        process.exitCode = 1
      } else {
        console.log(`OK: ${outputPath} is up to date (${Buffer.byteLength(text, 'utf8')} bytes)`)
      }
    }
  } else {
    writeFileSync(outputPath, text, 'utf8')
    console.log(`Composed ${outputPath} (${Buffer.byteLength(text, 'utf8')} bytes)`)
  }
}
