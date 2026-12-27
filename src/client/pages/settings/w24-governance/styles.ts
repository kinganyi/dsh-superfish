/**
 * W24 governance settings panels — shared styles.
 * Every text (and select/option) inside `.w24-gov-root` is forced to >= 15px with !important
 * so the legacy settings-page 12/13px rules can never shrink these panels.
 */
export const W24_GOV_CSS = `
.w24-gov-root { display:flex; flex-direction:column; gap:14px; font-size:15px; line-height:1.6; color:var(--sf-ink-2); }
.w24-gov-root, .w24-gov-root * { font-size:15px !important; }
.w24-gov-root .w24-gov-card { border:1px solid var(--sf-border); background:var(--sf-surface); border-radius:10px; padding:14px 16px; display:flex; flex-direction:column; gap:10px; text-align:left; }
.w24-gov-root .w24-gov-title { font-weight:700; margin:0; color:var(--sf-ink); }
.w24-gov-root .w24-gov-sub { color:var(--sf-ink-3); margin:0; }
.w24-gov-root .w24-gov-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.w24-gov-root .w24-gov-btn { border:1px solid var(--sf-border); background:var(--sf-surface); color:var(--sf-ink); border-radius:6px; padding:5px 10px; cursor:pointer; }
.w24-gov-root .w24-gov-input { border:1px solid var(--sf-border); background:var(--sf-surface); color:var(--sf-ink); border-radius:6px; padding:4px 8px; min-width:220px; }
.w24-gov-root .w24-gov-list { margin:0; padding-left:20px; display:flex; flex-direction:column; gap:6px; }
.w24-gov-root .w24-gov-pre { white-space:pre-wrap; word-break:break-word; margin:0; padding:10px; border:1px solid var(--sf-border); border-radius:6px; background:var(--sf-surface); }
.w24-gov-root .w24-gov-alert { border:1px solid #d47a4a; background:#fdf2e9; color:#7a3a17; border-radius:8px; padding:10px 12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.w24-gov-root .w24-gov-tabs { display:flex; gap:6px; flex-wrap:wrap; }
.w24-gov-root .w24-gov-tab { border:1px solid var(--sf-border); background:var(--sf-surface); color:var(--sf-ink-2); border-radius:999px; padding:5px 12px; cursor:pointer; }
.w24-gov-root .w24-gov-tab[aria-selected=true] { border-color:var(--sf-zone-accent); color:var(--sf-zone-accent); font-weight:700; }
`;
