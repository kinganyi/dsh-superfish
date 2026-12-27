/** Project references and protected account controls. */
export const libraryStyles = `
/* Both the project dialog and the knowledge workspace use the same responsive index and reader. */
.sf-modal-body:has(> .sf-library) { padding:0; overflow:hidden; scrollbar-gutter:auto; border-radius:0 0 12px 12px }
.sf-modal-body > .sf-library { height:clamp(300px,calc(var(--sf-height,100dvh) - 175px),680px); flex:1 1 auto }
.sf-library { min-height:0; min-width:0; display:flex; flex-direction:column; container:sfl / inline-size }
.sf-library[data-global=true] {
  height:calc(var(--atlas-height) + 42px); background:var(--sf-surface); border:1px solid var(--sf-border);
  border-radius:10px; overflow:hidden;
}
.sfl-body {
  display:grid; flex:1; min-height:0; grid-template-columns:clamp(260px,33%,350px) minmax(0,1fr);
  grid-template-rows:auto minmax(0,1fr);
}
.sfl-toolbar,.sfl-row,.sfl-value,.sfl-link,.sfl-entry,.sfl-callout,.sfl-permission {
  display:flex; align-items:center; flex-wrap:wrap; gap:8px; min-width:0;
}
.sfl-toolbar,.sfl-value,.sfl-link { justify-content:space-between }
.sfl-toolbar { grid-column:1/-1; padding:12px 17px; border-bottom:1px solid var(--sf-border) }
.sfl-toolbar .sf-subtab { font-size:15px; padding:5px 9px }
.sfl-toolbar b { font:600 15px/1 var(--sf-font-mono); padding-left:5px }
.sfl-toolbar b[data-alert=true],.sfl-warning,.sf-atlas small.sfl-warning { color:var(--sf-warn) }
.sfl-index { display:flex; flex-direction:column; min-height:0; border-right:1px solid var(--sf-border); background:var(--sf-surface-subtle) }
.sfl-index > .sfl-warning { padding:6px 12px }
.sfl-filters { padding:13px; display:grid; grid-template-columns:minmax(0,1fr); gap:8px; border-bottom:1px solid var(--sf-hairline) }
.sfl-filters > .sfl-row { justify-content:space-between }
.sfl-search { position:relative; min-width:0; color:var(--sf-ink-3); display:flex; align-items:center }
.sfl-search svg { position:absolute; left:10px; pointer-events:none }
.sfl-search .sf-input { padding-left:32px; width:100%; color:var(--sf-ink); font-size:15px }
.sfl-items { padding:6px; flex:1; min-height:0; overscroll-behavior:contain }
.sfl-entry { width:100%; text-align:left; border:0; background:none; padding:11px; border-radius:7px; flex-wrap:nowrap; gap:10px }
.sfl-entry:focus-visible { outline-offset:-2px }
.sfl-entry > i { width:32px; height:32px; flex:none; display:grid; place-items:center; border-radius:8px; color:var(--sf-ink-2); background:var(--sf-surface-well) }
.sfl-entry > span:first-of-type { min-width:0; flex:1 }
.sfl-entry > .sfl-warning { font-size:15px }
.sfl-entry :is(strong,small) { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.sfl-entry strong { font-size:15px }
.sfl-entry:hover:not(:disabled) { background:var(--sf-surface-hover) }
.sfl-entry[aria-current=true] { background:var(--sf-zone-soft); color:var(--sf-zone-accent); box-shadow:inset 3px 0 var(--sf-zone-accent) }
.sfl-entry[aria-current=true] i { background:var(--sf-zone-accent); color:var(--sf-ink-inv) }
.sfl-detail,.sfl-stack,.sfl-field,.sfl-links,.sfl-empty { min-width:0; display:grid; grid-template-columns:minmax(0,1fr); gap:14px; align-content:start }
.sfl-detail { padding:clamp(16px,2.1cqi,24px); gap:12px; overscroll-behavior:contain }
.sfl-detail > header { display:grid; gap:7px; min-width:0; grid-template-columns:minmax(0,1fr) }
.sfl-heading,.sfl-access { display:flex; align-items:center; flex-wrap:wrap; gap:8px }
.sfl-heading { justify-content:space-between }
.sfl-access { font-size:15px; font-weight:600; padding:5px 8px; gap:5px; border-radius:6px; color:var(--sf-zone-accent); background:var(--sf-zone-soft) }
.sfl-pair { display:grid; gap:12px; grid-template-columns:repeat(auto-fit,minmax(min(100%,225px),1fr)) }
.sfl-ref { font-size:15px; color:var(--sf-ink-3) }
.sfl-ref summary { cursor:pointer; margin-bottom:4px }
.sfl-detail h2 { overflow-wrap:anywhere; font-size:clamp(19px,2.4cqi,24px); line-height:1.36; color:var(--sf-ink); letter-spacing:-.02em }
.sfl-detail :is(p,code),.sfl-callout p { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; line-height:1.6; color:var(--sf-ink-2) }
.sfl-detail code { font-family:var(--sf-font-mono); color:var(--sf-ink) }
.sfl-value { padding:8px 10px; background:var(--sf-surface-subtle); border:1px solid var(--sf-hairline); border-radius:7px; color:var(--sf-ink) }
.sfl-value > code { flex:1 1 130px; min-width:0 }
.sfl-value.sfl-protected {
  display:grid; grid-template-columns:minmax(0,1fr) max-content;
  align-items:center; height:64px; gap:8px;
}
.sfl-protected > code { max-height:46px; overflow:auto; user-select:text; overscroll-behavior:contain }
.sfl-protected > .sfl-row { flex-wrap:nowrap }
.sfl-protected .sf-btn:first-child { min-width:70px }
.sfl-protected .sf-btn:nth-child(2) { order:-1 }
.sfl-value .sf-btn { min-height:26px; padding:3px 7px }
.sfl-empty { flex:1; align-content:center; justify-items:center; text-align:center; gap:9px; padding:34px 14px; color:var(--sf-ink-3) }
.sfl-empty strong { color:var(--sf-ink-2); font-size:15px }
.sfl-empty p,.sfl-empty small { max-width:32ch; line-height:1.7 }
.sfl-guide > svg { color:var(--sf-zone-accent) }
.sfl-guide strong { font-size:18px; color:var(--sf-ink) }
:is(.sf-library,.sfl-stack) small:not(.sfl-warning) { color:var(--sf-ink-3); font-size:15px; font-weight:400 }
.sfl-callout { align-items:flex-start; flex-wrap:nowrap; gap:10px; border-radius:8px; padding:12px; background:var(--sf-zone-soft); color:var(--sf-zone-accent) }
.sfl-callout div { min-width:0 }
.sfl-callout p { margin-top:4px }
.sfl-callout .sf-btn { margin-top:7px }
.sfl-history { border-left:2px solid var(--sf-zone-line); padding-left:12px; max-height:260px; overflow:auto }
.sfl-history details { padding-block:6px }
.sfl-history summary { color:var(--sf-ink-2) }
.sfl-history b { color:var(--sf-zone-accent) }
.sfl-history p,.sfl-history small,.sfl-link small,.sfl-permission small { display:block; margin-top:3px }
.sfl-links { gap:10px; border-top:1px solid var(--sf-hairline); padding-top:14px }
.sfl-link > div:first-child { min-width:0; flex:1 1 120px }
.sfl-link .sfl-row { gap:5px }
.sfl-field { gap:6px; font-size:15px; color:var(--sf-ink-2) }
.sfl-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr)); gap:12px }
.sfl-field :is(.sf-input,.sf-textarea) { width:100%; color:var(--sf-ink) }
.sfl-field .sf-input[readonly] { background:var(--sf-surface-subtle); color:var(--sf-ink-2) }
.sfl-field .sfl-secret { -webkit-text-security:disc; field-sizing:fixed; overflow-wrap:anywhere; font-family:var(--sf-font-mono) }
.sfl-permission { flex-wrap:nowrap; align-items:flex-start; color:var(--sf-ink-2); cursor:pointer }
.sfl-permission input { margin-top:3px; flex:none }
.sfl-picker { height:clamp(180px,calc(var(--sf-height,100dvh) - 340px),380px); border:1px solid var(--sf-border); padding:5px; border-radius:8px; overscroll-behavior:contain }
.sfl-picker > p { padding:24px 10px; text-align:center; color:var(--sf-ink-3) }
.sfl-stack .sf-subtabs { flex-wrap:wrap }
.sfl-stack .sf-subtab { flex:1; text-align:center; white-space:nowrap }
.sfl-end { justify-content:flex-end }
.sfl-back { display:none; justify-self:start }
@container sfl (max-width:640px) {
  .sfl-toolbar { padding:9px 11px; gap:7px }
  .sfl-toolbar .sf-subtabs { gap:1px }
  .sfl-toolbar .sf-subtab { font-size:15px; padding:5px 6px }
  .sfl-toolbar .sfl-row { margin-left:auto; gap:4px }
  .sfl-body { grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(0,1fr) }
  .sfl-body[data-detail=true] { grid-template-rows:minmax(0,1fr) }
  .sfl-body[data-detail=true] :is(.sfl-index,.sfl-toolbar),.sfl-body[data-detail=false] :is(.sfl-detail,.sfl-guide) { display:none }
  .sfl-index { border-right:0 }
  .sfl-back { display:inline-flex }
  .sfl-detail { padding:12px; gap:11px }
  .sfl-filters { grid-template-columns:minmax(0,1fr) auto; padding:9px }
  .sfl-filters > .sfl-row { grid-column:1/-1 }
}
@container sfl (max-width:390px) {
  .sfl-filters { grid-template-columns:minmax(0,1fr) }
  .sfl-toolbar .sf-subtabs { width:100% }
  .sfl-toolbar .sf-subtab { flex:auto; padding-inline:3px; text-align:center }
}

/* 3.0 XL manager modal (SfDialog portal): dedicated class scope, all text >= 15px. */
.sf-library-v3-modal { font-size:15px }
.sf-library-v3-modal .sf-dialog-panel { display:flex; flex-direction:column }
.sf-library-v3-modal .sf-dialog-body { flex:1 1 auto; min-height:0; padding:0; overflow:hidden; display:flex; flex-direction:column }
.sf-library-v3-modal .sf-dialog-body > .sf-library { flex:1 1 auto; min-height:0; height:auto }
.sf-library-v3-modal .sf-dialog-subtitle { font-size:15px !important }
.sf-library-v3-modal .sf-dialog-head h2 { font-size:18px }
.sf-library-v3-modal .sf-dialog-body :is(p,span,small,label,button,input,select,textarea,code,summary,strong,em,b,li,td,th,div) { font-size:max(15px,1em) }
.sf-library-v3-modal .sf-dialog-body :is(input,select,textarea) { font-size:15px }

`;
