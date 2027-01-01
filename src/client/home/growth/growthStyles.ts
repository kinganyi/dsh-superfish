/**
 * 「她的成长」奇观舞台样式（`src/client/home/growth/growthStyles.ts`）。
 *
 * 所有规则带 `.sf-growth` 前缀（弹窗面板也带 `sf-growth` 类以共享变量与规则）；
 * 零 CSS 颜色混合函数，所有可读字号 ≥15px，减弱动效下动画/过渡归零。
 */
import { SHE_TOKEN_CSS } from "../homeStyles.ts";

export const GROWTH_STYLES = `${SHE_TOKEN_CSS}
.sf-growth [hidden] { display: none !important; }
.sf-growth.growth-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--she-ink);
  font-size: 15px;
  line-height: 1.55;
}
.sf-growth .growth-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.sf-growth .growth-subtabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 14px;
  background: var(--she-subtle);
  border: 1px solid var(--she-border);
  flex-wrap: wrap;
}
.sf-growth .growth-subtab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 38px;
  padding: 6px 16px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--she-ink-2);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}
.sf-growth .growth-subtab:hover { background: var(--she-hover); color: var(--she-ink); }
.sf-growth .growth-subtab[aria-selected="true"] {
  background: var(--she-surface);
  color: var(--she-ink);
  box-shadow: inset 0 0 0 1px var(--she-border-strong), 0 4px 12px rgba(11, 52, 120, 0.1);
}
.sf-growth .growth-subtab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  left: 14px;
  right: 14px;
  bottom: 4px;
  height: 2px;
  border-radius: 2px;
  background: var(--she-gold-bright);
  transform-origin: left center;
  animation: growth-underline 0.24s ease;
}
.sf-growth .growth-subtab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--she-sel-soft);
  color: var(--she-accent);
  font-size: 15px;
  font-weight: 700;
  line-height: 1;
}
.sf-growth .growth-header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.sf-growth .growth-create-notice {
  font-size: 15px;
  color: var(--she-gold);
  background: var(--she-gold-soft);
  border: 1px solid var(--she-gold-line);
  border-radius: 999px;
  padding: 4px 12px;
  line-height: 1.5;
}
.sf-growth .growth-panel { min-height: 0; }

/* —— 通用按钮 / 链接 —— */
.sf-growth .growth-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 40px;
  padding: 8px 15px;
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
.sf-growth .growth-btn:hover:not(:disabled) { background: var(--she-hover); }
.sf-growth .growth-btn:active:not(:disabled) { transform: translateY(1px); }
.sf-growth .growth-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.sf-growth .growth-btn svg { display: block; flex: none; }
.sf-growth .growth-btn-primary {
  background: var(--she-btn);
  border-color: var(--she-btn);
  color: var(--she-btn-fg);
  box-shadow: 0 8px 18px rgba(11, 99, 246, 0.26);
}
.sf-growth .growth-btn-primary:hover:not(:disabled) {
  background: var(--she-btn-hover);
  border-color: var(--she-btn-hover);
}
.sf-growth .growth-btn-danger {
  background: var(--she-danger-solid);
  border-color: var(--she-danger-solid);
  color: var(--she-danger-fg);
}
.sf-growth .growth-btn-danger:hover:not(:disabled) { background: var(--she-danger-solid-hover); }
.sf-growth .growth-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--she-ink-2);
}
.sf-growth .growth-btn-ghost:hover:not(:disabled) { background: var(--she-hover); color: var(--she-ink); }
.sf-growth .growth-btn-sm { min-height: 34px; padding: 5px 11px; }
.sf-growth .growth-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  padding: 3px 2px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--she-accent);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
}
.sf-growth .growth-link-btn:hover { text-decoration: underline; }
.sf-growth button:focus-visible,
.sf-growth input:focus-visible,
.sf-growth textarea:focus-visible,
.sf-growth [tabindex]:focus-visible {
  outline: 2px solid var(--she-btn);
  outline-offset: 2px;
}

/* —— 舞台顶部工具行 —— */
.sf-growth .growth-stage {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: calc(100vh - 236px);
  min-height: 580px;
  max-height: 820px;
}
.sf-growth .growth-stage-top {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  flex: none;
}
.sf-growth .growth-pos {
  font-size: 15px;
  font-weight: 600;
  color: var(--she-ink-2);
  white-space: nowrap;
}
.sf-growth .growth-buckets {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 12px;
  background: var(--she-subtle);
  border: 1px solid var(--she-border);
  flex-wrap: wrap;
}
.sf-growth .growth-bucket {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 4px 11px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--she-ink-2);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
}
.sf-growth .growth-bucket:hover { background: var(--she-hover); color: var(--she-ink); }
.sf-growth .growth-bucket[aria-pressed="true"] {
  background: var(--she-surface);
  color: var(--she-ink);
  box-shadow: inset 0 0 0 1px var(--she-border-strong), 0 2px 8px rgba(11, 52, 120, 0.1);
}
.sf-growth .growth-bucket-count {
  font-size: 15px;
  font-weight: 700;
  color: var(--she-accent);
  background: var(--she-sel-soft);
  border-radius: 999px;
  padding: 0 6px;
  min-width: 20px;
  text-align: center;
  line-height: 20px;
}
.sf-growth .growth-stage-nav {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.sf-growth .growth-queue {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--she-border);
  border-radius: 12px;
  background: var(--she-surface);
  flex: none;
  max-height: 116px;
  overflow-y: auto;
}
.sf-growth .growth-queue-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  max-width: 420px;
  padding: 4px 10px;
  border-radius: 9px;
  border: 1px solid var(--she-hairline);
  background: var(--she-bg);
  color: var(--she-ink);
  font: inherit;
  font-size: 15px;
  text-align: left;
  cursor: pointer;
}
.sf-growth .growth-queue-item[aria-current="true"] {
  border-color: var(--she-accent);
  background: var(--she-sel-soft);
}
.sf-growth .growth-queue-kind { font-size: 15px; color: var(--she-ink-3); flex: none; }
.sf-growth .growth-queue-title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sf-growth .growth-queue-done { color: var(--she-green); font-weight: 600; flex: none; }
.sf-growth .growth-note {
  margin: 0;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 15px;
  font-weight: 500;
  flex: none;
}
.sf-growth .growth-note-warn {
  background: var(--she-gold-soft);
  color: var(--she-gold);
  border: 1px solid var(--she-gold-line);
}
.sf-growth .growth-note-muted {
  background: var(--she-subtle);
  color: var(--she-ink-2);
  border: 1px solid var(--she-hairline);
}
.sf-growth .growth-loading { padding: 40px 0; display: flex; justify-content: center; flex: none; }
.sf-growth .growth-error-panel {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 14px;
  background: var(--she-danger-soft);
  color: var(--she-danger);
  border: 1px solid var(--she-danger-line);
  font-size: 15px;
}
.sf-growth .growth-error-panel p { margin: 0; }
.sf-growth .growth-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 32px;
  padding: 28px 34px;
  border-radius: 24px;
  border: 1px solid var(--she-border);
  background: linear-gradient(135deg, var(--she-surface) 0%, var(--she-subtle) 100%);
  box-shadow: var(--she-shadow-soft);
}
.sf-growth .growth-empty-compact { padding: 24px; }
.sf-growth .growth-empty-art {
  position: relative;
  flex: none;
  width: 260px;
  height: 320px;
  border-radius: 20px;
  overflow: hidden;
  background: var(--she-gold-soft);
  border: 1px solid var(--she-border);
  box-shadow: var(--she-shadow-soft);
}
.sf-growth .growth-empty-she {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: 50% 16%;
  display: block;
}
.sf-growth .growth-empty-still {
  position: absolute;
  right: 10px;
  bottom: 10px;
  width: 96px;
  height: 70px;
  object-fit: cover;
  border-radius: 10px;
  border: 2px solid #FFFFFF;
  box-shadow: 0 6px 16px rgba(11, 52, 120, 0.2);
}
.sf-growth .growth-empty-copy {
  max-width: 430px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  align-items: flex-start;
}
.sf-growth .growth-empty-copy h2 {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  line-height: 1.3;
  color: var(--she-ink);
}
.sf-growth .growth-empty-copy p {
  margin: 0;
  font-size: 16px;
  line-height: 1.65;
  color: var(--she-ink-2);
}
.sf-growth .growth-empty-actions { display: flex; gap: 8px; flex-wrap: wrap; }

/* —— 三栏主舞台 —— */
.sf-growth .growth-grid {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 256px minmax(0, 1fr) 312px;
  gap: 12px;
}

/* ① 人格镜头带 */
.sf-growth .growth-persona {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  padding-right: 3px;
}
.sf-growth .growth-avatar-wrap {
  position: relative;
  flex: none;
  width: 100%;
  height: clamp(190px, 30vh, 264px);
  border-radius: 20px;
  overflow: hidden;
  background: radial-gradient(120% 100% at 50% 18%, var(--she-gold-soft) 0%, var(--she-subtle) 62%, var(--she-surface) 100%);
  border: 1px solid var(--she-border);
  box-shadow: var(--she-shadow-soft);
  animation: growth-lift 0.22s ease-out;
}
.sf-growth .growth-avatar {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: 50% 16%;
  display: block;
  z-index: 1;
}
.sf-growth .growth-avatar-smile { opacity: 0; transition: opacity 0.24s ease; }
.sf-growth .growth-avatar-smile[data-visible="true"] { opacity: 1; }
.sf-growth .growth-avatar-glow {
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
  background: radial-gradient(55% 38% at 50% 26%, rgba(255, 214, 120, 0.26) 0%, rgba(255, 214, 120, 0) 72%);
  animation: growth-glow 6s ease-in-out infinite;
}
.sf-growth .growth-persona-tags { display: flex; gap: 6px; flex-wrap: wrap; }
.sf-growth .growth-tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}
.sf-growth .growth-tag[data-tone="blue"] { background: var(--she-sel-soft); color: var(--she-accent); }
.sf-growth .growth-tag[data-tone="gold"],
.sf-growth .growth-tag[data-tone="warn"] { background: var(--she-gold-soft); color: var(--she-gold); }
.sf-growth .growth-tag[data-tone="danger"],
.sf-growth .growth-tag[data-tone="coral"] { background: var(--she-coral-soft); color: var(--she-coral); }
.sf-growth .growth-tag[data-tone="green"] { background: var(--she-green-soft); color: var(--she-green); }
.sf-growth .growth-tag[data-tone="neutral"] { background: var(--she-subtle); color: var(--she-ink-2); }
.sf-growth .growth-persona-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.38;
  color: var(--she-ink);
  overflow-wrap: anywhere;
}
.sf-growth .growth-persona-summary {
  margin: 0;
  font-size: 15px;
  line-height: 1.62;
  color: var(--she-ink-2);
  overflow-wrap: anywhere;
}
.sf-growth .growth-persona-source {
  margin: 0;
  font-size: 15px;
  line-height: 1.55;
  color: var(--she-ink-3);
  overflow-wrap: anywhere;
}

/* ② 新旧对照试放舞台 */
.sf-growth .growth-compare {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}
.sf-growth .growth-frames {
  flex: 0 0 auto;
  height: clamp(210px, 34vh, 312px);
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
  min-height: 0;
}
.sf-growth .growth-frames.growth-frames-tall {
  flex: 1 1 auto;
  height: auto;
  min-height: 0;
}
.sf-growth .growth-frame {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-radius: 16px;
  border: 1px solid var(--she-border);
  background: var(--she-surface);
  box-shadow: var(--she-shadow-soft);
  overflow: hidden;
}
.sf-growth .growth-frame-new { border-color: var(--she-border-strong); }
.sf-growth .growth-frame-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 13px 14px 8px;
  flex-wrap: wrap;
  flex: none;
}
.sf-growth .growth-frame-tag {
  font-size: 15px;
  font-weight: 700;
  color: var(--she-ink);
  letter-spacing: 0.01em;
}
.sf-growth .growth-frame-new .growth-frame-tag { color: var(--she-accent); }
.sf-growth .growth-frame-ver {
  font-size: 15px;
  font-weight: 600;
  color: var(--she-ink-2);
  background: var(--she-subtle);
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--she-hairline);
  line-height: 1.5;
}
.sf-growth .growth-frame-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-growth .growth-step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-growth .growth-step {
  display: flex;
  gap: 9px;
  padding: 8px 9px;
  border-radius: 10px;
  border-left: 3px solid transparent;
  background: var(--she-bg);
}
.sf-growth .growth-step[data-changed="true"] {
  border-left-color: var(--she-gold-bright);
  background: var(--she-gold-soft);
}
.sf-growth .growth-step-no {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--she-surface);
  border: 1px solid var(--she-border);
  color: var(--she-accent);
  font-size: 15px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}
.sf-growth .growth-step-content { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.sf-growth .growth-step-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--she-ink);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.sf-growth .growth-step-text {
  margin: 0;
  font-size: 15px;
  color: var(--she-ink-2);
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sf-growth .growth-step-accept {
  margin: 0;
  font-size: 15px;
  color: var(--she-ink-3);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.sf-growth .growth-body-text {
  margin: 0;
  font-size: 15px;
  line-height: 1.65;
  color: var(--she-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sf-growth .growth-rule-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.45;
  color: var(--she-ink);
  overflow-wrap: anywhere;
}
.sf-growth .growth-rule-empty { margin: 0; font-size: 16px; font-weight: 700; color: var(--she-ink-2); }
.sf-growth .growth-fallback-note,
.sf-growth .growth-why {
  margin: 0;
  font-size: 15px;
  line-height: 1.5;
  color: var(--she-gold);
  background: var(--she-gold-soft);
  border: 1px solid var(--she-gold-line);
  border-radius: 8px;
  padding: 4px 8px;
}
.sf-growth .growth-muted { margin: 0; font-size: 15px; line-height: 1.55; color: var(--she-ink-3); }
.sf-growth .growth-type-note {
  margin: 0;
  flex: none;
  padding: 6px 10px;
  border-radius: 10px;
  background: var(--she-gold-soft);
  color: var(--she-gold);
  border: 1px solid var(--she-gold-line);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
}
.sf-growth .growth-proposal-text {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--she-surface);
  border: 1px solid var(--she-border);
  max-height: 150px;
  overflow-y: auto;
}
.sf-growth .growth-linked-ref {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 12px;
  border-radius: 12px;
  background: var(--she-bg);
  border: 1px dashed var(--she-border-strong);
}
.sf-growth .growth-linked-ref-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 15px;
  color: var(--she-ink);
}
.sf-growth .growth-linked-steps { font-size: 15px; color: var(--she-ink-2); }
.sf-growth .growth-linked-steps summary {
  cursor: pointer;
  font-size: 15px;
  font-weight: 600;
  color: var(--she-accent);
  margin-bottom: 6px;
}
.sf-growth .growth-prov-expand { margin-top: 6px; font-size: 15px; }
.sf-growth .growth-prov-expand summary {
  cursor: pointer;
  font-size: 15px;
  font-weight: 600;
  color: var(--she-accent);
}
.sf-growth .growth-prov-expand p { margin: 6px 0 0; }
.sf-growth .growth-mono { font-size: 15px; color: var(--she-ink-3); }
.sf-growth .growth-alert {
  margin: 0;
  font-size: 15px;
  line-height: 1.5;
  color: var(--she-danger);
  background: var(--she-danger-soft);
  border: 1px solid var(--she-danger-line);
  border-radius: 10px;
  padding: 8px 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sf-growth .growth-notice {
  margin: 0;
  font-size: 15px;
  line-height: 1.5;
  color: var(--she-gold);
  background: var(--she-gold-soft);
  border: 1px solid var(--she-gold-line);
  border-radius: 10px;
  padding: 8px 10px;
}
.sf-growth .growth-approval-paper {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 20px 22px;
  border-radius: 18px;
  border: 1px solid var(--she-border);
  background: var(--she-surface);
  box-shadow: var(--she-shadow-soft);
}
.sf-growth .growth-approval-paper h3 {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.4;
  color: var(--she-ink);
}
.sf-growth .growth-approval-note {
  margin: 0;
  font-size: 16px;
  line-height: 1.65;
  color: var(--she-ink);
}
.sf-growth .growth-kv { margin: 0; display: flex; flex-direction: column; gap: 6px; }
.sf-growth .growth-kv > div { display: flex; gap: 10px; font-size: 15px; line-height: 1.55; }
.sf-growth .growth-kv dt { flex: none; width: 84px; color: var(--she-ink-3); margin: 0; }
.sf-growth .growth-kv dd { margin: 0; color: var(--she-ink); overflow-wrap: anywhere; word-break: break-word; }

/* 当场出题考她 */
.sf-growth .growth-cases {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 3px;
}
.sf-growth .growth-cases-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  flex: none;
}
.sf-growth .growth-cases-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--she-ink);
}
.sf-growth .growth-cases-note { font-size: 15px; color: var(--she-ink-3); }
.sf-growth .growth-toolkit-function {
  margin: 0;
  flex: none;
  font-size: 15px;
  line-height: 1.55;
  color: var(--she-ink-2);
}
.sf-growth .growth-recovery-error { flex: none; }
.sf-growth .growth-case-strip { display: flex; flex-wrap: wrap; gap: 6px; flex: none; }
.sf-growth .growth-case-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  max-width: 100%;
  padding: 4px 11px;
  border-radius: 999px;
  border: 1px solid var(--she-border);
  background: var(--she-surface);
  color: var(--she-ink);
  font: inherit;
  font-size: 15px;
  cursor: pointer;
}
.sf-growth .growth-case-chip:hover { border-color: var(--she-border-strong); background: var(--she-hover); }
.sf-growth .growth-case-chip[aria-pressed="true"] {
  border-color: var(--she-accent);
  background: var(--she-sel-soft);
  box-shadow: inset 0 0 0 1px var(--she-accent);
  font-weight: 600;
}
.sf-growth .growth-case-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--she-accent);
}
.sf-growth .growth-case-dot[data-kind="golden"] { background: var(--she-green); }
.sf-growth .growth-case-dot[data-kind="negative"] { background: var(--she-coral); }
.sf-growth .growth-case-dot[data-kind="regression"] { background: var(--she-gold-bright); }
.sf-growth .growth-case-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 220px;
}
.sf-growth .growth-case-kind { font-size: 15px; color: var(--she-ink-3); flex: none; }
.sf-growth .growth-case-detail {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--she-bg);
  border: 1px solid var(--she-hairline);
  flex: none;
}
.sf-growth .growth-case-detail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 16px;
  color: var(--she-ink);
}
.sf-growth .growth-case-line {
  margin: 0;
  font-size: 15px;
  line-height: 1.6;
  color: var(--she-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sf-growth .growth-kv-label { font-weight: 700; color: var(--she-ink-2); }
.sf-growth .growth-case-source {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--she-gold);
}
.sf-growth .growth-case-observed {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-top: 5px;
  border-top: 1px dashed var(--she-hairline);
}
.sf-growth .growth-case-observed p {
  margin: 0;
  font-size: 15px;
  line-height: 1.55;
  color: var(--she-ink-2);
}
.sf-growth .growth-cases-none { flex: none; padding-top: 2px; }
.sf-growth .growth-ask-row { display: flex; gap: 8px; flex: none; }
.sf-growth .growth-ask-form,
.sf-growth .growth-outcome-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--she-surface);
  border: 1px solid var(--she-border);
  flex: none;
}
.sf-growth .growth-ask-kinds,
.sf-growth .growth-outcome-revs { display: flex; gap: 6px; flex-wrap: wrap; }
.sf-growth .growth-kind-btn {
  min-height: 32px;
  padding: 5px 11px;
  border-radius: 9px;
  border: 1px solid var(--she-border);
  background: var(--she-bg);
  color: var(--she-ink-2);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
}
.sf-growth .growth-kind-btn:hover { border-color: var(--she-border-strong); }
.sf-growth .growth-kind-btn[aria-pressed="true"] {
  background: var(--she-btn);
  border-color: var(--she-btn);
  color: var(--she-btn-fg);
}
.sf-growth .growth-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 15px;
  font-weight: 600;
  color: var(--she-ink-2);
}
.sf-growth .growth-field .sf-ui-input,
.sf-growth .growth-field .sf-ui-textarea,
.sf-growth .growth-ask-form .sf-ui-input,
.sf-growth .growth-ask-form .sf-ui-textarea,
.sf-growth .growth-outcome-form .sf-ui-input,
.sf-growth .growth-reject-confirm .sf-ui-input {
  width: 100%;
  min-height: 38px;
  padding: 8px 11px;
  border-radius: 10px;
  border: 1px solid var(--she-border-strong);
  background: var(--she-surface);
  color: var(--she-ink);
  font-family: inherit;
  font-size: 15px;
  line-height: 1.5;
}
.sf-growth .growth-field .sf-ui-input::placeholder,
.sf-growth .growth-field .sf-ui-textarea::placeholder,
.sf-growth .growth-ask-form .sf-ui-textarea::placeholder,
.sf-growth .growth-outcome-form .sf-ui-input::placeholder {
  color: var(--she-ink-3);
  opacity: 1;
}
.sf-growth .growth-ask-actions { display: flex; gap: 8px; }

/* ③ 对账小卡 */
.sf-growth .growth-ledger {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  padding-right: 3px;
}
.sf-growth .growth-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 16px;
  border: 1px solid var(--she-border);
  background: var(--she-bg);
  flex: none;
}
.sf-growth .growth-card h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--she-ink);
}
.sf-growth .growth-degrade-band {
  flex: none;
  padding: 9px 12px;
  border-radius: 12px;
  background: var(--she-danger-soft);
  color: var(--she-danger);
  border: 1px solid var(--she-danger-line);
  font-size: 15px;
  font-weight: 700;
  line-height: 1.5;
}
.sf-growth .growth-diff-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 15px;
  line-height: 1.55;
  color: var(--she-ink);
}
.sf-growth .growth-evidence-line {
  margin: 0;
  font-size: 15px;
  line-height: 1.55;
  color: var(--she-ink-2);
}
.sf-growth .growth-failures { font-size: 15px; color: var(--she-ink-2); }
.sf-growth .growth-failures summary { cursor: pointer; font-weight: 600; color: var(--she-accent); }
.sf-growth .growth-failures ul {
  margin: 6px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 15px;
  line-height: 1.55;
}
.sf-growth .growth-score-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.sf-growth .growth-score-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 10px;
  background: var(--she-surface);
  border: 1px solid var(--she-hairline);
  font-size: 15px;
}
.sf-growth .growth-score-label { flex: 1 1 auto; font-weight: 600; color: var(--she-ink); }
.sf-growth .growth-score-values {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--she-ink-2);
  white-space: nowrap;
}
.sf-growth .growth-score-values b { font-weight: 700; color: var(--she-ink); }
.sf-growth .growth-score-dir {
  flex: none;
  font-size: 15px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--she-subtle);
  color: var(--she-ink-3);
}
.sf-growth .growth-score-row[data-direction="better"] .growth-score-dir {
  background: var(--she-green-soft);
  color: var(--she-green);
}
.sf-growth .growth-score-row[data-direction="worse"] .growth-score-dir {
  background: var(--she-danger-soft);
  color: var(--she-danger);
}

/* ④ 底部决策坞 */
.sf-growth .growth-dock {
  flex: none;
  min-height: 68px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-radius: 16px;
  border: 1px solid var(--she-border);
  background: var(--she-surface);
  box-shadow: 0 -6px 22px rgba(11, 52, 120, 0.08);
  position: sticky;
  bottom: 0;
  z-index: 6;
}
.sf-growth .growth-dock-info {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  margin-right: auto;
  font-size: 15px;
  color: var(--she-ink-2);
}
.sf-growth .growth-dock-info strong { color: var(--she-ink); font-weight: 700; }
.sf-growth .growth-dock-hint { font-size: 15px; color: var(--she-ink-3); }
.sf-growth .growth-risk-ack {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 15px;
  font-weight: 600;
  color: var(--she-danger);
  background: var(--she-danger-soft);
  border: 1px solid var(--she-danger-line);
  border-radius: 10px;
  padding: 5px 10px;
  cursor: pointer;
}
.sf-growth .growth-risk-ack input { width: 16px; height: 16px; accent-color: var(--she-danger-solid); flex: none; }
.sf-growth .growth-reject-confirm {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  width: 100%;
  font-size: 15px;
  color: var(--she-ink);
}
.sf-growth .growth-reject-confirm input { min-width: 180px; flex: 1 1 160px; }
.sf-growth .growth-dock-result { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; width: 100%; }
.sf-growth .growth-result-chip {
  display: inline-flex;
  align-items: center;
  padding: 4px 12px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 700;
  white-space: nowrap;
  background: var(--she-green-soft);
  color: var(--she-green);
}
.sf-growth .growth-result-chip[data-result="rejected"],
.sf-growth .growth-result-chip[data-result="approval-rejected"] {
  background: var(--she-subtle);
  color: var(--she-ink-2);
}
.sf-growth .growth-result-chip[data-result="snoozed"] {
  background: var(--she-gold-soft);
  color: var(--she-gold);
}
.sf-growth .growth-result-detail {
  font-size: 15px;
  color: var(--she-ink-2);
  flex: 1 1 200px;
  min-width: 0;
}
.sf-growth .growth-dock-next { margin-left: auto; }
.sf-growth .growth-dock-error {
  flex: 1 0 100%;
  margin: 0;
  font-size: 15px;
  color: var(--she-danger);
  background: var(--she-danger-soft);
  border: 1px solid var(--she-danger-line);
  border-radius: 10px;
  padding: 6px 10px;
}
.sf-growth .growth-dock-notice {
  flex: 1 0 100%;
  margin: 0;
  font-size: 15px;
  color: var(--she-gold);
  background: var(--she-gold-soft);
  border: 1px solid var(--she-gold-line);
  border-radius: 10px;
  padding: 6px 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 侧舱内容 */
.sf-growth .growth-panel-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-size: 15px;
  color: var(--she-ink);
}
.sf-growth .growth-panel-section { display: flex; flex-direction: column; gap: 8px; }
.sf-growth .growth-panel-section h3 {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  color: var(--she-ink);
}
.sf-growth .growth-prov-list { display: flex; flex-direction: column; gap: 8px; }
.sf-growth .growth-prov-quote {
  margin: 0;
  padding: 10px 12px;
  border-left: 3px solid var(--she-gold-bright);
  background: var(--she-bg);
  border-radius: 0 10px 10px 0;
}
.sf-growth .growth-prov-quote p {
  margin: 0;
  font-size: 15px;
  line-height: 1.65;
  color: var(--she-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sf-growth .growth-prov-quote footer {
  margin-top: 6px;
  font-size: 15px;
  color: var(--she-ink-3);
}

/* 新建经验弹窗（面板带 sf-growth 类，共享变量与规则） */
.sf-growth .growth-compose {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 15px;
}
.sf-growth .growth-compose-label { font-size: 15px; font-weight: 700; color: var(--she-ink-2); }
.sf-growth .growth-kinds { display: flex; gap: 6px; flex-wrap: wrap; }
.sf-growth .growth-dialog-foot { display: flex; justify-content: flex-end; gap: 10px; }

@keyframes growth-underline {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}
@keyframes growth-lift {
  0% { transform: translateY(4px); }
  55% { transform: translateY(-2px); }
  100% { transform: translateY(0); }
}
@keyframes growth-glow {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@media (max-width: 1240px) {
  .sf-growth .growth-grid { grid-template-columns: 220px minmax(0, 1fr) 284px; gap: 10px; }
}
@media (max-width: 1040px) {
  .sf-growth .growth-stage { height: auto; max-height: none; }
  .sf-growth .growth-grid { display: flex; flex-direction: column; }
  .sf-growth .growth-persona { overflow-y: visible; }
  .sf-growth .growth-avatar-wrap { height: 220px; max-width: 300px; }
  .sf-growth .growth-frames { height: 300px; }
  .sf-growth .growth-compare,
  .sf-growth .growth-ledger { overflow-y: visible; }
  .sf-growth .growth-cases { overflow-y: visible; }
}
@media (prefers-reduced-motion: reduce) {
  .sf-growth *,
  .sf-growth *::before,
  .sf-growth *::after {
    transition: none !important;
    animation: none !important;
  }
}
`;
