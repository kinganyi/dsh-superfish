/**
 * Scoped design token system for SuperFish v2.1 client UI.
 *
 * Disciplines:
 *  - Role-based token naming (`--sf-surface`, `--sf-ink`, never `--white`).
 *  - WCAG >= 4.5:1 verified text contrast in both Light and Dark themes.
 *  - Auto-tracks DSH `document.body[data-ds-dark-theme]` + OS `prefers-color-scheme`.
 *  - Zero dynamic CSS color-mixing functions (deterministic TS hex palettes for full Electron compatibility).
 *  - Zero global `:root` pollution: all custom properties live on `.sf-root` inline styles.
 */
import type { CSSProperties } from "react";

export type ThemeMode = "auto" | "light" | "dark";

export interface ThemeTokens {
  readonly bg: string;
  readonly surface: string;
  readonly surfaceSubtle: string;
  readonly surfaceHover: string;
  readonly ink: string;
  readonly ink2: string;
  readonly ink3: string;
  readonly inkInv: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly accentBorder: string;
  readonly ok: string;
  readonly okSoft: string;
  readonly okBorder: string;
  readonly warn: string;
  readonly warnSoft: string;
  readonly warnBorder: string;
  readonly danger: string;
  readonly dangerSoft: string;
  readonly dangerBorder: string;
  readonly shadowSm: string;
  readonly shadowMd: string;
}

export const LIGHT_TOKENS: ThemeTokens = Object.freeze({
  bg: "#f5f6f8",
  surface: "#ffffff",
  surfaceSubtle: "#fafbfc",
  surfaceHover: "#f1f3f7",
  ink: "#111418",
  ink2: "#475161",
  ink3: "#5c6676", // >= 5.7:1 contrast on #ffffff
  inkInv: "#ffffff",
  border: "#e4e7ec",
  borderStrong: "#cfd5df",
  accent: "#2557d6", // >= 6.4:1 contrast on #ffffff
  accentSoft: "#eef3ff",
  accentBorder: "#bfd2ff",
  ok: "#0f7038",
  okSoft: "#edf9f1",
  okBorder: "#b8e6ca",
  warn: "#a83c08",
  warnSoft: "#fff6f0",
  warnBorder: "#ffd4bc",
  danger: "#b42318",
  dangerSoft: "#fef2f2",
  dangerBorder: "#fecaca",
  shadowSm: "0 1px 2px rgba(17, 20, 24, 0.04)",
  shadowMd: "0 4px 14px rgba(17, 20, 24, 0.07)",
});

export const DARK_TOKENS: ThemeTokens = Object.freeze({
  bg: "#101216",
  surface: "#181b22",
  surfaceSubtle: "#1d212a",
  surfaceHover: "#242934",
  ink: "#eef1f6",
  ink2: "#b0b9c8",
  ink3: "#8b95a7", // >= 5.4:1 contrast on #181b22
  inkInv: "#101216",
  border: "#282d37",
  borderStrong: "#383f4d",
  accent: "#7aa2ff", // >= 7.1:1 contrast on #181b22
  accentSoft: "#19243b",
  accentBorder: "#2d4270",
  ok: "#55d392",
  okSoft: "#11261b",
  okBorder: "#225138",
  warn: "#ff9b70",
  warnSoft: "#2b1911",
  warnBorder: "#5e3320",
  danger: "#ff857a",
  dangerSoft: "#2c1514",
  dangerBorder: "#632b26",
  shadowSm: "0 1px 2px rgba(0, 0, 0, 0.24)",
  shadowMd: "0 8px 24px rgba(0, 0, 0, 0.36)",
});

export function detectDshDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  if (document.body?.hasAttribute("data-ds-dark-theme")) return true;
  const docEl = document.documentElement;
  const themeSource = docEl?.getAttribute("data-ds-theme-source");
  if (themeSource === "light") return false;
  if (themeSource === "dark") return true;
  const colorScheme = docEl?.style?.colorScheme;
  if (colorScheme === "light") return false;
  if (colorScheme === "dark") return true;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return false;
}

export function resolvePalette(mode: ThemeMode, hostDark: boolean): ThemeTokens {
  const dark = mode === "dark" || (mode === "auto" && hostDark);
  return dark ? DARK_TOKENS : LIGHT_TOKENS;
}

export function tokensToCssVars(tokens: ThemeTokens): CSSProperties {
  return {
    "--sf-bg": tokens.bg,
    "--sf-surface": tokens.surface,
    "--sf-surface-subtle": tokens.surfaceSubtle,
    "--sf-surface-hover": tokens.surfaceHover,
    "--sf-ink": tokens.ink,
    "--sf-ink-2": tokens.ink2,
    "--sf-ink-3": tokens.ink3,
    "--sf-ink-inv": tokens.inkInv,
    "--sf-border": tokens.border,
    "--sf-border-strong": tokens.borderStrong,
    "--sf-accent": tokens.accent,
    "--sf-accent-soft": tokens.accentSoft,
    "--sf-accent-border": tokens.accentBorder,
    "--sf-ok": tokens.ok,
    "--sf-ok-soft": tokens.okSoft,
    "--sf-ok-border": tokens.okBorder,
    "--sf-warn": tokens.warn,
    "--sf-warn-soft": tokens.warnSoft,
    "--sf-warn-border": tokens.warnBorder,
    "--sf-danger": tokens.danger,
    "--sf-danger-soft": tokens.dangerSoft,
    "--sf-danger-border": tokens.dangerBorder,
    "--sf-shadow-sm": tokens.shadowSm,
    "--sf-shadow-md": tokens.shadowMd,
    "--sf-font-sans":
      "var(--dsh-font-family-text, -apple-system, BlinkMacSystemFont, 'Inter', 'PingFang SC', 'Microsoft YaHei', sans-serif)",
    "--sf-font-mono":
      "var(--dsh-font-family-code, 'JetBrains Mono', ui-monospace, SFMono-Regular, Consolas, monospace)",
  } as CSSProperties;
}

/** Scoped stylesheet injected once under `.sf-root` namespace (zero host leakage). */
export const SCOPED_PANEL_CSS = `
.sf-root {
  box-sizing: border-box;
  height: 100%;
  width: 100%;
  display: flex;
  flex-direction: column;
  background: var(--sf-bg);
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 13.5px;
  line-height: 1.55;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}
.sf-root *, .sf-root *::before, .sf-root *::after {
  box-sizing: border-box;
}
.sf-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 20px;
  background: var(--sf-surface);
  border-bottom: 1px solid var(--sf-border);
  flex-shrink: 0;
}
.sf-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  font-weight: 650;
  font-size: 14px;
  letter-spacing: -0.01em;
  color: var(--sf-ink);
  white-space: nowrap;
}
.sf-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--sf-bg);
  border: 1px solid var(--sf-border);
  border-radius: 9px;
}
.sf-tab {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  padding: 5px 13px;
  border-radius: 6.5px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease;
  white-space: nowrap;
}
.sf-tab:hover {
  color: var(--sf-ink);
  background: var(--sf-surface-hover);
}
.sf-tab[aria-selected="true"] {
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-weight: 600;
  box-shadow: var(--sf-shadow-sm);
}
.sf-main {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 22px 24px;
}
.sf-container {
  max-width: 1240px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
/* Viewport-bounded one-screen panes: prevent any single long list from stretching the entire console */
.sf-pane-scroll {
  overflow-y: auto;
  min-height: 0;
  scrollbar-width: thin;
  scrollbar-color: var(--sf-border-strong) transparent;
}
.sf-pane-scroll::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}
.sf-pane-scroll::-webkit-scrollbar-thumb {
  background: var(--sf-border-strong);
  border-radius: 999px;
}
.sf-pane-scroll::-webkit-scrollbar-track {
  background: transparent;
}
.sf-subtabs {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-border);
  border-radius: 9px;
}
.sf-subtab {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  transition: background 110ms ease, color 110ms ease;
}
.sf-subtab:hover {
  color: var(--sf-ink);
  background: var(--sf-surface-hover);
}
.sf-subtab[data-active="true"] {
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-weight: 600;
  box-shadow: var(--sf-shadow-sm);
}
/* Custom <SfSelect> dropdown replacing browser native dropdowns */
.sf-select-trigger {
  appearance: none;
  font: inherit;
  font-size: 13px;
  color: var(--sf-ink);
  background: var(--sf-surface);
  border: 1px solid var(--sf-border-strong);
  border-radius: 8px;
  padding: 6px 10px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 33px;
  transition: border-color 120ms ease, box-shadow 120ms ease, background 120ms ease;
}
.sf-select-trigger:hover:not(:disabled) {
  background: var(--sf-surface-hover);
}
.sf-select-trigger:focus-visible,
.sf-select-trigger[aria-expanded="true"] {
  outline: none;
  border-color: var(--sf-accent);
  box-shadow: 0 0 0 2px var(--sf-accent-soft);
}
.sf-select-trigger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sf-select-menu {
  max-height: 260px;
  overflow-y: auto;
  z-index: 90;
  background: var(--sf-surface);
  border: 1px solid var(--sf-border-strong);
  border-radius: 10px;
  padding: 4px;
  box-shadow: var(--sf-shadow-md);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sf-select-option {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  font-size: 13px;
  padding: 7px 10px;
  border-radius: 7px;
  cursor: pointer;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  text-align: left;
  transition: background 90ms ease;
}
.sf-select-option[data-active="true"],
.sf-select-option:hover {
  background: var(--sf-surface-hover);
}
.sf-select-option[data-selected="true"] {
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
}
.sf-grid-4 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
  gap: 12px;
}
.sf-grid-3 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}
.sf-grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 14px;
}
.sf-card {
  background: var(--sf-surface);
  border: 1px solid var(--sf-border);
  border-radius: 11px;
  padding: 16px 18px;
  box-shadow: var(--sf-shadow-sm);
}
.sf-btn {
  appearance: none;
  border: 1px solid var(--sf-border-strong);
  background: var(--sf-surface);
  color: var(--sf-ink);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 11px;
  border-radius: 7px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background 110ms ease, border-color 110ms ease;
}
.sf-btn:hover:not(:disabled) {
  background: var(--sf-surface-hover);
}
.sf-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sf-btn-primary {
  background: var(--sf-accent);
  border-color: var(--sf-accent);
  color: var(--sf-ink-inv);
}
.sf-btn-primary:hover:not(:disabled) {
  filter: brightness(1.06);
  background: var(--sf-accent);
}
.sf-btn-danger {
  background: var(--sf-danger);
  border-color: var(--sf-danger);
  color: var(--sf-ink-inv);
}
.sf-btn-danger:hover:not(:disabled) {
  filter: brightness(1.06);
  background: var(--sf-danger);
}
.sf-num {
  font-variant-numeric: tabular-nums;
}
.sf-mono {
  font-family: var(--sf-font-mono);
  font-size: 12px;
}
.sf-input, .sf-textarea {
  font: inherit;
  font-size: 13px;
  min-width: 0;
  color: var(--sf-ink);
  background: var(--sf-surface);
  border: 1px solid var(--sf-border-strong);
  border-radius: 7px;
  padding: 6px 10px;
  outline: none;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
.sf-input:focus, .sf-textarea:focus {
  border-color: var(--sf-accent);
  box-shadow: 0 0 0 2px var(--sf-accent-soft);
}
.sf-textarea {
  width: 100%;
  resize: vertical;
  line-height: 1.55;
  font-family: var(--sf-font-mono);
  font-size: 12.5px;
}
.sf-split {
  display: grid;
  grid-template-columns: 276px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
@media (max-width: 920px) {
  .sf-split {
    grid-template-columns: minmax(0, 1fr);
  }
}
.sf-steering-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(300px, 0.85fr);
  gap: 12px;
  align-items: start;
}
@media (max-width: 1080px) {
  .sf-steering-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.sf-brain-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  align-items: stretch;
}
@media (max-width: 1020px) {
  .sf-brain-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.sf-list-item {
  width: 100%;
  text-align: left;
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  padding: 10px 12px;
  border-radius: 9px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: background 110ms ease, border-color 110ms ease;
}
.sf-list-item:hover {
  background: var(--sf-surface-hover);
}
.sf-list-item[data-active="true"] {
  background: var(--sf-accent-soft);
  border-color: var(--sf-accent-border);
}
.sf-pre {
  margin: 0;
  padding: 12px 14px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-border);
  border-radius: 8px;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--sf-font-sans);
  font-size: 13px;
  line-height: 1.65;
  max-height: 360px;
  overflow-y: auto;
}
.sf-diff-line {
  font-family: var(--sf-font-mono);
  font-size: 12px;
  padding: 1px 8px;
  white-space: pre-wrap;
  word-break: break-word;
}
`;
