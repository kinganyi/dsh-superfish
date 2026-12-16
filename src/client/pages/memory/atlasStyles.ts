/** Local styles use the host palette and the panel's inline size, independent of window width. */
export const atlasStyles = `
.sf-atlas {
  --atlas-side: clamp(272px, 30%, 360px);
  --atlas-height: clamp(420px, calc(var(--sf-height,100dvh) - 355px + var(--sf-reclaimed,0px)), 1024px);
  --atlas-gutter: clamp(18px, 3cqi, 44px);
  --atlas-rule: 1px solid var(--sf-border);
  font-variant-numeric: tabular-nums;
}
.sf-page.sf-atlas {gap:10px;padding-block:12px}
.sf-atlas .atlas-nav .sf-tab span {min-width:3ch;font-family:var(--sf-font-mono);text-align:left}
@container sf (max-width:795px) {
  .sf-page.sf-atlas {gap:8px;padding-block:9px}
}
@container sf (max-width:545px) {
  .sf-atlas .atlas-nav .sf-tabs {width:100%;justify-content:space-between;gap:4px;flex-wrap:nowrap}
  .sf-atlas .atlas-nav .sf-tab {font-size:12px;height:33px;flex-shrink:0;gap:3px}
  .sf-atlas .atlas-nav .sf-tab svg {display:none}
}
.sf-atlas svg {flex-shrink:0}
.sf-atlas :is(.atlas-row,.atlas-split,.atlas-tools,.atlas-path,.atlas-tools > strong) {
  display:flex; align-items:center; min-width:0; gap:8px;
}
.sf-atlas :is(.atlas-row,.atlas-split,.atlas-tools) {flex-wrap:wrap}
.sf-atlas :is(.atlas-split,.atlas-tools) {justify-content:space-between}
.sf-atlas :is(.atlas-count,.atlas-issue) {font-size:12px; font-weight:600}
.sf-atlas .atlas-count {opacity:.8; font-family:var(--sf-font-mono)}
.sf-atlas .atlas-issue {color:var(--sf-warn)}
.sf-atlas .atlas-meta,.sf-atlas small,.sf-atlas .atlas-path {color:var(--sf-ink-3);font-size:12px}
.sf-atlas [hidden] {display:none}
.sf-atlas :is(.atlas-frame,.atlas-reader,.atlas-index) {
  display:flex; flex-direction:column; min-width:0; min-height:0;
}
.sf-atlas .atlas-frame {
  height:var(--atlas-height); background:var(--sf-surface); border-radius:10px; border:var(--atlas-rule);
}
.sf-atlas .atlas-workbench { display:grid; grid-template-columns:var(--atlas-side) minmax(0,1fr);grid-template-rows:1fr }
.sf-atlas .atlas-index {
  border-right:var(--atlas-rule); background:var(--sf-surface-subtle); border-radius:10px 0 0 10px;
}
.sf-atlas .atlas-index-tools {
  padding:14px 14px 8px; display:grid; grid-template-columns:minmax(0,1fr); gap:9px;
  border-bottom:var(--atlas-rule);
}
.sf-atlas .atlas-query {position:relative;display:flex;align-items:center;color:var(--sf-ink-3)}
.sf-atlas .atlas-query > svg {position:absolute;left:10px;pointer-events:none}
.sf-atlas .atlas-query input {padding-inline:32px;width:100%}
.sf-atlas .atlas-query .atlas-icon {position:absolute;right:3px;width:26px;height:26px}
.sf-atlas .atlas-mode {
  display:flex; align-items:center; padding:2px; background:var(--sf-surface-well);border-radius:6px;
}
.sf-atlas :where(.atlas-wiki,.atlas-mode button,.atlas-icon,.atlas-item,.atlas-link-toggle) {
  appearance:none;background:none;border:0;color:inherit;font:inherit;padding:0;cursor:pointer;
  transition:background .14s,color .14s,box-shadow .14s;
}
.sf-atlas .atlas-mode button {font-size:12px;padding:5px 9px;border-radius:4px;color:var(--sf-ink-2)}
.sf-atlas .atlas-mode button[aria-pressed=true] {
  background:var(--sf-surface);box-shadow:var(--sf-shadow-sm); color:var(--sf-zone-accent);font-weight:650;
}
.sf-atlas .atlas-icon {
  color:var(--sf-ink-2);display:inline-grid;place-items:center;border-radius:6px;width:30px;height:30px;
}
.sf-atlas :is(.atlas-list,.atlas-reading,.atlas-scroll) {
  min-height:0; min-width:0; overflow:auto; flex:1; scrollbar-width:thin; overflow-wrap:anywhere;
}
.sf-atlas .atlas-list {padding:7px;scroll-padding:6px}
.sf-atlas .atlas-item {
  display:flex; align-items:center; width:100%; text-align:left; border-radius:5px; gap:6px;
  padding:7px 9px; min-height:34px; font-size:13px; color:var(--sf-ink-2); line-height:1.55;
}
.sf-atlas .atlas-folder {color:var(--sf-ink)}
.sf-atlas .atlas-item small {display:block}
.sf-atlas .atlas-truncate {min-width:0;flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.sf-atlas :is(.atlas-icon,.atlas-mode button,.atlas-item,.atlas-link-toggle):hover {
  background:var(--sf-surface-hover);color:var(--sf-zone-accent);
}
.sf-atlas .atlas-item[aria-current=true] {
  background:var(--sf-zone-soft); color:var(--sf-zone-accent); font-weight:620;
  box-shadow:inset 3px 0 var(--sf-zone-accent);
}
.sf-atlas .atlas-memory {display:grid;grid-template-columns:minmax(0,1fr);padding:12px;border-bottom:1px solid var(--sf-hairline)}
.sf-atlas .atlas-memory .atlas-row {display:flex;flex-wrap:nowrap}
.sf-atlas .atlas-workbench[data-focus=true] {grid-template-columns:minmax(0,1fr)}
.sf-atlas .atlas-workbench[data-focus=true] .atlas-index {display:none}
.sf-atlas .atlas-tools {position:relative;padding:10px 16px;min-height:54px;border-bottom:var(--atlas-rule)}
.sf-atlas .atlas-progress {
  position:absolute; width:100%; left:0; bottom:-1px; height:2px; background:var(--sf-zone-accent);
  transform:scaleX(0);transform-origin:left;
}
.sf-atlas .atlas-paper {
  margin-inline:auto; max-width:860px; padding:22px var(--atlas-gutter) 40px; line-height:1.65;
}
.sf-atlas .atlas-path {overflow-wrap:anywhere}
.sf-atlas .atlas-paper h2 {font-size:22px;line-height:1.4;margin:8px 0;letter-spacing:-.01em}
.sf-atlas .atlas-summary { margin-top:14px; color:var(--sf-ink-2) }
.sf-atlas summary {cursor:pointer;color:var(--sf-ink-3);font-size:12px;line-height:1.8}
.sf-atlas summary:hover {color:var(--sf-zone-accent)}
.sf-atlas .atlas-wiki {color:var(--sf-zone-accent);overflow-wrap:anywhere;text-align:left}
.sf-atlas .atlas-wiki:not(:disabled):hover {text-decoration:underline;text-underline-offset:3px}
.sf-atlas .atlas-wiki:disabled {cursor:default;color:var(--sf-warn)}
.sf-atlas :is(.atlas-prose,.atlas-body,.atlas-source) {
  padding-top:18px; margin-top:18px; border-top:var(--atlas-rule); font-size:14px;line-height:1.85; color:var(--sf-ink-2);
}
.sf-atlas :is(.atlas-body,.atlas-source,.atlas-prose pre,.atlas-prose p) { white-space:pre-wrap; overflow-wrap:anywhere }
.sf-atlas .atlas-source {font-size:13px;font-family:var(--sf-font-mono);tab-size:2}
.sf-atlas .atlas-source mark {background:var(--sf-warn-soft); color:var(--sf-warn);outline:1px solid var(--sf-warn-border)}
.sf-atlas .atlas-prose :is(pre,code) {background:var(--sf-code-well);border-radius:4px;font:13px/1.65 var(--sf-font-mono);padding:2px 5px}
.sf-atlas .atlas-prose pre {padding:12px}
.sf-atlas .atlas-prose blockquote {margin:10px 0;padding-left:14px;border-left:3px solid var(--sf-zone-accent)}
.sf-atlas .atlas-prose hr {border:0;border-bottom:var(--atlas-rule);margin:18px 0}
.sf-atlas .atlas-prose h3 {margin:1.1em 0 .35em;line-height:1.55;font-size:15px;color:var(--sf-ink)}
.sf-atlas .atlas-prose :is(h3[data-level="1"],h3[data-level="2"]) {font-size:17px}
.sf-atlas .atlas-prose p {margin:.5em 0}
.sf-atlas .atlas-prose > :first-child {margin-top:0}
.sf-atlas .atlas-bullet {position:relative;padding-left:16px}
.sf-atlas .atlas-bullet:before {content:"";position:absolute;top:.8em;left:0;width:5px;height:5px;background:var(--sf-zone-accent)}
.sf-atlas .atlas-links {
  font-size:12px; color:var(--sf-ink-3); border-top:var(--atlas-rule); max-height:32%; overflow:auto; flex:none;
}
.sf-atlas .atlas-link-toggle {display:flex;align-items:center;gap:8px;padding:11px 18px;width:100%}
.sf-atlas .atlas-link-toggle strong {color:var(--sf-ink-2)}
.sf-atlas .atlas-link-toggle span {margin-left:auto;color:var(--sf-zone-accent)}
.sf-atlas .atlas-links .atlas-row {padding:0 18px 14px}
.sf-atlas .atlas-tags {margin:18px 0; font-size:12px;color:var(--sf-ink-3)}
.sf-atlas .atlas-performance {
  display:grid; grid-template-columns:repeat(5,1fr); margin:0; border-top:var(--atlas-rule); padding:12px 0;
}
.sf-atlas .atlas-performance div {border-left:var(--atlas-rule);display:flex;flex-direction:column-reverse;text-align:center}
.sf-atlas .atlas-performance div:first-child {border:none}
.sf-atlas .atlas-performance dt {font-size:12px;color:var(--sf-ink-3)}
.sf-atlas .atlas-performance dd {margin:0;font:600 18px/1.3 var(--sf-font-mono)}
.sf-atlas .atlas-ledger {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;overflow-wrap:anywhere}
.sf-atlas .atlas-log {display:grid;grid-template-columns:minmax(0,1fr);justify-items:start;gap:9px;padding:16px 18px;border-bottom:var(--atlas-rule)}
.sf-atlas .atlas-log .atlas-split {width:100%}
.sf-atlas :is(.atlas-blank,.atlas-pending) {
  display:flex; flex-direction:column; gap:10px; padding:24px;justify-content:center;align-items:center;
  min-height:144px;color:var(--sf-ink-3); font-size:13px;text-align:center;
}
.sf-atlas .atlas-blank strong {color:var(--sf-ink-2)}
.sf-atlas .atlas-blank svg {color:var(--sf-zone-accent)}
.sf-atlas .atlas-pending {align-items:stretch;text-align:left;justify-content:flex-start}
.sf-atlas .atlas-pending i {height:10px;background:var(--sf-surface-well);border-radius:3px}
.sf-atlas .atlas-pending i:last-child {width:65%}
.atlas-form {display:grid;grid-template-columns:minmax(0,1fr);gap:15px}
.atlas-form label {display:flex;flex-direction:column;min-width:0;gap:6px;font-size:13px;color:var(--sf-ink-2)}
.atlas-form .atlas-fields {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px}
.atlas-form .atlas-access {flex-direction:row;align-items:center}
/* v3.1 vault editor: real-file autosave status, conflict banner & owner trash */
.sf-atlas .atlas-editbar {display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:14px;padding-top:12px;border-top:var(--atlas-rule)}
.sf-atlas .atlas-editbar .sf-btn {margin-left:auto}
.sf-atlas .atlas-savechip {
  font-size:12px;font-weight:650;padding:2px 9px;border-radius:20px;
  background:var(--sf-surface-well);color:var(--sf-ink-2);
}
.sf-atlas .atlas-savechip[data-state=saved] {color:var(--sf-zone-accent);background:var(--sf-zone-soft)}
.sf-atlas .atlas-savechip[data-state=error],
.sf-atlas .atlas-savechip[data-state=conflict] {color:var(--sf-warn);background:var(--sf-warn-soft)}
.sf-atlas .atlas-editor {
  width:100%;min-height:46vh;margin-top:12px;resize:vertical;white-space:pre;overflow:auto;tab-size:2;
  font:13px/1.65 var(--sf-font-mono);background:var(--sf-surface);color:var(--sf-ink);
}
.sf-atlas .atlas-conflict {
  display:flex;flex-direction:column;gap:8px;margin-top:12px;padding:12px 14px;
  border:1px solid var(--sf-warn-border);border-radius:8px;background:var(--sf-warn-soft);
  font-size:13px;line-height:1.6;color:var(--sf-ink-2);
}
.sf-atlas .atlas-conflict strong {color:var(--sf-warn)}
.sf-atlas .atlas-conflict .atlas-row {gap:8px}
.sf-atlas .atlas-trash-card {
  display:flex;flex-direction:column;gap:8px;padding:14px 18px;border-bottom:var(--atlas-rule);
}
.sf-atlas .atlas-trash-card .atlas-row {justify-content:space-between}
@container sf (max-width:760px) {
  .sf-atlas .atlas-workbench:not([data-focus=true]), .sf-atlas .atlas-ledger {
    display:flex;height:auto;flex-direction:column;
  }
  .sf-atlas .atlas-index {height:286px;border-right:0;border-bottom:var(--atlas-rule);border-radius:10px 10px 0 0}
  .sf-atlas .atlas-reader {height:var(--atlas-height)}
  .sf-atlas .atlas-nav .sf-tabs {max-width:100%;overflow-x:auto}
  .sf-atlas .atlas-tools {padding:9px 12px}
  .sf-atlas .atlas-tools .atlas-row {gap:5px}
  .sf-atlas .atlas-paper h2 {font-size:19px}
}
`;
