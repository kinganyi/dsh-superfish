/**
 * Sample 2 Backend — Runtime options & batch runtime-placement routes.
 *
 *   GET  /runtime-options
 *   POST /runtime/preview-batch   (read-only preview, never writes)
 *   POST /runtime/apply-batch     (requireOwner; writes ONLY sf_session_runtime_overrides)
 *
 * Also declares the tiny `Sample2ApiRequest` / `Sample2ApiResult` vocabulary shared by the
 * other sample-2 route modules (context-card / steering-panel live in orchestration-routes.ts).
 */
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { applyRuntimeBatch, listRuntimeOptions, previewRuntimeBatch, type PlacementOutcome } from "../../storage/placement-store.ts";

export interface Sample2ApiErrorPayload {
  readonly code: string;
  readonly message: string;
}

export interface Sample2ApiResult {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: Sample2ApiErrorPayload | null;
}

export interface Sample2ApiRequest {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: Record<string, unknown> | null;
  readonly isOwner: boolean;
  readonly now: () => string;
}

export function sample2Ok(data: unknown): Sample2ApiResult {
  return { status: 200, ok: true, data, error: null };
}

export function sample2Error(status: number, code: string, message: string): Sample2ApiResult {
  return { status, ok: false, data: null, error: { code, message } };
}

export function sample2OwnerRequired(): Sample2ApiResult {
  return sample2Error(403, "OWNER_REQUIRED", "该接口仅限宿主所有者（owner）访问与操作");
}

export function sample2StatusForCode(code: string): number {
  if (code.endsWith("NOT_FOUND")) return 404;
  if (code.includes("CONFLICT")) return 409;
  return 400;
}

export function sample2FromOutcome<T>(outcome: PlacementOutcome<T>): Sample2ApiResult {
  if (outcome.ok) return sample2Ok(outcome.data);
  return sample2Error(sample2StatusForCode(outcome.code), outcome.code, outcome.message);
}

export function handleRuntimeOptionsRoutes(req: Sample2ApiRequest, db: SqlDatabase): Sample2ApiResult | null {
  if (req.method === "GET" && req.path === "/runtime-options") {
    return sample2Ok({ options: listRuntimeOptions(db) });
  }
  if (req.method === "POST" && req.path === "/runtime/preview-batch") {
    return sample2FromOutcome(previewRuntimeBatch(db, req.body));
  }
  if (req.method === "POST" && req.path === "/runtime/apply-batch") {
    if (!req.isOwner) return sample2OwnerRequired();
    return sample2FromOutcome(applyRuntimeBatch(db, req.body, "owner", req.now()));
  }
  return null;
}
