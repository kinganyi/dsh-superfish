/**
 * 样板 1 视觉基调与样式常量。
 * - 三种审美预设：甲「影院深审片台」（cinema）、乙「纸质浅工作台」（paper）、丙「跟随宿主」（host，默认）。
 * - host 模式在亮/暗/auto 下都只输出 `--sf-*` 运行时令牌映射，跟随外层 SfSurfaceScope 内联的当前主题色值；
 *   cinema / paper 是显式艺术预设，保留固定板，不再在 host+light/dark 时自动套用。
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
      "--dl-ink-3": "#9aa5b8",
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
      "--dl-ink-3": "#6e665b",
      "--dl-border": "#e3dcd0",
      "--dl-accent": "#c2410c",
      "--dl-accent-soft": "rgba(194, 65, 12, 0.1)",
      "--dl-accent-ink": "#ffffff",
      "--dl-ok": "#0f6a32",
      "--dl-ok-soft": "rgba(21, 128, 61, 0.1)",
      "--dl-warn": "#9a4608",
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
      "--dl-ink-3": "var(--sf-ink-3, var(--sf-ink-2, #4b5768))",
      "--dl-border": "var(--sf-border, #dfe4ea)",
      "--dl-accent": "var(--sf-accent, #2563eb)",
      "--dl-accent-soft": "var(--sf-accent-soft, rgba(37, 99, 235, 0.1))",
      "--dl-accent-ink": "var(--sf-btn-primary-fg, #ffffff)",
      "--dl-ok": "var(--sf-ok, #0f6a32)",
      "--dl-ok-soft": "var(--sf-ok-soft, rgba(21, 128, 61, 0.1))",
      "--dl-warn": "var(--sf-warn, #9a4608)",
      "--dl-danger": "var(--sf-danger, #b91c1c)",
      "--dl-danger-soft": "var(--sf-danger-soft, rgba(185, 28, 28, 0.1))",
      "--dl-stage": "var(--sf-surface-well, #0f172a)",
      "--dl-shadow": "var(--sf-shadow-sm, 0 2px 8px rgba(15, 23, 42, 0.06))",
    },
  },
};

/**
 * host 模式在所有深浅模式下都返回 `--sf-*` 运行时映射（由外层 SfSurfaceScope 内联解析当前亮/暗/自定义主题）；
 * cinema / paper 仅在显式选择时保留其固定艺术板，不再在 host+light/dark 时自动套用。
 */
export function presetVarsFor(preset: VisualPresetKey, _themeMode?: DeliveryThemeMode): Record<string, string> {
  if (preset !== "host") return DELIVERY_THEME_PRESETS[preset].vars;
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
  border-radius: 12px;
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
  gap: 4px;
  min-height: 36px;
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--sf-border, var(--dl-border));
  background: var(--dl-panel);
  color: var(--dl-ink);
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  text-decoration: none;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.sf-dl-btn:hover:not(:disabled) { background: var(--dl-panel-2); }
.sf-dl-btn:active:not(:disabled) { transform: none; }
.sf-dl-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.sf-dl-btn-primary {
  background: var(--sf-btn-primary-bg, var(--dsw-alias-button-primary-fill, #075c63));
  border-color: transparent;
  color: var(--sf-btn-primary-fg, #ffffff);
  font-weight: 600;
  box-shadow: none;
}
.sf-dl-btn-primary:hover:not(:disabled) {
  background: var(--sf-btn-primary-hover-bg, var(--dsw-alias-button-primary-hover, #054a50));
  border-color: transparent;
  color: var(--sf-btn-primary-fg, #ffffff);
}
.sf-dl-btn-ok {
  background: var(--dl-panel);
  border-color: var(--sf-border, var(--dl-border));
  color: var(--dl-ink);
}
.sf-dl-btn-danger {
  background: var(--dl-panel);
  border-color: var(--sf-danger-border, var(--dl-danger));
  color: var(--sf-danger, var(--dl-danger));
}
.sf-dl-btn-danger:hover:not(:disabled) {
  background: var(--sf-danger-soft, var(--dl-danger-soft));
  border-color: var(--sf-danger, var(--dl-danger));
  color: var(--sf-danger, var(--dl-danger));
}
.sf-dl-btn-sm {
  height: 32px;
  min-height: 32px;
  padding: 0 10px;
  font-size: 15px;
  line-height: 22px;
  border-radius: 8px;
}
.sf-dl-btn:focus-visible, .sf-dl-chip:focus-visible, .sf-dl-tree-item:focus-visible {
  outline: 2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg, #075c63));
  outline-offset: 2px;
}
.sf-dl-btn:focus:not(:focus-visible), .sf-dl-chip:focus:not(:focus-visible), .sf-dl-tree-item:focus:not(:focus-visible) {
  outline: none;
}
.sf-dl-chip {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--dl-border);
  background: var(--dl-panel);
  color: var(--dl-ink-2);
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
}
.sf-dl-chip:hover { background: var(--dl-panel-2); color: var(--dl-ink); }
.sf-dl-badge {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  border: 1px solid var(--dl-border);
  background: var(--dl-panel-2);
  color: var(--dl-ink-2);
}
.sf-dl-badge[data-tone="ok"] { background: var(--sf-ok-soft, var(--dl-ok-soft)); color: var(--sf-ok, var(--dl-ok)); border-color: var(--sf-ok-border, var(--dl-ok)); }
.sf-dl-badge[data-tone="warn"] { background: var(--sf-warn-soft, var(--dl-accent-soft)); color: var(--sf-warn, var(--dl-warn)); border-color: var(--sf-warn-border, var(--dl-warn)); }
.sf-dl-badge[data-tone="danger"] { background: var(--sf-danger-soft, var(--dl-danger-soft)); color: var(--sf-danger, var(--dl-danger)); border-color: var(--sf-danger-border, var(--dl-danger)); }
.sf-dl-input, .sf-dl-textarea, .sf-dl-select {
  width: 100%;
  min-height: 36px;
  border: 1px solid var(--sf-border-strong, var(--dl-border));
  background: var(--dl-panel);
  color: var(--dl-ink);
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 15px;
  line-height: 22px;
  font-family: inherit;
  outline: none;
}
.sf-dl-input:is(:focus, :focus-visible), .sf-dl-textarea:is(:focus, :focus-visible), .sf-dl-select:is(:focus, :focus-visible) {
  outline: none;
  outline-offset: 0;
  border-color: var(--sf-focus-ring, var(--sf-accent, var(--dl-accent)));
  box-shadow: 0 0 0 2px var(--sf-focus-halo, rgba(7, 92, 99, 0.18));
}
.sf-dl-input::placeholder, .sf-dl-textarea::placeholder { color: var(--sf-ink-2, var(--dsw-alias-label-secondary, #40515d)); opacity: 1; }
.sf-dl-textarea { min-height: 72px; resize: vertical; line-height: 24px; padding: 8px 12px; }
.sf-dl-muted { color: var(--dl-ink-2); font-size: 15px; line-height: 22px; }
.sf-dl-mono { font-family: var(--sf-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
.sf-kr-card { position: relative; transition: box-shadow 0.2s ease, border-color 0.2s ease; }
.sf-kr-card.sf-kr-highlight,
.sf-dl-root .sf-kr-highlight {
  border-color: var(--sf-btn-primary-bg, var(--dl-accent)) !important;
  box-shadow: 0 0 0 3px var(--dl-accent-soft) !important;
}
.sf-dl-notice-ok {
  border: 1px solid var(--sf-ok-border, var(--dl-ok));
  background: var(--sf-ok-soft, var(--dl-ok-soft));
  color: var(--sf-ok, var(--dl-ok));
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 15px;
  line-height: 22px;
}
.sf-dl-notice-err {
  border: 1px solid var(--sf-danger-border, var(--dl-danger));
  background: var(--sf-danger-soft, var(--dl-danger-soft));
  color: var(--sf-danger, var(--dl-danger));
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 15px;
  line-height: 22px;
}
.sf-dl-region-box {
  position: absolute;
  border: 2px solid var(--dl-accent);
  background: var(--dl-accent-soft);
  pointer-events: auto;
  cursor: pointer;
  box-sizing: border-box;
}
.sf-dl-region-box[data-active="true"] {
  border-color: var(--sf-accent-2, #fde047);
  background: var(--sf-zone-soft, rgba(253, 224, 71, 0.26));
}
.sf-dl-md { font-size: 15px; line-height: 1.6; color: var(--dl-ink); font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); }
.sf-dl-md h1, .sf-dl-md h2, .sf-dl-md h3, .sf-dl-md h4 { margin: 16px 0 8px; line-height: 1.4; font-weight: 600; font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); }
.sf-dl-md h1 { font-size: 24px; } .sf-dl-md h2 { font-size: 18px; } .sf-dl-md h3 { font-size: 16px; } .sf-dl-md h4 { font-size: 15px; }
.sf-dl-md p { margin: 8px 0; }
.sf-dl-md table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 15px; }
.sf-dl-md th, .sf-dl-md td { border: 1px solid var(--dl-border); padding: 8px; text-align: left; }
.sf-dl-md th { background: var(--dl-panel-2); position: sticky; top: 0; }
.sf-dl-md code {
  background: var(--dl-panel-2);
  border: 1px solid var(--dl-border);
  border-radius: 4px;
  padding: 0 4px;
  font-family: var(--sf-font-mono, ui-monospace, monospace);
  font-size: 15px;
}
.sf-dl-md pre { background: var(--dl-panel-2); padding: 12px; border-radius: 8px; overflow: auto; font-size: 15px; }
.sf-dl-md pre code { background: transparent; border: 0; padding: 0; }
.sf-dl-md blockquote { margin: 8px 0; padding: 4px 12px; border-left: 3px solid var(--dl-accent); color: var(--dl-ink-2); }
.sf-dl-md img { max-width: 100%; border-radius: 8px; cursor: zoom-in; border: 1px solid var(--dl-border); }
.sf-dl-table-wrap { overflow: auto; max-height: 440px; border: 1px solid var(--dl-border); border-radius: 8px; }
.sf-dl-table { border-collapse: separate; border-spacing: 0; table-layout: fixed; font-size: 15px; }
.sf-dl-table th, .sf-dl-table td {
  border-right: 1px solid var(--dl-border);
  border-bottom: 1px solid var(--dl-border);
  padding: 8px 12px;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  position: relative;
}
.sf-dl-table th { background: var(--dl-panel-2); font-weight: 600; }
.sf-dl-tree-item { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 4px 8px; border-radius: 8px; border: 1px solid transparent; background: transparent; cursor: pointer; font-size: 15px; line-height: 22px; font-family: inherit; color: var(--dl-ink); }
.sf-dl-tree-item:hover, .sf-dl-tree-item[data-selected="true"] { background: var(--dl-panel-2); }
`;
