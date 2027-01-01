/* Portal tokens are self-contained: dialogs and select popovers carry the full
   derived palette inline on their portal root (tokensToCssVars) and inherit it. */
export const windowStyles = `
.sf-print-hint {
  position:fixed;pointer-events:none;z-index:2147483647;max-width:min(340px,calc(100vw - 16px));padding:8px 12px;
  color:var(--sf-ink,#101b33);background:var(--sf-surface,#ffffff);
  border:1px solid var(--sf-border-strong,#5f88df);border-inline-start:3px solid var(--sf-accent,#0956d6);
  font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));
  font-size:var(--sf-font-meta,15px);line-height:var(--sf-leading-meta,22px);font-weight:500;
  white-space:pre-line;overflow-wrap:anywhere;
  box-shadow:var(--sf-shadow-md);border-radius:var(--sf-r-ctrl,8px);
}
.sf-print-hint[data-theme=dark]{color-scheme:dark}
.sf-print-hint[data-theme=light]{color-scheme:light}
@media (prefers-reduced-motion:no-preference){.sf-print-hint{animation:sf-hint-in .14s ease-out}}
@media (prefers-reduced-motion:reduce){.sf-print-hint{animation:none;transition:none}}
@keyframes sf-hint-in {from{opacity:0;transform:translateY(3px)}}
.sf-dialog-portal-root[data-theme=dark],.sf-select-popover[data-theme=dark],.sf-modal-backdrop[data-theme=dark],.sf-modal-panel[data-theme=dark]{color-scheme:dark}
.sf-dialog-portal-root[data-theme=light],.sf-select-popover[data-theme=light],.sf-modal-backdrop[data-theme=light],.sf-modal-panel[data-theme=light]{color-scheme:light}
/* Primary-button tokens come from the single derived source (themeVarsFromTokens);
   these are only usage-site fallbacks for surfaces without an inline theme root. */
.sf-dialog-portal-root .sf-dialog-panel,.sf-dialog-panel,.sf-modal-backdrop .sf-modal-panel,.sf-modal-panel,.sf-drawer,.sf-select-popover {
  --sf-r-panel:12px;--sf-r-ctrl:8px;
  background-color:var(--sf-dialog-surface,var(--sf-surface,#ffffff));background-image:var(--folio-fibre,none);color:var(--sf-dialog-ink,var(--sf-ink));border:1px solid var(--sf-dialog-border,var(--sf-border));
  box-shadow:var(--sf-shadow-md);border-radius:var(--sf-r-panel,12px);
  font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));
}
/* R-19: no full-screen dim/blur backdrop layer; dialogs coexist with the host window controls. */
.sf-dialog-portal-root .sf-dialog-backdrop{display:none;pointer-events:none;background:transparent;backdrop-filter:none}
.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-head,
.sf-dialog-panel .sf-dialog-head,
.sf-modal-backdrop .sf-modal-panel .sf-modal-head,
.sf-modal-panel .sf-modal-head{
  padding:16px var(--inset,24px);min-height:56px;
  background-color:var(--sf-dialog-head-bg,var(--sf-bg,#f6f1e7));background-image:var(--folio-fibre,none);
  border-bottom:1px solid var(--sf-dialog-hairline,var(--sf-border));box-shadow:inset 0 -3px var(--sf-dialog-surface,var(--sf-surface));
}
.sf-dialog-panel .sf-dialog-head-text{border-inline-start:3px solid var(--brass);padding-inline-start:12px}
.sf-dialog-panel .sf-dialog-head h2,
.sf-modal-panel .sf-modal-head h2,
.sf-modal-panel .sf-modal-head strong{
  color:var(--sf-dialog-ink,var(--sf-ink));
  font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));
  font-size:var(--sf-font-title,18px);font-weight:600;line-height:var(--sf-leading-title,24px);letter-spacing:0;
}
.sf-dialog-panel .sf-dialog-head .sf-dialog-subtitle{font-size:var(--sf-font-meta,15px);line-height:var(--sf-leading-meta,22px);color:var(--sf-ink-2)}
.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-foot,
.sf-dialog-panel .sf-dialog-foot,
.sf-modal-panel .sf-modal-foot{background-color:var(--sf-dialog-foot-bg,var(--sf-surface));background-image:var(--folio-fibre,none);border-color:var(--sf-dialog-hairline,var(--sf-border));padding:12px var(--inset,24px);gap:8px;flex-wrap:wrap;flex:none}
.sf-dialog-panel .sf-dialog-close,
.sf-modal-panel .sf-modal-close{color:var(--sf-ink);background:transparent;border:0;border-radius:var(--sf-r-ctrl,8px);width:30px;height:30px;min-width:30px;min-height:30px;padding:0}
.sf-dialog-panel .sf-dialog-close:hover,
.sf-modal-panel .sf-modal-close:hover{background:var(--sf-dialog-surface-hover,var(--sf-surface-hover,var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))));color:var(--sf-dialog-ink,var(--sf-ink))}
:is(.sf-dialog-panel,.sf-modal-panel) :where(input:not([type=checkbox],[type=radio],[type=file],[type=range],[type=color]):not(.sf-input),select:not(.sf-select-trigger),textarea:not(.sf-textarea)),
:is(.sf-dialog-panel,.sf-modal-panel) :where(button:not([class])) {
  font:inherit;min-width:0;max-width:100%;box-sizing:border-box;min-height:36px;padding:7px 11px;
  background:var(--sf-surface);color:var(--sf-ink);border:1px solid var(--sf-border);border-radius:var(--sf-r-ctrl,8px)
}
:is(.sf-dialog-panel,.sf-modal-panel) :where(button:not([class])):enabled:hover{cursor:pointer;color:var(--sf-accent);background:var(--sf-bg)}
:is(.sf-dialog-panel,.sf-modal-panel) button:disabled{opacity:.45}
/* Keyboard ring for non-input controls only; inputs own their single focus halo in controls.ts. */
:is(.sf-root,.n1-shell,.sf-modal-backdrop,.sf-dialog-portal-root) :is(button,a,summary,[role="button"],[role="tab"],[role="switch"]):focus-visible{outline:2px solid var(--sf-focus-ring,var(--sf-btn-primary-bg,var(--sf-accent,#0956d6)));outline-offset:2px}
:is(.sf-root,.n1-shell,.sfr-desk,.sf-dialog-portal-root,.sf-modal-backdrop) input{accent-color:var(--sf-accent,#0956d6)}
@supports(appearance:base-select){
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) select:not([multiple],[size]),
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) select:not([multiple],[size])::picker(select){appearance:base-select}
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) select:not([multiple],[size]){align-items:center;gap:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) select::picker-icon{color:var(--sf-accent);margin-inline-start:auto;font-size:15px;transition:transform .18s}
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) select:open::picker-icon{transform:rotate(180deg)}
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) select::picker(select){
    background:var(--sf-surface,Canvas);color:var(--sf-ink,CanvasText);border:1px solid var(--sf-border,var(--sf-border-strong,#5f88df));
    border-radius:var(--sf-r-ctrl,8px);padding:4px;box-shadow:var(--sf-shadow-md);max-height:min(47vh,380px);max-width:calc(100vw - 18px);overflow:auto}
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) select:not([multiple],[size]) option{
    white-space:normal;overflow-wrap:anywhere;padding:9px 12px;border-radius:4px;cursor:pointer;font:inherit}
  :is(.n1-shell,.sf-dialog-panel,.sf-dialog-portal-root,.sf-modal-panel,.sfr-desk,.sf-root) option:is(:hover,:checked,:focus){
    background:var(--atelier-option-mix,var(--sf-surface-hover,rgba(0,0,0,.06)));color:var(--sf-accent)}
}

/* Keep the outer frame stationary. Only the active work area may scroll. */
.sf-dialog-portal-root .sf-dialog-panel:is(.sf-multiview,:has([role=tablist]),:has(.sf-subtabs),.sf-library-v3-modal-panel),
.sf-dialog-portal-root:is(.crew-popup,.sf-home-room) .sf-dialog-panel{
 height:min(810px,88dvh);max-height:calc(100dvh - 32px)
}
.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-body{min-width:0;scrollbar-gutter:stable;scroll-padding-block:16px}
.sf-dialog-portal-root .sf-dialog-panel:is(.sf-multiview,.sf-library-v3-modal-panel) .sf-dialog-body,
.sf-dialog-portal-root:is(.crew-popup,.sf-home-room) .sf-dialog-panel .sf-dialog-body{padding:0;scrollbar-gutter:auto}
.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-foot{gap:10px;flex-wrap:wrap}
.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-head-text{min-width:0;overflow-wrap:anywhere}
.sf-dialog-portal-root .sf-dialog-panel :is(.sf-dialog-head,.sf-dialog-foot) button{flex-shrink:0}
.sf-dialog-portal-root .pf-quick .pf-sheet,.sf-dialog-portal-root .pf-pop .pf-dialog-body{min-height:100%}
.sf-dialog-portal-root .pf-quick .pf-sheet .qs{justify-content:flex-start;padding-top:0}
.sf-dialog-portal-root .pf-quick .qs-tabs{position:sticky;top:0;background:var(--sf-surface);z-index:3;padding-top:20px}
.sf-dialog-portal-root .pf-quick .sf-dialog-body{scrollbar-gutter:stable}
.sf-dialog-portal-root.sf-home-room .sf-dialog-body [data-testid=one-self-home-production],.sf-dialog-portal-root.sf-home-room .sf-home-scope{height:100%;min-height:0}
.sf-dialog-portal-root.sf-home-room .sf-home-view{height:100%}
.sf-dialog-portal-root.sf-home-room .sf-dialog-panel .sf-home-toolbar nav button{background:none;border:0;color:var(--sf-ink-2);border-radius:0;font-size:16px;padding:9px 13px}
.sf-dialog-portal-root.sf-home-room .sf-dialog-panel .sf-home-toolbar nav button[aria-pressed=true]{box-shadow:inset 0 -3px var(--brass);color:var(--sf-accent);font-weight:700}


/* Dynamic sheets own the available height. Small confirmations retain intrinsic size. */
.sf-dialog-portal-root .sf-dialog-panel.sf-multiview{height:min(754px,88dvh);max-height:calc(100dvh - 28px)}
.sf-dialog-portal-root .sf-dialog-panel.pf-quick{height:min(770px,88dvh)}
.sf-dialog-panel.sf-multiview .pf-dialog-body{height:100%}
.sf-dialog-panel.pf-quick .pf-sheet{height:auto}
.sf-dialog-panel .sf-dialog-body,.sf-modal-body{line-height:1.6;overscroll-behavior:contain}
.sf-dialog-panel :where(form,fieldset,section,article,.sf-dialog-head-text),.sf-modal-panel :where(form,fieldset,section,article){min-width:0;overflow-wrap:anywhere}
.sf-dialog-panel :where(.sf-dialog-body>form,.sf-dialog-body>fieldset,.sf-dialog-body>section:not([class])):not([class]){display:grid;gap:16px}
.sf-dialog-panel :where(label:not([class]):has(>input:not([type=radio],[type=checkbox]),>textarea,>select)){display:flex;flex-direction:column;gap:6px;align-items:stretch}
.sf-dialog-panel label:not([class])> :is(input:not([type=checkbox],[type=radio]),textarea,select){width:100%;min-width:0}
.sf-dialog-panel :where(button,summary){line-height:1.45;overflow-wrap:anywhere}
/* Legacy .sf-modal-panel: zero component output in src/, retained only because styles/controls.ts,
   pages/evolution/styles.ts and tests/v3-s0a-foundation-contract.test.tsx still reference it. */
.sf-modal-panel{display:flex;flex-direction:column;max-height:min(860px,88vh);max-width:calc(100vw - 32px);min-height:0;overflow:hidden}
.sf-modal-backdrop .sf-modal-panel{display:flex;flex-direction:column;max-height:min(860px,88vh);max-width:calc(100vw - 32px);min-height:0;overflow:hidden}
.sf-modal-backdrop .sf-modal-panel :is(.sf-modal-head,.sf-modal-foot){padding:16px var(--inset,24px);display:flex;align-items:center;gap:12px;flex:none;flex-wrap:wrap}
.sf-modal-backdrop .sf-modal-panel .sf-modal-head{justify-content:space-between}
.sf-modal-backdrop .sf-modal-panel .sf-modal-body{flex:1 1 auto;min-height:0;overflow:auto;padding:16px var(--inset,24px);scrollbar-gutter:stable}
.sf-modal-backdrop .sf-modal-panel .sf-modal-foot{justify-content:flex-end;border-top:1px solid var(--sf-border)}
.sf-modal-backdrop .sf-modal-panel:has([role=tablist],.sf-subtabs){height:min(754px,88dvh)}
.sf-modal-backdrop .sf-modal-panel{max-height:min(860px,88vh,100%)}
.sf-root .sf-confirm-wrap:popover-open{color:var(--sf-ink);background:var(--sf-surface);border:1px solid var(--sf-border);padding:16px 20px;max-width:min(400px,94vw);line-height:1.6}
.sf-root .sf-orb-bubble{line-height:1.65;overflow-wrap:anywhere}
@media(max-width:600px),(max-height:620px){
.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-head,.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-foot,.sf-modal-backdrop .sf-modal-panel :is(.sf-modal-head,.sf-modal-foot){padding:12px 16px;gap:8px}
.sf-dialog-portal-root .sf-dialog-panel .sf-dialog-head h2{font-size:18px}
.sf-modal-backdrop .sf-modal-panel .sf-modal-body{padding:16px}
}

/* One spacing scale across portal dialogs and earlier embedded windows (all multiples of 4px).
   Object workspaces and split panes control their own internal gutters. */
:is(.sf-dialog-panel,.sf-modal-panel){
 --inset:24px;--flow:16px;
}
[data-sf-layout]:not([data-sf-layout=workspace])>:is(.sf-dialog-body,.sf-modal-body){
  padding:var(--inset);scrollbar-gutter:stable;scroll-padding:16px;line-height:1.68;
}
[data-sf-layout] :is(.sf-dialog-head,.sf-modal-head,.sf-dialog-foot,.sf-modal-foot){
  padding-inline:var(--inset);min-width:0;row-gap:8px
}
[data-sf-layout="confirm"]>:is(.sf-dialog-body,.sf-modal-body){
  padding-block:16px;line-height:1.8;overflow-wrap:anywhere;scrollbar-gutter:auto
}
[data-sf-layout="confirm"] :is(.sf-dialog-foot,.sf-modal-foot){gap:8px;padding-block:12px}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=compose],
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=review]{height:min(740px,86dvh)}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=reader]{height:min(684px,84dvh)}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=reader] :is(.sf-dialog-body,.sf-modal-body){line-height:1.8;word-break:normal;overflow-wrap:anywhere}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=reader] :is(.sf-dialog-body,.sf-modal-body) p{margin-block:6px 12px}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=reader] .n1k-gd{gap:14px!important}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=reader] .n1k-gd>div:last-child button{padding:10px 14px!important;border-radius:3px!important}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=reader] .n1k-gd>div:last-child button:hover{color:var(--sf-accent)!important;background:var(--sf-bg)!important}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=picker]{height:min(612px,81dvh)}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout=picker] :is(.sf-dialog-body,.sf-modal-body){padding-block:16px}
:is(.sf-dialog-panel,.sf-modal-panel):is([data-sf-layout=editor],[data-sf-layout=compose],[data-sf-layout=picker]) :is(.sf-dialog-body,.sf-modal-body) :where(form,fieldset){row-gap:var(--flow)}
:is(.sf-dialog-panel,.sf-modal-panel):is([data-sf-layout=editor],[data-sf-layout=compose]) :where(label:not([class])){line-height:1.6}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout]:not([data-sf-layout=workspace]) :where(label:not([class])>input:not([type=radio],[type=checkbox]),label:not([class])>select,label:not([class])>textarea){min-height:36px;max-width:100%;line-height:1.55}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout] :where(button:not([class]),button.sf-btn){max-width:100%;white-space:normal;overflow-wrap:anywhere}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout] :where(button:not([class]),button.sf-btn:not(.sf-btn-sm)){min-height:36px}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout] :where(button:not([class])){padding:6px 14px;font-weight:500}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout] :where(.sf-dialog-foot,.sf-modal-foot) :where(button:not([class]),button.sf-btn){min-width:70px}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout] :where(.sf-dialog-body,.sf-modal-body) :where(label:not([class])):has(>input:is([type=radio],[type=checkbox])){display:flex;gap:8px;align-items:baseline}
:is(.sf-dialog-panel,.sf-modal-panel)[data-sf-layout] :where(input[type=checkbox],input[type=radio]){flex:none;accent-color:var(--sf-accent)}
:is([data-sf-layout] .sf-self-confirm,[role=alertdialog].sf-self-confirm){display:flex;align-items:center;flex-wrap:wrap;gap:10px;background:var(--atelier-caution,var(--sf-bg));padding:12px 16px;line-height:1.65}
[data-sf-layout] :where(.sf-self-confirm)>span{flex:1 1 240px}
[data-sf-layout] .sf-dialog-body :where(pre,table){max-width:100%;overflow:auto}
[data-sf-layout] .sf-dialog-body :where(pre){white-space:pre-wrap;overflow-wrap:anywhere}
@media(max-width:600px),(max-height:620px){
:is(.sf-dialog-panel,.sf-modal-panel){--inset:16px;--flow:12px}
[data-sf-layout]:not([data-sf-layout=workspace])>:is(.sf-dialog-body,.sf-modal-body){padding-block:12px}
}

.sf-dialog-panel .folio-compose{display:grid;gap:16px;line-height:1.65;min-width:0}
.folio-compose .folio-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(236px,100%),1fr));gap:12px 18px}
.folio-compose .folio-note-meta{border-block:1px solid var(--sf-border);padding:10px 0}
.folio-compose .folio-note-meta summary{cursor:pointer;color:var(--sf-accent)}
.folio-compose .folio-note-meta label{margin-top:12px}
.sf-dialog-panel .folio-compose textarea[aria-label="正文 Markdown"]{padding:16px!important;line-height:1.8!important;font-size:16px!important}
.sf-dialog-panel.folio-versions .sf-dialog-body>div:first-child>div:first-child{align-items:flex-end!important;gap:12px!important}
.folio-versions label{align-items:flex-start!important}
.folio-versions .folio-original{margin:12px 0;padding:16px 24px;background:var(--sf-bg);border-top:2px solid var(--brass);line-height:1.85}
.folio-versions .folio-original>div{margin-top:12px;max-height:38vh;overflow:auto;white-space:pre-wrap;font-size:16px;overflow-wrap:anywhere}
.sf-modal-backdrop .sf-modal-panel[data-sf-layout=editor] .sf-modal-foot button:disabled{opacity:.45}
.sf-modal-backdrop .sf-modal-panel[data-sf-layout=editor] form.sfl-stack{gap:16px}
.sf-modal-backdrop .sf-modal-panel .sf-modal-head{box-shadow:inset 3px 0 var(--brass)}
.sf-modal-backdrop{backdrop-filter:none;background-color:transparent}

`;
