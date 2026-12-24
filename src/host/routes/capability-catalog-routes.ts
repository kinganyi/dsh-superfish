import { randomUUID } from "node:crypto";
import {
  CAPABILITY_SOURCES, CapabilityInputError, evaluatePolicy, isCapabilityId, isCapabilityPattern,
  isPolicyEffect, isRecord, isScopeList, isText, sha256Json, type CatalogFilter,
} from "../../domain/capabilities/index.ts";
import type { AuthoredRule, CapabilityCatalogStore } from "../../storage/capability-catalog-store.ts";

export const CAPABILITY_CATALOG_PREFIX = "/superfish/api/v3/capabilities";
export interface CapabilityRouteRequest { method: string; path: string; body?: unknown; isOwner: boolean }
export interface CapabilityRouteResult {
  status: number;
  body: {
    ok: boolean;
    data: unknown;
    error: { code: string; message: string } | null;
    meta: { ts: string; durationMs: number };
  };
}

function integerQuery(query: URLSearchParams, key: string, fallback: number): number {
  const text = query.get(key);
  if (text === null) return fallback;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new CapabilityInputError();
  return Number(text);
}

function listFilter(query: URLSearchParams): CatalogFilter {
  const filter: CatalogFilter = { limit: integerQuery(query, "limit", 100) };
  const source = query.get("source");
  const risk = query.get("riskLevel");
  const enabled = query.get("enabled");
  if (source !== null) {
    filter.source = CAPABILITY_SOURCES.find((value) => source === value);
    if (!filter.source) throw new CapabilityInputError();
  }
  if (risk !== null) {
    if (risk !== "L0" && risk !== "L1" && risk !== "L2") throw new CapabilityInputError();
    filter.riskLevel = risk;
  }
  if (enabled !== null) {
    if (!["0", "1", "false", "true"].includes(enabled)) throw new CapabilityInputError();
    filter.enabled = enabled === "1" || enabled === "true";
  }
  return filter;
}

function readRule(body: Record<string, unknown>): AuthoredRule {
  const { ruleId = randomUUID(), capabilityPattern, effect, priority = 100, scopeFilter = [], requireTicket = false,
    actor, enabled = true, onBehalfOf = body.on_behalf_of, recordedBy = body.recorded_by,
    delegationRef = body.delegation_ref } = body;
  if (!isText(ruleId) || !isCapabilityPattern(capabilityPattern) || !isPolicyEffect(effect)
    || typeof priority !== "number" || !Number.isSafeInteger(priority) || !isScopeList(scopeFilter)
    || typeof requireTicket !== "boolean" || typeof enabled !== "boolean"
    || !isText(actor) || !isText(onBehalfOf) || !isText(recordedBy) || !isText(delegationRef)) {
    throw new CapabilityInputError();
  }
  return { ruleId, capabilityPattern, effect, priority, scopeFilter, requireTicket, enabled,
    actor, onBehalfOf, recordedBy, delegationRef };
}

/** isOwner comes from the host authentication boundary, never from request JSON. */
export function createCapabilityCatalogRouter({ store }: { store: CapabilityCatalogStore }) {
  return (req: CapabilityRouteRequest): CapabilityRouteResult => {
    const started = Date.now();
    const now = new Date(started).toISOString();
    const reply = (status: number, data: unknown, error: CapabilityRouteResult["body"]["error"] = null) => ({
      status, body: { ok: error === null, data, error, meta: { ts: now, durationMs: Math.max(0, Date.now() - started) } },
    });
    const fail = (status: number, code: string, message: string) => reply(status, null, { code, message });
    const missing = () => fail(404, "NOT_FOUND", "没有找到对应的操作");
    try {
      const [pathname, search] = req.path.split("?", 2);
      if (pathname !== CAPABILITY_CATALOG_PREFIX && !pathname.startsWith(CAPABILITY_CATALOG_PREFIX + "/")) return missing();
      const route = pathname.slice(CAPABILITY_CATALOG_PREFIX.length).replace(/\/$/, "");
      const method = req.method.toUpperCase();
      if ((method !== "GET" || route === "/audit") && req.isOwner !== true) {
        return fail(403, "OWNER_REQUIRED", "需要宿主所有者授权后才能操作");
      }
      const query = new URLSearchParams(search);
      if (method === "GET") {
        if (route === "") return reply(200, store.list(listFilter(query)));
        if (route === "/rules") return reply(200, store.getRules());
        if (route === "/audit") {
          const decision = query.get("decision");
          if (decision !== null && !isPolicyEffect(decision)) throw new CapabilityInputError();
          const limit = Math.min(500, integerQuery(query, "limit", 100));
          const offset = integerQuery(query, "offset", (integerQuery(query, "page", 1) - 1) * limit);
          return reply(200, store.listAudit({ capabilityId: query.get("capabilityId") ?? undefined,
            decision: decision ?? undefined, limit, offset }));
        }
        return missing();
      }
      if (method !== "POST") return missing();
      const body = isRecord(req.body) ? req.body : {};
      switch (route) {
        case "/sync": {
          const list = Array.isArray(req.body) ? req.body : body.capabilities ?? body.list;
          // Missing/ill-shaped snapshots must never turn into an accidental full deactivation.
          if (!Array.isArray(list)) throw new CapabilityInputError();
          return reply(200, store.syncDiscovered(list, now));
        }
        case "/rules": {
          const rule = readRule(body);
          if (!store.addRule(rule, now)) return fail(409, "RULE_EXISTS", "规则编号已存在");
          return reply(200, { ruleId: rule.ruleId });
        }
        case "/rules/disable": {
          if (!isText(body.ruleId)) throw new CapabilityInputError();
          if (!store.disableRule(body.ruleId, now)) return fail(404, "RULE_NOT_ACTIVE", "规则不存在或已停用");
          return reply(200, { ruleId: body.ruleId, enabled: false });
        }
        case "/evaluate": {
          const { capabilityId, actorBotId, scopes = [], args = {} } = body;
          if (!isCapabilityId(capabilityId) || !isText(actorBotId) || !isScopeList(scopes) || !isRecord(args)) {
            throw new CapabilityInputError();
          }
          // Preview has no verifier and consumes nothing. Client rules, grants and proofs never become authoritative.
          return reply(200, evaluatePolicy({
            capability: store.get(capabilityId), actorBotId, scopes, argsSha256: sha256Json(args),
            rules: store.getRules(), ticketId: isText(body.ticketId) ? body.ticketId : undefined, nowMs: started,
          }));
        }
        default: return missing();
      }
    } catch (error) {
      if (error instanceof CapabilityInputError) return fail(400, "INVALID_INPUT", "请检查能力、规则或查询条件");
      return fail(500, "CAPABILITY_CATALOG_UNAVAILABLE", "暂时无法处理能力请求，请稍后再试");
    }
  };
}
