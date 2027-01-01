/**
 * TS-held stylesheets for One Self home, portrait and companion overlay.
 * Uses WP9 `--sf-*` theme variables (with safe fallbacks) so light/dark themes stay legible.
 */

export const PORTRAIT_CSS = `
@keyframes sf-portrait-float {
  0%, 100% { transform: translateY(0px); }
  50% { transform: translateY(-5px); }
}
.sf-portrait-root {
  position: relative;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border-radius: 16px;
  line-height: 1.5;
}
.sf-portrait-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  animation: sf-portrait-float 4.8s ease-in-out infinite;
}
.sf-portrait-img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 12px;
}
.sf-portrait-placeholder-svg {
  display: block;
  width: 100%;
  height: auto;
  max-height: 100%;
}
.sf-portrait-caption {
  margin-top: 8px;
  font-size: 15px;
  color: var(--sf-ink-3, #566772);
  text-align: center;
}
.sf-portrait-alert-badge {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 24px;
  height: 24px;
  border-radius: 999px;
  background: var(--sf-danger, #b94712);
  color: var(--sf-ink-inv, #ffffff);
  font-size: 15px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 4px 6px rgba(15, 23, 42, 0.18);
  z-index: 2;
}
.sf-portrait-showcase {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 20px;
  border-radius: 12px;
  border: 1px solid var(--sf-border, #d8e1e5);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
}
.sf-portrait-showcase-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 16px 24px;
}
.sf-portrait-btn-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-portrait-btn-group-label {
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink-2, #3d4f5b);
}
.sf-portrait-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
@media (prefers-reduced-motion: reduce) {
  .sf-portrait-stage {
    animation: none !important;
    transform: none !important;
  }
}
`;

export const HOME_CSS = `
.sf-home-view {
  box-sizing: border-box;
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 24px 64px;
  display: flex;
  flex-direction: column;
  gap: 24px;
  color: var(--sf-ink, #17262f);
  background: transparent;
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif);
}
.sf-home-view *, .sf-home-view *::before, .sf-home-view *::after { box-sizing: border-box; }
.sf-home-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.sf-home-brand-tag {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink-2, #3d4f5b);
}
.sf-home-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--sf-ok, #16856b);
  display: inline-block;
}
.sf-home-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sf-card {
  background: var(--sf-surface, #ffffff);
  border: 1px solid var(--sf-border, #dbe4e8);
  border-radius: 12px;
  padding: 24px;
  box-shadow: var(--sf-shadow-sm, 0 1px 3px rgba(16, 24, 40, 0.05));
}
.sf-home-hero {
  display: flex;
  align-items: center;
  gap: 32px;
  padding: 28px 32px;
  border-radius: 16px;
  border: 1px solid var(--sf-border, #dbe4e8);
  background: linear-gradient(135deg, var(--sf-accent-soft, rgba(31, 111, 235, 0.08)) 0%, rgba(255, 255, 255, 0) 60%), var(--sf-surface, #ffffff);
}
.sf-home-hero-copy {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.sf-home-hero h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  line-height: 1.4;
  letter-spacing: -0.01em;
  color: var(--sf-ink, #17262f);
}
.sf-home-hero-sub {
  margin: 0;
  font-size: 15px;
  color: var(--sf-ink-2, #3d4f5b);
  line-height: 1.6;
}
.sf-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
.sf-section-head h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--sf-ink, #17262f);
}
.sf-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  box-sizing: border-box;
  min-height: 36px;
  padding: 6px 14px;
  border-radius: 8px;
  border: none;
  background: var(--sf-surface, transparent);
  color: var(--sf-ink, var(--dsw-alias-label-primary, #17262f));
  box-shadow: inset 0 0 0 1px var(--sf-border, var(--dsw-alias-border-l3, #c3d0d6));
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size: 15px;
  font-weight: 500;
  line-height: 22px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
.sf-btn:hover:not(:disabled) {
  background: var(--sf-surface-hover, var(--dsw-alias-interactive-bg-hover, #eef4f7));
  color: var(--sf-ink, var(--dsw-alias-label-primary, #17262f));
}
.sf-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sf-btn-primary {
  background: var(--sf-btn-primary-bg, var(--dsw-alias-button-primary-fill, #075c63));
  color: var(--sf-btn-primary-fg, var(--dsw-alias-label-primary-foreground, #ffffff));
  box-shadow: none;
  font-weight: 500;
}
.sf-btn-primary:hover:not(:disabled) {
  background: var(--sf-btn-primary-hover-bg, var(--dsw-alias-button-primary-hover, #054a50));
  color: var(--sf-btn-primary-fg, var(--dsw-alias-label-primary-foreground, #ffffff));
  box-shadow: none;
}
.sf-btn-ghost {
  background: transparent;
  box-shadow: none;
  color: var(--sf-ink-2, var(--dsw-alias-label-secondary, #3d4f5b));
}
.sf-btn-ghost:hover:not(:disabled) {
  background: var(--sf-surface-hover, var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.06)));
  color: var(--sf-ink, var(--dsw-alias-label-primary, #17262f));
}
.sf-btn-danger-outline {
  box-shadow: inset 0 0 0 1px var(--sf-danger-border, #e2a19b);
  color: var(--sf-danger, #a63228);
  background: transparent;
}
.sf-btn-sm {
  min-height: 32px;
  padding: 4px 10px;
  font-size: 15px;
  line-height: 22px;
}
.sf-btn:focus-visible, .sf-chip:focus-visible {
  outline: 2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-accent, #0f6f74)));
  outline-offset: 2px;
  box-shadow: none;
}
.sf-feedback-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-radius: 10px;
  border: 1px solid var(--sf-ok-border, #a8d8c8);
  background: var(--sf-ok-soft, #edf9f4);
  color: var(--sf-ok, #145c45);
  font-size: 15px;
}
.sf-self-summary-grid {
  display: grid;
  grid-template-columns: minmax(200px, 280px) 1fr;
  gap: 24px;
  align-items: start;
}
.sf-kv-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 15px;
}
.sf-kv-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.sf-kv-label { color: var(--sf-ink-3, #5c6d78); font-size: 15px; }
.sf-kv-value { color: var(--sf-ink, #17262f); font-weight: 600; }
.sf-bodies-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 12px;
}
.sf-body-tile {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px;
  border-radius: 10px;
  background: var(--sf-surface-subtle, #f6f9fa);
  border: 1px solid var(--sf-hairline, #e8eef1);
}
.sf-body-tile-title { font-size: 15px; font-weight: 600; color: var(--sf-ink, #17262f); }
.sf-body-tile-status { display: flex; align-items: center; gap: 6px; font-size: 15px; color: var(--sf-ink-2, #3d4f5b); }
.sf-muted { color: var(--sf-ink-3, #5c6d78); font-size: 15px; line-height: 1.6; }
.sf-chip-row { display: flex; flex-wrap: wrap; gap: 8px; }
.sf-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--sf-border, #d5e0e5);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink-2, #3d4f5b);
  font-size: 15px;
  cursor: pointer;
}
.sf-chip[aria-pressed="true"] {
  background: var(--sf-accent-soft, #e4f3f3);
  border-color: var(--sf-accent, #0f6f74);
  color: var(--sf-accent, #0b5d61);
  font-weight: 600;
}
.sf-chip-count {
  min-width: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--sf-accent-soft, rgba(15, 111, 116, 0.12));
  font-size: 15px;
  font-weight: 600;
  text-align: center;
}
.sf-inbox-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 16px;
}
.sf-inbox-card {
  overflow: hidden;
  border: 1px solid var(--sf-border, #dbe4e8);
  border-radius: 10px;
  background: var(--sf-surface, #ffffff);
  max-height: 640px;
  opacity: 1;
  transition: max-height 0.22s ease, opacity 0.2s ease, transform 0.2s ease;
}
.sf-inbox-card--collapsing {
  max-height: 0;
  opacity: 0;
  transform: translateY(-6px);
  border-color: transparent;
}
.sf-inbox-row-btn {
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 16px;
  border: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: inherit;
}
.sf-inbox-row-btn:hover { background: var(--sf-surface-hover, #f2f7f9); }
.sf-inbox-title { font-size: 15px; font-weight: 600; color: var(--sf-ink, #17262f); }
.sf-inbox-summary { margin-top: 4px; font-size: 15px; color: var(--sf-ink-2, #3d4f5b); line-height: 1.5; }
.sf-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 500;
  background: var(--sf-surface-well, #eef3f5);
  color: var(--sf-ink-2, #3d4f5b);
  white-space: nowrap;
}
.sf-badge-accent { background: var(--sf-accent-soft, #e4f3f3); color: var(--sf-accent, #0b5d61); }
.sf-grant-card {
  padding: 0 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  border-top: 1px solid var(--sf-hairline, #e8eef1);
}
.sf-grant-detail-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px 0 4px;
  font-size: 15px;
  line-height: 1.6;
}
.sf-grant-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.sf-pinned-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}
.sf-pinned-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 16px;
  border-radius: 10px;
  border: 1px solid var(--sf-border, #dbe4e8);
  background: var(--sf-surface-subtle, #f7fafb);
  text-align: left;
  cursor: pointer;
  color: inherit;
}
.sf-pinned-card:hover { border-color: var(--sf-accent, #0f6f74); }
.sf-pinned-title { font-size: 15px; font-weight: 600; color: var(--sf-ink, #17262f); }
.sf-chat-status-pill {
  font-size: 15px;
  color: var(--sf-ink-2, #3d4f5b);
  background: var(--sf-surface-well, #eef3f5);
  padding: 4px 10px;
  border-radius: 999px;
}
.sf-chat-messages {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 380px;
  overflow-y: auto;
  padding: 4px 0 12px;
}
.sf-chat-msg {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 84%;
  padding: 12px 16px;
  border-radius: 12px;
  font-size: 15px;
  line-height: 1.6;
}
.sf-chat-msg--user {
  align-self: flex-end;
  background: var(--sf-accent-soft, #e4f3f3);
  color: var(--sf-ink, #17262f);
}
.sf-chat-msg--assistant {
  align-self: flex-start;
  background: var(--sf-surface-subtle, #f4f8f9);
  border: 1px solid var(--sf-hairline, #e8eef1);
  color: var(--sf-ink, #17262f);
}
.sf-attach-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.sf-attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 15px;
  background: var(--sf-surface-well, #e9f1f4);
  color: var(--sf-ink, #17262f);
}
.sf-chat-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
}
.sf-textarea, .sf-input {
  width: 100%;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--sf-border-strong, #c3d0d6);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
  font-size: 15px;
  font-family: inherit;
  line-height: 1.5;
}
.sf-textarea { min-height: 88px; resize: vertical; }
.sf-chat-composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.sf-habit-card {
  border: 1px solid var(--sf-accent-border, var(--sf-accent, #c9bdf0));
  background: linear-gradient(135deg, var(--sf-accent-soft, rgba(124, 92, 214, 0.06)), rgba(255, 255, 255, 0)), var(--sf-surface, #ffffff);
  border-radius: 12px;
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sf-quote-block {
  margin: 0;
  padding: 12px 16px;
  border-left: 3px solid var(--sf-accent, #7c5cd6);
  border-radius: 6px;
  background: var(--sf-accent-soft, rgba(124, 92, 214, 0.09));
  color: var(--sf-ink, #17262f);
  font-size: 15px;
  line-height: 1.6;
}
.sf-orb-preview-box {
  position: relative;
  min-height: 560px;
  border-radius: 12px;
  border: 1px dashed var(--sf-border-strong, #b8c8cf);
  background: var(--sf-surface-subtle, #f3f7f8);
  overflow: hidden;
}
.sf-manage-layout {
  display: flex;
  gap: 20px;
  min-height: 480px;
  align-items: stretch;
}
.sf-manage-nav {
  flex: 0 0 200px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-right: 16px;
  border-right: 1px solid var(--sf-hairline, #e6edf0);
}
.sf-manage-nav-btn {
  text-align: left;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2, #3d4f5b);
  font-size: 15px;
  cursor: pointer;
}
.sf-manage-nav-btn[aria-current="true"] {
  background: var(--sf-accent-soft, #e4f3f3);
  color: var(--sf-accent, #0b5d61);
  font-weight: 600;
  border-color: var(--sf-accent-border, #bfe2e2);
}
.sf-manage-panel {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.sf-manage-panel h3 { margin: 0; font-size: 18px; font-weight: 600; }
.sf-entry-box {
  padding: 16px;
  border-radius: 10px;
  border: 1px solid var(--sf-border, #dbe4e8);
  background: var(--sf-surface-subtle, #f6f9fa);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 15px;
  line-height: 1.6;
}
@media (max-width: 760px) {
  .sf-home-hero { flex-direction: column; text-align: center; padding: 24px 16px; }
  .sf-self-summary-grid { grid-template-columns: 1fr; }
  .sf-pinned-row { grid-template-columns: 1fr; }
  .sf-manage-layout { flex-direction: column; }
  .sf-manage-nav { flex: none; flex-direction: row; flex-wrap: wrap; border-right: 0; padding-right: 0; }
}
`;

export const ORB_CSS = `
.sf-orb-layer {
  z-index: 1150;
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif);
}
.sf-orb-layer *, .sf-orb-layer *::before, .sf-orb-layer *::after { box-sizing: border-box; }
.sf-orb-anchor {
  position: absolute;
  right: 24px;
  bottom: 24px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 12px;
  pointer-events: none;
}
.sf-orb-btn {
  position: relative;
  width: 56px;
  height: 56px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.85);
  background: linear-gradient(145deg, #1b73d8 0%, #144fa6 65%, #123c7c 100%);
  color: #ffffff;
  box-shadow: 0 10px 24px rgba(16, 42, 90, 0.28), 0 2px 6px rgba(16, 42, 90, 0.18);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  pointer-events: auto;
}
.sf-orb-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--sf-danger, #d9452b);
  color: var(--sf-ink-inv, #ffffff);
  font-size: 15px;
  font-weight: 700;
  line-height: 20px;
  text-align: center;
  border: 2px solid var(--sf-surface, #ffffff);
}
.sf-orb-bubble {
  width: 360px;
  height: 480px;
  border-radius: 16px;
  border: 1px solid var(--sf-border, #d5e0e5);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
  box-shadow: 0 15px 35px rgba(15, 30, 50, 0.2);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  pointer-events: auto;
}
.sf-orb-bubble-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--sf-hairline, #e8eef1);
  background: var(--sf-surface-subtle, #f7fafb);
}
.sf-orb-bubble-title { font-size: 15px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
.sf-orb-bubble-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sf-orb-msg {
  max-width: 88%;
  padding: 8px 12px;
  border-radius: 12px;
  font-size: 15px;
  line-height: 1.55;
}
.sf-orb-msg--user { align-self: flex-end; background: var(--sf-accent-soft, #e4f0ff); color: var(--sf-ink, #122c4f); }
.sf-orb-msg--assistant { align-self: flex-start; background: var(--sf-surface-subtle, #f3f7f9); color: var(--sf-ink, #17262f); border: 1px solid var(--sf-hairline, #e8eef1); }
.sf-orb-source-link {
  display: inline-flex;
  margin-top: 6px;
  font-size: 15px;
  color: var(--sf-accent, #1b62c9);
  text-decoration: underline;
  cursor: pointer;
}
.sf-orb-bubble-foot {
  padding: 10px 12px;
  border-top: 1px solid var(--sf-hairline, #e8eef1);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-orb-input-row { display: flex; gap: 8px; align-items: center; }
.sf-orb-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 34px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--sf-border-strong, #c3d0d6);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
  font-size: 15px;
}
.sf-portable-history-dialog { width: min(640px, calc(100vw - 32px)); }
.sf-portable-list {
  flex: 1 1 auto;
  min-height: 120px;
  max-height: 280px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-switch-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 15px;
  line-height: 1.5;
  color: var(--sf-ink, #17262f);
}
.sf-switch-row input[type="checkbox"] { margin-top: 3px; }
`;
