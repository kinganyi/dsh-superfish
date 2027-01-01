/**
 * R-48 Phase 1 — theme colour host routes (`tests/v3-r48-theme-routes.test.ts`).
 * Locks GET default/saved/read-failure, owner-gated POST validation + persistence,
 * reset light/dark/all, outbox flush semantics, overview hydration and dispatch boundaries.
 */
import { describe, expect, it, vi } from "vitest";
import { tryHandleThemeColorsRoutes } from "../src/host/routes/theme-colors-routes.ts";
import { tryHandleSettingsExecutorsRoutes } from "../src/host/routes/settings-executors-routes.ts";
import {
  DEFAULT_THEME_PALETTE,
  PRESET_PALETTES,
  applyPreset,
  checkContrast,
  effectiveSlots,
  effectiveTheme,
  resetMode,
  resolveThemePalette,
  setSlotOverride,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

interface Response {
  status: number;
  ok: boolean;
  data: unknown;
  error: { code?: string; message?: string } | null;
}

const ATTR_FOR_OWNER = {
  actorKind: "human",
  attribution: {
    actorKind: "human",
    actorId: "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: "human_gate:owner_panel",
  },
} as const;

function effectiveOf(pref: ThemePalettePref) {
  return {
    light: effectiveTheme(pref, "light").tokens,
    dark: effectiveTheme(pref, "dark").tokens,
  };
}

interface HarnessOptions {
  method: string;
  subpath: string;
  body?: Record<string, unknown> | null;
  isOwner?: boolean;
  setting?: Record<string, unknown> | null;
  getSettingOk?: boolean;
  updateResult?: Record<string, unknown>;
  flush?: () => Promise<void>;
}

function makeHarness(options: HarnessOptions) {
  const responses: Response[] = [];
  const isOwner = options.isOwner !== false;
  const getSetting = vi.fn((_key: string) => ({
    ok: options.getSettingOk !== false,
    data: options.getSettingOk === false ? null : options.setting ?? null,
    effects: [],
  }));
  const effects = [{ kind: "refresh_panel", scope: "settings" }];
  const updateSettings = vi.fn(() =>
    options.updateResult ?? {
      ok: true,
      data: { key: "theme_colors", updatedAt: "2026-12-29T08:00:00.000Z" },
      effects,
    });
  const flush = vi.fn(options.flush ?? (async () => undefined));
  const engine = { getSetting, updateSettings };
  const outbox = { flush };
  const readBody = options.body === undefined ? {} : options.body;
  const readJsonBodyOrReply = vi.fn(async (_maxBytes?: number) =>
    readBody === null ? null : { body: readBody, rawText: JSON.stringify(readBody) });
  const respondDomain = vi.fn(async (result: { ok: boolean; data?: unknown; code?: string; message?: string }, okStatus = 200) => {
    if (result.ok) responses.push({ status: okStatus, ok: true, data: result.data, error: null });
    else {
      responses.push({
        status: 500,
        ok: false,
        data: null,
        error: { code: result.code ?? "DOMAIN_ERROR", message: result.message ?? "" },
      });
    }
  });
  const panelAttribution = vi.fn((_owner: boolean, actor: string) => ({
    actorKind: "human",
    attribution: { ...ATTR_FOR_OWNER.attribution, actorId: actor },
  }));
  const rctx = {
    req: {} as never,
    res: {} as never,
    peer: undefined,
    method: options.method,
    subpath: options.subpath,
    seg: options.subpath.split("/").filter(Boolean),
    sp: new URLSearchParams(),
    isOwner,
    deps: { prefix: "/superfish/api", engine, ctx: {}, outbox },
    engine,
    outbox,
    readJsonBodyOrReply,
    envelope: (ok: boolean, data: unknown, error: unknown) => ({
      ok,
      data,
      error,
      meta: { ts: "2026-12-29T08:00:00.000Z", durationMs: 0 },
    }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
      responses.push({ status, ok, data, error: error as Response["error"] });
    },
    denyOwnerRequired: () => {
      responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } });
    },
    requireOwner: () => {
      if (!isOwner) {
        responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } });
        return false;
      }
      return true;
    },
    respondDomain,
    actorFromBody: (body: Record<string, unknown>, owner: boolean) =>
      typeof body.actor === "string" && body.actor.length > 0 ? body.actor : owner ? "owner" : "viewer",
    panelAttribution,
  } as unknown as RouteContext;
  return {
    rctx,
    responses,
    getSetting,
    updateSettings,
    flush,
    readJsonBodyOrReply,
    respondDomain,
    panelAttribution,
    effects,
  };
}

async function dispatch(options: HarnessOptions) {
  const harness = makeHarness(options);
  const handled = await tryHandleThemeColorsRoutes(harness.rctx);
  return { handled, ...harness };
}

describe("R-48 theme colour routes — GET /settings/theme-colors", () => {
  it("without a stored value returns source default + pure pref + effective light/dark tokens", async () => {
    const r = await dispatch({ method: "GET", subpath: "/settings/theme-colors", setting: null });
    expect(r.handled).toBe(true);
    expect(r.getSetting).toHaveBeenCalledWith("theme_colors");
    expect(r.responses).toHaveLength(1);
    const res = r.responses[0]!;
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.error).toBeNull();
    expect(res.data).toEqual({
      source: "default",
      pref: DEFAULT_THEME_PALETTE,
      effective: effectiveOf(DEFAULT_THEME_PALETTE),
      updatedAt: null,
    });
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
  });

  it("GET does not require owner and resolves legacy saved presets to the brand default; explicit custom is preserved", async () => {
    // Real storage shape: getSetting returns only the stored ThemePalettePref
    // value_json; there is no row timestamp in that port.
    const stored = applyPreset("warm");
    const r = await dispatch({
      method: "GET",
      subpath: "/settings/theme-colors",
      isOwner: false,
      setting: stored,
    });
    expect(r.handled).toBe(true);
    expect(r.responses[0]!.status).toBe(200);
    const data = r.responses[0]!.data as {
      source: string;
      pref: ThemePalettePref;
      effective: ReturnType<typeof effectiveOf>;
      updatedAt: string | null;
    };
    expect(data.source).toBe("saved");
    // 旧 warm 不再生效：旧 KV 保留未改写，但读取结果回落当前晴海品牌默认。
    expect(data.pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(data.effective.light.bg).toBe("#f3f7ff");
    expect(data.effective.dark.bg).toBe("#0b1326");
    expect(data.effective.light.btnPrimaryBg).toBe("#0b63f6");
    expect(stored).toEqual(applyPreset("warm"));
    expect(data.updatedAt).toBeNull();

    // 显式自定义仍原样生效在品牌底上。
    const custom = setSlotOverride(applyPreset("pure"), "light", "bg", "#f0ede5");
    const customRun = await dispatch({
      method: "GET",
      subpath: "/settings/theme-colors",
      isOwner: false,
      setting: custom,
    });
    const customData = customRun.responses[0]!.data as typeof data;
    expect(customData.source).toBe("saved");
    expect(customData.pref.light).toEqual({ bg: "#f0ede5" });
    expect(customData.effective.light.bg).toBe("#f0ede5");
    expect(customData.effective.light.zones.warroom.accent).toBe("#0956d6");
  });

  it("GET read failure answers 503 THEME_COLORS_READ_FAILED, never fake defaults", async () => {
    const r = await dispatch({ method: "GET", subpath: "/settings/theme-colors", getSettingOk: false });
    expect(r.handled).toBe(true);
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]).toMatchObject({
      status: 503,
      ok: false,
      data: null,
      error: { code: "THEME_COLORS_READ_FAILED" },
    });
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
  });
});

describe("R-48 theme colour routes — POST /settings/theme-colors", () => {
  it("non-owner is rejected 403 before reading body, writing, or flushing", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/settings/theme-colors",
      isOwner: false,
      body: { ...applyPreset("pure"), actor: "owner" },
    });
    expect(r.handled).toBe(true);
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]).toMatchObject({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
    expect(r.readJsonBodyOrReply).not.toHaveBeenCalled();
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
  });

  it("invalid payload returns 400 INVALID_THEME_COLORS and writes nothing", async () => {
    const cases: Array<{ body: Record<string, unknown>; code: string }> = [
      { body: { ...applyPreset("pure"), preset: "warm", actor: "owner" }, code: "INVALID_THEME_COLORS" },
      { body: { ...applyPreset("pure"), unexpected: true, actor: "owner" }, code: "INVALID_THEME_COLORS" },
      { body: { ...applyPreset("pure"), preset: "custom", light: { ink: "#ffffff80" }, actor: "owner" }, code: "INVALID_THEME_COLORS" },
      { body: { ...applyPreset("pure"), preset: "custom", light: { nope: "#ffffff" }, actor: "owner" }, code: "INVALID_THEME_COLORS" },
      { body: { ...applyPreset("pure"), preset: "custom", paperGrain: 61, actor: "owner" }, code: "INVALID_THEME_COLORS" },
    ];
    for (const item of cases) {
      const r = await dispatch({ method: "POST", subpath: "/settings/theme-colors", body: item.body });
      expect(r.handled).toBe(true);
      expect(r.responses).toHaveLength(1);
      expect(r.responses[0]).toMatchObject({ status: 400, ok: false, data: null, error: { code: item.code } });
      expect(r.updateSettings).not.toHaveBeenCalled();
      expect(r.flush).not.toHaveBeenCalled();
      expect(r.respondDomain).not.toHaveBeenCalled();
    }
  });

  it("low contrast palettes return 200 saved, persist verbatim, and keep checkContrast non-blocking warnings", async () => {
    const lightLow = setSlotOverride(applyPreset("pure"), "light", "ink", "#ffffff");
    const darkLow = setSlotOverride(applyPreset("pure"), "dark", "border", "#333333");
    for (const pref of [lightLow, darkLow]) {
      const r = await dispatch({
        method: "POST",
        subpath: "/settings/theme-colors",
        body: { ...pref, actor: "owner" },
      });
      expect(r.handled).toBe(true);
      expect(r.responses).toHaveLength(1);
      expect(r.responses[0]!.status).toBe(200);
      expect(r.responses[0]!.ok).toBe(true);
      expect(r.responses[0]!.error).toBeNull();
      expect(r.updateSettings).toHaveBeenCalledTimes(1);
      expect(r.updateSettings.mock.calls[0]![0]).toBe("theme_colors");
      expect(r.updateSettings.mock.calls[0]![1]).toEqual(resolveThemePalette(pref));
      expect(r.updateSettings.mock.calls[0]![2]).toBe("owner");
      expect(r.flush).toHaveBeenCalledTimes(1);
      const data = r.responses[0]!.data as { saved: boolean; pref: ThemePalettePref; effective: ReturnType<typeof effectiveOf> };
      expect(data.saved).toBe(true);
      expect(data.effective).toEqual(effectiveOf(data.pref));
      expect(effectiveSlots(data.pref, "light").ink).toBe(effectiveSlots(pref, "light").ink);
      expect(effectiveSlots(data.pref, "dark").border).toBe(effectiveSlots(pref, "dark").border);
      expect(checkContrast(effectiveSlots(data.pref, pref === lightLow ? "light" : "dark"), pref === lightLow ? "light" : "dark").some((item) => item.status !== "pass")).toBe(true);
    }
    expect(lightLow.light.ink).toBe("#ffffff");
    expect(darkLow.dark.border).toBe("#333333");
  });

  it("valid palette (with actor attribution key) persists under theme_colors with four-slot attribution and flushes", async () => {
    const pref = setSlotOverride(applyPreset("warm"), "light", "bg", "#f0ede5");
    const r = await dispatch({
      method: "POST",
      subpath: "/settings/theme-colors",
      body: { ...pref, actor: "owner" },
    });
    expect(r.handled).toBe(true);
    expect(r.readJsonBodyOrReply).toHaveBeenCalledTimes(1);
    expect(r.updateSettings).toHaveBeenCalledTimes(1);
    const call = r.updateSettings.mock.calls[0] as unknown[];
    expect(call[0]).toBe("theme_colors");
    expect(call[1]).toEqual(pref);
    expect(call[2]).toBe("owner");
    expect(call[3]).toEqual({
      actorKind: "human",
      attribution: { ...ATTR_FOR_OWNER.attribution, actorId: "owner" },
    });
    expect(r.panelAttribution).toHaveBeenCalledWith(true, "owner");
    expect(r.flush).toHaveBeenCalledTimes(1);
    expect(r.flush).toHaveBeenCalledWith(r.effects);
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]).toEqual({
      status: 200,
      ok: true,
      data: { saved: true, pref, effective: effectiveOf(pref) },
      error: null,
    });
  });

  it("updateSettings failure goes through respondDomain and never flushes or reports saved", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/settings/theme-colors",
      body: { ...applyPreset("pure"), actor: "owner" },
      updateResult: { ok: false, code: "SETTINGS_UPDATE_FAILED", message: "写入设置失败", effects: [] },
    });
    expect(r.handled).toBe(true);
    expect(r.updateSettings).toHaveBeenCalledTimes(1);
    expect(r.respondDomain).toHaveBeenCalledTimes(1);
    expect(r.flush).not.toHaveBeenCalled();
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]).toMatchObject({
      status: 500,
      ok: false,
      error: { code: "SETTINGS_UPDATE_FAILED", message: "写入设置失败" },
    });
  });

  it("unreadable JSON body does not write", async () => {
    const r = await dispatch({ method: "POST", subpath: "/settings/theme-colors", body: null });
    expect(r.handled).toBe(true);
    expect(r.readJsonBodyOrReply).toHaveBeenCalledTimes(1);
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.responses).toHaveLength(0);
  });
});

describe("R-48 theme colour routes — POST /settings/theme-colors/reset", () => {
  it("reset light / dark / all computes resetMode and writes it back (never deletes the key)", async () => {
    let stored = applyPreset("warm");
    stored = setSlotOverride(stored, "light", "bg", "#f0ede5");
    stored = setSlotOverride(stored, "dark", "bg", "#11100f");
    for (const mode of ["light", "dark", "all"] as const) {
      const r = await dispatch({
        method: "POST",
        subpath: "/settings/theme-colors/reset",
        setting: stored,
        body: { mode, actor: "owner" },
      });
      expect(r.handled).toBe(true);
      expect(r.updateSettings).toHaveBeenCalledTimes(1);
      const call = r.updateSettings.mock.calls[0] as unknown[];
      expect(call[0]).toBe("theme_colors");
      const expected = resetMode(stored, mode);
      expect(call[1]).toEqual(expected);
      expect(call[2]).toBe("owner");
      expect(r.flush).toHaveBeenCalledTimes(1);
      expect(r.responses[0]).toEqual({
        status: 200,
        ok: true,
        data: { saved: true, pref: expected, effective: effectiveOf(expected) },
        error: null,
      });
    }
  });

  it("reset rejects an invalid mode with 400 and writes nothing", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/settings/theme-colors/reset",
      setting: applyPreset("pure"),
      body: { mode: "blue", actor: "owner" },
    });
    expect(r.handled).toBe(true);
    expect(r.responses[0]).toMatchObject({ status: 400, ok: false, error: { code: "INVALID_THEME_RESET_MODE" } });
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
  });

  it("reset is owner-gated and treats a missing stored value as the pure default", async () => {
    const denied = await dispatch({
      method: "POST",
      subpath: "/settings/theme-colors/reset",
      isOwner: false,
      body: { mode: "all", actor: "owner" },
    });
    expect(denied.responses[0]).toMatchObject({ status: 403, ok: false, error: { code: "OWNER_REQUIRED" } });
    expect(denied.updateSettings).not.toHaveBeenCalled();

    const empty = await dispatch({
      method: "POST",
      subpath: "/settings/theme-colors/reset",
      setting: null,
      body: { mode: "all", actor: "owner" },
    });
    expect(empty.updateSettings).toHaveBeenCalledTimes(1);
    expect((empty.updateSettings.mock.calls[0] as unknown[])[1]).toEqual(DEFAULT_THEME_PALETTE);
    expect(empty.responses[0]!.status).toBe(200);
  });

  it("reset read failure answers 503 before writing", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/settings/theme-colors/reset",
      getSettingOk: false,
      body: { mode: "all", actor: "owner" },
    });
    expect(r.responses[0]).toMatchObject({ status: 503, ok: false, error: { code: "THEME_COLORS_READ_FAILED" } });
    expect(r.updateSettings).not.toHaveBeenCalled();
  });
});

describe("R-48 theme colour routes — dispatch boundaries", () => {
  it("unrelated subpaths and methods are not intercepted", async () => {
    const cases: HarnessOptions[] = [
      { method: "GET", subpath: "/settings/overview" },
      { method: "POST", subpath: "/settings/prefs" },
      { method: "POST", subpath: "/settings/theme-colors/extra" },
      { method: "GET", subpath: "/settings/theme-colors/reset" },
      { method: "DELETE", subpath: "/settings/theme-colors" },
    ];
    for (const options of cases) {
      const r = await dispatch(options);
      expect(r.handled, `${options.method} ${options.subpath}`).toBe(false);
      expect(r.responses).toHaveLength(0);
      expect(r.updateSettings).not.toHaveBeenCalled();
    }
  });
});

describe("R-48 settings overview hydrates themeColors", () => {
  function makeOverviewHarness(
    themeSetting: { ok: boolean; data: Record<string, unknown> | null },
    readFailureMode: "throw" | "result" = "throw",
  ) {
    const responses: Response[] = [];
    const getSetting = vi.fn((key: string) => {
      if (key === "theme_colors") {
        if (themeSetting.ok === false) {
          if (readFailureMode === "throw") throw new Error("control db unavailable");
          return { ok: false, code: "SETTING_READ_FAILED", message: "设置读取失败", effects: [] };
        }
        return { ok: true, data: themeSetting.data, effects: [] };
      }
      if (key === "theme_mode") return { ok: true, data: { mode: "dark" }, effects: [] };
      return { ok: true, data: null, effects: [] };
    });
    const engine = {
      getSetting,
      listBudgets: vi.fn(() => ({ ok: true, data: [], effects: [] })),
      listDeciders: vi.fn(() => ({ ok: true, data: [], effects: [] })),
      listExecutors: vi.fn(() => ({ ok: true, data: [], effects: [] })),
      listPolicies: vi.fn(() => ({ ok: true, data: [], effects: [] })),
      listAudits: vi.fn(() => ({ ok: true, data: [], effects: [] })),
      listBackups: vi.fn(() => ({ ok: true, data: [], effects: [] })),
    };
    const rctx = {
      req: {} as never,
      res: {} as never,
      peer: undefined,
      method: "GET",
      subpath: "/settings/overview",
      seg: ["settings", "overview"],
      sp: new URLSearchParams(),
      isOwner: true,
      deps: { prefix: "/superfish/api", engine, ctx: {}, outbox: { flush: vi.fn() } },
      engine,
      sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
        responses.push({ status, ok, data, error: error as Response["error"] });
      },
    } as unknown as RouteContext;
    return { rctx, responses, getSetting };
  }

  it("keeps original prefs semantics and adds themeColors default / saved", async () => {
    const first = makeOverviewHarness({ ok: true, data: null });
    await tryHandleSettingsExecutorsRoutes(first.rctx);
    const firstData = first.responses[0]!.data as {
      prefs: {
        quietMode: boolean;
        autoAnswerQuestions: boolean;
        themeMode: string;
        themeColors: { source: string; pref: ThemePalettePref };
      };
    };
    expect(firstData.prefs.themeMode).toBe("dark");
    expect(firstData.prefs.quietMode).toBe(false);
    expect(firstData.prefs.autoAnswerQuestions).toBe(false);
    expect(firstData.prefs.themeColors.source).toBe("default");
    expect(firstData.prefs.themeColors.pref).toEqual(DEFAULT_THEME_PALETTE);

    const warm = applyPreset("warm");
    const second = makeOverviewHarness({ ok: true, data: warm });
    await tryHandleSettingsExecutorsRoutes(second.rctx);
    const secondData = second.responses[0]!.data as typeof firstData;
    // 旧 warm 预设退役：overview 仍标记 saved，但 pref/effective 已回落晴海品牌默认。
    expect(secondData.prefs.themeColors.source).toBe("saved");
    expect(secondData.prefs.themeColors.pref).toEqual(DEFAULT_THEME_PALETTE);

    const custom = setSlotOverride(applyPreset("pure"), "light", "bg", "#f0ede5");
    const third = makeOverviewHarness({ ok: true, data: custom });
    await tryHandleSettingsExecutorsRoutes(third.rctx);
    const thirdData = third.responses[0]!.data as typeof firstData;
    expect(thirdData.prefs.themeColors.source).toBe("saved");
    expect((thirdData.prefs.themeColors.pref as ThemePalettePref).light).toEqual({ bg: "#f0ede5" });
  });

  it("theme_colors read failure yields source unavailable without breaking the overview", async () => {
    for (const readFailureMode of ["throw", "result"] as const) {
      const h = makeOverviewHarness({ ok: false, data: null }, readFailureMode);
      await tryHandleSettingsExecutorsRoutes(h.rctx);
      expect(h.responses[0]!.status, readFailureMode).toBe(200);
      expect(h.responses[0]!.ok, readFailureMode).toBe(true);
      const data = h.responses[0]!.data as {
        prefs: { themeMode: string; themeColors: { source: string; pref: ThemePalettePref } };
        executors: unknown[];
      };
      expect(data.prefs.themeMode, readFailureMode).toBe("dark");
      expect(data.prefs.themeColors.source, readFailureMode).toBe("unavailable");
      expect(data.prefs.themeColors.pref, readFailureMode).toEqual(DEFAULT_THEME_PALETTE);
      expect(data.executors, readFailureMode).toEqual([]);
    }
  });
});
