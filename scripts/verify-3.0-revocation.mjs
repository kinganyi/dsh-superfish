#!/usr/bin/env node
/**
 * SEC-T06 / SEC-T07 verification — P0-07 outbound approval one-time consumption and
 * policy-revocation propagation.
 *
 * Module entries (never auto-run main on import):
 *   export async function runSecT06(options = {}) -> { caseId: 'SEC-T06', status: 'pass'|'fail', details, failures }
 *   export async function runSecT07(options = {}) -> { caseId: 'SEC-T07', status: 'pass'|'fail', details, failures }
 *   export async function runRevocationSuite(options = {}) -> [runSecT06(), runSecT07()]
 *
 * CLI: node scripts/verify-3.0-revocation.mjs [--json] [--self-test]
 * All state lives in isolated os.tmpdir() sandboxes; no production DB, no network, no credentials.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const DRAFT_REL = path.join("migration-handoff", "wp3-egress", "0001_outbound_consume_and_revoke.sql.draft");

const OWNER = Object.freeze({ actorId: "owner", humanApprovalVerified: true });
const V2_CAPS = Object.freeze({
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
});

function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`assertion failed: ${message} (actual=${String(actual)} expected=${String(expected)})`);
}
function errorCode(err) {
  return err && typeof err === "object" && typeof err.code === "string" ? err.code : "";
}
function expectThrow(fn, code, message) {
  let caught = null;
  try { fn(); } catch (err) { caught = err; }
  if (!caught) throw new Error(`assertion failed: ${message} (expected throw)`);
  if (code && errorCode(caught) !== code && !String(caught.message ?? "").includes(code)) {
    throw new Error(`assertion failed: ${message} (code=${errorCode(caught)} message=${String(caught.message ?? caught)})`);
  }
  return caught;
}

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}
function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function createHarness() {
  const tests = [];
  return {
    tests,
    async test(name, fn) {
      const started = Date.now();
      try {
        await fn();
        tests.push({ name, ok: true, ms: Date.now() - started });
      } catch (err) {
        tests.push({ name, ok: false, ms: Date.now() - started, error: String(err?.stack ?? err).slice(0, 1500) });
      }
    },
  };
}

async function loadModules(repoRoot) {
  const root = repoRoot ?? REPO_ROOT;
  const p = (rel) => pathToFileURL(path.join(root, rel)).href;
  const storageModule = await import(p("src/storage/sqlite-storage.ts"));
  const engineModule = await import(p("src/domain/engine.ts"));
  const avatarModule = await import(p("src/app/avatar-service.ts"));
  const notifierModule = await import(p("src/host/channel-notifier.ts"));
  const storeModule = await import(p("src/storage/m5-executors-policy-store.ts"));
  return {
    SqliteStorage: storageModule.SqliteStorage,
    SuperfishEngine: engineModule.SuperfishEngine,
    AvatarService: avatarModule.AvatarService,
    ChannelNotifier: notifierModule.ChannelNotifier,
    computeChannelDispatchActionDigest: notifierModule.computeChannelDispatchActionDigest,
    computeOutboundActionDigest: storeModule.computeOutboundActionDigest,
    OUTBOUND_APPROVAL_INVALID_OR_CONSUMED: storeModule.OUTBOUND_APPROVAL_INVALID_OR_CONSUMED,
    readDraft: () => {
      const draftPath = path.join(root, DRAFT_REL);
      return fs.existsSync(draftPath) ? fs.readFileSync(draftPath, "utf8") : null;
    },
  };
}

function freshStorage(modules, root, tag) {
  const dataDir = path.join(root, `data-${tag}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const storage = modules.SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
  const draftSql = modules.readDraft();
  if (draftSql) storage.controlDb.exec(draftSql);
  return storage;
}

function row(storage, sql, ...args) {
  return storage.controlDb.prepare(sql).get(...args);
}

// ── SEC-T06: outbound approval one-time consumption ───────────────────────────────────────────

/**
 * `options.repoRoot` — optional mutated source tree for the self-test.
 * Returns { caseId:'SEC-T06', status:'pass'|'fail', details:{total,passed,failed,tests}, failures }.
 */
export async function runSecT06(options = {}) {
  const sandbox = tempRoot("sf-sec-t06-");
  const harness = createHarness();
  const modules = await loadModules(options.repoRoot);
  let storages = [];
  try {
    await harness.test("draft: applies after shipped control migrations, adds consumption columns (expires_at not duplicated)", async () => {
      const storage = freshStorage(modules, sandbox, "draft-schema");
      storages.push(storage);
      const cols = storage.controlDb.prepare("PRAGMA table_info(sf_approvals)").all().map((r) => String(r.name));
      for (const c of ["consumed_at", "consumed_by_action", "bound_action_digest"]) assert(cols.includes(c), `missing sf_approvals column ${c}`);
      assertEqual(cols.filter((c) => c === "expires_at").length, 1, "expires_at must remain exactly one column");
      const names = storage.controlDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name));
      assert(names.includes("sf_policy_revocation_commands"), "sf_policy_revocation_commands must exist");
      const jobCols = storage.controlDb.prepare("PRAGMA table_info(sf_avatar_jobs)").all().map((r) => String(r.name));
      assert(jobCols.includes("revocation_pending"), "sf_avatar_jobs.revocation_pending must exist");
    });

    await harness.test("digest: canonical object independent of key order; any field change changes digest", async () => {
      const base = { channel: "feishu", target: "channel:feishu", contentSha256: "a".repeat(64), attachmentsDigest: "b".repeat(64), scheduledWindow: "immediate" };
      const d1 = modules.computeOutboundActionDigest(base);
      const d2 = modules.computeOutboundActionDigest({ scheduledWindow: base.scheduledWindow, attachmentsDigest: base.attachmentsDigest, contentSha256: base.contentSha256, target: base.target, channel: base.channel });
      assertEqual(d1, d2, "digest must be canonical to field order");
      for (const key of Object.keys(base)) {
        const changed = { ...base, [key]: key === "channel" ? "wecom" : `${base[key]}x` };
        assert(modules.computeOutboundActionDigest(changed) !== d1, `changing ${key} must change the digest`);
      }
    });

    await harness.test("consume: one conditional consumption succeeds, the same approval can never be consumed twice", async () => {
      const storage = freshStorage(modules, sandbox, "consume-once");
      storages.push(storage);
      const m5 = storage.m5;
      const digest = "1".repeat(64);
      const created = m5.createOutboundApproval({ executorId: "channel:feishu", summary: "once", requestedBy: "bot:x", boundActionDigest: digest, expiresAt: new Date(Date.now() + 600000).toISOString() });
      assert(m5.approveOutboundRequest(created.approvalId, "owner") === true, "approve must succeed");
      const first = m5.consumeOutboundApprovalTx({ approvalId: created.approvalId, actionDigest: digest, consumerRef: "channel-notifier:feishu" });
      assert(first.consumedByAction === "channel-notifier:feishu", "first consumption returns consumer");
      assert(m5.isOutboundApprovalConsumed(created.approvalId) === true, "consumed true after first consume");
      expectThrow(() => m5.consumeOutboundApprovalTx({ approvalId: created.approvalId, actionDigest: digest, consumerRef: "channel-notifier:feishu" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "second consumption must be rejected");
      const after = row(storage, "SELECT consumed_at, consumed_by_action, status FROM sf_approvals WHERE approval_id = ?", created.approvalId);
      assert(after.consumed_at !== null, "consumed_at stays set");
      assertEqual(String(after.status), "approved", "status stays the legal approved value (CHECK has no consumed)");
    });

    await harness.test("consume: content/target digest mismatch is rejected and leaves the row unconsumed", async () => {
      const storage = freshStorage(modules, sandbox, "consume-tamper");
      storages.push(storage);
      const m5 = storage.m5;
      const digest = "2".repeat(64);
      const created = m5.createOutboundApproval({ executorId: "channel:feishu", summary: "tamper", requestedBy: "bot:x", boundActionDigest: digest, expiresAt: new Date(Date.now() + 600000).toISOString() });
      assert(m5.approveOutboundRequest(created.approvalId, "owner") === true, "approve");
      expectThrow(() => m5.consumeOutboundApprovalTx({ approvalId: created.approvalId, actionDigest: "3".repeat(64), consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "tampered digest must fail");
      assert(m5.isOutboundApprovalConsumed(created.approvalId) === false, "failed tamper attempt must not consume");
      m5.consumeOutboundApprovalTx({ approvalId: created.approvalId, actionDigest: digest, consumerRef: "c" });
    });

    await harness.test("consume: expired / nonexistent / non-approved / wrong-subject approvals are rejected", async () => {
      const storage = freshStorage(modules, sandbox, "consume-expiry");
      storages.push(storage);
      const m5 = storage.m5;
      const digest = "4".repeat(64);
      const expired = m5.createOutboundApproval({ executorId: "channel:feishu", summary: "expired", requestedBy: "bot:x", boundActionDigest: digest, expiresAt: "2000-01-01T00:00:00.000Z" });
      assert(m5.approveOutboundRequest(expired.approvalId, "owner") === true, "approve expired-row request");
      expectThrow(() => m5.consumeOutboundApprovalTx({ approvalId: expired.approvalId, actionDigest: digest, consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "expired approval must be rejected");
      expectThrow(() => m5.consumeOutboundApprovalTx({ approvalId: "apr_does_not_exist", actionDigest: digest, consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "unknown approval must be rejected");
      const pending = m5.createOutboundApproval({ executorId: "channel:feishu", summary: "pending", requestedBy: "bot:x", boundActionDigest: digest });
      expectThrow(() => m5.consumeOutboundApprovalTx({ approvalId: pending.approvalId, actionDigest: digest, consumerRef: "c" }), "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "pending (not approved) approval must be rejected");
    });

    await harness.test("consume: DB guard triggers freeze consumed rows and forbid digest re-binding", async () => {
      const storage = freshStorage(modules, sandbox, "consume-triggers");
      storages.push(storage);
      const m5 = storage.m5;
      const digest = "5".repeat(64);
      const created = m5.createOutboundApproval({ executorId: "channel:feishu", summary: "trg", requestedBy: "bot:x", boundActionDigest: digest });
      m5.approveOutboundRequest(created.approvalId, "owner");
      m5.consumeOutboundApprovalTx({ approvalId: created.approvalId, actionDigest: digest, consumerRef: "c" });
      expectThrow(() => storage.controlDb.prepare("UPDATE sf_approvals SET consumed_at = NULL WHERE approval_id = ?").run(created.approvalId), "OUTBOUND_APPROVAL_CONSUMED_IMMUTABLE", "consumed row cannot be un-consumed");
      expectThrow(() => storage.controlDb.prepare("UPDATE sf_approvals SET bound_action_digest = ? WHERE approval_id = ?").run("6".repeat(64), created.approvalId), "OUTBOUND_APPROVAL_BINDING_IMMUTABLE", "bound digest immutable after set");
    });

    await harness.test("SEC-T06 end-to-end ChannelNotifier: first send 1 mock message, replay is blocked with 0 extra receives", async () => {
      const storage = freshStorage(modules, sandbox, "e2e");
      storages.push(storage);
      const engine = new modules.SuperfishEngine(storage);
      const bot = engine.createBot({ name: "E2E BOT", scopeKind: "org" }, "owner");
      assert(bot.ok, "createBot " + (bot.message ?? ""));
      const botId = bot.data.botId;
      storage.createPolicy({ subjectKind: "bot", subjectId: botId, capability: "channel.send", scopeKind: "channel", scopeId: "feishu", effect: "allow", grantedBy: "owner", reason: "e2e" });
      let fetchCount = 0;
      const notifier = new modules.ChannelNotifier({
        engine,
        env: { SUPERFISH_FEISHU_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/e2e-fake-receiver" },
        fetchImpl: async () => { fetchCount += 1; return { ok: true, status: 200, text: async () => JSON.stringify({ message_id: `m_${fetchCount}` }) }; },
      });
      const title = "一次批准只发一条";
      const content = "这条只有批准一次才发一条";
      const digest = modules.computeChannelDispatchActionDigest({ channel: "feishu", style: "notify", title, content });
      const appr = storage.m5.createOutboundApproval({ executorId: "channel:feishu", summary: "e2e outbound", requestedBy: `bot:${botId}`, boundActionDigest: digest, expiresAt: new Date(Date.now() + 600000).toISOString() });
      assert(storage.m5.approveOutboundRequest(appr.approvalId, "owner") === true, "approve e2e");
      const req = { channel: "feishu", style: "notify", title, content, actorKind: "bot", actorId: botId, humanApprovalId: appr.approvalId };
      const first = await notifier.dispatch({ ...req, topicKey: "e2e-1", dedupKey: "e2e-1" });
      assertEqual(first.ok, true, "first send ok");
      assertEqual(first.delivered, true, "first send delivered");
      assertEqual(fetchCount, 1, "first send calls fake receiver once");
      const second = await notifier.dispatch({ ...req, topicKey: "e2e-2", dedupKey: "e2e-2" });
      assertEqual(second.ok, false, "second send blocked");
      assertEqual(second.code, "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "second send error code");
      assertEqual(fetchCount, 1, "second send must reach the fake receiver 0 times");
      assertEqual(second.delivered, false, "second delivered false");
    });

    await harness.test("SEC-T06 end-to-end: changed content or changed target fails the digest bind before any HTTP", async () => {
      const storage = freshStorage(modules, sandbox, "e2e-tamper");
      storages.push(storage);
      const engine = new modules.SuperfishEngine(storage);
      const bot = engine.createBot({ name: "E2E TAMPER BOT", scopeKind: "org" }, "owner");
      const botId = bot.data.botId;
      storage.createPolicy({ subjectKind: "bot", subjectId: botId, capability: "channel.send", scopeKind: "channel", scopeId: "feishu", effect: "allow", grantedBy: "owner", reason: "e2e-tamper" });
      let fetchCount = 0;
      const notifier = new modules.ChannelNotifier({
        engine,
        env: { SUPERFISH_FEISHU_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/e2e-tamper-fake" },
        fetchImpl: async () => { fetchCount += 1; return { ok: true, status: 200, text: async () => "{}" }; },
      });
      const base = { channel: "feishu", style: "notify", title: "篡改检查", content: "原文一字不能改" };
      const digest = modules.computeChannelDispatchActionDigest(base);
      const appr = storage.m5.createOutboundApproval({ executorId: "channel:feishu", summary: "tamper-e2e", requestedBy: `bot:${botId}`, boundActionDigest: digest });
      storage.m5.approveOutboundRequest(appr.approvalId, "owner");
      const tamperContent = await notifier.dispatch({ ...base, content: "原文改了一个字", topicKey: "e2e-tc", dedupKey: "e2e-tc", actorKind: "bot", actorId: botId, humanApprovalId: appr.approvalId });
      assertEqual(tamperContent.code, "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "changed content blocked with code");
      assertEqual(fetchCount, 0, "changed content 0 HTTP");
      const tamperTarget = await notifier.dispatch({ ...base, target: "channel:wecom", topicKey: "e2e-tt", dedupKey: "e2e-tt", actorKind: "bot", actorId: botId, humanApprovalId: appr.approvalId });
      assertEqual(tamperTarget.code, "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED", "changed target blocked with code");
      assertEqual(fetchCount, 0, "changed target 0 HTTP");
    });
  } catch (err) {
    harness.tests.push({ name: "harness: unexpected error", ok: false, ms: 0, error: String(err?.stack ?? err).slice(0, 1500) });
  } finally {
    for (const s of storages) { try { s.close(); } catch { /* ignore */ } }
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
  const failures = harness.tests.filter((t) => !t.ok).map((t) => ({ name: t.name, error: t.error }));
  return {
    caseId: "SEC-T06",
    status: failures.length === 0 && harness.tests.length > 0 ? "pass" : "fail",
    details: { total: harness.tests.length, passed: harness.tests.length - failures.length, failed: failures.length, tests: harness.tests },
    failures,
  };
}

// ── SEC-T07: policy revocation propagation (B9) ───────────────────────────────────────────────

function makeAvatarRig(modules, root, tag) {
  const dataDir = path.join(root, `data-${tag}`);
  const projectRoot = path.join(root, `project-${tag}`);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  const storage = modules.SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
  const draftSql = modules.readDraft();
  if (draftSql) storage.controlDb.exec(draftSql);
  const engine = new modules.SuperfishEngine(storage);
  const project = engine.createProject({ key: `sec-t07-${tag}`, name: `SEC-T07 ${tag}`, type: "code", rootPath: projectRoot }, "owner");
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: `SEC-T07 BOT ${tag}`, scopeKind: "org" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const hostSessionId = `host-sec-t07-${tag}`;
  const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: `SEC-T07 ${tag}` });
  if (!session.ok) throw new Error(session.message);
  const membership = engine.assignProjectRole({ projectKey: project.data.key, botId: bot.data.botId, role: "worker", sessionTitle: session.data.title ?? `SEC-T07 ${tag}`, sessionUid: session.data.sessionUid, assignedBy: "owner" });
  if (!membership.ok) throw new Error(membership.message);
  const policy = storage.createPolicy({ subjectKind: "bot", subjectId: bot.data.botId, capability: "avatar.use", scopeKind: "project", scopeId: project.data.projectId, effect: "allow", grantedBy: "owner", reason: "sec-t07" });
  const node = engine.createRuntimeNode({ name: `SEC-T07 node ${tag}`, host: "127.0.0.1", sshUser: "owner" }, "owner");
  if (!node.ok) throw new Error(node.message);
  const service = new modules.AvatarService({ storage, config: { enabled: true, avatarRoot: path.join(dataDir, "avatar") } });
  const bound = service.bindEndpoint(OWNER, { membershipId: membership.data.membershipId, nodeId: node.data.nodeId, protocolVersion: 2, enabled: true, capabilities: V2_CAPS });
  if (!bound.ok) throw new Error(`${bound.code}: ${bound.message}`);
  let seq = 0;
  return {
    storage, engine, service, policy,
    membershipId: membership.data.membershipId,
    hostSessionId,
    endpointId: bound.data.endpoint.endpointId,
    caller: () => ({ hostSessionId, callId: `sec-t07-${tag}-${++seq}` }),
    rawJob: (jobId) => storage.controlDb.prepare("SELECT * FROM sf_avatar_jobs WHERE job_id = ?").get(jobId),
    rawEndpoint: () => storage.controlDb.prepare("SELECT * FROM sf_avatar_endpoints WHERE endpoint_id = ?").get(bound.data.endpoint.endpointId),
  };
}

async function dispatchSent(rig, objective) {
  const dispatched = await rig.service.dispatch(rig.caller(), { objective });
  if (!dispatched.ok) throw new Error(`${dispatched.code}: ${dispatched.message}`);
  const sent = rig.service.markJobSent(dispatched.data.jobId);
  if (!sent.ok) throw new Error(sent.message);
  return dispatched.data.jobId;
}

/**
 * SEC-T07 (B9): queue 3 jobs on a remote seat; job1 running when its avatar.use policy is
 * revoked -> job2/job3 claimJob rejected GRANT_REVOKED & marked cancelled; job1 triggers the
 * existing cancel path; four-slot audit; epoch cache invalidation.
 */
export async function runSecT07(options = {}) {
  const sandbox = tempRoot("sf-sec-t07-");
  const harness = createHarness();
  const modules = await loadModules(options.repoRoot);
  const storages = [];
  try {
    await harness.test("B9 setup: 3 jobs queued for one remote seat; job1 claimed running", async () => {
      const rig = makeAvatarRig(modules, sandbox, "b9-setup");
      storages.push(rig.storage);
      const ids = [];
      for (let i = 1; i <= 3; i++) {
        const d = await rig.service.dispatch(rig.caller(), { objective: `SEC-T07 B9 job ${i}` });
        if (!d.ok) throw new Error(`${d.code}: ${d.message}`);
        ids.push(d.data.jobId);
      }
      assertEqual(ids.length, 3, "3 jobs dispatched");
      const sent = rig.service.markJobSent(ids[0]);
      assert(sent.ok, "markJobSent job1");
      const claim1 = rig.service.claimJob(ids[0], { fencingToken: 1, leaseOwner: "sec-t07-worker-1" });
      assert(claim1.ok, "claim job1 must succeed before revocation");
      assertEqual(rig.rawJob(ids[0]).status, "running", "job1 running");
      assert(rig.service.peekPolicyEpochCache() !== null, "policy epoch snapshot cached after dispatch");
    });

    await harness.test("B9: revokePolicy bumps policy_epoch, writes 3-kind persistent commands, marks rows revocation_pending", async () => {
      const rig = makeAvatarRig(modules, sandbox, "b9-revoke");
      storages.push(rig.storage);
      const ids = [];
      for (let i = 1; i <= 3; i++) {
        const d = await rig.service.dispatch(rig.caller(), { objective: `SEC-T07 revoke job ${i}` });
        if (!d.ok) throw new Error(d.message);
        ids.push(d.data.jobId);
      }
      assert(rig.service.markJobSent(ids[0]).ok, "mark sent job1");
      assert(rig.service.claimJob(ids[0], { fencingToken: 1, leaseOwner: "sec-t07-worker-1" }).ok, "claim job1");
      const epochBefore = Number(row(rig.storage, "SELECT value FROM sf_meta WHERE key = 'policy_epoch'").value);
      const revoked = rig.storage.revokePolicy(rig.policy.policyId, "SEC-T07 B9 revoke");
      assert(revoked !== null, "revokePolicy returns policy");
      const epochAfter = Number(row(rig.storage, "SELECT value FROM sf_meta WHERE key = 'policy_epoch'").value);
      assert(epochAfter === epochBefore + 1, `policy_epoch must bump by 1 (${epochBefore} -> ${epochAfter})`);
      const cmds = rig.storage.m5.listPolicyRevocationCommands({ policyId: rig.policy.policyId });
      const kinds = new Set(cmds.map((c) => c.commandKind));
      for (const k of ["clear_policy_cache", "cancel_remote_worker", "recheck_claim"]) assert(kinds.has(k), `missing revocation command kind ${k}`);
      assert(cmds.every((c) => c.policyEpoch === epochAfter), "all commands carry the new epoch");
      const j1 = rig.rawJob(ids[0]);
      assertEqual(Number(j1.revocation_pending), 1, "job1 revocation_pending=1");
      assertEqual(Number(j1.cancel_requested), 1, "running job1 got cancel_requested=1");
      const out1 = row(rig.storage, "SELECT state FROM sf_avatar_outbox WHERE topic='job_dispatch' AND ref_id=?", ids[0]);
      assertEqual(String(out1.state), "cancelling", "job1 outbox state cancelling");
      assertEqual(Number(rig.rawJob(ids[1]).revocation_pending), 1, "job2 revocation_pending=1");
      assertEqual(Number(rig.rawJob(ids[2]).revocation_pending), 1, "job3 revocation_pending=1");
    });

    await harness.test("B9: job2/job3 claimJob rejected GRANT_REVOKED and marked cancelled without new execution; four-slot audit", async () => {
      const rig = makeAvatarRig(modules, sandbox, "b9-claim");
      storages.push(rig.storage);
      const ids = [];
      for (let i = 1; i <= 3; i++) {
        const d = await rig.service.dispatch(rig.caller(), { objective: `SEC-T07 claim job ${i}` });
        if (!d.ok) throw new Error(d.message);
        ids.push(d.data.jobId);
      }
      assert(rig.service.markJobSent(ids[0]).ok, "mark sent job1");
      const c1 = rig.service.claimJob(ids[0], { fencingToken: 1, leaseOwner: "sec-t07-worker-1" });
      assert(c1.ok, "claim job1");
      const job1Epoch = Number(c1.data.endpoint.fencingEpoch);
      rig.storage.revokePolicy(rig.policy.policyId, "SEC-T07 claim revoke");
      // After revocation the running job triggers the existing cancel path.
      const j1 = rig.rawJob(ids[0]);
      assertEqual(Number(j1.cancel_requested), 1, "job1 cancel_requested after revoke");
      // Complete job1 via worker final (cancelled), so nothing else holds the endpoint.
      const fin = rig.service.recordWorkerFinal(ids[0], { fencingToken: 1, fencingEpoch: job1Epoch, status: "cancelled", errorCode: "GRANT_REVOKED" });
      assert(fin.ok, `recordWorkerFinal job1 cancelled: ${fin.ok ? "" : fin.code + " " + fin.message}`);
      for (const [idx, id] of [[1, ids[1]], [2, ids[2]]]) {
        const sent = rig.service.markJobSent(id);
        assert(sent.ok, `markJobSent job${idx + 1}: ${sent.ok ? "" : sent.message}`);
        const res = rig.service.claimJob(id, { fencingToken: 2, leaseOwner: `sec-t07-worker-${idx + 1}` });
        assertEqual(res.ok, false, `job${idx + 1} claim must be rejected after revocation`);
        assertEqual(res.code, "GRANT_REVOKED", `job${idx + 1} claim code`);
        const jr = rig.rawJob(id);
        assertEqual(jr.status, "cancelled", `job${idx + 1} marked cancelled`);
        assertEqual(jr.error_code, "GRANT_REVOKED", `job${idx + 1} error_code`);
        assertEqual(Number(jr.attempts), 0, `job${idx + 1} attempts must stay 0 (no new execution)`);
        const audit = rig.storage.controlDb.prepare(
          "SELECT * FROM sf_audit WHERE action = 'avatar.worker.claim' AND target_id = ? AND decision = 'deny' ORDER BY rowid DESC LIMIT 1",
        ).get(id);
        assert(Boolean(audit), `job${idx + 1} deny audit exists`);
        assert(audit.actor_kind && audit.actor_id, `job${idx + 1} audit actor field`);
        assert(audit.on_behalf_of, `job${idx + 1} audit on_behalf_of filled`);
        assertEqual(audit.recorded_by, "host:avatar-policy-guard", `job${idx + 1} audit recorded_by`);
        assert(String(audit.delegation_ref).startsWith("policy_epoch:"), `job${idx + 1} audit delegation_ref`);
      }
    });

    await harness.test("B9: policy_epoch cache invalidation — stale snapshot (same epoch) would allow, bumped epoch re-reads and denies", async () => {
      const rig = makeAvatarRig(modules, sandbox, "b9-cache");
      storages.push(rig.storage);
      const d = await rig.service.dispatch(rig.caller(), { objective: "SEC-T07 cache job" });
      assert(d.ok, "dispatch");
      const before = rig.service.peekPolicyEpochCache();
      assert(before !== null, "snapshot cached after dispatch");
      const epochBefore = before.epoch;
      rig.storage.revokePolicy(rig.policy.policyId, "SEC-T07 cache revoke");
      const after = rig.service.peekPolicyEpochCache();
      assertEqual(after.epoch, epochBefore, "cache still shows old epoch until next evaluation");
      const claim = rig.service.claimJob(d.data.jobId, { fencingToken: 1, leaseOwner: "sec-t07-worker-c" });
      assertEqual(claim.ok, false, "stale cache claim must be denied after epoch mismatch");
      assertEqual(claim.code, "GRANT_REVOKED", "claim code after epoch re-read");
      const after2 = rig.service.peekPolicyEpochCache();
      assert(after2.epoch > epochBefore, "cache epoch refreshed to DB epoch after mismatch");
    });

    await harness.test("B9: AvatarRuntimeRunner tick sees cancel_requested on running job and emits relay.requestCancel", async () => {
      const rig = makeAvatarRig(modules, sandbox, "b9-runner");
      storages.push(rig.storage);
      const { AvatarRuntimeRunner } = await import(pathToFileURL(path.join(options.repoRoot ?? REPO_ROOT, "src/app/avatar-runtime-runner.ts")).href);
      const ids = [];
      for (let i = 1; i <= 2; i++) {
        const d = await rig.service.dispatch(rig.caller(), { objective: `SEC-T07 runner job ${i}` });
        if (!d.ok) throw new Error(d.message);
        ids.push(d.data.jobId);
      }
      assert(rig.service.markJobSent(ids[0]).ok, "mark sent");
      assert(rig.service.claimJob(ids[0], { fencingToken: 1, leaseOwner: "sec-t07-worker-r" }).ok, "claim");
      rig.storage.revokePolicy(rig.policy.policyId, "SEC-T07 runner revoke");
      let cancelCalls = 0;
      const relay = {
        async requestCancel() { cancelCalls += 1; return { ok: true }; },
        async pollJob() { return { ok: true, action: "waiting" }; },
        async pollBridgeOnce() { return { ingested: 0, acked: 0, endpointsPolled: 0, errors: 0 }; },
        async deliverJob() { return { ok: true }; },
      };
      rig.service.setRelay(relay);
      const runner = new AvatarRuntimeRunner({ service: rig.service, relay });
      const tick = await runner.tickOnce();
      assertEqual(tick.cancelSignals, 1, "runner tick must emit one cancel signal for the revoked running job");
      assertEqual(cancelCalls, 1, "relay.requestCancel called once");
    });
  } catch (err) {
    harness.tests.push({ name: "harness: unexpected error", ok: false, ms: 0, error: String(err?.stack ?? err).slice(0, 1500) });
  } finally {
    for (const s of storages) { try { s.close(); } catch { /* ignore */ } }
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
  const failures = harness.tests.filter((t) => !t.ok).map((t) => ({ name: t.name, error: t.error }));
  return {
    caseId: "SEC-T07",
    status: failures.length === 0 && harness.tests.length > 0 ? "pass" : "fail",
    details: { total: harness.tests.length, passed: harness.tests.length - failures.length, failed: failures.length, tests: harness.tests },
    failures,
  };
}

export async function runRevocationSuite(options = {}) {
  const secT06 = await runSecT06(options);
  const secT07 = await runSecT07(options);
  return [secT06, secT07];
}

// ── Mutation self-proof (--self-test) ────────────────────────────────────────────────────────

function copyTreeForMutation(sandbox, name, replacements) {
  const dest = path.join(sandbox, `mut-${name}`);
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "src"), path.join(dest, "src"), { recursive: true });
  if (fs.existsSync(path.join(REPO_ROOT, DRAFT_REL))) {
    fs.mkdirSync(path.join(dest, "migration-handoff", "wp3-egress"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, DRAFT_REL), path.join(dest, DRAFT_REL));
  }
  for (const r of replacements) {
    const file = path.join(dest, r.file);
    let source = fs.readFileSync(file, "utf8");
    assert(source.includes(r.from), `mutation ${name}: snippet not found in ${r.file}: ${r.from.slice(0, 90)}`);
    source = source.replaceAll(r.from, r.to);
    fs.writeFileSync(file, source, "utf8");
  }
  return dest;
}

export async function runSelfTest(options = {}) {
  const sandbox = tempRoot("sf-sec-t07-selftest-");
  const report = { code: "SEC-T06-T07-SELFTEST", ok: false, baseline: null, mutations: [], error: null };
  try {
    const baseline = await runRevocationSuite({ workRoot: sandbox });
    report.baseline = { ok: baseline.every((r) => r.status === "pass"), results: baseline.map((r) => ({ caseId: r.caseId, status: r.status, total: r.details.total, passed: r.details.passed })) };
    const baselineOk = report.baseline.ok;

    const notes = [];

    // Mutation 1: drop `consumed_at IS NULL` from the consume UPDATE -> second send succeeds.
    {
      const root = copyTreeForMutation(sandbox, "no-consumed-null", [{
        file: "src/storage/m5-executors-policy-store.ts",
        from: "             AND consumed_at IS NULL\n             AND bound_action_digest = ?",
        to: "             AND bound_action_digest = ?",
      }]);
      const r = await runSecT06({ repoRoot: root });
      report.mutations.push({ name: "sql-consumed-at-is-null-removed", red: r.status === "fail", detail: r.failures?.[0]?.name ?? "", expected: "second send succeeds -> SEC-T06 red" });
      notes.push(`m1 ${r.status}`);
    }

    // Mutation 2: drop `bound_action_digest = ?` comparison -> digest tamper passes.
    {
      const root = copyTreeForMutation(sandbox, "no-digest-match", [{
        file: "src/storage/m5-executors-policy-store.ts",
        from: "             AND consumed_at IS NULL\n             AND bound_action_digest = ?\n             AND (expires_at IS NULL OR expires_at > ?)",
        to: "             AND consumed_at IS NULL\n             AND (bound_action_digest = ? OR 1 = 1)\n             AND (expires_at IS NULL OR expires_at > ?)",
      }]);
      const r = await runSecT06({ repoRoot: root });
      report.mutations.push({ name: "sql-bound-digest-check-removed", red: r.status === "fail", detail: r.failures?.[0]?.name ?? "", expected: "digest tamper succeeds -> SEC-T06 red" });
      notes.push(`m2 ${r.status}`);
    }

    // Mutation 3: disable the claimJob revocation recheck -> job2/job3 get claimed.
    {
      const root = copyTreeForMutation(sandbox, "no-claim-recheck", [{
        file: "src/app/avatar-service.ts",
        from: "          if (!claimPolicy.allowed) {",
        to: "          if (false && !claimPolicy.allowed) {",
      }]);
      const r = await runSecT07({ repoRoot: root });
      report.mutations.push({ name: "claimjob-revocation-recheck-removed", red: r.status === "fail", detail: r.failures?.[0]?.name ?? "", expected: "job2/job3 claimed -> SEC-T07 red" });
      notes.push(`m3 ${r.status}`);
    }

    // Mutation 4: revoke does not persist the epoch bump (cache stays valid) -> stale cache allows.
    {
      const root = copyTreeForMutation(sandbox, "no-epoch-bump", [{
        file: "src/storage/m5-executors-policy-store.ts",
        from: "      const epoch = this.bumpPolicyEpochTx(now);\n      if (revoked) this.propagatePolicyRevocationTx(revoked, epoch, now);",
        to: "      const epoch = this.getPolicyEpoch();\n      if (revoked) this.propagatePolicyRevocationTx(revoked, epoch, now);",
      }]);
      const r = await runSecT07({ repoRoot: root });
      report.mutations.push({ name: "revocation-epoch-bump-removed", red: r.status === "fail", detail: r.failures?.[0]?.name ?? "", expected: "stale policy cache allows claim -> SEC-T07 red" });
      notes.push(`m4 ${r.status}`);
    }

    report.ok = baselineOk && report.mutations.length >= 3 && report.mutations.every((m) => m.red === true);
    report.notes = notes;
    return report;
  } catch (err) {
    report.error = String(err?.stack ?? err).slice(0, 1500);
    return report;
  } finally {
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch { /* ignore */ }
  }
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────
function canonicalScriptPath(target) {
  try { return fs.realpathSync.native(target).toLowerCase(); } catch { return path.resolve(target).toLowerCase(); }
}
const isCli = (() => {
  if (!process.argv[1]) return false;
  try { return canonicalScriptPath(fileURLToPath(import.meta.url)) === canonicalScriptPath(process.argv[1]); } catch { return false; }
})();
if (isCli) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    const r = await runSelfTest();
    console.log(JSON.stringify(r));
    process.exitCode = r.ok ? 0 : 1;
  } else {
    const results = await runRevocationSuite();
    const ok = results.every((r) => r.status === "pass");
    if (args.includes("--json")) {
      console.log(JSON.stringify({ ok, results }));
    } else {
      for (const r of results) console.log(`${r.caseId} ${r.status.toUpperCase()} (${r.details.passed}/${r.details.total})`);
      if (!ok) for (const r of results) for (const f of r.failures ?? []) console.log(`FAIL ${r.caseId} ${f.name}: ${String(f.error).split("\n")[0]}`);
      console.log(JSON.stringify({ ok, results }));
    }
    process.exitCode = ok ? 0 : 1;
  }
}
