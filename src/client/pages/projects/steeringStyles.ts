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
.sf-chat-head > .sf-chat-focus-toggle { white-space:nowrap; }
.sf-chat-head > .sf-chat-focus-toggle[aria-pressed=true] {
  background:var(--sf-zone-soft); color:var(--sf-zone-accent);
}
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
.sf-chat-botname { font-size:11px; color:var(--sf-ink-3); }
.sf-chat-hopbar {
  flex:none; display:flex; flex-wrap:nowrap; align-items:center; justify-content:space-between; gap:8px;
  min-width:0; padding:4px 8px 4px 12px; border-bottom:1px solid var(--sf-warn-border);
  background:var(--sf-warn-soft); color:var(--sf-ink); font-size:12px; line-height:1.4;
}
.sf-chat-hopbar-text {
  flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  color:var(--sf-warn); font-weight:600;
}
.sf-chat-hopbar-actions { flex:none; display:flex; align-items:center; gap:2px; }
.sf-chat-hopbar-actions .sf-btn { padding:4px 7px; }
.sf-chat-hopbar-close { width:26px; min-height:26px; height:26px; padding:0; flex:none; }
.sf-chat-hop-chip {
  flex:none; display:inline-flex; align-items:center; min-height:22px; padding:2px 8px;
  border:1px solid var(--sf-border); border-radius:999px; background:var(--sf-surface);
  color:var(--sf-ink-3); font-size:11px; font-weight:550; line-height:1.4; white-space:nowrap;
}
.sf-chat-hop-chip:hover { color:var(--sf-ink-2); background:var(--sf-surface-well); border-color:var(--sf-border-strong); }
.sf-chat-hop-note {
  margin:0; max-width:100%; font-size:12px; line-height:1.55; color:var(--sf-warn); overflow-wrap:anywhere;
}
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
.sf-chat-link:disabled { color:var(--sf-ink-3); opacity:1; cursor:not-allowed; background:none; }
.sf-chat-session-links {
  display:flex; flex-direction:column; align-items:flex-start; gap:2px; width:100%;
  padding:5px 7px; border-radius:7px; background:var(--sf-surface-well);
}
.sf-chat-message[data-mine=true] .sf-chat-session-links { align-items:flex-end; }
.sf-chat-session-links .sf-chat-link { text-align:left; }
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
.sf-chat-context span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; }
.sf-chat-context .sf-chat-link { color:inherit; }
.sf-chat-tools { margin-top:8px; gap:4px; }
.sf-chat-tools .sf-select-trigger {
  padding:5px 7px; border:0; background:var(--sf-zone-soft); color:var(--sf-zone-accent); gap:5px; font-size:12px;
}
.sf-chat-tools .sf-select-wrap { flex:none; }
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

/* Focus mode: the same chat section expands into .sf-proj-body's fixed layer.
   Scope every override to data-chat-focus so the narrow dock stays unchanged. */
.sf-proj-body[data-chat-focus="true"] .sf-chat {
  height:100%; min-height:0; border:0; border-radius:inherit; box-shadow:none;
  background:var(--sf-surface-subtle);
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-head {
  padding:14px max(24px, calc((100% - 920px) / 2)); gap:10px; border-radius:0;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-emblem { width:40px; height:40px; border-radius:12px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-title .sf-select-trigger { font-size:17px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-title small { font-size:12.5px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-head > .sf-btn { padding:7px 11px; font-size:13px; gap:6px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-head > .sf-chat-focus-toggle span { display:inline; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-filter {
  padding:9px max(24px, calc((100% - 920px) / 2)); font-size:13px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-filter .sf-select-trigger { font-size:13px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-log > div {
  max-width:968px; margin-inline:auto; padding:0 24px 24px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-date { margin:22px auto 16px; font-size:12px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-message { gap:10px; margin-top:16px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-avatar { width:36px; height:36px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-stack { max-width:78%; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-meta { font-size:12.5px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-meta strong { font-size:13.5px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-bubble {
  padding:11px 15px; font-size:15px; line-height:1.75; border-radius:4px 15px 15px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-message[data-mine=true] .sf-chat-bubble {
  border-radius:15px 4px 15px 15px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-images img { max-height:300px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-link { font-size:13px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-options { gap:5px 10px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-receipts { font-size:13px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-latest {
  bottom:14px; padding-inline:16px; font-size:13px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-compose {
  width:min(920px, calc(100% - 48px)); max-width:920px; margin:0 auto 16px;
  padding:12px 12px 10px; border-radius:14px; box-shadow:var(--sf-shadow-md);
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-compose .sf-textarea,
.sf-proj-body[data-chat-focus="true"] .sf-chat-compose .sf-textarea:focus {
  padding:2px 6px; font-size:15px; line-height:24px; min-height:64px; max-height:240px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-tools { margin-top:10px; gap:8px; flex-wrap:wrap; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-tools .sf-select-trigger {
  padding:7px 10px; font-size:13px; border-radius:9px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-attach {
  width:36px; height:36px; padding:6px; border-radius:9px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-send {
  min-height:36px; padding:7px 16px; font-size:14px; border-radius:9px; gap:7px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-context {
  font-size:13px; padding:5px 8px; margin-bottom:8px;
}
.sf-proj-body[data-chat-focus="true"] .sf-chat-tray { padding:4px 4px 10px; }
.sf-proj-body[data-chat-focus="true"] .sf-chat-mentions-menu { max-height:210px; }

@container sf (max-width:520px) {
  .sf-proj-body[data-chat-focus="true"] .sf-chat-head { padding:10px 12px; gap:6px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-head > .sf-btn { padding:6px 8px; gap:4px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-filter { padding:7px 12px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-log > div { padding-inline:12px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-stack { max-width:84%; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-compose { width:calc(100% - 16px); max-width:none; margin-inline:auto; }
}

@media (max-width:700px) {
  .sf-proj-body[data-chat-focus="true"] .sf-chat-head { padding:10px 12px; gap:6px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-head > .sf-btn { padding:6px 8px; gap:4px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-emblem { width:34px; height:34px; border-radius:10px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-title .sf-select-trigger { font-size:15px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-head > .sf-chat-focus-toggle span { display:inline; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-send span { display:inline; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-filter { padding:7px 12px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-log > div { padding:0 12px 18px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-message { gap:8px; margin-top:13px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-stack { max-width:84%; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-bubble { padding:10px 12px; line-height:1.7; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-images img { max-height:240px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-compose {
    width:calc(100% - 16px); margin:0 auto 8px; padding:10px 9px 8px;
  }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-tools { margin-top:8px; gap:6px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-tools .sf-select-trigger { padding:6px 8px; font-size:12px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-attach { width:34px; height:34px; padding:5px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-send { min-height:34px; padding:6px 12px; font-size:13px; }
  .sf-proj-body[data-chat-focus="true"] .sf-chat-mentions-menu { max-height:160px; }
}
`;
