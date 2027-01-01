/**
 * Unified scene-container stylesheet injection (`sceneStyles.ts`).
 *
 * Ref-counted `<style data-sf-scene-styles="v1">` in `document.head` so portal
 * dialogs (mounted under `document.body`) receive identical scene materials.
 * Discipline: theme tokens / deterministic soft tokens (zero hex — precomputed
 * rgb()/rgba() values derived from the bright 晴海高饱和 palette, zero important,
 * visible type strictly on 15 / 16 / 18 / 20px, transform/opacity-only motion, and
 * a strict `prefers-reduced-motion: reduce` block with no transforms or scale.
 */
import { useEffect } from "react";

export const SCENE_STYLE_ATTR = "data-sf-scene-styles";
export const SCENE_STYLE_VERSION = "v1";
export const SCENE_STYLE_SELECTOR = 'style[data-sf-scene-styles="v1"]';

interface SceneStyleRecord {
  count: number;
  el: HTMLStyleElement;
  owned: boolean;
}

const records = new Map<Document, SceneStyleRecord>();

export function acquireSceneStyles(doc?: Document): void {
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
  const preexisting = target.querySelector<HTMLStyleElement>(SCENE_STYLE_SELECTOR);
  const el = preexisting ?? target.createElement("style");
  el.setAttribute(SCENE_STYLE_ATTR, SCENE_STYLE_VERSION);
  el.textContent = SCENE_STYLES_CSS;
  if (!preexisting) {
    (target.head ?? target.documentElement).appendChild(el);
  }
  records.set(target, { count: 1, el, owned: !preexisting });
}

export function releaseSceneStyles(doc?: Document): void {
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

/** Mount helper for every scene container (auto acquire / release per Document). */
export function useSceneStyles(): void {
  useEffect(() => {
    const doc = typeof document !== "undefined" ? document : undefined;
    acquireSceneStyles(doc);
    return () => releaseSceneStyles(doc);
  }, []);
}

export const SCENE_STYLES_CSS = `/* Deterministic soft tones for the bright 晴海高饱和 palette (contract 15 §二).
   Precomputed in TS as rgb()/rgba() only — zero hex, zero important, zero mixing functions.
   :root carries 60 light-mode values; [data-theme="dark"] carries 60 deep-indigo values. */
:root {
  --sc-01: rgb(11 99 246);
  --sc-02: rgb(234 241 255);
  --sc-03: rgb(245 248 255);
  --sc-04: rgb(224 236 255);
  --sc-05: rgb(220 232 251);
  --sc-06: rgb(183 204 242);
  --sc-07: rgb(238 244 255);
  --sc-08: rgb(234 241 255);
  --sc-09: rgb(243 247 255);
  --sc-10: rgb(220 232 251);
  --sc-11: rgb(214 228 255);
  --sc-12: rgb(195 216 250);
  --sc-13: rgb(183 204 242);
  --sc-14: rgb(245 248 255);
  --sc-15: rgb(255 255 255);
  --sc-16: rgb(245 248 255);
  --sc-17: rgb(220 232 251);
  --sc-18: rgb(255 246 220);
  --sc-19: rgb(199 218 255);
  --sc-20: rgb(255 217 138);
  --sc-21: rgb(255 208 194);
  --sc-22: rgb(255 176 32);
  --sc-23: rgba(255, 176, 32, 0.35);
  --sc-24: rgb(230 240 255);
  --sc-25: rgb(11 99 246);
  --sc-26: rgb(6 182 212);
  --sc-27: rgb(245 248 255);
  --sc-28: rgb(127 163 232);
  --sc-29: rgb(230 240 255);
  --sc-30: rgb(214 230 255);
  --sc-31: rgb(255 224 163);
  --sc-32: rgb(201 240 248);
  --sc-33: rgb(255 217 206);
  --sc-34: rgb(56 189 248);
  --sc-35: rgb(255 217 138);
  --sc-36: rgb(127 163 232);
  --sc-37: rgb(11 99 246);
  --sc-38: rgb(240 246 255);
  --sc-39: rgb(6 122 79);
  --sc-40: rgb(230 237 249);
  --sc-41: rgb(255 176 32);
  --sc-42: rgba(255, 176, 32, 0.55);
  --sc-43: rgb(255 193 69);
  --sc-44: rgba(255, 176, 32, 0.45);
  --sc-45: rgb(234 241 255);
  --sc-46: rgb(220 232 251);
  --sc-47: rgb(214 228 255);
  --sc-48: rgb(195 216 250);
  --sc-49: rgb(183 204 242);
  --sc-50: rgb(238 244 255);
  --sc-51: rgb(245 248 255);
  --sc-52: rgb(230 240 255);
  --sc-53: rgb(247 250 255);
  --sc-54: rgb(227 238 255);
  --sc-55: rgb(247 250 255);
  --sc-56: rgb(238 244 255);
  --sc-57: rgb(183 204 242);
  --sc-58: rgb(247 250 255);
  --sc-59: rgb(11 99 246);
  --sc-60: rgb(230 237 249);
}
[data-theme="dark"] {
  --sc-01: rgb(91 160 255);
  --sc-02: rgb(15 25 48);
  --sc-03: rgb(24 39 68);
  --sc-04: rgb(28 45 82);
  --sc-05: rgb(30 49 90);
  --sc-06: rgb(45 67 112);
  --sc-07: rgb(26 42 77);
  --sc-08: rgb(20 32 59);
  --sc-09: rgb(11 19 38);
  --sc-10: rgb(15 25 48);
  --sc-11: rgb(24 39 68);
  --sc-12: rgb(28 45 82);
  --sc-13: rgb(45 67 112);
  --sc-14: rgb(20 32 59);
  --sc-15: rgb(15 25 48);
  --sc-16: rgb(15 25 48);
  --sc-17: rgb(30 49 90);
  --sc-18: rgb(27 42 94);
  --sc-19: rgb(45 67 112);
  --sc-20: rgba(255, 204, 77, 0.30);
  --sc-21: rgba(255, 138, 112, 0.28);
  --sc-22: rgb(255 204 77);
  --sc-23: rgba(255, 204, 77, 0.32);
  --sc-24: rgb(28 45 82);
  --sc-25: rgb(91 160 255);
  --sc-26: rgb(56 217 245);
  --sc-27: rgb(20 32 59);
  --sc-28: rgb(71 102 168);
  --sc-29: rgb(28 45 82);
  --sc-30: rgb(28 45 82);
  --sc-31: rgb(74 58 28);
  --sc-32: rgb(18 58 78);
  --sc-33: rgb(74 38 32);
  --sc-34: rgb(47 111 184);
  --sc-35: rgb(140 106 42);
  --sc-36: rgb(71 102 168);
  --sc-37: rgb(91 160 255);
  --sc-38: rgb(20 32 59);
  --sc-39: rgb(52 211 153);
  --sc-40: rgb(27 38 65);
  --sc-41: rgb(255 204 77);
  --sc-42: rgba(255, 176, 32, 0.55);
  --sc-43: rgb(255 176 32);
  --sc-44: rgba(255, 176, 32, 0.42);
  --sc-45: rgb(20 32 59);
  --sc-46: rgb(15 25 48);
  --sc-47: rgb(24 39 68);
  --sc-48: rgb(28 45 82);
  --sc-49: rgb(45 67 112);
  --sc-50: rgb(16 26 51);
  --sc-51: rgb(15 25 48);
  --sc-52: rgb(28 45 82);
  --sc-53: rgb(26 42 77);
  --sc-54: rgb(20 32 59);
  --sc-55: rgb(26 42 77);
  --sc-56: rgb(14 24 48);
  --sc-57: rgb(45 67 112);
  --sc-58: rgb(20 32 59);
  --sc-59: rgb(91 160 255);
  --sc-60: rgb(27 38 65);
}

/* ==========================================================================
   FocusCorners — four-corner lens signature
   ========================================================================== */
.sf-lens-corners {
  position: absolute;
  inset: 0;
  display: block;
  pointer-events: none;
  z-index: 4;
  color: var(--sc-01);
  opacity: 0.55;
  transition-property: opacity;
  transition-duration: 200ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-lens-corners[data-active="true"] {
  opacity: 0.92;
}
[data-theme="dark"] .sf-lens-corners,
.sf-dialog-portal-root[data-theme="dark"] .sf-lens-corners {
  color: var(--sf-accent);
}
.sf-lens-corners-bite {
  position: absolute;
  inset: 0;
  display: block;
  animation: sf-scene-corner-bite 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
.sf-lens-corner {
  position: absolute;
  display: block;
  width: 22px;
  height: 22px;
  border: 0 solid currentColor;
}
.sf-lens-corner.is-tl {
  top: var(--sf-corner-inset, 12px);
  left: var(--sf-corner-inset, 12px);
  border-top-width: 2px;
  border-left-width: 2px;
  border-top-left-radius: 4px;
  --sf-bite-x: -6px;
  --sf-bite-y: -6px;
}
.sf-lens-corner.is-tr {
  top: var(--sf-corner-inset, 12px);
  right: var(--sf-corner-inset, 12px);
  border-top-width: 2px;
  border-right-width: 2px;
  border-top-right-radius: 4px;
  --sf-bite-x: 6px;
  --sf-bite-y: -6px;
}
.sf-lens-corner.is-bl {
  bottom: var(--sf-corner-inset, 12px);
  left: var(--sf-corner-inset, 12px);
  border-bottom-width: 2px;
  border-left-width: 2px;
  border-bottom-left-radius: 4px;
  --sf-bite-x: -6px;
  --sf-bite-y: 6px;
}
.sf-lens-corner.is-br {
  bottom: var(--sf-corner-inset, 12px);
  right: var(--sf-corner-inset, 12px);
  border-bottom-width: 2px;
  border-right-width: 2px;
  border-bottom-right-radius: 4px;
  --sf-bite-x: 6px;
  --sf-bite-y: 6px;
}
@keyframes sf-scene-corner-bite {
  from { transform: translate3d(var(--sf-bite-x, -6px), var(--sf-bite-y, -6px), 0); }
  to { transform: translate3d(0, 0, 0); }
}

/* Shared portrait face crop: locks golden pupils & upper face inside any square. */
.sf-scene-face-crop {
  position: absolute;
  width: 242%;
  height: auto;
  max-width: none;
  left: -50.8%;
  top: -27%;
  display: block;
  object-fit: unset;
}

/* Shared pure-opacity fades (also used by reduced-motion overlays). */
@keyframes sf-scene-fade-only-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes sf-scene-fade-only-out {
  from { opacity: 1; }
  to { opacity: 0; }
}
@keyframes sf-scene-sentinel-hold {
  from { opacity: 0; }
  to { opacity: 0; }
}

/* ==========================================================================
   CommissionSheet (A2 作品委托笺)
   ========================================================================== */
.sf-dialog-portal-root.sf-scene-commission-portal .sf-dialog-positioner {
  top: 68px;
  bottom: 40px;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission {
  --sf-dialog-w: 720px;
  --sf-r-panel: 20px;
  height: auto;
  min-height: 0;
  --sf-surface-subtle: var(--sc-02);
  --sf-surface-well: var(--sc-03);
  --sf-surface-hover: var(--sc-04);
  --sf-hairline: var(--sc-05);
  width: min(720px, calc(100vw - 48px));
  max-width: calc(100vw - 48px);
  border-radius: 20px;
  border: 1px solid var(--sc-06);
  background: linear-gradient(168deg, var(--sf-surface) 0%, var(--sc-07) 100%);
  box-shadow: var(--sf-shadow-md);
  font-family: var(--sf-font-sans);
  color: var(--sf-ink);
  animation: sf-commission-panel-in 200ms cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-dialog-portal-root[data-theme="dark"] .sf-dialog-panel.sf-scene-commission {
  --sf-surface: var(--sc-08);
  --sf-bg: var(--sc-09);
  --sf-surface-subtle: var(--sc-10);
  --sf-surface-well: var(--sc-11);
  --sf-surface-hover: var(--sc-12);
  --sf-border: var(--sc-13);
  background: linear-gradient(168deg, var(--sc-14) 0%, var(--sc-15) 100%);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission.is-leaving {
  animation: sf-commission-panel-out 170ms cubic-bezier(0.4, 0, 1, 1) forwards;
  pointer-events: none;
}
@keyframes sf-commission-panel-in {
  from { opacity: 0; transform: translateY(6px) scale(0.98); }
  to { opacity: 1; transform: none; }
}
@keyframes sf-commission-panel-out {
  from { opacity: 1; transform: translateY(0) scale(1); }
  to { opacity: 0; transform: translateY(6px) scale(0.985); }
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-dialog-head {
  padding: 18px 24px 10px;
  min-height: 0;
  background: transparent;
  border-bottom: 0;
  box-shadow: none;
  align-items: center;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-dialog-head-text {
  border-inline-start: 0;
  padding-inline-start: 0;
  border-left: 0;
  padding-left: 0;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-dialog-head h2 {
  font-size: 18px;
  line-height: 26px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--sf-ink);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-dialog-close {
  width: 32px;
  height: 32px;
  border-radius: 8px;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-dialog-body {
  padding: 4px 24px 16px;
  gap: 0;
  overflow-y: auto;
  background: transparent;
  scrollbar-gutter: auto;
  line-height: 1.5;
}
.sf-commission-body-inner > * {
  flex: none;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-dialog-foot {
  padding: 12px 24px 16px;
  min-height: 0;
  background: var(--sc-16);
  border-top: 1px solid var(--sf-hairline);
  border-color: var(--sc-17);
  box-shadow: none;
  flex-wrap: nowrap;
}

.sf-commission-body-inner {
  container-name: sf-commission;
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  position: relative;
}
.sf-commission-exit-sentinel {
  display: none;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission.is-leaving .sf-commission-exit-sentinel {
  display: block;
  position: absolute;
  left: 0;
  top: 0;
  width: 1px;
  height: 1px;
  pointer-events: none;
  animation: sf-scene-sentinel-hold 170ms linear forwards;
}

/* 1. Identity lens band */
.sf-commission-identity {
  position: relative;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 14px 16px;
  border-radius: 16px;
  overflow: hidden;
  background: linear-gradient(118deg, var(--sc-04) 0%, var(--sc-16) 58%, var(--sc-18) 100%);
  border: 1px solid var(--sc-19);
}
.sf-commission-identity::before,
.sf-commission-identity::after {
  content: "";
  position: absolute;
  border-radius: 50%;
  pointer-events: none;
  border: 1px solid var(--sc-20);
}
.sf-commission-identity::before {
  width: 168px;
  height: 168px;
  right: -42px;
  top: -58px;
}
.sf-commission-identity::after {
  width: 108px;
  height: 108px;
  right: -12px;
  top: -28px;
  border-color: var(--sc-21);
}
.sf-commission-avatar-wrap {
  position: relative;
  width: 64px;
  height: 64px;
  flex: none;
  z-index: 1;
}
.sf-commission-avatar-halo {
  position: absolute;
  inset: -5px;
  border-radius: 21px;
  border: 2px solid var(--sc-22);
  opacity: 0;
  pointer-events: none;
  transition-property: opacity;
  transition-duration: 200ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-avatar-wrap.is-listening .sf-commission-avatar-halo {
  opacity: 0.62;
}
.sf-commission-avatar-wrap.is-sending .sf-commission-avatar-halo {
  animation: sf-commission-halo-pulse 450ms cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes sf-commission-halo-pulse {
  0% { opacity: 0.2; }
  35% { opacity: 1; }
  100% { opacity: 0.62; }
}
.sf-commission-avatar-frame {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 16px;
  overflow: hidden;
  background: var(--sf-surface);
  border: 1px solid var(--sc-06);
}
.sf-commission-avatar-frame::after {
  content: "";
  position: absolute;
  inset: 3px;
  border-radius: 13px;
  border: 1px solid var(--sc-23);
  pointer-events: none;
  z-index: 2;
}
.sf-commission-avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 20%;
  display: block;
}
.sf-commission-avatar-smile {
  opacity: 0;
  pointer-events: none;
  transition-property: opacity;
  transition-duration: 180ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-avatar-smile.is-visible {
  opacity: 1;
}
.sf-commission-avatar-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  font-size: 20px;
  line-height: 30px;
  font-weight: 600;
  color: var(--sf-accent);
  background: var(--sc-24);
}
.sf-commission-dot-badge {
  position: absolute;
  right: 5px;
  bottom: 5px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--sf-accent);
  border: 1.5px solid var(--sf-surface);
}
.sf-commission-identity-text {
  position: relative;
  z-index: 1;
  flex: 1 1 auto;
  min-width: 0;
}
.sf-commission-name-row {
  position: relative;
  min-height: 26px;
}
.sf-commission-name-current,
.sf-commission-name-ghost {
  font-size: 18px;
  line-height: 26px;
  font-weight: 600;
  color: var(--sf-ink);
  overflow-wrap: anywhere;
}
.sf-commission-name-current {
  animation: sf-scene-fade-only-in 180ms cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-name-ghost {
  position: absolute;
  left: 0;
  top: 0;
  pointer-events: none;
  animation: sf-scene-fade-only-out 180ms linear forwards;
}
.sf-commission-role-line {
  margin-top: 2px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  overflow-wrap: anywhere;
}
.sf-commission-identity-note {
  position: relative;
  z-index: 1;
  flex: none;
  max-width: 212px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  text-align: right;
}
.sf-commission-mood-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: var(--sf-ink);
}
.sf-commission-mood-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--sf-warn);
  animation: sf-scene-dot-breathe 3.8s ease-in-out infinite alternate;
}
@keyframes sf-scene-dot-breathe {
  from { opacity: 0.45; }
  to { opacity: 0.95; }
}
.sf-commission-mood-sub {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
}

/* 2. Hero commission canvas */
.sf-commission-canvas {
  position: relative;
  min-height: 136px;
  padding: 14px 20px 12px;
  border-radius: 12px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  overflow: hidden;
  transition-property: border-color, background-color;
  transition-duration: 180ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-canvas:focus-within {
  border-color: var(--sc-25);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-canvas-text.sf-ui-textarea {
  display: block;
  width: 100%;
  min-height: 80px;
  max-height: 210px;
  padding: 2px 0 8px;
  margin: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  outline: none;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 16px;
  line-height: 26px;
  resize: none;
  field-sizing: normal;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-canvas-text.sf-ui-textarea:hover:not(:disabled),
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-canvas-text.sf-ui-textarea:focus {
  border-color: transparent;
  background: transparent;
  box-shadow: none;
  outline: none;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-canvas-text.sf-ui-textarea::placeholder {
  color: var(--sf-ink-2);
  opacity: 1;
}
.sf-commission-canvas-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 26px;
}
.sf-commission-canvas-ratio {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
}
.sf-commission-kbd {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 6px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  white-space: nowrap;
}
.sf-commission-sea-line {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: linear-gradient(90deg, var(--sf-accent), var(--sc-26));
  transform-origin: left center;
  transform: scaleX(0.14);
  opacity: 0.3;
  transition-property: transform, opacity;
  transition-duration: 260ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-canvas:focus-within .sf-commission-sea-line {
  transform: scaleX(1);
  opacity: 1;
}

/* 3. Film ratio chips */
.sf-commission-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.sf-commission-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.sf-commission-section-title {
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--sf-ink);
}
.sf-commission-section-hint {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
}
.sf-commission-ratio-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  min-width: 0;
}
@container sf-commission (max-width: 520px) {
  .sf-commission-ratio-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.sf-commission-ratio-chip {
  appearance: none;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px 9px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sc-27);
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  text-align: left;
  transition-property: transform, background-color, border-color, color;
  transition-duration: 200ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-ratio-chip:hover:not(:disabled) {
  border-color: var(--sc-28);
  background: var(--sc-02);
}
.sf-commission-ratio-chip[data-selected="true"] {
  background: var(--sc-29);
  border-color: var(--sf-accent);
  transform: translateY(-1px);
}
.sf-commission-ratio-chip:active:not(:disabled) {
  transform: scale(0.97);
  transition-duration: 80ms;
}
.sf-commission-ratio-chip:focus-visible,
.sf-commission-target-chip:focus-visible,
.sf-commission-ref-toggle:focus-visible {
  outline: 2px solid var(--sf-focus-ring);
  outline-offset: 2px;
}
.sf-commission-ratio-preview {
  display: flex;
  align-items: center;
  height: 24px;
}
.sf-commission-ratio-shape {
  display: block;
  border: 1.5px solid var(--sf-border-strong);
  border-radius: 3px;
  background: var(--sf-surface);
  transition-property: background-color, border-color;
  transition-duration: 180ms;
}
.sf-commission-ratio-chip[data-selected="true"] .sf-commission-ratio-shape {
  border-color: var(--sf-accent);
}
.sf-commission-ratio-chip[data-ratio="16:9"] .sf-commission-ratio-shape {
  background: linear-gradient(180deg, var(--sc-03) 0%, var(--sc-30) 100%);
}
.sf-commission-ratio-chip[data-ratio="1:1"] .sf-commission-ratio-shape {
  background: var(--sc-31);
}
.sf-commission-ratio-chip[data-ratio="2:3"] .sf-commission-ratio-shape {
  background: linear-gradient(135deg, var(--sc-32) 0%, var(--sc-33) 100%);
}
.sf-commission-ratio-chip[data-ratio="21:9"] .sf-commission-ratio-shape {
  background: linear-gradient(180deg, var(--sc-34) 0%, var(--sc-34) 36%, var(--sc-35) 50%, var(--sc-34) 64%, var(--sc-34) 100%);
}
.sf-commission-ratio-text {
  display: flex;
  align-items: baseline;
  gap: 7px;
  font-size: 15px;
  line-height: 22px;
  white-space: nowrap;
}
.sf-commission-ratio-value {
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink);
  font-variant-numeric: tabular-nums;
}
.sf-commission-ratio-name {
  font-size: 15px;
  color: var(--sf-ink-2);
}
.sf-commission-ratio-chip[data-selected="true"] .sf-commission-ratio-name {
  color: var(--sf-ink);
}

/* 4. Target chips + 5. Reference quote */
.sf-commission-target-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.sf-commission-target-label {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  margin-right: 4px;
}
.sf-commission-target-chip {
  appearance: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 4px 13px 4px 5px;
  border-radius: 999px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink-2);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  line-height: 22px;
  transition-property: transform, background-color, border-color, color;
  transition-duration: 180ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-target-chip:hover:not(:disabled) {
  border-color: var(--sc-36);
  color: var(--sf-ink);
}
.sf-commission-target-chip[data-selected="true"] {
  color: var(--sf-ink);
  font-weight: 600;
  background: var(--sc-29);
  border-color: var(--sc-37);
  transform: translateY(-1px);
}
.sf-commission-target-chip:active:not(:disabled) {
  transform: scale(0.97);
  transition-duration: 80ms;
}
.sf-commission-chip-avatar {
  position: relative;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  overflow: hidden;
  flex: none;
  background: var(--sf-surface-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--sf-accent);
}

.sf-commission-ref {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
}
.sf-commission-ref-toggle {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--sf-accent);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  line-height: 1.2;
  font-weight: 500;
  cursor: pointer;
}
.sf-commission-ref-toggle > svg {
  display: block;
  flex: none;
}
.sf-commission-ref-toggle > span {
  display: inline-flex;
  align-items: center;
  line-height: 1.2;
}
.sf-commission-ref-toggle:hover {
  color: var(--sf-btn-primary-hover-bg);
}
.sf-commission-ref-collapse {
  display: grid;
  grid-template-rows: 0fr;
  width: 100%;
  transition-property: grid-template-rows;
  transition-duration: 200ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-ref-collapse.is-open {
  grid-template-rows: 1fr;
}
.sf-commission-ref-inner {
  overflow: hidden;
  min-height: 0;
  opacity: 0;
  transition-property: opacity;
  transition-duration: 180ms;
}
.sf-commission-ref-collapse.is-open .sf-commission-ref-inner {
  opacity: 1;
}
.sf-commission-ref-box {
  margin-top: 6px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 14px;
  border-left: 2px solid var(--sf-accent);
  border-radius: 0 10px 10px 0;
  background: var(--sc-38);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-ref-input.sf-ui-input {
  min-height: 40px;
  padding: 4px 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  outline: none;
  font-size: 16px;
  line-height: 24px;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-ref-input.sf-ui-input:focus {
  border-color: transparent;
  background: transparent;
  box-shadow: none;
  outline: none;
}

/* Footer + inline dirty guard */
.sf-commission-foot {
  width: 100%;
  min-height: 38px;
  display: flex;
  align-items: center;
}
.sf-commission-foot-normal,
.sf-commission-foot-confirm {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  animation: sf-scene-fade-only-in 160ms cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-commission-foot-hint {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
}
.sf-commission-foot-confirm-text {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: var(--sf-ink);
}
.sf-commission-foot-confirm-text svg {
  display: block;
  flex: none;
  color: var(--sf-warn);
}
.sf-commission-foot-btns {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-discard-btn.sf-ui-btn {
  color: var(--sf-danger);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-discard-btn.sf-ui-btn:hover:not(:disabled) {
  background: var(--sf-danger-soft);
  color: var(--sf-danger);
}
.sf-commission-submit-btn.sf-ui-btn {
  min-height: 40px;
  padding: 6px 20px;
  border-radius: 10px;
  font-size: 15px;
}
.sf-commission-submit-btn.sf-ui-btn.is-sending {
  border-color: var(--sc-39);
}
.sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-commission-submit-btn.sf-ui-btn:disabled {
  opacity: 1;
  background: var(--sc-40);
  color: var(--sf-ink-2);
  border-color: var(--sc-06);
  cursor: not-allowed;
}

/* Flight light particles (portaled to body, above dialog stack) */
.sf-commission-flight-layer {
  position: fixed;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  pointer-events: none;
  z-index: 9999;
}
.sf-commission-spark {
  position: fixed;
  border-radius: 50%;
  pointer-events: none;
  opacity: 0;
}
.sf-commission-spark.is-main {
  width: 14px;
  height: 14px;
  margin-left: -7px;
  margin-top: -7px;
  background: radial-gradient(circle at 35% 32%, var(--sf-surface) 0%, var(--sc-41) 38%, var(--sf-warn) 100%);
  box-shadow: 0 0 16px var(--sc-42);
  animation: sf-commission-spark-main 360ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
.sf-commission-spark.is-sat {
  width: 8px;
  height: 8px;
  margin-left: -4px;
  margin-top: -4px;
  background: var(--sc-43);
  box-shadow: 0 0 10px var(--sc-44);
  animation: sf-commission-spark-sat 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
  animation-delay: var(--sf-fly-delay, 40ms);
}
@keyframes sf-commission-spark-main {
  0% { opacity: 0; transform: translate3d(0, 0, 0) scale(0.65); }
  14% { opacity: 1; }
  52% {
    opacity: 1;
    transform: translate3d(calc(var(--sf-fly-dx, 0px) * 0.48), calc(var(--sf-fly-dy, 0px) * 0.48 + var(--sf-fly-arc, -80px)), 0) scale(0.92);
  }
  100% {
    opacity: 0;
    transform: translate3d(var(--sf-fly-dx, 0px), var(--sf-fly-dy, 0px), 0) scale(0.32);
  }
}
@keyframes sf-commission-spark-sat {
  0% { opacity: 0; transform: translate3d(0, 0, 0) scale(0.7); }
  18% { opacity: 0.95; }
  55% {
    opacity: 0.9;
    transform: translate3d(calc(var(--sf-fly-dx, 0px) * 0.5), calc(var(--sf-fly-dy, 0px) * 0.5 + var(--sf-fly-arc, -80px) * 1.2), 0) scale(1);
  }
  100% {
    opacity: 0;
    transform: translate3d(var(--sf-fly-dx, 0px), var(--sf-fly-dy, 0px), 0) scale(0.35);
  }
}

/* ==========================================================================
   InspectionPanel (A3 画卷检视侧舱)
   ========================================================================== */
.sf-inspection-panel[data-sf-side-panel="inspect"] {
  position: fixed;
  right: 16px;
  top: 60px;
  bottom: 38px;
  width: min(480px, calc(100vw - 32px));
  z-index: 20;
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  box-shadow: var(--sf-shadow-md);
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  overflow: hidden;
  outline: none;
  animation: sf-inspect-panel-in 260ms cubic-bezier(0.22, 1, 0.36, 1) backwards;
}
.sf-inspection-panel[data-sf-side-panel="inspect"]:focus,
.sf-inspection-panel[data-sf-side-panel="inspect"]:focus-visible {
  outline: none;
  outline-offset: 0;
}
.sf-inspection-panel[data-sf-side-panel="inspect"].is-wide {
  width: min(560px, calc(100vw - 32px));
}
.sf-inspection-panel[data-sf-side-panel="inspect"].is-leaving {
  animation: sf-inspect-panel-out 170ms cubic-bezier(0.4, 0, 1, 1) forwards;
  pointer-events: none;
}
[data-theme="dark"] .sf-inspection-panel[data-sf-side-panel="inspect"] {
  background: var(--sc-45);
  --sf-surface: var(--sc-45);
  --sf-surface-subtle: var(--sc-46);
  --sf-surface-well: var(--sc-47);
  --sf-surface-hover: var(--sc-48);
  --sf-border: var(--sc-49);
}
@keyframes sf-inspect-panel-in {
  from { opacity: 0; transform: translateX(24px); }
  to { opacity: 1; transform: none; }
}
@keyframes sf-inspect-panel-out {
  from { opacity: 1; transform: translateX(0); }
  to { opacity: 0; transform: translateX(24px); }
}
.sf-inspection-panel .sf-inspection-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px 20px 14px;
  flex: none;
  border-bottom: 1px solid var(--sf-hairline);
}
.sf-inspection-avatar {
  position: relative;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  overflow: hidden;
  flex: none;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}
.sf-inspection-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 20%;
}
.sf-inspection-head-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sf-inspection-title {
  margin: 0;
  font-size: 18px;
  line-height: 26px;
  font-weight: 600;
  color: var(--sf-ink);
  overflow-wrap: anywhere;
}
.sf-inspection-subtitle {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  overflow-wrap: anywhere;
}
.sf-inspection-close {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  flex: none;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--sf-ink-2);
  cursor: pointer;
  transition-property: background-color, color, transform;
  transition-duration: 150ms;
}
.sf-inspection-close:hover {
  background: var(--sf-surface-subtle);
  color: var(--sf-ink);
}
.sf-inspection-close:active {
  transform: scale(0.96);
}
.sf-inspection-tabs {
  flex: none;
  padding: 0 20px;
  background: var(--sf-surface);
}
.sf-inspection-panel .sf-inspection-tabs .sf-ui-tabs-track {
  gap: 10px;
}
.sf-inspection-panel .sf-inspection-tabs .sf-ui-tab {
  min-height: 40px;
  padding: 8px 8px;
  font-size: 15px;
}
.sf-inspection-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 20px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink);
}
.sf-inspection-tab-pane {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  animation: sf-inspect-pane-next 190ms cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-inspection-tab-pane[data-dir="prev"] {
  animation-name: sf-inspect-pane-prev;
}
@keyframes sf-inspect-pane-next {
  from { opacity: 0; transform: translateX(6px); }
  to { opacity: 1; transform: none; }
}
@keyframes sf-inspect-pane-prev {
  from { opacity: 0; transform: translateX(-6px); }
  to { opacity: 1; transform: none; }
}
.sf-inspection-foot {
  flex: none;
  display: flex;
  align-items: center;
  padding: 14px 20px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}

/* ==========================================================================
   StageLens (A6 晨光放映舞台)
   ========================================================================== */
.sf-stage-lens {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  padding: 20px;
  border-radius: 16px;
  background: var(--sc-50);
  border: 0;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
}
[data-theme="dark"] .sf-stage-lens {
  background: var(--sc-51);
}
.sf-stage-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 26px;
}
.sf-stage-status-left {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}
.sf-stage-subtitle {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  overflow-wrap: anywhere;
}
.sf-stage-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  background: var(--sc-52);
  color: var(--sf-ink);
  border: 1px solid var(--sc-49);
  flex: none;
}
.sf-stage-status-pill.is-accepted {
  background: var(--sf-ok-soft);
  border-color: var(--sf-ok-border);
  color: var(--sf-ok);
  animation: sf-stage-badge-pop 240ms cubic-bezier(0.34, 1.4, 0.64, 1);
}
.sf-stage-status-pill > svg,
.sf-stage-film-btn > svg,
.sf-inspection-close > svg {
  display: block;
  flex: none;
}
@keyframes sf-stage-badge-pop {
  from { transform: scale(0.92); }
  to { transform: scale(1); }
}
.sf-stage-notice {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  text-align: right;
  min-width: 0;
  overflow-wrap: anywhere;
}
.sf-stage-notice.is-fresh {
  animation: sf-scene-fade-only-in 200ms ease-out;
}
.sf-stage-viewport {
  position: relative;
  width: 100%;
  height: clamp(320px, 46vh, 460px);
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 12px;
  overflow: hidden;
  background-color: var(--sf-surface-well);
  background-image: radial-gradient(ellipse at 50% 45%, var(--sc-53) 0%, var(--sc-54) 100%);
}
[data-theme="dark"] .sf-stage-viewport {
  background-image: radial-gradient(ellipse at 50% 42%, var(--sc-55) 0%, var(--sc-56) 100%);
}
.sf-stage-screen {
  position: relative;
  display: block;
  width: min(100%, calc(clamp(320px, 46vh, 460px) * 16 / 9));
  max-height: 100%;
  aspect-ratio: 16 / 9;
}
.sf-stage-artwork {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  user-select: none;
  pointer-events: none;
  z-index: 1;
}
.sf-stage-artwork-prev {
  z-index: 1;
}
.sf-stage-artwork.is-entering {
  z-index: 2;
  animation: sf-stage-art-in 220ms cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes sf-stage-art-in {
  from { opacity: 0; transform: translateX(8px); }
  to { opacity: 1; transform: none; }
}
.sf-stage-rim {
  position: absolute;
  inset: 0;
  border-radius: 12px;
  border: 1px solid var(--sc-57);
  pointer-events: none;
  z-index: 3;
}
.sf-stage-filmstrip {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}
.sf-stage-film-btn {
  appearance: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px 6px 6px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sc-58);
  color: var(--sf-ink-2);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  line-height: 22px;
  transition-property: transform, background-color, border-color, color;
  transition-duration: 180ms;
  transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-stage-film-btn:hover {
  border-color: var(--sc-59);
  color: var(--sf-ink);
}
.sf-stage-film-btn[data-active="true"] {
  color: var(--sf-ink);
  font-weight: 600;
  background: var(--sf-surface);
  border-color: var(--sf-accent);
  transform: translateY(-1px);
}
.sf-stage-film-btn:active {
  transform: scale(0.98);
}
.sf-stage-film-btn:focus-visible {
  outline: 2px solid var(--sf-focus-ring);
  outline-offset: 2px;
}
.sf-stage-film-thumb {
  width: 72px;
  height: 46px;
  border-radius: 6px;
  overflow: hidden;
  flex: none;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}
.sf-stage-film-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.sf-stage-film-label {
  font-size: 15px;
  line-height: 22px;
  white-space: nowrap;
}
.sf-stage-dock-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  min-width: 0;
}
.sf-stage-dock-note {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  min-width: 0;
}
.sf-stage-dock {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 12px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  box-shadow: var(--sf-shadow-sm);
  flex-wrap: wrap;
}
.sf-stage-dock-divider {
  width: 1px;
  height: 22px;
  background: var(--sf-hairline);
  margin: 0 2px;
  flex: none;
}
.sf-stage-accept-btn.sf-ui-btn.is-accepted-quiet {
  background: var(--sf-surface-subtle);
  border-color: transparent;
  color: var(--sf-ok);
}
.sf-inspection-panel .sf-inspect-send-btn.sf-ui-btn:disabled {
  opacity: 1;
  background: var(--sc-60);
  color: var(--sf-ink-2);
  border-color: var(--sf-hairline);
  cursor: not-allowed;
}

/* ==========================================================================
   Reduced motion — zero transforms/scales/loops, gentle 140ms opacity fades only
   ========================================================================== */
@media (prefers-reduced-motion: reduce) {
  .sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission *,
  .sf-inspection-panel[data-sf-side-panel="inspect"] *,
  .sf-stage-lens *,
  .sf-lens-corners,
  .sf-lens-corners-bite {
    animation: none;
    transition-property: opacity, background-color, border-color, color;
    transition-duration: 140ms;
    transition-timing-function: linear;
    transition-delay: 0ms;
    transform: none;
    scale: none;
  }
  .sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-check-pop,
  .sf-inspection-panel .sf-check-pop,
  .sf-stage-lens .sf-check-pop {
    stroke-dashoffset: 0;
  }
  .sf-lens-corners-bite,
  .sf-commission-mood-dot,
  .sf-commission-avatar-halo,
  .sf-commission-ref-collapse {
    transition-property: opacity;
  }
  .sf-commission-mood-dot {
    opacity: 0.85;
  }
  .sf-commission-flight-layer {
    display: none;
    animation: none;
  }
  .sf-commission-sea-line {
    transform: none;
    scale: none;
    opacity: 0.45;
    transition-property: opacity;
    transition-duration: 140ms;
  }
  .sf-commission-canvas:focus-within .sf-commission-sea-line {
    opacity: 1;
  }
  .sf-commission-ratio-chip:active:not(:disabled),
  .sf-commission-target-chip:active:not(:disabled),
  .sf-stage-film-btn:active:not(:disabled),
  .sf-inspection-close:active:not(:disabled),
  .sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission .sf-press:active:not(:disabled) {
    transform: none;
    scale: none;
  }
  .sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission {
    animation: sf-scene-fade-only-in 140ms linear;
    transition-property: opacity;
    transition-duration: 140ms;
  }
  .sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission.is-leaving {
    animation: sf-scene-fade-only-out 140ms linear forwards;
  }
  .sf-dialog-portal-root .sf-dialog-panel.sf-scene-commission.is-leaving .sf-commission-exit-sentinel {
    animation: sf-scene-sentinel-hold 140ms linear forwards;
  }
  .sf-inspection-panel[data-sf-side-panel="inspect"] {
    animation: sf-scene-fade-only-in 140ms linear;
    transition-property: opacity;
    transition-duration: 140ms;
  }
  .sf-inspection-panel[data-sf-side-panel="inspect"].is-leaving {
    animation: sf-scene-fade-only-out 140ms linear forwards;
  }
  .sf-inspection-panel[data-sf-side-panel="inspect"] .sf-inspection-tab-pane {
    animation: sf-scene-fade-only-in 140ms linear;
    transform: none;
  }
  .sf-stage-lens .sf-stage-artwork.is-entering {
    animation: sf-scene-fade-only-in 140ms linear;
    transform: none;
  }
  .sf-stage-lens .sf-stage-status-pill.is-accepted {
    animation: none;
    transform: none;
  }
}
`;
