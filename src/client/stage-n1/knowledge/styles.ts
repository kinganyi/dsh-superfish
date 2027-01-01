/** Scoped to this page, including when mounted in the host's dark theme. */
export const knowledgeCss = `
.n1k-root {
  --ink:var(--sf-ink,#101B33); --muted:var(--sf-ink-2,var(--dsw-alias-label-secondary,var(--atelier-muted,#496370))); --teal:var(--sf-accent,#0956D6);
  --line:var(--sf-border,#B7CCF2); --foam:var(--sf-accent-soft,#E6F0FF);
  --page:var(--sf-bg,#F3F7FF); --base:var(--sf-surface,#FFFFFF);
  color-scheme:inherit; color:var(--ink); background:var(--page); position:relative;
  font:400 15px/22px var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));
  font-variant-numeric:tabular-nums; text-align:left; isolation:isolate;
  display:grid; grid-template-rows:auto minmax(0,1fr); width:100%; min-width:0;
  height:100%; max-height:100%; min-height:0;
  container:n1k / inline-size; overflow:auto; box-sizing:border-box;
}
.n1k-root *, .n1k-root *::after, .n1k-root *::before { box-sizing:border-box; scrollbar-color:var(--sf-border-strong,#96b2b5) transparent; scrollbar-width:thin }
.n1k-root :is(h1,h2,h3,h4,p,blockquote,ul,ol,pre) { margin:0; color:inherit; font-family:inherit }
.n1k-root :is(input,textarea,select,kbd,code), .n1k-root button:where(:not(.sf-subnav-tab)) { font:inherit; font-size:15px; color:inherit; accent-color:var(--sf-btn-primary-bg,var(--teal)) }
.n1k-root :is(input,textarea) { caret-color:var(--sf-btn-primary-bg,var(--teal)) }
.n1k-root ::selection { color:var(--sf-ink,#103537); background:var(--sf-zone-soft,#bfe8df) }
.n1k-root button:where(:not(.sf-subnav-tab)) {
  appearance:none; display:inline-flex; flex:none; gap:8px; align-items:center; justify-content:center;
  border:1px solid transparent; background:none; box-shadow:none; margin:0; border-radius:8px;
  padding:4px 12px; min-height:36px; cursor:pointer; line-height:22px; font-weight:500;
  white-space:nowrap; transition:background-color .16s, color .16s, border-color .16s;
}
.n1k-root button:where(:not(.sf-subnav-tab)):enabled:hover { background:var(--sf-surface-hover,var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.06))); color:var(--sf-ink,var(--dsw-alias-label-primary)) }
.n1k-root button:where(:not(.sf-subnav-tab)):disabled { opacity:.48; cursor:default }
.n1k-root button:where(:not(.sf-subnav-tab)):enabled:active { background:var(--sf-surface-hover,var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.06))) }
.n1k-root :is(button,a,summary,[tabindex]:not(input):not(textarea):not(select)):focus-visible { outline:2px solid var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--teal))); outline-offset:2px }
.n1k-root :is(button,a,summary):focus:not(:focus-visible) { outline:none }
.n1k-root :is(input:not([type=checkbox]):not([type=radio]):not([type=range]),textarea,select):is(:focus,:focus-visible) { outline:none; border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--teal))); box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.28)) }
.n1k-root .n1k-primary { color:var(--sf-btn-primary-fg,#ffffff); background:var(--sf-btn-primary-bg,#075c63); padding-inline:14px }
.n1k-root .n1k-primary:enabled:hover { color:var(--sf-btn-primary-fg,#ffffff); background:var(--sf-btn-primary-hover-bg,#054a50) }
.n1k-root .n1k-action, .n1k-root .n1k-wiki { color:var(--teal); font-weight:500 }
.n1k-root .n1k-danger { color:var(--sf-danger,#a32d24) }
.n1k-root button.n1k-danger:enabled:hover { color:var(--sf-danger,#8a211b); background:var(--sf-danger-soft,var(--base)) }
.n1k-root svg { flex:none; vertical-align:middle }
.n1k-line { display:flex; align-items:center; gap:8px; min-width:0 }
.n1k-grow { flex:1; min-width:0 }
.n1k-cut { display:block; min-width:0; text-overflow:ellipsis; overflow:hidden; white-space:nowrap }
.n1k-state { min-height:0; display:flex; align-items:center; justify-content:center; gap:12px; color:var(--muted); padding:16px; flex-wrap:wrap; font-size:15px }
.n1k-state button { border-color:var(--line); color:var(--teal) }
.n1k-top { gap:16px; flex-wrap:wrap }
.n1k-root .n1k-top h1 { font-size:24px; font-weight:600; line-height:32px; letter-spacing:0 }
.n1k-root .n1k-pending, .n1k-flag { border:1px solid var(--sf-warn-border,var(--line)); color:var(--sf-warn,#8a4b08); border-radius:8px; background:var(--sf-warn-soft,rgba(234,179,8,0.12)); padding-inline:8px; font-size:15px; white-space:nowrap }
.n1k-root .n1k-pending[aria-pressed=true], .n1k-root .n1k-pending:enabled:hover { color:var(--sf-ink,var(--ink)); background:var(--sf-warn-soft,rgba(234,179,8,0.2)); border-color:var(--sf-warn,var(--teal)) }
.n1k-search { display:flex; align-items:center; gap:8px; background:var(--page); border:1px solid var(--line); padding:0 12px; border-radius:8px; height:36px; margin-left:auto; width:min(36%,380px); color:var(--muted) }
.n1k-search:focus-within { outline:none; border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--teal))); box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.28)) }
.n1k-root .n1k-search input { height:100%; width:100%; min-width:0; padding:0; border:0; outline:none; background:none; color:var(--ink); box-shadow:none }
.n1k-root .n1k-search input:is(:focus,:focus-visible) { outline:none; box-shadow:none; border:0 }
.n1k-search input::placeholder { color:var(--sf-ink-2,var(--dsw-alias-label-secondary,var(--muted))); opacity:1 }
.n1k-search kbd { background:var(--base); border:1px solid var(--line); border-radius:4px; padding:0 4px }
.n1k-root .n1k-sections [aria-pressed=true] { color:var(--teal); background:var(--page); font-weight:600; border-color:var(--line); box-shadow:none }
.n1k-note { margin-left:auto; font-size:15px; color:var(--teal); font-weight:500 }

/* Both views occupy the same sheet; only the graph canvas changes aspect. */
.n1k-spread,.n1k-reader { display:grid; min-width:0; min-height:0; overflow:hidden; background:var(--page) }
.n1k-spread { grid-template-rows:minmax(0,1fr) auto }
.n1k-sea { position:relative; isolation:isolate; overflow:hidden; color:var(--n1k-g-ink,#101B33); background:var(--n1k-g-bg,#F3F7FF) }
.n1k-art-frame { z-index:0; box-shadow:0 0 50px 18px rgba(3,42,61,0.4) }
.n1k-art-frame .n1k-plane { z-index:2 }
.n1k-sea [data-side=knowledge] { color:var(--n1k-g-knowledge,#0956D6) }
.n1k-sea [data-side=memory] { color:var(--n1k-g-memory,#0B6E83) }
.n1k-sea button:focus-visible { outline-color:#ffffff }
.n1k-root .n1k-name { display:grid; gap:4px; justify-items:inherit; text-align:inherit; color:inherit; text-shadow:0 2px 5px rgba(0,18,30,0.6); pointer-events:auto; padding:4px 8px; max-width:100% }
.n1k-root .n1k-name strong { font-size:18px; font-weight:600; line-height:24px; color:var(--n1k-g-strong,#101B33) }
.n1k-root .n1k-name span { color:var(--n1k-g-sub,#34476B); font-size:15px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
.n1k-root .n1k-name:enabled:hover { background:var(--n1k-g-hover,#E0ECFF); color:var(--n1k-g-strong,#101B33) }
.n1k-noPoints { color:var(--n1k-g-strong,#101B33); background:var(--n1k-g-note-bg,#FFFFFF); padding:8px 12px; border-radius:8px }
.n1k-root .n1k-lens button { color:var(--n1k-g-tool-ink,#101B33); min-height:32px; min-width:44px; border-radius:8px; padding:4px 8px; font-size:15px }
.n1k-root .n1k-lens [aria-pressed=true] { background:var(--n1k-g-accent,#0956D6); color:var(--n1k-g-accent-ink,#FFFFFF); font-weight:600 }
.n1k-root [data-side=knowledge] .n1k-lens [aria-pressed=true] { background:var(--n1k-g-knowledge,#0956D6); color:var(--n1k-g-accent-ink,#FFFFFF) }
.n1k-root [data-side=memory] .n1k-lens [aria-pressed=true] { background:var(--n1k-g-memory,#0B6E83); color:var(--n1k-g-accent-ink,#FFFFFF) }
.n1k-root .n1k-lens button[aria-pressed=false]:hover,.n1k-root .n1k-labels:hover { color:var(--n1k-g-strong,#101B33); background:var(--n1k-g-hover,#E0ECFF) }
.n1k-plane { position:absolute; inset:0 }
.n1k-links { position:absolute; inset:0; width:100%; height:100%; overflow:visible; pointer-events:none; fill:none }
.n1k-current { animation:n1k-flow 5s linear infinite }
@keyframes n1k-flow { to { stroke-dashoffset:-90 } }
/* SVG graph nodes are native <g transform="translate(x y)"> groups: never apply HTML absolute/grid/width rules to them. */
.n1k-root .n1k-gsvg .n1k-gnode { cursor:pointer }
.n1k-root .n1k-gsvg .n1k-gnode:hover { filter:brightness(1.15) }

.n1k-compare { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); max-height:120px; overflow:auto; background:var(--page) }
.n1k-leaf { position:relative; padding:8px 12px; min-width:0; display:grid; grid-template-rows:auto minmax(0,40px) auto; gap:4px; background:linear-gradient(108deg,var(--sf-accent-soft,var(--foam)),transparent 55%) }
.n1k-leaf + .n1k-leaf { border-left:1px solid var(--line) }
.n1k-mark { display:grid; place-items:center; flex:none; width:32px; height:32px; background:var(--sf-warn-soft,var(--foam)); color:var(--sf-warn,var(--teal)); border-radius:8px }
.n1k-root .n1k-leafTitle { display:block; font-size:16px; font-weight:600; text-align:left; padding:0 4px; flex:0 1 auto }
.n1k-leaf .n1k-action { margin-left:auto }
.n1k-preview { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; max-height:40px; overflow:hidden; overflow-wrap:anywhere; font-size:15px; line-height:20px }
.n1k-meta { min-height:32px; color:var(--muted); font-size:15px }
.n1k-meta .n1k-cut { flex:1 }
.n1k-empty { display:flex; flex-wrap:wrap; align-items:center; align-content:center; gap:8px; padding-block:24px; color:var(--muted) }
.n1k-empty strong { color:var(--ink); font-size:18px }
.n1k-empty button { color:var(--teal); margin-left:auto }

.n1k-reader { grid-template-columns:clamp(300px,26cqw,384px) minmax(0,1fr); grid-template-rows:minmax(0,1fr) }
.n1k-directory,.n1k-document { display:flex; flex-direction:column; min-height:0; min-width:0 }
.n1k-directory { background:var(--page); border-right:1px solid var(--line) }
.n1k-sections { padding:12px; gap:4px; background:var(--base) }
.n1k-root .n1k-sections button { flex:1; padding-inline:4px }
.n1k-filter { padding:12px 16px; border-block:1px solid var(--line); font-size:15px; color:var(--muted) }
.n1k-filter select { padding:4px 8px; background:var(--page); border-radius:8px; border:1px solid var(--line); cursor:pointer; text-overflow:ellipsis }
.n1k-rows,.n1k-scroll { flex:1; overflow:auto; overscroll-behavior:contain; min-height:0 }
.n1k-rows { padding:8px }
.n1k-root .n1k-entry { display:flex; width:100%; gap:12px; padding:12px; min-height:64px; text-align:left; color:var(--muted) }
.n1k-entry strong { color:var(--ink); margin-bottom:4px; font-size:16px; font-weight:600 }
.n1k-entry[aria-pressed=true] { background:var(--foam); color:var(--teal); border-color:var(--line) }
.n1k-entry[aria-pressed=true] strong { color:var(--teal) }
.n1k-tools { padding:8px 16px; background:var(--base); border-bottom:1px solid var(--line); flex-wrap:wrap }
.n1k-prose { padding:24px clamp(24px,4cqw,64px); max-width:980px; margin:auto; overflow-wrap:anywhere; user-select:text; font-size:15px }
.n1k-root .n1k-prose h2 { font:600 18px/26px var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); color:var(--sf-ink,var(--dsw-alias-label-primary,var(--ink))) }
.n1k-tags { flex-wrap:wrap; margin:12px 0 16px; font-size:15px; color:var(--muted) }
.n1k-tags span:not(:first-child) { padding:4px 8px; border-radius:8px; color:var(--teal); background:var(--foam) }
.n1k-tags time { margin-left:auto }
.n1k-body { font-size:15px; line-height:1.6 }
.n1k-root .n1k-body :is(h3,h4) { font-size:18px; font-weight:600; margin-block:24px 8px; color:var(--ink) }
.n1k-root .n1k-body h4 { font-size:16px }
.n1k-root .n1k-body :is(pre,p,blockquote,ol,ul) { margin-block:12px; font-size:15px; white-space:pre-wrap }
.n1k-root .n1k-body :is(ol,ul) { padding-inline-start:24px; list-style:revert }
.n1k-root .n1k-body li { display:list-item; font-size:15px }
.n1k-root .n1k-body :is(pre,code) { font:15px/24px var(--sf-font-mono,monospace); background:var(--sf-code-well,var(--base)); color:var(--ink); padding:4px 8px; border-radius:4px }
.n1k-root .n1k-body :is(blockquote,pre) { background:var(--base); padding:12px 16px; color:var(--ink); border-radius:8px }
.n1k-body mark { color:var(--sf-ink,var(--ink)); background:var(--sf-warn-soft,rgba(234,179,8,0.25)) }
.n1k-root .n1k-wiki { display:inline; padding:0 4px; font-size:15px; min-height:0; text-decoration:underline; text-underline-offset:4px; white-space:normal; line-height:inherit }
.n1k-related { margin-top:24px; display:flex; gap:8px; flex-wrap:wrap }
.n1k-root .n1k-related button { color:var(--teal); border:1px solid var(--line); white-space:normal; max-width:100%; text-align:left; overflow-wrap:anywhere }
.n1k-root .n1k-history { margin-top:16px; font-size:15px; color:var(--muted); white-space:pre-wrap }
.n1k-foot { flex:none; padding:8px 16px; background:var(--page); color:var(--muted); font-size:15px; border-top:1px solid var(--line) }
.n1k-foot:empty { display:none }
.n1k-foot p { overflow-wrap:anywhere; max-height:12vh; overflow:auto }
.n1k-source { padding:4px 0 0 8px; gap:12px; user-select:text }
.n1k-root textarea { display:block; resize:none; width:100%; min-height:0; padding:12px 16px; background:var(--page); border:1px solid var(--line); border-radius:8px; color:var(--ink); font-size:15px; line-height:24px }
.n1k-root .n1k-editor { flex:1; margin:16px; width:calc(100% - 32px) }
.n1k-foot textarea { height:clamp(88px,14vh,160px); margin-block:8px }
@container n1k (max-width:850px) {
  .n1k-root .n1k-lens button { min-width:36px; padding:4px 8px }
  .n1k-flag { padding-inline:8px }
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
  .n1k-plane { inset:0 }
  .n1k-root .n1k-name strong { font-size:16px }
  .n1k-root .n1k-lens button { min-width:40px; padding:4px }
}
/* 3.0 W2K 知识记忆三平级视图 */
.n1k-reader { grid-template-columns:250px minmax(240px,300px) minmax(0,1fr); }
.n1k-vault-col { display:flex; flex-direction:column; min-height:0; min-width:0; background:var(--base); border-right:1px solid var(--line); overflow:hidden; }
.n1k-locknote { color:var(--sf-danger,#a32d24); background:var(--sf-danger-soft,var(--base)); border:1px solid var(--sf-danger-border,var(--line)); border-radius:8px; padding:4px 8px; font-size:15px; }
.n1k-vault { display:flex; flex-direction:column; min-height:0; flex:1; overflow:hidden; }
.n1k-vault-head { padding:8px 8px 4px; border-bottom:1px solid var(--line); }
.n1k-vault-actions { display:flex; gap:4px; }
.n1k-vault-actions button { flex:1; font-size:15px; border:1px solid var(--line); color:var(--teal); padding:4px 8px; }
.n1k-vault-scroll { flex:1; min-height:0; overflow:auto; padding:8px; }
.n1k-vcats { display:flex; flex-wrap:wrap; gap:4px; padding:4px 0; }
.n1k-vcats button { border:1px solid var(--line); border-radius:8px; padding:4px 8px; min-height:32px; font-size:15px; }
.n1k-vcats button[aria-pressed=true] { background:var(--foam); color:var(--teal); border-color:var(--line); font-weight:600; }
.n1k-vfilters { display:grid; gap:8px; padding:4px 0 8px; }
.n1k-vfilters label { display:flex; align-items:center; gap:8px; color:var(--muted); font-size:15px; }
.n1k-vfilters select { flex:1; min-width:0; border:1px solid var(--line); border-radius:8px; background:var(--page); padding:4px 8px; font-size:15px; color:var(--ink); }
.n1k-vtree { list-style:none; margin:0; padding:0; }
.n1k-trow { display:flex; align-items:center; gap:4px; }
.n1k-twist { min-height:32px; min-width:32px; padding:0; border:none; font-size:15px; }
.n1k-tname { flex:1; justify-content:space-between; text-align:left; font-size:15px; padding:4px 8px; }
.n1k-tname[aria-pressed=true] { background:var(--foam); color:var(--teal); font-weight:600; }
.n1k-tcount { color:var(--muted); font-size:15px; }
.n1k-tchildren { margin-left:16px; border-left:1px dashed var(--line); padding-left:4px; }
.n1k-vroot { display:block; width:100%; text-align:left; font-size:15px; }
.n1k-gov { border-top:1px solid var(--line); background:var(--base); flex:none; }
.n1k-gov > button { width:100%; justify-content:space-between; font-size:15px; }
.n1k-gov-body { padding:0 8px 8px; max-height:40vh; overflow:auto; }
.n1k-gov-tabs { display:flex; gap:4px; flex-wrap:wrap; margin:4px 0; }
.n1k-gov-tabs button { font-size:15px; border:1px solid var(--line); border-radius:8px; padding:4px 8px; }
.n1k-gov-tabs button[aria-pressed=true] { background:var(--foam); color:var(--teal); }
.n1k-gov-panel { font-size:15px; display:grid; gap:8px; }
.n1k-gov-note { font-size:15px; color:var(--muted); margin:0; }
.n1k-gov-row { border:1px solid var(--line); border-radius:8px; padding:8px; display:grid; gap:4px; font-size:15px; }
.n1k-gov-row .n1k-line { flex-wrap:wrap; }
.n1k-vcreate { padding:8px 12px; border-bottom:1px solid var(--line); display:grid; gap:8px; font-size:15px; }
.n1k-vcreate label { display:grid; gap:4px; font-size:15px; }
.n1k-vcreate input, .n1k-vcreate textarea { width:100%; font-size:15px; outline:none; background:var(--page); border:1px solid var(--line); border-radius:8px; color:var(--ink); padding:6px 12px; }
.n1k-vcreate input:focus, .n1k-vcreate textarea:focus { outline:none; border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--teal))); box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.28)); }
.n1k-corpus { margin:0 16px 16px; display:grid; grid-template-columns:250px minmax(320px,380px) minmax(0,1fr); gap:12px; min-height:560px; height:100%; min-width:0; overflow:hidden; }
.n1k-corpus > * { min-width:0; min-height:0; }
.n1k-cfilters { display:flex; flex-direction:column; gap:8px; padding:12px; overflow:auto; background:var(--page); border:1px solid var(--line); border-radius:12px; font-size:15px; }
.n1k-cfilters h2 { font-size:18px; font-weight:600; }
.n1k-csearch { display:flex; gap:4px; flex-wrap:wrap; }
.n1k-csearch input { flex:1; min-width:0; border:1px solid var(--line); border-radius:8px; padding:6px 12px; font-size:15px; background:var(--page); color:var(--ink); outline:none; }
.n1k-csearch input:focus { outline:none; border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--teal))); box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.28)); }
.n1k-cfield { display:grid; gap:4px; font-size:15px; font-weight:500; }
.n1k-cfield select { border:1px solid var(--line); border-radius:8px; background:var(--page); padding:4px 8px; font-size:15px; font-weight:400; color:var(--ink); outline:none; min-height:36px; }
.n1k-cfield select:focus { outline:none; border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--teal))); box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.28)); }
.n1k-ccheck { display:flex; align-items:center; gap:8px; font-size:15px; }
.n1k-cvolumes { font-size:15px; }
.n1k-cmid { display:flex; flex-direction:column; min-height:0; background:var(--page); border:1px solid var(--line); border-radius:12px; overflow:hidden; }
.n1k-cmidhead { padding:8px 12px 0; font-weight:600; }
.n1k-clist { flex:1; min-height:0; overflow:auto; padding:8px; display:grid; gap:8px; align-content:start; grid-auto-rows:max-content; }
.n1k-ccard { border:1px solid var(--line); border-radius:12px; padding:12px; font-size:15px; background:var(--page); display:grid; gap:4px; min-height:fit-content; }
.n1k-ctitle { display:grid; justify-items:start; text-align:left; gap:4px; font-size:15px; }
.n1k-ctitle[aria-pressed=true] { background:var(--foam); }
.n1k-cbadge { font-size:15px; color:var(--sf-warn,#805000); }
.n1k-cmeta { font-size:15px; color:var(--muted); }
.n1k-chit { display:flex; gap:8px; width:100%; text-align:left; font-size:15px; border-top:1px dashed var(--line); padding-top:4px; white-space:normal; }
.n1k-crole { font-size:15px; color:var(--teal); font-weight:600; }
.n1k-cwarn { display:flex; gap:8px; align-items:center; font-size:15px; background:var(--sf-warn-soft,var(--base)); color:var(--sf-ink,var(--ink)); padding:8px; }
.n1k-cnote { font-size:15px; color:var(--muted); margin:0; }
.n1k-cright { display:flex; min-height:0; }
.n1k-cright > * { flex:1; }
.n1k-creader { display:flex; flex-direction:column; min-height:0; background:var(--page); border:1px solid var(--line); border-radius:12px; overflow:hidden; }
.n1k-chead { padding:12px; border-bottom:1px solid var(--line); font-size:15px; }
.n1k-chead .n1k-line { flex-wrap:wrap; }
.n1k-cscroll { flex:1; min-height:0; overflow:auto; padding:12px; display:flex; flex-direction:column; gap:8px; }
.n1k-cseg { border:1px solid var(--line); border-radius:8px; padding:12px; font-size:15px; }
.n1k-cseg p { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; margin:4px 0 0; }
.n1k-ctoolrow { display:flex; align-items:center; gap:8px; width:100%; text-align:left; font-size:15px; }
.n1k-ctooltext { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; background:var(--base); color:var(--ink); padding:8px; border-radius:8px; margin:4px 0 0; }
.n1k-cactions { justify-content:flex-end; }
.n1k-cform { display:grid; gap:8px; border-top:1px solid var(--line); margin-top:8px; padding-top:8px; font-size:15px; }
.n1k-cform label { display:grid; gap:4px; font-size:15px; }
.n1k-cform input, .n1k-cform textarea { width:100%; font-size:15px; background:var(--page); border:1px solid var(--line); border-radius:8px; color:var(--ink); padding:6px 12px; outline:none; }
.n1k-cform input:focus, .n1k-cform textarea:focus { outline:none; border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--teal))); box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.28)); }
.n1k-corpus-empty { display:grid; place-items:center; height:100%; min-height:200px; color:var(--muted); font-size:15px; border:1px dashed var(--line); border-radius:12px; padding:24px; text-align:center; }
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
.n1k-gnode:focus-visible { outline:2px solid currentColor; outline-offset:2px }
.n1k-gsvg [data-graph-caption] rect { fill:var(--n1k-g-label-bg,#FFFFFF); stroke:currentColor }
.n1k-gsvg [data-graph-caption] text { fill:var(--n1k-g-label-fg,#101B33); pointer-events:none }
.n1k-root .n1k-ccard { background:var(--page) }
.n1k-g2foot { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:nowrap; font-size:15px; background:var(--n1k-g-foot-bg,#EAF1FF); border-radius:8px; padding:4px 12px; margin:0 8px; color:var(--n1k-g-foot-ink,#101B33) }
.n1k-zoom { display:flex; align-items:center; gap:8px; font-size:15px; color:var(--n1k-g-tool-ink,#101B33) }
.n1k-zoom input { width:88px }
.n1k-zoompct { font-size:15px; min-width:44px; text-align:center }
.n1k-g2count { font-size:15px; color:var(--n1k-g-foot-ink,#101B33) }
.n1k-gpulse { animation:n1k-flow 5s linear infinite; pointer-events:none }
.n1k-gd-title { font-size:18px; font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); font-weight:600 }
.n1k-gd, .n1k-gd p, .n1k-gd li, .n1k-gd button, .n1k-gd span { font-size:15px }
.n1k-gd-summary { white-space:pre-wrap; overflow-wrap:anywhere }
.n1k-gd-neighbors ul { max-height:240px; overflow:auto }
.n1k-editbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 16px; border-bottom:1px solid var(--line); background:var(--base); font-size:15px; }
.n1k-savechip { font-size:15px; font-weight:600; padding:4px 8px; border-radius:8px; border:1px solid var(--line); background:var(--page); color:var(--ink); }
.n1k-savechip[data-state=dirty] { color:var(--sf-warn,#805000); border-color:var(--sf-warn-border,var(--line)); background:var(--sf-warn-soft,var(--base)); }
.n1k-savechip[data-state=saved] { color:var(--sf-ok,#0b6b4f); border-color:var(--line); background:var(--sf-ok-soft,var(--base)); }
.n1k-savechip[data-state=error], .n1k-savechip[data-state=conflict] { color:var(--sf-danger,#a32d24); border-color:var(--sf-danger-border,var(--line)); background:var(--sf-danger-soft,var(--base)); }
.n1k-autosave { display:flex; align-items:center; gap:8px; font-size:15px; }
.n1k-sourceview { white-space:pre-wrap; word-break:break-word; margin:0; padding:24px; font:15px/24px var(--sf-font-mono,monospace); color:var(--ink); }
.n1k-sourceview mark { background:var(--sf-warn-soft,rgba(234,179,8,0.25)); color:var(--sf-ink,var(--ink)); display:inline-block; width:100%; }
.n1k-treeactions { display:flex; gap:4px; padding:0 8px 4px; }
.n1k-treeactions button { font-size:15px; }
.n1k-chain { display:flex; gap:12px; flex-wrap:wrap; align-items:center; margin-top:12px; padding:8px 12px; border:1px solid var(--line); border-radius:8px; font-size:15px; color:var(--muted); }
.n1k-chain button { font-size:15px; }

.n1k-header .n1k-top { flex:0 1 auto; gap:12px; justify-content:end; flex-wrap:nowrap; min-width:0 }
.n1k-root .n1k-top h1 { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(100%) }
.n1k-root .sf-subnav-tab:disabled { opacity:.48; cursor:default }
.n1k-root .n1k-top .n1k-search { height:36px; margin:0; border:0; border-radius:8px; background:var(--base); width:min(26cqw,310px) }
.n1k-root .n1k-top .n1k-search:focus-within { box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.28)) }
.n1k-root .n1k-search kbd { background:var(--page) }
.n1k-root .n1k-search input::placeholder { color:var(--muted) }
.n1k-header .n1k-note { position:absolute; top:60px; right:20px; z-index:20; border:1px solid var(--line); padding:8px 12px; background:var(--page); box-shadow:var(--sf-shadow-md,0 10px 26px rgba(0,29,53,0.24)); border-radius:8px; max-width:90% }
.n1k-cred-safe { overflow:auto; padding:16px }
.n1k-root .n1k-corpus { margin:0; height:100%; min-height:0; gap:0; background:var(--page) }
.n1k-root .n1k-reader,.n1k-root .n1k-corpus { grid-template-columns:clamp(220px,21cqw,304px) clamp(244px,24cqw,364px) minmax(0,1fr); grid-template-rows:minmax(0,1fr) }
.n1k-root :is(.n1k-cfilters,.n1k-vault-col,.n1k-cmid,.n1k-directory,.n1k-creader) { min-width:0; min-height:0; border-radius:0; border:none; border-right:1px solid var(--line); background:var(--page) }
.n1k-root :is(.n1k-vault-col,.n1k-cfilters,.n1k-editbar,.n1k-tools,.n1k-gov,.n1k-sections,.n1k-foot,.n1k-ctooltext) { background:var(--base) }
.n1k-root :is(.n1k-reader,.n1k-corpus) :is(select,input,textarea) { background:var(--page); border-color:var(--line); color:var(--ink); min-width:0 }
.n1k-root :is(.n1k-reader,.n1k-corpus) [aria-pressed=true] { border-color:transparent; box-shadow:inset 3px 0 var(--teal); color:var(--teal); border-radius:0; background:var(--foam) }
.n1k-root .n1k-reader .n1k-entry[aria-pressed=true] strong,.n1k-root .n1k-tags span:not(:first-child) { color:var(--teal) }
.n1k-root .n1k-sections { padding:8px 4px }
.n1k-root .n1k-sections button { white-space:normal; padding-inline:4px }
.n1k-root .n1k-prose h2,.n1k-root .n1k-body :is(h3,h4) { color:var(--ink); font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); font-weight:600 }
.n1k-root .n1k-body :is(blockquote,code,pre) { background:var(--base); color:var(--ink); overflow:auto }
.n1k-root .n1k-cseg { border:none; border-bottom:1px solid var(--line); border-radius:0; padding:12px; line-height:1.6 }
.n1k-root .n1k-cwarn { color:var(--sf-ink,var(--ink)) }
@container n1k (max-width:940px) {
 .n1k-header { overflow-x:auto; gap:4px }
 .n1k-header .n1k-top { flex:1 1 auto; min-width:120px; justify-content:end; overflow:auto }
 .n1k-root .n1k-top .n1k-search { flex:1; min-width:120px }
}
@container n1k (max-width:875px) {
 .n1k-root .n1k-reader,.n1k-root .n1k-corpus { grid-template-columns:minmax(0,1fr); grid-template-rows:auto auto auto; overflow:auto }
 .n1k-root .n1k-vault-col,.n1k-root .n1k-cfilters { max-height:280px; min-height:200px }
 .n1k-root .n1k-directory,.n1k-root .n1k-cmid { height:300px }
 .n1k-root .n1k-document,.n1k-root .n1k-cright { height:75dvh; min-height:400px }
}
.n1k-root .n1k-corpus-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; border:0; gap:20px; background:var(--page); overflow:auto }
.n1k-root .n1k-corpus-empty p { max-width:32em; line-height:1.6; margin:0 }
.n1k-root .n1k-corpus-empty button { display:inline-flex; flex-direction:column; align-items:center; justify-content:center; border:1px solid var(--line); background:var(--page); border-radius:12px; padding:24px; gap:12px; color:var(--ink); font:500 15px/22px var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); max-width:100%; white-space:normal }
.n1k-corpus-empty .folio-object { width:min(28cqw,240px,32vh)!important; filter:drop-shadow(0 8px 8px rgba(34,36,45,0.18)) }
.n1k-root .n1k-corpus-empty button:hover strong { text-decoration:underline; text-underline-offset:4px }
.n1k-root .n1k-cred-safe { display:flex; flex-direction:column; min-height:0; padding:0; background:var(--page) }
.n1k-cred-safe .sf-library { flex:1; min-height:360px }
.n1k-cred-safe .sf-library .sfl-body { border:none; border-radius:0; background:transparent }
.n1k-cred-safe .sf-library .sfl-index { background:var(--base) }
.n1k-cred-safe .sfl-lock { display:flex; gap:8px; flex-wrap:wrap; align-items:center; justify-content:center; padding:12px 4px 0 }
.n1k-cred-safe .sfl-lock strong { font:600 18px/26px var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); color:var(--ink) }
.n1k-cred-safe .sfl-entry[aria-current=true] { box-shadow:inset 3px 0 var(--teal); border-radius:0; background:var(--foam) }
@media(max-height:560px){ .n1k-cred-safe .sfl-lock { display:none } }

.n1k-root :is(.n1k-reader,.n1k-corpus) { grid-template-columns:clamp(264px,30cqw,375px) minmax(0,1fr); grid-template-rows:minmax(0,1fr); overflow:hidden }
.n1k-root .reading-index { min-width:0; min-height:0; display:flex; flex-direction:column; overflow:hidden; background:var(--base); border-right:1px solid var(--line) }
.n1k-root .reading-index [hidden],.atelier-fly [hidden] { display:none!important }
.n1k-root .reading-index>:is(aside,.n1k-cmid,.n1k-vault-col) { height:auto; max-height:none; min-height:0; flex:1; border:none }
.n1k-root :is(.n1k-document,.n1k-cright) { height:auto; min-height:0 }
.n1k-root .n1k-reader > .n1k-document { align-self:stretch; min-height:0 }
.n1k-root .reading-modes { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 12px; border-bottom:1px solid var(--line) }
.reading-modes strong,.n1k-root .reading-modes strong { font:600 16px/24px var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)) }
.n1k-root .reading-modes button { font-size:15px; color:var(--teal) }
.n1k-root .reading-modes button:last-child { background:var(--page); border:1px solid var(--line) }
.n1k-root .n1k-reader .n1k-tools { padding:8px 12px; background:var(--page); gap:8px; flex-wrap:wrap; overflow:visible; position:relative; z-index:4; border-bottom:1px solid var(--line) }
.n1k-reader .n1k-document { background:var(--page) }
.n1k-document .n1k-prose { width:min(100%,54em); margin-inline:auto; padding-inline:24px }
.n1k-document .n1k-body { line-height:1.6; letter-spacing:0 }
.related-fold { margin:16px 0; border-block:1px solid var(--line); padding-block:12px }
.related-fold summary { cursor:pointer; color:var(--teal); font-size:15px }
.n1k-root .n1k-related button { border:0; padding:4px 8px; background:none }
.atelier-fly { position:relative }
.atelier-actions { position:absolute; right:0; top:100%; min-width:min(235px,60vw); max-height:min(63vh,515px); overflow:auto; padding:8px; background:var(--page); color:var(--ink); box-shadow:var(--sf-shadow-md,0 8px 25px rgba(16,41,52,0.16)); border:1px solid var(--line); border-radius:8px; text-align:left }
.atelier-actions strong { display:block; color:var(--muted); font-size:15px; font-weight:500; padding:8px }
.atelier-actions strong:not(:first-child) { border-top:1px solid var(--line); margin-top:4px }
.n1k-root .atelier-actions button { display:flex; width:100%; justify-content:start!important; text-align:left; padding:8px 12px!important; border:none!important; background:none!important; color:var(--ink)!important; font:500 15px/22px var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif))!important }
.n1k-root .atelier-actions button:hover { background:var(--foam)!important; color:var(--teal)!important }
.reading-extra>div { display:contents!important }
.n1k-root .transcripts .n1k-csearch { display:flex; align-items:center; gap:4px; padding:8px; background:var(--page); border-bottom:1px solid var(--line) }
.n1k-root .n1k-csearch input { flex:1; min-width:0; padding:6px 12px; background:var(--base) }
.n1k-root .transcripts .n1k-cfilters { padding:0 16px 16px; gap:12px; background:var(--page) }
.n1k-root .transcripts .n1k-cfield { display:grid; grid-template-columns:72px minmax(0,1fr); align-items:center; font-weight:400; gap:8px }
.n1k-root .transcripts select { width:100%; min-height:36px; padding:4px 8px }
.n1k-root .transcripts .n1k-ccheck { display:flex; align-items:center; gap:8px; cursor:pointer }
.transcripts .n1k-ccheck input { width:16px; height:16px; flex:none }
.n1k-root .transcripts .n1k-cmidhead { padding:12px 16px; color:var(--muted); border-bottom:1px solid var(--line) }
@container n1k (max-width:660px){
 .n1k-root :is(.n1k-reader,.n1k-corpus) { grid-template-columns:1fr; grid-template-rows:285px minmax(460px,1fr); overflow:auto }
 .n1k-root .reading-index { border-bottom:1px solid var(--line) }
}


.n1k-root .n1k-document .n1k-foot { padding:12px 16px; display:grid; gap:8px }
.n1k-root .n1k-document .n1k-foot:empty { display:none }
.n1k-root .n1k-history { margin:12px 0 24px; overflow-wrap:anywhere }
.n1k-document .n1k-source { padding:0 0 0 8px; line-height:1.6 }
.n1k-document .n1k-source svg { vertical-align:text-bottom; margin-right:4px }
.n1k-document .n1k-prov { padding:16px 24px 24px }
.n1k-prov-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding-bottom:12px; margin-bottom:12px; border-bottom:1px solid var(--line) }
.n1k-prov-head strong { font-size:18px; line-height:26px; font-weight:600; overflow-wrap:anywhere }
.n1k-prov-state { font-size:15px; color:var(--muted); line-height:1.7; margin:8px 0 }
.n1k-prov-list { list-style:none; margin:0; padding:0; display:grid; gap:10px }
.n1k-prov-item { border:1px solid var(--line); border-radius:8px; padding:12px; background:var(--base); display:grid; gap:6px }
.n1k-prov-meta { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; min-width:0; font-size:15px }
.n1k-prov-rel { color:var(--teal); font-size:15px; font-weight:600; white-space:nowrap }
.n1k-prov-itemtitle { font-size:16px; line-height:24px; font-weight:600; color:var(--ink); overflow-wrap:anywhere }
.n1k-prov-excerpt { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; line-height:1.65; color:var(--ink); margin:0 }
.n1k-prov-lines { display:grid; gap:8px }
.n1k-prov-line { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; line-height:1.7; color:var(--ink); margin:0 }
.n1k-root .n1k-vault { background:var(--page); min-height:160px }
.n1k-root .shelf-nav { flex:1; min-height:0; overflow:auto; scrollbar-gutter:stable; padding:8px 16px 20px }
.n1k-root .shelf-nav header,.n1k-root .n1k-vault footer { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 0 }
.n1k-root .shelf-nav header strong { font:600 16px/24px var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)) }
.n1k-root .shelf-nav header button { color:var(--teal); font-size:15px }
.n1k-root .shelf-types { display:grid; gap:4px }
.n1k-root .shelf-types button,.n1k-root .shelf-tree .n1k-tname,.n1k-root .shelf-tree .n1k-vroot { display:flex; justify-content:space-between; align-items:center; text-align:left; padding:8px 12px; min-height:36px }
.n1k-root .shelf-types button span { font-variant-numeric:tabular-nums; color:var(--muted) }
.n1k-root .shelf-conditions { padding:12px 4px; margin:12px 0 8px; border-block:1px solid var(--line) }
.n1k-root .shelf-conditions summary { cursor:pointer; color:var(--teal); font-size:15px }
.n1k-root .shelf-conditions .n1k-vfilters { display:grid; gap:12px; margin-block:12px 4px }
.n1k-root .shelf-conditions label { display:grid; grid-template-columns:64px minmax(0,1fr); align-items:center; gap:8px }
.n1k-root .shelf-conditions select { min-height:36px }
.n1k-root .n1k-vault footer { border-top:1px solid var(--line); padding:12px; justify-content:space-between; flex-wrap:wrap }
.n1k-root .n1k-vault footer button { color:var(--teal) }
.n1k-root .n1k-vault-col { overflow:auto }
.n1k-root .n1k-vtree li { padding-block:4px }
.n1k-root .n1k-g2pane svg.n1k-gsvg:focus { outline:none; box-shadow:none }
.n1k-root .n1k-g2pane .n1k-gnode:focus:not(:focus-visible) { outline:none }
.n1k-root .n1k-g2pane .n1k-gnode:focus-visible { outline:2px solid currentColor; outline-offset:2px }

/* Bridge: let shared sf-btn variants win over the .n1k-root bare button reset. */
.n1k-root .sf-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; background:var(--sf-surface,var(--page)); color:var(--sf-ink,var(--ink)); border:none; box-shadow:inset 0 0 0 1px var(--sf-border,var(--line)); min-height:36px; padding:6px 14px; border-radius:8px; font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); font-size:15px; line-height:22px; font-weight:500; white-space:nowrap }
.n1k-root .sf-btn svg { display:block; flex:none }
.n1k-root .sf-btn:hover:not(:disabled) { background:var(--sf-surface-hover,var(--base)); color:var(--sf-ink,var(--ink)) }
.n1k-root .sf-btn:disabled { opacity:.48; cursor:not-allowed }
.n1k-root .sf-btn.sf-btn-sm { min-height:32px; padding:4px 10px; font-size:15px; line-height:22px }
.n1k-root .sf-btn.sf-btn-primary { background:var(--sf-btn-primary-bg,#075c63); color:var(--sf-btn-primary-fg,#ffffff); box-shadow:none; font-weight:600 }
.n1k-root .sf-btn.sf-btn-primary:hover:not(:disabled) { background:var(--sf-btn-primary-hover-bg,#054a50); color:var(--sf-btn-primary-fg,#ffffff) }
.n1k-root .sf-btn.sf-btn-ghost { background:transparent; box-shadow:none; color:var(--sf-ink-2,var(--muted)) }
.n1k-root .sf-btn.sf-btn-danger { color:var(--sf-danger,#b42318); background:var(--sf-danger-soft,var(--page)); box-shadow:inset 0 0 0 1px var(--sf-danger-border,var(--line)); }
.n1k-root .sf-btn:focus:not(:focus-visible) { outline:none; box-shadow:inset 0 0 0 1px var(--sf-border,var(--line)) }
.n1k-root .sf-btn.sf-btn-primary:focus:not(:focus-visible) { box-shadow:none }

/* ---- W4 R4-4：晴海高饱和明亮书房皮肤（只作用于本页根容器及其后代，不改宿主全局 token） ---- */
.n1k-root {
  --sea-bg:#F3F7FF; --sea-surface:#FFFFFF; --sea-sidebar:#EAF1FF; --sea-border:#B7CCF2; --sea-hairline:#DCE8FB;
  --sea-ink:#101B33; --sea-ink2:#34476B; --sea-ink3:#4E628A; --sea-accent:#0956D6; --sea-accent-fill:#0B63F6; --sea-selected:#E6F0FF;
  --ink:var(--sea-ink); --muted:var(--sea-ink2); --teal:var(--sea-accent); --line:var(--sea-border); --foam:var(--sea-selected);
  --page:var(--sea-surface); --base:var(--sea-sidebar);
  --sf-bg:var(--sea-bg); --sf-surface:var(--sea-surface); --sf-sidebar:var(--sea-sidebar);
  --sf-surface-subtle:var(--sea-sidebar); --sf-surface-hover:#E0ECFF; --sf-surface-well:#F5F8FF; --sf-code-well:#EEF4FF;
  --sf-border:var(--sea-border); --sf-border-strong:#7FA3E8; --sf-hairline:var(--sea-hairline);
  --sf-ink:var(--sea-ink); --sf-ink-2:var(--sea-ink2); --sf-ink-3:var(--sea-ink3); --sf-ink-inv:#FFFFFF;
  --sf-accent:var(--sea-accent); --sf-accent-soft:var(--sea-selected); --sf-accent-border:#9DBDF7;
  --sf-focus-ring:var(--sea-accent); --sf-focus-halo:rgba(11, 99, 246, 0.30);
  --sf-btn-primary-bg:var(--sea-accent-fill); --sf-btn-primary-fg:#FFFFFF; --sf-btn-primary-hover-bg:#004FDB;
  --sf-ok:#067A4F; --sf-ok-soft:#E4FBF1; --sf-ok-border:#7CE3B8;
  --sf-warn:#9A5B00; --sf-warn-soft:#FFF6DC; --sf-warn-border:#FCD77F;
  --sf-danger:#C52217; --sf-danger-soft:#FEECEB; --sf-danger-border:#FDA29B;
  background:#F3F7FF;
}
.n1k-root :is(.n1k-spread,.n1k-reader,.n1k-corpus) { background:#F3F7FF }
.n1k-root :is(.n1k-vault-col,.n1k-cfilters,.n1k-sections,.n1k-vault) { background:#EAF1FF }
.n1k-root :is(.n1k-tools,.n1k-editbar,.n1k-gov,.n1k-foot,.n1k-ctooltext) { background:#F5F8FF }
.n1k-root :is(.n1k-directory,.n1k-document,.n1k-cmid,.n1k-creader,.n1k-cred-safe,.n1k-rows,.n1k-ccard) { background:#FFFFFF }
.n1-shell[data-theme="dark"] .n1k-root,
.n1k-root[data-theme="dark"] {
  --sea-bg:#0B1326; --sea-surface:#14203B; --sea-sidebar:#0F1930; --sea-border:#2D4370; --sea-hairline:#1E315A;
  --sea-ink:#F4F8FF; --sea-ink2:#C9D8F7; --sea-ink3:#A3BBEB; --sea-accent:#5BA0FF; --sea-accent-fill:#1E6BFF; --sea-selected:rgba(91, 160, 255, 0.14);
  --ink:var(--sea-ink); --muted:var(--sea-ink2); --teal:var(--sea-accent); --line:var(--sea-border); --foam:var(--sea-selected);
  --page:var(--sea-surface); --base:var(--sea-sidebar);
  --sf-bg:var(--sea-bg); --sf-surface:var(--sea-surface); --sf-sidebar:var(--sea-sidebar);
  --sf-surface-subtle:#0F1930; --sf-surface-hover:#1C2D52; --sf-surface-well:#0F1930; --sf-code-well:#0F1930;
  --sf-border:#2D4370; --sf-border-strong:#4766A8; --sf-hairline:#1E315A;
  --sf-ink:#F4F8FF; --sf-ink-2:#C9D8F7; --sf-ink-3:#A3BBEB; --sf-ink-inv:#0B1326;
  --sf-accent:#5BA0FF; --sf-accent-soft:rgba(91, 160, 255, 0.14); --sf-accent-border:rgba(91, 160, 255, 0.55);
  --sf-focus-ring:#5BA0FF; --sf-focus-halo:rgba(91, 160, 255, 0.45);
  --sf-btn-primary-bg:#1E6BFF; --sf-btn-primary-fg:#FFFFFF; --sf-btn-primary-hover-bg:#235FE0;
  --sf-ok:#34D399; --sf-ok-soft:rgba(16, 185, 129, 0.16); --sf-ok-border:rgba(52, 211, 153, 0.45);
  --sf-warn:#FFCC4D; --sf-warn-soft:rgba(255, 176, 32, 0.16); --sf-warn-border:rgba(255, 204, 77, 0.45);
  --sf-danger:#FF7A6B; --sf-danger-soft:rgba(255, 90, 80, 0.18); --sf-danger-border:rgba(255, 122, 107, 0.45);
  background:#0B1326;
}
.n1-shell[data-theme="dark"] .n1k-root :is(.n1k-spread,.n1k-reader,.n1k-corpus),
.n1k-root[data-theme="dark"] :is(.n1k-spread,.n1k-reader,.n1k-corpus) { background:#0B1326 }
.n1-shell[data-theme="dark"] .n1k-root :is(.n1k-vault-col,.n1k-cfilters,.n1k-sections,.n1k-vault),
.n1k-root[data-theme="dark"] :is(.n1k-vault-col,.n1k-cfilters,.n1k-sections,.n1k-vault) { background:#0F1930 }
.n1-shell[data-theme="dark"] .n1k-root :is(.n1k-tools,.n1k-editbar,.n1k-gov,.n1k-foot,.n1k-ctooltext),
.n1k-root[data-theme="dark"] :is(.n1k-tools,.n1k-editbar,.n1k-gov,.n1k-foot,.n1k-ctooltext) { background:#0F1930 }
.n1-shell[data-theme="dark"] .n1k-root :is(.n1k-directory,.n1k-document,.n1k-cmid,.n1k-creader,.n1k-cred-safe,.n1k-rows,.n1k-ccard),
.n1k-root[data-theme="dark"] :is(.n1k-directory,.n1k-document,.n1k-cmid,.n1k-creader,.n1k-cred-safe,.n1k-rows,.n1k-ccard) { background:#14203B }
`;
