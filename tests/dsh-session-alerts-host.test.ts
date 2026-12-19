import { describe, expect, it, vi } from "vitest";
import {
  DshSessionAlerts,
  createDshSessionAlertsPlugin,
  type DshSessionAlertsPluginHandle,
  type ErrorSessionAlert,
  type SessionAlert,
  type WaitingAnswerSessionAlert,
  type WaitingApprovalSessionAlert,
} from "../src/host/dsh-session-alerts.ts";

type Listener = (...args: unknown[]) => unknown;

interface FakeHostContext {
  on(event: string, listener: Listener, options?: unknown): () => void;
  get(name: string): unknown;
  logger: { warn(...args: unknown[]): void };
}

function createFakeHost(services: Record<string, unknown> = {}) {
  const handlers = new Map<string, Array<{ listener: Listener; options: unknown }>>();
  const calls: Array<{ event: string; options: unknown }> = [];
  const warns: unknown[][] = [];
  const ctx: FakeHostContext = {
    on(event, listener, options) {
      calls.push({ event, options });
      const list = handlers.get(event) ?? [];
      const entry = { listener, options };
      list.push(entry);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(entry);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(name) {
      return services[name];
    },
    logger: {
      warn(...args) {
        warns.push(args);
      },
    },
  };
  const emit = (event: string, ...args: unknown[]): void => {
    for (const entry of [...(handlers.get(event) ?? [])]) entry.listener(...args);
  };
  const listener = (event: string): Listener => {
    const entry = handlers.get(event)?.[0];
    if (!entry) throw new Error(`no listener for ${event}`);
    return entry.listener;
  };
  return { ctx, handlers, calls, warns, emit, listener };
}

interface HumanPass {
  readonly request: unknown;
  readonly signal?: unknown;
  readonly result: unknown;
}

function createFakeHumanSource() {
  const observers = new Set<(pass: HumanPass) => void>();
  return {
    observeHumanQuestions(observer: (pass: HumanPass) => void): () => void {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    pass(request: unknown, result: unknown, signal?: unknown): void {
      const event: HumanPass = { request, ...(signal !== undefined ? { signal } : {}), result };
      for (const observer of [...observers]) observer(event);
    },
    get observerCount(): number {
      return observers.size;
    },
  };
}

function setup(services: Record<string, unknown> = {}, options: { maxTitles?: number } = {}) {
  let now = 10_000;
  const tracker = new DshSessionAlerts({ now: () => now });
  const host = createFakeHost(services);
  const source = createFakeHumanSource();
  const handle: DshSessionAlertsPluginHandle = createDshSessionAlertsPlugin(host.ctx, tracker, {
    humanQuestionSource: source,
    ...(options.maxTitles !== undefined ? { maxTitles: options.maxTitles } : {}),
  });
  return {
    ...host,
    tracker,
    handle,
    source,
    tick(ms = 1) {
      now += ms;
    },
  };
}

function fakeAgent(sessionId: string, cwd = "I:\\work", extraHeader: Record<string, unknown> = {}) {
  return {
    id: sessionId,
    session: { id: sessionId, header: { id: sessionId, cwd, origin: "main", delegationDepth: 0, ...extraHeader } },
  };
}

describe("createDshSessionAlertsPlugin 接线", () => {
  it("注册根 ctx 监听但不注册 user-questions/request waterfall；提问仅经人类放行观察口旁听", () => {
    const { calls, handle } = setup();
    expect(handle.attached).toEqual([
      "session/event",
      "agent/error",
      "approval/request",
      "session/disposed",
      "agent/disposed",
    ]);
    expect(calls).toEqual([
      { event: "session/event", options: { global: true } },
      { event: "agent/error", options: { global: true } },
      { event: "approval/request", options: { prepend: true, global: true } },
      { event: "session/disposed", options: { global: true } },
      { event: "agent/disposed", options: { global: true } },
    ]);
    expect(calls.some((call) => call.event === "user-questions/request")).toBe(false);
  });

  it("session/event(turn/end) 带上 header 元数据与能拿到的标题，子代理默认忽略", () => {
    const projections = {
      stateOf(session: { id?: string }, key: string) {
        return key === "title" && session.id === "s-proj" ? "投影标题" : undefined;
      },
    };
    const host = setup({ sessionProjections: projections });
    const mainSession = {
      id: "s-main",
      header: { id: "s-main", cwd: "I:\\proj", origin: "main", delegationDepth: 0 },
    };
    host.emit("session/event", mainSession, { type: "session/title", data: { title: "修复登录" } });
    host.emit("session/event", mainSession, { type: "assistant/message", data: { text: "不应进入提醒" } });
    host.emit("session/event", mainSession, { type: "turn/end", data: { turn: 3, reason: { kind: "completed" } } });
    const completed = host.tracker.activeItems()[0];
    expect(completed).toMatchObject({
      id: "turn:s-main:3",
      kind: "completed",
      title: "修复登录",
      cwd: "I:\\proj",
      turn: 3,
    });
    expect(host.tracker.activeItems()).toHaveLength(1);

    const projectedSession = {
      id: "s-proj",
      header: { id: "s-proj", cwd: "I:\\proj2", origin: "main", delegationDepth: 0 },
    };
    host.emit("session/event", projectedSession, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "blocked" } },
    });
    expect(host.tracker.getAlert("turn:s-proj:1")).toMatchObject({ kind: "error", title: "投影标题" });

    const subByOrigin = { id: "s-sub-origin", header: { id: "s-sub-origin", origin: "subagent" } };
    const subByDepth = { id: "s-sub-depth", header: { id: "s-sub-depth", origin: "main", delegationDepth: 2 } };
    const subBySide = { id: "s-sub-side", header: { id: "s-sub-side", origin: "side" } };
    for (const [session, turn] of [[subByOrigin, 1], [subByDepth, 1], [subBySide, 1]] as const) {
      host.emit("session/event", session, {
        type: "turn/end",
        data: { turn, reason: { kind: "completed" } },
      });
    }
    expect(host.tracker.activeItems().map((alert) => alert.id)).toEqual(["turn:s-proj:1", "turn:s-main:3"]);
  });

  it("agent/error 归一化后与随后同轮 turn/end error 合并，带标题且不泄露堆栈", () => {
    const projections = {
      stateOf(session: { id?: string }, key: string) {
        return key === "title" && session.id === "s-err" ? "投影标题·错误会话" : undefined;
      },
    };
    const host = setup({ sessionProjections: projections });
    const agent = fakeAgent("s-err", "I:\\err");
    const error = new Error("provider down");
    error.stack = "Error: provider down\n    at secret (C:\\vault-secret\\provider.ts:1:1)";
    host.emit("agent/error", { agent, turn: 5, step: 2, error });
    const first = host.tracker.getAlert("turn:s-err:5") as ErrorSessionAlert;
    expect(first).toMatchObject({
      id: "turn:s-err:5",
      kind: "error",
      title: "投影标题·错误会话",
      cwd: "I:\\err",
      revision: 1,
      error: { message: "provider down", source: "agent-error", step: 2 },
    });
    expect(JSON.stringify(first)).not.toContain("vault-secret");
    expect(JSON.stringify(first)).not.toContain("provider.ts");

    host.tick(5);
    host.emit("session/event", agent.session, {
      type: "turn/end",
      data: { turn: 5, reason: { kind: "error", error: { message: "provider down", code: "UPSTREAM" } } },
    });
    expect(host.tracker.activeItems()).toHaveLength(1);
    const merged = host.tracker.getAlert("turn:s-err:5") as ErrorSessionAlert;
    expect(merged.revision).toBe(2);
    expect(merged.error).toMatchObject({ source: "turn/end", code: "UPSTREAM", step: 2 });
  });
});

describe("waterfall 旁听放行", () => {
  it("通过 humanQuestionSource 仅在放行后观察 user-questions：摘要脱敏、原请求不变、结算后 resolved", async () => {
    const host = setup();
    const request = {
      agent: fakeAgent("s-q", "I:\\q"),
      questions: [{
        id: "q1",
        question: "继续发布吗？",
        detail: "TOP_SECRET_PLAN",
        options: [{ label: "发布", description: "SECRET_DESC" }, { label: "取消" }],
        multiSelect: false,
        intent: { kind: "plan-review", approve: "发布" },
      }],
      wait: { callId: "call-q-1", timed: true },
    };
    const snapshot = JSON.stringify(request);
    const answer = { answers: [{ id: "q1", selected: ["发布"] }] };
    const downstream = Promise.resolve(answer);
    // 未收到 route 的放行通知前，本插件不应凭空产生提醒（静默拦截的提问不会到这里）。
    expect(host.tracker.activeItems()).toHaveLength(0);
    host.source.pass(request, downstream);
    const waiting = host.tracker.activeItems()[0] as WaitingAnswerSessionAlert;
    expect(waiting).toMatchObject({
      kind: "waiting_answer",
      pendingRef: "call-q-1",
      id: "pending:s-q:waiting_answer:call-q-1",
    });
    expect(waiting.questions[0]?.options).toEqual(["发布", "取消"]);
    expect(JSON.stringify(host.tracker.activeItems())).not.toContain("TOP_SECRET_PLAN");
    expect(JSON.stringify(host.tracker.activeItems())).not.toContain("SECRET_DESC");
    expect(JSON.stringify(request)).toBe(snapshot);
    await expect(downstream).resolves.toBe(answer);
    await Promise.resolve();
    expect(host.tracker.getAlert(waiting.id)).toMatchObject({
      status: "resolved",
      resolvedBy: "resolved",
      revision: 2,
    });
    expect(host.tracker.activeItems()).toHaveLength(0);
  });

  it("放行后的下游拒绝与 signal abort 都撤销提醒；非 thenable 结果立即结算", async () => {
    const host = setup();
    const agent = fakeAgent("s-q2", "I:\\q2");

    const failure = new Error("downstream rejected");
    const rejected = Promise.reject(failure);
    const reqReject = { agent, questions: [{ id: "q", question: "会拒绝吗？" }], wait: { callId: "call-q-rej" } };
    host.source.pass(reqReject, rejected);
    const rejectAlert = host.tracker.activeItems().find((alert) => alert.key.endsWith(":call-q-rej"));
    expect(rejectAlert?.kind).toBe("waiting_answer");
    await expect(rejected).rejects.toBe(failure);
    await Promise.resolve();
    expect(host.tracker.getAlert(rejectAlert!.id)?.status).toBe("resolved");

    const controller = new AbortController();
    const never = new Promise<never>(() => {});
    const reqAbort = {
      agent,
      questions: [{ question: "取消后应消失" }],
      wait: { callId: "call-q-abort" },
      signal: controller.signal,
    };
    host.source.pass(reqAbort, never, controller.signal);
    const abortAlert = host.tracker.activeItems().find((alert) => alert.key.endsWith(":call-q-abort"));
    expect(abortAlert?.status).toBe("active");
    controller.abort();
    expect(host.tracker.getAlert(abortAlert!.id)?.status).toBe("resolved");
    expect(host.tracker.activeItems()).toHaveLength(0);

    // 同步结果（非 thenable）在观察时立即结算为 resolved 墓碑
    host.source.pass(
      { agent, wait: { callId: "call-q-sync" }, questions: [{ question: "同步结果" }] },
      { answers: [] },
    );
    expect(host.tracker.getAlert("pending:s-q2:waiting_answer:call-q-sync")).toMatchObject({
      status: "resolved",
      resolvedBy: "resolved",
    });
    expect(host.tracker.activeItems()).toHaveLength(0);
  });

  it("approval/request：先见 waiting_approval、原样返回结果；结算或 abort 后撤销", async () => {
    const host = setup();
    const listener = host.listener("approval/request");
    const agent = fakeAgent("s-a", "I:\\a");
    const controller = new AbortController();
    const request = {
      agent,
      toolName: "bash",
      callId: "call-a-1",
      reason: "需要执行构建命令",
      displayReason: { en: "SECRET_DISPLAY_REASON" },
      signal: controller.signal,
    };
    let duringNext: readonly SessionAlert[] = [];
    const outcome = Promise.resolve("allowed-once");
    const returned = listener(request, () => {
      duringNext = host.tracker.activeItems();
      return outcome;
    });
    expect(returned).toBe(outcome);
    const waiting = duringNext[0] as WaitingApprovalSessionAlert;
    expect(waiting).toMatchObject({
      kind: "waiting_approval",
      toolName: "bash",
      reason: "需要执行构建命令",
      pendingRef: "call-a-1",
      id: "pending:s-a:waiting_approval:call-a-1",
    });
    expect(JSON.stringify(waiting)).not.toContain("SECRET_DISPLAY_REASON");
    await expect(returned).resolves.toBe("allowed-once");
    await Promise.resolve();
    expect(host.tracker.getAlert(waiting.id)?.status).toBe("resolved");

    const controller2 = new AbortController();
    const never = new Promise<never>(() => {});
    const request2 = {
      agent,
      toolName: "write_file",
      callId: "call-a-2",
      reason: "写入文件",
      signal: controller2.signal,
    };
    const returned2 = listener(request2, () => never);
    expect(returned2).toBe(never);
    const waiting2 = host.tracker.activeItems().find((alert) => alert.key.endsWith(":call-a-2"));
    expect(waiting2?.kind).toBe("waiting_approval");
    controller2.abort();
    expect(host.tracker.getAlert(waiting2!.id)?.status).toBe("resolved");
    expect(host.tracker.activeItems()).toHaveLength(0);
  });

  it("pending 只随本请求结算/取消解析：不调用 typertGateway 猜测全局 pending 对账", () => {
    const gateway = { invoke: vi.fn() };
    const host = setup({ typertGateway: gateway });
    const listener = host.listener("approval/request");
    const controller = new AbortController();
    const never = new Promise<never>(() => {});
    listener({
      agent: fakeAgent("s-p", "I:\\p"),
      toolName: "bash",
      callId: "call-p-1",
      signal: controller.signal,
    }, () => never);
    // 其他会话事件不会误撤销等待提醒，也不会触发网关轮询/猜测。
    host.emit("session/event", {
      id: "s-other",
      header: { id: "s-other", cwd: "I:\\other", origin: "main", delegationDepth: 0 },
    }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    expect(host.tracker.activeItems().map((alert) => alert.id)).toEqual([
      "pending:s-p:waiting_approval:call-p-1",
      "turn:s-other:1",
    ]);
    expect(gateway.invoke).not.toHaveBeenCalled();
    controller.abort();
    expect(host.tracker.activeItems().map((alert) => alert.kind)).toEqual(["completed"]);
  });
});

describe("旁听隔离与释放", () => {
  it("tracker 抛错不阻断 turn/end 或人类提问旁听；dispose 幂等解除监听与观察订阅", async () => {
    const host = setup();
    const tracker = host.tracker;
    const session = { id: "s-x", header: { id: "s-x", cwd: "I:\\x", origin: "main", delegationDepth: 0 } };
    const turnSpy = vi.spyOn(tracker, "onTurnEnd").mockImplementation(() => {
      throw new Error("observer boom");
    });
    expect(() => host.emit("session/event", session, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "completed" } },
    })).not.toThrow();
    expect(host.warns.length).toBeGreaterThan(0);
    turnSpy.mockRestore();

    const questionSpy = vi.spyOn(tracker, "onQuestionRequest").mockImplementation(() => {
      throw new Error("observer boom");
    });
    const value = Promise.resolve("still-delivered");
    const request = {
      agent: fakeAgent("s-y", "I:\\y"),
      questions: [{ question: "Q" }],
      wait: { callId: "call-y-1" },
    };
    expect(() => host.source.pass(request, value)).not.toThrow();
    await expect(value).resolves.toBe("still-delivered");
    expect(host.warns.length).toBeGreaterThan(0);
    questionSpy.mockRestore();

    expect(host.handlers.get("session/event")).toHaveLength(1);
    expect([...host.handlers.keys()].includes("user-questions/request")).toBe(false);
    expect(host.source.observerCount).toBe(1);
    host.handle.dispose();
    host.handle.dispose();
    expect(host.handle.attached).toHaveLength(5);
    expect(host.handlers.get("session/event")).toHaveLength(0);
    expect(host.handlers.get("agent/error")).toHaveLength(0);
    expect(host.handlers.get("approval/request")).toHaveLength(0);
    expect(host.handlers.get("session/disposed")).toHaveLength(0);
    expect(host.handlers.get("agent/disposed")).toHaveLength(0);
    expect(host.source.observerCount).toBe(0);
    host.emit("session/event", session, { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } });
    host.source.pass(request, Promise.resolve("late"));
    expect(tracker.activeItems()).toHaveLength(0);
  });

  it("session/disposed 与 agent/disposed 清理该会话提醒（含墓碑）", () => {
    let now = 10_000;
    const tracker = new DshSessionAlerts({ now: () => now });
    const host = createFakeHost();
    const source = createFakeHumanSource();
    const handle = createDshSessionAlertsPlugin(host.ctx, tracker, { humanQuestionSource: source });
    const s1 = { id: "s-1", header: { id: "s-1", cwd: "I:\\1", origin: "main", delegationDepth: 0 } };
    const s2 = { id: "s-2", header: { id: "s-2", cwd: "I:\\2", origin: "main", delegationDepth: 0 } };
    host.emit("session/event", s1, { type: "session/title", data: { title: "会话一" } });
    host.emit("session/event", s1, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    host.emit("session/event", s2, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    const q = tracker.onQuestionRequest({ sessionId: "s-2", callId: "c-tomb", questions: [{ question: "？" }] })!.alert;
    tracker.resolvePending("waiting_answer", q.id);
    expect(tracker.getAlert("turn:s-1:1")?.title).toBe("会话一");
    expect(tracker.size).toBe(3);
    host.emit("session/disposed", { id: "s-1" });
    expect(tracker.getAlert("turn:s-1:1")).toBeUndefined();
    expect(tracker.getAlert("turn:s-2:1")).toBeDefined();
    expect(tracker.getAlert(q.id)).toBeDefined();
    host.emit("agent/disposed", { agent: { id: "s-2" } });
    expect(tracker.size).toBe(0);
    handle.dispose();
  });

  it("titles 缓存有界（maxTitles），超限淘汰最久未用标题", () => {
    const tracker = new DshSessionAlerts();
    const host = createFakeHost();
    const handle = createDshSessionAlertsPlugin(host.ctx, tracker, { maxTitles: 2 });
    for (const id of ["t-1", "t-2", "t-3"]) {
      host.emit(
        "session/event",
        { id, header: { id, cwd: "I:\\t", origin: "main", delegationDepth: 0 } },
        { type: "session/title", data: { title: `标题-${id}` } },
      );
    }
    host.emit(
      "session/event",
      { id: "t-1", header: { id: "t-1", cwd: "I:\\t", origin: "main", delegationDepth: 0 } },
      { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
    );
    expect(tracker.getAlert("turn:t-1:1")?.title).toBeUndefined();
    host.emit(
      "session/event",
      { id: "t-3", header: { id: "t-3", cwd: "I:\\t", origin: "main", delegationDepth: 0 } },
      { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
    );
    expect(tracker.getAlert("turn:t-3:1")?.title).toBe("标题-t-3");
    handle.dispose();
  });
});
