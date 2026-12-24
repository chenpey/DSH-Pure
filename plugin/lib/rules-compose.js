/**
 * Deterministic composition of the managed global rules text (`rules/AGENTS.md`)
 * from `rules/base.md` and `rules/profile-fullstack.md`.
 *
 * Lives under `plugin/lib/` so the Host plugin can compose the rules without
 * importing anything from `scripts/`; `scripts/compose-rules.mjs` is the CLI
 * wrapper around it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MANAGED_MARKER, PACKAGE_ROOT } from './shared.js'

const BASE_PATH = join(PACKAGE_ROOT, 'rules', 'base.md')
const PROFILE_PATH = join(PACKAGE_ROOT, 'rules', 'profile-fullstack.md')

/** Ownership header prepended to every composed rules file. */
const MANAGED_HEADER = `${MANAGED_MARKER} source=rules/base.md+rules/profile-fullstack.md -->\n`

export function composeRulesText({ base = readFileSync(BASE_PATH, 'utf8'), profile = readFileSync(PROFILE_PATH, 'utf8') } = {}) {
  if (!base.includes('<!-- PROFILE -->')) {
    throw new Error('rules/base.md is missing the <!-- PROFILE --> placeholder')
  }
  const composed = base.replace('<!-- PROFILE -->', profile.trim())
  return `${MANAGED_HEADER}${composed.endsWith('\n') ? composed : composed + '\n'}`
}
