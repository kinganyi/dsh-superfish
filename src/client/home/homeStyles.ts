/**
 * 「超级肥鱼」主场样式（`src/client/home/homeStyles.ts`）。
 *
 * 晴海高饱和明亮色板 + 深色适配；所有规则带 `.sf-she-home` / `.sf-growth` 作用域，
 * 零 CSS 颜色混合函数，所有可读字号 ≥15px，减弱动效下全部动画/过渡归零。
 * 导出 `SHE_TOKEN_CSS`（双主题变量）供 `growthStyles.ts` 复用。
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

/* 壳层定高链：.sf-soul-panel-stage 高确定（flex:1;height:100%），本根锁满一屏、不产生整页外滚。 */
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
  flex: 1 1 0;
  min-height: 0;
  height: auto;
  max-height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* —— 顶部：三枚平级页签 —— */
.sf-she-home .she-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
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
.sf-she-home .she-head-note { font-size: 15px; color: var(--she-ink-3); }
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

/* —— 日常总控：左真实对话主区 + 右等比视频舞台 —— */
.sf-she-home .she-daily {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(300px, 0.9fr);
  gap: 16px;
  flex: 1 1 0;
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
  border-radius: 22px;
  border: 1px solid var(--she-border);
  background: var(--she-surface);
  box-shadow: var(--she-shadow-soft);
}
.sf-she-home .she-chat-head {
  flex: none;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 20px 22px 14px;
  border-bottom: 1px solid var(--she-hairline);
  background: linear-gradient(180deg, var(--she-bg), var(--she-surface));
}
.sf-she-home .she-chat-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sf-she-home .she-chat-head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-she-home .she-eyebrow {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--she-gold);
}
.sf-she-home .she-daily-title {
  margin: 0;
  font-size: 30px;
  font-weight: 800;
  line-height: 1.2;
  letter-spacing: 0.01em;
  color: var(--she-ink);
}
.sf-she-home .she-daily-status {
  margin: 6px 0 0;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--she-ink-2);
}
.sf-she-home .she-daily-status::before {
  content: "";
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--she-gold-bright);
  box-shadow: 0 0 0 4px rgba(255, 176, 32, 0.16);
}
.sf-she-home .she-daily-target {
  margin: 4px 0 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 15px;
  line-height: 1.45;
  color: var(--she-ink-2);
}
.sf-she-home .she-daily-target-id {
  color: var(--she-ink-3);
  word-break: break-all;
}
.sf-she-home .she-chat-thread {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  padding: 22px;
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
.sf-she-home .she-chat-mark {
  width: 54px;
  height: 54px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--she-gold-soft);
  color: var(--she-gold);
  border: 1px solid var(--she-gold-line);
  box-shadow: var(--she-shadow-soft);
}
.sf-she-home .she-chat-empty-title { margin: 2px 0 0; font-size: 22px; font-weight: 700; line-height: 1.3; color: var(--she-ink); }
.sf-she-home .she-chat-empty-body { margin: 0; font-size: 16px; line-height: 1.7; color: var(--she-ink-2); }
.sf-she-home .she-chat-compose-wrap {
  flex: none;
  padding: 14px 18px 16px;
  border-top: 1px solid var(--she-hairline);
  background: var(--she-surface);
}
.sf-she-home .she-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.sf-she-home .she-chat-compose { display: flex; align-items: flex-end; gap: 10px; }
.sf-she-home .she-textarea {
  flex: 1;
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
  box-shadow: 0 8px 18px rgba(11, 99, 246, 0.26);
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
.sf-she-home .she-notice {
  margin: 8px 0 0;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--she-sel-soft);
  color: var(--she-accent);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.5;
}
.sf-she-home .she-notice[data-tone="warn"] { background: var(--she-gold-soft); color: var(--she-gold); }
.sf-she-home .she-notice[role="alert"] { background: var(--she-danger-soft); color: var(--she-danger); }
.sf-she-home .she-honest { margin: 4px 0 0; font-size: 15px; line-height: 1.55; color: var(--she-ink-3); }

/* —— 日常对话真实消息流（左我右她；仅渲染宿主会话真实往来与本地「已入队」标记） —— */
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
.sf-she-home .she-msg-error { justify-content: flex-start; }
.sf-she-home .she-msg-error .she-msg-bubble {
  border-color: var(--she-danger);
  background: var(--she-danger-soft);
  color: var(--she-danger);
}
.sf-she-home .she-msg-error .she-msg-who,
.sf-she-home .she-msg-error .she-msg-text { color: var(--she-danger); }
.sf-she-home .she-msg-pending .she-msg-bubble {
  border-style: dashed;
  border-color: var(--she-border-strong);
  background: var(--she-surface);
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
.sf-she-home .she-msg-tools { font-weight: 600; color: var(--she-ink-2); }
.sf-she-home .she-msg-queued { font-weight: 600; color: var(--she-gold); }
.sf-she-home .she-chat-sync {
  margin: 10px 0 0;
  font-size: 15px;
  line-height: 1.5;
  color: var(--she-gold);
}
.sf-she-home .she-actions-pending {
  margin: 8px 0 0;
  font-size: 15px;
  line-height: 1.5;
  color: var(--she-ink-2);
}
.sf-she-home .she-drift {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin: 0 0 10px;
  padding: 10px 12px;
  border: 1px solid var(--she-border-strong);
  border-radius: 12px;
  background: var(--she-gold-soft);
}
.sf-she-home .she-drift-text {
  flex: 1 1 260px;
  margin: 0;
  font-size: 15px;
  line-height: 1.55;
  color: var(--she-ink);
}

/* —— 立绘舞台：等比同框（786:1178），媒体 contain，同框三层只交叉透明度 —— */
.sf-she-home .she-stage-panel {
  position: relative;
  min-width: 0;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: 22px;
  border: 1px solid var(--she-border);
  background: var(--she-bg);
  box-shadow: var(--she-shadow-soft);
}
.sf-she-home .she-stage-ambient {
  position: absolute;
  inset: -30px;
  background-size: cover;
  background-position: center;
  filter: blur(26px) saturate(0.85);
  opacity: 0.5;
  transform: scale(1.12);
  pointer-events: none;
}
[data-theme="dark"] .sf-she-home .she-stage-ambient { opacity: 0.28; }
.sf-she-home .she-stage-frame {
  position: relative;
  z-index: 1;
  width: 100%;
  height: 100%;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 10px 0;
}
.sf-she-home .she-stage-frame .she-stage-card {
  position: relative;
  height: 100%;
  width: auto;
  max-width: 100%;
  aspect-ratio: 786 / 1178;
  min-height: 0;
  isolation: isolate;
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid var(--she-border);
  background: var(--she-subtle);
  box-shadow: var(--she-shadow);
}
.sf-she-home .she-stage-card {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  width: 100%;
  max-width: 420px;
  aspect-ratio: 786 / 1178;
  border-radius: 20px;
  border: 1px solid var(--she-border);
  background: var(--she-subtle);
  box-shadow: var(--she-shadow);
}
.sf-she-home .she-stage-bg {
  position: absolute;
  inset: -2%;
  z-index: 0;
  background-size: cover;
  background-position: 64% 42%;
  opacity: 0.86;
  pointer-events: none;
  transform: translate3d(calc(0px - var(--she-tilt-x, 0px)), calc(0px - var(--she-tilt-y, 0px)), 0) scale(1.04);
  transition: transform 0.45s ease, opacity 0.5s ease;
}
[data-theme="dark"] .sf-she-home .she-stage-bg { opacity: 0.42; }
.sf-she-home .she-stage-mist {
  position: absolute;
  inset: 0;
  z-index: 1;
  pointer-events: none;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.16) 0%, rgba(255, 255, 255, 0) 22%, rgba(11, 19, 38, 0) 74%, rgba(11, 19, 38, 0.14) 100%);
}
[data-theme="dark"] .sf-she-home .she-stage-mist {
  background: linear-gradient(180deg, rgba(11, 19, 38, 0.14) 0%, rgba(11, 19, 38, 0) 22%, rgba(0, 0, 0, 0.22) 100%);
}
.sf-she-home .she-stage-videos { position: absolute; inset: 0; z-index: 3; }
.sf-she-home .she-stage-media {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  object-position: center;
  display: block;
  transition: opacity 0.28s ease;
}
.sf-she-home .she-stage-poster { z-index: 2; }
.sf-she-home .she-stage-portrait { z-index: 2; }
.sf-she-home .she-stage-video { z-index: 3; opacity: 0; pointer-events: none; }
.sf-she-home .she-stage-video.is-visible { opacity: 1; }
.sf-she-home .she-stage-hit {
  position: absolute;
  inset: 0;
  z-index: 5;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}
.sf-she-home .she-stage-glow {
  position: absolute;
  inset: 0;
  z-index: 6;
  pointer-events: none;
  opacity: 0;
  background: radial-gradient(circle at 72% 28%, rgba(255, 255, 255, 0.5) 0%, rgba(255, 255, 255, 0) 46%);
  transition: opacity 0.25s ease;
}
.sf-she-home .she-stage-hit:hover ~ .she-stage-glow,
.sf-she-home .she-stage-hit:focus-visible ~ .she-stage-glow { opacity: 1; }
.sf-she-home .she-dust-layer {
  position: absolute;
  inset: 0;
  z-index: 6;
  pointer-events: none;
  overflow: hidden;
}
.sf-she-home .she-dust {
  position: absolute;
  border-radius: 50%;
  opacity: 0;
  background: radial-gradient(circle, rgba(255, 206, 110, 0.95) 0%, rgba(255, 206, 110, 0) 70%);
  animation: she-dust-float 7.6s ease-in-out infinite;
}
.sf-she-home .she-stage-top {
  position: absolute;
  top: 12px;
  left: 12px;
  right: 12px;
  z-index: 8;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  pointer-events: none;
  flex-wrap: wrap;
}
.sf-she-home .she-stage-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.88);
  color: #101B33;
  border: 1px solid rgba(197, 214, 245, 0.9);
  font-size: 15px;
  font-weight: 600;
  box-shadow: 0 6px 18px rgba(11, 52, 120, 0.12);
  backdrop-filter: blur(8px);
}
[data-theme="dark"] .sf-she-home .she-stage-chip {
  background: rgba(20, 32, 59, 0.88);
  color: #F4F8FF;
  border-color: rgba(71, 102, 168, 0.8);
}
.sf-she-home .she-stage-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: none;
  background: var(--she-green);
}
.sf-she-home .she-stage-dot[data-tone="greeting"] { background: var(--she-gold-bright); }
.sf-she-home .she-stage-dot[data-tone="listening"] { background: var(--she-btn); }
.sf-she-home .she-stage-hint {
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.82);
  color: #34476B;
  border: 1px solid rgba(197, 214, 245, 0.9);
  font-size: 15px;
  box-shadow: 0 6px 18px rgba(11, 52, 120, 0.1);
  backdrop-filter: blur(8px);
}
[data-theme="dark"] .sf-she-home .she-stage-hint {
  background: rgba(20, 32, 59, 0.82);
  color: #C9D8F7;
  border-color: rgba(71, 102, 168, 0.8);
}
.sf-she-home .she-stage-bottom {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 12px;
  z-index: 8;
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: none;
}
.sf-she-home .she-stage-note {
  align-self: flex-start;
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.9);
  border: 1px solid rgba(197, 214, 245, 0.9);
  color: #34476B;
  font-size: 15px;
  box-shadow: 0 6px 18px rgba(11, 52, 120, 0.1);
}
[data-theme="dark"] .sf-she-home .she-stage-note {
  background: rgba(20, 32, 59, 0.9);
  color: #C9D8F7;
  border-color: rgba(71, 102, 168, 0.8);
}
.sf-she-home .she-stage-bubble {
  width: 100%;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid rgba(197, 214, 245, 0.95);
  box-shadow: 0 12px 28px rgba(11, 52, 120, 0.16);
  padding: 11px 14px;
  backdrop-filter: blur(10px);
}
[data-theme="dark"] .sf-she-home .she-stage-bubble {
  background: rgba(20, 32, 59, 0.94);
  border-color: rgba(71, 102, 168, 0.85);
}
.sf-she-home .she-stage-bubble[data-tone="welcome"] {
  background: #FFF6DC;
  border-color: #E7B95A;
}
[data-theme="dark"] .sf-she-home .she-stage-bubble[data-tone="welcome"] {
  background: #32270F;
  border-color: #7A5E22;
}
.sf-she-home .she-stage-bubble-text {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--she-ink);
}
.sf-she-home .she-stage-bubble-tag {
  margin: 4px 0 0;
  font-size: 15px;
  font-weight: 500;
  color: var(--she-ink-3);
}
.sf-she-home .she-stage-bubble[data-tone="welcome"] .she-stage-bubble-tag { color: var(--she-gold); }

/* —— 她的进化 / 经验学习 容器 —— */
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
@keyframes she-dust-float {
  0% { transform: translate3d(0, 12px, 0) scale(0.8); opacity: 0; }
  28% { opacity: 0.7; }
  60% { transform: translate3d(6px, -22px, 0) scale(1); opacity: 0.45; }
  100% { transform: translate3d(-4px, -50px, 0) scale(0.7); opacity: 0; }
}

@media (max-width: 1080px) {
  /* 窄屏下壳根不再充当横向滚动容器（顶栏溢出在壳内由 .sf-root 裁剪），防止 scrollIntoView 把整台审批台横向推偏 */
  .sf-root:has(.sf-she-home) { overflow: clip; }
  .sf-she-home {
    height: 100%;
    overflow: hidden;
    padding: 8px var(--sf-pad, 24px) 12px;
    gap: 8px;
  }
  .sf-she-home .she-evolution-panel { gap: 8px; }
  .sf-she-home .she-head { flex-wrap: nowrap; }
  .sf-she-home .she-tabs { flex: none; }
  .sf-she-home .she-head-note {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sf-she-home .she-subhead { flex-wrap: nowrap; }
  .sf-she-home .she-subhead-copy { flex: 1 1 auto; min-width: 0; }
  .sf-she-home .she-subhead-copy span { display: none; }
  .sf-she-home .she-subhead-actions { flex: none; }
  .sf-she-home .she-daily {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(396px, 1.3fr) minmax(120px, 1fr);
    overflow: hidden;
  }
  .sf-she-home .she-chat-head { padding: 12px 16px 10px; }
  .sf-she-home .she-chat-thread {
    min-height: 120px;
    padding: 12px 18px;
  }
  .sf-she-home .she-chat-empty {
    margin: 0 auto;
    gap: 8px;
  }
  .sf-she-home .she-chat-mark {
    width: 44px;
    height: 44px;
  }
  .sf-she-home .she-chat-compose-wrap { padding: 10px 14px 12px; }
  .sf-she-home .she-chat-compose-wrap > .she-actions:empty { display: none; }
  .sf-she-home .she-stage-frame { padding: 8px; }
  .sf-she-home .she-stage-frame .she-stage-card { height: 100%; width: auto; max-width: 100%; }
}
@media (max-width: 700px) {
  .sf-she-home .she-stage-frame .she-stage-card { width: 100%; height: auto; max-height: 100%; }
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
  .sf-she-home .she-stage-bg { transform: none !important; }
  .sf-she-home .she-dust-layer { display: none !important; }
}
.sf-she-home .she-stage-card[data-reduced-motion="true"] .she-stage-bg {
  transform: none !important;
  animation: none !important;
  transition: none !important;
}
.sf-she-home .she-stage-card[data-reduced-motion="true"] .she-dust-layer { display: none !important; }
`;
