#!/usr/bin/env node
/**
 * Deterministically compose `rules/AGENTS.md` from `rules/base.md` and
 * `rules/profile-fullstack.md`.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const basePath = join(root, 'rules', 'base.md')
const profilePath = join(root, 'rules', 'profile-fullstack.md')
const outputPath = join(root, 'rules', 'AGENTS.md')

const MANAGED_HEADER = '<!-- dsh-pure:managed source=rules/base.md+rules/profile-fullstack.md -->\n'

export function composeRulesText({ base = readFileSync(basePath, 'utf8'), profile = readFileSync(profilePath, 'utf8') } = {}) {
  if (!base.includes('<!-- PROFILE -->')) {
    throw new Error('rules/base.md is missing the <!-- PROFILE --> placeholder')
  }
  const composed = base.replace('<!-- PROFILE -->', profile.trim())
  return `${MANAGED_HEADER}${composed.endsWith('\n') ? composed : composed + '\n'}`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = composeRulesText()
  writeFileSync(outputPath, text, 'utf8')
  console.log(`Composed ${outputPath} (${Buffer.byteLength(text, 'utf8')} bytes)`)
}
