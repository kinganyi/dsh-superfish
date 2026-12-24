import {
  PartnerSagaNotFound, type PartnerOnboardingSaga, type ProvisioningAudit,
} from "../../app/provisioning/partner-onboarding-saga.js";
import { isPlacementSelection, type RuntimePlacementPreview } from "../../app/provisioning/runtime-placement-preview.js";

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
        return ok(await deps.saga.start({
          ...audit, idempotencyKey, name, responsibility, runtimeSpec, projectKey, streamId: streamId ?? null,
          role: role ?? null, ...(draftTextToRestore !== undefined && { draftTextToRestore }),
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
