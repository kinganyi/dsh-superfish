import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DesktopChatError,
  DesktopPresenceExporter,
  projectPresenceFeed,
  type PresenceFeed,
} from "../src/host/desktop-presence.ts";
import {
  DshSessionAlerts,
  type WaitingAnswerSessionAlert,
} from "../src/host/dsh-session-alerts.ts";

const NOW = Date.parse("2026-12-19T04:00:00.000Z");
const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

function createTracker(start = NOW) {
  let now = start;
  return {
    tracker: new DshSessionAlerts({ now: () => now }),
    tick(ms = 1) {
      now += ms;
    },
  };
}

const attentionRow = {
  attentionId: "att_keep",
  kind: "review" as const,
  targetKind: "human" as const,
  targetId: "owner",
  sourceKind: "key_result",
  sourceId: "kr_1",
  projectId: "proj_1",
  priority: 90,
  status: "open" as const,
  deliveryMode: "immediate" as const,
  reason: "旧提醒保持原样 token=abc123，请确认 {\"token\": \"json-secret-9\"}，查看 /home/alice/private/plan.md 和 https://svc:s3cr3tpw@example.test/cb 后回复",
  dedupKey: "kr:att_keep",
  dedupCount: 1,
  topicKey: "kr:att_keep",
  createdAt: iso(-60_000),
  dueAt: null,
  deliveredAt: null,
  ackedAt: null,
  expiresAt: null,
  digestId: null,
} as unknown as NonNullable<PresenceFeed["attention"]>[number];

const commitmentRow = {
  id: "com_keep",
  kind: "commitment" as const,
  text: "旧约定保持原样 password=abc123，检查 C:/Users/alice/project/secret.txt 后回复",
  dueAt: iso(-1_000),
  done: false,
  createdAt: iso(-86_400_000),
  updatedAt: iso(-60_000),
  version: 1,
  messageId: null,
} as unknown as NonNullable<PresenceFeed["commitments"]>[number];

describe("projectPresenceFeed 的 sessionAlerts 投影", () => {
  it("复用既有 kind/title，折叠稳定 id/revision/summary/priority；不输出 cwd/标题，脱敏凭据与路径", () => {
    const { tracker, tick } = createTracker();
    tick(10);
    tracker.onTurnEnd({
      sessionId: "s-main",
      turn: 1,
      title: "排查提醒标题",
      cwd: "C:\\secret-repo",
      reason: { kind: "completed" },
    });
    tick(10);
    tracker.onTurnEnd({
      sessionId: "s-main",
      turn: 2,
      reason: { kind: "error", error: { message: "鉴权失败 token=abc123 at C:\\vault-secret\\provider.ts", code: "AUTH" } },
    });
    tick(10);
    const questionInput = {
      sessionId: "s-main",
      title: "排查提醒标题",
      cwd: "C:\\secret-repo",
      callId: "call-q1",
      questions: [
        { id: "q1", question: "先做哪部分？", options: [{ label: "核心" }, { label: "全部" }] },
        { id: "q2", question: "继续吗？" },
      ],
    };
    const answerAlert = tracker.onQuestionRequest(questionInput)!.alert as WaitingAnswerSessionAlert;
    tick(10);
    tracker.onApprovalRequest({
      sessionId: "s-main",
      title: "排查提醒标题",
      cwd: "C:\\secret-repo",
      callId: "call-a1",
      toolName: "bash",
      reason: "执行 npm 发布脚本 token=supersecret password=hunter2",
    });
    tick(10);
    tracker.onTurnEnd({
      sessionId: "s-main",
      turn: 3,
      title: "排查提醒标题",
      cwd: "C:\\secret-repo",
      reason: { kind: "aborted", reason: { kind: "user" } },
    });

    const alerts = tracker.activeItems();
    const projected = projectPresenceFeed({
      attention: [attentionRow],
      commitments: [commitmentRow],
      sessionAlerts: alerts,
    }, NOW);
    const byId = new Map(projected.map((item) => [item.id, item]));
    expect([...byId.keys()].sort()).toEqual([
      "attention:att_keep",
      "commitment:com_keep",
      ...alerts.map((alert) => `session:${alert.id}`),
    ].sort());
    const attentionSummary = byId.get("attention:att_keep")?.summary ?? "";
    expect(attentionSummary).toContain("旧提醒保持原样");
    expect(attentionSummary).toContain("请确认");
    expect(attentionSummary).toContain("[已隐藏]");
    expect(attentionSummary).toContain("[路径已隐藏]");
    for (const leak of ["abc123", "json-secret-9", "alice", "s3cr3tpw", "/home/", "/private/"]) {
      expect(attentionSummary).not.toContain(leak);
    }
    const commitmentSummary = byId.get("commitment:com_keep")?.summary ?? "";
    expect(commitmentSummary).toContain("旧约定保持原样");
    expect(commitmentSummary).toContain("后回复");
    expect(commitmentSummary).toContain("[已隐藏]");
    expect(commitmentSummary).toContain("[路径已隐藏]");
    for (const leak of ["abc123", "alice", "C:/Users", "secret.txt"]) {
      expect(commitmentSummary).not.toContain(leak);
    }

    const answer = alerts.find((alert) => alert.kind === "waiting_answer")!;
    const approval = alerts.find((alert) => alert.kind === "waiting_approval")!;
    const failed = alerts.find((alert) => alert.kind === "error")!;
    const interrupted = alerts.find((alert) => alert.kind === "interrupted")!;
    const completed = alerts.find((alert) => alert.kind === "completed")!;
    const answerItem = byId.get(`session:${answer.id}`)!;
    expect(answerItem).toMatchObject({
      kind: "question",
      title: "有一个问题等你回答",
      priority: 100 - answer.priority,
      dueAt: null,
      expiresAt: null,
      openTarget: null,
    });
    expect(answerItem.summary).toBe("会话「排查提醒标题」：先做哪部分？（选项：核心 / 全部） 等 2 个问题");
    expect(answerItem.sourceRevision).toMatch(/^[a-f0-9]{32}$/);
    expect(answerItem.createdAt).toBe(new Date(answer.createdAt).toISOString());

    const approvalItem = byId.get(`session:${approval.id}`)!;
    expect(approvalItem).toMatchObject({ kind: "approval", priority: 100 - approval.priority });
    expect(approvalItem.summary).toContain("bash");
    expect(approvalItem.summary).toContain("执行 npm 发布脚本");
    expect(approvalItem.summary).not.toContain("supersecret");
    expect(approvalItem.summary).not.toContain("hunter2");
    expect(approvalItem.summary).toContain("[已隐藏]");

    const failedItem = byId.get(`session:${failed.id}`)!;
    expect(failedItem).toMatchObject({ kind: "attention", title: "有一轮任务出错了", priority: 100 - failed.priority });
    expect(failedItem.summary).toContain("[AUTH]");
    expect(failedItem.summary).toContain("鉴权失败");
    expect(failedItem.summary).not.toContain("abc123");
    expect(failedItem.summary).not.toContain("vault-secret");
    expect(failedItem.summary).not.toContain("provider.ts");
    expect(failedItem.summary).toContain("[路径已隐藏]");

    const interruptedItem = byId.get(`session:${interrupted.id}`)!;
    expect(interruptedItem).toMatchObject({
      kind: "attention",
      title: "有一轮任务已中断",
      priority: 100 - interrupted.priority,
    });
    expect(interruptedItem.summary).toBe("会话「排查提醒标题」：本轮任务已中断");
    const completedItem = byId.get(`session:${completed.id}`)!;
    expect(completedItem).toMatchObject({
      kind: "attention",
      title: "有一轮任务已完成",
      priority: 100 - completed.priority,
    });
    expect(completedItem.summary).toBe("会话「排查提醒标题」：本轮任务已完成");
    for (const item of [answerItem, approvalItem, failedItem, interruptedItem, completedItem]) {
      expect(item.openTarget).toBeNull();
      expect(item.dueAt).toBeNull();
      expect(item.expiresAt).toBeNull();
      expect(item.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
      expect(item.summary).not.toContain("C:\\secret-repo");
      expect(item.summary).not.toContain("secret-repo");
    }

    // 标题变化既让核心 revision 增加，也让桌宠摘要能标识另一个会话；sourceRevision 随摘要变化。
    tick(10);
    const revised = tracker.onQuestionRequest({ ...questionInput, title: "另一个标题" });
    expect(revised?.action).toBe("updated");
    expect(revised?.alert.revision).toBe(2);
    const revisedFeed = projectPresenceFeed({ sessionAlerts: tracker.activeItems() }, NOW);
    const revisedItem = revisedFeed.find((item) => item.id === answerItem.id)!;
    expect(revisedItem.summary).toBe("会话「另一个标题」：先做哪部分？（选项：核心 / 全部） 等 2 个问题");
    expect(revisedItem.sourceRevision).not.toBe(answerItem.sourceRevision);

    // resolved 不再进入投影，即便调用者误把墓碑传进来。
    tracker.resolvePending("waiting_answer", answerAlert.id);
    tracker.reconcilePending([]);
    expect(projectPresenceFeed({ sessionAlerts: tracker.activeItems() }, NOW).map((item) => item.id).sort()).toEqual([
      `session:${completed.id}`,
      `session:${failed.id}`,
      `session:${interrupted.id}`,
    ].sort());
    expect(projectPresenceFeed({ sessionAlerts: [tracker.getAlert(answerAlert.id)!] }, NOW)).toEqual([]);
  });
});

describe("DesktopPresenceExporter session alert 快照生命周期", () => {
  it("出现在认证 snapshot，内容更新时换 revision，pending 解决后移除，旧项不受影响", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-presence-session-alerts-"));
    const { tracker, tick } = createTracker();
    const token = "sf-test-token-0123456789abcdef0123456789";
    tracker.onTurnEnd({ sessionId: "s-http", turn: 1, reason: { kind: "completed" } });
    tick(10);
    tracker.onQuestionRequest({
      sessionId: "s-http",
      callId: "call-q-http",
      questions: [{ id: "q", question: "要现在部署吗？", options: [{ label: "部署" }, { label: "等待" }] }],
    });
    tick(10);
    tracker.onApprovalRequest({
      sessionId: "s-http",
      callId: "call-a-http",
      toolName: "bash",
      reason: "运行发布脚本",
    });
    const exporter = new DesktopPresenceExporter({
      stateDirectory: dir,
      port: 0,
      token,
      now: () => NOW,
      pollIntervalMs: 20,
      feed: () => ({ attention: [attentionRow], sessionAlerts: tracker.activeItems() }),
    });
    try {
      const address = await exporter.start();
      const auth = { Authorization: `Bearer ${token}` };
      const snapshot = async () => {
        const response = await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth });
        expect(response.status).toBe(200);
        return await response.json() as {
          readonly sequence: number;
          readonly items: readonly {
            id: string; kind: string; summary: string; sourceRevision: string; openTarget: string | null;
          }[];
        };
      };
      const first = await snapshot();
      const answerId = "session:pending:s-http:waiting_answer:call-q-http";
      const approvalId = "session:pending:s-http:waiting_approval:call-a-http";
      expect(first.items.map((item) => item.id).sort()).toEqual([
        "attention:att_keep",
        "session:turn:s-http:1",
        answerId,
        approvalId,
      ].sort());
      const firstAnswer = first.items.find((item) => item.id === answerId)!;
      expect(firstAnswer.kind).toBe("question");
      expect(firstAnswer.summary).toContain("要现在部署吗？");
      expect(first.items.every((item) => item.openTarget === null)).toBe(true);

      tick(10);
      tracker.onQuestionRequest({
        sessionId: "s-http",
        callId: "call-q-http",
        questions: [{ id: "q", question: "要现在部署到预发布吗？", options: [{ label: "部署" }, { label: "等待" }] }],
      });
      exporter.refresh();
      const second = await snapshot();
      const changedAnswer = second.items.find((item) => item.id === answerId)!;
      expect(changedAnswer.summary).toContain("要现在部署到预发布吗？");
      expect(changedAnswer.sourceRevision).not.toBe(firstAnswer.sourceRevision);
      expect(second.sequence).toBeGreaterThan(first.sequence);

      expect(tracker.resolvePending("waiting_answer", "call-q-http")).toBe(true);
      expect(tracker.resolvePending("waiting_approval", "call-a-http")).toBe(true);
      exporter.refresh();
      const third = await snapshot();
      expect(third.items.map((item) => item.id).sort()).toEqual(["attention:att_keep", "session:turn:s-http:1"]);
      expect(third.items.some((item) => item.id === answerId || item.id === approvalId)).toBe(false);
    } finally {
      await exporter.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("O-06 桌宠导出所有通道统一脱敏", () => {
  it("snapshot 与 SSE 使用同一份脱敏投影；日志与错误响应也不回显令牌或路径", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-presence-o06-channels-"));
    const logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
    const token = "sf-o06-vitest-token-0123456789abcdef0123456789";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZ25hdHVyZQ";
    let failFeed = false;
    const exporter = new DesktopPresenceExporter({
      stateDirectory: dir,
      port: 0,
      token,
      now: () => NOW,
      pollIntervalMs: 20,
      log: (level, event, fields) => logs.push({ level, event, fields }),
      feed: () => {
        if (failFeed) throw new Error("feed failed token=abc123 at C:/Users/alice/secret.txt");
        return {
          attention: [{
            ...attentionRow,
            reason: `请确认 {"token": "json-token-42"} 与 JWT ${jwt}，读取 /home/alice/private/plan.md 后继续`,
          }],
          commitments: [{ ...commitmentRow, text: "约定 password=abc123，查看 /etc/secret.conf 后回复" }],
        };
      },
      chat: async () => {
        throw new DesktopChatError(400, "INVALID_CHAT", "bad token=chat-secret at /home/alice/chat.txt");
      },
    });
    try {
      const address = await exporter.start();
      const auth = { Authorization: `Bearer ${token}` };
      const snapshotResponse = await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth });
      expect(snapshotResponse.status).toBe(200);
      const snapshot = await snapshotResponse.text();
      for (const leak of ["json-token-42", jwt, "alice", "/home/", "abc123", "/etc/", "secret.conf"]) {
        expect(snapshot).not.toContain(leak);
      }
      expect(snapshot).toContain("请确认");
      expect(snapshot).toContain("后继续");
      expect(snapshot).toContain("[已隐藏]");
      expect(snapshot).toContain("[路径已隐藏]");

      const stream = await fetch(`${address.baseUrl}/v1/events`, { headers: { ...auth, Accept: "text/event-stream" } });
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let eventText = "";
      const deadline = Date.now() + 4000;
      while (!eventText.includes("attention:att_keep")) {
        if (Date.now() > deadline) throw new Error("SSE timeout waiting for redacted snapshot");
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ timeout: true }>((resolve) => setTimeout(() => resolve({ timeout: true }), 250)),
        ]);
        if ("done" in chunk && chunk.done) throw new Error("SSE closed early");
        if ("value" in chunk && chunk.value) eventText += decoder.decode(chunk.value, { stream: true });
      }
      await reader.cancel();
      for (const leak of ["json-token-42", jwt, "alice", "/home/", "abc123", "/etc/", "secret.conf"]) {
        expect(eventText).not.toContain(leak);
      }
      expect(eventText).toContain("请确认");
      expect(eventText).toContain("后继续");

      failFeed = true;
      exporter.refresh();
      failFeed = false;
      const logText = JSON.stringify(logs);
      for (const leak of ["abc123", "alice", "secret.txt"]) expect(logText).not.toContain(leak);
      expect(logText).toContain("desktop-presence-source-failed");
      expect(logText).toContain("feed failed");
      expect(logText).toContain("[已隐藏]");
      expect(logText).toContain("[路径已隐藏]");

      const errorResponse = await fetch(`${address.baseUrl}/v1/chat`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: "o06-error-case", text: "你好" }),
      });
      expect(errorResponse.status).toBe(400);
      const errorText = await errorResponse.text();
      for (const leak of ["chat-secret", "alice", "/home/"]) expect(errorText).not.toContain(leak);
      expect(errorText).toContain("bad");
      expect(errorText).toContain("[已隐藏]");
      expect(errorText).toContain("[路径已隐藏]");
    } finally {
      await exporter.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
