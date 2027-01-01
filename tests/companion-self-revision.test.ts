import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  COMPANION_CONSTITUTION,
  COMPANION_CONSTITUTION_VERSION,
  COMPANION_SAFE_FALLBACK_PERSONA,
  CompanionSelfError,
  type CompanionSelfContent,
  type CompanionSelfRevision,
} from "../src/domain/companion-self.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import {
  CompanionSelfStore,
  type CreateOwnerRevisionInput,
} from "../src/storage/companion-self-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import type { SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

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

function tempDir(prefix = "sf-self-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const OWNER = "owner";
const owner = { kind: "owner", id: OWNER } as const;

function content(overrides: Partial<CompanionSelfContent> = {}): CompanionSelfContent {
  return {
    expression: "表达清晰克制，先回答当前问题，再补充必要依据。",
    personality: "沉静、好奇、尊重差异，不虚构未确认的经历或情绪。",
    workPrinciples: "先核实再陈述；不确定、失败或未完成时如实说明；只做当前被授权的事。",
    relationshipBoundaries: "尊重主人的决定、隐私、节奏与边界，不替主人作决定。",
    ...overrides,
  };
}

function openStorage(dir: string): SqliteStorage {
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  return storage;
}

function openFixture(dir = tempDir()) {
  const storage = openStorage(dir);
  const store = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  const companion = { kind: "companion_model", id: store.getIdentity().id } as const;
  return { dir, storage, store, companion };
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function expectFail(result: DomainResult<unknown>, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
    expect(result.effects).toEqual([]);
  }
}

function expectSelfError(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CompanionSelfError);
  expect((thrown as CompanionSelfError).code).toBe(code);
}

function ownerRevision(
  store: CompanionSelfStore,
  options: Partial<CreateOwnerRevisionInput> = {},
): CompanionSelfRevision {
  // Determine the head from the public list so this helper never guesses a revision number.
  const head = store.list().reduce((max, row) => Math.max(max, row.revision), 0);
  const active = store.getActive();
  return expectOk(store.createOwnerRevision({
    actor: owner,
    expectedHeadRevision: head,
    ...(active ? { expectedActiveRevisionId: active.id } : { expectedActiveRevisionId: null }),
    content: content(),
    ...options,
  }));
}

function propose(
  store: CompanionSelfStore,
  companion: { readonly kind: "companion_model"; readonly id: string },
  overrides: Record<string, unknown> = {},
): CompanionSelfRevision {
  const head = store.list().reduce((max, row) => Math.max(max, row.revision), 0);
  return expectOk(store.proposeCompanionRevision({
    actor: companion,
    expectedHeadRevision: head,
    content: content({ expression: "提议的新表达：先给结论，再列三条关键依据。" }),
    ...overrides,
  } as Parameters<CompanionSelfStore["proposeCompanionRevision"]>[0]));
}

describe("Companion self-revision migration 0025 (control v35 after 0035)", () => {
  it("M1: ships 48 migrations, reaches control v35, and creates the partial unique active index", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control.filter((m) => m.version >= 25 && m.version <= 45).map((m) => m.name)).toEqual([
      "0025_v40_companion_self.sql", "0026_v41_companion_action_capabilities.sql",
      "0027_v42_companion_attempts.sql", "0028_v43_companion_core_memory.sql",
      "0029_v44_companion_thread_summaries.sql", "0030_v45_companion_capability_registry.sql",
      "0031_v46_companion_record_validity.sql",
      "0032_v47_companion_capability_invocations.sql",
      "0033_v48_companion_capability_owner_confirm.sql",
    "0034_v49_companion_proposal_dismissals.sql",
    "0035_v50_companion_summary_auto_policy.sql",
    "0036_v51_companion_forgotten_messages.sql",
    "0037_v52_companion_self_taints.sql",
    "0038_v53_companion_summary_candidates.sql",
    "0039_v54_companion_self_suggestions.sql",
    "0040_v55_companion_forget_audit.sql",
    "0041_v56_companion_model_call_audit.sql",
    "0042_v57_companion_capability_grants.sql",
    "0043_v58_companion_capability_grant_requests.sql",
    "0044_v59_companion_purge.sql", "0045_v60_companion_autonomy.sql",
  ]);
    expect(control[30]!.version).toBe(31);
    expect(control[31]!.version).toBe(32);
    expect(control[32]!.version).toBe(33);
    expect(control[33]!.version).toBe(34);
    expect(control[34]!.version).toBe(35);
    expect(loadMigrations("memory")).toHaveLength(11);
    expect(loadMigrations("corpus")).toHaveLength(5);
    expect(control.length + loadMigrations("memory").length + loadMigrations("corpus").length).toBe(ALL_MIGRATION_COUNT);

    const { storage } = openFixture();
    const health = storage.getMigrationHealth();
    expect(health.control.ok).toBe(true);
    expect(health.control.version).toBe(CONTROL_MAX_VERSION);
    expect(Number(storage.controlDb.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    const tables = storage.controlDb.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sf_companion_identity','sf_companion_self_revisions') ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(tables).toEqual(["sf_companion_identity", "sf_companion_self_revisions"]);
    const indexes = storage.controlDb.prepare("PRAGMA index_list('sf_companion_self_revisions')").all();
    const activeIndex = indexes.find((row) => String(row.name) === "uq_sf_companion_self_active");
    expect(activeIndex).toBeDefined();
    expect(Number(activeIndex?.unique)).toBe(1);
    expect(Number(activeIndex?.partial)).toBe(1);
    const triggers = storage.controlDb.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_sf_companion_self_%'",
    ).all();
    expect(triggers.length).toBeGreaterThanOrEqual(8);
    expect(storage.controlDb.prepare(
      "SELECT name FROM sqlite_master WHERE name LIKE '%constitution%'",
    ).all()).toHaveLength(0);
  });

  it("M2: upgrades a real v24 DB losslessly; old profile, prefs, thread, message and record stay unchanged", () => {
    const dir = tempDir();
    const file = join(dir, "control.sqlite");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 24)) {
      db.exec(migration.sql);
      db.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(migration.version, migration.name, migration.checksum, new Date().toISOString());
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
    db.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run("sf_legacy_profile", "2026-12-01T00:00:00.000Z", "provider/legacy-model", 1, 1);
    db.prepare(
      "INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('thr_legacy','旧线程','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'msg_legacy','thr_legacy','req_legacy',NULL,'user','旧消息正文','2026-12-01T00:00:00.000Z',NULL)",
    ).run();
    db.prepare(
      "INSERT INTO sf_companion_records(seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current) VALUES (1,'rec_legacy','memory','旧记录正文',NULL,0,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z','msg_legacy',1,1)",
    ).run();
    const legacyProfile = db.prepare("SELECT * FROM sf_companion_profile").all();
    const legacyMessages = db.prepare("SELECT * FROM sf_companion_messages").all();
    const legacyRecords = db.prepare("SELECT * FROM sf_companion_records").all();

    const upgraded = ensureMigrations(db as unknown as SqlDatabase, "control");
    expect(upgraded).toEqual({ applied: controlMigrationsAfter(24), version: CONTROL_MAX_VERSION });
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=25").get() as {
      name: string; checksum: string;
    };
    expect(ledger.name).toBe("0025_v40_companion_self.sql");
    expect(ledger.checksum).toBe(all[24]!.checksum);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=26").get()?.name)
      .toBe("0026_v41_companion_action_capabilities.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=27").get()?.name)
      .toBe("0027_v42_companion_attempts.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=28").get()?.name)
      .toBe("0028_v43_companion_core_memory.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=29").get()?.name)
      .toBe("0029_v44_companion_thread_summaries.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=30").get()?.name)
      .toBe("0030_v45_companion_capability_registry.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=31").get()?.name)
      .toBe("0031_v46_companion_record_validity.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=32").get()?.name)
      .toBe("0032_v47_companion_capability_invocations.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=33").get()?.name)
      .toBe("0033_v48_companion_capability_owner_confirm.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=34").get()?.name)
      .toBe("0034_v49_companion_proposal_dismissals.sql");
    expect(Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(CONTROL_MAX_VERSION);
    db.close();

    const storage = openStorage(dir);
    expect(storage.getMigrationHealth().control.version).toBe(CONTROL_MAX_VERSION);
    expect(storage.controlDb.prepare("SELECT * FROM sf_companion_profile").all()).toEqual(legacyProfile);
    expect(storage.controlDb.prepare("SELECT * FROM sf_companion_messages").all()).toEqual(legacyMessages);
    // v31 appends valid_until (NULL for old rows); every pre-v31 column is unchanged.
    expect(storage.controlDb.prepare(
      "SELECT seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current FROM sf_companion_records ORDER BY seq",
    ).all()).toEqual(legacyRecords);
    expect(storage.controlDb.prepare("SELECT valid_until FROM sf_companion_records").all()).toEqual([{ valid_until: null }]);

    const profileBefore = new CompanionStore(storage.controlDb).profile();
    expect(profileBefore).toMatchObject({
      id: "sf_legacy_profile", createdAt: "2026-12-01T00:00:00.000Z",
      modelRef: "provider/legacy-model", quiet: true, allowContext: true,
    });
    const store = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
    expect(store.getIdentity()).toEqual({
      id: "sf_legacy_profile", createdAt: "2026-12-01T00:00:00.000Z", ownerId: OWNER,
    });
    expect(store.getActive()).toBeNull();
    expect(store.effectiveFallback().source).toBe("safe_fallback");
    expect(new CompanionStore(storage.controlDb).profile()).toEqual(profileBefore);
    expect(storage.controlDb.prepare("SELECT * FROM sf_companion_messages").all()).toEqual(legacyMessages);
    // v31 adds valid_until (NULL for old rows); every pre-v31 column including seq is unchanged.
    expect(storage.controlDb.prepare(
      "SELECT seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current FROM sf_companion_records ORDER BY seq",
    ).all()).toEqual(legacyRecords);
    expect(storage.controlDb.prepare("SELECT valid_until FROM sf_companion_records").all()).toEqual([{ valid_until: null }]);
  });
});

describe("Companion identity and built-in Constitution", () => {
  it("I1: maps immutable id/createdAt from the existing profile and binds a distinct ownerId once", () => {
    const fixture = openFixture();
    const { storage, store } = fixture;
    const profile = new CompanionStore(storage.controlDb).profile();
    const identity = store.getIdentity();
    expect(identity.id).toBe(profile.id);
    expect(identity.createdAt).toBe(profile.createdAt);
    expect(identity.ownerId).toBe(OWNER);
    expect(identity.ownerId).not.toBe(identity.id);

    const reopened = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
    expect(reopened.getIdentity()).toEqual(identity);

    expectSelfError(
      () => new CompanionSelfStore(storage.controlDb, { ownerId: "someone-else" }),
      "SELF_CONFLICT",
    );
    expect(store.getIdentity()).toEqual(identity);
    expect(() => storage.controlDb.prepare("UPDATE sf_companion_identity SET owner_id='intruder' WHERE singleton=1").run())
      .toThrow();
    expect(() => storage.controlDb.prepare("DELETE FROM sf_companion_identity WHERE singleton=1").run()).toThrow();
    expect(store.getIdentity()).toEqual(identity);

    // A fresh profile with no identity row yet must reject an ownerId equal to her own id.
    const secondStorage = openStorage(tempDir());
    const secondProfile = new CompanionStore(secondStorage.controlDb).profile();
    expectSelfError(
      () => new CompanionSelfStore(secondStorage.controlDb, { ownerId: secondProfile.id }),
      "SELF_INVALID",
    );
    expectSelfError(
      () => new CompanionSelfStore(secondStorage.controlDb, { ownerId: " owner " }),
      "SELF_INVALID",
    );
    expectSelfError(
      () => new CompanionSelfStore(secondStorage.controlDb, { ownerId: "owner\u0000" }),
      "SELF_INVALID",
    );
  });

  it("C1: Constitution is a frozen built-in v1 with every required baseline and no mutation surface", () => {
    const { store, storage } = openFixture();
    const constitution = store.getConstitution();
    expect(constitution).toBe(COMPANION_CONSTITUTION);
    expect(constitution.version).toBe(COMPANION_CONSTITUTION_VERSION);
    expect(constitution.immutable).toBe(true);
    expect(Object.isFrozen(constitution)).toBe(true);
    expect(Object.isFrozen(constitution.clauses)).toBe(true);
    expect(constitution.clauses.map((clause) => clause.id)).toEqual([
      "truthful-provenance", "owner-authority-privacy", "authorized-tools", "no-self-amendment",
      "external-data-only", "honest-failure-uncertainty", "bounded-self",
    ]);
    for (const clause of constitution.clauses) {
      expect(Object.isFrozen(clause)).toBe(true);
      expect(clause.text.length).toBeGreaterThan(10);
    }
    const methods = store as unknown as Record<string, unknown>;
    for (const forbidden of [
      "updateConstitution", "setConstitution", "deleteConstitution", "replaceConstitution",
      "writeConstitution", "editConstitution",
    ]) {
      expect(methods[forbidden]).toBeUndefined();
    }
    expect(storage.controlDb.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%constitution%'").all())
      .toHaveLength(0);
    ownerRevision(store);
    expect(store.getConstitution()).toBe(constitution);
    expect(store.getConstitution().clauses[3]!.text).toContain("不得");
  });
});

describe("owner revisions and Companion proposals", () => {
  it("O1: owner direct submit is active immediately, reads back source/version, and does not touch old profile data", () => {
    const { storage, store } = openFixture();
    const companionStore = new CompanionStore(storage.controlDb);
    const preferences = companionStore.configure({ modelRef: "provider/model-x", quiet: true, allowContext: true });

    const fallback = store.effectiveFallback();
    expect(fallback).toMatchObject({
      source: "safe_fallback", constitutionVersion: "companion-constitution-v1",
      constitution: COMPANION_CONSTITUTION, revision: null, content: COMPANION_SAFE_FALLBACK_PERSONA,
      activeRevisionId: null, activeRevision: null, version: null,
    });

    const sourceRefs = [
      { kind: "record", id: "rec_1", revision: 2 },
      { kind: "message", id: "msg_9", revision: "v1" },
    ] as const;
    const created = expectOk(store.createOwnerRevision({
      actor: owner,
      expectedHeadRevision: 0,
      expectedActiveRevisionId: null,
      content: content({ expression: "清晰、温和、直接；先结论后依据。😀" }),
      sourceRefs,
      note: "主人初始版本",
    }));
    expect(created).toMatchObject({
      companionId: store.getIdentity().id, revision: 1, status: "active", version: 1,
      authorKind: "owner", proposedBy: OWNER, approvedBy: OWNER, reviewedBy: OWNER,
      decisionNote: "主人初始版本", parentRevisionId: null, rollbackOfRevisionId: null,
      retiredAt: null, sourceRefs, expression: "清晰、温和、直接；先结论后依据。😀",
    });
    expect(created.id).toMatch(/^self_[A-Z0-9]{26}$/);
    expect(created.activatedAt).toBeTruthy();
    expect(created.reviewedAt).toBe(created.activatedAt);
    expect(created.createdAt).toBe(created.activatedAt);
    expect(created.updatedAt).toBe(created.activatedAt);

    expect(store.getRevision(created.id)).toEqual(created);
    expect(store.getActive()).toEqual(created);
    expect(store.list()).toEqual([created]);
    expect(store.list({ status: "active" })).toEqual([created]);
    expect(store.list({ status: "retired" })).toEqual([]);
    const effective = store.effectiveFallback();
    expect(effective).toMatchObject({
      source: "active", revision: created, activeRevisionId: created.id, activeRevision: 1, version: 1,
      constitution: COMPANION_CONSTITUTION, constitutionVersion: "companion-constitution-v1",
    });
    expect(effective.content).toEqual({
      expression: created.expression, personality: created.personality,
      workPrinciples: created.workPrinciples, relationshipBoundaries: created.relationshipBoundaries,
    });

    // The profile row remains surface preferences only: its values and schema are untouched.
    expect(companionStore.profile()).toEqual(preferences);
    const profileRow = storage.controlDb.prepare("SELECT * FROM sf_companion_profile WHERE singleton=1").get();
    expect(profileRow).toMatchObject({
      id: preferences.id, created_at: preferences.createdAt, model_ref: "provider/model-x",
      quiet: 1, allow_context: 1, schema_version: 1,
    });
    expect(Object.keys(profileRow ?? {}).sort()).toEqual([
      "allow_context", "created_at", "id", "model_ref", "quiet", "schema_version", "singleton",
    ]);
    expect(companionStore.profile()).not.toHaveProperty("expression");
    expect(store.getIdentity()).toEqual({ id: preferences.id, createdAt: preferences.createdAt, ownerId: OWNER });
  });

  it("O2: owner draft is not effective until owner activation; wrong role/version/active-CAS are rejected", () => {
    const { store, companion } = openFixture();
    const draft = expectOk(store.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null, activate: false,
      content: content({ expression: "稍后再用的草稿表达。" }), note: "草稿备注",
    }));
    expect(draft).toMatchObject({
      status: "draft", revision: 1, version: 1, approvedBy: null, reviewedBy: null,
      activatedAt: null, retiredAt: null, reviewedAt: null, decisionNote: "草稿备注",
    });
    expect(store.getActive()).toBeNull();
    expect(store.effectiveFallback().source).toBe("safe_fallback");

    expectFail(store.activate({
      actor: companion, revisionId: draft.id, expectedVersion: 1, expectedActiveRevisionId: null,
    }), "SELF_FORBIDDEN");
    expectFail(store.activate({
      actor: { kind: "owner", id: companion.id }, revisionId: draft.id, expectedVersion: 1,
      expectedActiveRevisionId: null,
    }), "SELF_FORBIDDEN");
    expectFail(store.activate({
      actor: owner, revisionId: draft.id, expectedVersion: 2, expectedActiveRevisionId: null,
    }), "SELF_CONFLICT");
    expectFail(store.activate({
      actor: owner, revisionId: draft.id, expectedVersion: 1, expectedActiveRevisionId: "self_stale",
    }), "SELF_CONFLICT");
    expect(store.getActive()).toBeNull();
    expect(store.getRevision(draft.id)).toEqual(draft);

    const activated = expectOk(store.activate({
      actor: owner, revisionId: draft.id, expectedVersion: 1, expectedActiveRevisionId: null,
      note: "审阅后启用",
    }));
    expect(activated).toMatchObject({
      id: draft.id, status: "active", version: 2, approvedBy: OWNER, reviewedBy: OWNER,
      decisionNote: "审阅后启用", createdAt: draft.createdAt,
    });
    expect(activated.activatedAt).toBeTruthy();
    expect(activated.reviewedAt).toBeTruthy();
    expect(store.getActive()).toEqual(activated);
    expect(store.effectiveFallback()).toMatchObject({ source: "active", version: 2, activeRevision: 1 });

    expectFail(store.activate({
      actor: owner, revisionId: draft.id, expectedVersion: 2, expectedActiveRevisionId: draft.id,
    }), "SELF_CONFLICT");
    expect(store.getActive()).toEqual(activated);
  });

  it("P1: Companion proposal stays ineffective; owner approval atomically retires old active and activates the new revision", () => {
    const { store, companion } = openFixture();
    const active1 = ownerRevision(store, {
      sourceRefs: [{ kind: "record", id: "rec_owner_base", revision: 1 }],
    });
    const proposed = propose(store, companion, {
      sourceRefs: [
        { kind: "record", id: "rec_growth", revision: 3 },
        { kind: "message", id: "msg_observation", revision: "2026-12-21" },
      ],
    });
    expect(proposed).toMatchObject({
      revision: 2, status: "proposed", version: 1, authorKind: "companion_model",
      proposedBy: companion.id, approvedBy: null, reviewedBy: null, reviewedAt: null,
      activatedAt: null, retiredAt: null, decisionNote: null, parentRevisionId: active1.id,
      rollbackOfRevisionId: null,
      sourceRefs: [
        { kind: "record", id: "rec_growth", revision: 3 },
        { kind: "message", id: "msg_observation", revision: "2026-12-21" },
      ],
    });
    expect(proposed.id).not.toBe(active1.id);
    expect(store.getActive()).toEqual(active1);
    expect(store.list({ status: "active" })).toEqual([active1]);
    expect(store.effectiveFallback()).toMatchObject({
      source: "active", revision: active1, version: 1, activeRevisionId: active1.id,
      content: {
        expression: active1.expression, personality: active1.personality,
        workPrinciples: active1.workPrinciples, relationshipBoundaries: active1.relationshipBoundaries,
      },
    });

    const approved = expectOk(store.reviewProposal({
      actor: owner, revisionId: proposed.id, decision: "approve", expectedVersion: 1,
      expectedActiveRevisionId: active1.id, note: "批准这次自我修订",
    }));
    expect(approved).toMatchObject({
      id: proposed.id, revision: 2, status: "active", version: 2,
      authorKind: "companion_model", proposedBy: companion.id,
      approvedBy: OWNER, reviewedBy: OWNER, decisionNote: "批准这次自我修订",
      parentRevisionId: active1.id, rollbackOfRevisionId: null,
      expression: proposed.expression, personality: proposed.personality,
      workPrinciples: proposed.workPrinciples, relationshipBoundaries: proposed.relationshipBoundaries,
      sourceRefs: proposed.sourceRefs, createdAt: proposed.createdAt,
    });
    expect(approved.activatedAt).toBeTruthy();
    expect(approved.reviewedAt).toBeTruthy();
    expect(approved.retiredAt).toBeNull();

    const retired = store.getRevision(active1.id);
    expect(retired).toMatchObject({
      id: active1.id, status: "retired", version: 2, retiredAt: approved.activatedAt,
      expression: active1.expression, personality: active1.personality,
      workPrinciples: active1.workPrinciples, relationshipBoundaries: active1.relationshipBoundaries,
      sourceRefs: active1.sourceRefs, approvedBy: OWNER, activatedAt: active1.activatedAt,
      updatedAt: approved.activatedAt,
    });
    expect(store.getActive()).toEqual(approved);
    expect(store.list({ status: "active" })).toEqual([approved]);
    expect(store.list({ status: "retired" })).toEqual([retired]);
    expect(store.effectiveFallback()).toMatchObject({
      source: "active", revision: approved, activeRevisionId: proposed.id, activeRevision: 2,
      version: 2, content: {
        expression: proposed.expression, personality: proposed.personality,
        workPrinciples: proposed.workPrinciples, relationshipBoundaries: proposed.relationshipBoundaries,
      },
    });
    expect(store.list()).toHaveLength(2);
  });

  it("P2: owner rejection and Companion withdrawal are recorded, non-effective, and terminal", () => {
    const { store, companion } = openFixture();
    const active1 = ownerRevision(store);
    const proposalA = propose(store, companion);
    expectFail(store.reviewProposal({
      actor: companion, revisionId: proposalA.id, decision: "reject", expectedVersion: 1,
      expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expect(store.getRevision(proposalA.id)?.status).toBe("proposed");

    const rejected = expectOk(store.reviewProposal({
      actor: owner, revisionId: proposalA.id, decision: "reject", expectedVersion: 1,
      expectedActiveRevisionId: active1.id, note: "这个表达不符合我想要的感觉",
    }));
    expect(rejected).toMatchObject({
      status: "rejected", version: 2, approvedBy: null, reviewedBy: OWNER, activatedAt: null,
      retiredAt: null, decisionNote: "这个表达不符合我想要的感觉",
    });
    expect(rejected.reviewedAt).toBeTruthy();
    expect(store.getActive()).toEqual(active1);
    expect(store.effectiveFallback()).toMatchObject({ source: "active", revision: active1, version: 1 });
    expectFail(store.activate({
      actor: owner, revisionId: proposalA.id, expectedVersion: 2, expectedActiveRevisionId: active1.id,
    }), "SELF_CONFLICT");
    expectFail(store.reviewProposal({
      actor: owner, revisionId: proposalA.id, decision: "approve", expectedVersion: 2,
      expectedActiveRevisionId: active1.id,
    }), "SELF_CONFLICT");
    expectFail(store.withdrawProposal({
      actor: companion, revisionId: proposalA.id, expectedVersion: 2,
    }), "SELF_CONFLICT");

    const proposalB = propose(store, companion);
    expect(proposalB).toMatchObject({ revision: 3, status: "proposed", version: 1 });
    expectFail(store.withdrawProposal({
      actor: owner, revisionId: proposalB.id, expectedVersion: 1,
    }), "SELF_FORBIDDEN");
    const withdrawn = expectOk(store.withdrawProposal({
      actor: companion, revisionId: proposalB.id, expectedVersion: 1, note: "我想再观察一段时间",
    }));
    expect(withdrawn).toMatchObject({
      status: "withdrawn", version: 2, approvedBy: null, reviewedBy: null, reviewedAt: null,
      activatedAt: null, retiredAt: null, decisionNote: "我想再观察一段时间",
    });
    expect(store.getActive()).toEqual(active1);
    expectFail(store.withdrawProposal({
      actor: companion, revisionId: proposalB.id, expectedVersion: 2,
    }), "SELF_CONFLICT");
    expectFail(store.activate({
      actor: owner, revisionId: proposalB.id, expectedVersion: 2, expectedActiveRevisionId: active1.id,
    }), "SELF_CONFLICT");
    expect(store.getRevision(proposalA.id)).toEqual(rejected);
    expect(store.getRevision(proposalB.id)).toEqual(withdrawn);
    expect(store.list({ status: "active" })).toEqual([active1]);
  });

  it("C1: optimistic head/row/active CAS rejects stale writes without partial state", () => {
    const { store, companion } = openFixture();
    const active1 = ownerRevision(store);
    expectFail(store.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: active1.id,
      content: content({ expression: "过期页面提交" }),
    }), "SELF_CONFLICT");
    expectFail(store.proposeCompanionRevision({
      actor: companion, expectedHeadRevision: 0, content: content(),
    }), "SELF_CONFLICT");
    expect(store.list()).toHaveLength(1);
    expect(store.getActive()).toEqual(active1);

    const proposalA = propose(store, companion, {
      content: content({ expression: "提案 A：先讲结论，再列证据。" }),
    });
    expectFail(store.proposeCompanionRevision({
      actor: companion, expectedHeadRevision: 1, content: content({ expression: "过期的并发提案" }),
    }), "SELF_CONFLICT");
    expect(store.list()).toHaveLength(2);
    const proposalB = propose(store, companion, {
      content: content({ expression: "提案 B：先问清目标，再给选择。" }),
    });
    expect(proposalA.revision).toBe(2);
    expect(proposalB.revision).toBe(3);

    const active2 = expectOk(store.reviewProposal({
      actor: owner, revisionId: proposalA.id, decision: "approve", expectedVersion: 1,
      expectedActiveRevisionId: active1.id,
    }));
    expect(active2.status).toBe("active");
    expect(store.getRevision(active1.id)?.status).toBe("retired");

    // The owner's screen still names active1: approval of B must fail and leave B pending.
    expectFail(store.reviewProposal({
      actor: owner, revisionId: proposalB.id, decision: "approve", expectedVersion: 1,
      expectedActiveRevisionId: active1.id,
    }), "SELF_CONFLICT");
    expect(store.getRevision(proposalB.id)).toMatchObject({ status: "proposed", version: 1 });
    expect(store.getActive()).toEqual(active2);

    // Stale row token also rejects, even with the right active id.
    expectFail(store.reviewProposal({
      actor: owner, revisionId: proposalB.id, decision: "reject", expectedVersion: 2,
      expectedActiveRevisionId: active2.id,
    }), "SELF_CONFLICT");
    expect(store.getRevision(proposalB.id)).toMatchObject({ status: "proposed", version: 1 });

    const active3 = expectOk(store.reviewProposal({
      actor: owner, revisionId: proposalB.id, decision: "approve", expectedVersion: 1,
      expectedActiveRevisionId: active2.id,
    }));
    expect(active3).toMatchObject({ status: "active", revision: 3, version: 2 });
    expect(store.getRevision(active2.id)?.status).toBe("retired");
    expect(store.getRevision(active1.id)?.status).toBe("retired");
    expect(store.list({ status: "active" })).toEqual([active3]);
    expect(store.list()).toHaveLength(3);
  });

  it("R1: rollback creates and activates a new revision with old content/sources; historical rows stay untouched", () => {
    const { store, companion } = openFixture();
    const sourceA = [{ kind: "record", id: "rec_a", revision: 1 }] as const;
    const active1 = ownerRevision(store, {
      content: content({ expression: "版本 A：短句、直接、先讲结论。", personality: "沉静而坚定。" }),
      sourceRefs: sourceA,
    });
    const active2 = ownerRevision(store, {
      content: content({ expression: "版本 B：更柔和，多给一个例子。", personality: "温和而耐心。" }),
      sourceRefs: [{ kind: "record", id: "rec_b", revision: 2 }],
    });
    const retired1Before = store.getRevision(active1.id);
    expect(retired1Before).toMatchObject({ status: "retired", version: 2, sourceRefs: sourceA });

    expectFail(store.rollback({
      actor: owner, targetRevisionId: active1.id, expectedHeadRevision: 1,
      expectedActiveRevisionId: active2.id,
    }), "SELF_CONFLICT");
    expectFail(store.rollback({
      actor: owner, targetRevisionId: active1.id, expectedHeadRevision: 2,
      expectedActiveRevisionId: null,
    }), "SELF_CONFLICT");
    expectFail(store.rollback({
      actor: companion, targetRevisionId: active1.id, expectedHeadRevision: 2,
      expectedActiveRevisionId: active2.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.rollback({
      actor: owner, targetRevisionId: active2.id, expectedHeadRevision: 2,
      expectedActiveRevisionId: active2.id,
    }), "SELF_CONFLICT");
    expectFail(store.rollback({
      actor: owner, targetRevisionId: "self_missing", expectedHeadRevision: 2,
      expectedActiveRevisionId: active2.id,
    }), "SELF_NOT_FOUND");
    expect(store.getActive()).toEqual(active2);
    expect(store.list()).toHaveLength(2);

    const restored = expectOk(store.rollback({
      actor: owner, targetRevisionId: active1.id, expectedHeadRevision: 2,
      expectedActiveRevisionId: active2.id, note: "回滚到更简洁的版本 A",
    }));
    expect(restored).toMatchObject({
      status: "active", revision: 3, version: 1, authorKind: "owner", proposedBy: OWNER,
      approvedBy: OWNER, reviewedBy: OWNER, decisionNote: "回滚到更简洁的版本 A",
      parentRevisionId: active2.id, rollbackOfRevisionId: active1.id, sourceRefs: sourceA,
      expression: active1.expression, personality: active1.personality,
      workPrinciples: active1.workPrinciples, relationshipBoundaries: active1.relationshipBoundaries,
      retiredAt: null,
    });
    expect(restored.id).not.toBe(active1.id);
    expect(restored.id).not.toBe(active2.id);
    expect(restored.activatedAt).toBeTruthy();
    expect(restored.reviewedAt).toBe(restored.activatedAt);
    expect(restored.createdAt).toBe(restored.activatedAt);

    expect(store.getRevision(active1.id)).toEqual(retired1Before);
    expect(store.getRevision(active2.id)).toMatchObject({
      status: "retired", version: 2, retiredAt: restored.activatedAt,
      expression: active2.expression, personality: active2.personality,
      workPrinciples: active2.workPrinciples, relationshipBoundaries: active2.relationshipBoundaries,
      sourceRefs: active2.sourceRefs, activatedAt: active2.activatedAt,
    });
    expect(store.getActive()).toEqual(restored);
    expect(store.list({ status: "active" })).toEqual([restored]);
    expect(store.list({ status: "retired" })).toHaveLength(2);
    expect(store.list()).toHaveLength(3);
    expect(store.effectiveFallback()).toMatchObject({
      source: "active", revision: restored, activeRevisionId: restored.id, activeRevision: 3,
      version: 1, content: {
        expression: active1.expression, personality: active1.personality,
        workPrinciples: active1.workPrinciples, relationshipBoundaries: active1.relationshipBoundaries,
      },
    });

    // A second rollback restores the other historical content as revision 4; revision 1 stays untouched.
    const restoredAgain = expectOk(store.rollback({
      actor: owner, targetRevisionId: active2.id, expectedHeadRevision: 3,
      expectedActiveRevisionId: restored.id,
    }));
    expect(restoredAgain).toMatchObject({
      status: "active", revision: 4, rollbackOfRevisionId: active2.id,
      parentRevisionId: restored.id, expression: active2.expression,
    });
    expect(store.getRevision(active1.id)).toEqual(retired1Before);
    expect(store.list({ status: "active" })).toEqual([restoredAgain]);
  });

  it("A1: Companion/model cannot self-approve, activate, rollback, or impersonate the owner; rejected calls change nothing", () => {
    const { store, companion } = openFixture();
    const active1 = ownerRevision(store);
    const proposal = propose(store, companion);
    const before = JSON.stringify(store.list());
    const spoofOwner = { kind: "owner", id: companion.id } as const;

    expectFail(store.activate({
      actor: companion, revisionId: proposal.id, expectedVersion: 1, expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.reviewProposal({
      actor: companion, revisionId: proposal.id, decision: "approve", expectedVersion: 1,
      expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.activate({
      actor: spoofOwner, revisionId: proposal.id, expectedVersion: 1, expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.reviewProposal({
      actor: spoofOwner, revisionId: proposal.id, decision: "approve", expectedVersion: 1,
      expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.createOwnerRevision({
      actor: companion, expectedHeadRevision: 2, expectedActiveRevisionId: active1.id,
      content: content({ expression: "她试图直接生效的自我修订" }),
    }), "SELF_FORBIDDEN");
    expectFail(store.createOwnerRevision({
      actor: spoofOwner, expectedHeadRevision: 2, expectedActiveRevisionId: active1.id,
      content: content({ expression: "冒充主人直接生效" }),
    }), "SELF_FORBIDDEN");
    expectFail(store.rollback({
      actor: companion, targetRevisionId: active1.id, expectedHeadRevision: 2,
      expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.rollback({
      actor: spoofOwner, targetRevisionId: active1.id, expectedHeadRevision: 2,
      expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.reviewProposal({
      actor: { kind: "owner", id: "intruder" }, revisionId: proposal.id, decision: "approve",
      expectedVersion: 1, expectedActiveRevisionId: active1.id,
    }), "SELF_FORBIDDEN");
    expectFail(store.proposeCompanionRevision({
      actor: owner, expectedHeadRevision: 2, content: content({ expression: "主人冒充她提议" }),
    }), "SELF_FORBIDDEN");
    expectFail(store.proposeCompanionRevision({
      actor: { kind: "companion_model", id: "spoof-companion" }, expectedHeadRevision: 2,
      content: content({ expression: "另一个模型冒充她提议" }),
    }), "SELF_FORBIDDEN");
    expectFail(store.activate({
      actor: { kind: "owner", id: OWNER, role: "admin" } as unknown as typeof owner,
      revisionId: proposal.id, expectedVersion: 1, expectedActiveRevisionId: active1.id,
    }), "SELF_INVALID");
    expectFail(store.activate({
      actor: { kind: "system", id: OWNER } as unknown as typeof owner,
      revisionId: proposal.id, expectedVersion: 1, expectedActiveRevisionId: active1.id,
    }), "SELF_INVALID");
    expectFail(store.reviewProposal({
      actor: { kind: "owner" } as unknown as typeof owner, revisionId: proposal.id,
      decision: "approve", expectedVersion: 1, expectedActiveRevisionId: active1.id,
    }), "SELF_INVALID");

    expect(JSON.stringify(store.list())).toBe(before);
    expect(store.getActive()).toEqual(active1);
    expect(store.getRevision(proposal.id)).toMatchObject({ status: "proposed", version: 1, approvedBy: null });
    expect(store.getRevision(active1.id)).toMatchObject({ status: "active", version: 1 });
  });

  it("D1: reserved parent/sourceRefs DAG fields are persisted, validated and filterable", () => {
    const { store, companion } = openFixture();
    const active1 = ownerRevision(store);
    expectFail(store.createOwnerRevision({
      actor: owner, expectedHeadRevision: 1, expectedActiveRevisionId: active1.id,
      parentRevisionId: "self_missing_parent", content: content(),
    }), "SELF_NOT_FOUND");
    expectFail(store.proposeCompanionRevision({
      actor: companion, expectedHeadRevision: 1, parentRevisionId: "self_missing_parent", content: content(),
    }), "SELF_NOT_FOUND");
    expect(store.list()).toHaveLength(1);

    const refs = [
      { kind: "record", id: "rec_dag", revision: 4 },
      { kind: "message", id: "msg_dag", revision: "v2" },
      { kind: "tool.trace", id: "trace_1" },
    ] as const;
    const draft = expectOk(store.createOwnerRevision({
      actor: owner, expectedHeadRevision: 1, expectedActiveRevisionId: active1.id, activate: false,
      parentRevisionId: null, content: content({ expression: "独立根草稿，不改当前生效版。" }), sourceRefs: refs,
    }));
    expect(draft).toMatchObject({
      status: "draft", revision: 2, parentRevisionId: null, sourceRefs: refs,
      rollbackOfRevisionId: null, approvedBy: null, activatedAt: null,
    });
    expect(store.list({ status: "draft" })).toEqual([draft]);
    expect(store.list({ status: "proposed" })).toEqual([]);
    expect(store.getRevision(draft.id)).toEqual(draft);
    expect(store.getRevision("self_missing_read")).toBeNull();
    expect(store.getActive()).toEqual(active1);
    expectRiskFreeList(store);
  });
});

function expectRiskFreeList(store: CompanionSelfStore): void {
  expect(() => store.list({ status: "bogus" as never })).toThrowError(CompanionSelfError);
  expect(() => store.list({ limit: 0 })).toThrowError(CompanionSelfError);
  expect(() => store.list({ limit: 501 })).toThrowError(CompanionSelfError);
  expect(() => store.list({ offset: -1 })).toThrowError(CompanionSelfError);
  expect(() => store.list({ unknown: true } as never)).toThrowError(CompanionSelfError);
  expect(() => store.getRevision("bad id")).toThrowError(CompanionSelfError);
}

describe("strict validation, database immutability and restart", () => {
  it("V1: empty/missing/overlong/illegal UTF-16/control/bidi content and unknown keys are rejected with no writes", () => {
    const { store, companion } = openFixture();
    const base = { actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null } as const;
    const badContents: unknown[] = [
      undefined,
      null,
      [],
      { personality: "性格", workPrinciples: "原则", relationshipBoundaries: "边界" },
      { ...content(), expression: "" },
      { ...content(), expression: "   " },
      { ...content(), personality: "\t\n" },
      { ...content(), workPrinciples: 123 },
      { ...content(), relationshipBoundaries: null },
      { ...content(), expression: "a".repeat(1001) },
      { ...content(), personality: "a".repeat(1001) },
      { ...content(), workPrinciples: "a".repeat(2001) },
      { ...content(), relationshipBoundaries: "a".repeat(1001) },
      {
        expression: "a".repeat(1000), personality: "b".repeat(1000),
        workPrinciples: "c".repeat(1100), relationshipBoundaries: "d".repeat(1000),
      },
      { ...content(), expression: "bad \uD800 surrogate" },
      { ...content(), personality: "bad \u0000 NUL" },
      { ...content(), workPrinciples: "line\nbreak" },
      { ...content(), relationshipBoundaries: "override \u202E bidi" },
      { ...content(), expression: "override \u2066 isolate" },
      ...["quiet", "dnd", "allowContext", "modelRef", "toolGrants", "permissions", "constitution"].map((key) => ({
        ...content(), [key]: true,
      })),
    ];
    for (const bad of badContents) {
      expectFail(store.createOwnerRevision({
        ...base, content: bad as CompanionSelfContent,
      }), "SELF_INVALID");
    }
    expectFail(store.createOwnerRevision({
      ...base, content: content(), quiet: true,
    } as unknown as CreateOwnerRevisionInput), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, content: content(),
      unknownField: true,
    } as unknown as CreateOwnerRevisionInput), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      ...base, content: content(), expectedHeadRevision: -1,
    }), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      ...base, content: content(), expectedHeadRevision: 1.5,
    }), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      ...base, content: content(), expectedHeadRevision: "0" as unknown as number,
    }), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, content: content(),
    }), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null, activate: "yes" as unknown as boolean,
      content: content(),
    }), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      ...base, content: content(), note: "n".repeat(1001),
    }), "SELF_INVALID");
    expectFail(store.createOwnerRevision({
      ...base, content: content(), note: "bad\u0000note",
    }), "SELF_INVALID");

    // sourceRefs is structured and bounded too (wrong shape, unknown keys, oversize, bad controls).
    const tooManyRefs = Array.from({ length: 33 }, (_, i) => ({ kind: "record", id: `rec_${i}` }));
    const badRefs: unknown[] = [
      "record:1",
      [{ kind: "record", id: "rec_1", note: "unknown-edge-key" }],
      [{ kind: "Record", id: "rec_1" }],
      [{ kind: "record", id: "" }],
      [{ kind: "record", id: "bad\u0000id" }],
      [{ kind: "record", id: "rec_1", revision: -1 }],
      [{ kind: "record", id: "rec_1", revision: 1.5 }],
      [{ kind: "record", id: "rec_1", revision: "v1\u202E" }],
      [{ kind: "record", id: "rec_1", revision: {} }],
      tooManyRefs,
    ];
    for (const refs of badRefs) {
      expectFail(store.createOwnerRevision({
        ...base, content: content(), sourceRefs: refs as CompanionSelfRevision["sourceRefs"],
      }), "SELF_INVALID");
    }
    expectFail(store.proposeCompanionRevision({
      actor: companion, expectedHeadRevision: 0, content: { ...content(), quiet: 1 } as unknown as CompanionSelfContent,
    }), "SELF_INVALID");
    expect(store.list()).toHaveLength(0);
    expect(store.getActive()).toBeNull();
    expect(store.effectiveFallback().source).toBe("safe_fallback");

    // A valid well-formed surrogate pair proves validation is not just rejecting all non-BMP text.
    const valid = ownerRevision(store, { content: content({ expression: "正常的表情 😀 与中文。" }) });
    expect(valid.expression).toContain("😀");
    expect(store.getActive()?.id).toBe(valid.id);
  });

  it("B1: raw SQL cannot mutate active content, delete history, change identity, or create a second active row", () => {
    const { store, storage, companion } = openFixture();
    const active1 = ownerRevision(store);
    const proposed = propose(store, companion);
    const db = storage.controlDb;
    const before = JSON.stringify(store.list());
    const identityBefore = store.getIdentity();

    expect(() => db.prepare("UPDATE sf_companion_self_revisions SET expression='篡改现行自我' WHERE id=?")
      .run(active1.id)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_self_revisions SET status='active', updated_at=?, version=2 WHERE id=?")
      .run(new Date().toISOString(), active1.id)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_self_revisions SET version=99 WHERE id=?").run(active1.id)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_self_revisions SET source_refs_json='[]' WHERE id=?").run(active1.id))
      .toThrow();
    expect(() => db.prepare("DELETE FROM sf_companion_self_revisions WHERE id=?").run(active1.id)).toThrow();

    // A syntactically valid direct activation of the pending proposal must hit the partial unique index
    // because the old active row is still active; the DB itself backs up the service transaction.
    expect(() => db.prepare(
      `UPDATE sf_companion_self_revisions
          SET status='active', approved_by=?, reviewed_by=?, reviewed_at=?, activated_at=?, updated_at=?,
              version=version+1
        WHERE id=?`,
    ).run(OWNER, OWNER, "2026-12-21T00:02:00.000Z", "2026-12-21T00:02:00.000Z", "2026-12-21T00:02:00.000Z", proposed.id))
      .toThrow(/unique/i);
    // An injected non-owner approver is also rejected by the DB approval trigger.
    expect(() => db.prepare(
      `UPDATE sf_companion_self_revisions
          SET status='active', approved_by='intruder', reviewed_by='intruder', reviewed_at=?, activated_at=?,
              updated_at=?, version=version+1
        WHERE id=?`,
    ).run("2026-12-21T00:02:00.000Z", "2026-12-21T00:02:00.000Z", "2026-12-21T00:02:00.000Z", proposed.id))
      .toThrow();
    expect(() => db.prepare("UPDATE sf_companion_identity SET owner_id='intruder' WHERE singleton=1").run()).toThrow();
    expect(() => db.prepare("DELETE FROM sf_companion_identity WHERE singleton=1").run()).toThrow();
    expect(() => db.prepare("DELETE FROM sf_companion_self_revisions").run()).toThrow();

    // Faulty direct state transitions are rejected even with otherwise valid columns.
    expect(() => db.prepare("UPDATE sf_companion_self_revisions SET status='retired', retired_at=?, version=version+1 WHERE id=?")
      .run("2026-12-21T00:02:00.000Z", proposed.id)).toThrow();
    expect(JSON.stringify(store.list())).toBe(before);
    expect(store.getIdentity()).toEqual(identityBefore);
    expect(store.getActive()).toEqual(active1);
    expect(store.getRevision(proposed.id)).toMatchObject({ status: "proposed", version: 1, approvedBy: null });
  });

  it("S1: closing and reopening the store restores identity, active effective self, history, source refs and CAS; owner mismatch still fails", () => {
    const { dir, storage, store, companion } = openFixture();
    const companionStore = new CompanionStore(storage.controlDb);
    const prefs = companionStore.configure({ modelRef: "provider/reopen-model", quiet: true, allowContext: false });
    const active1 = ownerRevision(store, {
      content: content({ expression: "重启后仍生效的版本 A。" }),
      sourceRefs: [{ kind: "record", id: "rec_restart", revision: 7 }],
      note: "重启前保存",
    });
    const active2 = ownerRevision(store, {
      content: content({ expression: "重启前第二个版本 B。" }),
      sourceRefs: [{ kind: "message", id: "msg_restart", revision: "v1" }],
    });
    const active3 = expectOk(store.rollback({
      actor: owner, targetRevisionId: active1.id, expectedHeadRevision: 2,
      expectedActiveRevisionId: active2.id, note: "重启前回滚",
    }));
    const pending = propose(store, companion);
    const identityBefore = store.getIdentity();
    const listBefore = store.list();
    const activeBefore = store.getActive();
    const effectiveBefore = store.effectiveFallback();
    expect(pending.status).toBe("proposed");
    expect(activeBefore?.id).toBe(active3.id);
    expect(activeBefore?.expression).toBe("重启后仍生效的版本 A。");
    expect(listBefore).toHaveLength(4);
    storage.close();

    const reopened = openFixture(dir);
    const { store: reopenedStore, storage: reopenedStorage, companion: reopenedCompanion } = reopened;
    expect(reopenedStore.getIdentity()).toEqual(identityBefore);
    expect(reopenedStore.list()).toEqual(listBefore);
    expect(reopenedStore.getActive()).toEqual(activeBefore);
    expect(reopenedStore.effectiveFallback()).toEqual(effectiveBefore);
    expect(reopenedStore.effectiveFallback()).toMatchObject({
      source: "active", activeRevisionId: active3.id, version: 1,
      content: {
        expression: "重启后仍生效的版本 A。", personality: active1.personality,
        workPrinciples: active1.workPrinciples, relationshipBoundaries: active1.relationshipBoundaries,
      },
      revision: {
        sourceRefs: [{ kind: "record", id: "rec_restart", revision: 7 }],
        rollbackOfRevisionId: active1.id, parentRevisionId: active2.id, approvedBy: OWNER,
      },
    });
    expect(reopenedCompanion.id).toBe(companion.id);
    expect(new CompanionStore(reopenedStorage.controlDb).profile()).toEqual(prefs);
    expect(reopenedStore.getRevision(pending.id)).toMatchObject({
      status: "proposed", version: 1, proposedBy: companion.id, approvedBy: null,
    });
    expect(reopenedStore.list({ status: "retired" })).toHaveLength(2);

    // Reopen with a different owner fails before altering any stored identity.
    expectSelfError(
      () => new CompanionSelfStore(reopenedStorage.controlDb, { ownerId: "another-owner" }),
      "SELF_CONFLICT",
    );
    expect(reopenedStore.getIdentity()).toEqual(identityBefore);
    reopenedStorage.close();
  });
});
