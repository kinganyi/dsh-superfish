/**
 * DecisionHub Evolution, High-Risk Approvals & Analysis Batches HTTP Routes
 * (`src/host/routes/evolution-analysis-routes.ts`).
 */
import { normalizeScopeIdZh } from "../../app/llm-runtime-helper.ts";
import type { AnalysisGroupKind } from "../../domain/decision-evolution.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

const VALID_ANALYSIS_GROUP_KINDS: readonly AnalysisGroupKind[] = [
  "vault_analysis",
  "corpus_triage",
  "corpus_distill",
  "memory_consolidate",
];

function parseAnalysisGroupKind(raw: unknown): AnalysisGroupKind {
  const s = String(raw ?? "");
  return VALID_ANALYSIS_GROUP_KINDS.includes(s as AnalysisGroupKind)
    ? (s as AnalysisGroupKind)
    : "vault_analysis";
}

export async function tryHandleEvolutionAnalysisRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/evolution/inbox") {
    deps.analysisRunner?.reapStaleRunningBatches();
    await rctx.respondDomain(deps.engine.getEvolutionInbox());
    return true;
  }

  if (method === "POST" && subpath === "/evolution/proposals") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const kind = ["rule", "lesson", "procedure", "preference"].includes(String(b.kind))
      ? (String(b.kind) as "rule" | "lesson" | "procedure" | "preference")
      : "lesson";
    const actor = rctx.actorFromBody(b, isOwner);
    const rawProposedBy = typeof b.proposedBy === "string" && b.proposedBy.trim().length > 0 ? b.proposedBy.trim() : "";
    // NEVER trust client-supplied `"human:..."` prefix to escalate proposerKind!
    const safeProposedBy = isOwner
      ? (rawProposedBy || `human:${actor}`)
      : (rawProposedBy && !/^human:/i.test(rawProposedBy)
          ? rawProposedBy
          : `panel:${actor.replace(/^human:/i, "")}`);
    await rctx.respondDomain(
      deps.engine.proposeEvolutionItem({
        scopeId: typeof b.scopeId === "string" && b.scopeId.trim() ? b.scopeId.trim() : "通用经验",
        kind,
        title: String(b.title ?? ""),
        body: String(b.body ?? ""),
        proposedBy: safeProposedBy,
        proposerKind: isOwner ? "human" : "panel",
        attribution: rctx.panelAttribution(isOwner, actor).attribution,
        autoPreflight: b.autoPreflight !== false,
      }),
      201,
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "evolution"
    && seg[1] === "proposals"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const proposalId = seg[2]!;
    const actor = rctx.actorFromBody(b, isOwner);
    if (seg[3] === "preflight") {
      await rctx.respondDomain(deps.engine.preflightEvolutionProposal(proposalId));
      return true;
    }
    if (seg[3] === "adopt") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:evolution.adopt");
      await rctx.respondDomain(
        deps.engine.adoptEvolutionProposal({
          proposalId,
          editedTitle: typeof b.title === "string" ? b.title : undefined,
          editedBody: typeof b.body === "string" ? b.body : undefined,
          admissionNote: typeof b.admissionNote === "string" ? b.admissionNote : undefined,
          note: typeof b.note === "string" ? b.note : undefined,
          actorKind: attr.actorKind,
          actorId: actor,
          // v2.7 C2 (#2): only a transport-verified owner may sign a cross-session admission.
          humanApprovalVerified: attr.humanApprovalVerified,
          attribution: attr.attribution,
        }),
      );
      return true;
    }
    if (seg[3] === "reject") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:evolution.reject");
      await rctx.respondDomain(
        deps.engine.rejectEvolutionProposal({
          proposalId,
          reason: String(b.reason ?? ""),
          actorKind: attr.actorKind,
          actorId: actor,
          attribution: attr.attribution,
        }),
      );
      return true;
    }
    if (seg[3] === "snooze") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:evolution.snooze");
      await rctx.respondDomain(
        deps.engine.snoozeEvolutionProposal({
          proposalId,
          reason: typeof b.reason === "string" ? b.reason : undefined,
          actorKind: attr.actorKind,
          actorId: actor,
          attribution: attr.attribution,
        }),
      );
      return true;
    }
    if (seg[3] === "delegate-ai") {
      const attr = rctx.panelAttribution(isOwner, actor, "human_gate:evolution.ai_delegate");
      await rctx.respondDomain(
        deps.engine.delegateEvolutionProposalToAi({
          proposalId,
          actorId: actor,
          actorKind: attr.actorKind,
          // v2.9: only a transport-verified owner click may authorize the AI admission judge.
          humanApprovalVerified: attr.humanApprovalVerified,
          attribution: attr.attribution,
        }),
      );
      return true;
    }
  }

  if (method === "POST" && subpath === "/evolution/signals/case-tag") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    await rctx.respondDomain(
      deps.engine.recordConversationCaseTag({
        scopeId: typeof b.scopeId === "string" && b.scopeId.trim() ? b.scopeId.trim() : "通用经验",
        kind: b.kind === "negative" ? "negative" : "golden",
        title: String(b.title ?? ""),
        excerpt: String(b.excerpt ?? ""),
        note: typeof b.note === "string" ? b.note : undefined,
        sessionId: typeof b.sessionId === "string" ? b.sessionId : undefined,
        actorKind: attr.actorKind,
        actorId: actor,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  if (method === "GET" && subpath === "/evolution/tasks") {
    await rctx.respondDomain(deps.engine.listAiTasks(40));
    return true;
  }

  if (method === "POST" && subpath === "/evolution/tasks/enqueue") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    await rctx.respondDomain(
      deps.engine.enqueueAiTask({
        kind: String(b.kind ?? "judge"),
        scope: typeof b.scope === "string" ? b.scope : "global",
        payload: (b.payload && typeof b.payload === "object" ? b.payload : {}) as Record<string, unknown>,
        estimateUnits: typeof b.estimateUnits === "number" ? b.estimateUnits : 1,
      }),
      201,
    );
    return true;
  }

  if (method === "POST" && subpath === "/evolution/tasks/tick") {
    if (!rctx.requireOwner()) return true;
    const outcome = deps.triggerWorkerTick ? await deps.triggerWorkerTick() : { status: "idle" };
    rctx.sendJson(200, true, outcome, null);
    return true;
  }

  // v2.7 B3 — resume (`requeue`) or dispose (`dismiss`) a `parked` AI task.
  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "evolution"
    && seg[1] === "tasks"
    && seg[3] === "unpark"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const action = String(b.action ?? "");
    if (action !== "requeue" && action !== "dismiss") {
      rctx.sendJson(400, false, null, {
        code: "INVALID_UNPARK_ACTION",
        message: `action 必须是 requeue 或 dismiss（收到 ${action || "(empty)"}）`,
      });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, `ai_task:${seg[2]!}`);
    await rctx.respondDomain(
      deps.engine.unparkAiTask(
        seg[2]!,
        action,
        actor,
        typeof b.note === "string" ? b.note : undefined,
        { actorKind: attr.actorKind, attribution: attr.attribution },
      ),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "approvals" && seg[2] === "decide" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, `approval:${seg[1]!}`);
    await rctx.respondDomain(
      deps.engine.decideHighRiskApproval({
        approvalId: seg[1]!,
        decision: b.decision === "approved" ? "approved" : "rejected",
        actorKind: attr.actorKind,
        actorId: actor,
        note: typeof b.note === "string" ? b.note : undefined,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  if (method === "GET" && subpath === "/analysis/overview") {
    deps.analysisRunner?.reapStaleRunningBatches();
    await rctx.respondDomain(deps.engine.getAnalysisOverview());
    return true;
  }

  if (method === "POST" && (subpath === "/analysis/batches/pull" || subpath === "/analysis/batches/run")) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const gk = parseAnalysisGroupKind(b.groupKind);
    const order = b.order === "oldest" ? "oldest" : "newest";
    const includeSubagents = b.includeSubagents === true;
    const analystSessionUid = typeof b.analystSessionUid === "string" ? b.analystSessionUid : null;
    const pulled = deps.engine.pullNextAnalysisBatch({
      groupKind: gk,
      batchSize: typeof b.batchSize === "number" ? b.batchSize : undefined,
      analystSessionUid,
      order,
      includeSubagents,
    });
    if (!pulled.ok) {
      await rctx.respondDomain(pulled);
      return true;
    }
    if (analystSessionUid && analystSessionUid.trim().length > 0) {
      deps.onAnalystSessionMarked?.({
        host: "dsh",
        sessionId: analystSessionUid.trim(),
        sessionUid: analystSessionUid.trim(),
      });
    }
    const wantsAutoRun = subpath === "/analysis/batches/run" ? b.autoRun !== false : b.autoRun === true;
    const shouldAutoRun = wantsAutoRun && pulled.data.items.length > 0 && Boolean(deps.analysisRunner);
    if (shouldAutoRun && deps.analysisRunner) {
      deps.analysisRunner.startBatch(pulled.data.batch, pulled.data.items);
    }
    if (pulled.effects.length > 0) {
      await deps.outbox.flush(pulled.effects);
    }
    rctx.sendJson(201, true, {
      batch: pulled.data.batch,
      items: pulled.data.items,
      running: shouldAutoRun,
    }, null);
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "analysis"
    && seg[1] === "batches"
    && seg[3] === "abort"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const batchId = seg[2]!;
    if (deps.analysisRunner) {
      const aborted = deps.analysisRunner.abortBatch(batchId);
      if (!aborted.ok) {
        rctx.sendJson(404, false, null, { code: "BATCH_NOT_FOUND", message: aborted.message ?? `未找到分析批次：${batchId}` });
        return true;
      }
      rctx.sendJson(200, true, aborted, null);
      return true;
    }
    await rctx.respondDomain(
      deps.engine.failAnalysisBatch(batchId, "已由用户手动中止", undefined, "aborted"),
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "analysis"
    && seg[1] === "batches"
    && seg[3] === "report"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const classifications = Array.isArray(b.classifications)
      ? b.classifications
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
          .map((x) => ({
            docId: String(x.docId ?? ""),
            category: String(x.category ?? ""),
            summary: typeof x.summary === "string" ? x.summary : "",
          }))
      : undefined;
    const triageVerdicts = Array.isArray(b.triageVerdicts)
      ? b.triageVerdicts
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
          .map((x) => ({
            segmentId: Number(x.segmentId),
            verdict: (x.verdict === "high_value" || x.verdict === "junk" ? x.verdict : "skip") as
              | "high_value"
              | "junk"
              | "skip",
            reason: typeof x.reason === "string" ? x.reason : "",
            botId: typeof x.botId === "string" ? x.botId : null,
          }))
      : undefined;
    const proposals = Array.isArray(b.proposals)
      ? b.proposals
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
          .map((x) => {
            const tags = Array.isArray(x.tags)
              ? x.tags
                  .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
                  .map((t) => t.trim().slice(0, 48))
              : undefined;
            const supersedesEntryId =
              typeof x.supersedesEntryId === "string" && x.supersedesEntryId.trim().length > 0
                ? x.supersedesEntryId.trim()
                : undefined;
            const sourceRefs = Array.isArray(x.sourceRefs)
              ? x.sourceRefs.filter((r) => r !== null && r !== undefined && String(r).trim().length > 0)
              : undefined;
            return {
              scopeId: normalizeScopeIdZh(x.scopeId),
              kind: (["rule", "lesson", "procedure", "preference"].includes(String(x.kind))
                ? String(x.kind)
                : "lesson") as "rule" | "lesson" | "procedure" | "preference",
              title: String(x.title ?? ""),
              body: String(x.body ?? ""),
              ...(tags && tags.length > 0 ? { tags } : {}),
              ...(supersedesEntryId ? { supersedesEntryId } : {}),
              ...(sourceRefs && sourceRefs.length > 0 ? { sourceRefs } : {}),
            };
          })
      : undefined;
    await rctx.respondDomain(
      deps.engine.reportAnalysisBatch({
        batchId: seg[2]!,
        classifications,
        triageVerdicts,
        proposals,
        actorId: rctx.actorFromBody(b, isOwner),
      }),
    );
    return true;
  }

  return false;
}
