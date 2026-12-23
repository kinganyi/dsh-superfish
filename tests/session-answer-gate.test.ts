/**
 * Phase II P4-A1 — SessionAnswerGate unit tests (the per-request gate on a pass-to-human
 * user-questions/request waterfall observation).
 */
import { describe, expect, it } from "vitest";
import { SessionAnswerGate } from "../src/host/session-answer-gate.ts";
import { summarizeQuestions } from "../src/host/dsh-session-alerts.ts";
import { sessionAnswerQuestionDigest } from "../src/host/session-answer-tickets.ts";

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent: { id: "session-1" },
    callId: "call-1",
    questions: [{ id: "q_1", question: "要发布吗？", options: [{ label: "发布" }, { label: "取消" }], multiSelect: false }],
    ...overrides,
  };
}

function digestOf(req: Record<string, unknown>): string {
  const summary = summarizeQuestions({ sessionId: "session-1", questions: req.questions as never });
  return sessionAnswerQuestionDigest(summary.questions);
}

function offerWithPendingResult(gate: SessionAnswerGate, req: Record<string, unknown> = request()) {
  let resolveOriginal: (value: unknown) => void = () => {};
  const original = new Promise((resolve) => { resolveOriginal = resolve; });
  const offered = gate.offer({ request: req, result: original });
  return { offered: offered as Promise<unknown> | undefined, resolveOriginal, original };
}

const answerInput = (req: Record<string, unknown> = request(), choice = 0) => ({
  sessionId: "session-1",
  pendingRef: "call-1",
  questionDigest: digestOf(req),
  questionId: "q_1",
  choice,
});

describe("SessionAnswerGate — eligible single-question gate", () => {
  it("offers a gate for the eligible shape and the answer resolves it with the exact DSH answer payload", async () => {
    const gate = new SessionAnswerGate();
    const { offered } = offerWithPendingResult(gate);
    expect(offered).toBeInstanceOf(Promise);
    expect(gate.size).toBe(1);
    expect(gate.answer(answerInput())).toEqual({ ok: true, questionId: "q_1", label: "发布" });
    await expect(offered).resolves.toEqual({ answers: [{ id: "q_1", selected: ["发布"] }] });
    expect(gate.size).toBe(0);
    expect(gate.receipts).toHaveLength(1);
    expect(gate.receipts[0]).toMatchObject({ choice: 0, label: "发布", questionId: "q_1" });
  });

  it("a second answer after settlement is NO_PENDING_REQUEST: the original promise resolves exactly once", async () => {
    const gate = new SessionAnswerGate();
    const { offered } = offerWithPendingResult(gate);
    expect(gate.answer(answerInput()).ok).toBe(true);
    await expect(offered).resolves.toEqual({ answers: [{ id: "q_1", selected: ["发布"] }] });
    expect(gate.answer(answerInput())).toEqual({ ok: false, code: "NO_PENDING_REQUEST" });
    expect(gate.receipts).toHaveLength(1);
  });

  it("wrong digest or wrong pendingRef or wrong questionId never answers", async () => {
    const gate = new SessionAnswerGate();
    const { offered } = offerWithPendingResult(gate);
    expect(gate.answer({ ...answerInput(), questionDigest: "0".repeat(64) })).toEqual({ ok: false, code: "NO_PENDING_REQUEST" });
    expect(gate.answer({ ...answerInput(), pendingRef: "other" })).toEqual({ ok: false, code: "NO_PENDING_REQUEST" });
    expect(gate.answer({ ...answerInput(), questionId: "q_x" })).toEqual({ ok: false, code: "NO_PENDING_REQUEST" });
    expect(gate.size).toBe(1);
    expect(gate.answer(answerInput()).ok).toBe(true);
    await offered;
  });

  it("an out-of-range choice is CHOICE_INVALID and leaves the gate open for the valid choice", async () => {
    const gate = new SessionAnswerGate();
    const { offered } = offerWithPendingResult(gate);
    expect(gate.answer(answerInput(request(), 2))).toEqual({ ok: false, code: "CHOICE_INVALID" });
    expect(gate.answer(answerInput(request(), -1))).toEqual({ ok: false, code: "CHOICE_INVALID" });
    expect(gate.size).toBe(1);
    expect(gate.answer(answerInput(request(), 1))).toEqual({ ok: true, questionId: "q_1", label: "取消" });
    await expect(offered).resolves.toEqual({ answers: [{ id: "q_1", selected: ["取消"] }] });
  });

  it("the original human promise can still settle the race (and clears the gate)", async () => {
    const gate = new SessionAnswerGate();
    const { offered, resolveOriginal } = offerWithPendingResult(gate);
    expect(gate.size).toBe(1);
    resolveOriginal({ answers: [{ id: "q_1", selected: ["取消"] }] });
    await expect(offered).resolves.toEqual({ answers: [{ id: "q_1", selected: ["取消"] }] });
    await new Promise((r) => setTimeout(r, 0));
    expect(gate.size).toBe(0);
  });

  it("abort signal removes the pending gate; later answer is NO_PENDING_REQUEST", async () => {
    const gate = new SessionAnswerGate();
    const controller = new AbortController();
    const original = new Promise(() => {});
    gate.offer({ request: request(), result: original, signal: controller.signal });
    expect(gate.size).toBe(1);
    controller.abort();
    expect(gate.size).toBe(0);
    expect(gate.answer(answerInput())).toEqual({ ok: false, code: "NO_PENDING_REQUEST" });
  });
});

describe("SessionAnswerGate — rejects every ineligible shape (returns undefined, zero state)", () => {
  it("multi-question, multi-select, 0/1/13 options, truncated/missing id, missing pendingRef and non-promise result all bypass", () => {
    const shapes: Array<Record<string, unknown>> = [
      request({ questions: [{ id: "q_1", question: "x", options: ["a", "b"], multiSelect: false }, { id: "q_2", question: "y", options: ["a", "b"], multiSelect: false }] }),
      request({ questions: [{ id: "q_1", question: "x", options: ["a", "b"], multiSelect: true }] }),
      request({ questions: [{ id: "q_1", question: "x", options: [], multiSelect: false }] }),
      request({ questions: [{ id: "q_1", question: "x", options: ["a"], multiSelect: false }] }),
      request({ questions: [{ id: "q_1", question: "x", options: Array.from({ length: 13 }, (_, i) => `o${i}`), multiSelect: false }] }),
      request({ questions: [{ id: "", question: "x", options: ["a", "b"], multiSelect: false }] }),
      request({ callId: undefined }),
      request({ questions: [{ id: "q_1", question: "题".repeat(500), options: ["a", "b"], multiSelect: false }] }),
    ];
    for (const [shapeIndex, shape] of shapes.entries()) {
      const gate = new SessionAnswerGate();
      const offered = gate.offer({ request: shape, result: new Promise(() => {}) });
      expect(offered, `shape ${shapeIndex}`).toBeUndefined();
      expect(gate.size).toBe(0);
    }
    const gate = new SessionAnswerGate();
    expect(gate.offer({ request: request(), result: { answers: [] } })).toBeUndefined();
    expect(gate.size).toBe(0);
  });

  it("a pass without a host session id is not gated", () => {
    const gate = new SessionAnswerGate();
    expect(gate.offer({ request: request({ agent: {} }), result: new Promise(() => {}) })).toBeUndefined();
    expect(gate.size).toBe(0);
  });

  it("clear removes every pending gate", () => {
    const gate = new SessionAnswerGate();
    gate.offer({ request: request(), result: new Promise(() => {}) });
    expect(gate.size).toBe(1);
    gate.clear();
    expect(gate.size).toBe(0);
    expect(gate.receipts).toHaveLength(0);
  });
});
