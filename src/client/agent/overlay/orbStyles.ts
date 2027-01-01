/**
 * 随身球与「她」右栏短聊的唯一皮肤样式表（覆盖式替代旧 ORB_CSS / HOME_CSS 注入）。
 * 颜色全部来自 --sf-* 活令牌（亮暗与主题色实时跟随），阴影只用中性黑低透明度 rgba；
 * 所有字号 >= 15px，动效只动 transform / opacity 并适配 prefers-reduced-motion。
 */

const ORB_CHAT_BUBBLE_RULES = `
.sf-orb-msgs {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
  padding: 10px 12px; display: flex; flex-direction: column; gap: 10px;
  background: var(--sf-surface); scrollbar-width: thin; scrollbar-color: var(--sf-hairline) transparent;
}
.sf-orb-empty {
  margin: auto 0; padding: 18px 12px; display: flex; flex-direction: column; align-items: center; gap: 10px;
  text-align: center; font-size: 15px; line-height: 1.55; color: var(--sf-ink-3);
}
.sf-orb-empty-badge {
  width: 44px; height: 44px; border-radius: 50%; background: var(--sf-surface);
  border: 1px solid var(--sf-hairline); box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
  display: flex; align-items: center; justify-content: center;
}
.sf-orb-empty p { margin: 0; font-size: 15px; line-height: 1.55; color: var(--sf-ink-3); }
.sf-orb-row { display: flex; align-items: flex-start; gap: 8px; width: 100%; min-width: 0; }
.sf-orb-row--user { justify-content: flex-end; }
.sf-orb-row--assistant { justify-content: flex-start; }
.sf-orb-mini-ava {
  width: 26px; height: 26px; border-radius: 50%; background: var(--sf-surface);
  border: 1px solid var(--sf-hairline); display: flex; align-items: center; justify-content: center;
  flex: none; margin-top: 2px;
}
.sf-orb-msg-stack { max-width: 86%; min-width: 0; display: flex; flex-direction: column; }
.sf-orb-row--user .sf-orb-msg-stack { align-items: flex-end; max-width: 94%; }
.sf-orb-row--assistant .sf-orb-msg-stack { align-items: flex-start; }
.sf-orb-msg {
  font-size: 15px; line-height: 1.5; padding: 8px 11px; max-width: 100%;
  word-break: break-word; white-space: pre-wrap; box-sizing: border-box;
}
.sf-orb-msg.sf-orb-msg--user {
  align-self: flex-end; background: var(--sf-btn-primary-bg); color: var(--sf-btn-primary-fg);
  border-radius: 14px 14px 4px 14px; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.10);
}
.sf-orb-msg.sf-orb-msg--assistant {
  background: var(--sf-bg); color: var(--sf-ink);
  border: 1px solid var(--sf-hairline); border-radius: 14px 14px 14px 4px;
}
.sf-orb-source-wrap {
  margin-top: 4px; display: inline-flex; align-items: center; gap: 6px; align-self: flex-start;
  max-width: 100%; min-height: 28px; padding: 2px 9px; border-radius: 8px;
  background: var(--sfr-soft); border: 1px solid var(--sf-hairline); box-sizing: border-box;
  transition: background-color 120ms ease;
}
.sf-orb-source-wrap:hover { background: var(--sf-zone-soft); }
.sf-orb-source-link {
  color: var(--sf-accent); font-size: 15px; font-weight: 600; line-height: 1.4;
  text-decoration: none; white-space: nowrap; flex: none;
}
.sf-orb-source-link:hover { text-decoration: underline; }
.sf-orb-source-sep { color: var(--sf-ink-3); font-size: 15px; flex: none; }
.sf-orb-source-label {
  font-size: 15px; color: var(--sf-ink-2); line-height: 1.4; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
`;

export const ORB_OVERLAY_CSS = `
.sf-orb-layer {
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size: 15px; line-height: 1.5; color: var(--sf-ink);
}
.sf-orb-anchor {
  position: absolute; right: 24px; display: flex; flex-direction: column;
  align-items: flex-end; gap: 12px; max-width: calc(100vw - 24px);
}
.sf-orb-btn-wrap {
  position: relative; display: inline-flex; width: 48px; height: 48px; pointer-events: auto; flex: none;
}
.sf-orb-btn {
  position: relative; width: 48px; height: 48px; padding: 0; border-radius: 50%;
  border: 1px solid var(--sf-surface);
  background: radial-gradient(circle at 32% 26%, var(--sf-accent) 0%, var(--sf-btn-primary-bg) 58%, var(--sf-btn-primary-hover-bg) 100%);
  color: var(--sf-btn-primary-fg);
  box-shadow: 0 0 0 3px var(--sf-surface), 0 10px 24px rgba(0, 0, 0, 0.14), 0 2px 6px rgba(0, 0, 0, 0.08);
  display: flex; align-items: center; justify-content: center;
  cursor: grab; touch-action: none; user-select: none;
  transition: transform 185ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 185ms ease;
}
.sf-orb-btn:hover { transform: scale(1.05); box-shadow: 0 0 0 3px var(--sf-surface), 0 12px 28px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.10); }
.sf-orb-btn:active { transform: scale(0.96); cursor: grabbing; }
.sf-orb-btn:focus-visible { outline: 2px solid var(--sf-focus-ring, var(--sf-accent)); outline-offset: 4px; }
.sf-orb-btn .sf-orca-logo { display: block; width: 30px; height: 30px; pointer-events: none; }
.sf-orb-badge {
  position: absolute; top: -5px; right: -5px; min-width: 23px; height: 23px; padding: 0 6px;
  border-radius: 12px; background: var(--sf-danger); color: var(--sf-ink-inv, var(--sf-btn-primary-fg));
  font-size: 15px; font-weight: 600; line-height: 23px; font-variant-numeric: tabular-nums;
  display: flex; align-items: center; justify-content: center; box-shadow: 0 0 0 2px var(--sf-surface);
  border: 0; pointer-events: none; z-index: 2;
}
.sf-orb-hide {
  position: absolute; top: -8px; left: -8px; z-index: 4;
  width: 24px; height: 24px; min-width: 24px; min-height: 24px; padding: 0;
  border-radius: 50%; border: 1px solid var(--sf-hairline, var(--sf-border));
  background: var(--sf-surface); color: var(--sf-ink-2);
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 15px; line-height: 1; cursor: pointer;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12);
  opacity: 0; pointer-events: none;
  transition: opacity 120ms ease, background-color 120ms ease, transform 120ms ease;
}
.sf-orb-btn-wrap:hover .sf-orb-hide,
.sf-orb-btn-wrap:focus-within .sf-orb-hide,
.sf-orb-btn-wrap[data-hovered="true"] .sf-orb-hide { opacity: 1; pointer-events: auto; }
.sf-orb-hide:hover { background: var(--sf-surface-hover); color: var(--sf-ink); transform: scale(1.06); }
.sf-orb-hide:focus-visible { outline: 2px solid var(--sf-focus-ring, var(--sf-accent)); outline-offset: 2px; }

.sf-orb-bubble {
  position: relative; display: flex; flex-direction: column; box-sizing: border-box;
  border-radius: 18px; overflow: hidden; background: var(--sf-surface); color: var(--sf-ink);
  border: 1px solid var(--sf-hairline, var(--sf-border));
  box-shadow: 0 20px 52px rgba(0, 0, 0, 0.14), 0 4px 12px rgba(0, 0, 0, 0.06);
  transform-origin: bottom right;
  max-width: calc(100vw - 32px);
  animation: sf-orb-bubble-in 185ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes sf-orb-bubble-in {
  from { opacity: 0; transform: translateY(8px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.sf-orb-bubble-head {
  flex: none; display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between;
  gap: 8px; padding: 11px 8px 11px 14px; border-bottom: 1px solid var(--sf-hairline);
  background: linear-gradient(180deg, var(--sf-bg) 0%, var(--sf-surface) 100%);
}
.sf-orb-id { display: flex; align-items: center; gap: 10px; min-width: 0; }
.sf-orb-ava {
  width: 38px; height: 38px; border-radius: 50%; background: var(--sf-surface);
  border: 1px solid var(--sf-hairline); box-shadow: 0 2px 6px rgba(0, 0, 0, 0.06);
  display: flex; align-items: center; justify-content: center; flex: none;
}
.sf-orb-title-wrap { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sf-orb-bubble-title {
  display: block; font-size: 16px; font-weight: 600; color: var(--sf-ink); line-height: 1.25;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sf-orb-sub { font-size: 15px; color: var(--sf-ink-3); display: flex; align-items: center; gap: 5px; line-height: 1.3; white-space: nowrap; }
.sf-orb-live-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--sf-ok); flex: none; }
.sf-orb-head-btns { display: flex; align-items: center; gap: 2px; flex: none; }
.sf-orb-layer .sf-orb-bubble-head button.sf-orb-icon-btn {
  width: 34px; min-width: 34px; height: 34px; min-height: 34px; padding: 0;
  border: 0; border-radius: 10px; background: transparent; color: var(--sf-ink-2);
  display: inline-flex; align-items: center; justify-content: center; box-shadow: none; cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.sf-orb-layer .sf-orb-bubble-head button.sf-orb-icon-btn:hover { background: var(--sf-bg); color: var(--sf-accent); }
.sf-orb-layer .sf-orb-bubble-head button.sf-orb-icon-btn:focus-visible { outline: 2px solid var(--sf-focus-ring, var(--sf-accent)); outline-offset: 2px; }

${ORB_CHAT_BUBBLE_RULES}

.sf-orb-bubble-foot { flex: none; padding: 10px 12px; border-top: 1px solid var(--sf-hairline); background: var(--sf-surface); }
.sf-orb-input-row { display: flex; align-items: center; gap: 8px; }
.sf-orb-input-row input.sf-orb-input {
  flex: 1 1 auto; min-width: 0; height: 38px; min-height: 38px; border-radius: 10px;
  border: 1px solid var(--sf-border); background: var(--sf-surface); padding: 0 12px;
  font-size: 15px; line-height: 1.4; color: var(--sf-ink); outline: none; box-shadow: none; box-sizing: border-box;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
.sf-orb-input-row input.sf-orb-input::placeholder { color: var(--sf-ink-3); }
.sf-orb-input-row input.sf-orb-input:focus { border-color: var(--sf-btn-primary-bg); box-shadow: 0 0 0 3px var(--sf-accent-soft); }
.sf-orb-input-row button.sf-orb-send {
  flex: none; height: 38px; min-height: 38px; padding: 0 15px; border: 0; border-radius: 10px;
  background: var(--sf-btn-primary-bg); color: var(--sf-btn-primary-fg);
  font-size: 15px; font-weight: 600; line-height: 1; box-shadow: none;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  transition: background-color 120ms ease, transform 80ms ease;
}
.sf-orb-input-row button.sf-orb-send:hover:not(:disabled) { background: var(--sf-btn-primary-hover-bg); color: var(--sf-btn-primary-fg); }
.sf-orb-input-row button.sf-orb-send:active:not(:disabled) { transform: scale(0.97); }
.sf-orb-input-row button.sf-orb-send:disabled { opacity: 0.55; cursor: not-allowed; }

.sf-portable-history-body { display: flex; flex-direction: column; gap: 12px; min-width: 0; font-size: 15px; color: var(--sf-ink); }
.sf-portable-history-body input.sf-orb-history-search {
  width: 100%; height: 40px; min-height: 40px; border: 1px solid var(--sf-border); border-radius: 10px;
  background: var(--sf-bg); padding: 0 12px; font-size: 15px; color: var(--sf-ink); box-sizing: border-box; outline: none;
}
.sf-portable-history-body input.sf-orb-history-search:focus { border-color: var(--sf-btn-primary-bg); box-shadow: 0 0 0 3px var(--sf-accent-soft); background: var(--sf-surface); }
.sf-orb-history-list { display: flex; flex-direction: column; gap: 8px; max-height: min(42vh, 320px); overflow-y: auto; min-height: 80px; }
.sf-orb-history-empty { margin: 0; padding: 16px 8px; text-align: center; font-size: 15px; color: var(--sf-ink-3); }
.sf-orb-history-item {
  padding: 10px 12px; border-radius: 10px; background: var(--sf-bg);
  border: 1px solid var(--sf-hairline); display: flex; flex-direction: column; gap: 4px;
}
.sf-orb-history-role { font-size: 15px; color: var(--sf-ink-3); font-weight: 500; }
.sf-orb-history-text { font-size: 15px; color: var(--sf-ink); line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.sf-orb-history-settings { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; border-radius: 10px; background: var(--sf-surface); border: 1px solid var(--sf-hairline); }
.sf-portable-history-body label.sf-orb-switch-row {
  display: flex; align-items: flex-start; gap: 8px; font-size: 15px; line-height: 1.5; color: var(--sf-ink); cursor: pointer;
}
.sf-orb-switch-row input[type="checkbox"] { width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--sf-accent); flex: none; }
.sf-orb-history-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; width: 100%; }
.sf-orb-history-footer button.sf-orb-merge-btn {
  height: 38px; min-height: 38px; padding: 0 15px; border-radius: 10px; border: 0;
  background: var(--sf-btn-primary-bg); color: var(--sf-btn-primary-fg); font-size: 15px; font-weight: 600; box-shadow: none;
}
.sf-orb-merge-notice { font-size: 15px; color: var(--sf-ok); line-height: 1.4; }

@media (prefers-reduced-motion: reduce) {
  .sf-orb-btn, .sf-orb-hide, .sf-orb-bubble { animation: none !important; transition: none !important; }
}
`;

export const SELF_SIDE_TAB_CSS = `
.sf-self-tab {
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size: 15px; line-height: 1.5; color: var(--sf-ink); background: var(--sf-surface);
  display: flex; flex-direction: column; height: 100%; min-height: 0; box-sizing: border-box; overflow: hidden;
}
.sf-self-tab-head {
  flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 12px 14px; border-bottom: 1px solid var(--sf-hairline);
  background: linear-gradient(180deg, var(--sf-bg) 0%, var(--sf-surface) 100%);
}
.sf-self-tab-id { display: flex; align-items: center; gap: 10px; min-width: 0; }
.sf-self-tab-ava {
  width: 40px; height: 40px; border-radius: 50%; background: var(--sf-surface);
  border: 1px solid var(--sf-hairline); box-shadow: 0 2px 6px rgba(0, 0, 0, 0.06);
  display: flex; align-items: center; justify-content: center; flex: none;
}
.sf-self-tab-name { font-size: 16px; font-weight: 600; color: var(--sf-ink); line-height: 1.3; }
.sf-self-tab-sub { font-size: 15px; color: var(--sf-ink-3); line-height: 1.35; margin-top: 2px; }
.sf-self-tab-head button.sf-self-tab-home {
  flex: none; min-height: 32px; height: 32px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--sf-hairline); background: var(--sf-surface); color: var(--sf-accent);
  font-size: 15px; font-weight: 500; box-shadow: none; white-space: nowrap;
}
.sf-self-tab .sf-orb-msgs { padding: 12px 14px; }
.sf-self-tab-foot { flex: none; padding: 10px 12px; border-top: 1px solid var(--sf-hairline); background: var(--sf-surface); display: flex; align-items: center; gap: 8px; }
.sf-self-tab-foot input.sf-self-tab-input {
  flex: 1 1 auto; min-width: 0; height: 38px; min-height: 38px; border-radius: 10px;
  border: 1px solid var(--sf-border); background: var(--sf-surface); padding: 0 12px;
  font-size: 15px; color: var(--sf-ink); outline: none; box-sizing: border-box;
}
.sf-self-tab-foot input.sf-self-tab-input:focus { border-color: var(--sf-btn-primary-bg); box-shadow: 0 0 0 3px var(--sf-accent-soft); }
.sf-self-tab-foot button.sf-self-tab-send {
  flex: none; height: 38px; min-height: 38px; padding: 0 14px; border-radius: 10px; border: 0;
  background: var(--sf-btn-primary-bg); color: var(--sf-btn-primary-fg); font-size: 15px; font-weight: 600; box-shadow: none;
}
${ORB_CHAT_BUBBLE_RULES}
`;
