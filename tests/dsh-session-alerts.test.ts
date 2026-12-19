import { describe, expect, it } from "vitest";
import {
  DSH_SESSION_ALERT_LIMITS,
  DshSessionAlerts,
  SESSION_ALERT_PRIORITY,
  pendingAlertKey,
  type ApprovalRequestInput,
  type ErrorSessionAlert,
  type SessionAlert,
  type TurnEndInput,
  type UserQuestionRequestInput,
  type WaitingAnswerSessionAlert,
  type WaitingApprovalSessionAlert,
} from "../src/host/dsh-session-alerts.ts";

function createClock(start = 1_000): {
  store: DshSessionAlerts;
  at: () => number;
  tick: (ms?: number) => void;
} {
  let current = start;
  return {
    store: new DshSessionAlerts({ now: () => current }),
    at: () => current,
    tick(ms = 1) {
      current += ms;
    },
  };
}

describe("turn/end 归一化", () => {
  it("completed 只建立一条稳定终态，重复 turn 不新增、不涨 revision", () => {
    const { store, tick } = createClock(1_000);
    const first = store.onTurnEnd({
      sessionId: "s-1",
      turn: 1,
      title: "主会话",
      cwd: "I:\\proj",
      origin: "main",
      reason: { kind: "completed" },
    });
    expect(first?.action).toBe("created");
    const alert = first!.alert;
    expect(alert.kind).toBe("completed");
    expect(alert.id).toBe("turn:s-1:1");
    expect(alert.status).toBe("active");
    expect(alert.revision).toBe(1);
    expect(alert.priority).toBe(SESSION_ALERT_PRIORITY.completed);
    expect(alert.title).toBe("主会话");
    expect(alert.cwd).toBe("[路径已隐藏]");
    expect(alert.createdAt).toBe(1_000);
    expect(Object.isFrozen(alert)).toBe(true);

    tick();
    const duplicate = store.onTurnEnd({ sessionId: "s-1", turn: 1, reason: { kind: "completed" } });
    expect(duplicate?.action).toBe("unchanged");
    expect(duplicate?.alert).toBe(alert);
    expect(duplicate?.alert.revision).toBe(1);
    expect(store.listActive()).toHaveLength(1);

    tick();
    const nextTurn = store.onTurnEnd({ sessionId: "s-1", turn: 2, reason: { kind: "completed" } });
    expect(nextTurn?.action).toBe("created");
    expect(nextTurn?.alert.id).toBe("turn:s-1:2");
    expect(nextTurn?.alert.revision).toBe(1);
    expect(store.listActive()).toHaveLength(2);
  });

  it("aborted 任意 reason 与 interrupted 都归一化为 interrupted", () => {
    const { store } = createClock();
    const circular: Record<string, unknown> = { kind: "weird" };
    circular.self = circular;
    const reasons: unknown[] = [
      { kind: "aborted", reason: { kind: "user" } },
      { kind: "aborted", reason: "timeout" },
      { kind: "aborted", reason: undefined },
      { kind: "aborted", reason: circular },
      { kind: "aborted" },
      { kind: "interrupted" },
    ];
    reasons.forEach((reason, index) => {
      const change = store.onTurnEnd({
        sessionId: "s-abort",
        turn: index + 1,
        reason: reason as TurnEndInput["reason"],
      });
      expect(change?.action).toBe("created");
      expect(change?.alert.kind).toBe("interrupted");
      expect(change?.alert.priority).toBe(SESSION_ALERT_PRIORITY.interrupted);
    });
    expect(store.listActive()).toHaveLength(reasons.length);
    expect(store.listActive().every((alert) => alert.kind === "interrupted")).toBe(true);
  });

  it("error/blocked/max-tokens 统一为 error，同时保留 code 与摘要", () => {
    const { store } = createClock();
    const turnError = store.onTurnEnd({
      sessionId: "s-err",
      turn: 1,
      reason: { kind: "error", error: { message: "上游 503", code: "UPSTREAM" } },
    });
    expect(turnError?.alert.kind).toBe("error");
    const e1 = turnError!.alert as ErrorSessionAlert;
    expect(e1.priority).toBe(SESSION_ALERT_PRIORITY.error);
    expect(e1.error).toEqual({
      message: "上游 503",
      code: "UPSTREAM",
      source: "turn/end",
      truncated: false,
    });

    const blocked = store.onTurnEnd({ sessionId: "s-err", turn: 2, reason: { kind: "blocked" } });
    const e2 = blocked!.alert as ErrorSessionAlert;
    expect(e2.kind).toBe("error");
    expect(e2.error.code).toBe("BLOCKED");
    expect(e2.error.message).toBe("本轮被阻止");
    expect(e2.error.source).toBe("turn/end");

    const maxTokens = store.onTurnEnd({ sessionId: "s-err", turn: 3, reason: { kind: "max-tokens" } });
    const e3 = maxTokens!.alert as ErrorSessionAlert;
    expect(e3.kind).toBe("error");
    expect(e3.error.code).toBe("MAX_TOKENS");
    expect(e3.error.message.length).toBeGreaterThan(0);
    expect(e3.priority).toBe(SESSION_ALERT_PRIORITY.error);
  });

  it("forked、idle 与未知 reason 忽略，不报成功", () => {
    const { store } = createClock();
    const reasons = [{ kind: "forked" }, { kind: "idle" }, { kind: "something-new" }];
    reasons.forEach((reason, index) => {
      const change = store.onTurnEnd({ sessionId: "s-ignore", turn: index + 1, reason });
      expect(change).toBeUndefined();
      expect(store.getAlert(`turn:s-ignore:${index + 1}`)).toBeUndefined();
    });
    expect(store.listActive()).toEqual([]);
  });

  it("子代理事件默认忽略，includeSubagents 才接收", () => {
    const { store } = createClock();
    expect(
      store.onTurnEnd({ sessionId: "sub-1", turn: 1, origin: "subagent", reason: { kind: "completed" } }),
    ).toBeUndefined();
    expect(
      store.onTurnEnd({ sessionId: "sub-2", turn: 1, delegationDepth: 1, reason: { kind: "completed" } }),
    ).toBeUndefined();
    expect(
      store.onError({ sessionId: "sub-3", turn: 1, step: 1, error: new Error("x"), origin: "subagent" }),
    ).toBeUndefined();
    expect(
      store.onQuestionRequest({ sessionId: "sub-4", origin: "subagent", questions: [{ question: "Q" }] }),
    ).toBeUndefined();
    expect(
      store.onApprovalRequest({ sessionId: "sub-5", delegationDepth: 1, toolName: "bash" }),
    ).toBeUndefined();
    expect(store.listActive()).toHaveLength(0);

    const main = store.onTurnEnd({
      sessionId: "main-1",
      turn: 1,
      origin: "main",
      delegationDepth: 0,
      reason: { kind: "completed" },
    });
    expect(main?.alert.kind).toBe("completed");

    const optIn = new DshSessionAlerts({ includeSubagents: true, now: () => 1 });
    expect(
      optIn.onTurnEnd({ sessionId: "sub-1", turn: 1, origin: "subagent", reason: { kind: "completed" } })?.alert.kind,
    ).toBe("completed");
  });
});

describe("错误兜底与 turn/end 去重", () => {
  it("onError 与随后 turn/end error 同轮合并：稳定 id、revision 升级、只提醒一次", () => {
    const { store, tick } = createClock(2_000);
    const fallback = store.onError({
      sessionId: "s-fallback",
      turn: 4,
      step: 2,
      title: "长任务",
      error: new Error("provider down"),
    });
    expect(fallback?.action).toBe("created");
    const first = fallback!.alert as ErrorSessionAlert;
    expect(first.kind).toBe("error");
    expect(first.id).toBe("turn:s-fallback:4");
    expect(first.error).toMatchObject({ message: "provider down", source: "agent-error", step: 2, truncated: false });
    expect(first.revision).toBe(1);

    tick(20);
    const same = store.onError({ sessionId: "s-fallback", turn: 4, step: 2, error: "provider down" });
    expect(same?.action).toBe("unchanged");
    expect(same?.alert.revision).toBe(1);

    tick(20);
    const confirmed = store.onTurnEnd({
      sessionId: "s-fallback",
      turn: 4,
      reason: { kind: "error", error: { message: "provider down", code: "UPSTREAM" } },
    });
    expect(confirmed?.action).toBe("updated");
    const merged = confirmed!.alert as ErrorSessionAlert;
    expect(merged.id).toBe(first.id);
    expect(merged.createdAt).toBe(first.createdAt);
    expect(merged.revision).toBe(2);
    expect(merged.updatedAt).toBe(2_040);
    expect(merged.error).toEqual({
      message: "provider down",
      code: "UPSTREAM",
      step: 2,
      source: "turn/end",
      truncated: false,
    });
    expect(merged.title).toBe("长任务");
    expect(store.listActive()).toHaveLength(1);

    tick(20);
    const replay = store.onTurnEnd({
      sessionId: "s-fallback",
      turn: 4,
      reason: { kind: "error", error: { message: "provider down", code: "UPSTREAM" } },
    });
    expect(replay?.action).toBe("unchanged");
    expect(replay?.alert.revision).toBe(2);
    expect(store.listActive()).toHaveLength(1);
  });

  it("turn/end error 先到时不让 onError 覆盖", () => {
    const { store, tick } = createClock();
    const end = store.onTurnEnd({
      sessionId: "s-order",
      turn: 1,
      reason: { kind: "error", error: { message: "真实错误" } },
    });
    tick();
    const late = store.onError({ sessionId: "s-order", turn: 1, step: 3, error: "兜底补报" });
    expect(late?.action).toBe("unchanged");
    expect(late?.alert).toBe(end?.alert);
    expect(late?.alert.revision).toBe(1);
    expect(store.listActive()).toHaveLength(1);
  });

  it("onError 之后的权威 turn/end 改判仍复用同一条提醒", () => {
    const { store, tick } = createClock();
    const fallback = store.onError({ sessionId: "s-reclass", turn: 2, step: 1, error: "socket reset" });
    tick();
    const aborted = store.onTurnEnd({
      sessionId: "s-reclass",
      turn: 2,
      reason: { kind: "aborted", reason: { kind: "user" } },
    });
    expect(aborted?.action).toBe("updated");
    expect(aborted?.alert.kind).toBe("interrupted");
    expect(aborted?.alert.id).toBe(fallback?.alert.id);
    expect(aborted?.alert.revision).toBe(2);
    expect(store.listActive()).toHaveLength(1);

    const fb2 = store.onError({ sessionId: "s-reclass", turn: 3, step: 1, error: "临时错误" });
    tick();
    const done = store.onTurnEnd({ sessionId: "s-reclass", turn: 3, reason: { kind: "completed" } });
    expect(done?.action).toBe("updated");
    expect(done?.alert.kind).toBe("completed");
    expect(done?.alert.id).toBe(fb2?.alert.id);
    expect(done?.alert.revision).toBe(2);
    expect(store.listActive()).toHaveLength(2);
  });

  it("错误摘要只留单行消息，不泄露 stack；仅堆栈时回落未知错误", () => {
    const { store } = createClock();
    const error = new Error("上游鉴权失败 (token=abc123)");
    error.stack = "Error: 上游鉴权失败 (token=abc123)\n    at secretFn (C:\\vault-secret\\provider.ts:42:7)";
    const first = store.onError({ sessionId: "s-safe", turn: 1, step: 3, error });
    const alert = first!.alert as ErrorSessionAlert;
    expect(alert.error.message).toContain("上游鉴权失败");
    expect(alert.error.message).toContain("[已隐藏]");
    expect(alert.error.message).not.toContain("abc123");
    expect(alert.error.truncated).toBe(false);
    const serialized = JSON.stringify(alert);
    expect(serialized).not.toContain("secretFn");
    expect(serialized).not.toContain("vault-secret");
    expect(serialized).not.toContain("provider.ts");
    expect(serialized).not.toContain('"stack"');

    const rawStack = "Error: boom\n    at leak (C:\\vault-secret\\file.ts:10:2)\n    at other (C:\\vault-secret\\other.ts:3:4)";
    const raw = store.onError({ sessionId: "s-safe", turn: 2, step: 1, error: rawStack });
    const rawAlert = raw!.alert as ErrorSessionAlert;
    expect(rawAlert.error.message).toBe("Error: boom");
    expect(rawAlert.error.truncated).toBe(true);
    expect(JSON.stringify(rawAlert)).not.toContain("vault-secret");
    expect(JSON.stringify(rawAlert)).not.toContain("file.ts");

    const stackOnly = store.onError({
      sessionId: "s-safe",
      turn: 3,
      error: "    at hidden (I:\\vault-secret\\key.ts:1:1)",
    });
    expect((stackOnly!.alert as ErrorSessionAlert).error.message).toBe("未知错误");
    expect(JSON.stringify(stackOnly!.alert)).not.toContain("vault-secret");
  });

  it("超长错误消息/代码按码点安全截断，getter 抛错与循环对象不漏正文", () => {
    const { store } = createClock();
    const huge = `${"😀".repeat(DSH_SESSION_ALERT_LIMITS.maxErrorChars + 50)}尾`;
    const hugeAlert = store.onError({ sessionId: "s-safe2", turn: 1, error: huge })!.alert as ErrorSessionAlert;
    expect(hugeAlert.error.truncated).toBe(true);
    expect(hugeAlert.error.message.endsWith("…")).toBe(true);
    expect(hugeAlert.error.message.isWellFormed()).toBe(true);
    expect(Array.from(hugeAlert.error.message).length).toBe(DSH_SESSION_ALERT_LIMITS.maxErrorChars);
    expect(hugeAlert.error.message).not.toContain("尾");

    const throwing = {
      get message(): string {
        throw new Error("secret getter");
      },
      get code(): string {
        throw new Error("secret getter code");
      },
      stack: "secret stack body",
    };
    let change: ReturnType<DshSessionAlerts["onError"]>;
    expect(() => {
      change = store.onError({ sessionId: "s-safe2", turn: 2, error: throwing });
    }).not.toThrow();
    const throwingAlert = change!.alert as ErrorSessionAlert;
    expect(throwingAlert.error.message).toBe("未知错误");
    expect(throwingAlert.error.code).toBe("UNKNOWN");
    expect(JSON.stringify(throwingAlert)).not.toContain("secret");

    const circular: Record<string, unknown> = { code: "E_LOOP", stack: "secret stack" };
    circular.self = circular;
    circular.payload = "super-secret-body";
    const circularAlert = store.onError({ sessionId: "s-safe2", turn: 3, error: circular })!
      .alert as ErrorSessionAlert;
    expect(circularAlert.error.message).toBe("未知错误");
    expect(circularAlert.error.code).toBe("E_LOOP");
    expect(JSON.stringify(circularAlert)).not.toContain("super-secret-body");
    expect(JSON.stringify(circularAlert)).not.toContain("secret stack");
  });
});

describe("等待问答与审批", () => {
  it("user-questions/request 归一化 questions/options 摘要并按 callId 去重", () => {
    const { store, tick } = createClock(3_000);
    const request: UserQuestionRequestInput = {
      sessionId: "s-q",
      title: "需求澄清",
      wait: { callId: "call-q1", timed: true },
      questions: [
        {
          id: "scope",
          header: "范围",
          question: "先做哪部分？",
          options: [{ label: "核心", description: "忽略描述" }, { label: "全部" }],
          multiSelect: false,
        },
        { id: "confirm", question: "是否继续？", options: ["继续", "停止"], multiSelect: true },
      ],
    };
    const created = store.onQuestionRequest(request);
    expect(created?.action).toBe("created");
    const alert = created!.alert as WaitingAnswerSessionAlert;
    expect(alert.kind).toBe("waiting_answer");
    expect(alert.id).toBe("pending:s-q:waiting_answer:call-q1");
    expect(alert.key).toBe(pendingAlertKey("waiting_answer", request));
    expect(alert.key).toBe("s-q:waiting_answer:call-q1");
    expect(alert.pendingRef).toBe("call-q1");
    expect(alert.priority).toBe(SESSION_ALERT_PRIORITY.waiting_answer);
    expect(alert.status).toBe("active");
    expect(alert.revision).toBe(1);
    expect(alert.title).toBe("需求澄清");
    expect(alert.questions).toEqual([
      { id: "scope", header: "范围", question: "先做哪部分？", options: ["核心", "全部"], multiSelect: false },
      { id: "confirm", question: "是否继续？", options: ["继续", "停止"], multiSelect: true },
    ]);
    expect(alert.questionCount).toBe(2);
    expect(alert.truncated).toBe(false);
    expect(JSON.stringify(alert)).not.toContain("忽略描述");

    tick();
    const duplicate = store.onQuestionRequest(structuredClone(request));
    expect(duplicate?.action).toBe("unchanged");
    expect(duplicate?.alert).toBe(alert);
    expect(duplicate?.alert.revision).toBe(1);
    expect(store.listActive()).toHaveLength(1);

    tick();
    const changed = store.onQuestionRequest({
      ...request,
      questions: [{ id: "scope", question: "改成只做核心？" }],
    });
    expect(changed?.action).toBe("updated");
    expect(changed?.alert.id).toBe(alert.id);
    expect(changed?.alert.revision).toBe(2);
    expect((changed?.alert as WaitingAnswerSessionAlert).questions[0]?.question).toBe("改成只做核心？");
    expect(store.listActive()).toHaveLength(1);
  });

  it("等待问答摘要限量截断，并优先 timeout.id 作为稳定 key", () => {
    const { store } = createClock();
    const longQuestion = `${"问".repeat(400)}${"😀".repeat(40)}`;
    const request: UserQuestionRequestInput = {
      sessionId: "s-q-limit",
      timeout: { id: "timeout-q-1" },
      questions: Array.from({ length: 8 }, (_, i) => ({
        id: `q-${i}`,
        header: `标题${i}`,
        question: i === 0 ? longQuestion : `问题${i}`,
        options: Array.from({ length: 20 }, (_, j) => `选项${j}-${"长".repeat(120)}`),
      })),
    };
    const change = store.onQuestionRequest(request);
    const alert = change?.alert as WaitingAnswerSessionAlert;
    expect(alert.key).toBe("s-q-limit:waiting_answer:timeout-q-1");
    expect(alert.pendingRef).toBe("timeout-q-1");
    expect(alert.key).toBe(pendingAlertKey("waiting_answer", request));
    expect(alert.questions.length).toBe(DSH_SESSION_ALERT_LIMITS.maxQuestions);
    expect(alert.questionCount).toBe(8);
    expect(alert.truncated).toBe(true);
    expect(alert.questions[0]!.options.length).toBe(DSH_SESSION_ALERT_LIMITS.maxOptionsPerQuestion);
    expect(Array.from(alert.questions[0]!.question).length).toBe(DSH_SESSION_ALERT_LIMITS.maxQuestionChars);
    expect(alert.questions[0]!.question.endsWith("…")).toBe(true);
    expect(alert.questions[0]!.question.isWellFormed()).toBe(true);
    expect(alert.questions[0]!.options[0]!.endsWith("…")).toBe(true);
    for (const question of alert.questions) {
      expect(Array.from(question.question).length).toBeLessThanOrEqual(DSH_SESSION_ALERT_LIMITS.maxQuestionChars);
      for (const option of question.options) {
        expect(Array.from(option).length).toBeLessThanOrEqual(DSH_SESSION_ALERT_LIMITS.maxOptionChars);
      }
    }
  });

  it("approval/request 归一化 toolName/reason，按 callId 或指纹去重", () => {
    const { store, tick } = createClock(4_000);
    const request: ApprovalRequestInput = {
      sessionId: "s-a",
      title: "审批",
      callId: "call-a1",
      toolName: "bash",
      reason: "需要执行构建命令",
    };
    const first = store.onApprovalRequest(request);
    const alert = first?.alert as WaitingApprovalSessionAlert;
    expect(first?.action).toBe("created");
    expect(alert.kind).toBe("waiting_approval");
    expect(alert.toolName).toBe("bash");
    expect(alert.reason).toBe("需要执行构建命令");
    expect(alert.pendingRef).toBe("call-a1");
    expect(alert.key).toBe("s-a:waiting_approval:call-a1");
    expect(alert.priority).toBe(SESSION_ALERT_PRIORITY.waiting_approval);
    expect(alert.title).toBe("审批");
    tick();
    expect(store.onApprovalRequest({ ...request })?.action).toBe("unchanged");
    expect(store.listActive()).toHaveLength(1);
    tick();
    const updated = store.onApprovalRequest({ ...request, reason: "改为只读检查" });
    expect(updated?.action).toBe("updated");
    expect(updated?.alert.id).toBe(alert.id);
    expect(updated?.alert.revision).toBe(2);
    expect((updated?.alert as WaitingApprovalSessionAlert).reason).toBe("改为只读检查");

    const fpRequest: ApprovalRequestInput = { sessionId: "s-a", toolName: "write_file", reason: "写入交付件" };
    const fp1 = store.onApprovalRequest(fpRequest);
    expect(fp1?.action).toBe("created");
    const fpAlert = fp1?.alert as WaitingApprovalSessionAlert;
    expect(fpAlert.pendingRef).toBeUndefined();
    expect(fpAlert.key).toBe(pendingAlertKey("waiting_approval", fpRequest));
    expect(fpAlert.key).toMatch(/^s-a:waiting_approval:fp:[0-9a-f]{16}$/);
    tick();
    expect(store.onApprovalRequest({ ...fpRequest })?.action).toBe("unchanged");
    const fpDifferent = store.onApprovalRequest({ ...fpRequest, reason: "另一个原因" });
    expect(fpDifferent?.action).toBe("created");
    expect(fpDifferent?.alert.id).not.toBe(fpAlert.id);
    expect(store.listActive()).toHaveLength(3);
  });

  it("reconcilePending 只撤销 DS pending 消失的等待提醒，保留终态与仍 pending 项", () => {
    const { store, tick } = createClock(5_000);
    const qCall: UserQuestionRequestInput = {
      sessionId: "s-recon",
      callId: "q-call",
      questions: [{ id: "q", question: "继续吗？", options: ["是", "否"] }],
    };
    const qFp: UserQuestionRequestInput = {
      sessionId: "s-recon",
      questions: [{ id: "q-fp", question: "没有 callId 的问题" }],
    };
    const aCall: ApprovalRequestInput = { sessionId: "s-recon", callId: "a-call", toolName: "bash", reason: "执行命令" };
    const qCallAlert = store.onQuestionRequest(qCall)!.alert;
    const qFpAlert = store.onQuestionRequest(qFp)!.alert;
    const aCallAlert = store.onApprovalRequest(aCall)!.alert;
    const completed = store.onTurnEnd({ sessionId: "s-recon", turn: 1, reason: { kind: "completed" } })!.alert;
    const fpKey = pendingAlertKey("waiting_answer", qFp)!;

    tick(10);
    expect(store.reconcilePending(["q-call", "waiting_approval:a-call", fpKey])).toEqual([]);
    expect(store.listActive()).toHaveLength(4);

    tick(10);
    expect(store.reconcilePending(["q-call", "waiting_approval:a-call"])).toEqual([qFpAlert.id]);
    expect(store.getAlert(qFpAlert.id)).toMatchObject({
      status: "resolved",
      resolvedBy: "reconciled",
      revision: 2,
      resolvedAt: 5_020,
    });
    expect(store.listActive().map((alert) => alert.id)).toEqual([aCallAlert.id, qCallAlert.id, completed.id]);

    tick(10);
    expect(store.resolvePending("waiting_answer", "a-call")).toBe(false);
    expect(store.resolvePending("waiting_approval", "a-call")).toBe(true);
    expect(store.getAlert(aCallAlert.id)).toMatchObject({ status: "resolved", resolvedBy: "resolved", revision: 2 });
    expect(store.resolvePending("waiting_answer", "q-call")).toBe(true);
    expect(store.getAlert(qCallAlert.id)).toMatchObject({ status: "resolved", resolvedBy: "resolved", revision: 2 });
    expect(store.resolvePending("waiting_answer", "q-call")).toBe(false);
    expect(store.listActive().map((alert) => alert.id)).toEqual([completed.id]);

    // resolved 是墓碑：重复输入不得复活或再次出现在 active feed。
    const replay = store.onQuestionRequest(qCall);
    expect(replay?.action).toBe("unchanged");
    expect(replay?.alert.status).toBe("resolved");
    expect(replay?.alert.revision).toBe(2);
    expect(store.listActive().map((alert) => alert.id)).toEqual([completed.id]);
    const replayApproval = store.onApprovalRequest(aCall);
    expect(replayApproval?.action).toBe("unchanged");
    expect(replayApproval?.alert.status).toBe("resolved");

    // 空 pending 集不会影响终态提醒。
    tick(10);
    expect(store.reconcilePending([])).toEqual([]);
    expect(store.listActive().map((alert) => alert.id)).toEqual([completed.id]);
  });

  it("resolvePending 接受完整 key、id 与原始 pendingRef", () => {
    const { store } = createClock();
    const one = store.onQuestionRequest({ sessionId: "s-r1", timeoutId: "t-1", questions: [{ question: "一" }] })!.alert;
    const two = store.onQuestionRequest({ sessionId: "s-r2", callId: "call-2", questions: [{ question: "二" }] })!.alert;
    const three = store.onQuestionRequest({ sessionId: "s-r3", callId: "call-3", questions: [{ question: "三" }] })!.alert;
    expect(store.resolvePending("waiting_answer", one.key)).toBe(true);
    expect(store.resolvePending("waiting_answer", two.id)).toBe(true);
    expect(store.resolvePending("waiting_answer", "call-3")).toBe(true);
    expect(store.listActive()).toEqual([]);
    expect([one, two, three].every((item) => store.getAlert(item.id)?.status === "resolved")).toBe(true);
  });
});

describe("active feed 排序与生命周期", () => {
  it("listActive 按 priority → createdAt → id 排序，activeItems 同源且快照冻结", () => {
    let now = 100;
    const store = new DshSessionAlerts({ now: () => now });
    store.onTurnEnd({ sessionId: "s-order", turn: 1, reason: { kind: "completed" } });
    now += 1;
    store.onTurnEnd({ sessionId: "s-order", turn: 2, reason: { kind: "blocked" } });
    now += 1;
    store.onQuestionRequest({ sessionId: "s-order", callId: "q", questions: [{ question: "？" }] });
    now += 1;
    store.onApprovalRequest({ sessionId: "s-order", callId: "a", toolName: "bash" });
    now += 1;
    store.onTurnEnd({ sessionId: "s-order", turn: 3, reason: { kind: "interrupted" } });
    expect(store.listActive().map((alert) => alert.kind)).toEqual([
      "waiting_approval",
      "error",
      "waiting_answer",
      "interrupted",
      "completed",
    ]);

    // 相同 priority、相同 createdAt 时按 id 升序（"10" 在 "2" 前）。
    const tieStore = new DshSessionAlerts({ now: () => 300 });
    tieStore.onTurnEnd({ sessionId: "s-tie", turn: 2, reason: { kind: "completed" } });
    tieStore.onTurnEnd({ sessionId: "s-tie", turn: 10, reason: { kind: "completed" } });
    const completedIds = tieStore.listActive()
      .filter((alert) => alert.kind === "completed")
      .map((alert) => alert.id);
    expect(completedIds).toEqual(["turn:s-tie:10", "turn:s-tie:2"]);

    const feed = store.listActive();
    expect(store.activeItems()).toEqual(feed);
    expect(Object.isFrozen(feed)).toBe(true);
    expect(feed.every((alert) => Object.isFrozen(alert))).toBe(true);

    store.clear();
    expect(store.listActive()).toEqual([]);
    expect(store.onTurnEnd({ sessionId: "s-order", turn: 1, reason: { kind: "completed" } })?.action).toBe("created");
  });
});

describe("有界容量与会话清理（R-01）", () => {
  it("超过 maxAlerts 时先淘汰最旧已解决墓碑；active 保留最新提醒", () => {
    let now = 1_000;
    const store = new DshSessionAlerts({ now: () => now, maxAlerts: 3 });
    store.onTurnEnd({ sessionId: "s-a", turn: 1, reason: { kind: "completed" } });
    now += 1;
    store.onTurnEnd({ sessionId: "s-b", turn: 1, reason: { kind: "completed" } });
    now += 1;
    const pending = store.onQuestionRequest({ sessionId: "s-c", callId: "c1", questions: [{ question: "？" }] })!.alert;
    expect(store.size).toBe(3);
    expect(store.resolvePending("waiting_answer", pending.id)).toBe(true);
    now += 1;
    store.onTurnEnd({ sessionId: "s-d", turn: 1, reason: { kind: "completed" } });
    expect(store.size).toBe(3);
    expect(store.getAlert(pending.id)).toBeUndefined();
    expect(store.getAlert("turn:s-a:1")).toBeDefined();
    expect(store.getAlert("turn:s-b:1")).toBeDefined();
    expect(store.getAlert("turn:s-d:1")).toBeDefined();
  });

  it("全部 active 时淘汰最低优先级的最旧提醒，高优 waiting_approval 保留", () => {
    let now = 1_000;
    const store = new DshSessionAlerts({ now: () => now, maxAlerts: 2 });
    store.onTurnEnd({ sessionId: "s-a", turn: 1, reason: { kind: "completed" } });
    now += 1;
    store.onApprovalRequest({ sessionId: "s-a", callId: "a-1", toolName: "bash" });
    now += 1;
    store.onTurnEnd({ sessionId: "s-b", turn: 1, reason: { kind: "completed" } });
    expect(store.size).toBe(2);
    expect(store.getAlert("turn:s-a:1")).toBeUndefined();
    expect(store.getAlert("pending:s-a:waiting_approval:a-1")).toBeDefined();
    expect(store.getAlert("turn:s-b:1")).toBeDefined();
  });

  it("clearSession 同时清掉该会话 active 与 resolved 墓碑，不影响其他会话", () => {
    let now = 1_000;
    const store = new DshSessionAlerts({ now: () => now });
    store.onTurnEnd({ sessionId: "s-1", turn: 1, reason: { kind: "completed" } });
    const q = store.onQuestionRequest({ sessionId: "s-1", callId: "c1", questions: [{ question: "？" }] })!.alert;
    store.resolvePending("waiting_answer", q.id);
    store.onTurnEnd({ sessionId: "s-2", turn: 1, reason: { kind: "completed" } });
    expect(store.size).toBe(3);
    expect(store.clearSession("s-1")).toBe(2);
    expect(store.getAlert("turn:s-1:1")).toBeUndefined();
    expect(store.getAlert(q.id)).toBeUndefined();
    expect(store.getAlert("turn:s-2:1")).toBeDefined();
    expect(store.clearSession("")).toBe(0);
    expect(store.clearSession("s-2")).toBe(1);
    expect(store.size).toBe(0);
  });
});

describe("O-06 脱敏与跨会话隔离", () => {
  it("所有自由文本在状态源头统一脱敏：JSON 引号键/JWT/URL 密码/正斜杠路径不漏，正常文本保留", () => {
    const { store } = createClock();
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZ25hdHVyZQ";
    const question = store.onQuestionRequest({
      sessionId: "s-o06-redact",
      callId: "call-o06-redact",
      title: "修复 C:/Users/alice/repo 的问题",
      cwd: "C:/Users/alice/repo",
      questions: [{
        id: "q-o06",
        header: "路径 /home/alice/private/plan.md",
        question: `请确认 {"token": "json-token-42"} 与 JWT ${jwt}，并查看 https://svc:url-password-7@example.test/cb 后继续`,
        options: [{ label: "读取 /opt/project/config.yaml" }, { label: "保持原样" }],
      }],
    })!.alert as WaitingAnswerSessionAlert;
    const serialized = JSON.stringify(question);
    for (const leak of ["json-token-42", "url-password-7", jwt, "alice", "/home/", "/opt/", "config.yaml"]) {
      expect(serialized).not.toContain(leak);
    }
    expect(serialized).toContain("请确认");
    expect(serialized).toContain("后继续");
    expect(question.questions[0]?.question).toContain("[已隐藏]");
    expect(question.questions[0]?.header).toBe("路径 [路径已隐藏]");
    expect(question.questions[0]?.options[0]).toBe("读取 [路径已隐藏]");
    expect(question.questions[0]?.options).toContain("保持原样");
    expect(question.title).toBe("修复 [路径已隐藏] 的问题");
    expect(question.cwd).toBe("[路径已隐藏]");

    const approval = store.onApprovalRequest({
      sessionId: "s-o06-redact",
      callId: "call-o06-approval",
      toolName: "bash",
      reason: '执行构建 {"password": "hunter2"}，输出到 C:\\vault\\secret 与 /var/lib/sf/private.json 后继续',
    })!.alert as WaitingApprovalSessionAlert;
    expect(approval.reason).toContain("执行构建");
    expect(approval.reason).toContain("后继续");
    for (const leak of ["hunter2", "C:\\vault", "/var/lib", "private.json"]) {
      expect(JSON.stringify(approval)).not.toContain(leak);
    }

    const error = store.onError({
      sessionId: "s-o06-redact",
      turn: 9,
      error: new Error("上游鉴权失败：Authorization: Bearer secret-bearer-123，读取 /home/alice/private/key.txt"),
    })!.alert as ErrorSessionAlert;
    for (const leak of ["secret-bearer-123", "/home/alice", "key.txt"]) {
      expect(JSON.stringify(error)).not.toContain(leak);
    }
    expect(error.error.message).toContain("上游鉴权失败");
    expect(error.error.message).toContain("读取");
  });

  it("resolvePending 对跨会话同名 callId 失败关闭；显式 sessionId 只解决指定会话", () => {
    const { store } = createClock();
    const a = store.onQuestionRequest({ sessionId: "s-o06-a", callId: "same-call", questions: [{ question: "A" }] })!.alert;
    const b = store.onQuestionRequest({ sessionId: "s-o06-b", callId: "same-call", questions: [{ question: "B" }] })!.alert;
    expect(store.resolvePending("waiting_answer", "same-call")).toBe(false);
    expect(store.getAlert(a.id)?.status).toBe("active");
    expect(store.getAlert(b.id)?.status).toBe("active");
    expect(store.resolvePending("waiting_answer", a.id, "s-o06-b")).toBe(false);
    expect(store.resolvePending("waiting_answer", "same-call", "s-o06-b")).toBe(true);
    expect(store.getAlert(b.id)?.status).toBe("resolved");
    expect(store.getAlert(a.id)?.status).toBe("active");
    expect(store.resolvePending("waiting_answer", "same-call")).toBe(true);
    expect(store.getAlert(a.id)?.status).toBe("resolved");
  });
});
