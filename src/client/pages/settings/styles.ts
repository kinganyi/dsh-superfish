export const settingsStyles = `
.sf-sys { display:grid; grid-template-columns:clamp(200px,21cqw,280px) minmax(0,1fr); align-items:start; gap:20px; }
.sf-config-index { grid-template-columns:minmax(0,1fr); min-width:0; position:sticky; top:10px; display:grid; gap:8px; }
.sf-config-index label { display:flex; align-items:center; gap:8px; padding:8px 11px; color:var(--sf-ink-3); border:1px solid var(--sf-border); background:var(--sf-surface); border-radius:7px; }
.sf-config-index label:focus-within { border-color:var(--sf-zone-accent); }
.sf-config-index input { border:0; background:none; outline:0; flex:1; color:var(--sf-ink); }
.sf-config-index nav { display:grid; gap:2px; grid-template-columns:minmax(0,1fr); }
.sf-module {
  display:grid; grid-template-columns:20px 1fr; align-items:center; gap:2px 10px; font-size:14px;
  padding:9px 12px; text-align:left; background:none; border:none; border-radius:7px; color:var(--sf-ink-2);
}
.sf-module small { grid-column:2; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; color:var(--sf-ink-3); font-size:12px; }
.sf-module:hover { background:var(--sf-surface-hover); }
.sf-module[aria-current] { background:var(--sf-zone-soft); box-shadow:inset 3px 0 var(--sf-zone-accent); color:var(--sf-zone-accent); }
.sf-module[aria-current]>span { font-weight:700; }
.sf-sys-panel { min-width:0; }
.sf-sys-panel header { display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:14px; }
.sf-sys-panel h2 { font-size:19px; line-height:1.4; }
.sf-sys-panel p { color:var(--sf-ink-3); font-size:13px; margin:4px 0 0; }
.sf-config-content { margin-top:10px; }
.sf-routing-title { display:flex; align-items:center; justify-content:space-between; gap:6px; }
.sf-routing-title strong { font-size:15px; }
.sf-routing-title span { font-size:12px; color:var(--sf-ink-3); }
.sf-routing-form { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.sf-routing-form[data-editing=true] .sf-select-trigger { border-color:var(--sf-zone-accent); }
.sf-config-content .sf-card { padding:18px; gap:14px; }
.sf-config-content > div { animation:sf-fade .16s ease-out; }
.sf-config-extra { padding-top:10px; border-top:1px solid var(--sf-border); }
.sf-config-extra summary { font-weight:600; color:var(--sf-zone-accent); }
.sf-config-extra[open] summary { margin-bottom:10px; }
.sf-mode { width:13px; height:13px; border:1px solid #8595a1; border-radius:50%; background:linear-gradient(90deg,#243246 50%,white 50%); }
.sf-mode[data-mode=light] { background:white; }
.sf-mode[data-mode=dark] { background:#243246; }
.sf-switch { display:flex; align-items:center; gap:8px; flex:none; background:none; color:var(--sf-ink-2); border:0; font-weight:550; }
.sf-switch::before { content:""; background:radial-gradient(circle at 10px 50%,white 6px,transparent 7px),#728089; width:34px; height:20px; border-radius:12px; }
.sf-switch[aria-checked=true]::before { background:radial-gradient(circle at 24px 50%,white 6px,transparent 7px),#078475; }
@container sf (max-width:760px) {
  .sf-sys { grid-template-columns:minmax(0,1fr); gap:12px; }
  .sf-config-index { position:static; }
  .sf-config-index nav { display:flex; flex-wrap:wrap; }
  .sf-module { padding:7px; font-size:12px; gap:3px; }
  .sf-module small { display:none; }
  .sf-config-content .sf-card { padding:12px; }
}
`;
