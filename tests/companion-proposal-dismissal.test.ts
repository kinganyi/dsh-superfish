/**
 * Phase II P2 — persistent owner dismissal of ordinary Companion proposals.
 * Real temporary SQLite + owner routes + worker-thread race; fixtures only, no model calls.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { HomeService } from "../src/app/home-service.ts";
import { CompanionChangeLedgerService } from "../src/app/companion-change-ledger-service.ts";
import {
  CompanionError,
  type CompanionMessage,
  type CompanionProposal,
  type CompanionReply,
} from "../src/domain/companion.ts";
import { decideDesktopProposal } from "../src/host/desktop-proposal.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const T0 = "2026-12-22T00:00:00.000Z";
const T1 = "2026-12-22T01:02:03.456Z";
const MIGRATION = "0034_v49_companion_proposal_dismissals.sql";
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

function tempFile(name = "control.sqlite"): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-dismissal-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return join(dir, name);
}

function openDb(file = ":memory:"): SqlDatabase {
  const db = openSqlite(file, { busyTimeoutMs: 10_000 });
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  return db;
}

function openStore(file = ":memory:") {
  const db = openDb(file);
  const clock = { now: T0 };
  const store = new CompanionStore(db, () => clock.now);
  store.configure({ modelRef: "test/one", quiet: false, allowContext: true });
  return { db, store, clock };
}

function reply(proposal: CompanionProposal, text = "助手回复"): CompanionReply {
  return {
    text,
    model: "test/one",
    sources: [{ kind: "history", id: "hist_1", title: "对话来源", excerpt: "来源片段仍保留" }],
    proposal,
  };
}

function seed(
  store: CompanionStore,
  requestId: string,
  proposal: CompanionProposal,
  text = "助手回复",
) {
  return store.commitTurn({
    requestId,
    text: `请记一下：${proposal.text}`,
    reply: reply(proposal, text),
  });
}

function count(db: SqlDatabase, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);
}

function dismissals(db: SqlDatabase): Array<Record<string, unknown>> {
  return db.prepare("SELECT * FROM sf_companion_proposal_dismissals ORDER BY message_id").all();
}

function totalChanges(db: SqlDatabase): number {
  return Number(db.prepare("SELECT total_changes() AS n").get()?.n);
}

function expectCode(fn: () => unknown, code: CompanionError["code"]): CompanionError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CompanionError);
  expect((caught as CompanionError).code).toBe(code);
  return caught as CompanionError;
}

function pendingIds(store: CompanionStore): string[] {
  return store.pendingProposals().map((item) => item.messageId);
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
    engine: engine as never,
    llm: llm as never,
    agents: null,
    agentDefaultModel: null,
  });
  return { home, llmCalls: () => llmCalls };
}

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const BOT_PEER: WebServerPeerLike = { id: "bot-peer-1", principal: { kind: "bot", id: "bot-1" } };

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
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
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: { ...extraHeaders }, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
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

describe("migration 0034 (control v35 after 0035) — companion proposal dismissals", () => {
  it("M1: manifests control v35 / 48 SQL files with 0035 last; fresh DB migrates cleanly", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[33]!.name).toBe(MIGRATION);
    expect(control[33]!.version).toBe(34);
    expect(control[34]!.name).toBe("0035_v50_companion_summary_auto_policy.sql");
    expect(control[35]!.name).toBe("0036_v51_companion_forgotten_messages.sql");
    expect(control[36]!.name).toBe("0037_v52_companion_self_taints.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[35]!.version).toBe(36);
    expect(control[36]!.version).toBe(37);
    expect(control[37]!.version).toBe(38);
    expect(control[37]!.version).toBe(38);
    expect(control[34]!.version).toBe(35);
    expect(control.length + loadMigrations("memory").length + loadMigrations("corpus").length).toBe(ALL_MIGRATION_COUNT);

    const db = openDb();
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const columns = db.prepare("PRAGMA table_info(sf_companion_proposal_dismissals)").all();
    expect(columns.map((row) => String(row.name))).toEqual(["message_id", "dismissed_at", "note"]);
    expect(columns.find((row) => row.name === "message_id")?.pk).toBe(1);
    expect(columns.find((row) => row.name === "dismissed_at")?.notnull).toBe(1);
    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('sf_companion_proposal_dismissals','sf_companion_records') ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(triggers).toEqual([
      "trg_sf_companion_proposal_dismissals_insert_guard",
      "trg_sf_companion_proposal_dismissals_no_delete",
      "trg_sf_companion_proposal_dismissals_no_update",
    "trg_sf_companion_records_not_dismissed_bi",
    "trg_sf_companion_records_not_dismissed_bu",
    "trg_sf_companion_records_not_forgotten_bi",
    "trg_sf_companion_records_not_forgotten_bu",
    "trg_sf_companion_records_validity_bi",
    "trg_sf_companion_records_validity_bu",
    ]);
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=34").get();
    expect(ledger?.name).toBe(MIGRATION);
    expect(ledger?.checksum).toBe(control[33]!.checksum);
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=35").get())
      .toEqual({ name: control[34]!.name, checksum: control[34]!.checksum });
  });

  it("M2: a real v33 database upgrades losslessly to v35; old tables/details/records/FTS stay intact", () => {
    const file = tempFile();
    const raw = openDb(file);
    for (const migration of loadMigrations("control").filter((m) => m.version <= 33)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run("sf_legacy", T0, "test/one", 0, 1);
    raw.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_old','旧线程',?,?)").run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'cm_old_u','ct_old','req_old',NULL,'user','旧问题',?,NULL)",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (2,'cm_old_a','ct_old','req_old',NULL,'assistant','旧答复',?,?)",
    ).run(T0, JSON.stringify({ model: "test/one", sources: [], proposal: { kind: "memory", text: "旧建议仍保留" } }));
    raw.prepare(
      "INSERT INTO sf_companion_records(id,kind,text,done,created_at,updated_at,message_id,version,current) VALUES ('cr_old','reflection','旧记录',0,?,?,NULL,1,1)",
    ).run(T0, T0);
    raw.prepare("INSERT INTO sf_companion_recall(rowid,tokens) VALUES ((SELECT seq FROM sf_companion_records WHERE id='cr_old'), '旧记录')").run();
    const tables = ["sf_companion_profile", "sf_companion_threads", "sf_companion_messages", "sf_companion_records", "sf_companion_recall"];
    const before = Object.fromEntries(tables.map((table) => [table, raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    raw.close();

    const upgraded = openDb(file);
    expect(ensureMigrations(upgraded, "control")).toEqual({ applied: controlMigrationsAfter(33), version: CONTROL_MAX_VERSION });
    expect(Number(upgraded.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(upgraded.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(upgraded.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(count(upgraded, "sf_companion_proposal_dismissals")).toBe(0);
    for (const table of tables) {
      expect(upgraded.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).toEqual(before[table]);
    }
    expect(ensureMigrations(upgraded, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("M3: dismissal persists across close/reopen (and a second reopen), hiding only that pending item", () => {
    const file = tempFile();
    const first = openStore(file);
    const memory = seed(first.store, "persist-memory", { kind: "memory", text: "持久忽略的记忆" });
    const reflection = seed(first.store, "persist-reflection", { kind: "reflection", text: "保留待确认的反思" });
    const beforeText = first.store.getMessage(memory.assistant.id)!.text;
    const beforeDetails = String(first.db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get(memory.assistant.id)!.details);
    const dismissed = first.store.dismissPendingProposal(memory.assistant.id, { note: "  不再提示  " });
    expect(dismissed).toEqual({ messageId: memory.assistant.id, dismissedAt: T0, note: "不再提示" });
    expect(pendingIds(first.store)).toEqual([reflection.assistant.id]);
    first.db.close();

    const second = openStore(file);
    expect(pendingIds(second.store)).toEqual([reflection.assistant.id]);
    const after = second.store.getMessage(memory.assistant.id)!;
    expect(after).toMatchObject({ proposalDismissed: true, text: beforeText, proposal: { kind: "memory", text: "持久忽略的记忆" } });
    expect(after.savedRecordId).toBeUndefined();
    expect(second.store.messages(memory.thread.id).find((m) => m.id === memory.assistant.id)?.proposalDismissed).toBe(true);
    expect(String(second.db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get(memory.assistant.id)!.details)).toBe(beforeDetails);
    expect(dismissals(second.db)).toEqual([{ message_id: memory.assistant.id, dismissed_at: T0, note: "不再提示" }]);
    expect(count(second.db, "sf_companion_records")).toBe(0);
    expect(ensureMigrations(second.db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
    second.db.close();

    const third = openStore(file);
    expect(pendingIds(third.store)).toEqual([reflection.assistant.id]);
    expect(third.store.getMessage(memory.assistant.id)?.proposalDismissed).toBe(true);
    expect(third.store.getMessage(reflection.assistant.id)?.proposalDismissed).toBe(false);
    expect(count(third.db, "sf_companion_proposal_dismissals")).toBe(1);
  });

  it("DB guards: only valid ordinary assistant proposals can be dismissed; saved/user/missing/settings fail with zero rows", () => {
    const { db, store } = openStore();
    const memory = seed(store, "db-memory", { kind: "memory", text: "合法记忆" });
    const theme = seed(store, "db-theme", { kind: "theme", theme: "dark", text: "切换主题" });
    const quiet = seed(store, "db-quiet", { kind: "quiet", quiet: true, text: "免打扰" });
    const plain = store.commitTurn({ requestId: "db-plain", text: "普通问题", reply: { text: "普通回复", model: null, sources: [] } });
    const saved = seed(store, "db-saved", { kind: "memory", text: "已保存建议" });
    store.saveRecord({ kind: "memory", text: "已保存建议", messageId: saved.assistant.id });
    const insert = db.prepare("INSERT INTO sf_companion_proposal_dismissals(message_id,dismissed_at,note) VALUES (?,?,?)");
    const rejected = [
      ["cm_missing", T0, null],
      [memory.user.id, T0, null],
      [plain.assistant.id, T0, null],
      [theme.assistant.id, T0, null],
      [quiet.assistant.id, T0, null],
      [saved.assistant.id, T0, null],
      [memory.assistant.id, "2026-12-22", null],
      [memory.assistant.id, "2026-12-22T00:00:00Z", null],
      [memory.assistant.id, "2026-12-22T00:00:00.000+00:00", null],
      [memory.assistant.id, "2026-13-40T00:00:00.000Z", null],
      [memory.assistant.id, "2026-12-22T24:00:00.000Z", null],
      [memory.assistant.id, `${T0} `, null],
      [memory.assistant.id, T0, ""],
      [memory.assistant.id, T0, "x".repeat(501)],
      [memory.assistant.id, T0, "a\0b"],
    ] as const;
    for (const [id, at, note] of rejected) {
      expect(() => insert.run(id, at, note), `${id} / ${at} / ${String(note).slice(0, 10)}`).toThrow();
    }
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    // Direct malformed JSON proposal cannot pass the guard either.
    db.prepare(
      "INSERT INTO sf_companion_messages(id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (?,?,?,?,?,?,?,?)",
    ).run("cm_badproposal", memory.thread.id, "badprop", null, "assistant", "坏建议", T0, JSON.stringify({ proposal: "oops" }));
    expect(() => insert.run("cm_badproposal", T0, null)).toThrow();
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
  });

  it("DB append-only: UPDATE and direct DELETE are rejected; dismissal blocks direct record INSERT; valid note/time accepted", () => {
    const { db, store } = openStore();
    const turn = seed(store, "db-append", { kind: "commitment", text: "明天检查", dueAt: "2026-12-23T00:00:00.000Z" });
    db.prepare("INSERT INTO sf_companion_proposal_dismissals(message_id,dismissed_at,note) VALUES (?,?,?)")
      .run(turn.assistant.id, T1, " 备注保持原样 ");
    expect(dismissals(db)).toEqual([{ message_id: turn.assistant.id, dismissed_at: T1, note: " 备注保持原样 " }]);
    expect(() => db.prepare("UPDATE sf_companion_proposal_dismissals SET note='改写' WHERE message_id=?").run(turn.assistant.id))
      .toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM sf_companion_proposal_dismissals WHERE message_id=?").run(turn.assistant.id))
      .toThrow(/append-only/);
    expect(dismissals(db)).toHaveLength(1);
    expect(() => db.prepare(
      "INSERT INTO sf_companion_records(id,kind,text,done,created_at,updated_at,message_id,version,current) VALUES (?,?,?,?,?,?,?,?,1)",
    ).run("cr_direct", "commitment", "明天检查", 0, T0, T0, turn.assistant.id, 1)).toThrow(/dismissed/);
    expect(count(db, "sf_companion_records")).toBe(0);
  });

  it("M4: deleting the owning thread cascades the dismissal and original messages without tripping append-only", () => {
    const { db, store } = openStore();
    const turn = seed(store, "thread-delete", { kind: "reflection", text: "随线程删除" });
    store.dismissPendingProposal(turn.assistant.id);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(1);
    expect(store.deleteThread(turn.thread.id)).toBe(true);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(count(db, "sf_companion_messages")).toBe(0);
    expect(store.getMessage(turn.assistant.id)).toBeNull();
  });
});

describe("CompanionStore.dismissPendingProposal", () => {
  it("persists one dismissal for memory/commitment/reflection; hides pending + snapshot; keeps message text/proposal/details", () => {
    const { db, store, clock } = openStore();
    const { home, llmCalls } = makeHome(store);
    const memory = seed(store, "kind-memory", { kind: "memory", text: "要记住潮汐航标" });
    const commitment = seed(store, "kind-commit", { kind: "commitment", text: "明天检查潮汐表", dueAt: "2026-12-23T01:00:00.000Z" });
    const reflection = seed(store, "kind-reflect", { kind: "reflection", text: "先确认再回答" });
    const before = db.prepare("SELECT id, text, details FROM sf_companion_messages WHERE id IN (?,?,?) ORDER BY id")
      .all(memory.assistant.id, commitment.assistant.id, reflection.assistant.id);
    expect(home.snapshot().pendingProposals).toHaveLength(3);
    expect(pendingIds(store)).toHaveLength(3);
    clock.now = T1;
    expect(store.dismissPendingProposal(memory.assistant.id)).toEqual({ messageId: memory.assistant.id, dismissedAt: T1 });
    clock.now = "2026-12-23T00:00:00.000Z";
    expect(store.dismissPendingProposal(commitment.assistant.id, { now: "2026-12-22T02:00:00.000Z" }))
      .toEqual({ messageId: commitment.assistant.id, dismissedAt: "2026-12-22T02:00:00.000Z" });
    expect(store.dismissPendingProposal(reflection.assistant.id).dismissedAt).toBe("2026-12-23T00:00:00.000Z");
    expect(pendingIds(store)).toEqual([]);
    expect(home.snapshot().pendingProposals).toEqual([]);
    expect(home.snapshot().recent.length).toBeGreaterThanOrEqual(3);
    expect(count(db, "sf_companion_records")).toBe(0);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(3);
    expect(db.prepare("SELECT id, text, details FROM sf_companion_messages WHERE id IN (?,?,?) ORDER BY id")
      .all(memory.assistant.id, commitment.assistant.id, reflection.assistant.id)).toEqual(before);
    for (const turn of [memory, commitment, reflection]) {
      const msg = store.getMessage(turn.assistant.id)!;
      expect(msg.proposalDismissed).toBe(true);
      expect(msg.text).toBe("助手回复");
      expect(msg.sources).toEqual([{ kind: "history", id: "hist_1", title: "对话来源", excerpt: "来源片段仍保留" }]);
      expect(msg.proposal).toEqual(turn.assistant.proposal);
      expect(store.messages(turn.thread.id).find((m) => m.id === turn.assistant.id)?.proposalDismissed).toBe(true);
      expect(store.messages(turn.thread.id).find((m) => m.id === turn.user.id)?.proposalDismissed).toBe(false);
    }
    expect(llmCalls()).toBe(0);
  });

  it("is idempotent: repeat dismiss with different now/note returns the first row and performs no write", () => {
    const { db, store } = openStore();
    const turn = seed(store, "idem-1", { kind: "memory", text: "幂等" });
    const first = store.dismissPendingProposal(turn.assistant.id, { note: "第一次", now: T1 });
    const changes = totalChanges(db);
    const second = store.dismissPendingProposal(turn.assistant.id, { note: "第二次不应覆盖", now: "2027-01-01T00:00:00.000Z" });
    expect(second).toEqual(first);
    expect(totalChanges(db)).toBe(changes);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(1);
    expect(dismissals(db)).toEqual([{ message_id: turn.assistant.id, dismissed_at: T1, note: "第一次" }]);
  });

  it("rejects malformed message ids with INVALID and never writes", () => {
    const { db, store } = openStore();
    seed(store, "bad-id-seed", { kind: "memory", text: "种子" });
    const changes = totalChanges(db);
    for (const bad of ["", " ", " cm_1", "cm_1 ", "cm_1\n", "x".repeat(161), "../cm_1", "\ud800"]) {
      expectCode(() => store.dismissPendingProposal(bad as string), "INVALID");
    }
    expect(totalChanges(db)).toBe(changes);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
  });

  it("rejects nonexistent, user-role and proposal-less messages with NOT_FOUND and zero writes", () => {
    const { db, store } = openStore();
    const memory = seed(store, "missing-seed", { kind: "memory", text: "种子" });
    const plain = store.commitTurn({ requestId: "missing-plain", text: "普通问题", reply: { text: "普通回复", model: null, sources: [] } });
    const before = db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all();
    const changes = totalChanges(db);
    expectCode(() => store.dismissPendingProposal("cm_missing"), "NOT_FOUND");
    expectCode(() => store.dismissPendingProposal(memory.user.id), "NOT_FOUND");
    expectCode(() => store.dismissPendingProposal(plain.user.id), "NOT_FOUND");
    expectCode(() => store.dismissPendingProposal(plain.assistant.id), "NOT_FOUND");
    expect(db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all()).toEqual(before);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(totalChanges(db)).toBe(changes);
  });

  it("rejects theme/quiet/unknown/malformed proposal kinds and never falls back to the settings path", () => {
    const { db, store } = openStore();
    const theme = seed(store, "settings-theme", { kind: "theme", theme: "light", text: "切到浅色" });
    const quiet = seed(store, "settings-quiet", { kind: "quiet", quiet: false, text: "关闭免打扰" });
    db.prepare(
      "INSERT INTO sf_companion_messages(id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (?,?,?,?,?,?,?,?)",
    ).run("cm_origin_prop", theme.thread.id, "originprop", null, "assistant", "答复", T0,
      JSON.stringify({ proposal: { kind: "origin", text: "不是普通建议" } }));
    db.prepare(
      "INSERT INTO sf_companion_messages(id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (?,?,?,?,?,?,?,?)",
    ).run("cm_bad_text", theme.thread.id, "badtext", null, "assistant", "答复", T0,
      JSON.stringify({ proposal: { kind: "memory", text: "   " } }));
    db.prepare(
      "INSERT INTO sf_companion_messages(id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (?,?,?,?,?,?,?,?)",
    ).run("cm_bad_json", theme.thread.id, "badjson", null, "assistant", "答复", T0, "[]");
    const changes = totalChanges(db);
    expectCode(() => store.dismissPendingProposal(theme.assistant.id), "INVALID");
    expectCode(() => store.dismissPendingProposal(quiet.assistant.id), "INVALID");
    expectCode(() => store.dismissPendingProposal("cm_origin_prop"), "INVALID");
    expectCode(() => store.dismissPendingProposal("cm_bad_text"), "INVALID");
    expectCode(() => store.dismissPendingProposal("cm_bad_json"), "NOT_FOUND");
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(count(db, "sf_companion_records")).toBe(0);
    expect(totalChanges(db)).toBe(changes);
  });

  it("validates optional note/now strictly; invalid options throw INVALID with zero writes", () => {
    const { db, store } = openStore();
    const turn = seed(store, "opts-seed", { kind: "memory", text: "参数校验" });
    const changes = totalChanges(db);
    expectCode(() => store.dismissPendingProposal(turn.assistant.id, { note: "" }), "INVALID");
    expectCode(() => store.dismissPendingProposal(turn.assistant.id, { note: "   " }), "INVALID");
    expectCode(() => store.dismissPendingProposal(turn.assistant.id, { note: "x".repeat(501) }), "INVALID");
    expectCode(() => store.dismissPendingProposal(turn.assistant.id, { note: "\ud800" }), "INVALID");
    expectCode(() => store.dismissPendingProposal(turn.assistant.id, { note: "a\0b" }), "INVALID");
    for (const bad of ["2026-12-22", "2026-12-22T00:00:00Z", "2026-13-40T00:00:00.000Z", "2026-12-22T24:00:00.000Z", "bad"]) {
      expectCode(() => store.dismissPendingProposal(turn.assistant.id, { now: bad }), "INVALID");
    }
    expectCode(() => store.dismissPendingProposal(turn.assistant.id, null as never), "INVALID");
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(totalChanges(db)).toBe(changes);
    expect(store.dismissPendingProposal(turn.assistant.id, { note: "  合法备注  ", now: T1 }))
      .toEqual({ messageId: turn.assistant.id, dismissedAt: T1, note: "合法备注" });
  });

  it("saved → dismiss is CONFLICT and writes no dismissal; record stays current", () => {
    const { db, store } = openStore();
    const turn = seed(store, "saved-first", { kind: "memory", text: "先保存" });
    const saved = store.saveRecord({ kind: "memory", text: "先保存", messageId: turn.assistant.id });
    const changes = totalChanges(db);
    const err = expectCode(() => store.dismissPendingProposal(turn.assistant.id), "CONFLICT");
    expect(err.message).toContain("已经保存");
    expect(codeError(() => decideDesktopProposal(store, { messageId: turn.assistant.id, decision: "dismiss" }), "CONFLICT")).toBe(true);
    expect(totalChanges(db)).toBe(changes);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(store.getRecord(saved.id)).toMatchObject({ id: saved.id, text: "先保存", messageId: turn.assistant.id });
    expect(store.getMessage(turn.assistant.id)?.savedRecordId).toBe(saved.id);
    expect(store.getMessage(turn.assistant.id)?.proposalDismissed).toBe(false);
  });

  it("dismissed → saveRecord/messageId routes are CONFLICT; proposal save is conflict; independent manual record still allowed", async () => {
    const { db, store } = openStore();
    const { handler } = makeHandler(store);
    const turn = seed(store, "dismiss-first", { kind: "reflection", text: "先忽略" });
    const dismissed = store.dismissPendingProposal(turn.assistant.id);
    const changes = totalChanges(db);
    expectCode(() => store.saveRecord({ kind: "reflection", text: "先忽略", messageId: turn.assistant.id }), "CONFLICT");
    expectCode(() => decideDesktopProposal(store, { messageId: turn.assistant.id, decision: "save" }), "CONFLICT");
    const routeProposal = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: turn.assistant.id, decision: "save", kind: "memory", text: "伪造",
    });
    expect(routeProposal.status).toBe(409);
    expect(routeProposal.body.error.code).toBe("CONFLICT");
    const routeSave = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/save", {
      kind: "reflection", text: "先忽略", messageId: turn.assistant.id,
    });
    expect(routeSave.status).toBe(409);
    expect(routeSave.body.error.code).toBe("CONFLICT");
    expect(totalChanges(db)).toBe(changes);
    expect(count(db, "sf_companion_records")).toBe(0);
    expect(dismissals(db)).toEqual([{ message_id: turn.assistant.id, dismissed_at: T0, note: null }]);

    // A deliberate, independent owner-created record (no messageId binding) is not a suggestion save.
    const independent = store.saveRecord({ kind: "reflection", text: "先忽略" });
    expect(independent).toMatchObject({ kind: "reflection", text: "先忽略", messageId: null });
    expect(count(db, "sf_companion_records")).toBe(1);
    expect(store.getMessage(turn.assistant.id)?.proposalDismissed).toBe(true);
    expect(store.getMessage(turn.assistant.id)?.savedRecordId).toBeUndefined();
    expect(pendingIds(store)).toEqual([]);
    expect(dismissed.dismissedAt).toBe(T0);
  });

  it("forget/deleteRecord on an unrelated saved record remains normal and never clears a dismissal", () => {
    const { db, store } = openStore();
    const unrelated = seed(store, "forget-unrelated", { kind: "memory", text: "稍后保存" });
    const saved = store.saveRecord({ kind: "memory", text: "稍后保存", messageId: unrelated.assistant.id });
    const dismissedTurn = seed(store, "forget-dismissed", { kind: "reflection", text: "已忽略不动" });
    store.dismissPendingProposal(dismissedTurn.assistant.id);
    expect(store.deleteRecord(saved.id)).toBe(true);
    expect(store.getRecord(saved.id)).toBeNull();
    expect(store.records()).toEqual([]);
    expect(store.getMessage(unrelated.assistant.id)?.savedRecordId).toBeUndefined();
    expect(store.getMessage(unrelated.assistant.id)?.proposalDismissed).toBe(false);
    expect(store.getMessage(dismissedTurn.assistant.id)?.proposalDismissed).toBe(true);
    expect(dismissals(db)).toHaveLength(1);
    expect(pendingIds(store)).toEqual([unrelated.assistant.id]);
  });

  it("ChangeLedger excludes a dismissed suggestion from a real store while other sources remain; defensive flag filter works", () => {
    const { store } = openStore();
    const memory = seed(store, "ledger-memory", { kind: "memory", text: "待确认记忆" });
    const reflection = seed(store, "ledger-reflection", { kind: "reflection", text: "待确认反思" });
    const service = new CompanionChangeLedgerService({
      pendingProposals: () => store.pendingProposals({ limit: 50 }),
      now: () => Date.parse(T0),
    });
    expect(service.list().changes.map((c) => c.sourceId).sort()).toEqual([memory.assistant.id, reflection.assistant.id].sort());
    store.dismissPendingProposal(memory.assistant.id);
    const after = service.list();
    expect(after.changes.map((c) => c.sourceId)).toEqual([reflection.assistant.id]);
    expect(after.total).toBe(1);
    const defensive = new CompanionChangeLedgerService({
      pendingProposals: () => [{
        messageId: "cm_hidden", threadId: "ct_hidden", threadTitle: "t", kind: "memory", text: "不应出现",
        createdAt: T0, proposalDismissed: true,
      }] as never,
      now: () => Date.parse(T0),
    }).list();
    expect(defensive.changes).toEqual([]);
  });

  it("archive exposes the original message with proposalDismissed=true while the dismissal row stays separate", () => {
    const { store } = openStore();
    const turn = seed(store, "archive-1", { kind: "commitment", text: "归档建议", dueAt: "2026-12-23T00:00:00.000Z" });
    store.dismissPendingProposal(turn.assistant.id);
    const archive = store.exportArchive();
    const message = archive.messages.find((m) => m.id === turn.assistant.id)!;
    expect(message.proposalDismissed).toBe(true);
    expect(message.proposal).toEqual({ kind: "commitment", text: "归档建议", dueAt: "2026-12-23T00:00:00.000Z" });
    expect(archive.records).toEqual([]);
  });
});

describe("owner proposal routes — persistent dismiss", () => {
  it("POST /companion/proposal dismiss writes exactly one durable row, returns dismissedAt, is idempotent and hides from snapshot", async () => {
    const { db, store } = openStore();
    const { home, handler, llmCalls } = makeHandler(store);
    const turn = seed(store, "route-dismiss", { kind: "memory", text: "路由忽略的记忆" });
    const beforeDetails = String(db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get(turn.assistant.id)?.details);
    const response = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: turn.assistant.id, decision: "dismiss",
    });
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toMatchObject({
      ok: true,
      data: { decision: "dismissed", messageId: turn.assistant.id, dismissedAt: T0 },
    });
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(1);
    expect(count(db, "sf_companion_records")).toBe(0);
    expect(home.snapshot().pendingProposals).toEqual([]);
    expect(store.pendingProposals()).toEqual([]);
    expect(store.getMessage(turn.assistant.id)).toMatchObject({
      proposalDismissed: true, text: "助手回复", proposal: { kind: "memory", text: "路由忽略的记忆" },
    });
    expect(String(db.prepare("SELECT details FROM sf_companion_messages WHERE id=?").get(turn.assistant.id)?.details)).toBe(beforeDetails);

    const changes = totalChanges(db);
    const again = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: turn.assistant.id, decision: "dismiss",
    });
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual(response.body.data);
    expect(totalChanges(db)).toBe(changes);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(1);
    expect(llmCalls()).toBe(0);
  });

  it("route returns 400 INVALID for bad ids/decision/settings and 404 NOT_FOUND for missing/user/proposal-less, with zero writes", async () => {
    const { db, store } = openStore();
    const { handler } = makeHandler(store);
    const memory = seed(store, "route-errors", { kind: "memory", text: "种子" });
    const theme = seed(store, "route-theme", { kind: "theme", theme: "dark", text: "深色" });
    const quiet = seed(store, "route-quiet", { kind: "quiet", quiet: true, text: "安静" });
    const plain = store.commitTurn({ requestId: "route-plain", text: "问", reply: { text: "答", model: null, sources: [] } });
    const before = totalChanges(db);
    const cases: Array<{ body: unknown; status: number; code: string }> = [
      { body: { messageId: "bad id", decision: "dismiss" }, status: 400, code: "INVALID" },
      { body: { messageId: memory.assistant.id, decision: "write" }, status: 400, code: "INVALID" },
      { body: { messageId: memory.assistant.id, decision: "dismiss", validUntil: "2030-01-01" }, status: 400, code: "INVALID" },
      { body: { messageId: "cm_missing", decision: "dismiss" }, status: 404, code: "NOT_FOUND" },
      { body: { messageId: memory.user.id, decision: "dismiss" }, status: 404, code: "NOT_FOUND" },
      { body: { messageId: plain.assistant.id, decision: "dismiss" }, status: 404, code: "NOT_FOUND" },
      { body: { messageId: theme.assistant.id, decision: "dismiss" }, status: 400, code: "INVALID" },
      { body: { messageId: quiet.assistant.id, decision: "dismiss" }, status: 400, code: "INVALID" },
    ];
    for (const item of cases) {
      const res = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", item.body);
      expect(res.status, JSON.stringify(item.body)).toBe(item.status);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe(item.code);
      expect(res.body.data ?? null).toBeNull();
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    expect(totalChanges(db)).toBe(before);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(count(db, "sf_companion_records")).toBe(0);
  });

  it("saved → route dismiss is 409 CONFLICT; route rejects spoofed fields and keeps saved record intact", async () => {
    const { db, store } = openStore();
    const { handler } = makeHandler(store);
    const turn = seed(store, "route-saved", { kind: "commitment", text: "路由已保存", dueAt: "2026-12-23T00:00:00.000Z" });
    const saved = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: turn.assistant.id, decision: "save",
    });
    expect(saved.status).toBe(200);
    const before = totalChanges(db);
    const response = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: turn.assistant.id, decision: "dismiss", note: "伪造备注", kind: "memory", text: "伪造",
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("CONFLICT");
    expect(totalChanges(db)).toBe(before);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(store.records()).toHaveLength(1);
    expect(store.getMessage(turn.assistant.id)?.savedRecordId).toBe(saved.body.data.record.id);
  });

  it("owner-only: pet/bot/unauthenticated/bare Bearer attempts are 403 and never write dismissals or records", async () => {
    const { db, store } = openStore();
    const { handler } = makeHandler(store);
    const turn = seed(store, "route-auth", { kind: "reflection", text: "仅 owner 能忽略" });
    const before = totalChanges(db);
    const attempts = [
      await invokePanel(handler, PET_PEER, "POST", "/superfish/api/companion/proposal", { messageId: turn.assistant.id, decision: "dismiss" }),
      await invokePanel(handler, BOT_PEER, "POST", "/superfish/api/companion/proposal", { messageId: turn.assistant.id, decision: "dismiss" }),
      await invokePanel(handler, undefined, "POST", "/superfish/api/companion/proposal", { messageId: turn.assistant.id, decision: "dismiss" }),
      await invokePanel(handler, undefined, "POST", "/superfish/api/companion/proposal", { messageId: turn.assistant.id, decision: "dismiss" }, {
        authorization: "Bearer sf_pairing_or_pet_long_lived_token", cookie: "superfish_session=pet",
      }),
      await invokePanel(handler, PET_PEER, "POST", "/superfish/api/companion/proposal", { messageId: turn.assistant.id, decision: "dismiss" }, {
        authorization: "Bearer sf_pairing_or_pet_long_lived_token",
      }),
    ];
    for (const response of attempts) {
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ ok: false, error: { code: "OWNER_REQUIRED" } });
      expect(response.body.data ?? null).toBeNull();
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.text).not.toContain("仅 owner 能忽略");
    }
    expect(totalChanges(db)).toBe(before);
    expect(count(db, "sf_companion_proposal_dismissals")).toBe(0);
    expect(count(db, "sf_companion_records")).toBe(0);
    expect(store.getMessage(turn.assistant.id)?.proposalDismissed).toBe(false);
    expect(pendingIds(store)).toEqual([turn.assistant.id]);
  });
});

describe("save/dismiss serialization", () => {
  it("same-store concurrent Promise.all save + dismiss: exactly one succeeds and the other is CONFLICT, no half state", async () => {
    for (let i = 0; i < 3; i += 1) {
      const { db, store } = openStore();
      const text = `竞争记录 ${i}`;
      const turn = seed(store, `race-same-${i}`, { kind: "memory", text });
      const outcomes = await Promise.allSettled([
        Promise.resolve().then(() => store.dismissPendingProposal(turn.assistant.id, { now: T1 })),
        Promise.resolve().then(() => store.saveRecord({ kind: "memory", text, messageId: turn.assistant.id })),
      ]);
      expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      const rejected = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(CompanionError);
      expect((rejected.reason as CompanionError).code).toBe("CONFLICT");
      const records = count(db, "sf_companion_records");
      const drops = count(db, "sf_companion_proposal_dismissals");
      expect(records + drops).toBe(1);
      const msg = store.getMessage(turn.assistant.id)!;
      expect(Boolean(msg.savedRecordId)).toBe(records === 1);
      expect(msg.proposalDismissed).toBe(drops === 1);
      expect(pendingIds(store)).toEqual([]);
    }
  });

  it("same-connection double calls in both orders leave exactly one winner and one CONFLICT", () => {
    for (const first of ["dismiss", "save"] as const) {
      const { db, store } = openStore();
      const text = `顺序竞争 ${first}`;
      const turn = seed(store, `race-order-${first}`, { kind: "memory", text });
      const run = () => first === "dismiss"
        ? store.dismissPendingProposal(turn.assistant.id)
        : store.saveRecord({ kind: "memory", text, messageId: turn.assistant.id });
      run();
      const second = first === "dismiss"
        ? (() => store.saveRecord({ kind: "memory", text, messageId: turn.assistant.id }))
        : (() => store.dismissPendingProposal(turn.assistant.id));
      expectCode(second, "CONFLICT");
      expect(count(db, "sf_companion_records") + count(db, "sf_companion_proposal_dismissals")).toBe(1);
    }
  });

  it("real two-connection worker race (save delayed) lets dismiss win; no half state after both finish", async () => {
    const file = tempFile("race-save-delayed.sqlite");
    const seeded = openStore(file);
    const text = "跨连接并发延迟保存";
    const turn = seed(seeded.store, "worker-save-delayed", { kind: "memory", text });
    seeded.db.close();
    const outcome = await runWorkerRace(file, turn.assistant.id, text, "dismiss", "save", 60);
    expectRaceConsistent(file, turn.assistant.id, outcome, "dismiss");
  });

  it("real two-connection worker race (dismiss delayed) lets save win; no half state after both finish", async () => {
    const file = tempFile("race-dismiss-delayed.sqlite");
    const seeded = openStore(file);
    const text = "跨连接并发延迟忽略";
    const turn = seed(seeded.store, "worker-dismiss-delayed", { kind: "memory", text });
    seeded.db.close();
    const outcome = await runWorkerRace(file, turn.assistant.id, text, "save", "dismiss", 60);
    expectRaceConsistent(file, turn.assistant.id, outcome, "save");
  });
});

function codeError(fn: () => unknown, code: CompanionError["code"]): boolean {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof CompanionError && error.code === code;
  }
}

type RaceMode = "save" | "dismiss";
interface RaceOutcome {
  ok: boolean;
  mode: RaceMode;
  code?: string | null;
  message?: string;
}

const RACE_WORKER = [
  "const { parentPort, workerData } = require('node:worker_threads');",
  "(async () => {",
  "  const { CompanionStore } = await import(workerData.storeUrl);",
  "  const { openSqlite } = await import(workerData.sqliteUrl);",
  "  const db = openSqlite(workerData.file, { busyTimeoutMs: 15000 });",
  "  const store = new CompanionStore(db, () => workerData.now);",
  "  const gate = new Int32Array(workerData.sab);",
  "  parentPort.postMessage({ type: 'ready' });",
  "  Atomics.wait(gate, 0, 0, 15000);",
  "  if (workerData.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, workerData.delayMs));",
  "  try {",
  "    const result = workerData.mode === 'save'",
  "      ? store.saveRecord({ kind: 'memory', text: workerData.text, messageId: workerData.messageId })",
  "      : store.dismissPendingProposal(workerData.messageId, { now: workerData.now });",
  "    parentPort.postMessage({ type: 'result', ok: true, mode: workerData.mode, result });",
  "  } catch (error) {",
  "    parentPort.postMessage({ type: 'result', ok: false, mode: workerData.mode, code: error && error.code || null, message: String(error && error.message || error) });",
  "  } finally {",
  "    db.close();",
  "  }",
  "})().catch((error) => parentPort.postMessage({ type: 'fatal', message: String(error) }));",
].join("\n");

function spawnRaceWorker(
  file: string, messageId: string, text: string, mode: RaceMode, delayMs: number, sab: SharedArrayBuffer,
): { worker: Worker; ready: Promise<void>; result: Promise<RaceOutcome> } {
  const worker = new Worker(RACE_WORKER, {
    eval: true,
    workerData: {
      storeUrl: new URL("../src/storage/companion-store.ts", import.meta.url).href,
      sqliteUrl: new URL("../src/storage/sqlite-engine.ts", import.meta.url).href,
      file, messageId, text, mode, delayMs, sab, now: T0,
    },
  });
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  let resultResolve!: (value: RaceOutcome) => void;
  let resultReject!: (error: Error) => void;
  const result = new Promise<RaceOutcome>((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
  worker.on("message", (message: { type: string }) => {
    if (message.type === "ready") readyResolve();
    else if (message.type === "result") resultResolve(message as unknown as RaceOutcome);
    else if (message.type === "fatal") {
      const error = new Error(String((message as { message?: unknown }).message ?? "race worker failed"));
      readyReject(error);
      resultReject(error);
    }
  });
  worker.on("error", (error) => { readyReject(error); resultReject(error); });
  worker.on("exit", (code) => {
    if (code !== 0) {
      const error = new Error(`race worker exited with ${code}`);
      readyReject(error);
      resultReject(error);
    }
  });
  return { worker, ready, result };
}

async function runWorkerRace(
  file: string, messageId: string, text: string,
  first: RaceMode, second: RaceMode, delayMs: number,
): Promise<RaceOutcome[]> {
  const sab = new SharedArrayBuffer(4);
  const gate = new Int32Array(sab);
  const a = spawnRaceWorker(file, messageId, text, first, 0, sab);
  let b: ReturnType<typeof spawnRaceWorker> | undefined;
  try {
    // Open the two SQLite handles one after another (WAL mode is already persisted by the
    // seeded file); only the store operations race. This avoids a spurious PRAGMA lock at open.
    await a.ready;
    b = spawnRaceWorker(file, messageId, text, second, delayMs, sab);
    await b.ready;
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const outcomes = await Promise.all([a.result, b.result]);
    return outcomes;
  } finally {
    await Promise.all([a.worker.terminate(), ...(b ? [b.worker.terminate()] : [])]);
  }
}

function expectRaceConsistent(file: string, messageId: string, outcomes: RaceOutcome[], winner: RaceMode): void {
  expect(outcomes.map((o) => o.mode).sort()).toEqual(["dismiss", "save"]);
  const succeeded = outcomes.filter((o) => o.ok);
  const failed = outcomes.filter((o) => !o.ok);
  expect(succeeded).toHaveLength(1);
  expect(succeeded[0]!.mode).toBe(winner);
  expect(failed).toHaveLength(1);
  expect(failed[0]!.code).toBe("CONFLICT");
  const db = openDb(file);
  const records = db.prepare("SELECT * FROM sf_companion_records").all();
  const rows = dismissals(db);
  const msg = new CompanionStore(db, () => T0).getMessage(messageId)!;
  if (winner === "save") {
    expect(records).toHaveLength(1);
    expect(rows).toHaveLength(0);
    expect(msg.savedRecordId).toBe(String(records[0]!.id));
    expect(msg.proposalDismissed).toBe(false);
    expect(msg.proposal).toBeTruthy();
  } else {
    expect(records).toHaveLength(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message_id).toBe(messageId);
    expect(msg.savedRecordId).toBeUndefined();
    expect(msg.proposalDismissed).toBe(true);
    expect(msg.proposal).toBeTruthy();
  }
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  db.close();
}
