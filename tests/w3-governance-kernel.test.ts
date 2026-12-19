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
