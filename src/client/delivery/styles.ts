/**
 * 样板 1 视觉基调与样式常量。
 * - 三种审美预设：甲「影院深审片台」（cinema）、乙「纸质浅工作台」（paper）、丙「跟随宿主」（host，默认）。
 * - 根节点 `data-theme-mode="dark|light|auto"` 与 `data-visual-preset` 供预览切换器现场切换深浅对比。
 * - 全部样式通过 TS 字符串注入 `<style>`，不使用任何 CSS 颜色混合函数。
 */
import type { CSSProperties } from "react";
import type { DeliveryThemeMode, VisualPresetKey } from "./types.ts";

export interface DeliveryThemePreset {
  readonly key: VisualPresetKey;
  readonly label: string;
  readonly themeMode: DeliveryThemeMode;
  readonly vars: Record<string, string>;
}

export const DELIVERY_THEME_PRESETS: Record<VisualPresetKey, DeliveryThemePreset> = {
  cinema: {
    key: "cinema",
    label: "影院深审片台",
    themeMode: "dark",
    vars: {
      "--dl-bg": "#12151d",
      "--dl-panel": "#1a1f2b",
      "--dl-panel-2": "#232a3a",
      "--dl-ink": "#f3f5fa",
      "--dl-ink-2": "#b9c2d4",
      "--dl-ink-3": "#7f8ba1",
      "--dl-border": "#2e384d",
      "--dl-accent": "#f59e0b",
      "--dl-accent-soft": "rgba(245, 158, 11, 0.16)",
      "--dl-accent-ink": "#17130a",
      "--dl-ok": "#34d399",
      "--dl-ok-soft": "rgba(52, 211, 153, 0.14)",
      "--dl-warn": "#fbbf24",
      "--dl-danger": "#f87171",
      "--dl-danger-soft": "rgba(248, 113, 113, 0.14)",
      "--dl-stage": "#090b10",
      "--dl-shadow": "0 10px 28px rgba(0, 0, 0, 0.42)",
    },
  },
  paper: {
    key: "paper",
    label: "纸质浅工作台",
    themeMode: "light",
    vars: {
      "--dl-bg": "#f7f4ee",
      "--dl-panel": "#fffdf9",
      "--dl-panel-2": "#f2ede4",
      "--dl-ink": "#23201b",
      "--dl-ink-2": "#575148",
      "--dl-ink-3": "#8b8377",
      "--dl-border": "#e3dcd0",
      "--dl-accent": "#c2410c",
      "--dl-accent-soft": "rgba(194, 65, 12, 0.1)",
      "--dl-accent-ink": "#ffffff",
      "--dl-ok": "#15803d",
      "--dl-ok-soft": "rgba(21, 128, 61, 0.1)",
      "--dl-warn": "#b45309",
      "--dl-danger": "#b91c1c",
      "--dl-danger-soft": "rgba(185, 28, 28, 0.09)",
      "--dl-stage": "#ebe5da",
      "--dl-shadow": "0 4px 16px rgba(60, 48, 28, 0.07)",
    },
  },
  host: {
    key: "host",
    label: "跟随宿主主题",
    themeMode: "auto",
    vars: {
      "--dl-bg": "var(--sf-bg, #f6f7f9)",
      "--dl-panel": "var(--sf-surface, #ffffff)",
      "--dl-panel-2": "var(--sf-surface-subtle, #f1f3f6)",
      "--dl-ink": "var(--sf-ink, #1b2430)",
      "--dl-ink-2": "var(--sf-ink-2, #4b5768)",
      "--dl-ink-3": "var(--sf-ink-3, #7d8794)",
      "--dl-border": "var(--sf-border, #dfe4ea)",
      "--dl-accent": "var(--sf-accent, #2563eb)",
      "--dl-accent-soft": "var(--sf-accent-soft, rgba(37, 99, 235, 0.1))",
      "--dl-accent-ink": "#ffffff",
      "--dl-ok": "var(--sf-ok, #15803d)",
      "--dl-ok-soft": "var(--sf-ok-soft, rgba(21, 128, 61, 0.1))",
      "--dl-warn": "var(--sf-warn, #b45309)",
      "--dl-danger": "var(--sf-danger, #b91c1c)",
      "--dl-danger-soft": "var(--sf-danger-soft, rgba(185, 28, 28, 0.1))",
      "--dl-stage": "var(--sf-surface-well, #0f172a)",
      "--dl-shadow": "var(--sf-shadow-sm, 0 2px 8px rgba(15, 23, 42, 0.06))",
    },
  },
};

export function presetVarsFor(preset: VisualPresetKey, themeMode: DeliveryThemeMode): Record<string, string> {
  if (preset !== "host") return DELIVERY_THEME_PRESETS[preset].vars;
  if (themeMode === "dark") return DELIVERY_THEME_PRESETS.cinema.vars;
  if (themeMode === "light") return DELIVERY_THEME_PRESETS.paper.vars;
  return DELIVERY_THEME_PRESETS.host.vars;
}

export function presetStyle(preset: VisualPresetKey, themeMode: DeliveryThemeMode): CSSProperties {
  return presetVarsFor(preset, themeMode) as unknown as CSSProperties;
}

let stylesInjected = false;

export function ensureDeliveryStyles(doc?: Document | null): void {
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  if (!d || stylesInjected) return;
  if (d.querySelector("style[data-sf-delivery-styles='v1']")) {
    stylesInjected = true;
    return;
  }
  const style = d.createElement("style");
  style.setAttribute("data-sf-delivery-styles", "v1");
  style.textContent = DELIVERY_STYLES_TEXT;
  d.head?.appendChild(style);
  stylesInjected = true;
}

export const DELIVERY_STYLES_TEXT = `
.sf-dl-root {
  color: var(--dl-ink);
  background: var(--dl-bg);
  font-family: var(--sf-font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
  line-height: 1.55;
  box-sizing: border-box;
}
.sf-dl-root *, .sf-dl-root *::before, .sf-dl-root *::after { box-sizing: border-box; }
.sf-dl-panel {
  background: var(--dl-panel);
  border: 1px solid var(--dl-border);
  border-radius: 10px;
  box-shadow: var(--dl-shadow);
}
.sf-dl-subpanel {
  background: var(--dl-panel-2);
  border: 1px solid var(--dl-border);
  border-radius: 8px;
}
.sf-dl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 11px;
  border-radius: 6px;
  border: 1px solid var(--dl-border);
  background: var(--dl-panel);
  color: var(--dl-ink);
  font-size: 12.5px;
  font-weight: 550;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
}
.sf-dl-btn:hover { background: var(--dl-panel-2); border-color: var(--dl-accent); }
.sf-dl-btn:active { transform: translateY(1px); }
.sf-dl-btn:disabled { opacity: 0.55; cursor: wait; }
.sf-dl-btn-primary {
  background: var(--dl-accent);
  border-color: var(--dl-accent);
  color: var(--dl-accent-ink);
  font-weight: 650;
}
.sf-dl-btn-primary:hover { background: var(--dl-accent); filter: brightness(1.06); }
.sf-dl-btn-ok {
  background: var(--dl-ok-soft);
  border-color: var(--dl-ok);
  color: var(--dl-ok);
}
.sf-dl-btn-danger {
  background: transparent;
  border-color: var(--dl-danger);
  color: var(--dl-danger);
}
.sf-dl-btn-sm { min-height: 26px; padding: 2px 8px; font-size: 12px; border-radius: 5px; }
.sf-dl-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--dl-border);
  background: var(--dl-panel-2);
  color: var(--dl-ink-2);
  font-size: 11.5px;
  cursor: pointer;
}
.sf-dl-chip:hover { border-color: var(--dl-accent); color: var(--dl-accent); }
.sf-dl-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  border: 1px solid var(--dl-border);
  background: var(--dl-panel-2);
  color: var(--dl-ink-2);
}
.sf-dl-badge[data-tone="ok"] { background: var(--dl-ok-soft); color: var(--dl-ok); border-color: var(--dl-ok); }
.sf-dl-badge[data-tone="warn"] { background: var(--dl-accent-soft); color: var(--dl-warn); border-color: var(--dl-warn); }
.sf-dl-badge[data-tone="danger"] { background: var(--dl-danger-soft); color: var(--dl-danger); border-color: var(--dl-danger); }
.sf-dl-input, .sf-dl-textarea, .sf-dl-select {
  width: 100%;
  border: 1px solid var(--dl-border);
  background: var(--dl-panel);
  color: var(--dl-ink);
  border-radius: 6px;
  padding: 6px 9px;
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}
.sf-dl-input:focus, .sf-dl-textarea:focus, .sf-dl-select:focus {
  border-color: var(--dl-accent);
  box-shadow: 0 0 0 2px var(--dl-accent-soft);
}
.sf-dl-textarea { min-height: 72px; resize: vertical; line-height: 1.5; }
.sf-dl-muted { color: var(--dl-ink-3); font-size: 12px; }
.sf-dl-mono { font-family: var(--sf-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
.sf-kr-card { position: relative; transition: box-shadow 0.2s ease, border-color 0.2s ease; }
.sf-kr-card.sf-kr-highlight,
.sf-dl-root .sf-kr-highlight {
  border-color: var(--dl-accent) !important;
  box-shadow: 0 0 0 3px var(--dl-accent-soft), 0 12px 28px rgba(245, 158, 11, 0.18) !important;
  outline: 2px solid var(--dl-accent);
  outline-offset: 2px;
}
.sf-dl-notice-ok {
  border: 1px solid var(--dl-ok);
  background: var(--dl-ok-soft);
  color: var(--dl-ok);
  border-radius: 7px;
  padding: 8px 11px;
  font-size: 12.5px;
}
.sf-dl-notice-err {
  border: 1px solid var(--dl-danger);
  background: var(--dl-danger-soft);
  color: var(--dl-danger);
  border-radius: 7px;
  padding: 8px 11px;
  font-size: 12.5px;
}
.sf-dl-region-box {
  position: absolute;
  border: 2px solid var(--dl-accent);
  background: rgba(245, 158, 11, 0.18);
  pointer-events: auto;
  cursor: pointer;
  box-sizing: border-box;
}
.sf-dl-region-box[data-active="true"] {
  border-color: #fde047;
  background: rgba(253, 224, 71, 0.26);
}
.sf-dl-md { font-size: 13.5px; line-height: 1.7; color: var(--dl-ink); }
.sf-dl-md h1, .sf-dl-md h2, .sf-dl-md h3, .sf-dl-md h4 { margin: 14px 0 8px; line-height: 1.35; }
.sf-dl-md h1 { font-size: 21px; } .sf-dl-md h2 { font-size: 18px; } .sf-dl-md h3 { font-size: 15.5px; }
.sf-dl-md p { margin: 6px 0; }
.sf-dl-md table { border-collapse: collapse; width: 100%; margin: 10px 0; font-size: 12.5px; }
.sf-dl-md th, .sf-dl-md td { border: 1px solid var(--dl-border); padding: 6px 9px; text-align: left; }
.sf-dl-md th { background: var(--dl-panel-2); position: sticky; top: 0; }
.sf-dl-md code {
  background: var(--dl-panel-2);
  border: 1px solid var(--dl-border);
  border-radius: 4px;
  padding: 1px 4px;
  font-family: var(--sf-font-mono, ui-monospace, monospace);
  font-size: 0.92em;
}
.sf-dl-md pre { background: var(--dl-panel-2); padding: 10px; border-radius: 6px; overflow: auto; }
.sf-dl-md blockquote { margin: 8px 0; padding: 4px 12px; border-left: 3px solid var(--dl-accent); color: var(--dl-ink-2); }
.sf-dl-md img { max-width: 100%; border-radius: 6px; cursor: zoom-in; border: 1px solid var(--dl-border); }
.sf-dl-table-wrap { overflow: auto; max-height: 440px; border: 1px solid var(--dl-border); border-radius: 8px; }
.sf-dl-table { border-collapse: separate; border-spacing: 0; table-layout: fixed; font-size: 12.5px; }
.sf-dl-table th, .sf-dl-table td {
  border-right: 1px solid var(--dl-border);
  border-bottom: 1px solid var(--dl-border);
  padding: 7px 10px;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  position: relative;
}
.sf-dl-table th { background: var(--dl-panel-2); font-weight: 650; }
.sf-dl-tree-item { display: flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 5px; cursor: pointer; font-size: 12.5px; }
.sf-dl-tree-item:hover, .sf-dl-tree-item[data-selected="true"] { background: var(--dl-panel-2); }
`;
