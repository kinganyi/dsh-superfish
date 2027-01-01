/**
 * Settings layout stylesheet (`src/client/pages/settings/styles.ts`).
 *
 * 唯一设置布局样式：全部颜色/字号/行高只消费统一 `--sf-*` token（颜色来自 theme-colors，
 * 字号来自 typography-tokens）。不再写死青绿、纸纹、`!important` 或通配字号补丁；
 * 子页控件统一走 `components/ui` 原语。
 */
export const settingsStyles = `
.sf-page.sf-registry { padding:0; gap:0; height:100%; min-height:0; max-width:none; background:var(--sf-surface); }
.sf-registry-tools { display:flex; align-items:center; gap:12px; flex-wrap:wrap; padding:8px var(--sf-pad, 20px); border-bottom:1px solid var(--sf-border); background:var(--sf-surface); }
.sf-registry-tools .sf-tools-spacer { flex:1; }
.sf-registry .sf-sys { flex:1; min-height:0; align-items:stretch; gap:0; display:grid; grid-template-columns:clamp(217px, 23cqw, 310px) minmax(0, 1fr); }
.sf-registry .sf-config-index { background:var(--sf-bg); border-right:1px solid var(--sf-border); position:static; min-height:0; display:grid; grid-template-rows:auto minmax(0, 1fr); gap:12px; padding-top:16px; }
.sf-config-search { display:flex; align-items:center; gap:8px; margin-inline:16px; padding:0 10px; border:1px solid var(--sf-border-strong, var(--sf-border)); border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface); min-width:0; }
.sf-config-search:focus-within { border-color:var(--sf-focus-ring, var(--sf-accent)); box-shadow:0 0 0 3px var(--sf-focus-halo, var(--sf-accent-soft)); }
.sf-config-search > svg { color:var(--sf-ink-2); flex:none; }
.sf-config-search input { border:0; background:none; outline:0; flex:1; min-width:0; padding:8px 0; color:var(--sf-ink); font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); box-shadow:none; }
.sf-config-results { display:flex; flex-direction:column; gap:8px; min-width:0; margin:0 16px; }
.sf-config-group { display:flex; flex-direction:column; min-width:0; }
.sf-registry .sf-config-index nav { display:flex; flex-direction:column; gap:0; overflow:auto; padding-bottom:24px; scrollbar-gutter:stable; }
.sf-config-group-title { font-size:var(--sf-font-meta, 15px); line-height:var(--sf-leading-meta, 22px); font-weight:600; color:var(--sf-ink-2); padding:4px 16px 8px; }
.sf-registry .sf-config-group + .sf-config-group { border-top:1px solid var(--sf-border); margin-top:8px; padding-top:8px; }
.sf-setting-hits { display:flex; flex-direction:column; gap:4px; }
.sf-setting-hit { display:flex; flex-direction:column; align-items:flex-start; gap:2px; width:100%; text-align:left; padding:8px 12px; border:1px solid var(--sf-border); border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface); color:var(--sf-ink); cursor:pointer; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); }
.sf-setting-hit strong { font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); font-weight:600; }
.sf-setting-hit span { font-size:var(--sf-font-meta, 15px); line-height:var(--sf-leading-meta, 22px); color:var(--sf-ink-2); }
.sf-setting-hit:hover { background:var(--sf-surface-hover); }
.sf-setting-guide { display:flex; flex-direction:column; align-items:flex-start; gap:8px; padding:12px; border:1px solid var(--sf-border); border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface); font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); color:var(--sf-ink); }
.sf-setting-more { margin:0; font-size:var(--sf-font-meta, 15px); line-height:var(--sf-leading-meta, 22px); color:var(--sf-ink-2); }
.sf-setting-modules { display:flex; flex-direction:column; gap:4px; }
.sf-setting-modules .sf-config-group-title { padding:4px 0; }
.sf-setting-module { display:flex; align-items:center; gap:8px; width:100%; text-align:left; padding:8px 12px; border:1px solid var(--sf-border); border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface); color:var(--sf-ink); cursor:pointer; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); }
.sf-setting-module:hover { background:var(--sf-surface-hover); }
.sf-module { display:flex; align-items:center; gap:10px; width:100%; min-height:40px; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); padding:8px 16px; text-align:left; background:none; border:0; border-radius:0; color:var(--sf-ink-2); cursor:pointer; }
.sf-module > svg { flex:none; }
.sf-module:hover { background:var(--sf-surface-hover); color:var(--sf-ink); }
.sf-module[aria-current] { background:var(--sf-accent-soft); box-shadow:inset 3px 0 var(--sf-accent); color:var(--sf-accent); }
.sf-module[aria-current] > span { font-weight:600; }
.sf-registry .sf-sys-panel { min-width:0; min-height:0; padding:24px clamp(16px, 3cqw, 48px) 48px; overflow:auto; scrollbar-gutter:stable; }
.sf-registry .sf-sys-panel > header { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; padding-bottom:16px; margin:0 0 16px; border-bottom:1px solid var(--sf-border); }
.sf-registry .sf-sys-panel h2 { margin:0; font-size:var(--sf-font-title, 18px); line-height:var(--sf-leading-title, 24px); font-weight:600; font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); color:var(--sf-ink); }
.sf-registry .sf-sys-panel h2 small { font-size:var(--sf-font-meta, 15px); line-height:var(--sf-leading-meta, 22px); font-weight:400; color:var(--sf-ink-2); padding-inline-start:8px; }
.sf-registry .sf-sys-panel > header p { margin:4px 0 0; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); color:var(--sf-ink-2); }
.sf-config-content { margin-top:0; display:flex; flex-direction:column; gap:12px; min-width:0; }
.sf-config-content > div { animation:sf-fade .16s ease-out; }
.sf-config-content > div[hidden] { display:none; }
.sf-config-content .sf-card { padding:16px; gap:12px; }
.sf-config-extra { padding-top:12px; border-top:1px solid var(--sf-border); }
.sf-config-extra summary { font-weight:600; color:var(--sf-accent); font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); }
.sf-config-extra[open] summary { margin-bottom:12px; }
.sf-registry [data-setting-flash="1"] { outline:2px solid var(--sf-accent); outline-offset:4px; border-radius:var(--sf-r-ctrl, 8px); background-color:var(--sf-accent-soft); transition:background-color 150ms ease, outline-color 150ms ease; }
@media (prefers-reduced-motion: reduce) { .sf-registry [data-setting-flash="1"] { transition:none; } .sf-config-content > div { animation:none; } }
.sf-self-host { display:flex; flex-direction:column; min-width:0; }
.sf-self-config { display:grid; gap:16px; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); }
.sf-self-config h3 { margin:0; padding-top:12px; font-size:var(--sf-font-title, 18px); line-height:var(--sf-leading-title, 24px); font-weight:600; font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); }
.sf-self-config > div { display:flex; gap:8px; flex-wrap:wrap; }
/* 底部横带：等比缩放（高度 507% 时宽度按原图 3:2 自动展开并覆盖内容区），不再用 max(100%,960px) 拉伸变形。 */
.sf-self-config .sf-self-station { height:clamp(130px, 17cqw, 250px); background-size:auto 507%; background-repeat:no-repeat; background-position:80% 100%; border-radius:var(--sf-r-panel, 12px); overflow:hidden; }
.sf-self-config [role=alert] { color:var(--sf-danger); }
.sf-self-config [role=status] { color:var(--sf-ok); }
/* 交互偏好行 */
.sf-pref-list { display:flex; flex-direction:column; border:1px solid var(--sf-border); border-radius:var(--sf-r-panel, 12px); background:var(--sf-surface); padding:2px 16px; }
.sf-pref-row { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:14px 0; border-bottom:1px solid var(--sf-border); }
.sf-pref-row:last-child { border-bottom:0; }
.sf-pref-copy { flex:1 1 300px; min-width:0; }
.sf-pref-title { display:block; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); font-weight:600; color:var(--sf-ink); }
.sf-pref-desc { margin:2px 0 0; font-size:var(--sf-font-meta, 15px); line-height:var(--sf-leading-meta, 22px); color:var(--sf-ink-2); }
.sf-pref-control { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; }
.sf-pref-row > .sf-ui-switch { flex:1 1 100%; }
@container sf (max-width: 760px) {
  .sf-registry .sf-sys { grid-template-columns:minmax(0, 1fr); grid-template-rows:auto minmax(0, 1fr); }
  .sf-registry .sf-config-index { gap:8px; padding-top:8px; border-right:0; border-bottom:1px solid var(--sf-border); }
  .sf-registry .sf-config-index nav { flex-direction:row; flex-wrap:nowrap; overflow-x:auto; scrollbar-gutter:auto; padding:0 8px 8px; gap:8px; }
  .sf-config-group { flex-direction:row; flex:none; }
  .sf-config-group + .sf-config-group { margin-top:0; padding-top:0; border-top:0; }
  .sf-config-group-title { display:none; }
  .sf-module { margin:0; white-space:nowrap; padding:8px 12px; flex:none; border-radius:var(--sf-r-ctrl, 8px); }
  .sf-module[aria-current] { box-shadow:inset 0 -3px currentColor; }
  .sf-registry-tools { padding:8px; gap:8px; }
  .sf-registry .sf-sys-panel { padding:12px; }
  .sf-pref-row { align-items:flex-start; }
}
`;
