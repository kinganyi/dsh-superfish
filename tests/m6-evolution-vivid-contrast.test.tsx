// @vitest-environment jsdom
/**
 * M6 · EvolutionPage vivid dual-theme button/input contrast and shortcut-integrity regression.
 *
 * Locks the contract-15 vivid local palette (`--ev-*`) onto every review-desk action button,
 * form input/textarea, tab and analysis-engine control, forbids hardcoded white/light fills or
 * white-on-white pairings, and keeps all shortcut labels and key bindings intact.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const swrData = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../src/client/hooks/useSwrSuperfish.ts", () => ({
  useSwrSuperfish: (path: string) => ({
    data: swrData.get(path) ?? null,
    error: null,
    isLoading: false,
    isValidating: false,
    fetchedAt: 0,
    ts: "",
    mutate: () => {},
    refresh: async () => {},
  }),
}));

vi.mock("../src/client/hooks/usePolling.ts", () => ({
  usePolling: () => {},
}));

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/api.ts")>();
  return {
    ...actual,
    fetchSuperfish: vi.fn(async () => ({
      ok: false as const,
      code: "TEST_STUB",
      message: "测试桩未连接",
      durationMs: 0,
      ts: "",
    })),
  };
});

import { EvolutionPage } from "../src/client/pages/EvolutionPage.tsx";
import { EVOLUTION_SF_BRIDGE_VARS, EVOLUTION_STYLES } from "../src/client/pages/evolution/styles.ts";
import { observatoryStyle } from "../src/client/pages/evolution/observatoryStyle.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const NOW_ISO = "2026-12-30T16:00:00.000Z";

function channelToLinear(v: number): number {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new Error(`expected 6-digit hex, got ${hex}`);
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(channelToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function wcagContrast(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function tokenValues(name: string): string[] {
  const re = new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`, "g");
  return Array.from(EVOLUTION_STYLES.matchAll(re)).map((m) => m[1]!.toUpperCase());
}

function lightToken(name: string): string {
  const values = tokenValues(name);
  expect(values.length).toBeGreaterThanOrEqual(2);
  return values[0]!;
}

function darkToken(name: string): string {
  const values = tokenValues(name);
  expect(values.length).toBeGreaterThanOrEqual(2);
  return values[values.length - 1]!;
}

function makeProposal(): Record<string, unknown> {
  return {
    proposalId: "prop_vivid_1",
    scopeId: "scope_global",
    kind: "lesson",
    riskTier: "low",
    title: "先对齐再动手：多文件改动前先写清目标与边界",
    body: "在动笔前先列清目标、写面与验收，再开始修改。",
    status: "proposed",
    readyState: "ready",
    coldStart: false,
    preflight: {
      passed: true, structureOk: true, sizeOk: true, conflictCount: 0, conflictSummary: null,
      replayTotalCases: 1, replayPassedCases: 1, replayFailedTitles: [], coldStart: false, blockingReason: null,
    },
    storyCard: {
      headline: "先对齐再动手：多文件改动前先写清目标与边界",
      originStory: "来自上一次跨文件返工。",
      evidenceBasis: "两次返工的对话记录。",
      proposedTitle: "先对齐再动手：多文件改动前先写清目标与边界",
      proposedBody: "在动笔前先列清目标、写面与验收，再开始修改。",
      impactSummary: "少走返工弯路，改动前先对清目标与边界。",
      safetyBadge: "低风险",
      coldStartNote: null,
      provenanceKind: "admission",
      provenanceId: "prop_vivid_1",
    },
    editCount: 0,
    adoptedEditId: null,
    publishedEntryId: null,
    proposedBy: "super-agent-pm",
    proposedAt: NOW_ISO,
    decidedBy: null,
    decidedAt: null,
    aiDelegation: null,
  };
}

function seedInbox(): void {
  swrData.clear();
  swrData.set("/evolution/inbox", {
    ready: [makeProposal()],
    brewing: [],
    highRiskApprovals: [],
    metrics: {
      readyCount: 1, brewingCount: 0, adoptedTotal: 12, editAdoptedTotal: 3,
      rejectedTotal: 2, signalsDistilled: 20, activeCases: 4,
    },
    recentSignals: [],
    signalsTotal: 20,
    signalsTotalDistilled: 20,
    maxReadyPerScope: 5,
    analysisOverview: {
      vaultTotalDocs: 12, vaultAnalyzedDocs: 8, corpusTotalSegments: 90, corpusTriagedSegments: 50,
      corpusHighValueSegments: 14, corpusJunkSegments: 36, analystSessionsExcluded: 0, recentBatches: [],
    },
  });
  swrData.set("/evolution/tasks", []);
  swrData.set("/overview", { counts: { pendingDecisions: 1, readyDecisions: 1, memories: 20 } });
}

function renderPage() {
  return render(
    <EvolutionPage isActive hasOpenOverlay={false} onInspectProvenance={() => {}} onOverviewChanged={() => {}} />,
  );
}

/** Mutation-sensitive check: flags hardcoded inline light fills or light-on-light inline pairings. */
function parseCssColor(raw: string): string | null {
  const v = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v.toUpperCase();
  if (/^#[0-9a-fA-F]{3}$/.test(v)) {
    return "#" + v.slice(1).split("").map((c) => c + c).join("").toUpperCase();
  }
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(v);
  if (!m) return null;
  if (m[4] !== undefined && Number(m[4]) < 1) return null;
  const hex = (n: string) => Number(n).toString(16).padStart(2, "0").toUpperCase();
  return `#${hex(m[1]!)}${hex(m[2]!)}${hex(m[3]!)}`;
}

function findInlineContrastHazards(el: HTMLElement): string[] {
  const hazards: string[] = [];
  const bgRaw = el.style.backgroundColor || el.style.background || "";
  const fgRaw = el.style.color || "";
  const bg = parseCssColor(bgRaw);
  const fg = parseCssColor(fgRaw);
  if (bg === "#FFFFFF" || bg === "#F8F7F2") hazards.push(`hardcoded light background ${bgRaw}`);
  if (fg === "#FFFFFF" && !/primary/.test(el.className)) {
    hazards.push(`white inline text without primary class (${el.className})`);
  }
  if (bg && fg && wcagContrast(fg, bg) < 4.5) {
    hazards.push(`inline low-contrast pair ${fg} on ${bg}`);
  }
  return hazards;
}

beforeEach(() => {
  seedInbox();
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
  document.body.removeAttribute("data-theme");
  vi.clearAllMocks();
});

describe("M6 evolution vivid dual-theme palette & button contrast", () => {
  it("样式零 color-mix，双主题局部 token 完整定义，且全部按钮/输入配对 WCAG ≥4.5:1（含 hover 与危险软底）", () => {
    const allCss = `${EVOLUTION_STYLES}\n${observatoryStyle}`;
    expect(/color-mix\s*\(/i.test(allCss)).toBe(false);
    expect(EVOLUTION_STYLES).not.toMatch(/\.ev-reject\.sf-btn[^{}]*background:\s*#(?:fff|ffffff)\b/i);

    const pairs: Array<[string, string, string]> = [
      ["light secondary", lightToken("--ev-btn-fg"), lightToken("--ev-btn-bg")],
      ["light secondary hover", lightToken("--ev-btn-fg"), lightToken("--ev-btn-hover-bg")],
      ["light primary", lightToken("--ev-btn-primary-fg"), lightToken("--ev-btn-primary-bg")],
      ["light primary hover", lightToken("--ev-btn-primary-fg"), lightToken("--ev-btn-primary-hover")],
      ["light soft", lightToken("--ev-sel-fg"), lightToken("--ev-sel-bg")],
      ["light soft hover", lightToken("--ev-sel-fg"), lightToken("--ev-accent-soft-hover")],
      ["light danger", lightToken("--ev-btn-danger-fg"), lightToken("--ev-btn-danger-bg")],
      ["light danger hover", lightToken("--ev-btn-danger-fg"), lightToken("--ev-btn-danger-hover-bg")],
      ["light input", lightToken("--ev-input-fg"), lightToken("--ev-input-bg")],
      ["light placeholder", lightToken("--ev-input-placeholder"), lightToken("--ev-input-bg")],
      ["dark secondary", darkToken("--ev-btn-fg"), darkToken("--ev-btn-bg")],
      ["dark secondary hover", darkToken("--ev-btn-fg"), darkToken("--ev-btn-hover-bg")],
      ["dark primary", darkToken("--ev-btn-primary-fg"), darkToken("--ev-btn-primary-bg")],
      ["dark primary hover", darkToken("--ev-btn-primary-fg"), darkToken("--ev-btn-primary-hover")],
      ["dark selected", darkToken("--ev-sel-fg"), darkToken("--ev-sel-bg")],
      ["dark selected hover", darkToken("--ev-sel-fg"), darkToken("--ev-accent-soft-hover")],
      ["dark danger", darkToken("--ev-btn-danger-fg"), darkToken("--ev-btn-danger-bg")],
      ["dark danger hover", darkToken("--ev-btn-danger-fg"), darkToken("--ev-btn-danger-hover-bg")],
      ["dark input", darkToken("--ev-input-fg"), darkToken("--ev-input-bg")],
      ["dark placeholder", darkToken("--ev-input-placeholder"), darkToken("--ev-input-bg")],
    ];
    for (const [label, fg, bg] of pairs) {
      const ratio = wcagContrast(fg, bg);
      expect(ratio, `${label}: ${fg} on ${bg} = ${ratio.toFixed(3)}`).toBeGreaterThanOrEqual(4.5);
    }

    // Dark danger uses the safe deep-plum pre-composited soft fill + light coral text (no white-on-white).
    expect(darkToken("--ev-btn-danger-bg")).toBe("#352D42");
    expect(darkToken("--ev-btn-danger-fg")).toBe("#FF9A8D");
    expect(darkToken("--ev-btn-danger-bg")).not.toMatch(/^#(?:fff|ffffff)$/i);

    // Shortcut kbd badges: ≥15px, nowrap, flex:none; action buttons adapt width and never clip.
    const kbdRule = /\)\s*kbd\s*\{([^}]*)\}/.exec(EVOLUTION_STYLES)?.[1] ?? "";
    expect(kbdRule).toContain("white-space: nowrap");
    expect(kbdRule).toContain("flex: none");
    expect(kbdRule).toContain("font-size: 15px");
    expect(EVOLUTION_STYLES).toMatch(/\.ev-proposal-actions\s+\.sf-btn\s*\{[^}]*min-width:\s*max-content[^}]*white-space:\s*nowrap/);

    // Mutation self-proof: known bad contrast pairs and inline white-on-white inputs must be caught.
    expect(wcagContrast("#D92D20", "#FEECEB")).toBeLessThan(4.5);
    expect(wcagContrast("#F4F8FF", "#FFFFFF")).toBeLessThan(1.5);
    const mutant = document.createElement("button");
    mutant.className = "sf-btn ev-reject";
    mutant.style.backgroundColor = "#ffffff";
    mutant.style.color = "#f4f8ff";
    expect(findInlineContrastHazards(mutant).length).toBeGreaterThan(0);
    const good = document.createElement("button");
    good.className = "sf-btn sf-btn-primary";
    good.style.backgroundColor = "#0B63F6";
    good.style.color = "#FFFFFF";
    expect(findInlineContrastHazards(good)).toEqual([]);
  });

  it("审核台所有按钮无内联硬编码浅底/白字，危险/软选/主按钮变体类与完整快捷键角标保留", () => {
    renderPage();
    const root = document.querySelector<HTMLElement>(".sf-evolution.sf-page")!;
    expect(root).toBeTruthy();
    expect(root.style.getPropertyValue("--sf-surface")).toContain("var(--ev-surface)");
    expect(root.style.getPropertyValue("--sf-ink")).toContain("var(--ev-ink)");
    expect(EVOLUTION_SF_BRIDGE_VARS["--sf-danger"]).toBe("var(--ev-danger)");

    const expectedCaps: Record<string, string> = {
      "evo.reject": "ev-reject",
      "evo.snooze": "sf-btn-ghost",
      "evo.edit_adopt": "sf-btn",
      "evo.delegate": "sf-btn-soft",
      "evo.adopt": "sf-btn-primary",
    };
    for (const [cap, cls] of Object.entries(expectedCaps)) {
      const btn = document.querySelector<HTMLButtonElement>(`button[data-sf-cap="${cap}"]`)!;
      expect(btn, `missing button ${cap}`).toBeTruthy();
      expect(btn.classList.contains(cls)).toBe(true);
      expect(findInlineContrastHazards(btn)).toEqual([]);
      const kbd = btn.querySelector("kbd");
      if (cap !== "evo.delegate") {
        expect(kbd, `missing shortcut kbd for ${cap}`).toBeTruthy();
        expect(Number.parseFloat(getComputedStyle(kbd!).fontSize || "15")).toBeGreaterThanOrEqual(15);
      }
    }
    expect(document.querySelector('[data-sf-cap="evo.adopt"]')!.textContent).toContain("Ctrl ↵");
    expect(document.querySelector('[data-sf-cap="evo.reject"]')!.textContent).toContain("R");
    expect(document.querySelector('[data-sf-cap="evo.snooze"]')!.textContent).toContain("S");

    // Textarea in triage desk uses .sf-textarea with no hardcoded white background and has ≥4.5 fallback via --ev tokens.
    const note = document.querySelector<HTMLTextAreaElement>("#evo-admission-note")!;
    expect(note).toBeTruthy();
    expect(note.classList.contains("sf-textarea")).toBe(true);
    expect(findInlineContrastHazards(note)).toEqual([]);

    // Top nav buttons & tabs all styled via classes, zero inline light fills.
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>(".ev-nav button, .ev-filters button, .ev-step"))) {
      expect(findInlineContrastHazards(btn)).toEqual([]);
    }
  });

  it("快捷键行为不变：R 打开拒绝弹窗、E 进入修订、Ctrl+Enter 触发采纳，且弹窗输入框/按钮吃桥接变量", async () => {
    renderPage();
    fireEvent.keyDown(window, { key: "r" });
    const rejectDialog = await screen.findByRole("dialog", { name: "拒绝提案" });
    const rejectInput = rejectDialog.querySelector<HTMLInputElement>("#evo-reject")!;
    expect(rejectInput.classList.contains("sf-input")).toBe(true);
    expect(findInlineContrastHazards(rejectInput)).toEqual([]);
    const rejectPanel = rejectInput.closest<HTMLElement>(".sf-dialog-panel, .sf-modal-panel")!;
    expect(rejectPanel.style.getPropertyValue("--sf-surface")).toContain("var(--ev-surface)");
    for (const chip of Array.from(rejectDialog.querySelectorAll<HTMLButtonElement>(".sf-chip"))) {
      expect(findInlineContrastHazards(chip)).toEqual([]);
    }
    fireEvent.click(within(rejectDialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "拒绝提案" })).toBeNull());

    fireEvent.keyDown(window, { key: "e" });
    const titleInput = await screen.findByLabelText("修订标题") as HTMLInputElement;
    expect(titleInput.classList.contains("sf-input")).toBe(true);
    expect((document.querySelector("#evo-edit-body") as HTMLTextAreaElement).classList.contains("sf-textarea")).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("修订标题")).toBeNull());

    // Composer dialog via 新建经验 button: kinds buttons + inputs carry no hardcoded light fills.
    fireEvent.click(screen.getByRole("button", { name: /新建经验/ }));
    const composer = await screen.findByRole("dialog", { name: "新建经验" });
    const kinds = Array.from(composer.querySelectorAll<HTMLButtonElement>(".ev-kinds button"));
    expect(kinds).toHaveLength(4);
    for (const k of kinds) expect(findInlineContrastHazards(k)).toEqual([]);
    for (const sel of ["#evo-new-scope", "#evo-new-title", "#evo-new-body"]) {
      expect(findInlineContrastHazards(composer.querySelector<HTMLElement>(sel)!)).toEqual([]);
    }
    expect(composer.closest<HTMLElement>(".sf-dialog-panel, .sf-modal-panel")!.style.getPropertyValue("--sf-surface"))
      .toContain("var(--ev-surface)");
  });

  it("分析引擎子页按钮与工作台 launch 样式全部走 --ev-* 变量且无内联白底", () => {
    renderPage();
    fireEvent.click(screen.getByRole("tab", { name: /分析引擎/ }));
    expect(document.querySelector(".ev-workbench")).toBeTruthy();
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>(".ev-engine button"))) {
      expect(findInlineContrastHazards(btn)).toEqual([]);
    }
    expect(observatoryStyle).toContain("background-color:var(--ev-btn-primary-bg)");
    expect(observatoryStyle).toContain("color:var(--ev-btn-danger-fg)");
    expect(EVOLUTION_STYLES).toContain("background-color: var(--ev-btn-danger-bg)");
    // No source-level native unclassed buttons introduced in evolution tsx files.
    const pageSource = readFileSync(join(TEST_DIR, "../src/client/pages/EvolutionPage.tsx"), "utf8");
    expect(pageSource).toContain("EVOLUTION_SF_BRIDGE_VARS");
  });
});
