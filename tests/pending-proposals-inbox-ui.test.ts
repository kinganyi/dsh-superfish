// @vitest-environment jsdom
/**
 * Phase II P2 — owner home inbox for pending ordinary proposals (jsdom evidence).
 * Fixtures only: proposal IDs/text below are synthetic test data, never production rows.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanionMessage, CompanionPendingProposal } from "../src/domain/companion.ts";
import type { HomeSnapshot } from "../src/domain/home.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";

const mocks = vi.hoisted(() => ({
  home: vi.fn(),
  proposal: vi.fn(),
  messages: vi.fn(),
}));

vi.mock("../src/client/companion/client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/companion/client.ts")>();
  return {
    ...actual,
    personal: { ...actual.personal, home: mocks.home, proposal: mocks.proposal, messages: mocks.messages },
  };
});

// O5: Home now mounts CapabilityGrantRequestsSection on the first screen -> it calls
// fetchToolCapabilityGrantRequests() on load. Answer with a valid empty list so the section
// renders nothing and does not add an extra role="alert" to these pending-proposal tests.
vi.mock("../src/client/companion/tool-capabilities-client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/companion/tool-capabilities-client.ts")>();
  return {
    ...actual,
    fetchToolCapabilityGrantRequests: vi.fn(async () => ({
      ok: true as const, data: { pendingCount: 0, items: [] }, durationMs: 1, ts: "2026-12-22T00:00:00.000Z",
    })),
  };
});

import { Home } from "../src/client/companion/Home.tsx";

const ok = <T,>(data: T) => ({ ok: true as const, data, durationMs: 1, ts: "2026-12-21T00:00:02.000Z" });

const MEMORY: CompanionPendingProposal = {
  messageId: "cm_fixture_mem", threadId: "ct_fixture_tides", threadTitle: "潮汐观测计划", kind: "memory",
  text: "潮汐航标在海岸东侧。", createdAt: "2026-12-21T08:00:00.000Z",
};
const COMMITMENT: CompanionPendingProposal = {
  messageId: "cm_fixture_com", threadId: "ct_fixture_weekend", threadTitle: "周末约定", kind: "commitment",
  text: "明天九点检查潮汐表。", dueAt: "2026-12-22T01:00:00.000Z", createdAt: "2026-12-21T09:30:00.000Z",
};
const REFLECTION: CompanionPendingProposal = {
  messageId: "cm_fixture_ref", threadId: "ct_fixture_tides", threadTitle: "潮汐观测计划", kind: "reflection",
  text: "先确认结论，再补充依据。", createdAt: "2026-12-21T10:00:00.000Z",
};

function snapshotWith(pendingProposals: CompanionPendingProposal[]): HomeSnapshot {
  return {
    profile: {
      id: "sf_fixture_owner", createdAt: "2026-12-20T00:00:00.000Z",
      modelRef: "test/one", quiet: false, allowContext: true,
    },
    defaultRef: "test/one",
    hasRuntime: true,
    quietMode: false,
    recent: [{ id: "ct_fixture_tides", title: "潮汐观测计划", createdAt: "2026-12-21T07:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" }],
    upcoming: [],
    due: [],
    pendingProposals,
    projects: [],
    ready: null,
  };
}

function renderHome(snapshot: HomeSnapshot) {
  mocks.home.mockResolvedValue(ok(snapshot));
  return render(createElement(FeedbackLayer, null, createElement(Home, {
    active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
  })));
}

async function inbox() {
  return screen.findByRole("region", { name: /待你确认的记忆建议/ });
}

beforeEach(() => {
  mocks.home.mockReset();
  mocks.proposal.mockReset();
  mocks.messages.mockReset();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  delete (window as unknown as Record<string, unknown>).__pwned;
  delete (window as unknown as Record<string, unknown>).__pwned2;
});
afterEach(() => cleanup());

describe("Home pending-proposal inbox", () => {
  it("renders the section with count, kind badges, text, source titles, time, dueAt and all three actions", async () => {
    renderHome(snapshotWith([COMMITMENT, MEMORY, REFLECTION]));
    const region = await inbox();
    expect(within(region).getByRole("heading", { name: /待你确认的记忆建议/ })).toBeTruthy();
    expect(within(region).getByTitle("3 条待确认").textContent).toBe("3");
    expect(within(region).getByText("记忆")).toBeTruthy();
    expect(within(region).getByText("承诺")).toBeTruthy();
    expect(within(region).getByText("反思")).toBeTruthy();
    expect(within(region).getByText("潮汐航标在海岸东侧。")).toBeTruthy();
    expect(within(region).getByText("明天九点检查潮汐表。")).toBeTruthy();
    expect(within(region).getByText("先确认结论，再补充依据。")).toBeTruthy();
    expect(within(region).getAllByTitle("潮汐观测计划").length).toBe(2);
    expect(within(region).getByTitle("周末约定")).toBeTruthy();
    expect(within(region).getByText(/约定时间：/).textContent).toMatch(/\d/);
    const times = region.querySelectorAll("time");
    expect(times).toHaveLength(3);
    expect(times[0]!.getAttribute("datetime")).toBe(COMMITMENT.createdAt);
    expect(times[0]!.textContent).not.toBe("");
    expect(within(region).getAllByRole("button", { name: "核对并保存" })).toHaveLength(3);
    expect(within(region).getAllByRole("button", { name: "忽略" })).toHaveLength(3);
    expect(within(region).getAllByRole("button", { name: "忽略" })[0]!.getAttribute("title"))
      .toBe("忽略后不再提示，原对话正文仍保留");
    expect(within(region).getAllByRole("button", { name: "查看原对话" })).toHaveLength(3);
    expect(within(region).getByText("也可以打开原对话查看全文；忽略后不再提示，原对话正文仍保留。")).toBeTruthy();
    // Inbox sits below the composer/prompts and above the recent-conversation desk.
    const composer = region.previousElementSibling;
    expect(composer?.className).toContain("sf-hm-prompts");
    expect(region.nextElementSibling?.className).toContain("sf-hm-desk");
  });

  it("hides the whole section when there are no pending proposals", async () => {
    renderHome(snapshotWith([]));
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /待你确认的记忆建议/ })).toBeNull();
    expect(screen.queryByText("待你确认的记忆建议")).toBeNull();
  });

  it("核对并保存 calls the existing proposal route with only messageId+save, removes the item, shows the notice and refreshes home", async () => {
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY, REFLECTION]) : snapshotWith([REFLECTION])));
    mocks.proposal.mockResolvedValue(ok({
      decision: "saved",
      record: {
        id: "cr_fixture_1", kind: "memory", text: MEMORY.text, done: false,
        createdAt: "2026-12-21T10:05:00.000Z", updatedAt: "2026-12-21T10:05:00.000Z",
        messageId: MEMORY.messageId, version: 1,
      },
    }));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    expect(within(region).getByText(MEMORY.text)).toBeTruthy();
    fireEvent.click(within(region).getAllByRole("button", { name: "核对并保存" })[0]!);

    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    expect(mocks.proposal.mock.calls[0]).toEqual([{ messageId: MEMORY.messageId, decision: "save" }]);
    expect(Object.keys(mocks.proposal.mock.calls[0]![0] as object).sort()).toEqual(["decision", "messageId"]);

    await waitFor(() => expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).queryByText(MEMORY.text)).toBeNull());
    const after = screen.getByRole("region", { name: /待你确认的记忆建议/ });
    expect(within(after).getByText(REFLECTION.text)).toBeTruthy();
    expect(within(after).getByTitle("1 条待确认").textContent).toBe("1");
    expect(screen.getByText("已保存为她确认的记忆记录")).toBeTruthy();
    await waitFor(() => expect(mocks.home.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(mocks.messages).not.toHaveBeenCalled();
  });

  it("keeps the item on failure, shows the safe error and never claims a save or refreshes the list", async () => {
    mocks.proposal.mockResolvedValue({ ok: false, code: "CONFLICT", message: "这条建议已保存，请刷新后再看。" });
    renderHome(snapshotWith([MEMORY]));
    const region = await inbox();
    fireEvent.click(within(region).getByRole("button", { name: "核对并保存" }));

    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("这条建议已保存，请刷新后再看。");
    expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByText(MEMORY.text)).toBeTruthy();
    expect(screen.queryByText("已保存为她确认的记忆记录")).toBeNull();
    await waitFor(() => expect((within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByRole("button", { name: "核对并保存" }) as HTMLButtonElement).disabled).toBe(false));
    expect(mocks.home.mock.calls.length).toBe(1);
  });

  it("查看原对话 opens the matching thread through the existing message-loading flow", async () => {
    const messages: CompanionMessage[] = [
      { id: "cm_fixture_question", threadId: MEMORY.threadId, role: "user", createdAt: "2026-12-21T07:59:00.000Z", text: "潮汐航标在哪里？" },
      {
        id: MEMORY.messageId, threadId: MEMORY.threadId, role: "assistant", createdAt: MEMORY.createdAt,
        text: "东岸的潮汐航标，等你确认后我会记住。", model: "test/one",
        proposal: { kind: "memory", text: MEMORY.text },
      },
    ];
    mocks.messages.mockResolvedValue(ok(messages));
    renderHome(snapshotWith([MEMORY, COMMITMENT]));
    const region = await inbox();
    fireEvent.click(within(region).getAllByRole("button", { name: "查看原对话" })[0]!);

    await waitFor(() => expect(mocks.messages).toHaveBeenCalledWith(MEMORY.threadId, 0));
    expect(await screen.findByRole("log", { name: "与 SuperFish 的对话" })).toBeTruthy();
    expect(screen.getByText("潮汐航标在哪里？")).toBeTruthy();
    expect(screen.getByText("东岸的潮汐航标，等你确认后我会记住。")).toBeTruthy();
    expect(screen.queryByRole("region", { name: /待你确认的记忆建议/ })).toBeNull();
    expect(mocks.proposal).not.toHaveBeenCalled();
  });

  it("treats a rejected save request as a safe failure without leaking its error or dropping the item", async () => {
    mocks.proposal.mockRejectedValue(new Error("raw-network-secret"));
    renderHome(snapshotWith([MEMORY]));
    const region = await inbox();
    fireEvent.click(within(region).getByRole("button", { name: "核对并保存" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保存没有完成，请稍后重试。");
    expect(alert.textContent).not.toContain("raw-network-secret");
    expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByText(MEMORY.text)).toBeTruthy();
    expect(screen.queryByText("已保存为她确认的记忆记录")).toBeNull();
    expect(mocks.home.mock.calls.length).toBe(1);
  });

  it("blocks duplicate saves while a request is in flight and disables 查看原对话 until it settles", async () => {
    let resolveSave!: (value: unknown) => void;
    mocks.proposal.mockImplementation(() => new Promise((resolve) => { resolveSave = resolve; }));
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY]) : snapshotWith([])));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    const save = within(region).getAllByRole("button", { name: "核对并保存" })[0]!;
    const open = within(region).getAllByRole("button", { name: "查看原对话" })[0]!;
    fireEvent.click(save);
    fireEvent.click(save);
    expect(mocks.proposal).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(true));
    expect((open as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(open);
    expect(mocks.messages).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave(ok({
        decision: "saved",
        record: {
          id: "cr_fixture_2", kind: "memory", text: MEMORY.text, done: false,
          createdAt: "2026-12-21T10:05:00.000Z", updatedAt: "2026-12-21T10:05:00.000Z",
          messageId: MEMORY.messageId, version: 1,
        },
      }));
    });
    await waitFor(() => expect(screen.queryByText(MEMORY.text)).toBeNull());
    expect(mocks.proposal).toHaveBeenCalledTimes(1);
    expect(screen.getByText("已保存为她确认的记忆记录")).toBeTruthy();
  });

  it("has no edit input/delete action, offers persistent 忽略, and renders proposal text as inert text", async () => {
    const hostile = '<img src=x onerror="window.__pwned=1">记忆正文<script>window.__pwned2=1</script>';
    const hostileItem: CompanionPendingProposal = {
      messageId: "cm_fixture_hostile", threadId: "ct_fixture_hostile", threadTitle: "安全测试", kind: "memory",
      text: hostile, createdAt: "2026-12-21T11:00:00.000Z",
    };
    renderHome(snapshotWith([hostileItem]));
    const region = await inbox();
    expect(within(region).getByText(hostile)).toBeTruthy();
    expect(region.querySelector("img")).toBeNull();
    expect(region.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned2).toBeUndefined();
    expect(within(region).queryByRole("textbox")).toBeNull();
    expect(within(region).queryByRole("combobox")).toBeNull();
    expect(within(region).queryByRole("button", { name: /删除|移除|编辑/ })).toBeNull();
    expect(within(region).getAllByRole("button").map((button) => button.textContent)).toEqual(["核对并保存", "忽略", "查看原对话"]);
  });

  it("tolerates a legacy snapshot without pendingProposals and hides the inbox", async () => {
    const legacy = snapshotWith([]) as HomeSnapshot & { pendingProposals?: unknown };
    delete legacy.pendingProposals;
    renderHome(legacy as HomeSnapshot);
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /待你确认的记忆建议/ })).toBeNull();
    expect(screen.getByText("潮汐观测计划")).toBeTruthy();
  });

  it("caps the visible list at ten cards even if an oversized snapshot arrives", async () => {
    const many: CompanionPendingProposal[] = Array.from({ length: 12 }, (_, i) => ({
      messageId: `cm_fixture_many_${i}`, threadId: "ct_fixture_tides", threadTitle: "潮汐观测计划", kind: "memory",
      text: `合成建议 ${i}`, createdAt: new Date(Date.UTC(2026, 11, 21, 12, 0, i)).toISOString(),
    }));
    renderHome(snapshotWith(many));
    const region = await inbox();
    expect(within(region).getAllByRole("button", { name: "核对并保存" })).toHaveLength(10);
    expect(within(region).getByTitle("10 条待确认").textContent).toBe("10");
    expect(within(region).queryByText("合成建议 11")).toBeNull();
  });
});
