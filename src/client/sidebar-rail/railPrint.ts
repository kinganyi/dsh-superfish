// Sidebar slots can mount in a document which never instantiates the main shell.
// Dynamic colours arrive as inline vars on `.sfr-desk` (tokensToCssVars); this sheet only owns layout.
export const railPrint = `
.sfr-desk[data-theme]{
 color-scheme:light;isolation:isolate;gap:0;padding:0;overflow:hidden;height:100%;background:var(--folio-fibre),var(--sf-surface)}
.sfr-desk[data-theme=dark]{color-scheme:dark}
.sfr-desk .sfr-root{color-scheme:inherit}
.sfr-desk.sfr-root,.sfr-desk .sfr-root{
 --sfr-brand:var(--sf-accent);--sfr-field:var(--sf-border-strong);--sfr-line:var(--sf-border);--sfr-ink:var(--sf-ink);
 --sfr-muted:var(--sf-ink-2);--sfr-layer:var(--sf-surface);--sfr-bg:var(--sf-bg);--sfr-overlay:var(--sf-surface);--sfr-sidebar:var(--sf-sidebar);
 --sfr-warn:var(--sf-warn);--sfr-error:var(--sf-danger);--sfr-success:var(--sf-ok);color:var(--sfr-ink);accent-color:var(--sfr-brand)}
.sfr-desk .sfr-root{flex:1;min-height:0;height:auto;overflow:auto;overscroll-behavior:contain;padding:12px 12px 20px;gap:8px;background:none;scrollbar-width:thin}
.sfr-desk :is(button,summary,a):focus-visible{outline:2px solid var(--sfr-brand);outline-offset:2px}
.sfr-desk :is(button,summary,a):focus:not(:focus-visible){outline:none;box-shadow:none}
.sfr-desk :is(input:not([type=checkbox]):not([type=radio]),textarea,select):is(:focus,:focus-visible){outline:none;border-color:var(--sfr-brand);box-shadow:0 0 0 2px var(--sf-focus-halo)}
.sfr-desk :is(button,input,select,textarea){border-radius:8px;line-height:1.5;min-width:0}
.sfr-desk .sfr-topbar{height:48px;min-height:48px;gap:8px;isolation:isolate;position:relative;padding:4px 12px;
 background:var(--folio-fibre),var(--sf-surface);overflow:hidden}
.sfr-desk .sfr-scope-button{display:flex;align-items:center;padding:2px 4px;border:0;background:transparent;box-shadow:none}
.sfr-desk .sfr-place{display:flex;gap:8px;align-items:center;min-width:0}
.sfr-place b{font:600 18px/1.6 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif))}
.sfr-desk .sfr-place b{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.sfr-desk .sfr-place svg{flex:none}
.sfr-desk .sfr-tabs{flex:none;display:grid;grid-template-columns:1fr 1.2fr 1fr 1fr;border-block:1px solid var(--sfr-line);background:var(--folio-fibre),var(--sfr-bg)}
.sfr-desk button.sfr-tab{padding:6px 2px;min-height:32px;font-size:15px;line-height:20px;white-space:nowrap;position:relative;border:0;color:var(--sfr-muted);font-weight:600;gap:4px}
.sfr-desk button.sfr-tab[aria-pressed=true]{background:var(--sfr-layer);color:var(--sfr-brand);box-shadow:inset 0 -3px var(--brass)}
.sfr-desk .sfr-tab .sfr-badge{position:static;display:inline-block;margin-left:3px;min-width:20px;padding:0 4px;border-radius:10px;background:var(--sfr-error);color:var(--sfr-layer);font-size:15px;line-height:20px;vertical-align:middle}
.sfr-desk .sfr-tab .folio-die, .sfr-desk .sfr-tab svg{display:none}
.sfr-desk :is(.sfr-session-picker,.sfr-switch-confirm,.sfr-toast){inset:84px 8px auto;padding:12px;max-height:calc(100% - 104px);background:var(--folio-fibre),var(--sfr-layer);border-top:2px solid var(--brass)}
.sfr-desk .sfr-session-picker{gap:0}
.sfr-desk .sfr-session-option{display:grid;grid-template-columns:1fr auto;text-align:left;padding:12px;border-bottom:1px solid var(--sfr-line)}
.sfr-desk .sfr-session-option span{color:var(--sfr-muted)}.sfr-desk .sfr-session-option span:first-child{grid-column:1/-1}
.sfr-desk .sfr-session-picker input{z-index:1;background:var(--sfr-layer);min-height:40px}
.sfr-desk .sfr-session-gate{overflow:auto;padding:16px;gap:14px}
.sfr-desk .sfr-session-gate h2{font:600 22px/1.4 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));text-align:center}
.sfr-desk .sfr-session-gate :is(select,.sfr-row button){width:100%;padding:9px}
.sfr-desk .sfr-session-gate p:not(.sfr-error):not(.sfr-gate-alert){color:var(--sfr-muted)}
.sfr-desk .sfr-index-search{flex-wrap:nowrap}
.sfr-desk .sfr-find input{border:none;border-bottom:1px solid var(--sfr-field);border-radius:0;background:transparent;padding-left:2px}
.sfr-desk :is(button.sfr-plus,.sfr-note-quick button,.sfr-session-gate .sfr-gate-open-btn){background:var(--sf-btn-primary-bg, var(--sf-accent));color:var(--sf-btn-primary-fg);border:0;padding:8px 12px;display:flex;gap:4px;justify-content:center;align-items:center;font-weight:600;min-height:36px;border-radius:8px;font-size:15px;line-height:22px}
.sfr-desk :is(button.sfr-plus,.sfr-note-quick button,.sfr-session-gate .sfr-gate-open-btn):enabled:hover{background:var(--sf-btn-primary-hover-bg, var(--sf-accent-2));color:var(--sf-btn-primary-fg)}
.sfr-desk .sfr-note-quick button{--brass:currentColor}
.sfr-desk .sfr-sieve summary{font-weight:400}.sfr-desk .sfr-filter-options{inset:96px 8px auto;background:var(--folio-fibre),var(--sfr-layer);max-height:min(380px,calc(100% - 102px))}
.sfr-desk .sfr-material{padding:0 0 4px}
.sfr-desk .sfr-material-head,.sfr-desk .sfr-outcome-row{display:grid;width:100%;text-align:left;grid-template-columns:28px minmax(0,1fr) auto;gap:4px 8px;align-items:center;padding:8px 4px;border-width:0}
.sfr-desk .sfr-material-head svg,.sfr-desk .sfr-outcome-row svg{grid-row:1/3;color:var(--sfr-brand)}
.sfr-desk .sfr-kind{color:var(--sfr-muted)}.sfr-desk .sfr-material-head strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sfr-desk .sfr-material-head .sfr-ellipsis{grid-column:2/-1}
.sfr-desk .sfr-material-head[aria-expanded=true] :is(strong,.sfr-ellipsis){white-space:normal;overflow-wrap:anywhere}
.sfr-desk .sfr-material-facts{padding-left:12px;color:var(--sfr-brand)}
.sfr-desk .sfr-material .sfr-card{border:0;border-left:2px solid var(--brass);background:transparent;border-radius:0}
.sfr-desk .sfr-leaves{gap:8px;justify-content:space-between;border-bottom:1px solid var(--sfr-line);margin-bottom:8px}
.sfr-desk .sfr-leaves button{border:none;padding:8px 4px;background:none}
.sfr-desk .sfr-leaves button[aria-pressed=true]{box-shadow:inset 0 -2px var(--brass);font-weight:700;color:var(--sfr-brand)}
.sfr-desk .sfr-blank{display:grid;justify-items:center;place-items:center;gap:12px;margin-block:auto;color:var(--sfr-muted);text-align:center}
.sfr-desk .sfr-note-quick{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;border-block:1px solid var(--sfr-line);padding:12px 8px;margin-bottom:8px;background:var(--folio-fibre),var(--sf-surface-well)}
.sfr-desk .sfr-note-quick textarea{flex:1 1 100%;width:100%;background:var(--sfr-layer);resize:vertical;line-height:24px;min-height:72px;max-height:min(42vh,320px);overflow:auto;field-sizing:content;border:1px solid var(--sfr-field);border-radius:8px;padding:8px 12px}
.sfr-desk .sfr-note{border-left:3px solid var(--sfr-line);padding:8px;gap:8px;background:var(--sf-surface-subtle)}
.sfr-desk .sfr-note-summary{border:0;width:100%;overflow-wrap:anywhere}
.sfr-desk .sfr-note-body{line-height:1.6;min-height:72px;max-height:min(46vh,420px)}
.sfr-desk .sfr-outcome{border-block:1px solid var(--sfr-line);background:var(--folio-fibre),var(--sfr-bg);padding:8px 12px;margin-bottom:12px;box-shadow:0 3px var(--sfr-layer),0 4px var(--sfr-line)}
.sfr-desk .sfr-outcome-row strong{font:600 18px/1.6 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif))}
.sfr-desk .sfr-outcome-row .sfr-muted{grid-row:2;grid-column:3}
.sfr-desk .sfr-edition{grid-row:2;grid-column:2;color:var(--sfr-muted)}
.sfr-desk .sfr-outcome-version{padding:8px 2px;background:none}
@container sfr (max-width:345px){.sfr-desk .sfr-tab svg{display:none}.sfr-desk .sfr-root{padding-inline:8px}.sfr-desk .sfr-kind{display:none}.sfr-desk .sfr-material-head strong{grid-column:2/-1}}
@media(prefers-reduced-motion:no-preference){.sfr-desk :is(.sfr-session-picker,.sfr-outcome-version,.sfr-material .sfr-card){animation:sfr-unfold .18s ease-out}@keyframes sfr-unfold{from{opacity:0;transform:translateY(-5px)}}}

.sfr-desk .sfr-note-quick {background:var(--folio-fibre),var(--sf-surface-subtle)}
.sfr-desk .sfr-note-meta{flex-basis:100%;width:100%;min-width:0;margin:4px 0}
.sfr-desk .sfr-note-meta summary{color:var(--sfr-brand);cursor:pointer}
.sfr-desk .sfr-note-meta input:not([type=checkbox]){width:100%;margin:6px 0}
.sfr-desk .sfr-note-meta label,.sfr-keywords{display:flex;align-items:center;gap:8px;overflow-wrap:anywhere}
.sfr-desk .sfr-keywords{flex-wrap:wrap;color:var(--sfr-brand)}
.sfr-desk .sfr-tag-group{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.sfr-desk .sfr-tag-group h4{margin:12px 0 4px;font:600 16px/1.5 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));overflow-wrap:anywhere}
.sfr-desk .sfr-tags{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;margin-block:6px 10px}
.sfr-desk .sfr-tags input{grid-column:1/-1;width:100%}
.sfr-desk .sfr-tags select{min-width:0;max-width:100%}

/* 便签筛选面板、权限说明与空态按钮（365px 窄栏内全部 15px，可换行不溢出） */
.sfr-desk .sfr-note-quick-tools{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;flex:1 1 100%;min-width:0}
.sfr-desk .sfr-note-quick-tools .sfr-note-meta{flex:1 1 auto;min-width:0;margin:0}
.sfr-desk .sfr-note-check{display:grid;gap:4px;min-width:0}
.sfr-desk .sfr-note-check label{align-items:flex-start;overflow-wrap:anywhere}
.sfr-desk .sfr-note-check input[type=checkbox]{flex:none;margin-top:3px}
.sfr-desk .sfr-note-check p{margin:0;overflow-wrap:anywhere}
.sfr-desk .sfr-note-editor-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--sfr-line);min-width:0}
.sfr-desk .sfr-note-editor-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.sfr-desk .sfr-note-editor-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.sfr-desk .sfr-note-collapse{min-height:32px;padding:4px 10px;border:1px solid var(--sfr-line);border-radius:8px;background:var(--sfr-layer);color:var(--sfr-ink)}
.sfr-desk .sfr-note-field{display:grid;gap:4px;min-width:0;font-size:15px}
.sfr-desk .sfr-note-field>span{color:var(--sfr-muted);font-size:15px}
.sfr-desk .sfr-note-settings{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px;align-items:center;min-width:0}
.sfr-desk .sfr-note-check-inline{display:flex;align-items:center;gap:8px;min-width:0;font-size:15px;line-height:1.5;overflow-wrap:anywhere}
.sfr-desk .sfr-note-check-inline input[type=checkbox]{flex:none;width:auto;margin:0;padding:0}
.sfr-desk .sfr-note-color{grid-column:1/-1}
.sfr-desk .sfr-note-color select{flex:1 1 auto;min-width:0}
.sfr-desk .sfr-note-hint{margin:0;font-size:15px}
.sfr-desk .sfr-note-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:4px;min-width:0}
.sfr-desk .sfr-note-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-left:auto}
.sfr-desk .sfr-note-delete{border-color:transparent;background:transparent;color:var(--sfr-error);padding:4px 6px;min-height:32px}
.sfr-desk .sf-btn-primary{border-color:transparent;background:var(--sf-btn-primary-bg, var(--sf-accent));color:var(--sf-btn-primary-fg);font-weight:600}
.sfr-desk .sf-btn-primary:hover:enabled{background:var(--sf-btn-primary-hover-bg, var(--sf-accent-2));color:var(--sf-btn-primary-fg)}
.sfr-desk .sfr-outcome-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:nowrap;min-width:0;border-bottom:1px solid var(--sfr-line);margin-bottom:8px}
.sfr-desk .sfr-outcome-filters.sfr-leaves{flex:1 1 auto;justify-content:flex-start;gap:4px;flex-wrap:nowrap;margin:0;border:0;min-width:0}
.sfr-desk .sfr-outcome-filters.sfr-leaves button{padding:8px 6px}
.sfr-desk .sfr-outcome-refresh{flex:none;width:32px;height:32px;min-width:32px;min-height:32px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--sfr-line);border-radius:8px;background:var(--sfr-layer);color:var(--sfr-ink)}
.sfr-desk .sfr-materials-guide{flex:none;border:1px solid var(--sfr-line);border-radius:8px;background:var(--sfr-layer);color:var(--sfr-ink);min-height:32px;padding:4px 10px}
.sfr-desk .sfr-note-search{flex-wrap:nowrap;gap:8px;align-items:center;margin-block:4px 8px;min-width:0}
.sfr-desk .sfr-note-search input{flex:1 1 auto;min-width:0}
.sfr-desk .sfr-note-filter{position:relative;flex:none}
.sfr-desk .sfr-note-filter summary{list-style:none;cursor:pointer;padding:6px 12px;border:1px solid var(--sfr-field);border-radius:8px;font-weight:600;color:var(--sfr-ink);min-height:36px;display:inline-flex;align-items:center;gap:4px;background:var(--sfr-layer);white-space:nowrap;font-size:15px}
.sfr-desk .sfr-note-filter summary::-webkit-details-marker{display:none}
.sfr-desk .sfr-note-filter[open] summary{border-color:var(--sfr-brand)}
.sfr-desk .sfr-note-filter-panel{position:absolute;top:calc(100% + 8px);right:0;left:auto;width:min(320px, calc(100vw - 40px));z-index:4;display:grid;gap:12px;padding:12px;border:1px solid var(--sfr-line);border-radius:8px;background:var(--folio-fibre),var(--sfr-layer);box-shadow:0 8px 20px rgba(0,0,0,.12);max-height:min(360px,50vh);overflow:auto;font-size:15px}
.sfr-desk .sfr-note-filter-panel .sfr-note-filter-tag{display:grid;gap:4px;min-width:0}
.sfr-desk .sfr-note-filter-panel label{align-items:flex-start}
.sfr-desk .sfr-note-filter-panel input[type=checkbox]{flex:none;margin-top:3px}
.sfr-desk .sfr-empty{display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center}
.sfr-desk .sfr-empty p{margin:0}

.sfr-desk .sfr-toast{inset:auto 10px 10px;pointer-events:none;max-width:calc(100% - 20px);overflow-wrap:anywhere}
.sfr-desk .sfr-toast button{pointer-events:auto}

/* ── R-51 四页签纯文字入口 + 会话模式可滚动容器 + 核验说明折叠 + 外层面板瘦身 ── */
.sfr-desk > .sfr-mode-body{flex:1 1 auto;min-height:0;height:auto;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:0 10px 16px;background:none;scrollbar-width:thin;color-scheme:inherit;display:flex;flex-direction:column}
.sfr-desk .sfr-mode-guide-bar{flex:none;display:flex;justify-content:flex-end;align-items:center;padding:4px 0 2px;gap:8px}
.sfr-desk .sfr-mode-guide-toggle{min-height:28px;padding:2px 8px;border:0;border-radius:6px;background:transparent;color:var(--sfr-muted);font-size:15px;line-height:20px;cursor:pointer}
.sfr-desk .sfr-mode-guide-toggle:hover{color:var(--sfr-brand);background:var(--sfr-soft)}
.sfr-desk .sfr-mode-body[data-guide-open="false"] .sfal-head p.sfal-hint:nth-of-type(2){display:none}
.sfr-desk .sfr-mode-body .sfal-panel{gap:8px;padding:0 2px 4px}
.sfr-desk .sfr-mode-body .sfal-head{padding-bottom:6px;gap:4px;border-bottom-color:var(--sfr-line)}
.sfr-desk .sfr-mode-body .sfal-head h3{display:none}
.sfr-desk .sfr-mode-body .sfal-card{padding:10px;gap:8px}
.sfr-desk .sfr-mode-body .sfal-panel button{min-height:32px;padding:5px 10px}
.sfr-desk .sfr-mode-body .sfal-panel select{min-height:32px;padding:5px 10px}
.sfr-desk .sfr-mode-body .sfal-panel input[type="text"]{min-height:32px;padding:5px 10px}

/* ── R-51 项目资料一行轻工具条：搜索行 ＋ 新增更薄，筛选占左，右侧小眼睛/管理/⋯ 统一无边框 ── */
.sfr-desk .sfr-materials-workbench button.sfr-plus{min-height:30px;height:30px;padding:3px 10px;font-size:15px;line-height:20px;border-radius:6px;flex:none}
.sfr-desk .sfr-materials-toolbar{gap:4px;position:relative}
.sfr-desk .sfr-materials-toolbar .sfr-sieve{flex:1 1 auto;min-width:0}
.sfr-desk .sfr-materials-toolbar > *{flex-shrink:0}
.sfr-desk .sfr-materials-toolbar .sfr-sieve{flex-shrink:1}
.sfr-desk .sfr-materials-workbench button.sfr-eye-toggle{min-width:28px;width:28px;min-height:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;box-shadow:none;display:inline-flex;align-items:center;justify-content:center;color:var(--sfr-muted);flex:none}
.sfr-desk .sfr-materials-workbench button.sfr-eye-toggle:hover{color:var(--sfr-ink);background:var(--sfr-soft)}
.sfr-desk .sfr-materials-workbench button.sfr-eye-toggle[aria-pressed="true"]{border-color:transparent;color:var(--sfr-brand);background:var(--sfr-soft)}
.sfr-desk .sfr-materials-workbench button.sfr-manage{border:0;background:transparent;box-shadow:none;padding:4px 4px;min-height:28px;font-size:15px;line-height:20px;white-space:nowrap;flex:none;color:var(--sfr-muted)}
.sfr-desk .sfr-materials-workbench button.sfr-manage:hover{color:var(--sfr-brand);background:transparent}
.sfr-desk .sfr-materials-toolbar .sfr-more-menu{flex:none}
.sfr-desk .sfr-materials-toolbar .sfr-more-menu > summary{list-style:none;display:inline-flex;align-items:center;justify-content:center;width:28px;min-width:28px;min-height:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--sfr-muted);font-size:15px;line-height:20px;cursor:pointer;user-select:none}
.sfr-desk .sfr-materials-toolbar .sfr-more-menu > summary::-webkit-details-marker{display:none}
.sfr-desk .sfr-materials-toolbar .sfr-more-menu[open] > summary, .sfr-desk .sfr-materials-toolbar .sfr-more-menu > summary:hover{background:var(--sfr-soft);color:var(--sfr-ink)}
.sfr-desk .sfr-materials-more-list{position:absolute;top:calc(100% + 4px);right:0;left:auto;width:max-content;min-width:120px;max-width:min(240px,80vw);z-index:4;padding:4px;border:1px solid var(--sfr-line);border-radius:8px;background:var(--sfr-layer);box-shadow:0 8px 20px rgba(0,0,0,.10);display:flex;flex-direction:column;gap:2px}
.sfr-desk .sfr-materials-more-list button.sfr-materials-guide{width:100%;min-height:32px;padding:5px 10px;border:0;border-radius:6px;background:transparent;box-shadow:none;color:var(--sfr-ink);font-size:15px;line-height:20px;text-align:left;justify-content:flex-start}
.sfr-desk .sfr-materials-more-list button.sfr-materials-guide:hover:enabled{background:var(--sfr-soft)}

/* ── R-52 超时/异常卡：柔和居中纸感卡（全部限定在 .sfr-desk 内，覆盖 styles.ts 的旧默认规则） ── */
.sfr-desk .sfr-session-error{margin:auto 0;padding:12px 10px;border:0;background:transparent;box-shadow:none;display:flex;align-items:center;justify-content:center}
.sfr-desk .sfr-session-error-card{max-width:300px;width:100%;padding:16px 16px 14px;border:1px solid var(--sfr-line);border-radius:16px;background:var(--sfr-layer);box-shadow:0 6px 20px rgba(0,0,0,.06);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center}
.sfr-desk .sfr-session-error-plate{display:flex;align-items:center;justify-content:center;line-height:0;pointer-events:none;user-select:none}
.sfr-desk .sfr-session-error-card .sfr-error{margin:0;padding:0;border:0;border-left:0;background:transparent;color:var(--sfr-ink);font-size:15px;line-height:22px;font-weight:600;text-align:center;overflow-wrap:anywhere;max-width:100%}
.sfr-desk .sfr-session-error-actions{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:nowrap;width:100%;margin-top:2px}
.sfr-desk .sfr-session-error-actions .sf-btn{width:auto;min-height:32px;padding:5px 12px;font-size:15px;line-height:20px;border-radius:8px;white-space:nowrap;flex:none;justify-content:center}
.sfr-desk .sfr-session-error-actions .sf-btn-primary{border-color:transparent;background:var(--sf-btn-primary-bg, var(--sf-accent));color:var(--sf-btn-primary-fg);font-weight:600}

`;
