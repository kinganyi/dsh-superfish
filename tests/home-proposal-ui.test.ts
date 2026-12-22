// @vitest-environment jsdom
/**
 * Gate1 P1-1b homepage UI evidence: ordinary memory/commitment/reflection proposals keep both
 * owner-session actions. "核对并保存" still prepares the editable draft for the Journal modal
 * (which saves through owner-gated /companion/save), and "忽略" calls the owner-gated persistent
 * dismiss callback. A dismissed proposal is no longer actionable in this message; its prose,
 * sources and copy action stay intact. Setting proposals keep their local collapse path.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/client/companion/Conversation.tsx";
import type { CompanionMessage } from "../src/domain/companion.ts";

afterEach(() => cleanup());

function assistant(proposal: CompanionMessage["proposal"]): CompanionMessage {
  return {
    id: "cm_prop_1",
    threadId: "ct_1",
    role: "assistant",
    createdAt: "2026-12-21T00:00:00.000Z",
    text: "东岸的潮汐航标，等你确认后我会记住。",
    model: "test/one",
    proposal,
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
  render(createElement(Conversation, {
    thread: "ct_1",
    messages: [message],
    pending: "",
    older: false,
    load: async () => {},
    save,
    dismiss,
    apply: async () => true,
    inspect: () => {},
  }));
  return { save, dismiss };
}

describe("Homepage Conversation proposal actions", () => {
  it("offers 核对并保存 for memory/commitment/reflection and passes the stored draft to the owner Journal flow", () => {
    const cases = [
      { proposal: { kind: "memory", text: "潮汐航标在海岸东侧" } as const, dueAt: undefined },
      { proposal: { kind: "commitment", text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z" } as const, dueAt: "2026-12-22T01:00:00.000Z" },
      { proposal: { kind: "reflection", text: "先确认结论，再补充依据" } as const, dueAt: undefined },
    ];
    for (const item of cases) {
      const { save, dismiss } = renderConversation(assistant(item.proposal));
      const confirm = screen.getByRole("button", { name: "核对并保存" });
      const ignore = screen.getByRole("button", { name: "忽略" });
      expect(confirm).toBeTruthy();
      expect(ignore).toBeTruthy();
      fireEvent.click(confirm);
      expect(save).toHaveBeenCalledTimes(1);
      const draft = (save as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(draft).toMatchObject({
        kind: item.proposal.kind,
        text: item.proposal.text,
        messageId: "cm_prop_1",
      });
      if (item.dueAt) expect(draft.dueAt).toBe(item.dueAt);
      expect(dismiss).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("忽略 goes through the owner-auth dismiss callback, hides the card without saving, and offers no reopen/manual-save path", async () => {
    const { save, dismiss } = renderConversation(assistant({ kind: "memory", text: "潮汐航标在海岸东侧" }));
    fireEvent.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith("cm_prop_1"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "核对并保存" })).toBeNull());
    expect(screen.queryByRole("button", { name: "忽略" })).toBeNull();
    expect(screen.queryByRole("button", { name: "查看建议" })).toBeNull();
    expect(screen.queryByRole("button", { name: "存为记录" })).toBeNull();
    expect(screen.getByText("东岸的潮汐航标，等你确认后我会记住。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps the card visible when the owner-auth dismiss fails, so the suggestion is never silently dropped", async () => {
    const dismiss = vi.fn(async () => false);
    const { save } = renderConversation(assistant({ kind: "memory", text: "潮汐航标在海岸东侧" }), { dismiss });
    fireEvent.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith("cm_prop_1"));
    expect(screen.getByRole("button", { name: "核对并保存" })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps setting proposals on their existing confirmation path and only collapses locally", () => {
    const { save, dismiss } = renderConversation(assistant({ kind: "quiet", quiet: true, text: "开启免打扰" }));
    expect(screen.getByRole("button", { name: "确认开启免打扰" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "忽略" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByRole("button", { name: "确认开启免打扰" })).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });
});
