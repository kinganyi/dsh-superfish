import { randomUUID } from "node:crypto";
import { canonicalJson } from "../domain/events-hashchain.ts";
import {
  CapabilityInputError, isCapabilityPattern, isPolicyEffect, isScopeList, isText, normalizeCapability, sha256Json,
  type CapabilityAuditEntry, type CapabilityDescriptor, type CatalogFilter, type CatalogSyncResult,
  type PolicyEffect, type PolicyRule,
} from "../domain/capabilities/index.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export interface CatalogEntry extends CapabilityDescriptor {
  contentHash: string;
  firstSeenAt: string;
  lastSeenAt: string;
  updatedAt: string;
}
export type AuthoredRule = PolicyRule & Required<Pick<PolicyRule, "actor" | "onBehalfOf" | "recordedBy" | "delegationRef">>;
export interface AuditFilter { capabilityId?: string; decision?: PolicyEffect; limit?: number; offset?: number }

function readEntry(row: Record<string, unknown>): CatalogEntry {
  const descriptor = normalizeCapability({
    id: row.capability_id, source: row.source, title: row.title, description: row.description,
    riskLevel: row.risk_level, sideEffect: row.side_effect, defaultPolicy: row.default_policy,
    inputSchema: row.input_schema_json == null ? undefined : JSON.parse(String(row.input_schema_json)),
    requiredScopes: JSON.parse(String(row.required_scopes_json)), enabled: row.enabled === 1,
  });
  return {
    ...descriptor, contentHash: String(row.content_hash), firstSeenAt: String(row.first_seen_at),
    lastSeenAt: String(row.last_seen_at), updatedAt: String(row.updated_at),
  };
}

function pageLimit(limit = 100): number {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new CapabilityInputError();
  return Math.min(500, limit);
}

function checkRule(rule: AuthoredRule): AuthoredRule {
  if (!isText(rule.ruleId) || !isCapabilityPattern(rule.capabilityPattern) || !isPolicyEffect(rule.effect)
    || !Number.isSafeInteger(rule.priority) || typeof rule.enabled !== "boolean"
    || (rule.scopeFilter !== undefined && !isScopeList(rule.scopeFilter))
    || (rule.requireTicket !== undefined && typeof rule.requireTicket !== "boolean")
    || ![rule.actor, rule.onBehalfOf, rule.recordedBy, rule.delegationRef].every(isText)) {
    throw new CapabilityInputError();
  }
  return rule;
}

export class CapabilityCatalogStore {
  constructor(private readonly db: SqlDatabase) {}

  /** Input is a complete builtin/MCP discovery snapshot, never a partial page. */
  syncDiscovered(list: readonly CapabilityDescriptor[], nowIso: string): CatalogSyncResult {
    const ids = new Set<string>();
    const entries = list.map((raw) => {
      const cap = normalizeCapability(raw);
      if (ids.has(cap.id)) throw new CapabilityInputError();
      ids.add(cap.id);
      return {
        cap, hash: sha256Json(cap), schema: cap.inputSchema === undefined ? null : canonicalJson(cap.inputSchema),
        scopes: canonicalJson(cap.requiredScopes),
      };
    });
    const presentIds = JSON.stringify([...ids]);
    const find = this.db.prepare("SELECT source, content_hash FROM sf_capability_catalog WHERE capability_id = ?");
    const insert = this.db.prepare(`INSERT INTO sf_capability_catalog
      (capability_id,source,title,description,risk_level,side_effect,input_schema_json,default_policy,
       required_scopes_json,enabled,content_hash,first_seen_at,last_seen_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    // enabled and default_policy are operator-owned after registration, even across rediscovery.
    const update = this.db.prepare(`UPDATE sf_capability_catalog SET title=?, description=?, risk_level=?,
      side_effect=?, input_schema_json=?, required_scopes_json=?, content_hash=?, last_seen_at=?, updated_at=?
      WHERE capability_id=?`);
    const touch = this.db.prepare("UPDATE sf_capability_catalog SET last_seen_at=? WHERE capability_id=?");
    const disable = this.db.prepare(`UPDATE sf_capability_catalog SET enabled=0, updated_at=?
      WHERE source IN ('builtin_tool','mcp') AND enabled=1 AND capability_id NOT IN (SELECT value FROM json_each(?))`);
    return inImmediateTx(this.db, () => {
      const counts = { added: 0, updated: 0, unchanged: 0, disabled: 0 };
      for (const { cap, hash, schema, scopes } of entries) {
        const old = find.get(cap.id);
        if (!old) {
          insert.run(cap.id, cap.source, cap.title, cap.description, cap.riskLevel, cap.sideEffect, schema,
            cap.defaultPolicy, scopes, Number(cap.enabled), hash, nowIso, nowIso, nowIso);
          counts.added++;
        } else if (old.source !== cap.source) {
          // Never transfer a previous provider's operator settings to another provider.
          throw new CapabilityInputError();
        } else if (old.content_hash === hash) {
          touch.run(nowIso, cap.id);
          counts.unchanged++;
        } else {
          update.run(cap.title, cap.description, cap.riskLevel, cap.sideEffect, schema, scopes, hash, nowIso, nowIso, cap.id);
          this.insertAudit({
            auditId: randomUUID(), phase: "catalog_drift", capabilityId: cap.id, executed: false,
            reasonCode: "CATALOG_DEFINITION_CHANGED", recordedBy: "capability_catalog_sync",
            delegationRef: `catalog:${String(old.content_hash)}:${hash}`, createdAt: nowIso,
          });
          counts.updated++;
        }
      }
      counts.disabled = Number(disable.run(nowIso, presentIds).changes);
      return counts;
    });
  }

  get(id: string): CatalogEntry | undefined {
    const row = this.db.prepare("SELECT * FROM sf_capability_catalog WHERE capability_id=?").get(id);
    return row ? readEntry(row) : undefined;
  }

  list(filter: CatalogFilter = {}): CatalogEntry[] {
    const enabled = filter.enabled === undefined ? null : Number(filter.enabled);
    return this.db.prepare(`SELECT * FROM sf_capability_catalog
      WHERE source=coalesce(?,source) AND risk_level=coalesce(?,risk_level) AND enabled=coalesce(?,enabled)
      ORDER BY capability_id LIMIT ?`).all(filter.source ?? null, filter.riskLevel ?? null, enabled, pageLimit(filter.limit))
      .map(readEntry);
  }

  getRules(): AuthoredRule[] {
    return this.db.prepare(`SELECT * FROM sf_capability_policy_rules WHERE enabled=1 ORDER BY priority DESC,rule_id`)
      .all().map((row) => checkRule({
        ruleId: String(row.rule_id), capabilityPattern: String(row.capability_pattern), effect: row.effect as PolicyEffect,
        scopeFilter: JSON.parse(String(row.scope_filter_json)), requireTicket: row.require_ticket === 1,
        priority: Number(row.priority), enabled: true, actor: String(row.actor), onBehalfOf: String(row.on_behalf_of),
        recordedBy: String(row.recorded_by), delegationRef: String(row.delegation_ref),
      }));
  }

  addRule(rule: AuthoredRule, nowIso: string): boolean {
    checkRule(rule);
    const write = this.db.prepare(`INSERT INTO sf_capability_policy_rules
      (rule_id,capability_pattern,effect,scope_filter_json,require_ticket,priority,enabled,
       actor,on_behalf_of,recorded_by,delegation_ref,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rule_id) DO NOTHING`)
      .run(rule.ruleId, rule.capabilityPattern, rule.effect, JSON.stringify(rule.scopeFilter ?? []),
        Number(rule.requireTicket ?? false), rule.priority, Number(rule.enabled), rule.actor, rule.onBehalfOf,
        rule.recordedBy, rule.delegationRef, nowIso, nowIso);
    return Number(write.changes) === 1;
  }

  disableRule(ruleId: string, nowIso: string): boolean {
    const write = this.db.prepare("UPDATE sf_capability_policy_rules SET enabled=0,updated_at=? WHERE rule_id=? AND enabled=1")
      .run(nowIso, ruleId);
    return Number(write.changes) === 1;
  }

  insertAudit(entry: CapabilityAuditEntry): void {
    // An outer transaction could still roll back an intent after a handler has run.
    if (entry.phase === "intent" && this.db.isTransaction) throw new Error("AUDIT_NOT_DURABLE");
    const write = this.db.prepare(`INSERT INTO sf_capability_decision_audit
      (audit_id,phase,capability_id,actor_bot_id,on_behalf_of,session_uid,decision,reason_code,matched_rule_id,
       ticket_id,args_sha256,arg_keys_json,executed,exec_ok,duration_ms,recorded_by,delegation_ref,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(entry.auditId, entry.phase, entry.capabilityId, entry.actorBotId ?? null, entry.onBehalfOf ?? null,
        entry.sessionUid ?? null, entry.decision ?? null, entry.reasonCode, entry.matchedRuleId ?? null,
        entry.ticketId ?? null, entry.argsSha256 ?? null, entry.argKeys ? JSON.stringify(entry.argKeys.slice(0, 20)) : null,
        Number(entry.executed), entry.execOk === undefined ? null : Number(entry.execOk), entry.durationMs ?? null,
        entry.recordedBy, entry.delegationRef, entry.createdAt);
    if (Number(write.changes) !== 1) throw new Error("AUDIT_NOT_WRITTEN");
  }

  listAudit(filter: AuditFilter = {}): Record<string, unknown>[] {
    const offset = filter.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new CapabilityInputError();
    const clauses: string[] = [];
    const values: string[] = [];
    if (filter.capabilityId !== undefined) { clauses.push("capability_id=?"); values.push(filter.capabilityId); }
    if (filter.decision !== undefined) { clauses.push("decision=?"); values.push(filter.decision); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db.prepare(`SELECT * FROM sf_capability_decision_audit ${where}
      ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?`).all(...values, pageLimit(filter.limit), offset);
  }
}
