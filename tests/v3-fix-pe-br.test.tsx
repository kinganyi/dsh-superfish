// @vitest-environment jsdom
/**
 * FIX-PE-BR（PE 盲审 3 Orange + 2 Yellow）回归：
 * - O-1 无 `.sf-root` 祖先时 IngestDockCards 自持 SfSurfaceScope，完成态/回滚样式令牌可用；
 * - O-2 delivery ok/warn/danger 前景/背景同源配对，浅/深与各预设回退对比度数值 ≥4.5:1；
 * - O-3 最终确认/回滚按钮具备 sf-btn-danger，入口级退回仍为 secondary；
 * - Y-1 SamplePreviewWorkbench 冷启动页签补齐完整令牌作用域（浅/深同步）与 sf-input 焦点环；
 * - 真实点击弹窗右上角「关闭」按钮后弹窗从 DOM 移除。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h, type ComponentType } from "react";
import { registerOnboardingEntries } from "../src/client/onboarding/registerOnboarding.ts";
import { addIngestRun, removeIngestRun } from "../src/client/onboarding/ingestRunStore.ts";
import { ONBOARDING_CSS } from "../src/client/onboarding/styles.ts";
import { DeliveryCard } from "../src/client/delivery/DeliveryCard.tsx";
import { DeliveryReader } from "../src/client/delivery/DeliveryReader.tsx";
import { DecisionControls } from "../src/client/delivery/DecisionControls.tsx";
import { DELIVERY_STYLES_TEXT, DELIVERY_THEME_PRESETS } from "../src/client/delivery/styles.ts";
import { DARK_TOKENS, LIGHT_TOKENS } from "../src/client/theme.ts";
import { SAMPLE2_DEFAULT_CONTEXT_CARD, SAMPLE2_DEFAULT_STEERING_DATA } from "../src/client/surface-dsh/sample2-defaults.ts";
import type { DeliveryDetail, KrCard } from "../src/client/delivery/types.ts";

const ROOT = process.cwd();
const API = "/fpe-api";
const DOCK_RUN_ID = "fpe-dock-run-1";

const KR: KrCard = {
  krId: "kr_fpe",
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

const COMPARE_DETAIL: DeliveryDetail = {
  ...DETAIL,
  compareSummary: {
    fromVersionLabel: "V3",
    toVersionLabel: "V4",
    declaredDoneCount: 0,
    declaredOpenCount: 1,
    items: [{ annotationId: "cmp_bgm", body: "BGM 在第 30 秒盖过人声", authorClaim: "open", verifiedByOwner: false }],
  },
};

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

type RGB = readonly [number, number, number];

function hexToRgb(hex: string): RGB {
  const raw = hex.trim().replace(/^#/, "");
  return [parseInt(raw.slice(0, 2), 16), parseInt(raw.slice(2, 4), 16), parseInt(raw.slice(4, 6), 16)];
}

function parseRgba(value: string): readonly [number, number, number, number] | null {
  const m = value.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const parts = m[1]!.split(",").map((p) => Number(p.trim()));
  if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
  const alpha = parts.length >= 4 && Number.isFinite(parts[3]) ? parts[3]! : 1;
  return [parts[0]!, parts[1]!, parts[2]!, alpha];
}

function composite(fg: readonly [number, number, number, number], bg: RGB): RGB {
  return [0, 1, 2].map((i) => Math.round(fg[i]! * fg[3] + bg[i]! * (1 - fg[3]))) as unknown as RGB;
}

function linearChannel(v: number): number {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: RGB): number {
  return 0.2126 * linearChannel(rgb[0]) + 0.7152 * linearChannel(rgb[1]) + 0.0722 * linearChannel(rgb[2]);
}

function contrastRatio(a: RGB, b: RGB): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Resolve a preset var chain as it resolves with NO SfSurfaceScope (every `var(--x, fallback)` -> fallback). */
function resolveFallback(value: string): string {
  let out = value.trim();
  for (let i = 0; i < 8 && out.includes("var("); i++) {
    const next = out.replace(/var\(--[a-z0-9-]+,\s*([^()]+(?:\([^()]*\)[^()]*)*)\)/gi, (_m, fb: string) => fb.trim());
    if (next === out) break;
    out = next;
  }
  return out;
}

function makeDockComponent(): { readonly DockCards: ComponentType; readonly dispose: () => void } {
  let captured: unknown = null;
  const ctx = {
    slots: {
      inject(_slot: string, factory: () => unknown): unknown {
        return factory();
      },
      register(options: Record<string, unknown>, component: unknown): unknown {
        if (options.id === "superfish-ingest-runs") captured = component;
        return () => {};
      },
    },
  };
  const dispose = registerOnboardingEntries(ctx);
  expect(typeof captured).toBe("function");
  return { DockCards: captured as ComponentType, dispose };
}

function installWorkbenchFetch(): void {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const respond = (data: unknown) => jsonResponse({ ok: true, data, error: null });
    if (url.includes("/preview-feedback")) {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
        return respond({ saved: true, feedback: { [body.choiceKey]: body.optionValue } });
      }
      return respond({});
    }
    if (url.includes("/home/inbox")) return respond({ items: [] });
    if (url.includes("/context-card")) return respond(SAMPLE2_DEFAULT_CONTEXT_CARD);
    if (url.includes("/steering-panel")) return respond(SAMPLE2_DEFAULT_STEERING_DATA);
    if (url.includes("/runtime-options")) return respond({ options: [] });
    if (url.includes("/home/overview")) {
      return respond({
        personaVersion: "v3",
        onlineLabel: "在线",
        capabilitySummary: { mounted: 0, needConfirm: 0 },
        bodies: [],
        greeting: "欢迎回来",
        inboxCounts: { artifact: 0, grant: 0, memory: 0, question: 0 },
        pinnedProjects: [],
        portraitAssetMap: {},
      });
    }
    return respond({});
  });
  vi.stubGlobal("fetch", mock);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.removeAttribute("data-ds-dark-theme");
  removeIngestRun(DOCK_RUN_ID);
});

describe("FIX-PE-BR O-1 停靠区主题作用域与安全回退", () => {
  it("无 .sf-root 祖先时 IngestDockCards 自持 SfSurfaceScope 令牌，完成态合法且回滚为 danger 按钮", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      ok: true,
      data: {
        runId: DOCK_RUN_ID,
        status: "completed",
        directoryName: "资料目录",
        totalFiles: 4,
        skippedCount: 1,
        pendingFiles: 0,
        processedCount: 3,
        progressPercent: 100,
        importedDocsCount: 2,
        importedMemoryCount: 1,
      },
    })));
    const { DockCards, dispose } = makeDockComponent();
    addIngestRun(DOCK_RUN_ID);
    try {
      expect(document.querySelector(".sf-root")).toBeNull();
      const { container } = render(h(DockCards));
      expect(container.querySelectorAll(".sf-root").length).toBe(1);

      const dock = screen.getByTestId("ingest-dock-cards");
      const scope = dock.closest(".sf-root.sf-surface-scope") as HTMLElement;
      expect(scope).toBeTruthy();
      expect(scope).not.toBe(dock);
      expect(scope.classList.contains("sf-atlas")).toBe(true);
      expect(scope.getAttribute("data-density")).toBe("compact");
      expect(scope.getAttribute("data-zone")).toBe("library");
      expect(scope.getAttribute("data-surface")).toBe("card");
      expect(scope.getAttribute("data-theme")).toBe("light");
      expect(scope.style.getPropertyValue("--sf-ok-soft").trim()).toBe("#e4fbf1");
      expect(scope.style.getPropertyValue("--sf-ok-border").trim()).toBe("#7ce3b8");
      expect(scope.style.getPropertyValue("--sf-ink").trim()).toBe("#101b33");
      expect(scope.style.getPropertyValue("--sf-danger").trim()).toBe("#d02b1f");
      expect(scope.style.getPropertyValue("--sf-warn-soft").trim()).toBe("#fff6dc");
      expect(scope.style.getPropertyValue("--sf-warn-border").trim()).toBe("#fcd77f");
      expect(scope.style.getPropertyValue("--sf-danger-border").trim()).toBe("#fda29b");
      expect(scope.style.getPropertyValue("--sf-surface").trim()).toBe("#ffffff");

      const completed = await screen.findByTestId("ingest-completed-box");
      expect(scope.contains(completed)).toBe(true);
      expect(completed.classList.contains("sf-ob-report")).toBe(true);

      const rollback = screen.getByTestId("ingest-rollback-btn");
      expect(rollback.classList.contains("sf-btn")).toBe(true);
      expect(rollback.classList.contains("sf-btn-danger")).toBe(true);
      expect(rollback.classList.contains("sf-btn-sm")).toBe(true);
      const openLibrary = screen.getByTestId("ingest-open-library-btn");
      expect(openLibrary.classList.contains("sf-btn-primary")).toBe(true);
      expect(openLibrary.classList.contains("sf-btn-danger")).toBe(false);

      // 收起按钮行为保持：移除唯一 run 后整棵停靠树消失。
      fireEvent.click(screen.getByRole("button", { name: "收起这张进度卡" }));
      await waitFor(() => expect(screen.queryByTestId("ingest-dock-cards")).toBeNull());
    } finally {
      dispose();
    }
  });

  it("安全回退：报告/隐私/警示块与卡片内联错误色均带浅色兜底", () => {
    expect(ONBOARDING_CSS).toContain("border: 1px solid var(--sf-ok-border, #b2e5d2)");
    expect(ONBOARDING_CSS).toContain("background: var(--sf-ok-soft, #e3f7ef)");
    expect(ONBOARDING_CSS).toContain("color: var(--sf-ink, #16242c)");
    expect(ONBOARDING_CSS).toContain("border: 1px solid var(--sf-warn-border, #f9d593)");
    expect(ONBOARDING_CSS).toContain("background: var(--sf-warn-soft, #fff3df)");
    const cardSrc = readFileSync(join(ROOT, "src/client/onboarding/IngestProgressCard.tsx"), "utf8");
    expect(cardSrc).not.toContain('color: "var(--sf-danger)"');
    expect(cardSrc).toContain('color: "var(--sf-danger, #ba392e)"');
  });
});

describe("FIX-PE-BR O-2 对比度数值与同源配对", () => {
  it("ok/warn/danger 前景背景同源配对；浅/深与各预设回退对比度均 ≥4.5:1", () => {
    const rule = (selector: string): string => {
      const idx = DELIVERY_STYLES_TEXT.indexOf(selector);
      expect(idx, selector).toBeGreaterThanOrEqual(0);
      const open = DELIVERY_STYLES_TEXT.indexOf("{", idx);
      const close = DELIVERY_STYLES_TEXT.indexOf("}", open);
      return DELIVERY_STYLES_TEXT.slice(open + 1, close);
    };
    const badgeOk = rule('.sf-dl-badge[data-tone="ok"]');
    expect(badgeOk).toContain("background: var(--sf-ok-soft, var(--dl-ok-soft))");
    expect(badgeOk).toContain("color: var(--sf-ok, var(--dl-ok))");
    const noticeOk = rule(".sf-dl-notice-ok");
    expect(noticeOk).toContain("background: var(--sf-ok-soft, var(--dl-ok-soft))");
    expect(noticeOk).toContain("color: var(--sf-ok, var(--dl-ok))");
    const badgeWarn = rule('.sf-dl-badge[data-tone="warn"]');
    expect(badgeWarn).toContain("background: var(--sf-warn-soft, var(--dl-accent-soft))");
    expect(badgeWarn).toContain("color: var(--sf-warn, var(--dl-warn))");
    const badgeDanger = rule('.sf-dl-badge[data-tone="danger"]');
    expect(badgeDanger).toContain("background: var(--sf-danger-soft, var(--dl-danger-soft))");
    expect(badgeDanger).toContain("color: var(--sf-danger, var(--dl-danger))");
    const noticeErr = rule(".sf-dl-notice-err");
    expect(noticeErr).toContain("background: var(--sf-danger-soft, var(--dl-danger-soft))");
    expect(noticeErr).toContain("color: var(--sf-danger, var(--dl-danger))");

    // Scope-provided paired tokens (SfSurfaceScope light/dark).
    for (const [label, palette] of [["light", LIGHT_TOKENS], ["dark", DARK_TOKENS]] as const) {
      expect(contrastRatio(hexToRgb(palette.ok), hexToRgb(palette.okSoft)), `${label} ok`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hexToRgb(palette.warn), hexToRgb(palette.warnSoft)), `${label} warn`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hexToRgb(palette.danger), hexToRgb(palette.dangerSoft)), `${label} danger`).toBeGreaterThanOrEqual(4.5);
    }
    // Per-preset fallback pairs (no SfSurfaceScope: soft colours composited over preset panel).
    for (const preset of Object.values(DELIVERY_THEME_PRESETS)) {
      const vars = preset.vars;
      const panel = hexToRgb(resolveFallback(vars["--dl-panel"]!));
      const bgOf = (key: string): RGB => {
        const resolved = resolveFallback(vars[key]!);
        const rgba = parseRgba(resolved);
        return rgba ? composite(rgba, panel) : hexToRgb(resolved);
      };
      expect(contrastRatio(hexToRgb(resolveFallback(vars["--dl-ok"]!)), bgOf("--dl-ok-soft")), `${preset.key} ok fallback`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hexToRgb(resolveFallback(vars["--dl-warn"]!)), bgOf("--dl-accent-soft")), `${preset.key} warn fallback`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hexToRgb(resolveFallback(vars["--dl-danger"]!)), bgOf("--dl-danger-soft")), `${preset.key} danger fallback`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("FIX-PE-BR O-3 危险确认按钮层级", () => {
  it("DecisionControls 最终确认退回为 danger，入口级退回仍为 secondary", () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    render(h(DecisionControls, { kr: KR }));
    const rejectEntry = screen.getByTestId(`open-reject-${KR.krId}`);
    expect(rejectEntry.classList.contains("sf-btn")).toBe(true);
    expect(rejectEntry.classList.contains("sf-btn-danger")).toBe(false);
    fireEvent.click(rejectEntry);
    const confirmReject = screen.getByTestId(`confirm-reject-${KR.krId}`);
    expect(confirmReject.classList.contains("sf-btn")).toBe(true);
    expect(confirmReject.classList.contains("sf-btn-danger")).toBe(true);
    expect(confirmReject.classList.contains("sf-btn-sm")).toBe(false);
  });

  it("DeliveryReader 版本对比最终确认退回为 danger（工具条 sm 尺寸），入口级退回与确认已改好不带 danger", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    render(h(DeliveryReader, { detail: COMPARE_DETAIL, apiBase: API }));
    fireEvent.click(screen.getByTestId("compare-v3-v4-btn"));
    const panel = await screen.findByTestId("compare-panel");
    const entry = within(panel).getByTestId("reject-annotation-btn-cmp_bgm");
    expect(entry.classList.contains("sf-btn-danger")).toBe(false);
    expect(within(panel).getByTestId("confirm-annotation-cmp_bgm").classList.contains("sf-btn-danger")).toBe(false);
    fireEvent.click(entry);
    const confirm = await within(panel).findByTestId("confirm-reject-annotation-cmp_bgm");
    expect(confirm.classList.contains("sf-btn")).toBe(true);
    expect(confirm.classList.contains("sf-btn-danger")).toBe(true);
    expect(confirm.classList.contains("sf-btn-sm")).toBe(true);
  });
});

describe("FIX-PE-BR 弹窗真实关闭交互", () => {
  it("点击 DeliveryCard 宽审片弹窗右上角 aria-label=关闭 后弹窗从 DOM 移除", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: DETAIL })));
    render(h(DeliveryCard, { kr: KR, density: "full", apiBase: API }));
    fireEvent.click(screen.getByTestId(`open-reader-${KR.krId}`));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByTestId("delivery-reader")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("点击 DeliveryReader 内嵌宽屏浮窗右上角 aria-label=关闭 后弹窗从 DOM 移除", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: DETAIL })));
    render(h(DeliveryReader, { detail: DETAIL, density: "compact", sidebarRight: null, apiBase: API }));
    fireEvent.click(screen.getByTestId("open-in-float"));
    const dialog = await screen.findByRole("dialog", { name: /宽屏审片/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /宽屏审片/ })).toBeNull());
  });
});
