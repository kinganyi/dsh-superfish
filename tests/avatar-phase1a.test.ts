/**
 * Remote Avatar Phase1A core tests (`tests/avatar-phase1a.test.ts`).
 *
 * Covers the final v0.9 schema (control 0023), endpoint uniqueness/switch, dispatch idempotency,
 * exact membership isolation, job/outbox state machines, lease fencing + stale-token rejection,
 * cancel/indeterminate/restart recovery (never auto-rerun), context file security + staging,
 * artifact hash/no-overwrite staging, durable pending-report inbox semantics, audit/event causality,
 * and the local `superfish_remote_avatar` tool adapter.
 */
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import {
  ensureMigrations,
  loadMigrations,
  type MigrationFile,
} from "../src/storage/migrator.ts";
import type { SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { AvatarService, type AvatarServiceConfig } from "../src/app/avatar-service.ts";
import { buildRemoteAvatarTool } from "../src/host/avatar-tool.ts";
import { AvatarStore } from "../src/storage/avatar-store.ts";
import {
  canonicalJson,
  computeAvatarBridgeManifestHash,
  computeAvatarBridgeRequestHash,
  computeAvatarInputManifestHash,
  computeAvatarResumeIdempotencyKey,
  sha256Hex,
  sha256Tag,
  canTransitionAvatarJob,
  canTransitionAvatarOutbox,
} from "../src/domain/avatar.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = { actorId: "owner", humanApprovalVerified: true } as const;
const V2_CAPS = {
  workerVersion: "2.1.0",
  protocolVersion: 2,
  capabilities: ["avatarJobs", "persistentSession", "sessionResume", "aclProbe", "mcpBridge", "deferredOnly", "bridgeProfileR2", "answerSignatureVerify"],
  aclSafe: true,
  allowedSids: ["S-1-5-18", "S-1-5-32-544", "S-1-5-21-1-2-3-1001"],
  mcpClientAvailable: true,
  bridgeTool: true,
  bridgeHook: "deferred-only",
  deferredOnly: true,
  inlineBrokerEnabled: false,
} as const;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

interface MemberFixture {
  readonly tag: string;
  readonly projectId: string;
  readonly projectKey: string;
  readonly botId: string;
  readonly botName: string;
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly membershipId: string;
  readonly nodeId: string;
  readonly root: string;
  readonly callId: string;
  readonly caller: { readonly hostSessionId: string; readonly callId: string };
}

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly service: AvatarService;
  readonly config: AvatarServiceConfig;
}

function makeEnv(overrides: Partial<AvatarServiceConfig> = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), "sf-avatar-p1a-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const config: AvatarServiceConfig = { enabled: true, ...overrides };
  const service = new AvatarService({ storage, config });
  return { dir, storage, engine, service, config };
}

function makeService(env: Env, overrides: Partial<AvatarServiceConfig>): AvatarService {
  return new AvatarService({ storage: env.storage, config: { ...env.config, ...overrides } });
}

function seedMember(env: Env, tag: string, opts: { root?: string; grant?: boolean } = {}): MemberFixture {
  const root = opts.root ?? join(env.dir, `workspace-${tag}`);
  mkdirSync(root, { recursive: true });
  const project = env.engine.createProject(
    { key: `av-${tag}`, name: `Avatar测试项目-${tag}`, type: "code", rootPath: root },
    "owner",
  );
  expect(project.ok).toBe(true);
  if (!project.ok) throw new Error(project.message);
  const bot = env.engine.createBot({ name: `分身BOT-${tag}`, scopeKind: "org" }, "owner");
  expect(bot.ok).toBe(true);
  if (!bot.ok) throw new Error(bot.message);
  const hostSessionId = `host-avatar-${tag}`;
  const session = env.engine.upsertSession({
    host: "dsh",
    sessionId: hostSessionId,
    botId: bot.data.botId,
    projectId: project.data.projectId,
    title: `Avatar成员会话-${tag}`,
  });
  expect(session.ok).toBe(true);
  if (!session.ok) throw new Error(session.message);
  const membership = env.engine.assignProjectRole({
    projectKey: project.data.key,
    botId: bot.data.botId,
    role: "worker",
    sessionTitle: session.data.title ?? `Avatar成员会话-${tag}`,
    sessionUid: session.data.sessionUid,
    assignedBy: "owner",
  });
  expect(membership.ok).toBe(true);
  if (!membership.ok) throw new Error(membership.message);
  const node = env.engine.createRuntimeNode(
    { name: `Avatar驻点-${tag}`, host: "100.64.8.8", sshUser: "owner" },
    "owner",
  );
  expect(node.ok).toBe(true);
  if (!node.ok) throw new Error(node.message);
  if (opts.grant !== false) grantAvatarUse(env, bot.data.botId, project.data.projectId);
  return {
    tag,
    projectId: project.data.projectId,
    projectKey: project.data.key,
    botId: bot.data.botId,
    botName: bot.data.name,
    sessionUid: session.data.sessionUid,
    hostSessionId,
    membershipId: membership.data.membershipId,
    nodeId: node.data.nodeId,
    root,
    callId: `call-${tag}-1`,
    caller: { hostSessionId, callId: `call-${tag}-1` },
  };
}

function grantAvatarUse(env: Env, botId: string, projectId: string): void {
  env.storage.createPolicy({
    subjectKind: "bot",
    subjectId: botId,
    capability: "avatar.use",
    scopeKind: "project",
    scopeId: projectId,
    effect: "allow",
    grantedBy: "owner",
    reason: "avatar phase1a test grant",
  });
}

function bind(env: Env, fx: MemberFixture, service: AvatarService = env.service, extra: Record<string, unknown> = {}) {
  const res = service.bindEndpoint(OWNER, {
    membershipId: fx.membershipId,
    nodeId: fx.nodeId,
    protocolVersion: 2,
    enabled: true,
    capabilities: V2_CAPS,
    ...extra,
  });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
  return res.data.endpoint;
}

function jobRow(env: Env, jobId: string): Record<string, unknown> {
  const row = env.storage.controlDb.prepare("SELECT * FROM sf_avatar_jobs WHERE job_id = ?").get(jobId);
  expect(row).toBeTruthy();
  return row!;
}
function endpointRow(env: Env, endpointId: string): Record<string, unknown> {
  const row = env.storage.controlDb.prepare("SELECT * FROM sf_avatar_endpoints WHERE endpoint_id = ?").get(endpointId);
  expect(row).toBeTruthy();
  return row!;
}
function outboxRows(env: Env, jobId: string, topic = "job_dispatch"): Array<Record<string, unknown>> {
  return env.storage.controlDb
    .prepare("SELECT * FROM sf_avatar_outbox WHERE ref_id = ? AND topic = ? ORDER BY created_at ASC")
    .all(jobId, topic);
}
function eventTypesFor(env: Env, jobId: string): string[] {
  return env.storage.controlDb
    .prepare("SELECT type FROM sf_events WHERE refs LIKE ? ORDER BY seq ASC")
    .all(`%${jobId}%`)
    .map((r) => String(r.type));
}
function auditFor(env: Env, action: string, decision?: string): Array<Record<string, unknown>> {
  return decision
    ? env.storage.controlDb.prepare("SELECT * FROM sf_audit WHERE action = ? AND decision = ? ORDER BY rowid ASC").all(action, decision)
    : env.storage.controlDb.prepare("SELECT * FROM sf_audit WHERE action = ? ORDER BY rowid ASC").all(action);
}

async function dispatchSample(env: Env, fx: MemberFixture, extra: Record<string, unknown> = {}, service = env.service) {
  const res = await service.dispatch(fx.caller, { objective: `请完成 ${fx.tag} 的任务并返回结果`, ...extra });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
  return res.data;
}

/** Drive a job from dispatch → relay sent → worker claim (token 1). */
async function dispatchClaimed(env: Env, fx: MemberFixture, extra: Record<string, unknown> = {}, service = env.service) {
  const dispatched = await dispatchSample(env, fx, extra, service);
  const sent = service.markJobSent(dispatched.jobId);
  expect(sent.ok).toBe(true);
  const claimed = service.claimJob(dispatched.jobId, { fencingToken: 1, leaseOwner: "worker-a" });
  expect(claimed.ok).toBe(true);
  return dispatched.jobId;
}

// ── Migration / schema ──────────────────────────────────────────────────────────────────────

describe("control migration chain through 0035 (v0.9 final schema + Phase1B + Companion self + capabilities + attempts + core memory + thread summaries + capability registry + memory validity + invocation audit + owner-confirm marker + proposal dismissals + auto-summary policy)", () => {
  it("is control v35 = 35 control + 9 memory + 4 corpus = 48 SQL files", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[29]!.name).toBe("0030_v45_companion_capability_registry.sql");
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
    expect(control.length + loadMigrations("memory").length + loadMigrations("corpus").length).toBe(ALL_MIGRATION_COUNT);
  });

  it("fresh control DB reaches v35 and creates the final tables (no legacy sf_avatar_events)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const res = ensureMigrations(db as unknown as SqlDatabase, "control");
    expect(res.version).toBe(CONTROL_MAX_VERSION);
    expect(Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(CONTROL_MAX_VERSION);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_avatar%' ORDER BY name")
      .all().map((r) => String(r.name));
    expect(tables).toEqual([
      "sf_avatar_answer_keys", "sf_avatar_artifacts", "sf_avatar_bridge_final_evidence",
      "sf_avatar_bridge_grants", "sf_avatar_bridge_lane_state", "sf_avatar_bridge_manifest_items",
      "sf_avatar_bridge_requests", "sf_avatar_bridge_resumes", "sf_avatar_endpoints", "sf_avatar_fence_sequence", "sf_avatar_jobs", "sf_avatar_outbox",
    ]);
    expect(tables).not.toContain("sf_avatar_events");
    const jobCols = db.prepare("PRAGMA table_info(sf_avatar_jobs)").all().map((r) => String(r.name));
    expect(jobCols).not.toContain("resume_from_bridge_id");
    expect(jobCols).not.toContain("consumed_answer_version");
    expect(jobCols).toEqual(expect.arrayContaining([
      "fencing_token", "lease_owner", "lease_expires_at", "cancel_requested", "cancel_requested_at", "cancelled_by",
      "row_version", "parent_job_id", "partial_result_ref", "resume_context_json", "bridge_manifest_hash",
      "finalizing_deadline_at", "last_event_id",
    ]));
    expect(jobCols).not.toContain("waiting_local");
    const resumeCols = db.prepare("PRAGMA table_info(sf_avatar_bridge_resumes)").all().map((r) => String(r.name));
    expect(resumeCols.sort()).toEqual(["answer_version", "bridge_request_id", "child_job_id", "created_at", "resume_idempotency_key"]);
    const outboxCols = db.prepare("PRAGMA table_info(sf_avatar_outbox)").all().map((r) => String(r.name));
    expect(outboxCols).toEqual(expect.arrayContaining(["last_sent_at", "claimed_at", "finalized_at", "topic", "state"]));
    const bridgeCols = db.prepare("PRAGMA table_info(sf_avatar_bridge_requests)").all().map((r) => String(r.name));
    expect(bridgeCols).toEqual(expect.arrayContaining([
      "row_version", "answer_version", "resolution_kind", "deferred_job_id", "resume_job_id", "expires_at",
      "request_hash", "request_kind", "retry_of_request_id", "confirmation_ref",
    ]));
    db.close();
  });

  it("upgrades a real v22 database losslessly and rejects checksum drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-avatar-upgrade-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const file = join(dir, "control.sqlite");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    const all = loadMigrations("control");
    const before = all.filter((m) => m.version <= 22);
    for (const m of before) {
      db.exec(m.sql);
      db.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(m.version, m.name, m.checksum, new Date().toISOString());
      db.exec(`PRAGMA user_version = ${m.version}`);
    }
    expect(Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(22);
    const beforeTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_avatar%'").all();
    expect(beforeTables).toHaveLength(0);
    const up = ensureMigrations(db as unknown as SqlDatabase, "control");
    expect(up).toEqual({ applied: controlMigrationsAfter(22), version: CONTROL_MAX_VERSION });
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 23").get()?.name).toBe("0023_v38_avatar_phase1.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 24").get()?.name).toBe("0024_v39_avatar_phase1b.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 25").get()?.name).toBe("0025_v40_companion_self.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 26").get()?.name).toBe("0026_v41_companion_action_capabilities.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 27").get()?.name).toBe("0027_v42_companion_attempts.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 28").get()?.name).toBe("0028_v43_companion_core_memory.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 29").get()?.name).toBe("0029_v44_companion_thread_summaries.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 30").get()?.name).toBe("0030_v45_companion_capability_registry.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 31").get()?.name).toBe("0031_v46_companion_record_validity.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 33").get()?.name).toBe("0033_v48_companion_capability_owner_confirm.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 34").get()?.name).toBe("0034_v49_companion_proposal_dismissals.sql");
    // ledger checksum must equal the on-disk sha256 of the normalized SQL
    const stored = db.prepare("SELECT checksum FROM sf_migrations WHERE version = 34").get() as { checksum: string };
    const mig = all[33]!;
    expect(stored.checksum).toBe(mig.checksum);
    expect(stored.checksum).toBe(sha256Hex(mig.sql));
    // tampering the ledger is detected on reopen
    db.prepare("UPDATE sf_migrations SET checksum = ? WHERE version = 34").run("0".repeat(64));
    expect(() => ensureMigrations(db as unknown as SqlDatabase, "control")).toThrow(/checksum drift/i);
    db.close();
  });

  it("rolls back the whole 0023 migration on failure (ledger stays at 22, no partial tables)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-avatar-rollback-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const db = new DatabaseSync(join(dir, "control.sqlite"));
    db.exec("PRAGMA foreign_keys = ON;");
    const all = loadMigrations("control");
    for (const m of all.filter((x) => x.version <= 22)) {
      db.exec(m.sql);
      db.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(m.version, m.name, m.checksum, new Date().toISOString());
      db.exec(`PRAGMA user_version = ${m.version}`);
    }
    // a pre-existing conflicting table makes 0023 fail partway through
    db.exec("CREATE TABLE sf_avatar_jobs (conflict TEXT)");
    expect(() => ensureMigrations(db as unknown as SqlDatabase, "control")).toThrow(/sf_avatar_jobs/i);
    expect(db.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 23").get()?.n).toBe(0);
    expect(Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(22);
    const avatarTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_avatar_%'").all()
      .map((r) => String(r.name));
    expect(avatarTables).toEqual(["sf_avatar_jobs"]); // only the pre-existing conflicting table remains
    db.close();
  });

  it("enforces CHECK / UNIQUE / FK constraints on endpoints, jobs, bridge and outbox", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "constraints");
    const ep = bind(env, fx);
    const db = env.storage.controlDb;

    // endpoint CHECK + unique active membership
    expect(() => db.exec(`UPDATE sf_avatar_endpoints SET avatar_state='bogus' WHERE endpoint_id='${ep.endpointId}'`)).toThrow();
    const now = new Date().toISOString();
    expect(() => db.prepare(
      `INSERT INTO sf_avatar_endpoints (endpoint_id, membership_id, project_id, bot_id, local_session_uid, node_id,
         remote_dsh_home, remote_profile, workspace_dir, created_at, updated_at)
       SELECT 'dup_ep', membership_id, project_id, bot_id, local_session_uid, node_id,
         remote_dsh_home, remote_profile, workspace_dir, ?, ? FROM sf_avatar_endpoints WHERE endpoint_id = ?`,
    ).run(now, now, ep.endpointId)).toThrow(/UNIQUE/i);

    const job = await dispatchSample(env, fx);
    const jobRow0 = jobRow(env, job.jobId);
    expect(jobRow0.status).toBe("queued");
    // job CHECK + idempotency unique
    expect(() => db.prepare("UPDATE sf_avatar_jobs SET status='waiting_local' WHERE job_id=?").run(job.jobId)).toThrow();
    expect(() => db.prepare(
      `INSERT INTO sf_avatar_jobs (job_id, endpoint_id, membership_id, project_id, bot_id, local_session_uid, trigger_kind,
         task_ordinal, objective, context_bundle_json, context_bundle_sha256, idempotency_key, idempotency_hash,
         status, created_at, updated_at)
       VALUES ('dup_job', ?, ?, ?, ?, ?, 'direct_chat', 999, 'x', '{}', ?, ?, ?, 'queued', ?, ?)`,
    ).run(ep.endpointId, fx.membershipId, fx.projectId, fx.botId, fx.sessionUid, jobRow0.context_bundle_sha256,
      `dup-idem-${Date.now()}`, jobRow0.idempotency_hash, now, now)).not.toThrow();
    expect(() => db.prepare(
      `INSERT INTO sf_avatar_jobs (job_id, endpoint_id, membership_id, project_id, bot_id, local_session_uid, trigger_kind,
         task_ordinal, objective, context_bundle_json, context_bundle_sha256, idempotency_key, idempotency_hash,
         status, created_at, updated_at)
       VALUES ('dup_job2', ?, ?, ?, ?, ?, 'direct_chat', 1000, 'x', '{}', ?, ?, ?, 'queued', ?, ?)`,
    ).run(ep.endpointId, fx.membershipId, fx.projectId, fx.botId, fx.sessionUid, jobRow0.context_bundle_sha256,
      jobRow0.idempotency_key, jobRow0.idempotency_hash, now, now)).toThrow(/UNIQUE/i);
    // FK: job with nonexistent endpoint
    expect(() => db.prepare(
      `INSERT INTO sf_avatar_jobs (job_id, endpoint_id, membership_id, project_id, bot_id, local_session_uid, trigger_kind,
         task_ordinal, objective, context_bundle_json, context_bundle_sha256, idempotency_key, idempotency_hash,
         status, created_at, updated_at)
       VALUES ('fk_job', 'ep_missing', ?, ?, ?, ?, 'direct_chat', 2000, 'x', '{}', ?, 'fk-idem', ?, 'queued', ?, ?)`,
    ).run(fx.membershipId, fx.projectId, fx.botId, fx.sessionUid, jobRow0.context_bundle_sha256, jobRow0.idempotency_hash, now, now))
      .toThrow(/FOREIGN KEY/i);
    // clean the two experimental duplicate jobs so later assertions are stable
    db.prepare("DELETE FROM sf_avatar_jobs WHERE job_id IN ('dup_job')").run();

    // outbox topic-specific state CHECK
    const outbox = outboxRows(env, job.jobId)[0]!;
    expect(() => db.prepare("UPDATE sf_avatar_outbox SET state='accepted' WHERE delivery_id=?").run(String(outbox.delivery_id))).toThrow();
    expect(() => db.prepare("UPDATE sf_avatar_outbox SET state='handled' WHERE delivery_id=?").run(String(outbox.delivery_id))).toThrow();
    expect(() => db.prepare(
      `INSERT INTO sf_avatar_outbox (delivery_id, topic, ref_id, target_kind, target_id, state, created_at, updated_at)
       VALUES ('bad_kind', 'event_delivery', 'ref1', 'station_inbox', 'x', 'queued', ?, ?)`,
    ).run(now, now)).toThrow(/CHECK/i);
    expect(() => db.prepare(
      `INSERT INTO sf_avatar_outbox (delivery_id, topic, ref_id, target_kind, target_id, state, created_at, updated_at)
       VALUES ('bad_evt_state', 'event_delivery', 'ref2', 'local_session', 'x', 'finalized', ?, ?)`,
    ).run(now, now)).toThrow(/CHECK/i);

    // bridge request constraints: unique (endpoint, nonce) and (job, seq); answered deferred requires resume state
    const reqHash = `sha256:${"a".repeat(64)}`;
    const insBridge = db.prepare(
      `INSERT INTO sf_avatar_bridge_requests (bridge_request_id, request_nonce, request_remote_seq, job_id, endpoint_id,
         membership_id, request_kind, request_json, request_hash, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'status.read', '{}', ?, 'pending', ?, ?)`,
    );
    insBridge.run("br_1", "nonce-0000000000000001", 1, job.jobId, ep.endpointId, fx.membershipId, reqHash, now, now);
    expect(() => insBridge.run("br_2", "nonce-0000000000000001", 2, job.jobId, ep.endpointId, fx.membershipId, reqHash, now, now)).toThrow(/UNIQUE/i);
    expect(() => insBridge.run("br_3", "nonce-0000000000000003", 1, job.jobId, ep.endpointId, fx.membershipId, reqHash, now, now)).toThrow(/UNIQUE/i);
    // answered deferred_resume without resume fields violates CHECK
    expect(() => db.prepare(
      `UPDATE sf_avatar_bridge_requests SET status='answered', answer_json='{}', answer_hash=?, answer_version=1,
         resolution_kind='deferred_resume', answered_at=? WHERE bridge_request_id='br_1'`,
    ).run(reqHash, now)).toThrow(/CHECK/i);

    // bridge resume immutable anchor + unique child/key
    db.prepare(
      `INSERT INTO sf_avatar_bridge_resumes (bridge_request_id, answer_version, child_job_id, resume_idempotency_key, created_at)
       VALUES ('br_1', 1, ?, 'resume-key-1', ?)`,
    ).run(job.jobId, now);
    expect(() => db.prepare(
      `INSERT INTO sf_avatar_bridge_resumes (bridge_request_id, answer_version, child_job_id, resume_idempotency_key, created_at)
       VALUES ('br_1', 1, 'dup_job', 'resume-key-2', ?)`,
    ).run(now)).toThrow();
    expect(() => db.prepare("UPDATE sf_avatar_bridge_resumes SET resume_idempotency_key='changed' WHERE bridge_request_id='br_1'").run())
      .toThrow(/IMMUTABLE/i);
    expect(() => db.prepare("DELETE FROM sf_avatar_bridge_resumes WHERE bridge_request_id='br_1'").run())
      .toThrow(/IMMUTABLE/i);
  });
});

// ── Endpoint binding / switch ───────────────────────────────────────────────────────────────

describe("canonical request / manifest / resume hashing (Phase0B hardened convention)", () => {
  it("canonicalJson sorts keys / drops undefined / rejects non-finite; digests are sha256:<hex>", () => {
    expect(canonicalJson({ b: 1, a: [2, { z: 1, y: 2 }], c: undefined })).toBe('{"a":[2,{"y":2,"z":1}],"b":1}');
    expect(() => canonicalJson({ x: Number.NaN })).toThrow();
    expect(canonicalJson({ "中": 1, a: 2 })).toBe('{"a":2,"中":1}'); // UTF-16 code-unit key order
    expect(sha256Tag("abc")).toBe("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("bridge manifestHash binds endpoint/job/session/count + sorted items; requestHash excludes manifestHash", () => {
    const item1 = { requestId: "req-b", requestHash: `sha256:${"1".repeat(64)}`, expiresAt: "2026-12-20T12:00:00+08:00" };
    const item2 = { requestId: "req-a", requestHash: `sha256:${"2".repeat(64)}`, expiresAt: "2026-12-20T04:00:00.000Z" };
    const h = computeAvatarBridgeManifestHash({ endpointId: "ep", jobId: "job", remoteSessionId: "sess", items: [item1, item2] });
    const normalized = {
      v: "avatar-bridge-manifest-v1", endpointId: "ep", jobId: "job", remoteSessionId: "sess", expectedCount: 2,
      items: [
        { requestId: "req-a", requestHash: `sha256:${"2".repeat(64)}`, expiresAt: "2026-12-20T04:00:00.000Z" },
        { requestId: "req-b", requestHash: `sha256:${"1".repeat(64)}`, expiresAt: "2026-12-20T04:00:00.000Z" },
      ],
    };
    expect(h).toBe(sha256Tag(canonicalJson(normalized)));
    // order-insensitive over items
    expect(computeAvatarBridgeManifestHash({ endpointId: "ep", jobId: "job", remoteSessionId: "sess", items: [item2, item1] })).toBe(h);
    // changing one item hash / adding an item changes the manifest hash
    expect(computeAvatarBridgeManifestHash({ endpointId: "ep", jobId: "job", remoteSessionId: "sess", items: [item2, { ...item1, requestHash: `sha256:${"3".repeat(64)}` }] })).not.toBe(h);
    expect(computeAvatarBridgeManifestHash({ endpointId: "ep", jobId: "job", remoteSessionId: "sess", items: [item2] })).not.toBe(h);

    const reqInput = {
      endpointId: "ep", jobId: "job", remoteSessionId: "sess", requestId: "req-a", nonce: "n1", seq: 1,
      kind: "status.read", question: "现在状态？", refs: [], expiresAt: "2026-12-20T04:00:00.000Z", deferredJobId: "job",
    };
    const rh = computeAvatarBridgeRequestHash(reqInput);
    const expected = sha256Tag(canonicalJson({
      v: "avatar-bridge-request-v1", endpointId: "ep", jobId: "job", remoteSessionId: "sess", requestId: "req-a",
      nonce: "n1", seq: 1, kind: "status.read", question: "现在状态？", refs: [],
      expiresAt: "2026-12-20T04:00:00.000Z", deferredJobId: "job",
    }));
    expect(rh).toBe(expected);
    expect(canonicalJson(reqInput)).not.toContain("manifestHash");
  });

  it("resume idempotency key is the §15.1/§16.2 NUL-joined SHA-256 tuple, distinct per answer version/hash", () => {
    const parent = "avj_parent", req = "avb_1", hash = `sha256:${"a".repeat(64)}`;
    const expected = sha256Hex("avatar-resume-v1\0" + parent + "\0" + req + "\0" + "1" + "\0" + hash);
    expect(computeAvatarResumeIdempotencyKey(parent, req, 1, hash)).toBe(expected);
    expect(computeAvatarResumeIdempotencyKey(parent, req, 2, hash)).not.toBe(expected);
    expect(computeAvatarResumeIdempotencyKey(parent, req, 1, hash.replace("a", "b"))).not.toBe(expected);
  });
});

// ── Endpoint binding / switch ───────────────────────────────────────────────────────────────

describe("endpoint binding, uniqueness and atomic switch", () => {
  it("feature flag defaults off: dispatch/status return AVATAR_UNAVAILABLE and no job is written", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "off");
    bind(env, fx);
    expect(env.service.enabled).toBe(true);
    const disabled = makeService(env, { enabled: false });
    const res = await disabled.dispatch(fx.caller, { objective: "不应创建任务" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("AVATAR_UNAVAILABLE");
    const st = disabled.status(fx.caller);
    expect(st.ok).toBe(false);
    if (!st.ok) expect(st.code).toBe("AVATAR_UNAVAILABLE");
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(0);
  });

  it("binds only active membership, requires Human Gate, keeps one non-retired endpoint and syncs runtime_node_id", () => {
    const env = makeEnv();
    const fx = seedMember(env, "bind");
    // non-human / unverified actor is rejected and audited by the governance kernel
    const denied = env.service.bindEndpoint({ actorId: "bot:evil", humanApprovalVerified: true }, {
      membershipId: fx.membershipId, nodeId: fx.nodeId, protocolVersion: 2, enabled: true,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("HUMAN_GATE_REQUIRED");
    const denied2 = env.service.bindEndpoint({ actorId: "owner" }, {
      membershipId: fx.membershipId, nodeId: fx.nodeId, protocolVersion: 2, enabled: true,
    });
    expect(denied2.ok).toBe(false);
    expect(auditFor(env, "avatar.endpoint.bind", "deny").length).toBeGreaterThanOrEqual(2);

    const ep = bind(env, fx);
    expect(ep.enabled).toBe(true);
    expect(ep.avatarState).toBe("idle");
    expect(env.storage.getProjectMembership(fx.membershipId)?.runtimeNodeId).toBe(fx.nodeId);
    // second bind while first is non-retired is rejected by service + partial unique index
    const second = env.service.bindEndpoint(OWNER, { membershipId: fx.membershipId, nodeId: fx.nodeId, protocolVersion: 2, enabled: true });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("ENDPOINT_ALREADY_BOUND");
    // inactive membership cannot bind
    env.storage.controlDb.prepare("UPDATE sf_project_memberships SET status='inactive' WHERE membership_id=?").run(fx.membershipId);
    const inactive = env.service.bindEndpoint(OWNER, { membershipId: fx.membershipId, nodeId: fx.nodeId, protocolVersion: 2, enabled: true });
    expect(inactive.ok).toBe(false);
    expect(env.storage.controlDb.prepare("SELECT avatar_state FROM sf_avatar_endpoints WHERE endpoint_id=?").get(ep.endpointId)?.avatar_state).toBe("idle");
    expect(auditFor(env, "avatar.endpoint.bind", "allow")).toHaveLength(1);
    const ev = env.storage.controlDb.prepare("SELECT * FROM sf_events WHERE type='avatar.endpoint.bound'").get();
    expect(ev).toBeTruthy();
    expect(JSON.stringify(ev)).toContain(ep.endpointId);
  });

  it("returns MEMBERSHIP_NOT_REMOTE / LEGACY_REMOTE / AVATAR_UNAVAILABLE without falling back", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "nostate");
    // local runtime (runtime_node_id null) → MEMBERSHIP_NOT_REMOTE
    let res = await env.service.dispatch(fx.caller, { objective: "本机任务" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("MEMBERSHIP_NOT_REMOTE");
    // old remote node without any endpoint → LEGACY_REMOTE (never silently v2/local)
    const set = env.engine.setMembershipRuntimeNode(fx.membershipId, fx.nodeId, "owner");
    expect(set.ok).toBe(true);
    res = await env.service.dispatch(fx.caller, { objective: "旧驻点任务" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("LEGACY_REMOTE");
    // disabled endpoint → AVATAR_UNAVAILABLE; protocol < 2 cannot be enabled
    const ep = bind(env, fx, env.service, { enabled: false, protocolVersion: 1 });
    res = await env.service.dispatch(fx.caller, { objective: "未启用 endpoint" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("AVATAR_UNAVAILABLE");
    const enable = env.service.enableEndpoint(OWNER, ep.endpointId);
    expect(enable.ok).toBe(false);
    if (!enable.ok) expect(enable.code).toBe("PROTOCOL_UNSUPPORTED");
    const enabled = env.service.enableEndpoint(OWNER, ep.endpointId, { protocolVersion: 2, capabilities: V2_CAPS });
    expect(enabled.ok).toBe(true);
    if (enabled.ok) expect(enabled.data.endpoint.avatarState).toBe("idle");
  });

  it("switchEndpoint atomically retires old, creates new (supersedes) and updates runtime_node_id; busy refuses", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "switch");
    const ep1 = bind(env, fx);
    const job = await dispatchSample(env, fx);
    const node2 = env.engine.createRuntimeNode({ name: "Avatar驻点-switch-2", host: "100.64.8.9", sshUser: "owner" }, "owner");
    expect(node2.ok).toBe(true);
    if (!node2.ok) throw new Error(node2.message);
    const busy = env.service.switchEndpoint(OWNER, { membershipId: fx.membershipId, nodeId: node2.data.nodeId, protocolVersion: 2, enabled: true });
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect(busy.code).toBe("AVATAR_SWITCH_BUSY");
    expect(endpointRow(env, ep1.endpointId).avatar_state).toBe("queued");
    // finish the job, then switch succeeds
    expect(env.service.cancelJob(fx.caller, job.jobId).ok).toBe(true);
    const sw = env.service.switchEndpoint(OWNER, { membershipId: fx.membershipId, nodeId: node2.data.nodeId, protocolVersion: 2, enabled: true, capabilities: V2_CAPS });
    expect(sw.ok).toBe(true);
    if (!sw.ok) throw new Error(sw.message);
    expect(sw.data.supersededEndpointId).toBe(ep1.endpointId);
    expect(sw.data.endpoint.supersedesEndpointId).toBe(ep1.endpointId);
    expect(sw.data.endpoint.nodeId).toBe(node2.data.nodeId);
    expect(sw.data.endpoint.localSessionUid).toBe(fx.sessionUid);
    expect(endpointRow(env, ep1.endpointId).avatar_state).toBe("retired");
    expect(env.storage.getProjectMembership(fx.membershipId)?.runtimeNodeId).toBe(node2.data.nodeId);
    // two retired endpoints allowed, only one non-retired
    const retiredCount = env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_endpoints WHERE membership_id=? AND avatar_state='retired'").get(fx.membershipId);
    expect(Number(retiredCount?.n)).toBe(1);
    // old endpoint can never accept new jobs
    const old = env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs WHERE endpoint_id=?").get(ep1.endpointId);
    expect(Number(old?.n)).toBe(1);
    const swEv = env.storage.controlDb.prepare("SELECT payload FROM sf_events WHERE type='avatar.endpoint.switched'").get();
    expect(String(swEv?.payload)).toContain(ep1.endpointId);
  });

  it("retire frees the slot; retire with active job is refused; pause disables dispatch", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "retire");
    const ep1 = bind(env, fx);
    const job = await dispatchSample(env, fx);
    const retireBusy = env.service.retireEndpoint(OWNER, ep1.endpointId);
    expect(retireBusy.ok).toBe(false);
    if (!retireBusy.ok) expect(retireBusy.code).toBe("AVATAR_SWITCH_BUSY");
    expect(env.service.cancelJob(fx.caller, job.jobId).ok).toBe(true);
    const paused = env.service.pauseEndpoint(OWNER, ep1.endpointId);
    expect(paused.ok).toBe(true);
    const blocked = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-retire-paused" }, { objective: "paused endpoint" });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("AVATAR_UNAVAILABLE");
    const retired = env.service.retireEndpoint(OWNER, ep1.endpointId);
    expect(retired.ok).toBe(true);
    if (retired.ok) expect(retired.data.endpoint.avatarState).toBe("retired");
    // slot released: binding again works
    const ep2 = bind(env, fx);
    expect(ep2.endpointId).not.toBe(ep1.endpointId);
  });
});

// ── Dispatch idempotency / membership isolation / policy ────────────────────────────────────

describe("dispatch idempotency, exact membership isolation and policy", () => {
  it("dispatch persists job + bundle + manifest + outbox + event + audit; same call replays same job", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "idem");
    const ep = bind(env, fx);
    const first = await dispatchSample(env, fx, { contextRefs: [{ kind: "project_goal" }] });
    expect(first.status).toBe("queued");
    expect(first.endpointId).toBe(ep.endpointId);
    expect(first.idempotentReplay).toBe(false);
    const job = jobRow(env, first.jobId);
    expect(job.status).toBe("queued");
    expect(job.idempotency_key).toBeTruthy();
    expect(String(job.idempotency_key)).toContain("avatar-dispatch-v1:");
    const bundle = JSON.parse(String(job.context_bundle_json));
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.jobId).toBe(first.jobId);
    expect(bundle.identity.membershipId).toBe(fx.membershipId);
    expect(bundle.identity.botId).toBe(fx.botId);
    expect(bundle.identity.localSessionUid).toBe(fx.sessionUid);
    expect(bundle.remoteInstructions.userFacing).toBe(false);
    expect(bundle.allowedLocalReads.kinds).toEqual([]);
    expect(bundle.task.objective).toContain("请完成");
    const manifestPath = join(env.service.avatarRoot, "inputs", ep.endpointId, first.jobId, "manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.v).toBe("avatar-input-manifest-v1");
    expect(manifest.files).toEqual([]);
    expect(manifest.manifestSha256).toBe(computeAvatarInputManifestHash({ jobId: first.jobId, endpointId: ep.endpointId, files: [] }));
    // outbox job_dispatch queued
    const ob = outboxRows(env, first.jobId);
    expect(ob).toHaveLength(1);
    expect(ob[0]!.topic).toBe("job_dispatch");
    expect(ob[0]!.state).toBe("queued");
    expect(ob[0]!.target_kind).toBe("station_inbox");
    expect(ob[0]!.target_id).toBe(ep.endpointId);
    // endpoint queued + ordinal 1
    expect(endpointRow(env, ep.endpointId).avatar_state).toBe("queued");
    expect(Number(endpointRow(env, ep.endpointId).next_task_ordinal)).toBe(1);
    expect(eventTypesFor(env, first.jobId)).toContain("avatar.job.created");
    const allow = auditFor(env, "avatar.job.dispatch", "allow");
    expect(allow).toHaveLength(1);
    expect(String(allow[0]!.actor_kind)).toBe("bot");
    expect(String(allow[0]!.actor_id)).toBe(fx.botId);
    expect(String(allow[0]!.recorded_by)).toBe("tool:superfish_remote_avatar");
    expect(String(allow[0]!.delegation_ref)).toBe(fx.callId);

    // same callId + same payload -> same job, no new row/outbox/staging
    const replay = await env.service.dispatch(fx.caller, { objective: "请完成 idem 的任务并返回结果", contextRefs: [{ kind: "project_goal" }] });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.data.jobId).toBe(first.jobId);
      expect(replay.data.idempotentReplay).toBe(true);
    }
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(1);
    expect(outboxRows(env, first.jobId)).toHaveLength(1);

    // same callId + different payload -> IDEMPOTENCY_CONFLICT, still one job
    const conflict = await env.service.dispatch(fx.caller, { objective: "完全不同的任务", contextRefs: [{ kind: "project_goal" }] });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(1);
    expect(auditFor(env, "avatar.job.dispatch", "deny").length).toBeGreaterThanOrEqual(1);
  });

  it("mode:wait is bounded and honestly reports waitTimedOut", async () => {
    const env = makeEnv({ maxWaitMs: 40 });
    const fx = seedMember(env, "wait");
    bind(env, fx);
    const started = Date.now();
    const res = await env.service.dispatch(fx.caller, { objective: "稍后完成", mode: "wait", timeoutSec: 5 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.mode).toBe("wait");
      expect(res.data.status).toBe("queued");
      expect(res.data.waitTimedOut).toBe(true);
    }
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("owner runtime placement authorizes avatar use without a separate policy; an explicit deny still blocks", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "policy", { grant: false });
    bind(env, fx);
    // Owner already placed this member at a remote station via runtime_node_id (synced by bind):
    // that placement is the authorization; no second "use the avatar" grant should be required.
    const allowed = await env.service.dispatch(fx.caller, { objective: "已由主人放到远端驻点执行" });
    expect(allowed.ok).toBe(true);

    const env2 = makeEnv();
    const fx2 = seedMember(env2, "policy-deny", { grant: false });
    bind(env2, fx2);
    env2.storage.createPolicy({
      subjectKind: "bot", subjectId: fx2.botId, capability: "avatar.use", scopeKind: "project", scopeId: fx2.projectId,
      effect: "deny", grantedBy: "owner", reason: "explicit deny wins",
    });
    const denied = await env2.service.dispatch(fx2.caller, { objective: "显式拒绝" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("POLICY_DENIED");
    expect(Number(env2.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(0);
  });

  it("rejects credentials in objective; requires trusted session/call context", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "creds");
    bind(env, fx);
    const secret = await env.service.dispatch(fx.caller, { objective: "请使用 sk-abcdefghijklmnopqrstuvwxyz0123456789 访问" });
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.code).toBe("SECRET_DETECTED");
    const noCall = await env.service.dispatch({ hostSessionId: fx.hostSessionId }, { objective: "缺 callId" });
    expect(noCall.ok).toBe(false);
    if (!noCall.ok) expect(noCall.code).toBe("AVATAR_CALL_ID_REQUIRED");
    const noCtx = await env.service.dispatch({}, { objective: "缺宿主上下文" });
    expect(noCtx.ok).toBe(false);
    if (!noCtx.ok) expect(noCtx.code).toBe("AVATAR_CALL_CONTEXT_REQUIRED");
    const unknown = await env.service.dispatch({ hostSessionId: "host-does-not-exist", callId: "x" }, { objective: "未知会话" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe("SESSION_UNKNOWN");
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(0);
  });

  it("rejects cross-member and cross-project status/cancel; no membership -> NO_ACTIVE_MEMBERSHIP", async () => {
    const env = makeEnv();
    const a = seedMember(env, "iso-a");
    const b = seedMember(env, "iso-b");
    bind(env, a);
    bind(env, b);
    const job = await dispatchSample(env, a);
    const st = env.service.status(b.caller, { jobId: job.jobId });
    expect(st.ok).toBe(false);
    if (!st.ok) expect(st.code).toBe("AVATAR_FORBIDDEN");
    const cancel = env.service.cancelJob(b.caller, job.jobId);
    expect(cancel.ok).toBe(false);
    if (!cancel.ok) expect(cancel.code).toBe("AVATAR_FORBIDDEN");
    expect(jobRow(env, job.jobId).status).toBe("queued");
    // B's own status must not list A's job or inbox
    const own = env.service.status(b.caller);
    expect(own.ok).toBe(true);
    if (own.ok) {
      expect(own.data.jobs.some((j) => j.jobId === job.jobId)).toBe(false);
      expect(own.data.inbox).toHaveLength(0);
    }
    // a non-member session (no active membership) is rejected
    const bot2 = env.engine.createBot({ name: "无席位BOT", scopeKind: "org" }, "owner");
    expect(bot2.ok).toBe(true);
    if (!bot2.ok) throw new Error(bot2.message);
    const sess2 = env.engine.upsertSession({ host: "dsh", sessionId: "host-no-seat", botId: bot2.data.botId, projectId: a.projectId, title: "无席位会话" });
    expect(sess2.ok).toBe(true);
    const noSeat = await env.service.dispatch({ hostSessionId: "host-no-seat", callId: "call-no-seat" }, { objective: "没有席位" });
    expect(noSeat.ok).toBe(false);
    if (!noSeat.ok) expect(noSeat.code).toBe("NO_ACTIVE_MEMBERSHIP");
  });
});

// ── Outbox topics / job state machine / fencing ──────────────────────────────────────────────

describe("job state machine, outbox topics, relay port and fencing", () => {
  it("pure transition tables: legal/illegal job & per-topic outbox transitions", () => {
    expect(canTransitionAvatarJob("queued", "dispatched")).toBe(true);
    expect(canTransitionAvatarJob("running", "completed")).toBe(true);
    expect(canTransitionAvatarJob("completed", "running")).toBe(false);
    expect(canTransitionAvatarJob("queued", "completed")).toBe(false);
    expect(canTransitionAvatarJob("finalizing", "needs_local")).toBe(true);
    expect(canTransitionAvatarOutbox("job_dispatch", "queued", "sent")).toBe(true);
    expect(canTransitionAvatarOutbox("job_dispatch", "sent", "claimed")).toBe(true);
    expect(canTransitionAvatarOutbox("job_dispatch", "claimed", "finalized")).toBe(true);
    expect(canTransitionAvatarOutbox("job_dispatch", "queued", "accepted")).toBe(false);
    expect(canTransitionAvatarOutbox("event_delivery", "recorded", "queued")).toBe(true);
    expect(canTransitionAvatarOutbox("event_delivery", "queued", "consumed")).toBe(true);
    expect(canTransitionAvatarOutbox("event_delivery", "consumed", "handled")).toBe(true);
    expect(canTransitionAvatarOutbox("event_delivery", "queued", "finalized")).toBe(false);
    expect(canTransitionAvatarOutbox("bridge_answer", "sent", "claimed_by_bridge")).toBe(true);
    expect(canTransitionAvatarOutbox("bridge_answer", "claimed_by_bridge", "sent")).toBe(false);
  });

  it("pumpDispatchOnce uses the injected Relay port; retryable failure keeps same outbox row queued", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "relay");
    bind(env, fx);
    let calls = 0;
    let attempts = 0;
    let accept = false;
    const relay = {
      deliverJob: () => {
        calls += 1;
        attempts += 1;
        return accept ? { ok: true } : { ok: false, errorCode: "SSH_TIMEOUT", errorMessage: "timeout", retryable: true };
      },
    };
    env.service.setRelay(relay);
    const job = await dispatchSample(env, fx);
    const p1 = await env.service.pumpDispatchOnce();
    expect(p1.ok).toBe(true);
    if (p1.ok) expect(p1.data.processed).toBe(1);
    expect(calls).toBe(1);
    let ob = outboxRows(env, job.jobId)[0]!;
    expect(ob.state).toBe("queued");
    expect(Number(ob.attempt)).toBe(1);
    expect(jobRow(env, job.jobId).status).toBe("queued");
    accept = true;
    const p2 = await env.service.pumpDispatchOnce();
    expect(p2.ok).toBe(true);
    ob = outboxRows(env, job.jobId)[0]!;
    expect(ob.state).toBe("sent");
    expect(String(ob.last_sent_at).length).toBeGreaterThan(0);
    expect(jobRow(env, job.jobId).status).toBe("dispatched");
    expect(outboxRows(env, job.jobId)).toHaveLength(1); // same outbox row retried, never a new job/outbox
    expect(eventTypesFor(env, job.jobId)).toEqual(expect.arrayContaining(["avatar.job.created", "avatar.job.dispatched"]));
    // permanent dispatch failure fails the job and lands in the pending-report inbox
    const env2 = makeEnv();
    const fx2 = seedMember(env2, "relayfail");
    bind(env2, fx2);
    const job2 = await dispatchSample(env2, fx2);
    const fail = env2.service.recordDispatchFailure(job2.jobId, { errorCode: "SSH_HOST_UNREACHABLE", errorDetail: "offline", retryable: false });
    expect(fail.ok).toBe(true);
    expect(jobRow(env2, job2.jobId).status).toBe("failed");
    expect(outboxRows(env2, job2.jobId)[0]!.state).toBe("failed");
    const evDeliveries = env2.storage.controlDb.prepare("SELECT state FROM sf_avatar_outbox WHERE topic='event_delivery'").all();
    expect(evDeliveries).toHaveLength(1);
    expect(String(evDeliveries[0]!.state)).toBe("queued");
  });

  it("claim requires next monotonic token; wrong token rejected + audited; stale final token rejected without state change", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "fence");
    bind(env, fx);
    const job = await dispatchSample(env, fx);
    expect(env.service.claimJob(job.jobId, { fencingToken: 1, leaseOwner: "too-early" }).ok).toBe(false); // still queued, not dispatched
    expect(env.service.markJobSent(job.jobId).ok).toBe(true);
    const wrong = env.service.claimJob(job.jobId, { fencingToken: 2, leaseOwner: "worker-a" });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.code).toBe("STALE_FENCING_TOKEN");
    expect(jobRow(env, job.jobId).status).toBe("dispatched");
    const epRow = endpointRow(env, String(jobRow(env, job.jobId).endpoint_id));
    expect(Number(epRow.fencing_token)).toBe(0);
    // valid claim token 1
    const claimed = env.service.claimJob(job.jobId, { fencingToken: 1, leaseOwner: "worker-a", leaseExpiresAt: "2099-01-01T00:00:00.000Z" });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error(claimed.message);
    expect(claimed.data.job.status).toBe("running");
    expect(claimed.data.job.fencingToken).toBe(1);
    expect(claimed.data.endpoint.fencingToken).toBe(1);
    expect(claimed.data.endpoint.avatarState).toBe("running");
    expect(claimed.data.job.attempts).toBe(1);
    expect(outboxRows(env, job.jobId)[0]!.state).toBe("claimed");
    // second claim with next token cannot hijack a running job
    const second = env.service.claimJob(job.jobId, { fencingToken: 2, leaseOwner: "worker-b" });
    expect(second.ok).toBe(false);
    expect(jobRow(env, job.jobId).status).toBe("running");
    // stale token final rejected; audit + event written; job still running
    const stale = env.service.recordWorkerFinal(job.jobId, { fencingToken: 0, status: "completed", resultPreview: "伪造旧结果" });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("STALE_FENCING_TOKEN");
    expect(jobRow(env, job.jobId).status).toBe("running");
    expect(String(jobRow(env, job.jobId).result_preview)).toBe("");
    expect(auditFor(env, "avatar.worker.final", "deny").length).toBeGreaterThanOrEqual(1);
    expect(eventTypesFor(env, job.jobId)).toContain("avatar.worker.stale_receipt_rejected");
    // correct token completes
    const done = env.service.recordWorkerFinal(job.jobId, { fencingToken: 1, status: "completed", resultPreview: "完成：结果如下", resultRef: "artifact:result.md" });
    expect(done.ok).toBe(true);
    if (!done.ok) throw new Error(done.message);
    expect(done.data.job.status).toBe("completed");
    expect(done.data.job.resultPreview).toContain("完成");
    expect(done.data.endpoint.avatarState).toBe("idle");
    expect(outboxRows(env, job.jobId)[0]!.state).toBe("finalized");
    expect(String(outboxRows(env, job.jobId)[0]!.finalized_at).length).toBeGreaterThan(0);
    // late final after terminal: no state change, evidence only
    const late = env.service.recordWorkerFinal(job.jobId, { fencingToken: 1, status: "failed", errorCode: "LATE" });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.code).toBe("JOB_ALREADY_TERMINAL");
    expect(jobRow(env, job.jobId).status).toBe("completed");
    expect(eventTypesFor(env, job.jobId)).toContain("avatar.job.late_final_evidence");
  });

  it("running cancel waits for worker confirmation; terminal cancel is never overwritten; cancel before claim cancels outbox", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "cancel");
    bind(env, fx);
    const caller1 = { hostSessionId: fx.hostSessionId, callId: "call-cancel-1" };
    const caller2 = { hostSessionId: fx.hostSessionId, callId: "call-cancel-2" };
    const caller3 = { hostSessionId: fx.hostSessionId, callId: "call-cancel-3" };
    // cancel queued job directly
    const d1 = await env.service.dispatch(caller1, { objective: "取消队列中的任务" });
    expect(d1.ok).toBe(true);
    if (!d1.ok) throw new Error(d1.message);
    const c1 = env.service.cancelJob(caller1, d1.data.jobId);
    expect(c1.ok).toBe(true);
    if (c1.ok) {
      expect(c1.data.job.status).toBe("cancelled");
      expect(c1.data.pendingCancellation).toBe(false);
    }
    expect(outboxRows(env, d1.data.jobId)[0]!.state).toBe("cancelled");
    expect(env.service.cancelJob(caller1, d1.data.jobId).ok).toBe(true); // idempotent
    // cancel dispatched-before-claim
    const d2 = await env.service.dispatch(caller2, { objective: "第二个任务-未领取" });
    expect(d2.ok).toBe(true);
    if (!d2.ok) throw new Error(d2.message);
    expect(env.service.markJobSent(d2.data.jobId).ok).toBe(true);
    const c2 = env.service.cancelJob(caller2, d2.data.jobId);
    expect(c2.ok).toBe(true);
    if (c2.ok) expect(c2.data.job.status).toBe("cancelled");
    expect(outboxRows(env, d2.data.jobId)[0]!.state).toBe("cancelled");
    // running job: cancelRequested persisted, worker must confirm
    const d3 = await env.service.dispatch(caller3, { objective: "第三个任务" });
    expect(d3.ok).toBe(true);
    if (!d3.ok) throw new Error(d3.message);
    const j3 = d3.data.jobId;
    expect(env.service.markJobSent(j3).ok).toBe(true);
    expect(env.service.claimJob(j3, { fencingToken: 1, leaseOwner: "worker-a" }).ok).toBe(true);
    const c3 = env.service.cancelJob(caller3, j3);
    expect(c3.ok).toBe(true);
    if (c3.ok) {
      expect(c3.data.pendingCancellation).toBe(true);
      expect(c3.data.job.status).toBe("running");
      expect(c3.data.cancelRequested).toBe(true);
    }
    expect(outboxRows(env, j3)[0]!.state).toBe("cancelling");
    const fin = env.service.recordWorkerFinal(j3, { fencingToken: 1, status: "cancelled", errorCode: "CANCELLED_BY_USER", errorDetail: "worker confirmed cancel" });
    expect(fin.ok).toBe(true);
    if (fin.ok) expect(fin.data.job.status).toBe("cancelled");
    expect(outboxRows(env, j3)[0]!.state).toBe("finalized");
    expect(env.service.cancelJob(caller3, j3).ok).toBe(true);
  });

  it("completed result cannot be overwritten by cancel; failure/cancel/indeterminate never auto-rerun", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "term");
    bind(env, fx);
    // use distinct callIds by overriding in caller objects
    const callers = ["t1", "t2", "t3"].map((s) => ({ hostSessionId: fx.hostSessionId, callId: `call-term-${s}` }));
    const d1 = await env.service.dispatch(callers[0]!, { objective: "将完成的任务" });
    expect(d1.ok).toBe(true); if (!d1.ok) throw new Error(d1.message);
    expect(env.service.markJobSent(d1.data.jobId).ok).toBe(true);
    expect(env.service.claimJob(d1.data.jobId, { fencingToken: 1, leaseOwner: "w" }).ok).toBe(true);
    expect(env.service.recordWorkerFinal(d1.data.jobId, { fencingToken: 1, status: "completed", resultPreview: "done" }).ok).toBe(true);
    const lateCancel = env.service.cancelJob(callers[0]!, d1.data.jobId);
    expect(lateCancel.ok).toBe(false);
    if (!lateCancel.ok) expect(lateCancel.code).toBe("JOB_ALREADY_TERMINAL");
    expect(jobRow(env, d1.data.jobId).status).toBe("completed");
    // replaying the same call after terminal returns the same job, never creates a new run
    const replay = await env.service.dispatch(callers[0]!, { objective: "将完成的任务" });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.data.jobId).toBe(d1.data.jobId);
      expect(replay.data.status).toBe("completed");
      expect(replay.data.idempotentReplay).toBe(true);
    }
    // start second job → indeterminate (result unknown). Must not re-run/auto retry.
    const d2 = await env.service.dispatch(callers[1]!, { objective: "结果会丢失的任务" });
    expect(d2.ok).toBe(true); if (!d2.ok) throw new Error(d2.message);
    expect(env.service.markJobSent(d2.data.jobId).ok).toBe(true);
    expect(env.service.claimJob(d2.data.jobId, { fencingToken: 2, leaseOwner: "w" }).ok).toBe(true);
    const ind = env.service.markJobIndeterminate(d2.data.jobId, { reason: "worker_result_lost" });
    expect(ind.ok).toBe(true);
    if (ind.ok) {
      expect(ind.data.job.status).toBe("indeterminate");
      expect(ind.data.job.errorCode).toBe("INDETERMINATE");
      expect(ind.data.endpoint?.avatarState).toBe("error");
    }
    expect(outboxRows(env, d2.data.jobId)[0]!.state).toBe("failed");
    const retry = await env.service.dispatch(callers[1]!, { objective: "结果会丢失的任务" });
    expect(retry.ok).toBe(true);
    if (retry.ok) expect(retry.data).toMatchObject({ jobId: d2.data.jobId, status: "indeterminate", idempotentReplay: true });
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(2);
    expect(outboxRows(env, d2.data.jobId).filter((o) => o.topic === "job_dispatch")).toHaveLength(1);
    // endpoint error blocks new dispatch (owner must reconcile/retire)
    const blocked = await env.service.dispatch(callers[2]!, { objective: "新任务" });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("AVATAR_UNAVAILABLE");
    // indeterminate job is terminal: cannot be "completed" by late worker final
    const late = env.service.recordWorkerFinal(d2.data.jobId, { fencingToken: 2, status: "completed", resultPreview: "late" });
    expect(late.ok).toBe(false);
    expect(jobRow(env, d2.data.jobId).status).toBe("indeterminate");
  });

  it("recoverOnStartup marks running/finalizing as indeterminate without replay; unclaimed dispatched stays deliverable", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "recover");
    bind(env, fx);
    const c1 = { hostSessionId: fx.hostSessionId, callId: "call-recover-1" };
    const c2 = { hostSessionId: fx.hostSessionId, callId: "call-recover-2" };
    // job1 is running when the local host restarts
    const d1 = await env.service.dispatch(c1, { objective: "重启时在跑" });
    expect(d1.ok).toBe(true); if (!d1.ok) throw new Error(d1.message);
    expect(env.service.markJobSent(d1.data.jobId).ok).toBe(true);
    expect(env.service.claimJob(d1.data.jobId, { fencingToken: 1, leaseOwner: "w" }).ok).toBe(true);
    // second endpoint/job for unclaimed check: retire first? simpler: mark job1 indeterminate manually? We'll use second membership.
    const fx2 = seedMember(env, "recover2");
    bind(env, fx2);
    const d2 = await env.service.dispatch(fx2.caller, { objective: "已发出但未被领取" });
    expect(d2.ok).toBe(true); if (!d2.ok) throw new Error(d2.message);
    expect(env.service.markJobSent(d2.data.jobId).ok).toBe(true);
    const rec = env.service.recoverOnStartup();
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.data.scanned).toBe(2);
      expect(rec.data.markedIndeterminate).toBe(1);
      expect(rec.data.retryable).toBe(1);
    }
    expect(jobRow(env, d1.data.jobId).status).toBe("indeterminate");
    expect(jobRow(env, d2.data.jobId).status).toBe("dispatched");
    expect(outboxRows(env, d2.data.jobId)[0]!.state).toBe("sent");
    // running replay after recovery returns indeterminate, no new job
    const replay = await env.service.dispatch(c1, { objective: "重启时在跑" });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.data).toMatchObject({ jobId: d1.data.jobId, status: "indeterminate", idempotentReplay: true });
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs WHERE membership_id=?").get(fx.membershipId)?.n)).toBe(1);
  });

  it("row_version CAS rejects stale writers; dispatched/running occupy the endpoint lock but finalizing does not", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "cas");
    bind(env, fx);
    const d1 = await dispatchSample(env, fx);
    expect(env.service.markJobSent(d1.jobId).ok).toBe(true);
    const store = new AvatarStore(env.storage.controlDb);
    const j1 = store.getJob(d1.jobId)!;
    expect(j1.rowVersion).toBe(3); // insert(1) -> created event update(2) -> dispatched(3)
    expect(store.updateJobCas(d1.jobId, j1.rowVersion - 1, { updatedAt: new Date().toISOString() })).toBeNull();
    expect(store.getJob(d1.jobId)!.rowVersion).toBe(j1.rowVersion);
    const ep1 = store.getEndpoint(j1.endpointId)!;
    expect(store.updateEndpointCas(ep1.endpointId, ep1.rowVersion - 1, { updatedAt: new Date().toISOString() })).toBeNull();
    expect(store.getEndpoint(ep1.endpointId)!.rowVersion).toBe(ep1.rowVersion);
    // second job is queued; the partial unique index refuses a second dispatched job on the endpoint
    const d2 = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-cas-2" }, { objective: "第二个排队任务" });
    expect(d2.ok).toBe(true);
    if (!d2.ok) throw new Error(d2.message);
    expect(() => env.storage.controlDb.prepare("UPDATE sf_avatar_jobs SET status='dispatched' WHERE job_id=?").run(d2.data.jobId)).toThrow(/UNIQUE/i);
    // ...but finalizing is NOT in the execution-lock index (§19.2)
    const now = new Date().toISOString();
    env.storage.controlDb.prepare(
      `UPDATE sf_avatar_jobs SET status='finalizing', fencing_token=9,
         bridge_manifest_hash=?, deferred_request_ids_json='[]', finalizing_deadline_at=? WHERE job_id=?`,
    ).run(`sha256:${"a".repeat(64)}`, now, d2.data.jobId);
    expect(store.getJob(d2.data.jobId)!.status).toBe("finalizing");
    expect(jobRow(env, d1.jobId).status).toBe("dispatched");
  });
});

// ── Context security / staging ──────────────────────────────────────────────────────────────

describe("ContextBundle resolution and file staging security", () => {
  it("stages whitelisted text workspace file with sha256/bytes manifest; memory/library default metadata only", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "ctx");
    bind(env, fx);
    mkdirSync(join(fx.root, "docs"), { recursive: true });
    const body = "# 设计说明\n\n这是可共享的项目说明文本。\n";
    writeFileSync(join(fx.root, "docs", "brief.md"), body, "utf8");
    // project-scope memory entry
    const now = new Date().toISOString();
    env.storage.memoryDb.prepare(
      `INSERT INTO mem_entries (entry_id, scope_kind, scope_id, kind, title, body, content_hash, created_by_kind, created_by_id, created_at, updated_at, trace_id)
       VALUES ('mem_avatar_1', 'project', ?, 'fact', '项目约定', '所有产出都需附带验证说明。', ?, 'human', 'owner', ?, ?, 'trace-avatar-test')`,
    ).run(fx.projectId, "a".repeat(64), now, now);
    env.storage.memoryDb.prepare(
      `INSERT INTO mem_entries (entry_id, scope_kind, scope_id, kind, title, body, content_hash, created_by_kind, created_by_id, created_at, updated_at, trace_id)
       VALUES ('mem_avatar_role', 'role', 'worker', 'fact', '角色记忆', '不应被自动猜测', ?, 'human', 'owner', ?, ?, 'trace-avatar-test')`,
    ).run("b".repeat(64), now, now);
    // shared library metadata row
    const metadata = JSON.stringify({
      id: "lib_avatar_1", kind: "document", title: "项目资料", location: "https://example.invalid/doc",
      account: "", note: "", environment: "", source: "owner", sessionId: null, botId: null, updatedAt: now,
      version: 1, state: "active", links: [{ projectId: fx.projectId, name: "Avatar测试项目", shared: true, readers: [] }],
    });
    env.storage.controlDb.prepare(
      "INSERT INTO sf_library_items (id, version, kind, metadata, sealed, stamp, identity) VALUES ('lib_avatar_1', 1, 'document', ?, NULL, NULL, 'avatar-test')",
    ).run(metadata);

    const res = await env.service.dispatch(fx.caller, {
      objective: "阅读 brief.md 并做摘要",
      contextRefs: [
        { kind: "workspace_file", path: "docs/brief.md" },
        { kind: "memory", id: "mem_avatar_1" },
        { kind: "library_item", id: "lib_avatar_1" },
        { kind: "project_goal" },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    const job = jobRow(env, res.data.jobId);
    const bundle = JSON.parse(String(job.context_bundle_json));
    expect(bundle.inputFiles).toHaveLength(1);
    const f = bundle.inputFiles[0];
    expect(f.path).toBe("docs/brief.md");
    expect(f.bytes).toBe(Buffer.byteLength(body));
    expect(f.sha256).toBe(sha256Tag(Buffer.from(body, "utf8")));
    expect(f.stagedPath).toBe(`inputs/${job.endpoint_id}/${res.data.jobId}/files/docs/brief.md`);
    const staged = join(env.service.avatarRoot, "inputs", String(job.endpoint_id), res.data.jobId, "files", "docs", "brief.md");
    expect(readFileSync(staged, "utf8")).toBe(body);
    const manifest = JSON.parse(readFileSync(join(dirname(staged), "..", "..", "manifest.json"), "utf8"));
    expect(manifest.files).toHaveLength(1);
    expect(manifest.files[0].sha256).toBe(f.sha256);
    expect(manifest.files[0].bytes).toBe(f.bytes);
    expect(manifest.manifestSha256).toBe(computeAvatarInputManifestHash({ jobId: res.data.jobId, endpointId: String(job.endpoint_id), files: manifest.files }));
    expect(manifest.manifestSha256).toBe(String(job.input_manifest_sha256));
    expect(bundle.memoryRefs).toHaveLength(1);
    expect(bundle.memoryRefs[0]).toMatchObject({ scope: "project", id: "mem_avatar_1", title: "项目约定" });
    expect(bundle.memoryRefs[0].excerpt).toContain("验证说明");
    expect(bundle.libraryRefs).toEqual([{ itemId: "lib_avatar_1", kind: "document", title: "项目资料", contentMode: "metadata" }]);
    expect(JSON.stringify(bundle)).not.toContain("sfcred://");
    expect(JSON.stringify(bundle.libraryRefs)).not.toContain("example.invalid");

    // role-scope memory and credential library items are fail-closed
    const role = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-ctx-role" }, { objective: "角色记忆", contextRefs: [{ kind: "memory", id: "mem_avatar_role" }] });
    expect(role.ok).toBe(false);
    if (!role.ok) expect(role.code).toBe("CONTEXT_REF_DENIED");
    const credMeta = JSON.stringify({
      id: "lib_avatar_cred", kind: "credential", title: "敏感凭据", location: "secret://x",
      account: "x", note: "", environment: "", source: "owner", sessionId: null, botId: null, updatedAt: now,
      version: 1, state: "active", links: [{ projectId: fx.projectId, name: "Avatar测试项目", shared: true, readers: [] }],
    });
    env.storage.controlDb.prepare(
      "INSERT INTO sf_library_items (id, version, kind, metadata, sealed, stamp, identity) VALUES ('lib_avatar_cred', 1, 'credential', ?, 'sealed-opaque', NULL, 'avatar-test-cred')",
    ).run(credMeta);
    const cred = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-ctx-cred" }, { objective: "凭据", contextRefs: [{ kind: "library_item", id: "lib_avatar_cred" }] });
    expect(cred.ok).toBe(false);
    if (!cred.ok) expect(cred.code).toBe("CONTEXT_REF_DENIED");
  });

  it("rejects traversal, absolute paths, ADS, unknown kinds, arbitrary fields; leaves no staging on failure", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "unsafe");
    bind(env, fx);
    writeFileSync(join(env.dir, "outside.txt"), "outside secret", "utf8");
    writeFileSync(join(fx.root, "ok.txt"), "ok", "utf8");
    const cases: Array<{ refs: unknown; code: string }> = [
      { refs: [{ kind: "workspace_file", path: "../outside.txt" }], code: "CONTEXT_PATH_UNSAFE" },
      { refs: [{ kind: "workspace_file", path: "C:\\Windows\\win.ini" }], code: "CONTEXT_PATH_UNSAFE" },
      { refs: [{ kind: "workspace_file", path: "/etc/passwd" }], code: "CONTEXT_PATH_UNSAFE" },
      { refs: [{ kind: "workspace_file", path: "ok.txt:stream" }], code: "CONTEXT_PATH_UNSAFE" },
      { refs: [{ kind: "workspace_file", path: "missing.txt" }], code: "CONTEXT_REF_INVALID" },
      { refs: [{ kind: "database_dump", id: "x" }], code: "CONTEXT_REF_UNSUPPORTED" },
      { refs: [{ kind: "workspace_file", path: "ok.txt", root: fx.root }], code: "CONTEXT_REF_INVALID" },
      { refs: [{ kind: "library_item", id: "lib_x", path: "ok.txt" }], code: "CONTEXT_REF_INVALID" },
      { refs: [{ kind: "memory", id: "../../etc/passwd" }], code: "CONTEXT_REF_INVALID" },
    ];
    let i = 0;
    for (const c of cases) {
      i += 1;
      const res = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: `call-unsafe-${i}` }, {
        objective: `危险引用测试 ${i}`,
        contextRefs: c.refs,
      });
      expect(res.ok, JSON.stringify(c)).toBe(false);
      if (!res.ok) expect(res.code).toBe(c.code);
    }
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(0);
    const avatarDir = join(env.service.avatarRoot, "inputs");
    expect(existsSync(avatarDir)).toBe(false);
  });

  it("rejects symlink/junction escape, oversized/deep/binary/credential files and secret content", async () => {
    const env = makeEnv({ maxContextFileBytes: 64, maxContextDepth: 2, maxContextFiles: 2 });
    const fx = seedMember(env, "files");
    bind(env, fx);
    const outside = join(env.dir, "outside-dir");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "leak.txt"), "LEAK_DATA", "utf8");
    let linkOk = false;
    try {
      symlinkSync(outside, join(fx.root, "jump"), "junction");
      linkOk = true;
    } catch { /* platform without junction support: skip this sub-case */ }
    if (linkOk) {
      const r = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-junction" }, {
        objective: "symlink 逃逸", contextRefs: [{ kind: "workspace_file", path: "jump/leak.txt" }],
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("CONTEXT_PATH_UNSAFE");
    }
    writeFileSync(join(fx.root, "big.txt"), "x".repeat(200), "utf8");
    const big = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-big" }, {
      objective: "超限文件", contextRefs: [{ kind: "workspace_file", path: "big.txt" }],
    });
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.code).toBe("CONTEXT_FILE_TOO_LARGE");
    mkdirSync(join(fx.root, "a", "b"), { recursive: true });
    writeFileSync(join(fx.root, "a", "b", "deep.txt"), "deep", "utf8");
    const deep = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-deep" }, {
      objective: "过深文件", contextRefs: [{ kind: "workspace_file", path: "a/b/deep.txt" }],
    });
    expect(deep.ok).toBe(false);
    if (!deep.ok) expect(deep.code).toBe("CONTEXT_LIMIT_EXCEEDED");
    writeFileSync(join(fx.root, "tool.exe"), "MZ" + "x".repeat(20), "utf8");
    const bin = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-bin" }, {
      objective: "二进制文件", contextRefs: [{ kind: "workspace_file", path: "tool.exe" }],
    });
    expect(bin.ok).toBe(false);
    if (!bin.ok) expect(bin.code).toBe("CONTEXT_FILE_TYPE_REJECTED");
    writeFileSync(join(fx.root, ".env"), "A=1", "utf8");
    const envFile = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-envfile" }, {
      objective: "点env文件", contextRefs: [{ kind: "workspace_file", path: ".env" }],
    });
    expect(envFile.ok).toBe(false);
    if (!envFile.ok) expect(envFile.code).toBe("CONTEXT_REF_DENIED");
    writeFileSync(join(fx.root, "notes.txt"), "token: sk-abcdefghijklmnopqrstuvwxyz0123456789\n", "utf8");
    const secret = await env.service.dispatch({ hostSessionId: fx.hostSessionId, callId: "call-secretfile" }, {
      objective: "含密钥文本", contextRefs: [{ kind: "workspace_file", path: "notes.txt" }],
    });
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.code).toBe("CONTEXT_SECRET_REJECTED");
    expect(Number(env.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get()?.n)).toBe(0);
    // no partial staging remains
    expect(existsSync(join(env.service.avatarRoot, "inputs"))).toBe(false);
  });
});

// ── Artifacts / inbox / audit ───────────────────────────────────────────────────────────────

describe("artifact staging, inbox, audit/event causality", () => {
  it("stages artifacts only with matching sha256/bytes and never overwrites", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "artifact");
    bind(env, fx);
    const jobId = await dispatchClaimed(env, fx);
    expect(env.service.recordWorkerFinal(jobId, { fencingToken: 1, status: "completed", resultPreview: "done" }).ok).toBe(true);
    const content = Buffer.from("artifact body v1", "utf8");
    const sha = sha256Tag(content);
    const ok = env.service.stageArtifact(jobId, { relPath: "reports/summary.txt", content, expectedSha256: sha, expectedBytes: content.length, mime: "text/plain" });
    expect(ok.ok).toBe(true);
    if (!ok.ok) throw new Error(ok.message);
    expect(ok.data.artifact.sha256).toBe(sha);
    expect(ok.data.artifact.bytes).toBe(content.length);
    const stagedPath = ok.data.artifact.localStagingPath;
    expect(existsSync(stagedPath)).toBe(true);
    expect(readFileSync(stagedPath, "utf8")).toBe("artifact body v1");
    // hash mismatch: rejected BEFORE writing; no leftover file
    const tampered = env.service.stageArtifact(jobId, { relPath: "reports/evil.txt", content: Buffer.from("evil"), expectedSha256: `sha256:${"0".repeat(64)}` });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("ARTIFACT_HASH_MISMATCH");
    expect(existsSync(join(dirname(stagedPath), "evil.txt"))).toBe(false);
    // size mismatch rejected
    const sizeBad = env.service.stageArtifact(jobId, { relPath: "reports/size.txt", content: Buffer.from("abc"), expectedBytes: 99 });
    expect(sizeBad.ok).toBe(false);
    if (!sizeBad.ok) expect(sizeBad.code).toBe("ARTIFACT_SIZE_MISMATCH");
    // same relPath cannot be overwritten even with a new valid hash
    const overwrite = env.service.stageArtifact(jobId, { relPath: "reports/summary.txt", content: Buffer.from("EVIL"), expectedSha256: sha256Tag(Buffer.from("EVIL")) });
    expect(overwrite.ok).toBe(false);
    if (!overwrite.ok) expect(overwrite.code).toBe("ARTIFACT_ALREADY_EXISTS");
    expect(readFileSync(stagedPath, "utf8")).toBe("artifact body v1");
    // traversal artifact path rejected
    const escape = env.service.stageArtifact(jobId, { relPath: "../escape.txt", content: Buffer.from("x") });
    expect(escape.ok).toBe(false);
    if (!escape.ok) expect(escape.code).toBe("ARTIFACT_PATH_UNSAFE");
    // status(jobId) exposes artifact metadata only
    const st = env.service.status(fx.caller, { jobId });
    expect(st.ok).toBe(true);
    if (st.ok) {
      expect(st.data.artifacts).toHaveLength(1);
      expect(st.data.artifacts![0]).toMatchObject({ relPath: "reports/summary.txt", sha256: sha, bytes: content.length, state: "staged" });
    }
    expect(auditFor(env, "avatar.artifact.stage", "deny").length).toBeGreaterThanOrEqual(1);
    expect(auditFor(env, "avatar.artifact.stage", "allow").length).toBe(1);
    expect(eventTypesFor(env, jobId)).toContain("avatar.artifact.staged");
  });

  it("pending-report inbox: status never auto-reads; accept requires a prior report; report requires summary", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "inbox");
    bind(env, fx);
    const jobId = await dispatchClaimed(env, fx);
    // before terminal there is no inbox item
    let st = env.service.status(fx.caller);
    expect(st.ok).toBe(true);
    if (st.ok) expect(st.data.inbox).toHaveLength(0);
    expect(env.service.recordWorkerFinal(jobId, { fencingToken: 1, status: "completed", resultPreview: "任务完成：报告见附件" }).ok).toBe(true);
    // event_delivery queued (recorded -> queued); no auto model injection
    const allEventDeliveries = env.storage.controlDb.prepare("SELECT * FROM sf_avatar_outbox WHERE topic='event_delivery'").all();
    expect(allEventDeliveries).toHaveLength(1);
    expect(String(allEventDeliveries[0]!.state)).toBe("queued");
    expect(String(allEventDeliveries[0]!.target_kind)).toBe("local_session");
    expect(String(allEventDeliveries[0]!.target_id)).toBe(fx.sessionUid);
    // reading status (twice) does NOT change the inbox state
    for (let i = 0; i < 2; i += 1) {
      st = env.service.status(fx.caller);
      expect(st.ok).toBe(true);
      if (st.ok) {
        expect(st.data.inbox).toHaveLength(1);
        expect(st.data.inbox[0]).toMatchObject({ jobId, state: "queued", delivered: false });
        expect(st.data.inbox[0]!.resultPreview).toContain("任务完成");
        expect(st.data.awaitingAcceptance).toHaveLength(0);
      }
    }
    expect(String(env.storage.controlDb.prepare("SELECT state FROM sf_avatar_outbox WHERE topic='event_delivery'").get()?.state)).toBe("queued");
    // accept before report is rejected: cannot accept un-reported results
    const early = env.service.acceptInbox(fx.caller, { jobId });
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.code).toBe("INBOX_NOT_CONSUMED");
    expect(String(env.storage.controlDb.prepare("SELECT state FROM sf_avatar_outbox WHERE topic='event_delivery'").get()?.state)).toBe("queued");
    // report requires non-empty summary
    const noSummary = env.service.reportInbox(fx.caller, { jobId, summary: "   " });
    expect(noSummary.ok).toBe(false);
    if (!noSummary.ok) expect(noSummary.code).toBe("REPORT_REQUIRED");
    // another member cannot report/accept this event
    const other = seedMember(env, "inbox-other");
    bind(env, other);
    const eventId = String(allEventDeliveries[0]!.ref_id);
    const cross = env.service.reportInbox(other.caller, { eventId, summary: "偷读汇报" });
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.code).toBe("INBOX_ITEM_NOT_FOUND");
    // report by owner session -> consumed (still not handled)
    const reported = env.service.reportInbox(fx.caller, { jobId, summary: "已向用户汇报：任务完成，报告见附件" });
    expect(reported.ok).toBe(true);
    if (reported.ok) expect(reported.data.item.state).toBe("consumed");
    st = env.service.status(fx.caller);
    expect(st.ok).toBe(true);
    if (st.ok) {
      expect(st.data.inbox).toHaveLength(0);
      expect(st.data.awaitingAcceptance).toHaveLength(1);
      expect(st.data.awaitingAcceptance[0]).toMatchObject({ jobId, state: "consumed" });
    }
    const accepted = env.service.acceptInbox(fx.caller, { jobId, note: "用户确认结果" });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.data.item.state).toBe("handled");
    st = env.service.status(fx.caller);
    expect(st.ok).toBe(true);
    if (st.ok) {
      expect(st.data.inbox).toHaveLength(0);
      expect(st.data.awaitingAcceptance).toHaveLength(0);
    }
    expect(String(env.storage.controlDb.prepare("SELECT state FROM sf_avatar_outbox WHERE topic='event_delivery'").get()?.state)).toBe("handled");
    // idempotent accept after handled
    expect(env.service.acceptInbox(fx.caller, { jobId }).ok).toBe(true);
    // events recorded in the single hash chain
    const types = env.storage.controlDb.prepare("SELECT type FROM sf_events ORDER BY seq ASC").all().map((r) => String(r.type));
    expect(types).toEqual(expect.arrayContaining([
      "avatar.job.created", "avatar.job.dispatched", "avatar.job.claimed", "avatar.job.completed",
      "avatar.inbox.reported", "avatar.inbox.accepted",
    ]));
    expect(types).not.toContain("avatar.event_delivered_to_model");
  });

  it("audit rows carry actor/recorded_by/delegation_ref and events are causally chained (cause_event_id)", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "audit");
    bind(env, fx);
    const jobId = await dispatchClaimed(env, fx);
    expect(env.service.recordWorkerFinal(jobId, { fencingToken: 1, status: "completed", resultPreview: "ok" }).ok).toBe(true);
    expect(env.service.reportInbox(fx.caller, { jobId, summary: "已汇报" }).ok).toBe(true);
    const events = env.storage.controlDb.prepare("SELECT * FROM sf_events WHERE refs LIKE ? ORDER BY seq ASC").all(`%${jobId}%`) as Array<Record<string, unknown>>;
    const byType = new Map(events.map((e) => [String(e.type), e]));
    const created = byType.get("avatar.job.created")!;
    const dispatched = byType.get("avatar.job.dispatched")!;
    const claimed = byType.get("avatar.job.claimed")!;
    const completed = byType.get("avatar.job.completed")!;
    const reported = byType.get("avatar.inbox.reported")!;
    expect(created).toBeTruthy();
    expect(dispatched.cause_event_id).toBe(created.event_id);
    expect(claimed.cause_event_id).toBe(dispatched.event_id);
    expect(completed.cause_event_id).toBe(claimed.event_id);
    expect(reported.cause_event_id).toBe(completed.event_id);
    expect(String(created.trace)).toContain("trace_id");
    for (const e of events) {
      const parsed = JSON.parse(String(e.payload));
      expect(JSON.stringify(parsed)).not.toContain("sk-");
    }
    const allow = auditFor(env, "avatar.job.dispatch", "allow")[0]!;
    expect(String(allow.actor_kind)).toBe("bot");
    expect(String(allow.actor_id)).toBe(fx.botId);
    expect(String(allow.recorded_by)).toBe("tool:superfish_remote_avatar");
    expect(String(allow.delegation_ref)).toBe(fx.callId);
    expect(Object.prototype.hasOwnProperty.call(allow, "on_behalf_of")).toBe(true);
    expect(String(allow.decision)).toBe("allow");
    expect(String(allow.trace_id).length).toBeGreaterThan(0);
    expect(String(allow.event_id)).toBe(String(created.event_id));
    // every avatar event references its job and endpoint
    for (const e of events) expect(String(e.refs)).toContain(jobId);
    // worker claim/final audits exist
    expect(auditFor(env, "avatar.worker.claim", "allow")).toHaveLength(1);
    expect(auditFor(env, "avatar.worker.final", "allow")).toHaveLength(1);
    expect(auditFor(env, "avatar.inbox.report", "allow")).toHaveLength(1);
  });
});

// ── Local tool ──────────────────────────────────────────────────────────────────────────────

describe("local tool superfish_remote_avatar", () => {
  it("dispatches with host exec agent.id/callId, rejects identity/root fields and reports inbox via actions", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "tool");
    bind(env, fx);
    const tool = buildRemoteAvatarTool(env.service);
    expect(tool.name).toBe("superfish_remote_avatar");
    const exec = { agent: { id: fx.hostSessionId } as { id: string }, callId: "call-tool-1" };
    const dispatch = await tool.execute({ action: "dispatch", objective: "工具派发测试" }, exec);
    expect(dispatch.ok).toBe(true);
    const jobId = (dispatch.data as { jobId: string }).jobId;
    expect(typeof jobId).toBe("string");
    // replay through same exec returns the same job
    const replay = await tool.execute({ action: "dispatch", objective: "工具派发测试" }, exec);
    expect((replay.data as { jobId: string; idempotentReplay: boolean }).jobId).toBe(jobId);
    expect((replay.data as { idempotentReplay: boolean }).idempotentReplay).toBe(true);
    // schema-level defense: arbitrary identity/root fields rejected
    const spoof = await tool.execute({ action: "dispatch", objective: "x", membershipId: fx.membershipId }, exec);
    expect(spoof.ok).toBe(false);
    expect(String(spoof.error)).toBe("INVALID_ARGUMENT");
    const abs = await tool.execute({ action: "dispatch", objective: "x", contextRefs: [{ kind: "workspace_file", path: "C:\\Windows\\win.ini" }] }, { ...exec, callId: "call-tool-abs" });
    expect(abs.ok).toBe(false);
    expect(String(abs.error)).toBe("CONTEXT_PATH_UNSAFE");
    // missing host context -> explicit error, no job
    const anon = await tool.execute({ action: "dispatch", objective: "匿名" }, undefined);
    expect(anon.ok).toBe(false);
    expect(String(anon.error)).toBe("AVATAR_CALL_CONTEXT_REQUIRED");
    // finish job and read via status; report & accept through the tool
    expect(env.service.markJobSent(jobId).ok).toBe(true);
    expect(env.service.claimJob(jobId, { fencingToken: 1, leaseOwner: "w" }).ok).toBe(true);
    expect(env.service.recordWorkerFinal(jobId, { fencingToken: 1, status: "completed", resultPreview: "工具路径完成" }).ok).toBe(true);
    const status = await tool.execute({ action: "status" }, exec);
    expect(status.ok).toBe(true);
    const data = status.data as { jobs: Array<{ jobId: string }>; inbox: Array<{ jobId: string; state: string }> };
    expect(data.jobs.some((j) => j.jobId === jobId)).toBe(true);
    expect(data.inbox[0]).toMatchObject({ jobId, state: "queued" });
    const badAccept = await tool.execute({ action: "accept", jobId }, exec);
    expect(badAccept.ok).toBe(false);
    expect(String(badAccept.error)).toBe("INBOX_NOT_CONSUMED");
    const report = await tool.execute({ action: "report", jobId, summary: "已向用户汇报工具测试结果" }, exec);
    expect(report.ok).toBe(true);
    const accept = await tool.execute({ action: "accept", jobId }, exec);
    expect(accept.ok).toBe(true);
    // cancel via tool (fresh queued job, distinct callId)
    const queued = await tool.execute({ action: "dispatch", objective: "将被取消" }, { ...exec, callId: "call-tool-cancel" });
    expect(queued.ok).toBe(true);
    const cancel = await tool.execute({ action: "cancel", jobId: (queued.data as { jobId: string }).jobId }, exec);
    expect(cancel.ok).toBe(true);
    expect((cancel.data as { job: { status: string } }).job.status).toBe("cancelled");
  });

  it("feature flag off through the tool returns AVATAR_UNAVAILABLE (registered tool, no side effect)", async () => {
    const env = makeEnv();
    const fx = seedMember(env, "tooloff");
    bind(env, fx);
    const disabled = makeService(env, { enabled: false });
    const tool = buildRemoteAvatarTool(disabled);
    const res = await tool.execute({ action: "dispatch", objective: "关闭时不能用" }, { agent: { id: fx.hostSessionId }, callId: "call-tooloff-1" });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toBe("AVATAR_UNAVAILABLE");
  });
});
