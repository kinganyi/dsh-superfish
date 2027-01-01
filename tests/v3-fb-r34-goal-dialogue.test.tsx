// @vitest-environment jsdom
/**
 * R-34 · 项目目标弹窗统一骨架与视觉升级（GoalDialogue · ProjectGoal）
 * 验证：三页共享固定几何骨架（插图/左栏/标题栏/内容框/blocks 不动）、底部双槽锚定、
 * 默认编辑态契约与安全 Markdown 排版预览、主按钮唯一与 15px 字号底线、通知浮层零流位移。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectGoal } from "../src/client/stage-n1/project-follow/GoalDialogue.tsx";
import { useCommand, type ProjectData } from "../src/client/stage-n1/project-follow/common.tsx";
import type { GoalProposalDto, RoomMessageDto } from "../src/client/api.ts";
import type { N1ProjectDetail, StageN1ProjectApiClient } from "../src/shared/stage-n1-contracts.ts";

const TS = "2026-12-28T00:00:00.000Z";

function proposal(overrides: Partial<GoalProposalDto> = {}): GoalProposalDto {
  return {
    proposalId: "gp-r34",
    projectId: "pid-r34",
    baseDocId: "doc-v3",
    baseVersion: 3,
    title: "目标修改提案",
    proposedContent: "提案正文：把验收标准写进每一份交付物。",
    rationale: "让交付范围更清楚",
    sourceMessageId: null,
    proposedByKind: "bot",
    proposedById: "bot_alpha",
    status: "proposed",
    appliedDocId: null,
    decidedBy: null,
    decidedAt: null,
    decisionNote: "",
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function message(overrides: Partial<RoomMessageDto> = {}): RoomMessageDto {
  return {
    messageId: "m-r34",
    roomId: "room-r34",
    sessionUid: "s1",
    botId: "bot_alpha",
    botName: "制片",
    actor: "bot",
    kind: "broadcast",
    body: "伙伴建议：把验收标准写清楚。",
    refs: ["project-goal"],
    createdAt: TS,
    ...overrides,
  };
}

function project(overrides: Partial<N1ProjectDetail> = {}): N1ProjectDetail {
  return {
    id: "p-goal",
    name: "项目宪章",
    description: "",
    rootPaths: [],
    archived: false,
    updatedAt: TS,
    sessionCount: 0,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 },
    goalContent: "第 3 版目标正文",
    goalVersion: 3,
    ...overrides,
  };
}

function envelopeFetch(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, data: body, error: null, meta: { ts: "", durationMs: 0 } }),
  } as unknown as Response;
}

function stubRoster(overrides: {
  proposals?: GoalProposalDto[];
  messages?: RoomMessageDto[];
  steeringRoom?: { roomId: string; name: string } | null;
} = {}) {
  const payload = {
    projectId: "pid-r34",
    projectKey: "p-goal",
    projectName: "项目宪章",
    memberships: [],
    streams: [],
    goalProposals: overrides.proposals ?? [],
    steeringRoom: overrides.steeringRoom === undefined ? { roomId: "room-r34", name: "项目推进小组" } : overrides.steeringRoom,
    steeringMessages: overrides.messages ?? [],
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/superfish/api/projects/p-goal/roster")) return envelopeFetch(payload);
    throw new Error("unexpected fetch: " + url);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function makeClient(initial: N1ProjectDetail): StageN1ProjectApiClient {
  return {
    getProject: vi.fn(async () => initial),
    saveProjectGoal: vi.fn(async () => ({ version: 4 })),
  } as unknown as StageN1ProjectApiClient;
}

function Harness({
  client,
  initial,
  initialDraft,
  initialBaseVersion,
  footerMount,
}: {
  client: StageN1ProjectApiClient;
  initial: N1ProjectDetail;
  initialDraft?: string;
  initialBaseVersion?: number;
  footerMount?: HTMLDivElement | null;
}) {
  const [data, setData] = useState<ProjectData>({
    project: initial,
    sessions: [],
    settings: { managerSessionUid: null, maxNudgeRounds: 2 },
    outcomes: [],
  });
  const { busy, run, alert } = useCommand();
  const [draft, setDraft] = useState<string | undefined>(initialDraft);
  const [baseVersion, setBaseVersion] = useState<number | undefined>(initialBaseVersion);
  const [question, setQuestion] = useState("");
  return (
    <>
      {alert}
      <ProjectGoal
        client={client}
        data={data}
        patch={(next) => setData((prev) => ({ ...prev, ...next }))}
        busy={busy}
        run={run}
        draft={draft}
        onDraft={(next) => { setDraft(next); if (next === undefined) setBaseVersion(undefined); }}
        onRebaseDraft={setBaseVersion}
        draftBaseVersion={baseVersion}
        question={question}
        onQuestion={setQuestion}
        footerMount={footerMount}
      />
    </>
  );
}

const asideLayout = (container: HTMLElement) => {
  const aside = container.querySelector("aside.goal-side");
  return Array.from(aside?.children ?? []).map((el) => (el.tagName === "NAV" ? "NAV" : el.className));
};

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("R-34 · ProjectGoal unified shell", () => {
  it("1) keeps the sail illustration at 64px on the goal text tab, AI discussion tab and proposals tab", async () => {
    stubRoster({ proposals: [proposal()] });
    const initial = project();
    const { container } = render(<Harness client={makeClient(initial)} initial={initial} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /修改提案/ }).textContent).toMatch(/1$/));
    const plate = () => container.querySelector(".goal-side .goal-plate-slot .folio-object") as HTMLElement | null;
    expect(plate()).not.toBeNull();
    expect(plate()!.style.width).toBe("64px");
    fireEvent.click(screen.getByRole("button", { name: /与 AI 讨论/ }));
    expect(plate()!.style.width).toBe("64px");
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    expect(plate()!.style.width).toBe("64px");
    expect(Array.from(container.querySelectorAll<HTMLElement>(".goal-side .folio-object")).map((el) => el.style.width)).toEqual(["64px"]);
  });

  it("2) renders one shared skeleton in all three modes and keeps the left column stable when the draft note appears", async () => {
    stubRoster({ proposals: [proposal()], messages: [message()] });
    const initial = project();
    const clean = render(<Harness client={makeClient(initial)} initial={initial} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /修改提案/ }).textContent).toMatch(/1$/));

    const assertShell = (title: string, activeIndex: number) => {
      const { container } = clean;
      const main = container.querySelector("section.goal-main");
      expect(main).not.toBeNull();
      expect(main!.firstElementChild?.classList.contains("goal-head")).toBe(true);
      expect(container.querySelector(".goal-head .goal-head-title")?.textContent).toBe(title);
      expect(container.querySelector(".goal-head .goal-head-sub")?.textContent?.length).toBeGreaterThan(10);
      expect(container.querySelector(".goal-body")).not.toBeNull();
      const aside = container.querySelector("aside.goal-side")!;
      expect(asideLayout(container)).toEqual(["goal-plate-slot", "goal-version-slot", "NAV"]);
      const nav = aside.querySelector('nav[aria-label="目标操作"]')!;
      const buttons = Array.from(nav.querySelectorAll("button"));
      expect(buttons.map((b) => b.textContent?.replace(/\d+$/, ""))).toEqual(["目标正文", "与 AI 讨论", "修改提案"]);
      expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false", "false"].map((v, i) => (i === activeIndex ? "true" : v)));
    };

    assertShell("目标正文", 0);
    fireEvent.click(screen.getByRole("button", { name: /与 AI 讨论/ }));
    assertShell("项目推进组", 1);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    assertShell("待你决定", 2);

    // Clean state: the draft-note slot still occupies its fixed height via visibility-only hiding.
    const cleanNote = clean.container.querySelector(".goal-version-slot .goal-version-note")!;
    expect(cleanNote.getAttribute("data-dirty")).toBe("false");
    expect(cleanNote.getAttribute("aria-hidden")).toBe("true");
    expect(cleanNote.textContent).toBe("草稿尚未生效");
    clean.unmount();

    // Dirty state: the same slot carries the note; no extra line is inserted into the aside flow.
    const dirty = render(<Harness client={makeClient(initial)} initial={initial} initialDraft="用户正在写的未保存草稿" />);
    expect(asideLayout(dirty.container)).toEqual(["goal-plate-slot", "goal-version-slot", "NAV"]);
    const dirtyNote = dirty.container.querySelector(".goal-version-slot .goal-version-note")!;
    expect(dirtyNote.getAttribute("data-dirty")).toBe("true");
    expect(dirtyNote.getAttribute("aria-hidden")).toBeNull();
    expect(dirtyNote.textContent).toBe("草稿尚未生效");
    expect(dirty.container.querySelector(".goal-side")?.textContent).not.toContain("本地草稿基于");
  });

  it("3) keeps the two footer slots stable across modes and portals them into footerMount", async () => {
    stubRoster({ proposals: [proposal()] });
    const initial = project();
    const footer = document.createElement("div");
    document.body.appendChild(footer);
    const { container } = render(<Harness client={makeClient(initial)} initial={initial} footerMount={footer} />);
    const labels = () => Array.from(footer.querySelectorAll("button")).map((b) => b.textContent);
    await waitFor(() => expect(labels()).toEqual(["取消", "保存目标"]));
    const buttons = footer.querySelectorAll("button");
    expect(buttons[0].className).toContain("goal-foot-secondary");
    expect(buttons[1].className).toContain("goal-foot-primary");
    expect(footer.querySelector(".pf-footer-actions.goal-footer")).not.toBeNull();
    expect(container.querySelector(".pf-footer-actions")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /与 AI 讨论/ }));
    expect(labels()).toEqual(["取消", "发到推进组"]);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    expect(labels()).toEqual(["取消", "返回目标正文"]);
    expect(footer.querySelectorAll("button")[0].className).toContain("goal-foot-secondary");
    expect(footer.querySelectorAll("button")[1].className).toContain("goal-foot-primary");

    footer.remove();
    cleanup();
    stubRoster({ proposals: [proposal()] });
    const fallback = render(<Harness client={makeClient(initial)} initial={initial} />);
    const fallbackButtons = Array.from(fallback.container.querySelectorAll(".goal-footer button")).map((b) => b.textContent);
    expect(fallbackButtons).toEqual(["取消", "保存目标"]);
    expect(fallback.container.querySelector(".pf-footer-actions")).toBeNull();
  });

  it("4) keeps the default textarea contract and renders a safe formatted preview on demand", async () => {
    stubRoster({ proposals: [proposal()] });
    const initial = project();
    const draft = "# 项目宪章\n\n把**验收标准**写清楚，再开始动手。\n\n## 范围\n\n- 交付物 A\n- 交付物 B\n\n1. 第一步\n2. 第二步";
    render(<Harness client={makeClient(initial)} initial={initial} initialDraft={draft} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /修改提案/ }).textContent).toMatch(/1$/));

    // Existing suites rely on getByLabelText("目标正文") finding a visible textarea by default.
    const area = screen.getByLabelText("目标正文") as HTMLTextAreaElement;
    expect(area.tagName).toBe("TEXTAREA");
    expect(area.value).toBe(draft);
    expect(area.hasAttribute("hidden")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "排版预览" }));
    const preview = screen.getByTestId("goal-markdown-preview");
    const h1 = preview.querySelector("h1");
    const h2 = preview.querySelector("h2");
    expect(h1?.textContent).toBe("项目宪章");
    expect(h2?.textContent).toBe("范围");
    expect(h1?.textContent).not.toContain("#");
    expect(preview.querySelector("strong")?.textContent).toBe("验收标准");
    expect(preview.querySelectorAll("ul li")).toHaveLength(2);
    expect(preview.querySelectorAll("ol li")).toHaveLength(2);
    expect(preview.querySelector("p")?.textContent).not.toContain("**");
    expect((screen.getByLabelText("目标正文") as HTMLTextAreaElement).hasAttribute("hidden")).toBe(true);

    // Leaving the tab resets the preview so returning always lands in the editable document card.
    fireEvent.click(screen.getByRole("button", { name: /与 AI 讨论/ }));
    const nav = screen.getByRole("navigation", { name: "目标操作" });
    fireEvent.click(within(nav).getByRole("button", { name: "目标正文" }));
    expect(screen.queryByTestId("goal-markdown-preview")).toBeNull();
    const restored = screen.getByLabelText("目标正文") as HTMLTextAreaElement;
    expect(restored.hasAttribute("hidden")).toBe(false);
    expect(restored.value).toBe(draft);

    fireEvent.click(screen.getByRole("button", { name: /与 AI 讨论/ }));
    await waitFor(() => expect((screen.getByLabelText("目标讨论内容") as HTMLTextAreaElement).tagName).toBe("TEXTAREA"));
  });

  it("5) keeps at most one primary button per mode and no sub-15px type in the goal stylesheet or inline styles", async () => {
    stubRoster({ proposals: [proposal()] });
    const initial = project();
    const { container } = render(<Harness client={makeClient(initial)} initial={initial} initialDraft="未保存草稿" />);
    await waitFor(() => expect(screen.getByRole("button", { name: /修改提案/ }).textContent).toMatch(/1$/));

    const primaries = () => container.querySelectorAll(".sf-btn-primary, .pf-primary").length;
    expect(primaries()).toBeLessThanOrEqual(1);
    fireEvent.click(screen.getByRole("button", { name: /与 AI 讨论/ }));
    expect(primaries()).toBeLessThanOrEqual(1);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    expect(primaries()).toBeLessThanOrEqual(1);

    for (const el of Array.from(container.querySelectorAll<HTMLElement>("[style*='font-size']"))) {
      expect(Number.parseFloat(el.style.fontSize)).toBeGreaterThanOrEqual(15);
    }

    const css = readFileSync(join(process.cwd(), "src/client/stage-n1/project-follow/styles.ts"), "utf8");
    const start = css.indexOf("/* R-34 · 项目目标");
    const end = css.indexOf("\n.pf-root.pf-review", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const goalCss = css.slice(start, end);
    for (const m of goalCss.matchAll(/font-size\s*:\s*([0-9.]+)px/g)) {
      expect(Number.parseFloat(m[1]!)).toBeGreaterThanOrEqual(15);
    }
    for (const m of goalCss.matchAll(/(?:^|[;{\s])font\s*:\s*([^;}]+)/g)) {
      for (const px of (m[1] ?? "").matchAll(/([0-9.]+)px/g)) {
        expect(Number.parseFloat(px[1]!)).toBeGreaterThanOrEqual(15);
      }
    }
    // Fixed geometry + zero-flow overlay contracts are present as static CSS rules.
    expect(goalCss).toContain("grid-template-columns:216px minmax(0,1fr)");
    expect(goalCss).toContain("height:clamp(480px,60vh,620px)");
    expect(goalCss).toMatch(/\.goal-overlays\{[^}]*position:absolute/);
    expect(goalCss).toMatch(/\.goal-foot-secondary\{[^}]*width:88px/);
    expect(goalCss).toMatch(/\.goal-foot-primary\{[^}]*width:140px/);
  });

  it("6) floats receipts, stale-draft alerts and draft confirmations outside the content flow", async () => {
    stubRoster({ proposals: [proposal()] });
    const initial = project();
    const { container } = render(
      <Harness client={makeClient(initial)} initial={initial} initialDraft="基于旧版手打的草稿" initialBaseVersion={1} />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /修改提案/ }).textContent).toMatch(/1$/));

    // Stale draft guard error appears in the overlay stack, not in the scrolling/body flow.
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "保存当前草稿" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("本地草稿基于第 1 版目标，当前已是第 3 版");
    expect(container.querySelector(".goal-overlays [role='alert']")).toBe(alert);
    expect(container.querySelector(".goal-body [role='alert']")).toBeNull();

    // Draft discard confirmation is also an overlay; the body/head structure is untouched.
    fireEvent.click(screen.getByRole("button", { name: "放弃正文草稿" }));
    const confirm = await screen.findByRole("alertdialog", { name: "确认放弃草稿" });
    expect(container.querySelector(".goal-overlays [role='alertdialog']")).toBe(confirm);
    expect(container.querySelector(".goal-body [role='alertdialog']")).toBeNull();
    expect(container.querySelector("section.goal-main")?.firstElementChild?.classList.contains("goal-head")).toBe(true);
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // A stale-draft hint stays inside the document card and shows the same meaning once on screen.
    fireEvent.click(within(screen.getByRole("navigation", { name: "目标操作" })).getByRole("button", { name: "目标正文" }));
    const hint = screen.getByTestId("old-draft-base-hint");
    expect(container.querySelector(".goal-doc-card")?.contains(hint)).toBe(true);
    expect(hint.textContent).toContain("采用当前最新版为草稿基准");
  });
});
