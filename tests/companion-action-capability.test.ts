import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  COMPANION_ACTION_CAPABILITIES,
  COMPANION_ACTION_LIMITS,
  COMPANION_ACTION_TARGET_KINDS,
  CompanionActionCapabilityError,
  companionActionTokenHash,
  type CompanionActionCapabilityView,
  type CompanionActionTrustedOwner,
  type ConsumeCompanionActionCapabilityRequest,
  type IssueCompanionActionCapabilityInput,
  type IssueCompanionActionCapabilityResult,
} from "../src/domain/companion-action.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionActionCapabilityStore } from "../src/storage/companion-action-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = "owner";
const ownerActor: CompanionActionTrustedOwner = { kind: "owner", ownerId: OWNER };
const MIGRATION_NAME = "0026_v41_companion_action_capabilities.sql";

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

function tempDir(prefix = "sf-action-cap-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function openControl(dir: string): { db: SqlDatabase; close: () => void } {
  const db = openSqlite(join(dir, "control.sqlite"));
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      db.close();
    }
  };
  cleanups.push(close);
  return { db, close };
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

function makeClock(start = "2026-12-21T00:00:00.000Z") {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    advanceSeconds(seconds: number): void {
      ms += seconds * 1000;
    },
    ms: () => ms,
  };
}

type Clock = ReturnType<typeof makeClock>;

function openStore(db: SqlDatabase, ownerId = OWNER, clock?: Clock): CompanionActionCapabilityStore {
  return new CompanionActionCapabilityStore(db, {
    ownerId,
    ...(clock ? { now: clock.now } : {}),
  });
}

function issueInput(
  overrides: Partial<IssueCompanionActionCapabilityInput> = {},
): IssueCompanionActionCapabilityInput {
  return {
    actor: ownerActor,
    action: "self_revision.activate",
    target: { kind: "self_revision", id: "self_1", revision: 1, bubbleId: "bub_1" },
    ...overrides,
  };
}

function issueOk(
  store: CompanionActionCapabilityStore,
  overrides: Partial<IssueCompanionActionCapabilityInput> = {},
): IssueCompanionActionCapabilityResult {
  const result = store.issue(issueInput(overrides));
  if (!result.ok) throw new Error(`issue failed: ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function consumeRequest(
  overrides: Partial<ConsumeCompanionActionCapabilityRequest> = {},
): ConsumeCompanionActionCapabilityRequest {
  return {
    action: "self_revision.activate",
    target: { kind: "self_revision", id: "self_1" },
    targetRevision: 1,
    bubbleId: "bub_1",
    ...overrides,
  };
}

function expectFail(result: DomainResult<unknown>, code?: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    if (code !== undefined) expect(result.code).toBe(code);
    expect(result.effects).toEqual([]);
  }
}

function rawCap(db: SqlDatabase, id: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM sf_companion_action_capabilities WHERE id=?").get(id);
  if (!row) throw new Error("capability row missing");
  return row;
}

function countRows(db: SqlDatabase, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
  return Number(row?.n ?? 0);
}

function expectPristine(row: Record<string, unknown>): void {
  expect(row.consumed_at === null || row.consumed_at === undefined).toBe(true);
  expect(row.consumed_outcome === null || row.consumed_outcome === undefined).toBe(true);
  expect(row.revoked_at === null || row.revoked_at === undefined).toBe(true);
  expect(Number(row.version)).toBe(1);
}

function expectSafeView(view: CompanionActionCapabilityView | null, tokens: readonly string[], hashes: readonly string[]): void {
  expect(view).not.toBeNull();
  if (!view) return;
  const keys = Object.keys(view);
  expect(keys.includes("token")).toBe(false);
  expect(keys.includes("tokenHash")).toBe(false);
  expect(keys.includes("token_hash")).toBe(false);
  const serialized = JSON.stringify(view);
  expect(tokens.some((token) => serialized.includes(token))).toBe(false);
  expect(hashes.some((hash) => serialized.includes(hash))).toBe(false);
}

const BASE_RAW = {
  ownerId: OWNER,
  action: "proposal.confirm",
  targetKind: "proposal",
  targetId: "prop_1",
  targetRevision: "n:1",
  bubbleId: null as string | null,
  issuedByKind: "owner",
  issuedById: OWNER,
  nonce: null as string | null,
  tokenHash: "a".repeat(64),
  ttlSeconds: 10,
  createdAt: "2026-12-21T00:00:00.000Z",
  expiresAt: "2026-12-21T00:00:10.000Z",
};

let rawSeq = 0;

function insertRawCapability(db: SqlDatabase, overrides: Partial<typeof BASE_RAW> & { id?: string } = {}): string {
  rawSeq += 1;
  const v = { ...BASE_RAW, ...overrides };
  const id = overrides.id ?? `cap_raw_${rawSeq}`;
  db.prepare(
    `INSERT INTO sf_companion_action_capabilities(
       id, owner_id, action, target_kind, target_id, target_revision, bubble_id,
       issued_by_kind, issued_by_id, nonce, token_hash, ttl_seconds,
       created_at, expires_at, consumed_at, consumed_outcome, revoked_at, revoke_reason, version
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,1)`,
  ).run(
    id, v.ownerId, v.action, v.targetKind, v.targetId, v.targetRevision, v.bubbleId,
    v.issuedByKind, v.issuedById, v.nonce, v.tokenHash, v.ttlSeconds, v.createdAt, v.expiresAt,
  );
  return id;
}

describe("migration 0026 (control v35 after 0035) and manifest", () => {
  it("M1: ships 48 migrations, includes 0026 before v30, and creates closed capability + audit schema", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    const older = ["0027_v42_companion_attempts.sql", "0028_v43_companion_core_memory.sql",
      "0029_v44_companion_thread_summaries.sql", "0030_v45_companion_capability_registry.sql",
      "0031_v46_companion_record_validity.sql", "0032_v47_companion_capability_invocations.sql",
      "0033_v48_companion_capability_owner_confirm.sql",
      "0034_v49_companion_proposal_dismissals.sql",
      "0035_v50_companion_summary_auto_policy.sql",
    "0036_v51_companion_forgotten_messages.sql",
      "0037_v52_companion_self_taints.sql", "0038_v53_companion_summary_candidates.sql",
      "0039_v54_companion_self_suggestions.sql"];
    expect(control.filter((m) => m.version >= 26 && m.version <= 45).map((m) => m.name)).toEqual([MIGRATION_NAME, ...older,
      "0040_v55_companion_forget_audit.sql", "0041_v56_companion_model_call_audit.sql",
      "0042_v57_companion_capability_grants.sql", "0043_v58_companion_capability_grant_requests.sql",
      "0044_v59_companion_purge.sql", "0045_v60_companion_autonomy.sql"]);
    expect(control[25]!.version).toBe(26);
    expect(control[30]!.version).toBe(31);
    expect(control[31]!.version).toBe(32);
    expect(control[32]!.version).toBe(33);
    expect(control[33]!.version).toBe(34);
    expect(control[34]!.version).toBe(35);
    expect(loadMigrations("memory")).toHaveLength(10);
    expect(loadMigrations("corpus")).toHaveLength(4);
    expect(control.length + loadMigrations("memory").length + loadMigrations("corpus").length).toBe(ALL_MIGRATION_COUNT);

    const { db } = openControl(tempDir());
    expect(ensureMigrations(db, "control").version).toBe(CONTROL_MAX_VERSION);
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_companion_action_%' ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(tables).toEqual([
      "sf_companion_action_capabilities",
      "sf_companion_action_capability_audit",
    ]);
    const cols = db.prepare("PRAGMA table_info(sf_companion_action_capabilities)").all().map((row) => String(row.name));
    expect(cols).toEqual(expect.arrayContaining([
      "id", "owner_id", "action", "target_kind", "target_id", "target_revision", "bubble_id",
      "issued_by_kind", "issued_by_id", "nonce", "token_hash", "ttl_seconds",
      "created_at", "expires_at", "consumed_at", "consumed_outcome", "revoked_at", "revoke_reason", "version",
    ]));
    expect(cols.includes("token")).toBe(false);
    const auditCols = db.prepare("PRAGMA table_info(sf_companion_action_capability_audit)").all().map((row) => String(row.name));
    expect(auditCols).toEqual(["seq", "capability_id", "owner_id", "action", "event", "at"]);
    expect(auditCols.some((name) => name.includes("token"))).toBe(false);
    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_sf_companion_action_%'",
    ).all().map((row) => String(row.name));
    expect(triggers.length).toBeGreaterThanOrEqual(6);
    expect(triggers).toContain("trg_sf_companion_action_capabilities_no_delete");
    expect(triggers).toContain("trg_sf_companion_action_capability_audit_no_update");
  });

  it("M2: upgrades a real v25 DB losslessly and keeps legacy profile, identity and active self revision intact", () => {
    const dir = tempDir();
    const file = join(dir, "control.sqlite");
    const legacyProfileId = "sf_legacy_profile";
    const t0 = "2026-12-01T00:00:00.000Z";
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA foreign_keys = ON;");
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 25)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(migration.version, migration.name, migration.checksum, t0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run(legacyProfileId, t0, "provider/legacy-model", 1, 1);
    raw.prepare(
      "INSERT INTO sf_companion_identity(singleton,id,created_at,owner_id,profile_id,bound_at) VALUES (1,?,?,?,?,?)",
    ).run(legacyProfileId, t0, OWNER, legacyProfileId, t0);
    raw.prepare(
      `INSERT INTO sf_companion_self_revisions(
         id, companion_id, revision, status, author_kind, proposed_by, approved_by, reviewed_by,
         decision_note, expression, personality, work_principles, relationship_boundaries,
         parent_revision_id, rollback_of_revision_id, source_refs_json,
         created_at, updated_at, activated_at, retired_at, reviewed_at, version
       ) VALUES (?,?,1,'active','owner',?,?,?,?,?,?,?,?,NULL,NULL,'[]',?,?,?,NULL,?,1)`,
    ).run(
      "self_legacy", legacyProfileId, OWNER, OWNER, OWNER, "旧版本",
      "旧表达", "旧性格", "旧原则", "旧边界", t0, t0, t0, t0,
    );
    const profileBefore = raw.prepare("SELECT * FROM sf_companion_profile").all();
    const identityBefore = raw.prepare("SELECT * FROM sf_companion_identity").all();
    const selfBefore = raw.prepare("SELECT * FROM sf_companion_self_revisions").all();
    raw.close();

    const { db } = openControl(dir);
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(25), version: CONTROL_MAX_VERSION });
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=26").get() as {
      name: string; checksum: string;
    };
    expect(ledger.name).toBe(MIGRATION_NAME);
    expect(ledger.checksum).toBe(all[25]!.checksum);
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("SELECT * FROM sf_companion_profile").all()).toEqual(profileBefore);
    expect(db.prepare("SELECT * FROM sf_companion_identity").all()).toEqual(identityBefore);
    expect(db.prepare("SELECT * FROM sf_companion_self_revisions").all()).toEqual(selfBefore);

    const profile = new CompanionStore(db).profile();
    expect(profile).toMatchObject({ id: legacyProfileId, modelRef: "provider/legacy-model", quiet: true, allowContext: true });
    const selfStore = new CompanionSelfStore(db, { ownerId: OWNER });
    expect(selfStore.getIdentity()).toEqual({ id: legacyProfileId, createdAt: t0, ownerId: OWNER });
    expect(selfStore.getActive()).toMatchObject({
      id: "self_legacy", revision: 1, status: "active", expression: "旧表达",
    });
    expect(db.prepare("SELECT count(*) AS n FROM sf_companion_action_capabilities").get()?.n).toBe(0);
  });
});

describe("issue: token secrecy, TTL and validation", () => {
  it("I1: issue returns the plaintext token once; DB/audit/view only expose the SHA-256 hash", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, OWNER, clock);
    const issued = issueOk(store, { nonce: "n_1", ttlSeconds: 120 });
    expect(Object.keys(issued).sort()).toEqual(["capabilityId", "expiresAt", "token"]);
    expect(issued.capabilityId.startsWith("cac_")).toBe(true);
    expect(issued.token.startsWith(COMPANION_ACTION_LIMITS.tokenPrefix)).toBe(true);
    expect(issued.token.length).toBe(COMPANION_ACTION_LIMITS.tokenPrefix.length + 43);
    expect(issued.expiresAt).toBe("2026-12-21T00:02:00.000Z");

    const row = rawCap(db, issued.capabilityId);
    const hash = companionActionTokenHash(issued.token);
    expect(String(row.token_hash).length).toBe(64);
    expect(row.token_hash === issued.token).toBe(false);
    expect(row.token_hash === hash).toBe(true);
    expect(row.owner_id).toBe(OWNER);
    expect(row.action).toBe("self_revision.activate");
    expect(row.target_kind).toBe("self_revision");
    expect(row.target_id).toBe("self_1");
    expect(row.target_revision).toBe("n:1");
    expect(row.bubble_id).toBe("bub_1");
    expect(row.issued_by_kind).toBe("owner");
    expect(row.issued_by_id).toBe(OWNER);
    expect(row.ttl_seconds).toBe(120);
    expect(row.created_at).toBe("2026-12-21T00:00:00.000Z");
    expect(row.expires_at).toBe("2026-12-21T00:02:00.000Z");
    expect(row.consumed_at).toBeNull();
    expect(row.consumed_outcome).toBeNull();
    expect(row.revoked_at).toBeNull();
    expect(row.version).toBe(1);

    const capDump = JSON.stringify(db.prepare("SELECT * FROM sf_companion_action_capabilities").all());
    const auditDump = JSON.stringify(db.prepare("SELECT * FROM sf_companion_action_capability_audit").all());
    expect(capDump.includes(issued.token)).toBe(false);
    expect(auditDump.includes(issued.token)).toBe(false);
    expect(auditDump.includes(hash)).toBe(false);

    const view = store.get(issued.capabilityId);
    expectSafeView(view, [issued.token], [hash]);
    expect(view).toMatchObject({
      id: issued.capabilityId, ownerId: OWNER, action: "self_revision.activate",
      target: { kind: "self_revision", id: "self_1", revision: 1, bubbleId: "bub_1" },
      issuedBy: { kind: "owner", id: OWNER }, nonce: "n_1",
      createdAt: "2026-12-21T00:00:00.000Z", expiresAt: "2026-12-21T00:02:00.000Z",
      consumedAt: null, consumedOutcome: null, revokedAt: null, revokeReason: null,
      version: 1, status: "active",
    });
    expect(store.inspect(issued.capabilityId)).toEqual(view);
    const audit = store.listAudit(issued.capabilityId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ capabilityId: issued.capabilityId, ownerId: OWNER, action: "self_revision.activate", event: "issued" });
    expect(JSON.stringify(audit).includes(issued.token) || JSON.stringify(audit).includes(hash)).toBe(false);
  });

  it("I2: default TTL is 120s, 1s/300s bounds work, and expiry is exactly at now + TTL", () => {
    const db = memoryDb();
    const clock = makeClock("2026-12-21T01:00:00.000Z");
    const store = openStore(db, OWNER, clock);
    const defaulted = issueOk(store);
    expect(rawCap(db, defaulted.capabilityId).ttl_seconds).toBe(120);
    expect(defaulted.expiresAt).toBe("2026-12-21T01:02:00.000Z");
    const one = issueOk(store, { ttlSeconds: 1, target: { kind: "proposal", id: "prop_short", revision: 2 } });
    expect(one.expiresAt).toBe("2026-12-21T01:00:01.000Z");
    const max = issueOk(store, {
      ttlSeconds: 300,
      target: { kind: "companion_message", id: "msg_long", revision: "rev-9", bubbleId: null },
    });
    expect(max.expiresAt).toBe("2026-12-21T01:05:00.000Z");
    expect(rawCap(db, max.capabilityId).ttl_seconds).toBe(COMPANION_ACTION_LIMITS.maxTtlSeconds);
    expect(rawCap(db, max.capabilityId).bubble_id).toBeNull();
    expect(countRows(db, "sf_companion_action_capabilities")).toBe(3);
    expect(countRows(db, "sf_companion_action_capability_audit")).toBe(3);
  });

  it("I3: rejects TTL 0, negative, fractional, non-numeric and over-limit with zero rows written", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const badTtls: unknown[] = [
      0, -1, -120, 301, 3600, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "120", null, true,
    ];
    for (const ttlSeconds of badTtls) {
      const result = store.issue(issueInput({ ttlSeconds } as unknown as Partial<IssueCompanionActionCapabilityInput>));
      expectFail(result, "CAPABILITY_INVALID");
    }
    expect(countRows(db, "sf_companion_action_capabilities")).toBe(0);
    expect(countRows(db, "sf_companion_action_capability_audit")).toBe(0);
  });

  it("I4: closed action whitelist; missing owner, wrong owner, model/bot/companion actors are rejected", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    expect(COMPANION_ACTION_CAPABILITIES).toEqual([
      "self_revision.propose_approve", "self_revision.reject", "self_revision.activate",
      "self_revision.rollback", "proposal.confirm", "proposal.dismiss",
    ]);
    expect(COMPANION_ACTION_TARGET_KINDS).toEqual(["companion_message", "self_revision", "proposal"]);

    const badActions: unknown[] = [
      "tool.execute", "permission.grant", "policy.allow", "grant.issue", "*",
      "SELF_REVISION.ACTIVATE", "self_revision.activate ", "", undefined, 7,
    ];
    for (const action of badActions) {
      expectFail(
        store.issue(issueInput({ action } as unknown as Partial<IssueCompanionActionCapabilityInput>)),
        "CAPABILITY_INVALID",
      );
    }

    const badActors: Array<{ actor: unknown; code: string }> = [
      { actor: undefined, code: "CAPABILITY_INVALID" },
      { actor: "owner", code: "CAPABILITY_INVALID" },
      { actor: { kind: "owner" }, code: "CAPABILITY_INVALID" },
      { actor: { kind: "owner", ownerId: "intruder" }, code: "CAPABILITY_FORBIDDEN" },
      { actor: { kind: "owner", ownerId: " owner " }, code: "CAPABILITY_INVALID" },
      { actor: { kind: "owner", ownerId: `${OWNER}\u0000` }, code: "CAPABILITY_INVALID" },
      { actor: { kind: "owner", ownerId: OWNER, extra: true }, code: "CAPABILITY_INVALID" },
      { actor: { kind: "companion_model", ownerId: OWNER }, code: "CAPABILITY_FORBIDDEN" },
      { actor: { kind: "companion_model", id: "self_1" }, code: "CAPABILITY_FORBIDDEN" },
      { actor: { kind: "model", ownerId: OWNER }, code: "CAPABILITY_FORBIDDEN" },
      { actor: { kind: "bot", ownerId: OWNER }, code: "CAPABILITY_FORBIDDEN" },
    ];
    for (const { actor, code } of badActors) {
      expectFail(
        store.issue(issueInput({ actor } as unknown as Partial<IssueCompanionActionCapabilityInput>)),
        code,
      );
    }
    expect(countRows(db, "sf_companion_action_capabilities")).toBe(0);
    expect(countRows(db, "sf_companion_action_capability_audit")).toBe(0);
  });

  it("I5: rejects empty/oversized/whitespace/control-character target fields and unknown target kinds", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const longId = "a".repeat(COMPANION_ACTION_LIMITS.maxTargetIdLength + 1);
    const longRevision = "r".repeat(COMPANION_ACTION_LIMITS.maxRevisionLength + 1);
    const longBubble = "b".repeat(COMPANION_ACTION_LIMITS.maxBubbleIdLength + 1);
    const longNonce = "n".repeat(COMPANION_ACTION_LIMITS.maxNonceLength + 1);
    const badTargets: unknown[] = [
      undefined, null, "self_1", {},
      { kind: "tool", id: "self_1", revision: 1 },
      { kind: "self_revision", id: "", revision: 1 },
      { kind: "self_revision", id: " self_1", revision: 1 },
      { kind: "self_revision", id: "self 1", revision: 1 },
      { kind: "self_revision", id: "self_1\u0000", revision: 1 },
      { kind: "self_revision", id: longId, revision: 1 },
      { kind: "self_revision", id: "self_1", revision: 0 },
      { kind: "self_revision", id: "self_1", revision: -1 },
      { kind: "self_revision", id: "self_1", revision: 1.5 },
      { kind: "self_revision", id: "self_1", revision: "" },
      { kind: "self_revision", id: "self_1", revision: " rev " },
      { kind: "self_revision", id: "self_1", revision: "rev\u0007" },
      { kind: "self_revision", id: "self_1", revision: longRevision },
      { kind: "self_revision", id: "self_1", revision: 1, bubbleId: "" },
      { kind: "self_revision", id: "self_1", revision: 1, bubbleId: "bub\u0000" },
      { kind: "self_revision", id: "self_1", revision: 1, bubbleId: longBubble },
      { kind: "self_revision", id: "self_1", revision: 1, extra: "no" },
    ];
    for (const target of badTargets) {
      expectFail(
        store.issue(issueInput({ target } as unknown as Partial<IssueCompanionActionCapabilityInput>)),
        "CAPABILITY_INVALID",
      );
    }
    for (const nonce of ["", "n\u0000", longNonce, " n_1 "]) {
      expectFail(
        store.issue(issueInput({ nonce } as unknown as Partial<IssueCompanionActionCapabilityInput>)),
        "CAPABILITY_INVALID",
      );
    }
    expect(countRows(db, "sf_companion_action_capabilities")).toBe(0);

    const valid = issueOk(store, {
      action: "proposal.confirm",
      target: { kind: "proposal", id: "prop_1", revision: "rev-A" },
      nonce: null,
    });
    expect(store.get(valid.capabilityId)).toMatchObject({
      action: "proposal.confirm",
      target: { kind: "proposal", id: "prop_1", revision: "rev-A", bubbleId: null },
      nonce: null,
    });
  });

  it("I6: generates unique 256-bit tokens; no plaintext token appears anywhere in SQLite", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const tokens: string[] = [];
    const hashes: string[] = [];
    for (let i = 0; i < 32; i += 1) {
      const issued = issueOk(store, { target: { kind: "self_revision", id: `self_${i}`, revision: i + 1 } });
      tokens.push(issued.token);
      hashes.push(companionActionTokenHash(issued.token));
    }
    expect(new Set(tokens).size).toBe(32);
    expect(new Set(hashes).size).toBe(32);
    let allWellFormed = true;
    for (const token of tokens) {
      if (!token.startsWith("cac1_") || !/^[A-Za-z0-9_-]{43}$/.test(token.slice(5))) allWellFormed = false;
    }
    expect(allWellFormed).toBe(true);
    const dump = JSON.stringify(db.prepare("SELECT * FROM sf_companion_action_capabilities").all());
    expect(tokens.some((token) => dump.includes(token))).toBe(false);
    expect(hashes.some((hash) => dump.includes(hash))).toBe(true);
  });
});

describe("consume: atomic single-use and exact binding", () => {
  it("C1: success marks consumed/allowed once; a simulated handler runs once; replay is ALREADY_USED", () => {
    const db = memoryDb();
    const clock = makeClock("2026-12-21T03:00:00.000Z");
    const store = openStore(db, OWNER, clock);
    const issued = issueOk(store);
    let handlerCalls = 0;
    const first = store.consume(issued.token, consumeRequest());
    if (first.ok) handlerCalls += 1;
    expect(first.ok).toBe(true);
    expect(first.effects).toEqual([]);
    if (first.ok) {
      expect(first.data).toMatchObject({
        id: issued.capabilityId, status: "consumed", version: 2,
        consumedAt: "2026-12-21T03:00:00.000Z", consumedOutcome: "allowed",
        revokedAt: null, revokeReason: null,
      });
      expectSafeView(first.data, [issued.token], [companionActionTokenHash(issued.token)]);
    }
    const row = rawCap(db, issued.capabilityId);
    expect(row.consumed_at).toBe("2026-12-21T03:00:00.000Z");
    expect(row.consumed_outcome).toBe("allowed");
    expect(Number(row.version)).toBe(2);

    const replay = store.consume(issued.token, consumeRequest());
    if (replay.ok) handlerCalls += 1;
    expectFail(replay, "CAPABILITY_ALREADY_USED");
    expect(handlerCalls).toBe(1);
    const after = rawCap(db, issued.capabilityId);
    expect(after.consumed_at).toBe("2026-12-21T03:00:00.000Z");
    expect(Number(after.version)).toBe(2);
    const auditEvents = store.listAudit(issued.capabilityId).map((event) => event.event);
    expect(auditEvents).toEqual(["issued", "consumed"]);
  });

  it("C2: wrong action is rejected without consuming; the same token then works for the bound action", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const issued = issueOk(store);
    let handlerCalls = 0;
    const wrong = store.consume(issued.token, consumeRequest({ action: "self_revision.reject" }));
    if (wrong.ok) handlerCalls += 1;
    expectFail(wrong, "CAPABILITY_ACTION_MISMATCH");
    expect(handlerCalls).toBe(0);
    expectPristine(rawCap(db, issued.capabilityId));
    const right = store.consume(issued.token, consumeRequest());
    if (right.ok) handlerCalls += 1;
    expect(right.ok).toBe(true);
    expect(handlerCalls).toBe(1);
  });

  it("C3: wrong target kind or id is rejected without consuming", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const issued = issueOk(store);
    let handlerCalls = 0;
    for (const target of [
      { kind: "self_revision" as const, id: "self_other" },
      { kind: "proposal" as const, id: "self_1" },
      { kind: "companion_message" as const, id: "self_1" },
    ]) {
      const result = store.consume(issued.token, consumeRequest({ target }));
      if (result.ok) handlerCalls += 1;
      expectFail(result, "CAPABILITY_TARGET_MISMATCH");
      if (!result.ok) expect(result.detail).toMatchObject({ field: "target" });
    }
    expect(handlerCalls).toBe(0);
    expectPristine(rawCap(db, issued.capabilityId));
    const right = store.consume(issued.token, consumeRequest());
    if (right.ok) handlerCalls += 1;
    expect(right.ok).toBe(true);
    expect(handlerCalls).toBe(1);
  });

  it("C4: wrong target revision is rejected; numeric and string revisions are bound type-exactly", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const numeric = issueOk(store);
    let handlerCalls = 0;
    for (const targetRevision of [2, "1"]) {
      const result = store.consume(numeric.token, consumeRequest({ targetRevision }));
      if (result.ok) handlerCalls += 1;
      expectFail(result, "CAPABILITY_TARGET_MISMATCH");
      if (!result.ok) expect(result.detail).toMatchObject({ field: "targetRevision" });
    }
    expect(handlerCalls).toBe(0);
    expectPristine(rawCap(db, numeric.capabilityId));
    const numericOk = store.consume(numeric.token, consumeRequest({ targetRevision: 1 }));
    if (numericOk.ok) handlerCalls += 1;
    expect(numericOk.ok).toBe(true);

    const stringy = issueOk(store, {
      action: "proposal.confirm",
      target: { kind: "proposal", id: "prop_9", revision: "1", bubbleId: null },
    });
    const mismatch = store.consume(stringy.token, consumeRequest({
      action: "proposal.confirm", target: { kind: "proposal", id: "prop_9" }, targetRevision: 1, bubbleId: null,
    }));
    if (mismatch.ok) handlerCalls += 1;
    expectFail(mismatch, "CAPABILITY_TARGET_MISMATCH");
    expectPristine(rawCap(db, stringy.capabilityId));
    const stringOk = store.consume(stringy.token, consumeRequest({
      action: "proposal.confirm", target: { kind: "proposal", id: "prop_9" }, targetRevision: "1", bubbleId: null,
    }));
    if (stringOk.ok) handlerCalls += 1;
    expect(stringOk.ok).toBe(true);
    expect(handlerCalls).toBe(2);
  });

  it("C5: bubbleId is bound; missing, extra or different bubble is rejected without consuming", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const withBubble = issueOk(store);
    let handlerCalls = 0;
    const wrongRequests: ConsumeCompanionActionCapabilityRequest[] = [
      consumeRequest({ bubbleId: undefined }),
      consumeRequest({ bubbleId: null }),
      consumeRequest({ bubbleId: "bub_2" }),
    ];
    for (const request of wrongRequests) {
      const result = store.consume(withBubble.token, request);
      if (result.ok) handlerCalls += 1;
      expectFail(result, "CAPABILITY_TARGET_MISMATCH");
      if (!result.ok) expect(result.detail).toMatchObject({ field: "bubbleId" });
    }
    expect(handlerCalls).toBe(0);
    expectPristine(rawCap(db, withBubble.capabilityId));
    const okWith = store.consume(withBubble.token, consumeRequest());
    if (okWith.ok) handlerCalls += 1;
    expect(okWith.ok).toBe(true);

    const noBubble = issueOk(store, { target: { kind: "proposal", id: "prop_nb", revision: 3, bubbleId: null } });
    const extra = store.consume(noBubble.token, consumeRequest({
      action: "self_revision.activate", target: { kind: "proposal", id: "prop_nb" }, targetRevision: 3, bubbleId: "bub_x",
    }));
    if (extra.ok) handlerCalls += 1;
    expectFail(extra, "CAPABILITY_TARGET_MISMATCH");
    expectPristine(rawCap(db, noBubble.capabilityId));
    const okWithout = store.consume(noBubble.token, consumeRequest({
      target: { kind: "proposal", id: "prop_nb" }, targetRevision: 3, bubbleId: null,
    }));
    if (okWithout.ok) handlerCalls += 1;
    expect(okWithout.ok).toBe(true);
    expect(handlerCalls).toBe(2);
  });

  it("C6: a token issued for owner A cannot be consumed or read by a store bound to owner B", () => {
    const dir = tempDir();
    const { db } = openControl(dir);
    const clock = makeClock();
    const storeA = openStore(db, "owner_a", clock);
    const storeB = openStore(db, "owner_b", clock);
    const issued = issueOk(storeA, { actor: { kind: "owner", ownerId: "owner_a" } });
    expect(storeB.get(issued.capabilityId)).toBeNull();
    expect(storeB.list()).toHaveLength(0);
    let handlerCalls = 0;
    const wrongOwner = storeB.consume(issued.token, consumeRequest());
    if (wrongOwner.ok) handlerCalls += 1;
    expectFail(wrongOwner, "CAPABILITY_FORBIDDEN");
    expect(handlerCalls).toBe(0);
    expectPristine(rawCap(db, issued.capabilityId));
    const rightOwner = storeA.consume(issued.token, consumeRequest());
    if (rightOwner.ok) handlerCalls += 1;
    expect(rightOwner.ok).toBe(true);
    expect(handlerCalls).toBe(1);
  });

  it("C7: unknown, malformed, empty, oversized or whitespace/control-laden tokens are rejected; valid token survives", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const issued = issueOk(store);
    const unknown = `cac1_${"A".repeat(43)}`;
    expect(unknown === issued.token).toBe(false);
    let handlerCalls = 0;
    const badTokens: Array<{ token: unknown; code: string }> = [
      { token: unknown, code: "CAPABILITY_NOT_FOUND" },
      { token: "not-a-real-token", code: "CAPABILITY_NOT_FOUND" },
      { token: "", code: "CAPABILITY_INVALID" },
      { token: null, code: "CAPABILITY_INVALID" },
      { token: 123, code: "CAPABILITY_INVALID" },
      { token: `${issued.token} `, code: "CAPABILITY_INVALID" },
      { token: `${issued.token}\u0000`, code: "CAPABILITY_INVALID" },
      { token: "x".repeat(COMPANION_ACTION_LIMITS.maxTokenLength + 1), code: "CAPABILITY_INVALID" },
      { token: issued.token.slice(0, -1) + "!", code: "CAPABILITY_NOT_FOUND" },
    ];
    for (const { token, code } of badTokens) {
      const result = store.consume(token as string, consumeRequest());
      if (result.ok) handlerCalls += 1;
      expectFail(result, code);
    }
    expect(handlerCalls).toBe(0);
    expectPristine(rawCap(db, issued.capabilityId));
    const ok = store.consume(issued.token, consumeRequest());
    if (ok.ok) handlerCalls += 1;
    expect(ok.ok).toBe(true);
    expect(handlerCalls).toBe(1);
  });

  it("C8: expiry is enforced at the exact deadline using an injected now; expired attempts do not consume", () => {
    const db = memoryDb();
    const clock = makeClock("2026-12-21T04:00:00.000Z");
    const store = openStore(db, OWNER, clock);
    const short = issueOk(store, { ttlSeconds: 60 });
    let handlerCalls = 0;
    const atDeadline = store.consume(short.token, consumeRequest({ now: "2026-12-21T04:01:00.000Z" }));
    if (atDeadline.ok) handlerCalls += 1;
    expectFail(atDeadline, "CAPABILITY_EXPIRED");
    expect(store.get(short.capabilityId)?.status).toBe("active");
    expectPristine(rawCap(db, short.capabilityId));

    clock.advanceSeconds(60);
    expect(store.get(short.capabilityId)?.status).toBe("expired");
    const afterExpiry = store.consume(short.token, consumeRequest());
    if (afterExpiry.ok) handlerCalls += 1;
    expectFail(afterExpiry, "CAPABILITY_EXPIRED");
    expect(handlerCalls).toBe(0);
    expectPristine(rawCap(db, short.capabilityId));

    const stillValid = issueOk(store, { ttlSeconds: 60, target: { kind: "proposal", id: "prop_ok", revision: 5 } });
    const beforeDeadline = store.consume(stillValid.token, consumeRequest({
      action: "self_revision.activate", target: { kind: "proposal", id: "prop_ok" }, targetRevision: 5,
      bubbleId: null, now: "2026-12-21T04:01:59.999Z",
    }));
    if (beforeDeadline.ok) handlerCalls += 1;
    expect(beforeDeadline.ok).toBe(true);
    expect(handlerCalls).toBe(1);
  });

  it("C9: malformed consume requests are rejected with no state change; a valid retry still succeeds", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const issued = issueOk(store);
    const badRequests: unknown[] = [
      undefined, null, "request",
      {},
      { ...consumeRequest(), action: "tool.execute" },
      { ...consumeRequest(), action: undefined },
      { ...consumeRequest(), target: { kind: "self_revision", id: "self_1", revision: 1 } },
      { ...consumeRequest(), target: { kind: "self_revision" } },
      { ...consumeRequest(), targetRevision: undefined },
      { ...consumeRequest(), targetRevision: 0 },
      { ...consumeRequest(), now: "not-a-time" },
      { ...consumeRequest(), now: "2026-12-21T00:00:00.000Z\u0000" },
      { ...consumeRequest(), extra: true },
    ];
    for (const request of badRequests) {
      expectFail(
        store.consume(issued.token, request as ConsumeCompanionActionCapabilityRequest),
        "CAPABILITY_INVALID",
      );
    }
    expectPristine(rawCap(db, issued.capabilityId));
    const ok = store.consume(issued.token, consumeRequest());
    expect(ok.ok).toBe(true);
  });
});

describe("revoke, revokeAll and validation", () => {
  it("R1: revoke marks revokedAt/reason, bumps version, blocks consume, and rejects a second revoke", () => {
    const db = memoryDb();
    const clock = makeClock("2026-12-21T05:00:00.000Z");
    const store = openStore(db, OWNER, clock);
    const issued = issueOk(store);
    let handlerCalls = 0;
    const revoked = store.revoke(issued.capabilityId, ownerActor, "user_cancelled");
    expect(revoked.ok).toBe(true);
    expect(revoked.effects).toEqual([]);
    if (revoked.ok) {
      expect(revoked.data).toMatchObject({
        status: "revoked", version: 2, revokedAt: "2026-12-21T05:00:00.000Z",
        revokeReason: "user_cancelled", consumedAt: null, consumedOutcome: null,
      });
    }
    const consume = store.consume(issued.token, consumeRequest());
    if (consume.ok) handlerCalls += 1;
    expectFail(consume, "CAPABILITY_REVOKED");
    expect(handlerCalls).toBe(0);
    const row = rawCap(db, issued.capabilityId);
    expect(row.consumed_at).toBeNull();
    expect(row.revoked_at).toBe("2026-12-21T05:00:00.000Z");
    expect(Number(row.version)).toBe(2);
    expectFail(store.revoke(issued.capabilityId, ownerActor, "again"), "CAPABILITY_REVOKED");
    expect(store.listAudit(issued.capabilityId).map((event) => event.event)).toEqual(["issued", "revoked"]);
  });

  it("R2: wrong actor / non-owner actor / unknown id cannot revoke; the token still works for its owner", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const issued = issueOk(store);
    expectFail(store.revoke(issued.capabilityId, { kind: "owner", ownerId: "intruder" }), "CAPABILITY_FORBIDDEN");
    expectFail(
      store.revoke(issued.capabilityId, { kind: "companion_model", ownerId: OWNER } as unknown as CompanionActionTrustedOwner),
      "CAPABILITY_FORBIDDEN",
    );
    expectFail(store.revoke("cac_missing", ownerActor), "CAPABILITY_NOT_FOUND");
    expectPristine(rawCap(db, issued.capabilityId));
    expect(store.consume(issued.token, consumeRequest()).ok).toBe(true);
  });

  it("R3: revokeAllForOwner revokes only that owner's outstanding tokens, is idempotent, and respects actor binding", () => {
    const dir = tempDir();
    const { db } = openControl(dir);
    const clock = makeClock();
    const ownerA = { kind: "owner", ownerId: "owner_a" } as const;
    const ownerB = { kind: "owner", ownerId: "owner_b" } as const;
    const storeA = openStore(db, "owner_a", clock);
    const storeB = openStore(db, "owner_b", clock);
    const a1 = issueOk(storeA, { actor: ownerA });
    const a2 = issueOk(storeA, { actor: ownerA });
    const a3 = issueOk(storeA, { actor: ownerA });
    const b1 = issueOk(storeB, { actor: ownerB });
    const b2 = issueOk(storeB, { actor: ownerB });
    expect(storeA.consume(a1.token, consumeRequest()).ok).toBe(true);

    const wrongActor = storeB.revokeAllForOwner(ownerA);
    expectFail(wrongActor, "CAPABILITY_FORBIDDEN");
    expect(storeB.list().map((view) => view.status)).toEqual(["active", "active"]);

    const revoked = storeA.revokeAllForOwner(ownerA, "owner_logout");
    expect(revoked.ok).toBe(true);
    if (revoked.ok) {
      expect(revoked.data.revokedCount).toBe(2);
      expect([...revoked.data.revokedIds].sort()).toEqual([a2.capabilityId, a3.capabilityId].sort());
    }
    expect(storeA.get(a1.capabilityId)?.status).toBe("consumed");
    expect(storeA.get(a2.capabilityId)).toMatchObject({ status: "revoked", revokeReason: "owner_logout", version: 2 });
    expect(storeA.get(a3.capabilityId)).toMatchObject({ status: "revoked", revokeReason: "owner_logout", version: 2 });
    const again = storeA.revokeAllForOwner(ownerA);
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.data.revokedCount).toBe(0);

    expect(storeB.list().map((view) => view.status)).toEqual(["active", "active"]);
    expect(storeB.consume(b1.token, consumeRequest()).ok).toBe(true);
    expect(storeB.consume(b2.token, consumeRequest()).ok).toBe(true);
  });

  it("R4: consumed tokens cannot be revoked; invalid revoke reasons are rejected without state change", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    const used = issueOk(store);
    expect(store.consume(used.token, consumeRequest()).ok).toBe(true);
    expectFail(store.revoke(used.capabilityId, ownerActor), "CAPABILITY_ALREADY_USED");
    expect(rawCap(db, used.capabilityId).revoked_at).toBeNull();

    const fresh = issueOk(store);
    expectFail(store.revoke(fresh.capabilityId, ownerActor, "bad\u0000reason"), "CAPABILITY_INVALID");
    expectFail(store.revoke(fresh.capabilityId, ownerActor, "r".repeat(COMPANION_ACTION_LIMITS.maxRevokeReasonLength + 1)), "CAPABILITY_INVALID");
    expectFail(store.revoke(fresh.capabilityId, ownerActor, ""), "CAPABILITY_INVALID");
    expectPristine(rawCap(db, fresh.capabilityId));
    const defaultReason = store.revoke(fresh.capabilityId, ownerActor);
    expect(defaultReason.ok).toBe(true);
    if (defaultReason.ok) expect(defaultReason.data.revokeReason).toBe("owner_revoked");
  });
});

describe("DB backstops, durability and concurrency", () => {
  it("D1: DB CHECKs, triggers and UNIQUE reject forged rows, rewritten bindings, bad transitions and deletes", () => {
    const db = memoryDb();
    const store = openStore(db, OWNER, makeClock());
    issueOk(store);
    expect(() => insertRawCapability(db)).not.toThrow();
    expect(() => insertRawCapability(db)).toThrow(); // duplicate UNIQUE token_hash
    expect(() => insertRawCapability(db, { tokenHash: "b".repeat(64), action: "tool.execute" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "c".repeat(64), action: "permission.grant" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "d".repeat(64), ttlSeconds: 0 })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "e".repeat(64), ttlSeconds: 301, expiresAt: "2026-12-21T00:05:01.000Z" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "f".repeat(64), ttlSeconds: 1.5 })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "1".repeat(64), issuedByKind: "companion_model" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "2".repeat(64), issuedById: "intruder" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "abc" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "Z".repeat(64) })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "3".repeat(64), targetKind: "tool" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "4".repeat(64), targetRevision: "1" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "5".repeat(64), createdAt: "yesterday", expiresAt: "today" })).toThrow();
    expect(() => insertRawCapability(db, { tokenHash: "6".repeat(64), expiresAt: "2026-12-21T00:00:11.000Z" })).toThrow();
    // A valid custom row to exercise UPDATE guards.
    const rawId = insertRawCapability(db, { tokenHash: "7".repeat(64) });
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET action='tool.execute' WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET token_hash=? WHERE id=?").run("8".repeat(64), rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET target_id='prop_2' WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET owner_id='intruder' WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET consumed_at='2026-12-21T00:00:01.000Z' WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET consumed_outcome='allowed' WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET revoked_at='2026-12-21T00:00:01.000Z' WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET version=5 WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("DELETE FROM sf_companion_action_capabilities WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET consumed_at='2026-12-21T00:00:01.000Z', consumed_outcome='allowed', version=2 WHERE id=?").run(rawId)).not.toThrow();
    expect(() => db.prepare("DELETE FROM sf_companion_action_capabilities WHERE id=?").run(rawId)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_action_capabilities SET consumed_at='2026-12-21T00:00:02.000Z' WHERE id=?").run(rawId)).toThrow();
    // Audit is append-only and FK-bound to a capability.
    const auditSeq = Number(db.prepare("SELECT seq FROM sf_companion_action_capability_audit ORDER BY seq LIMIT 1").get()?.seq ?? 0);
    expect(auditSeq).toBeGreaterThan(0);
    expect(() => db.prepare("UPDATE sf_companion_action_capability_audit SET event='revoked' WHERE seq=?").run(auditSeq)).toThrow();
    expect(() => db.prepare("DELETE FROM sf_companion_action_capability_audit WHERE seq=?").run(auditSeq)).toThrow();
    expect(() => db.prepare(
      "INSERT INTO sf_companion_action_capability_audit(capability_id,owner_id,action,event,at) VALUES ('missing',?,?,?,?)",
    ).run(OWNER, "proposal.confirm", "issued", "2026-12-21T00:00:00.000Z")).toThrow();
    // Direct insert of consumed/revoked start state is rejected.
    const directSql = `INSERT INTO sf_companion_action_capabilities(
       id, owner_id, action, target_kind, target_id, target_revision, bubble_id,
       issued_by_kind, issued_by_id, nonce, token_hash, ttl_seconds, created_at, expires_at,
       consumed_at, consumed_outcome, revoked_at, revoke_reason, version
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
    expect(() => db.prepare(directSql).run(
      "cap_born_consumed", OWNER, "proposal.confirm", "proposal", "prop_1", "n:1", null,
      "owner", OWNER, null, "9".repeat(64), 10, "2026-12-21T00:00:00.000Z", "2026-12-21T00:00:10.000Z",
      "2026-12-21T00:00:01.000Z", "allowed", null, null, 1,
    )).toThrow();
  });

  it("P1: reopening SQLite from disk preserves capability state; unconsumed tokens consume once and replays stay rejected", () => {
    const dir = tempDir();
    const clock = makeClock("2026-12-21T06:00:00.000Z");
    const first = openControl(dir);
    const store1 = openStore(first.db, OWNER, clock);
    const cap1 = issueOk(store1);
    const cap2 = issueOk(store1, { target: { kind: "proposal", id: "prop_2", revision: "v2", bubbleId: null } });
    first.close();

    const second = openControl(dir);
    const store2 = openStore(second.db, OWNER, clock);
    expect(store2.get(cap1.capabilityId)?.status).toBe("active");
    expect(store2.consume(cap1.token, consumeRequest()).ok).toBe(true);
    second.close();

    const third = openControl(dir);
    const store3 = openStore(third.db, OWNER, clock);
    expectFail(store3.consume(cap1.token, consumeRequest()), "CAPABILITY_ALREADY_USED");
    expect(store3.get(cap1.capabilityId)).toMatchObject({ status: "consumed", version: 2 });
    const cap2Request = consumeRequest({
      action: "self_revision.activate", target: { kind: "proposal", id: "prop_2" }, targetRevision: "v2", bubbleId: null,
    });
    expect(store3.consume(cap2.token, cap2Request).ok).toBe(true);
    expect(Number(third.db.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version=26").get()?.n)).toBe(1);
    expect(countRows(third.db, "sf_companion_action_capabilities")).toBe(2);
  });

  it("P2: two real SQLite connections racing consume on one token produce exactly one success", async () => {
    const dir = tempDir();
    const clock = makeClock("2026-12-21T07:00:00.000Z");
    const a = openControl(dir);
    const b = openControl(dir);
    const storeA = openStore(a.db, OWNER, clock);
    const storeB = openStore(b.db, OWNER, clock);
    const issued = issueOk(storeA);
    let handlerCalls = 0;
    const [r1, r2] = await Promise.all([
      Promise.resolve().then(() => {
        const result = storeA.consume(issued.token, consumeRequest());
        if (result.ok) handlerCalls += 1;
        return result;
      }),
      Promise.resolve().then(() => {
        const result = storeB.consume(issued.token, consumeRequest());
        if (result.ok) handlerCalls += 1;
        return result;
      }),
    ]);
    expect([r1.ok, r2.ok].filter(Boolean).length).toBe(1);
    expect(handlerCalls).toBe(1);
    const loser = r1.ok ? r2 : r1;
    expectFail(loser, "CAPABILITY_ALREADY_USED");
    const row = rawCap(a.db, issued.capabilityId);
    expect(row.consumed_at).toBe("2026-12-21T07:00:00.000Z");
    expect(row.consumed_outcome).toBe("allowed");
    expect(Number(row.version)).toBe(2);
    const timeouts = [r1, r2].filter((result) => !result.ok && result.code === "CAPABILITY_STORAGE_FAILED").length;
    expect(timeouts).toBe(0);
  });
});

describe("secrecy, audit and safe listing", () => {
  it("A1: issue/consume/revoke/revokeAll never log, never leak tokens in errors or DB, and audit is append-only", () => {
    const db = memoryDb();
    const clock = makeClock();
    const store = openStore(db, OWNER, clock);
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "debug"),
    ];
    try {
      const cap1 = issueOk(store);
      const cap2 = issueOk(store);
      const cap3 = issueOk(store);
      const failures: Array<DomainResult<unknown>> = [];
      failures.push(store.consume(cap1.token, consumeRequest({ action: "proposal.dismiss" })));
      failures.push(store.consume("cac1_" + "B".repeat(43), consumeRequest()));
      failures.push(store.consume(cap2.token, consumeRequest({ targetRevision: 999 })));
      failures.push(store.revoke(cap2.capabilityId, { kind: "owner", ownerId: "intruder" }));
      const ok = store.consume(cap1.token, consumeRequest());
      expect(ok.ok).toBe(true);
      expect(store.revoke(cap3.capabilityId, ownerActor, "cleanup").ok).toBe(true);
      failures.push(store.consume(cap3.token, consumeRequest()));
      failures.push(store.consume(cap1.token, consumeRequest()));
      const revokedAll = store.revokeAllForOwner(ownerActor);
      expect(revokedAll.ok).toBe(true);
      const tokens = [cap1.token, cap2.token, cap3.token];
      const hashes = tokens.map(companionActionTokenHash);
      const failDump = JSON.stringify(failures);
      expect(tokens.some((token) => failDump.includes(token))).toBe(false);
      expect(hashes.some((hash) => failDump.includes(hash))).toBe(false);
      let consoleReceivedToken = false;
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          const text = call.map((value) => String(value)).join(" ");
          if (tokens.some((token) => text.includes(token)) || hashes.some((hash) => text.includes(hash))) {
            consoleReceivedToken = true;
          }
        }
      }
      expect(consoleReceivedToken).toBe(false);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const capDump = JSON.stringify(db.prepare("SELECT * FROM sf_companion_action_capabilities").all());
    const auditDump = JSON.stringify(db.prepare("SELECT * FROM sf_companion_action_capability_audit").all());
    expect(capDump.includes("cac1_")).toBe(false);
    expect(auditDump.includes("cac1_")).toBe(false);
    expect(auditDump.includes("token_hash")).toBe(false);
    const audit = store.listAudit();
    expect(JSON.stringify(audit).includes("token")).toBe(false);
    const eventsByCap = new Map<string, string[]>();
    for (const entry of audit) {
      const list = eventsByCap.get(entry.capabilityId) ?? [];
      list.push(entry.event);
      eventsByCap.set(entry.capabilityId, list);
    }
    expect([...eventsByCap.values()].map((events) => events.length).reduce((a, b) => a + b, 0)).toBe(audit.length);
    expect(audit.filter((entry) => entry.ownerId !== OWNER)).toHaveLength(0);
    expect(countRows(db, "sf_companion_action_capabilities")).toBe(3);
  });

  it("L1: get/inspect/list never expose token or hash; list filters active/consumed/revoked/expired and validates inputs", () => {
    const db = memoryDb();
    const clock = makeClock("2026-12-21T08:00:00.000Z");
    const store = openStore(db, OWNER, clock);
    const capConsumed = issueOk(store, { ttlSeconds: 120, target: { kind: "self_revision", id: "self_A", revision: 1, bubbleId: null } });
    const capRevoked = issueOk(store, { ttlSeconds: 120, target: { kind: "proposal", id: "prop_B", revision: 2, bubbleId: null } });
    const capExpired = issueOk(store, { ttlSeconds: 30, target: { kind: "proposal", id: "prop_C", revision: 3, bubbleId: null } });
    const capActive = issueOk(store, { ttlSeconds: 300, target: { kind: "companion_message", id: "msg_D", revision: "rev-4", bubbleId: "b4" } });
    expect(store.consume(capConsumed.token, consumeRequest({
      action: "self_revision.activate", target: { kind: "self_revision", id: "self_A" }, targetRevision: 1, bubbleId: null,
    })).ok).toBe(true);
    expect(store.revoke(capRevoked.capabilityId, ownerActor).ok).toBe(true);
    clock.advanceSeconds(31);
    const all = store.list();
    expect(all).toHaveLength(4);
    const byId = new Map(all.map((view) => [view.id, view]));
    expect(byId.get(capConsumed.capabilityId)?.status).toBe("consumed");
    expect(byId.get(capRevoked.capabilityId)?.status).toBe("revoked");
    expect(byId.get(capExpired.capabilityId)?.status).toBe("expired");
    expect(byId.get(capActive.capabilityId)?.status).toBe("active");
    expect(store.list({ status: "consumed" }).map((view) => view.id)).toEqual([capConsumed.capabilityId]);
    expect(store.list({ status: "revoked" }).map((view) => view.id)).toEqual([capRevoked.capabilityId]);
    expect(store.list({ status: "expired" }).map((view) => view.id)).toEqual([capExpired.capabilityId]);
    expect(store.list({ status: "active" }).map((view) => view.id)).toEqual([capActive.capabilityId]);
    expect(store.list({ limit: 2, offset: 1 })).toHaveLength(2);
    expect(store.list({ limit: 2, offset: 10 })).toHaveLength(0);
    expect(() => store.list({ status: "bogus" as never })).toThrow(CompanionActionCapabilityError);
    try {
      store.list({ limit: 0 });
      throw new Error("expected invalid list limit");
    } catch (error) {
      expect(error).toBeInstanceOf(CompanionActionCapabilityError);
      expect((error as CompanionActionCapabilityError).code).toBe("CAPABILITY_INVALID");
    }
    const tokens = [capConsumed.token, capRevoked.token, capExpired.token, capActive.token];
    const hashes = tokens.map(companionActionTokenHash);
    for (const cap of [capConsumed, capRevoked, capExpired, capActive]) {
      expectSafeView(store.get(cap.capabilityId), tokens, hashes);
      expectSafeView(store.inspect(cap.capabilityId), tokens, hashes);
    }
    expect(store.get("cac_missing")).toBeNull();
    expect(store.inspect("bad id")).toBeNull();
    expect(all.length).toBe(4);
    expect(JSON.stringify(all).includes("token")).toBe(false);
    expect(store.listAudit().length).toBe(6);
    expect(store.listAudit(capConsumed.capabilityId).map((event) => event.event)).toEqual(["issued", "consumed"]);
  });
});
