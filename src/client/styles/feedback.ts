export const feedback = `
/* Always relative to the plugin or to the active dialog, never the DSH window. */
.sf-feedback-stack {
  position:absolute; z-index:850; right:0; top:58px; max-height:48%;
  width:min(486px,100%); display:flex; flex-direction:column; gap:8px;
  padding:16px var(--sf-pad,16px) 24px 16px; pointer-events:none; overflow:auto;
  overscroll-behavior:contain; scroll-padding:16px;
}
.sf-feedback-stack:empty { display:none; }
/* Dialog-local layer: rendered inside .sf-dialog-panel so feedback stays in the dialog DOM. */
.sf-dialog-panel > .sf-feedback-stack {
  top:64px; max-height:min(48%, calc(100% - 140px)); z-index:900;
  width:min(460px,100%); padding:12px 16px 20px;
}
.sf-modal-backdrop > .sf-feedback-stack {
  top:0; left:50%; right:auto; transform:translateX(-50%); padding-inline:12px;
}
.sf-feedback {
  --signal:var(--sf-ok); position:relative; flex:none; pointer-events:auto;
  align-self:flex-end; width:fit-content; max-width:100%;
  display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:12px; align-items:start;
  color:var(--sf-ink); background:var(--sf-surface); padding:12px 12px 12px 16px;
  border-radius:var(--sf-r-panel,10px); border:1px solid var(--sf-border);
  box-shadow:inset 3px 0 var(--signal), var(--sf-shadow-md);
  font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));
  font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); overflow-wrap:anywhere;
}
.sf-modal-backdrop > .sf-feedback-stack > .sf-feedback { align-self:center; }
.sf-feedback-body { min-width:0; text-wrap:pretty; font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); }
.sf-feedback-body div { font-size:var(--sf-font-body,15px); line-height:inherit; }
.sf-feedback[data-tone=warn] { --signal:var(--sf-warn); }
.sf-feedback[data-tone=danger] { --signal:var(--sf-danger); }
.sf-feedback > svg,.sf-feedback strong { color:var(--signal); }
.sf-feedback strong { display:block; margin-bottom:2px; }
.sf-feedback-close {
  display:grid; place-content:center; width:28px; height:28px; margin:-3px -3px -3px 0;
  color:var(--sf-ink-2); border-radius:var(--sf-r-micro,4px); background:none; border:0;
}
.sf-feedback-close:hover { color:var(--sf-ink); background:var(--sf-surface-well); }
.sf-feedback-actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:8px; }
@media (prefers-reduced-motion:no-preference) {
  .sf-feedback { animation:sf-feedback-in .21s var(--sf-ease); }
}
@media (prefers-reduced-motion:reduce) {
  .sf-feedback { animation:none; }
}
@keyframes sf-feedback-in { from { transform:translateY(-7px); opacity:0; } }
`;
