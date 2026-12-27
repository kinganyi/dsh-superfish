// Local style element: the page can be mounted independently of the panel shell.
export const partnerStyles = `
.n1b-page {
  --n1b-canvas:var(--sf-surface,light-dark(#fff,#15262d));
  --n1b-rail:var(--sf-surface-subtle,light-dark(#f5f8f9,#112128));
  --n1b-ink:var(--sf-ink,light-dark(#162e38,#edf5f7));
  --n1b-muted:var(--sf-ink-2,light-dark(#506570,#bfd0d7));
  --n1b-line:var(--sf-border,light-dark(#dce6e9,#364a52));
  --n1b-accent:light-dark(#006867,#85e6da); --n1b-tint:light-dark(#e0f2ef,#1e413f);
  --n1b-danger:light-dark(#993726,#ffb5a3); --n1b-caution:light-dark(#fff1e9,#452c27);
  --n1b-action:light-dark(#006866,#89ede0); --n1b-on-action:light-dark(#fff,#103a3b);
  --n1b-focus:light-dark(#037b82,#80e3db); --n1b-r:10px;
  container:n1b / inline-size; width:100%; height:100%; min-height:0; min-width:0; overflow:auto;
  background:var(--n1b-canvas); color:var(--n1b-ink); overflow-wrap:anywhere;
  font:400 16px/1.5 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,"Microsoft YaHei",sans-serif));
  font-variant-numeric:tabular-nums;
}
.n1b-pagehead { display:flex; justify-content:flex-end; align-items:center; gap:12px; padding:12px 20px 0; font-size:15px }
.n1b-pagehead [role=status] { color:var(--n1b-accent) }
.n1b-pagehead button { border:1px solid var(--n1b-line); background:var(--n1b-canvas) }
[data-ds-dark-theme] .n1b-page, [data-theme="dark"] .n1b-page { color-scheme:dark }
[data-theme="light"] .n1b-page { color-scheme:light }
.n1b-page *, .n1b-page *::before, .n1b-page *::after { box-sizing:border-box; min-width:0 }
.n1b-page * { scrollbar-width:thin; scrollbar-color:var(--n1b-line) transparent }
.n1b-page ::selection { color:white; background:#006664 }
.n1b-page :is(h2,h3,h4,p) { margin:0; color:inherit }
.n1b-page svg { flex:none }
.n1b-page :is(input,textarea,button) { margin:0; font:inherit; color:inherit; background:none; border:0; padding:0; border-radius:8px }
.n1b-page button { display:inline-flex; gap:8px; justify-content:center; align-items:center; padding:8px 12px; min-height:44px; cursor:pointer; font-weight:600; font-size:15px; transition:background 180ms, color 180ms, transform 110ms }
.n1b-page button:enabled:hover { color:var(--n1b-accent); background:var(--n1b-tint) }
.n1b-page button:enabled:active { transform:translateY(1px) }
.n1b-page button:disabled { cursor:not-allowed; color:var(--n1b-muted) }
.n1b-page :focus-visible { outline:2px solid var(--n1b-focus); outline-offset:2px }
.n1b-page :is(.n1b-scroll,.n1b-person):focus-visible { outline-offset:-3px }
.n1b-layout { display:grid; grid-template-columns:280px minmax(0,1fr); grid-template-rows:minmax(0,1fr); height:100%; min-height:620px; max-height:100dvh }
.n1b-directory { display:flex; flex-direction:column; gap:16px; padding:24px 12px 12px; background:var(--n1b-rail); border-inline-end:1px solid var(--n1b-line) }
.n1b-directory h2, .n1b-work h3 { display:flex; gap:8px; align-items:center; font-weight:600; font-size:20px; line-height:1.4 }
.n1b-directory h2 { margin-inline:8px; font-size:24px }
.n1b-count { font-weight:500; font-size:16px; color:var(--n1b-muted) }
.n1b-search { display:flex; align-items:center; gap:8px; margin-inline:4px; padding-inline:12px; color:var(--n1b-muted); background:var(--n1b-canvas); border:1px solid var(--n1b-line); border-radius:var(--n1b-r) }
.n1b-search:focus-within { outline:2px solid var(--n1b-focus) }
.n1b-search input { width:100%; height:44px; color:var(--n1b-ink); caret-color:var(--n1b-accent); font-size:16px }
.n1b-search input:focus-visible { outline:none }
.n1b-search input::placeholder { color:var(--n1b-muted); opacity:1 }
.n1b-roster, .n1b-scroll { overflow:auto; min-height:0; overscroll-behavior:contain }
.n1b-roster { display:flex; flex-direction:column; gap:4px }
.n1b-page .n1b-person { flex:none; justify-content:flex-start; text-align:left; gap:12px; padding:12px; border:1px solid transparent; border-radius:var(--n1b-r); font-weight:400 }
.n1b-page .n1b-person[aria-pressed=true] { color:var(--n1b-accent); border-color:var(--n1b-accent); background:var(--n1b-tint) }
.n1b-summary { display:grid; gap:2px; font-size:15px }
.n1b-summary > * { overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
.n1b-summary strong { font-size:18px; font-weight:600 }
.n1b-summary span { color:var(--n1b-muted) }
.n1b-avatar { display:grid; place-items:center; flex:none; width:48px; aspect-ratio:1; border-radius:50%; overflow:hidden; background:linear-gradient(145deg,#e2f4ec,#b0dad7); color:#145255; font-size:20px; font-weight:600 }
.n1b-avatar img { width:100%; height:100%; object-fit:cover; object-position:center 35% }
.n1b-blank, .n1b-empty { display:flex; justify-content:center; align-items:center; gap:8px; padding:16px; color:var(--n1b-muted); text-align:center; flex-wrap:wrap }
.n1b-blank { flex-direction:column }
.n1b-directory .n1b-empty button { color:var(--n1b-accent) }
.n1b-detail { display:flex; flex-direction:column; gap:20px; padding:24px 28px; overflow:auto }
.n1b-identity {
  --n1b-focus:#ffda93; flex:none; display:flex; gap:24px; align-items:center; position:relative;
  color:#f7ffff; padding:24px 32px; background:radial-gradient(ellipse at 8% 0%,#286965,transparent 55%),linear-gradient(110deg,#163c46,#12333e 65%,#1b5054);
  border-radius:16px; box-shadow:inset 0 1px #ffffff24, 0 6px 16px #0b363b14;
}
.n1b-portrait { width:128px; flex:none; padding:8px; position:relative; border:1px solid #c6f5ec70; border-radius:50% }
.n1b-portrait::before { content:""; position:absolute; inset:-6px; border-radius:50%; border:2px solid transparent; border-block-start-color:#ffda93; border-inline-end-color:#b9eee86b; transform:rotate(-24deg) }
.n1b-portrait .n1b-avatar { width:100%; font-size:48px; box-shadow:0 8px 16px #0b242959, inset 0 1px #ffffffa8 }
.n1b-profile { flex:1 }
.n1b-profile h2 { line-height:1.2; font-weight:600; font-size:30px; max-height:76px; overflow:auto }
.n1b-profile h2 button { max-width:100%; display:block; text-align:left; font:inherit; padding:0; color:inherit; overflow-wrap:anywhere; outline-offset:-2px }
.n1b-profile h2 button:enabled:hover { color:#fff; background:none; text-decoration:underline; text-decoration-thickness:1px; text-underline-offset:4px }
.n1b-profile .n1b-tagline { color:#abe9df; font-size:18px; font-weight:500; max-height:55px; overflow:auto }
.n1b-profile .n1b-bio { margin-top:8px; color:#e3efed; white-space:pre-wrap; max-height:72px; overflow:auto }
.n1b-identity button { flex:none; color:#f7ffff }
.n1b-identity .n1b-edit { border:1px solid #bfefea80; background:#ffffff0f }
.n1b-identity button:enabled:hover { color:#fff; background:#ffffff26 }
.n1b-identity button:disabled { color:#c5dbdc }
.n1b-editor { flex:1; display:grid; grid-template-columns:minmax(140px,1fr) minmax(0,2fr); align-items:start; gap:12px 16px }
.n1b-editor label { display:grid; gap:4px; font-size:15px }
.n1b-editor :is(input,textarea) { color:white; background:#021e2d55; padding:8px 12px; border:1px solid #b4d6d3; font-size:16px; width:100%; min-height:44px }
.n1b-editor textarea { resize:vertical; max-height:140px }
.n1b-actions { display:flex; align-items:center; flex-wrap:wrap; justify-content:flex-end; gap:8px; grid-column:1 / -1 }
.n1b-editor .n1b-save { color:#143d41; background:#a8ede0; min-width:88px }
.n1b-editor .n1b-save:enabled:hover { color:#0d3538; background:#d4fcf5 }
.n1b-editor .n1b-save:disabled { color:#b9cece; background:#ffffff14 }
.n1b-actions [role=alert] { margin-right:auto; font-size:15px }
.n1b-notices:empty { display:none }
.n1b-notices, .n1b-feedback { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:15px; color:var(--n1b-accent) }
.n1b-notices { margin-block:-8px }
.n1b-feedback, .n1b-page .n1b-open [role=alert] { color:var(--n1b-danger) }
.n1b-work { display:grid; grid-template-areas:"skills memories" "sessions memories"; grid-template-columns:minmax(0,1.1fr) minmax(0,1fr); grid-template-rows:repeat(2,minmax(0,1fr)); gap:20px 24px; flex:1; min-height:360px }
.n1b-work section { display:flex; flex-direction:column; min-height:0; gap:12px }
.n1b-work h3 svg { color:var(--n1b-accent) }
.n1b-work h4 { font-size:18px; font-weight:600; line-height:1.4 }
.n1b-work .n1b-empty { color:var(--n1b-muted); margin-block:auto }
.n1b-work .n1b-scroll { flex:1 }
.n1b-skills { grid-area:skills }
.n1b-cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,224px),1fr)); align-content:start; gap:12px }
.n1b-skill { border-radius:var(--n1b-r); padding:16px; background:var(--n1b-rail); border:1px solid var(--n1b-line) }
.n1b-meta, .n1b-foot { display:flex; align-items:center; gap:4px 12px; flex-wrap:wrap; color:var(--n1b-muted); font-size:15px }
.n1b-skill .n1b-meta { margin:8px 0 }
.n1b-skill p { color:var(--n1b-muted); white-space:pre-wrap }
.n1b-version { display:inline-block; padding:1px 8px; border-radius:20px; background:var(--n1b-tint); color:var(--n1b-accent); font-size:15px; font-weight:600 }
.n1b-status { display:inline-flex; align-items:center; gap:6px }
.n1b-status::before { content:""; width:8px; height:8px; border-radius:50%; border:1px solid currentColor; flex:none }
.n1b-status[data-active=true] { color:var(--n1b-accent) }
.n1b-status[data-active=true]::before { background:currentColor }
.n1b-memories { grid-area:memories; border-inline-start:1px solid var(--n1b-line); padding-inline-start:24px }
.n1b-tabs { display:flex; gap:4px; border-bottom:1px solid var(--n1b-line) }
.n1b-page .n1b-tabs button { flex:1; padding:8px 4px; color:var(--n1b-muted); border-radius:6px 6px 0 0; text-wrap:balance }
.n1b-page .n1b-tabs [aria-selected=true] { color:var(--n1b-accent); box-shadow:inset 0 -3px currentColor }
.n1b-entry { padding:8px 4px 12px }
.n1b-entry + .n1b-entry, .n1b-session + .n1b-session { border-top:1px solid var(--n1b-line); padding-top:16px }
.n1b-entry .n1b-meta strong { color:var(--n1b-accent); font-weight:600 }
.n1b-scope { color:var(--n1b-ink); font-weight:500 }
.n1b-entry > p { white-space:pre-wrap; margin-top:8px; line-height:1.7 }
.n1b-foot { justify-content:space-between; margin-top:4px }
.n1b-foot button { font-weight:500 }
.n1b-foot button:enabled:hover, .n1b-confirm { background:var(--n1b-caution); color:var(--n1b-danger) }
.n1b-confirm { padding:12px; border-radius:var(--n1b-r); font-size:15px }
.n1b-confirm .n1b-actions { margin-top:8px }
.n1b-confirm .n1b-danger { color:white; background:#a43926 }
.n1b-confirm .n1b-danger:enabled:hover { color:white; background:#822811 }
.n1b-sessions { grid-area:sessions; border-top:1px solid var(--n1b-line); padding-top:16px }
.n1b-session { display:flex; gap:12px; align-items:center; justify-content:space-between; padding:4px 4px 12px }
.n1b-session .n1b-meta { margin-top:4px }
.n1b-open { flex:none; display:grid; text-align:center; font-size:15px; color:var(--n1b-muted); gap:4px }
.n1b-open button { background:var(--n1b-action); color:var(--n1b-on-action); gap:4px }
.n1b-open button:enabled:hover { background:var(--n1b-action); color:var(--n1b-on-action); filter:brightness(1.1) }
.n1b-open button:disabled { background:var(--n1b-rail); color:var(--n1b-muted); border:1px solid var(--n1b-line) }
.n1b-enhance { display:flex; flex-direction:column; gap:20px; padding:24px 28px; border-top:1px solid var(--n1b-line) }
.n1e-section { display:flex; flex-direction:column; gap:12px; font-size:15px; line-height:1.6 }
.n1e-title { font-size:20px; font-weight:600 }
.n1e-subtitle { font-size:18px; font-weight:600 }
.n1e-count { font-weight:500; font-size:15px; color:var(--n1b-muted) }
.n1e-block { display:flex; flex-direction:column; gap:8px }
.n1e-group { display:flex; flex-direction:column; gap:6px; padding:10px 12px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r) }
.n1e-group-title { font-size:16px; font-weight:600; margin:0 }
.n1e-items { display:flex; flex-direction:column; gap:6px }
.n1e-item { padding:8px 10px; border-radius:8px; background:var(--n1b-rail); font-size:15px }
.n1e-item-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
.n1e-item p { margin:4px 0; font-size:15px; white-space:pre-wrap }
.n1e-item time { font-size:15px; color:var(--n1b-muted) }
.n1e-kind, .n1e-pin { font-size:15px; color:var(--n1b-accent) }
.n1e-empty, .n1e-note { font-size:15px; color:var(--n1b-muted) }
.n1e-error { font-size:15px; color:var(--n1b-danger) }
.n1e-notice { font-size:15px; color:var(--n1b-accent) }
.n1e-cards { display:flex; flex-direction:column; gap:12px }
.n1e-card { display:flex; flex-direction:column; gap:6px; padding:16px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r); background:var(--n1b-rail); font-size:15px }
.n1e-card-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
.n1e-card-head h4 { font-size:18px; font-weight:600 }
.n1e-level, .n1e-status, .n1e-version, .n1e-revstatus { font-size:15px }
.n1e-level { padding:1px 8px; border-radius:20px; background:var(--n1b-tint); color:var(--n1b-accent); font-weight:600 }
.n1e-line, .n1e-summary, .n1e-case-count, .n1e-streak { font-size:15px; margin:0 }
.n1e-circuit { font-size:15px; font-weight:600; color:var(--n1b-danger); margin:0 }
.n1e-acceptance { margin:4px 0 0; padding-left:20px; font-size:15px }
.n1e-actions { display:flex; gap:8px; flex-wrap:wrap; align-items:center }
.n1e-btn, .n1e-primary { font-size:15px }
.n1e-primary { background:var(--n1b-action); color:var(--n1b-on-action) }
.n1e-export { display:flex; flex-direction:column; gap:8px }
.n1e-pre { max-height:320px; overflow:auto; padding:12px; border-radius:8px; background:var(--n1b-canvas); border:1px solid var(--n1b-line); font-size:15px; white-space:pre-wrap }
.n1e-mount { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
.n1e-label { display:flex; flex-direction:column; gap:4px; font-size:15px }
.n1e-select, .n1e-textarea { font-size:15px; border:1px solid var(--n1b-line); border-radius:8px; padding:6px 8px; background:var(--n1b-canvas); color:var(--n1b-ink) }
.n1e-textarea { width:100%; font-family:monospace }
.n1e-import-panel { display:flex; flex-direction:column; gap:8px; padding:12px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r) }
.n1e-draft { display:flex; flex-direction:column; gap:6px; padding:12px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r); font-size:15px }
.n1e-draft-title { font-size:18px; font-weight:600 }
.n1e-draft-line { font-size:15px; margin:0 }
.n1e-check { display:flex; gap:8px; align-items:center; font-size:15px }
@container n1b (max-width:1150px) {
  .n1b-layout { grid-template-columns:248px minmax(0,1fr) }
  .n1b-detail { padding:16px }
  .n1b-portrait { width:96px }
  .n1b-identity { padding:20px; gap:16px }
  .n1b-work { display:flex; flex-direction:column; min-height:auto; gap:24px }
  .n1b-work section { flex:none; max-height:420px }
  .n1b-memories { border:0; padding:0 }
  .n1b-work .n1b-scroll { flex:1 1 auto }
  .n1b-enhance { padding:16px }
}
@container n1b (max-width:780px) {
  .n1b-layout { height:auto; max-height:none; min-height:0; display:block }
  .n1b-directory { padding:16px; border:0; gap:12px }
  .n1b-directory h2, .n1b-search { margin:0 }
  .n1b-roster { max-height:196px }
  .n1b-detail { overflow:visible }
  .n1b-editor { grid-template-columns:1fr }
  .n1b-identity, .n1b-session { flex-wrap:wrap }
  .n1b-identity .n1b-profile { flex:1 1 140px }
  .n1b-identity .n1b-editor { flex:1 1 240px }
  .n1b-page .n1b-edit { width:100% }
}
@media (prefers-reduced-motion:reduce) {
  .n1b-page button { transition:none }
  .n1b-page button:enabled:active { transform:none }
}
`;
