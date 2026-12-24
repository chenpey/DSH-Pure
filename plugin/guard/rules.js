/**
 * Redaction rule pack loading, integrity verification and text/JSON sanitizing
 * for the DSH-Pure guard.
 *
 * `guards/redaction-rules.json` (+ `.sha256`) is the single rule source; every
 * helper here is synchronous and free of Host/Cordis dependencies.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isPlainObject } from '../lib/shared.js'

const PACK_FILE = fileURLToPath(new URL('../../guards/redaction-rules.json', import.meta.url))
const HASH_FILE = fileURLToPath(new URL('../../guards/redaction-rules.sha256', import.meta.url))

const CHUNK_SIZE = 32768
const CHUNK_OVERLAP = 4096
const SECRET_PLACEHOLDERS = new Set(['[REDACTED:AWS Access Key]'])

function compileRule(pattern) {
  if (!isPlainObject(pattern) || typeof pattern.name !== 'string' || typeof pattern.regex !== 'string') {
    throw new Error('dsh-pure redaction rule has invalid shape')
  }
  const flags = typeof pattern.flags === 'string' ? pattern.flags : ''
  return Object.freeze({
    name: pattern.name,
    regex: new RegExp(pattern.regex, flags),
  })
}

export function loadRulePack({ packFile = PACK_FILE, hashFile = HASH_FILE } = {}) {
  const raw = readFileSync(packFile)
  const hashLine = readFileSync(hashFile, 'utf8').trim().split(/\s+/u)[0].toLowerCase()
  if (!/^[0-9a-f]{64}$/u.test(hashLine)) throw new Error('dsh-pure redaction pack hash file is invalid')
  const digest = createHash('sha256').update(raw).digest('hex')
  if (digest !== hashLine) throw new Error('dsh-pure redaction pack hash mismatch')
  const data = JSON.parse(raw.toString('utf8'))
  if (data.version !== '1' || !Array.isArray(data.fixedPrefixPatterns) || !Array.isArray(data.contextualPatterns)) {
    throw new Error('dsh-pure redaction pack has an unsupported schema/version')
  }
  const fixed = data.fixedPrefixPatterns.map(compileRule)
  const contextual = data.contextualPatterns.map(compileRule)
  return Object.freeze({
    version: data.version,
    fixed,
    contextual,
    local: [...fixed, ...contextual],
    web: fixed,
    envFile: compileRule({ name: 'env-file', ...data.envFile }),
    sensitiveDir: compileRule({ name: 'credential-dir', ...data.sensitiveDir }),
    credentialDirNames: new Set((data.credentialDirNames ?? []).map(n => String(n).toLowerCase())),
    safeCredentialPaths: data.safeCredentialPaths ?? {},
  })
}

export function testRegex(regex, text) {
  regex.lastIndex = 0
  return regex.test(text)
}

export function findFixedSecret(text, pack) {
  if (typeof text !== 'string' || text.length === 0 || !pack) return undefined
  for (const rule of pack.fixed) {
    rule.regex.lastIndex = 0
    const match = rule.regex.exec(text)
    if (match && !SECRET_PLACEHOLDERS.has(match[0])) return rule.name
  }
  return undefined
}

function replacePatternChunked(text, regex, replacement) {
  if (text.length === 0) return text
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  const global = new RegExp(regex.source, flags)
  const matches = []
  let position = 0
  while (position < text.length) {
    const scanStart = Math.max(0, position - CHUNK_OVERLAP)
    let windowEnd = Math.min(text.length, position + CHUNK_SIZE + CHUNK_OVERLAP)
    let found = []
    for (;;) {
      const window = text.slice(scanStart, windowEnd)
      global.lastIndex = 0
      found = []
      let extend = false
      let match
      while ((match = global.exec(window)) !== null) {
        if (match[0].length === 0) {
          global.lastIndex++
          continue
        }
        const start = scanStart + match.index
        const end = start + match[0].length
        const lastEnd = matches.at(-1)?.end ?? 0
        if (start < Math.max(position, lastEnd)) {
          if (scanStart > 0 && start < position && start >= lastEnd) global.lastIndex = match.index + 1
          continue
        }
        if (end === windowEnd && windowEnd < text.length) {
          extend = true
          break
        }
        found.push({ start, end })
      }
      if (!extend) break
      windowEnd = Math.min(text.length, windowEnd + CHUNK_OVERLAP)
    }
    for (const match of found) {
      if (match.start >= (matches.at(-1)?.end ?? 0)) matches.push(match)
    }
    position += CHUNK_SIZE
  }
  if (matches.length === 0) return text
  let output = ''
  let last = 0
  for (const match of matches) {
    output += text.slice(last, match.start) + replacement
    last = match.end
  }
  return output + text.slice(last)
}

export function redactText(text, patterns) {
  if (typeof text !== 'string' || text.length === 0) return text
  let output = text
  for (const pattern of patterns) {
    output = replacePatternChunked(output, pattern.regex, `[REDACTED:${pattern.name}]`)
  }
  return output
}

export function sanitizeJson(value, patterns) {
  if (typeof value === 'string') {
    const text = redactText(value, patterns)
    return { value: text, changed: text !== value }
  }
  if (Array.isArray(value)) {
    let changed = false
    const items = value.map(item => {
      const result = sanitizeJson(item, patterns)
      if (result.changed) changed = true
      return result.value
    })
    return { value: changed ? items : value, changed }
  }
  if (isPlainObject(value)) {
    let changed = false
    const output = {}
    for (const [key, child] of Object.entries(value)) {
      const result = sanitizeJson(child, patterns)
      if (result.changed) changed = true
      output[key] = result.value
    }
    return { value: changed ? output : value, changed }
  }
  return { value, changed: false }
}

export function sanitizeContent(content, patterns) {
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const output = content.map(block => {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      const text = redactText(block.text, patterns)
      if (text !== block.text) {
        changed = true
        return { ...block, text }
      }
    }
    return block
  })
  return { content: changed ? output : content, changed }
}

export function sanitizeErrorObject(error, patterns) {
  if (!isPlainObject(error)) return error
  const sanitized = sanitizeJson(error, patterns)
  return sanitized.changed ? sanitized.value : error
}
