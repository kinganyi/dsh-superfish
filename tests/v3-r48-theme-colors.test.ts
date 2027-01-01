import { describe, expect, it } from "vitest";
import {
  DEFAULT_THEME_PALETTE,
  PRESET_META,
  PRESET_ORDER,
  PRESET_PALETTES,
  applyPreset,
  autoFixDraft,
  checkContrast,
  effectiveSlots,
  matchPreset,
  normalizeHex,
  resetMode,
  resolveThemePalette,
  setSlotOverride,
  validateThemePaletteInput,
} from "../src/shared/theme-colors.ts";

describe("R-48 shared theme colours — validation", () => {
  it("accepts all five presets and rejects unknown fields / bad values / mismatched preset", () => {
    for (const id of PRESET_ORDER) {
      const pref = applyPreset(id);
      const validated = validateThemePaletteInput(pref);
      expect(validated.ok, id).toBe(true);
      if (validated.ok) expect(validated.value.preset).toBe(id);
    }
    expect(normalizeHex("#abc")).toBe("#aabbcc");
    expect(normalizeHex("  #ABCDEF ")).toBe("#abcdef");
    expect(normalizeHex("#abcd")).toBeNull();
    expect(normalizeHex("rgb(1,2,3)")).toBeNull();
    expect(normalizeHex("red")).toBeNull();

    const dirtyKey = { ...applyPreset("pure"), extra: true };
    const badKey = validateThemePaletteInput(dirtyKey);
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.code).toBe("INVALID_THEME_COLORS");

    const badHex = { ...applyPreset("pure"), preset: "custom", light: { bg: "red" } };
    const badHexResult = validateThemePaletteInput(badHex);
    expect(badHexResult.ok).toBe(false);
    if (!badHexResult.ok) expect(badHexResult.code).toBe("INVALID_THEME_COLORS");

    const mismatch = { ...applyPreset("pure"), preset: "warm" as const };
    const mismatchResult = validateThemePaletteInput(mismatch);
    expect(mismatchResult.ok).toBe(false);
    if (!mismatchResult.ok) expect(mismatchResult.code).toBe("INVALID_THEME_COLORS");

    const lenient = resolveThemePalette({ ...applyPreset("sea"), version: 99, unknown: "x", light: { bg: "#zzzzzz" } });
    expect(lenient).toEqual(DEFAULT_THEME_PALETTE);
    expect(effectiveSlots(lenient, "light").bg).toBe("#f3f7ff");
    const lenientCustom = resolveThemePalette({ ...applyPreset("sea"), version: 99, unknown: "x", light: { bg: "#f0ede5" } });
    expect(lenientCustom.basePreset).toBe("sea");
    expect(lenientCustom.preset).toBe("custom");
    expect(effectiveSlots(lenientCustom, "light").bg).toBe("#f0ede5");
  });
});

describe("R-48 shared theme colours — contrast and auto-fix", () => {
  it("pure default passes all 12 contrast checks in light and dark", () => {
    for (const mode of ["light", "dark"] as const) {
      const checks = checkContrast(effectiveSlots(DEFAULT_THEME_PALETTE, mode), mode);
      expect(checks).toHaveLength(12);
      expect(checks.every((item) => item.status === "pass"), mode).toBe(true);
    }
    const light = checkContrast(effectiveSlots(DEFAULT_THEME_PALETTE, "light"), "light");
    expect(light[0]).toMatchObject({ id: "ink-surface", status: "pass", min: 7 });
    expect(light[3]).toMatchObject({ id: "btnfg-accent", status: "pass", min: 4.5 });
    expect(light[10]).toMatchObject({ id: "hairline-surface", level: "decorative", min: 1.2 });
  });

  it("marks low contrast as fail in checks, keeps it saveable without auto-fix, and autoFix restores every check on demand", () => {
    const broken = setSlotOverride(applyPreset("pure"), "light", "ink", "#ffffff");
    const checks = checkContrast(effectiveSlots(broken, "light"), "light");
    expect(checks.some((item) => item.status === "fail")).toBe(true);

    const accepted = validateThemePaletteInput(broken);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(effectiveSlots(accepted.value, "light").ink).toBe("#ffffff");
      expect(effectiveSlots(accepted.value, "light")).toEqual(effectiveSlots(broken, "light"));
    }

    const fixed = autoFixDraft(broken, "light");
    expect(fixed.changes.length).toBeGreaterThan(0);
    expect(fixed.changes.join(" ")).toContain("主要文字");
    const fixedChecks = checkContrast(effectiveSlots(fixed.fixed, "light"), "light");
    expect(fixedChecks.filter((item) => item.status !== "pass")).toEqual([]);
    // Only the edited mode changed; the dark half is untouched.
    expect(fixed.fixed.dark).toEqual(broken.dark);
    expect(fixed.fixed.basePreset).toBe("sea");
    expect(fixed.fixed.preset).toBe("custom");
  });

  it("warn range (2.0 ≤ ratio < minimum) stays saveable but is flagged as warn", () => {
    const mutedInk2 = setSlotOverride(applyPreset("pure"), "light", "ink2", "#888888");
    const warnChecks = checkContrast(effectiveSlots(mutedInk2, "light"), "light");
    expect(warnChecks.some((item) => item.status === "warn")).toBe(true);
    expect(warnChecks.some((item) => item.status === "fail")).toBe(false);
    const validated = validateThemePaletteInput(mutedInk2);
    expect(validated.ok).toBe(true);
    if (validated.ok) expect(validated.value.preset).toBe("custom");
  });

  it("validate allows <2.0 non-decorative fail in either mode as non-blocking while rejecting malformed input", () => {
    const lightBorderFail = setSlotOverride(applyPreset("pure"), "light", "border", "#e5e5e5");
    const lightChecks = checkContrast(effectiveSlots(lightBorderFail, "light"), "light");
    expect(lightChecks.filter((item) => item.status === "fail").map((item) => item.id)).toEqual([
      "borderStrong-surface",
      "borderStrong-bg",
    ]);
    const acceptedLight = validateThemePaletteInput(lightBorderFail);
    expect(acceptedLight.ok).toBe(true);
    if (acceptedLight.ok) expect(effectiveSlots(acceptedLight.value, "light").border).toBe("#e5e5e5");

    const darkBorderFail = setSlotOverride(applyPreset("pure"), "dark", "border", "#333333");
    const darkChecks = checkContrast(effectiveSlots(darkBorderFail, "dark"), "dark");
    expect(darkChecks.some((item) => item.status === "fail")).toBe(true);
    const acceptedDark = validateThemePaletteInput(darkBorderFail);
    expect(acceptedDark.ok).toBe(true);
    if (acceptedDark.ok) expect(effectiveSlots(acceptedDark.value, "dark").border).toBe("#333333");

    // Invalid hex, unknown slot keys and out-of-range paperGrain are still hard rejections.
    for (const bad of [
      { ...lightBorderFail, light: { ...lightBorderFail.light, border: "#12345g" } },
      { ...lightBorderFail, light: { ...lightBorderFail.light, unknownSlot: "#000000" } },
      { ...lightBorderFail, paperGrain: -1 },
      { ...lightBorderFail, paperGrain: 61 },
      { ...lightBorderFail, paperGrain: 1.5 },
    ]) {
      const res = validateThemePaletteInput(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_THEME_COLORS");
    }

    // 2.0–4.5 warnings (ink2) remain saveable in either mode.
    const warnDark = setSlotOverride(applyPreset("pure"), "dark", "ink2", "#555555");
    expect(checkContrast(effectiveSlots(warnDark, "dark"), "dark").some((item) => item.status === "warn")).toBe(true);
    expect(validateThemePaletteInput(warnDark).ok).toBe(true);
  });
});

describe("R-48 shared theme colours — presets and sparse overrides", () => {
  it("preset order / metadata / palettes cover both halves; applying a preset replaces both", () => {
    expect(PRESET_ORDER).toEqual(["pure", "warm", "contrast", "sea", "amber"]);
    for (const id of PRESET_ORDER) {
      expect(PRESET_META[id].name.length).toBeGreaterThan(0);
      expect(PRESET_PALETTES[id].light.bg).toMatch(/^#[0-9a-f]{6}$/i);
      expect(PRESET_PALETTES[id].dark.bg).toMatch(/^#[0-9a-f]{6}$/i);
    }
    const warm = applyPreset("warm");
    expect(warm.paperGrain).toBe(45);
    expect(matchPreset(warm)).toBe("warm");
    const changed = setSlotOverride(warm, "light", "bg", "#f0ede5");
    expect(matchPreset(changed)).toBe("custom");
    expect(changed.light).toEqual({ bg: "#f0ede5" });
    expect(changed.dark).toEqual({});
    expect(setSlotOverride(changed, "light", "bg", "#f0ede5").light).toEqual(changed.light);
    // 显式覆盖回到当前品牌底值才删除覆盖并回到品牌默认常量；旧 warm 基值现属于显式自定义。
    expect(setSlotOverride(changed, "light", "bg", "#f3f7ff")).toEqual(DEFAULT_THEME_PALETTE);
    expect(setSlotOverride(changed, "light", "bg", PRESET_PALETTES.warm.light.bg).light).toEqual({ bg: "#f6f2e8" });
    const replaced = applyPreset("contrast");
    expect(replaced.light).toEqual({});
    expect(replaced.dark).toEqual({});
    expect(replaced.paperGrain).toBe(0);
  });

  it("resetMode clears only the named mode to the brand default and resetMode(all) returns the default", () => {
    let pref = applyPreset("warm");
    pref = setSlotOverride(pref, "light", "bg", "#f0ede5");
    pref = setSlotOverride(pref, "dark", "bg", "#11100f");
    const lightReset = resetMode(pref, "light");
    expect(lightReset.basePreset).toBe("sea");
    expect(lightReset.light).toEqual({});
    expect(lightReset.dark).toEqual({ bg: "#11100f" });
    expect(lightReset.preset).toBe("custom");
    const darkReset = resetMode(pref, "dark");
    expect(darkReset.dark).toEqual({});
    expect(darkReset.light).toEqual({ bg: "#f0ede5" });
    expect(darkReset.preset).toBe("custom");
    expect(resetMode(pref, "all")).toEqual(DEFAULT_THEME_PALETTE);
  });
});
