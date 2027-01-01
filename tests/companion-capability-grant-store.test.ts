/**
 * Phase II P3 production foundation — persistent single-use owner grant ledger + Gateway entry.
 *
 * All tests use real temporary SQLite control databases and the real registry / invocation /
 * grant stores. Handlers are synthetic fake readers only: no model, network, route or production
 * data is involved. No route calls executeWithOwnerGrant yet; the new channel is host-only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/domain/hashing.ts";
import type { DomainResult } from "../src/domain/types.ts";
import type { RegisterCompanionCapabilityInput } from "../src/domain/companion-capability-registry.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import {
  COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
  CompanionCapabilityGateway,
  type CompanionCapabilityHandler,
} from "../src/app/companion-capability-gateway.ts";
import {
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  registerCompanionBuiltinCapabilities,
} from "../src/app/companion-capability-builtin.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = "owner-cap-grant";
const T0 = "2026-12-22T10:00:00.000Z";
const TTL_30S = "2026-12-22T10:00:30.000Z";
const GRANT_MIGRATION = "0042_v57_companion_capability_grants.sql";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag = "sf-cap-grant"): string {
  const dir = mkdtempSync(join(tmpdir(), `${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeClock(start = T0) {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    ms: () => ms,
    advanceMs(delta: number): void { ms += delta; },
  };
}
type Clock = ReturnType<typeof makeClock>;

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function expectFail(result: DomainResult<unknown>, code: string): Record<string, unknown> {
  expect(result.ok).toBe(false);
  if (result.ok) return {};
  expect(result.code).toBe(code);
  expect(result.effects).toEqual([]);
  return (result.detail ?? {}) as Record<string, unknown>;
}

interface Env {
  readonly dir: string;
  readonly db: SqlDatabase;
  readonly clock: Clock;
  readonly registry: CompanionCapabilityRegistryStore;
  readonly invocations: CompanionCapabilityInvocationStore;
  readonly grants: CompanionCapabilityGrantStore;
}

function makeEnv(tag = "sf-cap-grant", registerBuiltin = true): Env {
  const dir = tempDir(tag);
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => { try { db.close(); } catch { /* already closed */ } });
  const clock = makeClock();
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  if (registerBuiltin) {
    const registered = registerCompanionBuiltinCapabilities(registry);
    if (!registered.ok) throw new Error(`builtin registration failed: ${registered.code}`);
  }
  const invocations = new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now });
  const grants = new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now });
  return { dir, db, clock, registry, invocations, grants };
}

function builtinId(env: Env): string {
  const manifest = env.registry.listCapabilities()
    .find((m) => m.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY);
  if (!manifest) throw new Error("builtin manifest missing");
  return manifest.id;
}

function configure(env: Env, capabilityId: string, overrides: Record<string, unknown> = {}): void {
  const result = env.registry.configureCapabilityOwner({
    capabilityId,
    enabled: true,
    allowAuto: false,
    allowedScopes: ["global:read"],
    now: env.clock.now(),
    ...overrides,
  });
  if (!result.ok) throw new Error(`configure failed: ${result.code}: ${result.message}`);
}

function issueGrant(env: Env, overrides: Record<string, unknown> = {}) {
  return expectOk(env.grants.issue({
    capabilityId: builtinId(env),
    scope: "global:read",
    now: env.clock.now(),
    ...overrides,
  } as never));
}

const safeOutput = (): { service: "superfish"; companion: string; readOnly: true } =>
  ({ service: "superfish", companion: "online", readOnly: true });

function makeGateway(
  env: Env,
  handlers: Record<string, CompanionCapabilityHandler> = {},
): CompanionCapabilityGateway {
  return new CompanionCapabilityGateway({
    registryStore: env.registry,
    invocationsStore: env.invocations,
    grantsStore: env.grants,
    handlers,
    now: env.clock.now,
    monotonicNowMs: env.clock.ms,
  });
}

function auditRows(env: Env): Array<Record<string, unknown>> {
  return env.db.prepare("SELECT * FROM sf_companion_capability_invocations ORDER BY seq ASC").all();
}

function auditPairs(env: Env): string[] {
  return auditRows(env).map((r) => `${String(r.outcome)}:${String(r.reason_code)}`);
}

function grantRows(env: Env): Array<Record<string, unknown>> {
  return env.db.prepare("SELECT * FROM sf_companion_capability_grants ORDER BY seq ASC").all();
}

function genericManifest(overrides: Partial<RegisterCompanionCapabilityInput> = {}): RegisterCompanionCapabilityInput {
  return {
    sourceId: "superfish",
    toolName: "fixture.grant",
    displayName: "授权测试能力",
    description: "测试夹具，不访问任何真实数据",
    source: "superfish",
    sourceRef: "builtin://grant-fixture",
    riskClass: "read",
    effectKind: "none_read",
    idempotent: true,
    toolProvider: "host_gateway",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    enabled: true,
    productionReady: true,
    ...overrides,
  };
}

let rawGrantSeq = 0;
function rawGrant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  rawGrantSeq += 1;
  const issued = new Date(Date.parse(T0)).toISOString();
  return {
    id: `cg_raw_${rawGrantSeq}`,
    token_hash: sha256Hex(`raw-token-${rawGrantSeq}`),
    capability_id: "cp_raw_grant",
    scope: "global:read",
    owner_id: OWNER,
    call_id: null,
    agent_id: null,
    session_id: null,
    issued_at: issued,
    expires_at: new Date(Date.parse(T0) + 30_000).toISOString(),
    consumed_at: null,
    outcome: "issued",
    reason_code: "OWNER_GRANT_ISSUED",
    ...overrides,
  };
}

function insertRawGrant(db: SqlDatabase, row: Record<string, unknown>): void {
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO sf_companion_capability_grants(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

// ── migration 0042 / schema guards ──────────────────────────────────────────────────────────────

describe("migration 0042 (control v42, now in a 43-control chain) — single-use capability grant ledger", () => {
  it("G01: manifest is control v43 / 56 SQL files with 0042 present; fresh DB migrates cleanly", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[41]!.name).toBe(GRANT_MIGRATION);
    expect(control[41]!.version).toBe(42);
    expect(control[40]!.name).toBe("0041_v56_companion_model_call_audit.sql");
    expect(loadMigrations("memory")).toHaveLength(11);
    expect(loadMigrations("corpus")).toHaveLength(5);
    expect(control.length + 11 + 5).toBe(ALL_MIGRATION_COUNT);

    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=42").get())
      .toEqual({ name: GRANT_MIGRATION, checksum: control[41]!.checksum });
  });

  it("G02: a real v41 database upgrades additively and keeps its old rows", () => {
    const dir = tempDir("sf-cap-grant-upgrade");
    const old = openSqlite(join(dir, "control.sqlite"));
    cleanups.push(() => { try { old.close(); } catch { /* closed */ } });
    const all = loadMigrations("control");
    for (const m of all.filter((x) => x.version <= 41)) {
      old.exec(m.sql);
      old.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(m.version, m.name, m.checksum, T0);
      old.exec(`PRAGMA user_version = ${m.version}`);
    }
    old.prepare("INSERT INTO sf_companion_capability_owner_binding(singleton,owner_id,bound_at) VALUES (1,?,?)")
      .run(OWNER, T0);
    const tableCountBefore = Number(old.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).get()?.n);
    const up = ensureMigrations(old, "control");
    expect(up).toEqual({ applied: controlMigrationsAfter(41), version: CONTROL_MAX_VERSION });
    expect(Number(old.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(old.prepare("SELECT owner_id FROM sf_companion_capability_owner_binding WHERE singleton=1").get())
      .toEqual({ owner_id: OWNER });
    const tableCountAfter = Number(old.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).get()?.n);
    const fresh = openSqlite(":memory:");
    cleanups.push(() => { try { fresh.close(); } catch { /* closed */ } });
    ensureMigrations(fresh, "control");
    const tableCountFresh = Number(fresh.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).get()?.n);
    expect(tableCountAfter).toBe(tableCountFresh);
    expect(old.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get()?.n).toBe(CONTROL_MAX_VERSION);
    expect(ensureMigrations(old, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("G03: grant table columns are the fixed metadata whitelist — token_hash only, no raw token", () => {
    const env = makeEnv("sf-cap-grant-cols");
    const cols = env.db.prepare("PRAGMA table_info('sf_companion_capability_grants')").all()
      .map((r) => String(r.name));
    expect(cols).toEqual([
      "seq", "id", "token_hash", "capability_id", "scope", "owner_id", "call_id", "agent_id",
      "session_id", "issued_at", "expires_at", "consumed_at", "outcome", "reason_code",
    ]);
    expect(cols.filter((c) => /token|secret|ticket/i.test(c))).toEqual(["token_hash"]);
    expect(cols.filter((c) => /^(token|secret|ticket|raw|nonce)$/i.test(c))).toEqual([]);
    const triggers = env.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_sf_companion_capability_grants_%' ORDER BY name",
    ).all().map((r) => String(r.name));
    expect(triggers).toEqual([
      "trg_sf_companion_capability_grants_insert_guard",
      "trg_sf_companion_capability_grants_no_delete",
      "trg_sf_companion_capability_grants_update_guard",
    ]);
    const indexes = env.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_sf_companion_capability_grants_%'",
    ).all().map((r) => String(r.name));
    expect(indexes).toEqual([
      "idx_sf_companion_capability_grants_owner_issued",
      "idx_sf_companion_capability_grants_capability_issued",
    ]);
  });

  it("G04: CHECK constraints reject wildcard scope, TTL over 300s and a directly inserted consumed row", () => {
    const env = makeEnv("sf-cap-grant-checks");
    expect(() => insertRawGrant(env.db, rawGrant({ scope: "global:*" }))).toThrow(/constraint failed/i);
    expect(() => insertRawGrant(env.db, rawGrant({ scope: "*" }))).toThrow(/constraint failed/i);
    expect(() => insertRawGrant(env.db, rawGrant({
      expires_at: new Date(Date.parse(T0) + 300_001).toISOString(),
    }))).toThrow(/constraint failed/i);
    expect(() => insertRawGrant(env.db, rawGrant({ outcome: "consumed" }))).toThrow(/constraint failed|must start unconsumed/i);
    expect(grantRows(env)).toHaveLength(0);
    insertRawGrant(env.db, rawGrant());
    expect(grantRows(env)).toHaveLength(1);
  });

  it("G05: grant rows are immutable after issue except the single unconsumed -> consumed transition; delete rejected", () => {
    const env = makeEnv("sf-cap-grant-immutable");
    insertRawGrant(env.db, rawGrant({ id: "cg_guard_1" }));
    expect(() => env.db.prepare("UPDATE sf_companion_capability_grants SET scope='other:read' WHERE id='cg_guard_1'").run())
      .toThrow(/immutable/i);
    expect(() => env.db.prepare("DELETE FROM sf_companion_capability_grants WHERE id='cg_guard_1'").run())
      .toThrow(/append-only/i);
    env.db.prepare("UPDATE sf_companion_capability_grants SET consumed_at=?, outcome='consumed', reason_code='OWNER_GRANT_CONSUMED' WHERE id='cg_guard_1' AND consumed_at IS NULL")
      .run(T0);
    expect(grantRows(env)[0]!.outcome).toBe("consumed");
    expect(() => env.db.prepare("UPDATE sf_companion_capability_grants SET consumed_at=? WHERE id='cg_guard_1'").run(T0))
      .toThrow(/immutable/i);
  });

  it("G06: invocation audit guard accepts OWNER_GRANT provenance and OWNER_GRANT_* denied reasons only", () => {
    const env = makeEnv("sf-cap-grant-invguard");
    const id = builtinId(env);
    configure(env, id);
    const started = env.invocations.append({
      capabilityId: id, configVersion: 1, outcome: "started", reasonCode: "OWNER_GRANT",
      startedAt: T0, argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
    });
    expect(started.ok).toBe(true);
    const executed = env.invocations.append({
      attemptId: expectOk(started).attemptId, capabilityId: id, configVersion: 1, outcome: "executed",
      reasonCode: "OWNER_GRANT", startedAt: T0, endedAt: T0, durationMs: 0,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST, resultDigest: sha256Hex("{}"), resultBytes: 2,
    });
    expect(executed.ok).toBe(true);
    for (const reasonCode of ["OWNER_GRANT_NOT_FOUND", "OWNER_GRANT_EXPIRED", "OWNER_GRANT_ALREADY_CONSUMED", "OWNER_GRANT_BINDING_MISMATCH"]) {
      expect(env.invocations.append({
        capabilityId: id, configVersion: 1, outcome: "denied", reasonCode,
        startedAt: T0, endedAt: T0, durationMs: 0, argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
      } as never).ok).toBe(true);
    }
    expect(env.invocations.append({
      capabilityId: id, configVersion: 1, outcome: "denied", reasonCode: "OWNER_GRANT",
      startedAt: T0, endedAt: T0, durationMs: 0, argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
    } as never).ok).toBe(false);
  });
});

// ── grant store: issue / peek / list / redeem ───────────────────────────────────────────────────

describe("CompanionCapabilityGrantStore — issue and safe views", () => {
  it("S01: issue returns a grt_ bearer token once and the default 30s expiry", () => {
    const env = makeEnv("sf-cap-grant-issue");
    const issued = issueGrant(env);
    expect(issued.grantId).toMatch(/^grt_[A-Za-z0-9_-]{40,}$/);
    expect(issued.id).toMatch(/^cg_[A-Za-z0-9_-]+$/);
    expect(issued.issuedAt).toBe(T0);
    expect(issued.expiresAt).toBe(TTL_30S);
    expect(issued.ttlMs).toBe(30_000);
    expect(grantRows(env)).toHaveLength(1);
  });

  it("S02: only the SHA-256 hash of the token is persisted; the plaintext never appears in the row", () => {
    const env = makeEnv("sf-cap-grant-hash");
    const issued = issueGrant(env);
    const row = grantRows(env)[0]!;
    expect(row.token_hash).toBe(sha256Hex(issued.grantId));
    expect(JSON.stringify(row)).not.toContain(issued.grantId);
    expect(Object.values(row)).not.toContain(issued.grantId);
    expect(row.outcome).toBe("issued");
    expect(row.reason_code).toBe("OWNER_GRANT_ISSUED");
    expect(row.consumed_at).toBeNull();
  });

  it("S03: ttlMs is configurable in 1..300000 and rejects 0, negative and over-300s values", () => {
    const env = makeEnv("sf-cap-grant-ttl");
    const custom = expectOk(env.grants.issue({
      capabilityId: builtinId(env), scope: "global:read", ttlMs: 1_000, now: T0,
    }));
    expect(custom.expiresAt).toBe("2026-12-22T10:00:01.000Z");
    expect(expectOk(env.grants.issue({
      capabilityId: builtinId(env), scope: "global:read", ttlMs: 300_000, now: T0,
    })).expiresAt).toBe("2026-12-22T10:05:00.000Z");
    for (const ttlMs of [0, -1, 300_001, 1.5, Number.NaN]) {
      expectFail(env.grants.issue({ capabilityId: builtinId(env), scope: "global:read", ttlMs, now: T0 }), "GRANT_INVALID");
    }
  });

  it("S04: issue rejects wildcard or malformed scopes and malformed capability ids without writing", () => {
    const env = makeEnv("sf-cap-grant-scope");
    for (const scope of ["*", "global:*", "global:?", "", " global:read", "global read"]) {
      expectFail(env.grants.issue({ capabilityId: builtinId(env), scope, now: T0 }), "GRANT_INVALID");
    }
    expectFail(env.grants.issue({ capabilityId: "bad-id", scope: "global:read", now: T0 }), "GRANT_INVALID");
    expect(grantRows(env)).toHaveLength(0);
  });

  it("S05: issue records optional callId / agentId / sessionId bindings exactly and returns a safe record via peek", () => {
    const env = makeEnv("sf-cap-grant-binding-issue");
    const issued = expectOk(env.grants.issue({
      capabilityId: builtinId(env), scope: "global:read", callId: "call-1", agentId: "agent-1",
      sessionId: "session-1", now: T0,
    }));
    const rec = env.grants.peek(issued.id);
    expect(rec).not.toBeNull();
    expect(rec).toMatchObject({
      id: issued.id, capabilityId: builtinId(env), scope: "global:read", ownerId: OWNER,
      callId: "call-1", agentId: "agent-1", sessionId: "session-1", outcome: "issued",
    });
    expect(rec?.consumedAt).toBeNull();
    expect(JSON.stringify(rec)).not.toContain("token");
  });

  it("S06: peek/list never expose token or token hash and list is owner-scoped/newest-first", () => {
    const env = makeEnv("sf-cap-grant-safe-list");
    const a = issueGrant(env);
    env.clock.advanceMs(1000);
    const b = issueGrant(env);
    expect(env.grants.peek("cg_missing")).toBeNull();
    const all = env.grants.listGrants();
    expect(all).toHaveLength(2);
    expect(all[0]!.id).toBe(b.id);
    expect(all[1]!.id).toBe(a.id);
    const text = JSON.stringify(all);
    expect(text).not.toContain(a.grantId);
    expect(text).not.toContain(b.grantId);
    expect(text).not.toContain(sha256Hex(a.grantId));
    expect(Object.keys(all[0]!)).not.toContain("tokenHash");
    expect(env.grants.listGrants({ capabilityId: builtinId(env), limit: 1 }).length).toBe(1);
    expect(env.grants.listGrants({ limit: 1, offset: 1 })[0]!.id).toBe(a.id);
  });
});

describe("CompanionCapabilityGrantStore — redeem single-use semantics", () => {
  it("S07: redeem succeeds exactly once and returns a consumed safe record", () => {
    const env = makeEnv("sf-cap-grant-redeem");
    const issued = issueGrant(env);
    const rec = expectOk(env.grants.redeem(issued.grantId, {
      capabilityId: builtinId(env), scope: "global:read", now: T0,
    }));
    expect(rec.id).toBe(issued.id);
    expect(rec.outcome).toBe("consumed");
    expect(rec.reasonCode).toBe("OWNER_GRANT_CONSUMED");
    expect(rec.consumedAt).toBe(T0);
    expect(rec.consumedAt).not.toBeNull();
    expect(JSON.stringify(rec)).not.toContain(issued.grantId);
  });

  it("S08: a second redeem of the same grant returns GRANT_ALREADY_CONSUMED and never rewrites consumed_at", () => {
    const env = makeEnv("sf-cap-grant-replay");
    const issued = issueGrant(env);
    expectOk(env.grants.redeem(issued.grantId, { capabilityId: builtinId(env), scope: "global:read", now: T0 }));
    env.clock.advanceMs(1000);
    expectFail(env.grants.redeem(issued.grantId, {
      capabilityId: builtinId(env), scope: "global:read", now: env.clock.now(),
    }), "GRANT_ALREADY_CONSUMED");
    expect(grantRows(env)[0]!.consumed_at).toBe(T0);
    expect(grantRows(env)).toHaveLength(1);
  });

  it("S09: an unknown grant token is GRANT_NOT_FOUND", () => {
    const env = makeEnv("sf-cap-grant-unknown");
    expectFail(env.grants.redeem("grt_unknown_unknown_unknown_unknown", {
      capabilityId: builtinId(env), scope: "global:read", now: T0,
    }), "GRANT_NOT_FOUND");
  });

  it("S10: redeem is valid before expiresAt and GRANT_EXPIRED at/after the boundary; expired never consumes", () => {
    const env = makeEnv("sf-cap-grant-expiry");
    const before = issueGrant(env, { ttlMs: 1_000 });
    expectOk(env.grants.redeem(before.grantId, {
      capabilityId: builtinId(env), scope: "global:read", now: "2026-12-22T10:00:00.999Z",
    }));
    const expired = issueGrant(env, { ttlMs: 1_000 });
    expectFail(env.grants.redeem(expired.grantId, {
      capabilityId: builtinId(env), scope: "global:read", now: "2026-12-22T10:00:01.000Z",
    }), "GRANT_EXPIRED");
    expect(env.grants.peek(expired.id)?.consumedAt).toBeNull();
  });

  it("S11: wrong capability is GRANT_BINDING_MISMATCH and does not consume; the right capability still succeeds", () => {
    const env = makeEnv("sf-cap-grant-wrongcap");
    const issued = issueGrant(env);
    expectFail(env.grants.redeem(issued.grantId, {
      capabilityId: "cp_another_one", scope: "global:read", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
    expectOk(env.grants.redeem(issued.grantId, { capabilityId: builtinId(env), scope: "global:read", now: T0 }));
  });

  it("S12: wrong scope is GRANT_BINDING_MISMATCH and leaves the grant unconsumed", () => {
    const env = makeEnv("sf-cap-grant-wrongscope");
    const issued = issueGrant(env);
    expectFail(env.grants.redeem(issued.grantId, {
      capabilityId: builtinId(env), scope: "global:write", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
  });

  it("S13: callId binding must match exactly; a bound grant rejects absent or wrong callId", () => {
    const env = makeEnv("sf-cap-grant-call");
    const issued = issueGrant(env, { callId: "call-a" });
    expectFail(env.grants.redeem(issued.grantId, {
      capabilityId: builtinId(env), scope: "global:read", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expectFail(env.grants.redeem(issued.grantId, {
      capabilityId: builtinId(env), scope: "global:read", callId: "call-b", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expectOk(env.grants.redeem(issued.grantId, {
      capabilityId: builtinId(env), scope: "global:read", callId: "call-a", now: T0,
    }));
  });

  it("S14: agentId and sessionId bindings are checked the same way as callId", () => {
    const env = makeEnv("sf-cap-grant-agent");
    const one = issueGrant(env, { agentId: "agent-a", sessionId: "sess-a" });
    expectFail(env.grants.redeem(one.grantId, {
      capabilityId: builtinId(env), scope: "global:read", agentId: "agent-x", sessionId: "sess-a", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expectFail(env.grants.redeem(one.grantId, {
      capabilityId: builtinId(env), scope: "global:read", agentId: "agent-a", sessionId: "sess-x", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expectOk(env.grants.redeem(one.grantId, {
      capabilityId: builtinId(env), scope: "global:read", agentId: "agent-a", sessionId: "sess-a", now: T0,
    }));
  });

  it("S15: a store bound to a different owner cannot redeem; the owner's store can", () => {
    const env = makeEnv("sf-cap-grant-owner");
    const issued = issueGrant(env);
    const other = new CompanionCapabilityGrantStore(env.db, { ownerId: "other-owner", now: env.clock.now });
    expectFail(other.redeem(issued.grantId, { capabilityId: builtinId(env), scope: "global:read", now: T0 }), "GRANT_BINDING_MISMATCH");
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
    expectOk(env.grants.redeem(issued.grantId, { capabilityId: builtinId(env), scope: "global:read", now: T0 }));
  });

  it("S16: malformed inputs return GRANT_INVALID (no token oracle text) and write nothing", () => {
    const env = makeEnv("sf-cap-grant-invalid");
    expectFail(env.grants.redeem("not-a-grant", { capabilityId: builtinId(env), scope: "global:read", now: T0 }), "GRANT_INVALID");
    const issued = issueGrant(env);
    expectFail(env.grants.redeem(issued.grantId, { capabilityId: "", scope: "global:read", now: T0 }), "GRANT_INVALID");
    expectFail(env.grants.redeem(issued.grantId, { capabilityId: builtinId(env), scope: "global:*", now: T0 }), "GRANT_INVALID");
    expectFail(env.grants.redeem(issued.grantId, { capabilityId: builtinId(env), scope: "global:read", now: "yesterday" }), "GRANT_INVALID");
    expectFail(env.grants.redeem(issued.grantId, null as never), "GRANT_INVALID");
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
  });

  it("S17: concurrent redeem attempts allow exactly one winner and every loser is GRANT_ALREADY_CONSUMED", async () => {
    const env = makeEnv("sf-cap-grant-concurrent");
    const issued = issueGrant(env);
    const attempts = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() =>
      env.grants.redeem(issued.grantId, { capabilityId: builtinId(env), scope: "global:read", now: T0 }))));
    const winners = attempts.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    for (const r of attempts) if (!r.ok) expect(r.code).toBe("GRANT_ALREADY_CONSUMED");
    expect(grantRows(env)[0]!.consumed_at).toBe(T0);
  });

  it("S18: an issue ownerId other than the bound owner is rejected; a matching explicit ownerId is accepted", () => {
    const env = makeEnv("sf-cap-grant-issue-owner");
    expectFail(env.grants.issue({
      capabilityId: builtinId(env), scope: "global:read", ownerId: "someone-else", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expectOk(env.grants.issue({
      capabilityId: builtinId(env), scope: "global:read", ownerId: OWNER, now: T0,
    }));
  });

  it("S19: an unbound grant (no call/agent/session) accepts any redeem binding; list filters by capability", () => {
    const env = makeEnv("sf-cap-grant-unbound");
    const issued = issueGrant(env);
    expect(env.grants.listGrants({ capabilityId: "cp_none" })).toEqual([]);
    expect(env.grants.listGrants({ capabilityId: builtinId(env) })).toHaveLength(1);
    expectOk(env.grants.redeem(issued.grantId, {
      capabilityId: builtinId(env), scope: "global:read", callId: "anything", agentId: "x", now: T0,
    }));
  });

  it("S20: hundreds of issued tokens are unique and every token is exactly sha256-bound", () => {
    const env = makeEnv("sf-cap-grant-unique");
    const tokens = new Set<string>();
    for (let i = 0; i < 50; i += 1) tokens.add(issueGrant(env).grantId);
    expect(tokens.size).toBe(50);
    for (const token of tokens) expect(token.startsWith("grt_")).toBe(true);
    const hashes = env.db.prepare("SELECT token_hash FROM sf_companion_capability_grants").all()
      .map((r) => String(r.token_hash));
    for (const token of tokens) expect(hashes).toContain(sha256Hex(token));
  });
});

// ── Gateway executeWithOwnerGrant ───────────────────────────────────────────────────────────────

describe("CompanionCapabilityGateway.executeWithOwnerGrant — single-use owner grant channel", () => {
  it("W01: valid grant executes the safe read-only capability once with OWNER_GRANT audit and executedVia owner_grant", async () => {
    const env = makeEnv("sf-cap-grant-gw-happy");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const issued = issueGrant(env, { callId: "call-1" });
    const result = await gateway.executeWithOwnerGrant(id, {
      scope: "global:read", grantId: issued.grantId, callId: "call-1", now: T0,
    });
    const data = expectOk(result);
    expect(data.outcome).toBe("executed");
    expect(data.executedVia).toBe("owner_grant");
    expect(data.output).toEqual({ service: "superfish", companion: "online", readOnly: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(auditPairs(env)).toEqual(["started:OWNER_GRANT", "executed:OWNER_GRANT"]);
    expect(auditRows(env)[0]).toMatchObject({ outcome: "started", reason_code: "OWNER_GRANT", config_version: 1 });
    expect(auditRows(env)[1]).toMatchObject({ outcome: "executed", reason_code: "OWNER_GRANT" });
    expect(env.grants.peek(issued.id)?.consumedAt).toBe(T0);
  });

  it("W02: reusing the same grant after success is GRANT_ALREADY_CONSUMED, handler stays at one, one denied audit", async () => {
    const env = makeEnv("sf-cap-grant-gw-replay");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const issued = issueGrant(env);
    expectOk(await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 }));
    const again = await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 });
    expectFail(again, "GRANT_ALREADY_CONSUMED");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(auditPairs(env)).toEqual([
      "started:OWNER_GRANT", "executed:OWNER_GRANT", "denied:OWNER_GRANT_ALREADY_CONSUMED",
    ]);
  });

  it("W03: write, egress, execute and destructive manifests cannot use the grant channel (zero handler, grant untouched)", async () => {
    for (const [risk, effect] of [["write", "local_write"], ["egress", "network"], ["execute", "local_exec"], ["destructive", "local_write"]] as const) {
      const env = makeEnv(`sf-cap-grant-gw-${risk}`, false);
      const reg = env.registry.registerCapability(genericManifest({
        toolName: `fixture.${risk}`, displayName: `危险 ${risk}`, riskClass: risk, effectKind: effect,
      }));
      if (!reg.ok) throw new Error(reg.code);
      configure(env, reg.data.id);
      const handler = vi.fn(safeOutput);
      const gateway = makeGateway(env, { [reg.data.stableKey]: handler });
      const issued = expectOk(env.grants.issue({ capabilityId: reg.data.id, scope: "global:read", now: T0 }));
      expectFail(await gateway.executeWithOwnerGrant(reg.data.id, { scope: "global:read", grantId: issued.grantId, now: T0 }), "CAPABILITY_UNSUPPORTED");
      expect(handler).not.toHaveBeenCalled();
      expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
    }
  });

  it("W04: an expired grant is rejected as GRANT_EXPIRED with a denied audit and zero handler", async () => {
    const env = makeEnv("sf-cap-grant-gw-expired");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const issued = issueGrant(env, { ttlMs: 1_000 });
    expectFail(await gateway.executeWithOwnerGrant(id, {
      scope: "global:read", grantId: issued.grantId, now: "2026-12-22T10:00:01.000Z",
    }), "GRANT_EXPIRED");
    expect(handler).not.toHaveBeenCalled();
    expect(auditPairs(env)).toEqual(["denied:OWNER_GRANT_EXPIRED"]);
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
  });

  it("W05: wrong callId via the Gateway is GRANT_BINDING_MISMATCH and never calls the handler", async () => {
    const env = makeEnv("sf-cap-grant-gw-binding");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const issued = issueGrant(env, { callId: "call-good" });
    expectFail(await gateway.executeWithOwnerGrant(id, {
      scope: "global:read", grantId: issued.grantId, callId: "call-bad", now: T0,
    }), "GRANT_BINDING_MISMATCH");
    expect(handler).not.toHaveBeenCalled();
    expect(auditPairs(env)).toEqual(["denied:OWNER_GRANT_BINDING_MISMATCH"]);
  });

  it("W06: unknown grant token is GRANT_NOT_FOUND through the Gateway; no handler and one denied audit", async () => {
    const env = makeEnv("sf-cap-grant-gw-notfound");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expectFail(await gateway.executeWithOwnerGrant(id, {
      scope: "global:read", grantId: "grt_unknown_unknown_unknown_unknown", now: T0,
    }), "GRANT_NOT_FOUND");
    expect(handler).not.toHaveBeenCalled();
    expect(auditPairs(env)).toEqual(["denied:OWNER_GRANT_NOT_FOUND"]);
  });

  it("W07: a disabled owner policy still denies before redeem and leaves the grant unconsumed", async () => {
    const env = makeEnv("sf-cap-grant-gw-disabled");
    const id = builtinId(env);
    const issued = issueGrant(env);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expectFail(await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 }), "CAPABILITY_DENIED");
    expect(handler).not.toHaveBeenCalled();
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
  });

  it("W08: a wrong scope request is denied by the policy gate before redeem and leaves the grant unconsumed", async () => {
    const env = makeEnv("sf-cap-grant-gw-scope");
    const id = builtinId(env);
    configure(env, id);
    const issued = issueGrant(env);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expectFail(await gateway.executeWithOwnerGrant(id, { scope: "global:write", grantId: issued.grantId, now: T0 }), "CAPABILITY_DENIED");
    expect(handler).not.toHaveBeenCalled();
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
  });

  it("W09: the shared sliding-window budget still applies and a budget refusal does not consume the grant", async () => {
    const env = makeEnv("sf-cap-grant-gw-budget");
    const id = builtinId(env);
    configure(env, id, { budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const first = issueGrant(env);
    const second = issueGrant(env);
    expectOk(await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: first.grantId, now: T0 }));
    expectFail(await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: second.grantId, now: T0 }), "CAPABILITY_BUDGET_EXCEEDED");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(env.grants.peek(second.id)?.consumedAt).toBeNull();
  });

  it("W10: handler failure after redeem is terminal: started OWNER_GRANT + error HANDLER_ERROR, grant stays consumed", async () => {
    const env = makeEnv("sf-cap-grant-gw-handlererror");
    const id = builtinId(env);
    configure(env, id);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: () => { throw new Error("secret-boom"); } });
    const issued = issueGrant(env);
    const result = await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 });
    expectFail(result, "CAPABILITY_EXECUTION_FAILED");
    expect(JSON.stringify(result)).not.toContain("secret-boom");
    expect(auditPairs(env)).toEqual(["started:OWNER_GRANT", "error:HANDLER_ERROR"]);
    expect(env.grants.peek(issued.id)?.consumedAt).toBe(T0);
    expectFail(await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 }), "GRANT_ALREADY_CONSUMED");
  });

  it("W11: invalid output after redeem is terminal too (started OWNER_GRANT + error OUTPUT_INVALID, grant consumed)", async () => {
    const env = makeEnv("sf-cap-grant-gw-outputinvalid");
    const id = builtinId(env);
    configure(env, id);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: () => ({ service: "superfish", readOnly: true, secret: "leak" }) });
    const issued = issueGrant(env);
    expectFail(await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 }), "CAPABILITY_OUTPUT_REJECTED");
    expect(auditPairs(env)).toEqual(["started:OWNER_GRANT", "error:OUTPUT_INVALID"]);
    expect(env.grants.peek(issued.id)?.consumedAt).toBe(T0);
  });

  it("W12: option whitelist rejects ownerConfirmed/unknown fields and malformed grantId before any audit or handler", async () => {
    const env = makeEnv("sf-cap-grant-gw-options");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const issued = issueGrant(env);
    const invalidOptions: unknown[] = [
      { scope: "global:read", grantId: issued.grantId, ownerConfirmed: true },
      { scope: "global:read", grantId: issued.grantId, args: {} },
      { scope: "global:read" },
      { scope: "global:read", grantId: "not-a-grant" },
      { scope: "global:read", grantId: 123 },
      null,
    ];
    for (const options of invalidOptions) {
      expectFail(await gateway.executeWithOwnerGrant(id, options as never), "CAPABILITY_INVALID");
    }
    expect(handler).not.toHaveBeenCalled();
    expect(auditRows(env)).toHaveLength(0);
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
  });

  it("W13: existing execute()/executeOwnerConfirmed() paths are unchanged and never touch a grant", async () => {
    const env = makeEnv("sf-cap-grant-gw-unaffected");
    const id = builtinId(env);
    configure(env, id, { allowAuto: true });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const issued = issueGrant(env);
    const auto = expectOk(await gateway.execute(id, { scope: "global:read", now: T0 }));
    expect(auto.outcome).toBe("executed");
    if (auto.outcome === "executed") expect(auto.executedVia).toBe("auto_allowed");
    const confirmed = expectOk(await gateway.executeOwnerConfirmed(id, { scope: "global:read", ownerConfirmed: true, now: T0 }));
    expect(confirmed.executedVia).toBe("owner_confirmed");
    expect(env.grants.peek(issued.id)?.consumedAt).toBeNull();
    expect(auditPairs(env)).toEqual([
      "started:AUTO_ALLOWED", "executed:AUTO_ALLOWED", "started:OWNER_CONFIRMED", "executed:OWNER_CONFIRMED",
    ]);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("W14: a gateway constructed without an explicit grantsStore opens the ledger on the registry handle", async () => {
    const env = makeEnv("sf-cap-grant-gw-default-store");
    const id = builtinId(env);
    configure(env, id);
    const gateway = new CompanionCapabilityGateway({
      registryStore: env.registry,
      invocationsStore: env.invocations,
      handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: safeOutput },
      now: env.clock.now,
      monotonicNowMs: env.clock.ms,
    });
    const issued = issueGrant(env);
    expect(expectOk(await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 })).executedVia).toBe("owner_grant");
  });

  it("W15: result and audit text never contain the grant token or its hash", async () => {
    const env = makeEnv("sf-cap-grant-gw-privacy");
    const id = builtinId(env);
    configure(env, id);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: safeOutput });
    const issued = issueGrant(env);
    const result = await gateway.executeWithOwnerGrant(id, { scope: "global:read", grantId: issued.grantId, now: T0 });
    expect(JSON.stringify(result)).not.toContain(issued.grantId);
    const text = JSON.stringify(auditRows(env));
    expect(text).not.toContain(issued.grantId);
    expect(text).not.toContain(sha256Hex(issued.grantId));
    expect(text).not.toContain("global:read");
  });

  it("W16: grantsStore owner mismatch and missing store shape are rejected at construction", () => {
    const env = makeEnv("sf-cap-grant-gw-ownercheck");
    expect(() => new CompanionCapabilityGateway({
      registryStore: env.registry,
      invocationsStore: env.invocations,
      grantsStore: { getBinding: () => ({ ownerId: "other" }), redeem: () => ({ ok: false }) } as never,
      handlers: {},
    })).toThrow(/owner does not match/i);
    expect(() => new CompanionCapabilityGateway({
      registryStore: env.registry,
      invocationsStore: env.invocations,
      grantsStore: { nope: true } as never,
      handlers: {},
    })).toThrow(/grantsStore is invalid/i);
  });
});
