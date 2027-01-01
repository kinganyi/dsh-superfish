import type { CSSProperties } from "react";

/**
 * Bridge external `--sf-*` consumers (shared Badges, inline styles, window primitives) to the
 * evolution-local `--ev-*` palette. Values reference `var(--ev-*)` so ancestor `data-theme` /
 * `.dark` / DSH dark-attribute switches flip them synchronously in CSS without React state.
 */
export const EVOLUTION_SF_BRIDGE_VARS = {
  "--sf-bg": "var(--ev-bg)",
  "--sf-surface": "var(--ev-surface)",
  "--sf-surface-subtle": "var(--ev-surface-subtle)",
  "--sf-surface-hover": "var(--ev-surface-hover)",
  "--sf-surface-well": "var(--ev-surface-well)",
  "--sf-code-well": "var(--ev-surface-subtle)",
  "--sf-sidebar": "var(--ev-surface-subtle)",
  "--sf-border": "var(--ev-border)",
  "--sf-border-strong": "var(--ev-border-strong)",
  "--sf-hairline": "var(--ev-hairline)",
  "--sf-ink": "var(--ev-ink)",
  "--sf-ink-2": "var(--ev-ink-2)",
  "--sf-ink-3": "var(--ev-ink-3)",
  "--sf-ink-inv": "var(--ev-btn-primary-fg)",
  "--sf-accent": "var(--ev-accent-strong)",
  "--sf-accent-2": "var(--ev-accent-strong)",
  "--sf-accent-soft": "var(--ev-accent-soft)",
  "--sf-accent-border": "var(--ev-sel-border)",
  "--sf-zone-accent": "var(--ev-accent)",
  "--sf-zone-accent-2": "var(--ev-accent-strong)",
  "--sf-zone-soft": "var(--ev-accent-soft)",
  "--sf-zone-line": "var(--ev-sel-border)",
  "--sf-btn-primary-bg": "var(--ev-btn-primary-bg)",
  "--sf-btn-primary-fg": "var(--ev-btn-primary-fg)",
  "--sf-btn-primary-hover-bg": "var(--ev-btn-primary-hover)",
  "--sf-ok": "var(--ev-ok)",
  "--sf-ok-soft": "var(--ev-ok-soft)",
  "--sf-ok-border": "var(--ev-ok-border)",
  "--sf-warn": "var(--ev-warn)",
  "--sf-warn-soft": "var(--ev-warn-soft)",
  "--sf-warn-border": "var(--ev-warn-border)",
  "--sf-danger": "var(--ev-danger)",
  "--sf-danger-soft": "var(--ev-danger-soft)",
  "--sf-danger-border": "var(--ev-danger-border)",
  "--sf-focus-ring": "var(--ev-focus-ring)",
  "--sf-focus-halo": "var(--ev-focus-halo)",
  "--sf-r-panel": "12px",
  "--sf-r-ctrl": "8px",
  "--sf-dur-fast": "150ms",
  "--sf-dur": "150ms",
} as unknown as CSSProperties;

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
.sf-evolution :is(.ev-view,.ev-form) h3 {font-size:16px}
.sf-evolution :is(.ev-view,.ev-form) svg {flex:none}
.sf-evolution :is(.ev-view,.ev-form) :is(code,time) {font:15px/1.5 var(--sf-font-mono); color:var(--sf-ink-2)}
.sf-evolution :is(.ev-muted,.ev-queue-bottom) {font-size:15px; color:var(--sf-ink-2);font-weight:400}
.sf-evolution :is(.ev-filters button,.ev-step,.ev-row-item,.ev-kinds button) {
  appearance:none; border:none; color:inherit; font:inherit; background:none; cursor:pointer;
  transition:background var(--sf-dur-fast),color var(--sf-dur-fast),border-color var(--sf-dur-fast);
}
.sf-evolution :is(.ev-filters button,.ev-step,.ev-row-item,.ev-kinds button):disabled {cursor:default}
.sf-evolution :is(.ev-view,.ev-stack) {display:flex;flex-direction:column;min-width:0;gap:8px}
.sf-evolution .ev-view {gap:12px;color:var(--sf-ink-2);font-size:15px}
.sf-evolution .ev-row {display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.sf-evolution .ev-end {margin-inline-start:auto}
.sf-evolution .ev-row > :is(span,strong,p) {min-width:0}
.sf-evolution .ev-clip {min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sf-evolution .ev-panel {min-width:0;border:var(--ev-rule);background:var(--sf-surface);border-radius:var(--sf-r-panel)}
.sf-evolution .ev-toolbar {padding:12px var(--ev-pad);border-bottom:var(--ev-rule);gap:12px}
.sf-evolution .ev-toolbar > strong {font-size:15px}
.sf-evolution .ev-nav {align-items:stretch;flex:none}
.sf-evolution .ev-nav .sf-tabs {flex:1 1 auto}
.sf-evolution .ev-nav > .sf-btn {align-self:center}
.sf-evolution .ev-count {min-width:2ch;text-align:left;font:600 15px var(--sf-font-mono);opacity:.9}
.sf-evolution .ev-loading {display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;min-height:200px}
.sf-evolution .ev-loading > svg {color:var(--ev-icon)}
.sf-evolution .ev-quiet {padding:36px 20px;min-height:280px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;text-align:center}
.sf-evolution .ev-quiet > svg {color:var(--ev-icon)}
.sf-evolution .ev-quiet p {max-width:33em;color:var(--sf-ink-2)}
.sf-evolution .ev-quiet .ev-row {margin-top:8px}

/* Queue navigation and selection. The risk marker remains visible while scanning. */
.sf-evolution .ev-desk {
  display:grid; grid-template-columns:clamp(268px,29%,386px) minmax(0,1fr); grid-template-rows:minmax(0,1fr); gap:12px;
  flex:1 1 auto; min-height:0; height:auto; max-height:none; overflow:hidden;
}
.sf-evolution .ev-queue {display:flex;flex-direction:column;min-height:0;overflow:hidden}
.sf-evolution .ev-queue-top {flex:none;padding:12px;border-bottom:var(--ev-rule)}
.sf-evolution .ev-queue-top .ev-end {gap:1px}
.sf-evolution .ev-step {display:grid;place-items:center;min-width:32px;height:32px;color:var(--sf-ink-2);border-radius:var(--sf-r-ctrl)}
.sf-evolution .ev-step:disabled {opacity:.35}
.sf-evolution .ev-queue-bottom {flex:none;display:flex;flex-wrap:wrap;padding:12px 16px;align-items:center;border-top:var(--ev-thin)}
.sf-evolution kbd {font:500 15px/1.35 var(--sf-font-mono);color:inherit;opacity:.83;box-shadow:none;border:1px solid var(--sf-border-strong);border-radius:3px;padding:1px 4px;background:none}
.sf-evolution .ev-filters {display:inline-flex;max-width:100%;padding:2px;border-radius:var(--sf-r-ctrl);background:var(--sf-surface-well);color:var(--sf-ink-2)}
.sf-evolution .ev-filters button {font-size:15px;font-weight:500;line-height:22px;min-height:32px;padding:4px 8px;border-radius:8px}
.sf-evolution :is(.ev-filters button,.ev-step,.ev-row-item,.ev-kinds button):not(:disabled):hover {color:var(--ev-icon);background-color:var(--sf-surface-hover)}
.sf-evolution .ev-filters button[aria-pressed=true] {background:var(--sf-surface);color:var(--sf-ink);box-shadow:var(--sf-shadow-sm)}
.sf-evolution .ev-list {position:relative;flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.sf-evolution .ev-list > p {padding:16px}
.sf-evolution .ev-row-item {display:block;position:relative;text-align:left;padding:12px 16px;width:100%;border-bottom:var(--ev-thin);border-radius:0;line-height:1.5}
.sf-evolution .ev-row-item:focus-visible {outline-offset:-3px}
.sf-evolution .ev-row-item[aria-current=true] {background:var(--sf-zone-soft)}
.sf-evolution .ev-row-item[aria-current=true]::before {content:"";position:absolute;inset:12px auto 12px 0;width:3px;background:var(--ev-icon)}
.sf-evolution .ev-row-item strong {display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:15px;font-weight:600;line-height:1.55;margin-top:4px}
.sf-evolution .ev-row-item[aria-current=true] strong {color:var(--ev-icon)}
.sf-evolution :is(.ev-item-note,.ev-item-meta) {font-size:15px;color:var(--sf-ink-2)}
.sf-evolution .ev-item-note {display:block;margin-top:4px;font-size:15px}
.sf-evolution .ev-item-meta {display:flex;align-items:center;gap:8px}
.sf-evolution .ev-item-kind {display:inline-flex;align-items:center;gap:4px;font-weight:600;color:var(--ev-icon);flex:none}
.sf-evolution .ev-risk {display:inline-flex;align-items:center;gap:4px;font-size:15px;margin-inline-start:auto;white-space:nowrap}
.sf-evolution .ev-risk::before {content:"";width:5px;height:5px;background:currentColor;transform:rotate(45deg)}
.sf-evolution .ev-risk[data-risk=low]::before {background:var(--sf-ok)}
.sf-evolution .ev-risk[data-risk=medium] {color:var(--sf-warn)}
.sf-evolution .ev-risk[data-risk=high],.sf-evolution .ev-reject.sf-btn,.sf-evolution .ev-error-text {color:var(--sf-danger)}

/* The decision itself stays above its evidence. Keep the verdict visible when the text grows. */
.sf-evolution .ev-paper {display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;position:relative;isolation:isolate}
.sf-evolution .ev-sheet {flex:1 1 auto;min-height:0;overflow:hidden;display:flex;flex-direction:column}
.sf-evolution .ev-sheet-body {flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;display:flex;flex-direction:column;gap:12px;padding:16px var(--ev-pad)}
.sf-evolution .ev-sheet-body > * {flex:none}
.sf-evolution .ev-byline {font-size:15px;color:var(--sf-ink-2);gap:12px}
.sf-evolution .ev-body {font-size:15px;line-height:1.85;white-space:pre-wrap}
.sf-evolution .ev-evidence {display:grid;gap:8px;border-top:var(--ev-rule);padding-top:16px;margin-top:4px}
.sf-evolution .ev-fact {display:grid;grid-template-columns:36px minmax(0,1fr);align-items:baseline;gap:8px}
.sf-evolution .ev-fact strong {font-size:15px;color:var(--sf-ink-2);font-weight:600}
.sf-evolution .ev-fact p {white-space:pre-wrap}
.sf-evolution .ev-warning {display:flex;align-items:flex-start;gap:8px;color:var(--sf-warn);line-height:1.65;font-size:15px;padding:8px 12px;background:var(--sf-warn-soft);border-inline-start:2px solid var(--sf-warn);margin-block:4px}
.sf-evolution .ev-warning > svg {margin-top:2px}
.sf-evolution .ev-warning[data-risk=high] {color:var(--sf-danger);background:var(--sf-danger-soft);border-color:currentColor}
.sf-evolution .ev-expand {min-width:0}
.sf-evolution .ev-expand > summary {display:flex;align-items:center;gap:8px;cursor:pointer;font-size:15px;color:var(--sf-ink-2);list-style:none;min-height:24px}
.sf-evolution .ev-expand > summary > strong {white-space:nowrap}
.sf-evolution .ev-expand > summary:hover {color:var(--ev-icon)}
.sf-evolution .ev-expand > summary > svg:first-child {transition:rotate var(--sf-dur-fast)}
.sf-evolution .ev-expand[open] > summary > svg:first-child {rotate:90deg}
.sf-evolution .ev-expand[open] > summary {margin-bottom:7px}
.sf-evolution .ev-checks {display:flex;gap:12px;flex-wrap:wrap}
.sf-evolution .ev-facts {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px}
.sf-evolution .ev-facts dt {font-size:15px;color:var(--sf-ink-2)}
.sf-evolution .ev-facts dd {margin:2px 0}
.sf-evolution .ev-verdict {flex:none;position:static;display:flex;gap:8px;align-items:center;justify-content:flex-end;flex-wrap:wrap;padding:12px var(--ev-pad);border-top:var(--ev-rule);background:var(--sf-surface)}
.sf-evolution .ev-verdict .sf-btn {min-height:36px}
.sf-evolution .ev-verdict .sf-btn-ghost:first-child {margin-left:-7px}
.sf-evolution .ev-admission > summary {color:var(--sf-ink-2);padding-block:2px}
.sf-evolution .ev-admission > summary strong {color:var(--ev-icon)}
.sf-evolution .ev-judging {font-size:15px;color:var(--ev-icon)}
.sf-evolution .ev-sheet-body > .ev-judging {padding:8px 12px;background:var(--sf-zone-soft);border-inline-start:2px solid var(--ev-icon)}
.sf-evolution .ev-delegation {gap:12px;color:var(--sf-ink-2);font-size:15px}
.sf-evolution .ev-delegation .ev-warning {font-size:15px;padding:12px}
@container sf (max-width:1040px) {
  .sf-evolution .ev-proposal-actions .sf-btn kbd {display:none}
  .sf-evolution .ev-proposal-actions .sf-btn {padding-inline:9px}
}
@container sf (max-width:880px) {
  .sf-evolution .ev-proposal-actions .sf-btn svg {display:none}
}
@container sf (max-width:485px) {
  .sf-evolution .ev-proposal-actions:has([aria-haspopup=dialog]) {display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:4px}
  .sf-evolution .ev-proposal-actions:has([aria-haspopup=dialog]) .sf-btn {grid-column:span 2;margin:0}
  .sf-evolution .ev-proposal-actions:has([aria-haspopup=dialog]) .sf-btn:nth-child(n+4) {grid-column:span 3}
}
.sf-evolution :is(.ev-edit,.ev-form) label {font-size:15px;font-weight:600}
.sf-evolution :is(.ev-edit,.ev-form) > label:not(:first-child) {margin-top:8px}
.sf-evolution .ev-kinds {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,107px),1fr));gap:8px}
.sf-evolution .ev-kinds button {display:flex;justify-content:center;align-items:center;gap:6px;font-size:15px;padding:8px;border-radius:8px;border:var(--ev-rule)}
.sf-evolution .ev-kinds button[aria-pressed=true] {color:var(--ev-icon);background:var(--sf-zone-soft);border-color:var(--sf-zone-line)}

/* Analysis dials, recent runs, event history. */
.sf-evolution .ev-instruments {display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
.sf-evolution .ev-instruments > div {display:flex;flex-direction:column;gap:12px;min-width:0;padding:var(--ev-pad)}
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
.sf-evolution .ev-caret {font:600 15px/1 var(--sf-font-sans);transform:translateY(-1px)}
.sf-evolution .ev-menu {position:absolute;z-index:40;top:calc(100% + 5px);left:0;min-width:max(100%,190px);max-width:min(280px,80cqw);padding:4px;background:var(--sf-surface);color:var(--sf-ink);border:1px solid var(--sf-border);border-radius:8px;box-shadow:var(--sf-shadow-md);animation:sf-fade .13s ease-out}
.sf-evolution .ev-menu-item {display:flex;flex-direction:column;align-items:flex-start;gap:4px;width:100%;padding:8px 12px;border:0;border-radius:8px;background:transparent;color:var(--sf-ink);font:500 15px/1.45 var(--sf-font-sans);text-align:left;cursor:pointer}
.sf-evolution .ev-menu-item:hover:not(:disabled),.sf-evolution .ev-menu-item:focus-visible {background:var(--sf-zone-soft);color:var(--ev-icon)}
.sf-evolution .ev-menu-item:disabled {cursor:default;opacity:.55}
.sf-evolution .ev-menu-hint {font:400 15px/1.45 var(--sf-font-sans);color:var(--sf-ink-2)}
.sf-evolution .ev-stop-mark {display:inline-block;width:9px;height:9px;border-radius:2px;background:currentColor;flex:none}
.sf-evolution .ev-auto-status {font-size:15px;line-height:1.55;color:var(--sf-ink-2);padding:8px 12px;border-radius:8px;background:var(--sf-surface-well);overflow-wrap:anywhere}
.sf-evolution .ev-auto-status[data-tone=accent] {color:var(--sf-zone-accent);background:var(--sf-zone-soft)}
.sf-evolution .ev-auto-status[data-tone=ok] {color:var(--sf-ok)}
.sf-evolution .ev-auto-status[data-tone=warn] {color:var(--sf-warn)}
.sf-evolution .ev-auto-status[data-tone=danger] {color:var(--sf-danger);background:var(--sf-danger-soft)}
.sf-evolution .ev-instruments label.ev-row {cursor:pointer;font-size:15px;gap:4px}
.sf-evolution .ev-instruments input[type=checkbox] {margin:0;accent-color:var(--ev-icon)}
.sf-evolution .ev-gauge {display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.sf-evolution .ev-gauge svg {color:var(--ev-icon);width:clamp(62px,7cqw,90px);height:auto}
.sf-evolution .ev-gauge > div {flex:1 1 132px}
.sf-evolution .ev-gauge strong {font-size:15px}
.sf-evolution .ev-gauge p {color:var(--sf-ink-2);font-size:15px}
.sf-evolution .ev-gauge b {color:var(--sf-ink);font-size:24px;line-height:1.4}
.sf-evolution .ev-task,.sf-evolution .ev-batch,.sf-evolution .ev-brewing {padding:12px var(--ev-pad)}
.sf-evolution :is(.ev-task,.ev-batch,.ev-brewing):not(:last-child) {border-bottom:var(--ev-thin)}
.sf-evolution .ev-batch {display:grid;align-items:center;gap:12px;grid-template-columns:minmax(0,1fr) minmax(130px,22%) 78px}
.sf-evolution .ev-batch[data-live=true] {background:var(--sf-zone-soft)}
.sf-evolution .ev-batch-progress {display:grid;gap:4px;font:15px var(--sf-font-mono)}
.sf-evolution .ev-brewing {display:flex;align-items:flex-start;gap:12px}
.sf-evolution .ev-brewing > details {flex:1}
.sf-evolution .ev-brewing > details > summary {gap:15px}
.sf-evolution .ev-brewing summary .ev-stack {gap:4px}
.sf-evolution .ev-brewing summary strong {font-size:15px}
.sf-evolution .ev-brewing > details[open] > :not(summary) {margin:12px 0 0 31px}
.sf-evolution .ev-log {list-style:none; padding:0 var(--ev-pad)}
.sf-evolution .ev-log li {display:grid;grid-template-columns:96px 32px minmax(0,1fr);gap:16px;position:relative;padding:20px 0}
.sf-evolution .ev-log li + li {border-top:var(--ev-thin)}
.sf-evolution .ev-log time {padding-top:4px}
.sf-evolution .ev-log li:not(:last-child)::before {position:absolute;content:"";left:128px;inset-block:52px -20px;border-inline-start:1px dashed var(--sf-border-strong)}
.sf-evolution .ev-seal {display:grid;place-items:center;width:32px;height:32px;background:var(--sf-zone-soft);color:var(--ev-icon);border-radius:50%}
.sf-evolution .ev-seal[data-kind=reject_reason] {color:var(--sf-danger);background:var(--sf-danger-soft)}
.sf-evolution .ev-seal[data-kind=snooze] {color:var(--sf-warn);background:var(--sf-warn-soft)}
.sf-evolution .ev-log strong {font-size:15px}
.sf-evolution .ev-log li > .ev-stack {padding-top:4px;gap:4px}
.sf-evolution .ev-log p {white-space:pre-wrap}

@container sf (max-width:880px){
  .sf-evolution .ev-instruments {grid-template-columns:repeat(2,minmax(0,1fr))}
  .sf-evolution .ev-instruments > div:nth-child(2) {grid-row:1 / 3;grid-column:2;justify-content:center}
  .sf-evolution .ev-instruments > div:nth-child(2) > .ev-row {margin-top:0}
  .sf-evolution .ev-instruments > div:last-child {border-left:0;border-top:var(--ev-thin)}
  .sf-evolution .ev-verdict .sf-btn kbd,.sf-evolution .ev-byline .sf-btn kbd {display:none}
  .sf-evolution .ev-verdict {gap:4px}
}
@container sf (max-width:760px){
  .sf-evolution .ev-desk {grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  .sf-evolution .ev-queue {max-height:min(223px,34dvh)}
  .sf-evolution .ev-queue-bottom {display:none}
  .sf-evolution .ev-sheet {overflow:hidden}
  .sf-evolution .ev-verdict {position:static;background:var(--sf-surface);border-radius:0 0 var(--sf-r-panel) var(--sf-r-panel)}
  .sf-evolution .ev-batch {grid-template-columns:minmax(0,1fr) auto}
  .sf-evolution .ev-batch > .ev-stack {grid-column:1 / -1}
  .sf-evolution .ev-nav .sf-tab svg {display:none}
}
@container sf (max-width:610px){
  .sf-evolution .ev-instruments {grid-template-columns:minmax(0,1fr)}
  .sf-evolution .ev-instruments > div:nth-child(2) {grid-area:auto;border-left:0;border-top:var(--ev-thin)}
  .sf-evolution .ev-nav {display:grid;grid-template-columns:minmax(0,1fr) auto}
  .sf-evolution .ev-nav .sf-tabs {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));height:auto}
  .sf-evolution .ev-nav .sf-tab {font-size:15px;padding:4px;gap:4px;justify-content:center}
  .sf-evolution .ev-brewing {flex-direction:column}
  .sf-evolution .ev-brewing > details {width:100%}
  .sf-evolution .ev-brewing > details[open] > :not(summary) {margin-left:0}
  .sf-evolution .ev-log li {grid-template-columns:32px minmax(0,1fr);gap:0 12px}
  .sf-evolution .ev-log li > time {grid-column:2;padding:0}
  .sf-evolution .ev-log .ev-seal {grid-area:1 / 1 / 3 / 2}
  .sf-evolution .ev-log li:not(:last-child)::before {left:16px}
}
@container sf (max-width:440px){
  .sf-evolution .ev-verdict .sf-btn {padding-inline:8px;font-size:15px}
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
  display:flex; align-items:center; justify-content:center; gap:8px; flex-wrap:wrap;
  padding:10px var(--ev-pad) 16px; border-top:var(--ev-thin);
}

.sf-evolution.sf-page{flex:1 1 0;display:flex;flex-direction:column;min-height:0;height:100%;max-height:100%;overflow:hidden;box-sizing:border-box;background:var(--sf-surface);max-width:none;gap:8px;padding-block:6px 12px}
.sf-view:has(> div > .sf-evolution.sf-page){overflow:hidden}
.n1-shell-panel > .sf-root > .sf-view:has(> div > .sf-evolution.sf-page){overflow:hidden;scrollbar-gutter:auto}
.sf-view > div:has(> .sf-evolution.sf-page){height:100%;min-height:0;overflow:hidden;display:flex;flex-direction:column}
.sf-evolution.sf-page > :not(.ev-view){flex:none}
.sf-evolution .ev-nav{align-items:center;border-bottom:1px solid var(--sf-border);gap:8px;flex:none}
.sf-evolution .ev-nav .sf-tabs{border:none}
.sf-evolution .ev-nav :is(.sf-tab,.sf-btn,.ev-count),.sf-evolution .ev-view :is(.sf-btn,.sf-chip,.ev-muted,.sf-badge,.ev-count,.sf-select-trigger,time,code){font-size:15px}
.sf-evolution .ev-view .ev-panel{border-radius:0;background:none;box-shadow:none;border-width:0 0 1px}
.sf-evolution .ev-queue{border-right:1px solid var(--sf-border)!important;background:var(--sf-bg)!important}
.sf-evolution .ev-view{flex:1 1 auto;min-height:0;min-width:0;overflow:hidden;display:flex;flex-direction:column;gap:12px}
.sf-evolution .ev-view > .ev-loading{flex:1 1 auto;min-height:0;overflow-y:auto}
.sf-evolution .ev-view > .ev-panel{flex:1 1 auto;min-height:0;overflow-y:auto}
.sf-evolution .ev-view > .ev-panel.ev-snoozed-hint{flex:none;overflow:visible}
.sf-evolution .ev-engine{flex:1 1 auto;min-height:0;min-width:0;display:flex;flex-direction:column;gap:12px;overflow-y:auto;overscroll-behavior:contain}
.sf-evolution .ev-engine > *{flex:none;min-width:0}
.sf-evolution .ev-engine > .ev-panel{flex:1 1 auto;min-height:200px;overflow-y:auto;overscroll-behavior:contain}
.sf-evolution .ev-growth{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:52% 1fr;align-items:center;gap:2%;padding:4cqw 4%;margin:0 calc(-1 * var(--sf-pad)) -12px;overflow:auto;overscroll-behavior:contain;background:radial-gradient(ellipse at 15% 78%,var(--sf-accent-soft),transparent 59%),var(--sf-bg)}
.sf-evolution .ev-nautilus{isolation:isolate;position:relative;display:flex;align-items:center;justify-content:center;aspect-ratio:1.1;width:100%;border:0;background:transparent;cursor:pointer}
.ev-nautilus .folio-object{filter:drop-shadow(2px 14px 9px var(--sf-focus-halo));transition:transform .5s}
.ev-nautilus:hover .folio-object{transform:translateY(-5px)}
.ev-shell-dial{position:absolute;z-index:-1;left:-5%;top:-1%;width:95%;aspect-ratio:1;border-radius:50%;background:repeating-conic-gradient(var(--sf-accent-2) 0 .35deg,transparent .35deg 3deg);mask-image:radial-gradient(closest-side,transparent 70%,black 95%);opacity:.55;border:4px double var(--sf-accent-2)}
.ev-lesson{display:grid;gap:24px;color:var(--sf-ink);font-size:16px}
.sf-evolution .ev-view .ev-lesson h2{font:600 24px/1.45 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));margin-bottom:12px}
.ev-lesson blockquote{margin:20px 0;padding:8px 20px;border-left:2px solid var(--sf-zone-accent);max-height:28vh;overflow:auto;white-space:pre-wrap;line-height:1.9}
.sf-evolution .ev-view .ev-lesson p{line-height:1.85;max-width:33em;margin-block:8px}
.ev-archive{font-size:15px;color:inherit}
.ev-archive summary{cursor:pointer;padding:12px 0}
.ev-archive .ev-log li{font-size:15px}
.ev-archive .ev-log li[aria-current=true]{background:var(--sf-accent-soft);box-shadow:inset 3px 0 var(--sf-zone-accent);padding-inline:12px}
.ev-archive .ev-log .ev-stack{overflow-wrap:anywhere}
@container sf (min-width:761px){.sf-evolution .ev-desk{flex:1 1 auto;min-height:0;height:auto;max-height:none}}
@container sf (max-width:760px){
 .sf-evolution .ev-nav{display:flex;flex-wrap:wrap;gap:4px;padding-bottom:8px}
 .sf-evolution .ev-nav .sf-tabs{flex-basis:100%}
 .sf-evolution .ev-growth{display:flex;flex-direction:column;gap:8px;justify-content:center;padding:18px}
 .ev-nautilus{max-width:270px}.ev-lesson{gap:12px}
}
@media(prefers-reduced-motion:no-preference){
 .ev-shell-dial{animation:sf-turn 148s linear infinite}
 @keyframes sf-turn{to{transform:rotate(360deg)}}
}

.sf-evolution .ev-wheel{position:relative;isolation:isolate;width:100%;max-width:min(98%,72vh);justify-self:center}
.ev-wheel .ev-nautilus{max-width:100%}
.sf-evolution .ev-wheel .ev-chamber{position:absolute;z-index:2;transform:translate(-50%,-50%);font:600 16px var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));color:var(--sf-ink);background:var(--sf-surface);border:1px solid var(--sf-accent-border, var(--sf-border-strong));border-radius:50%;width:clamp(29px,3cqw,40px);aspect-ratio:1;cursor:pointer;box-shadow:var(--sf-shadow-sm)}
.sf-evolution .ev-wheel .ev-chamber:is([aria-pressed=true],:hover){background:var(--sf-zone-accent);color:var(--sf-btn-primary-fg, var(--sf-ink-inv))}
.sf-evolution .ev-wheel .ev-chamber:focus-visible{outline:2px solid var(--sf-focus-ring, var(--sf-zone-accent));outline-offset:2px;box-shadow:var(--sf-shadow-sm),0 0 0 4px var(--sf-focus-halo)}
.sf-evolution .ev-pending{min-width:0;min-height:0;display:flex;flex-direction:column;border-inline-end:1px solid var(--sf-border);background:linear-gradient(155deg,var(--sf-zone-soft),transparent)}
.sf-evolution .ev-view .ev-pending .ev-queue{flex:1;background:none!important;border:none!important}
.sf-evolution .ev-pending .ev-fossil{flex:none;display:flex;align-items:center;justify-content:space-evenly;gap:4px;background:transparent;color:var(--sf-zone-accent);border:none;border-bottom:3px double var(--sf-border);font:600 16px var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));cursor:pointer}
.ev-fossil:hover span:last-child{text-decoration:underline}
.sf-evolution .ev-desk .ev-sheet h2{font:600 24px/1.45 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif))}
.sf-evolution .ev-desk :is(.ev-sheet,.ev-queue,.ev-sheet p,.ev-sheet dd,.ev-sheet dt,.ev-queue button,.ev-queue-bottom){font-size:15px}
@container sf (max-width:760px) {
 .sf-evolution .ev-wheel{max-width:min(84%,300px)}
 .sf-evolution .ev-pending{border:0}
 .sf-evolution .ev-pending .ev-fossil{display:none}
 .sf-evolution .ev-pending .ev-queue{flex:1 1 190px}
}
@media (max-height:650px){.sf-evolution .ev-pending .ev-fossil{display:none}}

/* Portaled dialog form layout helpers (SfDialog panels carry .sf-dialog-panel, never legacy .sf-modal-panel). */
.sf-dialog-panel :is(.ev-stack,.ev-row){display:flex;min-width:0}
.sf-dialog-panel .ev-stack{flex-direction:column;gap:8px}
.sf-dialog-panel .ev-row{align-items:center;gap:8px;flex-wrap:wrap}
.sf-dialog-panel .ev-end{margin-inline-start:auto}
.sf-dialog-panel .ev-form{min-width:0;overflow-wrap:anywhere;line-height:1.6}
.sf-dialog-panel .ev-form :is(h2,h3,p,dl,dd,ol){margin:0}
.sf-dialog-panel .ev-form h3{font-size:16px}
.sf-dialog-panel .ev-form svg{flex:none}
.sf-dialog-panel .ev-form .ev-muted{font-size:15px;color:var(--sf-ink-2);font-weight:400}
.sf-dialog-panel .ev-delegation{gap:12px;color:var(--sf-ink-2);font-size:15px}
.sf-dialog-panel .ev-delegation .ev-warning{font-size:15px;padding:12px}

/* ── M6 vivid dual-theme local palette & self-sufficient control skin ──────────────────────
   Self-contained under .sf-evolution (and evolution form dialogs portaled to body) so the
   workbench renders identically inside .sf-root shells and inside standalone SheHomePage.
   Soft dark fills are pre-composited opaque hex over #14203B (zero color-mix, zero alpha ambiguity). */
.sf-evolution,
.sf-dialog-panel:has(.ev-form),
.sf-dialog-panel:has(.ev-archive) {
  --ev-bg: #F3F7FF;
  --ev-surface: #FFFFFF;
  --ev-surface-subtle: #EAF1FF;
  --ev-surface-hover: #E0ECFF;
  --ev-surface-well: #F5F8FF;
  --ev-border: #B7CCF2;
  --ev-hairline: #DCE8FB;
  --ev-border-strong: #7FA3E8;
  --ev-ink: #101B33;
  --ev-ink-2: #34476B;
  --ev-ink-3: #4E628A;
  --ev-accent: #0956D6;
  --ev-accent-strong: #0B63F6;
  --ev-accent-soft: #E6F0FF;
  --ev-accent-soft-hover: #DCE9FF;
  --ev-sel-bg: #E6F0FF;
  --ev-sel-fg: #0956D6;
  --ev-sel-border: #0B63F6;
  --ev-btn-bg: #FFFFFF;
  --ev-btn-fg: #101B33;
  --ev-btn-border: #B7CCF2;
  --ev-btn-hover-bg: #EAF1FF;
  --ev-btn-hover-border: #7FA3E8;
  --ev-btn-primary-bg: #0B63F6;
  --ev-btn-primary-fg: #FFFFFF;
  --ev-btn-primary-hover: #004FDB;
  --ev-danger: #B42318;
  --ev-danger-soft: #FEECEB;
  --ev-danger-border: #FDA29B;
  --ev-btn-danger-bg: #FEECEB;
  --ev-btn-danger-fg: #B42318;
  --ev-btn-danger-border: #FDA29B;
  --ev-btn-danger-hover-bg: #FBD5D5;
  --ev-btn-danger-hover-border: #F87171;
  --ev-ok: #067A4F;
  --ev-ok-soft: #E4FBF1;
  --ev-ok-border: #7CE3B8;
  --ev-warn: #9A5B00;
  --ev-warn-soft: #FFF6DC;
  --ev-warn-border: #FCD77F;
  --ev-input-bg: #FFFFFF;
  --ev-input-fg: #101B33;
  --ev-input-border: #B7CCF2;
  --ev-input-placeholder: #4E628A;
  --ev-focus-ring: #0B63F6;
  --ev-focus-halo: rgba(11, 99, 246, 0.2);
}
[data-theme="dark"] .sf-evolution,
.sf-evolution[data-theme="dark"],
.dark .sf-evolution,
.sf-evolution.dark,
[data-ds-dark-theme] .sf-evolution,
.sf-evolution[data-ds-dark-theme],
[data-ds-theme-source="dark"] .sf-evolution,
[data-theme="dark"] .sf-dialog-panel:has(.ev-form),
.sf-modal-panel[data-theme="dark"]:has(.ev-form),
.dark .sf-dialog-panel:has(.ev-form),
[data-ds-dark-theme] .sf-dialog-panel:has(.ev-form),
[data-ds-theme-source="dark"] .sf-dialog-panel:has(.ev-form),
[data-theme="dark"] .sf-dialog-panel:has(.ev-archive),
.sf-dialog-panel[data-theme="dark"]:has(.ev-archive),
.dark .sf-dialog-panel:has(.ev-archive),
[data-ds-dark-theme] .sf-dialog-panel:has(.ev-archive),
[data-ds-theme-source="dark"] .sf-dialog-panel:has(.ev-archive) {
  --ev-bg: #0B1326;
  --ev-surface: #14203B;
  --ev-surface-subtle: #0F1930;
  --ev-surface-hover: #1C2D52;
  --ev-surface-well: #0F1930;
  --ev-border: #2D4370;
  --ev-hairline: #1E315A;
  --ev-border-strong: #4766A8;
  --ev-ink: #F4F8FF;
  --ev-ink-2: #C9D8F7;
  --ev-ink-3: #A3BBEB;
  --ev-accent: #8DBBFF;
  --ev-accent-strong: #5BA0FF;
  --ev-accent-soft: #223A62;
  --ev-accent-soft-hover: #26416E;
  --ev-sel-bg: #223A62;
  --ev-sel-fg: #8DBBFF;
  --ev-sel-border: #5BA0FF;
  --ev-btn-bg: #18294B;
  --ev-btn-fg: #F4F8FF;
  --ev-btn-border: #2D4370;
  --ev-btn-hover-bg: #20335D;
  --ev-btn-hover-border: #4766A8;
  --ev-btn-primary-bg: #1E6BFF;
  --ev-btn-primary-fg: #FFFFFF;
  --ev-btn-primary-hover: #1B66F8;
  --ev-danger: #FF9A8D;
  --ev-danger-soft: #352D42;
  --ev-danger-border: rgba(255, 122, 107, 0.4);
  --ev-btn-danger-bg: #352D42;
  --ev-btn-danger-fg: #FF9A8D;
  --ev-btn-danger-border: rgba(255, 122, 107, 0.4);
  --ev-btn-danger-hover-bg: #483446;
  --ev-btn-danger-hover-border: rgba(255, 122, 107, 0.65);
  --ev-ok: #34D399;
  --ev-ok-soft: #133846;
  --ev-ok-border: #1E6B52;
  --ev-warn: #FFCC4D;
  --ev-warn-soft: #3A3737;
  --ev-warn-border: #8A6A22;
  --ev-input-bg: #0F1930;
  --ev-input-fg: #F4F8FF;
  --ev-input-border: #2D4370;
  --ev-input-placeholder: #A3BBEB;
  --ev-focus-ring: #8DBBFF;
  --ev-focus-halo: rgba(141, 187, 255, 0.28);
}

.sf-evolution {
  --ev-icon: var(--ev-accent);
  --ev-rule: 1px solid var(--ev-border);
  --ev-thin: 1px solid var(--ev-hairline);
  container: sf / inline-size;
  color-scheme: light;
  color: var(--ev-ink);
}
[data-theme="dark"] .sf-evolution,
.sf-evolution[data-theme="dark"],
.dark .sf-evolution,
.sf-evolution.dark,
[data-ds-dark-theme] .sf-evolution,
.sf-evolution[data-ds-dark-theme],
[data-ds-theme-source="dark"] .sf-evolution { color-scheme: dark; }

.sf-evolution.sf-page {
  background-color: var(--ev-bg);
  color: var(--ev-ink);
  padding-inline: var(--sf-pad, clamp(14px, 2cqw, 20px));
}
.sf-she-home .sf-evolution.sf-page { padding-inline: 0; }
.sf-evolution :is(.ev-view, .ev-form) :is(h2, h3, strong) { color: var(--ev-ink); }
.sf-evolution :is(.ev-muted, .ev-queue-bottom, .ev-byline, .ev-fact strong, .ev-facts dt, .ev-item-note, .ev-item-meta) { color: var(--ev-ink-2); }
.sf-evolution .ev-body { color: var(--ev-ink); }
.sf-evolution :is(.ev-view, .ev-form) :is(code, time) { color: var(--ev-ink-2); }
.sf-evolution .ev-error-text { color: var(--ev-danger); }

/* Flat editorial desk surfaces: page base vs panel vs sidebar group well. */
.sf-evolution .ev-panel { border-color: var(--ev-border); }
.sf-evolution .ev-view .ev-paper { background-color: var(--ev-surface); }
.sf-evolution .ev-paper > .ev-verdict { background-color: var(--ev-surface); border-top-color: var(--ev-border); }
.sf-evolution .ev-toolbar { border-bottom-color: var(--ev-border); background-color: var(--ev-surface); }
.sf-evolution .ev-nav { border-bottom-color: var(--ev-border); }
.sf-evolution .ev-view .ev-pending { background-color: var(--ev-surface-subtle); background-image: none; border-inline-end-color: var(--ev-border); }
.sf-evolution .ev-pending .ev-queue { background-color: transparent; border-right-color: transparent; }
.sf-evolution .ev-queue-top { background-color: var(--ev-surface-subtle); border-bottom-color: var(--ev-border); }
.sf-evolution .ev-queue-bottom { background-color: var(--ev-surface-subtle); border-top-color: var(--ev-border); color: var(--ev-ink-2); }
.sf-evolution .ev-row-item { color: var(--ev-ink); background-color: var(--ev-surface-subtle); border-bottom-color: var(--ev-hairline); }
.sf-evolution .ev-row-item[aria-current="true"] { background-color: var(--ev-sel-bg); }
.sf-evolution .ev-row-item[aria-current="true"]::before { background-color: var(--ev-accent-strong); }
.sf-evolution .ev-row-item[aria-current="true"] strong { color: var(--ev-accent); }
.sf-evolution .ev-risk[data-risk="medium"] { color: var(--ev-warn); }
.sf-evolution .ev-risk[data-risk="high"] { color: var(--ev-danger); }
.sf-evolution .ev-engine > .ev-panel { background-color: var(--ev-surface); }
.sf-evolution :is(.ev-task, .ev-batch, .ev-brewing):not(:last-child) { border-bottom-color: var(--ev-hairline); }
.sf-evolution .ev-batch[data-live="true"] { background-color: var(--ev-accent-soft); }
.sf-evolution .ev-warning { color: var(--ev-warn); background-color: var(--ev-warn-soft); border-inline-start-color: var(--ev-warn); }
.sf-evolution .ev-warning[data-risk="high"] { color: var(--ev-danger); background-color: var(--ev-danger-soft); border-color: var(--ev-danger-border); border-inline-start-color: var(--ev-danger); }
.sf-evolution .ev-judging,
.sf-evolution .ev-sheet-body > .ev-judging { color: var(--ev-sel-fg); background-color: var(--ev-accent-soft); border-inline-start-color: var(--ev-accent-strong); }
.sf-evolution .ev-admission > summary strong,
.sf-evolution .ev-admission > summary { color: var(--ev-ink-2); }
.sf-evolution .ev-admission > summary strong { color: var(--ev-accent); }
.sf-evolution .ev-expand > summary:hover { color: var(--ev-accent); }
.sf-evolution .ev-seal { background-color: var(--ev-accent-soft); color: var(--ev-accent); }
.sf-evolution .ev-seal[data-kind="reject_reason"] { color: var(--ev-danger); background-color: var(--ev-danger-soft); }
.sf-evolution .ev-seal[data-kind="snooze"] { color: var(--ev-warn); background-color: var(--ev-warn-soft); }
.sf-evolution .ev-log li:not(:last-child)::before { border-inline-start-color: var(--ev-border-strong); }
.sf-evolution .ev-auto-status { background-color: var(--ev-surface-subtle); color: var(--ev-ink-2); }
.sf-evolution .ev-auto-status[data-tone="accent"] { color: var(--ev-sel-fg); background-color: var(--ev-accent-soft); }
.sf-evolution .ev-auto-status[data-tone="ok"] { color: var(--ev-ok); }
.sf-evolution .ev-auto-status[data-tone="warn"] { color: var(--ev-warn); }
.sf-evolution .ev-auto-status[data-tone="danger"] { color: var(--ev-danger); background-color: var(--ev-danger-soft); }
.sf-evolution .ev-instruments > div + div { border-left-color: var(--ev-border); }
.sf-evolution .ev-instruments input[type="checkbox"] { accent-color: var(--ev-accent-strong); }
.sf-evolution .ev-growth { background-color: var(--ev-bg); background-image: radial-gradient(ellipse at 15% 78%, var(--ev-accent-soft), transparent 59%); color: var(--ev-ink); }
.sf-evolution .ev-lesson { color: var(--ev-ink); }
.sf-evolution .ev-lesson blockquote { border-left-color: var(--ev-accent-strong); }
.sf-evolution .ev-fossil { color: var(--ev-accent); }

/* Nautilus fossil preview button (opaque card surface so icon/text never blends into wash). */
.sf-evolution .ev-pending .ev-fossil {
  margin: 10px;
  padding: 8px 12px;
  min-height: 0;
  border: 1px solid var(--ev-border);
  border-radius: 12px;
  background-color: var(--ev-surface);
  color: var(--ev-accent);
  font-weight: 600;
}
.sf-evolution .ev-pending .ev-fossil:hover { border-color: var(--ev-btn-hover-border); background-color: var(--ev-btn-hover-bg); }

/* Growth plate wheel chamber buttons. */
.sf-evolution .ev-wheel .ev-chamber { background-color: var(--ev-surface); color: var(--ev-ink); border-color: var(--ev-sel-border); }
.sf-evolution .ev-wheel .ev-chamber:is([aria-pressed="true"], :hover) { background-color: var(--ev-btn-primary-bg); color: var(--ev-btn-primary-fg); border-color: var(--ev-btn-primary-bg); }

/* Menus inside the workbench (non-portaled absolute menu). */
.sf-evolution .ev-menu { background-color: var(--ev-surface); color: var(--ev-ink); border-color: var(--ev-border); }
.sf-evolution .ev-menu-item { background-color: var(--ev-surface); color: var(--ev-ink); font-size: 15px; }
.sf-evolution .ev-menu-item:hover:not(:disabled),
.sf-evolution .ev-menu-item:focus-visible { background-color: var(--ev-accent-soft); color: var(--ev-sel-fg); }
.sf-evolution .ev-menu-hint { color: var(--ev-ink-2); }

/* ── Unified vivid buttons (page + evolution dialogs) ─────────────────────────────────── */
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn {
  box-sizing: border-box;
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: auto;
  max-width: 100%;
  min-height: 36px;
  padding: 7px 14px;
  margin-top: 0;
  margin-bottom: 0;
  border: 1px solid var(--ev-btn-border);
  border-radius: 8px;
  box-shadow: none;
  background-color: var(--ev-btn-bg);
  color: var(--ev-btn-fg);
  font-family: var(--sf-font-sans, system-ui, sans-serif);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: transform 150ms ease, opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn:hover:not(:disabled) {
  background-color: var(--ev-btn-hover-bg);
  color: var(--ev-btn-fg);
  border-color: var(--ev-btn-hover-border);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn:active:not(:disabled) {
  transform: translateY(1px);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn svg {
  display: block;
  flex: none;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn .folio-die { display: block; flex: none; }

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-sm {
  min-height: 34px;
  padding: 6px 12px;
  font-size: 15px;
  line-height: 1.2;
}

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-ghost {
  background-color: var(--ev-btn-bg);
  color: var(--ev-btn-fg);
  border-color: var(--ev-btn-border);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-ghost:hover:not(:disabled) {
  background-color: var(--ev-btn-hover-bg);
  color: var(--ev-btn-fg);
  border-color: var(--ev-btn-hover-border);
}

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-primary,
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-confirm-trigger {
  background-color: var(--ev-btn-primary-bg);
  color: var(--ev-btn-primary-fg);
  border-color: var(--ev-btn-primary-bg);
  font-weight: 600;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-primary:hover:not(:disabled),
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-confirm-trigger:hover:not(:disabled),
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-confirm-trigger[aria-expanded="true"] {
  background-color: var(--ev-btn-primary-hover);
  color: var(--ev-btn-primary-fg);
  border-color: var(--ev-btn-primary-hover);
}

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-soft {
  background-color: var(--ev-sel-bg);
  color: var(--ev-sel-fg);
  border-color: var(--ev-sel-border);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-soft:hover:not(:disabled) {
  background-color: var(--ev-accent-soft-hover);
  color: var(--ev-sel-fg);
  border-color: var(--ev-sel-border);
}

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-danger,
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.ev-reject,
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .ev-auto-btn[data-active="true"] {
  background-color: var(--ev-btn-danger-bg);
  color: var(--ev-btn-danger-fg);
  border-color: var(--ev-btn-danger-border);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-btn-danger:hover:not(:disabled),
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.ev-reject:hover:not(:disabled),
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .ev-auto-btn[data-active="true"]:hover:not(:disabled) {
  background-color: var(--ev-btn-danger-hover-bg);
  color: var(--ev-btn-danger-fg);
  border-color: var(--ev-btn-danger-hover-border);
}

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-modal-close {
  background-color: transparent;
  border-color: transparent;
  color: var(--ev-ink-2);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn.sf-modal-close:hover:not(:disabled) {
  background-color: var(--ev-surface-hover);
  color: var(--ev-ink);
}

.sf-evolution .ev-verdict .sf-btn { min-height: 38px; padding: 8px 14px; }
.sf-evolution .ev-verdict .sf-btn-ghost:first-child { margin-left: 0; }
.sf-evolution .ev-proposal-actions .sf-btn { width: auto; min-width: max-content; flex: 0 0 auto; white-space: nowrap; }
.sf-evolution .ev-verdict .ev-end { margin-inline-start: auto; }
.sf-evolution .sf-confirm-wrap .sf-btn { white-space: nowrap; }

/* Keyboard shortcut keycap badge: 15px, full opacity, nowrap, never shrinks. */
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  margin: 0;
  padding: 2px 6px;
  border: 1px solid var(--ev-btn-border);
  border-radius: 4px;
  box-shadow: none;
  background-color: transparent;
  color: inherit;
  font-family: var(--sf-font-mono, ui-monospace, monospace);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  flex: none;
  opacity: 1;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn kbd {
  margin-left: 0;
  border-color: var(--ev-btn-border);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-btn-primary kbd,
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-confirm-trigger kbd {
  color: #FFFFFF;
  border-color: rgba(255, 255, 255, 0.55);
}

/* Top tabs as a clean segmented control inside .ev-nav. */
.sf-evolution .ev-nav .sf-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 1 auto;
  padding: 4px;
  border: 1px solid var(--ev-border);
  border-radius: 10px;
  background-color: var(--ev-surface-subtle);
}
.sf-evolution .ev-nav .sf-tab {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  min-height: 34px;
  padding: 6px 14px;
  border: 1px solid transparent;
  border-radius: 8px;
  background-color: var(--ev-surface-subtle);
  color: var(--ev-ink-2);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: transform 150ms ease, opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
}
.sf-evolution .ev-nav .sf-tab svg { display: block; flex: none; }
.sf-evolution .ev-nav .sf-tab:hover { background-color: var(--ev-surface-hover); color: var(--ev-ink); }
.sf-evolution .ev-nav .sf-tab[aria-selected="true"] {
  background-color: var(--ev-sel-bg);
  color: var(--ev-sel-fg);
  border-color: var(--ev-sel-border);
}
.sf-evolution .ev-nav .sf-tab::after { display: none; }
.sf-evolution .ev-count { color: inherit; opacity: 1; font-size: 15px; }

/* Filter pills, step icon buttons, queue items, kind selector buttons, chips, menus. */
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .ev-filters {
  background-color: var(--ev-surface-subtle);
  border: 1px solid var(--ev-border);
  border-radius: 10px;
  padding: 3px;
  gap: 2px;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .ev-filters button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 30px;
  padding: 4px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background-color: var(--ev-surface-subtle);
  color: var(--ev-ink-2);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: transform 150ms ease, opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .ev-filters button:not(:disabled):hover {
  background-color: var(--ev-surface-hover);
  color: var(--ev-ink);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .ev-filters button[aria-pressed="true"],
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .ev-filters button[aria-pressed="true"]:hover:not(:disabled) {
  background-color: var(--ev-sel-bg);
  color: var(--ev-sel-fg);
  border-color: var(--ev-sel-border);
}

.sf-evolution .ev-step {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  min-width: 32px;
  padding: 0;
  border: 1px solid var(--ev-btn-border);
  border-radius: 8px;
  background-color: var(--ev-btn-bg);
  color: var(--ev-ink-2);
  transition: transform 150ms ease, opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
}
.sf-evolution .ev-step:not(:disabled):hover { background-color: var(--ev-btn-hover-bg); color: var(--ev-btn-fg); border-color: var(--ev-btn-hover-border); }
.sf-evolution .ev-step svg { display: block; flex: none; }

.sf-evolution .ev-row-item:not(:disabled):hover { background-color: var(--ev-surface-hover); }
.sf-evolution .ev-row-item[aria-current="true"]:not(:disabled):hover { background-color: var(--ev-sel-bg); }

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form)) .ev-kinds button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 38px;
  padding: 8px 12px;
  border: 1px solid var(--ev-btn-border);
  border-radius: 8px;
  background-color: var(--ev-btn-bg);
  color: var(--ev-btn-fg);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: transform 150ms ease, opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form)) .ev-kinds button:hover:not(:disabled) { background-color: var(--ev-btn-hover-bg); }
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form)) .ev-kinds button[aria-pressed="true"],
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form)) .ev-kinds button[aria-pressed="true"]:hover:not(:disabled) {
  background-color: var(--ev-sel-bg);
  color: var(--ev-sel-fg);
  border-color: var(--ev-sel-border);
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form)) .ev-kinds button svg { display: block; flex: none; }

:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 6px 12px;
  border: 1px solid var(--ev-btn-border);
  border-radius: 8px;
  background-color: var(--ev-btn-bg);
  color: var(--ev-btn-fg);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: transform 150ms ease, opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-chip:hover:not(:disabled) { background-color: var(--ev-btn-hover-bg); }
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-chip[data-active="true"],
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-chip[aria-pressed="true"] {
  background-color: var(--ev-sel-bg);
  color: var(--ev-sel-fg);
  border-color: var(--ev-sel-border);
}

/* ── Inputs, textareas, select triggers: theme-bound surfaces, border, text and placeholder ── */
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) :is(.sf-input, .sf-textarea, .sf-select-trigger, textarea, input[type="text"]) {
  box-sizing: border-box;
  background-color: var(--ev-input-bg);
  color: var(--ev-input-fg);
  border: 1px solid var(--ev-input-border);
  border-radius: 8px;
  font-family: var(--sf-font-sans, system-ui, sans-serif);
  font-size: 15px;
  line-height: 1.5;
  transition: background-color 150ms ease, border-color 150ms ease;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-select-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 36px;
  padding: 6px 12px;
  cursor: pointer;
  white-space: nowrap;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) .sf-select-trigger svg { display: block; flex: none; }
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) :is(.sf-input, .sf-textarea, input[type="text"], textarea)::placeholder {
  color: var(--ev-input-placeholder);
  opacity: 1;
}
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) :is(.sf-input, .sf-textarea, .sf-select-trigger, input:not([type="checkbox"]):not([type="radio"]), textarea):is(:focus, :focus-visible) {
  outline: 2px solid var(--ev-focus-ring);
  outline-offset: 1px;
  border-color: var(--ev-accent-strong);
  box-shadow: none;
}

/* High-contrast keyboard focus ring for non-input controls. */
:is(.sf-evolution, .sf-dialog-panel:has(.ev-form), .sf-dialog-panel:has(.ev-archive)) :is(button, .sf-btn, .sf-tab, summary, [role="tab"]):focus-visible {
  outline: 2px solid var(--ev-focus-ring);
  outline-offset: 2px;
}
.sf-evolution .ev-row-item:focus-visible { outline-offset: -3px; }

/* Split launch button geometry: content-sized, no clipping. */
.sf-evolution .ev-launch .sf-btn { height: auto; min-height: 36px; white-space: nowrap; }
.sf-evolution .ev-split-toggle { flex: none; width: auto; min-width: 36px; padding: 0 10px; }
.sf-evolution .ev-split-toggle[aria-expanded="true"] { background-color: var(--ev-sel-bg); color: var(--ev-sel-fg); border-color: var(--ev-sel-border); }

/* Portaled dialog surface harmony for evolution dialogs. */
.sf-dialog-panel:has(.ev-form),
.sf-dialog-panel:has(.ev-archive) {
  background-color: var(--ev-surface);
  color: var(--ev-ink);
  border-color: var(--ev-border);
}
.sf-dialog-panel:has(.ev-form) .sf-dialog-head,
.sf-dialog-panel:has(.ev-form) .sf-dialog-foot,
.sf-dialog-panel:has(.ev-archive) .sf-dialog-head,
.sf-dialog-panel:has(.ev-archive) .sf-dialog-foot {
  background-color: var(--ev-surface);
  background-image: none;
  color: var(--ev-ink);
  border-color: var(--ev-border);
}
.sf-dialog-panel:has(.ev-form) .sf-dialog-body,
.sf-dialog-panel:has(.ev-archive) .sf-dialog-body {
  background-color: var(--ev-surface);
  background-image: none;
  color: var(--ev-ink);
}
.sf-dialog-panel:has(.ev-form) .sf-dialog-head { box-shadow: inset 3px 0 var(--ev-accent-strong); }
.sf-evolution .ev-end { margin-inline-start: auto; }
.sf-dialog-panel:has(.ev-archive) .sf-dialog-head :is(h2, strong) { color: var(--ev-ink); }
.sf-dialog-panel:has(.ev-archive) .sf-dialog-subtitle { color: var(--ev-ink-3); }
.sf-dialog-panel:has(.ev-form) .ev-warning,
.sf-dialog-panel:has(.ev-archive) .ev-warning {
  color: var(--ev-warn);
  background-color: var(--ev-warn-soft);
  border-inline-start-color: var(--ev-warn);
}
.sf-dialog-panel:has(.ev-form) .ev-item-kind { color: var(--ev-accent); }
.sf-evolution .ev-archive { color: var(--ev-ink); }

/* Responsive overrides re-stated after polish base so narrow containers still adapt cleanly. */
@container sf (max-width: 1040px) {
  .sf-evolution .ev-proposal-actions .sf-btn { padding-inline: 10px; }
  .sf-evolution .ev-proposal-actions .sf-btn kbd { display: none; }
}
@container sf (max-width: 880px) {
  .sf-evolution .ev-proposal-actions .sf-btn > svg { display: none; }
}

/* She-home tabs: fixed one-screen height, inner list/body scroll, verdict footer stays reachable. */
.sf-she-home .she-evolution-panel > .sf-evolution.sf-page,
.sf-she-home .she-learning-view > .sf-evolution.sf-page {
  flex: 1 1 0;
  height: auto;
  max-height: 100%;
  min-height: 0;
  overflow: hidden;
  padding-block: 0;
  gap: 8px;
}
.sf-she-home .sf-evolution .ev-view { flex: 1 1 0; min-height: 0; overflow: hidden; }
.sf-she-home .sf-evolution .ev-desk,
.sf-she-home .sf-evolution .ev-view > .ev-desk {
  flex: 1 1 0;
  height: auto;
  max-height: 100%;
  min-height: 0;
  overflow: hidden;
}
.sf-she-home .sf-evolution .ev-pending { min-height: 0; overflow: hidden; }
.sf-she-home .sf-evolution .ev-pending .ev-queue { flex: 1 1 0; min-height: 0; overflow: hidden; }
.sf-she-home .sf-evolution .ev-list { flex: 1 1 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.sf-she-home .sf-evolution .ev-paper { min-height: 0; overflow: hidden; }
.sf-she-home .sf-evolution .ev-sheet { flex: 1 1 0; min-height: 0; overflow: hidden; }
.sf-she-home .sf-evolution .ev-sheet-body { flex: 1 1 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.sf-she-home .sf-evolution .ev-verdict { flex: none; position: static; }
.sf-she-home .sf-evolution .ev-pending .ev-fossil { display: none; }
.sf-she-home .she-learning-view .sf-evolution .ev-archive-inline {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px 2px;
}

/* Merged triage desk queue scope switcher. */
.sf-she-home .sf-evolution .ev-triage-bar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.sf-she-home .sf-evolution .ev-triage-buckets {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--ev-border);
  border-radius: 10px;
  background-color: var(--ev-surface-subtle);
}
.sf-she-home .sf-evolution .ev-triage-bucket {
  appearance: none;
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  padding: 7px 12px;
  border: 1px solid transparent;
  border-radius: 8px;
  background-color: var(--ev-surface-subtle);
  color: var(--ev-ink-2);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
}
.sf-she-home .sf-evolution .ev-triage-bucket strong { font-weight: 600; }
.sf-she-home .sf-evolution .ev-triage-bucket span { font-size: 15px; color: var(--ev-ink-3); }
.sf-she-home .sf-evolution .ev-triage-bucket:hover { background-color: var(--ev-surface-hover); color: var(--ev-ink); }
.sf-she-home .sf-evolution .ev-triage-bucket[aria-selected="true"] {
  background-color: var(--ev-sel-bg);
  color: var(--ev-sel-fg);
  border-color: var(--ev-sel-border);
}
.sf-she-home .sf-evolution .ev-triage-bucket[aria-selected="true"] span { color: var(--ev-sel-fg); }
.sf-she-home .sf-evolution .ev-triage-summary { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 15px; }
.sf-she-home .sf-evolution .ev-triage-note { flex: none; margin: 0; font-size: 15px; }
.sf-she-home .sf-evolution .ev-triage-empty { flex: 1 1 0; min-height: 0; overflow-y: auto; }
.sf-she-home .sf-evolution .ev-snoozed-hint {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border: 1px solid var(--ev-warn-border);
  border-radius: 8px;
  background-color: var(--ev-warn-soft);
  color: var(--ev-warn);
  font-size: 15px;
}

/* Detail extras: old/new comparison + linked function case/outcome toolkit. */
.sf-evolution .ev-compare {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.sf-evolution .ev-compare-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--ev-border);
  border-radius: 10px;
  background-color: var(--ev-surface-subtle);
}
.sf-evolution .ev-compare-label { font-size: 15px; font-weight: 600; color: var(--ev-accent); }
.sf-evolution .ev-compare-card strong { font-size: 15px; line-height: 1.45; overflow-wrap: anywhere; }
.sf-evolution .ev-compare-note { font-size: 15px; color: var(--ev-ink-2); }
.sf-evolution .ev-toolkit { border-top: 1px solid var(--ev-hairline); padding-top: 10px; }
.sf-evolution .ev-toolkit > summary span { font-size: 15px; color: var(--ev-ink-2); }
.sf-evolution .ev-toolkit-body { display: flex; flex-direction: column; gap: 10px; }
.sf-evolution .ev-toolkit-cases { display: flex; flex-wrap: wrap; gap: 6px; }
.sf-evolution .ev-toolkit-case {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--ev-hairline);
  border-radius: 8px;
  background-color: var(--ev-surface-subtle);
  font-size: 15px;
}
.sf-evolution .ev-toolkit-case p { margin: 0; }
.sf-evolution .ev-toolkit-observed { display: flex; flex-direction: column; gap: 4px; color: var(--ev-ink-2); }
.sf-evolution .ev-toolkit-form { padding: 10px 12px; border: 1px solid var(--ev-border); border-radius: 8px; }
.sf-evolution .ev-toolkit-empty { margin: 0; font-size: 15px; }
.sf-evolution .ev-toolkit-failures { margin: 6px 0 0; padding-left: 20px; font-size: 15px; }
.sf-evolution .ev-compare + .ev-admission { margin-top: 2px; }
@media (max-width: 1200px) {
  .sf-evolution .ev-compare { grid-template-columns: minmax(0, 1fr); }
}
/* Narrow single column (container <=760px): non-zero queue track, inner scrollers, reachable footer. */
@container sf (max-width: 760px) {
  .sf-she-home .sf-evolution .ev-view { gap: 8px; }
  .sf-she-home .sf-evolution .ev-triage-bar { gap: 8px; }
  .sf-she-home .sf-evolution .ev-triage-bucket { padding: 6px 10px; gap: 6px; }
  .sf-she-home .sf-evolution .ev-triage-summary { gap: 8px; }
  .sf-she-home .sf-evolution .ev-triage-summary .ev-muted { display: none; }
  .sf-she-home .sf-evolution .ev-snoozed-hint { padding: 4px 10px; }
  .sf-she-home .sf-evolution .ev-paper > .ev-verdict { padding-block: 8px; }
  .sf-she-home .sf-evolution .ev-desk {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(320px, 1.4fr) minmax(0, 1fr);
    gap: 8px;
  }
  .sf-she-home .sf-evolution .ev-pending { min-height: 0; }
  .sf-she-home .sf-evolution .ev-pending .ev-queue {
    flex: 1 1 0;
    min-height: 0;
    max-height: none;
    overflow: hidden;
  }
  .sf-she-home .sf-evolution .ev-queue-top { padding: 8px 10px; }
  .sf-she-home .sf-evolution .ev-pending .ev-queue .ev-list {
    flex: 1 1 0;
    min-height: 0;
    overflow-y: auto;
  }
}

/* Opaque evolution dialog shell (portal under document.body carries panelClassName="sf-evolution"). */
.sf-dialog-portal-root .sf-dialog-panel.sf-evolution,
.sf-dialog-panel.sf-evolution {
  background-color: var(--ev-surface);
  background-image: none;
  color: var(--ev-ink);
  border-color: var(--ev-border);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-evolution .sf-dialog-head {
  background-color: var(--ev-surface);
  background-image: none;
  color: var(--ev-ink);
  border-bottom: 1px solid var(--ev-border);
  box-shadow: inset 3px 0 var(--ev-accent-strong);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-evolution .sf-dialog-head h2 { color: var(--ev-ink); }
.sf-dialog-portal-root .sf-dialog-panel.sf-evolution .sf-dialog-head .sf-dialog-subtitle { color: var(--ev-ink-2); }
.sf-dialog-portal-root .sf-dialog-panel.sf-evolution .sf-dialog-close { color: var(--ev-ink); background-color: transparent; }
.sf-dialog-portal-root .sf-dialog-panel.sf-evolution .sf-dialog-body {
  background-color: var(--ev-surface);
  background-image: none;
  color: var(--ev-ink);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-evolution .sf-dialog-foot {
  background-color: var(--ev-surface);
  background-image: none;
  color: var(--ev-ink);
  border-top: 1px solid var(--ev-border);
}

/* Experience compose form: self-contained layout independent of .ev-form ancestors. */
.sf-dialog-portal-root .sf-evolution .sf-exp-compose,
.sf-evolution .sf-exp-compose {
  display: flex;
  flex-direction: column;
  gap: 20px;
  min-width: 0;
  margin: 0;
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  margin: 0;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-label {
  display: block;
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--sf-ink);
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-kinds {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  width: 100%;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-kinds button.sf-exp-compose-kind {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  height: 46px;
  min-height: 46px;
  max-height: 48px;
  padding: 8px 14px;
  margin: 0;
  border: 1px solid var(--sf-border);
  border-radius: 10px;
  box-shadow: none;
  background-color: var(--sf-surface);
  color: var(--sf-ink);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-kinds button.sf-exp-compose-kind:hover:not(:disabled) {
  background-color: var(--sf-surface-subtle);
  border-color: var(--sf-border-strong);
  color: var(--sf-ink);
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-kinds button.sf-exp-compose-kind[aria-pressed="true"] {
  background-color: var(--sf-accent-soft, var(--sf-surface-subtle));
  border-color: var(--sf-accent);
  color: var(--sf-accent);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--sf-accent);
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-kinds button.sf-exp-compose-kind:disabled {
  cursor: default;
  opacity: 0.6;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose :is(.sf-ui-input, .sf-input) {
  box-sizing: border-box;
  display: block;
  width: 100%;
  min-height: 42px;
  margin: 0;
  padding: 8px 12px;
  border: 1px solid var(--sf-border);
  border-radius: 8px;
  background-color: var(--sf-surface);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 1.5;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose :is(.sf-ui-textarea, .sf-textarea) {
  box-sizing: border-box;
  display: block;
  width: 100%;
  min-height: 200px;
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--sf-border);
  border-radius: 8px;
  background-color: var(--sf-surface);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 1.6;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose :is(.sf-ui-input, .sf-input, .sf-ui-textarea, .sf-textarea)::placeholder {
  color: var(--sf-ink-2);
  opacity: 1;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .ev-warning,
.sf-dialog-portal-root .sf-evolution .sf-exp-compose .sf-exp-compose-error {
  margin: 0;
  font-size: 15px;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose-foot,
.sf-evolution .sf-exp-compose-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  flex-wrap: wrap;
  width: 100%;
}
.sf-dialog-portal-root .sf-evolution .sf-exp-compose-foot .sf-btn,
.sf-evolution .sf-exp-compose-foot .sf-btn {
  min-height: 40px;
  padding: 8px 16px;
  font-size: 15px;
}

/* Linked-function dialog forms (ask / outcome) readability floor and spacing. */
.sf-dialog-portal-root .sf-evolution .ev-toolkit-dialog {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
.sf-dialog-portal-root .sf-evolution .ev-toolkit-dialog label,
.sf-dialog-portal-root .sf-evolution .ev-toolkit-dialog .ev-toolkit-label {
  font-size: 15px;
  font-weight: 600;
  color: var(--ev-ink);
}
.sf-dialog-portal-root .sf-evolution .ev-toolkit-dialog :is(.sf-ui-input, .sf-input) {
  min-height: 42px;
  font-size: 15px;
}
.sf-dialog-portal-root .sf-evolution .ev-toolkit-dialog :is(.sf-ui-textarea, .sf-textarea) {
  font-size: 15px;
}
.sf-dialog-portal-root .sf-evolution .ev-toolkit-notice {
  margin: 0;
  font-size: 15px;
  color: var(--ev-ink-2);
}
`;
