/**
 * v3.1 KR Governance Owner HTTP Routes (`src/host/routes/projects-kr-routes.ts`).
 *
 * Every route here is Owner-only on the panel (`requireOwner` + panelAttribution 4-slot audit).
 * AI/bots never reach these routes: they only have `superfish_propose_key_result` and
 * `superfish_submit_kr_delivery` tools with trusted-actor role checks. Human gates (approve /
 * reject / edit / adopt / accept / reject delivery / retire / reopen) are NOT on EngineForTools.
 */
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";
import type { KrProposalStatus } from "../../domain/kr-governance.ts";

const PROPOSAL_STATUSES: ReadonlySet<string> = new Set(["proposed", "approved", "rejected", "superseded", "withdrawn"]);
const FORBIDDEN_KR_FIELDS: readonly string[] = [
  "status",
  "progressPct",
  "progress_pct",
  "lifecycle",
  "achieved",
  "achievedBy",
  "achievedAt",
  "achieved_by",
  "achieved_at",
];

function pickOwnerEdits(body: Record<string, unknown>): Record<string, unknown> | null {
  if (body.edits && typeof body.edits === "object" && !Array.isArray(body.edits)) {
    return body.edits as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (const key of [
    "title",
    "deliverable",
    "visibleOutcome",
    "acceptance",
    "requiredKinds",
    "deliverableSpec",
    "streamId",
    "ownerBotId",
    "dueAt",
    ...FORBIDDEN_KR_FIELDS,
  ]) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  return Object.keys(out).length > 0 ? out : null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export async function tryHandleProjectsKrRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, seg, sp, isOwner, deps } = rctx;
  const engine = deps.engine;

  // ── GET /projects/:key/key-result-proposals ───────────────────────────────
  if (method === "GET" && seg.length === 3 && seg[0] === "projects" && seg[2] === "key-result-proposals" && SAFE_ID_RE.test(seg[1]!)) {
    const rawStatus = sp.get("status");
    const status = rawStatus && PROPOSAL_STATUSES.has(rawStatus) ? (rawStatus as KrProposalStatus) : undefined;
    await rctx.respondDomain(engine.listKeyResultProposals(seg[1]!, status));
    return true;
  }

  // ── POST /projects/:key/key-result-proposals (Owner drafts a proposal, optional) ──
  if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "key-result-proposals" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    await rctx.respondDomain(
      engine.proposeKeyResult({
        projectKey: seg[1]!,
        krId: typeof b.krId === "string" && b.krId.trim() ? b.krId.trim() : null,
        baseVersion: typeof b.baseVersion === "number" ? b.baseVersion : undefined,
        title: String(b.title ?? ""),
        deliverable: String(b.deliverable ?? ""),
        visibleOutcome: String(b.visibleOutcome ?? ""),
        acceptance: String(b.acceptance ?? ""),
        requiredKinds: b.requiredKinds,
        deliverableSpec: b.deliverableSpec,
        streamId: typeof b.streamId === "string" ? b.streamId : undefined,
        ownerBotId: typeof b.ownerBotId === "string" ? b.ownerBotId : undefined,
        dueAt: typeof b.dueAt === "string" || b.dueAt === null ? b.dueAt : undefined,
        rationale: typeof b.rationale === "string" ? b.rationale : undefined,
        sourceMessageId: typeof b.sourceMessageId === "string" ? b.sourceMessageId : null,
        openQuestions: Array.isArray(b.openQuestions) ? b.openQuestions.map(String) : [],
        proposedByKind: "human",
        proposedById: actor,
        actorId: actor,
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  // ── POST /projects/:key/key-result-proposals/:proposalId/approve|reject (STRICT OWNER) ──
  if (
    method === "POST"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "key-result-proposals"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
    && (seg[4] === "approve" || seg[4] === "reject")
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const delegationRef = seg[4] === "approve" ? "human_gate:project.kr.approve" : "human_gate:project.kr.reject";
    const attr = rctx.panelAttribution(isOwner, actor, delegationRef);
    if (seg[4] === "approve") {
      await rctx.respondDomain(
        engine.approveKeyResultProposal({
          proposalId: seg[3]!,
          projectKey: seg[1]!,
          actorId: actor,
          note: typeof b.note === "string" ? b.note : undefined,
          edits: pickOwnerEdits(b),
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    } else {
      await rctx.respondDomain(
        engine.rejectKeyResultProposal({
          proposalId: seg[3]!,
          projectKey: seg[1]!,
          actorId: actor,
          note: typeof b.note === "string" ? b.note : undefined,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    }
    return true;
  }

  // ── GET /projects/:key/key-results/nudge-candidates (backend facts only) ──────
  if (method === "GET" && seg.length === 4 && seg[0] === "projects" && seg[2] === "key-results" && seg[3] === "nudge-candidates" && SAFE_ID_RE.test(seg[1]!)) {
    const now = sp.get("now") ?? undefined;
    await rctx.respondDomain(
      engine.listKeyResultNudgeCandidates(seg[1]!, {
        ...(now ? { now } : {}),
        ...(sp.get("staleAfterHours") ? { staleAfterHours: Number(sp.get("staleAfterHours")) } : {}),
      }),
    );
    return true;
  }

  // ── GET /projects/:key/key-results/:krId/deliveries ───────────────────────
  if (
    method === "GET"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "key-results"
    && seg[4] === "deliveries"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    // Cross-project isolation: the KR must belong to the project named in the path.
    const detail = engine.getProjectDetail(seg[1]!);
    if (!detail.ok) {
      await rctx.respondDomain(detail);
      return true;
    }
    const kr = engine.getKeyResult(seg[3]!);
    if (!kr.ok || kr.data.projectId !== detail.data.project.projectId) {
      rctx.sendJson(404, false, null, {
        code: "KR_NOT_FOUND",
        message: "未找到该关键成果",
      });
      return true;
    }
    await rctx.respondDomain(engine.listKeyResultDeliveries(seg[3]!));
    return true;
  }

  // ── POST /projects/:key/key-results (Owner creates active v1 or edits definition) ──
  if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "key-results" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    if (typeof b.krId === "string" && b.krId.trim().length > 0) {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.update");
      await rctx.respondDomain(
        engine.updateKeyResultDefinition({
          krId: b.krId.trim(),
          projectKey: seg[1]!,
          baseVersion: typeof b.baseVersion === "number" ? b.baseVersion : (undefined as unknown as number),
          edits: pickOwnerEdits(b) ?? {},
          actorId: actor,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
      return true;
    }
    const forbidden = FORBIDDEN_KR_FIELDS.filter((k) => b[k] !== undefined);
    if (forbidden.length > 0) {
      rctx.sendJson(400, false, null, {
        code: "FIELD_NOT_ALLOWED",
        message: "新建关键成果时不能设置状态、进度等由系统维护的字段",
      });
      return true;
    }
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.create");
    await rctx.respondDomain(
      engine.createKeyResult({
        projectKey: seg[1]!,
        title: String(b.title ?? ""),
        deliverable: String(b.deliverable ?? ""),
        visibleOutcome: String(b.visibleOutcome ?? ""),
        acceptance: String(b.acceptance ?? ""),
        requiredKinds: b.requiredKinds,
        deliverableSpec: b.deliverableSpec,
        streamId: typeof b.streamId === "string" && b.streamId.trim() ? b.streamId.trim() : null,
        ownerBotId: typeof b.ownerBotId === "string" && b.ownerBotId.trim() ? b.ownerBotId.trim() : null,
        dueAt: typeof b.dueAt === "string" || b.dueAt === null ? b.dueAt : null,
        actorId: actor,
        actorKind: attr.actorKind,
        humanApprovalVerified: isOwner,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  // ── PATCH /projects/:key/key-results/:krId (Owner edit definition, baseVersion required) ──
  if (
    method === "PATCH"
    && seg.length === 4
    && seg[0] === "projects"
    && seg[2] === "key-results"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.update");
    await rctx.respondDomain(
      engine.updateKeyResultDefinition({
        krId: seg[3]!,
        projectKey: seg[1]!,
        baseVersion: typeof b.baseVersion === "number" ? b.baseVersion : (undefined as unknown as number),
        edits: pickOwnerEdits(b) ?? {},
        actorId: actor,
        actorKind: attr.actorKind,
        humanApprovalVerified: isOwner,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  // ── DELETE /projects/:key/key-results/:krId or legacy /key-results/:krId → soft retire ──
  if (
    method === "DELETE"
    && (
      (seg.length === 4 && seg[0] === "projects" && seg[2] === "key-results" && SAFE_ID_RE.test(seg[1]!) && SAFE_ID_RE.test(seg[3]!))
      || (seg.length === 2 && seg[0] === "key-results" && SAFE_ID_RE.test(seg[1]!))
    )
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    // 400/413 已由 readJsonBodyOrReply 写出：必须就此返回，绝不能继续退役 KR 或二次写响应。
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.retire");
    const krId = seg.length === 4 ? seg[3]! : seg[1]!;
    const projectKey = seg.length === 4 ? seg[1]! : undefined;
    await rctx.respondDomain(
      engine.retireKeyResult({
        krId,
        ...(projectKey ? { projectKey } : {}),
        actorId: actor,
        note: typeof b.note === "string" ? b.note : (sp.get("note") ?? undefined),
        actorKind: attr.actorKind,
        humanApprovalVerified: isOwner,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  // ── POST /projects/:key/key-results/:krId/adopt-legacy | reopen | retire | deliveries ──
  if (
    method === "POST"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "key-results"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
    && ["adopt-legacy", "reopen", "retire", "deliveries"].includes(seg[4]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    if (seg[4] === "adopt-legacy") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.adopt_legacy");
      await rctx.respondDomain(
        engine.adoptLegacyKeyResult({
          krId: seg[3]!,
          projectKey: seg[1]!,
          title: optionalString(b.title),
          deliverable: typeof b.deliverable === "string" ? b.deliverable : undefined,
          visibleOutcome: typeof b.visibleOutcome === "string" ? b.visibleOutcome : undefined,
          acceptance: typeof b.acceptance === "string" ? b.acceptance : undefined,
          requiredKinds: b.requiredKinds,
          deliverableSpec: b.deliverableSpec,
          streamId: b.streamId === null || typeof b.streamId === "string" ? (b.streamId as string | null) : undefined,
          ownerBotId: b.ownerBotId === null || typeof b.ownerBotId === "string" ? (b.ownerBotId as string | null) : undefined,
          dueAt: b.dueAt === null || typeof b.dueAt === "string" ? (b.dueAt as string | null) : undefined,
          note: typeof b.note === "string" ? b.note : undefined,
          actorId: actor,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    } else if (seg[4] === "reopen") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.reopen");
      await rctx.respondDomain(
        engine.reopenKeyResult({
          krId: seg[3]!,
          projectKey: seg[1]!,
          actorId: actor,
          note: typeof b.note === "string" ? b.note : undefined,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    } else if (seg[4] === "retire") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.retire");
      await rctx.respondDomain(
        engine.retireKeyResult({
          krId: seg[3]!,
          projectKey: seg[1]!,
          actorId: actor,
          note: typeof b.note === "string" ? b.note : undefined,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    } else {
      // deliveries (Owner panel submit)
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.submit_delivery");
      await rctx.respondDomain(
        engine.submitKeyResultDelivery({
          projectKey: seg[1]!,
          krId: seg[3]!,
          kind: String(b.kind ?? ""),
          target: String(b.target ?? ""),
          note: typeof b.note === "string" ? b.note : undefined,
          supersedesDeliveryId: typeof b.supersedesDeliveryId === "string" && b.supersedesDeliveryId.trim() ? b.supersedesDeliveryId.trim() : null,
          actorId: actor,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
        201,
      );
    }
    return true;
  }

  // ── POST /projects/:key/key-results/:krId/deliveries/:deliveryId/accept|reject|withdraw|reverify ──
  if (
    method === "POST"
    && seg.length === 7
    && seg[0] === "projects"
    && seg[2] === "key-results"
    && seg[4] === "deliveries"
    && ["accept", "reject", "withdraw", "reverify"].includes(seg[6]!)
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
    && SAFE_ID_RE.test(seg[5]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const action = seg[6]!;
    const krId = seg[3]!;
    const deliveryId = seg[5]!;
    if (action === "accept") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.accept_delivery");
      await rctx.respondDomain(
        engine.acceptKeyResultDelivery({
          krId,
          deliveryId,
          projectKey: seg[1]!,
          actorId: actor,
          note: typeof b.note === "string" ? b.note : undefined,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    } else if (action === "reject") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.reject_delivery");
      await rctx.respondDomain(
        engine.rejectKeyResultDelivery({
          krId,
          deliveryId,
          projectKey: seg[1]!,
          actorId: actor,
          note: typeof b.note === "string" ? b.note : undefined,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    } else if (action === "withdraw") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.withdraw_delivery");
      await rctx.respondDomain(
        engine.withdrawKeyResultDelivery({
          deliveryId,
          krId,
          actorId: actor,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    } else {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.reverify_delivery");
      await rctx.respondDomain(
        engine.reverifyKeyResultDelivery({
          deliveryId,
          actorId: actor,
          actorKind: attr.actorKind,
          humanApprovalVerified: isOwner,
          attribution: attr.attribution,
        }),
      );
    }
    return true;
  }

  return false;
}
