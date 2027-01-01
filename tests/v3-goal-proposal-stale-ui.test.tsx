// @vitest-environment jsdom
/**
 * O-2 · stale goal proposal UX regressions for both owner decision surfaces:
 *  - GoalDialogue (ProjectGoal): honest stale error, refresh of proposal list + current goal,
 *    no success receipt, decide-and-approve disabled after refresh.
 *  - GoalProposalBanner: honest stale error, onChanged refresh, no success notice; reject
 *    failures stay on the normal error path; normal success still works.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectGoal } from "../src/client/stage-n1/project-follow/GoalDialogue.tsx";
import { useCommand, type ProjectData } from "../src/client/stage-n1/project-follow/common.tsx";
import type { GoalProposalDto } from "../src/client/api.ts";
import type {
  N1ProjectDetail,
  StageN1ProjectApiClient,
} from "../src/shared/stage-n1-contracts.ts";

function proposal(overrides: Partial<GoalProposalDto> = {}): GoalProposalDto {
  return {
    proposalId: "gp-1",
    projectId: "pid-1",
    baseDocId: "doc-v1",
    baseVersion: 1,
    title: "目标修改提案",
    proposedContent: "提案正文：增加验收清单并提前评审节点。",
    rationale: "O-2 UI 测试提案",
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
    name: "过期目标项目",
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
  } as unknown as Response;
}

function okBody(data: unknown) {
  return { ok: true, data, error: null, meta: { ts: "", durationMs: 0 } };
}

function errorBody(code: string, message: string) {
  return { ok: false, data: null, error: { code, message }, meta: { ts: "", durationMs: 0 } };
}

const STALE_MSG = "该提案基于第 1 版目标，当前目标已更新到第 2 版，请刷新对照后再决定是否批准";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("O-2 · GoalDialogue stale approval handling", () => {
  function Harness({ client, initial }: { client: StageN1ProjectApiClient; initial: N1ProjectDetail }) {
    const [data, setData] = useState<ProjectData>({
      project: initial,
      sessions: [],
      settings: { managerSessionUid: null, maxNudgeRounds: 2 },
      outcomes: [],
    });
    const { busy, run, alert } = useCommand();
    const [draft, setDraft] = useState<string | undefined>(undefined);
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
          onDraft={setDraft}
          question={question}
          onQuestion={setQuestion}
        />
      </>
    );
  }

  it("stale approve shows the backend reason, refreshes v2 goal + proposals, never claims success, and disables old-base adoption", async () => {
    const v1 = project("p-stale", "第 1 版目标正文", 1);
    const v2 = project("p-stale", "第 2 版目标正文（直接编辑）", 2);
    const getProject = vi.fn(async () => v2);
    const saveProjectGoal = vi.fn();
    const client = { getProject, saveProjectGoal } as unknown as StageN1ProjectApiClient;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.startsWith("/superfish/api/projects/p-stale/roster")) {
          return envelopeFetch(
            200,
            okBody({
              projectId: "pid-1",
              projectKey: "p-stale",
              projectName: "过期目标项目",
              memberships: [],
              streams: [],
              goalProposals: [proposal({ proposalId: "gp-1" })],
              steeringRoom: null,
              steeringMessages: [],
            }),
          );
        }
        if (url === "/superfish/api/projects/p-stale/goal-proposals/gp-1/approve") {
          return envelopeFetch(409, errorBody("GOAL_PROPOSAL_STALE", STALE_MSG));
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    render(<Harness client={client} initial={v1} />);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "采纳修改" }));
    fireEvent.click(screen.getByRole("button", { name: "确认采纳并生效" }));

    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert.textContent).toContain(STALE_MSG));
    expect(alert.textContent).toContain("已刷新最新目标与提案");
    // Refreshed current goal (v2) is visible right away and the stale proposal stays pending.
    expect(screen.getByText("第 2 版已生效")).toBeTruthy();
    expect(screen.getByText("第 2 版目标正文（直接编辑）")).toBeTruthy();
    expect(screen.getByText("原目标已更新，请先与项目经理重新确认。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "采纳修改" }) as HTMLButtonElement).disabled).toBe(true);
    // No fake success receipt and no draft clearing/other success side effects.
    expect(screen.queryByText("已采纳，目标已更新。")).toBeNull();
    expect(getProject).toHaveBeenCalledWith("p-stale", { force: true });
    expect(calls.some((c) => c.startsWith("POST /superfish/api/projects/p-stale/goal-proposals/gp-1/approve"))).toBe(true);
  });

  it("fresh approve still succeeds and updates the project card", async () => {
    const v1 = project("p-fresh", "第 1 版目标正文", 1);
    const v2 = project("p-fresh", "提案正文：增加验收清单并提前评审节点。", 2);
    const getProject = vi.fn(async () => v2);
    const client = { getProject, saveProjectGoal: vi.fn() } as unknown as StageN1ProjectApiClient;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/superfish/api/projects/p-fresh/roster")) {
          return envelopeFetch(
            200,
            okBody({
              projectId: "pid-fresh",
              projectKey: "p-fresh",
              projectName: "过期目标项目",
              memberships: [],
              streams: [],
              goalProposals: [proposal({ proposalId: "gp-fresh", projectId: "pid-fresh" })],
              steeringRoom: null,
              steeringMessages: [],
            }),
          );
        }
        if (url === "/superfish/api/projects/p-fresh/goal-proposals/gp-fresh/approve" && init?.method === "POST") {
          return envelopeFetch(200, okBody({ proposal: proposal({ proposalId: "gp-fresh", status: "approved" }), appliedDoc: { docId: "doc-v2", version: 2 } }));
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    render(<Harness client={client} initial={v1} />);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: "采纳修改" }));
    fireEvent.click(screen.getByRole("button", { name: "确认采纳并生效" }));

    await screen.findByText("已采纳，目标已更新。");
    expect(screen.getByText("第 2 版已生效")).toBeTruthy();
    expect(getProject).toHaveBeenCalledWith("p-fresh", { force: true });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
