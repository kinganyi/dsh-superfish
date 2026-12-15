import { feedback } from "./styles/feedback.ts";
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

  readonly shadowSm: string;
  readonly shadowMd: string;

  readonly zones: Readonly<Record<ZoneId, ZoneAccent>>;
}

export const LIGHT_TOKENS: ThemeTokens = Object.freeze({
  dark: false,
  bg: "#f4f6f7",
  surface: "#ffffff",
  surfaceSubtle: "#f8fafa",
  surfaceHover: "#edf3f4",
  surfaceWell: "#eff3f4",
  codeWell: "#f4f7f8",
  border: "#dce3e6",
  borderStrong: "#c8d2d7",
  hairline: "#e8edef",
  ink: "#16242c",
  ink2: "#40515d",
  ink3: "#60717c",
  inkInv: "#ffffff",
  ok: "#067858",
  okSoft: "#e3f7ef",
  okBorder: "#b2e5d2",
  warn: "#985400",
  warnSoft: "#fff3df",
  warnBorder: "#f9d593",
  danger: "#ba392e",
  dangerSoft: "#fff0ee",
  dangerBorder: "#ffcec8",
  shadowSm: "0 2px 5px rgb(10 32 48 / 3%)",
  shadowMd: "0 16px 56px rgb(5 20 32 / 18%), 0 3px 10px rgb(5 20 32 / 7%)",
  zones: {
    warroom: {
      accent: "rgb(0,116,113)",
      accent2: "#089e98",
      soft: "rgba(0,116,113, .09)",
      line: "rgba(0,116,113,.30)",
      rgb: "0,116,113",
      code: "PROJECTS"
    },
    brain: {
      accent: "rgb(31,99,191)",
      accent2: "#008eaf",
      soft: "rgba(31,99,191, .09)",
      line: "rgba(31,99,191,.30)",
      rgb: "31,99,191",
      code: "MEMORY"
    },
    beings: {
      accent: "rgb(157,83,6)",
      accent2: "#de8f16",
      soft: "rgba(157,83,6, .09)",
      line: "rgba(157,83,6,.30)",
      rgb: "157,83,6",
      code: "ROSTER"
    },
    evolution: {
      accent: "rgb(105,75,179)",
      accent2: "#af5b9f",
      soft: "rgba(105,75,179, .09)",
      line: "rgba(105,75,179,.30)",
      rgb: "105,75,179",
      code: "EVOLUTION"
    },
    system: {
      accent: "rgb(22,99,122)",
      accent2: "#138b83",
      soft: "rgba(22,99,122, .09)",
      line: "rgba(22,99,122,.30)",
      rgb: "22,99,122",
      code: "SYSTEM"
    }
  }
});
export const DARK_TOKENS: ThemeTokens = Object.freeze({
  dark: true,
  bg: "#111519",
  surface: "#1b2127",
  surfaceSubtle: "#1e252d",
  surfaceHover: "#29343b",
  surfaceWell: "#13191e",
  codeWell: "#11171c",
  border: "#333e47",
  borderStrong: "#49565f",
  hairline: "#2c363e",
  ink: "#edf3f5",
  ink2: "#c1cdd3",
  ink3: "#9caeb8",
  inkInv: "#11171b",
  ok: "#62deaf",
  okSoft: "#17382e",
  okBorder: "#26584a",
  warn: "#ffc26f",
  warnSoft: "#412f1d",
  warnBorder: "#6f5032",
  danger: "#ff9391",
  dangerSoft: "#422525",
  dangerBorder: "#734342",
  shadowSm: "0 2px 5px rgb(10 32 48 / 3%)",
  shadowMd: "0 16px 56px rgb(5 20 32 / 45%), 0 3px 10px rgb(5 20 32 / 7%)",
  zones: {
    warroom: {
      accent: "rgb(83,220,206)",
      accent2: "#45a9f3",
      soft: "rgba(83,220,206, .14)",
      line: "rgba(83,220,206,.30)",
      rgb: "83,220,206",
      code: "PROJECTS"
    },
    brain: {
      accent: "rgb(128,192,255)",
      accent2: "#77e6df",
      soft: "rgba(128,192,255, .14)",
      line: "rgba(128,192,255,.30)",
      rgb: "128,192,255",
      code: "MEMORY"
    },
    beings: {
      accent: "rgb(255,194,99)",
      accent2: "#ee9154",
      soft: "rgba(255,194,99, .14)",
      line: "rgba(255,194,99,.30)",
      rgb: "255,194,99",
      code: "ROSTER"
    },
    evolution: {
      accent: "rgb(199,174,255)",
      accent2: "#f292b2",
      soft: "rgba(199,174,255, .14)",
      line: "rgba(199,174,255,.30)",
      rgb: "199,174,255",
      code: "EVOLUTION"
    },
    system: {
      accent: "rgb(122,216,226)",
      accent2: "#5fc4ab",
      soft: "rgba(122,216,226, .14)",
      line: "rgba(122,216,226,.30)",
      rgb: "122,216,226",
      code: "SYSTEM"
    }
  }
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

    /* Control geometry */
    "--sf-r-panel": "10px",
    "--sf-r-ctrl": "6px",
    "--sf-r-micro": "4px",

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

import { controls } from "./styles/controls.ts";
import { frame } from "./styles/frame.ts";
export const SCOPED_PANEL_CSS = [controls, frame, feedback].join("\n");
