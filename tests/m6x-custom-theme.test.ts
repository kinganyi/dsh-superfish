/**
 * p1-theme-custom-core — custom theme non-blocking contrast & slot fidelity.
 *
 * Owner IN-2026-12-31-026 (item 1): 「官方主题先只保留这一套，同时允许用户自己
 * 创建主题并自由设置（提供预览，但不对低对比度阻塞用户确定）」。
 *
 * Contracts locked here:
 *  1. validateThemePaletteInput never hard-rejects low contrast; it still rejects
 *     malformed hex, unknown/missing fields, out-of-range paperGrain and preset
 *     mismatches with `INVALID_THEME_COLORS`.
 *  2. Diff baseline of validation is the vivid brand base (same as effectiveSlots),
 *     so explicit slot hexes equal to legacy presets are never dropped, and
 *     `preset: "custom"` is always self-consistent with `matchPreset`.
 *  3. deriveTheme / effectiveTheme / resolvePalette honour the user's slots verbatim:
 *     - bg -> tokens.bg, surface -> tokens.surface, ink -> tokens.ink,
 *       ink2 -> tokens.ink2, hairline -> tokens.hairline, sidebar -> tokens.sidebar
 *     - accent -> tokens.zones[*].accent (--sf-accent) and, for non-vivid accents,
 *       tokens.btnPrimaryBg; only tokens.btnPrimaryFg adapts via bestOn (black/white)
 *     - border slot -> control-border token tokens.borderStrong (--sf-border-strong,
 *       checked as 控件边框 and used for input borders); tokens.border stays the
 *       derived 55% soft panel border for default identity compatibility
 *     - ink3 is a derived third-level text colour (not a user-facing slot).
 *  4. Route owner POST persists and round-trips through KV + resolveThemePalette
 *     without auto-fixing; non-owner POST is rejected 403 before body read/write.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_THEME_PALETTE,
  PRESET_ORDER,
  PRESET_PALETTES,
  SLOT_KEYS,
  applyPreset,
  autoFixDraft,
  bestOn,
  checkContrast,
  contrastRatio,
  deriveTheme,
  effectiveSlots,
  effectiveTheme,
  ensureButtonAccent,
  isLegacyNamedPalette,
  matchPreset,
  mixOpaque,
  normalizeHex,
  paperFibreCss,
  resetMode,
  resolveThemePalette,
  setSlotOverride,
  themeVarsFromTokens,
  validateThemePaletteInput,
  type PaletteMode,
  type PaletteSlots,
  type SlotKey,
  type ThemePalettePref,
  type ThemeTokens,
} from "../src/shared/theme-colors.ts";
import { resolvePalette } from "../src/client/theme.ts";
import { tryHandleThemeColorsRoutes } from "../src/host/routes/theme-colors-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

type ModeSlots = Record<SlotKey, string>;

function hexOf(value: unknown): string {
  const hex = normalizeHex(value);
  if (!hex) throw new Error(`expected normalizable hex, got ${String(value)}`);
  return hex;
}

/** Assert all user-facing slots land verbatim on derived tokens and CSS vars. */
function expectTokensMatchSlots(
  tokens: ThemeTokens,
  vars: Record<string, string>,
  expected: PaletteSlots,
  mode: PaletteMode,
): void {
  const bg = hexOf(expected.bg);
  const surface = hexOf(expected.surface);
  const ink = hexOf(expected.ink);
  const ink2 = hexOf(expected.ink2);
  const accent = hexOf(expected.accent);
  const border = hexOf(expected.border);
  const hairline = hexOf(expected.hairline);

  expect(tokens.bg).toBe(bg);
  expect(tokens.surface).toBe(surface);
  expect(tokens.ink).toBe(ink);
  expect(tokens.ink2).toBe(ink2);
  expect(tokens.hairline).toBe(hairline);
  expect(tokens.borderStrong).toBe(border);
  if (expected.sidebar != null) {
    expect(tokens.sidebar).toBe(hexOf(expected.sidebar));
  }
  for (const zone of ["warroom", "brain", "beings", "evolution", "system"] as const) {
    expect(tokens.zones[zone].accent, `${zone} accent`).toBe(accent);
  }
  expect(vars["--sf-bg"]).toBe(bg);
  expect(vars["--sf-surface"]).toBe(surface);
  expect(vars["--sf-ink"]).toBe(ink);
  expect(vars["--sf-ink-2"]).toBe(ink2);
  expect(vars["--sf-accent"]).toBe(accent);
  expect(vars["--sf-zone-accent"]).toBe(accent);
  expect(vars["--sf-border-strong"]).toBe(border);
  expect(vars["--sf-hairline"]).toBe(hairline);
  if (expected.sidebar != null) {
    expect(vars["--sf-sidebar"]).toBe(hexOf(expected.sidebar));
  }

  const vividAccent = mode === "light" ? "#0956d6" : "#5ba0ff";
  if (accent !== vividAccent) {
    expect(tokens.btnPrimaryBg).toBe(accent);
    expect(tokens.btnPrimaryFg).toBe(bestOn(accent));
    const bestPossible = Math.max(
      contrastRatio("#FFFFFF", accent),
      contrastRatio("#0F1115", accent),
    );
    expect(contrastRatio(tokens.btnPrimaryFg, tokens.btnPrimaryBg)).toBeCloseTo(bestPossible, 8);
    expect(tokens.btnPrimaryHoverBg).toBe(
      mode === "dark" ? mixOpaque(accent, 88, "#FFFFFF") : mixOpaque(accent, 86, "#000000"),
    );
  }
  // ink3 and tokens.border are derived helpers, kept well-formed hex strings.
  expect(tokens.ink3).toMatch(/^#[0-9a-f]{6}$/);
  expect(tokens.border).toMatch(/^#[0-9a-f]{6}$/);
}

function expectEffectiveSlotsExact(pref: ThemePalettePref, mode: PaletteMode, input: Partial<Record<SlotKey, unknown>>): void {
  const eff = effectiveSlots(pref, mode);
  for (const key of SLOT_KEYS) {
    const given = input[key];
    if (given === undefined || given === null) continue;
    expect(eff[key], `${mode}.${key}`).toBe(hexOf(given));
  }
}

interface CapturedResponse {
  status: number;
  ok: boolean;
  data: unknown;
  error: { code?: string; message?: string } | null;
}

/** Stateful KV-backed RouteContext harness so POST -> GET really round-trips storage. */
function makeKvRouteHarness(options: {
  isOwner?: boolean;
  initialSetting?: Record<string, unknown> | null;
} = {}) {
  const isOwner = options.isOwner !== false;
  let stored: Record<string, unknown> | null =
    options.initialSetting === undefined || options.initialSetting === null
      ? null
      : (JSON.parse(JSON.stringify(options.initialSetting)) as Record<string, unknown>);
  const responses: CapturedResponse[] = [];
  const getSetting = vi.fn((key: string) => {
    expect(key).toBe("theme_colors");
    return {
      ok: true,
      data: stored ? (JSON.parse(JSON.stringify(stored)) as Record<string, unknown>) : null,
      effects: [],
    };
  });
  const updateSettings = vi.fn((key: string, value: Record<string, unknown>) => {
    expect(key).toBe("theme_colors");
    stored = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
    return {
      ok: true,
      data: { key, updatedAt: "2026-12-31T18:00:00.000Z" },
      effects: [{ kind: "refresh_panel", scope: "settings" }],
    };
  });
  const flush = vi.fn(async () => undefined);
  const respondDomain = vi.fn(async () => undefined);
  let currentBody: Record<string, unknown> | undefined;
  const readJsonBodyOrReply = vi.fn(async () => ({
    body: currentBody ?? {},
    rawText: JSON.stringify(currentBody ?? {}),
  }));
  const rctx = {
    method: "GET",
    subpath: "/settings/theme-colors",
    seg: ["settings", "theme-colors"],
    isOwner,
    deps: { prefix: "/superfish/api", engine: { getSetting, updateSettings }, outbox: { flush } },
    engine: { getSetting, updateSettings },
    outbox: { flush },
    readJsonBodyOrReply,
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
      responses.push({ status, ok, data, error: error as CapturedResponse["error"] });
    },
    denyOwnerRequired: () => {
      responses.push({
        status: 403,
        ok: false,
        data: null,
        error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者（owner）访问与操作" },
      });
    },
    requireOwner: () => {
      if (!isOwner) {
        (rctx as unknown as { denyOwnerRequired: () => void }).denyOwnerRequired();
        return false;
      }
      return true;
    },
    respondDomain,
    actorFromBody: (body: Record<string, unknown>, owner: boolean) =>
      typeof body.actor === "string" && body.actor.length > 0 ? body.actor : owner ? "owner" : "viewer",
    panelAttribution: vi.fn((_owner: boolean, actor: string) => ({
      actorKind: "human",
      attribution: { actorId: actor },
    })),
  } as unknown as RouteContext;

  async function request(method: string, subpath: string, body?: Record<string, unknown>): Promise<CapturedResponse> {
    currentBody = body;
    (rctx as unknown as { method: string }).method = method;
    (rctx as unknown as { subpath: string }).subpath = subpath;
    (rctx as unknown as { seg: string[] }).seg = subpath.split("/").filter(Boolean);
    responses.length = 0;
    const handled = await tryHandleThemeColorsRoutes(rctx);
    expect(handled).toBe(true);
    expect(responses).toHaveLength(1);
    return responses[0]!;
  }

  return {
    rctx,
    request,
    getSetting,
    updateSettings,
    flush,
    readJsonBodyOrReply,
    respondDomain,
    getStored: () => (stored ? (JSON.parse(JSON.stringify(stored)) as Record<string, unknown>) : null),
  };
}

const EXTREME_LOW_LIGHT: ModeSlots = {
  bg: "#f8f8f8",
  surface: "#fafafa",
  ink: "#efefef", // ~1.10:1 against #fafafa — previously hard-rejected below 2.0
  ink2: "#f4f4f4",
  accent: "#777777", // ensureButtonAccent would nudge to #767676; must stay verbatim
  border: "#eeeeee",
  hairline: "#eaeaea",
  sidebar: "#f6f6f6",
};

const EXTREME_LOW_DARK: ModeSlots = {
  bg: "#181818",
  surface: "#191919",
  ink: "#141414",
  ink2: "#1f1f1f",
  accent: "#777777",
  border: "#232323",
  hairline: "#252525",
  sidebar: "#1b1b1b",
};

describe("m6x custom theme — low contrast never blocks confirm & 8 slots stay verbatim", () => {
  it("8槽全量极端低对比度（ink/surface≈1.10:1）validate ok、全槽位经 validate/effectiveSlots/deriveTheme/effectiveTheme/resolvePalette 原样保真", () => {
    const raw = {
      version: 1 as const,
      basePreset: "sea" as const,
      preset: "custom" as const,
      paperGrain: 0,
      light: EXTREME_LOW_LIGHT,
      dark: EXTREME_LOW_DARK,
    };
    const validated = validateThemePaletteInput(raw);
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error(validated.message);
    const pref = validated.value;
    expect(pref.preset).toBe("custom");
    expect(matchPreset(pref)).toBe("custom");
    // Input object is never mutated by validation or rendering.
    const snapshot = JSON.stringify(raw);
    expect(JSON.stringify(pref.light)).not.toContain("#767676");

    for (const mode of ["light", "dark"] as const) {
      const given = mode === "light" ? EXTREME_LOW_LIGHT : EXTREME_LOW_DARK;
      expectEffectiveSlotsExact(pref, mode, given);

      const derived = deriveTheme(effectiveSlots(pref, mode), mode, 0);
      expectTokensMatchSlots(derived.tokens, derived.vars, given, mode);

      const effTheme = effectiveTheme(pref, mode);
      expectTokensMatchSlots(effTheme.tokens, effTheme.vars, given, mode);

      const resolved = resolvePalette(mode, false, pref);
      expectTokensMatchSlots(resolved, themeVarsFromTokens(resolved, "warroom"), given, mode);
    }

    expect(contrastRatio(EXTREME_LOW_LIGHT.ink, EXTREME_LOW_LIGHT.surface)).toBeGreaterThan(1.05);
    expect(contrastRatio(EXTREME_LOW_LIGHT.ink, EXTREME_LOW_LIGHT.surface)).toBeLessThan(1.2);
    expect(JSON.stringify(raw)).toBe(snapshot);
  });

  it("accent 不被 ensureButtonAccent 改色：非 vivid accent 原样驱动 accent 与实心按钮，btnPrimaryFg 仅自适应黑白前景", () => {
    // Guard fixture sanity: legacy ensureButtonAccent really would change #777777.
    expect(ensureButtonAccent("#777777", 4.5).accent).not.toBe("#777777");

    const accents = ["#777777", "#0b6e83", "#ff6b00", "#12b886", "#95a5a6"];
    for (const accent of accents) {
      for (const mode of ["light", "dark"] as const) {
        const validated = validateThemePaletteInput({
          version: 1,
          basePreset: "sea",
          preset: "custom",
          paperGrain: 0,
          light: mode === "light" ? { accent } : {},
          dark: mode === "dark" ? { accent } : {},
        });
        expect(validated.ok, `${accent}/${mode}`).toBe(true);
        if (!validated.ok) continue;
        const slots = effectiveSlots(validated.value, mode);
        expect(slots.accent).toBe(accent);
        const theme = effectiveTheme(validated.value, mode);
        expectTokensMatchSlots(theme.tokens, theme.vars, slots, mode);
        expect(theme.tokens.btnPrimaryBg).toBe(accent);
        expect(theme.tokens.btnPrimaryFg).toBe(bestOn(accent));
      }
    }

    // Default vivid accent still keeps the contract VIVID_BUTTON fill identity.
    const defaultLight = deriveTheme(effectiveSlots(DEFAULT_THEME_PALETTE, "light"), "light", 0).tokens;
    expect(defaultLight.zones.warroom.accent).toBe("#0956d6");
    expect(defaultLight.btnPrimaryBg).toBe("#0b63f6");
  });

  it("vivid 差值基准：用户显式给出的每个合法槽位 hex（含等于旧预设但异于 vivid 者）经校验后 effectiveSlots 严格等于该 hex", () => {
    for (const basePreset of PRESET_ORDER) {
      const legacy = PRESET_PALETTES[basePreset];
      const lightFull: ModeSlots = {
        bg: legacy.light.bg.toLowerCase(),
        surface: legacy.light.surface.toLowerCase(),
        ink: legacy.light.ink.toLowerCase(),
        ink2: legacy.light.ink2.toLowerCase(),
        accent: legacy.light.accent.toLowerCase(),
        border: legacy.light.border.toLowerCase(),
        hairline: legacy.light.hairline.toLowerCase(),
        sidebar: "#102030",
      };
      const darkFull: ModeSlots = {
        bg: legacy.dark.bg.toLowerCase(),
        surface: legacy.dark.surface.toLowerCase(),
        ink: legacy.dark.ink.toLowerCase(),
        ink2: legacy.dark.ink2.toLowerCase(),
        accent: legacy.dark.accent.toLowerCase(),
        border: legacy.dark.border.toLowerCase(),
        hairline: legacy.dark.hairline.toLowerCase(),
        sidebar: "#405060",
      };
      const input = {
        version: 1 as const,
        basePreset,
        preset: "custom" as const,
        paperGrain: legacy.paperGrain,
        light: lightFull,
        dark: darkFull,
      };
      const validated = validateThemePaletteInput(input);
      expect(validated.ok, basePreset).toBe(true);
      if (!validated.ok) continue;
      expect(validated.value.preset).toBe("custom");
      expect(matchPreset(validated.value)).toBe("custom");
      for (const mode of ["light", "dark"] as const) {
        const given = mode === "light" ? lightFull : darkFull;
        expectEffectiveSlotsExact(validated.value, mode, given);
        for (const key of SLOT_KEYS) {
          expect(effectiveSlots(validated.value, mode)[key]).toBe(hexOf(given[key]));
        }
      }
    }

    // Sparse mix: legacy sea slots that differ from vivid must survive, vivid-equal slots round-trip to themselves.
    const sparse = validateThemePaletteInput({
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: 0,
      light: {
        bg: PRESET_PALETTES.sea.light.bg,
        surface: "#ffffff",
        ink: "#101b33",
        accent: PRESET_PALETTES.sea.light.accent,
        sidebar: "#123456",
      },
      dark: { accent: PRESET_PALETTES.sea.dark.accent, bg: PRESET_PALETTES.sea.dark.bg },
    });
    expect(sparse.ok).toBe(true);
    if (!sparse.ok) return;
    expectEffectiveSlotsExact(sparse.value, "light", {
      bg: PRESET_PALETTES.sea.light.bg,
      surface: "#ffffff",
      ink: "#101b33",
      accent: PRESET_PALETTES.sea.light.accent,
      sidebar: "#123456",
    });
    expectEffectiveSlotsExact(sparse.value, "dark", {
      accent: PRESET_PALETTES.sea.dark.accent,
      bg: PRESET_PALETTES.sea.dark.bg,
    });
    expect(matchPreset(sparse.value)).toBe("custom");
  });

  it("preset:'custom' 与 basePreset:'sea'（含全量旧 sea 色值或部分差值）一致性自洽，matchPreset 恒与 preset 一致", () => {
    const seaExact = {
      version: 1 as const,
      basePreset: "sea" as const,
      preset: "custom" as const,
      paperGrain: 0,
      light: { ...PRESET_PALETTES.sea.light },
      dark: { ...PRESET_PALETTES.sea.dark },
    };
    expect(matchPreset(seaExact)).toBe("custom");
    const vSea = validateThemePaletteInput(seaExact);
    expect(vSea.ok).toBe(true);
    if (vSea.ok) {
      expect(vSea.value.preset).toBe("custom");
      expect(matchPreset(vSea.value)).toBe("custom");
      for (const key of ["bg", "surface", "ink", "ink2", "accent", "border", "hairline"] as const) {
        expect(effectiveSlots(vSea.value, "light")[key]).toBe(normalizeHex(PRESET_PALETTES.sea.light[key]));
        expect(effectiveSlots(vSea.value, "dark")[key]).toBe(normalizeHex(PRESET_PALETTES.sea.dark[key]));
      }
    }

    const purePartial = validateThemePaletteInput({
      version: 1,
      basePreset: "pure",
      preset: "custom",
      paperGrain: 0,
      light: { ink: PRESET_PALETTES.pure.light.ink, bg: PRESET_PALETTES.pure.light.bg },
      dark: {},
    });
    expect(purePartial.ok).toBe(true);
    if (purePartial.ok) {
      expect(matchPreset(purePartial.value)).toBe("custom");
      expect(effectiveSlots(purePartial.value, "light").ink).toBe(normalizeHex(PRESET_PALETTES.pure.light.ink));
      expect(effectiveSlots(purePartial.value, "light").bg).toBe(normalizeHex(PRESET_PALETTES.pure.light.bg));
    }

    // Custom paperGrain on sea base is preserved through resolveThemePalette / effectiveTheme.
    const withGrain = validateThemePaletteInput({
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: 24,
      light: { accent: "#224466" },
      dark: {},
    });
    expect(withGrain.ok).toBe(true);
    if (withGrain.ok) {
      expect(withGrain.value.paperGrain).toBe(24);
      expect(resolveThemePalette(withGrain.value).paperGrain).toBe(24);
      expect(effectiveTheme(withGrain.value, "light").tokens.paperGrain).toBe(24);
      expect(effectiveTheme(withGrain.value, "light").vars["--folio-fibre"]).toContain("url(");
    }

    // Named preset tag mismatch is still rejected.
    const mismatch = validateThemePaletteInput({ ...applyPreset("pure"), preset: "warm" });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.code).toBe("INVALID_THEME_COLORS");
  });

  it("后端路由：owner POST 极端低对比度保存成功并写入 KV，重新 GET 与 resolveThemePalette 后 8 槽色值不丢不变", async () => {
    const body = {
      version: 1 as const,
      basePreset: "sea" as const,
      preset: "custom" as const,
      paperGrain: 16,
      light: EXTREME_LOW_LIGHT,
      dark: EXTREME_LOW_DARK,
      actor: "owner",
    };
    const store = makeKvRouteHarness({ isOwner: true, initialSetting: null });
    const post = await store.request("POST", "/settings/theme-colors", body);
    expect(post.status).toBe(200);
    expect(post.ok).toBe(true);
    expect(post.error).toBeNull();
    expect(store.updateSettings).toHaveBeenCalledTimes(1);
    expect(store.flush).toHaveBeenCalledTimes(1);
    expect(store.respondDomain).not.toHaveBeenCalled();

    const postData = post.data as {
      saved: boolean;
      pref: ThemePalettePref;
      effective: { light: ThemeTokens; dark: ThemeTokens };
    };
    expect(postData.saved).toBe(true);
    expect(postData.pref.preset).toBe("custom");
    expect(postData.pref.paperGrain).toBe(16);
    for (const mode of ["light", "dark"] as const) {
      const given = mode === "light" ? EXTREME_LOW_LIGHT : EXTREME_LOW_DARK;
      expectEffectiveSlotsExact(postData.pref, mode, given);
      expectTokensMatchSlots(
        postData.effective[mode],
        themeVarsFromTokens(postData.effective[mode], "warroom"),
        given,
        mode,
      );
    }

    // Direct KV contents are the stored canonical palette, not auto-fixed colours.
    const storedKv = store.getStored();
    expect(storedKv).not.toBeNull();
    const resolvedFromKv = resolveThemePalette(storedKv);
    expect(resolvedFromKv.paperGrain).toBe(16);
    for (const mode of ["light", "dark"] as const) {
      expectEffectiveSlotsExact(resolvedFromKv, mode, mode === "light" ? EXTREME_LOW_LIGHT : EXTREME_LOW_DARK);
    }

    // Fresh GET from persisted KV round-trips all user colours verbatim.
    const get = await store.request("GET", "/settings/theme-colors");
    expect(get.status).toBe(200);
    const getData = get.data as { source: string; pref: ThemePalettePref; effective: { light: ThemeTokens; dark: ThemeTokens } };
    expect(getData.source).toBe("saved");
    expect(getData.pref.preset).toBe("custom");
    const reResolved = resolveThemePalette(getData.pref);
    for (const mode of ["light", "dark"] as const) {
      const given = mode === "light" ? EXTREME_LOW_LIGHT : EXTREME_LOW_DARK;
      expectEffectiveSlotsExact(reResolved, mode, given);
      const rp = resolvePalette(mode, mode === "dark", getData.pref);
      expectTokensMatchSlots(rp, themeVarsFromTokens(rp, "warroom"), given, mode);
    }
  });

  it("后端路由：非 owner 即便伪造 actor=owner 或提交合法低对比自定义也被 403 拒绝，且不读 body、不写 KV", async () => {
    const initial = resolveThemePalette(setSlotOverride(DEFAULT_THEME_PALETTE, "light", "bg", "#eeeeee")) as unknown as Record<string, unknown>;
    const store = makeKvRouteHarness({ isOwner: false, initialSetting: initial });
    const body = {
      ...DEFAULT_THEME_PALETTE,
      preset: "custom" as const,
      light: EXTREME_LOW_LIGHT,
      dark: EXTREME_LOW_DARK,
      actor: "owner",
    };
    const res = await store.request("POST", "/settings/theme-colors", body);
    expect(res.status).toBe(403);
    expect(res.ok).toBe(false);
    expect(res.data).toBeNull();
    expect(res.error?.code).toBe("OWNER_REQUIRED");
    expect(store.readJsonBodyOrReply).not.toHaveBeenCalled();
    expect(store.updateSettings).not.toHaveBeenCalled();
    expect(store.flush).not.toHaveBeenCalled();
    expect(store.getStored()).toEqual(initial);

    const reset = await store.request("POST", "/settings/theme-colors/reset", { mode: "all", actor: "owner" });
    expect(reset.status).toBe(403);
    expect(reset.error?.code).toBe("OWNER_REQUIRED");
    expect(store.updateSettings).not.toHaveBeenCalled();

    // Negative control on the gate predicate: a simulated bypass (200 + 1 write) is caught.
    const gateViolations = (status: number, writes: number): string[] => {
      const out: string[] = [];
      if (status !== 403) out.push(`expected 403, got ${status}`);
      if (writes !== 0) out.push(`expected 0 writes, got ${writes}`);
      return out;
    };
    expect(gateViolations(res.status, store.updateSettings.mock.calls.length)).toEqual([]);
    expect(gateViolations(200, 1)).toHaveLength(2);
  });

  it("非法 hex、未知字段/槽位、缺失字段、非法类型、paperGrain 越界或非整数、preset 不一致仍全部拒绝且不写库", async () => {
    const base = {
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: 0,
      light: { ...EXTREME_LOW_LIGHT },
      dark: { ...EXTREME_LOW_DARK },
    };
    const badPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: "named colour", payload: { ...base, light: { bg: "red" } } },
      { label: "short hex", payload: { ...base, light: { bg: "#12" } } },
      { label: "5-digit hex", payload: { ...base, light: { bg: "#12345" } } },
      { label: "alpha hex", payload: { ...base, light: { bg: "#ffffff80" } } },
      { label: "rgb() fn", payload: { ...base, light: { bg: "rgb(1,2,3)" } } },
      { label: "color-mix fn", payload: { ...base, light: { bg: "color-mix(in srgb, #fff, #000)" } } },
      { label: "null non-sidebar slot", payload: { ...base, dark: { ink: null } } },
      { label: "transparent sidebar", payload: { ...base, light: { sidebar: "transparent" } } },
      { label: "non-string slot", payload: { ...base, light: { bg: 123 } } },
      { label: "unknown top key", payload: { ...base, extra: true } },
      { label: "unknown slot key accent2", payload: { ...base, light: { accent2: "#123456" } } },
      { label: "light not object", payload: { ...base, light: "#ffffff" } },
      { label: "dark array", payload: { ...base, dark: [] } },
      { label: "missing paperGrain", payload: (() => { const c: Record<string, unknown> = { ...base }; delete c.paperGrain; return c; })() },
      { label: "missing dark", payload: (() => { const c: Record<string, unknown> = { ...base }; delete c.dark; return c; })() },
      { label: "paperGrain -1", payload: { ...base, paperGrain: -1 } },
      { label: "paperGrain 61", payload: { ...base, paperGrain: 61 } },
      { label: "paperGrain 999", payload: { ...base, paperGrain: 999 } },
      { label: "paperGrain float", payload: { ...base, paperGrain: 1.5 } },
      { label: "paperGrain NaN", payload: { ...base, paperGrain: Number.NaN } },
      { label: "paperGrain Infinity", payload: { ...base, paperGrain: Number.POSITIVE_INFINITY } },
      { label: "paperGrain string", payload: { ...base, paperGrain: "20" } },
      { label: "version 2", payload: { ...base, version: 2 } },
      { label: "unknown basePreset", payload: { ...base, basePreset: "neon" } },
      { label: "unknown preset", payload: { ...base, preset: "neon" } },
      { label: "preset mismatch", payload: { ...applyPreset("pure"), preset: "warm" } },
      { label: "top array", payload: [] as unknown as Record<string, unknown> },
      { label: "top null", payload: null as unknown as Record<string, unknown> },
    ];

    const store = makeKvRouteHarness({ isOwner: true, initialSetting: null });
    for (const item of badPayloads) {
      const v = validateThemePaletteInput(item.payload);
      expect(v.ok, `validate ${item.label}`).toBe(false);
      if (!v.ok) expect(v.code, `validate code ${item.label}`).toBe("INVALID_THEME_COLORS");

      const res = await store.request("POST", "/settings/theme-colors", { ...item.payload, actor: "owner" });
      expect(res.status, `POST status ${item.label}`).toBe(400);
      expect(res.ok).toBe(false);
      expect(res.data).toBeNull();
      expect(res.error?.code, `POST code ${item.label}`).toBe("INVALID_THEME_COLORS");
    }
    expect(store.updateSettings).not.toHaveBeenCalled();
    expect(store.flush).not.toHaveBeenCalled();
    expect(store.getStored()).toBeNull();
  });

  it("checkContrast 继续给出非阻塞 ratio/min/label/status；autoFixDraft 仅作显式工具且不改原草稿，保存/预览链路绝不自动调用", () => {
    const pref: ThemePalettePref = {
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: 0,
      light: { ink: EXTREME_LOW_LIGHT.ink, surface: EXTREME_LOW_LIGHT.surface, accent: "#777777" },
      dark: {},
    };
    const before = JSON.stringify(pref);
    const slots = effectiveSlots(pref, "light");
    const checks = checkContrast(slots, "light");
    expect(checks).toHaveLength(12);
    for (const item of checks) {
      expect(typeof item.id).toBe("string");
      expect(item.label.length).toBeGreaterThan(0);
      expect(Number.isFinite(item.ratio)).toBe(true);
      expect(Number.isFinite(item.min)).toBe(true);
      expect(["pass", "warn", "fail"]).toContain(item.status);
    }
    const inkRow = checks.find((item) => item.id === "ink-surface");
    expect(inkRow).toMatchObject({ status: "fail", min: 7 });
    expect(inkRow!.ratio).toBeGreaterThan(1);
    expect(inkRow!.ratio).toBeLessThan(1.2);
    expect(checks.some((item) => item.status === "warn" || item.status === "fail")).toBe(true);

    // Save/preview path never auto-fixes and never mutates the draft.
    const validated = validateThemePaletteInput(pref);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(effectiveSlots(validated.value, "light").ink).toBe(EXTREME_LOW_LIGHT.ink);
      expect(effectiveSlots(validated.value, "light").accent).toBe("#777777");
    }
    expect(effectiveTheme(pref, "light").tokens.ink).toBe(EXTREME_LOW_LIGHT.ink);
    expect(resolvePalette("light", false, pref).ink).toBe(EXTREME_LOW_LIGHT.ink);

    // Explicit opt-in autoFixDraft is still available when the user clicks it.
    const fixed = autoFixDraft(pref, "light");
    expect(fixed.changes.length).toBeGreaterThan(0);
    expect(fixed.fixed.preset).toBe("custom");
    const fixedChecks = checkContrast(effectiveSlots(fixed.fixed, "light"), "light");
    const nonPassBefore = checks.filter((item) => item.status !== "pass").length;
    const nonPassAfter = fixedChecks.filter((item) => item.status !== "pass").length;
    expect(nonPassAfter).toBeLessThan(nonPassBefore);
    expect(JSON.stringify(pref)).toBe(before);
  });
});

describe("p2-theme-paper-grain — paperGrain 自定义保留、0/60 边界与 legacy 退役", () => {
  const paperOnly = (paperGrain: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    version: 1,
    basePreset: "sea",
    preset: "custom",
    paperGrain,
    light: {},
    dark: {},
    ...extra,
  });

  it("isLegacyNamedPalette：preset=custom 永不视为 legacy；pure/warm/contrast/sea/amber 仍退役且纸纹清零", () => {
    for (const id of PRESET_ORDER) {
      const legacy = applyPreset(id);
      expect(isLegacyNamedPalette(legacy), id).toBe(true);
      const resolved = resolveThemePalette(legacy);
      expect(resolved, id).toEqual(DEFAULT_THEME_PALETTE);
      expect(resolved.paperGrain, id).toBe(0);
      expect(effectiveTheme(resolved, "light").tokens.paperGrain).toBe(0);
      expect(effectiveTheme(resolved, "light").vars["--folio-fibre"]).toBe(paperFibreCss(0));
    }

    // preset=custom 即使没有任何颜色槽覆盖、或颜色与旧预设一致，也绝不判 legacy。
    const customEmpty = { ...applyPreset("warm"), basePreset: "sea", preset: "custom", paperGrain: 32 };
    expect(isLegacyNamedPalette(customEmpty)).toBe(false);
    const customPaperOnly = paperOnly(30);
    expect(isLegacyNamedPalette(customPaperOnly)).toBe(false);
    const customWarmColors = {
      ...paperOnly(20),
      light: { ...PRESET_PALETTES.warm.light },
      dark: { ...PRESET_PALETTES.warm.dark },
    };
    expect(isLegacyNamedPalette(customWarmColors)).toBe(false);
    const resolvedWarmColors = resolveThemePalette(customWarmColors);
    expect(resolvedWarmColors.preset).toBe("custom");
    expect(resolvedWarmColors.paperGrain).toBe(20);
    expect(effectiveSlots(resolvedWarmColors, "light").bg).toBe(normalizeHex(PRESET_PALETTES.warm.light.bg));

    expect(isLegacyNamedPalette(null)).toBe(false);
    expect(isLegacyNamedPalette("pure")).toBe(false);
    expect(isLegacyNamedPalette({ unrelated: true })).toBe(false);
  });

  it("resolveThemePalette：preset=custom 仅 paperGrain 差（稀疏 {} 或全量 vivid 槽）保留纸纹；非法值按现有宽容规则", () => {
    for (const grain of [0, 1, 24, 59, 60]) {
      const sparseResolved = resolveThemePalette(paperOnly(grain));
      expect(sparseResolved.preset).toBe("custom");
      expect(sparseResolved.basePreset).toBe("sea");
      expect(sparseResolved.paperGrain).toBe(grain);
      if (grain === 0) expect(sparseResolved).toEqual(DEFAULT_THEME_PALETTE);
      else {
        expect(sparseResolved).not.toEqual(DEFAULT_THEME_PALETTE);
        expect(sparseResolved.light).toEqual({});
        expect(sparseResolved.dark).toEqual({});
      }

      // toCustomPref 基于默认色板展开的全量 vivid 槽经 brandOverrides 后为空，同样属于仅纸纹差。
      const fullVividResolved = resolveThemePalette(
        paperOnly(grain, { light: { ...DEFAULT_THEME_PALETTE.light }, dark: { ...DEFAULT_THEME_PALETTE.dark } }),
      );
      expect(fullVividResolved.paperGrain).toBe(grain);
      expect(fullVividResolved.preset).toBe("custom");
      for (const mode of ["light", "dark"] as const) {
        const derived = effectiveTheme(fullVividResolved, mode);
        expect(derived.tokens.paperGrain).toBe(grain);
        expect(derived.vars["--folio-fibre"]).toBe(paperFibreCss(grain));
        if (grain > 0) expect(derived.vars["--folio-fibre"]).toContain("url(\"data:image/svg+xml,");
        else expect(derived.vars["--folio-fibre"]).not.toContain("url(");
      }
      expect(resolvePalette("light", false, sparseResolved).paperGrain).toBe(grain);
      expect(resolvePalette("dark", true, sparseResolved).paperGrain).toBe(grain);

      const validated = validateThemePaletteInput(paperOnly(grain));
      expect(validated.ok, `grain=${grain}`).toBe(true);
      if (validated.ok) expect(validated.value.paperGrain).toBe(grain);
    }

    // 现有 resolveThemePalette 宽容规则：basePreset=sea 的有限数 clamp/round 到 0–60，其余回 0。
    expect(resolveThemePalette(paperOnly(999)).paperGrain).toBe(60);
    expect(resolveThemePalette(paperOnly(999, { light: { accent: "#123456" } })).paperGrain).toBe(60);
    expect(resolveThemePalette(paperOnly(-5, { light: { accent: "#123456" } })).paperGrain).toBe(0);
    expect(resolveThemePalette(paperOnly(12.4, { light: { accent: "#123456" } })).paperGrain).toBe(12);
    expect(resolveThemePalette(paperOnly(12.6, { light: { accent: "#123456" } })).paperGrain).toBe(13);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "20", null, undefined]) {
      expect(resolveThemePalette(paperOnly(bad, { light: { accent: "#123456" } })).paperGrain).toBe(0);
    }
    expect(resolveThemePalette({ ...applyPreset("warm"), preset: "custom" }).paperGrain).toBe(0);

    // 严格校验规则不变：越界、非整数、非数字一律 INVALID_THEME_COLORS。
    for (const bad of [-1, 61, 999, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "20", null]) {
      const v = validateThemePaletteInput(paperOnly(bad));
      expect(v.ok, `strict reject ${String(bad)}`).toBe(false);
      if (!v.ok) expect(v.code).toBe("INVALID_THEME_COLORS");
    }
  });

  it("槽位编辑/清除、单模式重置与一键优化在非零纸纹下保留纸纹；resetMode(all) 恢复纸纹 0", () => {
    const base = resolveThemePalette(paperOnly(37));
    const edited = setSlotOverride(base, "light", "bg", "#101820");
    expect(edited.paperGrain).toBe(37);
    expect(edited.light.bg).toBe("#101820");

    const cleared = setSlotOverride(edited, "light", "bg", "#f3f7ff");
    expect(cleared.preset).toBe("custom");
    expect(cleared.paperGrain).toBe(37);
    expect(cleared.light).toEqual({});
    expect(cleared.dark).toEqual({});

    expect(resetMode(base, "light").paperGrain).toBe(37);
    expect(resetMode(base, "dark").paperGrain).toBe(37);
    expect(resetMode(base, "all")).toEqual(DEFAULT_THEME_PALETTE);

    const lowContrast = resolveThemePalette(paperOnly(45, { light: { ink: "#fefefe", surface: "#ffffff" } }));
    const { fixed, changes } = autoFixDraft(lowContrast, "light");
    expect(changes.length).toBeGreaterThan(0);
    expect(fixed.paperGrain).toBe(45);
    expect(validateThemePaletteInput(fixed).ok).toBe(true);

    const stableFix = autoFixDraft(base, "light");
    expect(stableFix.fixed.paperGrain).toBe(37);
    expect(stableFix.changes).toEqual([]);
  });

  it("后端路由 POST→KV→GET 往返保留仅纸纹自定义（0 与 60）；存量 legacy warm KV 仍回默认纸纹 0", async () => {
    const store = makeKvRouteHarness({ isOwner: true, initialSetting: null });
    const post60 = await store.request("POST", "/settings/theme-colors", {
      ...paperOnly(60, { light: { ...DEFAULT_THEME_PALETTE.light }, dark: { ...DEFAULT_THEME_PALETTE.dark } }),
      actor: "owner",
    });
    expect(post60.status).toBe(200);
    expect(post60.ok).toBe(true);
    const post60Data = post60.data as { saved: boolean; pref: ThemePalettePref; effective: { light: ThemeTokens; dark: ThemeTokens } };
    expect(post60Data.saved).toBe(true);
    expect(post60Data.pref.preset).toBe("custom");
    expect(post60Data.pref.paperGrain).toBe(60);
    expect(post60Data.effective.light.paperGrain).toBe(60);
    expect(post60Data.effective.dark.paperGrain).toBe(60);

    const stored60 = store.getStored()!;
    expect(stored60.paperGrain).toBe(60);
    expect(resolveThemePalette(stored60).paperGrain).toBe(60);
    expect(effectiveTheme(resolveThemePalette(stored60), "light").vars["--folio-fibre"]).toBe(paperFibreCss(60));

    const get60 = await store.request("GET", "/settings/theme-colors");
    expect(get60.status).toBe(200);
    expect((get60.data as { pref: ThemePalettePref }).pref.paperGrain).toBe(60);

    const post0 = await store.request("POST", "/settings/theme-colors", { ...paperOnly(0), actor: "owner" });
    expect(post0.status).toBe(200);
    expect((post0.data as { pref: ThemePalettePref }).pref.paperGrain).toBe(0);
    const get0 = await store.request("GET", "/settings/theme-colors");
    expect((get0.data as { pref: ThemePalettePref }).pref.paperGrain).toBe(0);

    const legacyStore = makeKvRouteHarness({
      isOwner: true,
      initialSetting: applyPreset("warm") as unknown as Record<string, unknown>,
    });
    const legacyGet = await legacyStore.request("GET", "/settings/theme-colors");
    const legacyPref = (legacyGet.data as { pref: ThemePalettePref }).pref;
    expect(legacyPref).toEqual(DEFAULT_THEME_PALETTE);
    expect(legacyPref.paperGrain).toBe(0);
    expect(legacyStore.getStored()!.paperGrain).toBe(45); // 磁盘旧 KV 字节语义不被读取改写
  });
});
