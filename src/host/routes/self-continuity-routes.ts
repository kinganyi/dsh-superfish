import { ContinuityInputError, requireInput, type NudgeInput } from "../../app/self-continuity/continuity-policy.ts";
import type { SelfContinuityStore, SetFocusInput } from "../../storage/self-continuity-store.ts";

export const SELF_CONTINUITY_PREFIX = "/superfish/api/v3/self-continuity";
export interface SelfContinuityRequest { method: string; path: string; body?: unknown; isOwner: boolean }
export interface SelfContinuityResponse {
  status: number;
  body: { ok: boolean; data: unknown; error: { code: string; message: string } | null };
}
const errors = {
  OWNER_REQUIRED: [403, "只有你本人可以操作"],
  ROUTE_NOT_FOUND: [404, "找不到这个入口"],
  INVALID_INPUT: [400, "请检查填写的内容和时间"],
  FOCUS_REVISION_CONFLICT: [409, "当前关注的事已变，请刷新后再试"],
  PROMISE_ALREADY_EXISTS: [409, "这条承诺已经记下了"],
  PROMISE_NOT_OPEN: [409, "这条承诺已处理过了"],
  PROMISE_NOT_FOUND: [404, "找不到这条承诺"],
  INTERNAL_ERROR: [500, "暂时无法处理，请稍后再试"],
} as const;
function fail(code: keyof typeof errors): SelfContinuityResponse {
  const [status, message] = errors[code];
  return { status, body: { ok: false, data: null, error: { code, message } } };
}
function success(data: unknown): SelfContinuityResponse {
  return { status: 200, body: { ok: true, data, error: null } };
}
function written(result: { ok: true } | { ok: false; code: keyof typeof errors }) {
  if (!result.ok) return fail(result.code);
  const { ok: _ok, ...data } = result;
  return success(data);
}

/** The host supplies verified identity and read scope. Never trust attribution or policy overrides from the body. */
export function createSelfContinuityRouter({ store }: { store: SelfContinuityStore }) {
  return (req: SelfContinuityRequest): SelfContinuityResponse => {
    try {
      const [path, query] = req.path.split("?", 2);
      if (!path.startsWith(SELF_CONTINUITY_PREFIX + "/")) return fail("ROUTE_NOT_FOUND");
      const route = path.slice(SELF_CONTINUITY_PREFIX.length);
      const method = req.method.toUpperCase();
      if (method === "GET") {
        if (route === "/focus") return success(store.getFocus());
        if (route === "/promises") return success(store.listOpenPromises());
        if (route === "/attention-log") {
          const limit = new URLSearchParams(query).get("limit");
          requireInput(limit === null || /^\d{1,3}$/.test(limit));
          return success(store.listRecentAttentionEvents(limit === null ? undefined : Number(limit)));
        }
        return fail("ROUTE_NOT_FOUND");
      }
      if (method !== "POST") return fail("ROUTE_NOT_FOUND");
      if (req.isOwner !== true) return fail("OWNER_REQUIRED");
      const actor = "human:owner";
      requireInput(req.body !== null && typeof req.body === "object" && !Array.isArray(req.body));
      const body = req.body as Record<string, unknown>;
      switch (route) {
        case "/focus":
          if (body.subjectKind === "none") return written(store.clearFocus(actor, body.expectedRevision as number | undefined));
          return written(store.setFocus({ ...body, actor } as SetFocusInput));
        case "/promises":
          return written(store.addPromise({ ...body, actor } as Parameters<typeof store.addPromise>[0]));
        case "/promises/resolve":
          requireInput(body.status === "kept" || body.status === "released");
          return written(body.status === "kept" ? store.markKept(body.promiseId as string, actor)
            : store.releasePromise(body.promiseId as string, actor));
        case "/nudge/evaluate":
          return success(store.evaluateNudge({ ...body, actor } as NudgeInput));
        case "/corrections": {
          const input = { subjectId: body.subjectId as string, actor, nowIso: body.nowIso as string | undefined };
          if (body.action === "clear") return written(store.clearCorrection(input));
          requireInput(body.action === undefined || body.action === "apply");
          return written(store.applyCorrection({ ...input, correctionNote: body.correctionNote as string }));
        }
        default: return fail("ROUTE_NOT_FOUND");
      }
    } catch (error) {
      return fail(error instanceof ContinuityInputError ? "INVALID_INPUT" : "INTERNAL_ERROR");
    }
  };
}
