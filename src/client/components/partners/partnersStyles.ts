/**
 * Partners sample 3 stylesheet (`partnersStyles.ts`).
 *
 * Ref-counted `<style data-sf-partners-styles="v1">` injected into document.head.
 * Discipline: theme tokens for all surfaces/ink, deterministic partner palette
 * constants for dual themes (never color-mix), visible type strictly >= 15px,
 * transform/opacity-only motion, and a reduced-motion block that removes every
 * entrance/sweep animation.
 */
import { useEffect } from "react";

export const PARTNERS_STYLE_ATTR = "data-sf-partners-styles";
export const PARTNERS_STYLE_VERSION = "v2";
export const PARTNERS_STYLE_SELECTOR = 'style[data-sf-partners-styles="v2"]';

interface PartnerStyleRecord {
  count: number;
  el: HTMLStyleElement;
  owned: boolean;
}

const records = new Map<Document, PartnerStyleRecord>();

export function acquirePartnersStyles(doc?: Document): void {
  const target = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!target) return;
  const current = records.get(target);
  if (current) {
    current.count += 1;
    if (!current.el.isConnected) {
      (target.head ?? target.documentElement).appendChild(current.el);
    }
    return;
  }
  const preexisting = target.querySelector<HTMLStyleElement>(PARTNERS_STYLE_SELECTOR);
  const el = preexisting ?? target.createElement("style");
  el.setAttribute(PARTNERS_STYLE_ATTR, PARTNERS_STYLE_VERSION);
  el.textContent = PARTNERS_STYLES_CSS;
  if (!preexisting) {
    (target.head ?? target.documentElement).appendChild(el);
  }
  records.set(target, { count: 1, el, owned: !preexisting });
}

export function releasePartnersStyles(doc?: Document): void {
  const target = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!target) return;
  const current = records.get(target);
  if (!current) return;
  current.count -= 1;
  if (current.count <= 0) {
    records.delete(target);
    if (current.owned && current.el.isConnected) current.el.remove();
  }
}

export function usePartnersStyles(): void {
  useEffect(() => {
    const doc = typeof document !== "undefined" ? document : undefined;
    acquirePartnersStyles(doc);
    return () => releasePartnersStyles(doc);
  }, []);
}

export const PARTNERS_STYLES_CSS = `
/* ==========================================================================
   Root — inherits the live --sf-* tokens and --folio-fibre from the enclosing
   theme-store root (shell or dialog portal). Only partner-specific --sfp-*
   illustration/palette variables live here; --sf-* brand tokens are never
   redeclared per theme mode.
   ========================================================================== */
.sfp-root,
.sfp-she-home {
  --sfp-gold-1: #F59E0B;
  --sfp-gold-2: #FFCC4D;
  --sfp-gold-text: #7a5313;
  --sfp-gold-line: rgba(245, 158, 11, 0.48);
  --sfp-gold-line-strong: rgba(245, 158, 11, 0.8);
  --sfp-wash-1: rgba(11, 99, 246, 0.10);
  --sfp-wash-2: rgba(255, 176, 32, 0.10);
  --sfp-art-seal-bg: #FFFFFF;
  --sfp-card-hover-shadow: 0 16px 38px rgba(11, 99, 246, 0.18);
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--sf-bg, #F3F7FF);
  background-image:
    var(--folio-fibre, linear-gradient(0deg, transparent, transparent)),
    radial-gradient(58% 42% at 100% 0%, var(--sfp-wash-1) 0%, rgba(0, 0, 0, 0) 70%),
    radial-gradient(52% 36% at 0% 100%, var(--sfp-wash-2) 0%, rgba(0, 0, 0, 0) 72%);
  color: var(--sf-ink, #101B33);
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 15px;
  line-height: 22px;
}
.sfp-root *,
.sfp-root *::before,
.sfp-root *::after,
.sfp-scope *,
.sfp-scope *::before,
.sfp-scope *::after,
.sfp-she-home *,
.sfp-she-home *::before,
.sfp-she-home *::after { box-sizing: border-box; }
.sfp-root button,
.sfp-scope button,
.sfp-she-home button { font-family: inherit; }
.sfp-root p,
.sfp-scope p,
.sfp-she-home p { margin: 0; }

[data-theme="dark"] .sfp-root,
[data-theme="dark"] .sfp-she-home,
.sfp-root[data-theme="dark"],
.sfp-scope[data-theme="dark"] {
  --sfp-gold-1: #FFCC4D;
  --sfp-gold-2: #FFE08A;
  --sfp-gold-text: #e9c27f;
  --sfp-gold-line: rgba(255, 204, 77, 0.5);
  --sfp-gold-line-strong: rgba(255, 204, 77, 0.82);
  --sfp-wash-1: rgba(91, 160, 255, 0.14);
  --sfp-wash-2: rgba(255, 204, 77, 0.08);
  --sfp-art-seal-bg: #14203B;
  --sfp-card-hover-shadow: 0 18px 44px rgba(0, 0, 0, 0.46);
}

/* Portal scope for the partner detail SfDialog: carries only the local partner
   tokens and font inheritance, never the page-level layout of .sfp-root. The
   portal root keeps its own fixed positioning from .sf-dialog-portal-root. */
.sfp-scope {
  --sfp-gold-1: #F59E0B;
  --sfp-gold-2: #FFCC4D;
  --sfp-gold-text: #7a5313;
  --sfp-gold-line: rgba(245, 158, 11, 0.48);
  --sfp-gold-line-strong: rgba(245, 158, 11, 0.8);
  --sfp-wash-1: rgba(11, 99, 246, 0.10);
  --sfp-wash-2: rgba(255, 176, 32, 0.10);
  --sfp-art-seal-bg: #FFFFFF;
  --sfp-card-hover-shadow: 0 18px 44px rgba(0, 0, 0, 0.46);
  color: var(--sf-ink, #101B33);
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 15px;
  line-height: 22px;
}
.sfp-scope[data-theme="dark"] {
  --sfp-gold-1: #FFCC4D;
  --sfp-gold-2: #FFE08A;
  --sfp-gold-text: #e9c27f;
  --sfp-gold-line: rgba(255, 204, 77, 0.5);
  --sfp-gold-line-strong: rgba(255, 204, 77, 0.82);
  --sfp-wash-1: rgba(91, 160, 255, 0.14);
  --sfp-wash-2: rgba(255, 204, 77, 0.08);
  --sfp-art-seal-bg: #14203B;
}

/* Partner palettes — light（高饱和蓝 / 珊瑚 / 天青 / 翠绿 / 星紫 / 暖金成对，软底 + 深字） */
.sfp-part-product-manager { --sfp-c1: #9A5B00; --sfp-c2: #C83714; --sfp-soft1: #FFF6DC; --sfp-soft2: #FFF0EA; --sfp-line: rgba(154, 91, 0, 0.45); }
.sfp-part-designer { --sfp-c1: #C83714; --sfp-c2: #5B34D6; --sfp-soft1: #FFF0EA; --sfp-soft2: #F0EBFF; --sfp-line: rgba(200, 55, 20, 0.42); }
.sfp-part-architect { --sfp-c1: #0956D6; --sfp-c2: #0B6E83; --sfp-soft1: #E6F0FF; --sfp-soft2: #E0F8FC; --sfp-line: rgba(9, 86, 214, 0.42); }
.sfp-part-engineer { --sfp-c1: #0956D6; --sfp-c2: #067A4F; --sfp-soft1: #E6F0FF; --sfp-soft2: #E4FBF1; --sfp-line: rgba(9, 86, 214, 0.42); }
.sfp-part-qa { --sfp-c1: #067A4F; --sfp-c2: #0B6E83; --sfp-soft1: #E4FBF1; --sfp-soft2: #E0F8FC; --sfp-line: rgba(6, 122, 79, 0.42); }
.sfp-part-reviewer { --sfp-c1: #5B34D6; --sfp-c2: #0956D6; --sfp-soft1: #F0EBFF; --sfp-soft2: #E6F0FF; --sfp-line: rgba(91, 52, 214, 0.42); }
.sfp-part-security { --sfp-c1: #0B6E83; --sfp-c2: #0956D6; --sfp-soft1: #E0F8FC; --sfp-soft2: #E6F0FF; --sfp-line: rgba(11, 110, 131, 0.44); }
.sfp-part-release { --sfp-c1: #0956D6; --sfp-c2: #C83714; --sfp-soft1: #E6F0FF; --sfp-soft2: #FFF0EA; --sfp-line: rgba(9, 86, 214, 0.42); }
.sfp-part-retro { --sfp-c1: #9A5B00; --sfp-c2: #0B6E83; --sfp-soft1: #FFF6DC; --sfp-soft2: #E0F8FC; --sfp-line: rgba(154, 91, 0, 0.45); }

/* Partner palettes — dark（深靛蓝底 + 高饱和亮点缀） */
[data-theme="dark"] .sfp-part-product-manager,
.sfp-root[data-theme="dark"] .sfp-part-product-manager { --sfp-c1: #FFCC4D; --sfp-c2: #FF8A70; --sfp-soft1: rgba(255, 204, 77, 0.16); --sfp-soft2: rgba(255, 138, 112, 0.16); --sfp-line: rgba(255, 204, 77, 0.48); }
[data-theme="dark"] .sfp-part-designer,
.sfp-root[data-theme="dark"] .sfp-part-designer { --sfp-c1: #FF8A70; --sfp-c2: #B79CFF; --sfp-soft1: rgba(255, 107, 74, 0.16); --sfp-soft2: rgba(139, 107, 255, 0.2); --sfp-line: rgba(255, 138, 112, 0.48); }
[data-theme="dark"] .sfp-part-architect,
.sfp-root[data-theme="dark"] .sfp-part-architect { --sfp-c1: #5BA0FF; --sfp-c2: #38D9F5; --sfp-soft1: rgba(91, 160, 255, 0.18); --sfp-soft2: rgba(6, 182, 212, 0.16); --sfp-line: rgba(91, 160, 255, 0.48); }
[data-theme="dark"] .sfp-part-engineer,
.sfp-root[data-theme="dark"] .sfp-part-engineer { --sfp-c1: #5BA0FF; --sfp-c2: #34D399; --sfp-soft1: rgba(91, 160, 255, 0.18); --sfp-soft2: rgba(16, 185, 129, 0.16); --sfp-line: rgba(91, 160, 255, 0.48); }
[data-theme="dark"] .sfp-part-qa,
.sfp-root[data-theme="dark"] .sfp-part-qa { --sfp-c1: #34D399; --sfp-c2: #38D9F5; --sfp-soft1: rgba(16, 185, 129, 0.16); --sfp-soft2: rgba(6, 182, 212, 0.16); --sfp-line: rgba(52, 211, 153, 0.48); }
[data-theme="dark"] .sfp-part-reviewer,
.sfp-root[data-theme="dark"] .sfp-part-reviewer { --sfp-c1: #B79CFF; --sfp-c2: #5BA0FF; --sfp-soft1: rgba(139, 107, 255, 0.2); --sfp-soft2: rgba(91, 160, 255, 0.18); --sfp-line: rgba(183, 156, 255, 0.48); }
[data-theme="dark"] .sfp-part-security,
.sfp-root[data-theme="dark"] .sfp-part-security { --sfp-c1: #38D9F5; --sfp-c2: #5BA0FF; --sfp-soft1: rgba(6, 182, 212, 0.16); --sfp-soft2: rgba(91, 160, 255, 0.18); --sfp-line: rgba(56, 217, 245, 0.48); }
[data-theme="dark"] .sfp-part-release,
.sfp-root[data-theme="dark"] .sfp-part-release { --sfp-c1: #5BA0FF; --sfp-c2: #FF8A70; --sfp-soft1: rgba(91, 160, 255, 0.18); --sfp-soft2: rgba(255, 107, 74, 0.16); --sfp-line: rgba(91, 160, 255, 0.48); }
[data-theme="dark"] .sfp-part-retro,
.sfp-root[data-theme="dark"] .sfp-part-retro { --sfp-c1: #FFCC4D; --sfp-c2: #38D9F5; --sfp-soft1: rgba(255, 176, 32, 0.16); --sfp-soft2: rgba(6, 182, 212, 0.16); --sfp-line: rgba(255, 204, 77, 0.48); }

/* ==========================================================================
   Page header + lens tabs
   ========================================================================== */
.sfp-pagehead {
  flex: none;
  height: 54px;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 24px;
  background: var(--sf-surface);
  border-bottom: 1px solid var(--sf-hairline);
  position: relative;
  z-index: 2;
}
.sfp-pagehead-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.sfp-page-title { margin: 0; font-size: 24px; line-height: 32px; font-weight: 700; letter-spacing: 0.02em; color: var(--sf-ink); }
.sfp-count { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-lens-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 8px;
  padding: 4px;
  border-radius: 12px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
}
.sfp-lens-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  padding: 5px 16px;
  border-radius: 9px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 160ms ease, color 160ms ease, border-color 160ms ease;
}
.sfp-lens-tab:hover { color: var(--sf-ink); background: var(--sf-surface-hover); }
.sfp-lens-tab[data-active="true"] {
  color: var(--sf-ink);
  font-weight: 600;
  background: var(--sf-surface);
  border-color: var(--sfp-gold-line);
  box-shadow: var(--sf-shadow-sm);
}
.sfp-pagehead-right {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  white-space: nowrap;
}
.sfp-preview-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--sfp-gold-1); box-shadow: 0 0 0 3px var(--sf-warn-soft); flex: none; }

.sfp-stage { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; position: relative; }

/* ==========================================================================
   Lens ① — partner gallery
   ========================================================================== */
.sfp-gallery-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 24px 18px; }
.sfp-gallery-inner { max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }

.sfp-she-band {
  position: relative;
  flex: none;
  height: 72px;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 16px 0 18px;
  border-radius: 16px;
  border: 1px solid var(--sfp-gold-line);
  background: linear-gradient(100deg, var(--sf-surface) 0%, var(--sf-surface) 54%, var(--sf-surface-subtle) 100%);
  box-shadow: var(--sf-shadow-sm);
  overflow: hidden;
}
.sfp-she-band::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
  background: linear-gradient(180deg, var(--sfp-gold-2), var(--sf-accent));
}
.sfp-she-band-wash {
  position: absolute;
  right: 140px;
  top: -66px;
  width: 560px;
  height: 230px;
  object-fit: cover;
  opacity: 0.24;
  -webkit-mask-image: linear-gradient(90deg, rgba(0, 0, 0, 0) 0%, #000 34%, #000 68%, rgba(0, 0, 0, 0) 100%);
  mask-image: linear-gradient(90deg, rgba(0, 0, 0, 0) 0%, #000 34%, #000 68%, rgba(0, 0, 0, 0) 100%);
  pointer-events: none;
  user-select: none;
}
[data-theme="dark"] .sfp-she-band-wash { opacity: 0.14; }
.sfp-she-avatar {
  position: relative;
  z-index: 1;
  flex: none;
  width: 52px;
  height: 52px;
  border-radius: 14px;
  overflow: hidden;
  border: 1px solid var(--sfp-gold-line-strong);
  background: var(--sf-surface-subtle);
  box-shadow: 0 4px 12px rgba(28, 24, 16, 0.18);
}
.sfp-she-avatar-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: 50% 20%;
  transform: scale(2.6);
  transform-origin: 42% 21%;
}
.sfp-she-band-text { position: relative; z-index: 1; flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sfp-she-band-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfp-she-band-name { font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sf-ink); letter-spacing: 0.02em; white-space: nowrap; }
.sfp-she-band-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--sfp-gold-1); flex: none; }
.sfp-she-band-status { font-size: 15px; line-height: 22px; color: var(--sf-ink); font-weight: 500; white-space: nowrap; }
.sfp-she-band-sub { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sfp-she-band-cta.sf-ui-btn { position: relative; z-index: 1; flex: none; border-color: var(--sfp-gold-line-strong); background: var(--sf-surface); color: var(--sf-ink); font-weight: 600; }
.sfp-she-band-cta.sf-ui-btn:hover:not(:disabled) { background: var(--sf-warn-soft); border-color: var(--sfp-gold-1); }

.sfp-gallery-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 14px; align-items: stretch; }
.sfp-gallery-static .sfp-card { animation: none !important; opacity: 1 !important; transform: none !important; }
.sfp-card--span3 { grid-column: span 3; }
.sfp-card--span4 { grid-column: span 4; }
.sfp-card--span5 { grid-column: span 5; }
.sfp-card--span7 { grid-column: span 7; }
.sfp-card {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-radius: 16px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  overflow: hidden;
  animation: sfp-rise 440ms cubic-bezier(0.22, 1, 0.36, 1) both;
  animation-delay: calc(var(--sfp-i, 0) * 60ms + 30ms);
  transition: border-color 200ms ease, box-shadow 220ms ease;
}
.sfp-card[data-partner="product-manager"],
.sfp-card[data-partner="designer"],
.sfp-card[data-partner="architect"],
.sfp-card[data-partner="engineer"],
.sfp-card[data-partner="qa"],
.sfp-card[data-partner="reviewer"],
.sfp-card[data-partner="security"],
.sfp-card[data-partner="release"],
.sfp-card[data-partner="retro"] { --sfp-band-h: 118px; }
.sfp-card:hover { border-color: var(--sfp-line); box-shadow: var(--sfp-card-hover-shadow); }
.sfp-card-hit {
  appearance: none;
  display: flex;
  flex-direction: column;
  flex: 1;
  width: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.sfp-card-hit:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: -2px; }
.sfp-card-body { flex: 1; display: flex; flex-direction: column; gap: 3px; padding: 9px 14px 8px; min-width: 0; }
.sfp-card-title-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.sfp-card-name { font-size: 20px; line-height: 28px; font-weight: 700; color: var(--sf-ink); letter-spacing: 0.01em; }
.sfp-card-index { font-family: var(--sf-font-mono, ui-monospace, monospace); font-size: 15px; line-height: 22px; color: var(--sfp-gold-text); letter-spacing: 0.06em; flex: none; }
.sfp-card-tagline { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-card-meta { position: relative; margin-top: 2px; padding-left: 20px; font-size: 15px; line-height: 22px; color: var(--sf-ink); font-weight: 500; }
.sfp-card-meta::before { content: ""; position: absolute; left: 0; top: 10px; width: 13px; height: 2px; border-radius: 2px; background: var(--sfp-c1); }
.sfp-card-actions { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 12px 9px; border-top: 1px solid var(--sf-hairline); }
.sfp-card-actions .sf-ui-btn { flex: none; }
.sfp-card-rev-btn.sf-ui-btn { color: var(--sfp-c1); font-weight: 600; }
.sfp-card-rev-btn.sf-ui-btn:hover:not(:disabled) { background: var(--sfp-soft1); color: var(--sf-ink); }

@keyframes sfp-rise {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: none; }
}

/* ==========================================================================
   Craft art + seals
   ========================================================================== */
.sfp-art { position: relative; overflow: hidden; background: linear-gradient(135deg, #e8f1f6, #f6f2ea); }
.sfp-art.sfp-art-wash {
  background:
    radial-gradient(72% 86% at 16% 12%, rgba(255, 255, 255, 0.62) 0%, rgba(255, 255, 255, 0) 64%),
    radial-gradient(64% 78% at 84% 82%, var(--sfp-wash-b, #f6f2ea) 0%, rgba(255, 255, 255, 0) 74%),
    linear-gradient(135deg, var(--sfp-wash-a, #e8f1f6) 0%, var(--sfp-wash-b, #f6f2ea) 100%);
}
.sfp-wash-0 { --sfp-wash-a: #e8f1f6; --sfp-wash-b: #f6f2ea; }
.sfp-wash-1 { --sfp-wash-a: #e6f2ee; --sfp-wash-b: #f7f4ec; }
.sfp-wash-2 { --sfp-wash-a: #fbece6; --sfp-wash-b: #faf5ee; }
.sfp-wash-3 { --sfp-wash-a: #efeaf7; --sfp-wash-b: #f8f5f0; }
.sfp-wash-4 { --sfp-wash-a: #eaf3f8; --sfp-wash-b: #f3efe4; }
.sfp-wash-5 { --sfp-wash-a: #eef4e8; --sfp-wash-b: #f8f3e8; }
.sfp-wash-6 { --sfp-wash-a: #f6eef2; --sfp-wash-b: #f7f2ea; }
.sfp-wash-7 { --sfp-wash-a: #e9f0f4; --sfp-wash-b: #f4efe6; }
.sfp-wash-8 { --sfp-wash-a: #eaeef8; --sfp-wash-b: #f7f1e9; }
.sfp-wash-9 { --sfp-wash-a: #e6f2f2; --sfp-wash-b: #f6f0e6; }
[data-theme="dark"] .sfp-art { background: linear-gradient(135deg, #17263a, #1b2533); }
[data-theme="dark"] .sfp-wash-0 { --sfp-wash-a: #17263a; --sfp-wash-b: #1b2533; }
[data-theme="dark"] .sfp-wash-1 { --sfp-wash-a: #162b2a; --sfp-wash-b: #1d2726; }
[data-theme="dark"] .sfp-wash-2 { --sfp-wash-a: #2a2023; --sfp-wash-b: #232326; }
[data-theme="dark"] .sfp-wash-3 { --sfp-wash-a: #22203a; --sfp-wash-b: #202331; }
[data-theme="dark"] .sfp-wash-4 { --sfp-wash-a: #16283b; --sfp-wash-b: #22252c; }
[data-theme="dark"] .sfp-wash-5 { --sfp-wash-a: #1c2a22; --sfp-wash-b: #25261f; }
[data-theme="dark"] .sfp-wash-6 { --sfp-wash-a: #2a1f26; --sfp-wash-b: #252226; }
[data-theme="dark"] .sfp-wash-7 { --sfp-wash-a: #172631; --sfp-wash-b: #25231f; }
[data-theme="dark"] .sfp-wash-8 { --sfp-wash-a: #1b2238; --sfp-wash-b: #252320; }
[data-theme="dark"] .sfp-wash-9 { --sfp-wash-a: #162b2d; --sfp-wash-b: #25231f; }
.sfp-art-wash-layer { position: absolute; inset: 0; background: radial-gradient(60% 50% at 20% 20%, rgba(255,255,255,0.38), rgba(255,255,255,0) 70%), radial-gradient(55% 50% at 85% 80%, rgba(255,255,255,0.28), rgba(255,255,255,0) 70%); }
.sfp-art-craft { display: none; }
.sfp-art-band { flex: none; height: var(--sfp-band-h, 150px); border-bottom: 1px solid var(--sf-hairline); }
.sfp-art-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: var(--sfp-art-pos, 50% 50%);
  transform: scale(var(--sfp-art-zoom, 1.1));
  transition: transform 520ms cubic-bezier(0.22, 1, 0.36, 1), filter 300ms ease;
  filter: saturate(0.95) contrast(0.98);
}
.sfp-art-veil {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(90% 90% at 6% 0%, var(--sfp-soft1) 0%, rgba(0, 0, 0, 0) 58%),
    radial-gradient(80% 80% at 100% 100%, var(--sfp-soft2) 0%, rgba(0, 0, 0, 0) 60%),
    linear-gradient(180deg, rgba(255, 255, 255, 0.02) 34%, rgba(255, 255, 255, 0.12) 100%);
}
[data-theme="dark"] .sfp-art-img { filter: brightness(0.82) saturate(0.88) contrast(1.02); }
[data-theme="dark"] .sfp-art-veil {
  background:
    radial-gradient(90% 90% at 6% 0%, var(--sfp-soft1) 0%, rgba(0, 0, 0, 0) 58%),
    radial-gradient(80% 80% at 100% 100%, var(--sfp-soft2) 0%, rgba(0, 0, 0, 0) 60%),
    linear-gradient(180deg, rgba(6, 9, 14, 0.24) 0%, rgba(6, 9, 14, 0.7) 100%);
}
.sfp-art-craft {
  position: absolute;
  left: 12px;
  top: 10px;
  z-index: 2;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: #fffdf6;
  background: rgba(13, 19, 25, 0.58);
  border: 1px solid rgba(255, 246, 228, 0.3);
  letter-spacing: 0.04em;
  white-space: nowrap;
}
.sfp-art-seal {
  position: absolute;
  right: 12px;
  bottom: 10px;
  z-index: 2;
  width: 64px;
  height: 64px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 16px;
  background: var(--sfp-art-seal-bg, rgba(255, 252, 244, 0.92));
  border: 1px solid var(--sfp-gold-line-strong);
  box-shadow: 0 6px 16px rgba(10, 12, 16, 0.24);
  color: var(--sfp-c1);
}
.sfp-art-banner .sfp-art-seal { width: 48px; height: 48px; right: 8px; bottom: 8px; border-radius: 12px; }
.sfp-art-line {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  z-index: 2;
  background: linear-gradient(90deg, var(--sfp-c1), var(--sfp-c2), var(--sfp-gold-2));
  opacity: 0.86;
}
.sfp-art-banner { width: 100%; height: 100%; border-radius: 12px; border: 1px solid var(--sf-hairline); }
.sfp-card:hover .sfp-art-img { transform: scale(calc(var(--sfp-art-zoom, 1.1) * 1.02)); }

.sfp-seal { display: block; overflow: visible; }
.sfp-seal-frame { stroke: var(--sfp-gold-1); opacity: 0.7; }
.sfp-seal-line { stroke: currentColor; }
.sfp-seal-accent { stroke: currentColor; }
.sfp-seal-dot { fill: var(--sfp-gold-1); stroke: none; }

/* ==========================================================================
   Lens ② — partner detail
   ========================================================================== */
.sfp-detail-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 24px 16px; }
.sfp-detail-inner { max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }

.sfp-id-banner {
  position: relative;
  flex-wrap: wrap;
  display: flex;
  align-items: stretch;
  gap: 14px;
  padding: 12px 14px;
  border-radius: 16px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  overflow: hidden;
}
.sfp-id-banner::after {
  content: "";
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  width: 38%;
  background: radial-gradient(84% 130% at 100% 0%, var(--sfp-soft1) 0%, rgba(0, 0, 0, 0) 70%);
  pointer-events: none;
}
.sfp-banner-art-wrap { flex: none; width: 206px; height: 132px; position: relative; z-index: 1; }
.sfp-banner-text { flex: 1 1 360px; min-width: 0; display: flex; flex-direction: column; justify-content: center; gap: 5px; position: relative; z-index: 1; }
.sfp-banner-name { margin: 0; font-size: 24px; line-height: 32px; font-weight: 700; color: var(--sf-ink); letter-spacing: 0.01em; }
.sfp-banner-intro { margin: 0; font-size: 15px; line-height: 23px; color: var(--sf-ink-2); max-width: 720px; }
.sfp-banner-scenes { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
.sfp-banner-scenes-label { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); margin-right: 2px; }
.sfp-scene-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 10px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink);
  background: var(--sfp-soft1);
  border: 1px solid var(--sfp-line);
}
.sfp-banner-craft { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); margin-left: 4px; }
.sfp-banner-role { flex: none; display: flex; flex-direction: column; align-items: flex-end; justify-content: center; gap: 6px; position: relative; z-index: 1; min-width: 220px; max-width: 320px; }
.sfp-role-current { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); text-align: right; }
.sfp-role-panel {
  flex: 0 0 100%;
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  padding-top: 10px;
  margin-top: 2px;
  border-top: 1px solid var(--sf-hairline);
}
.sfp-role-panel-label { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); font-weight: 500; }
.sfp-role-options { display: flex; flex-wrap: wrap; gap: 8px; }
.sfp-role-opt {
  appearance: none;
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  padding: 5px 12px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink);
  cursor: pointer;
  text-align: left;
}
.sfp-role-opt:hover { border-color: var(--sfp-line); background: var(--sf-surface-hover); }
.sfp-role-opt[data-active="true"] { border-color: var(--sfp-c1); background: var(--sfp-soft1); box-shadow: inset 0 0 0 1px var(--sfp-c1); }
.sfp-role-opt-label { font-size: 15px; line-height: 22px; font-weight: 600; }
.sfp-role-opt-hint { font-size: 15px; line-height: 20px; color: var(--sf-ink-2); font-weight: 400; }

.sfp-inline-notice {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: fit-content;
  padding: 4px 10px;
  border-radius: 8px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ok);
  background: var(--sf-ok-soft);
  border: 1px solid var(--sf-ok-border);
}
.sfp-role-panel .sfp-inline-notice { flex-basis: 100%; }

.sfp-detail-tabs-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.sfp-detail-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
}
.sfp-detail-tab {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  padding: 5px 14px;
  border-radius: 9px;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-detail-tab:hover { color: var(--sf-ink); background: var(--sf-surface-hover); }
.sfp-detail-tab[data-active="true"] {
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-weight: 600;
  border-color: var(--sfp-gold-line);
  box-shadow: var(--sf-shadow-sm);
}
.sfp-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--sf-surface-well);
  font-size: 15px;
  line-height: 20px;
  font-weight: 500;
  color: var(--sf-ink-2);
}
.sfp-detail-tab[data-active="true"] .sfp-tab-count { background: var(--sf-accent-soft); color: var(--sf-ink); }
.sfp-detail-body { display: flex; flex-direction: column; gap: 8px; min-height: 0; }

.sfp-fn-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sfp-filter-chips { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfp-filter-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-filter-chip:hover { color: var(--sf-ink); border-color: var(--sf-border-strong); }
.sfp-filter-chip[data-active="true"] { color: var(--sf-ink); font-weight: 600; border-color: var(--sfp-gold-line-strong); background: var(--sf-warn-soft); }
.sfp-chip-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--sf-surface-well);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 20px;
  font-weight: 500;
}
.sfp-filter-chip[data-active="true"] .sfp-chip-count { background: var(--sf-surface); color: var(--sf-ink); }
.sfp-fn-toolbar-actions { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; }

.sfp-import-panel {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border-radius: 10px;
  border: 1px dashed var(--sfp-gold-line-strong);
  background: var(--sf-surface-subtle);
}
.sfp-file-label {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border-radius: 8px;
  border: 1px solid var(--sf-border-strong);
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
}
.sfp-file-label:hover { background: var(--sf-surface-hover); }
.sfp-file-label:focus-within { outline: 2px solid var(--sf-accent); outline-offset: 2px; }
.sfp-file-input { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; pointer-events: none; }
.sfp-import-note { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-fn-created { width: fit-content; }

.sfp-fn-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-items: stretch; }
.sfp-fn-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-radius: 14px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  overflow: hidden;
  transition: border-color 180ms ease, box-shadow 200ms ease;
}
.sfp-fn-card:hover { border-color: var(--sfp-line); box-shadow: var(--sfp-card-hover-shadow); }
.sfp-fn-band { flex: none; height: 5px; background: linear-gradient(90deg, var(--sfp-c1), var(--sfp-c2) 58%, var(--sfp-gold-2)); }
.sfp-fn-body { flex: 1; display: flex; flex-direction: column; gap: 7px; padding: 11px 14px 4px; min-width: 0; }
.sfp-fn-head { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.sfp-fn-seal {
  flex: none;
  width: 42px;
  height: 42px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 11px;
  background: var(--sfp-soft1);
  border: 1px solid var(--sfp-line);
  color: var(--sfp-c1);
}
.sfp-fn-title-wrap { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 4px; }
.sfp-fn-name { margin: 0; font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sf-ink); }
.sfp-fn-tags { display: flex; flex-wrap: wrap; gap: 5px; }
.sfp-status-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: var(--sf-ink-2);
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
  white-space: nowrap;
}
.sfp-status-tag[data-status="published"] { color: var(--sf-ok); background: var(--sf-ok-soft); border-color: var(--sf-ok-border); }
.sfp-status-tag[data-status="review"] { color: var(--sf-warn); background: var(--sf-warn-soft); border-color: var(--sf-warn-border); }
.sfp-fn-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-meta-sep { color: var(--sf-ink-3); }
.sfp-fn-score { display: flex; align-items: center; gap: 8px; font-size: 15px; line-height: 22px; color: var(--sf-ink); font-weight: 500; }
.sfp-fn-score svg { flex: none; color: var(--sf-ink-3); }
.sfp-fn-criteria {
  margin: 0;
  padding-top: 6px;
  border-top: 1px dashed var(--sf-hairline);
  font-size: 15px;
  line-height: 21px;
  color: var(--sf-ink-2);
}
.sfp-fn-criteria-label { font-weight: 600; color: var(--sf-ink); margin-right: 6px; }
.sfp-fn-actions { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 12px 11px; margin-top: 6px; border-top: 1px solid var(--sf-hairline); }
.sfp-empty { padding: 22px; border-radius: 12px; border: 1px dashed var(--sf-hairline); color: var(--sf-ink-2); text-align: center; font-size: 15px; line-height: 22px; }
.sfp-empty-compact { padding: 12px; }

.sfp-memory-grid { display: grid; grid-template-columns: minmax(0, 55fr) minmax(0, 45fr); gap: 14px; align-items: start; }
.sfp-paper-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 14px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  min-width: 0;
}
.sfp-card-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.sfp-section-title { margin: 0; font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sf-ink); }
.sfp-section-note { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-muted-hint { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-principles-input.sf-ui-textarea { min-height: 142px; line-height: 25px; font-size: 16px; padding: 10px 12px; background: var(--sf-surface-well); }
.sfp-principles-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfp-bucket-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 8px; margin-top: 2px; border-top: 1px solid var(--sf-hairline); }
.sfp-bucket-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-memory-right { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.sfp-memory-list { display: flex; flex-direction: column; gap: 8px; }
.sfp-memory-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 11px 9px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  transition: background-color 160ms ease, border-color 160ms ease;
}
.sfp-memory-card.is-disabled { background: var(--sf-surface-subtle); border-style: dashed; }
.sfp-memory-text { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink); }
.sfp-memory-card.is-disabled .sfp-memory-text { color: var(--sf-ink-3); }
.sfp-memory-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sfp-visible-tag { display: inline-flex; align-items: center; gap: 6px; font-size: 15px; line-height: 22px; color: var(--sf-ok); font-weight: 500; }
.sfp-visible-tag[data-disabled="true"] { color: var(--sf-ink-2); }
.sfp-visible-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--sf-ok); flex: none; }
.sfp-visible-tag[data-disabled="true"] .sfp-visible-dot { background: var(--sf-border-strong); }
.sfp-memory-switch .sf-ui-switch-control { padding: 0; }
.sfp-memory-switch .sf-ui-switch-label { color: var(--sf-ink-2); font-weight: 500; }

.sfp-perm-card { gap: 7px; }
.sfp-perm-list { display: flex; flex-direction: column; margin-top: 2px; }
.sfp-perm-row {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.8fr) auto;
  align-items: center;
  gap: 10px;
  padding: 7px 2px;
  border-bottom: 1px solid var(--sf-hairline);
  font-size: 15px;
  line-height: 22px;
}
.sfp-perm-row:last-child { border-bottom: 0; }
.sfp-perm-cap { color: var(--sf-ink); font-weight: 500; }
.sfp-scope-tag {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  padding: 1px 10px;
  border-radius: 999px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
  color: var(--sf-ink-2);
  white-space: nowrap;
}
.sfp-perm-status { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; white-space: nowrap; }
.sfp-perm-status[data-state="allow"] { color: var(--sf-ok); }
.sfp-perm-status[data-state="approval"] { color: var(--sf-warn); }
.sfp-perm-status[data-state="deny"] { color: var(--sf-danger); }
.sfp-status-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--sf-ink-3); flex: none; }
.sfp-perm-status .sfp-status-dot { background: currentColor; box-shadow: 0 0 0 3px var(--sf-surface-subtle); }
.sfp-perm-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 9px;
  margin-top: 3px;
  border-top: 1px solid var(--sf-hairline);
}
.sfp-perm-foot-text { font-size: 15px; line-height: 22px; color: var(--sf-ink); font-weight: 500; }
.sfp-detail-receipt-strip { display: flex; align-items: center; gap: 6px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }

/* ==========================================================================
   Shared side cabin (InspectionPanel) overrides + natural text rows
   ========================================================================== */
.sfp-root .sf-inspection-panel[data-sf-side-panel="inspect"] { top: 118px; bottom: 104px; right: 20px; }
.sfp-panel-note { margin: 0 0 2px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-panel-foot-note { display: inline-flex; align-items: center; gap: 6px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-receipt-list, .sfp-evidence-list { display: flex; flex-direction: column; gap: 10px; }
.sfp-receipt-row, .sfp-evidence-row, .sfp-signoff-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sfp-receipt-head, .sfp-evidence-head, .sfp-signoff-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sfp-receipt-session, .sfp-evidence-name, .sfp-signoff-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-receipt-status { font-size: 15px; line-height: 22px; font-weight: 600; white-space: nowrap; color: var(--sf-ok); }
.sfp-receipt-status[data-status="skipped"] { color: var(--sf-ink-2); }
.sfp-receipt-status[data-status="failed"] { color: var(--sf-danger); }
.sfp-receipt-time, .sfp-signoff-time { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-receipt-detail, .sfp-signoff-note, .sfp-evidence-line { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-evidence-label { display: inline-block; min-width: 38px; color: var(--sf-ink); font-weight: 600; margin-right: 4px; }
.sfp-signoff-signer { font-size: 15px; line-height: 22px; color: var(--sf-ink); font-weight: 500; }
.sfp-signoff-empty {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--sf-warn-soft);
  border: 1px solid var(--sf-warn-border);
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 22px;
}
.sfp-test-detail { display: flex; flex-direction: column; gap: 8px; }
.sfp-test-detail-meta { display: flex; align-items: center; gap: 8px; }
.sfp-test-detail-kind { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-detail-h4 { margin: 2px 0 0; font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sf-ink); }
.sfp-detail-text { margin: 0; font-size: 16px; line-height: 26px; color: var(--sf-ink); }

/* ==========================================================================
   Lens ③ — revision workshop
   ========================================================================== */
.sfp-workshop { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; position: relative; overflow: hidden; }
.sfp-ws-top {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 20px 6px;
  background: var(--sf-surface);
  border-bottom: 1px solid var(--sf-hairline);
}
.sfp-ws-crumbs { display: flex; align-items: center; gap: 6px; min-height: 30px; min-width: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-ws-crumbs .sf-ui-btn { padding-left: 6px; padding-right: 8px; color: var(--sf-ink); flex: none; }
.sfp-crumb-sep { color: var(--sf-ink-3); flex: none; }
.sfp-crumb { white-space: nowrap; flex: none; }
.sfp-crumb-current { font-weight: 600; color: var(--sf-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.sfp-ws-top-right { margin-left: auto; flex: none; display: flex; align-items: center; gap: 8px; }
.sfp-ws-versionbar { display: flex; align-items: center; gap: 12px; min-height: 36px; min-width: 0; padding-left: 24px; padding-right: 24px; box-sizing: border-box; }
.sfp-version-tabs {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 11px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
  flex: none;
}
.sfp-version-tab {
  position: relative;
  overflow: hidden;
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  padding: 4px 12px;
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-version-tab:hover:not(:disabled) { color: var(--sf-ink); background: var(--sf-surface-hover); }
.sfp-version-tab:disabled { opacity: 0.45; cursor: not-allowed; }
.sfp-version-tab[data-active="true"] {
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-weight: 600;
  border-color: var(--sfp-gold-line);
  box-shadow: var(--sf-shadow-sm);
}
.sfp-version-tab.sfp-version-tab-online[data-active="true"] { border-color: var(--sfp-line); }
.sfp-version-tab.is-sweep::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(105deg, rgba(255, 255, 255, 0) 25%, rgba(255, 214, 140, 0.55) 50%, rgba(255, 255, 255, 0) 75%);
  transform: translateX(-120%);
  animation: sfp-gold-sweep 900ms cubic-bezier(0.22, 1, 0.36, 1) 1;
  pointer-events: none;
}
@keyframes sfp-gold-sweep {
  from { transform: translateX(-120%); }
  to { transform: translateX(130%); }
}
.sfp-ws-status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sfp-ws-status .sfp-status-dot { background: currentColor; }
.sfp-ws-status[data-state="warn"] { color: var(--sf-warn); font-weight: 500; }
.sfp-ws-status[data-state="ok"] { color: var(--sf-ok); font-weight: 600; }
.sfp-ws-status[data-state="readonly"] { color: var(--sf-ink-2); }
.sfp-ws-version-right { margin-left: auto; flex: none; display: flex; align-items: center; gap: 10px; }
.sfp-reg-switch .sf-ui-switch-control { padding: 0; }
.sfp-reg-switch .sf-ui-switch-label { color: var(--sf-ink-2); }
.sfp-reg-switch .sf-ui-switch-control[aria-checked="true"] .sf-ui-switch-label { color: var(--sf-ink); font-weight: 600; }

.sfp-ws-body {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 292px minmax(0, 1fr) 372px;
  gap: 12px;
  padding: 10px 24px 8px;
  align-items: stretch;
  overflow: hidden;
}
.sfp-panel {
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  overflow: hidden;
}
.sfp-ws-rail, .sfp-ws-canvas, .sfp-ws-evidence { min-height: 0; }

/* Step rail */
.sfp-rail-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 8px 8px 7px 13px; border-bottom: 1px solid var(--sf-hairline); }
.sfp-rail-title-wrap { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.sfp-rail-title { font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sf-ink); white-space: nowrap; }
.sfp-rail-count { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-rail-head .sf-ui-btn { padding: 3px 8px; flex: none; }
.sfp-step-list { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 8px 8px 10px; display: flex; flex-direction: column; gap: 3px; }
.sfp-step-list::before {
  content: "";
  position: absolute;
  left: 32px;
  top: 22px;
  bottom: 22px;
  width: 1px;
  background: linear-gradient(180deg, var(--sfp-gold-line), var(--sf-hairline) 40%, var(--sf-hairline) 60%, var(--sfp-gold-line));
  pointer-events: none;
}
.sfp-step {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: 10px;
  border: 1px solid transparent;
  padding: 2px 4px 2px 0;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.sfp-step:hover { background: var(--sf-surface-subtle); }
.sfp-step.is-active { background: var(--sfp-soft1); border-color: var(--sfp-line); }
.sfp-step.is-active::before {
  content: "";
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 3px;
  background: linear-gradient(180deg, var(--sf-accent), var(--sfp-gold-2));
}
.sfp-step-hit {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 2px 7px 8px;
  margin: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  border-radius: 8px;
}
.sfp-step-hit:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: -2px; }
.sfp-step-dot {
  position: relative;
  z-index: 1;
  flex: none;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  font-family: var(--sf-font-mono, ui-monospace, monospace);
  font-size: 15px;
  line-height: 1;
  font-weight: 600;
  color: var(--sf-ink-2);
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  box-shadow: 0 0 0 3px var(--sf-surface);
}
.sfp-step.is-active .sfp-step-dot { color: var(--sf-btn-primary-fg); background: var(--sf-accent); border-color: var(--sf-accent); }
.sfp-step-text { font-size: 15px; line-height: 21px; color: var(--sf-ink); padding-top: 3px; overflow-wrap: anywhere; }
.sfp-step.is-active .sfp-step-text { font-weight: 600; }
.sfp-step-actions { flex: none; display: flex; align-items: center; gap: 1px; width: 0; overflow: hidden; opacity: 0; transition: opacity 140ms ease; }
.sfp-step:hover .sfp-step-actions,
.sfp-step.is-active .sfp-step-actions,
.sfp-step:focus-within .sfp-step-actions { opacity: 1; width: auto; overflow: visible; }
.sfp-icon-btn {
  appearance: none;
  width: 22px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.sfp-icon-btn:hover:not(:disabled) { background: var(--sf-surface); color: var(--sf-ink); }
.sfp-icon-btn:disabled { opacity: 0.32; cursor: not-allowed; }
.sfp-undo-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 10px 9px;
  padding: 6px 9px;
  border-radius: 9px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  min-width: 0;
}
.sfp-undo-bar.is-hint { border-color: var(--sf-warn-border); background: var(--sf-warn-soft); color: var(--sf-warn); }
.sfp-undo-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sfp-link-btn {
  appearance: none;
  flex: none;
  border: 0;
  background: transparent;
  padding: 2px 6px;
  border-radius: 6px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--sf-accent);
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 3px;
}
.sfp-link-btn:hover:not(:disabled) { background: var(--sf-accent-soft); }

/* Step editor canvas */
.sfp-middle-tabs {
  flex: none;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 3px;
  padding: 4px 6px;
  border-bottom: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sfp-middle-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  padding: 4px 6px;
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-middle-tab:hover { color: var(--sf-ink); background: var(--sf-surface-hover); }
.sfp-middle-tab[data-active="true"] {
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-weight: 600;
  border-color: var(--sfp-gold-line);
  box-shadow: var(--sf-shadow-sm);
}
.sfp-canvas-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 8px 12px 10px; display: flex; flex-direction: column; gap: 7px; }
.sfp-step-editor-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
.sfp-step-no { flex: none; font-family: var(--sf-font-mono, ui-monospace, monospace); font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sf-accent); letter-spacing: 0.04em; }
.sfp-sep-dot { flex: none; color: var(--sf-ink-3); font-size: 15px; line-height: 22px; }
.sfp-step-name-input.sf-ui-input { flex: 1; min-width: 0; font-size: 18px; line-height: 26px; font-weight: 600; padding: 5px 10px; background: var(--sf-surface); }
.sfp-type-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfp-type-label { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); font-weight: 500; white-space: nowrap; }
.sfp-type-chips { display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.sfp-evidence-check {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  white-space: nowrap;
  cursor: pointer;
}
.sfp-evidence-check input { width: 16px; height: 16px; margin: 0; accent-color: var(--sf-accent); }
.sfp-mat-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 3px 10px;
  border-radius: 8px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.sfp-mat-chip:hover:not(:disabled) { color: var(--sf-ink); border-color: var(--sf-border-strong); }
.sfp-mat-chip[data-active="true"] { color: var(--sf-ink); font-weight: 600; background: var(--sf-accent-soft); border-color: var(--sfp-line); box-shadow: inset 0 0 0 1px var(--sfp-line); }
.sfp-mat-chip:disabled { opacity: 0.5; cursor: not-allowed; }
.sfp-field-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.sfp-field-label-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.sfp-field-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-field-hint { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-prompt-canvas { position: relative; border-radius: 12px; }
.sfp-prompt-canvas .sf-ui-textarea { min-height: 112px; padding: 9px 13px 13px; font-size: 16px; line-height: 24px; background: var(--sf-surface-well); border-radius: 12px; }
.sfp-prompt-canvas.is-focused .sf-ui-textarea { background: var(--sf-surface); }
.sfp-prompt-sea {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 0;
  height: 2px;
  border-radius: 2px;
  background: linear-gradient(90deg, rgba(0, 0, 0, 0) 0%, var(--sf-accent) 16%, var(--sfp-gold-2) 82%, rgba(0, 0, 0, 0) 100%);
  opacity: 0.38;
  transform: scaleX(0.94);
  transition: opacity 180ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
}
.sfp-prompt-canvas.is-focused .sfp-prompt-sea { opacity: 1; transform: scaleX(1); box-shadow: 0 0 10px var(--sf-accent-border); }

.sfp-constraints {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 10px 8px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  min-width: 0;
}
.sfp-constraints-title { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-constraints-hint { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); font-weight: 400; white-space: nowrap; }
.sfp-ref-row { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.sfp-ref-label { flex: none; font-size: 15px; line-height: 28px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-ref-chips { flex: 1; min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
.sfp-ref-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
  white-space: nowrap;
}
.sfp-ref-remove {
  appearance: none;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  margin-right: -4px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--sf-ink-2);
  cursor: pointer;
}
.sfp-ref-remove:hover { background: var(--sf-surface-hover); color: var(--sf-ink); }
.sfp-ref-select .sf-select-trigger { min-height: 28px; padding: 2px 8px; font-size: 15px; line-height: 22px; border-radius: 999px; }
.sfp-criteria-block { display: flex; flex-direction: column; gap: 4px; }
.sfp-criteria-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sfp-gate-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--sf-warn-border);
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  white-space: nowrap;
}
.sfp-criteria-same { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-criteria-input.sf-ui-textarea { min-height: 52px; padding: 7px 11px; font-size: 16px; line-height: 23px; background: var(--sf-surface); }
.sfp-body-input.sf-ui-textarea { min-height: 140px; padding: 9px 11px; font-size: 16px; line-height: 24px; background: var(--sf-surface-well); }
.sfp-boundary-input.sf-ui-textarea { min-height: 102px; padding: 8px 11px; font-size: 16px; line-height: 23px; background: var(--sf-surface-well); }
.sfp-boundary-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
.sfp-body-panel, .sfp-reasons-panel { gap: 9px; }
.sfp-reasons-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfp-revision-history {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid var(--sf-hairline);
}
.sfp-revision-history-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-history-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 8px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  cursor: pointer;
}
.sfp-history-chip strong { font-weight: 600; color: var(--sf-ink); }
.sfp-history-chip[data-active="true"] { border-color: var(--sfp-gold-line-strong); background: var(--sf-warn-soft); }
.sfp-history-chip:disabled { opacity: 0.45; cursor: not-allowed; }

/* Right evidence column */
.sfp-ev-head { flex: none; display: flex; flex-direction: column; gap: 6px; padding: 8px 10px 7px; border-bottom: 1px solid var(--sf-hairline); }
.sfp-right-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 3px; padding: 3px; border-radius: 11px; background: var(--sf-surface-subtle); border: 1px solid var(--sf-hairline); }
.sfp-right-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  padding: 4px 8px;
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-right-tab:hover { color: var(--sf-ink); background: var(--sf-surface-hover); }
.sfp-right-tab[data-active="true"] { background: var(--sf-surface); color: var(--sf-ink); font-weight: 600; border-color: var(--sfp-gold-line); box-shadow: var(--sf-shadow-sm); }
.sfp-regression-warn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 9px;
  border: 1px solid var(--sf-warn-border);
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.sfp-ev-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 9px 11px 11px; display: flex; flex-direction: column; gap: 7px; }
.sfp-order-note {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  border-radius: 9px;
  background: var(--sf-accent-soft);
  border: 1px solid var(--sf-accent-border);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
}
.sfp-order-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--sf-accent); flex: none; }
.sfp-test-set { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfp-test-submit-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sfp-test-count { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-honest-line { margin: 0; display: flex; align-items: flex-start; gap: 6px; font-size: 15px; line-height: 21px; color: var(--sf-ink-2); }
.sfp-honest-line svg { flex: none; margin-top: 2px; color: var(--sfp-gold-1); }
.sfp-test-list { display: flex; flex-direction: column; gap: 5px; }
.sfp-test-row {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 9px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
  text-align: left;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.sfp-test-row:hover { background: var(--sf-surface-hover); border-color: var(--sf-border-strong); }
.sfp-test-row[data-active="true"] { border-color: var(--sfp-gold-line-strong); background: var(--sf-warn-soft); }
.sfp-test-row svg { flex: none; color: var(--sf-ink-3); }
.sfp-test-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sfp-result-tag {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 48px;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  white-space: nowrap;
  color: var(--sf-ok);
  background: var(--sf-ok-soft);
  border: 1px solid var(--sf-ok-border);
}
.sfp-result-tag[data-result="fail"] { color: var(--sf-warn); background: var(--sf-warn-soft); border-color: var(--sf-warn-border); }

.sfp-scorecard {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 2px;
  padding: 7px 9px 8px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sfp-score-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 2px; }
.sfp-score-title { font-size: 15px; line-height: 22px; font-weight: 700; color: var(--sf-ink); }
.sfp-score-sub { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-score-row {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr) auto;
  align-items: center;
  gap: 6px;
  padding: 2px 4px;
  border-radius: 6px;
  font-size: 15px;
  line-height: 22px;
}
.sfp-score-row[data-trend="down"] { background: var(--sf-warn-soft); border: 1px solid var(--sf-warn-border); }
.sfp-score-label { color: var(--sf-ink-2); white-space: nowrap; }
.sfp-score-row[data-trend="down"] .sfp-score-label { color: var(--sf-warn); font-weight: 600; }
.sfp-score-values { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.sfp-score-before { color: var(--sf-ink-2); }
.sfp-arrow { color: var(--sf-ink-3); }
.sfp-score-after { color: var(--sf-ink); font-weight: 600; }
.sfp-delta { font-weight: 600; white-space: nowrap; color: var(--sf-ok); }
.sfp-delta[data-trend="down"] { color: var(--sf-warn); }

.sfp-diff-list { display: flex; flex-direction: column; gap: 7px; }
.sfp-diff-card { display: flex; flex-direction: column; gap: 3px; padding: 8px 10px 6px; border-radius: 10px; border: 1px solid var(--sf-hairline); background: var(--sf-surface); }
.sfp-diff-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-diff-detail { margin: 0; font-size: 15px; line-height: 21px; color: var(--sf-ink-2); }
.sfp-diff-locate.sf-ui-btn { align-self: flex-start; padding: 2px 6px; margin-left: -6px; color: var(--sf-accent); font-weight: 600; }
.sfp-diff-summary { padding: 6px 9px; border-radius: 9px; background: var(--sf-surface-subtle); border: 1px solid var(--sf-hairline); font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }

/* Inline gate + dock strips + decision dock */
.sfp-gate-panel {
  position: absolute;
  left: 24px;
  right: 24px;
  bottom: 56px;
  z-index: 15;
  max-height: min(42vh, 320px);
  overflow-y: auto;
  margin: 0;
  padding: 5px 12px 6px;
  border-radius: 14px;
  border: 1px solid var(--sfp-gold-line-strong);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-md);
  display: flex;
  flex-direction: column;
  gap: 3px;
  animation: sfp-gate-in 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes sfp-gate-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.sfp-gate-head { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; min-height: 32px; }
.sfp-gate-title { font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sf-ink); }
.sfp-gate-version {
  display: inline-flex;
  align-items: center;
  padding: 1px 9px;
  border-radius: 999px;
  background: var(--sf-warn-soft);
  border: 1px solid var(--sf-warn-border);
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  white-space: nowrap;
}
.sfp-gate-preview { margin-left: auto; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }
.sfp-gate-body { display: flex; align-items: stretch; gap: 10px; min-width: 0; }
.sfp-gate-summary-wrap { flex: 1 1 42%; min-width: 0; display: flex; flex-direction: column; gap: 0; }
.sfp-gate-summary-title { font-size: 15px; line-height: 21px; font-weight: 600; color: var(--sf-ink); }
.sfp-gate-summary { margin: 0; font-size: 15px; line-height: 21px; color: var(--sf-ink-2); }
.sfp-gate-diff-list {
  margin: 0;
  padding: 0 0 0 16px;
  max-height: 42px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0;
  font-size: 15px;
  line-height: 21px;
  color: var(--sf-ink-2);
}
.sfp-gate-diff-list li { margin: 0; }
.sfp-criteria-compare {
  flex: 1 1 58%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px 9px 5px;
  border-radius: 10px;
  border: 1px solid var(--sf-warn-border);
  background: var(--sf-warn-soft);
}
.sfp-criteria-lines-scroll {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-width: 0;
  max-height: 78px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.sfp-criteria-compare-title { display: flex; align-items: center; gap: 6px; font-size: 15px; line-height: 22px; font-weight: 700; color: var(--sf-warn); }
.sfp-criteria-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 7px; font-size: 15px; line-height: 22px; min-width: 0; }
.sfp-criteria-label {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 5px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  color: var(--sf-ink-2);
  font-weight: 600;
  white-space: nowrap;
}
.sfp-criteria-label.is-new { color: var(--sf-warn); border-color: var(--sf-warn-border); }
.sfp-criteria-arrow { color: var(--sf-ink-2); flex: none; }
.sfp-criteria-scope { color: var(--sf-warn); font-weight: 600; flex: none; }
.sfp-criteria-old { color: var(--sf-ink-2); }
.sfp-criteria-new { color: var(--sf-ink); font-weight: 600; }
.sfp-criteria-line.is-extra { padding-top: 2px; border-top: 1px dashed var(--sf-warn-border); }
.sfp-criteria-compare.is-multi .sfp-criteria-line { line-height: 19px; gap: 0 7px; }
.sfp-criteria-compare.is-multi .sfp-criteria-label { line-height: 17px; }
.sfp-criteria-compare.is-multi .sfp-criteria-line.is-extra { padding-top: 1px; }
.sfp-gate-criteria-same { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-gate-warn { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-warn); }
.sfp-gate-foot { display: flex; align-items: center; justify-content: flex-start; gap: 6px 14px; flex-wrap: wrap; margin-top: 0; }
.sfp-gate-note { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-gate-actions { display: inline-flex; align-items: center; gap: 7px; margin-left: 6px; flex: none; }

.sfp-dock-strip {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0 20px 7px;
  padding: 6px 11px;
  border-radius: 12px;
  border: 1px solid var(--sf-warn-border);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink);
  animation: sfp-gate-in 180ms ease-out both;
}
.sfp-dock-strip-actions { display: inline-flex; align-items: center; gap: 7px; margin-left: auto; }

.sfp-ws-dock {
  flex: none;
  min-height: 50px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 4px 20px;
  background: var(--sf-surface);
  border-top: 1px solid var(--sf-hairline);
  box-shadow: 0 -6px 16px rgba(24, 20, 12, 0.06);
}
.sfp-dock-status { flex: 1; min-width: 0; display: flex; align-items: center; gap: 7px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-dock-status svg { flex: none; color: var(--sfp-gold-1); }
.sfp-dock-actions { flex: none; display: flex; align-items: center; gap: 7px; }
.sfp-dock-actions .sf-ui-btn { flex: none; }
.sfp-btn-outline.sf-ui-btn { border-color: var(--sf-ink-2); color: var(--sf-ink); font-weight: 600; background: var(--sf-surface); }
.sfp-btn-outline.sf-ui-btn:hover:not(:disabled) { border-color: var(--sf-accent); background: var(--sf-accent-soft); }

/* ==========================================================================
   Her home preview (only place for the large portrait)
   ========================================================================== */
.sfp-she-home { flex: 1 1 auto; min-height: 0; position: relative; overflow: hidden; display: flex; flex-direction: column; background-color: var(--sf-bg); background-image: var(--folio-fibre, linear-gradient(0deg, transparent, transparent)); color: var(--sf-ink); }
.sfp-she-home-bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0.26; filter: blur(1px) saturate(0.9); pointer-events: none; }
[data-theme="dark"] .sfp-she-home-bg { opacity: 0.2; filter: brightness(0.68) saturate(0.85); }
.sfp-she-home::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, var(--sf-bg) 0%, var(--sf-bg) 40%, rgba(255, 255, 255, 0) 76%);
  pointer-events: none;
}
.sfp-she-home-inner {
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0;
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  padding: 24px 40px 24px;
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(360px, 0.8fr);
  gap: 36px;
  align-items: center;
}
.sfp-she-home-copy { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.sfp-she-home-eyebrow { display: inline-flex; align-items: center; gap: 7px; font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfp-gold-text); letter-spacing: 0.06em; }
.sfp-she-home-title { margin: 0; font-size: 48px; line-height: 60px; font-weight: 800; color: var(--sf-ink); letter-spacing: 0.04em; }
.sfp-she-home-lead { margin: 0; font-size: 20px; line-height: 30px; color: var(--sf-ink); font-weight: 500; }
.sfp-she-home-list { list-style: none; margin: 6px 0 4px; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.sfp-she-home-row { display: flex; align-items: flex-start; gap: 12px; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--sf-hairline); background: var(--sf-surface); box-shadow: var(--sf-shadow-sm); }
.sfp-she-home-time { flex: none; font-family: var(--sf-font-mono, ui-monospace, monospace); font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-accent); padding-top: 1px; }
.sfp-she-home-row-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sfp-she-home-row-title { font-size: 16px; line-height: 24px; font-weight: 600; color: var(--sf-ink); }
.sfp-she-home-row-detail { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-she-home-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 4px; }
.sfp-she-home-note { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-she-hero { position: relative; display: flex; justify-content: center; align-items: center; min-height: 0; height: 100%; max-height: 690px; }
.sfp-she-hero-frame {
  position: relative;
  width: min(100%, 440px);
  height: 100%;
  max-height: 650px;
  border-radius: 20px;
  overflow: hidden;
  border: 1px solid var(--sfp-gold-line-strong);
  box-shadow: 0 24px 60px rgba(10, 14, 20, 0.28);
  background: #18222d;
}
.sfp-she-hero-img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: 50% 16%; }
.sfp-she-hero-veil { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(10, 14, 20, 0) 55%, rgba(10, 14, 20, 0.52) 100%); pointer-events: none; }
.sfp-she-hero-corner { position: absolute; width: 22px; height: 22px; border-color: rgba(241, 211, 154, 0.85); border-style: solid; border-width: 0; pointer-events: none; }
.sfp-she-hero-corner.is-tl { left: 12px; top: 12px; border-left-width: 1.5px; border-top-width: 1.5px; }
.sfp-she-hero-corner.is-tr { right: 12px; top: 12px; border-right-width: 1.5px; border-top-width: 1.5px; }
.sfp-she-hero-corner.is-bl { left: 12px; bottom: 12px; border-left-width: 1.5px; border-bottom-width: 1.5px; }
.sfp-she-hero-corner.is-br { right: 12px; bottom: 12px; border-right-width: 1.5px; border-bottom-width: 1.5px; }
.sfp-she-hero-caption {
  position: absolute;
  left: 20px;
  right: 20px;
  bottom: 14px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  border-radius: 12px;
  background: var(--sf-surface);
  border: 1px solid var(--sfp-gold-line);
  box-shadow: var(--sf-shadow-md);
}
.sfp-she-hero-name { font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sf-ink); letter-spacing: 0.04em; white-space: nowrap; }
.sfp-she-hero-role { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); white-space: nowrap; }

/* ==========================================================================
   H2 / H4 — feedback strip, leave guard, draft tools dialog, revision panels
   ========================================================================== */
.sfp-ws-feedback {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 3px 9px;
  border-radius: 8px;
  border: 1px solid var(--sf-ok-border);
  background: var(--sf-ok-soft);
  color: var(--sf-ok);
  font-size: 15px;
  line-height: 21px;
  font-weight: 500;
}
.sfp-ws-feedback svg { flex: none; }
.sfp-ws-feedback span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.sfp-diff-empty {
  padding: 10px 11px;
  border-radius: 10px;
  border: 1px dashed var(--sf-hairline);
  background: var(--sf-surface-subtle);
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
}
.sfp-score-row[data-trend="snapshot"] .sfp-score-before { color: var(--sf-ink-2); }

.sfp-leave-guard-body { display: flex; flex-direction: column; gap: 6px; font-size: 15px; line-height: 22px; color: var(--sf-ink); }
.sfp-leave-guard-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; width: 100%; }

.sfp-draft-dialog { display: flex; flex-direction: column; gap: 9px; min-width: 0; }
.sfp-draft-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 3px;
  border-radius: 11px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
}
.sfp-draft-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  padding: 5px 10px;
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-draft-tab:hover { color: var(--sf-ink); background: var(--sf-surface-hover); }
.sfp-draft-tab[data-active="true"] { background: var(--sf-surface); color: var(--sf-ink); font-weight: 600; border-color: var(--sfp-gold-line); box-shadow: var(--sf-shadow-sm); }
.sfp-draft-pane { display: flex; flex-direction: column; gap: 9px; min-width: 0; }
.sfp-draft-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.sfp-draft-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-draft-kinds { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfp-draft-actions-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sfp-ai-why-input.sf-ui-textarea { min-height: 66px; line-height: 23px; background: var(--sf-surface-well); }
.sfp-ai-proposal {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px 10px;
  border-radius: 12px;
  border: 1px solid var(--sfp-gold-line-strong);
  background: var(--sf-surface-subtle);
}
.sfp-ai-proposal-tag {
  display: inline-flex;
  width: fit-content;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--sf-warn-soft);
  border: 1px solid var(--sf-warn-border);
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.sfp-ai-proposal-title { font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sf-ink); }
.sfp-ai-proposal-direction { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-ai-proposal-diff {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 9px;
  border-radius: 8px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
}
.sfp-ai-proposal-diff-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-ai-proposal-diff ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 1px; font-size: 15px; line-height: 21px; color: var(--sf-ink-2); }
.sfp-ai-proposal-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sfp-merge-intro { display: flex; flex-direction: column; gap: 3px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-merge-intro strong { font-size: 16px; line-height: 24px; color: var(--sf-ink); }
.sfp-merge-intro p { margin: 0; }
.sfp-merge-status-note { color: var(--sf-warn); font-weight: 500; }
.sfp-merge-preview-tag { color: var(--sf-ink-2); }
.sfp-merge-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 170px;
  overflow-y: auto;
  padding: 6px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sfp-merge-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  cursor: pointer;
  font-size: 15px;
  line-height: 22px;
}
.sfp-merge-row[data-checked="true"] { background: var(--sf-accent-soft); border-color: var(--sf-accent-border); }
.sfp-merge-row-main { display: inline-flex; align-items: center; gap: 7px; min-width: 0; flex-wrap: wrap; }
.sfp-merge-row-main input { width: 16px; height: 16px; margin: 0; accent-color: var(--sf-accent); }
.sfp-merge-row-meta { font-size: 15px; color: var(--sf-ink-2); white-space: nowrap; flex: none; }

/* M4 — lift the side cabin above the inline gate panel when both are open. */
.sfp-workshop[data-gate-open="true"] .sf-inspection-panel[data-sf-side-panel="inspect"] {
  bottom: calc(104px + var(--sfp-gate-panel-offset, 0px));
}

/* ==========================================================================
   Reduced motion — no rising cards, no sweep, no hover zoom
   ========================================================================== */
@media (prefers-reduced-motion: reduce) {
  .sfp-root *,
  .sfp-root *::before,
  .sfp-root *::after {
    animation-duration: 0.001ms !important;
    animation-delay: 0s !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
    scroll-behavior: auto !important;
  }
  .sfp-card { animation: none !important; opacity: 1 !important; transform: none !important; }
  .sfp-gate-panel, .sfp-dock-strip { animation: none !important; }
  .sfp-version-tab.is-sweep::after { display: none !important; }
  .sfp-card:hover .sfp-art-img { transform: scale(var(--sfp-art-zoom, 1.1)) !important; }
  .sfp-prompt-canvas.is-focused .sfp-prompt-sea { transform: none !important; box-shadow: none !important; }
}

/* ==========================================================================
   R4 — 真实伙伴头像（白环底座）、三段页签、折叠步骤设置、发布前检查
   ========================================================================== */
.sfp-avatar-ring {
  width: calc(var(--sfp-avatar-size, 68px) + 8px);
  height: calc(var(--sfp-avatar-size, 68px) + 8px);
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: #FFFFFF;
  border: 3px solid #FFFFFF;
  box-shadow: 0 6px 18px rgba(11, 99, 246, 0.18), 0 0 0 1px rgba(183, 204, 242, 0.9);
  overflow: visible;
}
[data-theme="dark"] .sfp-avatar-ring {
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45), 0 0 0 3px rgba(91, 160, 255, 0.35);
}
.sfp-avatar-ring .sf-crew-diver { display: block; flex: none; border-radius: 50%; }
.sfp-card-avatar {
  position: absolute;
  right: 12px;
  top: calc(var(--sfp-band-h, 116px) - 94px);
  z-index: 3;
  pointer-events: none;
}
.sfp-banner-avatar-wrap {
  flex: none;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 7px;
}
.sfp-avatar-editor { display: flex; flex-direction: column; gap: 12px; }
.sfp-avatar-editor-current { display: flex; align-items: center; gap: 14px; }
.sfp-avatar-editor-preview {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 104px;
  height: 104px;
  border-radius: 50%;
  background: #FFFFFF;
  border: 3px solid #FFFFFF;
  box-shadow: 0 8px 22px rgba(11, 99, 246, 0.18);
}
.sfp-avatar-editor-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink); }
.sfp-avatar-editor-copy strong { font-size: 18px; line-height: 26px; font-weight: 700; }
.sfp-avatar-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 8px; }
.sfp-avatar-choice {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 8px 6px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  cursor: pointer;
}
.sfp-avatar-choice:hover { border-color: var(--sf-accent); background: var(--sf-surface-hover); color: var(--sf-ink); }
.sfp-avatar-choice[data-selected="true"] {
  border-color: var(--sf-accent);
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--sf-accent);
}
.sfp-avatar-choice:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: 1px; }
.sfp-avatar-choice-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 50px;
  height: 50px;
  border-radius: 50%;
  background: #FFFFFF;
  border: 2px solid #FFFFFF;
  box-shadow: 0 3px 10px rgba(11, 99, 246, 0.14);
}
.sfp-avatar-choice-name { white-space: nowrap; }
.sfp-avatar-notice { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ok); }
.sfp-avatar-error { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-danger); }

.sfp-ws-tools { margin-left: auto; flex: none; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
.sfp-ws-tools-label { font-size: 15px; line-height: 22px; color: var(--sf-ink-3); margin-right: 2px; }
.sfp-ws-tools .sf-ui-btn { color: var(--sf-ink-2); }
.sfp-ws-tools .sf-ui-btn:hover:not(:disabled) { color: var(--sf-accent); background: var(--sf-accent-soft); }
.sfp-ws-tools-note { font-size: 15px; line-height: 22px; color: var(--sf-ink-3); white-space: nowrap; margin-left: 4px; }
.sfp-ws-tabs {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 20px 0;
  background: var(--sf-surface);
  border-bottom: 1px solid var(--sf-hairline);
}
.sfp-ws-tab {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 8px 16px 9px;
  border: 0;
  border-bottom: 3px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: color 140ms ease, border-color 140ms ease;
}
.sfp-ws-tab:hover { color: var(--sf-accent); }
.sfp-ws-tab[data-active="true"] { color: var(--sf-accent); font-weight: 700; border-bottom-color: var(--sf-accent); }
.sfp-ws-tab:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: -2px; }
.sfp-ws-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.sfp-ws-tab[data-active="true"] .sfp-ws-tab-count { background: var(--sf-accent-soft); color: var(--sf-accent); }
.sfp-ws-tab-alert {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--sf-warn-soft);
  border: 1px solid var(--sf-warn-border);
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 20px;
  font-weight: 700;
}
.sfp-ws-body-content { grid-template-columns: 292px minmax(0, 1fr); }
.sfp-ws-body-content > .sfp-ws-rail { width: 292px; min-width: 292px; max-width: 292px; flex: none; }
.sfp-perm-status[data-state="inactive"], .sfp-perm-row[data-state="inactive"] .sfp-status-dot { color: var(--sf-ink-3); }
.sfp-perm-status[data-state="inactive"] .sfp-status-dot { background: var(--sf-ink-3); }
  .sfp-gallery-backdrop-btn { position: absolute; top: 10px; left: 12px; right: auto; z-index: 4; }
.sfp-card-bg-btn { display: inline-flex; align-items: center; justify-content: center; padding: 4px 10px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.72); background: rgba(255,255,255,0.9); color: #101B33; font-size: 15px; line-height: 22px; font-weight: 600; cursor: pointer; box-shadow: 0 2px 8px rgba(16,27,51,0.14); }
.sfp-card-bg-btn:hover { background: #FFFFFF; }
.sfp-card-bg-btn:focus-visible { outline: 2px solid #0B63F6; outline-offset: 2px; }
[data-theme="dark"] .sfp-card-bg-btn { background: #14203B; color: #F4F8FF; border-color: #2D4370; }
.sfp-backdrop-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.sfp-backdrop-option { display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 12px; border: 1px solid var(--sf-hairline); background: var(--sf-surface); color: var(--sf-ink); font-size: 15px; line-height: 22px; cursor: pointer; text-align: left; }
.sfp-backdrop-option[data-active="true"] { border-color: var(--sf-accent, #0B63F6); box-shadow: inset 0 0 0 1px var(--sf-accent, #0B63F6); }
.sfp-backdrop-thumb { width: 100%; height: 78px; object-fit: cover; border-radius: 8px; display: block; background: linear-gradient(135deg, #e8f1f6, #f6f2ea); }
.sfp-backdrop-preview { max-width: 100%; max-height: 180px; border-radius: 10px; border: 1px solid var(--sf-hairline); object-fit: cover; }
  .sfp-backdrop-panel { display: flex; flex-direction: column; gap: 14px; font-size: 15px; line-height: 22px; color: var(--sf-ink); }
  .sfp-backdrop-section { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 12px; border: 1px solid var(--sf-hairline); background: var(--sf-surface-subtle); }
  .sfp-backdrop-upload-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.sfp-backdrop-section-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 700; color: var(--sf-ink); }
.sfp-ws-body-tests,
.sfp-ws-body-review { grid-template-columns: minmax(0, 1fr); }
.sfp-ws-body-tests .sfp-ws-evidence { width: 100%; }
.sfp-ws-body-tests .sfp-ev-scroll { padding: 12px 16px 14px; }
.sfp-ev-head { flex-direction: row; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 8px 12px; }
.sfp-ev-head .sfp-right-tabs { flex: 1 1 280px; max-width: 520px; }
.sfp-rail-title { appearance: none; border: 0; background: transparent; padding: 0; cursor: pointer; font-family: inherit; text-align: left; }
.sfp-rail-title:hover,
.sfp-rail-title[data-active="true"] { color: var(--sf-accent); }
.sfp-rail-title:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: 2px; border-radius: 4px; }
.sfp-rail-nodes {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 9px 9px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sfp-rail-nodes-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink-3); padding: 0 2px; }
.sfp-rail-node {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  width: 100%;
  text-align: left;
  padding: 7px 9px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink);
  cursor: pointer;
}
.sfp-rail-node:hover { border-color: var(--sfp-line); background: var(--sf-surface-hover); }
.sfp-rail-node[data-active="true"] { border-color: var(--sf-accent); background: var(--sf-accent-soft); box-shadow: inset 3px 0 0 var(--sf-accent); }
.sfp-rail-node:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: 1px; }
.sfp-rail-node-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-rail-node[data-active="true"] .sfp-rail-node-title { color: var(--sf-accent); }
.sfp-rail-node-sub { font-size: 15px; line-height: 21px; color: var(--sf-ink-2); }
.sfp-step-advanced {
  flex: none;
  margin-top: 2px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  overflow: hidden;
}
.sfp-step-advanced-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  cursor: pointer;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--sf-accent);
  list-style: none;
}
.sfp-step-advanced-summary::-webkit-details-marker { display: none; }
.sfp-step-advanced-summary::before { content: "▸"; color: var(--sf-accent); margin-right: 4px; }
.sfp-step-advanced[open] .sfp-step-advanced-summary::before { content: "▾"; }
.sfp-step-advanced-summary:hover { background: var(--sf-surface-hover); }
.sfp-step-advanced-summary:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: -2px; }
.sfp-step-advanced-peek { font-size: 15px; line-height: 22px; font-weight: 400; color: var(--sf-ink-2); }
.sfp-step-advanced-body { display: flex; flex-direction: column; gap: 8px; padding: 9px 11px 11px; border-top: 1px solid var(--sf-hairline); background: var(--sf-surface); }
.sfp-dock-left { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 10px; }
.sfp-dock-left .sfp-dock-status { flex: 1 1 auto; }
.sfp-ws-version-history {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 14px 12px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sfp-version-history-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 15px; line-height: 22px; color: var(--sf-ink); }
.sfp-version-history-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.sfp-version-history-version { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); }
.sfp-ws-version-history .sfp-dock-strip { margin: 0; }
.sfp-ws-review {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 18px 18px;
}
.sfp-review-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.sfp-review-title { margin: 0; font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sf-ink); }
.sfp-review-state { flex: none; display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px; font-size: 15px; line-height: 22px; font-weight: 600; }
.sfp-review-state[data-state="warn"] { background: var(--sf-warn-soft); border: 1px solid var(--sf-warn-border); color: var(--sf-warn); }
.sfp-review-state[data-state="ok"] { background: var(--sf-ok-soft); border: 1px solid var(--sf-ok-border); color: var(--sf-ok); }
.sfp-review-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(132px, 1fr)); gap: 8px; }
.sfp-review-metric { display: flex; flex-direction: column; gap: 2px; padding: 9px 12px; border-radius: 12px; border: 1px solid var(--sf-hairline); background: var(--sf-surface-subtle); font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-review-metric strong { font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sf-ink); }
.sfp-review-block { display: flex; flex-direction: column; gap: 6px; padding: 11px 13px 12px; border-radius: 12px; border: 1px solid var(--sf-hairline); background: var(--sf-surface-subtle); }
.sfp-review-subtitle { margin: 0; font-size: 15px; line-height: 22px; font-weight: 700; color: var(--sf-ink); }
.sfp-review-same { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-review-criteria-list { display: flex; flex-direction: column; gap: 8px; }
.sfp-review-criteria { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border-radius: 10px; border: 1px solid var(--sf-warn-border); background: var(--sf-surface); font-size: 15px; line-height: 22px; }
.sfp-review-criteria-pair { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.sfp-review-old { color: var(--sf-ink-2); white-space: pre-wrap; }
.sfp-review-new { color: var(--sf-ink); font-weight: 600; white-space: pre-wrap; }
.sfp-review-diff-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 2px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-review-hints { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 2px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-review-hints .is-warn { color: var(--sf-warn); font-weight: 600; }
/* 底栏左侧：状态提示 + 放弃草稿修改（次级文字按钮）紧邻排布，右侧只留保存与当前阶段主按钮 */
.sfp-dock-left .sfp-dock-status { flex: 0 1 auto; }
/* Live-data additions (same scoped .sfp- discipline: type >= 15px, no color-mix). */
.sfp-loading-wrap { display: flex; justify-content: center; padding: 32px 16px; }
.sfp-load-error,
.sfp-inline-error,
.sfp-inline-warn {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--sf-danger-border);
  background: var(--sf-danger-soft);
  color: var(--sf-danger);
  font-size: 15px;
  line-height: 22px;
}
.sfp-inline-warn {
  border-color: var(--sf-warn-border);
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
}
.sfp-gallery-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin: 4px 0 10px;
}
.sfp-gallery-toolbar-title { font-size: 16px; line-height: 24px; font-weight: 600; color: var(--sf-ink-2); }
.sfp-empty-page {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 28px 18px;
  font-size: 16px;
  line-height: 24px;
}
.sfp-nav-notice { margin: 0 18px 8px; }
.sfp-editor-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 15px;
  line-height: 22px;
}
.sfp-editor-form .sfp-field-label { margin-top: 4px; }
.sfp-outcome-form,
.sfp-ai-result-pre {
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  font-size: 15px;
  line-height: 22px;
}
.sfp-outcome-form {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  margin: 6px 0;
}
.sfp-outcome-kinds { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sfp-ai-result-pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow: auto;
  color: var(--sf-ink-2);
}
.sfp-version-history-list { display: flex; flex-direction: column; gap: 6px; }
.sfp-version-history-row { flex-wrap: wrap; }
.sfp-rollback-reason { min-width: 220px; flex: 1 1 240px; }
.sfp-gate-error { margin: 8px 14px 0; }
.sfp-gate-error-actions { margin-top: 6px; }
.sfp-gate-error-hint { margin: 6px 0 0; font-size: 15px; line-height: 22px; }
.sfp-ai-proposal-actions { gap: 8px; flex-wrap: wrap; }
.sfp-import-panel .sfp-import-raw { width: 100%; font-size: 15px; line-height: 22px; }

/* ==========================================================================
   m6x partner — unified detail dialog, standalone functions directory and the
   compact revision workshop (single toolbar + fixed canvas header + fixed dock)
   ========================================================================== */
.sfp-partner-dialog-panel { height: min(820px, 86vh); }
.sfp-partner-dialog-panel .sf-dialog-body {
  padding: 0;
  overflow: hidden;
  gap: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
}
.sfp-partner-dialog-panel .sf-dialog-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid var(--sf-hairline);
}
.sfp-partner-dialog-panel .sfp-detail-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 16px 12px;
}
.sfp-partner-dialog-panel .sfp-detail-inner { max-width: none; gap: 8px; }
.sfp-partner-dialog-panel .sfp-id-banner { padding: 10px 14px; gap: 10px; min-height: 0; }
.sfp-partner-dialog-panel .sfp-banner-art-wrap { display: none; }
.sfp-partner-dialog-panel .sfp-banner-avatar-wrap .sfp-banner-avatar { width: 64px; height: 64px; }
.sfp-partner-dialog-panel .sfp-detail-body { padding: 10px 12px 12px; }
.sfp-dialog-nav-notice { flex: none; margin: 8px 16px 0; }
.sfp-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  padding: 0;
  margin: -1px;
  border: 0;
}

/* Single compact toolbar above the main tabs (replaces crumbs/tools/version/banner rows). */
.sfp-ws-toolbar {
  flex: none;
  min-height: 44px;
  max-height: 48px;
  flex-wrap: nowrap;
  gap: 8px;
  padding-top: 4px;
  padding-bottom: 4px;
  background: var(--sf-surface);
  border-bottom: 1px solid var(--sf-hairline);
  position: relative;
  z-index: 5;
  overflow: visible;
}
.sfp-ws-context { display: flex; align-items: center; gap: 4px; min-width: 0; flex: 0 1 auto; }
.sfp-ws-context .sf-ui-btn { padding-left: 4px; padding-right: 6px; flex: none; }
.sfp-ws-context-name {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 110px;
}
.sfp-ws-toolbar .sfp-version-tabs { flex: none; }
.sfp-ws-toolbar .sfp-ws-status { flex: 1 1 80px; min-width: 48px; }
.sfp-ws-inline-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 2px 4px 2px 8px;
  border-radius: 9px;
  border: 1px solid var(--sf-warn-border);
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 22px;
  white-space: nowrap;
}
.sfp-ws-inline-chip .sf-ui-btn { padding: 1px 7px; }
.sfp-ws-toolbar .sfp-ws-tools { margin-left: auto; flex: none; flex-wrap: nowrap; gap: 2px; }
.sfp-ws-toolbar .sfp-ws-tools .sf-ui-btn { padding-left: 7px; padding-right: 7px; }
.sfp-ws-info-wrap { position: relative; flex: none; }
.sfp-ws-info-btn {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 26px;
  font-weight: 700;
  cursor: pointer;
}
.sfp-ws-info-btn:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: 2px; }
.sfp-ws-info-popover {
  position: absolute;
  right: 0;
  top: 34px;
  z-index: 40;
  width: 320px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-md);
}
.sfp-ws-info-popover.is-hidden { display: none; }
.sfp-ws-info-popover .sfp-ws-tools-note { white-space: normal; margin-left: 0; font-size: 15px; line-height: 22px; }
.sfp-ws-toast {
  position: absolute;
  top: 54px;
  right: 24px;
  z-index: 30;
  max-width: min(520px, calc(100% - 48px));
  box-shadow: var(--sf-shadow-md);
}
.sfp-ws-toast.sfp-inline-error { background: var(--sf-danger-soft); border: 1px solid var(--sf-danger-border); border-radius: 10px; }
.sfp-ws-tabs { padding-top: 2px; }
.sfp-ws-tab { padding: 6px 14px 7px; }

/* Canvas-local content tabs replace the old bottom「其他内容」block in the step rail. */
.sfp-canvas-tabs {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 12px 0;
  border-bottom: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}
.sfp-canvas-tab {
  appearance: none;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  padding: 5px 10px 6px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-canvas-tab:hover { color: var(--sf-accent); }
.sfp-canvas-tab[data-active="true"] { color: var(--sf-accent); font-weight: 700; border-bottom-color: var(--sf-accent); }
.sfp-canvas-tab:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: -2px; }
.sfp-ws-canvas .sfp-step-editor-head { flex: none; padding: 8px 12px 4px; }
.sfp-ws-canvas .sfp-canvas-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.sfp-dock-left .sfp-dock-status span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sfp-dock-left .sf-ui-btn { padding-left: 8px; padding-right: 8px; }
.sfp-fn-actions { flex-wrap: wrap; }

/* Standalone「全部职能」directory */
.sfp-dir {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: 12px;
  padding: 10px 24px 12px;
  overflow: hidden;
}
.sfp-dir-list { min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.sfp-dir-list-head {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 10px 8px;
  border-bottom: 1px solid var(--sf-hairline);
}
.sfp-dir-search { width: 100%; }
.sfp-dir-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.sfp-dir-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  cursor: pointer;
  white-space: nowrap;
}
.sfp-dir-chip[data-active="true"] { border-color: var(--sf-accent); background: var(--sf-accent-soft); color: var(--sf-accent); font-weight: 600; }
.sfp-dir-chip:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: 1px; }
.sfp-dir-chip .sfp-chip-count {
  display: inline-flex;
  min-width: 18px;
  justify-content: center;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--sf-surface);
  font-size: 15px;
  line-height: 20px;
}
.sfp-dir-rows {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 8px 10px;
}
.sfp-dir-row {
  appearance: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  text-align: left;
  width: 100%;
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink);
  cursor: pointer;
  font-family: inherit;
}
.sfp-dir-row:hover { border-color: var(--sfp-line); background: var(--sf-surface-hover); }
.sfp-dir-row[data-active="true"] { border-color: var(--sf-accent); background: var(--sf-accent-soft); box-shadow: inset 3px 0 0 var(--sf-accent); }
.sfp-dir-row:focus-visible { outline: 2px solid var(--sf-accent); outline-offset: 1px; }
.sfp-dir-row-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
.sfp-dir-row-name {
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--sf-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.sfp-dir-row-meta { display: flex; flex-wrap: wrap; gap: 4px; }
.sfp-dir-tag {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  white-space: nowrap;
}
.sfp-dir-tag[data-mount="unmounted"] { border-color: var(--sf-warn-border); background: var(--sf-warn-soft); color: var(--sf-warn); }
.sfp-dir-tag[data-mount="mounted"] { border-color: var(--sf-ok-border); background: var(--sf-ok-soft); color: var(--sf-ok); }
.sfp-dir-row-summary {
  font-size: 15px;
  line-height: 21px;
  color: var(--sf-ink-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.sfp-dir-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 0 7px;
  border-radius: 999px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  white-space: nowrap;
}
.sfp-dir-badge[data-status="published"] { border-color: var(--sf-ok-border); background: var(--sf-ok-soft); color: var(--sf-ok); }
.sfp-dir-badge[data-status="review"] { border-color: var(--sf-warn-border); background: var(--sf-warn-soft); color: var(--sf-warn); }
.sfp-dir-badge[data-status="blocked"],
.sfp-dir-badge[data-status="retired"],
.sfp-dir-badge[data-status="deprecated"] { border-color: var(--sf-border); background: var(--sf-surface-well); color: var(--sf-ink-2); }
.sfp-dir-main { min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.sfp-dir-detail-head {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 14px 8px;
  border-bottom: 1px solid var(--sf-hairline);
}
.sfp-dir-detail-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.sfp-dir-detail-title { margin: 0; font-size: 18px; line-height: 26px; font-weight: 700; color: var(--sf-ink); }
.sfp-dir-detail-summary { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sfp-dir-detail-mounts { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; min-width: 0; }
.sfp-dir-detail-mounts-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink-2); }
.sfp-dir-mount-link.sf-ui-btn { padding-left: 6px; padding-right: 6px; margin-left: auto; }
.sfp-dir-detail { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.sfp-dir-detail > .sfp-workshop { flex: 1 1 auto; min-height: 0; }
.sfp-dir-detail > .sfp-loading-wrap,
.sfp-dir-detail > .sfp-empty-page,
.sfp-dir-detail > .sfp-load-error { flex: 1 1 auto; margin: 12px; }

/* Partner-detail mount picker + confirmation */
.sfp-mount-panel {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sfp-mount-panel-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sfp-mount-search { flex: 1 1 240px; }
.sfp-mount-list { display: flex; flex-direction: column; gap: 6px; max-height: 260px; overflow-y: auto; }
.sfp-mount-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}
.sfp-mount-row-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sfp-mount-row-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 15px; line-height: 22px; color: var(--sf-ink); }
.sfp-mount-row-summary { margin: 0; font-size: 15px; line-height: 21px; color: var(--sf-ink-2); }
.sfp-mount-hint { font-size: 15px; line-height: 22px; color: var(--sf-warn); }
.sfp-mount-confirm-body { display: flex; flex-direction: column; gap: 8px; }
.sfp-mount-confirm-line { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; color: var(--sf-ink); }
`;
