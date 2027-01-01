// @vitest-environment jsdom
/**
 * Phase 3 (contract 05 #3, owner IN-2026-12-31-001):
 * FunctionWorkshop is the ONLY function revision workbench. This dedicated suite mounts it
 * directly (controlled mode) and walks all five capabilities:
 *   1) step editing enters local draft state
 *   2) tests / evidence area opens and triggers real callbacks
 *   3) rollback requires an explicit confirmation + real callback
 *   4) publish goes through the strict human gate, never silently publishes
 *   5) AI draft only calls the backend after an explicit user click
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FunctionWorkshop } from "../src/client/components/partners/FunctionWorkshop.tsx";
import {
  INITIAL_FUNCTIONS,
  INITIAL_PARTNERS,
  draftFromFunction,
  type FunctionDef,
  type FunctionDraftState,
  type FunctionRevisionInfo,
} from "../src/client/components/partners/model.ts";
import type { PartnerDef } from "../src/client/components/partners/model.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

function makeFunction(): FunctionDef {
  const base = INITIAL_FUNCTIONS.find((fn) => fn.id === "fn-experience-design") ?? INITIAL_FUNCTIONS[0]!;
  const revisions: FunctionRevisionInfo[] = [
    {
      revisionId: "rev-4",
      revision: 4,
      status: "draft",
      publishedAt: null,
      whyChange: "当前草稿",
      isCurrentLive: false,
      canRollback: false,
    },
    {
      revisionId: "rev-3",
      revision: 3,
      status: "published",
      publishedAt: "2026-12-20T10:00:00Z",
      whyChange: "当前线上版",
      isCurrentLive: true,
      canRollback: false,
    },
    {
      revisionId: "rev-2",
      revision: 2,
      status: "superseded",
      publishedAt: "2026-12-10T10:00:00Z",
      whyChange: "上一版线上",
      isCurrentLive: false,
      canRollback: true,
    },
  ];
  return { ...base, publishedVersion: 3, draftVersion: 4, revisions };
}

function makeOtherFunction(): FunctionDef {
  return {
    ...makeFunction(),
    id: "fn-other",
    partnerId: "designer",
    name: "辅助视觉职能",
    status: "published",
    publishedVersion: 1,
    draftVersion: 1,
    revisions: [],
  };
}

function makePartner(): PartnerDef {
  return INITIAL_PARTNERS.find((p) => p.id === "designer") ?? INITIAL_PARTNERS[0]!;
}

interface HarnessCallbacks {
  onPublishApproved: ReturnType<typeof vi.fn>;
  onRollback: ReturnType<typeof vi.fn>;
  onRecordOutcome: ReturnType<typeof vi.fn>;
  onAddCase: ReturnType<typeof vi.fn>;
  onDraftAi: ReturnType<typeof vi.fn>;
  onMergeFunctions: ReturnType<typeof vi.fn>;
}

function Harness(props: { callbacks: HarnessCallbacks; onDraftChangeSpy?: (next: FunctionDraftState) => void }) {
  const func = makeFunction();
  const other = makeOtherFunction();
  const [draft, setDraft] = useState<FunctionDraftState>(() => draftFromFunction(func));
  const [saved, setSaved] = useState<FunctionDraftState>(() => draftFromFunction(func));
  const [notice, setNotice] = useState("");
  const cb = props.callbacks;
  return (
    <div>
      <div data-testid="harness-notice">{notice}</div>
      <FunctionWorkshop
        partner={makePartner()}
        func={func}
        onBack={vi.fn()}
        onPublishApproved={cb.onPublishApproved}
        draft={draft}
        savedDraft={saved}
        publishedSnapshot={func.publishedSnapshot ?? null}
        allFunctions={[func, other]}
        onDraftChange={(next) => {
          props.onDraftChangeSpy?.(next);
          setDraft(next);
        }}
        onSaveDraft={async (next) => {
          setSaved(next);
        }}
        onRollback={cb.onRollback}
        onRecordOutcome={cb.onRecordOutcome}
        onAddCase={cb.onAddCase}
        onDraftAi={cb.onDraftAi}
        onMergeFunctions={cb.onMergeFunctions}
        onReceipt={(message) => setNotice(message)}
      />
    </div>
  );
}

function makeCallbacks(): HarnessCallbacks {
  return {
    onPublishApproved: vi.fn(async () => undefined),
    onRollback: vi.fn(async () => undefined),
    onRecordOutcome: vi.fn(async () => undefined),
    onAddCase: vi.fn(async () => undefined),
    onDraftAi: vi.fn(async () => ({ taskId: "task-1", status: "done", result: { revisionId: "rev-5" } })),
    onMergeFunctions: vi.fn(async () => undefined),
  };
}

describe("Phase 3 · FunctionWorkshop 5 capabilities (unique revision workbench)", () => {
  it("1) step editing updates the local draft, add/reorder controls are real", () => {
    const callbacks = makeCallbacks();
    const spy = vi.fn();
    render(<Harness callbacks={callbacks} onDraftChangeSpy={spy} />);
    expect(screen.getByTestId("revision-workshop")).toBeTruthy();
    expect(screen.getByTestId("steps-rail")).toBeTruthy();
    const firstStepName = screen.getByTestId("step-title-0").textContent ?? "";
    const input = screen.getByTestId("step-name-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "本地草稿新步骤名" } });
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("本地草稿新步骤名");
    expect(screen.getByTestId("step-title-0").textContent).toBe("本地草稿新步骤名");
    expect(spy).toHaveBeenCalled();
    const last = spy.mock.calls[spy.mock.calls.length - 1]![0] as FunctionDraftState;
    expect(last.steps[0]!.name).toBe("本地草稿新步骤名");
    expect(firstStepName).not.toBe("本地草稿新步骤名");
    // add step creates a new step in the draft state.
    const before = (screen.getAllByTestId(/^step-row-/)).length;
    fireEvent.click(screen.getByTestId("step-add"));
    expect((screen.getAllByTestId(/^step-row-/)).length).toBe(before + 1);
    // remove is undoable (explicit remove + undo controls).
    fireEvent.click(screen.getByTestId("step-remove-0"));
    expect(screen.getByTestId("undo-bar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("undo-remove-btn"));
    expect((screen.getAllByTestId(/^step-row-/)).length).toBe(before + 1);
    // No network side effect from pure editing.
    expect(callbacks.onPublishApproved).not.toHaveBeenCalled();
    expect(callbacks.onDraftAi).not.toHaveBeenCalled();
  });

  it("2) tests & evidence area opens, records outcome/case via explicit user actions only", async () => {
    const callbacks = makeCallbacks();
    render(<Harness callbacks={callbacks} />);
    expect(callbacks.onRecordOutcome).not.toHaveBeenCalled();
    expect(callbacks.onAddCase).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("main-tab-tests"));
    expect(screen.getByTestId("honest-line").textContent).toContain("手动登记");
    expect(screen.getByTestId("open-evidence-btn")).toBeTruthy();
    expect(screen.getByTestId("right-tab-tests")).toBeTruthy();

    // Evidence panel expands and shows the real records/signoff tabs.
    fireEvent.click(screen.getByTestId("open-evidence-btn"));
    await waitFor(() => expect(screen.getByTestId("evidence-records")).toBeTruthy());
    expect(screen.getByTestId("evidence-column")).toBeTruthy();
    expect(screen.getAllByText(/签署留痕/).length).toBeGreaterThan(0);

    // Record an outcome only after submitting the form.
    fireEvent.click(screen.getByTestId("submit-test-btn"));
    await screen.findByTestId("outcome-form");
    expect(callbacks.onRecordOutcome).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("outcome-success"));
    fireEvent.change(screen.getByTestId("outcome-note-input"), { target: { value: "这次样本记录良好" } });
    fireEvent.click(screen.getByTestId("outcome-submit-btn"));
    await waitFor(() => expect(callbacks.onRecordOutcome).toHaveBeenCalledTimes(1));
    expect(callbacks.onRecordOutcome.mock.calls[0]![0]).toMatchObject({ success: true, note: "这次样本记录良好" });

    // Add a test case only after submitting the form.
    fireEvent.click(screen.getByTestId("add-case-btn"));
    await screen.findByTestId("add-case-form");
    expect(callbacks.onAddCase).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("case-title-input"), { target: { value: "新反例" } });
    fireEvent.change(screen.getByTestId("case-expected-input"), { target: { value: "期望表现" } });
    fireEvent.click(screen.getByTestId("case-submit-btn"));
    await waitFor(() => expect(callbacks.onAddCase).toHaveBeenCalledTimes(1));
    expect(callbacks.onAddCase.mock.calls[0]![0]).toMatchObject({ title: "新反例", expectedBehavior: "期望表现" });
  });

  it("3) rollback requires explicit confirmation and a reason; never fires on first click", async () => {
    const callbacks = makeCallbacks();
    render(<Harness callbacks={callbacks} />);
    fireEvent.click(screen.getByTestId("main-tab-tests"));
    const rollback = await screen.findByTestId("rollback-btn");
    expect(callbacks.onRollback).not.toHaveBeenCalled();
    fireEvent.click(rollback);
    expect(screen.getByTestId("rollback-strip")).toBeTruthy();
    expect(callbacks.onRollback).not.toHaveBeenCalled();
    // Clearing the required reason keeps confirm disabled.
    fireEvent.change(screen.getByTestId("rollback-reason-input"), { target: { value: "" } });
    expect((screen.getByTestId("rollback-confirm") as HTMLButtonElement).disabled).toBe(true);
    expect(callbacks.onRollback).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("rollback-reason-input"), { target: { value: "线上回退稳定版" } });
    fireEvent.click(screen.getByTestId("rollback-confirm"));
    await waitFor(() => expect(callbacks.onRollback).toHaveBeenCalledTimes(1));
    expect(callbacks.onRollback).toHaveBeenCalledWith("rev-2", "线上回退稳定版");
  });

  it("4) publish requires the human gate click; merge opens a dialog and waits for explicit confirm", async () => {
    const callbacks = makeCallbacks();
    render(<Harness callbacks={callbacks} />);
    expect(callbacks.onPublishApproved).not.toHaveBeenCalled();
    const publishBtn = screen.getByTestId("submit-publish-btn");
    fireEvent.click(publishBtn);
    const gate = await screen.findByTestId("publish-gate");
    expect(gate.textContent).toContain("确认");
    expect(callbacks.onPublishApproved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("gate-edit-more"));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
    expect(callbacks.onPublishApproved).not.toHaveBeenCalled();
    // Open again and explicitly approve.
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(callbacks.onPublishApproved).toHaveBeenCalledTimes(1));
    const approval = callbacks.onPublishApproved.mock.calls[0]![0] as { functionId: string; draft?: FunctionDraftState };
    expect(approval.functionId).toBe("fn-experience-design");
    expect(approval.draft).toBeTruthy();

    // Merge: opens a single-layer dialog; no merge call until explicit confirm.
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    await screen.findByTestId("draft-pane-merge");
    expect(callbacks.onMergeFunctions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("merge-candidate-fn-other"));
    fireEvent.change(screen.getByTestId("merge-why-input"), { target: { value: "合并重复职能" } });
    expect(callbacks.onMergeFunctions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("merge-confirm-btn"));
    await waitFor(() => expect(callbacks.onMergeFunctions).toHaveBeenCalledTimes(1));
    expect(callbacks.onMergeFunctions.mock.calls[0]!.slice(0, 2)).toEqual([["fn-other"], "合并重复职能"]);
    expect(callbacks.onPublishApproved).toHaveBeenCalledTimes(1);
  });

  it("5) AI draft calls the backend only after explicit user click and never auto-publishes", async () => {
    const callbacks = makeCallbacks();
    render(<Harness callbacks={callbacks} />);
    expect(callbacks.onDraftAi).not.toHaveBeenCalled();
    expect(callbacks.onPublishApproved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-pane-ai");
    expect(callbacks.onDraftAi).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "补强暖色约束" } });
    expect(callbacks.onDraftAi).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    await waitFor(() => expect(callbacks.onDraftAi).toHaveBeenCalledTimes(1));
    expect(callbacks.onDraftAi).toHaveBeenCalledWith({ proposalKind: "improve", whyChange: "补强暖色约束" });
    await screen.findByTestId("ai-proposal-card");
    expect(screen.getByTestId("ai-proposal-disclaimer").textContent).toContain("真实后台任务");
    // AI proposal stays review-only: no publish was triggered by the AI flow.
    expect(callbacks.onPublishApproved).not.toHaveBeenCalled();
  });

  it("no fake success: publish failure from backend stays visible and is not reported as published", async () => {
    const callbacks = makeCallbacks();
    callbacks.onPublishApproved.mockRejectedValueOnce(new Error("发布接口拒绝：验收标准未签核"));
    render(<Harness callbacks={callbacks} />);
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(screen.getByTestId("publish-error")).toBeTruthy());
    expect(screen.getByTestId("publish-error-message").textContent).toContain("发布接口拒绝");
    expect(screen.queryByTestId("workshop-feedback")?.textContent ?? "").not.toContain("已发布");
  });
});
