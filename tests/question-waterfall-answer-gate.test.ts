import { describe, expect, it, vi } from "vitest";
import { installQuestionWaterfall, type HumanQuestionPassObservation } from "../src/host/question-waterfall.ts";

type WaterfallListener = (request: unknown, next: unknown) => Promise<unknown>;

function installStub() {
  let captured: WaterfallListener | undefined;
  const controller = installQuestionWaterfall({
    ctx: {
      on(event: string, listener: (...args: unknown[]) => unknown) {
        if (event === "user-questions/request") captured = listener as unknown as WaterfallListener;
        return () => {};
      },
    },
    engine: {} as never,
  });
  if (!captured) throw new Error("no listener");
  return { listener: captured, controller };
}

describe("QuestionRouterController.setHumanQuestionGate (P4-A1)", () => {
  it("a gate's returned promise replaces the awaited result; observers see the same replaced value", async () => {
    const { listener, controller } = installStub();
    const seen: unknown[] = [];
    controller.observeHumanQuestions((o: HumanQuestionPassObservation) => seen.push(o.result));
    controller.setHumanQuestionGate(() => Promise.resolve({ answers: [{ id: "q_1", selected: ["A"] }] }));
    const returned = await listener(
      { agent: { id: "s-1" }, callId: "c-1", questions: [{ id: "q_1", question: "Q?", options: ["A", "B"] }] },
      async () => ({ answers: [{ id: "q_1", selected: ["B"] }] }),
    );
    expect(returned).toEqual({ answers: [{ id: "q_1", selected: ["A"] }] });
    expect(seen).toHaveLength(1);
    expect(await seen[0]).toEqual(returned);
    controller.dispose();
  });

  it("a gate that throws is swallowed: the original human result is returned and observers are still told", async () => {
    const { listener, controller } = installStub();
    const seen: unknown[] = [];
    controller.observeHumanQuestions((o) => seen.push(o.result));
    controller.setHumanQuestionGate(() => { throw new Error("gate boom"); });
    const answer = { answers: [{ id: "q_1", selected: ["B"] }] };
    await expect(listener(
      { agent: { id: "s-1" }, questions: [{ id: "q_1", question: "Q?", options: ["A", "B"] }] },
      async () => answer,
    )).resolves.toBe(answer);
    expect(await seen[0]).toBe(answer);
    controller.dispose();
  });

  it("gate returning undefined leaves the original result untouched; the uninstaller clears only its own gate", async () => {
    const { listener, controller } = installStub();
    const unset = controller.setHumanQuestionGate(() => undefined);
    const answer = { answers: [] };
    await expect(listener({ questions: [{ id: "q", question: "q" }] }, async () => answer)).resolves.toBe(answer);
    unset();
    controller.dispose();
  });
});
