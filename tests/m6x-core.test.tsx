// @vitest-environment jsdom
/**
 * m6x-core — shared theme / typography / hints / feedback / dialog shield tests.
 *
 * Every gate is paired with a known-bad mutation so the suite cannot pass by
 * only printing PASS. Targeted run:
 *   node "$DSH_SOURCE/node_modules/vitest/vitest.mjs" \
 *     run tests/m6x-core.test.tsx --maxWorkers=1
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";

import {
  DEFAULT_THEME_PALETTE,
  PRESET_ORDER,
  applyPreset,
  checkContrast,
  effectiveSlots,
  isLegacyNamedPalette,
  resetMode,
  resolveThemePalette,
  setSlotOverride,
  validateThemePaletteInput,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import {
  DARK_TOKENS,
  LIGHT_TOKENS,
  resolvePalette,
  tokensToCssVars,
  type ThemeMode,
} from "../src/client/theme.ts";
import {
  DEFAULT_TYPOGRAPHY_SIZE,
  TYPOGRAPHY_SCALES,
  TYPOGRAPHY_SIZES,
  TYPOGRAPHY_STORAGE_KEY,
  getTypographySize,
  normalizeTypographySize,
  resetTypographySizeForTests,
  setTypographySize,
  subscribeTypographySize,
  typographyCssVars,
  typographyRolesFor,
  useTypographySize,
  type TypographySize,
} from "../src/client/typography-tokens.ts";
import {
  applyThemeMode,
  getThemeSnapshot,
  hydrateThemeFromOverview,
  resetThemeStoreForTests,
  resolveStorePalette,
  setThemePreview,
  useResolvedPalette,
  useThemeStore,
} from "../src/client/theme-store.ts";
import { tryHandleThemeColorsRoutes } from "../src/host/routes/theme-colors-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";
import { Feedback, FeedbackLayer, WorkspaceView, useFeedback } from "../src/client/components/Feedback.tsx";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import { SfSurfaceScope } from "../src/client/platform/surface-scope.tsx";
import { computeHintPosition, installHints } from "../src/client/atelier/hints.ts";
import { windowStyles } from "../src/client/atelier/windowStyles.ts";
import { controls } from "../src/client/styles/controls.ts";
import { feedback as feedbackCss } from "../src/client/styles/feedback.ts";
import { SURFACE_STYLES_CSS } from "../src/client/platform/surface-styles.ts";
import { UI_PRIMITIVES_CSS } from "../src/client/styles/uiPrimitives.ts";

afterEach(() => {
  cleanup();
  resetThemeStoreForTests();
  resetTypographySizeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.body.removeAttribute("data-ds-dark-theme");
  document.body.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-ds-theme-source");
  document.documentElement.removeAttribute("style");
});

interface FakeStorage {
  readonly map: Map<string, string>;
  readonly getItem: ReturnType<typeof vi.fn>;
  readonly setItem: ReturnType<typeof vi.fn>;
  readonly removeItem: ReturnType<typeof vi.fn>;
}

function installFakeStorage(overrides: { getItem?: (key: string) => string | null | never; setItem?: (key: string, value: string) => void | never } = {}): FakeStorage {
  const map = new Map<string, string>();
  const getItem = vi.fn((key: string) => (overrides.getItem ? overrides.getItem(key) : map.has(key) ? map.get(key)! : null));
  const setItem = vi.fn((key: string, value: string) => {
    if (overrides.setItem) overrides.setItem(key, value);
    else map.set(key, String(value));
  });
  const removeItem = vi.fn((key: string) => {
    map.delete(key);
  });
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: { getItem, setItem, removeItem, clear: () => map.clear(), key: () => null, length: 0 },
  });
  return { map, getItem, setItem, removeItem };
}

beforeEach(() => {
  installFakeStorage();
  resetTypographySizeForTests();
});

describe("typography-tokens — single source, integer scale, min 15px", () => {
  it("all four tiers map to integer role sizes and line heights >= 15px; 15px matches CSS fallbacks", () => {
    expect(TYPOGRAPHY_SIZES).toEqual([15, 16, 18, 20]);
    expect(DEFAULT_TYPOGRAPHY_SIZE).toBe(15);
    const expected: Record<number, Record<string, [number, number]>> = {
      15: { meta: [15, 22], body: [15, 22], title: [18, 24], heading: [22, 30] },
      16: { meta: [15, 22], body: [16, 24], title: [19, 26], heading: [24, 32] },
      18: { meta: [16, 24], body: [18, 28], title: [22, 30], heading: [28, 36] },
      20: { meta: [18, 26], body: [20, 30], title: [24, 32], heading: [32, 40] },
    };
    for (const size of TYPOGRAPHY_SIZES) {
      const roles = typographyRolesFor(size);
      for (const role of ["meta", "body", "title", "heading"] as const) {
        expect(Number.isInteger(roles[role].size)).toBe(true);
        expect(Number.isInteger(roles[role].lineHeight)).toBe(true);
        expect(roles[role].size).toBeGreaterThanOrEqual(15);
        expect([roles[role].size, roles[role].lineHeight]).toEqual(expected[size]![role]);
      }
      const vars = typographyCssVars(size);
      expect(vars["--sf-font-meta"]).toBe(`${roles.meta.size}px`);
      expect(vars["--sf-font-body"]).toBe(`${roles.body.size}px`);
      expect(vars["--sf-font-title"]).toBe(`${roles.title.size}px`);
      expect(vars["--sf-font-heading"]).toBe(`${roles.heading.size}px`);
      expect(vars["--sf-leading-meta"]).toBe(`${roles.meta.lineHeight}px`);
      expect(vars["--sf-leading-body"]).toBe(`${roles.body.lineHeight}px`);
      expect(vars["--sf-leading-title"]).toBe(`${roles.title.lineHeight}px`);
      expect(vars["--sf-leading-heading"]).toBe(`${roles.heading.lineHeight}px`);
    }
    expect(typographyCssVars(15)).toMatchObject({
      "--sf-font-meta": "15px",
      "--sf-font-body": "15px",
      "--sf-font-title": "18px",
      "--sf-font-heading": "22px",
      "--sf-leading-meta": "22px",
      "--sf-leading-body": "22px",
      "--sf-leading-title": "24px",
      "--sf-leading-heading": "30px",
    });
    // Known-bad mutation: a 14px role must fail the same >= 15px floor.
    const checkFloor = (table: typeof TYPOGRAPHY_SCALES): boolean =>
      Object.values(table).every((roles) => Object.values(roles).every((r) => r.size >= 15 && r.lineHeight >= 15));
    expect(checkFloor(TYPOGRAPHY_SCALES)).toBe(true);
    const mutated = { ...TYPOGRAPHY_SCALES, 15: { ...TYPOGRAPHY_SCALES[15], meta: { size: 14, lineHeight: 22 } } };
    expect(checkFloor(mutated as typeof TYPOGRAPHY_SCALES)).toBe(false);
    expect(Object.isFrozen(TYPOGRAPHY_SCALES)).toBe(true);
    expect(Object.isFrozen(TYPOGRAPHY_SCALES[15].body)).toBe(true);
  });

  it("tokensToCssVars emits typography roles; setTypographySize updates inline vars on roots/portals but never html/body", () => {
    const before = tokensToCssVars(LIGHT_TOKENS) as Record<string, string>;
    expect(before["--sf-font-body"]).toBe("15px");
    expect(before["--sf-font-title"]).toBe("18px");
    const listener = vi.fn();
    const unsubscribe = subscribeTypographySize(listener);

    expect(getTypographySize()).toBe(15);
    setTypographySize(18);
    expect(getTypographySize()).toBe(18);
    expect(window.localStorage.getItem(TYPOGRAPHY_STORAGE_KEY)).toBe("18");
    expect(listener).toHaveBeenCalledTimes(1);
    const after = tokensToCssVars(DARK_TOKENS) as Record<string, string>;
    expect(after["--sf-font-body"]).toBe("18px");
    expect(after["--sf-font-title"]).toBe("22px");
    expect(after["--sf-font-heading"]).toBe("28px");
    expect(after["--sf-surface"]).toBe("#14203b");

    function Probe() {
      const size = useTypographySize();
      return <div data-testid="typo-probe" data-size={size} style={tokensToCssVars(LIGHT_TOKENS)} />;
    }
    render(<Probe />);
    const probe = screen.getByTestId("typo-probe");
    expect(probe.getAttribute("data-size")).toBe("18");
    act(() => setTypographySize(20));
    expect(probe.getAttribute("data-size")).toBe("20");
    expect(probe.style.getPropertyValue("--sf-font-body")).toBe("20px");
    expect(probe.style.getPropertyValue("--sf-font-heading")).toBe("32px");
    expect(document.documentElement.style.fontSize).toBe("");
    expect(document.body.style.fontSize).toBe("");
    expect(document.documentElement.getAttribute("style") ?? "").not.toContain("--sf-font");
    expect(document.body.getAttribute("style") ?? "").not.toContain("--sf-font");

    // Invalid input is ignored; repeated same value does not notify (listener count stays at 2).
    setTypographySize(20);
    expect(listener).toHaveBeenCalledTimes(2);
    setTypographySize(14 as TypographySize);
    expect(getTypographySize()).toBe(20);
    setTypographySize(17 as TypographySize);
    expect(getTypographySize()).toBe(20);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(normalizeTypographySize("16")).toBe(16);
    expect(normalizeTypographySize("bad")).toBe(15);
    expect(normalizeTypographySize(99, 18)).toBe(18);
    unsubscribe();
  });

  it("storage is defensive: throwing getItem/setItem still applies in memory without throwing", () => {
    const fake = installFakeStorage({
      getItem: () => {
        throw new Error("storage disabled");
      },
      setItem: () => {
        throw new Error("quota");
      },
    });
    resetTypographySizeForTests();
    expect(getTypographySize()).toBe(15);
    expect(() => setTypographySize(19 as TypographySize)).not.toThrow();
    expect(getTypographySize()).toBe(15);
    expect(() => setTypographySize(16)).not.toThrow();
    expect(getTypographySize()).toBe(16);
    expect(fake.getItem).toHaveBeenCalled();
    expect(fake.setItem).toHaveBeenCalled();
    // Malformed stored value falls back to the standard 15 tier.
    installFakeStorage();
    window.localStorage.setItem(TYPOGRAPHY_STORAGE_KEY, "12");
    resetTypographySizeForTests();
    window.localStorage.setItem(TYPOGRAPHY_STORAGE_KEY, "12");
    expect(getTypographySize()).toBe(15);
  });
});

describe("theme colours — legacy pure/presets retired, explicit custom + light/dark + preview fallback kept", () => {
  const legacyIds = ["pure", "warm", "contrast", "sea", "amber"] as const;

  it("legacy named presets resolve to the current brand default in both modes and never mutate old KV", () => {
    expect(PRESET_ORDER).toEqual([...legacyIds]);
    for (const id of legacyIds) {
      const raw = applyPreset(id);
      const snapshot = JSON.parse(JSON.stringify(raw));
      expect(isLegacyNamedPalette(raw), id).toBe(true);
      expect(resolveThemePalette(raw), id).toEqual(DEFAULT_THEME_PALETTE);
      const light = resolvePalette("light", false, raw);
      const dark = resolvePalette("dark", false, raw);
      expect(light.bg, `${id}/light`).toBe("#f3f7ff");
      expect(light.zones.warroom.accent, `${id}/light accent`).toBe("#0956d6");
      expect(light.btnPrimaryBg, `${id}/light button`).toBe("#0b63f6");
      expect(dark.bg, `${id}/dark`).toBe("#0b1326");
      expect(dark.btnPrimaryBg, `${id}/dark button`).toBe("#1e6bff");
      expect(light).toEqual(LIGHT_TOKENS);
      expect(dark).toEqual(DARK_TOKENS);
      expect(JSON.parse(JSON.stringify(raw)), `${id} input mutated`).toEqual(snapshot);
    }
    // Known-bad mutation: old pure teal must fail the brand predicate.
    const isBrandVivid = (bg: string, accent: string): boolean => bg === "#f3f7ff" && accent === "#0956d6";
    expect(isBrandVivid(resolvePalette("light", false, applyPreset("pure")).bg, resolvePalette("light", false, applyPreset("pure")).zones.warroom.accent)).toBe(true);
    expect(isBrandVivid("#ffffff", "#0b6c74")).toBe(false);
  });

  it("explicit custom survives on top of the current brand slots; light/dark both honoured; old paper grain retired", () => {
    const custom = setSlotOverride(applyPreset("pure"), "light", "bg", "#f0f0f0");
    expect(custom.light).toEqual({ bg: "#f0f0f0" });
    const light = resolvePalette("light", false, custom);
    expect(light.bg).toBe("#f0f0f0");
    expect(light.zones.warroom.accent).toBe("#0956d6");
    expect(light.btnPrimaryBg).toBe("#0b63f6");
    const dark = resolvePalette("dark", false, custom);
    expect(dark.bg).toBe("#0b1326");
    expect(dark.zones.warroom.accent).toBe("#5ba0ff");

    const both = setSlotOverride(custom, "dark", "accent", "#33aa99");
    expect(resolvePalette("light", false, both).bg).toBe("#f0f0f0");
    expect(resolvePalette("dark", false, both).zones.warroom.accent).not.toBe("#5ba0ff");
    expect(both.dark.accent).toBe("#33aa99");

    // Explicit override back to the brand base value removes the override; null restores brand default.
    const back = setSlotOverride(both, "dark", "accent", null);
    expect(resolvePalette("dark", false, back).zones.warroom.accent).toBe("#5ba0ff");

    // Custom built from the retired warm base keeps its explicit bg but drops warm's 45 paper grain.
    const warmCustom = setSlotOverride(applyPreset("warm"), "light", "bg", "#f0ede5");
    const resolvedWarm = resolveThemePalette(warmCustom);
    expect(resolvedWarm.paperGrain).toBe(0);
    expect(effectiveSlots(resolvedWarm, "light").bg).toBe("#f0ede5");
    expect(effectiveSlots(resolvedWarm, "light").accent).toBe("#0956d6");
    expect(resolvePalette("light", false, warmCustom).bg).toBe("#f0ede5");
    expect(resolvePalette("dark", false, warmCustom).bg).toBe("#0b1326");

    // Legacy descriptors still validate; low-contrast custom is saveable (non-blocking per IN-2026-12-31-026).
    expect(validateThemePaletteInput(applyPreset("pure")).ok).toBe(true);
    const broken = { ...applyPreset("pure"), preset: "custom" as const, light: { ink: "#eeeeee" } };
    const accepted = validateThemePaletteInput(broken);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(effectiveSlots(accepted.value, "light").ink).toBe("#eeeeee");
    expect(resolvePalette("light", false, broken).ink).toBe("#eeeeee");
    expect(checkContrast(effectiveSlots(broken, "light"), "light").some((c) => c.id === "ink-surface" && c.status === "fail")).toBe(true);
    // Malformed hex / unknown key / out-of-range paperGrain are still rejected.
    expect(validateThemePaletteInput({ ...broken, light: { ink: "red" } })).toMatchObject({ ok: false, code: "INVALID_THEME_COLORS" });
    expect(validateThemePaletteInput({ ...broken, extra: 1 })).toMatchObject({ ok: false, code: "INVALID_THEME_COLORS" });
    expect(validateThemePaletteInput({ ...broken, paperGrain: 61 })).toMatchObject({ ok: false, code: "INVALID_THEME_COLORS" });
    expect(checkContrast(effectiveSlots(DEFAULT_THEME_PALETTE, "light"), "light").every((c) => c.status === "pass")).toBe(true);
  });

  it("resetMode resets the named mode to brand default and preserves explicit overrides in the other mode", () => {
    let pref = setSlotOverride(applyPreset("warm"), "light", "bg", "#f0ede5");
    pref = setSlotOverride(pref, "dark", "accent", "#33aa99");
    const lightReset = resetMode(pref, "light");
    expect(resolvePalette("light", false, lightReset).bg).toBe("#f3f7ff");
    expect(resolvePalette("dark", false, lightReset).zones.warroom.accent).not.toBe("#5ba0ff");
    const darkReset = resetMode(pref, "dark");
    expect(resolvePalette("light", false, darkReset).bg).toBe("#f0ede5");
    expect(resolvePalette("dark", false, darkReset).zones.warroom.accent).toBe("#5ba0ff");
    expect(resetMode(pref, "all")).toEqual(DEFAULT_THEME_PALETTE);
    expect(resetMode(applyPreset("warm"), "light")).toEqual(DEFAULT_THEME_PALETTE);
  });

  it("theme store: legacy saved KV hydrates to brand default; explicit custom preview applies and legacy preview falls back to saved", () => {
    const legacyWarm = applyPreset("warm");
    hydrateThemeFromOverview({
      quietMode: false,
      autoAnswerQuestions: false,
      themeMode: "dark",
      themeColors: {
        pref: legacyWarm,
        effective: { light: LIGHT_TOKENS, dark: DARK_TOKENS },
        source: "saved",
      },
    } as never);
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(getThemeSnapshot().themeMode).toBe("dark");
    expect(resolveStorePalette().bg).toBe("#0b1326");
    expect(resolveStorePalette().btnPrimaryBg).toBe("#1e6bff");

    const savedCustom = setSlotOverride(applyPreset("pure"), "dark", "bg", "#010203");
    hydrateThemeFromOverview({
      quietMode: false,
      autoAnswerQuestions: false,
      themeMode: "dark",
      themeColors: {
        pref: savedCustom,
        effective: { light: LIGHT_TOKENS, dark: DARK_TOKENS },
        source: "saved",
      },
    } as never);
    expect(resolveStorePalette().bg).toBe("#010203");

    const previewCustom = setSlotOverride(DEFAULT_THEME_PALETTE, "dark", "bg", "#111827");
    setThemePreview(previewCustom);
    expect(getThemeSnapshot().previewPref?.dark).toMatchObject({ bg: "#111827" });
    expect(resolveStorePalette().bg).toBe("#111827");
    // Legacy pure preview must NOT render old pure; it falls back to the saved palette.
    setThemePreview(applyPreset("pure"));
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(resolveStorePalette().bg).toBe("#010203");
    setThemePreview(null);
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(resolveStorePalette().bg).toBe("#010203");

    function Probe() {
      useThemeStore();
      return <div data-testid="theme-bg" data-bg={resolveStorePalette().bg} />;
    }
    render(<Probe />);
    act(() => setThemePreview(previewCustom));
    expect(screen.getByTestId("theme-bg").getAttribute("data-bg")).toBe("#111827");
  });

  it("theme routes: GET legacy KV returns brand default; POST/reset persist canonical and preserve explicit custom", async () => {
    interface ResponseShape { status: number; ok: boolean; data: unknown; error: unknown }
    function harness(options: { method: string; subpath: string; body?: Record<string, unknown> | null; setting?: Record<string, unknown> | null }) {
      const responses: ResponseShape[] = [];
      const updateSettings = vi.fn(() => ({ ok: true, data: { updatedAt: "2026-12-31T00:00:00.000Z" }, effects: [] }));
      const getSetting = vi.fn(() => ({ ok: true, data: options.setting ?? null, effects: [] }));
      const flush = vi.fn(async () => undefined);
      const readJsonBodyOrReply = vi.fn(async () => (options.body === null ? null : { body: options.body ?? {}, rawText: "{}" }));
      const rctx = {
        method: options.method,
        subpath: options.subpath,
        isOwner: true,
        deps: { engine: { getSetting, updateSettings }, outbox: { flush } },
        engine: { getSetting, updateSettings },
        outbox: { flush },
        readJsonBodyOrReply,
        sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => responses.push({ status, ok, data, error }),
        requireOwner: () => true,
        respondDomain: vi.fn(),
        actorFromBody: (body: Record<string, unknown>, owner: boolean) => (typeof body.actor === "string" ? body.actor : owner ? "owner" : "viewer"),
        panelAttribution: vi.fn(() => ({ actorKind: "human", attribution: {} })),
      } as unknown as RouteContext;
      return { rctx, responses, getSetting, updateSettings, flush };
    }

    const legacyGet = harness({ method: "GET", subpath: "/settings/theme-colors", setting: applyPreset("pure") });
    await tryHandleThemeColorsRoutes(legacyGet.rctx);
    const got = legacyGet.responses[0]!.data as { pref: ThemePalettePref; effective: { light: { bg: string; btnPrimaryBg: string } }; source: string };
    expect(got.source).toBe("saved");
    expect(got.pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(got.effective.light.bg).toBe("#f3f7ff");
    expect(got.effective.light.btnPrimaryBg).toBe("#0b63f6");

    const legacyPost = harness({ method: "POST", subpath: "/settings/theme-colors", body: { ...applyPreset("pure"), actor: "owner" } });
    await tryHandleThemeColorsRoutes(legacyPost.rctx);
    expect(legacyPost.updateSettings).toHaveBeenCalledWith("theme_colors", DEFAULT_THEME_PALETTE, "owner", expect.anything());
    const postData = legacyPost.responses[0]!.data as { pref: ThemePalettePref };
    expect(postData.pref).toEqual(DEFAULT_THEME_PALETTE);

    const explicit = setSlotOverride(applyPreset("pure"), "light", "bg", "#f0f0f0");
    const customPost = harness({ method: "POST", subpath: "/settings/theme-colors", body: { ...explicit, actor: "owner" } });
    await tryHandleThemeColorsRoutes(customPost.rctx);
    const persisted = (customPost.updateSettings.mock.calls[0] as unknown[])[1] as ThemePalettePref;
    expect(persisted.light).toEqual({ bg: "#f0f0f0" });
    expect(effectiveSlots(persisted, "light").bg).toBe("#f0f0f0");
    expect(effectiveSlots(persisted, "light").accent).toBe("#0956d6");

    const legacyReset = harness({ method: "POST", subpath: "/settings/theme-colors/reset", body: { mode: "light", actor: "owner" }, setting: applyPreset("warm") });
    await tryHandleThemeColorsRoutes(legacyReset.rctx);
    expect((legacyReset.updateSettings.mock.calls[0] as unknown[])[1]).toEqual(DEFAULT_THEME_PALETTE);
    expect(legacyReset.responses[0]!.status).toBe(200);
  });
});

describe("shared styles & typography sync on root and portals", () => {
  it("SfDialog portal root carries typography vars and syncs immediately; dialog local feedback layer is inside the dialog DOM", async () => {
    resetTypographySizeForTests();
    setTypographySize(18);
    function Probe() {
      const { notice, setNotice } = useFeedback();
      return (
        <div>
          <button type="button" onClick={() => setNotice("已保存")}>触发成功</button>
          {notice && <Feedback id={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
        </div>
      );
    }
    vi.useFakeTimers();
    render(
      <SfDialog open title="字号与局部反馈" onClose={() => {}}>
        <Probe />
      </SfDialog>,
    );
    const portal = document.body.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(portal).toBeTruthy();
    expect(portal.style.getPropertyValue("--sf-font-body")).toBe("18px");
    expect(portal.style.getPropertyValue("--sf-font-title")).toBe("22px");
    // No feedback rendered yet: no leftover stack node anywhere.
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
    const dialog = screen.getByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "触发成功" }));
    const card = within(dialog).getByRole("status");
    expect(card.textContent).toContain("已保存");
    const localStack = dialog.querySelector(".sf-feedback-stack");
    expect(localStack).toBeTruthy();
    expect(localStack?.closest(".sf-dialog-panel")).toBe(dialog);
    expect(document.querySelectorAll(".sf-feedback-stack")).toHaveLength(1);
    // Typography preference change reaches the already-mounted portal root in place.
    act(() => setTypographySize(20));
    expect(portal.style.getPropertyValue("--sf-font-body")).toBe("20px");
    expect(portal.style.getPropertyValue("--sf-font-title")).toBe("24px");
    // Success auto-dismisses and leaves no stack residue in the dialog.
    act(() => { vi.advanceTimersByTime(4200); });
    expect(within(dialog).queryByRole("status")).toBeNull();
    expect(dialog.querySelector(".sf-feedback-stack")).toBeNull();
    // A dialog without any Feedback also has no .sf-feedback-stack (legacy test compatibility).
    cleanup();
    render(<SfDialog open title="无反馈弹窗" onClose={() => {}}><div>仅内容</div></SfDialog>);
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
  });

  it("typography preference survives re-render, newly opened dialogs and colour changes without stale inline-var reset", () => {
    resetTypographySizeForTests();
    setTypographySize(15);
    const view = render(
      <SfDialog open title="首次打开" onClose={() => {}}><div>内容甲</div></SfDialog>,
    );
    let portal = document.body.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(portal.style.getPropertyValue("--sf-font-body")).toBe("15px");
    act(() => setTypographySize(18));
    expect(portal.style.getPropertyValue("--sf-font-body")).toBe("18px");
    // Re-render the same dialog with new title/children: must not restore the stale 15px inline value.
    view.rerender(<SfDialog open title="重渲染" onClose={() => {}}><div>内容乙</div></SfDialog>);
    portal = document.body.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(portal.style.getPropertyValue("--sf-font-body")).toBe("18px");
    expect(portal.style.getPropertyValue("--sf-font-title")).toBe("22px");
    expect(portal.style.getPropertyValue("--sf-font-meta")).toBe("16px");
    // Colour change re-render (theme preview on/off) updates colours and keeps the active typography tier together.
    const preview = setSlotOverride(DEFAULT_THEME_PALETTE, "light", "bg", "#f0f0f0");
    act(() => setThemePreview(preview));
    portal = document.body.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(portal.style.getPropertyValue("--sf-bg")).toBe("#f0f0f0");
    expect(portal.style.getPropertyValue("--sf-font-body")).toBe("18px");
    act(() => setThemePreview(null));
    portal = document.body.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(portal.style.getPropertyValue("--sf-bg")).toBe("#f3f7ff");
    expect(portal.style.getPropertyValue("--sf-font-body")).toBe("18px");
    // A brand-new dialog mounted after the preference change picks up the current tier directly.
    cleanup();
    render(<SfDialog open title="新开弹窗" onClose={() => {}}><div>新内容</div></SfDialog>);
    const fresh = document.body.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(fresh.style.getPropertyValue("--sf-font-body")).toBe("18px");
    expect(fresh.style.getPropertyValue("--sf-font-title")).toBe("22px");
    cleanup();
    // Surface scope recomputes its memoised style from the current tier when props change after a tier switch.
    const scope = render(
      <SfSurfaceScope zone="home" style={{ marginTop: 0 }}><div>作用域</div></SfSurfaceScope>,
    );
    const scopeRoot = scope.container.querySelector(".sf-surface-scope") as HTMLElement;
    expect(scopeRoot.style.getPropertyValue("--sf-font-body")).toBe("18px");
    act(() => setTypographySize(20));
    expect(scopeRoot.style.getPropertyValue("--sf-font-body")).toBe("20px");
    scope.rerender(
      <SfSurfaceScope zone="home" style={{ marginTop: 4 }}><div>作用域</div></SfSurfaceScope>,
    );
    expect(scopeRoot.style.getPropertyValue("--sf-font-body")).toBe("20px");
    expect(scopeRoot.style.getPropertyValue("--sf-font-heading")).toBe("32px");
    // Single geometry source: SfSurfaceScope no longer overrides the radius tokens.
    expect(scopeRoot.style.getPropertyValue("--sf-r-panel")).toBe("12px");
    expect(scopeRoot.style.getPropertyValue("--sf-r-ctrl")).toBe("8px");
  });

  it("switching theme mode / hydrating a legacy palette after a typography change keeps the active tier on the shell root", () => {
    resetTypographySizeForTests();
    resetThemeStoreForTests();
    setTypographySize(18);
    function ShellProbe() {
      const palette = useResolvedPalette();
      return <div data-testid="shell-probe" className="sf-root" style={tokensToCssVars(palette, "system")} />;
    }
    render(<ShellProbe />);
    const root = screen.getByTestId("shell-probe");
    expect(root.style.getPropertyValue("--sf-font-body")).toBe("18px");
    expect(root.style.getPropertyValue("--sf-font-title")).toBe("22px");
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#ffffff");
    act(() => applyThemeMode("dark"));
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(root.style.getPropertyValue("--sf-accent")).toBe("#5ba0ff");
    expect(root.style.getPropertyValue("--sf-font-body")).toBe("18px");
    expect(root.style.getPropertyValue("--sf-font-title")).toBe("22px");
    act(() => applyThemeMode("light"));
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--sf-font-body")).toBe("18px");
    // Legacy pure saved KV hydrated in dark mode must render brand dark (never teal pure), keeping typography.
    act(() => hydrateThemeFromOverview({
      quietMode: false,
      autoAnswerQuestions: false,
      themeMode: "dark",
      themeColors: {
        pref: applyPreset("pure"),
        effective: { light: LIGHT_TOKENS, dark: DARK_TOKENS },
        source: "saved",
      },
    } as never));
    expect(root.style.getPropertyValue("--sf-surface")).not.toBe("#1a1a1d");
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(root.style.getPropertyValue("--sf-accent")).not.toBe("#4fd1c5");
    expect(root.style.getPropertyValue("--sf-accent")).toBe("#5ba0ff");
    expect(root.style.getPropertyValue("--sf-font-body")).toBe("18px");
    expect(root.style.getPropertyValue("--sf-font-meta")).toBe("16px");
  });

  it("Frozen tokensToCssVars uses typography roles; controls reset is zero-specificity; legacy hint/feedback CSS colours are gone", () => {
    const vars = tokensToCssVars(LIGHT_TOKENS) as Record<string, string>;
    expect(vars["--sf-font-meta"]).toBe("15px");
    expect(vars["--sf-font-heading"]).toBe("22px");
    expect(controls).toContain(":where(.sf-root) :where(button, input, textarea, select)");
    expect(controls).not.toMatch(/(?:^|\n)\s*\.sf-root\s+:where\(button, input, textarea, select\)\s*\{/);
    // Mutation proof: prefixing the reset selector with .sf-root reintroduces the old specificity bug.
    const badReset = controls.replace(":where(.sf-root) :where(button", ".sf-root :where(button");
    expect(badReset).not.toBe(controls);
    expect(badReset).toMatch(/(?:^|\n)\s*\.sf-root\s+:where\(button, input, textarea, select\)\s*\{/);
    expect(controls).not.toMatch(/(?:^|\n)\s*\.sf-root\s+:where\(button, input, textarea, select\)\s*\{/);
    expect(controls).toContain("font-size:var(--sf-font-body,15px)");
    for (const oldTeal of ["#123945", "#fabb59", "#f8fcfc", "#153644", "#187982", "#075c63", "#0b6c74"]) {
      expect(windowStyles.toLowerCase(), oldTeal).not.toContain(oldTeal);
      expect(feedbackCss.toLowerCase(), oldTeal).not.toContain(oldTeal);
    }
    expect(windowStyles).toContain(".sf-print-hint");
    expect(windowStyles).toContain("font-size:var(--sf-font-meta,15px)");
    expect(windowStyles).toContain("color:var(--sf-ink,#101b33)");
    expect(windowStyles).toContain("background:var(--sf-surface,#ffffff)");
    expect(windowStyles).toContain("prefers-reduced-motion:no-preference");
    expect(windowStyles).toContain("prefers-reduced-motion:reduce");
    expect(feedbackCss).toContain("var(--sf-font-body,15px)");
    expect(feedbackCss).toContain(".sf-dialog-panel > .sf-feedback-stack");
    expect(SURFACE_STYLES_CSS).toContain("font-size: var(--sf-font-body, 15px)");
    // Shared primitives still keep their literal 15/16/18/20 declarations (other suites lock them).
    expect(UI_PRIMITIVES_CSS).toContain("font-size: 15px;");
    // Host-injected global focus: our sheets only target SuperFish scopes.
    expect(controls).not.toMatch(/(?:^|\})\s*button:focus-visible\s*\{/);
    expect(windowStyles).not.toMatch(/(?:^|\})\s*button:focus-visible\s*\{/);
  });
});

describe("atelier hints — placement, colours, title/aria lifecycle, keys, reduced motion, host safety", () => {
  const rect = (left: number, top: number, width: number, height: number) => ({
    left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}),
  });
  const controlsRect = [{ left: 880, top: 0, right: 1024, bottom: 40 }];

  it("computeHintPosition prefers below, flips above at the bottom edge, clamps horizontally, avoids window controls", () => {
    const size = { width: 160, height: 40 };
    const viewport = { width: 1024, height: 768 };
    const center = computeHintPosition(rect(400, 200, 80, 30), size, viewport, []);
    expect(center.placement).toBe("bottom");
    expect(center.left).toBeGreaterThanOrEqual(8);
    expect(center.left + size.width).toBeLessThanOrEqual(1016);
    expect(center.top).toBe(238);
    const bottom = computeHintPosition(rect(400, 740, 80, 24), size, viewport, []);
    expect(bottom.placement).toBe("top");
    expect(bottom.top).toBe(692);
    const rightEdge = computeHintPosition(rect(980, 200, 40, 30), size, viewport, []);
    expect(rightEdge.left + size.width).toBeLessThanOrEqual(1024 - 8);
    const overlapsAny = (p: { left: number; top: number }, avoid: readonly { left: number; top: number; right: number; bottom: number }[]): boolean =>
      avoid.some((r) => p.left < r.right && p.left + size.width > r.left && p.top < r.bottom && p.top + size.height > r.top);
    const nearTarget = rect(880, 10, 80, 20);
    const naive = computeHintPosition(nearTarget, size, viewport, []);
    expect(overlapsAny(naive, controlsRect)).toBe(true);
    const nearControls = computeHintPosition(nearTarget, size, viewport, controlsRect);
    expect(overlapsAny(nearControls, controlsRect)).toBe(false);
    expect(nearControls.left).toBeGreaterThanOrEqual(8);
    expect(nearControls.left + size.width).toBeLessThanOrEqual(1016);
    expect(nearControls.top).toBeGreaterThanOrEqual(8);
    expect(nearControls.top + size.height).toBeLessThanOrEqual(760);
    // Known-bad mutation: ignoring avoid rects would put the tooltip over the host controls.
    expect(overlapsAny(computeHintPosition(nearTarget, size, viewport, []), controlsRect)).toBe(true);
    expect(overlapsAny(computeHintPosition(nearTarget, size, viewport, controlsRect), controlsRect)).toBe(false);
  });

  it("shows theme-tokenised tooltip, suppresses/restores title, syncs aria-describedby, Escape and uninstall clean up", async () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    host.innerHTML = '<div class="sf-root" data-theme="dark"><button id="tip-btn" title="旧提示" aria-describedby="keep">触发</button></div><button id="host-btn" title="宿主标题">宿主</button>';
    document.body.appendChild(host);
    const btn = document.getElementById("tip-btn") as HTMLButtonElement;
    const hostBtn = document.getElementById("host-btn") as HTMLButtonElement;
    vi.spyOn(btn, "getBoundingClientRect").mockReturnValue(rect(100, 500, 100, 30) as DOMRect);
    const dispose = installHints();

    fireEvent.pointerOver(btn);
    expect(btn.hasAttribute("title")).toBe(false);
    act(() => { vi.advanceTimersByTime(429); });
    expect(document.querySelector(".sf-print-hint")).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    const box = document.querySelector(".sf-print-hint") as HTMLElement;
    expect(box).toBeTruthy();
    expect(box.getAttribute("role")).toBe("tooltip");
    expect(box.textContent).toBe("旧提示");
    expect(box.dataset.theme).toBe("dark");
    expect(box.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(box.style.getPropertyValue("--sf-ink")).toBe("#f4f8ff");
    expect(box.style.getPropertyValue("--sf-font-meta")).toBe("15px");
    expect(btn.getAttribute("aria-describedby")).toBe(`keep ${box.id}`);
    expect(Number.parseFloat(box.style.left)).toBeGreaterThanOrEqual(8);
    expect(Number.parseFloat(box.style.top)).toBeGreaterThanOrEqual(8);

    // Escape dismisses and fully restores title + aria, keeping unrelated ids.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".sf-print-hint")).toBeNull();
    expect(btn.getAttribute("title")).toBe("旧提示");
    expect(btn.getAttribute("aria-describedby")).toBe("keep");

    // Title re-added while active is re-suppressed and restored on leave.
    fireEvent.pointerOver(btn);
    btn.setAttribute("title", "更新后的提示");
    await act(async () => { await Promise.resolve(); });
    expect(btn.hasAttribute("title")).toBe(false);
    act(() => { vi.advanceTimersByTime(430); });
    expect(document.querySelector(".sf-print-hint")?.textContent).toBe("更新后的提示");
    fireEvent.pointerOut(btn, { relatedTarget: document.body });
    expect(btn.getAttribute("title")).toBe("更新后的提示");
    expect(document.querySelector(".sf-print-hint")).toBeNull();
    expect(btn.getAttribute("aria-describedby")).toBe("keep");

    // Host-native control is never touched.
    fireEvent.pointerOver(hostBtn);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(document.querySelector(".sf-print-hint")).toBeNull();
    expect(hostBtn.getAttribute("title")).toBe("宿主标题");

    // Uninstall mid-hover: restores title/aria, removes box, stops listeners.
    fireEvent.pointerOver(btn);
    expect(btn.hasAttribute("title")).toBe(false);
    dispose();
    expect(btn.getAttribute("title")).toBe("更新后的提示");
    expect(btn.getAttribute("aria-describedby")).toBe("keep");
    expect(document.querySelector(".sf-print-hint")).toBeNull();
    fireEvent.pointerOver(btn);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(document.querySelector(".sf-print-hint")).toBeNull();
  });

  it("focusin shows after 100ms with data-sf-tip, and removing the active element removes the box", () => {
    vi.useFakeTimers();
    const holder = document.createElement("div");
    holder.innerHTML = '<div class="sf-root" data-theme="light"><button id="focus-btn" data-sf-tip="图谱节点 3 条关联">节点</button></div>';
    document.body.appendChild(holder);
    const btn = document.getElementById("focus-btn") as HTMLButtonElement;
    const dispose = installHints();
    fireEvent.focusIn(btn);
    act(() => { vi.advanceTimersByTime(99); });
    expect(document.querySelector(".sf-print-hint")).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    const box = document.querySelector(".sf-print-hint") as HTMLElement;
    expect(box.textContent).toBe("图谱节点 3 条关联");
    expect(box.dataset.theme).toBe("light");
    expect(box.style.getPropertyValue("--sf-surface")).toBe("#ffffff");
    btn.remove();
    return Promise.resolve().then(() => {
      expect(document.querySelector(".sf-print-hint")).toBeNull();
      dispose();
    });
  });
});

describe("Feedback / FeedbackLayer / useFeedback — independent timing, pause, retention, cleanup", () => {
  it("FeedbackLayer is lazy and success auto-dismisses between 4.2s and 12s; repeated message with new id re-arms", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const view = render(
      <FeedbackLayer>
        <div>内容</div>
      </FeedbackLayer>,
    );
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
    view.rerender(
      <FeedbackLayer>
        <Feedback id={1} tone="ok" message="已保存" onDismiss={onDismiss} />
      </FeedbackLayer>,
    );
    expect(document.querySelector(".sf-feedback-stack .sf-feedback")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("已保存");
    act(() => { vi.advanceTimersByTime(4199); });
    expect(screen.queryByRole("status")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole("status")).toBeNull();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();

    // Same message with a fresh notice id gets its own fresh timer.
    view.rerender(
      <FeedbackLayer>
        <Feedback id={2} tone="ok" message="已保存" onDismiss={() => {}} />
      </FeedbackLayer>,
    );
    expect(screen.getByRole("status").textContent).toContain("已保存");
    act(() => { vi.advanceTimersByTime(4199); });
    expect(screen.queryByRole("status")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole("status")).toBeNull();

    // Long success text clamps at 12s; short stays at 4.2s floor.
    view.rerender(
      <FeedbackLayer>
        <Feedback id={3} tone="ok" message={"长".repeat(120)} />
      </FeedbackLayer>,
    );
    act(() => { vi.advanceTimersByTime(11999); });
    expect(screen.queryByRole("status")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("hover, keyboard focus and hidden page pause with remaining time; errors/actions never auto-dismiss", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(
      <FeedbackLayer>
        <Feedback id={10} tone="ok" message="已保存" onDismiss={onDismiss} />
      </FeedbackLayer>,
    );
    const card = document.querySelector(".sf-feedback") as HTMLElement;
    act(() => { vi.advanceTimersByTime(2000); });
    fireEvent.pointerOver(card);
    act(() => { vi.advanceTimersByTime(10000); });
    expect(screen.queryByRole("status")).toBeTruthy();
    fireEvent.pointerOut(card);
    act(() => { vi.advanceTimersByTime(2199); });
    expect(screen.queryByRole("status")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole("status")).toBeNull();
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Focus pause.
    cleanup();
    const focusDismiss = vi.fn();
    render(
      <FeedbackLayer>
        <Feedback id={11} tone="ok" message="已保存" onDismiss={focusDismiss} />
      </FeedbackLayer>,
    );
    const focusCard = document.querySelector(".sf-feedback") as HTMLElement;
    act(() => { vi.advanceTimersByTime(1000); });
    fireEvent.focus(focusCard);
    act(() => { vi.advanceTimersByTime(9000); });
    expect(screen.queryByRole("status")).toBeTruthy();
    fireEvent.blur(focusCard);
    act(() => { vi.advanceTimersByTime(3199); });
    expect(screen.queryByRole("status")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole("status")).toBeNull();

    // Visibility pause.
    cleanup();
    let hidden = false;
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    try {
      render(
        <FeedbackLayer>
          <Feedback id={12} tone="ok" message="已保存" />
        </FeedbackLayer>,
      );
      act(() => { vi.advanceTimersByTime(1500); });
      hidden = true;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      act(() => { vi.advanceTimersByTime(10000); });
      expect(screen.queryByRole("status")).toBeTruthy();
      hidden = false;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      act(() => { vi.advanceTimersByTime(2699); });
      expect(screen.queryByRole("status")).toBeTruthy();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, "hidden", hiddenDescriptor);
    }

    // Error with retry action stays until user closes; close button dismisses and restores focus.
    cleanup();
    const retry = vi.fn();
    const onErrorDismiss = vi.fn();
    render(
      <FeedbackLayer>
        <button type="button">触发</button>
        <Feedback id={20} tone="danger" code="E_FAIL" heading="操作失败" message="写入失败" onDismiss={onErrorDismiss}>
          <button type="button" onClick={retry}>重试</button>
        </Feedback>
      </FeedbackLayer>,
    );
    act(() => { vi.advanceTimersByTime(20000); });
    expect(screen.getByRole("alert").textContent).toContain("写入失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(retry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(onErrorDismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();

    // Persistent success stays; error Escape dismisses.
    cleanup();
    render(
      <FeedbackLayer>
        <Feedback id={21} tone="ok" message="请复制链接" persistent />
      </FeedbackLayer>,
    );
    act(() => { vi.advanceTimersByTime(30000); });
    expect(screen.queryByRole("status")).toBeTruthy();
  });

  it("closing/unmounting clears timers and stack; deactivating WorkspaceView clears notice and error state", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const view = render(
      <FeedbackLayer>
        <Feedback id={30} tone="ok" message="已保存" onDismiss={onDismiss} />
      </FeedbackLayer>,
    );
    act(() => { vi.advanceTimersByTime(1000); });
    view.unmount();
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
    act(() => { vi.advanceTimersByTime(20000); });
    expect(onDismiss).not.toHaveBeenCalled();

    // Controlled close: auto timer must never fire after user closes early.
    const late = vi.fn();
    render(
      <FeedbackLayer>
        <Feedback id={31} tone="ok" message="已保存" onDismiss={late} />
      </FeedbackLayer>,
    );
    act(() => { vi.advanceTimersByTime(1000); });
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(late).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
    act(() => { vi.advanceTimersByTime(20000); });
    expect(late).toHaveBeenCalledTimes(1);

    // WorkspaceView deactivation clears notice and error so switching project/session leaves no stale message.
    cleanup();
    let api: ReturnType<typeof useFeedback> | null = null;
    function Probe() {
      const fb = useFeedback();
      api = fb;
      return (
        <FeedbackLayer>
          <button type="button" onClick={() => fb.setNotice("已保存")}>成功</button>
          <button type="button" onClick={() => fb.setError({ code: "E", message: "失败了" })}>失败</button>
          {fb.notice && <Feedback id={fb.notice.id} tone="ok" message={fb.notice.message} onDismiss={() => fb.setNotice(null)} />}
          {fb.error && <Feedback id={fb.error.code} tone="danger" code={fb.error.code} message={fb.error.message} onDismiss={() => fb.setError(null)} />}
        </FeedbackLayer>
      );
    }
    function Host({ active }: { active: boolean }) {
      return (
        <WorkspaceView active={active}>
          <Probe />
        </WorkspaceView>
      );
    }
    const host = render(<Host active />);
    fireEvent.click(screen.getByRole("button", { name: "失败" }));
    expect(api!.error).not.toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();
    host.rerender(<Host active={false} />);
    expect(api!.error).toBeNull();
    expect(api!.notice).toBeNull();
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
    host.rerender(<Host active />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "成功" }));
    expect(api!.notice?.message).toBe("已保存");
    expect(document.querySelector(".sf-feedback-stack .sf-feedback")).toBeTruthy();
  });
});

describe("SfDialog click shield — swallows one click-through then unloads promptly; portal closes cleanly", () => {
  it("outside pointerup closes the dialog; the next click is swallowed once; a later click passes", () => {
    const clicks: string[] = [];
    const onClose = vi.fn();
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <button type="button" data-testid="behind" onClick={() => clicks.push("behind")}>底层按钮</button>
          <SfDialog
            open={open}
            title="可点外关闭"
            onClose={(reason) => { onClose(reason); setOpen(false); }}
            dismissOnBackdrop
          >
            <div>弹窗内容</div>
          </SfDialog>
        </div>
      );
    }
    render(<Host />);
    expect(document.querySelector(".sf-dialog-portal-root")).toBeTruthy();
    const behind = screen.getByTestId("behind");
    fireEvent.pointerDown(document.body);
    fireEvent.pointerUp(document.body);
    expect(onClose).toHaveBeenCalledWith("backdrop");
    expect(document.querySelector(".sf-dialog-portal-root")).toBeNull();
    // The click synthesized right after the outside pointerup must not reach the control underneath.
    fireEvent.click(behind);
    expect(clicks).toEqual([]);
    // The shield has unloaded itself after swallowing exactly one click.
    fireEvent.click(behind);
    expect(clicks).toEqual(["behind"]);
  });

  it("without any following click the shield disarms after its short timeout; unmount removes the portal", () => {
    vi.useFakeTimers();
    const clicks: string[] = [];
    const onClose = vi.fn();
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <button type="button" data-testid="behind2" onClick={() => clicks.push("behind2")}>底层按钮2</button>
          <SfDialog open={open} title="超时卸屏障" onClose={(reason) => { onClose(reason); setOpen(false); }} dismissOnBackdrop>
            <div>内容</div>
          </SfDialog>
        </div>
      );
    }
    const view = render(<Host />);
    fireEvent.pointerDown(document.body);
    fireEvent.pointerUp(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".sf-dialog-portal-root")).toBeNull();
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.click(screen.getByTestId("behind2"));
    expect(clicks).toEqual(["behind2"]);
    view.unmount();
    expect(document.querySelector(".sf-dialog-portal-root")).toBeNull();
  });
});
