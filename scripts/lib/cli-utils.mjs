/**
 * Helpers shared by the package's `scripts/*.mjs` CLIs.
 *
 * Dependency direction is one-way: `scripts/` may import `plugin/lib/*`, never
 * the other way round (the Host plugin must load without `scripts/`). This
 * module therefore only re-exports what already lives under `plugin/lib/`.
 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export { MANAGED_MARKER, STORAGE_DOMAIN, resolveDshHome, writeFileAtomic } from '../../plugin/lib/shared.js'

/** `npm_execpath` basenames that are a pnpm JS entry (runnable through node). */
export const PNPM_JS_ENTRY_RE = /^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu
/**
 * `npm_execpath` basenames that are a native pnpm executable, spawnable directly.
 * Windows `pnpm.cmd` is deliberately excluded: it is a shell wrapper, so spawning
 * it without `shell: true` fails (EINVAL on Node >= 22.19) and going through a
 * shell would be an argument-injection surface. Callers handle `.cmd` themselves
 * via `PNPM_CMD_LAUNCHER_RE`.
 */
export const PNPM_BINARY_RE = /^pnpm(?:\.exe)?$/iu
/**
 * `npm_execpath` basenames that are the Windows `pnpm.cmd` shell wrapper. It is
 * pnpm, but it cannot be spawned without a shell (EINVAL on Node >= 22.19) and a
 * shell would be an argument-injection surface, so it is never executed: callers
 * detect it here to give an explicit message or fall back to direct removal.
 */
export const PNPM_CMD_LAUNCHER_RE = /^pnpm\.cmd$/iu

/**
 * True when the module at `importMetaUrl` is the script node was started with.
 * Realpath equality first (so a symlinked launcher still matches), then a
 * lexical `resolve` comparison when a path does not exist; win32 compares
 * case-insensitively.
 */
export function isMainModule(importMetaUrl) {
  if (!process.argv[1]) return false
  const self = fileURLToPath(importMetaUrl)
  const normalize = path => (process.platform === 'win32' ? path.toLowerCase() : path)
  try {
    return normalize(realpathSync(process.argv[1])) === normalize(realpathSync(self))
  } catch {
    return normalize(resolve(process.argv[1])) === normalize(resolve(self))
  }
}
