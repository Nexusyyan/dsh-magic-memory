---
name: Magic Memory UI Design System
version: 0.3.0
description: Multi-host Light/Dark design system for the embedded 4-tab Magic Memory dashboard across DeepSeek Harness (DSH), Antigravity (AGY) MCP App, and the Standalone Daemon Web Console.
theme_policy: dual-light-dark
colors:
  light:
    background: "#ffffff"
    surface: "#f7f8fa"
    surface_raised: "#ffffff"
    surface_hover: "rgba(38, 49, 72, 0.06)"
    surface_active: "rgba(38, 49, 72, 0.10)"
    border_subtle: "rgba(0, 0, 0, 0.06)"
    border: "rgba(0, 0, 0, 0.12)"
    border_strong: "rgba(0, 0, 0, 0.18)"
    text_primary: "#0f1115"
    text_secondary: "#4b5563"
    text_muted: "#6b7280"
    primary: "#4176e6"
    primary_fill: "#0f1115"
    primary_foreground: "#ffffff"
    success: "#15803d"
    warning: "#d97706"
    danger: "#dc2626"
    harness_dsh: "#4176e6"
    harness_agy: "#8b5cf6"
    harness_mcp: "#0d9488"
    harness_cli: "#d97706"
  dark:
    background: "#111318"
    surface: "#181b22"
    surface_raised: "#1d212a"
    surface_2: "#252a35"
    surface_hover: "rgba(255, 255, 255, 0.08)"
    surface_active: "rgba(255, 255, 255, 0.14)"
    border_subtle: "rgba(255, 255, 255, 0.08)"
    border: "rgba(255, 255, 255, 0.14)"
    border_strong: "rgba(255, 255, 255, 0.22)"
    text_primary: "#f1f5f9"
    text_secondary: "#cbd5e1"
    text_muted: "#94a3b8"
    primary: "#60a5fa"
    primary_fill: "#f1f5f9"
    primary_foreground: "#111318"
    success: "#4ade80"
    warning: "#fbbf24"
    danger: "#f87171"
    harness_dsh: "#60a5fa"
    harness_agy: "#a78bfa"
    harness_mcp: "#2dd4bf"
    harness_cli: "#fbbf24"
typography:
  page_title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "19px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  sidebar_title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.015em"
  body:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  stat_value:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  mono:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: "11.5px"
    fontWeight: 500
    lineHeight: 1.5
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  page_gutter: "28px"
rounded:
  badge: "6px"
  control: "8px"
  search: "10px"
  card: "11px"
  panel: "12px"
  modal: "14px"
  pill: "999px"
---

# Magic Memory -- Design System (`DESIGN.md`)

## Overview

Magic Memory delivers one shared React 18 **4-tab operational dashboard** (**Memories**, **Episodes**, **Ops**, **Settings**) across three host environments from a single scoped stylesheet (`packages/ui/src/styles.ts`, prefix `.dmm-*`):

1. **DeepSeek Harness (DSH)** -- Right-sidebar tab, left navigation full-page view, and conversation header action; inherits DSH host aliases (`--dsw-alias-*`, `body[data-ds-dark-theme]`).
2. **Antigravity (AGY) MCP App** -- Native `aux_pane` and `global` sidebar resource (`ui://magic-memory/app.html`); inherits AGY host variables (`--color-*`, `--font-sans`, `:root[data-theme="dark"]`).
3. **Standalone Daemon Web Console** -- Authenticated local page served at `http://127.0.0.1:19456/` (`dist/web-ui.html`); activates built-in Light/Dark fallback tokens via `[data-dmm-theme="dark"]` / `html.dark`.

The aesthetic is **restrained technical editorial**: calm neutral surfaces, crisp translucent `rgba` hairlines, monochrome high-contrast primary actions, and semantic accent colors reserved strictly for status, provenance, and active navigation.

### Brand Identity & Logo

- **Brand Name**: Magic Memory
- **Master Vector**: `packages/plugin-dsh/icon.svg` and `packages/plugin-agy/assets/logo.svg` (64x64 rounded squircle tile `rx="15"` featuring three isometric sapphire/crystal memory strata; adaptive Light porcelain `#FFFFFF -> #F4F7FE` and Dark midnight `#142142 -> #0A1022` variants via `prefers-color-scheme`).
- **Inline Header Mark**: `<MagicMemoryIcon />` rendered in a soft primary badge (`26x26` in sidebar, `30x30` in page view).

## Colors

Every semantic variable uses a strict 3-tier fallback cascade:

```css
--dmm-token: var(--dsw-alias-*, var(--color-*, <standalone-fallback>));
```

### Dual-Theme Palette (Standalone Fallbacks)

| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--dmm-bg` | `#ffffff` | `#111318` | Canvas background |
| `--dmm-surface` | `#f7f8fa` | `#181b22` | Recessed panels, muted cards, segmented track |
| `--dmm-surface-raised` | `#ffffff` | `#1d212a` | Elevated cards, inputs, popovers |
| `--dmm-surface-2` | `#ffffff` | `#252a35` | Nested subtle containers in dark mode |
| `--dmm-border-subtle` | `rgba(0, 0, 0, 0.06)` | `rgba(255, 255, 255, 0.08)` | Hairline dividers |
| `--dmm-border` | `rgba(0, 0, 0, 0.12)` | `rgba(255, 255, 255, 0.14)` | Card & control borders |
| `--dmm-border-2` | `rgba(0, 0, 0, 0.18)` | `rgba(255, 255, 255, 0.22)` | Hover & modal borders |
| `--dmm-fg` | `#0f1115` | `#f1f5f9` | Primary text (WCAG AAA contrast >= 14:1) |
| `--dmm-fg-secondary` | `#4b5563` | `#cbd5e1` | Secondary labels & metadata (>= 7:1) |
| `--dmm-fg-muted` | `#6b7280` | `#94a3b8` | Muted captions & hints (>= 4.6:1) |
| `--dmm-primary-fill` | `#0f1115` | `#f1f5f9` | Monochrome primary button fill |
| `--dmm-primary-fg` | `#ffffff` | `#111318` | Primary button foreground |
| `--dmm-primary` | `#4176e6` | `#60a5fa` | Active tab indicator, focus ring, selected chip |
| `--dmm-ok` | `#15803d` | `#4ade80` | Verified / healthy / diff additions |
| `--dmm-warn` | `#d97706` | `#fbbf24` | Stale / cooling / confirmation prompts |
| `--dmm-danger` | `#dc2626` | `#f87171` | Conflict / failure / destructive hover / diff deletions |

### Harness Provenance Accents

Used exclusively on compact monospace provenance badges (`.dmm-harness-badge`):

- **DSH**: `#4176e6` (light) / `#60a5fa` (dark)
- **AGY**: `#8b5cf6` (light) / `#a78bfa` (dark)
- **MCP**: `#0d9488` (light) / `#2dd4bf` (dark)
- **CLI**: `#d97706` (light) / `#fbbf24` (dark)

## Typography

- **Primary UI Sans (`--dmm-font-sans`)**: Inherits host `--font-sans` with native system stack fallback (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`).
- **Monospace (`--dmm-mono`)**: Inherits host `--font-mono` with `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` for memory IDs (`#42`), backing file paths, harness badges, and export previews.
- **Scale Discipline**:
  - Page title: `19px` / `600` (`-0.02em` tracking); Sidebar title: `14px` / `600` (`-0.015em`).
  - Stat numeral (`.dmm-stat-value`): `18px` / `600` (`-0.02em`, `tabular-nums`).
  - Card content & body: `13px` - `13.5px` (`line-height: 1.5 - 1.6`, `max-width: 74ch`).
  - Metadata, badges & captions: `11.5px` - `12.5px` with `font-variant-numeric: tabular-nums` enforced on all counts, scores, latency numbers, and timestamps.

## Layout

- **Two Responsive Variants**:
  - `variant="page"` (`.dmm-page .dmm-root`): centered `max-width: 960px`, padding `20px 28px 0`, 4-column Ops stat grid, multi-column Dreamer grid, 2-column form and conflict-comparison grids.
  - `variant="sidebar"` (`.dmm-root[data-variant="sidebar"]`): narrow pane layout (`< 820px` in AGY MCP App or DSH right sidebar); collapses search bar, field rows, and conflict comparisons to single column; tightens tab padding and badge sizes.
- **Breakpoints**: `680px` (collapses page stat grid to 2 columns and Dreamer/form grids to 1 column), `520px` (stacks search bar & compacts modals/timeline), `440px` (tightens header & body padding to `10px`).
- **Scroll Discipline**: Outer shell stays flex column (`height: 100%; min-height: 0`); only `.dmm-body` and modal interiors scroll vertically (`overflow-x: hidden`).

## Elevation & Depth

- **Light Mode**: Raised cards sit on `#ffffff` over `#f7f8fa` recessed surfaces with `1px` `rgba(0,0,0,0.12)` borders and subtle ambient shadow (`0 1px 2px rgba(15, 17, 21, 0.04)`). Popovers and sticky dirty save bars use `0 10px 28px rgba(15, 17, 21, 0.14), 0 2px 6px rgba(15, 17, 21, 0.06)`.
- **Dark Mode**: Card shadow is disabled (`none`); depth is communicated purely through stepped charcoal tonal layers (`#111318` -> `#181b22` -> `#1d212a` -> `#252a35`) paired with translucent white hairlines (`0.08` -> `0.14` -> `0.22`).
- **Modal Backdrop**: `var(--dmm-mask)` with `backdrop-filter: blur(2px)`.

## Shapes

- **Cards**: `11px` radius (`.dmm-card`), `12px` for settings cards & empty states.
- **Controls**: `8px` radius for buttons, inputs, selects, and segmented tracks; `6px` for small buttons, badges, and segmented pills; `10px` for search bars; `14px` for modals; `999px` for counts, switches, and status dots.
- **Borders**: Always `1px solid`, using `color-mix(in srgb, ...)` for soft semantic tint borders (`28% - 44%` tint opacity over `7% - 14%` surface fill).

## Motion & Micro-interaction

- **Targeted Transitions Only**: Explicit properties (`border-color`, `box-shadow`, `background`, `color`, `opacity`, `transform`) at `100ms - 160ms ease` (never `transition: all`).
- **Native Base-Select Picker**: Progressive `appearance: base-select` with `140ms cubic-bezier(0.16, 1, 0.3, 1)` open/close lift and chevron rotation.
- **Hover-Reveal Card Actions**: `.dmm-card-actions` rests at `opacity: 0.78` and brightens to `1.0` on `:hover` or `:focus-within`.
- **Reduced Motion**: `@media (prefers-reduced-motion: reduce)` disables all transitions and spinner animations cleanly.

## Voice & Content Strategy

- **Bilingual Copy**: Complete `en` and `zh-CN` dictionaries live strictly in UTF-8 JSON (`packages/ui/src/locales/en.json`, `packages/ui/src/locales/zh-CN.json`), imported by pure-ASCII `packages/ui/src/locales.ts`.
- **Operational Clarity**: Labels are concise, domain-exact (`Project Rules`, `Constraints`, `Dreamer Maintenance`, `WAL Snapshots`, `Needs Review`), and avoid marketing fluff. Destructive confirmations explicitly state scope and safety backup guarantees.

## Components

- **Header & Tab Bar**: Project selector (including Global User Profile `__global__`), Refresh, host-injected actions (EN/ZH toggle, Light/Dark toggle, Sign Out), and 4 accessible ARIA tabs with tabular item counts.
- **Memories Tab**: Search bar with scope toggle (`Current Project` / `All Projects`), collapsible score breakdown (`BM25`, `Lexical`, `Vector`, `Decision`), category chips, `Needs Review` severity toggle (`stale` amber / `conflict` red), memory cards with inline conflict resolution bar, and History/Diff modal (`.dmm-modal-wide`, token-level add/delete diff timeline, lineage links, revert/unmerge).
- **Episodes Tab**: Chronological session summaries with type/status badges, sequence range tags, key decision lists, and on-demand session extraction trigger.
- **Ops Tab**: 4-card KPI strip, 3-task Dreamer cards (`housekeep`, `curate`, `audit`), Async Turn Queue stats & drilldown, 24h Decision 2 telemetry, clickable Recent Changes audit feed, WAL Snapshot manager with inline confirmation bar, and Doctor / Export preview panel.
- **Settings Tab**: Sectioned cards (`Background LLM`, `Injection & Automation`, `Embedding Model`, `Decision Model`) with quick presets, collapsible `Advanced Parameters`, connectivity test banners, and sticky dirty save bar (`.dmm-save-bar[data-dirty="true"]`).

## Do's and Don'ts

- **Do** use `--dmm-*` semantic tokens so DSH, AGY MCP App, and Standalone Daemon Web UI automatically inherit host themes.
- **Do** put all new UI strings in both `packages/ui/src/locales/en.json` and `packages/ui/src/locales/zh-CN.json` (never inline Chinese or non-ASCII characters in `.ts`/`.tsx`).
- **Do** apply `font-variant-numeric: tabular-nums` to every numeric metric, count, score, or timestamp.
- **Don't** import host-internal UI primitives (`@deepseek-ai/dsh-client-ui-primitives`), `react/jsx-runtime`, or `node:*` modules inside `packages/ui/` (DSH client bundle must only call `require('react')`).
- **Don't** hardcode raw hex colors in JSX inline styles or use `transition: all`.
