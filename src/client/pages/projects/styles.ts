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

/* Steering focus layer: the existing .sf-proj-body is lifted in place above
   a scrim; its children are never reparented or remounted. Deliberately no
   transform/filter here so fixed SfSelect menus and SfGlassModal positioning
   keep using their normal containing block. */
.sf-focus-scrim {
  position:fixed; inset:0; z-index:899; display:block; width:100%; height:100%; margin:0; padding:0;
  border:0; border-radius:0; background:rgb(5 14 19 / .6); cursor:pointer;
  -webkit-backdrop-filter:blur(3px); backdrop-filter:blur(3px);
  -webkit-tap-highlight-color:transparent; animation:sf-focus-in .16s ease-out;
}
.sf-focus-scrim:focus { outline:none; }
.sf-root[data-theme=dark] .sf-focus-scrim { background:rgb(0 4 8 / .72); }
@keyframes sf-focus-in { from { opacity:0; } }
@media (prefers-reduced-motion:reduce) { .sf-focus-scrim { animation:none; } }
.sf-proj-body[data-chat-focus="true"] {
  position:fixed; inset:0; margin:auto;
  width:min(1180px, calc(100vw - 48px));
  width:min(1180px, calc(100vw - 48px), calc(100cqi - 48px));
  height:min(900px, calc(100vh - 48px));
  height:min(900px, calc(100dvh - 48px));
  height:min(900px, calc(var(--sf-height, 100dvh) - 48px));
  display:block; overflow:hidden; z-index:900; min-width:0; min-height:0;
  background:var(--sf-surface); border:1px solid var(--sf-border-strong); border-radius:18px;
  box-shadow:0 30px 90px rgb(5 17 29 / .36), 0 4px 18px rgb(5 17 29 / .18);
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
@media (max-width:700px) {
  .sf-proj-body[data-chat-focus="true"] {
    inset:0; margin:0; width:100vw; width:100cqi; width:100%;
    height:100vh; height:100dvh; height:100%;
    max-width:none; max-height:none; border:0; border-radius:0; box-shadow:none;
  }
}
`;
