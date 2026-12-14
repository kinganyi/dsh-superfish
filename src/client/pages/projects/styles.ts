export const projectStyles = `
.sf-project .sf-title .sf-select-trigger {
  font:inherit; letter-spacing:inherit; color:var(--sf-ink); background:none; border:0; border-radius:4px; padding:0;
}
.sf-project .sf-title .sf-select-trigger:hover { color:var(--sf-zone-accent); }
.sf-project .sf-title .sf-select-trigger svg { width:22px; height:22px; }
.sf-proj-divider { height:11px; width:1px; background:var(--sf-border-strong); }
.sf-proj-body { display:grid; grid-template-columns:minmax(0,1.55fr) minmax(355px,1fr); align-items:start; gap:16px; }
.sf-proj-left { min-width:0; display:grid; grid-template-columns:minmax(0,1fr); gap:16px; }
.sf-proj-right { position:sticky; top:12px; min-width:0; }
.sf-goal { display:flex; align-items:center; gap:18px; padding:18px; }
.sf-gauge { flex:none; display:grid; place-items:center; width:clamp(82px,9cqw,112px); }
.sf-gauge svg,.sf-gauge strong { grid-area:1/1; }
.sf-gauge svg { width:100%; }
.sf-gauge strong { font:bold italic clamp(19px,2.1cqw,25px) Arial,sans-serif; letter-spacing:-.045em; }
.sf-gauge small { font-size:.58em; margin-left:2px; }
.sf-goaltext { display:flex; flex:1; min-width:0; flex-direction:column; gap:7px; }
.sf-goaltext > div:first-child,.sf-counts { display:flex; align-items:center; gap:12px; justify-content:space-between; }
.sf-goaltext strong { font-size:16px; }
.sf-goaltext .sf-mono { font-size:11px; color:var(--sf-ink-3); }
.sf-goaltext button { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; padding:0; text-align:left; border:none; background:none; color:var(--sf-ink-2); }
.sf-goaltext button svg { vertical-align:middle; margin-left:5px; }
.sf-goaltext button:hover { color:var(--sf-zone-accent); }
.sf-counts { font-size:12px; color:var(--sf-ink-3); justify-content:flex-start; flex-wrap:wrap; gap:4px 18px; }
.sf-counts b { color:var(--sf-ink); }
.sf-log > .sf-tabs { padding:6px 16px 0; }
.sf-log .sf-tab[data-current=true] { color:var(--sf-zone-accent); font-weight:700; }
.sf-log .sf-tab[data-current=true]::after { transform:scaleX(1); }
.sf-log .sf-tab small { font-size:12px; }
.sf-logbar,.sf-logbar label,.sf-logrow,.sf-logstate,.sf-logempty { display:flex; align-items:center; gap:8px; }
.sf-logbar { flex-wrap:wrap; padding:12px 16px; }
.sf-logbar label { min-width:120px; flex:1; padding:6px 9px; background:var(--sf-bg); border-radius:6px; color:var(--sf-ink-3); }
.sf-logbar label:focus-within { box-shadow:0 0 0 2px var(--sf-zone-line); }
.sf-logbar input { background:none; border:none; color:var(--sf-ink); outline:none; padding:0; flex:1; }
.sf-logbar input::placeholder { color:var(--sf-ink-3); }
.sf-logempty { flex-wrap:wrap; justify-content:center; padding:32px 16px; color:var(--sf-ink-3); }
.sf-logitem { display:flex; align-items:center; flex-wrap:wrap; border-top:1px solid var(--sf-hairline); padding-inline:16px; }
.sf-logitem:hover,.sf-logitem:has([aria-expanded=true]) { background:var(--sf-surface-subtle); }
.sf-logrow { background:none; text-align:left; gap:14px; flex:1; border:0; padding:11px 0; }
.sf-loglabel { flex:1; min-width:0; }
.sf-loglabel > * { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.sf-loglabel strong { font-size:14px; }
.sf-loglabel small,.sf-logrow time,.sf-logstate,.sf-logdetail,.sf-transmit small { font-size:12px; color:var(--sf-ink-3); }
.sf-logdetail { width:100%; display:grid; gap:6px; padding:0 0 14px; }
.sf-more { width:100%; }
.sf-radio { min-height:435px; height:clamp(460px,calc(var(--sf-height,100dvh) - 308px + var(--sf-reclaimed,0px)),720px); }
.sf-radio > .sf-tech-head { align-items:center!important; gap:9px; }
.sf-radio > .sf-tech-head > :first-child > :last-child { font-size:12px!important; color:var(--sf-ink-3); }
.sf-radio > .sf-tech-head > :last-child { width:100%; }
.sf-radio > .sf-tech-head .sf-select-wrap { min-width:95px!important; flex:1; }
.sf-radio > .sf-tech-head .sf-select-trigger { background:var(--sf-bg); border:0; }
.sf-radio > div:nth-child(2) { overflow:auto; }
.sf-message { position:relative; flex:none; }
.sf-author { position:absolute; top:12px; left:0; display:grid; place-items:center; background:var(--sf-surface-well); color:var(--sf-ink); width:30px; height:30px; border-radius:50%; }
.sf-author[data-me=true] { background:var(--sf-zone-soft); color:var(--sf-zone-accent); }
.sf-transmit { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; border-top:1px solid var(--sf-border); padding:10px 3px 0; }
.sf-transmit .sf-actions { margin:0; }
.sf-transmit .sf-actions > *:last-child { flex:1; }
.sf-transmit small { font-size:11px; }
.sf-transmit textarea { background:var(--sf-surface-subtle); }
@container sf (max-width:895px) {
  .sf-proj-body { grid-template-columns:minmax(0,1fr); }
  .sf-proj-right { position:static; }
  .sf-log > div:not(.sf-tabs) { max-height:430px; overflow:auto; }
}
@container sf (max-width:560px) {
  .sf-log .sf-tab { font-size:12px; gap:4px; }
  .sf-log .sf-tab svg,.sf-logrow time { display:none; }
  .sf-goal { padding:12px; gap:10px; }
  .sf-project .sf-title { max-width:98%; }
  .sf-project .sf-summary { max-width:100%; gap:4px; font-size:11px; }
  .sf-project .sf-actions { gap:4px; }
  .sf-log > .sf-tabs { padding:5px 8px 0; }
  .sf-logbar,.sf-logitem { padding-inline:9px; }
  .sf-logrow { gap:7px; }
}
`;
