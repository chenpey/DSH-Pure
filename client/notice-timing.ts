/**
 * Auto-dismiss timing for the transient save notices (`notice` in
 * `RoleModelSettings.tsx`) rendered by `SettingsStatusBanners.tsx`.
 *
 * Only transient save results auto-hide; persistent save warnings (e.g. Host
 * lacks `configEditor`, or edits landed during an in-flight save) and
 * state-derived warnings (agy 不可用、模型目录加载失败、子智能体授权关闭 …)
 * stay on screen until cleared by a subsequent edit/save/reload or until the
 * underlying condition clears.
 */
export type NoticeKind = 'success' | 'warn'

/** A save-result banner: success confirmation or save-time warning. */
export interface Notice {
  kind: NoticeKind
  text: string
  /** When true, the notice stays on screen instead of auto-dismissing. */
  persistent?: boolean
}

/** Whether a notice should arm auto-dismiss timers. */
export function noticeAutoDismisses(notice: Notice | null | undefined): boolean {
  return notice != null && notice.persistent !== true
}

/**
 * How long a transient notice stays visible. The last `NOTICE_FADE_MS` of that
 * window is the fade-out, and the settings page unmounts the banner at the end.
 * Warnings usually carry something to act on, so they outlive plain success
 * confirmations.
 */
export function noticeTtlMs(kind: NoticeKind): number {
  return kind === 'warn' ? 10000 : 5000
}

/** Fade-out window at the tail of the TTL (imported directly by `styles.ts`). */
export const NOTICE_FADE_MS = 320
