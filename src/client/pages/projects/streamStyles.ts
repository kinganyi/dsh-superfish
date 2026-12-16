export const streamStyles = `
.sf-log .sf-stream-actions { display:flex; margin-left:auto; align-items:center; flex-wrap:wrap; gap:6px; padding-bottom:5px; }
.sf-streams { --inset:16px; --indent:23px; font-variant-numeric:tabular-nums; }
.sf-stream-guide { display:flex; align-items:center; gap:26px; padding:28px 6%; }
.sf-stream-guide > svg { color:var(--sf-zone-accent); width:25%; max-width:132px; flex:none; }
.sf-stream-guide strong { font-size:15px; }
.sf-stream-guide p { margin-top:5px; font-size:13px; line-height:1.75; color:var(--sf-ink-2); max-width:30em; }
.sf-streams .sf-stream:not(:first-of-type),.sf-streams .sf-stream-guide + .sf-stream { border-top:1px solid var(--sf-hairline); }
.sf-stream-head { position:relative; padding:14px var(--inset); transition:background .16s; }
.sf-stream:last-child:not([data-open=true]) .sf-stream-head { border-radius:0 0 var(--sf-r-panel) var(--sf-r-panel); }
.sf-stream[data-open=true] .sf-stream-head { background:var(--sf-zone-soft); }
.sf-stream-head:hover { background:var(--sf-surface-subtle); }
.sf-stream-head button { display:flex; align-items:center; width:100%; gap:8px; padding:0; background:none; border:0; text-align:left; }
.sf-stream-head button::after { content:""; position:absolute; inset:0; }
.sf-stream-head button:focus-visible { outline:none; }
.sf-stream-head button:focus-visible::after { outline:2px solid var(--sf-zone-accent); outline-offset:-3px; border-radius:8px; }
.sf-stream-head button > svg:nth-child(2),.sf-stream-head:hover strong,.sf-stream[data-open=true] .sf-stream-head strong { color:var(--sf-zone-accent); }
.sf-stream-head strong { font-size:15px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sf-stream-count,.sf-stream-pct { flex:none; color:var(--sf-ink-2); }
.sf-stream-count { font-size:12px; }
.sf-stream-pct { font-size:15px; color:var(--sf-zone-accent); margin-left:auto; }
.sf-stream-pct[data-blocked=true],.sf-stream-warning { color:var(--sf-warn); }
.sf-stream-summary { margin:9px 0 0 var(--indent); }
.sf-stream-stats { margin-top:7px; display:flex; flex-wrap:wrap; align-items:center; gap:3px 16px; color:var(--sf-ink-3); font-size:12px; }
.sf-stream-stats b { color:var(--sf-ink-2); }
.sf-stream-lead { max-width:46%; margin-left:auto; text-overflow:ellipsis; overflow:hidden; white-space:nowrap; }
.sf-stream[data-unlinked=true] .sf-stream-head { background:var(--sf-surface-subtle); }
.sf-stream[data-unlinked=true] .sf-stream-head strong { font-size:13px; color:var(--sf-ink-2); }
.sf-stream[data-unlinked=true] .sf-stream-head:is(:hover,:focus-within) strong { color:var(--sf-zone-accent); }
.sf-stream[data-unlinked=true] .sf-stream-count { margin-left:auto; }
.sf-stream[data-pm=true] { position:relative; }
.sf-stream[data-pm=true]::before { content:""; position:absolute; left:0; top:8px; bottom:8px; width:3px; border-radius:2px; background:var(--sf-zone-accent); opacity:.55; }
.sf-stream[data-pm=true] .sf-stream-head { background:var(--sf-zone-soft); }
.sf-stream[data-pm=true] .sf-stream-head strong { color:var(--sf-zone-accent); font-weight:700; }
.sf-stream[data-pm=true] .sf-stream-head button > svg:nth-child(2) { color:var(--sf-zone-accent); }
.sf-stream[data-pm=true] .sf-stream-count { margin-left:auto; }
.sf-stream-children { margin-left:calc(var(--inset) + 7px); border-left:1px solid var(--sf-zone-line); }
.sf-stream-caption { padding:12px var(--inset) 0; color:var(--sf-ink-3); font-size:12px; overflow-wrap:anywhere; }
.sf-streams .sf-logbar,.sf-streams .sf-logbar label,.sf-streams .sf-logrow,.sf-streams .sf-logstate { display:flex; align-items:center; gap:8px; }
.sf-streams .sf-logbar { flex-wrap:wrap; padding:12px var(--inset); font-size:13px; }
.sf-streams .sf-logbar label { flex:1; min-width:98px; border-radius:6px; background:var(--sf-bg); color:var(--sf-ink-3); padding:6px 9px; }
.sf-streams .sf-logbar label:focus-within { box-shadow:0 0 0 2px var(--sf-zone-line); }
.sf-streams .sf-logbar input { background:none; border:none; outline:none; padding:0; flex:1; color:var(--sf-ink); }
.sf-streams .sf-logbar input::placeholder { color:var(--sf-ink-3); }
.sf-streams .sf-logitem { display:flex; align-items:center; flex-wrap:wrap; border-top:1px solid var(--sf-hairline); padding-inline:var(--inset); }
.sf-streams .sf-logitem:hover,.sf-streams .sf-logitem:has([aria-expanded=true]) { background:var(--sf-surface-subtle); }
.sf-streams .sf-logrow { position:relative; background:none; text-align:left; gap:10px; flex:1; border:0; padding:11px 0; }
.sf-streams .sf-logrow::before { content:""; position:absolute; width:calc(var(--inset) - 3px); left:calc(-1 * var(--inset)); border-top:1px solid var(--sf-zone-line); }
.sf-streams .sf-crew-diver { flex:none; }
.sf-streams .sf-loglabel { flex:1; min-width:0; }
.sf-streams .sf-loglabel > * { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.sf-streams .sf-loglabel strong { font-size:14px; }
.sf-streams .sf-loglabel small { display:flex; gap:6px; }
.sf-streams .sf-loglabel small span { overflow:hidden; text-overflow:ellipsis; }
.sf-streams .sf-loglabel small,.sf-streams .sf-logrow time,.sf-streams .sf-logstate,.sf-streams .sf-logdetail { font-size:12px; color:var(--sf-ink-3); }
.sf-streams .sf-logdetail { flex:0 0 100%; display:grid; grid-template-columns:minmax(0,1fr); gap:9px; padding:0 0 16px var(--indent); overflow-wrap:anywhere; }
.sf-streams .sf-task-group { display:grid; grid-template-columns:6.5em minmax(0,1fr); align-items:start; gap:6px; }
.sf-streams .sf-task-group .sf-num { justify-self:start; }
.sf-streams .sf-task-group p { white-space:pre-wrap; font-size:13px; line-height:1.65; color:var(--sf-ink-2); }
.sf-streams .sf-task-group p + p { margin-top:5px; }
.sf-streams .sf-more { width:100%; margin-bottom:6px; font-size:13px; }
@media (prefers-reduced-motion: no-preference) {
  .sf-stream-children,.sf-streams .sf-logdetail { animation:sf-fade .18s ease-out; }
}
@container sf (max-width:895px) {
  .sf-stream-children { max-height:430px; overflow:auto; scrollbar-gutter:stable; }
}
@container sf (max-width:560px) {
  .sf-streams { --inset:10px; --indent:18px; }
  .sf-stream-guide { gap:16px; padding:20px 14px; }
  .sf-streams .sf-logrow { gap:6px; }
  .sf-streams .sf-logrow time { display:none; }
  .sf-stream-stats { gap:3px 10px; }
}
@container sf (max-width:440px) {
  .sf-log .sf-stream-actions { flex-basis:100%; justify-content:flex-end; padding-block:5px; }
  .sf-stream-guide svg,.sf-streams .sf-logrow .sf-crew-diver,.sf-stream-head button > svg:nth-child(2) { display:none; }
  .sf-stream-head button { gap:5px; }
  .sf-stream-head strong,.sf-stream-pct { font-size:13px; }
  .sf-streams .sf-logdetail { padding-left:0; }
}
`;
