/**
 * DSH-Pure global rules sync (`@local/dsh-pure/rules-sync`).
 *
 * Runs once per profile load so installing or updating the package leaves the
 * managed `$DSH_HOME/AGENTS.md` in step with the bundled rules without a
 * separate manual sync. Only the marked file itself is written: an unmanaged
 * `AGENTS.md`, a symlink or a shadowed skill copy is reported and left for the
 * explicit `dsh-pure-sync --apply` run.
 */
import { homedir } from 'node:os'
import { applySync, resolveDshHome } from './lib/rules-sync-core.js'
import { PACKAGE_ROOT } from './lib/shared.js'

export const name = 'dsh-pure-rules-sync'
export const inject = []
export { resolveDshHome }

/**
 * Bring `$DSH_HOME/AGENTS.md` in line with this package's bundled rules.
 * Read-only when the file is already in sync; never touches unmanaged files,
 * symlinks or `~/.agents/skills`.
 * @returns {{inSync: boolean, applied: boolean, blocked: boolean, skipped?: string, actions: object[], conflicts: object[], backupDir: string|null}}
 */
export function syncGlobalRules({ home = homedir(), dshHome = resolveDshHome(home), repoRoot = PACKAGE_ROOT } = {}) {
  const result = applySync({ home, dshHome, repoRoot, auto: true })
  return {
    inSync: result.inSync === true,
    applied: result.applied === true,
    blocked: result.blocked === true,
    ...(result.skipped === undefined ? {} : { skipped: result.skipped }),
    actions: result.actions ?? [],
    conflicts: result.conflicts ?? [],
    backupDir: result.backupDir ?? null,
  }
}

export function apply(ctx, config) {
  try {
    const overrides = config !== null && typeof config === 'object' ? config : {}
    const pick = value => (typeof value === 'string' && value.trim().length > 0 ? value : undefined)
    const result = syncGlobalRules({ home: pick(overrides.home), dshHome: pick(overrides.dshHome), repoRoot: pick(overrides.repoRoot) })
    if (result.skipped !== undefined) {
      ctx.logger?.warn?.(`dsh-pure-rules-sync: 跳过全局规则同步（${result.skipped}）`)
    } else if (result.blocked) {
      ctx.logger?.warn?.(`dsh-pure-rules-sync: 全局规则同步被阻断：${result.conflicts.map(item => item.target).join(', ')}`)
    } else if (result.applied) {
      const created = result.actions.every(action => action.previousKind === 'missing')
      const targets = result.actions.map(action => action.target).join(', ')
      ctx.logger?.info?.(created
        ? `dsh-pure-rules-sync: 已写入全局规则 ${targets}`
        : `dsh-pure-rules-sync: 已同步全局规则 ${targets}（备份 ${result.backupDir}）`)
    }
  } catch (error) {
    // A rules-sync failure must never stop the preset from loading.
    ctx.logger?.warn?.(`dsh-pure-rules-sync: 全局规则同步失败：${error instanceof Error ? error.message : String(error)}`)
    if (Array.isArray(error?.undoWarnings)) {
      for (const warning of error.undoWarnings) {
        ctx.logger?.warn?.(`dsh-pure-rules-sync: 全局规则同步 undo 警告：${warning}`)
      }
    }
  }
}
