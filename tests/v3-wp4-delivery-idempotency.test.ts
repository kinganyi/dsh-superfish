/**
 * P0-13 / SEC-T12 — Delivery idempotency and honest receipts (WP4).
 *
 * Covers:
 *  - migration draft `0001_sf_delivery_claims.sql.draft` builds on a fresh sandbox DB after the
 *    formal control migrations and re-applies idempotently;
 *  - atomic claim: 10 concurrent dispatches for one (message, target session) → exactly 1 winner,
 *    9 deduplicated, deterministic requestId = claimKey passed to promptSession;
 *  - lease-expiry takeover (crashed in-flight claim) and failure backoff suppression;
 *  - double-injection cut in project-role-context + cache invalidation through controlGen;
 *  - honest stage copy (queued → host_queued → processing → acknowledged) and wakeBlockReason.
 *
 * Everything runs against os.tmpdir() / :memory: sandboxes — never the production data dir.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, wrapMutationTrackingDatabase } from "../src/storage/sqlite-engine.ts";
import { M1DelegationsStore } from "../src/storage/m1-delegations-store.ts";
import { ensureMigrations, verifyMigrations } from "../src/storage/migrator.ts";
import {
  DELIVERY_STAGE_HINTS,
  SteeringDispatcher,
  buildRoomDeliveryClaimKey,
  describeWakeBlockReason,
  resolveHonestDeliveryStage,
  type DshSessionControllerFullLike,
  type DshSessionEventNotice,
  type HonestTargetDispatchReceipt,
  type PromptSessionParams,
  type PromptSessionResult,
} from "../src/app/steering-dispatcher.ts";
import { installProjectRoleContext, type RoomDeliveryClaimsReadPort } from "../src/host/project-role-context.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DRAFT_SQL_PATH = join(HERE, "..", "migration-handoff", "wp4-delivery", "0001_sf_delivery_claims.sql.draft");
const DRAFT_SQL = existsSync(DRAFT_SQL_PATH) ? readFileSync(DRAFT_SQL_PATH, "utf8") : null;

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) {
    try {
      cleanup.pop()!();
    } catch {
      /* best effort */
    }
  }
});

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function createSandboxClaims() {
  const raw = openSqlite(":memory:");
  if (DRAFT_SQL !== null) {
    raw.exec(DRAFT_SQL);
  } else {
    // Post-promotion: formal 0047_v62_delivery_claims.sql is applied by ensureMigrations.
    ensureMigrations(raw, "control");
  }
  let controlGen = 0;
  const tracked = wrapMutationTrackingDatabase(raw, () => {
    controlGen += 1;
  });
  const store = new M1DelegationsStore(tracked);
  cleanup.push(() => {
    try {
      raw.close();
    } catch {
      /* ignore */
    }
  });
  return { raw, store, controlGen: () => controlGen };
}

function makeFakeWorld() {
  const projectId = "prj_delivery_test";
  const projectKey = "delivery-test";
  const roomId = "rm_delivery_test";
  const hostSessionId = "host-delivery-pm";
  const sessionUid = "ses_delivery_pm";
  const membershipId = "pmb_delivery_pm";
  const createdAt = "2026-12-24T00:00:00.000Z";
  const membership = {
    membershipId,
    projectId,
    streamId: null,
    streamName: null,
    botId: "bot_delivery_pm",
    botName: "投递验证PM",
    runtimeNodeId: null,
    runtimeNodeName: null,
    role: "pm",
    sessionUid,
    hostSessionId,
    sessionTitle: "投递验证 PM 会话",
    sessionStatus: "active",
    presetId: "standard",
    title: "项目经理",
    status: "active",
    assignedBy: "owner",
    createdAt,
    updatedAt: createdAt,
  };
  const messages = new Map<string, Record<string, any>>();
  const addMessage = (bodyText: string, mentions: string[] = [`member:${membershipId}`]) => {
    const messageId = `msg_delivery_${messages.size + 1}`;
    messages.set(messageId, {
      messageId,
      roomId,
      threadId: null,
      actor: "owner",
      kind: "broadcast",
      body: bodyText,
      mentions,
      attachments: [],
      botId: null,
      sessionUid: null,
      hopCount: 0,
      createdAt,
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner", targets: [] },
    });
    return messages.get(messageId)!;
  };
  const engine: Record<string, unknown> = {
    getRoomMessage(id: string) {
      const msg = messages.get(id);
      return msg ? { ok: true, data: clone(msg) } : { ok: false, code: "ROOM_MESSAGE_NOT_FOUND", message: "not found" };
    },
    getRoomById(id: string) {
      return { ok: true, data: id === roomId ? { projectId } : null };
    },
    getProjectDetail(pid: string) {
      if (pid !== projectId) return { ok: false, code: "PROJECT_NOT_FOUND", message: "not found" };
      return {
        ok: true,
        data: {
          project: { projectId, key: projectKey, name: "投递验证项目" },
          memberships: [membership],
          streams: [],
          steeringRoom: { roomId },
        },
      };
    },
    listProjectMemberships(pid: string) {
      return { ok: true, data: pid === projectId ? [membership] : [] };
    },
    updateRoomMessageDelivery(id: string, status: string, detail: Record<string, unknown>) {
      const msg = messages.get(id);
      if (!msg) return { ok: false, code: "ROOM_MESSAGE_NOT_FOUND", message: "not found" };
      msg.deliveryStatus = status;
      msg.deliveryDetail = clone(detail);
      return { ok: true, data: clone(msg) };
    },
    getSessionByHostId(_host: string, sid: string) {
      return { ok: true, data: sid === hostSessionId ? { sessionUid } : null };
    },
    findMembershipsBySessionUid(uid: string) {
      return { ok: true, data: uid === sessionUid ? [membership] : [] };
    },
    listRoomMessages(rid: string, limit?: number) {
      if (rid !== roomId) return { ok: true, data: [] };
      const all = [...messages.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const picked = typeof limit === "number" && limit > 0 ? all.slice(-limit) : all;
      return { ok: true, data: clone(picked) };
    },
  };
  return {
    engine,
    membership,
    messages,
    addMessage,
    projectId,
    projectKey,
    roomId,
    hostSessionId,
    sessionUid,
    membershipId,
    createdAt,
  };
}

function installPromptFake(
  dispatcher: SteeringDispatcher,
  calls: PromptSessionParams[],
  impl?: (params: PromptSessionParams) => Promise<PromptSessionResult>,
) {
  let current: (params: PromptSessionParams) => Promise<PromptSessionResult> =
    impl
    ?? (async (p) => ({
      ok: true as const,
      status: "queued" as const,
      requestId: p.requestId ?? "missing-request-id",
      hostSessionId: p.hostSessionId,
    }));
  (dispatcher as unknown as { promptSession: (p: PromptSessionParams) => Promise<PromptSessionResult> }).promptSession =
    async (p) => {
      calls.push(p);
      return await current(p);
    };
  return {
    setImpl(fn: (params: PromptSessionParams) => Promise<PromptSessionResult>) {
      current = fn;
    },
  };
}

describe("P0-13 / SEC-T12 delivery idempotency", () => {
  it("migration draft builds on a fresh sandbox DB after formal control migrations and re-applies idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-v3-delivery-db-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }));
    const db = openSqlite(join(dir, "control.sqlite"));
    cleanup.push(() => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    });
    const ensured = ensureMigrations(db, "control");
    expect(ensured.applied).toBeGreaterThan(0);
    expect(verifyMigrations(db, "control").ok).toBe(true);

    if (DRAFT_SQL !== null) {
      db.exec(DRAFT_SQL);
      db.exec(DRAFT_SQL); // idempotent re-run (IF NOT EXISTS)
    }

    const columns = db.prepare("PRAGMA table_info(sf_delivery_claims)").all().map((r) => String(r.name));
    for (const col of [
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
    ]) {
      expect(columns).toContain(col);
    }
    const indexes = db.prepare("PRAGMA index_list(sf_delivery_claims)").all().map((r) => String(r.name));
    expect(indexes).toContain("idx_sf_delivery_claims_target");
    expect(indexes).toContain("idx_sf_delivery_claims_message");
    // The draft is a handoff file, not a formal migration: the formal ledger stays consistent.
    expect(verifyMigrations(db, "control").ok).toBe(true);
  });

  it("atomic claim: 10 concurrent dispatches for one (message, target session) yield exactly one prompt with the deterministic requestId", async () => {
    const world = makeFakeWorld();
    const msg = world.addMessage("并发验证：同一推进组消息只应投递一次");
    const { store } = createSandboxClaims();
    const calls: PromptSessionParams[] = [];
    const dispatcher = new SteeringDispatcher({
      getSessionController: () => null,
      engine: world.engine as never,
      deliveryClaims: store,
    });
    installPromptFake(dispatcher, calls, async (p) => {
      await delay(25);
      return { ok: true, status: "queued", requestId: p.requestId ?? "missing", hostSessionId: p.hostSessionId };
    });
    const claimKey = buildRoomDeliveryClaimKey(msg.messageId, world.sessionUid);

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        dispatcher.dispatchSteeringMessage({
          roomId: world.roomId,
          messageId: msg.messageId,
          projectId: world.projectId,
        }),
      ),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.requestId).toBe(claimKey);
    const claims = store.listDeliveryClaims({ roomMessageId: msg.messageId });
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      claimKey,
      hostRequestId: claimKey,
      targetSessionUid: world.sessionUid,
      state: "accepted",
      attemptCount: 1,
      alreadyDeliveredViaPrompt: true,
    });

    const receipts = results.flatMap((r) => r.targets);
    expect(receipts.filter((t) => t.deduplicated === true)).toHaveLength(9);
    expect(receipts.filter((t) => t.deliveryStage === "host_queued")).toHaveLength(1);
    expect(receipts.filter((t) => t.requestId === claimKey)).toHaveLength(10);

    const persisted = world.messages.get(msg.messageId)!;
    const targets = persisted.deliveryDetail.targets as HonestTargetDispatchReceipt[];
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      status: "queued",
      requestId: claimKey,
      deliveryStage: "host_queued",
      deliveryStageHint: DELIVERY_STAGE_HINTS.host_queued,
    });
    dispatcher.dispose();
  });

  it("in-memory fallback (no injected store) still collapses concurrent room delivery to one prompt", async () => {
    const world = makeFakeWorld();
    const msg = world.addMessage("无注入存储时的内存兜底也只投一次");
    const calls: PromptSessionParams[] = [];
    const dispatcher = new SteeringDispatcher({
      getSessionController: () => null,
      engine: world.engine as never,
    });
    installPromptFake(dispatcher, calls, async (p) => {
      await delay(15);
      return { ok: true, status: "queued", requestId: p.requestId ?? "missing", hostSessionId: p.hostSessionId };
    });
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        dispatcher.dispatchSteeringMessage({ roomId: world.roomId, messageId: msg.messageId, projectId: world.projectId }),
      ),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.requestId).toBe(buildRoomDeliveryClaimKey(msg.messageId, world.sessionUid));
    expect(results.flatMap((r) => r.targets).filter((t) => t.deduplicated === true)).toHaveLength(5);
    dispatcher.dispose();
  });

  it("failure backoff suppresses storm retries and lease expiry allows conditional takeover with the same requestId", async () => {
    let clockMs = Date.parse("2026-12-24T01:00:00.000Z");
    const world = makeFakeWorld();
    const msg = world.addMessage("退避与租约接管验证");
    const { store } = createSandboxClaims();
    const calls: PromptSessionParams[] = [];
    const dispatcher = new SteeringDispatcher({
      getSessionController: () => null,
      engine: world.engine as never,
      deliveryClaims: store,
      deliveryClaimLeaseMs: 1000,
      deliveryRetryBackoffMs: 500,
      clock: () => clockMs,
    });
    const fake = installPromptFake(dispatcher, calls, async (p) => ({
      ok: false,
      status: "unavailable",
      code: "MODEL_UNAVAILABLE",
      reason: "目标会话未选择可用模型",
      hostSessionId: p.hostSessionId,
    }));
    const params = { roomId: world.roomId, messageId: msg.messageId, projectId: world.projectId };
    const claimKey = buildRoomDeliveryClaimKey(msg.messageId, world.sessionUid);

    const first = await dispatcher.dispatchSteeringMessage(params);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.requestId).toBe(claimKey);
    const receipt1 = first.targets[0]!;
    expect(receipt1).toMatchObject({ status: "unavailable", code: "MODEL_UNAVAILABLE", canRetryWake: true, claimState: "failed" });
    expect(String(receipt1.wakeBlockReason ?? "")).toContain("可用模型");
    let claim = store.getDeliveryClaim(claimKey)!;
    expect(claim.state).toBe("failed");
    expect(claim.leaseExpiresAt).toBe(new Date(clockMs + 500).toISOString());
    expect(claim.attemptCount).toBe(1);
    expect(claim.alreadyDeliveredViaPrompt).toBe(false);

    // Inside the backoff window: another trigger must NOT prompt again (storm suppression).
    clockMs += 200;
    const suppressed = await dispatcher.dispatchSteeringMessage(params);
    expect(calls).toHaveLength(1);
    expect(suppressed.targets[0]).toMatchObject({
      deduplicated: true,
      status: "failed",
      code: "DELIVERY_RETRY_BACKOFF",
      canRetryWake: true,
      claimState: "failed",
    });

    // After the backoff: conditional takeover retries with the SAME deterministic requestId.
    clockMs += 300;
    fake.setImpl(async (p) => ({ ok: true, status: "queued", requestId: p.requestId ?? "missing", hostSessionId: p.hostSessionId }));
    const retried = await dispatcher.dispatchSteeringMessage(params);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.requestId).toBe(claimKey);
    expect(calls[1]!.requestId).toBe(claimKey);
    claim = store.getDeliveryClaim(claimKey)!;
    expect(claim).toMatchObject({ state: "accepted", attemptCount: 2, alreadyDeliveredViaPrompt: true });
    expect(retried.targets[0]).toMatchObject({ status: "queued", requestId: claimKey, deliveryStage: "host_queued" });

    // Simulate a crashed in-flight attempt: a `claimed` row with no host evidence stays protected
    // until its lease expires, then exactly one takeover may proceed.
    const msg2 = world.addMessage("租约过期才能接管");
    const claimKey2 = buildRoomDeliveryClaimKey(msg2.messageId, world.sessionUid);
    const abandoned = store.claimOrTakeoverDelivery({
      claimKey: claimKey2,
      targetSessionUid: world.sessionUid,
      hostRequestId: claimKey2,
      roomMessageId: msg2.messageId,
      membershipId: world.membershipId,
      now: new Date(clockMs).toISOString(),
      leaseMs: 1000,
    });
    expect(abandoned.acquired).toBe(true);
    const callsBeforeTakeover = calls.length;
    const params2 = { roomId: world.roomId, messageId: msg2.messageId, projectId: world.projectId };

    clockMs += 999;
    const beforeExpiry = await dispatcher.dispatchSteeringMessage(params2);
    expect(calls).toHaveLength(callsBeforeTakeover);
    expect(beforeExpiry.targets[0]).toMatchObject({
      deduplicated: true,
      status: "queued",
      deliveryStage: "queued",
      deliveryStageHint: "已写入投递队列",
      claimState: "claimed",
    });

    clockMs += 1;
    const takeover = await dispatcher.dispatchSteeringMessage(params2);
    expect(calls).toHaveLength(callsBeforeTakeover + 1);
    expect(calls.at(-1)!.requestId).toBe(claimKey2);
    expect(store.getDeliveryClaim(claimKey2)).toMatchObject({
      state: "accepted",
      attemptCount: 2,
      alreadyDeliveredViaPrompt: true,
      hostRequestId: claimKey2,
    });
    expect(takeover.targets[0]).toMatchObject({ status: "queued", requestId: claimKey2, deliveryStage: "host_queued" });
    dispatcher.dispose();
  });

  it("double injection cut: delivered room body is folded in role context, un-delivered body remains, cache invalidates via controlGen", async () => {
    const world = makeFakeWorld();
    const deliveredMsg = world.addMessage("已投递正文：不应再进注入段");
    const remainingMsg = world.addMessage("尚未投递正文：仍应注入");
    const { store, controlGen } = createSandboxClaims();
    (world.engine as Record<string, unknown>).getStorageGenerations = () => ({
      controlGen: controlGen(),
      memoryGen: 0,
      corpusGen: 0,
    });
    const calls: PromptSessionParams[] = [];
    const dispatcher = new SteeringDispatcher({
      getSessionController: () => null,
      engine: world.engine as never,
      deliveryClaims: store,
    });
    installPromptFake(dispatcher, calls, async (p) => ({
      ok: true,
      status: "queued",
      requestId: p.requestId ?? "missing",
      hostSessionId: p.hostSessionId,
    }));

    let captured: { name?: string; text?: (ctx: unknown) => string } | null = null;
    const fakeCtx = {
      get(name: string) {
        if (name === "systemPrompt") {
          return {
            context(options: { name?: string; text?: (ctx: unknown) => string }) {
              captured = options;
              return () => {};
            },
          };
        }
        return undefined;
      },
      logger: { warn() {}, info() {}, error() {} },
    };
    const dispose = installProjectRoleContext({
      ctx: fakeCtx as never,
      engine: world.engine as never,
      deliveryClaims: store as unknown as RoomDeliveryClaimsReadPort,
    });
    expect(captured?.name).toBe("superfish:project-role");
    const ctxLike = { sessionId: world.hostSessionId };

    const before = String(captured!.text!(ctxLike));
    expect(before).toContain("尚未投递正文：仍应注入");
    expect(before).toContain("已投递正文：不应再进注入段");
    expect(before).toContain("项目推进组近期关键消息");

    const genBefore = controlGen();
    await dispatcher.dispatchSteeringMessage({
      roomId: world.roomId,
      messageId: deliveredMsg.messageId,
      projectId: world.projectId,
    });
    expect(calls).toHaveLength(1);
    // The claim write went through the mutation-tracked control DB → controlGen bumped → the
    // role-context memo key changes and the next render cannot serve the stale body.
    expect(controlGen()).toBeGreaterThan(genBefore);

    const after = String(captured!.text!(ctxLike));
    expect(after).not.toContain("已投递正文：不应再进注入段");
    expect(after).toContain("尚未投递正文：仍应注入");
    expect(after).toContain("已通过会话队列递交");
    expect(after).toContain("不再重复注入");

    // Replaying the same message never re-prompts and never re-injects the delivered body.
    const replay = await dispatcher.dispatchSteeringMessage({
      roomId: world.roomId,
      messageId: deliveredMsg.messageId,
      projectId: world.projectId,
    });
    expect(calls).toHaveLength(1);
    expect(replay.targets[0]).toMatchObject({ deduplicated: true, deliveryStage: "host_queued" });
    const afterReplay = String(captured!.text!(ctxLike));
    expect(afterReplay).not.toContain("已投递正文：不应再进注入段");
    expect(afterReplay).toBe(after); // KV-cache stability: byte-identical when state did not change
    expect(remainingMsg.messageId).not.toBe(deliveredMsg.messageId);
    dispose();
    dispatcher.dispose();
  });

  it("honest stages: inbox admission is host_queued; real turn events advance to processing then acknowledged", async () => {
    expect(DELIVERY_STAGE_HINTS).toEqual({
      queued: "已写入投递队列",
      host_queued: "已递交宿主会话队列",
      processing: "对方已开始处理",
      acknowledged: "已回执",
    });
    expect(resolveHonestDeliveryStage({ hostAccepted: false })).toBe("queued");
    expect(resolveHonestDeliveryStage({ hostAccepted: true, runStage: "accepted" })).toBe("host_queued");
    expect(resolveHonestDeliveryStage({ hostAccepted: true, runStage: "consumed" })).toBe("processing");
    expect(resolveHonestDeliveryStage({ hostAccepted: true, runStage: "completed" })).toBe("acknowledged");
    expect(resolveHonestDeliveryStage({ hostAccepted: true, hostStatus: "delivered" })).toBe("acknowledged");

    const world = makeFakeWorld();
    const msg = world.addMessage("阶段诚实验证：入队不等于已回执");
    const { store } = createSandboxClaims();
    const calls: PromptSessionParams[] = [];
    let eventHandler: ((notice: DshSessionEventNotice) => void) | null = null;
    const dispatcher = new SteeringDispatcher({
      getSessionController: () => null,
      engine: world.engine as never,
      deliveryClaims: store,
      subscribeSessionEvents: (handler) => {
        eventHandler = handler;
        return () => {};
      },
    });
    installPromptFake(dispatcher, calls, async (p) => ({
      ok: true,
      status: "queued",
      requestId: p.requestId ?? "missing",
      hostSessionId: p.hostSessionId,
    }));
    const claimKey = buildRoomDeliveryClaimKey(msg.messageId, world.sessionUid);
    const result = await dispatcher.dispatchSteeringMessage({
      roomId: world.roomId,
      messageId: msg.messageId,
      projectId: world.projectId,
    });
    expect(calls).toHaveLength(1);
    // Host inbox admitted only: the receipt must NOT claim the peer started or acknowledged.
    expect(result.targets[0]).toMatchObject({
      status: "queued",
      deliveryStage: "host_queued",
      deliveryStageHint: "已递交宿主会话队列",
      claimState: "accepted",
    });
    expect(result.targets[0]!.deliveryStage).not.toBe("acknowledged");
    expect(store.getDeliveryClaim(claimKey)).toMatchObject({ state: "accepted", alreadyDeliveredViaPrompt: true });

    // Real host turn events matched by requestId advance the honest stage.
    eventHandler!({ sessionId: world.hostSessionId, type: "turn/start", seq: 20, data: { turn: 7 } });
    eventHandler!({
      sessionId: world.hostSessionId,
      type: "user/message",
      seq: 21,
      data: { source: { rpcId: claimKey } },
    });
    expect(store.getDeliveryClaim(claimKey)!.state).toBe("running");
    let persisted = world.messages.get(msg.messageId)!;
    let target = (persisted.deliveryDetail.targets as HonestTargetDispatchReceipt[])[0]!;
    expect(target).toMatchObject({ deliveryStage: "processing", deliveryStageHint: "对方已开始处理", runStage: "consumed" });

    eventHandler!({
      sessionId: world.hostSessionId,
      type: "turn/end",
      seq: 22,
      data: { turn: 7, reason: { kind: "completed" } },
    });
    expect(store.getDeliveryClaim(claimKey)!.state).toBe("delivered");
    persisted = world.messages.get(msg.messageId)!;
    target = (persisted.deliveryDetail.targets as HonestTargetDispatchReceipt[])[0]!;
    expect(target).toMatchObject({
      status: "delivered",
      runStage: "completed",
      deliveryStage: "acknowledged",
      deliveryStageHint: "已回执",
    });
    dispatcher.dispose();
  });

  it("wake blocks: archived session and missing model return explicit wakeBlockReason + canRetryWake and never prompt", async () => {
    // (a) archived target session — real promptSession preflight rejects before any host prompt.
    const worldA = makeFakeWorld();
    const msgA = worldA.addMessage("归档会话唤醒阻断验证");
    const { store: storeA } = createSandboxClaims();
    const dispatcherA = new SteeringDispatcher({
      getSessionController: () => null,
      getWorkspaceRegistry: () => ({ archivedSessionIds: [worldA.hostSessionId] }),
      engine: worldA.engine as never,
      deliveryClaims: storeA,
    });
    const resA = await dispatcherA.dispatchSteeringMessage({
      roomId: worldA.roomId,
      messageId: msgA.messageId,
      projectId: worldA.projectId,
    });
    expect(resA.targets[0]).toMatchObject({
      status: "failed",
      code: "SESSION_ARCHIVED",
      canRetryWake: true,
      claimState: "failed",
    });
    expect(String(resA.targets[0]!.wakeBlockReason ?? "")).toContain("已归档");
    expect(storeA.getDeliveryClaim(buildRoomDeliveryClaimKey(msgA.messageId, worldA.sessionUid))!.state).toBe("failed");
    dispatcherA.dispose();

    // (b) target session with no configured model — resolveAgent returns an empty model selection.
    const worldB = makeFakeWorld();
    const msgB = worldB.addMessage("无模型配置唤醒阻断验证");
    const { store: storeB } = createSandboxClaims();
    let hostPromptCalls = 0;
    const controller: DshSessionControllerFullLike = {
      resolveAgent: async () => ({ agent: { session: { seq: 3 }, model: { current: () => ({}) } } }),
      prompt: async () => {
        hostPromptCalls += 1;
        return { accepted: true };
      },
      list: async () => ({ items: [] }),
    };
    const dispatcherB = new SteeringDispatcher({
      getSessionController: () => controller,
      engine: worldB.engine as never,
      deliveryClaims: storeB,
      promptTimeoutMs: 2000,
    });
    const resB = await dispatcherB.dispatchSteeringMessage({
      roomId: worldB.roomId,
      messageId: msgB.messageId,
      projectId: worldB.projectId,
    });
    expect(hostPromptCalls).toBe(0);
    expect(resB.targets[0]).toMatchObject({
      status: "unavailable",
      code: "NO_MODEL",
      canRetryWake: true,
      claimState: "failed",
    });
    expect(String(resB.targets[0]!.wakeBlockReason ?? "")).toContain("没有可用模型");
    expect(storeB.getDeliveryClaim(buildRoomDeliveryClaimKey(msgB.messageId, worldB.sessionUid))!.state).toBe("failed");
    dispatcherB.dispose();

    // Pure copy mapping sanity (no real LLM/network involved).
    expect(describeWakeBlockReason("SESSION_NOT_FOUND")).toContain("不存在");
    expect(describeWakeBlockReason("MODEL_UNAVAILABLE")).toContain("没有可用模型");
    expect(describeWakeBlockReason("PROMPT_FAILED", "boom")).toContain("boom");
    expect(resolveHonestDeliveryStage({ hostAccepted: false })).toBe("queued");
  });
});
