export const steeringStyles = `
/* Keep fixed SfSelect menus in viewport coordinates. A modal instead uses
   the plugin root as its containing block, even when the chat is sticky. */
.sf-proj-right:has(> .sf-chat ~ .sf-modal-backdrop) { position:static; }
.sf-chat {
  display:flex; flex-direction:column; background:var(--sf-surface-subtle);
  height:clamp(460px,calc(var(--sf-height,100dvh) - 308px + var(--sf-reclaimed,0px)),760px);
}
.sf-chat-head,.sf-chat-filter,.sf-chat-tools,.sf-chat-context,.sf-chat-tray {
  display:flex; align-items:center; gap:8px; flex:none;
}
.sf-chat-head {
  padding:11px 13px; background:var(--sf-surface); border-bottom:1px solid var(--sf-border);
  border-radius:var(--sf-r-panel) var(--sf-r-panel) 0 0;
}
.sf-chat-emblem {
  flex:none; display:grid; place-items:center; color:var(--sf-zone-accent); background:var(--sf-zone-soft);
  width:36px; height:36px; border-radius:10px;
}
.sf-chat-title { min-width:0; flex:1; }
.sf-chat-title .sf-select-trigger {
  border:0; gap:6px; padding:0; font-weight:700; font-size:15px; background:none;
}
.sf-chat-title .sf-select-trigger svg,.sf-chat-tools .sf-select-trigger svg { flex:none; }
.sf-chat-title small {
  display:block; color:var(--sf-ink-3); font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
.sf-chat-title .sf-led { width:6px; height:6px; margin:0 6px 2px 2px; }
.sf-chat-head > .sf-btn { flex:none; padding:5px 6px; gap:4px; }
.sf-chat-head > .sf-btn[aria-expanded=true] { background:var(--sf-zone-soft); color:var(--sf-zone-accent); }
.sf-chat-filter { padding:7px 14px; color:var(--sf-ink-2); font-size:12px; border-bottom:1px solid var(--sf-hairline); }
.sf-chat-filter .sf-select-wrap { flex:1; }
.sf-chat-filter .sf-select-trigger { font-size:12px; }
.sf-chat-filter .sf-select-trigger svg { flex:none; }
.sf-chat-feed { flex:1; min-height:0; position:relative; }
.sf-chat-log { height:100%; overscroll-behavior:contain; }
.sf-chat-log > div { padding:0 15px 12px; }
.sf-chat-latest {
  position:absolute; bottom:9px; left:50%; transform:translateX(-50%); box-shadow:var(--sf-shadow-md);
  color:var(--sf-zone-accent); border-radius:18px; padding-inline:13px;
}
.sf-chat-empty {
  padding-top:54px; display:flex; align-items:center; flex-direction:column; gap:10px; color:var(--sf-ink-3);
}
.sf-chat-date {
  display:flex; align-items:center; justify-content:center; gap:10px; color:var(--sf-ink-3);
  font-size:11px; letter-spacing:.04em; margin:15px auto 12px;
}
.sf-chat-date::before,.sf-chat-date::after { content:""; height:1px; width:34px; background:var(--sf-border); }
.sf-chat-message { display:flex; gap:8px; margin-top:12px; }
.sf-chat-avatar { width:32px; height:32px; flex:none; display:grid; place-items:center; }
.sf-chat-stack { min-width:0; max-width:86%; display:flex; flex-direction:column; align-items:flex-start; gap:4px; }
.sf-chat-message[data-mine=true] { justify-content:flex-end; }
.sf-chat-message[data-mine=true] .sf-chat-stack { align-items:flex-end; }
.sf-chat-message[data-mine=true] :is(.sf-chat-meta,.sf-chat-options) { justify-content:flex-end; }
.sf-chat-meta,.sf-chat-options,.sf-chat-receipts > div,.sf-chat-mentions {
  display:flex; flex-wrap:wrap; align-items:center; gap:4px 8px; color:var(--sf-ink-3); font-size:12px;
}
.sf-chat-meta strong { color:var(--sf-ink); font-size:13px; }
.sf-chat-meta time { font-size:11px; }
.sf-chat-bubble {
  max-width:100%; padding:9px 13px; background:var(--sf-surface); border:1px solid var(--sf-border);
  border-radius:3px 13px 13px; font-size:14px; line-height:1.65; color:var(--sf-ink);
}
.sf-chat-message[data-mine=true] .sf-chat-bubble {
  border-radius:13px 3px 13px 13px; border-color:transparent; background:rgba(var(--sf-zone-rgb),.125);
}
.sf-chat-bubble[data-kind=decision] { box-shadow:inset 3px 0 var(--sf-zone-accent); }
.sf-chat-mentions { font-weight:600; color:var(--sf-zone-accent); margin-bottom:3px; }
.sf-chat-body { white-space:pre-wrap; overflow-wrap:anywhere; user-select:text; }
.sf-chat-link,.sf-chat-status { display:inline-flex; align-items:center; justify-content:center; gap:3px; }
.sf-chat-link { color:var(--sf-zone-accent); background:none; border:0; font-size:12px; padding:2px; border-radius:4px; }
.sf-chat-link:is(:hover,[aria-pressed=true],[aria-expanded=true]) { background:var(--sf-zone-soft); }
.sf-chat-status { color:var(--sf-ink-3); }
.sf-chat-status[data-tone=accent] { color:var(--sf-zone-accent); }
.sf-chat-status[data-tone=warn] { color:var(--sf-warn); }
.sf-chat-status[data-tone=ok] { color:var(--sf-ok); }
.sf-chat-status[data-tone=danger] { color:var(--sf-danger); }
.sf-chat-receipts { width:100%; font-size:12px; color:var(--sf-ink-2); padding:9px; border-radius:8px; background:var(--sf-surface-well); }
.sf-chat-receipts > div + div { border-top:1px solid var(--sf-border); margin-top:6px; padding-top:6px; }
.sf-chat-receipts strong { color:var(--sf-ink); }
.sf-chat-receipts p { width:100%; }
.sf-chat-images { display:grid; gap:4px; max-width:100%; }
.sf-chat-images[data-multiple=true] { grid-template-columns:repeat(2,minmax(0,1fr)); }
.sf-chat-images button,.sf-chat-thumbnail {
  background:var(--sf-surface-well); padding:0; border:0; border-radius:6px; cursor:zoom-in; overflow:hidden;
}
.sf-chat-body + .sf-chat-images { margin-top:7px; }
.sf-chat-images img { display:block; max-width:100%; max-height:168px; width:auto; margin:auto; }
.sf-chat-images[data-multiple=true] img { width:100%; aspect-ratio:1.2; object-fit:cover; }
.sf-chat-preview { display:block; margin:auto; max-width:100%; max-height:70vh; object-fit:contain; border-radius:8px; }

.sf-chat-compose {
  position:relative; flex:none; margin:0 10px 10px; background:var(--sf-surface); border:1px solid var(--sf-border-strong);
  border-radius:12px; padding:10px 8px 8px; box-shadow:var(--sf-shadow-sm);
  transition:border-color .15s,box-shadow .15s;
}
.sf-chat-compose:focus-within,.sf-chat-compose[data-dragging=true] {
  border-color:var(--sf-zone-accent); box-shadow:0 0 0 3px var(--sf-zone-soft);
}
.sf-chat-compose[data-dragging=true]::after {
  position:absolute; inset:0; content:"松开以添加图片"; display:grid; place-items:center;
  border:1px dashed var(--sf-zone-accent); border-radius:inherit; background:var(--sf-surface);
  color:var(--sf-zone-accent); font-weight:600; pointer-events:none;
}
.sf-chat-compose .sf-textarea,.sf-chat-compose .sf-textarea:focus {
  padding:0 5px; background:none; font-size:14px; line-height:22px; min-height:44px; max-height:110px;
  resize:none; border:0; border-radius:0; outline:none; box-shadow:none; overscroll-behavior:contain;
}
.sf-chat-context {
  padding:4px 6px; background:var(--sf-zone-soft); border-radius:5px; margin:0 0 7px;
  font-size:12px; color:var(--sf-zone-accent);
}
.sf-chat-context[data-error] { color:var(--sf-danger); background:var(--sf-danger-soft); }
.sf-chat-context span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; }
.sf-chat-context[data-error] span { overflow:auto; max-height:54px; white-space:normal; }
.sf-chat-context .sf-chat-link { color:inherit; }
.sf-chat-tools { margin-top:8px; gap:4px; }
.sf-chat-tools .sf-select-trigger {
  padding:5px 7px; border:0; background:var(--sf-surface-well); color:var(--sf-ink-2); gap:5px; font-size:12px;
}
.sf-chat-tools .sf-select-wrap:first-of-type { flex:none; }
.sf-chat-tools .sf-select-wrap:nth-of-type(2) .sf-select-trigger { color:var(--sf-zone-accent); background:var(--sf-zone-soft); }
.sf-chat-attach { width:30px; height:30px; flex:none; padding:4px; }
.sf-chat-send { margin-left:auto; flex:none; padding:5px 10px; font-size:13px; }
.sf-chat-send:disabled { opacity:1; color:var(--sf-ink-3); background:var(--sf-surface-well); }
.sf-chat-tray { gap:10px; padding:4px 4px 9px; font-size:12px; color:var(--sf-ink-3); }
.sf-chat-tray > div { position:relative; min-width:0; }
.sf-chat-thumbnail { display:block; width:46px; aspect-ratio:1; font-size:11px; }
.sf-chat-thumbnail img { display:block; width:100%; height:100%; object-fit:cover; }
.sf-chat-tray button + button {
  position:absolute; right:-6px; top:-6px; width:19px; height:19px; display:grid; place-items:center; padding:0;
  color:var(--sf-ink); border:1px solid var(--sf-border); border-radius:50%; background:var(--sf-surface);
}
.sf-chat-tray button + button:hover { color:var(--sf-danger); }
.sf-chat-tray small { flex:none; font-size:11px; }
.sf-chat-mentions-menu { position:absolute; left:0; right:0; bottom:calc(100% + 5px); max-height:146px; }
.sf-chat-mentions-menu small { color:var(--sf-ink-3); }
.sf-chat-room-field { display:grid; gap:6px; }
@container sf (max-width:895px) {
  .sf-chat-log { overscroll-behavior-y:auto; }
}
@container sf (max-width:410px) {
  .sf-chat-send span,.sf-chat-head > button span { display:none; }
  .sf-chat-log > div { padding-inline:10px; }
  .sf-chat-head { gap:5px; padding:10px; }
  .sf-chat-title small { font-size:11px; }
  .sf-chat-compose { margin:0 6px 6px; padding-inline:5px; }
}
@container sf (max-width:335px) {
  .sf-chat-emblem { display:none; }
  .sf-chat-tools .sf-select-trigger { gap:2px; padding-inline:3px; }
}
`;
