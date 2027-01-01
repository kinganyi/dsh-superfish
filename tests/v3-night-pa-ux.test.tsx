// @vitest-environment jsdom
/**
 * Night-PA (项目与目标资料域) — regression tests for the UX simplifications in Mandate S1-PA:
 *  - S10 suggestTitleFromLocation + LibraryEditor auto-title (manual edit protected)
 *  - S15 dedupeNoteForDisplay (display-only, never drops substantive text)
 *  - S02 single SfDialog: dirty Esc must open the discard confirm instead of closing/clobbering
 *  - S04 proposal/reply fill-in as draft + per-project goalDraftStore
 *  - S03-P navTarget selects the project / opens the view / preselects the partner from botId
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { LibraryManagerModal } from "../src/client/library-core/LibraryManagerModal.tsx";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import { LibraryEditor } from "../src/client/pages/projects/LibraryEditor.tsx";
import { LibraryDetails } from "../src/client/pages/projects/LibraryDetails.tsx";
import { dedupeNoteForDisplay, suggestTitleFromLocation } from "../src/client/pages/projects/libraryView.ts";
import { ProjectGoal } from "../src/client/stage-n1/project-follow/GoalDialogue.tsx";
import { useCommand, type ProjectData } from "../src/client/stage-n1/project-follow/common.tsx";
import ProjectFollowPage from "../src/client/stage-n1/project-follow/index.tsx";
import {
  clearAllGoalDraftsForTest, clearGoalDraft, loadGoalDraft, saveGoalDraft,
} from "../src/client/stage-n1/project-follow/goalDraftStore.ts";
import type { GoalProposalDto, RoomMessageDto } from "../src/client/api.ts";
import type {
  N1DeviceGroup, N1ProjectDetail, N1SessionBinding, StageN1ProjectApiClient,
} from "../src/shared/stage-n1-contracts.ts";

afterEach(() => {
  cleanup();
  clearAllGoalDraftsForTest();
  resetLibraryStores();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TS = "2026-12-28T00:00:00.000Z";

describe("S10 suggestTitleFromLocation", () => {
  it("derives the title from the last path segment and strips common extensions", () => {
    expect(suggestTitleFromLocation("D:/作品/封面海报-v3.psd")).toBe("封面海报-v3");
    expect(suggestTitleFromLocation("C:\\work\\notes\\季度计划.md")).toBe("季度计划");
    expect(suggestTitleFromLocation("  /home/me/report.pdf  ")).toBe("report");
    expect(suggestTitleFromLocation("D:/作品/")).toBe("作品");
    expect(suggestTitleFromLocation("D:/作品/.env")).toBe(".env");
    expect(suggestTitleFromLocation("")).toBe("");
    expect(suggestTitleFromLocation("   ")).toBe("");
  });

  it("handles URLs and long names without exceeding 80 characters", () => {
    expect(suggestTitleFromLocation("https://console.example.com/login")).toBe("login");
    expect(suggestTitleFromLocation("https://example.org/")).toBe("example.org");
    expect(Array.from(suggestTitleFromLocation("D:/" + "长".repeat(120) + ".txt")).length).toBeLessThanOrEqual(80);
  });
});

describe("S15 dedupeNoteForDisplay (display only)", () => {
  it("merges a note that is identical to the title", () => {
    expect(dedupeNoteForDisplay("发布前请检查链接", "发布前请检查链接")).toBe("");
    expect(dedupeNoteForDisplay("abc", "abc，")).toBe("");
  });

  it("strips a duplicated first line but keeps the rest of the note", () => {
    expect(dedupeNoteForDisplay("发布前请检查链接", "发布前请检查链接\n第二段详情")).toBe("第二段详情");
  });

  it("never drops substantive text when the title is only a truncated prefix", () => {
    const note = "abcdef\n第二段详情";
    expect(dedupeNoteForDisplay("abc", note)).toBe(note);
    expect(dedupeNoteForDisplay("未命名便签", "另一段正文")).toBe("另一段正文");
  });
});

function librarySnapshot() {
  const base = { account: "", note: "", environment: "", version: 1, source: "owner", sessionId: null, botId: null, updatedAt: TS, links: [] };
  return {
    projects: [{ projectId: "p1", name: "项目一" }], members: [], supported: true, sources: [],
    items: [
      { ...base, id: "m1", kind: "document", title: "测试资料", location: "docs/a.md", state: "active" },
      { ...base, id: "m2", kind: "document", title: "待确认资料", location: "docs/b.md", state: "pending" },
    ],
  };
}

function stubLibraryFetch() {
  const body = JSON.stringify({ ok: true, data: librarySnapshot(), error: null, meta: { ts: "", durationMs: 0 } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => body })));
}

describe("S10 LibraryEditor auto title (never overwrites a hand-edited name)", () => {
  it("suggests a title from the location, keeps a manual name, and allows re-suggesting", () => {
    const submit = vi.fn();
    render(<LibraryEditor mode={{ type: "new" }} projectId="p1" projectName="项目一"
      data={librarySnapshot() as never} busy={false} error={null} cancel={() => {}} submit={submit} inlineFooter />);
    const name = screen.getByPlaceholderText("写一个容易找到的名字") as HTMLInputElement;
    const location = screen.getByPlaceholderText("本地目录或远程文件路径") as HTMLInputElement;
    expect(name.value).toBe("");
    fireEvent.change(location, { target: { value: "D:/作品/封面海报-v3.psd" } });
    expect(name.value).toBe("封面海报-v3");
    // Hand-edited name must survive later location edits.
    fireEvent.change(name, { target: { value: "主视觉定稿" } });
    fireEvent.change(location, { target: { value: "D:/作品/封面海报-v4.psd" } });
    expect(name.value).toBe("主视觉定稿");
    // One click restores the suggestion from the current location.
    fireEvent.click(screen.getByRole("button", { name: "按位置重取名" }));
    expect(name.value).toBe("封面海报-v4");
    // Environment input offers native datalist suggestions without forcing a value.
    const env = screen.getByPlaceholderText("如测试、生产（选填）") as HTMLInputElement;
    const listId = env.getAttribute("list");
    expect(listId).toBeTruthy();
    const options = Array.from(document.getElementById(listId!)?.querySelectorAll("option") ?? []).map(o => o.getAttribute("value"));
    expect(options).toEqual(["生产", "测试", "预发布", "本地"]);
    expect(env.value).toBe("");
    // Type hint stays visible as helper text.
    expect(screen.getByPlaceholderText("本地目录或远程文件路径")).toBeTruthy();
    expect(screen.queryByText("本地目录或远程文件路径")).toBeNull();
    expect(screen.getByText(/自动建议上方名称/)).toBeTruthy();
  });
});

describe("S02 single SfDialog for library list/editor (dirty guard, fixed footer)", () => {
  it("opens the editor in the same dialog, keeps Save in the dialog footer, and Esc on a dirty form opens the discard confirm", async () => {
    stubLibraryFetch();
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return <LibraryManagerModal open={open} projectId="p1" projectName="项目一" initialNew
        onClose={() => { onClose(); setOpen(false); }} />;
    }
    render(<Harness />);
    await screen.findAllByText("测试资料");
    await screen.findByRole("button", { name: "保存" });
    // Exactly one dialog and one close control — no nested SfGlassModal/关闭 Esc shell.
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(document.querySelectorAll(".sf-dialog-close")).toHaveLength(1);
    const footer = document.querySelector(".sf-dialog-foot") as HTMLElement;
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(footer.contains(save)).toBe(true);
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("写一个容易找到的名字"), { target: { value: "草稿资料" } });
    expect(save.disabled).toBe(false);
    // Esc on the dirty form must not close the dialog nor bypass the discard guard.
    fireEvent.keyDown(document, { key: "Escape" });
    await screen.findByText("放弃未保存的修改？", undefined, { timeout: 4000 });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    // Second Esc → confirm → "放弃并关闭" closes the whole dialog.
    fireEvent.keyDown(document, { key: "Escape" });
    await screen.findByText("放弃未保存的修改？", undefined, { timeout: 4000 });
    fireEvent.click(screen.getByRole("button", { name: "放弃并关闭" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("footer 取消 on a dirty editor asks first and 放弃修改 returns to the list (dialog stays open)", async () => {
    stubLibraryFetch();
    const onClose = vi.fn();
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" initialNew onClose={onClose} />);
    await screen.findAllByText("测试资料");
    fireEvent.change(screen.getByPlaceholderText("写一个容易找到的名字"), { target: { value: "未保存" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await screen.findByText("放弃未保存的修改？", undefined, { timeout: 4000 });
    fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /新增资料/ })).toBeTruthy();
  });
});

describe("S11-P library filters use a popover that keeps the search query", () => {
  it("opens one 筛选 button instead of permanent selects; switching status keeps the typed query", async () => {
    stubLibraryFetch();
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" onClose={() => {}} />);
    await screen.findAllByText("测试资料");
    // No permanent status/type <select> in the first row anymore; one 筛选 summary remains.
    expect(document.querySelector(".sfl-filters select")).toBeNull();
    expect(document.querySelectorAll(".sfl-filter-pop > summary")).toHaveLength(1);
    const search = screen.getByPlaceholderText("搜索名称、位置、环境或说明") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "资料" } });
    const summary = screen.getByLabelText("筛选当前目录资料");
    const details = summary.closest("details") as HTMLDetailsElement;
    fireEvent.click(summary);
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const statusGroup = screen.getByRole("group", { name: "资料状态", hidden: true });
    expect(within(statusGroup).getByRole("button", { name: "在用 1", hidden: true }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(statusGroup).getByRole("button", { name: "待确认 1", hidden: true }));
    // The old select called reset() and wiped the search box; the popover must not.
    expect(search.value).toBe("资料");
    expect(within(statusGroup).getByRole("button", { name: "待确认 1", hidden: true }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(summary.textContent).toContain("筛选 · 1"));
    fireEvent.click(screen.getByRole("button", { name: /完成（显示 1 条）/, hidden: true }));
    expect(details.open).toBe(false);
    expect(search.value).toBe("资料");
  });
});

describe("S15/S16 library details display", () => {
  const baseItem = {
    id: "n1", kind: "note", title: "发布前请检查链接", location: "会话便签/9a927b63-8f37-4bd7-b486-1234567890ab",
    account: "", environment: "会话便签", note: "发布前请检查链接\n补充说明：确认短链未过期。", version: 1, state: "active",
    source: "session", sessionId: "sess-1", botId: null, updatedAt: TS, links: [],
  };

  it("merges duplicated title/first line, shows one 会话便签 badge, and renders a friendly location with raw value in details", () => {
    render(<LibraryDetails item={baseItem as never} members={[]} projects={[]} supported busy={false}
      edit={vi.fn()} notice={vi.fn()} submit={vi.fn()} back={vi.fn()} />);
    expect(screen.getAllByText("会话便签")).toHaveLength(1);
    expect(screen.queryByText("其他资料")).toBeNull();
    // Duplicate first line removed; the rest of the note is shown.
    expect(screen.getByText("补充说明：确认短链未过期。")).toBeTruthy();
    // Friendly location name replaces the bare UUID in the main value row; full value stays copyable + expandable.
    expect(screen.getByText("会话便签 · 同步记录（编号 9a927b63）")).toBeTruthy();
    expect(document.querySelector(".sfl-value code")).toBeNull();
    expect(screen.getByRole("button", { name: "复制完整位置" })).toBeTruthy();
    const raw = screen.getByText("查看完整位置标识").closest("details") as HTMLDetailsElement;
    expect(raw.querySelector("code")?.textContent).toBe(baseItem.location);
  });

  it("hints honestly when the note equals the title and never edits stored text", () => {
    const item = { ...baseItem, note: "发布前请检查链接" };
    render(<LibraryDetails item={item as never} members={[]} projects={[]} supported busy={false}
      edit={vi.fn()} notice={vi.fn()} submit={vi.fn()} back={vi.fn()} />);
    expect(screen.getByText("（正文与标题内容相同，已合并显示）")).toBeTruthy();
    expect(screen.getAllByText("发布前请检查链接")).toHaveLength(1);
  });
});

function proposal(): GoalProposalDto {
  return {
    proposalId: "gp-1", projectId: "p", baseDocId: "doc-v1", baseVersion: 1, title: "目标修改提案",
    proposedContent: "提案正文：增加验收清单并提前评审节点。", rationale: "理由", sourceMessageId: null,
    proposedByKind: "bot", proposedById: "bot_alpha", status: "proposed", appliedDocId: null, decidedBy: null,
    decidedAt: null, decisionNote: "", createdAt: TS, updatedAt: TS,
  };
}

function goalProject(): N1ProjectDetail {
  return { id: "p", name: "目标项目", description: "", rootPaths: [], archived: false, updatedAt: TS, sessionCount: 0,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: "旧目标正文", goalVersion: 1 };
}

function stubGoalRoster(messages: RoomMessageDto[]) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/superfish/api/projects/p/roster")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: {
        projectId: "p", projectKey: "p", projectName: "目标项目", memberships: [], streams: [],
        goalProposals: [proposal()], steeringRoom: { roomId: "r1", name: "项目推进小组" }, steeringMessages: messages,
      }, error: null, meta: { ts: "", durationMs: 0 } }) };
    }
    throw new Error("unexpected fetch: " + url);
  }));
}

describe("S04 goal draft fill-in and persistence", () => {
  function Harness({ client, onDraftSpy }: { client: StageN1ProjectApiClient; onDraftSpy?: (v?: string) => void }) {
    const [data, setData] = useState<ProjectData>({ project: goalProject(), sessions: [],
      settings: { managerSessionUid: null, maxNudgeRounds: 2 }, outcomes: [] });
    const { busy, run, alert } = useCommand();
    const [draft, setDraft] = useState<string | undefined>(undefined);
    const [question, setQuestion] = useState("");
    return <>
      {alert}
      <ProjectGoal client={client} data={data} patch={next => setData(prev => ({ ...prev, ...next }))}
        busy={busy} run={run} draft={draft} onDraft={value => { onDraftSpy?.(value); setDraft(value); }}
        question={question} onQuestion={setQuestion} />
    </>;
  }

  it("fills the goal draft from a proposal (not yet active) and from a bot reply; saving stays explicit", async () => {
    const saveProjectGoal = vi.fn(async (_id: string, content: string) => ({ version: 2 }));
    const getProject = vi.fn(async () => ({ ...goalProject(), goalContent: "新目标", goalVersion: 2 }));
    const client = { saveProjectGoal, getProject } as unknown as StageN1ProjectApiClient;
    const spy = vi.fn();
    stubGoalRoster([
      { messageId: "m1", roomId: "r1", body: "伙伴建议：把验收标准写清楚。", actor: "bot", botName: "制片", createdAt: TS, refs: ["project-goal"] } as unknown as RoomMessageDto,
    ]);
    render(<Harness client={client} onDraftSpy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: /修改提案/ }));
    await screen.findByRole("heading", { name: "目标修改提案" });
    fireEvent.click(screen.getByRole("button", { name: /填入正文草稿（暂不生效）/ }));
    expect((screen.getByLabelText(/目标正文/) as HTMLTextAreaElement).value).toBe("提案正文：增加验收清单并提前评审节点。");
    expect(saveProjectGoal).not.toHaveBeenCalled();
    expect(screen.getByText(/已填入目标正文草稿/)).toBeTruthy();
    // A bot reply can become the draft starting point too.
    fireEvent.click(screen.getByRole("button", { name: /与 AI 讨论/ }));
    await screen.findByText("伙伴建议：把验收标准写清楚。");
    fireEvent.click(screen.getByRole("button", { name: "作为草稿起点" }));
    // O-6: existing unsaved draft requires explicit overwrite confirmation before replacement.
    const overwriteConfirm = await screen.findByRole("alertdialog", { name: "确认覆盖草稿" });
    expect(spy).toHaveBeenLastCalledWith("提案正文：增加验收清单并提前评审节点。");
    expect(saveProjectGoal).not.toHaveBeenCalled();
    fireEvent.click(within(overwriteConfirm).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect((screen.getByLabelText(/目标正文/) as HTMLTextAreaElement).value).toBe("伙伴建议：把验收标准写清楚。"));
    expect(saveProjectGoal).not.toHaveBeenCalled();
    // Only the explicit save button writes the goal.
    fireEvent.click(screen.getByRole("button", { name: "保存目标" }));
    await waitFor(() => expect(saveProjectGoal).toHaveBeenCalledWith("p", "伙伴建议：把验收标准写清楚。"));
  });

  it("goalDraftStore keeps drafts per project in memory + localStorage and clears them on demand", () => {
    // Node 26's experimental global localStorage getter shadows jsdom's and is undefined without --localstorage-file;
    // inject a real Storage implementation so goalDraftStore's persistence write/read path is genuinely exercised.
    class MemStorage implements Storage {
      private m = new Map<string, string>();
      get length() { return this.m.size; }
      clear() { this.m.clear(); }
      getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
      key(i: number) { return Array.from(this.m.keys())[i] ?? null; }
      removeItem(k: string) { this.m.delete(k); }
      setItem(k: string, v: string) { this.m.set(k, String(v)); }
    }
    vi.stubGlobal("localStorage", new MemStorage());
    saveGoalDraft("a", { text: "甲项目草稿", question: "甲问题", baseVersion: 3 });
    saveGoalDraft("b", { text: "乙项目草稿", question: "" });
    expect(loadGoalDraft("a")).toMatchObject({ text: "甲项目草稿", question: "甲问题", baseVersion: 3 });
    expect(typeof loadGoalDraft("a")?.savedAt).toBe("number");
    expect(loadGoalDraft("b")).toMatchObject({ text: "乙项目草稿", question: "" });
    expect((window.localStorage as Storage).getItem("superfish.goalDraft.v1:a")).toContain("甲项目草稿");
    clearGoalDraft("a");
    expect(loadGoalDraft("a")).toBeUndefined();
    expect(loadGoalDraft("b")?.text).toBe("乙项目草稿");
    saveGoalDraft("b", { text: "", question: "" });
    expect(loadGoalDraft("b")).toBeUndefined();
    saveGoalDraft("c", { text: "保留", question: "" });
    clearAllGoalDraftsForTest();
    expect(loadGoalDraft("c")).toBeUndefined();
  });
});

function followProject(): N1ProjectDetail {
  return { id: "p", name: "放映周", description: "", rootPaths: [], archived: false, updatedAt: TS, sessionCount: 1,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: "完成影展提案", goalVersion: 3 };
}

function followSession(): N1SessionBinding {
  return { sessionUid: "s1", name: "统筹间", botName: "制片", hostSessionId: "host-1", botId: "bot-old", roleTitle: "制作",
    status: "idle", roleKey: "worker", locationGroup: "local", deviceId: null, executorKind: "dsh",
    executorModel: "对话一号", shareRule: "confirm_each", membershipId: "m1" };
}

function followClient() {
  const catalog: N1DeviceGroup[] = [{ group: "local", deviceId: null, label: "本设备", online: true,
    executors: [{ kind: "dsh", label: "原生", models: ["对话一号"], available: true }] }];
  return {
    listProjects: vi.fn(async () => [followProject()]), getProject: vi.fn(async () => followProject()),
    listProjectSessions: vi.fn(async () => [followSession()]),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    listOutcomes: vi.fn(async () => []),
    listBots: vi.fn(async () => [
      { botId: "bot-old", name: "制片", description: null, avatarUrl: null },
      { botId: "bot-pm", name: "项目伙伴", description: null, avatarUrl: null },
    ]),
    listCandidateSessions: vi.fn(async () => []), getExecutorCatalog: vi.fn(async () => catalog),
    saveProjectGoal: vi.fn(async () => ({ version: 4 })), saveProjectSettings: vi.fn(),
    updateProjectSession: vi.fn(), bindProjectSessions: vi.fn(), unbindProjectSession: vi.fn(),
  };
}

describe("S04 goal draft close guard and persistence", () => {
  it("persists the per-project goal draft, asks before closing a dirty goal panel, and restores it on reopen", async () => {
    const client = followClient();
    render(<ProjectFollowPage client={client as never} navTarget={{ key: "p", view: "goal", seq: 3 }} />);
    const textarea = await screen.findByLabelText(/目标正文/, undefined, { timeout: 5000 }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "半截目标草稿" } });
    expect(loadGoalDraft("p")?.text).toBe("半截目标草稿");
    // Dirty Esc never silently closes: ask first.
    fireEvent.keyDown(document, { key: "Escape" });
    await screen.findByText("关闭项目目标？", undefined, { timeout: 4000 });
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    expect((screen.getByLabelText(/目标正文/) as HTMLTextAreaElement).value).toBe("半截目标草稿");
    // Explicit "保留草稿并关闭" closes the panel but keeps the local draft.
    fireEvent.keyDown(document, { key: "Escape" });
    await screen.findByText("关闭项目目标？", undefined, { timeout: 4000 });
    fireEvent.click(screen.getByRole("button", { name: "保留草稿并关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(loadGoalDraft("p")?.text).toBe("半截目标草稿");
    // Reopening shows the untouched draft again (still not saved to the server).
    fireEvent.click(screen.getByRole("button", { name: "项目目标" }));
    const reopened = await screen.findByLabelText(/目标正文/, undefined, { timeout: 4000 }) as HTMLTextAreaElement;
    expect(reopened.value).toBe("半截目标草稿");
    expect(client.saveProjectGoal).not.toHaveBeenCalled();
  });
});

describe("S03-P navTarget reception", () => {
  it("opens binding checklist with botId preselected without touching an existing session's partner", async () => {
    const client = followClient();
    client.listCandidateSessions = vi.fn(async () => [{ hostSessionId: "cand-1", title: "待绑定会话", cwd: "D:/候选" }]) as never;
    (client.bindProjectSessions as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    render(<ProjectFollowPage client={client as never}
      navTarget={{ key: "p", view: "sessions", botId: "bot-pm", seq: 1 }} />);
    const botSelect = await screen.findByLabelText("统一指派伙伴", undefined, { timeout: 5000 }) as HTMLSelectElement;
    await waitFor(() => expect(botSelect.value).toBe("bot-pm"));
    // Must NOT open existing session's editor or overwrite its partner
    expect(screen.queryByLabelText(/位置与执行代理/)).toBeNull();
    expect(client.updateProjectSession).not.toHaveBeenCalled();
    // User checks a session and binds it -> real bind payload carries botId
    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "绑定所选会话" }));
    await waitFor(() => expect(client.bindProjectSessions).toHaveBeenCalledWith("p", expect.objectContaining({ botId: "bot-pm" })));
  });

  it("consumes one-shot botId once so manual reopen or manual quick-create never inherits stale botId", async () => {
    const client = followClient();
    client.listCandidateSessions = vi.fn(async () => [{ hostSessionId: "cand-1", title: "待绑定会话", cwd: "D:/候选" }]) as never;
    render(<ProjectFollowPage client={client as never}
      navTarget={{ key: "p", view: "sessions", botId: "bot-pm", seq: 2 }} />);
    const firstSelect = await screen.findByLabelText("统一指派伙伴", undefined, { timeout: 5000 }) as HTMLSelectElement;
    await waitFor(() => expect(firstSelect.value).toBe("bot-pm"));

    // Close dialog, then manually open 项目会话 -> no stale preselection
    const closeBtn = document.querySelector(".sf-dialog-close") as HTMLElement;
    expect(closeBtn).toBeTruthy();
    fireEvent.click(closeBtn);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "项目会话" }));
    // Manual reopen shows normal session editor; its partner stays original "bot-old" (never stale "bot-pm").
    await screen.findByLabelText(/位置与执行代理/, undefined, { timeout: 5000 });
    const manualEditorBot = screen.getByLabelText("伙伴 BOT") as HTMLSelectElement;
    await waitFor(() => expect(manualEditorBot.value).toBe("bot-old"));
    // Manually opening binding panel also starts with unselected partner ("").
    fireEvent.click(screen.getByRole("button", { name: "绑定会话" }));
    const manualBindSelect = await screen.findByLabelText("统一指派伙伴", undefined, { timeout: 5000 }) as HTMLSelectElement;
    await waitFor(() => expect(manualBindSelect.value).toBe(""));

    // Manual 一步建项目会话 -> partner BOT select stays unselected (""), not stale bot-pm
    fireEvent.click(document.querySelector(".sf-dialog-close") as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByText("一步建项目会话", { selector: "button" }));
    await screen.findByLabelText("会话名称", undefined, { timeout: 5000 });
    const quickBot = screen.getByLabelText("伙伴 BOT") as HTMLSelectElement;
    expect(quickBot.value).toBe("");
  });
});
