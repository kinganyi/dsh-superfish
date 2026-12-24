/**
 * P5-A-0 companion autonomy shadow-proposal slice — owner-only ProposalInbox + audit tests.
 *
 * Uses the real panel dispatcher with fake HTTP req/res of the same shape as the other route
 * suites. No model, no network, no grant, no execution: accept/reject/defer only write the
 * proposal decision fields and one audit row.
 */
import { afterEach, describe, expect, it } from "vitest";
import { CompanionAutonomyStore } from "../src/storage/companion-autonomy-store.ts";
import { CompanionAutonomyProposalInboxService } from "../src/app/companion-autonomy-proposal-inbox.ts";
import { CompanionAutonomyPulseScheduler } from "../src/app/companion-autonomy-pulse-scheduler.ts";
import type { CompanionAutonomyCandidate } from "../src/domain/companion-autonomy.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";

// Wall-clock inbox calls compare the proposal's TTL against Date.now(); use a moving test baseline
// so the 24h proposal TTL does not expire merely because the suite runs on a later calendar day.
const T0 = Date.now();
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const MEMBER_PEER: WebServerPeerLike = { id: "member-peer-1", principal: { kind: "member", id: "member-1" } };
const cleanups: Array<() => void> = [];

afterEach(() => { while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* ignore */ } } });

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  ensureMigrations(db, "control");
  return db;
}

let evt = 0;
function insertEvent(db: SqlDatabase, type: string): number {
  evt += 1;
  const r = db.prepare(`
    INSERT INTO sf_events (event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject)
    VALUES (?, ?, ?, '{}', NULL, ?, 'sfevt@1', ?, ?, ?, ?, ?)
  `).run(
    `evt_autonomy_inbox_${evt}`, "2026-12-23T02:00:00.000Z", type,
    JSON.stringify([{ kind: "test", id: "autonomy-inbox" }]),
    JSON.stringify({ trace_id: "autonomy-inbox-trace" }), "0".repeat(64), "a".repeat(64),
    JSON.stringify({ kind: "host", id: "test" }), JSON.stringify({ kind: "test", id: "autonomy-inbox" }),
  );
  return Number(r.lastInsertRowid);
}

interface Flow {
  readonly db: SqlDatabase;
  readonly store: CompanionAutonomyStore;
  readonly inbox: CompanionAutonomyProposalInboxService;
  readonly contractId: string;
  readonly proposalId: string;
  readonly candidate: CompanionAutonomyCandidate;
}

async function makePending(overrides: Record<string, unknown> = {}): Promise<Flow> {
  const db = freshDb();
  const store = new CompanionAutonomyStore(db);
  const c = store.createContract({
    ownerId: "owner", projectId: "proj_inbox_test", allowedActions: ["wake_session"],
    allowedTargets: ["session:test"], allowedCapabilityIds: [], allowInScopeExtra: false,
    allowOriginalContinue: true, budget: { maxPlansPerDay: 12, maxPlansPerHour: 3 },
    quiet: { start: "00:00", end: "00:00", timezone: "Asia/Shanghai" },
    expiresAt: new Date(T0 + 24 * 3600_000).toISOString(), ...overrides,
  }, new Date(T0).toISOString());
  if (!c.ok) throw new Error("contract create failed");
  insertEvent(db, "project.kr_delivery_submitted");
  const scheduler = new CompanionAutonomyPulseScheduler({
    isEnabled: () => true,
    store,
    planner: {
      plan: (input) => ({
        schema: "p5a.plan.v1", candidateId: input.candidateId, contractId: input.contractId,
        contractVersion: input.contractVersion, classification: "needs_owner",
        summary: "测试提案：等主人决定", evidenceRefs: [{ kind: "event", id: input.sourceRefs[0]?.id ?? "1", revision: 1 }],
        nextAction: { actionKind: "wake_session", targetId: input.allowedTargets[0] ?? "session:test" },
        expectedEvidence: null, estimatedCost: { modelCalls: 1, dispatches: 1, toolCalls: 0 },
      }),
    },
  });
  const r = await scheduler.tick(T0);
  if (r.skipped !== "candidate_created" || !r.proposalId) throw new Error("expected proposal");
  const candidate = store.getCandidate(r.candidateId!)!;
  return { db, store, inbox: new CompanionAutonomyProposalInboxService(store), contractId: c.data.contractId, proposalId: r.proposalId, candidate };
}

interface PanelResponse { readonly status: number; readonly headers: Record<string, string>; readonly body: any; readonly text: string }

async function invokePanel(
  handler: PanelRequestHandler, peer: WebServerPeerLike | undefined, method: string, url: string, body?: unknown,
): Promise<PanelResponse> {
  const result = { status: 0, headers: {} as Record<string, string>, body: null as any, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function panelWith(store: CompanionAutonomyStore, inbox: CompanionAutonomyProposalInboxService): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX, engine: {} as never, outbox: {} as never,
    companionAutonomyStore: store, companionAutonomyInbox: inbox,
  } as never);
}

function countRows(db: SqlDatabase, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

describe("P5-A-0 ProposalInbox — owner list and triage state machine", () => {
  it("B01: owner list is a whitelist view: no prompt/planDigest/candidateId/ownerId fields", async () => {
    const f = await makePending();
    const page = f.inbox.list();
    expect(page.total).toBe(1);
    expect(page.items).toHaveLength(1);
    const item = page.items[0]!;
    expect(item.state).toBe("pending_owner");
    expect(item.revision).toBe(1);
    expect(Object.keys(item).sort()).toEqual([
      "classification", "contractId", "createdAt", "decidedAt", "decisionKind", "estimatedCost",
      "evidenceRefs", "expiresAt", "proposalId", "requestedAction", "revision", "state", "summary", "title",
    ]);
    expect(JSON.stringify(page)).not.toContain("planDigest");
    expect(JSON.stringify(page)).not.toContain("ownerId");
    expect(JSON.stringify(page)).not.toContain("prompt");
    expect(f.inbox.list({ state: "accepted" }).total).toBe(0);
  });

  it("B02: owner accept requires exact expectedRevision + confirm:true; bad input writes nothing", async () => {
    const f = await makePending();
    for (const bad of [{ expectedRevision: 1 }, { expectedRevision: 1, confirm: false }, { expectedRevision: 0, confirm: true }, { expectedRevision: "1", confirm: true }, { expectedRevision: 1, confirm: true, actor: "owner" }]) {
      const r = f.inbox.accept(f.proposalId, bad as never);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("PROPOSAL_INVALID");
    }
    expect(f.store.getProposal(f.proposalId)!.state).toBe("pending_owner");
    expect(countRows(f.db, "sf_autonomy_audit")).toBe(3); // contract.created + candidate.created + proposal.created
  });

  it("B03: owner accept -> accepted (revision 2, decision recorded) + one audit row; no grant/run", async () => {
    const f = await makePending();
    const r = f.inbox.accept(f.proposalId, { expectedRevision: 1, confirm: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.state).toBe("accepted");
    expect(r.data.revision).toBe(2);
    expect(r.data.decisionKind).toBe("accept");
    expect(r.data.decidedAt).not.toBeNull();
    const stored = f.store.getProposal(f.proposalId)!;
    expect(stored.decidedBy).toBe("owner");
    expect(f.store.listAudit().filter((a) => a.eventType === "proposal.accepted")).toHaveLength(1);
    expect(countRows(f.db, "sf_autonomy_candidates")).toBe(1);
    const grants = f.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='sf_companion_capability_grants'").get() as { n: number };
    if (Number(grants.n) > 0) expect(countRows(f.db, "sf_companion_capability_grants")).toBe(0);
    expect(f.store.listAudit().filter((a) => a.eventType.includes("run") || a.eventType.includes("grant"))).toHaveLength(0);
  });

  it("B04: second accept (same revision) is 409 PROPOSAL_CONFLICT and writes no second decision/audit", async () => {
    const f = await makePending();
    expect(f.inbox.accept(f.proposalId, { expectedRevision: 1, confirm: true }).ok).toBe(true);
    const second = f.inbox.accept(f.proposalId, { expectedRevision: 1, confirm: true });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("PROPOSAL_CONFLICT");
    expect(f.store.listAudit().filter((a) => a.eventType === "proposal.accepted")).toHaveLength(1);
    expect(f.store.getProposal(f.proposalId)!.revision).toBe(2);
  });

  it("B05: reject is terminal; a following accept conflicts and leaves state rejected", async () => {
    const f = await makePending();
    const rejected = f.inbox.reject(f.proposalId, { expectedRevision: 1, confirm: true });
    expect(rejected.ok).toBe(true);
    if (rejected.ok) expect(rejected.data.state).toBe("rejected");
    const after = f.inbox.accept(f.proposalId, { expectedRevision: 2, confirm: true });
    expect(after.ok).toBe(false);
    expect(f.store.getProposal(f.proposalId)!.state).toBe("rejected");
  });

  it("B06: defer -> deferred; must be re-pointed to pending_owner before it can be accepted", async () => {
    const f = await makePending();
    const deferred = f.inbox.defer(f.proposalId, { expectedRevision: 1, confirm: true });
    expect(deferred.ok).toBe(true);
    if (deferred.ok) expect(deferred.data.state).toBe("deferred");
    expect(f.inbox.accept(f.proposalId, { expectedRevision: 2, confirm: true }).ok).toBe(false);
    const reopened = f.inbox.reopen(f.proposalId, 2);
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect(reopened.data.state).toBe("pending_owner");
    const accepted = f.inbox.accept(f.proposalId, { expectedRevision: 3, confirm: true });
    expect(accepted.ok).toBe(true);
  });

  it("B07: an expired proposal is rejected with PROPOSAL_EXPIRED and cannot be accepted", async () => {
    const f = await makePending();
    const late = new Date(T0 + 25 * 3600_000).toISOString();
    const r = f.inbox.accept(f.proposalId, { expectedRevision: 1, confirm: true }, late);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("PROPOSAL_EXPIRED");
    expect(f.store.getProposal(f.proposalId)!.state).toBe("pending_owner");
  });

  it("B08: illegal proposal state edges are rejected by SQLite trigger (no terminal revive)", async () => {
    const f = await makePending();
    expect(() => f.db.prepare("UPDATE sf_autonomy_proposals SET state='accepted' WHERE proposal_id=?").run(f.proposalId)).toThrow();
    expect(() => f.db.prepare("UPDATE sf_autonomy_proposals SET state='auto_authorized' WHERE proposal_id=?").run(f.proposalId)).toThrow();
    f.inbox.accept(f.proposalId, { expectedRevision: 1, confirm: true });
    expect(() => f.db.prepare("UPDATE sf_autonomy_proposals SET state='pending_owner' WHERE proposal_id=?").run(f.proposalId)).toThrow();
    expect(() => f.db.prepare("UPDATE sf_autonomy_proposals SET state='rejected' WHERE proposal_id=?").run(f.proposalId)).toThrow();
    expect(() => f.db.prepare("DELETE FROM sf_autonomy_proposals WHERE proposal_id=?").run(f.proposalId)).toThrow();
  });

  it("B09: a new candidate cannot jump to proposed; a contract cannot jump active->active; audit is append-only", async () => {
    const f = await makePending();
    const db = f.db;
    // candidate in the flow is already proposed; make another raw candidate and try the illegal edge.
    const store2 = new CompanionAutonomyStore(db);
    const c2 = store2.createCandidateFromEvents({
      contractId: f.contractId, contractVersion: 1, candidateKey: "a".repeat(64), sourceSeqFrom: 1, sourceSeqTo: 1,
      cursorTo: 1, sourceRefs: [{ kind: "event", id: "1", revision: 1 }], at: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + 300000).toISOString(),
    });
    expect(() => db.prepare("UPDATE sf_autonomy_candidates SET state='proposed', proposal_id='app_x' WHERE candidate_id=?").run(c2.candidate.candidateId)).toThrow();
    expect(() => db.prepare("UPDATE sf_autonomy_audit SET reason_code='HACK' WHERE seq=1").run()).toThrow();
    expect(() => db.prepare("DELETE FROM sf_autonomy_audit WHERE seq=1").run()).toThrow();
  });

  it("B10: audit chain is complete and hash-valid across the whole flow", async () => {
    const f = await makePending();
    f.inbox.accept(f.proposalId, { expectedRevision: 1, confirm: true });
    const audit = f.store.listAudit();
    expect(audit.map((a) => a.eventType)).toEqual([
      "contract.created", "candidate.created", "proposal.created", "proposal.accepted",
    ]);
    expect(audit[0]!.prevHash).toBe("0".repeat(64));
    let prev = audit[0]!.hash;
    for (const row of audit.slice(1)) { expect(row.prevHash).toBe(prev); prev = row.hash; }
    expect(f.store.verifyAuditChain()).toEqual({ ok: true, count: 4 });
    const cols = (f.db.prepare("PRAGMA table_info(sf_autonomy_audit)").all() as Array<{ name: string }>).map((r) => r.name);
    expect(cols.some((c) => /prompt|secret|args|text/i.test(c))).toBe(false);
  });

  it("B11: contract pause withdraws pending proposals in the same transaction; tick then stops forever", async () => {
    const f = await makePending();
    const before = f.store.getContract(f.contractId)!;
    const p = f.store.pauseContract(f.contractId, before.contractVersion, "OWNER_PAUSED", new Date(T0 + 1000).toISOString());
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.data.state).toBe("paused");
    expect(f.store.getContract(f.contractId)!.contractVersion).toBe(2);
    expect(f.store.getState(f.contractId)!.stopEpoch).toBe(1);
    expect(f.store.getProposal(f.proposalId)!.state).toBe("withdrawn");
    const ev = f.store.listAudit().map((a) => a.eventType);
    expect(ev).toContain("contract.paused");
    expect(ev).toContain("proposal.withdrawn");
    const s = new CompanionAutonomyPulseScheduler({ isEnabled: () => true, store: f.store });
    expect((await s.tick(T0 + 2000)).skipped).toBe("stopped");
  });

  it("B12: contract expiry via tick sets contract expired and leaves no active contract", async () => {
    const f = await makePending();
    const s = new CompanionAutonomyPulseScheduler({ isEnabled: () => true, store: f.store });
    const late = T0 + 25 * 3600_000;
    expect((await s.tick(late)).skipped).toBe("stopped");
    expect(f.store.getContract(f.contractId)!.state).toBe("expired");
    expect(f.store.getState(f.contractId)!.stopEpoch).toBe(1);
  });
});

describe("P5-A-0 owner-only ProposalInbox routes", () => {
  it("B13: no cookie / pet / member all get 403 OWNER_REQUIRED with zero writes", async () => {
    const f = await makePending();
    const handler = panelWith(f.store, f.inbox);
    const before = countRows(f.db, "sf_autonomy_audit");
    for (const peer of [undefined, PET_PEER, MEMBER_PEER]) {
      const r = await invokePanel(handler, peer, "GET", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals`);
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe("OWNER_REQUIRED");
    }
    for (const peer of [undefined, PET_PEER, MEMBER_PEER]) {
      const r = await invokePanel(handler, peer, "POST", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals/${f.proposalId}/accept`, { expectedRevision: 1, confirm: true });
      expect(r.status).toBe(403);
    }
    expect(f.store.getProposal(f.proposalId)!.state).toBe("pending_owner");
    expect(countRows(f.db, "sf_autonomy_audit")).toBe(before);
  });

  it("B14: owner GET list returns the envelope + no-store/nosniff; owner POST accept works with strict body", async () => {
    const f = await makePending();
    const handler = panelWith(f.store, f.inbox);
    const list = await invokePanel(handler, OWNER_PEER, "GET", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals`);
    expect(list.status).toBe(200);
    expect(list.body.ok).toBe(true);
    expect(list.body.data.total).toBe(1);
    expect(list.body.data.items[0].state).toBe("pending_owner");
    expect(list.headers["cache-control"]).toContain("no-store");
    expect(list.headers["x-content-type-options"]).toBe("nosniff");
    const bad = await invokePanel(handler, OWNER_PEER, "POST", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals/${f.proposalId}/accept`, { expectedRevision: 1, confirm: true, extra: 1 });
    expect(bad.status).toBe(400);
    const ok = await invokePanel(handler, OWNER_PEER, "POST", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals/${f.proposalId}/accept`, { expectedRevision: 1, confirm: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data.state).toBe("accepted");
    const dup = await invokePanel(handler, OWNER_PEER, "POST", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals/${f.proposalId}/accept`, { expectedRevision: 1, confirm: true });
    expect(dup.status).toBe(409);
  });

  it("B15: unknown autonomy path 404s; no /autonomy/execute route exists; list query is strict", async () => {
    const f = await makePending();
    const handler = panelWith(f.store, f.inbox);
    const exec = await invokePanel(handler, OWNER_PEER, "POST", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/execute`, {});
    expect(exec.status).toBe(404);
    const badq = await invokePanel(handler, OWNER_PEER, "GET", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals?limit=999`);
    expect(badq.status).toBe(400);
    expect(badq.body.error.code).toBe("INVALID_QUERY");
    const noService = await invokePanel(createPanelRequestHandler({ prefix: DEFAULT_PANEL_API_PREFIX, engine: {} as never, outbox: {} as never } as never), OWNER_PEER, "GET", `${DEFAULT_PANEL_API_PREFIX}/companion/autonomy/proposals`);
    expect(noService.status).toBe(503);
  });
});
