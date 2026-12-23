/**
 * Phase II P2 — CompanionChangeLedgerService: pure derived, read-only owner projection of
 * pending proposals, active session alerts and non-terminal attention items.
 *
 * Real `CompanionStore`, `DshSessionAlerts` and `M5AttentionStore` instances (temporary SQLite)
 * are exercised where practical; fake providers cover malformed input, failures and ordering.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CompanionChangeLedgerService,
  companionChangeSnapshotCursor,
  type CompanionChange,
  type CompanionChangeLedgerDeps,
} from "../src/app/companion-change-ledger-service.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import type { AttentionItemView } from "../src/domain/storage-port.ts";
import { DshSessionAlerts } from "../src/host/dsh-session-alerts.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { M5AttentionStore } from "../src/storage/m5-attention-store.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const cleanups: Array<() => unknown> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

const T0 = Date.parse("2026-12-22T00:00:00.000Z");

function openStores(): { db: SqlDatabase; companion: CompanionStore; attention: M5AttentionStore } {
  const db = openSqlite(":memory:");
  cleanups.push(() => db.close());
  return { db, companion: new CompanionStore(db), attention: new M5AttentionStore(db) };
}

function seedProposal(
  store: CompanionStore,
  requestId: string,
  proposal: { kind: "memory" | "commitment" | "reflection"; text: string },
): ReturnType<CompanionStore["commitTurn"]> {
  return store.commitTurn({
    requestId,
    text: `请记一下：${proposal.text}`,
    reply: { text: "好的，先记为待确认建议。", model: "test/model", sources: [], proposal },
  });
}

function seedAttention(
  attention: M5AttentionStore,
  overrides: Partial<Parameters<M5AttentionStore["enqueueAttention"]>[0]> = {},
): ReturnType<M5AttentionStore["enqueueAttention"]> {
  return attention.enqueueAttention({
    kind: "alert",
    targetKind: "human",
    targetId: "owner",
    sourceKind: "ledger-test",
    sourceId: "source",
    priority: 100,
    deliveryMode: "immediate",
    reason: "请查看这件事",
    dedupKey: `ledger:${Math.random()}`,
    topicKey: `ledger:${Math.random()}`,
    ...overrides,
  });
}

function fakeAttention(overrides: Partial<AttentionItemView> = {}): AttentionItemView {
  return {
    attentionId: "attention_a",
    kind: "alert",
    targetKind: "human",
    targetId: "owner",
    sourceKind: "ledger-test",
    sourceId: "source-a",
    projectId: null,
    priority: 100,
    status: "open",
    deliveryMode: "immediate",
    reason: "请查看这件事",
    dedupKey: "dedup-a",
    dedupCount: 1,
    topicKey: "topic-a",
    createdAt: "2026-12-21T08:00:00.000Z",
    dueAt: null,
    deliveredAt: null,
    ackedAt: null,
    expiresAt: null,
    digestId: null,
    ...overrides,
  };
}

function fakeMemory(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    messageId: "cm_memory",
    threadId: "ct_thread",
    threadTitle: "测试会话",
    kind: "memory",
    text: "记住我喜欢乌龙茶",
    createdAt: "2026-12-21T08:00:00.000Z",
    ...overrides,
  };
}

function fakeAlert(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "alert-1",
    key: "alert-key",
    kind: "completed",
    status: "active",
    priority: 50,
    revision: 1,
    sessionId: "session-1",
    title: "会话标题",
    cwd: "C:\\TOPSECRET_CWD",
    createdAt: 1_766_300_000_000,
    updatedAt: 1_766_300_000_000,
    ...overrides,
  };
}

function serviceWith(deps: CompanionChangeLedgerDeps): CompanionChangeLedgerService {
  return new CompanionChangeLedgerService(deps);
}

function expectedChangeId(source: string, sourceId: string, revision: string | number): string {
  return `chg_${sha256Hex(`${source}|${sourceId}|${revision}`).slice(0, 32)}`;
}

const DTO_KEYS = [
  "changeId", "createdAt", "decisionRequired", "kind", "openIntent", "priority",
  "revision", "source", "sourceId", "summary", "title", "updatedAt", "visibility",
];

describe("CompanionChangeLedgerService — merged derived read model", () => {
  it("merges real pending proposals, real active session alerts and real attention items", () => {
    const { companion, attention } = openStores();
    const turn = seedProposal(companion, "req-ledger-merge", { kind: "memory", text: "记住我喜欢乌龙茶" });
    expect(turn.thread.id.startsWith("ct_")).toBe(true);
    const alerts = new DshSessionAlerts({ now: () => 1_800_000_000_000 });
    alerts.onQuestionRequest({
      sessionId: "session-ledger-merge", callId: "call-ledger-merge", title: "出海资料整理",
      cwd: "C:\\TOPSECRET_CWD_MERGE",
      questions: [{ question: "TOPSECRET_Q_MERGE 是否继续？", options: ["继续", "取消"] }],
    });
    const attentionItem = seedAttention(attention, {
      kind: "approval", priority: 20, reason: "请你确认是否发布周报",
      sourceId: "src-ledger-merge", dedupKey: "ledger:merge", topicKey: "ledger:merge",
    }).item;

    const service = serviceWith({
      pendingProposals: () => companion.pendingProposals({ limit: 50 }),
      sessionAlerts: () => alerts.activeItems(),
      attention: { list: () => attention.listAttentionItems({ limit: 200 }) },
      now: () => T0,
    });
    const page = service.list();
    expect(page.total).toBe(3);
    expect(page.changes.map((change) => change.source).sort()).toEqual([
      "attention", "memory_suggestion", "session_alert",
    ]);
    expect(page.warnings).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(Object.isFrozen(page)).toBe(true);
    expect(Object.isFrozen(page.changes)).toBe(true);
    for (const change of page.changes) {
      expect(Object.isFrozen(change)).toBe(true);
      expect(change.visibility).toBe("owner");
      expect(change.changeId).toMatch(/^chg_[0-9a-f]{32}$/);
      for (const key of Object.keys(change)) expect(DTO_KEYS).toContain(key);
    }
    const memory = page.changes.find((change) => change.source === "memory_suggestion")!;
    expect(memory.sourceId).toBe(turn.assistant.id);
    expect(memory.openIntent).toEqual({ kind: "open_thread", threadId: turn.thread.id });
    const alert = page.changes.find((change) => change.source === "session_alert")!;
    expect(alert.kind).toBe("session_waiting_answer");
    expect(alert.openIntent).toEqual({ kind: "open_session", hostSessionId: "session-ledger-merge" });
    const attentionChange = page.changes.find((change) => change.source === "attention")!;
    expect(attentionChange).toMatchObject({
      sourceId: attentionItem.attentionId, kind: "attention_approval", priority: "urgent",
      decisionRequired: true, openIntent: null, visibility: "owner", revision: "open:1",
    });
    const wire = JSON.stringify(page);
    for (const marker of [
      "TOPSECRET_CWD_MERGE", "TOPSECRET_Q_MERGE", "\"cwd\"", "\"questions\"", "\"error\"",
      "\"toolName\"", "\"reason\"", "\"sessionId\"", "\"status\"",
    ]) {
      expect(wire).not.toContain(marker);
    }
  });

  it("memory suggestion: fields, label, summary and guarded open_thread intent", () => {
    const { companion } = openStores();
    const turn = seedProposal(companion, "req-ledger-memory", { kind: "memory", text: "记住我喜欢乌龙茶" });
    const page = serviceWith({
      pendingProposals: () => companion.pendingProposals({ limit: 50 }), now: () => T0,
    }).list();
    expect(page.total).toBe(1);
    const change = page.changes[0]!;
    expect(change).toMatchObject({
      source: "memory_suggestion", sourceId: turn.assistant.id, kind: "memory_suggestion",
      priority: "normal", decisionRequired: true, visibility: "owner", revision: 1,
    });
    expect(change.title).toBe("记忆建议：记住我喜欢乌龙茶");
    expect(change.summary).toBe("记住我喜欢乌龙茶");
    expect(change.createdAt).toBe(change.updatedAt);
    expect(Number.isFinite(Date.parse(change.createdAt))).toBe(true);
    expect(change.openIntent).toEqual({ kind: "open_thread", threadId: turn.thread.id });
    expect(change.changeId).toBe(expectedChangeId("memory_suggestion", turn.assistant.id, 1));
  });

  it("memory proposal kinds get distinct labels; an unsafe thread id becomes a null openIntent", () => {
    const proposals = [
      fakeMemory({ messageId: "cm_a", kind: "commitment", text: "周五前交稿", threadId: "ct_ok_thread" }),
      fakeMemory({ messageId: "cm_b", kind: "reflection", text: "复盘这周", threadId: "not-a-thread" }),
      fakeMemory({ messageId: "cm_c", threadId: "ct_" + "x".repeat(300), text: "边界" }),
    ];
    const page = serviceWith({ pendingProposals: () => proposals as never, now: () => T0 }).list();
    expect(page.total).toBe(3);
    const byId = new Map(page.changes.map((change) => [change.sourceId, change]));
    expect(byId.get("cm_a")).toMatchObject({
      title: "约定建议：周五前交稿", openIntent: { kind: "open_thread", threadId: "ct_ok_thread" },
    });
    expect(byId.get("cm_b")).toMatchObject({ title: "反思建议：复盘这周", openIntent: null });
    expect(byId.get("cm_c")?.openIntent).toBeNull();
  });

  it("memory text is cleaned (controls, bidi, whitespace), redacted (paths/credentials) and capped", () => {
    const rawText = `记一下\u0000\n\u202e秘密   sk-abcdefghijklmnop 与 C:\\secret\\report.txt ${"长".repeat(300)}`;
    const page = serviceWith({
      pendingProposals: () => [fakeMemory({ text: rawText })] as never, now: () => T0,
    }).list();
    const change = page.changes[0]!;
    expect(Array.from(change.title).length).toBeLessThanOrEqual(160);
    expect(Array.from(change.summary ?? "").length).toBeLessThanOrEqual(240);
    expect(change.title.startsWith("记忆建议：记一下 秘密")).toBe(true);
    for (const text of [change.title, change.summary ?? ""]) {
      expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]/);
      expect(text).not.toContain("sk-abcdefghijklmnop");
      expect(text).not.toContain("C:\\secret");
      expect(text).toContain("[已隐藏]");
      expect(text).toContain("[路径已隐藏]");
    }
    expect(change.title.endsWith("…")).toBe(true);
    expect(change.summary?.endsWith("…")).toBe(true);
    expect(Array.from(change.title).length).toBe(160);
    expect(Array.from(change.summary ?? "").length).toBe(240);
  });

  it("reflects the live CompanionStore pending set: saving a record removes the suggestion without ledger writes", () => {
    const { companion } = openStores();
    const turn = seedProposal(companion, "req-ledger-live", { kind: "memory", text: "会前准备材料" });
    const service = serviceWith({
      pendingProposals: () => companion.pendingProposals({ limit: 50 }), now: () => T0,
    });
    expect(service.list().changes.map((change) => change.sourceId)).toEqual([turn.assistant.id]);
    companion.saveRecord({ kind: "memory", text: "会前准备材料", messageId: turn.assistant.id });
    const after = service.list();
    expect(after.changes).toEqual([]);
    expect(after.total).toBe(0);
    expect(after.cursor).toBe(companionChangeSnapshotCursor([]));
  });
});

describe("CompanionChangeLedgerService — session alerts", () => {
  function seedEveryAlertKind(): { alerts: DshSessionAlerts; now: () => number } {
    let current = 1_000_000;
    const alerts = new DshSessionAlerts({ now: () => current });
    const advance = () => { current += 1_000; return current; };
    alerts.onTurnEnd({
      sessionId: "session-done", turn: 1, title: "整理航标资料",
      cwd: "C:\\TOPSECRET_CWD_DONE", reason: { kind: "completed" },
    });
    advance();
    alerts.onError({
      sessionId: "session-error", turn: 2, title: "出海检查",
      cwd: "C:\\TOPSECRET_CWD_ERROR", error: new Error("TOPSECRET_ERR_MESSAGE"),
    });
    advance();
    alerts.onQuestionRequest({
      sessionId: "session-answer", title: "潮汐问答", cwd: "C:\\TOPSECRET_CWD_ANSWER",
      wait: { callId: "call-answer-1" },
      questions: [{
        id: "q-1", header: "TOPSECRET_Q_HEADER", question: "TOPSECRET_Q_BODY 是否继续？",
        options: [{ label: "TOPSECRET_OPTION_A" }, { label: "继续" }], multiSelect: false,
      }],
    });
    advance();
    alerts.onApprovalRequest({
      sessionId: "session-approval", title: "审批提醒", cwd: "C:\\TOPSECRET_CWD_APPROVAL",
      callId: "call-approval-1", toolName: "TOPSECRET_TOOL_NAME", reason: "TOPSECRET_REASON",
    });
    advance();
    alerts.onTurnEnd({
      sessionId: "session-interrupted", turn: 3,
      cwd: "C:\\TOPSECRET_CWD_INTERRUPTED", reason: { kind: "aborted" },
    });
    advance();
    alerts.onQuestionRequest({
      sessionId: "session-resolved", title: "已解决会话", cwd: "C:\\TOPSECRET_CWD_RESOLVED",
      callId: "call-resolved-1", questions: [{ id: "q-r", question: "TOPSECRET_Q_RESOLVED" }],
    });
    expect(alerts.resolvePending("waiting_answer", "call-resolved-1")).toBe(true);
    return { alerts, now: () => current };
  }

  it("projects only active alerts with fixed kind/priority/decision mapping and no sensitive fields", () => {
    const { alerts, now } = seedEveryAlertKind();
    const page = serviceWith({ sessionAlerts: () => alerts.activeItems(), now }).list();
    expect(page.total).toBe(5); // resolved tombstone excluded
    expect(page.changes.map((change) => change.kind)).toEqual([
      "session_waiting_approval", "session_waiting_answer", "session_error", "session_interrupted", "session_completed",
    ]);
    expect(page.changes.map((change) => change.priority)).toEqual(["urgent", "high", "high", "normal", "low"]);
    expect(page.changes.map((change) => change.decisionRequired)).toEqual([true, true, false, false, false]);
    expect(page.changes.map((change) => change.summary)).toEqual([
      "等待你的审批", "等待你的回答", "本轮出现错误", "本轮任务已中断", "本轮任务已完成",
    ]);
    expect(page.changes.map((change) => change.title)).toEqual([
      "审批提醒", "潮汐问答", "出海检查", "未命名会话 · 本轮任务已中断", "整理航标资料",
    ]);
    for (const change of page.changes) {
      expect(change.source).toBe("session_alert");
      expect(change.visibility).toBe("owner");
      expect(change.revision).toBe(1);
      expect(change.openIntent?.kind).toBe("open_session");
      expect(Number.isFinite(Date.parse(change.createdAt))).toBe(true);
      expect(Number.isFinite(Date.parse(change.updatedAt))).toBe(true);
    }
    expect(page.changes[0]!.openIntent).toEqual({ kind: "open_session", hostSessionId: "session-approval" });
    expect(page.changes[0]!.changeId).toBe(expectedChangeId("session_alert", page.changes[0]!.sourceId, 1));
    const wire = JSON.stringify(page);
    for (const marker of [
      "TOPSECRET_CWD", "TOPSECRET_ERR_MESSAGE", "TOPSECRET_Q_HEADER", "TOPSECRET_Q_BODY",
      "TOPSECRET_OPTION_A", "TOPSECRET_Q_RESOLVED", "TOPSECRET_TOOL_NAME", "TOPSECRET_REASON",
      "call-resolved-1", "session-resolved", "\"cwd\"", "\"questions\"", "\"error\"",
      "\"toolName\"", "\"reason\"", "\"sessionId\"", "\"status\"", "\"pendingRef\"", "\"key\"",
    ]) {
      expect(wire).not.toContain(marker);
    }
  });

  it("guards openIntent, cleans/limits titles and drops malformed or resolved alerts", () => {
    const raw = [
      fakeAlert({
        id: "alert-unsafe-id", title: "标题\u0000一\n二\u202e", sessionId: "bad / id with space", revision: 3,
      }),
      fakeAlert({
        id: "alert-long", kind: "interrupted", title: "长".repeat(300), sessionId: "session-ok",
        createdAt: 1_766_300_001_000, updatedAt: 1_766_300_002_000,
      }),
      fakeAlert({ id: "tombstone", status: "resolved", resolvedAt: 1 }),
      fakeAlert({ id: "bad-kind", kind: "made_up" }),
      fakeAlert({ id: "bad-revision", revision: "1" }),
      fakeAlert({ id: "bad-created", createdAt: Number.NaN }),
      fakeAlert({ id: "bad-updated", updatedAt: Number.POSITIVE_INFINITY }),
      { ...fakeAlert({ id: "getter-boom" }), get id(): string { throw new Error("boom"); } },
      null,
      "not-an-object",
    ];
    const page = serviceWith({ sessionAlerts: () => raw as never, now: () => T0 }).list();
    expect(page.total).toBe(2);
    const unsafe = page.changes.find((change) => change.sourceId === "alert-unsafe-id")!;
    expect(unsafe.openIntent).toBeNull();
    expect(unsafe.title).toBe("标题 一 二");
    const long = page.changes.find((change) => change.sourceId === "alert-long")!;
    expect(Array.from(long.title).length).toBe(160);
    expect(long.title.endsWith("…")).toBe(true);
    expect(long.openIntent).toEqual({ kind: "open_session", hostSessionId: "session-ok" });
    expect(long.revision).toBe(1);
    expect(Date.parse(long.updatedAt)).toBeGreaterThan(Date.parse(long.createdAt));
  });

  it("changeId is stable for unchanged data across time and changes with the alert revision", () => {
    let now = 5_000;
    const alerts = new DshSessionAlerts({ now: () => now });
    alerts.onQuestionRequest({
      sessionId: "session-rev", callId: "call-rev", title: "旧标题", questions: [{ question: "继续？" }],
    });
    const at = (value: number) => serviceWith({ sessionAlerts: () => alerts.activeItems(), now: () => value }).list();
    const firstPage = at(5_000);
    const sameDataLaterPage = at(9_999_999);
    const first = firstPage.changes[0]!;
    const sameDataLater = sameDataLaterPage.changes[0]!;
    expect(first.revision).toBe(1);
    expect(sameDataLater.changeId).toBe(first.changeId);
    expect(sameDataLaterPage.cursor).toBe(firstPage.cursor);
    expect(first.changeId).toBe(expectedChangeId("session_alert", first.sourceId, 1));

    now += 1_000;
    alerts.onQuestionRequest({
      sessionId: "session-rev", callId: "call-rev", title: "新标题", questions: [{ question: "继续？" }],
    });
    const updated = at(now).changes[0]!;
    expect(updated.revision).toBe(2);
    expect(updated.title).toBe("新标题");
    expect(updated.changeId).not.toBe(first.changeId);
    expect(updated.changeId).toBe(expectedChangeId("session_alert", updated.sourceId, 2));
    expect(updated.createdAt).toBe(first.createdAt);
    expect(updated.updatedAt).not.toBe(first.updatedAt);
  });
});

describe("CompanionChangeLedgerService — attention queue", () => {
  it("keeps only open/delivered/snoozed/escalated from a real M5AttentionStore and excludes acked/dismissed/expired/suppressed", () => {
    const { db, attention } = openStores();
    const statuses = ["open", "delivered", "acked", "snoozed", "dismissed", "escalated", "expired", "suppressed"] as const;
    const byStatus = new Map<string, string>();
    for (const status of statuses) {
      const item = seedAttention(attention, {
        reason: `状态 ${status}`, dedupKey: `ledger:status:${status}`, topicKey: `ledger:status:${status}`,
      }).item;
      byStatus.set(status, item.attentionId);
    }
    for (const status of statuses) {
      if (status === "open") continue;
      db.prepare("UPDATE sf_attention SET status=? WHERE attention_id=?").run(status, byStatus.get(status)!);
    }
    const service = serviceWith({
      attention: { list: () => attention.listAttentionItems({ limit: 200 }) },
      now: () => Date.now(),
    });
    const page = service.list();
    expect(page.total).toBe(4);
    expect(page.changes.map((change) => change.sourceId).sort()).toEqual(
      [byStatus.get("open"), byStatus.get("delivered"), byStatus.get("snoozed"), byStatus.get("escalated")].sort(),
    );
    expect(page.changes.map((change) => change.revision).sort()).toEqual([
      "delivered:1", "escalated:1", "open:1", "snoozed:1",
    ]);
    for (const change of page.changes) {
      expect(change.source).toBe("attention");
      expect(change.kind).toBe("attention_alert");
      expect(change.openIntent).toBeNull();
      expect(change.visibility).toBe("owner");
    }
    expect(page.changes.some((change) => change.title.startsWith("状态 "))).toBe(true);
  });

  it("excludes expiresAt <= now, keeps null/absent/future expiry, and drops malformed expiry", () => {
    const items = [
      fakeAttention({ attentionId: "att-expired", expiresAt: "2026-12-21T23:59:59.999Z" }),
      fakeAttention({ attentionId: "att-exact-now", expiresAt: new Date(T0).toISOString() }),
      fakeAttention({ attentionId: "att-future", expiresAt: "2026-12-22T00:00:00.001Z" }),
      fakeAttention({ attentionId: "att-null", expiresAt: null }),
      fakeAttention({ attentionId: "att-absent", expiresAt: undefined as never }),
      fakeAttention({ attentionId: "att-bad-expiry", expiresAt: "not-a-date" }),
      fakeAttention({ attentionId: "att-number-expiry", expiresAt: 123 as never }),
    ];
    const page = serviceWith({ attention: { list: () => items }, now: () => T0 }).list();
    expect(page.changes.map((change) => change.sourceId).sort()).toEqual(["att-absent", "att-future", "att-null"]);
  });

  it("maps attention kind/priority/decision, names kind attention_<kind>, and keeps summaries reason-free", () => {
    const items = [
      fakeAttention({ attentionId: "att-approval", kind: "approval", priority: 20, reason: "请审批发布", dedupCount: 3 }),
      fakeAttention({ attentionId: "att-review", kind: "review", priority: 60, reason: "请审阅方案" }),
      fakeAttention({ attentionId: "att-ready", kind: "ready", priority: 80, reason: "可以验收了" }),
      fakeAttention({ attentionId: "att-stuck", kind: "stuck", priority: 90, reason: "任务卡住了" }),
      fakeAttention({ attentionId: "att-digest", kind: "digest", priority: 100, reason: "今日摘要" }),
      fakeAttention({ attentionId: "att-done", kind: "done", priority: 101, reason: "已经完成" }),
      fakeAttention({ attentionId: "att-alert", kind: "alert", priority: 0, reason: "紧急提醒" }),
    ];
    const page = serviceWith({ attention: { list: () => items }, now: () => T0 }).list();
    expect(page.total).toBe(7);
    const byId = new Map(page.changes.map((change) => [change.sourceId, change]));
    expect(byId.get("att-approval")).toMatchObject({
      kind: "attention_approval", priority: "urgent", decisionRequired: true,
      revision: "open:3", summary: "注意力提醒 · 待审批", openIntent: null,
    });
    expect(byId.get("att-review")).toMatchObject({ kind: "attention_review", priority: "high", decisionRequired: true });
    expect(byId.get("att-ready")).toMatchObject({ kind: "attention_ready", priority: "high", decisionRequired: true });
    expect(byId.get("att-stuck")).toMatchObject({ kind: "attention_stuck", priority: "normal", decisionRequired: false });
    expect(byId.get("att-digest")).toMatchObject({ kind: "attention_digest", priority: "normal", decisionRequired: false });
    expect(byId.get("att-done")).toMatchObject({ kind: "attention_done", priority: "low", decisionRequired: false });
    expect(byId.get("att-alert")).toMatchObject({ kind: "attention_alert", priority: "urgent", decisionRequired: false });
    expect(byId.get("att-approval")!.changeId).toBe(
      expectedChangeId("attention", "att-approval", "open:3"),
    );
    for (const change of page.changes) {
      expect(change.createdAt).toBe("2026-12-21T08:00:00.000Z");
      expect(change.updatedAt).toBe(change.createdAt);
      expect(change.summary).not.toContain(change.title);
      expect(change.openIntent).toBeNull();
    }
  });

  it("cleans/redacts/truncates attention reason titles while the summary stays a fixed label", () => {
    const reason = `请审批\u0000\n任务 sk-abcdefghijklmnop 路径 C:\\secret\\a.txt ${"长".repeat(300)}`;
    const page = serviceWith({
      attention: { list: () => [fakeAttention({ kind: "approval", reason })] }, now: () => T0,
    }).list();
    const change = page.changes[0]!;
    expect(Array.from(change.title).length).toBeLessThanOrEqual(160);
    expect(change.title.startsWith("请审批 任务")).toBe(true);
    expect(change.title).not.toContain("sk-abcdefghijklmnop");
    expect(change.title).not.toContain("C:\\secret");
    expect(change.title).toContain("[已隐藏]");
    expect(change.title).toContain("[路径已隐藏]");
    expect(change.summary).toBe("注意力提醒 · 待审批");
  });

  it("attention revision changes (status or dedupCount) change changeId deterministically", () => {
    const one = serviceWith({
      attention: { list: () => [fakeAttention({ attentionId: "att-rev", status: "open", dedupCount: 1 })] },
      now: () => T0,
    }).list().changes[0]!;
    const two = serviceWith({
      attention: { list: () => [fakeAttention({ attentionId: "att-rev", status: "open", dedupCount: 2 })] },
      now: () => T0,
    }).list().changes[0]!;
    const delivered = serviceWith({
      attention: { list: () => [fakeAttention({ attentionId: "att-rev", status: "delivered", dedupCount: 1 })] },
      now: () => T0,
    }).list().changes[0]!;
    expect(one.changeId).toBe(expectedChangeId("attention", "att-rev", "open:1"));
    expect(two.changeId).toBe(expectedChangeId("attention", "att-rev", "open:2"));
    expect(delivered.changeId).toBe(expectedChangeId("attention", "att-rev", "delivered:1"));
    expect(new Set([one.changeId, two.changeId, delivered.changeId]).size).toBe(3);
  });
});

describe("CompanionChangeLedgerService — ordering, pagination, dedupe", () => {
  function orderingSources() {
    const memories = [
      fakeMemory({ messageId: "cm_dec_normal", text: "较新的记忆建议", createdAt: "2026-12-21T08:00:00.000Z" }),
      fakeMemory({ messageId: "cm_dec_normal_2", text: "同一时刻的记忆建议", createdAt: "2026-12-21T08:00:00.000Z" }),
      fakeMemory({ messageId: "cm_dec_normal_old", text: "较旧的记忆建议", createdAt: "2026-12-21T07:00:00.000Z" }),
    ];
    const alerts = [
      fakeAlert({
        id: "session_high_dec", kind: "waiting_answer", title: "要回答", sessionId: "session-a",
        createdAt: Date.parse("2026-12-21T10:00:00.000Z"), updatedAt: Date.parse("2026-12-21T10:00:00.000Z"),
      }),
      fakeAlert({
        id: "session_err", kind: "error", title: "出错", sessionId: "session-b",
        createdAt: Date.parse("2026-12-21T12:30:00.000Z"), updatedAt: Date.parse("2026-12-21T12:30:00.000Z"),
      }),
      fakeAlert({
        id: "session_normal", kind: "interrupted", title: "中断", sessionId: "session-c",
        createdAt: Date.parse("2026-12-21T11:00:00.000Z"), updatedAt: Date.parse("2026-12-21T11:00:00.000Z"),
      }),
      fakeAlert({
        id: "session_low", kind: "completed", title: "完成", sessionId: "session-d",
        createdAt: Date.parse("2026-12-21T12:00:00.000Z"), updatedAt: Date.parse("2026-12-21T12:00:00.000Z"),
      }),
    ];
    const attention = [
      fakeAttention({
        attentionId: "att_high_dec", kind: "approval", priority: 20,
        createdAt: "2026-12-21T09:00:00.000Z", reason: "待审批",
      }),
      fakeAttention({ attentionId: "att_normal", priority: 100, createdAt: "2026-12-21T13:00:00.000Z", reason: "普通" }),
      fakeAttention({ attentionId: "att_low", priority: 500, createdAt: "2026-12-21T14:00:00.000Z", reason: "较低" }),
    ];
    return { memories, alerts, attention };
  }

  it("sorts decisionRequired first, then urgency, updatedAt/createdAt desc, then changeId asc", () => {
    const { memories, alerts, attention } = orderingSources();
    const page = serviceWith({
      pendingProposals: () => memories as never,
      sessionAlerts: () => alerts as never,
      attention: { list: () => attention },
      now: () => T0,
    }).list();
    const ids = ["cm_dec_normal", "cm_dec_normal_2", "cm_dec_normal_old"].map(
      (id) => expectedChangeId("memory_suggestion", id, 1),
    ).sort();
    expect(page.changes.map((change) => change.sourceId)).toEqual([
      "att_high_dec",
      "session_high_dec",
      ids[0] === expectedChangeId("memory_suggestion", "cm_dec_normal", 1) ? "cm_dec_normal" : "cm_dec_normal_2",
      ids[0] === expectedChangeId("memory_suggestion", "cm_dec_normal", 1) ? "cm_dec_normal_2" : "cm_dec_normal",
      "cm_dec_normal_old",
      "session_err",
      "att_normal",
      "session_normal",
      "att_low",
      "session_low",
    ]);
    expect(page.total).toBe(10);
    const priorities = page.changes.map((change) => change.priority);
    expect(priorities).toEqual([
      "urgent", "high", "normal", "normal", "normal", "high", "normal", "normal", "low", "low",
    ]);
    // Independent of provider ordering.
    const reversed = serviceWith({
      pendingProposals: () => [...memories].reverse() as never,
      sessionAlerts: () => [...alerts].reverse() as never,
      attention: { list: () => [...attention].reverse() },
      now: () => T0 + 123_456,
    }).list();
    expect(reversed.changes.map((change) => change.sourceId)).toEqual(page.changes.map((change) => change.sourceId));
    expect(reversed.cursor).toBe(page.cursor);
  });

  it("paginates with total/hasMore, clamps limit to 1..100 and offset >= 0, and keeps the full-snapshot cursor", () => {
    const many = Array.from({ length: 105 }, (_, index) => fakeMemory({
      messageId: `cm_page_${String(index).padStart(3, "0")}`,
      text: `分页建议 ${index}`,
      createdAt: new Date(Date.parse("2026-12-21T08:00:00.000Z") + index * 1000).toISOString(),
    }));
    const service = serviceWith({ pendingProposals: () => many as never, now: () => T0 });
    const all = service.list();
    expect(all.total).toBe(105);
    expect(all.limit).toBe(50);
    expect(all.offset).toBe(0);
    expect(all.changes).toHaveLength(50);
    expect(all.hasMore).toBe(true);

    const clampedLow = service.list({ limit: 0 });
    expect(clampedLow.limit).toBe(1);
    expect(clampedLow.changes).toHaveLength(1);
    expect(clampedLow.hasMore).toBe(true);
    const clampedHigh = service.list({ limit: 999 });
    expect(clampedHigh.limit).toBe(100);
    expect(clampedHigh.changes).toHaveLength(100);
    expect(clampedHigh.hasMore).toBe(true);
    const fractional = service.list({ limit: 2.9 });
    expect(fractional.limit).toBe(2);
    expect(fractional.changes).toHaveLength(2);

    const page1 = service.list({ limit: 2, offset: 0 });
    const page2 = service.list({ limit: 2, offset: 2 });
    expect(page1.changes.map((change) => change.sourceId)).toEqual(
      all.changes.slice(0, 2).map((change) => change.sourceId),
    );
    expect(page2.changes.map((change) => change.sourceId)).toEqual(
      all.changes.slice(2, 4).map((change) => change.sourceId),
    );
    expect(page2).toMatchObject({ total: 105, limit: 2, offset: 2, hasMore: true });
    expect(page2.cursor).toBe(all.cursor);
    expect(page1.cursor).toBe(all.cursor);
    expect(clampedHigh.cursor).toBe(all.cursor);

    const tail = service.list({ limit: 10, offset: 103 });
    expect(tail.changes).toHaveLength(2);
    expect(tail.hasMore).toBe(false);
    const beyond = service.list({ limit: 10, offset: 500 });
    expect(beyond.changes).toEqual([]);
    expect(beyond.hasMore).toBe(false);
    expect(beyond.total).toBe(105);
    expect(beyond.cursor).toBe(all.cursor);

    const negative = service.list({ limit: Number.NaN, offset: -10 });
    expect(negative.limit).toBe(50);
    expect(negative.offset).toBe(0);
  });

  it("cursor is a deterministic full-snapshot token: stable for empty data, order-independent, and changes with the snapshot", () => {
    const emptyService = serviceWith({ now: () => T0 });
    const empty = emptyService.list();
    expect(empty.changes).toEqual([]);
    expect(empty.total).toBe(0);
    expect(empty.cursor).toBe(`cur_${sha256Hex("").slice(0, 32)}`);
    expect(empty.cursor).toBe(companionChangeSnapshotCursor([]));
    expect(emptyService.list().cursor).toBe(empty.cursor);
    expect(serviceWith({ pendingProposals: () => [], sessionAlerts: () => [], attention: { list: () => [] }, now: () => T0 }).list().cursor)
      .toBe(empty.cursor);

    const items = [
      fakeMemory({ messageId: "cm_cur_a", createdAt: "2026-12-21T08:00:00.000Z" }),
      fakeMemory({ messageId: "cm_cur_b", createdAt: "2026-12-21T09:00:00.000Z" }),
      fakeMemory({ messageId: "cm_cur_c", createdAt: "2026-12-21T10:00:00.000Z" }),
    ];
    const first = serviceWith({ pendingProposals: () => items as never, now: () => T0 }).list();
    const reversed = serviceWith({
      pendingProposals: () => [...items].reverse() as never, now: () => T0 + 60_000,
    }).list();
    expect(first.cursor).toMatch(/^cur_[0-9a-f]{32}$/);
    expect(reversed.cursor).toBe(first.cursor);
    expect(reversed.changes.map((change) => change.sourceId)).toEqual(first.changes.map((change) => change.sourceId));
    expect(serviceWith({ pendingProposals: () => items as never, now: () => T0 }).list({ limit: 1 }).cursor)
      .toBe(first.cursor);
    const added = serviceWith({
      pendingProposals: () => [...items, fakeMemory({ messageId: "cm_cur_d" })] as never, now: () => T0,
    }).list();
    expect(added.cursor).not.toBe(first.cursor);
  });

  it("deduplicates same source+sourceId deterministically: highest numeric revision, newest updatedAt, then changeId", () => {
    const rev1 = fakeAlert({ id: "dup-alert", revision: 1, title: "旧版本", createdAt: 1_000, updatedAt: 3_000 });
    const rev2 = fakeAlert({ id: "dup-alert", revision: 2, title: "新版本", createdAt: 1_000, updatedAt: 2_000 });
    const attOpen = fakeAttention({ attentionId: "dup-att", status: "open", dedupCount: 1 });
    const attDelivered = fakeAttention({ attentionId: "dup-att", status: "delivered", dedupCount: 2 });
    const memory = fakeMemory({ messageId: "dup-memory" });

    const forward = serviceWith({
      pendingProposals: () => [memory, { ...memory }] as never,
      sessionAlerts: () => [rev1, rev2] as never,
      attention: { list: () => [attOpen, attDelivered] },
      now: () => T0,
    }).list();
    const backward = serviceWith({
      pendingProposals: () => [{ ...memory }, memory] as never,
      sessionAlerts: () => [rev2, rev1] as never,
      attention: { list: () => [attDelivered, attOpen] },
      now: () => T0,
    }).list();
    expect(forward.total).toBe(3);
    expect(forward.changes.map((change) => `${change.source}:${change.sourceId}`).sort()).toEqual([
      "attention:dup-att", "memory_suggestion:dup-memory", "session_alert:dup-alert",
    ]);
    const alertChange = forward.changes.find((change) => change.source === "session_alert")!;
    expect(alertChange.revision).toBe(2);
    expect(alertChange.title).toBe("新版本");
    expect(alertChange.changeId).toBe(expectedChangeId("session_alert", "dup-alert", 2));
    expect(backward.changes.map((change) => change.changeId)).toEqual(forward.changes.map((change) => change.changeId));
    expect(backward.cursor).toBe(forward.cursor);
    expect(backward.changes.find((change) => change.source === "attention")!.changeId).toBe(
      forward.changes.find((change) => change.source === "attention")!.changeId,
    );
  });
});

describe("CompanionChangeLedgerService — safety, warnings and read-only behavior", () => {
  it("drops malformed items and tolerates hostile getters without dropping valid entries", () => {
    const hostile = { messageId: "cm_hostile", threadId: "ct_x", kind: "memory", text: "有效建议", createdAt: "2026-12-20T00:00:00.000Z" };
    Object.defineProperty(hostile, "text", { get() { throw new Error("boom"); } });
    const pending = [
      null, 42, "x", {}, { messageId: "cm_no_date", threadId: "ct_x", kind: "memory", text: "坏日期", createdAt: "not-a-date" },
      hostile,
      fakeMemory({ messageId: "cm_ok", text: "有效建议" }),
    ];
    const alerts = [
      fakeAlert({ id: "alert-ok" }),
      fakeAlert({ id: "alert-not-active", status: "resolved" }),
      fakeAlert({ id: "alert-bad-kind", kind: "bogus" }),
      fakeAlert({ id: "alert-bad-rev", revision: -1 }),
      null, 7,
    ];
    const attention = [
      fakeAttention({ attentionId: "att-ok" }),
      fakeAttention({ attentionId: "att-acked", status: "acked" }),
      fakeAttention({ attentionId: "att-nan", priority: Number.NaN }),
      fakeAttention({ attentionId: "att-bad-date", createdAt: "nope" }),
      fakeAttention({ attentionId: "att-bad-count", dedupCount: -1 }),
      fakeAttention({ attentionId: "att-bad-kind", kind: "unknown-kind" as never }),
      { ...fakeAttention({ attentionId: "att-hostile" }), get attentionId(): string { throw new Error("boom"); } },
    ];
    const page = serviceWith({
      pendingProposals: () => pending as never,
      sessionAlerts: () => alerts as never,
      attention: { list: () => attention },
      now: () => T0,
    }).list();
    expect(page.total).toBe(3);
    expect(page.changes.map((change) => `${change.source}:${change.sourceId}`).sort()).toEqual([
      "attention:att-ok", "memory_suggestion:cm_ok", "session_alert:alert-ok",
    ]);
    expect(page.warnings).toEqual([]);
  });

  it("converts a throwing or non-array provider into the fixed source_unavailable warning without leaking its error", () => {
    const alert = new DshSessionAlerts({ now: () => 2_000 });
    alert.onTurnEnd({ sessionId: "session-warn", turn: 1, title: "仍然可用", reason: { kind: "completed" } });
    const page = serviceWith({
      pendingProposals: () => { throw new Error("TOPSECRET_PROVIDER_DETAIL sk-abcdefghijklmnop"); },
      sessionAlerts: () => alert.activeItems(),
      attention: { list: () => ({ not: "an array" }) as never },
      now: () => T0,
    }).list();
    expect(page.total).toBe(1);
    expect(page.changes[0]!.sourceId).toContain("session-warn");
    expect(page.warnings).toEqual(["source_unavailable"]);
    expect(JSON.stringify(page)).not.toContain("TOPSECRET_PROVIDER_DETAIL");
    expect(JSON.stringify(page)).not.toContain("sk-abcdefghijklmnop");

    const onlyPendingBad = serviceWith({ pendingProposals: () => undefined as never, now: () => T0 }).list();
    expect(onlyPendingBad.changes).toEqual([]);
    expect(onlyPendingBad.warnings).toEqual(["source_unavailable"]);
    expect(onlyPendingBad.cursor).toBe(companionChangeSnapshotCursor([]));
  });

  it("missing sources are empty with no warning; throwing now falls back safely", () => {
    for (const service of [serviceWith({}), serviceWith({ pendingProposals: undefined, sessionAlerts: undefined, attention: undefined })]) {
      const page = service.list();
      expect(page.total).toBe(0);
      expect(page.changes).toEqual([]);
      expect(page.warnings).toEqual([]);
      expect(page.limit).toBe(50);
      expect(page.offset).toBe(0);
      expect(page.hasMore).toBe(false);
      expect(page.cursor).toBe(`cur_${sha256Hex("").slice(0, 32)}`);
      expect(Number.isFinite(Date.parse(page.generatedAt))).toBe(true);
    }
    const page = serviceWith({ now: () => { throw new Error("TOPSECRET_CLOCK"); }, pendingProposals: () => [fakeMemory()] as never }).list();
    expect(page.total).toBe(1);
    expect(Number.isFinite(Date.parse(page.generatedAt))).toBe(true);
  });

  it("is strictly read-only: repeated reads leave SQLite contents and in-memory alerts identical and call no mutators", () => {
    const { db, companion, attention } = openStores();
    const turn = seedProposal(companion, "req-ledger-readonly", { kind: "memory", text: "只读检查" });
    attention.enqueueAttention({
      kind: "approval", targetKind: "human", targetId: "owner", sourceKind: "ledger-test",
      sourceId: "src-ro", priority: 20, deliveryMode: "immediate", reason: "请确认只读检查",
      dedupKey: "ledger:ro", topicKey: "ledger:ro",
    });
    let now = 10_000;
    const alerts = new DshSessionAlerts({ now: () => now });
    alerts.onQuestionRequest({
      sessionId: "session-readonly", callId: "call-readonly", title: "只读会话", questions: [{ question: "继续？" }],
    });
    const service = serviceWith({
      pendingProposals: () => companion.pendingProposals({ limit: 50 }),
      sessionAlerts: () => alerts.activeItems(),
      attention: { list: () => attention.listAttentionItems({ limit: 200 }) },
      now: () => T0,
    });
    const dump = () => ({
      threads: db.prepare("SELECT * FROM sf_companion_threads ORDER BY rowid").all(),
      messages: db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all(),
      records: db.prepare("SELECT * FROM sf_companion_records ORDER BY seq").all(),
      attention: db.prepare("SELECT * FROM sf_attention ORDER BY attention_id").all(),
      attentionStates: db.prepare("SELECT * FROM sf_attention_states ORDER BY rowid").all(),
      totalChanges: Number(db.prepare("SELECT total_changes() AS n").get()?.n),
    });
    const before = dump();
    const alertsBefore = JSON.stringify(alerts.activeItems());
    const alertSizeBefore = alerts.size;
    const mutations = [
      vi.spyOn(alerts, "resolvePending"), vi.spyOn(alerts, "reconcilePending"),
      vi.spyOn(alerts, "clear"), vi.spyOn(alerts, "clearSession"),
      vi.spyOn(alerts, "onTurnEnd"), vi.spyOn(alerts, "onError"),
      vi.spyOn(alerts, "onQuestionRequest"), vi.spyOn(alerts, "onApprovalRequest"),
      vi.spyOn(companion, "saveRecord"), vi.spyOn(companion, "deleteRecord"),
      vi.spyOn(attention, "enqueueAttention"), vi.spyOn(attention, "updateAttentionStatus"),
    ];
    const pages = [service.list(), service.list({ limit: 1, offset: 0 }), service.list({ limit: 2, offset: 1 }), service.list()];
    expect(pages[0]!.total).toBe(3);
    expect(pages[0]!.changes.map((change) => change.sourceId)).toEqual(expect.arrayContaining([
      turn.assistant.id, alerts.activeItems()[0]!.id,
    ]));
    for (const spy of mutations) expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(alerts.activeItems())).toBe(alertsBefore);
    expect(alerts.size).toBe(alertSizeBefore);
    expect(dump()).toEqual(before);
    expect(turn.assistant.id.length).toBeGreaterThan(0);
    now += 1;
  });
});
