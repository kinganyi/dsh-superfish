/** Local to the evolution workbench, including dialogs retained under the panel root. */
export const EVOLUTION_STYLES = `
.sf-evolution {
  --ev-pad: clamp(14px, 2cqw, 24px);
  --ev-rule: 1px solid var(--sf-border);
  --ev-thin: 1px solid var(--sf-hairline);
  --ev-icon: var(--sf-zone-accent);
  font-variant-numeric: tabular-nums;
}
.sf-evolution :is(.ev-view,.ev-form) { overflow-wrap:anywhere; line-height:1.6 }
.sf-evolution :is(.ev-view,.ev-form) :is(h2,h3,p,dl,dd,ol) {margin:0}
.sf-evolution :is(.ev-view,.ev-form) :is(h2,h3,strong) {color:var(--sf-ink)}
.sf-evolution :is(.ev-view,.ev-form) h2 {font-size:clamp(18px,2cqw,24px);line-height:1.45;letter-spacing:-.02em}
.sf-evolution :is(.ev-view,.ev-form) h3 {font-size:17px}
.sf-evolution :is(.ev-view,.ev-form) svg {flex:none}
.sf-evolution :is(.ev-view,.ev-form) :is(code,time) {font:12px/1.5 var(--sf-font-mono); color:var(--sf-ink-3)}
.sf-evolution :is(.ev-muted,.ev-queue-bottom) {font-size:12px; color:var(--sf-ink-3);font-weight:400}
.sf-evolution :is(.ev-filters button,.ev-step,.ev-row-item,.ev-kinds button) {
  appearance:none; border:none; color:inherit; font:inherit; background:none; cursor:pointer;
  transition:background var(--sf-dur-fast),color var(--sf-dur-fast),border-color var(--sf-dur-fast);
}
.sf-evolution :is(.ev-filters button,.ev-step,.ev-row-item,.ev-kinds button):disabled {cursor:default}
.sf-evolution :is(.ev-view,.ev-stack) {display:flex;flex-direction:column;min-width:0;gap:7px}
.sf-evolution .ev-view {gap:14px;color:var(--sf-ink-2);font-size:13px}
.sf-evolution .ev-row {display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.sf-evolution .ev-end {margin-inline-start:auto}
.sf-evolution .ev-row > :is(span,strong,p) {min-width:0}
.sf-evolution .ev-clip {min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sf-evolution .ev-panel {min-width:0;border:var(--ev-rule);background:var(--sf-surface);border-radius:var(--sf-r-panel)}
.sf-evolution .ev-toolbar {padding:14px var(--ev-pad);border-bottom:var(--ev-rule);gap:14px}
.sf-evolution .ev-toolbar > strong {font-size:15px}
.sf-evolution .ev-nav {align-items:stretch}
.sf-evolution .ev-nav .sf-tabs {flex:1 1 auto}
.sf-evolution .ev-nav > .sf-btn {align-self:center}
.sf-evolution .ev-count {min-width:2ch;text-align:left;font:600 12px var(--sf-font-mono);opacity:.9}
.sf-evolution .ev-loading {display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;min-height:200px}
.sf-evolution .ev-loading > svg {color:var(--ev-icon)}
.sf-evolution .ev-quiet {padding:36px 20px;min-height:280px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;text-align:center}
.sf-evolution .ev-quiet > svg {color:var(--ev-icon)}
.sf-evolution .ev-quiet p {max-width:33em;color:var(--sf-ink-3)}
.sf-evolution .ev-quiet .ev-row {margin-top:6px}

/* Queue navigation and selection. The risk marker remains visible while scanning. */
.sf-evolution .ev-desk {
  display:grid; grid-template-columns:clamp(268px,29%,386px) minmax(0,1fr); gap:14px;
  min-height:0; height:clamp(352px,calc(var(--sf-height,100dvh) - 355px + var(--sf-reclaimed,0px)),930px)
}
.sf-evolution .ev-queue {display:flex;flex-direction:column;min-height:0}
.sf-evolution .ev-queue-top {padding:11px 12px;border-bottom:var(--ev-rule)}
.sf-evolution .ev-queue-top .ev-end {gap:1px}
.sf-evolution .ev-step {display:grid;place-items:center;min-width:26px;height:28px;color:var(--sf-ink-2);border-radius:var(--sf-r-ctrl)}
.sf-evolution .ev-step:disabled {opacity:.35}
.sf-evolution .ev-queue-bottom {display:flex;flex-wrap:wrap;padding:11px 15px;align-items:center;border-top:var(--ev-thin)}
.sf-evolution kbd {font:500 11px/1.35 var(--sf-font-mono);color:inherit;opacity:.83;box-shadow:none;border:1px solid var(--sf-border-strong);border-radius:3px;padding:1px 4px;background:none}
.sf-evolution .ev-filters {display:inline-flex;max-width:100%;padding:2px;border-radius:var(--sf-r-ctrl);background:var(--sf-surface-well);color:var(--sf-ink-3)}
.sf-evolution .ev-filters button {font-size:12px;font-weight:550;line-height:1.5;min-height:26px;padding:3px 9px;border-radius:4px}
.sf-evolution :is(.ev-filters button,.ev-step,.ev-row-item,.ev-kinds button):not(:disabled):hover {color:var(--ev-icon);background-color:var(--sf-surface-hover)}
.sf-evolution .ev-filters button[aria-pressed=true] {background:var(--sf-surface);color:var(--sf-ink);box-shadow:var(--sf-shadow-sm)}
.sf-evolution .ev-list {position:relative;flex:1;min-height:0;overflow-y:auto}
.sf-evolution .ev-list > p {padding:16px}
.sf-evolution .ev-row-item {display:block;position:relative;text-align:left;padding:14px 16px;width:100%;border-bottom:var(--ev-thin);border-radius:0;line-height:1.5}
.sf-evolution .ev-row-item:focus-visible {outline-offset:-3px}
.sf-evolution .ev-row-item[aria-current=true] {background:var(--sf-zone-soft)}
.sf-evolution .ev-row-item[aria-current=true]::before {content:"";position:absolute;inset:12px auto 12px 0;width:3px;background:var(--ev-icon)}
.sf-evolution .ev-row-item strong {display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:14px;font-weight:600;line-height:1.55;margin-top:5px}
.sf-evolution .ev-row-item[aria-current=true] strong {color:var(--ev-icon)}
.sf-evolution :is(.ev-item-note,.ev-item-meta) {font-size:12px;color:var(--sf-ink-3)}
.sf-evolution .ev-item-note {display:block;margin-top:4px;font-size:11px}
.sf-evolution .ev-item-meta {display:flex;align-items:center;gap:10px}
.sf-evolution .ev-item-kind {display:inline-flex;align-items:center;gap:5px;font-weight:600;color:var(--ev-icon);flex:none}
.sf-evolution .ev-risk {display:inline-flex;align-items:center;gap:5px;font-size:11px;margin-inline-start:auto;white-space:nowrap}
.sf-evolution .ev-risk::before {content:"";width:5px;height:5px;background:currentColor;transform:rotate(45deg)}
.sf-evolution .ev-risk[data-risk=low]::before {background:var(--sf-ok)}
.sf-evolution .ev-risk[data-risk=medium] {color:var(--sf-warn)}
.sf-evolution .ev-risk[data-risk=high],.sf-evolution .ev-reject.sf-btn,.sf-evolution .ev-error-text {color:var(--sf-danger)}

/* The decision itself stays above its evidence. Keep the verdict visible when the text grows. */
.sf-evolution .ev-paper {display:flex;flex-direction:column;min-height:0;position:relative;isolation:isolate}
.sf-evolution .ev-sheet {flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:11px;padding:16px var(--ev-pad)}
.sf-evolution .ev-sheet > * {flex:none}
.sf-evolution .ev-byline {font-size:12px;color:var(--sf-ink-3);gap:12px}
.sf-evolution .ev-body {font-size:14px;line-height:1.85;white-space:pre-wrap}
.sf-evolution .ev-evidence {display:grid;gap:9px;border-top:var(--ev-rule);padding-top:15px;margin-top:5px}
.sf-evolution .ev-fact {display:grid;grid-template-columns:36px minmax(0,1fr);align-items:baseline;gap:10px}
.sf-evolution .ev-fact strong {font-size:12px;color:var(--sf-ink-3);font-weight:600}
.sf-evolution .ev-fact p {white-space:pre-wrap}
.sf-evolution .ev-warning {display:flex;align-items:flex-start;gap:7px;color:var(--sf-warn);line-height:1.65;font-size:12px;padding:8px 11px;background:var(--sf-warn-soft);border-inline-start:2px solid var(--sf-warn);margin-block:4px}
.sf-evolution .ev-warning > svg {margin-top:2px}
.sf-evolution .ev-warning[data-risk=high] {color:var(--sf-danger);background:var(--sf-danger-soft);border-color:currentColor}
.sf-evolution .ev-expand {min-width:0}
.sf-evolution .ev-expand > summary {display:flex;align-items:center;gap:7px;cursor:pointer;font-size:12px;color:var(--sf-ink-3);list-style:none;min-height:24px}
.sf-evolution .ev-expand > summary > strong {white-space:nowrap}
.sf-evolution .ev-expand > summary:hover {color:var(--ev-icon)}
.sf-evolution .ev-expand > summary > svg:first-child {transition:rotate var(--sf-dur-fast)}
.sf-evolution .ev-expand[open] > summary > svg:first-child {rotate:90deg}
.sf-evolution .ev-expand[open] > summary {margin-bottom:7px}
.sf-evolution .ev-checks {display:flex;gap:12px;flex-wrap:wrap}
.sf-evolution .ev-facts {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:14px}
.sf-evolution .ev-facts dt {font-size:12px;color:var(--sf-ink-3)}
.sf-evolution .ev-facts dd {margin:2px 0}
.sf-evolution .ev-verdict {flex:none;display:flex;gap:8px;align-items:center;justify-content:flex-end;flex-wrap:wrap;padding:12px var(--ev-pad);border-top:var(--ev-rule)}
.sf-evolution .ev-verdict .sf-btn {min-height:34px}
.sf-evolution .ev-verdict .sf-btn-ghost:first-child {margin-left:-7px}
.sf-evolution .ev-admission > summary {color:var(--sf-ink-3);padding-block:2px}
.sf-evolution .ev-admission > summary strong {color:var(--ev-icon)}
.sf-evolution .ev-judging {font-size:12px;color:var(--ev-icon)}
.sf-evolution .ev-sheet > .ev-judging {padding:8px 11px;background:var(--sf-zone-soft);border-inline-start:2px solid var(--ev-icon)}
.sf-evolution .ev-delegation {gap:11px;color:var(--sf-ink-2);font-size:14px}
.sf-evolution .ev-delegation .ev-warning {font-size:13px;padding:12px}
@container sf (max-width:1040px) {
  .sf-evolution .ev-proposal-actions .sf-btn kbd {display:none}
  .sf-evolution .ev-proposal-actions .sf-btn {padding-inline:9px}
}
@container sf (max-width:880px) {
  .sf-evolution .ev-proposal-actions .sf-btn svg {display:none}
}
@container sf (max-width:485px) {
  .sf-evolution .ev-proposal-actions:has([aria-haspopup=dialog]) {display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:5px}
  .sf-evolution .ev-proposal-actions:has([aria-haspopup=dialog]) .sf-btn {grid-column:span 2;margin:0}
  .sf-evolution .ev-proposal-actions:has([aria-haspopup=dialog]) .sf-btn:nth-child(n+4) {grid-column:span 3}
}
.sf-evolution :is(.ev-edit,.ev-form) label {font-size:13px;font-weight:600}
.sf-evolution :is(.ev-edit,.ev-form) > label:not(:first-child) {margin-top:6px}
.sf-evolution .ev-kinds {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,107px),1fr));gap:8px}
.sf-evolution .ev-kinds button {display:flex;justify-content:center;align-items:center;gap:6px;font-size:13px;padding:10px 5px;border-radius:6px;border:var(--ev-rule)}
.sf-evolution .ev-kinds button[aria-pressed=true] {color:var(--ev-icon);background:var(--sf-zone-soft);border-color:var(--sf-zone-line)}

/* Analysis dials, recent runs, event history. */
.sf-evolution .ev-instruments {display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
.sf-evolution .ev-instruments > div {display:flex;flex-direction:column;gap:13px;min-width:0;padding:var(--ev-pad)}
.sf-evolution .ev-instruments > div + div {border-left:var(--ev-rule)}
.sf-evolution .ev-instruments > div > .ev-row {margin-top:auto;min-height:32px;justify-content:space-between}
.sf-evolution .ev-launch {display:flex;flex-wrap:wrap;align-items:stretch;gap:8px}
.sf-evolution .ev-launch > * {min-width:0}
.sf-evolution .ev-launch > .sf-btn {flex:1 1 108px}
.sf-evolution .ev-launch > .ev-split {display:flex;position:relative;flex:1.25 1 132px}
.sf-evolution .ev-launch .sf-btn {height:36px;padding-inline:5px;justify-content:center;font-variant-numeric:tabular-nums}
.sf-evolution .ev-launch .sf-btn svg {color:var(--ev-icon)}
.sf-evolution .ev-split-main {flex:1 1 auto;border-top-right-radius:0;border-bottom-right-radius:0}
.sf-evolution .ev-split-toggle {flex:none;width:30px;padding:0;margin-left:-1px;border-top-left-radius:0;border-bottom-left-radius:0}
.sf-evolution .ev-split-toggle[aria-expanded=true] {color:var(--ev-icon);background:var(--sf-zone-soft);border-color:var(--sf-zone-line)}
.sf-evolution .ev-caret {font:600 11px/1 var(--sf-font-sans);transform:translateY(-1px)}
.sf-evolution .ev-menu {position:absolute;z-index:40;top:calc(100% + 5px);left:0;min-width:max(100%,190px);max-width:min(280px,80cqw);padding:5px;background:var(--sf-surface);color:var(--sf-ink);border:1px solid var(--sf-border);border-radius:9px;box-shadow:var(--sf-shadow-md);animation:sf-fade .13s ease-out}
.sf-evolution .ev-menu-item {display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;padding:8px 10px;border:0;border-radius:6px;background:transparent;color:var(--sf-ink);font:550 13px/1.45 var(--sf-font-sans);text-align:left;cursor:pointer}
.sf-evolution .ev-menu-item:hover:not(:disabled),.sf-evolution .ev-menu-item:focus-visible {background:var(--sf-zone-soft);color:var(--ev-icon);outline:none}
.sf-evolution .ev-menu-item:disabled {cursor:default;opacity:.55}
.sf-evolution .ev-menu-hint {font:400 11px/1.45 var(--sf-font-sans);color:var(--sf-ink-3)}
.sf-evolution .ev-stop-mark {display:inline-block;width:9px;height:9px;border-radius:2px;background:currentColor;flex:none}
.sf-evolution .ev-auto-status {font-size:12px;line-height:1.55;color:var(--sf-ink-3);padding:7px 9px;border-radius:7px;background:var(--sf-surface-well);overflow-wrap:anywhere}
.sf-evolution .ev-auto-status[data-tone=accent] {color:var(--sf-zone-accent);background:var(--sf-zone-soft)}
.sf-evolution .ev-auto-status[data-tone=ok] {color:var(--sf-ok)}
.sf-evolution .ev-auto-status[data-tone=warn] {color:var(--sf-warn)}
.sf-evolution .ev-auto-status[data-tone=danger] {color:var(--sf-danger);background:var(--sf-danger-soft)}
.sf-evolution .ev-instruments label.ev-row {cursor:pointer;font-size:12px;gap:5px}
.sf-evolution .ev-instruments input[type=checkbox] {margin:0;accent-color:var(--ev-icon)}
.sf-evolution .ev-gauge {display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.sf-evolution .ev-gauge svg {color:var(--ev-icon);width:clamp(62px,7cqw,90px);height:auto}
.sf-evolution .ev-gauge > div {flex:1 1 132px}
.sf-evolution .ev-gauge strong {font-size:14px}
.sf-evolution .ev-gauge p {color:var(--sf-ink-3);font-size:13px}
.sf-evolution .ev-gauge b {color:var(--sf-ink);font-size:22px;line-height:1.4}
.sf-evolution .ev-task,.sf-evolution .ev-batch,.sf-evolution .ev-brewing {padding:14px var(--ev-pad)}
.sf-evolution :is(.ev-task,.ev-batch,.ev-brewing):not(:last-child) {border-bottom:var(--ev-thin)}
.sf-evolution .ev-batch {display:grid;align-items:center;gap:14px;grid-template-columns:minmax(0,1fr) minmax(130px,22%) 78px}
.sf-evolution .ev-batch[data-live=true] {background:var(--sf-zone-soft)}
.sf-evolution .ev-batch-progress {display:grid;gap:5px;font:12px var(--sf-font-mono)}
.sf-evolution .ev-brewing {display:flex;align-items:flex-start;gap:14px}
.sf-evolution .ev-brewing > details {flex:1}
.sf-evolution .ev-brewing > details > summary {gap:15px}
.sf-evolution .ev-brewing summary .ev-stack {gap:4px}
.sf-evolution .ev-brewing summary strong {font-size:15px}
.sf-evolution .ev-brewing > details[open] > :not(summary) {margin:12px 0 0 31px}
.sf-evolution .ev-log {list-style:none; padding:0 var(--ev-pad)}
.sf-evolution .ev-log li {display:grid;grid-template-columns:96px 32px minmax(0,1fr);gap:16px;position:relative;padding:20px 0}
.sf-evolution .ev-log li + li {border-top:var(--ev-thin)}
.sf-evolution .ev-log time {padding-top:6px}
.sf-evolution .ev-log li:not(:last-child)::before {position:absolute;content:"";left:128px;inset-block:52px -20px;border-inline-start:1px dashed var(--sf-border-strong)}
.sf-evolution .ev-seal {display:grid;place-items:center;width:32px;height:32px;background:var(--sf-zone-soft);color:var(--ev-icon);border-radius:50%}
.sf-evolution .ev-seal[data-kind=reject_reason] {color:var(--sf-danger);background:var(--sf-danger-soft)}
.sf-evolution .ev-seal[data-kind=snooze] {color:var(--sf-warn);background:var(--sf-warn-soft)}
.sf-evolution .ev-log strong {font-size:14px}
.sf-evolution .ev-log li > .ev-stack {padding-top:4px;gap:5px}
.sf-evolution .ev-log p {white-space:pre-wrap}

@container sf (max-width:880px){
  .sf-evolution .ev-instruments {grid-template-columns:repeat(2,minmax(0,1fr))}
  .sf-evolution .ev-instruments > div:nth-child(2) {grid-row:1 / 3;grid-column:2;justify-content:center}
  .sf-evolution .ev-instruments > div:nth-child(2) > .ev-row {margin-top:0}
  .sf-evolution .ev-instruments > div:last-child {border-left:0;border-top:var(--ev-thin)}
  .sf-evolution .ev-verdict .sf-btn kbd,.sf-evolution .ev-byline .sf-btn kbd {display:none}
  .sf-evolution .ev-verdict {gap:5px}
}
@container sf (max-width:760px){
  .sf-evolution .ev-desk {grid-template-columns:minmax(0,1fr);height:auto}
  .sf-evolution .ev-queue {max-height:223px}
  .sf-evolution .ev-queue-bottom {display:none}
  .sf-evolution .ev-sheet {overflow:visible}
  .sf-evolution .ev-verdict {position:sticky;bottom:0;background:var(--sf-surface);border-radius:0 0 var(--sf-r-panel) var(--sf-r-panel)}
  .sf-evolution .ev-batch {grid-template-columns:minmax(0,1fr) auto}
  .sf-evolution .ev-batch > .ev-stack {grid-column:1 / -1}
  .sf-evolution .ev-nav .sf-tab svg {display:none}
}
@container sf (max-width:610px){
  .sf-evolution .ev-instruments {grid-template-columns:minmax(0,1fr)}
  .sf-evolution .ev-instruments > div:nth-child(2) {grid-area:auto;border-left:0;border-top:var(--ev-thin)}
  .sf-evolution .ev-nav {display:grid;grid-template-columns:minmax(0,1fr) auto}
  .sf-evolution .ev-nav .sf-tabs {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));height:auto}
  .sf-evolution .ev-nav .sf-tab {font-size:13px;padding:4px;gap:4px;justify-content:center}
  .sf-evolution .ev-brewing {flex-direction:column}
  .sf-evolution .ev-brewing > details {width:100%}
  .sf-evolution .ev-brewing > details[open] > :not(summary) {margin-left:0}
  .sf-evolution .ev-log li {grid-template-columns:32px minmax(0,1fr);gap:0 12px}
  .sf-evolution .ev-log li > time {grid-column:2;padding:0}
  .sf-evolution .ev-log .ev-seal {grid-area:1 / 1 / 3 / 2}
  .sf-evolution .ev-log li:not(:last-child)::before {left:16px}
}
@container sf (max-width:440px){
  .sf-evolution .ev-verdict .sf-btn {padding-inline:7px;font-size:12px}
  .sf-evolution .ev-verdict .sf-btn svg {display:none}
  .sf-evolution .ev-verdict .ev-end {margin-inline-start:0}
  .sf-evolution .ev-verdict {justify-content:space-between;padding-inline:9px}
}
@media (prefers-reduced-motion:no-preference){
  .sf-evolution .ev-sheet,.sf-evolution .ev-view > .ev-panel {animation:ev-arrive 165ms var(--sf-ease)}
  .sf-evolution .ev-wave {animation:ev-ripple 6s linear infinite}
  .sf-evolution .ev-wave:last-child {animation-duration:8s;animation-direction:reverse}
  .sf-evolution .ev-boat {animation:ev-rock 3s ease-in-out infinite;transform-origin:50% 65%}
}
@keyframes ev-arrive {from{opacity:.4;transform:translateY(3px)} to{opacity:1;transform:none}}
@keyframes ev-ripple {to{transform:translateX(-100px)}}
@keyframes ev-rock {0%,100%{transform:rotate(-3deg)}50%{transform:rotate(3deg) translateY(-2px)}}
.sf-evolution .ev-signal-error {padding:12px var(--ev-pad) 0}
.sf-evolution .ev-signal-pager {
  display:flex; align-items:center; justify-content:center; gap:10px; flex-wrap:wrap;
  padding:10px var(--ev-pad) 16px; border-top:var(--ev-thin);
}
`;
