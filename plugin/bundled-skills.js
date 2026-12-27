/**
 * EasyDev bundled skill provider (`@local/easydev/bundled-skills`).
 *
 * Registers `skills/easydev` and `skills/easyresearch` on `ctx.skills` using
 * absolute paths anchored to `PACKAGE_ROOT`, matching DSH's official
 * `dsh-skill-office` pattern.
 *
 * Why a dedicated provider instead of `dsh-skill-filesystem`'s
 * `bundledSkillDir: ./skills`:
 *  1. `dsh-skill-filesystem` resolves `bundledSkillDir` via `path.resolve()`
 *     against `process.cwd()`, not `@local/easydev`'s package directory.
 *  2. Setting `config.bundledSkillDir` on `dsh-skill-filesystem` overrides
 *     `process.env.DSH_BUNDLED_SKILL_DIR`, hiding DSH's own built-in skills.
 */
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { getService } from './ctx-service.js'
import { PACKAGE_ROOT } from './lib/shared.js'

export const name = 'easydev-bundled-skills'
export const inject = ['skills']

export const PROVIDER_NAME = 'easydev-bundled'
export const BUNDLED_SKILL_RANK = 600
export const BUNDLED_SKILL_NAMES = Object.freeze(['easydev', 'easyresearch'])

function unquoteYamlScalar(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        return JSON.parse(trimmed)
      } catch {
        return trimmed.slice(1, -1)
      }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replaceAll("''", "'")
    }
  }
  return trimmed
}

function extractDescriptionFromFrontmatter(frontmatter) {
  const lines = frontmatter.split(/\r?\n/u)
  for (let i = 0; i < lines.length; i++) {
    const match = /^description:\s*(.*)$/u.exec(lines[i])
    if (!match) continue
    const rest = match[1].trim()
    const blockMatch = /^([>|])([+-])?$/u.exec(rest)
    if (!blockMatch) {
      return unquoteYamlScalar(rest)
    }
    const style = blockMatch[1]
    const blockLines = []
    let baseIndent = null
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (/^\s*$/u.test(line)) {
        blockLines.push('')
        continue
      }
      const indentMatch = /^(\s+)/u.exec(line)
      if (!indentMatch) break
      const indent = indentMatch[1].length
      if (baseIndent === null) baseIndent = indent
      if (indent < baseIndent) break
      blockLines.push(line.slice(baseIndent))
    }
    // Strip trailing empty lines for block chomping consistency.
    while (blockLines.length > 0 && blockLines.at(-1) === '') blockLines.pop()
    if (style === '|') {
      return blockLines.join('\n').trim()
    }
    // Folded scalar (`>` / `>-`): single line breaks fold to spaces; blank lines become newlines.
    let folded = ''
    for (let k = 0; k < blockLines.length; k++) {
      const part = blockLines[k].trim()
      if (part === '') {
        folded += '\n'
      } else if (folded === '' || folded.endsWith('\n')) {
        folded += part
      } else {
        folded += ` ${part}`
      }
    }
    return folded.trim()
  }
  return undefined
}

export function parseSkillMarkdown(raw, skillPath) {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  if (frontmatter?.[1] === undefined) {
    throw new Error(`${name}: ${skillPath} has no YAML frontmatter`)
  }
  const description = extractDescriptionFromFrontmatter(frontmatter[1])
  if (typeof description !== 'string' || description.length === 0) {
    throw new Error(`${name}: ${skillPath} has no description`)
  }
  return {
    description,
    content: text.slice(frontmatter[0].length).trim(),
  }
}

function isPersistentReadFailure(error) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function apply(ctx, config = {}) {
  // Prefer `ctx.skills` (a Cordis context-bound Service proxy so `this.ctx`
  // inside `registerProvider` carries the preset's scope tag); fall back to
  // `getService(ctx, 'skills')` for plain test doubles without a `skills` prop.
  const skills = ctx?.skills ?? getService(ctx, 'skills')
  if (!skills || typeof skills.registerProvider !== 'function') {
    throw new Error(`${name} requires ctx.skills.registerProvider`)
  }
  const skillsRoot = typeof config?.skillsRoot === 'string' && config.skillsRoot.length > 0
    ? config.skillsRoot
    : join(PACKAGE_ROOT, 'skills')
  if (!isAbsolute(skillsRoot)) {
    throw new Error(`${name}: skillsRoot must be an absolute directory`)
  }
  const skillNames = Array.isArray(config?.skillNames) ? config.skillNames : BUNDLED_SKILL_NAMES
  const reportedFailures = new Map()

  function failed(skillName, error, persistent) {
    const failure = error instanceof Error ? error.message : String(error)
    if (reportedFailures.get(skillName) !== failure) {
      reportedFailures.set(skillName, failure)
      ctx.logger?.warn?.(`${name}: skill "${skillName}" is unavailable: ${failure}`)
    }
    return { kind: 'failed', error, persistent }
  }

  async function readSkill(skillName, signal) {
    const skillPath = join(skillsRoot, skillName, 'SKILL.md')
    let raw
    try {
      raw = await readFile(skillPath, { encoding: 'utf8', ...(signal ? { signal } : {}) })
    } catch (error) {
      if (signal?.aborted === true) throw error
      return failed(skillName, error, isPersistentReadFailure(error))
    }
    let parsed
    try {
      parsed = parseSkillMarkdown(raw, skillPath)
    } catch (error) {
      return failed(skillName, error, true)
    }
    reportedFailures.delete(skillName)
    return { kind: 'loaded', ...parsed, skillPath }
  }

  const dispose = skills.registerProvider(control => ({
    name: PROVIDER_NAME,
    async list(options = {}) {
      const reads = await Promise.all(skillNames.map(async skillName => ({
        skillName,
        read: await readSkill(skillName, options?.signal),
      })))
      const candidates = []
      for (const { skillName, read } of reads) {
        if (read.kind === 'failed') continue
        const directory = join(skillsRoot, skillName)
        candidates.push({
          name: skillName,
          description: read.description,
          invocation: {
            modelInvocable: true,
            userInvocable: true,
          },
          provider: PROVIDER_NAME,
          source: 'bundled',
          rank: BUNDLED_SKILL_RANK,
          resourceBase: {
            kind: 'directory',
            path: directory.split(sep).join('/'),
          },
          path: read.skillPath,
          locator: read.skillPath,
        })
      }
      return {
        candidates,
        complete: reads.every(({ read }) => read.kind === 'loaded' || read.persistent),
      }
    },
    async get(candidate, options = {}) {
      const { rank: _rank, locator: _locator, ...summary } = candidate
      const read = await readSkill(candidate.name, options?.signal)
      if (read.kind === 'failed') {
        if (!read.persistent) throw read.error
        control?.invalidate?.()
        return undefined
      }
      return {
        ...summary,
        description: read.description,
        path: read.skillPath,
        content: read.content,
      }
    },
  }))

  ctx.effect?.(() => () => {
    try { if (typeof dispose === 'function') dispose() } catch {}
  })
}
