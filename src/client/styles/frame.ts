export const frame = `
.sf-root {
  container:sf / inline-size; position:relative; isolation:isolate; width:100%; height:100%;
  min-width:0; min-height:0; overflow:hidden; display:flex; flex-direction:column;
  color:var(--sf-ink); background:var(--sf-bg); color-scheme:light;
  font:13px/1.52 var(--sf-font-sans); overflow-wrap:anywhere; font-variant-numeric:tabular-nums;
  --sf-signal:#c2fa54; --sf-pad:clamp(14px,2.2cqw,36px);
}
.sf-root[data-theme=dark] { color-scheme:dark; }
.sf-root,.sf-root *,.sf-root *::after,.sf-root *::before { box-sizing:border-box; }
.sf-root * { scrollbar-width:thin; scrollbar-color:var(--sf-border-strong) transparent; }
.sf-root ::selection { background:var(--sf-zone-line); }
.sf-mast,.sf-inner,.sf-brand,.sf-global,.sf-route,.sf-finder,.sf-health,.sf-health > span,.sf-actions,.sf-index,.sf-summary {
  display:flex; align-items:center;
}
.sf-mast { flex:none; background:var(--sf-surface); border-bottom:1px solid var(--sf-border); }
.sf-inner,.sf-page { width:100%; max-width:1640px; margin-inline:auto; padding-inline:var(--sf-pad); }
.sf-inner { min-height:62px; gap:clamp(12px,2.5cqw,42px); }
.sf-brand,.sf-global,.sf-route,.sf-finder,.sf-health,.sf-mark-button {
  border:0; background:none; padding:0; white-space:nowrap;
}
.sf-brand { gap:6px; font:italic 900 21px/1 "Arial",sans-serif; letter-spacing:-1px; }
.sf-brand svg { transition:transform .35s var(--sf-spring); }
.sf-brand:hover svg { transform:rotate(-13deg) translateY(-2px); }
.sf-global { gap:3px; }
.sf-route,.sf-finder,.sf-health {
  gap:7px; font-weight:550; padding:9px clamp(8px,1.25cqw,20px); border-radius:7px; color:var(--sf-ink-2);
  transition:background .17s,color .17s;
}
.sf-route { font-weight:600; font-size:14px; position:relative; }
.sf-route:hover,.sf-finder:hover,.sf-health:hover { background:var(--sf-surface-well); color:var(--sf-ink); }
.sf-route[aria-current=page] { background:#17232a; color:white; }
.sf-root[data-theme=dark] .sf-route[aria-current=page] { background:#35434b; }
.sf-route[aria-current=page] svg { color:var(--sf-signal); }
.sf-route[aria-current=page]::after {
  content:""; position:absolute; background:repeating-linear-gradient(110deg,var(--sf-signal) 0 3px,transparent 3px 5px);
  height:4px; width:14px; right:6px; bottom:0; animation:sf-mark .25s var(--sf-ease);
}
.sf-route b { position:absolute; right:-4px; top:-4px; z-index:1; font:700 11px/17px var(--sf-font-mono); padding:0 5px; color:var(--sf-danger); border-radius:5px; background:var(--sf-danger-soft); }
.sf-route-todo-dot { position:absolute; left:1px; top:1px; z-index:1; width:7px; height:7px; border-radius:50%; background:#e87722; box-shadow:0 0 0 2px var(--sf-surface); pointer-events:none; }
.sf-route-todo-label { display:none; align-items:center; font:600 10.5px/1 var(--sf-font-mono); color:#b45309; background:rgba(217,119,6,.14); border:1px solid rgba(217,119,6,.32); border-radius:999px; padding:2px 5px; white-space:nowrap; }
.sf-root[data-theme=dark] .sf-route-todo-label { color:#fdba74; background:rgba(245,158,11,.16); border-color:rgba(245,158,11,.36); }
@container sf (min-width:1280px) { .sf-route-todo-label { display:inline-flex; } }
.sf-finder { margin-left:auto; background:var(--sf-bg); border:1px solid var(--sf-hairline); color:var(--sf-ink-3); padding:6px 10px; gap:8px; }
.sf-root kbd { font-size:11px; background:var(--sf-surface); border:1px solid var(--sf-border); border-radius:4px; padding:0 5px; }
.sf-main { flex:1; min-height:0; display:flex; flex-direction:column; }
.sf-view { flex:1; min-height:0; min-width:0; overflow:auto; overscroll-behavior:contain; }
.sf-page { display:flex; flex-direction:column; gap:18px; padding-block:16px 25px; }
.sf-page > * { flex-shrink:0; min-width:0; }
.sf-horizon {
  background:var(--sf-surface); display:flex; flex-direction:column; justify-content:center; align-items:flex-start;
  min-height:clamp(116px,11.5cqw,148px); padding:16px 22px; gap:0;
  border-radius:var(--sf-r-panel); border:1px solid var(--sf-border); position:relative;
}
.sf-plate {
  position:absolute; inset:0 0 0 auto; overflow:hidden; width:67%; border-radius:0 9px 9px 0;
  mask-image:linear-gradient(95deg, transparent 2%,#0003 18%,black 53%);
  background:var(--sf-zone-accent); pointer-events:none;
}
.sf-print {
  position:absolute; inset:0; background-repeat:no-repeat; background-size:max(100%, 820px) 509%; filter:saturate(.52);
  opacity:.88; animation:sf-arrive .55s var(--sf-ease);
}
.sf-root[data-theme=dark] .sf-print { opacity:.81; }
.sf-plate::before,.sf-plate::after { content:""; position:absolute; inset:0; }
.sf-plate::before {
  z-index:1; background:radial-gradient(var(--sf-surface) 1px,transparent 1.35px) 0 0 / 4px 4px;
  mask:linear-gradient(100deg,black 12%,transparent 58%);
}
.sf-plate::after {
  background:linear-gradient(108deg,var(--sf-surface) 8%,transparent 58%),linear-gradient(-24deg,#0c202b66,transparent 38%);
}
.sf-sighting {
  position:absolute; z-index:2; right:14px; bottom:11px; height:7px; width:90px;
  background:repeating-linear-gradient(90deg,#fff9 0 1px,transparent 1px 5px);
  border-inline:2px solid white;
}
.sf-caption { display:contents; }
.sf-index,.sf-title,.sf-summary { position:relative; max-width:70%; }
.sf-index { gap:8px; font-size:11px; font-weight:700; letter-spacing:.12em; color:var(--sf-zone-accent); }
.sf-index i {
  width:14px; height:10px; transform:skewX(-24deg); margin-left:2px;
  background:repeating-linear-gradient(90deg,currentColor 0 3px,transparent 3px 5px);
}
.sf-title { display:flex; align-items:center; gap:12px; font-size:clamp(22px,2.45cqw,32px); font-weight:750; line-height:1.3; letter-spacing:-.025em; margin:5px 0; }
.sf-summary { font-size:13px; color:var(--sf-ink-2); gap:8px; flex-wrap:wrap; }
.sf-actions { position:relative; gap:7px; flex-wrap:wrap; max-width:100%; margin-top:10px; }
.sf-statusbar { position:relative; flex:none; background:var(--sf-surface); border-top:1px solid var(--sf-border); }
.sf-statusbar .sf-inner { min-height:30px; font-size:11px; color:var(--sf-ink-3); gap:16px; padding-right:calc(var(--sf-pad) + 30px); }
.sf-health { gap:12px; padding:4px 3px; font:11px/1.5 var(--sf-font-mono); }
.sf-health > span { gap:6px; }
.sf-statusbar .sf-led { width:6px; height:6px; }
.sf-hints { margin-left:auto; }
.sf-quick-call { display:inline-flex; align-items:center; gap:6px; background:none; border:none; padding:3px 0; color:var(--sf-accent); font-weight:600; margin-left:auto; white-space:nowrap; }
.sf-quick-call:hover { text-decoration:underline; }
@container sf (max-width:1000px) { .sf-quick-call + .sf-hints { display:none; } }
@container sf (max-width:420px) { .sf-mast .sf-inner { padding-inline:2px; gap:1px; } .sf-root .sf-route { font-size:10px; letter-spacing:-.05em; } .sf-statusbar .sf-inner { gap:5px; padding-inline:8px; } .sf-health {gap:6px;} .sf-finder,.sf-density {padding:3px;} }
.sf-root[data-home=true] .sf-whale-canvas--bg {visibility:hidden;}
/* Reserve only vertical scroll tracks, including in classic Windows scrollbar mode. */
.sf-view,.sf-pane-scroll,.sf-crew-list,.ev-sheet,.atlas-list,.atlas-reading,.atlas-scroll,.atlas-links,.atlas-relations,
.sf-textarea { scrollbar-gutter:stable; }
.sf-backdrop { position:absolute; inset:0; pointer-events:none; overflow:hidden; z-index:-1; }
.sf-density {
  display:grid; place-items:center; padding:7px; color:var(--sf-ink-2); border-radius:6px;
  background:none; border:1px solid transparent; margin-left:-12px;
}
.sf-density:hover,.sf-density[aria-pressed=true] { background:var(--sf-zone-soft); color:var(--sf-zone-accent); }
.sf-root[data-compact=true] { --sf-reclaimed:80px; }
.sf-root[data-compact=true] .sf-horizon {
  flex-direction:row; flex-wrap:wrap; align-items:center; justify-content:space-between;
  min-height:0; padding:0; background:none; border:none; gap:10px;
}
.sf-root[data-compact=true] .sf-plate,.sf-root[data-compact=true] .sf-caption .sf-index { display:none; }
.sf-root[data-compact=true] .sf-caption { display:block; }
.sf-root[data-compact=true] .sf-title { font-size:20px; margin:0; }
.sf-root[data-compact=true] :is(.sf-title,.sf-summary) { max-width:100%; }
.sf-root[data-compact=true] .sf-actions { margin-top:0; }
.sf-root[data-compact=true] .sf-page { gap:12px; }
@container sf (max-width:1050px) {
  .sf-density { margin-left:0; }
}
@container sf (max-width:680px) {
  .sf-density { padding-inline:4px; }
  .sf-route { min-width:0; }
}
@keyframes sf-mark { from { transform:scaleX(0); } }
@keyframes sf-fade { from { opacity:0; } }
@keyframes sf-deploy { from { opacity:.2; transform:translateY(9px); } }
@keyframes sf-arrive { from { opacity:.16; transform:scale(1.026); } }
@container sf (min-width:1200px) {
  .sf-horizon { padding:19px 26px; }
  .sf-finder { min-width:180px; }
  .sf-finder kbd { margin-left:auto; }
}
@container sf (max-width:1050px) {
  .sf-inner { gap:12px; }
  .sf-brand span,.sf-finder span { display:none; }
  .sf-plate { width:64%; }
  .sf-print { width:max(100%,720px); right:-8%; left:auto; }
  .sf-route { padding-inline:10px; }
}
@container sf (max-width:830px) {
  .sf-brand,.sf-finder kbd,.sf-totals { display:none; }
  .sf-inner { min-height:54px; gap:4px; }
  .sf-route { padding:8px; font-size:13px; gap:5px; }
  .sf-plate { width:56%; mask-image:linear-gradient(95deg,transparent,#000a 65%,black); }
  .sf-print { right:-24%; }
  .sf-caption { max-width:88%; }
  .sf-horizon { padding:14px; }
  .sf-page { padding-block:12px; gap:12px; }
}
@container sf (max-width:680px) {
  .sf-route { flex-direction:column; gap:4px; font-size:11px; padding:6px 2px; }
  .sf-global { flex:1; display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); }
  .sf-route b { position:absolute; top:1px; right:2px; line-height:14px; padding:0 3px; }
  .sf-finder { padding:6px; }
  .sf-mast .sf-inner { padding:6px; }
  .sf-summary { font-size:12px; }
  .sf-index,.sf-title,.sf-summary { max-width:100%; }
  .sf-plate { width:46%; opacity:.46; }
  .sf-hints { display:none; }
}
`;
