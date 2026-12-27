/**
 * Auto-dismiss timing for the transient save notices (`notice` in
 * `RoleModelSettings.tsx`) rendered by `SettingsStatusBanners.tsx`.
 *
 * Only the save result auto-hides; state-derived warnings (agy 不可用、模型目录
 * 加载失败、子智能体授权关闭 …) describe conditions that are still true and
 * stay on screen until the condition clears.
 */
export type NoticeKind = 'success' | 'warn'

/** A transient save-result banner: success confirmation or save-time warning. */
export interface Notice {
  kind: NoticeKind
  text: string
}

/**
 * How long a notice stays fully readable. The last `NOTICE_FADE_MS` of that
 * window is the fade-out, and the settings page unmounts the banner at the end.
 * Warnings usually carry something to act on, so they outlive plain success
 * confirmations.
 */
export function noticeTtlMs(kind: NoticeKind): number {
  return kind === 'warn' ? 10000 : 5000
}

/** Fade-out window at the tail of the TTL (mirrored by the CSS transition). */
export const NOTICE_FADE_MS = 320
