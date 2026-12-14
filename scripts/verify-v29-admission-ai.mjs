#!/usr/bin/env node
/**
 * v2.9 Admission Review Enhancement verification (`scripts/verify-v29-admission-ai.mjs`).
 *
 * Covers:
 *  A. Human adoption with optional "录入说明" (appended to published memory body, preserved on admission).
 *  B. AI delegation human gate (only transport-verified human owner click may authorize).
 *  C. Owner-authorized AI judge flow: pending → finalize adopt/reject with four-slot attribution,
 *     worker authorshiip of the memory entry, and `ai_delegation_json` settlement.
 *  D. Parked AI task reconciliation → delegation marked failed → re-delegation allowed.
 *  E. Admission judge verdict parser boundaries (invalid action / missing reason / non-JSON → reject).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { PLUGIN_DIR } from "./toolchain.mjs";

const host = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const parseAdmissionJudgeVerdict = host.parseAdmissionJudgeVerdict;
assert.equal(typeof parseAdmissionJudgeVerdict, "function", "lib must export parseAdmissionJudgeVerdict");

// ── E. Parser boundaries ─────────────────────────────────────────────────────
{
  const ok1 = parseAdmissionJudgeVerdict('{"action":"ADOPT","reason":"技术判断正确，边界清楚","confidence":88}');
  assert.equal(ok1.ok, true);
  assert.equal(ok1.data.action, "adopt");
  assert.equal(ok1.data.confidence, 88);
  const ok2 = parseAdmissionJudgeVerdict('```json\n{"action":"reject","reason":"证据不足"}\n```');
  assert.equal(ok2.ok, true);
  assert.equal(ok2.data.action, "reject");
  assert.equal(ok2.data.confidence, null);
  for (const [label, raw] of [
    ["invalid action", '{"action":"maybe","reason":"x"}'],
    ["missing reason", '{"action":"adopt","confidence":80}'],
    ["non-json", "我认为应该采纳"],
    ["array", "[1,2,3]"],
  ]) {
    const bad = parseAdmissionJudgeVerdict(raw);
    assert.equal(bad.ok, false, `parser must reject: ${label}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "sf-v29-admission-"));
const handle = host.applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
const engine = handle.engine;

function proposeReady(scope, title, body) {
  const r = engine.proposeEvolutionItem({
    scopeId: scope,
    kind: "lesson",
    title,
    body,
    proposedBy: "worker:v29test",
    proposerKind: "worker",
    autoPreflight: true,
  });
  assert.equal(r.ok, true, `propose failed: ${r.code ?? ""} ${r.message ?? ""}`);
  assert.equal(r.data.readyState, "ready", `expected ready proposal in fresh scope ${scope}, got ${r.data.readyState}`);
  return r.data;
}

try {
  // ── A. Human adoption + 录入说明 appended to published memory body ────────
  const B1 = "原始正文甲：遇到不确定的技术问题，先查证权威资料再下结论，不要把猜测当成事实，也不要把过时经验直接套用到新版本。";
  const p1 = proposeReady("v29测试甲", "提案甲：先查证再下结论", B1);
  const adopt1 = engine.adoptEvolutionProposal({
    proposalId: p1.proposalId,
    actorId: "owner",
    admissionNote: "  这条适用于旧版本，请在新版本核实。  ",
  });
  assert.equal(adopt1.ok, true, `human adopt with note failed: ${adopt1.message ?? ""}`);
  assert.equal(adopt1.data.wasEdited, true, "appending 录入说明 must count as an edited adoption (same channel)");
  const m1 = engine.getMemoryDetail(adopt1.data.publishedEntryId);
  assert.equal(m1.ok, true);
  assert.ok(m1.data.body.startsWith(B1), "original body must stay intact at the front");
  assert.ok(
    m1.data.body.endsWith("\n\n录入说明：这条适用于旧版本，请在新版本核实。"),
    `录入说明 must be appended to published memory body, got: ${JSON.stringify(m1.data.body)}`,
  );
  assert.equal(m1.data.title, "提案甲：先查证再下结论");
  const after1 = engine.getEvolutionProposal(p1.proposalId).data;
  assert.equal(after1.status, "published");
  assert.equal(after1.admissionNote, "这条适用于旧版本，请在新版本核实。");

  // ── B. Human gate: only verified human owner may authorize AI ────────────
  const B2 = "原始正文乙：纯技术条目应先核对官方文档与版本边界，确认输入输出约束与异常路径，再决定是否值得作为长期记忆入库。";
  const p2 = proposeReady("v29测试乙", "提案乙：纯技术条目的判断", B2);
  const botDel = engine.delegateEvolutionProposalToAi({
    proposalId: p2.proposalId,
    actorId: "worker:fake",
    actorKind: "worker",
    humanApprovalVerified: true,
  });
  assert.equal(botDel.ok, false);
  assert.equal(botDel.code, "HUMAN_GATE_REQUIRED");
  const unverified = engine.delegateEvolutionProposalToAi({
    proposalId: p2.proposalId,
    actorId: "owner",
    actorKind: "human",
    humanApprovalVerified: false,
  });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.code, "HUMAN_GATE_REQUIRED");

  // ── C. Valid delegation → pending → finalize adopt with four-slot trace ──
  const del2 = engine.delegateEvolutionProposalToAi({
    proposalId: p2.proposalId,
    actorId: "owner",
    actorKind: "human",
    humanApprovalVerified: true,
  });
  assert.equal(del2.ok, true, `delegate failed: ${del2.message ?? ""}`);
  assert.match(del2.data.authorizationId, /^aid_/, "authorization id must use canonical aid_ prefix");
  assert.match(del2.data.taskId, /^ait_/);
  const item2 = engine.getEvolutionInbox().data.ready.find((p) => p.proposalId === p2.proposalId);
  assert.ok(item2, "pending-delegation proposal must remain visible in ready queue");
  assert.equal(item2.aiDelegation?.status, "pending");
  assert.equal(item2.aiDelegation?.authorizationId, del2.data.authorizationId);
  const dup = engine.delegateEvolutionProposalToAi({
    proposalId: p2.proposalId,
    actorId: "owner",
    actorKind: "human",
    humanApprovalVerified: true,
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, "AI_JUDGING", "duplicate click while AI task still queued/running must be refused");

  const fin2 = engine.finalizeAiDelegatedAdmission({
    proposalId: p2.proposalId,
    authorizationId: del2.data.authorizationId,
    taskId: del2.data.taskId,
    decision: "adopt",
    reason: "技术判断成立且边界清楚",
    confidence: 92,
    modelUsed: "test/model-x",
  });
  assert.equal(fin2.ok, true, `finalize adopt failed: ${fin2.message ?? ""}`);
  assert.equal(fin2.data.decision, "adopt");
  assert.ok(fin2.data.publishedEntryId);
  const after2 = engine.getEvolutionProposal(p2.proposalId).data;
  assert.equal(after2.status, "published");
  assert.equal(after2.aiDelegation?.status, "done");
  assert.equal(after2.aiDelegation?.decision, "adopt");
  assert.equal(after2.aiDelegation?.reason, "技术判断成立且边界清楚");
  assert.equal(after2.aiDelegation?.confidence, 92);
  assert.equal(after2.aiDelegation?.modelUsed, "test/model-x");
  assert.equal(after2.aiDelegation?.authorizationId, del2.data.authorizationId);
  const m2 = engine.getMemoryDetail(fin2.data.publishedEntryId);
  assert.equal(m2.ok, true);
  assert.equal(m2.data.body, B2, "AI adopt without edits must publish the original body unchanged");

  const audits2 = engine.listAudits(300).data;
  const delAudit = audits2.find((a) => a.action === "evolution.ai_delegate" && a.targetId === p2.proposalId && a.decision === "allow");
  assert.ok(delAudit, "must audit the human authorization");
  assert.equal(delAudit.actorKind, "human");
  assert.equal(delAudit.actorId, "owner");
  assert.equal(delAudit.delegationRef, del2.data.authorizationId);
  const adoptAudit = audits2.find((a) => a.action === "evolution.adopt" && a.targetId === p2.proposalId);
  assert.ok(adoptAudit, "must audit the AI-delegated adoption");
  assert.equal(adoptAudit.actorKind, "worker", "actor must be the real worker, never forged as human");
  assert.equal(adoptAudit.actorId, `worker:${del2.data.taskId}`);
  assert.equal(adoptAudit.onBehalfOf, "human:owner");
  assert.equal(adoptAudit.recordedBy, "worker:admission-judge");
  assert.equal(adoptAudit.delegationRef, del2.data.authorizationId);
  assert.ok(adoptAudit.reason.startsWith("ai_delegated:"));
  assert.ok(!/^human:/.test(adoptAudit.actorId), "AI actor id must never masquerade as human");

  // DB-level checks: worker authorship + memory migration columns + task kind.
  {
    const memDb = new DatabaseSync(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const cols = memDb.prepare("PRAGMA table_info(mem_admissions)").all().map((c) => String(c.name));
      assert.ok(cols.includes("admission_note"), "memory v7 must add mem_admissions.admission_note");
      assert.ok(cols.includes("ai_delegation_json"), "memory v7 must add mem_admissions.ai_delegation_json");
      const entry = memDb.prepare("SELECT created_by_kind, created_by_id, body FROM mem_entries WHERE entry_id = ?").get(fin2.data.publishedEntryId);
      assert.ok(entry, "published memory entry must exist");
      assert.equal(String(entry.created_by_kind), "worker");
      assert.equal(String(entry.created_by_id), `worker:${del2.data.taskId}`);
      assert.equal(String(entry.body), B2);
    } finally {
      memDb.close();
    }
    const ctlDb = new DatabaseSync(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const task = ctlDb.prepare("SELECT kind FROM sf_ai_tasks WHERE task_id = ?").get(del2.data.taskId);
      assert.ok(task, "admission_judge task must be enqueued");
      assert.equal(String(task.kind), "admission_judge");
    } finally {
      ctlDb.close();
    }
  }

  // ── D. AI reject path + attribution ───────────────────────────────────────
  const B3 = "原始正文丙：某条被广泛引用的配置优化说法缺少可复现的基准数据，且可能只适用于特定版本，不应直接作为通用结论采纳。";
  const p3 = proposeReady("v29测试丙", "提案丙：证据不足的技术断言", B3);
  const del3 = engine.delegateEvolutionProposalToAi({
    proposalId: p3.proposalId,
    actorId: "owner",
    actorKind: "human",
    humanApprovalVerified: true,
  });
  assert.equal(del3.ok, true);
  const fin3 = engine.finalizeAiDelegatedAdmission({
    proposalId: p3.proposalId,
    authorizationId: del3.data.authorizationId,
    taskId: del3.data.taskId,
    decision: "reject",
    reason: "证据不足且可能过时",
    confidence: 71,
    modelUsed: "test/model-y",
  });
  assert.equal(fin3.ok, true, `finalize reject failed: ${fin3.message ?? ""}`);
  assert.equal(fin3.data.decision, "reject");
  assert.equal(fin3.data.publishedEntryId, null);
  const after3 = engine.getEvolutionProposal(p3.proposalId).data;
  assert.equal(after3.status, "rejected");
  assert.equal(after3.aiDelegation?.status, "done");
  assert.equal(after3.aiDelegation?.decision, "reject");
  const rejectAudit = engine.listAudits(300).data.find((a) => a.action === "evolution.reject" && a.targetId === p3.proposalId);
  assert.ok(rejectAudit, "must audit the AI-delegated rejection");
  assert.equal(rejectAudit.actorKind, "worker");
  assert.equal(rejectAudit.actorId, `worker:${del3.data.taskId}`);
  assert.equal(rejectAudit.onBehalfOf, "human:owner");
  assert.equal(rejectAudit.recordedBy, "worker:admission-judge");
  assert.equal(rejectAudit.delegationRef, del3.data.authorizationId);

  // ── E. Parked AI task → delegation becomes failed → re-delegation allowed ─
  const B4 = "原始正文丁：在后台评判模型偶发输出异常时，应保留待拍板提案并允许所有者重新授权，而不是让卡片永久停留在判断中。";
  const p4 = proposeReady("v29测试丁", "提案丁：可重试的授权", B4);
  const del4 = engine.delegateEvolutionProposalToAi({
    proposalId: p4.proposalId,
    actorId: "owner",
    actorKind: "human",
    humanApprovalVerified: true,
  });
  assert.equal(del4.ok, true);
  engine.parkAiTask(del4.data.taskId, "invalid_admission_judge_output", { test: true });
  const item4 = engine.getEvolutionInbox().data.ready.find((p) => p.proposalId === p4.proposalId);
  assert.ok(item4, "proposal must stay in ready queue after failed AI attempt");
  assert.equal(item4.aiDelegation?.status, "failed");
  assert.ok(String(item4.aiDelegation?.error ?? "").includes("invalid_admission_judge_output"));
  const del4b = engine.delegateEvolutionProposalToAi({
    proposalId: p4.proposalId,
    actorId: "owner",
    actorKind: "human",
    humanApprovalVerified: true,
  });
  assert.equal(del4b.ok, true, `re-delegation after failed task must succeed: ${del4b.message ?? ""}`);
  assert.notEqual(del4b.data.authorizationId, del4.data.authorizationId);
  const staleFinalize = engine.finalizeAiDelegatedAdmission({
    proposalId: p4.proposalId,
    authorizationId: del4.data.authorizationId,
    taskId: del4.data.taskId,
    decision: "adopt",
    reason: "旧授权不得生效",
  });
  assert.equal(staleFinalize.ok, false, "a stale authorization must never settle the proposal");
  const fin4b = engine.finalizeAiDelegatedAdmission({
    proposalId: p4.proposalId,
    authorizationId: del4b.data.authorizationId,
    taskId: del4b.data.taskId,
    decision: "reject",
    reason: "重新授权后仍判定证据不足",
    confidence: 60,
    modelUsed: "test/model-z",
  });
  assert.equal(fin4b.ok, true, `re-authorized finalize failed: ${fin4b.message ?? ""}`);
  assert.equal(engine.getEvolutionProposal(p4.proposalId).data.status, "rejected");

  console.log("verify-v29-admission-ai PASS (6 checks: parser, note-adopt, gate, AI-adopt, AI-reject, stale/retry)");
} finally {
  try {
    if (typeof handle.disposeAsync === "function") await handle.disposeAsync();
    else if (typeof handle.dispose === "function") handle.dispose();
  } catch {}
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {}
}
