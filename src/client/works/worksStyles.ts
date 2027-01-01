/**
 * 作品页样式（`worksStyles.ts`）。全部作用域在 `.sfw-` 前缀内。
 *
 * - 色板严格取契约 15「晴海高饱和」精确 hex：明亮浅底 + 高饱和主蓝 + 珊瑚/暖金/翠绿/星紫点缀；
 *   暗色在 `[data-theme="dark"] .sfw-root` 下切换。
 * - 全部用户可读文字 >= 15px；按钮/图标用 inline-flex 居中，图标 `display:block; flex:none`。
 * - 禁用 CSS 运行时混色函数；透明软底直接写 rgba 或 hex。
 * - ref-count 注入 `<style data-sf-works-styles="v1">`，多实例共存、卸载时释放。
 */
import { useEffect } from 'react';

export const WORKS_STYLE_ATTR = 'data-sf-works-styles';
export const WORKS_STYLE_VERSION = 'v1';
export const WORKS_STYLE_SELECTOR = 'style[data-sf-works-styles="v1"]';

interface StyleRecord {
  count: number;
  el: HTMLStyleElement;
  owned: boolean;
}

const records = new Map<Document, StyleRecord>();

export function acquireWorksStyles(doc?: Document): void {
  const target = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!target) return;
  const current = records.get(target);
  if (current) {
    current.count += 1;
    if (!current.el.isConnected) (target.head ?? target.documentElement).appendChild(current.el);
    return;
  }
  const preexisting = target.querySelector<HTMLStyleElement>(WORKS_STYLE_SELECTOR);
  const el = preexisting ?? target.createElement('style');
  el.setAttribute(WORKS_STYLE_ATTR, WORKS_STYLE_VERSION);
  el.textContent = WORKS_STYLES_CSS;
  if (!preexisting) (target.head ?? target.documentElement).appendChild(el);
  records.set(target, { count: 1, el, owned: !preexisting });
}

export function releaseWorksStyles(doc?: Document): void {
  const target = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!target) return;
  const current = records.get(target);
  if (!current) return;
  current.count -= 1;
  if (current.count <= 0) {
    records.delete(target);
    if (current.owned && current.el.isConnected) current.el.remove();
  }
}

export function useWorksStyles(): void {
  useEffect(() => {
    const doc = typeof document !== 'undefined' ? document : undefined;
    acquireWorksStyles(doc);
    return () => releaseWorksStyles(doc);
  }, []);
}

export const WORKS_STYLES_CSS = `
.sfw-root {
  --sfw-bg: #F3F7FF;
  --sfw-surface: #FFFFFF;
  --sfw-subtle: #EAF1FF;
  --sfw-hover: #E0ECFF;
  --sfw-well: #F5F8FF;
  --sfw-code: #EEF4FF;
  --sfw-border: #B7CCF2;
  --sfw-hairline: #DCE8FB;
  --sfw-border-strong: #7FA3E8;
  --sfw-ink: #101B33;
  --sfw-ink2: #34476B;
  --sfw-ink3: #4E628A;
  --sfw-accent: #0956D6;
  --sfw-accent-soft: #E6F0FF;
  --sfw-primary: #0B63F6;
  --sfw-primary-hover: #004FDB;
  --sfw-on-primary: #FFFFFF;
  --sfw-danger: #B42318;
  --sfw-danger-soft: #FEECEB;
  --sfw-danger-border: #FDA29B;
  --sfw-ok: #067A4F;
  --sfw-ok-soft: #E4FBF1;
  --sfw-ok-border: #7CE3B8;
  --sfw-warn: #9A5B00;
  --sfw-warn-soft: #FFF6DC;
  --sfw-warn-border: #FCD77F;
  --sfw-coral: #C83714;
  --sfw-coral-soft: #FFF0EA;
  --sfw-coral-border: #FF6B4A;
  --sfw-purple: #5B34D6;
  --sfw-purple-soft: #F0EBFF;
  --sfw-purple-border: #8B6BFF;
  --sfw-cyan: #0B6E83;
  --sfw-cyan-soft: #E0F8FC;
  --sfw-cyan-border: #06B6D4;
  --sfw-green: #067A4F;
  --sfw-green-soft: #E4FBF1;
  --sfw-green-border: #10B981;
  --sfw-shadow: 0 2px 10px rgba(16, 27, 51, 0.06), 0 1px 2px rgba(16, 27, 51, 0.05);
  --sfw-shadow-strong: 0 10px 28px rgba(16, 27, 51, 0.12);
  --sfw-overlay: rgba(11, 99, 246, 0.18);
  --sfw-video-bg: #E8F0FC;
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--sfw-bg);
  color: var(--sfw-ink);
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif);
  font-size: 15px;
  line-height: 22px;
}
[data-theme="dark"] .sfw-root,
.sfw-root[data-theme="dark"] {
  --sfw-bg: #0B1326;
  --sfw-surface: #14203B;
  --sfw-subtle: #0F1930;
  --sfw-hover: #1C2D52;
  --sfw-well: #0F1930;
  --sfw-code: #0F1930;
  --sfw-border: #2D4370;
  --sfw-hairline: #1E315A;
  --sfw-border-strong: #4766A8;
  --sfw-ink: #F4F8FF;
  --sfw-ink2: #C9D8F7;
  --sfw-ink3: #A3BBEB;
  --sfw-accent: #5BA0FF;
  --sfw-accent-soft: rgba(91, 160, 255, 0.14);
  --sfw-primary: #1E6BFF;
  --sfw-primary-hover: #1A5CE0;
  --sfw-on-primary: #FFFFFF;
  --sfw-danger: #FF7A6B;
  --sfw-danger-soft: rgba(255, 90, 80, 0.18);
  --sfw-danger-border: rgba(255, 122, 107, 0.55);
  --sfw-ok: #34D399;
  --sfw-ok-soft: rgba(16, 185, 129, 0.16);
  --sfw-ok-border: rgba(52, 211, 153, 0.45);
  --sfw-warn: #FFCC4D;
  --sfw-warn-soft: rgba(255, 176, 32, 0.16);
  --sfw-warn-border: rgba(255, 204, 77, 0.45);
  --sfw-coral: #FF8A70;
  --sfw-coral-soft: rgba(255, 107, 74, 0.16);
  --sfw-coral-border: rgba(255, 138, 112, 0.55);
  --sfw-purple: #B79CFF;
  --sfw-purple-soft: rgba(139, 107, 255, 0.2);
  --sfw-purple-border: rgba(183, 156, 255, 0.55);
  --sfw-cyan: #38D9F5;
  --sfw-cyan-soft: rgba(6, 182, 212, 0.16);
  --sfw-cyan-border: rgba(56, 217, 245, 0.5);
  --sfw-green: #34D399;
  --sfw-green-soft: rgba(16, 185, 129, 0.16);
  --sfw-green-border: rgba(52, 211, 153, 0.5);
  --sfw-shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
  --sfw-shadow-strong: 0 12px 32px rgba(0, 0, 0, 0.45);
  --sfw-overlay: rgba(91, 160, 255, 0.24);
  --sfw-video-bg: #0F1930;
}
.sfw-root *,
.sfw-root *::before,
.sfw-root *::after { box-sizing: border-box; }
.sfw-root h2,
.sfw-root h3,
.sfw-root h4,
.sfw-root p,
.sfw-root ul,
.sfw-root ol,
.sfw-root dl,
.sfw-root dd,
.sfw-root dt,
.sfw-root blockquote { margin: 0; padding: 0; }
.sfw-root ul { list-style: none; }
.sfw-root button,
.sfw-root select,
.sfw-root input,
.sfw-root textarea { font-family: inherit; }
.sfw-root svg { display: block; flex: none; }
.sfw-root-inactive { display: none !important; }

/* Portal dialog scope: map local --sfw-* vars onto host --sf-* tokens (SfDialog sets palette inline). */
.sfw-dialog-scope {
  --sfw-bg: var(--sf-bg, #F3F7FF);
  --sfw-surface: var(--sf-surface, #FFFFFF);
  --sfw-subtle: var(--sf-surface-subtle, #EAF1FF);
  --sfw-hover: var(--sf-surface-hover, #E0ECFF);
  --sfw-well: var(--sf-surface-well, #F5F8FF);
  --sfw-code: var(--sf-code-well, #EEF4FF);
  --sfw-border: var(--sf-border, #B7CCF2);
  --sfw-hairline: var(--sf-hairline, #DCE8FB);
  --sfw-border-strong: var(--sf-border-strong, #7FA3E8);
  --sfw-ink: var(--sf-ink, #101B33);
  --sfw-ink2: var(--sf-ink-2, #34476B);
  --sfw-ink3: var(--sf-ink-3, #4E628A);
  --sfw-accent: var(--sf-accent, #0956D6);
  --sfw-accent-soft: var(--sf-accent-soft, #E6F0FF);
  --sfw-primary: var(--sf-btn-primary-bg, #0B63F6);
  --sfw-primary-hover: var(--sf-btn-primary-hover-bg, #004FDB);
  --sfw-on-primary: var(--sf-btn-primary-fg, #FFFFFF);
  --sfw-danger: var(--sf-danger, #B42318);
  --sfw-danger-soft: var(--sf-danger-soft, #FEECEB);
  --sfw-danger-border: var(--sf-danger-border, #FDA29B);
  --sfw-ok: var(--sf-ok, #067A4F);
  --sfw-ok-soft: var(--sf-ok-soft, #E4FBF1);
  --sfw-ok-border: var(--sf-ok-border, #7CE3B8);
  --sfw-warn: var(--sf-warn, #9A5B00);
  --sfw-warn-soft: var(--sf-warn-soft, #FFF6DC);
  --sfw-warn-border: var(--sf-warn-border, #FCD77F);
  --sfw-shadow: var(--sf-shadow-sm, 0 2px 10px rgba(16, 27, 51, 0.06));
  --sfw-shadow-strong: var(--sf-shadow-md, 0 10px 28px rgba(16, 27, 51, 0.12));
  color: var(--sfw-ink);
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif);
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
}
.sfw-dialog-scope,
.sfw-dialog-scope *,
.sfw-dialog-scope *::before,
.sfw-dialog-scope *::after { box-sizing: border-box; }
.sfw-dialog-scope p { margin: 0; padding: 0; }
.sfw-dialog-scope button,
.sfw-dialog-scope select,
.sfw-dialog-scope textarea { font-family: inherit; }
.sfw-dialog-scope svg { display: block; flex: none; }
.sfw-dialog-scope .sfw-btn,
.sfw-dialog-scope .sfw-textarea { font-size: var(--sf-font-body, 15px); }

/* ------------------------------------------------------------------------------------------ */
/* Layout                                                                                     */
/* ------------------------------------------------------------------------------------------ */
.sfw-body { flex: 1 1 auto; min-height: 0; padding-top: 0; margin-top: 0; display: flex; flex-direction: column; overflow: hidden; }
.sfw-workspace {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 336px minmax(0, 1fr);
  gap: 14px;
  padding: 14px 24px 16px;
  overflow: hidden;
}
.sfw-side { min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 4px; }
.sfw-side-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 2px 2px 4px; }
.sfw-side-title { font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sfw-ink); }
.sfw-side-count { font-size: 15px; line-height: 22px; color: var(--sfw-ink2); }
.sfw-work-item {
  appearance: none;
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 5px;
  padding: 10px 12px 10px 14px;
  border-radius: 12px;
  border: 1px solid var(--sfw-hairline);
  border-left: 3px solid transparent;
  background: var(--sfw-surface);
  color: var(--sfw-ink);
  text-align: left;
  cursor: pointer;
  font-size: 15px;
  line-height: 22px;
  transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
}
.sfw-work-item:hover { background: var(--sfw-subtle); border-color: var(--sfw-border); border-left-color: var(--sfw-border-strong); }
.sfw-work-item[data-active="true"] {
  background: var(--sfw-accent-soft);
  border-color: var(--sfw-primary);
  border-left-color: var(--sfw-primary);
  box-shadow: var(--sfw-shadow);
}
.sfw-work-item:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 1px; }
.sfw-work-item-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfw-work-item-title { font-size: 16px; line-height: 23px; font-weight: 700; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-work-item-meta { font-size: 15px; line-height: 21px; color: var(--sfw-ink2); overflow-wrap: anywhere; }
.sfw-work-item-foot { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 15px; line-height: 21px; color: var(--sfw-ink3); }

.sfw-main { min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 4px; }
.sfw-context-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-context-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  color: var(--sfw-ink2);
  font-size: 15px;
  line-height: 21px;
  max-width: 100%;
  overflow-wrap: anywhere;
}

/* ------------------------------------------------------------------------------------------ */
/* Buttons / chips / inputs                                                                    */
/* ------------------------------------------------------------------------------------------ */
.sfw-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  line-height: 1.2;
  min-height: 36px;
  padding: 7px 14px;
  border-radius: 10px;
  border: 1px solid var(--sfw-border);
  background: var(--sfw-surface);
  color: var(--sfw-ink);
  font-family: inherit;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
  white-space: nowrap;
  vertical-align: middle;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.sfw-btn svg { display: block; flex: none; }
.sfw-btn-label { display: inline-flex; align-items: center; line-height: 1.2; }
.sfw-btn-sm { min-height: 32px; padding: 5px 11px; border-radius: 9px; }
.sfw-btn-primary { background: var(--sfw-primary); color: var(--sfw-on-primary); border-color: var(--sfw-primary); }
.sfw-btn-primary:hover:not(:disabled) { background: var(--sfw-primary-hover); border-color: var(--sfw-primary-hover); }
.sfw-btn-secondary { background: var(--sfw-surface); color: var(--sfw-ink); border-color: var(--sfw-border); }
.sfw-btn-secondary:hover:not(:disabled) { background: var(--sfw-hover); border-color: var(--sfw-border-strong); }
.sfw-btn-ghost { background: transparent; color: var(--sfw-accent); border-color: transparent; }
.sfw-btn-ghost:hover:not(:disabled) { background: var(--sfw-accent-soft); }
.sfw-btn-soft { background: var(--sfw-accent-soft); color: var(--sfw-accent); border-color: var(--sfw-border); }
.sfw-btn-soft:hover:not(:disabled) { background: var(--sfw-hover); border-color: var(--sfw-border-strong); color: var(--sfw-accent); }
.sfw-btn-danger { background: var(--sfw-danger-soft); color: var(--sfw-danger); border-color: var(--sfw-danger-border); }
.sfw-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sfw-btn:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 2px; }
.sfw-spinner {
  width: 16px;
  height: 16px;
  flex: none;
  display: inline-block;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-right-color: transparent;
  animation: sfw-spin 700ms linear infinite;
}
@keyframes sfw-spin { to { transform: rotate(360deg); } }

.sfw-chip-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  line-height: 1.2;
  min-height: 32px;
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid var(--sfw-border);
  background: var(--sfw-surface);
  color: var(--sfw-ink2);
  font-family: inherit;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.sfw-chip-btn svg { display: block; flex: none; }
.sfw-chip-btn:hover:not(:disabled) { background: var(--sfw-hover); color: var(--sfw-ink); }
.sfw-chip-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sfw-chip-btn[data-active="true"],
.sfw-chip-btn[aria-pressed="true"],
.sfw-chip-btn[aria-selected="true"] {
  background: var(--sfw-accent-soft);
  color: var(--sfw-accent);
  border-color: var(--sfw-primary);
  box-shadow: inset 0 0 0 1px var(--sfw-primary);
}
.sfw-chip-btn:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 2px; }

.sfw-input,
.sfw-select,
.sfw-textarea {
  font-family: inherit;
  font-size: 15px;
  line-height: 1.5;
  color: var(--sfw-ink);
  background: var(--sfw-surface);
  border: 1px solid var(--sfw-border);
  border-radius: 10px;
  padding: 7px 10px;
  min-height: 36px;
}
.sfw-select { padding-right: 22px; cursor: pointer; max-width: 100%; }
.sfw-textarea { width: 100%; min-height: 78px; resize: vertical; display: block; }
.sfw-input:focus,
.sfw-select:focus,
.sfw-textarea:focus { outline: 2px solid var(--sfw-primary); outline-offset: 1px; border-color: var(--sfw-primary); }

/* ------------------------------------------------------------------------------------------ */
/* Center states: loading / error / empty / demo                                               */
/* ------------------------------------------------------------------------------------------ */
.sfw-center { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 20px 24px 24px; display: flex; flex-direction: column; align-items: center; gap: 14px; }
.sfw-empty-card {
  width: min(680px, 100%);
  margin: 24px auto 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 30px 28px 28px;
  border-radius: 18px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  box-shadow: var(--sfw-shadow);
  text-align: center;
}
.sfw-empty-icon {
  width: 64px;
  height: 64px;
  border-radius: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sfw-accent-soft);
  color: var(--sfw-accent);
  border: 1px solid var(--sfw-primary);
}
.sfw-empty-card h2 { font-size: 20px; line-height: 28px; font-weight: 700; color: var(--sfw-ink); }
.sfw-empty-card p { font-size: 15px; line-height: 24px; color: var(--sfw-ink2); max-width: 520px; }
.sfw-empty-actions { display: flex; flex-direction: column; align-items: center; gap: 10px; margin-top: 6px; width: 100%; }
.sfw-hint { font-size: 15px; line-height: 22px; color: var(--sfw-warn); }

.sfw-loading-card {
  width: min(560px, 100%);
  margin: 20px auto 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 22px 24px;
  border-radius: 16px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  box-shadow: var(--sfw-shadow);
}
.sfw-center > .sfw-loading-card.sf-loading {
  width: min(560px, 100%);
  max-width: min(560px, 100%);
  margin: 24px auto 0;
  padding: 28px 24px 26px;
  border-radius: 18px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  box-shadow: var(--sfw-shadow);
}
.sfw-main > .sfw-loading-card.sf-loading {
  width: 100%;
  max-width: 100%;
  margin: 4px 0 0;
  padding: 26px 22px 24px;
  border-radius: 16px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  box-shadow: var(--sfw-shadow);
}

.sfw-error-panel {
  width: min(720px, 100%);
  margin: 20px auto 0;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 16px 18px;
  border-radius: 14px;
  border: 1px solid var(--sfw-danger-border);
  background: var(--sfw-danger-soft);
  color: var(--sfw-danger);
  box-shadow: var(--sfw-shadow);
}
.sfw-error-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.sfw-error-title { font-size: 16px; line-height: 24px; font-weight: 700; }
.sfw-error-text { font-size: 15px; line-height: 23px; overflow-wrap: anywhere; }
.sfw-error-actions { display: inline-flex; align-items: center; gap: 8px; flex: none; }

.sfw-demo { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px 24px 20px; display: flex; flex-direction: column; gap: 12px; }
.sfw-demo-inner { width: min(1180px, 100%); margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
.sfw-demo-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 11px 14px;
  border-radius: 14px;
  border: 2px solid var(--sfw-coral-border);
  background: var(--sfw-coral-soft);
  color: var(--sfw-coral);
  font-size: 15px;
  line-height: 23px;
  font-weight: 600;
  box-shadow: var(--sfw-shadow);
}
.sfw-demo-banner-text { flex: 1 1 320px; min-width: 0; overflow-wrap: anywhere; }
.sfw-demo-tabs { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-demo-tabs-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfw-ink2); margin-right: 2px; }

/* ------------------------------------------------------------------------------------------ */
/* Notice + kind badges + status tags                                                          */
/* ------------------------------------------------------------------------------------------ */
.sfw-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--sfw-warn-border);
  background: var(--sfw-warn-soft);
  color: var(--sfw-warn);
  font-size: 15px;
  line-height: 23px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.sfw-notice > span { min-width: 0; flex: 1; }
.sfw-notice-ok { border-color: var(--sfw-ok-border); background: var(--sfw-ok-soft); color: var(--sfw-ok); }

.sfw-kind-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 24px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 20px;
  font-weight: 700;
  white-space: nowrap;
  border: 1px solid transparent;
}
.sfw-kind-image { background: var(--sfw-cyan-soft); color: var(--sfw-cyan); border-color: var(--sfw-cyan-border); }
.sfw-kind-video { background: var(--sfw-purple-soft); color: var(--sfw-purple); border-color: var(--sfw-purple-border); }
.sfw-kind-audio { background: var(--sfw-green-soft); color: var(--sfw-green); border-color: var(--sfw-green-border); }
.sfw-kind-text { background: var(--sfw-accent-soft); color: var(--sfw-accent); border-color: var(--sfw-border-strong); }
.sfw-kind-link,
.sfw-kind-bare-link { background: var(--sfw-accent-soft); color: var(--sfw-accent); border-color: var(--sfw-border-strong); }
.sfw-kind-office,
.sfw-kind-pdf,
.sfw-kind-spreadsheet,
.sfw-kind-archive { background: var(--sfw-warn-soft); color: var(--sfw-warn); border-color: var(--sfw-warn-border); }
.sfw-kind-metadata-fallback,
.sfw-kind-empty-snapshot,
.sfw-kind-generic-fallback { background: var(--sfw-coral-soft); color: var(--sfw-coral); border-color: var(--sfw-coral-border); }

.sfw-accepted-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--sfw-ok-soft);
  color: var(--sfw-ok);
  border: 1px solid var(--sfw-ok-border);
  font-size: 15px;
  line-height: 21px;
  font-weight: 700;
  white-space: nowrap;
}
.sfw-pending-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--sfw-warn-soft);
  color: var(--sfw-warn);
  border: 1px solid var(--sfw-warn-border);
  font-size: 15px;
  line-height: 21px;
  font-weight: 600;
  white-space: nowrap;
}
.sfw-version-tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 8px;
  background: var(--sfw-subtle);
  color: var(--sfw-ink2);
  border: 1px solid var(--sfw-hairline);
  font-size: 15px;
  line-height: 21px;
  font-weight: 600;
  white-space: nowrap;
}

/* ------------------------------------------------------------------------------------------ */
/* Stage shell                                                                                 */
/* ------------------------------------------------------------------------------------------ */
.sfw-stage {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px 16px;
  border-radius: 16px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  box-shadow: var(--sfw-shadow);
  min-width: 0;
}
.sfw-stage-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.sfw-stage-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; flex: 1 1 260px; }
.sfw-stage-title { font-size: 22px; line-height: 30px; font-weight: 700; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-stage-tools { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-version-select-wrap { display: inline-flex; align-items: center; gap: 6px; font-size: 15px; line-height: 22px; color: var(--sfw-ink2); white-space: nowrap; }

.sfw-stage-body { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.sfw-section-title { font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sfw-ink); }
.sfw-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-meta-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--sfw-subtle);
  color: var(--sfw-ink2);
  font-size: 15px;
  line-height: 21px;
  font-weight: 500;
  white-space: nowrap;
}
.sfw-meta-muted { font-size: 15px; line-height: 22px; color: var(--sfw-ink3); overflow-wrap: anywhere; }
.sfw-ok-inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--sfw-ok-soft);
  color: var(--sfw-ok);
  border: 1px solid var(--sfw-ok-border);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.sfw-error-inline {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--sfw-danger-soft);
  color: var(--sfw-danger);
  border: 1px solid var(--sfw-danger-border);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.sfw-honest-note {
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px dashed var(--sfw-border);
  background: var(--sfw-subtle);
  color: var(--sfw-ink2);
  font-size: 15px;
  line-height: 23px;
  font-weight: 500;
}
.sfw-inline-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--sfw-accent);
  font-size: 15px;
  font-weight: 700;
  text-decoration: underline;
  text-underline-offset: 3px;
}
button.sfw-inline-link {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  font-family: inherit;
  cursor: pointer;
}
.sfw-missing {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px dashed var(--sfw-border);
  background: var(--sfw-subtle);
  color: var(--sfw-ink2);
  font-size: 15px;
  line-height: 23px;
}

.sfw-stage-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 12px;
  border-top: 1px solid var(--sfw-hairline);
}
.sfw-foot-spacer { flex: 1 1 auto; }
.sfw-accept-block { display: flex; flex-direction: column; gap: 6px; min-width: 0; }

/* ------------------------------------------------------------------------------------------ */
/* Annotations + composer                                                                      */
/* ------------------------------------------------------------------------------------------ */
.sfw-ann-list { display: flex; flex-direction: column; gap: 8px; padding-top: 12px; border-top: 1px solid var(--sfw-hairline); }
.sfw-ann-items { display: flex; flex-direction: column; gap: 8px; }
.sfw-ann-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-well);
}
.sfw-ann-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-ann-anchor { font-size: 15px; line-height: 22px; font-weight: 700; color: var(--sfw-ink); }
.sfw-ann-status {
  display: inline-flex;
  align-items: center;
  padding: 1px 9px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 21px;
  font-weight: 700;
  border: 1px solid transparent;
  white-space: nowrap;
}
.sfw-ann-pending { background: var(--sfw-warn-soft); color: var(--sfw-warn); border-color: var(--sfw-warn-border); }
.sfw-ann-confirmed { background: var(--sfw-accent-soft); color: var(--sfw-accent); border-color: var(--sfw-border-strong); }
.sfw-ann-iterate { background: var(--sfw-coral-soft); color: var(--sfw-coral); border-color: var(--sfw-coral-border); }
.sfw-ann-rejected { background: var(--sfw-danger-soft); color: var(--sfw-danger); border-color: var(--sfw-danger-border); }
.sfw-ann-adopted { background: var(--sfw-ok-soft); color: var(--sfw-ok); border-color: var(--sfw-ok-border); }
.sfw-ann-body { font-size: 16px; line-height: 25px; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-ann-meta { font-size: 15px; line-height: 21px; color: var(--sfw-ink3); overflow-wrap: anywhere; }

.sfw-composer { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.sfw-composer-anchor {
  display: inline-flex;
  align-self: flex-start;
  max-width: 100%;
  padding: 4px 10px;
  border-radius: 8px;
  background: var(--sfw-subtle);
  border: 1px solid var(--sfw-hairline);
  font-size: var(--sf-font-body, 15px);
  line-height: 22px;
  font-weight: 600;
  color: var(--sfw-ink2);
  overflow-wrap: anywhere;
}
.sfw-quote {
  padding: 7px 10px;
  border-radius: 10px;
  border-left: 3px solid var(--sfw-primary);
  background: var(--sfw-surface);
  color: var(--sfw-ink);
  font-size: var(--sf-font-body, 15px);
  line-height: 23px;
  overflow-wrap: anywhere;
  max-height: 120px;
  overflow-y: auto;
}

/* ------------------------------------------------------------------------------------------ */
/* bare-link / link                                                                            */
/* ------------------------------------------------------------------------------------------ */
.sfw-bare-card {
  display: flex;
  align-items: center;
  gap: 10px 12px;
  flex-wrap: wrap;
  min-height: 64px;
  padding: 10px 14px;
  border-radius: 14px;
  border: 1px solid var(--sfw-border);
  background: var(--sfw-well);
}
.sfw-bare-ico {
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sfw-accent-soft);
  color: var(--sfw-accent);
  border: 1px solid var(--sfw-border-strong);
}
.sfw-bare-text { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 0 1 auto; }
.sfw-bare-host { font-size: 17px; line-height: 24px; font-weight: 700; color: var(--sfw-ink); }
.sfw-bare-path { font-size: 15px; line-height: 22px; color: var(--sfw-ink2); overflow-wrap: anywhere; }
.sfw-bare-actions { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-left: 2px; }
.sfw-copy-fallback { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border-radius: 10px; background: var(--sfw-danger-soft); border: 1px solid var(--sfw-danger-border); color: var(--sfw-danger); }
.sfw-copy-fallback .sfw-input { width: 100%; }
.sfw-copy-ok { display: inline-flex; align-items: center; gap: 5px; font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfw-ok); }

.sfw-link-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-well);
}
.sfw-link-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-domain-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: 10px;
  background: #E6F0FF;
  color: #0956D6;
  border: 1px solid #0B63F6;
  font-size: 17px;
  line-height: 24px;
  font-weight: 700;
  overflow-wrap: anywhere;
}
[data-theme="dark"] .sfw-domain-badge { background: rgba(91, 160, 255, 0.18); color: #9CC4FF; border-color: #5BA0FF; }
.sfw-security-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 21px;
  font-weight: 700;
  border: 1px solid transparent;
  white-space: nowrap;
}
.sfw-security-tag.is-https { background: #E4FBF1; color: #067A4F; border-color: #7CE3B8; }
.sfw-security-tag.is-http { background: #FFF6DC; color: #9A5B00; border-color: #FCD77F; }
[data-theme="dark"] .sfw-security-tag.is-https { background: rgba(16, 185, 129, 0.16); color: #34D399; border-color: rgba(52, 211, 153, 0.45); }
[data-theme="dark"] .sfw-security-tag.is-http { background: rgba(255, 176, 32, 0.16); color: #FFCC4D; border-color: rgba(255, 204, 77, 0.45); }
.sfw-link-url {
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  color: var(--sfw-ink);
  font-family: var(--sf-font-mono, ui-monospace, "Cascadia Code", Consolas, monospace);
  font-size: 15px;
  line-height: 24px;
  overflow-wrap: anywhere;
  word-break: break-word;
  user-select: text;
}
.sfw-link-meta { display: flex; align-items: flex-start; gap: 6px 18px; flex-wrap: wrap; }
.sfw-link-meta > div { display: inline-flex; align-items: baseline; gap: 6px; min-width: 0; }
.sfw-link-meta dt { font-size: 15px; line-height: 22px; color: var(--sfw-ink3); font-weight: 600; white-space: nowrap; }
.sfw-link-meta dd { font-size: 15px; line-height: 22px; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-link-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

/* ------------------------------------------------------------------------------------------ */
/* image                                                                                       */
/* ------------------------------------------------------------------------------------------ */
.sfw-image-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-seg-group { display: inline-flex; align-items: center; gap: 4px; padding: 3px; border-radius: 11px; background: var(--sfw-subtle); border: 1px solid var(--sfw-hairline); }
.sfw-seg-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  line-height: 1.2;
  min-height: 30px;
  padding: 5px 11px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sfw-ink2);
  font-family: inherit;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.sfw-seg-btn:hover { background: var(--sfw-hover); color: var(--sfw-ink); }
.sfw-seg-btn[aria-pressed="true"] { background: var(--sfw-surface); color: var(--sfw-accent); border-color: var(--sfw-primary); box-shadow: var(--sfw-shadow); }
.sfw-seg-btn:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 1px; }
.sfw-image-canvas {
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 12px;
  border-radius: 14px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-well);
  overflow: auto;
  max-height: 66vh;
}
.sfw-image-canvas[data-fit="actual"] { justify-content: flex-start; }
.sfw-image-frame { position: relative; display: inline-block; line-height: 0; max-width: 100%; flex: none; user-select: none; }
.sfw-image-frame[data-loading="true"] { width: min(100%, 560px); min-height: 250px; }
.sfw-image-canvas[data-fit="actual"] .sfw-image-frame { max-width: none; }
.sfw-image-frame[data-rect-mode="true"] { cursor: crosshair; }
.sfw-image-img { display: block; max-width: 100%; max-height: 62vh; width: auto; height: auto; object-fit: contain; border-radius: 8px; background: var(--sfw-subtle); -webkit-user-drag: none; }
.sfw-image-media-loading.sf-media-loading {
  position: absolute;
  inset: 0;
  min-height: 250px;
  border-radius: 10px;
}
.sfw-image-error-box {
  position: absolute;
  inset: 0;
  min-height: 180px;
  min-width: min(320px, 80vw);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 18px;
  border-radius: 10px;
  border: 1px dashed var(--sfw-danger-border);
  background: var(--sfw-danger-soft);
  color: var(--sfw-danger);
  line-height: 1.4;
}
.sfw-image-error-text { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfw-danger); }
.sfw-rect-overlay {
  position: absolute;
  border: 2px solid #0B63F6;
  background: var(--sfw-overlay);
  border-radius: 2px;
  pointer-events: none;
}
[data-theme="dark"] .sfw-rect-overlay { border-color: #5BA0FF; }
.sfw-image-tip { font-size: 15px; line-height: 22px; color: var(--sfw-accent); font-weight: 600; }

/* ------------------------------------------------------------------------------------------ */
/* video / audio                                                                               */
/* ------------------------------------------------------------------------------------------ */
.sfw-video-stage { border-radius: 14px; background: var(--sfw-surface); border: 1px solid var(--sfw-hairline); padding: 10px; display: flex; flex-direction: column; align-items: stretch; justify-content: center; overflow: hidden; }
.sfw-video-box { position: relative; width: 100%; border-radius: 10px; overflow: hidden; }
.sfw-video { display: block; width: 100%; max-height: 62vh; aspect-ratio: 16 / 9; border-radius: 10px; background: var(--sfw-video-bg); }
.sfw-video-media-loading.sf-media-loading {
  position: absolute;
  inset: 0;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 0;
  padding: 14px 16px;
  margin: 0;
  border-radius: 10px;
  border: 1px solid var(--sfw-hairline);
  text-align: center;
}
.sfw-video-media-loading .sf-media-loading-label { font-size: 15px; line-height: 22px; font-weight: 600; }
.sfw-video-media-loading .sf-media-loading-tip { font-size: 15px; line-height: 22px; }
.sfw-media-bar { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; }
.sfw-speed-group { display: inline-flex; align-items: center; gap: 4px; padding: 3px; border-radius: 11px; background: var(--sfw-subtle); border: 1px solid var(--sfw-hairline); }
.sfw-speed-group .sfw-chip-btn { min-height: 30px; padding: 4px 10px; }
.sfw-audio-stage {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-well);
}
.sfw-audio { display: block; width: 100%; }
.sfw-audio-title { display: inline-flex; align-items: center; gap: 6px; font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sfw-ink); }

/* ------------------------------------------------------------------------------------------ */
/* text reader                                                                                 */
/* ------------------------------------------------------------------------------------------ */
.sfw-text-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; }
.sfw-text-layout.has-outline { grid-template-columns: 208px minmax(0, 1fr); }
.sfw-text-outline { display: flex; flex-direction: column; gap: 5px; padding: 10px; border-radius: 12px; border: 1px solid var(--sfw-hairline); background: var(--sfw-well); max-height: 60vh; overflow-y: auto; }
.sfw-text-outline-title { font-size: 15px; line-height: 22px; font-weight: 700; color: var(--sfw-ink2); padding: 0 2px 2px; }
.sfw-outline-btn {
  appearance: none;
  display: flex;
  align-items: flex-start;
  justify-content: flex-start;
  gap: 6px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sfw-ink2);
  font-family: inherit;
  font-size: 15px;
  line-height: 21px;
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.sfw-outline-btn:hover { background: var(--sfw-hover); color: var(--sfw-ink); }
.sfw-outline-btn[data-active="true"] { background: var(--sfw-accent-soft); color: var(--sfw-accent); border-color: var(--sfw-border-strong); font-weight: 700; }
.sfw-outline-btn:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 1px; }
.sfw-text-main { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.sfw-text-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-text-scroll { max-height: 60vh; overflow: auto; border-radius: 12px; border: 1px solid var(--sfw-hairline); background: #FFFFFF; }
[data-theme="dark"] .sfw-text-scroll { background: #0F1930; border-color: #1E315A; }
.sfw-text-paper {
  background: #FFFFFF;
  color: #101B33;
  font-size: 16px;
  line-height: 1.7;
  padding: 16px 18px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  user-select: text;
  min-height: 120px;
}
[data-theme="dark"] .sfw-text-paper { background: #0F1930; color: #F4F8FF; }
.sfw-text-paper:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: -2px; }
.sfw-text-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-text-hint { font-size: 15px; line-height: 22px; color: var(--sfw-warn); font-weight: 600; }
.sfw-text-note { font-size: 15px; line-height: 22px; color: var(--sfw-ink2); }

/* ------------------------------------------------------------------------------------------ */
/* office / pdf / spreadsheet / archive / fallback / empty                                     */
/* ------------------------------------------------------------------------------------------ */
.sfw-office-paper { display: flex; flex-direction: column; gap: 10px; padding: 16px 18px; border-radius: 14px; border: 1px solid var(--sfw-hairline); background: var(--sfw-well); max-height: 60vh; overflow-y: auto; }
.sfw-office-p { font-size: 16px; line-height: 1.75; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-office-p + .sfw-office-p { padding-top: 8px; border-top: 1px dashed var(--sfw-hairline); }

.sfw-pdf-card { display: flex; flex-direction: column; gap: 10px; padding: 16px; border-radius: 14px; border: 1px solid var(--sfw-hairline); background: var(--sfw-well); }
.sfw-pdf-head { display: flex; align-items: center; gap: 12px; min-width: 0; }
.sfw-pdf-ico { flex: none; width: 46px; height: 46px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; background: var(--sfw-warn-soft); color: var(--sfw-warn); border: 1px solid var(--sfw-warn-border); }
.sfw-pdf-title-wrap { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sfw-pdf-title { font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-pdf-sub { font-size: var(--sf-font-body, 15px); line-height: 22px; color: var(--sfw-ink2); }
.sfw-pdf-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-pdf-frame { display: block; width: 100%; flex: 1 1 auto; min-height: 0; height: 100%; border: 0; background: var(--sf-surface, #FFFFFF); }
.sf-dialog-portal-root .sf-dialog-panel.sfw-pdf-dialog > .sf-dialog-body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 0;
  gap: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  scrollbar-gutter: auto;
}

.sfw-sheet-tabs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfw-sheet-wrap { max-height: 58vh; overflow: auto; border-radius: 12px; border: 1px solid var(--sfw-hairline); background: var(--sfw-surface); }
.sfw-sheet-table { border-collapse: collapse; min-width: 100%; font-size: 15px; line-height: 22px; }
.sfw-sheet-table th,
.sfw-sheet-table td { border: 1px solid var(--sfw-hairline); padding: 5px 9px; font-size: 15px; line-height: 22px; text-align: left; color: var(--sfw-ink); white-space: nowrap; }
.sfw-sheet-table th { background: var(--sfw-subtle); color: var(--sfw-ink2); font-weight: 700; }
.sfw-sheet-table td { min-width: 64px; }

.sfw-archive-card { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border-radius: 14px; border: 1px solid var(--sfw-hairline); background: var(--sfw-well); }
.sfw-archive-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfw-tree { display: flex; flex-direction: column; gap: 4px; max-height: 52vh; overflow: auto; }
.sfw-tree-list { display: flex; flex-direction: column; gap: 4px; padding-left: 18px; margin-top: 4px; border-left: 1px dashed var(--sfw-border); }
.sfw-tree > .sfw-tree-list { padding-left: 0; margin-top: 0; border-left: 0; }
.sfw-tree-item { display: flex; align-items: baseline; gap: 6px; font-size: 15px; line-height: 23px; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-tree-size { font-size: 15px; line-height: 22px; color: var(--sfw-ink3); white-space: nowrap; }

.sfw-fallback-card { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border-radius: 14px; border: 1px solid var(--sfw-hairline); background: var(--sfw-well); }
.sfw-meta-grid { display: flex; flex-direction: column; gap: 6px; }
.sfw-meta-row { display: grid; grid-template-columns: 92px minmax(0, 1fr); gap: 8px; align-items: baseline; }
.sfw-meta-key { font-size: 15px; line-height: 23px; color: var(--sfw-ink3); font-weight: 600; white-space: nowrap; }
.sfw-meta-val { font-size: 15px; line-height: 23px; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-mono { font-family: var(--sf-font-mono, ui-monospace, "Cascadia Code", Consolas, monospace); }
.sfw-fallback-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.sfw-empty-snapshot { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 26px 20px; text-align: center; border-radius: 14px; border: 1px dashed var(--sfw-border); background: var(--sfw-well); }
.sfw-empty-snapshot-ico { width: 54px; height: 54px; border-radius: 16px; display: inline-flex; align-items: center; justify-content: center; background: var(--sfw-warn-soft); color: var(--sfw-warn); border: 1px solid var(--sfw-warn-border); }
.sfw-empty-snapshot-title { font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sfw-ink); }
.sfw-empty-snapshot-reason { font-size: 16px; line-height: 25px; font-weight: 600; color: var(--sfw-ink); max-width: 620px; overflow-wrap: anywhere; }
.sfw-empty-snapshot-desc { font-size: 15px; line-height: 23px; color: var(--sfw-ink2); max-width: 560px; }

/* ------------------------------------------------------------------------------------------ */
/* S2 gallery wall, review view and origin side panel */
/* ------------------------------------------------------------------------------------------ */
.sfw-hub { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.sfw-banner { flex: none; margin: 10px 24px 0; }
.sfw-notice-error { border-color: var(--sfw-danger-border); background: var(--sfw-danger-soft); color: var(--sfw-danger); }
.sfw-notice-warn { border-color: var(--sfw-warn-border); background: var(--sfw-warn-soft); color: var(--sfw-warn); }

.sfw-gallery-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 24px 30px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.sfw-filters { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 10px 16px; }
.sfw-filter-main { flex: 1 1 560px; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.sfw-filter-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.sfw-filter-label { font-size: var(--sf-font-body, 15px); line-height: 22px; color: var(--sfw-ink2); font-weight: 600; flex: none; }
.sfw-filter-chips { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.sfw-filter-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 5px 13px;
  border-radius: 999px;
  border: 1px solid var(--sfw-border);
  background: var(--sfw-surface);
  color: var(--sfw-ink2);
  font-family: inherit;
  font-size: 15px;
  line-height: 1.2;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.sfw-filter-chip:hover { background: var(--sfw-hover); color: var(--sfw-ink); }
.sfw-filter-chip[aria-pressed="true"] {
  background: var(--sfw-accent-soft);
  color: var(--sfw-accent);
  border-color: var(--sfw-primary);
  box-shadow: inset 0 0 0 1px var(--sfw-primary);
}
.sfw-filter-chip:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 2px; }
.sfw-origin-select-wrap { display: none; width: min(280px, 100%); min-width: 0; }
.sfw-origin-select-wrap[data-always="true"] { display: block; }
.sfw-origin-select .sf-select-trigger {
  min-height: 34px;
  border-radius: 10px;
  border-color: var(--sfw-border);
  background: var(--sfw-surface);
  color: var(--sfw-ink);
  font-size: var(--sf-font-body, 15px);
}
.sfw-filter-tools { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; flex: none; min-height: 34px; flex-wrap: wrap; }
.sfw-count-pill {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 3px 11px;
  border-radius: 999px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  color: var(--sfw-ink2);
  font-size: var(--sf-font-body, 15px);
  line-height: 20px;
  font-weight: 600;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.sfw-gallery { display: block; min-width: 0; }
.sfw-gallery-wall {
  --sfw-cols: 4;
  display: grid;
  grid-template-columns: repeat(var(--sfw-cols, 4), minmax(0, 1fr));
  gap: 22px;
  align-items: start;
}
.sfw-gallery-col {
  display: flex;
  flex-direction: column;
  gap: 22px;
  min-width: 0;
}
.sfw-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  margin: 0;
  padding: 10px 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  box-shadow: 0 1px 2px rgba(16, 27, 51, 0.04);
  animation: sfw-card-in 340ms cubic-bezier(0.22, 1, 0.36, 1) backwards;
  transition: transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}
.sfw-card:hover {
  transform: translateY(-2px);
  border-color: var(--sfw-border);
  box-shadow: 0 6px 18px rgba(16, 27, 51, 0.08);
}
@keyframes sfw-card-in {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: none; }
}
.sfw-card-cover-btn {
  appearance: none;
  display: block;
  width: 100%;
  padding: 0;
  margin: 0;
  border: 0;
  background: transparent;
  border-radius: 8px;
  cursor: pointer;
  text-align: left;
  color: inherit;
  font: inherit;
}
.sfw-card-cover-btn:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 3px; }
.sfw-card-cover {
  position: relative;
  display: block;
  width: 100%;
  overflow: hidden;
  border-radius: 6px;
  background: var(--sfw-well);
  border: 1px solid var(--sfw-hairline);
}
.sfw-cover-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: opacity 220ms ease;
  background: var(--sfw-subtle);
  -webkit-user-drag: none;
}
.sfw-cover-loading.sf-media-loading {
  position: absolute;
  inset: 0;
  width: auto;
  min-height: 0;
  height: auto;
  border: 0;
  border-radius: 6px;
  padding: 12px;
}
.sfw-cover-placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 16px;
  text-align: center;
  background: linear-gradient(160deg, var(--sfw-subtle) 0%, var(--sfw-well) 55%, var(--sfw-accent-soft) 100%);
  color: var(--sfw-ink2);
}
.sfw-cover-placeholder-ico {
  width: 46px;
  height: 46px;
  flex: none;
  border-radius: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sfw-surface);
  border: 1px solid var(--sfw-hairline);
  color: var(--sfw-accent);
}
.sfw-cover-placeholder.is-error .sfw-cover-placeholder-ico { color: var(--sfw-danger); }
.sfw-cover-placeholder-label {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 16px;
  line-height: 23px;
  font-weight: 600;
  color: var(--sfw-ink);
  overflow-wrap: anywhere;
}
.sfw-cover-placeholder-hint {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 15px;
  line-height: 21px;
  color: var(--sfw-ink2);
  overflow-wrap: anywhere;
}
.sfw-cover-text {
  position: absolute;
  inset: 0;
  padding: 18px 16px;
  background: linear-gradient(180deg, #FFFFFF 0%, #F5F8FF 100%);
  color: var(--sfw-ink);
  font-size: 15px;
  line-height: 24px;
  white-space: pre-wrap;
  overflow: hidden;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 10;
  line-clamp: 10;
  -webkit-box-orient: vertical;
}
[data-theme="dark"] .sfw-cover-text { background: linear-gradient(180deg, #14203B 0%, #0F1930 100%); color: var(--sfw-ink); }
/* Text/document cover uses flexible paper height (min 260, max 460) */
.sfw-card-cover.is-paper {
  height: auto;
  min-height: 260px;
  max-height: 460px;
  display: block;
}
.sfw-card-cover.is-paper .sfw-cover-text {
  position: static;
  inset: auto;
  min-height: 260px;
  max-height: 460px;
  -webkit-line-clamp: 10;
  line-clamp: 10;
}
.sfw-cover-band {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px;
  background: linear-gradient(150deg, #EAF1FF 0%, #F5F8FF 55%, #E6F0FF 100%);
  color: var(--sfw-ink);
}
[data-theme="dark"] .sfw-cover-band { background: linear-gradient(150deg, #1C2D52 0%, #14203B 60%, #0F1930 100%); }
.sfw-cover-band.is-audio { background: linear-gradient(150deg, #E4FBF1 0%, #F5F8FF 60%, #E0F8FC 100%); }
[data-theme="dark"] .sfw-cover-band.is-audio { background: linear-gradient(150deg, #123A36 0%, #14203B 60%, #0F1930 100%); }
.sfw-cover-band-play {
  width: 46px;
  height: 46px;
  flex: none;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sfw-surface);
  color: var(--sfw-accent);
  border: 1px solid var(--sfw-border);
  box-shadow: 0 2px 8px rgba(16, 27, 51, 0.1);
}
.sfw-cover-band-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1 1 auto;
  min-width: 0;
  text-wrap: balance;
}
.sfw-cover-band-label {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 16px;
  line-height: 22px;
  font-weight: 700;
  color: var(--sfw-ink);
  overflow-wrap: anywhere;
  text-wrap: balance;
  text-overflow: ellipsis;
}
.sfw-cover-band-sub { font-size: 15px; line-height: 20px; color: var(--sfw-ink2); }
.sfw-cover-wave {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  margin-left: auto;
  flex: 0 1 auto;
  max-width: 56px;
  min-width: 32px;
  overflow: hidden;
}
.sfw-cover-wave-bar { display: block; flex: 0 1 3px; min-width: 0; width: 3px; border-radius: 2px; background: var(--sfw-cyan-border); opacity: 0.85; }
.sfw-cover-link {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  padding: 18px 16px;
  background: linear-gradient(160deg, var(--sfw-subtle) 0%, var(--sfw-surface) 70%);
}
.sfw-cover-domain {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 20px;
  line-height: 28px;
  font-weight: 700;
  color: var(--sfw-ink);
  overflow-wrap: anywhere;
}
.sfw-cover-url {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 15px;
  line-height: 21px;
  color: var(--sfw-ink2);
  overflow-wrap: anywhere;
}
.sfw-cover-secure {
  align-self: flex-start;
  font-size: 15px;
  line-height: 20px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid transparent;
}
.sfw-cover-secure.is-https { background: #E4FBF1; color: #067A4F; border-color: #7CE3B8; }
.sfw-cover-secure.is-http { background: #FFF6DC; color: #9A5B00; border-color: #FCD77F; }
[data-theme="dark"] .sfw-cover-secure.is-https { background: rgba(16, 185, 129, 0.16); color: #34D399; border-color: rgba(52, 211, 153, 0.45); }
[data-theme="dark"] .sfw-cover-secure.is-http { background: rgba(255, 176, 32, 0.16); color: #FFCC4D; border-color: rgba(255, 204, 77, 0.45); }

.sfw-card-info { display: flex; flex-direction: column; gap: 6px; padding: 10px 2px 2px; }
.sfw-card-title-btn {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  margin: 0;
  text-align: left;
  cursor: pointer;
  color: var(--sfw-ink);
  font: inherit;
  border-radius: 6px;
}
.sfw-card-title-btn:hover .sfw-card-title { color: var(--sfw-accent); }
.sfw-card-title-btn:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 2px; }
.sfw-card-title {
  display: block;
  font-size: 17px;
  line-height: 24px;
  font-weight: 600;
  color: var(--sfw-ink);
  overflow-wrap: anywhere;
  transition: color 140ms ease;
}
.sfw-card-tags { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfw-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 15px;
  line-height: 20px;
  font-weight: 600;
  white-space: nowrap;
}
.sfw-pill-version { background: var(--sfw-subtle); color: var(--sfw-ink2); border-color: var(--sfw-hairline); }
.sfw-pill-todo { background: var(--sfw-warn-soft); color: var(--sfw-warn); border-color: var(--sfw-warn-border); }
.sfw-pill-done { background: var(--sfw-ok-soft); color: var(--sfw-ok); border-color: var(--sfw-ok-border); }
.sfw-pill-current { background: var(--sfw-accent-soft); color: var(--sfw-accent); border-color: var(--sfw-border-strong); }
.sfw-card-count { font-size: 15px; line-height: 20px; color: var(--sfw-ink3); }
.sfw-card-origin { font-size: 15px; line-height: 21px; color: var(--sfw-ink3); overflow-wrap: anywhere; }
.sfw-card-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 4px; }

.sfw-empty-wall {
  width: min(640px, 100%);
  margin: 28px auto 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 28px 28px 30px;
  border-radius: 18px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  box-shadow: var(--sfw-shadow);
  text-align: center;
}
.sfw-empty-art-frame {
  width: min(380px, 100%);
  padding: 8px;
  border-radius: 12px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-well);
}
/* 16:9 master artwork kept whole without cropping */
.sfw-empty-art { display: block; width: 100%; height: auto; aspect-ratio: 16 / 9; object-fit: contain; border-radius: 8px; }
.sfw-empty-wall h2 { font-size: 22px; line-height: 30px; font-weight: 700; color: var(--sfw-ink); }
.sfw-empty-wall p { font-size: 16px; line-height: 25px; color: var(--sfw-ink2); max-width: 480px; }

/* Review */
.sfw-review-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 12px 24px 28px; }
.sfw-review { display: flex; flex-direction: column; gap: 12px; }
.sfw-review-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap; min-width: 0; }
.sfw-review-bar-info { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; flex: 1 1 auto; }
.sfw-review-origin { flex: 0 1 auto; min-width: 0; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--sf-font-body, 15px); line-height: 22px; font-weight: 600; color: var(--sfw-ink2); }
.sfw-review-sub { flex: 0 1 auto; min-width: 0; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--sf-font-body, 15px); line-height: 22px; color: var(--sfw-ink3); }
.sfw-review-bar-tools { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; flex: none; }
.sfw-review-grid { display: grid; grid-template-columns: minmax(0, 1fr) 330px; gap: 16px; align-items: start; }
.sfw-review-main { min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.sfw-review-aside {
  min-width: 0;
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-surface);
  position: sticky;
  top: 0;
  max-height: calc(100vh - 160px);
  overflow-y: auto;
}
.sfw-review-main > .sfw-stage { padding: 16px 18px 18px; gap: 14px; }
.sfw-review-aside .sfw-ann-list { padding-top: 0; border-top: 0; }
.sfw-ann-empty {
  font-size: var(--sf-font-body, 15px);
  line-height: 23px;
  color: var(--sfw-ink2);
  padding: 10px 12px;
  margin: 0;
  border-radius: 10px;
  border: 1px dashed var(--sfw-border);
  background: var(--sfw-subtle);
  overflow-wrap: anywhere;
}

/* Stage additions */
.sfw-stage-mat {
  position: relative;
  min-width: 0;
  border-radius: 12px;
  padding: 10px;
  border: 1px solid var(--sfw-hairline);
  background: linear-gradient(180deg, var(--sfw-well) 0%, var(--sfw-surface) 100%);
}
.sfw-stage-mat > .sfw-stage-body { padding: 2px; }
.sfw-version-strip { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfw-version-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 32px;
  padding: 4px 11px;
  border-radius: 999px;
  border: 1px solid var(--sfw-border);
  background: var(--sfw-surface);
  color: var(--sfw-ink2);
  font-family: inherit;
  font-size: 15px;
  line-height: 1.2;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.sfw-version-chip:hover:not(:disabled) { background: var(--sfw-hover); color: var(--sfw-ink); }
.sfw-version-chip[data-active="true"] {
  background: var(--sfw-accent-soft);
  color: var(--sfw-accent);
  border-color: var(--sfw-primary);
  box-shadow: inset 0 0 0 1px var(--sfw-primary);
}
.sfw-version-chip:disabled { cursor: default; opacity: 0.78; }
.sfw-version-chip:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 2px; }
.sfw-snapshot-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--sfw-warn-border);
  background: var(--sfw-warn-soft);
  color: var(--sfw-warn);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.sfw-snapshot-text { flex: 1 1 260px; min-width: 0; overflow-wrap: anywhere; }

/* Origin side panel content (InspectionPanel) */
.sfw-origin-pane { display: flex; flex-direction: column; gap: 16px; }
.sfw-origin-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-well);
}
.sfw-origin-card-head { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.sfw-origin-card-ico {
  width: 38px;
  height: 38px;
  flex: none;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sfw-accent-soft);
  color: var(--sfw-accent);
  border: 1px solid var(--sfw-border);
}
.sfw-origin-card-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sfw-origin-work-title { font-size: 17px; line-height: 24px; font-weight: 700; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-origin-sub { font-size: 15px; line-height: 21px; color: var(--sfw-ink2); overflow-wrap: anywhere; }
.sfw-origin-note { font-size: 15px; line-height: 23px; color: var(--sfw-ink2); overflow-wrap: anywhere; margin: 0; }
.sfw-origin-byline { font-size: 15px; line-height: 21px; color: var(--sfw-ink3); overflow-wrap: anywhere; margin: 0; }
.sfw-origin-section { display: flex; flex-direction: column; gap: 8px; }
.sfw-origin-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sfw-origin-section-head .sfw-btn-sm { min-height: 30px; padding: 3px 9px; }
.sfw-origin-section-title { font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sfw-ink); }
.sfw-origin-quotes { display: flex; flex-direction: column; gap: 8px; }
.sfw-origin-quote {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--sfw-hairline);
  border-left: 3px solid var(--sfw-primary);
  background: var(--sfw-subtle);
}
.sfw-origin-quote-text { font-size: 16px; line-height: 25px; color: var(--sfw-ink); overflow-wrap: anywhere; white-space: pre-wrap; }
.sfw-origin-quote-meta { font-size: 15px; line-height: 21px; color: var(--sfw-ink3); overflow-wrap: anywhere; }
.sfw-origin-error {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--sfw-danger-border);
  background: var(--sfw-danger-soft);
  color: var(--sfw-danger);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.sfw-origin-timeline { display: flex; flex-direction: column; gap: 8px; list-style: none; margin: 0; padding: 0; }
.sfw-origin-timeline-item { margin: 0; }
.sfw-origin-version-btn {
  appearance: none;
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--sfw-hairline);
  background: var(--sfw-well);
  color: var(--sfw-ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.sfw-origin-version-btn:hover { border-color: var(--sfw-border-strong); background: var(--sfw-hover); }
.sfw-origin-version-btn[data-active="true"] { border-color: var(--sfw-primary); background: var(--sfw-accent-soft); }
.sfw-origin-version-btn:focus-visible { outline: 2px solid var(--sfw-primary); outline-offset: 2px; }
.sfw-origin-version-dot {
  width: 12px;
  height: 12px;
  margin-top: 5px;
  flex: none;
  border-radius: 50%;
  border: 2px solid var(--sfw-border-strong);
  background: var(--sfw-surface);
}
.sfw-origin-version-btn[data-active="true"] .sfw-origin-version-dot { border-color: var(--sfw-primary); background: var(--sfw-primary); }
.sfw-origin-version-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.sfw-origin-version-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfw-origin-version-label { font-size: 16px; line-height: 22px; font-weight: 700; color: var(--sfw-ink); }
.sfw-origin-version-title { font-size: 15px; line-height: 22px; color: var(--sfw-ink); overflow-wrap: anywhere; }
.sfw-origin-version-meta { font-size: 15px; line-height: 21px; color: var(--sfw-ink3); overflow-wrap: anywhere; }

@media (max-width: 1120px) {
  .sfw-review-grid { grid-template-columns: minmax(0, 1fr); }
  .sfw-review-aside { position: static; max-height: 260px; }
  .sfw-origin-chips { display: none; }
  .sfw-origin-select-wrap { display: block; }
  .sfw-review-sub { display: none; }
  .sfw-review-origin { max-width: 200px; }
}

/* ------------------------------------------------------------------------------------------ */
/* Responsive + reduced motion                                                                 */
/* ------------------------------------------------------------------------------------------ */
@media (max-width: 980px) {
  .sfw-workspace { grid-template-columns: minmax(0, 1fr); overflow-y: auto; }
  .sfw-side { max-height: 220px; }
  .sfw-main { overflow: visible; }
  .sfw-text-layout.has-outline { grid-template-columns: minmax(0, 1fr); }
  .sfw-text-outline { max-height: 160px; }
}
@media (max-width: 760px) {
  .sfw-gallery-scroll { padding: 12px 12px 24px; gap: 10px; }
  .sfw-banner { margin: 8px 12px 0; }
  .sfw-filter-main { flex: 1 1 100%; }
  .sfw-filter-tools { margin-left: 0; }
  .sfw-origin-select-wrap { width: 100%; max-width: 320px; }
  .sfw-review-scroll { padding: 10px 12px 20px; }
  .sfw-review { gap: 10px; }
  .sfw-review-bar { gap: 8px; }
  .sfw-review-bar-info { flex: 1 1 100%; gap: 6px; }
  .sfw-review-origin { max-width: min(200px, 48vw); }
  .sfw-review-open-session { display: none; }
  .sfw-review-bar-tools { margin-left: 0; gap: 6px; }
  .sfw-review-grid { gap: 12px; }
  .sfw-review-main > .sfw-stage { padding: 12px; gap: 10px; }
  .sfw-review-aside { padding: 10px 12px; max-height: 220px; }
  .sfw-stage { padding: 12px; gap: 10px; }
  .sfw-stage-head { gap: 8px; }
  .sfw-stage-title-row { flex: 1 1 100%; gap: 6px; }
  .sfw-stage-title { font-size: 18px; line-height: 26px; }
  .sfw-stage-tools { min-width: 0; max-width: 100%; width: 100%; }
  .sfw-version-strip { flex-wrap: nowrap; overflow-x: auto; max-width: 100%; padding-bottom: 2px; }
  .sfw-snapshot-bar { padding: 7px 10px; }
  .sfw-stage-mat { padding: 6px; }
  .sfw-stage-foot { padding-top: 10px; }
  .sfw-image-img { max-height: 44vh; }
  .sfw-image-canvas { max-height: 48vh; padding: 8px; }
  .sfw-office-paper { max-height: 46vh; padding: 12px; }
  .sfw-sheet-wrap { max-height: 44vh; }
  .sfw-text-scroll { max-height: 44vh; }
  .sfw-pdf-card { padding: 12px; }
  .sfw-pdf-head { gap: 10px; }
  .sfw-pdf-title { font-size: 16px; line-height: 23px; }
  .sfw-ann-list { max-height: 200px; overflow-y: auto; }
}
@media (prefers-reduced-motion: reduce) {
  .sfw-root *,
  .sfw-root *::before,
  .sfw-root *::after { animation-duration: 0.001ms !important; animation-delay: 0ms !important; animation-iteration-count: 1 !important; transition-duration: 0.001ms !important; }
  .sfw-card { animation: none !important; transform: none !important; }
  .sfw-spinner { animation: none; }
}
`;
