/** Scoped to this page, including when mounted in the host's dark theme. */
export const knowledgeCss = `
.n1k-root {
  --ink:#142f3b; --muted:#496370; --teal:#006865; --line:#d2e0e2; --foam:#e4f4f1;
  color-scheme:light; color:var(--ink); background:#eef2f4;
  font:400 16px/1.55 'Microsoft YaHei UI','PingFang SC',sans-serif;
  font-variant-numeric:tabular-nums; text-align:left; isolation:isolate;
  display:grid; grid-template-rows:auto minmax(510px,1fr); width:100%; min-width:0;
  height:clamp(630px,calc(100dvh - 116px),950px); max-height:100%; min-height:0;
  container:n1k / inline-size; overflow:auto; box-sizing:border-box;
}
.n1k-root *, .n1k-root *::after, .n1k-root *::before { box-sizing:border-box; scrollbar-color:#96b2b5 transparent; scrollbar-width:thin }
.n1k-root :is(h1,h2,h3,h4,p,blockquote,ul,ol,pre) { margin:0; color:inherit; font-family:inherit }
.n1k-root :is(input,button,textarea,select,kbd,code) { font:inherit; font-size:15px; color:inherit; accent-color:var(--teal) }
.n1k-root :is(input,textarea) { caret-color:var(--teal) }
.n1k-root ::selection { color:#103537; background:#bfe8df }
.n1k-root button {
  appearance:none; display:inline-flex; flex:none; gap:6px; align-items:center; justify-content:center;
  border:1px solid transparent; background:none; box-shadow:none; margin:0; border-radius:8px;
  padding:5px 10px; min-height:36px; cursor:pointer; line-height:1.45; font-weight:500;
  white-space:nowrap; transition:background-color .16s, color .16s, border-color .16s;
}
.n1k-root button:enabled:hover { background:#dceeea; color:#004c4b }
.n1k-root button:disabled { opacity:.64; cursor:default }
.n1k-root button:enabled:active { background:#c7e4df }
.n1k-root :focus-visible { outline:3px solid #078282; outline-offset:2px }
.n1k-root .n1k-primary { color:white; background:#075e5e; padding-inline:16px }
.n1k-root .n1k-primary:enabled:hover { color:white; background:#033f44 }
.n1k-root .n1k-action, .n1k-root .n1k-wiki { color:var(--teal); font-weight:600 }
.n1k-root .n1k-danger { color:#a32d24 }
.n1k-root .n1k-danger:enabled:hover { color:#8a211b; background:#ffe8df }
.n1k-root svg { flex:none; vertical-align:middle }
.n1k-line { display:flex; align-items:center; gap:8px; min-width:0 }
.n1k-grow { flex:1; min-width:0 }
.n1k-cut { display:block; min-width:0; text-overflow:ellipsis; overflow:hidden; white-space:nowrap }
.n1k-state { min-height:0; display:flex; align-items:center; justify-content:center; gap:12px; color:var(--muted); padding:16px; flex-wrap:wrap; font-size:16px }
.n1k-state button { border-color:#97b6b6; color:var(--teal) }
.n1k-header { padding:16px clamp(16px,2.1cqw,32px) 12px }
.n1k-top { gap:16px; flex-wrap:wrap }
.n1k-root .n1k-top h1 { font-size:26px; font-weight:700; line-height:1.4; letter-spacing:1px }
.n1k-root .n1k-pending, .n1k-flag { border:1px solid #e6cea3; color:#804806; border-radius:24px; background:#fff3d8; padding-inline:12px; font-size:15px; white-space:nowrap }
.n1k-root .n1k-pending[aria-pressed=true], .n1k-root .n1k-pending:enabled:hover { color:#633200; background:#ffdf99; border-color:#c49549 }
.n1k-search { display:flex; align-items:center; gap:10px; background:#fff; border:1px solid #aec3c7; padding:0 12px; border-radius:10px; height:42px; margin-left:auto; width:min(36%,380px); color:var(--muted) }
.n1k-search:focus-within { outline:2px solid var(--teal); outline-offset:1px }
.n1k-root .n1k-search input { height:100%; width:100%; min-width:0; padding:0; border:0; outline:none; background:none; color:var(--ink); box-shadow:none }
.n1k-search input::placeholder { color:#58717e; opacity:1 }
.n1k-search kbd { background:#edf3f4; border:1px solid var(--line); border-radius:5px; padding:0 7px }
.n1k-switch { margin-top:8px; gap:4px; flex-wrap:wrap; min-height:40px }
.n1k-root .n1k-switch > button { padding-inline:16px; min-height:38px; color:var(--muted) }
.n1k-root .n1k-switch > button[aria-pressed=true], .n1k-root .n1k-sections [aria-pressed=true] { color:#004e51; background:#fff; font-weight:700; border-color:#ccdcdc; box-shadow:0 2px 4px #002c3510 }
.n1k-note { margin-left:auto; font-size:15px; color:var(--teal); font-weight:600 }

/* Both views occupy the same sheet; only the graph canvas changes aspect. */
.n1k-spread,.n1k-reader { margin:0 clamp(12px,2.1cqw,32px) 16px; display:grid; min-width:0; min-height:0; border-radius:16px; overflow:hidden; box-shadow:0 8px 22px #092e3b10,0 0 0 1px #0d364b18; background:#fffefa }
.n1k-spread { grid-template-rows:minmax(0,1fr) auto }
.n1k-sea { position:relative; isolation:isolate; overflow:hidden; color:white; background:#032a3d }
.n1k-sea > .n1k-ambient { position:absolute; inset:-32px; width:calc(100% + 64px); height:calc(100% + 64px); object-fit:cover; filter:blur(26px) brightness(.72); pointer-events:none; user-select:none; z-index:-2 }
.n1k-art-frame { z-index:0; box-shadow:0 0 50px 18px #032a3d66 }
.n1k-art-frame .n1k-clear-art { position:absolute; inset:0; width:100%; height:100%; object-fit:fill; pointer-events:none; user-select:none; z-index:-1; -webkit-mask-image:linear-gradient(90deg,transparent 0%,#000 5%,#000 95%,transparent 100%); mask-image:linear-gradient(90deg,transparent 0%,#000 5%,#000 95%,transparent 100%) }
.n1k-sea::after { content:''; position:absolute; inset:0; pointer-events:none; z-index:1; background:linear-gradient(180deg,#021926b8,transparent 22%,transparent 78%,#021727b0) }
.n1k-art-frame .n1k-plane { z-index:2 }
.n1k-sea [data-side=knowledge] { color:#ffcf78 }
.n1k-sea [data-side=memory] { color:#77f4ff }
.n1k-sea button:focus-visible { outline-color:#fff }
.n1k-lobe { position:absolute; z-index:3; inset:12px auto 16px 20px; display:flex; flex-direction:column; justify-content:space-between; align-items:flex-start; pointer-events:none; max-width:48% }
.n1k-lobe[data-side=memory] { left:auto; right:20px; align-items:flex-end; text-align:right }
.n1k-root .n1k-name { display:grid; gap:2px; justify-items:inherit; text-align:inherit; color:inherit; text-shadow:0 2px 5px #00121e; pointer-events:auto; padding:3px 6px; max-width:100% }
.n1k-root .n1k-name strong { font-size:20px; line-height:1.4 }
.n1k-root .n1k-name span { color:#f3fbff; font-size:15px; white-space:normal }
.n1k-root .n1k-name:enabled:hover { background:#062333b3; color:#fff }
.n1k-noPoints { color:#fff; text-shadow:0 2px 5px #00121e; background:#062333cc; padding:6px 12px; border-radius:8px }
.n1k-lens, .n1k-root .n1k-labels { pointer-events:auto; display:flex; align-items:center; background:#041e2edb; border:1px solid #bbecf060; border-radius:24px; box-shadow:0 3px 8px #00182445; padding:3px; gap:2px }
.n1k-root .n1k-lens button { color:#e0eef4; min-height:34px; min-width:46px; border-radius:20px; padding:4px 10px; font-size:15px }
.n1k-root .n1k-lens [aria-pressed=true] { background:currentColor; color:#062536; font-weight:700 }
.n1k-root [data-side=knowledge] .n1k-lens [aria-pressed=true] { background:#ffdc96 }
.n1k-root [data-side=memory] .n1k-lens [aria-pressed=true] { background:#9aefef }
.n1k-root .n1k-labels { position:absolute; z-index:3; bottom:16px; left:50%; transform:translateX(-50%); min-height:42px; padding:6px 16px; gap:6px; color:#ecfbfc }
.n1k-root .n1k-lens button[aria-pressed=false]:hover,.n1k-root .n1k-labels:hover { color:white; background:#224659 }
.n1k-plane { position:absolute; inset:0 }
.n1k-links { position:absolute; inset:0; width:100%; height:100%; overflow:visible; pointer-events:none; fill:none }
.n1k-current { animation:n1k-flow 5s linear infinite }
@keyframes n1k-flow { to { stroke-dashoffset:-90 } }
.n1k-root .n1k-dot,.n1k-root .n1k-dot:enabled:is(:hover,:active) { display:grid; place-items:center; position:absolute; width:40px; height:40px; min-height:0; padding:0; border:none; background:none; border-radius:50%; transform:translate(-50%,-50%) }
.n1k-root .n1k-dot:enabled:is(:hover,:active) { color:white }
.n1k-star { display:block; position:relative; width:13px; height:13px; background:currentColor; border:2px solid #06263b; border-radius:50%; box-shadow:0 0 0 1px currentColor,0 0 10px 2px currentColor; transition:transform .18s ease-out }
.n1k-dot[data-kind=skill] .n1k-star,.n1k-dot[data-kind=folder] .n1k-star { border-radius:2px; rotate:45deg }
.n1k-star::before { content:''; position:absolute; inset:26%; background:white; border-radius:50% }
.n1k-dot[data-pending=true] .n1k-star::after { content:''; position:absolute; width:9px; height:9px; background:#ffc05e; border-radius:50%; top:-9px; right:-10px; outline:2px solid #041e2e }
.n1k-dot:is(:hover,:focus-visible,[aria-pressed=true]) .n1k-star { transform:scale(1.35) }
.n1k-dot[aria-pressed=true]::before,.n1k-dot[aria-pressed=true]::after { content:''; position:absolute; inset:2px; border-radius:50%; border:1px dashed currentColor }
.n1k-dot[aria-pressed=true]::after { inset:-2px; border-style:dotted; opacity:.7 }
.n1k-dot[aria-pressed=true] { z-index:1 }
.n1k-dot:is(:hover,:focus-visible) { z-index:2 }
.n1k-tooltip { position:absolute; display:none; top:38px; max-width:min(170px,19cqw); width:max-content; border:1px solid #aac9d05e; color:#f2fbff; background:#031b2de8; border-radius:6px; padding:3px 8px; font-size:15px; line-height:20px; pointer-events:none; box-shadow:0 3px 9px #00121e4d }
.n1k-dot[aria-pressed=true] .n1k-tooltip { top:44px; border-color:currentColor; color:inherit; background:#021a2cf5; font-weight:700 }
.n1k-tooltip[data-show=true], .n1k-dot:is(:hover,:focus-visible) .n1k-tooltip { display:block }
.n1k-dot:is(:hover,:focus-visible) .n1k-tooltip { border-color:currentColor }

.n1k-compare { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); max-height:120px; overflow:auto; background:#fdfdf8 }
.n1k-leaf { position:relative; padding:10px 14px; min-width:0; display:grid; grid-template-rows:auto minmax(0,40px) auto; gap:4px; background:linear-gradient(108deg,#fff7e795,transparent 55%) }
.n1k-leaf + .n1k-leaf { border-left:1px solid var(--line); background:linear-gradient(108deg,#e4f7f58c,transparent 55%) }
.n1k-mark { display:grid; place-items:center; flex:none; width:32px; height:32px; background:#ffe7b6; color:#87490c; border-radius:50% }
[data-side=memory] > .n1k-line .n1k-mark { background:#cbeeed; color:#006366 }
.n1k-root .n1k-leafTitle { display:block; font-size:18px; font-weight:700; text-align:left; padding:0 3px; flex:0 1 auto }
.n1k-leaf .n1k-action { margin-left:auto }
.n1k-preview { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; max-height:40px; overflow:hidden; overflow-wrap:anywhere; font-size:16px; line-height:20px }
.n1k-meta { min-height:36px; color:var(--muted); font-size:15px }
.n1k-meta .n1k-cut { flex:1 }
.n1k-empty { display:flex; flex-wrap:wrap; align-items:center; align-content:center; gap:10px; padding-block:24px; color:var(--muted) }
.n1k-empty strong { color:var(--ink); font-size:18px }
.n1k-empty button { color:var(--teal); margin-left:auto }
.n1k-origin { position:absolute; bottom:8px; left:8px; right:8px; z-index:3; border:1px solid #9ec4c3; background:#fcfffc; border-radius:12px; padding:8px 16px 16px; box-shadow:0 8px 30px #092f4166; font-size:16px; min-height:calc(100% - 16px) }
.n1k-origin .n1k-line { justify-content:space-between; margin-bottom:8px }
.n1k-origin p { white-space:pre-wrap; overflow-wrap:anywhere; max-height:min(30vh,230px); overflow:auto; line-height:1.7 }

.n1k-reader { grid-template-columns:clamp(300px,26cqw,384px) minmax(0,1fr); grid-template-rows:minmax(0,1fr) }
.n1k-directory,.n1k-document { display:flex; flex-direction:column; min-height:0; min-width:0 }
.n1k-directory { background:#fff; border-right:1px solid var(--line) }
.n1k-sections { padding:12px; gap:4px; background:#f4f8f8 }
.n1k-root .n1k-sections button { flex:1; padding-inline:4px }
.n1k-filter { padding:12px 16px; border-block:1px solid var(--line); font-size:15px; color:var(--muted) }
.n1k-filter select { padding:7px; background:white; border-radius:8px; border:1px solid #aabec3; cursor:pointer; text-overflow:ellipsis }
.n1k-rows,.n1k-scroll { flex:1; overflow:auto; overscroll-behavior:contain; min-height:0 }
.n1k-rows { padding:6px }
.n1k-root .n1k-entry { display:flex; width:100%; gap:12px; padding:12px; min-height:72px; text-align:left; color:var(--muted) }
.n1k-entry strong { color:var(--ink); margin-bottom:5px; font-size:16px; font-weight:600 }
.n1k-entry[aria-pressed=true] { background:#ebf5f3; color:#005d59; border-color:#b2dbd4 }
.n1k-entry[aria-pressed=true] strong { color:#005d59 }
.n1k-tools { padding:12px 20px; background:#f4f8f8; border-bottom:1px solid var(--line); flex-wrap:wrap }
.n1k-prose { padding:28px clamp(24px,4cqw,64px); max-width:980px; margin:auto; overflow-wrap:anywhere; user-select:text; font-size:17px }
.n1k-root .n1k-prose h2 { font:700 30px/1.42 'Songti SC','SimSun',serif; color:#153640 }
.n1k-tags { flex-wrap:wrap; margin:12px 0 24px; font-size:15px; color:var(--muted) }
.n1k-tags span:not(:first-child) { padding:2px 8px; border-radius:6px; color:#005e5b; background:var(--foam) }
.n1k-tags time { margin-left:auto }
.n1k-body { font-size:17px; line-height:1.9 }
.n1k-root .n1k-body :is(h3,h4) { font-size:21px; margin-block:24px 8px; color:#0c4147 }
.n1k-root .n1k-body h4 { font-size:18px }
.n1k-root .n1k-body :is(pre,p,blockquote,ol,ul) { margin-block:12px; font-size:17px; white-space:pre-wrap }
.n1k-root .n1k-body :is(ol,ul) { padding-inline-start:26px; list-style:revert }
.n1k-root .n1k-body li { display:list-item; font-size:17px }
.n1k-root .n1k-body :is(pre,code) { font:15px/1.8 Consolas,monospace; background:#eef4f3; padding:3px 6px; border-radius:4px }
.n1k-root .n1k-body :is(blockquote,pre) { background:#eff6f5; padding:12px 16px; color:#225058; border-radius:8px }
.n1k-body mark { color:#614207; background:#faedc5 }
.n1k-root .n1k-wiki { display:inline; padding:0 2px; font-size:17px; min-height:0; text-decoration:underline; text-underline-offset:4px; white-space:normal; line-height:inherit }
.n1k-related { margin-top:24px; display:flex; gap:8px; flex-wrap:wrap }
.n1k-root .n1k-related button { color:var(--teal); border:1px solid #b9d9d7; white-space:normal; max-width:100%; text-align:left; overflow-wrap:anywhere }
.n1k-root .n1k-history { margin-top:20px; font-size:15px; color:var(--muted); white-space:pre-wrap }
.n1k-foot { padding:8px 20px; background:#fffefa; color:var(--muted); font-size:15px; border-top:1px solid var(--line) }
.n1k-foot:empty { display:none }
.n1k-foot p { overflow-wrap:anywhere; max-height:12vh; overflow:auto }
.n1k-source { padding:4px 0 0 10px; gap:12px; user-select:text }
.n1k-root textarea { display:block; resize:none; width:100%; min-height:0; padding:12px 16px; background:#fffefa; border:1px solid #8ca9b0; border-radius:8px; color:var(--ink); font-size:16px; line-height:1.8 }
.n1k-root .n1k-editor { flex:1; margin:16px; width:calc(100% - 32px) }
.n1k-foot textarea { height:clamp(88px,14vh,160px); margin-block:6px 10px }
@container n1k (max-width:850px) {
  .n1k-lobe { left:10px }
  .n1k-lobe[data-side=memory] { right:10px }
  .n1k-root .n1k-lens button { min-width:36px; padding:4px 6px }
  .n1k-root .n1k-labels { padding:4px 10px }
  .n1k-flag { padding-inline:6px }
  .n1k-mark { display:none }
  .n1k-root .n1k-leafTitle { font-size:16px }
  .n1k-leaf { padding-inline:12px }
  .n1k-root .n1k-tools { padding:8px; gap:4px }
  .n1k-foot { padding-inline:8px }
  .n1k-search { width:min(44%,340px) }
}
@container n1k (max-width:680px) {
  .n1k-reader { grid-template-columns:minmax(0,1fr); grid-template-rows:210px minmax(360px,1fr); overflow:auto }
  .n1k-directory { border-right:0; border-bottom:1px solid var(--line) }
  .n1k-search { width:100% }
  .n1k-top { gap:8px }
  .n1k-compare { grid-template-columns:minmax(0,1fr) }
  .n1k-leaf + .n1k-leaf { border-top:1px solid var(--line); border-left:0 }
  .n1k-spread { grid-template-rows:minmax(380px,1fr) auto; overflow:auto }
  .n1k-root .n1k-labels { top:96px; bottom:auto; min-height:34px }
  .n1k-plane { inset:0 }
  .n1k-root .n1k-name strong { font-size:16px }
  .n1k-root .n1k-lens button { min-width:30px; padding:4px 2px }
  .n1k-root .n1k-dot { width:28px; height:28px }
  .n1k-tooltip { top:32px }
  .n1k-lobe { left:4px }
  .n1k-lobe[data-side=memory] { right:4px }
}
/* 3.0 W2K 知识记忆三平级视图 */
.n1k-reader { grid-template-columns:250px minmax(240px,300px) minmax(0,1fr); }
.n1k-vault-col { display:flex; flex-direction:column; min-height:0; min-width:0; background:#f7fbfa; border-right:1px solid var(--line); overflow:hidden; }
.n1k-locknote { color:#a32d24; background:#ffe8df; border:1px solid #e3b5ac; border-radius:8px; padding:4px 8px; font-size:15px; }
.n1k-vault { display:flex; flex-direction:column; min-height:0; flex:1; overflow:hidden; }
.n1k-vault-head { padding:10px 10px 4px; border-bottom:1px solid var(--line); }
.n1k-vault-actions { display:flex; gap:4px; }
.n1k-vault-actions button { flex:1; font-size:15px; border:1px solid #b9d9d7; color:var(--teal); padding:4px 6px; }
.n1k-vault-scroll { flex:1; min-height:0; overflow:auto; padding:6px 8px 10px; }
.n1k-vcats { display:flex; flex-wrap:wrap; gap:4px; padding:6px 0 2px; }
.n1k-vcats button { border:1px solid var(--line); border-radius:999px; padding:3px 8px; min-height:30px; font-size:15px; }
.n1k-vcats button[aria-pressed=true] { background:#e6f4f1; color:#005d59; border-color:#8bc5bd; font-weight:700; }
.n1k-vfilters { display:grid; gap:4px; padding:2px 0 6px; }
.n1k-vfilters label { display:flex; align-items:center; gap:6px; color:var(--muted); font-size:15px; }
.n1k-vfilters select { flex:1; min-width:0; border:1px solid #aabec3; border-radius:6px; background:#fff; padding:2px 4px; font-size:15px; }
.n1k-vtree { list-style:none; margin:0; padding:0; }
.n1k-trow { display:flex; align-items:center; gap:2px; }
.n1k-twist { min-height:28px; min-width:26px; padding:0; border:none; font-size:15px; }
.n1k-tname { flex:1; justify-content:space-between; text-align:left; font-size:15px; padding:4px 6px; }
.n1k-tname[aria-pressed=true] { background:#e6f4f1; color:#005d59; font-weight:700; }
.n1k-tcount { color:var(--muted); font-size:15px; }
.n1k-tchildren { margin-left:16px; border-left:1px dashed #c5d8d8; padding-left:2px; }
.n1k-vroot { display:block; width:100%; text-align:left; font-size:15px; }
.n1k-gov { border-top:1px solid var(--line); background:#f4f8f8; flex:none; }
.n1k-gov > button { width:100%; justify-content:space-between; font-size:15px; }
.n1k-gov-body { padding:0 10px 10px; max-height:40vh; overflow:auto; }
.n1k-gov-tabs { display:flex; gap:4px; flex-wrap:wrap; margin:4px 0; }
.n1k-gov-tabs button { font-size:15px; border:1px solid var(--line); border-radius:8px; padding:3px 8px; }
.n1k-gov-tabs button[aria-pressed=true] { background:#e6f4f1; }
.n1k-gov-panel { font-size:15px; display:grid; gap:6px; }
.n1k-gov-note { font-size:15px; color:var(--muted); margin:0; }
.n1k-gov-row { border:1px solid var(--line); border-radius:8px; padding:6px; display:grid; gap:4px; font-size:15px; }
.n1k-gov-row .n1k-line { flex-wrap:wrap; }
.n1k-vcreate { padding:8px 10px; border-bottom:1px solid var(--line); display:grid; gap:6px; font-size:15px; }
.n1k-vcreate input, .n1k-vcreate textarea { width:100%; font-size:15px; }
.n1k-corpus { margin:0 clamp(12px,2.1cqw,32px) 16px; display:grid; grid-template-columns:250px minmax(320px,380px) minmax(0,1fr); gap:12px; min-height:560px; height:100%; min-width:0; overflow:hidden; }
.n1k-corpus > * { min-width:0; min-height:0; }
.n1k-cfilters { display:flex; flex-direction:column; gap:8px; padding:12px; overflow:auto; background:#fff; border:1px solid var(--line); border-radius:12px; font-size:15px; }
.n1k-cfilters h2 { font-size:18px; }
.n1k-csearch { display:flex; gap:4px; flex-wrap:wrap; }
.n1k-csearch input { flex:1; min-width:0; border:1px solid #aabec3; border-radius:8px; padding:6px 8px; font-size:15px; }
.n1k-cfield { display:grid; gap:2px; font-size:15px; font-weight:600; }
.n1k-cfield select { border:1px solid #aabec3; border-radius:8px; background:#fff; padding:4px 6px; font-size:15px; font-weight:400; }
.n1k-ccheck { display:flex; align-items:center; gap:6px; font-size:15px; }
.n1k-cvolumes { font-size:15px; }
.n1k-cmid { display:flex; flex-direction:column; min-height:0; background:#fff; border:1px solid var(--line); border-radius:12px; overflow:hidden; }
.n1k-cmidhead { padding:8px 10px 0; font-weight:600; }
.n1k-clist { flex:1; min-height:0; overflow:auto; padding:8px; display:grid; gap:8px; align-content:start; }
.n1k-ccard { border:1px solid var(--line); border-radius:10px; padding:8px; font-size:15px; background:#fff; display:grid; gap:4px; }
.n1k-ctitle { display:grid; justify-items:start; text-align:left; gap:1px; font-size:15px; }
.n1k-ctitle[aria-pressed=true] { background:#e6f4f1; }
.n1k-cbadge { font-size:15px; color:#805000; }
.n1k-cmeta { font-size:15px; color:var(--muted); }
.n1k-chit { display:flex; gap:6px; width:100%; text-align:left; font-size:15px; border-top:1px dashed var(--line); padding-top:4px; white-space:normal; }
.n1k-crole { font-size:15px; color:var(--teal); font-weight:600; }
.n1k-cwarn { display:flex; gap:8px; align-items:center; font-size:15px; background:#fff3d8; padding:6px 8px; }
.n1k-cnote { font-size:15px; color:var(--muted); margin:0; }
.n1k-cright { display:flex; min-height:0; }
.n1k-cright > * { flex:1; }
.n1k-creader { display:flex; flex-direction:column; min-height:0; background:#fff; border:1px solid var(--line); border-radius:12px; overflow:hidden; }
.n1k-chead { padding:10px 12px; border-bottom:1px solid var(--line); font-size:15px; }
.n1k-chead .n1k-line { flex-wrap:wrap; }
.n1k-cscroll { flex:1; min-height:0; overflow:auto; padding:12px; display:flex; flex-direction:column; gap:8px; }
.n1k-cseg { border:1px solid var(--line); border-radius:8px; padding:8px; font-size:15px; }
.n1k-cseg p { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; margin:4px 0 0; }
.n1k-ctoolrow { display:flex; align-items:center; gap:6px; width:100%; text-align:left; font-size:15px; }
.n1k-ctooltext { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; background:#eef4f3; padding:8px; border-radius:6px; margin:4px 0 0; }
.n1k-cactions { justify-content:flex-end; }
.n1k-cform { display:grid; gap:6px; border-top:1px solid var(--line); margin-top:6px; padding-top:6px; font-size:15px; }
.n1k-cform input, .n1k-cform textarea { width:100%; font-size:15px; }
.n1k-corpus-empty { display:grid; place-items:center; height:100%; min-height:200px; color:var(--muted); font-size:16px; border:1px dashed var(--line); border-radius:12px; padding:24px; text-align:center; }
@container n1k (max-width:1000px) {
  .n1k-corpus { grid-template-columns:minmax(0,1fr); height:auto; min-height:0; overflow:visible; }
  .n1k-corpus > * { min-height:200px; }
  .n1k-reader { grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(300px,1fr); overflow:auto; }
  .n1k-vault-col { max-height:320px; border-right:0; border-bottom:1px solid var(--line); }
}
@media (prefers-reduced-motion:reduce) {
  .n1k-root *, .n1k-root *::before,.n1k-root *::after { animation:none!important; transition:none!important }
}

/* ---- N1 双图谱 v3：经典 constellation 引擎 + 详情弹窗 ---- */
.n1k-g2grid { position:absolute; inset:0; z-index:2; display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:0 }
.n1k-g2pane { display:flex; flex-direction:column; min-width:0; min-height:0; padding:8px 12px 4px; position:relative }
.n1k-g2head { display:flex; flex-direction:column; align-items:flex-start; gap:4px; flex:none }
.n1k-g2pane[data-side=memory] .n1k-g2head { align-items:flex-end; text-align:right }
.n1k-g2tools { display:flex; align-items:center; gap:4px; flex-wrap:wrap }
.n1k-gviewport { position:relative; flex:1 1 0; min-height:0 }
.n1k-gsvg { display:block; width:100%; height:100%; overflow:visible }
.n1k-gnode { cursor:pointer }
.n1k-gnode:focus { outline:none }
.n1k-g2foot { display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; font-size:15px }
.n1k-zoom { display:flex; align-items:center; gap:4px; font-size:15px }
.n1k-zoom button { font-size:15px }
.n1k-zoom input { width:90px }
.n1k-zoompct { font-size:15px; min-width:42px; text-align:center }
.n1k-g2count { font-size:15px; color:#c8d8e8 }
.n1k-gpulse { animation:n1k-flow 5s linear infinite; pointer-events:none }
.n1k-gd-title { font-size:20px !important }
.n1k-gd, .n1k-gd p, .n1k-gd li, .n1k-gd button, .n1k-gd span { font-size:15px }
.n1k-gd-summary { white-space:pre-wrap; overflow-wrap:anywhere }
.n1k-gd-neighbors ul { max-height:240px; overflow:auto }
`;
