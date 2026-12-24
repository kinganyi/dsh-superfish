/**
 * Owner-authenticated tool-capability configuration routes (Phase II P3).
 *
 * Mounted under the existing panel prefix (default `/superfish/api`):
 *   GET  /companion/tool-capabilities
 *        -> safe snapshot: capabilities[] (with optional latest ownerConfig) + limits.
 *   GET  /companion/tool-capabilities/history?capabilityId=…&limit=…&offset=…
 *        -> owner-policy version page (read-only, newest first, limit 1..50).
 *   GET  /companion/tool-capabilities/audit?capabilityId=…&limit=…&offset=…
 *        -> append-only register/configure audit page (read-only, limit 1..50).
 *   POST /companion/tool-capabilities/owner/configure
 *        body { capabilityId, enabled, allowAuto?, allowedScopes?, budget?, expiresAt?, note?,
 *               expectedConfigVersion? }
 *        -> append one owner policy version; returns { capability, ownerConfig }.
 *   POST /companion/tool-capabilities/owner/invoke-readonly
 *        body { capabilityId, scope, confirm: true }
 *        -> explicit owner-confirmed SINGLE read-only execution through the host Gateway.
 *           Strict body whitelist; `confirm` must be boolean true. Any unknown key (actor, ownerId,
 *           approvedBy, allowAuto, args, now…), missing/false confirm, malformed capabilityId or
 *           malformed scope returns 400 CAPABILITY_INVALID before any gateway call or audit write.
 *           Only safe read-only capabilities can execute; wrong scope / disabled / expired / budget
 *           refusals are fixed safe errors and never fall back to automatic execution.
 *   GET  /companion/tool-capabilities/owner/requests?state=…&limit=…&offset=…
 *        -> owner-only pending capability-grant request list (default state pending; expiry sweep
 *           first; ordered expiresAt ASC, seq ASC; {pendingCount, items: RequestView[]}).
 *   GET  /companion/tool-capabilities/owner/requests/:requestId -> one RequestView.
 *   POST /companion/tool-capabilities/owner/requests/:requestId/{allow,deny,cancel}
 *        body STRICT {confirm:true} -> verified owner proof decision/cancel methods. Unknown fields:
 *           400 GRANT_REQUEST_INVALID before the service. There is NO submit route: a request is
 *           created only by host-trusted service.submit(); requestId is not a credential.
 *   GET  /companion/tool-capabilities/runtime-config
 *        -> complete default-off companion-v2.json snapshot (enabled/attempt/context/toolLoop
 *           fact/limits; read-only, never creates or repairs a file).
 *   POST /companion/tool-capabilities/runtime-config
 *        body STRICT {enabled, attempt, context:{inputWindowTokens, outputReserveTokens,
 *        safetyMarginTokens, toolSchemaReserveTokens, stream, windowSource?, counterId?},
 *        confirm?:true} -> validate with the same strict parser, then atomic write. Any unknown
 *        key/type is 400 RUNTIME_CONFIG_INVALID; enabled:true without confirm:true is 400
 *        RUNTIME_CONFIG_CONFIRM_REQUIRED; invalid ranges/reserves/windowSource are 400 and write
 *        nothing; an existing invalid document is never overwritten (409
 *        RUNTIME_CONFIG_UNAVAILABLE). `counterId` is fixed/read-only.
 *
 * Every route sits behind `requireOwner()`: the owner identity comes only from the authenticated
 * host peer (`peer.principal.kind === "owner"`) / explicit local-owner test seam. Desktop presence
 * / pairing bearer tokens never authenticate this module and the body can never choose the owner,
 * actor, risk floor, approval or version. No route registers manifests, discovers tools, issues
 * grants or invokes anything automatically. The single owner-confirmed read-only route above is
 * the only HTTP execution path; no model, client or unauthenticated peer can reach it. `sendJson`
 * sets `cache-control: no-store` and `x-content-type-options: nosniff` on every response; errors
 * carry fixed safe messages only (never raw gateway detail, handler errors or tokens).
 */
import {
  COMPANION_TOOL_CAPABILITIES_PAGE,
  companionCapabilityErrorMessage,
  companionCapabilityErrorStatus,
  type CompanionCapabilityPageOptions,
  type CompanionToolCapabilitiesService,
} from "../../app/companion-tool-capabilities-service.ts";
import {
  COMPANION_CAPABILITY_GRANT_REQUEST_LIMITS,
  COMPANION_CAPABILITY_GRANT_REQUEST_MESSAGES,
} from "../../domain/companion-capability-grant-request.ts";
import type { CompanionCapabilityGrantRequestService } from "../../app/companion-capability-grant-request-service.ts";
import {
  companionToolLoopConfigErrorStatus,
  companionToolLoopConfigMessage,
  type CompanionToolLoopConfigService,
} from "../companion-tool-loop-config.ts";
import {
  companionRuntimeConfigErrorStatus,
  companionRuntimeConfigMessage,
  type CompanionRuntimeConfigInput,
  type CompanionRuntimeConfigService,
} from "../companion-runtime-config.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

const ROUTE_PREFIX = "/companion/tool-capabilities";
const TOOL_LOOP_CONFIG_PATH = `${ROUTE_PREFIX}/tool-loop-config`;
const RUNTIME_CONFIG_PATH = `${ROUTE_PREFIX}/runtime-config`;
const OWNER_CONFIGURE_PATH = `${ROUTE_PREFIX}/owner/configure`;
const OWNER_INVOKE_READONLY_PATH = `${ROUTE_PREFIX}/owner/invoke-readonly`;
const OWNER_REQUESTS_PATH = `${ROUTE_PREFIX}/owner/requests`;
const MAX_CAPABILITY_BODY_BYTES = 16 * 1024;
const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
const NON_NEGATIVE_INTEGER = /^(?:0|[1-9]\d{0,6})$/;
const SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const OWNER_INVOKE_KEYS = new Set(["capabilityId", "scope", "confirm"]);
const GRANT_REQUEST_ID_RE = /^crq_[A-Za-z0-9_-]{1,124}$/;
const GRANT_REQUEST_STATES = new Set(["pending", "allowed", "denied", "cancelled", "expired", "consumed"]);
const MAX_TOOL_LOOP_CONFIG_BODY_BYTES = 4 * 1024;
const MAX_RUNTIME_CONFIG_BODY_BYTES = 4 * 1024;
const RUNTIME_CONFIG_ROOT_KEYS = new Set(["enabled", "attempt", "context", "confirm"]);
const RUNTIME_CONFIG_CONTEXT_KEYS = new Set([
  "inputWindowTokens",
  "outputReserveTokens",
  "safetyMarginTokens",
  "toolSchemaReserveTokens",
  "stream",
  "windowSource",
  "counterId",
]);

function sendResult<T>(ctx: RouteContext, result: DomainResult<T>, okStatus = 200): true {
  if (result.ok) {
    ctx.sendJson(okStatus, true, result.data, null);
    return true;
  }
  ctx.sendJson(
    companionCapabilityErrorStatus(result.code),
    false,
    null,
    { code: result.code, message: companionCapabilityErrorMessage(result.code) },
  );
  return true;
}

function invalid(ctx: RouteContext): true {
  ctx.sendJson(400, false, null, {
    code: "CAPABILITY_INVALID",
    message: companionCapabilityErrorMessage("CAPABILITY_INVALID"),
  });
  return true;
}

function grantRequestMessage(code: string): string {
  if (code === "TICKET_ALREADY_SETTLED") return "该授权申请已被处理或已关闭。";
  if (code === "FORGED_OWNER_PEER" || code === "HUMAN_GATE_REQUIRED") return "未通过身份与人门校验，操作已拒绝。";
  if (code === "GRANT_ARGUMENT_MISMATCH") return "授权参数摘要不一致，已拒绝执行。";
  return COMPANION_CAPABILITY_GRANT_REQUEST_MESSAGES[code] ?? "能力授权申请操作未完成，请稍后重试。";
}

function grantRequestErrorStatus(code: string): number {
  switch (code) {
    case "FORGED_OWNER_PEER":
    case "HUMAN_GATE_REQUIRED":
    case "POLICY_DENIED":
      return 403;
    case "GRANT_ARGUMENT_MISMATCH":
      return 400;
    case "GRANT_REQUEST_INVALID":
    case "GRANT_REQUEST_NOT_REQUIRED":
    case "GRANT_REQUEST_UNSUPPORTED":
    case "GRANT_REQUEST_BINDING_MISMATCH":
      return 400;
    case "GRANT_REQUEST_NOT_FOUND":
      return 404;
    case "GRANT_REQUEST_NOT_PENDING":
    case "TICKET_ALREADY_SETTLED":
    case "GRANT_REQUEST_CONFLICT":
    case "GRANT_REQUEST_POLICY_CHANGED":
      return 409;
    case "GRANT_REQUEST_EXPIRED":
      return 410;
    case "GRANT_REQUEST_POLICY_DENIED":
      return 403;
    case "GRANT_REQUEST_LIMIT_EXCEEDED":
      return 429;
    default:
      return 500;
  }
}

function sendGrantRequestResult<T>(ctx: RouteContext, result: DomainResult<T>): true {
  if (result.ok) {
    ctx.sendJson(200, true, result.data, null);
    return true;
  }
  ctx.sendJson(grantRequestErrorStatus(result.code), false, null, {
    code: result.code,
    message: grantRequestMessage(result.code),
  });
  return true;
}

function grantRequestInvalid(ctx: RouteContext): true {
  ctx.sendJson(400, false, null, {
    code: "GRANT_REQUEST_INVALID",
    message: grantRequestMessage("GRANT_REQUEST_INVALID"),
  });
  return true;
}

function grantRequestNotFound(ctx: RouteContext): true {
  ctx.sendJson(404, false, null, {
    code: "GRANT_REQUEST_NOT_FOUND",
    message: grantRequestMessage("GRANT_REQUEST_NOT_FOUND"),
  });
  return true;
}

type GrantRequestRoute =
  | { readonly kind: "list" }
  | { readonly kind: "detail"; readonly requestId: string }
  | { readonly kind: "action"; readonly requestId: string; readonly action: "allow" | "deny" | "cancel" };

function matchGrantRequestPath(subpath: string): GrantRequestRoute | null {
  if (subpath === OWNER_REQUESTS_PATH) return { kind: "list" };
  if (!subpath.startsWith(`${OWNER_REQUESTS_PATH}/`)) return null;
  const rest = subpath.slice(OWNER_REQUESTS_PATH.length + 1);
  const parts = rest.split("/");
  if (parts.length === 1) return { kind: "detail", requestId: parts[0] ?? "" };
  if (parts.length === 2 && (parts[1] === "allow" || parts[1] === "deny" || parts[1] === "cancel")) {
    return { kind: "action", requestId: parts[0] ?? "", action: parts[1] };
  }
  return null;
}

interface ParsedGrantRequestListQuery {
  readonly state?: string;
  readonly limit: number;
  readonly offset: number;
}

function parseGrantRequestListQuery(ctx: RouteContext): ParsedGrantRequestListQuery | null {
  let state: string | undefined;
  let limit: number = COMPANION_CAPABILITY_GRANT_REQUEST_LIMITS.listDefaultLimit;
  let offset = 0;
  for (const key of ctx.sp.keys()) {
    if (key !== "state" && key !== "limit" && key !== "offset") return null;
    const values = ctx.sp.getAll(key);
    if (values.length !== 1) return null;
    const raw = values[0] ?? "";
    if (key === "state") {
      if (!GRANT_REQUEST_STATES.has(raw)) return null;
      state = raw;
      continue;
    }
    if (!NON_NEGATIVE_INTEGER.test(raw)) return null;
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) return null;
    if (key === "limit") {
      if (value < 1 || value > COMPANION_CAPABILITY_GRANT_REQUEST_LIMITS.listMaxLimit) return null;
      limit = value;
    } else {
      offset = value;
    }
  }
  return { ...(state !== undefined ? { state } : {}), limit, offset };
}

/** Strict body whitelist: exactly {confirm:true}; no actor/ownerId/approvedBy/allowAuto/args/note/now. */
function isStrictGrantConfirmBody(body: unknown): boolean {
  if (!isPlainRecord(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "confirm" && body.confirm === true;
}

async function handleGrantRequestRoute(
  ctx: RouteContext,
  service: CompanionCapabilityGrantRequestService,
  route: GrantRequestRoute,
): Promise<boolean> {
  const { method } = ctx;
  if (route.kind === "list") {
    if (method !== "GET") return false;
    if (ctx.res.destroyed) return true;
    const query = parseGrantRequestListQuery(ctx);
    if (!query) return grantRequestInvalid(ctx);
    const listed = service.listPending(query);
    return sendGrantRequestResult(ctx, listed);
  }
  if (route.kind === "detail") {
    if (method !== "GET") return false;
    if (ctx.res.destroyed) return true;
    if (!GRANT_REQUEST_ID_RE.test(route.requestId)) return grantRequestInvalid(ctx);
    const view = service.get(route.requestId);
    if (!view) return grantRequestNotFound(ctx);
    ctx.sendJson(200, true, view, null);
    return true;
  }
  if (method !== "POST") return false;
  if (!GRANT_REQUEST_ID_RE.test(route.requestId)) return grantRequestInvalid(ctx);
  const parsed = await ctx.readJsonBodyOrReply(MAX_CAPABILITY_BODY_BYTES);
  if (!parsed) return true;
  if (!isStrictGrantConfirmBody(parsed.body)) return grantRequestInvalid(ctx);
  try {
    const result = route.action === "allow"
      ? service.decideFromAuthenticatedOwnerRoute(ctx, route.requestId, "allow")
      : route.action === "deny"
        ? service.decideFromAuthenticatedOwnerRoute(ctx, route.requestId, "deny")
        : service.cancelFromAuthenticatedOwnerRoute(ctx, route.requestId);
    return sendGrantRequestResult(ctx, result);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && (code === "FORGED_OWNER_PEER" || code === "HUMAN_GATE_REQUIRED" || code === "POLICY_DENIED")) {
      ctx.sendJson(grantRequestErrorStatus(code), false, null, {
        code,
        message: grantRequestMessage(code),
      });
      return true;
    }
    throw error;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export type CompanionToolLoopConfigBodyParse =
  | { readonly ok: true; readonly enabled: boolean }
  | { readonly ok: false; readonly code: "TOOL_LOOP_CONFIG_INVALID" | "TOOL_LOOP_CONFIG_CONFIRM_REQUIRED" };

/**
 * Strict body whitelist for POST /companion/tool-capabilities/tool-loop-config:
 * exactly `{ enabled: boolean, confirm?: true }`. Turning the switch ON requires the literal
 * `confirm:true` (the UI second confirmation); turning it OFF accepts `{ enabled:false }`.
 * Any actor/ownerId/approvedBy/allowAuto field is rejected before the config service is called.
 */
export function parseCompanionToolLoopConfigBody(body: unknown): CompanionToolLoopConfigBodyParse {
  if (!isPlainRecord(body)) return { ok: false, code: "TOOL_LOOP_CONFIG_INVALID" };
  for (const key of Object.keys(body)) {
    if (key !== "enabled" && key !== "confirm") return { ok: false, code: "TOOL_LOOP_CONFIG_INVALID" };
  }
  if (typeof body.enabled !== "boolean") return { ok: false, code: "TOOL_LOOP_CONFIG_INVALID" };
  if (body.confirm !== undefined && body.confirm !== true) return { ok: false, code: "TOOL_LOOP_CONFIG_INVALID" };
  if (body.enabled === true && body.confirm !== true) return { ok: false, code: "TOOL_LOOP_CONFIG_CONFIRM_REQUIRED" };
  return { ok: true, enabled: body.enabled };
}

function sendToolLoopConfigFailure(ctx: RouteContext, code: string): true {
  ctx.sendJson(companionToolLoopConfigErrorStatus(code), false, null, {
    code,
    message: companionToolLoopConfigMessage(code),
  });
  return true;
}

export type CompanionRuntimeConfigBodyParse =
  | { readonly ok: true; readonly value: CompanionRuntimeConfigInput }
  | { readonly ok: false; readonly code: "RUNTIME_CONFIG_INVALID" | "RUNTIME_CONFIG_CONFIRM_REQUIRED" };

/**
 * Strict body whitelist for POST /companion/tool-capabilities/runtime-config. The body is the
 * complete managed configuration: `{ enabled, attempt, context:{ inputWindowTokens,
 * outputReserveTokens, safetyMarginTokens, toolSchemaReserveTokens, stream, windowSource?,
 * counterId? }, confirm?: true }`. Any other key (actor/ownerId/approvedBy/toolLoop/…) or wrong
 * type is rejected before the config service is called. Saving with `enabled:true` requires the
 * literal `confirm:true`; any other `confirm` value is invalid. Numeric ranges, the reserve sum,
 * stream-requires-attempt, windowSource and the fixed counterId are validated afterwards by the
 * same strict `parseCompanionV2ConfigText` used to load the file.
 */
export function parseCompanionRuntimeConfigBody(body: unknown): CompanionRuntimeConfigBodyParse {
  if (!isPlainRecord(body)) return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  for (const key of Object.keys(body)) {
    if (!RUNTIME_CONFIG_ROOT_KEYS.has(key)) return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  }
  if (typeof body.enabled !== "boolean" || typeof body.attempt !== "boolean") {
    return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  }
  if (body.confirm !== undefined && body.confirm !== true) {
    return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  }
  if (!isPlainRecord(body.context)) return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  const context = body.context;
  for (const key of Object.keys(context)) {
    if (!RUNTIME_CONFIG_CONTEXT_KEYS.has(key)) return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  }
  for (const key of [
    "inputWindowTokens",
    "outputReserveTokens",
    "safetyMarginTokens",
    "toolSchemaReserveTokens",
  ] as const) {
    if (typeof context[key] !== "number") return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  }
  if (typeof context.stream !== "boolean") return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  if (context.windowSource !== undefined && typeof context.windowSource !== "string") {
    return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  }
  if (context.counterId !== undefined && typeof context.counterId !== "string") {
    return { ok: false, code: "RUNTIME_CONFIG_INVALID" };
  }
  if (body.enabled === true && body.confirm !== true) {
    return { ok: false, code: "RUNTIME_CONFIG_CONFIRM_REQUIRED" };
  }
  return {
    ok: true,
    value: {
      enabled: body.enabled,
      attempt: body.attempt,
      context: {
        inputWindowTokens: context.inputWindowTokens as number,
        outputReserveTokens: context.outputReserveTokens as number,
        safetyMarginTokens: context.safetyMarginTokens as number,
        toolSchemaReserveTokens: context.toolSchemaReserveTokens as number,
        stream: context.stream,
        ...(context.windowSource !== undefined ? { windowSource: context.windowSource } : {}),
        ...(context.counterId !== undefined ? { counterId: context.counterId } : {}),
      },
    },
  };
}

function sendRuntimeConfigFailure(ctx: RouteContext, code: string, message?: string): true {
  ctx.sendJson(companionRuntimeConfigErrorStatus(code), false, null, {
    code,
    message: message ?? companionRuntimeConfigMessage(code),
  });
  return true;
}

/**
 * Strict owner-confirmed read-only invocation body: exactly `{ capabilityId, scope, confirm:true }`.
 * Actor/owner/approval/policy/argument fields are never accepted and never reach the Gateway.
 */
function parseOwnerInvokeReadonlyBody(
  body: unknown,
): { readonly capabilityId: string; readonly scope: string } | null {
  if (!isPlainRecord(body)) return null;
  for (const key of Object.keys(body)) {
    if (!OWNER_INVOKE_KEYS.has(key)) return null;
  }
  if (body.confirm !== true) return null;
  const { capabilityId, scope } = body;
  if (typeof capabilityId !== "string" || !CAPABILITY_ID_RE.test(capabilityId)) return null;
  if (typeof scope !== "string" || !SCOPE_TOKEN.test(scope)) return null;
  return { capabilityId, scope };
}

function disabled(ctx: RouteContext): true {
  ctx.sendJson(404, false, null, {
    code: "COMPANION_CAPABILITY_DISABLED",
    message: companionCapabilityErrorMessage("COMPANION_CAPABILITY_DISABLED"),
  });
  return true;
}

interface ParsedPageQuery {
  readonly capabilityId?: string;
  readonly limit: number;
  readonly offset: number;
}

/**
 * Strict query parsing: only capabilityId / limit / offset, once each. limit must be an integer
 * in 1..50; offset >= 0; capabilityId must look like a canonical capability id. history requires
 * capabilityId, audit accepts it as an optional filter.
 */
function parsePageQuery(ctx: RouteContext, requireCapabilityId: boolean): ParsedPageQuery | null {
  let capabilityId: string | undefined;
  let limit: number = COMPANION_TOOL_CAPABILITIES_PAGE.defaultLimit;
  let offset = 0;
  for (const key of ctx.sp.keys()) {
    if (key !== "capabilityId" && key !== "limit" && key !== "offset") return null;
    const values = ctx.sp.getAll(key);
    if (values.length !== 1) return null;
    const raw = values[0] ?? "";
    if (key === "capabilityId") {
      if (!CAPABILITY_ID_RE.test(raw)) return null;
      capabilityId = raw;
      continue;
    }
    if (!NON_NEGATIVE_INTEGER.test(raw)) return null;
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) return null;
    if (key === "limit") {
      if (value < 1 || value > COMPANION_TOOL_CAPABILITIES_PAGE.maxLimit) return null;
      limit = value;
    } else {
      offset = value;
    }
  }
  if (requireCapabilityId && capabilityId === undefined) return null;
  return { ...(capabilityId !== undefined ? { capabilityId } : {}), limit, offset };
}

export async function tryHandleCompanionToolCapabilitiesRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, res, deps } = ctx;
  if (subpath !== ROUTE_PREFIX && !subpath.startsWith(`${ROUTE_PREFIX}/`)) return false;
  if (!ctx.requireOwner()) return true;

  const grantRequestRoute = matchGrantRequestPath(subpath);
  if (grantRequestRoute) {
    const grantRequestService = deps.companionCapabilityGrantRequestService;
    if (!grantRequestService) return disabled(ctx);
    try {
      if (grantRequestRoute.kind === "list" && method !== "GET") return false;
      if (grantRequestRoute.kind === "detail" && method !== "GET") return false;
      return await handleGrantRequestRoute(ctx, grantRequestService, grantRequestRoute);
    } catch {
      if (!res.destroyed) {
        ctx.sendJson(500, false, null, {
          code: "GRANT_REQUEST_STORAGE_FAILED",
          message: grantRequestMessage("GRANT_REQUEST_STORAGE_FAILED"),
        });
      }
      return true;
    }
  }

  if (subpath === TOOL_LOOP_CONFIG_PATH) {
    const toolLoopConfigService: CompanionToolLoopConfigService | undefined =
      deps.companionToolLoopConfigService;
    if (!toolLoopConfigService) return disabled(ctx);
    try {
      if (method === "GET") {
        if (res.destroyed) return true;
        ctx.sendJson(200, true, toolLoopConfigService.snapshot(), null);
        return true;
      }
      if (method !== "POST") return false;
      const parsed = await ctx.readJsonBodyOrReply(MAX_TOOL_LOOP_CONFIG_BODY_BYTES);
      if (!parsed) return true;
      const input = parseCompanionToolLoopConfigBody(parsed.body);
      if (!input.ok) return sendToolLoopConfigFailure(ctx, input.code);
      const result = toolLoopConfigService.setEnabled(input.enabled);
      if (!result.ok) return sendToolLoopConfigFailure(ctx, result.code);
      ctx.sendJson(200, true, result.data, null);
      return true;
    } catch {
      if (!res.destroyed) return sendToolLoopConfigFailure(ctx, "TOOL_LOOP_CONFIG_WRITE_FAILED");
      return true;
    }
  }

  if (subpath === RUNTIME_CONFIG_PATH) {
    const runtimeConfigService: CompanionRuntimeConfigService | undefined =
      deps.companionRuntimeConfigService;
    if (!runtimeConfigService) return disabled(ctx);
    try {
      if (method === "GET") {
        if (res.destroyed) return true;
        ctx.sendJson(200, true, runtimeConfigService.snapshot(), null);
        return true;
      }
      if (method !== "POST") return false;
      const parsed = await ctx.readJsonBodyOrReply(MAX_RUNTIME_CONFIG_BODY_BYTES);
      if (!parsed) return true;
      const input = parseCompanionRuntimeConfigBody(parsed.body);
      if (!input.ok) return sendRuntimeConfigFailure(ctx, input.code);
      const result = runtimeConfigService.save(input.value);
      if (!result.ok) return sendRuntimeConfigFailure(ctx, result.code, result.message);
      ctx.sendJson(200, true, result.data, null);
      return true;
    } catch {
      if (!res.destroyed) return sendRuntimeConfigFailure(ctx, "RUNTIME_CONFIG_WRITE_FAILED");
      return true;
    }
  }

  const service: CompanionToolCapabilitiesService | undefined = deps.companionToolCapabilitiesService;
  if (!service) {
    return disabled(ctx);
  }

  try {
    if (method === "GET") {
      if (res.destroyed) return true;
      if (subpath === ROUTE_PREFIX) return sendResult(ctx, service.snapshot());
      if (subpath === `${ROUTE_PREFIX}/history`) {
        const query = parsePageQuery(ctx, true);
        if (!query) return invalid(ctx);
        const page: CompanionCapabilityPageOptions = { limit: query.limit, offset: query.offset };
        return sendResult(ctx, service.history(query.capabilityId!, page));
      }
      if (subpath === `${ROUTE_PREFIX}/audit`) {
        const query = parsePageQuery(ctx, false);
        if (!query) return invalid(ctx);
        return sendResult(ctx, service.audit({
          ...(query.capabilityId !== undefined ? { capabilityId: query.capabilityId } : {}),
          limit: query.limit,
          offset: query.offset,
        }));
      }
      return false;
    }
    if (method !== "POST") return false;
    if (subpath === OWNER_CONFIGURE_PATH) {
      const parsed = await ctx.readJsonBodyOrReply(MAX_CAPABILITY_BODY_BYTES);
      if (!parsed) return true;
      return sendResult(ctx, service.configure(parsed.body));
    }
    if (subpath === OWNER_INVOKE_READONLY_PATH) {
      const gateway = deps.companionCapabilityGateway;
      if (!gateway) return disabled(ctx);
      const parsed = await ctx.readJsonBodyOrReply(MAX_CAPABILITY_BODY_BYTES);
      if (!parsed) return true;
      const invoke = parseOwnerInvokeReadonlyBody(parsed.body);
      if (!invoke) return invalid(ctx);
      // `confirm:true` from the authenticated owner request is mapped to fixed gateway evidence.
      // The body's `confirm` is never forwarded as a gateway option object, and the gateway is
      // never called in automatic mode as a fallback.
      const result = await gateway.executeOwnerConfirmed(invoke.capabilityId, {
        scope: invoke.scope,
        ownerConfirmed: true,
      });
      return sendResult(ctx, result);
    }
    return false;
  } catch {
    if (!res.destroyed) {
      ctx.sendJson(500, false, null, {
        code: "COMPANION_CAPABILITY_ERROR",
        message: companionCapabilityErrorMessage("COMPANION_CAPABILITY_ERROR"),
      });
    }
    return true;
  }
}
