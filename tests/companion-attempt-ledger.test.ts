import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import {
  COMPANION_ATTEMPT_DELIVERIES,
  COMPANION_ATTEMPT_FINISH_KINDS,
  COMPANION_ATTEMPT_REASON_CODES,
  COMPANION_ATTEMPT_SURFACES,
  CompanionAttemptError,
  isCompanionAttemptSuccessful,
  type BeginCompanionAttemptInput,
  type CompanionAttemptView,
  type RecordCompanionModelRunInput,
} from "../src/domain/companion-attempt.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = "owner";
const OTHER = "other-owner";
const BASE = "2026-12-21T00:00:00.000Z";
const T0 = "2026-12-01T00:00:00.000Z";
const MIGRATION_NAME = "0027_v42_companion_attempts.sql";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(prefix = "sf-attempt-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function openFileDb(file: string, busyTimeoutMs?: number): SqlDatabase {
  const db = openSqlite(file, busyTimeoutMs === undefined ? {} : { busyTimeoutMs });
  let closed = false;
  cleanups.push(() => {
    if (!closed) {
      closed = true;
      db.close();
    }
  });
  return db;
}

function memoryDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  let closed = false;
  cleanups.push(() => {
    if (!closed) {
      closed = true;
      db.close();
    }
  });
  return db;
}

function makeClock(start = BASE) {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    iso: () => new Date(ms).toISOString(),
    ms: () => ms,
    advance(deltaMs = 1000): number {
      ms += deltaMs;
      return ms;
    },
    set(value: string): void {
      ms = Date.parse(value);
    },
  };
}

type Clock = ReturnType<typeof makeClock>;

function openStore(
  db: SqlDatabase,
  clock: Clock = makeClock(),
  ownerId = OWNER,
  newId?: () => string,
): CompanionAttemptStore {
  return new CompanionAttemptStore(db, {
    ownerId,
    now: clock.now,
    ...(newId ? { newId } : {}),
  });
}

const digest = (hex = "a"): string => hex.repeat(64);

function beginInput(overrides: Partial<BeginCompanionAttemptInput> = {}): BeginCompanionAttemptInput {
  return {
    ownerId: OWNER,
    requestId: "req_1",
    threadId: "thr_1",
    surface: "home",
    inputDigest: digest("a"),
    ...overrides,
  };
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function expectFail(result: DomainResult<unknown>, code?: string | readonly string[]): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    if (typeof code === "string") expect(result.code).toBe(code);
    else if (code !== undefined) expect([...code]).toContain(result.code);
    expect(result.effects).toEqual([]);
  }
}

function begin(store: CompanionAttemptStore, overrides: Partial<BeginCompanionAttemptInput> = {}) {
  return expectOk(store.begin(beginInput(overrides)));
}

function rawAttempt(db: SqlDatabase, id: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM sf_companion_attempts WHERE id=?").get(id);
  if (!row) throw new Error(`missing attempt ${id}`);
  return row;
}

function rawRun(db: SqlDatabase, attemptId: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM sf_companion_model_runs WHERE attempt_id=?").get(attemptId);
  if (!row) throw new Error(`missing model run ${attemptId}`);
  return row;
}

function count(db: SqlDatabase, table: string, where = "", ...params: unknown[]): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ""}`).get(...params);
  return Number(row?.n ?? 0);
}

function markSent(
  store: CompanionAttemptStore,
  id: string,
  input: Parameters<CompanionAttemptStore["markSent"]>[1] = {},
): CompanionAttemptView {
  return expectOk(store.markSent(id, input));
}

function markReceiving(
  store: CompanionAttemptStore,
  id: string,
  input: Parameters<CompanionAttemptStore["markReceiving"]>[1] = {},
): CompanionAttemptView {
  return expectOk(store.markReceiving(id, input));
}

function finalize(
  store: CompanionAttemptStore,
  id: string,
  input: Parameters<CompanionAttemptStore["finalize"]>[1],
): CompanionAttemptView {
  return expectOk(store.finalize(id, input));
}

function usage() {
  return { inputTokens: 11, outputTokens: 22, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5 };
}

describe("0027 control migration: schema, constraints and v26→v35 preservation", () => {
  it("M1: manifest is control v35 / 48 SQL files; additive schema has safe columns, indexes and triggers", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[25]!.version).toBe(26);
    expect(control[25]!.name).toBe("0026_v41_companion_action_capabilities.sql");
    expect(control[26]!.version).toBe(27);
    expect(control[26]!.name).toBe(MIGRATION_NAME);
    expect(control[27]!.version).toBe(28);
    expect(control[27]!.name).toBe("0028_v43_companion_core_memory.sql");
    expect(control[28]!.version).toBe(29);
    expect(control[28]!.name).toBe("0029_v44_companion_thread_summaries.sql");
    expect(control[29]!.version).toBe(30);
    expect(control[29]!.name).toBe("0030_v45_companion_capability_registry.sql");
    expect(control[30]!.version).toBe(31);
    expect(control[30]!.name).toBe("0031_v46_companion_record_validity.sql");
    expect(control[31]!.version).toBe(32);
    expect(control[31]!.name).toBe("0032_v47_companion_capability_invocations.sql");
    expect(control[32]!.version).toBe(33);
    expect(control[32]!.name).toBe("0033_v48_companion_capability_owner_confirm.sql");
    expect(control[33]!.version).toBe(34);
    expect(control[33]!.name).toBe("0034_v49_companion_proposal_dismissals.sql");
    expect(control[34]!.version).toBe(35);
    expect(control[34]!.name).toBe("0035_v50_companion_summary_auto_policy.sql");
    expect(control[35]!.name).toBe("0036_v51_companion_forgotten_messages.sql");
    expect(control[36]!.name).toBe("0037_v52_companion_self_taints.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[35]!.version).toBe(36);
    expect(control[36]!.version).toBe(37);
    expect(control[37]!.version).toBe(38);
    expect(control[37]!.version).toBe(38);
    expect(loadMigrations("memory")).toHaveLength(10);
    expect(loadMigrations("corpus")).toHaveLength(4);
    expect(control.length + 10 + 4).toBe(ALL_MIGRATION_COUNT);

    const db = memoryDb();
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const attemptCols = db.prepare("PRAGMA table_info(sf_companion_attempts)").all().map((r) => String(r.name));
    expect(attemptCols).toEqual(expect.arrayContaining([
      "id", "owner_id", "request_id", "thread_id", "previous_message_id", "surface", "delivery",
      "input_digest", "state", "created_at", "updated_at", "sent_at", "finished_at", "lease_expires_at",
      "assistant_message_id", "turn_id", "finish_kind", "error_code", "parent_attempt_id",
      "route_engine", "route_provider", "route_model", "route_fallback_kind", "version",
    ]));
    const runCols = db.prepare("PRAGMA table_info(sf_companion_model_runs)").all().map((r) => String(r.name));
    expect(runCols).toEqual(expect.arrayContaining([
      "attempt_id", "owner_id", "engine", "provider_route", "model_ref", "started_at", "ended_at",
      "first_token_at", "finish_kind", "input_tokens", "output_tokens", "cache_read_tokens",
      "cache_write_tokens", "reasoning_tokens", "duration_ms", "first_token_ms", "tool_call_count",
      "fallback_kind", "error_code", "version",
    ]));
    const forbiddenColumns = [
      "prompt", "prompt_text", "text", "body", "content", "response", "response_text", "reasoning",
      "reasoning_text", "api_key", "key", "secret", "tool_args", "tool_arguments", "raw_error",
    ];
    for (const col of forbiddenColumns) {
      expect(attemptCols).not.toContain(col);
      expect(runCols).not.toContain(col);
    }

    const triggerNames = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((r) => String(r.name));
    expect(triggerNames).toEqual(expect.arrayContaining([
      "trg_sf_companion_attempts_insert_guard",
      "trg_sf_companion_attempts_binding_immutable",
      "trg_sf_companion_attempts_transition",
      "trg_sf_companion_attempts_terminal_immutable",
      "trg_sf_companion_attempts_no_delete",
      "trg_sf_companion_model_runs_insert_guard",
      "trg_sf_companion_model_runs_update_guard",
      "trg_sf_companion_model_runs_no_delete",
    ]));
    const indexSql = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='sf_companion_attempts'",
    ).all();
    const names = indexSql.map((r) => String(r.name));
    expect(names).toContain("idx_sf_companion_attempts_owner_state");
    expect(names).toContain("idx_sf_companion_attempts_owner_thread");
    expect(names).toContain("idx_sf_companion_attempts_recovery");
    const descendantIndexes = db.prepare("PRAGMA index_list('sf_companion_attempts')").all();
    const assistantIdx = descendantIndexes.find((r) => String(r.name) === "uq_sf_companion_attempts_assistant_message");
    const turnIdx = descendantIndexes.find((r) => String(r.name) === "uq_sf_companion_attempts_turn");
    expect(Number(assistantIdx?.unique)).toBe(1);
    expect(Number(assistantIdx?.partial)).toBe(1);
    expect(Number(turnIdx?.unique)).toBe(1);
    expect(Number(turnIdx?.partial)).toBe(1);
  });

  it("M2: a real v26 database upgrades to v34 losslessly; old profile/thread/message/record/capability stay byte-identical", () => {
    const dir = tempDir("sf-attempt-upgrade-");
    const file = join(dir, "control.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA foreign_keys = ON;");
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 26)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run("sf_legacy_profile", T0, "provider/legacy-model", 1, 1);
    raw.prepare(
      "INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('thr_old','旧线程',?,?)",
    ).run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'cm_old','thr_old','req_old',NULL,'user','旧消息正文',?,NULL)",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_records(seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current) VALUES (1,'cr_old','memory','旧记录正文',NULL,0,?,?,'cm_old',1,1)",
    ).run(T0, T0);
    raw.prepare(
      `INSERT INTO sf_companion_action_capabilities(
         id,owner_id,action,target_kind,target_id,target_revision,bubble_id,issued_by_kind,issued_by_id,nonce,
         token_hash,ttl_seconds,created_at,expires_at,consumed_at,consumed_outcome,revoked_at,revoke_reason,version
       ) VALUES ('cac_old','owner','proposal.confirm','proposal','prop_old','n:1',NULL,'owner','owner',NULL,?,10,?,?,NULL,NULL,NULL,NULL,1)`,
    ).run(digest("9"), T0, "2026-12-01T00:00:10.000Z");
    const tables = [
      "sf_companion_profile", "sf_companion_threads", "sf_companion_messages",
      "sf_companion_records", "sf_companion_action_capabilities", "sf_companion_action_capability_audit",
    ];
    const before = Object.fromEntries(tables.map((table) => [table, raw.prepare(`SELECT * FROM ${table}`).all()]));
    expect(Number((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(26);
    raw.close();

    const db = openFileDb(file);
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(26), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    for (const table of tables) {
      if (table === "sf_companion_records") {
        // v31 appends valid_until (NULL for every old row); all original columns stay identical.
        expect(db.prepare(
          "SELECT seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current FROM sf_companion_records ORDER BY seq",
        ).all()).toEqual(before[table]);
        expect(db.prepare("SELECT valid_until FROM sf_companion_records").all()).toEqual([{ valid_until: null }]);
      } else {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(before[table]);
      }
    }
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=27").get();
    expect(ledger?.name).toBe(MIGRATION_NAME);
    expect(ledger?.checksum).toBe(all[26]!.checksum);
    const ledger28 = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=28").get();
    expect(ledger28?.name).toBe("0028_v43_companion_core_memory.sql");
    expect(ledger28?.checksum).toBe(all[27]!.checksum);
    expect(count(db, "sf_companion_attempts")).toBe(0);
    expect(count(db, "sf_companion_model_runs")).toBe(0);
    expect(count(db, "sf_companion_core_memory")).toBe(0);
    expect(new CompanionStore(db).getMessage("cm_old")?.text).toBe("旧消息正文");
    const clock = makeClock(BASE);
    const store = openStore(db, clock);
    const started = begin(store, { requestId: "req_after_upgrade" });
    expect(started.created).toBe(true);
    expect(started.attempt.state).toBe("requested");
  });

  it("S1: raw SQL cannot revive terminal rows, forge a retry parent, delete ledger rows or bypass version/CHECK guards", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const requested = begin(store, { requestId: "req_requested" }).attempt;
    const finalTarget = begin(store, { requestId: "req_final", threadId: "thr_final" }).attempt;
    clock.advance(1000);
    markSent(store, finalTarget.id, { leaseMs: 5000 });
    clock.advance(1000);
    finalize(store, finalTarget.id, { assistantMessageId: "cm_final", turnId: "turn_final", finishKind: "stop" });
    const cancelled = begin(store, { requestId: "req_cancelled", threadId: "thr_cancel" }).attempt;
    expectOk(store.cancel(cancelled.id, { reasonCode: "owner_cancelled" }));

    const finalState = rawAttempt(db, finalTarget.id);
    expect(() => db.prepare("UPDATE sf_companion_attempts SET state='requested' WHERE id=?").run(finalTarget.id)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_attempts SET assistant_message_id='cm_other' WHERE id=?").run(finalTarget.id)).toThrow();
    expect(() => db.prepare("DELETE FROM sf_companion_attempts WHERE id=?").run(finalTarget.id)).toThrow();
    expect(rawAttempt(db, finalTarget.id)).toEqual(finalState);

    expect(() => db.prepare("UPDATE sf_companion_attempts SET state='receiving', finished_at=NULL, error_code=NULL WHERE id=?").run(cancelled.id)).toThrow();
    expect(rawAttempt(db, cancelled.id).state).toBe("cancelled");
    expect(() => db.prepare("UPDATE sf_companion_attempts SET thread_id='thr_hijacked' WHERE id=?").run(requested.id)).toThrow();
    expect(() => db.prepare(
      "UPDATE sf_companion_attempts SET state='sent', sent_at=?, lease_expires_at=? WHERE id=?",
    ).run(BASE, BASE, requested.id)).toThrow();
    expect(() => db.prepare(
      "UPDATE sf_companion_attempts SET state='cancelled', updated_at=?, finished_at=?, error_code='owner_cancelled' WHERE id=?",
    ).run(BASE, BASE, requested.id)).toThrow();
    expect(rawAttempt(db, requested.id).state).toBe("requested");

    // A row cannot be born terminal, and a parent link must target an older unknown attempt with
    // the exact inherited payload binding.
    expect(() => db.prepare(
      `INSERT INTO sf_companion_attempts(id,owner_id,request_id,thread_id,surface,input_digest,state,created_at,updated_at,version)
       VALUES ('att_bad','owner','req_bad','thr','home',?,'final',?,?,1)`,
    ).run(digest("b"), BASE, BASE)).toThrow();
    expect(() => db.prepare(
      `INSERT INTO sf_companion_attempts(id,owner_id,request_id,thread_id,surface,input_digest,state,created_at,updated_at,parent_attempt_id,version)
       VALUES ('att_bad_parent','owner','req_bad_parent','thr_1','home',?, 'requested',?,?,?,1)`,
    ).run(digest("a"), BASE, BASE, requested.id)).toThrow();
    expect(() => db.prepare(
      `INSERT INTO sf_companion_attempts(id,owner_id,request_id,thread_id,surface,delivery,input_digest,state,created_at,updated_at,version)
       VALUES ('att_bad_delivery','owner','req_bad_delivery','thr','home','sms',?, 'requested',?,?,1)`,
    ).run(digest("c"), BASE, BASE)).toThrow();
    expect(() => db.prepare(
      `INSERT INTO sf_companion_attempts(id,owner_id,request_id,thread_id,surface,input_digest,state,created_at,updated_at,version)
       VALUES ('att_bad_digest','owner','req_bad_digest','thr','home','prompt-in-digest','requested',?,?,1)`,
    ).run(BASE, BASE)).toThrow();

    // A requested (never sent) attempt cannot have accounting evidence.
    expect(() => db.prepare(
      `INSERT INTO sf_companion_model_runs(attempt_id,owner_id,started_at,ended_at,finish_kind)
       VALUES (?,?,?,?,'stop')`,
    ).run(requested.id, OWNER, BASE, BASE)).toThrow();
    // Negative counters are rejected by the table CHECK on a real sent attempt.
    expect(() => db.prepare(
      `INSERT INTO sf_companion_model_runs(attempt_id,owner_id,started_at,ended_at,finish_kind,input_tokens)
       VALUES (?,?,?,?,'stop',-1)`,
    ).run(finalTarget.id, OWNER, BASE, "2026-12-21T00:00:03.000Z")).toThrow();
    // A valid raw accounting row is still protected from deletion and unscoped updates.
    db.prepare(
      `INSERT INTO sf_companion_model_runs(attempt_id,owner_id,started_at,ended_at,finish_kind,version)
       VALUES (?,?,?,?,'stop',1)`,
    ).run(finalTarget.id, OWNER, BASE, "2026-12-21T00:00:03.000Z");
    expect(() => db.prepare("DELETE FROM sf_companion_model_runs WHERE attempt_id=?").run(finalTarget.id)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_model_runs SET input_tokens=5 WHERE attempt_id=?").run(finalTarget.id)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_model_runs SET attempt_id='att_other' WHERE attempt_id=?").run(finalTarget.id)).toThrow();
  });
});

describe("begin: owner/request idempotency and payload binding", () => {
  it("B1: creates one requested attempt with defaults, safe projection and digest-only persistence", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const result = begin(store, { previousMessageId: "cm_prev", delivery: "desktop-pet", surface: "desktop-pet" });
    expect(result.created).toBe(true);
    expect(result.attempt).toMatchObject({
      ownerId: OWNER,
      requestId: "req_1",
      threadId: "thr_1",
      previousMessageId: "cm_prev",
      surface: "desktop-pet",
      delivery: "desktop-pet",
      state: "requested",
      sentAt: null,
      finishedAt: null,
      leaseExpiresAt: null,
      assistantMessageId: null,
      turnId: null,
      finishKind: null,
      errorCode: null,
      parentAttemptId: null,
      routeMeta: null,
      version: 1,
      createdAt: BASE,
      updatedAt: BASE,
    });
    expect(result.attempt.id.startsWith("att_")).toBe(true);
    const keys = Object.keys(result.attempt);
    expect(keys).not.toContain("inputDigest");
    expect(keys).not.toContain("input_digest");
    expect(JSON.stringify(result.attempt)).not.toContain(digest("a"));
    const raw = rawAttempt(db, result.attempt.id);
    expect(raw.input_digest).toBe(digest("a"));
    expect(Object.keys(raw)).not.toContain("prompt");
    expect(store.get(result.attempt.id)).toEqual(result.attempt);
    expect(store.getByRequestId("req_1")).toEqual(result.attempt);
  });

  it("B2: same owner + requestId + payload is idempotent and does not allocate/insert a second row", () => {
    const db = memoryDb();
    const clock = makeClock();
    let allocations = 0;
    const store = openStore(db, clock, OWNER, () => `att_fixed_${++allocations}`);
    const first = begin(store);
    clock.advance(5000);
    const second = expectOk(store.begin(beginInput()));
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.attempt).toEqual(first.attempt);
    expect(second.attempt.version).toBe(1);
    expect(allocations).toBe(1);
    expect(count(db, "sf_companion_attempts")).toBe(1);
    expect(store.list()).toHaveLength(1);
  });

  it("B3: same requestId with a different digest/thread/previous/surface/delivery is REQUEST_CONFLICT and never overwrites", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const created = begin(store).attempt;
    const before = rawAttempt(db, created.id);
    const conflicting: Array<Partial<BeginCompanionAttemptInput>> = [
      { inputDigest: digest("b") },
      { threadId: "thr_other" },
      { previousMessageId: "cm_other" },
      { surface: "desktop-pet" },
      { delivery: "desktop-pet" },
      { previousMessageId: "cm_other", inputDigest: digest("c") },
    ];
    for (const patch of conflicting) {
      expectFail(store.begin(beginInput({ ...patch, requestId: "req_1" })), "REQUEST_CONFLICT");
      expect(rawAttempt(db, created.id)).toEqual(before);
      expect(count(db, "sf_companion_attempts")).toBe(1);
    }
    // A second owner may legitimately reuse the client request id; owner is part of the key.
    const otherStore = openStore(db, clock, OTHER);
    const other = begin(otherStore, { ownerId: OTHER });
    expect(other.created).toBe(true);
    expect(other.attempt.id).not.toBe(created.id);
    expect(other.attempt.ownerId).toBe(OTHER);
    expect(count(db, "sf_companion_attempts")).toBe(2);
  });

  it("B4: begin validates the closed surface/delivery/reason/digest schema and rejects raw content fields", () => {
    const db = memoryDb();
    const store = openStore(db);
    const badInputs: unknown[] = [
      { ...beginInput(), prompt: "raw secret prompt" },
      { ...beginInput(), text: "raw message text" },
      { ...beginInput(), inputDigest: "not-a-hash" },
      { ...beginInput(), inputDigest: "A".repeat(64) },
      { ...beginInput(), surface: "web" },
      { ...beginInput(), delivery: "sms" },
      { ...beginInput(), threadId: "   " },
      { ...beginInput(), requestId: "req with space" },
      { ...beginInput(), previousMessageId: 123 },
      { ...beginInput(), now: "yesterday" },
    ];
    for (const bad of badInputs) {
      expectFail(store.begin(bad as BeginCompanionAttemptInput), "ATTEMPT_INVALID");
    }
    expectFail(store.begin(beginInput({ ownerId: "intruder" })), "ATTEMPT_FORBIDDEN");
    expect(count(db, "sf_companion_attempts")).toBe(0);
    expect(COMPANION_ATTEMPT_SURFACES).toEqual(["home", "desktop-pet"]);
    expect(COMPANION_ATTEMPT_DELIVERIES).toEqual(["home", "desktop-pet"]);
    expect(COMPANION_ATTEMPT_FINISH_KINDS).toContain("stop");
    expect(COMPANION_ATTEMPT_REASON_CODES).toContain("owner_cancelled");
  });

  it("B5: reads and writes are owner-scoped; same attempt id is invisible to another owner", () => {
    const db = memoryDb();
    const clock = makeClock();
    const alice = openStore(db, clock, OWNER);
    const bob = openStore(db, clock, OTHER);
    const a = begin(alice).attempt;
    expect(bob.get(a.id)).toBeNull();
    expect(bob.getByRequestId("req_1")).toBeNull();
    expect(bob.list()).toEqual([]);
    expect(bob.getModelRun(a.id)).toBeNull();
    expectFail(bob.markSent(a.id), "ATTEMPT_NOT_FOUND");
    expectFail(bob.markReceiving(a.id), "ATTEMPT_NOT_FOUND");
    expectFail(bob.cancel(a.id, { reasonCode: "owner_cancelled" }), "ATTEMPT_NOT_FOUND");
    expectFail(bob.markUnknown(a.id, { reasonCode: "result_missing" }), "ATTEMPT_NOT_FOUND");
    expectFail(bob.finalize(a.id, { assistantMessageId: "cm_x", turnId: "turn_x", finishKind: "stop" }), "ATTEMPT_NOT_FOUND");
    expect(rawAttempt(db, a.id).state).toBe("requested");
    expect(alice.get(a.id)).not.toBeNull();
  });
});

describe("attempt state machine: sent → receiving → final, cancel/interrupt/unknown", () => {
  it("T1: markSent moves only requested→sent, writes sentAt/lease/routeMeta and is idempotent for identical replay", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    const routeMeta = {
      engine: "direct" as const,
      providerRoute: "provider-a",
      modelRef: "provider-a/model-x",
      fallbackKind: "none" as const,
    };
    const sent = markSent(store, a.id, { leaseMs: 5000, routeMeta });
    expect(sent).toMatchObject({
      state: "sent",
      sentAt: BASE,
      updatedAt: BASE,
      leaseExpiresAt: "2026-12-21T00:00:05.000Z",
      routeMeta,
      version: 2,
      finishedAt: null,
      assistantMessageId: null,
      turnId: null,
      finishKind: null,
      errorCode: null,
    });
    clock.advance(1000);
    const replay = markSent(store, a.id, { leaseMs: 999_000, routeMeta });
    expect(replay).toEqual(sent); // idempotent replay never extends the lease or bumps version
    expect(markSent(store, a.id)).toEqual(sent);
    const rawSent = rawAttempt(db, a.id);
    expectFail(store.markSent(a.id, { routeMeta: { ...routeMeta, modelRef: "provider-a/model-y" } }), "INVALID_STATE");
    expect(rawAttempt(db, a.id)).toEqual(rawSent);
    expect(rawAttempt(db, a.id).version).toBe(2);

    const b = begin(store, { requestId: "req_b", threadId: "thr_b" }).attempt;
    markSent(store, b.id);
    markReceiving(store, b.id);
    expectFail(store.markSent(b.id), "INVALID_STATE");
    expect(rawAttempt(db, b.id).state).toBe("receiving");

    const c = begin(store, { requestId: "req_c", threadId: "thr_c" }).attempt;
    for (const leaseMs of [-1, 1.5, Number.NaN, 86_400_001]) {
      expectFail(store.markSent(c.id, { leaseMs }), "ATTEMPT_INVALID");
    }
    expect(rawAttempt(db, c.id).state).toBe("requested");
  });

  it("T2: markReceiving is sent→receiving only; repeating on receiving is idempotent and it cannot rewind", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    expectFail(store.markReceiving(a.id), "INVALID_STATE");
    expect(rawAttempt(db, a.id).state).toBe("requested");
    markSent(store, a.id, { leaseMs: 10_000 });
    clock.advance(1000);
    const receiving = markReceiving(store, a.id);
    expect(receiving).toMatchObject({ state: "receiving", sentAt: BASE, version: 3, updatedAt: "2026-12-21T00:00:01.000Z" });
    clock.advance(1000);
    const replay = markReceiving(store, a.id);
    expect(replay).toEqual(receiving);
    expect(rawAttempt(db, a.id).version).toBe(3);
    expectFail(store.markSent(a.id, { routeMeta: { engine: "native", providerRoute: "p", modelRef: "p/m" } }), "INVALID_STATE");
    expect(rawAttempt(db, a.id).state).toBe("receiving");
  });

  it("T3: finalize succeeds only from sent/receiving with message+turn+finishKind and is the sole success predicate", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    expect(isCompanionAttemptSuccessful(a)).toBe(false);
    markSent(store, a.id);
    expect(isCompanionAttemptSuccessful(markSent(store, a.id))).toBe(false);
    clock.advance(1000);
    const finalA = finalize(store, a.id, { assistantMessageId: "cm_a", turnId: "turn_a", finishKind: "stop" });
    expect(finalA).toMatchObject({
      state: "final",
      assistantMessageId: "cm_a",
      turnId: "turn_a",
      finishKind: "stop",
      finishedAt: "2026-12-21T00:00:01.000Z",
      leaseExpiresAt: null,
      errorCode: null,
      version: 3,
    });
    expect(isCompanionAttemptSuccessful(finalA)).toBe(true);

    const b = begin(store, { requestId: "req_b", threadId: "thr_b" }).attempt;
    markSent(store, b.id);
    markReceiving(store, b.id);
    clock.advance(1000);
    const finalB = finalize(store, b.id, { assistantMessageId: "cm_b", turnId: "turn_b", finishKind: "tool-calls" });
    expect(finalB.state).toBe("final");
    expect(finalB.version).toBe(4);
    expect(isCompanionAttemptSuccessful(finalB)).toBe(true);
    expect(isCompanionAttemptSuccessful({ ...finalB, assistantMessageId: null })).toBe(false);
    expect(isCompanionAttemptSuccessful({ ...finalB, turnId: null })).toBe(false);
  });

  it("T4: finalize rejects requested/terminal states and invalid message/turn/finishKind without mutating rows", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const requested = begin(store).attempt;
    expectFail(store.finalize(requested.id, { assistantMessageId: "cm_req", turnId: "turn_req", finishKind: "stop" }), "INVALID_STATE");

    const sent = begin(store, { requestId: "req_sent", threadId: "thr_sent" }).attempt;
    markSent(store, sent.id);
    const before = rawAttempt(db, sent.id);
    expectFail(store.finalize(sent.id, { assistantMessageId: "", turnId: "turn_x", finishKind: "stop" }), "ATTEMPT_INVALID");
    expectFail(store.finalize(sent.id, { assistantMessageId: "cm_x", turnId: "", finishKind: "stop" }), "ATTEMPT_INVALID");
    expectFail(store.finalize(sent.id, { assistantMessageId: "cm_x", turnId: "turn_x", finishKind: "bogus" as never }), "ATTEMPT_INVALID");
    expectFail(store.finalize(sent.id, { assistantMessageId: "cm_x", turnId: "turn_x", finishKind: "stop", usage: { inputTokens: -1 } }), "ATTEMPT_INVALID");
    expect(rawAttempt(db, sent.id)).toEqual(before);

    const cancelled = begin(store, { requestId: "req_cancelled", threadId: "thr_cancel" }).attempt;
    expectOk(store.cancel(cancelled.id, { reasonCode: "owner_cancelled" }));
    expectFail(store.finalize(cancelled.id, { assistantMessageId: "cm_c", turnId: "turn_c", finishKind: "stop" }), "INVALID_STATE");

    const interrupted = begin(store, { requestId: "req_interrupted", threadId: "thr_int" }).attempt;
    markSent(store, interrupted.id);
    expectOk(store.interrupt(interrupted.id, { reasonCode: "owner_interrupted" }));
    expectFail(store.finalize(interrupted.id, { assistantMessageId: "cm_i", turnId: "turn_i", finishKind: "stop" }), "INVALID_STATE");

    const unknown = begin(store, { requestId: "req_unknown", threadId: "thr_unknown" }).attempt;
    markSent(store, unknown.id);
    expectOk(store.markUnknown(unknown.id, { reasonCode: "result_missing" }));
    expectFail(store.finalize(unknown.id, { assistantMessageId: "cm_u", turnId: "turn_u", finishKind: "stop" }), "INVALID_STATE");
    expect(rawAttempt(db, requested.id).state).toBe("requested");
    expect(rawAttempt(db, cancelled.id).state).toBe("cancelled");
    expect(rawAttempt(db, interrupted.id).state).toBe("interrupted");
    expect(rawAttempt(db, unknown.id).state).toBe("unknown");
  });

  it("T5: final is idempotent for identical params and immutable against changed message/turn/finish/cancel", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    markSent(store, a.id);
    clock.advance(1000);
    const params = { assistantMessageId: "cm_idem", turnId: "turn_idem", finishKind: "stop" as const };
    const first = finalize(store, a.id, params);
    clock.advance(5000);
    const replay = finalize(store, a.id, params);
    expect(replay).toEqual(first);
    expect(replay.version).toBe(3);
    const rawFinal = rawAttempt(db, a.id);
    for (const patch of [
      { assistantMessageId: "cm_other" },
      { turnId: "turn_other" },
      { finishKind: "error" as const },
      { assistantMessageId: "cm_other", turnId: "turn_other" },
    ]) {
      expectFail(store.finalize(a.id, { ...params, ...patch }), "INVALID_STATE");
      expect(rawAttempt(db, a.id)).toEqual(rawFinal);
      expect((store.get(a.id))).toEqual(first);
    }
    expectFail(store.cancel(a.id, { reasonCode: "owner_cancelled" }), "INVALID_STATE");
    expectFail(store.interrupt(a.id, { reasonCode: "owner_interrupted" }), "INVALID_STATE");
    expectFail(store.markUnknown(a.id, { reasonCode: "result_missing" }), "INVALID_STATE");
    expectFail(store.markSent(a.id), "INVALID_STATE");
    expectFail(store.markReceiving(a.id), "INVALID_STATE");
  });

  it("T6: duplicate assistantMessageId or turnId is rejected atomically and the second attempt remains receiving", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    markSent(store, a.id);
    finalize(store, a.id, { assistantMessageId: "cm_dup", turnId: "turn_dup", finishKind: "stop" });

    const b = begin(store, { requestId: "req_b", threadId: "thr_b" }).attempt;
    markSent(store, b.id);
    markReceiving(store, b.id);
    const before = rawAttempt(db, b.id);
    expectFail(store.finalize(b.id, { assistantMessageId: "cm_dup", turnId: "turn_unique_1", finishKind: "stop" }), "ATTEMPT_CONFLICT");
    expect(rawAttempt(db, b.id)).toEqual(before);
    expect(count(db, "sf_companion_model_runs", "attempt_id=?", b.id)).toBe(0);
    expectFail(store.finalize(b.id, { assistantMessageId: "cm_unique_2", turnId: "turn_dup", finishKind: "stop" }), "ATTEMPT_CONFLICT");
    expect(rawAttempt(db, b.id)).toEqual(before);
    expect(count(db, "sf_companion_model_runs", "attempt_id=?", b.id)).toBe(0);
    const finalB = finalize(store, b.id, { assistantMessageId: "cm_unique_2", turnId: "turn_unique_1", finishKind: "stop" });
    expect(finalB.state).toBe("final");
  });

  it("T7: explicit cancel works from requested/sent/receiving, records only a safe code, is idempotent and irreversible", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const requested = begin(store).attempt;
    const cancelledReq = expectOk(store.cancel(requested.id, { reasonCode: "owner_cancelled" }));
    expect(cancelledReq).toMatchObject({
      state: "cancelled", errorCode: "owner_cancelled", sentAt: null, assistantMessageId: null,
      turnId: null, finishKind: null, version: 2,
    });
    expect(rawAttempt(db, requested.id).error_code).toBe("owner_cancelled");
    expect(isCompanionAttemptSuccessful(cancelledReq)).toBe(false);
    clock.advance(1000);
    expect(expectOk(store.cancel(requested.id, { reasonCode: "owner_cancelled" }))).toEqual(cancelledReq);
    expectFail(store.cancel(requested.id, { reasonCode: "session_closed" }), "INVALID_STATE");
    expectFail(store.markSent(requested.id), "INVALID_STATE");
    expectFail(store.markReceiving(requested.id), "INVALID_STATE");
    expectFail(store.finalize(requested.id, { assistantMessageId: "cm_c", turnId: "turn_c", finishKind: "stop" }), "INVALID_STATE");

    const sent = begin(store, { requestId: "req_sent", threadId: "thr_sent" }).attempt;
    markSent(store, sent.id);
    const sentBeforeCancel = store.get(sent.id)!;
    const cancelledSent = expectOk(store.cancel(sent.id, { reasonCode: "session_closed" }));
    expect(cancelledSent.sentAt).toBe(sentBeforeCancel.sentAt);
    expect(cancelledSent.errorCode).toBe("session_closed");

    const receiving = begin(store, { requestId: "req_recv", threadId: "thr_recv" }).attempt;
    markSent(store, receiving.id);
    markReceiving(store, receiving.id);
    const cancelledReceiving = expectOk(store.cancel(receiving.id, { reasonCode: "owner_cancelled" }));
    expect(cancelledReceiving.state).toBe("cancelled");
    expect(cancelledReceiving.errorCode).toBe("owner_cancelled");

    const finalAttempt = begin(store, { requestId: "req_final", threadId: "thr_final" }).attempt;
    markSent(store, finalAttempt.id);
    finalize(store, finalAttempt.id, { assistantMessageId: "cm_final", turnId: "turn_final", finishKind: "stop" });
    expectFail(store.cancel(finalAttempt.id, { reasonCode: "owner_cancelled" }), "INVALID_STATE");

    const guarded = begin(store, { requestId: "req_guard", threadId: "thr_guard" }).attempt;
    const rawSecret = "provider stack trace with sk-secret-123";
    expectFail(store.cancel(guarded.id, { reasonCode: rawSecret as never }), "ATTEMPT_INVALID");
    expect(rawAttempt(db, guarded.id).state).toBe("requested");
    expect(JSON.stringify(store.list())).not.toContain(rawSecret);
  });

  it("T8: interrupt is distinct from cancel, works from requested/sent/receiving with a safe reason and cannot be overwritten", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    const interruptedA = expectOk(store.interrupt(a.id, { reasonCode: "owner_interrupted" }));
    expect(interruptedA).toMatchObject({
      state: "interrupted", errorCode: "owner_interrupted", sentAt: null, assistantMessageId: null,
      turnId: null, finishKind: null, finishedAt: BASE, leaseExpiresAt: null, version: 2,
    });
    expect(isCompanionAttemptSuccessful(interruptedA)).toBe(false);
    clock.advance(1000);
    expect(expectOk(store.interrupt(a.id, { reasonCode: "owner_interrupted" }))).toEqual(interruptedA);
    expectFail(store.interrupt(a.id, { reasonCode: "session_closed" }), "INVALID_STATE");
    expectFail(store.cancel(a.id, { reasonCode: "owner_cancelled" }), "INVALID_STATE");
    expectFail(store.markUnknown(a.id, { reasonCode: "result_missing" }), "INVALID_STATE");
    expectFail(store.markSent(a.id), "INVALID_STATE");

    const b = begin(store, { requestId: "req_b", threadId: "thr_b" }).attempt;
    markSent(store, b.id);
    markReceiving(store, b.id);
    const receivingBeforeInterrupt = store.get(b.id)!;
    const interruptedB = expectOk(store.interrupt(b.id, { reasonCode: "transport_error" }));
    expect(interruptedB.state).toBe("interrupted");
    expect(interruptedB.sentAt).toBe(receivingBeforeInterrupt.sentAt);
    expect(interruptedB.errorCode).toBe("transport_error");
    expect(interruptedB.version).toBe(4);

    const c = begin(store, { requestId: "req_c", threadId: "thr_c" }).attempt;
    markSent(store, c.id);
    finalize(store, c.id, { assistantMessageId: "cm_c", turnId: "turn_c", finishKind: "stop" });
    expectFail(store.interrupt(c.id, { reasonCode: "owner_interrupted" }), "INVALID_STATE");
    expectFail(store.interrupt(b.id, { reasonCode: "raw upstream stack" as never }), "ATTEMPT_INVALID");
    expect(rawAttempt(db, b.id).state).toBe("interrupted");
  });

  it("T9: markUnknown is only for sent/receiving, not requested; same reason is idempotent and unknown never succeeds", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const requested = begin(store).attempt;
    expectFail(store.markUnknown(requested.id, { reasonCode: "send_outcome_unknown" }), "INVALID_STATE");
    expect(rawAttempt(db, requested.id).state).toBe("requested");

    const sent = begin(store, { requestId: "req_sent", threadId: "thr_sent" }).attempt;
    markSent(store, sent.id, { leaseMs: 5000 });
    const unknownSent = expectOk(store.markUnknown(sent.id, { reasonCode: "send_outcome_unknown" }));
    expect(unknownSent).toMatchObject({
      state: "unknown", errorCode: "send_outcome_unknown", sentAt: BASE,
      finishedAt: BASE, leaseExpiresAt: null, assistantMessageId: null, turnId: null,
      finishKind: null, version: 3,
    });
    expect(isCompanionAttemptSuccessful(unknownSent)).toBe(false);
    clock.advance(1000);
    expect(expectOk(store.markUnknown(sent.id, { reasonCode: "send_outcome_unknown" }))).toEqual(unknownSent);
    expectFail(store.markUnknown(sent.id, { reasonCode: "lease_expired" }), "INVALID_STATE");
    expectFail(store.cancel(sent.id, { reasonCode: "owner_cancelled" }), "INVALID_STATE");
    expectFail(store.interrupt(sent.id, { reasonCode: "owner_interrupted" }), "INVALID_STATE");
    expectFail(store.finalize(sent.id, { assistantMessageId: "cm_u", turnId: "turn_u", finishKind: "stop" }), "INVALID_STATE");
    expectFail(store.markSent(sent.id), "INVALID_STATE");
    expectFail(store.markReceiving(sent.id), "INVALID_STATE");

    const receiving = begin(store, { requestId: "req_recv", threadId: "thr_recv" }).attempt;
    markSent(store, receiving.id);
    markReceiving(store, receiving.id);
    const unknownReceiving = expectOk(store.markUnknown(receiving.id, { reasonCode: "result_missing" }));
    expect(unknownReceiving.state).toBe("unknown");
    expect(unknownReceiving.errorCode).toBe("result_missing");
    expect(unknownReceiving.version).toBe(4);

    const guarded = begin(store, { requestId: "req_guard", threadId: "thr_guard" }).attempt;
    markSent(store, guarded.id);
    expectFail(store.markUnknown(guarded.id, { reasonCode: "raw provider exception" as never }), "ATTEMPT_INVALID");
    expect(rawAttempt(db, guarded.id).state).toBe("sent");
    expect(JSON.stringify(store.list())).not.toContain("raw provider exception");
  });
});

describe("stale recovery and explicit retry", () => {
  it("R1: stale requested→failed(requested_expired); fresh requested stays; recovery allocates no id, retries nothing, creates no rows, and is idempotent", () => {
    const db = memoryDb();
    const clock = makeClock();
    let allocations = 0;
    const store = openStore(db, clock, OWNER, () => `att_r1_${++allocations}`);
    const stale = begin(store, { requestId: "req_stale" }).attempt;
    clock.advance(8000);
    const fresh = begin(store, { requestId: "req_fresh" }).attempt;
    const allocationsBefore = allocations;
    const now = new Date(Date.parse(BASE) + 10_000).toISOString();
    const recovered = expectOk(store.recoverStale({ now, requestedStaleMs: 5000 }));
    expect(recovered.recoveredIds).toEqual([stale.id]);
    expect(recovered.recovered).toEqual([
      { attemptId: stale.id, previousState: "requested", state: "failed", errorCode: "requested_expired" },
    ]);
    expect(store.get(stale.id)).toMatchObject({
      state: "failed", errorCode: "requested_expired", sentAt: null, finishedAt: now,
      leaseExpiresAt: null, assistantMessageId: null, turnId: null, finishKind: null, version: 2,
    });
    expect(store.get(fresh.id)).toMatchObject({ state: "requested", version: 1, errorCode: null });
    expect(allocations).toBe(allocationsBefore); // no new attempt / no automatic retry
    expect(count(db, "sf_companion_attempts")).toBe(2);
    expect(count(db, "sf_companion_model_runs")).toBe(0);
    expect(count(db, "sf_companion_messages")).toBe(0);
    expect(store.getModelRun(stale.id)).toBeNull();
    const again = expectOk(store.recoverStale({ now, requestedStaleMs: 5000 }));
    expect(again).toEqual({ recovered: [], recoveredIds: [] });
    expect(allocations).toBe(allocationsBefore);
    expect(store.get(stale.id)?.version).toBe(2);
  });

  it("R2: expired-lease sent/receiving→unknown(lease_expired), while a sent attempt with a live lease stays sent", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const expiredSent = begin(store, { requestId: "req_exp_sent" }).attempt;
    markSent(store, expiredSent.id, { leaseMs: 500 }); // lease BASE+500
    clock.advance(800);
    const expiredReceiving = begin(store, { requestId: "req_exp_recv", threadId: "thr_recv" }).attempt;
    markSent(store, expiredReceiving.id, { leaseMs: 1000 }); // lease BASE+1800
    markReceiving(store, expiredReceiving.id);
    const liveSent = begin(store, { requestId: "req_live_sent", threadId: "thr_live" }).attempt;
    markSent(store, liveSent.id, { leaseMs: 1000 }); // lease BASE+1800
    clock.advance(800); // now BASE+1600
    const now = clock.iso();
    const recovered = expectOk(store.recoverStale({ now }));
    expect(recovered.recoveredIds).toEqual([expiredSent.id]);
    expect(recovered.recovered[0]).toEqual({
      attemptId: expiredSent.id, previousState: "sent", state: "unknown", errorCode: "lease_expired",
    });
    expect(store.get(expiredSent.id)).toMatchObject({
      state: "unknown", errorCode: "lease_expired", sentAt: BASE, finishedAt: now,
      leaseExpiresAt: null, version: 3,
    });
    expect(store.get(expiredReceiving.id)).toMatchObject({ state: "receiving", leaseExpiresAt: "2026-12-21T00:00:01.800Z" });
    expect(store.get(liveSent.id)).toMatchObject({ state: "sent", leaseExpiresAt: "2026-12-21T00:00:01.800Z" });
    clock.advance(500); // now BASE+2100: both remaining leases are expired
    const second = expectOk(store.recoverStale({ now: clock.iso() }));
    expect(second.recoveredIds.sort()).toEqual([expiredReceiving.id, liveSent.id].sort());
    expect(second.recovered.every((entry) => entry.state === "unknown" && entry.errorCode === "lease_expired")).toBe(true);
    expect(store.get(expiredReceiving.id)).toMatchObject({ state: "unknown", errorCode: "lease_expired" });
    expect(isCompanionAttemptSuccessful(store.get(expiredReceiving.id)!)).toBe(false);
    expect(count(db, "sf_companion_attempts")).toBe(3);
    expect(count(db, "sf_companion_model_runs")).toBe(0);
  });

  it("R3: sentStaleMs forces age-based unknown even with a future lease; recovery is owner-scoped", () => {
    const db = memoryDb();
    const clock = makeClock();
    const ownerStore = openStore(db, clock, OWNER);
    const otherStore = openStore(db, clock, OTHER);
    const oldSent = begin(ownerStore, { requestId: "req_old" }).attempt;
    markSent(ownerStore, oldSent.id, { leaseMs: 60_000 });
    const otherOld = begin(otherStore, { ownerId: OTHER, requestId: "req_old" }).attempt;
    markSent(otherStore, otherOld.id, { leaseMs: 60_000 });
    clock.advance(1500);
    const freshSent = begin(ownerStore, { requestId: "req_fresh", threadId: "thr_fresh" }).attempt;
    markSent(ownerStore, freshSent.id, { leaseMs: 60_000 });
    clock.advance(500); // BASE+2000
    const recovered = expectOk(ownerStore.recoverStale({ now: clock.iso(), sentStaleMs: 1000 }));
    expect(recovered.recoveredIds).toEqual([oldSent.id]);
    expect(recovered.recovered[0]).toMatchObject({ previousState: "sent", state: "unknown", errorCode: "lease_expired" });
    expect(ownerStore.get(freshSent.id)?.state).toBe("sent");
    expect(otherStore.get(otherOld.id)?.state).toBe("sent");
    expect(otherStore.get(otherOld.id)?.version).toBe(2);
    expect(count(db, "sf_companion_model_runs")).toBe(0);
  });

  it("R4: recovery never touches final/cancelled/interrupted/unknown/failed rows and never re-sends", () => {
    const db = memoryDb();
    const clock = makeClock();
    let allocations = 0;
    const store = openStore(db, clock, OWNER, () => `att_r4_${++allocations}`);
    const finalAttempt = begin(store, { requestId: "req_final" }).attempt;
    markSent(store, finalAttempt.id);
    finalize(store, finalAttempt.id, { assistantMessageId: "cm_final", turnId: "turn_final", finishKind: "stop" });
    const cancelled = begin(store, { requestId: "req_cancelled", threadId: "thr_c" }).attempt;
    expectOk(store.cancel(cancelled.id, { reasonCode: "owner_cancelled" }));
    const interrupted = begin(store, { requestId: "req_int", threadId: "thr_i" }).attempt;
    markSent(store, interrupted.id);
    expectOk(store.interrupt(interrupted.id, { reasonCode: "owner_interrupted" }));
    const unknown = begin(store, { requestId: "req_unknown", threadId: "thr_u" }).attempt;
    markSent(store, unknown.id);
    expectOk(store.markUnknown(unknown.id, { reasonCode: "send_outcome_unknown" }));
    const failed = begin(store, { requestId: "req_failed", threadId: "thr_f" }).attempt;
    expectOk(store.recoverStale({ now: new Date(Date.parse(BASE) + 60_000).toISOString(), requestedStaleMs: 1000 }));
    const rows = [finalAttempt.id, cancelled.id, interrupted.id, unknown.id, failed.id]
      .map((id) => rawAttempt(db, id));
    const allocationsBefore = allocations;
    const later = new Date(Date.parse(BASE) + 120_000).toISOString();
    expect(expectOk(store.recoverStale({ now: later, requestedStaleMs: 0, sentStaleMs: 0 })))
      .toEqual({ recovered: [], recoveredIds: [] });
    for (const original of rows) {
      expect(rawAttempt(db, String(original.id))).toEqual(original);
    }
    expect(allocations).toBe(allocationsBefore);
    expect(count(db, "sf_companion_attempts")).toBe(5);
    expect(count(db, "sf_companion_model_runs")).toBe(0);
  });

  it("E1: explicitRetry creates a fresh requested attempt with parent=old unknown, inherits binding, leaves old untouched and is idempotent", () => {
    const db = memoryDb();
    const clock = makeClock();
    let allocations = 0;
    const store = openStore(db, clock, OWNER, () => `att_e1_${++allocations}`);
    const old = begin(store, {
      requestId: "req_old", threadId: "thr_old", previousMessageId: "cm_prev",
      surface: "desktop-pet", delivery: "desktop-pet", inputDigest: digest("d"),
    }).attempt;
    markSent(store, old.id, { leaseMs: 1000 });
    clock.advance(1000);
    expectOk(store.recoverStale({ now: clock.iso() }));
    const oldBefore = rawAttempt(db, old.id);
    expect(oldBefore.state).toBe("unknown");
    const allocationsBefore = allocations;
    clock.advance(1000);
    const child = expectOk(store.explicitRetry(old.id, { ownerId: OWNER, newRequestId: "req_retry_1" }));
    expect(child).toMatchObject({
      ownerId: OWNER, requestId: "req_retry_1", threadId: "thr_old", previousMessageId: "cm_prev",
      surface: "desktop-pet", delivery: "desktop-pet", state: "requested", parentAttemptId: old.id,
      sentAt: null, finishedAt: null, leaseExpiresAt: null, assistantMessageId: null, turnId: null,
      finishKind: null, errorCode: null, routeMeta: null, version: 1, createdAt: clock.iso(), updatedAt: clock.iso(),
    });
    expect(child.id).not.toBe(old.id);
    expect(Object.keys(child)).not.toContain("inputDigest");
    expect(rawAttempt(db, child.id).input_digest).toBe(digest("d"));
    expect(rawAttempt(db, old.id)).toEqual(oldBefore);
    expect(allocations).toBe(allocationsBefore + 1);
    const replay = expectOk(store.explicitRetry(old.id, { ownerId: OWNER, newRequestId: "req_retry_1" }));
    expect(replay).toEqual(child);
    expect(allocations).toBe(allocationsBefore + 1);
    expect(count(db, "sf_companion_attempts")).toBe(2);
    expect(count(db, "sf_companion_model_runs")).toBe(0);
  });

  it("E2: explicitRetry rejects every non-unknown old state, cross-parent newRequestId reuse, owner mismatch and request-id recycling", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock, OWNER);
    const unknownOne = (() => {
      const a = begin(store, { requestId: "req_u1" }).attempt;
      markSent(store, a.id);
      return expectOk(store.markUnknown(a.id, { reasonCode: "send_outcome_unknown" }));
    })();
    const unknownTwo = (() => {
      const a = begin(store, { requestId: "req_u2", threadId: "thr_2" }).attempt;
      markSent(store, a.id);
      return expectOk(store.markUnknown(a.id, { reasonCode: "send_outcome_unknown" }));
    })();
    const requested = begin(store, { requestId: "req_req", threadId: "thr_3" }).attempt;
    const sent = begin(store, { requestId: "req_sent", threadId: "thr_4" }).attempt;
    markSent(store, sent.id);
    const receiving = begin(store, { requestId: "req_recv", threadId: "thr_5" }).attempt;
    markSent(store, receiving.id);
    markReceiving(store, receiving.id);
    const finalAttempt = begin(store, { requestId: "req_final", threadId: "thr_6" }).attempt;
    markSent(store, finalAttempt.id);
    finalize(store, finalAttempt.id, { assistantMessageId: "cm_final_e2", turnId: "turn_final_e2", finishKind: "stop" });
    const cancelled = begin(store, { requestId: "req_cancel", threadId: "thr_7" }).attempt;
    expectOk(store.cancel(cancelled.id, { reasonCode: "owner_cancelled" }));
    const interrupted = begin(store, { requestId: "req_int", threadId: "thr_8" }).attempt;
    markSent(store, interrupted.id);
    expectOk(store.interrupt(interrupted.id, { reasonCode: "owner_interrupted" }));
    const failedReq = begin(store, { requestId: "req_fail", threadId: "thr_9" }).attempt;
    expectOk(store.recoverStale({ now: new Date(Date.parse(BASE) + 60_000).toISOString(), requestedStaleMs: 1 }));

    for (const old of [requested, sent, receiving, finalAttempt, cancelled, interrupted, failedReq]) {
      expectFail(store.explicitRetry(old.id, {
        ownerId: OWNER, newRequestId: `req_retry_${old.requestId}`,
      }), "INVALID_STATE");
    }
    const child = expectOk(store.explicitRetry(unknownOne.id, { ownerId: OWNER, newRequestId: "req_child" }));
    expectFail(store.explicitRetry(unknownTwo.id, { ownerId: OWNER, newRequestId: "req_child" }), "REQUEST_CONFLICT");
    expect(store.getByRequestId("req_child")?.id).toBe(child.id);
    expectFail(store.explicitRetry(unknownOne.id, { ownerId: OWNER, newRequestId: requested.requestId }), "REQUEST_CONFLICT");
    expectFail(store.explicitRetry(unknownOne.id, { ownerId: OWNER, newRequestId: unknownOne.requestId }), "REQUEST_CONFLICT");
    expectFail(store.explicitRetry(unknownOne.id, { ownerId: OTHER, newRequestId: "req_child_2" }), "ATTEMPT_FORBIDDEN");
    const otherStore = openStore(db, clock, OTHER);
    expectFail(otherStore.explicitRetry(unknownOne.id, { ownerId: OTHER, newRequestId: "req_child_3" }), "ATTEMPT_NOT_FOUND");
    expect(rawAttempt(db, unknownOne.id).state).toBe("unknown");
    expect(rawAttempt(db, unknownTwo.id).state).toBe("unknown");
  });

  it("E3: the explicit retry is a normal new attempt that can finalize; the old unknown remains unknown and never reuses its result", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const old = begin(store, { requestId: "req_old" }).attempt;
    markSent(store, old.id);
    expectOk(store.markUnknown(old.id, { reasonCode: "result_missing" }));
    const oldBefore = rawAttempt(db, old.id);
    const child = expectOk(store.explicitRetry(old.id, { ownerId: OWNER, newRequestId: "req_child" }));
    clock.advance(1000);
    markSent(store, child.id);
    clock.advance(1000);
    const finalChild = finalize(store, child.id, { assistantMessageId: "cm_child", turnId: "turn_child", finishKind: "stop" });
    expect(finalChild.state).toBe("final");
    expect(finalChild.parentAttemptId).toBe(old.id);
    expect(isCompanionAttemptSuccessful(finalChild)).toBe(true);
    expect(rawAttempt(db, old.id)).toEqual(oldBefore);
    expect(store.get(old.id)).toMatchObject({ state: "unknown", assistantMessageId: null, turnId: null, parentAttemptId: null });
    expect(count(db, "sf_companion_attempts")).toBe(2);
  });
});

describe("safe reads, restart recovery and owner isolation", () => {
  it("V1: get/getByRequestId/list return safe projections without inputDigest; list supports state/thread filters and pagination", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a1 = begin(store, { requestId: "req_1", threadId: "thr_1", inputDigest: digest("1") }).attempt;
    clock.advance(1000);
    const a2 = begin(store, { requestId: "req_2", threadId: "thr_2", inputDigest: digest("2") }).attempt;
    markSent(store, a2.id);
    clock.advance(1000);
    const a3 = begin(store, { requestId: "req_3", threadId: "thr_1", inputDigest: digest("3") }).attempt;
    markSent(store, a3.id);
    markReceiving(store, a3.id);
    finalize(store, a3.id, { assistantMessageId: "cm_list", turnId: "turn_list", finishKind: "stop" });
    clock.advance(1000);
    const a4 = begin(store, { requestId: "req_4", threadId: "thr_2", inputDigest: digest("4") }).attempt;
    expectOk(store.cancel(a4.id, { reasonCode: "owner_cancelled" }));

    expect(store.list().map((a) => a.id)).toEqual([a4.id, a3.id, a2.id, a1.id]);
    expect(store.list({ state: "final" }).map((a) => a.id)).toEqual([a3.id]);
    expect(store.list({ threadId: "thr_2" }).map((a) => a.id)).toEqual([a4.id, a2.id]);
    expect(store.list({ state: "requested", threadId: "thr_1" }).map((a) => a.id)).toEqual([a1.id]);
    expect(store.list({ limit: 2, offset: 1 }).map((a) => a.id)).toEqual([a3.id, a2.id]);
    expect(store.list({ limit: 1, offset: 10 })).toEqual([]);
    expect(store.get("att_missing")).toBeNull();
    expect(store.get("bad id")).toBeNull();
    expect(store.getByRequestId("bad id")).toBeNull();
    expect(store.getByRequestId("req_missing")).toBeNull();
    expect(store.getModelRun("att_missing")).toBeNull();
    for (const view of [store.get(a1.id)!, store.getByRequestId("req_2")!, ...store.list()]) {
      expect(Object.keys(view)).not.toContain("inputDigest");
      expect(Object.keys(view)).not.toContain("input_digest");
      const serialized = JSON.stringify(view);
      for (const hex of ["1", "2", "3", "4"]) expect(serialized).not.toContain(digest(hex));
    }
    expect(() => store.list({ state: "bogus" as never })).toThrow(CompanionAttemptError);
    expect(() => store.list({ limit: 0 })).toThrow(CompanionAttemptError);
    expect(() => store.list({ offset: -1 })).toThrow(CompanionAttemptError);
  });

  it("P1: closing/reopening real SQLite preserves attempts and ModelRuns; terminal rows remain immutable and migrations are not re-applied", () => {
    const dir = tempDir("sf-attempt-restart-");
    const file = join(dir, "control.sqlite");
    const clock = makeClock();
    const first = openSqlite(file);
    let firstClosed = false;
    cleanups.push(() => {
      if (!firstClosed) {
        firstClosed = true;
        first.close();
      }
    });
    const store1 = openStore(first, clock);
    const finalAttempt = begin(store1, { requestId: "req_final" }).attempt;
    markSent(store1, finalAttempt.id, { routeMeta: { engine: "native", providerRoute: "route-a", modelRef: "route-a/model" } });
    clock.advance(1000);
    finalize(store1, finalAttempt.id, {
      assistantMessageId: "cm_restart", turnId: "turn_restart", finishKind: "stop",
      usage: { inputTokens: 12, outputTokens: 0, cacheReadTokens: null },
    });
    const cancelled = begin(store1, { requestId: "req_cancel", threadId: "thr_c" }).attempt;
    expectOk(store1.cancel(cancelled.id, { reasonCode: "owner_cancelled" }));
    const finalBefore = store1.get(finalAttempt.id);
    const runBefore = store1.getModelRun(finalAttempt.id);
    first.close();
    firstClosed = true;

    const second = openSqlite(file);
    let secondClosed = false;
    cleanups.push(() => {
      if (!secondClosed) {
        secondClosed = true;
        second.close();
      }
    });
    const store2 = openStore(second, clock);
    expect(store2.get(finalAttempt.id)).toEqual(finalBefore);
    expect(store2.getModelRun(finalAttempt.id)).toEqual(runBefore);
    expect(store2.get(cancelled.id)).toMatchObject({ state: "cancelled", errorCode: "owner_cancelled", version: 2 });
    expect(count(second, "sf_migrations", "version=28")).toBe(1);
    expect(count(second, "sf_migrations", "version=29")).toBe(1);
    expect(count(second, "sf_migrations", "version=30")).toBe(1);
    expect(count(second, "sf_migrations", "version=31")).toBe(1);
    expect(count(second, "sf_migrations", "version=32")).toBe(1);
    expect(count(second, "sf_migrations", "version=33")).toBe(1);
    expect(count(second, "sf_migrations", "version=34")).toBe(1);
    expect(count(second, "sf_migrations", "version=35")).toBe(1);
    expect(count(second, "sf_migrations")).toBe(CONTROL_MIGRATION_COUNT);
    expectFail(store2.cancel(finalAttempt.id, { reasonCode: "owner_cancelled" }), "INVALID_STATE");
    expectFail(store2.markSent(finalAttempt.id), "INVALID_STATE");
    expectFail(store2.markSent(cancelled.id), "INVALID_STATE");
    expect(expectOk(store2.recoverStale({ now: new Date(Date.parse(BASE) + 600_000).toISOString() })))
      .toEqual({ recovered: [], recoveredIds: [] });
    expect(store2.get(finalAttempt.id)).toEqual(finalBefore);
    expect(store2.getModelRun(finalAttempt.id)).toEqual(runBefore);
  });
});

describe("ModelRun ledger: null vs zero, validation, idempotency, finalize linkage and no resurrection", () => {
  it("MR1: recordModelRun preserves NULL for unknown and real 0, computes durations, and never changes attempt state", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    clock.advance(1000);
    markSent(store, a.id, { leaseMs: 10_000 });
    const sentView = store.get(a.id)!;
    clock.advance(1000); // recordModelRun default now would be BASE+2s; explicit timestamps below dominate
    const run = expectOk(store.recordModelRun({
      attemptId: a.id,
      engine: "direct",
      providerRoute: "route-a",
      modelRef: "route-a/model-x",
      startedAt: "2026-12-21T00:00:01.000Z",
      endedAt: "2026-12-21T00:00:04.000Z",
      firstTokenAt: "2026-12-21T00:00:02.500Z",
      finishKind: "stop",
      inputTokens: 0,
      outputTokens: null,
      cacheReadTokens: 12,
      reasoningTokens: 0,
      toolCallCount: 0,
      fallbackKind: null,
      errorCode: null,
    }));
    expect(run).toEqual({
      attemptId: a.id,
      ownerId: OWNER,
      engine: "direct",
      providerRoute: "route-a",
      modelRef: "route-a/model-x",
      startedAt: "2026-12-21T00:00:01.000Z",
      endedAt: "2026-12-21T00:00:04.000Z",
      firstTokenAt: "2026-12-21T00:00:02.500Z",
      finishKind: "stop",
      inputTokens: 0,
      outputTokens: null,
      cacheReadTokens: 12,
      cacheWriteTokens: null,
      reasoningTokens: 0,
      durationMs: 3000,
      firstTokenMs: 1500,
      toolCallCount: 0,
      fallbackKind: null,
      errorCode: null,
      version: 1,
    });
    const raw = rawRun(db, a.id);
    expect(raw.input_tokens).toBe(0);
    expect(raw.output_tokens).toBeNull();
    expect(raw.cache_read_tokens).toBe(12);
    expect(raw.cache_write_tokens).toBeNull();
    expect(raw.reasoning_tokens).toBe(0);
    expect(raw.tool_call_count).toBe(0);
    expect(store.getModelRun(a.id)).toEqual(run);
    // Accounting evidence only: the attempt itself is still sent, unchanged.
    expect(store.get(a.id)).toEqual(sentView);
    expect(isCompanionAttemptSuccessful(store.get(a.id)!)).toBe(false);
  });

  it("MR2: recordModelRun rejects negative/non-finite/fractional counters, bad timestamps/fallback/error codes and raw content fields", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    markSent(store, a.id);
    const base: RecordCompanionModelRunInput = {
      attemptId: a.id,
      engine: "direct",
      providerRoute: "route-a",
      modelRef: "route-a/model-x",
      startedAt: BASE,
      endedAt: "2026-12-21T00:00:05.000Z",
      finishKind: "stop",
    };
    expectFail(store.recordModelRun({ ...base, finishKind: undefined }), "ATTEMPT_INVALID");
    const badRuns: Array<Record<string, unknown>> = [
      { inputTokens: -1 },
      { outputTokens: Number.POSITIVE_INFINITY },
      { cacheReadTokens: Number.NaN },
      { cacheWriteTokens: 1.5 },
      { reasoningTokens: Number.MAX_SAFE_INTEGER + 1 },
      { toolCallCount: -1 },
      { durationMs: -1 },
      { firstTokenMs: -1 },
      { firstTokenAt: "2026-12-20T23:59:59.000Z" },
      { firstTokenAt: "2026-12-21T00:00:06.000Z" },
      { endedAt: "2026-12-20T23:59:59.000Z" },
      { firstTokenMs: 5, firstTokenAt: null },
      { fallbackKind: "remote" },
      { errorCode: "raw exception from provider sk-secret" },
      { engine: "proxy" },
      { providerRoute: "" },
      { modelRef: "   " },
      { prompt: "raw prompt that must never be recorded" },
      { response: "raw response" },
    ];
    for (const bad of badRuns) {
      expectFail(store.recordModelRun({ ...base, ...bad } as never), "ATTEMPT_INVALID");
      expect(store.getModelRun(a.id)).toBeNull();
      expect(count(db, "sf_companion_model_runs")).toBe(0);
    }
    expect(rawAttempt(db, a.id).state).toBe("sent");
  });

  it("MR3: a ModelRun requires a sent attempt; late accounting after unknown/cancel/final never resurrects or creates success", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const baseRun = (attemptId: string, overrides: Partial<RecordCompanionModelRunInput> = {}): RecordCompanionModelRunInput => ({
      attemptId, engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x",
      startedAt: BASE, endedAt: "2026-12-21T00:00:01.000Z", finishKind: "error", ...overrides,
    });
    const requested = begin(store, { requestId: "req_requested" }).attempt;
    expectFail(store.recordModelRun(baseRun(requested.id)), "INVALID_STATE");
    const failedReq = begin(store, { requestId: "req_failed_req", threadId: "thr_f" }).attempt;
    expectOk(store.recoverStale({ now: new Date(Date.parse(BASE) + 60_000).toISOString(), requestedStaleMs: 1 }));
    expect(store.get(failedReq.id)?.state).toBe("failed");
    expectFail(store.recordModelRun(baseRun(failedReq.id)), "INVALID_STATE");

    const cancelled = begin(store, { requestId: "req_cancel", threadId: "thr_c" }).attempt;
    clock.advance(1000);
    markSent(store, cancelled.id);
    expectOk(store.cancel(cancelled.id, { reasonCode: "owner_cancelled" }));
    const cancelledBefore = store.get(cancelled.id)!;
    const cancelledRun = expectOk(store.recordModelRun(baseRun(cancelled.id, {
      startedAt: cancelledBefore.sentAt!, endedAt: clock.iso(), finishKind: "aborted", errorCode: "owner_cancelled",
      inputTokens: 2,
    })));
    expect(cancelledRun.errorCode).toBe("owner_cancelled");
    expect(store.get(cancelled.id)).toEqual(cancelledBefore);
    expect(isCompanionAttemptSuccessful(store.get(cancelled.id)!)).toBe(false);

    const unknown = begin(store, { requestId: "req_unknown", threadId: "thr_u" }).attempt;
    markSent(store, unknown.id);
    expectOk(store.markUnknown(unknown.id, { reasonCode: "result_missing" }));
    const unknownBefore = store.get(unknown.id)!;
    expectOk(store.recordModelRun(baseRun(unknown.id, {
      startedAt: unknownBefore.sentAt!, endedAt: unknownBefore.finishedAt!, finishKind: "error", errorCode: "result_missing",
      inputTokens: 1, outputTokens: null,
    })));
    expect(store.get(unknown.id)).toEqual(unknownBefore);
    expect(isCompanionAttemptSuccessful(store.get(unknown.id)!)).toBe(false);

    const finalAttempt = begin(store, { requestId: "req_final", threadId: "thr_final" }).attempt;
    markSent(store, finalAttempt.id);
    finalize(store, finalAttempt.id, { assistantMessageId: "cm_late", turnId: "turn_late", finishKind: "stop" });
    expect(store.getModelRun(finalAttempt.id)).toBeNull();
    const finalBefore = store.get(finalAttempt.id)!;
    const lateRun = expectOk(store.recordModelRun(baseRun(finalAttempt.id, {
      startedAt: finalBefore.sentAt!, endedAt: finalBefore.finishedAt!, finishKind: undefined, inputTokens: 3,
    })));
    expect(lateRun.finishKind).toBe("stop");
    expect(store.get(finalAttempt.id)).toEqual(finalBefore);
    expect(isCompanionAttemptSuccessful(store.get(finalAttempt.id)!)).toBe(true);

    const otherStore = openStore(db, clock, OTHER);
    expectFail(otherStore.recordModelRun(baseRun(finalAttempt.id)), "ATTEMPT_NOT_FOUND");
  });

  it("MR4: same ModelRun payload is idempotent; null→value enrichment works once; differing known values/route/finish conflict", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    markSent(store, a.id);
    const base: RecordCompanionModelRunInput = {
      attemptId: a.id, engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x",
      startedAt: BASE, endedAt: "2026-12-21T00:00:03.000Z", firstTokenAt: "2026-12-21T00:00:01.000Z",
      finishKind: "stop", inputTokens: 5, outputTokens: 0, cacheReadTokens: null, toolCallCount: null,
      fallbackKind: null, errorCode: null,
    };
    const v1 = expectOk(store.recordModelRun(base));
    expect(v1).toMatchObject({
      inputTokens: 5, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null,
      reasoningTokens: null, toolCallCount: null, firstTokenMs: 1000, version: 1,
    });
    expect(expectOk(store.recordModelRun(base))).toEqual(v1);
    expect(store.getModelRun(a.id)?.version).toBe(1);

    const enrich = {
      ...base, inputTokens: 5, outputTokens: 0, cacheReadTokens: 7, toolCallCount: 2,
      fallbackKind: "local" as const, errorCode: "provider_timeout" as const,
    };
    const v2 = expectOk(store.recordModelRun(enrich));
    expect(v2).toMatchObject({
      cacheReadTokens: 7, toolCallCount: 2, fallbackKind: "local", errorCode: "provider_timeout", version: 2,
    });
    expect(expectOk(store.recordModelRun(enrich))).toEqual(v2);

    const edits: Array<Partial<RecordCompanionModelRunInput>> = [
      { inputTokens: 6 },
      { outputTokens: null },
      { inputTokens: null },
      { cacheReadTokens: null },
      { toolCallCount: 3 },
      { fallbackKind: "none" },
      { errorCode: null },
      { modelRef: "route-a/model-other" },
      { providerRoute: "route-other" },
      { engine: "native" },
      { finishKind: "error" },
    ];
    const before = rawRun(db, a.id);
    for (const patch of edits) {
      expectFail(store.recordModelRun({ ...enrich, ...patch }), "MODEL_RUN_CONFLICT");
      expect(rawRun(db, a.id)).toEqual(before);
    }
    expect(store.getModelRun(a.id)).toEqual(v2);

    // A missing/first-seen zero is not unknown once recorded: NULL→0 is a real fill, then 0≠NULL.
    const zeroFill = expectOk(store.recordModelRun({ ...enrich, cacheWriteTokens: 0 }));
    expect(zeroFill.cacheWriteTokens).toBe(0);
    expect(zeroFill.version).toBe(3);
    expectFail(store.recordModelRun({ ...enrich, cacheWriteTokens: null }), "MODEL_RUN_CONFLICT");
    expect(store.getModelRun(a.id)?.cacheWriteTokens).toBe(0);
  });

  it("MR5: finalize({usage}) upserts the ModelRun in the same transaction; replay matches, differing usage conflicts, and route-less partial rows can be enriched", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    markSent(store, a.id, {
      leaseMs: 10_000, routeMeta: { engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x", fallbackKind: "local" },
    });
    clock.advance(1000);
    const params = {
      assistantMessageId: "cm_usage", turnId: "turn_usage", finishKind: "stop" as const,
      usage: { inputTokens: 7, outputTokens: 0, cacheReadTokens: null, reasoningTokens: 3 },
    };
    const finalA = finalize(store, a.id, params);
    expect(finalA.state).toBe("final");
    const runA = store.getModelRun(a.id)!;
    expect(runA).toMatchObject({
      engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x",
      startedAt: BASE, endedAt: "2026-12-21T00:00:01.000Z", firstTokenAt: null, finishKind: "stop",
      inputTokens: 7, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: 3,
      durationMs: 1000, firstTokenMs: null, toolCallCount: null, fallbackKind: "local", errorCode: null, version: 1,
    });
    clock.advance(5000);
    expect(expectOk(store.finalize(a.id, params))).toEqual(finalA);
    expect(store.getModelRun(a.id)).toEqual(runA);
    const attemptBefore = rawAttempt(db, a.id);
    const runRawBefore = rawRun(db, a.id);
    expectFail(store.finalize(a.id, { ...params, usage: { inputTokens: 8 } }), "MODEL_RUN_CONFLICT");
    expect(rawAttempt(db, a.id)).toEqual(attemptBefore);
    expect(rawRun(db, a.id)).toEqual(runRawBefore);
    expect(store.getModelRun(a.id)).toEqual(runA);

    // No routeMeta on markSent: finalize usage still persists token evidence in a partial row.
    const b = begin(store, { requestId: "req_partial", threadId: "thr_partial" }).attempt;
    markSent(store, b.id);
    clock.advance(1000);
    const finalB = finalize(store, b.id, {
      assistantMessageId: "cm_partial", turnId: "turn_partial", finishKind: "stop",
      usage: { inputTokens: 9, outputTokens: 0 },
    });
    expect(finalB.state).toBe("final");
    const partial = store.getModelRun(b.id)!;
    expect(partial).toMatchObject({
      engine: null, providerRoute: null, modelRef: null, fallbackKind: null,
      inputTokens: 9, outputTokens: 0, cacheReadTokens: null, version: 1,
    });
    const enriched = expectOk(store.recordModelRun({
      attemptId: b.id, engine: "native", providerRoute: "route-b", modelRef: "route-b/model-y",
      finishKind: "stop", inputTokens: 9, outputTokens: 0, toolCallCount: 1, fallbackKind: "none",
    }));
    expect(enriched).toMatchObject({
      engine: "native", providerRoute: "route-b", modelRef: "route-b/model-y",
      inputTokens: 9, outputTokens: 0, toolCallCount: 1, fallbackKind: "none", version: 2,
    });
    expect(store.get(b.id)).toEqual(finalB);
    expect(isCompanionAttemptSuccessful(store.get(b.id)!)).toBe(true);
  });

  it("MR6: recording before finalize works; matching usage merges and conflicting finish/token aborts finalize atomically", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    markSent(store, a.id, { routeMeta: { engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x" } });
    const preRun = expectOk(store.recordModelRun({
      attemptId: a.id, engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x",
      startedAt: BASE, endedAt: "2026-12-21T00:00:02.000Z", firstTokenAt: "2026-12-21T00:00:01.000Z",
      finishKind: "stop", inputTokens: 10, outputTokens: 20, cacheReadTokens: 1, cacheWriteTokens: 0,
      toolCallCount: 2, fallbackKind: "none",
    }));
    expect(preRun).toMatchObject({ durationMs: 2000, firstTokenMs: 1000, version: 1 });
    clock.advance(3000);
    const finalA = finalize(store, a.id, {
      assistantMessageId: "cm_pre", turnId: "turn_pre", finishKind: "stop",
      usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 4 },
    });
    expect(finalA.state).toBe("final");
    const merged = store.getModelRun(a.id)!;
    expect(merged).toMatchObject({
      inputTokens: 10, outputTokens: 20, reasoningTokens: 4, cacheReadTokens: 1, cacheWriteTokens: 0,
      toolCallCount: 2, endedAt: "2026-12-21T00:00:02.000Z", durationMs: 2000, version: 2,
    });
    expect(store.getModelRun(a.id)).toEqual(merged);

    // Conflicting finishKind rolls back the final update and leaves attempt/run untouched.
    const b = begin(store, { requestId: "req_b", threadId: "thr_b" }).attempt;
    markSent(store, b.id);
    expectOk(store.recordModelRun({
      attemptId: b.id, engine: "direct", providerRoute: "route-b", modelRef: "route-b/model-y",
      startedAt: BASE, endedAt: "2026-12-21T00:00:01.000Z", finishKind: "stop", inputTokens: 10, outputTokens: 20,
    }));
    const bBefore = rawAttempt(db, b.id);
    const bRunBefore = rawRun(db, b.id);
    expectFail(store.finalize(b.id, {
      assistantMessageId: "cm_b", turnId: "turn_b", finishKind: "error",
      usage: { inputTokens: 10, outputTokens: 20 },
    }), "MODEL_RUN_CONFLICT");
    expect(rawAttempt(db, b.id)).toEqual(bBefore);
    expect(rawRun(db, b.id)).toEqual(bRunBefore);
    expect(store.get(b.id)?.state).toBe("sent");

    // Conflicting token usage also aborts finalize; a matching finishKind cannot hide it.
    expectFail(store.finalize(b.id, {
      assistantMessageId: "cm_b", turnId: "turn_b", finishKind: "stop",
      usage: { inputTokens: 10, outputTokens: 99 },
    }), "MODEL_RUN_CONFLICT");
    expect(rawAttempt(db, b.id)).toEqual(bBefore);
    expect(rawRun(db, b.id)).toEqual(bRunBefore);
    expect(store.get(b.id)?.state).toBe("sent");
    expect(store.getModelRun(b.id)).not.toBeNull();
    expect(isCompanionAttemptSuccessful(store.get(b.id)!)).toBe(false);
  });

  it("MR7: recordModelRun after a usage-less finalize creates the row, defaults finishKind from attempt, is replay-safe and conflicts on changes", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const a = begin(store).attempt;
    markSent(store, a.id, { routeMeta: { engine: "native", providerRoute: "route-n", modelRef: "route-n/model-z" } });
    clock.advance(1000);
    const finalA = finalize(store, a.id, { assistantMessageId: "cm_after", turnId: "turn_after", finishKind: "max-tokens" });
    expect(store.getModelRun(a.id)).toBeNull();
    expect(isCompanionAttemptSuccessful(finalA)).toBe(true);
    const payload: RecordCompanionModelRunInput = {
      attemptId: a.id, engine: "native", providerRoute: "route-n", modelRef: "route-n/model-z",
      startedAt: BASE, endedAt: "2026-12-21T00:00:03.000Z", firstTokenAt: "2026-12-21T00:00:02.000Z",
      inputTokens: 3, outputTokens: 4, toolCallCount: 1,
    };
    const run = expectOk(store.recordModelRun(payload));
    expect(run).toMatchObject({
      finishKind: "max-tokens", inputTokens: 3, outputTokens: 4, durationMs: 3000, firstTokenMs: 2000,
      toolCallCount: 1, version: 1,
    });
    expect(expectOk(store.recordModelRun(payload))).toEqual(run);
    expect(store.get(a.id)).toEqual(finalA);
    expect(isCompanionAttemptSuccessful(store.get(a.id)!)).toBe(true);
    expectFail(store.recordModelRun({ ...payload, inputTokens: 4 }), "MODEL_RUN_CONFLICT");
    expectFail(store.recordModelRun({ ...payload, modelRef: "route-n/other" }), "MODEL_RUN_CONFLICT");
    expect(store.getModelRun(a.id)).toEqual(run);
  });

  it("DB1: stored ledger and results contain only safe counters/codes/digest—never prompt, response, reasoning text, keys or raw errors", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, clock);
    const secretPrompt = "SECRET_PROMPT_discount_code_7788";
    const secretKey = "sk-live-SECRETKEY1234567890";
    const digestA = digest("e");
    const a = begin(store, { inputDigest: digestA }).attempt;
    markSent(store, a.id);
    expectFail(store.recordModelRun({
      attemptId: a.id, engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x",
      finishKind: "stop", prompt: secretPrompt, api_key: secretKey,
    } as never), "ATTEMPT_INVALID");
    expectOk(store.markUnknown(a.id, { reasonCode: "provider_timeout" }));
    const run = expectOk(store.recordModelRun({
      attemptId: a.id, engine: "direct", providerRoute: "route-a", modelRef: "route-a/model-x",
      startedAt: BASE, endedAt: "2026-12-21T00:00:01.000Z", finishKind: "error",
      errorCode: "provider_timeout", inputTokens: 1, outputTokens: 0, reasoningTokens: 2,
    }));
    const dump = JSON.stringify({ attempt: store.get(a.id), run, rows: store.list(), models: [store.getModelRun(a.id)] });
    expect(dump).not.toContain(secretPrompt);
    expect(dump).not.toContain(secretKey);
    expect(dump).not.toContain(digestA);
    const attemptRaw = rawAttempt(db, a.id);
    const runRaw = rawRun(db, a.id);
    expect(JSON.stringify(attemptRaw)).not.toContain(secretPrompt);
    expect(JSON.stringify(attemptRaw)).not.toContain(secretKey);
    expect(JSON.stringify(runRaw)).not.toContain(secretPrompt);
    expect(JSON.stringify(runRaw)).not.toContain(secretKey);
    expect(attemptRaw.error_code).toBe("provider_timeout");
    expect(runRaw.error_code).toBe("provider_timeout");
    expect(runRaw.reasoning_tokens).toBe(2);
    const columns = [
      ...db.prepare("PRAGMA table_info(sf_companion_attempts)").all(),
      ...db.prepare("PRAGMA table_info(sf_companion_model_runs)").all(),
    ].map((r) => String(r.name));
    for (const forbidden of ["prompt", "response", "reasoning", "reasoning_text", "api_key", "key", "raw_error", "tool_args", "text"]) {
      expect(columns).not.toContain(forbidden);
    }
  });
});

describe("real multi-connection concurrency", () => {
  it("C1: two real SQLite connections/worker threads racing the same begin create exactly one row and return one created + one existing", async () => {
    const dir = tempDir("sf-attempt-race-");
    const file = join(dir, "control.sqlite");
    const setup = openSqlite(file);
    ensureMigrations(setup, "control");
    setup.close();

    const workerUrl = new URL("./helpers/companion-attempt-begin-worker.mjs", import.meta.url);
    const start = new SharedArrayBuffer(4);
    const input = beginInput({ requestId: "req_race", threadId: "thr_race", inputDigest: digest("f") });
    const spawn = (): Worker => new Worker(workerUrl, {
      workerData: { dbPath: file, ownerId: OWNER, input, start },
    });
    const waitFor = (worker: Worker, expectedType: string): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`worker timed out waiting for ${expectedType}`)), 15_000);
      const onMessage = (message: Record<string, unknown>) => {
        if (message.type !== expectedType) return;
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        resolve(message);
      };
      const onError = (error: Error) => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        reject(error);
      };
      worker.on("message", onMessage);
      worker.on("error", onError);
    });

    // Open connections one at a time so WAL PRAGMA setup cannot collide before busy_timeout is
    // set; both then wait on the same in-memory barrier and call begin simultaneously.
    const workerA = spawn();
    cleanups.push(() => { void workerA.terminate(); });
    const readyA = await waitFor(workerA, "ready");
    const workerB = spawn();
    cleanups.push(() => { void workerB.terminate(); });
    const readyB = await waitFor(workerB, "ready");
    const ready = [readyA, readyB];
    expect(ready).toHaveLength(2);
    const doneA = waitFor(workerA, "done");
    const doneB = waitFor(workerB, "done");
    Atomics.store(new Int32Array(start), 0, 1);
    Atomics.notify(new Int32Array(start), 0, 2);
    const results = await Promise.all([doneA, doneB]);
    await Promise.all([workerA.terminate(), workerB.terminate()]);
    for (const result of results) {
      expect(result.ok).toBe(true);
      expect(result.code).toBeNull();
      expect(result.id).toMatch(/^att_/);
    }
    expect(results.filter((r) => r.created === true)).toHaveLength(1);
    expect(results.filter((r) => r.created === false)).toHaveLength(1);
    expect(results[0]!.id).toBe(results[1]!.id);
    expect(results.every((r) => r.count === 1)).toBe(true);

    const verifyDb = openSqlite(file);
    try {
      expect(count(verifyDb, "sf_companion_attempts")).toBe(1);
      expect(verifyDb.prepare("SELECT state, request_id, version FROM sf_companion_attempts").get())
        .toMatchObject({ state: "requested", request_id: "req_race", version: 1 });
    } finally {
      verifyDb.close();
    }
  });

  it("C2: two real connections racing finalize vs cancel let only one terminal transition win, with no busy timeout or resurrection", async () => {
    const dir = tempDir("sf-attempt-terminal-race-");
    const file = join(dir, "control.sqlite");
    const dbA = openFileDb(file, 5000);
    const dbB = openFileDb(file, 5000);
    const clock = makeClock();
    const storeA = openStore(dbA, clock);
    const storeB = openStore(dbB, clock);
    const base = begin(storeA, { requestId: "req_base_race", threadId: "thr_race" }).attempt;
    markSent(storeA, base.id);

    const finalFirst = await Promise.all([
      Promise.resolve().then(() => storeA.finalize(base.id, {
        assistantMessageId: "cm_race", turnId: "turn_race", finishKind: "stop",
      })),
      Promise.resolve().then(() => storeB.cancel(base.id, { reasonCode: "owner_cancelled" })),
    ]);
    expect(finalFirst[0]!.ok).toBe(true);
    expect(finalFirst[1]!.ok).toBe(false);
    if (!finalFirst[1]!.ok) expect(finalFirst[1]!.code).toBe("INVALID_STATE");
    expect(storeB.get(base.id)).toMatchObject({ state: "final", assistantMessageId: "cm_race", version: 3 });
    expect(storeB.getModelRun(base.id)).toBeNull();

    const second = begin(storeA, { requestId: "req_base_race_2", threadId: "thr_race" }).attempt;
    markSent(storeA, second.id);
    const cancelFirst = await Promise.all([
      Promise.resolve().then(() => storeA.cancel(second.id, { reasonCode: "owner_cancelled" })),
      Promise.resolve().then(() => storeB.finalize(second.id, {
        assistantMessageId: "cm_race_2", turnId: "turn_race_2", finishKind: "stop",
      })),
    ]);
    expect(cancelFirst[0]!.ok).toBe(true);
    expect(cancelFirst[1]!.ok).toBe(false);
    if (!cancelFirst[1]!.ok) expect(cancelFirst[1]!.code).toBe("INVALID_STATE");
    expect(storeB.get(second.id)).toMatchObject({
      state: "cancelled", errorCode: "owner_cancelled", assistantMessageId: null, turnId: null, version: 3,
    });
    expect(isCompanionAttemptSuccessful(storeB.get(second.id)!)).toBe(false);
    expect(count(dbA, "sf_companion_model_runs")).toBe(0);
  });
});
