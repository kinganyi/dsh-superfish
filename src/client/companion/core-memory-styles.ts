import { selfStyles } from "./self-styles.ts";

/**
 * Core memory modal styles: reuses the self-dossier layout primitives and adds only what the
 * five-category memory cards, usage meters and confirmation controls need.
 */
export const coreMemoryStyles = `${selfStyles}
.sf-cm-summary {display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;color:var(--sf-ink-2);font-size:15px}
.sf-cm-cat {display:inline-flex;align-items:center;padding:4px 8px;border-radius:6px;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);color:var(--sf-accent);font-size:15px;font-weight:650;letter-spacing:.02em;white-space:nowrap}
.sf-cm-text {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.75;color:var(--sf-ink)}
.sf-cm-meta {display:flex;flex-wrap:wrap;gap:4px 12px;font-size:15px;color:var(--sf-ink-3)}
.sf-cm-refs {margin:0;display:flex;flex-wrap:wrap;gap:4px 8px;padding:0;list-style:none}
.sf-cm-refs li {font:15px var(--sf-font-mono);color:var(--sf-ink-3);background:var(--sf-surface-well,var(--sf-zone-soft));border:1px solid var(--sf-hairline);border-radius:5px;padding:4px 8px;max-width:100%;overflow-wrap:anywhere}
.sf-cm-row {display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end}
.sf-cm-field {display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 180px}
.sf-cm-field-label {display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:15px;font-weight:650;color:var(--sf-ink-2)}
.sf-cm-field-label small {font-weight:400;color:var(--sf-ink-3);font-size:15px;white-space:nowrap}
.sf-cm-select,.sf-cm-input {box-sizing:border-box;width:100%;border:1px solid var(--sf-border);border-radius:8px;padding:8px 8px;background:var(--sf-surface);color:var(--sf-ink);font:inherit;font-size:15px;line-height:1.55}
.sf-cm-select:is(:focus,:focus-visible),.sf-cm-input:is(:focus,:focus-visible) {outline:none;border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,#075c63));box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.18))}
.sf-cm-select:disabled,.sf-cm-input:disabled {opacity:.65}
.sf-cm-select {flex:0 1 auto;max-width:100%}
.sf-cm-approve-row {display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sf-cm-approve-row label {font-size:15px;color:var(--sf-ink-2);display:flex;flex-wrap:wrap;gap:8px;align-items:center;min-width:0}
.sf-cm-approve-row select {width:auto;max-width:min(320px,100%)}
.sf-cm-pager {display:flex;flex-wrap:wrap;align-items:center;gap:8px;justify-content:space-between}
.sf-cm-pager>span {font-size:15px;color:var(--sf-ink-3)}
.sf-cm-pager .sf-self-actions {margin-left:auto}
.sf-cm-hint {font-size:15px;color:var(--sf-ink-3)}
`;
