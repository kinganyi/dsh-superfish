/**
 * P0-07 / WP3 — outbound approval one-time consumption (SEC-T06) and policy-revocation
 * propagation (SEC-T07). Uses os.tmpdir() sandboxes only; every outbound HTTP is an injected
 * fake fetch (never a real Feishu/webhook address).
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { AvatarService } from "../src/app/avatar-service.ts";
import { AvatarRuntimeRunner } from "../src/app/avatar-runtime-runner.ts";
import { ChannelNotifier, computeChannelDispatchActionDigest, computeChannelDispatchContentSha256 } from "../src/host/channel-notifier.ts";
import { computeOutboundActionDigest } from "../src/storage/m5-executors-policy-store.ts";
import { canonicalJson } from "../src/domain/events-hashchain.ts";
import { sha256Hex } from "../src/domain/hashing.ts";

const DRAFT_SQL_PATH = fileURLToPath(new URL("../migration-handoff/wp3-egress/0001_outbound_consume_and_revoke.sql.draft", import.meta.url));
const OWNER = { actorId: "owner", humanApprovalVerified: true } as const;
const V2_CAPS = {
  workerVersion: "2.1.0",
  protocolVersion: 2,
  capabilities: ["avatarJobs", "persistentSession", "sessionResume", "aclProbe", "preflightGate", "mcpBridge", "deferredOnly", "bridgeProfileR2", "answerSignatureVerify"],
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

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-v3-wp3-rev-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }));
  return dir;
}

function newStorage(tag: string): { storage: SqliteStorage; dir: string } {
  const dir = tempDir(tag);
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const storage = SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  if (existsSync(DRAFT_SQL_PATH)) storage.controlDb.exec(readFileSync(DRAFT_SQL_PATH, "utf8"));
  return { storage, dir };
}

function m5store(storage: SqliteStorage): any {
  return (storage as unknown as { m5: any }).m5;
}

function rowOf(storage: SqliteStorage, sql: string, ...args: unknown[]): Record<string, unknown> | undefined {
  return storage.controlDb.prepare(sql).get(...args) as Record<string, unknown> | undefined;
}

function expectCode(fn: () => unknown, code: string): void {
  let caught: unknown = null;
  try { fn(); } catch (err) { caught = err; }
  expect(caught).toBeTruthy();
  const e = caught as { code?: string; message?: string };
  expect(e.code === code || String(e.message ?? "").includes(code)).toBe(true);
}

// ── 1. migration draft / digest / store consume ──────────────────────────────────────────────
describe("P0-07 migration draft and outbound action digest", () => {
  it("draft adds consumed_at / consumed_by_action / bound_action_digest only; expires_at stays one column", () => {
    const { storage } = newStorage("draft");
    const cols = (storage.controlDb.prepare("PRAGMA table_info(sf_approvals)").all() as Array<Record<string, unknown>>).map((r) => String(r.name));
    expect(cols).toEqual(expect.arrayContaining(["consumed_at", "consumed_by_action", "bound_action_digest"]));
    expect(cols.filter((c) => c === "expires_at")).toHaveLength(1);
    const tables = (storage.controlDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<Record<string, unknown>>).map((r) => String(r.name));
    expect(tables).toContain("sf_policy_revocation_commands");
    expect((storage.controlDb.prepare("PRAGMA table_info(sf_avatar_jobs)").all() as Array<Record<string, unknown>>).map((r) => String(r.name))).toContain("revocation_pending");
    // Exercise the shipped status CHECK on a real row, not an UPDATE matching zero rows.
    const { approvalId } = m5store(storage).createOutboundApproval({
      executorId: "channel:feishu", summary: "status check", requestedBy: "bot:test", boundActionDigest: "1".repeat(64),
    });
    const readApproval = storage.controlDb.prepare("SELECT status, consumed_at, consumed_by_action FROM sf_approvals WHERE approval_id = ?");
    const before = readApproval.get(approvalId);
    expect(before).toEqual({ status: "pending", consumed_at: null, consumed_by_action: null });
    const update = storage.controlDb.prepare("UPDATE sf_approvals SET status = 'consumed' WHERE approval_id = ?");
    expect(() => update.run(approvalId)).toThrow(/CHECK constraint failed:\s*status IN\s*\(/);
    expect(readApproval.get(approvalId)).toEqual(before);
  });

  it("computeOutboundActionDigest equals sha256Hex(canonicalJson({channel,target,contentSha256,attachmentsDigest,scheduledWindow}))", () => {
    const input = { channel: "Feishu", target: "channel:feishu", contentSha256: "a".repeat(64), attachmentsDigest: "b".repeat(64), scheduledWindow: "immediate" };
    const expected = sha256Hex(canonicalJson({ channel: "feishu", target: "channel:feishu", contentSha256: "a".repeat(64), attachmentsDigest: "b".repeat(64), scheduledWindow: "immediate" }));
    expect(computeOutboundActionDigest(input)).toBe(expected);
    expect(computeOutboundActionDigest(input)).toHaveLength(64);
    for (const key of Object.keys(input)) {
      const changed = { ...input, [key]: key === "channel" ? "wecom" : `${String((input as Record<string, unknown>)[key])}-changed` };
      expect(computeOutboundActionDigest(changed as typeof input)).not.toBe(expected);
    }
  });
});

describe("consumeOutboundApprovalTx — one-time conditional consumption", () => {
  function seedApproval(storage: SqliteStorage, overrides: { digest?: string; expired?: boolean } = {}) {
    const approvalId = m5store(storage).createOutboundApproval({
      executorId: "channel:feishu", summary: "wp3 approval", requestedBy: "bot:test",
      boundActionDigest: overrides.digest ?? "1".repeat(64),
      expiresAt: overrides.expired ? "2000-01-01T00:00:00.000Z" : new Date(Date.now() + 600_000).toISOString(),
    }).approvalId as string;
    m5store(storage).approveOutboundRequest(approvalId, "owner");
    return approvalId;
  }

  it("first consume succeeds exactly once; a second consume throws OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", () => {
    const { storage } = newStorage("consume-once");
    const id = seedApproval(storage);
    const first = m5store(storage).consumeOutboundApprovalTx({ approvalId: id, actionDigest: "1".repeat(64), consumerRef: "channel-notifier:feishu" });
    expect(first.consumedByAction).toBe("channel-notifier:feishu");
    expect(m5store(storage).isOutboundApprovalConsumed(id)).toBe(true);
    expectCode(() => m5store(storage).consumeOutboundApprovalTx({ approvalId: id, actionDigest: "1".repeat(64), consumerRef: "channel-notifier:feishu" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    const row = rowOf(storage, "SELECT consumed_at, consumed_by_action, status FROM sf_approvals WHERE approval_id = ?", id)!;
    expect(row.consumed_at).not.toBeNull();
    expect(row.status).toBe("approved");
  });

  it("concurrent 10 consumes: exactly 1 success and 9 OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", () => {
    const { storage } = newStorage("consume-concurrent");
    const id = seedApproval(storage);
    const results = Array.from({ length: 10 }, () => {
      try { return m5store(storage).consumeOutboundApprovalTx({ approvalId: id, actionDigest: "1".repeat(64), consumerRef: "c" }).consumedAt ? "ok" : "bad"; }
      catch (err) { return (err as { code?: string }).code ?? "error"; }
    });
    expect(results.filter((x) => x === "ok")).toHaveLength(1);
    expect(results.filter((x) => x === "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED")).toHaveLength(9);
  });

  it("digest mismatch leaves row unconsumed; expired / nonexistent / pending are rejected", () => {
    const { storage } = newStorage("consume-reject");
    const id = seedApproval(storage);
    expectCode(() => m5store(storage).consumeOutboundApprovalTx({ approvalId: id, actionDigest: "2".repeat(64), consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    expect(m5store(storage).isOutboundApprovalConsumed(id)).toBe(false);
    const expiredId = seedApproval(storage, { expired: true });
    expectCode(() => m5store(storage).consumeOutboundApprovalTx({ approvalId: expiredId, actionDigest: "1".repeat(64), consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    expectCode(() => m5store(storage).consumeOutboundApprovalTx({ approvalId: "apr_nope", actionDigest: "1".repeat(64), consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    const pending = m5store(storage).createOutboundApproval({ executorId: "channel:feishu", summary: "pending", requestedBy: "bot:x", boundActionDigest: "1".repeat(64) }).approvalId as string;
    expectCode(() => m5store(storage).consumeOutboundApprovalTx({ approvalId: pending, actionDigest: "1".repeat(64), consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
  });

  it("DB triggers: consumed row cannot be un-consumed and bound digest cannot be re-bound", () => {
    const { storage } = newStorage("consume-trigger");
    const id = seedApproval(storage);
    m5store(storage).consumeOutboundApprovalTx({ approvalId: id, actionDigest: "1".repeat(64), consumerRef: "c" });
    expect(() => storage.controlDb.prepare("UPDATE sf_approvals SET consumed_at = NULL WHERE approval_id = ?").run(id)).toThrow();
    expect(() => storage.controlDb.prepare("UPDATE sf_approvals SET bound_action_digest = ? WHERE approval_id = ?").run("2".repeat(64), id)).toThrow();
  });
});

// ── 2. ChannelNotifier end-to-end with fake fetch ───────────────────────────────────────────
function makeNotifierRig(tag: string, fetchImpl?: () => Promise<{ ok: boolean; status: number; text(): Promise<string> }>) {
  const { storage } = newStorage(tag);
  const engine = new SuperfishEngine(storage);
  const bot = engine.createBot({ name: `WP3 notifier ${tag}`, scopeKind: "org" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  storage.createPolicy({ subjectKind: "bot", subjectId: bot.data.botId, capability: "channel.send", scopeKind: "channel", scopeId: "feishu", effect: "allow", grantedBy: "owner", reason: "wp3 notifier" });
  let fetchCount = 0;
  const notifier = new ChannelNotifier({
    engine,
    env: { SUPERFISH_FEISHU_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/wp3-fake-receiver" },
    fetchImpl: fetchImpl ?? (async () => { fetchCount += 1; return { ok: true, status: 200, text: async () => JSON.stringify({ message_id: `m_${fetchCount}` }) }; }),
  });
  return { storage, engine, botId: bot.data.botId, notifier, fetchCount: () => fetchCount };
}

describe("ChannelNotifier.dispatch — SEC-T06 one-time consumption before external HTTP", () => {
  it("HUMAN_APPROVAL_REQUIRED request binds bound_action_digest and expires_at; approve then first dispatch works", async () => {
    const rig = makeNotifierRig("e2e-request-bind");
    const base = { channel: "feishu", style: "notify" as const, title: "请求绑定摘要", content: "批准时要绑定这一次动作" };
    const asked = await rig.notifier.dispatch({ ...base, topicKey: "wp3-rb-1", dedupKey: "wp3-rb-1", actorKind: "bot", actorId: rig.botId });
    expect(asked.ok).toBe(false);
    expect(asked.code).toBe("HUMAN_APPROVAL_REQUIRED");
    expect(asked.approvalId).toBeTruthy();
    const r = rowOf(rig.storage, "SELECT bound_action_digest, expires_at FROM sf_approvals WHERE approval_id = ?", asked.approvalId!)!;
    expect(String(r.bound_action_digest)).toBe(computeChannelDispatchActionDigest(base));
    expect(typeof r.expires_at).toBe("string");
    expect(Date.parse(String(r.expires_at))).toBeGreaterThan(Date.now());
    const approved = rig.engine.approveOutboundRequest(asked.approvalId!, "owner", { humanApprovalVerified: true });
    expect(approved.ok).toBe(true);
    const sent = await rig.notifier.dispatch({ ...base, topicKey: "wp3-rb-2", dedupKey: "wp3-rb-2", actorKind: "bot", actorId: rig.botId, humanApprovalId: asked.approvalId! });
    expect(sent.ok).toBe(true);
    expect(sent.delivered).toBe(true);
    expect(rig.fetchCount()).toBe(1);
  });

  it("first send delivers 1 mock message; same approval replay is blocked with OUTBOUND_APPROVAL_INVALID_OR_CONSUMED and 0 extra receiver messages", async () => {
    const rig = makeNotifierRig("e2e-once");
    const base = { channel: "feishu", style: "notify" as const, title: "一次批准只发一条", content: "同意的这一段只发一次" };
    const digest = computeChannelDispatchActionDigest(base);
    const id = m5store(rig.storage).createOutboundApproval({ executorId: "channel:feishu", summary: "e2e", requestedBy: "bot:x", boundActionDigest: digest, expiresAt: new Date(Date.now() + 600_000).toISOString() }).approvalId as string;
    m5store(rig.storage).approveOutboundRequest(id, "owner");
    const first = await rig.notifier.dispatch({ ...base, topicKey: "wp3-once-1", dedupKey: "wp3-once-1", actorKind: "bot", actorId: rig.botId, humanApprovalId: id });
    expect(first.ok).toBe(true);
    expect(first.delivered).toBe(true);
    expect(rig.fetchCount()).toBe(1);
    const second = await rig.notifier.dispatch({ ...base, topicKey: "wp3-once-2", dedupKey: "wp3-once-2", actorKind: "bot", actorId: rig.botId, humanApprovalId: id });
    expect(second.ok).toBe(false);
    expect(second.code).toBe("OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    expect(second.delivered).toBe(false);
    expect(rig.fetchCount()).toBe(1);
  });

  it("changed content or changed target is refused before any HTTP", async () => {
    const rig = makeNotifierRig("e2e-tamper");
    const base = { channel: "feishu", style: "notify" as const, title: "篡改检查", content: "原文一字不能改" };
    const digest = computeChannelDispatchActionDigest(base);
    const id = m5store(rig.storage).createOutboundApproval({ executorId: "channel:feishu", summary: "tamper", requestedBy: "bot:x", boundActionDigest: digest }).approvalId as string;
    m5store(rig.storage).approveOutboundRequest(id, "owner");
    const byContent = await rig.notifier.dispatch({ ...base, content: "原文改了一个字", topicKey: "wp3-tc", dedupKey: "wp3-tc", actorKind: "bot", actorId: rig.botId, humanApprovalId: id });
    expect(byContent.code).toBe("OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    const byTarget = await rig.notifier.dispatch({ ...base, target: "channel:wecom", topicKey: "wp3-tt", dedupKey: "wp3-tt", actorKind: "bot", actorId: rig.botId, humanApprovalId: id });
    expect(byTarget.code).toBe("OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    expect(rig.fetchCount()).toBe(0);
  });

  it("dryRun never consumes an approval (then the real dispatch still works)", async () => {
    const rig = makeNotifierRig("e2e-dry");
    const base = { channel: "feishu", style: "notify" as const, title: "预演不核销", content: "预演不得消耗批准" };
    const digest = computeChannelDispatchActionDigest(base);
    const id = m5store(rig.storage).createOutboundApproval({ executorId: "channel:feishu", summary: "dry", requestedBy: "bot:x", boundActionDigest: digest }).approvalId as string;
    m5store(rig.storage).approveOutboundRequest(id, "owner");
    const dry = await rig.notifier.dispatch({ ...base, topicKey: "wp3-dry", dedupKey: "wp3-dry", actorKind: "bot", actorId: rig.botId, humanApprovalId: id, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(m5store(rig.storage).isOutboundApprovalConsumed(id)).toBe(false);
    const real = await rig.notifier.dispatch({ ...base, topicKey: "wp3-dry-2", dedupKey: "wp3-dry-2", actorKind: "bot", actorId: rig.botId, humanApprovalId: id });
    expect(real.ok).toBe(true);
    expect(real.delivered).toBe(true);
    expect(rig.fetchCount()).toBe(1);
  });

  it("send failure after consumption is irreversible: consumed stays, retry blocked, audit noted in detail", async () => {
    const rig = makeNotifierRig("e2e-sendfail", async () => ({ ok: false, status: 500, text: async () => "boom" }));
    const base = { channel: "feishu", style: "notify" as const, title: "失败不重发", content: "核销后网络失败也不重发" };
    const digest = computeChannelDispatchActionDigest(base);
    const id = m5store(rig.storage).createOutboundApproval({ executorId: "channel:feishu", summary: "fail", requestedBy: "bot:x", boundActionDigest: digest }).approvalId as string;
    m5store(rig.storage).approveOutboundRequest(id, "owner");
    const failed = await rig.notifier.dispatch({ ...base, topicKey: "wp3-f1", dedupKey: "wp3-f1", actorKind: "bot", actorId: rig.botId, humanApprovalId: id });
    expect(failed.ok).toBe(false);
    expect(failed.detail?.approvalConsumed).toBe(true);
    expect(m5store(rig.storage).isOutboundApprovalConsumed(id)).toBe(true);
    const audit = rowOf(rig.storage, "SELECT count(*) AS n FROM sf_audit WHERE action='channel.send' AND reason LIKE 'OUTBOUND_APPROVAL_CONSUMED_SEND_FAILED%'");
    expect(Number(audit?.n)).toBeGreaterThan(0);
    const again = await rig.notifier.dispatch({ ...base, topicKey: "wp3-f2", dedupKey: "wp3-f2", actorKind: "bot", actorId: rig.botId, humanApprovalId: id });
    expect(again.code).toBe("OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
  });
});

// ── 3. Avatar policy revocation (SEC-T07) ───────────────────────────────────────────────────
interface Rig {
  storage: SqliteStorage;
  engine: SuperfishEngine;
  service: AvatarService;
  policyId: string;
  membershipId: string;
  hostSessionId: string;
  caller: () => { hostSessionId: string; callId: string };
  job: (id: string) => Record<string, unknown>;
}

let rigSeq = 0;
function makeRig(tag: string): Rig {
  rigSeq += 1;
  const dir = tempDir(`avatar-${tag}`);
  const dataDir = join(dir, "data");
  const projectRoot = join(dir, "project");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const storage = SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  if (existsSync(DRAFT_SQL_PATH)) storage.controlDb.exec(readFileSync(DRAFT_SQL_PATH, "utf8"));
  const engine = new SuperfishEngine(storage);
  const project = engine.createProject({ key: `wp3-rev-${tag}-${rigSeq}`, name: `WP3 REV ${tag}`, type: "code", rootPath: projectRoot }, "owner");
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: `WP3 REV BOT ${tag}`, scopeKind: "org" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const hostSessionId = `host-wp3-rev-${tag}-${rigSeq}`;
  const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: `WP3 REV ${tag}` });
  if (!session.ok) throw new Error(session.message);
  const membership = engine.assignProjectRole({ projectKey: project.data.key, botId: bot.data.botId, role: "worker", sessionTitle: session.data.title ?? `WP3 REV ${tag}`, sessionUid: session.data.sessionUid, assignedBy: "owner" });
  if (!membership.ok) throw new Error(membership.message);
  const policy = storage.createPolicy({ subjectKind: "bot", subjectId: bot.data.botId, capability: "avatar.use", scopeKind: "project", scopeId: project.data.projectId, effect: "allow", grantedBy: "owner", reason: "wp3 rev" });
  const node = engine.createRuntimeNode({ name: `WP3 REV node ${tag} ${rigSeq}`, host: "127.0.0.1", sshUser: "owner" }, "owner");
  if (!node.ok) throw new Error(node.message);
  const service = new AvatarService({ storage, config: { enabled: true, avatarRoot: join(dataDir, "avatar") } });
  const bound = service.bindEndpoint(OWNER, { membershipId: membership.data.membershipId, nodeId: node.data.nodeId, protocolVersion: 2, enabled: true, capabilities: V2_CAPS });
  if (!bound.ok) throw new Error(`${bound.code}: ${bound.message}`);
  let seq = 0;
  return {
    storage, engine, service, policyId: policy.policyId, membershipId: membership.data.membershipId, hostSessionId,
    caller: () => ({ hostSessionId, callId: `wp3-rev-${tag}-${rigSeq}-${++seq}` }),
    job: (id: string) => storage.controlDb.prepare("SELECT * FROM sf_avatar_jobs WHERE job_id = ?").get(id) as Record<string, unknown>,
  };
}

async function dispatch3(rig: Rig): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const d = await rig.service.dispatch(rig.caller(), { objective: `WP3 revocation job ${i}` });
    if (!d.ok) throw new Error(`${d.code}: ${d.message}`);
    ids.push(d.data.jobId);
  }
  return ids;
}

describe("avatar-service SEC-T07 — revocation propagation on claimJob", () => {
  it("engine.revokePolicy human gate path propagates the same epoch bump and command ledger", async () => {
    const rig = makeRig("engine-revoke");
    const ids = await dispatch3(rig);
    expect(rig.service.markJobSent(ids[0]!).ok).toBe(true);
    expect(rig.service.claimJob(ids[0]!, { fencingToken: 1, leaseOwner: "w1" }).ok).toBe(true);
    const before = Number(rowOf(rig.storage, "SELECT value FROM sf_meta WHERE key = 'policy_epoch'")!.value);
    const denied = rig.engine.revokePolicy(rig.policyId, "owner", "engine gate revoke", { humanApprovalVerified: true } as never);
    expect(denied.ok).toBe(true);
    expect(Number(rowOf(rig.storage, "SELECT value FROM sf_meta WHERE key = 'policy_epoch'")!.value)).toBe(before + 1);
    expect(Number(rig.job(ids[0]!).cancel_requested)).toBe(1);
    expect(m5store(rig.storage).listPolicyRevocationCommands({ policyId: rig.policyId }).length).toBeGreaterThan(0);
  });

  it("revokePolicy bumps policy_epoch, writes the three command kinds, sets revocation_pending and cancels the running job", async () => {
    const rig = makeRig("revoke");
    const ids = await dispatch3(rig);
    expect(rig.service.markJobSent(ids[0]!).ok).toBe(true);
    expect(rig.service.claimJob(ids[0]!, { fencingToken: 1, leaseOwner: "w1" }).ok).toBe(true);
    const before = Number(rowOf(rig.storage, "SELECT value FROM sf_meta WHERE key = 'policy_epoch'")!.value);
    expect(rig.storage.revokePolicy(rig.policyId, "sec-t07")).not.toBeNull();
    expect(Number(rowOf(rig.storage, "SELECT value FROM sf_meta WHERE key = 'policy_epoch'")!.value)).toBe(before + 1);
    const cmds = m5store(rig.storage).listPolicyRevocationCommands({ policyId: rig.policyId });
    expect(new Set(cmds.map((c: any) => c.commandKind))).toEqual(new Set(["clear_policy_cache", "cancel_remote_worker", "recheck_claim"]));
    expect(Number(rig.job(ids[0]!).revocation_pending)).toBe(1);
    expect(Number(rig.job(ids[0]!).cancel_requested)).toBe(1);
    expect(String(rowOf(rig.storage, "SELECT state FROM sf_avatar_outbox WHERE topic='job_dispatch' AND ref_id=?", ids[0]!)!.state)).toBe("cancelling");
  });

  it("job2/job3 claimJob rejected GRANT_REVOKED, marked cancelled, attempts 0; four-slot audit row present", async () => {
    const rig = makeRig("claim");
    const ids = await dispatch3(rig);
    expect(rig.service.markJobSent(ids[0]!).ok).toBe(true);
    const c1 = rig.service.claimJob(ids[0]!, { fencingToken: 1, leaseOwner: "w1" });
    expect(c1.ok).toBe(true);
    const epoch = c1.ok ? Number((c1.data.endpoint as unknown as { fencingEpoch: number }).fencingEpoch) : 0;
    rig.storage.revokePolicy(rig.policyId, "sec-t07");
    const fin = rig.service.recordWorkerFinal(ids[0]!, { fencingToken: 1, fencingEpoch: epoch, status: "cancelled" });
    expect(fin.ok).toBe(true);
    for (const id of [ids[1]!, ids[2]!]) {
      expect(rig.service.markJobSent(id).ok).toBe(true);
      const res = rig.service.claimJob(id, { fencingToken: 2, leaseOwner: "w2" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("GRANT_REVOKED");
      const j = rig.job(id);
      expect(j.status).toBe("cancelled");
      expect(j.error_code).toBe("GRANT_REVOKED");
      expect(Number(j.attempts)).toBe(0);
      const a = rowOf(rig.storage, "SELECT * FROM sf_audit WHERE action='avatar.worker.claim' AND target_id=? AND decision='deny' ORDER BY rowid DESC LIMIT 1", id)!;
      expect(String(a.recorded_by)).toBe("host:avatar-policy-guard");
      expect(String(a.on_behalf_of)).toBeTruthy();
      expect(String(a.delegation_ref).startsWith("policy_epoch:")).toBe(true);
    }
  });

  it("policy_epoch cache: pre-revoke snapshot cached; revoke makes next evaluateUse re-read and denies", async () => {
    const rig = makeRig("cache");
    const d = await rig.service.dispatch(rig.caller(), { objective: "cache job" });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    const before = rig.service.peekPolicyEpochCache();
    expect(before).not.toBeNull();
    rig.storage.revokePolicy(rig.policyId, "cache revoke");
    const res = rig.service.claimJob(d.data.jobId, { fencingToken: 1, leaseOwner: "w-cache" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("GRANT_REVOKED");
    expect(rig.service.peekPolicyEpochCache()!.epoch).toBeGreaterThan(before!.epoch);
  });

  it("placement authorization is explicit: runtimeNodeId alone (no owner-bound endpoint) is not allowed; a bound endpoint is", async () => {
    const { storage } = newStorage("placement-nopol");
    const engine = new SuperfishEngine(storage);
    const dir = tempDir("placement-proj");
    const pj = join(dir, "p"); mkdirSync(pj, { recursive: true });
    const project = engine.createProject({ key: "wp3-placement", name: "WP3 placement", type: "code", rootPath: pj }, "owner");
    if (!project.ok) throw new Error(project.message);
    const bot = engine.createBot({ name: "WP3 placement bot", scopeKind: "org" }, "owner");
    if (!bot.ok) throw new Error(bot.message);
    const hostSessionId = "host-wp3-placement";
    const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: "WP3 placement" });
    if (!session.ok) throw new Error(session.message);
    const membership = engine.assignProjectRole({ projectKey: project.data.key, botId: bot.data.botId, role: "worker", sessionTitle: session.data.title ?? "WP3 placement", sessionUid: session.data.sessionUid, assignedBy: "owner" });
    if (!membership.ok) throw new Error(membership.message);
    const node = engine.createRuntimeNode({ name: "WP3 placement node", host: "127.0.0.1", sshUser: "owner" }, "owner");
    if (!node.ok) throw new Error(node.message);
    // runtime_node_id set by the owner but NO sf_avatar_endpoints record -> old implicit rule would allow; new rule denies.
    engine.setMembershipRuntimeNode(membership.data.membershipId, node.data.nodeId, "owner");
    const service = new AvatarService({ storage, config: { enabled: true, avatarRoot: join(dir, "avatar") } });
    const m = storage.getProjectMembership(membership.data.membershipId)!;
    expect(m.runtimeNodeId).toBe(node.data.nodeId);
    expect((service as unknown as { evaluateUse: (m: unknown, a: string) => { allowed: boolean } }).evaluateUse(m, "probe").allowed).toBe(false);
    // An owner-gated bind creates the explicit placement record -> allowed without a separate avatar.use policy.
    const bound = service.bindEndpoint(OWNER, { membershipId: membership.data.membershipId, nodeId: node.data.nodeId, protocolVersion: 2, enabled: true, capabilities: V2_CAPS });
    expect(bound.ok).toBe(true);
    expect((service as unknown as { evaluateUse: (m: unknown, a: string) => { allowed: boolean } }).evaluateUse(storage.getProjectMembership(membership.data.membershipId)!, "probe").allowed).toBe(true);
  });

  it("AvatarRuntimeRunner tick emits relay.requestCancel for the revoked running job", async () => {
    const rig = makeRig("runner");
    const ids = await dispatch3(rig);
    expect(rig.service.markJobSent(ids[0]!).ok).toBe(true);
    expect(rig.service.claimJob(ids[0]!, { fencingToken: 1, leaseOwner: "w-run" }).ok).toBe(true);
    rig.storage.revokePolicy(rig.policyId, "runner revoke");
    let cancelCalls = 0;
    const relay = {
      requestCancel: async () => { cancelCalls += 1; return { ok: true }; },
      pollJob: async () => ({ ok: true, action: "waiting" }),
      pollBridgeOnce: async () => ({ ingested: 0, acked: 0, endpointsPolled: 0, errors: 0 }),
      deliverJob: async () => ({ ok: true }),
    };
    rig.service.setRelay(relay as never);
    const runner = new AvatarRuntimeRunner({ service: rig.service, relay: relay as never });
    const tick = await runner.tickOnce();
    expect(tick.cancelSignals).toBe(1);
    expect(cancelCalls).toBe(1);
  });
});
