// @vitest-environment jsdom
/**
 * Minimal DOM evidence for the owner core-memory modal: separate active/pending/history
 * sections, create → replace → retire calls, and approve via issue→act with the one-time token
 * kept out of the DOM.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CoreMemoryEntryDto,
  CoreMemorySnapshotDto,
} from "../src/client/companion/core-memory-client.ts";

const mocks = vi.hoisted(() => ({
  fetchCoreMemorySnapshot: vi.fn(),
  createCoreMemoryEntry: vi.fn(),
  replaceCoreMemoryEntry: vi.fn(),
  retireCoreMemoryEntry: vi.fn(),
  issueCoreMemoryCapability: vi.fn(),
  actCoreMemoryCapability: vi.fn(),
}));

vi.mock("../src/client/companion/core-memory-client.ts", () => mocks);

import { CoreMemory } from "../src/client/companion/CoreMemory.tsx";

const view = () => createElement(CoreMemory, { onClose: () => {} });

afterEach(() => cleanup());
beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
});

const ACTIVE: CoreMemoryEntryDto = {
  id: "cm_a1", category: "preference", text: "回答先给结论。", sourceRefs: ["owner:form"],
  authorKind: "owner", proposedBy: "owner", approvedBy: "owner", status: "active", version: 1,
  supersedesId: null, decisionNote: null, createdAt: "2026-12-21T00:00:00.000Z",
  updatedAt: "2026-12-21T00:00:00.000Z", activatedAt: "2026-12-21T00:00:00.000Z", retiredAt: null,
};
const PENDING: CoreMemoryEntryDto = {
  id: "cm_p1", category: "agreement", text: "周末不催进度。", sourceRefs: ["conversation:1"],
  authorKind: "companion_model", proposedBy: "companion_model", approvedBy: null, status: "proposed", version: 1,
  supersedesId: null, decisionNote: null, createdAt: "2026-12-21T00:01:00.000Z",
  updatedAt: "2026-12-21T00:01:00.000Z", activatedAt: null, retiredAt: null,
};
const HISTORY: CoreMemoryEntryDto = {
  id: "cm_h1", category: "boundary", text: "旧边界：不替我做决定。", sourceRefs: [],
  authorKind: "owner", proposedBy: "owner", approvedBy: "owner", status: "retired", version: 2,
  supersedesId: null, decisionNote: "调整边界", createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-21T00:00:00.000Z", activatedAt: "2026-12-20T00:00:00.000Z", retiredAt: "2026-12-21T00:00:00.000Z",
};

function snapshot(overrides: Partial<CoreMemorySnapshotDto> = {}): CoreMemorySnapshotDto {
  return {
    active: [ACTIVE], pending: [PENDING], history: [HISTORY],
    historyPage: { limit: 20, offset: 0, total: 1, hasMore: false },
    limits: {
      textMaxChars: 500, maxActiveEntries: 32, maxActiveTextChars: 6000, maxPendingProposals: 16,
      maxSourceRefs: 8, maxSourceRefChars: 160, maxDecisionNoteChars: 500, maxPageSize: 500, maxHistoryPageSize: 100,
      used: { activeEntries: 1, activeChars: 8, pendingProposals: 1 },
    },
    binding: { ownerId: "owner", companionId: "companion_model", boundAt: "2026-12-20T00:00:00.000Z" },
    ...overrides,
  };
}

const ok = <T,>(data: T) => ({ ok: true as const, data, durationMs: 1, ts: "2026-12-21T00:00:02.000Z" });

describe("CoreMemory owner modal", () => {
  it("renders active, pending and terminal history as separate sections with owner-facing labels", async () => {
    mocks.fetchCoreMemorySnapshot.mockResolvedValue(ok(snapshot()));
    render(view());
    expect(await screen.findByText("回答先给结论。")).toBeTruthy();
    expect(screen.getByText("周末不催进度。")).toBeTruthy();
    expect(screen.getByText("旧边界：不替我做决定。")).toBeTruthy();
    expect(screen.getByText("她提议的核心记忆")).toBeTruthy();
    expect(screen.getByText("历史版本（只读）")).toBeTruthy();
    expect(screen.getByText("当前生效")).toBeTruthy();
    expect(screen.getAllByText("会进入后续对话").length).toBe(1);
    expect(screen.getByText("待审阅 · 尚未生效")).toBeTruthy();
    expect(screen.getByText("已退役")).toBeTruthy();
    expect(screen.getByText(/主人已批准 · 主人写下 · .* 生效 · 行版本 v1/)).toBeTruthy();
    expect(screen.getByText(/备注：调整边界/)).toBeTruthy();
    expect(mocks.fetchCoreMemorySnapshot).toHaveBeenCalledWith({ limit: 20, offset: 0 });
  });

  it("approves a proposal only after confirm, issuing then consuming a capability for the chosen replacement and never rendering the token", async () => {
    mocks.fetchCoreMemorySnapshot.mockResolvedValue(ok(snapshot()));
    mocks.issueCoreMemoryCapability.mockResolvedValue(ok({
      capabilityId: "cac_1", token: "cac1_secret_token_value", expiresAt: "2026-12-21T00:02:00.000Z",
      action: "proposal.confirm", target: { kind: "proposal", id: "cm_p1", revision: "cm1.proposed.1.digest.none" },
    }));
    mocks.actCoreMemoryCapability.mockResolvedValue(ok({
      capabilityId: "cac_1", action: "proposal.confirm",
      entry: { ...PENDING, status: "active", version: 2, approvedBy: "owner", activatedAt: "2026-12-21T00:01:30.000Z" },
    }));
    const { container } = render(view());
    expect(await screen.findByText("周末不催进度。")).toBeTruthy();
    expect(mocks.issueCoreMemoryCapability).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(/批准这条提议后的生效方式/));
    fireEvent.click(screen.getAllByRole("option").find((option) => option.textContent?.includes("替换"))!);
    fireEvent.click(screen.getByRole("button", { name: "批准…" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(mocks.issueCoreMemoryCapability).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认批准" }));
    await waitFor(() => expect(mocks.actCoreMemoryCapability).toHaveBeenCalledTimes(1));
    expect(mocks.issueCoreMemoryCapability).toHaveBeenCalledWith({
      action: "proposal.confirm", targetId: "cm_p1", targetRevision: 1, supersedesId: "cm_a1",
    });
    expect(mocks.actCoreMemoryCapability).toHaveBeenCalledWith({
      capabilityToken: "cac1_secret_token_value", action: "proposal.confirm", targetId: "cm_p1",
      targetRevision: "cm1.proposed.1.digest.none", supersedesId: "cm_a1",
    });
    expect(container.textContent).not.toContain("cac1_secret_token_value");
    expect(document.body.textContent).not.toContain("cac1_secret_token_value");
    expect(await screen.findByText(/已批准并生效/)).toBeTruthy();
    await waitFor(() => expect(mocks.fetchCoreMemorySnapshot.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("creates with normalized single-line text and source refs, edits as a replace, and retires after confirmation", async () => {
    mocks.fetchCoreMemorySnapshot.mockResolvedValue(ok(snapshot()));
    mocks.createCoreMemoryEntry.mockResolvedValue(ok({ ...ACTIVE, id: "cm_a2", text: "新偏好： 先给结论。" }));
    mocks.replaceCoreMemoryEntry.mockResolvedValue(ok({ ...ACTIVE, id: "cm_a3", text: "改过的偏好。", supersedesId: "cm_a1", version: 2 }));
    mocks.retireCoreMemoryEntry.mockResolvedValue(ok({ ...ACTIVE, status: "retired", version: 2, retiredAt: "2026-12-21T00:05:00.000Z" }));
    render(view());
    expect(await screen.findByText("回答先给结论。")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("核心记忆内容"), { target: { value: "  新偏好：\n先给结论。  " } });
    fireEvent.change(screen.getByLabelText("来源引用（每行一条）"), { target: { value: "ref:1\n\n ref:2 " } });
    fireEvent.click(screen.getByRole("button", { name: "保存为核心记忆" }));
    await waitFor(() => expect(mocks.createCoreMemoryEntry).toHaveBeenCalledTimes(1));
    expect(mocks.createCoreMemoryEntry).toHaveBeenCalledWith({
      category: "preference", text: "新偏好： 先给结论。", sourceRefs: ["ref:1", "ref:2"],
    });
    await screen.findByText(/已新增一条生效的核心记忆/);

    fireEvent.click(screen.getByRole("button", { name: "编辑（替换）…" }));
    expect(screen.getByText("编辑并替换")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("核心记忆内容"), { target: { value: "改过的偏好。" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并替换旧版" }));
    await waitFor(() => expect(mocks.replaceCoreMemoryEntry).toHaveBeenCalledTimes(1));
    expect(mocks.replaceCoreMemoryEntry).toHaveBeenCalledWith({
      supersedesId: "cm_a1", category: "preference", text: "改过的偏好。", sourceRefs: ["owner:form"],
    });
    await screen.findByText(/新版已生效，旧版进入只读历史/);

    fireEvent.click(screen.getByRole("button", { name: "退役…" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(mocks.retireCoreMemoryEntry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认退役" }));
    await waitFor(() => expect(mocks.retireCoreMemoryEntry).toHaveBeenCalledTimes(1));
    expect(mocks.retireCoreMemoryEntry).toHaveBeenCalledWith({ id: "cm_a1" });
    await screen.findByText(/已退役：不再进入对话上下文/);
  });

  it("rejecting a proposal dismisses it through issue→act with an optional note and keeps the active section unchanged", async () => {
    mocks.fetchCoreMemorySnapshot.mockResolvedValue(ok(snapshot()));
    mocks.issueCoreMemoryCapability.mockResolvedValue(ok({
      capabilityId: "cac_2", token: "cac1_reject_token", expiresAt: "2026-12-21T00:02:00.000Z",
      action: "proposal.dismiss", target: { kind: "proposal", id: "cm_p1", revision: "cm1.proposed.1.digest.none" },
    }));
    mocks.actCoreMemoryCapability.mockResolvedValue(ok({
      capabilityId: "cac_2", action: "proposal.dismiss",
      entry: { ...PENDING, status: "rejected", version: 2, decisionNote: "这个约定先不要" },
    }));
    render(view());
    expect(await screen.findByText("周末不催进度。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "驳回…" }));
    fireEvent.change(screen.getByLabelText("驳回备注（可选）"), { target: { value: " 这个约定先不要 " } });
    fireEvent.click(screen.getByRole("button", { name: "确认驳回" }));
    await waitFor(() => expect(mocks.actCoreMemoryCapability).toHaveBeenCalledTimes(1));
    expect(mocks.issueCoreMemoryCapability).toHaveBeenCalledWith({
      action: "proposal.dismiss", targetId: "cm_p1", targetRevision: 1,
    });
    expect(mocks.actCoreMemoryCapability).toHaveBeenCalledWith({
      capabilityToken: "cac1_reject_token", action: "proposal.dismiss", targetId: "cm_p1",
      targetRevision: "cm1.proposed.1.digest.none", note: "这个约定先不要",
    });
    expect(document.body.textContent).not.toContain("cac1_reject_token");
    expect(await screen.findByText(/已驳回：这条提议没有生效/)).toBeTruthy();
  });
});
