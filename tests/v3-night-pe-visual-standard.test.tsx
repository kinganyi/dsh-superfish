// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { DeliveryCard } from "../src/client/delivery/DeliveryCard.tsx";
import { DeliveryReader } from "../src/client/delivery/DeliveryReader.tsx";
import { DecisionControls } from "../src/client/delivery/DecisionControls.tsx";
import { ZipPdfPreview } from "../src/client/delivery/ZipPdfPreview.tsx";
import { DELIVERY_STYLES_TEXT, DELIVERY_THEME_PRESETS, presetVarsFor } from "../src/client/delivery/styles.ts";
import { HOME_CSS, ORB_CSS } from "../src/client/agent/styles.ts";
import { ORB_OVERLAY_CSS } from "../src/client/agent/overlay/orbStyles.ts";
import { roomStyle } from "../src/client/agent/home/roomStyle.ts";
import { homeStyles } from "../src/client/companion/styles.ts";
import { selfStyles } from "../src/client/companion/self-styles.ts";
import { coreMemoryStyles } from "../src/client/companion/core-memory-styles.ts";
import { toolCapabilitiesStyles } from "../src/client/companion/tool-capabilities-styles.ts";
import { ModelPicker } from "../src/client/components/ModelPicker.tsx";
import { RuntimePicker } from "../src/client/runtime-picker/RuntimePicker.tsx";
import { IngestProgressCard, DirectoryIngestModal } from "../src/client/onboarding/IngestProgressCard.tsx";
import { OnboardingWizard } from "../src/client/onboarding/OnboardingWizard.tsx";
import { ONBOARDING_CSS } from "../src/client/onboarding/styles.ts";
import { SpectateOverlayHost } from "../src/client/spectate/SpectateWindows.tsx";
import { SpectateMarkdown } from "../src/client/spectate/SpectateMarkdown.tsx";
import type { DeliveryDetail, KrCard } from "../src/client/delivery/types.ts";
import type { LlmModelsCatalogDto } from "../src/client/api.ts";
import type { ProjectDraft } from "../src/client/onboarding/types.ts";
import type { SpectateManager } from "../src/client/spectate/manager.ts";

const ROOT = process.cwd();

const PE_SRC_WRITE = [
  "src/client/components/BusyLabel.tsx",
  "src/client/components/ModelPicker.tsx",
  "src/client/components/ProtectedValue.tsx",
  "src/client/components/managed-storage/CorpusBackfillBanner.tsx",
  "src/client/components/managed-storage/MissingVaultDocsPanel.tsx",
  "src/client/delivery/AnnotationList.tsx",
  "src/client/delivery/AssetDirectoryView.tsx",
  "src/client/delivery/DecisionControls.tsx",
  "src/client/delivery/DeliveryCard.tsx",
  "src/client/delivery/DeliveryReader.tsx",
  "src/client/delivery/ImageAnnotator.tsx",
  "src/client/delivery/SafeMarkdownReader.tsx",
  "src/client/delivery/SpreadsheetPreview.tsx",
  "src/client/delivery/VideoAnnotator.tsx",
  "src/client/delivery/ZipPdfPreview.tsx",
  "src/client/delivery/styles.ts",
  "src/client/onboarding/IngestProgressCard.tsx",
  "src/client/onboarding/OnboardingProductionEntry.tsx",
  "src/client/onboarding/OnboardingWizard.tsx",
  "src/client/onboarding/registerOnboarding.ts",
  "src/client/onboarding/styles.ts",
  "src/client/runtime-picker/RuntimePicker.tsx",
  "src/client/spectate/SpectateMarkdown.tsx",
  "src/client/spectate/SpectateWindows.tsx",
  "src/client/spectate/index.tsx",
];

/**
 * IN-2026-12-31-015: controls embedded in the official DSH foreground (session-row
 * hover action / selection action bar / message forward action) follow the
 * official sibling token, size, weight, line-height, padding and selected state.
 * They are NOT subject to the SuperFish-owned 15px floor and therefore stay out of
 * the own-domain floor scan above. The independent SpectateWindows window and
 * SpectateMarkdown remain SuperFish-owned and keep the ≥15px floor.
 */
export const HOST_NATIVE_EMBEDDED_FILES = [
  "src/client/spectate/RowAction.tsx",
  "src/client/native-slots/SelectionForwardSlot.tsx",
  "src/client/native-slots/MessageForwardAction.tsx",
] as const;

/** Pure font-size / font-family / contrast-color violation scanner (shared by mutant self-test and repo scan). */
export function findVisualViolations(source: string): string[] {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
  const hits: string[] = [];
  for (const m of stripped.matchAll(/fontSize\s*:\s*(\d+(?:\.\d+)?)\b/g)) {
    if (Number(m[1]) < 15) hits.push(`fontSize:${m[1]}`);
  }
  for (const m of stripped.matchAll(/fontSize\s*:\s*([^,}\n]+)/g)) {
    const expr = m[1].trim();
    if (expr.includes("?")) {
      for (const bm of expr.matchAll(/(\d+(?:\.\d+)?)(px|em|rem)?\s*(?=:|$)/g)) {
        if (bm[2] === "rem") continue;
        if (bm[2] === "em" || Number(bm[1]) < 15) hits.push(`fontSize-expr:${expr}`);
      }
    }
    const clampIdx = expr.indexOf("clamp(");
    if (clampIdx >= 0) {
      for (const cm of expr.slice(clampIdx).matchAll(/(\d+(?:\.\d+)?)px/g)) {
        if (Number(cm[1]) < 15) hits.push(`fontSize-clamp:${expr}`);
      }
    }
  }
  for (const m of stripped.matchAll(/fontSize\s*:\s*["'`]([^"'`]+)["'`]/g)) {
    if (/[0-9.]em\b/.test(m[1]) && !/[0-9.]rem\b/.test(m[1])) hits.push(`fontSize-em:${m[1]}`);
    for (const px of m[1].matchAll(/(\d+(?:\.\d+)?)px/g)) {
      if (Number(px[1]) < 15) hits.push(`fontSize-px:${px[1]}`);
    }
  }
  for (const m of stripped.matchAll(/font-size\s*:\s*([^;}\n]+)/g)) {
    const v = m[1].trim();
    if (/[0-9.]em\b/.test(v) && !/[0-9.]rem\b/.test(v)) hits.push(`css-em:${v}`);
    for (const px of v.matchAll(/(\d+(?:\.\d+)?)px/g)) {
      if (Number(px[1]) < 15) hits.push(`css-px:${px[1]}`);
    }
  }
  for (const m of stripped.matchAll(/(?:^|[\s{;])font\s*:\s*([^;\n}"'`]+)/g)) {
    const v = m[1];
    if (v.includes("var(") && v.startsWith("var(")) continue;
    for (const sm of v.matchAll(/(\d+(?:\.\d+)?)(px|em)\b/g)) {
      if (sm[2] === "em" || Number(sm[1]) < 15) hits.push(`font-shorthand:${v.trim()}`);
    }
  }
  // Serif variables are only forbidden when consumed as a font family (JSX fontFamily / CSS font-family / font shorthand).
  const fontValues: string[] = [];
  for (const m of stripped.matchAll(/["']?fontFamily["']?\s*:\s*([^;}\n]+)/g)) fontValues.push(m[1]!);
  for (const m of stripped.matchAll(/(?<![\w-])["']?font-family["']?\s*:\s*([^;}\n]+)/g)) fontValues.push(m[1]!);
  for (const m of stripped.matchAll(/(?<![\w-])["']?font["']?\s*:\s*([^;}\n]+)/g)) fontValues.push(m[1]!);
  if (fontValues.some((v) => v.includes("--atelier-serif") || v.includes("--pf-serif"))) hits.push("ui-serif-var");
  // Tertiary/caption label tokens are only forbidden as text colour: JSX style `color` objects and CSS `color:` declarations.
  // Decorative uses such as stroke / fill / borderColor / backgroundColor stay allowed for icons and chrome.
  const colorValues: string[] = [];
  for (const m of stripped.matchAll(/(?<![\w-])["']?color["']?\s*:\s*([^;}\n]+)/g)) colorValues.push(m[1]!);
  if (colorValues.some((v) => v.includes("label-tertiary") || v.includes("label-caption"))) hits.push("tertiary-text-token");
  if (stripped.includes("color-mix(")) hits.push("color-mix");
  return hits;
}

function assertNoSub15InlineStyles(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("[style*='font-size']"))) {
    const raw = el.style.fontSize;
    if (!raw) continue;
    expect(Number.parseFloat(raw), `inline fontSize ${raw} on ${el.tagName}`).toBeGreaterThanOrEqual(15);
    expect(raw).not.toContain("em");
  }
}

const KR: KrCard = {
  krId: "kr_pe_visual",
  title: "夜景第三版成片",
  kind: "markdown",
  status: "pending_acceptance",
  streamId: "st-1",
  streamName: "视觉线",
  ownerAgentName: "剪辑伙伴",
  versions: [{ versionId: "v1", label: "V1", snapshotUrl: "/media/v1.md", createdAt: "2026-12-28T00:00:00Z", changeNote: "首版" }],
  currentVersionId: "v1",
  summaryText: "首版摘要说明",
  annotationCount: 0,
};

const DETAIL: DeliveryDetail = {
  kr: KR,
  activeVersion: KR.versions[0]!,
  annotations: [],
  markdownText: "正文段落内容",
};

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("S1-PE 视觉规范：静态红线与变异自证", () => {
  it("扫描器变异自证：对 <15px / em / 简写小字 / serif 字体 / 文字色 tertiary 坏样本响亮报错，对图标 stroke 与装饰色合规样本不误报", () => {
    const badLines = [
      'style={{ fontSize: 13 }}',
      'style={{ fontSize: compact ? 13.5 : 14.5 }}',
      '<span style={{ fontSize: "12px" }}>',
      '.x { font-size: 11.5px; }',
      '.x { font-size: 0.58em; }',
      '.x { font: 600 12px/1.4 system-ui, sans-serif; }',
      '.x { font: 14px Georgia, serif; }',
      'color: "var(--dsw-alias-label-tertiary)"',
      '.x { color: var(--dsw-alias-label-caption); }',
      'font-family: var(--atelier-serif)',
      'style={{ fontFamily: "var(--pf-serif)" }}',
    ];
    const bad = badLines.join("\n");
    const badHits = findVisualViolations(bad);
    // Every bad pattern must be caught individually.
    for (let i = 0; i < badLines.length; i++) {
      const single = findVisualViolations(badLines[i]!);
      expect(single.length, `mutant #${i} must be caught: ${badLines[i]}`).toBeGreaterThan(0);
    }
    // Aggregate scan: repeated categories coalesce into one tag (2 tertiary colour lines -> 1 tag, 2 serif lines -> 1 tag).
    expect(badHits).toContain("tertiary-text-token");
    expect(badHits).toContain("ui-serif-var");
    expect(badHits.length).toBeGreaterThanOrEqual(10);

    const good = [
      'style={{ fontSize: 15 }}',
      'style={{ fontSize: compact ? 15 : 16 }}',
      '.x { font-size: 15px; font-family: var(--sf-font-sans, system-ui, sans-serif); }',
      '.x { font: 500 15px/22px var(--sf-font-sans); }',
      'color: "var(--dsw-alias-label-secondary)"',
      '<svg style={{ stroke: "var(--dsw-alias-label-tertiary)" }}>',
      'icon: { stroke: "var(--dsw-alias-label-tertiary)", fill: "var(--dsw-alias-label-caption)" }',
      'style={{ borderColor: "var(--dsw-alias-label-tertiary)", backgroundColor: "var(--dsw-alias-label-caption)" }}',
      'style={{ fontFamily: "var(--sf-font-sans)" }}',
    ].join("\n");
    expect(findVisualViolations(good)).toEqual([]);
  });

  it("PE 域全部目标文件无 <15px 字号、无 em 字号、无衬线字体变量、无 tertiary 文字色、无 color-mix（不锁死文件绝对数量）", () => {
    expect(PE_SRC_WRITE.length).toBeGreaterThan(0);
    for (const core of ["src/client/delivery/DeliveryCard.tsx", "src/client/delivery/DeliveryReader.tsx", "src/client/onboarding/OnboardingWizard.tsx", "src/client/spectate/SpectateWindows.tsx"]) expect(PE_SRC_WRITE).toContain(core);
    for (const rel of PE_SRC_WRITE) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      expect(findVisualViolations(text), rel).toEqual([]);
    }
  });

  it("IN-015 域划分：官方宿主原生嵌入控件移出 15px 扫描，独立旁观窗与自有域下限及原检查全部保留", () => {
    expect(PE_SRC_WRITE).toContain("src/client/spectate/SpectateWindows.tsx");
    expect(PE_SRC_WRITE).toContain("src/client/spectate/SpectateMarkdown.tsx");
    expect(PE_SRC_WRITE).not.toContain("src/client/spectate/RowAction.tsx");
    expect(HOST_NATIVE_EMBEDDED_FILES).toEqual(expect.arrayContaining([
      "src/client/spectate/RowAction.tsx",
      "src/client/native-slots/SelectionForwardSlot.tsx",
    ]));
    for (const rel of HOST_NATIVE_EMBEDDED_FILES) {
      expect(PE_SRC_WRITE, rel).not.toContain(rel);
      expect(readFileSync(join(ROOT, rel), "utf8").length, rel).toBeGreaterThan(0);
    }
    // Own-domain floor still fails loudly on a sub-15 declaration (scanner mutation guard).
    expect(findVisualViolations('style={{ fontSize: 13 }}').length).toBeGreaterThan(0);
    expect(findVisualViolations('style={{ fontSize: 15 }}')).toEqual([]);
    expect(findVisualViolations(readFileSync(join(ROOT, "src/client/spectate/SpectateWindows.tsx"), "utf8"))).toEqual([]);
  });

  it("delivery 与 onboarding 样式表主按钮令牌收敛且无硬编码浅底块", () => {
    expect(DELIVERY_STYLES_TEXT).not.toContain("0.92em");
    expect(DELIVERY_STYLES_TEXT).toContain("--sf-btn-primary-bg");
    expect(DELIVERY_STYLES_TEXT).toContain("--sf-btn-primary-fg");
    expect(DELIVERY_STYLES_TEXT).toContain("--sf-btn-primary-hover-bg");
    expect(DELIVERY_STYLES_TEXT).not.toContain("var(--sf-btn-primary-hover,");

    // Onboarding must not re-declare global button base overrides that clobber controls.ts
    expect(ONBOARDING_CSS).not.toMatch(/^\s*\.sf-btn\s*\{/m);
    expect(ONBOARDING_CSS).not.toMatch(/^\s*\.sf-btn-primary\s*\{/m);
    expect(ONBOARDING_CSS).not.toMatch(/^\s*\.sf-btn-sm\s*\{/m);
    expect(ONBOARDING_CSS).not.toContain("sf-btn-lg");
    for (const badHex of ["#edf8f3", "#fff8eb", "#fff0ee", "#d3f0e2", "#f0faf5", "#f2f8f5", "#e7f3ff"]) {
      expect(ONBOARDING_CSS.toLowerCase()).not.toContain(badHex);
    }
    expect(ONBOARDING_CSS).toContain("var(--sf-ok-soft, #e3f7ef)");
    expect(ONBOARDING_CSS).toContain("var(--sf-warn-soft, #fff3df)");
    const wizardSrc = readFileSync(join(ROOT, "src/client/onboarding/OnboardingWizard.tsx"), "utf8");
    expect(wizardSrc).toContain("var(--sf-danger-soft)");
    expect(wizardSrc).toContain("var(--sf-ok-soft)");
    for (const badInline of ["#fff0ee", "#d3f0e2", "#145c45", "#a32e24"]) {
      expect(wizardSrc.toLowerCase()).not.toContain(badInline);
    }
  });

  it("3 个 data-sf-cap 字面量锚点原样保留", () => {
    const capOf = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
    expect(capOf("src/client/delivery/DecisionControls.tsx")).toContain('data-sf-cap="delivery.accept"');
    expect(capOf("src/client/delivery/DecisionControls.tsx")).toContain('data-sf-cap="delivery.reject"');
    expect(capOf("src/client/delivery/DeliveryCard.tsx")).toContain('data-sf-cap="library.m29.save-to-shelf"');
  });
});

describe("R-48 G8 agent / companion / delivery 主题令牌收口", () => {
  it("delivery host 预设全模式只输出 --sf-* 运行时映射；cinema / paper 仅在显式选择时保留固定艺术板", () => {
    const hostVars = DELIVERY_THEME_PRESETS.host.vars;
    for (const mode of ["light", "dark", "auto"] as const) {
      // 旧行为 host+light→paper、host+dark→cinema 会让自定义主题失效；现在任何模式都必须回到 --sf-* 映射。
      expect(presetVarsFor("host", mode)).toEqual(hostVars);
      for (const [key, value] of Object.entries(hostVars)) {
        expect(value, `${mode} ${key}`).toMatch(/^var\(--sf-/);
      }
    }
    expect(presetVarsFor("host", "light")["--dl-panel"]).toBe("var(--sf-surface, #ffffff)");
    expect(presetVarsFor("host", "dark")["--dl-bg"]).toBe("var(--sf-bg, #f6f7f9)");
    expect(presetVarsFor("host", "auto")["--dl-ink-3"]).toContain("--sf-ink-3");
    expect(presetVarsFor("host", "auto")["--dl-accent-ink"]).toContain("--sf-btn-primary-fg");
    // 显式艺术预设不被移除：固定板仅在用户明确选择 cinema / paper 时生效。
    expect(presetVarsFor("cinema", "light")["--dl-bg"]).toBe("#12151d");
    expect(presetVarsFor("paper", "dark")["--dl-bg"]).toBe("#f7f4ee");
    expect(DELIVERY_STYLES_TEXT).not.toContain("color-mix(");
    expect(DELIVERY_STYLES_TEXT).toContain("var(--sf-focus-halo, rgba(7, 92, 99, 0.18))");
  });

  it("agent 固定浅绿/浅紫/浅蓝气泡、来源链接与房间纸色收口为 --sf-*，球体艺术色保留", () => {
    expect(ORB_CSS).toContain(".sf-orb-msg--user { align-self: flex-end; background: var(--sf-accent-soft, #e4f0ff); color: var(--sf-ink, #122c4f); }");
    expect(ORB_CSS).toContain("color: var(--sf-accent, #1b62c9);");
    expect(HOME_CSS).toContain("border: 1px solid var(--sf-ok-border, #a8d8c8);");
    expect(HOME_CSS).toContain("background: var(--sf-ok-soft, #edf9f4);");
    expect(HOME_CSS).toContain("color: var(--sf-ok, #145c45);");
    expect(HOME_CSS).toContain("border-left: 3px solid var(--sf-accent, #7c5cd6);");
    expect(HOME_CSS).toContain("background: var(--sf-accent-soft, rgba(124, 92, 214, 0.09));");
    for (const oldFixed of ["background: #edf9f4", "border: 1px solid #c9bdf0", "border-left: 3px solid #7c5cd6", "background: #16856b"]) {
      expect(HOME_CSS, oldFixed).not.toContain(oldFixed);
    }
    for (const oldFixed of ["background: #e4f0ff", "color: #1b62c9", "background: #d9452b"]) {
      expect(ORB_CSS, oldFixed).not.toContain(oldFixed);
    }
    // 随身球按钮本体是品牌艺术（金鲸），保留；角标/隐藏按钮等普通控件走 --sf-*。
    expect(ORB_CSS).toContain("background: linear-gradient(145deg, #1b73d8 0%, #144fa6 65%, #123c7c 100%);");
    expect(ORB_OVERLAY_CSS).toContain("background: radial-gradient(circle at 32% 26%, var(--sf-accent) 0%, var(--sf-btn-primary-bg) 58%, var(--sf-btn-primary-hover-bg) 100%);");
    expect(ORB_OVERLAY_CSS).toContain("color: var(--sf-btn-primary-fg);");
    expect(ORB_OVERLAY_CSS).toContain("background: var(--sf-surface);");
    expect(ORB_OVERLAY_CSS).toContain("background: var(--sf-surface-hover);");
    expect(ORB_OVERLAY_CSS).not.toMatch(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/);
    expect(roomStyle).not.toContain("--folio-fibre");
    expect(roomStyle).not.toContain("--atelier-");
    expect(roomStyle).toContain("background:var(--sf-surface,#ffffff)");
    expect(roomStyle).toContain("color:var(--sf-accent,#0f6f74)");
  });

  it("companion 海景艺术保留；普通控件焦点光晕/卡片阴影走 --sf-*", () => {
    // 海景插画舞台保留固定调色板。
    expect(homeStyles).toContain("--sky:#65baca; --air:#d2eadd; --sun:#ffe2ad;");
    expect(homeStyles).toContain("box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.18)),var(--sf-shadow-md,0 8px 25px #12313a11)");
    expect(homeStyles).toContain("box-shadow:var(--sf-shadow-sm,0 6px 18px #12313a0b)");
    for (const css of [selfStyles, coreMemoryStyles, toolCapabilitiesStyles]) {
      expect(css).toContain("var(--sf-focus-halo,rgba(7,92,99,0.18))");
    }
  });
});

describe("S1-PE 弹窗与按钮 DOM 级契约", () => {
  it("DeliveryCard 标题 ≥15px 阶梯字号；宽屏审片弹窗只保留底座唯一「关闭」×，无内层重复关闭按钮", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: DETAIL })));
    const view = render(h(DeliveryCard, { kr: KR, density: "compact", apiBase: "/pe-api" }));
    const titleEl = screen.getByText(KR.title).closest("strong") as HTMLElement;
    expect(Number.parseFloat(titleEl.style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(Number.parseFloat(titleEl.style.fontSize)).toBeLessThanOrEqual(18);

    view.rerender(h(DeliveryCard, { kr: KR, density: "full", apiBase: "/pe-api" }));
    fireEvent.click(screen.getByTestId(`open-reader-${KR.krId}`));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    await waitFor(() => expect(within(dialog).getByTestId("delivery-reader")).toBeTruthy());
    await waitFor(() => expect(within(dialog).queryByText("正在加载成果预览…")).toBeNull());
    // Old code passed onClose into inner DeliveryReader -> extra aria-label="关闭审片" button existed inside dialog.
    expect(within(dialog).queryByRole("button", { name: "关闭审片" })).toBeNull();
    expect(within(dialog).getAllByRole("button", { name: "关闭" })).toHaveLength(1);
    assertNoSub15InlineStyles(dialog as HTMLElement);
  });

  it("DeliveryReader 内嵌宽屏 StandardDialog 只留底座 ×，且内部内联字号全 ≥15px", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: DETAIL })));
    render(h(DeliveryReader, { detail: DETAIL, density: "compact", sidebarRight: null, apiBase: "/pe-api" }));
    fireEvent.click(screen.getByTestId("open-in-float"));
    const dialog = await screen.findByRole("dialog", { name: /宽屏审片/ });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(within(dialog).queryByRole("button", { name: "关闭审片" })).toBeNull();
    expect(within(dialog).getAllByRole("button", { name: "关闭" })).toHaveLength(1);
    assertNoSub15InlineStyles(dialog as HTMLElement);
  });

  it("DecisionControls 主行动唯一 sf-btn-primary，退回降 secondary 且保留 data-sf-cap", () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    render(h(DecisionControls, { kr: KR }));
    const accept = screen.getByTestId(`accept-kr-${KR.krId}`);
    expect(accept.getAttribute("data-sf-cap")).toBe("delivery.accept");
    expect(accept.classList.contains("sf-btn")).toBe(true);
    expect(accept.classList.contains("sf-btn-primary")).toBe(true);

    const rejectOpen = screen.getByTestId(`open-reject-${KR.krId}`);
    expect(rejectOpen.getAttribute("data-sf-cap")).toBe("delivery.reject");
    expect(rejectOpen.classList.contains("sf-btn")).toBe(true);
    expect(rejectOpen.classList.contains("sf-btn-primary")).toBe(false);
    expect(rejectOpen.classList.contains("sf-btn-danger")).toBe(false);

    fireEvent.click(rejectOpen);
    const input = screen.getByLabelText("退回理由") as HTMLInputElement;
    expect(input.style.outline).toBe("none");
    const confirm = screen.getByTestId(`confirm-reject-${KR.krId}`) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.classList.contains("sf-btn")).toBe(true);
    expect(confirm.classList.contains("sf-btn-danger")).toBe(true);
    expect(confirm.classList.contains("sf-btn-sm")).toBe(false);
    fireEvent.change(input, { target: { value: "字幕需要再检查一遍" } });
    expect(confirm.disabled).toBe(false);
  });

  it("ZipPdfPreview 不再写死 #ffffff 白底 iframe 容器", () => {
    render(h(ZipPdfPreview, { detail: { ...DETAIL, kr: { ...KR, kind: "zip_pdf" }, pdfUrl: "https://example.test/a.pdf" } }));
    const iframe = screen.getByTitle("PDF 预览") as HTMLIFrameElement;
    expect(iframe.style.background).toContain("var(--sf-surface");
    expect(iframe.style.background.toLowerCase()).not.toContain("#ffffff");
  });

  it("OnboardingWizard 短确认弹窗主按钮入 footer 且全窗唯一 primary，硬编码绿字改主题令牌", () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    const draft: ProjectDraft = {
      draftId: "d1",
      name: "漫剧项目",
      goalText: "完成第一集",
      selected: true,
      worklines: [],
      recommendedBots: [],
      sessions: [],
    };
    render(h(OnboardingWizard, { initialStep: 3, initialRunId: "run-1", initialDrafts: [draft] }));
    fireEvent.click(screen.getByTestId("open-commit-confirm"));
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("data-sf-layout")).toBe("confirm");
    const submit = screen.getByTestId("confirm-commit-submit");
    expect(submit.closest(".sf-dialog-foot")).toBeTruthy();
    expect(dialog.contains(submit)).toBe(true);
    expect(dialog.querySelectorAll(".sf-btn-primary")).toHaveLength(1);
  });

  it("OnboardingWizard 第 1 屏本地免费提示使用 --sf-ok 主题变量而非写死 #145c45", () => {
    render(h(OnboardingWizard, { initialStep: 1 }));
    const tip = screen.getByTestId("local-free-tip") as HTMLElement;
    expect(tip.style.color).toContain("var(--sf-ok)");
    expect(Number.parseFloat(tip.style.fontSize)).toBeGreaterThanOrEqual(15);
  });

  it("IngestProgressCard 初建预览弹窗「确认收进海底书房」固定在 footer 且唯一 primary", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      ok: true,
      data: {
        runId: "r1",
        status: "ready_for_confirm",
        directoryName: "资料目录",
        notesPreview: [{ id: "n1", title: "主题笔记", sourceFile: "a.md", selected: true, tags: [] }],
        memoryPreview: [],
      },
    })));
    render(h(IngestProgressCard, { runId: "r1", initialPollMs: 60000 }));
    await waitFor(() => expect((screen.getByTestId("ingest-open-preview-btn") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("ingest-open-preview-btn"));
    const dialog = await screen.findByRole("dialog");
    const confirm = screen.getByTestId("confirm-ingest-btn");
    expect(confirm.closest(".sf-dialog-foot")).toBeTruthy();
    expect(dialog.contains(confirm)).toBe(true);
    expect(dialog.querySelectorAll(".sf-btn-primary")).toHaveLength(1);
  });

  it("DirectoryIngestModal「开始整理」入 footer 且全窗唯一 primary", () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    render(h(DirectoryIngestModal, { open: true, onClose: vi.fn() }));
    const dialog = screen.getByRole("dialog");
    const start = screen.getByTestId("start-ingest-btn");
    expect(start.closest(".sf-dialog-foot")).toBeTruthy();
    expect(dialog.contains(start)).toBe(true);
    expect(dialog.querySelectorAll(".sf-btn-primary")).toHaveLength(1);
  });
});

describe("S1-PE 共享选择器与旁观窗底线", () => {
  it("ModelPicker 下拉菜单项与搜索框字号 ≥15px", () => {
    const catalog: LlmModelsCatalogDto = {
      defaultSelection: { provider: "p1", model: "m1" },
      providers: [{ id: "p1", name: "供应商甲", models: [{ id: "m1", name: "模型一号", ref: "p1/m1" }] }],
    };
    render(h(ModelPicker, { value: "model:dsh-default", catalog, onChange: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "选择模型" }));
    const listbox = screen.getByRole("listbox");
    assertNoSub15InlineStyles(listbox as HTMLElement);
    for (const opt of within(listbox).getAllByRole("option")) {
      for (const span of Array.from(opt.querySelectorAll("span"))) {
        if (span.style.fontSize) expect(Number.parseFloat(span.style.fontSize)).toBeGreaterThanOrEqual(15);
      }
    }
    const search = screen.getByPlaceholderText("搜索模型或供应商…") as HTMLInputElement;
    expect(search.classList.contains("sf-input")).toBe(true);
    expect(Number.parseFloat(search.style.fontSize)).toBeGreaterThanOrEqual(15);

  });

  it("RuntimePicker 标签与来源说明全部 15px 且 select 挂 sf-input 单层 focus", () => {
    render(h(RuntimePicker, {
      options: [{ deviceId: "dev1", deviceLabel: "本机", agents: [{ agentId: "ag1", agentLabel: "Agent 甲", models: ["m1"] }] }],
      source: "inherited",
    }));
    expect(screen.getByTestId("runtime-source-label").style.fontSize).toBe("15px");
    for (const testId of ["runtime-device-select", "runtime-agent-select", "runtime-model-select"]) {
      const sel = screen.getByTestId(testId) as HTMLSelectElement;
      expect(sel.classList.contains("sf-input")).toBe(true);
      expect(sel.style.outline).toBe("none");
      expect(Number.parseFloat(sel.style.fontSize)).toBeGreaterThanOrEqual(15);
    }
  });

  it("旁观黑窗保持非模态 aria-modal=false、外层 pointerEvents:none 穿透、字号与 maxHeight 常量不变", () => {
    const w = {
      sessionId: "s-pe",
      title: "旁观测试会话",
      x: 0,
      y: 0,
      width: 400,
      height: 360,
      z: 1,
      collapsed: false,
      pinned: false,
      follow: false,
      loadState: "ready",
      errorMessage: null,
      blocks: [{ kind: "assistant", id: "b1", text: "普通正文", streaming: false }],
      status: { phase: "idle", label: "空闲" },
      revision: 1,
      sending: false,
      sendReceipt: null,
      sendReceiptOk: null,
      revealedStartIndex: 0,
      revealedUnitCount: 1,
      hasMore: false,
      loadingOlder: false,
      previewActive: false,
    } as const;
    const snapshot = { windows: [w] };
    const manager = {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      toggleFollow: vi.fn(),
      requestOlder: vi.fn(() => false),
      close: vi.fn(),
      closeAll: vi.fn(),
      move: vi.fn(),
      resize: vi.fn(),
    } as unknown as SpectateManager;

    const { container } = render(h(SpectateOverlayHost, { manager }));
    const root = container.querySelector("[data-spectate-root]") as HTMLElement;
    expect(root.style.pointerEvents).toBe("none");
    const win = container.querySelector("[data-spectate-window]") as HTMLElement;
    expect(win.style.pointerEvents).toBe("auto");
    expect(win.getAttribute("role")).toBe("dialog");
    expect(win.getAttribute("aria-modal")).toBe("false");
    expect(win.style.maxHeight).toBe("min(360px, 44vh)");
    assertNoSub15InlineStyles(win);
  });

  it("SpectateMarkdown 标题字号收敛到 18/16/15 阶梯且 FONT_SIZE=15 不变", () => {
    const { container } = render(h(SpectateMarkdown, { text: "# 一级标题\n### 三级标题\n正文" }));
    const texts = Array.from(container.querySelectorAll<HTMLElement>("div")).filter((d) => d.style.fontSize);
    const sizes = texts.map((d) => d.style.fontSize);
    expect(sizes).toContain("18px");
    expect(sizes).toContain("16px");
    expect(sizes).toContain("15px");
    expect(sizes).not.toContain("17px");
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.fontSize).toBe("15px");
  });
});
