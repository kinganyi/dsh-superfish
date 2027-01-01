// @vitest-environment jsdom
/**
 * PA-P0 honesty & false-positive fixes (M-20261230-PA-01).
 *
 * 1) ManageSelfModal drops the local-only「暂停主动心跳」fake switch and keeps the real config sections.
 * 2) SessionForwardDialog never preselects someone else's session; footer-aware dropdown geometry.
 * 3) IN-2026-12-31-015 two-domain typography: the host-native embedded selection action follows
 *    the official --dsw-font-xs-13 token (same semantics as QuoteSelection; never hardcodes 15px),
 *    while SuperFish-owned surfaces keep the >=15px floor.
 * 4) sf:navigate home/artifact/proposal/onboarding-run reach real targets or report honest failures
 *    and always ack the one-shot queue (no poison-pill replay).
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type {
  N1OutcomeItem,
  N1ProjectSummary,
  StageN1PagesBundle,
  StageN1ProjectApiClient,
  StageN1ProjectPageProps,
} from "../src/shared/stage-n1-contracts.ts";

const swrMock = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  loading: new Map<string, boolean>(),
  validating: new Map<string, boolean>(),
}));

vi.mock("../src/client/hooks/useSwrSuperfish.ts", () => ({
  useSwrSuperfish: (path: string) => ({
    data: swrMock.data.get(path) ?? null,
    error: null,
    isLoading: swrMock.loading.get(path) === true,
    isValidating: swrMock.validating.get(path) === true,
    fetchedAt: 0,
    ts: "",
    mutate: () => {},
    refresh: async () => {},
  }),
}));

vi.mock("../src/client/hooks/usePolling.ts", () => ({ usePolling: () => {} }));

vi.mock("../src/client/onboarding/IngestProgressCard.tsx", () => ({
  IngestProgressCard: (props: { runId: string; apiBase?: string }) => (
    <div data-testid="mock-ingest-progress" data-run-id={props.runId} data-api-base={props.apiBase ?? ""}>
      入库进度桩
    </div>
  ),
}));

vi.mock("../src/client/stage-n1/project-follow/artifact-review.tsx", () => ({
  ArtifactReviewDialog: (props: { open: boolean; initialDeliveryId?: string }) =>
    props.open ? <div data-testid="mock-artifact-review" data-initial-delivery-id={props.initialDeliveryId ?? ""} /> : null,
}));

vi.mock("../src/client/companion/CompanionToolLoopConfigSection.tsx", () => ({
  CompanionToolLoopConfigSection: () => <div data-testid="real-tool-loop-config">对话工具循环配置</div>,
}));
vi.mock("../src/client/companion/CompanionRuntimeConfigSection.tsx", () => ({
  CompanionRuntimeConfigSection: () => <div data-testid="real-runtime-config">运行时配置</div>,
}));

import { ManageSelfModal } from "../src/client/agent/home/ManageSelfModal.tsx";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { SelectionForwardSlot } from "../src/client/native-slots/SelectionForwardSlot.tsx";
import {
  computeForwardDropdownGeometry,
  estimateForwardDropdownHeight,
  type ForwardDropdownPosition,
  type ForwardDropdownRect,
} from "../src/client/forward/sessionForwardModel.ts";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { ProjectFollowPage } from "../src/client/stage-n1/project-follow/index.tsx";
import { EvolutionPage } from "../src/client/pages/EvolutionPage.tsx";
import { clearDeepLinkQueue, fallbackSuperfishNavigator, peekDeepLinkQueue } from "../src/client/platform/navigator.ts";
import { SURFACE_STYLES_CSS } from "../src/client/platform/surface-styles.ts";
import { UI_PRIMITIVES_CSS } from "../src/client/styles/uiPrimitives.ts";
import { installSoulShellMockFetch, type SoulShellMockController } from "./soul-shell-mock-fetch";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relative: string): string => readFileSync(join(ROOT, relative), "utf8");

beforeEach(() => {
  clearDeepLinkQueue();
  swrMock.data.clear();
  swrMock.loading.clear();
  swrMock.validating.clear();
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ─────────────────────────────────────────────────────────────────────────────
// 1) 假开关下架，真实配置区仍在
// ─────────────────────────────────────────────────────────────────────────────

describe("P0-1 ManageSelfModal：自主心跳不再渲染纯本地假开关", () => {
  it("无假 checkbox / 假状态文字；真实工具循环与运行时配置区仍可打开并渲染", async () => {
    render(<ManageSelfModal open onClose={() => {}} initialTab="heartbeat" />);
    const dialog = await screen.findByRole("dialog");
    const content = within(dialog).getByTestId("manage-content-heartbeat");

    expect(within(dialog).queryByTestId("heartbeat-pause-toggle")).toBeNull();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(content.textContent).not.toContain("已暂停主动心跳");
    expect(content.textContent).not.toContain("暂停她主动发起的后台心跳任务");
    expect(content.textContent).not.toContain("当前状态：");

    // 真实配置区默认折叠，点击入口后完整渲染。
    expect(within(dialog).queryByTestId("real-tool-loop-config")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "查看对话工具循环与运行配置" }));
    expect(within(dialog).getByTestId("real-tool-loop-config")).toBeTruthy();
    expect(within(dialog).getByTestId("real-runtime-config")).toBeTruthy();

    const source = readSource("src/client/agent/home/ManageSelfModal.tsx");
    expect(source).not.toMatch(/heartbeatPaused|setHeartbeatPaused|heartbeat-pause-toggle|已暂停主动心跳/);
    expect(source).toContain("<CompanionToolLoopConfigSection");
    expect(source).toContain("<CompanionRuntimeConfigSection");
    expect(source).not.toContain("旧版七项");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2) 转发目标不预选他人 + 浮层避让底部操作栏
// ─────────────────────────────────────────────────────────────────────────────

function intersectionArea(a: ForwardDropdownRect, b: ForwardDropdownRect): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0 && h > 0 ? w * h : 0;
}

function geometryRect(pos: ForwardDropdownPosition, viewportHeight: number): ForwardDropdownRect {
  if (pos.placement === "down") {
    const top = pos.top ?? 0;
    return { left: pos.left, right: pos.left + pos.width, top, bottom: top + pos.maxHeight };
  }
  const bottom = viewportHeight - (pos.bottom ?? 0);
  return { left: pos.left, right: pos.left + pos.width, top: bottom - pos.maxHeight, bottom };
}

interface GeometryCase {
  readonly name: string;
  readonly vw: number;
  readonly vh: number;
  readonly trigger: ForwardDropdownRect;
  readonly headerBottom: number;
  readonly footer: ForwardDropdownRect;
  readonly itemCount: number;
  readonly groupCount: number;
}

/** Footer bar spans the dialog width; viewports cover desktop, 620px-tall and 500px-short screens. */
const GEOMETRY_CASES: readonly GeometryCase[] = [
  {
    name: "桌面 1500x900 正常向下展开",
    vw: 1500, vh: 900,
    trigger: { left: 400, top: 500, right: 760, bottom: 536 },
    headerBottom: 90,
    footer: { left: 300, top: 820, right: 1200, bottom: 880 },
    itemCount: 6, groupCount: 2,
  },
  {
    name: "窄高 1280x620 靠近 footer 自动向上翻转",
    vw: 1280, vh: 620,
    trigger: { left: 500, top: 430, right: 860, bottom: 466 },
    headerBottom: 80,
    footer: { left: 300, top: 560, right: 1200, bottom: 620 },
    itemCount: 5, groupCount: 2,
  },
  {
    name: "矮屏 1024x500 向下展开但受 footer 顶边截断",
    vw: 1024, vh: 500,
    trigger: { left: 300, top: 140, right: 640, bottom: 176 },
    headerBottom: 60,
    footer: { left: 120, top: 430, right: 900, bottom: 480 },
    itemCount: 3, groupCount: 1,
  },
  {
    name: "矮屏 1024x500 靠下触发框向上翻转",
    vw: 1024, vh: 500,
    trigger: { left: 300, top: 320, right: 640, bottom: 356 },
    headerBottom: 60,
    footer: { left: 120, top: 420, right: 900, bottom: 470 },
    itemCount: 4, groupCount: 1,
  },
  {
    name: "footer 紧贴触发框下方",
    vw: 1280, vh: 620,
    trigger: { left: 500, top: 250, right: 860, bottom: 286 },
    headerBottom: 70,
    footer: { left: 300, top: 360, right: 1200, bottom: 420 },
    itemCount: 4, groupCount: 1,
  },
  {
    name: "footer 与触发框底边齐平（向下可用空间为 0）",
    vw: 1024, vh: 620,
    trigger: { left: 300, top: 300, right: 640, bottom: 336 },
    headerBottom: 60,
    footer: { left: 100, top: 336, right: 900, bottom: 396 },
    itemCount: 2, groupCount: 1,
  },
];

/** 旧版（PA-P0 之前）几何：完全不知道 footer 存在，仅按视口与弹窗头部计算。 */
function legacyGeometryIgnoringFooter(c: GeometryCase): ForwardDropdownPosition {
  const margin = 8;
  const gap = 6;
  const width = Math.min(Math.max(c.trigger.right - c.trigger.left, 220), Math.max(120, c.vw - margin * 2));
  const left = Math.max(margin, Math.min(c.trigger.left, Math.max(margin, c.vw - width - margin)));
  const spaceBelow = Math.max(0, c.vh - c.trigger.bottom - gap - margin);
  const spaceAbove = Math.max(0, c.trigger.top - gap - margin);
  const estimated = estimateForwardDropdownHeight(c.itemCount, c.groupCount);
  const flipUp = spaceBelow < Math.min(estimated, 200) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(0, Math.min(336, flipUp ? spaceAbove : spaceBelow));
  if (flipUp) {
    return { left, bottom: Math.max(margin, c.vh - c.trigger.top + gap), width, maxHeight, placement: "up" };
  }
  return { left, top: Math.max(margin, c.trigger.bottom + gap), width, maxHeight, placement: "down" };
}

describe("P0-2 转发下拉浮层几何避让 footer（纯函数）", () => {
  it("多组视口/footer 矩形下浮层与 footer 相交面积恒为 0、不越出视口、保留可用高度", () => {
    for (const c of GEOMETRY_CASES) {
      const pos = computeForwardDropdownGeometry({
        viewportWidth: c.vw,
        viewportHeight: c.vh,
        trigger: c.trigger,
        headerBottom: c.headerBottom,
        footer: c.footer,
        itemCount: c.itemCount,
        groupCount: c.groupCount,
        margin: 8,
        gap: 6,
        maxHeight: 336,
      });
      const rect = geometryRect(pos, c.vh);
      expect(intersectionArea(rect, c.footer), `${c.name} 与 footer 相交`).toBe(0);
      expect(rect.top, `${c.name} 顶边越界/盖住弹窗头部`).toBeGreaterThanOrEqual(pos.placement === "up" ? c.headerBottom : 8);
      expect(rect.bottom, `${c.name} 底边越出视口安全区`).toBeLessThanOrEqual(c.vh - 8);
      expect(rect.left, `${c.name} 左边越界`).toBeGreaterThanOrEqual(8);
      expect(rect.right, `${c.name} 右边越界`).toBeLessThanOrEqual(c.vw - 8);
      expect(pos.maxHeight, `${c.name} 可用高度不足`).toBeGreaterThanOrEqual(96);
      expect(pos.maxHeight, `${c.name} 超出上限`).toBeLessThanOrEqual(336);
    }
  });

  it("变异自证：旧版不避让 footer 的函数在同一判据下确实产生相交（判据可失败）", () => {
    const overlapping = GEOMETRY_CASES.map((c) => {
      const pos = legacyGeometryIgnoringFooter(c);
      return { name: c.name, area: intersectionArea(geometryRect(pos, c.vh), c.footer) };
    }).filter((x) => x.area > 0);
    expect(overlapping.length).toBeGreaterThanOrEqual(2);
    expect(overlapping.map((x) => x.name)).toEqual(expect.arrayContaining(["桌面 1500x900 正常向下展开", "矮屏 1024x500 向下展开但受 footer 顶边截断"]));
  });

  it("DOM 集成：SessionForwardDialog 量到可见 footer 后收缩 maxHeight，不覆盖底部按钮栏", async () => {
    const rows = [
      { sessionId: "sess-src", sessionUid: "uid-src", host: "dsh", title: "当前会话", status: "active", lastSeenAt: "2026-12-30T10:00:00.000Z" },
      { sessionId: "sess-a", sessionUid: "uid-a", host: "dsh", title: "他人会话甲", status: "active", lastSeenAt: "2026-12-30T09:00:00.000Z" },
    ];
    const fetchImpl = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ ok: true, data: rows }),
    })) as unknown as typeof fetch;
    render(
      <SessionForwardDialog
        open
        selectedText="要转发的原文"
        sourceLabel="来源"
        currentHostSessionId="sess-src"
        fetchImpl={fetchImpl}
        onClose={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(1));

    const trigger = screen.getByTestId("session-forward-trigger") as HTMLButtonElement;
    const footer = document.querySelector(".sf-dialog-foot") as HTMLElement;
    const triggerRect = { left: 300, top: 140, right: 640, bottom: 176, width: 340, height: 36, x: 300, y: 140, toJSON: () => ({}) } as DOMRect;
    const footerRect = { left: 120, top: 430, right: 900, bottom: 480, width: 780, height: 50, x: 120, y: 430, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(triggerRect);
    vi.spyOn(footer, "getBoundingClientRect").mockReturnValue(footerRect);

    fireEvent.click(trigger);
    const dropdown = screen.getByTestId("session-forward-dropdown");
    await waitFor(() => expect(dropdown.hasAttribute("hidden")).toBe(false));
    const top = Number.parseFloat(dropdown.style.top);
    const maxHeight = Number.parseFloat(dropdown.style.maxHeight);
    const rect: ForwardDropdownRect = { left: 300, right: 640, top, bottom: top + maxHeight };
    expect(intersectionArea(rect, { left: 120, right: 900, top: 430, bottom: 480 })).toBe(0);
    expect(top + maxHeight).toBeLessThanOrEqual(430 - 6);
    // 旧版会给出 min(336, 768-176-6-8)=336 → bottom=518 > footer.top=430，必然相交。
    const legacyMax = Math.min(336, window.innerHeight - 176 - 6 - 8);
    expect(top + legacyMax).toBeGreaterThan(430);
  });
});

describe("P0-2 SessionForwardDialog：未显式选择时不预填他人、发送按钮禁用", () => {
  function sessionsFetch(rows: readonly Record<string, unknown>[]) {
    return vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ ok: true, data: rows }),
    })) as unknown as typeof fetch;
  }

  it("默认未选择 → 占位提示 + 两个发送按钮 disabled；显式点击后才可发送；清空后再次禁用", async () => {
    const rows = [
      { sessionId: "sess-src", sessionUid: "uid-src", host: "dsh", title: "当前会话", status: "active", lastSeenAt: "2026-12-30T10:00:00.000Z" },
      { sessionId: "sess-a", sessionUid: "uid-a", host: "dsh", title: "他人会话甲", status: "active", lastSeenAt: "2026-12-30T09:00:00.000Z" },
      { sessionId: "sess-b", sessionUid: "uid-b", host: "dsh", title: "他人会话乙", status: "idle", lastSeenAt: "2026-12-30T08:00:00.000Z" },
    ];
    render(
      <SessionForwardDialog
        open
        selectedText="原文"
        sourceLabel="来源"
        currentHostSessionId="sess-src"
        fetchImpl={sessionsFetch(rows)}
        onClose={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    const trigger = screen.getByTestId("session-forward-trigger") as HTMLButtonElement;
    const send = () => screen.getByTestId("session-forward-send") as HTMLButtonElement;
    const draft = () => screen.getByTestId("session-forward-draft") as HTMLButtonElement;

    expect(trigger.textContent).toContain("请选择目标会话");
    expect(trigger.getAttribute("data-session-uid")).toBeNull();
    expect(send().disabled).toBe(true);
    expect(draft().disabled).toBe(true);
    expect(screen.queryByTestId("session-forward-agent-link")).toBeNull();

    const target = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-a"]') as HTMLButtonElement;
    fireEvent.click(target);
    expect(trigger.textContent).toContain("他人会话甲");
    expect(trigger.getAttribute("data-session-uid")).toBe("uid-a");
    expect(send().disabled).toBe(false);
    expect(draft().disabled).toBe(false);

    fireEvent.click(screen.getByTestId("session-forward-clear"));
    expect(trigger.textContent).toContain("请选择目标会话");
    expect(send().disabled).toBe(true);
    expect(draft().disabled).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3) IN-2026-12-31-015 两域样式：宿主嵌入控件跟随官方 token，自有界面仍 >=15px
// ─────────────────────────────────────────────────────────────────────────────

describe("P0-3 SelectionForwardSlot 宿主原生嵌入域跟随官方样式（IN-2026-12-31-015）", () => {
  it("按钮样式与官方 QuoteSelection.action 同语义：font:var(--dsw-font-xs-13)，不写死 15px/20px、不放大宿主小字号", () => {
    // 官方 DSH 0.4.1-alpha.1：QuoteSelection.module.css `.action` 使用 font: var(--dsw-font-xs-13)；
    // ui-theme gradient-shadow-text.css 定义 --dsw-font-xs-13: 13px/20px var(--dsw-font-family)。
    // 宿主官方前台嵌入能力必须跟随官方字号/主题设置（owner IN-2026-12-31-015），不得硬编码放大成 15px。
    const source = readSource("src/client/native-slots/SelectionForwardSlot.tsx");
    expect(source).toContain("font:var(--dsw-font-xs-13)");
    expect(source).not.toMatch(/font-size:\s*15px/);
    expect(source).not.toMatch(/line-height:\s*20px/);

    const { container } = render(
      <SelectionForwardSlot readText={() => "一段选中的文字"} clearSelection={() => {}} dismiss={() => {}} />,
    );
    const styleText = Array.from(container.querySelectorAll("style")).map((el) => el.textContent ?? "").join("");
    expect(styleText).toContain(".sf-sel-forward-btn{");
    expect(styleText).toContain("--dsw-font-xs-13");
    const btnRule = styleText.match(/\.sf-sel-forward-btn\{([^}]*)\}/)?.[1] ?? "";
    // 与官方 QuoteSelection `.action` 逐项同语义：padding 5px 10px、透明底、label-primary、nowrap、pointer。
    expect(btnRule).toContain("font:var(--dsw-font-xs-13)");
    expect(btnRule).toContain("padding:5px 10px");
    expect(btnRule).toContain("border:0");
    expect(btnRule).toContain("border-radius:0");
    expect(btnRule).toContain("background:transparent");
    expect(btnRule).toContain("color:var(--dsw-alias-label-primary)");
    expect(btnRule).toContain("white-space:nowrap");
    expect(btnRule).toContain("cursor:pointer");
    // 不写死字号/行高/字重，更不把宿主的小字号放大成 15px：跟随宿主 token，而不是覆盖宿主设置。
    expect(btnRule).not.toMatch(/font-size\s*:/);
    expect(btnRule).not.toMatch(/line-height\s*:/);
    expect(btnRule).not.toMatch(/font-weight\s*:/);
    expect(btnRule).not.toContain("15px");
    // hover / focus-visible 与官方一致使用官方浮层悬停色（且 hover 仅在支持悬停的设备生效）。
    expect(styleText).toContain(".sf-sel-forward-btn:focus-visible{background:var(--dsw-alias-button-floating-hover);}");
    expect(styleText).toContain("@media (hover: hover){.sf-sel-forward-btn:hover{background:var(--dsw-alias-button-floating-hover);}}");

    const button = screen.getByTestId("selection-forward-slot-button") as HTMLButtonElement;
    expect(button.getAttribute("aria-label")).toBe("转发文本");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.style.fontSize).toBe("");
    expect(button.style.lineHeight).toBe("");
  });

  it("自有域不随宿主降档：SuperFish 表面样式与基础控件仍保持 >=15px 字号底线、不消费宿主小字号 token", () => {
    expect(SURFACE_STYLES_CSS).toContain("font-size: var(--sf-font-body, 15px)");
    expect(UI_PRIMITIVES_CSS).toContain("font-size: 15px;");
    expect(SURFACE_STYLES_CSS).not.toContain("--dsw-font-xs-13");
    expect(UI_PRIMITIVES_CSS).not.toContain("--dsw-font-xs-13");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4) 深链真到达：home / artifact / proposal / onboarding-run
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 文件内叠加 GET /home/daily-session 合法回包（不改共享 helper，写面仅限本测试文件）：
 * 无日常会话 → `{ session: null }` 是 IN-026 合法应答，日常总控展示诚实的「开启日常会话」空态，
 * 不再因为共享 mock 的 fallback `{}` 缺少 `session` 字段而弹出无关的请求失败 alert。
 */
function overrideDailySessionEndpoint(ctrl: SoulShellMockController): void {
  const orig = ctrl.fetchMock.getMockImplementation()!;
  ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const path = new URL(rawUrl, "http://localhost").pathname.replace(/^\/superfish\/api/, "");
    if (method === "GET" && path === "/home/daily-session") {
      return new Response(
        JSON.stringify({ ok: true, data: { session: null }, error: null, meta: { ts: "2026-12-31T08:00:00.000Z", durationMs: 1 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return orig(input, init);
  });
}

function mountShell(options: {
  readonly onOpenSelfHome?: () => void;
  readonly initialTab?: "project" | "works" | "knowledge" | "bot" | "evolution" | "settings";
  readonly onProposalNavResult?: (seq: number, found: boolean) => void;
} = {}) {
  overrideDailySessionEndpoint(installSoulShellMockFetch());
  window.history.replaceState(null, "", "/");
  const hasOverride = Object.prototype.hasOwnProperty.call(options, "onOpenSelfHome");
  const onOpenSelfHome = hasOverride ? options.onOpenSelfHome : vi.fn();
  if (!swrMock.data.has("/evolution/inbox")) {
    swrMock.data.set("/evolution/inbox", makeEvolutionInbox({ ready: [makeAdmissionProposal("pr_target", "PA目标提案标题")] }));
  }
  const buildTree = () => (
    <StageN1Shell
      openSession={() => {}}
      settingsPage={<div data-testid="settings-probe">设置页</div>}
      initialTab={options.initialTab ?? "settings"}
      {...(onOpenSelfHome ? { onOpenSelfHome } : {})}
      {...(options.onProposalNavResult ? { onProposalNavResult: options.onProposalNavResult } : {})}
    />
  );
  const view = render(buildTree());
  return { view, onOpenSelfHome, rerenderShell: () => view.rerender(buildTree()) };
}

const dataPage = (): string | null => document.querySelector(".n1-shell")?.getAttribute("data-page") ?? null;

describe("P0-4 深链 home", () => {
  it("home 默认落超级肥鱼日常、focus=projects 落现场，不弹品牌彩蛋且正常 ack；品牌标点击直达日常总控，不调用已退役 onOpenSelfHome", async () => {
    const { onOpenSelfHome, view } = mountShell();
    expect(dataPage()).toBe("settings");
    act(() => { fallbackSuperfishNavigator.navigate({ type: "home" }); });
    await waitFor(() => expect(dataPage()).toBe("evolution"));
    await waitFor(() => expect(document.querySelector('[data-testid="she-home-page"]')?.getAttribute("data-she-tab")).toBe("home"));
    // 合法日常回包 {session:null} → 诚实的「无日常会话」空态，而非请求失败 alert。
    await waitFor(() => expect(screen.getByTestId("she-home-no-session")).toBeTruthy());
    expect(screen.queryByTestId("she-home-session-error")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(onOpenSelfHome).not.toHaveBeenCalled();

    act(() => { fallbackSuperfishNavigator.navigate({ type: "home", focus: "projects" }); });
    await waitFor(() => expect(dataPage()).toBe("project"));
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(onOpenSelfHome).not.toHaveBeenCalled(); // home 深链不再冒充彩蛋入口

    // m6x 品牌标真实导航（StageN1Shell：onClick → home focus=chat）：直达日常总控并聚焦对话输入框，
    // 旧彩蛋回调 onOpenSelfHome 已退役、不得再被依赖。
    fireEvent.click(screen.getByRole("button", { name: "唤醒超级肥鱼" }));
    await waitFor(() => expect(dataPage()).toBe("evolution"));
    await waitFor(() => expect(document.querySelector('[data-testid="she-home-page"]')?.getAttribute("data-she-tab")).toBe("home"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("she-home-chat-input")), { timeout: 8000 });
    expect(onOpenSelfHome).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="egg-self-home-body"]')).toBeNull(); // 不弹品牌彩蛋
    expect(screen.queryByRole("dialog", { name: "超级肥鱼" })).toBeNull();
    expect(document.querySelector('.sf-feedback[role="alert"]')).toBeNull(); // 导航无告警
    expect(peekDeepLinkQueue()).toHaveLength(0);
    view.unmount();
  });

  it("环境未提供 onOpenSelfHome 时 home 深链仍落到日常总控且正常 ack、导航无告警、日常不报无关错误", async () => {
    mountShell({ onOpenSelfHome: undefined });
    act(() => { fallbackSuperfishNavigator.navigate({ type: "home" }); });
    await waitFor(() => expect(dataPage()).toBe("evolution"));
    await waitFor(() => expect(document.querySelector('[data-testid="she-home-page"]')?.getAttribute("data-she-tab")).toBe("home"));
    await waitFor(() => expect(screen.getByTestId("she-home-no-session")).toBeTruthy());
    // 导航反馈范围：无壳层 Feedback 告警、无进化页定位提示；日常页也不落请求失败态。
    expect(document.querySelector('.sf-feedback[role="alert"]')).toBeNull();
    expect(screen.queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(screen.queryByTestId("she-home-session-error")).toBeNull();
    expect(screen.queryByTestId("she-home-messages-error")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });
});

describe("P0-4 深链 onboarding-run", () => {
  it("打开壳内 SfDialog 并挂载真实 IngestProgressCard(runId)，关闭后干净卸载，队列已 ack", async () => {
    mountShell();
    act(() => { fallbackSuperfishNavigator.navigate({ type: "onboarding-run", runId: "run_honest_1" }); });
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("入库任务进度");
    const card = within(dialog).getByTestId("mock-ingest-progress");
    expect(card.getAttribute("data-run-id")).toBe("run_honest_1");
    expect(card.getAttribute("data-api-base")).toBe("/superfish/api/v3");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByTestId("mock-ingest-progress")).toBeNull();
  });

  it("runId 为空时明确报错并正常 ack，不打开空弹窗", async () => {
    mountShell();
    act(() => { fallbackSuperfishNavigator.navigate({ type: "onboarding-run", runId: "   " }); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("未能打开入库任务进度：任务标识为空"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });
});

describe("P0-4 深链 proposal", () => {
  it("evolution：真实 SheHomePage 定位 proposalId 选中并回调 true；未找到时如实报错、队列已 ack", async () => {
    const results: Array<[number, boolean]> = [];
    const p1 = makeAdmissionProposal("pr_target", "PA目标提案标题");
    swrMock.data.set("/evolution/inbox", makeEvolutionInbox({ ready: [p1] }));
    const { view, rerenderShell } = mountShell({ onProposalNavResult: (seq, found) => { results.push([seq, found]); } });
    act(() => { fallbackSuperfishNavigator.navigate({ type: "proposal", proposalId: "pr_target", tab: "evolution" }); });
    await waitFor(() => expect(dataPage()).toBe("evolution"));
    await waitFor(() => expect(document.querySelector('[data-testid="sf-growth-title"]')?.textContent ?? "").toContain("PA目标提案标题"), { timeout: 8000 });
    await waitFor(() => expect(results.some(([, f]) => f === true)).toBe(true), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => { fallbackSuperfishNavigator.navigate({ type: "proposal", proposalId: "pr_does_not_exist" }); });
    // SWR mock here has a no-op refresh (does not revalidate data); a host rerender lets GrowthStage re-check inbox.
    await waitFor(() => {
      rerenderShell();
      expect(results.some(([, f]) => f === false)).toBe(true);
    }, { timeout: 8000 });
    // 寻址失败同时呈现两层诚实提示（既有契约：m6x-shell-alert / soul-shell-integration 已锁定，不是误报成功）：
    // 1) 进化页内联定位提示（GrowthStage nav-note，role=alert）。
    await waitFor(() => {
      const inline = document.querySelector('[data-testid="sf-growth-nav-note"]');
      expect(inline).not.toBeNull();
      expect(inline!.getAttribute("role")).toBe("alert");
      expect(inline!.textContent).toContain("未找到该提案（可能已被处理）");
    }, { timeout: 8000 });
    // 2) Shell Feedback 持久 danger 告警（整卡 role=alert，自带关闭按钮，挂在壳层 Floating Feedback 栈内）。
    const shellAlert = await waitFor(() => {
      const el = document.querySelector('.sf-feedback.sf-soul-banner[role="alert"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    }, { timeout: 8000 });
    expect(shellAlert.getAttribute("data-tone")).toBe("danger");
    expect(shellAlert.textContent).toContain("未能找到对应进化/记忆提案：可能已处理或已撤回");
    expect(shellAlert.closest(".sf-soul-shell")).not.toBeNull();
    expect(within(shellAlert).getByRole("button", { name: "关闭导航提示" })).toBeTruthy();
    // 文案诚实：两条都在说「未找到」，无任何成功/已定位表态，也无绿色成功 Feedback。
    expect(shellAlert.textContent).not.toContain("已找到");
    expect(shellAlert.textContent).not.toContain("成功");
    expect(document.querySelector('.sf-feedback[data-tone="ok"]')).toBeNull();
    // 两条提示均存在于 DOM 且分属各自容器（不是同一条的重复 role 节点）。
    const alertNodes = Array.from(document.querySelectorAll('[role="alert"]'));
    expect(alertNodes.filter((el) => el.getAttribute("data-testid") === "sf-growth-nav-note")).toHaveLength(1);
    expect(alertNodes.filter((el) => el.classList.contains("sf-soul-banner"))).toHaveLength(1);
    expect(shellAlert.contains(document.querySelector('[data-testid="sf-growth-nav-note"]'))).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    view.unmount();
  });

  it("self：没有精确入口时不切设置页假装到达，明确报错并正常 ack", async () => {
    mountShell();
    act(() => { fallbackSuperfishNavigator.navigate({ type: "proposal", proposalId: "pr_self", tab: "self" }); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("未能定位到对应本体提案：该提案可能已处理或入口已调整"));
    expect(dataPage()).toBe("settings");
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });

  it("EvolutionPage：队列数据就绪后按自身 proposalId 精确选中目标提案；找不到时回报 false", async () => {
    const proposal1 = makeAdmissionProposal("adm_pa_1", "第一份候选经验");
    const proposal2 = makeAdmissionProposal("adm_pa_2", "目标提案标题");
    const overview = { counts: { pendingDecisions: 2, readyDecisions: 2, memories: 2 } };

    // Loading first: deep link must wait for the first inbox answer.
    swrMock.loading.set("/evolution/inbox", true);
    swrMock.data.set("/overview", overview);
    const onResult = vi.fn();
    const first = render(
      <EvolutionPage
        isActive
        requestedProposalId="adm_pa_2"
        proposalNavSeq={41}
        onProposalNavResult={onResult}
        onInspectProvenance={() => {}}
      />,
    );
    expect(onResult).not.toHaveBeenCalled();
    swrMock.loading.set("/evolution/inbox", false);
    swrMock.data.set("/evolution/inbox", makeEvolutionInbox({ ready: [proposal1, proposal2] }));
    first.rerender(
      <EvolutionPage
        isActive
        requestedProposalId="adm_pa_2"
        proposalNavSeq={41}
        onProposalNavResult={onResult}
        onInspectProvenance={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "目标提案标题" })).toBeTruthy());
    const targetRow = document.querySelector('.ev-row-item[title="目标提案标题"]') as HTMLElement;
    expect(targetRow.getAttribute("aria-current")).toBe("true");
    expect(onResult).toHaveBeenCalledWith(41, true);
    first.unmount();

    // Not found (settled inbox without that proposalId) → honest false result.
    swrMock.data.set("/evolution/inbox", makeEvolutionInbox({ ready: [proposal1] }));
    const onMissing = vi.fn();
    render(
      <EvolutionPage
        isActive
        requestedProposalId="adm_missing"
        proposalNavSeq={42}
        onProposalNavResult={onMissing}
        onInspectProvenance={() => {}}
      />,
    );
    await waitFor(() => expect(onMissing).toHaveBeenCalledWith(42, false));
  });
});

describe("P0-4 深链 artifact", () => {
  it("真实作品库收到 artifact 后切到作品页并打开精确作品审片，队列已 ack", async () => {
    mountShell({ initialTab: "project" });
    act(() => { fallbackSuperfishNavigator.navigate({ type: "artifact", artifactId: "out-a1", versionId: "d-a2" }); });
    await waitFor(() => expect(dataPage()).toBe("works"));
    await screen.findByText("返回作品库", {}, { timeout: 8000 });
    expect(document.getElementById("sf-soul-tab-works")?.getAttribute("aria-selected")).toBe("true");
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });

  it("作品库索引里找不到该作品时由真实作品库给出诚实提示并 ack，不假装打开审片", async () => {
    mountShell({ initialTab: "project" });
    act(() => { fallbackSuperfishNavigator.navigate({ type: "artifact", artifactId: "dlv_missing" }); });
    await waitFor(() => expect(dataPage()).toBe("works"));
    await screen.findByText("未找到该作品，可能不在当前筛选范围", {}, { timeout: 8000 });
    expect(screen.queryByText("返回作品库")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });

  it("artifactId 为空时壳层直接报错并 ack", async () => {
    mountShell();
    act(() => { fallbackSuperfishNavigator.navigate({ type: "artifact", artifactId: "   " }); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("未能打开对应交付物：交付物标识为空"));
    expect(dataPage()).toBe("settings");
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Evolution fixtures
// ─────────────────────────────────────────────────────────────────────────────

function makeAdmissionProposal(proposalId: string, title: string): Record<string, unknown> {
  const body = "这是一条用于验证深链精确定位的提案正文。";
  return {
    proposalId,
    scopeId: "通用经验",
    kind: "lesson",
    riskTier: "low",
    title,
    body,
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
      coldStart: false,
      blockingReason: null,
    },
    storyCard: {
      headline: "一条待确认的经验",
      originStory: "来自最近一次复盘。",
      evidenceBasis: "同场景下重复出现的做法。",
      proposedTitle: title,
      proposedBody: body,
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
    proposedAt: "2026-12-30T02:00:00.000Z",
    decidedBy: null,
    decidedAt: null,
    aiDelegation: null,
  };
}

function makeEvolutionInbox(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
      vaultTotalDocs: 0,
      vaultAnalyzedDocs: 0,
      corpusTotalSegments: 0,
      corpusTriagedSegments: 0,
      corpusHighValueSegments: 0,
      corpusJunkSegments: 0,
      analystSessionsExcluded: 0,
      recentBatches: [],
    },
    ...overrides,
  };
}
