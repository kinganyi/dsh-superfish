// @vitest-environment jsdom
/** W24 项目跟进页四个按钮全部弹窗化（无 pf-drawer），项目资料打开 LibraryManagerModal。 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ProjectFollowPage from "../src/client/stage-n1/project-follow/index.tsx";
import { resetLibraryStores } from "../src/client/library-core/store.ts";

const now = "2026-12-27T12:30:00Z";
const project = { id: "p", name: "放映周", description: "", rootPaths: [], archived: false, updatedAt: now, sessionCount: 0,
  outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: "完成影展提案", goalVersion: 3 };
const sessions = [{ sessionUid: "pm", name: "统筹间", botName: "制片", hostSessionId: "host-pm", botId: "bot-pm", roleTitle: "制作",
  status: "idle", roleKey: "worker", locationGroup: "local", deviceId: null, executorKind: "dsh", executorModel: "对话一号",
  shareRule: "confirm_each", membershipId: null }];
function fakeClient() {
  return {
    listProjects: vi.fn(async () => [project]), getProject: vi.fn(async () => project),
    listProjectSessions: vi.fn(async () => sessions), getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    listOutcomes: vi.fn(async () => []), listBots: vi.fn(async () => []), listCandidateSessions: vi.fn(async () => []),
    getExecutorCatalog: vi.fn(async () => []), saveProjectGoal: vi.fn(), saveProjectSettings: vi.fn(),
    renameProject: vi.fn(), archiveProject: vi.fn(), deleteProject: vi.fn(), createProject: vi.fn(),
    listProjectResources: vi.fn(), bindProjectSessions: vi.fn(), updateProjectSession: vi.fn(), unbindProjectSession: vi.fn(),
    createOutcome: vi.fn(), updateOutcomeRequirement: vi.fn(), pushOutcomeAsk: vi.fn(), acceptOutcomeVersion: vi.fn(),
    intakeOutcomeVersion: vi.fn(), organizeOutcomeGroups: vi.fn(),
  };
}
function stubFetch() {
  const snap = { items: [], projects: [], members: [], supported: true, sources: [] };
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: snap, error: null, meta: { ts: "", durationMs: 0 } }) })));
}
afterEach(() => { cleanup(); resetLibraryStores(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function mount() {
  const client = fakeClient();
  render(<ProjectFollowPage client={client as never} />);
  await screen.findByText("放映周");
  await screen.findByRole("navigation", { name: "项目工具" });
  return client;
}
const clickButton = (name: string): void => {
  const btn = screen.getAllByText(name, { selector: "button" }).find(el => !el.closest("[hidden]"))!;
  fireEvent.click(btn);
};

describe("W24 project-follow buttons are dialogs, not pf-drawer", () => {
  it("项目资料 opens LibraryManagerModal (role=dialog, no pf-drawer)", async () => {
    stubFetch();
    await mount();
    clickButton("项目资料");
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    expect(screen.getByRole("dialog").getAttribute("style") ?? "").toContain("--sf-dialog-w: min(900px, calc(100vw - 120px))");
    expect(document.querySelector(".pf-drawer")).toBeNull();
    expect(screen.getByRole("dialog").textContent).toContain("项目资料");
  });

  it("项目目标 / 项目会话 / 催收与设置 open SfDialog widths 1000/960/810 and no pf-drawer", async () => {
    await mount();
    clickButton("项目目标");
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    expect(screen.getByRole("dialog").getAttribute("style") ?? "").toContain("--sf-dialog-w: 1000px");
    expect(document.querySelector(".pf-drawer")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    clickButton("项目会话");
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    expect(screen.getByRole("dialog").getAttribute("style") ?? "").toContain("--sf-dialog-w: 960px");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    clickButton("催收与设置");
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    expect(screen.getByRole("dialog").getAttribute("style") ?? "").toContain("--sf-dialog-w: 810px");
    expect(document.querySelector(".pf-drawer")).toBeNull();
  });
});
