/**
 * O-2 · Goal proposal stale-base guard.
 *
 * A goal proposal must only be approvable against the exact goal version/doc it was
 * created on. Covers: baseline approval, stale approval interception (engine + storage +
 * HTTP route 409) with no goal v3 written, stale proposal rejection still allowed,
 * first-version concurrent creation, and the human gate staying intact.
 *
 * Every case opens its own isolated temp dataDir; no production database is touched.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENGINE_FOR_TOOLS_METHODS, SuperfishEngine } from "../src/domain/engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { createRouteContext, type PanelRouteDeps } from "../src/host/route-helpers.ts";
import { tryHandleGovernanceRoute } from "../src/host/governance-routes.ts";

const OWNER = { actorId: "owner", humanApprovalVerified: true } as const;

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    try {
      await cleanup.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "sf-o2-goal-proposal-stale-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const db = storage.controlDb;

  function expectOk<T extends { ok: boolean; data?: unknown; code?: string; message?: string }>(
    res: T,
    label: string,
  ): Extract<T, { ok: true }>["data"] {
    if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
    return res.data as Extract<T, { ok: true }>["data"];
  }

  function makeProject(name = "目标过期防护测试项目") {
    return expectOk(engine.createProject({ name, type: "code" }, "owner"), "createProject") as {
      readonly projectId: string;
      readonly key: string;
      readonly name: string;
    };
  }

  function saveGoal(projectKey: string, content: string, title = "项目总目标") {
    return expectOk(engine.saveProjectGoal(projectKey, title, content, "owner"), "saveProjectGoal") as {
      readonly docId: string;
      readonly version: number;
      readonly path: string;
    };
  }

  function propose(projectKey: string, content: string, title = "目标修改提案") {
    return expectOk(
      engine.proposeGoalChange({
        projectKey,
        title,
        proposedContent: content,
        rationale: "O-2 测试提案",
        proposedByKind: "bot",
        proposedById: "bot_alpha",
      }),
      "proposeGoalChange",
    ) as {
      readonly proposalId: string;
      readonly baseVersion: number;
      readonly baseDocId: string | null;
      readonly status: string;
    };
  }

  function goalDocs(projectId: string) {
    return db
      .prepare(
        `SELECT doc_id, version, path, status FROM sf_docs
         WHERE project_id = ? AND path LIKE 'docs/projects/%/goal.v%.md'
         ORDER BY version ASC`,
      )
      .all(projectId) as Array<{ doc_id: string; version: number; path: string; status: string }>;
  }

  function activeGoal(projectId: string) {
    const rows = goalDocs(projectId).filter((r) => r.status === "active");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    const read = storage.readDocContent(String(row.doc_id));
    return {
      docId: String(row.doc_id),
      version: Number(row.version),
      path: String(row.path),
      content: read?.content ?? "",
    };
  }

  function proposalRow(proposalId: string) {
    return db.prepare("SELECT * FROM sf_goal_proposals WHERE proposal_id = ?").get(proposalId) as
      | Record<string, unknown>
      | undefined;
  }

  function routeRequest(method: string, path: string, body?: unknown, owner = true) {
    const response = { status: 0, json: null as any };
    const deps: PanelRouteDeps = {
      prefix: "/superfish/api",
      engine,
      outbox: new EffectsOutbox(),
      ctx: { on() { return () => {}; } } as never,
      steeringDispatcher: {
        async promptSession() {
          return { ok: true, status: "queued", requestId: "o2-test", hostSessionId: "o2-host" };
        },
      } as never,
    };
    const context = createRouteContext({
      method,
      subpath: path,
      isOwner: owner,
      peer: { principal: { kind: owner ? "owner" : "viewer" } },
      seg: path.split("/").filter(Boolean),
      sp: new URLSearchParams(),
      startedMs: Date.now(),
      deps,
      req: { method, body } as never,
      res: {
        writeHead(code: number) {
          response.status = code;
        },
        end(value: string) {
          response.json = JSON.parse(value);
        },
      } as never,
    });
    return { response, context };
  }

  async function routeCall(method: string, path: string, body?: unknown, owner = true) {
    const { response, context } = routeRequest(method, path, body, owner);
    const matched = await tryHandleGovernanceRoute(context);
    return { ...response, matched };
  }

  return { dir, storage, engine, db, makeProject, saveGoal, propose, goalDocs, activeGoal, proposalRow, routeCall };
}

describe("O-2 · goal proposal stale base guard", () => {
  it("baseline: approving a fresh proposal turns v1 into v2 and marks the proposal approved", () => {
    const r = rig();
    const project = r.makeProject();
    const v1 = r.saveGoal(project.key, "第 1 版目标正文：先完成基础调研。");
    const v1Goal = r.activeGoal(project.projectId);
    expect(v1Goal).toMatchObject({ docId: v1.docId, version: 1, content: "第 1 版目标正文：先完成基础调研。" });

    const proposal = r.propose(project.key, "提案正文：增加验收清单并提前评审节点。");
    expect(proposal.baseVersion).toBe(1);
    expect(proposal.baseDocId).toBe(v1.docId);
    expect(proposal.status).toBe("proposed");

    const approved = r.engine.approveGoalProposal({ proposalId: proposal.proposalId, ...OWNER });
    expect(approved.ok).toBe(true);
    if (!approved.ok) throw new Error(`${approved.code}: ${approved.message}`);
    expect(approved.data.proposal.status).toBe("approved");
    expect(approved.data.appliedDoc.version).toBe(2);
    expect(approved.data.appliedDoc.docId).toBe(approved.data.proposal.appliedDocId);

    const v2Goal = r.activeGoal(project.projectId);
    expect(v2Goal.version).toBe(2);
    expect(v2Goal.content).toBe("提案正文：增加验收清单并提前评审节点。");
    expect(v2Goal.docId).toBe(approved.data.appliedDoc.docId);
    expect(r.goalDocs(project.projectId).map((d) => [d.version, d.status])).toEqual([
      [1, "removed"],
      [2, "active"],
    ]);
    expect(r.proposalRow(proposal.proposalId)).toMatchObject({
      status: "approved",
      applied_doc_id: approved.data.appliedDoc.docId,
      decided_by: "owner",
    });
  });

  it("stale approval: direct goal edit to v2 makes the v1-based proposal fail with GOAL_PROPOSAL_STALE (engine, storage, route 409), leaving v2/proposal untouched", async () => {
    const r = rig();
    const project = r.makeProject();
    r.saveGoal(project.key, "第 1 版目标正文");
    const proposal = r.propose(project.key, "基于第 1 版提出的修改正文");
    expect(proposal.baseVersion).toBe(1);

    // Another path directly saves v2 while the proposal is still pending.
    const v2 = r.saveGoal(project.key, "第 2 版目标正文（直接编辑）");
    const v2Goal = r.activeGoal(project.projectId);
    expect(v2Goal).toMatchObject({ docId: v2.docId, version: 2, content: "第 2 版目标正文（直接编辑）" });

    // 1) Engine approval is rejected with the typed stale code and honest version message.
    const rejected = r.engine.approveGoalProposal({ proposalId: proposal.proposalId, ...OWNER });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error("stale approval must fail");
    expect(rejected.code).toBe("GOAL_PROPOSAL_STALE");
    expect(rejected.message).toContain("基于第 1 版目标");
    expect(rejected.message).toContain("已更新到第 2 版");

    // Goal stays exactly at v2: no v3 doc row, no v3 file, content untouched.
    expect(r.activeGoal(project.projectId)).toEqual(v2Goal);
    expect(r.goalDocs(project.projectId).map((d) => [d.version, d.status])).toEqual([
      [1, "removed"],
      [2, "active"],
    ]);
    expect(existsSync(join(r.dir, "docs", "projects", project.key, "goal.v3.md"))).toBe(false);
    // Proposal remains available for the owner to re-decide or reject; nothing was decided.
    expect(r.proposalRow(proposal.proposalId)).toMatchObject({
      status: "proposed",
      applied_doc_id: null,
      decided_by: null,
      decided_at: null,
    });
    // No approval event/audit was committed by the rejected attempt.
    expect(
      r.db
        .prepare("SELECT COUNT(*) AS n FROM sf_events WHERE type = 'project.goal_proposal_approved' AND subject_id = ?")
        .get(proposal.proposalId)?.n,
    ).toBe(0);
    expect(
      r.db
        .prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE action = 'project.goal.approve' AND target_id = ?")
        .get(proposal.proposalId)?.n,
    ).toBe(0);

    // 2) Storage-level approval throws the same guard (direct store callers cannot bypass it).
    expect(() => r.storage.settleGoalProposal(proposal.proposalId, "approved", "owner")).toThrow(
      /GOAL_PROPOSAL_STALE: 该提案基于第 1 版目标，当前目标已更新到第 2 版/,
    );
    expect(r.activeGoal(project.projectId)).toEqual(v2Goal);
    expect(r.goalDocs(project.projectId)).toHaveLength(2);
    expect(r.proposalRow(proposal.proposalId)?.status).toBe("proposed");

    // 3) Real governance route maps the code to HTTP 409 with the same error envelope.
    const res = await r.routeCall(
      "POST",
      `/projects/${project.key}/goal-proposals/${proposal.proposalId}/approve`,
      { note: "过期批准尝试" },
    );
    expect(res.matched).toBe(true);
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({
      ok: false,
      data: null,
      error: { code: "GOAL_PROPOSAL_STALE" },
    });
    expect(String(res.json.error.message)).toContain("已更新到第 2 版");
    expect(r.activeGoal(project.projectId)).toEqual(v2Goal);
    expect(r.goalDocs(project.projectId)).toHaveLength(2);
    expect(r.proposalRow(proposal.proposalId)?.status).toBe("proposed");
  });

  it("another proposal advancing the goal to v2 also makes the older pending proposal stale", () => {
    const r = rig();
    const project = r.makeProject();
    r.saveGoal(project.key, "第 1 版目标正文");
    const older = r.propose(project.key, "旧提案：基于第 1 版", "旧提案");
    const newer = r.propose(project.key, "新提案：基于第 1 版", "新提案");

    const approved = r.engine.approveGoalProposal({ proposalId: newer.proposalId, ...OWNER });
    expect(approved.ok).toBe(true);
    const v2Goal = r.activeGoal(project.projectId);
    expect(v2Goal.version).toBe(2);
    expect(v2Goal.content).toBe("新提案：基于第 1 版");
    expect(r.proposalRow(older.proposalId)?.status).toBe("superseded");

    // The older proposal is already superseded, so re-approval is refused as not-pending;
    // a fresh proposal created before another direct edit hits the stale guard.
    const stale = r.engine.approveGoalProposal({ proposalId: older.proposalId, ...OWNER });
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error("superseded proposal must fail");
    expect(stale.code).toBe("PROPOSAL_NOT_PENDING");

    const third = r.propose(project.key, "第三份提案：基于第 2 版", "第三份提案");
    expect(third.baseVersion).toBe(2);
    r.saveGoal(project.key, "第 3 版目标正文（直接编辑）");
    const stale3 = r.engine.approveGoalProposal({ proposalId: third.proposalId, ...OWNER });
    expect(stale3.ok).toBe(false);
    if (stale3.ok) throw new Error("stale proposal must fail");
    expect(stale3.code).toBe("GOAL_PROPOSAL_STALE");
    expect(r.activeGoal(project.projectId).version).toBe(3);
    expect(r.activeGoal(project.projectId).content).toBe("第 3 版目标正文（直接编辑）");
    expect(r.proposalRow(third.proposalId)?.status).toBe("proposed");
  });

  it("stale proposals can still be rejected without touching the current goal", () => {
    const r = rig();
    const project = r.makeProject();
    r.saveGoal(project.key, "第 1 版目标正文");
    const proposal = r.propose(project.key, "过期提案正文");
    r.saveGoal(project.key, "第 2 版目标正文（已更新）");
    const v2Goal = r.activeGoal(project.projectId);

    const rejected = r.engine.rejectGoalProposal({
      proposalId: proposal.proposalId,
      note: "原目标已更新，旧提案不采纳",
      ...OWNER,
    });
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) throw new Error(`${rejected.code}: ${rejected.message}`);
    expect(rejected.data.status).toBe("rejected");
    expect(rejected.data.decidedBy).toBe("owner");
    expect(rejected.data.decisionNote).toBe("原目标已更新，旧提案不采纳");

    expect(r.activeGoal(project.projectId)).toEqual(v2Goal);
    expect(r.goalDocs(project.projectId)).toHaveLength(2);
    expect(existsSync(join(r.dir, "docs", "projects", project.key, "goal.v3.md"))).toBe(false);
    expect(r.proposalRow(proposal.proposalId)).toMatchObject({ status: "rejected", decided_by: "owner" });
  });

  it("first-version race: proposal created with base 0 is stale once someone saves v1; no-change path still creates v1", () => {
    const r = rig();
    const raced = r.makeProject("首版竞态项目");
    expect(r.goalDocs(raced.projectId)).toHaveLength(0);
    const racedProposal = r.propose(raced.key, "首版提案正文（竞态）", "首版提案");
    expect(racedProposal.baseVersion).toBe(0);
    expect(racedProposal.baseDocId).toBeNull();

    const first = r.saveGoal(raced.key, "并发写入的首版目标正文");
    const firstGoal = r.activeGoal(raced.projectId);
    expect(firstGoal).toMatchObject({ docId: first.docId, version: 1, content: "并发写入的首版目标正文" });

    const stale = r.engine.approveGoalProposal({ proposalId: racedProposal.proposalId, ...OWNER });
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error("base-0 proposal must be stale after v1 was saved");
    expect(stale.code).toBe("GOAL_PROPOSAL_STALE");
    expect(stale.message).toContain("基于第 0 版目标");
    expect(stale.message).toContain("已更新到第 1 版");
    expect(r.activeGoal(raced.projectId)).toEqual(firstGoal);
    expect(r.goalDocs(raced.projectId).map((d) => [d.version, d.status])).toEqual([[1, "active"]]);
    expect(existsSync(join(r.dir, "docs", "projects", raced.key, "goal.v2.md"))).toBe(false);
    expect(r.proposalRow(racedProposal.proposalId)?.status).toBe("proposed");

    // No-change branch: still no goal, base 0 matches and approval creates v1.
    const clean = r.makeProject("首版正常项目");
    const cleanProposal = r.propose(clean.key, "首版提案正文（正常批准）", "首版提案");
    expect(cleanProposal.baseVersion).toBe(0);
    const approved = r.engine.approveGoalProposal({ proposalId: cleanProposal.proposalId, ...OWNER });
    expect(approved.ok).toBe(true);
    if (!approved.ok) throw new Error(`${approved.code}: ${approved.message}`);
    expect(approved.data.appliedDoc.version).toBe(1);
    expect(r.activeGoal(clean.projectId).version).toBe(1);
    expect(r.activeGoal(clean.projectId).content).toBe("首版提案正文（正常批准）");
    expect(r.proposalRow(cleanProposal.proposalId)).toMatchObject({ status: "approved", decided_by: "owner" });
  });

  it("human gate is not weakened: goal approval/rejection stay off EngineForTools and unverified approvals are denied", () => {
    expect(ENGINE_FOR_TOOLS_METHODS).not.toContain("approveGoalProposal");
    expect(ENGINE_FOR_TOOLS_METHODS).not.toContain("rejectGoalProposal");

    const r = rig();
    const project = r.makeProject();
    r.saveGoal(project.key, "第 1 版目标正文");
    const proposal = r.propose(project.key, "需要真人批准的提案正文");
    const v1Goal = r.activeGoal(project.projectId);

    // Missing trusted verification flag -> denied, nothing written.
    const unverified = r.engine.approveGoalProposal({ proposalId: proposal.proposalId, actorId: "owner" });
    expect(unverified).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    // Bot actor even with the flag -> denied.
    const bot = r.engine.approveGoalProposal({
      proposalId: proposal.proposalId,
      actorId: "bot_alpha",
      actorKind: "bot",
      humanApprovalVerified: true,
    });
    expect(bot).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(r.activeGoal(project.projectId)).toEqual(v1Goal);
    expect(r.goalDocs(project.projectId)).toHaveLength(1);
    expect(r.proposalRow(proposal.proposalId)?.status).toBe("proposed");

    // The verified human path still works afterwards.
    const approved = r.engine.approveGoalProposal({ proposalId: proposal.proposalId, ...OWNER });
    expect(approved.ok).toBe(true);
    expect(r.activeGoal(project.projectId).version).toBe(2);
  });

  it("schema keeps base_version NOT NULL (legacy NULL rows are impossible; guard also tolerates undefined defensively)", () => {
    const r = rig();
    const cols = r.db.prepare("PRAGMA table_info(sf_goal_proposals)").all() as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const baseVersion = cols.find((c) => c.name === "base_version");
    expect(baseVersion).toMatchObject({ notnull: 1, dflt_value: "0" });
    const baseDocId = cols.find((c) => c.name === "base_doc_id");
    expect(baseDocId?.notnull).toBe(0);

    const project = r.makeProject();
    r.saveGoal(project.key, "第 1 版目标正文");
    const proposal = r.propose(project.key, "正常提案正文");
    expect(() =>
      r.db.prepare("UPDATE sf_goal_proposals SET base_version = NULL WHERE proposal_id = ?").run(proposal.proposalId),
    ).toThrow(/NOT NULL/);
  });
});
