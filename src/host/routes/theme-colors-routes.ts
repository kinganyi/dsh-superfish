/**
 * Theme colour settings routes (`src/host/routes/theme-colors-routes.ts`).
 *
 * Storage reuses `sf_settings_kv` through the engine settings port (key
 * `theme_colors`, zero migration). The stored value is the validated
 * `ThemePalettePref` itself.
 *
 * - GET  /settings/theme-colors        (same as /settings/overview: no owner gate)
 * - POST /settings/theme-colors        (owner only) validate + persist
 * - POST /settings/theme-colors/reset  (owner only) reset one mode or all
 */
import {
  DEFAULT_THEME_PALETTE,
  effectiveTheme,
  resetMode,
  resolveThemePalette,
  validateThemePaletteInput,
  type PaletteMode,
  type ThemePalettePref,
  type ThemeTokens,
} from "../../shared/theme-colors.ts";
import type { RouteContext } from "../route-helpers.ts";

const SETTINGS_KEY = "theme_colors";

interface ThemeEffective {
  readonly light: ThemeTokens;
  readonly dark: ThemeTokens;
}

function effectiveOf(pref: ThemePalettePref): ThemeEffective {
  return {
    light: effectiveTheme(pref, "light").tokens,
    dark: effectiveTheme(pref, "dark").tokens,
  };
}

function asSettingValue(pref: ThemePalettePref): Record<string, unknown> {
  return pref as unknown as Record<string, unknown>;
}

function readStoredPref(
  rctx: RouteContext,
):
  | { readonly ok: true; readonly present: boolean; readonly pref: ThemePalettePref; readonly updatedAt: string | null }
  | { readonly ok: false } {
  const stored = rctx.deps.engine.getSetting(SETTINGS_KEY);
  if (!stored.ok) return { ok: false };
  if (!stored.data) {
    return { ok: true, present: false, pref: DEFAULT_THEME_PALETTE, updatedAt: null };
  }
  const data = stored.data;
  const pref = resolveThemePalette(data);
  const updatedAt = typeof data.updatedAt === "string" && data.updatedAt.length > 0 ? data.updatedAt : null;
  return { ok: true, present: true, pref, updatedAt };
}

async function persistPref(
  rctx: RouteContext,
  body: Record<string, unknown>,
  pref: ThemePalettePref,
): Promise<void> {
  const actor = rctx.actorFromBody(body, rctx.isOwner);
  const attr = rctx.panelAttribution(rctx.isOwner, actor);
  // Persist the canonical palette: legacy named presets are retired and become the
  // current brand default; explicit custom palettes keep their overrides rebased
  // onto the current brand slots. Old KV rows that are never saved stay untouched.
  const canonical = resolveThemePalette(pref);
  const result = rctx.deps.engine.updateSettings(SETTINGS_KEY, asSettingValue(canonical), actor, attr);
  if (!result.ok) {
    await rctx.respondDomain(result);
    return;
  }
  if (result.effects.length > 0) await rctx.deps.outbox.flush(result.effects);
  rctx.sendJson(200, true, { saved: true, pref: canonical, effective: effectiveOf(canonical) }, null);
}

export async function tryHandleThemeColorsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath } = rctx;

  if (method === "GET" && subpath === "/settings/theme-colors") {
    const read = readStoredPref(rctx);
    if (!read.ok) {
      rctx.sendJson(503, false, null, {
        code: "THEME_COLORS_READ_FAILED",
        message: "暂时无法读取配色方案，请稍后重试。",
      });
      return true;
    }
    rctx.sendJson(
      200,
      true,
      {
        source: read.present ? "saved" : "default",
        pref: read.pref,
        effective: effectiveOf(read.pref),
        updatedAt: read.updatedAt,
      },
      null,
    );
    return true;
  }

  if (method === "POST" && subpath === "/settings/theme-colors") {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    // `actor` is the request attribution envelope (same convention as
    // `/settings/prefs`), not part of the palette schema. Strip only that key;
    // every other unknown key is still rejected by the strict validator.
    const { actor: _actor, ...rawPref } = body;
    const validated = validateThemePaletteInput(rawPref);
    if (!validated.ok) {
      rctx.sendJson(400, false, null, { code: validated.code, message: validated.message });
      return true;
    }
    await persistPref(rctx, body, validated.value);
    return true;
  }

  if (method === "POST" && subpath === "/settings/theme-colors/reset") {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    const mode = body.mode;
    if (mode !== "light" && mode !== "dark" && mode !== "all") {
      rctx.sendJson(400, false, null, {
        code: "INVALID_THEME_RESET_MODE",
        message: "请选择要恢复的配色范围。",
      });
      return true;
    }
    const read = readStoredPref(rctx);
    if (!read.ok) {
      rctx.sendJson(503, false, null, {
        code: "THEME_COLORS_READ_FAILED",
        message: "暂时无法读取配色方案，请稍后重试。",
      });
      return true;
    }
    const next = resetMode(read.pref, mode as PaletteMode | "all");
    await persistPref(rctx, body, next);
    return true;
  }

  return false;
}
