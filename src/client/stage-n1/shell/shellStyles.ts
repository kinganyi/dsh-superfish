/**
 * Scoped styles for the 56px soul shell (`src/client/stage-n1/shell/shellStyles.ts`).
 * Every rule is scoped under `.sf-soul-shell` (legacy `.n1-shell` compat aliases kept minimal).
 * Colours and type roles come from the shared `--sf-*` tokens; no local palette is redefined here.
 */
export const shellStyles = `
.n1-shell, .sf-soul-shell {
 --n1-accent:var(--sf-accent);--n1-ink:var(--sf-ink);
 color-scheme:light;display:flex;flex-direction:column;position:relative;
 width:100%;height:100%;min-width:0;min-height:0;isolation:isolate;
 background:var(--sf-bg);color:var(--sf-ink);background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));font:400 var(--sf-font-body, 15px)/1.55 var(--sf-font-sans,system-ui,sans-serif);
}
.n1-shell[data-theme="dark"], .sf-soul-shell[data-theme="dark"] { color-scheme:dark; }

.sf-soul-shell .n1-shell-bar.sf-soul-topbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  height: 56px;
  min-height: 56px;
  padding: 0 24px 0 20px;
  background: var(--sf-surface);
  background-image: var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  border-bottom: 1px solid var(--sf-hairline);
  box-shadow: none;
  box-sizing: border-box;
}

.sf-soul-shell .sf-soul-brand {
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--sf-ink);
  cursor: pointer;
}
.sf-soul-shell .sf-soul-brand:hover { background: var(--sf-surface-hover); }
.sf-soul-shell .sf-soul-brand:focus-visible,
.sf-soul-shell .sf-soul-tab:focus-visible,
.sf-soul-shell .sf-soul-search-btn:focus-visible,
.sf-soul-shell .sf-soul-evolution-badge:focus-visible {
  outline: 2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg));
  outline-offset: -2px;
}

.sf-soul-shell .sf-soul-main-tabs {
  flex: none;
  display: flex;
  align-items: stretch;
  height: 56px;
  gap: 4px;
  max-width: 100%;
}

.sf-soul-shell .sf-soul-tab-slot {
  position: relative;
  display: flex;
  align-items: stretch;
  flex: none;
}
/* Reserve the corner-badge space on the evolution tab at every count, so showing
   or updating the badge never reflows the navigation. */
.sf-soul-shell .sf-soul-tab-slot > .sf-soul-tab {
  padding-right: calc(var(--sf-font-meta, 15px) * 1.9 + 12px);
}

.sf-soul-shell .sf-soul-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 56px;
  min-height: 56px;
  padding: 0 14px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--sf-ink-2);
  font-family: inherit;
  font-size: 15px;
  font-size: var(--sf-font-body, 15px);
  font-weight: 400;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: color 160ms ease, background-color 160ms ease;
}
.sf-soul-shell .sf-soul-tab-icon {
  display: block;
  flex: none;
  width: 18px;
  height: 18px;
}
.sf-soul-shell .sf-soul-tab:hover {
  background: var(--sf-surface-hover);
  color: var(--sf-accent);
}
.sf-soul-shell .sf-soul-tab[aria-selected="true"] {
  color: var(--sf-accent);
  font-weight: 600;
  background: transparent;
}
.sf-soul-shell .sf-soul-tab::after {
  content: "";
  position: absolute;
  left: 14px;
  right: 14px;
  bottom: 0;
  height: 2px;
  background: transparent;
  transition: background-color 200ms ease;
}
.sf-soul-shell .sf-soul-tab[aria-selected="true"]::after {
  background: var(--sf-accent);
}

.sf-soul-shell .sf-soul-evolution-badge {
  position: absolute;
  top: 2px;
  right: -4px;
  z-index: 1;
  box-sizing: border-box;
  min-width: 20px;
  height: calc(var(--sf-font-meta, 15px) + 6px);
  padding: 0 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  border: 1px solid var(--sf-warn-border);
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
  font-family: inherit;
  font-size: 15px;
  font-size: var(--sf-font-meta, 15px);
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: none;
}
.sf-soul-shell .sf-soul-evolution-badge:hover {
  border-color: var(--sf-warn);
}

.sf-soul-shell .n1-shell-bar-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none}
.sf-soul-shell .sf-soul-topbar-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  height: 56px;
  padding-left: 8px;
}
.sf-soul-shell .sf-soul-topbar-actions .sf-soul-tab-settings {
  align-self: stretch;
}
.sf-soul-shell .sf-soul-search-btn {
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--sf-hairline);
  border-radius: 16px;
  background: var(--sf-surface);
  color: var(--sf-ink-2);
  cursor: pointer;
}
.sf-soul-shell .sf-soul-search-btn:hover {
  background: var(--sf-surface-hover);
  color: var(--sf-accent);
  border-color: var(--sf-border-strong);
}
.sf-soul-shell .sf-soul-topbar-actions .sfg-guide-trigger {
  height: 32px;
  min-height: 32px;
  font-size: 15px;
  font-size: var(--sf-font-meta, 15px);
  box-shadow: none;
}

.sf-soul-shell .sf-soul-panel {
  min-width: 0;
  flex: 1;
  min-height: 0;
}
.sf-soul-shell .sf-soul-panel-stage {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}
.sf-soul-shell .sf-soul-panel-stage[data-overflow="hidden"] {
  overflow: hidden;
}
.sf-soul-shell .sf-soul-panel-stage > * {
  flex-shrink: 0;
}
.sf-soul-shell .sf-soul-panel-stage > .sf-field-root {
  flex: 1 1 0;
  height: auto;
  min-height: 0;
}
.sf-soul-shell .sf-soul-settings-root {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
}
.sf-soul-shell .sf-soul-settings-root .sf-view {
  flex: 1;
  min-height: 0;
  height: 100%;
}
.sf-soul-shell .sf-self-config h3 {
  font-size: 15px;
  font-size: var(--sf-font-title, 18px);
  line-height: 1.45;
}
.sf-soul-shell .sf-self-config p {
  font-size: 15px;
  font-size: var(--sf-font-body, 15px);
}

@media (prefers-reduced-motion: reduce) {
  .sf-soul-shell .sf-soul-tab,
  .sf-soul-shell .sf-soul-tab::after {
    transition: none;
  }
}
/* Narrow shell breakpoint covers 1024 and 960 viewports (including the host sidebar).
   Collapse low-priority text labels (guide label stays sr-only for its accessible name; Star
   keeps its aria-label) while keeping real buttons, click targets and >=15px text. Settings
   remains the last visible item inside the right-aligned, shrinkable action group. */
@media (max-width: 1100px) {
  .sf-soul-shell .n1-shell-bar.sf-soul-topbar {
    gap: 8px;
    padding: 0 12px;
  }
  .sf-soul-shell .sf-soul-main-tabs {
    flex: 0 1 auto;
    min-width: 0;
  }
  .sf-soul-shell .sf-soul-main-tabs .sf-soul-tab {
    padding: 0 8px;
    gap: 5px;
  }
  .sf-soul-shell .sf-soul-tab-slot > .sf-soul-tab {
    padding-right: calc(var(--sf-font-meta, 15px) * 1.6 + 8px);
  }
  .sf-soul-shell .sf-soul-topbar-actions {
    flex: 0 1 auto;
    min-width: 0;
    margin-left: auto;
    gap: 6px;
    padding-left: 0;
  }
  .sf-soul-shell .sf-soul-topbar-actions .sf-soul-search-btn {
    flex: none;
  }
  .sf-soul-shell .sf-soul-topbar-actions .sfg-guide-entry {
    flex: none;
  }
  .sf-soul-shell .sf-soul-topbar-actions .sfg-guide-trigger {
    position: relative;
    width: 32px;
    min-width: 32px;
    padding: 0;
    gap: 0;
    justify-content: center;
    font-size: 15px;
    font-size: var(--sf-font-meta, 15px);
  }
  .sf-soul-shell .sf-soul-topbar-actions .sfg-guide-trigger > span {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  .sf-soul-shell .sf-soul-topbar-actions .sf-star-entry {
    flex: none;
  }
  .sf-soul-shell .sf-soul-topbar-actions .sf-star-entry-label {
    display: none;
  }
  .sf-soul-shell .sf-soul-topbar-actions .sf-soul-tab-settings {
    flex: none;
    padding: 0 10px;
    gap: 6px;
    font-size: 15px;
    font-size: var(--sf-font-body, 15px);
  }
}
`;
