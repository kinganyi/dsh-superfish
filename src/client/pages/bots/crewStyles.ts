// All selectors are scoped to the plugin's crew panel. The rail and the main
// dossier collapse independently to fit docked and split-screen workspaces.
export const CREW_CSS = `
.sf-root .sf-crew {
  --crew-pad: clamp(14px, 1.6cqi, 22px);
  color: var(--sf-ink);
  overflow-wrap: anywhere;
}
.sf-crew [hidden] { display:none !important }
.sf-crew :is(h2,h3,h4,p) { margin:0; line-height:1.55 }
.sf-crew h2 { font-size:20px; letter-spacing:-.02em; font-weight:700 }
.sf-crew h3 { display:flex; align-items:center; gap:9px; font-size:14px; font-weight:650 }
.sf-crew p { color:var(--sf-ink-2); font-size:13px; line-height:1.7 }
.sf-crew :is(input,textarea,label,button,h2,h3,span,section,aside,article,div) { min-width:0 }
.sf-crew-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px }
.sf-crew-apart { justify-content:space-between; scroll-margin-top:12px }
.sf-crew-row > svg, .sf-crew button > svg { flex:none }
.sf-root .sf-crew-tabs { max-width:100%; flex-wrap:wrap; overflow:visible; gap:18px }
.sf-root .sf-crew-tabs .sf-tab { flex:none; padding-inline:2px; font-size:13px }
.sf-crew-dirty { position:absolute; right:-4px; top:6px; width:6px; height:6px; border-radius:50%; background:var(--sf-warn); }
.sf-crew-count { min-width:2ch; text-align:left; font:600 12px/1.4 var(--sf-font-mono); opacity:.8 }
.sf-crew-grid { display:grid; grid-template-columns:clamp(226px, 24%, 294px) minmax(0,1fr); gap:16px; align-items:start }
.sf-crew-rail, .sf-crew-dossier {
  background:var(--sf-surface); border:1px solid var(--sf-border);
  border-radius:10px;
}
.sf-crew-rail {
  position:sticky; top:10px; display:flex; flex-direction:column; padding:12px 8px 8px; gap:10px;
  max-height:max(285px, calc(var(--sf-height,100dvh) - 112px)); align-self:start;
}
.sf-crew-rail > .sf-crew-search { margin-inline:4px }
.sf-crew-search { display:flex; align-items:center; position:relative; color:var(--sf-ink-3); max-width:100% }
.sf-crew-search > svg { position:absolute; left:11px; pointer-events:none }
.sf-root .sf-crew-search input { width:100%; padding-left:33px; font-size:12px }
.sf-crew-list { overflow-y:auto; padding:2px; scrollbar-width:thin }
.sf-crew-group h4 { color:var(--sf-ink-3); font-size:12px; margin:10px 10px 4px }
.sf-crew-group:first-child h4 { margin-top:0 }
.sf-root .sf-crew-choice {
  appearance:none; border:0; border-radius:6px; padding:10px 9px; width:100%;
  text-align:left; background:transparent; color:var(--sf-ink);
  display:flex; align-items:center; gap:10px; cursor:pointer; font:inherit;
  transition:background-color .16s, color .16s;
}
.sf-crew-choice + .sf-crew-choice { margin-top:2px }
.sf-root .sf-crew-choice:hover { background:var(--sf-surface-hover) }
.sf-root .sf-crew-choice[aria-current=true] {
  color:var(--sf-zone-accent); background:var(--sf-zone-soft);
  box-shadow:inset 3px 0 var(--sf-zone-accent);
}
.sf-crew-choice strong { font-size:13px; font-weight:620; line-height:1.6 }
.sf-crew-fill { flex:1 }
.sf-crew-meta {
  display:inline-flex; color:var(--sf-ink-3); font-size:12px; line-height:1.55; font-weight:400;
  gap:6px; align-items:center; flex-wrap:wrap; font-variant-numeric:tabular-nums;
}
.sf-crew-clip { display:block; text-overflow:ellipsis; overflow:hidden; white-space:nowrap }
.sf-crew-star { color:var(--sf-zone-accent); display:flex }
.sf-crew-star svg { fill:var(--sf-zone-accent) }
.sf-crew-diver { flex:none; overflow:visible }
.sf-avatar-edit { flex:none; display:grid; position:relative; padding:0; border:0; border-radius:50%; background:none }
.sf-avatar-edit > span {
  position:absolute; right:0; bottom:0; display:grid; place-items:center; width:25px; height:25px;
  border:1px solid var(--sf-zone-line); border-radius:50%; background:var(--sf-surface); color:var(--sf-zone-accent);
}
.sf-avatar-edit:is(:hover,:focus-visible) > span { background:var(--sf-zone-accent); color:var(--sf-ink-inv) }
.sf-avatar {
  display:grid; gap:10px; font-size:13px; container:sf-avatar / inline-size;
  padding-bottom:12px; border-bottom:1px solid var(--sf-hairline);
}
.sf-avatar:last-child { padding-bottom:0; border-bottom:0 }
.sf-avatar[data-dragging=true] { outline:2px dashed var(--sf-zone-accent); outline-offset:5px; background:var(--sf-zone-soft) }
.sf-avatar-head { display:flex; gap:16px; align-items:center; padding-bottom:2px }
.sf-avatar-preview {
  flex:none; display:grid; place-items:center; padding:4px; border:1px dashed var(--sf-zone-line);
  border-radius:50%; background:radial-gradient(var(--sf-zone-soft),transparent);
}
.sf-avatar-head h3 { font-size:17px; margin-bottom:4px }
.sf-avatar-suits { display:grid; grid-template-columns:repeat(9,minmax(0,1fr)); gap:5px }
.sf-avatar-suits label {
  display:flex; gap:3px; flex-direction:column; align-items:center; justify-content:center; position:relative;
  font-size:12px; color:var(--sf-ink-2); border-radius:8px; padding:6px 2px; background:var(--sf-surface-subtle);
}
.sf-avatar-suits .sf-crew-diver { width:min(100%,44px); height:auto; aspect-ratio:1 }
.sf-avatar-suits input { position:absolute; inset:0; width:100%; height:100%; opacity:0; cursor:pointer; z-index:1 }
.sf-avatar-suits label:has(input:focus-visible) { outline:2px solid var(--sf-zone-accent); outline-offset:2px }
.sf-avatar-suits label:is(:hover,[data-selected=true]) { color:var(--sf-zone-accent); background:var(--sf-zone-soft) }
.sf-avatar-suits label[data-selected=true] { box-shadow:inset 0 0 0 1.5px var(--sf-zone-accent); font-weight:650 }
.sf-avatar-suits label > span {
  position:absolute; top:0; right:0; width:14px; height:14px; display:grid; place-items:center;
  background:var(--sf-zone-accent); color:var(--sf-ink-inv); border-radius:0 8px 0 6px;
}
.sf-avatar-crop { display:flex; align-items:center; gap:12px; font-size:12px; color:var(--sf-ink-2) }
.sf-avatar-crop input { flex:1; cursor:pointer }
@container sf-avatar (max-width:438px) {
  .sf-avatar-head { gap:10px }
  .sf-avatar-preview .sf-crew-diver { width:58px; height:58px }
  .sf-avatar-suits { grid-template-columns:repeat(3,minmax(0,1fr)) }
  .sf-avatar-suits label { flex-direction:row; padding:4px 2px }
  .sf-avatar-suits .sf-crew-diver { width:34px }
}
.sf-crew-profile {
  display:flex; gap:16px; align-items:center; padding:var(--crew-pad) var(--crew-pad) 12px;
  background:linear-gradient(110deg,var(--sf-zone-soft),transparent 72%); border-radius:10px 10px 0 0;
}
.sf-crew-profile .sf-crew-fill { flex:1 1 200px }
.sf-crew-profile p, .sf-crew-skill p {
  margin-top:3px; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;
}
.sf-crew-profile > .sf-crew-row { justify-content:flex-end; max-width:190px }
.sf-crew-dossier { container:sf-crew-panel / inline-size }
.sf-root .sf-crew-dossier > .sf-tabs { padding-inline:var(--crew-pad); border-bottom:1px solid var(--sf-border) }
.sf-crew-pane { padding:var(--crew-pad); display:flex; flex-direction:column; gap:14px }
.sf-crew-blank {
  display:flex; flex-direction:column; align-items:center; gap:9px; padding:26px 14px;
  text-align:center; color:var(--sf-ink-3); font-size:13px; line-height:1.7;
}
.sf-crew-blank > svg { color:var(--sf-zone-accent); opacity:.8 }
.sf-crew-blank .sf-btn { margin-top:8px }
.sf-crew-pin {
  --pin-color:var(--sf-zone-accent);
  width:36px; height:38px; flex:none; display:grid; place-items:center;
  color:var(--pin-color); background:var(--sf-zone-soft);
  clip-path:polygon(50% 0, 98% 21%, 98% 77%, 50% 100%, 2% 77%, 2% 21%);
}
.sf-crew-pin[data-rank=L2] { --pin-color:var(--sf-ok) }
.sf-crew-pin[data-rank=L1] { --pin-color:var(--sf-ink-3) }
.sf-crew-skill { display:flex; gap:12px; align-items:center; padding:13px 0 }
.sf-crew-pane > .sf-crew-skill {
  background:var(--sf-surface-subtle); border-left:3px solid var(--sf-zone-accent);
  border-radius:4px 7px 7px 4px; padding:14px;
}
.sf-crew-catalog .sf-crew-skill { border-top:1px solid var(--sf-hairline) }
.sf-crew-catalog .sf-crew-skill p { -webkit-line-clamp:1 }
.sf-crew-catalog .sf-crew-skill[data-equipped=true] .sf-crew-link { color:var(--sf-zone-accent) }
.sf-crew-skill p { color:var(--sf-ink-3); font-size:12px }
.sf-crew-library { margin-top:8px }
.sf-crew-library .sf-crew-search { width:182px }
.sf-crew-library .sf-chip-bar { flex-wrap:wrap }
.sf-root .sf-crew-link {
  appearance:none; border:0; padding:0; color:inherit; background:transparent; font:inherit;
  text-align:left; font-size:14px; font-weight:620; line-height:1.55; cursor:pointer; overflow-wrap:anywhere;
}
.sf-root .sf-crew-link:hover { color:var(--sf-zone-accent); text-decoration:underline; text-underline-offset:3px }
.sf-crew-field { display:grid; gap:6px; font-size:13px }
.sf-crew-field > span { font-weight:640 }
.sf-crew-field b { margin-right:9px; font:600 12px var(--sf-font-mono); color:var(--sf-zone-accent) }
.sf-crew-field small { color:var(--sf-ink-3); font-size:12px }
.sf-crew-danger { color:var(--sf-danger) }
.sf-crew-warning { border-left:3px solid var(--sf-warn); padding:10px 12px; background:var(--sf-warn-soft); color:var(--sf-warn); border-radius:4px }
.sf-crew-columns { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,255px),1fr)); gap:20px }
.sf-crew-log { padding:14px 0; display:grid; gap:7px; border-bottom:1px solid var(--sf-hairline) }
.sf-crew-skill-head { padding:var(--crew-pad) var(--crew-pad) 8px; display:grid; gap:12px }
.sf-crew-skill-head h2 { font-size:18px }
.sf-crew-metrics { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; padding-block:6px }
.sf-crew-metrics > div { font-size:12px; color:var(--sf-ink-3); border-left:2px solid var(--sf-zone-line); padding-inline:10px }
.sf-crew-metrics strong { font:650 20px/1.3 var(--sf-font-mono); color:var(--sf-ink); display:block }
.sf-crew-covers { padding-left:18px; margin:0; line-height:1.8 }
.sf-crew-covers li::marker { color:var(--sf-zone-accent) }
.sf-crew-boundary { border-bottom:1px solid var(--sf-hairline); padding-bottom:9px }
.sf-crew-boundary > span:first-child { flex:1 1 140px }
.sf-crew-manual > summary { cursor:pointer; color:var(--sf-zone-accent); font-weight:600 }
.sf-crew-manual .sf-pre { max-height:60vh; margin:12px 0 0; overflow:auto }
.sf-crew-step { display:grid; grid-template-columns:auto 1fr; gap:12px; padding-bottom:12px; border-bottom:1px solid var(--sf-hairline) }
.sf-crew-step p { margin:5px 0; white-space:pre-wrap }
.sf-crew-index { color:var(--sf-zone-accent); font:700 14px/1.6 var(--sf-font-mono) }
.sf-crew-accept { color:var(--sf-ok); font-size:12px }
.sf-crew-form { display:grid; gap:10px; padding:14px; background:var(--sf-surface-subtle); border-radius:7px }
.sf-crew-revisions { display:grid; gap:14px }
.sf-crew-revisions .sf-pane-scroll { overflow:auto }
.sf-crew-history { display:flex; gap:5px; overflow:auto; padding:3px; scrollbar-width:thin }
.sf-root .sf-crew-history button {
  cursor:pointer; flex:none; border-radius:5px; padding:7px 10px; background:transparent;
  border:1px solid var(--sf-border); display:flex; align-items:center; gap:6px; color:inherit; font:inherit;
}
.sf-root .sf-crew-history button:is(:hover,[aria-current=true]) {
  background:var(--sf-zone-soft); border-color:var(--sf-zone-line); color:var(--sf-zone-accent);
}
.sf-crew-rev-actions { position:sticky; bottom:0; padding:12px 0; background:var(--sf-surface); border-top:1px solid var(--sf-border) }
.sf-crew-revisions .sf-textarea:read-only, .sf-crew-revisions .sf-input:read-only { color:var(--sf-ink-2); background:var(--sf-surface-subtle) }
.sf-crew-revisions .sf-btn { white-space:normal }
.sf-crew-revisions :is(.sf-textarea,.sf-input) { min-width:0; max-width:100% }
.sf-crew-revisions .sf-select-wrap { max-width:100% }
@container sf-crew-panel (max-width:660px) {
  .sf-crew-profile { gap:12px; flex-wrap:wrap }
  .sf-crew-profile .sf-crew-diver { width:64px; height:64px }
  .sf-crew-profile > .sf-crew-row { max-width:100% }
  .sf-crew-skill { flex-wrap:wrap; gap:8px }
  .sf-crew-skill .sf-crew-fill { flex:1 1 215px }
  .sf-crew-skill > .sf-crew-row { margin-left:auto }
  .sf-crew-metrics { grid-template-columns:repeat(2,1fr) }
  .sf-root .sf-crew-dossier .sf-crew-tabs { gap:8px }
  .sf-root .sf-crew-dossier .sf-tab { font-size:12px }
}
@container sf (max-width:800px) {
  .sf-crew-grid { grid-template-columns:minmax(0,1fr); gap:12px }
  .sf-crew-rail { position:static; max-height:none; padding:9px; gap:6px }
  .sf-crew-list, .sf-crew-group { display:flex; flex-direction:row }
  .sf-crew-list { overflow-x:auto; scroll-snap-type:x proximity }
  .sf-crew-group { flex:none }
  .sf-crew-group h4 { writing-mode:vertical-rl; margin:auto 6px; align-self:center }
  .sf-root .sf-crew-choice { width:184px; flex:none; margin:0; scroll-snap-align:start; gap:6px; padding:6px }
  .sf-crew-choice > :is(svg,img) { width:32px; height:32px }
  .sf-crew-list .sf-crew-blank { padding:6px; flex-direction:row }
}
@media (prefers-reduced-motion:no-preference) {
  .sf-crew-dive { transform-origin:center; transition:transform .28s }
  :is(.sf-crew-choice,.sf-avatar-edit,.sf-avatar-suits label):hover .sf-crew-dive { transform:translateY(-4px) rotate(5deg) }
  .sf-crew-profile .sf-crew-gaze { transform-origin:48px 54px; animation:sf-crew-blink 7s ease infinite }
  .sf-crew-profile .sf-crew-diver, .sf-crew-pane { animation:sf-crew-enter .24s ease-out }
  .sf-crew-blank[aria-busy=true] svg { animation:sf-crew-turn 1.2s linear infinite }
}
@keyframes sf-crew-blink { 0%, 91%, 95%, 100% { transform:scaleY(1) } 93% { transform:scaleY(.08) } }
@keyframes sf-crew-enter { from { opacity:.4; translate:0 4px } to { opacity:1; translate:0 0 } }
@keyframes sf-crew-turn { to { transform:rotate(360deg) } }
`;
