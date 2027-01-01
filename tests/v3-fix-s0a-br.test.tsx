// @vitest-environment jsdom
/**
 * FIX-S0A-BR (+ PM supplementary PA blind-review merge scope) regressions.
 *
 * Real component / real cache pipelines; only underlying HTTP `fetch` (and host sibling pages
 * unrelated to the unit under test) is mocked.
 *
 * Coverage:
 *  Original BR-S0A-O2: O-1..O-6, Y-1..Y-6 (with real tag cache, real KnowledgePage, real ProjectFollowPage).
 *  PA merge: PA-R1/PA-O1 one-shot projectNav + `onNavTargetHandled` + oneShotBotId non-pollution on manual reopen,
 *            PA-R2 all 12 `SfNavTarget` kinds handled & queue-drained + `object-navigator` honest fallback result,
 *            PA-O2 `key` dual match (`p.key` & `p.id`), `results`/`workstreams` not closing open panels, egg close,
 *            PA-O5/O6/Y3 draft baseVersion fidelity + save guard + inline alertdialog confirm + localStorage store,
 *            PA-Y4 HTTP_409 message preservation & Banner upfront stale approve disable.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectGoal } from "../src/client/stage-n1/project-follow/GoalDialogue.tsx";
import { useCommand, type ProjectData } from "../src/client/stage-n1/project-follow/common.tsx";
import { ProjectFollowPage } from "../src/client/stage-n1/project-follow/index.tsx";
import { createStageN1Clients } from "../src/client/stage-n1/api-client.ts";
import { KnowledgePage } from "../src/client/stage-n1/knowledge/index.tsx";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { createMainWithWorkspace } from "../src/client/index.tsx";
import { createObjectNavigator } from "../src/client/navigation/object-navigator.ts";
import {
  loadGoalDraft,
  saveGoalDraft,
  clearGoalDraft,
  clearAllGoalDraftsForTest,
} from "../src/client/stage-n1/project-follow/goalDraftStore.ts";
import { clearSuperfishCache, clearSuperfishTagCache, notifySuperfishCachePath } from "../src/client/cache.ts";
import { installSoulShellMockFetch } from "./soul-shell-mock-fetch";
import {
  ackPendingDeepLink,
  clearDeepLinkQueue,
  enqueueDeepLink,
  fallbackSuperfishNavigator,
  onSfNavigateEvent,
  peekDeepLinkQueue,
  type SfNavTarget,
} from "../src/client/platform/navigator.ts";
import { useStudio } from "../src/client/atelier/studioContext.ts";
import { controls } from "../src/client/styles/controls.ts";
import { frame } from "../src/client/styles/frame.ts";
import { resolvePalette, tokensToCssVars, type ThemeMode } from "../src/client/theme.ts";
import type { GoalProposalDto } from "../src/client/api.ts";
import type {
  KnowledgeApiClient,
  N1OutcomeItem,
  N1ProjectDetail,
  N1ProjectSummary,
  N1SessionBinding,
  StageN1KnowledgePageProps,
  StageN1ProjectApiClient,
  StageN1ProjectNavTarget,
  StageN1ProjectPageProps,
} from "../src/shared/stage-n1-contracts.ts";

// Keep N1 page modules REAL (KnowledgePage, ProjectFollowPage, GoalDialogue are under test);
// only stub classic/heavy sibling pages used by createMainWithWorkspace so shell mounting stays lean.
vi.mock("../src/client/pages/EvolutionPage.tsx", () => ({
  EvolutionPage: () => <div data-testid="mock-evo">进化桩</div>,
}));
vi.mock("../src/client/pages/SettingsPage.tsx", () => ({
  SettingsPage: (props: {
    themeMode?: ThemeMode;
    onThemeModeChange?: (mode: ThemeMode) => void;
    companion?: ReactNode;
  }) => (
    <div data-testid="mock-settings" data-theme-mode={props.themeMode}>
      {props.companion}
      <button type="button" onClick={() => props.onThemeModeChange?.("dark")}>切暗色桩</button>
    </div>
  ),
}));
vi.mock("../src/client/agent/home/OneSelfHomeProduction.tsx", () => ({
  OneSelfHomeProduction: () => <div data-testid="egg-self-home-body">本体主页内容桩</div>,
}));

const STALE_MSG = "该提案基于第 1 版目标，当前目标已更新到第 2 版，请刷新对照后再决定是否批准";

function inKnowledgePanel() {
  return within(document.getElementById("sf-soul-panel-knowledge") as HTMLElement);
}

function proposal(overrides: Partial<GoalProposalDto> = {}): GoalProposalDto {
  return {
    proposalId: "gp-1",
    projectId: "pid-1",
    baseDocId: "doc-v1",
    baseVersion: 1,
    title: "目标修改提案",
    proposedContent: "提案正文：增加验收清单。",
    rationale: "回归测试",
    sourceMessageId: null,
    proposedByKind: "bot",
    proposedById: "bot_alpha",
    status: "proposed",
    appliedDocId: null,
    decidedBy: null,
    decidedAt: null,
    decisionNote: "",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

function project(id: string, goalContent: string | null, goalVersion: number | null): N1ProjectDetail {
  return {
    id,
    name: "目标回归项目",
    description: "",
    rootPaths: [],
    archived: false,
    updatedAt: "2026-12-28T00:00:00.000Z",
    sessionCount: 0,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 },
    goalContent,
    goalVersion,
  };
}

function envelopeFetch(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
    headers: { get: () => "application/json" },
  } as unknown as Response;
}
function okBody(data: unknown) {
  return { ok: true, data, error: null, meta: { ts: "", durationMs: 0 } };
}
function errorBody(code: string, message: string) {
  return { ok: false, data: null, error: { code, message }, meta: { ts: "", durationMs: 0 } };
}
function rosterBody(projectId: string, projectKey: string, goalProposals: GoalProposalDto[]) {
  return {
    projectId,
    projectKey,
    projectName: "目标回归项目",
    memberships: [],
    streams: [],
    goalProposals,
    steeringRoom: null,
    steeringMessages: [],
  };
}

function GoalHarness({
  client,
  initial,
  unbusyRun = false,
  draft: initialDraft,
  draftBaseVersion,
  onDraftSpy,
}: {
  client: StageN1ProjectApiClient;
  initial: N1ProjectDetail;
  unbusyRun?: boolean;
  draft?: string;
  draftBaseVersion?: number;
  onDraftSpy?: (next?: string) => void;
}) {
  const [data, setData] = useState<ProjectData>({
    project: initial,
    sessions: [],
    settings: { managerSessionUid: null, maxNudgeRounds: 2 },
    outcomes: [],
  });
  const cmd = useCommand();
  const [draft, setDraft] = useState<string | undefined>(initialDraft);
  const [baseVersion, setBaseVersion] = useState<number | undefined>(draftBaseVersion);
  const [question, setQuestion] = useState("");
  return (
    <>
      {cmd.alert}
      <ProjectGoal
        client={client}
        data={data}
        patch={(next) => setData((prev) => ({ ...prev, ...next }))}
        busy={unbusyRun ? false : cmd.busy}
        run={unbusyRun ? (work) => { void work(); } : cmd.run}
        draft={draft}
        onDraft={(next) => {
          onDraftSpy?.(next);
          setDraft(next);
          if (next === undefined) setBaseVersion(undefined);
        }}
        onFillDraft={(text, base) => {
          setDraft(text);
          setBaseVersion(base);
          onDraftSpy?.(text);
        }}
        onRebaseDraft={(v) => setBaseVersion(v)}
        draftBaseVersion={baseVersion}
        question={question}
        onQuestion={setQuestion}
      />
    </>
  );
}

beforeEach(() => {
  clearDeepLinkQueue();
  clearSuperfishTagCache();
  clearSuperfishCache();
  clearAllGoalDraftsForTest();
  window.history.replaceState(null, "", "/");
  try { window.localStorage.clear(); } catch { /* ignore */ }
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearDeepLinkQueue();
  clearSuperfishTagCache();
  clearSuperfishCache();
  clearAllGoalDraftsForTest();
});

// ─────────────────────────────────────────────────────────────────────────────
// O-1 · 4s tag cache bypass + local version sync + serial supersede distinction
// ─────────────────────────────────────────────────────────────────────────────

describe("FIX-S0A O-1: GoalDialogue stale 409 force refresh bypasses real tag cache", () => {
  it("a) preheated v1 tag cache -> server v2 + 409 stale -> real network GET, v2 UI, 采纳修改 disabled, tag cache updated", async () => {
    let serverVersion = 1;
    let n1ProjectGets = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/superfish/api/n1/projects/p1" && method === "GET") {
        n1ProjectGets += 1;
        return envelopeFetch(200, okBody(project("p1", `第 ${serverVersion} 版新目标正文`, serverVersion)));
      }
      if (url.startsWith("/superfish/api/projects/p1/roster") && method === "GET") {
        return envelopeFetch(200, okBody(rosterBody("pid-1", "p1-key", [proposal({ proposalId: "gp-1", baseVersion: 1 })])));
      }
      if (url === "/superfish/api/projects/p1/goal-proposals/gp-1/approve" && method === "POST") {
        return envelopeFetch(409, errorBody("GOAL_PROPOSAL_STALE", STALE_MSG));
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    }));

    // Real projectClient backed by real readSuperfishTaggedCache (4s TTL).
    const realClient = createStageN1Clients().projectClient;
    const warm = await realClient.getProject("p1");
    expect(warm.goalVersion).toBe(1);
    expect(n1ProjectGets).toBe(1);

    serverVersion = 2;
    render(<GoalHarness client={realClient} initial={project("p1", "第 1 版目标正文", 1)} />);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "采纳修改" }));
    fireEvent.click(screen.getByRole("button", { name: "确认采纳并生效" }));

    await screen.findByText("第 2 版已生效");
    await waitFor(() => expect(n1ProjectGets).toBe(2)); // real network GET fired, NOT 0 network!
    expect(screen.getByText("第 2 版新目标正文")).toBeTruthy();
    expect(screen.getByText("原目标已更新，请先与项目经理重新确认。")).toBeTruthy();
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "采纳修改" }) as HTMLButtonElement).disabled).toBe(true);
    });
    const alertText = screen.getByRole("alert").textContent ?? "";
    expect(alertText).toContain(STALE_MSG);
    expect(alertText).toContain("已刷新最新目标与提案");
    expect(screen.queryByText("已采纳，目标已更新。")).toBeNull();

    // Forced GET also refreshed the tag cache: subsequent normal read gets v2 without another HTTP GET.
    const subsequent = await realClient.getProject("p1");
    expect(subsequent.goalVersion).toBe(2);
    expect(n1ProjectGets).toBe(2);
  });

  it("serial race: a reload superseded by a newer update() is never reported as 「刷新未完成」", async () => {
    let approveCalled = false;
    let releaseRosterA: (() => void) | undefined;
    const rosterAGate = new Promise<void>((resolve) => { releaseRosterA = resolve; });
    let rosterAStarted = false;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.startsWith("/superfish/api/projects/pA/roster") && method === "GET") {
        if (approveCalled) {
          rosterAStarted = true;
          await rosterAGate;
        }
        return envelopeFetch(200, okBody(rosterBody("pid-A", "pA", [proposal({ proposalId: "gpA", baseVersion: 1 })])));
      }
      if (url.startsWith("/superfish/api/projects/pB/roster") && method === "GET") {
        return envelopeFetch(200, okBody(rosterBody("pid-B", "pB", [])));
      }
      if (url === "/superfish/api/projects/pA/goal-proposals/gpA/approve" && method === "POST") {
        approveCalled = true;
        return envelopeFetch(409, errorBody("GOAL_PROPOSAL_STALE", STALE_MSG));
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    }));

    let releaseGetA: (() => void) | undefined;
    const getAGate = new Promise<void>((resolve) => { releaseGetA = resolve; });
    const client = {
      getProject: vi.fn(async (id: string, opts?: { force?: boolean }) => {
        expect(opts?.force).toBe(true);
        if (id === "pA") await getAGate;
        return project("pB", "B 第 2 版正文", 2);
      }),
    } as unknown as StageN1ProjectApiClient;

    function ControlledHarness({ ext }: { ext: N1ProjectDetail }) {
      const [cur, setCur] = useState(ext);
      useEffect(() => { setCur(ext); }, [ext]);
      const [data, setData] = useState<ProjectData>({ project: cur, sessions: [], settings: { managerSessionUid: null, maxNudgeRounds: 2 }, outcomes: [] });
      useEffect(() => { setData(prev => ({ ...prev, project: cur })); }, [cur]);
      const cmd = useCommand();
      const [question, setQuestion] = useState("");
      return <ProjectGoal client={client} data={data} patch={(next) => setData(prev => ({ ...prev, ...next }))} busy={cmd.busy} run={cmd.run} question={question} onQuestion={setQuestion} draft={undefined} onDraft={() => {}} />;
    }

    const view = render(<ControlledHarness ext={project("pA", "A 第 1 版正文", 1)} />);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "采纳修改" }));
    fireEvent.click(screen.getByRole("button", { name: "确认采纳并生效" }));

    await waitFor(() => expect(rosterAStarted).toBe(true));
    view.rerender(<ControlledHarness ext={project("pB", "B 第 1 版正文", 1)} />);
    await act(async () => {
      releaseRosterA!();
      releaseGetA!();
      await new Promise((r) => setTimeout(r, 20));
    });

    const finalAlerts = screen.queryAllByRole("alert").map((el) => el.textContent ?? "").join("\n");
    expect(finalAlerts).not.toContain("刷新未完成");
    expect(finalAlerts).not.toContain("暂时无法读取推进组和提案");
    expect(client.getProject).toHaveBeenCalledWith("pA", { force: true });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// O-2 · PROPOSAL_NOT_PENDING (approve & reject) handled everywhere
// ─────────────────────────────────────────────────────────────────────────────

describe("FIX-S0A O-2: PROPOSAL_NOT_PENDING conflict recovery", () => {
  it("b1) GoalDialogue approve PROPOSAL_NOT_PENDING closes dead choice, force-refreshes roster + goal, Chinese prompt, zero raw `superseded`", async () => {
    let rosterGets = 0;
    let proposalStatus: GoalProposalDto["status"] = "proposed";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.startsWith("/superfish/api/projects/p2/roster") && method === "GET") {
        rosterGets += 1;
        return envelopeFetch(200, okBody(rosterBody("pid-2", "p2", [proposal({ proposalId: "gp-sib", status: proposalStatus })])));
      }
      if (url === "/superfish/api/projects/p2/goal-proposals/gp-sib/approve" && method === "POST") {
        proposalStatus = "superseded";
        return envelopeFetch(409, errorBody("PROPOSAL_NOT_PENDING", "该目标变更草案当前状态为 superseded，不可重复裁决"));
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    }));

    const client = {
      getProject: vi.fn(async () => project("p2", "第 2 版兄弟提案正文", 2)),
    } as unknown as StageN1ProjectApiClient;

    render(<GoalHarness client={client} initial={project("p2", "第 1 版正文", 1)} />);
    await waitFor(() => expect(rosterGets).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "采纳修改" }));
    expect(screen.getByRole("button", { name: "确认采纳并生效" })).toBeTruthy();
    const rosterBefore = rosterGets;

    fireEvent.click(screen.getByRole("button", { name: "确认采纳并生效" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "确认采纳并生效" })).toBeNull());
    await waitFor(() => expect(rosterGets).toBeGreaterThan(rosterBefore));
    await waitFor(() => expect(client.getProject).toHaveBeenCalledWith("p2", { force: true }));
    await screen.findByText("第 2 版已生效");

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("该提案已被处理");
    expect(alert.textContent).toContain("已为你刷新最新目标与提案");
    expect(alert.textContent).not.toContain("superseded");
    expect(alert.textContent).not.toContain("approved");
    expect(document.body.textContent).toContain("已由新草案替代");
    expect(document.body.textContent).not.toContain("superseded");
    expect(screen.queryByText("已采纳，目标已更新。")).toBeNull();
  });

  it("b2) GoalDialogue reject PROPOSAL_NOT_PENDING also refreshes and closes choice", async () => {
    let rejectRosterGets = 0;
    let rejStatus: GoalProposalDto["status"] = "proposed";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.startsWith("/superfish/api/projects/p-rej/roster") && method === "GET") {
        rejectRosterGets += 1;
        return envelopeFetch(200, okBody(rosterBody("pid-rej", "p-rej", [proposal({ proposalId: "gp-rej", status: rejStatus })])));
      }
      if (url === "/superfish/api/projects/p-rej/goal-proposals/gp-rej/reject" && method === "POST") {
        rejStatus = "withdrawn";
        return envelopeFetch(409, errorBody("PROPOSAL_NOT_PENDING", "该目标变更草案当前状态为 withdrawn，不可重复裁决"));
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    }));
    const client = { getProject: vi.fn(async () => project("p-rej", "原目标正文", 1)) } as unknown as StageN1ProjectApiClient;
    render(<GoalHarness client={client} initial={project("p-rej", "原目标正文", 1)} />);
    await waitFor(() => expect(rejectRosterGets).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "不采纳" }));
    fireEvent.click(screen.getByRole("button", { name: "确认不采纳" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "确认不采纳" })).toBeNull());
    await waitFor(() => expect(rejectRosterGets).toBeGreaterThan(1));
    const rejAlert = await screen.findByRole("alert");
    await waitFor(() => expect(rejAlert.textContent).toContain("该提案已被处理"));
    expect(rejAlert.textContent).not.toContain("withdrawn");
    expect(client.getProject).toHaveBeenCalledWith("p-rej", { force: true });
  });

  it("PA-Y4: GoalDialogue HTTP_409 preserves backend message instead of overwriting with generic text", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/roster") && method === "GET") {
        return envelopeFetch(200, okBody(rosterBody("pid-409", "p-409", [proposal({ proposalId: "gp-409" })])));
      }
      if (url.includes("/approve") && method === "POST") {
        return envelopeFetch(409, errorBody("HTTP_409", "具体冲突详情：基准文档刚被其他成员改写"));
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    }));
    const client = { getProject: vi.fn(async () => project("p-409", "第 2 版正文", 2)) } as unknown as StageN1ProjectApiClient;
    render(<GoalHarness client={client} initial={project("p-409", "第 1 版正文", 1)} />);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "采纳修改" }));
    fireEvent.click(screen.getByRole("button", { name: "确认采纳并生效" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("具体冲突详情：基准文档刚被其他成员改写");
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// O-3 · onRefreshGoalData explicit contract + no overwrite of real error reason
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// O-4 / R2 · library-shelf + vault-doc + memory land real KnowledgePage on reader
// ─────────────────────────────────────────────────────────────────────────────

function knowledgeFixtureClient() {
  const items = [
    {
      id: "doc:a", title: "发票报销规范", side: "knowledge", category: "笔记", versionLabel: "v1",
      directory: "财务", bodyMarkdown: "发票报销正文规范", relatedIds: [], relatedTitles: [], tags: [],
      sourceFilePath: null, sourceSessionId: null, sourceSessionTitle: null, provenanceText: null,
      updatedAt: "2026-12-28", canEdit: true, version: 1, sha256: "a".repeat(64),
    },
    {
      id: "mem:m", title: "发票记忆要点", side: "memory", category: "约定", versionLabel: "v1",
      directory: "约定", bodyMarkdown: "发票记忆正文", relatedIds: [], relatedTitles: [], tags: [],
      sourceFilePath: null, sourceSessionId: null, sourceSessionTitle: null, provenanceText: null,
      updatedAt: "2026-12-28", canEdit: false, version: 1, sha256: "b".repeat(64),
    },
  ];
  const client = {
    getKnowledgeGraph: vi.fn(async () => ({
      knowledgeCount: { docs: 1, links: 0 }, memoryCount: { memories: 1, skills: 0 }, nodes: [], edges: [],
    })),
    getKnowledgeTree: vi.fn(async () => ({
      nodes: [],
      items: [],
      stats: { all: 2, vault: 1, feishu: 0, memory: 1, function: 0 },
      tags: [],
      scopeKinds: [],
      statuses: [],
    })),
    listReaderItems: vi.fn<KnowledgeApiClient["listReaderItems"]>(async (input) => items.filter((item) =>
      (!input?.side || input.side === item.side) &&
      (!input?.query || `${item.title} ${item.bodyMarkdown}`.includes(input.query))),
    ),
    getReaderItem: vi.fn(async (id: string) => items.find((item) => item.id === id)!),
    getItemProvenance: vi.fn(async () => ({ title: "出处", body: "讨论" })),
    reviewMemoryItem: vi.fn(async () => {}),
    excerptToMemory: vi.fn(async () => ({ memoryId: "m-new" })),
    updateReaderDocument: vi.fn(async (id: string, bodyMarkdown: string) => ({ ...items[0]!, id, bodyMarkdown })),
    trashReaderItem: vi.fn(async () => {}),
  } satisfies KnowledgeApiClient;
  return client;
}

describe("FIX-S0A O-4 & PA-R2: library-shelf / vault-doc / memory real MemoryWorkspace landing", () => {
  function mountRealKnowledgeShell() {
    installSoulShellMockFetch();
    const view = render(<StageN1Shell openSession={() => {}} />);
    return { view };
  }

  it("d) library-shelf segment=docs&q=发票 -> 知识库镜头; memories 切回记忆镜头（空 q 也清空筛选），队列清零", async () => {
    const { view } = mountRealKnowledgeShell();
    act(() => {
      fallbackSuperfishNavigator.navigate({ type: "library-shelf", segment: "docs", q: "调色" });
    });

    expect(view.container.querySelector(".n1-shell")?.getAttribute("data-page")).toBe("knowledge");
    await waitFor(() => expect(document.querySelector('[data-testid="memory-workspace"]')?.getAttribute("data-lens")).toBe("knowledge"), { timeout: 8000 });
    expect(inKnowledgePanel().queryByTestId("memory-search-input")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => {
      fallbackSuperfishNavigator.navigate({ type: "library-shelf", segment: "memories", q: "冷暖" });
    });
    await waitFor(() => expect(document.querySelector('[data-testid="memory-workspace"]')?.getAttribute("data-lens")).toBe("memory"), { timeout: 8000 });
    await waitFor(() => expect((inKnowledgePanel().getByTestId("memory-search-input") as HTMLInputElement).value).toBe("冷暖"), { timeout: 8000 });

    act(() => {
      fallbackSuperfishNavigator.navigate({ type: "library-shelf", segment: "memories" });
    });
    await waitFor(() => expect((inKnowledgePanel().getByTestId("memory-search-input") as HTMLInputElement).value).toBe(""), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });

  it("PA-R2: all 13 SfNavTarget types have real soul shell landings and clear deep-link queue (0 backlog)", async () => {
    installSoulShellMockFetch();
    const openSession = vi.fn();
    const onOpenSelfHome = vi.fn();
    render(
      <StageN1Shell
        openSession={openSession}
        settingsPage={<div data-testid="real-settings-page">设置页内容</div>}
        onOpenSelfHome={onOpenSelfHome}
      />,
    );

    const shellEl = document.querySelector(".n1-shell") as HTMLElement;
    const dataPage = () => shellEl.getAttribute("data-page");

    // 1) vault-doc → 记忆知识库镜头打开文档。
    act(() => { fallbackSuperfishNavigator.navigate({ type: "vault-doc", docId: "doc-tiaose" }); });
    await waitFor(() => expect(dataPage()).toBe("knowledge"));
    await waitFor(() => expect(document.querySelector('[data-testid="memory-workspace"]')?.getAttribute("data-lens")).toBe("knowledge"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // 2) memory → 记忆镜头定位条目。
    act(() => { fallbackSuperfishNavigator.navigate({ type: "memory", entryId: "m1" }); });
    await waitFor(() => expect(document.querySelector('[data-testid="memory-workspace"]')?.getAttribute("data-lens")).toBe("memory"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // 3) delivery → 契约 17 §4.3 落现场 project「正在推进」并选中 deliveryId 对应版本，携带 krId & ack。
    act(() => { fallbackSuperfishNavigator.navigate({ type: "delivery", projectKey: "ka", krId: "kr-a1", deliveryId: "d-a1" }); });
    await waitFor(() => expect(dataPage()).toBe("project"));
    await waitFor(() => expect(document.querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("active"), { timeout: 8000 });
    await waitFor(() => expect(document.querySelector('[data-version-id="d-a1"][aria-pressed="true"]')).not.toBeNull(), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // 4) artifact → 作品库命中打开审片；未命中由作品库如实提示。
    act(() => { fallbackSuperfishNavigator.navigate({ type: "artifact", artifactId: "out-a1" }); });
    await waitFor(() => expect(dataPage()).toBe("works"));
    await screen.findByText("返回作品库", {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => { fallbackSuperfishNavigator.navigate({ type: "artifact", artifactId: "art_missing" }); });
    await screen.findByText("未找到该作品，可能不在当前筛选范围", {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // 5) proposal → 超级肥鱼成长舞台定位；self 无精确入口如实报错不切页；analysis → 后台批次。
    act(() => { fallbackSuperfishNavigator.navigate({ type: "proposal", proposalId: "prop-1", tab: "evolution" }); });
    await waitFor(() => expect(dataPage()).toBe("evolution"));
    await waitFor(() => expect(document.querySelector('[data-testid="sf-growth-title"]')?.textContent ?? "").toContain("清晨画面的留白上限与底色"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => { fallbackSuperfishNavigator.navigate({ type: "analysis", groupKind: "corpus_triage" }); });
    await waitFor(() => expect(document.querySelector('[data-testid="she-home-page"]')?.getAttribute("data-she-tab")).toBe("learning"), { timeout: 8000 });
    await waitFor(() => expect(document.querySelector('[data-testid="she-learning-home"]')?.getAttribute("data-learning-view")).toBe("batches"), { timeout: 8000 });
    expect(document.querySelector('[data-testid="sf-growth-tab-batches"]')?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('[data-testid="sf-growth-panel-batches"]')).not.toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => { fallbackSuperfishNavigator.navigate({ type: "proposal", proposalId: "pr_2", tab: "self" }); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("未能定位到对应本体提案"));
    expect(dataPage()).toBe("evolution");
    expect(peekDeepLinkQueue()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));

    // 6) onboarding-run → 壳内 SfDialog 打开真实入库进度，关闭后干净卸载 & ack.
    act(() => { fallbackSuperfishNavigator.navigate({ type: "onboarding-run", runId: "run_1" }); });
    const ingestDialog = await screen.findByRole("dialog");
    expect(ingestDialog.textContent).toContain("入库任务进度");
    expect(peekDeepLinkQueue()).toHaveLength(0);
    fireEvent.click(within(ingestDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 7) home focus=projects → 现场（不弹品牌彩蛋）& ack.
    act(() => { fallbackSuperfishNavigator.navigate({ type: "home", focus: "projects" }); });
    await waitFor(() => expect(dataPage()).toBe("project"));
    expect(onOpenSelfHome).not.toHaveBeenCalled();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // 8) remaining types: project, bot, settings, library-shelf, session → all ack & queue stays 0.
    const rest: SfNavTarget[] = [
      { type: "project", key: "p-a", view: "goal" },
      { type: "bot", botId: "bot_designer", tab: "overview" },
      { type: "settings", section: "prefs" },
      { type: "library-shelf", segment: "docs", q: "预算" },
    ];
    for (const t of rest) {
      act(() => { fallbackSuperfishNavigator.navigate(t); });
      expect(peekDeepLinkQueue()).toHaveLength(0);
    }
    act(() => { fallbackSuperfishNavigator.navigate({ type: "session", sessionId: "sess_1" }); });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(openSession).toHaveBeenCalledWith("sess_1");
  }, 60000);

  it("PA-R2: object-navigator fallback returns true when live shell consumes, and false + cleans queue when NO shell consumes", async () => {
    installSoulShellMockFetch();
    render(<StageN1Shell openSession={() => {}} />);

    const liveNav = createObjectNavigator({ navigator: fallbackSuperfishNavigator });
    expect(await liveNav.openObject({ kind: "knowledgeDoc", id: "doc:a" })).toBe(true);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(await liveNav.openObject({ kind: "memory", id: "mem:m" })).toBe(true);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(await liveNav.openObject({ kind: "artifact", id: "a-1" })).toBe(true);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Unmount shell -> no consumer remains. fallbackNavigate must clean the queued item and return false (never fake success).
    cleanup();
    clearDeepLinkQueue();
    const orphanNav = createObjectNavigator({ navigator: fallbackSuperfishNavigator });
    expect(await orphanNav.openObject({ kind: "knowledgeDoc", id: "doc:a" })).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(await orphanNav.openObject({ kind: "memory", id: "mem:m" })).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(await orphanNav.openObject({ kind: "delivery", id: "d1", projectId: "p1", krId: "kr1" })).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(await orphanNav.openObject({ kind: "artifact", id: "a1" })).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(await orphanNav.openObject({ kind: "proposal", id: "pr1" })).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(await orphanNav.openObject({ kind: "project", id: "p1", view: "goal" })).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// O-5 / O-6 / PA-R1 / PA-O1 / PA-O2 · ProjectList & Project nav one-shot behavior
// ─────────────────────────────────────────────────────────────────────────────

function outcomeFixture(id: string, projectId: string, name: string): N1OutcomeItem {
  return {
    id,
    projectId,
    name,
    spec: `${name} 规格`,
    status: "running",
    teamSessionUids: [],
    versions: [],
    events: [],
    deliveryCount: 0,
    nudgeCount: 0,
    maxNudgeRounds: 2,
    blockReason: null,
    progressNote: null,
    updatedAt: "2026-12-28T00:00:00.000Z",
  };
}

function sessionFixture(uid: string, name: string, botId: string, botName: string): N1SessionBinding {
  return {
    sessionUid: uid,
    hostSessionId: `host-${uid}`,
    name,
    status: "active",
    botId,
    botName,
    roleKey: "worker",
    roleLabel: "执行成员",
    roleTitle: "执行成员",
    streamId: null,
    streamName: null,
    locationGroup: "local",
    deviceId: null,
    executorKind: "dsh",
    executorModel: "model-1",
    shareRule: "confirm_each",
    membershipId: null,
  };
}

describe("FIX-S0A O-5/O-6 & PA-R1/PA-O1/PA-O2: real ProjectFollowPage navigation & one-shot consumption", () => {
  function makeProjectClientMock(opts: { withKeys?: boolean; withSessions?: boolean; proposals?: GoalProposalDto[]; goalVersion?: number } = {}) {
    const list: N1ProjectSummary[] = [
      { id: "project_A1", ...(opts.withKeys ? { key: "proj-a-key" } : {}), name: "项目甲", archived: false, description: "", updatedAt: "2026-12-28", sessionCount: 0, outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 } },
      { id: "project_B2", ...(opts.withKeys ? { key: "proj-b-key" } : {}), name: "项目乙", archived: false, description: "", updatedAt: "2026-12-28", sessionCount: 0, outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 } },
    ];
    const sessionsA = opts.withSessions
      ? [sessionFixture("s1a", "统筹甲", "bot-old", "原伙伴甲"), sessionFixture("s1b", "执行乙", "bot-old2", "原伙伴乙")]
      : [];
    const goalVersion = opts.goalVersion ?? 1;
    const getProject = vi.fn(async (id: string) => {
      const s = list.find((p) => p.id === id) ?? list[0]!;
      return { ...s, rootPaths: [], goalContent: `${s.name}目标`, goalVersion, streams: [] } as N1ProjectDetail;
    });
    const base: Record<string, unknown> = {
      listProjects: async () => list,
      getProject,
      listProjectSessions: async (pid: string) => (pid === "project_A1" ? sessionsA : []),
      listCandidateSessions: async () => [],
      getProjectSettings: async () => ({ managerSessionUid: null, maxNudgeRounds: 2 }),
      listOutcomes: async (pid: string) => [outcomeFixture(pid === "project_B2" ? "out_b2_kr" : "out_a1", pid, "交付物甲")],
      listBots: async () => [
        { botId: "bot-old", name: "原伙伴甲", description: null, avatarUrl: null },
        { botId: "bot-old2", name: "原伙伴乙", description: null, avatarUrl: null },
        { botId: "bot-pm", name: "指派伙伴", description: null, avatarUrl: null },
      ],
      getExecutorCatalog: async () => [
        { group: "local", label: "本机", deviceId: null, online: true, executors: [{ kind: "dsh", label: "DSH", models: ["model-1"], available: true }] },
      ],
    };
    const client = new Proxy(base, {
      get(t, k: string) {
        if (k in t) return t[k];
        return async () => [];
      },
    }) as unknown as StageN1ProjectApiClient;
    return { client, getProject, list, sessionsA };
  }

  function stubProjectFetch(proposals: GoalProposalDto[] = []) {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/superfish/api/projects" && method === "GET") {
        return envelopeFetch(200, okBody([
          { projectId: "project_A1", key: "proj-a-key", name: "项目甲", status: "active" },
          { projectId: "project_B2", key: "proj-b-key", name: "项目乙", status: "active" },
        ]));
      }
      if (url.includes("/roster")) {
        return envelopeFetch(200, okBody(rosterBody("pid", "k", proposals)));
      }
      if (url.includes("/library")) {
        return envelopeFetch(200, okBody({ items: [], projects: [], members: [], supported: true, sources: [] }));
      }
      if (url.includes("/goal") && method === "PUT") {
        return envelopeFetch(200, okBody({ version: 99 }));
      }
      return envelopeFetch(200, okBody({}));
    }));
  }

  // Pure controlled-prop host for legacy ProjectFollowPage prop contract tests.
  // Contains ZERO event-bus subscription, ZERO ackPendingDeepLink, ZERO deepLinkQueue, and ZERO shell empty-key rules:
  // it only forwards explicit navTarget props and forwards onNavTargetHandled so tests exercise ProjectFollowPage's
  // own one-shot consumption. Real StageN1Shell bus subscription / ack / seq / empty-key behavior is asserted below
  // in the real-shell project tests and in tests/soul-shell-integration.test.tsx.
  function mountProjectFollowPropDriver(client: StageN1ProjectApiClient) {
    let lastDeliveredNav: StageN1ProjectNavTarget | undefined;
    let latestPropsNav: StageN1ProjectNavTarget | undefined;
    let seqCounter = 0;
    let setNavState: ((next: StageN1ProjectNavTarget | undefined) => void) | null = null;

    function Host() {
      const [nav, setNav] = useState<StageN1ProjectNavTarget | undefined>(undefined);
      latestPropsNav = nav;
      setNavState = (next) => setNav(() => next);
      return (
        <ProjectFollowPage
          client={client}
          openSession={() => {}}
          navTarget={nav}
          onNavTargetHandled={(seq) => {
            setNav((prev) => (prev && prev.seq === seq ? undefined : prev));
          }}
        />
      );
    }
    const view = render(<Host />);
    const deliverNav = (input: { key: string; view?: StageN1ProjectNavTarget["view"]; botId?: string; krId?: string }) => {
      const target: StageN1ProjectNavTarget = {
        key: input.key,
        view: input.view,
        botId: input.botId,
        krId: input.krId,
        projectKey: input.key,
        seq: ++seqCounter,
      };
      lastDeliveredNav = target;
      act(() => { setNavState?.(target); });
    };
    return {
      view,
      deliverNav,
      getDeliveredNav: () => lastDeliveredNav,
      getLatestNav: () => latestPropsNav,
    };
  }

  it("真实 StageN1Shell + FieldSpacePage project 深链：6 个 view、id/key 双匹配、workId/versionId/krId、key+botId 与退化空 key 无重放且队列清零", async () => {
    installSoulShellMockFetch();
    render(<StageN1Shell openSession={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("active"), { timeout: 8000 });
    const scene = () => document.querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab");

    for (const [view, expectedScene, anchorId] of [
      ["materials", "files", "field-settings-none"],
      ["goal", "settings", "field-settings-goal"],
      ["sessions", "settings", "field-settings-sessions"],
      ["workstreams", "settings", "field-settings-roster"],
      ["settings", "settings", "field-settings-params"],
      ["results", "active", null],
    ] as const) {
      act(() => { fallbackSuperfishNavigator.navigate({ type: "project", key: "ka", view }); });
      await waitFor(() => expect(scene()).toBe(expectedScene), { timeout: 8000 });
      expect(document.getElementById("sf-soul-tab-project")?.getAttribute("aria-selected")).toBe("true");
      if (anchorId && anchorId !== "field-settings-none") await waitFor(() => expect(document.getElementById(anchorId)).not.toBeNull(), { timeout: 8000 });
      expect(peekDeepLinkQueue()).toHaveLength(0);
    }

    // workId/versionId + p.id key dual-match: selects exact outcome out-a1 and version d-a1 (not default latest V2 d-a2).
    act(() => { fallbackSuperfishNavigator.navigate({ type: "project", key: "p-a", view: "results", workId: "out-a1", versionId: "d-a1" }); });
    await waitFor(() => expect(scene()).toBe("active"), { timeout: 8000 });
    await waitFor(() => expect(document.querySelector('[data-version-id="d-a1"][aria-pressed="true"]')).not.toBeNull(), { timeout: 8000 });
    expect(document.querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-space")).toBe("p-a");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // krId without workId: stays 正在推进 and does not fabricate a work selection.
    act(() => { fallbackSuperfishNavigator.navigate({ type: "project", key: "p-a", view: "results", krId: "kr-a1" }); });
    await waitFor(() => expect(scene()).toBe("active"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Unknown workId: S1 honest blocked card, never silently showing another outcome.
    act(() => { fallbackSuperfishNavigator.navigate({ type: "project", key: "p-a", view: "results", workId: "work_missing_404" }); });
    await screen.findByTestId("field-target-blocked", {}, { timeout: 8000 });
    await waitFor(() => expect(screen.getByTestId("field-target-blocked").textContent).toContain("没有找到指定的作品或版本"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "回到本现场默认作品" }));
    await waitFor(() => expect(screen.queryByTestId("field-target-blocked")).toBeNull(), { timeout: 8000 });

    // key="" + sessions + botId → 停留在当前空间并落到会话归属分组。
    const spaceBefore = document.querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-space");
    act(() => { fallbackSuperfishNavigator.navigate({ type: "project", key: "", view: "sessions", botId: "bot-a-work" }); });
    await waitFor(() => expect(scene()).toBe("settings"), { timeout: 8000 });
    expect(document.querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-space")).toBe(spaceBefore);
    expect(document.getElementById("field-settings-sessions")).not.toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Degenerate empty key (no botId) pre-enqueued before mount → real shell acks, shows prompt, never replays on remount.
    enqueueDeepLink({ type: "project", key: "", view: "goal" });
    cleanup();
    const second = render(<StageN1Shell openSession={() => {}} />);
    await screen.findByText("请先选择要打开的项目", {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(document.getElementById("sf-soul-tab-project")?.getAttribute("aria-selected")).toBe("true");
    second.unmount();
    cleanup();
    render(<StageN1Shell openSession={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-testid="sf-field-root"]')).not.toBeNull(), { timeout: 8000 });
    expect(screen.queryByText("请先选择要打开的项目")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 60000);

  async function closeCurrentDialog() {
    const closeBtn = document.querySelector<HTMLButtonElement>(".sf-dialog-panel .sf-dialog-close");
    if (closeBtn) fireEvent.click(closeBtn);
    await waitFor(() => expect(document.querySelector(".sf-dialog-panel")).toBeNull());
  }

  it("O-5: business key (`proj-b-key`) via list p.key OR classic /projects fallback resolves to project_id (`project_B2`), opens goal, forwards krId, and clears projectNav once", async () => {
    stubProjectFetch();
    const { client, getProject } = makeProjectClientMock({ withKeys: false }); // forces classic /projects mapping fallback
    const { deliverNav, getDeliveredNav, getLatestNav } = mountProjectFollowPropDriver(client);
    await waitFor(() => expect(getProject).toHaveBeenCalledWith("project_A1"));
    await waitFor(() => expect(document.querySelector(".pf-main")).not.toBeNull());

    deliverNav({ key: "proj-b-key", view: "goal", krId: "kr_target_42" });

    await waitFor(() => expect(getProject).toHaveBeenCalledWith("project_B2"));
    await waitFor(() => {
      const panels = Array.from(document.querySelectorAll(".sf-dialog-panel"));
      expect(panels.some((p) => p.textContent?.includes("项目目标"))).toBe(true);
    });
    expect(getDeliveredNav()).toMatchObject({ view: "goal", krId: "kr_target_42" });
    // One-shot prop contract: ProjectFollowPage calls onNavTargetHandled and host clears nav prop once consumed.
    await waitFor(() => expect(getLatestNav()).toBeUndefined());
    expect(document.querySelector(".pf-root")?.getAttribute("data-nav-kr-id")).toBe("kr_target_42");
  });

  it("PA-O2: `key` accepts BOTH `p.key` (business key) and `p.id` (`project_id`) from N1 list directly", async () => {
    stubProjectFetch();
    const { client, getProject } = makeProjectClientMock({ withKeys: true });
    const { deliverNav } = mountProjectFollowPropDriver(client);
    await waitFor(() => expect(getProject).toHaveBeenCalledWith("project_A1"));

    // Business key from N1 list (`key: "proj-b-key"`) selects project_B2 and opens sessions.
    deliverNav({ key: "proj-b-key", view: "sessions" });
    await waitFor(() => expect(getProject).toHaveBeenCalledWith("project_B2"));
    await waitFor(() => {
      const panels = Array.from(document.querySelectorAll(".sf-dialog-panel"));
      expect(panels.some((p) => p.textContent?.includes("项目会话"))).toBe(true);
    });
    await closeCurrentDialog();

    // `project_id` (`project_A1`) selects project_A1 and opens goal.
    deliverNav({ key: "project_A1", view: "goal" });
    await waitFor(() => {
      const panels = Array.from(document.querySelectorAll(".sf-dialog-panel"));
      expect(panels.some((p) => p.textContent?.includes("项目目标"))).toBe(true);
    });
    expect(getProject.mock.calls.some((c) => c[0] === "project_A1")).toBe(true);
  });

  it("O-5 / PA-O2: all 6 view enum values map to real views, and results/workstreams never close an already open dialog", async () => {
    stubProjectFetch();
    const { client } = makeProjectClientMock();
    const { deliverNav } = mountProjectFollowPropDriver(client);
    await waitFor(() => expect(document.querySelector(".pf-main")).not.toBeNull());
    await waitFor(() => expect(document.querySelector(".pf-harbor")).not.toBeNull());

    // results & workstreams on clean main view.
    deliverNav({ key: "project_A1", view: "results" });
    await waitFor(() => expect(document.querySelector(".pf-root")?.getAttribute("data-nav-view")).toBe("results"));
    expect(document.querySelector(".pf-root")?.getAttribute("data-harbor")).toBe("true");
    expect(document.querySelector('[aria-label="项目成果目录"]')).toBeNull();

    deliverNav({ key: "project_A1", view: "workstreams" });
    await waitFor(() => expect(document.querySelector(".pf-root")?.getAttribute("data-nav-view")).toBe("workstreams"));
    expect(document.querySelector(".pf-root")?.getAttribute("data-harbor")).toBe("false");
    expect(document.querySelector('[aria-label="项目成果目录"]')).not.toBeNull();

    // Open goal dialog, then navigate results -> goal dialog must NOT be closed by a blind else branch!
    deliverNav({ key: "project_A1", view: "goal" });
    await waitFor(() => expect(document.querySelector(".sf-dialog-panel")).not.toBeNull());
    deliverNav({ key: "project_A1", view: "results" });
    await waitFor(() => expect(document.querySelector(".pf-root")?.getAttribute("data-nav-view")).toBe("results"));
    expect(document.querySelector(".sf-dialog-panel")).not.toBeNull(); // still open!

    // Remaining modal views map explicitly.
    for (const [v, title] of [["sessions", "项目会话"], ["settings", "催收与设置"], ["materials", "项目资料"]] as const) {
      deliverNav({ key: "project_A1", view: v });
      await waitFor(() => {
        const panels = Array.from(document.querySelectorAll(".sf-dialog-panel"));
        expect(panels.some((p) => p.textContent?.includes(title))).toBe(true);
      });
    }
  });

  it("O-6: ProjectFollowPage key='' + view=sessions + botId opens current sessions with botId prefill (prop unit); shell empty-key ack verified on real shell", async () => {
    stubProjectFetch();
    const { client, getProject } = makeProjectClientMock();
    const { deliverNav, getDeliveredNav } = mountProjectFollowPropDriver(client);
    await waitFor(() => expect(getProject).toHaveBeenCalledWith("project_A1"));
    await waitFor(() => expect(document.querySelector(".pf-main")).not.toBeNull());

    deliverNav({ key: "", view: "sessions", botId: "bot_bind_9" });
    await waitFor(() => {
      const panels = Array.from(document.querySelectorAll(".sf-dialog-panel"));
      expect(panels.some((p) => p.textContent?.includes("项目会话"))).toBe(true);
    });
    expect(getDeliveredNav()?.botId).toBe("bot_bind_9");
    expect(screen.getByText(/请在下方勾选要绑定的会话（当前项目/)).toBeTruthy();
    expect(getProject.mock.calls.some((c) => c[0] === "project_B2")).toBe(false);

    // Shell-level bad empty key (no botId) ack & no-remount-replay runs on the REAL StageN1Shell (not prop driver):
    cleanup();
    clearDeepLinkQueue();
    installSoulShellMockFetch();
    clearSuperfishCache();
    enqueueDeepLink({ type: "project", key: "", view: "goal" });
    const realFirst = render(<StageN1Shell openSession={() => {}} />);
    await screen.findByText("请先选择要打开的项目", {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    realFirst.unmount();
    cleanup();

    render(<StageN1Shell openSession={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-testid="sf-field-root"]')).not.toBeNull(), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(screen.queryByText("请先选择要打开的项目")).toBeNull();
  }, 40000);

  it("PA-R1: ProjectFollowPage one-shot prop never pollutes manual reopen of 项目会话 or 一步建项目会话, nor replays on project switch round-trip", async () => {
    stubProjectFetch();
    const { client } = makeProjectClientMock({ withSessions: true });
    const { deliverNav } = mountProjectFollowPropDriver(client);
    await waitFor(() => expect(document.querySelector(".pf-main")).not.toBeNull());

    deliverNav({ key: "", view: "sessions", botId: "bot-pm" });
    await waitFor(() => expect(document.querySelector(".sf-dialog-panel")).not.toBeNull());
    await closeCurrentDialog();

    // 1) Manual toolbar click 项目会话 -> existing session `统筹甲` shows ITS original partner `bot-old` (NOT bot-pm).
    const toolsNav = screen.getByRole("navigation", { name: "项目工具" });
    fireEvent.click(within(toolsNav).getByRole("button", { name: /项目会话/ }));
    await waitFor(() => expect(document.querySelector(".sf-dialog-panel")).not.toBeNull());
    await waitFor(() => {
      const sel = screen.getByLabelText("伙伴 BOT") as HTMLSelectElement;
      expect(sel.value).toBe("bot-old");
    });

    // Clicking the other existing session `执行乙` shows `bot-old2` (not bot-pm).
    fireEvent.click(screen.getByText("执行乙").closest("button")!);
    await waitFor(() => {
      expect((screen.getByLabelText("伙伴 BOT") as HTMLSelectElement).value).toBe("bot-old2");
    });
    await closeCurrentDialog();

    // 2) Manual 一步建项目会话 -> bot dropdown starts blank (NOT bot-pm).
    const moreSummary = screen.getByText("更多", { selector: "summary" });
    fireEvent.click(moreSummary);
    const quickBtn = screen.getByText("一步建项目会话", { selector: "button" });
    fireEvent.click(quickBtn);
    await waitFor(() => expect(screen.getByText("一步新建并绑定项目会话")).toBeTruthy());
    expect((screen.getByLabelText("伙伴 BOT") as HTMLSelectElement).value).toBe("");
    const quickPanel = document.querySelector(".sf-dialog-panel") as HTMLElement;
    fireEvent.click(within(quickPanel).getByRole("button", { name: "取消" }));
    // Existing closeQuick flow returns to 项目会话 panel after quick-create closes: close that returned panel too if shown.
    await waitFor(() => {
      const panels = document.querySelectorAll(".sf-dialog-panel");
      if (panels.length === 0) return;
      expect(panels.length).toBe(1);
      expect(panels[0]?.textContent).toContain("项目会话");
    });
    if (document.querySelector(".sf-dialog-panel")) await closeCurrentDialog();
    await waitFor(() => expect(document.querySelector(".sf-dialog-panel")).toBeNull());

    // 3) Switch to project 2 then back to project 1 -> NO dialog auto-replays (PA-O1).
    fireEvent.click(screen.getByRole("button", { name: "切换项目" }));
    fireEvent.click(await screen.findByRole("button", { name: "项目乙" }));
    await waitFor(() => expect(document.querySelector(".pf-title")?.textContent).toContain("项目乙"));
    fireEvent.click(screen.getByRole("button", { name: "切换项目" }));
    fireEvent.click(await screen.findByRole("button", { name: "项目甲" }));
    await waitFor(() => expect(document.querySelector(".pf-title")?.textContent).toContain("项目甲"));
    await waitFor(() => expect(document.querySelector(".pf-main")).not.toBeNull());
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
    expect(document.querySelector(".sf-dialog-panel")).toBeNull();
  });

  it("PA-O1: ProjectFollowPage dirty draft pendingSwitch cancel marks seq handled so manual switch to target project never ambushes with old dialog", async () => {
    stubProjectFetch();
    const { client } = makeProjectClientMock();
    const { deliverNav, getLatestNav } = mountProjectFollowPropDriver(client);
    await waitFor(() => expect(document.querySelector(".pf-main")).not.toBeNull());

    // Create an unsaved goal draft on project A and close dialog keeping the draft.
    const toolsNav = screen.getByRole("navigation", { name: "项目工具" });
    fireEvent.click(within(toolsNav).getByRole("button", { name: /项目目标/ }));
    const goalArea = (await screen.findByLabelText("目标正文")) as HTMLTextAreaElement;
    fireEvent.change(goalArea, { target: { value: "项目甲未保存手打草稿" } });
    await waitFor(() => expect((screen.getByLabelText("目标正文") as HTMLTextAreaElement).value).toBe("项目甲未保存手打草稿"));

    // Close via Escape -> dirty guard asks 关闭项目目标？ -> choose 保留草稿并关闭.
    fireEvent.keyDown(document, { key: "Escape" });
    const closeConfirm = await screen.findByRole("button", { name: "保留草稿并关闭" });
    fireEvent.click(closeConfirm);
    await waitFor(() => expect(document.querySelector(".sf-dialog-panel")).toBeNull());

    // External nav to project B view=goal -> prompts 切换项目？ due to dirty draft.
    deliverNav({ key: "project_B2", view: "goal" });
    const continueEdit = await screen.findByRole("button", { name: "继续编辑" });
    fireEvent.click(continueEdit);

    // Cancelled -> ProjectFollowPage reports onNavTargetHandled so one-shot nav prop cleared, stays project A, no goal dialog opened.
    await waitFor(() => expect(getLatestNav()).toBeUndefined());
    expect(screen.queryByRole("button", { name: "继续编辑" })).toBeNull();
    expect(document.querySelector(".sf-dialog-panel")).toBeNull();

    // Now user manually switches to project B -> confirms 保留草稿并切换 -> MUST NOT open 项目目标 dialog from stale intent!
    fireEvent.click(screen.getByRole("button", { name: "切换项目" }));
    fireEvent.click(await screen.findByRole("button", { name: "项目乙" }));
    const manualConfirm = await screen.findByRole("button", { name: "保留草稿并切换" });
    fireEvent.click(manualConfirm);

    await waitFor(() => expect(document.querySelector(".pf-title")?.textContent).toContain("项目乙"));
    await waitFor(() => expect(document.querySelector(".pf-main")).not.toBeNull());
    expect(document.querySelector(".sf-dialog-panel")).toBeNull();
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
  });

  it("PA-O2 / Y-3 goalDraftStore: localStorage persistence with savedAt & preserved baseVersion (survives close/remount, old data compatible)", () => {
    const mem = new Map<string, string>();
    const fakeStorage: Storage = {
      get length() { return mem.size; },
      clear: () => mem.clear(),
      getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
      key: (i: number) => [...mem.keys()][i] ?? null,
      removeItem: (k: string) => { mem.delete(k); },
      setItem: (k: string, v: string) => { mem.set(k, String(v)); },
    };
    vi.stubGlobal("localStorage", fakeStorage);
    clearAllGoalDraftsForTest();
    saveGoalDraft("draft-p1", { text: "基于第 1 版的草稿", question: "问题", baseVersion: 1 });
    const raw = window.localStorage.getItem("superfish.goalDraft.v1:draft-p1");
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as { baseVersion: number; savedAt: number };
    expect(parsed.baseVersion).toBe(1);
    expect(typeof parsed.savedAt).toBe("number");
    expect(loadGoalDraft("draft-p1")).toMatchObject({ text: "基于第 1 版的草稿", baseVersion: 1 });

    // Backward compatibility with pre-savedAt entries (write directly to localStorage under a fresh projectId).
    window.localStorage.setItem("superfish.goalDraft.v1:legacy-p", JSON.stringify({ text: "旧版无 savedAt 草稿", question: "" }));
    expect(loadGoalDraft("legacy-p")).toMatchObject({ text: "旧版无 savedAt 草稿", question: "" });
    clearGoalDraft("draft-p1");
    expect(loadGoalDraft("draft-p1")).toBeUndefined();
    expect(window.localStorage.getItem("superfish.goalDraft.v1:draft-p1")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PA-O5 / PA-O6 / PA-Y4 · GoalDialogue draft protection
// ─────────────────────────────────────────────────────────────────────────────

describe("FIX-S0A PA-O5 / PA-O6: GoalDialogue stale-draft guard & inline overwrite confirm", () => {
  it("PA-O5: stale proposal disables 填入正文草稿, shows 原目标已更新 even when dirty (not hidden by dirty branch), and stale saveGoalText never PUTs", async () => {
    const saveProjectGoal = vi.fn(async () => ({ version: 3 }));
    const client = { getProject: vi.fn(), saveProjectGoal } as unknown as StageN1ProjectApiClient;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/roster")) {
        return envelopeFetch(200, okBody(rosterBody("pid-g", "p-g", [proposal({ proposalId: "gp-st", baseVersion: 1 })])));
      }
      return envelopeFetch(200, okBody({}));
    }));

    render(
      <GoalHarness
        client={client}
        initial={project("p-g", "第 2 版实时正文", 2)}
        draft="用户基于第 1 版写的手打草稿"
        draftBaseVersion={1}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });

    // 1) Stale proposal: 填入正文草稿 disabled, 采纳修改 disabled, warning shown DESPITE dirty=true.
    expect((screen.getByRole("button", { name: "填入正文草稿（暂不生效）" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "采纳修改" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("原目标已更新，请先与项目经理重新确认。")).toBeTruthy();
    expect(screen.queryByText(/请先保存或撤销正文草稿/)).toBeNull(); // no misleading save-current-draft guidance

    // 2) Clicking 保存当前草稿 must NOT execute PUT overwrite and must show inline role=alert reason.
    fireEvent.click(screen.getByRole("button", { name: "保存当前草稿" }));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("本地草稿基于第 1 版目标，当前已是第 2 版");
    expect(alert.textContent).toContain("为避免覆盖新内容");
    expect(saveProjectGoal).not.toHaveBeenCalled();
    // Draft text itself is preserved (never cleared on guard rejection).
    expect(screen.getByText("第 2 版实时正文")).toBeTruthy();
  });

  it("PA-O5: non-stale 填入正文草稿 records proposal baseVersion (draftBaseVersion) via onFillDraft and guards later save if version advanced", async () => {
    const saveProjectGoal = vi.fn(async () => ({ version: 4 }));
    const client = { saveProjectGoal } as unknown as StageN1ProjectApiClient;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/roster")) {
        return envelopeFetch(200, okBody(rosterBody("pid-ok", "p-ok", [proposal({ proposalId: "gp-ok", baseVersion: 2, proposedContent: "提案v2正文" })])));
      }
      return envelopeFetch(200, okBody({}));
    }));

    render(<GoalHarness client={client} initial={project("p-ok", "第 2 版实时正文", 2)} />);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    const fillBtn = await screen.findByRole("button", { name: "填入正文草稿（暂不生效）" }) as HTMLButtonElement;
    expect(fillBtn.disabled).toBe(false);
    fireEvent.click(fillBtn);

    // Filled draft switches to 目标正文 and shows textarea with proposal content (not dirty-stale because base=2=version).
    await waitFor(() => expect((screen.getByLabelText("目标正文") as HTMLTextAreaElement).value).toBe("提案v2正文"));
    expect(screen.queryByTestId("old-draft-base-hint")).toBeNull();
  });

  it("PA-O6: overwrite/discard with existing unsaved draft shows inline role=alertdialog; 取消 keeps draft untouched; 确认 applies", async () => {
    const onDraftSpy = vi.fn();
    const client = { saveProjectGoal: vi.fn() } as unknown as StageN1ProjectApiClient;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/roster")) {
        return envelopeFetch(200, okBody(rosterBody("pid-c", "p-c", [proposal({ proposalId: "gp-c", baseVersion: 2, proposedContent: "新版提案文本" })])));
      }
      return envelopeFetch(200, okBody({}));
    }));

    render(
      <GoalHarness
        client={client}
        initial={project("p-c", "原生效正文", 2)}
        draft="我的手打长草稿绝不能丢"
        draftBaseVersion={2}
        onDraftSpy={onDraftSpy}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    const fillBtn = await screen.findByRole("button", { name: "填入正文草稿（暂不生效）" });
    fireEvent.click(fillBtn);

    // Inline alertdialog shown; draft NOT overwritten yet (no navigation to tab 0 happened).
    const dlg = await screen.findByRole("alertdialog", { name: "确认覆盖草稿" });
    expect(dlg.textContent).toContain("覆盖");
    expect(onDraftSpy).not.toHaveBeenCalled();
    fireEvent.click(within(dlg).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onDraftSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "目标修改提案" })).toBeTruthy(); // still on proposals tab

    // Confirm overwrite now applies with proposal baseVersion.
    fireEvent.click(screen.getByRole("button", { name: "填入正文草稿（暂不生效）" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect((screen.getByLabelText("目标正文") as HTMLTextAreaElement).value).toBe("新版提案文本"));

    // Now 放弃正文草稿 also asks confirm before clearing.
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("button", { name: "放弃正文草稿" });
    fireEvent.click(screen.getByRole("button", { name: "放弃正文草稿" }));
    const discardDlg = await screen.findByRole("alertdialog", { name: "确认放弃草稿" });
    fireEvent.click(within(discardDlg).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onDraftSpy).not.toHaveBeenCalledWith(undefined);
    // Confirm discard clears draft.
    fireEvent.click(screen.getByRole("button", { name: "放弃正文草稿" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认放弃" }));
    await waitFor(() => expect(onDraftSpy).toHaveBeenCalledWith(undefined));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Y-1 / Y-2 · shell session failure alert + bot tab room mapping
// ─────────────────────────────────────────────────────────────────────────────

describe("FIX-S0A Y-1/Y-2: shell session failure & bot room mapping", () => {
  function makeShell(openSession?: (id: string) => void) {
    installSoulShellMockFetch();
    const view = render(
      <StageN1Shell openSession={openSession as (id: string) => void} />,
    );
    return { view };
  }

  it("Y-1: openSession throwing renders visible non-blocking role=alert with reason, once per event, dismissible; {ok:false} return also alerts", async () => {
    const openSession = vi.fn(() => { throw new Error("该会话不存在或已归档"); });
    const { view } = makeShell(openSession);
    act(() => {
      fallbackSuperfishNavigator.navigate({ type: "session", sessionId: "sess-missing" });
    });
    expect(openSession).toHaveBeenCalledTimes(1);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("未能打开该会话");
    expect(alert.textContent).toContain("该会话不存在或已归档");
    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();

    const okFalseSession = vi.fn(() => ({ ok: false, message: "会话不存在或已归档" })) as unknown as (id: string) => void;
    makeShell(okFalseSession);
    act(() => {
      fallbackSuperfishNavigator.navigate({ type: "session", sessionId: "sess-archived" });
    });
    expect(screen.getByRole("alert").textContent).toContain("会话不存在或已归档");
    cleanup();

    makeShell(undefined);
    act(() => {
      fallbackSuperfishNavigator.navigate({ type: "session", sessionId: "sess-no-port" });
    });
    expect(screen.getByRole("alert").textContent).toContain("未能打开该会话");
    expect(view.container).toBeTruthy();
  });

  it("Y-2: bot tab overview/functions/permissions/sessions map to partner detail dialog tabs; empty botId never emits nav and is acked", async () => {
    makeShell(() => {});
    const studio = () => document.querySelector('[data-testid="partners-studio"]') as HTMLElement;
    const dlg = () => document.querySelector('[data-testid="partner-detail-dialog"]') as HTMLElement | null;

    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "bot_designer" }); });
    await waitFor(() => expect(studio()).not.toBeNull(), { timeout: 8000 });
    await waitFor(() => expect(studio().getAttribute("data-sfp-detail-open")).toBe("true"), { timeout: 8000 });
    expect(studio().getAttribute("data-sfp-lens")).toBe("all");
    await waitFor(() => expect(within(dlg()!).getByTestId("detail-tab-functions").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });

    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "bot_designer", tab: "overview" }); });
    await waitFor(() => expect(within(dlg()!).getByTestId("detail-tab-memory").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });

    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "bot_designer", tab: "permissions" }); });
    await waitFor(() => expect(within(dlg()!).getByTestId("detail-tab-perm").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });

    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "bot_designer", tab: "functions" }); });
    await waitFor(() => expect(within(dlg()!).getByTestId("detail-tab-functions").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });

    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "bot_designer", tab: "sessions" }); });
    await waitFor(() => expect(within(dlg()!).getByTestId("detail-tab-functions").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    const receipts = await screen.findByTestId("partner-receipts-dialog", {}, { timeout: 8000 });
    fireEvent.click(within(receipts).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("partner-receipts-dialog")).toBeNull(), { timeout: 8000 });

    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "bot_engineer" }); });
    await waitFor(() => expect(dlg()?.textContent ?? "").toContain("测试专用工程师乙"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "   ", tab: "overview" }); });
    await waitFor(() => expect(peekDeepLinkQueue()).toHaveLength(0));
    expect(document.querySelector('[data-testid="nav-notice"]')).toBeNull();
    expect(document.getElementById("sf-soul-tab-bot")?.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(document.getElementById("sf-soul-tab-works") as HTMLElement);
    await waitFor(() => expect(document.querySelector('[data-testid="partner-detail-dialog"]')).toBeNull(), { timeout: 8000 });
    act(() => { fallbackSuperfishNavigator.navigate({ type: "bot", botId: "", tab: "overview" }); });
    await waitFor(() => expect(document.getElementById("sf-soul-tab-bot")?.getAttribute("aria-selected")).toBe("true"));
    expect(studio().getAttribute("data-sfp-detail-open")).toBe("false");
    expect(document.querySelector('[data-testid="nav-notice"]')).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 30000);
});

// ─────────────────────────────────────────────────────────────────────────────
// Y-3 / PA-O2-4 · theme choice TTL & classic round-trip & egg close on navigation
// ─────────────────────────────────────────────────────────────────────────────

describe("FIX-S0A Y-3 & PA-O2-4: theme choice TTL, classic round-trip, egg dialog close on nav", () => {
  it("local choice holds within 8s when SWR is stale, expires after 8s to follow server, and never permanently blocks external theme sync", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", "/?tab=settings");
    document.documentElement.removeAttribute("data-ds-theme-source");
    document.documentElement.style.colorScheme = "light";
    document.body.removeAttribute("data-ds-dark-theme");
    let overviewTheme: "auto" | "dark" | "light" = "light";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/settings/overview")) {
        return Response.json({
          ok: true,
          data: { executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [], prefs: { quietMode: false, themeMode: overviewTheme } },
          error: null,
        });
      }
      return Response.json({ ok: true, data: { ok: true }, error: null });
    }));

    const Main = createMainWithWorkspace(() => ({ ok: true }));
    const view = render(<Main />);
    const outer = view.container.querySelector(".sf-root") as HTMLElement;
    await waitFor(() => expect(outer.getAttribute("data-theme")).toBe("light"));

    fireEvent.click(await screen.findByRole("button", { name: "切暗色桩" }));
    expect(outer.getAttribute("data-theme")).toBe("dark");

    await act(async () => {
      vi.advanceTimersByTime(2000);
      notifySuperfishCachePath("/settings/overview");
      await Promise.resolve();
    });
    await waitFor(() => expect(outer.getAttribute("data-theme")).toBe("dark"));

    await act(async () => {
      vi.advanceTimersByTime(7000);
      await Promise.resolve();
    });
    await waitFor(() => expect(outer.getAttribute("data-theme")).toBe("light"));

    overviewTheme = "dark";
    await act(async () => {
      notifySuperfishCachePath("/settings/overview");
      await Promise.resolve();
    });
    await waitFor(() => expect(outer.getAttribute("data-theme")).toBe("dark"));
    view.unmount();
  });

  it("PA-O2-4 (retired egg never remounts): brand navigates to daily chat without egg dialog, non-home nav switches cleanly, and daily 管理她 entry stays", async () => {
    const shellMock = installSoulShellMockFetch();
    const origFetch = shellMock.fetchMock.getMockImplementation()!;
    shellMock.fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = String(init?.method ?? "GET").toUpperCase();
      const path = new URL(url, "http://localhost").pathname;
      if (method === "GET" && path.endsWith("/home/daily-session")) {
        return Response.json({ ok: true, data: { session: { hostSessionId: "host-flagship-1", title: "超级肥鱼日常会话", botId: "bot_flagship" } }, error: null });
      }
      if (method === "GET" && path.includes("/home/daily-session/messages")) {
        return Response.json({ ok: true, data: { sessionId: "host-flagship-1", messages: [], lastSeq: -1 }, error: null });
      }
      return origFetch(input, init);
    });
    window.history.replaceState(null, "", "/?tab=settings");
    const Main = createMainWithWorkspace(() => ({ ok: true }));
    const view = render(<Main />);
    const brand = await waitFor(() => {
      const el = view.container.querySelector<HTMLElement>(".n1-shell-brand");
      expect(el).not.toBeNull();
      return el!;
    }, { timeout: 8000 });
    expect(view.container.querySelector(".n1-shell")).not.toBeNull();

    fireEvent.click(brand);
    const shellRoot = (): HTMLElement => document.querySelector(".n1-shell") as HTMLElement;
    await waitFor(() => expect(shellRoot().getAttribute("data-page")).toBe("evolution"), { timeout: 8000 });
    await waitFor(() => expect(document.querySelector('[data-testid="she-home-page"]')?.getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("she-home-chat-input"), { timeout: 8000 });

    expect(document.querySelector('[data-testid="egg-self-home-body"]')).toBeNull();
    expect(document.querySelector(".sf-home-room")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.getElementById("sf-soul-tab-evolution")?.getAttribute("aria-selected")).toBe("true");

    act(() => { fallbackSuperfishNavigator.navigate({ type: "project", key: "p-a", view: "goal" }); });
    await waitFor(() => expect(shellRoot().getAttribute("data-page")).toBe("project"), { timeout: 8000 });
    expect(document.querySelector('[data-testid="egg-self-home-body"]')).toBeNull();
    expect(Array.from(document.querySelectorAll(".sf-dialog-panel")).filter((d) => d.textContent?.includes("超级肥鱼"))).toHaveLength(0);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => { fallbackSuperfishNavigator.navigate({ type: "home", focus: "chat" }); });
    await waitFor(() => expect(shellRoot().getAttribute("data-page")).toBe("evolution"), { timeout: 8000 });
    await waitFor(() => expect(document.querySelector('[data-testid="she-home-page"]')?.getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });

    const evoPanel = document.getElementById("sf-soul-panel-evolution") as HTMLElement;
    fireEvent.click(within(evoPanel).getByTestId("she-home-manage"));
    const manageDialog = await screen.findByRole("dialog", { name: "管理她" }, { timeout: 8000 });
    expect(manageDialog.querySelector('[data-testid="manage-self-nav"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="egg-self-home-body"]')).toBeNull();
    fireEvent.click(within(manageDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "管理她" })).toBeNull(), { timeout: 8000 });
    view.unmount();
  }, 60000);
});

// ─────────────────────────────────────────────────────────────────────────────
// Y-5 · compare title uses real currentGoalVersion
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Y-4 / Y-6 · focus selector specificity, focus halo tokens, narrow-screen rules
// ─────────────────────────────────────────────────────────────────────────────

function stripBalancedWhere(css: string): string {
  let out = "";
  for (let i = 0; i < css.length; i += 1) {
    if (css.startsWith(":where(", i)) {
      let depth = 0;
      for (; i < css.length; i += 1) {
        if (css[i] === "(") depth += 1;
        else if (css[i] === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
    } else {
      out += css[i];
    }
  }
  return out;
}

function splitTopLevelSelectors(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of selector) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

describe("FIX-S0A Y-4/Y-6: CSS specificity, focus halo token & narrow-screen layout", () => {
  it("Y-4: focus selector specificity reduced to (0,1,0) via :where(), excludes non-text input types, uses --sf-focus-halo in light/dark tokens", () => {
    const cleanCss = controls.replace(/\/\*[\s\S]*?\*\//g, "");
    const focusRules = [...cleanCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
      (m) => m[1]!.includes(":is(:focus, :focus-visible)") && m[2]!.includes("var(--sf-focus-halo"),
    );
    expect(focusRules).toHaveLength(1);
    const ruleText = focusRules[0]![0];
    const selectorPart = ruleText.slice(0, ruleText.indexOf("{"));
    const selectors = splitTopLevelSelectors(selectorPart);
    expect(selectors).toHaveLength(2); // focus rule + expanded select trigger only
    expect(selectors[1]).toBe(".sf-select-trigger[aria-expanded=true]");
    const focusSelector = selectors[0]!;

    expect(stripBalancedWhere(focusSelector).replace(/\s+/g, " ").trim()).toBe(":is(:focus, :focus-visible)");
    expect(focusSelector).not.toContain(":is(.sf-root");

    for (const t of ["file", "button", "submit", "reset"]) {
      expect(focusSelector).toContain(`:not([type=${t}])`);
    }
    expect(ruleText).toContain("var(--sf-focus-halo");
    expect(ruleText).not.toContain("rgba(7, 92, 99, 0.22)");
    expect(controls).not.toContain("color-mix(");

    const lightVars = tokensToCssVars(resolvePalette("light", false)) as Record<string, string>;
    const darkVars = tokensToCssVars(resolvePalette("dark", true)) as Record<string, string>;
    expect(lightVars["--sf-focus-halo"]).toBeTruthy();
    expect(darkVars["--sf-focus-halo"]).toBeTruthy();
    expect(lightVars["--sf-focus-halo"]).not.toBe(darkVars["--sf-focus-halo"]);
  });

  it("Y-6: <=680px rules allow .sf-route wrapping at 15px and badge line-height >= font-size (18px, no 14px)", () => {
    const blocks = [...frame.matchAll(/@container sf \(max-width:680px\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]!);
    expect(blocks.length).toBeGreaterThan(0);
    const joined = blocks.join("\n");
    const routeBodies = [...joined.matchAll(/\.sf-route\s*\{([^}]*)\}/g)].map((m) => m[1]!);
    const mainRoute = routeBodies.find((b) => b.includes("flex-direction:column"));
    expect(mainRoute).toBeTruthy();
    expect(mainRoute!).toContain("white-space:normal");
    expect(mainRoute!).toContain("text-align:center");
    expect(mainRoute!).toContain("font-size:15px");
    expect(mainRoute!).toContain("line-height:1.25");

    const badgeBodies = [...joined.matchAll(/\.sf-route b\s*\{([^}]*)\}/g)].map((m) => m[1]!);
    const badge = badgeBodies.find((b) => b.includes("line-height:18px"));
    expect(badge).toBeTruthy();
    expect(badge!).toContain("font-size:15px");
    expect(badge!).not.toContain("line-height:14px");
  });
});
