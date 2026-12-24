import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inImmediateTx, openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { SessionLedgerStore, type PlacementTier } from "../src/storage/session-ledger-store";
import { OrchestrationKernelStore, type CreateRunInput } from "../src/storage/orchestration-kernel-store";
import * as placement from "../src/app/orchestration/placement-service";
import { createOrchestrationKernelRouter, ORCHESTRATION_PREFIX } from "../src/host/routes/orchestration-kernel-routes";

const root = fileURLToPath(new URL("../", import.meta.url));
const control = join(root, "src/storage/migrations/control");
const drafts = join(root, "migration-handoff/wb-k1");
const at = (ms = 0) => new Date(Date.UTC(2026, 11, 25) + ms).toISOString();
const actor = "operator";
const id = "run-a";
let dir: string, sandbox: string, db: SqlDatabase, ledger: SessionLedgerStore, kernel: OrchestrationKernelStore;
let serial = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-wb-k1-"));
  const seed = openSqlite(join(dir, "seed.sqlite"));
  try {
    seed.exec("PRAGMA foreign_keys = ON");
    const files = readdirSync(control).filter(f => /^\d+_.+\.sql$/.test(f)).sort();
    expect(files).toContain("0001_v21_control.sql");
    expect(files).toContain("0055_v70_binding_epoch.sql");
    for (const file of files) seed.exec(readFileSync(join(control, file), "utf8"));
    const handoff = readdirSync(drafts).filter(f => /^\d+_.+\.sql\.draft$/.test(f)).sort();
    expect(handoff).toEqual(["0056_v71_session_ledger.sql.draft", "0057_v72_orchestration_kernel.sql.draft"]);
    for (const file of handoff) seed.exec(readFileSync(join(drafts, file), "utf8"));
    expect(seed.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { seed.close(); }
}, 30000);
beforeEach(() => {
  sandbox = join(dir, `${++serial}.sqlite`);
  copyFileSync(join(dir, "seed.sqlite"), sandbox);
  db = openSqlite(sandbox);
  ledger = new SessionLedgerStore(db);
  kernel = new OrchestrationKernelStore(db);
});
afterEach(() => { db?.close(); });
afterAll(() => {
  if (dir && dirname(dir) === tmpdir() && basename(dir).startsWith("sf-wb-k1-")) rmSync(dir, { recursive: true, force: true });
});

function open(sessionUid = "s", parentSessionUid?: string) {
  return ledger.openSession({ sessionUid, parentSessionUid, botId: "bot", projectKey: "blue", streamId: "line", actor, now: at() });
}
function plan(patch: Partial<CreateRunInput> = {}): CreateRunInput {
  return { runId: id, idempotencyKey: "request-1", title: "排版", goal: "完成两页预览", requesterActor: actor,
    onBehalfOf: "reviewer", recordedBy: "workbench", delegationRef: "assignment-1", now: at(),
    steps: [{ stepId: "a", seq: 1, kind: "layout" }, { stepId: "b", seq: 2, kind: "review", dependsOn: ["a"] }], ...patch };
}
const claim = (worker = "w1", ms = 0) => kernel.claimReadySteps(id, worker, at(ms), 1000);
const finish = (stepId: string, worker = "w1", ms = 100, ok = true) =>
  kernel.completeStep(stepId, worker, ok, { pages: 2 }, ok ? null : "UNAVAILABLE", at(ms));
const lost = { ok: false, code: "STEP_LEASE_LOST" };
const statuses = () => kernel.listSteps(id).map(s => s.status);

describe("control + WP4 drafts", () => {
  it("loads all five tables with expected indexes, foreign keys and an intact database", () => {
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    for (const table of ["sf_session_ledger", "sf_session_ledger_events", "sf_session_placement_history", "sf_orch_runs", "sf_orch_steps"]) {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?").get(table)?.name).toBe(table);
    }
    const columns = (table: string) => db.prepare("SELECT name FROM pragma_index_list(?)").all(table)
      .map(row => db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(row.name).map(c => c.name));
    expect(columns("sf_session_ledger")).toEqual(expect.arrayContaining([["bot_id"], ["project_key"], ["parent_session_uid"], ["status"]]));
    expect(columns("sf_orch_steps")).toEqual(expect.arrayContaining([["run_id", "status"], ["run_id", "idempotency_key"]]));
    expect(db.prepare("PRAGMA foreign_key_list(sf_orch_steps)").get()).toMatchObject({ table: "sf_orch_runs", from: "run_id" });
    expect(() => db.exec("INSERT INTO sf_session_ledger_events(session_uid,to_status,actor,created_at) VALUES('missing','active','a','now')")).toThrow();
  });
});

describe("session observations", () => {
  it("reopening is idempotent even after a transition and records attribution once", () => {
    expect(open()).toMatchObject({ status: "opening", runtimeKind: "local_root", placementTier: "L0_local_root" });
    expect(ledger.transitionStatus("s", "opening", "active", "joined", actor).ok).toBe(true);
    expect(ledger.openSession({ sessionUid: "s", botId: "new", title: "changed", actor })).toMatchObject({ status: "active", botId: "bot", title: "" });
    const events = db.prepare("SELECT * FROM sf_session_ledger_events ORDER BY id").all();
    expect(events).toHaveLength(2);
    expect(JSON.parse(String(events[0].reason))).toMatchObject({ actor, on_behalf_of: actor, recorded_by: "session-ledger", delegation_ref: "direct:s" });
    expect(events[1]).toMatchObject({ from_status: "opening", to_status: "active", actor });
  });
  it("rejects partial delegation, retains explicit attribution", () => {
    const input = { sessionUid: "s", botId: "bot", actor, onBehalfOf: "supervisor" };
    expect(() => ledger.openSession(input)).toThrow("INVALID_SESSION_INPUT");
    expect(ledger.getSession("s")).toBeNull();
    ledger.openSession({ ...input, recordedBy: "panel", delegationRef: "assignment-7" });
    const event = db.prepare("SELECT reason FROM sf_session_ledger_events").get();
    expect(JSON.parse(String(event?.reason))).toMatchObject({ actor, on_behalf_of: "supervisor", recorded_by: "panel", delegation_ref: "assignment-7" });
  });
  it("distinguishes stale CAS from forbidden edges and never reopens closed sessions", () => {
    open();
    const move = (from: string | null, to: string) => ledger.transitionStatus("s", from, to, null, actor);
    expect(move("active", "busy")).toEqual({ ok: false, code: "SESSION_STATE_CONFLICT" });
    expect(move("opening", "busy")).toEqual({ ok: false, code: "INVALID_SESSION_TRANSITION" });
    for (const to of ["active", "busy", "blocked", "idle", "lost", "active", "closed"]) expect(move(null, to).ok).toBe(true);
    expect(move("closed", "active")).toEqual({ ok: false, code: "INVALID_SESSION_TRANSITION" });
    expect(db.prepare("SELECT count(*) AS n FROM sf_session_ledger_events").get()?.n).toBe(8);
    expect(() => ledger.heartbeat("s", at(500))).toThrow("SESSION_STATE_CONFLICT");
  });
  it("rolls back status and placement together with their history if auditing fails", () => {
    open();
    expect(() => ledger.transitionStatus("s", "opening", "active", null, " ")).toThrow("INVALID_SESSION_INPUT");
    expect(() => ledger.assignPlacement("s", "L2_local_cli", "local_cli", null, "")).toThrow("INVALID_SESSION_INPUT");
    expect(ledger.getSession("s")).toMatchObject({ status: "opening", runtimeKind: "local_root" });
    expect(db.prepare("SELECT * FROM sf_session_placement_history").all()).toEqual([]);
  });
  it("refreshes heartbeat monotonically and filters with stable pagination capped at 200", () => {
    open();
    inImmediateTx(db, () => { for (let i = 0; i < 205; i++) open(`child-${i}`, "s"); });
    expect(ledger.heartbeat("s", at(500))).toMatchObject({ lastHeartbeatAt: at(500), updatedAt: at(500) });
    expect(() => ledger.heartbeat("s", at(400))).toThrow("SESSION_STATE_CONFLICT");
    const filter = { parentSessionUid: "s", botId: "bot", status: "opening", streamId: "line", projectKey: "blue", limit: 999 };
    const first = ledger.listSessions(filter), last = ledger.listSessions({ ...filter, offset: 200 });
    expect(first).toHaveLength(200);
    expect(new Set([...first, ...last].map(s => s.sessionUid)).size).toBe(205);
    expect(ledger.listSessions({ ...filter, streamId: "different" })).toEqual([]);
    expect(ledger.listSessions({ parentSessionUid: null })).toHaveLength(1);
  });
  it("bounds a dirty A-B cycle, visits branches, and excludes self in each direction", () => {
    open("A"); open("B", "A"); open("C", "B");
    db.exec("UPDATE sf_session_ledger SET parent_session_uid='B' WHERE session_uid='A'");
    const result = ledger.getLineage("A");
    expect(result.ancestors.map(s => s.sessionUid)).toEqual(["B"]);
    expect(result.descendants.map(s => s.sessionUid)).toEqual(["B", "C"]);
  });
  it("limits both lineage directions to sixteen levels", () => {
    open("0");
    for (let n = 1; n <= 20; n++) open(String(n), String(n - 1));
    expect(ledger.getLineage("20").ancestors).toHaveLength(16);
    expect(ledger.getLineage("0").descendants).toHaveLength(16);
  });
});

describe("orchestration and leases", () => {
  it("deduplicates by original request, not by the run name or supplied step IDs", () => {
    const initial = kernel.createRun(plan());
    expect(kernel.createRun(plan({ runId: "other", steps: [] }))).toEqual(initial);
    expect(kernel.getRun("other")).toBeNull();
    expect(statuses()).toEqual(["ready", "pending"]);
  });
  it("rejects missing attribution and malformed or cyclic graphs without partial runs", () => {
    for (const key of ["requesterActor", "onBehalfOf", "recordedBy", "delegationRef"]) {
      expect(() => kernel.createRun(plan({ [key]: "  " }))).toThrow("INVALID_RUN_INPUT");
    }
    for (const parent of ["missing", "b"]) {
      const steps = plan().steps.map(s => s.stepId === "a" ? { ...s, dependsOn: [parent] } : s);
      expect(() => kernel.createRun(plan({ steps }))).toThrow("INVALID_STEP_GRAPH");
    }
    expect(kernel.getRun(id)).toBeNull();
  });
  it("rolls back the run and earlier step on a cross-run duplicate ID", () => {
    kernel.createRun(plan());
    const second = plan({ runId: "other", idempotencyKey: "other", steps: [
      { stepId: "new", kind: "x", seq: 1 }, { stepId: "a", kind: "y", seq: 2 },
    ] });
    expect(() => kernel.createRun(second)).toThrow("RUN_STATE_CONFLICT");
    expect(kernel.getRun("other")).toBeNull();
    expect(kernel.listSteps("other")).toEqual([]);
  });
  it("rechecks prerequisites even for a wrongly ready row, then unlocks downstream and completes", () => {
    kernel.createRun(plan());
    db.exec("UPDATE sf_orch_steps SET status='ready' WHERE step_id='b'");
    expect(claim().map(s => s.stepId)).toEqual(["a"]);
    db.exec("UPDATE sf_orch_steps SET status='pending' WHERE step_id='b'");
    expect(finish("a")).toEqual({ ok: true, runStatus: "running" });
    expect(statuses()).toEqual(["succeeded", "ready"]);
    expect(claim("w2", 110)[0].stepId).toBe("b");
    expect(finish("b", "w2", 120)).toEqual({ ok: true, runStatus: "completed" });
    expect(kernel.listSteps(id)[1]).toMatchObject({ outputJson: '{"pages":2}', leaseOwner: null, leaseExpiresAt: null });
    expect(() => kernel.cancelRun(id)).toThrow("RUN_STATE_CONFLICT");
  });
  it("orders claims, respects the limit, waits for every predecessor and skips blocked descendants on failure", () => {
    kernel.createRun(plan({ steps: [
      { stepId: "b", seq: 2, kind: "draw" }, { stepId: "a", seq: 1, kind: "draw" },
      { stepId: "c", seq: 3, kind: "merge", dependsOn: ["a", "b"] },
      { stepId: "d", seq: 4, kind: "export", dependsOn: ["c"] },
    ] }));
    expect(kernel.claimReadySteps(id, "w1", at(), 1000, 1).map(s => s.stepId)).toEqual(["a"]);
    expect(claim("w2").map(s => s.stepId)).toEqual(["b"]);
    finish("a");
    expect(statuses()).toEqual(["succeeded", "leased", "pending", "pending"]);
    expect(finish("b", "w2", 150, false)).toEqual({ ok: true, runStatus: "failed" });
    expect(statuses()).toEqual(["succeeded", "failed", "skipped", "skipped"]);
    expect(kernel.listSteps(id)[1].errorCode).toBe("UNAVAILABLE");
  });
  it("two connections cannot lease the same live step; expiry is inclusive for reclaim", () => {
    kernel.createRun(plan());
    const peer = openSqlite(sandbox);
    try {
      const other = new OrchestrationKernelStore(peer);
      expect(claim()[0]).toMatchObject({ stepId: "a", leaseOwner: "w1", attempt: 1 });
      expect(other.claimReadySteps(id, "w2", at(999), 1000)).toEqual([]);
      expect(other.claimReadySteps(id, "w2", at(1000), 1000)[0]).toMatchObject({ stepId: "a", leaseOwner: "w2", attempt: 2 });
      const before = kernel.listSteps(id);
      expect(finish("a", "w1", 1100)).toEqual(lost);
      expect(kernel.listSteps(id)).toEqual(before);
    } finally { peer.close(); }
  });
  it("rejects expired writes even before reassignment and fences a reused worker with the original attempt", () => {
    kernel.createRun(plan()); claim();
    const before = kernel.listSteps(id);
    expect(finish("a", "w1", 1000)).toEqual(lost);
    expect(kernel.heartbeatStep("a", "w1", at(1000), 500)).toEqual(lost);
    expect(kernel.listSteps(id)).toEqual(before);
    expect(claim("w1", 1000)[0].attempt).toBe(2);
    expect(kernel.completeStep("a", "w1", true, null, null, at(1100), 1)).toEqual(lost);
    expect(kernel.heartbeatStep("a", "w1", at(1100), 1000, 1)).toEqual(lost);
    expect(kernel.completeStep("a", "w1", true, null, null, at(1100), 2).ok).toBe(true);
  });
  it("renews only a live owner and reclaims expired running work", () => {
    kernel.createRun(plan()); claim();
    db.exec("UPDATE sf_orch_steps SET status='running' WHERE step_id='a'");
    expect(kernel.heartbeatStep("a", "other", at(500), 5000)).toEqual(lost);
    expect(kernel.heartbeatStep("a", "w1", at(500), 1000)).toEqual({ ok: true });
    expect(claim("w2", 1200)).toEqual([]);
    expect(claim("w2", 1500)[0]).toMatchObject({ attempt: 2, leaseOwner: "w2" });
  });
  it("rechecks the cap at claim time, including zero", () => {
    kernel.createRun(plan({ budgetCap: 0 }));
    expect(claim()).toEqual([]);
    expect(kernel.getRun(id)).toMatchObject({ status: "paused", stopReason: "BUDGET_CAP_REACHED" });
    expect(() => kernel.resumeRun(id)).toThrow("BUDGET_CAP_REACHED");
  });
  it("records spend additively and pauses at equality without aborting in-flight work", () => {
    kernel.createRun(plan({ budgetCap: 3 })); claim();
    expect(kernel.recordBudgetSpend(id, 1).status).toBe("running");
    expect(kernel.recordBudgetSpend(id, 2)).toMatchObject({ status: "paused", budgetSpent: 3, stopReason: "BUDGET_CAP_REACHED" });
    expect(() => kernel.recordBudgetSpend(id, -1)).toThrow("INVALID_RUN_INPUT");
    expect(finish("a")).toEqual({ ok: true, runStatus: "paused" });
    expect(claim("w2", 200)).toEqual([]);
  });
  it("resumes after recomputing readiness without stealing a valid lease, cancels only unfinished steps", () => {
    kernel.createRun(plan()); claim(); kernel.pauseRun(id);
    expect(claim("w2", 200)).toEqual([]);
    kernel.resumeRun(id, at(300));
    expect(claim("w2", 350)).toEqual([]);
    finish("a", "w1", 400); kernel.pauseRun(id);
    db.exec("UPDATE sf_orch_steps SET status='pending' WHERE step_id='b'");
    kernel.resumeRun(id, at(500));
    expect(claim("w2", 600)[0].stepId).toBe("b");
    expect(kernel.cancelRun(id).status).toBe("cancelled");
    expect(kernel.listSteps(id)[1]).toMatchObject({ status: "cancelled", leaseOwner: null, leaseExpiresAt: null });
    expect(finish("b", "w2", 650)).toEqual(lost);
    expect(statuses()).toEqual(["succeeded", "cancelled"]);
    expect(() => kernel.resumeRun(id)).toThrow("RUN_STATE_CONFLICT");
  });
});

const candidate = (tier: PlacementTier, patch: Partial<placement.PlacementCandidate> = {}): placement.PlacementCandidate =>
  ({ tier, capabilities: ["design", "review"], costPerHour: 1, qualityScore: 80, latencyMs: 120, ...patch });
const local = { privacyLevel: "strict_local" } as const;
const cloud = candidate("L5_cloud", { costPerHour: 0, qualityScore: 100, latencyMs: 0, privacyLevel: "strict_local" });
const options = [cloud, candidate("L0_local_root"), candidate("L1_local_headless"), candidate("L2_local_cli"),
  candidate("L3_lan_node"), candidate("L4_remote_ssh")];
describe("placement", () => {
  it("excludes every nonlocal tier for strict_local regardless of declared quality and privacy", () => {
    const preview = placement.previewPlacement(local, options);
    expect(preview.ranked.map(c => c.tier)).toEqual(["L0_local_root", "L1_local_headless", "L2_local_cli"]);
    expect(preview.excluded).toHaveLength(3);
    expect(preview.excluded.find(c => c.tier === "L5_cloud")?.reason).toContain("本机");
    expect(preview.ranked.every(c => c.reasons.length === 4 && c.score >= 0 && c.score <= 100)).toBe(true);
  });
  it("requires all capabilities and enforces privacy, price and latency before ranking", () => {
    const result = placement.scorePlacements({ privacyLevel: "private", requiredCapabilities: ["design", "review"], maxCost: 1, maxLatencyMs: 120 }, [
      cloud, candidate("L0_local_root", { capabilities: ["review"] }), candidate("L1_local_headless", { costPerHour: 2 }),
      candidate("L2_local_cli", { latencyMs: 121 }), candidate("L4_remote_ssh"), candidate("L3_lan_node", { privacyLevel: "public" }),
    ]);
    expect(result.ranked.map(c => c.tier)).toEqual(["L4_remote_ssh"]);
    expect(result.excluded).toHaveLength(5);
    expect(result.excluded.every(c => /[一-龥]/.test(c.reason))).toBe(true);
  });
  it("scores each dimension monotonically without changing input, rejects invalid values", () => {
    const original = candidate("L0_local_root");
    const score = (patch: Partial<placement.PlacementCandidate>) =>
      placement.scorePlacements({ privacyLevel: "public" }, [{ ...original, ...patch }]).ranked[0].score;
    for (const patch of [{ qualityScore: 10 }, { costPerHour: 10 }, { latencyMs: 500 }, { privacyLevel: "internal" }] as const) {
      expect(score(patch)).toBeLessThan(score({}));
    }
    expect(() => score({ qualityScore: 101 })).toThrow("INVALID_PLACEMENT");
    expect(() => score({ latencyMs: NaN })).toThrow("INVALID_PLACEMENT");
    expect(original).toEqual(candidate("L0_local_root"));
  });
  it("preview is pure; only apply writes a matched pair with both history endpoints", () => {
    open();
    const choice = placement.previewPlacement(local, [candidate("L2_local_cli")]).ranked[0];
    expect(db.prepare("SELECT * FROM sf_session_placement_history").all()).toEqual([]);
    expect(placement.applyPlacement(ledger, "s", choice, actor)).toMatchObject({ runtimeKind: "local_cli", placementTier: "L2_local_cli" });
    expect(() => ledger.assignPlacement("s", "L0_local_root", "cloud_agent", null, actor)).toThrow("INVALID_SESSION_INPUT");
    expect(db.prepare("SELECT * FROM sf_session_placement_history").all()).toEqual([expect.objectContaining({
      session_uid: "s", actor, from_tier: "L0_local_root", to_tier: "L2_local_cli", from_runtime: "local_root", to_runtime: "local_cli",
    })]);
  });
});

function router(authorizeWorker?: (req: { body?: unknown }) => boolean) {
  const route = createOrchestrationKernelRouter({ ledger, kernel, placement, now: () => at(), authorizeWorker });
  return (method: string, sub: string, body?: unknown, isOwner = true) => route({ method, path: ORCHESTRATION_PREFIX + sub, body, isOwner });
}
describe("synchronous routes", () => {
  it("denies all non-owner POSTs before parsing, including claim/complete unless explicitly authorized", () => {
    const call = router();
    for (const sub of ["/sessions", "/sessions/open", "/sessions/s/status", "/sessions/s/transition", "/sessions/s/heartbeat",
      "/placement/preview", "/placement/apply", "/sessions/s/placement/preview", "/sessions/s/placement/apply", "/runs", "/runs/create",
      "/runs/r/claim", "/runs/r/pause", "/runs/r/resume", "/runs/r/cancel", "/runs/r/spend", "/steps/a/complete", "/steps/a/heartbeat"]) {
      expect(call("POST", sub, null, false)).toMatchObject({ status: 403, body: { ok: false, data: null, error: { code: "OWNER_REQUIRED" } } });
    }
    expect(call("GET", "/unknown").status).toBe(404);
    expect(call("POST", "/unknown", {}, false).status).toBe(404);
  });
  it("restricts worker authorization to claim and complete and uses the host clock", () => {
    const call = router(req => (req.body as { workerId: string }).workerId === "w1");
    expect(call("POST", "/runs", plan()).status).toBe(200);
    expect(call("POST", "/runs/run-a/claim", { workerId: "other", leaseMs: 100 }, false).status).toBe(403);
    const args = { workerId: "w1", leaseMs: 100, nowIso: at(100000) };
    expect(call("POST", "/runs/run-a/claim", args, false).body.data).toMatchObject([{ stepId: "a", leaseExpiresAt: at(100) }]);
    expect(call("POST", "/runs/run-a/cancel", args, false).status).toBe(403);
    expect(call("POST", "/steps/a/complete", { ...args, ok: true, attempt: 1 }, false).status).toBe(200);
    expect(call("POST", "/steps/a/complete", { ...args, ok: true }, false).status).toBe(409);
    const response = call("GET", "/runs/run-a");
    expect(response.body.data).toMatchObject({ runId: id, steps: [{ status: "succeeded" }, { status: "ready" }] });
    expect(JSON.stringify(response)).not.toContain("assignment-1");
  });
  it("uses one envelope for sessions, state conflicts, lineage, validation and missing records", () => {
    const call = router();
    expect(call("POST", "/sessions/open", { sessionUid: "s", botId: "bot", actor })).toMatchObject({ status: 200, body: { ok: true, error: null } });
    expect(call("POST", "/sessions/s/status", { expectedStatus: "idle", nextStatus: "busy", actor }).status).toBe(409);
    expect(call("POST", "/sessions/s/status", { expectedStatus: "opening", nextStatus: "active", actor }).status).toBe(200);
    expect(call("GET", "/sessions?botId=bot&limit=3").body.data).toMatchObject([{ sessionUid: "s", status: "active" }]);
    expect(call("GET", "/sessions/s/lineage").status).toBe(200);
    expect(call("GET", "/sessions/missing/lineage").status).toBe(404);
    expect(call("GET", "/sessions?limit=-1").status).toBe(400);
    expect(call("POST", "/runs", plan({ delegationRef: "" })).status).toBe(400);
    expect(call("GET", "/runs/absent").status).toBe(404);
  });
  it("validates the selected tier against the preview again before applying", () => {
    open();
    const call = router(), body = { requirements: local, candidates: options, sessionUid: "s", actor };
    expect(call("POST", "/placement/preview", body).status).toBe(200);
    expect(call("POST", "/placement/apply", { ...body, choice: cloud }).status).toBe(400);
    expect(ledger.getSession("s")?.placementTier).toBe("L0_local_root");
    expect(call("POST", "/sessions/s/placement/apply", { ...body, choice: { tier: "L2_local_cli" } }).status).toBe(200);
    expect(ledger.getSession("s")?.placementTier).toBe("L2_local_cli");
  });
  it("never returns unknown exception messages, paths, query text or stack data", () => {
    const marker = "sk-" + "A".repeat(24);
    const call = router(() => { throw new Error(`SQLITE_ERROR SELECT * FROM private_table ${marker}\n at local.ts:12`); });
    const response = call("POST", "/runs/run-a/claim", {}, false);
    expect(response).toEqual({ status: 500, body: { ok: false, data: null, error: { code: "INTERNAL_ERROR", message: "暂时无法处理，请稍后重试" } } });
    expect(JSON.stringify(response)).not.toMatch(/SQLITE|SELECT|at |private_table|local\.ts/);
    expect(JSON.stringify(response)).not.toContain(marker);
  });
});
