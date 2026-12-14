/**
 * SuperFish v2 Optical Terminal Design System — Mica + Liquid Glass + Electronic Precision.
 *
 * Aesthetic & Engineering Principles:
 *  1. Micro-Radius Geometry: Crisp instrument corners (`4px` panes/modals, `3px` controls,
 *     `2px` badges/tracks). Zero bloated consumer pill radii.
 *  2. Luminous Mica Canvas + Code/Electronic Backdrop: Dual-scale precision grid (24px minor
 *     hairline + 120px crosshair intersections), pointer-reactive optical refraction glow
 *     (`--sf-mx`, `--sf-my`), and subtle monospace telemetry coordinates behind the glass.
 *  3. Authentic Liquid Glass Acrylic: High translucency + strong `backdrop-filter: blur + saturate`,
 *     razor-sharp specular rim highlights, micro 4-corner optical reticles, and zero heavy shadows.
 *  4. Centered Optical Modals: Management, creation, provenance, and search use centered
 *     frosted-glass modals with crisp kinetic spring entry — no side-sliding drawers.
 *  5. Unified Polarity + Vivid Zone Accents: High-contrast luminous light and deep optical dark
 *     themes; neutral surfaces & semantic colors remain universal while zone accents shift cleanly.
 */
import type { CSSProperties } from "react";

export type ThemeMode = "auto" | "light" | "dark";
export type ZoneId = "warroom" | "brain" | "beings" | "evolution" | "system";

export interface ZoneAccent {
  readonly accent: string;
  readonly accent2: string;
  readonly soft: string;
  readonly line: string;
  readonly rgb: string;
  readonly code: string;
}

export interface ThemeTokens {
  readonly dark: boolean;
  readonly bg: string;
  readonly bgGlowA: string;
  readonly bgGlowB: string;
  readonly bgGlowC: string;
  readonly gridLine: string;
  readonly gridCross: string;
  readonly hatchLine: string;

  readonly glassTop: string;
  readonly glassBottom: string;
  readonly glassRim: string;
  readonly glassOuterRing: string;
  readonly glassShadow: string;
  readonly glassSolid: string;

  readonly surface: string;
  readonly surfaceSubtle: string;
  readonly surfaceHover: string;
  readonly surfaceWell: string;
  readonly codeWell: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly hairline: string;

  readonly ink: string;
  readonly ink2: string;
  readonly ink3: string;
  readonly inkInv: string;

  readonly ok: string;
  readonly okSoft: string;
  readonly okBorder: string;
  readonly warn: string;
  readonly warnSoft: string;
  readonly warnBorder: string;
  readonly danger: string;
  readonly dangerSoft: string;
  readonly dangerBorder: string;

  readonly accent: string;
  readonly accentSoft: string;
  readonly accentBorder: string;
  readonly shadowSm: string;
  readonly shadowMd: string;

  readonly zones: Readonly<Record<ZoneId, ZoneAccent>>;
}

export const LIGHT_TOKENS: ThemeTokens = Object.freeze({
  dark: false,
  bg: "#F0F5FC",
  bgGlowA: "rgba(29, 91, 255, 0.15)",
  bgGlowB: "rgba(6, 182, 212, 0.14)",
  bgGlowC: "rgba(109, 40, 217, 0.10)",
  gridLine: "rgba(29, 78, 216, 0.055)",
  gridCross: "rgba(29, 78, 216, 0.22)",
  hatchLine: "rgba(15, 23, 42, 0.036)",

  glassTop: "rgba(255, 255, 255, 0.80)",
  glassBottom: "rgba(246, 250, 255, 0.60)",
  glassRim: "rgba(255, 255, 255, 0.96)",
  glassOuterRing: "rgba(15, 23, 42, 0.085)",
  glassShadow: "0 10px 28px -14px rgba(15, 23, 42, 0.12), 0 1px 3px rgba(15, 23, 42, 0.04)",
  glassSolid: "rgba(255, 255, 255, 0.94)",

  surface: "#FFFFFF",
  surfaceSubtle: "rgba(240, 246, 255, 0.72)",
  surfaceHover: "rgba(29, 91, 255, 0.065)",
  surfaceWell: "rgba(229, 238, 252, 0.56)",
  codeWell: "rgba(235, 242, 254, 0.74)",
  border: "rgba(15, 23, 42, 0.10)",
  borderStrong: "rgba(15, 23, 42, 0.18)",
  hairline: "rgba(15, 23, 42, 0.075)",

  ink: "#0A1222",
  ink2: "#2E3D58",
  ink3: "#576887",
  inkInv: "#FFFFFF",

  ok: "#059669",
  okSoft: "rgba(16, 185, 129, 0.12)",
  okBorder: "rgba(16, 185, 129, 0.36)",
  warn: "#D97706",
  warnSoft: "rgba(245, 158, 11, 0.13)",
  warnBorder: "rgba(245, 158, 11, 0.40)",
  danger: "#E11D48",
  dangerSoft: "rgba(225, 29, 72, 0.09)",
  dangerBorder: "rgba(225, 29, 72, 0.32)",

  accent: "#1D5BFF",
  accentSoft: "rgba(29, 91, 255, 0.11)",
  accentBorder: "rgba(29, 91, 255, 0.36)",
  shadowSm: "0 2px 6px -2px rgba(15, 23, 42, 0.07)",
  shadowMd: "0 20px 52px -18px rgba(15, 23, 42, 0.22)",

  zones: {
    warroom: {
      accent: "#1D5BFF",
      accent2: "#0284C7",
      soft: "rgba(29, 91, 255, 0.10)",
      line: "rgba(29, 91, 255, 0.32)",
      rgb: "29, 91, 255",
      code: "PRJ.TRACK",
    },
    brain: {
      accent: "#4F46E5",
      accent2: "#2563EB",
      soft: "rgba(79, 70, 229, 0.10)",
      line: "rgba(79, 70, 229, 0.32)",
      rgb: "79, 70, 229",
      code: "MEM.CORTEX",
    },
    beings: {
      accent: "#0891B2",
      accent2: "#0D9488",
      soft: "rgba(8, 145, 178, 0.10)",
      line: "rgba(8, 145, 178, 0.32)",
      rgb: "8, 145, 178",
      code: "BOT.ENTITY",
    },
    evolution: {
      accent: "#059669",
      accent2: "#0D9488",
      soft: "rgba(5, 150, 105, 0.10)",
      line: "rgba(5, 150, 105, 0.32)",
      rgb: "5, 150, 105",
      code: "EVO.KERNEL",
    },
    system: {
      accent: "#334155",
      accent2: "#64748B",
      soft: "rgba(51, 65, 85, 0.09)",
      line: "rgba(51, 65, 85, 0.28)",
      rgb: "51, 65, 85",
      code: "SYS.CONFIG",
    },
  },
});

export const DARK_TOKENS: ThemeTokens = Object.freeze({
  dark: true,
  bg: "#060B16",
  bgGlowA: "rgba(59, 130, 246, 0.19)",
  bgGlowB: "rgba(6, 182, 212, 0.15)",
  bgGlowC: "rgba(139, 92, 246, 0.15)",
  gridLine: "rgba(148, 163, 184, 0.068)",
  gridCross: "rgba(148, 163, 184, 0.24)",
  hatchLine: "rgba(255, 255, 255, 0.032)",

  glassTop: "rgba(19, 29, 52, 0.78)",
  glassBottom: "rgba(11, 18, 35, 0.62)",
  glassRim: "rgba(255, 255, 255, 0.15)",
  glassOuterRing: "rgba(255, 255, 255, 0.085)",
  glassShadow: "0 16px 40px -16px rgba(0, 0, 0, 0.65), 0 2px 6px rgba(0, 0, 0, 0.35)",
  glassSolid: "rgba(15, 23, 42, 0.95)",

  surface: "#10192D",
  surfaceSubtle: "rgba(18, 27, 48, 0.72)",
  surfaceHover: "rgba(96, 165, 250, 0.11)",
  surfaceWell: "rgba(6, 10, 20, 0.64)",
  codeWell: "rgba(5, 9, 19, 0.80)",
  border: "rgba(255, 255, 255, 0.10)",
  borderStrong: "rgba(255, 255, 255, 0.18)",
  hairline: "rgba(255, 255, 255, 0.075)",

  ink: "#F2F6FF",
  ink2: "#BCC8E3",
  ink3: "#8293B5",
  inkInv: "#060B16",

  ok: "#34D399",
  okSoft: "rgba(52, 211, 153, 0.16)",
  okBorder: "rgba(52, 211, 153, 0.40)",
  warn: "#FBBF24",
  warnSoft: "rgba(251, 191, 36, 0.16)",
  warnBorder: "rgba(251, 191, 36, 0.40)",
  danger: "#FB7185",
  dangerSoft: "rgba(251, 113, 133, 0.16)",
  dangerBorder: "rgba(251, 113, 133, 0.40)",

  accent: "#60A5FA",
  accentSoft: "rgba(96, 165, 250, 0.16)",
  accentBorder: "rgba(96, 165, 250, 0.44)",
  shadowSm: "0 2px 6px rgba(0, 0, 0, 0.38)",
  shadowMd: "0 24px 56px -16px rgba(0, 0, 0, 0.80)",

  zones: {
    warroom: {
      accent: "#60A5FA",
      accent2: "#38BDF8",
      soft: "rgba(96, 165, 250, 0.15)",
      line: "rgba(96, 165, 250, 0.38)",
      rgb: "96, 165, 250",
      code: "PRJ.TRACK",
    },
    brain: {
      accent: "#818CF8",
      accent2: "#60A5FA",
      soft: "rgba(129, 140, 248, 0.15)",
      line: "rgba(129, 140, 248, 0.38)",
      rgb: "129, 140, 248",
      code: "MEM.CORTEX",
    },
    beings: {
      accent: "#22D3EE",
      accent2: "#2DD4BF",
      soft: "rgba(34, 211, 238, 0.15)",
      line: "rgba(34, 211, 238, 0.38)",
      rgb: "34, 211, 238",
      code: "BOT.ENTITY",
    },
    evolution: {
      accent: "#34D399",
      accent2: "#2DD4BF",
      soft: "rgba(52, 211, 153, 0.15)",
      line: "rgba(52, 211, 153, 0.38)",
      rgb: "52, 211, 153",
      code: "EVO.KERNEL",
    },
    system: {
      accent: "#94A3B8",
      accent2: "#CBD5E1",
      soft: "rgba(148, 163, 184, 0.15)",
      line: "rgba(148, 163, 184, 0.36)",
      rgb: "148, 163, 184",
      code: "SYS.CONFIG",
    },
  },
});

export const ZONE_LABELS: Readonly<Record<ZoneId, string>> = Object.freeze({
  warroom: "项目跟进",
  brain: "知识记忆",
  beings: "BOT角色",
  evolution: "进化",
  system: "设置",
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

export function tokensToCssVars(tokens: ThemeTokens, zone: ZoneId = "warroom"): CSSProperties {
  const active = tokens.zones[zone];
  return {
    "--sf-bg": tokens.bg,
    "--sf-bg-glow-a": tokens.bgGlowA,
    "--sf-bg-glow-b": tokens.bgGlowB,
    "--sf-bg-glow-c": tokens.bgGlowC,
    "--sf-grid-line": tokens.gridLine,
    "--sf-grid-cross": tokens.gridCross,
    "--sf-hatch-line": tokens.hatchLine,

    "--sf-glass-top": tokens.glassTop,
    "--sf-glass-bottom": tokens.glassBottom,
    "--sf-glass-rim": tokens.glassRim,
    "--sf-glass-outer": tokens.glassOuterRing,
    "--sf-glass-shadow": tokens.glassShadow,
    "--sf-glass-solid": tokens.glassSolid,

    "--sf-surface": tokens.surface,
    "--sf-surface-subtle": tokens.surfaceSubtle,
    "--sf-surface-hover": tokens.surfaceHover,
    "--sf-surface-well": tokens.surfaceWell,
    "--sf-code-well": tokens.codeWell,
    "--sf-border": tokens.border,
    "--sf-border-strong": tokens.borderStrong,
    "--sf-hairline": tokens.hairline,

    "--sf-ink": tokens.ink,
    "--sf-ink-2": tokens.ink2,
    "--sf-ink-3": tokens.ink3,
    "--sf-ink-inv": tokens.inkInv,

    "--sf-ok": tokens.ok,
    "--sf-ok-soft": tokens.okSoft,
    "--sf-ok-border": tokens.okBorder,
    "--sf-warn": tokens.warn,
    "--sf-warn-soft": tokens.warnSoft,
    "--sf-warn-border": tokens.warnBorder,
    "--sf-danger": tokens.danger,
    "--sf-danger-soft": tokens.dangerSoft,
    "--sf-danger-border": tokens.dangerBorder,

    "--sf-accent": active.accent,
    "--sf-accent-2": active.accent2,
    "--sf-accent-soft": active.soft,
    "--sf-accent-border": active.line,
    "--sf-zone-accent": active.accent,
    "--sf-zone-accent-2": active.accent2,
    "--sf-zone-soft": active.soft,
    "--sf-zone-line": active.line,
    "--sf-zone-rgb": active.rgb,

    "--sf-shadow-sm": tokens.shadowSm,
    "--sf-shadow-md": tokens.shadowMd,

    /* Micro-chamfer precision radius scale */
    "--sf-r-panel": "4px",
    "--sf-r-ctrl": "3px",
    "--sf-r-micro": "2px",

    "--sf-font-sans":
      "var(--dsh-font-family-text, -apple-system, BlinkMacSystemFont, 'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif)",
    "--sf-font-mono":
      "var(--dsh-font-family-code, 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)",

    "--sf-dur-fast": "110ms",
    "--sf-dur": "185ms",
    "--sf-dur-slow": "280ms",
    "--sf-ease": "cubic-bezier(0.22, 1, 0.36, 1)",
    "--sf-spring": "cubic-bezier(0.34, 1.35, 0.64, 1)",
  } as CSSProperties;
}

export const SCOPED_PANEL_CSS = `
/* ═══ Root Optical Mica Canvas + Interactive Pointer Refraction + Dual-Scale Grid ═══ */
.sf-root {
  box-sizing: border-box;
  height: 100%;
  width: 100%;
  position: relative;
  /* 布局断点必须看「面板自己的宽度」，不能看浏览器视口宽度：
     DSH 的面板比视口窄一个侧栏（约 355px），用 @media 会导致断点永远晚到。
     设成 inline-size 容器后，下面的 @container sfpanel (max-width: …) 才会随面板真实宽度生效。 */
  container-type: inline-size;
  container-name: sfpanel;
  display: flex;
  flex-direction: column;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 16px;
  line-height: 1.45;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  background-color: var(--sf-bg);
  background-image:
    radial-gradient(520px circle at var(--sf-mx, 22%) var(--sf-my, 12%), rgba(var(--sf-zone-rgb), 0.14), transparent 64%),
    radial-gradient(640px 420px at 4% -8%, rgba(var(--sf-zone-rgb), 0.15), transparent 60%),
    radial-gradient(540px 380px at 96% 6%, var(--sf-bg-glow-b), transparent 58%),
    radial-gradient(600px 420px at 56% 108%, var(--sf-bg-glow-c), transparent 60%),
    linear-gradient(var(--sf-grid-line) 1px, transparent 1px),
    linear-gradient(90deg, var(--sf-grid-line) 1px, transparent 1px);
  background-size: 100% 100%, 100% 100%, 100% 100%, 100% 100%, 24px 24px, 24px 24px;
  background-position: 0 0, 0 0, 0 0, 0 0, -1px -1px, -1px -1px;
}
.sf-root *, .sf-root *::before, .sf-root *::after { box-sizing: border-box; }

/* Ambient Code / Electronic Coordinate Backdrop Layer (ultra-delicate, zero visual noise) */
.sf-bg-telemetry {
  position: absolute;
  inset: 0 0 30px 0;
  pointer-events: none;
  z-index: 0;
  overflow: hidden;
}
.sf-bg-crossgrid {
  position: absolute;
  inset: 0;
  background-image:
    radial-gradient(circle at 0 0, var(--sf-grid-cross) 1px, transparent 1.2px);
  background-size: 120px 120px;
  background-position: 23px 23px;
  opacity: 0.9;
}
.sf-bg-code-margin {
  position: absolute;
  font-family: var(--sf-font-mono);
  font-size: 10px;
  line-height: 1.8;
  letter-spacing: 0.08em;
  color: var(--sf-ink-3);
  opacity: 0.16;
  user-select: none;
  white-space: pre;
}

/* 顶栏已退役：主区贴顶，导航只留左缘悬停热区。
   整条 56px Mica 横条连同其品牌块与横向页签一并删除 —— src/** 里已经没有任何地方引用它们，
   它们也是全表中唯一一条落在层级白名单之外的堆叠规则。 */

.sf-main {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  position: relative;
  z-index: 1;
}
.sf-pane-scroll {
  overflow-y: auto;
  min-height: 0;
  scrollbar-width: thin;
  scrollbar-color: var(--sf-border-strong) transparent;
}
.sf-pane-scroll::-webkit-scrollbar { width: 5px; height: 5px; }
.sf-pane-scroll::-webkit-scrollbar-thumb { background: var(--sf-border-strong); border-radius: 2px; }
.sf-pane-scroll::-webkit-scrollbar-track { background: transparent; }

/* ═══ Bottom Electronic Telemetry Status Rail (24px) ═══ */
.sf-statusbar {
  height: 30px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
  position: relative;
  z-index: 15;
  background: linear-gradient(180deg, var(--sf-glass-bottom), var(--sf-glass-top));
  -webkit-backdrop-filter: blur(22px) saturate(180%);
  backdrop-filter: blur(22px) saturate(180%);
  border-top: 1px solid var(--sf-hairline);
  font-family: var(--sf-font-mono);
  font-size: 16px;
  color: var(--sf-ink-3);
  letter-spacing: 0.03em;
}
.sf-statusbar-group {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  white-space: nowrap;
}
.sf-db-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--sf-ink-2);
}

/* ═══ Unified Overlay Host (single mount point for every floating surface) ═══
   .sf-root 的直级子元素（见 components/OverlayHost.tsx 与 App.tsx 接线）。
   position: absolute + inset: 0 ⇒ 它的 rect 恒等于面板 rect，因此宿主内部的浮层
   坐标系统一以「面板左上角」为原点，既不会跑到 DSH 外壳侧边栏，也不会被祖先的
   backdrop-filter / filter / contain:paint 劫持包含块。

   层级白名单（全仓唯一合法取值）：0 / 1 / 2 / 10 / 15 / 40 / 100 / 900
     0    背景网格与虎鲸底图
     1    .sf-main 内容层；host 内部的 .sf-modal-backdrop
     2    host 内部的下拉菜单 / 模态角标（永远压在遮罩之上）
     10   前景虎鲸覆盖层（光学水印，绝不拦截指针）
     15   底部状态栏
     40   左缘导航热区
     100  浮层宿主（压过状态栏，低于导航浮层）
     900  导航浮层（面板内最高层，且不在 host 内部）
   浮动表面的居中 / 底距在 host 坐标系内计算，故不需要更高的跨上下文数字。 */
.sf-overlay-host {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 100;
}
/* 宿主本身透明不可点，只有真正的浮层内容接管指针事件。 */
.sf-overlay-host > * { pointer-events: auto; }

/* ═══ Liquid Glass Acrylic Panes (Crisp 4px micro-radius + Optical Specular Bevel) ═══ */
.sf-glass, .sf-card {
  position: relative;
  background: linear-gradient(155deg, var(--sf-glass-top) 0%, var(--sf-glass-bottom) 100%);
  -webkit-backdrop-filter: blur(24px) saturate(195%);
  backdrop-filter: blur(24px) saturate(195%);
  border: 1px solid var(--sf-glass-rim);
  border-radius: var(--sf-r-panel);
  box-shadow:
    inset 0 1px 0 var(--sf-glass-rim),
    0 0 0 1px var(--sf-glass-outer),
    var(--sf-glass-shadow);
  min-width: 0;
  transition: border-color var(--sf-dur) var(--sf-ease), box-shadow var(--sf-dur) var(--sf-ease);
}
.sf-card { padding: 13px 15px; }
.sf-glass:hover {
  box-shadow:
    inset 0 1px 0 var(--sf-glass-rim),
    0 0 0 1px rgba(var(--sf-zone-rgb), 0.18),
    var(--sf-glass-shadow);
}

/* Optical Precision Stage: 7px razor corner reticles + top specular accent edge */
.sf-optic-stage {
  position: relative;
  overflow: visible;
}
.sf-optic-stage::before {
  content: "";
  position: absolute;
  inset: -1px;
  border-radius: inherit;
  pointer-events: none;
  background:
    linear-gradient(to right, var(--sf-zone-accent), var(--sf-zone-accent)) 0 0 / 8px 1.5px no-repeat,
    linear-gradient(to bottom, var(--sf-zone-accent), var(--sf-zone-accent)) 0 0 / 1.5px 8px no-repeat,
    linear-gradient(to left, var(--sf-zone-accent), var(--sf-zone-accent)) 100% 0 / 8px 1.5px no-repeat,
    linear-gradient(to bottom, var(--sf-zone-accent), var(--sf-zone-accent)) 100% 0 / 1.5px 8px no-repeat,
    linear-gradient(to right, rgba(var(--sf-zone-rgb), 0.45), rgba(var(--sf-zone-rgb), 0.45)) 0 100% / 8px 1.5px no-repeat,
    linear-gradient(to top, rgba(var(--sf-zone-rgb), 0.45), rgba(var(--sf-zone-rgb), 0.45)) 0 100% / 1.5px 8px no-repeat,
    linear-gradient(to left, rgba(var(--sf-zone-rgb), 0.45), rgba(var(--sf-zone-rgb), 0.45)) 100% 100% / 8px 1.5px no-repeat,
    linear-gradient(to top, rgba(var(--sf-zone-rgb), 0.45), rgba(var(--sf-zone-rgb), 0.45)) 100% 100% / 1.5px 8px no-repeat;
}

/* Subtle diagonal industrial-tech micro-hatch for panel headers */
.sf-tech-head {
  padding: 8px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid var(--sf-hairline);
  background-image: repeating-linear-gradient(
    -45deg,
    var(--sf-hatch-line) 0 1px,
    transparent 1px 7px
  );
}
.sf-tech-code {
  font-family: var(--sf-font-mono);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--sf-zone-accent);
  opacity: 0.85;
}

/* Recessed Electronic Telemetry Well & Code Terminal Well */
.sf-well {
  background: var(--sf-surface-well);
  border: 1px solid var(--sf-hairline);
  border-radius: var(--sf-r-ctrl);
  min-width: 0;
}
.sf-code-tree {
  background: var(--sf-code-well);
  border: 1px solid var(--sf-hairline);
  border-left: 2px solid rgba(var(--sf-zone-rgb), 0.55);
  border-radius: var(--sf-r-ctrl);
  padding: 8px 11px;
  font-family: var(--sf-font-mono);
  font-size: 16px;
  line-height: 1.65;
  color: var(--sf-ink-2);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* Sweeping electronic hairline beam */
.sf-signal-beam {
  position: relative;
  height: 2px;
  width: 100%;
  background: var(--sf-hairline);
  overflow: hidden;
  border-radius: 1px;
}
.sf-signal-beam[data-active="true"]::after {
  content: "";
  position: absolute;
  inset: 0;
  width: 34%;
  background: linear-gradient(90deg, transparent, var(--sf-zone-accent), var(--sf-zone-accent-2), transparent);
  animation: sf-beam-sweep 2.8s var(--sf-ease) infinite;
}
@keyframes sf-beam-sweep {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(350%); }
}

/* ═══ Typography & Electronic Coordinates ═══ */
.sf-mono { font-family: var(--sf-font-mono); font-variant-numeric: tabular-nums; }
.sf-num { font-variant-numeric: tabular-nums; }
.sf-coord {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--sf-font-mono);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--sf-ink-2);
  padding: 1px 6px;
  border-radius: var(--sf-r-micro);
  background: var(--sf-surface-well);
  border: 1px solid var(--sf-hairline);
  white-space: nowrap;
}
.sf-coord[data-tone="accent"] {
  color: var(--sf-zone-accent);
  background: var(--sf-zone-soft);
  border-color: rgba(var(--sf-zone-rgb), 0.28);
}

/* ═══ Status Micro-Diodes & Segmented 4-Track Electronic Gauge ═══ */
.sf-led {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 1.5px;
  flex-shrink: 0;
  background: var(--sf-ink-3);
}
.sf-led[data-tone="ok"] { background: var(--sf-ok); box-shadow: 0 0 6px rgba(16, 185, 129, 0.55); }
.sf-led[data-tone="warn"] { background: var(--sf-warn); box-shadow: 0 0 6px rgba(245, 158, 11, 0.55); }
.sf-led[data-tone="danger"] { background: var(--sf-danger); box-shadow: 0 0 6px rgba(225, 29, 72, 0.60); }
.sf-led[data-tone="live"] {
  background: var(--sf-zone-accent);
  box-shadow: 0 0 7px rgba(var(--sf-zone-rgb), 0.80);
  animation: sf-led-pulse 2s ease-in-out infinite;
}
@keyframes sf-led-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.42; } }

.sf-track-4 {
  position: relative;
  display: flex;
  width: 100%;
  height: 7px;
  border-radius: var(--sf-r-micro);
  background: var(--sf-surface-well);
  border: 1px solid var(--sf-hairline);
  overflow: hidden;
  gap: 2px;
  padding: 1px;
}
.sf-track-4::after {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: repeating-linear-gradient(
    90deg,
    transparent 0 calc(20% - 1px),
    rgba(255, 255, 255, 0.28) calc(20% - 1px) 20%
  );
}
.sf-track-seg {
  height: 100%;
  border-radius: 1px;
  min-width: 3px;
  position: relative;
  overflow: hidden;
  transition: flex-grow var(--sf-dur-slow) var(--sf-ease);
}
.sf-track-seg[data-state="done"] { background: linear-gradient(90deg, #10B981, #059669); }
.sf-track-seg[data-state="active"] { background: linear-gradient(90deg, var(--sf-zone-accent), var(--sf-zone-accent-2)); }
.sf-track-seg[data-state="active"]::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.55), transparent);
  animation: sf-seg-scan 2.4s linear infinite;
}
@keyframes sf-seg-scan { 0% { transform: translateX(-120%); } 100% { transform: translateX(220%); } }
.sf-track-seg[data-state="blocked"] { background: linear-gradient(90deg, #F59E0B, #E11D48); }
.sf-track-seg[data-state="pending"] { background: var(--sf-border-strong); opacity: 0.4; }

/* ═══ Buttons (Crisp 3px Micro-Chamfer + Optical Hover Sheen + Mechanical Detent) ═══ */
.sf-btn {
  appearance: none;
  position: relative;
  overflow: hidden;
  border: 1px solid var(--sf-border);
  background: var(--sf-glass-solid);
  color: var(--sf-ink);
  font: inherit;
  font-size: 16px;
  font-weight: 500;
  padding: 7px 13px;
  border-radius: var(--sf-r-ctrl);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  flex-shrink: 0;
  box-shadow: inset 0 1px 0 var(--sf-glass-rim), var(--sf-shadow-sm);
  transition:
    background var(--sf-dur-fast) var(--sf-ease),
    border-color var(--sf-dur-fast) var(--sf-ease),
    box-shadow var(--sf-dur-fast) var(--sf-ease),
    transform var(--sf-dur-fast) var(--sf-spring);
}
.sf-btn:hover:not(:disabled) {
  border-color: rgba(var(--sf-zone-rgb), 0.45);
  background: var(--sf-surface);
  box-shadow: inset 0 1px 0 var(--sf-glass-rim), 0 4px 12px -6px rgba(var(--sf-zone-rgb), 0.45);
}
.sf-btn:active:not(:disabled) { transform: scale(0.975); }
.sf-btn:focus-visible { outline: 2px solid var(--sf-zone-accent); outline-offset: 1px; }
.sf-btn:disabled { opacity: 0.45; cursor: not-allowed; }

/* Clean, crisp single-hue optical primary button — zero muddy multi-stop gradients */
.sf-btn-primary {
  background: var(--sf-zone-accent);
  border-color: var(--sf-zone-accent);
  color: var(--sf-ink-inv);
  font-weight: 600;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.28),
    0 2px 8px -4px rgba(var(--sf-zone-rgb), 0.50);
}
.sf-btn-primary:hover:not(:disabled) {
  background: var(--sf-zone-accent);
  border-color: var(--sf-zone-accent);
  filter: brightness(1.07);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.36),
    0 4px 12px -4px rgba(var(--sf-zone-rgb), 0.58);
}

/* Luminous soft-tinted optical action button — airy, high-legibility secondary emphasis */
.sf-btn-soft {
  background: var(--sf-zone-soft);
  border-color: rgba(var(--sf-zone-rgb), 0.32);
  color: var(--sf-zone-accent);
  font-weight: 600;
  box-shadow: inset 0 1px 0 var(--sf-glass-rim);
}
.sf-btn-soft:hover:not(:disabled) {
  background: rgba(var(--sf-zone-rgb), 0.16);
  border-color: rgba(var(--sf-zone-rgb), 0.52);
  color: var(--sf-zone-accent);
}

/* Monochrome Rhine-Lab high-contrast mechanical commit button */
.sf-btn-ink {
  background: var(--sf-ink);
  border-color: var(--sf-ink);
  color: var(--sf-ink-inv);
  font-weight: 600;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 2px 6px -3px rgba(15, 23, 42, 0.28);
}
.sf-btn-ink:hover:not(:disabled) {
  background: var(--sf-ink);
  border-color: var(--sf-ink);
  opacity: 0.90;
}
.sf-btn-danger {
  background: var(--sf-danger-soft);
  border-color: var(--sf-danger-border);
  color: var(--sf-danger);
  font-weight: 600;
}
.sf-btn-danger:hover:not(:disabled) {
  background: var(--sf-danger);
  border-color: var(--sf-danger);
  color: #FFFFFF;
}
.sf-btn-ghost {
  background: transparent;
  border-color: transparent;
  box-shadow: none;
  color: var(--sf-ink-2);
}
.sf-btn-ghost:hover:not(:disabled) {
  background: var(--sf-surface-hover);
  border-color: transparent;
  box-shadow: none;
  color: var(--sf-ink);
}
.sf-btn-sm { font-size: 16px; padding: 5px 10px; border-radius: var(--sf-r-ctrl); }

/* ═══ Inputs & Liquid Glass Select (Crisp 3px) ═══ */
.sf-input, .sf-textarea {
  font: inherit;
  font-size: 16px;
  min-width: 0;
  color: var(--sf-ink);
  background: var(--sf-glass-solid);
  border: 1px solid var(--sf-border);
  border-radius: var(--sf-r-ctrl);
  padding: 8px 11px;
  outline: none;
  transition: border-color var(--sf-dur-fast) var(--sf-ease), box-shadow var(--sf-dur-fast) var(--sf-ease);
}
.sf-input::placeholder, .sf-textarea::placeholder { color: var(--sf-ink-3); }
.sf-input:focus, .sf-textarea:focus {
  border-color: var(--sf-zone-accent);
  box-shadow: 0 0 0 2px rgba(var(--sf-zone-rgb), 0.16);
}
.sf-textarea {
  width: 100%;
  resize: none;
  line-height: 1.55;
  /* 随内容自动增高，超过上限后内部滚动（min-height 由 autoGrowTextarea 按 rows 补） */
  field-sizing: content;
  max-height: min(42vh, 360px);
  overflow-y: auto;
}

/* 全站 textarea 禁用原生拖拽角：它们多在容器底部对齐，往下拖增加高度时会向上顶，手感反直觉。
   覆盖不带 sf-textarea 类的默认 textarea（默认 resize: both）。 */
.sf-root textarea { resize: none; }

.sf-select-trigger {
  appearance: none;
  font: inherit;
  font-size: 16px;
  font-weight: 500;
  color: var(--sf-ink);
  background: var(--sf-glass-solid);
  border: 1px solid var(--sf-border);
  border-radius: var(--sf-r-ctrl);
  padding: 4px 10px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 34px;
  box-shadow: inset 0 1px 0 var(--sf-glass-rim);
  transition: border-color var(--sf-dur-fast) var(--sf-ease), background var(--sf-dur-fast) var(--sf-ease);
}
.sf-select-trigger:hover:not(:disabled) { border-color: rgba(var(--sf-zone-rgb), 0.42); background: var(--sf-surface); }
.sf-select-trigger:focus-visible, .sf-select-trigger[aria-expanded="true"] {
  outline: none;
  border-color: var(--sf-zone-accent);
  box-shadow: 0 0 0 2px rgba(var(--sf-zone-rgb), 0.16);
}
.sf-select-trigger:disabled { opacity: 0.45; cursor: not-allowed; }
.sf-select-menu {
  max-height: 260px;
  overflow-y: auto;
  /* 宿主内部编号 2：永远压在 .sf-modal-backdrop（宿主内 1，含模态内的下拉）之上。
     定位由组件内联的 position: absolute 决定（坐标相对浮层宿主），CSS 不再写 fixed。 */
  z-index: 2;
  background: var(--sf-glass-solid);
  -webkit-backdrop-filter: blur(28px) saturate(195%);
  backdrop-filter: blur(28px) saturate(195%);
  border: 1px solid var(--sf-border-strong);
  border-radius: var(--sf-r-panel);
  padding: 4px;
  box-shadow: var(--sf-shadow-md);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sf-select-option {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  font-size: 16px;
  padding: 6px 9px;
  border-radius: var(--sf-r-micro);
  cursor: pointer;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  text-align: left;
}
.sf-select-option[data-active="true"], .sf-select-option:hover { background: var(--sf-surface-hover); }
.sf-select-option[data-selected="true"] { background: var(--sf-zone-soft); color: var(--sf-zone-accent); font-weight: 600; }

@container sfpanel (max-width: 720px) {
  .sf-input, .sf-textarea, .sf-select-trigger { font-size: 20px; }
}

/* ═══ Unified Interaction Grammar: InlineEdit, ConfirmAction, Centered Optical Modal ═══ */
.sf-inline-edit-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  padding: 1px 4px;
  margin: -1px -4px;
  border-radius: var(--sf-r-micro);
  text-align: left;
  cursor: text;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px dashed transparent;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-inline-edit-btn:hover:not(:disabled) {
  background: var(--sf-surface-hover);
  border-bottom-color: rgba(var(--sf-zone-rgb), 0.48);
}

.sf-confirm-wrap {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  position: relative;
}
.sf-confirm-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -2px;
  height: 2px;
  background: var(--sf-danger);
  transform-origin: left center;
  animation: sf-confirm-countdown 4s linear forwards;
}
@keyframes sf-confirm-countdown { from { transform: scaleX(1); } to { transform: scaleX(0); } }

/* Centered Optical Liquid Glass Modal (replaces all side-sliding drawers) */
.sf-modal-backdrop {
  /* 渲染在 .sf-overlay-host 内 ⇒ 必须是 absolute：宿主是 .sf-root 的直级子元素，
     inset: 0 因此覆盖整个面板（含底部状态栏），而不是只在 .sf-main 的层叠上下文里。 */
  position: absolute;
  inset: 0;
  z-index: 1;
  background: rgba(6, 11, 22, 0.34);
  -webkit-backdrop-filter: blur(7px);
  backdrop-filter: blur(7px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  animation: sf-fade-in 140ms var(--sf-ease);
}
@keyframes sf-fade-in { from { opacity: 0; } to { opacity: 1; } }

.sf-modal-panel {
  width: min(760px, 94vw);
  max-height: min(82vh, 720px);
  position: relative;
  display: flex;
  flex-direction: column;
  border-radius: var(--sf-r-panel);
  background: linear-gradient(160deg, var(--sf-glass-solid) 0%, var(--sf-glass-bottom) 100%);
  -webkit-backdrop-filter: blur(34px) saturate(210%);
  backdrop-filter: blur(34px) saturate(210%);
  border: 1px solid var(--sf-glass-rim);
  box-shadow:
    inset 0 1px 0 var(--sf-glass-rim),
    0 0 0 1px rgba(var(--sf-zone-rgb), 0.24),
    var(--sf-shadow-md);
  overflow: hidden;
  animation: sf-modal-pop 190ms var(--sf-spring);
}
.sf-modal-panel::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 2;
  background:
    linear-gradient(to right, var(--sf-zone-accent), var(--sf-zone-accent)) 0 0 / 10px 2px no-repeat,
    linear-gradient(to bottom, var(--sf-zone-accent), var(--sf-zone-accent)) 0 0 / 2px 10px no-repeat,
    linear-gradient(to left, var(--sf-zone-accent), var(--sf-zone-accent)) 100% 0 / 10px 2px no-repeat,
    linear-gradient(to bottom, var(--sf-zone-accent), var(--sf-zone-accent)) 100% 0 / 2px 10px no-repeat,
    linear-gradient(to right, var(--sf-zone-accent), var(--sf-zone-accent)) 0 100% / 10px 2px no-repeat,
    linear-gradient(to top, var(--sf-zone-accent), var(--sf-zone-accent)) 0 100% / 2px 10px no-repeat,
    linear-gradient(to left, var(--sf-zone-accent), var(--sf-zone-accent)) 100% 100% / 10px 2px no-repeat,
    linear-gradient(to top, var(--sf-zone-accent), var(--sf-zone-accent)) 100% 100% / 2px 10px no-repeat;
}
@keyframes sf-modal-pop {
  from { opacity: 0; transform: scale(0.96) translateY(8px); }
  to { opacity: 1; transform: scale(1) translateY(0); }
}

.sf-modal-head {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border-bottom: 1px solid var(--sf-hairline);
  background-image: repeating-linear-gradient(-45deg, var(--sf-hatch-line) 0 1px, transparent 1px 7px);
  flex-shrink: 0;
}
.sf-modal-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sf-modal-foot {
  padding: 10px 16px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  flex-shrink: 0;
}

/* ═══ Shared Layout Utilities & Dual-Brain Grid ═══ */
.sf-container {
  max-width: 1320px;
  width: 100%;
  margin: 0 auto;
  padding: 12px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sf-grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.sf-grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 10px; }
.sf-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
.sf-brain-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: stretch; }
@container sfpanel (max-width: 820px) { .sf-brain-grid { grid-template-columns: minmax(0, 1fr); } }
.sf-split { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 12px; align-items: start; }
@container sfpanel (max-width: 860px) { .sf-split { grid-template-columns: minmax(0, 1fr); } }

.sf-tabs, .sf-subtabs {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  max-width: 100%;
  gap: 2px;
  padding: 3px;
  background: var(--sf-surface-well);
  border: 1px solid var(--sf-hairline);
  border-radius: var(--sf-r-ctrl);
}
.sf-tab, .sf-subtab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 16px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--sf-r-micro);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  transition: all var(--sf-dur-fast) var(--sf-ease);
}
.sf-tab:hover, .sf-subtab:hover { color: var(--sf-ink); }
.sf-tab[aria-selected="true"], .sf-subtab[data-active="true"] {
  background: var(--sf-glass-solid);
  color: var(--sf-zone-accent);
  font-weight: 600;
  border-color: rgba(var(--sf-zone-rgb), 0.28);
  box-shadow: var(--sf-shadow-sm);
}

.sf-list-item {
  width: 100%;
  text-align: left;
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  padding: 8px 10px;
  border-radius: var(--sf-r-ctrl);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-list-item:hover { background: var(--sf-surface-hover); }
.sf-list-item[data-active="true"] {
  background: var(--sf-zone-soft);
  border-color: rgba(var(--sf-zone-rgb), 0.28);
}

.sf-pre {
  margin: 0;
  padding: 10px 12px;
  background: var(--sf-code-well);
  border: 1px solid var(--sf-hairline);
  border-radius: var(--sf-r-ctrl);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--sf-font-mono);
  font-size: 16px;
  line-height: 1.65;
  max-height: 360px;
  overflow-y: auto;
}
.sf-diff-line {
  font-family: var(--sf-font-mono);
  font-size: 16px;
  padding: 1px 8px;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ═══ Project Command Deck Layout (Single-Page, Zero Mode Switch, 1040×780 Native) ═══ */
.sf-proj-shell {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 9px 14px 10px;
  overflow: hidden;
}
.sf-proj-hero {
  flex-shrink: 0;
  padding: 10px 14px 9px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.sf-proj-hero-top {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.sf-proj-goal-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 14px;
}
.sf-proj-goal-text {
  font-size: 20px;
  font-weight: 650;
  line-height: 1.42;
  letter-spacing: -0.01em;
  color: var(--sf-ink);
  margin: 0;
  min-width: 0;
}
.sf-proj-telemetry {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  font-family: var(--sf-font-mono);
  font-size: 16px;
  color: var(--sf-ink-3);
}
.sf-proj-telemetry b {
  color: var(--sf-ink);
  font-weight: 700;
  margin-right: 3px;
}

.sf-proj-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1.18fr) minmax(350px, 0.82fr);
  gap: 10px;
}
@container sfpanel (max-width: 840px) {
  .sf-proj-shell { overflow-y: auto; }
  .sf-proj-body { grid-template-columns: minmax(0, 1fr); flex: none; }
  /* 单列堆叠时给右栏一个高度上限：对话消息再多也在窗内滚动，不把整页越撑越长 */
  .sf-proj-right { height: min(66vh, 560px); min-height: 0; }
}

.sf-proj-left {
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding-right: 2px;
}
.sf-proj-left > * {
  flex-shrink: 0;
}
.sf-proj-right {
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* Stream Electronic Lane (Compact, Hover-Reactive, Code-Tree Expandable) */
.sf-lane-row {
  padding: 9px 12px;
  border-top: 1px solid var(--sf-hairline);
  border-left: 2px solid transparent;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-left-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-lane-row:first-child { border-top: 0; }
.sf-lane-row:hover {
  background: var(--sf-surface-hover);
  border-left-color: var(--sf-zone-accent);
}
.sf-lane-row[data-archived="true"] { opacity: 0.52; }

.sf-lane-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.sf-lane-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--sf-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sf-lane-sessions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.sf-session-chip {
  appearance: none;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-well);
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 16px;
  padding: 2px 7px;
  border-radius: var(--sf-r-micro);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: border-color var(--sf-dur-fast) var(--sf-ease), color var(--sf-dur-fast) var(--sf-ease), background var(--sf-dur-fast) var(--sf-ease);
}
.sf-session-chip:hover {
  border-color: rgba(var(--sf-zone-rgb), 0.45);
  color: var(--sf-zone-accent);
  background: var(--sf-zone-soft);
}

/* Alert Strip inside Left Column (Crisp 2px–3px) */
.sf-alert-strip {
  border-left: 2.5px solid var(--sf-zone-accent);
  padding: 6px 10px;
  background: var(--sf-surface-subtle);
  border-radius: 0 var(--sf-r-ctrl) var(--sf-r-ctrl) 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: background var(--sf-dur-fast) var(--sf-ease);
}
.sf-alert-strip[data-tone="danger"] { border-left-color: var(--sf-danger); background: var(--sf-danger-soft); }
.sf-alert-strip[data-tone="warn"] { border-left-color: var(--sf-warn); background: var(--sf-warn-soft); }

/* ═══ Flush Optical Instrument Decks (Zero Box-in-Box, 1040x780 Native Workbenches) ═══ */
.sf-deck-shell {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 14px 10px;
  overflow: hidden;
}
.sf-deck-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
}
.sf-deck-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 310px minmax(0, 1fr);
  overflow: hidden;
}
.sf-deck-grid--narrow {
  grid-template-columns: 248px minmax(0, 1fr);
}
.sf-deck-grid--wide {
  grid-template-columns: 340px minmax(0, 1fr);
}
.sf-deck-grid--equal {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
@container sfpanel (max-width: 820px) {
  .sf-deck-shell { overflow-y: auto; }
  .sf-deck-grid,
  .sf-deck-grid--narrow,
  .sf-deck-grid--wide,
  .sf-deck-grid--equal {
    grid-template-columns: minmax(0, 1fr);
    flex: none;
    overflow: visible;
  }
}
.sf-deck-col {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.sf-deck-col + .sf-deck-col {
  border-left: 1px solid var(--sf-hairline);
}
@container sfpanel (max-width: 820px) {
  .sf-deck-col + .sf-deck-col {
    border-left: 0;
    border-top: 1px solid var(--sf-hairline);
  }
}
.sf-deck-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

/* Flush Hairline-Divided Section & Telemetry Strip */
.sf-section-band {
  padding: 10px 14px;
  border-bottom: 1px solid var(--sf-hairline);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.sf-section-band:last-child { border-bottom: 0; }
.sf-kpi-strip {
  display: flex;
  align-items: stretch;
  border-bottom: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  flex-shrink: 0;
  overflow-x: auto;
}
.sf-kpi-cell {
  flex: 1 0 110px;
  padding: 7px 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  border-right: 1px solid var(--sf-hairline);
}
.sf-kpi-cell:last-child { border-right: 0; }
.sf-kpi-label {
  font-size: 16px;
  color: var(--sf-ink-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.sf-kpi-val {
  font-family: var(--sf-font-mono);
  font-size: 22px;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.02em;
  color: var(--sf-ink);
}

/* Tactical Queue Row (Evolution Triage / Ledger / Audit / Session) */
.sf-queue-row {
  width: 100%;
  text-align: left;
  appearance: none;
  border: 0;
  border-bottom: 1px solid var(--sf-hairline);
  border-left: 2.5px solid transparent;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  padding: 9px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-left-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-queue-row:hover {
  background: var(--sf-surface-hover);
  border-left-color: rgba(var(--sf-zone-rgb), 0.45);
}
.sf-queue-row[data-active="true"] {
  background: var(--sf-zone-soft);
  border-left-color: var(--sf-zone-accent);
}
.sf-queue-row[data-urgent="true"] {
  border-left-color: var(--sf-danger);
}

/* Chip Filter Bar */
.sf-chip-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.sf-chip {
  appearance: none;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-well);
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 16px;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: var(--sf-r-micro);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: all var(--sf-dur-fast) var(--sf-ease);
}
.sf-chip:hover { border-color: rgba(var(--sf-zone-rgb), 0.42); color: var(--sf-ink); }
.sf-chip[data-active="true"] {
  background: var(--sf-zone-soft);
  border-color: rgba(var(--sf-zone-rgb), 0.42);
  color: var(--sf-zone-accent);
  font-weight: 600;
}

/* Living BOT Entity Nameplate & Function Module Loadout Slot */
.sf-entity-row {
  width: 100%;
  text-align: left;
  appearance: none;
  border: 0;
  border-bottom: 1px solid var(--sf-hairline);
  border-left: 2.5px solid transparent;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  padding: 10px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-left-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-entity-row:hover { background: var(--sf-surface-hover); }
.sf-entity-row[data-active="true"] {
  background: var(--sf-zone-soft);
  border-left-color: var(--sf-zone-accent);
}
.sf-rack-slot {
  padding: 9px 11px;
  border: 1px solid var(--sf-hairline);
  border-left: 2.5px solid var(--sf-border-strong);
  border-radius: var(--sf-r-ctrl);
  background: var(--sf-surface-subtle);
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color var(--sf-dur-fast) var(--sf-ease), background var(--sf-dur-fast) var(--sf-ease);
}
.sf-rack-slot:hover {
  border-color: rgba(var(--sf-zone-rgb), 0.42);
  background: var(--sf-glass-solid);
}
.sf-rack-slot[data-equipped="true"] {
  border-left-color: var(--sf-zone-accent);
  background: var(--sf-glass-solid);
}
.sf-verdict-dock {
  flex-shrink: 0;
  padding: 10px 14px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* ═══ Popover Navigation（留在 .sf-root 内，absolute 贴面板左缘；不用 portal）═══
   顶栏已整体退役：左上角只留一个极简浮标，点开后是「主面板 + 工具条」两层浮层。 */
/* 左侧整条边缘都是悬停热区（唯一导航入口，无按钮、无第二入口）；
   浮层本身从左侧中部弹出，热区内的指示条自然居中。 */
.sf-nav-hotzone {
  /* 相对 .sf-root 定位（不再是视口），热区与浮层都留在面板内。 */
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 18px;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  cursor: pointer;
  outline: none;
}
.sf-nav-hotzone:focus-visible .sf-nav-hotzone-mark {
  opacity: 1;
  background: var(--sf-zone-accent);
  box-shadow: 0 0 10px rgba(var(--sf-zone-rgb), 0.75);
}
.sf-nav-hotzone-mark {
  width: 3px;
  height: 56px;
  border-radius: 1.5px;
  /* 静默态也不消失：它是「这里有入口」的唯一视觉锚点。
     状态只靠颜色与长度表达，不走透明度——透明度过渡在浮层合成下不可靠。 */
  background: var(--sf-ink-3);
  transition:
    background 120ms var(--sf-ease),
    height 120ms var(--sf-ease),
    box-shadow 120ms var(--sf-ease);
}
/* 只由 data-open 驱动：短线与面板必须同帧起步，否则会「线先动完、面板再出面」 */
.sf-nav-hotzone[data-open="true"] .sf-nav-hotzone-mark {
  height: 84px;
  background: var(--sf-zone-accent);
  box-shadow: 0 0 10px rgba(var(--sf-zone-rgb), 0.75);
}


.sf-navpop-stack {
  /* 相对 .sf-root 的绝对定位：.sf-root 的 overflow: hidden 天然裁剪，
     浮层永远出不了面板；不再是 fixed，故不会落到 DSH 外壳的最左侧。 */
  position: absolute;
  top: 50%;
  /* 让开 18px 热区：把手必须始终露在面板左侧，不被自己挡住 */
  left: 24px;
  translate: 0 -50%;
  z-index: 900;
  width: 252px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  outline: none;
}

/* 入场交给内容面板：容器只管定位，避免 translate 与 transform 动画互相干扰 */
.sf-navpop,
.sf-navpop-tools {
  animation: sf-navpop-in 150ms cubic-bezier(0.16, 1, 0.3, 1) both;
}
.sf-navpop-tools {
  animation-delay: 26ms;
}
@keyframes sf-navpop-in {
  from { opacity: 0; transform: translate3d(-16px, 0, 0); }
  to { opacity: 1; transform: translate3d(0, 0, 0); }
}

.sf-navpop-stack[data-closing="true"] .sf-navpop,
.sf-navpop-stack[data-closing="true"] .sf-navpop-tools {
  animation: sf-navpop-out 90ms cubic-bezier(0.4, 0, 1, 1) both;
  pointer-events: none;
}
@keyframes sf-navpop-out {
  from { opacity: 1; transform: translate3d(0, 0, 0); }
  to { opacity: 0; transform: translate3d(-12px, 0, 0); }
}

/* 条目极短错峰：三项累计只多 20ms，读起来是「一起出现」而不是「逐个飞入」 */
.sf-navpop-stack .sf-navpop-item,
.sf-navpop-stack .sf-navpop-tool {
  animation: sf-navpop-item-in 130ms cubic-bezier(0.16, 1, 0.3, 1) both;
}
.sf-navpop-stack .sf-navpop-item:nth-child(1) { animation-delay: 6ms; }
.sf-navpop-stack .sf-navpop-item:nth-child(2) { animation-delay: 14ms; }
.sf-navpop-stack .sf-navpop-item:nth-child(3) { animation-delay: 22ms; }
@keyframes sf-navpop-item-in {
  from { opacity: 0; transform: translate3d(-7px, 0, 0); }
  to { opacity: 1; transform: translate3d(0, 0, 0); }
}
.sf-navpop-stack[data-closing="true"] .sf-navpop-item,
.sf-navpop-stack[data-closing="true"] .sf-navpop-tool {
  animation: none;
}

.sf-navpop {
  position: relative;
  width: 100%;
  padding: 5px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  border-radius: var(--sf-r-panel);
  /* 实底打底保证可读，主题色外描边与强投影负责「浮在正文之上」的分离感 */
  background: linear-gradient(160deg, var(--sf-glass-top) 0%, var(--sf-surface-well) 100%);
  -webkit-backdrop-filter: blur(28px) saturate(195%);
  backdrop-filter: blur(28px) saturate(195%);
  background-color: var(--sf-surface);
  border: 1px solid var(--sf-glass-rim);
  box-shadow:
    inset 0 1px 0 var(--sf-glass-rim),
    0 0 0 1px rgba(var(--sf-zone-rgb), 0.16),
    var(--sf-shadow-md);
}
.sf-navpop-item {
  appearance: none;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: var(--sf-r-ctrl);
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  font-size: 16px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition:
    background var(--sf-dur-fast) var(--sf-ease),
    border-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-navpop-item[data-active="true"] {
  background: var(--sf-surface-hover);
}
.sf-navpop-item[data-current="true"] {
  background: var(--sf-zone-soft);
  border-color: rgba(var(--sf-zone-rgb), 0.28);
  color: var(--sf-zone-accent);
  font-weight: 600;
}
.sf-navpop-glyph {
  display: inline-flex;
  flex-shrink: 0;
  opacity: 0.9;
}
.sf-navpop-item[data-current="true"] .sf-navpop-glyph,
.sf-navpop-tool[data-current="true"] .sf-navpop-glyph { opacity: 1; }
.sf-navpop-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sf-navpop-badge {
  flex-shrink: 0;
  min-width: 20px;
  padding: 0 5px;
  border-radius: var(--sf-r-micro);
  background: var(--sf-zone-accent);
  color: var(--sf-ink-inv);
  font-family: var(--sf-font-mono);
  font-size: 16px;
  font-weight: 700;
  line-height: 1.35;
  text-align: center;
}

/* 工具条：主面板下方独立的一条横向胶囊（设置 / 进化） */
.sf-navpop-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: var(--sf-r-panel);
  background: linear-gradient(160deg, var(--sf-glass-top) 0%, var(--sf-surface-well) 100%);
  -webkit-backdrop-filter: blur(28px) saturate(195%);
  backdrop-filter: blur(28px) saturate(195%);
  background-color: var(--sf-surface);
  border: 1px solid var(--sf-glass-rim);
  box-shadow:
    inset 0 1px 0 var(--sf-glass-rim),
    0 0 0 1px rgba(var(--sf-zone-rgb), 0.16),
    var(--sf-shadow-md);
}
.sf-navpop-tool {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 11px;
  border: 1px solid transparent;
  border-radius: var(--sf-r-ctrl);
  background: transparent;
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 16px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background var(--sf-dur-fast) var(--sf-ease),
    border-color var(--sf-dur-fast) var(--sf-ease),
    color var(--sf-dur-fast) var(--sf-ease);
}
.sf-navpop-tool[data-active="true"] {
  background: var(--sf-surface-hover);
  color: var(--sf-ink);
}
.sf-navpop-tool[data-current="true"] {
  background: var(--sf-zone-soft);
  border-color: rgba(var(--sf-zone-rgb), 0.28);
  color: var(--sf-zone-accent);
  font-weight: 600;
}

/* 顶栏与浮标都已退役：主区贴顶，页面自己的内距负责呼吸 */

/* ═══ 双层点阵虎鲸：背景底层 + 近顶前景覆盖层 ═══
   两层共享一份解码后的图集像素与同一条 rAF 时间轴（见 components/whale/renderer.ts）；
   这里只管光学：层级、混合、浓度、穿透。前景层绝不加 backdrop-filter —— 一旦自带滤镜，
   就会把下方内容整体重新采样成一块毛玻璃，把「水印」变成「挡板」。 */
.sf-ambient-foreground {
  position: absolute;
  inset: 0;
  z-index: 10;
  pointer-events: none;
  user-select: none;
  overflow: hidden;
  contain: paint;
}
.sf-whale-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: none;
  filter: grayscale(1);
  font-family: var(--sf-font-mono);
}

/* 背景底层：毛玻璃卡片之后的清晰本体 —— 留白处与玻璃缝隙里看得到完整点阵虎鲸 */
.sf-whale-canvas--bg {
  z-index: 0;
  color: var(--sf-ink-2);
  --sf-whale-code-ink: var(--sf-ink);
  opacity: 0.24;
}
.sf-root[data-theme="dark"] .sf-whale-canvas--bg {
  color: var(--sf-ink-2);
  --sf-whale-code-ink: var(--sf-ink);
  opacity: 0.26;
}

/* 顶层幽灵：与底层像素级完全重合，只负责让轮廓"穿过"卡片表面不断裂，
   所以浓度必须压到"隐约"——亮色正片叠底，深色屏幕混合，都绝不与卡片正文抢注意力 */
.sf-whale-canvas--fg {
  color: var(--sf-ink-2);
  --sf-whale-code-ink: var(--sf-ink);
  opacity: 0.06;
  mix-blend-mode: multiply;
}
.sf-root[data-theme="dark"] .sf-whale-canvas--fg {
  color: #c2d6ff;
  --sf-whale-code-ink: #eef4ff;
  opacity: 0.075;
  mix-blend-mode: screen;
}

/* prefers-reduced-motion: reduce 不隐藏容器，也不动透明度 ——
   renderer 在与其同一份 matchMedia 上静默不播，并监听 change 即时停绘，
   所以这里没有任何 display:none，布局不会在两套规则之间跳动。 */

/* Reduced motion */
@media (prefers-reduced-motion: reduce) {
  .sf-root *, .sf-root *::before, .sf-root *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`;
