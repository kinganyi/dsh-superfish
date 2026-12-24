// @vitest-environment jsdom
/**
 * Phase II P2 — owner UI for ordinary-memory retention (jsdom, fixtures only).
 * Covers the Home pending-proposal inbox date control and the Journal list/detail/edit surface.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanionMessage, CompanionPendingProposal, CompanionRecord } from "../src/domain/companion.ts";
import type { HomeSnapshot } from "../src/domain/home.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";

const mocks = vi.hoisted(() => ({
  home: vi.fn(),
  proposal: vi.fn(),
  messages: vi.fn(),
  history: vi.fn(),
  message: vi.fn(),
  records: vi.fn(),
  threads: vi.fn(),
  save: vi.fn(),
}));

vi.mock("../src/client/companion/client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/companion/client.ts")>();
  return { ...actual, personal: { ...actual.personal, ...mocks } };
});

// O5: Home now mounts CapabilityGrantRequestsSection on the first screen -> it calls
// fetchToolCapabilityGrantRequests() on load. Answer with a valid empty list so the section
// renders nothing and does not add an extra role="alert" to these record-validity tests.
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
import { Journal } from "../src/client/companion/Journal.tsx";

const ok = <T,>(data: T) => ({ ok: true as const, data, durationMs: 1, ts: "2026-12-22T00:00:02.000Z" });
const AT = "2026-12-21T08:00:00.000Z";

const MEMORY: CompanionPendingProposal = {
  messageId: "cm_fixture_mem", threadId: "ct_fixture_tides", threadTitle: "潮汐观测计划", kind: "memory",
  text: "潮汐航标在海岸东侧。", createdAt: AT,
};
const MEMORY_TWO: CompanionPendingProposal = {
  messageId: "cm_fixture_mem_2", threadId: "ct_fixture_tides", threadTitle: "潮汐观测计划", kind: "memory",
  text: "潮汐浮标在港口北侧。", createdAt: "2026-12-21T08:30:00.000Z",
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
    profile: { id: "sf_fixture_owner", createdAt: AT, modelRef: "test/one", quiet: false, allowContext: true },
    defaultRef: "test/one", hasRuntime: true, quietMode: false,
    recent: [{ id: "ct_fixture_tides", title: "潮汐观测计划", createdAt: AT, updatedAt: AT }],
    upcoming: [], due: [], pendingProposals, projects: [], ready: null,
  };
}

function record(overrides: Partial<CompanionRecord> & Pick<CompanionRecord, "id" | "kind" | "text">): CompanionRecord {
  return {
    done: false, createdAt: AT, updatedAt: AT, messageId: null, version: 1,
    validUntil: null, expired: false, ...overrides,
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

function cardFor(region: HTMLElement, text: string): HTMLElement {
  const card = within(region).getByText(text).closest("li");
  if (!card) throw new Error("proposal card not found");
  return card;
}

function renderJournal(props: Partial<Parameters<typeof Journal>[0]> & Pick<Parameters<typeof Journal>[0], "shelf">) {
  const onChange = vi.fn();
  render(createElement(Journal, {
    onClose: () => {}, onChange, onOpen: () => {}, onAttach: () => {}, ...props,
  }));
  return { onChange };
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  delete (window as unknown as Record<string, unknown>).__pwned;
  delete (window as unknown as Record<string, unknown>).__pwned2;
  mocks.history.mockResolvedValue(ok([]));
  mocks.message.mockResolvedValue(ok(null));
  mocks.records.mockResolvedValue(ok([]));
  mocks.messages.mockResolvedValue(ok([]));
});
afterEach(() => cleanup());

describe("Home inbox — optional memory retention", () => {
  it("shows an optional date-only 保留至 field only on memory cards, empty by default with the expiry explanation", async () => {
    renderHome(snapshotWith([COMMITMENT, MEMORY, REFLECTION]));
    const region = await inbox();
    const memory = cardFor(region, MEMORY.text);
    const input = within(memory).getByLabelText(/保留至/) as HTMLInputElement;
    expect(input.type).toBe("date");
    expect(input.value).toBe("");
    expect(input.required).toBe(false);
    expect(input.getAttribute("aria-required")).toBeNull();
    expect(within(memory).getByText(/留空表示长期有效/).textContent).toContain("过期后不再进入回答");
    expect(within(memory).getByText(/查看或续期/)).toBeTruthy();
    const commitment = cardFor(region, COMMITMENT.text);
    const reflection = cardFor(region, REFLECTION.text);
    expect(within(commitment).queryByLabelText(/保留至/)).toBeNull();
    expect(within(reflection).queryByLabelText(/保留至/)).toBeNull();
    expect(commitment.querySelector('input[type="date"]')).toBeNull();
    expect(reflection.querySelector('input[type="date"]')).toBeNull();
    expect(region.querySelectorAll('input[type="date"]')).toHaveLength(1);
    expect(within(region).getByText(/约定时间：/)).toBeTruthy();
  });

  it("keeps the legacy payload (no validUntil key) and the legacy notice when no date is chosen", async () => {
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY, REFLECTION]) : snapshotWith([REFLECTION])));
    mocks.proposal.mockResolvedValue(ok({ decision: "saved", record: record({ id: "cr_1", kind: "memory", text: MEMORY.text, messageId: MEMORY.messageId }) }));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    fireEvent.click(within(cardFor(region, MEMORY.text)).getByRole("button", { name: "核对并保存" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    expect(mocks.proposal.mock.calls[0]).toEqual([{ messageId: MEMORY.messageId, decision: "save" }]);
    expect(Object.keys(mocks.proposal.mock.calls[0]![0] as object).sort()).toEqual(["decision", "messageId"]);
    await waitFor(() => expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).queryByText(MEMORY.text)).toBeNull());
    expect(screen.getByText("已保存为她确认的记忆记录")).toBeTruthy();
  });

  it("sends a chosen day as validUntil with save, removes the card, mentions 含有效期 and refreshes home", async () => {
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY, REFLECTION]) : snapshotWith([REFLECTION])));
    mocks.proposal.mockResolvedValue(ok({
      decision: "saved",
      record: record({ id: "cr_2", kind: "memory", text: MEMORY.text, messageId: MEMORY.messageId, validUntil: "2030-06-30T23:59:59.999Z" }),
    }));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    const memory = cardFor(region, MEMORY.text);
    const input = within(memory).getByLabelText(/保留至/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2030-06-30" } });
    expect(input.value).toBe("2030-06-30");
    expect(mocks.proposal).not.toHaveBeenCalled();
    fireEvent.click(within(memory).getByRole("button", { name: "核对并保存" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    expect(mocks.proposal.mock.calls[0]).toEqual([{ messageId: MEMORY.messageId, decision: "save", validUntil: "2030-06-30" }]);
    expect(Object.keys(mocks.proposal.mock.calls[0]![0] as object).sort()).toEqual(["decision", "messageId", "validUntil"]);
    await waitFor(() => expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).queryByText(MEMORY.text)).toBeNull());
    expect(screen.getByText("已保存为她确认的记忆记录（含有效期）")).toBeTruthy();
    await waitFor(() => expect(mocks.home.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByText(REFLECTION.text)).toBeTruthy();
  });

  it("shows a 清除 button only after a date is picked; clearing restores an empty field and the legacy payload", async () => {
    mocks.home.mockResolvedValue(ok(snapshotWith([MEMORY])));
    renderHome(snapshotWith([MEMORY]));
    const region = await inbox();
    const memory = cardFor(region, MEMORY.text);
    expect(within(memory).queryByRole("button", { name: "清除" })).toBeNull();
    const input = within(memory).getByLabelText(/保留至/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2030-06-30" } });
    expect(within(memory).getByRole("button", { name: "清除" })).toBeTruthy();
    fireEvent.click(within(memory).getByRole("button", { name: "清除" }));
    expect(input.value).toBe("");
    expect(within(memory).queryByRole("button", { name: "清除" })).toBeNull();
    mocks.proposal.mockResolvedValue(ok({ decision: "saved", record: record({ id: "cr_3", kind: "memory", text: MEMORY.text, messageId: MEMORY.messageId }) }));
    fireEvent.click(within(memory).getByRole("button", { name: "核对并保存" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    expect(Object.keys(mocks.proposal.mock.calls[0]![0] as object).sort()).toEqual(["decision", "messageId"]);
  });

  it("keeps validity input state isolated per card; saving another memory without a date omits validUntil", async () => {
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY, MEMORY_TWO]) : snapshotWith([MEMORY])));
    mocks.proposal.mockResolvedValue(ok({ decision: "saved", record: record({ id: "cr_4", kind: "memory", text: MEMORY_TWO.text, messageId: MEMORY_TWO.messageId }) }));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    const first = cardFor(region, MEMORY.text);
    const second = cardFor(region, MEMORY_TWO.text);
    fireEvent.change(within(first).getByLabelText(/保留至/), { target: { value: "2031-02-03" } });
    expect((within(second).getByLabelText(/保留至/) as HTMLInputElement).value).toBe("");
    fireEvent.click(within(second).getByRole("button", { name: "核对并保存" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(1));
    expect(mocks.proposal.mock.calls[0]).toEqual([{ messageId: MEMORY_TWO.messageId, decision: "save" }]);
    await waitFor(() => expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).queryByText(MEMORY_TWO.text)).toBeNull());
    const remaining = cardFor(screen.getByRole("region", { name: /待你确认的记忆建议/ }), MEMORY.text);
    expect((within(remaining).getByLabelText(/保留至/) as HTMLInputElement).value).toBe("2031-02-03");
    mocks.proposal.mockResolvedValue(ok({ decision: "saved", record: record({ id: "cr_5", kind: "memory", text: MEMORY.text, messageId: MEMORY.messageId }) }));
    fireEvent.click(within(remaining).getByRole("button", { name: "核对并保存" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(2));
    expect(mocks.proposal.mock.calls[1]).toEqual([{ messageId: MEMORY.messageId, decision: "save", validUntil: "2031-02-03" }]);
  });

  it("keeps the card and the chosen date after a failed save, shows the safe error, then allows a successful retry", async () => {
    let loads = 0;
    mocks.home.mockImplementation(async () => ok(loads++ === 0 ? snapshotWith([MEMORY]) : snapshotWith([])));
    mocks.proposal.mockResolvedValueOnce({ ok: false, code: "INVALID", message: "保留期限需要晚于当前时间。" });
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    const region = await inbox();
    const memory = cardFor(region, MEMORY.text);
    const input = within(memory).getByLabelText(/保留至/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2020-01-01" } });
    fireEvent.click(within(memory).getByRole("button", { name: "核对并保存" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保留期限需要晚于当前时间。");
    expect(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByText(MEMORY.text)).toBeTruthy();
    expect((within(cardFor(screen.getByRole("region", { name: /待你确认的记忆建议/ }), MEMORY.text)).getByLabelText(/保留至/) as HTMLInputElement).value).toBe("2020-01-01");
    expect(screen.queryByText(/已保存为她确认的记忆记录/)).toBeNull();
    expect(mocks.home.mock.calls.length).toBe(1);
    await waitFor(() => expect((within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByRole("button", { name: "核对并保存" }) as HTMLButtonElement).disabled).toBe(false));
    mocks.proposal.mockResolvedValueOnce(ok({ decision: "saved", record: record({ id: "cr_6", kind: "memory", text: MEMORY.text, messageId: MEMORY.messageId }) }));
    fireEvent.click(within(screen.getByRole("region", { name: /待你确认的记忆建议/ })).getByRole("button", { name: "核对并保存" }));
    await waitFor(() => expect(mocks.proposal).toHaveBeenCalledTimes(2));
    expect(mocks.proposal.mock.calls[1]).toEqual([{ messageId: MEMORY.messageId, decision: "save", validUntil: "2020-01-01" }]);
    await waitFor(() => expect(screen.queryByRole("region", { name: /待你确认的记忆建议/ })).toBeNull());
    expect(screen.getByText("已保存为她确认的记忆记录（含有效期）")).toBeTruthy();
  });

  it("keeps hostile proposal text inert with the date field present and exposes only save/ignore/open actions", async () => {
    const hostile = '<img src=x onerror="window.__pwned=1">记忆正文<script>window.__pwned2=1</script>';
    renderHome(snapshotWith([{ ...MEMORY, messageId: "cm_fixture_hostile", text: hostile }]));
    const region = await inbox();
    const card = cardFor(region, hostile);
    expect(within(card).getByText(hostile)).toBeTruthy();
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned2).toBeUndefined();
    expect(within(card).getByLabelText(/保留至/)).toBeTruthy();
    expect(within(card).queryByRole("textbox")).toBeNull();
    expect(within(card).queryByRole("combobox")).toBeNull();
    expect(within(card).getAllByRole("button").map((button) => button.textContent)).toEqual(["核对并保存", "忽略", "查看原对话"]);
  });
});

describe("Journal — owner list/detail/edit of memory retention", () => {
  const expired = record({
    id: "cr_expired", kind: "memory", text: "已经过期的海流记录", version: 2,
    validUntil: "2026-01-01T23:59:59.999Z", expired: true, updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const active = record({
    id: "cr_active", kind: "memory", text: "仍然有效的海流记录", version: 1,
    validUntil: "2030-01-01T00:00:00.000Z", expired: false,
  });
  const longLived = record({ id: "cr_long", kind: "memory", text: "没有保留期限的海流记录" });

  it("still lists expired memories with an 已过期 marker while active and long-lived memories carry no marker", async () => {
    mocks.records.mockResolvedValue(ok([expired, active, longLived]));
    renderJournal({ shelf: "memory" });
    const expiredButton = await screen.findByRole("button", { name: /已经过期的海流记录/ });
    expect(within(expiredButton).getByText(/已过期/)).toBeTruthy();
    const activeButton = screen.getByRole("button", { name: /仍然有效的海流记录/ });
    expect(within(activeButton).queryByText(/已过期/)).toBeNull();
    const longButton = screen.getByRole("button", { name: /没有保留期限的海流记录/ });
    expect(within(longButton).queryByText(/已过期/)).toBeNull();
    const query = String((mocks.records.mock.calls[0] as unknown[])[0]);
    expect(query).toContain("kind=memory");
    expect(query).not.toContain("includeExpired");
  });

  it("shows 已过期 and the stored 保留至 in the detail; editing unchanged text keeps the old instant and can renew it", async () => {
    mocks.history.mockResolvedValue(ok([expired]));
    mocks.save.mockResolvedValue(ok({ ...expired, version: 3, validUntil: "2030-05-06T23:59:59.999Z", expired: false }));
    renderJournal({ shelf: "memory", selected: "cr_expired" });
    expect((await screen.findByText(/已过期 ·/)).textContent).toContain("已过期");
    expect(screen.getByText("已经过期的海流记录")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    const input = screen.getByLabelText(/保留至/) as HTMLInputElement;
    expect(input.type).toBe("date");
    expect(input.value).toBe("2026-01-01");
    // Renew to a new future UTC day and save.
    fireEvent.change(input, { target: { value: "2030-05-06" } });
    fireEvent.click(screen.getByRole("button", { name: "确认保存" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save.mock.calls[0]![0]).toMatchObject({
      id: "cr_expired", kind: "memory", text: "已经过期的海流记录", validUntil: "2030-05-06",
    });
  });

  it("keeps an existing stored instant byte-for-byte when only the text is edited, and clearing sends validUntil:null", async () => {
    const future = record({ id: "cr_future", kind: "memory", text: "未来才过期的记忆", validUntil: "2031-07-08T12:34:56.000Z" });
    mocks.history.mockResolvedValue(ok([future]));
    mocks.save.mockResolvedValue(ok({ ...future, version: 2, text: "改过文字的记忆" }));
    renderJournal({ shelf: "memory", selected: "cr_future" });
    fireEvent.click(await screen.findByRole("button", { name: "修订" }));
    const input = screen.getByLabelText(/保留至/) as HTMLInputElement;
    expect(input.value).toBe("2031-07-08");
    const textarea = screen.getByLabelText("记录内容");
    fireEvent.change(textarea, { target: { value: "改过文字的记忆" } });
    fireEvent.click(screen.getByRole("button", { name: "确认保存" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save.mock.calls[0]![0].validUntil).toBe("2031-07-08T12:34:56.000Z");
    cleanup();
    mocks.history.mockResolvedValue(ok([future]));
    mocks.save.mockClear();
    renderJournal({ shelf: "memory", selected: "cr_future" });
    fireEvent.click(await screen.findByRole("button", { name: "修订" }));
    expect((screen.getByLabelText(/保留至/) as HTMLInputElement).value).toBe("2031-07-08");
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect((screen.getByLabelText(/保留至/) as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "确认保存" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save.mock.calls[0]![0]).toMatchObject({ id: "cr_future", kind: "memory", validUntil: null });
  });

  it("shows an empty optional date field for a new memory draft and sends the chosen day; saves nothing until confirmed", async () => {
    mocks.save.mockResolvedValue(ok(record({ id: "cr_new", kind: "memory", text: "新记忆", validUntil: "2030-03-04T23:59:59.999Z" })));
    const { onChange } = renderJournal({ shelf: "memory", draft: { kind: "memory", text: "新记忆" } });
    const input = screen.getByLabelText(/保留至/) as HTMLInputElement;
    expect(input.type).toBe("date");
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "2030-03-04" } });
    expect(mocks.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认保存" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save.mock.calls[0]![0]).toMatchObject({ kind: "memory", text: "新记忆", validUntil: "2030-03-04" });
    expect(onChange).toHaveBeenCalledWith("长期记忆已保存", undefined, expect.objectContaining({ id: "cr_new" }));
  });

  it("never shows 保留至 for new commitment/reflection/origin drafts and never sends validUntil for them", async () => {
    for (const kind of ["commitment", "reflection", "origin"] as const) {
      mocks.save.mockResolvedValue(ok(record({ id: `cr_${kind}`, kind, text: "非记忆草稿" })));
      renderJournal({ shelf: kind, draft: { kind, text: "非记忆草稿" } });
      expect(screen.queryByLabelText(/保留至/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "确认保存" }));
      await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
      const payload = mocks.save.mock.calls[0]![0] as Record<string, unknown>;
      expect(payload.kind).toBe(kind);
      expect("validUntil" in payload).toBe(false);
      cleanup();
      mocks.save.mockReset();
    }
  });
});
