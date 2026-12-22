/**
 * Phase II P2 — owner-gated pending ordinary-proposal inbox: store query, home snapshot and
 * the existing owner-auth /proposal decision route (fixtures only; no production IDs or text).
 */
import { afterEach, describe, expect, it } from "vitest";
import { HomeService } from "../src/app/home-service.ts";
import type { CompanionProposal, CompanionReply } from "../src/domain/companion.ts";
import { decideDesktopProposal } from "../src/host/desktop-proposal.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function openStore(): { db: SqlDatabase; store: CompanionStore } {
  const db = openSqlite(":memory:");
  cleanups.push(() => db.close());
  return { db, store: new CompanionStore(db) };
}

function seedThread(db: SqlDatabase, id: string, title: string, at = "2026-12-21T00:00:00.000Z"): void {
  db.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES (?,?,?,?)").run(id, title, at, at);
}

interface RawMessage {
  id: string;
  threadId: string;
  role?: "user" | "assistant";
  text?: string;
  createdAt?: string;
  details?: unknown;
  requestId?: string;
}

function insertMessage(db: SqlDatabase, message: RawMessage): void {
  const details = typeof message.details === "string" || message.details == null
    ? (message.details ?? null)
    : JSON.stringify(message.details);
  db.prepare(`
    INSERT INTO sf_companion_messages(id,thread_id,request_id,request_hash,role,text,created_at,details)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(
    message.id, message.threadId, message.requestId ?? `req_${message.id}`, null,
    message.role ?? "assistant", message.text ?? "助手回复", message.createdAt ?? "2026-12-21T08:00:00.000Z", details,
  );
}

function reply(proposal: CompanionProposal, text = "助手回复"): CompanionReply {
  return { text, model: "test/one", sources: [], proposal };
}

function seedPending(store: CompanionStore, requestId: string, proposal: CompanionProposal): ReturnType<CompanionStore["commitTurn"]> {
  return store.commitTurn({ requestId, text: `请记一下：${proposal.text}`, reply: reply(proposal) });
}

function dump(db: SqlDatabase) {
  return {
    threads: db.prepare("SELECT * FROM sf_companion_threads ORDER BY rowid").all(),
    messages: db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all(),
    records: db.prepare("SELECT * FROM sf_companion_records ORDER BY seq").all(),
  };
}

function totalChanges(db: SqlDatabase): number {
  return Number(db.prepare("SELECT total_changes() AS n").get()?.n);
}

const engine = {
  getOverview: () => ({ ok: true, data: { counts: { pendingDecisions: 0, readyDecisions: 0 } } }),
  listProjects: () => ({ ok: true, data: [] }),
  getSetting: () => ({ ok: true, data: { enabled: false } }),
};

function makeHome(store: CompanionStore) {
  let llmCalls = 0;
  const llm = {
    async *stream() {
      llmCalls += 1;
      yield { type: "text-delta", delta: JSON.stringify({ text: "不应调用模型" }) };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const home = new HomeService(store, {
    engine: engine as never, llm: llm as never, agents: null, agentDefaultModel: null,
  });
  return { home, llmCalls: () => llmCalls };
}

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };

interface PanelResponse {
  status: number;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, body: null, text: "" };
  const req = { method, url, headers: { ...extraHeaders }, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number) { result.status = status; return this; },
    setHeader() { return this; },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function makeHandler(store: CompanionStore) {
  const { home, llmCalls } = makeHome(store);
  const handler = createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: engine as never,
    outbox: {} as never,
    home,
    allowUnauthenticatedLocalOwner: false,
  } as never);
  return { home, handler, llmCalls };
}

describe("CompanionStore.pendingProposals", () => {
  it("lists two production-shaped pending proposals across threads, newest first, with whitelisted fields and no DB writes", () => {
    const { db, store } = openStore();
    seedThread(db, "ct_tides", "潮汐观测计划");
    seedThread(db, "ct_weekend", "周末约定");
    insertMessage(db, { id: "cm_user_1", threadId: "ct_tides", role: "user", text: "记住潮汐航标的位置" });
    insertMessage(db, {
      id: "cm_memory_1", threadId: "ct_tides", createdAt: "2026-12-21T08:00:00.000Z",
      details: {
        localOnly: false, model: "test/one", sources: [],
        proposal: { kind: "memory", text: "潮汐航标在海岸东侧" },
      },
    });
    insertMessage(db, {
      id: "cm_commit_1", threadId: "ct_weekend", createdAt: "2026-12-21T09:30:00.000Z",
      details: {
        model: "test/one", sources: [], notice: "待确认",
        proposal: { kind: "commitment", text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z" },
      },
    });

    const before = dump(db);
    const changesBefore = totalChanges(db);
    const result = store.pendingProposals();

    expect(result).toEqual([
      {
        messageId: "cm_commit_1", threadId: "ct_weekend", threadTitle: "周末约定", kind: "commitment",
        text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z", createdAt: "2026-12-21T09:30:00.000Z",
      },
      {
        messageId: "cm_memory_1", threadId: "ct_tides", threadTitle: "潮汐观测计划", kind: "memory",
        text: "潮汐航标在海岸东侧", createdAt: "2026-12-21T08:00:00.000Z",
      },
    ]);
    expect(Object.keys(result[1]!).sort()).toEqual(["createdAt", "kind", "messageId", "text", "threadId", "threadTitle"]);
    expect("dueAt" in result[1]!).toBe(false);
    expect(dump(db)).toEqual(before);
    expect(totalChanges(db)).toBe(changesBefore);
  });

  it("excludes saved records, theme/quiet setting proposals, replies without proposals and user-role rows", () => {
    const { db, store } = openStore();
    const saved = seedPending(store, "saved-1", { kind: "memory", text: "已经被确认的记忆" });
    store.saveRecord({ kind: "memory", text: "已经被确认的记忆", messageId: saved.assistant.id });
    seedPending(store, "theme-1", { kind: "theme", theme: "dark", text: "切换到深色主题" });
    seedPending(store, "quiet-1", { kind: "quiet", quiet: true, text: "开启免打扰" });
    store.commitTurn({ requestId: "plain-1", text: "只是一句普通提问", reply: { text: "只是一句普通回答", model: null, sources: [] } });
    seedPending(store, "still-pending-1", { kind: "reflection", text: "先确认结论，再补充依据" });
    seedThread(db, "ct_user", "用户消息");
    insertMessage(db, {
      id: "cm_user_fake", threadId: "ct_user", role: "user",
      details: { proposal: { kind: "memory", text: "用户消息里的伪造建议" } },
    });

    expect(store.pendingProposals().map((item) => item.text)).toEqual(["先确认结论，再补充依据"]);
    expect(store.records()).toHaveLength(1);
  });

  it("skips invalid proposal payloads while keeping valid rows", () => {
    const { db, store } = openStore();
    seedThread(db, "ct_invalid", "格式校验");
    const invalid = [
      ["cm_bad_string", { proposal: "hello" }],
      ["cm_bad_null", { proposal: null }],
      ["cm_bad_array", { proposal: ["memory", "潮汐"] }],
      ["cm_bad_kind", { proposal: { kind: "origin", text: "不是普通建议" } }],
      ["cm_bad_kind2", { proposal: { kind: "summarize", text: "未知类型" } }],
      ["cm_bad_text", { proposal: { kind: "memory", text: 42 } }],
      ["cm_blank_text", { proposal: { kind: "memory", text: "   " } }],
      ["cm_bad_due", { proposal: { kind: "commitment", text: "到期格式坏", dueAt: "2026-02-31" } }],
      ["cm_bad_theme", { proposal: { kind: "theme", theme: "neon", text: "未知主题" } }],
      ["cm_bad_quiet", { proposal: { kind: "quiet", quiet: "yes", text: "非布尔开关" } }],
      ["cm_no_proposal", { notice: "没有建议" }],
      ["cm_bad_long", { proposal: { kind: "memory", text: "潮".repeat(4001) } }],
    ] as const;
    for (const [id, details] of invalid) insertMessage(db, { id, threadId: "ct_invalid", details });
    insertMessage(db, {
      id: "cm_valid", threadId: "ct_invalid", details: { proposal: { kind: "memory", text: "仍然有效的建议" } },
    });

    expect(() => store.pendingProposals()).not.toThrow();
    expect(store.pendingProposals().map((item) => item.messageId)).toEqual(["cm_valid"]);
  });

  it("tolerates malformed JSON and non-object details rows without dropping valid neighbours", () => {
    const { db, store } = openStore();
    seedThread(db, "ct_malformed", "坏行容错");
    db.exec("PRAGMA ignore_check_constraints=ON");
    try {
      insertMessage(db, { id: "cm_raw_bad", threadId: "ct_malformed", details: "{not-json" });
      insertMessage(db, { id: "cm_truncated", threadId: "ct_malformed", details: "{\"proposal\":" });
    } finally {
      db.exec("PRAGMA ignore_check_constraints=OFF");
    }
    for (const [id, details] of [["cm_null", "null"], ["cm_array", "[]"], ["cm_string", "\"text\""], ["cm_number", "42"]] as const) {
      insertMessage(db, { id, threadId: "ct_malformed", details });
    }
    insertMessage(db, {
      id: "cm_good", threadId: "ct_malformed", details: { proposal: { kind: "memory", text: "坏行旁边的有效建议" } },
    });

    expect(String(db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get("cm_raw_bad")?.details)).toBe("{not-json");
    let result: ReturnType<CompanionStore["pendingProposals"]> = [];
    expect(() => { result = store.pendingProposals({ limit: 50 }); }).not.toThrow();
    expect(result.map((item) => item.messageId)).toEqual(["cm_good"]);
  });

  it("bounds limit to 1..50, defaults to 10, and orders by createdAt DESC with a seq tie-break", () => {
    const { db, store } = openStore();
    seedThread(db, "ct_many", "批量建议");
    for (let i = 0; i < 55; i += 1) {
      const at = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
      insertMessage(db, {
        id: `cm_many_${String(i).padStart(2, "0")}`, threadId: "ct_many", createdAt: at,
        details: { proposal: { kind: "memory", text: `建议 ${i}` } },
      });
    }
    expect(store.pendingProposals()).toHaveLength(10);
    expect(store.pendingProposals().map((item) => item.text)).toEqual(
      Array.from({ length: 10 }, (_, k) => `建议 ${54 - k}`),
    );
    expect(store.pendingProposals({ limit: 2 }).map((item) => item.text)).toEqual(["建议 54", "建议 53"]);
    expect(store.pendingProposals({ limit: 100 })).toHaveLength(50);
    expect(store.pendingProposals({ limit: 50 })[49]?.text).toBe("建议 5");
    expect(store.pendingProposals({ limit: 0 }).map((item) => item.text)).toEqual(["建议 54"]);
    expect(store.pendingProposals({ limit: -3 }).map((item) => item.text)).toEqual(["建议 54"]);
    expect(store.pendingProposals({ limit: 2.9 }).map((item) => item.text)).toEqual(["建议 54", "建议 53"]);
    expect(store.pendingProposals({ limit: Number.NaN })).toHaveLength(10);

    const tied = openStore();
    seedThread(tied.db, "ct_tied", "同一时刻");
    insertMessage(tied.db, {
      id: "cm_first", threadId: "ct_tied", createdAt: "2026-12-21T12:00:00.000Z",
      details: { proposal: { kind: "memory", text: "先插入的建议" } },
    });
    insertMessage(tied.db, {
      id: "cm_second", threadId: "ct_tied", createdAt: "2026-12-21T12:00:00.000Z",
      details: { proposal: { kind: "memory", text: "后插入的建议" } },
    });
    expect(tied.store.pendingProposals().map((item) => item.messageId)).toEqual(["cm_second", "cm_first"]);
  });

  it("reuses proposal validation: commitment dueAt is normalized and non-commitment dueAt is dropped", () => {
    const { db, store } = openStore();
    seedThread(db, "ct_validate", "日期校验");
    insertMessage(db, {
      id: "cm_due_offset", threadId: "ct_validate", createdAt: "2026-12-21T10:00:00.000Z",
      details: { proposal: { kind: "commitment", text: "按偏移时间约定", dueAt: "2026-12-22T09:00:00+08:00" } },
    });
    insertMessage(db, {
      id: "cm_due_plain", threadId: "ct_validate", createdAt: "2026-12-21T09:00:00.000Z",
      details: { proposal: { kind: "memory", text: "记忆不带到期时间", dueAt: "2026-12-22T01:00:00.000Z" } },
    });
    insertMessage(db, {
      id: "cm_due_day", threadId: "ct_validate", createdAt: "2026-12-21T08:00:00.000Z",
      details: { proposal: { kind: "commitment", text: "仅日期的约定", dueAt: "2026-12-24" } },
    });

    const list = store.pendingProposals();
    expect(list.map((item) => item.messageId)).toEqual(["cm_due_offset", "cm_due_plain", "cm_due_day"]);
    expect(list[0]?.dueAt).toBe("2026-12-22T01:00:00.000Z");
    expect("dueAt" in list[1]!).toBe(false);
    expect(list[2]?.dueAt).toBe("2026-12-24");
  });

  it("saving keeps the stored original text/kind/dueAt, removes the item from pending and leaves details untouched", () => {
    const { db, store } = openStore();
    const originalText = "  第一行：潮汐航标在海岸东侧\n第二行：保留原有换行和 <b>不是标签</b>  ";
    const memory = seedPending(store, "save-memory", { kind: "memory", text: originalText });
    const commitment = seedPending(store, "save-commitment", {
      kind: "commitment", text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z",
    });
    const detailsBefore = String(db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get(memory.assistant.id)?.details);
    const replyBefore = store.getMessage(memory.assistant.id)!.text;

    const saved = decideDesktopProposal(store, { messageId: memory.assistant.id, decision: "save" });
    expect(saved.decision).toBe("saved");
    if (saved.decision !== "saved") throw new Error("expected save");
    expect(saved.record).toMatchObject({ kind: "memory", text: originalText, messageId: memory.assistant.id });
    expect(store.getMessage(memory.assistant.id)?.proposal).toEqual({ kind: "memory", text: originalText });
    expect(store.getMessage(memory.assistant.id)?.text).toBe(replyBefore);
    expect(String(db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get(memory.assistant.id)?.details)).toBe(detailsBefore);
    expect(store.pendingProposals().map((item) => item.messageId)).toEqual([commitment.assistant.id]);

    const savedCommitment = decideDesktopProposal(store, { messageId: commitment.assistant.id, decision: "save" });
    expect(savedCommitment.decision).toBe("saved");
    if (savedCommitment.decision !== "saved") throw new Error("expected save");
    expect(savedCommitment.record).toMatchObject({
      kind: "commitment", text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z",
      messageId: commitment.assistant.id,
    });
    expect(store.pendingProposals()).toEqual([]);
    expect(store.records()).toHaveLength(2);
  });

  it("dismiss persists one durable tombstone, removes the pending item and leaves the original message untouched", () => {
    const { db, store } = openStore();
    const turn = seedPending(store, "dismiss-1", { kind: "reflection", text: "先确认结论，再补充依据" });
    const before = dump(db);
    const result = decideDesktopProposal(store, { messageId: turn.assistant.id, decision: "dismiss" });
    expect(result).toMatchObject({ decision: "dismissed", messageId: turn.assistant.id, dismissedAt: expect.any(String) });
    expect(store.records()).toHaveLength(0);
    expect(dump(db)).toEqual(before);
    expect(store.pendingProposals()).toEqual([]);
    expect(store.getMessage(turn.assistant.id)?.proposalDismissed).toBe(true);
    expect(store.getMessage(turn.assistant.id)?.proposal).toEqual({ kind: "reflection", text: "先确认结论，再补充依据" });
    expect(db.prepare("SELECT message_id FROM sf_companion_proposal_dismissals").all())
      .toEqual([{ message_id: turn.assistant.id }]);
  });
});

describe("HomeSnapshot.pendingProposals and owner-auth home route", () => {
  it("exposes whitelisted pending summaries without conversation bodies, sources, notices or setting proposals", () => {
    const { store } = openStore();
    store.commitTurn({
      requestId: "rich-1", text: "潮汐航标在哪里？",
      reply: {
        text: "东岸的潮汐航标，等你确认后我会记住。", model: "test/one",
        sources: [{ kind: "record", id: "secret-source-id", title: "私密来源标题", excerpt: "私密来源片段" }],
        notice: "仅对话里看到的提示", proposal: { kind: "memory", text: "潮汐航标在海岸东侧" },
      },
    });
    seedPending(store, "setting-quiet", { kind: "quiet", quiet: true, text: "安静设置不该出现在汇总里" });
    seedPending(store, "setting-theme", { kind: "theme", theme: "dark", text: "主题设置不该出现在汇总里" });
    const saved = seedPending(store, "already-saved", { kind: "memory", text: "已经保存的记忆不该出现在汇总里" });
    store.saveRecord({ kind: "memory", text: "已经保存的记忆不该出现在汇总里", messageId: saved.assistant.id });

    const { home, llmCalls } = makeHome(store);
    const snapshot = home.snapshot();
    expect(Object.keys(snapshot).sort()).toEqual([
      "defaultRef", "due", "hasRuntime", "pendingProposals", "profile", "projects", "quietMode", "ready", "recent", "upcoming",
    ]);
    const pending = store.pendingProposals();
    expect(snapshot.pendingProposals).toEqual(pending);
    expect(snapshot.pendingProposals).toEqual([{
      messageId: pending[0]!.messageId,
      threadId: pending[0]!.threadId,
      threadTitle: pending[0]!.threadTitle,
      kind: "memory",
      text: "潮汐航标在海岸东侧",
      createdAt: pending[0]!.createdAt,
    }]);
    const projected = JSON.stringify(snapshot.pendingProposals);
    for (const hidden of ["私密来源标题", "私密来源片段", "secret-source-id", "仅对话里看到的提示", "安静设置", "主题设置", "已经保存的记忆", "东岸的潮汐航标"]) {
      expect(projected).not.toContain(hidden);
    }
    expect(JSON.stringify(snapshot)).not.toContain("东岸的潮汐航标");
    expect(JSON.stringify(snapshot)).not.toContain("私密来源片段");
    expect(llmCalls()).toBe(0);
  });

  it("returns pendingProposals: [] when nothing is pending and keeps existing snapshot fields", () => {
    const { store } = openStore();
    seedPending(store, "only-theme", { kind: "theme", theme: "light", text: "切换到浅色主题" });
    const { home } = makeHome(store);
    const snapshot = home.snapshot();
    expect(snapshot.pendingProposals).toEqual([]);
    expect(snapshot.recent).toHaveLength(1);
    expect(snapshot.profile.id).toMatch(/^sf_/);
    expect(snapshot.quietMode).toBe(false);
    expect(snapshot.hasRuntime).toBe(true);
    expect(snapshot.defaultRef).toBeNull();
    expect(snapshot.ready).toBe(0);
    expect(snapshot.upcoming).toEqual([]);
    expect(snapshot.due).toEqual([]);
    expect(snapshot.projects).toEqual([]);
  });

  it("GET /superfish/api/companion is owner-only, returns the pending summary, and non-owner attempts get 403 without leaks or writes", async () => {
    const { db, store } = openStore();
    seedThread(db, "ct_owner_a", "潮汐观测计划");
    seedThread(db, "ct_owner_b", "周末约定");
    insertMessage(db, {
      id: "cm_owner_a", threadId: "ct_owner_a", createdAt: "2026-12-21T08:00:00.000Z",
      details: { proposal: { kind: "memory", text: "潮汐航标在海岸东侧" } },
    });
    insertMessage(db, {
      id: "cm_owner_b", threadId: "ct_owner_b", createdAt: "2026-12-21T09:00:00.000Z",
      details: { proposal: { kind: "commitment", text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z" } },
    });
    const { handler, llmCalls } = makeHandler(store);
    const before = dump(db);
    const changesBefore = totalChanges(db);

    const owner = await invokePanel(handler, OWNER_PEER, "GET", "/superfish/api/companion");
    expect(owner.status).toBe(200);
    expect(owner.body.ok).toBe(true);
    expect(owner.body.data.pendingProposals).toEqual(store.pendingProposals());
    expect(owner.body.data.pendingProposals).toHaveLength(2);
    expect(owner.body.data.recent.length).toBe(2);
    expect(owner.body.data.profile).toBeTruthy();

    const denied = [
      await invokePanel(handler, PET_PEER, "GET", "/superfish/api/companion"),
      await invokePanel(handler, PET_PEER, "GET", "/superfish/api/companion", undefined, {
        authorization: "Bearer sf_pairing_or_pet_long_lived_token", cookie: "superfish_session=pet",
      }),
      await invokePanel(handler, undefined, "GET", "/superfish/api/companion", undefined, {
        cookie: "superfish_session=whatever",
      }),
      await invokePanel(handler, undefined, "GET", "/superfish/api/companion", undefined, {
        authorization: "Bearer sf_pairing_or_pet_long_lived_token",
      }),
      await invokePanel(handler, { id: "bot-peer", principal: { kind: "bot", id: "bot-1" } }, "GET", "/superfish/api/companion"),
    ];
    for (const response of denied) {
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ ok: false, error: { code: "OWNER_REQUIRED" } });
      expect(response.body.data ?? null).toBeNull();
      expect(response.text).not.toContain("潮汐航标");
      expect(response.text).not.toContain("明天九点检查潮汐表");
      expect(response.text).not.toContain("pendingProposals");
    }
    expect(dump(db)).toEqual(before);
    expect(totalChanges(db)).toBe(changesBefore);
    expect(llmCalls()).toBe(0);
  });

  it("owner POST /superfish/api/companion/proposal saves stored original text and the home recent refresh drops only that item", async () => {
    const { db, store } = openStore();
    seedThread(db, "ct_save_route", "潮汐观测计划");
    insertMessage(db, {
      id: "cm_save_a", threadId: "ct_save_route", createdAt: "2026-12-21T08:00:00.000Z",
      details: {
        model: "test/one", sources: [],
        proposal: { kind: "memory", text: "潮汐航标在海岸东侧" },
      },
    });
    insertMessage(db, {
      id: "cm_save_b", threadId: "ct_save_route", createdAt: "2026-12-21T09:00:00.000Z",
      details: { proposal: { kind: "reflection", text: "先确认结论，再补充依据" } },
    });
    const { handler } = makeHandler(store);
    const beforeDetails = String(db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get("cm_save_a")?.details);

    const saved = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: "cm_save_a", decision: "save", kind: "commitment", text: "伪造内容不应保存", dueAt: "2030-01-01T00:00:00.000Z",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({
      decision: "saved",
      record: { kind: "memory", text: "潮汐航标在海岸东侧", messageId: "cm_save_a" },
    });
    expect(String(db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get("cm_save_a")?.details)).toBe(beforeDetails);
    expect(store.getMessage("cm_save_a")?.proposal).toEqual({ kind: "memory", text: "潮汐航标在海岸东侧" });

    const home = await invokePanel(handler, OWNER_PEER, "GET", "/superfish/api/companion");
    expect(home.status).toBe(200);
    expect(home.body.data.pendingProposals.map((item: { messageId: string }) => item.messageId)).toEqual(["cm_save_b"]);
    expect(store.records()).toHaveLength(1);
    expect(store.records()[0]?.text).toBe("潮汐航标在海岸东侧");
  });
});
