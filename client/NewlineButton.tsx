/**
 * EasyDev composer newline button (`NewlineButton.tsx`).
 *
 * Mobile Web soft keyboards send a plain Enter for the 「换行」 key, while the
 * DSH Web composer hard-binds Enter to submit (`fixed.send`; Shift+Enter is the
 * only newline key, and fixed shortcuts are not rebindable). This button is
 * registered into the session-scoped `conversation.input.right` list slot
 * (left of the model seat and the blue send button) and inserts exactly one
 * `\n` at the draft caret through DSH's own composer shell — the same
 * `shell.paste(text)` path a pasted multi-line text takes — so it never
 * submits the draft.
 *
 * Web only: the DSH Desktop (Electron) shell exposes `globalThis.dshDesktop`,
 * where a hardware keyboard already provides Shift+Enter, so the button
 * renders nothing there (and nothing when the host shell APIs are missing).
 */
import React from 'react'
import { getClientService } from './ctx-helper.ts'

const NEWLINE_BUTTON_STYLES = `
/* .standardControls is the flex row holding [conversation.input.right entries]
   + .model (display: contents), and the blue send button is its next sibling
   in .trailing. We render inside the right slot (DOM-first); order: 1 moves
   the button visually after the model seat so it sits right before send, as
   approved (DOM/tab order stays newline -> model). */
.easydev-composer-newline {
  order: 1;
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 32px;
  height: 32px;
  min-width: 32px;
  padding: 0;
  margin: 0;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 10%, transparent);
  color: var(--dsw-alias-state-business-primary, #2f5fd0);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
  transition: background-color 120ms ease, transform 80ms ease;
}
.easydev-composer-newline svg { display: block; }
.easydev-composer-newline:hover {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 16%, transparent);
}
.easydev-composer-newline:active { transform: scale(0.94); }
.easydev-composer-newline:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 22%, transparent);
}
`

/**
 * True in the DSH Web client (browser); false in the DSH Desktop Electron app,
 * whose preload bridge exposes `globalThis.dshDesktop` (same probe DSH's own
 * client packages use for desktop-only features).
 */
export function isWebComposerShell(): boolean {
  return typeof globalThis !== 'undefined' && !('dshDesktop' in globalThis)
}

/** Resolve the DSH composer shell (`conversation.input.for(actx)`) for a session. */
function composerShellOf(ctx: any, sessionId: string): any {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const sessions = getClientService(ctx, 'sessions')
  const actx = typeof sessions?.scope === 'function' ? sessions.scope(sessionId) : undefined
  if (!actx) return undefined
  const conversation = typeof actx.get === 'function' ? actx.get('conversation') : undefined
  const input = conversation?.input ?? getClientService(ctx, 'conversation')?.input
  return typeof input?.for === 'function' ? input.for(actx) : undefined
}

/**
 * Insert one newline into the session's composer draft at the caret (or at the
 * end when the draft was never focused). Returns true when the insertion was
 * attempted; blocked/read-only composers notify the user instead.
 */
export function insertComposerNewline(ctx: any, sessionId: string): boolean {
  const shell = composerShellOf(ctx, sessionId)
  if (!shell) return false
  if (typeof shell.paste !== 'function') {
    shell.notify?.('error', '当前无法插入换行：宿主版本不支持')
    return false
  }
  if (typeof shell.draftInitializationBlocked === 'function' && shell.draftInitializationBlocked()) {
    shell.notify?.('error', '当前无法插入换行：输入框只读或正在发送')
    return false
  }
  if (typeof shell.sessionAcceptsInsertion === 'function' && shell.sessionAcceptsInsertion() === false) {
    shell.notify?.('error', '当前无法插入换行：会话不可编辑')
    return false
  }
  shell.paste('\n')
  shell.focus?.()
  return true
}

export function NewlineButton(props: { insertNewline?: (() => boolean) | null }) {
  const insertNewline = props?.insertNewline
  if (typeof insertNewline !== 'function' || !isWebComposerShell()) return null
  const keepFocus = (event: any) => { event?.preventDefault?.() }
  return (
    <>
      <style>{NEWLINE_BUTTON_STYLES}</style>
      <button
        type="button"
        className="easydev-composer-newline"
        data-easydev-newline=""
        aria-label="插入换行"
        title="插入换行"
        onMouseDown={keepFocus}
        onClick={(event: any) => {
          event?.preventDefault?.()
          insertNewline()
        }}
      >
        <svg width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <path
            d="M13.5 4.5v5a3 3 0 0 1-3 3H4.8"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="m7.4 9.6-2.8 2.9 2.8 2.9"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </>
  )
}
