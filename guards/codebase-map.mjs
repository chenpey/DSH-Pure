#!/usr/bin/env node
/**
 * 代码库地图（纯 JS，零外部依赖）：列出目录与已有顶层导出，让「复用已有实现」不靠猜命名。
 *
 * 只读、零依赖：优先 `git ls-files`（1 秒超时），否则限深目录遍历；跳过依赖、构建产物、
 * 测试与生成文件，预算内优先共享目录（util / lib / service 等）。正则提取而非语法解析，
 * 漏掉嵌套或动态定义是已知上限：需要精确索引时再升级。
 *
 * 用法：node <dsh-pure>/guards/codebase-map.mjs [根目录] [--budget 2000] </dev/null
 */
import { execFileSync } from 'node:child_process'
import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_FILES = 2000
// shortcut: 候选集上限 10000（5×MAX_FILES），更大仓库需提高上限或改为流式索引
const MAX_CANDIDATES = MAX_FILES * 5
const TOTAL_BUDGET_MS = 950
const WALK_FALLBACK_BUDGET_MS = 400
const READ_MIN_BUDGET_MS = 250
const GIT_TIMEOUT_MS = 1000
const MAX_DEPTH = 4
const MAX_READ_BYTES = 65536
const MAX_MAP_BUDGET_BYTES = 16 * 1024

const SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|out|vendor|venv|\.venv|__pycache__|coverage|\.next|target|migrations|fixtures|tests?|__tests__|spec)(\/|$)/
const SKIP_FILE = /(^|\/)(test_[^/]*|[^/]*(_test|\.test|\.spec|\.gen|\.min|\.d)\.[a-z]+)$/i
const SHARED = /util|helper|lib|common|shared|service|component|hook|core|model|schema|api/i
const SAFE_PATH = /[\x00-\x1f\x7f]/
const NAME_RE = /^(?:type\s+)?(?:[\w$]+\s+as\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)$/

const PATTERNS = {
  py: [/^(?:async\s+)?def\s+([A-Za-z]\w*)/gm, /^class\s+([A-Za-z]\w*)/gm],
  js: [
    /^export\s+(?:default\s+)?(?:declare\s+|abstract\s+)*(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
    /^export(?:\s+type\s*|\s*)\{([^}]{0,4096})\}/gm,
  ],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm, /^type\s+([A-Z]\w*)/gm],
  rs: [/^pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+(\w+)/gm],
  rb: [/^\s*(?:def|class|module)\s+([A-Za-z][\w.]*)/gm],
  jvm: [/^\s*(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/gm],
  kt: [
    /^\s*(?:[a-z]+\s+)*fun\s+(?!interface\b)(?:<[^>]+>\s*)?(?:[A-Za-z_][\w.]*\.)?([A-Za-z_]\w*)/gm,
    /^\s*(?:[a-z]+\s+)*(?:class|interface|object)\s+([A-Za-z_]\w*)/gm,
    /^\s*(?:[a-z]+\s+)*typealias\s+([A-Za-z_]\w*)/gm,
  ],
  swift: [
    /^\s*(?:[a-z]+\s+)*func\s+([A-Za-z_]\w*)/gm,
    /^\s*(?:[a-z]+\s+)*(?:class|struct|enum|protocol|actor)\s+(?!func\b)([A-Za-z_]\w*)/gm,
    /^\s*(?:[a-z]+\s+)*typealias\s+([A-Za-z_]\w*)/gm,
  ],
  cs: [/^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new)\s+)*(?:record\s+struct|record\s+class|class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/gm],
  php: [/^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*(?:function|class|interface|trait|enum)\s+&?([A-Za-z_]\w*)/gm],
}

const LANG = {
  py: 'py',
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js',
  go: 'go',
  rs: 'rs',
  rb: 'rb',
  java: 'jvm',
  cs: 'cs',
  kt: 'kt',
  swift: 'swift',
  php: 'php',
}

function nowMs() {
  return performance.now()
}

function runGit(root, timeoutMs, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: Math.max(50, Math.min(GIT_TIMEOUT_MS, Math.floor(timeoutMs))),
    maxBuffer: 64 * 1024 * 1024,
  })
}

export function isCandidate(relPath) {
  const ext = extname(relPath).replace(/^\./, '').toLowerCase()
  if (!Object.hasOwn(LANG, ext)) return false
  const parts = relPath.split('/')
  if (parts.length - 1 > MAX_DEPTH) return false
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].startsWith('.')) return false
  }
  if (SAFE_PATH.test(relPath)) return false
  if (SKIP_DIR.test(relPath)) return false
  if (SKIP_FILE.test(relPath)) return false
  return true
}

function comparePriority(a, b) {
  const aShared = SHARED.test(a) ? 0 : 1
  const bShared = SHARED.test(b) ? 0 : 1
  if (aShared !== bShared) return aShared - bShared
  return a < b ? -1 : (a > b ? 1 : 0)
}

function selectTopCandidates(candidates) {
  candidates.sort(comparePriority)
  return candidates.length > MAX_CANDIDATES ? candidates.slice(0, MAX_CANDIDATES) : candidates
}

function isInsideOrSame(parentReal, childReal) {
  const rel = relative(parentReal, childReal)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))
}

function walkFiles(root, deadline) {
  const results = []
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length > 0) {
    if (nowMs() > deadline) break
    const { dir, depth } = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    const subdirs = []
    const files = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !entry.name.startsWith('.') && !SKIP_DIR.test(`${entry.name}/`)) {
          subdirs.push(entry.name)
        }
      } else if (entry.isFile()) {
        files.push(entry.name)
      }
    }
    files.sort()
    for (const name of files) {
      if (nowMs() > deadline) return selectTopCandidates(results)
      const relPath = relative(root, join(dir, name)).split(sep).join('/')
      if (isCandidate(relPath)) results.push(relPath)
    }
    subdirs.sort()
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push({ dir: join(dir, subdirs[i]), depth: depth + 1 })
    }
  }
  return selectTopCandidates(results)
}

function listFiles(root, deadline, limitMs) {
  try {
    const remaining = deadline - nowMs()
    if (remaining > 0) {
      const topOut = runGit(root, Math.min(GIT_TIMEOUT_MS, remaining), ['rev-parse', '--show-toplevel']).trim()
      const lsRemaining = deadline - nowMs()
      // rev-parse 慢成功耗尽 deadline 时不再发起 ls-files，直接回退目录遍历
      if (lsRemaining > 0 && topOut && isInsideOrSame(realpathSync(topOut), realpathSync(root))) {
        const listed = runGit(root, lsRemaining, ['ls-files', '--cached', '--others', '--exclude-standard'])
        const candidates = []
        const lines = listed.split(/\r?\n/)
        const parseDeadline = Math.min(limitMs - READ_MIN_BUDGET_MS, Math.max(deadline, nowMs() + READ_MIN_BUDGET_MS))
        for (const line of lines) {
          if (nowMs() > parseDeadline) break
          if (line && isCandidate(line)) candidates.push(line)
        }
        return selectTopCandidates(candidates)
      }
    }
  } catch {
    // 非 git 仓库，或 git 不可用/超时（rev-parse 失败时不再二次调用 ls-files）：退回目录遍历
  }
  return walkFiles(root, Math.min(limitMs - READ_MIN_BUDGET_MS, nowMs() + WALK_FALLBACK_BUDGET_MS))
}

export function namesIn(relPath, text) {
  const ext = extname(relPath).replace(/^\./, '').toLowerCase()
  const patterns = PATTERNS[LANG[ext]] ?? []
  const names = []
  const seen = new Set()
  for (const basePattern of patterns) {
    const pattern = new RegExp(basePattern.source, basePattern.flags)
    let match
    while ((match = pattern.exec(text)) !== null) {
      for (const rawPart of match[1].split(',')) {
        const parsed = NAME_RE.exec(rawPart.trim())
        if (parsed && parsed[1] !== 'default' && !parsed[1].startsWith('_') && !seen.has(parsed[1])) {
          seen.add(parsed[1])
          names.push(parsed[1])
        }
      }
    }
  }
  return names
}

function readHeadUtf8(filePath) {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(MAX_READ_BYTES)
    const bytesRead = readSync(fd, buf, 0, MAX_READ_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

export function buildMap(root, budget = 2000, deadline = nowMs() + TOTAL_BUDGET_MS) {
  const effectiveBudget = Number.isFinite(budget)
    ? Math.min(Math.max(Math.trunc(budget), 16), MAX_MAP_BUDGET_BYTES)
    : 2000
  const startMs = nowMs()
  const absRoot = resolve(root)
  const effectiveLimit = Math.min(
    deadline + WALK_FALLBACK_BUDGET_MS + READ_MIN_BUDGET_MS,
    startMs + TOTAL_BUDGET_MS + WALK_FALLBACK_BUDGET_MS + READ_MIN_BUDGET_MS,
  )
  const listed = listFiles(absRoot, Math.min(deadline, effectiveLimit - READ_MIN_BUDGET_MS), effectiveLimit)
  // listFiles 的 git 超时/目录遍历可能已耗尽原 deadline；在 effectiveLimit 内给读取阶段少量保底，
  // 避免候选集非空却输出空地图，同时不无视调用方传入的紧 deadline。
  const readDeadline = Math.min(effectiveLimit, Math.max(deadline, nowMs() + READ_MIN_BUDGET_MS))
  const files = []
  for (const relPath of listed) {
    if (files.length >= MAX_FILES || nowMs() > readDeadline) break
    try {
      const st = lstatSync(join(absRoot, relPath))
      if (st.isSymbolicLink() || !st.isFile()) continue
    } catch {
      continue
    }
    files.push(relPath)
  }

  const perDir = new Map()
  for (const relPath of files) {
    if (nowMs() > readDeadline) break
    let text
    try {
      text = readHeadUtf8(join(absRoot, relPath))
    } catch {
      continue
    }
    const names = namesIn(relPath, text)
    if (names.length > 0) {
      const dir = dirname(relPath)
      const key = dir === '.' ? '.' : dir.split(sep).join('/')
      if (!perDir.has(key)) perDir.set(key, [])
      perDir.get(key).push(names)
    }
  }

  const lines = []
  let used = 0
  let skipped = 0
  for (const [directory, perFile] of perDir.entries()) {
    const takePerFile = perFile.length > 8 ? 1 : 3
    const seen = new Set()
    const names = []
    for (const fileNames of perFile) {
      for (const name of fileNames.slice(0, takePerFile)) {
        if (!seen.has(name)) {
          seen.add(name)
          names.push(name)
        }
      }
    }
    const line = `${directory}/: ${names.slice(0, 30).join(', ')}${names.length > 30 ? ', ...' : ''}`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (used + lineBytes > effectiveBudget) {
      skipped++
      continue
    }
    lines.push(line)
    used += lineBytes + 1
  }

  if (lines.length === 0) return ''
  const tail = skipped > 0 ? `\n(另有 ${skipped} 个目录未列出)` : ''
  return `代码库地图（已有实现优先复用，细节再读文件）：\n${lines.join('\n')}${tail}`
}

function parseCliArgs(argv) {
  let root = '.'
  let budget = 2000
  let rootSet = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--budget' && i + 1 < argv.length) {
      budget = Number.parseInt(argv[++i], 10)
    } else if (arg.startsWith('--budget=')) {
      budget = Number.parseInt(arg.slice('--budget='.length), 10)
    } else if (!arg.startsWith('-') && !rootSet) {
      root = arg
      rootSet = true
    }
  }
  if (!Number.isFinite(budget)) budget = 2000
  // Bound both ends: the map is model-facing context, so a fat `--budget` must
  // not be able to flood the session with tens of kilobytes of export lines.
  return { root, budget: Math.min(Math.max(budget, 16), MAX_MAP_BUDGET_BYTES) }
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
  }
})()
if (isMain) {
  const { root, budget } = parseCliArgs(process.argv.slice(2))
  const text = buildMap(root, budget, nowMs() + TOTAL_BUDGET_MS)
  if (text) {
    process.stdout.write(`${text}\n`)
  } else {
    process.stderr.write('代码库地图：未识别到源文件导出（空仓库、语言未覆盖，或 --budget 过小）。\n')
    process.exit(1)
  }
}
