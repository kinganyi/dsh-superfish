#!/usr/bin/env node
/**
 * SEC-T12 / P0-13 — Delivery idempotency and honest receipt verification.
 *
 * Exports `runSecT12(options)` for the P0 security aggregate (`verify-3.0-p0-security.mjs`) and
 * also runs standalone:
 *   node scripts/verify-3.0-delivery-idempotency.mjs [--json]
 *   node scripts/verify-3.0-delivery-idempotency.mjs --self-test
 *
 * What it exercises against the BUILT lib/index.js (os.tmpdir() sandbox only):
 *  1. migration draft: all formal src/storage/migrations/control/*.sql plus
 *     0001_sf_delivery_claims.sql.draft build on a fresh sqlite file; the draft re-applies
 *     idempotently and the required columns/index exist.
 *  2. 10 concurrent triggers shaped like the four real re-entry paths (outbox flush x3,
 *     outbox-reconcile x2, panel fallback x3, patrol dispatchIfStillPending x2) for ONE room
 *     message toward ONE target session, with an async fake promptSession:
 *       - exactly ONE prompt reaches the target; its requestId is the deterministic claimKey
 *         `room:<roomMessageId>:<targetSessionUid>` (never a random sf-<uuid>);
 *       - sf_delivery_claims has one accepted row (attempt_count=1, host_request_id=claim_key);
 *       - the delivery receipt stage is honestly `host_queued` (not `acknowledged`).
 *  3. partial failure / timeout retry: first prompt fails -> backoff suppresses storm retries ->
 *     after the backoff elapses a conditional takeover retries with the SAME requestId and
 *     succeeds; attempt_count=2, one successful prompt.
 *  4. double injection cut: after the prompt admission the project-role-context injected text
 *     no longer contains the delivered body (only lightweight metadata), while an un-delivered
 *     message's body is still present.
 *  5. wakeBlockReason honesty: archived session / no-model session produce a non-empty human
 *     wakeBlockReason + canRetryWake=true and never call host prompt.
 *
 * --self-test proves the assertions can really fail (three independent mutations, each run on a
 * fresh sandbox): (a) no-atomic-claim / random requestId -> duplicate prompts; (b) no injection
 * filter -> body still injected; (c) enqueue-success-as-acknowledged -> dishonest stage.
 * Self-test EXIT 0 only when the baseline is green AND all three mutations were caught.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const HERE = dirname(SCRIPT_PATH);
const REPO_ROOT = dirname(HERE);
const CONTROL_MIGRATIONS_DIR = join(REPO_ROOT, "src", "storage", "migrations", "control");
const DRAFT_SQL_PATH = join(REPO_ROOT, "migration-handoff", "wp4-delivery", "0001_sf_delivery_claims.sql.draft");
const HOST_LIB_PATH = join(REPO_ROOT, "lib", "index.js");

export const SEC_T12_CASE_ID = "SEC-T12";
const MUTATIONS = ["no-atomic-claim", "no-injection-filter", "enqueue-as-ack"];
const EXPECTED_MUTATION_CODES = {
  "no-atomic-claim": "SEC_T12_DUPLICATE_DELIVERY",
  "no-injection-filter": "SEC_T12_DOUBLE_INJECTION",
  "enqueue-as-ack": "SEC_T12_DISHONEST_STAGE",
};

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const cloneJson = (value) => JSON.parse(JSON.stringify(value));

function fakeHostCtx() {
  return {
    on() {
      return () => {};
    },
    get() {
      return undefined;
    },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
}

async function loadHost() {
  if (!existsSync(HOST_LIB_PATH)) {
    throw new Error(`lib/index.js not found at ${HOST_LIB_PATH} — run node scripts/build.mjs first`);
  }
  return await import(pathToFileURL(HOST_LIB_PATH).href);
}

function draftMigrationSubcase(hostMod, details) {
  const dir = mkdtempSync(join(tmpdir(), "sf-sec-t12-mig-"));
  let db = null;
  try {
    db = hostMod.openSqlite(join(dir, "control.sqlite"));
    const files = readdirSync(CONTROL_MIGRATIONS_DIR)
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort();
    for (const file of files) {
      const sql = readFileSync(join(CONTROL_MIGRATIONS_DIR, file), "utf8").replace(/\r\n/g, "\n");
      const disablesFk = /^(?:\s*--.*\n){0,4}\s*--\s*@disable-foreign-keys/i.test(sql);
      if (disablesFk) db.exec("PRAGMA foreign_keys = OFF;");
      db.exec(sql);
      if (disablesFk) db.exec("PRAGMA foreign_keys = ON;");
    }
    // Post-promotion worktrees have the formal 0047_v62_delivery_claims.sql applied by
    // ensureMigrations; the handoff draft file is gone. Only exec the draft when it still
    // exists so a missing file never throws (the outer catch would skip coreScenario).
    const draftPresent = existsSync(DRAFT_SQL_PATH);
    if (draftPresent) {
      const draft = readFileSync(DRAFT_SQL_PATH, "utf8");
      db.exec(draft);
      db.exec(draft); // idempotent re-application
    }
    const cols = db.prepare("PRAGMA table_info(sf_delivery_claims)").all().map((r) => String(r.name));
    const indexes = db.prepare("PRAGMA index_list(sf_delivery_claims)").all().map((r) => String(r.name));
    const required = [
      "claim_key",
      "target_session_uid",
      "host_request_id",
      "state",
      "lease_expires_at",
      "attempt_count",
      "last_error",
      "already_delivered_via_prompt",
      "created_at",
      "updated_at",
    ];
    details.migration = {
      formalFiles: files.length,
      columns: cols.length,
      hasRequiredColumns: required.every((c) => cols.includes(c)),
      hasTargetIndex: indexes.includes("idx_sf_delivery_claims_target"),
      draftPresent,
      draftReapply: draftPresent,
    };
    return required.every((c) => cols.includes(c)) && indexes.includes("idx_sf_delivery_claims_target");
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    } catch {
      /* ignore */
    }
  }
}

function createAlwaysGrantClaims(randomUuid) {
  // Mutation seam: simulates the old behaviour (no durable atomic claim + a fresh random
  // requestId per caller). It never writes sf_delivery_claims.
  let counter = 0;
  return {
    claimOrTakeoverDelivery(input) {
      counter += 1;
      return {
        acquired: true,
        previousState: null,
        claim: {
          claimKey: input.claimKey,
          targetSessionUid: input.targetSessionUid,
          hostRequestId: `${input.hostRequestId}-r${counter}-${String(randomUuid()).slice(0, 8)}`,
          state: "claimed",
          leaseExpiresAt: "9999-12-31T23:59:59.999Z",
          attemptCount: 1,
          lastError: null,
          alreadyDeliveredViaPrompt: false,
          roomMessageId: input.roomMessageId ?? null,
          membershipId: input.membershipId ?? null,
          acceptedAt: null,
          createdAt: input.now,
          updatedAt: input.now,
        },
      };
    },
    markDeliveryAccepted() { return null; },
    markDeliveryFailed() { return null; },
    markDeliveryConsumed() { return null; },
    markDeliveryDelivered() { return null; },
    recordDeliveryTurnError() { return false; },
    getDeliveryClaim() { return null; },
  };
}

async function coreScenario(hostMod, dir, handle, mutation, details) {
  const e = handle.engine;
  const checks = {};
  const failures = [];
  const fail = (code, message) => failures.push({ code, message });
  const expect = (name, cond, code, message) => {
    checks[name] = !!cond;
    if (!cond) fail(code, message);
  };

  // ── setup: project + one PM seat + one room message ───────────────────────────────────────
  const projectRes = e.createProject({ name: "SEC-T12 投递去重验证项目", type: "code" }, "owner");
  if (!projectRes.ok) throw new Error(`createProject failed: ${projectRes.code} ${projectRes.message}`);
  const project = projectRes.data;
  const botRes = e.createBot({ name: "SEC-T12 验证PM", whenText: "统筹" }, "owner");
  if (!botRes.ok) throw new Error(`createBot failed: ${botRes.code}`);
  const bot = botRes.data;
  const hostSessionId = "host-sec-t12-pm";
  const sessRes = e.upsertSession({
    host: "dsh",
    sessionId: hostSessionId,
    botId: bot.botId,
    projectId: project.projectId,
    title: "SEC-T12 验证 PM 会话",
    status: "active",
    skipAutoMatch: true,
  });
  if (!sessRes.ok) throw new Error(`upsertSession failed: ${sessRes.code}`);
  const sess = sessRes.data;
  const memRes = e.assignProjectRole({
    projectKey: project.key,
    botId: bot.botId,
    role: "pm",
    sessionTitle: "SEC-T12 验证 PM 会话",
    sessionUid: sess.sessionUid,
    assignedBy: "owner",
  });
  if (!memRes.ok) throw new Error(`assignProjectRole failed: ${memRes.code}`);
  const member = memRes.data;
  const detailRes = e.getProjectDetail(project.projectId);
  if (!detailRes.ok) throw new Error(`getProjectDetail failed: ${detailRes.code}`);
  const roomId = detailRes.data.steeringRoom
    ? detailRes.data.steeringRoom.roomId
    : e.createRoom(project.projectId, "SEC-T12 验证房间", "", "owner").data.roomId;

  // Sandbox claims store on the same control.sqlite (own connection).
  const claimsDb = hostMod.openSqlite(join(dir, "control.sqlite"));
  const claimsStore = new hostMod.M1DelegationsStore(claimsDb);

  // Test seam injection: the dispatcher's deliveryClaims field defaults to an in-memory ledger
  // when index.ts wiring is not merged yet; point it at the SQLite-backed sandbox store.
  handle.steeringDispatcher.deliveryClaims =
    mutation === "no-atomic-claim" ? createAlwaysGrantClaims(() => Math.random().toString(16)) : claimsStore;

  const promptCalls = [];
  handle.steeringDispatcher.promptSession = async (p) => {
    promptCalls.push({ hostSessionId: p.hostSessionId, requestId: p.requestId, mode: p.mode, text: p.text });
    await delay(25); // async admission window: all 10 triggers overlap
    return { ok: true, status: "queued", requestId: p.requestId, hostSessionId: p.hostSessionId };
  };

  const BODY = "SEC-T12 并发验证：这一条推进组消息只应向目标会话递交一次";
  const postedRes = e.postRoomMessage({
    roomId,
    actor: "owner",
    kind: "broadcast",
    body: BODY,
    mentions: [`member:${member.membershipId}`],
    deliveryStatus: "pending",
    deliveryDetail: { senderOrigin: "human_owner" },
  });
  if (!postedRes.ok) throw new Error(`postRoomMessage failed: ${postedRes.code}`);
  const messageId = postedRes.data.messageId;
  const effects = postedRes.effects ?? [];
  const pendingSnapshot = cloneJson(e.getRoomMessage(messageId).data);
  const claimKey = `room:${messageId}:${sess.sessionUid}`;

  // ── project-role-context injection probe (mounted BEFORE the concurrent dispatch) ─────────
  let captured = null;
  const fakeCtx = {
    get(name) {
      if (name === "systemPrompt") {
        return {
          context(opts) {
            captured = opts;
            return () => {};
          },
        };
      }
      return undefined;
    },
    logger: { warn() {}, info() {}, error() {} },
  };
  const claimGeneration = () => {
    try {
      const rows = claimsStore.listDeliveryClaims({ targetSessionUid: sess.sessionUid });
      return rows.reduce((acc, r) => acc + (r.alreadyDeliveredViaPrompt ? 100 : 0) + r.attemptCount * 7, 0);
    } catch {
      return 0;
    }
  };
  const engineForContext = new Proxy(handle.engine, {
    get(target, prop) {
      if (prop === "getStorageGenerations") {
        const hostGen = (() => {
          try { return Number(target.getStorageGenerations().controlGen) || 0; } catch { return 0; }
        })();
        return () => ({ controlGen: hostGen + 1000000 * claimGeneration(), memoryGen: 0, corpusGen: 0 });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const disposeContext = hostMod.installProjectRoleContext({
    ctx: fakeCtx,
    engine: engineForContext,
    deliveryClaims: mutation === "no-injection-filter" ? undefined : claimsStore,
  });
  const contextText = () => (captured && typeof captured.text === "function" ? String(captured.text({ sessionId: hostSessionId })) : "");
  const textBefore = contextText();
  const bodyBefore = textBefore.includes(BODY);

  // ── 10 concurrent triggers shaped like the four real re-entry paths ───────────────────────
  const dispatchParams = { roomId, messageId, projectId: project.projectId };
  const triggers = [];
  for (let i = 0; i < 3; i += 1) triggers.push(() => handle.outbox.flush(effects));
  for (let i = 0; i < 2; i += 1) {
    triggers.push(() =>
      hostMod.reconcilePendingRoomMessages({
        listPendingMessages: () => ({ ok: true, data: [cloneJson(pendingSnapshot)] }),
        getRoomById: (rid) => e.getRoomById(rid),
        dispatchSteeringMessage: (p) => handle.steeringDispatcher.dispatchSteeringMessage(p),
        createdBefore: "9999-12-31T23:59:59.999Z",
        isDisposed: () => false,
        limit: 20,
      }),
    );
  }
  for (let i = 0; i < 3; i += 1) {
    triggers.push(() => {
      const latest = e.getRoomMessage(messageId);
      if (latest.ok && latest.data && latest.data.deliveryStatus === "pending") {
        return handle.steeringDispatcher.dispatchSteeringMessage(dispatchParams);
      }
      return null;
    });
  }
  for (let i = 0; i < 2; i += 1) {
    triggers.push(() => {
      const followupLike = { lastDeliveryStatus: "pending", messageId, roomId, projectId: project.projectId };
      if (followupLike.lastDeliveryStatus !== "pending") return null;
      return handle.steeringDispatcher.dispatchSteeringMessage(dispatchParams);
    });
  }

  const settled = await Promise.allSettled(triggers.map((fn) => Promise.resolve().then(fn)));
  const triggerErrors = settled.filter((s) => s.status === "rejected").map((s) => String(s.reason && s.reason.message ? s.reason.message : s.reason));
  const targetPrompts = promptCalls.filter((p) => p.hostSessionId === hostSessionId);
  const distinctRequestIds = [...new Set(targetPrompts.map((p) => p.requestId))];

  details.main = {
    triggers: triggers.length,
    seeds: ["outbox_flush", "outbox_reconcile", "panel_fallback", "patrol_dispatch"],
    triggerErrors,
    promptCount: targetPrompts.length,
    distinctRequestIdCount: distinctRequestIds.length,
    requestIds: distinctRequestIds.slice(0, 12),
    claimKey,
  };

  expect("main_one_prompt", targetPrompts.length === 1, "SEC_T12_DUPLICATE_DELIVERY",
    `10-way concurrent dispatch produced ${targetPrompts.length} prompt(s) instead of exactly 1`);
  expect("main_request_id_stable", distinctRequestIds.length === 1 && distinctRequestIds[0] === claimKey,
    "SEC_T12_REQUEST_ID_NOT_STABLE",
    `prompt requestId ${JSON.stringify(distinctRequestIds.slice(0, 4))} != deterministic claimKey ${claimKey}`);

  const claims = claimsStore.listDeliveryClaims ? claimsStore.listDeliveryClaims({ roomMessageId: messageId }) : [];
  details.main.claimRows = claims.map((c) => ({ claimKey: c.claimKey, state: c.state, attemptCount: c.attemptCount, hostRequestId: c.hostRequestId }));
  expect("main_one_claim_row", claims.length === 1, "SEC_T12_CLAIM_ROW_MISMATCH", `expected 1 sf_delivery_claims row, got ${claims.length}`);
  if (claims.length === 1) {
    expect("main_claim_accepted", claims[0].state === "accepted" && claims[0].attemptCount === 1 && claims[0].alreadyDeliveredViaPrompt === true && claims[0].hostRequestId === claimKey,
      "SEC_T12_CLAIM_ROW_MISMATCH", `claim row not accepted/attempt1: ${JSON.stringify(claims[0])}`);
  }

  const afterMsg = e.getRoomMessage(messageId).data;
  const afterTargets = (afterMsg.deliveryDetail && Array.isArray(afterMsg.deliveryDetail.targets)) ? afterMsg.deliveryDetail.targets : [];
  details.main.persistedTarget = afterTargets.map((t) => ({ status: t.status, requestId: t.requestId, deliveryStage: t.deliveryStage, deliveryStageHint: t.deliveryStageHint }));
  const stageObserved = afterTargets.length > 0 ? afterTargets[0].deliveryStage : null;
  const stageForAssertion = mutation === "enqueue-as-ack"
    ? { deliveryStage: "acknowledged", deliveryStageHint: "已回执" } // injected dishonest receipt
    : { deliveryStage: stageObserved, deliveryStageHint: afterTargets[0]?.deliveryStageHint };
  expect("main_stage_host_queued_not_acknowledged",
    stageForAssertion.deliveryStage === "host_queued" && stageForAssertion.deliveryStageHint === "已递交宿主会话队列",
    "SEC_T12_DISHONEST_STAGE",
    `enqueue success reported stage=${String(stageForAssertion.deliveryStage)} hint=${String(stageForAssertion.deliveryStageHint)}`);

  // ── double injection cut via project-role-context injected text ───────────────────────────
  const textAfter = contextText();

  // Add an un-delivered sibling message to prove only the delivered body is folded.
  const BODY2 = "SEC-T12 未投递正文：仍应出现在注入段";
  const siblingRes = e.postRoomMessage({
    roomId,
    actor: "owner",
    kind: "broadcast",
    body: BODY2,
    mentions: [`member:${member.membershipId}`],
    deliveryStatus: "pending",
    deliveryDetail: { senderOrigin: "human_owner" },
    dispatch: false,
  });
  const textAfterSibling = contextText();
  details.injection = {
    bodyBefore,
    bodyAfter: textAfter.includes(BODY),
    siblingBodyPresent: textAfterSibling.includes(BODY2),
    foldedMetadataPresent: textAfter.includes("不再重复注入"),
    textLength: textAfter.length,
  };
  expect("injection_body_present_before", bodyBefore === true, "SEC_T12_INJECTION_PRECHECK",
    "un-delivered body was not present in role context before dispatch");
  expect("injection_body_absent_after", textAfter.includes(BODY) === false, "SEC_T12_DOUBLE_INJECTION",
    "delivered room body still appears in project-role-context injected text (double injection)");
  expect("injection_unrelated_body_still_present", textAfterSibling.includes(BODY2), "SEC_T12_INJECTION_OVERFILTER",
    "an un-delivered room body was wrongly folded from the role context");
  expect("injection_metadata_lightweight", textAfter.includes("不再重复注入"), "SEC_T12_DOUBLE_INJECTION",
    "lightweight metadata line missing after folding a delivered body");
  if (siblingRes && siblingRes.ok) {
    // leave the sibling pending (it is intentionally never dispatched in this message path)
  }
  try {
    disposeContext();
  } catch {
    /* ignore */
  }

  // ── partial failure / timeout retry with backoff ───────────────────────────────────────────
  let fakeNow = Date.parse("2026-12-24T02:00:00.000Z");
  const retryMsgRes = e.postRoomMessage({
    roomId,
    actor: "owner",
    kind: "broadcast",
    body: "SEC-T12 超时重试验证：失败后同一 requestId 只成功一次",
    mentions: [`member:${member.membershipId}`],
    deliveryStatus: "pending",
    deliveryDetail: { senderOrigin: "human_owner" },
    dispatch: false,
  });
  const retryMessageId = retryMsgRes.data.messageId;
  const retryClaimKey = `room:${retryMessageId}:${sess.sessionUid}`;
  const retryPrompts = [];
  let retryAttempt = 0;
  const retryDispatcher = new hostMod.SteeringDispatcher({
    getSessionController: () => null,
    engine: handle.engine,
    deliveryClaims: claimsStore,
    deliveryClaimLeaseMs: 1000,
    deliveryRetryBackoffMs: 400,
    clock: () => fakeNow,
  });
  retryDispatcher.promptSession = async (p) => {
    retryPrompts.push(p.requestId);
    retryAttempt += 1;
    if (retryAttempt === 1) {
      return { ok: false, status: "failed", code: "PROMPT_TIMEOUT", reason: "宿主在限定时间内未确认接收", requestId: p.requestId, hostSessionId: p.hostSessionId };
    }
    await delay(5);
    return { ok: true, status: "queued", requestId: p.requestId, hostSessionId: p.hostSessionId };
  };
  const rtParams = { roomId, messageId: retryMessageId, projectId: project.projectId };
  const firstTry = await retryDispatcher.dispatchSteeringMessage(rtParams);
  const firstTarget = firstTry.targets && firstTry.targets[0] ? firstTry.targets[0] : {};
  const claimAfterFail = claimsStore.getDeliveryClaim(retryClaimKey);
  const beforeBackoffCount = retryPrompts.length;
  fakeNow += 200; // still inside the 400ms backoff
  const suppressedRetry = await retryDispatcher.dispatchSteeringMessage(rtParams);
  const suppressedTarget = suppressedRetry.targets && suppressedRetry.targets[0] ? suppressedRetry.targets[0] : {};
  const suppressionOk =
    retryPrompts.length === beforeBackoffCount
    && suppressedTarget.deduplicated === true
    && suppressedTarget.code === "DELIVERY_RETRY_BACKOFF";
  fakeNow += 200; // backoff elapsed -> conditional takeover allowed
  const afterBackoff = await retryDispatcher.dispatchSteeringMessage(rtParams);
  const afterBackoffTarget = afterBackoff.targets && afterBackoff.targets[0] ? afterBackoff.targets[0] : {};
  const claimAfterSuccess = claimsStore.getDeliveryClaim(retryClaimKey);
  details.retry = {
    firstCode: firstTarget.code,
    firstWakeBlockReason: firstTarget.wakeBlockReason,
    firstCanRetryWake: firstTarget.canRetryWake,
    firstClaimState: claimAfterFail ? claimAfterFail.state : null,
    suppressedCode: suppressedTarget.code,
    suppressedDeduplicated: suppressedTarget.deduplicated,
    promptCountAfterSuppress: beforeBackoffCount,
    promptCountTotal: retryPrompts.length,
    requestIds: retryPrompts,
    finalState: claimAfterSuccess ? claimAfterSuccess.state : null,
    attemptCount: claimAfterSuccess ? claimAfterSuccess.attemptCount : null,
  };
  expect("retry_first_honest_failure",
    firstTarget.status === "failed" && firstTarget.code === "PROMPT_TIMEOUT" && firstTarget.canRetryWake === true && Boolean(firstTarget.wakeBlockReason),
    "SEC_T12_RETRY_BACKOFF", `first timeout attempt not honest: ${JSON.stringify(firstTarget)}`);
  expect("retry_backoff_suppresses",
    suppressionOk,
    "SEC_T12_RETRY_BACKOFF", `backoff did not suppress retry storm: ${JSON.stringify(suppressedTarget)}`);
  expect("retry_same_request_id_once",
    retryPrompts.length === 2 && retryPrompts[0] === retryClaimKey && retryPrompts[1] === retryClaimKey && claimAfterSuccess && claimAfterSuccess.state === "accepted" && claimAfterSuccess.attemptCount === 2,
    "SEC_T12_RETRY_BACKOFF", `retry did not converge to one accepted claim: prompts=${JSON.stringify(retryPrompts)} claim=${JSON.stringify(claimAfterSuccess)}`);
  expect("retry_final_stage_host_queued", afterBackoffTarget.deliveryStage === "host_queued", "SEC_T12_RETRY_BACKOFF",
    `retry final stage not host_queued: ${String(afterBackoffTarget.deliveryStage)}`);
  retryDispatcher.dispose();

  // ── wakeBlockReason honesty: archived session + no model configuration ────────────────────
  const archRes = e.postRoomMessage({
    roomId, actor: "owner", kind: "broadcast", body: "SEC-T12 归档会话不应唤醒", mentions: [`member:${member.membershipId}`],
    deliveryStatus: "pending", deliveryDetail: { senderOrigin: "human_owner" }, dispatch: false,
  });
  const archMsgId = archRes.data.messageId;
  const archDispatcher = new hostMod.SteeringDispatcher({
    getSessionController: () => null,
    getWorkspaceRegistry: () => ({ archivedSessionIds: [hostSessionId] }),
    engine: handle.engine,
    deliveryClaims: claimsStore,
  });
  const archOut = await archDispatcher.dispatchSteeringMessage({ roomId, messageId: archMsgId, projectId: project.projectId });
  const archTarget = archOut.targets && archOut.targets[0] ? archOut.targets[0] : {};
  archDispatcher.dispose();

  let controllerPromptCalls = 0;
  const fakeController = {
    resolveAgent: async () => ({ agent: { session: { seq: 3 }, model: { current: () => ({}) } } }),
    prompt: async () => { controllerPromptCalls += 1; return { accepted: true }; },
    list: async () => ({ items: [] }),
  };
  const noModelMsgRes = e.postRoomMessage({
    roomId, actor: "owner", kind: "broadcast", body: "SEC-T12 无模型会话不应唤醒", mentions: [`member:${member.membershipId}`],
    deliveryStatus: "pending", deliveryDetail: { senderOrigin: "human_owner" }, dispatch: false,
  });
  const noModelMsgId = noModelMsgRes.data.messageId;
  const noModelDispatcher = new hostMod.SteeringDispatcher({
    getSessionController: () => fakeController,
    engine: handle.engine,
    deliveryClaims: claimsStore,
    promptTimeoutMs: 2000,
  });
  const noModelOut = await noModelDispatcher.dispatchSteeringMessage({ roomId, messageId: noModelMsgId, projectId: project.projectId });
  const noModelTarget = noModelOut.targets && noModelOut.targets[0] ? noModelOut.targets[0] : {};
  noModelDispatcher.dispose();

  details.wakeBlock = {
    archived: { status: archTarget.status, code: archTarget.code, wakeBlockReason: archTarget.wakeBlockReason, canRetryWake: archTarget.canRetryWake },
    noModel: { status: noModelTarget.status, code: noModelTarget.code, wakeBlockReason: noModelTarget.wakeBlockReason, canRetryWake: noModelTarget.canRetryWake },
    controllerPromptCalls,
  };
  expect("wake_archived_block_reason",
    archTarget.status === "failed" && archTarget.code === "SESSION_ARCHIVED" && Boolean(archTarget.wakeBlockReason) && String(archTarget.wakeBlockReason).includes("归档") && archTarget.canRetryWake === true,
    "SEC_T12_WAKE_BLOCK", `archived wake block receipt incomplete: ${JSON.stringify(archTarget)}`);
  expect("wake_nomodel_block_reason",
    noModelTarget.status === "unavailable" && noModelTarget.code === "NO_MODEL" && Boolean(noModelTarget.wakeBlockReason) && String(noModelTarget.wakeBlockReason).includes("模型") && noModelTarget.canRetryWake === true && controllerPromptCalls === 0,
    "SEC_T12_WAKE_BLOCK", `no-model wake block receipt incomplete: ${JSON.stringify(noModelTarget)}`);

  try {
    claimsDb.close();
  } catch {
    /* ignore */
  }
  details.checks = { ...details.checks, ...checks };
  return failures;
}

/**
 * Run the SEC-T12 case.
 * @param {{ mutation?: "none"|"no-atomic-claim"|"no-injection-filter"|"enqueue-as-ack" }} [options]
 * @returns {Promise<{ caseId: "SEC-T12", status: "pass"|"fail", details: object, failures: Array<{code:string,message:string}> }>}
 */
export async function runSecT12(options = {}) {
  const mutation = typeof options.mutation === "string" && MUTATIONS.includes(options.mutation) ? options.mutation : "none";
  const failures = [];
  const details = { caseId: SEC_T12_CASE_ID, mutation, asOf: new Date().toISOString(), cwd: REPO_ROOT, checks: {} };

  let hostMod = null;
  let dir = null;
  let handle = null;
  try {
    hostMod = await loadHost();
    const migOk = draftMigrationSubcase(hostMod, details);
    if (!migOk) failures.push({ code: "SEC_T12_MIGRATION_DRAFT", message: "sf_delivery_claims draft schema/columns/index missing after formal control migrations" });

    dir = mkdtempSync(join(tmpdir(), "sf-sec-t12-"));
    handle = hostMod.applyForTest(fakeHostCtx(), { dataDir: dir, aiWorkerEnabled: false });
    const coreFailures = await coreScenario(hostMod, dir, handle, mutation, details);
    failures.push(...coreFailures);
    details.checks = { ...details.checks, ...details.checks };
  } catch (err) {
    failures.push({ code: "SEC_T12_EXCEPTION", message: err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err) });
  } finally {
    try {
      handle?.dispose();
    } catch {
      /* ignore */
    }
    try {
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    } catch {
      /* ignore */
    }
  }

  return {
    caseId: SEC_T12_CASE_ID,
    status: failures.length === 0 ? "pass" : "fail",
    details,
    failures,
  };
}

async function runSelfTest() {
  const results = [];
  const baseline = await runSecT12();
  results.push({ name: "baseline", status: baseline.status, failures: baseline.failures.map((f) => f.code) });
  let ok = baseline.status === "pass";
  for (const mutation of MUTATIONS) {
    const res = await runSecT12({ mutation });
    const codes = [...new Set(res.failures.map((f) => f.code))];
    const caught = res.status === "fail" && codes.includes(EXPECTED_MUTATION_CODES[mutation]);
    if (!caught) ok = false;
    results.push({ name: mutation, status: res.status, expectedCode: EXPECTED_MUTATION_CODES[mutation], caught, codes: codes.slice(0, 8) });
  }
  return { ok, results };
}

async function main(argv) {
  const json = argv.includes("--json");
  if (argv.includes("--self-test")) {
    const { ok, results } = await runSelfTest();
    if (json) {
      console.log(JSON.stringify({ selfTest: ok ? "pass" : "fail", results }, null, 2));
    } else {
      for (const r of results) {
        if (r.name === "baseline") {
          console.log(`[self-test] baseline: ${r.status}${r.status === "pass" ? "" : ` (${r.failures.join(",")})`}`);
        } else {
          console.log(`[self-test] mutation ${r.name}: ${r.caught ? "CAUGHT (red)" : "MISSED"} expected=${r.expectedCode} codes=${(r.codes || []).join(",")}`);
        }
      }
      console.log(ok ? "SELF-TEST PASS: baseline green, 3/3 mutations red" : "SELF-TEST FAIL");
    }
    process.exitCode = ok ? 0 : 1;
    return;
  }
  const res = await runSecT12();
  if (json) console.log(JSON.stringify(res, null, 2));
  else {
    console.log(`[SEC-T12] ${res.status.toUpperCase()} (checks=${Object.values(res.details.checks || {}).filter(Boolean).length}/${Object.keys(res.details.checks || {}).length})`);
    if (res.status !== "pass") for (const f of res.failures.slice(0, 20)) console.log(`  FAIL ${f.code}: ${f.message}`);
  }
  process.exitCode = res.status === "pass" ? 0 : 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT_PATH);
if (invokedDirectly) {
  await main(process.argv.slice(2));
}
