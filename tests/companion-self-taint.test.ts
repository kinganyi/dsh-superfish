/**
 * Companion SelfRevision source taint (control v37) — forget must not resurrect a tainted
 * self revision through active context, approval, activation or rollback. Real temp SQLite
 * control DBs only; no model, network or production data.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_SAFE_FALLBACK_PERSONA,
  CompanionSelfError,
  type CompanionSelfContent,
  type CompanionSelfRevision,
  type CompanionSelfSourceRef,
} from "../src/domain/companion-self.ts";
import type { DomainResult } from "../src/domain/types.ts";
import {
  CONTEXT_V2_SAFE_FALLBACK_VERSION,
  buildCompanionContextV2Request,
  resolveContextV2Self,
  type CompanionContextV2Options,
} from "../src/app/companion-context-adapter.ts";
import { createCharEstimateCounter, type ContextTokenBudget } from "../src/app/companion-context.ts";
import { recordSource } from "../src/app/companion-evidence.ts";
import type { CompanionInquiry } from "../src/app/companion-inquiry.ts";
import { CompanionForgetService } from "../src/app/companion-forget-service.ts";
import { CompanionSelfService } from "../src/app/companion-self-service.ts";
import { CompanionActionCapabilityStore } from "../src/storage/companion-action-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = "owner";
const owner = { kind: "owner", id: OWNER } as const;
const T0 = "2026-12-22T18:00:00.000Z";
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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-self-taint-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function content(label: string): CompanionSelfContent {
  return {
    expression: `表达[${label}]：先给结论，再补一句依据。`,
    personality: `性格[${label}]：沉静、直接、不虚构经历。`,
    workPrinciples: `原则[${label}]：先核实再陈述，不确定就说明。`,
    relationshipBoundaries: `边界[${label}]：尊重主人的决定、隐私与节奏。`,
  };
}

function ok<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function fail(result: DomainResult<unknown>, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly self: CompanionSelfStore;
  readonly companion: CompanionStore;
}

function openEnv(): Env {
  const dir = tempDir();
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const self = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER, now: () => T0 });
  const companion = new CompanionStore(storage.controlDb);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  return { dir, storage, db: storage.controlDb, self, companion };
}

function head(env: Env): number {
  return env.self.list({ limit: 500 }).reduce((max, row) => Math.max(max, row.revision), 0);
}

function activeRevision(
  env: Env,
  label: string,
  sourceRefs: readonly CompanionSelfSourceRef[] = [],
): CompanionSelfRevision {
  const active = env.self.getActive();
  return ok(env.self.createOwnerRevision({
    actor: owner,
    expectedHeadRevision: head(env),
    expectedActiveRevisionId: active ? active.id : null,
    content: content(label),
    sourceRefs,
  }));
}

function draftRevision(env: Env, label: string, sourceRefs: readonly CompanionSelfSourceRef[] = []): CompanionSelfRevision {
  return ok(env.self.createOwnerRevision({
    actor: owner,
    expectedHeadRevision: head(env),
    activate: false,
    content: content(label),
    sourceRefs,
  }));
}

function proposal(env: Env, label: string, sourceRefs: readonly CompanionSelfSourceRef[] = []): CompanionSelfRevision {
  return ok(env.self.proposeCompanionRevision({
    actor: { kind: "companion_model", id: env.self.getIdentity().id },
    expectedHeadRevision: head(env),
    content: content(label),
    sourceRefs,
  }));
}

function taintedId(env: Env, recordId: string): void {
  ok(env.self.taintByRecord(recordId, { now: T0 }));
}

describe("migration 0037 — Companion self source taints", () => {
  it("MT1: fresh control DB reaches v37 with the additive taint table, PK/FK cascade, record index and append-only guards", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[36]!.name).toBe("0037_v52_companion_self_taints.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[36]!.version).toBe(37);
    expect(control[37]!.version).toBe(38);
    expect(control[37]!.version).toBe(38);
    expect(control.length + loadMigrations("memory").length + loadMigrations("corpus").length).toBe(ALL_MIGRATION_COUNT);
    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    const cols = db.prepare("PRAGMA table_info(sf_companion_self_source_taints)").all()
      .map((row) => String(row.name));
    expect(cols).toEqual(["revision_id", "record_id", "tainted_at", "reason"]);
    const pk = db.prepare("PRAGMA table_info(sf_companion_self_source_taints)").all()
      .find((row) => String(row.name) === "revision_id");
    expect(Number(pk?.pk)).toBe(1);
    const fk = db.prepare("PRAGMA foreign_key_list(sf_companion_self_source_taints)").all()
      .find((row) => String(row.from) === "revision_id");
    expect(String(fk?.table)).toBe("sf_companion_self_revisions");
    expect(String(fk?.on_delete).toUpperCase()).toBe("CASCADE");
    const indexes = db.prepare("PRAGMA index_list(sf_companion_self_source_taints)").all()
      .map((row) => String(row.name));
    expect(indexes).toContain("idx_sf_companion_self_source_taints_record");
    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sf_companion_self_source_taints'",
    ).all().map((row) => String(row.name));
    expect(triggers).toEqual(expect.arrayContaining([
      "trg_sf_companion_self_source_taints_no_update",
      "trg_sf_companion_self_source_taints_no_delete",
    ]));
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints").get()?.n).toBe(0);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("MT2: a real v36 control DB upgrades to v37 with exactly one additive migration and keeps existing rows", () => {
    const file = join(tempDir(), "control.sqlite");
    const raw = openSqlite(file);
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 36)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.exec("CREATE TABLE before_v37_probe (x INTEGER); INSERT INTO before_v37_probe(x) VALUES (7);");
    raw.close();
    const db = openSqlite(file);
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(36), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("SELECT x FROM before_v37_probe").get()?.x).toBe(7);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_companion_self_source_taints'").get()?.name)
      .toBe("sf_companion_self_source_taints");
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=37").get())
      .toEqual({ name: all[36]!.name, checksum: all[36]!.checksum });
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("CompanionSelfStore.taintByRecord — conservative record-source taint", () => {
  it("TS1: taints every matching revision across active/retired/draft/proposed/rejected/withdrawn and returns ids only", () => {
    const env = openEnv();
    const target = "cr_target_statuses_1001";
    const refs = [{ kind: "record", id: target }];
    const active1 = activeRevision(env, "active1", refs);
    const active2 = activeRevision(env, "active2", refs);
    const draft = draftRevision(env, "draft", refs);
    const proposed = proposal(env, "proposed", refs);
    const rejected = proposal(env, "rejected", refs);
    expect(ok(env.self.reviewProposal({
      actor: owner, revisionId: rejected.id, decision: "reject", expectedVersion: rejected.version,
      expectedActiveRevisionId: active2.id,
    })).status).toBe("rejected");
    const withdrawn = proposal(env, "withdrawn", refs);
    expect(ok(env.self.withdrawProposal({
      actor: { kind: "companion_model", id: env.self.getIdentity().id },
      revisionId: withdrawn.id, expectedVersion: withdrawn.version,
    })).status).toBe("withdrawn");
    const report = ok(env.self.taintByRecord(target, { now: T0 }));
    const expected = [active1.id, active2.id, draft.id, proposed.id, rejected.id, withdrawn.id].sort();
    expect([...report.taintedRevisionIds].sort()).toEqual(expected);
    expect([...report.newlyTaintedRevisionIds].sort()).toEqual(expected);
    expect(report.recordId).toBe(target);
    expect(JSON.stringify(report)).not.toContain("表达[");
    for (const id of expected) expect(env.self.isTainted(id)).toBe(true);
    expect(env.self.listTainted().length).toBe(6);
  });

  it("TS2: unrelated ids (prefix, suffix, other record) are never tainted; exact id equality only", () => {
    const env = openEnv();
    const target = "cr_target_exact_1002";
    const near = activeRevision(env, "near", [{ kind: "record", id: `${target}_suffix` }]);
    const other = activeRevision(env, "other", [{ kind: "record", id: "cr_other_1002" }]);
    expect(ok(env.self.taintByRecord(target, { now: T0 })).taintedRevisionIds).toEqual([]);
    expect(env.self.isTainted(near.id)).toBe(false);
    expect(env.self.isTainted(other.id)).toBe(false);
    expect(env.self.listTainted()).toEqual([]);
  });

  it("TS3: taintByRecord is idempotent — a second call inserts no duplicate and reports no newly tainted id", () => {
    const env = openEnv();
    const target = "cr_target_idem_1003";
    const rev = activeRevision(env, "idem", [{ kind: "record", id: target }]);
    const first = ok(env.self.taintByRecord(target, { now: T0 }));
    expect(first.newlyTaintedRevisionIds).toEqual([rev.id]);
    const second = ok(env.self.taintByRecord(target, { now: "2026-12-22T19:00:00.000Z" }));
    expect(second.taintedRevisionIds).toEqual([rev.id]);
    expect(second.newlyTaintedRevisionIds).toEqual([]);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints").get()?.n)).toBe(1);
    expect(env.self.listTainted()[0]!.taintedAt).toBe(T0);
  });

  it("TS4: taintByRecord validates recordId/options/now and invalid calls write nothing", () => {
    const env = openEnv();
    fail(env.self.taintByRecord("", { now: T0 }), "SELF_INVALID");
    fail(env.self.taintByRecord("has space", { now: T0 }), "SELF_INVALID");
    fail(env.self.taintByRecord("cr_ok_1004", { now: "not-a-time" }), "SELF_INVALID");
    fail(env.self.taintByRecord("cr_ok_1004", { now: T0, extra: true } as never), "SELF_INVALID");
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints").get()?.n)).toBe(0);
  });

  it("TS5: listTainted exposes only id/time/reason fields, is ordered by revision, and supports a record filter", () => {
    const env = openEnv();
    const first = activeRevision(env, "first", [{ kind: "record", id: "cr_1005_a" }]);
    const second = activeRevision(env, "second", [{ kind: "record", id: "cr_1005_b" }]);
    ok(env.self.taintByRecord("cr_1005_a", { now: T0 }));
    ok(env.self.taintByRecord("cr_1005_b", { now: T0 }));
    const all = env.self.listTainted();
    expect(all.map((row) => row.revisionId)).toEqual([first.id, second.id]);
    expect(all[0]).toEqual({ revisionId: first.id, recordId: "cr_1005_a", taintedAt: T0, reason: "source_record_forgotten" });
    expect(env.self.listTainted("cr_1005_b").map((row) => row.revisionId)).toEqual([second.id]);
    expect(env.self.listTainted("cr_none_1005")).toEqual([]);
  });

  it("TS6: taint persists across a fresh CompanionSelfStore instance (rows are durable, not in-memory)", () => {
    const env = openEnv();
    const rev = activeRevision(env, "persist", [{ kind: "record", id: "cr_1006" }]);
    taintedId(env, "cr_1006");
    const reopened = new CompanionSelfStore(env.storage.controlDb, { ownerId: OWNER });
    expect(reopened.isTainted(rev.id)).toBe(true);
    expect(reopened.listTainted().map((row) => row.revisionId)).toEqual([rev.id]);
  });
});

describe("context-facing self selection", () => {
  it("TS7: a tainted active is still visible via getActive/effectiveFallback, but getActiveForContext is null and effectiveForContext is the safe fallback", () => {
    const env = openEnv();
    const rev = activeRevision(env, "secret-tainted", [{ kind: "record", id: "cr_1007" }]);
    taintedId(env, "cr_1007");
    expect(env.self.getActive()?.id).toBe(rev.id);
    expect(env.self.effectiveFallback().source).toBe("active");
    expect(env.self.getActiveForContext()).toBeNull();
    const effective = env.self.effectiveForContext();
    expect(effective.source).toBe("safe_fallback");
    expect(effective.revision).toBeNull();
    expect(effective.content).toEqual(COMPANION_SAFE_FALLBACK_PERSONA);
    expect(JSON.stringify(effective)).not.toContain("secret-tainted");
  });

  it("TS8: an untainted active is unchanged for getActiveForContext/effectiveForContext", () => {
    const env = openEnv();
    const rev = activeRevision(env, "clean");
    expect(env.self.getActiveForContext()?.id).toBe(rev.id);
    expect(env.self.effectiveForContext().source).toBe("active");
    expect(env.self.effectiveForContext().activeRevisionId).toBe(rev.id);
  });

  it("TS9: resolveContextV2Self falls to neutral-safe fallback for a tainted active (never returns the tainted revision)", () => {
    const env = openEnv();
    const rev = activeRevision(env, "tainted-v2", [{ kind: "record", id: "cr_1009" }]);
    expect(resolveContextV2Self({ selfStore: env.self }).source).toBe("active");
    taintedId(env, "cr_1009");
    const resolved = resolveContextV2Self({ selfStore: env.self });
    expect(resolved.source).toBe("safe_fallback");
    if (resolved.source === "safe_fallback") expect(resolved.version).toBe(CONTEXT_V2_SAFE_FALLBACK_VERSION);
    expect(JSON.stringify(resolved)).not.toContain(rev.id);
  });

  it("TS10: buildCompanionContextV2Request stops injecting a tainted active's text and uses the fallback instead", () => {
    const env = openEnv();
    const secret = "TAINTED-SELF-EXPRESSION-1010";
    const rev = ok(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null,
      content: { ...content("x"), expression: secret },
      sourceRefs: [{ kind: "record", id: "cr_1010" }],
    }));
    const counter = createCharEstimateCounter();
    const budget: ContextTokenBudget = {
      contextWindowSource: "self-taint-test", inputWindowTokens: 80_000,
      outputReserveTokens: 8_000, safetyMarginTokens: 2_000, toolSchemaReserveTokens: 4_000,
      ...counter,
    };
    const profile = env.companion.profile();
    const inquiry = {
      engine: {} as never, llm: {} as never, agents: null, agentDefaultModel: null,
      modelRef: profile.modelRef, allowContext: profile.allowContext,
      identity: { id: profile.id, createdAt: profile.createdAt },
      history: [], includeLocalHistory: false,
      currentRecord: () => null, records: [], text: "当前问题", signal: new AbortController().signal,
    } as CompanionInquiry;
    const options: CompanionContextV2Options = { selfStore: env.self, tokenBudget: budget };
    const before = buildCompanionContextV2Request(inquiry, options);
    expect(before.system).toContain(secret);
    taintedId(env, "cr_1010");
    const after = buildCompanionContextV2Request(inquiry, options);
    expect(after.system).not.toContain(secret);
    expect(after.system).toContain(COMPANION_SAFE_FALLBACK_PERSONA.expression);
    expect(after.assembled.manifest.stable.self.source).toBe("safe_fallback");
    void rev;
  });
});

describe("activation, approval and rollback must not resurrect tainted revisions", () => {
  it("TS11: reviewProposal(approve) on a tainted proposed revision returns SELF_TAINTED and leaves it proposed", () => {
    const env = openEnv();
    const p = proposal(env, "approve-me", [{ kind: "record", id: "cr_1011" }]);
    taintedId(env, "cr_1011");
    fail(env.self.reviewProposal({
      actor: owner, revisionId: p.id, decision: "approve", expectedVersion: p.version,
      expectedActiveRevisionId: null,
    }), "SELF_TAINTED");
    expect(env.self.getRevision(p.id)?.status).toBe("proposed");
    expect(env.self.getActive()).toBeNull();
  });

  it("TS12: activate on a tainted owner draft returns SELF_TAINTED and the draft is not activated", () => {
    const env = openEnv();
    const d = draftRevision(env, "activate-me", [{ kind: "record", id: "cr_1012" }]);
    taintedId(env, "cr_1012");
    fail(env.self.activate({
      actor: owner, revisionId: d.id, expectedVersion: d.version, expectedActiveRevisionId: null,
    }), "SELF_TAINTED");
    expect(env.self.getRevision(d.id)?.status).toBe("draft");
    expect(env.self.getActive()).toBeNull();
  });

  it("TS13: rejecting a tainted proposal stays allowed (safe terminal state, no activation)", () => {
    const env = openEnv();
    const p = proposal(env, "reject-me", [{ kind: "record", id: "cr_1013" }]);
    taintedId(env, "cr_1013");
    const out = ok(env.self.reviewProposal({
      actor: owner, revisionId: p.id, decision: "reject", expectedVersion: p.version,
      expectedActiveRevisionId: null,
    }));
    expect(out.status).toBe("rejected");
  });

  it("TS14: rollback to a directly tainted retired target returns SELF_TAINTED and leaves the active revision unchanged", () => {
    const env = openEnv();
    const first = activeRevision(env, "roll-target", [{ kind: "record", id: "cr_1014" }]);
    const second = activeRevision(env, "current", []);
    taintedId(env, "cr_1014");
    fail(env.self.rollback({
      actor: owner, targetRevisionId: first.id, expectedHeadRevision: 2, expectedActiveRevisionId: second.id,
    }), "SELF_TAINTED");
    expect(env.self.getActive()?.id).toBe(second.id);
    expect(env.self.list().some((row) => row.rollbackOfRevisionId === first.id)).toBe(false);
  });

  it("TS15: rollback lineage is conservative — a clean target with a tainted parentRevisionId ancestor is rejected", () => {
    const env = openEnv();
    const first = activeRevision(env, "root", [{ kind: "record", id: "cr_1015" }]);
    const second = activeRevision(env, "retire-target", []);
    const third = activeRevision(env, "current", []);
    taintedId(env, "cr_1015");
    expect(env.self.isTainted(second.id)).toBe(false);
    expect(env.self.hasTaintedLineage(second.id)).toBe(true);
    fail(env.self.rollback({
      actor: owner, targetRevisionId: second.id, expectedHeadRevision: 3, expectedActiveRevisionId: third.id,
    }), "SELF_TAINTED");
    expect(env.self.getActive()?.id).toBe(third.id);
    expect(env.self.isTainted(first.id)).toBe(true);
  });

  it("TS16: rollbackOfRevisionId chain is checked transitively even when the target itself is not directly tainted", () => {
    const env = openEnv();
    const first = activeRevision(env, "first");
    const second = activeRevision(env, "second");
    const rolled = ok(env.self.rollback({
      actor: owner, targetRevisionId: first.id, expectedHeadRevision: 2, expectedActiveRevisionId: second.id,
    }));
    expect(rolled.rollbackOfRevisionId).toBe(first.id);
    // Give this rollback chain a taint only on its rollbackOf ancestor (fresh row after the rollback).
    env.db.prepare(
      "INSERT INTO sf_companion_self_source_taints(revision_id, record_id, tainted_at, reason) VALUES (?,?,?,?)",
    ).run(first.id, "cr_1016", T0, "source_record_forgotten");
    expect(env.self.isTainted(rolled.id)).toBe(false);
    expect(env.self.hasTaintedLineage(rolled.id)).toBe(true);
    const fourth = activeRevision(env, "fourth");
    expect(fourth.id.length).toBeGreaterThan(0);
    fail(env.self.rollback({
      actor: owner, targetRevisionId: rolled.id, expectedHeadRevision: head(env), expectedActiveRevisionId: fourth.id,
    }), "SELF_TAINTED");
  });

  it("TS17: a clean rollback is still allowed and creates a new active revision (control)", () => {
    const env = openEnv();
    const first = activeRevision(env, "clean-one");
    const second = activeRevision(env, "clean-two");
    const restored = ok(env.self.rollback({
      actor: owner, targetRevisionId: first.id, expectedHeadRevision: 2, expectedActiveRevisionId: second.id,
    }));
    expect(restored.status).toBe("active");
    expect(restored.rollbackOfRevisionId).toBe(first.id);
    expect(env.self.getActive()?.id).toBe(restored.id);
  });

  it("TS18: after a taint, creating or proposing a revision with sourceRefs pointing at the forgotten record is SELF_TAINTED", () => {
    const env = openEnv();
    const rev = activeRevision(env, "before", [{ kind: "record", id: "cr_1018" }]);
    taintedId(env, "cr_1018");
    const before = env.self.list().length;
    fail(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: head(env), expectedActiveRevisionId: rev.id,
      content: content("after"), sourceRefs: [{ kind: "record", id: "cr_1018" }],
    }), "SELF_TAINTED");
    fail(env.self.proposeCompanionRevision({
      actor: { kind: "companion_model", id: env.self.getIdentity().id },
      expectedHeadRevision: head(env), content: content("after-proposal"),
      sourceRefs: [{ kind: "record", id: "cr_1018" }],
    }), "SELF_TAINTED");
    expect(env.self.list().length).toBe(before);
  });

  it("TS19: a fresh clean owner revision can replace a tainted active and restores context; old taint stays", () => {
    const env = openEnv();
    const old = activeRevision(env, "tainted-old", [{ kind: "record", id: "cr_1019" }]);
    taintedId(env, "cr_1019");
    expect(env.self.getActiveForContext()).toBeNull();
    const clean = ok(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: head(env), expectedActiveRevisionId: old.id, content: content("clean-new"),
    }));
    expect(env.self.getActive()?.id).toBe(clean.id);
    expect(env.self.getActiveForContext()?.id).toBe(clean.id);
    expect(env.self.effectiveForContext().source).toBe("active");
    expect(env.self.isTainted(old.id)).toBe(true);
  });

  it("TS20: CompanionSelfService.snapshot sees taintedRevisionIds while the stored status is NOT rewritten and activeRevision stays", () => {
    const env = openEnv();
    const rev = activeRevision(env, "snap", [{ kind: "record", id: "cr_1020" }]);
    taintedId(env, "cr_1020");
    const actionStore = new CompanionActionCapabilityStore(env.db, { ownerId: OWNER });
    const service = new CompanionSelfService({ selfStore: env.self, actionStore, ownerId: OWNER });
    const snap = service.snapshot();
    expect(snap.taintedRevisionIds).toEqual([rev.id]);
    expect(snap.activeRevisionId).toBe(rev.id);
    expect(snap.revisions.find((row) => row.id === rev.id)?.status).toBe("active");
    const views = env.self.listWithTaint();
    expect(views.find((row) => row.id === rev.id)?.tainted).toBe(true);
  });
});

describe("taint table storage guards", () => {
  it("TS21: taint rows are append-only — UPDATE and ordinary DELETE are rejected", () => {
    const env = openEnv();
    const rev = activeRevision(env, "guard", [{ kind: "record", id: "cr_1021" }]);
    taintedId(env, "cr_1021");
    expect(() => env.db.prepare("UPDATE sf_companion_self_source_taints SET reason='tampered' WHERE revision_id=?").run(rev.id))
      .toThrow(/append-only/i);
    expect(() => env.db.prepare("DELETE FROM sf_companion_self_source_taints WHERE revision_id=?").run(rev.id))
      .toThrow(/append-only/i);
    expect(env.self.isTainted(rev.id)).toBe(true);
    expect(env.self.listTainted()[0]!.reason).toBe("source_record_forgotten");
  });

  it("TS22: ON DELETE CASCADE removes taints with a revision when the revision delete guard is removed (FK live)", () => {
    const env = openEnv();
    const rev = activeRevision(env, "cascade", [{ kind: "record", id: "cr_1022" }]);
    taintedId(env, "cr_1022");
    env.db.exec("DROP TRIGGER trg_sf_companion_self_no_delete;");
    env.db.prepare("DELETE FROM sf_companion_self_revisions WHERE id=?").run(rev.id);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints WHERE revision_id=?").get(rev.id)?.n)).toBe(0);
    expect(env.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("TS23: DB trigger backs the service guard — raw UPDATE of a tainted draft to active is rejected", () => {
    const env = openEnv();
    const draft = draftRevision(env, "dbguard", [{ kind: "record", id: "cr_1023" }]);
    taintedId(env, "cr_1023");
    expect(() => env.db.prepare(
      "UPDATE sf_companion_self_revisions SET status='active', approved_by='owner', reviewed_by='owner', "
      + "reviewed_at=?, activated_at=?, updated_at=?, version=version+1 WHERE id=?",
    ).run(T0, T0, T0, draft.id)).toThrow(/tainted self revision cannot become active/i);
    expect(env.self.getRevision(draft.id)?.status).toBe("draft");
  });

  it("TS24: taint storage never contains self text and a report carries ids only", () => {
    const env = openEnv();
    const secret = "SELF-TAINT-SECRET-1024";
    const rev = ok(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null,
      content: { ...content("z"), expression: secret }, sourceRefs: [{ kind: "record", id: "cr_1024" }],
    }));
    const report = ok(env.self.taintByRecord("cr_1024", { now: T0 }));
    const rows = env.db.prepare("SELECT * FROM sf_companion_self_source_taints").all();
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).toBe(JSON.stringify({
      recordId: "cr_1024", taintedRevisionIds: [rev.id], newlyTaintedRevisionIds: [rev.id],
    }));
  });
});

describe("CompanionForgetService — selfRevisionStore wiring", () => {
  interface ForgetEnv extends Env { readonly forget: CompanionForgetService }
  function openForgetEnv(): ForgetEnv {
    const env = openEnv();
    const forget = new CompanionForgetService({ recordStore: env.companion, selfRevisionStore: env.self });
    return { ...env, forget };
  }
  function record(env: Env, text = "TAINT-FORGET-TARGET 正文"): string {
    return env.companion.saveRecord({ kind: "memory", text }).id;
  }

  it("TF1: forgetRecord taints every revision whose sourceRefs holds the record and reports taintedSelfRevisionIds; context then falls back", () => {
    const env = openForgetEnv();
    const recordId = record(env);
    const rev = ok(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null,
      content: content("forget-link"), sourceRefs: [{ kind: "record", id: recordId }],
    }));
    const report = ok(env.forget.forgetRecord(recordId));
    expect(report.deleted).toBe(true);
    expect(report.taintedSelfRevisionIds).toEqual([rev.id]);
    expect(env.self.isTainted(rev.id)).toBe(true);
    expect(env.self.getActiveForContext()).toBeNull();
    expect(env.companion.getRecord(recordId)).toBeNull();
    expect(report.warnings).toContain("DEPENDENCY_STORE_NOT_CONFIGURED");
  });

  it("TF2: no selfRevisionStore injected — record still deletes, taintedSelfRevisionIds is empty and the dependency warning is present", () => {
    const env = openEnv();
    const recordId = record(env);
    const svc = new CompanionForgetService({ recordStore: env.companion });
    const r = ok(svc.forgetRecord(recordId));
    expect(r.deleted).toBe(true);
    expect(r.taintedSelfRevisionIds).toEqual([]);
    expect(r.warnings).toContain("DEPENDENCY_STORE_NOT_CONFIGURED");
  });

  it("TF3: a throwing selfRevisionStore becomes FORGET_SELF_REVISION_FAILED at stage self_revision_taint and the record is kept", () => {
    const env = openEnv();
    const recordId = record(env);
    const fake = {
      getIdentity: () => env.self.getIdentity(),
      taintByRecord: () => { throw new Error("self taint secret detail"); },
    };
    const svc = new CompanionForgetService({ recordStore: env.companion, selfRevisionStore: fake });
    const failed = svc.forgetRecord(recordId);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe("FORGET_SELF_REVISION_FAILED");
      const detail = failed.detail as { stage?: string; causeCode?: string };
      expect(detail.stage).toBe("self_revision_taint");
      expect(detail.causeCode).toBe("STORE_THREW");
      expect(failed.message).not.toContain("secret");
    }
    expect(env.companion.getRecord(recordId)).not.toBeNull();
  });

  it("TF4: shared-DB atomicity — a record-delete failure rolls the taint back, then a retry taints exactly once", () => {
    const env = openForgetEnv();
    const recordId = record(env);
    const rev = ok(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null,
      content: content("atomic"), sourceRefs: [{ kind: "record", id: recordId }],
    }));
    env.db.exec(`CREATE TRIGGER trg_test_block_self_taint_delete BEFORE DELETE ON sf_companion_records `
      + `WHEN OLD.id='${recordId}' BEGIN SELECT RAISE(ABORT, 'blocked'); END;`);
    const failed = env.forget.forgetRecord(recordId);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe("FORGET_RECORD_DELETE_FAILED");
    expect(env.self.isTainted(rev.id)).toBe(false);
    expect(env.self.listTainted()).toEqual([]);
    env.db.exec("DROP TRIGGER trg_test_block_self_taint_delete;");
    const retry = ok(env.forget.forgetRecord(recordId));
    expect(retry.taintedSelfRevisionIds).toEqual([rev.id]);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints").get()?.n)).toBe(1);
  });

  it("TF5: forget reports only ids; no self expression or record text leaks through the report JSON", () => {
    const env = openForgetEnv();
    const recordId = record(env, "TF5-LEAK-RECORD-TEXT");
    const secret = "TF5-LEAK-SELF-EXPRESSION";
    const rev = ok(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null,
      content: { ...content("leak"), expression: secret }, sourceRefs: [{ kind: "record", id: recordId }],
    }));
    const report = ok(env.forget.forgetRecord(recordId));
    expect(report.taintedSelfRevisionIds).toEqual([rev.id]);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("TF5-LEAK-RECORD-TEXT");
  });

  it("TF6: a repeated forget returns FORGET_NOT_FOUND and does not duplicate the taint", () => {
    const env = openForgetEnv();
    const recordId = record(env);
    const rev = ok(env.self.createOwnerRevision({
      actor: owner, expectedHeadRevision: 0, expectedActiveRevisionId: null,
      content: content("repeat"), sourceRefs: [{ kind: "record", id: recordId }],
    }));
    expect(ok(env.forget.forgetRecord(recordId)).taintedSelfRevisionIds).toEqual([rev.id]);
    const again = env.forget.forgetRecord(recordId);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("FORGET_NOT_FOUND");
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints").get()?.n)).toBe(1);
  });
});
