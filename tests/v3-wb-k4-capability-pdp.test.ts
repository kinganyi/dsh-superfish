import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CapabilityApprovalRequiredError, CapabilityDeniedError, classifyRisk, evaluatePolicy, PolicyEnforcementPoint,
  SIDE_EFFECT_DEFAULT_POLICY, type CapabilityDescriptor, type CapabilityRequest, type PolicyInput, type PolicyRule,
} from "../src/domain/capabilities/index.ts";
import { CapabilityCatalogStore } from "../src/storage/capability-catalog-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { inImmediateTx, openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { CAPABILITY_CATALOG_PREFIX, createCapabilityCatalogRouter } from "../src/host/routes/capability-catalog-routes.ts";

const time = "2026-12-24T22:00:00.000Z";
const later = "2026-12-24T23:00:00.000Z";
// Before promotion exercise the handoff files; after promotion exercise the exact same named control migrations.
const definitions = ["0062_v77_capability_catalog.sql.draft", "0063_v78_capability_policy_audit.sql.draft"]
  .map((name) => {
    const promoted = loadMigrations("control").find((entry) => `${entry.name}.draft` === name);
    return { promoted: !!promoted, sql: promoted?.sql ?? readFileSync(new URL(`../migration-handoff/wb-k4/${name}`, import.meta.url), "utf8") };
  });
function applyDrafts(db: SqlDatabase, fullControlInstalled = false) {
  db.exec("PRAGMA foreign_keys=ON");
  for (const { sql, promoted } of definitions) {
    if (!fullControlInstalled || !promoted) inImmediateTx(db, () => db.exec(sql));
  }
}
const root = "mcp.github";
const id = `${root}.create_issue`;
const base: CapabilityDescriptor = {
  id, source: "mcp", title: "草稿", description: "本地草稿", sideEffect: "local_reversible", riskLevel: "L1",
  requiredScopes: ["project:p"], defaultPolicy: "deny", enabled: true,
};
const remote: CapabilityDescriptor = {
  ...base, title: "发布", sideEffect: "external_irreversible", riskLevel: "L2", defaultPolicy: "require_approval",
};
const write = { ...base, defaultPolicy: "allow" } as const;
const authorship = { actor: "admin", onBehalfOf: "human:h", recordedBy: "test", delegationRef: "test:policy" };
const rule: PolicyRule = { ruleId: "permit", capabilityPattern: `${root}.*`, priority: 100, effect: "allow", enabled: true };
const deny: PolicyRule = { ...rule, ruleId: "block", effect: "deny" };
const request: CapabilityRequest = {
  capabilityId: id, actorBotId: "bot:a", onBehalfOf: "human:h", delegationRef: "test:exec", sessionUid: "session:a",
  scopes: ["project:p"], args: { title: "example" },
};
const digest = (json: string) => createHash("sha256").update(json).digest("hex");
function decide(overrides: Partial<PolicyInput> = {}) {
  return evaluatePolicy({
    capability: base, actorBotId: request.actorBotId, scopes: request.scopes, argsSha256: digest("{}"),
    nowMs: 1000, rules: [], ...overrides,
  });
}

it("applies all official control migrations, then both drafts in an isolated database with intact indexes and references", () => {
  const parent = realpathSync(tmpdir());
  const sandbox = mkdtempSync(join(parent, "sf-k4-catalog-"));
  const db = openSqlite(join(sandbox, "control.sqlite"), { profile: "ephemeral" });
  try {
    const migrated = ensureMigrations(db, "control");
    expect(migrated.applied).toBe(loadMigrations("control").length);
    expect(migrated.applied).toBeGreaterThan(0);
    applyDrafts(db, true);
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    for (const table of ["sf_capability_catalog", "sf_capability_policy_rules", "sf_capability_decision_audit"]) {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?").get(table)?.name).toBe(table);
    }
    for (const key of ["capability", "decision"]) {
      const columns = db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(`idx_capability_audit_${key}_time`);
      expect(columns.map((r) => r.name)).toEqual([key === "capability" ? "capability_id" : key, "created_at"]);
    }
  } finally {
    db.close();
    if (dirname(realpathSync(sandbox)) !== parent || !basename(sandbox).startsWith("sf-k4-catalog-")) throw new Error("Unexpected test path");
    rmSync(sandbox, { recursive: true, force: true });
  }
});

describe("risk and pure policy decisions", () => {
  it("uses the side effect even when the name suggests a read and warns about inconsistent deletion claims", () => {
    for (const sideEffect of ["external_irreversible", "privileged"] as const) {
      expect(classifyRisk({ id: "mcp.service.read", sideEffect }).riskLevel).toBe("L2");
      expect(SIDE_EFFECT_DEFAULT_POLICY[sideEffect]).toBe("require_approval");
    }
    expect(classifyRisk({ id: "tool.list", sideEffect: "local_reversible" }).riskLevel).toBe("L1");
    expect(classifyRisk({ id: "tool.get", sideEffect: "none" }).riskLevel).toBe("L0");
    expect(classifyRisk({ id: "tool.delete", sideEffect: "none" }).reason).toContain("复核");
  });
  it("denies unknown and disabled capabilities before considering any rule", () => {
    for (const capability of [undefined, { ...base, enabled: false }]) {
      expect(decide({ capability, rules: [rule] })).toEqual({
        decision: "deny", reasonCode: "CAPABILITY_UNKNOWN_OR_DISABLED", evaluatedRulesCount: 0,
      });
    }
  });
  it("does not assume read access without an explicit policy", () => {
    const read = { ...base, sideEffect: "none", riskLevel: "L0" } as const;
    expect(decide({ capability: { ...read, defaultPolicy: undefined } as any }).decision).toBe("deny");
    expect(decide({ capability: { ...read, defaultPolicy: "allow" } }).decision).toBe("allow");
  });
  it("requires every hard scope even with a rule, grant and verified ticket", () => {
    expect(decide({ rules: [rule], scopes: ["project:other"], grants: [{ capabilityId: id }],
      ticketId: "t", ticketProof: { valid: true } })).toMatchObject({ decision: "deny", reasonCode: "REQUIRED_SCOPE_MISSING" });
  });
  it("gives deny precedence on a tie even against a more specific permit and a high grant", () => {
    expect(decide({ rules: [{ ...rule, capabilityPattern: id }, deny], grants: [{ capabilityId: id, priority: 999 }] }))
      .toMatchObject({ decision: "deny", reasonCode: "EXPLICIT_DENY_RULE", matchedRuleId: "block" });
  });
  it("allows a strictly higher priority permit; ignores disabled and out-of-scope rules", () => {
    expect(decide({ rules: [deny, { ...rule, priority: 101 }, { ...deny, priority: 102, enabled: false },
      { ...deny, priority: 103, scopeFilter: ["project:p", "extra"] }] })).toMatchObject({ decision: "allow", matchedRuleId: "permit" });
  });
  it("matches a prefix root and descendants only at a dot boundary", () => {
    for (const target of [root, id]) expect(decide({ capability: { ...base, id: target }, rules: [rule] }).decision).toBe("allow");
    expect(decide({ capability: { ...base, id: "mcp.githubevil.x" }, rules: [rule] }).decision).toBe("deny");
  });
  it("selects exact over longest prefix and chooses a ticket gate for identical patterns regardless of order", () => {
    const broad = { ...rule, capabilityPattern: "mcp.*", ruleId: "broad" };
    const exact = { ...rule, capabilityPattern: id, ruleId: "exact" };
    const ticket = { ...exact, ruleId: "ticket", requireTicket: true };
    expect(decide({ rules: [broad, rule] }).matchedRuleId).toBe("permit");
    expect(decide({ rules: [broad, exact, rule] }).matchedRuleId).toBe("exact");
    for (const rules of [[exact, ticket], [ticket, exact]]) {
      expect(decide({ rules })).toMatchObject({ decision: "require_approval", matchedRuleId: "ticket" });
    }
  });
  it("accepts only live bound grants and honors the winning priority", () => {
    const grant = { capabilityPattern: `${root}.*`, actorBotId: request.actorBotId, expiresAtMs: 1001 };
    expect(decide({ grants: [grant] })).toMatchObject({ decision: "allow", reasonCode: "GRANT_MATCHED" });
    expect(decide({ grants: [grant], nowMs: 1001 }).decision).toBe("deny");
    expect(decide({ grants: [{ ...grant, actorBotId: "other" }] }).decision).toBe("deny");
    const gated = { ...rule, requireTicket: true };
    expect(decide({ grants: [grant], rules: [gated] }).decision).toBe("require_approval");
    expect(decide({ grants: [{ ...grant, priority: 101 }], rules: [gated] }).reasonCode).toBe("GRANT_MATCHED");
  });
  it("requires verified proof for external actions despite allow, a claimed confirmation or understated risk", () => {
    const claim = { capability: remote, rules: [rule], humanConfirmed: true } as any;
    expect(decide(claim)).toMatchObject({ decision: "require_approval", reasonCode: "L2_HUMAN_APPROVAL_REQUIRED" });
    expect(decide({ ...claim, capability: { ...remote, riskLevel: "L0" }, ticketId: "unverified" }))
      .toMatchObject({ decision: "require_approval", reasonCode: "TICKET_INVALID_OR_MISMATCH" });
    expect(decide({ ...claim, ticketProof: { valid: true } }).decision).toBe("require_approval");
    expect(decide({ ...claim, ticketProof: { valid: true }, ticketId: "t" })).toMatchObject({
      decision: "allow", reasonCode: "APPROVED_BY_VERIFIED_TICKET",
    });
  });
  it("does not promote a verified ticket into an independent permission", () => {
    const approved = { ticketId: "t", ticketProof: { valid: true } };
    expect(decide({ ...approved, capability: { ...remote, defaultPolicy: "deny" } }).decision).toBe("deny");
    expect(decide({ ...approved, capability: remote, rules: [deny] }).decision).toBe("deny");
    expect(decide({ ...approved, rules: [{ ...rule, effect: "require_approval" }] }).decision).toBe("allow");
    expect(decide({ ...approved, rules: [{ ...rule, requireTicket: true }] }).decision).toBe("allow");
  });
});

describe("SQLite catalog, enforcement and owner routes", () => {
  let db: SqlDatabase;
  let store: CapabilityCatalogStore;
  let router: ReturnType<typeof createCapabilityCatalogRouter>;
  beforeEach(() => {
    db = openSqlite(":memory:");
    applyDrafts(db);
    store = new CapabilityCatalogStore(db);
    router = createCapabilityCatalogRouter({ store });
  });
  afterEach(() => db.close());
  const route = (method: string, suffix: string, body?: unknown, isOwner = true) =>
    router({ method, path: CAPABILITY_CATALOG_PREFIX + suffix, body, isOwner });
  const records = () => db.prepare("SELECT * FROM sf_capability_decision_audit ORDER BY rowid").all();
  const pep = () => new PolicyEnforcementPoint({ store, verifyTicket: () => ({ valid: false }) });

  it("normalizes schema keys recursively for an idempotent sync and only touches last_seen_at", () => {
    const first = { ...base, inputSchema: { props: { z: true, a: [1, 2] }, type: "object" } };
    expect(store.syncDiscovered([first], time)).toEqual({ added: 1, updated: 0, unchanged: 0, disabled: 0 });
    const hash = store.get(id)?.contentHash;
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(store.syncDiscovered([{ ...base, inputSchema: { type: "object", props: { a: [1, 2], z: true } } }], later))
      .toEqual({ added: 0, updated: 0, unchanged: 1, disabled: 0 });
    expect(store.get(id)).toMatchObject({ contentHash: hash, firstSeenAt: time, lastSeenAt: later, updatedAt: time });
    expect(records()).toEqual([]);
  });
  it("retires only absent MCP and builtin entries without deleting history or re-enabling them on return", () => {
    const builtin = { ...base, id: "tool.read", source: "builtin_tool" } as const;
    const local = { ...base, id: "sf.state", source: "superfish_action" } as const;
    store.syncDiscovered([base, builtin, local], time);
    expect(store.syncDiscovered([], later).disabled).toBe(2);
    expect(store.syncDiscovered([], later).disabled).toBe(0);
    expect(store.list({ enabled: false }).map((v) => v.id)).toEqual([id, builtin.id]);
    expect(store.get(local.id)?.enabled).toBe(true);
    store.syncDiscovered([base], later);
    expect(store.get(id)).toMatchObject({ enabled: false, firstSeenAt: time });
  });
  it("updates definitions and scopes but preserves operator choices and records the two drift hashes", () => {
    store.syncDiscovered([write], time);
    const previous = store.get(id)!.contentHash;
    db.prepare("UPDATE sf_capability_catalog SET default_policy='deny',enabled=0 WHERE capability_id=?").run(id);
    const changed = { ...remote, requiredScopes: ["project:q"] };
    expect(store.syncDiscovered([changed], later).updated).toBe(1);
    const current = store.get(id)!;
    expect(current).toMatchObject({ enabled: false, defaultPolicy: "deny", riskLevel: "L2", requiredScopes: ["project:q"], title: remote.title });
    expect(current.contentHash).not.toBe(previous);
    expect(store.syncDiscovered([changed], later).unchanged).toBe(1);
    expect(records()).toMatchObject([{ phase: "catalog_drift", delegation_ref: `catalog:${previous}:${current.contentHash}` }]);
  });
  it("rolls back all definitions on drift audit failure, rejects duplicate IDs and prevents provider transfer", () => {
    store.syncDiscovered([base], time);
    expect(() => store.syncDiscovered([base, base], later)).toThrow();
    expect(() => store.syncDiscovered([{ ...base, source: "automation" }], later)).toThrow();
    db.exec("DROP TABLE sf_capability_decision_audit");
    expect(() => store.syncDiscovered([{ ...base, id: "new" }, remote], later)).toThrow();
    expect(store.get("new")).toBeUndefined();
    expect(store.get(id)).toMatchObject({ title: base.title, lastSeenAt: time });
  });
  it("requires a fresh verifier result despite extra request proof, grants or confirmation fields", async () => {
    store.syncDiscovered([remote], time);
    const handler = vi.fn(async () => 1);
    const point = pep();
    await expect(point.execute({ ...request, capabilityId: "unknown", grants: [{ capabilityId: "unknown" }] } as any, handler))
      .rejects.toBeInstanceOf(CapabilityDeniedError);
    await expect(point.execute({ ...request, ticketId: "t", ticketProof: { valid: true }, humanConfirmed: true } as any, handler))
      .rejects.toBeInstanceOf(CapabilityApprovalRequiredError);
    expect(handler).not.toHaveBeenCalled();
    expect(records()).toMatchObject([{ phase: "denied", executed: 0, exec_ok: 0 }, { phase: "approval_required", executed: 0 }]);
  });
  it("passes canonical hash, identity and capability to verification and rejects changed arguments", async () => {
    store.syncDiscovered([remote], time);
    const hash = digest('{"a":1,"z":{"a":2,"b":[1,3]}}');
    const verifyTicket = vi.fn((_ticket: string, expected: { argsSha256: string }) => ({ valid: hash === expected.argsSha256 }));
    const point = new PolicyEnforcementPoint({ store, verifyTicket });
    const handler = vi.fn(async () => 1);
    const args = { z: { b: [1, 3], a: 2 }, a: 1 };
    await expect(point.execute({ ...request, args: { ...args, a: 2 }, ticketId: "t" }, handler)).rejects.toMatchObject({ code: "TICKET_INVALID_OR_MISMATCH" });
    expect(handler).not.toHaveBeenCalled();
    await expect(point.execute({ ...request, args, ticketId: "t" }, handler)).resolves.toBe(1);
    expect(verifyTicket).toHaveBeenLastCalledWith("t", { capabilityId: id, actorBotId: request.actorBotId, onBehalfOf: request.onBehalfOf, argsSha256: hash });
  });
  it("consumes a one-use ticket once, never caching a prior positive verification", async () => {
    store.syncDiscovered([remote], time);
    const verifyTicket = vi.fn().mockReturnValueOnce({ valid: true }).mockReturnValue({ valid: false });
    const handler = vi.fn(async () => "done");
    const point = new PolicyEnforcementPoint({ store, verifyTicket });
    const req = { ...request, ticketId: "once" };
    await expect(point.execute(req, handler)).resolves.toBe("done");
    await expect(point.execute(req, handler)).rejects.toMatchObject({ code: "TICKET_INVALID_OR_MISMATCH" });
    expect(verifyTicket).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("executes the exact verified snapshot, not a later mutation of nested request data", async () => {
    store.syncDiscovered([remote], time);
    const args = { nested: { value: "submitted" } };
    const point = new PolicyEnforcementPoint({ store, verifyTicket: () => {
      args.nested.value = "changed";
      return { valid: true };
    } });
    await expect(point.execute({ ...request, ticketId: "t", args }, async (input) => input)).resolves.toEqual({ nested: { value: "submitted" } });
  });
  it("records durable intent before execution and result afterwards without storing argument values or output", async () => {
    store.syncDiscovered([write], time);
    const secret = "sk-" + "A".repeat(24);
    const args = { secret, ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`key${i}`, i])) };
    const expectedHash = digest(JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a < b ? -1 : 1))));
    await expect(pep().execute({ ...request, args }, async () => {
      expect(db.isTransaction).toBe(false);
      expect(records()).toMatchObject([{ phase: "intent", executed: 0, exec_ok: null }]);
      return secret;
    })).resolves.toBe(secret);
    const rows = records();
    expect(rows).toMatchObject([{ phase: "intent", args_sha256: expectedHash },
      { phase: "result", args_sha256: expectedHash, executed: 1, exec_ok: 1, duration_ms: expect.any(Number) }]);
    expect(JSON.parse(String(rows[0].arg_keys_json))).toEqual(Object.keys(args).slice(0, 20));
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(String(rows[0].audit_id).split(":")[0]).toBe(String(rows[1].audit_id).split(":")[0]);
  });
  it("preserves business errors, marks failed execution, and never writes the error message", async () => {
    store.syncDiscovered([write], time);
    const error = new Error("private business detail");
    await expect(pep().execute(request, async () => { throw error; })).rejects.toBe(error);
    expect(records()).toMatchObject([{ phase: "intent" }, { phase: "result", exec_ok: 0, executed: 1 }]);
    expect(JSON.stringify(records())).not.toContain(error.message);
  });
  it("never runs an allow handler when the audit table is missing, even if the denial also cannot be logged", async () => {
    store.syncDiscovered([write], time);
    db.exec("DROP TABLE sf_capability_decision_audit");
    const handler = vi.fn(async () => 1);
    await expect(pep().execute(request, handler)).rejects.toMatchObject({ name: "CapabilityDeniedError", code: "AUDIT_UNAVAILABLE" });
    await expect(pep().execute({ ...request, capabilityId: "unknown" }, handler)).rejects.toMatchObject({ code: "CAPABILITY_UNKNOWN_OR_DISABLED" });
    expect(handler).not.toHaveBeenCalled();
  });
  it("does not accept an ignored intent insertion or a rollback-prone outer transaction as durable", async () => {
    store.syncDiscovered([write], time);
    const handler = vi.fn(async () => 1);
    db.exec("BEGIN IMMEDIATE");
    let call: Promise<number>;
    try { call = pep().execute(request, handler); } finally { db.exec("ROLLBACK"); }
    await expect(call).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    db.exec("CREATE TRIGGER omit_intent BEFORE INSERT ON sf_capability_decision_audit BEGIN SELECT RAISE(IGNORE); END");
    await expect(pep().execute(request, handler)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(handler).not.toHaveBeenCalled();
  });
  it("keeps handler errors primary on result audit failure and reports already-completed actions distinctly", async () => {
    store.syncDiscovered([write], time);
    db.exec("CREATE TRIGGER omit_result BEFORE INSERT ON sf_capability_decision_audit WHEN NEW.phase='result' BEGIN SELECT RAISE(IGNORE); END");
    const business = new Error("handler failed");
    await expect(pep().execute(request, async () => { throw business; })).rejects.toBe(business);
    await expect(pep().execute(request, async () => 1)).rejects.toMatchObject({ executed: true, code: "RESULT_AUDIT_UNAVAILABLE" });
    expect(records().map((row) => row.phase)).toEqual(["intent", "intent"]);
  });
  it("fails closed when verification or policy loading is unavailable", async () => {
    store.syncDiscovered([remote], time);
    const point = new PolicyEnforcementPoint({ store, verifyTicket: () => { throw new Error("offline"); } });
    const handler = vi.fn(async () => 1);
    await expect(point.execute({ ...request, ticketId: "t" }, handler)).rejects.toMatchObject({ code: "TICKET_INVALID_OR_MISMATCH" });
    db.exec("DROP TABLE sf_capability_policy_rules");
    await expect(point.execute(request, handler)).rejects.toMatchObject({ code: "POLICY_UNAVAILABLE" });
    expect(handler).not.toHaveBeenCalled();
  });
  it("evaluates 1000 stored active rules in one pure call under 15ms", () => {
    const insert = db.prepare(`INSERT INTO sf_capability_policy_rules
      (rule_id,capability_pattern,effect,actor,on_behalf_of,recorded_by,delegation_ref,created_at,updated_at)
      VALUES (?,?,'allow','a','h','test','test:load',?,?)`);
    inImmediateTx(db, () => {
      for (let n = 0; n < 1000; n++) insert.run(String(n), n === 999 ? id : `mcp.other${n}.*`, time, time);
    });
    const rules = store.getRules();
    const input: PolicyInput = { capability: base, actorBotId: request.actorBotId, scopes: request.scopes,
      argsSha256: digest("{}"), rules, nowMs: 1000 };
    const started = performance.now();
    const result = evaluatePolicy(input);
    const elapsed = performance.now() - started;
    expect(result).toMatchObject({ decision: "allow", matchedRuleId: "999", evaluatedRulesCount: 1000 });
    expect(elapsed).toBeLessThan(15);
    console.info(`K4 PDP 1000 rules: ${elapsed.toFixed(3)} ms`);
  });
  it("checks owner on every write, preview and audit route before body processing", () => {
    for (const path of ["/sync", "/rules", "/rules/disable", "/evaluate"]) {
      expect(route("POST", path, { isOwner: true }, false).status).toBe(403);
    }
    expect(route("GET", "/audit?limit=2", undefined, false).status).toBe(403);
    expect(route("GET", "/", undefined, false).status).toBe(200);
    expect(route("GET", "/rules", undefined, false).status).toBe(200);
  });
  it("validates sync, regrades high-impact definitions, filters by query and bounds list size", () => {
    const item = { ...remote, riskLevel: "L0", defaultPolicy: undefined };
    expect(route("POST", "/sync", { capabilities: [item, { ...base, id: "tool.read" }] }).body.data).toMatchObject({ added: 2 });
    expect(route("POST", "/sync", {}).status).toBe(400);
    expect(route("GET", "?source=mcp&riskLevel=L2&enabled=true&limit=999").body.data)
      .toMatchObject([{ id, riskLevel: "L2", defaultPolicy: "require_approval", enabled: true }]);
    expect(route("GET", "?enabled=maybe").status).toBe(400);
    expect(route("GET", "?limit=-1").status).toBe(400);
    store.syncDiscovered(Array.from({ length: 505 }, (_, n) => ({ ...base, id: `bulk.${n}` })), later);
    expect(store.list({ enabled: true, limit: 600 })).toHaveLength(500);
  });
  it("requires all four attribution fields and valid patterns, effects, priority and filters", () => {
    const body = { ...rule, ...authorship };
    for (const key of Object.keys(authorship)) expect(route("POST", "/rules", { ...body, [key]: "  " }).status).toBe(400);
    for (const bad of [{ effect: "accept" }, { capabilityPattern: "" }, { capabilityPattern: "mcp.*.x" },
      { priority: 0.1 }, { scopeFilter: "project:p" }, { requireTicket: "yes" }]) {
      expect(route("POST", "/rules", { ...body, ...bad }).status).toBe(400);
    }
    expect(store.getRules()).toEqual([]);
  });
  it("adds a rule once, previews without trusting body-supplied evidence, and disables by active-state comparison", () => {
    store.syncDiscovered([remote], time);
    const body = { ...rule, actor: "a", on_behalf_of: "h", recorded_by: "test", delegation_ref: "test:post" };
    expect(route("POST", "/rules", body).status).toBe(200);
    expect(route("POST", "/rules", body).status).toBe(409);
    expect(route("GET", "/rules").body.data).toMatchObject([{ ruleId: rule.ruleId, onBehalfOf: "h" }]);
    const preview = route("POST", "/evaluate", { ...request, ticketId: "t", ticketProof: { valid: true }, rules: [deny], humanConfirmed: true });
    expect(preview.body.data).toMatchObject({ decision: "require_approval", matchedRuleId: rule.ruleId });
    expect(records()).toEqual([]);
    expect(route("POST", "/rules/disable", { ruleId: rule.ruleId }).status).toBe(200);
    expect(route("POST", "/rules/disable", { ruleId: rule.ruleId }).status).toBe(404);
    expect(store.getRules()).toEqual([]);
  });
  it("paginates audits deterministically and returns fixed public errors on storage failure", async () => {
    store.syncDiscovered([write], time);
    await pep().execute(request, async () => 42);
    expect(route("GET", "/audit?decision=allow&limit=1&page=1").body.data).toMatchObject([{ phase: "result" }]);
    expect(route("GET", `/audit?capabilityId=${id}&limit=1&offset=1`).body.data).toMatchObject([{ phase: "intent" }]);
    db.exec("DROP TABLE sf_capability_decision_audit");
    const error = route("GET", "/audit");
    expect(error.status).toBe(500);
    expect(error.body.error).toEqual({ code: "CAPABILITY_CATALOG_UNAVAILABLE", message: "暂时无法处理能力请求，请稍后再试" });
    expect(JSON.stringify(error)).not.toMatch(/sf_capability|SELECT|sqlite|stack/i);
  });
});
