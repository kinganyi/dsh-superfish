export const feedback = `
/* Always relative to the plugin or to the active dialog, never the DSH window. */
.sf-feedback-stack {
  position:absolute; z-index:850; right:0; top:58px; max-height:48%;
  width:min(486px,100%); display:flex; flex-direction:column; gap:8px;
  padding:18px var(--sf-pad) 26px 18px; pointer-events:none; overflow:auto;
  overscroll-behavior:contain; scroll-padding:16px;
}
.sf-feedback-stack:empty { display:none; }
.sf-modal-backdrop > .sf-feedback-stack {
  top:0; left:50%; right:auto; transform:translateX(-50%); padding-inline:14px;
}
.sf-feedback {
  --signal:var(--sf-ok); position:relative; flex:none; pointer-events:auto;
  align-self:flex-end; width:fit-content; max-width:100%;
  display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:10px; align-items:start;
  color:var(--sf-ink); background:var(--sf-surface); padding:13px 11px 13px 15px;
  border-radius:10px; border:1px solid var(--sf-border);
  box-shadow:inset 3px 0 var(--signal), 0 5px 18px rgb(5 17 29 / .19);
  font-size:15px; line-height:1.65; overflow-wrap:anywhere;
}
.sf-modal-backdrop > .sf-feedback-stack > .sf-feedback { align-self:center; }
.sf-feedback-body { min-width:0; text-wrap:pretty; font-size:15px; }
.sf-feedback-body div { font-size:15px; }
.sf-feedback[data-tone=warn] { --signal:var(--sf-warn); }
.sf-feedback[data-tone=danger] { --signal:var(--sf-danger); }
.sf-feedback > svg,.sf-feedback strong { color:var(--signal); }
.sf-feedback strong { display:block; margin-bottom:2px; }
.sf-feedback-close {
  display:grid; place-content:center; width:28px; height:28px; margin:-3px -3px -3px 0;
  color:var(--sf-ink-2); border-radius:5px; background:none; border:0;
}
.sf-feedback-close:hover { color:var(--sf-ink); background:var(--sf-surface-well); }
.sf-feedback-actions { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
@media (prefers-reduced-motion:no-preference) {
  .sf-feedback { animation:sf-feedback-in .21s var(--sf-ease); }
}
@keyframes sf-feedback-in { from { transform:translateY(-7px); opacity:0; } }
`;
