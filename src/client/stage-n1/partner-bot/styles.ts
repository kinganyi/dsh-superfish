// Local style element: the page can be mounted independently of the panel shell.
export const partnerStyles = `
.n1b-page {
  --n1b-canvas:var(--sf-bg,#ffffff);
  --n1b-rail:var(--sf-surface,#ffffff);
  --n1b-ink:var(--sf-ink,#162e38);
  --n1b-muted:var(--sf-ink-2,#506570);
  --n1b-line:var(--sf-border,#dce6e9);
  --n1b-accent:var(--sf-accent,#075c63); --n1b-tint:var(--sf-accent-soft,rgba(7,92,99,0.10));
  --n1b-danger:var(--sf-danger,#993726); --n1b-caution:var(--sf-warn-soft,var(--sf-warn,#985400));
  --n1b-action:var(--sf-btn-primary-bg,var(--sf-accent,#075c63)); --n1b-on-action:var(--sf-btn-primary-fg,#ffffff);
  --n1b-focus:var(--sf-focus-ring,var(--sf-accent,#037b82)); --n1b-r:10px;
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
.n1b-page ::selection { color:var(--n1b-on-action); background:var(--n1b-accent) }
.n1b-page :is(h2,h3,h4,p) { margin:0; color:inherit }
.n1b-page svg { flex:none }
.n1b-page :is(input,textarea):not(.sf-input):not(.sf-textarea) { margin:0; font:inherit; color:inherit; background:none; border:0; padding:0; border-radius:8px }
.n1b-page button:not(.sf-btn):not(.sf-subnav-tab) { margin:0; font:inherit; color:inherit; background:none; border:0; padding:0; border-radius:8px }
.n1b-page button:not(.sf-btn):not(.sf-subnav-tab) { display:inline-flex; gap:8px; justify-content:center; align-items:center; padding:8px 16px; min-height:36px; cursor:pointer; font-weight:500; font-size:15px; line-height:22px; transition:background 180ms, color 180ms, transform 110ms }
.n1b-page button:not(.sf-btn):not(.sf-subnav-tab):enabled:hover { color:var(--n1b-accent); background:var(--n1b-tint) }
.n1b-page button:not(.sf-btn):not(.sf-subnav-tab):enabled:active { transform:translateY(1px) }
.n1b-page button:not(.sf-btn):not(.sf-subnav-tab):disabled { cursor:not-allowed; color:var(--n1b-muted) }
/* O-4: 显式恢复 .sf-btn 体系在 .n1b-page 内的 token 样式（特异性高于底座，避免 reset 洗掉主/危险色）。 */
.n1b-page .sf-btn { background:var(--sf-surface,transparent); color:var(--sf-ink,#16242c); box-shadow:inset 0 0 0 1px var(--sf-border,#d3dddc) }
.n1b-page .sf-btn:hover:not(:disabled) { background:var(--sf-surface-hover,rgba(0,0,0,.06)); color:var(--sf-ink,#16242c) }
.n1b-page .sf-btn:disabled { opacity:.45; cursor:not-allowed }
.n1b-page .sf-btn-primary { background:var(--sf-btn-primary-bg,var(--sf-accent,#075c63)); color:var(--sf-btn-primary-fg,#ffffff); box-shadow:none; font-weight:500 }
.n1b-page .sf-btn-primary:hover:not(:disabled) { background:var(--sf-btn-primary-hover-bg,var(--sf-accent-2,#054a50)); color:var(--sf-btn-primary-fg,#ffffff); box-shadow:none }
.n1b-page .sf-btn-danger { color:var(--sf-danger,#ba392e); background:var(--sf-danger-soft,transparent); box-shadow:inset 0 0 0 1px var(--sf-danger-border,transparent) }
.n1b-page .sf-btn-danger:hover:not(:disabled) { color:var(--sf-ink-inv,#ffffff); background:var(--sf-danger,#ba392e); border-color:transparent; box-shadow:none }
.n1b-page .sf-btn-ghost { color:var(--sf-ink-2,#40515d); border-color:transparent; background:transparent; box-shadow:none }
.n1b-page .sf-btn-ghost:hover:not(:disabled) { color:var(--sf-ink,#16242c); background:var(--sf-surface-hover,rgba(0,0,0,.06)) }
.n1b-page :is(button,a,summary,[tabindex]):focus-visible { outline:2px solid var(--sf-focus-ring,var(--n1b-focus,#037b82)); outline-offset:2px }
.n1b-page :is(input,textarea,select):is(:focus,:focus-visible) { outline:none; border-color:var(--sf-focus-ring,var(--sf-accent,#075c63)); box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.18)) }
.n1b-page :is(button,.sf-btn):focus:not(:focus-visible) { outline:none; box-shadow:none }
.n1b-page :is(.n1b-scroll,.n1b-person):focus-visible { outline-offset:-3px }
.n1b-layout { display:grid; grid-template-columns:280px minmax(0,1fr); grid-template-rows:minmax(0,1fr); height:100%; min-height:620px; max-height:100dvh }
.n1b-directory { display:flex; flex-direction:column; gap:16px; padding:24px 12px 12px; background:var(--n1b-rail); border-inline-end:1px solid var(--n1b-line) }
.n1b-directory h2, .n1b-work h3 { display:flex; gap:8px; align-items:center; font-weight:600; font-size:18px; line-height:1.4 }
.n1b-directory h2 { margin-inline:8px; font-size:24px }
.n1b-count { font-weight:500; font-size:16px; color:var(--n1b-muted) }
.n1b-search { display:flex; align-items:center; gap:8px; margin-inline:4px; padding-inline:12px; color:var(--n1b-muted); background:var(--n1b-canvas); border:1px solid var(--n1b-line); border-radius:var(--n1b-r) }
.n1b-search:focus-within { outline:2px solid var(--n1b-focus) }
.n1b-search input { width:100%; height:36px; color:var(--n1b-ink); caret-color:var(--n1b-accent); font-size:15px }
.n1b-search input:focus-visible { outline:none }
.n1b-search input::placeholder { color:var(--n1b-muted); opacity:1 }
.n1b-roster, .n1b-scroll { overflow:auto; min-height:0; overscroll-behavior:contain }
.n1b-roster { display:flex; flex-direction:column; gap:4px }
.n1b-page .n1b-person { flex:none; justify-content:flex-start; text-align:left; gap:12px; padding:12px; border:1px solid transparent; border-radius:var(--n1b-r); font-weight:400 }
.n1b-page .n1b-person[aria-pressed=true] { color:var(--n1b-accent); border-color:var(--n1b-accent); background:var(--n1b-tint) }
.n1b-summary { display:grid; gap:4px; font-size:15px }
.n1b-summary > * { overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
.n1b-summary strong { font-size:18px; font-weight:600 }
.n1b-summary span { color:var(--n1b-muted) }
.n1b-avatar { display:grid; place-items:center; flex:none; width:48px; aspect-ratio:1; border-radius:50%; overflow:hidden; background:var(--sf-surface-subtle,#f4f7f8); color:var(--sf-ink-2,#40515d); font-size:20px; font-weight:600 }
.n1b-avatar img { width:100%; height:100%; object-fit:cover; object-position:center 35% }
.n1b-blank, .n1b-empty { display:flex; justify-content:center; align-items:center; gap:8px; padding:16px; color:var(--n1b-muted); text-align:center; flex-wrap:wrap }
.n1b-blank { flex-direction:column }
.n1b-directory .n1b-empty button { color:var(--n1b-accent) }
.n1b-detail { display:flex; flex-direction:column; gap:20px; padding:24px 28px; overflow:auto }
/* 伙伴立绘舞台（角色/品牌插画固定色）：深色海景、金色光环与立绘背光白名单保留，不接普通表面令牌。 */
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
.n1b-editor .n1b-save { color:var(--sf-btn-primary-fg,#ffffff); background:var(--sf-btn-primary-bg,#075c63); min-width:88px }
.n1b-editor .n1b-save:enabled:hover { color:var(--sf-btn-primary-fg,#ffffff); background:var(--sf-btn-primary-hover-bg,#04474c) }
.n1b-editor .n1b-save:disabled { color:var(--sf-ink-2,var(--n1b-muted)); background:var(--sf-surface-well,var(--n1b-rail)) }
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
.n1b-version { display:inline-block; padding:4px 8px; border-radius:20px; background:var(--n1b-tint); color:var(--n1b-accent); font-size:15px; font-weight:600 }
.n1b-status { display:inline-flex; align-items:center; gap:8px }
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
.n1b-confirm .n1b-danger { color:var(--sf-ink-inv,#ffffff); background:var(--sf-danger,#ba392e) }
.n1b-confirm .n1b-danger:enabled:hover { color:var(--sf-ink-inv,#ffffff); background:var(--sf-danger,#ba392e); filter:brightness(.92) }
.n1b-sessions { grid-area:sessions; border-top:1px solid var(--n1b-line); padding-top:16px }
.n1b-session { display:flex; gap:12px; align-items:center; justify-content:space-between; padding:4px 4px 12px }
.n1b-session .n1b-meta { margin-top:4px }
.n1b-open { flex:none; display:grid; text-align:center; font-size:15px; color:var(--n1b-muted); gap:4px }
.n1b-open button { background:var(--sf-btn-primary-bg,var(--n1b-action)); color:var(--sf-btn-primary-fg,#ffffff); gap:4px }
.n1b-open button:enabled:hover { background:var(--sf-btn-primary-hover-bg,var(--n1b-action)); color:var(--sf-btn-primary-fg,#ffffff); filter:none }
.n1b-open button:disabled { background:var(--n1b-rail); color:var(--n1b-muted); border:1px solid var(--n1b-line) }
.n1b-enhance { display:flex; flex-direction:column; gap:20px; padding:24px 28px; border-top:1px solid var(--n1b-line) }
.n1e-section { display:flex; flex-direction:column; gap:12px; font-size:15px; line-height:1.6 }
.n1e-title { font-size:18px; font-weight:600 }
.n1e-subtitle { font-size:18px; font-weight:600 }
.n1e-count { font-weight:500; font-size:15px; color:var(--n1b-muted) }
.n1e-block { display:flex; flex-direction:column; gap:8px }
.n1e-group { display:flex; flex-direction:column; gap:8px; padding:12px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r) }
.n1e-group-title { font-size:16px; font-weight:600; margin:0 }
.n1e-items { display:flex; flex-direction:column; gap:8px }
.n1e-item { padding:8px 12px; border-radius:8px; background:var(--n1b-rail); font-size:15px }
.n1e-item-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
.n1e-item p { margin:4px 0; font-size:15px; white-space:pre-wrap }
.n1e-item time { font-size:15px; color:var(--n1b-muted) }
.n1e-kind, .n1e-pin { font-size:15px; color:var(--n1b-accent) }
.n1e-empty, .n1e-note { font-size:15px; color:var(--n1b-muted) }
.n1e-error { font-size:15px; color:var(--n1b-danger) }
.n1e-notice { font-size:15px; color:var(--n1b-accent) }
.n1e-cards { display:flex; flex-direction:column; gap:12px }
.n1e-card { display:flex; flex-direction:column; gap:8px; padding:16px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r); background:var(--n1b-rail); font-size:15px }
.n1e-card-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
.n1e-card-head h4 { font-size:18px; font-weight:600 }
.n1e-level, .n1e-status, .n1e-version, .n1e-revstatus { font-size:15px }
.n1e-level { padding:4px 8px; border-radius:20px; background:var(--n1b-tint); color:var(--n1b-accent); font-weight:600 }
.n1e-line, .n1e-summary, .n1e-case-count, .n1e-streak { font-size:15px; margin:0 }
.n1e-circuit { font-size:15px; font-weight:600; color:var(--n1b-danger); margin:0 }
.n1e-acceptance { margin:4px 0 0; padding-left:20px; font-size:15px }
.n1e-actions { display:flex; gap:8px; flex-wrap:wrap; align-items:center }
.n1e-btn { font-size:15px }
.n1e-export { display:flex; flex-direction:column; gap:8px }
.n1e-pre { max-height:320px; overflow:auto; padding:12px; border-radius:8px; background:var(--n1b-canvas); border:1px solid var(--n1b-line); font-size:15px; white-space:pre-wrap }
.n1e-mount { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
.n1e-label { display:flex; flex-direction:column; gap:4px; font-size:15px }
.n1e-select, .n1e-textarea { font-size:15px; border:1px solid var(--n1b-line); border-radius:8px; padding:8px 8px; background:var(--n1b-canvas); color:var(--n1b-ink) }
.n1e-textarea { width:100%; font-family:monospace }
.n1e-import-panel { display:flex; flex-direction:column; gap:8px; padding:12px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r) }
.n1e-draft { display:flex; flex-direction:column; gap:8px; padding:12px; border:1px solid var(--n1b-line); border-radius:var(--n1b-r); font-size:15px }
.n1e-draft-title { font-size:18px; font-weight:600 }
.n1e-draft-line { font-size:15px; margin:0 }
.n1e-check { display:flex; gap:8px; align-items:center; font-size:15px }
/* The portrait and its chapters share the same scroll position. */
.n1b-page { --n1b-r:5px }
.n1b-page .n1b-layout{min-height:0;max-height:none;grid-template-columns:clamp(238px,25cqw,340px) minmax(0,1fr)}
.n1b-rail{display:flex;flex-direction:column;background:var(--n1b-rail);border-right:1px solid var(--n1b-line);min-height:0}
.n1b-pagehead{justify-content:space-between;padding:16px 20px 12px}
.n1b-pagehead h2{font:600 18px/1.4 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif))}
.n1b-pagehead .n1b-count{margin-left:12px;font-family:var(--sf-font-sans,sans-serif)}
.n1b-pagehead button{padding:8px;min-height:36px}
.n1b-pagehead button:not(.sf-btn){color:var(--n1b-accent)}
.n1b-directory{min-height:0;flex:1;border:none;padding:0;gap:12px}
.n1b-directory .n1b-search{margin:0 16px;background:var(--n1b-canvas);border-radius:8px}
.n1b-roster{gap:0}
.n1b-page .n1b-person{border:none;border-top:1px solid var(--n1b-line);border-radius:0;padding:12px 16px;font-weight:400}
.n1b-page .n1b-person[aria-pressed=true]{border-color:var(--n1b-line);box-shadow:inset 4px 0 var(--n1b-accent)}
.n1b-avatar{display:flex;align-items:center;justify-content:center;width:54px;height:auto;aspect-ratio:1}
.n1b-avatar > :is(svg,img){width:100%;height:100%;display:block}
.n1b-detail{padding:0 0 40px;gap:0;display:block;min-height:0;scrollbar-gutter:stable;overscroll-behavior:contain}
.n1b-identity{isolation:isolate;min-height:clamp(216px,23cqw,320px);gap:clamp(22px,5cqw,72px);padding:28px 6%;background:linear-gradient(120deg,#124855,#0a303c);border-radius:0;box-shadow:none}
.n1b-reef{width:55%;height:100%;position:absolute;inset:0 auto 0 0;z-index:-1;pointer-events:none;mask-image:linear-gradient(90deg,black 30%,transparent)}
.n1b-page button.n1b-portrait{width:clamp(124px,16cqw,210px);border-radius:50%;padding:8px;isolation:isolate}
.n1b-page .n1b-portrait .n1b-avatar{box-shadow:0 12px 40px #00162166,inset 0 0 0 2px #ffffff63;background:linear-gradient(#ffffffd9,#c1ebdac9)}
.n1b-portrait:enabled:hover .n1b-avatar{transform:scale(1.04)}
.n1b-pencil{position:absolute;bottom:6%;right:4%;width:32px;height:32px;display:grid;place-content:center;color:#183635;background:#ffdfa2;border-radius:50%}
.n1b-profile-actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:16px}
.n1b-profile .n1b-bio[data-expanded=true]{max-height:none}
.n1b-profile h2{font:600 24px/1.32 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif));max-height:none}
.n1b-profile h2 button{line-height:inherit}
.n1b-nav{display:flex;gap:clamp(8px,2cqw,24px);position:sticky;top:0;z-index:2;background:var(--n1b-canvas);border-bottom:1px solid var(--n1b-line);padding-inline:3%;overflow:auto}
.n1b-nav button{white-space:nowrap;border-radius:0;min-height:36px;font-weight:500;color:var(--n1b-muted);padding:8px 12px}
.n1b-nav [aria-current]{box-shadow:inset 0 -3px currentColor;color:var(--n1b-accent);font-weight:700}
.n1b-work,.n1b-enhance{padding:24px 4%;display:block;min-height:0}
.n1b-work + .n1b-work{border-top:1px solid var(--n1b-line)}
.n1b-work .n1b-sessions{border:none;padding:0}
.n1b-session{padding:12px 0;border-bottom:1px solid var(--n1b-line)}
.n1b-skills-index{display:grid;gap:16px}
.n1b-skill{position:relative;padding:0 0 12px 48px;background:none;border:0;border-bottom:1px solid var(--n1b-line)}
.n1b-skill-mark{position:absolute;left:0;top:2px;background:var(--n1b-tint);color:var(--n1b-accent);padding:8px;display:flex}
.n1b-page .n1e-btn{border:1px solid var(--n1b-line)}
.n1b-page .n1e-textarea{padding:12px;border:1px solid var(--n1b-line)}
.n1b-enhance + .n1b-enhance{min-height:calc(100% - 84px)}
.n1b-toast{position:absolute;z-index:10;inset:12px 18px auto auto;padding:12px 20px;background:var(--n1b-ink);color:var(--n1b-canvas);max-width:80%;border-radius:4px;box-shadow:0 4px 20px #001a2024;pointer-events:none;animation:n1b-hide 4s forwards}
.n1b-page{position:relative}
@keyframes n1b-hide{0%,80%{opacity:1}to{opacity:0;visibility:hidden}}
@media(prefers-reduced-motion:no-preference){
 .n1b-avatar{transition:transform .22s}
 .n1b-portrait .sf-crew-diver{animation:n1b-drift 6s ease-in-out infinite}
 .n1b-foam{animation:n1b-rise 9s ease-in-out infinite alternate}
 @keyframes n1b-drift{0%,100%{transform:translateY(-1%)}50%{transform:translateY(1.5%)}}
 @keyframes n1b-rise{to{transform:translateY(-18px);opacity:.36}}
}
@container n1b (max-width:895px){
 .n1b-page .n1b-layout{grid-template-columns:210px minmax(0,1fr)}
 .n1b-profile-actions{margin-top:8px}
 .n1b-pagehead{padding:12px}.n1b-pagehead h2{font-size:20px}
 .n1b-page .n1b-person{padding:12px;gap:8px}
 .n1b-identity{padding:20px;gap:20px;flex-wrap:wrap}
 .n1b-avatar{width:42px}.n1b-editor{flex:1 1 240px;grid-template-columns:1fr}
 .n1b-page button.n1b-portrait{width:104px}
 .n1b-profile{flex:1 1 158px}
}
@container n1b (max-width:685px){
 .n1b-page .n1b-layout{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
 .n1b-rail{display:grid;grid-template-columns:auto minmax(0,1fr);padding:8px 12px;gap:4px;border-right:none}
 .n1b-directory{display:contents}.n1b-roster{grid-column:1/-1;flex-direction:row;max-height:78px}
 .n1b-pagehead{padding:0}.n1b-pagehead h2{display:none}
 .n1b-page .n1b-person{width:154px;padding:8px;font-size:15px}
 .n1b-summary span:first-of-type{display:none}.n1b-summary span:last-of-type{font-size:15px}
 .n1b-directory .n1b-search{margin:0}
 .n1b-session{flex-wrap:wrap}.n1b-nav{gap:4px;padding-inline:4px}
 .n1b-nav button{padding:4px 8px}.n1b-page button.n1b-portrait{width:90px}
 .n1b-identity{min-height:176px;padding:16px;gap:12px}
}

/* Character select is a persistent cast below the signed dossier. */
.n1b-page .n1b-layout{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;overflow:hidden;background:var(--n1b-canvas)}
.n1b-page .n1b-rail{grid-row:2;grid-column:1;display:grid;grid-template-columns:clamp(190px,18cqw,290px) minmax(0,1fr);grid-template-rows:auto auto;gap:4px 12px;padding:8px 16px 12px;background:var(--n1b-rail);border:0;border-top:1px solid var(--brass)}
.n1b-rail .n1b-pagehead{grid-row:1;padding:0}
.n1b-pagehead button{font-size:15px;padding:0 8px;min-height:36px}
.n1b-pagehead button:not(.sf-btn){color:var(--n1b-accent)}
.n1b-rail .n1b-directory{display:contents}
.n1b-rail .n1b-search{margin:0;grid-column:1;grid-row:2;height:36px}
.n1b-rail .n1b-roster{display:flex;grid-column:2;grid-row:1/3;flex-direction:row;scroll-snap-type:x proximity;align-items:center;min-height:84px;gap:8px;max-height:108px}
.n1b-page .n1b-rail .n1b-person{display:grid;grid-template-columns:66px minmax(0,1fr);width:218px;gap:8px;padding:8px;height:84px;scroll-snap-align:start;border:0;font-weight:400}
.n1b-rail .n1b-summary span:first-of-type{display:none}
.n1b-page .n1b-rail .n1b-person[aria-pressed=true]{box-shadow:inset 0 3px var(--brass);background:linear-gradient(180deg,var(--atelier-brass-18,transparent),transparent)}
.n1b-rail .n1b-avatar{width:66px;overflow:visible;border-radius:0;background:none}
.n1b-page .n1b-avatar .folio-actor{width:100%!important;display:block!important;filter:drop-shadow(0 3px 2px #0b1b2826)}
.n1b-folio{display:grid;grid-template-columns:minmax(330px,42%) minmax(0,1fr);grid-template-rows:minmax(0,1fr);min-height:0;position:relative}
.n1b-notices{position:absolute;z-index:3;top:0;right:0;max-width:100%}
.n1b-page .n1b-identity{display:flex;flex-direction:column;gap:0;padding:0;min-height:0;background:linear-gradient(170deg,#143d4f,#095664 46%,#091e31);justify-content:space-between;overflow:auto}
.n1b-page .n1b-directory > .n1b-blank{padding:16px}
.n1b-habitat{position:absolute;inset:0;z-index:-1;overflow:hidden;background:radial-gradient(ellipse at 48% 26%,#66dfcd5c,transparent 67%)}
.n1b-identity .n1b-reef{width:100%;height:87%;mask-image:linear-gradient(180deg,#000,transparent);opacity:.6}
.n1b-habitat::before,.n1b-habitat::after{content:"";position:absolute;top:32%;left:50%;width:70%;aspect-ratio:1;transform:translate(-50%,-50%);border-radius:50%}
.n1b-habitat::before{background:repeating-conic-gradient(#f9df9b7d 0 1deg,transparent 1deg 5deg);mask-image:radial-gradient(closest-side,transparent 90%,black 90.4%,black 98%,transparent 98.5%)}
.n1b-habitat::after{border:1px solid #f6df9966;box-shadow:0 0 0 12px #96fff20a,0 0 0 13px #ffecb94f}
.n1b-page .n1b-identity .n1b-portrait{flex:1 0 210px;min-height:0;width:100%;position:relative;padding:16px;isolation:isolate;container-type:size;border:0;border-radius:0;background:none;outline-offset:-4px}
.n1b-page .n1b-portrait::before{display:none}
.n1b-page .n1b-identity .n1b-portrait .n1b-avatar{width:min(90%,94cqh);height:auto;overflow:visible;filter:drop-shadow(0 15px 12px #0412226b);border-radius:0;box-shadow:none;background:none}
.n1b-identity .n1b-avatar img{border-radius:50%}
.n1b-identity .n1b-pencil{right:8%;bottom:8%}
.n1b-page .n1b-identity :is(.n1b-profile,.n1b-editor){flex:none;width:100%;text-align:center;align-content:start;padding:12px 6% 28px;background:linear-gradient(0deg,#00111e92,transparent)}
.n1b-page .n1b-identity .n1b-profile h2{font-size:24px;line-height:1.4}
.n1b-profile h2 button{margin:auto;text-align:center;white-space:normal}
.n1b-profile-actions{justify-content:center;margin-top:12px}
.n1b-profile .n1b-bio{font-size:16px;line-height:1.65;margin-top:4px}
.n1b-identity .n1b-appointment{font-size:15px;color:#ffdb92}
.crew-room .crew-appointment{font-size:15px;font-weight:500;color:var(--sf-ink-2,#40515d);margin:0}
.n1b-page .n1b-identity .n1b-editor{text-align:left}
.n1b-page .n1b-detail{overflow:auto;background:var(--n1b-canvas)}
.n1b-detail .n1b-nav{background:var(--n1b-canvas);padding-inline:4%;justify-content:space-between;gap:4px}
.n1b-detail .n1b-work,.n1b-detail .n1b-enhance{padding:24px 5%}
.n1b-detail :is(h3,.n1e-title){font:600 18px/1.5 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif))}
.n1b-detail .n1e-item{border-radius:0;border:none;border-bottom:1px solid var(--n1b-line);padding:12px 0;background:none}
.n1b-detail .n1e-item-head{justify-content:start;gap:16px}
.n1b-detail .n1e-item time{color:var(--n1b-muted);margin-right:8px}
.n1b-detail .n1e-item button{min-height:32px}
.n1e-count-guide{color:var(--n1b-muted)}
.n1e-count-guide summary{cursor:pointer;color:var(--n1b-accent)}
.n1e-count-guide small{font-size:15px}
.n1b-detail .n1e-filter{display:flex;gap:8px;flex-wrap:wrap}
.n1b-detail .n1e-filter input{border-bottom:1px solid var(--n1b-muted);border-radius:0;padding:8px;flex:1}
.n1b-modal .sf-avatar{display:grid;gap:16px;container:sf-avatar / inline-size}
.n1b-modal .sf-avatar-head,.n1b-modal .sf-crew-row,.n1b-modal .sf-dialog-foot{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.n1b-modal .sf-avatar-head strong,.n1b-modal .sf-crew-meta{display:block}
.n1b-modal .sf-avatar-suits{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;width:100%}
.n1b-modal .sf-avatar-suits label.sf-avatar-option{position:relative;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;width:100%;min-width:0;min-height:92px;margin:0;padding:10px 6px;border:1.5px solid transparent;border-radius:10px;background:transparent;color:var(--sf-ink-2,var(--sf-ink,#16242c));font-size:15px;font-weight:500;line-height:22px;text-align:center;cursor:pointer;transition:border-color .16s,background-color .16s,color .16s}
.n1b-modal .sf-avatar-suits .sf-avatar-radio{position:absolute;inset:0;z-index:1;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.n1b-modal .sf-avatar-suits .sf-avatar-radio:focus-visible{outline:none}
.n1b-modal .sf-avatar-suits .sf-avatar-icon{position:relative;z-index:0;display:flex;align-items:center;justify-content:center;flex:none;width:44px;height:44px;line-height:0;pointer-events:none}
.n1b-modal .sf-avatar-suits .sf-avatar-icon>:is(svg,img,.folio-actor){display:block;flex:none;width:40px;height:40px}
.n1b-modal .sf-avatar-suits .sf-avatar-icon>img{object-fit:cover;border-radius:50%}
.n1b-modal .sf-avatar-suits .sf-avatar-name{position:relative;z-index:0;display:block;max-width:100%;font-size:15px;line-height:22px;text-align:center;white-space:nowrap;pointer-events:none}
.n1b-modal .sf-avatar-suits .sf-avatar-check{position:absolute;top:6px;right:6px;z-index:2;display:flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--sf-zone-accent,#197574);color:var(--sf-ink-inv,#ffffff);pointer-events:none}
.n1b-modal .sf-avatar-suits label.sf-avatar-option:hover{border-color:var(--sf-zone-line,rgba(18,132,115,.45));background:var(--sf-zone-soft,rgba(18,132,115,.08));color:var(--sf-ink,#16242c)}
.n1b-modal .sf-avatar-suits label.sf-avatar-option[data-selected=true]{border-color:var(--sf-zone-accent,#197574);background:var(--sf-zone-soft,rgba(18,132,115,.10));color:var(--sf-ink,#16242c);font-weight:600}
.n1b-modal .sf-avatar-suits label.sf-avatar-option:has(.sf-avatar-radio:focus-visible){outline:2px solid var(--sf-zone-accent,#197574);outline-offset:2px}
@container sf-avatar (max-width:438px){
 .n1b-modal .sf-avatar-suits{grid-template-columns:repeat(3,minmax(0,1fr))}
 .n1b-modal .sf-avatar-suits label.sf-avatar-option{padding:9px 6px}
}
.n1b-modal .sf-dialog-foot button{border-radius:var(--sf-r-ctrl,8px)}
@media(prefers-reduced-motion:no-preference){
 .n1b-portrait .folio-actor{animation:sf-alight 7s ease-in-out infinite}
 @keyframes sf-alight{0%,100%{transform:translateY(0)}48%{transform:translateY(-2%)}}
}
@container n1b (max-width:780px){
 .n1b-page .n1b-rail{grid-template-columns:146px minmax(0,1fr);padding:4px 8px;gap:4px}
 .n1b-rail .n1b-pagehead h2{display:none}
 .n1b-rail .n1b-roster{min-height:78px}
 .n1b-page .n1b-rail .n1b-person{width:156px;grid-template-columns:42px 1fr;height:72px;gap:4px}
 .n1b-rail .n1b-avatar{width:42px}
 .n1b-folio{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
 .n1b-page .n1b-identity{display:grid;grid-template-columns:30% 1fr;grid-template-rows:minmax(155px,auto);max-height:40dvh}
 .n1b-page .n1b-identity .n1b-portrait{height:100%;padding:4px}
 .n1b-page .n1b-identity .n1b-profile{padding:12px}
 .n1b-page .n1b-profile-actions{margin:0}
 .n1b-page .n1b-profile .n1b-bio{max-height:48px}
 .n1b-detail .n1b-nav{padding-inline:4px}
 .n1b-identity .n1b-pencil{width:20px;height:20px}
 .n1b-page .n1b-identity .n1b-editor{grid-column:1/-1}
}


.n1b-page .n1b-rail .n1b-person{flex-shrink:0}
.n1b-page .n1b-blank{grid-row:1;grid-column:1;position:relative;isolation:isolate;overflow:auto}
.n1b-page .n1b-blank .n1b-reef{opacity:.2}
.n1b-rail .n1b-empty{position:absolute;bottom:28px;left:34%;z-index:1}
.n1b-page .n1b-rail .n1b-person .n1b-summary{overflow:hidden}
.n1b-page .n1b-person:focus-visible{outline-offset:-2px}
.n1b-detail .n1b-keepsake{position:relative;margin:0 0 24px;padding-bottom:20px;border-bottom:3px double var(--atelier-brass-45,transparent);font-size:15px}
.n1b-keepsake>div{display:flex;flex-wrap:wrap;align-items:center;gap:8px;color:var(--n1b-accent)}
.n1b-keepsake time{margin-left:auto;color:var(--n1b-muted)}
.n1b-detail .n1b-keepsake button{border:none;padding:4px 8px;color:var(--n1b-accent);background:transparent}
.n1b-detail .n1b-keepsake button:disabled{opacity:.45}
.n1b-detail .n1b-keepsake button:hover:enabled{background:var(--n1b-rail);text-decoration:underline}
.n1b-keepsake blockquote{position:relative;margin:12px 0 8px;padding-inline:32px 4px;font:600 clamp(15px,1.55cqw,18px)/1.75 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif));overflow-wrap:anywhere}
.n1b-keepsake blockquote:before{content:"“";position:absolute;left:-2px;top:-10px;color:var(--brass);font:600 24px/1 var(--sf-font-sans,system-ui,sans-serif)}
.n1b-keepsake .n1b-to-source{margin-left:20px}
.n1b-detail [data-memory-entry]:focus {outline:2px solid var(--n1b-accent);outline-offset:3px}
.n1b-shelf{grid-column:2;grid-row:1/3;min-width:0;display:flex;align-items:center}
.n1b-shelf .n1b-roster{flex:1;min-width:0;overflow-y:hidden;scrollbar-width:none;scroll-snap-type:x mandatory}
.n1b-page .n1b-rail .n1b-flip{width:32px;flex:none;align-self:stretch;justify-content:center;border:0;background:transparent;color:var(--n1b-accent);padding:0;font:600 24px/1 var(--sf-font-sans,system-ui,sans-serif)}
.n1b-page .n1b-rail .n1b-flip:hover:enabled{background:var(--n1b-tint)}
.n1b-page .n1b-rail .n1b-flip:disabled{opacity:.36}
@container n1b (max-width:490px){
 .n1b-page .n1b-rail{grid-template-columns:120px minmax(0,1fr)}
 .n1b-page .n1b-rail .n1b-person{grid-template-columns:36px minmax(0,1fr);padding:4px}
 .n1b-page .n1b-rail .n1b-summary strong{font-size:15px}
 .n1b-page .n1b-rail .n1b-summary span{display:none}
}
`;
