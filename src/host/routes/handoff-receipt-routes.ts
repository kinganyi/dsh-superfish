/**
 * K7 交接事实回执链与自动转述护栏的 HTTP 路由适配层。
 *
 * 只做 HTTP 语义映射：未授权 403、业务冲突 409 附业务 code、参数错 400、
 * 不存在 404、未知 500 固定中文文案（绝不回传 SQL 原文或异常堆栈）。
 */
import type { CreateHandoffInput, HandoffReceiptStore, HandoffResult } from "../../storage/handoff-receipt-store.ts";
import type { SteeringLoopGuard } from "../../app/steering-handoff/loop-guard-service.ts";

export const HANDOFF_RECEIPT_ROUTE_PREFIX = "/superfish/api/v3/handoff";

export interface HandoffReceiptRouteRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly isOwner?: boolean;
}

export interface HandoffReceiptRouteResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export interface HandoffReceiptRouterDeps {
  readonly store: HandoffReceiptStore;
  readonly guard: SteeringLoopGuard;
  readonly authorizeInternal?: (req: HandoffReceiptRouteRequest) => boolean;
}

export type HandoffReceiptRouter = (req: HandoffReceiptRouteRequest) => HandoffReceiptRouteResponse;

function fail(status: number, code: string, message?: string): HandoffReceiptRouteResponse {
  const body: Record<string, unknown> = { ok: false, code };
  if (message !== undefined) body.message = message;
  return { status, body };
}

function okBody(body: Record<string, unknown>): HandoffReceiptRouteResponse {
  return { status: 200, body: { ok: true, ...body } };
}

function asBody(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

function pick(body: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (body[name] !== undefined) return body[name];
  }
  return undefined;
}

function pickText(body: Record<string, unknown>, ...names: string[]): string {
  const value = pick(body, ...names);
  return value === undefined || value === null ? "" : String(value);
}

function pickOptText(body: Record<string, unknown>, ...names: string[]): string | undefined {
  const value = pick(body, ...names);
  return value === undefined || value === null ? undefined : String(value);
}

function pickOptNumber(body: Record<string, unknown>, ...names: string[]): number | undefined {
  const value = pick(body, ...names);
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function resultResponse(result: HandoffResult): HandoffReceiptRouteResponse {
  if (result.ok) {
    const body: Record<string, unknown> = { ok: true, view: result.view };
    if (result.deduped) body.deduped = true;
    return { status: 200, body };
  }
  const conflictCodes = new Set([
    "HANDOFF_KEY_CONFLICT",
    "HANDOFF_ID_CONFLICT",
    "STAGE_CONFLICT",
    "STAGE_REGRESSION_FORBIDDEN",
    "STAGE_TRANSITION_FORBIDDEN",
    "SELF_ACK_FORBIDDEN",
    "VERSION_ALREADY_RECORDED",
  ]);
  if (result.code === "HANDOFF_NOT_FOUND") return fail(404, result.code);
  if (result.code === "HUMAN_ONLY") return fail(403, result.code);
  if (conflictCodes.has(result.code)) return fail(409, result.code);
  return fail(400, result.code);
}

export function createHandoffReceiptRouter(deps: HandoffReceiptRouterDeps): HandoffReceiptRouter {
  return (req: HandoffReceiptRouteRequest): HandoffReceiptRouteResponse => {
    try {
      const method = String(req.method ?? "GET").toUpperCase();
      let parsed: URL;
      try {
        parsed = new URL(String(req.path ?? ""), "http://localhost");
      } catch {
        return fail(400, "INVALID_PATH");
      }
      let pathname = parsed.pathname.replace(/\/+$/, "");
      let sub = pathname;
      if (pathname === HANDOFF_RECEIPT_ROUTE_PREFIX) sub = "/";
      else if (pathname.startsWith(`${HANDOFF_RECEIPT_ROUTE_PREFIX}/`)) {
        sub = pathname.slice(HANDOFF_RECEIPT_ROUTE_PREFIX.length);
      } else if (!pathname.startsWith("/superfish/")) {
        sub = pathname;
      } else {
        return fail(404, "NOT_FOUND");
      }
      const body = asBody(req.body);
      const query = parsed.searchParams;

      const writeAuthorized = (): boolean => {
        if (req.isOwner === true) return true;
        return sub === "/loop/evaluate" && deps.authorizeInternal?.(req) === true;
      };

      if (sub === "/create") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const input: CreateHandoffInput = {
          handoffId: pickText(body, "handoffId", "handoff_id"),
          idempotencyKey: pickText(body, "idempotencyKey", "idempotency_key"),
          sourceSessionUid: pickOptText(body, "sourceSessionUid", "source_session_uid"),
          sourceLabel: pickOptText(body, "sourceLabel", "source_label"),
          targetKind: pickText(body, "targetKind", "target_kind") as CreateHandoffInput["targetKind"],
          targetRef: pickText(body, "targetRef", "target_ref"),
          excerptText: pickText(body, "excerptText", "excerpt_text"),
          note: pickOptText(body, "note"),
          originActor: pickText(body, "originActor", "origin_actor"),
          onBehalfOf: pickText(body, "onBehalfOf", "on_behalf_of"),
          delegationRef: pickText(body, "delegationRef", "delegation_ref"),
          recordedBy: pickOptText(body, "recordedBy", "recorded_by"),
          now: pick(body, "now") as CreateHandoffInput["now"],
        };
        return resultResponse(deps.store.createHandoff(input));
      }

      if (sub === "/advance") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const result = deps.store.advanceStage(pickText(body, "handoffId", "handoff_id"), {
          expectedCurrentStage: pickOptText(body, "expectedCurrentStage", "expected_current_stage"),
          toStage: pickText(body, "toStage", "to_stage"),
          actor: pickText(body, "actor"),
          evidenceRef: pickOptText(body, "evidenceRef", "evidence_ref"),
          note: pickOptText(body, "note"),
          verifiedBySystem: pick(body, "verifiedBySystem", "verified_by_system") === true,
          now: pick(body, "now") as CreateHandoffInput["now"],
        });
        return resultResponse(result);
      }

      if (sub === "/version-arrived") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const result = deps.store.addVersionArrival(pickText(body, "handoffId", "handoff_id"), {
          versionId: pickText(body, "versionId", "version_id"),
          artifactId: pickOptText(body, "artifactId", "artifact_id"),
          evidenceRef: pickOptText(body, "evidenceRef", "evidence_ref"),
          actor: pickText(body, "actor"),
          note: pickOptText(body, "note"),
          now: pick(body, "now") as CreateHandoffInput["now"],
        });
        return resultResponse(result);
      }

      if (sub === "/loop/evaluate") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const chainId = pickText(body, "chainId", "chain_id");
        if (!chainId) return fail(400, "INVALID_INPUT");
        const result = deps.guard.evaluateHop({
          chainId,
          originActor: pickText(body, "originActor", "origin_actor"),
          nextActor: pickText(body, "nextActor", "next_actor"),
          initiatorKind: pickText(body, "initiatorKind", "initiator_kind") === "human" ? "human" : "auto",
          nowIso: pickOptText(body, "nowIso", "now_iso"),
        });
        return { status: 200, body: { ok: true, ...result } };
      }

      if (sub === "/loop/grant-one") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const result = deps.guard.grantOneMoreHop(pickText(body, "chainId", "chain_id"), pickText(body, "actor"), {
          ttlMs: pickOptNumber(body, "ttlMs", "ttl_ms"),
          nowIso: pickOptText(body, "nowIso", "now_iso"),
        });
        if (!result.ok) return result.code === "HUMAN_ONLY" ? fail(403, result.code) : fail(404, result.code);
        return okBody({ grantId: result.grantId, expiresAt: result.expiresAt });
      }

      if (sub === "/loop/resume") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const result = deps.guard.resumeChainNormally(pickText(body, "chainId", "chain_id"), pickText(body, "actor"));
        if (!result.ok) return result.code === "HUMAN_ONLY" ? fail(403, result.code) : fail(404, result.code);
        return okBody({ state: result.state });
      }

      if (sub === "/loop/release") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const released = deps.guard.releaseHopReservation(pickText(body, "chainId", "chain_id"));
        if (!released.ok) return fail(404, released.code ?? "CHAIN_NOT_FOUND");
        return okBody({ hopCount: released.hopCount });
      }

      if (sub === "/loop/record-hop-used") {
        if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (!writeAuthorized()) return fail(403, "FORBIDDEN");
        const recorded = deps.guard.recordHopUsed(
          pickText(body, "chainId", "chain_id"),
          pickText(body, "handoffId", "handoff_id"),
        );
        if (!recorded.ok) return fail(404, recorded.code ?? "NO_USED_GRANT");
        return okBody({ grantId: recorded.grantId });
      }

      if (sub === "/detail") {
        if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const id = query.get("id") ?? query.get("handoffId") ?? "";
        if (!id) return fail(400, "INVALID_INPUT");
        const view = deps.store.getHandoff(id);
        if (!view) return fail(404, "HANDOFF_NOT_FOUND");
        return okBody({ view });
      }

      if (sub === "/loop/state") {
        if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const chainId = query.get("chainId") ?? query.get("chain_id") ?? "";
        if (!chainId) return fail(400, "INVALID_INPUT");
        const state = deps.guard.getChainState(chainId, query.get("nowIso") ?? undefined);
        if (!state) return fail(404, "CHAIN_NOT_FOUND");
        return okBody({ state });
      }

      if (sub === "/list") {
        if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const items = deps.store.listHandoffs({
          targetKind: query.get("targetKind") ?? query.get("target_kind") ?? undefined,
          stage: query.get("stage") ?? undefined,
          originSessionUid: query.get("originSessionUid") ?? query.get("origin_session_uid") ?? undefined,
          targetRef: query.get("targetRef") ?? query.get("target_ref") ?? undefined,
          limit: query.get("limit") ? Number(query.get("limit")) : undefined,
          offset: query.get("offset") ? Number(query.get("offset")) : undefined,
          awaitingAckLongerThan: query.get("awaitingAckLongerThan")
            ? Number(query.get("awaitingAckLongerThan"))
            : undefined,
        });
        return okBody({ items });
      }

      return fail(404, "NOT_FOUND");
    } catch {
      return { status: 500, body: { ok: false, code: "INTERNAL_ERROR", message: "服务内部错误，请稍后重试" } };
    }
  };
}
