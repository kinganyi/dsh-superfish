import { describe, expect, it, vi } from "vitest";
import {
  installQuestionWaterfall,
  type HumanQuestionPassObservation,
} from "../src/host/question-waterfall.ts";

type WaterfallListener = (request: unknown, next: unknown) => Promise<unknown>;

/** 只提供 question-waterfall 在「非路由」分支实际读到的引擎方法。 */
function installStub(engine: Record<string, unknown>) {
  let captured: WaterfallListener | undefined;
  const controller = installQuestionWaterfall({
    ctx: {
      on(event: string, listener: (...args: unknown[]) => unknown) {
        if (event === "user-questions/request") captured = listener as unknown as WaterfallListener;
        return () => {};
      },
    },
    engine: engine as never,
  });
  if (!captured) throw new Error("question-waterfall did not register user-questions/request");
  const observations: HumanQuestionPassObservation[] = [];
  const off = controller.observeHumanQuestions((observation) => observations.push(observation));
  return { listener: captured, observations, off, controller };
}

describe("question-waterfall 人类放行观察口（R-01）", () => {
  it("approval/plan-review 硬放行调用 next() 后通知观察者，原样返回下游结果", async () => {
    const stub = installStub({});
    const answer = Promise.resolve({ answers: [{ id: "q_a", selected: ["同意"] }] });
    const next = vi.fn(() => answer);
    const request = {
      agent: { id: "s-carve" },
      questions: [{ id: "q_a", question: "允许执行吗？", intent: { kind: "approval" } }],
    };
    const returned = await stub.listener(request, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(returned).toEqual({ answers: [{ id: "q_a", selected: ["同意"] }] });
    expect(stub.observations).toHaveLength(1);
    expect(stub.observations[0]).toMatchObject({ request, result: answer });
    stub.off();
    stub.controller.dispose();
  });

  it("偏好记忆自动答复不会调用 next()，观察者不会误报等待人类回答", async () => {
    const stub = installStub({
      getSetting: () => ({ ok: true, data: { enabled: true } }),
      searchFederated: () => ({
        ok: true,
        data: { hits: [{ source: "memory", scopeLabel: "项目 · 偏好", title: "回复语言", snippet: "始终用中文" }] },
      }),
    });
    const next = vi.fn(async () => ({ answeredBy: "human" }));
    const returned = await stub.listener(
      { questions: [{ id: "q_pref", question: "回复语言偏好是什么" }] },
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(returned).toEqual({
      answers: [{ id: "q_pref", selected: [], custom: "【已有偏好或规则摘录，非本次用户授权】回复语言：始终用中文" }],
    });
    expect(stub.observations).toHaveLength(0);
    stub.controller.dispose();
  });

  it("next() 同步抛错时不通知观察者且原样抛出，不制造假提醒", async () => {
    const stub = installStub({});
    const failure = new Error("downstream boom");
    await expect(stub.listener(
      {
        agent: { id: "s-throw" },
        questions: [{ id: "q_t", question: "会抛错吗？", intent: { kind: "approval" } }],
      },
      () => {
        throw failure;
      },
    )).rejects.toBe(failure);
    expect(stub.observations).toHaveLength(0);
    stub.controller.dispose();
  });

  it("观察者抛错不影响向人类放行；退订后不再收到通知", async () => {
    const stub = installStub({});
    const offBad = stub.controller.observeHumanQuestions(() => {
      throw new Error("observer boom");
    });
    const result = { answers: [] };
    const request = {
      agent: { id: "s-obs" },
      questions: [{ id: "q_o", question: "会通知吗？", intent: { kind: "plan-review" } }],
    };
    await expect(stub.listener(request, async () => result)).resolves.toBe(result);
    expect(stub.observations).toHaveLength(1);
    offBad();
    stub.off();
    await stub.listener(request, async () => result);
    expect(stub.observations).toHaveLength(1);
    stub.controller.dispose();
  });
});
