/**
 * DecisionHub Evolution, High-Risk Approvals & Analysis Batches HTTP Routes
 * (`src/host/routes/evolution-analysis-routes.ts`).
 */
import { isRegisteredAiTaskKind } from "../../app/ai-task-worker.ts";
import { normalizeScopeIdZh } from "../../app/llm-runtime-helper.ts";
import {
  isAnalysisAutoRunGroupKind,
  type AnalysisAutoRunner,
} from "../../app/analysis-auto-runner.ts";
import { parseAnalysisBatchItems, parseAnalysisGroupKind } from "../analysis-report.ts";
import { parseEvolutionProposalKind } from "../../domain/decision-evolution.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";
import { FIRST_RUN_GATE_EXPLICIT_TRIGGERS } from "../../app/onboarding/first-run-gate/index.ts";

/**
 * `analysisAutoRunner` is injected by `host/index.ts` into the shared route-deps object.
 * It stays optional here so existing callers/tests that build the older deps shape keep working.
 */
type EvolutionAnalysisDeps = RouteContext["deps"] & {
  readonly analysisAutoRunner?: AnalysisAutoRunner;
};

function getAutoRunner(deps: RouteContext["deps"]): AnalysisAutoRunner | undefined {
  return (deps as EvolutionAnalysisDeps).analysisAutoRunner;
}

const FIRST_RUN_GATE_RESUME_FAILED_MESSAGE = "首启后台恢复未完成，请稍后重试。";

/**
 * Explicit `POST /analysis/auto-run { action: "start" }` only: release a pending first-run
 * privacy gate before any model-driven analysis run starts (same semantics as the project /
 * memory onboarding start routes). The production host always injects `deps.firstRunGate`; a
 * missing port (older direct-call tests) keeps the original flow. Returns false when the route
 * must answer 500 FIRST_RUN_GATE_RESUME_FAILED and must NOT call `autoRunner.start`.
 */
async function releaseFirstRunGateForAutoRunStart(deps: RouteContext["deps"]): Promise<boolean> {
  const gate = deps.firstRunGate;
  if (!gate || typeof gate.readPending !== "function" || typeof gate.allowExplicit !== "function") {
    return true;
  }
  let pending: unknown;
  try {
    pending = gate.readPending();
  } catch {
    return false;
  }
  if (pending === false) return true;
  if (pending !== true) return false; // malformed read: fail closed
  let outcome: unknown;
  try {
    outcome = await gate.allowExplicit(FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask);
  } catch {
    return false;
  }
  return outcome !== null
    && typeof outcome === "object"
    && (outcome as { readonly pending?: unknown }).pending === false
    && typeof (outcome as { readonly changed?: unknown }).changed === "boolean";
}

export async function tryHandleEvolutionAnalysisRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/evolution/inbox") {
    deps.analysisRunner?.reapStaleRunningBatches();
    await rctx.respondDomain(deps.engine.getEvolutionInbox());
    return true;
  }

  // KPI-2 owner-only: cumulative distilled signals, paginated & fresh (no cache).
  if (method === "GET" && subpath === "/evolution/signals") {
    if (!rctx.requireOwner()) return true;
    const rawLimit = Number(rctx.sp.get("limit") ?? 50);
    const rawOffset = Number(rctx.sp.get("offset") ?? 0);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    await rctx.respondDomain(deps.engine.listDistilledSignals({ limit, offset }));
    return true;
  }

  if (method === "POST" && subpath === "/evolution/proposals") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const kind = parseEvolutionProposalKind(String(b.kind));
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
    const rawKind: unknown = b.kind === undefined ? "judge" : b.kind;
    if (!isRegisteredAiTaskKind(rawKind)) {
      rctx.sendJson(400, false, null, {
        code: "AI_TASK_KIND_UNREGISTERED",
        message: "不支持的后台任务类型",
      });
      return true;
    }
    await rctx.respondDomain(
      deps.engine.enqueueAiTask({
        kind: rawKind,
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
        message: "不支持的操作，请重试",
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
        humanApprovalVerified: isOwner,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  // Owner-only auto-run control: one process-wide loop ("single-flight") across the three
  // main groups. `corpus_distill` remains manual-only; background state is process memory only.
  if (method === "GET" && subpath === "/analysis/auto-run") {
    if (!rctx.requireOwner()) return true;
    const autoRunner = getAutoRunner(deps);
    if (!autoRunner) {
      rctx.sendJson(503, false, null, {
        code: "AUTO_RUN_UNAVAILABLE",
        message: "自动分析暂未就绪，请稍后重试",
      });
      return true;
    }
    rctx.sendJson(200, true, { runs: autoRunner.getStates() }, null);
    return true;
  }

  if (method === "POST" && subpath === "/analysis/auto-run") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const action = b.action === "start" || b.action === "stop" ? b.action : null;
    if (!action) {
      rctx.sendJson(400, false, null, {
        code: "INVALID_AUTO_RUN_ACTION",
        message: "不支持的操作，请重试",
      });
      return true;
    }
    const rawGroupKind = typeof b.groupKind === "string" ? b.groupKind : "";
    if (!isAnalysisAutoRunGroupKind(rawGroupKind)) {
      rctx.sendJson(400, false, null, {
        code: "AUTO_RUN_UNSUPPORTED",
        message:
          rawGroupKind === "corpus_distill"
            ? "深度提炼不支持自动运行，请在菜单中手动启动"
            : "该分组不支持自动运行",
      });
      return true;
    }
    const autoRunner = getAutoRunner(deps);
    if (!autoRunner) {
      rctx.sendJson(503, false, null, {
        code: "AUTO_RUN_UNAVAILABLE",
        message: "自动分析暂未就绪，请稍后重试",
      });
      return true;
    }
    if (action === "stop") {
      const stopped = autoRunner.stop(rawGroupKind);
      if (!stopped.ok) {
        rctx.sendJson(400, false, null, { code: stopped.code, message: stopped.message });
        return true;
      }
      rctx.sendJson(200, true, stopped.state, null);
      return true;
    }
    if (!(await releaseFirstRunGateForAutoRunStart(deps))) {
      rctx.sendJson(500, false, null, {
        code: "FIRST_RUN_GATE_RESUME_FAILED",
        message: FIRST_RUN_GATE_RESUME_FAILED_MESSAGE,
      });
      return true;
    }
    const started = autoRunner.start(rawGroupKind, {
      order: b.order === "oldest" ? "oldest" : "newest",
      includeSubagents: b.includeSubagents === true,
    });
    if (!started.ok) {
      const status =
        started.code === "ANALYSIS_BUSY"
          ? 409
          : started.code === "AUTO_RUN_START_FAILED"
            ? 500
            : started.code === "AUTO_RUN_UNSUPPORTED"
              ? 400
              : 503;
      rctx.sendJson(status, false, null, { code: started.code, message: started.message });
      return true;
    }
    rctx.sendJson(200, true, started.state, null);
    return true;
  }

  if (method === "GET" && subpath === "/analysis/overview") {
    deps.analysisRunner?.reapStaleRunningBatches();
    await rctx.respondDomain(deps.engine.getAnalysisOverview());
    return true;
  }

  if (method === "POST" && (subpath === "/analysis/batches/pull" || subpath === "/analysis/batches/run")) {
    if (!rctx.requireOwner()) return true;
    if (getAutoRunner(deps)?.hasActiveRun()) {
      rctx.sendJson(409, false, null, {
        code: "ANALYSIS_BUSY",
        message: "自动运行进行中，请先停止自动运行",
      });
      return true;
    }
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    // Re-check after awaiting the request body: an auto-run may have started while this
    // manual pull was still streaming. This check and pullNextAnalysisBatch below run in
    // the same synchronous turn, so start() and manual pulls cannot both claim a batch.
    if (getAutoRunner(deps)?.hasActiveRun()) {
      rctx.sendJson(409, false, null, {
        code: "ANALYSIS_BUSY",
        message: "自动运行进行中，请先停止自动运行",
      });
      return true;
    }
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
        rctx.sendJson(404, false, null, { code: "BATCH_NOT_FOUND", message: aborted.message ?? "未找到该分析批次" });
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
    await rctx.respondDomain(
      deps.engine.reportAnalysisBatch({
        batchId: seg[2]!,
        ...parseAnalysisBatchItems(b, normalizeScopeIdZh),
        actorId: rctx.actorFromBody(b, isOwner),
      }),
    );
    return true;
  }

  return false;
}
