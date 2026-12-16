/**
 * Projects, Streams, Key Results, Questions & Docs HTTP Routes (`src/host/routes/projects-routes.ts`).
 */
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

function projectProvisionStatus(code: string): number {
  if (code === "SESSION_CONTROLLER_UNAVAILABLE" || code === "DISPATCHER_UNAVAILABLE") return 503;
  if (code === "SESSION_ALREADY_BOUND" || code === "ROLE_SLOT_CONFLICT") return 409;
  if (
    code === "BOT_NOT_FOUND" ||
    code === "SESSION_NOT_FOUND" ||
    code === "STREAM_NOT_FOUND" ||
    code === "PROJECT_NOT_FOUND"
  ) {
    return 404;
  }
  if (code === "SESSION_CREATE_FAILED" || code === "ROLE_ASSIGN_FAILED") return 502;
  return 400;
}

export async function tryHandleProjectsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, sp, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/projects") {
    await rctx.respondDomain(deps.engine.listProjects());
    return true;
  }

  if (method === "POST" && subpath === "/projects") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const typeVal = String(b.type ?? "mixed");
    if (!["code", "content", "ops", "mixed"].includes(typeVal)) {
      rctx.sendJson(400, false, null, { code: "INVALID_TYPE", message: "Invalid project type" });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const defaultBotId = typeof b.defaultBotId === "string" && b.defaultBotId.trim() ? b.defaultBotId.trim() : null;
    const pmSessionUid =
      typeof b.pmSessionUid === "string" && b.pmSessionUid.trim()
        ? b.pmSessionUid.trim()
        : typeof b.sessionUid === "string" && b.sessionUid.trim()
          ? b.sessionUid.trim()
          : null;
    const pmSessionTitle =
      typeof b.sessionTitle === "string"
        ? b.sessionTitle
        : typeof b.pmSessionTitle === "string"
          ? b.pmSessionTitle
          : typeof b.defaultSessionTitle === "string"
            ? b.defaultSessionTitle
            : null;
    if (!defaultBotId && pmSessionTitle !== null) {
      rctx.sendJson(400, false, null, {
        code: "BOT_REQUIRED",
        message: "提供 PM 会话名时必须同时指定 defaultBotId（Bot 必填）",
      });
      return true;
    }
    if (defaultBotId) {
      if (!deps.steeringDispatcher) {
        rctx.sendJson(503, false, null, {
          code: "DISPATCHER_UNAVAILABLE",
          message: "宿主会话编排器未就绪，无法完成三要素强校验与原生会话绑定",
        });
        return true;
      }
      const attr = rctx.panelAttribution(isOwner, actor);
      const provisioned = await deps.steeringDispatcher.provisionProject({
        key: typeof b.key === "string" && b.key.trim().length > 0 ? b.key.trim() : undefined,
        name: String(b.name ?? ""),
        type: typeVal as "code" | "content" | "ops" | "mixed",
        contentKind: b.contentKind === "video" || b.contentKind === "article" ? b.contentKind : null,
        rootPath: typeof b.rootPath === "string" ? b.rootPath : null,
        pmBotId: defaultBotId,
        pmSessionTitle,
        pmSessionUid,
        pmPresetId: typeof b.presetId === "string" && b.presetId.trim() ? b.presetId.trim() : null,
        pmCwd: typeof b.cwd === "string" ? b.cwd : null,
        pmInitialPrompt: typeof b.initialPrompt === "string" ? b.initialPrompt : null,
        actorId: actor,
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      });
      if (!provisioned.ok) {
        rctx.sendJson(projectProvisionStatus(provisioned.code), false, null, {
          code: provisioned.code,
          message: provisioned.message,
        });
        return true;
      }
      if (deps.outbox) {
        // engine effects inside the orchestrator already flushed via dispatcher outbox; nothing else here.
      }
      rctx.sendJson(
        201,
        true,
        {
          ...provisioned.project,
          ...(provisioned.membership ? { pmMembership: provisioned.membership } : {}),
          ...(provisioned.provision ? { provision: provisioned.provision } : {}),
        },
        null,
      );
      return true;
    }
    await rctx.respondDomain(
      deps.engine.createProject(
        {
          key: typeof b.key === "string" && b.key.trim().length > 0 ? b.key.trim() : undefined,
          name: String(b.name ?? ""),
          type: typeVal as "code" | "content" | "ops" | "mixed",
          contentKind: b.contentKind === "video" || b.contentKind === "article" ? b.contentKind : null,
          rootPath: typeof b.rootPath === "string" ? b.rootPath : null,
          defaultBotId: null,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  if (method === "GET" && seg.length === 2 && seg[0] === "projects" && SAFE_ID_RE.test(seg[1]!)) {
    await rctx.respondDomain(deps.engine.getProjectDetail(seg[1]!));
    return true;
  }

  if (method === "PATCH" && seg.length === 2 && seg[0] === "projects" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    if (b.type !== undefined && !["code", "content", "ops", "mixed"].includes(String(b.type))) {
      rctx.sendJson(400, false, null, { code: "INVALID_PROJECT_TYPE", message: `不支持的项目类型：${String(b.type)}` });
      return true;
    }
    if (
      b.contentKind !== undefined
      && b.contentKind !== null
      && b.contentKind !== "video"
      && b.contentKind !== "article"
    ) {
      rctx.sendJson(400, false, null, { code: "INVALID_CONTENT_KIND", message: `不支持的内容子类型：${String(b.contentKind)}` });
      return true;
    }
    if (b.status !== undefined && !["active", "paused", "archived"].includes(String(b.status))) {
      rctx.sendJson(400, false, null, { code: "INVALID_PROJECT_STATUS", message: `不支持的项目状态：${String(b.status)}` });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.updateProject(
        seg[1]!,
        {
          ...(typeof b.name === "string" ? { name: b.name } : {}),
          ...(b.type !== undefined ? { type: String(b.type) as "code" | "content" | "ops" | "mixed" } : {}),
          ...(b.contentKind !== undefined
            ? { contentKind: b.contentKind === "video" || b.contentKind === "article" ? b.contentKind : null }
            : {}),
          ...(b.status !== undefined ? { status: String(b.status) as "active" | "paused" | "archived" } : {}),
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  if (method === "DELETE" && seg.length === 2 && seg[0] === "projects" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const confirmed = b.confirmed === true || sp.get("confirm") === "1";
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.delete");
    await rctx.respondDomain(
      deps.engine.deleteProject(seg[1]!, {
        confirmed,
        actorId: actor,
        actorKind: attr.actorKind,
        humanApprovalVerified: attr.humanApprovalVerified,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  if (method === "PATCH" && seg.length === 3 && seg[0] === "projects" && seg[2] === "root" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    const rootPath = parsedBody.body.rootPath === null ? null : String(parsedBody.body.rootPath ?? "");
    await rctx.respondDomain(
      deps.engine.bindProjectRoot(seg[1]!, rootPath, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "roots" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const requestedKind = ["human", "bot", "worker", "panel"].includes(String(b.actorKind))
      ? (String(b.actorKind) as "human" | "bot" | "worker" | "panel")
      : (isOwner ? "human" : "panel");
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.addProjectRoot({
        projectKey: seg[1]!,
        path: String(b.path ?? ""),
        label: typeof b.label === "string" ? b.label : undefined,
        streamId: typeof b.streamId === "string" && b.streamId.trim() ? b.streamId.trim() : null,
        actorKind: requestedKind,
        actorId: actor,
        attribution: {
          actorKind: requestedKind,
          actorId: actor,
          onBehalfOf: requestedKind === "human" ? "human:owner" : null,
          recordedBy: "panel:http",
          delegationRef: null,
        },
      }),
      201,
    );
    return true;
  }

  if (
    method === "DELETE"
    && seg.length === 4
    && seg[0] === "projects"
    && seg[2] === "roots"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(
      deps.engine.removeProjectRoot(seg[1]!, seg[3]!, "owner", rctx.panelAttribution(isOwner, "owner")),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "streams" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const leaderBotId = typeof b.leaderBotId === "string" && b.leaderBotId.trim() ? b.leaderBotId.trim() : null;
    if (leaderBotId) {
      if (!deps.steeringDispatcher) {
        rctx.sendJson(503, false, null, {
          code: "DISPATCHER_UNAVAILABLE",
          message: "宿主会话编排器未就绪，无法完成三要素强校验与原生会话绑定",
        });
        return true;
      }
      const leaderSessionTitle =
        typeof b.leaderSessionTitle === "string"
          ? b.leaderSessionTitle
          : typeof b.sessionTitle === "string"
            ? b.sessionTitle
            : null;
      const provisioned = await deps.steeringDispatcher.provisionStream({
        projectKey: seg[1]!,
        name: String(b.name ?? ""),
        description: typeof b.description === "string" ? b.description : undefined,
        weight: typeof b.weight === "number" ? b.weight : undefined,
        leaderBotId,
        leaderSessionTitle,
        leaderSessionUid:
          typeof b.leaderSessionUid === "string" && b.leaderSessionUid.trim()
            ? b.leaderSessionUid.trim()
            : typeof b.sessionUid === "string" && b.sessionUid.trim()
              ? b.sessionUid.trim()
              : null,
        leaderPresetId: typeof b.presetId === "string" && b.presetId.trim() ? b.presetId.trim() : null,
        leaderCwd: typeof b.cwd === "string" ? b.cwd : null,
        leaderInitialPrompt: typeof b.initialPrompt === "string" ? b.initialPrompt : null,
        actorId: actor,
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      });
      if (!provisioned.ok) {
        rctx.sendJson(projectProvisionStatus(provisioned.code), false, null, {
          code: provisioned.code,
          message: provisioned.message,
        });
        return true;
      }
      rctx.sendJson(
        201,
        true,
        { ...provisioned.stream, ...(provisioned.leader ? { leader: provisioned.leader } : {}) },
        null,
      );
      return true;
    }
    await rctx.respondDomain(
      deps.engine.createStream({
        projectKey: seg[1]!,
        name: String(b.name ?? ""),
        description: typeof b.description === "string" ? b.description : undefined,
        leaderBotId: null,
        weight: typeof b.weight === "number" ? b.weight : undefined,
        actorKind: attr.actorKind,
        actorId: actor,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  if (
    method === "PATCH"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "streams"
    && seg[4] === "leader"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const leaderBotId = typeof b.leaderBotId === "string" && b.leaderBotId.trim() ? b.leaderBotId.trim() : null;
    const leaderSessionUid = typeof b.leaderSessionUid === "string" && b.leaderSessionUid.trim() ? b.leaderSessionUid.trim() : undefined;
    const sessionTitle =
      typeof b.sessionTitle === "string"
        ? b.sessionTitle
        : typeof b.leaderSessionTitle === "string"
          ? b.leaderSessionTitle
          : null;
    if (leaderBotId) {
      if (!deps.steeringDispatcher) {
        rctx.sendJson(503, false, null, {
          code: "DISPATCHER_UNAVAILABLE",
          message: "宿主会话编排器未就绪，无法完成三要素强校验与原生会话绑定",
        });
        return true;
      }
      const attr = rctx.panelAttribution(isOwner, actor);
      const provisioned = await deps.steeringDispatcher.provisionStreamLeader({
        projectKey: seg[1]!,
        streamId: seg[3]!,
        leaderBotId,
        sessionTitle,
        sessionUid:
          leaderSessionUid ??
          (typeof b.sessionUid === "string" && b.sessionUid.trim() ? b.sessionUid.trim() : null),
        presetId: typeof b.presetId === "string" && b.presetId.trim() ? b.presetId.trim() : null,
        cwd: typeof b.cwd === "string" ? b.cwd : null,
        initialPrompt: typeof b.initialPrompt === "string" ? b.initialPrompt : null,
        actorId: actor,
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      });
      if (!provisioned.ok) {
        rctx.sendJson(projectProvisionStatus(provisioned.code), false, null, {
          code: provisioned.code,
          message: provisioned.message,
        });
        return true;
      }
      rctx.sendJson(200, true, { ...provisioned.stream, ...(provisioned.leader ? { leader: provisioned.leader } : {}) }, null);
      return true;
    }
    await rctx.respondDomain(
      deps.engine.updateStreamLeader(
        seg[1]!,
        seg[3]!,
        null,
        actor,
        leaderSessionUid,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  if (method === "PATCH" && seg.length === 3 && seg[0] === "projects" && seg[2] === "governance" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const defaultBotId =
      typeof b.defaultBotId === "string" && b.defaultBotId.trim()
        ? b.defaultBotId.trim()
        : b.defaultBotId === null
          ? null
          : undefined;
    if (defaultBotId) {
      if (!deps.steeringDispatcher) {
        rctx.sendJson(503, false, null, {
          code: "DISPATCHER_UNAVAILABLE",
          message: "宿主会话编排器未就绪，无法完成三要素强校验与原生会话绑定",
        });
        return true;
      }
      const attr = rctx.panelAttribution(isOwner, actor);
      const provisioned = await deps.steeringDispatcher.provisionProjectRole({
        projectKey: seg[1]!,
        botId: defaultBotId,
        role: "pm",
        sessionTitle:
          typeof b.sessionTitle === "string"
            ? b.sessionTitle
            : typeof b.defaultSessionTitle === "string"
              ? b.defaultSessionTitle
              : typeof b.pmSessionTitle === "string"
                ? b.pmSessionTitle
                : null,
        sessionUid:
          typeof b.defaultSessionUid === "string" && b.defaultSessionUid.trim()
            ? b.defaultSessionUid.trim()
            : typeof b.sessionUid === "string" && b.sessionUid.trim()
              ? b.sessionUid.trim()
              : null,
        cwd: typeof b.cwd === "string" ? b.cwd : null,
        initialPrompt: typeof b.initialPrompt === "string" ? b.initialPrompt : null,
        actorId: actor,
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      });
      if (!provisioned.ok) {
        rctx.sendJson(projectProvisionStatus(provisioned.code), false, null, {
          code: provisioned.code,
          message: provisioned.message,
        });
        return true;
      }
      const detail = deps.engine.getProjectDetail(seg[1]!);
      const project = detail.ok ? detail.data.project : null;
      rctx.sendJson(200, true, { ...(project ?? {}), pmMembership: provisioned.membership }, null);
      return true;
    }
    await rctx.respondDomain(
      deps.engine.setProjectGovernance(
        seg[1]!,
        {
          ...(defaultBotId === null ? { defaultBotId: null } : {}),
          ...(typeof b.leaderQuestionIntercept === "boolean"
            ? { leaderQuestionIntercept: b.leaderQuestionIntercept }
            : {}),
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "key-results" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const st = ["pending", "in_progress", "at_risk", "achieved"].includes(String(b.status))
      ? (String(b.status) as "pending" | "in_progress" | "at_risk" | "achieved")
      : "pending";
    await rctx.respondDomain(
      deps.engine.upsertKeyResult({
        projectKey: seg[1]!,
        krId: typeof b.krId === "string" ? b.krId : undefined,
        streamId: typeof b.streamId === "string" && b.streamId.trim() ? b.streamId.trim() : null,
        title: String(b.title ?? ""),
        acceptance: typeof b.acceptance === "string" ? b.acceptance : undefined,
        status: st,
        ownerBotId: typeof b.ownerBotId === "string" && b.ownerBotId.trim() ? b.ownerBotId.trim() : null,
        progressPct: typeof b.progressPct === "number" ? b.progressPct : undefined,
        actorKind: attr.actorKind,
        actorId: actor,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  if (method === "DELETE" && seg.length === 2 && seg[0] === "key-results" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(deps.engine.deleteKeyResult(seg[1]!));
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "projects" && seg[2] === "patrol" && SAFE_ID_RE.test(seg[1]!)) {
    await rctx.respondDomain(deps.engine.patrolProject(seg[1]!));
    return true;
  }

  if (method === "GET" && subpath === "/questions") {
    const st = sp.get("status");
    const validStatus =
      st && ["routed_to_leader", "escalated_to_pm", "awaiting_human", "answered", "aborted", "timed_out"].includes(st)
        ? (st as "routed_to_leader" | "escalated_to_pm" | "awaiting_human" | "answered" | "aborted" | "timed_out")
        : undefined;
    await rctx.respondDomain(
      deps.engine.listQuestionTickets({
        projectId: sp.get("projectId") ?? undefined,
        status: validStatus,
        limit: Number(sp.get("limit") ?? 50),
      }),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "questions" && seg[2] === "answer" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const rawAnswers = Array.isArray(b.answers) ? b.answers : [];
    const answers = rawAnswers
      .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
      .map((a) => ({
        id: typeof a.id === "string" ? a.id : "",
        selected: Array.isArray(a.selected) ? a.selected.map(String) : [],
        ...(typeof a.custom === "string" ? { custom: a.custom } : {}),
      }));
    const requestedKind = ["human", "bot", "worker", "panel"].includes(String(b.actorKind))
      ? (String(b.actorKind) as "human" | "bot" | "worker" | "panel")
      : (isOwner ? "human" : "panel");
    const actor = rctx.actorFromBody(b, isOwner);
    const attribution = {
      actorKind: requestedKind,
      actorId: actor,
      onBehalfOf: requestedKind === "human" ? "human:owner" : null,
      recordedBy: "panel:http",
      delegationRef: null,
    };
    if (deps.questionRouter) {
      const out = deps.questionRouter.answerTicket({
        ticketId: seg[1]!,
        answers,
        actorKind: requestedKind,
        actorId: actor,
        recordedBy: "panel:http",
        onBehalfOf: requestedKind === "human" ? "human:owner" : null,
        attribution,
      });
      if (!out.ok) {
        const st = out.code === "HUMAN_GATE_REQUIRED" || out.code === "HUMAN_GATE_VIOLATION" ? 403 : 400;
        rctx.sendJson(st, false, null, { code: out.code, message: out.message });
        return true;
      }
      rctx.sendJson(200, true, out, null);
      return true;
    }
    await rctx.respondDomain(
      deps.engine.resolveQuestionTicket({
        ticketId: seg[1]!,
        status: "answered",
        answers,
        handledByKind: requestedKind,
        handledById: actor,
        attribution,
      }),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "questions" && seg[2] === "escalate" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const target = b.target === "pm" ? "pm" : "human";
    const actorKind = typeof b.actorKind === "string" ? b.actorKind : "bot";
    const actorId = rctx.actorFromBody(b, isOwner);
    if (deps.questionRouter && typeof deps.questionRouter.escalateTicket === "function") {
      const esc = await deps.questionRouter.escalateTicket({
        ticketId: seg[1]!,
        target,
        leaderContext: String(b.leaderContext ?? ""),
        recommendation: typeof b.recommendation === "string" ? b.recommendation : undefined,
        actorKind,
        actorId,
      });
      if (!esc.ok) {
        rctx.sendJson(400, false, null, { code: esc.code, message: esc.message });
        return true;
      }
      rctx.sendJson(200, true, {
        ...esc.ticket,
        notifiedPm: esc.notifiedPm,
        ...(esc.alreadyEscalated ? { alreadyEscalated: true } : {}),
        ...(esc.notifyReason ? { notifyReason: esc.notifyReason } : {}),
      }, null);
      return true;
    }
    await rctx.respondDomain(
      deps.engine.escalateQuestionTicket({
        ticketId: seg[1]!,
        target,
        leaderContext: String(b.leaderContext ?? ""),
        recommendation: typeof b.recommendation === "string" ? b.recommendation : undefined,
        actorKind,
        actorId,
      }),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "goal" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.saveProjectGoal(
        seg[1]!,
        String(b.title ?? ""),
        String(b.content ?? ""),
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  if (
    method === "PATCH"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "streams"
    && seg[4] === "weight"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const weight = Number(parsedBody.body.weight);
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.updateStreamWeight(seg[1]!, seg[3]!, weight, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "docs" && seg[2] === "content" && SAFE_ID_RE.test(seg[1]!)) {
    const compareTo = sp.get("compareTo");
    await rctx.respondDomain(deps.engine.readDocContent(seg[1]!, compareTo));
    return true;
  }

  return false;
}
