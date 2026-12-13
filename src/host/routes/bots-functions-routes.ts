/**
 * BOTs, Functions (`sffunction@1`), Writers & Dynamic Delegation HTTP Routes (`src/host/routes/bots-functions-routes.ts`).
 */
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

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

  if (method === "GET" && seg.length === 2 && seg[0] === "functions" && SAFE_ID_RE.test(seg[1]!)) {
    await rctx.respondDomain(deps.engine.getFunctionDetail(seg[1]!));
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "functions" && seg[2] === "export" && SAFE_ID_RE.test(seg[1]!)) {
    await rctx.respondDomain(deps.engine.exportFunctionPackage(seg[1]!));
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
        rctx.panelAttribution(isOwner, actor, st === "published" ? "human_gate:function.publish" : null),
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
