import { aux } from "./support.ts";
export const controls = `
${aux}
.sf-root :where(button, input, textarea, select) {
  font: inherit; color: inherit; margin: 0; accent-color: var(--sf-zone-accent);
}
.sf-root :where(button) { cursor: pointer; }
.sf-root :where(button:disabled, input:disabled, textarea:disabled) { cursor: not-allowed; opacity: .52; }
.sf-root :where(button, a, [tabindex], summary):focus-visible {
  outline: 2px solid var(--sf-zone-accent); outline-offset: 2px;
}
.sf-root :where(input, textarea, button, .sf-select-wrap) { max-width: 100%; min-width: 0; }
.sf-root :where(button) { touch-action: manipulation; }
.sf-root :where(button:active:not(:disabled)) { opacity: .82; }
.sf-root :where(strong, b) { font-weight: 650; }
.sf-root :where(h1,h2,h3,h4,p,pre) { margin: 0; }
.sf-root :where(summary) { cursor:pointer; }
.sf-glass,.sf-card {
  background:var(--sf-surface); border-radius:var(--sf-r-panel);
  border:1px solid var(--sf-border); box-shadow:var(--sf-shadow-sm); min-width:0;
}
.sf-card { padding:16px; }
.sf-tech-head,.sf-modal-head,.sf-modal-foot {
  display:flex; align-items:center; gap:10px; justify-content:space-between; flex-wrap:wrap;
  padding:13px 16px; border-bottom:1px solid var(--sf-hairline);
}
.sf-tech-code,.sf-coord,.sf-mono,.sf-index,.sf-root kbd { font-family:var(--sf-font-mono); }
.sf-num,.sf-mono { font-variant-numeric:tabular-nums; }
.sf-tech-code { color:var(--sf-ink-3); font-size:11px; letter-spacing:.05em; }
.sf-coord { display:inline-flex; align-items:center; gap:4px; font-size:12px; line-height:1.55; padding:1px 6px; border-radius:4px; background:var(--sf-surface-well); color:var(--sf-ink-2); }
.sf-coord[data-tone=accent] { color:var(--sf-zone-accent); background:var(--sf-zone-soft); }
.sf-well,.sf-code-tree,.sf-pre { border-radius:7px; background:var(--sf-surface-subtle); border:1px solid var(--sf-hairline); }
.sf-code-tree,.sf-pre { padding:12px; white-space:pre-wrap; font:12px/1.65 var(--sf-font-mono); background:var(--sf-code-well); overflow:auto; }
.sf-diff-line { font:12px/1.6 var(--sf-font-mono); padding:2px 7px; white-space:pre-wrap; }
.sf-led { width:7px; height:7px; border-radius:50%; background:var(--sf-ink-3); flex:none; display:inline-block; }
.sf-led[data-tone=live],.sf-led[data-tone=ok] { background:#0db388; box-shadow:0 0 0 3px #12bb8c18; }
.sf-led[data-tone=danger] { background:var(--sf-danger); }
.sf-led[data-tone=warn] { background:var(--sf-warn); }
.sf-track-4 { display:flex; width:100%; height:6px; gap:2px; overflow:hidden; border-radius:3px; background:var(--sf-surface-well); }
.sf-track-seg { flex-basis:0; background:var(--sf-border); }
.sf-track-seg[data-state=done] { background:#10b294; }
.sf-track-seg[data-state=active] { background:#2b97db; }
.sf-track-seg[data-state=blocked] { background:#f49634; }
.sf-btn,.sf-input,.sf-select-trigger,.sf-textarea {
  appearance:none; border:1px solid var(--sf-border-strong); border-radius:var(--sf-r-ctrl);
  color:var(--sf-ink); background:var(--sf-surface); font:inherit; line-height:1.5;
  padding:6px 11px; transition:color .15s,background .15s,border-color .15s,box-shadow .15s;
}
.sf-btn,.sf-select-trigger { display:inline-flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; font-weight:550; }
.sf-btn { white-space:nowrap; }
.sf-busy-label { display:inline-grid; text-align:center; }
.sf-busy-label > span,.sf-busy-label::before { grid-area:1/1; }
.sf-busy-label::before { content:attr(data-reserve); visibility:hidden; pointer-events:none; }
.sf-btn-sm { min-height:29px; padding:4px 9px; font-size:12px; }
.sf-btn-soft { color:var(--sf-zone-accent); background:var(--sf-zone-soft); border-color:transparent; }
.sf-btn-ghost { color:var(--sf-ink-2); border-color:transparent; background:transparent; }
.sf-btn:hover:not(:disabled),.sf-select-trigger:hover:not(:disabled) {
  color:var(--sf-zone-accent); border-color:var(--sf-zone-line); background:var(--sf-zone-soft);
}
.sf-btn-primary { background:var(--sf-zone-accent); color:var(--sf-ink-inv); border-color:transparent; }
.sf-btn-ink { background:var(--sf-ink); color:var(--sf-ink-inv); border-color:transparent; }
.sf-btn-danger { color:var(--sf-danger); border-color:var(--sf-danger-border); background:var(--sf-danger-soft); }
.sf-btn-primary:hover:not(:disabled),.sf-btn-ink:hover:not(:disabled) {
  color:var(--sf-ink-inv); border-color:transparent; background:var(--sf-ink);
  box-shadow:0 3px 8px var(--sf-zone-soft);
}
.sf-btn-danger:hover:not(:disabled) { color:var(--sf-ink-inv); background:var(--sf-danger); border-color:transparent; }
.sf-input,.sf-textarea { display:block; min-width:0; }
.sf-input::placeholder,.sf-textarea::placeholder { color:var(--sf-ink-3); }
.sf-textarea { width:100%; resize:none; line-height:1.65; field-sizing:content; max-height:min(42vh,360px); overflow-y:auto; }
.sf-input:focus,.sf-textarea:focus,.sf-select-trigger[aria-expanded=true] {
  border-color:var(--sf-zone-accent); outline:none; box-shadow:0 0 0 3px var(--sf-zone-soft);
}
.sf-select-trigger { padding:5px 9px; gap:9px; justify-content:space-between; font-size:13px; }
.sf-select-menu {
  z-index:1200; overflow:auto; padding:5px; background:var(--sf-surface); color:var(--sf-ink);
  border:1px solid var(--sf-border); border-radius:9px; box-shadow:var(--sf-shadow-md);
  font:13px/1.5 var(--sf-font-sans); animation:sf-fade .13s ease-out;
}
.sf-select-option,.sf-list-item,.sf-tab,.sf-subtab {
  border:0; color:var(--sf-ink-2); padding:8px 10px; background:transparent; border-radius:5px;
  text-align:left; transition:color .15s,background .15s;
}
.sf-select-option,.sf-list-item { display:flex; align-items:center; justify-content:space-between; gap:9px; width:100%; }
.sf-select-option[data-active=true],.sf-list-item:hover,.sf-subtab:hover { background:var(--sf-surface-hover); }
.sf-select-option[data-selected=true],.sf-list-item[data-active=true] { color:var(--sf-zone-accent); background:var(--sf-zone-soft); }
.sf-list-item { flex-direction:column; align-items:stretch; }
.sf-modal-backdrop {
  position:absolute; inset:0; z-index:900; display:flex; align-items:center; justify-content:center;
  padding:12px; background:rgb(5 14 19 / .39); animation:sf-fade .16s ease-out;
}
.sf-modal-panel {
  width:620px; max-width:100%; max-height:96%; min-width:0; display:flex; flex-direction:column;
  border:1px solid var(--sf-border); border-radius:12px; background:var(--sf-surface);
  box-shadow:var(--sf-shadow-md); animation:sf-deploy .24s var(--sf-ease);
}
.sf-modal-head { padding:17px 21px; flex:none; }
.sf-modal-body { display:flex; flex-direction:column; gap:16px; min-height:0; padding:18px 21px; }
.sf-modal-body > * { flex-shrink:0; }
.sf-modal-foot { border-top:1px solid var(--sf-border); border-bottom:0; justify-content:flex-end; }
.sf-pane-scroll { min-width:0; overflow:auto; }
.sf-grid-4,.sf-grid-3,.sf-grid-2,.sf-brain-grid,.sf-split { display:grid; gap:12px; grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--sf-col,300px)),1fr)); }
.sf-grid-4 { --sf-col:150px; }
.sf-grid-3 { --sf-col:226px; }
.sf-split { grid-template-columns:245px minmax(0,1fr); }
.sf-brain-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
.sf-tabs,.sf-subtabs { display:flex; align-items:center; gap:18px; border-bottom:1px solid var(--sf-border); flex-wrap:wrap; row-gap:2px; }
.sf-tab,.sf-subtab { display:inline-flex; align-items:center; justify-content:center; gap:7px; white-space:nowrap; font-weight:550; }
.sf-tab { font-weight:600; font-size:14px; height:40px; padding:0 3px; border-radius:0; position:relative; }
.sf-tab::after { content:""; position:absolute; bottom:-1px; left:0; right:0; height:3px; background:currentColor; transform:scaleX(0); transition:transform .2s var(--sf-ease); }
.sf-tab:hover,.sf-tab:is([aria-selected=true],[aria-pressed=true]) { color:var(--sf-zone-accent); }
.sf-tab:is([aria-selected=true],[aria-pressed=true])::after { transform:scaleX(1); }
.sf-subtabs { gap:4px; padding:4px; background:var(--sf-surface-well); border-radius:8px; border:none; }
.sf-subtab { padding:5px 10px; }
.sf-subtab[data-active=true] { background:var(--sf-surface); color:var(--sf-zone-accent); box-shadow:var(--sf-shadow-sm); }
@container sf (max-width:780px) {
  .sf-split,.sf-brain-grid { grid-template-columns:minmax(0,1fr); }
  .sf-tabs { gap:10px; row-gap:0; }
  .sf-modal-body,.sf-modal-head { padding:12px; }
}
`;
