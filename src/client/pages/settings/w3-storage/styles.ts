/**
 * W3 设置与备份中心样式。所有可读文字 ≥15px（!important 覆盖经典设置页旧字号）。
 */
export const W3_STORAGE_CSS = `
.w3s-root { display:flex; flex-direction:column; gap:14px; font-size:15px; line-height:1.6; color:var(--sf-ink-2); }
.w3s-root, .w3s-root * { font-size:15px !important; }
.w3s-root .w3s-card { border:1px solid var(--sf-border); background:var(--sf-surface); border-radius:10px; padding:14px 16px; display:flex; flex-direction:column; gap:10px; text-align:left; }
.w3s-root .w3s-title { font-weight:700; color:var(--sf-ink); margin:0; }
.w3s-root .w3s-sub { color:var(--sf-ink-3); margin:0; }
.w3s-root .w3s-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.w3s-root .w3s-btn { border:1px solid var(--sf-border); background:var(--sf-surface); color:var(--sf-ink); border-radius:6px; padding:5px 10px; cursor:pointer; }
.w3s-root .w3s-btn:disabled { opacity:0.55; cursor:not-allowed; }
.w3s-root .w3s-btn-primary { border-color:var(--sf-zone-accent); color:var(--sf-zone-accent); font-weight:600; }
.w3s-root .w3s-input { border:1px solid var(--sf-border); background:var(--sf-surface); color:var(--sf-ink); border-radius:6px; padding:4px 8px; }
.w3s-root .w3s-table { width:100%; border-collapse:collapse; }
.w3s-root .w3s-table th, .w3s-root .w3s-table td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--sf-border); vertical-align:top; }
.w3s-root .w3s-tabs { display:flex; gap:6px; flex-wrap:wrap; }
.w3s-root .w3s-tab { border:1px solid var(--sf-border); background:var(--sf-surface); color:var(--sf-ink-2); border-radius:999px; padding:5px 12px; cursor:pointer; }
.w3s-root .w3s-tab[aria-selected=true] { border-color:var(--sf-zone-accent); color:var(--sf-zone-accent); font-weight:700; }
.w3s-root .w3s-alert { border:1px solid #d47a4a; background:#fdf2e9; color:#7a3a17; border-radius:8px; padding:10px 12px; }
.w3s-root .w3s-ok { color:#1c6b3f; }
.w3s-root .w3s-bad { color:#a5251b; }
.w3s-root .w3s-mono { font-family:ui-monospace,Menlo,Consolas,monospace; word-break:break-all; }
.w3s-root .w3s-chip { display:inline-block; border:1px solid var(--sf-border); border-radius:999px; padding:1px 8px; }
.w3s-root .w3s-list { margin:0; padding-left:20px; display:flex; flex-direction:column; gap:4px; }
`;
