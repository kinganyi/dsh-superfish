export const galleryStyle = `
.crew-gallery.n1b-page,.crew-room.n1b-page{--n1b-canvas:var(--sf-bg,#ffffff);--n1b-ink:var(--sf-ink,#162e38);--n1b-line:var(--sf-border,#dce6e9);--n1b-rail:var(--sf-surface,#ffffff);display:flex;flex-direction:column;overflow:hidden}
.crew-bar{display:flex;align-items:center;gap:4px;flex-wrap:nowrap;min-height:52px;padding:0 16px;border-bottom:1px solid var(--sf-border,#d8e2e0);background:var(--sf-surface,#f7f8f5)}
.crew-room nav,.fn-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 16px;border-bottom:1px solid var(--sf-border,#dce6e9);background:var(--sf-surface,#ffffff)}
.crew-bar .n1b-search{flex:0 1 240px;min-width:0;max-width:240px;margin:0}
.crew-bar .sf-btn{flex:none}
.crew-room nav button{font-size:16px;border-radius:0;padding:8px 12px}
.crew-room nav button[aria-pressed=true]{box-shadow:inset 0 -3px var(--brass);color:var(--sf-accent,#075c63)}
.crew-stage{isolation:isolate;position:relative;flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable;background:radial-gradient(ellipse at 42% 2%,var(--sf-surface,#ffffff),transparent 80%),linear-gradient(var(--sf-bg,#ffffff),var(--sf-surface-subtle,#f4f7f8));padding:2% 3% 8%}
.crew-water{position:absolute;inset:0;z-index:-1;opacity:.15;pointer-events:none;overflow:hidden}
.crew-water .n1b-reef{width:100%;height:100%}
.crew-line{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(176px,100%),1fr));column-gap:14px;row-gap:18px}
.crew-line article{text-align:center;display:flex;flex-direction:column;position:relative;min-width:0}
.crew-line .crew-open{display:flex;flex-direction:column;padding:0;gap:4px;font-weight:400;width:100%;border-radius:0}
.crew-line .crew-open:enabled:hover{background:none}
.crew-line strong{font:600 16px/1.5 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif))}
.crew-line strong small{font-size:15px;line-height:22px;font-weight:500}
.crew-line .crew-open>span:last-child{color:var(--sf-ink-2,#40515d);font-size:15px;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.crew-line .crew-print{width:84px;height:84px;margin:0 auto;aspect-ratio:1;display:grid;place-items:center;position:relative;isolation:isolate}
.crew-line .crew-print:before{content:"";position:absolute;inset:0;border-radius:50%;border:1px solid var(--sf-accent-border,rgba(127,127,127,.26));background:radial-gradient(circle at 50% 35%,var(--sf-surface,#ffffff),var(--sf-surface-subtle,#f4f7f8));z-index:-1}
.crew-line article:nth-child(3n+2) .crew-print:before{background:radial-gradient(circle at 50% 35%,var(--sf-surface,#ffffff),var(--sf-surface-well,#f1f4f5))}
.crew-line article:nth-child(3n) .crew-print:before{background:radial-gradient(circle at 50% 35%,var(--sf-surface,#ffffff),var(--sf-accent-soft,rgba(7,92,99,.10)))}
.crew-stage .crew-line .crew-print .n1b-avatar{width:84px;height:84px;background:none;box-shadow:none;border:none;border-radius:0;overflow:visible;filter:drop-shadow(0 6px 5px #0628322b)}
.crew-stage .crew-line .n1b-avatar>*{width:100%!important;height:100%!important;max-height:84px;object-fit:contain}
.crew-options{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:36px;gap:0;width:100%;max-width:176px;margin:10px auto 0;padding:0;border:1px solid var(--sf-border,rgba(127,127,127,0.26));border-radius:10px;background:var(--sf-surface,transparent);overflow:hidden}
.crew-line .crew-options > button.crew-cell-btn{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:0;margin:0;border:0;border-radius:0;box-shadow:none;background:transparent;color:var(--sf-ink,#16242c);font-size:15px;line-height:22px;font-weight:500;min-width:0;width:100%;height:36px;min-height:36px;padding:0 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .15s ease}
.crew-line .crew-options > button.crew-cell-btn:nth-child(odd){border-right:1px solid var(--sf-border,#dce6e9)}
.crew-line .crew-options > button.crew-cell-btn:nth-child(-n+2){border-bottom:1px solid var(--sf-border,#dce6e9)}
.crew-line .crew-options > button.crew-cell-btn:enabled:hover{background:var(--sf-surface-hover,rgba(127,127,127,0.08));color:var(--sf-ink,#16242c)}
.crew-line .crew-options > button.crew-cell-btn:enabled:active{transform:none;background:var(--sf-surface-hover,rgba(127,127,127,0.12))}
.crew-line .crew-options > button.crew-cell-btn:focus-visible{outline:2px solid var(--sf-focus-ring,var(--sf-accent,#4d6bfe));outline-offset:-2px;z-index:1}
.crew-line .crew-options > button.crew-cell-btn:disabled{opacity:.45;cursor:not-allowed;color:var(--sf-ink,#16242c)}
@media (prefers-reduced-motion:reduce){.crew-line .crew-options > button.crew-cell-btn{transition:none}}
.crew-popup .sf-dialog-panel .sf-dialog-body{padding:0;overflow:hidden;height:min(665px,72vh);max-height:100%}
.crew-room.n1b-page{height:min(665px,72vh)}
.crew-room nav{justify-content:center;flex:none}
.crew-chambers{overflow:auto;min-height:0;flex:1;padding:16px 4%}
.crew-chambers .n1b-identity{min-height:440px;position:relative;border-radius:5px}
.crew-chambers [hidden]{display:none}
.crew-chambers details{padding:12px 0}
.crew-chambers summary{cursor:pointer;color:var(--sf-accent,#075c63)}
@keyframes crew-rise{from{transform:translateY(14px);opacity:0}}
@media (prefers-reduced-motion:no-preference){
 .crew-line .crew-print{animation:crew-rise .38s ease-out backwards}
 .crew-stage .crew-line .crew-print .n1b-avatar{transition:transform .26s}
 .crew-stage .crew-open:is(:hover,:focus-visible) .n1b-avatar{transform:translateY(-6px) scale(1.045)}
 .crew-gallery .sf-crew-gaze{transform-origin:48px 54px;animation:sf-crew-blink 7s ease infinite;animation-delay:var(--crew-phase,0s)}
 .crew-gallery .crew-print .sf-crew-diver{animation:sf-robot-float 5.6s ease-in-out infinite;animation-delay:var(--crew-phase,0s)}
 .crew-gallery .sf-crew-dive{transform-origin:center;transition:transform .28s}
 .crew-gallery .crew-open:is(:hover,:focus-visible) .sf-crew-dive{transform:translateY(-4px) rotate(4deg)}
 @keyframes sf-crew-blink{0%,91%,95%,100%{transform:scaleY(1)}93%{transform:scaleY(.08)}}
 @keyframes sf-robot-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-4%)}}
}
@container n1b (max-width:630px){.crew-line{grid-template-columns:repeat(auto-fill,minmax(min(150px,100%),1fr));column-gap:10px;row-gap:16px}.crew-bar .n1b-search{flex:1 1 100px;max-width:200px}.crew-bar,.crew-room nav{gap:4px}.crew-room nav button{padding:4px 8px;font-size:15px}}
@container n1b (max-width:480px){.crew-bar.sf-subnav-bar{flex-wrap:nowrap;overflow-x:auto;padding-bottom:0}.crew-bar .sf-subnav-spacer{display:none}.crew-bar .n1b-search{order:5;flex:none;width:140px;max-width:none}.crew-bar .sf-btn{order:6}}

.fn-library{flex:1;min-height:0;display:grid;grid-template-columns:clamp(260px,28%,384px) minmax(0,1fr)}
.fn-library aside{display:flex;flex-direction:column;min-height:0;background:var(--sf-surface-subtle,#f8fafa);border-right:1px solid var(--sf-border,#dce6e9)}
.fn-tools,.fn-library footer{display:flex;gap:8px;align-items:center;padding:12px;background:none;justify-content:space-between}
.fn-tools input,.fn-tools select,.fn-form :is(input,select,textarea){background:var(--sf-surface,#ffffff);border:1px solid var(--sf-border-strong,var(--sf-border,#c8d2d7));border-radius:8px;padding:8px 12px;color:var(--sf-ink,#16242c);font:inherit;font-size:15px;width:100%}
.fn-tools :is(input,select):is(:focus,:focus-visible),.fn-form :is(input,select,textarea):is(:focus,:focus-visible){outline:none;border-color:var(--sf-focus-ring,var(--sf-accent,#075c63));box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.18))}
.fn-tools input{flex:1 1 105px}.fn-tools select{width:auto}
.fn-shelf,.fn-read{overflow:auto;flex:1;scrollbar-gutter:stable}
.fn-library .fn-shelf button{display:grid;text-align:left;justify-content:stretch;width:100%;gap:4px;border-radius:0;padding:12px 16px;border-bottom:1px solid var(--sf-border,#dce6e9)}
.fn-shelf button[aria-pressed=true]{background:var(--sf-surface,#ffffff);box-shadow:inset 4px 0 var(--sf-accent,#075c63)}
.fn-shelf span,.fn-read header span{font-size:15px;color:var(--sf-ink-2,#40515d);font-weight:400}
.fn-read,.fn-empty{padding:28px 6%;background:var(--sf-surface,#ffffff)}
.fn-read header,.fn-pair{display:flex;justify-content:space-between;align-items:center;gap:12px}
.fn-read header button{flex:none}
.fn-read h2{font:600 18px/1.6 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif))}
.fn-read nav{position:sticky;top:-1px;display:flex;flex-wrap:wrap;gap:4px;margin:16px 0;background:var(--sf-surface,#ffffff);border-block:1px solid var(--sf-border,#dce6e9)}
.fn-read nav button[aria-pressed=true]{color:var(--sf-accent,#075c63);border-radius:0;box-shadow:inset 0 -3px var(--brass)}
.fn-read section>div,.fn-read details,.fn-form{padding:12px 0;border-bottom:1px solid var(--sf-border,#dce6e9)}
.fn-read summary{cursor:pointer}.fn-prose{white-space:pre-wrap;line-height:1.9;margin:12px auto}
.fn-read [role=alert]{color:var(--sf-danger,#ba392e)}
.fn-form,.fn-form label{display:grid;gap:12px}
.fn-slug-row{display:flex;gap:8px;align-items:center;min-width:0}
.fn-slug-row input{flex:1;min-width:0}
.fn-form small{font-size:15px;line-height:22px;color:var(--sf-ink-2,#40515d)}
.fn-form :is(input,select,textarea)::placeholder{color:var(--sf-ink-3,#60717c);opacity:1}
.fn-form button,.fn-pair button:last-child,.fn-read details button{justify-self:start}
.fn-empty{display:grid;justify-items:center;align-content:center;gap:16px;text-align:center}
.fn-dialog{max-height:65vh}
@container n1b (max-width:680px){.fn-library{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.fn-library aside{max-height:240px}.fn-read{padding:16px}.fn-library footer,.fn-tools{padding:4px 8px}}


.crew-popup .sf-dialog-body{container:portrait / inline-size}
.crew-popup .crew-room.n1b-page{height:100%;display:grid;grid-template-columns:clamp(185px,23%,234px) minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
.crew-pass{display:flex;flex-direction:column;overflow:auto;background:var(--sf-surface-subtle,#f8fafa);border-right:1px solid var(--sf-border,#dce6e9)}
/* 伙伴立绘舞台（角色插画固定海景色）：不随普通主题令牌改写。 */
.crew-bust{display:grid;place-items:center;position:relative;isolation:isolate;overflow:hidden;min-height:140px;height:35%;background:radial-gradient(ellipse at top,#86c6bd,#1c636b 70%,#143d52)}
.crew-bust>svg:first-child{position:absolute;inset:0;width:100%;height:100%;z-index:-1;opacity:.4}
.crew-bust .n1b-avatar,.crew-bust img{height:100%;width:100%;max-width:175px;max-height:175px;object-fit:contain}
.crew-room .crew-pass nav{padding:20px 12px;align-items:stretch;gap:4px;flex-flow:column nowrap;border:none;background:none}
.crew-pass nav button{display:flex;justify-content:flex-start;align-items:center;gap:8px;min-height:36px}
.crew-room .crew-pass nav button[aria-pressed=true]{box-shadow:inset 3px 0 var(--brass);background:var(--sf-surface,#ffffff)}
.crew-room .crew-chambers{padding:clamp(16px,3cqw,32px);scrollbar-gutter:stable;overflow-wrap:anywhere}
.crew-room .crew-chambers .n1b-enhance{margin:0;padding:0;border:none}
.mem-room .mem-scope,.mem-room .mem-search,.fn-collection,.fn-target{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.mem-room .mem-scope{border-bottom:1px solid var(--sf-border,#dce6e9);gap:0}
.mem-room .mem-scope button{border:0;border-radius:0;background:none;padding:8px clamp(8px,1.5cqw,16px) 12px;font-weight:600}
.mem-room .mem-scope button[aria-pressed=true]{color:var(--sf-accent,#075c63);box-shadow:inset 0 -3px var(--brass)}
.mem-room .mem-scope span{font-size:15px;font-weight:400;color:var(--sf-ink-2,#40515d)}
.mem-caption{margin:12px 0 16px;color:var(--sf-ink-2,#40515d);line-height:1.7}
.mem-search{margin-bottom:16px}
.mem-room .mem-search input{flex:1 1 180px;min-width:0;max-width:none;padding:8px 12px;border:1px solid var(--sf-border-strong,var(--sf-border,#c8d2d7));background:var(--sf-surface,#ffffff);border-radius:8px;font-size:15px;outline:none}
.mem-room .n1e-items{gap:0;max-height:none;overflow:visible}
.mem-room article.n1e-item{background:none;border:0;border-bottom:1px solid var(--sf-border,#dce6e9);border-radius:0;box-shadow:none;padding:16px 0;line-height:1.65}
.mem-room .n1e-item-head,.mem-room .n1e-item-head strong{font-size:16px}
.mem-room .n1e-item .mem-edit{font-weight:600}
.mem-room article.n1e-item[data-memory-entry]:focus-visible{outline:2px solid var(--sf-focus-ring,var(--n1b-focus));outline-offset:2px}
.mem-room details.mem-audit{margin:20px 0}
.fn-collection,.fn-target{justify-content:space-between;border-bottom:1px solid var(--sf-border,#dce6e9);padding-bottom:16px}
.fn-target{padding:12px 0;margin-bottom:16px;color:var(--sf-ink,#16242c)}
.fn-quiet{text-align:center;padding:24px 16px;color:var(--sf-ink-2,#40515d)}
.fn-quiet img,.fn-quiet svg{max-height:148px;max-width:80%}
@container portrait (max-width:690px){
.crew-popup .crew-room.n1b-page{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
.crew-pass{border:0}.crew-bust{display:none}.crew-room .crew-pass nav{flex-flow:row wrap;padding:8px;gap:4px}
.crew-pass nav button{padding:8px;min-height:36px;font-size:15px}.crew-pass nav svg{display:none}
.crew-room .crew-pass nav button[aria-pressed=true]{box-shadow:inset 0 -3px var(--brass)}
}

.crew-room .fn-quiet{display:flex;align-items:center;flex-direction:column;gap:16px;padding:clamp(20px,6vh,60px) 0}
.crew-room .fn-quiet strong{font:600 18px/1.5 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif));color:var(--sf-ink,#16242c)}
.crew-room .mem-room p.mem-caption{margin:12px 0 16px}
.crew-room .mem-room .n1e-item time{margin-right:12px}
.crew-room .mem-room .n1e-item p{margin:8px 0 8px}
.fn-read details{padding:12px 0;border-bottom:1px solid var(--sf-border,#dce6e9)}
.fn-read details summary{cursor:pointer}.fn-read details button+button{margin-inline-start:12px}


.crew-identity{display:flex;flex-direction:column;align-items:flex-start;gap:16px;padding:4px 0;color:var(--sf-ink,#16242c)}
.crew-room .crew-identity :is(.crew-portrait,.crew-edit){border:1px solid var(--sf-border,#dce6e9);border-radius:var(--sf-r-ctrl,8px);padding:8px 16px}
.crew-room .crew-identity .crew-profile,.crew-room .crew-editor{width:100%;display:grid;gap:16px}
.crew-profile h2 button{font:600 24px/1.5 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif));padding:0;text-align:left}
.crew-profile .crew-bio{white-space:pre-wrap;line-height:1.85}
.crew-bio[data-expanded=false]{max-height:13em;overflow:auto}
.crew-profile-actions,.crew-editor .n1b-actions{display:flex;gap:12px;justify-content:flex-start;flex-wrap:wrap}
.crew-editor input,.crew-editor textarea{font:inherit;line-height:1.65;padding:12px 12px}
.crew-editor textarea{min-height:140px}
.crew-room .crew-editor .n1b-save{background:var(--sf-btn-primary-bg,#075c63);color:var(--sf-btn-primary-fg,#ffffff);padding:8px 16px}
.fn-read .fn-expect{background:var(--sf-surface-subtle,#f8fafa);padding:12px 16px;margin:16px 0;color:var(--sf-ink,#16242c)}
.fn-read .fn-form label{display:grid;gap:8px}


.crew-room .crew-editor :is(input,textarea),.sf-dialog-panel .fn-form :is(input,textarea){
  border:1px solid var(--sf-border,#dce6e9);background:var(--sf-surface,#ffffff);color:var(--sf-ink,#16242c);border-radius:5px
}
.crew-room .crew-profile h2 button{font:600 24px/1.4 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif));padding:0}
.crew-room .crew-profile .crew-bio{background:var(--sf-surface-subtle,#f8fafa);padding:16px 20px;border-left:3px solid var(--brass);line-height:1.85}
.crew-room .crew-identity{position:relative;gap:24px}
.crew-room .crew-profile{padding-top:8px;border-top:1px solid var(--sf-border,#dce6e9)}
.sf-dialog-panel .fn-dialog{overflow:visible;padding:4px}
.mem-room .n1e-item .sf-btn-sm{min-height:32px}


/* ==========================================================================
   R4 — 晴海高饱和明亮配色 + 伙伴头像视觉主位（追加覆盖，不改既有规则语义）
   ========================================================================== */
.crew-gallery.n1b-page,.crew-room.n1b-page{
  --n1b-canvas:#F3F7FF;--n1b-rail:#FFFFFF;--n1b-ink:#101B33;--n1b-muted:#34476B;--n1b-line:#B7CCF2;
  --n1b-accent:#0956D6;--n1b-tint:#E6F0FF;--n1b-action:#0B63F6;--n1b-on-action:#FFFFFF;--n1b-focus:#0B63F6;
  --n1b-danger:#D92D20;--n1b-caution:#9A5B00;
}
.crew-gallery.n1b-page{background:#F3F7FF;color:#101B33}
[data-theme="dark"] .crew-gallery.n1b-page,[data-theme="dark"] .crew-room.n1b-page{
  --n1b-canvas:#0B1326;--n1b-rail:#14203B;--n1b-ink:#F4F8FF;--n1b-muted:#C9D8F7;--n1b-line:#2D4370;
  --n1b-accent:#5BA0FF;--n1b-tint:rgba(91,160,255,.18);--n1b-action:#1E6BFF;--n1b-on-action:#FFFFFF;--n1b-focus:#5BA0FF;
  --n1b-danger:#FF7A6B;--n1b-caution:#FFCC4D;
}
[data-theme="dark"] .crew-gallery.n1b-page{background:#0B1326;color:#F4F8FF}
.crew-gallery .crew-bar{background:#FFFFFF;border-bottom-color:#B7CCF2}
[data-theme="dark"] .crew-gallery .crew-bar{background:#14203B;border-bottom-color:#2D4370}
.crew-gallery .crew-stage{
  background:radial-gradient(ellipse at 42% 2%,#FFFFFF,rgba(255,255,255,0) 78%),linear-gradient(#F3F7FF,#EAF1FF);
  padding:3% 3% 8%;
}
[data-theme="dark"] .crew-gallery .crew-stage{background:radial-gradient(ellipse at 42% 2%,#1C2D52,rgba(28,45,82,0) 78%),linear-gradient(#0B1326,#0F1930)}
.crew-gallery .crew-water{opacity:.08}
.crew-gallery .crew-line{column-gap:16px;row-gap:18px}
.crew-gallery .crew-line article{
  background:#FFFFFF;border:1px solid #DCE8FB;border-radius:18px;padding:16px 10px 12px;
  box-shadow:0 8px 22px rgba(11,99,246,.10);
}
[data-theme="dark"] .crew-gallery .crew-line article{background:#14203B;border-color:#2D4370;box-shadow:0 8px 22px rgba(0,0,0,.35)}
.crew-gallery .crew-line .crew-print{width:116px;height:116px}
.crew-gallery .crew-line .crew-print:before{
  border:2px solid #FFFFFF;border-radius:50%;
  background:#FFFFFF;box-shadow:0 8px 22px rgba(11,99,246,.20),0 0 0 1px #B7CCF2;
}
.crew-gallery .crew-line article:nth-child(3n+2) .crew-print:before,
.crew-gallery .crew-line article:nth-child(3n) .crew-print:before{background:#FFFFFF;box-shadow:0 8px 22px rgba(11,99,246,.20),0 0 0 1px #B7CCF2}
.crew-gallery .crew-stage .crew-line .crew-print .n1b-avatar{width:116px;height:116px;max-height:116px;filter:drop-shadow(0 6px 8px rgba(11,99,246,.18))}
[data-theme="dark"] .crew-gallery .crew-line .crew-print:before,
[data-theme="dark"] .crew-gallery .crew-line article:nth-child(3n+2) .crew-print:before,
[data-theme="dark"] .crew-gallery .crew-line article:nth-child(3n) .crew-print:before{background:#FFFFFF;box-shadow:0 8px 22px rgba(0,0,0,.45),0 0 0 3px rgba(91,160,255,.45)}
.crew-gallery .crew-stage .crew-line .crew-print .n1b-avatar>*{max-height:116px}
.crew-gallery .crew-line strong{color:#101B33;font-size:17px;line-height:1.45}
[data-theme="dark"] .crew-gallery .crew-line strong{color:#F4F8FF}
.crew-gallery .crew-line .crew-open>span:last-child{color:#34476B}
[data-theme="dark"] .crew-gallery .crew-line .crew-open>span:last-child{color:#C9D8F7}
.crew-gallery .crew-options{background:#FFFFFF;border-color:#B7CCF2;border-radius:12px}
[data-theme="dark"] .crew-gallery .crew-options{background:#0F1930;border-color:#2D4370}
.crew-gallery .crew-line .crew-options > button.crew-cell-btn{color:#101B33;font-size:15px;line-height:22px}
.crew-gallery .crew-line .crew-options > button.crew-cell-btn:nth-child(odd){border-right-color:#DCE8FB}
.crew-gallery .crew-line .crew-options > button.crew-cell-btn:nth-child(-n+2){border-bottom-color:#DCE8FB}
.crew-gallery .crew-line .crew-options > button.crew-cell-btn:enabled:hover{background:#E6F0FF;color:#0956D6}
[data-theme="dark"] .crew-gallery .crew-line .crew-options > button.crew-cell-btn{color:#F4F8FF}
[data-theme="dark"] .crew-gallery .crew-line .crew-options > button.crew-cell-btn:nth-child(odd){border-right-color:#2D4370}
[data-theme="dark"] .crew-gallery .crew-line .crew-options > button.crew-cell-btn:nth-child(-n+2){border-bottom-color:#2D4370}
[data-theme="dark"] .crew-gallery .crew-line .crew-options > button.crew-cell-btn:enabled:hover{background:#1C2D52;color:#5BA0FF}
.crew-gallery .crew-bar .sf-btn-primary,.crew-room .sf-btn-primary{background:#0B63F6;color:#FFFFFF;box-shadow:none;font-weight:600}
.crew-gallery .crew-bar .sf-btn-primary:hover:not(:disabled),.crew-room .sf-btn-primary:hover:not(:disabled){background:#004FDB;color:#FFFFFF}
.crew-room .crew-pass{background:#F3F7FF;border-right-color:#B7CCF2}
[data-theme="dark"] .crew-room .crew-pass{background:#0F1930;border-right-color:#2D4370}
.crew-room nav{background:#FFFFFF;border-bottom-color:#B7CCF2}
[data-theme="dark"] .crew-room nav{background:#14203B;border-bottom-color:#2D4370}
.crew-room nav button[aria-pressed=true]{color:#0956D6;box-shadow:inset 0 -3px #0B63F6}
[data-theme="dark"] .crew-room nav button[aria-pressed=true]{color:#5BA0FF;box-shadow:inset 0 -3px #5BA0FF}
.crew-chambers,.crew-room .crew-chambers{background:#F3F7FF}
[data-theme="dark"] .crew-chambers,[data-theme="dark"] .crew-room .crew-chambers{background:#0B1326}
.crew-room .n1b-identity{
  color:#FFFFFF;
  background:linear-gradient(110deg,#0B63F6,#0956D6 62%,#0043B8);
  box-shadow:inset 0 1px rgba(255,255,255,.24),0 10px 24px rgba(11,99,246,.24);
}
.crew-room .n1b-identity .n1b-tagline{color:#EAF1FF}
.crew-room .n1b-identity .n1b-bio{color:#FFFFFF}
.crew-room .n1b-identity .n1b-edit{border-color:rgba(255,255,255,.6);background:rgba(255,255,255,.16)}
.crew-room .n1b-identity button{color:#FFFFFF}
.crew-room .n1b-identity button:enabled:hover{color:#FFFFFF;background:rgba(255,255,255,.24)}

/* M6 — 职能库内嵌唯一完整 FunctionDraftEditor：全宽容器，抵消 .fn-read 通用列表规则与 .n1b-page 按钮 reset 对编辑器内部的误伤。 */
.fn-read .fn-revision-editor{padding:12px 0 0;border-bottom:0;min-width:0;max-width:100%;background:transparent}
.fn-read .fn-revision-editor section>div{padding:0;border-bottom:0}
.fn-read .fn-revision-editor details{padding:0;border-bottom:0}
.fn-read .fn-revision-editor details button+button{margin-inline-start:0}
.fn-read .fn-revision-editor .sf-fde{width:100%;min-width:0}
.fn-read .fn-revision-editor .sf-fde > .sf-fde-meta-row{padding:10px 12px}
.fn-read .fn-revision-editor .sf-fde > .sf-fde-dock{padding:10px 12px}
.fn-read .fn-revision-editor .sf-fde button.sf-fde-tab{display:inline-flex;justify-content:center;align-items:center;gap:7px;padding:8px 15px 9px;min-height:0;border:0;border-bottom:3px solid transparent;border-radius:0;background:transparent;color:var(--sf-ink-2);font:inherit;font-size:16px;line-height:24px;font-weight:500;cursor:pointer;white-space:nowrap}
.fn-read .fn-revision-editor .sf-fde button.sf-fde-tab:hover{color:var(--sf-accent);background:transparent}
.fn-read .fn-revision-editor .sf-fde button.sf-fde-tab[data-active="true"]{color:var(--sf-accent);font-weight:700;border-bottom-color:var(--sf-accent)}
.fn-read .fn-revision-editor .sf-fde button.sf-fde-rail-title{display:inline-block;justify-content:flex-start;align-items:flex-start;gap:0;padding:0;min-height:0;border:0;border-radius:0;background:transparent;color:var(--sf-ink);font:inherit;font-size:15px;line-height:22px;font-weight:700;text-align:left;cursor:pointer}
.fn-read .fn-revision-editor .sf-fde button.sf-fde-rail-title:hover{color:var(--sf-ink);background:transparent}
.fn-read .fn-revision-editor .sf-fde button.sf-fde-rail-title[data-active="true"]{color:var(--sf-accent)}
.fn-read .fn-revision-editor .sf-fde .sf-fde-step-item{display:flex;justify-content:flex-start;align-items:flex-start;gap:7px;width:100%;padding:6px 8px;min-height:0;border:1px solid var(--sf-hairline);border-radius:9px;background:var(--sf-surface);color:var(--sf-ink);font-size:15px;line-height:22px;font-weight:inherit;text-align:left;cursor:pointer}
.fn-read .fn-revision-editor .sf-fde .sf-fde-step-item:hover{border-color:var(--sf-border-strong);background:var(--sf-surface)}
.fn-read .fn-revision-editor .sf-fde .sf-fde-step-item[data-active="true"]{border-color:var(--sf-accent);background:var(--sf-accent-soft);box-shadow:inset 3px 0 0 var(--sf-accent)}
.fn-read .fn-revision-editor .sf-fde .sf-fde-rail-node{display:flex;flex-direction:column;justify-content:flex-start;align-items:flex-start;gap:1px;width:100%;padding:7px 9px;min-height:0;border:1px solid var(--sf-hairline);border-radius:10px;background:var(--sf-surface);color:var(--sf-ink);font-size:15px;line-height:22px;font-weight:inherit;text-align:left;cursor:pointer}
.fn-read .fn-revision-editor .sf-fde .sf-fde-rail-node:hover{border-color:var(--sf-accent);background:var(--sf-surface-hover)}
.fn-read .fn-revision-editor .sf-fde .sf-fde-rail-node[data-active="true"]{border-color:var(--sf-accent);background:var(--sf-accent-soft);box-shadow:inset 3px 0 0 var(--sf-accent)}
.fn-read .fn-revision-editor .sf-fde .sf-select-trigger{appearance:none;display:inline-flex;align-items:center;justify-content:space-between;gap:9px;min-height:36px;padding:5px 9px;border:1px solid var(--sf-border-strong);border-radius:8px;background:var(--sf-surface);color:var(--sf-ink);font:inherit;font-size:15px;line-height:22px;font-weight:500;cursor:pointer}
.fn-read .fn-revision-editor .sf-fde .sf-select-trigger:hover{color:var(--sf-ink);background:var(--sf-surface)}

`;
