import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_CAPABILITY_LIMITS as LIMITS,
  CompanionCapabilityRegistryError,
  deriveCompanionCapabilityRiskFloor,
  type CompanionCapabilityAuditEvent,
  type CompanionCapabilityEffectKind,
  type CompanionCapabilityManifest,
  type CompanionCapabilityOwnerConfig,
  type CompanionCapabilityPolicyDecision,
  type CompanionCapabilityRiskClass,
  type RegisterCompanionCapabilityInput,
} from "../src/domain/companion-capability-registry.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = "owner-capability-1";
const T0 = "2026-12-22T10:00:00.000Z";
const T1 = "2026-12-22T11:00:00.000Z";
const MIGRATION_NAME = "0030_v45_companion_capability_registry.sql";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(prefix = "sf-cap-reg-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function openDb(file: string): SqlDatabase {
  const db = openSqlite(file, { busyTimeoutMs: 5000 });
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  return db;
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function expectFail(result: DomainResult<unknown>, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
    expect(result.effects).toEqual([]);
  }
}

function expectStoreError(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CompanionCapabilityRegistryError);
  expect((thrown as CompanionCapabilityRegistryError).code).toBe(code);
}

interface Env {
  readonly dir: string;
  readonly file: string;
  readonly db: SqlDatabase;
  readonly store: CompanionCapabilityRegistryStore;
}

function makeEnv(options: { ownerId?: string; idTag?: string; prefix?: string } = {}): Env {
  const dir = tempDir(options.prefix);
  const file = join(dir, "control.sqlite");
  const db = openDb(file);
  let seq = 0;
  const tag = options.idTag ?? "t";
  const store = new CompanionCapabilityRegistryStore(db, {
    ownerId: options.ownerId ?? OWNER,
    now: () => T0,
    newId: () => `cp_${tag}_${String(++seq).padStart(4, "0")}`,
  });
  return { dir, file, db, store };
}

function baseManifest(
  overrides: Partial<RegisterCompanionCapabilityInput> = {},
): RegisterCompanionCapabilityInput {
  return {
    sourceId: "superfish",
    toolName: "notes.read",
    displayName: "读取笔记",
    description: "只读示例能力",
    source: "superfish",
    sourceRef: "plugin:superfish/notes",
    riskClass: "read",
    effectKind: "none_read",
    idempotent: true,
    toolProvider: "host_gateway",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    argsDigestRequired: true,
    enabled: true,
    productionReady: true,
    ...overrides,
  };
}

function registerOk(env: Env, overrides: Partial<RegisterCompanionCapabilityInput> = {}): CompanionCapabilityManifest {
  return expectOk(env.store.registerCapability(baseManifest(overrides)));
}

function num(db: SqlDatabase, sql: string, ...params: unknown[]): number {
  return Number(db.prepare(sql).get(...params)?.n ?? 0);
}

function counts(env: Env): Record<string, number> {
  return {
    registry: num(env.db, "SELECT COUNT(*) AS n FROM sf_companion_capability_registry"),
    configs: num(env.db, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_configs"),
    audit: num(env.db, "SELECT COUNT(*) AS n FROM sf_companion_capability_audit"),
    binding: num(env.db, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_binding"),
  };
}

function registries(env: Env, capabilityId: string): CompanionCapabilityManifest[] {
  return env.store.listCapabilities().filter((m) => m.id === capabilityId);
}

function rawRegistryInsert(
  db: SqlDatabase,
  overrides: Record<string, unknown> = {},
): void {
  const row: Record<string, unknown> = {
    id: "cp_raw_1",
    stable_key: "raw:tool",
    source_id: "raw",
    tool_name: "tool",
    display_name: "Raw Tool",
    description: "",
    source: "native",
    source_ref: "raw:tool",
    risk_class: "read",
    effect_kind: "none_read",
    idempotent: 1,
    risk_floor: "auto_allowed_candidate",
    tool_provider: "host_gateway",
    input_schema_json: '{"type":"object"}',
    input_schema_digest: "a".repeat(64),
    args_digest_required: 1,
    enabled: 1,
    production_ready: 1,
    registered_at: T0,
    updated_at: T0,
    ...overrides,
  };
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO sf_companion_capability_registry(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
  ).run(...cols.map((c) => row[c] as never));
}

function rawConfigInsert(db: SqlDatabase, overrides: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    capability_id: "cp_missing",
    config_version: 1,
    owner_id: OWNER,
    enabled: 1,
    allow_auto: 0,
    allowed_scopes_json: "[]",
    budget_json: null,
    expires_at: null,
    note: null,
    configured_at: T0,
    configured_by_kind: "owner",
    configured_by_id: OWNER,
    ...overrides,
  };
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO sf_companion_capability_owner_configs(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
  ).run(...cols.map((c) => row[c] as never));
}

// ── Migration / manifest ─────────────────────────────────────────────────────────────────────

describe("0030 capability registry migration and manifest", () => {
  it("M1: control manifest is v35 / 48 SQL files; new tables, indexes and triggers exist alongside old tables", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[28]!.name).toBe("0029_v44_companion_thread_summaries.sql");
    expect(control[28]!.version).toBe(29);
    expect(control[29]!.name).toBe(MIGRATION_NAME);
    expect(control[29]!.version).toBe(30);
    expect(control[30]!.name).toBe("0031_v46_companion_record_validity.sql");
    expect(control[30]!.version).toBe(31);
    expect(control[31]!.name).toBe("0032_v47_companion_capability_invocations.sql");
    expect(control[31]!.version).toBe(32);
    expect(control[32]!.name).toBe("0033_v48_companion_capability_owner_confirm.sql");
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
    expect(loadMigrations("memory")).toHaveLength(11);
    expect(loadMigrations("corpus")).toHaveLength(4);
    expect(control.length + 11 + 4).toBe(ALL_MIGRATION_COUNT);

    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
      + "('sf_companion_capability_registry','sf_companion_capability_owner_configs',"
      + "'sf_companion_capability_owner_binding','sf_companion_capability_audit') ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(tables).toEqual([
      "sf_companion_capability_audit",
      "sf_companion_capability_owner_binding",
      "sf_companion_capability_owner_configs",
      "sf_companion_capability_registry",
    ]);
    // Old 0029+ tables still exist: additive only.
    for (const old of ["sf_companion_thread_summaries", "sf_companion_core_memory", "sf_companion_profile"]) {
      const found = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(old);
      expect(found).toBeDefined();
    }

    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name LIKE 'sf_companion_capability%'",
    ).all().map((row) => String(row.name));
    expect(triggers).toEqual(expect.arrayContaining([
      "trg_sf_companion_capability_owner_binding_no_update",
      "trg_sf_companion_capability_owner_binding_no_delete",
      "trg_sf_companion_capability_registry_no_update",
      "trg_sf_companion_capability_registry_no_delete",
      "trg_sf_companion_capability_owner_configs_insert_guard",
      "trg_sf_companion_capability_owner_configs_no_update",
      "trg_sf_companion_capability_owner_configs_no_delete",
      "trg_sf_companion_capability_audit_insert_guard",
      "trg_sf_companion_capability_audit_no_update",
      "trg_sf_companion_capability_audit_no_delete",
    ]));
  });

  it("M2: a real v29 database upgrades to v35 losslessly; old companion rows stay identical and new tables start empty", () => {
    const dir = tempDir("sf-cap-reg-upgrade-");
    const file = join(dir, "control.sqlite");
    const raw = openDb(file);
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 29)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run("sf_legacy", T0, "provider/legacy-model", 1, 1);
    raw.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_old','旧线程',?,?)").run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'cm_old_u','ct_old','req_old',NULL,'user','旧问题',?,NULL)",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_records(seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current) VALUES (1,'cr_old','memory','旧记录',NULL,0,?,?,'cm_old_u',1,1)",
    ).run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_action_capabilities(id,owner_id,action,target_kind,target_id,target_revision,issued_by_kind,issued_by_id,token_hash,ttl_seconds,created_at,expires_at,version) VALUES ('cac_old',?,'self_revision.reject','self_revision','self_old','s:v1','owner',?,?,60,?,'2026-12-22T10:01:00.000Z',1)",
    ).run(OWNER, OWNER, "b".repeat(64), T0);
    const tables = [
      "sf_companion_profile", "sf_companion_threads", "sf_companion_messages",
      "sf_companion_records", "sf_companion_action_capabilities",
    ];
    const rowsBefore = Object.fromEntries(tables.map((t) => [t, raw.prepare(`SELECT * FROM ${t}`).all()]));
    const schemaBefore = raw.prepare(
      "SELECT name, sql FROM sqlite_master WHERE name IN ('sf_companion_threads','sf_companion_messages','sf_companion_profile') ORDER BY name",
    ).all();
    expect(Number(raw.prepare("PRAGMA user_version").get()?.user_version)).toBe(29);
    raw.close();

    const db = openDb(file);
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(29), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    for (const table of tables) {
      if (table === "sf_companion_records") {
        // v31 appends valid_until (NULL for every old row); all original columns stay identical.
        expect(db.prepare(
          "SELECT seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current FROM sf_companion_records ORDER BY seq",
        ).all()).toEqual(rowsBefore[table]);
      } else {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(rowsBefore[table]);
      }
    }
    expect(db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE name IN ('sf_companion_threads','sf_companion_messages','sf_companion_profile') ORDER BY name",
    ).all()).toEqual(schemaBefore);
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=30").get();
    expect(ledger?.name).toBe(MIGRATION_NAME);
    expect(ledger?.checksum).toBe(all[29]!.checksum);
    const ledger31 = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=31").get();
    expect(ledger31?.name).toBe("0031_v46_companion_record_validity.sql");
    expect(ledger31?.checksum).toBe(all[30]!.checksum);
    const ledger32 = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=32").get();
    expect(ledger32?.name).toBe("0032_v47_companion_capability_invocations.sql");
    expect(ledger32?.checksum).toBe(all[31]!.checksum);
    const ledger33 = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=33").get();
    expect(ledger33?.name).toBe("0033_v48_companion_capability_owner_confirm.sql");
    expect(ledger33?.checksum).toBe(all[32]!.checksum);
    const ledger34 = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=34").get();
    expect(ledger34?.name).toBe("0034_v49_companion_proposal_dismissals.sql");
    expect(ledger34?.checksum).toBe(all[33]!.checksum);
    expect(num(db, "SELECT COUNT(*) AS n FROM sf_companion_capability_registry")).toBe(0);
    expect(num(db, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_configs")).toBe(0);
    expect(num(db, "SELECT COUNT(*) AS n FROM sf_companion_capability_invocations")).toBe(0);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });

    let seq = 0;
    const store = new CompanionCapabilityRegistryStore(db, {
      ownerId: OWNER, now: () => T0, newId: () => `cp_up_${String(++seq).padStart(4, "0")}`,
    });
    const saved = expectOk(store.registerCapability(baseManifest()));
    expect(saved.id).toBe("cp_up_0001");
    expect(db.prepare("SELECT text FROM sf_companion_records WHERE id='cr_old'").get()?.text).toBe("旧记录");
  });
});

// ── Capability registration / manifest integrity ─────────────────────────────────────────────

describe("capability catalog registration and manifest validation", () => {
  it("R1: trusted host registers a read manifest, derives the risk floor, hashes inputSchema and writes host:registry audit", () => {
    const env = makeEnv();
    const m = registerOk(env, { now: T0 });
    expect(m.id).toBe("cp_t_0001");
    expect(m.stableKey).toBe("superfish:notes.read");
    expect(m.sourceId).toBe("superfish");
    expect(m.toolName).toBe("notes.read");
    expect(m.riskClass).toBe("read");
    expect(m.effectKind).toBe("none_read");
    expect(m.idempotent).toBe(true);
    expect(m.riskFloor).toBe("auto_allowed_candidate");
    expect(m.toolProvider).toBe("host_gateway");
    expect(m.enabled).toBe(true);
    expect(m.productionReady).toBe(true);
    expect(m.argsDigestRequired).toBe(true);
    expect(m.registeredAt).toBe(T0);
    expect(m.updatedAt).toBe(T0);
    const canonical = '{"properties":{"id":{"type":"string"}},"required":["id"],"type":"object"}';
    expect(m.inputSchemaDigest).toBe(sha256Hex(canonical));
    expect(env.db.prepare("SELECT input_schema_json FROM sf_companion_capability_registry WHERE id=?").get(m.id)?.input_schema_json)
      .toBe(canonical);
    const audit = env.store.listAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor: { kind: "host", id: "registry" }, action: "register", capabilityId: m.id,
      targetVersion: 1, reason: null, at: T0,
    });
    expect(env.store.getBinding()).toEqual({ ownerId: OWNER, boundAt: T0 });
    expect(env.store.getCapability(m.id)).toEqual(m);
    expect(counts(env)).toEqual({ registry: 1, configs: 0, audit: 1, binding: 1 });
  });

  it("R2: re-registering the same stableKey with identical semantic content (even reordered schema keys) is idempotent and writes nothing", () => {
    const env = makeEnv();
    const first = registerOk(env, {
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      now: T0,
    });
    const second = expectOk(env.store.registerCapability(baseManifest({
      inputSchema: { required: ["id"], properties: { id: { type: "string" } }, type: "object" },
      now: T1,
    })));
    expect(second).toEqual(first);
    expect(counts(env)).toEqual({ registry: 1, configs: 0, audit: 1, binding: 1 });
    expect(first.registeredAt).toBe(T0);
  });

  it("R3: same stableKey with different content (for example a lower risk) conflicts with zero writes", () => {
    const env = makeEnv();
    const first = registerOk(env, { riskClass: "write", effectKind: "local_write", idempotent: false });
    expect(first.riskFloor).toBe("owner_confirm");
    const before = counts(env);
    const attempts: Array<Partial<RegisterCompanionCapabilityInput>> = [
      { riskClass: "read", effectKind: "none_read", idempotent: true },
      { displayName: "改了名字" },
      { productionReady: false },
      { inputSchema: { type: "object", properties: {} } },
    ];
    for (const patch of attempts) {
      expectFail(env.store.registerCapability(baseManifest(patch)), "CAPABILITY_CONFLICT");
    }
    expect(counts(env)).toEqual(before);
    expect(env.store.getCapability(first.id)!.riskClass).toBe("write");
  });

  it("R4: id uniqueness and id factory validation reject collisions with zero writes", () => {
    const dir = tempDir();
    const file = join(dir, "control.sqlite");
    const db = openDb(file);
    let ids = ["cp_same_1", "cp_same_1"];
    const store = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: () => T0, newId: () => ids.shift()! });
    expectOk(store.registerCapability(baseManifest()));
    expectFail(store.registerCapability(baseManifest({ toolName: "notes.write", riskClass: "write", effectKind: "local_write", idempotent: false })), "CAPABILITY_CONFLICT");
    expect(counts({ db } as Env)).toEqual({ registry: 1, configs: 0, audit: 1, binding: 1 });
    const bad = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: () => T0, newId: () => "not-a-capability-id" });
    expectFail(bad.registerCapability(baseManifest({ toolName: "other.tool" })), "CAPABILITY_INVALID");
    expect(counts({ db } as Env)).toEqual({ registry: 1, configs: 0, audit: 1, binding: 1 });
  });

  it("R5: manifest validation rejects bad enums, unsafe/oversized text, bad schema, native_direct provider and unknown fields with zero writes", () => {
    const env = makeEnv();
    const cases: Array<Record<string, unknown>> = [
      { source: "unknown_source" },
      { riskClass: "admin" },
      { effectKind: "side_effect" },
      { toolProvider: "native_direct" },
      { toolProvider: "mcp" },
      { idempotent: "true" },
      { argsDigestRequired: 1 },
      { enabled: "yes" },
      { productionReady: null },
      { displayName: "" },
      { displayName: "x".repeat(LIMITS.displayNameMaxChars + 1) },
      { displayName: "读取\u202E笔记" },
      { description: "x".repeat(LIMITS.descriptionMaxChars + 1) },
      { description: "line1\nline2" },
      { sourceId: "bad source" },
      { sourceId: "x".repeat(LIMITS.sourceIdMaxChars + 1) },
      { toolName: "bad tool" },
      { toolName: "tool:colon" },
      { sourceRef: "" },
      { sourceRef: "x".repeat(LIMITS.sourceRefMaxChars + 1) },
      { inputSchema: null },
      { inputSchema: [] },
      { inputSchema: { data: "x".repeat(LIMITS.inputSchemaMaxChars) } },
      { inputSchema: { bad: undefined } },
      { inputSchema: { nested: JSON.parse("[" .repeat(18) + "]".repeat(18)) } },
      { unexpectedField: true },
    ];
    for (const patch of cases) {
      const result = env.store.registerCapability(baseManifest(patch as Partial<RegisterCompanionCapabilityInput>));
      expect(result.ok, JSON.stringify(patch).slice(0, 120)).toBe(false);
      if (!result.ok) expect(["CAPABILITY_INVALID", "CAPABILITY_FORBIDDEN"]).toContain(result.code);
    }
    expect(counts(env)).toEqual({ registry: 0, configs: 0, audit: 0, binding: 1 });

    const forged: Array<Record<string, unknown>> = [
      { id: "cp_forged" },
      { stableKey: "superfish:notes.read" },
      { riskFloor: "auto_allowed_candidate" },
      { ownerId: OWNER },
      { actor: { kind: "owner", ownerId: OWNER } },
      { registeredAt: T0 },
      { updatedAt: T0 },
      { token: "fake-token" },
    ];
    for (const patch of forged) {
      expectFail(
        env.store.registerCapability(baseManifest(patch as Partial<RegisterCompanionCapabilityInput>)),
        "CAPABILITY_FORBIDDEN",
      );
    }
    expect(counts(env)).toEqual({ registry: 0, configs: 0, audit: 0, binding: 1 });
    expectFail(
      env.store.registerCapability(null as unknown as RegisterCompanionCapabilityInput),
      "CAPABILITY_INVALID",
    );
  });

  it("R6: risk floor is derived only for read + idempotent + none_read; every other combination is owner_confirm", () => {
    expect(deriveCompanionCapabilityRiskFloor("read", true, "none_read")).toBe("auto_allowed_candidate");
    expect(deriveCompanionCapabilityRiskFloor("read", false, "none_read")).toBe("owner_confirm");
    expect(deriveCompanionCapabilityRiskFloor("read", true, "network")).toBe("owner_confirm");
    expect(deriveCompanionCapabilityRiskFloor("read", true, "local_write")).toBe("owner_confirm");

    const env = makeEnv();
    const combos: Array<{ riskClass: CompanionCapabilityRiskClass; effectKind: CompanionCapabilityEffectKind; idempotent: boolean; expected: string }> = [
      { riskClass: "read", effectKind: "network", idempotent: true, expected: "owner_confirm" },
      { riskClass: "write", effectKind: "local_write", idempotent: false, expected: "owner_confirm" },
      { riskClass: "write", effectKind: "external_write", idempotent: true, expected: "owner_confirm" },
      { riskClass: "egress", effectKind: "network", idempotent: true, expected: "owner_confirm" },
      { riskClass: "execute", effectKind: "local_exec", idempotent: false, expected: "owner_confirm" },
      { riskClass: "destructive", effectKind: "local_write", idempotent: false, expected: "owner_confirm" },
      { riskClass: "write", effectKind: "none_read", idempotent: true, expected: "owner_confirm" },
    ];
    combos.forEach((combo, index) => {
      const m = registerOk(env, {
        sourceId: "matrix", toolName: `tool.${String(index)}`, riskClass: combo.riskClass,
        effectKind: combo.effectKind, idempotent: combo.idempotent,
      });
      expect(m.riskFloor, `${combo.riskClass}/${combo.effectKind}/${String(combo.idempotent)}`).toBe(combo.expected);
    });
  });

  it("R7: manifests and registry rows are immutable against direct SQL updates/deletes; wrong risk_floor is rejected by CHECK", () => {
    const env = makeEnv();
    const m = registerOk(env);
    const writes = [
      "UPDATE sf_companion_capability_registry SET risk_class='read', risk_floor='auto_allowed_candidate' WHERE id='" + m.id + "'",
      "UPDATE sf_companion_capability_registry SET risk_floor='auto_allowed_candidate' WHERE id='" + m.id + "'",
      "UPDATE sf_companion_capability_registry SET enabled=0 WHERE id='" + m.id + "'",
      "UPDATE sf_companion_capability_registry SET production_ready=0 WHERE id='" + m.id + "'",
      "UPDATE sf_companion_capability_registry SET input_schema_json='{}' WHERE id='" + m.id + "'",
      "DELETE FROM sf_companion_capability_registry WHERE id='" + m.id + "'",
    ];
    for (const sql of writes) {
      expect(() => env.db.exec(sql), sql).toThrow(/immutable|cannot be deleted/i);
    }
    expect(env.store.getCapability(m.id)).toEqual(m);
    expect(() => rawRegistryInsert(env.db, { id: "cp_wrong_floor", stable_key: "raw:tool", tool_name: "tool", risk_class: "write", effect_kind: "local_write", idempotent: 0, risk_floor: "auto_allowed_candidate" }))
      .toThrow(/CHECK constraint failed/i);
    rawRegistryInsert(env.db);
    expect(env.store.listCapabilities()).toHaveLength(2);
  });

  it("R8: stored manifest is a detached copy; mutating the caller's schema after registration cannot alter the registry", () => {
    const env = makeEnv();
    const schema: Record<string, unknown> = { type: "object", properties: { id: { type: "string" } } };
    const m = expectOk(env.store.registerCapability(baseManifest({ inputSchema: schema as RegisterCompanionCapabilityInput["inputSchema"] })));
    (schema.properties as Record<string, unknown>).id = { type: "number" };
    schema.extra = true;
    expect(env.store.getCapability(m.id)!.inputSchema).toEqual({ type: "object", properties: { id: { type: "string" } } });
    expect(env.store.getCapability(m.id)!.inputSchemaDigest).toBe(m.inputSchemaDigest);
  });
});

// ── Owner configuration and policy resolution ───────────────────────────────────────────────

describe("owner config + resolveCapabilityPolicy", () => {
  it("O1: explicit allowAuto on read+idempotent+none_read with exact scope and future expiry resolves autoAllowed=true; decision is frozen", () => {
    const env = makeEnv();
    const m = registerOk(env);
    const cfg = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
      budget: { maxCallsPerWindow: 20, windowSeconds: 60 }, expiresAt: T1, note: "允许自动读取笔记",
      now: T0,
    }));
    expect(cfg).toMatchObject({
      capabilityId: m.id, ownerId: OWNER, configVersion: 1, enabled: true, allowAuto: true,
      allowedScopes: ["notes:read"], budget: { maxCallsPerWindow: 20, windowSeconds: 60 },
      expiresAt: T1, note: "允许自动读取笔记", configuredAt: T0, configuredBy: "owner", configuredById: OWNER,
    });
    const audit = env.store.listAudit()[0]!;
    expect(audit).toMatchObject({
      actor: { kind: "owner", id: OWNER }, action: "configure", capabilityId: m.id,
      targetVersion: 1, reason: "允许自动读取笔记", at: T0,
    });
    const d = env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: "2026-12-22T10:30:00.000Z" });
    expect(d).toMatchObject({
      capabilityId: m.id, configVersion: 1, enabled: true, riskClass: "read", effectKind: "none_read",
      riskFloor: "auto_allowed_candidate", approvalRequired: false, autoAllowed: true,
      outcome: "auto_allowed", reasonCode: "AUTO_ALLOWED", allowedScopes: ["notes:read"],
      budget: { maxCallsPerWindow: 20, windowSeconds: 60 }, stableKey: "superfish:notes.read",
    });
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.allowedScopes)).toBe(true);
    expect(Object.isFrozen(d.budget)).toBe(true);
    expect(d.allowedScopes).not.toBe(cfg.allowedScopes);
  });

  it("O2: without an explicit allowAuto, even an eligible read capability requires owner confirmation", () => {
    const env = makeEnv();
    const m = registerOk(env);
    const cfg = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], now: T0,
    }));
    expect(cfg.allowAuto).toBe(false);
    expect(cfg.budget).toBeNull();
    expect(cfg.expiresAt).toBeNull();
    const d = env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T0 });
    expect(d).toMatchObject({
      enabled: true, autoAllowed: false, approvalRequired: true, outcome: "owner_confirm",
      reasonCode: "OWNER_CONFIRM_REQUIRED", configVersion: 1,
    });
  });

  it("O3: non-idempotent read cannot configure allowAuto; risk ceiling error with zero writes", () => {
    const env = makeEnv();
    const m = registerOk(env, { idempotent: false });
    expect(m.riskFloor).toBe("owner_confirm");
    const before = counts(env);
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
    }), "CAPABILITY_RISK_CEILING");
    expect(counts(env)).toEqual(before);
    expect(env.store.getOwnerConfig(m.id)).toBeNull();
    const ok = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: false, allowedScopes: ["notes:read"], now: T0,
    }));
    expect(ok.configVersion).toBe(1);
    expect(env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T0 })).toMatchObject({
      autoAllowed: false, approvalRequired: true, outcome: "owner_confirm", reasonCode: "OWNER_CONFIRM_REQUIRED",
    });
  });

  it("O4: write/egress/execute/destructive always reject allowAuto=true and resolve approvalRequired=true/autoAllowed=false", () => {
    const classes: Array<{ riskClass: CompanionCapabilityRiskClass; effectKind: CompanionCapabilityEffectKind; idempotent: boolean }> = [
      { riskClass: "write", effectKind: "local_write", idempotent: true },
      { riskClass: "egress", effectKind: "external_write", idempotent: true },
      { riskClass: "execute", effectKind: "local_exec", idempotent: false },
      { riskClass: "destructive", effectKind: "external_write", idempotent: false },
    ];
    const env = makeEnv();
    classes.forEach((combo, index) => {
      const m = registerOk(env, {
        sourceId: "risk", toolName: `tool.${String(index)}`, riskClass: combo.riskClass,
        effectKind: combo.effectKind, idempotent: combo.idempotent,
      });
      expect(m.riskFloor).toBe("owner_confirm");
      const before = counts(env);
      expectFail(env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["scope:ok"], now: T0,
      }), "CAPABILITY_RISK_CEILING");
      expect(counts(env)).toEqual(before);
      const cfg = expectOk(env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowAuto: false, allowedScopes: ["scope:ok"], now: T0,
      }));
      expect(cfg.allowAuto).toBe(false);
      const d = env.store.resolveCapabilityPolicy(m.id, { scope: "scope:ok", now: T0 });
      expect(d).toMatchObject({
        enabled: true, riskClass: combo.riskClass, effectKind: combo.effectKind,
        approvalRequired: true, autoAllowed: false, outcome: "owner_confirm", reasonCode: "OWNER_CONFIRM_REQUIRED",
      });
    });
  });

  it("O4b: resolver re-checks risk floor defensively even if a tampered DB row says allow_auto=1 for a write capability", () => {
    const env = makeEnv();
    const m = registerOk(env, { riskClass: "write", effectKind: "local_write", idempotent: false });
    env.db.exec("DROP TRIGGER trg_sf_companion_capability_owner_configs_insert_guard");
    rawConfigInsert(env.db, {
      capability_id: m.id, owner_id: OWNER, enabled: 1, allow_auto: 1, allowed_scopes_json: '["scope:ok"]',
      configured_by_id: OWNER, configured_at: T0,
    });
    const d = env.store.resolveCapabilityPolicy(m.id, { scope: "scope:ok", now: T0 });
    expect(d).toMatchObject({
      enabled: true, riskClass: "write", effectKind: "local_write", approvalRequired: true,
      autoAllowed: false, outcome: "owner_confirm", reasonCode: "OWNER_CONFIRM_REQUIRED",
    });
  });

  it("O5: exact scope ACL — empty scopes, omitted scope, wrong scope, case mismatch and wildcard requests all deny SCOPE_DENIED", () => {
    const env = makeEnv();
    const m = registerOk(env);
    // Empty allowedScopes means no scope at all, never allow-all.
    expectOk(env.store.configureCapabilityOwner({ capabilityId: m.id, enabled: true, allowAuto: true, now: T0 }));
    for (const opts of [
      { scope: "notes:read", now: T0 }, { scope: "", now: T0 }, { scope: null, now: T0 },
      { now: T0 }, { scope: "*", now: T0 },
    ]) {
      const d = env.store.resolveCapabilityPolicy(m.id, opts);
      expect(d).toMatchObject({
        enabled: true, autoAllowed: false, approvalRequired: true, outcome: "deny",
        reasonCode: "SCOPE_DENIED", allowedScopes: [],
      });
    }
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read", "global:read"], now: T0,
    }));
    for (const scope of ["notes:write", "Notes:read", "notes:read ", " notes:read", "notes:*", "notes:read*", "notes:read?"]) {
      const d = env.store.resolveCapabilityPolicy(m.id, { scope, now: T0 });
      expect(d.reasonCode, JSON.stringify(scope)).toBe("SCOPE_DENIED");
      expect(d.outcome).toBe("deny");
      expect(d.enabled).toBe(true);
    }
    expect(env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T0 }).autoAllowed).toBe(true);
    expect(env.store.resolveCapabilityPolicy(m.id, { scope: "global:read", now: T0 }).autoAllowed).toBe(true);
  });

  it("O5b: configure rejects wildcard, empty, duplicate, over-long and malformed scopes with zero writes", () => {
    const env = makeEnv();
    const m = registerOk(env);
    const before = counts(env);
    const badScopes: unknown[] = [
      ["*"], ["read:*"], ["read:?"], [""], [" notes:read"], ["notes:read "], ["notes:read", "notes:read"],
      ["x".repeat(LIMITS.scopeMaxChars + 1)], [123], "notes:read", null,
      Array.from({ length: LIMITS.maxScopes + 1 }, (_, i) => `scope:${String(i)}`),
      ["bad scope"], ["bad\u0000scope"], ["bad\nscope"],
    ];
    for (const allowedScopes of badScopes) {
      expectFail(env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowedScopes,
      } as never), "CAPABILITY_INVALID");
    }
    expect(counts(env)).toEqual(before);
  });

  it("O6: expiry is enforced at now >= expiresAt; past/present expiresAt is rejected; explicit clock also expires immediately", () => {
    const dir = tempDir();
    const file = join(dir, "control.sqlite");
    const db = openDb(file);
    let clock = T0;
    let seq = 0;
    const store = new CompanionCapabilityRegistryStore(db, {
      ownerId: OWNER, now: () => clock, newId: () => `cp_exp_${++seq}`,
    });
    const m = expectOk(store.registerCapability(baseManifest()));
    for (const expiresAt of [T0, "2026-12-22T09:59:59.000Z", "not-a-date", 123]) {
      expectFail(store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
        expiresAt: expiresAt as never, now: T0,
      }), "CAPABILITY_INVALID");
    }
    expect(store.getOwnerConfig(m.id)).toBeNull();
    expectOk(store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
      expiresAt: T1, now: T0,
    }));
    expect(store.resolveCapabilityPolicy(m.id, { scope: "notes:read" })).toMatchObject({ autoAllowed: true, outcome: "auto_allowed" });
    expect(store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: "2026-12-22T10:59:59.999Z" }).autoAllowed).toBe(true);
    const atExpiry = store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T1 });
    expect(atExpiry).toMatchObject({
      configVersion: 1, enabled: false, approvalRequired: true, autoAllowed: false,
      outcome: "deny", reasonCode: "EXPIRED", allowedScopes: ["notes:read"],
    });
    clock = T1;
    expect(store.resolveCapabilityPolicy(m.id, { scope: "notes:read" }).reasonCode).toBe("EXPIRED");
    clock = "2026-12-22T12:00:00.000Z";
    expect(store.resolveCapabilityPolicy(m.id, { scope: "notes:read" }).reasonCode).toBe("EXPIRED");
  });

  it("O7: disabling appends a new version and denies immediately; re-enabling is a full snapshot that needs explicit allowAuto again", () => {
    const env = makeEnv();
    const m = registerOk(env);
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
    }));
    expect(env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T0 }).autoAllowed).toBe(true);
    const disabled = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:01.000Z", note: "owner revoked",
    }));
    expect(disabled).toMatchObject({ configVersion: 2, enabled: false, allowAuto: false, allowedScopes: [] });
    const denied = env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: "2026-12-22T10:00:02.000Z" });
    expect(denied).toMatchObject({
      configVersion: 2, enabled: false, approvalRequired: true, autoAllowed: false,
      outcome: "deny", reasonCode: "DISABLED",
    });
    const history = env.store.listConfigHistory(m.id);
    expect(history.map((c) => [c.configVersion, c.enabled, c.allowAuto])).toEqual([[2, false, false], [1, true, true]]);
    expect(env.store.listOwnerConfigs()).toHaveLength(1);
    expect(env.store.listOwnerConfigs()[0]!.configVersion).toBe(2);
    const reenabled = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], now: "2026-12-22T10:00:03.000Z",
    }));
    expect(reenabled).toMatchObject({ configVersion: 3, enabled: true, allowAuto: false });
    expect(env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: "2026-12-22T10:00:04.000Z" }))
      .toMatchObject({ enabled: true, autoAllowed: false, approvalRequired: true, outcome: "owner_confirm" });
  });

  it("O8: config versions increment monotonically; expectedConfigVersion CAS mismatch, unknown capability and backwards clock fail with zero writes", () => {
    const env = makeEnv();
    const m = registerOk(env);
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: "cp_missing", enabled: true, now: T0,
    }), "CAPABILITY_NOT_FOUND");
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, now: T0, expectedConfigVersion: 1,
    }), "CAPABILITY_CONFLICT");
    expect(counts(env).configs).toBe(0);
    const v1 = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0, expectedConfigVersion: 0,
    }));
    expect(v1.configVersion).toBe(1);
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:01.000Z", expectedConfigVersion: 0,
    }), "CAPABILITY_CONFLICT");
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:01.000Z", expectedConfigVersion: 99,
    }), "CAPABILITY_CONFLICT");
    for (const badExpected of [-1, 1.5, "1", null]) {
      expectFail(env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:01.000Z",
        expectedConfigVersion: badExpected as never,
      }), "CAPABILITY_INVALID");
    }
    const v2 = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: "2026-12-22T10:00:02.000Z", expectedConfigVersion: 1,
    }));
    expect(v2.configVersion).toBe(2);
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:01.000Z", expectedConfigVersion: 2,
    }), "CAPABILITY_INVALID");
    expect(env.store.listConfigHistory(m.id).map((c) => c.configVersion)).toEqual([2, 1]);
    expect(env.store.listAudit({ capabilityId: m.id }).filter((a) => a.action === "configure").map((a) => a.targetVersion))
      .toEqual([2, 1]);
  });

  it("O9: two real SQLite connections race with CAS: stale expectedConfigVersion conflicts with zero writes, retry succeeds", () => {
    const dir = tempDir("sf-cap-reg-race-");
    const file = join(dir, "control.sqlite");
    const dbA = openDb(file);
    const dbB = openDb(file);
    const storeA = new CompanionCapabilityRegistryStore(dbA, {
      ownerId: OWNER, now: () => "2026-12-22T10:00:00.000Z", newId: () => "cp_race_1",
    });
    const storeB = new CompanionCapabilityRegistryStore(dbB, { ownerId: OWNER, now: () => "2026-12-22T10:00:00.000Z" });
    const m = expectOk(storeA.registerCapability(baseManifest()));
    expectOk(storeA.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
      now: "2026-12-22T10:00:00.000Z", expectedConfigVersion: 0,
    }));
    expectOk(storeA.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
      now: "2026-12-22T10:00:01.000Z", expectedConfigVersion: 1,
    }));
    // Both connections saw current version 2 before either writes.
    expect(storeB.getOwnerConfig(m.id)!.configVersion).toBe(2);
    const win = expectOk(storeA.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
      now: "2026-12-22T10:00:02.000Z", expectedConfigVersion: 2,
    }));
    expect(win.configVersion).toBe(3);
    const lose = storeB.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:02.000Z", expectedConfigVersion: 2,
    });
    expectFail(lose, "CAPABILITY_CONFLICT");
    expect(num(dbB, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_configs")).toBe(3);
    expect(num(dbB, "SELECT COUNT(*) AS n FROM sf_companion_capability_audit WHERE action='configure'")).toBe(3);
    const retry = expectOk(storeB.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:03.000Z", expectedConfigVersion: 3,
    }));
    expect(retry.configVersion).toBe(4);
    expect(num(dbA, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_configs")).toBe(4);
    expect(storeA.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: "2026-12-22T10:00:04.000Z" }).reasonCode).toBe("DISABLED");
  });

  it("O10: budget bounds and shapes are validated conservatively and returned unchanged; no call counting exists", () => {
    const env = makeEnv();
    const m = registerOk(env);
    const invalidBudgets: unknown[] = [
      { maxCallsPerWindow: 0, windowSeconds: 1 },
      { maxCallsPerWindow: 1001, windowSeconds: 60 },
      { maxCallsPerWindow: 1.5, windowSeconds: 60 },
      { maxCallsPerWindow: 10, windowSeconds: 0 },
      { maxCallsPerWindow: 10, windowSeconds: 86401 },
      { maxCallsPerWindow: 10, windowSeconds: 1.5 },
      { maxCallsPerWindow: "10", windowSeconds: 60 },
      { maxCallsPerWindow: 10 },
      { windowSeconds: 60 },
      { maxCallsPerWindow: 10, windowSeconds: 60, extra: true },
      [10, 60], "10/60", 5, { maxCallsPerWindow: 10, windowSeconds: 60, resetAt: T1 },
    ];
    for (const budget of invalidBudgets) {
      expectFail(env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], budget: budget as never,
      }), "CAPABILITY_INVALID");
    }
    expect(env.store.getOwnerConfig(m.id)).toBeNull();
    const min = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
      budget: { maxCallsPerWindow: 1, windowSeconds: 1 }, now: T0,
    }));
    expect(min.budget).toEqual({ maxCallsPerWindow: 1, windowSeconds: 1 });
    const d = env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T0 });
    expect(d.budget).toEqual({ maxCallsPerWindow: 1, windowSeconds: 1 });
    const max = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"],
      budget: { maxCallsPerWindow: 1000, windowSeconds: 86400 }, now: "2026-12-22T10:00:01.000Z",
    }));
    expect(max.budget).toEqual({ maxCallsPerWindow: 1000, windowSeconds: 86400 });
    expect(max.configVersion).toBe(2);
    const none = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], budget: null, now: "2026-12-22T10:00:02.000Z",
    }));
    expect(none.budget).toBeNull();
    // Repeated resolves never change a budget or record call counts.
    for (let i = 0; i < 5; i += 1) env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: "2026-12-22T10:00:03.000Z" });
    expect(env.store.getOwnerConfig(m.id)!.budget).toBeNull();
    expect(num(env.db, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_configs")).toBe(3);
  });

  it("O11: note is optional bounded single-line text and is stored as data in config and audit reason", () => {
    const env = makeEnv();
    const m = registerOk(env);
    for (const note of ["", " ", "x".repeat(501), "line1\nline2", "note\u202Eevil", "note\u200Bzw", 123]) {
      expectFail(env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], note: note as never,
      }), "CAPABILITY_INVALID");
    }
    expect(env.store.getOwnerConfig(m.id)).toBeNull();
    const cfg = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], note: "  owner note <b>not html</b>  ", now: T0,
    }));
    expect(cfg.note).toBe("owner note <b>not html</b>");
    expect(env.store.listAudit()[0]!.reason).toBe("owner note <b>not html</b>");
    const cleared = expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], note: null, now: "2026-12-22T10:00:01.000Z",
    }));
    expect(cleared.note).toBeNull();
    expect(env.store.listAudit()[0]!.reason).toBeNull();
  });

  it("O12: forged authority fields (actor/ownerId/riskFloor/configVersion/approvedBy/token) and unknown fields are rejected with zero writes", () => {
    const env = makeEnv();
    const m = registerOk(env);
    const before = counts(env);
    const forged: Array<Record<string, unknown>> = [
      { actor: { kind: "owner", ownerId: OWNER } },
      { actor: { kind: "companion_model", id: "companion-1" } },
      { ownerId: OWNER },
      { owner_id: "other-owner" },
      { riskFloor: "auto_allowed_candidate" },
      { risk_floor: "auto_allowed_candidate" },
      { riskClass: "read" },
      { effectKind: "none_read" },
      { configVersion: 99 },
      { version: 99 },
      { approvedBy: OWNER },
      { approved_by: OWNER },
      { configuredBy: OWNER },
      { configured_by_id: OWNER },
      { token: "fake" },
      { grant: "fake" },
    ];
    for (const patch of forged) {
      expectFail(env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], ...patch,
      } as never), "CAPABILITY_FORBIDDEN");
    }
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowedScopes: ["notes:read"], extraField: true,
    } as never), "CAPABILITY_INVALID");
    for (const bad of [
      null, {}, { capabilityId: m.id }, { capabilityId: "", enabled: true },
      { capabilityId: m.id, enabled: "true" }, { capabilityId: 123, enabled: true },
      { capabilityId: m.id, enabled: true, allowAuto: "true" },
      { capabilityId: m.id, enabled: true, allowAuto: 1 },
      { capabilityId: m.id, enabled: true, allowedScopes: "notes:read" },
      { capabilityId: m.id, enabled: true, expiresAt: 123 },
      { capabilityId: m.id, enabled: true, expiresAt: "tomorrow" },
    ]) {
      expectFail(env.store.configureCapabilityOwner(bad as never), "CAPABILITY_INVALID");
    }
    expect(counts(env)).toEqual(before);
    expect(env.store.getOwnerConfig(m.id)).toBeNull();
  });

  it("O13: an unbound/other owner cannot open the bound store or write configs; direct SQL foreign-owner rows are rejected", () => {
    const env = makeEnv();
    const m = registerOk(env);
    expectStoreError(() => new CompanionCapabilityRegistryStore(env.db, { ownerId: "intruder", now: () => T0 }), "CAPABILITY_CONFLICT");
    expect(env.db.prepare("SELECT owner_id FROM sf_companion_capability_owner_binding WHERE singleton=1").get()?.owner_id).toBe(OWNER);
    // The store offers no unauthenticated "actor" parameter: authority is the bound owner only.
    expect(Object.keys(env.store)).not.toContain("actor");
    // Direct SQL config row claiming another owner must be rejected by the insert guard.
    expect(() => rawConfigInsert(env.db, {
      capability_id: m.id, owner_id: "intruder", configured_by_id: "intruder", enabled: 1, allow_auto: 0,
      allowed_scopes_json: '["notes:read"]', configured_at: T0,
    })).toThrow(/invalid companion capability owner config/i);
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_capability_owner_configs(capability_id,config_version,owner_id,enabled,allow_auto,allowed_scopes_json,budget_json,expires_at,note,configured_at,configured_by_kind,configured_by_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(m.id, 1, "intruder", 1, 0, '["notes:read"]', null, null, null, T0, "owner", "intruder"))
      .toThrow(/invalid companion capability owner config/i);
    expect(counts(env)).toEqual({ registry: 1, configs: 0, audit: 1, binding: 1 });
    // owner binding rows are immutable
    expect(() => env.db.exec("UPDATE sf_companion_capability_owner_binding SET owner_id='intruder' WHERE singleton=1"))
      .toThrow(/immutable/i);
    expect(() => env.db.exec("DELETE FROM sf_companion_capability_owner_binding WHERE singleton=1"))
      .toThrow(/immutable/i);
    expect(num(env.db, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_binding WHERE owner_id=?", OWNER)).toBe(1);
  });

  it("O14: two owner bindings are isolated across databases (independent catalog, config, audit; cross-open rejected)", () => {
    const envA = makeEnv({ ownerId: "owner-A", idTag: "a", prefix: "sf-cap-owner-a-" });
    const envB = makeEnv({ ownerId: "owner-B", idTag: "b", prefix: "sf-cap-owner-b-" });
    const mA = registerOk(envA);
    const mB = registerOk(envB);
    expect(mA.id).not.toBe(mB.id);
    expect(mA.stableKey).toBe(mB.stableKey);
    expect(envB.store.getOwnerConfig(mB.id)).toBeNull();
    expect(envB.store.listOwnerConfigs()).toEqual([]);
    expectOk(envA.store.configureCapabilityOwner({
      capabilityId: mA.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], budget: { maxCallsPerWindow: 3, windowSeconds: 60 }, now: T0,
    }));
    expectOk(envB.store.configureCapabilityOwner({
      capabilityId: mB.id, enabled: true, allowAuto: false, allowedScopes: ["notes:write"], now: T0,
    }));
    expect(envA.store.resolveCapabilityPolicy(mA.id, { scope: "notes:read", now: T0 }).autoAllowed).toBe(true);
    expect(envA.store.resolveCapabilityPolicy(mA.id, { scope: "notes:write", now: T0 }).reasonCode).toBe("SCOPE_DENIED");
    expect(envB.store.resolveCapabilityPolicy(mB.id, { scope: "notes:write", now: T0 })).toMatchObject({
      autoAllowed: false, approvalRequired: true, outcome: "owner_confirm",
    });
    expect(envB.store.resolveCapabilityPolicy(mB.id, { scope: "notes:read", now: T0 }).reasonCode).toBe("SCOPE_DENIED");
    // Cross-open with the other owner fails before any state change.
    expectStoreError(() => new CompanionCapabilityRegistryStore(envA.db, { ownerId: "owner-B", now: () => T0 }), "CAPABILITY_CONFLICT");
    expect(envA.store.getBinding().ownerId).toBe("owner-A");
    expect(envB.store.getBinding().ownerId).toBe("owner-B");
    expect(envA.store.listAudit().every((a) => a.actor.kind === "owner" ? a.actor.id === "owner-A" : true)).toBe(true);
    expect(envB.store.listAudit().filter((a) => a.action === "configure").every((a) => a.actor.id === "owner-B")).toBe(true);
    expect(num(envA.db, "SELECT COUNT(*) AS n FROM sf_companion_capability_owner_configs WHERE owner_id='owner-B'")).toBe(0);
  });
});

// ── DB invariants, direct SQL, audit, pure reads, views ─────────────────────────────────────

describe("DB invariants, direct SQL guards, audit and read-only views", () => {
  it("D1: direct SQL cannot delete config history or binding, rewrite configs/audit, or bypass risk/scope/budget checks", () => {
    const env = makeEnv();
    const write = registerOk(env, {
      toolName: "notes.write", riskClass: "write", effectKind: "local_write", idempotent: false,
    });
    const read = registerOk(env);
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: read.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
    }));
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: read.id, enabled: false, allowAuto: false, allowedScopes: ["notes:read"], now: "2026-12-22T10:00:01.000Z",
    }));
    const before = counts(env);
    // config + audit history immutable
    for (const sql of [
      "UPDATE sf_companion_capability_owner_configs SET enabled=1 WHERE capability_id='" + read.id + "'",
      "UPDATE sf_companion_capability_owner_configs SET allow_auto=1 WHERE capability_id='" + read.id + "'",
      "UPDATE sf_companion_capability_owner_configs SET allowed_scopes_json='[\"*\"]' WHERE capability_id='" + read.id + "'",
      "DELETE FROM sf_companion_capability_owner_configs WHERE capability_id='" + read.id + "'",
      "UPDATE sf_companion_capability_audit SET actor_id='intruder' WHERE capability_id='" + read.id + "'",
      "DELETE FROM sf_companion_capability_audit WHERE capability_id='" + read.id + "'",
      "UPDATE sf_companion_capability_owner_binding SET owner_id='intruder' WHERE singleton=1",
      "DELETE FROM sf_companion_capability_owner_binding WHERE singleton=1",
      "DELETE FROM sf_companion_capability_registry WHERE id='" + read.id + "'",
    ]) {
      expect(() => env.db.exec(sql), sql).toThrow();
    }
    expect(counts(env)).toEqual(before);

    // Direct SQL downgrade config inserts.
    const base = {
      owner_id: OWNER, configured_by_id: OWNER, configured_at: "2026-12-22T10:00:02.000Z", enabled: 1,
      allow_auto: 0, allowed_scopes_json: '["scope:ok"]',
    };
    // write manifest: version 1 is next; allow_auto=1 must be blocked by trigger
    expect(() => rawConfigInsert(env.db, {
      ...base, capability_id: write.id, config_version: 1, allow_auto: 1,
    })).toThrow(/invalid companion capability owner config/i);
    // version must be exactly max+1
    expect(() => rawConfigInsert(env.db, {
      ...base, capability_id: read.id, config_version: 99,
    })).toThrow(/invalid companion capability owner config/i);
    expect(() => rawConfigInsert(env.db, {
      ...base, capability_id: read.id, config_version: 2,
    })).toThrow();
    // wildcard, duplicate, non-string scopes
    for (const scopes of ['["*"]', '["notes:*"]', '["a","a"]', '[123]', '["bad scope"]', '{"x":1}']) {
      expect(() => rawConfigInsert(env.db, {
        ...base, capability_id: write.id, config_version: 1, allowed_scopes_json: scopes,
      }), scopes).toThrow();
    }
    // budget exact keys/bounds
    for (const budget of [
      '{"maxCallsPerWindow":10}', '{"maxCallsPerWindow":10,"windowSeconds":60,"extra":1}',
      '{"maxCallsPerWindow":0,"windowSeconds":60}', '{"maxCallsPerWindow":1001,"windowSeconds":60}',
      '{"maxCallsPerWindow":10,"windowSeconds":0}', '{"maxCallsPerWindow":10,"windowSeconds":86401}',
      '{"maxCallsPerWindow":1.5,"windowSeconds":60}', '{"maxCallsPerWindow":"10","windowSeconds":60}',
      '[]', 'not-json',
    ]) {
      expect(() => rawConfigInsert(env.db, {
        ...base, capability_id: write.id, config_version: 1, budget_json: budget,
      }), budget).toThrow();
    }
    // expiry not after configured_at
    expect(() => rawConfigInsert(env.db, {
      ...base, capability_id: write.id, config_version: 1, expires_at: "2026-12-22T10:00:02.000Z",
    })).toThrow(/CHECK constraint failed/i);
    expect(() => rawConfigInsert(env.db, {
      ...base, capability_id: write.id, config_version: 1, expires_at: "2026-12-22T09:00:00.000Z",
    })).toThrow(/CHECK constraint failed/i);
    // backwards configured_at
    expect(() => rawConfigInsert(env.db, {
      ...base, capability_id: read.id, config_version: 3, configured_at: "2026-12-22T09:00:00.000Z",
    })).toThrow(/invalid companion capability owner config/i);
    // forged actor kind
    expect(() => rawConfigInsert(env.db, {
      ...base, capability_id: write.id, config_version: 1, configured_by_kind: "model",
    })).toThrow();
    // audit provenance: configure must name an existing config of the bound owner; register must be host:registry
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_capability_audit(actor_kind,actor_id,action,capability_id,target_version,reason,at) VALUES ('host','registry','configure',?,1,NULL,?)",
    ).run(write.id, T0)).toThrow(/invalid companion capability audit provenance/i);
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_capability_audit(actor_kind,actor_id,action,capability_id,target_version,reason,at) VALUES ('owner','intruder','configure',?,1,NULL,?)",
    ).run(read.id, T0)).toThrow(/invalid companion capability audit provenance/i);
    expect(counts(env)).toEqual(before);
  });

  it("D2: a registry CHECK rejects a forged risk_floor; only the derived floor is accepted", () => {
    const db = openDb(join(tempDir(), "control.sqlite"));
    ensureMigrations(db, "control");
    expect(() => rawRegistryInsert(db, {
      id: "cp_forge_1", stable_key: "raw:forge", source_id: "raw", tool_name: "forge",
      risk_class: "write", effect_kind: "local_write", idempotent: 0, risk_floor: "auto_allowed_candidate",
    })).toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, {
      id: "cp_forge_2", stable_key: "raw:forge", source_id: "raw", tool_name: "forge",
      risk_class: "read", effect_kind: "none_read", idempotent: 1, risk_floor: "owner_confirm",
    })).toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, { id: "cp_bad_1", stable_key: "raw:tool", tool_provider: "native_direct" }))
      .toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, { id: "cp_bad_2", stable_key: "raw:tool", source: "direct" }))
      .toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, { id: "cp_bad_3", stable_key: "raw:tool", effect_kind: "read_only" }))
      .toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, { id: "cp_bad_4", stable_key: "raw:tool", risk_class: "admin" }))
      .toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, { id: "cp_bad_5", stable_key: "raw:other", source_id: "raw", tool_name: "tool" }))
      .toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, { id: "cp_bad_6", stable_key: "raw:tool", enabled: 2 }))
      .toThrow(/CHECK constraint failed/i);
    expect(() => rawRegistryInsert(db, { id: "cp_bad_7", stable_key: "raw:tool", production_ready: -1 }))
      .toThrow(/CHECK constraint failed/i);
    rawRegistryInsert(db);
    expect(num(db, "SELECT COUNT(*) AS n FROM sf_companion_capability_registry")).toBe(1);
  });

  it("A1: audit is append-only, ordered and free of token/secret columns; every view exposes no sensitive keys", () => {
    const env = makeEnv();
    const m = registerOk(env);
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], note: "v1", now: T0,
    }));
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:01.000Z", note: "revoked",
    }));
    const audit = env.store.listAudit();
    expect(audit.map((a) => [a.action, a.actor.kind, a.actor.id, a.targetVersion, a.reason])).toEqual([
      ["configure", "owner", OWNER, 2, "revoked"],
      ["configure", "owner", OWNER, 1, "v1"],
      ["register", "host", "registry", 1, null],
    ]);
    expect(audit.map((a) => a.seq)).toEqual([...audit.map((a) => a.seq)].sort((a, b) => b - a));
    const cols = env.db.prepare("PRAGMA table_info(sf_companion_capability_audit)").all().map((r) => String(r.name));
    expect(cols).toEqual(["seq", "actor_kind", "actor_id", "action", "capability_id", "target_version", "reason", "at"]);
    for (const col of cols) expect(col).not.toMatch(/token|secret|hash|password|credential|grant/i);
    expect(() => env.db.exec("UPDATE sf_companion_capability_audit SET reason='x'")).toThrow(/append-only/i);
    expect(() => env.db.exec("DELETE FROM sf_companion_capability_audit")).toThrow(/append-only/i);

    const forbiddenKey = /token|secret|password|credential|grant|ownerId|owner_id|allowAuto|riskFloor/i;
    const keysDeep = (value: unknown, out: string[] = []): string[] => {
      if (Array.isArray(value)) {
        for (const item of value) keysDeep(item, out);
      } else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          out.push(k);
          keysDeep(v, out);
        }
      }
      return out;
    };
    // Views never carry a token/secret field; they may legitimately expose policy fields.
    const decisionKeys = Object.keys(env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T0 }));
    for (const key of decisionKeys) expect(key).not.toMatch(/token|secret|password|credential|grant/i);
    const auditKeys = keysDeep(audit);
    expect(auditKeys.some((k) => /token|secret|password|credential|grant|hash/i.test(k))).toBe(false);
    const manifest = env.store.getCapability(m.id)!;
    expect(Object.keys(manifest)).not.toContain("token");
    expect(JSON.stringify({ manifest, audit, configs: env.store.listOwnerConfigs() })).not.toMatch(/bearer\s|sk-[A-Za-z0-9]/i);
    expect(forbiddenKey.test(JSON.stringify(audit))).toBe(false);
  });

  it("A2: failed writes (invalid, risk ceiling, CAS conflict) leave config history and audit sequence unchanged", () => {
    const env = makeEnv();
    const m = registerOk(env);
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
    }));
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: false, allowedScopes: ["notes:read"], now: "2026-12-22T10:00:01.000Z",
    }));
    const before = counts(env);
    const seqBefore = Math.max(...env.store.listAudit().map((a) => a.seq));
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, now: "2026-12-22T10:00:02.000Z", expectedConfigVersion: 0,
    }), "CAPABILITY_CONFLICT");
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, allowedScopes: ["bad scope"], now: "2026-12-22T10:00:02.000Z",
    }), "CAPABILITY_INVALID");
    expectFail(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: false, actor: "owner", now: "2026-12-22T10:00:02.000Z",
    } as never), "CAPABILITY_FORBIDDEN");
    expect(counts(env)).toEqual(before);
    expect(Math.max(...env.store.listAudit().map((a) => a.seq))).toBe(seqBefore);
    expect(env.store.listConfigHistory(m.id)).toHaveLength(2);
  });

  it("P1: unregistered capability resolves to a frozen deny with CAPABILITY_NOT_ENABLED and no registry/config rows", () => {
    const env = makeEnv();
    const before = counts(env);
    const d = env.store.resolveCapabilityPolicy("cp_does_not_exist", { scope: "notes:read", now: T0 });
    expect(d).toEqual({
      capabilityId: "cp_does_not_exist", configVersion: 0, enabled: false, riskClass: null, effectKind: null,
      riskFloor: null, approvalRequired: true, autoAllowed: false, outcome: "deny",
      reasonCode: "CAPABILITY_NOT_ENABLED", allowedScopes: [], budget: null, stableKey: null,
    });
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.allowedScopes)).toBe(true);
    expect(env.store.getCapability("cp_does_not_exist")).toBeNull();
    expect(env.store.getOwnerConfig("cp_does_not_exist")).toBeNull();
    expect(counts(env)).toEqual(before);
  });

  it("P2: manifest productionReady=false / enabled=false / missing owner config each deny before any auto decision", () => {
    const env = makeEnv();
    const notReady = registerOk(env, { toolName: "notes.not_ready", productionReady: false });
    const manifestDisabled = registerOk(env, { toolName: "notes.disabled", enabled: false });
    const live = registerOk(env, { toolName: "notes.live" });
    for (const m of [notReady, manifestDisabled, live]) {
      if (m.id === live.id) continue;
      const result = env.store.configureCapabilityOwner({
        capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
      });
      if (result.ok) expect(result.data.allowAuto).toBe(true); // config allowed: risk floor is candidate; manifest gate still denies below.
      else expectFail(result, "CAPABILITY_RISK_CEILING");
    }
    // Missing owner config -> DISABLED
    expect(env.store.resolveCapabilityPolicy(live.id, { scope: "notes:read", now: T0 })).toMatchObject({
      configVersion: 0, enabled: false, approvalRequired: true, autoAllowed: false, outcome: "deny", reasonCode: "DISABLED",
    });
    // productionReady=false cannot be used even with owner allowAuto + exact scope
    expect(env.store.resolveCapabilityPolicy(notReady.id, { scope: "notes:read", now: T0 })).toMatchObject({
      configVersion: 1, enabled: false, approvalRequired: true, autoAllowed: false, outcome: "deny",
      reasonCode: "CAPABILITY_NOT_ENABLED", riskClass: "read", effectKind: "none_read",
    });
    // manifest enabled=false -> DISABLED
    expect(env.store.resolveCapabilityPolicy(manifestDisabled.id, { scope: "notes:read", now: T0 })).toMatchObject({
      configVersion: 1, enabled: false, approvalRequired: true, autoAllowed: false, outcome: "deny", reasonCode: "DISABLED",
    });
    // live capability with owner config gets autoAllowed
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: live.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
    }));
    expect(env.store.resolveCapabilityPolicy(live.id, { scope: "notes:read", now: T0 })).toMatchObject({
      enabled: true, autoAllowed: true, approvalRequired: false, outcome: "auto_allowed", reasonCode: "AUTO_ALLOWED",
    });
  });

  it("P3: resolve is pure — table rows, audit sequence and policy state are identical before/after many resolves; no executor exists", () => {
    const env = makeEnv();
    const m = registerOk(env);
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
    }));
    const snapshot = () => ({
      registry: env.db.prepare("SELECT * FROM sf_companion_capability_registry ORDER BY id").all(),
      configs: env.db.prepare("SELECT * FROM sf_companion_capability_owner_configs ORDER BY capability_id, config_version").all(),
      audit: env.db.prepare("SELECT * FROM sf_companion_capability_audit ORDER BY seq").all(),
      binding: env.db.prepare("SELECT * FROM sf_companion_capability_owner_binding").all(),
    });
    const before = snapshot();
    for (const [scope, now] of [
      ["notes:read", T0], ["notes:read", "2026-12-22T10:10:00.000Z"], ["wrong", T0], [undefined, T0],
    ] as Array<[string | undefined, string]>) {
      env.store.resolveCapabilityPolicy(m.id, scope === undefined ? { now } : { scope, now });
    }
    env.store.resolveCapabilityPolicy("cp_missing", { scope: "x", now: T0 });
    expect(snapshot()).toEqual(before);
    const methods = Object.getOwnPropertyNames(CompanionCapabilityRegistryStore.prototype);
    expect(methods.some((name) => /execute|invoke|grant|issue|dispatch|run|mint/i.test(name))).toBe(false);
    expect(methods).toEqual(expect.arrayContaining(["registerCapability", "configureCapabilityOwner", "resolveCapabilityPolicy"]));
  });

  it("P4: catalog/owner list views are bounded immutable projections with deterministic ordering and pagination", () => {
    const env = makeEnv();
    const b = registerOk(env, { toolName: "notes.write", riskClass: "write", effectKind: "local_write", idempotent: false, displayName: "写入笔记" });
    const a = registerOk(env);
    expect(env.store.listCapabilities().map((m) => m.stableKey)).toEqual(["superfish:notes.read", "superfish:notes.write"]);
    expect(env.store.listOwnerConfigs()).toEqual([]);
    expectOk(env.store.configureCapabilityOwner({ capabilityId: a.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0 }));
    expectOk(env.store.configureCapabilityOwner({ capabilityId: a.id, enabled: true, allowAuto: false, allowedScopes: ["notes:read"], now: "2026-12-22T10:00:01.000Z" }));
    expectOk(env.store.configureCapabilityOwner({ capabilityId: b.id, enabled: true, allowedScopes: ["notes:write"], now: "2026-12-22T10:00:02.000Z" }));
    expect(env.store.listOwnerConfigs().map((c) => [c.capabilityId, c.configVersion])).toEqual([[b.id, 1], [a.id, 2]]);
    expect(env.store.listConfigHistory(a.id).map((c) => c.configVersion)).toEqual([2, 1]);
    expect(env.store.listConfigHistory(a.id, { limit: 1, offset: 1 }).map((c) => c.configVersion)).toEqual([1]);
    expect(env.store.listAudit({ limit: 2 }).map((x) => x.action)).toEqual(["configure", "configure"]);
    expect(env.store.listAudit({ capabilityId: a.id }).map((x) => [x.action, x.targetVersion])).toEqual([
      ["configure", 2], ["configure", 1], ["register", 1],
    ]);
    expect(env.store.listAudit({ capabilityId: a.id, limit: 1, offset: 1 }).map((x) => x.action)).toEqual(["configure"]);
    for (const bad of [{ limit: 0 }, { limit: -1 }, { offset: -1 }, { limit: 1.5 }, { limit: "1" }, { extra: true }]) {
      expect(() => env.store.listAudit(bad as never)).toThrow(CompanionCapabilityRegistryError);
    }
    expect(() => env.store.listCapabilities()).not.toThrow();
    const manifest = env.store.getCapability(a.id)!;
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(typeof manifest.inputSchema).toBe("object");
    const list = env.store.listCapabilities();
    list.length = 0;
    expect(env.store.listCapabilities()).toHaveLength(2);
  });

  it("P5: decisions and manifest views carry only explicit allow-listed fields — no row spread, no SQL-row leakage", () => {
    const env = makeEnv();
    const m = registerOk(env);
    expectOk(env.store.configureCapabilityOwner({
      capabilityId: m.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], now: T0,
    }));
    const decision = env.store.resolveCapabilityPolicy(m.id, { scope: "notes:read", now: T0 });
    expect(Object.keys(decision).sort()).toEqual([
      "allowedScopes", "approvalRequired", "autoAllowed", "budget", "capabilityId", "configVersion",
      "effectKind", "enabled", "outcome", "reasonCode", "riskClass", "riskFloor", "stableKey",
    ]);
    expect(Object.keys(env.store.getCapability(m.id)!).sort()).toEqual([
      "argsDigestRequired", "description", "displayName", "effectKind", "enabled", "id", "idempotent",
      "inputSchema", "inputSchemaDigest", "productionReady", "registeredAt", "riskClass", "riskFloor",
      "source", "sourceId", "sourceRef", "stableKey", "toolName", "toolProvider", "updatedAt",
    ]);
    expect(Object.keys(env.store.getOwnerConfig(m.id)!).sort()).toEqual([
      "allowAuto", "allowedScopes", "budget", "capabilityId", "configVersion", "configuredAt",
      "configuredBy", "configuredById", "enabled", "expiresAt", "note", "ownerId",
    ]);
    expect(JSON.stringify(decision)).not.toContain("ownerId");
  });

  it("P6: resolve rejects malformed arguments/options rather than guessing", () => {
    const env = makeEnv();
    for (const badId of ["", " bad", "bad id", "x".repeat(129), 123, null]) {
      expect(() => env.store.resolveCapabilityPolicy(badId as never)).toThrow(CompanionCapabilityRegistryError);
    }
    for (const badOptions of [null, [], { scope: 123 }, { scope: {} }, { extra: true }, { now: "not-a-date" }, { now: 42 }]) {
      expect(() => env.store.resolveCapabilityPolicy("cp_any", badOptions as never)).toThrow(CompanionCapabilityRegistryError);
    }
    // `scope: undefined` is treated as no scope, not an error.
    expect(env.store.resolveCapabilityPolicy("cp_any", { scope: undefined }).reasonCode).toBe("CAPABILITY_NOT_ENABLED");
  });
});
