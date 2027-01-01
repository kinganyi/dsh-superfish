/**
 * Custom theme editor styles (`src/client/pages/settings/customThemeStyles.ts`, IN-2026-12-31-026).
 *
 * Consumes `--sf-*` tokens only so light and dark modes both stay clean; all text
 * sizes are >= 15px (meta/body tokens resolve to >= 15px by typography-tokens).
 */
export const customThemeStyles = `
.sf-cte-entry { align-items: center; }
.sf-cte-swatches { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-top: 8px; }
.sf-cte-swatch { width: 22px; height: 22px; border-radius: 6px; border: 1px solid var(--sf-border, #cbd5e1); display: inline-block; box-sizing: border-box; }
.sf-cte-swatch-caption { font-size: var(--sf-font-meta, 15px); line-height: var(--sf-leading-meta, 22px); color: var(--sf-ink-2); margin-right: 4px; }
.sf-cte-panel { display: flex; flex-direction: column; gap: 14px; margin: 4px 0 14px; padding: 16px; border: 1px solid var(--sf-border); border-radius: var(--sf-r-panel, 12px); background: var(--sf-bg); color: var(--sf-ink); font-size: var(--sf-font-body, 15px); line-height: var(--sf-leading-body, 22px); box-sizing: border-box; }
.sf-cte-panel strong { font-size: var(--sf-font-body, 15px); line-height: var(--sf-leading-body, 22px); font-weight: 600; }
.sf-cte-panel p { margin: 0; font-size: var(--sf-font-body, 15px); line-height: var(--sf-leading-body, 22px); }
.sf-cte-muted { color: var(--sf-ink-2); font-size: var(--sf-font-meta, 15px); line-height: var(--sf-leading-meta, 22px); }
.sf-cte-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.sf-cte-preview { border-radius: var(--sf-r-ctrl, 8px); overflow: hidden; border: 1px solid var(--sf-border); display: grid; grid-template-columns: 132px minmax(0, 1fr); min-height: 108px; }
.sf-cte-preview-side { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; border-right: 1px solid var(--sf-border); box-sizing: border-box; }
.sf-cte-preview-main { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; box-sizing: border-box; }
.sf-cte-preview-card { border-radius: var(--sf-r-ctrl, 8px); padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; border: 1px solid; box-sizing: border-box; }
.sf-cte-preview-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-cte-preview-pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: var(--sf-font-meta, 15px); line-height: var(--sf-leading-meta, 22px); color: #ffffff; }
.sf-cte-preview-hairline { height: 2px; width: 100%; border-radius: 1px; }
.sf-cte-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 10px; }
.sf-cte-slot { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid var(--sf-border); border-radius: var(--sf-r-ctrl, 8px); background: var(--sf-surface); color: var(--sf-ink); min-width: 0; }
.sf-cte-slot-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sf-cte-slot-inputs { display: flex; align-items: center; gap: 8px; min-width: 0; }
.sf-cte-color { width: 42px; height: 38px; padding: 2px; border: 1px solid var(--sf-border-strong, var(--sf-border)); border-radius: var(--sf-r-ctrl, 8px); background: var(--sf-surface); cursor: pointer; flex: none; box-sizing: border-box; }
.sf-cte-hex { flex: 1 1 auto; min-width: 0; font-family: var(--sf-font-mono, monospace); font-size: var(--sf-font-body, 15px); }
.sf-cte-slot-error { color: var(--sf-danger); font-size: var(--sf-font-meta, 15px); line-height: var(--sf-leading-meta, 22px); }
.sf-cte-section { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; border-top: 1px solid var(--sf-hairline, var(--sf-border)); }
.sf-cte-section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.sf-cte-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sf-cte-contrast { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: var(--sf-r-ctrl, 8px); border: 1px solid var(--sf-border); background: var(--sf-surface); color: var(--sf-ink); }
.sf-cte-contrast.is-warn { border-color: var(--sf-warn, #b7791f); }
.sf-cte-contrast-tip { color: var(--sf-ink-2); font-size: var(--sf-font-meta, 15px); line-height: var(--sf-leading-meta, 22px); }
.sf-cte-contrast-list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 6px 16px; }
.sf-cte-contrast-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: var(--sf-font-meta, 15px); line-height: var(--sf-leading-meta, 22px); }
.sf-cte-contrast-label { color: var(--sf-ink); }
.sf-cte-contrast-ratio { color: var(--sf-ink-2); font-variant-numeric: tabular-nums; }
.sf-cte-contrast-status { font-weight: 600; color: var(--sf-ok); }
.sf-cte-contrast-status.is-warn { color: var(--sf-warn, #9a5b00); }
.sf-cte-contrast-status.is-fail { color: var(--sf-danger); }
.sf-cte-error { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border-radius: var(--sf-r-ctrl, 8px); border: 1px solid var(--sf-danger-border, var(--sf-danger)); background: var(--sf-danger-soft); color: var(--sf-danger); font-size: var(--sf-font-body, 15px); line-height: var(--sf-leading-body, 22px); }
.sf-cte-error strong { color: var(--sf-danger); font-size: var(--sf-font-body, 15px); }
.sf-cte-confirm { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: var(--sf-r-ctrl, 8px); border: 1px solid var(--sf-border-strong, var(--sf-border)); background: var(--sf-surface); color: var(--sf-ink); }
.sf-cte-fix-list { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 4px; font-size: var(--sf-font-body, 15px); line-height: var(--sf-leading-body, 22px); }
`;
