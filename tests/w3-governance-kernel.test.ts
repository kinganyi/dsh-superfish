/**
 * Wave-3 ADR-1 GovernanceKernel regressions.
 *
 * Covers the extracted trusted-computing-base primitives directly (fail-closed human gate,
 * attribution envelope, policy-input normalization, audited control transaction, path/redact
 * primitives) and their live callers (policy engine + SuperfishEngine) for behavior equivalence.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertHumanGate,
  hasPathTraversal,
  normalizePolicyInput,
  normalizePolicySubject,
  redactSecrets,
  resolveAttributionEnvelope,
  runAuditedControlTx,
  validateAttributionEnvelope,
  type AttributionEnvelope,
  type GovernanceAuditEntry,
  type GovernanceControlStorage,
  type GovernanceEventEntry,
  type HumanGateSpec,
} from "../src/domain/governance-kernel.ts";
import {
  evaluateSixLayerPolicy,
  policyVeto,
  validateAttributionEnvelope as validateFromPolicy,
  type PolicyView,
  type SixLayerPolicyInput,
} from "../src/domain/executors-policy.ts";
import {
  hasPathTraversal as hasPathTraversalFromPathUtils,
  normalizeConstraintPathKey,
} from "../src/domain/path-utils.ts";
import { redactSecrets as redactSecretsFromHashchain } from "../src/domain/events-hashchain.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

const HUMAN_ATTR: AttributionEnvelope = {
  actorKind: "human",
  actorId: "owner",
  onBehalfOf: "human:owner",
  recordedBy: "panel:policies",
  delegationRef: "human_gate:policy.create",
};

function createAuditedStorage(options: { failEvent?: boolean; failAudit?: boolean } = {}) {
  const state = {
    events: [] as GovernanceEventEntry[],
    audits: [] as GovernanceAuditEntry[],
    txDepth: 0,
    txCalls: 0,
    committed: 0,
    rolledBack: 0,
  };
  const storage: GovernanceControlStorage = {
    runControlTx<T>(fn: () => T): T {
      if (state.txDepth > 0) return fn();
      state.txDepth += 1;
      state.txCalls += 1;
      const eventsBefore = state.events.length;
      const auditsBefore = state.audits.length;
      try {
        const out = fn();
        state.committed += 1;
        return out;
      } catch (err) {
        state.events.length = eventsBefore;
        state.audits.length = auditsBefore;
        state.rolledBack += 1;
        throw err;
      } finally {
        state.txDepth -= 1;
      }
    },
    appendEvent(params) {
      if (options.failEvent) throw new Error("event write failed");
      state.events.push(params);
      return { eventId: `event_test_${state.events.length}` };
    },
    appendAudit(params) {
      if (options.failAudit) throw new Error("audit write failed");
      state.audits.push(params);
      return { auditId: `audit_test_${state.audits.length}` };
    },
  };
  return { storage, state };
}

const GATE: HumanGateSpec = {
  action: "policy.create",
  targetKind: "policy",
  targetId: "pol_target_1",
  denyMessage: "policy creation requires the verified human owner",
};

describe("attribution envelope (moved to kernel; re-exported from executors-policy)", () => {
  it("keeps the exact re-export identity for public callers", () => {
    expect(validateFromPolicy).toBe(validateAttributionEnvelope);
    expect(hasPathTraversalFromPathUtils).toBe(hasPathTraversal);
    expect(redactSecretsFromHashchain).toBe(redactSecrets);
  });

  it("rejects missing envelopes and missing slots with the original reasons", () => {
    expect(validateAttributionEnvelope(undefined)).toEqual({
      ok: false,
      reason: "缺少四格归属留痕信封（actor / onBehalfOf / recordedBy / delegationRef）",
      missingSlots: ["actorId", "onBehalfOf", "recordedBy", "delegationRef"],
    });
    // Default validation only requires actorId + recordedBy (unchanged legacy semantics).
    expect(validateAttributionEnvelope({ actorKind: "human", actorId: "owner", recordedBy: "panel:x" })).toEqual({
      ok: true,
    });
    const missingRecordedBy = validateAttributionEnvelope({ actorKind: "human", actorId: "owner" });
    expect(missingRecordedBy.ok).toBe(false);
    expect(missingRecordedBy.missingSlots).toEqual(["recordedBy"]);
    const partial = validateAttributionEnvelope(
      { actorKind: "human", actorId: "owner", recordedBy: "panel:x" },
      { requireAllFourSlots: true },
    );
    expect(partial.ok).toBe(false);
    expect(partial.missingSlots).toEqual(["onBehalfOf", "delegationRef"]);
    expect(partial.reason).toContain("onBehalfOf, delegationRef");
    const allFour = validateAttributionEnvelope(HUMAN_ATTR, { requireAllFourSlots: true });
    expect(allFour).toEqual({ ok: true });
  });

  it("rejects a non-human claiming a human: actor id", () => {
    const res = validateAttributionEnvelope({
      actorKind: "bot",
      actorId: "human:owner",
      recordedBy: "tool:x",
      onBehalfOf: "human:owner",
      delegationRef: "ref",
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("伪造 human: 前缀");
  });

  it("resolves defaults and override precedence exactly as the engine helper did", () => {
    expect(
      resolveAttributionEnvelope({ actorKind: "human", actorId: "  Human:Owner ", recordedBy: "panel:settings" }),
    ).toEqual({
      actorKind: "human",
      actorId: "Human:Owner",
      onBehalfOf: "human:Owner",
      recordedBy: "panel:settings",
      delegationRef: null,
    });
    expect(
      resolveAttributionEnvelope({ actorKind: "bot", actorId: "bot_x", recordedBy: "   ", delegationRef: "d1" }),
    ).toEqual({ actorKind: "bot", actorId: "bot_x", onBehalfOf: null, recordedBy: "domain:engine", delegationRef: "d1" });
    expect(
      resolveAttributionEnvelope({
        actorKind: "human",
        actorId: "ignored",
        recordedBy: "panel:x",
        override: { actorKind: "bot", actorId: "worker:w1", onBehalfOf: null, recordedBy: "tool:y", delegationRef: null },
      }),
    ).toEqual({ actorKind: "bot", actorId: "worker:w1", onBehalfOf: null, recordedBy: "tool:y", delegationRef: null });
    expect(
      resolveAttributionEnvelope({ actorKind: "human", actorId: "   ", recordedBy: "panel:x" }),
    ).toEqual({ actorKind: "human", actorId: "unknown", onBehalfOf: "human:unknown", recordedBy: "panel:x", delegationRef: null });
  });
});

describe("kernel extensions for remaining control transactions", () => {
  it("assertHumanGate separates denyReason from the public message and preserves legacy silent four-slot denial", () => {
    const { storage, state } = createAuditedStorage();
    const res = assertHumanGate(storage, { actorId: "owner", actorKind: "human" }, {
      ...GATE,
      denyMessage: "public gate message",
      denyReason: "legacy audit reason",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.result.message).toBe("public gate message");
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({ decision: "deny", reason: "legacy audit reason" });

    const silent = createAuditedStorage();
    const denied = assertHumanGate(
      silent.storage,
      {
        actorId: "owner",
        actorKind: "human",
        humanApprovalVerified: true,
        attribution: { ...HUMAN_ATTR, onBehalfOf: "   " },
      },
      { ...GATE, auditIncompleteAttribution: false },
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.result.code).toBe("POLICY_DENIED");
      expect(denied.result.message).toContain("onBehalfOf");
    }
    expect(silent.state.audits).toHaveLength(0);
  });

  it("runAuditedControlTx writes multiple ordered events and additional audits on one trace/first eventId", () => {
    const { storage, state } = createAuditedStorage();
    const out = runAuditedControlTx(
      storage,
      {
        attr: HUMAN_ATTR,
        audit: (r) => ({ action: "primary.action", targetKind: "thing", targetId: r.id, reason: "primary" }),
        events: (r) => [
          { type: "thing.first", subject: { kind: "thing", id: r.id }, payload: { n: 1 }, refs: [{ kind: "thing", id: r.id }] },
          { type: "thing.second", subject: { kind: "thing", id: r.id }, payload: { n: 2 }, refs: [{ kind: "thing", id: r.id }] },
        ],
        additionalAudits: (_r, eventId, traceId) => [
          { action: "extra.action", targetKind: "thing", targetId: "extra_1", reason: `linked:${String(eventId)}:${traceId}` },
        ],
      },
      () => ({ id: "thing_1" }),
    );
    expect(out).toEqual({ id: "thing_1" });
    expect(state.events.map((e) => e.type)).toEqual(["thing.first", "thing.second"]);
    expect(state.events[0].traceId).toBe(state.events[1].traceId);
    expect(state.events[0].traceId).toBe(state.audits[0].traceId);
    expect(state.audits.map((a) => a.action)).toEqual(["primary.action", "extra.action"]);
    expect(state.audits.every((a) => a.eventId === "event_test_1")).toBe(true);
    expect(state.audits.every((a) => a.traceId === state.events[0].traceId)).toBe(true);
    expect(state.audits[1]).toMatchObject({
      targetId: "extra_1",
      onBehalfOf: HUMAN_ATTR.onBehalfOf,
      recordedBy: HUMAN_ATTR.recordedBy,
      delegationRef: HUMAN_ATTR.delegationRef,
    });
  });

  it("runAuditedControlTx rolls back business writes, all events and extra audits when a later audit fails", () => {
    const state = {
      events: [] as GovernanceEventEntry[],
      audits: [] as GovernanceAuditEntry[],
      business: null as string | null,
      rolledBack: 0,
      auditCalls: 0,
    };
    const storage: GovernanceControlStorage = {
      runControlTx<T>(fn: () => T): T {
        const e0 = state.events.length;
        const a0 = state.audits.length;
        const b0 = state.business;
        try {
          return fn();
        } catch (err) {
          state.events.length = e0;
          state.audits.length = a0;
          state.business = b0;
          state.rolledBack += 1;
          throw err;
        }
      },
      appendEvent(params) {
        state.events.push(params);
        return { eventId: `evt_${state.events.length}` };
      },
      appendAudit(params) {
        state.auditCalls += 1;
        if (state.auditCalls === 2) throw new Error("second audit failed");
        state.audits.push(params);
        return { auditId: `aud_${state.audits.length}` };
      },
    };
    expect(() =>
      runAuditedControlTx(
        storage,
        {
          attr: HUMAN_ATTR,
          audit: () => ({ action: "first", targetKind: "x", targetId: "x", reason: "first" }),
          events: () => [
            { type: "x.first", subject: { kind: "x", id: "x" }, payload: {}, refs: [{ kind: "x", id: "x" }] },
            { type: "x.second", subject: { kind: "x", id: "x" }, payload: {}, refs: [{ kind: "x", id: "x" }] },
          ],
          additionalAudits: () => [{ action: "second", targetKind: "x", targetId: "x", reason: "second" }],
        },
        () => {
          state.business = "written";
          return { id: "x" };
        },
      ),
    ).toThrow("second audit failed");
    expect(state.business).toBeNull();
    expect(state.events).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
    expect(state.rolledBack).toBe(1);
  });
});

describe("live engine equivalence after remaining kernel adoption", () => {
  const liveFakeCtx = {
    on: () => () => {},
    get: () => undefined,
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
  type LiveAudit = Record<string, any>;
  type LiveEvent = Record<string, any>;
  function startEngine(tag: string) {
    const dir = mkdtempSync(join(tmpdir(), `sf-w3-kernel-adopt-${tag}-`));
    const handle = applyForTest(liveFakeCtx as never, { dataDir: dir, aiWorkerEnabled: false });
    cleanup.push(() => {
      try {
        handle.dispose();
      } catch {
        /* best effort */
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
      } catch {
        /* best effort on Windows */
      }
    });
    return { dir, engine: handle.engine };
  }
  function readControl(dir: string) {
    const db = new DatabaseSync(join(dir, "control.sqlite"), { readOnly: true });
    return {
      db,
      audits(action: string, decision: "allow" | "deny" = "allow"): LiveAudit[] {
        return db.prepare(
          "SELECT action, actor_kind, actor_id, target_kind, target_id, decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit WHERE action = ? AND decision = ? ORDER BY rowid",
        ).all(action, decision) as LiveAudit[];
      },
      events(): LiveEvent[] {
        return db.prepare("SELECT seq, event_id, type, trace, actor, subject, payload FROM sf_events ORDER BY seq").all() as LiveEvent[];
      },
    };
  }
  const traceIdOf = (event: LiveEvent): string => {
    try {
      return String((JSON.parse(String(event.trace)) as { trace_id?: unknown }).trace_id ?? "");
    } catch {
      return "";
    }
  };
  function expectAuditEventTrace(
    control: ReturnType<typeof readControl>,
    audit: LiveAudit,
    expectedTypes: readonly string[],
  ): void {
    const events = control.events().filter((e) => traceIdOf(e) === String(audit.trace_id));
    expect(events.map((e) => e.type)).toEqual(expectedTypes);
    expect(audit.event_id).toBe(events[0].event_id);
    expect(audit.recorded_by).toBeTruthy();
  }

  it("routes KR definition, proposal, delivery, withdraw, reject, accept, reopen, reverify and retire tx through the kernel with equal trails", () => {
    const { dir, engine: e } = startEngine("kr");
    const def = (over: Record<string, unknown> = {}) => ({
      title: "W3 内核 KR",
      deliverable: "一份可核验的交付文件链接",
      visibleOutcome: "可打开的页面",
      acceptance: "Owner 打开链接确认内容完整",
      requiredKinds: ["link"],
      ...over,
    });
    const proj = e.createProject({ name: "W3 内核 KR 项目", type: "code" }, "owner");
    expect(proj.ok).toBe(true);
    if (!proj.ok) return;
    const pkey = proj.data.key;
    try {
      const noFlag = e.createKeyResult({ projectKey: pkey, ...def(), actorId: "owner" });
      expect(noFlag).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      const bot = e.createKeyResult({ projectKey: pkey, ...def(), actorId: "bot_w3", actorKind: "bot", humanApprovalVerified: true });
      expect(bot).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      const tool = e.createKeyResult({
        projectKey: pkey, ...def(), actorId: "owner", actorKind: "human", humanApprovalVerified: true,
        attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "tool:fake_create", delegationRef: "human_gate:project.kr.create" },
      });
      expect(tool).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      const missing = e.createKeyResult({
        projectKey: pkey, ...def(), actorId: "owner", actorKind: "human", humanApprovalVerified: true,
        attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "", recordedBy: "panel:human_gate", delegationRef: "human_gate:project.kr.create" },
      });
      expect(missing).toMatchObject({ ok: false, code: "POLICY_DENIED" });
      expect(e.listKeyResultProposals(pkey).data).toHaveLength(0);

      const control = readControl(dir);
      try {
        const createAudit = control.audits("project.kr.create", "allow")[0];
        expect(createAudit).toBeUndefined();
        const created = e.createKeyResult({ projectKey: pkey, ...def(), actorId: "owner", actorKind: "human", humanApprovalVerified: true });
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        const krId = created.data.krId;

        const createdAudit = control.audits("project.kr.create", "allow").at(-1)!;
        expect(createdAudit).toMatchObject({
          actor_kind: "human", actor_id: "owner", on_behalf_of: "human:owner",
          recorded_by: "panel:human_gate", delegation_ref: "human_gate:project.kr.create",
          target_kind: "key_result", target_id: krId, decision: "allow",
        });
        expectAuditEventTrace(control, createdAudit, ["project.kr_created"]);
        const denyCreate = control.audits("project.kr.create", "deny");
        expect(denyCreate.length).toBeGreaterThanOrEqual(3);
        expect(denyCreate.some((a) => String(a.reason).includes("ATTRIBUTION_INCOMPLETE"))).toBe(true);

        // bot proposal → owner approval emits two events on one trace; audit points at the first.
        const proposed = e.proposeKeyResult({
          projectKey: pkey, krId, baseVersion: 1, ...def({ title: "W3 内核 KR v2 提案" }),
          actorId: "bot_pm_w3", actorKind: "bot", proposedByKind: "bot",
        });
        expect(proposed.ok).toBe(true);
        if (!proposed.ok) return;
        const approved = e.approveKeyResultProposal({
          proposalId: proposed.data.proposalId, actorId: "owner", actorKind: "human", humanApprovalVerified: true,
        });
        expect(approved.ok).toBe(true);
        if (!approved.ok) return;
        const approveAudit = control.audits("project.kr.approve", "allow").at(-1)!;
        expectAuditEventTrace(control, approveAudit, ["project.kr_proposal_approved", "project.kr_definition_edited"]);
        let version = approved.data.keyResult.version;

        const edited = e.updateKeyResultDefinition({
          krId, projectKey: pkey, baseVersion: version, edits: { title: "W3 内核 KR 直接编辑" },
          actorId: "owner", actorKind: "human", humanApprovalVerified: true,
        });
        expect(edited.ok).toBe(true);
        if (!edited.ok) return;
        version = edited.data.version;
        expectAuditEventTrace(control, control.audits("project.kr.update", "allow").at(-1)!, ["project.kr_definition_edited"]);

        const link = "https://example.com/w3-kernel/kr-evidence";
        const sub1 = e.submitKeyResultDelivery({ projectKey: pkey, krId, kind: "link", target: link, note: "first", actorId: "owner", humanApprovalVerified: true });
        expect(sub1.ok).toBe(true);
        if (!sub1.ok) return;
        const d1 = sub1.data.delivery.deliveryId;
        expectAuditEventTrace(control, control.audits("project.kr_delivery.submit", "allow").at(-1)!, [
          "project.kr_delivery_submitted", "project.kr_delivery_verified",
        ]);

        const withdrawn = e.withdrawKeyResultDelivery({ deliveryId: d1, actorId: "owner", humanApprovalVerified: true });
        expect(withdrawn.ok).toBe(true);
        expect(withdrawn.ok && withdrawn.data.delivery.lifecycle).toBe("withdrawn");
        expectAuditEventTrace(control, control.audits("project.kr_delivery.withdraw", "allow").at(-1)!, ["project.kr_delivery_withdrawn"]);

        const sub2 = e.submitKeyResultDelivery({ projectKey: pkey, krId, kind: "link", target: link, note: "second", actorId: "owner", humanApprovalVerified: true });
        expect(sub2.ok).toBe(true);
        if (!sub2.ok) return;
        const d2 = sub2.data.delivery.deliveryId;
        const rejected = e.rejectKeyResultDelivery({ krId, deliveryId: d2, actorId: "owner", note: "需要补充证据", humanApprovalVerified: true });
        expect(rejected.ok).toBe(true);
        const rejAudit = control.audits("project.kr_delivery.reject", "allow").at(-1)!;
        expect(rejAudit.reason).toBeTruthy();
        expectAuditEventTrace(control, rejAudit, ["project.kr_delivery_rejected"]);

        const sub3 = e.submitKeyResultDelivery({ projectKey: pkey, krId, kind: "link", target: link, note: "third", actorId: "owner", humanApprovalVerified: true });
        expect(sub3.ok).toBe(true);
        if (!sub3.ok) return;
        const d3 = sub3.data.delivery.deliveryId;
        const accepted = e.acceptKeyResultDelivery({ krId, deliveryId: d3, actorId: "owner", note: "验收通过", humanApprovalVerified: true });
        expect(accepted.ok).toBe(true);
        expect(accepted.ok && accepted.data.achieved).toBe(true);
        expectAuditEventTrace(control, control.audits("project.kr_delivery.accept", "allow").at(-1)!, [
          "project.kr_delivery_accepted", "project.kr_achieved",
        ]);

        const reopened = e.reopenKeyResult({ krId, actorId: "owner", note: "重新开启", humanApprovalVerified: true });
        expect(reopened.ok).toBe(true);
        expectAuditEventTrace(control, control.audits("project.kr.reopen", "allow").at(-1)!, ["project.kr_reopened"]);

        const reverified = e.reverifyKeyResultDelivery({ deliveryId: d3, actorId: "owner", humanApprovalVerified: true });
        expect(reverified.ok).toBe(true);
        expect(reverified.ok && reverified.data.changed).toBe(false);
        expectAuditEventTrace(control, control.audits("project.kr_delivery.reverify", "allow").at(-1)!, ["project.kr_delivery_verified"]);

        const retired = e.retireKeyResult({ krId, actorId: "owner", note: "退役", humanApprovalVerified: true });
        expect(retired.ok).toBe(true);
        expectAuditEventTrace(control, control.audits("project.kr.retire", "allow").at(-1)!, ["project.kr_retired"]);
      } finally {
        control.db.close();
      }
    } finally {
      /* cleanup pushed by startEngine */
    }
  });

  it("routes function publish/rollback/revision-edit tx through kernel, preserving gate denials and audit/event equivalence", () => {
    const { dir, engine: e } = startEngine("functions");
    const created = e.createFunction({
      slug: "w3-kernel-rollback-probe",
      name: "W3 内核回滚探针",
      summary: "验证回滚 CAS、边界恢复与审计",
      status: "published",
      covers: ["v1覆盖"],
      doesNotCover: ["v1排除"],
      body: "回滚探针 v1 正文：先规划分镜节奏与镜头语言。",
    }, "owner");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const fnId = created.data.functionId;
    const v1 = created.data.currentRevisionId!;
    const draft = e.createFunctionRevisionDraft(fnId, {
      body: "回滚探针 v2 正文：先规划分镜节奏与镜头语言并补充复核。",
      whyChange: "v2 发布",
      predictionJson: { expectedImpact: "提升一致性", metrics: ["成功率"] },
      covers: ["v2覆盖"],
      doesNotCover: ["v2排除"],
    }, "owner");
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const v2 = draft.data.revisionId;
    expect(e.addFunctionCase(fnId, {
      kind: "golden", sourceKind: "manual", title: "分镜",
      expectedBehavior: "先规划分镜节奏与镜头语言", avoidBehavior: "",
    }, "owner").ok).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(e.recordFunctionOutcome(fnId, true, "live ok", "owner", { actorKind: "human" }).ok).toBe(true);
      expect(e.recordFunctionOutcome(fnId, true, "candidate ok", "owner", { actorKind: "human", revisionId: v2 }).ok).toBe(true);
    }

    const control = readControl(dir);
    try {
      const outcomeAudit = control.audits("function.outcome.record", "allow").at(-1)!;
      expect(outcomeAudit).toMatchObject({ actor_kind: "human", actor_id: "owner", target_kind: "function", target_id: fnId });
      expectAuditEventTrace(control, outcomeAudit, ["function.outcome_recorded"]);

      const bot = e.publishFunctionRevision(v2, "worker:fake", undefined, { actorKind: "worker", humanApprovalVerified: true });
      expect(bot).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      const botDeny = control.audits("function.revision.publish", "deny").at(-1)!;
      expect(botDeny).toMatchObject({
        actor_kind: "worker", actor_id: "worker:fake", target_kind: "function_revision", target_id: v2,
        reason: "职能发布生效属于不可代人门，禁止 AI 或非人类主体签发上线",
      });
      const tool = e.publishFunctionRevision(v2, "owner", undefined, {
        humanApprovalVerified: true,
        attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "tool:fake_publish", delegationRef: "human_gate:function.publish" },
      });
      expect(tool).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      expect(control.audits("function.revision.publish", "deny").at(-1)).toMatchObject({
        recorded_by: "tool:fake_publish", actor_id: "owner", reason: "职能发布生效属于不可代人门，禁止 AI 或非人类主体签发上线",
      });
      const denyCountBeforeIncomplete = control.audits("function.revision.publish", "deny").length;
      const incomplete = e.publishFunctionRevision(v2, "owner", undefined, {
        humanApprovalVerified: true,
        attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "", recordedBy: "panel:human_gate", delegationRef: "human_gate:function.publish" },
      });
      expect(incomplete).toMatchObject({ ok: false, code: "POLICY_DENIED" });
      expect(control.audits("function.revision.publish", "deny").length).toBe(denyCountBeforeIncomplete);
      expect(e.getFunctionDetail(fnId).data.currentRevisionId).toBe(v1);

      // Legacy panel callers without an explicit flag keep working for these three function gates.
      const published = e.publishFunctionRevision(v2, "owner");
      expect(published.ok).toBe(true);
      const publishAudit = control.audits("function.revision.publish", "allow").at(-1)!;
      expect(publishAudit).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "function_revision", target_id: v2,
        reason: "owner_published_rev_2", recorded_by: "panel:human_gate", delegation_ref: "human_gate:function.publish",
        on_behalf_of: "human:owner",
      });
      expectAuditEventTrace(control, publishAudit, ["function.revision_published"]);

      const botRb = e.rollbackFunctionRevision(fnId, v1, v2, "回滚到 v1", "worker:fake", { actorKind: "worker", humanApprovalVerified: true });
      expect(botRb).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      expect(control.audits("function.revision.rollback", "deny").at(-1)).toMatchObject({
        actor_kind: "worker", actor_id: "worker:fake", target_kind: "function_revision", target_id: v1,
        reason: "职能版本回滚属于不可代人门，禁止 AI 或非人类主体执行",
      });
      const rbDenyBefore = control.audits("function.revision.rollback", "deny").length;
      const rbIncomplete = e.rollbackFunctionRevision(fnId, v1, v2, "回滚", "owner", {
        humanApprovalVerified: true,
        attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "panel:human_gate", delegationRef: "" },
      });
      expect(rbIncomplete).toMatchObject({ ok: false, code: "POLICY_DENIED" });
      expect(control.audits("function.revision.rollback", "deny").length).toBe(rbDenyBefore);

      const rolled = e.rollbackFunctionRevision(fnId, v1, v2, "v2 回归异常，恢复 v1", "owner");
      expect(rolled.ok).toBe(true);
      const rbAudit = control.audits("function.revision.rollback", "allow").at(-1)!;
      expect(rbAudit).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "function_revision", target_id: v1,
        reason: "owner_rollback:v2 回归异常，恢复 v1", delegation_ref: "human_gate:function.rollback", on_behalf_of: "human:owner",
      });
      expectAuditEventTrace(control, rbAudit, ["function.revision_rolled_back"]);

      const v3d = e.createFunctionRevisionDraft(fnId, {
        body: "回滚探针 v3 草稿：待编辑。", whyChange: "v3", predictionJson: { expectedImpact: "x", metrics: ["y"] },
      }, "owner");
      expect(v3d.ok).toBe(true);
      if (!v3d.ok) return;
      const edited = e.updateFunctionRevisionDraft(v3d.data.revisionId, { body: "回滚探针 v3 草稿：已编辑完成。" }, "owner");
      expect(edited.ok).toBe(true);
      const editAudit = control.audits("function.revision.edit", "allow").at(-1)!;
      expect(editAudit).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "function_revision", target_id: v3d.data.revisionId,
        reason: "human_draft_edit", recorded_by: "panel:functions",
      });
      expectAuditEventTrace(control, editAudit, ["function.revision_edited"]);
    } finally {
      control.db.close();
    }
  });

  it("routes memory admission, snooze and destructive intent tx through kernel with multi-audit equivalence", () => {
    const { dir, engine: e } = startEngine("admission");
    const proposeReady = (scope: string, title: string, body: string) => {
      const r = e.proposeEvolutionItem({
        scopeId: scope, kind: "lesson", title, body,
        proposedBy: "worker:w3-kernel", proposerKind: "worker", autoPreflight: true,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error(r.message);
      expect(r.data.readyState).toBe("ready");
      return r.data;
    };
    const p1 = proposeReady("w3内核准入甲", "提案甲：先查证再下结论", "原始正文甲：遇到不确定的技术问题，先查证权威资料再下结论，不要把猜测当成事实，也不要把过时经验直接套用到新版本。");
    const denied = e.adoptEvolutionProposal({ proposalId: p1.proposalId, actorId: "bot_w3", actorKind: "bot", humanApprovalVerified: true });
    expect(denied).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    const p2 = proposeReady("w3内核准入乙", "提案乙：先核对官方文档", "原始正文乙：纯技术条目应先核对官方文档与版本边界，确认输入输出约束与异常路径，再决定是否值得作为长期记忆入库。");
    const adopted = e.adoptEvolutionProposal({ proposalId: p1.proposalId, actorId: "owner", actorKind: "human", humanApprovalVerified: true, attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "panel:evolution", delegationRef: "human_gate:evolution.adopt" } });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) return;
    const rejected = e.rejectEvolutionProposal({ proposalId: p2.proposalId, reason: "证据不足", actorId: "owner" });
    expect(rejected.ok).toBe(true);
    const p3 = proposeReady("w3内核准入丙", "提案丙：稍后再议", "原始正文丙：这条提案用于验证稍后处理的四格审计留痕与单事务行为，只需稍后再次查看即可，不需要立即采纳。");
    const snoozed = e.snoozeEvolutionProposal({ proposalId: p3.proposalId, reason: "稍后处理", actorId: "owner" });
    expect(snoozed.ok).toBe(true);
    const bot = e.createBot({ name: "W3 内核记忆 BOT" }, "owner");
    expect(bot.ok).toBe(true);
    if (!bot.ok) return;
    const mem = e.writeMemory({
      botId: bot.data.botId, kind: "lesson", title: "待遗忘的记忆",
      body: "这条记忆仅用于验证破坏性意向的创建与裁决审计。", aiVisible: true,
      createdByKind: "bot", createdById: bot.data.botId,
    });
    expect(mem.ok).toBe(true);
    if (!mem.ok) return;
    const createdIntent = e.createDestructiveIntent({ subjectId: mem.data.entry.entryId, reason: "清理过期记忆", requestedBy: "bot_w3", actorKind: "bot" });
    expect(createdIntent.ok).toBe(true);
    if (!createdIntent.ok) return;
    const botDecide = e.decideDestructiveIntent({ intentId: createdIntent.data.intentId, decision: "reject", actorId: "bot_w3", actorKind: "bot" });
    expect(botDecide).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    const decided = e.decideDestructiveIntent({ intentId: createdIntent.data.intentId, decision: "reject", actorId: "owner", note: "暂不删除", humanApprovalVerified: true });
    expect(decided.ok).toBe(true);

    const control = readControl(dir);
    try {
      const adoptAudit = control.audits("evolution.adopt", "allow").at(-1)!;
      expect(adoptAudit).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "admission", target_id: p1.proposalId,
      });
      const traceEvents = control.events().filter((ev) => traceIdOf(ev) === String(adoptAudit.trace_id));
      expect(traceEvents.map((ev) => ev.type)).toEqual(["evolution.adopted"]);
      const written = control.db.prepare(
        "SELECT action, target_id, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit WHERE action = 'memory.written' AND decision = 'allow' AND trace_id = ? ORDER BY rowid DESC LIMIT 1",
      ).get(adoptAudit.trace_id) as LiveAudit;
      expect(written.target_id).toBe(adopted.data.publishedEntryId);
      expect(written.trace_id).toBe(adoptAudit.trace_id);
      expect(written.event_id).toBe(adoptAudit.event_id);
      expect(written.event_id).toBe(traceEvents[0].event_id);
      expect(written.on_behalf_of).toBeTruthy();
      expect(written.recorded_by).toBe("panel:evolution");
      expect(written.delegation_ref).toBe("human_gate:evolution.adopt");
      const rejectAudit = control.audits("evolution.reject", "deny").at(-1)!;
      expectAuditEventTrace(control, rejectAudit, ["evolution.rejected"]);
      expect(rejectAudit.target_id).toBe(p2.proposalId);
      const snoozeAudit = control.audits("evolution.snooze", "allow").at(-1)!;
      expect(snoozeAudit).toMatchObject({ target_id: p3.proposalId, reason: "稍后处理", event_id: null });
      expect(control.events().some((ev) => traceIdOf(ev) === String(snoozeAudit.trace_id))).toBe(false);
      const intentAudit = control.audits("destructive.intent.create", "allow").at(-1)!;
      expect(intentAudit).toMatchObject({ actor_kind: "bot", actor_id: "bot_w3", target_kind: "destructive_intent", target_id: createdIntent.data.intentId });
      expectAuditEventTrace(control, intentAudit, ["destructive_intent.created"]);
      const decidedAudit = control.audits("destructive.intent.decide", "deny").at(-1)!;
      expect(decidedAudit).toMatchObject({ target_id: createdIntent.data.intentId, reason: "暂不删除", actor_kind: "human", actor_id: "owner" });
      expectAuditEventTrace(control, decidedAudit, ["destructive_intent.decided"]);
    } finally {
      control.db.close();
    }
  });

  it("rolls back a migrated KR delivery-withdraw transaction when the kernel audit write throws", () => {
    const { dir, engine: e } = startEngine("rollback");
    const proj = e.createProject({ name: "W3 回滚事务", type: "code" }, "owner");
    expect(proj.ok).toBe(true);
    if (!proj.ok) return;
    const created = e.createKeyResult({
      projectKey: proj.data.key, title: "回滚用 KR", deliverable: "可核验链接", visibleOutcome: "页面",
      acceptance: "人工验收", requiredKinds: ["link"], actorId: "owner", humanApprovalVerified: true,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const sub = e.submitKeyResultDelivery({
      projectKey: proj.data.key, krId: created.data.krId, kind: "link",
      target: "https://example.com/w3-kernel/rollback", actorId: "owner", humanApprovalVerified: true,
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;
    const deliveryId = sub.data.delivery.deliveryId;
    const storage = (e as unknown as {
      storage: { appendAudit: (p: Record<string, unknown>) => unknown };
    }).storage;
    const original = storage.appendAudit;
    let injected = false;
    storage.appendAudit = (p: Record<string, unknown>) => {
      if (!injected && p.action === "project.kr_delivery.withdraw") {
        injected = true;
        throw new Error("injected audit write failure");
      }
      return original.call(storage, p);
    };
    try {
      const before = readControl(dir);
      const counts = (c: ReturnType<typeof readControl>) => ({
        events: Number((c.db.prepare("SELECT COUNT(*) AS n FROM sf_events").get() as { n: number }).n),
        audits: Number((c.db.prepare("SELECT COUNT(*) AS n FROM sf_audit").get() as { n: number }).n),
      });
      const c0 = counts(before);
      before.db.close();
      const failed = e.withdrawKeyResultDelivery({ deliveryId, actorId: "owner", humanApprovalVerified: true });
      expect(injected).toBe(true);
      expect(failed).toMatchObject({ ok: false, code: "KR_WITHDRAW_FAILED" });
      expect(failed.ok ? "" : failed.message).toContain("injected audit write failure");
      const after = readControl(dir);
      try {
        expect(counts(after)).toEqual(c0);
        expect(e.getKeyResultDelivery(deliveryId).data?.lifecycle).toBe("submitted");
        expect(e.getKeyResult(created.data.krId).data?.lifecycle).toBe("pending_acceptance");
      } finally {
        after.db.close();
      }
    } finally {
      storage.appendAudit = original;
    }
  });
});

describe("assertHumanGate (fail-closed, deny-audited)", () => {
  it("passes only a verified human with all four slots and writes no audit by itself", () => {
    const { storage, state } = createAuditedStorage();
    const res = assertHumanGate(storage, { actorId: "owner", actorKind: "human", humanApprovalVerified: true }, GATE);
    expect(res).toEqual({
      ok: true,
      attr: {
        actorKind: "human",
        actorId: "owner",
        onBehalfOf: "human:owner",
        recordedBy: "panel:human_gate",
        delegationRef: "human_gate:policy.create",
      },
    });
    expect(state.audits).toHaveLength(0);
  });

  it("uses explicit four-slot attribution override and defaultActorId when provided", () => {
    const { storage } = createAuditedStorage();
    const res = assertHumanGate(
      storage,
      { actorId: "  ", actorKind: "human", humanApprovalVerified: true, attribution: { ...HUMAN_ATTR } },
      { ...GATE, defaultActorId: "owner", recordedBy: "panel:patrol", delegationRef: "human_gate:patrol.close" },
    );
    expect(res).toEqual({ ok: true, attr: HUMAN_ATTR });
  });

  const deniedCases: Array<[string, Parameters<typeof assertHumanGate>[1], Partial<HumanGateSpec>, string]> = [
    ["missing verified flag", { actorId: "owner", actorKind: "human" }, {}, "HUMAN_GATE_REQUIRED"],
    ["verified flag false", { actorId: "owner", actorKind: "human", humanApprovalVerified: false }, {}, "HUMAN_GATE_REQUIRED"],
    ["bot actor", { actorId: "bot_x", actorKind: "bot", humanApprovalVerified: true }, {}, "HUMAN_GATE_REQUIRED"],
    ["tool provenance overrides actor", { actorId: "owner", actorKind: "human", humanApprovalVerified: true }, { recordedBy: "tool:superfish_fake" }, "HUMAN_GATE_REQUIRED"],
    ["tool recordedBy in attribution", { actorId: "owner", actorKind: "human", humanApprovalVerified: true, attribution: { ...HUMAN_ATTR, recordedBy: "tool:superfish_fake" } }, {}, "HUMAN_GATE_REQUIRED"],
    ["non-human actor id prefix", { actorId: "bot_masq", actorKind: "human", humanApprovalVerified: true }, {}, "HUMAN_GATE_REQUIRED"],
    ["worker actor id prefix", { actorId: "worker:w1", actorKind: "human", humanApprovalVerified: true }, {}, "HUMAN_GATE_REQUIRED"],
    ["plugin actor id prefix", { actorId: "plugin:x", actorKind: "human", humanApprovalVerified: true }, {}, "HUMAN_GATE_REQUIRED"],
    ["runtime actor id prefix", { actorId: "runtime:x", actorKind: "human", humanApprovalVerified: true }, {}, "HUMAN_GATE_REQUIRED"],
    ["bare system actor id", { actorId: "system", actorKind: "human", humanApprovalVerified: true }, {}, "HUMAN_GATE_REQUIRED"],
    ["empty actor id without default", { actorId: "   ", actorKind: "human", humanApprovalVerified: true }, {}, "HUMAN_GATE_REQUIRED"],
    ["custom deny code", { actorId: "owner", actorKind: "human" }, { denyCode: "OWNER_REQUIRED" }, "OWNER_REQUIRED"],
  ];

  for (const [label, params, gateOverride, expectedCode] of deniedCases) {
    it(`denies (${label}) with ${expectedCode} and appends one deny audit row`, () => {
      const { storage, state } = createAuditedStorage();
      const gate = { ...GATE, ...gateOverride };
      const res = assertHumanGate(storage, params, gate);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.result.ok).toBe(false);
      if (res.result.ok) return;
      expect(res.result.code).toBe(expectedCode);
      expect(res.result.message).toBe(gate.denyMessage);
      expect(state.audits).toHaveLength(1);
      const audit = state.audits[0];
      expect(audit).toMatchObject({
        action: gate.action,
        targetKind: gate.targetKind,
        targetId: gate.targetId,
        decision: "deny",
        reason: gate.denyMessage,
      });
      expect(audit.traceId).toMatch(/\S/);
      expect(audit.actorKind).toBeTruthy();
      expect(audit.actorId).toBeTruthy();
      expect(audit.recordedBy).toBeTruthy();
      expect(state.txCalls).toBe(0);
    });
  }

  it("fails closed with POLICY_DENIED when a four-slot attribution field is blank", () => {
    const { storage, state } = createAuditedStorage();
    const res = assertHumanGate(
      storage,
      {
        actorId: "owner",
        actorKind: "human",
        humanApprovalVerified: true,
        attribution: { ...HUMAN_ATTR, delegationRef: "   " },
      },
      GATE,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.result).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    if (res.result.ok) return;
    expect(res.result.message).toContain("delegationRef");
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0].decision).toBe("deny");
    expect(state.audits[0].reason).toMatch(/^ATTRIBUTION_INCOMPLETE: /);
    expect(state.audits[0].reason).toContain("delegationRef");
    expect(state.audits[0]).toMatchObject({
      actorKind: "human",
      actorId: "owner",
      onBehalfOf: "human:owner",
      recordedBy: "panel:policies",
      delegationRef: "   ",
    });
  });
});

describe("policy identity normalization (R-07; moved into kernel)", () => {
  it("normalizes input identity fields once and passes every other field through", () => {
    const raw = {
      actorKind: " Owner ",
      actorId: " Human:Owner ",
      capability: " Executor . Dispatch\u0000 ",
      scopeKind: " GLOBAL ",
      scopeId: " * ",
      humanApprovalVerified: true,
      targetPath: "/src/safe/a.txt",
      reason: " because ",
      scopeDepth: 2,
      nowIso: "2026-12-20T00:00:00.000Z",
    };
    expect(normalizePolicyInput(raw)).toEqual({
      actorKind: "human",
      actorId: "owner",
      capability: "executor.dispatch",
      scopeKind: "global",
      scopeId: "*",
      humanApprovalVerified: true,
      targetPath: "/src/safe/a.txt",
      reason: " because ",
      scopeDepth: 2,
      nowIso: "2026-12-20T00:00:00.000Z",
    });
    expect(
      normalizePolicyInput({ actorKind: null, actorId: 42, capability: undefined, scopeKind: {}, scopeId: [] }),
    ).toEqual({ actorKind: "", actorId: "", capability: "", scopeKind: "", scopeId: "" });
    // Only human/principal identities drop a leading human: prefix.
    expect(normalizePolicyInput({ actorKind: "bot", actorId: "human:owner" }).actorId).toBe("human:owner");
    expect(normalizePolicyInput({ actorKind: "principal", actorId: "human:owner" }).actorId).toBe("owner");
  });

  it("normalizes stored policy subjects with the same canonicalization", () => {
    expect(
      normalizePolicySubject({
        subjectKind: " OWNER ",
        subjectId: " HUmAn:Owner ",
        capability: " FUNCTION . PUBLISH ",
        scopeKind: " Global ",
        scopeId: " KR_1 ",
      }),
    ).toEqual({
      subjectKind: "human",
      subjectId: "owner",
      capability: "function.publish",
      scopeKind: "global",
      scopeId: "kr_1",
    });
    expect(normalizePolicySubject({}).subjectKind).toBe("");
  });

  const NOW = "2026-12-20T00:00:00.000Z";
  function view(overrides: Partial<PolicyView>): PolicyView {
    return {
      policyId: "pol_test_1",
      subjectKind: "bot",
      subjectId: "*",
      capability: "*",
      scopeKind: "global",
      scopeId: "*",
      effect: "allow",
      constraints: {},
      grantedBy: "owner",
      grantedAt: "2026-12-19T00:00:00.000Z",
      expiresAt: null,
      revokedAt: null,
      reason: "test policy",
      ...overrides,
    };
  }
  const baseInput: SixLayerPolicyInput = {
    actorKind: "bot",
    actorId: "bot_x",
    capability: "project.read",
    scopeKind: "project",
    scopeId: "prj_1",
    nowIso: NOW,
  };

  it("keeps explicit DENY above allow for padded/mixed-case/control-char identities (human included)", () => {
    const deny = view({
      subjectKind: " Bot ",
      subjectId: " BOT_X ",
      capability: " PROJECT . READ\t",
      scopeKind: " PROJECT ",
      scopeId: " PRJ_1 ",
      effect: "deny",
      reason: "explicit deny wins",
      policyId: "pol_deny_1",
    });
    const allow = view({ policyId: "pol_allow_1" });
    const bot = evaluateSixLayerPolicy([allow, deny], baseInput);
    expect(bot).toMatchObject({
      allowed: false,
      layer: "L2_explicit_deny",
      matchedPolicyId: "pol_deny_1",
      reason: "explicit deny wins",
    });
    const humanDeny = view({ subjectKind: "OWNER", subjectId: " Human:Owner ", capability: " Project . Read ", effect: "deny", policyId: "pol_deny_h" });
    const human = evaluateSixLayerPolicy(
      [view({ policyId: "pol_allow_h" }), humanDeny],
      { ...baseInput, actorKind: "human", actorId: "human:owner" },
    );
    expect(human).toMatchObject({ allowed: false, layer: "L2_explicit_deny", matchedPolicyId: "pol_deny_h" });
    expect(policyVeto([allow], baseInput)).toBeNull();
    expect(policyVeto([allow, deny], baseInput)?.layer).toBe("L2_explicit_deny");
  });

  it("keeps L1 / L4 / L5 fail-closed on whitespace and control characters", () => {
    const allowAll = view({ policyId: "pol_allow_all" });
    // Capability that collapses to empty must fail L1 identity, never fall through to an allow.
    expect(evaluateSixLayerPolicy([allowAll], { ...baseInput, capability: " \t\u0000 " })).toMatchObject({
      allowed: false,
      layer: "L1_identity",
      requiresHumanGate: false,
    });
    // A non-human claiming human: prefix must fail L1.
    expect(evaluateSixLayerPolicy([allowAll], { ...baseInput, actorId: "human:owner", actorKind: "bot" })).toMatchObject({
      allowed: false,
      layer: "L1_identity",
    });
    const dispatchAllow = view({ policyId: "pol_exec", capability: "executor.dispatch" });
    expect(
      evaluateSixLayerPolicy([dispatchAllow], {
        ...baseInput,
        capability: " Executor . Dispatch\u0000\u001f ",
        capabilityTier: " RESTRICTED ",
      }),
    ).toMatchObject({ allowed: false, layer: "L4_capability_tier", requiresHumanGate: false });
    const outboundAllow = view({ policyId: "pol_outbound", capability: "executor.outbound" });
    const gated = evaluateSixLayerPolicy([outboundAllow], { ...baseInput, capability: " Executor . Outbound " });
    expect(gated).toMatchObject({ allowed: false, layer: "L5_outbound_human_gate", requiresHumanGate: true });
    expect(
      evaluateSixLayerPolicy([outboundAllow], {
        ...baseInput,
        capability: " Executor . Outbound ",
        humanApprovalVerified: true,
      }),
    ).toMatchObject({ allowed: true, layer: "L6_allowed_audited", matchedPolicyId: "pol_outbound" });
  });

  it("keeps allowedPaths kind-safe under normalized inputs (relative prefix != POSIX absolute target)", () => {
    const allow = view({
      policyId: "pol_fs",
      capability: "fs.read",
      constraints: { allowedPaths: [" src/safe "] },
    });
    const blocked = evaluateSixLayerPolicy([allow], {
      ...baseInput,
      capability: "fs.read",
      targetPath: "/src/safe/a.txt",
    });
    expect(blocked).toMatchObject({ allowed: false, layer: "L3_grant_match", matchedPolicyId: "pol_fs" });
    expect(blocked.reason).toContain("allowedPaths");
    const ok = evaluateSixLayerPolicy([allow], {
      ...baseInput,
      capability: "fs.read",
      targetPath: "src/safe/a.txt",
    });
    expect(ok).toMatchObject({ allowed: true, layer: "L6_allowed_audited", matchedPolicyId: "pol_fs" });
    expect(normalizeConstraintPathKey(" src/safe ")).toBe("src/safe");
  });
});

describe("runAuditedControlTx (single atomic audited control transaction)", () => {
  it("commits business result + hash-chained event + four-slot allow audit together", () => {
    const { storage, state } = createAuditedStorage();
    const result = runAuditedControlTx(
      storage,
      {
        attr: HUMAN_ATTR,
        audit: (r) => ({ action: "policy.create", targetKind: "policy", targetId: r.id, reason: `created:${r.id}` }),
        event: (r) => ({
          type: "policy.created",
          subject: { kind: "policy", id: r.id },
          payload: { id: r.id, effect: "allow" },
          refs: [{ kind: "policy", id: r.id }],
        }),
      },
      () => ({ id: "pol_1" }),
    );
    expect(result).toEqual({ id: "pol_1" });
    expect(state).toMatchObject({ txCalls: 1, committed: 1, rolledBack: 0, txDepth: 0 });
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({
      type: "policy.created",
      actor: { kind: "human", id: "owner" },
      subject: { kind: "policy", id: "pol_1" },
      payload: { id: "pol_1", effect: "allow" },
      refs: [{ kind: "policy", id: "pol_1" }],
    });
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({
      actorKind: "human",
      actorId: "owner",
      action: "policy.create",
      targetKind: "policy",
      targetId: "pol_1",
      decision: "allow",
      reason: "created:pol_1",
      eventId: "event_test_1",
      onBehalfOf: "human:owner",
      recordedBy: "panel:policies",
      delegationRef: "human_gate:policy.create",
    });
    expect(state.audits[0].traceId).toMatch(/\S/);
    expect(state.audits[0].traceId).toBe(state.events[0].traceId);
  });

  it("supports audit-only transactions and explicit deny outcome for rejected decisions", () => {
    const { storage, state } = createAuditedStorage();
    const revoked = runAuditedControlTx(
      storage,
      {
        attr: HUMAN_ATTR,
        audit: () => ({ action: "policy.revoke", targetKind: "policy", targetId: "pol_revoked", reason: "owner_policy_revoke" }),
      },
      () => ({ policyId: "pol_revoked" }),
    );
    expect(revoked).toEqual({ policyId: "pol_revoked" });
    expect(state.events).toHaveLength(0);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({ action: "policy.revoke", decision: "allow" });
    expect(Object.prototype.hasOwnProperty.call(state.audits[0], "eventId")).toBe(false);

    const { storage: s2, state: st2 } = createAuditedStorage();
    runAuditedControlTx(
      s2,
      {
        attr: HUMAN_ATTR,
        audit: () => ({ action: "approval.high_risk.reject", targetKind: "approval", targetId: "apr_1", reason: "no", decision: "deny" }),
        event: () => ({ type: "approval.high_risk_decided", subject: { kind: "approval", id: "apr_1" }, payload: { decision: "rejected" }, refs: [{ kind: "approval", id: "apr_1" }] }),
      },
      () => true,
    );
    expect(st2.audits[0]).toMatchObject({ decision: "deny", action: "approval.high_risk.reject", eventId: "event_test_1" });
    expect(st2.events[0]).toMatchObject({ type: "approval.high_risk_decided" });
  });

  it("treats a null business result as a no-op: no event, no audit, no error", () => {
    const { storage, state } = createAuditedStorage();
    const out = runAuditedControlTx(
      storage,
      {
        attr: HUMAN_ATTR,
        audit: () => ({ action: "policy.revoke", targetKind: "policy", targetId: "missing", reason: "should not write" }),
        event: () => ({ type: "never", subject: { kind: "x", id: "y" }, payload: {}, refs: [{ kind: "x", id: "y" }] }),
      },
      () => null,
    );
    expect(out).toBeNull();
    expect(state).toMatchObject({ txCalls: 1, committed: 1, rolledBack: 0 });
    expect(state.events).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
  });

  it("rolls back and rethrows the original error when work fails", () => {
    const { storage, state } = createAuditedStorage();
    const boom = new Error("business write failed");
    expect(() =>
      runAuditedControlTx(
        storage,
        {
          attr: HUMAN_ATTR,
          audit: () => ({ action: "x", targetKind: "x", targetId: "x", reason: "x" }),
        },
        () => {
          throw boom;
        },
      ),
    ).toThrow(boom);
    expect(state).toMatchObject({ txCalls: 1, committed: 0, rolledBack: 1, txDepth: 0 });
    expect(state.events).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
  });

  it("rolls back the event too (and rethrows) when the audit write fails after appendEvent", () => {
    const { storage, state } = createAuditedStorage({ failAudit: true });
    expect(() =>
      runAuditedControlTx(
        storage,
        {
          attr: HUMAN_ATTR,
          audit: () => ({ action: "policy.create", targetKind: "policy", targetId: "pol_1", reason: "r" }),
          event: () => ({ type: "policy.created", subject: { kind: "policy", id: "pol_1" }, payload: { id: "pol_1" }, refs: [{ kind: "policy", id: "pol_1" }] }),
        },
        () => ({ id: "pol_1" }),
      ),
    ).toThrow("audit write failed");
    expect(state).toMatchObject({ txCalls: 1, committed: 0, rolledBack: 1, txDepth: 0 });
    expect(state.events).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
  });

  it("does not write an audit when the event append fails", () => {
    const { storage, state } = createAuditedStorage({ failEvent: true });
    expect(() =>
      runAuditedControlTx(
        storage,
        {
          attr: HUMAN_ATTR,
          audit: () => ({ action: "policy.create", targetKind: "policy", targetId: "pol_1", reason: "r" }),
          event: () => ({ type: "policy.created", subject: { kind: "policy", id: "pol_1" }, payload: {}, refs: [{ kind: "policy", id: "pol_1" }] }),
        },
        () => ({ id: "pol_1" }),
      ),
    ).toThrow("event write failed");
    expect(state).toMatchObject({ rolledBack: 1, txDepth: 0 });
    expect(state.events).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
  });
});

describe("path/redact primitives (moved to kernel; same behavior)", () => {
  it("keeps traversal detection for NUL, dot-segments and Win32 trailing dot/space variants", () => {
    for (const bad of ["../x", "a/../b", "a\\..\\b", ".. ", "...", ".. .", "x/\u0000y", "a/.. /b"]) {
      expect(hasPathTraversal(bad), bad).toBe(true);
    }
    for (const good of ["a/b/c", "a/..b/c", "a/...b/c", "C:\\work\\file.txt", "/src/safe/a.txt", ""]) {
      expect(hasPathTraversal(good), good).toBe(false);
    }
  });

  it("keeps event/audit secret-key redaction and cycle protection", () => {
    const payload = {
      actor: "owner",
      api_key: "one",
      nested: { Authorization: "two", authorizationId: "keep-me", list: [{ token: "three" }] },
      passwordHash: "four",
    };
    expect(redactSecrets(payload)).toEqual({
      actor: "owner",
      api_key: "[REDACTED]",
      nested: { Authorization: "[REDACTED]", authorizationId: "[REDACTED]", list: [{ token: "[REDACTED]" }] },
      passwordHash: "[REDACTED]",
    });
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    expect(redactSecrets(cyclic)).toEqual({ ok: true, self: "[Circular]" });
  });
});

describe("live caller equivalence (SuperfishEngine → kernel)", () => {
  const fakeCtx = {
    on: () => () => {},
    get: () => undefined,
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };

  it("persists the same allow/deny audit + event fields through createPolicy/revokePolicy/approveOutboundRequest", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-w3-governance-kernel-"));
    let handle: SuperfishRuntimeHandle | null = null;
    try {
      handle = applyForTest(fakeCtx as never, { dataDir: dir, aiWorkerEnabled: false });
      const e = handle.engine;
      const polInput = {
        subjectKind: "bot",
        subjectId: "bot_kernel",
        capability: "executor.dispatch",
        scopeKind: "global",
        scopeId: "*",
        effect: "allow" as const,
        grantedBy: "owner",
        reason: "w3 kernel test",
      };
      const denied = e.createPolicy(polInput);
      expect(denied).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      expect(e.listPolicies().data).toHaveLength(0);

      const created = e.createPolicy({ ...polInput, actorKind: "human", humanApprovalVerified: true });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.data.policyId).toMatch(/\S/);
      const revoked = e.revokePolicy(created.data.policyId, "owner", "w3 done", {
        actorKind: "human",
        humanApprovalVerified: true,
      });
      expect(revoked.ok).toBe(true);
      const ap = e.requestOutboundApproval({ executorId: "exe_w3_kernel", summary: "w3", requestedBy: "bot_kernel" });
      expect(ap.ok).toBe(true);
      if (!ap.ok) return;
      const approved = e.approveOutboundRequest(ap.data.approvalId, "owner", {
        actorKind: "human",
        humanApprovalVerified: true,
      });
      expect(approved).toMatchObject({ ok: true });
      expect(e.approveOutboundRequest(ap.data.approvalId, "owner")).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
      expect(e.decideHighRiskApproval({
        approvalId: "apr_missing_w3",
        decision: "approved",
        actorId: "owner",
        humanApprovalVerified: true,
      })).toMatchObject({ ok: false, code: "APPROVAL_NOT_FOUND" });

      const db = new DatabaseSync(join(dir, "control.sqlite"), { readOnly: true });
      try {
        const audits = db.prepare(
          "SELECT action, actor_kind, actor_id, target_kind, target_id, decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit ORDER BY rowid",
        ).all() as Array<Record<string, unknown>>;
        const byAction = (action: string, decision?: string) =>
          audits.filter((r) => r.action === action && (decision === undefined || r.decision === decision));

        const deniedPolicy = byAction("policy.create", "deny");
        expect(deniedPolicy).toHaveLength(1);
        expect(deniedPolicy[0]).toMatchObject({
          actor_kind: "human",
          actor_id: "owner",
          target_kind: "policy",
          decision: "deny",
          on_behalf_of: "human:owner",
          recorded_by: "panel:policies",
          delegation_ref: "human_gate:policy.manage",
          event_id: null,
        });

        const createdPolicy = byAction("policy.create", "allow");
        expect(createdPolicy).toHaveLength(1);
        expect(createdPolicy[0]).toMatchObject({
          actor_kind: "human",
          actor_id: "owner",
          target_kind: "policy",
          target_id: created.data.policyId,
          decision: "allow",
          reason: "w3 kernel test",
          on_behalf_of: "human:owner",
          recorded_by: "panel:policies",
          delegation_ref: "human_gate:policy.manage",
        });
        expect(typeof createdPolicy[0].event_id).toBe("string");
        expect(String(createdPolicy[0].trace_id)).toBeTruthy();

        const revokedPolicy = byAction("policy.revoke", "allow");
        expect(revokedPolicy).toHaveLength(1);
        expect(revokedPolicy[0]).toMatchObject({
          target_kind: "policy",
          target_id: created.data.policyId,
          reason: "w3 done",
          on_behalf_of: "human:owner",
          recorded_by: "panel:policies",
          delegation_ref: "human_gate:policy.manage",
          event_id: null,
        });
        expect(String(revokedPolicy[0].trace_id)).toBeTruthy();

        const outbound = byAction("executor.outbound.approve", "allow");
        expect(outbound).toHaveLength(1);
        expect(outbound[0]).toMatchObject({
          target_kind: "approval",
          target_id: ap.data.approvalId,
          reason: "layer5_human_gate_approved",
          on_behalf_of: "human:owner",
          recorded_by: "panel:human_gate",
          delegation_ref: `approval:${ap.data.approvalId}`,
        });
        expect(typeof outbound[0].event_id).toBe("string");

        const missingApprovalAudit = audits.filter((r) => r.target_id === "apr_missing_w3");
        expect(missingApprovalAudit).toHaveLength(0);

        const events = db.prepare(
          "SELECT event_id, type, payload, actor, subject FROM sf_events WHERE type IN ('policy.created','executor.outbound_approved') ORDER BY seq",
        ).all() as Array<Record<string, unknown>>;
        expect(events.map((ev) => ev.type)).toEqual(["policy.created", "executor.outbound_approved"]);
        expect(events[0].event_id).toBe(createdPolicy[0].event_id);
        expect(JSON.parse(String(events[0].actor))).toEqual({ kind: "human", id: "owner" });
        expect(JSON.parse(String(events[0].subject))).toEqual({ kind: "policy", id: created.data.policyId });
        expect(JSON.parse(String(events[0].payload))).toMatchObject({
          subjectKind: "bot",
          subjectId: "bot_kernel",
          capability: "executor.dispatch",
          effect: "allow",
        });
        expect(events[1].event_id).toBe(outbound[0].event_id);
        expect(JSON.parse(String(events[1].subject))).toEqual({ kind: "approval", id: ap.data.approvalId });
        expect(JSON.parse(String(events[1].payload))).toEqual({ approvalId: ap.data.approvalId });
      } finally {
        db.close();
      }
    } finally {
      try {
        handle?.dispose();
      } catch {
        /* best effort */
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
      } catch {
        /* temp cleanup is best effort on Windows (SQLite file handle release can lag) */
      }
    }
  });
});
