export const observatoryStyle = `
.sf-evolution .ev-workbench{
 display:grid;grid-template-columns:minmax(160px,21%) minmax(165px,32%) 1fr;align-items:center;
 min-width:0;position:relative;isolation:isolate;
 padding:clamp(14px,2.5cqw,42px) 0;
 background:radial-gradient(ellipse closest-side at 37% 54%,var(--sf-accent-soft),transparent 98%),var(--sf-surface-subtle);
 border-bottom:1px solid var(--sf-border);
}
.ev-workbench nav{display:grid;margin-right:8px}
.ev-workbench nav button{font:600 16px/1.6 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));color:var(--sf-ink-2);background:none;
 border:0;border-block:1px solid transparent;display:flex;align-items:center;gap:8px;padding:12px;cursor:pointer;text-align:start}
.ev-workbench nav button[aria-pressed=true],.ev-workbench nav button:hover{
 color:var(--sf-zone-accent);border-color:var(--sf-zone-line,currentColor);
 background:linear-gradient(90deg,var(--sf-accent-soft),transparent)}
.ev-workbench nav button small{display:block;color:var(--sf-zone-accent);font:600 15px/1.55 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif))}
.ev-workbench .ev-specimen{position:relative;display:grid;place-items:center;width:100%;max-width:325px;margin:0 auto;aspect-ratio:1;color:var(--sf-accent-2)}
.ev-specimen svg{position:absolute;inset:0;width:100%;opacity:.78;overflow:visible}
.ev-workbench .ev-specimen>span{width:117%!important;position:absolute;filter:drop-shadow(0 7px 6px var(--sf-focus-halo));pointer-events:none}
.ev-workbench .ev-sample[hidden]{display:none}
.ev-workbench .ev-sample:not([hidden]){display:grid;gap:12px;padding:0 clamp(10px,2.4cqw,42px);min-width:0}
.ev-workbench .ev-row,.ev-workbench .ev-launch{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.ev-workbench .ev-launch .sf-btn{white-space:normal;min-height:36px;padding:6px 12px}
.ev-workbench .ev-launch>.sf-btn:first-child,.ev-workbench .ev-launch .ev-pull-menu>.sf-btn:first-child{background:var(--sf-btn-primary-bg, var(--sf-accent));color:var(--sf-btn-primary-fg, var(--sf-ink-inv))}
.ev-workbench .ev-launch .sf-btn svg{color:currentColor}
.ev-workbench .ev-reading h2{font:600 24px/1.45 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));color:var(--sf-ink);margin:0}
.ev-workbench .ev-reading p{margin:5px 0 0;color:var(--sf-ink-2);font-size:16px}
.ev-workbench .ev-reading b{color:var(--sf-zone-accent);font:600 24px/1.3 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));font-variant-numeric:tabular-nums}
@container (max-width:780px){
 .sf-evolution .ev-workbench{grid-template-columns:36% minmax(0,1fr);background-position:left}
 .ev-workbench nav{display:flex;grid-column:1/-1;margin:0 0 16px;flex-wrap:wrap}
 .ev-workbench nav button{font-size:16px;flex:auto;justify-content:center;padding:6px}
}
@container (max-width:510px){
 .sf-evolution .ev-workbench{grid-template-columns:minmax(0,1fr)}
 .ev-workbench .ev-specimen{max-width:150px}
 .ev-workbench nav button svg{display:none}
}
@media (prefers-reduced-motion:no-preference){
 .ev-workbench .ev-specimen{animation:ev-develop .38s ease-out}
 .ev-specimen[data-live=true] .ev-reading-arm{animation:ev-analyze 13s infinite linear}
 @keyframes ev-develop{from{transform:translateY(4px);opacity:.35}}
 @keyframes ev-analyze{to{transform:rotate(360deg)}}
}

/* M6 vivid dual-theme overrides: consume only evolution-local --ev-* tokens (defined on .sf-evolution). */
.sf-evolution .ev-workbench{
 background-color:var(--ev-surface-subtle);
 background-image:radial-gradient(ellipse closest-side at 37% 54%,var(--ev-accent-soft),transparent 98%);
 border-bottom-color:var(--ev-border);
}
.ev-workbench nav button{
 color:var(--ev-ink-2);background-color:transparent;border:1px solid transparent;border-radius:8px;
 transition:transform 150ms ease,opacity 150ms ease,background-color 150ms ease,border-color 150ms ease;
}
.ev-workbench nav button svg{display:block;flex:none}
.ev-workbench nav button:hover:not([aria-pressed=true]){background-color:var(--ev-surface-hover);color:var(--ev-ink);border-color:transparent}
.ev-workbench nav button[aria-pressed=true],
.ev-workbench nav button[aria-pressed=true]:hover{
 color:var(--ev-sel-fg);border-color:var(--ev-sel-border);background-color:var(--ev-sel-bg);background-image:none;
}
.ev-workbench nav button small{color:var(--ev-accent)}
.ev-workbench nav button[aria-pressed=true] small,
.ev-workbench nav button:hover small{color:var(--ev-sel-fg)}
.ev-workbench .ev-specimen{color:var(--ev-accent-strong)}
.ev-workbench .ev-reading h2{color:var(--ev-ink)}
.ev-workbench .ev-reading p{color:var(--ev-ink-2)}
.ev-workbench .ev-reading b{color:var(--ev-accent)}
.ev-workbench .ev-sample .ev-muted{color:var(--ev-ink-2)}
.sf-evolution .ev-workbench .ev-launch .sf-btn{
 white-space:nowrap;height:auto;min-height:36px;padding:6px 12px;
 background-color:var(--ev-btn-bg);color:var(--ev-btn-fg);border-color:var(--ev-btn-border);
}
.sf-evolution .ev-workbench .ev-launch .sf-btn:hover:not(:disabled){
 background-color:var(--ev-btn-hover-bg);color:var(--ev-btn-fg);border-color:var(--ev-btn-hover-border);
}
.sf-evolution .ev-workbench .ev-launch .sf-btn svg{color:currentColor;display:block;flex:none}
.sf-evolution .ev-workbench .ev-launch>.sf-btn:first-child,
.sf-evolution .ev-workbench .ev-launch .ev-split-main{
 background-color:var(--ev-btn-primary-bg);color:var(--ev-btn-primary-fg);border-color:var(--ev-btn-primary-bg);font-weight:600;
}
.sf-evolution .ev-workbench .ev-launch>.sf-btn:first-child:hover:not(:disabled),
.sf-evolution .ev-workbench .ev-launch .ev-split-main:hover:not(:disabled){
 background-color:var(--ev-btn-primary-hover);color:var(--ev-btn-primary-fg);border-color:var(--ev-btn-primary-hover);
}
.sf-evolution .ev-workbench .ev-launch .sf-btn.sf-btn-danger,
.sf-evolution .ev-workbench .ev-launch .ev-auto-btn[data-active="true"]{
 background-color:var(--ev-btn-danger-bg);color:var(--ev-btn-danger-fg);border-color:var(--ev-btn-danger-border);
}
.sf-evolution .ev-workbench .ev-launch .sf-btn.sf-btn-danger:hover:not(:disabled),
.sf-evolution .ev-workbench .ev-launch .ev-auto-btn[data-active="true"]:hover:not(:disabled){
 background-color:var(--ev-btn-danger-hover-bg);color:var(--ev-btn-danger-fg);border-color:var(--ev-btn-danger-hover-border);
}
.sf-evolution .ev-workbench .ev-split-toggle{
 background-color:var(--ev-btn-bg);color:var(--ev-btn-fg);border-color:var(--ev-btn-border);
}
.sf-evolution .ev-workbench .ev-split-toggle[aria-expanded="true"]{
 background-color:var(--ev-sel-bg);color:var(--ev-sel-fg);border-color:var(--ev-sel-border);
}
`;
