/**
 * Scoped stylesheet (`.dmm-*`) with 3-tier token cascade supporting:
 * 1. DSH Desktop & Web (`--dsw-alias-*` / `--dsw-focus-ring-color`, `body[data-ds-dark-theme]`)
 * 2. AGY MCP App (`--color-*` / `--font-sans` via `applyHostStyleVariables`, `:root[data-theme="dark"]`)
 * 3. Standalone Daemon Web UI (built-in light & dark fallbacks via `html.dark` / `[data-dmm-theme="dark"]`)
 */

const STYLE_ELEMENT_ID = 'magic-memory-styles'
const STYLE_PLUGIN_ATTR = 'magic-memory'

export const MAGIC_MEMORY_CSS = `
.dmm-page,
.dmm-root,
.dmm-header-action-btn {
  --dmm-bg: var(--dsw-alias-bg-base, var(--color-background-primary, #ffffff));
  --dmm-surface: var(--dsw-alias-card-fill, var(--color-background-secondary, #f7f8fa));
  --dmm-surface-raised: var(--dsw-alias-bg-layer-1, var(--color-background-primary, #ffffff));
  --dmm-surface-2: var(--dsw-alias-bg-layer-2, var(--color-background-primary, #ffffff));
  --dmm-surface-hover: var(--dsw-alias-interactive-bg-hover, var(--color-background-tertiary, rgba(38, 49, 72, 0.06)));
  --dmm-surface-active: var(--dsw-alias-interactive-bg-active, var(--color-background-tertiary, rgba(38, 49, 72, 0.1)));
  --dmm-border-subtle: var(--dsw-alias-border-l1, var(--color-border-secondary, rgba(0, 0, 0, 0.06)));
  --dmm-border: var(--dsw-alias-border-l2, var(--color-border-primary, rgba(0, 0, 0, 0.12)));
  --dmm-border-2: var(--dsw-alias-border-l3, var(--color-border-primary, rgba(0, 0, 0, 0.18)));
  --dmm-fg: var(--dsw-alias-label-primary, var(--color-text-primary, #0f1115));
  --dmm-fg-secondary: var(--dsw-alias-label-secondary, var(--color-text-secondary, #4b5563));
  --dmm-fg-muted: var(--dsw-alias-label-tertiary, var(--color-text-tertiary, #6b7280));
  --dmm-primary-fill: var(--dsw-alias-button-primary-fill, var(--color-text-primary, #0f1115));
  --dmm-primary-hover: var(--dsw-alias-button-primary-hover, color-mix(in srgb, var(--dmm-primary-fill) 86%, var(--dmm-bg)));
  --dmm-primary-fg: var(--dsw-alias-label-primary-foreground, var(--color-background-primary, #ffffff));
  --dmm-primary: var(--dsw-alias-state-business-primary, var(--color-ring-primary, #4176e6));
  --dmm-primary-soft: color-mix(in srgb, var(--dmm-primary) 12%, transparent);
  --dmm-primary-border: color-mix(in srgb, var(--dmm-primary) 34%, transparent);
  --dmm-ok: var(--color-text-success, #15803d);
  --dmm-warn: var(--dsw-alias-state-warn-label, var(--color-text-warning, #d97706));
  --dmm-danger: var(--dsw-alias-state-error-primary, var(--color-text-danger, #dc2626));
  --dmm-focus: var(--dsw-focus-ring-color, var(--color-ring-primary, rgba(65, 118, 230, 0.45)));
  --dmm-mask: var(--dsw-alias-bg-mask-2, rgba(15, 17, 21, 0.48));
  --dmm-switch-thumb: var(--dsw-alias-switch-thumb, var(--color-background-primary, #ffffff));
  --dmm-scrollbar-bg: var(--dsw-alias-scrollbar-bg-l1, rgba(128, 128, 128, 0.3));
  --dmm-scrollbar-hover: var(--dsw-alias-scrollbar-hover-l1, rgba(128, 128, 128, 0.5));
  --dmm-card-shadow: 0 1px 2px rgba(15, 17, 21, 0.04);
  --dmm-popover-shadow: 0 10px 28px rgba(15, 17, 21, 0.14), 0 2px 6px rgba(15, 17, 21, 0.06);
  --dmm-h-dsh: #4176e6;
  --dmm-h-agy: #8b5cf6;
  --dmm-h-mcp: #0d9488;
  --dmm-h-cli: #d97706;
  --dmm-font-sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif);
  --dmm-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
}

.dmm-page,
.dmm-root {
  color: var(--dmm-fg);
  background: var(--dmm-bg);
  color-scheme: light;
  font-family: var(--dmm-font-sans);
  font-size: 13px;
  line-height: 1.5;
  box-sizing: border-box;
  -webkit-font-smoothing: antialiased;
}

:is(body[data-ds-dark-theme], :root[data-theme="dark"], html.dark, [data-dmm-theme="dark"]) :is(.dmm-page, .dmm-root, .dmm-header-action-btn),
:is(.dmm-page, .dmm-root)[data-dmm-theme="dark"] {
  --dmm-bg: var(--dsw-alias-bg-base, var(--color-background-primary, #111318));
  --dmm-surface: var(--dsw-alias-card-fill, var(--color-background-secondary, #181b22));
  --dmm-surface-raised: var(--dsw-alias-bg-layer-1, var(--color-background-secondary, #1d212a));
  --dmm-surface-2: var(--dsw-alias-bg-layer-2, var(--color-background-tertiary, #252a35));
  --dmm-surface-hover: var(--dsw-alias-interactive-bg-hover, var(--color-background-tertiary, rgba(255, 255, 255, 0.08)));
  --dmm-surface-active: var(--dsw-alias-interactive-bg-active, var(--color-background-tertiary, rgba(255, 255, 255, 0.14)));
  --dmm-border-subtle: var(--dsw-alias-border-l1, var(--color-border-secondary, rgba(255, 255, 255, 0.08)));
  --dmm-border: var(--dsw-alias-border-l2, var(--color-border-primary, rgba(255, 255, 255, 0.14)));
  --dmm-border-2: var(--dsw-alias-border-l3, var(--color-border-primary, rgba(255, 255, 255, 0.22)));
  --dmm-fg: var(--dsw-alias-label-primary, var(--color-text-primary, #f1f5f9));
  --dmm-fg-secondary: var(--dsw-alias-label-secondary, var(--color-text-secondary, #cbd5e1));
  --dmm-fg-muted: var(--dsw-alias-label-tertiary, var(--color-text-tertiary, #94a3b8));
  --dmm-primary-fill: var(--dsw-alias-button-primary-fill, var(--color-text-primary, #f1f5f9));
  --dmm-primary-hover: var(--dsw-alias-button-primary-hover, color-mix(in srgb, var(--dmm-primary-fill) 86%, var(--dmm-bg)));
  --dmm-primary-fg: var(--dsw-alias-label-primary-foreground, var(--color-background-primary, #111318));
  --dmm-primary: var(--dsw-alias-state-business-primary, var(--color-ring-primary, #60a5fa));
  --dmm-ok: var(--color-text-success, #4ade80);
  --dmm-warn: var(--dsw-alias-state-warn-label, var(--color-text-warning, #fbbf24));
  --dmm-danger: var(--dsw-alias-state-error-primary, var(--color-text-danger, #f87171));
  --dmm-focus: var(--dsw-focus-ring-color, var(--color-ring-primary, rgba(96, 165, 250, 0.45)));
  --dmm-mask: var(--dsw-alias-bg-mask-2, rgba(0, 0, 0, 0.65));
  --dmm-switch-thumb: var(--dsw-alias-switch-thumb, #f8fafc);
  --dmm-scrollbar-bg: var(--dsw-alias-scrollbar-bg-l1, rgba(255, 255, 255, 0.22));
  --dmm-scrollbar-hover: var(--dsw-alias-scrollbar-hover-l1, rgba(255, 255, 255, 0.36));
  --dmm-card-shadow: none;
  --dmm-popover-shadow: 0 14px 36px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.28);
  --dmm-h-dsh: #60a5fa;
  --dmm-h-agy: #a78bfa;
  --dmm-h-mcp: #2dd4bf;
  --dmm-h-cli: #fbbf24;
  color-scheme: dark;
}

.dmm-root *, .dmm-root *::before, .dmm-root *::after, .dmm-page *, .dmm-page *::before, .dmm-page *::after {
  box-sizing: border-box;
}

.dmm-root, .dmm-page { display: flex; flex-direction: column; width: 100%; max-width: 100%; height: 100%; min-height: 0; }
.dmm-root { overflow-x: hidden; }
.dmm-page { min-height: 100vh; overflow: hidden; }
.dmm-page .dmm-root { max-width: 960px; margin: 0 auto; padding: 20px 28px 0; }

/* Shared Layout Primitives */
.dmm-stack, .dmm-filter-bar, .dmm-snapshot-list, .dmm-field, .dmm-title-block, .dmm-settings-row-info {
  display: flex; flex-direction: column; min-width: 0;
}
.dmm-stack { gap: 12px; }
.dmm-filter-bar { gap: 10px; }
.dmm-snapshot-list { gap: 8px; }
.dmm-field { gap: 6px; }
.dmm-title-block { gap: 4px; flex: 1 1 auto; }
.dmm-settings-row-info { gap: 2px; }

.dmm-row, .dmm-row-between, .dmm-section-head, .dmm-filter-strip, .dmm-search-bar, .dmm-chips, .dmm-meta {
  display: flex; align-items: center; flex-wrap: wrap; min-width: 0; max-width: 100%;
}
.dmm-row, .dmm-search-bar { gap: 8px; }
.dmm-row-between, .dmm-section-head, .dmm-filter-strip { justify-content: space-between; gap: 10px; }
.dmm-section-head { margin-top: 2px; }
.dmm-filter-strip { padding-bottom: 2px; }
.dmm-chips { gap: 4px; }
.dmm-meta { gap: 10px; font-size: 11.5px; font-variant-numeric: tabular-nums; color: var(--dmm-fg-muted); }

/* Header */
.dmm-header {
  position: relative; z-index: 20; display: flex; align-items: flex-start; justify-content: space-between;
  gap: 12px; padding: 12px 14px 10px; border-bottom: 1px solid var(--dmm-border-subtle); flex-shrink: 0; flex-wrap: wrap;
}
.dmm-page .dmm-header { padding: 0 0 16px; border-bottom: none; }
.dmm-title-group { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dmm-title-icon {
  display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px;
  border-radius: 7px; background: var(--dmm-primary-soft); color: var(--dmm-primary); flex-shrink: 0;
}
.dmm-page .dmm-title-icon { width: 30px; height: 30px; border-radius: 8px; }
.dmm-title {
  font-size: 14px; font-weight: 600; letter-spacing: -0.015em; color: var(--dmm-fg);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dmm-page .dmm-title { font-size: 19px; letter-spacing: -0.02em; }
.dmm-subtitle { font-size: 12.5px; color: var(--dmm-fg-muted); margin: 0; }
.dmm-header-controls { display: flex; align-items: center; gap: 8px; flex-shrink: 0; flex-wrap: wrap; max-width: 100%; }

/* Form Controls & Buttons */
.dmm-select, .dmm-input, .dmm-textarea {
  font: inherit; font-size: 13px; color: var(--dmm-fg); background: var(--dmm-surface-raised);
  border: 1px solid var(--dmm-border); border-radius: 8px; padding: 6px 10px; outline: none;
  min-width: 0; max-width: 100%; transition: border-color 120ms ease, box-shadow 120ms ease;
}
.dmm-select {
  color-scheme: inherit; height: 36px; min-width: 148px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: space-between; gap: 8px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dmm-field .dmm-select { width: 100%; }
.dmm-select,
.dmm-select::picker(select) {
  appearance: base-select;
}
.dmm-select::picker-icon {
  color: var(--dmm-fg-muted); font-size: 10px; margin-inline-start: auto; flex-shrink: 0;
  transition: transform 160ms cubic-bezier(0.16, 1, 0.3, 1);
}
.dmm-select:open::picker-icon { transform: rotate(180deg); }
.dmm-select::picker(select) {
  color-scheme: inherit;
  background: var(--dmm-surface-raised); color: var(--dmm-fg);
  border: 1px solid var(--dmm-border); border-radius: 10px;
  box-shadow: var(--dmm-popover-shadow); padding: 4px; margin-block: 4px;
  min-width: max(anchor-size(width), 200px); max-width: min(320px, 90vw); max-height: min(320px, 60vh);
  overflow-y: auto; scrollbar-width: thin;
  opacity: 0; transform: translateY(-4px) scale(0.98);
  transition:
    display 140ms ease,
    overlay 140ms ease,
    opacity 140ms cubic-bezier(0.16, 1, 0.3, 1),
    transform 140ms cubic-bezier(0.16, 1, 0.3, 1);
  transition-behavior: allow-discrete;
}
.dmm-select:open::picker(select) { opacity: 1; transform: translateY(0) scale(1); }
@starting-style {
  .dmm-select:open::picker(select) { opacity: 0; transform: translateY(-4px) scale(0.98); }
}
.dmm-select:hover, .dmm-input:hover, .dmm-textarea:hover { border-color: var(--dmm-border-2); }
.dmm-select:focus-visible, .dmm-input:focus-visible, .dmm-textarea:focus-visible {
  border-color: var(--dmm-primary); box-shadow: 0 0 0 2.5px var(--dmm-focus);
}
.dmm-select-compact {
  height: 32px; min-width: 148px; max-width: 210px; font-size: 12.5px; font-weight: 500;
  padding: 4px 10px; background-color: var(--dmm-surface);
}
.dmm-select option {
  display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 6px;
  font-size: 12.5px; line-height: 1.35; background: transparent; color: var(--dmm-fg);
  cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  transition: background 100ms ease, color 100ms ease;
}
.dmm-select option:hover, .dmm-select option:focus-visible { background: var(--dmm-surface-hover); outline: none; }
.dmm-select option:checked { background: var(--dmm-primary-soft); color: var(--dmm-primary); font-weight: 600; }
.dmm-select option::checkmark { order: 1; margin-inline-start: auto; color: var(--dmm-primary); font-size: 11px; }
.dmm-select optgroup { background: transparent; color: var(--dmm-fg-muted); font-size: 11px; font-weight: 600; padding: 4px 0 2px; }
.dmm-select optgroup legend { padding: 4px 10px 2px; color: var(--dmm-fg-muted); font-size: 11px; font-weight: 600; letter-spacing: 0.02em; }
.dmm-select::picker(select)::-webkit-scrollbar { width: 6px; }
.dmm-select::picker(select)::-webkit-scrollbar-track { background: transparent; }
.dmm-select::picker(select)::-webkit-scrollbar-thumb { background: var(--dmm-scrollbar-bg); border-radius: 999px; }
.dmm-select::picker(select)::-webkit-scrollbar-thumb:hover { background: var(--dmm-scrollbar-hover); }
.dmm-range { width: 100%; accent-color: var(--dmm-primary); cursor: pointer; }
.dmm-checkbox {
  display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--dmm-fg-secondary);
  cursor: pointer; user-select: none;
}
.dmm-checkbox input[type="checkbox"] { accent-color: var(--dmm-primary); width: 14px; height: 14px; margin: 0; cursor: pointer; flex-shrink: 0; }

.dmm-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 12px;
  font: inherit; font-size: 12.5px; font-weight: 500; border-radius: 8px; border: 1px solid var(--dmm-border);
  background: var(--dmm-surface-raised); color: var(--dmm-fg); cursor: pointer; white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
}
.dmm-btn:hover:not(:disabled) { background: var(--dmm-surface-hover); border-color: var(--dmm-border-2); }
.dmm-btn:focus-visible { outline: none; box-shadow: 0 0 0 2.5px var(--dmm-focus); }
.dmm-btn:disabled { opacity: 0.48; cursor: not-allowed; }
.dmm-btn-sm { height: 26px; padding: 0 9px; font-size: 12px; border-radius: 6px; }
.dmm-btn-primary { background: var(--dmm-primary-fill); border-color: transparent; color: var(--dmm-primary-fg); }
.dmm-btn-primary:hover:not(:disabled) { background: var(--dmm-primary-hover); border-color: transparent; color: var(--dmm-primary-fg); }
.dmm-btn-primary:disabled { opacity: 0.34; }
.dmm-btn-ghost { background: transparent; border-color: transparent; color: var(--dmm-fg-secondary); height: 26px; padding: 0 8px; font-size: 12px; border-radius: 6px; }
.dmm-btn-ghost:hover:not(:disabled) { background: var(--dmm-surface-hover); border-color: transparent; color: var(--dmm-fg); }
.dmm-btn-danger { color: var(--dmm-danger); }
.dmm-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dmm-danger) 10%, transparent); color: var(--dmm-danger); }

/* Navigation Tabs */
.dmm-tabs {
  display: flex; align-items: center; gap: 4px; padding: 0 12px; border-bottom: 1px solid var(--dmm-border);
  flex-shrink: 0; overflow-x: auto; scrollbar-width: none;
}
.dmm-tabs::-webkit-scrollbar { display: none; }
.dmm-page .dmm-tabs { padding: 0; gap: 6px; }
.dmm-root[data-variant="sidebar"] .dmm-tabs,
.dmm-root.dmm-sidebar .dmm-tabs { padding: 0 6px; gap: 2px; }
.dmm-root[data-variant="sidebar"] .dmm-tab,
.dmm-root.dmm-sidebar .dmm-tab { padding: 7px 6px; font-size: 11.5px; gap: 4px; }
.dmm-root[data-variant="sidebar"] .dmm-tab svg,
.dmm-root.dmm-sidebar .dmm-tab svg { width: 12px; height: 12px; flex-shrink: 0; }
.dmm-root[data-variant="sidebar"] .dmm-tab-count,
.dmm-root.dmm-sidebar .dmm-tab-count { min-width: 16px; line-height: 14px; font-size: 10px; padding: 1px 4px; }
.dmm-root[data-variant="sidebar"] .dmm-seg-btn,
.dmm-root.dmm-sidebar .dmm-seg-btn { padding: 3px 6px; font-size: 11px; }
.dmm-root[data-variant="sidebar"] .dmm-field-row,
.dmm-root.dmm-sidebar .dmm-field-row { grid-template-columns: minmax(0, 1fr); }

.dmm-tab {
  position: relative; display: inline-flex; align-items: center; gap: 6px; padding: 9px 12px;
  font: inherit; font-size: 13px; font-weight: 500; color: var(--dmm-fg-muted); background: transparent;
  border: none; border-bottom: 2px solid transparent; margin-bottom: -1px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0; transition: color 120ms ease, border-color 120ms ease;
}
.dmm-tab:hover, .dmm-tab:focus-visible { outline: none; color: var(--dmm-fg); }
.dmm-tab[aria-selected="true"] { color: var(--dmm-fg); font-weight: 600; border-bottom-color: var(--dmm-primary); }
.dmm-tab-count {
  font-variant-numeric: tabular-nums; font-size: 11px; font-weight: 500; line-height: 18px; min-width: 18px;
  text-align: center; padding: 0 6px; border-radius: 999px; background: var(--dmm-surface);
  border: 1px solid var(--dmm-border-subtle); color: var(--dmm-fg-muted);
}
.dmm-tab[aria-selected="true"] .dmm-tab-count { background: var(--dmm-primary-soft); border-color: var(--dmm-primary-border); color: var(--dmm-primary); }

/* Banners & Scrollable Body */
.dmm-banner {
  margin: 12px 14px 0; padding: 9px 12px; border-radius: 9px; font-size: 12.5px; display: flex;
  align-items: center; justify-content: space-between; gap: 10px; flex-shrink: 0; word-break: break-word;
}
.dmm-page .dmm-banner { margin: 14px 0 0; }
.dmm-banner-error { background: color-mix(in srgb, var(--dmm-danger) 9%, var(--dmm-bg)); border: 1px solid color-mix(in srgb, var(--dmm-danger) 28%, transparent); color: var(--dmm-danger); }
.dmm-banner-info { background: color-mix(in srgb, var(--dmm-primary) 9%, var(--dmm-bg)); border: 1px solid var(--dmm-primary-border); color: var(--dmm-fg); }

.dmm-body {
  flex: 1; min-height: 0; min-width: 0; overflow-y: auto; overflow-x: hidden;
  padding: 14px; display: flex; flex-direction: column; gap: 14px;
}
.dmm-page .dmm-body { padding: 18px 10px 32px 0; margin-right: -10px; gap: 16px; }

/* Search, Segmented Controls & Chips */
.dmm-search-wrap { position: relative; flex: 1 1 260px; min-width: 0; max-width: 100%; display: flex; align-items: center; }
.dmm-search-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; max-width: 100%; }
.dmm-search-icon { position: absolute; left: 11px; color: var(--dmm-fg-muted); pointer-events: none; display: inline-flex; }
.dmm-search-wrap .dmm-input {
  width: 100%; height: 36px; padding-left: 34px; padding-right: 68px; border-radius: 10px;
  background: var(--dmm-surface); border-color: var(--dmm-border-subtle);
}
.dmm-search-wrap .dmm-input:hover { border-color: var(--dmm-border); }
.dmm-search-wrap .dmm-input:focus-visible { background: var(--dmm-bg); border-color: var(--dmm-primary); }
.dmm-search-submit {
  position: absolute; right: 5px; height: 26px; padding: 0 10px; border-radius: 7px; border: none;
  background: var(--dmm-surface-hover); color: var(--dmm-fg-secondary); font: inherit; font-size: 12px;
  font-weight: 500; cursor: pointer; transition: background 120ms ease, color 120ms ease;
}
.dmm-search-submit:hover:not(:disabled) { background: var(--dmm-surface-active); color: var(--dmm-fg); }
.dmm-search-bar .dmm-btn-primary { height: 36px; padding: 0 14px; border-radius: 10px; }
.dmm-root[data-variant="sidebar"] .dmm-search-bar,
.dmm-root.dmm-sidebar .dmm-search-bar { flex-direction: column; flex-wrap: nowrap; align-items: stretch; width: 100%; }
.dmm-root[data-variant="sidebar"] .dmm-search-wrap,
.dmm-root.dmm-sidebar .dmm-search-wrap { flex: 0 0 auto; width: 100%; max-width: 100%; }
.dmm-root[data-variant="sidebar"] .dmm-search-actions,
.dmm-root.dmm-sidebar .dmm-search-actions { flex: 0 0 auto; width: 100%; max-width: 100%; justify-content: space-between; }

.dmm-score-details {
  margin-top: 2px; border-top: 1px solid var(--dmm-border-subtle); padding-top: 7px;
}
.dmm-score-summary {
  font-size: 11.5px; font-weight: 500; color: var(--dmm-fg-muted); cursor: pointer; user-select: none;
  display: inline-flex; align-items: center; gap: 6px;
}
.dmm-score-summary:hover { color: var(--dmm-fg-secondary); }
.dmm-score-grid {
  margin-top: 7px; display: flex; flex-wrap: wrap; gap: 6px;
}

.dmm-segmented {
  display: inline-flex; align-items: center; align-self: flex-start; width: fit-content;
  padding: 2px; border-radius: 8px; background: var(--dmm-surface);
  border: 1px solid var(--dmm-border-subtle); gap: 2px; max-width: 100%; flex-wrap: wrap;
}
.dmm-segmented[data-disabled="true"] { opacity: 0.56; }
.dmm-seg-btn {
  font: inherit; font-size: 12px; font-weight: 500; padding: 3.5px 9px; border-radius: 6px; border: none;
  background: transparent; color: var(--dmm-fg-muted); cursor: pointer; white-space: nowrap;
  transition: background 120ms ease, color 120ms ease;
}
.dmm-seg-btn:hover:not(:disabled) { color: var(--dmm-fg); }
.dmm-seg-btn:disabled { cursor: not-allowed; opacity: 0.65; }
.dmm-seg-btn[data-active="true"] { background: var(--dmm-surface-raised); color: var(--dmm-fg); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

.dmm-chip {
  display: inline-flex; align-items: center; gap: 5px; font: inherit; font-size: 12px; font-weight: 500;
  padding: 4px 9px; border-radius: 7px; border: 1px solid transparent; background: transparent;
  color: var(--dmm-fg-secondary); cursor: pointer; transition: background 120ms ease, color 120ms ease;
}
.dmm-chip:hover { background: var(--dmm-surface-hover); color: var(--dmm-fg); }
.dmm-chip[data-active="true"] { background: var(--dmm-primary-soft); color: var(--dmm-primary); font-weight: 600; }
.dmm-dot { width: 6px; height: 6px; border-radius: 999px; flex-shrink: 0; }

.dmm-review-toggle {
  display: inline-flex; align-items: center; gap: 6px; height: 29px; padding: 0 9px; border-radius: 8px;
  border: 1px solid var(--dmm-border); background: var(--dmm-surface); color: var(--dmm-fg-secondary);
  font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}
.dmm-review-toggle:hover { background: var(--dmm-surface-hover); color: var(--dmm-fg); }
.dmm-review-toggle[data-severity="stale"] {
  border-color: color-mix(in srgb, var(--dmm-warn) 36%, transparent);
  color: var(--dmm-warn);
}
.dmm-review-toggle[data-severity="conflict"] {
  border-color: color-mix(in srgb, var(--dmm-danger) 38%, transparent);
  color: var(--dmm-danger);
}
.dmm-review-toggle[data-active="true"] {
  background: var(--dmm-primary-soft); border-color: var(--dmm-primary-border); color: var(--dmm-primary); font-weight: 600;
}
.dmm-review-toggle[data-active="true"][data-severity="stale"] {
  background: color-mix(in srgb, var(--dmm-warn) 14%, var(--dmm-bg)); border-color: color-mix(in srgb, var(--dmm-warn) 44%, transparent); color: var(--dmm-warn);
}
.dmm-review-toggle[data-active="true"][data-severity="conflict"] {
  background: color-mix(in srgb, var(--dmm-danger) 13%, var(--dmm-bg)); border-color: color-mix(in srgb, var(--dmm-danger) 44%, transparent); color: var(--dmm-danger);
}
.dmm-review-count {
  display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px; padding: 0 5px;
  border-radius: 999px; font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums;
  background: var(--dmm-surface-raised); border: 1px solid var(--dmm-border-subtle); color: inherit;
}
.dmm-review-toggle[data-severity="stale"] .dmm-review-count {
  background: color-mix(in srgb, var(--dmm-warn) 16%, transparent); border-color: color-mix(in srgb, var(--dmm-warn) 36%, transparent);
}
.dmm-review-toggle[data-severity="conflict"] .dmm-review-count {
  background: color-mix(in srgb, var(--dmm-danger) 16%, transparent); border-color: color-mix(in srgb, var(--dmm-danger) 36%, transparent);
}

/* Badges, Eyebrows & Harness Tokens */
.dmm-cat-tag { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: var(--dmm-fg); }
.dmm-id-tag { font-family: var(--dmm-mono); font-size: 11px; color: var(--dmm-fg-muted); }
.dmm-status-inline { display: inline-flex; align-items: flex-start; gap: 5px; font-size: 11.5px; font-weight: 500; line-height: 1.45; color: var(--dmm-ok); }
.dmm-status-inline svg { flex-shrink: 0; margin-top: 2.5px; }
.dmm-card-actions { display: inline-flex; align-items: center; gap: 2px; opacity: 0.78; transition: opacity 120ms ease; flex-wrap: wrap; }
.dmm-card:hover .dmm-card-actions, .dmm-card:focus-within .dmm-card-actions { opacity: 1; }

.dmm-harness-badge {
  display: inline-flex; align-items: center; font-family: var(--dmm-mono); font-size: 10px; font-weight: 600;
  letter-spacing: 0.04em; text-transform: uppercase; padding: 1px 6px; border-radius: 5px;
  border: 1px solid var(--dmm-border); background: var(--dmm-surface); color: var(--dmm-fg-muted); line-height: 1.5;
}
.dmm-harness-badge[data-harness="dsh"] { --dmm-h: var(--dmm-h-dsh); }
.dmm-harness-badge[data-harness="agy"] { --dmm-h: var(--dmm-h-agy); }
.dmm-harness-badge[data-harness="mcp"] { --dmm-h: var(--dmm-h-mcp); }
.dmm-harness-badge[data-harness="cli"] { --dmm-h: var(--dmm-h-cli); }
.dmm-harness-badge:is([data-harness="dsh"], [data-harness="agy"], [data-harness="mcp"], [data-harness="cli"]) {
  border-color: color-mix(in srgb, var(--dmm-h) 32%, transparent);
  background: color-mix(in srgb, var(--dmm-h) 10%, transparent);
  color: var(--dmm-h);
}

/* Cards & Badges */
.dmm-card {
  border: 1px solid var(--dmm-border); border-radius: 11px; padding: 13px 15px; background: var(--dmm-surface-raised);
  box-shadow: var(--dmm-card-shadow); display: flex; flex-direction: column; gap: 9px; min-width: 0;
  transition: border-color 120ms ease, background 120ms ease;
}
.dmm-card:hover { border-color: var(--dmm-border-2); }
.dmm-card-muted { background: var(--dmm-surface); box-shadow: none; }
.dmm-card-title { font-size: 13.5px; font-weight: 600; color: var(--dmm-fg); line-height: 1.4; word-break: break-word; }
.dmm-card-content { font-size: 13.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; color: var(--dmm-fg); max-width: 74ch; }

.dmm-decisions {
  font-size: 12px; color: var(--dmm-fg-secondary); background: var(--dmm-surface);
  border: 1px solid var(--dmm-border-subtle); border-radius: 8px; padding: 8px 11px;
}
.dmm-decisions-title { font-size: 11.5px; font-weight: 600; color: var(--dmm-fg-muted); margin-bottom: 4px; }
.dmm-decisions ul { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }

.dmm-meta-files {
  display: inline-block; max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  vertical-align: bottom; font-family: var(--dmm-mono); font-size: 11px; color: var(--dmm-fg-secondary);
  background: var(--dmm-surface); border: 1px solid var(--dmm-border-subtle); padding: 1px 6px; border-radius: 4px;
}

.dmm-badge {
  display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 500; line-height: 1.4;
  font-variant-numeric: tabular-nums; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--dmm-border);
  background: var(--dmm-surface); color: var(--dmm-fg-secondary); max-width: 100%; white-space: normal; overflow-wrap: anywhere;
}
.dmm-badge-mono { font-family: var(--dmm-mono); font-size: 11px; }
.dmm-badge-accent { background: var(--dmm-primary-soft); border-color: var(--dmm-primary-border); color: var(--dmm-primary); }
.dmm-badge-ok { background: color-mix(in srgb, var(--dmm-ok) 11%, transparent); border: 1px solid color-mix(in srgb, var(--dmm-ok) 30%, transparent); color: var(--dmm-ok); }
.dmm-badge-warn { background: color-mix(in srgb, var(--dmm-warn) 12%, transparent); border: 1px solid color-mix(in srgb, var(--dmm-warn) 32%, transparent); color: var(--dmm-warn); }
.dmm-badge-danger { background: color-mix(in srgb, var(--dmm-danger) 11%, transparent); border: 1px solid color-mix(in srgb, var(--dmm-danger) 30%, transparent); color: var(--dmm-danger); }

/* Conflict Alert & History Diff Modal */
.dmm-conflict-bar {
  margin-top: 2px; padding: 10px 12px; border-radius: 9px; display: flex; flex-direction: column; gap: 8px; min-width: 0;
  background: color-mix(in srgb, var(--dmm-danger) 7%, var(--dmm-surface));
  border: 1px solid color-mix(in srgb, var(--dmm-danger) 30%, transparent);
}
.dmm-conflict-title {
  display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: var(--dmm-danger);
}
.dmm-conflict-reason {
  font-size: 12px; line-height: 1.5; color: var(--dmm-fg-secondary); word-break: break-word; overflow-wrap: anywhere;
}
.dmm-conflict-actions {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0;
}

.dmm-modal-wide {
  width: min(760px, 100%); max-height: 88vh; padding: 0; gap: 0; overflow: hidden;
}
.dmm-modal-head {
  padding: 14px 18px 12px; border-bottom: 1px solid var(--dmm-border-subtle); background: var(--dmm-surface);
  display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-shrink: 0;
}
.dmm-history-body {
  flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 15px 18px 18px;
  display: flex; flex-direction: column; gap: 14px;
}
.dmm-compare-panel {
  border: 1px solid color-mix(in srgb, var(--dmm-danger) 32%, transparent); border-radius: 10px; padding: 12px 13px;
  background: color-mix(in srgb, var(--dmm-danger) 6%, var(--dmm-surface)); display: flex; flex-direction: column; gap: 10px; min-width: 0;
}
.dmm-compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; min-width: 0; }
.dmm-compare-col {
  border: 1px solid var(--dmm-border); border-radius: 9px; padding: 10px 12px; background: var(--dmm-surface-raised);
  display: flex; flex-direction: column; gap: 6px; min-width: 0;
}
.dmm-compare-content {
  font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; color: var(--dmm-fg);
}
.dmm-lineage-box {
  border: 1px solid var(--dmm-border); border-radius: 10px; padding: 10px 12px; background: var(--dmm-surface);
  display: flex; flex-direction: column; gap: 8px; min-width: 0;
}
.dmm-lineage-row {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  padding: 7px 9px; border-radius: 8px; background: var(--dmm-surface-raised); border: 1px solid var(--dmm-border-subtle); min-width: 0;
}
.dmm-timeline {
  display: flex; flex-direction: column; gap: 11px; border-left: 2px solid var(--dmm-border-subtle);
  padding-left: 14px; margin-left: 5px; min-width: 0;
}
.dmm-rev-item {
  position: relative; border: 1px solid var(--dmm-border); border-radius: 10px; padding: 11px 13px;
  background: var(--dmm-surface-raised); display: flex; flex-direction: column; gap: 8px; min-width: 0;
}
.dmm-rev-item::before {
  content: ''; position: absolute; left: -20px; top: 15px; width: 9px; height: 9px; border-radius: 999px;
  background: var(--dmm-primary); border: 2px solid var(--dmm-bg);
}
.dmm-actor-model {
  background: var(--dmm-primary-soft); border-color: var(--dmm-primary-border); color: var(--dmm-primary); font-weight: 600;
}
.dmm-rev-reason {
  font-size: 12px; color: var(--dmm-fg-secondary); line-height: 1.45; word-break: break-word; overflow-wrap: anywhere;
}
.dmm-diff-box {
  font-size: 12.5px; line-height: 1.6; padding: 9px 11px; border-radius: 8px; background: var(--dmm-surface);
  border: 1px solid var(--dmm-border-subtle); white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; color: var(--dmm-fg);
}
.dmm-diff-del {
  background: color-mix(in srgb, var(--dmm-danger) 17%, transparent); color: var(--dmm-danger);
  text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--dmm-danger) 65%, transparent);
  border-radius: 3px; padding: 0 2px;
}
.dmm-diff-add {
  background: color-mix(in srgb, var(--dmm-ok) 17%, transparent); color: var(--dmm-ok);
  text-decoration: none; border-radius: 3px; padding: 0 2px;
}
.dmm-rev-footer { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }
.dmm-delta-badge { display: inline-flex; align-items: center; gap: 4px; }
.dmm-delta-arrow { color: var(--dmm-fg-muted); flex-shrink: 0; }
.dmm-error-text { font-size: 12px; line-height: 1.45; color: var(--dmm-danger); word-break: break-word; overflow-wrap: anywhere; }
.dmm-feed-list { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dmm-feed-item {
  border: 1px solid var(--dmm-border-subtle); border-radius: 9px; padding: 9px 11px; background: var(--dmm-surface);
  display: flex; flex-direction: column; gap: 5px; min-width: 0;
}
.dmm-audit-row {
  width: 100%; text-align: left; font: inherit; color: inherit; cursor: pointer;
  border: 1px solid var(--dmm-border-subtle); border-radius: 9px; padding: 9px 11px; background: var(--dmm-surface);
  display: flex; flex-direction: column; gap: 5px; min-width: 0;
  transition: border-color 120ms ease, background 120ms ease;
}
.dmm-audit-row:hover { border-color: var(--dmm-border-2); background: var(--dmm-surface-hover); }
.dmm-audit-row:focus-visible { outline: none; border-color: var(--dmm-primary); box-shadow: 0 0 0 2.5px var(--dmm-focus); }
.dmm-audit-preview {
  font-size: 12px; color: var(--dmm-fg-secondary); line-height: 1.45;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%;
}

/* Headings & Empty State */
.dmm-section-title { font-size: 13.5px; font-weight: 600; color: var(--dmm-fg); margin: 0; }
.dmm-section-desc { font-size: 12.5px; color: var(--dmm-fg-muted); margin: 2px 0 0; }
.dmm-empty {
  padding: 32px 20px; text-align: center; border: 1px dashed var(--dmm-border-2); border-radius: 12px;
  background: var(--dmm-surface); display: flex; flex-direction: column; align-items: center; gap: 10px;
}
.dmm-empty-icon {
  width: 40px; height: 40px; border-radius: 10px; background: var(--dmm-surface-raised);
  border: 1px solid var(--dmm-border); color: var(--dmm-fg-secondary); display: inline-flex; align-items: center; justify-content: center;
}
.dmm-empty-title { font-size: 14px; font-weight: 600; color: var(--dmm-fg); margin: 0; }
.dmm-empty-desc { font-size: 12.5px; color: var(--dmm-fg-muted); max-width: 44ch; margin: 0; line-height: 1.55; }

/* Ops Grids & Snapshots */
.dmm-stat-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.dmm-page .dmm-stat-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.dmm-stat-card {
  border: 1px solid var(--dmm-border); border-radius: 10px; padding: 12px 14px;
  background: var(--dmm-surface-raised); display: flex; flex-direction: column; gap: 4px; min-width: 0;
}
.dmm-stat-label { font-size: 12px; color: var(--dmm-fg-muted); }
.dmm-stat-value { font-variant-numeric: tabular-nums; font-size: 18px; font-weight: 600; letter-spacing: -0.02em; color: var(--dmm-fg); }

.dmm-snapshot-row, .dmm-confirm-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; min-width: 0; border-radius: 8px;
}
.dmm-snapshot-row { padding: 9px 11px; background: var(--dmm-surface); border: 1px solid var(--dmm-border-subtle); }
.dmm-confirm-bar {
  padding: 9px 12px; background: color-mix(in srgb, var(--dmm-warn) 10%, var(--dmm-bg));
  border: 1px solid color-mix(in srgb, var(--dmm-warn) 34%, transparent); color: var(--dmm-fg); font-size: 12px;
}
.dmm-dreamer-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.dmm-page .dmm-dreamer-grid { grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }

/* Modal, Fields & Pre */
.dmm-modal-backdrop {
  position: fixed; inset: 0; background: var(--dmm-mask); backdrop-filter: blur(2px);
  display: flex; align-items: center; justify-content: center; z-index: 9999; padding: 16px;
}
.dmm-modal {
  width: min(520px, 100%); max-height: 86vh; overflow-y: auto; background: var(--dmm-bg); color: var(--dmm-fg);
  border: 1px solid var(--dmm-border-2); border-radius: 14px; padding: 18px 20px;
  display: flex; flex-direction: column; gap: 14px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.28);
}
.dmm-modal-title { font-size: 15px; font-weight: 600; color: var(--dmm-fg); }
.dmm-field-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.dmm-label { font-size: 12px; font-weight: 500; color: var(--dmm-fg-secondary); }
.dmm-pre {
  font-family: var(--dmm-mono); font-size: 12px; line-height: 1.5; background: var(--dmm-surface); color: var(--dmm-fg);
  border: 1px solid var(--dmm-border); border-radius: 8px; padding: 12px; max-height: 300px;
  overflow: auto; white-space: pre-wrap; word-break: break-word; margin: 0;
}

/* Settings */
.dmm-settings-card { padding: 0; gap: 0; border-radius: 12px; scroll-margin-top: 12px; }
.dmm-settings-head {
  padding: 14px 16px 12px; border-radius: 11px 11px 0 0; border-bottom: 1px solid var(--dmm-border-subtle);
  background: var(--dmm-surface); display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}
.dmm-settings-head > div { min-width: 0; max-width: 100%; }
.dmm-settings-head .dmm-badge { background: var(--dmm-surface-raised); }
.dmm-settings-head .dmm-section-desc { margin-top: 4px; }
.dmm-settings-head:last-child { border-bottom: none; border-radius: 11px; }
.dmm-settings-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.dmm-settings-subblock {
  border-top: 1px solid var(--dmm-border-subtle); padding-top: 12px;
  display: flex; flex-direction: column; gap: 10px; min-width: 0;
}
.dmm-settings-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px 14px; flex-wrap: wrap;
  padding: 10px 0; border-top: 1px solid var(--dmm-border-subtle); min-width: 0;
}
.dmm-settings-row-info { flex: 1 1 180px; }
.dmm-settings-row:first-child { border-top: none; padding-top: 2px; }
.dmm-settings-row-nested { padding-left: 14px; border-left: 2px solid var(--dmm-border-subtle); margin-left: 2px; }
.dmm-settings-row[data-disabled="true"],
.dmm-settings-budgets[data-disabled="true"] { opacity: 0.52; }
.dmm-settings-budgets { padding: 10px 0 10px 14px; border-top: 1px solid var(--dmm-border-subtle); border-left: 2px solid var(--dmm-border-subtle); margin-left: 2px; }
.dmm-settings-row-title { font-size: 13px; font-weight: 500; color: var(--dmm-fg); }
.dmm-settings-row-hint { font-size: 12px; color: var(--dmm-fg-muted); line-height: 1.45; }

.dmm-advanced-details {
  border: 1px solid var(--dmm-border-subtle); border-radius: 9px; background: var(--dmm-surface);
  padding: 8px 12px;
}
.dmm-advanced-summary {
  font-size: 12px; font-weight: 600; color: var(--dmm-fg-secondary); cursor: pointer; user-select: none;
}
.dmm-advanced-summary:hover { color: var(--dmm-fg); }
.dmm-advanced-body {
  margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--dmm-border-subtle);
  display: flex; flex-direction: column; gap: 10px;
}

.dmm-switch {
  position: relative; width: 36px; height: 20px; border-radius: 999px; border: 1px solid var(--dmm-border);
  background: var(--dmm-surface-active); cursor: pointer; flex-shrink: 0; padding: 0;
  transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
}
.dmm-switch:disabled { opacity: 0.55; cursor: not-allowed; }
.dmm-switch::after {
  content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 999px;
  background: var(--dmm-switch-thumb); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25); transition: transform 140ms ease;
}
.dmm-switch[aria-checked="true"] { background: var(--dmm-primary); border-color: var(--dmm-primary); }
.dmm-switch[aria-checked="true"]::after { transform: translateX(16px); background: #ffffff; }
.dmm-switch:focus-visible { outline: none; box-shadow: 0 0 0 2.5px var(--dmm-focus); }

.dmm-preset-btn {
  font: inherit; font-size: 11.5px; font-weight: 500; padding: 3px 9px; border-radius: 6px;
  border: 1px solid var(--dmm-border); background: var(--dmm-surface); color: var(--dmm-fg-secondary);
  cursor: pointer; transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.dmm-preset-btn:hover { background: var(--dmm-surface-hover); border-color: var(--dmm-border-2); color: var(--dmm-fg); }
.dmm-test-result { font-size: 12px; padding: 8px 11px; border-radius: 8px; display: flex; align-items: center; gap: 8px; line-height: 1.45; word-break: break-word; }

.dmm-save-bar {
  margin-top: 12px; padding: 11px 14px; border-radius: 11px; border: 1px solid var(--dmm-border); background: var(--dmm-surface);
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
}
.dmm-save-bar[data-dirty="true"] {
  position: sticky; bottom: 8px; z-index: 10; border-color: var(--dmm-primary-border);
  background: var(--dmm-surface-raised); box-shadow: var(--dmm-popover-shadow);
}

/* Conversation Header Action Button, Scrollbars & Motion */
.dmm-header-action-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 28px; padding: 0 9px;
  border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--dmm-fg-secondary);
  font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap;
  transition: background 120ms ease, color 120ms ease;
}
.dmm-header-action-btn:hover { background: var(--dmm-surface-hover); color: var(--dmm-fg); }

.dmm-body::-webkit-scrollbar, .dmm-pre::-webkit-scrollbar, .dmm-history-body::-webkit-scrollbar { width: 6px; height: 6px; }
.dmm-body::-webkit-scrollbar-track, .dmm-pre::-webkit-scrollbar-track, .dmm-history-body::-webkit-scrollbar-track { background: transparent; }
.dmm-body::-webkit-scrollbar-thumb, .dmm-pre::-webkit-scrollbar-thumb, .dmm-history-body::-webkit-scrollbar-thumb { background: var(--dmm-scrollbar-bg); border-radius: 999px; }
.dmm-body::-webkit-scrollbar-thumb:hover, .dmm-pre::-webkit-scrollbar-thumb:hover, .dmm-history-body::-webkit-scrollbar-thumb:hover { background: var(--dmm-scrollbar-hover); }

@keyframes dmm-spin { to { transform: rotate(360deg); } }
.dmm-spin { animation: dmm-spin 0.9s linear infinite; }

.dmm-root[data-variant="sidebar"] .dmm-compare-grid,
.dmm-root.dmm-sidebar .dmm-compare-grid { grid-template-columns: minmax(0, 1fr); }

@media (max-width: 680px) {
  .dmm-page .dmm-root { padding: 12px 14px 0; }
  .dmm-page .dmm-body { padding: 14px 0 28px; margin-right: 0; }
  .dmm-page .dmm-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dmm-page .dmm-dreamer-grid, .dmm-field-row, .dmm-compare-grid { grid-template-columns: minmax(0, 1fr); }
  .dmm-select-compact { min-width: 124px; max-width: 164px; }
  .dmm-tab { padding: 8px; font-size: 12px; }
}

@media (max-width: 520px) {
  .dmm-search-bar { flex-direction: column; flex-wrap: nowrap; align-items: stretch; width: 100%; }
  .dmm-search-wrap { flex: 0 0 auto; width: 100%; max-width: 100%; }
  .dmm-search-actions { flex: 0 0 auto; width: 100%; max-width: 100%; justify-content: space-between; }
  .dmm-search-actions .dmm-btn-primary { height: 32px; padding: 0 12px; border-radius: 8px; margin-left: auto; }
  .dmm-tabs { padding: 0 8px; gap: 2px; }
  .dmm-page .dmm-tabs { padding: 0; gap: 2px; }
  .dmm-tab { padding: 7px 6px; font-size: 11.5px; gap: 4px; }
  .dmm-tab svg { width: 12px; height: 12px; flex-shrink: 0; }
  .dmm-tab-count { padding: 1px 4px; font-size: 10px; line-height: 14px; min-width: 16px; }
  .dmm-modal-backdrop { padding: 8px; }
  .dmm-modal-wide { max-height: 92vh; }
  .dmm-modal-head { padding: 12px 13px 10px; }
  .dmm-history-body { padding: 12px 13px 14px; }
  .dmm-timeline { padding-left: 10px; margin-left: 3px; }
  .dmm-rev-item::before { left: -16px; }
}

@media (max-width: 440px) {
  .dmm-header { padding: 10px 10px 8px; }
  .dmm-body { padding: 10px; }
  .dmm-stat-grid, .dmm-page .dmm-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (prefers-reduced-motion: reduce) {
  .dmm-root *, .dmm-spin, .dmm-select::picker(select), .dmm-select::picker-icon { transition: none !important; animation: none !important; }
}
`

export interface EnsureStylesOptions {
  readonly id?: string
  readonly pluginName?: string
}

export function ensureMagicMemoryStyles(target?: Document | ShadowRoot, options: EnsureStylesOptions = {}): void {
  const styleId = options.id || STYLE_ELEMENT_ID
  const pluginAttr = options.pluginName || STYLE_PLUGIN_ATTR
  const root = target ?? (typeof document !== 'undefined' ? document : null)
  if (!root) return
  const isDoc = 'head' in root
  const mount = isDoc ? root.head : root
  if (!mount) return
  const existing = isDoc ? root.getElementById(styleId) : root.querySelector(`#${styleId}`)
  if (existing) {
    existing.textContent = MAGIC_MEMORY_CSS
    return
  }
  const doc = isDoc ? root : root.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (!doc) return
  const style = doc.createElement('style')
  style.id = styleId
  style.setAttribute('data-plugin', pluginAttr)
  style.textContent = MAGIC_MEMORY_CSS
  mount.appendChild(style)
}
