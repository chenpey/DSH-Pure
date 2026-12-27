/**
 * Scoped visual system for the DSH-Pure settings + audit UI.
 *
 * Uses the host's `--dsw-*` design tokens so light/dark themes and user font
 * preferences follow the rest of DeepSeek Harness. Plain CSS text keeps the
 * single-source esbuild pipeline unchanged (no second CSS artifact).
 */
import { NOTICE_FADE_MS } from './notice-timing.ts'

export const PURE_STYLES = `
.dsh-pure-root {
  display: block;
}
.dsh-pure-page,
.dsh-pure-audit {
  color: var(--dsw-alias-label-primary, #111827);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.dsh-pure-page *,
.dsh-pure-audit * { box-sizing: border-box; }
.dsh-pure-page {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 4px;
}

/* Hero / toolbar */
.dsh-pure-hero {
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
.dsh-pure-hero::after {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: radial-gradient(460px 180px at 100% 0%, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 14%, transparent), transparent 72%);
}
.dsh-pure-hero > * { position: relative; z-index: 1; }
.dsh-pure-hero-main { min-width: 220px; flex: 1 1 320px; }
.dsh-pure-title { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: 0.01em; }
.dsh-pure-subtitle {
  margin: 3px 0 0;
  max-width: 580px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #4b5563);
}
.dsh-pure-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

/* Buttons */
.dsh-pure-btn {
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
.dsh-pure-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05)); }
.dsh-pure-btn:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active, rgba(0, 0, 0, 0.09)); }
.dsh-pure-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  outline-offset: 2px;
}
.dsh-pure-btn:disabled { opacity: 0.48; cursor: not-allowed; }
.dsh-pure-btn--primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #111827));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
}
.dsh-pure-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #333333); }
.dsh-pure-btn--primary:active:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #333333); }
.dsh-pure-btn--link {
  height: auto;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-link, #4176e6);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.dsh-pure-btn--link:hover:not(:disabled) { background: transparent; }

/* Status chips */
.dsh-pure-chip {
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
.dsh-pure-chip--ok {
  border-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent);
  color: var(--dsw-alias-state-success-primary, #15803d);
}
.dsh-pure-chip--dirty {
  border-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 14%, transparent);
  color: var(--dsw-alias-state-warn-label, #b45309);
}
.dsh-pure-spinner {
  flex: none;
  width: 12px;
  height: 12px;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: dsh-pure-spin 0.8s linear infinite;
}

/* Alerts */
.dsh-pure-alert {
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
.dsh-pure-alert--error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 24%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 9%, transparent);
  color: var(--dsw-alias-state-error-primary, #b91c1c);
}
.dsh-pure-alert--success {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 24%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, #15803d);
}
.dsh-pure-alert--warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 26%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 10%, transparent);
  color: var(--dsw-alias-state-warn-label, #92400e);
}
/* Transient save notice: the settings page flips is-fading NOTICE_FADE_MS
   before unmounting the banner at noticeTtlMs(kind). */
.dsh-pure-alert--notice {
  transition: opacity ${NOTICE_FADE_MS}ms ease-in;
}
.dsh-pure-alert--notice.is-fading {
  opacity: 0;
}

/* Sections */
.dsh-pure-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 2px 12px;
  padding: 1px 2px 0;
}
.dsh-pure-section-title { font-size: 13px; font-weight: 600; }
.dsh-pure-section-hint { font-size: 12px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-pure-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(258px, 1fr));
  gap: 10px;
  align-items: start;
}

/* Role cards */
.dsh-pure-card {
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
.dsh-pure-card:hover {
  border-color: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14));
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.06);
}
.dsh-pure-role--design { --dsh-pure-accent: var(--dsw-alias-state-business-primary, #4176e6); }
.dsh-pure-role--designReview,
.dsh-pure-role--standaloneReview { --dsh-pure-accent: var(--dsw-alias-state-done-primary, #7c3aed); }
.dsh-pure-role--dev { --dsh-pure-accent: var(--dsw-alias-state-success-primary, #16a34a); }
.dsh-pure-role--review { --dsh-pure-accent: var(--dsw-alias-state-warn-primary, #d97706); }
.dsh-pure-role--scout,
.dsh-pure-role--research { --dsh-pure-accent: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-pure-card-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dsh-pure-role-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsh-pure-accent, var(--dsw-alias-label-tertiary, #6b7280));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsh-pure-accent, #6b7280) 18%, transparent);
}
.dsh-pure-role-name { font-size: 13px; font-weight: 600; }
.dsh-pure-role-key {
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
.dsh-pure-role-desc {
  margin: -2px 0 0;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}

/* Runner selector */
.dsh-pure-runner-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-pure-segmented {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.04));
}
.dsh-pure-seg {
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
.dsh-pure-seg:hover:not([aria-pressed="true"]) { color: var(--dsw-alias-label-primary, #111827); }
.dsh-pure-seg[aria-pressed="true"] {
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #111827);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
}
.dsh-pure-seg:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  outline-offset: 1px;
}
.dsh-pure-static-tag {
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
.dsh-pure-static-note { margin-left: 6px; font-size: 11px; color: var(--dsw-alias-label-caption, #9ca3af); }

/* Fields */
.dsh-pure-field { display: flex; flex-direction: column; min-width: 0; }
.dsh-pure-label {
  display: block;
  margin-bottom: 3px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.01em;
}
.dsh-pure-input {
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
.dsh-pure-input::placeholder { color: var(--dsw-alias-label-caption, #9ca3af); }
.dsh-pure-input:hover { border-color: var(--dsw-alias-border-l4, rgba(0, 0, 0, 0.2)); }
.dsh-pure-input:focus {
  outline: none;
  border-color: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-focus-ring-color, #4176e6) 18%, transparent);
}
.dsh-pure-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #dc2626);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 16%, transparent);
}
select.dsh-pure-input { appearance: auto; cursor: pointer; }
.dsh-pure-page textarea.dsh-pure-input {
  height: auto;
  min-height: 64px;
  padding: 6px 10px;
  line-height: 1.5;
  resize: vertical;
}
/* Role cards put the label beside its control so the 2-4 fields of a role fit
   on one or two rows instead of stacking one tall block per field. */
.dsh-pure-card[data-role] .dsh-pure-field {
  display: grid;
  grid-template-columns: 58px minmax(0, 1fr);
  align-items: center;
  gap: 3px 8px;
}
.dsh-pure-card[data-role] .dsh-pure-field > .dsh-pure-label { margin-bottom: 0; }
.dsh-pure-card[data-role] .dsh-pure-field > :not(.dsh-pure-label) { grid-column: 2; min-width: 0; }
/* Route card header: 「路由名 [input] … 删除路由」 on one row, no 路由 N title. */
.dsh-pure-route-head { flex-wrap: wrap; }
.dsh-pure-route-head > .dsh-pure-btn { margin-left: auto; }
.dsh-pure-route-name { display: flex; align-items: center; gap: 6px; flex: 1 1 240px; min-width: 0; }
.dsh-pure-route-name > .dsh-pure-label { margin-bottom: 0; white-space: nowrap; }
.dsh-pure-route-name > .dsh-pure-input { flex: 0 1 260px; width: auto; min-width: 120px; }
/* 「添加条目」row of a route card. */
.dsh-pure-route-add { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-pure-route-add .dsh-pure-label { margin-bottom: 0; }
.dsh-pure-route-add-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dsh-pure-route-add-row .dsh-pure-input { flex: 1 1 160px; width: auto; min-width: 0; }
.dsh-pure-route-add-row .dsh-pure-btn { height: 30px; }
.dsh-pure-inline-note {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.dsh-pure-inline-note--warn { color: var(--dsw-alias-state-warn-label, #b45309); }

/* Scenario group (design / dev / standalone review) */
.dsh-pure-scenario {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

/* Workflow card */
.dsh-pure-workflow {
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
.dsh-pure-workflow-copy { flex: 1 1 240px; min-width: 0; }
.dsh-pure-workflow-copy p { margin: 2px 0 0; }
.dsh-pure-workflow-fields { display: flex; flex-wrap: wrap; gap: 10px; }
.dsh-pure-workflow-fields .dsh-pure-field { width: 142px; }
.dsh-pure-footnote {
  margin: 0;
  padding: 0 2px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}

/* Loading skeletons */
.dsh-pure-skeleton {
  min-height: 150px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, 0.05));
  animation: dsh-pure-pulse 1.4s ease-in-out infinite;
}

/* Session audit view */
.dsh-pure-audit { display: flex; flex-direction: column; gap: 10px; }
.dsh-pure-audit-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dsh-pure-audit-title { font-size: 13px; font-weight: 600; }
.dsh-pure-audit-sub { font-size: 11px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-pure-audit-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dsh-pure-audit-toolbar .dsh-pure-section-hint { flex: 1 1 160px; }
.dsh-pure-audit-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(108px, 1fr));
  gap: 8px;
}
.dsh-pure-stat {
  min-width: 0;
  padding: 9px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill, #fafafa);
}
.dsh-pure-stat-label { font-size: 10px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-pure-stat-value {
  margin-top: 2px;
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dsh-pure-audit-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill, #fafafa);
}
.dsh-pure-audit-section-title { font-size: 12px; font-weight: 600; }
.dsh-pure-audit-empty { font-size: 11px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-pure-table-wrap { overflow-x: auto; }
.dsh-pure-table { width: 100%; border-collapse: collapse; font-size: 11px; }
.dsh-pure-table th {
  padding: 4px 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
}
.dsh-pure-table td {
  padding: 5px 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh-pure-table tr:last-child td { border-bottom: none; }
.dsh-pure-table th:not(:first-child),
.dsh-pure-table td:not(:first-child) { text-align: right; }

/* Agy run rows (session panel dsh-pure-agy) */
.dsh-pure-agy { display: flex; flex-direction: column; gap: 8px; }
.dsh-pure-agy-row {
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill, #fafafa);
}
.dsh-pure-agy-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  font-size: 11px;
  cursor: pointer;
}
.dsh-pure-agy-summary:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05)); }
.dsh-pure-agy-summary:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  outline-offset: -2px;
}
.dsh-pure-agy-summary .dsh-pure-btn { height: 24px; padding: 0 9px; font-size: 11px; }
.dsh-pure-agy-status {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption, #9ca3af);
}
.dsh-pure-agy-status--running {
  background: var(--dsw-alias-state-business-primary, #4176e6);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 18%, transparent);
}
.dsh-pure-agy-status--completed { background: var(--dsw-alias-state-success-primary, #16a34a); }
.dsh-pure-agy-status--failed { background: var(--dsw-alias-state-error-primary, #dc2626); }
.dsh-pure-agy-status--canceled { background: var(--dsw-alias-state-warn-primary, #d97706); }
.dsh-pure-agy-status--other { background: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-pure-agy-role {
  flex: none;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #111827);
}
.dsh-pure-agy-model {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.dsh-pure-agy-round {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  background: var(--dsw-alias-bg-secondary, rgba(107, 114, 128, 0.14));
}
.dsh-pure-agy-meta {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh-pure-agy-details {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px 10px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  font-size: 11px;
}
.dsh-pure-agy-detail-line { display: flex; flex-wrap: wrap; gap: 2px 8px; }
.dsh-pure-agy-detail-label {
  flex: none;
  width: 92px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.dsh-pure-agy-detail-value {
  flex: 1 1 180px;
  min-width: 0;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.dsh-pure-agy-output {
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

@keyframes dsh-pure-spin { to { transform: rotate(360deg); } }
@keyframes dsh-pure-pulse { 0%, 100% { opacity: 0.55; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .dsh-pure-spinner, .dsh-pure-skeleton { animation: none; }
  .dsh-pure-card, .dsh-pure-btn, .dsh-pure-input, .dsh-pure-seg, .dsh-pure-alert--notice { transition: none; }
  /* No fade without motion: keep the notice readable until it unmounts. */
  .dsh-pure-alert--notice.is-fading { opacity: 1; }
}
@media (max-width: 520px) {
  .dsh-pure-hero { padding: 12px; }
  .dsh-pure-actions { justify-content: flex-start; }
}
`
