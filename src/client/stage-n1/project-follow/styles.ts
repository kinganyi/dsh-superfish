/** The client is shipped as JS modules; keep the scoped sheet with its component. */
export const projectStyles = `
.pf-root {
  --pf-base: var(--dsw-alias-bg-base, #f6f8fa);
  --pf-paper: var(--dsw-alias-bg-layer-1, #fff);
  --pf-soft: var(--dsw-alias-bg-layer-2, #eff3f6);
  --pf-overlay: var(--dsw-alias-bg-overlay, #fff);
  --pf-line: var(--dsw-alias-border-l1, #dfe5eb);
  --pf-field: var(--dsw-alias-border-l2, #8998a6);
  --pf-ink: var(--dsw-alias-label-primary, #19283b);
  --pf-muted: var(--dsw-alias-label-secondary, #506378);
  --pf-brand: var(--dsw-alias-brand-primary, #1263b7);
  --pf-error: var(--dsw-alias-state-error-primary, #a73240);
  --pf-selection: var(--dsw-alias-bg-layer-2, #e6f1fe);
  position: relative; isolation: isolate; container: pf / inline-size;
  display:flex; flex-direction:column; width:100%; height:100%; min-height:0; min-width:0;
  max-height:100dvh; overflow:auto; color:var(--pf-ink); background:var(--pf-base);
  font:16px/1.5 system-ui,'Microsoft YaHei',sans-serif; overflow-wrap:anywhere;
  scrollbar-color:var(--pf-field) transparent; caret-color:var(--pf-brand); text-align:left;
}
.pf-root, .pf-root * {box-sizing:border-box}
.pf-root [hidden] {display:none!important}
.pf-root ::selection {background:var(--pf-selection); color:var(--pf-ink)}
.pf-root :is(h2,p,fieldset,legend,form) {margin:0; padding:0; border:0; min-width:0}
.pf-root h2 {font-size:24px; font-weight:650; line-height:1.35; text-wrap:balance}
.pf-root :is(button, input, select, textarea, option, optgroup, summary, code, a) {font:inherit; color:inherit; font-size:15px}
.pf-root :is(input:not([type=checkbox]), select, textarea) {background:var(--pf-paper); border:1px solid var(--pf-field); padding:8px 12px; width:100%; min-width:0; border-radius:8px; line-height:1.5}
.pf-root input[type=checkbox] {accent-color:var(--pf-brand); margin:0; width:16px; height:16px; flex:none; cursor:pointer}
.pf-root textarea {resize:vertical; min-height:64px; max-height:36vh; font-size:16px}
.pf-root ::placeholder {color:var(--pf-muted); opacity:1}
.pf-root label {min-width:0; font-size:15px; font-weight:500}
.pf-root label:not(.pf-choice,.pf-check,.pf-search) {display:grid; gap:6px}
.pf-root :is(a,button,select,summary,.pf-choice,.pf-check) {cursor:pointer}
.pf-root button {flex:none; display:inline-flex; justify-content:center; align-items:center; gap:6px; min-width:0; max-width:100%; min-height:36px;
  padding:6px 12px; border:1px solid var(--pf-line); border-radius:8px; background:var(--pf-paper); line-height:1.4; transition:background .16s, border-color .16s, box-shadow .16s}
.pf-root button:is(.pf-quiet,.pf-danger,.pf-title,.pf-session,.pf-project-pick) {border-color:transparent; background:transparent}
.pf-root button.pf-danger,.pf-root .pf-reason {color:var(--pf-error)}
.pf-root button:not(:disabled):hover {background:var(--pf-soft); border-color:var(--pf-field)}
.pf-root button:is([aria-pressed=true],[aria-current=true],.pf-quiet[aria-expanded=true]) {background:var(--pf-selection); border-color:var(--pf-brand); font-weight:600}
.pf-root button.pf-primary {background:var(--pf-brand); color:#fff; border-color:transparent; min-height:40px; padding-inline:16px; font-weight:600}
.pf-root button.pf-primary:not(:disabled):hover {background:var(--pf-brand); filter:brightness(.9); border-color:transparent}
.pf-root button.pf-accept {background:#e3f6e9; color:#12613e; border-color:#a1d4b6; font-weight:600}
.pf-root button.pf-accept:not(:disabled):hover {background:#ccefd8}
.pf-root :disabled {opacity:.6; cursor:not-allowed}
.pf-root :focus-visible {outline:2px solid var(--pf-brand); outline-offset:2px}
.pf-root svg {flex:none}
.pf-root a {color:var(--pf-brand); text-underline-offset:3px}
.pf-root time,.pf-hint,.pf-meta,.pf-reason {font-size:15px; color:var(--pf-muted); font-variant-numeric:tabular-nums}
.pf-root time {white-space:nowrap}
.pf-row,.pf-meta,.pf-actions,.pf-caption,.pf-identity,.pf-bar,.pf-bar nav,.pf-toolbar {display:flex; gap:8px; align-items:center; min-width:0}
.pf-row {flex-wrap:wrap}
.pf-stack {display:flex; flex-direction:column; gap:12px; min-width:0}
.pf-root .pf-grow {flex:1; min-width:0; width:auto}
.pf-clip {display:block; min-width:0; max-width:100%; white-space:nowrap; text-overflow:ellipsis; overflow:hidden}
.pf-root .pf-alert {display:flex; align-items:center; gap:12px; padding:8px 16px; background:#fff0f0; color:#9e2535; font-size:15px; z-index:8}
.pf-root .pf-alert button {background:transparent; border-color:currentColor}
.pf-root .pf-alert button:not(:disabled):hover {background:#ffe0e0}
.pf-root > .pf-hint {margin:24px}
.pf-empty,.pf-placeholder,.pf-audio,.pf-path,.pf-link {display:flex; flex-direction:column; justify-content:center; align-items:center; padding:24px; gap:12px; color:var(--pf-muted); text-align:center; min-width:0}
.pf-empty {margin:auto; min-height:256px}
.pf-empty strong {color:var(--pf-ink); font-size:20px}
.pf-bar {background:var(--pf-paper); border-bottom:1px solid var(--pf-line); min-height:60px; flex:none; padding:8px 24px; justify-content:space-between}
.pf-identity {position:relative; flex:1; max-width:620px}
.pf-root button.pf-title {flex:0 1 auto; font-weight:650; padding-inline:0 8px; font-size:20px}
.pf-title svg {color:var(--pf-muted)}
.pf-bar nav {flex-wrap:wrap; gap:4px}
.pf-switcher,.pf-drawer {position:absolute; background:var(--pf-overlay); z-index:5; display:flex; flex-direction:column; gap:16px; border:1px solid var(--pf-line); padding:20px; box-shadow:0 10px 32px #13293f24; overflow:auto}
.pf-switcher {left:0; top:calc(100% + 6px); width:min(464px, calc(100cqw - 48px)); max-height:min(740px, 78vh); border-radius:12px}
.pf-projects {overflow:auto; min-height:60px}
.pf-root .pf-project-pick {text-align:left; justify-content:flex-start}
.pf-drawer {right:8px; top:64px; bottom:8px; max-height:min(860px,88vh); width:min(464px,calc(100% - 16px)); border-radius:12px; overflow:hidden; animation:pf-reveal .2s cubic-bezier(.16,1,.3,1)}
@keyframes pf-reveal {from {transform:translateX(16px);opacity:.5}}
.pf-drawer-body {min-height:0; overflow:auto; padding:4px; display:flex; flex-direction:column; gap:12px}
.pf-drawer-body > * {flex:none}
.pf-drawer-body > button {align-self:flex-start}
.pf-entry {border-bottom:1px solid var(--pf-line); padding-block:12px; display:grid; gap:6px; grid-template-columns:minmax(0,1fr)}
.pf-entry:last-child {border:0}
.pf-root .pf-session {width:100%; justify-content:flex-start; text-align:left; padding:8px; gap:12px}
.pf-session .pf-grow {display:grid; gap:4px}
.pf-root .pf-editor {padding:12px; border-radius:8px; background:var(--pf-base)}
.pf-candidates {max-height:36vh; overflow:auto}
.pf-candidates .pf-check {padding:8px}
.pf-check,.pf-choice {display:flex; gap:8px; align-items:center; min-height:32px}
.pf-avatars {display:inline-flex; align-items:center; flex:none; vertical-align:middle}
.pf-avatar {position:relative; display:grid; place-items:center; width:30px; height:30px; border:2px solid var(--pf-paper); border-radius:50%; background:#dfeafe; color:#244d91; overflow:hidden; font-size:15px; font-weight:600}
.pf-avatar + .pf-avatar {margin-left:-7px; background:#d7efe9; color:#125e53}
.pf-avatar:nth-child(3) {background:#fbe9d1; color:#864916}
.pf-avatar img {position:absolute; inset:0; width:100%; height:100%; object-fit:cover}
.pf-more {margin-left:4px; font-size:15px}
.pf-main,.pf-overview,.pf-follow {flex:1; display:flex; flex-direction:column; min-height:0; min-width:0}
.pf-toolbar {flex:none; flex-wrap:wrap; justify-content:space-between; padding:16px 24px}
.pf-filters {gap:6px}
.pf-filters button,.pf-version-controls button {border-radius:24px}
.pf-filters button {gap:8px; font-size:16px; padding-inline:12px}
.pf-count,.pf-attention {font-size:15px; font-variant-numeric:tabular-nums; color:var(--pf-muted)}
.pf-attention {background:#ffcf75; color:#633800; font-weight:700; min-width:22px; border-radius:24px; padding:1px 6px; text-align:center}
.pf-actions {margin-left:auto}
.pf-search {display:flex; position:relative; align-items:center; width:216px}
.pf-search svg {position:absolute; left:12px; color:var(--pf-muted)}
.pf-root .pf-search input[type=search] {padding-left:38px}
.pf-scroll {overflow:auto; min-height:0; padding:4px 24px 24px; flex:1}
.pf-grid {display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:20px}
.pf-root button.pf-card {display:flex; flex-direction:column; text-align:left; align-items:stretch; justify-content:flex-start; gap:0; padding:0; border-radius:12px; overflow:hidden; box-shadow:0 2px 4px #13293f08}
.pf-root button.pf-card:not(:disabled):hover {background:var(--pf-paper); border-color:var(--pf-brand); box-shadow:0 6px 18px #13293f14}
.pf-thumb {position:relative; display:flex; height:clamp(144px,20vh,208px); width:100%; overflow:hidden; background:var(--pf-soft)}
.pf-thumb img,.pf-thumb video {width:100%; height:100%; object-fit:cover}
.pf-excerpt {padding:20px 24px; color:var(--pf-ink); font:16px/1.8 Georgia,'Songti SC',SimSun,serif; background:var(--pf-soft)}
.pf-excerpt span {display:-webkit-box; -webkit-line-clamp:4; -webkit-box-orient:vertical; overflow:hidden; white-space:pre-line; max-height:116px}
.pf-movie {background:#19283b; justify-content:center; align-items:center}
.pf-movie > span {position:absolute; display:flex; gap:6px; padding:8px 12px; border-radius:24px; background:#12202fcb; color:white; align-items:center}
.pf-card-body {display:grid; grid-template-columns:minmax(0,1fr); padding:14px 16px 16px; gap:10px; flex:1}
.pf-card-body strong {font-size:18px; font-weight:650}
.pf-meta {align-self:end}
.pf-badge {display:inline-flex; align-items:center; border-radius:20px; padding:3px 10px; font-size:15px; font-weight:600; flex:none}
.pf-pending {color:#475968; background:#edf0f3}
.pf-review {color:#874506; background:#fff0cc}
.pf-running {color:#00657b; background:#dff4fb}
.pf-blocked {color:#a1233b; background:#ffe6eb}
.pf-done {color:#11663d; background:#dcf6e8}
.pf-scroll > .pf-requirement {padding:20px; margin-bottom:16px; background:var(--pf-paper); border:1px solid var(--pf-line); border-radius:12px; display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:16px 24px; align-items:start}
.pf-scroll > .pf-requirement > label:nth-child(2) {grid-column:1; grid-row:2/4}
.pf-scroll > .pf-requirement > :is(fieldset,p,div) {grid-column:2}
.pf-scroll > .pf-requirement > fieldset {grid-row:1}
.pf-root .pf-choices legend {font-size:15px; font-weight:600; margin-bottom:6px}
.pf-choices .pf-row {overflow:auto; max-height:148px; padding:3px}
.pf-choice {padding:5px 10px; border-radius:24px; border:1px solid var(--pf-field); background:var(--pf-paper)}
.pf-choice:has(:checked) {background:var(--pf-selection); border-color:var(--pf-brand)}
.pf-choice:has(:focus-visible) {outline:2px solid var(--pf-brand); outline-offset:1px}
.pf-follow {display:grid; grid-template-columns:minmax(0, 62fr) minmax(420px, 38fr); overflow:auto; min-height:min(550px,80vh)}
.pf-stage,.pf-preview,.pf-pane,.pf-artwork,.pf-rail {display:flex; flex-direction:column; min-width:0; min-height:0}
.pf-stage {padding:12px 24px 16px; gap:12px}
.pf-stage > .pf-row {justify-content:space-between}
.pf-preview {flex:1; gap:12px}
.pf-version-controls {display:flex; flex-wrap:wrap; gap:8px 16px; justify-content:space-between; max-height:128px; overflow:auto; padding:4px}
.pf-panes {display:flex; min-height:0; flex:1; gap:12px}
.pf-pane {flex:1; gap:8px}
.pf-artwork {flex:1; gap:8px}
.pf-canvas {flex:1; min-height:0; display:grid; grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,1fr); place-items:center; border-radius:12px; background:var(--pf-soft); overflow:hidden}
.pf-root .pf-zoom,.pf-zoom img,.pf-canvas video {display:block; max-height:100%; height:100%; width:100%; object-fit:contain; border:0; padding:0; background:transparent; position:relative; min-height:0}
.pf-root .pf-zoom {cursor:zoom-in}
.pf-zoom svg {position:absolute; bottom:12px; right:12px; color:white; background:#12202fba; width:40px; height:40px; padding:8px; border-radius:50%}
.pf-lightbox[open] {display:flex; flex-direction:column; align-items:center; gap:12px; width:min(92vw,1600px); max-height:min(860px,88vh); border:0; padding:16px; border-radius:12px; background:var(--pf-overlay); color:var(--pf-ink)}
.pf-lightbox::backdrop {background:#0a1424bf}
.pf-lightbox img {max-width:100%; min-height:0; object-fit:contain}
.pf-audio {width:min(100%,520px)}
.pf-audio audio {width:100%; min-width:0}
.pf-path,.pf-link {overflow:auto; max-width:100%; max-height:100%}
.pf-path code {overflow-wrap:anywhere; user-select:all}
.pf-manuscript {width:100%; height:100%; background:var(--pf-paper); overflow:auto; padding:clamp(20px,4cqw,64px); white-space:pre-wrap; font:18px/1.95 Georgia,'Songti SC',SimSun,serif}
.pf-panes[data-compare=true] .pf-manuscript {padding:20px; font-size:16px}
.pf-caption {justify-content:space-between; color:var(--pf-muted); font-size:15px; padding:4px}
.pf-caption a {flex:none; display:inline-flex; align-items:center; gap:4px}
.pf-organize {justify-content:flex-end}
.pf-rail {border-left:1px solid var(--pf-line); background:var(--pf-paper); overflow:hidden; display:flex; flex-direction:column}
.pf-summary,.pf-ask {display:flex; flex-direction:column; min-width:0}
.pf-summary {flex:1 1 auto; min-height:0; overflow-y:auto; gap:10px; padding:14px 20px}
.pf-summary > *,.pf-ask > * {flex:none}
.pf-summary summary {padding-block:6px; font-weight:600}
.pf-copy {white-space:pre-wrap; line-height:1.6}
.pf-progress-banner {position:absolute; left:12px; bottom:10px; right:12px; padding:6px 10px; border-radius:8px; background:#fffdf4e8; color:#5b4a1f; font-size:15px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap}
.pf-thumb {position:relative}
.pf-delivery,.pf-progress,.pf-receipt {display:grid; gap:4px; background:var(--pf-base); padding:8px 12px; border-radius:8px; font-size:15px}
.pf-receipt {background:var(--pf-selection)}
.pf-ask {border-top:1px solid var(--pf-line); padding-block:12px; gap:6px; flex:0 0 auto; max-height:none; overflow:visible}
.pf-ask textarea {height:52px; min-height:44px; max-height:96px; resize:vertical}
.pf-ask .pf-choices legend {margin-bottom:2px}
.pf-ask .pf-choices .pf-row {display:flex; flex-direction:row; flex-wrap:wrap; align-items:center; max-height:none; overflow:visible; gap:6px}
.pf-ask .pf-choice {padding:4px 10px; min-height:30px}
.pf-root .pf-ask button.pf-quiet {padding:4px 6px; color:var(--pf-brand)}
.pf-root button.pf-time {background:var(--pf-selection); border-radius:24px}
@container pf (min-width: 1151px) {
  .pf-grid[data-dense=true] {gap:16px}
  .pf-grid[data-dense=true] .pf-thumb {height:clamp(100px,calc((100vh - 535px) / 3),160px)}
  .pf-grid[data-dense=true] .pf-card-body {padding-block:10px; gap:6px}
  .pf-grid[data-dense=true] .pf-excerpt {padding:10px 16px; line-height:1.6}
  .pf-grid[data-dense=true] .pf-excerpt span {-webkit-line-clamp:3}
}
@container pf (max-width: 1150px) {
  .pf-grid {grid-template-columns:repeat(2,minmax(0,1fr))}
  .pf-actions {margin-left:0}
  .pf-bar,.pf-toolbar {padding-inline:16px}
  .pf-bar nav button {padding-inline:8px}
  .pf-stage,.pf-summary,.pf-ask,.pf-scroll {padding-inline:16px}
  .pf-bar {flex-wrap:wrap}
  .pf-identity {min-width:min(100%,320px)}
}
@container pf (max-width: 880px) {
  .pf-follow {display:flex; flex-direction:column; min-height:0}
  .pf-stage {min-height:520px; flex:none}
  .pf-rail {overflow:visible; border:0; flex:none}
  .pf-summary {overflow:visible} .pf-ask {overflow:visible}
  .pf-scroll > .pf-requirement {display:flex}
  .pf-panes[data-compare=true] {overflow-x:auto}
  .pf-panes[data-compare=true] .pf-pane {min-width:230px}
  .pf-drawer {top:12px}
  .pf-bar nav {gap:0}
  .pf-identity {max-width:none}
}
@container pf (max-width: 680px) {
  .pf-grid {grid-template-columns:minmax(0,1fr)}
  .pf-toolbar {max-height:40vh; overflow:auto; gap:12px}
  .pf-bar nav svg,.pf-bar nav .pf-avatars {display:none}
  .pf-search {width:100%}
  .pf-actions {width:100%}
  .pf-actions .pf-search {flex:1 1 112px}
  .pf-identity {flex-wrap:wrap}
  .pf-switcher {width:calc(100cqw - 32px); padding:12px}
}
@media (prefers-reduced-motion: reduce) {.pf-root * {animation:none!important; transition:none!important}}
`;
