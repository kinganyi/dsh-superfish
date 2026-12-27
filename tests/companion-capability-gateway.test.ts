/**
 * Phase II P3 — first real zero-egress read-only capability + host-internal Gateway.
 *
 * Every test uses a real temporary SQLite control database (or :memory:) and the real registry /
 * invocation stores. Handlers are synthetic fake readers; no network, filesystem reader, model call,
 * HTTP route, grant token, carrier or production data is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/domain/hashing.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { errResult } from "../src/domain/types.ts";
import type {
  CompanionCapabilityManifest,
  CompanionCapabilityRiskClass,
  CompanionCapabilityEffectKind,
  RegisterCompanionCapabilityInput,
} from "../src/domain/companion-capability-registry.ts";
import type {
  AppendCompanionCapabilityInvocationInput,
  CompanionCapabilityInvocationRecord,
} from "../src/domain/companion-capability-invocation.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import {
  CompanionCapabilityInvocationStore,
  CompanionCapabilityInvocationStoreError,
} from "../src/storage/companion-capability-invocation-store.ts";
import {
  COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
  CompanionCapabilityGateway,
  validateCompanionCapabilityOutput,
  type CompanionCapabilityHandler,
} from "../src/app/companion-capability-gateway.ts";
import {
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  readCompanionBuiltinSystemStatus,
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

const OWNER = "owner-cap-gw";
const T0 = "2026-12-22T10:00:00.000Z";
const MIGRATION_NAME = "0032_v47_companion_capability_invocations.sql";
const OWNER_CONFIRM_MIGRATION_NAME = "0033_v48_companion_capability_owner_confirm.sql";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(tag = "sf-cap-gw"): string {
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

function expectFail(result: DomainResult<unknown>, code: string): { reasonCode?: string; auditId?: string; startedAuditId?: string } {
  expect(result.ok).toBe(false);
  if (result.ok) return {};
  expect(result.code).toBe(code);
  expect(result.effects).toEqual([]);
  return (result.detail ?? {}) as { reasonCode?: string; auditId?: string; startedAuditId?: string };
}

interface Env {
  readonly dir: string;
  readonly db: SqlDatabase;
  readonly clock: Clock;
  readonly registry: CompanionCapabilityRegistryStore;
  readonly invocations: CompanionCapabilityInvocationStore;
}

function makeEnv(tag = "sf-cap-gw", registerBuiltin = true): Env {
  const dir = tempDir(tag);
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => {
    try { db.close(); } catch { /* already closed */ }
  });
  const clock = makeClock();
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  if (registerBuiltin) {
    const registered = registerCompanionBuiltinCapabilities(registry);
    if (!registered.ok) throw new Error(`builtin registration failed: ${registered.code}`);
  }
  const invocations = new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now });
  return { dir, db, clock, registry, invocations };
}

function configure(
  env: Env,
  capabilityId: string,
  overrides: Record<string, unknown> = {},
): void {
  const result = env.registry.configureCapabilityOwner({
    capabilityId,
    enabled: true,
    allowAuto: true,
    allowedScopes: ["global:read"],
    now: env.clock.now(),
    ...overrides,
  });
  if (!result.ok) throw new Error(`configure failed: ${result.code}: ${result.message}`);
}

function makeGateway(env: Env, handlers: Record<string, CompanionCapabilityHandler>): CompanionCapabilityGateway {
  return new CompanionCapabilityGateway({
    registryStore: env.registry,
    invocationsStore: env.invocations,
    handlers,
    now: env.clock.now,
    monotonicNowMs: env.clock.ms,
  });
}

function builtinId(env: Env): string {
  const manifest = env.registry.listCapabilities().find((m) => m.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY);
  if (!manifest) throw new Error("builtin manifest missing");
  return manifest.id;
}

const safeOutput = (): { service: "superfish"; companion: string; readOnly: true } =>
  ({ service: "superfish", companion: "online", readOnly: true });

function rows(env: Env, capabilityId?: string): Array<Record<string, unknown>> {
  if (capabilityId === undefined) {
    return env.db.prepare("SELECT * FROM sf_companion_capability_invocations ORDER BY seq ASC").all();
  }
  return env.db.prepare(
    "SELECT * FROM sf_companion_capability_invocations WHERE capability_id=? ORDER BY seq ASC",
  ).all(capabilityId);
}

function rowText(rowsList: Array<Record<string, unknown>>): string {
  return JSON.stringify(rowsList);
}

function genericManifest(overrides: Partial<RegisterCompanionCapabilityInput> = {}): RegisterCompanionCapabilityInput {
  return {
    sourceId: "superfish",
    toolName: "fixture.read_status",
    displayName: "测试只读能力",
    description: "测试夹具，不访问任何真实数据",
    source: "superfish",
    sourceRef: "builtin://fixture",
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

// ── Migration / schema ───────────────────────────────────────────────────────────────────────

describe("migrations 0032/0033 (control v35 after 0035) — append-only capability invocation audit", () => {
  it("M1: manifest is control v35 / 48 SQL files with 0035 last; fresh DB migrates cleanly", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[31]!.name).toBe(MIGRATION_NAME);
    expect(control[31]!.version).toBe(32);
    expect(control[32]!.name).toBe(OWNER_CONFIRM_MIGRATION_NAME);
    expect(control[32]!.version).toBe(33);
    expect(control[33]!.name).toBe("0034_v49_companion_proposal_dismissals.sql");
    expect(control[33]!.version).toBe(34);
    expect(control[34]!.name).toBe("0035_v50_companion_summary_auto_policy.sql");
    expect(control[35]!.name).toBe("0036_v51_companion_forgotten_messages.sql");
    expect(control[36]!.name).toBe("0037_v52_companion_self_taints.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[35]!.version).toBe(36);
    expect(control[36]!.version).toBe(37);
    expect(control[37]!.version).toBe(38);
    expect(control[37]!.version).toBe(38);
    expect(control[34]!.version).toBe(35);
    expect(control[30]!.name).toBe("0031_v46_companion_record_validity.sql");
    expect(loadMigrations("memory")).toHaveLength(10);
    expect(loadMigrations("corpus")).toHaveLength(4);
    expect(control.length + 10 + 4).toBe(ALL_MIGRATION_COUNT);

    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=32").get())
      .toEqual({ name: MIGRATION_NAME, checksum: control[31]!.checksum });
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=33").get())
      .toEqual({ name: OWNER_CONFIRM_MIGRATION_NAME, checksum: control[32]!.checksum });
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=34").get())
      .toEqual({ name: control[33]!.name, checksum: control[33]!.checksum });
  });

  it("M2: a real v31 database upgrades to v34 losslessly; registry rows stay identical and audit starts empty", () => {
    const dir = tempDir("sf-cap-gw-upgrade");
    const file = join(dir, "control.sqlite");
    const raw = openSqlite(file);
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 31)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_capability_owner_binding(singleton,owner_id,bound_at) VALUES (1,?,?)",
    ).run("owner-legacy", T0);
    raw.prepare(`
      INSERT INTO sf_companion_capability_registry(
        id,stable_key,source_id,tool_name,display_name,description,source,source_ref,
        risk_class,effect_kind,idempotent,risk_floor,tool_provider,input_schema_json,
        input_schema_digest,args_digest_required,enabled,production_ready,registered_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      "cp_legacy", "superfish:legacy.read", "superfish", "legacy.read", "旧只读能力", "旧描述",
      "superfish", "builtin://legacy", "read", "none_read", 1, "auto_allowed_candidate",
      "host_gateway", '{"type":"object"}', sha256Hex('{"type":"object"}'), 1, 1, 1, T0, T0,
    );
    raw.prepare(`
      INSERT INTO sf_companion_capability_owner_configs(
        capability_id,config_version,owner_id,enabled,allow_auto,allowed_scopes_json,budget_json,
        expires_at,note,configured_at,configured_by_kind,configured_by_id
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run("cp_legacy", 1, "owner-legacy", 1, 1, '["global:read"]', null, null, null, T0, "owner", "owner-legacy");
    raw.prepare(`
      INSERT INTO sf_companion_capability_audit(actor_kind,actor_id,action,capability_id,target_version,reason,at)
      VALUES ('host','registry','register','cp_legacy',1,NULL,?)
    `).run(T0);
    const oldTables = [
      "sf_companion_capability_owner_binding", "sf_companion_capability_registry",
      "sf_companion_capability_owner_configs", "sf_companion_capability_audit",
    ];
    const before = Object.fromEntries(oldTables.map((table) => [table, raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    expect(Number(raw.prepare("PRAGMA user_version").get()?.user_version)).toBe(31);
    raw.close();

    const db = openSqlite(file);
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(31), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const table of oldTables) {
      expect(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).toEqual(before[table]);
    }
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_capability_invocations").get()?.n)).toBe(0);
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=32").get())
      .toEqual({ name: MIGRATION_NAME, checksum: all[31]!.checksum });
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=33").get())
      .toEqual({ name: OWNER_CONFIRM_MIGRATION_NAME, checksum: all[32]!.checksum });
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=34").get())
      .toEqual({ name: all[33]!.name, checksum: all[33]!.checksum });
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("M3: invocation table columns are a closed metadata whitelist; indexes and append-only triggers exist", () => {
    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    ensureMigrations(db, "control");
    const columns = db.prepare("PRAGMA table_info(sf_companion_capability_invocations)").all().map((r) => String(r.name));
    expect(columns).toEqual([
      "seq", "id", "attempt_id", "capability_id", "owner_id", "config_version", "outcome",
      "reason_code", "started_at", "ended_at", "duration_ms", "args_digest", "result_digest", "result_bytes",
    ]);
    for (const forbidden of ["output", "output_json", "result", "raw_args", "args", "args_json", "token", "secret", "error", "error_message"]) {
      expect(columns).not.toContain(forbidden);
    }
    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sf_companion_capability_invocations' ORDER BY name",
    ).all().map((r) => String(r.name));
    expect(triggers).toEqual([
      "trg_sf_companion_capability_invocations_insert_guard",
      "trg_sf_companion_capability_invocations_no_delete",
      "trg_sf_companion_capability_invocations_no_update",
    ]);
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='sf_companion_capability_invocations' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map((r) => String(r.name));
    expect(indexes).toEqual(expect.arrayContaining([
      "idx_sf_companion_capability_invocations_budget",
      "idx_sf_companion_capability_invocations_capability_time",
      "idx_sf_companion_capability_invocations_started",
      "idx_sf_companion_capability_invocations_terminal",
    ]));
  });

  it("M4: UPDATE/DELETE triggers reject mutation; insert guards reject forged provenance and mismatched terminal events", () => {
    const env = makeEnv("sf-cap-gw-guards");
    const id = builtinId(env);
    configure(env, id);
    const started = expectOk(env.invocations.append({
      capabilityId: id, configVersion: 1, outcome: "started", reasonCode: "AUTO_ALLOWED",
      startedAt: T0, argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
    }));
    expect(started.id).toBe(started.attemptId);
    expect(() => env.db.prepare("UPDATE sf_companion_capability_invocations SET reason_code='DISABLED' WHERE id=?").run(started.id))
      .toThrow(/append-only/i);
    expect(() => env.db.prepare("DELETE FROM sf_companion_capability_invocations WHERE id=?").run(started.id))
      .toThrow(/append-only/i);

    const executed = expectOk(env.invocations.append({
      attemptId: started.attemptId, capabilityId: id, configVersion: 1, outcome: "executed",
      reasonCode: "AUTO_ALLOWED", startedAt: T0, endedAt: T0, durationMs: 0,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST, resultDigest: sha256Hex("{}"), resultBytes: 2,
    }));
    expect(executed.attemptId).toBe(started.attemptId);
    expect(executed.id).not.toBe(started.id);
    expect(() => env.db.prepare("UPDATE sf_companion_capability_invocations SET outcome='error' WHERE id=?").run(executed.id))
      .toThrow(/append-only/i);
    expect(() => env.db.prepare("DELETE FROM sf_companion_capability_invocations").run()).toThrow(/append-only/i);
    // Second terminal row for the same attempt is rejected by the unique partial index.
    const duplicate = env.invocations.append({
      attemptId: started.attemptId, capabilityId: id, configVersion: 1, outcome: "executed",
      reasonCode: "AUTO_ALLOWED", startedAt: T0, endedAt: T0, durationMs: 0,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST, resultDigest: sha256Hex("{}"), resultBytes: 2,
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.code).toBe("INVOCATION_INVALID");
    // Raw forged inserts are rejected by the DB guard / CHECK constraints.
    expect(() => env.db.prepare(`
      INSERT INTO sf_companion_capability_invocations(
        id,attempt_id,capability_id,owner_id,config_version,outcome,reason_code,started_at,ended_at,duration_ms,args_digest,result_digest,result_bytes
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run("ci_forged", "ci_forged", id, "other-owner", 1, "denied", "DISABLED", T0, T0, 0, "a".repeat(64), null, null))
      .toThrow(/invalid companion capability invocation audit/i);
    expect(() => env.db.prepare(`
      INSERT INTO sf_companion_capability_invocations(
        id,attempt_id,capability_id,owner_id,config_version,outcome,reason_code,started_at,ended_at,duration_ms,args_digest,result_digest,result_bytes
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run("ci_bad_reason", "ci_bad_reason", id, OWNER, 1, "denied", "SOMETHING_ELSE", T0, T0, 0, "a".repeat(64), null, null))
      .toThrow(/invalid companion capability invocation audit/i);
    expect(rows(env).map((r) => r.outcome)).toEqual(["started", "executed"]);
  });

  it("M5: invocation store rejects logical invalid inputs without writing and lists newest first", () => {
    const env = makeEnv("sf-cap-gw-store");
    const id = builtinId(env);
    configure(env, id);
    const before = rows(env).length;
    const invalidExecuted = env.invocations.append({
      attemptId: "ci_missing", capabilityId: id, configVersion: 1, outcome: "executed",
      reasonCode: "AUTO_ALLOWED", startedAt: T0, endedAt: T0, durationMs: 0,
      argsDigest: "a".repeat(64), resultDigest: "b".repeat(64), resultBytes: 2,
    });
    expect(invalidExecuted.ok).toBe(false);
    if (!invalidExecuted.ok) expect(invalidExecuted.code).toBe("INVOCATION_INVALID");
    const oversized = env.invocations.append({
      capabilityId: id, configVersion: 1, outcome: "budget_exceeded", reasonCode: "BUDGET_EXCEEDED",
      startedAt: T0, endedAt: T0, durationMs: 0, argsDigest: "a".repeat(64), resultDigest: null, resultBytes: 4097,
    });
    expect(oversized.ok).toBe(false);
    expect(rows(env)).toHaveLength(before);

    const started = expectOk(env.invocations.append({
      capabilityId: id, configVersion: 1, outcome: "started", reasonCode: "AUTO_ALLOWED",
      startedAt: T0, argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
    }));
    expectOk(env.invocations.append({
      attemptId: started.attemptId, capabilityId: id, configVersion: 1, outcome: "executed",
      reasonCode: "AUTO_ALLOWED", startedAt: T0, endedAt: T0, durationMs: 0,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST, resultDigest: sha256Hex("{}"), resultBytes: 2,
    }));
    const listed = env.invocations.listInvocations({ capabilityId: id, outcome: "executed" });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ outcome: "executed", resultBytes: 2, resultDigest: sha256Hex("{}") });
    expect(env.invocations.countExecutedInWindow(id, "2026-12-22T09:59:59.999Z", T0)).toBe(1);
    expect(env.invocations.countExecutedInWindow(id, T0, T0)).toBe(0);
  });

  it("M6: migration 0033 guard accepts OWNER_CONFIRMED started/executed rows, requires matching provenance and rejects forged reasons", () => {
    const env = makeEnv("sf-cap-gw-confirm-guard");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const started = expectOk(env.invocations.append({
      capabilityId: id, configVersion: 1, outcome: "started", reasonCode: "OWNER_CONFIRMED",
      startedAt: T0, argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
    }));
    // A terminal executed row must match the started row's provenance marker.
    const mismatched = env.invocations.append({
      attemptId: started.attemptId, capabilityId: id, configVersion: 1, outcome: "executed",
      reasonCode: "AUTO_ALLOWED", startedAt: T0, endedAt: T0, durationMs: 0,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST, resultDigest: sha256Hex("{}"), resultBytes: 2,
    });
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.code).toBe("INVOCATION_INVALID");
    const executed = expectOk(env.invocations.append({
      attemptId: started.attemptId, capabilityId: id, configVersion: 1, outcome: "executed",
      reasonCode: "OWNER_CONFIRMED", startedAt: T0, endedAt: T0, durationMs: 0,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST, resultDigest: sha256Hex("{}"), resultBytes: 2,
    }));
    expect(executed.reasonCode).toBe("OWNER_CONFIRMED");
    // The owner-confirm marker is only a provenance marker for started/executed, never a decision.
    for (const [outcome, reasonCode] of [
      ["approval_required", "OWNER_CONFIRMED"],
      ["denied", "OWNER_CONFIRMED"],
      ["budget_exceeded", "OWNER_CONFIRMED"],
    ] as const) {
      const forged = env.invocations.append({
        capabilityId: id, configVersion: 1, outcome, reasonCode, startedAt: T0, endedAt: T0, durationMs: 0,
        argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
      } as never);
      expect(forged.ok, `${outcome}/${reasonCode}`).toBe(false);
    }
    // Raw SQL cannot inject an owner-confirmed executed row without its started row.
    expect(() => env.db.prepare(`
      INSERT INTO sf_companion_capability_invocations(
        id,attempt_id,capability_id,owner_id,config_version,outcome,reason_code,started_at,ended_at,duration_ms,args_digest,result_digest,result_bytes
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run("ci_orphan", "ci_orphan", id, OWNER, 1, "executed", "OWNER_CONFIRMED", T0, T0, 0, "a".repeat(64), "b".repeat(64), 2))
      .toThrow(/invalid companion capability invocation audit/i);
    expect(rows(env).map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "started:OWNER_CONFIRMED", "executed:OWNER_CONFIRMED",
    ]);
  });
});

// ── Built-in manifest / policy gates ───────────────────────────────────────────────────────────

describe("built-in read-only capability and Gateway policy gates", () => {
  it("G1: built-in manifest registration is idempotent, single, safe and declares no arguments", () => {
    const env = makeEnv("sf-cap-gw-builtin");
    const first = registerCompanionBuiltinCapabilities(env.registry);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const manifest: CompanionCapabilityManifest = first.data;
    expect(manifest).toMatchObject({
      stableKey: COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
      displayName: "SuperFish 运行状态（只读）",
      description: "读取SuperFish本机安全状态摘要，不查询项目/聊天正文、不访问网络",
      source: "superfish",
      sourceRef: "builtin://system-status",
      riskClass: "read",
      effectKind: "none_read",
      idempotent: true,
      productionReady: true,
      enabled: true,
      riskFloor: "auto_allowed_candidate",
      toolProvider: "host_gateway",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    });
    expect(env.registry.listCapabilities()).toHaveLength(1);
    expect(first.data.stableKey).toBe("superfish:builtin.system_status.v1");
    expect(env.registry.getOwnerConfig(manifest.id)).toBeNull();
    expect(env.registry.resolveCapabilityPolicy(manifest.id, { scope: "global:read", now: T0 }))
      .toMatchObject({ outcome: "deny", autoAllowed: false, approvalRequired: true, configVersion: 0 });
    // A second host boot re-registers identical content: same manifest, no extra rows/audit.
    const second = registerCompanionBuiltinCapabilities(env.registry);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.data).toEqual(manifest);
    expect(env.registry.listCapabilities()).toHaveLength(1);
    expect(env.registry.listAudit().filter((e) => e.action === "register")).toHaveLength(1);
  });

  it("G2: unconfigured owner policy denies; Gateway audits denied and never calls the handler", async () => {
    const env = makeEnv("sf-cap-gw-unconfigured");
    const id = builtinId(env);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.execute(id, { scope: "global:read" });
    const detail = expectFail(result, "CAPABILITY_DENIED");
    expect(detail.reasonCode).toBe("DISABLED");
    expect(typeof detail.auditId).toBe("string");
    expect(handler).not.toHaveBeenCalled();
    const audit = rows(env);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      id: detail.auditId, capability_id: id, owner_id: OWNER, config_version: 0,
      outcome: "denied", reason_code: "DISABLED", result_digest: null, result_bytes: null,
    });
    expect(audit[0]!.ended_at).not.toBeNull();
    expect(audit[0]!.duration_ms).toBe(0);
  });

  it("G3: owner_confirm (allowAuto=false) returns approval_required and never executes", async () => {
    const env = makeEnv("sf-cap-gw-confirm");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.execute(id, { scope: "global:read" });
    const data = expectOk(result);
    expect(data.outcome).toBe("approval_required");
    expect(typeof data.auditId).toBe("string");
    expect("output" in data).toBe(false);
    expect(handler).not.toHaveBeenCalled();
    const audit = rows(env);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      id: data.auditId, config_version: 1, outcome: "approval_required",
      reason_code: "OWNER_CONFIRM_REQUIRED", result_digest: null, result_bytes: null, duration_ms: 0,
    });
  });

  it("G4: a wrong requested scope is denied and audited", async () => {
    const env = makeEnv("sf-cap-gw-scope");
    const id = builtinId(env);
    configure(env, id, { allowedScopes: ["global:read"] });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const detail = expectFail(await gateway.execute(id, { scope: "project:read" }), "CAPABILITY_DENIED");
    expect(detail.reasonCode).toBe("SCOPE_DENIED");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(1);
    expect(rows(env)[0]).toMatchObject({ outcome: "denied", reason_code: "SCOPE_DENIED", config_version: 1 });
  });

  it("G5: an expired owner policy is denied and audited", async () => {
    const env = makeEnv("sf-cap-gw-expired");
    const id = builtinId(env);
    const expiresAt = new Date(Date.parse(T0) + 60_000).toISOString();
    configure(env, id, { expiresAt });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    env.clock.advanceMs(60_000);
    const detail = expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_DENIED");
    expect(detail.reasonCode).toBe("EXPIRED");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)[0]).toMatchObject({ outcome: "denied", reason_code: "EXPIRED", config_version: 1 });
  });

  it("G6: an owner-disabled policy is denied", async () => {
    const env = makeEnv("sf-cap-gw-owner-off");
    const id = builtinId(env);
    configure(env, id, { enabled: false });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const detail = expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_DENIED");
    expect(detail.reasonCode).toBe("DISABLED");
    expect(handler).not.toHaveBeenCalled();
  });

  it("G7: a manifest disabled by the host is denied even with auto config", async () => {
    const env = makeEnv("sf-cap-gw-manifest-off", false);
    const reg = env.registry.registerCapability(genericManifest({ toolName: "fixture.off", enabled: false }));
    if (!reg.ok) throw new Error(reg.code);
    configure(env, reg.data.id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [reg.data.stableKey]: handler });
    const detail = expectFail(await gateway.execute(reg.data.id, { scope: "global:read" }), "CAPABILITY_DENIED");
    expect(detail.reasonCode).toBe("DISABLED");
    expect(handler).not.toHaveBeenCalled();
  });

  it("G8: a manifest not marked productionReady is denied", async () => {
    const env = makeEnv("sf-cap-gw-not-ready", false);
    const reg = env.registry.registerCapability(genericManifest({ toolName: "fixture.not_ready", productionReady: false }));
    if (!reg.ok) throw new Error(reg.code);
    configure(env, reg.data.id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [reg.data.stableKey]: handler });
    const detail = expectFail(await gateway.execute(reg.data.id, { scope: "global:read" }), "CAPABILITY_DENIED");
    expect(detail.reasonCode).toBe("CAPABILITY_NOT_ENABLED");
    expect(handler).not.toHaveBeenCalled();
  });

  it("G9: empty and wildcard scopes never match a configured exact scope", async () => {
    const env = makeEnv("sf-cap-gw-wildcard");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    for (const scope of ["", "*", "global:*", "global:read "]) {
      const detail = expectFail(await gateway.execute(id, { scope }), "CAPABILITY_DENIED");
      expect(detail.reasonCode).toBe("SCOPE_DENIED");
    }
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(4);
    expect(rows(env).every((r) => r.outcome === "denied" && r.reason_code === "SCOPE_DENIED")).toBe(true);
  });

  it("G10: unknown capabilities are rejected without audit; malformed ids are invalid", async () => {
    const env = makeEnv("sf-cap-gw-unknown");
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expectFail(await gateway.execute("cp_missing", { scope: "global:read" }), "CAPABILITY_NOT_FOUND");
    expectFail(await gateway.execute("not-a-capability", { scope: "global:read" }), "CAPABILITY_INVALID");
    expectFail(await gateway.execute("", { scope: "global:read" }), "CAPABILITY_INVALID");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(0);
  });

  it("G11: request shape is strict — args, ownerConfirmed and bad scope/now are rejected before audit", async () => {
    const env = makeEnv("sf-cap-gw-shape");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expectFail(await gateway.execute(id, { scope: "global:read", ownerConfirmed: true } as never), "CAPABILITY_INVALID");
    expectFail(await gateway.execute(id, { scope: "global:read", args: { secret: "sk-should-not-exist" } } as never), "CAPABILITY_INVALID");
    expectFail(await gateway.execute(id, { scope: 42 } as never), "CAPABILITY_INVALID");
    expectFail(await gateway.execute(id, { scope: "global:read", now: "yesterday" }), "CAPABILITY_INVALID");
    expectFail(await gateway.execute(id, null as never), "CAPABILITY_INVALID");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(0);
  });

  it("G12: an owner_confirm capability never escalates through an ownerConfirmed flag or any field", async () => {
    const env = makeEnv("sf-cap-gw-no-escalate");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const detail = expectFail(
      await gateway.execute(id, { scope: "global:read", ownerConfirmed: true } as never),
      "CAPABILITY_INVALID",
    );
    expect(detail.reasonCode).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    // Even without the forged field, owner_confirm is only approval_required (covered by G3).
    const plain = expectOk(await gateway.execute(id, { scope: "global:read" }));
    expect(plain.outcome).toBe("approval_required");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env).map((r) => r.outcome)).toEqual(["approval_required"]);
  });
});

// ── Execution, output safety, audit failures ───────────────────────────────────────────────────

describe("Gateway execution, safe output and append-only audit semantics", () => {
  it("E1: auto_allowed executes once, returns only safe output and writes started + executed audit", async () => {
    const env = makeEnv("sf-cap-gw-exec");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.execute(id, { scope: "global:read" });
    const data = expectOk(result);
    expect(data.outcome).toBe("executed");
    if (data.outcome !== "executed") return;
    expect(data.output).toEqual({ service: "superfish", companion: "online", readOnly: true });
    expect(Object.isFrozen(data.output)).toBe(true);
    expect("ownerId" in data).toBe(false);
    expect(JSON.stringify(result)).not.toContain(OWNER);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith();

    const audit = rows(env);
    expect(audit.map((r) => r.outcome)).toEqual(["started", "executed"]);
    expect(audit[0]).toMatchObject({
      id: audit[0]!.attempt_id, outcome: "started", reason_code: "AUTO_ALLOWED",
      capability_id: id, owner_id: OWNER, config_version: 1,
      ended_at: null, duration_ms: null, result_digest: null, result_bytes: null,
      args_digest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
      started_at: T0,
    });
    const canonical = '{"companion":"online","readOnly":true,"service":"superfish"}';
    expect(audit[1]).toMatchObject({
      id: data.auditId, attempt_id: audit[0]!.attempt_id, outcome: "executed", reason_code: "AUTO_ALLOWED",
      capability_id: id, owner_id: OWNER, config_version: 1,
      started_at: T0, ended_at: T0, duration_ms: data.durationMs,
      result_digest: sha256Hex(canonical), result_bytes: Buffer.byteLength(canonical, "utf8"),
      args_digest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
    });
    expect(audit[1]!.id).not.toBe(audit[0]!.id);
    expect(data.durationMs).toBe(0);
    // Audit rows contain hashes/counters only, never the output text.
    expect(rowText(audit)).not.toContain('"companion":"online"');
    expect(rowText(audit)).not.toContain("online");
  });

  it("E2: a handler exception writes error (never executed) and leaks no raw error text", async () => {
    const env = makeEnv("sf-cap-gw-throw");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(() => { throw new Error("RAW_HANDLER_ERROR sk-secret123 Bearer abcdefghijkl"); });
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.execute(id, { scope: "global:read" });
    const detail = expectFail(result, "CAPABILITY_EXECUTION_FAILED");
    expect(detail.reasonCode).toBe("HANDLER_ERROR");
    expect(typeof detail.auditId).toBe("string");
    expect(JSON.stringify(result)).not.toMatch(/RAW_HANDLER_ERROR|sk-secret123|Bearer|abcdefghijkl/);
    expect(handler).toHaveBeenCalledTimes(1);
    const audit = rows(env);
    expect(audit.map((r) => r.outcome)).toEqual(["started", "error"]);
    expect(audit[1]).toMatchObject({
      id: detail.auditId, outcome: "error", reason_code: "HANDLER_ERROR",
      attempt_id: audit[0]!.attempt_id, result_digest: null, result_bytes: null,
    });
    expect(rowText(audit)).not.toMatch(/RAW_HANDLER_ERROR|sk-secret123|Bearer|abcdefghijkl/);
  });

  it("E3: non-plain / array handler output is rejected with OUTPUT_INVALID and zero executed rows", async () => {
    const env = makeEnv("sf-cap-gw-output-shape");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(() => [1, 2, 3]);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const detail = expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_OUTPUT_REJECTED");
    expect(detail.reasonCode).toBe("OUTPUT_INVALID");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows(env).map((r) => r.outcome)).toEqual(["started", "error"]);
    expect(rows(env)[1]).toMatchObject({ reason_code: "OUTPUT_INVALID", result_digest: null, result_bytes: null });
    expect(validateCompanionCapabilityOutput(null).ok).toBe(false);
    expect(validateCompanionCapabilityOutput(new Date()).ok).toBe(false);
    expect(validateCompanionCapabilityOutput({ service: "other", readOnly: true }).ok).toBe(false);
    expect(validateCompanionCapabilityOutput({ service: "superfish", readOnly: false }).ok).toBe(false);
    expect(validateCompanionCapabilityOutput(safeOutput()).ok).toBe(true);
  });

  it("E4: output with unknown keys (token/secret/status injection) is rejected", async () => {
    const env = makeEnv("sf-cap-gw-output-keys");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(() => ({ service: "superfish", readOnly: true, token: "tok-secret", secret: "nope", status: "ok" }));
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.execute(id, { scope: "global:read" });
    const detail = expectFail(result, "CAPABILITY_OUTPUT_REJECTED");
    expect(detail.reasonCode).toBe("OUTPUT_INVALID");
    expect(JSON.stringify(result)).not.toMatch(/tok-secret|token|secret/);
    expect(rowText(rows(env))).not.toMatch(/tok-secret|nope/);
    expect(rows(env).map((r) => r.outcome)).toEqual(["started", "error"]);
  });

  it("E5: secret-shaped output strings are rejected and never persisted or returned", async () => {
    const env = makeEnv("sf-cap-gw-output-secret");
    const id = builtinId(env);
    configure(env, id);
    const secret = "sk-live-supersecret12345";
    const bearer = "Bearer abcdefghijklmnopqrstuvwxyz";
    const handler = vi.fn(() => ({ service: "superfish", readOnly: true, companion: secret, status: bearer, version: "xoxb-1234567890-abcdef" }));
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.execute(id, { scope: "global:read" });
    const detail = expectFail(result, "CAPABILITY_OUTPUT_REJECTED");
    expect(detail.reasonCode).toBe("OUTPUT_INVALID");
    expect(JSON.stringify(result)).not.toMatch(/sk-live|Bearer|xoxb/);
    expect(rowText(rows(env))).not.toMatch(/sk-live|Bearer|xoxb/);
    expect(rows(env)[1]).toMatchObject({ reason_code: "OUTPUT_INVALID", result_digest: null, result_bytes: null });
  });

  it("E6: canonical output over 4096 UTF-8 bytes is rejected with OUTPUT_TOO_LARGE", async () => {
    const env = makeEnv("sf-cap-gw-output-big");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(() => ({ service: "superfish", readOnly: true, version: "v".repeat(4096) }));
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const detail = expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_OUTPUT_REJECTED");
    expect(detail.reasonCode).toBe("OUTPUT_TOO_LARGE");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows(env).map((r) => r.outcome)).toEqual(["started", "error"]);
    expect(rows(env)[1]).toMatchObject({ reason_code: "OUTPUT_TOO_LARGE", result_digest: null, result_bytes: null });
  });

  it("E7: repeated executions each get independent attempts and audit rows", async () => {
    const env = makeEnv("sf-cap-gw-repeat");
    const id = builtinId(env);
    configure(env, id, { budget: null });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const first = expectOk(await gateway.execute(id, { scope: "global:read" }));
    const second = expectOk(await gateway.execute(id, { scope: "global:read" }));
    if (first.outcome !== "executed" || second.outcome !== "executed") throw new Error("expected executed");
    expect(handler).toHaveBeenCalledTimes(2);
    const audit = rows(env);
    expect(audit.map((r) => r.outcome)).toEqual(["started", "executed", "started", "executed"]);
    expect(new Set(audit.map((r) => r.id)).size).toBe(4);
    expect(new Set(audit.map((r) => r.attempt_id)).size).toBe(2);
    expect(audit[0]!.attempt_id).not.toBe(audit[2]!.attempt_id);
    expect(first.auditId).not.toBe(second.auditId);
  });

  it("E8: whitelisted optional version/status/companion fields are accepted and copied safely", async () => {
    const env = makeEnv("sf-cap-gw-version");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(() => ({ service: "superfish", companion: "online", status: "ok", readOnly: true, version: "2.11.0" }));
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const data = expectOk(await gateway.execute(id, { scope: "global:read" }));
    expect(data.outcome).toBe("executed");
    if (data.outcome !== "executed") return;
    expect(data.output).toEqual({ service: "superfish", companion: "online", status: "ok", readOnly: true, version: "2.11.0" });
    expect(readCompanionBuiltinSystemStatus()).toEqual({ service: "superfish", companion: "online", readOnly: true });
    expect(Object.keys(data.output).every((key) => (["service", "companion", "status", "readOnly", "version"] as string[]).includes(key))).toBe(true);
  });
});

// ── Budget ─────────────────────────────────────────────────────────────────────────────────────

describe("Gateway budget (sliding window over successful executions only)", () => {
  it("B1: max 1 call / 60s — first executes, second is budget_exceeded with zero handler, window then slides", async () => {
    const env = makeEnv("sf-cap-gw-budget");
    const id = builtinId(env);
    configure(env, id, { budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expect(expectOk(await gateway.execute(id, { scope: "global:read" })).outcome).toBe("executed");
    env.clock.advanceMs(30_000);
    const denied = expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_BUDGET_EXCEEDED");
    expect(denied.reasonCode).toBe("BUDGET_EXCEEDED");
    expect(typeof denied.auditId).toBe("string");
    expect(handler).toHaveBeenCalledTimes(1);
    let audit = rows(env);
    expect(audit.map((r) => r.outcome)).toEqual(["started", "executed", "budget_exceeded"]);
    expect(audit[2]).toMatchObject({
      id: denied.auditId, outcome: "budget_exceeded", reason_code: "BUDGET_EXCEEDED",
      config_version: 1, started_at: "2026-12-22T10:00:30.000Z", result_digest: null, result_bytes: null,
    });
    // A budget refusal must not itself consume budget; after the window slides the call succeeds.
    env.clock.advanceMs(30_000);
    expect(expectOk(await gateway.execute(id, { scope: "global:read" })).outcome).toBe("executed");
    expect(handler).toHaveBeenCalledTimes(2);
    audit = rows(env);
    expect(audit.filter((r) => r.outcome === "executed")).toHaveLength(2);
    expect(audit.filter((r) => r.outcome === "budget_exceeded")).toHaveLength(1);
  });

  it("B2: failed handler attempts are not counted as executed and do not consume the budget", async () => {
    const env = makeEnv("sf-cap-gw-budget-fail");
    const id = builtinId(env);
    configure(env, id, { budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    let shouldThrow = true;
    const handler = vi.fn(() => {
      if (shouldThrow) throw new Error("first attempt fails");
      return safeOutput();
    });
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_EXECUTION_FAILED");
    shouldThrow = false;
    expect(expectOk(await gateway.execute(id, { scope: "global:read" })).outcome).toBe("executed");
    expect(handler).toHaveBeenCalledTimes(2);
    const audit = rows(env);
    expect(audit.map((r) => r.outcome)).toEqual(["started", "error", "started", "executed"]);
  });

  it("B3: a failed budget_exceeded audit write returns audit failure with zero handler calls", async () => {
    const env = makeEnv("sf-cap-gw-budget-audit");
    const id = builtinId(env);
    configure(env, id, { budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expectOk(await gateway.execute(id, { scope: "global:read" }));
    env.clock.advanceMs(10_000);
    const spy = vi.spyOn(env.invocations, "append").mockReturnValueOnce(
      errResult("INVOCATION_STORAGE_FAILED", "injected audit failure"),
    );
    expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_AUDIT_FAILED");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows(env).map((r) => r.outcome)).toEqual(["started", "executed"]);
  });

  it("B4: concurrent calls are serialized per capability so max 1 cannot be oversubscribed by a race", async () => {
    const env = makeEnv("sf-cap-gw-budget-race");
    const id = builtinId(env);
    configure(env, id, { budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    const handler = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return safeOutput();
    });
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const [first, second] = await Promise.all([
      gateway.execute(id, { scope: "global:read" }),
      gateway.execute(id, { scope: "global:read" }),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (first.ok) expect(first.data.outcome).toBe("executed");
    if (!second.ok) {
      expect(second.code).toBe("CAPABILITY_BUDGET_EXCEEDED");
      expect(second.detail).toMatchObject({ reasonCode: "BUDGET_EXCEEDED" });
    }
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows(env).map((r) => r.outcome)).toEqual(["started", "executed", "budget_exceeded"]);
  });
});

// ── Audit failure / isolation ──────────────────────────────────────────────────────────────────

describe("Gateway audit failure fail-closed and owner isolation", () => {
  it("A1: if the pre-execution started audit cannot be written, the handler is never called", async () => {
    const env = makeEnv("sf-cap-gw-audit-start");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    vi.spyOn(env.invocations, "append").mockReturnValueOnce(
      errResult("INVOCATION_STORAGE_FAILED", "injected audit failure"),
    );
    const result = await gateway.execute(id, { scope: "global:read" });
    expectFail(result, "CAPABILITY_AUDIT_FAILED");
    expect(JSON.stringify(result)).not.toMatch(/injected|sk-|Bearer/);
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(0);
  });

  it("A2: if the terminal executed audit cannot be written, output is withheld and no executed row exists", async () => {
    const env = makeEnv("sf-cap-gw-audit-end");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const original = env.invocations.append.bind(env.invocations);
    const spy = vi.spyOn(env.invocations, "append");
    spy.mockImplementationOnce((input: AppendCompanionCapabilityInvocationInput) => original(input));
    spy.mockImplementationOnce(() => errResult("INVOCATION_STORAGE_FAILED", "injected audit failure"));
    const result = await gateway.execute(id, { scope: "global:read" });
    const detail = expectFail(result, "CAPABILITY_AUDIT_FAILED");
    expect(typeof detail.startedAuditId).toBe("string");
    expect(result.ok ? result.data : null).toBeNull();
    expect(JSON.stringify(result)).not.toContain('"output"');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(2);
    const audit = rows(env);
    expect(audit.map((r) => r.outcome)).toEqual(["started"]);
    expect(audit.some((r) => r.outcome === "executed")).toBe(false);
  });

  it("A3: owner binding mismatches and bindingless invocation stores are rejected", () => {
    const env = makeEnv("sf-cap-gw-owner");
    expect(() => new CompanionCapabilityInvocationStore(env.db, { ownerId: "other-owner", now: env.clock.now }))
      .toThrow(CompanionCapabilityInvocationStoreError);
    try {
      new CompanionCapabilityInvocationStore(env.db, { ownerId: "other-owner", now: env.clock.now });
    } catch (error) {
      expect((error as CompanionCapabilityInvocationStoreError).code).toBe("INVOCATION_CONFLICT");
    }
    const bare = openSqlite(":memory:");
    cleanups.push(() => { try { bare.close(); } catch { /* closed */ } });
    ensureMigrations(bare, "control");
    expect(() => new CompanionCapabilityInvocationStore(bare, { ownerId: OWNER, now: env.clock.now }))
      .toThrow(/binding is missing/i);
    const fakeStore = {
      getBinding: () => ({ ownerId: "different" }),
      append: () => errResult("INVOCATION_STORAGE_FAILED", "no"),
      countExecutedInWindow: () => 0,
    };
    expect(() => new CompanionCapabilityGateway({
      registryStore: env.registry,
      invocationsStore: fakeStore as unknown as CompanionCapabilityInvocationStore,
      handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: safeOutput },
    })).toThrow(/owner does not match/i);
  });

  it("A4: audit rows and Gateway DTOs expose no raw output, raw args, scope, token or owner identity", async () => {
    const env = makeEnv("sf-cap-gw-privacy");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = expectOk(await gateway.execute(id, { scope: "global:read" }));
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/ownerId|owner_id|owner-cap-gw|global:read|argsDigest|scratch|token|secret/i);
    expect(text).toContain('"outcome":"executed"');
    expect(text).toContain('"auditId"');
    const auditText = rowText(rows(env));
    expect(auditText).not.toMatch(/global:read|sk-|Bearer|"service"|"readOnly"|"companion"/);
    const columnNames = env.db.prepare("PRAGMA table_info(sf_companion_capability_invocations)").all().map((r) => String(r.name));
    expect(columnNames.filter((name) => /output|raw|args_json|scope|token|secret/i.test(name))).toEqual([]);
    expect(result.outcome).toBe("executed");
    if (result.outcome === "executed") expect(result.output).toBeTruthy();
  });
});

// ── Unsafe risk classes / handler lookup ───────────────────────────────────────────────────────

describe("Gateway refuses non-read capabilities even when a handler and owner config exist", () => {
  const riskCases: Array<{
    readonly label: string;
    readonly risk: CompanionCapabilityRiskClass;
    readonly effect: CompanionCapabilityEffectKind;
  }> = [
    { label: "write", risk: "write", effect: "local_write" },
    { label: "egress", risk: "egress", effect: "network" },
    { label: "execute", risk: "execute", effect: "local_exec" },
    { label: "destructive", risk: "destructive", effect: "local_write" },
  ];

  for (const riskCase of riskCases) {
    it(`R-${riskCase.label}: ${riskCase.risk} manifest is risk-ceilinged, unsupported and zero-handler`, async () => {
      const env = makeEnv(`sf-cap-gw-risk-${riskCase.label}`, false);
      const reg = env.registry.registerCapability(genericManifest({
        toolName: `fixture.${riskCase.label}`, displayName: `危险能力 ${riskCase.label}`,
        riskClass: riskCase.risk, effectKind: riskCase.effect,
      }));
      if (!reg.ok) throw new Error(reg.code);
      const ceiling = env.registry.configureCapabilityOwner({
        capabilityId: reg.data.id, enabled: true, allowAuto: true, allowedScopes: ["global:read"], now: env.clock.now(),
      });
      expect(ceiling.ok).toBe(false);
      if (!ceiling.ok) expect(ceiling.code).toBe("CAPABILITY_RISK_CEILING");
      configure(env, reg.data.id, { allowAuto: false });
      const handler = vi.fn(safeOutput);
      const gateway = makeGateway(env, { [reg.data.stableKey]: handler });
      const detail = expectFail(await gateway.execute(reg.data.id, { scope: "global:read" }), "CAPABILITY_UNSUPPORTED");
      expect(detail.reasonCode).toBe("UNSUPPORTED_CAPABILITY");
      expect(handler).not.toHaveBeenCalled();
      const audit = rows(env);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        outcome: "denied", reason_code: "UNSUPPORTED_CAPABILITY", config_version: 1, owner_id: OWNER,
      });
    });
  }

  it("R-side-effect: a read-class manifest with a write/network effect is still unsupported", async () => {
    const env = makeEnv("sf-cap-gw-risk-effect", false);
    for (const effect of ["local_write", "network", "local_exec"] as const) {
      const reg = env.registry.registerCapability(genericManifest({
        toolName: `fixture.effect_${effect}`, riskClass: "read", effectKind: effect,
      }));
      if (!reg.ok) throw new Error(reg.code);
      const ceiling = env.registry.configureCapabilityOwner({
        capabilityId: reg.data.id, enabled: true, allowAuto: true, allowedScopes: ["global:read"], now: env.clock.now(),
      });
      expect(ceiling.ok).toBe(false);
      configure(env, reg.data.id, { allowAuto: false });
      const handler = vi.fn(safeOutput);
      const gateway = makeGateway(env, { [reg.data.stableKey]: handler });
      const detail = expectFail(await gateway.execute(reg.data.id, { scope: "global:read" }), "CAPABILITY_UNSUPPORTED");
      expect(detail.reasonCode).toBe("UNSUPPORTED_CAPABILITY");
      expect(handler).not.toHaveBeenCalled();
    }
    expect(rows(env)).toHaveLength(3);
    expect(rows(env).every((r) => r.outcome === "denied" && r.reason_code === "UNSUPPORTED_CAPABILITY")).toBe(true);
  });

  it("R3: missing handler is denied and audited as HANDLER_NOT_FOUND", async () => {
    const env = makeEnv("sf-cap-gw-no-handler");
    const id = builtinId(env);
    configure(env, id);
    const gateway = makeGateway(env, {});
    const detail = expectFail(await gateway.execute(id, { scope: "global:read" }), "CAPABILITY_UNSUPPORTED");
    expect(detail.reasonCode).toBe("HANDLER_NOT_FOUND");
    expect(rows(env)).toHaveLength(1);
    expect(rows(env)[0]).toMatchObject({ outcome: "denied", reason_code: "HANDLER_NOT_FOUND" });
  });

  it("R4: a handler keyed by capability id (instead of stableKey) is accepted for a safe read capability", async () => {
    const env = makeEnv("sf-cap-gw-by-id");
    const id = builtinId(env);
    configure(env, id);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [id]: handler });
    const data = expectOk(await gateway.execute(id, { scope: "global:read" }));
    expect(data.outcome).toBe("executed");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("R5: the builtin handler is fixed, pure and returns no environment/owner/chat data", () => {
    const first = readCompanionBuiltinSystemStatus();
    const second = readCompanionBuiltinSystemStatus();
    expect(first).toEqual({ service: "superfish", companion: "online", readOnly: true });
    expect(second).toEqual(first);
    expect(Object.keys(first).sort()).toEqual(["companion", "readOnly", "service"]);
    const validated = validateCompanionCapabilityOutput(first);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.bytes).toBeLessThanOrEqual(4096);
      expect(validated.canonical).toBe('{"companion":"online","readOnly":true,"service":"superfish"}');
    }
  });
});

// ── Owner-confirmed single read-only channel ───────────────────────────────────────────────────

describe("Gateway owner-confirmed single read-only execution channel", () => {
  const confirm = (scope = "global:read") => ({ scope, ownerConfirmed: true as const });

  it("OC1: O3 — allowAuto=false 的裸 ownerConfirmed:true 直批被拒（CAPABILITY_UNSUPPORTED）；合法 ticket 授权通道执行一次（OWNER_GRANT 审计）；execute() stays approval_required", async () => {
    const env = makeEnv("sf-cap-gw-oc-exec");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });

    // O3 negative lock: the old bare boolean ownerConfirmed:true channel is refused for an
    // owner_confirm decision and writes a denied UNSUPPORTED_CAPABILITY audit row (zero handler).
    const blocked = expectFail(await gateway.executeOwnerConfirmed(id, confirm()), "CAPABILITY_UNSUPPORTED");
    expect(blocked.reasonCode).toBe("UNSUPPORTED_CAPABILITY");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env).map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "denied:UNSUPPORTED_CAPABILITY",
    ]);

    // The new legal path for an owner_confirm decision is the ticket-authorized channel.
    const result = await gateway.executeTicketAuthorized(id, { scope: "global:read", args: {} });
    const data = expectOk(result);
    expect(data.outcome).toBe("executed");
    expect(data.executedVia).toBe("owner_grant");
    expect(data.output).toEqual({ service: "superfish", companion: "online", readOnly: true });
    expect(Object.isFrozen(data.output)).toBe(true);
    expect(typeof data.auditId).toBe("string");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({});
    const dtoText = JSON.stringify(result);
    expect(dtoText).not.toMatch(/ownerId|owner_id|owner-cap-gw|global:read|argsDigest/i);
    const audit = rows(env).slice(1);
    expect(audit.map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "started:OWNER_GRANT", "executed:OWNER_GRANT",
    ]);
    expect(audit[0]).toMatchObject({
      id: audit[0]!.attempt_id, outcome: "started", reason_code: "OWNER_GRANT",
      capability_id: id, owner_id: OWNER, config_version: 1,
      ended_at: null, duration_ms: null, result_digest: null, result_bytes: null,
      args_digest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST, started_at: T0,
    });
    const canonical = '{"companion":"online","readOnly":true,"service":"superfish"}';
    expect(audit[1]).toMatchObject({
      id: data.auditId, attempt_id: audit[0]!.attempt_id, outcome: "executed", reason_code: "OWNER_GRANT",
      capability_id: id, owner_id: OWNER, config_version: 1,
      started_at: T0, ended_at: T0, duration_ms: data.durationMs,
      result_digest: sha256Hex(canonical), result_bytes: Buffer.byteLength(canonical, "utf8"),
      args_digest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
    });
    expect(audit[1]!.id).not.toBe(audit[0]!.id);
    expect(rowText(audit)).not.toContain("online");
    expect(rowText(audit)).not.toContain("readOnly");

    const auto = expectOk(await gateway.execute(id, { scope: "global:read" }));
    expect(auto.outcome).toBe("approval_required");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows(env).map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "denied:UNSUPPORTED_CAPABILITY",
      "started:OWNER_GRANT", "executed:OWNER_GRANT", "approval_required:OWNER_CONFIRM_REQUIRED",
    ]);
  });

  it("OC2: allowAuto=true does not change the owner-confirmed channel; the auto path still records AUTO_ALLOWED", async () => {
    const env = makeEnv("sf-cap-gw-oc-auto");
    const id = builtinId(env);
    configure(env, id, { allowAuto: true });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const confirmed = expectOk(await gateway.executeOwnerConfirmed(id, confirm()));
    expect(confirmed.outcome).toBe("executed");
    expect(confirmed.executedVia).toBe("owner_confirmed");
    const auto = expectOk(await gateway.execute(id, { scope: "global:read" }));
    expect(auto.outcome).toBe("executed");
    if (auto.outcome === "executed") expect(auto.executedVia).toBe("auto_allowed");
    expect(handler).toHaveBeenCalledTimes(2);
    expect(rows(env).map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "started:OWNER_CONFIRMED", "executed:OWNER_CONFIRMED", "started:AUTO_ALLOWED", "executed:AUTO_ALLOWED",
    ]);
  });

  it("OC3: explicit ownerConfirmed:true evidence is required; forged/unknown fields, wrong shapes and unknown ids write nothing", async () => {
    const env = makeEnv("sf-cap-gw-oc-evidence");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const invalidOptions: unknown[] = [
      { scope: "global:read" },
      { scope: "global:read", ownerConfirmed: false },
      { scope: "global:read", ownerConfirmed: "true" },
      { scope: "global:read", ownerConfirmed: 1 },
      { scope: "global:read", ownerConfirmed: true, args: { secret: "sk-should-not-exist" } },
      { scope: "global:read", ownerConfirmed: true, actor: "owner" },
      { scope: "global:read", ownerConfirmed: true, approval: { approvedBy: "owner" } },
      { scope: "global:read", ownerConfirmed: true, allowAuto: true },
      { scope: "global:read", ownerConfirmed: true, now: "yesterday" },
      { scope: 42, ownerConfirmed: true },
      null,
    ];
    for (const options of invalidOptions) {
      expectFail(await gateway.executeOwnerConfirmed(id, options as never), "CAPABILITY_INVALID");
    }
    expectFail(await gateway.executeOwnerConfirmed("cp_missing", confirm()), "CAPABILITY_NOT_FOUND");
    expectFail(await gateway.executeOwnerConfirmed("not-a-capability", confirm()), "CAPABILITY_INVALID");
    expectFail(await gateway.executeOwnerConfirmed("", confirm()), "CAPABILITY_INVALID");
    // The automatic entrypoint still rejects ownerConfirmed evidence outright.
    expectFail(await gateway.execute(id, { scope: "global:read", ownerConfirmed: true } as never), "CAPABILITY_INVALID");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(0);
  });

  it("OC4: unconfigured and owner-disabled configs deny with zero handler and a single denied audit row", async () => {
    const env = makeEnv("sf-cap-gw-oc-denied");
    const id = builtinId(env);
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const unconfigured = expectFail(await gateway.executeOwnerConfirmed(id, confirm()), "CAPABILITY_DENIED");
    expect(unconfigured.reasonCode).toBe("DISABLED");
    configure(env, id, { allowAuto: false, enabled: false });
    const disabled = expectFail(await gateway.executeOwnerConfirmed(id, confirm()), "CAPABILITY_DENIED");
    expect(disabled.reasonCode).toBe("DISABLED");
    expect(handler).not.toHaveBeenCalled();
    const audit = rows(env);
    expect(audit.map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "denied:DISABLED", "denied:DISABLED",
    ]);
    expect(audit[0]!.config_version).toBe(0);
    expect(audit[1]!.config_version).toBe(1);
  });

  it("OC5: an expired owner config denies with zero handler and an EXPIRED audit row", async () => {
    const env = makeEnv("sf-cap-gw-oc-expired");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false, expiresAt: new Date(Date.parse(T0) + 60_000).toISOString() });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    env.clock.advanceMs(60_000);
    const detail = expectFail(await gateway.executeOwnerConfirmed(id, confirm()), "CAPABILITY_DENIED");
    expect(detail.reasonCode).toBe("EXPIRED");
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(1);
    expect(rows(env)[0]).toMatchObject({ outcome: "denied", reason_code: "EXPIRED", config_version: 1 });
  });

  it("OC6: a wrong, empty or wildcard scope denies with zero handler and a SCOPE_DENIED audit row", async () => {
    const env = makeEnv("sf-cap-gw-oc-scope");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false, allowedScopes: ["global:read"] });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    for (const scope of ["project:read", "", "*", "global:*", "global:read "]) {
      const detail = expectFail(await gateway.executeOwnerConfirmed(id, confirm(scope)), "CAPABILITY_DENIED");
      expect(detail.reasonCode).toBe("SCOPE_DENIED");
    }
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(5);
    expect(rows(env).every((r) => r.outcome === "denied" && r.reason_code === "SCOPE_DENIED")).toBe(true);
  });

  it.each([
    { label: "write", risk: "write", effect: "local_write" },
    { label: "egress", risk: "egress", effect: "network" },
    { label: "execute", risk: "execute", effect: "local_exec" },
    { label: "destructive", risk: "destructive", effect: "local_write" },
  ] as const)("OC7-$label: $risk manifests are refused by the owner-confirmed channel with zero handler", async ({ label, risk, effect }) => {
    const env = makeEnv(`sf-cap-gw-oc-risk-${label}`, false);
    const reg = env.registry.registerCapability(genericManifest({
      toolName: `fixture.oc_${label}`, displayName: `危险能力 ${label}`,
      riskClass: risk as CompanionCapabilityRiskClass, effectKind: effect as CompanionCapabilityEffectKind,
    }));
    if (!reg.ok) throw new Error(reg.code);
    configure(env, reg.data.id, { allowAuto: false });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [reg.data.stableKey]: handler });
    const detail = expectFail(await gateway.executeOwnerConfirmed(reg.data.id, confirm()), "CAPABILITY_UNSUPPORTED");
    expect(detail.reasonCode).toBe("UNSUPPORTED_CAPABILITY");
    expect(handler).not.toHaveBeenCalled();
    const audit = rows(env);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      outcome: "denied", reason_code: "UNSUPPORTED_CAPABILITY", config_version: 1, owner_id: OWNER,
    });
  });

  it("OC8: side-effecting read, non-idempotent read and non-production/disabled manifests are refused with zero handler", async () => {
    const env = makeEnv("sf-cap-gw-oc-weak", false);
    const cases: Array<{ manifest: RegisterCompanionCapabilityInput; code: string; reason: string }> = [
      {
        manifest: genericManifest({ toolName: "fixture.oc_effect", riskClass: "read", effectKind: "local_write" }),
        code: "CAPABILITY_UNSUPPORTED", reason: "UNSUPPORTED_CAPABILITY",
      },
      {
        manifest: genericManifest({ toolName: "fixture.oc_nonidem", riskClass: "read", effectKind: "none_read", idempotent: false }),
        code: "CAPABILITY_UNSUPPORTED", reason: "UNSUPPORTED_CAPABILITY",
      },
      {
        manifest: genericManifest({ toolName: "fixture.oc_not_ready", productionReady: false }),
        code: "CAPABILITY_DENIED", reason: "CAPABILITY_NOT_ENABLED",
      },
      {
        manifest: genericManifest({ toolName: "fixture.oc_manifest_off", enabled: false }),
        code: "CAPABILITY_DENIED", reason: "DISABLED",
      },
    ];
    for (const item of cases) {
      const reg = env.registry.registerCapability(item.manifest);
      if (!reg.ok) throw new Error(`${item.manifest.toolName}: ${reg.code}`);
      configure(env, reg.data.id, { allowAuto: false });
      const handler = vi.fn(safeOutput);
      const gateway = makeGateway(env, { [reg.data.stableKey]: handler });
      const detail = expectFail(await gateway.executeOwnerConfirmed(reg.data.id, confirm()), item.code);
      expect(detail.reasonCode, item.manifest.toolName).toBe(item.reason);
      expect(handler, item.manifest.toolName).not.toHaveBeenCalled();
    }
    expect(rows(env)).toHaveLength(cases.length);
    expect(rows(env).every((r) => r.outcome === "denied")).toBe(true);
    expect(rows(env).some((r) => r.outcome === "started" || r.outcome === "executed")).toBe(false);
  });

  it("OC9: a missing handler is refused and audited as HANDLER_NOT_FOUND with zero execution", async () => {
    const env = makeEnv("sf-cap-gw-oc-no-handler");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const gateway = makeGateway(env, {});
    const detail = expectFail(await gateway.executeOwnerConfirmed(id, confirm()), "CAPABILITY_UNSUPPORTED");
    expect(detail.reasonCode).toBe("HANDLER_NOT_FOUND");
    expect(rows(env)).toHaveLength(1);
    expect(rows(env)[0]).toMatchObject({ outcome: "denied", reason_code: "HANDLER_NOT_FOUND", config_version: 1 });
  });

  it("OC10: O3 直批被拒；ticket 授权通道 budget max 1 / 60s — 首次执行一次，第二次 budget_exceeded with zero handler", async () => {
    const env = makeEnv("sf-cap-gw-oc-budget");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false, budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expect(expectOk(await gateway.executeTicketAuthorized(id, { scope: "global:read", args: {} })).executedVia).toBe("owner_grant");
    const second = expectFail(await gateway.executeTicketAuthorized(id, { scope: "global:read", args: {} }), "CAPABILITY_BUDGET_EXCEEDED");
    expect(second.reasonCode).toBe("BUDGET_EXCEEDED");
    expect(handler).toHaveBeenCalledTimes(1);
    const blocked = expectFail(await gateway.executeOwnerConfirmed(id, confirm()), "CAPABILITY_UNSUPPORTED");
    expect(blocked.reasonCode).toBe("UNSUPPORTED_CAPABILITY");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows(env).map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "started:OWNER_GRANT", "executed:OWNER_GRANT", "budget_exceeded:BUDGET_EXCEEDED",
      "denied:UNSUPPORTED_CAPABILITY",
    ]);
  });

  it("OC11: the sliding-window budget is shared across automatic and owner-confirmed executions", async () => {
    const env = makeEnv("sf-cap-gw-oc-shared-budget");
    const id = builtinId(env);
    configure(env, id, { allowAuto: true, budget: { maxCallsPerWindow: 2, windowSeconds: 60 } });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    expect(expectOk(await gateway.execute(id, { scope: "global:read" })).outcome).toBe("executed");
    expect(expectOk(await gateway.executeOwnerConfirmed(id, confirm())).executedVia).toBe("owner_confirmed");
    const third = expectFail(await gateway.executeOwnerConfirmed(id, confirm()), "CAPABILITY_BUDGET_EXCEEDED");
    expect(third.reasonCode).toBe("BUDGET_EXCEEDED");
    expect(handler).toHaveBeenCalledTimes(2);
    expect(rows(env).map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "started:AUTO_ALLOWED", "executed:AUTO_ALLOWED",
      "started:OWNER_CONFIRMED", "executed:OWNER_CONFIRMED",
      "budget_exceeded:BUDGET_EXCEEDED",
    ]);
  });

  it("OC12: a failed started audit means the handler is never called; a failed terminal audit withholds output", async () => {
    const env = makeEnv("sf-cap-gw-oc-audit");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const handler = vi.fn(safeOutput);
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const firstSpy = vi.spyOn(env.invocations, "append").mockReturnValueOnce(
      errResult("INVOCATION_STORAGE_FAILED", "injected audit failure"),
    );
    const failedStart = await gateway.executeTicketAuthorized(id, { scope: "global:read", args: {} });
    expectFail(failedStart, "CAPABILITY_AUDIT_FAILED");
    expect(JSON.stringify(failedStart)).not.toMatch(/injected|sk-|Bearer/);
    expect(handler).not.toHaveBeenCalled();
    expect(rows(env)).toHaveLength(0);
    firstSpy.mockRestore();

    const original = env.invocations.append.bind(env.invocations);
    const spy = vi.spyOn(env.invocations, "append");
    spy.mockImplementationOnce((input: AppendCompanionCapabilityInvocationInput) => original(input));
    spy.mockImplementationOnce(() => errResult("INVOCATION_STORAGE_FAILED", "injected audit failure"));
    const failedEnd = await gateway.executeTicketAuthorized(id, { scope: "global:read", args: {} });
    const detail = expectFail(failedEnd, "CAPABILITY_AUDIT_FAILED");
    expect(typeof detail.startedAuditId).toBe("string");
    expect(failedEnd.ok ? failedEnd.data : null).toBeNull();
    expect(JSON.stringify(failedEnd)).not.toContain('"output"');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(2);
    const audit = rows(env);
    expect(audit.map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual(["started:OWNER_GRANT"]);
    expect(audit.some((r) => r.outcome === "executed")).toBe(false);
  });

  it("OC13: a handler exception writes started(OWNER_CONFIRMED)+error(HANDLER_ERROR), leaks no raw text and never executes", async () => {
    const env = makeEnv("sf-cap-gw-oc-throw");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const handler = vi.fn(() => { throw new Error("RAW_HANDLER_ERROR sk-secret123 Bearer abcdefghijkl"); });
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.executeTicketAuthorized(id, { scope: "global:read", args: {} });
    const detail = expectFail(result, "CAPABILITY_EXECUTION_FAILED");
    expect(detail.reasonCode).toBe("HANDLER_ERROR");
    expect(typeof detail.auditId).toBe("string");
    expect(JSON.stringify(result)).not.toMatch(/RAW_HANDLER_ERROR|sk-secret123|Bearer|abcdefghijkl/);
    expect(handler).toHaveBeenCalledTimes(1);
    const audit = rows(env);
    expect(audit.map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "started:OWNER_GRANT", "error:HANDLER_ERROR",
    ]);
    expect(audit[1]).toMatchObject({
      id: detail.auditId, attempt_id: audit[0]!.attempt_id, result_digest: null, result_bytes: null,
    });
    expect(rowText(audit)).not.toMatch(/RAW_HANDLER_ERROR|sk-secret123|Bearer|abcdefghijkl/);
  });

  it("OC14: output with unknown/secret-shaped fields is rejected with OUTPUT_INVALID, zero output returned and no executed row", async () => {
    const env = makeEnv("sf-cap-gw-oc-output");
    const id = builtinId(env);
    configure(env, id, { allowAuto: false });
    const handler = vi.fn(() => ({ service: "superfish", readOnly: true, token: "sk-secret123", html: "<script>alert(1)</script>" }));
    const gateway = makeGateway(env, { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler });
    const result = await gateway.executeTicketAuthorized(id, { scope: "global:read", args: {} });
    const detail = expectFail(result, "CAPABILITY_OUTPUT_REJECTED");
    expect(detail.reasonCode).toBe("OUTPUT_INVALID");
    expect(typeof detail.auditId).toBe("string");
    expect(JSON.stringify(result)).not.toMatch(/sk-secret123|script|token|"output"/i);
    expect(handler).toHaveBeenCalledTimes(1);
    const audit = rows(env);
    expect(audit.map((r) => `${String(r.outcome)}:${String(r.reason_code)}`)).toEqual([
      "started:OWNER_GRANT", "error:OUTPUT_INVALID",
    ]);
    expect(audit.some((r) => r.outcome === "executed")).toBe(false);
    expect(rowText(audit)).not.toContain("sk-secret123");
  });
});
