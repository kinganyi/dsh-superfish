/**
 * 「超级肥鱼」主场样式（`src/client/home/homeStyles.ts`）。
 *
 * 晴海高饱和明亮色板 + 深色适配；所有规则带 `.sf-she-home` / `.sf-growth` 作用域，
 * 所有可读字号 ≥15px。立绘舞台使用 `object-fit: cover` 等比铺满圆角容器、不拉伸不留白；
 * ≥900px 双列，<900px 顶部紧凑立绘横幅 + 对话区自适应填充。
 */

export const SHE_TOKEN_CSS = `
.sf-she-home,
.sf-growth {
  --she-bg: #F3F7FF;
  --she-surface: #FFFFFF;
  --she-subtle: #EAF1FF;
  --she-hover: #DCE9FF;
  --she-border: #C5D6F5;
  --she-hairline: #E1EBFB;
  --she-border-strong: #8FB0EA;
  --she-ink: #101B33;
  --she-ink-2: #34476B;
  --she-ink-3: #4E628A;
  --she-accent: #0956D6;
  --she-btn: #0B63F6;
  --she-btn-hover: #0956D6;
  --she-btn-fg: #FFFFFF;
  --she-sel-soft: #E6F0FF;
  --she-coral: #B8370F;
  --she-coral-soft: #FFF0EA;
  --she-gold: #8A5200;
  --she-gold-soft: #FFF6DC;
  --she-gold-line: #E7B95A;
  --she-gold-bright: #FFB020;
  --she-green: #067A4F;
  --she-green-soft: #E4FBF1;
  --she-purple: #5B34D6;
  --she-purple-soft: #F0EBFF;
  --she-cyan: #0B6E83;
  --she-cyan-soft: #E0F8FC;
  --she-danger: #B42318;
  --she-danger-soft: #FEECEB;
  --she-danger-line: #F5A9A0;
  --she-danger-solid: #B42318;
  --she-danger-solid-hover: #8F1D13;
  --she-danger-fg: #FFFFFF;
  --she-card-bg: rgba(255, 255, 255, 0.9);
  --she-mist-strong: rgba(243, 247, 255, 0.97);
  --she-mist: rgba(243, 247, 255, 0.88);
  --she-mist-soft: rgba(243, 247, 255, 0.5);
  --she-shadow: 0 20px 48px rgba(11, 52, 120, 0.14);
  --she-shadow-soft: 0 8px 24px rgba(11, 52, 120, 0.09);
}
[data-theme="dark"] .sf-she-home,
.sf-she-home[data-theme="dark"],
[data-theme="dark"] .sf-growth,
.sf-growth[data-theme="dark"] {
  --she-bg: #0B1326;
  --she-surface: #14203B;
  --she-subtle: #0F1930;
  --she-hover: #1C2D52;
  --she-border: #2D4370;
  --she-hairline: #1E315A;
  --she-border-strong: #4766A8;
  --she-ink: #F4F8FF;
  --she-ink-2: #C9D8F7;
  --she-ink-3: #9FB6E4;
  --she-accent: #8AB4FF;
  --she-btn: #1E6BFF;
  --she-btn-hover: #1758D6;
  --she-btn-fg: #FFFFFF;
  --she-sel-soft: rgba(91, 160, 255, 0.2);
  --she-coral: #FF9C82;
  --she-coral-soft: rgba(255, 107, 74, 0.18);
  --she-gold: #FFD27A;
  --she-gold-soft: #32270F;
  --she-gold-line: #7A5E22;
  --she-gold-bright: #FFB84D;
  --she-green: #6EE7B7;
  --she-green-soft: rgba(16, 185, 129, 0.18);
  --she-purple: #B79CFF;
  --she-purple-soft: rgba(139, 107, 255, 0.2);
  --she-cyan: #56D8F0;
  --she-cyan-soft: rgba(6, 182, 212, 0.16);
  --she-danger: #FFB4A8;
  --she-danger-soft: rgba(255, 90, 80, 0.2);
  --she-danger-line: #8E3D35;
  --she-danger-solid: #B42318;
  --she-danger-solid-hover: #8F1D13;
  --she-danger-fg: #FFFFFF;
  --she-card-bg: rgba(20, 32, 59, 0.9);
  --she-mist-strong: rgba(11, 19, 38, 0.97);
  --she-mist: rgba(11, 19, 38, 0.9);
  --she-mist-soft: rgba(11, 19, 38, 0.5);
  --she-shadow: 0 20px 48px rgba(0, 0, 0, 0.42);
  --she-shadow-soft: 0 8px 24px rgba(0, 0, 0, 0.3);
}
`;

export const SHE_HOME_CSS = `${SHE_TOKEN_CSS}
.sf-she-home *,
.sf-she-home *::before,
.sf-she-home *::after,
.sf-growth *,
.sf-growth *::before,
.sf-growth *::after { box-sizing: border-box; }
.sf-she-home [hidden],
.sf-growth [hidden] { display: none !important; }

.sf-she-home {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  max-width: 1640px;
  margin: 0 auto;
  padding: 12px var(--sf-pad, 24px) 16px;
  height: 100%;
  max-height: 100%;
  min-height: 0;
  flex: 1 1 0;
  overflow: hidden;
  color: var(--she-ink);
  font-size: 15px;
  line-height: 1.55;
}
.sf-soul-shell .sf-soul-panel-stage > .sf-she-home {
  flex: 1 1 0;
  height: 100%;
  min-height: 0;
  max-height: 100%;
}
.sf-she-home > .she-tabpanel-fill:not([hidden]) {
  flex: 1 1 auto;
  min-height: 0;
  height: auto;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.sf-she-home .she-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 14px;
  flex-wrap: wrap;
}
.sf-she-home .she-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 14px;
  background: var(--she-subtle);
  border: 1px solid var(--she-border);
}
.sf-she-home .she-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 38px;
  padding: 7px 20px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--she-ink-2);
  font: inherit;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}
.sf-she-home .she-tab:hover { background: var(--she-hover); color: var(--she-ink); }
.sf-she-home .she-tab[aria-selected="true"] {
  background: var(--she-surface);
  color: var(--she-ink);
  box-shadow: inset 0 0 0 1px var(--she-border-strong), 0 4px 12px rgba(11, 52, 120, 0.1);
}
.sf-she-home .she-tab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: 5px;
  height: 2px;
  border-radius: 2px;
  background: var(--she-gold-bright);
  transform-origin: left center;
  animation: she-underline 0.24s ease;
}
.sf-she-home .she-tab svg { display: block; flex: none; }
.sf-she-home button:focus-visible,
.sf-she-home input:focus-visible,
.sf-she-home textarea:focus-visible,
.sf-she-home [tabindex]:focus-visible,
.sf-growth button:focus-visible,
.sf-growth input:focus-visible,
.sf-growth textarea:focus-visible {
  outline: 2px solid var(--she-btn);
  outline-offset: 2px;
}

/* Daily chat panel */
.sf-she-home .she-daily {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(240px, 320px);
  gap: 16px;
  flex: 1 1 auto;
  min-height: 0;
  height: auto;
  max-height: 100%;
}
.sf-she-home .she-chat-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid var(--she-border);
  background: var(--she-surface);
  box-shadow: var(--she-shadow-soft);
}
.sf-she-home .she-chat-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 50px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--she-hairline);
  background: var(--she-surface);
}
.sf-she-home .she-chat-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--she-ink-2);
}
.sf-she-home .she-chat-status::before {
  content: "";
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--she-green);
}
.sf-she-home .she-chat-status[data-phase="thinking"]::before,
.sf-she-home .she-chat-status[data-phase="loading"]::before { background: var(--she-gold-bright); }
.sf-she-home .she-chat-status[data-phase="error"]::before { background: var(--she-danger); }
.sf-she-home .she-chat-toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.sf-she-home .she-chat-thread {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
}
.sf-she-home .she-chat-empty {
  margin: auto;
  max-width: 480px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.sf-she-home .she-chat-empty-title { margin: 2px 0 0; font-size: 20px; font-weight: 700; line-height: 1.3; color: var(--she-ink); }
.sf-she-home .she-chat-empty-body { margin: 0; font-size: 16px; line-height: 1.7; color: var(--she-ink-2); }
.sf-she-home .she-chat-compose-wrap {
  flex: none;
  padding: 12px 16px 14px;
  border-top: 1px solid var(--she-hairline);
  background: var(--she-surface);
}
.sf-she-home .she-chat-compose { display: flex; align-items: flex-end; gap: 10px; }
.sf-she-home .she-textarea {
  flex: 1 1 auto;
  min-width: 0;
  width: 100%;
  padding: 9px 12px;
  border-radius: 12px;
  border: 1px solid var(--she-border-strong);
  background: var(--she-surface);
  color: var(--she-ink);
  font-family: inherit;
  font-size: 16px;
  line-height: 1.5;
  resize: none;
}
.sf-she-home .she-textarea::placeholder { color: var(--she-ink-3); opacity: 1; }
.sf-she-home .she-textarea:focus { border-color: var(--she-btn); }
.sf-she-home .she-chat-send { min-height: 42px; flex: none; }
.sf-she-home .she-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 40px;
  padding: 8px 14px;
  margin: 0;
  border-radius: 11px;
  border: 1px solid var(--she-border-strong);
  background: var(--she-surface);
  color: var(--she-accent);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease, transform 0.1s ease;
}
.sf-she-home .she-btn:hover:not(:disabled) { background: var(--she-hover); }
.sf-she-home .she-btn:active:not(:disabled) { transform: translateY(1px); }
.sf-she-home .she-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sf-she-home .she-btn svg { display: block; flex: none; }
.sf-she-home .she-btn-primary {
  background: var(--she-btn);
  border-color: var(--she-btn);
  color: var(--she-btn-fg);
  box-shadow: 0 8px 18px rgba(11, 99, 246, 0.22);
}
.sf-she-home .she-btn-primary:hover:not(:disabled) {
  background: var(--she-btn-hover);
  border-color: var(--she-btn-hover);
}
.sf-she-home .she-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--she-ink-2);
}
.sf-she-home .she-btn-ghost:hover:not(:disabled) { background: var(--she-hover); color: var(--she-ink); }
.sf-she-home .she-btn-sm { min-height: 34px; padding: 5px 11px; font-size: 15px; }
.sf-she-home .she-btn-icon { width: 34px; min-width: 34px; padding: 0; }
.sf-she-home .she-notice {
  margin: 8px 0 0;
  padding: 6px 10px;
  border-radius: 10px;
  background: var(--she-sel-soft);
  color: var(--she-accent);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.5;
}
.sf-she-home .she-notice[data-tone="warn"] { background: var(--she-gold-soft); color: var(--she-gold); }
.sf-she-home .she-notice[role="alert"] { background: var(--she-danger-soft); color: var(--she-danger); }

/* Chat messages */
.sf-she-home .she-chat-messages {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
}
.sf-she-home .she-chat-state {
  margin: auto;
  max-width: 480px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
}
.sf-she-home .she-chat-state-text { margin: 0; font-size: 16px; line-height: 1.6; color: var(--she-ink-2); }
.sf-she-home .she-msg { display: flex; width: 100%; }
.sf-she-home .she-msg-user { justify-content: flex-end; }
.sf-she-home .she-msg-assistant { justify-content: flex-start; }
.sf-she-home .she-msg-bubble {
  max-width: min(88%, 560px);
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 14px;
  border-radius: 16px;
  border: 1px solid var(--she-border);
  background: var(--she-subtle);
  color: var(--she-ink);
  box-shadow: var(--she-shadow-soft);
}
.sf-she-home .she-msg-user .she-msg-bubble {
  border-bottom-right-radius: 6px;
  border-color: var(--she-btn);
  background: var(--she-sel-soft);
}
.sf-she-home .she-msg-assistant .she-msg-bubble {
  border-bottom-left-radius: 6px;
  background: var(--she-surface);
}
.sf-she-home .she-msg-pending .she-msg-bubble {
  border-style: dashed;
  border-color: var(--she-border-strong);
}
.sf-she-home .she-msg-who {
  font-size: 15px;
  font-weight: 700;
  line-height: 1.3;
  color: var(--she-ink-2);
}
.sf-she-home .she-msg-user .she-msg-who { color: var(--she-accent); }
.sf-she-home .she-msg-text {
  margin: 0;
  font-size: 16px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--she-ink);
}
.sf-she-home .she-msg-thinking { color: var(--she-ink-3); }
.sf-she-home .she-msg-meta {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 15px;
  line-height: 1.4;
  color: var(--she-ink-3);
}

/* Inline tool grant card */
.sf-she-home .she-grant-card {
  margin-top: 6px;
  padding: 11px 13px;
  border-radius: 13px;
  border: 1px solid var(--she-border-strong);
  background: var(--she-subtle);
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: min(320px, 100%);
}
.sf-she-home .she-grant-card[data-status="executed"] { border-color: var(--she-green); background: var(--she-green-soft); }
.sf-she-home .she-grant-card[data-status="failed"] { border-color: var(--she-danger-line); background: var(--she-danger-soft); }
.sf-she-home .she-grant-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.sf-she-home .she-grant-kicker { font-size: 15px; font-weight: 700; color: var(--she-ink-2); }
.sf-she-home .she-grant-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 600;
  background: var(--she-surface);
  color: var(--she-gold);
  border: 1px solid var(--she-border);
}
.sf-she-home .she-grant-badge[data-status="executed"] { color: var(--she-green); border-color: var(--she-green); }
.sf-she-home .she-grant-badge[data-status="failed"] { color: var(--she-danger); border-color: var(--she-danger-line); }
.sf-she-home .she-grant-badge[data-status="denied"] { color: var(--she-ink-3); }
.sf-she-home .she-grant-badge[data-status="executing"] { color: var(--she-accent); }
.sf-she-home .she-grant-title {
  font-size: 16px;
  font-weight: 700;
  line-height: 1.45;
  color: var(--she-ink);
  overflow-wrap: anywhere;
}
.sf-she-home .she-grant-reason {
  margin: 0;
  font-size: 15px;
  line-height: 1.55;
  color: var(--she-ink-2);
  overflow-wrap: anywhere;
}
.sf-she-home .she-grant-impact {
  margin: 0;
  font-size: 15px;
  line-height: 1.5;
  color: var(--she-ink-2);
  overflow-wrap: anywhere;
}
.sf-she-home .she-grant-params {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.sf-she-home .she-grant-params-label {
  font-size: 15px;
  font-weight: 600;
  color: var(--she-ink-2);
}
.sf-she-home .she-grant-args {
  margin: 0;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--she-border);
  background: var(--she-surface);
  color: var(--she-ink);
  font-family: var(--sf-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  max-height: 200px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 15px;
  line-height: 1.5;
}
.sf-she-home .she-grant-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}

/* Fixed-ratio portrait stage */
.sf-she-home .she-stage-panel {
  position: relative;
  min-width: 0;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid var(--she-border);
  background: var(--she-subtle);
  box-shadow: var(--she-shadow-soft);
}
.sf-she-home .she-stage-frame {
  position: relative;
  z-index: 1;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  align-items: stretch;
  justify-content: stretch;
  padding: 0;
}
.sf-she-home .she-stage-card {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  border: 0;
  border-radius: inherit;
  background: var(--she-subtle);
}
.sf-she-home .she-stage-media {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: 50% 22%;
  display: block;
}
.sf-she-home .she-stage-video { z-index: 3; opacity: 1; pointer-events: none; }
.sf-she-home .she-stage-portrait { z-index: 2; }

/* Evolution and learning panels */
.sf-she-home .she-evolution-panel,
.sf-she-home .she-learning-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
}
.sf-she-home .she-subhead {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 0 2px;
}
.sf-she-home .she-subhead-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sf-she-home .she-subhead-copy strong { font-size: 20px; font-weight: 700; line-height: 1.3; color: var(--she-ink); }
.sf-she-home .she-subhead-copy span { font-size: 15px; color: var(--she-ink-3); }
.sf-she-home .she-subhead-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-she-home .she-subhead-notice { font-size: 15px; color: var(--she-green); }
.sf-she-home .she-learning-tabs {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  align-self: flex-start;
  padding: 4px;
  border: 1px solid var(--she-border);
  border-radius: 12px;
  background: var(--she-subtle);
}
.sf-she-home .she-learning-tab {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  padding: 7px 18px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--she-ink-2);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
}
.sf-she-home .she-learning-tab:hover { background: var(--she-hover); color: var(--she-ink); }
.sf-she-home .she-learning-tab[aria-selected="true"] {
  background: var(--she-surface);
  color: var(--she-ink);
  box-shadow: inset 0 0 0 1px var(--she-border-strong);
}
.sf-she-home .she-learning-note { font-size: 15px; color: var(--she-ink-3); margin-left: 6px; }
.sf-she-home .she-learning-view {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: hidden;
}
.sf-she-home .she-learning-view > * { flex: 1 1 0; min-height: 0; }

@keyframes she-underline {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}

@media (max-width: 1080px) {
  .sf-she-home .she-subhead { flex-wrap: wrap; }
}

@media (max-width: 899px) {
  .sf-she-home {
    height: 100%;
    max-height: 100%;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 8px var(--sf-pad, 14px) 12px;
    gap: 8px;
  }
  .sf-she-home .she-head { flex-wrap: nowrap; }
  .sf-she-home .she-tabs { flex: none; max-width: 100%; overflow-x: auto; }
  .sf-she-home .she-tab { flex: none; padding: 7px 12px; }
  .sf-she-home .she-subhead { flex-wrap: wrap; }
  .sf-she-home > .she-tabpanel-fill:not([hidden]) {
    flex: 1 1 auto;
    min-height: 0;
    overflow: visible;
  }
  .sf-she-home .she-daily {
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1 1 auto;
    min-height: 0;
    max-height: none;
    overflow: visible;
  }
  .sf-she-home .she-stage-panel {
    order: -1;
    flex: none;
    height: clamp(150px, 26vh, 230px);
    min-height: 150px;
  }
  .sf-she-home .she-stage-frame { padding: 0; }
  .sf-she-home .she-stage-frame .she-stage-card {
    width: 100%;
    height: 100%;
  }
  .sf-she-home .she-chat-panel {
    order: 1;
    flex: 1 1 auto;
    min-height: 260px;
  }
  .sf-she-home .she-chat-toolbar { padding: 7px 12px; min-height: 46px; }
  .sf-she-home .she-chat-thread {
    flex: 1 1 auto;
    min-height: 100px;
    padding: 14px 16px;
  }
  .sf-she-home .she-chat-compose-wrap { padding: 10px 12px 12px; }
  .sf-she-home .she-grant-card { min-width: 0; width: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .sf-she-home *,
  .sf-she-home *::before,
  .sf-she-home *::after,
  .sf-growth *,
  .sf-growth *::before,
  .sf-growth *::after {
    transition: none !important;
    animation: none !important;
    scroll-behavior: auto !important;
  }
}
`;
