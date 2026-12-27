/**
 * Profile `cordis.patch.yml` row-removal helpers shared by `easydev-uninstall.mjs`.
 *
 * Drops only rows owned by `@local/easydev` while preserving every other row,
 * comment, and blank line byte for byte.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PACKAGE_ROOT } from '../../plugin/lib/shared.js'

const PACKAGE_NAME = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).name
const OWNED_MODULE_PREFIX = `${PACKAGE_NAME}/`

/** Top-level rows this package's own `cordis.patch.yml` inserts into a profile. */
export const OWNED_ROW_IDS = Object.freeze([
  'preset-easydev',
  'easydev-client-host',
  'easydev-config',
  'easydev-rules-sync',
  'easydev-settings-rpc',
])

function scalarValue(raw) {
  const value = raw.trim()
  if (value.length === 0 || value.startsWith('#')) return ''
  const single = /^'((?:[^']|'')*)'/u.exec(value)
  if (single !== null) return single[1].replaceAll("''", "'")
  const double = /^"((?:[^"\\]|\\.)*)"/u.exec(value)
  if (double !== null) return double[1]
  // `#` only starts a comment after whitespace, so `easydev-config#x` stays one scalar.
  const comment = /\s#/u.exec(value)
  return (comment === null ? value : value.slice(0, comment.index)).trim()
}

/**
 * Split a top-level YAML sequence into its preamble, its `- ` item blocks and its
 * trailer. Column-0 comments and blank lines between items are kept in `lead`
 * (never in `body`), so dropping an item cannot drop a neighbouring comment.
 */
function splitPatchItems(lines) {
  const head = []
  const items = []
  let pending = []
  let current = null
  for (const line of lines) {
    if (/^-\s/u.test(line) || line === '-') {
      if (current === null) head.push(...pending)
      current = { lead: current === null ? [] : pending, body: [line] }
      items.push(current)
      pending = []
    } else if (/^(?:#|\s*$|---|\.\.\.\s*$)/u.test(line)) {
      pending.push(line)
    } else if (current === null) {
      head.push(...pending, line)
      pending = []
    } else {
      current.body.push(...pending, line)
      pending = []
    }
  }
  return { head, items, tail: pending }
}

/** Top-level keys of one item's mapping, keyed by their YAML key name. */
function itemTopKeys(body) {
  const keys = new Map()
  const inline = /^-\s+/u.exec(body[0])
  let keyIndent
  if (inline !== null && body[0].slice(inline[0].length).trim().length > 0) {
    keyIndent = inline[0].length
  } else if (body[0].trim() === '-') {
    const next = body.slice(1).find(line => line.trim().length > 0 && !line.trim().startsWith('#'))
    keyIndent = next === undefined ? 2 : /^\s*/u.exec(next)[0].length
  } else {
    return keys
  }
  const lines = inline === null
    ? body
    : [`${' '.repeat(inline[0].length)}${body[0].slice(inline[0].length)}`, ...body.slice(1)]
  for (const line of lines) {
    const match = /^(\s*)(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\w-]*)):(?:\s*(.*))?$/u.exec(line)
    if (match === null || match[1].length !== keyIndent) continue
    const key = match[2] ?? match[3] ?? match[4]
    if (!keys.has(key)) keys.set(key, match[5] ?? '')
  }
  return keys
}

function isOwnedPatchItem(body) {
  const keys = itemTopKeys(body)
  // `insert:` operations belong to a bundle patch, never to this package's user rows.
  if (keys.has('insert')) return false
  const name = keys.has('name') ? scalarValue(keys.get('name')) : ''
  if (name === PACKAGE_NAME || name.startsWith(OWNED_MODULE_PREFIX)) return true
  if (!keys.has('id')) return false
  if (name) return false
  const id = scalarValue(keys.get('id'))
  return OWNED_ROW_IDS.includes(id)
}

/** Drop the profile patch rows this package owns; everything else stays byte for byte. */
export function rewritePatch(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  const { head, items, tail } = splitPatchItems(lines)
  const removedIds = []
  const kept = new Set()
  for (const item of items) {
    if (isOwnedPatchItem(item.body)) {
      const keys = itemTopKeys(item.body)
      const id = keys.has('id') ? scalarValue(keys.get('id')) : ''
      removedIds.push(id || '(no id)')
    } else kept.add(item)
  }
  if (removedIds.length === 0) return { text, removedIds }
  const out = [...head]
  for (const item of items) {
    out.push(...item.lead)
    if (kept.has(item)) out.push(...item.body)
  }
  out.push(...tail)
  if (kept.size === 0 && !out.some(line => line.trim() === '[]')) out.push('[]')
  return { text: `${out.join(eol)}${eol}`, removedIds }
}
