/**
 * Custom theme editor (`src/client/pages/settings/CustomThemeEditor.tsx`, IN-2026-12-31-026).
 *
 * Owner decision: 「官方主题先只保留这一套，同时允许用户自己创建主题并自由设置
 * （提供预览，但不对低对比度阻塞用户确定）」.
 *
 * - Entry sits right after `prefs-theme`; clicking 「基于晴海创建」/「编辑自定义主题」
 *   expands the 8-slot editor (`data-setting-anchor="prefs-custom-theme"`).
 * - Every valid draft change calls `setThemePreview(draft)` for full-site live preview;
 *   「恢复已保存配色」 calls `setThemePreview(null)` and resets the draft to saved values.
 * - `checkContrast` only warns and suggests; 「保存自定义主题」 is never disabled by contrast.
 * - Unsaved preview is session-only (theme-store `previewPref`) and cleared on close/unmount.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { SettingsOverviewDto } from "../../api.ts";
import {
  DEFAULT_THEME_PALETTE,
  SLOT_KEYS,
  autoFixDraft,
  checkContrast,
  effectiveSlots,
  normalizeHex,
  paperFibreCss,
  resolveThemePalette,
  setSlotOverride,
  type PaletteMode,
  type PaletteSlots,
  type SlotKey,
  type ThemePalettePref,
} from "../../../shared/theme-colors.ts";
import {
  resetThemeColorsToServer,
  saveThemeColorsToServer,
  setThemePreview,
  useThemeStore,
} from "../../theme-store.ts";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfInput } from "../../components/ui/SfInput.tsx";
import { SfTabs } from "../../components/ui/SfTabs.tsx";
import { customThemeStyles } from "./customThemeStyles.ts";

export interface CustomThemeEditorProps {
  readonly prefs: SettingsOverviewDto["prefs"] | null;
  readonly onReload: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

const SLOT_LABELS: Readonly<Record<SlotKey, string>> = Object.freeze({
  bg: "页面背景",
  surface: "卡片底",
  ink: "主文字",
  ink2: "次要文字",
  accent: "强调色",
  border: "边框",
  hairline: "细线",
  sidebar: "侧栏",
});

const SLOT_HINTS: Readonly<Record<SlotKey, string>> = Object.freeze({
  bg: "页面整体底色",
  surface: "卡片与面板底色",
  ink: "正文与标题文字",
  ink2: "辅助说明文字",
  accent: "按钮与重点强调",
  border: "输入框与控件边框",
  hairline: "分隔线与弱边界",
  sidebar: "侧边导航栏底色",
});

const MODES: readonly PaletteMode[] = ["light", "dark"];
const MODE_TABS = [
  { id: "light", label: "亮色" },
  { id: "dark", label: "暗色" },
] as const;
const RESET_SCOPE_TABS = [
  { id: "light", label: "仅亮色" },
  { id: "dark", label: "仅暗色" },
  { id: "all", label: "亮色+暗色" },
] as const;

type HexTextMap = Record<PaletteMode, Record<SlotKey, string>>;
type ResetScope = "light" | "dark" | "all";

interface LocalIssue {
  readonly title: string;
  readonly message: string;
}

function modeText(mode: PaletteMode): string {
  return mode === "light" ? "亮色" : "暗色";
}

function buildHexTexts(pref: ThemePalettePref): HexTextMap {
  const buildMode = (mode: PaletteMode): Record<SlotKey, string> => {
    const slots = effectiveSlots(pref, mode);
    const out = {} as Record<SlotKey, string>;
    for (const key of SLOT_KEYS) out[key] = slots[key] ?? "#000000";
    return out;
  };
  return { light: buildMode("light"), dark: buildMode("dark") };
}

/** Canonical custom palette shape: version 1 + sea base + custom preset + sparse valid hex overrides. */
function toCustomPref(pref: ThemePalettePref): ThemePalettePref {
  const resolved = resolveThemePalette(pref);
  const cleanMode = (mode: PaletteMode): Partial<PaletteSlots> => {
    const source = pref[mode] ?? {};
    const out: Partial<PaletteSlots> = {};
    for (const key of SLOT_KEYS) {
      const hex = normalizeHex(source[key]);
      if (!hex) continue;
      (out as Record<string, string>)[key] = hex;
    }
    return out;
  };
  return {
    version: 1,
    basePreset: "sea",
    preset: "custom",
    paperGrain: resolved.paperGrain,
    light: cleanMode("light"),
    dark: cleanMode("dark"),
  };
}

function isSamePalette(a: ThemePalettePref, b: ThemePalettePref): boolean {
  if (a.paperGrain !== b.paperGrain) return false;
  for (const mode of MODES) {
    const left = effectiveSlots(a, mode);
    const right = effectiveSlots(b, mode);
    for (const key of SLOT_KEYS) {
      if (left[key] !== right[key]) return false;
    }
  }
  return true;
}

function contrastAdvice(nonPassIds: readonly string[]): string {
  const tips: string[] = [];
  if (nonPassIds.some((id) => id.startsWith("ink-") || id.startsWith("ink2-") || id.startsWith("ink3-"))) {
    tips.push("文字与背景过于接近，建议加深文字色或提亮背景");
  }
  if (nonPassIds.some((id) => id.includes("accent"))) {
    tips.push("强调色与底色对比偏弱，建议加深或调亮强调色");
  }
  if (nonPassIds.some((id) => id.includes("borderStrong") || id.includes("hairline"))) {
    tips.push("边框或分隔线不够清晰，可适当增强边框对比");
  }
  if (tips.length === 0) tips.push("部分项目未达建议比值，可按阅读舒适度微调色值");
  return tips.join("；");
}

export function CustomThemeEditor(props: CustomThemeEditorProps): ReactNode {
  const { prefs, onReload, onError, onNotice } = props;
  const headingId = useId();
  const domIdBase = headingId.replace(/[^a-zA-Z0-9_-]/g, "");
  const editorDomId = `${domIdBase}-panel`;
  const paperGrainInputId = `${domIdBase}-paper-grain`;
  const themeStore = useThemeStore();

  const initialSavedRef = useRef<{ pref: ThemePalettePref; source: string } | null>(null);
  if (initialSavedRef.current === null) {
    const fromOverview = prefs?.themeColors;
    if (fromOverview && fromOverview.source !== "unavailable") {
      initialSavedRef.current = { pref: resolveThemePalette(fromOverview.pref), source: fromOverview.source };
    } else if (themeStore.source !== "default" || themeStore.hydrated) {
      initialSavedRef.current = { pref: themeStore.pref, source: themeStore.source };
    } else {
      initialSavedRef.current = { pref: DEFAULT_THEME_PALETTE, source: "default" };
    }
  }
  const [savedPref, setSavedPref] = useState<ThemePalettePref>(initialSavedRef.current.pref);
  const [savedSource, setSavedSource] = useState<string>(initialSavedRef.current.source);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<PaletteMode>(() =>
    themeStore.themeMode === "dark" || (themeStore.themeMode === "auto" && themeStore.hostDark) ? "dark" : "light",
  );
  const [draft, setDraft] = useState<ThemePalettePref>(() => toCustomPref(initialSavedRef.current!.pref));
  const [hexTexts, setHexTexts] = useState<HexTextMap>(() => buildHexTexts(initialSavedRef.current!.pref));
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetScope, setResetScope] = useState<ResetScope>("all");
  const [resetConfirm, setResetConfirm] = useState(false);
  const [localIssue, setLocalIssue] = useState<LocalIssue | null>(null);
  const [fixChanges, setFixChanges] = useState<readonly string[] | null>(null);

  const mountedRef = useRef(true);
  const saveBusyRef = useRef(false);
  const resetBusyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setThemePreview(null);
    };
  }, []);

  // Follow external overview refreshes for the "已保存" baseline without touching user draft.
  const externalSavedKey = prefs?.themeColors ? `${prefs.themeColors.source}|${JSON.stringify(prefs.themeColors.pref)}` : "";
  useEffect(() => {
    const summary = prefs?.themeColors;
    if (!summary || summary.source === "unavailable") return;
    const nextSaved = resolveThemePalette(summary.pref);
    setSavedPref((prev) => (isSamePalette(prev, nextSaved) ? prev : nextSaved));
    setSavedSource(summary.source);
  }, [externalSavedKey, prefs?.themeColors]);

  const hasCustomSaved = savedSource === "saved" || !isSamePalette(savedPref, DEFAULT_THEME_PALETTE);
  const savedLight = effectiveSlots(savedPref, "light");
  const draftSlots = useMemo(() => effectiveSlots(draft, mode), [draft, mode]);
  const contrastRows = useMemo(() => checkContrast(draftSlots, mode), [draftSlots, mode]);
  const nonPassRows = useMemo(() => contrastRows.filter((row) => row.status !== "pass"), [contrastRows]);
  const isPreviewing = themeStore.previewPref !== null;
  const busy = saving || resetting;

  const applyDraft = (nextPref: ThemePalettePref): void => {
    const next = toCustomPref(nextPref);
    setDraft(next);
    setThemePreview(next);
  };

  const openEditor = (): void => {
    setDraft(toCustomPref(savedPref));
    setHexTexts(buildHexTexts(savedPref));
    setLocalIssue(null);
    setFixChanges(null);
    setResetConfirm(false);
    onError(null);
    setOpen(true);
  };

  const closeEditor = (): void => {
    setOpen(false);
    setResetConfirm(false);
    setLocalIssue(null);
    setFixChanges(null);
    setThemePreview(null);
    onError(null);
  };

  const handleHexTextChange = (key: SlotKey, raw: string): void => {
    setHexTexts((prev) => ({ ...prev, [mode]: { ...prev[mode], [key]: raw } }));
    setLocalIssue(null);
    const hex = normalizeHex(raw);
    if (!hex) return; // Keep last valid draft for preview; surface inline error; block save.
    applyDraft(setSlotOverride(draft, mode, key, hex));
  };

  const handleColorPick = (key: SlotKey, raw: string): void => {
    const hex = normalizeHex(raw) ?? effectiveSlots(draft, mode)[key] ?? "#000000";
    setHexTexts((prev) => ({ ...prev, [mode]: { ...prev[mode], [key]: hex } }));
    setLocalIssue(null);
    applyDraft(setSlotOverride(draft, mode, key, hex));
  };

  const handlePaperGrainChange = (raw: number): void => {
    if (!Number.isFinite(raw)) return;
    const nextGrain = Math.min(60, Math.max(0, Math.round(raw)));
    setLocalIssue(null);
    applyDraft({ ...draft, paperGrain: nextGrain });
  };

  const restoreSavedColors = (): void => {
    setThemePreview(null);
    setDraft(toCustomPref(savedPref));
    setHexTexts(buildHexTexts(savedPref));
    setLocalIssue(null);
    setFixChanges(null);
    setResetConfirm(false);
    onError(null);
    onNotice("已恢复已保存配色，取消未保存预览。");
  };

  const handleAutoFix = (): void => {
    const { fixed, changes } = autoFixDraft(draft, mode);
    const next = toCustomPref(fixed);
    setDraft(next);
    setThemePreview(next);
    setHexTexts(buildHexTexts(next));
    setFixChanges(changes);
    setLocalIssue(null);
    onError(null);
  };

  const handleSave = async (): Promise<void> => {
    if (saveBusyRef.current) return;
    const invalidEntries: string[] = [];
    for (const m of MODES) {
      for (const key of SLOT_KEYS) {
        if (!normalizeHex(hexTexts[m][key])) invalidEntries.push(`${modeText(m)}「${SLOT_LABELS[key]}」`);
      }
    }
    if (invalidEntries.length > 0) {
      const message = `颜色值格式不正确（${invalidEntries.join("、")}），请输入 #RGB 或 #RRGGBB 格式的十六进制颜色（如 #0E2A33），修正后再保存。`;
      setLocalIssue({ title: "颜色格式不正确，未发起保存", message });
      onError({ code: "INVALID_THEME_COLOR_HEX", message });
      return;
    }

    saveBusyRef.current = true;
    setSaving(true);
    setLocalIssue(null);
    onError(null);
    const toSave = toCustomPref(draft);
    let result;
    try {
      result = await saveThemeColorsToServer(toSave);
    } catch (err) {
      result = {
        ok: false as const,
        error: {
          code: "THEME_COLORS_SAVE_FAILED",
          message: err instanceof Error && err.message ? err.message : "配色保存失败，请稍后重试。",
        },
      };
    }
    if (!mountedRef.current) {
      saveBusyRef.current = false;
      return;
    }
    saveBusyRef.current = false;
    setSaving(false);
    if (!result.ok) {
      const err = result.error ?? { code: "THEME_COLORS_SAVE_FAILED", message: "配色保存失败，请稍后重试。" };
      setLocalIssue({ title: "保存失败（已保留当前草稿）", message: err.message });
      onError({ code: err.code, message: err.message });
      return;
    }
    const savedNext = result.pref ?? toSave;
    setSavedPref(savedNext);
    setSavedSource("saved");
    setDraft(toCustomPref(savedNext));
    setHexTexts(buildHexTexts(savedNext));
    setFixChanges(null);
    onNotice("自定义主题已保存并应用到全站界面。");
    try {
      await onReload();
    } catch {
      // Saving already succeeded; overview reload failure must not misreport it as a save failure.
    }
  };

  const handleResetConfirm = async (): Promise<void> => {
    if (resetBusyRef.current) return;
    resetBusyRef.current = true;
    setResetting(true);
    setLocalIssue(null);
    onError(null);
    const scope = resetScope;
    let result;
    try {
      result = await resetThemeColorsToServer(scope);
    } catch (err) {
      result = {
        ok: false as const,
        error: {
          code: "THEME_COLORS_RESET_FAILED",
          message: err instanceof Error && err.message ? err.message : "恢复默认配色失败，请稍后重试。",
        },
      };
    }
    if (!mountedRef.current) {
      resetBusyRef.current = false;
      return;
    }
    resetBusyRef.current = false;
    setResetting(false);
    if (!result.ok) {
      const err = result.error ?? { code: "THEME_COLORS_RESET_FAILED", message: "恢复默认配色失败，请稍后重试。" };
      setLocalIssue({ title: "恢复晴海默认失败", message: err.message });
      onError({ code: err.code, message: err.message });
      return;
    }
    const nextSaved = result.pref ?? DEFAULT_THEME_PALETTE;
    setSavedPref(nextSaved);
    setSavedSource(scope === "all" ? "default" : "saved");
    setDraft(toCustomPref(nextSaved));
    setHexTexts(buildHexTexts(nextSaved));
    setThemePreview(null);
    setResetConfirm(false);
    setFixChanges(null);
    const scopeLabel = scope === "all" ? "亮色与暗色" : scope === "light" ? "亮色" : "暗色";
    onNotice(`已将${scopeLabel}配色恢复为晴海默认。`);
    try {
      await onReload();
    } catch {
      // Reset already persisted on server.
    }
  };

  const resetScopeLabel = resetScope === "all" ? "亮色和暗色全部配色" : resetScope === "light" ? "仅亮色配色" : "仅暗色配色";
  const resetScopeText = resetScope === "all" ? "亮色与暗色" : modeText(resetScope);

  return (
    <>
      <style>{customThemeStyles}</style>
      <div className="sf-pref-row sf-cte-entry" id="prefs-custom-theme" data-custom-theme-entry="1">
        <div className="sf-pref-copy">
          <strong className="sf-pref-title">自定义主题</strong>
          <p className="sf-pref-desc">
            {hasCustomSaved
              ? "当前已有保存的自定义色板（基于晴海），可继续编辑亮色与暗色细节。"
              : "官方提供晴海配色，你也可以在晴海基础上创建自己的主题；预览实时生效，对比度只提醒不限制保存。"}
          </p>
          <div className="sf-cte-swatches" aria-label="当前已保存色板预览" data-saved-source={savedSource}>
            <span className="sf-cte-swatch-caption">{hasCustomSaved ? "已保存色板" : "晴海默认色板"}</span>
            {SLOT_KEYS.map((key) => (
              <span
                key={key}
                className="sf-cte-swatch"
                title={`${SLOT_LABELS[key]} ${savedLight[key]}`}
                style={{ backgroundColor: savedLight[key] ?? undefined }}
              />
            ))}
          </div>
        </div>
        <div className="sf-pref-control">
          <SfButton
            size="sm"
            variant="secondary"
            aria-expanded={open}
            aria-controls={open ? editorDomId : undefined}
            onClick={() => (open ? closeEditor() : openEditor())}
          >
            {open ? "收起编辑器" : hasCustomSaved ? "编辑自定义主题" : "基于晴海创建"}
          </SfButton>
        </div>
      </div>

      {open && (
        <section
          id={editorDomId}
          className="sf-cte-panel"
          data-setting-anchor="prefs-custom-theme"
          aria-labelledby={headingId}
          aria-busy={busy || undefined}
        >
          <div className="sf-cte-toolbar">
            <div>
              <strong id={headingId}>{hasCustomSaved ? "编辑自定义主题" : "创建自定义主题（基于晴海）"}</strong>
              <p className="sf-cte-muted" data-testid="custom-theme-save-state">
                {isPreviewing ? "正在预览未保存配色（尚未写入存储）" : hasCustomSaved ? "当前显示已保存配色" : "当前显示晴海默认配色"}
              </p>
            </div>
            <SfTabs
              tabs={MODE_TABS}
              activeId={mode}
              onChange={(id) => {
                if (id === "light" || id === "dark") setMode(id);
              }}
              variant="pill"
              ariaLabel="自定义主题明暗模式"
            />
          </div>

          {/* Inline live preview card for current mode */}
          <div
            className="sf-cte-preview"
            data-testid="custom-theme-preview"
            style={{ backgroundColor: draftSlots.bg, backgroundImage: paperFibreCss(draft.paperGrain) }}
          >
            <div className="sf-cte-preview-side" style={{ backgroundColor: draftSlots.sidebar ?? draftSlots.surface, borderColor: draftSlots.hairline }}>
              <span style={{ color: draftSlots.ink, fontSize: "var(--sf-font-body, 15px)", fontWeight: 600 }}>侧栏导航</span>
              <span style={{ color: draftSlots.ink2, fontSize: "var(--sf-font-meta, 15px)" }}>项目跟进</span>
              <span style={{ color: draftSlots.accent, fontSize: "var(--sf-font-meta, 15px)" }}>自定义主题</span>
            </div>
            <div className="sf-cte-preview-main">
              <div className="sf-cte-preview-bar">
                <strong style={{ color: draftSlots.ink }}>{modeText(mode)}预览</strong>
                <span className="sf-cte-preview-pill" style={{ backgroundColor: draftSlots.accent }}>强调色</span>
              </div>
              <div className="sf-cte-preview-card" style={{ backgroundColor: draftSlots.surface, borderColor: draftSlots.border }}>
                <span style={{ color: draftSlots.ink, fontSize: "var(--sf-font-body, 15px)", fontWeight: 600 }}>主文字效果示例</span>
                <span style={{ color: draftSlots.ink2, fontSize: "var(--sf-font-meta, 15px)" }}>次要文字说明：调整任意色槽后全站立即预览。</span>
                <div className="sf-cte-preview-hairline" style={{ backgroundColor: draftSlots.hairline }} />
              </div>
            </div>
          </div>

          {/* Paper grain intensity: 0–60 integer, shared by light/dark */}
          <div className="sf-cte-slot" data-testid="custom-theme-paper-grain-control">
            <div className="sf-cte-slot-head">
              <label
                htmlFor={paperGrainInputId}
                style={{ fontSize: "15px", lineHeight: "22px", fontWeight: 600, color: "var(--sf-ink)" }}
              >
                纸纹强度
              </label>
              <span
                className="sf-cte-muted"
                data-testid="custom-theme-paper-grain-value"
                aria-live="polite"
                style={{ fontSize: "15px", lineHeight: "22px", color: "var(--sf-ink)", fontVariantNumeric: "tabular-nums" }}
              >
                {draft.paperGrain}
              </span>
            </div>
            <input
              id={paperGrainInputId}
              type="range"
              min={0}
              max={60}
              step={1}
              value={draft.paperGrain}
              aria-label="纸纹强度"
              aria-valuemin={0}
              aria-valuemax={60}
              aria-valuenow={draft.paperGrain}
              data-testid="custom-theme-paper-grain"
              style={{ width: "100%", fontSize: "15px", accentColor: "var(--sf-accent)", cursor: "pointer" }}
              onChange={(event) => handlePaperGrainChange(Number(event.target.value))}
            />
            <p className="sf-cte-muted" style={{ fontSize: "15px", lineHeight: "22px" }}>
              0–60 整数，亮色与暗色共用；0 为无纸纹，60 为最强纸纹，调整后立即全站预览。
            </p>
          </div>

          {/* 8 color slots for active mode */}
          <div className="sf-cte-grid" role="group" aria-label={`${modeText(mode)}颜色槽位`}>
            {SLOT_KEYS.map((key) => {
              const textValue = hexTexts[mode][key];
              const validHex = normalizeHex(textValue);
              const invalid = !validHex;
              const pickerValue = validHex ?? draftSlots[key] ?? "#000000";
              return (
                <div
                  key={key}
                  className="sf-cte-slot"
                  data-slot={key}
                  data-mode={mode}
                  data-invalid={invalid ? "true" : "false"}
                >
                  <div className="sf-cte-slot-head">
                    <strong>{SLOT_LABELS[key]}</strong>
                    <span className="sf-cte-muted">{SLOT_HINTS[key]}</span>
                  </div>
                  <div className="sf-cte-slot-inputs">
                    <input
                      type="color"
                      className="sf-cte-color"
                      value={pickerValue}
                      aria-label={`${modeText(mode)}${SLOT_LABELS[key]}取色器`}
                      data-testid={`custom-theme-color-${mode}-${key}`}
                      onChange={(event) => handleColorPick(key, event.target.value)}
                    />
                    <SfInput
                      className="sf-cte-hex"
                      value={textValue}
                      aria-label={`${modeText(mode)}${SLOT_LABELS[key]}色值`}
                      aria-invalid={invalid ? true : undefined}
                      data-testid={`custom-theme-hex-${mode}-${key}`}
                      placeholder="#rrggbb"
                      spellCheck={false}
                      onChange={(event) => handleHexTextChange(key, event.target.value)}
                    />
                  </div>
                  {invalid && (
                    <p className="sf-cte-slot-error" data-testid={`custom-theme-error-${mode}-${key}`}>
                      颜色格式不正确「{textValue}」：请输入 #RGB 或 #RRGGBB（例如 #0E2A33）
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          {/* Contrast advisory: warn only, never blocks saving */}
          <div className={`sf-cte-contrast${nonPassRows.length > 0 ? " is-warn" : ""}`} aria-label="对比度体检" data-nonpass-count={nonPassRows.length}>
            <div className="sf-cte-section-head">
              <strong>对比度体检（{modeText(mode)}）</strong>
              <span className="sf-cte-muted">
                {nonPassRows.length === 0 ? "全部项目达到建议对比度" : `${nonPassRows.length} 项低于建议对比度 · 仅提醒，不影响保存`}
              </span>
            </div>
            {nonPassRows.length > 0 && (
              <p className="sf-cte-contrast-tip" data-testid="custom-theme-contrast-warning">
                对比度提醒：建议 {contrastAdvice(nonPassRows.map((row) => row.id))}。按你的拍板，低对比度不会阻塞确定，可直接点「保存自定义主题」，也可手动调整或点「一键优化对比度」。
              </p>
            )}
            <ul className="sf-cte-contrast-list">
              {contrastRows.map((row) => (
                <li
                  key={row.id}
                  className="sf-cte-contrast-row"
                  data-contrast-id={row.id}
                  data-status={row.status}
                >
                  <span className="sf-cte-contrast-label">{row.label}</span>
                  <span className="sf-cte-contrast-ratio">{row.ratio.toFixed(2)}:1 / 建议≥{row.min}</span>
                  <span className={`sf-cte-contrast-status is-${row.status}`}>
                    {row.status === "pass" ? "达标" : row.status === "warn" ? "偏低" : "过低"}
                  </span>
                </li>
              ))}
            </ul>
            <div className="sf-cte-actions">
              <SfButton size="sm" variant="secondary" onClick={handleAutoFix}>
                一键优化对比度
              </SfButton>
            </div>
            {fixChanges !== null && (
              <div className="sf-cte-fix-result" role="status" aria-label="一键优化结果" data-testid="custom-theme-fix-changes">
                {fixChanges.length > 0 ? (
                  <ul className="sf-cte-fix-list">
                    {fixChanges.map((text) => (
                      <li key={text}>{text}</li>
                    ))}
                  </ul>
                ) : (
                  <p>当前{modeText(mode)}配色对比度已达标，无需调整。</p>
                )}
              </div>
            )}
          </div>

          {/* Local validation / save / reset errors; also forwarded to props.onError */}
          {localIssue && (
            <div className="sf-cte-error" role="alert" data-testid="custom-theme-local-error">
              <strong>{localIssue.title}</strong>
              <p>{localIssue.message}</p>
            </div>
          )}

          <div className="sf-cte-actions">
            <SfButton
              variant="primary"
              aria-busy={saving || undefined}
              onClick={() => void handleSave()}
            >
              保存自定义主题
            </SfButton>
            <SfButton variant="secondary" onClick={restoreSavedColors}>
              恢复已保存配色
            </SfButton>
          </div>

          {/* Reset to official 晴海 default with explicit range + confirmation */}
          <div className="sf-cte-section">
            <div className="sf-cte-section-head">
              <strong>恢复晴海默认</strong>
              <SfTabs
                tabs={RESET_SCOPE_TABS}
                activeId={resetScope}
                onChange={(id) => {
                  if (id === "light" || id === "dark" || id === "all") {
                    setResetScope(id);
                    setResetConfirm(false);
                  }
                }}
                variant="pill"
                ariaLabel="恢复晴海默认范围"
              />
            </div>
            {!resetConfirm ? (
              <div className="sf-cte-actions">
                <SfButton size="sm" variant="secondary" onClick={() => setResetConfirm(true)}>
                  恢复晴海默认
                </SfButton>
                <span className="sf-cte-muted">将按所选范围恢复官方晴海配色，需二次确认后执行。</span>
              </div>
            ) : (
              <div className="sf-cte-confirm" data-testid="custom-theme-reset-confirm">
                <p>确认将「{resetScopeText}」恢复为晴海默认吗？此操作会立即保存并应用到对应范围。</p>
                <div className="sf-cte-actions">
                  <SfButton
                    size="sm"
                    variant="danger"
                    aria-busy={resetting || undefined}
                    onClick={() => void handleResetConfirm()}
                  >
                    确认恢复晴海默认
                  </SfButton>
                  <SfButton size="sm" variant="ghost" onClick={() => setResetConfirm(false)}>
                    取消恢复
                  </SfButton>
                </div>
              </div>
            )}
          </div>
        </section>
      )}
    </>
  );
}
