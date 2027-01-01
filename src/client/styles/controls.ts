import { aux } from "./support.ts";
export const controls = `
${aux}
/* Shared small type from support.ts is lifted to the 15px floor for every shell surface. */
.sf-confirm-wrap,.sf-session-chip,.sf-lane-title,.sf-kpi-label,.sf-chip { font-size:15px; }
/* Unified primary-button pairing + keyboard focus ring. Every value derives from the
   root --sf-* tokens emitted by tokensToCssVars; usage sites only keep a safe fallback. */
/* Zero-specificity reset: bare controls inherit type/colour, while component classes
   (.sf-ui-btn-primary, .sf-btn-primary, .sf-ui-input, ...) always win regardless of
   the order in which the shell re-injects SCOPED_PANEL_CSS. */
:where(.sf-root) :where(button, input, textarea, select) {
  font: inherit; color: inherit; margin: 0; accent-color: var(--sf-zone-accent);
}
.sf-root :where(button) { cursor: pointer; }
.sf-root :where(button:disabled, input:disabled, textarea:disabled) { cursor: not-allowed; opacity: .45; }
.sf-root :where(button, a, [tabindex], summary):focus-visible {
  outline: 2px solid var(--sf-focus-ring, var(--sf-zone-accent)); outline-offset: 2px;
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
  padding:16px 24px; border-bottom:1px solid var(--sf-hairline);
}
.sf-tech-code,.sf-coord,.sf-mono,.sf-index,.sf-root kbd { font-family:var(--sf-font-mono); }
.sf-num,.sf-mono { font-variant-numeric:tabular-nums; }
.sf-tech-code { color:var(--sf-ink-3); font-size:15px; letter-spacing:.05em; }
.sf-coord { display:inline-flex; align-items:center; gap:4px; font-size:15px; line-height:1.55; padding:1px 6px; border-radius:4px; background:var(--sf-surface-well); color:var(--sf-ink-2); }
.sf-coord[data-tone=accent] { color:var(--sf-zone-accent); background:var(--sf-zone-soft); }
.sf-well,.sf-code-tree,.sf-pre { border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface-subtle); border:1px solid var(--sf-hairline); }
.sf-code-tree,.sf-pre { padding:12px; white-space:pre-wrap; font:15px/1.65 var(--sf-font-mono); background:var(--sf-code-well); overflow:auto; }
.sf-diff-line { font:15px/1.6 var(--sf-font-mono); padding:2px 7px; white-space:pre-wrap; }
.sf-led { width:7px; height:7px; border-radius:50%; background:var(--sf-ink-3); flex:none; display:inline-block; }
.sf-led[data-tone=live],.sf-led[data-tone=ok] { background:var(--sf-ok); box-shadow:0 0 0 3px var(--sf-ok-soft); }
.sf-led[data-tone=danger] { background:var(--sf-danger); }
.sf-led[data-tone=warn] { background:var(--sf-warn); }
.sf-track-4 { display:flex; width:100%; height:6px; gap:2px; overflow:hidden; border-radius:3px; background:var(--sf-surface-well); }
.sf-track-seg { flex-basis:0; background:var(--sf-border); }
.sf-track-seg[data-state=done] { background:var(--sf-ok); }
.sf-track-seg[data-state=active] { background:var(--sf-accent); }
.sf-track-seg[data-state=blocked] { background:var(--sf-warn); }
/* One button system: secondary base (paper + inset hairline), primary (host-paired fill), ghost, danger. */
.sf-btn {
  box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:6px;
  min-height:36px; padding:6px 14px; appearance:none; border:none; border-radius:var(--sf-r-ctrl, 8px);
  background:var(--sf-surface, transparent); color:var(--sf-ink, var(--dsw-alias-label-primary));
  box-shadow:inset 0 0 0 1px var(--sf-border, var(--dsw-alias-border-l3, #d3dddc));
  font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size:15px; line-height:22px; font-weight:500; white-space:nowrap; cursor:pointer;
  transition:color .15s, background-color .15s, border-color .15s, box-shadow .15s;
}
.sf-btn:hover:not(:disabled) {
  background:var(--sf-surface-hover, var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06)));
  color:var(--sf-ink, var(--dsw-alias-label-primary));
}
.sf-btn:disabled { opacity:.45; cursor:not-allowed; }
.sf-btn-primary {
  background:var(--sf-btn-primary-bg, var(--sf-accent));
  color:var(--sf-btn-primary-fg, #ffffff);
  box-shadow:none; font-weight:500;
}
.sf-btn-primary:hover:not(:disabled) {
  background:var(--sf-btn-primary-hover-bg, var(--sf-accent-2));
  color:var(--sf-btn-primary-fg, #ffffff);
  box-shadow:none;
}
.sf-btn-ink { background:var(--sf-ink); color:var(--sf-ink-inv); box-shadow:none; }
.sf-btn-ink:hover:not(:disabled) { background:var(--sf-ink); color:var(--sf-ink-inv); box-shadow:none; }
.sf-btn-outline { background:transparent; box-shadow:inset 0 0 0 1px var(--sf-border, var(--dsw-alias-border-l3)); }
.sf-btn-soft { color:var(--sf-zone-accent); background:var(--sf-zone-soft); box-shadow:none; }
.sf-btn-ghost { color:var(--sf-ink-2, var(--dsw-alias-label-secondary)); border-color:transparent; background:transparent; box-shadow:none; }
.sf-btn-ghost:hover:not(:disabled) {
  color:var(--sf-ink, var(--dsw-alias-label-primary));
  background:var(--sf-surface-hover, var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06)));
}
.sf-btn-danger {
  color:var(--sf-danger, var(--dsw-alias-state-error-primary));
  background:var(--sf-danger-soft, transparent);
  box-shadow:inset 0 0 0 1px var(--sf-danger-border, transparent);
}
.sf-btn-danger:hover:not(:disabled) {
  color:var(--sf-ink-inv, #ffffff); background:var(--sf-danger); border-color:transparent; box-shadow:none;
}
.sf-btn-sm { min-height:32px; padding:4px 10px; font-size:15px; line-height:22px; }
.sf-btn.sf-modal-close {
  width:30px; height:30px; min-width:30px; min-height:30px; padding:0; border:0;
  border-radius:var(--sf-r-ctrl, 8px); background:transparent; box-shadow:none;
}
.sf-btn.sf-modal-close:hover:not(:disabled) {
  background:var(--sf-surface-hover, var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06)));
  color:var(--sf-ink);
}
.sf-busy-label { display:inline-grid; text-align:center; }
.sf-busy-label > span,.sf-busy-label::before { grid-area:1/1; }
.sf-busy-label::before { content:attr(data-reserve); visibility:hidden; pointer-events:none; }
.sf-input,.sf-textarea,.sf-select-trigger {
  appearance:none; border:1px solid var(--sf-border-strong); border-radius:var(--sf-r-ctrl, 8px);
  color:var(--sf-ink); background:var(--sf-surface); font:inherit; font-size:15px; line-height:22px;
  padding:7px 11px; min-height:36px; transition:color .15s, background-color .15s, border-color .15s, box-shadow .15s;
}
.sf-select-trigger { display:inline-flex; align-items:center; justify-content:space-between; gap:9px; cursor:pointer; padding:5px 9px; font-size:15px; }
.sf-input,.sf-textarea { display:block; min-width:0; }
.sf-input::placeholder,.sf-textarea::placeholder { color:var(--sf-ink-3); opacity:1; }
.sf-textarea { width:100%; resize:none; line-height:1.65; field-sizing:content; max-height:min(42vh,360px); overflow-y:auto; }
.sf-select-menu {
  z-index:1200; overflow:auto; padding:5px; background:var(--sf-surface); color:var(--sf-ink);
  border:1px solid var(--sf-border); border-radius:var(--sf-r-ctrl, 8px); box-shadow:var(--sf-shadow-md);
  font:15px/1.5 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); animation:sf-fade .13s ease-out;
}
.sf-select-option,.sf-list-item,.sf-tab,.sf-subtab {
  border:0; color:var(--sf-ink-2); padding:8px 10px; background:transparent; border-radius:5px;
  text-align:left; transition:color .15s, background-color .15s;
}
.sf-select-option,.sf-list-item { display:flex; align-items:center; justify-content:space-between; gap:9px; width:100%; }
.sf-select-option[data-active=true],.sf-list-item:hover,.sf-subtab:hover { background:var(--sf-surface-hover); }
.sf-select-option[data-selected=true],.sf-list-item[data-active=true] { color:var(--sf-zone-accent); background:var(--sf-zone-soft); }
.sf-list-item { flex-direction:column; align-items:stretch; }
.sf-modal-backdrop {
  position:absolute; inset:0; z-index:900; display:flex; align-items:center; justify-content:center;
  box-sizing:border-box;
  padding:var(--sf-dialog-safe-top, 48px) var(--sf-dialog-safe-right, 16px) var(--sf-dialog-safe-bottom, 24px) var(--sf-dialog-safe-left, 16px);
  background:transparent; backdrop-filter:none; pointer-events:none; animation:sf-fade .16s ease-out;
}
.sf-modal-panel {
  pointer-events:auto;
  width:620px; max-width:calc(100vw - 32px); max-height:min(860px, 88vh); max-height:min(860px, 88vh, 100%); min-width:0; min-height:0;
  display:flex; flex-direction:column; overflow:hidden; box-sizing:border-box;
  border:1px solid var(--sf-border); border-radius:var(--sf-r-panel, 12px); background:var(--sf-surface);
  box-shadow:var(--sf-shadow-md); font-size:15px;
  font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  animation:sf-deploy .24s var(--sf-ease);
}
.sf-modal-head { padding:16px 24px; flex:none; }
.sf-modal-body {
  display:flex; flex-direction:column; gap:16px; flex:1 1 auto; min-height:0;
  overflow:auto; overscroll-behavior:contain; padding:16px 24px;
}
.sf-modal-body > * { flex-shrink:0; }
.sf-modal-foot {
  flex:none; flex-wrap:wrap; align-items:center; gap:8px; justify-content:flex-end;
  border-top:1px solid var(--sf-border); border-bottom:0; padding:12px 24px; color:var(--sf-ink-2);
}
.sf-modal-foot kbd,.sf-dialog-foot kbd,.sf-dialog-body kbd,.sf-modal-body kbd,.sf-btn kbd {
  font-family:var(--sf-font-mono); font-size:15px;
}
.sf-pane-scroll { min-width:0; overflow:auto; }
.sf-grid-4,.sf-grid-3,.sf-grid-2,.sf-brain-grid,.sf-split { display:grid; gap:12px; grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--sf-col,300px)),1fr)); }
.sf-grid-4 { --sf-col:150px; }
.sf-grid-3 { --sf-col:226px; }
.sf-split { grid-template-columns:245px minmax(0,1fr); }
.sf-brain-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
.sf-tabs,.sf-subtabs { display:flex; align-items:center; gap:18px; border-bottom:1px solid var(--sf-border); flex-wrap:wrap; row-gap:2px; }
.sf-tab,.sf-subtab { display:inline-flex; align-items:center; justify-content:center; gap:7px; white-space:nowrap; font-weight:550; }
.sf-tab { font-weight:600; font-size:15px; height:40px; padding:0 3px; border-radius:0; position:relative; }
.sf-tab::after { content:""; position:absolute; bottom:-1px; left:0; right:0; height:3px; background:currentColor; transform:scaleX(0); transition:transform .2s var(--sf-ease); }
.sf-tab:hover,.sf-tab:is([aria-selected=true],[aria-pressed=true]) { color:var(--sf-zone-accent); }
.sf-tab:is([aria-selected=true],[aria-pressed=true])::after { transform:scaleX(1); }
.sf-subtabs { gap:4px; padding:4px; background:var(--sf-surface-well); border-radius:8px; border:none; }
.sf-subtab { padding:5px 10px; }
.sf-subtab[data-active=true] { background:var(--sf-surface); color:var(--sf-zone-accent); box-shadow:var(--sf-shadow-sm); }
/* Inputs draw exactly one focus layer: border + 2px halo, no outer outline. */
/* Specificity budget: outer :where(...) = (0,0,0); inner :where(...) zeroes all input:not([type=...]) chains;
   only :is(:focus, :focus-visible) contributes (0,1,0). Component .xxx.is-error (0,2,0) always wins over focus ring. */
:where(.sf-root, .n1-shell, .sf-dialog-portal-root, .sf-dialog-panel, .sf-modal-panel) :where(.sf-input, .sf-textarea, .sf-select-trigger, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file]):not([type=button]):not([type=submit]):not([type=reset]), textarea, select):is(:focus, :focus-visible),
.sf-select-trigger[aria-expanded=true] {
  outline:none; outline-offset:0;
  border-color:var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-zone-accent)));
  box-shadow:0 0 0 2px var(--sf-focus-halo, var(--sf-accent-soft));
}
@container sf (max-width:780px) {
  .sf-split,.sf-brain-grid { grid-template-columns:minmax(0,1fr); }
  .sf-tabs { gap:10px; row-gap:0; }
  .sf-modal-body,.sf-modal-head { padding:12px; }
}
/* Typography role consumption for shared primitives. The literal base declarations
   above stay as the 15/16/18/20 fallbacks; these higher-specificity rules let the
   local preference tiers scale shell buttons, inputs and field text in place. */
.sf-root .sf-btn, .sf-root .sf-btn-sm, .sf-root .sf-ui-btn,
.sf-dialog-panel .sf-btn, .sf-dialog-portal-root .sf-ui-btn { font-size:var(--sf-font-body,15px); }
.sf-root .sf-btn, .sf-dialog-panel .sf-btn { line-height:var(--sf-leading-body,22px); }
.sf-root .sf-ui-input, .sf-root .sf-ui-textarea, .sf-root .sf-select-trigger,
.sf-dialog-portal-root .sf-ui-input, .sf-dialog-portal-root .sf-ui-textarea { font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); }
.sf-root .sf-ui-field-label, .sf-root .sf-ui-field-required, .sf-root .sf-ui-field-hint, .sf-root .sf-ui-field-error,
.sf-root .sf-ui-switch-label, .sf-root .sf-ui-switch-description, .sf-root .sf-ui-switch-reason,
.sf-root .sf-ui-tab, .sf-root .sf-ui-tab-count,
.sf-dialog-portal-root .sf-ui-field-label, .sf-dialog-portal-root .sf-ui-field-required, .sf-dialog-portal-root .sf-ui-field-hint, .sf-dialog-portal-root .sf-ui-field-error { font-size:var(--sf-font-meta,15px); line-height:var(--sf-leading-meta,22px); }
.sf-root .sf-ui-tabs .sf-ui-tab { font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); }
`;
