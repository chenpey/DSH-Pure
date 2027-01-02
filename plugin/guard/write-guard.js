/**
 * Write/edit payload guardrail (`plugin/guard/write-guard.js`).
 *
 * Split out of `command-guard.js` because it guards a different surface (file
 * payloads, not shell commands) and shares none of the shell tokenizer:
 *  1. Refuses to write back a redacted view (payload would increase the known
 *     `[REDACTED:<Rule>]` marker counts compared with the file on disk).
 *  2. Refuses gateway placeholders that can never be restored into a file.
 *  3. Refuses payloads carrying a fixed-prefix secret.
 *
 * Known boundary: `bash` redirection / heredoc overwrites never reach here.
 */
import { readFileSync, statSync } from 'node:fs'
import { isRecord } from '../lib/shared.js'
import { GATEWAY_PLACEHOLDER_RE, findFixedSecret } from './rules.js'
import { cwdOf, normalizePath } from './path-guard.js'
import { isPathGuardIgnored, stripInlineAllowLines } from './waiver.js'

const WHOLE_FILE_KEYS = ['Content', 'content', 'CodeContent', 'codeContent']
const INCREMENTAL_TEXT_KEYS = [
  'Replacement', 'replacement',
  'ReplacementContent', 'replacementContent',
  'NewText', 'newText',
  'new_string', 'newString',
  'Text', 'text',
]
const OLD_TEXT_KEYS = [
  'Target', 'target',
  'TargetContent', 'targetContent',
  'OldText', 'oldText',
  'old_string', 'oldString',
]
const EDITS_ARRAY_KEYS = ['Edits', 'edits', 'ReplacementChunks', 'replacementChunks']
const MAX_DISK_COMPARE_BYTES = 2 * 1024 * 1024
const EDIT_REDACTION_DENY_MSG = '增量编辑会让脱敏标记计数增加，疑似把脱敏视图写回磁盘；请重新读取原始文件后再修改。'

function readDiskText(filePath, cwd) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) return null
  // `normalizePath` expands `~` like the path guard does; a plain `resolve` would
  // look up a literal `~/...` under the cwd, find nothing and silently skip the
  // redaction write-back comparison.
  const targetPath = normalizePath(filePath, cwd)
  try {
    if (targetPath !== undefined) {
      const st = statSync(targetPath)
      if (st.isFile() && st.size <= MAX_DISK_COMPARE_BYTES) return readFileSync(targetPath, 'utf8')
    }
  } catch { /* skip the disk comparison only; the payload checks below still run */ }
  return null
}

export function buildKnownRuleNames(pack) {
  return new Set(
    [...(pack?.fixed ?? []), ...(pack?.contextual ?? []), pack?.contextualSecret]
      .filter(Boolean)
      .map(r => r.name),
  )
}

export function findKnownRedactedMarker(text, pack) {
  if (typeof text !== 'string' || text === '') return null
  const knownNames = buildKnownRuleNames(pack)
  if (knownNames.size === 0) return null
  for (const m of text.matchAll(/\[REDACTED:([^\]\n]+)\]/gu)) {
    if (knownNames.has(m[1])) return m[1]
  }
  return null
}

function countKnownInText(text, knownNames, counts = new Map()) {
  // Known rule marker multiset; unknown markers (e.g. doc examples) are ignored,
  // and the literal regex keeps no shared `lastIndex` state.
  for (const m of text.matchAll(/\[REDACTED:([^\]\n]+)\]/gu)) {
    if (knownNames.has(m[1])) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
  }
  return counts
}

function countKnownAll(texts, knownNames) {
  const counts = new Map()
  for (const text of texts) countKnownInText(text, knownNames, counts)
  return counts
}

function hasCountIncrease(nextCounts, baseCounts) {
  for (const [name, count] of nextCounts) {
    if (count > (baseCounts.get(name) ?? 0)) return true
  }
  return false
}

function collectEditUnit(obj, includeLines, newTexts, oldTexts, state) {
  let unitWhole = 0
  let unitNew = 0
  for (const key of WHOLE_FILE_KEYS) {
    if (typeof obj[key] === 'string') {
      newTexts.push(obj[key])
      unitWhole += 1
    }
  }
  for (const key of INCREMENTAL_TEXT_KEYS) {
    if (typeof obj[key] === 'string') {
      newTexts.push(obj[key])
      unitNew += 1
    }
  }
  let hasLines = false
  if (includeLines && Array.isArray(obj.lines)) {
    hasLines = true
    for (const line of obj.lines) {
      if (typeof line === 'string') newTexts.push(line)
    }
  }
  const unitOld = []
  for (const key of OLD_TEXT_KEYS) {
    if (typeof obj[key] === 'string') unitOld.push(obj[key])
  }
  if (unitWhole > 0 || unitNew > 0 || hasLines) {
    state.unitCount += 1
    if (unitWhole === 0 && unitNew === 1 && unitOld.length === 1 && !hasLines) {
      oldTexts.push(unitOld[0])
    } else {
      state.allPairedWithOld = false
    }
  }
}

export function checkWritePayload(exec, pack, { onWaiver = null } = {}) {
  const args = isRecord(exec?.arguments) ? exec.arguments : {}
  const cwd = cwdOf(exec)
  // Skip-only branch: disk stat/read failures or files >2MB never short-circuit the checks below.
  if (exec?.name === 'write' && typeof args.content === 'string') {
    const diskText = readDiskText(args.file_path, cwd)
    if (diskText !== null) {
      const knownNames = buildKnownRuleNames(pack)
      const payloadCounts = countKnownInText(args.content, knownNames)
      const diskCounts = countKnownInText(diskText, knownNames)
      if (hasCountIncrease(payloadCounts, diskCounts)) {
        return '整文件写入会让脱敏标记计数增加，疑似把脱敏视图写回磁盘；请重新读取原始文件，或改用 edit 增量修改。'
      }
    }
  }

  const newTexts = []
  const oldTexts = []
  const pairState = { unitCount: 0, allPairedWithOld: true }
  collectEditUnit(args, false, newTexts, oldTexts, pairState)
  for (const editsKey of EDITS_ARRAY_KEYS) {
    if (!Array.isArray(args[editsKey])) continue
    for (const item of args[editsKey]) {
      if (!isRecord(item)) continue
      collectEditUnit(item, true, newTexts, oldTexts, pairState)
    }
  }

  if (exec?.name === 'edit' && newTexts.length > 0) {
    const knownNames = buildKnownRuleNames(pack)
    const newCounts = countKnownAll(newTexts, knownNames)
    if (newCounts.size > 0) {
      if (pairState.unitCount >= 1 && pairState.allPairedWithOld) {
        const oldCounts = countKnownAll(oldTexts, knownNames)
        if (hasCountIncrease(newCounts, oldCounts)) return EDIT_REDACTION_DENY_MSG
      }
      const diskText = readDiskText(args.file_path, cwd)
      if (diskText !== null) {
        const diskCounts = countKnownInText(diskText, knownNames)
        if (hasCountIncrease(newCounts, diskCounts)) return EDIT_REDACTION_DENY_MSG
      }
    }
  }

  const pathIgnored = typeof args.file_path === 'string' && isPathGuardIgnored(args.file_path, cwd)
  let waivedByIgnore = false
  let waivedByInline = false
  for (const text of newTexts) {
    // Gateway (Magpie) placeholders are reversible only inside the gateway pipeline; a
    // placeholder baked into a file can never be restored, so refuse to write it.
    if (GATEWAY_PLACEHOLDER_RE.test(text)) {
      return '写入内容包含疑似网关脱敏占位符，写入会把不可还原的占位符固化进文件，已阻断。'
    }
    if (pathIgnored) {
      if (typeof onWaiver === 'function' && !waivedByIgnore && findFixedSecret(text, pack)) {
        waivedByIgnore = true
        onWaiver({ ruleId: 'guard_ignore', summary: 'write fixed-secret waived by guard-ignore' })
      }
      continue
    }
    const stripped = stripInlineAllowLines(text)
    const hit = findFixedSecret(stripped, pack)
    if (hit) return `写入内容包含疑似敏感凭据（${hit}），已阻断。`
    if (typeof onWaiver === 'function' && !waivedByInline && stripped !== text && findFixedSecret(text, pack)) {
      waivedByInline = true
      onWaiver({ ruleId: 'inline_allow', summary: 'write fixed-secret waived by inline marker' })
    }
  }
  return undefined
}
