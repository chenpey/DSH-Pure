/**
 * Cross-realm agy feed registry (`plugin/lib/agy/feeds.js`).
 *
 * `cordis.patch.yml` isolates `easydevStateStore` / `easydevService` /
 * `easydevRoleDelegation` in the preset realm, so `ctx.get('easydevStateStore')` in
 * the root realm is always undefined — yet the `/easydev` RPC handler lives in
 * the root realm (`plugin/settings-rpc.js`). Both realms import
 * `plugin/lib/agy/index.js` by the same package-relative path, so they share
 * ONE ESM module instance (the same mechanism as `sharedAgyModelsState` in
 * `plugin/lib/agy/models.js`), and that instance is how preset-scoped agy runs
 * reach the root RPC.
 *
 * A feed is registered by `plugin/role-delegation.js`:
 *   - `listRuns(sessionId)` → `{ running, history, truncated? }`
 *   - `cancelRun(sessionId, runId)` → `{ runId, status, terminal, canceled, idempotent? }`
 *     and THROWS an `Error` carrying `.code` on failure (`AGY_RUN_NOT_FOUND`
 *     means "this runId is not in this feed").
 */
const feeds = new Set()

/** Register one agy feed; returns an idempotent dispose function. */
export function registerAgyFeed(feed) {
  feeds.add(feed)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    feeds.delete(feed)
  }
}

/** Snapshot of the currently registered feeds. */
export function listAgyFeeds() {
  return [...feeds]
}
