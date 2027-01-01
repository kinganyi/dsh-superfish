/**
 * The client is shipped as JS modules; keep the scoped sheet with its component.
 * R-48: every --pf-* alias resolves at runtime to the live theme tokens (--sf-* /
 * --atelier-*), so light/dark presets and custom accent colours are never baked at
 * module load. The root declares no --sf-* brand palette: it inherits the tokens
 * and --folio-fibre emitted by the enclosing theme-store root (shell, field page
 * or dialog portal), and paints that shared paper grain over its own background.
 * Only the harbour props (sky, sun, wax seal, letter accents) keep illustration colours.
 */
export const projectStyles = `
.pf-root {
  --pf-paper:var(--sf-surface);
  --pf-base:var(--sf-bg);
  --pf-overlay:var(--sf-surface);
  --pf-ink:var(--sf-ink);
  --pf-muted:var(--sf-ink-2);
  --pf-brand:var(--sf-accent);
  --pf-line:var(--sf-border);
  --pf-field:var(--sf-border-strong, var(--sf-border));
  --pf-soft:var(--sf-accent-soft, var(--sf-zone-soft));
  --pf-error:var(--sf-danger);
  --pf-gold:var(--atelier-gold, var(--sf-accent-2, var(--pf-brand)));
  --pf-selection:var(--sf-zone-soft, var(--sf-accent-soft));
  --pf-gap:clamp(16px,2.25cqw,44px);
  position: relative; isolation: isolate; container: pf / inline-size;
  display:flex; flex-direction:column; width:100%; height:100%; min-height:0; min-width:0;
  max-height:100dvh; overflow:auto; color:var(--pf-ink); background-color:var(--pf-base);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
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
.pf-root textarea {resize:vertical; min-height:72px; max-height:36vh; font-size:16px}
.pf-root ::placeholder {color:var(--pf-muted); opacity:1}
.pf-root label {min-width:0; font-size:15px; font-weight:500}
.pf-root label:not(.pf-choice,.pf-check,.pf-search) {display:grid; gap:4px}
.pf-root :is(a,button,select,summary,.pf-choice,.pf-check) {cursor:pointer}
.pf-root button {flex:none; display:inline-flex; justify-content:center; align-items:center; gap:8px; min-width:0; max-width:100%; min-height:36px;
  padding:6px 12px; border:1px solid var(--pf-line); border-radius:8px; background:var(--pf-paper); line-height:1.4; transition:background .16s, border-color .16s, box-shadow .16s}
.pf-root button:is(.pf-quiet,.pf-danger,.pf-title,.pf-session,.pf-project-pick) {border-color:transparent; background:transparent}
.pf-root button.pf-danger,.pf-root .pf-reason {color:var(--pf-error)}
.pf-root button:not(:disabled):hover {background:var(--pf-soft); border-color:var(--pf-field)}
.pf-root button:is([aria-pressed=true],[aria-current=true],.pf-quiet[aria-expanded=true]) {background:var(--pf-selection); border-color:var(--pf-brand); font-weight:600}
.pf-root button.pf-primary {background:var(--sf-btn-primary-bg, var(--sf-accent)); color:var(--sf-btn-primary-fg, var(--sf-ink-inv, #ffffff)); border-color:transparent; min-height:36px; padding-inline:14px; font-weight:600}
.pf-root button.pf-primary:not(:disabled):hover {background:var(--sf-btn-primary-hover-bg, var(--sf-accent-2, var(--sf-accent))); filter:none; border-color:transparent}
.pf-root button.pf-primary:disabled {background:var(--pf-line); color:var(--pf-muted); opacity:1}
.pf-root button.pf-accept {background:var(--sf-btn-primary-bg, var(--sf-accent)); color:var(--sf-btn-primary-fg, var(--sf-ink-inv, #ffffff)); border-color:transparent; font-weight:600}
.pf-root button.pf-accept:not(:disabled):hover {background:var(--sf-btn-primary-hover-bg, var(--sf-accent-2, var(--sf-accent))); filter:none}
.pf-root :disabled {opacity:.6; cursor:not-allowed}
.pf-root :is(button,summary,a,[tabindex]):focus-visible {outline:2px solid var(--pf-brand); outline-offset:0}
.pf-root :is(input,textarea,select):is(:focus,:focus-visible) {outline:none; outline-offset:0; border-color:var(--pf-brand); box-shadow:0 0 0 2px var(--sf-focus-halo, var(--pf-selection))}
.pf-root svg {flex:none}
.pf-root a {color:var(--pf-brand); text-underline-offset:3px}
.pf-root time,.pf-hint,.pf-meta,.pf-reason {font-size:15px; color:var(--pf-muted); font-variant-numeric:tabular-nums}
.pf-root time {white-space:nowrap}
.pf-row,.pf-meta,.pf-caption,.pf-identity,.pf-bar,.pf-bar nav,.pf-index-head {display:flex; gap:8px; align-items:center; min-width:0}
.pf-row {flex-wrap:wrap}
.pf-stack {display:flex; flex-direction:column; gap:12px; min-width:0}
.pf-dialog-body {display:flex; flex-direction:column; gap:12px; min-width:0; max-height:calc(min(860px,88vh) - 120px); overflow:auto}
.pf-root .pf-grow {flex:1; min-width:0; width:auto}
.pf-clip {display:block; min-width:0; max-width:100%; white-space:nowrap; text-overflow:ellipsis; overflow:hidden}
.pf-root .pf-alert {position:absolute; top:12px; right:16px; left:16px; margin:auto; width:fit-content; max-width:calc(100% - 32px); box-shadow:0 6px 24px #152c3540; display:flex; align-items:center; gap:12px; padding:8px 16px; background:var(--sf-danger-soft); color:var(--sf-danger); font-size:15px; z-index:8}
.pf-root .pf-alert button {background:transparent; border-color:currentColor}
.pf-root .pf-alert button:not(:disabled):hover {background:var(--sf-danger-soft)}
.pf-root > .pf-hint {margin:24px}
.pf-empty,.pf-placeholder,.pf-audio,.pf-path,.pf-link {display:flex; flex-direction:column; justify-content:center; align-items:center; padding:24px; gap:12px; color:var(--pf-muted); text-align:center; min-width:0}
.pf-empty {margin:auto; min-height:256px}
.pf-empty strong {color:var(--pf-ink); font-size:18px}
.pf-bar {background:var(--pf-paper); border-bottom:1px solid var(--pf-line); min-height:60px; flex:none; padding:10px var(--pf-gap); justify-content:space-between; flex-wrap:wrap}
.pf-tools {gap:4px}
.pf-tools .pf-quiet {padding:6px 9px}
.pf-identity {position:relative; flex:1 0 min(300px,100%); max-width:620px}
.pf-root button.pf-title {flex:0 1 auto; font-weight:650; padding-inline:12px 10px; margin-inline-start:-12px; border-radius:8px; font:700 clamp(18px,2cqw,24px)/1.3 var(--sf-font-sans, system-ui, sans-serif)}
.pf-identity > button:not(.pf-title) {border-color:transparent; color:var(--pf-muted); background:transparent; padding-inline:6px}
.pf-title svg {color:var(--pf-muted)}
.pf-bar nav {flex-wrap:wrap; gap:4px}
.pf-switcher {position:absolute; background:var(--pf-overlay); z-index:5; display:flex; flex-direction:column; gap:16px; border:1px solid var(--pf-line); padding:20px; box-shadow:0 10px 32px #13293f24; overflow:auto}
.pf-switcher {left:0; top:calc(100% + 6px); width:min(464px, calc(100cqw - 48px)); max-height:min(740px, 78vh); border-radius:7px}
.pf-projects {overflow:auto; min-height:60px}
.pf-root .pf-project-pick {text-align:left; justify-content:flex-start}
.pf-entry {border-bottom:1px solid var(--pf-line); padding-block:12px; display:grid; gap:6px; grid-template-columns:minmax(0,1fr)}
.pf-entry:last-child {border:0}
.pf-root .pf-session {width:100%; justify-content:flex-start; text-align:left; padding:8px; gap:12px}
.pf-session .pf-grow {display:grid; gap:4px}
.pf-root .pf-editor {padding:12px; border-radius:5px; background:var(--sf-surface-subtle, var(--pf-base))}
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
.pf-search {display:flex; position:relative; align-items:center; width:216px}
.pf-search svg {position:absolute; left:12px; color:var(--pf-muted)}
.pf-root .pf-search input[type=search] {padding-left:38px}
.pf-overview {display:grid; grid-template-columns:clamp(307px,29%,400px) minmax(0,1fr); grid-template-rows:minmax(0,1fr); min-height:390px}
.pf-overview[data-blank=true] {grid-template-columns:minmax(0,1fr)}
.pf-catalog {display:flex; flex-direction:column; min-height:0; min-width:0; padding-top:18px; border-right:1px solid var(--pf-line)}
.pf-catalog > :not(.pf-index) {margin-inline:18px}
.pf-index-head {padding-bottom:14px; gap:4px}
.pf-index-head h2, .pf-compose h2,.pf-rail h2 {font:600 24px/1.4 var(--sf-font-sans, system-ui, sans-serif)}
.pf-index-head button.pf-quiet {padding:4px}
.pf-catalog .pf-search {width:auto}
.pf-root .pf-catalog .pf-search input[type=search] {padding-block:6px; background:transparent; border-color:var(--pf-line)}
.pf-filters {display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); margin-block:10px}
.pf-root .pf-filters button {background:transparent; border:none; font-size:15px; color:var(--pf-muted); padding:4px 2px; justify-content:center; gap:5px; min-height:32px}
.pf-root .pf-filters button[aria-pressed=true] {background:var(--pf-selection); color:var(--pf-brand); font-weight:650}
.pf-filters span {font-variant-numeric:tabular-nums}
.pf-filters .pf-attention {color:var(--pf-gold); font-weight:700}
.pf-index {min-height:0; overflow:auto; scrollbar-gutter:stable; border-top:1px solid var(--pf-line)}
.pf-index-entry {position:relative; display:flex; border-bottom:1px solid var(--pf-line); transition:background .18s}
.pf-index-entry[data-selected=true] {background:var(--pf-paper); box-shadow:inset 4px 0 var(--pf-brand)}
.pf-root .pf-index-entry button {border:none; border-radius:0; background:transparent; text-align:left; font-weight:400; outline-offset:-3px}
.pf-root .pf-index-entry .pf-bookmark {display:grid; grid-template-columns:minmax(0,1fr); flex:1; padding:17px 4px 17px 19px; gap:4px}
.pf-bookmark strong {font-size:18px; line-height:1.4; font-weight:630; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden}
.pf-index-entry[data-selected=true] strong,.pf-forward:hover {color:var(--pf-brand)}
.pf-index-note {color:var(--pf-muted)}
.pf-root .pf-index-entry .pf-forward {padding:0; width:34px; color:var(--pf-brand)}
.pf-forward svg,.pf-spread-foot .pf-primary svg {transform:rotate(180deg)}
.pf-meta {justify-content:space-between}
.pf-badge {display:inline-flex; gap:7px; align-items:center; font-size:15px; font-weight:600; flex:none; color:var(--pf-muted)}
.pf-badge::before {content:""; width:8px; height:8px; background:currentColor; border-radius:100%}
.pf-running,.pf-done {color:var(--pf-brand)}
.pf-review {color:var(--pf-gold)}
.pf-blocked {color:var(--pf-error)}
.pf-pending::before {background:none; box-shadow:inset 0 0 0 1px}
.pf-review::before,.pf-blocked::before {border-radius:1px; transform:rotate(45deg)}
.pf-running::before {animation:pfPulse 2.8s ease-in-out infinite}
@keyframes pfPulse {50% {opacity:.5; box-shadow:0 0 0 4px var(--pf-selection)}}
.pf-spread,.pf-compose {display:flex; flex-direction:column; min-height:0; min-width:0; gap:14px; background:var(--pf-paper); padding:18px var(--pf-gap); overflow:auto}
.pf-spread {animation:pfTurn .28s ease-out both}
@keyframes pfTurn {from{opacity:.35;transform:translateY(6px)}}
.pf-spread-head {min-width:0}
.pf-spread-head .pf-quiet {min-height:32px; padding-block:0; color:var(--pf-brand)}
.pf-spread-head h2 {font:600 clamp(24px,2.55cqw,40px)/1.35 var(--sf-font-sans, system-ui, sans-serif); margin:6px 0 0 -.49em; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden}
.pf-spread .pf-artwork,.pf-spread .pf-brief {min-height:168px}
.pf-spread-foot {display:flex; align-items:center; gap:12px; border-top:1px solid var(--pf-line); padding-top:14px}
.pf-spread-foot .pf-avatar {width:40px; height:40px}
.pf-compose {padding:var(--pf-gap); gap:24px}
.pf-compose .pf-requirement {width:min(100%,760px); gap:20px}
.pf-compose textarea {min-height:120px}
.pf-invitation,.pf-brief {position:relative; flex:1; min-height:0; min-width:0; display:flex; isolation:isolate; background:var(--pf-paper); overflow:auto}
.pf-landscape {position:absolute; z-index:-1; inset:0; background-size:auto 500%; background-repeat:no-repeat; background-position:74% 0; mask-image:linear-gradient(90deg,transparent 20%,#0001 38%,#000 72%); background-color:light-dark(transparent,#05162572); background-blend-mode:multiply}
.pf-brief .pf-landscape {background-position:77% 0; inset:auto 0 0; height:72%; mask-image:linear-gradient(90deg,transparent 8%,#000 100%),linear-gradient(0deg,#000,transparent); mask-composite:intersect}
.pf-invitation-copy,.pf-brief-copy {display:flex; flex-direction:column; gap:18px; position:relative; margin:auto 0; width:min(560px,54%); padding:clamp(20px,4cqw,70px); line-height:1.8}
.pf-invitation-copy h2 {font:600 clamp(28px,3.4cqw,56px)/1.4 var(--sf-font-sans, system-ui, sans-serif)}
.pf-invitation-copy blockquote {margin:0; padding-left:16px; border-left:2px solid var(--pf-brand); max-height:168px; overflow:auto; font:16px/1.7 var(--sf-font-sans, system-ui, sans-serif)}
.pf-brief-copy {width:min(70%,740px); margin:0; align-self:flex-start; padding:var(--pf-gap); background:var(--pf-paper)}
.pf-brief-copy .pf-reason {font:600 24px/1.5 var(--sf-font-sans, system-ui, sans-serif)}
.pf-brief {background:var(--pf-soft)}
.pf-root .pf-choices legend {font-size:15px; font-weight:600; margin-bottom:6px}
.pf-choices .pf-row {overflow:auto; max-height:148px; padding:3px}
.pf-choice {padding:5px 10px; border-radius:5px; border:1px solid var(--pf-field); background:var(--pf-paper)}
.pf-choice:has(:checked) {background:var(--pf-selection); border-color:var(--pf-brand)}
.pf-choice:has(:focus-visible) {outline:none; box-shadow:0 0 0 2px var(--sf-focus-halo, var(--pf-selection))}
.pf-follow {display:grid; grid-template-columns:minmax(0,62fr) minmax(365px,38fr); grid-template-rows:minmax(0,1fr); overflow:auto; min-height:458px}
.pf-stage,.pf-preview,.pf-pane,.pf-artwork,.pf-rail {display:flex; flex-direction:column; min-width:0; min-height:0}
.pf-stage {padding:12px var(--pf-gap) 16px; gap:12px; overflow:auto}
.pf-stage > .pf-row {justify-content:space-between}
.pf-preview {flex:1; gap:12px; min-height:340px}
.pf-version-controls {display:flex; flex-wrap:wrap; gap:8px 16px; justify-content:space-between; max-height:128px; overflow:auto; padding:4px}
.pf-panes {display:flex; min-height:188px; flex:1; gap:12px}
.pf-panes[data-compare=true] {overflow-x:auto}
.pf-panes[data-compare=true] .pf-pane {min-width:200px}
.pf-pane {flex:1; gap:8px}
.pf-artwork {flex:1; gap:8px}
.pf-canvas {flex:1; min-height:0; display:grid; grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,1fr); place-items:center; background:var(--pf-soft); overflow:hidden}
.pf-canvas[data-medium=video],.pf-canvas[data-medium=image] {background:var(--sf-surface-well, var(--pf-base))}
.pf-canvas[data-medium=audio] {background:linear-gradient(135deg,#0e2f3e,#09615e); color:white}
.pf-canvas[data-medium=audio] .pf-audio {color:white}
.pf-root .pf-zoom,.pf-zoom img,.pf-canvas video {display:block; max-height:100%; height:100%; width:100%; object-fit:contain; border:0; padding:0; background:transparent; position:relative; min-height:0}
.pf-root .pf-zoom {cursor:zoom-in}
.pf-zoom svg {position:absolute; bottom:12px; right:12px; color:white; background:#12202fba; width:40px; height:40px; padding:8px; border-radius:50%}
.pf-lightbox[open] {position:fixed; left:50%; top:50%; transform:translate(-50%,-50%); z-index:20; display:flex; flex-direction:column; align-items:center; gap:12px; width:min(92vw,1100px); max-width:calc(100vw - 48px); max-height:min(860px,78vh); border:1px solid var(--pf-line); padding:16px; border-radius:8px; background:var(--pf-overlay); color:var(--pf-ink); box-shadow:0 18px 48px #0a142455}
.pf-lightbox img {max-width:100%; max-height:calc(min(860px,78vh) - 84px); min-height:0; object-fit:contain}
.pf-audio {width:min(100%,520px)}
.pf-audio audio {width:100%; min-width:0}
.pf-path,.pf-link {overflow:auto; max-width:100%; max-height:100%}
.pf-path code {overflow-wrap:anywhere; user-select:all}
.pf-manuscript {width:100%; height:100%; background:var(--pf-base); overflow:auto; padding:clamp(20px,3cqw,52px) max(4%,calc((100% - 42em)/2)); white-space:pre-wrap; font:16px/1.9 var(--sf-font-sans, system-ui, sans-serif); user-select:text}
.pf-panes[data-compare=true] .pf-manuscript {padding:20px; font-size:16px}
.pf-caption {justify-content:space-between; color:var(--pf-muted); font-size:15px; padding:4px}
.pf-caption a {flex:none; display:inline-flex; align-items:center; gap:4px}
.pf-organize {justify-content:flex-end}
.pf-rail {border-left:1px solid var(--pf-line); background:var(--pf-paper); overflow:auto; display:flex; flex-direction:column}
.pf-summary,.pf-ask {display:flex; flex-direction:column; min-width:0}
.pf-summary {flex:1 0 auto; gap:10px; padding:14px 20px}
.pf-summary > *,.pf-ask > * {flex:none}
.pf-summary summary {padding-block:6px; font-weight:600}
.pf-copy {white-space:pre-wrap; line-height:1.6}
.pf-delivery,.pf-progress,.pf-receipt {display:grid; gap:4px; border-inline-start:2px solid var(--pf-brand); padding:3px 12px; font-size:15px}
.pf-receipt {background:var(--pf-selection)}
.pf-ask {border-top:1px solid var(--pf-line); padding:16px 20px; gap:10px; flex:0 0 auto; max-height:none; overflow:visible}
.pf-root .pf-ask textarea {field-sizing:content; min-height:76px; max-height:162px; resize:none; overflow:auto}
.pf-ask .pf-choices legend {margin-bottom:2px}
.pf-ask .pf-choices .pf-row {display:flex; flex-direction:row; flex-wrap:wrap; align-items:center; max-height:168px; overflow:auto; gap:6px}
.pf-ask .pf-choice {padding:4px 10px; min-height:30px}
.pf-root .pf-ask button.pf-quiet {padding:4px 6px; color:var(--pf-brand)}
.pf-root button.pf-time {background:var(--pf-selection); border-radius:24px}
@container pf (max-width:1130px) {
  .pf-identity {max-width:none}
  .pf-tools {width:100%; gap:0}
  .pf-tools .pf-quiet {padding-inline:7px}
}
@container pf (max-width:820px) {
  .pf-follow,.pf-overview {display:flex; flex-direction:column; min-height:0; overflow-y:auto}
  .pf-stage {height:clamp(425px,64vh,720px); flex:none}
  .pf-rail {overflow:visible; border:0; flex:none}
  .pf-summary,.pf-ask {overflow:visible}
  .pf-catalog {display:grid; grid-template-columns:1fr minmax(135px, 33%); gap:10px 0; border:0; flex:none; padding-top:12px}
  .pf-catalog > :not(.pf-index) {margin-inline:14px}
  .pf-index-head {padding:0}
  .pf-catalog .pf-filters {grid-column:1/-1; margin-block:0; grid-template-columns:repeat(6,minmax(0,1fr))}
  .pf-index {grid-column:1/-1; display:flex; flex-wrap:nowrap; scrollbar-gutter:auto; overflow-x:auto; scroll-snap-type:x proximity}
  .pf-index-entry {min-width:245px; flex:1; border-right:1px solid var(--pf-line); scroll-snap-align:start}
  .pf-root .pf-index-entry .pf-bookmark {padding:10px 0 10px 14px}
  .pf-bookmark strong {-webkit-line-clamp:1}
  .pf-index-note {display:none}
  .pf-spread,.pf-invitation,.pf-compose {min-height:clamp(380px,54vh,670px)}
  .pf-compose,.pf-invitation {overflow:visible; flex:1 0 auto}
  .pf-landscape {mask-image:linear-gradient(90deg,transparent 4%,#0001 50%,black)}
  .pf-brief-copy {width:82%}
  .pf-invitation-copy {width:72%}
  .pf-bar nav {gap:0}
}
@container pf (max-width:620px) {
  .pf-bar {gap:4px; padding-block:6px}
  .pf-bar nav .pf-avatars,.pf-bar .pf-tools svg {display:none}
  .pf-identity {flex-wrap:wrap; gap:0}
  .pf-tools .pf-quiet {padding:4px; min-height:34px}
  .pf-switcher {width:calc(100cqw - 32px); padding:12px}
  .pf-catalog {grid-template-columns:minmax(0,1fr)}
  .pf-catalog .pf-filters {grid-template-columns:repeat(3,minmax(0,1fr))}
  .pf-spread-head h2 {font-size:22px}
  .pf-spread-foot {gap:6px; flex-wrap:wrap}
  .pf-invitation-copy,.pf-brief-copy {width:100%; background:var(--pf-paper)}
  .pf-invitation {padding-bottom:136px}
  .pf-landscape {inset:auto 0 0; height:220px; mask-image:linear-gradient(0deg,black,transparent)}
}
@media (prefers-reduced-motion:reduce) {.pf-root * {animation:none!important; transition:none!important}}

.pf-root{
 --tidal-ink:light-dark(#277c86,#134762);--wave-light:light-dark(#f3fff7,#66bfc3);--lit-cloud:light-dark(#fffce6,#396281);
 --sun:light-dark(#ffcc78,#ffc36c);--sky:light-dark(#a1d6db,#183d5c);
 --sheet:linear-gradient(180deg,var(--sky),var(--sf-surface) 82%);
}
.pf-root .pf-bar{z-index:6;position:relative;min-height:58px;background:var(--pf-paper);gap:4px;padding:7px var(--pf-gap)}
.pf-root .pf-identity{flex:1 1 230px;min-width:190px}
.pf-root .pf-tools{flex:none;gap:0}
.pf-root .pf-tools nav{gap:0}
.pf-avatar .folio-actor{width:100%!important;transform:scale(1.18)}
.pf-root .pf-avatar{overflow:hidden;width:34px;height:34px}
.pf-moreTools{position:relative}
.pf-moreTools summary{display:flex;align-items:center;gap:6px;list-style:none;padding:7px 9px;font-weight:550}
.pf-moreTools[open] summary{color:var(--pf-brand)}
.pf-moreTools>div{position:absolute;right:0;min-width:182px;padding:6px;background:var(--pf-paper);box-shadow:0 8px 24px #10293030;border:1px solid var(--pf-line)}
.pf-moreTools button{width:100%;justify-content:flex-start}
.pf-harbor{flex:1;min-height:560px;display:grid;grid-template-rows:minmax(264px,1.14fr) minmax(264px,1fr);isolation:isolate}
.pf-air,.pf-water{isolation:isolate;background:var(--sheet);position:relative;overflow:hidden}
.pf-air{display:flex;align-items:center;padding:6px 0 26px 5cqw}
.pf-air::after,.pf-water::after{content:"";position:absolute;inset:0;z-index:-1;background:radial-gradient(ellipse 52% 85% at 17% 40%,light-dark(rgba(255,255,255,.92),#102538ef) 0%,light-dark(rgba(255,255,255,.45),#10253890) 54%,transparent 85%)}
.sf-tidemark{position:absolute;width:100%;height:100%;inset:0;z-index:-2;color:light-dark(#286879,#a8cace)}
.pf-root button.pf-studio,.pf-water>.folio-object{position:absolute;right:2%;top:2.5%;height:94%;width:51%;background:none;padding:0;border:none;display:flex;align-items:center;justify-content:center;container-type:size}
.pf-root button.pf-studio:not(:disabled):hover{background:none;border:none}
.pf-studio .folio-object{width:min(100%,145cqh)!important;filter:drop-shadow(0 8px 6px #143d5052)}
.pf-water{position:absolute;inset:0;z-index:-1}
.pf-water>.folio-object{width:48%!important;top:50%;height:auto;transform:translateY(-50%)}
.pf-commission{width:46%;min-width:0;display:grid;gap:16px}
.pf-root .pf-commission h2{font:600 clamp(26px,3.3cqw,55px)/1.3 var(--sf-font-sans, system-ui, sans-serif);letter-spacing:.015em}
.pf-root .pf-commission :is(h2,p){display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.pf-root .pf-commission .pf-despatch{line-height:1.8;max-width:32em}
.pf-root .pf-commission .pf-goal-intro{font-size:15px;color:var(--pf-brand);-webkit-line-clamp:1}
.pf-commission .pf-row{gap:12px}
.pf-root .pf-commission .pf-primary{background:var(--pf-paper);color:var(--pf-ink);border:1px solid var(--pf-line);padding:8px 16px;border-radius:8px}
.pf-root .pf-commission .pf-primary:first-child{background:var(--sf-btn-primary-bg, var(--sf-accent));color:var(--sf-btn-primary-fg, var(--sf-ink-inv, #ffffff));box-shadow:none}
.pf-root .pf-commission .pf-primary:hover:enabled{background:var(--sf-btn-primary-hover-bg, var(--sf-accent-2, var(--sf-accent)));color:var(--sf-btn-primary-fg, var(--sf-ink-inv, #ffffff));border-color:transparent}
.pf-bench{min-width:0;min-height:0;display:flex;flex-direction:column;background:linear-gradient(0deg,var(--sf-surface-subtle),var(--pf-paper));box-shadow:0 -3px var(--pf-line),0 -5px var(--brass, var(--pf-gold))}
.pf-shelf-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:10px 3.5cqw;border-bottom:1px solid var(--pf-line)}
.pf-root .pf-shelf-top h2{font:600 24px/1.4 var(--sf-font-sans, system-ui, sans-serif)}
.pf-shelf-top .pf-search{width:clamp(140px,16cqw,230px)}
.pf-shelf-top .pf-search input{width:100%!important}
.pf-shelf-top .pf-filters{display:flex;margin:0;gap:5px;overflow:auto}
.pf-root .pf-shelf-top .pf-filters button{padding-inline:9px;border-radius:1px}
.pf-root .pf-shelf-top button[aria-pressed=true]{box-shadow:inset 0 -2px var(--brass, var(--pf-gold));color:var(--pf-ink);background:none}
.pf-shelf{flex:1;display:flex;overflow:auto;scroll-snap-type:x proximity;scroll-padding-inline:4cqw;gap:clamp(18px,3cqw,68px);padding:26px 4cqw 6px;min-height:0;scrollbar-width:thin}
.pf-print-wrap{position:relative;flex:0 0 clamp(232px,25.8cqw,380px);min-height:148px;scroll-snap-align:start;display:flex;flex-direction:column}
.pf-root .pf-print-wrap button.pf-print{display:flex;flex:1;flex-direction:column;align-items:stretch;text-align:left;justify-content:flex-start;padding:12px 15px 10px;min-height:112px;background:var(--pf-paper);border:1px solid var(--pf-line);border-radius:1px;box-shadow:1px 2px var(--sf-surface-subtle),3px 4px var(--pf-line),0 8px 14px #112d3928;transform:rotate(-1.35deg);transition:transform .22s,box-shadow .22s}
.pf-root .pf-print-wrap:nth-child(even) button.pf-print{transform:rotate(1.2deg)}
.pf-root .pf-print-wrap[data-active=true] button.pf-print,.pf-root .pf-print-wrap button.pf-print:hover{transform:translateY(-9px);box-shadow:0 0 0 2px var(--pf-brand),0 11px 18px #112d3938}
.pf-print[aria-pressed=true]::before{content:"";position:absolute;width:15px;height:23px;background:light-dark(#be492a,#ffc36c);top:-3px;right:24px;clip-path:polygon(0 0,100% 0,100% 100%,50% 72%,0 100%)}
.pf-stock{display:flex;min-height:0;flex-direction:column;gap:6px;height:100%;overflow:hidden}
.pf-stock strong{font:600 clamp(18px,1.55cqw,24px)/1.3 var(--sf-font-sans, system-ui, sans-serif);white-space:nowrap;text-overflow:ellipsis;overflow:hidden;flex:none}
.pf-title-line{display:flex;flex-wrap:nowrap;gap:12px;line-height:1.45;padding-right:16px}
.pf-proof{min-height:0;flex:1;overflow:hidden;background:repeating-linear-gradient(transparent 0 26px,var(--pf-line) 26px 27px);position:relative}
.pf-root .pf-proof img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:50% 46%}
.pf-proof-text{line-height:27px;color:var(--pf-muted);font-size:15px;font-weight:400;white-space:pre-wrap}
.pf-root .pf-print-wrap .pf-caption-open{border:0;background:none;justify-content:space-between;padding:5px 0;gap:12px;text-align:left}
.pf-caption-open svg{transform:rotate(180deg);color:var(--pf-brand)}
.pf-root .pf-print-wrap .pf-caption-open:hover{background:none;color:var(--pf-brand)}
@media(prefers-reduced-motion:no-preference){
 .pf-studio .folio-object{animation:whale-course 10s ease-in-out infinite}
 .pf-studio:hover .folio-object{filter:drop-shadow(0 10px 9px #143d5080) brightness(1.05)}
 @keyframes whale-course{0%,100%{transform:translateY(0) rotate(-.8deg)}50%{transform:translate(1%,-1.7%) rotate(.7deg)}}
}
@container pf (max-width:996px){
 .pf-root .pf-tools .pf-quiet{padding-inline:5px}
 .pf-harbor{min-height:606px}
 .pf-shelf-top .pf-filters{order:5;flex-basis:100%}
 .pf-shelf-top .pf-search{width:clamp(130px,32cqw,280px)}
 .pf-shelf-top{gap:3px;padding-block:6px}
 .pf-root .pf-identity{max-width:100%}
 .pf-bar .pf-avatars{display:none}
}
@container pf (max-width:700px){
 .pf-harbor{grid-template-rows:330px minmax(310px,1fr);min-height:640px}
 .pf-root .pf-bar{flex-wrap:wrap;gap:0}
 .pf-root .pf-tools{max-width:100%;width:100%;justify-content:space-between}
 .pf-root .pf-tools nav{flex-wrap:nowrap;gap:2px}
 .pf-root .pf-tools summary{padding-inline:2px}
 .pf-root .pf-tools .pf-quiet{padding-inline:2px}
 .pf-root .pf-tools svg{display:none}
 .pf-air{align-items:flex-start;padding-top:20px}
 .pf-commission{width:68%;gap:12px}
 .pf-root .pf-commission .pf-despatch{-webkit-line-clamp:2;font-size:15px}
 .pf-root button.pf-studio{width:54%;height:56%;inset:auto 0 0 auto}
 .pf-commission .pf-row{align-items:start;flex-direction:column;gap:6px}
 .pf-root .pf-commission .pf-primary{padding:8px 12px}
 .pf-print-wrap{flex-basis:246px}
}


.pf-root[data-harbor=true]{background:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)),linear-gradient(180deg,var(--sky),var(--sf-bg) 55%)}
.pf-root[data-harbor=true] .pf-bar{position:relative;background:none;border:0;padding:14px 4.8cqw 6px}
.pf-root[data-harbor=true] .pf-air{background:none}
.pf-root[data-harbor=true] .pf-air::after{mask-image:linear-gradient(180deg,transparent,#000 25%,#000 75%,transparent)}
.pf-root .pf-commission .pf-goal-intro{display:flex;align-items:center;gap:8px;color:var(--pf-ink);font-weight:550;white-space:nowrap;text-overflow:ellipsis}
.pf-root .pf-commission h2{margin-left:-.49em}
.pf-root .pf-tools{width:auto}
.pf-root .pf-bar{flex-wrap:nowrap}
.pf-root .pf-air .pf-studio{top:0;height:98%}
.pf-root .pf-shelf-top .pf-search input{background:var(--pf-paper)}
.pf-root .pf-print-wrap[data-active=true] button.pf-print{box-shadow:inset 0 0 0 1px var(--brass, var(--pf-gold)),2px 4px var(--sf-surface-subtle),3px 5px var(--pf-line),0 13px 16px #112d3938}
.pf-root .pf-title-line{justify-content:space-between;padding-right:26px}
.pf-root .pf-caption-open svg{margin-right:8px}
@container pf (max-width:850px){.pf-root .pf-bar{flex-wrap:wrap}}


.pf-root .pf-studio .pf-meet{position:absolute;inset:auto 3% 5% auto;display:flex;align-items:center;gap:5px;font-size:15px;color:#fff4ce;background:#102f3eec;--brass:#ffcd76;padding:5px 12px;border-radius:3px;border:1px solid #d5b681;box-shadow:0 3px 8px #09162538}
.pf-root .pf-studio:hover .pf-meet{background:#8c4029}
.pf-team-art{position:absolute;right:3%;height:94%;width:49%;display:flex;align-items:center;justify-content:center;container-type:size}
.pf-team-art>*{width:min(95cqh,96%)!important;height:auto;filter:drop-shadow(0 12px 8px #19353a45)}
.pf-lineup{display:flex;align-items:stretch;overflow:auto;scroll-snap-type:x proximity;gap:12px;flex:1;padding:10px 3cqw 20px}
.pf-root .pf-lineup button{display:flex;flex:0 0 148px;flex-direction:column;background:none;border:none;border-radius:0;min-height:132px;scroll-snap-align:start}
.pf-root .pf-lineup [aria-pressed=true]{box-shadow:inset 0 -3px var(--brass, var(--pf-gold));background:var(--pf-selection)}
.pf-lineup .pf-clip{width:100%}
.pf-bench>.pf-shelf-top:has(.pf-hint),.pf-bench:has(.pf-lineup) .pf-shelf-top{max-height:35%;overflow:auto}
@container pf (max-width:700px){.pf-team-art{inset:auto 0 0 auto;height:56%;width:43%}.pf-studio .pf-meet{padding:2px}.pf-root .pf-commission .pf-goal-intro{font-size:15px}}

.pf-ask .pf-receipt {display:flex;align-items:flex-start;gap:8px;overflow-wrap:anywhere;border-radius:0}
.pf-receipt summary {cursor:pointer;color:var(--pf-brand)}
@media(prefers-reduced-motion:no-preference) {
 .pf-receipt .folio-object {animation:pf-fly-in .48s ease-out}
 @keyframes pf-fly-in {from{transform:translate(-18px,5px) rotate(8deg);opacity:.2}}
}
.pf-compose .pf-draft-title{display:flex;align-items:center;gap:12px}
.pf-root .pf-compose{background:linear-gradient(145deg,var(--pf-selection),transparent 40%),var(--pf-paper)}
.pf-draft-title .folio-object{filter:drop-shadow(0 6px 4px #211e1930)}
.pf-compose .pf-draft-title h2{font:600 clamp(24px,2.75cqw,32px)/1.4 var(--sf-font-sans, system-ui, sans-serif)}
.pf-air .pf-commission{max-height:100%;overflow-y:auto;scrollbar-width:thin}
@container pf (max-width:700px) {
 .pf-root .pf-air .pf-studio{width:48%;height:92%;inset:auto 0 0 auto}
 .pf-root .pf-studio .pf-meet{padding:4px 8px}
 .pf-root .pf-commission{width:49%;gap:9px}
 .pf-root .pf-commission h2{font-size:clamp(20px,4.1cqw,28px);margin-left:0}
 .pf-root .pf-tools{gap:6px}
 .pf-root .pf-tools nav{gap:6px}
 .pf-root .pf-tools button.pf-quiet,.pf-root .pf-tools summary{padding:6px}
 .pf-root .pf-bar {row-gap:4px}
}
@container pf (max-width:530px) {
 .pf-root .pf-air .pf-studio{height:75%}
 .pf-root .pf-tools{width:100%;justify-content:space-between}
 .pf-root .pf-commission{width:54%}
 .pf-root .pf-commission button{padding:5px 7px}
 .pf-root .pf-harbor{min-height:608px}
 .pf-root .pf-draft-title .folio-object{width:96px!important}
}
.pf-root .pf-easel,.pf-unstamped{position:absolute;inset:4% 4% 8% 51%;display:flex;min-width:0}
.pf-unstamped{align-items:center;justify-content:center;filter:drop-shadow(1px 12px 12px #0b293549)}
.pf-unstamped .folio-object{width:min(38cqw,43vh)!important}
.pf-root .pf-easel .pf-artwork{padding:8px 8px 5px;background:var(--pf-paper);box-shadow:0 1px 2px #1d181a40,2px 9px 17px #10212c4d,4px 4px 0 var(--pf-line);gap:4px}
.pf-root .pf-easel .pf-caption{padding:0 6px}
.pf-easel .pf-manuscript{padding:16px 24px;font-size:16px;line-height:1.85}
.pf-easel .pf-audio{max-width:100%}
.pf-easel audio{max-width:100%}
.pf-easel .pf-canvas[data-medium=image]{background:linear-gradient(115deg,var(--pf-base),var(--pf-selection))}
.pf-easel .pf-canvas[data-medium=image] .pf-zoom{background:transparent;padding:0}
.pf-root .pf-commission .pf-unpin{background:none;border:0;padding:0;min-height:30px;justify-self:start;font-weight:650;color:var(--pf-brand)}
.pf-root .pf-harbor[data-reading=true] .pf-commission{gap:8px;padding-right:12px}
.pf-harbor[data-reading=true] .pf-air{padding-block:10px 18px}
.pf-root .pf-commission .pf-versions{min-width:0;max-width:100%}
.pf-root .pf-commission .pf-versions select{width:min(100%,25em);padding:4px 9px;text-overflow:ellipsis;background:var(--pf-paper);border-color:var(--pf-line)}
.pf-root .pf-shelf-top .pf-turn{display:flex;gap:2px}
.pf-root .pf-turn button{border:0;padding:3px;background:transparent}
.pf-turn button:last-child svg{transform:rotate(180deg)}
.pf-commission .pf-station{font-size:15px;font-weight:500}
.pf-station:before{content:"";display:inline-block;width:9px;height:9px;background:var(--pf-muted);margin-right:8px;border-radius:50%}
.pf-station[data-mode=active]:before {background:var(--pf-brand)}
.pf-stock .pf-medium{display:flex;align-items:center;gap:.6em;height:100%;line-height:1.6;font-size:15px;background:var(--pf-paper)}
.pf-stock .pf-medium svg{color:var(--pf-brand)}
.pf-root [data-medium=text] button.pf-print{background:linear-gradient(to right,transparent 24px,#a5493b55 24px 25px,transparent 25px),var(--pf-paper);padding-left:34px}
.pf-root [data-medium=letter] button.pf-print{background:linear-gradient(165deg,var(--sf-surface-subtle) 30%,var(--sf-surface-well))}
.pf-root [data-medium=letter] .pf-proof{background:none;padding-right:35px}
.pf-root [data-medium=letter] button.pf-print:after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(152deg,transparent 0 59%,#7d604b52 59.25%,transparent 59.5%),linear-gradient(28deg,transparent 0 59%,#7d604b52 59.25%,transparent 59.5%);mask-image:linear-gradient(90deg,transparent 30%,#000)}
.pf-wax{display:grid;place-items:center;position:absolute;bottom:12px;right:14px;width:34px;aspect-ratio:1;z-index:1;color:#ffdfae;background:radial-gradient(circle at 75% 10%,#df8d59,#b23723 58%,#72251a);box-shadow:1px 3px 4px #2218145a,inset 0 0 0 2px #bc5435,inset 0 0 0 3px #7a271c;border-radius:50% 47% 46% 44%;transform:rotate(-16deg);--brass:#ffe7a8}
.pf-root .pf-folio-seal{display:grid;place-items:center;position:absolute;right:8%;bottom:12%;width:2em;aspect-ratio:1;border:4px double currentColor;color:light-dark(#a43321,#ffb186);background:var(--pf-paper);font:700 24px var(--sf-font-sans, system-ui, sans-serif);transform:rotate(9deg);z-index:2}
.pf-root .pf-print-wrap[data-medium=image] button.pf-print{padding:7px}
.pf-root .pf-print-wrap[data-medium=image] .pf-proof {position:absolute;inset:7px;background:none}
.pf-root .pf-print-wrap[data-medium=image] .pf-title-line,.pf-root .pf-print-wrap[data-medium=image] strong{position:relative;z-index:1;align-self:start;background:var(--pf-paper);padding:2px 8px 5px;max-width:90%;color:var(--pf-ink)}
.pf-root .pf-print-wrap[data-medium=image] .pf-title-line{padding-right:12px}
.pf-print[aria-pressed=true]::before{z-index:3}
.pf-root .pf-print-wrap[data-medium=image] strong{margin-top:-6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-root .pf-print-wrap[data-medium=image] .pf-proof img{object-position:center}
@container pf (max-width:996px) {
 .pf-root .pf-shelf-top .pf-search{width:clamp(120px,24cqw,230px)}
 .pf-shelf-top .pf-filters{flex-wrap:nowrap;gap:0}
 .pf-root .pf-shelf-top .pf-filters button{padding-inline:7px;white-space:nowrap}
}
@container pf (max-width:700px) {
 .pf-root .pf-easel{inset:4% 3% 9% 50%}
 .pf-easel .pf-manuscript{padding:10px 14px;font-size:15px}
 .pf-root .pf-easel .pf-caption .pf-clip{display:none}
 .pf-root .pf-harbor[data-reading=true] .pf-commission .pf-despatch{-webkit-line-clamp:1}
}
@container pf (max-width:530px) {
 .pf-root .pf-harbor[data-reading=true] .pf-air:has(.pf-easel){padding:8px 3%;display:flex;flex-direction:column;align-items:stretch;gap:10px}
 .pf-root .pf-harbor[data-reading=true] .pf-air:has(.pf-easel) .pf-commission{width:100%;display:flex;flex-wrap:wrap;align-items:center;overflow:auto;max-height:122px;gap:4px}
 .pf-root .pf-harbor[data-reading=true] .pf-air:has(.pf-easel) .pf-commission :is(.pf-despatch,.pf-goal-intro,h2){display:none}
 .pf-root .pf-easel{position:static;order:2;flex:1;min-height:0}
 .pf-root .pf-harbor[data-reading=true] .pf-commission .pf-row{flex-direction:row}
 .pf-root .pf-shelf-top{padding-inline:8px}
 .pf-root .pf-shelf-top h2{font-size:18px}
 .pf-root .pf-shelf-top .pf-search{width:102px}
 .pf-root .pf-shelf-top .pf-quiet{padding-inline:4px}
}
@media(prefers-reduced-motion:no-preference){
 .pf-easel,.pf-unstamped{animation:pf-uncover .36s cubic-bezier(.2,.8,.3,1)}
 @keyframes pf-uncover{from{opacity:0;transform:translateY(20px) rotate(2deg)}}
}
.pf-root .pf-pin {border:0;background:none;--brass:transparent;color:var(--pf-muted);padding:4px}
.pf-root .pf-pin[aria-pressed=true]{--brass:var(--pf-gold);color:var(--pf-gold)}
.pf-arrivals{font-size:15px;color:var(--pf-gold);padding-left:42px}
.pf-root .pf-switcher{border-radius:2px;background:var(--pf-overlay)}
.pf-root .pf-first .pf-invitation-copy{max-width:570px}
.pf-start-form label{display:flex;flex-direction:column;gap:6px}
.pf-first .pf-start-form{gap:18px}
.pf-first .pf-start-form :is(textarea,input){background:var(--pf-paper)}
.pf-invitation-copy p,.pf-commission .pf-despatch{text-wrap:pretty}
.pf-commission .pf-despatch{font-size:clamp(16px,1.4cqw,21px)}
.pf-root .pf-commission h2{margin-left:0}
.pf-image-hint{display:flex;gap:6px;align-items:center;position:absolute;bottom:10px;left:12px;color:var(--pf-muted);font-size:15px}
.pf-root .pf-proof-text{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.pf-root .pf-proof img[hidden]{display:none}
.sf-orrery{pointer-events:none;position:absolute;z-index:-2;top:41%;left:73%;width:min(36cqw,52vh);aspect-ratio:1;transform:translate(-50%,-50%)}
.sf-tidemark{pointer-events:none}
.sf-tidemark .sf-dust{display:none}
.n1-shell[data-theme=dark] .pf-root{--sky:#0b2341;--sun:#a5dbe8}
.n1-shell[data-theme=dark] .sf-orrery{--brass:#bfd9fb;filter:drop-shadow(0 2px 17px #7fb5ff7a)}
.n1-shell[data-theme=dark] .sf-dust{display:block}
.n1-shell[data-theme=dark] .sf-tidemark .sf-cloudbank{opacity:.18}
@media(prefers-reduced-motion:no-preference){
 .sf-tidemark .sf-cloudbank{animation:pf-drift 44s ease-in-out infinite alternate}
 .sf-dust path:nth-child(4n+1){animation:pf-stellar 5.4s ease-in-out infinite alternate}
 .sf-dust path:nth-child(4n+3){animation:pf-stellar 6.2s ease-in-out -3s infinite alternate-reverse}
 .pf-station[data-mode=active]:before{animation:pf-stellar 1.6s ease-in-out infinite alternate}
 @keyframes pf-drift{from{transform:translateX(-18px)}to{transform:translateX(27px)}}
 @keyframes pf-stellar{from{opacity:.32}to{opacity:1}}
}

.pf-root .pf-switcher{width:min(536px,calc(100cqw - 46px));gap:12px;background:var(--pf-overlay);padding:15px;box-shadow:0 14px 45px #152f3c30}
.pf-switcher .pf-projects{border-top:1px solid var(--pf-line)}
.pf-switcher .pf-entry{padding:9px 2px}
.pf-root .pf-switcher .pf-project-pick{flex:1;line-height:1.5;font-weight:600;padding:6px}
.pf-root .pf-entry:has([aria-current=true]){border-left:3px solid var(--pf-brand);background:var(--pf-soft)}
.pf-root .pf-entry .pf-project-pick[aria-current=true]{border:none;background:none;color:var(--pf-brand)}
.pf-root .pf-switcher .pf-quiet,.pf-root .pf-switcher .pf-danger{padding:6px}
.pf-switcher .pf-pin[aria-pressed=true]{color:var(--pf-gold)}
.sf-root.sf-dialog-portal-root .sf-dialog-panel.pf-pop > .sf-dialog-body{padding:0;gap:0;overflow:auto;scrollbar-gutter:auto}
.pf-empty-state{display:grid;gap:12px;padding:12px 0}
.pf-empty-state p{line-height:1.6}
.goal-hint-row{justify-content:flex-start}
.pf-pop .pf-editor fieldset > .pf-full{grid-column:1/-1}
.sf-dialog-panel.pf-root.pf-pop{width:min(var(--sf-dialog-w),calc(100vw - 32px));overflow:hidden;isolation:auto}
.sf-dialog-panel.pf-pop .sf-dialog-body{padding:0;overflow:auto;scrollbar-gutter:auto}
.pf-pop:not(.sf-multiview){height:auto}
.pf-pop .pf-dialog-body{max-height:none;min-height:0;overflow:visible;padding:0}
.pf-pop .pf-sheet{display:grid;grid-template-columns:clamp(180px,28%,255px) minmax(0,1fr);min-height:330px}
.pf-sheet>aside,.pf-crew>aside,.pf-pop .w3-ar-list{background:var(--sf-surface-subtle, var(--pf-base));border-right:1px solid var(--pf-line)}
.pf-pop .pf-sheet>aside{display:flex;flex-direction:column;justify-content:center;text-align:center;gap:12px;padding:20px 12px;color:var(--pf-muted)}
.pf-pop :is(.pf-sheet,.pf-crew) h2{color:var(--pf-ink);font:600 18px/26px var(--sf-font-sans, system-ui, sans-serif)}
.pf-pop .pf-sheet>section,.pf-pop .qs{display:flex;flex-direction:column;justify-content:center;padding:clamp(15px,3cqw,32px);gap:14px}
.pf-pop .pf-sheet>section textarea{height:clamp(170px,39vh,420px);max-height:55vh;resize:vertical;line-height:1.6;font-size:16px;background:var(--pf-paper);border-color:var(--pf-line)}
.pf-pop :is(.pf-primary,.pf-danger){align-self:flex-start}
.pf-pop :is(.pf-hint,.qs-hint){color:var(--pf-muted);font-size:15px;line-height:1.6}
.pf-pop .qs-ok{color:var(--pf-ink);background:var(--pf-soft);border-color:var(--pf-brand)}
.pf-pop .qs-error{color:var(--pf-error)}
.pf-pop .qs-row label{flex:1 1 144px}
.pf-pop .qs-tabs{border-bottom:1px solid var(--pf-line);padding-bottom:10px;flex-wrap:wrap}
.pf-pop .qs-tabs button[aria-selected=true]{color:var(--pf-brand);background:var(--pf-selection);font-weight:600}
.pf-pop .pf-crew{display:grid;grid-template-columns:clamp(238px,30%,330px) minmax(0,1fr);height:100%;min-height:315px}
.pf-crew>aside,.pf-crew>section{overflow:auto;display:flex;flex-direction:column;gap:14px;padding:19px;min-width:0}
.pf-crew>section{padding:clamp(18px,3cqw,36px)}
.pf-crew>aside>div{overflow:auto;min-height:110px}
.pf-pop .pf-crew .pf-session{border:0;border-bottom:1px solid var(--pf-line);border-radius:0;padding:13px 6px}
.pf-crew .pf-session[aria-pressed=true]{box-shadow:inset 3px 0 var(--pf-brand)}
.pf-pop .pf-session .pf-grow{display:grid;gap:3px}
.pf-pop .pf-session .pf-grow>span{color:var(--pf-muted);font-size:15px}
.pf-pop .pf-editor{gap:20px}
.pf-pop .pf-editor fieldset{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 16px;padding:14px 0 0;border-top:1px solid var(--pf-line)}
.pf-pop .pf-editor legend{font:600 16px/24px var(--sf-font-sans, system-ui, sans-serif);color:var(--pf-brand);padding-right:12px}
.pf-pop .pf-editor fieldset p{grid-column:1/-1}
.pf-pop .pf-role-help{background:var(--pf-soft);padding:12px 16px;border-left:3px solid var(--pf-brand)}
.pf-pop .pf-editor>.pf-row{position:sticky;bottom:-1px;padding:9px 0;background:var(--pf-paper);border-top:1px solid var(--pf-line)}
.pf-pop .pf-candidates .pf-check{padding:10px;border-bottom:1px solid var(--pf-line);display:flex;gap:12px}
.pf-pop .w3-ar-layout{gap:0}
.pf-pop :is(.w3-ar-list,.w3-ar-main){padding:18px;max-height:72vh}
.pf-pop .w3-ar-list>div{display:grid;gap:6px;padding:12px 0;border-bottom:1px solid var(--pf-line)}
.pf-pop .w3-ar-list button{font-size:15px;justify-content:start;white-space:normal}
.pf-pop .w3-ar-list>strong{font:600 18px/26px var(--sf-font-sans, system-ui, sans-serif)}
.pf-pop .w3-ar-preview{padding:18px}
.pf-rail .pf-ask{background:var(--sf-surface-subtle, var(--pf-base));border-top:3px double var(--pf-line);gap:13px}
.pf-rail .pf-address{display:flex;align-items:center;gap:12px;color:var(--pf-brand);font-weight:600}
.pf-root .pf-address button{flex:1;justify-content:flex-start;gap:9px;padding:5px 9px;min-height:40px;border-color:transparent}
.pf-address .pf-clip{flex:1;text-align:left}
.pf-rail .pf-summary h2{font:600 18px/26px var(--sf-font-sans, system-ui, sans-serif)}
.pf-rail .pf-ask .pf-choices legend{display:none}
.pf-rail .pf-addresses .pf-choice{width:100%;padding:8px;display:flex;gap:8px;border:none;border-bottom:1px solid var(--pf-line);border-radius:0}
.pf-rail .pf-choice:has(:checked){color:var(--pf-brand);background:var(--pf-selection)}
.pf-root .pf-rail .pf-ask textarea{border-color:var(--pf-line);padding:12px;min-height:95px}
@container pf (max-width:700px){
 .pf-pop :is(.pf-sheet,.pf-crew){grid-template-columns:1fr;height:auto}
 .pf-pop .pf-crew>aside,.pf-pop .w3-ar-list{max-height:236px}
 .pf-pop .pf-sheet>aside{flex-direction:row;align-items:center;flex-wrap:wrap;padding:8px}
 .pf-pop .pf-sheet>aside .folio-object{width:85px!important}
 .pf-pop .pf-editor fieldset{grid-template-columns:1fr}
}


.pf-index-head button.pf-return{color:var(--pf-brand);font-weight:600;gap:8px;padding:5px 0}
.pf-root .pf-index-head h2{font-size:18px}
.pf-catalog .pf-index-head{grid-column:1/-1}
.pf-index-head+.pf-index-head{border-top:1px solid var(--pf-line);padding-top:12px}
.pf-catalog .pf-search{grid-column:1/-1}
.pf-index{scrollbar-gutter:stable}


/* R-34 · 项目目标：三页共享同一副固定几何骨架（项目宪章文稿质感） */
.pf-pop .pf-dialog-body:has(>.pf-sheet.pf-goal){height:100%;display:flex;flex-direction:column;min-height:0;overflow:hidden}
.pf-pop .pf-sheet.pf-goal{flex:1 1 auto;height:clamp(480px,60vh,620px);min-height:0;grid-template-columns:216px minmax(0,1fr);grid-template-rows:minmax(0,1fr);overflow:hidden}
.pf-pop .pf-goal>aside.goal-side{overflow:hidden;display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:0;text-align:center;padding:18px 14px;min-height:0}
.pf-pop .pf-goal .goal-plate-slot{height:92px;flex:none;display:flex;align-items:center;justify-content:center}
.pf-pop .pf-goal .goal-plate-slot .folio-object{width:64px!important;max-height:none;display:block;margin:0;flex:none}
.pf-pop .pf-goal .goal-version-slot{min-height:64px;flex:none;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:4px}
.pf-pop .pf-goal .goal-version-badge{display:inline-flex;align-items:center;justify-content:center;max-width:100%;min-height:32px;padding:4px 12px;border:1px solid var(--atelier-brass-45,var(--pf-line));border-radius:999px;background:var(--atelier-brass-11,var(--pf-soft));color:var(--pf-ink);line-height:22px}
.pf-pop .pf-goal .goal-version-badge strong{display:block;min-width:0;font-size:15px;font-weight:600;line-height:22px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-pop .pf-goal .goal-version-note{display:block;height:24px;line-height:24px;font-size:15px;color:var(--pf-brand);white-space:nowrap}
.pf-pop .pf-goal .goal-version-note[data-dirty="false"]{visibility:hidden}
.pf-pop .pf-goal nav{display:grid;gap:6px;margin-top:14px;flex:none;width:100%}
.pf-pop .pf-goal nav button{justify-content:space-between;gap:8px;width:100%;height:44px;min-height:44px;padding:0 12px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--pf-muted);font-size:15px;font-weight:500;text-align:left;white-space:nowrap}
.pf-pop .pf-goal nav button:not(:disabled):hover{background:var(--pf-soft);border-color:var(--pf-line);color:var(--pf-ink)}
.pf-pop .pf-goal nav [aria-pressed=true]{background:var(--pf-paper);border-color:var(--atelier-brass-45,var(--pf-line));box-shadow:inset 3px 0 var(--brass,var(--pf-brand));color:var(--pf-ink);font-weight:600}
.pf-pop .pf-goal .goal-nav-label{display:inline-flex;align-items:center;gap:8px;min-width:0}
.pf-pop .pf-goal .goal-nav-label .folio-die{color:var(--pf-brand)}
.pf-pop .pf-goal nav [aria-pressed=true] .goal-nav-label .folio-die{color:var(--brass,var(--pf-brand))}
.pf-pop .pf-goal nav b{display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:24px;height:24px;padding:0 6px;border-radius:12px;background:var(--atelier-brass-14,var(--pf-selection));color:var(--pf-gold,var(--brass,var(--pf-brand)));font-size:15px;font-weight:600;line-height:24px;font-variant-numeric:tabular-nums}
.pf-tools .goal-mark{margin-left:5px;color:var(--brass)}

.pf-pop .pf-goal>section.goal-main{position:relative;display:flex;flex-direction:column;justify-content:flex-start;gap:0;overflow:hidden;min-width:0;min-height:0;height:100%;padding:18px 24px 16px}
.pf-pop .pf-goal .goal-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:64px;padding-bottom:12px;border-bottom:1px solid var(--pf-line)}
.pf-pop .pf-goal .goal-head-text{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-width:0}
.pf-pop .pf-goal .goal-head-title{display:block;font-size:19px;line-height:26px;font-weight:600;color:var(--pf-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-pop .pf-goal .goal-head-sub{display:block;font-size:15px;line-height:22px;color:var(--pf-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-pop .pf-goal .goal-head-tools{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:8px;min-height:36px;min-width:176px}
.pf-pop .pf-goal .goal-head-tools .sf-btn{font-size:15px;white-space:nowrap}

.pf-pop .pf-goal .goal-overlays{position:absolute;top:76px;right:14px;z-index:20;display:flex;flex-direction:column;align-items:flex-end;gap:8px;width:min(560px,calc(100% - 28px));pointer-events:none}
.pf-pop .pf-goal .goal-overlays>*{pointer-events:auto;max-width:100%;box-sizing:border-box;font-size:15px;line-height:1.6}
.pf-pop .pf-goal .goal-receipt{padding:8px 12px;border:1px solid var(--pf-line);border-radius:8px;background:var(--pf-paper);color:var(--pf-ink);box-shadow:0 6px 20px rgba(0,0,0,.10)}
.pf-pop .pf-goal .goal-alert{display:flex;align-items:flex-start;gap:10px;padding:8px 12px;border:1px solid var(--sf-danger-border,var(--pf-error));border-radius:8px;background:var(--sf-danger-soft,var(--pf-paper));color:var(--sf-danger,var(--pf-error));box-shadow:0 6px 20px rgba(0,0,0,.10)}
.pf-pop .pf-goal .goal-alert-text{flex:1 1 auto;min-width:0}
.pf-pop .pf-goal .goal-alert .sf-btn{flex:none}
.pf-pop .pf-goal .goal-confirm{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--sf-warn-border,var(--pf-line));border-radius:10px;background:var(--pf-paper);color:var(--pf-ink);box-shadow:0 6px 20px rgba(0,0,0,.12)}
.pf-pop .pf-goal .goal-confirm-text{display:block}
.pf-pop .pf-goal .goal-confirm-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;flex-wrap:wrap}

.pf-pop .pf-goal .goal-body{flex:1 1 auto;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding-top:12px}
.pf-pop .pf-goal .goal-empty-card{flex:none;display:flex;flex-direction:column;align-items:flex-start;gap:10px;padding:14px 16px;border:1px solid var(--pf-line);border-radius:12px;background:var(--pf-soft);color:var(--pf-muted);font-size:15px;line-height:1.7}
.pf-pop .pf-goal .goal-empty-card p{font-size:15px;line-height:1.7;margin:0;color:var(--pf-muted)}
.pf-pop .pf-goal .pf-empty-state{gap:10px;padding:0}

.pf-pop .pf-goal .goal-doc-form{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;gap:10px}
.pf-pop .pf-goal .goal-doc-card{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden;background:var(--pf-paper);border:1px solid var(--pf-line);border-radius:12px;box-shadow:0 2px 10px rgba(22,51,52,.05);transition:border-color .16s ease,box-shadow .16s ease}
.pf-pop .pf-goal .goal-doc-card:focus-within{border-color:var(--atelier-brass-60,var(--pf-line));box-shadow:0 0 0 2px var(--atelier-brass-14,var(--pf-selection)),0 2px 10px rgba(22,51,52,.05)}
.pf-pop .pf-goal .goal-doc-eyebrow{flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid var(--pf-line);background:var(--sf-surface-subtle)}
.pf-pop .pf-goal .goal-doc-label{display:inline-flex;align-items:center;gap:6px;margin:0;padding:0;min-width:0;font-size:15px;font-weight:600;line-height:22px;color:var(--pf-ink)}
.pf-pop .pf-goal .goal-doc-label .folio-die{color:var(--pf-brand)}
.pf-pop .pf-goal .goal-doc-count{flex:none;font-size:15px;line-height:22px;color:var(--pf-muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.pf-pop .pf-goal .goal-doc-textarea{display:block;flex:1 1 auto;min-height:0;width:100%;max-height:none;resize:none;border:0;border-radius:0;outline:none;background:transparent;padding:18px 22px;font-size:16px;line-height:1.85;color:var(--pf-ink);font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));box-shadow:none}
.pf-pop .pf-goal .goal-doc-textarea:focus,.pf-pop .pf-goal .goal-doc-textarea:focus-visible{border:0;outline:none;box-shadow:none}
.pf-pop .pf-goal .goal-doc-preview{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;padding:18px 26px 24px;color:var(--pf-ink);font-family:var(--atelier-serif,"Source Han Serif SC","Noto Serif SC","Songti SC","SimSun",serif);font-size:16px;line-height:1.85;scrollbar-width:thin}
.pf-pop .pf-goal .goal-doc-preview h1{font-size:22px;line-height:1.5;font-weight:700;letter-spacing:.02em;color:var(--pf-ink);margin:0 0 12px;padding:0}
.pf-pop .pf-goal .goal-doc-preview h2{font-size:19px;line-height:1.5;font-weight:650;color:var(--pf-ink);margin:20px 0 8px;padding:0 0 6px;border-bottom:1px solid var(--pf-line)}
.pf-pop .pf-goal .goal-doc-preview h3{font-size:17px;line-height:1.55;font-weight:650;color:var(--pf-ink);margin:16px 0 6px;padding:0}
.pf-pop .pf-goal .goal-doc-preview p{font-size:16px;line-height:1.85;margin:0 0 12px;white-space:pre-wrap}
.pf-pop .pf-goal .goal-doc-preview ul,.pf-pop .pf-goal .goal-doc-preview ol{margin:0 0 12px;padding:0 0 0 1.5em}
.pf-pop .pf-goal .goal-doc-preview li{font-size:16px;line-height:1.8;margin:0 0 4px}
.pf-pop .pf-goal .goal-doc-preview strong{font-weight:700}
.pf-pop .pf-goal .goal-doc-preview .goal-doc-empty{color:var(--pf-muted);font-size:16px;margin:0}
.pf-pop .pf-goal .goal-doc-status{flex:none;height:36px;display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.pf-pop .pf-goal .goal-doc-status>small{font-size:15px;line-height:22px;color:var(--pf-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.pf-pop .pf-goal .goal-doc-status-actions{display:inline-flex;align-items:center;gap:8px;flex:none;flex-wrap:nowrap}
.pf-pop .pf-goal .goal-hint-row{flex:none;align-items:center;justify-content:flex-start;gap:8px;padding:10px 12px;border:1px solid var(--pf-line);border-radius:10px;background:var(--pf-soft);font-size:15px}
.pf-pop .pf-goal .goal-hint-row p{font-size:15px;line-height:1.6;margin:0;color:var(--pf-ink)}
.pf-pop .pf-goal .goal-doc-hint{border:0;border-bottom:1px solid var(--pf-line);border-radius:0;background:var(--pf-soft)}

.pf-pop .pf-goal .goal-chat{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:8px}
.pf-pop .pf-goal .goal-stream{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable;overflow-wrap:anywhere;display:flex;flex-direction:column;gap:10px;padding:0 2px 4px}
.pf-pop .pf-goal .goal-stream>article,.pf-pop .pf-goal .goal-stream>details{flex:none}
.pf-pop .pf-goal .goal-msg,.pf-pop .pf-goal .goal-proposal{padding:12px 14px;border:1px solid var(--pf-line);border-radius:10px;background:var(--pf-paper);box-shadow:0 1px 2px rgba(22,51,52,.04);margin:0}
.pf-pop .pf-goal .goal-proposal{padding:14px 16px;border-radius:12px;box-shadow:0 1px 3px rgba(22,51,52,.04)}
.pf-pop .pf-goal .goal-msg-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.pf-pop .pf-goal .goal-msg-head strong{font-size:15px;font-weight:600;line-height:22px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--pf-ink)}
.pf-pop .pf-goal .goal-msg-head small{flex:none;font-size:15px;line-height:22px;color:var(--pf-muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.pf-pop .pf-goal .goal-msg-body{white-space:pre-wrap;font-size:15px;line-height:1.68;margin:8px 0 10px;color:var(--pf-ink);overflow-wrap:anywhere}
.pf-pop .pf-goal .goal-msg-actions{justify-content:flex-start;gap:8px}
.pf-pop .pf-goal .goal-reply-slot{flex:none;height:36px;display:flex;align-items:center;justify-content:flex-start;gap:8px;overflow:hidden}
.pf-pop .pf-goal .goal-reply-text{flex:1 1 auto;min-width:0;font-size:15px;line-height:22px;color:var(--pf-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-pop .pf-goal .goal-composer{flex:none;display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:1px solid var(--pf-line)}
.pf-pop .pf-goal .goal-composer textarea{flex:none;width:100%;height:84px;min-height:84px;max-height:none;resize:none;border:1px solid var(--pf-field);border-radius:10px;background:var(--sf-surface-subtle);padding:10px 12px;font-size:15px;line-height:1.55;color:var(--pf-ink);box-shadow:none}
.pf-pop .pf-goal .goal-composer textarea:focus{border-color:var(--pf-brand);background:var(--pf-paper);box-shadow:0 0 0 2px var(--atelier-accent-24, var(--sf-focus-halo))}
.pf-pop .pf-goal .goal-composer-meta{height:28px;display:flex;align-items:center;min-width:0}
.pf-pop .pf-goal .goal-composer-meta small{font-size:15px;line-height:28px;color:var(--pf-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}

.pf-pop .pf-goal .goal-proposal-title{font-size:17px;line-height:24px;font-weight:650;color:var(--pf-ink);margin:0 0 6px;padding:0}
.pf-pop .pf-goal .goal-proposal-rationale{font-size:15px;line-height:1.65;color:var(--pf-muted);margin:0 0 4px}
.pf-pop .pf-goal .goal-compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px;margin:12px 0}
.pf-pop .pf-goal .goal-compare>div{padding:12px 14px;background:var(--sf-surface-subtle);border:1px solid var(--pf-line);border-top:2px solid var(--pf-line);border-radius:0 0 8px 8px}
.pf-pop .pf-goal .goal-compare>div+div{border-top-color:var(--brass,var(--pf-gold));background:var(--atelier-brass-11,var(--pf-soft))}
.pf-pop .pf-goal .goal-compare strong{display:block;font-size:15px;line-height:22px;font-weight:600;color:var(--pf-ink)}
.pf-pop .pf-goal .goal-compare p{white-space:pre-wrap;font-size:15px;line-height:1.65;margin:8px 0 0;color:var(--pf-ink);overflow-wrap:anywhere}
.pf-pop .pf-goal .goal-proposal-actions{justify-content:flex-start;gap:8px;margin-top:10px}
.pf-pop .pf-goal .goal-proposal label{display:grid;gap:6px;margin-top:10px;padding:0;font-size:15px;line-height:22px;color:var(--pf-ink)}
.pf-pop .pf-goal .goal-proposal label input{width:100%;min-height:36px;padding:6px 10px;border:1px solid var(--pf-field);border-radius:8px;background:var(--sf-surface-subtle);font-size:15px;line-height:22px;color:var(--pf-ink)}
.pf-pop .pf-goal .goal-stale-note{font-size:15px;line-height:1.6;margin:8px 0 0;color:var(--pf-error)}
.pf-pop .pf-goal .goal-draft-banner{margin:0}
.pf-pop .pf-goal .goal-proposal .goal-draft-banner{margin:10px 0 0}
.pf-pop .pf-goal details.goal-processed{border:1px solid var(--pf-line);border-radius:10px;background:var(--pf-paper);margin:0}
.pf-pop .pf-goal details.goal-processed>summary{display:flex;align-items:center;gap:8px;padding:12px 14px;font-size:15px;line-height:22px;font-weight:500;color:var(--pf-ink);list-style:none;cursor:pointer}
.pf-pop .pf-goal details.goal-processed>summary::-webkit-details-marker{display:none}
.pf-pop .pf-goal details.goal-processed>summary::marker{content:""}
.pf-pop .pf-goal .goal-chev{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;font-size:16px;line-height:16px;color:var(--pf-muted);transition:transform .16s ease}
.pf-pop .pf-goal details.goal-processed[open] .goal-chev{transform:rotate(90deg)}
.pf-pop .pf-goal .goal-processed-title{flex:1 1 auto;min-width:0;font-size:15px;line-height:22px;overflow-wrap:anywhere}
.pf-pop .pf-goal details.goal-processed>p{padding:0 14px 14px 38px;margin:0;font-size:15px;line-height:1.65;white-space:pre-wrap;color:var(--pf-ink);overflow-wrap:anywhere}

.pf-pop .goal-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-width:0;flex-wrap:nowrap}
.pf-pop .goal-footer .goal-foot-hint{flex:1 1 auto;min-width:0;font-size:15px;line-height:22px;color:var(--pf-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-pop .goal-footer .goal-foot-actions{flex:none;display:inline-flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:nowrap;margin-left:auto}
.pf-pop .goal-footer .goal-foot-secondary{flex:none;width:88px;min-width:88px;max-width:none;padding-inline:10px;font-size:15px}
.pf-pop .goal-footer .goal-foot-primary{flex:none;width:140px;min-width:140px;max-width:none;padding-inline:10px;font-size:15px}
.pf-pop .pf-goal .goal-footer{padding-top:12px;border-top:1px solid var(--pf-line)}
.sf-dialog-panel.pf-pop .sf-dialog-foot>div:has(>.goal-footer){flex:1 1 100%;min-width:0}
@container pf (max-width:700px){
 .pf-pop .pf-sheet.pf-goal{grid-template-columns:clamp(136px,24%,168px) minmax(0,1fr)}
 .pf-pop .pf-goal>aside.goal-side{padding:14px 10px}
 .pf-pop .pf-goal nav button{padding:0 8px;gap:6px}
 .pf-pop .pf-goal .goal-nav-label .folio-die{display:none}
 .pf-pop .pf-goal .goal-version-badge{padding:4px 8px}
 .pf-pop .pf-goal>section.goal-main{padding:14px 16px 12px}
 .pf-pop .goal-footer .goal-foot-hint{display:none}
}
@container pf (max-width:560px){
 .pf-pop .pf-goal .goal-head{flex-direction:column;align-items:stretch;gap:8px}
 .pf-pop .pf-goal .goal-head-tools{width:100%;min-width:0;min-height:32px}
 .pf-pop .pf-goal .goal-head-sub{display:none}
 .pf-pop .pf-goal .goal-overlays{top:98px}
 .pf-pop .pf-goal .goal-doc-status{height:auto;min-height:36px}
}
@media (max-height:620px){
 .pf-pop .pf-goal>aside.goal-side{padding:10px 12px}
 .pf-pop .pf-goal .goal-plate-slot{height:72px}
 .pf-pop .pf-goal .goal-version-slot{min-height:56px}
 .pf-pop .pf-goal .goal-version-badge{min-height:28px;padding:2px 10px}
 .pf-pop .pf-goal .goal-version-note{height:22px;line-height:22px}
 .pf-pop .pf-goal nav{margin-top:10px;gap:4px}
 .pf-pop .pf-goal nav button{height:40px;min-height:40px}
 .pf-pop .pf-goal .goal-head{min-height:56px;padding-bottom:10px}
 .pf-pop .pf-goal .goal-overlays{top:68px}
 .pf-pop .pf-goal .goal-doc-textarea{padding:14px 18px}
 .pf-pop .pf-goal .goal-doc-preview{padding:14px 20px 18px}
}
@media (max-height:500px){
 .pf-pop .pf-goal>aside.goal-side{overflow-y:auto}
}

.pf-root.pf-review .w3-ar-layout{height:100%;grid-template-rows:minmax(0,1fr)}
.pf-review .w3-ar-layout :is(.w3-ar-list,.w3-ar-main){height:100%;max-height:none;overflow:auto}
.pf-review .ar-capture{display:grid;justify-items:center;align-content:center;gap:12px;min-height:77%;text-align:center;color:var(--pf-muted);padding:18px}
.pf-review .ar-capture strong{font:600 18px/26px var(--sf-font-sans, system-ui, sans-serif);color:var(--pf-ink)}
.pf-review .ar-capture p{max-width:31em;margin:0;line-height:1.7}
.pf-review .ar-capture .pf-primary{margin-top:9px}
@media (max-width:900px){.pf-root.pf-review .w3-ar-layout{grid-template-rows:min(22vh,185px) minmax(0,1fr)}}

/* m6 · 现场会话归属与解绑接近性（W2）：
   信息簇与操作同排内聚（动作紧随信息右侧 8px，不再把「解绑」甩到长行最右），
   点击「解绑」在原地展开行内确认条；解除后同一区域提供「重新绑定」入口。 */
.pf-root .pf-crew.pf-field-board{display:flex;flex-direction:column;gap:14px;width:100%;height:auto;min-height:0;min-width:0;padding:20px 24px 24px;overflow:auto;background:var(--pf-paper);color:var(--pf-ink)}
.pf-root .pf-field-board .pf-board-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;min-width:0;max-width:920px}
.pf-root .pf-field-board .pf-board-title{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 280px}
.pf-root .pf-field-board .pf-board-title h2{font-size:22px;font-weight:650;line-height:1.3;color:var(--pf-ink)}
.pf-root .pf-field-board .pf-hint{font-size:15px;line-height:1.6;color:var(--pf-muted)}
.pf-root .pf-plus-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;line-height:1.2;flex:none}
.pf-root .pf-plus-btn svg{display:block;flex:none}
.pf-root .pf-field-board > input[type=search]{max-width:920px}
.pf-root .pf-roster{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;min-width:0;max-width:920px}
.pf-root .pf-roster-row{display:flex;flex-direction:column;gap:8px;min-width:0;max-width:920px;padding:8px 12px;border:1px solid var(--sf-hairline,var(--pf-line));border-radius:12px;background:var(--pf-paper)}
.pf-root .pf-roster-row[data-active=true]{border-color:var(--sf-zone-line,var(--pf-line));background:var(--sf-zone-soft,var(--pf-soft));box-shadow:inset 3px 0 0 var(--sf-zone-line,var(--pf-line))}
.pf-root .pf-roster-row[data-confirming=true]{border-color:var(--sf-danger-border,var(--pf-error))}
.pf-root .pf-roster-line{display:flex;align-items:center;gap:10px;min-width:0;max-width:920px}
.pf-root .pf-roster-pick{display:inline-flex;align-items:center;justify-content:flex-start;gap:10px;flex:0 1 auto;min-width:0;max-width:100%;min-height:40px;padding:4px 6px;border-color:transparent;background:transparent;text-align:left}
.pf-root .pf-roster-pick:not(:disabled):hover{background:var(--sf-surface-hover,var(--pf-soft));border-color:transparent}
.pf-root .pf-roster-pick[aria-pressed=true]{background:transparent;border-color:transparent;font-weight:inherit}
.pf-root .pf-roster-name{display:block;min-width:0;overflow:hidden}
.pf-root .pf-roster-name strong{display:block;font-size:16px;line-height:1.35;font-weight:650;color:var(--pf-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:34ch}
.pf-root .pf-role-tag{display:inline-flex;align-items:center;flex:none;padding:1px 10px;border-radius:999px;border:1px solid var(--sf-accent-border,var(--pf-line));background:var(--sf-accent-soft,var(--pf-soft));color:var(--pf-brand);font-size:15px;line-height:1.55;font-weight:600;white-space:nowrap}
.pf-root .pf-role-tag[data-role=pm]{border-color:var(--sf-warn-border,var(--pf-line));background:var(--sf-warn-soft,var(--pf-soft));color:var(--sf-warn,var(--pf-gold))}
.pf-root .pf-role-tag[data-role=leader]{border-color:var(--sf-ok-border,var(--pf-line));background:var(--sf-ok-soft,var(--pf-soft));color:var(--sf-ok,var(--pf-brand))}
.pf-root .pf-role-tag[data-role=worker]{border-color:var(--sf-accent-border,var(--pf-line));background:var(--sf-accent-soft,var(--pf-soft));color:var(--pf-brand)}
.pf-root .pf-role-tag[data-role=archived]{border-color:var(--sf-border,var(--pf-line));background:var(--sf-surface-subtle,var(--pf-soft));color:var(--sf-ink-2,var(--pf-ink))}
.pf-root .pf-roster-row[data-archived=true]{background:var(--sf-surface-subtle,var(--pf-soft))}
.pf-root .pf-roster-archived{display:flex;flex-direction:column;gap:8px;margin-top:4px;padding-top:10px;border-top:1px dashed var(--sf-hairline,var(--pf-line))}
.pf-root .pf-roster-meta{display:block;flex:0 1 auto;min-width:0;font-size:15px;line-height:1.5;color:var(--pf-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-root .pf-roster-actions{display:inline-flex;align-items:center;gap:8px;flex:none;margin-left:8px}
.pf-root .pf-roster-actions .pf-unbind-btn{min-height:32px;padding:4px 12px;color:var(--pf-error);border-color:var(--sf-danger-border,var(--pf-line));background:var(--pf-paper)}
.pf-root .pf-roster-actions .pf-unbind-btn:not(:disabled):hover{background:var(--sf-danger-soft,var(--pf-soft));border-color:var(--pf-error)}
.pf-root .pf-roster-empty{padding:8px 2px}
.pf-root .pf-unbind-confirm{display:flex;flex-direction:column;gap:8px;min-width:0;max-width:100%;padding:10px 12px;border:1px solid var(--sf-danger-border,#FDA29B);border-radius:10px;background:var(--sf-danger-soft,#FEECEB);color:var(--pf-ink)}
.pf-root .pf-unbind-confirm p{margin:0;font-size:15px;line-height:1.6;color:var(--pf-ink)}
.pf-root .pf-unbind-confirm .pf-row{gap:8px}
.pf-root .pf-unbind-confirm button.pf-danger{background:var(--pf-paper);border-color:var(--sf-danger-border,var(--pf-error))}
.pf-root .pf-unbind-confirm button.pf-danger:not(:disabled):hover{background:var(--pf-paper);border-color:var(--pf-error)}
.pf-root .pf-rebind{display:flex;flex-direction:column;gap:8px;min-width:0;max-width:920px;padding:10px 12px;border:1px solid var(--sf-ok-border,#7CE3B8);border-radius:10px;background:var(--sf-ok-soft,#E4FBF1)}
.pf-root .pf-rebind p{margin:0;font-size:15px;line-height:1.6;color:var(--pf-ink)}
.pf-root .pf-rebind .pf-row{gap:8px}
.pf-root .pf-rebind-error{margin:0;font-size:15px;line-height:1.6;color:var(--pf-error)}
.pf-root .pf-board-editor{display:flex;flex-direction:column;gap:14px;min-width:0;max-width:920px;padding:14px 0 0;border-top:1px solid var(--sf-hairline,var(--pf-line));overflow:visible}
.pf-root .pf-board-editor > h2{font-size:20px;font-weight:650;line-height:1.35;color:var(--pf-ink)}
.pf-root .pf-editor-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0;max-width:920px}
.pf-root .pf-editor-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap;flex:1 1 240px;min-width:0}
.pf-root .pf-editor-title h2{font-size:22px;font-weight:650;line-height:1.3;color:var(--pf-ink)}
.pf-root .pf-board-editor .pf-editor{padding:0;background:transparent}
@media (max-width:700px){
 .pf-root .pf-roster-line{flex-wrap:wrap;row-gap:6px}
 .pf-root .pf-roster-actions{margin-left:0}
 .pf-root .pf-roster-name strong{max-width:24ch}
}

/* R-52 · 项目主页整页/详情加载态：居中大舞台金鲸 + 小提示；错误态柔和纸感卡。 */
.pf-root > .pf-stage-loading{flex:1 1 auto;min-height:min(420px,56vh);display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;padding:24px 20px;box-sizing:border-box}
.pf-root .pf-stage-loading .sf-loading{max-width:540px}
.pf-root .pf-stage-error-card{display:flex;flex-direction:column;align-items:center;gap:14px;max-width:420px;width:100%;padding:22px 24px;border-radius:16px;border:1px solid var(--pf-line);background:var(--pf-paper);box-shadow:0 10px 30px rgba(18,47,69,.08);text-align:center}
.pf-root .pf-stage-error-card p{margin:0;font-size:16px;line-height:24px;color:var(--pf-ink);font-weight:600;overflow-wrap:anywhere}
.pf-root .pf-stage-error-card button{min-height:34px;padding:6px 16px;font-size:15px;line-height:20px;border-radius:8px}

/* R-43 · 右侧栏「提出成果需求」弹窗（OutcomeRequestDialog）专属留白。
   旧 .pf-pop 的零内边距规则是给自带内边距的 .pf-sheet 分栏弹窗设计的；本弹窗在
    .pf-dialog-body 里直接渲染 RequirementForm（没有 pf-sheet），所以只在本弹窗专属的
   .pf-outcome-request 作用域内、以同级别更高特异性恢复外边距；不改既有 .pf-pop 规则，
   也不影响项目主页 .pf-compose 里的共用表单与其它 .pf-pop 弹窗。
   只让外层滚动容器 .sf-dialog-body 承担一次内边距（上 20 / 左右 24 / 下 20），内层
   .pf-dialog-body 保持 0，避免双倍缩进；scrollbar-gutter:stable 让滚动条槽不贴内容。 */
.sf-root.sf-dialog-portal-root .sf-dialog-panel.pf-pop.pf-outcome-request > .sf-dialog-body,
.sf-dialog-panel.pf-pop.pf-outcome-request > .sf-dialog-body{padding:20px 24px 20px;gap:0;overflow:auto;scrollbar-gutter:stable;scroll-padding-block:20px}
.sf-dialog-panel.pf-pop.pf-outcome-request .pf-dialog-body{padding:0;min-height:0;max-height:none;overflow:visible;scrollbar-gutter:auto}
.sf-dialog-panel.pf-pop.pf-outcome-request .pf-requirement{gap:var(--flow,16px)}
.sf-dialog-panel.pf-pop.pf-outcome-request .pf-requirement > .pf-row:last-child{padding-top:4px}
@media (max-width:600px),(max-height:620px){
 .sf-root.sf-dialog-portal-root .sf-dialog-panel.pf-pop.pf-outcome-request > .sf-dialog-body,
 .sf-dialog-panel.pf-pop.pf-outcome-request > .sf-dialog-body{padding:20px 16px}
}

`;
