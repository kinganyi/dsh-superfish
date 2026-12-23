/**
 * Remote station HTTP routes (`src/host/routes/stations-routes.ts`), mounted at `/superfish/api`.
 *
 * Owner-only. `/stations` is matched by an exact first path segment, so it never shadows
 * `/settings/*` or `/bots/*`. All responses use the standard `{ok,data,error,meta}` envelope.
 * Missing station services (old tests / unassembled hosts) answer 503 STATION_SERVICE_UNAVAILABLE.
 *
 *  GET    /stations                       -> StationView[]
 *  POST   /stations                       -> 201 StationView
 *  PATCH  /stations/:nodeId               -> StationView (active tasks block locating-field edits)
 *  DELETE /stations/:nodeId               -> {deleted:true,nodeId}
 *  POST   /stations/:nodeId/probe         -> 200 {status,detail,probedAt,code?,station?,checks}
 *  POST   /stations/:nodeId/initialize    -> 200 {station,ready,changed,steps,worker}
 *  POST   /stations/:nodeId/poll          -> 200 one manual round summary
 *  GET    /stations/:nodeId/tasks?limit=N -> StationTaskView[] (promptText omitted for UI)
 */
import type { UpdateRuntimeNodePatch } from "../../domain/runtime-stations.ts";
import { normalizeUpdateRuntimeNodePatch, type RuntimeNodeView, type StationTaskView } from "../../domain/runtime-stations.ts";
import type { RouteContext } from "../route-helpers.ts";
import { SAFE_ID_RE } from "../route-helpers.ts";

export interface StationView extends RuntimeNodeView {
  readonly pendingTaskCount: number;
  readonly runningTaskCount: number;
  readonly activeTaskCount: number;
  /** v3.3: active project member sessions whose runtime location is this station. */
  readonly boundMembershipCount: number;
  readonly lastError: string | null;
}

const HTTP_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "STATION_NAME_CONFLICT",
  "RUNTIME_NODE_IN_USE",
  "STATION_HAS_ACTIVE_TASKS",
  "STATION_WORKDIR_NOT_EMPTY",
  "STATION_WORKDIR_FOREIGN",
  "STATION_PROFILE_NOT_MANAGED",
  "STATION_INBOX_CONFLICT",
  "RUNTIME_NODE_DISABLED",
]);

const HTTP_UNPROCESSABLE_CODES: ReadonlySet<string> = new Set([
  "STATION_INCOMPATIBLE",
  "UNSUPPORTED_OS",
  "STATION_CREDENTIALS_MISSING",
  "NEED_NODE_EXE",
  "NEED_DSH_ENTRY",
  "STATION_WORKER_ASSET_MISSING",
]);

function isActiveTask(t: StationTaskView): boolean {
  if (t.status === "queued" || t.status === "submitted" || t.status === "accepted" || t.status === "running" || t.status === "completed") return true;
  return (t.status === "replied" || t.status === "failed") && t.ackedAt === null;
}

function toStationView(node: RuntimeNodeView, tasks: readonly StationTaskView[], boundMembershipCount = 0): StationView {
  const own = tasks.filter((t) => t.nodeId === node.nodeId);
  const pending = own.filter((t) => t.status === "queued" || t.status === "submitted" || t.status === "accepted" || t.status === "completed").length;
  const running = own.filter((t) => t.status === "running").length;
  const active = own.filter(isActiveTask).length;
  let lastError: string | null = null;
  for (const t of own) {
    if (t.status === "failed") {
      const e = t.errorDetail || t.lastError || t.errorCode;
      if (e) {
        lastError = e;
        break;
      }
    }
  }
  if (!lastError) {
    for (const t of own) {
      if (t.lastError) {
        lastError = t.lastError;
        break;
      }
    }
  }
  return { ...node, pendingTaskCount: pending, runningTaskCount: running, activeTaskCount: active, boundMembershipCount, lastError };
}

function boundMembershipCountFor(rctx: RouteContext, nodeId: string): number {
  try {
    return rctx.engine.countActiveMembershipsForRuntimeNode(nodeId);
  } catch {
    return 0;
  }
}

function listTasksForNode(rctx: RouteContext, nodeId: string, limit = 200): readonly StationTaskView[] {
  const res = rctx.engine.listStationTasks({ nodeId, limit: Math.min(200, Math.max(1, limit)) });
  return res.ok ? res.data.filter((t) => t.nodeId === nodeId) : [];
}

function toUiTask(task: StationTaskView): Record<string, unknown> {
  const rawWarning = task.resultJson.artifactsWarning;
  const artifactsWarning = typeof rawWarning === "string" ? rawWarning.trim().slice(0, 500) : "";
  return {
    ...task,
    // UI only needs metadata/error summary; never send a full remote prompt back over HTTP.
    promptText: "",
    resultText: task.resultText.length > 4000 ? `${task.resultText.slice(0, 3999)}…` : task.resultText,
    botName: task.botNameSnapshot || task.botId,
    // Additive, derived from resultJson for the Settings task rows (present only when non-empty).
    ...(artifactsWarning ? { artifactsWarning } : {}),
  };
}

async function sendDomainOrError(
  rctx: RouteContext,
  result: { readonly ok: true; readonly data: unknown; readonly effects: readonly unknown[] } | { readonly ok: false; readonly code: string; readonly message: string },
  okStatus = 200,
): Promise<void> {
  if (result.ok) {
    await rctx.respondDomain(result as never, okStatus);
    return;
  }
  const status = result.code.endsWith("NOT_FOUND")
    ? 404
    : result.code === "OWNER_REQUIRED"
      ? 403
      : HTTP_CONFLICT_CODES.has(result.code)
        ? 409
        : HTTP_UNPROCESSABLE_CODES.has(result.code)
          ? 422
          : 400;
  rctx.sendJson(status, false, null, { code: result.code, message: result.message });
}

function initializeErrorStatus(code: string): number {
  if (code.startsWith("SSH_") || code === "REMOTE_SCRIPT_ERROR" || code === "STATION_OFFLINE") return 502;
  if (HTTP_CONFLICT_CODES.has(code)) return 409;
  if (HTTP_UNPROCESSABLE_CODES.has(code)) return 422;
  if (code.startsWith("INVALID_") || code === "NEED_NODE_EXE" || code === "NEED_DSH_ENTRY") return 400;
  return 502;
}

/** Small helper to read actor/attribution consistently on no-body actions. */
function actionActor(rctx: RouteContext): { readonly actor: string; readonly attr: ReturnType<RouteContext["panelAttribution"]> } {
  const actor = "owner";
  return { actor, attr: rctx.panelAttribution(rctx.isOwner, actor) };
}

export async function tryHandleStationsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, seg, sp, deps } = rctx;
  if (seg.length === 0 || seg[0] !== "stations") return false;
  if (!rctx.requireOwner()) return true;
  const engine = deps.engine;

  // ── collection: GET /stations, POST /stations ───────────────────────────────
  if (seg.length === 1 && method === "GET") {
    const nodesRes = engine.listRuntimeNodes();
    if (!nodesRes.ok) {
      rctx.sendJson(400, false, null, { code: nodesRes.code, message: nodesRes.message });
      return true;
    }
    const tasksRes = engine.listStationTasks({ limit: 200 });
    const tasks = tasksRes.ok ? tasksRes.data : [];
    rctx.sendJson(200, true, nodesRes.data.map((n) => toStationView(n, tasks, boundMembershipCountFor(rctx, n.nodeId))), null);
    return true;
  }

  if (seg.length === 1 && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, rctx.isOwner);
    const attr = rctx.panelAttribution(rctx.isOwner, actor);
    const input = {
      name: typeof b.name === "string" ? b.name : "",
      host: typeof b.host === "string" ? b.host : "",
      sshUser: typeof b.sshUser === "string" ? b.sshUser : "",
      ...(b.port !== undefined ? { port: b.port as number } : {}),
      ...(b.workDir !== undefined ? { workDir: b.workDir as string } : {}),
      ...(b.nodeExe !== undefined ? { nodeExe: b.nodeExe as string } : {}),
      ...(b.dshEntry !== undefined ? { dshEntry: b.dshEntry as string } : {}),
      ...(b.dshHome !== undefined ? { dshHome: b.dshHome as string } : {}),
      ...(b.profile !== undefined ? { profile: b.profile as string } : {}),
    };
    const res = engine.createRuntimeNode(input, actor, attr);
    if (!res.ok) {
      await sendDomainOrError(rctx, res);
      return true;
    }
    if (res.effects.length > 0) await deps.outbox.flush(res.effects);
    rctx.sendJson(201, true, toStationView(res.data, [], boundMembershipCountFor(rctx, res.data.nodeId)), null);
    return true;
  }

  if (seg.length < 2 || !SAFE_ID_RE.test(seg[1]!)) return false;
  const nodeId = seg[1]!;

  if (seg.length === 2 && method === "PATCH") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const normalized = normalizeUpdateRuntimeNodePatch(b);
    if (!normalized.ok) {
      rctx.sendJson(400, false, null, { code: normalized.code, message: normalized.message });
      return true;
    }
    const existingRes = engine.getRuntimeNode(nodeId);
    if (!existingRes.ok) {
      rctx.sendJson(404, false, null, { code: existingRes.code, message: existingRes.message });
      return true;
    }
    const existing = existingRes.data;
    const p = normalized.value;
    const locatingKeys = ["host", "sshUser", "port", "workDir", "nodeExe", "dshEntry", "dshHome", "profile"] as const;
    const wouldLocate = locatingKeys.some((k) => p[k] !== undefined && String(p[k]) !== String((existing as unknown as Record<string, unknown>)[k]));
    if (wouldLocate) {
      const activeRes = engine.listStationTasks({ nodeId, activeOnly: true, limit: 200 });
      const activeCount = activeRes.ok ? activeRes.data.filter((t) => t.nodeId === nodeId).length : 0;
      if (activeCount > 0) {
        rctx.sendJson(409, false, null, {
          code: "STATION_HAS_ACTIVE_TASKS",
          message: "该驻点仍有未结束任务，请等待任务结束后再修改连接信息。",
        });
        return true;
      }
    }
    const actor = rctx.actorFromBody(b, rctx.isOwner);
    const res = engine.updateRuntimeNode(nodeId, p as UpdateRuntimeNodePatch, actor, rctx.panelAttribution(rctx.isOwner, actor));
    if (!res.ok) {
      await sendDomainOrError(rctx, res);
      return true;
    }
    if (res.effects.length > 0) await deps.outbox.flush(res.effects);
    rctx.sendJson(200, true, toStationView(res.data, listTasksForNode(rctx, nodeId, 200), boundMembershipCountFor(rctx, nodeId)), null);
    return true;
  }

  if (seg.length === 2 && method === "DELETE") {
    const { actor, attr } = actionActor(rctx);
    const res = engine.deleteRuntimeNode(nodeId, actor, attr);
    if (!res.ok) {
      await sendDomainOrError(rctx, res);
      return true;
    }
    await rctx.respondDomain(res, 200);
    return true;
  }

  if (seg.length === 3 && seg[2] === "tasks" && method === "GET") {
    const nodeRes = engine.getRuntimeNode(nodeId);
    if (!nodeRes.ok) {
      rctx.sendJson(404, false, null, { code: nodeRes.code, message: nodeRes.message });
      return true;
    }
    const rawLimit = sp.get("limit");
    const parsedLimit = rawLimit !== null ? Number(rawLimit) : 20;
    const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, Math.trunc(parsedLimit))) : 20;
    const res = engine.listStationTasks({ nodeId, limit });
    if (!res.ok) {
      rctx.sendJson(400, false, null, { code: res.code, message: res.message });
      return true;
    }
    rctx.sendJson(200, true, res.data.filter((t) => t.nodeId === nodeId).map(toUiTask), null);
    return true;
  }

  if (seg.length === 3 && seg[2] === "probe" && method === "POST") {
    const provisioner = deps.stationProvisioner;
    if (!provisioner) {
      rctx.sendJson(503, false, null, { code: "STATION_SERVICE_UNAVAILABLE", message: "远程驻点服务暂不可用，请稍后重试。" });
      return true;
    }
    const nodeRes = engine.getRuntimeNode(nodeId);
    if (!nodeRes.ok) {
      rctx.sendJson(404, false, null, { code: nodeRes.code, message: nodeRes.message });
      return true;
    }
    const actor = "owner";
    let result;
    try {
      result = await provisioner.probe(nodeRes.data, {
        actorId: actor,
        attribution: rctx.panelAttribution(rctx.isOwner, actor),
      });
    } catch (err) {
      rctx.sendJson(502, false, null, {
        code: "STATION_PROBE_FAILED",
        message: `探测远程驻点失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return true;
    }
    const stationRes = result.station
      ? { station: toStationView(result.station, listTasksForNode(rctx, nodeId, 200), boundMembershipCountFor(rctx, nodeId)) }
      : {};
    rctx.sendJson(200, true, {
      status: result.status,
      detail: result.detail,
      probedAt: result.probedAt,
      ...(result.code ? { code: result.code } : {}),
      ...stationRes,
      checks: result.checks,
    }, null);
    return true;
  }

  if (seg.length === 3 && seg[2] === "initialize" && method === "POST") {
    const provisioner = deps.stationProvisioner;
    if (!provisioner) {
      rctx.sendJson(503, false, null, { code: "STATION_SERVICE_UNAVAILABLE", message: "远程驻点服务暂不可用，请稍后重试。" });
      return true;
    }
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const nodeRes = engine.getRuntimeNode(nodeId);
    if (!nodeRes.ok) {
      rctx.sendJson(404, false, null, { code: nodeRes.code, message: nodeRes.message });
      return true;
    }
    const actor = rctx.actorFromBody(b, rctx.isOwner);
    let outcome;
    try {
      outcome = await provisioner.initialize(nodeRes.data, {
        actorId: actor,
        attribution: rctx.panelAttribution(rctx.isOwner, actor),
        registerAutostart: b.registerAutostart !== false,
      });
    } catch (err) {
      rctx.sendJson(502, false, null, {
        code: "STATION_INITIALIZE_FAILED",
        message: `初始化远程驻点失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return true;
    }
    if (!outcome.ok) {
      rctx.sendJson(initializeErrorStatus(outcome.code), false, null, { code: outcome.code, message: outcome.message });
      return true;
    }
    const freshNode = engine.getRuntimeNode(nodeId);
    const station = freshNode.ok ? freshNode.data : outcome.station;
    rctx.sendJson(200, true, {
      station: toStationView(station, listTasksForNode(rctx, nodeId, 200), boundMembershipCountFor(rctx, nodeId)),
      ready: outcome.ready,
      changed: outcome.changed,
      steps: outcome.steps.map((s) => ({ name: s.name, status: s.status, detail: s.detail })),
      ...(outcome.worker ? { worker: outcome.worker } : {}),
    }, null);
    return true;
  }

  if (seg.length === 3 && seg[2] === "poll" && method === "POST") {
    const relay = deps.stationRelay;
    if (!relay) {
      rctx.sendJson(503, false, null, { code: "STATION_SERVICE_UNAVAILABLE", message: "远程驻点服务暂不可用，请稍后重试。" });
      return true;
    }
    const nodeRes = engine.getRuntimeNode(nodeId);
    if (!nodeRes.ok) {
      rctx.sendJson(404, false, null, { code: nodeRes.code, message: nodeRes.message });
      return true;
    }
    try {
      const summary = await relay.pollStation(nodeId, { force: true });
      rctx.sendJson(200, true, {
        started: true,
        ...summary,
        fetched: summary.fetched,
        finalized: summary.replied + summary.failed,
        acked: summary.acked,
      }, null);
    } catch (err) {
      rctx.sendJson(502, false, null, {
        code: "STATION_POLL_FAILED",
        message: `检查远程驻点失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return true;
  }

  // Unknown /stations/... → let the router fall through to its 404.
  return false;
}
