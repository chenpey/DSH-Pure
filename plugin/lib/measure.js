/**
 * Shell-free, strictly read-only workspace measurement helper (`plugin/lib/measure.js`).
 *
 * Gives read-only subagent roles (`scout`, `design`, `review`) exact, deterministic
 * line/byte counts, match counts, and symbol-existence checks without granting
 * shell access. Every path is confined inside the active workspace (`cwd`) and
 * screened by `isSensitivePath` (fail-closed if rules cannot load).
 */
import { Buffer } from 'node:buffer'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { isSensitivePath } from '../guard/path-guard.js'
import { loadRulePack } from '../guard/rules.js'
import { isStrictlyInside, resolveRealWithTail } from './shared.js'

export const MEASURE_OPS = Object.freeze(['line_count', 'match_count', 'verify_symbols'])
export const MEASURE_MAX_PATHS = 64
export const MEASURE_MAX_CHECKS = 64
export const MEASURE_MAX_FILE_BYTES = 2 * 1024 * 1024
export const MEASURE_MAX_PATTERN_CHARS = 256
const MEASURE_MAX_HIT_LINES = 5
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f]/u

let cachedRulePack = null
function defaultLoadRulePack() {
  if (cachedRulePack === null) cachedRulePack = loadRulePack()
  return cachedRulePack
}

function resolveSafeMeasurePath(workspaceReal, rawPath, pack) {
  if (typeof rawPath !== 'string' || UNSAFE_CONTROL_RE.test(rawPath)) {
    return { ok: false, code: 'INVALID_ARGS', reason: 'path 必须是非空单行字符串' }
  }
  const trimmed = rawPath.trim()
  if (trimmed === '' || trimmed.length > 256 || isAbsolute(trimmed) || trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return { ok: false, code: 'INVALID_ARGS', reason: `path 必须是工作区相对路径：${trimmed || '(空)'}` }
  }
  let targetReal
  try {
    targetReal = resolveRealWithTail(trimmed, { baseDir: workspaceReal })
  } catch (error) {
    return { ok: false, code: 'INVALID_ARGS', reason: `路径无法解析（${trimmed}）：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!targetReal || !isStrictlyInside(workspaceReal, targetReal, { allowSame: false })) {
    return { ok: false, code: 'PATH_OUTSIDE_WORKSPACE', reason: `禁止度量工作区外路径：${trimmed}` }
  }
  let sensitive = true
  try {
    sensitive = isSensitivePath(trimmed, workspaceReal, pack, { allowSafeCredentialPaths: false })
      || isSensitivePath(targetReal, workspaceReal, pack, { allowSafeCredentialPaths: false })
  } catch {
    sensitive = true
  }
  if (sensitive) {
    return { ok: false, code: 'SENSITIVE_PATH', reason: `禁止度量敏感路径：${trimmed}` }
  }
  const rel = relative(workspaceReal, targetReal).split(sep).join('/')
  return { ok: true, rel, targetReal }
}

function readBoundedTextFile(targetReal) {
  let st
  try {
    st = statSync(targetReal)
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    return { exists: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (!st.isFile()) return { exists: true, isFile: false }
  if (st.size > MEASURE_MAX_FILE_BYTES) {
    return { exists: true, isFile: true, bytes: st.size, tooLarge: true }
  }
  try {
    const text = readFileSync(targetReal, 'utf8')
    return { exists: true, isFile: true, bytes: st.size, text }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    return { exists: true, isFile: true, bytes: st.size, unreadable: true, error: error instanceof Error ? error.message : String(error) }
  }
}

function countLines(text) {
  if (text === '') return 0
  const normalized = text.replace(/\r\n/gu, '\n')
  const parts = normalized.split('\n')
  return normalized.endsWith('\n') ? parts.length - 1 : parts.length
}

/**
 * Execute one bounded, read-only `easydev_measure` operation inside `workspaceCwd`.
 */
export function executeMeasure(workspaceCwd, args, { rulePackLoader = defaultLoadRulePack } = {}) {
  if (!args || typeof args !== 'object') {
    return { ok: false, code: 'INVALID_ARGS', reason: 'easydev_measure 需要参数对象与 op' }
  }
  const op = args.op
  if (typeof op !== 'string' || !MEASURE_OPS.includes(op)) {
    return { ok: false, code: 'INVALID_ARGS', reason: `op 必须是 ${MEASURE_OPS.join(' | ')} 之一` }
  }
  let workspaceReal
  try {
    workspaceReal = resolveRealWithTail(workspaceCwd)
  } catch (error) {
    return { ok: false, code: 'INVALID_CWD', reason: `工作区路径无效：${error instanceof Error ? error.message : String(error)}` }
  }
  let pack
  try {
    pack = rulePackLoader()
  } catch (error) {
    return { ok: false, code: 'GUARD_UNAVAILABLE', reason: `安全规则包不可用，fail-closed 拒绝度量：${error instanceof Error ? error.message : String(error)}` }
  }

  if (op === 'line_count') {
    const rawPaths = args.paths
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MEASURE_MAX_PATHS) {
      return { ok: false, code: 'INVALID_ARGS', reason: `line_count 需要 1..${MEASURE_MAX_PATHS} 条 paths` }
    }
    const files = []
    const missingPaths = []
    let totalLines = 0
    let totalBytes = 0
    for (const raw of rawPaths) {
      const resolved = resolveSafeMeasurePath(workspaceReal, raw, pack)
      if (!resolved.ok) return resolved
      const read = readBoundedTextFile(resolved.targetReal)
      if (!read.exists) {
        missingPaths.push(resolved.rel)
        files.push({ path: resolved.rel, exists: false, lines: 0, bytes: 0 })
        continue
      }
      if (!read.isFile) {
        files.push({ path: resolved.rel, exists: true, isDirectory: true, lines: 0, bytes: 0 })
        continue
      }
      if (read.tooLarge) {
        files.push({ path: resolved.rel, exists: true, tooLarge: true, bytes: read.bytes })
        totalBytes += read.bytes
        continue
      }
      if (read.unreadable) {
        files.push({ path: resolved.rel, exists: true, unreadable: true, bytes: read.bytes, error: read.error })
        continue
      }
      const lines = countLines(read.text)
      const bytes = Buffer.byteLength(read.text, 'utf8')
      totalLines += lines
      totalBytes += bytes
      files.push({ path: resolved.rel, exists: true, lines, bytes })
    }
    return { ok: true, op, totalLines, totalBytes, missingPaths, files }
  }

  if (op === 'match_count') {
    const pattern = args.pattern
    if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MEASURE_MAX_PATTERN_CHARS) {
      return { ok: false, code: 'INVALID_ARGS', reason: `match_count 需要 1..${MEASURE_MAX_PATTERN_CHARS} 字符的 pattern` }
    }
    const rawPaths = args.paths
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MEASURE_MAX_PATHS) {
      return { ok: false, code: 'INVALID_ARGS', reason: `match_count 需要 1..${MEASURE_MAX_PATHS} 条 paths` }
    }
    const literal = args.literal !== false
    const ignoreCase = args.ignoreCase === true
    let matcher
    if (literal) {
      const needle = ignoreCase ? pattern.toLowerCase() : pattern
      matcher = line => (ignoreCase ? line.toLowerCase() : line).includes(needle)
    } else {
      try {
        const re = new RegExp(pattern, ignoreCase ? 'iu' : 'u')
        matcher = line => re.test(line)
      } catch (error) {
        return { ok: false, code: 'INVALID_ARGS', reason: `无效正则 pattern：${error instanceof Error ? error.message : String(error)}` }
      }
    }
    const perFile = []
    let totalMatches = 0
    let filesWithMatches = 0
    for (const raw of rawPaths) {
      const resolved = resolveSafeMeasurePath(workspaceReal, raw, pack)
      if (!resolved.ok) return resolved
      const read = readBoundedTextFile(resolved.targetReal)
      if (!read.exists || !read.isFile || read.tooLarge || read.unreadable) {
        perFile.push({
          path: resolved.rel,
          exists: read.exists === true,
          count: 0,
          ...(read.tooLarge ? { tooLarge: true } : {}),
          ...(read.unreadable ? { unreadable: true } : {}),
        })
        continue
      }
      const lines = read.text.replace(/\r\n/gu, '\n').split('\n')
      let count = 0
      for (const line of lines) {
        if (matcher(line)) count += 1
      }
      totalMatches += count
      if (count > 0) filesWithMatches += 1
      perFile.push({ path: resolved.rel, exists: true, count })
    }
    return { ok: true, op, pattern, literal, totalMatches, filesWithMatches, perFile }
  }

  // op === 'verify_symbols'
  const rawChecks = args.checks
  if (!Array.isArray(rawChecks) || rawChecks.length === 0 || rawChecks.length > MEASURE_MAX_CHECKS) {
    return { ok: false, code: 'INVALID_ARGS', reason: `verify_symbols 需要 1..${MEASURE_MAX_CHECKS} 条 checks` }
  }
  const fileCache = new Map()
  const results = []
  const missing = []
  for (let i = 0; i < rawChecks.length; i++) {
    const entry = rawChecks[i]
    if (!entry || typeof entry !== 'object') {
      return { ok: false, code: 'INVALID_ARGS', reason: `checks[${i}] 必须是 { path, symbol } 对象` }
    }
    const symbol = typeof entry.symbol === 'string' ? entry.symbol.trim() : ''
    if (symbol === '' || symbol.length > 128 || UNSAFE_CONTROL_RE.test(symbol)) {
      return { ok: false, code: 'INVALID_ARGS', reason: `checks[${i}].symbol 必须是非空单行标识符（<=128 字符）` }
    }
    const resolved = resolveSafeMeasurePath(workspaceReal, entry.path, pack)
    if (!resolved.ok) return resolved
    let read = fileCache.get(resolved.targetReal)
    if (!read) {
      read = readBoundedTextFile(resolved.targetReal)
      fileCache.set(resolved.targetReal, read)
    }
    if (!read.exists || !read.isFile || read.tooLarge || read.unreadable) {
      const row = {
        path: resolved.rel,
        symbol,
        fileExists: read.exists === true && read.isFile === true,
        symbolFound: false,
        hitLines: [],
        ...(read.unreadable ? { unreadable: true } : {}),
      }
      results.push(row)
      missing.push(row)
      continue
    }
    const lines = read.text.replace(/\r\n/gu, '\n').split('\n')
    const hitLines = []
    for (let idx = 0; idx < lines.length; idx++) {
      if (lines[idx].includes(symbol)) {
        hitLines.push(idx + 1)
        if (hitLines.length >= MEASURE_MAX_HIT_LINES) break
      }
    }
    const symbolFound = hitLines.length > 0
    const row = { path: resolved.rel, symbol, fileExists: true, symbolFound, hitLines }
    results.push(row)
    if (!symbolFound) missing.push(row)
  }
  return { ok: true, op, checkedCount: results.length, missingCount: missing.length, missing, results }
}
