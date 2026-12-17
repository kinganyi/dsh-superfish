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
.sf-log > .sf-tabs { padding:6px 16px 0; gap:8px 12px; }
.sf-log > .sf-tabs > .sf-tab { flex:0 0 auto; white-space:nowrap; }
.sf-log > .sf-tabs > .sf-stream-actions { min-width:0; }
.sf-log .sf-tab[data-current=true] { color:var(--sf-zone-accent); }
.sf-log .sf-tab[data-current=true]::after { transform:scaleX(1); }
.sf-log .sf-tab small { min-width:2ch; text-align:left; font-size:12px; }
.sf-logempty { display:flex; align-items:center; gap:8px; flex-wrap:wrap; justify-content:center; padding:32px 16px; color:var(--sf-ink-3); }
@container sf (max-width:895px) {
  .sf-proj-body { grid-template-columns:minmax(0,1fr); }
  .sf-proj-right { position:static; }
}
@container sf (max-width:560px) {
  .sf-log .sf-tab { font-size:12px; gap:4px; }
  .sf-log .sf-tab svg { display:none; }
  .sf-goal { padding:12px; gap:10px; }
  .sf-project .sf-title { max-width:98%; }
  .sf-project .sf-summary { max-width:100%; gap:4px; font-size:11px; }
  .sf-project .sf-actions { gap:4px; }
  .sf-log > .sf-tabs { padding:5px 8px 0; }
}

/* Steering focus layer: the existing .sf-proj-body is lifted in place to fill ONLY the
   SuperFish content area (.sf-main). Its coordinates come from live DOM bounds set by
   ProjectsPage; the DSH sidebar, SuperFish mast and status bar remain outside it.
   Deliberately no transform/filter here so fixed SfSelect menus and SfGlassModal
   positioning keep using their normal containing block. */
.sf-proj-body[data-chat-focus="true"] {
  position:fixed; inset:auto; margin:0;
  top:var(--sf-focus-top, 0px); left:var(--sf-focus-left, 0px);
  width:var(--sf-focus-width, 100%); height:var(--sf-focus-height, 100%);
  display:block; overflow:hidden; z-index:900; min-width:0; min-height:0;
  background:var(--sf-surface); border:0; border-radius:0; box-shadow:none;
}
.sf-proj-body[data-chat-focus="true"] .sf-proj-left { display:none; }
.sf-proj-body[data-chat-focus="true"] .sf-proj-right {
  position:static; height:100%; min-width:0; min-height:0;
}
/* Page-level Feedback portals live directly under .sf-root (below the 900
   layer). Lift them over the focused panel, but leave the dialog's own
   FeedbackLayer on top while a modal is open. */
.sf-root:has(.sf-proj-body[data-chat-focus="true"]):not(:has(.sf-proj-body[data-chat-focus="true"] .sf-modal-backdrop)) > .sf-feedback-stack {
  z-index:901;
}
`;
