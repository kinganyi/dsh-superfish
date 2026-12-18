/**
 * BOTs, Functions (`sffunction@1`), Writers & Dynamic Delegation HTTP Routes (`src/host/routes/bots-functions-routes.ts`).
 */
import type {
  FunctionProposalKind,
  FunctionStepDraft,
} from "../../domain/bots-functions.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

function parseFunctionStepsInput(raw: unknown): readonly FunctionStepDraft[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
    .map((s, idx) => ({
      ordinal: typeof s.ordinal === "number" && Number.isFinite(s.ordinal) ? Math.floor(s.ordinal) : idx + 1,
      title: String(s.title ?? `Step ${idx + 1}`).trim(),
      instruction: String(s.instruction ?? "").trim() || String(s.title ?? "执行步骤").trim(),
      acceptance: String(s.acceptance ?? "完成并留存产出证据").trim(),
      evidenceRequired: s.evidenceRequired !== false,
    }));
}

function parseOptionalRecord(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return undefined;
}

// R1 — panel-supplied draft contextJson may carry arbitrary metadata, but NEVER the reserved
// gate/merge/retirement policy keys. (Server-trusted policy comes only from controlled args.)
const RESERVED_DRAFT_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  "proposalKind",
  "mergeStrategy",
  "mergeSourceIds",
  "mergedFrom",
  "mergedFromSlugs",
  "copiedStepCount",
  "copiedCaseCount",
  "autoWhyChange",
  "trustedKind",
]);

function parseDraftContextJson(raw: unknown): Record<string, unknown> | undefined {
  const rec = parseOptionalRecord(raw);
  if (!rec) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (RESERVED_DRAFT_CONTEXT_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export async function tryHandleBotsFunctionsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, sp, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/bots") {
    await rctx.respondDomain(deps.engine.listBots());
    return true;
  }

  if (method === "POST" && subpath === "/bots") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.createBot(
        {
          name: String(b.name ?? ""),
          scopeKind: b.scopeKind === "project" ? "project" : "org",
          scopeId: typeof b.scopeId === "string" && b.scopeId.trim() ? b.scopeId.trim() : "org:default",
          personaRef: typeof b.personaRef === "string" ? b.personaRef : null,
          whenText: typeof b.whenText === "string" ? b.whenText : "",
          expectedText: typeof b.expectedText === "string" ? b.expectedText : "",
          avoidText: typeof b.avoidText === "string" ? b.avoidText : "",
          promptContent: typeof b.promptContent === "string" ? b.promptContent : undefined,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  if (method === "GET" && seg.length === 2 && seg[0] === "bots" && SAFE_ID_RE.test(seg[1]!)) {
    await rctx.respondDomain(deps.engine.getBotDetail(seg[1]!));
    return true;
  }

  // ── PATCH /bots/:botId/runtime-node — owner-only runtime location switch ───
  // Body: { nodeId: string | null } (null = local default). Independent from rename: never touches
  // name / activeVersion / persona / sessions; `changed:false` when the value is unchanged.
  if (method === "PATCH" && seg.length === 3 && seg[0] === "bots" && seg[2] === "runtime-node" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    if (!Object.prototype.hasOwnProperty.call(b, "nodeId")) {
      rctx.sendJson(400, false, null, {
        code: "INVALID_RUNTIME_NODE_ID",
        message: "请求体必须包含 nodeId（远程驻点字符串，或 null 表示本机默认）",
      });
      return true;
    }
    const rawNodeId = b.nodeId;
    if (rawNodeId !== null && typeof rawNodeId !== "string") {
      rctx.sendJson(400, false, null, {
        code: "INVALID_RUNTIME_NODE_ID",
        message: "nodeId 必须是字符串或 null",
      });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const res = deps.engine.setBotRuntimeNode(
      seg[1]!,
      rawNodeId === null ? null : rawNodeId,
      actor,
      rctx.panelAttribution(isOwner, actor),
    );
    if (!res.ok) {
      const status = res.code.endsWith("NOT_FOUND")
        ? 404
        : res.code === "RUNTIME_NODE_DISABLED"
          ? 409
          : 400;
      rctx.sendJson(status, false, null, { code: res.code, message: res.message });
      return true;
    }
    if (res.effects.length > 0) {
      await deps.outbox.flush(res.effects);
    }
    rctx.sendJson(200, true, {
      ...res.data.bot,
      previousNodeId: res.data.previousNodeId,
      changed: res.data.changed,
    }, null);
    return true;
  }

  // ── PATCH /bots/:botId — owner-only rename (no AI rename tool) ─────────────
  // Body: { name }. Returns BotDetailView fields + `{ previousName, changed, sessionsRenamed,
  // sessionsFailed }`; active session titles containing the old name are synced via
  // `renameSession` (host rename + sf_sessions.title) and partial failures are reported per item.
  if (method === "PATCH" && seg.length === 2 && seg[0] === "bots" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const dispatcher = rctx.steeringDispatcher ?? deps.steeringDispatcher;
    const rawName = typeof b.name === "string" ? b.name : "";
    if (dispatcher && typeof dispatcher.renameBot === "function") {
      const res = await dispatcher.renameBot(seg[1]!, rawName, actor, {
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      });
      if (!res.ok) {
        const status =
          res.code === "BOT_NAME_CONFLICT"
            ? 409
            : res.code === "BOT_NOT_FOUND"
              ? 404
              : 400;
        rctx.sendJson(status, false, null, { code: res.code, message: res.message });
        return true;
      }
      rctx.sendJson(
        200,
        true,
        {
          ...res.bot,
          previousName: res.previousName,
          changed: res.changed,
          sessionsRenamed: res.sessionsRenamed,
          sessionsFailed: res.sessionsFailed,
        },
        null,
      );
      return true;
    }
    const renamed = deps.engine.renameBot(seg[1]!, rawName, actor, {
      actorKind: attr.actorKind,
      attribution: attr.attribution,
    });
    if (!renamed.ok) {
      const status =
        renamed.code === "BOT_NAME_CONFLICT" ? 409 : renamed.code === "BOT_NOT_FOUND" ? 404 : 400;
      rctx.sendJson(status, false, null, { code: renamed.code, message: renamed.message });
      return true;
    }
    rctx.sendJson(
      200,
      true,
      {
        ...renamed.data.bot,
        previousName: renamed.data.previousName,
        changed: renamed.data.changed,
        sessionsRenamed: [],
        sessionsFailed: [],
      },
      null,
    );
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "bots" && seg[2] === "sessions" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(deps.engine.listSessionsByBot(seg[1]!));
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "bots" && seg[2] === "memories" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const rawLimit = sp.get("limit");
    const parsedLimit = rawLimit !== null ? Number(rawLimit) : 50;
    await rctx.respondDomain(
      deps.engine.listBotSharedMemories(seg[1]!, Number.isFinite(parsedLimit) ? parsedLimit : 50),
    );
    return true;
  }

  if (method === "PATCH" && seg.length === 3 && seg[0] === "bots" && seg[2] === "version" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.updateBotVersion(
        seg[1]!,
        {
          whenText: typeof b.whenText === "string" ? b.whenText : undefined,
          expectedText: typeof b.expectedText === "string" ? b.expectedText : undefined,
          avoidText: typeof b.avoidText === "string" ? b.avoidText : undefined,
          promptContent: typeof b.promptContent === "string" ? b.promptContent : undefined,
          personaRef: typeof b.personaRef === "string" ? b.personaRef : undefined,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  // Support both `/bots/:id/freeze-avoid` (client route) and `/bots/:id/avoid/freeze` (canonical REST)
  if (
    method === "POST"
    && seg[0] === "bots"
    && SAFE_ID_RE.test(seg[1] ?? "")
    && ((seg.length === 3 && seg[2] === "freeze-avoid")
      || (seg.length === 4 && seg[2] === "avoid" && seg[3] === "freeze"))
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.freezeAvoid(
        seg[1]!,
        actor,
        rctx.panelAttribution(isOwner, actor, "human_gate:bot.avoid.freeze"),
      ),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "bots" && seg[2] === "flagship" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.setFlagshipBot(seg[1]!, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (
    (method === "POST" || method === "DELETE")
    && seg.length === 5
    && seg[0] === "bots"
    && seg[2] === "functions"
    && seg[4] === "mount"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    if (method === "POST") {
      await rctx.respondDomain(
        deps.engine.mountBotFunction(seg[1]!, seg[3]!, String(parsedBody.body.note ?? ""), actor, attr),
      );
    } else {
      await rctx.respondDomain(deps.engine.unmountBotFunction(seg[1]!, seg[3]!, actor, attr));
    }
    return true;
  }

  if (method === "POST" && seg.length === 4 && seg[0] === "bots" && seg[2] === "writer" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    if (seg[3] === "acquire") {
      await rctx.respondDomain(
        deps.engine.acquireBotWriter(seg[1]!, String(b.sessionUid ?? ""), typeof b.ttlMs === "number" ? b.ttlMs : undefined),
      );
      return true;
    }
    if (seg[3] === "transfer") {
      await rctx.respondDomain(
        deps.engine.transferWriter(
          seg[1]!,
          String(b.fromSessionUid ?? ""),
          String(b.toSessionUid ?? ""),
          String(b.reason ?? ""),
          actor,
          rctx.panelAttribution(isOwner, actor),
        ),
      );
      return true;
    }
    if (seg[3] === "takeover") {
      await rctx.respondDomain(
        deps.engine.takeoverWriter(
          seg[1]!,
          String(b.toSessionUid ?? ""),
          String(b.reason ?? ""),
          actor,
          b.force === true,
          rctx.panelAttribution(isOwner, actor, "human_gate:bot.writer.takeover"),
        ),
      );
      return true;
    }
  }

  if (method === "GET" && subpath === "/functions") {
    const st = sp.get("status");
    const validStatus =
      st && ["draft", "review", "published", "blocked", "deprecated", "retired"].includes(st)
        ? (st as "draft" | "review" | "published" | "blocked" | "deprecated" | "retired")
        : undefined;
    await rctx.respondDomain(deps.engine.listFunctions(validStatus ? { status: validStatus } : undefined));
    return true;
  }

  if (method === "POST" && subpath === "/functions") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const lvl = b.level === "L1" || b.level === "L2" || b.level === "L3" ? b.level : "L2";
    const st =
      b.status === "draft" || b.status === "review" || b.status === "published" ? b.status : "draft";
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.createFunction(
        {
          slug: String(b.slug ?? b.name ?? ""),
          name: String(b.name ?? ""),
          summary: String(b.summary ?? ""),
          level: lvl,
          status: st,
          covers: Array.isArray(b.covers) ? b.covers.map(String) : [],
          doesNotCover: Array.isArray(b.doesNotCover) ? b.doesNotCover.map(String) : [],
          body: typeof b.body === "string" ? b.body : undefined,
        },
        actor,
        rctx.panelAttribution(isOwner, actor, st === "published" ? "human_gate:function.publish" : null),
      ),
      201,
    );
    return true;
  }

  if (method === "POST" && subpath === "/functions/import") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const publish = b.publish === true;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.importFunctionPackage(
        String(b.raw ?? ""),
        actor,
        publish,
        rctx.panelAttribution(isOwner, actor, publish ? "human_gate:function.publish" : null),
      ),
      201,
    );
    return true;
  }

  if (method === "POST" && subpath === "/functions/merge") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const targetFunctionId = typeof b.targetFunctionId === "string" ? b.targetFunctionId.trim() : "";
    const sourceFunctionIds = Array.isArray(b.sourceFunctionIds)
      ? b.sourceFunctionIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    const targetStatus =
      b.targetStatus === "proposed" || b.targetStatus === "published" ? b.targetStatus : undefined;
    await rctx.respondDomain(
      deps.engine.mergeFunctions(
        {
          targetFunctionId,
          sourceFunctionIds,
          title: typeof b.title === "string" ? b.title : undefined,
          summary: typeof b.summary === "string" ? b.summary : undefined,
          body: typeof b.body === "string" ? b.body : undefined,
          steps: parseFunctionStepsInput(b.steps),
          covers: Array.isArray(b.covers) ? b.covers.map(String) : undefined,
          doesNotCover: Array.isArray(b.doesNotCover) ? b.doesNotCover.map(String) : undefined,
          whyChange: typeof b.whyChange === "string" ? b.whyChange : undefined,
          predictionJson: parseOptionalRecord(b.predictionJson),
          targetStatus,
          actorId: actor,
        },
        rctx.panelAttribution(isOwner, actor, "human_gate:function.merge"),
      ),
    );
    return true;
  }

  if (
    method === "PATCH"
    && seg.length === 3
    && seg[0] === "functions"
    && seg[1] === "revisions"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.updateFunctionRevisionDraft(
        seg[2]!,
        {
          body: typeof b.body === "string" ? b.body : undefined,
          steps: parseFunctionStepsInput(b.steps),
          covers: Array.isArray(b.covers) ? b.covers.map(String) : undefined,
          doesNotCover: Array.isArray(b.doesNotCover) ? b.doesNotCover.map(String) : undefined,
          whyChange: typeof b.whyChange === "string" ? b.whyChange : undefined,
          rootCause: typeof b.rootCause === "string" ? b.rootCause : undefined,
          predictionJson: parseOptionalRecord(b.predictionJson),
          gatesJson: parseOptionalRecord(b.gatesJson),
          contextJson: parseDraftContextJson(b.contextJson),
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "functions"
    && seg[1] === "revisions"
    && SAFE_ID_RE.test(seg[2]!)
    && (seg[3] === "submit" || seg[3] === "publish")
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const revId = seg[2]!;
    const actor = rctx.actorFromBody(b, isOwner);
    if (seg[3] === "submit") {
      await rctx.respondDomain(
        deps.engine.submitFunctionRevisionProposal(revId, actor, rctx.panelAttribution(isOwner, actor)),
      );
      return true;
    }
    const approvalId =
      typeof b.approvalId === "string" && b.approvalId.trim().length > 0 ? b.approvalId.trim() : null;
    let publishIntent: "normal" | "deprecate" | undefined;
    if (b.publishIntent !== undefined && b.publishIntent !== null && b.publishIntent !== "") {
      if (b.publishIntent !== "deprecate" && b.publishIntent !== "normal") {
        rctx.sendJson(400, false, null, {
          code: "INVALID_PUBLISH_INTENT",
          message: "publishIntent 仅接受 'deprecate'（省略即普通发布）；其它值一律拒绝",
        });
        return true;
      }
      publishIntent = b.publishIntent;
    }
    const publishAttr = rctx.panelAttribution(
      isOwner,
      actor,
      approvalId ? `approval:${approvalId}` : "human_gate:function.publish",
    );
    await rctx.respondDomain(
      deps.engine.publishFunctionRevision(
        revId,
        actor,
        approvalId,
        publishIntent ? { ...publishAttr, publishIntent } : publishAttr,
      ),
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "functions"
    && seg[1] !== "revisions"
    && seg[2] === "revisions"
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const rawProposalKind =
      typeof b.proposalKind === "string" ? b.proposalKind.trim().toLowerCase() : undefined;
    const proposalKind: FunctionProposalKind | undefined =
      rawProposalKind === "create"
      || rawProposalKind === "improve"
      || rawProposalKind === "deprecate"
      || rawProposalKind === "merge"
        ? rawProposalKind
        : undefined;
    await rctx.respondDomain(
      deps.engine.createFunctionRevisionDraft(
        seg[1]!,
        {
          body: String(b.body ?? ""),
          steps: parseFunctionStepsInput(b.steps),
          covers: Array.isArray(b.covers) ? b.covers.map(String) : undefined,
          doesNotCover: Array.isArray(b.doesNotCover) ? b.doesNotCover.map(String) : undefined,
          whyChange: typeof b.whyChange === "string" ? b.whyChange : undefined,
          rootCause: typeof b.rootCause === "string" ? b.rootCause : undefined,
          predictionJson: parseOptionalRecord(b.predictionJson),
          gatesJson: parseOptionalRecord(b.gatesJson),
          memEntryId: typeof b.memEntryId === "string" ? b.memEntryId : null,
          contextJson: parseDraftContextJson(b.contextJson),
          proposalKind,
          mergeSourceIds: Array.isArray(b.mergeSourceIds) ? b.mergeSourceIds.map(String) : undefined,
          mergeStrategy: b.mergeStrategy === "deep_copy" ? "deep_copy" : undefined,
          memEntryIds: Array.isArray(b.memEntryIds) ? b.memEntryIds.map(String) : undefined,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "functions"
    && seg[1] !== "revisions"
    && seg[2] === "draft-ai"
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const fnId = seg[1]!;
    const fnCheck = deps.engine.getFunctionDetail(fnId);
    if (!fnCheck.ok) {
      await rctx.respondDomain(fnCheck);
      return true;
    }
    const enqueued = deps.engine.enqueueAiTask({
      kind: "function_draft",
      scope: `function:${fnId}`,
      payload: {
        subjectKind: "function",
        subjectId: fnId,
        functionId: fnId,
        whyChange: typeof b.whyChange === "string" ? b.whyChange : "",
        memEntryIds: Array.isArray(b.memEntryIds) ? b.memEntryIds.map(String) : [],
        proposalKind: typeof b.proposalKind === "string" ? b.proposalKind : "improve",
        ...(Array.isArray(b.mergeSourceIds) ? { mergeSourceIds: b.mergeSourceIds.map(String) } : {}),
        ...(Array.isArray(b.caseIds) ? { caseIds: b.caseIds.map(String) } : {}),
      },
      estimateUnits: 2,
    });
    if (enqueued.ok && deps.triggerWorkerTick) {
      void deps.triggerWorkerTick().catch(() => {});
    }
    await rctx.respondDomain(enqueued, 202);
    return true;
  }

  if (method === "GET" && seg.length === 2 && seg[0] === "functions" && SAFE_ID_RE.test(seg[1]!)) {
    await rctx.respondDomain(deps.engine.getFunctionDetail(seg[1]!));
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "functions" && seg[2] === "export" && SAFE_ID_RE.test(seg[1]!)) {
    await rctx.respondDomain(deps.engine.exportFunctionPackage(seg[1]!));
    return true;
  }

  // v2.9 — outcome report (owner-only; four-slot attribution; live or candidate-revision trial).
  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "functions"
    && seg[2] === "outcome"
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    if (typeof b.success !== "boolean") {
      rctx.sendJson(400, false, null, {
        code: "INVALID_OUTCOME",
        message: "outcome.success 必须为布尔值（true/false）",
      });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const revisionId =
      typeof b.revisionId === "string" && b.revisionId.trim().length > 0 ? b.revisionId.trim() : undefined;
    const executionId =
      typeof b.executionId === "string" && b.executionId.trim().length > 0 ? b.executionId.trim() : undefined;
    await rctx.respondDomain(
      deps.engine.recordFunctionOutcome(
        seg[1]!,
        b.success,
        typeof b.note === "string" ? b.note : "",
        actor,
        {
          ...rctx.panelAttribution(isOwner, actor, "human_gate:function.outcome"),
          revisionId,
          executionId,
          source: "api",
        },
      ),
    );
    return true;
  }

  // v2.9 — owner-only revision rollback (human gate enforced inside engine; never in AI tools).
  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "functions"
    && seg[2] === "rollback"
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.rollbackFunctionRevision(
        seg[1]!,
        typeof b.targetRevisionId === "string" ? b.targetRevisionId.trim() : "",
        typeof b.expectedCurrentRevisionId === "string" ? b.expectedCurrentRevisionId.trim() : "",
        typeof b.reason === "string" ? b.reason.trim() : "",
        actor,
        rctx.panelAttribution(isOwner, actor, "human_gate:function.rollback"),
      ),
    );
    return true;
  }

  // Support both `PATCH` and `POST` on `/functions/:id/status` (owner-gated!)
  if (
    (method === "PATCH" || method === "POST")
    && seg.length === 3
    && seg[0] === "functions"
    && seg[2] === "status"
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const st = String(b.status ?? "");
    if (!["draft", "review", "published", "blocked", "deprecated", "retired"].includes(st)) {
      rctx.sendJson(400, false, null, { code: "INVALID_STATUS", message: `Invalid function status: ${st}` });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.setFunctionStatus(
        seg[1]!,
        st as "draft" | "review" | "published" | "blocked" | "deprecated" | "retired",
        actor,
        typeof b.reason === "string" ? b.reason : undefined,
        {
          ...rctx.panelAttribution(isOwner, actor, st === "published" ? "human_gate:function.publish" : null),
          // v2.7 C2 (#4): lifting the degradation guard must bind a higher revision.
          unblockRevisionId:
            typeof b.unblockRevisionId === "string" ? b.unblockRevisionId.trim() : null,
        },
      ),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "functions" && seg[2] === "cases" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const kind = ["golden", "negative", "calibration", "regression"].includes(String(b.kind))
      ? (String(b.kind) as "golden" | "negative" | "calibration" | "regression")
      : "golden";
    const src = ["manual", "human_tag", "edit_diff", "reject_reason", "replay"].includes(String(b.sourceKind))
      ? (String(b.sourceKind) as "manual" | "human_tag" | "edit_diff" | "reject_reason" | "replay")
      : "manual";
    await rctx.respondDomain(
      deps.engine.addFunctionCase(
        seg[1]!,
        {
          kind,
          sourceKind: src,
          sourceRef: typeof b.sourceRef === "string" ? b.sourceRef : "",
          title: String(b.title ?? ""),
          expectedBehavior: String(b.expectedBehavior ?? ""),
          avoidBehavior: typeof b.avoidBehavior === "string" ? b.avoidBehavior : "",
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  // Read-only POST computation (exempt from non-GET owner gate)
  if (method === "POST" && subpath === "/delegation/plan") {
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    await rctx.respondDomain(
      deps.engine.planDelegation({
        taskSummary: String(b.taskSummary ?? ""),
        requiredFunctionSlugs: Array.isArray(b.requiredFunctionSlugs) ? b.requiredFunctionSlugs.map(String) : undefined,
        preferredBotId: typeof b.preferredBotId === "string" ? b.preferredBotId : null,
        excludeBotIds: Array.isArray(b.excludeBotIds) ? b.excludeBotIds.map(String) : undefined,
      }),
    );
    return true;
  }

  return false;
}
