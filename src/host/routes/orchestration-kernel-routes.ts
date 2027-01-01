import { LedgerError, type OpenSessionInput, type SessionFilter, type SessionLedgerStore } from "../../storage/session-ledger-store.ts";
import { KernelError, type CreateRunInput, type OrchestrationKernelStore } from "../../storage/orchestration-kernel-store.ts";
import {
  PlacementError, type PlacementCandidate, type PlacementChoice, type PlacementRequirements,
  type previewPlacement, type applyPlacement,
} from "../../app/orchestration/placement-service.ts";

export const ORCHESTRATION_PREFIX = "/superfish/api/v3/orchestration";
export interface OrchestrationRequest { method: string; path: string; body?: unknown; isOwner: boolean }
export interface OrchestrationDeps {
  ledger: SessionLedgerStore;
  kernel: OrchestrationKernelStore;
  placement: { previewPlacement: typeof previewPlacement; applyPlacement: typeof applyPlacement };
  /** Must bind the authenticated principal to workerId and the requested run/step. */
  authorizeWorker?: (req: OrchestrationRequest) => boolean;
  now?: () => string;
}
interface Response {
  status: number;
  body: { ok: boolean; data: unknown; error: { code: string; message: string } | null };
}
const ERRORS = {
  OWNER_REQUIRED: [403, "需要宿主所有者授权后才能操作"],
  NOT_FOUND: [404, "没有找到这个入口"],
  SESSION_NOT_FOUND: [404, "没有找到这个会话"],
  RUN_NOT_FOUND: [404, "没有找到这次运行"],
  INVALID_REQUEST: [400, "请检查请求参数"],
  INVALID_SESSION_INPUT: [400, "请检查会话信息"],
  INVALID_SESSION_TRANSITION: [400, "不能这样改变会话状态"],
  INVALID_RUN_INPUT: [400, "请检查运行参数和委派信息"],
  INVALID_STEP_GRAPH: [400, "请检查步骤和前后依赖关系"],
  INVALID_PLACEMENT: [400, "请检查运行位置和使用条件"],
  SESSION_STATE_CONFLICT: [409, "会话状态已变化，请刷新后重试"],
  RUN_STATE_CONFLICT: [409, "运行状态或步骤已变化，请刷新后重试"],
  STEP_LEASE_LOST: [409, "这一步已过期或已由其他伙伴接手"],
  BUDGET_CAP_REACHED: [409, "已达预算上限，暂时无法继续"],
  INTERNAL_ERROR: [500, "暂时无法处理，请稍后重试"],
} as const;
function fail(code: keyof typeof ERRORS): Response {
  const [status, message] = ERRORS[code];
  return { status, body: { ok: false, data: null, error: { code, message } } };
}
function success(data: unknown): Response { return { status: 200, body: { ok: true, data, error: null } }; }
class BadInput extends Error {}
function bad(): never { throw new BadInput(); }
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) bad();
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) bad();
  return value.trim();
}
function integer(value: unknown, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) bad();
  return value;
}
function segment(value: string): string {
  try { return text(decodeURIComponent(value)); } catch { return bad(); }
}
function filters(query: URLSearchParams): SessionFilter {
  const filter: SessionFilter = {};
  for (const key of ["projectKey", "botId", "status", "streamId", "parentSessionUid"] as const) {
    if (query.has(key)) filter[key] = text(query.get(key));
  }
  for (const key of ["limit", "offset"] as const) {
    if (query.has(key)) filter[key] = integer(Number(text(query.get(key))), 0);
  }
  return filter;
}

/** Synchronous domain router. The HTTP adapter owns authentication, request size limits and JSON parsing. */
export function createOrchestrationKernelRouter(deps: OrchestrationDeps): (req: OrchestrationRequest) => Response {
  const { ledger, kernel, placement } = deps;
  const now = () => deps.now?.() ?? new Date().toISOString();
  return req => {
    try {
      const method = req.method.toUpperCase();
      const q = req.path.indexOf("?");
      const path = q < 0 ? req.path : req.path.slice(0, q);
      if (!path.startsWith(`${ORCHESTRATION_PREFIX}/`)) return fail("NOT_FOUND");
      const sub = path.slice(ORCHESTRATION_PREFIX.length);
      if (method === "GET") {
        if (sub === "/sessions") return success(ledger.listSessions(filters(new URLSearchParams(q < 0 ? "" : req.path.slice(q + 1)))));
        const lineage = /^\/sessions\/([^/]+)\/lineage$/.exec(sub);
        if (lineage) return success(ledger.getLineage(segment(lineage[1])));
        const runPath = /^\/runs\/([^/]+)$/.exec(sub);
        if (!runPath) return fail("NOT_FOUND");
        const run = kernel.getRun(segment(runPath[1]));
        if (!run) return fail("RUN_NOT_FOUND");
        // Polling never echoes raw inputs, outputs, policies or delegation references.
        const steps = kernel.listSteps(run.runId).map(({ stepId, seq, kind, status, attempt, updatedAt }) =>
          ({ stepId, seq, kind, status, attempt, updatedAt }));
        return success({ runId: run.runId, title: run.title, status: run.status, stopReason: run.stopReason,
          budgetCap: run.budgetCap, budgetSpent: run.budgetSpent, createdAt: run.createdAt, updatedAt: run.updatedAt, steps });
      }
      if (method !== "POST") return fail("NOT_FOUND");
      const session = /^\/sessions\/([^/]+)\/(status|transition|heartbeat)$/.exec(sub);
      const place = /^(?:\/sessions\/([^/]+))?\/placement\/(preview|apply)$/.exec(sub);
      const run = /^\/runs\/([^/]+)\/(claim|pause|resume|cancel|spend)$/.exec(sub);
      const step = /^\/steps\/([^/]+)\/(complete|heartbeat)$/.exec(sub);
      const open = sub === "/sessions/open" || sub === "/sessions";
      const create = sub === "/runs" || sub === "/runs/create";
      if (!session && !place && !run && !step && !open && !create) return fail("NOT_FOUND");
      const workerAction = run?.[2] === "claim" || step?.[2] === "complete";
      if (req.isOwner !== true && !(workerAction && deps.authorizeWorker?.(req) === true)) return fail("OWNER_REQUIRED");
      const body = object(req.body === undefined ? {} : req.body);
      if (open) return success(ledger.openSession({ ...body, now: now() } as OpenSessionInput));
      if (create) return success(kernel.createRun({ ...body, now: now() } as CreateRunInput));
      if (session) {
        const uid = segment(session[1]);
        if (session[2] === "heartbeat") return success(ledger.heartbeat(uid, now()));
        const result = ledger.transitionStatus(uid, body.expectedStatus === null ? null : text(body.expectedStatus),
          text(body.nextStatus), body.reason == null ? null : text(body.reason), text(body.actor));
        return result.ok ? success(result.data) : fail(result.code);
      }
      if (place) {
        const requirements = body.requirements as PlacementRequirements;
        const candidates = body.candidates as PlacementCandidate[];
        if (place[2] === "preview") return success(placement.previewPlacement(requirements, candidates));
        const uid = place[1] ? segment(place[1]) : text(body.sessionUid);
        const choice = object(body.choice) as unknown as PlacementChoice;
        // Never apply a choice excluded by the supplied constraints. The trusted adapter supplies policy facts.
        const preview = placement.previewPlacement(requirements, candidates ?? [choice as PlacementCandidate]);
        if (!preview.ranked.some(c => c.tier === choice.tier)) return fail("INVALID_PLACEMENT");
        return success(placement.applyPlacement(ledger, uid, choice, text(body.actor)));
      }
      if (run) {
        const id = segment(run[1]);
        const reason = body.reason == null ? undefined : text(body.reason);
        switch (run[2]) {
          case "claim": return success(kernel.claimReadySteps(id, text(body.workerId), now(), integer(body.leaseMs),
            body.limit === undefined ? 4 : Math.min(200, integer(body.limit, 0))));
          case "pause": return success(kernel.pauseRun(id, reason, now()));
          case "resume": return success(kernel.resumeRun(id, now()));
          case "cancel": return success(kernel.cancelRun(id, reason, now()));
          case "spend": return success(kernel.recordBudgetSpend(id, body.deltaCost as number, now()));
        }
      }
      if (step) {
        const id = segment(step[1]), worker = text(body.workerId);
        const attempt = body.attempt === undefined ? null : integer(body.attempt);
        if (step[2] === "heartbeat") {
          const result = kernel.heartbeatStep(id, worker, now(), integer(body.leaseMs), attempt);
          return result.ok ? success(result) : fail(result.code);
        }
        if (typeof body.ok !== "boolean") bad();
        const result = kernel.completeStep(id, worker, body.ok, body.outputJson,
          body.errorCode == null ? null : text(body.errorCode), now(), attempt);
        return result.ok ? success({ runStatus: result.runStatus }) : fail(result.code);
      }
      return fail("NOT_FOUND");
    } catch (err) {
      if (err instanceof BadInput) return fail("INVALID_REQUEST");
      if (err instanceof KernelError || err instanceof LedgerError || err instanceof PlacementError) {
        if (Object.hasOwn(ERRORS, err.code)) return fail(err.code);
      }
      return fail("INTERNAL_ERROR");
    }
  };
}
