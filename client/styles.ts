/**
 * Scoped visual system for the EasyDev settings + session panel UI.
 *
 * Uses the host's `--dsw-*` design tokens so light/dark themes and user font
 * preferences follow the rest of DeepSeek Harness. Plain CSS text keeps the
 * single-source esbuild pipeline unchanged (no second CSS artifact).
 */
import { NOTICE_FADE_MS } from './notice-timing.ts'

export const EASYDEV_STYLES = `
.easydev-root {
  display: block;
}
.easydev-page,
.easydev-audit {
  color: var(--dsw-alias-label-primary, #111827);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.easydev-page *,
.easydev-audit * { box-sizing: border-box; }
.easydev-page {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 4px;
}

/* Hero / toolbar */
.easydev-hero {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 16px;
  padding: 12px 16px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-lg, 16px);
  background: linear-gradient(135deg, var(--dsw-alias-settings-card-fill, var(--dsw-alias-card-fill, #fafafa)), var(--dsw-alias-bg-module-platform, #f5f6f7));
}
.easydev-hero::after {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: radial-gradient(460px 180px at 100% 0%, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 14%, transparent), transparent 72%);
}
.easydev-hero > * { position: relative; z-index: 1; }
.easydev-hero-main { min-width: 220px; flex: 1 1 320px; }
.easydev-title { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: 0.01em; }
.easydev-subtitle {
  margin: 3px 0 0;
  max-width: 580px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #4b5563);
}
.easydev-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
/* Floating action bar pinned to the bottom of the settings scroll viewport so
   「重新加载」/「保存更改」 and the dirty chip stay reachable while editing the
   long role form. Kept out of .easydev-hero on purpose: the hero's
   overflow:hidden would make it the sticky scrollport and stop it sticking. */
.easydev-toolbar {
  position: sticky;
  bottom: 10px;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-lg, 16px);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #ffffff) 92%, transparent);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.12);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
}
/* In-viewport summary of the top banners (save errors / save notices / model
   catalog failures), clamped to two lines so a long routing error cannot grow
   the sticky bar; the full text is in the banner above and the title tooltip. */
.easydev-toolbar-status {
  flex: 1 1 200px;
  min-width: 0;
  padding: 3px 9px;
  border-radius: var(--dsw-radius-sm, 8px);
  font-size: 11px;
  line-height: 1.45;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}
.easydev-toolbar-status--ok {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent);
  color: var(--dsw-alias-state-success-primary, #15803d);
}
.easydev-toolbar-status--warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 14%, transparent);
  color: var(--dsw-alias-state-warn-label, #b45309);
}
.easydev-toolbar-status--error {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent);
  color: var(--dsw-alias-state-error-primary, #b91c1c);
}

/* Buttons */
.easydev-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #111827);
  font: inherit;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
}
.easydev-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05)); }
.easydev-btn:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active, rgba(0, 0, 0, 0.09)); }
.easydev-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  outline-offset: 2px;
}
.easydev-btn:disabled { opacity: 0.48; cursor: not-allowed; }
.easydev-btn--primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #111827));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
}
.easydev-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #333333); }
.easydev-btn--primary:active:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #333333); }
.easydev-btn--link {
  height: auto;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-link, #4176e6);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.easydev-btn--link:hover:not(:disabled) { background: transparent; }

/* Status chips */
.easydev-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.03));
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}
.easydev-chip--ok {
  border-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent);
  color: var(--dsw-alias-state-success-primary, #15803d);
}
.easydev-chip--dirty {
  border-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 14%, transparent);
  color: var(--dsw-alias-state-warn-label, #b45309);
}
.easydev-spinner {
  flex: none;
  width: 12px;
  height: 12px;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: easydev-spin 0.8s linear infinite;
}

/* Alerts */
.easydev-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 6px 10px;
  padding: 10px 12px;
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-sm, 8px);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.easydev-alert--error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 24%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 9%, transparent);
  color: var(--dsw-alias-state-error-primary, #b91c1c);
}
.easydev-alert--success {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 24%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, #15803d);
}
.easydev-alert--warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 26%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 10%, transparent);
  color: var(--dsw-alias-state-warn-label, #92400e);
}
/* Transient save notice: the settings page flips is-fading NOTICE_FADE_MS
   before unmounting the banner at noticeTtlMs(kind). */
.easydev-alert--notice {
  transition: opacity ${NOTICE_FADE_MS}ms ease-in;
}
.easydev-alert--notice.is-fading {
  opacity: 0;
}

/* Sections */
.easydev-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 2px 12px;
  padding: 1px 2px 0;
}
.easydev-section-title { font-size: 13px; font-weight: 600; }
.easydev-section-hint { font-size: 12px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.easydev-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(258px, 1fr));
  gap: 10px;
  /* Sibling cards in one scenario row share a height so their bottom edges line up. */
  align-items: stretch;
}

/* Role cards */
.easydev-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-card-fill, #fafafa);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.easydev-card:hover {
  border-color: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14));
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.06);
}
.easydev-role--design { --easydev-accent: var(--dsw-alias-state-business-primary, #4176e6); }
.easydev-role--designReview,
.easydev-role--standaloneReview { --easydev-accent: var(--dsw-alias-state-done-primary, #7c3aed); }
.easydev-role--dev { --easydev-accent: var(--dsw-alias-state-success-primary, #16a34a); }
.easydev-role--review { --easydev-accent: var(--dsw-alias-state-warn-primary, #d97706); }
.easydev-role--scout,
.easydev-role--research { --easydev-accent: var(--dsw-alias-label-tertiary, #6b7280); }
.easydev-card-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.easydev-role-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--easydev-accent, var(--dsw-alias-label-tertiary, #6b7280));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--easydev-accent, #6b7280) 18%, transparent);
}
.easydev-role-name { font-size: 13px; font-weight: 600; }
.easydev-role-key {
  margin-left: auto;
  padding: 1px 7px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.03));
  color: var(--dsw-alias-label-caption, #9ca3af);
  font-family: var(--ds-font-family-code, "SF Mono", Menlo, Consolas, monospace);
  font-size: 10px;
  white-space: nowrap;
}
.easydev-role-desc {
  margin: -2px 0 0;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}

/* Runner selector */
.easydev-runner-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.easydev-segmented {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.04));
}
.easydev-seg {
  appearance: none;
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #4b5563);
  font: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
}
.easydev-seg:hover:not([aria-pressed="true"]) { color: var(--dsw-alias-label-primary, #111827); }
.easydev-seg[aria-pressed="true"] {
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #111827);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
}
.easydev-seg:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  outline-offset: 1px;
}
.easydev-static-tag {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.03));
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-size: 11px;
  font-weight: 500;
}
.easydev-static-note { margin-left: 6px; font-size: 11px; color: var(--dsw-alias-label-caption, #9ca3af); }

/* Fields */
.easydev-field { display: flex; flex-direction: column; min-width: 0; }
.easydev-label {
  display: block;
  margin-bottom: 3px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.01em;
}
.easydev-input {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #111827);
  font: inherit;
  font-size: 12px;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.easydev-input::placeholder { color: var(--dsw-alias-label-caption, #9ca3af); }
.easydev-input:hover { border-color: var(--dsw-alias-border-l4, rgba(0, 0, 0, 0.2)); }
.easydev-input:focus {
  outline: none;
  border-color: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-focus-ring-color, #4176e6) 18%, transparent);
}
.easydev-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #dc2626);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 16%, transparent);
}
select.easydev-input { appearance: auto; cursor: pointer; }
.easydev-page textarea.easydev-input {
  height: auto;
  min-height: 64px;
  padding: 6px 10px;
  line-height: 1.5;
  resize: vertical;
}
/* Role cards put the label beside its control so the 2-4 fields of a role fit
   on one or two rows instead of stacking one tall block per field. */
.easydev-card[data-role] .easydev-field {
  display: grid;
  grid-template-columns: 58px minmax(0, 1fr);
  align-items: center;
  gap: 3px 8px;
}
.easydev-card[data-role] .easydev-field > .easydev-label { margin-bottom: 0; }
.easydev-card[data-role] .easydev-field > :not(.easydev-label) { grid-column: 2; min-width: 0; }
/* Card-level notes (按模型路由 explanation, agy catalog / DSH authorization
   warnings) sit below the fields, indented to the control column (label column
   + gap), so no card's field rows depend on its own note text. */
.easydev-card[data-role] > .easydev-inline-note { margin: 0 0 0 66px; }
/* Route card header: 「路由名 [input] … 删除路由」 on one row, no 路由 N title. */
.easydev-route-head { flex-wrap: wrap; }
.easydev-route-head > .easydev-btn { margin-left: auto; }
.easydev-route-name { display: flex; align-items: center; gap: 6px; flex: 1 1 240px; min-width: 0; }
.easydev-route-name > .easydev-label { margin-bottom: 0; white-space: nowrap; }
.easydev-route-name > .easydev-input { flex: 0 1 260px; width: auto; min-width: 120px; }
/* 「添加条目」row of a route card. */
.easydev-route-add { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.easydev-route-add .easydev-label { margin-bottom: 0; }
.easydev-route-add-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.easydev-route-add-row .easydev-input { flex: 1 1 160px; width: auto; min-width: 0; }
.easydev-route-add-row .easydev-btn { height: 30px; }
.easydev-inline-note {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.easydev-inline-note--warn { color: var(--dsw-alias-state-warn-label, #b45309); }

/* Scenario group (design / dev / standalone review) */
.easydev-scenario {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

/* Workflow card */
.easydev-workflow {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-card-fill, #fafafa);
}
.easydev-workflow-copy { flex: 1 1 240px; min-width: 0; }
.easydev-workflow-copy p { margin: 2px 0 0; }
.easydev-workflow-fields { display: flex; flex-wrap: wrap; gap: 10px; }
.easydev-workflow-fields .easydev-field { width: 142px; }
.easydev-footnote {
  margin: 0;
  padding: 0 2px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}

/* Loading skeletons */
.easydev-skeleton {
  min-height: 150px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, 0.05));
  animation: easydev-pulse 1.4s ease-in-out infinite;
}

/* Session panel shared layout (easydev-todo / easydev-agy) */
.easydev-audit { display: flex; flex-direction: column; gap: 10px; }
.easydev-audit-sub { font-size: 11px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.easydev-audit-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.easydev-audit-toolbar .easydev-section-hint { flex: 1 1 160px; }
.easydev-audit-empty { font-size: 11px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.easydev-table-wrap { overflow-x: auto; }
.easydev-table { width: 100%; border-collapse: collapse; font-size: 11px; }
.easydev-table th {
  padding: 4px 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
}
.easydev-table td {
  padding: 5px 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.easydev-table tr:last-child td { border-bottom: none; }
.easydev-table th:not(:first-child),
.easydev-table td:not(:first-child) { text-align: right; }

/* Agy run rows (session panel easydev-agy) */
.easydev-agy { display: flex; flex-direction: column; gap: 8px; }
.easydev-agy-row {
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill, #fafafa);
}
.easydev-agy-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  font-size: 11px;
  cursor: pointer;
}
.easydev-agy-summary:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05)); }
.easydev-agy-summary:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  outline-offset: -2px;
}
.easydev-agy-summary .easydev-btn { height: 24px; padding: 0 9px; font-size: 11px; }
.easydev-agy-status {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption, #9ca3af);
}
.easydev-agy-status--running {
  background: var(--dsw-alias-state-business-primary, #4176e6);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 18%, transparent);
}
.easydev-agy-status--completed { background: var(--dsw-alias-state-success-primary, #16a34a); }
.easydev-agy-status--failed { background: var(--dsw-alias-state-error-primary, #dc2626); }
.easydev-agy-status--canceled { background: var(--dsw-alias-state-warn-primary, #d97706); }
.easydev-agy-status--other { background: var(--dsw-alias-label-tertiary, #6b7280); }
.easydev-agy-role {
  flex: none;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #111827);
}
.easydev-agy-model {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.easydev-agy-round {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  background: var(--dsw-alias-bg-secondary, rgba(107, 114, 128, 0.14));
}
.easydev-agy-resumable {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  color: var(--dsw-alias-state-success-primary, #15803d);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 14%, transparent);
}
.easydev-agy-blocked {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-state-warn-label, #b45309);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 18%, transparent);
}
.easydev-agy-questions {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.easydev-agy-meta {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.easydev-agy-details {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px 10px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  font-size: 11px;
}
.easydev-agy-detail-line { display: flex; flex-wrap: wrap; gap: 2px 8px; }
.easydev-agy-detail-label {
  flex: none;
  width: 92px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.easydev-agy-detail-value {
  flex: 1 1 180px;
  min-width: 0;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.easydev-agy-output {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.03));
  color: var(--dsw-alias-label-primary, #111827);
  font-family: var(--ds-font-family-code, "SF Mono", Menlo, Consolas, monospace);
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow: auto;
}

/* Session todo progress panel (easydev-todo) */
.easydev-todo { display: flex; flex-direction: column; gap: 8px; }
.easydev-todo-progress {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill, #fafafa);
}
.easydev-todo-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
}
.easydev-todo-progress-count {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.easydev-todo-bar {
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.08));
  overflow: hidden;
}
.easydev-todo-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary, #16a34a);
  transition: width 0.2s ease;
}
.easydev-todo-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.easydev-todo-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill, #fafafa);
}
.easydev-todo-item-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.easydev-todo-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption, #9ca3af);
}
.easydev-todo-dot--running {
  background: var(--dsw-alias-state-business-primary, #4176e6);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 18%, transparent);
}
.easydev-todo-dot--in_progress { background: var(--dsw-alias-state-business-primary, #4176e6); }
.easydev-todo-dot--awaiting_review { background: var(--dsw-alias-state-warn-primary, #d97706); }
.easydev-todo-dot--shard_failed,
.easydev-todo-dot--blocked { background: var(--dsw-alias-state-error-primary, #dc2626); }
.easydev-todo-dot--done { background: var(--dsw-alias-state-success-primary, #16a34a); }
.easydev-todo-dot--skipped,
.easydev-todo-dot--pending { background: var(--dsw-alias-label-caption, #9ca3af); }
.easydev-todo-id {
  flex: none;
  font-family: var(--ds-font-family-code, "SF Mono", Menlo, Consolas, monospace);
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.easydev-todo-title {
  flex: 1 1 140px;
  min-width: 0;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.easydev-todo-title--done {
  color: var(--dsw-alias-label-tertiary, #6b7280);
  text-decoration: line-through;
}
.easydev-todo-pill {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #4b5563);
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.05));
}
.easydev-todo-pill--running,
.easydev-todo-pill--in_progress {
  color: var(--dsw-alias-state-business-primary, #2563eb);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 14%, transparent);
}
.easydev-todo-pill--awaiting_review {
  color: var(--dsw-alias-state-warn-label, #b45309);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 16%, transparent);
}
.easydev-todo-pill--shard_failed,
.easydev-todo-pill--blocked,
.easydev-todo-pill--failed-warn {
  color: var(--dsw-alias-state-error-primary, #b91c1c);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent);
}
.easydev-todo-pill--done {
  color: var(--dsw-alias-state-success-primary, #15803d);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 14%, transparent);
}
.easydev-todo-pill--stale {
  color: var(--dsw-alias-state-warn-label, #92400e);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 14%, transparent);
}
.easydev-todo-note {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  overflow-wrap: anywhere;
}
.easydev-todo-runs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.easydev-todo-run {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.08));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-size: 10px;
  line-height: 16px;
}
.easydev-todo-run--failed {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 28%, transparent);
  color: var(--dsw-alias-state-error-primary, #b91c1c);
}
.easydev-todo-run--running {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 28%, transparent);
  color: var(--dsw-alias-state-business-primary, #2563eb);
}

/* Composer dock compact todo card (easydev-todo-dock).
   Mirrors DSH's own TodoPanel: same slot (conversation.input.dock), same
   geometry and surface. Every token carries a fallback so the card also renders
   in a standalone page without the host theme. */
.easydev-todo-dock {
  box-sizing: border-box;
  flex: none;
  overflow: hidden;
  margin: 0 auto;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px));
  max-width: calc(var(--dsh-composer-card-max-width, 912px) - 4 * var(--dsh-composer-dock-inset, 8px));
  border: 0;
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-specific-menu, #ffffff);
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, none);
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
  /* The elevation token paints its hairline from this variable; like DSH's
     own TodoPanel, bind it locally so the stroke matches the official card. */
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.08));
  box-shadow: var(--dsw-elevation-panel, 0 2px 12px rgba(0, 0, 0, 0.12));
  color: var(--dsw-alias-label-primary, #111827);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  -webkit-font-smoothing: antialiased;
  /* The card surface and the scrolling list use the l2 scrollbar colors. */
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.easydev-todo-dock * { box-sizing: border-box; }
.easydev-todo-dock-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 6px 12px;
}
.easydev-todo-dock-header {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
  font-family: inherit;
  color: inherit;
}
.easydev-todo-dock-header:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #2563eb);
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs, 6px);
}
.easydev-todo-dock-lead {
  width: 16px;
  height: 16px;
  display: grid;
  flex: none;
  place-items: center;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.easydev-todo-dock-title {
  flex: none;
  font-size: 13px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #111827);
}
.easydev-todo-dock-progress {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.easydev-todo-dock-chevron {
  display: grid;
  flex: none;
  place-items: center;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.easydev-todo-dock-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 180px;
  overflow-y: auto;
}
.easydev-todo-dock-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary, #4b5563);
}
.easydev-todo-dock-glyph {
  display: grid;
  flex: none;
  place-items: center;
  width: 16px;
  height: 16px;
}
/* Solid states keep the 10px layout slot but paint one 6px currentColor core. */
.easydev-todo-dock-dot {
  position: relative;
  display: inline-block;
  flex: none;
  width: 10px;
  height: 10px;
  color: var(--dsw-alias-state-idle-primary, #9ca3af);
}
.easydev-todo-dock-dot::after {
  content: '';
  position: absolute;
  inset: 20%;
  border-radius: 50%;
  background: currentColor;
}
.easydev-todo-dock-dot--done { color: var(--dsw-alias-state-success-primary, #16a34a); }
.easydev-todo-dock-dot--error { color: var(--dsw-alias-state-error-primary, #dc2626); }
.easydev-todo-dock-dot--idle { color: var(--dsw-alias-state-idle-primary, #9ca3af); }
/* Rings are the sole non-dot states: a quiet track behind one arc that turns
   once per 1.5s, or a static warn ring for a finished shard awaiting review. */
.easydev-todo-dock-dot--ongoing,
.easydev-todo-dock-dot--awaiting {
  width: 14px;
  height: 14px;
  border: 1.5px solid color-mix(in srgb, currentColor 22%, transparent);
  border-radius: 50%;
}
.easydev-todo-dock-dot--ongoing {
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
/* Only the arc turns; the 14px box stays unrotated like the official spinner. */
.easydev-todo-dock-dot--ongoing::after {
  inset: -1.5px;
  box-sizing: border-box;
  border: 1.5px solid transparent;
  border-top-color: currentColor;
  border-right-color: currentColor;
  border-radius: 50%;
  background: transparent;
  animation: easydev-todo-dock-spin 1.5s linear infinite;
  will-change: transform;
}
.easydev-todo-dock-dot--awaiting {
  color: var(--dsw-alias-state-warn-primary, #d97706);
  border-color: currentColor;
}
.easydev-todo-dock-dot--awaiting::after { content: none; }
/* Figma strip is single-line; long items ellipsize with no inline expand. */
.easydev-todo-dock-content {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@keyframes easydev-todo-dock-spin { to { transform: rotate(360deg); } }

@keyframes easydev-spin { to { transform: rotate(360deg); } }
@keyframes easydev-pulse { 0%, 100% { opacity: 0.55; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .easydev-spinner, .easydev-skeleton { animation: none; }
  /* No spinning status ring without motion: the static arc stays readable. */
  .easydev-todo-dock-dot--ongoing::after { animation: none; will-change: auto; }
  .easydev-card, .easydev-btn, .easydev-input, .easydev-seg, .easydev-alert--notice { transition: none; }
  /* No fade without motion: keep the notice readable until it unmounts. */
  .easydev-alert--notice.is-fading { opacity: 1; }
}
@media (max-width: 520px) {
  .easydev-hero { padding: 12px; }
  .easydev-actions { justify-content: flex-start; }
  .easydev-toolbar { bottom: 8px; padding: 8px; justify-content: flex-start; }
}
`
