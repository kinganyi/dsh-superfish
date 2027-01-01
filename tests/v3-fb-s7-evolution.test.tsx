// @vitest-environment jsdom
/**
 * S7 · R-09 / R-21 evolution one-screen layout regression.
 *
 * The evolution workbench must stay inside the shell's content panel: its own top bar
 * stays put, the queue and the detail body scroll independently, and the verdict footer
 * lives outside the detail scroll region so it is visible on first paint. These tests
 * cover the DOM contract, the CSS invariants, preserved data-sf-cap buttons/shortcuts
 * and the page-side "新建经验" dialog structure.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const swrData = vi.hoisted(() => new Map<string, unknown>());
const swrRefreshes = vi.hoisted(() => [] as string[]);

vi.mock("../src/client/hooks/useSwrSuperfish.ts", () => ({
  useSwrSuperfish: (path: string) => ({
    data: swrData.get(path) ?? null,
    error: null,
    isLoading: false,
    isValidating: false,
    fetchedAt: 0,
    ts: "",
    mutate: () => {},
    refresh: async () => { swrRefreshes.push(path); },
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

import { fetchSuperfish } from "../src/client/api.ts";
import { EvolutionPage } from "../src/client/pages/EvolutionPage.tsx";
import { EVOLUTION_STYLES } from "../src/client/pages/evolution/styles.ts";
import { observatoryStyle } from "../src/client/pages/evolution/observatoryStyle.ts";
import { typographyCssVars } from "../src/client/typography-tokens.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const NOW_ISO = "2026-12-28T10:00:00.000Z";

function ruleBody(css: string, selectorPattern: string): string {
  const match = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`).exec(css);
  expect(match, `missing CSS rule: ${selectorPattern}`).toBeTruthy();
  return match![1]!;
}

function makeProposal(i = 1): Record<string, unknown> {
  const proposalId = `adm_fbs7_${i}`;
  const title = `把重复踩坑整理成第 ${i} 条可复用经验`;
  const longBody = Array.from(
    { length: 24 },
    (_, n) => `第 ${n + 1} 段：写清适用边界、具体做法与反例，避免后续同类工作再次走弯路。`,
  ).join("\n\n");
  return {
    proposalId,
    scopeId: "通用经验",
    kind: "lesson",
    riskTier: "low",
    title,
    body: longBody,
    status: "proposed",
    readyState: "ready",
    coldStart: false,
    preflight: {
      passed: true,
      structureOk: true,
      sizeOk: true,
      conflictCount: 0,
      conflictSummary: null,
      replayTotalCases: 0,
      replayPassedCases: 0,
      replayFailedTitles: [],
      coldStart: true,
      blockingReason: null,
    },
    storyCard: {
      headline: "一条待你确认的经验",
      originStory: "来自最近一次复盘。",
      evidenceBasis: "同场景下重复出现的做法。",
      proposedTitle: title,
      proposedBody: longBody,
      impactSummary: "让后续同类工作少走弯路。",
      safetyBadge: "可回滚",
      preflightBadge: "预检通过",
      preflightSummary: "结构和长度均通过",
      coldStartNote: null,
      provenanceKind: "admission",
      provenanceId: proposalId,
    },
    editCount: 0,
    adoptedEditId: null,
    publishedEntryId: null,
    proposedBy: "worker-1",
    proposedAt: NOW_ISO,
    decidedBy: null,
    decidedAt: null,
    aiDelegation: null,
  };
}

function makeInbox(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ready: [],
    brewing: [],
    highRiskApprovals: [],
    metrics: {
      readyCount: 0,
      brewingCount: 0,
      adoptedTotal: 0,
      editAdoptedTotal: 0,
      rejectedTotal: 0,
      signalsDistilled: 0,
      activeCases: 0,
    },
    recentSignals: [],
    signalsTotal: 0,
    signalsTotalDistilled: 0,
    maxReadyPerScope: 3,
    analysisOverview: {
      vaultTotalDocs: 12,
      vaultAnalyzedDocs: 8,
      corpusTotalSegments: 90,
      corpusTriagedSegments: 50,
      corpusHighValueSegments: 14,
      corpusJunkSegments: 36,
      analystSessionsExcluded: 0,
      recentBatches: [],
    },
    ...overrides,
  };
}

function seedEvolution(inbox: Record<string, unknown>, tasks: readonly unknown[] = []): void {
  swrData.clear();
  swrData.set("/evolution/inbox", inbox);
  swrData.set("/evolution/tasks", tasks);
  swrData.set("/overview", { counts: { pendingDecisions: 1, readyDecisions: 1, memories: 2 } });
}

function renderPage() {
  return render(
    <EvolutionPage isActive hasOpenOverlay={false} onInspectProvenance={() => {}} onOverviewChanged={() => {}} />,
  );
}

/**
 * jsdom 29 不替换 computed font-size 里的 var()（原样返回 "var(--sf-font-body, 15px)"），
 * 但它会按继承计算 custom property（getComputedStyle(el).getPropertyValue('--sf-font-body') === '15px'）。
 * 夹具按产品唯一字号真源 typographyCssVars() 向根注入真实令牌，再把 var() 等价解析为 px；
 * 只有真实计算值 >=15px 才能通过，绝不放宽阈值或跳过可见文本。
 */
const SF_TYPOGRAPHY_TOKENS = typographyCssVars();
const NON_RENDERED_TAGS = new Set(["STYLE", "SCRIPT", "HEAD", "META", "LINK", "TITLE", "NOSCRIPT", "TEMPLATE", "BASE"]);

function ensureTypographyTokens(): void {
  if (document.querySelector('style[data-test-sf-typography-tokens]')) return;
  const style = document.createElement("style");
  style.setAttribute("data-test-sf-typography-tokens", "");
  style.textContent = `:root{${Object.entries(SF_TYPOGRAPHY_TOKENS).map(([name, value]) => `${name}:${value}`).join(";")}}`;
  document.head.appendChild(style);
}

function resolveCssVars(raw: string, read: (name: string) => string, depth = 0): string {
  if (depth > 8) return "";
  let out = "";
  let cursor = 0;
  for (;;) {
    const start = raw.indexOf("var(", cursor);
    if (start === -1) return `${out}${raw.slice(cursor)}`.trim();
    out += raw.slice(cursor, start);
    let level = 0;
    let end = start + 3;
    for (; end < raw.length; end += 1) {
      if (raw[end] === "(") level += 1;
      else if (raw[end] === ")") {
        level -= 1;
        if (level === 0) break;
      }
    }
    if (end >= raw.length) return `${out}${raw.slice(start)}`.trim();
    const inner = raw.slice(start + 4, end);
    let comma = -1;
    let innerLevel = 0;
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "(") innerLevel += 1;
      else if (inner[i] === ")") innerLevel -= 1;
      else if (inner[i] === "," && innerLevel === 0) {
        comma = i;
        break;
      }
    }
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? "" : inner.slice(comma + 1).trim();
    const replacement = read(name) || fallback;
    out += resolveCssVars(replacement, read, depth + 1);
    cursor = end + 1;
  }
}

function fontSize(el: Element): number {
  ensureTypographyTokens();
  const target = el as HTMLElement;
  const computed = getComputedStyle(target);
  const raw = (computed.fontSize || target.style.fontSize || "").trim();
  const resolved = resolveCssVars(raw, (name) => computed.getPropertyValue(name).trim());
  const px = /^(\d+(?:\.\d+)?)px$/.exec(resolved);
  return px ? Number.parseFloat(px[1]!) : Number.NaN;
}

/** 全部真实可见文本节点及按钮/输入/下拉/文本域控件均须 >=15px（跳过 STYLE 等非渲染节点）。 */
function assertVisibleFontAtLeast15(root: HTMLElement, context: string): void {
  ensureTypographyTokens();
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  let checked = 0;
  for (const el of nodes) {
    if (NON_RENDERED_TAGS.has(el.tagName) || el.tagName === "OPTION") continue;
    const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
    if (!direct) continue;
    checked += 1;
    expect(fontSize(el), `${context} ${el.tagName}「${(el.textContent ?? "").slice(0, 24)}」`).toBeGreaterThanOrEqual(15);
  }
  for (const control of Array.from(root.querySelectorAll<HTMLElement>('button, input:not([type="hidden"]), select, textarea'))) {
    checked += 1;
    const label = control.getAttribute("aria-label") ?? (control.textContent ?? "").trim().slice(0, 24);
    expect(fontSize(control), `${context} ${control.tagName}控件「${label}」`).toBeGreaterThanOrEqual(15);
  }
  expect(checked).toBeGreaterThan(3);
}

beforeEach(() => {
  swrData.clear();
  swrRefreshes.length = 0;
  vi.mocked(fetchSuperfish).mockClear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("S7 R-09 · evolution page one-screen fixed layout", () => {
  it("详情底栏 .ev-verdict 是 .ev-paper 的 footer 兄弟，不在滚动正文 .ev-sheet-body 内部", () => {
    seedEvolution(makeInbox({ ready: [makeProposal()] }));
    renderPage();

    const root = document.querySelector(".sf-evolution.sf-page");
    const nav = document.querySelector(".ev-nav");
    const view = document.querySelector(".ev-view");
    const desk = document.querySelector(".ev-desk");
    const queue = document.querySelector(".ev-queue");
    const list = document.querySelector(".ev-list");
    const queueBottom = document.querySelector(".ev-queue-bottom");
    const paper = document.querySelector(".ev-paper");
    const sheet = document.querySelector(".ev-sheet");
    const sheetBody = document.querySelector(".ev-sheet-body");
    const verdict = document.querySelector(".ev-verdict");

    expect(root).toBeTruthy();
    expect(nav?.parentElement).toBe(root);
    expect(view?.parentElement).toBe(root);
    expect(desk).toBeTruthy();
    expect(queue).toBeTruthy();
    expect(list).toBeTruthy();
    expect(queueBottom).toBeTruthy();
    expect(paper).toBeTruthy();
    expect(sheet).toBeTruthy();
    expect(sheetBody).toBeTruthy();
    expect(verdict).toBeTruthy();

    // Queue list scrolls inside the left column and the counter/pager stays outside it.
    expect(queue!.contains(list!)).toBe(true);
    expect(queue!.contains(queueBottom!)).toBe(true);
    expect(list!.contains(queueBottom!)).toBe(false);
    expect(queueBottom!.previousElementSibling).toBe(list);

    // Detail body is the only scroller; the verdict footer is outside it and outside .ev-sheet.
    expect(sheetBody!.parentElement).toBe(sheet);
    expect(sheet!.parentElement).toBe(paper);
    expect(verdict!.parentElement).toBe(paper);
    expect(verdict!.previousElementSibling).toBe(sheet);
    expect(verdict!.closest(".ev-sheet-body")).toBeNull();
    expect(verdict!.closest(".ev-sheet")).toBeNull();
    expect(sheetBody!.contains(verdict!)).toBe(false);

    // Long detail content lives inside the scroll region, not in the footer.
    const title = within(sheetBody! as HTMLElement).getByRole("heading", { level: 2 });
    expect(title.textContent).toContain("把重复踩坑整理成第 1 条可复用经验");
    expect(verdict!.contains(title)).toBe(false);
    expect(within(verdict! as HTMLElement).getByRole("button", { name: /采纳/ })).toBeTruthy();
  });

  it("高风险审批详情同样把操作栏放在 .ev-sheet-body 之外作为固定 footer", () => {
    seedEvolution(makeInbox({
      highRiskApprovals: [{
        approvalId: "apr_fbs7_1",
        subjectKind: "executor_outbound",
        subjectId: "sub_1",
        headline: "向外部群组发送一则通知",
        requestedBy: "worker-1",
        requestedAt: NOW_ISO,
        note: "高风险操作说明。".repeat(30),
      }],
      ready: [makeProposal()],
    }));
    renderPage();

    const sheetBody = document.querySelector(".ev-sheet-body");
    const verdict = document.querySelector(".ev-verdict");
    expect(sheetBody).toBeTruthy();
    expect(verdict).toBeTruthy();
    expect(within(sheetBody! as HTMLElement).getByRole("heading", { level: 2 }).textContent)
      .toContain("向外部群组发送一则通知");
    expect(verdict!.closest(".ev-sheet-body")).toBeNull();
    expect(verdict!.parentElement?.classList.contains("ev-paper")).toBe(true);
    expect(within(verdict! as HTMLElement).getByRole("button", { name: "驳回" })).toBeTruthy();
    expect(within(verdict! as HTMLElement).getByRole("button", { name: /批准放行/ })).toBeTruthy();
  });

  it("CSS 锁定一屏：根容器 height/max-height/overflow、ev-desk flex 填充、窄屏不再回退整页滚", () => {
    const css = EVOLUTION_STYLES;

    // Root fills the shell panel and never creates its own page-level scroll.
    const root = ruleBody(css, "\\.sf-evolution\\.sf-page");
    expect(root).toContain("height:100%");
    expect(root).toContain("max-height:100%");
    expect(root).toContain("min-height:0");
    expect(root).toContain("overflow:hidden");
    expect(root).toContain("display:flex");
    expect(root).toContain("flex-direction:column");

    // Height chain: wrapper -> ev-view -> ev-desk -> columns all carry min-height:0.
    const wrapper = ruleBody(css, "\\.sf-view > div:has\\(> \\.sf-evolution\\.sf-page\\)");
    expect(wrapper).toContain("height:100%");
    expect(wrapper).toContain("min-height:0");
    const viewRules = Array.from(css.matchAll(/\.sf-evolution \.ev-view\s*\{([^}]*)\}/g)).map((m) => m[1]!);
    expect(viewRules.some((rule) =>
      rule.includes("min-height:0") && rule.includes("overflow:hidden") && rule.includes("flex-direction:column"),
    )).toBe(true);

    // Top bar and inline banners never shrink.
    const nav = ruleBody(css, "\\.sf-evolution \\.ev-nav");
    expect(nav).toContain("flex:none");
    expect(css).toContain(".sf-evolution.sf-page > :not(.ev-view){flex:none}");

    // Wide desk is allocated by the flex parent; the old min-height:460px height:auto override is gone.
    expect(css).not.toContain("min-height:460px");
    const desk = ruleBody(css, "\\.sf-evolution \\.ev-desk");
    expect(desk).toContain("flex:1 1 auto");
    expect(desk).toContain("min-height:0");
    expect(desk).toContain("max-height:none");
    expect(desk).toContain("overflow:hidden");
    const wideDesk = /@container sf \(min-width:761px\)\s*\{\s*\.sf-evolution \.ev-desk\s*\{([^}]*)\}/.exec(css);
    expect(wideDesk, "missing wide ev-desk container rule").toBeTruthy();
    expect(wideDesk![1]).toContain("flex:1 1 auto");
    expect(wideDesk![1]).toContain("min-height:0");
    expect(wideDesk![1]).toContain("max-height:none");
    expect(wideDesk![1]).not.toContain("460px");

    const narrowDesk = /@container sf \(max-width:760px\)\s*\{\s*\.sf-evolution \.ev-desk\s*\{([^}]*)\}/.exec(css);
    expect(narrowDesk, "missing narrow ev-desk container rule").toBeTruthy();
    expect(narrowDesk![1]).toContain("grid-template-rows");
    expect(narrowDesk![1]).not.toContain("height:auto");
    expect(narrowDesk![1]).not.toContain("max-height:none");

    // Left queue: flex column with its own list scroller and fixed bottom counter.
    const queue = ruleBody(css, "\\.sf-evolution \\.ev-queue");
    expect(queue).toContain("overflow:hidden");
    expect(queue).toContain("min-height:0");
    const list = ruleBody(css, "\\.sf-evolution \\.ev-list");
    expect(list).toContain("flex:1");
    expect(list).toContain("min-height:0");
    expect(list).toContain("overflow-y:auto");
    const queueBottom = ruleBody(css, "\\.sf-evolution \\.ev-queue-bottom");
    expect(queueBottom).toContain("flex:none");
    const queueTop = ruleBody(css, "\\.sf-evolution \\.ev-queue-top");
    expect(queueTop).toContain("flex:none");

    // Right detail: .ev-sheet is a non-scrolling flex column; only .ev-sheet-body scrolls.
    const paper = ruleBody(css, "\\.sf-evolution \\.ev-paper");
    expect(paper).toContain("min-height:0");
    expect(paper).toContain("overflow:hidden");
    const sheet = ruleBody(css, "\\.sf-evolution \\.ev-sheet");
    expect(sheet).toContain("display:flex");
    expect(sheet).toContain("flex-direction:column");
    expect(sheet).toContain("overflow:hidden");
    expect(sheet).not.toContain("overflow:visible");
    const sheetBody = ruleBody(css, "\\.sf-evolution \\.ev-sheet-body");
    expect(sheetBody).toContain("flex:1 1 auto");
    expect(sheetBody).toContain("min-height:0");
    expect(sheetBody).toContain("overflow-y:auto");
    expect(css).not.toMatch(/\.ev-sheet\s*\{[^}]*overflow:visible/);

    // Verdict footer: static, opaque, non-shrinking; no legacy sticky override.
    const verdict = ruleBody(css, "\\.sf-evolution \\.ev-verdict");
    expect(verdict).toContain("flex:none");
    expect(verdict).toContain("position:static");
    expect(verdict).toContain("background:var(--sf-surface)");
    expect(verdict).toContain("border-top");
    expect(css).not.toContain("position:sticky");

    // Engine tab: workbench + panel inside an internal scroll container; never expands the page.
    const engine = ruleBody(css, "\\.sf-evolution \\.ev-engine");
    expect(engine).toContain("min-height:0");
    expect(engine).toContain("overflow-y:auto");
    const enginePanel = ruleBody(css, "\\.sf-evolution \\.ev-engine > \\.ev-panel");
    expect(enginePanel).toContain("min-height:200px");
    expect(enginePanel).toContain("overflow-y:auto");
  });

  it("R-48 主题令牌：去 fibre/atelier 重绑/light-dark 暖色，画布与工作台全部走 --sf-* 运行时令牌", () => {
    const css = EVOLUTION_STYLES;
    const obs = observatoryStyle;

    // No paper fibre, no atelier rebinding, no light-dark() or warm brass literals.
    expect(css).not.toContain("--folio-fibre");
    expect(css).not.toContain("--atelier-");
    expect(css).not.toContain("--brass");
    expect(css).not.toContain("light-dark(");
    expect(css).not.toMatch(/--sf-(zone-accent|zone-soft|surface|ink)\s*:/);
    expect(obs).not.toContain("--atelier-");
    expect(obs).not.toContain("--brass");
    expect(obs).not.toContain("light-dark(");
    expect(obs).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // Root canvas: --sf-surface (pure white in default light, charcoal in dark); no fibre.
    const page = ruleBody(css, "\\.sf-evolution\\.sf-page");
    expect(page).toContain("background:var(--sf-surface)");
    // Growth empty state: accent-soft wash over --sf-bg, not a fixed light gradient.
    const growth = ruleBody(css, "\\.sf-evolution \\.ev-growth");
    expect(growth).toContain("var(--sf-accent-soft)");
    expect(growth).toContain("var(--sf-bg)");
    // Archive selected row follows the runtime accent, not atelier brass.
    const archiveRow = ruleBody(css, "\\.ev-archive \\.ev-log li\\[aria-current=true\\]");
    expect(archiveRow).toContain("var(--sf-accent-soft)");
    expect(archiveRow).toContain("var(--sf-zone-accent)");
    // Observatory: halo/border/text/primary button all come from --sf-* runtime tokens.
    const bench = ruleBody(obs, "\\.sf-evolution \\.ev-workbench");
    expect(bench).toContain("var(--sf-accent-soft)");
    expect(bench).toContain("border-bottom:1px solid var(--sf-border)");
    expect(obs).toContain("color:var(--sf-ink-2)");
    expect(obs).toContain("color:var(--sf-ink)");
    expect(obs).toContain("var(--sf-zone-accent)");
    expect(obs).toContain("var(--sf-btn-primary-bg, var(--sf-accent))");
    expect(obs).toContain("var(--sf-focus-halo)");
  });

  it("全部进化 data-sf-cap 仍在原按钮上、可点击、字号 ≥15px，Ctrl+Enter 采纳快捷键保留", async () => {
    seedEvolution(makeInbox({ ready: [makeProposal()] }));
    renderPage();

    for (const cap of ["evo.reject", "evo.snooze", "evo.edit_adopt", "evo.delegate", "evo.adopt"]) {
      const button = document.querySelector(`button[data-sf-cap="${cap}"]`) as HTMLButtonElement | null;
      expect(button, `missing data-sf-cap=${cap}`).toBeTruthy();
      expect(button!.tagName).toBe("BUTTON");
      expect(button!.disabled).toBe(false);
      expect(fontSize(button!)).toBeGreaterThanOrEqual(15);
      expect(button!.getBoundingClientRect).toBeTypeOf("function");
    }

    // R still opens the reject dialog, cancel closes it again.
    fireEvent.click(document.querySelector('[data-sf-cap="evo.reject"]') as HTMLButtonElement);
    const dialog = await screen.findByRole("dialog", { name: "拒绝提案" });
    expect(dialog).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "拒绝提案" })).toBeNull());

    // Ctrl+Enter adopts the focused proposal through the same endpoint.
    fireEvent.keyDown(window, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(vi.mocked(fetchSuperfish)).toHaveBeenCalled());
    const adoptCall = vi.mocked(fetchSuperfish).mock.calls.find((call) =>
      String(call[0]).includes("/evolution/proposals/adm_fbs7_1/adopt"));
    expect(adoptCall).toBeTruthy();
    expect((adoptCall![1] as RequestInit | undefined)?.method).toBe("POST");
  });

  it("分析引擎页：.ev-engine 包裹工作台与任务面板，data-sf-cap=ai.task.unpark 保留且字号 ≥15px", async () => {
    const parkedTask = {
      taskId: "task-1",
      kind: "judge",
      scope: "global",
      status: "parked",
      estimateUnits: 1,
      actualUnits: null,
      deciderId: null,
      targetRef: null,
      parkReason: "budget_exhausted",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };
    seedEvolution(makeInbox({ ready: [makeProposal()], analysisOverview: {
      vaultTotalDocs: 12, vaultAnalyzedDocs: 8, corpusTotalSegments: 90, corpusTriagedSegments: 50,
      corpusHighValueSegments: 14, corpusJunkSegments: 36, analystSessionsExcluded: 0, recentBatches: [],
    } }), [parkedTask]);
    renderPage();

    fireEvent.click(screen.getByRole("tab", { name: /分析引擎/ }));
    const engine = document.querySelector(".ev-engine");
    expect(engine).toBeTruthy();
    expect(engine!.parentElement).toBe(document.querySelector(".ev-view"));
    expect(engine!.querySelector(".ev-workbench")).toBeTruthy();
    expect(engine!.querySelector(":scope > .ev-panel")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /后台任务/ }));
    const unpark = await screen.findByRole("button", { name: "重新排队" });
    expect(unpark.getAttribute("data-sf-cap")).toBe("ai.task.unpark");
    expect(unpark.tagName).toBe("BUTTON");
    expect((unpark as HTMLButtonElement).disabled).toBe(false);
    expect(fontSize(unpark)).toBeGreaterThanOrEqual(15);

    // Returning to triage still shows the fixed verdict footer (the page never navigated away).
    fireEvent.click(screen.getByRole("tab", { name: /待拍板/ }));
    expect(document.querySelector(".ev-paper .ev-verdict")).toBeTruthy();
    expect(document.querySelector(".ev-sheet-body .ev-verdict")).toBeNull();
  });

  it("R-21 页面侧：新建经验弹窗表单在弹窗 body 内、无固定超高高度、字号 ≥15px、提交逻辑照旧", async () => {
    seedEvolution(makeInbox({ ready: [makeProposal()] }));
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: /新建经验/ }));
    const dialog = await screen.findByRole("dialog", { name: "新建经验" });
    const form = dialog.querySelector(".ev-form") as HTMLElement | null;
    const modalBody = form?.closest(".sf-dialog-body, .sf-modal-body") as HTMLElement | null;
    expect(form).toBeTruthy();
    expect(modalBody).toBeTruthy();
    expect(modalBody!.contains(form!)).toBe(true);
    // The form itself must not set a fixed tall height that pushes the footer out of the dialog.
    expect(form!.style.height).toBe("");
    expect(form!.style.minHeight).toBe("");
    expect(modalBody!.style.height).toBe("");
    expect(modalBody!.style.minHeight).toBe("");
    const activitySource = readFileSync(join(TEST_DIR, "../src/client/pages/evolution/Activity.tsx"), "utf8");
    expect(activitySource).not.toContain("100vh");
    expect(activitySource).not.toContain("minHeight");

    // Every label and button inside the composer keeps the ≥15px reading floor.
    const readable = Array.from(dialog.querySelectorAll("label, button, .ev-form > strong")) as HTMLElement[];
    expect(readable.length).toBeGreaterThan(2);
    for (const el of readable) {
      expect(fontSize(el), `font-size of ${el.textContent?.slice(0, 12)}`).toBeGreaterThanOrEqual(15);
    }
    // 同时全量扫描弹窗内所有真实可见文本节点与按钮/输入/下拉/文本域控件（STYLE 等非渲染节点除外）。
    assertVisibleFontAtLeast15(dialog, "新建经验弹窗");

    // Footer actions remain present and usable; submit goes through the unchanged POST route.
    const submit = within(dialog).getByRole("button", { name: "提交" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(dialog.querySelector("#evo-new-title") as HTMLInputElement, { target: { value: "新经验标题" } });
    fireEvent.change(dialog.querySelector("#evo-new-body") as HTMLTextAreaElement, { target: { value: "新经验正文" } });
    expect(submit.disabled).toBe(false);
    expect(within(dialog).getByRole("button", { name: "取消" })).toBeTruthy();

    fireEvent.click(submit);
    await waitFor(() => expect(vi.mocked(fetchSuperfish)).toHaveBeenCalled());
    const post = vi.mocked(fetchSuperfish).mock.calls.find((call) => call[0] === "/evolution/proposals");
    expect(post).toBeTruthy();
    expect((post![1] as RequestInit | undefined)?.method).toBe("POST");
    expect(String((post![1] as RequestInit | undefined)?.body)).toContain("新经验标题");
  });
});
