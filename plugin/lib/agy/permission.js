/**
 * Business permission policy for agy ACP tool calls (`plugin/lib/agy/permission.js`).
 *
 * This module is the ONLY agy-side consumer of workspace/writeSet rules; the
 * ACP client and run facade stay business-free and receive this policy by
 * injection.
 *
 * The strict read-only shell allowlist lives in `plugin/guard/readonly-shell.js`
 * (same security boundary as the other guards) and is re-exported here so the
 * existing `tests/agy-permission.test.mjs` import surface stays valid.
 */
import { relative, resolve, sep } from 'node:path'
import { isRecord, isStrictlyInside, resolveRealWithTail } from '../shared.js'
import { isPathInWriteSet, resolveWriteSetTargets } from '../delegation-boundary.js'
import { isReadOnlyShellCommand } from '../../guard/readonly-shell.js'
import { isSensitivePath } from '../../guard/path-guard.js'
import { loadRulePack } from '../../guard/rules.js'
import { checkWritePayload } from '../../guard/write-guard.js'

export { isReadOnlyShellCommand }

const WRITE_KINDS = new Set(['edit', 'delete', 'move'])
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

let cachedRulePack = null

function getRulePack() {
  if (cachedRulePack === null) {
    // Only cache successful loads so transient/tamper errors stay fail-closed on retry.
    cachedRulePack = loadRulePack()
  }
  return cachedRulePack
}

function firstStringValue(obj, keys) {
  for (const key of keys) {
    if (typeof obj[key] === 'string') return obj[key]
  }
  return null
}

function extractWriteGuardExec(toolCall, targetReal, cwdReal) {
  let wholeContent = null
  const edits = []
  const bags = toolCall?.rawInput === toolCall?.args
    ? [toolCall?.rawInput]
    : [toolCall?.rawInput, toolCall?.args]
  for (const bag of bags) {
    if (!isRecord(bag)) continue
    for (const key of WHOLE_FILE_KEYS) {
      if (typeof bag[key] !== 'string') continue
      if (wholeContent === null) wholeContent = bag[key]
      else edits.push({ content: bag[key] })
    }
    const bagOldText = firstStringValue(bag, OLD_TEXT_KEYS)
    let bagOldPaired = false
    for (const key of INCREMENTAL_TEXT_KEYS) {
      if (typeof bag[key] !== 'string') continue
      if (bagOldText !== null && !bagOldPaired) {
        edits.push({ new_string: bag[key], old_string: bagOldText })
        bagOldPaired = true
      } else {
        edits.push({ new_string: bag[key] })
      }
    }
    for (const editsKey of EDITS_ARRAY_KEYS) {
      if (!Array.isArray(bag[editsKey])) continue
      for (const item of bag[editsKey]) {
        if (!isRecord(item)) continue
        for (const key of WHOLE_FILE_KEYS) {
          if (typeof item[key] === 'string') edits.push({ content: item[key] })
        }
        const itemOldText = firstStringValue(item, OLD_TEXT_KEYS)
        let itemOldPaired = false
        for (const key of INCREMENTAL_TEXT_KEYS) {
          if (typeof item[key] !== 'string') continue
          if (itemOldText !== null && !itemOldPaired) {
            edits.push({ new_string: item[key], old_string: itemOldText })
            itemOldPaired = true
          } else {
            edits.push({ new_string: item[key] })
          }
        }
        if (Array.isArray(item.lines)) edits.push({ lines: item.lines })
      }
    }
  }
  if (wholeContent === null && edits.length === 0) return null
  return {
    name: wholeContent !== null ? 'write' : 'edit',
    arguments: {
      file_path: targetReal,
      ...(wholeContent !== null ? { content: wholeContent } : {}),
      ...(edits.length > 0 ? { edits } : {}),
    },
    agent: { session: { header: { cwd: cwdReal } } },
  }
}

function allow(reason) {
  return { action: 'allow', reason }
}

function deny(reason, category = null) {
  return category ? { action: 'deny', reason, category } : { action: 'deny', reason }
}

/**
 * Extract the target path from an agy `toolCall` using the field precedence
 * observed on the wire (`rawInput.Path` → `args.Path` → `locations[0].path`).
 */
export function resolveToolCallPath(toolCall) {
  const candidates = [
    toolCall?.rawInput?.Path,
    toolCall?.args?.Path,
    toolCall?.locations?.[0]?.path,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate
  }
  return null
}

// `agy` ships a per-tool-call escape hatch: when a sandboxed `run_command`
// fails it retries with `rawInput.BypassSandbox: true`. Any truthy flag whose
// key reads like "bypass / dangerously / skip permission" is refused before the
// kind dispatch so no role can be talked into leaking the sandbox boundary.
const BYPASS_KEY_RE = /bypass|dangerously|skip[-_ ]?permission/iu

export function findBypassRequest(toolCall) {
  for (const bag of [toolCall?.rawInput, toolCall?.args]) {
    if (bag === null || typeof bag !== 'object') continue
    for (const [key, value] of Object.entries(bag)) {
      if (BYPASS_KEY_RE.test(key) && value !== false && value !== null && value !== undefined && value !== '') {
        return key
      }
    }
  }
  return null
}

// `agy` can request a long-running background command via an `IsDaemon` flag
// (case/separator variants such as `is-daemon` or `is_daemon`): such a command
// outlives the turn outside every read-only shell and sandbox check, so it is
// refused for every role regardless of `canShell`.
const DAEMON_KEY_RE = /^is[-_ ]?daemon$/iu

function isDaemonRequest(toolCall) {
  for (const bag of [toolCall?.rawInput, toolCall?.args]) {
    if (bag === null || typeof bag !== 'object') continue
    for (const [key, value] of Object.entries(bag)) {
      if (DAEMON_KEY_RE.test(key) && value !== false && value !== null && value !== undefined && value !== '' && value !== 0) {
        return true
      }
    }
  }
  return false
}

export function buildAgyPermissionPolicy({ cwd, canWrite, canShell, canFetch = false, writeSet, commandCheck, readOnlySandbox = false, extraReadRoots = [], gitReadOnly = false, rulePackLoader = getRulePack }) {
  const cwdReal = resolveRealWithTail(cwd)
  const extraReadRootReals = []
  if (Array.isArray(extraReadRoots)) {
    for (const root of extraReadRoots) {
      if (typeof root !== 'string' || root.trim() === '') continue
      try {
        const real = resolveRealWithTail(root, { baseDir: cwdReal })
        if (typeof real === 'string' && real !== '') extraReadRootReals.push(real)
      } catch { /* ignore unresolvable extra read root */ }
    }
  }
  const hasWriteSet = Array.isArray(writeSet) && writeSet.length > 0
  // Compiled once per policy (also the fence for direct callers passing the
  // workspace root or escaping entries: nothing compiles -> every write is denied).
  const allowedReals = hasWriteSet ? resolveWriteSetTargets(cwdReal, writeSet) : []

  // `allowSame` is on for READ paths only: `read`/`search` may target the
  // workspace root itself (`Path: "."`), while every write kind must resolve to
  // a strict descendant so the root (or its parent) can never be modified.
  const insideCwd = (rawPath, { allowSame = false } = {}) => {
    try {
      const targetReal = resolveRealWithTail(rawPath, { baseDir: cwdReal })
      if (typeof targetReal !== 'string' || targetReal === '') return { ok: false, targetReal: null }
      return { ok: isStrictlyInside(cwdReal, targetReal, { allowSame }), targetReal }
    } catch {
      return { ok: false, targetReal: null }
    }
  }

  const insideExtraReadRoots = rawPath => {
    if (extraReadRootReals.length === 0) return false
    try {
      const targetReal = resolveRealWithTail(rawPath, { baseDir: cwdReal })
      if (typeof targetReal !== 'string' || targetReal === '') return false
      return extraReadRootReals.some(root => isStrictlyInside(root, targetReal, { allowSame: true }))
    } catch {
      return false
    }
  }

  return function permissionPolicy(toolCall) {
    const kind = toolCall?.kind

    // Hard floor: a tool call that asks to bypass the sandbox / permission
    // model is rejected for every role and every kind. Measured behaviour: when
    // a sandboxed `run_command` fails, `agy` retries the same command with
    // `rawInput.BypassSandbox: true`, which would defeat `--sandbox`.
    const bypassKey = findBypassRequest(toolCall)
    if (bypassKey !== null) {
      return deny(`工具请求绕过沙箱或权限模型（${bypassKey}），一律拒绝`, 'bypass_sandbox')
    }

    if (kind === 'think') return allow('思考操作直接放行')

    if (kind === 'read' || kind === 'search') {
      const rawPath = resolveToolCallPath(toolCall)
      // Measured on agy 1.6.7: the built-in `search_web` does NOT send
      // `session/request_permission` at all (no pending entry; the tool call
      // goes in_progress -> completed directly), so the host never sees it.
      // Allowing a path-less `search` is therefore forward-compat only: agy
      // 1.6.7 ships no filesystem search tool and there is no permission-request
      // evidence for a `search` with or without a Path. A `read` without a path
      // stays denied.
      if (rawPath === null && kind === 'search') return allow('工作区/联网搜索（无目标路径）放行')
      if (rawPath === null) {
        return deny(`${kind} 缺少目标路径，拒绝${kind === 'read' ? '读取' : '搜索'}`, 'path_missing')
      }
      const resolved = insideCwd(rawPath, { allowSame: true })
      if (resolved.ok) {
        let sensitive = false
        try {
          const pack = rulePackLoader()
          sensitive = isSensitivePath(rawPath, cwdReal, pack, { allowSafeCredentialPaths: true })
            || isSensitivePath(resolved.targetReal, cwdReal, pack, { allowSafeCredentialPaths: true })
        } catch {
          return deny(`敏感路径守卫不可用，fail-closed 拒绝读取/搜索：${rawPath}`, 'sensitive_path')
        }
        if (sensitive) {
          return deny(`禁止读取/搜索敏感路径：${rawPath}`, 'sensitive_path')
        }
        return allow('工作区内读取/搜索放行')
      }
      if (insideExtraReadRoots(rawPath)) return allow('内置技能只读目录读取/搜索放行')
      return deny(`禁止读取/搜索工作区外路径：${rawPath}`, 'path_outside_workspace')
    }

    if (WRITE_KINDS.has(kind)) {
      if (canWrite !== true) return deny(`未显式授予写权限（只读或未声明），禁止执行 ${kind} 写操作`, 'write_denied')
      const rawPath = resolveToolCallPath(toolCall)
      if (rawPath === null) return deny(`${kind} 缺少目标路径，拒绝写入`, 'path_missing')
      const resolved = insideCwd(rawPath)
      if (!resolved.ok) return deny(`禁止写入工作区外路径：${rawPath}`, 'write_outside_workspace')
      let pack
      let sensitive = false
      try {
        pack = rulePackLoader()
        sensitive = isSensitivePath(rawPath, cwdReal, pack, { allowSafeCredentialPaths: false })
          || isSensitivePath(resolved.targetReal, cwdReal, pack, { allowSafeCredentialPaths: false })
      } catch {
        return deny(`敏感路径守卫不可用，fail-closed 拒绝写入：${rawPath}`, 'sensitive_path')
      }
      if (sensitive) {
        return deny(`禁止写入敏感路径：${rawPath}`, 'sensitive_path')
      }
      if (hasWriteSet && !isPathInWriteSet(allowedReals, resolved.targetReal)) {
        const relPosix = relative(cwdReal, resolved.targetReal).split(sep).join('/')
        return deny(
          `目标路径不在授权 writeSet 白名单内：${relPosix}（允许写入路径，目录条目覆盖其下全部文件：${writeSet.join(', ')}）`,
          'write_outside_writeset',
        )
      }
      const guardExec = extractWriteGuardExec(toolCall, resolved.targetReal, cwdReal)
      if (guardExec !== null) {
        let rejection
        try {
          rejection = checkWritePayload(guardExec, pack)
        } catch {
          return deny('写入载荷守卫不可用，fail-closed 拒绝写入', 'write_guard_rejected')
        }
        if (typeof rejection === 'string' && rejection !== '') {
          return deny(rejection, 'write_guard_rejected')
        }
      }
      return allow('工作区内写操作符合权限与白名单约束')
    }

    if (kind === 'execute') {
      const cmd = toolCall?.rawInput?.CommandLine ?? toolCall?.args?.CommandLine
      if (typeof cmd !== 'string' || cmd.trim() === '') return deny('execute 缺少 CommandLine，拒绝执行', 'execute_missing_command')
      if (isDaemonRequest(toolCall)) {
        return deny('禁止 agy 启动后台常驻命令（IsDaemon），拒绝执行', 'daemon_denied')
      }
      if (typeof commandCheck !== 'function') return deny('命令审核器不可用，fail-closed 拒绝执行', 'command_guard_unavailable')
      // Always enforce the strict read-only shell allowlist whenever `canShell !== true`:
      // macOS `readOnlySandbox` (Seatbelt) blocks writes as OS-level defense-in-depth
      // but does not restrict workspace reads or outbound network.
      if (canShell !== true) {
        if (!isReadOnlyShellCommand(cmd, { cwd })) {
          return deny(
            canShell === false
              ? '只读角色仅允许可证明只读的 shell 检索命令，拒绝执行该命令'
              : '未显式授予 shell 权限且命令非只读，拒绝执行',
            'readonly_shell_allowlist',
          )
        }
        const readonlyRejection = commandCheck(cmd, { cwd })
        if (readonlyRejection) return deny(String(readonlyRejection), 'command_guard_rejected')
        return allow(readOnlySandbox === true ? '只读命令放行（通过只读白名单、命令安全检查与 OS 只读沙箱）' : '只读命令放行（通过命令安全检查）')
      }
      const rejection = commandCheck(cmd, gitReadOnly ? { cwd, gitReadOnly: true } : { cwd })
      if (rejection) return deny(String(rejection), 'command_guard_rejected')
      return allow('命令通过安全检查')
    }

    // `fetch` is granted only to roles whose DSH allowlist holds `web_fetch`
    // (research/design — both have `canFetch=true`), so both providers expose
    // the same network surface. agy's built-in `search_web` never asks for
    // permission (measured on agy 1.6.7: no `session/request_permission`, so it
    // never reaches this policy at all), hence this branch only governs URL
    // fetches.
    if (kind === 'fetch') {
      return canFetch === true
        ? allow('联网调研角色放行网络 fetch 请求')
        : deny('禁止 agy 发起网络 fetch 请求', 'fetch_denied')
    }

    return deny(`未知或未授权的工具类型：${String(kind)}`, 'unknown_kind')
  }
}
