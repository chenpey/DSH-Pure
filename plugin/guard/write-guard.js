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

export function checkWritePayload(exec, pack, { onWaiver = null } = {}) {
  const args = isRecord(exec?.arguments) ? exec.arguments : {}
  // Skip-only branch: disk stat/read failures or files >2MB never short-circuit the checks below.
  if (exec?.name === 'write'
    && typeof args.content === 'string'
    && typeof args.file_path === 'string'
    && args.file_path.trim().length > 0) {
    // `normalizePath` expands `~` like the path guard does; a plain `resolve` would
    // look up a literal `~/...` under the cwd, find nothing and silently skip the
    // redaction write-back comparison.
    const targetPath = normalizePath(args.file_path, cwdOf(exec))
    let diskText = null
    try {
      if (targetPath !== undefined) {
        const st = statSync(targetPath)
        if (st.isFile() && st.size <= 2 * 1024 * 1024) diskText = readFileSync(targetPath, 'utf8')
      }
    } catch { /* skip the disk comparison only; the payload checks below still run */ }
    if (diskText !== null) {
      const knownNames = new Set(
        [...(pack?.fixed ?? []), ...(pack?.contextual ?? []), pack?.contextualSecret]
          .filter(Boolean)
          .map(r => r.name),
      )
      // `[REDACTED:<Rule>]` multiset per known rule; unknown markers (e.g. doc examples)
      // are ignored, and the literal regex keeps no shared `lastIndex` state.
      const countKnown = text => {
        const counts = new Map()
        for (const m of text.matchAll(/\[REDACTED:([^\]\n]+)\]/gu)) {
          if (knownNames.has(m[1])) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
        }
        return counts
      }
      const payloadCounts = countKnown(args.content)
      const diskCounts = countKnown(diskText)
      for (const [name, count] of payloadCounts) {
        if (count > (diskCounts.get(name) ?? 0)) {
          return '整文件写入会让脱敏标记计数增加，疑似把脱敏视图写回磁盘；请重新读取原始文件，或改用 edit 增量修改。'
        }
      }
    }
  }

  const texts = []
  for (const key of ['content', 'new_string', 'newText', 'ReplacementContent']) {
    if (typeof args[key] === 'string') texts.push(args[key])
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (!isRecord(item)) continue
      for (const key of ['new_string', 'newText', 'content', 'ReplacementContent']) {
        if (typeof item[key] === 'string') texts.push(item[key])
      }
      if (Array.isArray(item.lines)) {
        for (const line of item.lines) {
          if (typeof line === 'string') texts.push(line)
        }
      }
    }
  }
  const pathIgnored = typeof args.file_path === 'string' && isPathGuardIgnored(args.file_path, cwdOf(exec))
  let waivedByIgnore = false
  let waivedByInline = false
  for (const text of texts) {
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
