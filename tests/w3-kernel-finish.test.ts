/**
 * Wave-3 kernel finish regressions: remaining engine gates routed through the small TCB while
 * preserving legacy defaults, deny codes/messages, policy precedence and audit trails.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertHumanGate,
  type AttributionEnvelope,
  type GovernanceAuditEntry,
  type GovernanceControlStorage,
  type GovernanceEventEntry,
} from "../src/domain/governance-kernel.ts";
import { applyForTest } from "../src/host/index.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function memorySink() {
  const state = { events: [] as GovernanceEventEntry[], audits: [] as GovernanceAuditEntry[] };
  const storage: GovernanceControlStorage = {
    runControlTx: (fn) => fn(),
    appendEvent(params) {
      state.events.push(params);
      return { eventId: `event_${state.events.length}` };
    },
    appendAudit(params) {
      state.audits.push(params);
      return { auditId: `audit_${state.audits.length}` };
    },
  };
  return { storage, state };
}

const LEGACY_ATTR: AttributionEnvelope = {
  actorKind: "human",
  actorId: "owner",
  onBehalfOf: "human:owner",
  recordedBy: "panel:evolution",
  delegationRef: null,
};

describe("kernel legacy-compatibility switches", () => {
  it("legacyAttributionSlots allows the recorded legacy envelope while default still requires all four slots", () => {
    const gate = {
      action: "mem_admission.admit",
      targetKind: "admission",
      targetId: "prop_1",
      denyMessage: "human required",
    };
    const params = {
      actorId: "owner",
      actorKind: "human" as const,
      humanApprovalVerified: true,
      attribution: LEGACY_ATTR,
    };
    const strict = memorySink();
    expect(assertHumanGate(strict.storage, params, gate)).toMatchObject({
      ok: false,
      result: { code: "POLICY_DENIED" },
    });
    expect(strict.state.audits[0]).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("ATTRIBUTION_INCOMPLETE"),
    });

    const legacy = memorySink();
    const out = assertHumanGate(legacy.storage, params, { ...gate, legacyAttributionSlots: true });
    expect(out).toEqual({ ok: true, attr: LEGACY_ATTR });
    expect(legacy.state.audits).toHaveLength(0);
  });

  it("legacyKindOnly preserves actorKind-only legacy gates, and skipDenyAudit leaves classification silent", () => {
    const toolAttr = { ...LEGACY_ATTR, actorId: "bot_masq", recordedBy: "tool:legacy_panel" };
    const gate = {
      action: "legacy.action",
      targetKind: "legacy",
      targetId: "legacy_1",
      denyMessage: "human required",
    };
    const strict = memorySink();
    expect(assertHumanGate(strict.storage, {
      actorId: "bot_masq",
      actorKind: "human",
      humanApprovalVerified: true,
      attribution: toolAttr,
    }, { ...gate, legacyAttributionSlots: true })).toMatchObject({ ok: false });
    expect(strict.state.audits).toHaveLength(1);

    const legacy = memorySink();
    expect(assertHumanGate(legacy.storage, {
      actorId: "bot_masq",
      actorKind: "human",
      humanApprovalVerified: true,
      attribution: toolAttr,
    }, { ...gate, legacyAttributionSlots: true, legacyKindOnly: true })).toEqual({ ok: true, attr: toolAttr });
    expect(legacy.state.audits).toHaveLength(0);

    const silent = memorySink();
    const denied = assertHumanGate(silent.storage, {
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: false,
      attribution: LEGACY_ATTR,
    }, { ...gate, legacyAttributionSlots: true, skipDenyAudit: true });
    expect(denied).toMatchObject({ ok: false, result: { code: "HUMAN_GATE_REQUIRED", message: "human required" } });
    expect(silent.state.audits).toHaveLength(0);
  });
});

describe("engine remaining gates use the governance kernel with equivalent outcomes", () => {
  const fakeCtx = {
    on: () => () => {},
    get: () => undefined,
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
  type AuditRow = Record<string, any>;
  type EventRow = Record<string, any>;

  function startEngine(tag: string) {
    const dir = mkdtempSync(join(tmpdir(), `sf-w3-kernel-finish-${tag}-`));
    const handle = applyForTest(fakeCtx as never, { dataDir: dir, aiWorkerEnabled: false });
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
      audits(action?: string): AuditRow[] {
        const sql = "SELECT action, actor_kind, actor_id, target_kind, target_id, decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit "
          + (action ? "WHERE action = ? " : "") + "ORDER BY rowid";
        return (action ? db.prepare(sql).all(action) : db.prepare(sql).all()) as AuditRow[];
      },
      events(): EventRow[] {
        return db.prepare("SELECT seq, event_id, type, trace, actor, subject, payload FROM sf_events ORDER BY seq").all() as EventRow[];
      },
    };
  }
  const traceIdOf = (event: EventRow): string => {
    try {
      return String((JSON.parse(String(event.trace)) as { trace_id?: unknown }).trace_id ?? "");
    } catch {
      return "";
    }
  };
  const jsonOf = (value: unknown): any => JSON.parse(String(value));
  function expectAllowEvent(control: ReturnType<typeof readControl>, audit: AuditRow, eventType: string): EventRow {
    expect(audit).toBeDefined();
    const linked = control.events().filter((event) => traceIdOf(event) === String(audit.trace_id));
    expect(linked.map((event) => event.type)).toContain(eventType);
    expect(audit.event_id).toBe(linked[0].event_id);
    expect(audit.trace_id).toBeTruthy();
    return linked[0];
  }

  it("routes setFunctionStatus unfreeze identity + repair-revision denial through kernel gate/tx, then publishes a repaired revision", () => {
    const { dir, engine: e } = startEngine("unfreeze");
    const created = e.createFunction({
      slug: "w3-finish-unfreeze",
      name: "W3 解冻探针",
      summary: "验证解冻内核门与修复修订发布路径",
      level: "L1",
      status: "published",
      covers: ["解冻"],
      doesNotCover: ["无修复解冻"],
      body: "解冻探针初始正文：先完成双运行时校验。",
    }, "owner");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const fnId = created.data.functionId;
    for (let i = 0; i < 3; i += 1) {
      expect(e.recordFunctionOutcome(fnId, false, `failure ${i}`, "runtime").ok).toBe(true);
    }
    expect(e.getFunctionDetail(fnId).data?.status).toBe("blocked");

    const allow = e.createPolicy({
      subjectKind: "worker",
      subjectId: "worker:fake",
      capability: "function.publish",
      scopeKind: "global",
      scopeId: fnId,
      effect: "allow",
      reason: "只验证解冻人门在策略放行后仍拒绝非人类",
      grantedBy: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    expect(allow.ok).toBe(true);
    const bot = e.setFunctionStatus(fnId, "published", "worker:fake", "尝试解冻", {
      actorKind: "worker", humanApprovalVerified: true,
    });
    expect(bot).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(bot.ok ? "" : bot.message).toContain("解冻必须由你本人签字确认");
    expect(e.getFunctionDetail(fnId).data?.status).toBe("blocked");

    const noRepair = e.setFunctionStatus(fnId, "published", "owner", "无修复直接解冻", {
      actorKind: "human", humanApprovalVerified: true,
    });
    expect(noRepair).toMatchObject({ ok: false, code: "UNBLOCK_REVISION_REQUIRED" });
    expect(e.getFunctionDetail(fnId).data?.status).toBe("blocked");

    const repair = e.createFunctionRevisionDraft(fnId, {
      body: "解冻修复正文：先完成双运行时校验，再逐项复核异常路径。",
      whyChange: "补齐失败根因修复与复核证据",
      rootCause: "缺少双运行时校验",
    }, "owner");
    expect(repair.ok).toBe(true);
    if (!repair.ok) return;
    const repairId = repair.data.revisionId;
    expect(e.updateFunctionRevisionDraft(repairId, {
      predictionJson: { expectedImpact: "降低再次失败", metrics: ["回归成功率"] },
    }, "owner").ok).toBe(true);
    expect(e.addFunctionCase(fnId, {
      kind: "golden",
      sourceKind: "manual",
      title: "双运行时校验",
      expectedBehavior: "先完成双运行时校验",
      avoidBehavior: "",
    }, "owner").ok).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(e.recordFunctionOutcome(fnId, true, `repair trial ${i}`, "owner", {
        actorKind: "human", revisionId: repairId,
      }).ok).toBe(true);
    }
    const repaired = e.setFunctionStatus(fnId, "published", "owner", "修复后解冻", {
      actorKind: "human", humanApprovalVerified: true, unblockRevisionId: repairId,
    });
    expect(repaired.ok).toBe(true);
    if (!repaired.ok) return;
    expect(repaired.data.status).toBe("published");
    expect(repaired.data.currentRevisionId).toBe(repairId);

    const control = readControl(dir);
    try {
      const unblockDenies = control.audits("function.unblock").filter((row) => row.decision === "deny");
      expect(unblockDenies).toHaveLength(2);
      expect(unblockDenies[0]).toMatchObject({
        actor_kind: "worker",
        actor_id: "worker:fake",
        target_kind: "function",
        target_id: fnId,
        reason: "HUMAN_GATE_REQUIRED: 退化护栏解冻仅限你本人（actorKind=worker）",
        recorded_by: "panel:functions",
        delegation_ref: "human_gate:function.publish",
        event_id: null,
      });
      expect(unblockDenies[1]).toMatchObject({
        actor_kind: "human",
        actor_id: "owner",
        reason: `UNBLOCK_REVISION_REQUIRED: 当前 v1 无更高版本修订`,
        event_id: null,
      });
      const allowAudit = control.audits("function.status.published")
        .filter((row) => row.decision === "allow" && row.target_id === fnId).at(-1)!;
      expect(allowAudit.reason).toContain(`unblock_revision=${repairId}`);
      const event = expectAllowEvent(control, allowAudit, "function.status_changed");
      expect(jsonOf(event.payload)).toMatchObject({
        status: "published", requestedStatus: "published", unblockRevisionId: repairId,
      });
    } finally {
      control.db.close();
    }
  });

  it("routes KR submit/withdraw owner gates through kernel, preserving deny codes, audit fields and submitter fallback", () => {
    const { dir, engine: e } = startEngine("kr");
    const project = e.createProject({ name: "W3 收尾 KR 项目", type: "code" }, "owner");
    expect(project.ok).toBe(true);
    if (!project.ok) return;
    const pkey = project.data.key;
    const created = e.createKeyResult({
      projectKey: pkey,
      title: "W3 收尾交付",
      deliverable: "一份可核验的交付链接",
      visibleOutcome: "可打开的页面",
      acceptance: "人类打开链接确认内容完整",
      requiredKinds: ["link"],
      actorId: "owner",
      humanApprovalVerified: true,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const krId = created.data.krId;
    const link = "https://example.com/w3-kernel-finish/evidence";
    const msg = "仅原交付提交者本人或已通过身份校验的你本人可撤回待审交付";

    const missingFlag = e.submitKeyResultDelivery({ projectKey: pkey, krId, kind: "link", target: link, actorId: "owner" });
    expect(missingFlag).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(missingFlag.ok ? "" : missingFlag.message).toBe("仅已通过身份校验的你本人可在面板提交交付；AI 请通过可信工具身份提交");
    const toolSubmit = e.submitKeyResultDelivery({
      projectKey: pkey, krId, kind: "link", target: link, actorId: "owner", humanApprovalVerified: true,
      attribution: {
        actorKind: "human", actorId: "owner", onBehalfOf: "human:owner",
        recordedBy: "tool:fake_submit", delegationRef: "fake",
      },
    });
    expect(toolSubmit).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    const spoofSubmit = e.submitKeyResultDelivery({
      projectKey: pkey, krId, kind: "link", target: link, actorId: "bot_masq", actorKind: "human", humanApprovalVerified: true,
    });
    expect(spoofSubmit).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(e.listKeyResultDeliveries(krId).data).toHaveLength(0);

    const sub1 = e.submitKeyResultDelivery({
      projectKey: pkey, krId, kind: "link", target: link, note: "first", actorId: "owner", humanApprovalVerified: true,
    });
    expect(sub1.ok).toBe(true);
    if (!sub1.ok) return;
    const d1 = sub1.data.delivery.deliveryId;
    const otherBot = e.withdrawKeyResultDelivery({ deliveryId: d1, actorId: "bot_other", actorKind: "bot" });
    expect(otherBot).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(otherBot.ok ? "" : otherBot.message).toBe(msg);
    const otherHuman = e.withdrawKeyResultDelivery({ deliveryId: d1, actorId: "other", actorKind: "human" });
    expect(otherHuman).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(e.getKeyResultDelivery(d1).data?.lifecycle).toBe("submitted");

    const wd1 = e.withdrawKeyResultDelivery({ deliveryId: d1, actorId: "owner", humanApprovalVerified: true });
    expect(wd1.ok).toBe(true);
    if (!wd1.ok) return;
    expect(wd1.data.delivery.lifecycle).toBe("withdrawn");

    const sub2 = e.submitKeyResultDelivery({
      projectKey: pkey, krId, kind: "link", target: link, note: "second", actorId: "owner", humanApprovalVerified: true,
    });
    expect(sub2.ok).toBe(true);
    if (!sub2.ok) return;
    const d2 = sub2.data.delivery.deliveryId;
    const fallback = e.withdrawKeyResultDelivery({ deliveryId: d2, actorId: "owner" });
    expect(fallback.ok).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.data.delivery.lifecycle).toBe("withdrawn");

    const control = readControl(dir);
    try {
      const submitDenies = control.audits("project.kr_delivery.submit").filter((row) => row.decision === "deny");
      expect(submitDenies).toHaveLength(3);
      expect(submitDenies[0]).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "key_result", target_id: krId,
        reason: "HUMAN_GATE_REQUIRED: 提交交付的人类身份未经 owner 验证或经工具通道伪造",
        on_behalf_of: "human:owner", recorded_by: "panel:projects", delegation_ref: null, event_id: null,
      });
      expect(submitDenies[1]).toMatchObject({ recorded_by: "tool:fake_submit", actor_id: "owner" });
      expect(submitDenies[2]).toMatchObject({ actor_id: "bot_masq", actor_kind: "human" });
      const submitAllow = control.audits("project.kr_delivery.submit")
        .filter((row) => row.decision === "allow" && row.target_id === d1).at(-1)!;
      expect(submitAllow).toMatchObject({
        target_kind: "kr_delivery", actor_kind: "human", actor_id: "owner",
        on_behalf_of: "human:owner", recorded_by: "panel:projects", delegation_ref: null,
      });
      expectAllowEvent(control, submitAllow, "project.kr_delivery_submitted");

      const wdDenies = control.audits("project.kr_delivery.withdraw").filter((row) => row.decision === "deny");
      expect(wdDenies).toHaveLength(2);
      expect(wdDenies[0]).toMatchObject({
        actor_kind: "bot", actor_id: "bot_other", target_kind: "kr_delivery", target_id: d1,
        reason: msg, on_behalf_of: null, recorded_by: "tool:withdraw_kr_delivery", delegation_ref: null, event_id: null,
      });
      expect(wdDenies[1]).toMatchObject({
        actor_kind: "human", actor_id: "other", target_id: d1, reason: msg, on_behalf_of: "human:other", event_id: null,
      });
      const wdAllows = control.audits("project.kr_delivery.withdraw").filter((row) => row.decision === "allow");
      expect(wdAllows.find((row) => row.target_id === d1)).toMatchObject({
        reason: "owner_withdrew_pending_delivery", actor_id: "owner",
      });
      expectAllowEvent(control, wdAllows.find((row) => row.target_id === d1)!, "project.kr_delivery_withdrawn");
      const fallbackAudit = wdAllows.find((row) => row.target_id === d2)!;
      expect(fallbackAudit.reason).toBe("submitter_withdrew_pending_delivery");
      const fallbackEvent = expectAllowEvent(control, fallbackAudit, "project.kr_delivery_withdrawn");
      expect(jsonOf(fallbackEvent.payload).byOwner).toBe(false);
    } finally {
      control.db.close();
    }
  });

  it("routes evolution adoption/delegation default-human trust + specialized deny reasons through kernel", () => {
    const { dir, engine: e } = startEngine("evolution");
    const proposeReady = (scope: string, title: string) => {
      const body = `${title}：先核对官方文档与版本边界，再确认输入输出约束与异常路径。这是一条用于验证本入口四格审计与专用拒绝文案的完整提案正文。`;
      const res = e.proposeEvolutionItem({
        scopeId: scope, kind: "lesson", title, body,
        proposedBy: "worker:w3-finish", proposerKind: "worker", autoPreflight: true,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.message);
      expect(res.data.readyState).toBe("ready");
      return res.data;
    };
    const p1 = proposeReady("w3finish-adopt", "待采纳提案");
    const botAdopt = e.adoptEvolutionProposal({ proposalId: p1.proposalId, actorId: "bot_w3", actorKind: "bot", humanApprovalVerified: true });
    expect(botAdopt).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(botAdopt.ok ? "" : botAdopt.message).toBe("跨会话记忆准入（mem_admission.admit）必须由你本人签字放行；bot 主体只能提案，不得自行采纳发布");
    const unverifiedAdopt = e.adoptEvolutionProposal({ proposalId: p1.proposalId, actorId: "owner", actorKind: "human", humanApprovalVerified: false });
    expect(unverifiedAdopt).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(e.getEvolutionProposal(p1.proposalId).data?.status).toBe("proposed");
    const adopted = e.adoptEvolutionProposal({ proposalId: p1.proposalId, actorId: "owner", actorKind: "human", humanApprovalVerified: true, attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "panel:evolution", delegationRef: "human_gate:evolution.adopt" } });
    expect(adopted.ok).toBe(true);

    const p2 = proposeReady("w3finish-delegate", "待授权 AI 提案");
    const botDelegate = e.delegateEvolutionProposalToAi({ proposalId: p2.proposalId, actorId: "worker:w3", actorKind: "worker", humanApprovalVerified: true });
    expect(botDelegate).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(botDelegate.ok ? "" : botDelegate.message).toBe("只有你本人可以授权 AI 代理裁决记忆准入");
    const unverifiedDelegate = e.delegateEvolutionProposalToAi({ proposalId: p2.proposalId, actorId: "owner", actorKind: "human", humanApprovalVerified: false });
    expect(unverifiedDelegate).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    const delegated = e.delegateEvolutionProposalToAi({ proposalId: p2.proposalId, actorId: "owner" });
    expect(delegated.ok).toBe(true);
    if (!delegated.ok) return;

    const control = readControl(dir);
    try {
      const adoptDenies = control.audits("mem_admission.admit").filter((row) => row.decision === "deny");
      expect(adoptDenies).toHaveLength(2);
      expect(adoptDenies[0]).toMatchObject({
        actor_kind: "bot", actor_id: "bot_w3", target_kind: "admission", target_id: p1.proposalId,
        reason: "HUMAN_GATE_REQUIRED: 跨会话记忆准入仅限你本人签字（actorKind=bot）",
        on_behalf_of: null, recorded_by: "panel:evolution", delegation_ref: null, event_id: null,
      });
      expect(adoptDenies[1]).toMatchObject({
        actor_kind: "human", actor_id: "owner",
        reason: "HUMAN_GATE_REQUIRED: 跨会话记忆准入仅限你本人签字（actorKind=human）",
        on_behalf_of: "human:owner", recorded_by: "panel:evolution", delegation_ref: null, event_id: null,
      });
      const adoptAllow = control.audits("evolution.adopt").filter((row) => row.target_id === p1.proposalId).at(-1)!;
      expect(adoptAllow).toMatchObject({
        actor_kind: "human", actor_id: "owner", on_behalf_of: "human:owner",
        recorded_by: "panel:evolution", delegation_ref: "human_gate:evolution.adopt",
      });
      expectAllowEvent(control, adoptAllow, "evolution.adopted");

      const delegateDenies = control.audits("evolution.ai_delegate").filter((row) => row.decision === "deny");
      expect(delegateDenies).toHaveLength(2);
      expect(delegateDenies[0]).toMatchObject({
        actor_kind: "worker", actor_id: "worker:w3", target_kind: "admission", target_id: p2.proposalId,
        reason: "HUMAN_GATE_REQUIRED: 授权 AI 判断必须由你本人显式点击（actorKind=worker）",
        recorded_by: "panel:evolution", delegation_ref: null, event_id: null,
      });
      expect(delegateDenies[1]).toMatchObject({
        actor_kind: "human", actor_id: "owner",
        reason: "HUMAN_GATE_REQUIRED: 授权 AI 判断必须由你本人显式点击（actorKind=human）",
        event_id: null,
      });
      const delegateAllow = control.audits("evolution.ai_delegate").filter((row) => row.target_id === p2.proposalId && row.event_id).at(-1)!;
      expect(delegateAllow).toMatchObject({
        actor_kind: "human", actor_id: "owner", decision: "allow",
        reason: `owner_authorized_ai_admission_judge:${delegated.data.authorizationId}`,
        delegation_ref: delegated.data.authorizationId, recorded_by: "panel:evolution",
      });
      expectAllowEvent(control, delegateAllow, "evolution.ai_delegated");
    } finally {
      control.db.close();
    }
  });

  it("routes destructive decision / forget gates through kernel, keeps policy precedence, and rolls back intent+audit atomically", () => {
    const { dir, engine: e } = startEngine("memory");
    const seedMemory = (scopeId: string, title: string) => {
      const res = e.writeMemory({
        scopeKind: "project",
        scopeId,
        kind: "lesson",
        title,
        body: `${title}：这条记忆仅用于验证破坏性意向、永久遗忘与审计回滚，不承载真实业务数据。`,
        createdByKind: "human",
        createdById: "owner",
        origin: "human",
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.message);
      return res.data.entry;
    };
    const makeIntent = (subjectId: string, requestedBy = "worker:w3") => {
      const res = e.createDestructiveIntent({ subjectId, reason: "清理过期测试记忆", requestedBy, actorKind: "worker" });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.message);
      return res.data.intentId;
    };

    const mem1 = seedMemory("w3finish-destructive", "待拒绝的破坏性意向");
    const intent1 = makeIntent(mem1.entryId);
    const botDecide = e.decideDestructiveIntent({ intentId: intent1, decision: "reject", actorId: "worker:w3", actorKind: "worker" });
    expect(botDecide).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(botDecide.ok ? "" : botDecide.message).toBe("破坏性系统意向只能由你本人裁决，BOT 不得自批");
    const missingSlots = e.decideDestructiveIntent({
      intentId: intent1, decision: "reject", actorId: "owner", actorKind: "human", humanApprovalVerified: true,
      attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "", recordedBy: "panel:human_gate", delegationRef: `destructive_intent:${intent1}` },
    });
    expect(missingSlots).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(missingSlots.ok ? "" : missingSlots.message).toContain("onBehalfOf");
    const denyPolicy = e.createPolicy({
      subjectKind: "principal",
      subjectId: "*",
      capability: "system.destructive",
      scopeKind: "memory_scope",
      scopeId: intent1,
      effect: "deny",
      reason: "w3 禁止破坏性裁决",
      grantedBy: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    expect(denyPolicy.ok).toBe(true);
    const policyDenied = e.decideDestructiveIntent({ intentId: intent1, decision: "reject", actorId: "owner", humanApprovalVerified: true });
    expect(policyDenied).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(policyDenied.ok ? "" : policyDenied.message).toContain("w3 禁止破坏性裁决");
    expect(e.listDestructiveIntents().data.find((i) => i.intentId === intent1)?.phase).toBe("pending");

    const mem2 = seedMemory("w3finish-destructive", "待人类拒绝的破坏性意向");
    const intent2 = makeIntent(mem2.entryId);
    const rejected = e.decideDestructiveIntent({ intentId: intent2, decision: "reject", actorId: "owner", note: "暂不清理" });
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.data.intent.phase).toBe("failed");
    expect(rejected.data.forgot).toBe(false);
    expect(e.getMemoryDetail(mem2.entryId).data?.status).toBe("active");

    const mem3 = seedMemory("w3finish-destructive", "待批准永久遗忘的记忆");
    const intent3 = makeIntent(mem3.entryId);
    const approved = e.decideDestructiveIntent({ intentId: intent3, decision: "approve", actorId: "owner", note: "同意清理", humanApprovalVerified: true });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.data.intent.phase).toBe("deleted");
    expect(approved.data.forgot).toBe(true);
    expect(e.getMemoryDetail(mem3.entryId).data?.status).toBe("forgotten");

    const mem4 = seedMemory("w3finish-destructive", "待回滚的破坏性裁决");
    const intent4 = makeIntent(mem4.entryId);
    const storage = (e as unknown as { storage: { appendAudit: (p: Record<string, unknown>) => unknown } }).storage;
    const originalAppendAudit = storage.appendAudit;
    let injected = false;
    storage.appendAudit = (p: Record<string, unknown>) => {
      if (!injected && p.action === "destructive.intent.decide" && p.targetId === intent4) {
        injected = true;
        throw new Error("injected destructive decide audit failure");
      }
      return originalAppendAudit.call(storage, p);
    };
    let rolledBack: any;
    try {
      rolledBack = e.decideDestructiveIntent({ intentId: intent4, decision: "reject", actorId: "owner", note: "应回滚" });
    } finally {
      storage.appendAudit = originalAppendAudit;
    }
    expect(injected).toBe(true);
    expect(rolledBack).toMatchObject({ ok: false, code: "DESTRUCTIVE_INTENT_DECIDE_FAILED" });
    expect(rolledBack.ok ? "" : rolledBack.message).toContain("injected destructive decide audit failure");
    expect(e.listDestructiveIntents().data.find((i) => i.intentId === intent4)?.phase).toBe("pending");

    const mem5 = seedMemory("w3finish-forget", "缺四格应静默拒绝的遗忘");
    const missSlotsForget = e.forgetMemory(mem5.entryId, "清理", "owner", {
      actorKind: "human", humanApprovalVerified: true,
      attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "", recordedBy: "panel:memory", delegationRef: `memory:${mem5.entryId}` },
    });
    expect(missSlotsForget).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(missSlotsForget.ok ? "" : missSlotsForget.message).toContain("onBehalfOf");
    expect(e.getMemoryDetail(mem5.entryId).data?.status).toBe("active");

    const mem6 = seedMemory("w3finish-forget-policy", "允许策略也不能绕过人的遗忘");
    const forgetAllow = e.createPolicy({
      subjectKind: "worker",
      subjectId: "worker:forget",
      capability: "memory.forget",
      scopeKind: "memory_scope",
      scopeId: mem6.scopeId,
      effect: "allow",
      reason: "只验证最终身份门",
      grantedBy: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    expect(forgetAllow.ok).toBe(true);
    const botForget = e.forgetMemory(mem6.entryId, "清理", "worker:forget", {
      actorKind: "worker",
      humanApprovalVerified: true,
      attribution: {
        actorKind: "worker", actorId: "worker:forget", onBehalfOf: "human:owner",
        recordedBy: "panel:memory", delegationRef: `memory:${mem6.entryId}`,
      },
    });
    expect(botForget).toMatchObject({ ok: false, code: "HUMAN_GATE_REQUIRED" });
    expect(botForget.ok ? "" : botForget.message).toBe("永久遗忘记忆仅限你本人执行，BOT 只能发起破坏性意向");
    expect(e.getMemoryDetail(mem6.entryId).data?.status).toBe("active");

    const mem7 = seedMemory("w3finish-forget-owner", "应成功永久遗忘的记忆");
    const ownerForget = e.forgetMemory(mem7.entryId, "用户要求永久遗忘", "owner", { actorKind: "human", humanApprovalVerified: true });
    expect(ownerForget.ok).toBe(true);
    if (!ownerForget.ok) return;
    expect(ownerForget.data.entry.status).toBe("forgotten");
    expect(ownerForget.data.ftsRowsDeleted).toBeGreaterThan(0);

    const control = readControl(dir);
    try {
      const decideDenies = control.audits("destructive.intent.decide").filter((row) => row.decision === "deny");
      expect(decideDenies[0]).toMatchObject({
        actor_kind: "worker", actor_id: "worker:w3", target_kind: "destructive_intent", target_id: intent1,
        reason: "HUMAN_GATE_REQUIRED: 破坏性意向只能由你本人裁决（actorKind=worker）",
        on_behalf_of: null, recorded_by: "panel:human_gate", delegation_ref: `destructive_intent:${intent1}`, event_id: null,
      });
      const rejectAudit = control.audits("destructive.intent.decide")
        .find((row) => row.target_id === intent2 && row.reason === "暂不清理")!;
      expect(rejectAudit.decision).toBe("deny");
      expectAllowEvent(control, rejectAudit, "destructive_intent.decided");
      const approveAudit = control.audits("destructive.intent.decide")
        .find((row) => row.target_id === intent3 && row.decision === "allow")!;
      expectAllowEvent(control, approveAudit, "destructive_intent.decided");
      expect(control.events().some((ev) => ev.type === "destructive_intent.decided" && jsonOf(ev.payload).forgot === true && jsonOf(ev.subject).id === intent3)).toBe(true);
      expect(control.events().some((ev) => jsonOf(ev.subject).id === intent4 && ev.type === "destructive_intent.decided")).toBe(false);
      const policyAudit = control.audits("system.destructive")
        .find((row) => row.decision === "deny" && String(row.reason).includes("w3 禁止破坏性裁决"))!;
      expect(policyAudit.reason).toContain("[L2_explicit_deny]");
      expect(policyAudit.target_id).toBe(intent1);
      const forgetAudit = control.audits("memory.forget")
        .find((row) => row.decision === "allow" && row.target_id === mem7.entryId && String(row.reason).startsWith("permanent_forget:"))!;
      expect(forgetAudit).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "memory", target_id: mem7.entryId,
        on_behalf_of: "human:owner", recorded_by: "panel:memory", delegation_ref: `memory:${mem7.entryId}`,
      });
      expectAllowEvent(control, forgetAudit, "memory.forgotten");
    } finally {
      control.db.close();
    }
  });

  it("routes unparkAiTask into one audited control tx: four-slot deny is silent, audit/event links match, audit failure rolls back task state", () => {
    const { dir, engine: e } = startEngine("unpark");
    const task = e.enqueueAiTask({
      kind: "judge", scope: "global", payload: { summary: "W3 收尾 unpark 探针" }, estimateUnits: 999999,
    });
    expect(task.ok).toBe(true);
    if (!task.ok) return;
    const taskId = task.data.taskId;
    let parkedId = "";
    for (let attempt = 0; attempt < 12 && !parkedId; attempt += 1) {
      const lease = e.leaseNextAiTask();
      expect(lease.ok).toBe(true);
      if (lease.ok && lease.data.parkedTaskId) parkedId = lease.data.parkedTaskId;
      if (lease.ok && !lease.data.leased && !lease.data.parkedTaskId) break;
    }
    expect(parkedId).toBe(taskId);
    expect(e.listAiTasks().data.find((t) => t.taskId === taskId)?.status).toBe("parked");

    const missingSlots = e.unparkAiTask(taskId, "requeue", "owner", "缺格", {
      actorKind: "human",
      humanApprovalVerified: true,
      attribution: {
        actorKind: "human", actorId: "owner", onBehalfOf: "", recordedBy: "panel:evolution", delegationRef: `ai_task:${taskId}`,
      },
    });
    expect(missingSlots).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(missingSlots.ok ? "" : missingSlots.message).toContain("onBehalfOf");
    expect(e.listAiTasks().data.find((t) => t.taskId === taskId)?.status).toBe("parked");

    const requeued = e.unparkAiTask(taskId, "requeue", "owner", "预算恢复后重试", {
      actorKind: "human", humanApprovalVerified: true,
    });
    expect(requeued.ok).toBe(true);
    if (!requeued.ok) return;
    expect(requeued.data.status).toBe("queued");
    expect(requeued.data.resolution).toBe("unparked");
    expect(requeued.effects.some((eff) => eff.kind === "schedule_ai_task" && eff.taskId === taskId)).toBe(true);
    expect(e.unparkAiTask(taskId, "requeue", "owner", undefined, { actorKind: "human", humanApprovalVerified: true }))
      .toMatchObject({ ok: false, code: "TASK_NOT_PARKED" });

    expect(e.parkAiTask(taskId, "quota_exhausted", { note: "W3 收尾回滚探针" }).ok).toBe(true);
    const storage = (e as unknown as { storage: { appendAudit: (p: Record<string, unknown>) => unknown } }).storage;
    const originalAppendAudit = storage.appendAudit;
    let injected = false;
    storage.appendAudit = (p: Record<string, unknown>) => {
      if (!injected && p.action === "ai_task.dismiss") {
        injected = true;
        throw new Error("injected unpark audit failure");
      }
      return originalAppendAudit.call(storage, p);
    };
    let failed: any;
    try {
      failed = e.unparkAiTask(taskId, "dismiss", "owner", "确认放弃", { actorKind: "human", humanApprovalVerified: true });
    } finally {
      storage.appendAudit = originalAppendAudit;
    }
    expect(injected).toBe(true);
    expect(failed).toMatchObject({ ok: false, code: "AI_TASK_UNPARK_FAILED" });
    expect(failed.ok ? "" : failed.message).toContain("injected unpark audit failure");
    expect(e.listAiTasks().data.find((t) => t.taskId === taskId)?.status).toBe("parked");

    const control = readControl(dir);
    try {
      const allowAudits = control.audits("ai_task.requeue").filter((row) => row.decision === "allow");
      expect(allowAudits).toHaveLength(1);
      const audit = allowAudits[0];
      expect(audit).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "ai_task", target_id: taskId,
        decision: "allow", reason: "requeue: 预算恢复后重试",
        on_behalf_of: "human:owner", recorded_by: "panel:evolution", delegation_ref: `ai_task:${taskId}`,
      });
      expect(audit.event_id).toBe(requeued.data.eventId);
      const event = expectAllowEvent(control, audit, "ai_task.unparked");
      expect(event.event_id).toBe(requeued.data.eventId);
      expect(jsonOf(event.payload)).toMatchObject({
        action: "requeue", resolution: "unparked", previousParkReason: null, pendingClosed: requeued.data.pendingClosed, note: "预算恢复后重试",
      });
      expect(control.audits("ai_task.dismiss")).toHaveLength(0);
      expect(control.events().some((ev) => ev.type === "ai_task.unparked" && jsonOf(ev.payload).action === "dismiss")).toBe(false);
    } finally {
      control.db.close();
    }
  });

  it("keeps createFunction/importFunctionPackage policy precedence + implicit human default unchanged (documented residual)", () => {
    const { dir, engine: e } = startEngine("policy-residual");
    const deny = e.createPolicy({
      subjectKind: "principal",
      subjectId: "*",
      capability: "function.publish",
      scopeKind: "global",
      scopeId: "w3-finish-policy-deny",
      effect: "deny",
      reason: "w3 收尾策略优先于隐式 human 默认",
      grantedBy: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    expect(deny.ok).toBe(true);
    const denied = e.createFunction({
      slug: "w3-finish-policy-deny",
      name: "W3 策略优先探针",
      summary: "保留六层策略拒绝优先",
      status: "published",
      body: "策略拒绝时不得写入任何职能记录。",
    }, "owner", { actorKind: "human", humanApprovalVerified: true });
    expect(denied).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(denied.ok ? "" : denied.message).toContain("w3 收尾策略优先于隐式 human 默认");
    expect(e.getFunctionDetail("w3-finish-policy-deny").ok).toBe(false);

    const created = e.createFunction({
      slug: "w3-finish-implicit-human",
      name: "W3 隐式 human 默认探针",
      summary: "验证 createFunction 旧默认行为保持不变",
      status: "published",
      covers: ["策略默认"],
      doesNotCover: ["取代人门"],
      body: "隐式 human 默认探针正文：先完成核对再发布。",
    }, "owner");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const pkg = JSON.stringify({
      schema: "sffunction@1",
      slug: "w3-finish-import",
      name: "W3 导入探针",
      summary: "验证 importFunctionPackage 保留既有策略路径",
      level: "L1",
      covers: ["导入"],
      doesNotCover: ["自动发布"],
      body: "导入探针正文：先核对导入材料，再记录草案证据。",
      steps: [{ title: "核对", instruction: "核对导入材料", acceptance: "清单完整", evidenceRequired: true }],
    });
    const imported = e.importFunctionPackage(pkg, "owner", false);
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.data.status).toBe("review");

    const control = readControl(dir);
    try {
      const policyAudit = control.audits("function.publish").find((row) => row.decision === "deny")!;
      expect(policyAudit).toMatchObject({
        actor_kind: "human", actor_id: "owner", target_kind: "function", target_id: "w3-finish-policy-deny",
        recorded_by: "panel:functions", delegation_ref: "human_gate:function.publish",
      });
      expect(policyAudit.reason).toContain("[L2_explicit_deny]");
      expect(policyAudit.reason).toContain("w3 收尾策略优先于隐式 human 默认");
      const createAudit = control.audits("function.create_and_publish").find((row) => row.target_id === created.data.functionId)!;
      expect(createAudit).toMatchObject({
        actor_kind: "human", actor_id: "owner", recorded_by: "panel:functions",
        delegation_ref: "human_gate:function.publish", event_id: expect.any(String),
      });
      expect(control.audits("function.import").find((row) => row.target_id === imported.data.functionId)?.decision).toBe("allow");
    } finally {
      control.db.close();
    }
  });
});
