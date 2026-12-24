/**
 * K9 · 运行设备与模型自动探测、一键帮配的 HTTP 路由。
 *
 * `isOwner` 由宿主认证边界传入（来自已验证的 owner 标记），绝不从请求体读取。
 * 查询与「纯预演」（assist/recommend，只写 proposed 草案，不改任何实际配置）放行；
 * 其余写操作（探测、apply、dismiss）非 isOwner 一律 403。
 */
import {
  COMMON_RUNTIME_ERROR_CODES,
  RUNTIME_ERROR_MESSAGES,
  RuntimeCatalogError,
  describeRuntimeError,
  type RuntimeCatalogService,
} from "../../app/runtime-detect/runtime-catalog-service.ts";
import type { ApplyPort, PartnerAssistService, RecommendPlanInput } from "../../app/runtime-detect/partner-assist-service.ts";

export const RUNTIME_DETECT_PREFIX = "/superfish/api/v3/runtime";

export interface RuntimeDetectRouteRequest {
  method: string;
  path: string;
  body?: unknown;
  isOwner: boolean;
}

export interface RuntimeDetectRouteResult {
  status: number;
  body: {
    ok: boolean;
    data: unknown;
    error: { code: string; message: string } | null;
    meta: { ts: string; durationMs: number };
  };
}

export interface RuntimeDetectRouterDeps {
  catalog: RuntimeCatalogService;
  assist: PartnerAssistService;
  applyPort?: ApplyPort;
}

const ROUTE_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  ROUTE_NOT_FOUND: "没有找到对应的操作",
  OWNER_REQUIRED: "需要所有者授权后才能操作",
  INVALID_INPUT: "填写的内容不对，请检查后再试",
  INVALID_JSON: "请求内容格式不正确",
  PROBE_RUN_NOT_FOUND: "没有找到这次检查记录",
  PLAN_NOT_FOUND: "没有找到这个方案",
  INTERNAL_ERROR: "暂时无法处理，请稍后再试",
});

function errorMessageFor(code: string): string {
  if (Object.hasOwn(RUNTIME_ERROR_MESSAGES, code)) return RUNTIME_ERROR_MESSAGES[code] ?? describeRuntimeError(code);
  return ROUTE_ERROR_MESSAGES[code] ?? describeRuntimeError("UNKNOWN_ERROR");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readLimit(query: URLSearchParams, fallback: number): number | null {
  const raw = query.get("limit");
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) return null;
  return Math.min(500, Number(raw));
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function createRuntimeDetectRouter(deps: RuntimeDetectRouterDeps) {
  return async (req: RuntimeDetectRouteRequest): Promise<RuntimeDetectRouteResult> => {
    const started = Date.now();
    const ts = new Date(started).toISOString();
    const respond = (
      status: number,
      data: unknown,
      error: { code: string; message: string } | null = null,
    ): RuntimeDetectRouteResult => ({
      status,
      body: { ok: error === null, data, error, meta: { ts, durationMs: Math.max(0, Date.now() - started) } },
    });
    const fail = (status: number, code: string): RuntimeDetectRouteResult =>
      respond(status, null, { code, message: errorMessageFor(code) });

    try {
      const qIndex = req.path.indexOf("?");
      const rawPath = qIndex < 0 ? req.path : req.path.slice(0, qIndex);
      const pathname = rawPath.replace(/\/+$/, "");
      if (pathname !== RUNTIME_DETECT_PREFIX && !pathname.startsWith(`${RUNTIME_DETECT_PREFIX}/`)) {
        return fail(404, "ROUTE_NOT_FOUND");
      }
      const query = new URLSearchParams(qIndex < 0 ? "" : req.path.slice(qIndex + 1));
      const tail = pathname === RUNTIME_DETECT_PREFIX ? "" : pathname.slice(RUNTIME_DETECT_PREFIX.length + 1);
      let parts: string[];
      try {
        parts = tail === "" ? [] : tail.split("/").map((part) => decodeURIComponent(part));
      } catch {
        return fail(400, "INVALID_INPUT");
      }
      const method = (req.method || "GET").toUpperCase();
      const isPublicPreview = method === "POST" && parts.length === 2 && parts[0] === "assist" && parts[1] === "recommend";
      if (method !== "GET" && method !== "HEAD" && !isPublicPreview && req.isOwner !== true) {
        return fail(403, "OWNER_REQUIRED");
      }

      if (method === "GET" || method === "HEAD") {
        if (parts.length === 0) {
          const nodes = deps.catalog.listNodes();
          const models = deps.catalog.listModels();
          return respond(200, {
            nodeCount: nodes.length,
            modelCount: models.length,
            onlineNodeCount: nodes.filter((node) => node.status === "online").length,
            enabledModelCount: models.filter((model) => model.enabled).length,
          });
        }
        if (parts.length === 1 && parts[0] === "nodes") return respond(200, { nodes: deps.catalog.listNodes() });
        if (parts.length === 1 && parts[0] === "models") {
          const nodeId = query.get("nodeId") ?? undefined;
          const enabled = query.get("enabled");
          const enabledOnly = enabled === "1" || enabled === "true";
          return respond(200, { models: deps.catalog.listModels({ nodeId, enabledOnly }) });
        }
        if (parts.length === 1 && parts[0] === "probe-runs") {
          const limit = readLimit(query, 20);
          if (limit === null) return fail(400, "INVALID_INPUT");
          return respond(200, { runs: deps.catalog.listProbeRuns(limit) });
        }
        if (parts.length === 2 && parts[0] === "probe-runs") {
          const run = deps.catalog.getProbeRun(parts[1] ?? "");
          return run ? respond(200, run) : fail(404, "PROBE_RUN_NOT_FOUND");
        }
        if (parts.length === 1 && parts[0] === "error-codes") {
          return respond(200, {
            codes: Object.entries(RUNTIME_ERROR_MESSAGES).map(([code, message]) => ({ code, message })),
            common: [...COMMON_RUNTIME_ERROR_CODES],
          });
        }
        if (parts.length === 2 && parts[0] === "assist" && parts[1] === "plans") {
          const limit = readLimit(query, 100);
          if (limit === null) return fail(400, "INVALID_INPUT");
          return respond(200, { plans: deps.assist.listPlans(limit) });
        }
        if (parts.length === 3 && parts[0] === "assist" && parts[1] === "plans") {
          const plan = deps.assist.getPlan(parts[2] ?? "");
          return plan ? respond(200, plan) : fail(404, "PLAN_NOT_FOUND");
        }
        return fail(404, "ROUTE_NOT_FOUND");
      }

      if (method !== "POST") return fail(404, "ROUTE_NOT_FOUND");
      const rawBody = req.body === undefined ? {} : req.body;

      if (parts.length === 1 && parts[0] === "probe") {
        const body = isRecord(rawBody) ? rawBody : {};
        const scope = body.scope === undefined ? "all" : body.scope;
        const actor = optionalString(body.actor) ?? "runtime-detect";
        if (scope === "all") return respond(200, await deps.catalog.probeAll(actor));
        if (scope === "single_node") {
          const nodeId = optionalString(body.nodeId);
          if (!nodeId) return fail(400, "INVALID_INPUT");
          return respond(200, await deps.catalog.probeSingleNode(nodeId, actor));
        }
        if (scope === "single_model") {
          const nodeId = optionalString(body.nodeId);
          const modelKey = optionalString(body.modelKey);
          if (!nodeId || !modelKey) return fail(400, "INVALID_INPUT");
          return respond(200, await deps.catalog.probeSingleModel(nodeId, modelKey, actor));
        }
        return fail(400, "INVALID_INPUT");
      }

      if (parts.length === 2 && parts[0] === "assist" && parts[1] === "recommend") {
        if (!isRecord(rawBody)) return fail(400, "INVALID_INPUT");
        const input: RecommendPlanInput = {
          goal: rawBody.goal as RecommendPlanInput["goal"],
          preferredModelKey: optionalString(rawBody.preferredModelKey),
          targetBotId: optionalString(rawBody.targetBotId),
          excludeNodeIds: Array.isArray(rawBody.excludeNodeIds) ? rawBody.excludeNodeIds as string[] : undefined,
          idempotencyKey: optionalString(rawBody.idempotencyKey),
          actor: optionalString(rawBody.actor),
          onBehalfOf: optionalString(rawBody.onBehalfOf),
          delegationRef: optionalString(rawBody.delegationRef),
        };
        const result = deps.assist.recommendPlan(input);
        if (result.code === "INVALID_INPUT") return respond(400, result, { code: "INVALID_INPUT", message: result.messageZh });
        return respond(200, result);
      }

      if (parts.length === 4 && parts[0] === "assist" && parts[1] === "plans" && parts[3] === "apply") {
        if (!deps.applyPort) return fail(500, "INTERNAL_ERROR");
        const result = await deps.assist.applyPlan(parts[2] ?? "", deps.applyPort);
        return respond(200, result);
      }

      if (parts.length === 4 && parts[0] === "assist" && parts[1] === "plans" && parts[3] === "dismiss") {
        const plan = deps.assist.dismissPlan(parts[2] ?? "");
        if (!plan) return fail(404, "PLAN_NOT_FOUND");
        return respond(200, { plan });
      }

      return fail(404, "ROUTE_NOT_FOUND");
    } catch (error) {
      if (error instanceof RuntimeCatalogError) {
        const status = error.code.endsWith("NOT_FOUND") ? 404 : error.code === "INVALID_INPUT" ? 400 : 409;
        return fail(status, error.code);
      }
      return fail(500, "INTERNAL_ERROR");
    }
  };
}
