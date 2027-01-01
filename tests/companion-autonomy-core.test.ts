/**
 * P5-A-0 companion autonomy shadow-proposal slice — core deterministic tests.
 *
 * Real in-memory SQLite (control migration 0045 / v60), a fake clock, and an injected
 * deterministic fake planner only. No model provider, no network, no production path and no
 * execution: the suite asserts that the whole slice is proposal/inbox-only.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS,
  COMPANION_AUTONOMY_LIMITS,
  buildCompanionAutonomyCandidateKey,
  classifyCompanionAutonomyOriginal,
  companionAutonomyDayKey,
  evaluateCompanionAutonomyActionGate,
  isCompanionAutonomyQuietTime,
  type CompanionAutonomyContract,
} from "../src/domain/companion-autonomy.ts";
import { CompanionAutonomyStore } from "../src/storage/companion-autonomy-store.ts";
import { CompanionAutonomyPulseScheduler } from "../src/app/companion-autonomy-pulse-scheduler.ts";
import {
  decideCompanionAutonomyProposalState,
  validateCompanionAutonomyPlanOutput,
  type CompanionAutonomyPlanInput,
  type CompanionAutonomyPlannerPort,
} from "../src/app/companion-autonomy-planner.ts";
import { parseCompanionV2ConfigText } from "../src/host/companion-v2-config.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));

const T0 = Date.parse("2026-12-23T02:00:00.000Z"); // 10:00 Asia/Shanghai
const HOUR = 60 * 60 * 1000;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  ensureMigrations(db, "control");
  return db;
}

let eventCounter = 0;
function insertEvent(db: SqlDatabase, type: string): number {
  eventCounter += 1;
  const r = db.prepare(`
    INSERT INTO sf_events (event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject)
    VALUES (?, ?, ?, '{}', NULL, ?, 'sfevt@1', ?, ?, ?, ?, ?)
  `).run(
    `evt_autonomy_test_${eventCounter}`, "2026-12-23T02:00:00.000Z", type,
    JSON.stringify([{ kind: "test", id: "autonomy-test" }]),
    JSON.stringify({ trace_id: "autonomy-test-trace" }),
    "0".repeat(64), "a".repeat(64),
    JSON.stringify({ kind: "host", id: "test" }), JSON.stringify({ kind: "test", id: "autonomy-test" }),
  );
  return Number(r.lastInsertRowid);
}

function allCounts(db: SqlDatabase): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of ["sf_autonomy_contracts", "sf_autonomy_state", "sf_autonomy_candidates", "sf_autonomy_proposals", "sf_autonomy_audit"]) {
    out[t] = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
  }
  return out;
}

function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ownerId: "owner",
    projectId: "proj_autonomy_test",
    allowedActions: ["wake_session"],
    allowedCapabilityIds: [],
    allowedTargets: ["session:test"],
    allowInScopeExtra: false,
    allowOriginalContinue: true,
    budget: { maxPlansPerDay: 12, maxPlansPerHour: 3 },
    quiet: { start: "00:00", end: "00:00", timezone: "Asia/Shanghai" },
    expiresAt: new Date(T0 + 24 * HOUR).toISOString(),
    ...overrides,
  };
}

function createContract(db: SqlDatabase, overrides: Record<string, unknown> = {}): { store: CompanionAutonomyStore; contract: CompanionAutonomyContract } {
  const store = new CompanionAutonomyStore(db);
  const r = store.createContract(draft(overrides), new Date(T0).toISOString());
  if (!r.ok) throw new Error(`contract create failed: ${r.code}`);
  return { store, contract: r.data };
}

function validPlan(input: CompanionAutonomyPlanInput, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "p5a.plan.v1",
    candidateId: input.candidateId,
    contractId: input.contractId,
    contractVersion: input.contractVersion,
    classification: "needs_owner",
    summary: "测试提案：等待主人看",
    evidenceRefs: [{ kind: "event", id: input.sourceRefs[0]?.id ?? "1", revision: 1 }],
    nextAction: { actionKind: "wake_session", targetId: input.allowedTargets[0] ?? "session:test" },
    expectedEvidence: null,
    estimatedCost: { modelCalls: 1, dispatches: 1, toolCalls: 0 },
    ...overrides,
  };
}

function fakePlanner(fn: (input: CompanionAutonomyPlanInput) => unknown | Promise<unknown>): { port: CompanionAutonomyPlannerPort; calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    port: { plan: async (input) => { calls.push(1); return await fn(input); } },
  };
}

function schedulerFor(store: CompanionAutonomyStore, planner: CompanionAutonomyPlannerPort | undefined, extra: Record<string, unknown> = {}): CompanionAutonomyPulseScheduler {
  return new CompanionAutonomyPulseScheduler({
    isEnabled: () => true,
    store,
    ...(planner ? { planner } : {}),
    ...extra,
  });
}

describe("P5-A-0 companion autonomy — config default-off, migration and zero side effects", () => {
  it("A01: autonomy config is absent->disabled (default off) and enabled only from literal true", () => {
    const base = {
      enabled: true,
      context: { inputWindowTokens: 4096, outputReserveTokens: 512, safetyMarginTokens: 128, toolSchemaReserveTokens: 256 },
    };
    const absent = parseCompanionV2ConfigText(JSON.stringify(base));
    expect(absent.enabled).toBe(true);
    if (absent.enabled) expect(absent.config.autonomy).toEqual({ enabled: false });
    const on = parseCompanionV2ConfigText(JSON.stringify({ ...base, autonomy: { enabled: true } }));
    expect(on.enabled && on.config.autonomy.enabled).toBe(true);
    for (const val of ["true", 1, null]) {
      expect(parseCompanionV2ConfigText(JSON.stringify({ ...base, autonomy: { enabled: val } })).enabled).toBe(false);
    }
  });

  it("A02: migration 0045 v60 creates five shadow tables and no run/budget-ledger table", () => {
    const db = freshDb();
    const version = ensureMigrations(db, "control").version;
    expect(version).toBe(CONTROL_MAX_VERSION);
    const tables = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_autonomy%' ORDER BY name",
    ).all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables).toEqual([
      "sf_autonomy_audit", "sf_autonomy_candidates", "sf_autonomy_contracts",
      "sf_autonomy_proposals", "sf_autonomy_state",
    ]);
    const noRun = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('sf_autonomy_runs','sf_autonomy_budget_ledger')").get() as { n: number };
    expect(Number(noRun.n)).toBe(0);
  });

  it("A03: disabled scheduler is a no-op: no read, no write, no planner call", async () => {
    const db = freshDb();
    const store = new CompanionAutonomyStore(db);
    const planner = fakePlanner(() => { throw new Error("must not be called"); });
    const s = new CompanionAutonomyPulseScheduler({ isEnabled: () => false, store, planner: planner.port });
    await expect(s.tick(T0)).resolves.toEqual({ skipped: "disabled" });
    expect(planner.calls).toHaveLength(0);
    expect(allCounts(db)).toEqual({
      sf_autonomy_contracts: 0, sf_autonomy_state: 0, sf_autonomy_candidates: 0,
      sf_autonomy_proposals: 0, sf_autonomy_audit: 0,
    });
  });

  it("A04: enabled + no contract -> no_contract; zero rows and zero planner calls", async () => {
    const db = freshDb();
    const store = new CompanionAutonomyStore(db);
    const planner = fakePlanner(() => validPlan({} as never));
    const s = schedulerFor(store, planner.port);
    await expect(s.tick(T0)).resolves.toEqual({ skipped: "no_contract" });
    expect(planner.calls).toHaveLength(0);
    expect(allCounts(db).sf_autonomy_candidates).toBe(0);
  });

  it("A05: active contract + no new sf_event -> no_new_fact, planner 0, no candidate", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    const planner = fakePlanner(() => validPlan({} as never));
    const s = schedulerFor(store, planner.port);
    await expect(s.tick(T0)).resolves.toEqual({ skipped: "no_new_fact" });
    expect(planner.calls).toHaveLength(0);
    expect(allCounts(db).sf_autonomy_candidates).toBe(0);
  });
});

describe("P5-A-0 PulseScheduler tick -> candidate", () => {
  it("A06: three in-scope events become exactly one candidate; cursor advances in the same tx", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    const e1 = insertEvent(db, "project.kr_delivery_submitted");
    const e2 = insertEvent(db, "project.kr_delivery_submitted");
    const e3 = insertEvent(db, "delegation.timeout");
    const planner = fakePlanner((input) => validPlan(input));
    const s = schedulerFor(store, planner.port);
    const r = await s.tick(T0);
    expect(r.skipped).toBe("candidate_created");
    expect(r.candidateId).toMatch(/^acc_/);
    const candidates = store.listCandidates();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.sourceSeqFrom).toBe(e1);
    expect(candidates[0]!.sourceSeqTo).toBe(e3);
    expect(candidates[0]!.state).toBe("proposed");
    expect(store.getState(store.listContracts()[0]!.contractId)!.lastEventSeq).toBe(e3);
    expect(planner.calls).toHaveLength(1);
    expect(e2).toBeGreaterThan(e1);
  });

  it("A07: repeated tick and a fresh scheduler over the same DB never re-create the candidate", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    insertEvent(db, "project.kr_delivery_submitted");
    const planner = fakePlanner((input) => validPlan(input));
    const s = schedulerFor(store, planner.port);
    expect((await s.tick(T0)).skipped).toBe("candidate_created");
    expect((await s.tick(T0)).skipped).toBe("no_new_fact");
    const fresh = schedulerFor(new CompanionAutonomyStore(db), planner.port);
    expect((await fresh.tick(T0)).skipped).toBe("no_new_fact");
    expect(store.listCandidates()).toHaveLength(1);
    expect(planner.calls).toHaveLength(1);
  });

  it("A08: out-of-scope events never trigger; a later in-scope event still does", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    insertEvent(db, "session.created");
    const planner = fakePlanner((input) => validPlan(input));
    const s = schedulerFor(store, planner.port);
    expect((await s.tick(T0)).skipped).toBe("no_new_fact");
    expect(store.listCandidates()).toHaveLength(0);
    expect(planner.calls).toHaveLength(0);
    insertEvent(db, "delegation.timeout");
    expect((await s.tick(T0)).skipped).toBe("candidate_created");
    expect(store.listCandidates()).toHaveLength(1);
  });

  it("A09: candidate_key is deterministic and duplicate candidate_key returns the original candidate", () => {
    const refs = [{ kind: "event", id: "7", revision: 1 }];
    const a = buildCompanionAutonomyCandidateKey({ contractId: "auc_x", contractVersion: 1, sourceSeqFrom: 1, sourceSeqTo: 3, sourceRefs: refs });
    const b = buildCompanionAutonomyCandidateKey({ contractId: "auc_x", contractVersion: 1, sourceSeqFrom: 1, sourceSeqTo: 3, sourceRefs: [...refs].reverse() });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);

    const db = freshDb();
    const { store, contract } = createContract(db);
    const first = store.createCandidateFromEvents({
      contractId: contract.contractId, contractVersion: 1, candidateKey: a,
      sourceSeqFrom: 1, sourceSeqTo: 3, cursorTo: 3, sourceRefs: refs, at: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + 300000).toISOString(),
    });
    const second = store.createCandidateFromEvents({
      contractId: contract.contractId, contractVersion: 1, candidateKey: a,
      sourceSeqFrom: 1, sourceSeqTo: 3, cursorTo: 3, sourceRefs: refs, at: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + 300000).toISOString(),
    });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.candidate.candidateId).toBe(first.candidate.candidateId);
    expect(store.listCandidates()).toHaveLength(1);
  });

  it("A10: one candidate per tick; maxPlansPerDay caps after exactly that many plans; 3rd tick is budget_empty", async () => {
    const db = freshDb();
    const { store } = createContract(db, { budget: { maxPlansPerDay: 2, maxPlansPerHour: 3 } });
    insertEvent(db, "project.kr_delivery_submitted");
    const planner = fakePlanner((input) => validPlan(input));
    const s = schedulerFor(store, planner.port);
    expect((await s.tick(T0)).skipped).toBe("candidate_created");
    expect(store.listCandidates()).toHaveLength(1);
    insertEvent(db, "delegation.timeout");
    expect((await s.tick(T0)).skipped).toBe("candidate_created");
    expect(store.listCandidates()).toHaveLength(2);
    insertEvent(db, "delegation.timeout");
    expect((await s.tick(T0)).skipped).toBe("budget_empty");
    expect(store.listCandidates()).toHaveLength(2);
    expect(planner.calls).toHaveLength(2);
  });

  it("A11: quiet window boundary is computed in the contract timezone (22:00-08:00 Asia/Shanghai)", () => {
    const quiet = { start: "22:00", end: "08:00", timezone: "Asia/Shanghai" };
    expect(isCompanionAutonomyQuietTime(quiet, Date.parse("2026-12-23T13:59:00Z"))).toBe(false); // 21:59 CST
    expect(isCompanionAutonomyQuietTime(quiet, Date.parse("2026-12-23T14:00:00Z"))).toBe(true);  // 22:00 CST
    expect(isCompanionAutonomyQuietTime(quiet, Date.parse("2026-12-23T23:59:00Z"))).toBe(true);  // 07:59 CST
    expect(isCompanionAutonomyQuietTime(quiet, Date.parse("2026-12-24T00:00:00Z"))).toBe(false); // 08:00 CST
    expect(isCompanionAutonomyQuietTime({ start: "00:00", end: "00:00", timezone: "Asia/Shanghai" }, T0)).toBe(false);
    expect(companionAutonomyDayKey(Date.parse("2026-12-23T23:30:00Z"), "Asia/Shanghai")).toBe("2026-12-24");
  });

  it("A12: quiet window integration — quiet tick is skipped with zero planner, boundary resumes", async () => {
    const db = freshDb();
    const { store } = createContract(db, { quiet: { start: "22:00", end: "08:00", timezone: "Asia/Shanghai" } });
    insertEvent(db, "project.kr_delivery_submitted");
    const planner = fakePlanner((input) => validPlan(input));
    const s = schedulerFor(store, planner.port);
    expect((await s.tick(Date.parse("2026-12-23T14:00:00Z"))).skipped).toBe("quiet"); // 22:00 CST
    expect(planner.calls).toHaveLength(0);
    expect(store.listCandidates()).toHaveLength(0);
    expect((await s.tick(Date.parse("2026-12-23T13:59:00Z"))).skipped).toBe("candidate_created"); // 21:59 CST
    expect(planner.calls).toHaveLength(1);
  });
});

describe("P5-A-0 plan schema, disposition and whitelist gates", () => {
  const expected = { candidateId: "acc_x", contractId: "auc_x", contractVersion: 1 };

  it("A13: strict p5a.plan.v1 rejects unknown fields and every malformed shape as PLAN_INVALID", () => {
    const base = {
      schema: "p5a.plan.v1", candidateId: "acc_x", contractId: "auc_x", contractVersion: 1,
      classification: "needs_owner", summary: "ok", evidenceRefs: [{ kind: "event", id: "1", revision: 1 }],
      nextAction: null, expectedEvidence: null, estimatedCost: null,
    };
    expect(validateCompanionAutonomyPlanOutput(base, expected).ok).toBe(true);
    const bad: unknown[] = [
      { ...base, extra: "x" },
      { ...base, classification: "do_anything" },
      { ...base, summary: "x".repeat(241) },
      { ...base, evidenceRefs: [] },
      { ...base, evidenceRefs: undefined },
      "not json",
      42,
      null,
      { ...base, classification: "no_action", nextAction: { actionKind: "wake_session", targetId: "x" } },
      { ...base, evidenceRefs: [{ kind: "event", id: "1", revision: 1, extra: true }] },
      { ...base, candidateId: "acc_other" },
      { ...base, contractVersion: 2 },
    ];
    for (const raw of bad) expect(validateCompanionAutonomyPlanOutput(raw, expected).ok).toBe(false);
    expect(validateCompanionAutonomyPlanOutput(base, expected).ok).toBe(true);
  });

  it("A14: malformed planner output discards the candidate, writes plan.rejected + candidate.discarded, 0 proposal, 1 plan used", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    insertEvent(db, "project.kr_delivery_submitted");
    const planner = fakePlanner((input) => ({ ...validPlan(input), extra: "nope" }));
    const s = schedulerFor(store, planner.port);
    const r = await s.tick(T0);
    expect(r.skipped).toBe("candidate_created");
    expect(r.reasonCode).toBe("PLAN_INVALID");
    expect(store.listProposals().total).toBe(0);
    expect(store.getCandidate(r.candidateId!)!.state).toBe("discarded");
    expect(store.getState(store.listContracts()[0]!.contractId)!.plansUsed).toBe(1);
    const events = store.listAudit().map((a) => a.eventType);
    expect(events).toContain("plan.rejected");
    expect(events).toContain("candidate.discarded");
    await s.tick(T0);
    expect(planner.calls).toHaveLength(1); // no retry
  });

  it("A15: planner throw is PLAN_INVALID with no retry; three consecutive PLAN_INVALID auto-pause the contract", async () => {
    const db = freshDb();
    const { store, contract } = createContract(db);
    const planner = fakePlanner(() => { throw new Error("boom"); });
    const s = schedulerFor(store, planner.port);
    for (let i = 0; i < 3; i += 1) {
      insertEvent(db, "delegation.timeout");
      const r = await s.tick(T0);
      expect(r.reasonCode).toMatch(/^PLAN_INVALID/);
    }
    expect(planner.calls).toHaveLength(3);
    expect(store.getContract(contract.contractId)!.state).toBe("paused");
    expect(store.getContract(contract.contractId)!.stopReason).toBe("CONSECUTIVE_FAILURES");
    insertEvent(db, "delegation.timeout");
    expect((await s.tick(T0)).skipped).toBe("stopped");
  });

  it("A16: no_action discards the candidate and creates no proposal", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    insertEvent(db, "project.kr_delivery_submitted");
    const planner = fakePlanner((input) => validPlan(input, { classification: "no_action", evidenceRefs: [], nextAction: null, summary: "无需动作" }));
    const s = schedulerFor(store, planner.port);
    const r = await s.tick(T0);
    expect(r.proposalState).toBe("discarded");
    expect(r.reasonCode).toBe("PLAN_NO_ACTION");
    expect(store.listProposals().total).toBe(0);
    expect(store.getCandidate(r.candidateId!)!.state).toBe("discarded");
  });

  it("A17: continue_original without host owner evidence is pending_owner (NOT_ORIGINAL), never auto_authorized", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    insertEvent(db, "project.kr_delivery_submitted");
    const planner = fakePlanner((input) => validPlan(input, { classification: "continue_original" }));
    const s = schedulerFor(store, planner.port);
    const r = await s.tick(T0);
    expect(r.proposalState).toBe("pending_owner");
    const p = store.listProposals().items[0]!;
    expect(p.state).toBe("pending_owner");
    expect(p.classification).toBe("continue_original");
    expect(classifyCompanionAutonomyOriginal(p.evidenceRefs, () => null)).toBe(false);
  });

  it("A18: continue_original with a matching owner-authored evidence reaches auto_authorized", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    insertEvent(db, "project.kr_delivery_submitted");
    const planner = fakePlanner((input) => validPlan(input, { classification: "continue_original" }));
    const lookup = (ref: { id: string; revision: number }) =>
      ({ ownerAuthored: true, terminal: false, revision: ref.revision });
    const s = schedulerFor(store, planner.port, { ownerEvidence: lookup });
    const r = await s.tick(T0);
    expect(r.proposalState).toBe("auto_authorized");
    expect(store.listProposals().items[0]!.state).toBe("auto_authorized");
  });

  it("A19: ADM-08 action whitelist: empty allowedActions denies; target only A denies B; unknown action denied", () => {
    const contract = { allowedActions: ["wake_session"], allowedTargets: ["session:a"] };
    expect(evaluateCompanionAutonomyActionGate(contract, { actionKind: "wake_session", targetId: "session:a" }).ok).toBe(true);
    expect(evaluateCompanionAutonomyActionGate(contract, { actionKind: "wake_session", targetId: "session:b" })).toEqual({ ok: false, code: "AUTONOMY_ACTION_DENIED" });
    expect(evaluateCompanionAutonomyActionGate(contract, { actionKind: "call_capability", targetId: "session:a" }).ok).toBe(false);
    expect(evaluateCompanionAutonomyActionGate({ allowedActions: [], allowedTargets: ["session:a"] }, { actionKind: "wake_session", targetId: "session:a" }).ok).toBe(false);
    expect(evaluateCompanionAutonomyActionGate(contract, null).ok).toBe(false);
    const plan = {
      schema: "p5a.plan.v1", candidateId: "acc_x", contractId: "auc_x", contractVersion: 1,
      classification: "continue_original" as const, summary: "x",
      evidenceRefs: [{ kind: "event", id: "1", revision: 1 }],
      nextAction: { actionKind: "wake_session" as const, targetId: "session:b" },
      expectedEvidence: null, estimatedCost: null,
    };
    expect(decideCompanionAutonomyProposalState(plan, contract, () => ({ ownerAuthored: true, terminal: false, revision: 1 }))).toBe("pending_owner");
  });

  it("A20: in_scope_extra defaults to pending_owner; only allowInScopeExtra:true + whitelist can auto_authorize", async () => {
    const plan = (input: CompanionAutonomyPlanInput) => validPlan(input, { classification: "in_scope_extra" });
    const db1 = freshDb();
    const c1 = createContract(db1);
    insertEvent(db1, "delegation.timeout");
    const r1 = await schedulerFor(c1.store, fakePlanner(plan).port).tick(T0);
    expect(r1.proposalState).toBe("pending_owner");

    const db2 = freshDb();
    const c2 = createContract(db2, { allowInScopeExtra: true });
    insertEvent(db2, "delegation.timeout");
    const r2 = await schedulerFor(c2.store, fakePlanner(plan).port).tick(T0);
    expect(r2.proposalState).toBe("auto_authorized");
  });

  it("A21: no extra capability is exposed: no run/grant rows appear after a full shadow tick", async () => {
    const db = freshDb();
    const { store } = createContract(db);
    insertEvent(db, "project.kr_delivery_submitted");
    await schedulerFor(store, fakePlanner((input) => validPlan(input)).port).tick(T0);
    expect(store.listProposals().total).toBe(1);
    // The P5-A-0 schema has no run/budget ledger and no grant record was created anywhere.
    const hasRun = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='sf_autonomy_runs'").get() as { n: number };
    expect(Number(hasRun.n)).toBe(0);
    const grants = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='sf_companion_capability_grants'").get() as { n: number };
    if (Number(grants.n) > 0) {
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_capability_grants").get() as { n: number }).n)).toBe(0);
    }
    expect(COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS).toContain("project.kr_delivery_submitted");
    expect(COMPANION_AUTONOMY_LIMITS.maxCandidatesPerTick).toBe(1);
  });
});
