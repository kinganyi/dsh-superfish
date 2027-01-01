// @vitest-environment jsdom
/**
 * R-52：右侧栏超时/异常卡「柔和居中纸感卡」+ 项目主页整页加载居中 block 舞台（小提示）。
 * 锁定：useLoad 默认 inline 不变；stage 加载/失败重试闭环；整页集成与初始加载；超时卡 DOM/交互/样式；新增字号门禁。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useLoad } from "../src/client/stage-n1/project-follow/common.tsx";
import { projectStyles } from "../src/client/stage-n1/project-follow/styles.ts";
import ProjectFollowPage from "../src/client/stage-n1/project-follow/index.tsx";
import { SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { railPrint } from "../src/client/sidebar-rail/railPrint.ts";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import type { StageN1ProjectApiClient, N1ProjectDetail } from "../src/shared/stage-n1-contracts.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";

function Harness({ load, subject, stage }: { load: () => Promise<string>; subject: string; stage?: boolean }) {
  const { value, pending } = useLoad(load, subject, stage ? { presentation: "stage" } : undefined);
  return (
    <div data-testid="harness">
      {pending}
      {value !== undefined && <p data-testid="value">{value}</p>}
    </div>
  );
}

const NOW = "2026-12-29T10:00:00.000Z";
function project(id: string, name: string): N1ProjectDetail {
  return {
    id, name, description: "", rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 0,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: "", goalVersion: 1,
  };
}

function makeClient(overrides: Record<string, unknown> = {}) {
  const p = project("p1", "SuperFish 自进化");
  return {
    listProjects: vi.fn(async () => [p]),
    getProject: vi.fn(() => new Promise<N1ProjectDetail>(() => {})),
    renameProject: vi.fn(), archiveProject: vi.fn(), deleteProject: vi.fn(), createProject: vi.fn(),
    saveProjectGoal: vi.fn(), listProjectResources: vi.fn(async () => []),
    listProjectSessions: vi.fn(async () => []), getExecutorCatalog: vi.fn(async () => []),
    listBots: vi.fn(async () => []), listCandidateSessions: vi.fn(async () => []),
    bindProjectSessions: vi.fn(async () => []), updateProjectSession: vi.fn(), unbindProjectSession: vi.fn(async () => {}),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    saveProjectSettings: vi.fn(), listOutcomes: vi.fn(async () => []),
    createOutcome: vi.fn(), updateOutcomeRequirement: vi.fn(), pushOutcomeAsk: vi.fn(),
    acceptOutcomeVersion: vi.fn(), intakeOutcomeVersion: vi.fn(), organizeOutcomeGroups: vi.fn(),
    ...overrides,
  };
}

const railContext: RailContextDto = {
  sessionUid: "ses_1", hostSessionId: "host-1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

function railMocks() {
  return {
    getContext: vi.fn(async () => railContext),
    getContextReceipt: vi.fn(),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })),
    createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), restoreNote: vi.fn(), sendNote: vi.fn(),
    syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(), decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(),
    listProjectSessions: vi.fn(async () => []),
  };
}

beforeEach(() => {
  // SfLoading silently hydrates /loading-tips on first mount; keep the transport pending and silent.
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
});

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("R-52 useLoad 呈现模式", () => {
  it("1) 默认 inline 行为不变：pf-hint + inline SfLoading，无小提示、无 stage 容器；reject 时 pf-alert + 重试", async () => {
    let reject!: (error: unknown) => void;
    const load = vi.fn(() => new Promise<string>((_resolve, rej) => { reject = rej; }));
    const { container } = render(<Harness load={load} subject="伙伴" />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const hint = container.querySelector(".pf-hint") as HTMLElement;
    expect(hint).toBeTruthy();
    expect(hint.querySelector('[data-sf-loading="inline"]')).toBeTruthy();
    expect(container.querySelector(".sf-loading-tip")).toBeNull();
    expect(screen.queryByTestId("pf-stage-loading")).toBeNull();

    await act(async () => { reject(new Error("请求失败：网络中断")); await Promise.resolve(); });
    const alert = await screen.findByRole("alert");
    expect(alert.className).toContain("pf-alert");
    expect(alert.textContent).toContain("伙伴加载失败：网络中断");
    expect(within(alert).getByRole("button", { name: "重试" })).toBeTruthy();
    expect(container.querySelector(".pf-stage-loading")).toBeNull();
  });

  it("2) stage 模式：pf-stage-loading 内居中 block + 小提示，无 pf-hint 包装，外层自身不带 role=status", async () => {
    const load = vi.fn(() => new Promise<string>(() => {}));
    const { container } = render(<Harness load={load} subject="项目" stage />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const stage = screen.getByTestId("pf-stage-loading");
    expect(stage.className).toContain("pf-stage-loading");
    expect(stage.getAttribute("role")).toBeNull();
    const block = stage.querySelector('[data-sf-loading="block"]') as HTMLElement;
    expect(block).toBeTruthy();
    expect(block.getAttribute("role")).toBe("status");
    expect(stage.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(stage.textContent).toContain("正在读取项目…");
    expect(stage.querySelector(".sf-loading-label")?.textContent).toBe("正在读取项目…");
    const tip = stage.querySelector(".sf-loading-tip") as HTMLElement;
    expect(tip).toBeTruthy();
    expect(tip.textContent).toContain("小提示");
    expect(container.querySelector(".pf-hint")).toBeNull();
    expect(stage.parentElement).toBe(screen.getByTestId("harness"));
  });

  it("3) stage 模式失败与重试闭环：pf-stage-error 内 role=alert 显示超时文案，点击重试触发第二次 load 并在 resolve 后清除错误展示 value", async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error("请求超时，请稍后重试"))
      .mockResolvedValueOnce("项目数据已就绪");
    render(<Harness load={load} subject="项目" stage />);
    const stageError = await screen.findByTestId("pf-stage-error");
    expect(stageError.className).toContain("pf-stage-loading");
    expect(stageError.className).toContain("pf-stage-error");
    const card = stageError.querySelector(".pf-stage-error-card") as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.getAttribute("role")).toBe("alert");
    const alert = screen.getByRole("alert");
    expect(alert).toBe(card);
    expect(alert.textContent).toContain("请求超时，请稍后重试");
    expect(within(card).getByRole("button", { name: "重试" })).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);

    fireEvent.click(within(card).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    const value = await screen.findByTestId("value");
    expect(value.textContent).toBe("项目数据已就绪");
    expect(screen.queryByTestId("pf-stage-error")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("R-52 项目主页整页加载居中舞台", () => {
  it("4) 整页集成（列表就绪、详情加载中）：顶部标题可见，主区域 pf-stage-loading 内 block + 正在读取项目… + 小提示，无 pf-hint 加载占位", async () => {
    const client = makeClient({ getProject: vi.fn(() => new Promise<N1ProjectDetail>(() => {})) });
    const { container } = render(<ProjectFollowPage client={client as unknown as StageN1ProjectApiClient} />);
    await screen.findByText("SuperFish 自进化");
    await screen.findByText("正在读取项目…");
    const root = container.querySelector(".pf-root") as HTMLElement;
    expect(root).toBeTruthy();
    const title = root.querySelector(".pf-title") as HTMLElement;
    expect(title).toBeTruthy();
    expect(title.textContent).toContain("SuperFish 自进化");

    const stage = screen.getByTestId("pf-stage-loading");
    expect(stage.className).toContain("pf-stage-loading");
    expect(stage.querySelector('[data-sf-loading="block"]')).toBeTruthy();
    expect(stage.textContent).toContain("正在读取项目…");
    const tip = stage.querySelector(".sf-loading-tip") as HTMLElement;
    expect(tip).toBeTruthy();
    expect(tip.textContent).toContain("小提示");
    // pending 是 .pf-root 的直接子项（CSS > 选择器命中）；不存在旧的 .pf-root > .pf-hint 加载占位。
    expect(stage.parentElement).toBe(root);
    expect(Array.from(root.children).some(el => el.classList.contains("pf-hint"))).toBe(false);

    // 样式常量静态契约。
    expect(projectStyles).toContain(".pf-root > .pf-stage-loading{flex:1 1 auto;");
    const rule = projectStyles.match(/\.pf-root\s*>\s*\.pf-stage-loading\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/flex:\s*1/);
    expect(rule).toMatch(/justify-content:\s*center/);
    expect(rule).toMatch(/align-items:\s*center/);
  });

  it("5) 初始项目列表加载：pf-stage-loading 是 .pf-root 直接子元素，内含 block SfLoading 与正在读取项目列表…", async () => {
    const pending = new Promise<never>(() => {});
    const client = makeClient({ listProjects: vi.fn(() => pending) });
    const { container } = render(<ProjectFollowPage client={client as unknown as StageN1ProjectApiClient} />);
    const root = container.querySelector(".pf-root") as HTMLElement;
    expect(root).toBeTruthy();
    const stage = root.querySelector('[data-testid="pf-stage-loading"]') as HTMLElement;
    await waitFor(() => expect(stage).toBeTruthy());
    expect(stage.parentElement).toBe(root);
    expect(stage.parentElement?.classList.contains("pf-root")).toBe(true);
    expect(stage.querySelector('[data-sf-loading="block"]')).toBeTruthy();
    expect(stage.textContent).toContain("正在读取项目列表…");
    expect(Array.from(root.children).some(el => el.classList.contains("pf-hint"))).toBe(false);
  });
});

describe("R-52 右侧栏超时/异常卡「柔和居中纸感卡」", () => {
  it("6) 超时卡：居中纸感卡 + .folio-object 在卡内、单一 alert 原文、重试原会话/选择其他会话回选择态、样式契约", async () => {
    const m = railMocks();
    m.getContext.mockRejectedValue(new Error("请求超时，请稍后重试"));
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    await act(async () => { await store.setSessionUid("ses_bad"); });
    expect(store.getState().contextError).toBe("请求超时，请稍后重试");
    render(<SidebarRailView store={store} listSessionOptions={vi.fn(async () => [])} />);

    const errorRoot = screen.getByTestId("rail-session-error");
    expect(errorRoot.classList.contains("sfr-session-error")).toBe(true);
    const card = errorRoot.querySelector(".sfr-session-error-card") as HTMLElement;
    expect(card).toBeTruthy();
    const plate = card.querySelector(".sfr-session-error-plate") as HTMLElement;
    expect(plate).toBeTruthy();
    expect(plate.getAttribute("aria-hidden")).toBe("true");
    expect(plate.querySelector(".folio-object")).toBeTruthy();
    expect(card.querySelector(".folio-object")).toBeTruthy();
    expect(errorRoot.querySelector(".folio-object")).toBeTruthy();

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("请求超时，请稍后重试");
    expect(alert.className).toContain("sfr-error");
    expect(card.contains(alert)).toBe(true);

    const actions = card.querySelector(".sfr-session-error-actions") as HTMLElement;
    expect(actions).toBeTruthy();
    expect(within(actions).getAllByRole("button")).toHaveLength(2);
    const retryBtn = within(actions).getByRole("button", { name: "重试" }) as HTMLButtonElement;
    const otherBtn = within(actions).getByRole("button", { name: "选择其他会话" }) as HTMLButtonElement;
    expect(retryBtn.className).toContain("sf-btn-primary");
    expect(actions.contains(retryBtn)).toBe(true);
    expect(actions.contains(otherBtn)).toBe(true);

    const setUid = vi.spyOn(store, "setSessionUid");
    setUid.mockClear();
    fireEvent.click(retryBtn);
    expect(setUid).toHaveBeenCalledWith("ses_bad");
    await waitFor(() => expect(screen.getByTestId("rail-session-error")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toBe("请求超时，请稍后重试");

    fireEvent.click(screen.getByRole("button", { name: "选择其他会话" }));
    await screen.findByTestId("rail-session-gate");
    expect(store.getState().sessionUid).toBeNull();
    expect(screen.queryByTestId("rail-session-error")).toBeNull();

    // 可见文案红线。
    const text = errorRoot.textContent || "";
    expect(text).not.toContain("您");
    expect(text).not.toContain("Owner");
    expect(text).not.toMatch(/[✓✗]/);

    // 样式契约。
    const cardRule = railPrint.match(/\.sfr-desk \.sfr-session-error-card\{([^}]*)\}/)?.[1] ?? "";
    expect(cardRule).toMatch(/border-radius:16px/);
    expect(cardRule).toMatch(/align-items:center/);
    expect(cardRule).toMatch(/text-align:center/);
    expect(cardRule).toMatch(/max-width:300px/);
    expect(cardRule).toMatch(/background:var\(--sfr-layer\)/);
    const errRule = railPrint.match(/\.sfr-desk \.sfr-session-error-card \.sfr-error\{([^}]*)\}/)?.[1] ?? "";
    expect(errRule).toMatch(/color:var\(--sfr-ink\)/);
    expect(errRule).toMatch(/font-size:15px/);
    const btnRule = railPrint.match(/\.sfr-desk \.sfr-session-error-actions \.sf-btn\{([^}]*)\}/)?.[1] ?? "";
    expect(btnRule).toMatch(/min-height:32px/);
    const rootRule = railPrint.match(/\.sfr-desk \.sfr-session-error\{([^}]*)\}/)?.[1] ?? "";
    expect(rootRule).toMatch(/justify-content:center/);
    expect(rootRule).toMatch(/background:transparent/);
  });

  it("7) 全量新增样式字号门禁：railPrint R-52 块与 project-follow R-52 块所有 font-size >=15px，关键规则齐全且旧规则不动", () => {
    const railSource = readFileSync(join(process.cwd(), "src/client/sidebar-rail/railPrint.ts"), "utf8");
    const projectSource = readFileSync(join(process.cwd(), "src/client/stage-n1/project-follow/styles.ts"), "utf8");
    const railStart = railSource.indexOf("/* ── R-52 超时/异常卡");
    expect(railStart).toBeGreaterThanOrEqual(0);
    const railR52 = railSource.slice(railStart);
    const projectStart = projectSource.indexOf("/* R-52 · 项目主页整页/详情加载态");
    expect(projectStart).toBeGreaterThanOrEqual(0);
    const projectNext = projectSource.indexOf("/* R-43 ·", projectStart);
    const projectR52 = projectSource.slice(projectStart, projectNext > projectStart ? projectNext : undefined);

    const railSizes = Array.from(railR52.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)).map(match => Number(match[1]));
    expect(railSizes.length).toBeGreaterThanOrEqual(2);
    for (const size of railSizes) expect(size).toBeGreaterThanOrEqual(15);
    const projectSizes = Array.from(projectR52.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)).map(match => Number(match[1]));
    expect(projectSizes.length).toBeGreaterThanOrEqual(2);
    for (const size of projectSizes) expect(size).toBeGreaterThanOrEqual(15);

    // project-follow 新增规则齐全与原 .pf-hint 规则保留。
    expect(projectSource).toContain(".pf-root > .pf-stage-loading{flex:1 1 auto;min-height:min(420px,56vh);display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;padding:24px 20px;box-sizing:border-box}");
    expect(projectSource).toContain(".pf-root .pf-stage-loading .sf-loading{max-width:540px}");
    expect(projectSource).toContain(".pf-root .pf-stage-error-card{");
    expect(projectSource).toContain(".pf-root > .pf-hint {margin:24px}");
    // railPrint 新增规则齐全。
    for (const selector of [
      ".sfr-desk .sfr-session-error{",
      ".sfr-desk .sfr-session-error-card{",
      ".sfr-desk .sfr-session-error-plate{",
      ".sfr-desk .sfr-session-error-card .sfr-error{",
      ".sfr-desk .sfr-session-error-actions{",
      ".sfr-desk .sfr-session-error-actions .sf-btn{",
      ".sfr-desk .sfr-session-error-actions .sf-btn-primary{",
    ]) {
      expect(railSource).toContain(selector);
    }
  });
});
