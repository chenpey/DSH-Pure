/**
 * Cross-realm todo feed registry (`plugin/lib/todo-feeds.js`).
 *
 * Mirrors `plugin/lib/agy/feeds.js`: `cordis.patch.yml` isolates
 * `easydevStateStore` / `easydevRoleDelegation` inside the preset realm, while
 * the `/easydev` RPC handler lives in the root realm (`plugin/settings-rpc.js`).
 * Both realms share this single ESM module instance so preset-scoped todo
 * snapshots reach the root RPC without leaking preset services.
 *
 * A feed is registered by `plugin/role-delegation.js`:
 *   - `getSnapshot(sessionId)` -> `{ version, nextSeq, updatedAt, items, summary }`
 */
const feeds = new Set()

/** Register one todo feed; returns an idempotent dispose function. */
export function registerTodoFeed(feed) {
  feeds.add(feed)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    feeds.delete(feed)
  }
}

/** Snapshot of the currently registered todo feeds. */
export function listTodoFeeds() {
  return [...feeds]
}
