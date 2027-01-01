/**
 * K7 交接事实回执链与自动转述防复读护栏的验收测试。
 * 全部在 :memory: SQLite 沙箱中运行：完整 control SQL + 两份 wb-k7 草案。
 */
import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import {
  HandoffReceiptStore,
  type CreateHandoffInput,
} from "../src/storage/handoff-receipt-store.ts";
import { SteeringLoopGuard } from "../src/app/steering-handoff/loop-guard-service.ts";
import { createHandoffReceiptRouter } from "../src/host/routes/handoff-receipt-routes.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const CONTROL_DIR = join(ROOT, "src", "storage", "migrations", "control");
const DRAFT_DIR = join(ROOT, "migration-handoff", "wb-k7");
const DRAFT_FILES = ["0068_v83_handoff_receipts.sql.draft", "0069_v84_loop_guard_budget.sql.draft"];

const T0 = "2026-12-25T10:00:00.000Z";
const T1 = "2026-12-25T10:01:00.000Z";
const T2 = "2026-12-25T10:02:00.000Z";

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

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  const control = readdirSync(CONTROL_DIR).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  for (const name of control) db.exec(readFileSync(join(CONTROL_DIR, name), "utf8"));
  for (const name of DRAFT_FILES) { if (!control.includes(name.replace(/\.draft$/, ""))) db.exec(readFileSync(join(DRAFT_DIR, name), "utf8")); }
  return db;
}

let seq = 0;
function makeInput(over: Partial<CreateHandoffInput> = {}): CreateHandoffInput {
  seq += 1;
  return {
    handoffId: `handoff-${seq}`,
    idempotencyKey: `key-${seq}`,
    sourceSessionUid: `sess-origin-${seq}`,
    sourceLabel: "原始会话",
    targetKind: "session",
    targetRef: `sess-target-${seq}`,
    excerptText: "  第一行  原文\n第二行  ",
    originActor: "bot-origin",
    onBehalfOf: "human:owner",
    recordedBy: "super-agent-pm",
    delegationRef: "tree-d47d1759babbcf39/wb-k7-handoff-receipt@v1",
    note: "交接摘要",
    now: T0,
    ...over,
  };
}

function makeEnv(): { db: SqlDatabase; store: HandoffReceiptStore } {
  const db = freshDb();
  return { db, store: new HandoffReceiptStore(db) };
}

function advanceDelivered(store: HandoffReceiptStore, id: string, evidence = "delivery-record-1"): void {
  const r = store.advanceStage(id, { toStage: "delivered", actor: "bot-origin", evidenceRef: evidence, now: T1 });
  if (!r.ok) throw new Error(`fixture advance failed: ${r.code}`);
}

function advanceAcknowledged(store: HandoffReceiptStore, id: string): void {
  const r = store.advanceStage(id, {
    toStage: "acknowledged",
    actor: "peer-bot-1",
    evidenceRef: "peer-reply-msg-1",
    now: T2,
  });
  if (!r.ok) throw new Error(`fixture acknowledged failed: ${r.code}`);
}

describe("K7 交接事实回执链：迁移与基础", () => {
  it("迁移完整：全部 control SQL 与两份草案可在 :memory: 应用，foreign_key_check 为 0", () => {
    const db = freshDb();
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')")
      .all()
      .map((row) => String((row as Record<string, unknown>).name));
    expect(names).toContain("sf_handoff_receipts");
    expect(names).toContain("sf_handoff_receipt_events");
    expect(names).toContain("sf_handoff_version_links");
    expect(names).toContain("sf_loop_guard_chains");
    expect(names).toContain("sf_loop_guard_grants");
    expect(names).toContain("trg_sf_handoff_receipt_events_no_update");
    expect(names).toContain("trg_sf_handoff_receipt_events_no_delete");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toHaveLength(0);
    expect(Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys)).toBe(1);
  });

  it("阶段事件表只增：UPDATE 与 DELETE 都被 HANDOFF_EVENT_IMMUTABLE 触发器拒绝", () => {
    const { db, store } = makeEnv();
    const input = makeInput();
    const created = store.createHandoff(input);
    expect(created.ok).toBe(true);
    const event = db
      .prepare("SELECT event_id, note FROM sf_handoff_receipt_events WHERE handoff_id = ?")
      .get(input.handoffId) as Record<string, unknown>;
    expect(event).toBeTruthy();
    expect(() =>
      db.prepare("UPDATE sf_handoff_receipt_events SET note = '改' WHERE event_id = ?").run(String(event.event_id)),
    ).toThrow(/HANDOFF_EVENT_IMMUTABLE/);
    expect(() =>
      db.prepare("DELETE FROM sf_handoff_receipt_events WHERE event_id = ?").run(String(event.event_id)),
    ).toThrow(/HANDOFF_EVENT_IMMUTABLE/);
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sf_handoff_receipt_events").get()?.n)).toBe(1);
  });

  it("创建初始 stage=drafted 并写一条阶段事件；四格缺任一格返回 ATTRIBUTION_REQUIRED", () => {
    const { store } = makeEnv();
    const bad = store.createHandoff(makeInput({ recordedBy: "" }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe("ATTRIBUTION_REQUIRED");

    const input = makeInput();
    const created = store.createHandoff(input);
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.view.stage).toBe("drafted");
      expect(created.view.publicStatus).toEqual({ code: "drafted", labelZh: "草稿已保存" });
      expect(created.view.history).toHaveLength(1);
      expect(created.view.history[0].toStage).toBe("drafted");
      expect(created.view.history[0].actor).toBe(input.originActor);
    }
  });

  it("相同 idempotencyKey 重复创建返回已有记录且不新增行", () => {
    const { db, store } = makeEnv();
    const input = makeInput();
    const first = store.createHandoff(input);
    const second = store.createHandoff(input);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.deduped).toBe(true);
      expect(second.view.handoffId).toBe(first.view.handoffId);
    }
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sf_handoff_receipts").get()?.n)).toBe(1);
    expect(store.getByKey(input.idempotencyKey)?.handoffId).toBe(input.handoffId);
  });

  it("同键不同目标或内容返回 HANDOFF_KEY_CONFLICT；仅空白差异的摘要视为同一内容", () => {
    const { store } = makeEnv();
    const input = makeInput({ excerptText: "甲  乙\n丙" });
    expect(store.createHandoff(input).ok).toBe(true);
    const sameText = store.createHandoff({ ...input, excerptText: "甲 乙 丙" });
    expect(sameText.ok).toBe(true);
    const otherTarget = store.createHandoff({ ...input, targetRef: "another-target" });
    expect(otherTarget.ok).toBe(false);
    if (!otherTarget.ok) expect(otherTarget.code).toBe("HANDOFF_KEY_CONFLICT");
    const otherText = store.createHandoff({ ...input, excerptText: "甲 乙 丁" });
    expect(otherText.ok).toBe(false);
    if (!otherText.ok) expect(otherText.code).toBe("HANDOFF_KEY_CONFLICT");
  });

  it("listHandoffs 支持过滤分页，并对超时未确认接手的 delivered 条目附 awaitingAckLongerThan", () => {
    const { store } = makeEnv();
    const a = makeInput({ targetKind: "draft", excerptText: "草稿一", targetRef: "draft-slot-1" });
    expect(store.createHandoff(a).ok).toBe(true);
    advanceDelivered(store, a.handoffId, "draft-slot-1");
    const b = makeInput({ targetKind: "session", excerptText: "会话一" });
    expect(store.createHandoff(b).ok).toBe(true);
    advanceDelivered(store, b.handoffId, "delivery-2");
    const c = makeInput({ targetKind: "session", excerptText: "草稿二" });
    expect(store.createHandoff(c).ok).toBe(true);

    expect(store.listHandoffs({ targetKind: "draft" })).toHaveLength(1);
    expect(store.listHandoffs({ stage: "drafted" })).toHaveLength(1);
    expect(store.listHandoffs({ limit: 1 })).toHaveLength(1);
    expect(store.listHandoffs({ limit: 999 })).toHaveLength(3);
    const delayed = store.listHandoffs({
      stage: "delivered",
      awaitingAckLongerThan: 30_000,
      now: "2026-12-25T10:01:40.000Z",
    });
    expect(delayed).toHaveLength(2);
    expect(delayed.every((row) => typeof row.awaitingAckLongerThan === "number")).toBe(true);
    expect(delayed[0].awaitingAckLongerThan).toBeGreaterThan(0);
  });
});

describe("K7 交接事实回执链：阶段证据与防撒谎", () => {
  it("drafted → delivered 缺 evidenceRef 被拒，stage 保持 drafted", () => {
    const { store } = makeEnv();
    const input = makeInput();
    store.createHandoff(input);
    const blocked = store.advanceStage(input.handoffId, { toStage: "delivered", actor: "bot-origin" });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("EVIDENCE_REQUIRED");
    expect(store.getHandoff(input.handoffId)?.stage).toBe("drafted");
  });

  it("draft 目标 delivered 后 publicStatus 显示「已放入对方草稿箱（未发送）」，不显示已送达或已接手", () => {
    const { store } = makeEnv();
    const input = makeInput({ targetKind: "draft", targetRef: "draft-slot-9" });
    store.createHandoff(input);
    const advanced = store.advanceStage(input.handoffId, {
      toStage: "delivered",
      actor: "bot-origin",
      evidenceRef: "draft-slot-9",
      now: T1,
    });
    expect(advanced.ok).toBe(true);
    if (advanced.ok) {
      expect(advanced.view.stage).toBe("delivered");
      expect(advanced.view.publicStatus.code).toBe("placed_in_draft");
      expect(advanced.view.publicStatus.labelZh).toBe("已放入对方草稿箱（未发送）");
      const text = JSON.stringify(advanced.view.publicStatus);
      expect(text).not.toContain("已送达");
      expect(text).not.toContain("已接手");
      expect(text).not.toContain("已完成");
    }
    expect(store.toPublicStatus(input.handoffId)?.code).toBe("placed_in_draft");
    expect(store.toPublicStatus("delivered", "draft").labelZh).toBe("已放入对方草稿箱（未发送）");
  });

  it("delivered 阶段 publicStatus 文案为「已送达（待接手确认）」，绝不出现已接手或已完成字样", () => {
    const { store } = makeEnv();
    const input = makeInput({ targetKind: "session" });
    store.createHandoff(input);
    advanceDelivered(store, input.handoffId);
    const view = store.getHandoff(input.handoffId)!;
    expect(view.publicStatus.code).toBe("delivered");
    expect(view.publicStatus.labelZh).toBe("已送达（待接手确认）");
    expect(JSON.stringify(view.publicStatus)).not.toContain("已接手");
    expect(JSON.stringify(view.publicStatus)).not.toContain("已完成");
  });

  it("acknowledged 阶段必须带 evidenceRef，且发送方自报接手被 SELF_ACK_FORBIDDEN 拒绝", () => {
    const { store } = makeEnv();
    const input = makeInput();
    store.createHandoff(input);
    advanceDelivered(store, input.handoffId);

    const noEvidence = store.advanceStage(input.handoffId, { toStage: "acknowledged", actor: "peer-bot-1" });
    expect(noEvidence.ok).toBe(false);
    if (!noEvidence.ok) expect(noEvidence.code).toBe("EVIDENCE_REQUIRED");

    const selfAck = store.advanceStage(input.handoffId, {
      toStage: "acknowledged",
      actor: input.originActor,
      evidenceRef: "fake-screenshot-1",
    });
    expect(selfAck.ok).toBe(false);
    if (!selfAck.ok) expect(selfAck.code).toBe("SELF_ACK_FORBIDDEN");
    expect(store.getHandoff(input.handoffId)?.stage).toBe("delivered");

    const peerAck = store.advanceStage(input.handoffId, {
      toStage: "acknowledged",
      actor: "peer-bot-1",
      evidenceRef: "peer-reply-msg-1",
    });
    expect(peerAck.ok).toBe(true);
    if (peerAck.ok) expect(peerAck.view.stage).toBe("acknowledged");
  });

  it("verifiedBySystem=true 时，同一 actor 的接手确认才可被接受", () => {
    const { store } = makeEnv();
    const input = makeInput();
    store.createHandoff(input);
    advanceDelivered(store, input.handoffId);
    const viaSystem = store.advanceStage(input.handoffId, {
      toStage: "acknowledged",
      actor: input.originActor,
      evidenceRef: "system-verified-event-1",
      verifiedBySystem: true,
    });
    expect(viaSystem.ok).toBe(true);
    if (viaSystem.ok) expect(viaSystem.view.stage).toBe("acknowledged");
  });

  it("阶段不可回退：acknowledged → delivered 被拒，settled 终态后一律 STAGE_REGRESSION_FORBIDDEN", () => {
    const { store } = makeEnv();
    const input = makeInput();
    store.createHandoff(input);
    advanceDelivered(store, input.handoffId);
    advanceAcknowledged(store, input.handoffId);

    const back = store.advanceStage(input.handoffId, { toStage: "delivered", actor: "peer-bot-1", evidenceRef: "x" });
    expect(back.ok).toBe(false);
    if (!back.ok) expect(back.code).toBe("STAGE_REGRESSION_FORBIDDEN");

    const settled = store.advanceStage(input.handoffId, {
      toStage: "settled",
      actor: "peer-bot-1",
      evidenceRef: "result-artifact-1",
    });
    expect(settled.ok).toBe(true);
    if (settled.ok) expect(settled.view.settledAt).toBeTruthy();
    for (const toStage of ["drafted", "acknowledged", "settled"]) {
      const again = store.advanceStage(input.handoffId, { toStage, actor: "peer-bot-1", evidenceRef: "y" });
      expect(again.ok).toBe(false);
      if (!again.ok) expect(again.code).toBe("STAGE_REGRESSION_FORBIDDEN");
    }
  });

  it("expectedCurrentStage CAS 不符返回 STAGE_CONFLICT，匹配时成功", () => {
    const { store } = makeEnv();
    const input = makeInput();
    store.createHandoff(input);
    const stale = store.advanceStage(input.handoffId, {
      expectedCurrentStage: "delivered",
      toStage: "delivered",
      actor: "bot-origin",
      evidenceRef: "record-1",
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("STAGE_CONFLICT");

    const good = store.advanceStage(input.handoffId, {
      expectedCurrentStage: "drafted",
      toStage: "delivered",
      actor: "bot-origin",
      evidenceRef: "record-1",
    });
    expect(good.ok).toBe(true);
    const after = store.advanceStage(input.handoffId, {
      expectedCurrentStage: "drafted",
      toStage: "acknowledged",
      actor: "peer-bot-1",
      evidenceRef: "reply-1",
    });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.code).toBe("STAGE_CONFLICT");
  });

  it("addVersionArrival 追加新稿到货不改主阶段 stage，latestVersionArrived 反映最新版本", () => {
    const { store } = makeEnv();
    const input = makeInput();
    store.createHandoff(input);
    advanceDelivered(store, input.handoffId);

    const v2 = store.addVersionArrival(input.handoffId, {
      versionId: "v2",
      artifactId: "artifact-v2",
      evidenceRef: "version-link-1",
      actor: "peer-bot-1",
      now: T1,
    });
    expect(v2.ok).toBe(true);
    if (v2.ok) {
      expect(v2.view.stage).toBe("delivered");
      expect(v2.view.publicStatus.latestVersionArrived).toEqual({ versionId: "v2", createdAt: T1 });
      expect(v2.view.versionLinks).toHaveLength(1);
      expect(v2.view.versionLinks[0].artifactId).toBe("artifact-v2");
      expect(v2.view.history.some((item) => item.toStage === "new_version")).toBe(true);
    }
    const v3 = store.addVersionArrival(input.handoffId, {
      versionId: "v3",
      evidenceRef: "version-link-2",
      actor: "peer-bot-1",
      now: T2,
    });
    expect(v3.ok).toBe(true);
    if (v3.ok) expect(v3.view.publicStatus.latestVersionArrived?.versionId).toBe("v3");
    expect(store.getHandoff(input.handoffId)?.stage).toBe("delivered");
  });

  it("addVersionArrival 缺 evidenceRef 被拒且不写关联", () => {
    const { store } = makeEnv();
    const input = makeInput();
    store.createHandoff(input);
    const missing = store.addVersionArrival(input.handoffId, { versionId: "v2", evidenceRef: "", actor: "peer-bot-1" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("EVIDENCE_REQUIRED");
    expect(store.getHandoff(input.handoffId)?.versionLinks).toHaveLength(0);
  });
});

describe("K7 自动转述跳数护栏", () => {
  function blockedGuard(): { guard: SteeringLoopGuard; now: { value: number } } {
    const db = freshDb();
    const now = { value: 1_700_000_000_000 };
    const guard = new SteeringLoopGuard(db, { now: () => now.value });
    for (let i = 0; i < 4; i += 1) {
      const r = guard.evaluateHop({
        chainId: "chain-main",
        originActor: "human:owner",
        nextActor: "bot-x",
        initiatorKind: "auto",
      });
      expect(r.allow).toBe(true);
    }
    const fifth = guard.evaluateHop({
      chainId: "chain-main",
      originActor: "human:owner",
      nextActor: "bot-x",
      initiatorKind: "auto",
    });
    expect(fifth.allow).toBe(false);
    if (!fifth.allow) expect(fifth.code).toBe("MAX_AUTO_HOPS_REACHED");
    return { guard, now };
  }

  it("默认 maxAutoHops=4：前 4 次自动 hop 允许，第 5 次自动 paused=1 并 MAX_AUTO_HOPS_REACHED 拒绝", () => {
    const db = freshDb();
    const guard = new SteeringLoopGuard(db, { now: () => 1_700_000_000_000 });
    const expectCounts = [1, 2, 3, 4];
    for (const expected of expectCounts) {
      const r = guard.evaluateHop({
        chainId: "chain-main",
        originActor: "human:owner",
        nextActor: "bot-x",
        initiatorKind: "auto",
      });
      expect(r.allow).toBe(true);
      expect(r.hopCount).toBe(expected);
      expect(r.reservedHopCount).toBe(expected);
    }
    const blocked = guard.evaluateHop({
      chainId: "chain-main",
      originActor: "human:owner",
      nextActor: "bot-x",
      initiatorKind: "auto",
    });
    expect(blocked.allow).toBe(false);
    expect(blocked.code).toBe("MAX_AUTO_HOPS_REACHED");
    expect(blocked.hopCount).toBe(4);
    expect(blocked.requiresHumanAction).toBe(true);
    const state = guard.getChainState("chain-main")!;
    expect(state.paused).toBe(true);
    expect(state.pauseReason).toBe("MAX_AUTO_HOPS_REACHED");
    expect(state.maxAutoHops).toBe(4);
  });

  it("暂停后非 human 身份签发票被 HUMAN_ONLY 拒绝；owner 签发的单次凭证只放行恰 1 次，下一跳仍被拦且 paused=1", () => {
    const { guard } = blockedGuard();
    const denied = guard.grantOneMoreHop("chain-main", "bot_auto");
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("HUMAN_ONLY");

    const granted = guard.grantOneMoreHop("chain-main", "owner");
    expect(granted.ok).toBe(true);
    expect(guard.getChainState("chain-main")!.hasUnusedOneShotGrant).toBe(true);
    expect(guard.getChainState("chain-main")!.maxAutoHops).toBe(4);

    const once = guard.evaluateHop({
      chainId: "chain-main",
      originActor: "human:owner",
      nextActor: "bot-x",
      initiatorKind: "auto",
    });
    expect(once.allow).toBe(true);
    expect(once.code).toBe("ONE_SHOT_GRANT_CONSUMED");
    const after = guard.getChainState("chain-main")!;
    expect(after.paused).toBe(true);
    expect(after.hasUnusedOneShotGrant).toBe(false);
    expect(after.maxAutoHops).toBe(4);

    const next = guard.evaluateHop({
      chainId: "chain-main",
      originActor: "human:owner",
      nextActor: "bot-x",
      initiatorKind: "auto",
    });
    expect(next.allow).toBe(false);
    expect(next.code).toBe("LOOP_PAUSED_AWAITING_HUMAN");
    expect(next.requiresHumanAction).toBe(true);
    expect(guard.getChainState("chain-main")!.paused).toBe(true);
    expect(guard.getChainState("chain-main")!.maxAutoHops).toBe(4);
  });

  it("grantOneMoreHop 的凭证过期后不可用，链仍处于暂停", () => {
    const db = freshDb();
    const now = { value: 1_700_000_000_000 };
    const guard = new SteeringLoopGuard(db, { now: () => now.value });
    for (let i = 0; i < 4; i += 1) {
      expect(guard.evaluateHop({ chainId: "chain-exp", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" }).allow).toBe(true);
    }
    expect(guard.evaluateHop({ chainId: "chain-exp", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" }).allow).toBe(false);
    const granted = guard.grantOneMoreHop("chain-exp", "owner", { ttlMs: 1_000 });
    expect(granted.ok).toBe(true);
    now.value += 1_500;
    const expired = guard.evaluateHop({ chainId: "chain-exp", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" });
    expect(expired.allow).toBe(false);
    expect(expired.code).toBe("LOOP_PAUSED_AWAITING_HUMAN");
    expect(guard.getChainState("chain-exp")!.hasUnusedOneShotGrant).toBe(false);
  });

  it("真人直接发起 initiatorKind='human' 的 hop 直接放行并重置 hop_count=1 且解除暂停", () => {
    const { guard } = blockedGuard();
    expect(guard.getChainState("chain-main")!.paused).toBe(true);
    const human = guard.evaluateHop({
      chainId: "chain-main",
      originActor: "human:owner",
      nextActor: "bot-x",
      initiatorKind: "human",
    });
    expect(human.allow).toBe(true);
    expect(human.hopCount).toBe(1);
    const state = guard.getChainState("chain-main")!;
    expect(state.paused).toBe(false);
    expect(state.pauseReason).toBe(null);
    expect(state.hopCount).toBe(1);
  });

  it("窗口超时后自动重置 hop_count；releaseHopReservation 退还预占的一格", () => {
    const db = freshDb();
    const now = { value: 1_700_000_000_000 };
    const guard = new SteeringLoopGuard(db, { now: () => now.value, windowMs: 1_000 });
    const first = guard.evaluateHop({ chainId: "chain-win", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" });
    expect(first.hopCount).toBe(1);
    now.value += 1_001;
    const reset = guard.evaluateHop({ chainId: "chain-win", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" });
    expect(reset.allow).toBe(true);
    expect(reset.hopCount).toBe(1);

    const db2 = freshDb();
    const guard2 = new SteeringLoopGuard(db2, { now: () => 1_700_000_000_000 });
    const allowed = guard2.evaluateHop({ chainId: "chain-refund", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" });
    expect(allowed.hopCount).toBe(1);
    expect(guard2.releaseHopReservation("chain-refund", allowed.reservedHopCount).hopCount).toBe(0);
    expect(guard2.getChainState("chain-refund")!.hopCount).toBe(0);
    const again = guard2.evaluateHop({ chainId: "chain-refund", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" });
    expect(again.hopCount).toBe(1);
  });

  it("resumeChainNormally 仅真人可调用并清零 hop_count 与 paused", () => {
    const { guard } = blockedGuard();
    const denied = guard.resumeChainNormally("chain-main", "bot_auto");
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("HUMAN_ONLY");
    const ok = guard.resumeChainNormally("chain-main", "human:boss");
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.state.hopCount).toBe(0);
      expect(ok.state.paused).toBe(false);
      expect(ok.state.pauseReason).toBe(null);
    }
  });
});

describe("K7 路由适配层", () => {
  it("非 isOwner 调用写接口 403；isOwner 可创建并读 detail；未知 id 404，缺参 400", () => {
    const { db, store } = makeEnv();
    const guard = new SteeringLoopGuard(db);
    const router = createHandoffReceiptRouter({ store, guard });
    const input = makeInput();
    const denied = router({ method: "POST", path: "/superfish/api/v3/handoff/create", body: input, isOwner: false });
    expect(denied.status).toBe(403);
    const created = router({ method: "POST", path: "/superfish/api/v3/handoff/create", body: input, isOwner: true });
    expect(created.status).toBe(200);
    expect((created.body as { view: { stage: string } }).view.stage).toBe("drafted");
    const detail = router({ method: "GET", path: `/superfish/api/v3/handoff/detail?id=${encodeURIComponent(input.handoffId)}` });
    expect(detail.status).toBe(200);
    const missing = router({ method: "GET", path: "/superfish/api/v3/handoff/detail?id=nope" });
    expect(missing.status).toBe(404);
    const noId = router({ method: "GET", path: "/superfish/api/v3/handoff/detail" });
    expect(noId.status).toBe(400);
  });

  it("业务冲突返回 409 附 STAGE_CONFLICT code，响应 JSON 不含 SQLITE 或堆栈字样", () => {
    const { db, store } = makeEnv();
    const guard = new SteeringLoopGuard(db);
    const router = createHandoffReceiptRouter({ store, guard });
    const input = makeInput();
    expect(router({ method: "POST", path: "/superfish/api/v3/handoff/create", body: input, isOwner: true }).status).toBe(200);
    const conflict = router({
      method: "POST",
      path: "/superfish/api/v3/handoff/advance",
      body: { handoffId: input.handoffId, expectedCurrentStage: "acknowledged", toStage: "delivered", actor: "bot-origin", evidenceRef: "r-1" },
      isOwner: true,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("STAGE_CONFLICT");
    const text = JSON.stringify(conflict.body);
    expect(text).not.toContain("SQLITE");
    expect(text).not.toContain(" at ");
  });

  it("内部自动 evaluate 可由 authorizeInternal 放行；loop 写接口非 isOwner 仍 403 且非 human actor 得 HUMAN_ONLY", () => {
    const { db, store } = makeEnv();
    const guard = new SteeringLoopGuard(db);
    const router = createHandoffReceiptRouter({ store, guard, authorizeInternal: (req) => req.isOwner !== true });
    const evalRes = router({
      method: "POST",
      path: "/superfish/api/v3/handoff/loop/evaluate",
      body: { chainId: "c1", originActor: "human:owner", nextActor: "b", initiatorKind: "auto" },
    });
    expect(evalRes.status).toBe(200);
    expect(evalRes.body.allow).toBe(true);
    const notOwner = router({
      method: "POST",
      path: "/superfish/api/v3/handoff/loop/grant-one",
      body: { chainId: "c1", actor: "owner" },
      isOwner: false,
    });
    expect(notOwner.status).toBe(403);
    const botActor = router({
      method: "POST",
      path: "/superfish/api/v3/handoff/loop/grant-one",
      body: { chainId: "c1", actor: "bot_auto" },
      isOwner: true,
    });
    expect(botActor.status).toBe(403);
    expect(botActor.body.code).toBe("HUMAN_ONLY");
  });

  it("未知异常 500 固定中文文案，不回传 SQL 原文、堆栈或敏感串", () => {
    const secret = "sk-" + "A".repeat(24);
    const throwingStore = {
      createHandoff() {
        throw new Error(`SQLITE_CONSTRAINT: ${secret} at /secret/file.ts:1:1`);
      },
    } as unknown as HandoffReceiptStore;
    const router = createHandoffReceiptRouter({ store: throwingStore, guard: {} as SteeringLoopGuard });
    const result = router({ method: "POST", path: "/superfish/api/v3/handoff/create", body: {}, isOwner: true });
    expect(result.status).toBe(500);
    expect(result.body.code).toBe("INTERNAL_ERROR");
    const text = JSON.stringify(result.body);
    expect(text).not.toContain("SQLITE");
    expect(text).not.toContain(" at ");
    expect(text).not.toContain(secret);
    expect(text).toContain("服务内部错误");
  });
});
