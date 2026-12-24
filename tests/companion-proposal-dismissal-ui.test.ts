// @vitest-environment jsdom
/**
 * Phase II P2 — JSDOM evidence for persistent proposal dismissal in Conversation and Home.
 * Fixtures only; the mocked owner routes return safe envelopes.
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
// renders nothing and does not add an extra role="alert" to these proposal-inbox tests.
vi.mock("../src/client/companion/tool-capabilities-client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/companion/tool-capabilities-client.ts")>();
  return {
    ...actual,
    fetchToolCapabilityGrantRequests: vi.fn(async () => ({
      ok: true as const, data: { pendingCount: 0, items: [] }, durationMs: 1, ts: "2026-12-22T00:00:00.000Z",
    })),
  };
});

import { Conversation } from "../src/client/companion/Conversation.tsx";
import { Home } from "../src/client/companion/Home.tsx";

const ok = <T,>(data: T) => ({ ok: true as const, data, durationMs: 1, ts: "2026-12-22T00:00:02.000Z" });
const T = "2026-12-22T01:02:03.456Z";
const DISMISS_COPY = "忽略后不再提示，原对话正文仍保留";

function assistant(overrides: Partial<CompanionMessage> = {}): CompanionMessage {
  return {
    id: "cm_ui_prop",
    threadId: "ct_ui_1",
    role: "assistant",
    createdAt: "2026-12-22T00:00:00.000Z",
    text: "东岸的潮汐航标，等你确认后我会记住。",
    model: "test/one",
    proposalDismissed: false,
    proposal: { kind: "memory", text: "潮汐航标在海岸东侧" },
    ...overrides,
  };
}

function renderConversation(
  message: CompanionMessage,
  overrides: Partial<{
    save: (draft: any) => void;
    dismiss: (messageId: string) => Promise<boolean>;
  }> = {},
) {
  const save = overrides.save ?? vi.fn();
  const dismiss = overrides.dismiss ?? vi.fn(async () => true);
  const view = render(createElement(Conversation, {
    thread: "ct_ui_1",
    messages: [message],
    pending: "",
    older: false,
    load: async () => {},
    save,
    dismiss,
    apply: async () => true,
    inspect: () => {},
  }));
  return { save, dismiss, ...view };
}

const MEMORY: CompanionPendingProposal = {
  messageId: "cm_ui_memory", threadId: "ct_ui_memory", threadTitle: "潮汐观测计划", kind: "memory",
  text: "潮汐航标在海岸东侧。", createdAt: "2026-12-21T08:00:00.000Z",
};
const REFLECTION: CompanionPendingProposal = {
  messageId: "cm_ui_reflection", threadId: "ct_ui_reflection", threadTitle: "复盘", kind: "reflection",
  text: "先确认结论，再补充依据。", createdAt: "2026-12-21T09:00:00.000Z",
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
    recent: [{ id: "ct_ui_recent", title: "潮汐观测计划", createdAt: "2026-12-21T07:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" }],
    upcoming: [],
    due: [],
    pendingProposals,
    projects: [],
    ready: null,
  };
}

function renderHome(snapshot: HomeSnapshot): ReturnType<typeof render> {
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
});
afterEach(() => cleanup());

describe("Conversation — dismissed proposals never look actionable", () => {
  it("with proposalDismissed=true hides card/save/ignore/manual-save, but keeps prose, sources and copy", () => {
    const message = assistant({
      proposalDismissed: true,
      text: "完整答复正文仍保留。",
      sources: [{ kind: "history", id: "hist_ui", title: "对话来源", excerpt: "来源片段仍可查看" }],
    });
    renderConversation(message);
    expect(screen.getByText("完整答复正文仍保留。")).toBeTruthy();
    expect(screen.getByText("来源 · 1")).toBeTruthy();
    expect(screen.getByText("[1] 对话来源")).toBeTruthy();
    expect(screen.getByText("来源片段仍可查看")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(document.querySelector(".sf-hm-proposal")).toBeNull();
    for (const name of ["核对并保存", "忽略", "存为记录", "查看建议"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("pending ordinary proposal keeps 核对并保存 + 忽略 with the new persistent-ignore copy", () => {
    renderConversation(assistant());
    expect(screen.getByRole("button", { name: "核对并保存" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "忽略" }).getAttribute("title")).toBe(DISMISS_COPY);
    expect(screen.queryByRole("button", { name: "存为记录" })).toBeNull();
    expect(document.querySelector(".sf-hm-proposal")).not.toBeNull();
  });

  it("successful 忽略 hides this item permanently in the view, does not offer reopen/cancel or manual save, keeps body/copy", async () => {
    const { save, dismiss } = renderConversation(assistant());
    fireEvent.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith("cm_ui_prop"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "核对并保存" })).toBeNull());
    expect(screen.queryByRole("button", { name: "忽略" })).toBeNull();
    expect(screen.queryByRole("button", { name: "查看建议" })).toBeNull();
    expect(screen.queryByRole("button", { name: "存为记录" })).toBeNull();
    expect(screen.getByText("东岸的潮汐航标，等你确认后我会记住。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(document.querySelector(".sf-hm-proposal")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("failed 忽略 (callback false) keeps the card and destructive buttons visible, without claiming success", async () => {
    const dismiss = vi.fn(async () => false);
    const { save } = renderConversation(assistant(), { dismiss });
    fireEvent.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith("cm_ui_prop"));
    expect(screen.getByRole("button", { name: "核对并保存" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "忽略" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看建议" })).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("server flag refresh wins: rerendering the same message as dismissed removes the card and manual save", async () => {
    const first = assistant();
    const view = renderConversation(first);
    expect(screen.getByRole("button", { name: "忽略" })).toBeTruthy();
    view.rerender(createElement(Conversation, {
      thread: "ct_ui_1",
      messages: [assistant({ proposalDismissed: true })],
      pending: "",
      older: false,
      load: async () => {},
      save: view.save,
      dismiss: view.dismiss,
      apply: async () => true,
      inspect: () => {},
    }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "核对并保存" })).toBeNull());
    expect(screen.queryByRole("button", { name: "忽略" })).toBeNull();
    expect(screen.queryByRole("button", { name: "存为记录" })).toBeNull();
    expect(screen.getByText("东岸的潮汐航标，等你确认后我会记住。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(view.save).not.toHaveBeenCalled();
    expect(view.dismiss).not.toHaveBeenCalled();
  });

  it("keeps theme/quiet setting proposals on the local confirm/collapse path (no persistent 忽略)", () => {
    const { save, dismiss } = renderConversation(assistant({
      proposal: { kind: "quiet", quiet: true, text: "开启免打扰" },
    }));
    expect(screen.getByRole("button", { name: "确认开启免打扰" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "忽略" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByRole("button", { name: "确认开启免打扰" })).toBeNull();
    expect(screen.getByRole("button", { name: "查看建议" })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("plain non-dismissed replies keep the existing manual 存为记录 action", () => {
    const { save } = renderConversation(assistant({ id: "cm_plain", text: "普通答复正文", proposal: undefined }));
    const button = screen.getByRole("button", { name: "存为记录" });
    expect(button).toBeTruthy();
    fireEvent.click(button);
    expect(save).toHaveBeenCalledWith({ kind: "reflection", text: "普通答复正文", messageId: "cm_plain" });
  });
});

describe("Home inbox — persistent ignore removes the item and refreshes", () => {
  it("renders 忽略 with the new copy, calls only messageId+dismiss, removes the item, shows notice and refreshes home", async () => {
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY, REFLECTION]) : snapshotWith([REFLECTION])));
    mocks.proposal.mockResolvedValue(ok({ decision: "dismissed", messageId: MEMORY.messageId, dismissedAt: T }));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    expect(within(region).getByText(/忽略后不再提示，原对话正文仍保留/)).toBeTruthy();
    const ignore = within(region).getAllByRole("button", { name: "忽略" })[0]!;
    expect(ignore.getAttribute("title")).toBe(DISMISS_COPY);
    fireEvent.click(ignore);

    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    expect(mocks.proposal.mock.calls[0]).toEqual([{ messageId: MEMORY.messageId, decision: "dismiss" }]);
    expect(Object.keys(mocks.proposal.mock.calls[0]![0] as object).sort()).toEqual(["decision", "messageId"]);
    await waitFor(() => expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).queryByText(MEMORY.text)).toBeNull());
    const after = screen.getByRole("region", { name: /待你确认的记忆建议/ });
    expect(within(after).getByText(REFLECTION.text)).toBeTruthy();
    expect(within(after).getByTitle("1 条待确认").textContent).toBe("1");
    expect(screen.getByText("已忽略这条建议，之后不再提示；原对话正文仍保留。")).toBeTruthy();
    expect(screen.queryByText(MEMORY.text)).toBeNull();
    await waitFor(() => expect(mocks.home.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(mocks.messages).not.toHaveBeenCalled();
  });

  it("failed dismiss keeps the item, shows the route's safe error, does not show the success notice and does not refresh", async () => {
    mocks.home.mockResolvedValue(ok(snapshotWith([MEMORY])));
    mocks.proposal.mockResolvedValue({ ok: false, code: "CONFLICT", message: "这条建议已经保存，请刷新后再看。" });
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    fireEvent.click(within(region).getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("这条建议已经保存，请刷新后再看。");
    expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByText(MEMORY.text)).toBeTruthy();
    expect(screen.queryByText("已忽略这条建议，之后不再提示；原对话正文仍保留。")).toBeNull();
    await waitFor(() => expect((within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByRole("button", { name: "忽略" }) as HTMLButtonElement).disabled).toBe(false));
    expect(mocks.home.mock.calls.length).toBe(1);
  });

  it("rejected dismiss request becomes a safe error without leaking internals and leaves the item visible", async () => {
    mocks.home.mockResolvedValue(ok(snapshotWith([MEMORY])));
    mocks.proposal.mockRejectedValue(new Error("raw-network-secret-dismiss"));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    fireEvent.click(within(region).getByRole("button", { name: "忽略" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("忽略没有完成，请稍后重试。");
    expect(alert.textContent).not.toContain("raw-network-secret-dismiss");
    expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByText(MEMORY.text)).toBeTruthy();
    expect(mocks.home.mock.calls.length).toBe(1);
  });

  it("blocks duplicate dismiss clicks in flight and disables save/open for every inbox item until it settles", async () => {
    let resolveProposal!: (value: unknown) => void;
    mocks.proposal.mockImplementation(() => new Promise((resolve) => { resolveProposal = resolve; }));
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY]) : snapshotWith([])));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    const ignore = within(region).getByRole("button", { name: "忽略" });
    const save = within(region).getByRole("button", { name: "核对并保存" });
    const open = within(region).getByRole("button", { name: "查看原对话" });
    fireEvent.click(ignore);
    fireEvent.click(ignore);
    expect(mocks.proposal).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((ignore as HTMLButtonElement).disabled).toBe(true));
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect((open as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(open);
    expect(mocks.messages).not.toHaveBeenCalled();

    await act(async () => {
      resolveProposal(ok({ decision: "dismissed", messageId: MEMORY.messageId, dismissedAt: T }));
    });
    await waitFor(() => expect(screen.queryByText(MEMORY.text)).toBeNull());
    expect(mocks.proposal).toHaveBeenCalledTimes(1);
    expect(screen.getByText("已忽略这条建议，之后不再提示；原对话正文仍保留。")).toBeTruthy();
  });

  it("opening the original conversation then 忽略 uses the shared owner callback: card/body stays, home pending refreshes", async () => {
    let homeLoads = 0;
    mocks.home.mockImplementation(async () => ok(homeLoads++ === 0 ? snapshotWith([MEMORY]) : snapshotWith([])));
    const message = assistant({
      id: MEMORY.messageId, threadId: MEMORY.threadId, text: "东岸的潮汐航标答复正文仍保留。",
      proposal: { kind: "memory", text: MEMORY.text },
    });
    mocks.messages.mockResolvedValue(ok([message]));
    mocks.proposal.mockResolvedValue(ok({ decision: "dismissed", messageId: MEMORY.messageId, dismissedAt: T }));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    fireEvent.click(within(region).getByRole("button", { name: "查看原对话" }));
    await screen.findByRole("log", { name: "与 SuperFish 的对话" });
    expect(screen.getByText("东岸的潮汐航标答复正文仍保留。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledWith({ messageId: MEMORY.messageId, decision: "dismiss" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "核对并保存" })).toBeNull());
    expect(screen.queryByRole("button", { name: "忽略" })).toBeNull();
    expect(screen.queryByRole("button", { name: "查看建议" })).toBeNull();
    expect(screen.queryByRole("button", { name: "存为记录" })).toBeNull();
    expect(screen.getByText("东岸的潮汐航标答复正文仍保留。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(screen.getByText("已忽略这条建议，之后不再提示；原对话正文仍保留。")).toBeTruthy();
    await waitFor(() => expect(homeLoads).toBeGreaterThanOrEqual(2));
  });
});
