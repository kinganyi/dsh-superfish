// @vitest-environment jsdom
/**
 * Phase II P2 forget UI — Journal owner confirmation, safe notices, failures and refresh.
 * Fixtures only: no model, no network, no production data.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanionRecord } from "../src/domain/companion.ts";
import type { CompanionForgetReport } from "../src/client/companion/client.ts";

const mocks = vi.hoisted(() => ({
  records: vi.fn(),
  threads: vi.fn(),
  history: vi.fn(),
  message: vi.fn(),
  messages: vi.fn(),
  forget: vi.fn(),
  deleteThread: vi.fn(),
  save: vi.fn(),
  turn: vi.fn(),
}));

vi.mock("../src/client/companion/client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/companion/client.ts")>();
  return { ...actual, personal: { ...actual.personal, ...mocks } };
});

import { Journal } from "../src/client/companion/Journal.tsx";

const ok = <T,>(data: T) => ({ ok: true as const, data, durationMs: 1, ts: "2026-12-22T00:00:02.000Z" });
const fail = (code: string, message: string) => ({ ok: false as const, code, message });
const AT = "2026-12-21T08:00:00.000Z";
const SECRET_TEXT = "海流观测的私密正文 UIFORGETSECRET9";

function record(overrides: Partial<CompanionRecord> & Pick<CompanionRecord, "id" | "kind" | "text">): CompanionRecord {
  return {
    done: false, createdAt: AT, updatedAt: AT, messageId: null, version: 1,
    validUntil: null, expired: false, ...overrides,
  };
}

const TARGET = record({ id: "cr_ui_1", kind: "memory", text: SECRET_TEXT });

const REPORT: CompanionForgetReport = {
  recordId: "cr_ui_1", kind: "memory", deleted: true,
  retiredCoreMemoryIds: ["cm_a", "cm_b"], rejectedCoreMemoryProposalIds: ["cm_p1"],
  invalidatedThreads: [{ threadId: "ct_1", summaryId: "cts_1", version: 1 }],
  warnings: [], partial: false,
};

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
class StubIntersectionObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): [] { return []; }
}

let originalRect: typeof Element.prototype.getBoundingClientRect | null = null;

beforeAll(() => {
  originalRect = Element.prototype.getBoundingClientRect;
});

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.ResizeObserver = StubResizeObserver;
  globals.IntersectionObserver = StubIntersectionObserver;
  // jsdom has no layout: give the confirm popover and dialog a real viewport.
  Element.prototype.getBoundingClientRect = function fakeRect(this: Element): DOMRect {
    const isRoot = this === document.documentElement;
    const left = isRoot ? 0 : 120;
    const top = isRoot ? 0 : 120;
    const width = isRoot ? window.innerWidth : 80;
    const height = isRoot ? window.innerHeight : 22;
    return {
      x: left, y: top, left, top, width, height,
      right: left + width, bottom: top + height,
      toJSON() { return {}; },
    } as DOMRect;
  };
  mocks.records.mockResolvedValue(ok([]));
  mocks.threads.mockResolvedValue(ok([]));
  mocks.history.mockResolvedValue(ok([]));
  mocks.message.mockResolvedValue(ok(null));
  mocks.messages.mockResolvedValue(ok([]));
});

afterEach(() => {
  cleanup();
  if (originalRect) Element.prototype.getBoundingClientRect = originalRect;
});

function renderJournal(overrides: Partial<Parameters<typeof Journal>[0]> = {}) {
  const onChange = vi.fn();
  const onClose = vi.fn();
  render(createElement(Journal, {
    shelf: "memory", onClose, onChange, onOpen: () => {}, onAttach: () => {}, ...overrides,
  }));
  return { onChange, onClose };
}

/** List → click the fixture memory → detail view with its owner-only 删除 button. */
async function openDetail(): Promise<HTMLElement> {
  const item = await screen.findByRole("button", { name: /海流观测的私密正文/ });
  fireEvent.click(item);
  return await screen.findByRole("button", { name: "删除" });
}

async function confirmForget() {
  fireEvent.click(screen.getByRole("button", { name: "删除" }));
  const confirm = await screen.findByRole("button", { name: "永久删除全部版本", hidden: true });
  fireEvent.click(confirm);
}

describe("Journal — owner forget via /companion/forget", () => {
  it("U01 owner confirm → service report notice, onChange + refresh, forgotten text removed, no model call", async () => {
    mocks.records.mockResolvedValueOnce(ok([TARGET])).mockResolvedValue(ok([]));
    mocks.history.mockResolvedValue(ok([TARGET]));
    mocks.forget.mockResolvedValue(ok(REPORT));
    const { onChange } = renderJournal();
    expect(mocks.forget).not.toHaveBeenCalled();

    await openDetail();
    expect(mocks.history).toHaveBeenCalledWith("cr_ui_1");
    expect(screen.getByText(SECRET_TEXT)).toBeTruthy();
    await confirmForget();

    await waitFor(() => expect(mocks.forget).toHaveBeenCalledTimes(1));
    expect(mocks.forget).toHaveBeenCalledWith("cr_ui_1");
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("已遗忘这条记录");
    expect(status.textContent).toContain("生效中的2条核心记忆、1段旧摘要已退出回答，不会自动恢复");
    expect(status.textContent).toContain("1条待审核心记忆提案已驳回");
    expect(status.textContent).not.toContain(SECRET_TEXT);
    expect(onChange).toHaveBeenCalledWith(
      expect.stringContaining("已遗忘这条记录"), undefined, undefined, "cr_ui_1",
    );
    await waitFor(() => expect(mocks.records).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(SECRET_TEXT)).toBeNull());
    expect(mocks.turn).not.toHaveBeenCalled();
    expect(mocks.threads).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("U02 warnings never claim a full wipe (props.selected flow closes and passes the honest notice up)", async () => {
    mocks.history.mockResolvedValue(ok([TARGET]));
    mocks.forget.mockResolvedValue(ok({
      ...REPORT, retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [],
      invalidatedThreads: [], warnings: ["DEPENDENCY_STORE_NOT_CONFIGURED"],
    }));
    const { onChange, onClose } = renderJournal({ selected: "cr_ui_1" });
    await screen.findByRole("button", { name: "删除" });
    await confirmForget();
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const msg = onChange.mock.calls[0]![0] as string;
    expect(msg).toContain("已遗忘这条记录");
    expect(msg).toContain("部分关联记忆或摘要未能核实，未必已退出回答");
    expect(msg).not.toContain("已全部退出");
    expect(msg).not.toContain("彻底");
    expect(msg).not.toContain(SECRET_TEXT);
    expect(onChange).toHaveBeenCalledWith(msg, undefined, undefined, "cr_ui_1");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("U03 partial:true is disclosed and never presented as complete", async () => {
    mocks.history.mockResolvedValue(ok([TARGET]));
    mocks.forget.mockResolvedValue(ok({
      ...REPORT, retiredCoreMemoryIds: ["cm_a"], rejectedCoreMemoryProposalIds: [],
      invalidatedThreads: [], partial: true,
    }));
    const { onChange } = renderJournal({ selected: "cr_ui_1" });
    await screen.findByRole("button", { name: "删除" });
    await confirmForget();
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const msg = onChange.mock.calls[0]![0] as string;
    expect(msg).toContain("已遗忘这条记录");
    expect(msg).toContain("生效中的1条核心记忆已退出回答，不会自动恢复");
    expect(msg).toContain("部分关联记忆或摘要未能处理，未必已退出回答");
    expect(msg).not.toContain("已全部退出");
    expect(msg).not.toContain("彻底");
  });

  it("U04 failure keeps the record/detail, shows the safe error, skips onChange/refresh, and the list still has the record", async () => {
    mocks.records.mockResolvedValue(ok([TARGET]));
    mocks.history.mockResolvedValue(ok([TARGET]));
    mocks.forget.mockResolvedValue(fail("FORGET_CORE_MEMORY_FAILED", "相关核心记忆未能全部处理，记录未删除。"));
    const { onChange } = renderJournal();
    await openDetail();
    await confirmForget();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("相关核心记忆未能全部处理，记录未删除。");
    expect(alert.textContent).not.toContain(SECRET_TEXT);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(SECRET_TEXT)).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    expect(mocks.records).toHaveBeenCalledTimes(1);
    // Returning to the list still shows the record (it was not removed locally).
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    expect(await screen.findByRole("button", { name: /海流观测的私密正文/ })).toBeTruthy();
    expect(mocks.turn).not.toHaveBeenCalled();
  });

  it("U05 legacy boolean true is accepted with the old notice and refresh; boolean false is never shown as success", async () => {
    mocks.records.mockResolvedValueOnce(ok([TARGET])).mockResolvedValue(ok([]));
    mocks.history.mockResolvedValue(ok([TARGET]));
    mocks.forget.mockResolvedValue(ok(true));
    const first = renderJournal();
    await openDetail();
    await confirmForget();
    await waitFor(() => expect(first.onChange).toHaveBeenCalledWith("已删除记录及修订", undefined, undefined, "cr_ui_1"));
    const status = await screen.findByRole("status");
    expect(status.textContent).toBe("已删除记录及修订");
    await waitFor(() => expect(mocks.records).toHaveBeenCalledTimes(2));
    cleanup();

    for (const fn of Object.values(mocks)) fn.mockReset();
    mocks.records.mockResolvedValue(ok([TARGET]));
    mocks.history.mockResolvedValue(ok([TARGET]));
    mocks.forget.mockResolvedValue(ok(false));
    const second = renderJournal();
    await openDetail();
    await confirmForget();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("记录未能删除");
    expect(second.onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(SECRET_TEXT)).toBeTruthy();
  });

  it("U06 no forget before the owner confirms; a synchronous double click on confirm fires exactly one request", async () => {
    mocks.records.mockResolvedValue(ok([TARGET]));
    mocks.history.mockResolvedValue(ok([TARGET]));
    let release!: (value: unknown) => void;
    mocks.forget.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const { onChange } = renderJournal();
    const remove = await openDetail();
    expect(mocks.forget).not.toHaveBeenCalled();
    fireEvent.click(remove);
    expect(mocks.forget).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("button", { name: "永久删除全部版本", hidden: true });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.forget).toHaveBeenCalledTimes(1));
    release(ok({ ...REPORT, retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [], invalidatedThreads: [] }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(mocks.forget).toHaveBeenCalledTimes(1);
    expect(mocks.turn).not.toHaveBeenCalled();
  });
});
