import {
  PartnerSagaNotFound, type PartnerOnboardingSaga, type ProvisioningAudit,
} from "../../app/provisioning/partner-onboarding-saga.js";
import { isPlacementSelection, type RuntimePlacementPreview } from "../../app/provisioning/runtime-placement-preview.js";
import type { SqlDatabase } from "../../storage/sqlite-engine.js";

const PREFIX = "/superfish/api/v3/provisioning";
const POST_ROUTES = new Set([
  "/partner-saga/start", "/partner-saga/get", "/partner-saga/resume", "/partner-saga/cancel",
  "/placement-preview/preview", "/placement-preview/apply",
]);
interface Request {
  method: string;
  path: string;
  body?: unknown;
  /** Set by the host, never read from the body. */
  isOwner: boolean;
}
type Response = { status: number; body: unknown };
const ok = (body: unknown): Response => ({ status: 200, body });
const error = (status: number, code: string, message: string): Response => ({ status, body: { ok: false, code, message } });
const badRequest = () => error(400, "INVALID_REQUEST", "请检查填写内容");
const notFound = () => error(404, "PARTNER_SAGA_NOT_FOUND", "没有找到这次建档记录");
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const optionalText = (v: unknown): v is string | null | undefined => v == null || text(v);
const optionalBool = (v: unknown): v is boolean | undefined => v === undefined || typeof v === "boolean";
const PROJECT_ROLES: readonly string[] = ["pm", "leader", "worker"];

/** The saga/preview objects hold the same SqlDatabase privately; resolve it for a read-only precheck. */
function databaseOf(deps: { saga: PartnerOnboardingSaga; preview: RuntimePlacementPreview }): SqlDatabase | null {
  for (const candidate of [deps as unknown, deps.saga as unknown, deps.preview as unknown]) {
    const db = (candidate as { readonly db?: SqlDatabase }).db;
    if (db && typeof db.prepare === "function") return db;
  }
  return null;
}

/** R-1 precheck: a partner-onboarding saga must never silently displace an incumbent role holder. */
function roleSlotOccupied(db: SqlDatabase | null, projectKey: string, role: string, streamId: string | null): boolean {
  if (!db || role === "worker") return false;
  try {
    const proj = db.prepare(`SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?`).get(projectKey, projectKey) as
      { project_id?: string } | undefined;
    if (!proj?.project_id) return false;
    const sql = role === "leader"
      ? `SELECT 1 AS x FROM sf_project_memberships WHERE project_id = ? AND status = 'active' AND role = 'leader' AND stream_id = ? LIMIT 1`
      : `SELECT 1 AS x FROM sf_project_memberships WHERE project_id = ? AND status = 'active' AND role = 'pm' LIMIT 1`;
    const hit = role === "leader"
      ? db.prepare(sql).get(String(proj.project_id), streamId ?? "")
      : db.prepare(sql).get(String(proj.project_id));
    return Boolean(hit);
  } catch { return false; }
}

function auditFields(body: Record<string, unknown>): ProvisioningAudit | null {
  const { actor, onBehalfOf, recordedBy, delegationRef } = body;
  return text(actor) && text(onBehalfOf) && text(recordedBy) && text(delegationRef)
    ? { actor, onBehalfOf, recordedBy, delegationRef } : null;
}

/** Mount only behind the host's owner check. The host supplies currentBySession
 * from the current runtime snapshot on both requests; the client cannot set time. */
export function createPartnerProvisioningRouter(deps: { saga: PartnerOnboardingSaga; preview: RuntimePlacementPreview }) {
  return async (req: Request): Promise<Response> => {
    if (req.isOwner !== true) return error(403, "OWNER_REQUIRED", "只有你本人可以操作");
    try {
      const index = req.path.indexOf("?");
      const path = index < 0 ? req.path : req.path.slice(0, index);
      const route = path.startsWith(`${PREFIX}/`) ? path.slice(PREFIX.length) : "";
      const queryGet = req.method === "GET" && route === "/partner-saga";
      if (!queryGet && !(req.method === "POST" && POST_ROUTES.has(route))) {
        return error(404, "NOT_FOUND", "没有找到这个操作");
      }
      const body = record(req.body) ? req.body : {};
      if (queryGet || route === "/partner-saga/get") {
        const key = queryGet ? new URLSearchParams(index < 0 ? "" : req.path.slice(index + 1)).get("key")
          : body.key ?? body.idempotencyKey;
        if (!text(key)) return badRequest();
        const result = deps.saga.getByIdempotencyKey(key);
        return result ? ok(result) : notFound();
      }
      const audit = auditFields(body);
      if (!audit) return error(400, "AUDIT_REQUIRED", "请补全本次操作的授权信息");
      if (route === "/partner-saga/start") {
        const { idempotencyKey, name, responsibility, runtimeSpec, projectKey, streamId, role, draftTextToRestore } = body;
        if (!text(idempotencyKey) || !text(name) || !text(responsibility) || !record(runtimeSpec) || !text(projectKey)
          || !optionalText(streamId) || !optionalText(role)
          || (draftTextToRestore !== undefined && typeof draftTextToRestore !== "string")) return badRequest();
        // Y-5: strict role enum + role/streamId combination — reject BEFORE any BOT/session is created.
        const normalizedRole = role === undefined || role === null || role === "" ? "worker" : role;
        if (typeof normalizedRole !== "string" || !PROJECT_ROLES.includes(normalizedRole)) {
          return error(400, "INVALID_ROLE", "岗位只能是项目经理（pm）、工作线负责人（leader）或执行成员（worker）");
        }
        if (normalizedRole === "leader" && !text(streamId)) {
          return error(400, "STREAM_REQUIRED", "工作线负责人（leader）必须指定所属工作线 streamId");
        }
        // R-1: occupied PM/leader slot → business conflict before the saga starts; no side effects.
        if (roleSlotOccupied(databaseOf(deps), projectKey, normalizedRole, text(streamId) ? streamId : null)) {
          return error(409, "ROLE_SLOT_OCCUPIED", "该岗位已有在任成员，伙伴建档不能直接顶替；请先走正式的岗位交接");
        }
        return ok(await deps.saga.start({
          ...audit, idempotencyKey, name, responsibility, runtimeSpec, projectKey, streamId: streamId ?? null,
          role: normalizedRole === "worker" && (role === undefined || role === null || role === "") ? null : normalizedRole,
          ...(draftTextToRestore !== undefined && { draftTextToRestore }),
        }));
      }
      if (route === "/partner-saga/resume" || route === "/partner-saga/cancel") {
        const key = body.idempotencyKey ?? body.key;
        if (!text(key)) return badRequest();
        return ok(route === "/partner-saga/resume" ? await deps.saga.resumeByIdempotencyKey(key, audit)
          : deps.saga.cancelSaga(key, audit));
      }
      if (!isPlacementSelection(body)) return badRequest();
      const { targetSessionUids, proposed, currentBySession, mode, scopeKey } = body;
      const selection = {
        targetSessionUids, proposed, currentBySession, mode, ...(scopeKey !== undefined && { scopeKey }),
        actor: audit.actor, audit,
      };
      if (route === "/placement-preview/preview") return ok(deps.preview.preview(selection));
      const { previewToken, applyToBusy, confirmBotDefault } = body;
      if (!text(previewToken) || !optionalBool(applyToBusy) || !optionalBool(confirmBotDefault)) return badRequest();
      const result = deps.preview.applyPreview({
        ...selection, previewToken, applyToBusy: applyToBusy === true, confirmBotDefault: confirmBotDefault === true,
      });
      if (result.ok) return ok(result);
      return { status: result.code === "PLACEMENT_APPLY_FAILED" ? 502 : 409, body: result };
    } catch (err) {
      if (err instanceof PartnerSagaNotFound) return notFound();
      return error(500, "PROVISIONING_FAILED", "操作未完成，请先查看当前进度再重试");
    }
  };
}
