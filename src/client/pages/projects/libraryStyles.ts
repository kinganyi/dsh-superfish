/** Project references and protected account controls. */
export const libraryStyles = `
/* Both the project dialog and the knowledge workspace use the same responsive index and reader. */
.sf-modal-body:has(> .sf-library) { padding:0; overflow:hidden; scrollbar-gutter:auto; border-radius:0 0 12px 12px }
.sf-modal-body > .sf-library { height:auto; flex:1 1 auto; min-height:0 }
.sf-library { min-height:0; min-width:0; display:flex; flex-direction:column; container:sfl / inline-size }
.sf-library[hidden] { display:none !important }
.sf-library[data-global=true] {
  height:calc(var(--atlas-height) + 42px); background:var(--sf-surface); border:1px solid var(--sf-border);
  border-radius:10px; overflow:hidden;
}
/* S02: the one SfDialog that hosts list ↔ editor. In list mode the library fills the body; in
   editor mode the body scrolls normally and the dialog footer holds 取消 / 保存. */
.sf-library-dialog .sf-dialog-body { padding:0; overflow:hidden; display:flex; flex-direction:column; gap:0; scrollbar-gutter:auto }
.sf-library-dialog .sf-dialog-body > .sf-library { flex:1 1 auto; min-height:0; height:auto }
.sf-dialog-portal-root.sf-library-dialog.sf-library-editing .sf-dialog-panel .sf-dialog-body, .sf-library-dialog.sf-library-editing > .sf-dialog-panel > .sf-dialog-body { padding:16px; overflow:auto; display:block; scrollbar-gutter:stable }
.sfl-editor-view { max-width:760px; min-width:0; display:flex; flex-direction:column; gap:12px }
.sfl-back-list { align-self:flex-start; margin-bottom:4px }
.sfl-label-row { display:flex; align-items:center; justify-content:space-between; gap:8px; min-width:0 }
.sfl-relabel { min-height:32px; padding:4px 8px; font-weight:500 }
.sfl-hint { font-size:15px; line-height:22px; color:var(--sf-ink-2) }
.sfl-editor-actions { margin-top:4px }
.sfl-body {
  display:grid; flex:1; min-height:0; grid-template-columns:clamp(260px,33%,350px) minmax(0,1fr);
  grid-template-rows:auto minmax(0,1fr);
}
.sfl-toolbar,.sfl-row,.sfl-value,.sfl-link,.sfl-entry,.sfl-callout,.sfl-permission {
  display:flex; align-items:center; flex-wrap:wrap; gap:8px; min-width:0;
}
.sfl-toolbar,.sfl-value,.sfl-link { justify-content:space-between }
.sfl-toolbar { grid-column:1/-1; padding:12px 16px; border-bottom:1px solid var(--sf-border) }
.sfl-toolbar .sf-subtab { font-size:15px; padding:4px 8px }
.sfl-toolbar b { font:600 15px/1 var(--sf-font-mono); padding-left:4px }
.sfl-toolbar b[data-alert=true],.sfl-warning,.sf-atlas small.sfl-warning { color:var(--sf-warn) }
.sfl-index { display:flex; flex-direction:column; min-height:0; border-right:1px solid var(--sf-border); background:var(--sf-surface-subtle) }
.sfl-index > .sfl-warning { padding:8px 12px }
.sfl-filters { padding:12px; display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; border-bottom:1px solid var(--sf-hairline) }
.sfl-filters > .sfl-row { grid-column:1/-1 }
.sfl-pending-quick { grid-column:1/-1; justify-self:start }
.sfl-filter-pop { position:relative; min-width:0 }
.sfl-filter-pop > summary { list-style:none; cursor:pointer; white-space:nowrap }
.sfl-filter-pop > summary::-webkit-details-marker { display:none }
.sfl-filter-pop[open] > summary { border-color:var(--sf-btn-primary-bg, var(--sf-accent)) }
.sfl-filter-panel {
  position:fixed; z-index:2; right:16px; top:64px; box-sizing:border-box;
  width:min(340px, calc(100vw - 32px)); max-height:min(480px, 70vh); overflow:auto;
  display:grid; gap:12px; padding:12px; font-size:15px; line-height:22px;
  color:var(--sf-ink); background:var(--sf-surface); border:1px solid var(--sf-border);
  border-radius:12px; box-shadow:var(--sf-shadow-md);
}
.sfl-filter-group { display:grid; gap:8px; min-width:0 }
.sfl-filter-group > strong { font-size:15px; font-weight:600; color:var(--sf-ink-2); line-height:22px }
.sfl-chips { display:flex; flex-wrap:wrap; gap:8px }
.sfl-chips .sf-btn { white-space:nowrap }
.sfl-chips .sf-btn[aria-pressed=true], .sfl-chips .sf-btn[aria-pressed=true]:hover:not(:disabled) {
  background:var(--sf-btn-primary-bg, var(--sf-accent)); color:var(--sf-btn-primary-fg, var(--sf-ink-inv, #ffffff)); box-shadow:none;
}
.sfl-filter-actions { justify-content:space-between; flex-wrap:nowrap; gap:8px }
.sfl-search { position:relative; min-width:0; color:var(--sf-ink-3); display:flex; align-items:center }
.sfl-search svg { position:absolute; left:10px; pointer-events:none }
.sfl-search .sf-input { padding-left:32px; width:100%; color:var(--sf-ink); font-size:15px }
.sfl-items { padding:8px; flex:1; min-height:0; overscroll-behavior:contain }
.sfl-entry { width:100%; text-align:left; border:0; background:none; padding:12px; border-radius:8px; flex-wrap:nowrap; gap:12px }
.sfl-entry:focus-visible { outline-offset:-2px }
.sfl-entry > i { width:32px; height:32px; flex:none; display:grid; place-items:center; border-radius:8px; color:var(--sf-ink-2); background:var(--sf-surface-well) }
.sfl-entry > span:first-of-type { min-width:0; flex:1 }
.sfl-entry > .sfl-warning { font-size:15px }
.sfl-entry :is(strong,small) { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.sfl-entry strong { font-size:15px }
.sfl-entry:hover:not(:disabled) { background:var(--sf-surface-hover) }
.sfl-entry[aria-current=true] { background:var(--sf-zone-soft); color:var(--sf-zone-accent); box-shadow:inset 3px 0 var(--sf-zone-accent) }
.sfl-entry[aria-current=true] i { background:var(--sf-zone-accent); color:var(--sf-ink-inv) }
.sfl-detail,.sfl-stack,.sfl-field,.sfl-links,.sfl-empty { min-width:0; display:grid; grid-template-columns:minmax(0,1fr); gap:16px; align-content:start }
.sfl-detail { padding:16px; gap:12px; overscroll-behavior:contain }
.sfl-detail > header { display:grid; gap:8px; min-width:0; grid-template-columns:minmax(0,1fr) }
.sfl-heading,.sfl-access { display:flex; align-items:center; flex-wrap:wrap; gap:8px }
.sfl-heading { justify-content:space-between }
.sfl-access { font-size:15px; font-weight:600; padding:4px 8px; gap:4px; border-radius:8px; color:var(--sf-zone-accent); background:var(--sf-zone-soft) }
.sfl-pair { display:grid; gap:12px; grid-template-columns:repeat(auto-fit,minmax(min(100%,225px),1fr)) }
.sfl-ref { font-size:15px; color:var(--sf-ink-2) }
.sfl-ref summary { cursor:pointer; margin-bottom:4px }
.sfl-ref code { display:block; overflow-wrap:anywhere; font-family:var(--sf-font-mono); font-size:15px; color:var(--sf-ink) }
.sfl-detail h2 { overflow-wrap:anywhere; font-size:clamp(18px,2.4cqi,24px); line-height:1.36; color:var(--sf-ink); letter-spacing:-.02em }
.sfl-detail :is(p,code),.sfl-callout p { white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; line-height:1.6; color:var(--sf-ink-2) }
.sfl-detail code { font-family:var(--sf-font-mono); color:var(--sf-ink) }
.sfl-value { padding:8px 12px; background:var(--sf-surface-subtle); border:1px solid var(--sf-hairline); border-radius:8px; color:var(--sf-ink) }
.sfl-value > code, .sfl-friendly { flex:1 1 130px; min-width:0; overflow-wrap:anywhere; font-size:15px; line-height:22px }
.sfl-value.sfl-protected {
  display:grid; grid-template-columns:minmax(0,1fr) max-content;
  align-items:center; height:64px; gap:8px;
}
.sfl-protected > code { max-height:46px; overflow:auto; user-select:text; overscroll-behavior:contain }
.sfl-protected > .sfl-row { flex-wrap:nowrap }
.sfl-protected .sf-btn:first-child { min-width:70px }
.sfl-protected .sf-btn:nth-child(2) { order:-1 }
.sfl-value .sf-btn { min-height:32px; padding:4px 10px }
.sfl-empty { flex:1; align-content:center; justify-items:center; text-align:center; gap:8px; padding:24px 16px; color:var(--sf-ink-2) }
.sfl-empty strong { color:var(--sf-ink-2); font-size:15px }
.sfl-empty p,.sfl-empty small { max-width:32ch; line-height:1.6; font-size:15px }
.sfl-guide > svg { color:var(--sf-zone-accent) }
.sfl-guide strong { font-size:18px; color:var(--sf-ink) }
.sfl-guide-actions { justify-content:center }
:is(.sf-library,.sfl-stack) small:not(.sfl-warning) { color:var(--sf-ink-2); font-size:15px; font-weight:400 }
.sfl-callout { align-items:flex-start; flex-wrap:nowrap; gap:12px; border-radius:8px; padding:12px; background:var(--sf-zone-soft); color:var(--sf-zone-accent) }
.sfl-callout div { min-width:0 }
.sfl-callout p { margin-top:4px }
.sfl-callout .sf-btn { margin-top:8px }
.sfl-history { border-left:2px solid var(--sf-zone-line); padding-left:12px; max-height:260px; overflow:auto }
.sfl-history details { padding-block:8px }
.sfl-history summary { color:var(--sf-ink-2) }
.sfl-history b { color:var(--sf-zone-accent) }
.sfl-history p,.sfl-history small,.sfl-link small,.sfl-permission small { display:block; margin-top:4px }
.sfl-links { gap:12px; border-top:1px solid var(--sf-hairline); padding-top:12px }
.sfl-link-form { width:100%; max-width:420px; box-sizing:border-box; justify-self:start }
.sfl-link-form .sf-select-wrap, .sfl-link-form .sf-select-trigger { width:100%; max-width:100%; min-width:0 }
.sfl-link-form > button { justify-self:start; width:auto; max-width:100% }
.sfl-link-form button { font-size:15px }
.sfl-link-form small { font-size:15px; line-height:22px }
.sfl-link > div:first-child { min-width:0; flex:1 1 120px }
.sfl-link .sfl-row { gap:8px }
.sfl-field { gap:4px; font-size:15px; color:var(--sf-ink-2) }
.sfl-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr)); gap:16px }
.sfl-field :is(.sf-input,.sf-textarea) { width:100%; color:var(--sf-ink) }
.sfl-field .sf-input[readonly] { background:var(--sf-surface-subtle); color:var(--sf-ink-2) }
.sfl-field .sfl-secret { -webkit-text-security:disc; field-sizing:fixed; overflow-wrap:anywhere; font-family:var(--sf-font-mono) }
.sfl-permission { flex-wrap:nowrap; align-items:flex-start; color:var(--sf-ink-2); cursor:pointer }
.sfl-permission input { margin-top:3px; flex:none }
.sfl-picker { height:clamp(180px,calc(var(--sf-height,100dvh) - 340px),380px); border:1px solid var(--sf-border); padding:4px; border-radius:8px; overscroll-behavior:contain }
.sfl-picker > p { padding:24px 12px; text-align:center; color:var(--sf-ink-2) }
.sfl-stack .sf-subtabs { flex-wrap:wrap }
.sfl-stack .sf-subtab { flex:1; text-align:center; white-space:nowrap; font-size:15px }
.sfl-end { justify-content:flex-end }
.sfl-back { display:none; justify-self:start }
@container sfl (max-width:640px) {
  .sfl-toolbar { padding:8px 12px; gap:8px }
  .sfl-toolbar .sf-subtabs { gap:4px }
  .sfl-toolbar .sf-subtab { font-size:15px; padding:4px 8px }
  .sfl-toolbar .sfl-row { margin-left:auto; gap:4px }
  .sfl-body { grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(0,1fr) }
  .sfl-body[data-detail=true] { grid-template-rows:minmax(0,1fr) }
  .sfl-body[data-detail=true] :is(.sfl-index,.sfl-toolbar),.sfl-body[data-detail=false] :is(.sfl-detail,.sfl-guide) { display:none }
  .sfl-index { border-right:0 }
  .sfl-back { display:inline-flex }
  .sfl-detail { padding:12px; gap:12px }
  .sfl-filters { grid-template-columns:minmax(0,1fr) auto; padding:8px 12px }
  .sfl-filters > .sfl-row { grid-column:1/-1 }
}
@container sfl (max-width:390px) {
  .sfl-toolbar .sf-subtabs { width:100% }
  .sfl-toolbar .sf-subtab { flex:auto; padding-inline:4px; text-align:center }
}

/* 3.0 compact manager modal (SfDialog portal): dedicated class scope, all text >= 15px. */
.sf-library-v3-modal .sf-dialog-head h2 { font-size:18px }
/* R-03/R-19: keep the material-manager dialog a compact medium window. The generic atelier
   panel rule (windowStyles.ts) is overridden here inside SfDialog's own portal scope, and the
   index list scrolls inside its pane so the footer stays visible in the editor view. */
.sf-dialog-portal-root .sf-dialog-panel.sf-library-v3-modal-panel.sf-library-v3-modal-panel {
  height:min(680px, calc(100dvh - 140px));
  max-height:min(680px, calc(100dvh - 140px));
}
.sf-dialog-portal-root.sf-library-v3-modal .sfl-items { min-height:0; overflow:auto }

/* R-48: eat the live --sf-* tokens from the surrounding theme root; never rebind them to atelier or warm paper. */
.sf-root .sf-library,.n1k-root .sf-library{color:var(--sf-ink);border:0;border-radius:0}
.sf-library .sfl-body{grid-template-rows:minmax(0,1fr);background:var(--sf-surface)}
.sf-library .sfl-lock{display:flex;align-items:center;justify-content:center;gap:8px;padding:16px 8px 12px}
.sf-library .sfl-lock strong{font:600 18px/26px var(--sf-font-sans, system-ui, sans-serif)}
.sf-library .sfl-toolbar{display:flex;gap:8px;padding:8px 12px 0;border:0}
.sf-library .sfl-toolbar select{flex:1;background:var(--sf-surface);border-radius:8px;border:1px solid var(--sf-border);color:inherit;padding:8px 12px;font:inherit}
.sf-library .sfl-index{background:var(--sf-surface-subtle);overflow:auto}
.sf-library .sfl-items{min-height:105px}
.sf-library .sfl-filters{padding:12px;gap:8px}
.sf-library .sfl-entry{border-radius:0;border-bottom:1px solid var(--sf-border);padding-block:12px;gap:12px;padding-inline:12px}
.sf-library .sfl-new{padding:12px;border-top:1px solid var(--sf-border)}
.sf-library .sfl-new button{flex:1;min-height:36px}
.sf-library .sfl-detail{padding:16px;gap:12px;background:var(--sf-surface)}
.sf-library .sfl-detail>header{gap:8px;padding-bottom:12px;border-bottom:1px solid var(--sf-border)}
.sf-library .sfl-detail header :is(h2,h3){font:600 18px/26px var(--sf-font-sans, system-ui, sans-serif)}
.sf-library .sfl-detail .sfl-value{background:var(--sf-surface-subtle);border:0;border-radius:8px;padding:12px 16px}
.sf-library .sfl-links{border-top:1px solid var(--sf-border);padding-top:12px;gap:12px}
.sf-library .sfl-link{border-left:3px solid var(--sf-accent);padding:12px}
.sf-library .sfl-detail button.sf-btn:not(.sf-btn-primary):not(.sf-btn-ghost){color:var(--sf-zone-accent);background:var(--sf-zone-soft);box-shadow:none;padding:6px 12px}
@container sfl (min-width:641px){.sf-library .sfl-detail .sfl-back{display:none}}
@container sfl (max-width:640px){.sf-library .sfl-lock{padding:4px}.sf-library .sfl-lock .folio-object{width:64px!important}.sf-library .sfl-lock strong{font-size:16px}}

.sf-library .sfl-detail .sfl-link{background:var(--sf-surface-subtle);padding:12px}
.sf-library .sfl-detail .sfl-link .sf-btn{background:none}
.sf-library .sfl-detail .sfl-entry small{margin-top:4px}

`;
