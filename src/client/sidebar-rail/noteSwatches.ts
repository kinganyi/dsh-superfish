/**
 * 便签八色色块单源：色键与服务端契约 RAIL_NOTE_COLORS 一致（黄橙红粉紫蓝绿灰）。
 * 亮/暗两组高亮填充只在本文件声明，列表左边框、新建与编辑色块统一消费
 * `--sfr-note-<key>`，不改共享主题文件，也不引入图片或外部素材。
 */
import type { RailNoteColor } from "../../shared/sidebar-rail-contract.ts";

export const NOTE_COLOR_KEYS = ["yellow", "orange", "red", "pink", "purple", "blue", "green", "gray"] as const satisfies readonly RailNoteColor[];
export const DEFAULT_NOTE_COLOR: RailNoteColor = "yellow";

export interface NoteSwatchDefinition {
  readonly key: RailNoteColor;
  readonly label: string;
  /** 浅色主题的高亮填充（明亮、低灰）。 */
  readonly light: string;
  /** 深色主题的高亮填充（保持鲜亮同时与深底可分）。 */
  readonly dark: string;
  /** 勾选标记与图案前景色：在 light/dark 填充上都保持高对比。 */
  readonly ink: string;
}

export const NOTE_SWATCHES: readonly NoteSwatchDefinition[] = [
  { key: "yellow", label: "黄", light: "#FFD93D", dark: "#FFE169", ink: "#2B2100" },
  { key: "orange", label: "橙", light: "#FF9A3D", dark: "#FFB067", ink: "#331500" },
  { key: "red", label: "红", light: "#FF6B6B", dark: "#FF8585", ink: "#3A0A0A" },
  { key: "pink", label: "粉", light: "#FF8CC6", dark: "#FFA3D2", ink: "#3A0B24" },
  { key: "purple", label: "紫", light: "#B79CFF", dark: "#C9B4FF", ink: "#1F0F52" },
  { key: "blue", label: "蓝", light: "#66B8FF", dark: "#86CAFF", ink: "#042447" },
  { key: "green", label: "绿", light: "#5FD98A", dark: "#7EEBA4", ink: "#05351A" },
  { key: "gray", label: "灰", light: "#BFC8D6", dark: "#A9B6CA", ink: "#1B2430" },
];

export const NOTE_COLOR_LABEL: Record<RailNoteColor, string> = Object.fromEntries(
  NOTE_SWATCHES.map(swatch => [swatch.key, swatch.label]),
) as Record<RailNoteColor, string>;

/** 统一 CSS 变量引用：列表边框与色块都指向同一组变量。 */
export const NOTE_COLOR_HEX: Record<RailNoteColor, string> = Object.fromEntries(
  NOTE_COLOR_KEYS.map(key => [key, `var(--sfr-note-${key})`]),
) as Record<RailNoteColor, string>;

export function normalizeNoteColor(value: RailNoteColor | null | undefined): RailNoteColor {
  return value && (NOTE_COLOR_KEYS as readonly string[]).includes(value) ? value : "gray";
}

function declarations(defs: readonly NoteSwatchDefinition[], field: "light" | "dark" | "ink"): string {
  return defs.map(def => `--sfr-note-${field === "ink" ? `ink-${def.key}` : def.key}: ${def[field]};`).join("\n  ");
}

/**
 * 便签局部样式：变量挂在便签根 `.sfr-root.sfr-jot` 上，深色用宿主
 * `.sfr-desk[data-theme="dark"]` 覆盖；所有选择器限定在便签模块内。
 */
export const NOTE_SWATCH_CSS = `
.sfr-root.sfr-jot {
  ${declarations(NOTE_SWATCHES, "light")}
  ${declarations(NOTE_SWATCHES, "ink")}
}
.sfr-desk[data-theme="dark"] .sfr-root.sfr-jot {
  ${declarations(NOTE_SWATCHES, "dark")}
  ${declarations(NOTE_SWATCHES, "ink")}
}
.sfr-root.sfr-jot .sfr-note-swatches {
  display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; padding:0; margin:0;
}
.sfr-root.sfr-jot .sfr-note-swatch {
  flex:0 0 auto; position:relative; display:inline-flex; align-items:center; justify-content:center;
  width:36px; height:36px; min-width:36px; min-height:36px; padding:0; margin:0;
  border:0; border-radius:10px; background:transparent; color:inherit; box-shadow:none; cursor:pointer;
}
.sfr-root.sfr-jot .sfr-note-swatch-tile {
  display:inline-flex; align-items:center; justify-content:center;
  width:24px; height:24px; border-radius:7px; background:var(--sfr-swatch-bg);
  color:var(--sfr-swatch-ink); box-shadow:inset 0 0 0 1px rgba(0, 0, 0, 0.18);
  transition:transform 120ms ease;
}
.sfr-root.sfr-jot .sfr-note-swatch:hover:not(:disabled) .sfr-note-swatch-tile { transform:scale(1.08); }
.sfr-root.sfr-jot .sfr-note-swatch[aria-checked="true"] {
  box-shadow:0 0 0 2px var(--sf-surface), 0 0 0 4px var(--sf-accent);
}
.sfr-root.sfr-jot .sfr-note-swatch[aria-checked="true"] .sfr-note-swatch-tile {
  box-shadow:inset 0 0 0 1px rgba(0, 0, 0, 0.22);
}
.sfr-root.sfr-jot .sfr-note-swatch:focus-visible { outline:2px solid var(--sf-accent); outline-offset:2px; }
.sfr-root.sfr-jot .sfr-note-swatch:disabled { opacity:0.55; cursor:not-allowed; }
.sfr-root.sfr-jot .sfr-note-swatch-check { display:block; width:16px; height:16px; }
.sfr-root.sfr-jot .sfr-note-color-field { display:grid; gap:6px; min-width:0; }
.sfr-root.sfr-jot .sfr-note-color-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.sfr-root.sfr-jot .sfr-note-color-label { color:var(--sf-ink-2); font-size:var(--sf-font-meta,15px); font-weight:500; line-height:var(--sf-leading-meta,22px); }
${NOTE_SWATCHES.map(def => `.sfr-root.sfr-jot .sfr-note-swatch[data-color="${def.key}"] { --sfr-swatch-bg: var(--sfr-note-${def.key}); --sfr-swatch-ink: var(--sfr-note-ink-${def.key}); }`).join("\n")}
`;
