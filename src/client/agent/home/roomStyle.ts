export const roomStyle = `
.sf-root .sf-dialog-panel.sf-home-room>.sf-dialog-body{padding:0;overflow:auto;container-type:inline-size}
.sf-home-room .sf-home-scope{color:var(--sf-ink,#17262f);background:var(--sf-surface,#ffffff)}
.sf-home-room .sf-home-view{position:relative;display:grid;grid-template-columns:37% minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);margin:0;gap:0;width:100%;max-width:none;height:min(78dvh,790px);min-height:365px;padding:0;overflow:hidden;background:none}
.sf-home-room .sf-home-toolbar{grid-column:1/-1;display:flex;justify-content:space-between;gap:4px;padding:8px 16px;flex-wrap:wrap;border-bottom:1px solid var(--sf-border,#dbe4e8)}
.sf-home-room .sf-home-toolbar nav,.sf-home-room .sf-home-toolbar-actions{display:flex;flex-wrap:wrap;gap:4px}
.sf-root .sf-dialog-panel.sf-home-room .sf-home-scope .sf-home-toolbar button {padding:8px 12px;background:none;border:none;border-bottom:2px solid transparent;color:var(--sf-ink-2,var(--dsw-alias-label-secondary,#3d4f5b));border-radius:0;font-size:15px}
.sf-root .sf-dialog-panel.sf-home-room .sf-home-scope .sf-home-toolbar button:is(:hover,[aria-pressed=true]){color:var(--sf-accent,#0f6f74);border-color:var(--sf-accent,#0f6f74)}
.sf-home-room .sf-home-hero{grid-column:1;grid-row:2;display:flex;isolation:isolate;padding:0;align-items:center;justify-content:center;width:100%;height:100%;min-height:0!important;aspect-ratio:auto!important;border:0;border-radius:0}
.sf-home-room .sf-home-hero [data-testid=home-hero-portrait-overlay]{display:grid;place-items:center;left:0!important;inset:0!important;bottom:12%!important}
.sf-home-room .sf-home-hero [data-testid=home-hero-portrait-overlay]> *{max-height:100%;max-width:100%;object-fit:contain;min-height:0}
.sf-home-room .sf-home-hero [data-testid=home-hero-shade]{background:linear-gradient(180deg,#00193018,transparent 60%,#101e36ad)!important}
.sf-home-room .sf-home-hero-copy{position:absolute!important;inset:auto 0 0;max-width:none!important;padding:48px 24px 24px;background:linear-gradient(transparent,#0c1a30e6);color:white}
.sf-home-room .sf-home-hero-copy h1{font:600 24px/1.4 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif));margin:0;color:white}
.sf-home-room .sf-concourse{min-width:0;min-height:0;overflow:auto;scrollbar-gutter:stable;padding:clamp(12px,2.5cqw,32px);grid-column:2;grid-row:2}
.sf-home-room .sf-room-views{height:100%}
.sf-home-room .sf-concourse [hidden]{display:none!important}
.sf-home-room .sf-concourse .sf-card{border:0;background:none;border-radius:0;box-shadow:none;padding:0;margin:0 0 16px}
.sf-home-room .sf-concourse .sf-section-head h2{font:600 18px/1.4 var(--sf-font-sans,var(--dsh-font-family-text,system-ui,sans-serif));color:var(--sf-ink,#17262f)}
.sf-home-room .sf-concourse .sf-pinned-row,.sf-home-room .sf-concourse .sf-self-summary-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
.sf-home-room .sf-concourse [data-testid=home-chat]:not([hidden]){height:100%;display:flex;flex-direction:column;gap:12px;margin:0}
.sf-home-room .sf-concourse .sf-chat-messages{flex:1;min-height:98px;max-height:none;background:transparent;padding:12px 0;overflow:auto;border:0;border-top:1px solid var(--sf-border,#dbe4e8);border-radius:0}
.sf-home-room .sf-concourse .sf-chat-composer{margin:0}
.sf-home-room .sf-concourse .sf-chat-composer textarea{resize:vertical;min-height:82px;max-height:27vh}
.sf-home-room .sf-chat-composer-foot{flex-wrap:wrap}
.sf-home-room .sf-feedback-banner{position:absolute;z-index:10;inset:64px 16px auto auto;max-width:90%;box-shadow:0 6px 15px #08105033;background:var(--sf-surface,#ffffff)}
@container(max-width:710px){
 .sf-home-room .sf-home-view{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 118px minmax(0,1fr)}
 .sf-home-room .sf-concourse{grid-area:3/1}
 .sf-home-room .sf-home-hero [data-testid=home-hero-portrait-overlay]{inset:0 auto auto -15px!important;width:145px}
 .sf-home-room .sf-home-hero-copy{inset:0 0 0 120px;padding:16px;display:grid;align-items:center;background:linear-gradient(90deg,transparent,#081932b3)}
 .sf-home-room .sf-chat-composer-foot .sf-muted{display:none}
}
`;
