import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const owner = "human:owner";
const delegationRef = "human_gate:evolution.adopt";
const verified = { actorKind: "human", humanApprovalVerified: true } as const;
const scopeId = "d02-attribution";
const body = "先核对版本边界与使用场景，再确认输入输出约束与异常路径。定稿后保留原始提案和修改依据，方便后续复核。";

function accepted<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.data;
}

describe("D-02 · human decisions use the same principal in storage and audit", () => {
  let storage: SqliteStorage;
  let engine: SuperfishEngine;

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "sf-d02-"));
    storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    engine = new SuperfishEngine(storage);
    return () => {
      storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 });
    };
  });

  function readyProposal() {
    const proposal = accepted(engine.proposeEvolutionItem({
      scopeId, kind: "lesson", title: "定稿前的复核步骤", body,
      proposedBy: "worker:author", proposerKind: "worker", autoPreflight: true,
    }));
    expect(proposal.readyState).toBe("ready");
    return proposal.proposalId;
  }

  function audit(action: string, targetId: string) {
    const rows = storage.controlDb.prepare(
      "SELECT * FROM sf_audit WHERE action = ? AND target_id = ?",
    ).all(action, targetId);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it("attributes the adopted revision, decision, memory and signal to the audited override, not the raw caller", () => {
    const proposalId = readyProposal();
    const result = accepted(engine.adoptEvolutionProposal({
      proposalId, ...verified, actorId: "raw-owner", attribution: { actorId: owner, delegationRef },
      editedBody: `${body} 补充核对日期。`,
    }));
    expect(result.wasEdited).toBe(true);
    const decision = audit("evolution.edit_adopt", proposalId);
    expect(decision).toMatchObject({
      decision: "allow", actor_id: owner, on_behalf_of: owner, recorded_by: "panel:evolution", delegation_ref: delegationRef,
    });
    expect(audit("memory.written", result.publishedEntryId)).toMatchObject({
      actor_id: decision.actor_id, event_id: decision.event_id, trace_id: decision.trace_id,
    });
    const db = storage.memoryDb;
    expect(db.prepare("SELECT revision, editor FROM mem_admission_edits WHERE proposal_id = ? ORDER BY revision").all(proposalId))
      .toEqual([{ revision: 0, editor: "worker:author" }, { revision: 1, editor: decision.actor_id }]);
    expect(db.prepare("SELECT decided_by FROM mem_admissions WHERE proposal_id = ?").get(proposalId)?.decided_by).toBe(decision.actor_id);
    expect(db.prepare("SELECT created_by_id FROM mem_entries WHERE entry_id = ?").get(result.publishedEntryId)?.created_by_id).toBe(decision.actor_id);
    expect(db.prepare("SELECT actor FROM mem_outcome_signals WHERE signal_id = ?").get(result.signalId)?.actor).toBe(decision.actor_id);
  });

  it.each([owner, "  human:owner  "])("preserves direct adoption text and trims the actor %j", (actorId) => {
    const proposalId = readyProposal();
    const result = accepted(engine.adoptEvolutionProposal({ proposalId, ...verified, actorId, attribution: { delegationRef } }));
    const decision = audit("evolution.adopt", proposalId);
    expect(decision).toMatchObject({ actor_id: owner, reason: "human_decision", decision: "allow" });
    expect(result.proposal).toMatchObject({ status: "published", body, decidedBy: decision.actor_id });
    expect(result.wasEdited).toBe(false);
    expect(result.notice).toBeUndefined();
    expect(result.tasteTaskId).toBeNull();
  });

  it.each([
    { actorKind: "human", humanApprovalVerified: false, code: "HUMAN_GATE_REQUIRED", attribution: { delegationRef } },
    { actorKind: "bot", humanApprovalVerified: true, code: "HUMAN_GATE_REQUIRED", attribution: { delegationRef } },
    // The existing admission gate treats an absent delegation reference as null, even with an actor override.
    { actorKind: "human", humanApprovalVerified: true, code: "POLICY_DENIED", attribution: { actorId: owner } },
  ] as const)("denies $actorKind / verified=$humanApprovalVerified / $code without publishing", ({ code, ...params }) => {
    const proposalId = readyProposal();
    const result = engine.adoptEvolutionProposal({ proposalId, actorId: "raw-owner", editedTitle: "修改后标题", ...params });
    expect(result).toMatchObject({ ok: false, code });
    expect(audit("mem_admission.admit", proposalId)).toMatchObject({ decision: "deny", event_id: null });
    const db = storage.memoryDb;
    expect(db.prepare("SELECT status, decided_by, published_entry_id FROM mem_admissions WHERE proposal_id = ?").get(proposalId))
      .toEqual({ status: "proposed", decided_by: null, published_entry_id: null });
    expect(db.prepare("SELECT 1 FROM mem_admission_edits WHERE proposal_id = ?").all(proposalId)).toHaveLength(0);
    expect(db.prepare("SELECT 1 FROM mem_entries WHERE scope_id = ?").all(scopeId)).toHaveLength(0);
  });

  it("keeps D-01 default-human delegation when kind and verification are omitted", () => {
    const proposalId = readyProposal();
    const result = accepted(engine.delegateEvolutionProposalToAi({ proposalId, actorId: "owner" }));
    expect(result.proposal.aiDelegation).toMatchObject({ authorizedBy: "owner", status: "pending", taskId: result.taskId });
    expect(audit("evolution.ai_delegate", proposalId)).toMatchObject({
      decision: "allow", actor_kind: "human", actor_id: "owner", delegation_ref: result.authorizationId,
    });
  });

  function pendingApproval() {
    return accepted(engine.requestOutboundApproval({
      executorId: "d02-executor", summary: "确认交付摘要", requestedBy: "worker:author",
    })).approvalId;
  }

  it.each(["approved", "rejected"] as const)("persists the audited reviewer for a high-risk decision: %s", (decision) => {
    const approvalId = pendingApproval();
    accepted(engine.decideHighRiskApproval({
      approvalId, decision, actorId: "raw-owner", humanApprovalVerified: true, attribution: { actorId: " human:reviewer " },
    }));
    const row = audit(decision === "approved" ? "approval.high_risk.approve" : "approval.high_risk.reject", approvalId);
    expect(row).toMatchObject({
      decision: decision === "approved" ? "allow" : "deny", actor_id: "human:reviewer", on_behalf_of: "human:reviewer",
      recorded_by: "panel:human_gate", delegation_ref: `approval:${approvalId}`,
    });
    expect(storage.controlDb.prepare("SELECT status, decided_by, requested_by FROM sf_approvals WHERE approval_id = ?").get(approvalId))
      .toEqual({ status: decision, decided_by: row.actor_id, requested_by: "worker:author" });
  });

  it("leaves the approval pending when the reviewer is unverified", () => {
    const approvalId = pendingApproval();
    const result = engine.decideHighRiskApproval({
      approvalId, decision: "approved", actorId: "raw-owner", attribution: { actorId: owner }, humanApprovalVerified: false,
    });
    expect(result).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(audit("approval.high_risk.approve", approvalId)).toMatchObject({ actor_id: owner, decision: "deny", event_id: null });
    expect(storage.controlDb.prepare("SELECT status, decided_by FROM sf_approvals WHERE approval_id = ?").get(approvalId))
      .toEqual({ status: "pending", decided_by: null });
  });
});
