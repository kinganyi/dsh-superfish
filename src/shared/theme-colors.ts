/**
 * Unified theme colour model (`src/shared/theme-colors.ts`, R-48 Phase 0).
 *
 * Single source of truth for presets, validation, colour derivation and
 * contrast helpers. Pure data and pure functions only: no DOM, React or Node
 * dependencies, so host routes and client rendering share the same rules.
 *
 * Every blend / translucent colour is precomputed here as `#rrggbb` or
 * `rgba(...)`; CSS `color-mix()` is never emitted.
 */

export type PaletteMode = "light" | "dark";
export type PresetId = "pure" | "warm" | "contrast" | "sea" | "amber";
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
  readonly sidebar: string;
  readonly paperGrain: number;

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

  readonly btnPrimaryBg: string;
  readonly btnPrimaryFg: string;
  readonly btnPrimaryHoverBg: string;

  readonly shadowSm: string;
  readonly shadowMd: string;

  readonly zones: Readonly<Record<ZoneId, ZoneAccent>>;
}

export interface PaletteSlots {
  readonly bg: string;
  readonly surface: string;
  readonly ink: string;
  readonly ink2: string;
  readonly accent: string;
  readonly border: string;
  readonly hairline: string;
  readonly sidebar?: string | null;
}

export interface ThemePalettePref {
  readonly version: 1;
  readonly basePreset: PresetId;
  readonly preset: PresetId | "custom";
  readonly paperGrain: number;
  readonly light: Partial<PaletteSlots>;
  readonly dark: Partial<PaletteSlots>;
}

export interface ContrastCheck {
  readonly id: string;
  readonly label: string;
  readonly ratio: number;
  readonly min: number;
  readonly level: "strong" | "normal" | "decorative";
  readonly status: "pass" | "warn" | "fail";
}

export interface DerivedTheme {
  readonly dark: boolean;
  readonly tokens: ThemeTokens;
  readonly vars: Record<string, string>;
}

export const SLOT_KEYS = [
  "bg",
  "surface",
  "ink",
  "ink2",
  "accent",
  "border",
  "hairline",
  "sidebar",
] as const;
export type SlotKey = (typeof SLOT_KEYS)[number];

export const PRESET_ORDER: readonly PresetId[] = Object.freeze([
  "pure",
  "warm",
  "contrast",
  "sea",
  "amber",
] as const);

export const PRESET_META: Readonly<Record<PresetId, { readonly name: string; readonly tagline: string }>> =
  Object.freeze({
    pure: Object.freeze({ name: "纯净默认", tagline: "干净纯白 · 沉稳深炭" }),
    warm: Object.freeze({ name: "素雅暖纸", tagline: "温润书卷气 · 保留旧版暖纸" }),
    contrast: Object.freeze({ name: "极客高对比", tagline: "极白与纯黑 · 电光蓝或琥珀黄" }),
    sea: Object.freeze({ name: "深海青岚", tagline: "海湾青雾 · 清爽冷调" }),
    amber: Object.freeze({ name: "暮山琥珀", tagline: "暖石底色 · 琥珀强调" }),
  });

export const PRESET_PALETTES: Readonly<
  Record<PresetId, { readonly light: PaletteSlots; readonly dark: PaletteSlots; readonly paperGrain: number }>
> = Object.freeze({
  pure: Object.freeze({
    light: Object.freeze({
      bg: "#FFFFFF",
      surface: "#FFFFFF",
      ink: "#0F1115",
      ink2: "#4B5563",
      accent: "#0B6C74",
      border: "#8A94A0",
      hairline: "#DDE2E7",
    }),
    dark: Object.freeze({
      bg: "#121214",
      surface: "#1A1A1D",
      ink: "#F5F5F6",
      ink2: "#C6C9CE",
      accent: "#4FD1C5",
      border: "#6E7078",
      hairline: "#2C2C31",
    }),
    paperGrain: 0,
  }),
  warm: Object.freeze({
    light: Object.freeze({
      bg: "#F6F2E8",
      surface: "#FFFEFA",
      ink: "#1F2A2E",
      ink2: "#46575A",
      accent: "#075C63",
      border: "#8F8776",
      hairline: "#E6DFCF",
    }),
    dark: Object.freeze({
      bg: "#171513",
      surface: "#211E1A",
      ink: "#F4EDDA",
      ink2: "#C9C2B4",
      accent: "#83E1D1",
      border: "#7A7265",
      hairline: "#39342D",
    }),
    paperGrain: 45,
  }),
  contrast: Object.freeze({
    light: Object.freeze({
      bg: "#FFFFFF",
      surface: "#FFFFFF",
      ink: "#000000",
      ink2: "#2B2B2B",
      accent: "#0B45D6",
      border: "#6B7280",
      hairline: "#C7CCD3",
    }),
    dark: Object.freeze({
      bg: "#000000",
      surface: "#0B0B0D",
      ink: "#FFFFFF",
      ink2: "#E6E8EB",
      accent: "#FFD43B",
      border: "#70747E",
      hairline: "#2A2D34",
    }),
    paperGrain: 0,
  }),
  sea: Object.freeze({
    light: Object.freeze({
      bg: "#EEF5F7",
      surface: "#FFFFFF",
      ink: "#0E2A33",
      ink2: "#3E5C66",
      accent: "#0B6E83",
      border: "#6F8894",
      hairline: "#D7E5EA",
    }),
    dark: Object.freeze({
      bg: "#0A1418",
      surface: "#102028",
      ink: "#EAF4F6",
      ink2: "#B4CBD2",
      accent: "#58D5E0",
      border: "#4F7785",
      hairline: "#1E333C",
    }),
    paperGrain: 0,
  }),
  amber: Object.freeze({
    light: Object.freeze({
      bg: "#F7F5F1",
      surface: "#FFFFFF",
      ink: "#1C1917",
      ink2: "#514C46",
      accent: "#9A3F12",
      border: "#8F877E",
      hairline: "#E7E1DA",
    }),
    dark: Object.freeze({
      bg: "#14110F",
      surface: "#1E1915",
      ink: "#F7F1EA",
      ink2: "#CDBFB2",
      accent: "#FFB25C",
      border: "#7A6B5D",
      hairline: "#352C24",
    }),
    paperGrain: 0,
  }),
});

/**
 * Bright "晴海高饱和" default palette (contract 15 §二). The named presets in
 * PRESET_PALETTES stay untouched for saved settings; the out-of-the-box palette
 * is a custom preference built on the `sea` base with vivid daylight slots.
 *
 * Control-border slots (`border`) are the contract borderStrong values nudged
 * only as far as needed to clear the 3:1 non-text gate against both page bg and
 * surface (light #5f88df: 3.46 / 3.22; dark #4c70b6: 3.31 / 3.79). The derived
 * softer `border` lands on #a7beed (light) / #334c7f (dark), matching the
 * contract's #B7CCF2 / #2D4370 intent while keeping every contrast check green.
 */
const VIVID_LIGHT_SLOTS = Object.freeze({
  bg: "#f3f7ff",
  surface: "#ffffff",
  ink: "#101b33",
  ink2: "#34476b",
  accent: "#0956d6",
  border: "#5f88df",
  hairline: "#dce8fb",
  sidebar: "#eaf1ff",
});
const VIVID_DARK_SLOTS = Object.freeze({
  bg: "#0b1326",
  surface: "#14203b",
  ink: "#f4f8ff",
  ink2: "#c9d8f7",
  accent: "#5ba0ff",
  border: "#4c70b6",
  hairline: "#1e315a",
  sidebar: "#0f1930",
});
/**
 * The vivid derivation keys off the contract's accent pairing, so editing
 * unrelated slots in settings (ink, border...) keeps the bright CTA and
 * semantic set stable while every named preset keeps its generic derivation.
 */
const VIVID_ACCENTS: Readonly<Record<PaletteMode, string>> = Object.freeze({
  light: "#0956d6",
  dark: "#5ba0ff",
});

export const DEFAULT_THEME_PALETTE: ThemePalettePref = Object.freeze({
  version: 1 as const,
  basePreset: "sea" as const,
  preset: "custom" as const,
  paperGrain: 0,
  light: VIVID_LIGHT_SLOTS,
  dark: VIVID_DARK_SLOTS,
});

export const ATELIER_SERIF_FONT = '"Source Han Serif SC","Noto Serif SC","STSong","SimSun",serif';

const ZONE_IDS: readonly ZoneId[] = ["warroom", "brain", "beings", "evolution", "system"];
const ZONE_CODES: Readonly<Record<ZoneId, string>> = Object.freeze({
  warroom: "PROJECTS",
  brain: "MEMORY",
  beings: "ROSTER",
  evolution: "EVOLUTION",
  system: "SYSTEM",
});

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Accept opaque `#rgb` / `#rrggbb` only; returns lowercase `#rrggbb` or null. */
export function normalizeHex(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!HEX_RE.test(text)) return null;
  let body = text.slice(1).toLowerCase();
  if (body.length === 3) {
    body = body
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  return `#${body}`;
}

function rgbOf(hex: string): Rgb {
  const normalized = normalizeHex(hex);
  if (!normalized) throw new Error(`Invalid hex colour: ${String(hex)}`);
  const body = normalized.slice(1);
  return {
    r: Number.parseInt(body.slice(0, 2), 16),
    g: Number.parseInt(body.slice(2, 4), 16),
    b: Number.parseInt(body.slice(4, 6), 16),
  };
}

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) throw new Error(`Invalid colour mix percentage: ${percent}`);
  return Math.min(100, Math.max(0, percent));
}

function formatAlpha(percent: number): string {
  return String(Number((clampPercent(percent) / 100).toFixed(4)));
}

/** Opaque colour at `percent` alpha: `rgba(r, g, b, a)` (replaces CSS color-mix with transparent). */
export function withAlpha(hex: string, percent: number): string {
  const { r, g, b } = rgbOf(hex);
  return `rgba(${r}, ${g}, ${b}, ${formatAlpha(percent)})`;
}

/** sRGB per-channel weighted average: `a` occupies `percentA`%, `b` fills the rest. */
export function mixOpaque(hexA: string, percentA: number, hexB: string): string {
  const a = rgbOf(hexA);
  const b = rgbOf(hexB);
  const weight = clampPercent(percentA) / 100;
  const channel = (from: number, to: number): number => Math.round(from * weight + to * (1 - weight));
  const hex = (value: number): string => value.toString(16).padStart(2, "0");
  return `#${hex(channel(a.r, b.r))}${hex(channel(a.g, b.g))}${hex(channel(a.b, b.b))}`;
}

export function luminance(hex: string): number {
  const { r, g, b } = rgbOf(hex);
  const lin = (value: number): number => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Pick the higher-contrast foreground among pure white and deep ink for `bg`. */
export function bestOn(bg: string): string {
  return contrastRatio("#FFFFFF", bg) >= contrastRatio("#0F1115", bg) ? "#FFFFFF" : "#0F1115";
}

/**
 * Mix `fg` toward the mode extreme by the minimal percentage so that it reaches
 * `min` against every background. Deterministic binary search, 0–100%.
 */
export function ensureContrastPair(
  fg: string,
  bgs: readonly string[],
  mode: PaletteMode,
  min = 4.5,
): string {
  if (bgs.every((bg) => contrastRatio(fg, bg) >= min)) return normalizeHex(fg) ?? fg;
  const target = mode === "light" ? "#000000" : "#FFFFFF";
  const ok = (k: number): boolean => {
    const candidate = mixOpaque(fg, 100 - k, target);
    return bgs.every((bg) => contrastRatio(candidate, bg) >= min);
  };
  if (!ok(100)) return target;
  let lo = 0;
  let hi = 100;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) hi = mid;
    else lo = mid + 1;
  }
  return mixOpaque(fg, 100 - lo, target);
}

/**
 * Keep the accent usable as a primary-button fill: if `bestOn(accent)` is below
 * `min`, nudge the accent toward the better extreme by the smallest step.
 */
export function ensureButtonAccent(
  accent: string,
  min = 4.5,
): { accent: string; fg: string; k: number } {
  const normalized = normalizeHex(accent) ?? accent;
  const fg = bestOn(normalized);
  if (contrastRatio(fg, normalized) >= min) return { accent: normalized, fg, k: 0 };
  const useWhite = contrastRatio("#FFFFFF", normalized) >= contrastRatio("#0F1115", normalized);
  const target = useWhite ? "#000000" : "#FFFFFF";
  const ok = (k: number): boolean => {
    const candidate = mixOpaque(normalized, 100 - k, target);
    return contrastRatio(useWhite ? "#FFFFFF" : "#0F1115", candidate) >= min;
  };
  let lo = 0;
  let hi = 100;
  if (!ok(100)) {
    const fallback = target;
    return { accent: fallback, fg: bestOn(fallback), k: 100 };
  }
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) hi = mid;
    else lo = mid + 1;
  }
  const next = mixOpaque(normalized, 100 - lo, target);
  return { accent: next, fg: bestOn(next), k: lo };
}

const SEMANTIC = Object.freeze({
  light: Object.freeze({ ok: "#067858", warn: "#985400", danger: "#BA392E" }),
  dark: Object.freeze({ ok: "#62DEAF", warn: "#FFC26F", danger: "#FF9391" }),
});

/**
 * Vivid primary-button fills for the 晴海高饱和 default palette. `accent` stays
 * the readable text/icon accent (#0956d6 light / #5ba0ff dark); the solid CTA
 * uses the contract's brighter fill with white text. Dark hover is kept at
 * #1a5ce0 instead of the contract's #3380ff because white on #3380ff measures
 * 3.70:1; #1a5ce0 measures 5.75:1 and stays on the same bright-blue ramp.
 */
const VIVID_BUTTON = Object.freeze({
  light: Object.freeze({ bg: "#0b63f6", fg: "#ffffff", hoverBg: "#004fdb" }),
  dark: Object.freeze({ bg: "#1e6bff", fg: "#ffffff", hoverBg: "#1a5ce0" }),
});

/**
 * Vivid semantic tokens (light) from contract 15 §二.1. `danger` is nudged from
 * #d92d20 by the minimal amount that clears 4.5:1 on dangerSoft #feeceb
 * (4.24 → ≥4.5) while staying above 5:1 on white.
 */
const VIVID_SEMANTIC_LIGHT = Object.freeze({
  ok: "#067a4f",
  okSoft: "#e4fbf1",
  okBorder: "#7ce3b8",
  warn: "#9a5b00",
  warnSoft: "#fff6dc",
  warnBorder: "#fcd77f",
  danger: ensureContrastPair("#d92d20", ["#ffffff", "#feeceb"], "light", 4.5),
  dangerSoft: "#feeceb",
  dangerBorder: "#fda29b",
});

/** Vivid semantic foregrounds (dark): contract 15 §二.2 danger on deep indigo. */
const VIVID_SEMANTIC_DARK = Object.freeze({ ok: "#62DEAF", warn: "#FFC26F", danger: "#FF7A6B" });

const SHADOW = Object.freeze({
  light: Object.freeze({
    sm: "0 2px 5px rgb(10 32 48 / 3%)",
    md: "0 16px 56px rgb(5 20 32 / 18%), 0 3px 10px rgb(5 20 32 / 7%)",
  }),
  dark: Object.freeze({
    sm: "0 2px 5px rgb(10 32 48 / 3%)",
    md: "0 16px 56px rgb(5 20 32 / 45%), 0 3px 10px rgb(5 20 32 / 7%)",
  }),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresetId(value: unknown): value is PresetId {
  return typeof value === "string" && (PRESET_ORDER as readonly string[]).includes(value);
}

function clampGrain(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(60, Math.max(0, Math.round(value)));
}

function normalizeSlots(slots: PaletteSlots, mode: PaletteMode): Required<Omit<PaletteSlots, "sidebar">> & {
  sidebar?: string;
} {
  const fallback = mode === "light" ? VIVID_LIGHT_SLOTS : VIVID_DARK_SLOTS;
  const pick = (value: unknown, base: string): string => normalizeHex(value) ?? normalizeHex(base)!;
  const out: Required<Omit<PaletteSlots, "sidebar">> & { sidebar?: string } = {
    bg: pick(slots.bg, fallback.bg),
    surface: pick(slots.surface, fallback.surface),
    ink: pick(slots.ink, fallback.ink),
    ink2: pick(slots.ink2, fallback.ink2),
    accent: pick(slots.accent, fallback.accent),
    border: pick(slots.border, fallback.border),
    hairline: pick(slots.hairline, fallback.hairline),
  };
  const sidebar = normalizeHex(slots.sidebar ?? null);
  if (sidebar) (out as { sidebar?: string }).sidebar = sidebar;
  return out;
}

/** Raw sparse overrides relative to the current brand base (vivid default slots). */
function brandOverrides(raw: unknown, mode: PaletteMode): Partial<PaletteSlots> {
  if (!isPlainObject(raw)) return {};
  const base = mode === "light" ? VIVID_LIGHT_SLOTS : VIVID_DARK_SLOTS;
  const out: Partial<PaletteSlots> = {};
  for (const key of SLOT_KEYS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    const hex = normalizeHex(value);
    if (!hex) continue;
    if (key === "sidebar") {
      if (hex !== normalizeHex(base.sidebar)) (out as { sidebar?: string }).sidebar = hex;
      continue;
    }
    if (hex !== normalizeHex(base[key])) (out as Record<string, string>)[key] = hex;
  }
  return out;
}

function rawHasSlotKeys(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return SLOT_KEYS.some((key) => raw[key] !== undefined && raw[key] !== null);
}

/**
 * A stored legacy named preset (pure/warm/contrast/sea/amber) is not marked
 * `preset: "custom"` and has no explicit slot overrides. Those presets are
 * retired at render time: legacy KV stays on disk untouched, but resolves to
 * the current brand default instead of teal/paper. Explicit custom palettes —
 * including paperGrain-only adjustments with no slot overrides — never count
 * as legacy named presets.
 */
export function isLegacyNamedPalette(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (!PREF_KEYS.some((key) => key in raw)) return false;
  if (raw.preset === "custom") return false;
  return !rawHasSlotKeys(raw.light) && !rawHasSlotKeys(raw.dark);
}

const PREF_KEYS = ["version", "basePreset", "preset", "paperGrain", "light", "dark"] as const;

/**
 * Lenient normalization for stored settings: illegal keys are dropped, bad values fall back.
 * Legacy named presets (pure/warm/contrast/sea/amber) are retired at render time and resolve
 * to the current brand default; explicit custom palettes are rebased onto the current brand
 * slots so their explicit overrides survive without leaking old preset colours. A custom
 * palette whose only difference is `paperGrain` keeps that grain instead of falling back.
 */
export function resolveThemePalette(raw: unknown): ThemePalettePref {
  if (!isPlainObject(raw)) return DEFAULT_THEME_PALETTE;
  if (!PREF_KEYS.some((key) => key in raw)) return DEFAULT_THEME_PALETTE;
  const light = brandOverrides(raw.light, "light");
  const dark = brandOverrides(raw.dark, "dark");
  const paperGrain =
    raw.basePreset === "sea" && typeof raw.paperGrain === "number" && Number.isFinite(raw.paperGrain)
      ? clampGrain(raw.paperGrain)
      : 0;
  if (Object.keys(light).length === 0 && Object.keys(dark).length === 0) {
    if (raw.preset === "custom" && paperGrain !== DEFAULT_THEME_PALETTE.paperGrain) {
      return { version: 1, basePreset: "sea", preset: "custom", paperGrain, light, dark };
    }
    return DEFAULT_THEME_PALETTE;
  }
  return {
    version: 1,
    basePreset: "sea",
    preset: "custom",
    paperGrain,
    light,
    dark,
  };
}

/**
 * Effective slots for one mode: current brand default (vivid) merged with the
 * palette's explicit overrides. Old named presets therefore never render; an
 * explicit custom palette keeps its chosen values on top of the brand base.
 */
export function effectiveSlots(pref: ThemePalettePref, mode: PaletteMode): PaletteSlots {
  const base = mode === "light" ? VIVID_LIGHT_SLOTS : VIVID_DARK_SLOTS;
  const raw = isPlainObject(pref?.[mode]) ? pref[mode] : {};
  const override = brandOverrides(raw, mode);
  const out: {
    bg: string;
    surface: string;
    ink: string;
    ink2: string;
    accent: string;
    border: string;
    hairline: string;
    sidebar?: string;
  } = {
    bg: override.bg ?? base.bg,
    surface: override.surface ?? base.surface,
    ink: override.ink ?? base.ink,
    ink2: override.ink2 ?? base.ink2,
    accent: override.accent ?? base.accent,
    border: override.border ?? base.border,
    hairline: override.hairline ?? base.hairline,
  };
  const sidebar = override.sidebar ?? base.sidebar;
  if (sidebar) out.sidebar = sidebar;
  return out;
}

function slotsEqual(a: PaletteSlots, b: PaletteSlots): boolean {
  for (const key of SLOT_KEYS) {
    const left = normalizeHex(a[key] ?? null);
    const right = normalizeHex(b[key] ?? null);
    if (left !== right) return false;
  }
  return true;
}

/** Legacy dictionary merge kept only for content-derived preset naming / input validation. */
function legacyMergedSlots(pref: ThemePalettePref, mode: PaletteMode): PaletteSlots {
  const basePreset: PresetId = isPresetId(pref.basePreset) ? pref.basePreset : "pure";
  const base = PRESET_PALETTES[basePreset][mode];
  const override = pref[mode] ?? {};
  const out: {
    bg: string;
    surface: string;
    ink: string;
    ink2: string;
    accent: string;
    border: string;
    hairline: string;
    sidebar?: string;
  } = {
    bg: normalizeHex(override.bg) ?? normalizeHex(base.bg)!,
    surface: normalizeHex(override.surface) ?? normalizeHex(base.surface)!,
    ink: normalizeHex(override.ink) ?? normalizeHex(base.ink)!,
    ink2: normalizeHex(override.ink2) ?? normalizeHex(base.ink2)!,
    accent: normalizeHex(override.accent) ?? normalizeHex(base.accent)!,
    border: normalizeHex(override.border) ?? normalizeHex(base.border)!,
    hairline: normalizeHex(override.hairline) ?? normalizeHex(base.hairline)!,
  };
  const sidebar = normalizeHex(override.sidebar ?? null) ?? normalizeHex(base.sidebar ?? null);
  if (sidebar) out.sidebar = sidebar;
  return out;
}

/**
 * Content-derived preset id for legacy named descriptors; `"custom"` whenever
 * `pref.preset` is already `"custom"`. Custom sparse overrides diff against the
 * vivid brand base (same as `effectiveSlots`), so merging them onto a legacy
 * preset dictionary here would misclassify custom palettes as named presets.
 */
export function matchPreset(pref: ThemePalettePref): PresetId | "custom" {
  if (pref?.preset === "custom") return "custom";
  const paperGrain = clampGrain(pref.paperGrain);
  for (const preset of PRESET_ORDER) {
    const palette = PRESET_PALETTES[preset];
    if (paperGrain !== palette.paperGrain) continue;
    const light = legacyMergedSlots(pref, "light");
    const dark = legacyMergedSlots(pref, "dark");
    if (slotsEqual(light, palette.light) && slotsEqual(dark, palette.dark)) return preset;
  }
  return "custom";
}

export function applyPreset(preset: PresetId): ThemePalettePref {
  return {
    version: 1,
    basePreset: preset,
    preset,
    paperGrain: PRESET_PALETTES[preset].paperGrain,
    light: {},
    dark: {},
  };
}

/** Full slots -> sparse overrides relative to the current brand base. */
function sparseOverrides(slots: PaletteSlots, mode: PaletteMode): Partial<PaletteSlots> {
  const base = mode === "light" ? VIVID_LIGHT_SLOTS : VIVID_DARK_SLOTS;
  const out: Partial<PaletteSlots> = {};
  for (const key of SLOT_KEYS) {
    const value = normalizeHex(slots[key] ?? null);
    if (!value) continue;
    if (key === "sidebar") {
      if (value !== normalizeHex(base.sidebar)) (out as { sidebar?: string }).sidebar = value;
    } else if (value !== normalizeHex(base[key])) {
      (out as Record<string, string>)[key] = value;
    }
  }
  return out;
}

/**
 * Set or clear one explicit slot override on top of the current brand base.
 * Legacy named presets are retired, so the edited result is always an explicit
 * custom palette rebased on the vivid brand slots.
 */
export function setSlotOverride(
  pref: ThemePalettePref,
  mode: PaletteMode,
  key: SlotKey,
  value: string | null,
): ThemePalettePref {
  const base = mode === "light" ? VIVID_LIGHT_SLOTS : VIVID_DARK_SLOTS;
  const current = effectiveSlots(pref, mode);
  let nextValue: string;
  if (value === null) {
    nextValue = normalizeHex(base[key])!;
  } else {
    const hex = normalizeHex(value);
    if (!hex) return pref;
    nextValue = hex;
  }
  const nextMode = { ...(current as unknown as Record<string, string>), [key]: nextValue } as unknown as PaletteSlots;
  if (key === "sidebar") (nextMode as { sidebar?: string }).sidebar = nextValue;
  const light = mode === "light" ? sparseOverrides(nextMode, "light") : sparseOverrides(effectiveSlots(pref, "light"), "light");
  const dark = mode === "dark" ? sparseOverrides(nextMode, "dark") : sparseOverrides(effectiveSlots(pref, "dark"), "dark");
  const resolved = resolveThemePalette(pref);
  if (
    Object.keys(light).length === 0 &&
    Object.keys(dark).length === 0 &&
    resolved.paperGrain === DEFAULT_THEME_PALETTE.paperGrain
  ) {
    return DEFAULT_THEME_PALETTE;
  }
  const draft: ThemePalettePref = {
    version: 1,
    basePreset: "sea",
    preset: "custom",
    paperGrain: resolved.paperGrain,
    light,
    dark,
  };
  return { ...draft, preset: matchPreset(draft) };
}

/**
 * Reset one mode to the current brand default (or both modes with "all"),
 * preserving explicit overrides in the other mode. Old named presets reset to
 * the vivid brand default instead of reviving pure/warm/...
 */
export function resetMode(pref: ThemePalettePref, mode: PaletteMode | "all"): ThemePalettePref {
  if (mode === "all") return DEFAULT_THEME_PALETTE;
  const resolved = resolveThemePalette(pref);
  const light = mode === "light" ? {} : brandOverrides(resolved.light, "light");
  const dark = mode === "dark" ? {} : brandOverrides(resolved.dark, "dark");
  if (
    Object.keys(light).length === 0 &&
    Object.keys(dark).length === 0 &&
    resolved.paperGrain === DEFAULT_THEME_PALETTE.paperGrain
  ) {
    return DEFAULT_THEME_PALETTE;
  }
  const draft: ThemePalettePref = {
    version: 1,
    basePreset: "sea",
    preset: "custom",
    paperGrain: resolved.paperGrain,
    light,
    dark,
  };
  return { ...draft, preset: matchPreset(draft) };
}

/** Paper-fibre background image: transparent when off, scaled SVG noise otherwise. */
export function paperFibreCss(grain: number): string {
  const g = clampGrain(grain);
  if (g <= 0) return "linear-gradient(0deg, transparent, transparent)";
  const alpha = Number(((0.25 * g) / 100).toFixed(6));
  const negative = Number(((-0.1 * g) / 100).toFixed(6));
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="168"><filter id="f">` +
    `<feTurbulence type="fractalNoise" baseFrequency=".62" numOctaves="3" stitchTiles="stitch"/>` +
    `<feColorMatrix values="0 0 0 0 .36 0 0 0 0 .24 0 0 0 0 .1 0 ${alpha} 0 0 ${negative}"/>` +
    `</filter><path fill="none" filter="url(#f)" d="M0 0h168v168H0Z"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const FONT_SANS =
  "var(--dsw-font-family, var(--dsh-font-family-text, -apple-system, BlinkMacSystemFont, 'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif))";
const FONT_MONO =
  "var(--dsh-font-family-code, 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)";

/**
 * All CSS custom properties for one concrete token set and zone.
 * Geometry / font / duration keys keep their historical names and values.
 */
export function themeVarsFromTokens(tokens: ThemeTokens, zone: ZoneId): Record<string, string> {
  const active = tokens.zones[zone] ?? tokens.zones.warroom;
  const dark = tokens.dark;
  const mode: PaletteMode = dark ? "dark" : "light";
  const accent = active.accent;
  const accent2 = active.accent2;
  const gold = ensureContrastPair(accent2, [tokens.surface], mode, 4.5);
  const brass = ensureContrastPair(accent2, [tokens.surface], mode, 3.0);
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
    "--sf-sidebar": tokens.sidebar,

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
    "--sf-accent-soft": withAlpha(accent, dark ? 16 : 10),
    "--sf-accent-border": active.line,
    "--sf-zone-accent": active.accent,
    "--sf-zone-accent-2": active.accent2,
    "--sf-zone-soft": active.soft,
    "--sf-zone-line": active.line,
    "--sf-zone-rgb": active.rgb,
    "--sf-focus-halo": withAlpha(accent, dark ? 45 : 30),
    "--sf-focus-ring": accent,
    "--sf-btn-primary-bg": tokens.btnPrimaryBg,
    "--sf-btn-primary-fg": tokens.btnPrimaryFg,
    "--sf-btn-primary-hover-bg": tokens.btnPrimaryHoverBg,

    "--sf-shadow-sm": tokens.shadowSm,
    "--sf-shadow-md": tokens.shadowMd,

    "--atelier-base": tokens.bg,
    "--atelier-paper": tokens.surface,
    "--atelier-ink": tokens.ink,
    "--atelier-muted": tokens.ink2,
    "--atelier-accent": accent,
    "--atelier-line": tokens.border,
    "--atelier-gold": gold,
    "--brass": brass,
    "--atelier-brass-11": withAlpha(brass, 11),
    "--atelier-brass-12": withAlpha(brass, 12),
    "--atelier-brass-14": withAlpha(brass, 14),
    "--atelier-brass-18": withAlpha(brass, 18),
    "--atelier-brass-45": withAlpha(brass, 45),
    "--atelier-brass-60": withAlpha(brass, 60),
    "--atelier-accent-8": withAlpha(accent, 8),
    "--atelier-accent-10": withAlpha(accent, 10),
    "--atelier-accent-24": withAlpha(accent, 24),
    "--atelier-accent-25": withAlpha(accent, 25),
    "--atelier-accent-8-paper": mixOpaque(accent, 8, tokens.surface),
    "--atelier-option-mix": mixOpaque(accent, 11, tokens.surface),
    "--atelier-danger": dark ? "#ffad9d" : "#a32d24",
    "--atelier-warning": dark ? "#ffd197" : "#864218",
    "--atelier-caution": dark ? "#413229" : "#fff4df",
    "--folio-fibre": paperFibreCss(tokens.paperGrain),
    "--atelier-serif": ATELIER_SERIF_FONT,

    "--sfr-bg": tokens.bg,
    "--sfr-layer": tokens.surface,
    "--sfr-sidebar": tokens.sidebar,
    "--sfr-soft": mixOpaque(accent, 9, tokens.surface),
    "--sfr-overlay": tokens.surface,
    "--sfr-line": tokens.border,
    "--sfr-field": tokens.borderStrong,
    "--sfr-ink": tokens.ink,
    "--sfr-muted": tokens.ink2,
    "--sfr-brand": accent,
    "--sfr-error": tokens.danger,
    "--sfr-warn": tokens.warn,
    "--sfr-success": tokens.ok,

    /* Control geometry (面板 12px / 控件 8px / 微圆角 4px). */
    "--sf-r-panel": "12px",
    "--sf-r-ctrl": "8px",
    "--sf-r-micro": "4px",
    "--sf-font-sans": FONT_SANS,
    "--sf-font-mono": FONT_MONO,
    "--sf-dur-fast": "110ms",
    "--sf-dur": "185ms",
    "--sf-dur-slow": "280ms",
    "--sf-ease": "cubic-bezier(0.22, 1, 0.36, 1)",
    "--sf-spring": "cubic-bezier(0.34, 1.35, 0.64, 1)",
  };
}

/** Derive all render tokens for one mode from the eight user-facing slots. */
export function deriveTheme(slots: PaletteSlots, mode: PaletteMode, grain = 0): DerivedTheme {
  const dark = mode === "dark";
  const s = normalizeSlots(slots, mode);
  const paperGrain = clampGrain(grain);
  const vivid = normalizeHex(s.accent) === normalizeHex(VIVID_ACCENTS[mode]);

  const bg = s.bg;
  const surface = s.surface;
  const ink = s.ink;
  const ink2 = s.ink2;
  const hairline = s.hairline;
  const borderStrong = s.border;

  const sidebar = s.sidebar ?? (dark ? mixOpaque(surface, 55, bg) : mixOpaque(surface, 97, ink));
  const surfaceSubtle = mixOpaque(surface, 97, ink);
  const surfaceWell = mixOpaque(surface, 95, ink);
  const surfaceHover = mixOpaque(surface, 92, ink);
  const codeWell = mixOpaque(surface, 94, ink);
  const border = mixOpaque(borderStrong, 55, surface);
  // Slot fidelity (owner IN-2026-12-31-026): bg, surface, ink, ink2, accent,
  // hairline and non-empty sidebar are used verbatim; the user `border` slot is
  // the control-border colour `borderStrong` (`checkContrast` 控件边框 and the
  // settings input preview both read borderStrong), while `tokens.border` stays
  // the derived 55% soft panel border. `ink3` is a derived third-level text colour
  // (not a user-facing slot) and keeps its contrast-guarded derivation.
  const ink3 = ensureContrastPair(mixOpaque(ink2, 86, surface), [surface, surfaceSubtle], mode, 4.5);
  const inkInv = bestOn(ink);

  // Never run ensureButtonAccent on the user's accent: the chosen hex itself
  // drives accent tokens and (for non-vivid accents) the primary button fill.
  // Only the button foreground adapts to white / deep ink via bestOn; the vivid
  // brand default keeps its contract VIVID_BUTTON ramp.
  const accent = s.accent;
  const vividButton = vivid ? VIVID_BUTTON[mode] : null;
  const btnPrimaryBg = vividButton ? vividButton.bg : accent;
  const btnPrimaryFg = vividButton ? vividButton.fg : bestOn(accent);
  const btnPrimaryHoverBg = vividButton
    ? vividButton.hoverBg
    : dark
      ? mixOpaque(accent, 88, "#FFFFFF")
      : mixOpaque(accent, 86, "#000000");
  const { r, g, b } = rgbOf(accent);
  const rgb = `${r}, ${g}, ${b}`;
  const accentSoft = withAlpha(accent, dark ? 16 : 10);
  const zoneSoft = withAlpha(accent, dark ? 14 : 9);
  const accentLine = withAlpha(accent, 30);
  const accent2 = dark ? mixOpaque(accent, 75, "#FFFFFF") : mixOpaque(accent, 75, ink);

  let ok: string;
  let okSoft: string;
  let okBorder: string;
  let warn: string;
  let warnSoft: string;
  let warnBorder: string;
  let danger: string;
  let dangerSoft: string;
  let dangerBorder: string;
  if (vivid && !dark) {
    ok = VIVID_SEMANTIC_LIGHT.ok;
    okSoft = VIVID_SEMANTIC_LIGHT.okSoft;
    okBorder = VIVID_SEMANTIC_LIGHT.okBorder;
    warn = VIVID_SEMANTIC_LIGHT.warn;
    warnSoft = VIVID_SEMANTIC_LIGHT.warnSoft;
    warnBorder = VIVID_SEMANTIC_LIGHT.warnBorder;
    danger = VIVID_SEMANTIC_LIGHT.danger;
    dangerSoft = VIVID_SEMANTIC_LIGHT.dangerSoft;
    dangerBorder = VIVID_SEMANTIC_LIGHT.dangerBorder;
  } else {
    const semantic = vivid ? VIVID_SEMANTIC_DARK : SEMANTIC[mode];
    ok = ensureContrastPair(semantic.ok, [surface], mode, 4.5);
    warn = ensureContrastPair(semantic.warn, [surface], mode, 4.5);
    danger = ensureContrastPair(semantic.danger, [surface], mode, 4.5);
    okSoft = mixOpaque(ok, 12, surface);
    okBorder = mixOpaque(ok, 30, surface);
    warnSoft = mixOpaque(warn, 12, surface);
    warnBorder = mixOpaque(warn, 30, surface);
    dangerSoft = mixOpaque(danger, 12, surface);
    dangerBorder = mixOpaque(danger, 30, surface);
  }

  const zones = {} as Record<ZoneId, ZoneAccent>;
  for (const zoneId of ZONE_IDS) {
    zones[zoneId] = Object.freeze({
      accent,
      accent2,
      soft: zoneSoft,
      line: accentLine,
      rgb,
      code: ZONE_CODES[zoneId],
    });
  }

  const tokens: ThemeTokens = Object.freeze({
    dark,
    bg,
    sidebar,
    paperGrain,
    surface,
    surfaceSubtle,
    surfaceHover,
    surfaceWell,
    codeWell,
    border,
    borderStrong,
    hairline,
    ink,
    ink2,
    ink3,
    inkInv,
    ok,
    okSoft,
    okBorder,
    warn,
    warnSoft,
    warnBorder,
    danger,
    dangerSoft,
    dangerBorder,
    btnPrimaryBg,
    btnPrimaryFg,
    btnPrimaryHoverBg,
    shadowSm: SHADOW[mode].sm,
    shadowMd: SHADOW[mode].md,
    zones: Object.freeze(zones),
  });

  return {
    dark,
    tokens,
    vars: themeVarsFromTokens(tokens, "warroom"),
  };
}

export function effectiveTheme(pref: ThemePalettePref, mode: PaletteMode): DerivedTheme {
  const resolved = resolveThemePalette(pref);
  return deriveTheme(effectiveSlots(resolved, mode), mode, resolved.paperGrain);
}

function statusFor(ratio: number, min: number, level: ContrastCheck["level"]): ContrastCheck["status"] {
  if (level === "decorative") return ratio >= min ? "pass" : "warn";
  if (ratio < 2.0) return "fail";
  if (ratio < min) return "warn";
  if (level === "strong" && ratio < 7) return "warn";
  return "pass";
}

/** Twelve contrast checks for one mode, in the fixed order used by the settings UI. */
export function checkContrast(slots: PaletteSlots, mode: PaletteMode): readonly ContrastCheck[] {
  const { tokens } = deriveTheme(slots, mode, 0);
  const accent = tokens.zones.warroom.accent;
  const hover = tokens.btnPrimaryHoverBg;
  const semanticRatio = Math.min(
    contrastRatio(tokens.ok, tokens.surface),
    contrastRatio(tokens.warn, tokens.surface),
    contrastRatio(tokens.danger, tokens.surface),
  );
  const rows: Array<{
    id: string;
    label: string;
    ratio: number;
    min: number;
    level: ContrastCheck["level"];
  }> = [
    { id: "ink-surface", label: "正文文字 / 卡片底", ratio: contrastRatio(tokens.ink, tokens.surface), min: 7, level: "strong" },
    { id: "ink-bg", label: "正文文字 / 页面背景", ratio: contrastRatio(tokens.ink, tokens.bg), min: 7, level: "strong" },
    { id: "ink2-surface", label: "次要说明文字 / 卡片底", ratio: contrastRatio(tokens.ink2, tokens.surface), min: 4.5, level: "normal" },
    { id: "btnfg-accent", label: "主按钮文字 / 主按钮底色", ratio: contrastRatio(tokens.btnPrimaryFg, tokens.btnPrimaryBg), min: 4.5, level: "normal" },
    { id: "ink2-bg", label: "次要说明文字 / 页面背景", ratio: contrastRatio(tokens.ink2, tokens.bg), min: 4.5, level: "normal" },
    { id: "ink3-surface", label: "辅助文字 / 卡片底", ratio: contrastRatio(tokens.ink3, tokens.surface), min: 4.5, level: "normal" },
    { id: "accent-surface", label: "强调色文字 / 卡片底", ratio: contrastRatio(accent, tokens.surface), min: 4.5, level: "normal" },
    { id: "btnfg-accentHover", label: "主按钮文字 / 悬停底色", ratio: contrastRatio(tokens.btnPrimaryFg, hover), min: 4.5, level: "normal" },
    { id: "borderStrong-surface", label: "控件边框 / 卡片底", ratio: contrastRatio(tokens.borderStrong, tokens.surface), min: 3, level: "normal" },
    { id: "borderStrong-bg", label: "控件边框 / 页面背景", ratio: contrastRatio(tokens.borderStrong, tokens.bg), min: 3, level: "normal" },
    { id: "hairline-surface", label: "弱分隔线 / 卡片底", ratio: contrastRatio(tokens.hairline, tokens.surface), min: 1.2, level: "decorative" },
    { id: "semantic-surface", label: "状态提示色 / 卡片底", ratio: semanticRatio, min: 4.5, level: "normal" },
  ];
  return rows.map(
    (row): ContrastCheck => ({
      ...row,
      ratio: Number(row.ratio.toFixed(2)),
      status: statusFor(row.ratio, row.min, row.level),
    }),
  );
}

function ensureBackdropForInk(color: string, mode: PaletteMode, min: number): string {
  const inkExtreme = mode === "light" ? "#000000" : "#FFFFFF";
  if (contrastRatio(inkExtreme, color) >= min) return color;
  const target = mode === "light" ? "#FFFFFF" : "#000000";
  const ok = (k: number): boolean => contrastRatio(inkExtreme, mixOpaque(color, 100 - k, target)) >= min;
  if (!ok(100)) return target;
  let lo = 0;
  let hi = 100;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) hi = mid;
    else lo = mid + 1;
  }
  return mixOpaque(color, 100 - lo, target);
}

function ensureInk2Contrast(
  color: string,
  bgs: readonly string[],
  mode: PaletteMode,
  min: number,
): string {
  if (bgs.every((bg) => contrastRatio(color, bg) >= min)) return color;
  const target = mode === "light" ? "#000000" : "#FFFFFF";
  const ok = (k: number): boolean => {
    const candidate = mixOpaque(color, 100 - k, target);
    return bgs.every((bg) => contrastRatio(candidate, bg) >= min);
  };
  if (!ok(100)) return target;
  let lo = 0;
  let hi = 100;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) hi = mid;
    else lo = mid + 1;
  }
  return mixOpaque(color, 100 - lo, target);
}

function ensureAccentContrast(accent: string, surface: string, bg: string, mode: PaletteMode): string {
  const ok = (candidate: string): boolean => {
    const button = ensureButtonAccent(candidate, 4.5);
    const hover =
      mode === "dark"
        ? mixOpaque(button.accent, 88, "#FFFFFF")
        : mixOpaque(button.accent, 86, "#000000");
    return (
      contrastRatio(button.accent, surface) >= 4.5 &&
      contrastRatio(button.accent, bg) >= 4.5 &&
      contrastRatio(button.fg, button.accent) >= 4.5 &&
      contrastRatio(button.fg, hover) >= 4.5
    );
  };
  if (ok(accent)) return accent;
  const target = mode === "light" ? "#000000" : "#FFFFFF";
  const candidate = (k: number): string => mixOpaque(accent, 100 - k, target);
  if (!ok(candidate(100))) return target;
  let lo = 0;
  let hi = 100;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ok(candidate(mid))) hi = mid;
    else lo = mid + 1;
  }
  return candidate(lo);
}

const SLOT_LABELS: Readonly<Record<SlotKey, string>> = Object.freeze({
  bg: "页面背景",
  surface: "卡片与面板底色",
  sidebar: "右侧栏底色",
  ink: "主要文字",
  ink2: "次要说明文字",
  accent: "主强调色",
  border: "控件边框",
  hairline: "弱分隔线",
});

const BACKGROUND_SLOTS: readonly SlotKey[] = ["bg", "surface", "sidebar"];

/**
 * Minimally nudge one mode's sparse overrides until every contrast check passes.
 * Only the target mode is touched; backgrounds are moved only when they cannot
 * carry body text even with an extreme foreground.
 */
export function autoFixDraft(
  pref: ThemePalettePref,
  mode: PaletteMode,
): { fixed: ThemePalettePref; changes: readonly string[] } {
  const dark = mode === "dark";
  const resolved = resolveThemePalette(pref);
  const original = normalizeSlots(effectiveSlots(resolved, mode), mode);
  const work: {
    bg: string;
    surface: string;
    ink: string;
    ink2: string;
    accent: string;
    border: string;
    hairline: string;
    sidebar?: string;
  } = { ...original };

  work.surface = ensureBackdropForInk(work.surface, mode, 7);
  work.bg = ensureBackdropForInk(work.bg, mode, 7);
  work.ink = ensureContrastPair(work.ink, [work.surface, work.bg], mode, 7);
  const surfaceSubtle = mixOpaque(work.surface, 97, work.ink);
  const surfaceWell = mixOpaque(work.surface, 95, work.ink);
  work.ink2 = ensureInk2Contrast(
    work.ink2,
    [work.surface, work.bg, surfaceSubtle, surfaceWell],
    mode,
    4.5,
  );
  work.accent = ensureAccentContrast(work.accent, work.surface, work.bg, mode);
  work.border = ensureContrastPair(work.border, [work.surface, work.bg], mode, 3.0);
  work.hairline = ensureContrastPair(work.hairline, [work.surface], mode, 1.2);

  const changedKeys = (SLOT_KEYS as readonly SlotKey[]).filter((key) => {
    if (key === "sidebar") return (work.sidebar ?? null) !== (original.sidebar ?? null);
    return work[key] !== original[key];
  });

  const targetOverrides = sparseOverrides(work as unknown as PaletteSlots, mode);
  const otherMode: PaletteMode = mode === "light" ? "dark" : "light";
  const otherOverrides = brandOverrides(resolved[otherMode], otherMode);
  let fixed: ThemePalettePref;
  if (
    Object.keys(targetOverrides).length === 0 &&
    Object.keys(otherOverrides).length === 0 &&
    resolved.paperGrain === DEFAULT_THEME_PALETTE.paperGrain
  ) {
    fixed = DEFAULT_THEME_PALETTE;
  } else {
    const draft: ThemePalettePref = {
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: resolved.paperGrain,
      ...(mode === "light"
        ? { light: targetOverrides, dark: otherOverrides }
        : { light: otherOverrides, dark: targetOverrides }),
    };
    fixed = { ...draft, preset: matchPreset(draft) };
  }

  const changes: string[] = [];
  for (const key of changedKeys) {
    if (key === "sidebar") continue;
    const before = luminance(original[key]!);
    const afterValue = work[key];
    const after = luminance(afterValue);
    const isBackground = BACKGROUND_SLOTS.includes(key);
    let direction = "调整";
    if (after < before) direction = isBackground ? "调暗" : "调深";
    else if (after > before) direction = isBackground ? "调亮" : "调浅";
    changes.push(`已把「${SLOT_LABELS[key]}」${direction}为 #${afterValue.slice(1).toUpperCase()}`);
  }
  return { fixed, changes };
}

/**
 * Strict request validator for `POST /settings/theme-colors`.
 * Rejects unknown keys / malformed values / out-of-range paperGrain and
 * `preset` inconsistencies (`INVALID_THEME_COLORS`). Contrast is advisory only
 * (owner IN-2026-12-31-026: 提供预览，但不对低对比度阻塞用户确定) — low-contrast
 * palettes validate and save normally; `checkContrast` still reports non-blocking
 * `warn`/`fail` rows for UI display and the explicit `autoFixDraft` tool.
 */
export function validateThemePaletteInput(
  raw: unknown,
):
  | { ok: true; value: ThemePalettePref }
  | { ok: false; code: "INVALID_THEME_COLORS"; message: string } {
  const invalid = (message: string) =>
    ({ ok: false as const, code: "INVALID_THEME_COLORS" as const, message });
  if (!isPlainObject(raw)) return invalid("配色数据格式无效");
  for (const key of Object.keys(raw)) {
    if (!(PREF_KEYS as readonly string[]).includes(key)) return invalid(`配色数据包含未知字段：${key}`);
  }
  for (const key of PREF_KEYS) {
    if (!(key in raw)) return invalid(`配色数据缺少字段：${key}`);
  }
  if (raw.version !== 1) return invalid("配色数据版本不受支持");
  if (!isPresetId(raw.basePreset)) return invalid("未知的预设标识");
  if (raw.preset !== "custom" && !isPresetId(raw.preset)) return invalid("未知的预设标识");
  if (
    typeof raw.paperGrain !== "number" ||
    !Number.isInteger(raw.paperGrain) ||
    raw.paperGrain < 0 ||
    raw.paperGrain > 60
  ) {
    return invalid("纸纹强度需为 0 到 60 的整数");
  }
  const basePreset = raw.basePreset;
  const parseMode = (
    value: unknown,
    mode: PaletteMode,
  ): Partial<PaletteSlots> | string => {
    if (!isPlainObject(value)) return "颜色槽位格式无效";
    for (const key of Object.keys(value)) {
      if (!(SLOT_KEYS as readonly string[]).includes(key)) return `包含未知颜色槽位：${key}`;
    }
    const out: Partial<PaletteSlots> = {};
    // Same vivid base as effectiveSlots(): never drop a slot just because it
    // matches the legacy basePreset palette — only values equal to the vivid
    // merge base may be omitted (effectiveSlots fills them back verbatim).
    const vividBase = mode === "light" ? VIVID_LIGHT_SLOTS : VIVID_DARK_SLOTS;
    for (const key of SLOT_KEYS) {
      if (!(key in value)) continue;
      const slot = value[key];
      if (key === "sidebar" && slot === null) continue;
      const hex = normalizeHex(slot);
      if (!hex) return `颜色值无效：${key}`;
      if (hex !== normalizeHex(vividBase[key])) {
        if (key === "sidebar") {
          (out as { sidebar?: string }).sidebar = hex;
        } else {
          (out as Record<string, string>)[key] = hex;
        }
      }
    }
    return out;
  };
  const light = parseMode(raw.light, "light");
  if (typeof light === "string") return invalid(light);
  const dark = parseMode(raw.dark, "dark");
  if (typeof dark === "string") return invalid(dark);

  const pref: ThemePalettePref = {
    version: 1,
    basePreset,
    preset: raw.preset as PresetId | "custom",
    paperGrain: raw.paperGrain,
    light,
    dark,
  };
  if (matchPreset(pref) !== pref.preset) return invalid("预设标识与配色内容不一致");

  return { ok: true, value: pref };
}
