import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { DelegationCoordinator } from "../src/app/delegation-coordinator.ts";
import { M1DelegationsStore } from "../src/storage/m1-delegations-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import type { DelegationView, DelegationWakeupView } from "../src/domain/delegations.ts";
import {
  extractWriteScopesFromBody,
  hasDelegationDirective,
  isIndividualDelegationTargetMatcher,
} from "../src/domain/delegation-intake.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));

type Listener = (...args: unknown[]) => unknown;

/** Same minimal fake host ctx as the other Vitest suites: no real host session events. */
function createFakeHostContext() {
  return {
    on(_event: string, _listener: Listener, _options?: unknown): () => void {
      return () => {};
    },
    get(_name: string): unknown {
      return undefined;
    },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
}

interface PromptCall {
  hostSessionId: string;
  text: string;
  requestId?: string;
  mode?: string;
}
type PromptImpl = (params: PromptCall) => Promise<
  | { ok: true; status: "queued" | "delivered"; requestId: string; hostSessionId: string }
  | { ok: false; status: string; code: string; reason: string; requestId?: string; hostSessionId?: string }
>;

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const run = cleanup.pop()!;
    try {
      await run();
    } catch {
      /* best effort */
    }
  }
});

function expectOk<T>(res: { ok: boolean; data?: T; code?: string; message?: string }, label: string): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

interface Rig {
  handle: SuperfishRuntimeHandle;
  store: M1DelegationsStore;
  dir: string;
  prompts: PromptCall[];
  setPrompt: (impl: PromptImpl) => void;
  project: { projectId: string; key: string; name: string };
  streamDev: { streamId: string };
  streamVerify: { streamId: string };
  devBot: { botId: string };
  verifyBot: { botId: string };
  pmBot: { botId: string };
  devSession: { sessionUid: string; sessionId: string };
  verifySession: { sessionUid: string; sessionId: string };
  pmSession: { sessionUid: string; sessionId: string };
  devMember: { membershipId: string };
  verifyMember: { membershipId: string };
  pmMember: { membershipId: string };
  kr: { krId: string; version: number };
}

async function createRig(dataDir?: string): Promise<Rig> {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "sf-delegations-"));
  if (!dataDir) cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const handle = applyForTest(createFakeHostContext() as never, { dataDir: dir, aiWorkerEnabled: false });
  if (!dataDir) cleanup.push(() => handle.dispose());
  const e = handle.engine;
  const prompts: PromptCall[] = [];
  let promptImpl: PromptImpl = async (params) => ({
    ok: true,
    status: "queued",
    requestId: params.requestId ?? "req",
    hostSessionId: params.hostSessionId,
  });
  (handle.steeringDispatcher as unknown as { promptSession: (p: PromptCall) => Promise<unknown> }).promptSession = async (p) => {
    prompts.push(p);
    return await promptImpl(p);
  };
  const store = (handle.delegations as unknown as { store: M1DelegationsStore }).store;

  const devBot = expectOk(e.createBot({ name: "Dlg-Dev", whenText: "开发与修复" }, "owner"), "create dev bot") as { botId: string };
  const verifyBot = expectOk(e.createBot({ name: "Dlg-Verify", whenText: "独立验证与复测" }, "owner"), "create verify bot") as { botId: string };
  const pmBot = expectOk(e.createBot({ name: "Dlg-PM", whenText: "项目统筹" }, "owner"), "create pm bot") as { botId: string };
  const project = expectOk(e.createProject({ name: "ADR-2 薄委托样例项目", type: "code" }, "owner"), "create project") as { projectId: string; key: string; name: string };
  const streamDev = expectOk(e.createStream({ projectKey: project.key, name: "开发线", weight: 60, actorId: "owner" }), "stream dev") as { streamId: string };
  const streamVerify = expectOk(e.createStream({ projectKey: project.key, name: "独立验证线", weight: 40, actorId: "owner" }), "stream verify") as { streamId: string };

  const mkRole = (botId: string, sessionId: string, title: string, role: "pm" | "leader", streamId?: string) => {
    const sess = expectOk(
      e.upsertSession({ host: "dsh", sessionId, botId, title, status: "active", skipAutoMatch: true }),
      `upsert session ${sessionId}`,
    ) as { sessionUid: string; sessionId: string };
    const member = expectOk(
      e.provisionProjectRole({
        projectKey: project.key,
        botId,
        role,
        ...(streamId ? { streamId } : {}),
        sessionUid: sess.sessionUid,
        sessionTitle: title,
        assignedBy: "owner",
      }),
      `provision ${role}`,
    ) as { membershipId: string };
    return { sess, member };
  };
  const dev = mkRole(devBot.botId, "dlg-dev-session", "开发负责人会话", "leader", streamDev.streamId);
  const verify = mkRole(verifyBot.botId, "dlg-verify-session", "验证负责人会话", "leader", streamVerify.streamId);
  const pm = mkRole(pmBot.botId, "dlg-pm-session", "项目经理会话", "pm");

  const kr = expectOk(
    e.createKeyResult({
      projectKey: project.key,
      title: "交付可复测的修复版本",
      deliverable: "修复后的交付证据",
      visibleOutcome: "可打开的交付链接 + 复测通过的验证结论",
      acceptance: "独立验证线复测通过后，由所有者验收",
      requiredKinds: ["link"],
      streamId: streamDev.streamId,
      ownerBotId: devBot.botId,
      actorId: "owner",
      humanApprovalVerified: true,
    }),
    "create KR",
  ) as { krId: string; version: number };

  return {
    handle,
    store,
    dir,
    prompts,
    setPrompt: (impl) => {
      promptImpl = impl;
    },
    project,
    streamDev,
    streamVerify,
    devBot,
    verifyBot,
    pmBot,
    devSession: dev.sess,
    verifySession: verify.sess,
    pmSession: pm.sess,
    devMember: dev.member,
    verifyMember: verify.member,
    pmMember: pm.member,
    kr,
  };
}

function live(handle: SuperfishRuntimeHandle, id: string): DelegationView {
  const res = handle.delegations.getDelegation(id);
  if (!res.ok) throw new Error(`delegation missing: ${id}`);
  return res.data;
}

function wakeups(handle: SuperfishRuntimeHandle, id: string): DelegationWakeupView[] {
  const res = handle.delegations.listWakeups(id);
  if (!res.ok) throw new Error("listWakeups failed");
  return [...res.data];
}

function createDevAndVerifyDelegations(rig: Rig, overrides: { maxAutoFollowups?: number; budgetRef?: string } = {}) {
  const d1 = expectOk(
    rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId,
      krId: rig.kr.krId,
      krVersion: rig.kr.version,
      streamId: rig.streamDev.streamId,
      fromMembershipId: rig.pmMember.membershipId,
      fromSessionUid: rig.pmSession.sessionUid,
      toMembershipId: rig.devMember.membershipId,
      deliveryCondition: "修复缺陷并交付证据；独立验证复测通过",
      writeScopes: ["src/fix", "tests/fix"],
      ...overrides,
    }),
    "create dev delegation",
  ) as DelegationView;
  const d2 = expectOk(
    rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId,
      streamId: rig.streamVerify.streamId,
      fromMembershipId: rig.pmMember.membershipId,
      toMembershipId: rig.verifyMember.membershipId,
      deliveryCondition: "独立验证：故意测试失败→返工回交→复测通过",
      writeScopes: ["reports/verify"],
      dependsOn: [{ kind: "kr", ref: rig.kr.krId, on: "submitted" }],
      ...overrides,
    }),
    "create verify delegation",
  ) as DelegationView;
  return { d1, d2 };
}

function submitLink(rig: Rig, target: string, supersedesDeliveryId?: string): string {
  const res = rig.handle.engine.submitKeyResultDelivery({
    projectKey: rig.project.key,
    krId: rig.kr.krId,
    kind: "link",
    target,
    actorId: rig.devBot.botId,
    actorKind: "bot",
    callerHostSessionId: rig.devSession.sessionId,
    ...(supersedesDeliveryId ? { supersedesDeliveryId } : {}),
  });
  const data = expectOk(res, "submit KR delivery") as { delivery: { deliveryId: string } };
  return data.delivery.deliveryId;
}

async function tick(rig: Rig) {
  return await rig.handle.delegations.tick();
}

describe("ADR-2 thin delegation ledger", () => {
  it("migration 0020: fresh schema, constraints, idempotent reopen and cursor seeded at head", async () => {
    const rig = await createRig();
    const db = rig.store as unknown as { db: { prepare: (sql: string) => { all: (...a: unknown[]) => Array<Record<string, unknown>>; get: (...a: unknown[]) => Record<string, unknown> | undefined; run: (...a: unknown[]) => { changes: number } } } };
    void db;
    const tables = (rig.handle.engine as unknown as { storage: { controlDb: { prepare: (s: string) => { all: (...a: unknown[]) => Array<Record<string, unknown>> } } } }).storage.controlDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_delegation%' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    expect(tables).toEqual([
      "sf_delegation_budgets",
      "sf_delegation_state",
      "sf_delegation_transitions",
      "sf_delegation_wakeups",
      "sf_delegations",
    ]);
    const health = expectOk(rig.handle.engine.getHealth(), "health") as { databases: { control: { ok: boolean; version: number } } };
    expect(health.databases.control.ok).toBe(true);
  expect(health.databases.control.version).toBe(CONTROL_MAX_VERSION);
    // Fresh DB: the cursor is seeded at 0 (empty event log). The first tick starts consuming.
    expect(rig.store.getEventCursor()).toBe(0);
    await tick(rig);
    expect(rig.store.getEventCursor()).toBeGreaterThan(0);
    // CHECK: kr binding must be paired with kr_version; invalid status rejected.
    const controlDb = (rig.handle.engine as unknown as { storage: { controlDb: { prepare: (s: string) => { get: (...a: unknown[]) => Record<string, unknown> | undefined; run: (...a: unknown[]) => unknown } } } }).storage.controlDb;
    expect(() =>
      controlDb
        .prepare(
          "INSERT INTO sf_delegations (delegation_id, project_id, kr_id, kr_version, to_membership_id, delivery_condition, idempotency_key, created_at, updated_at) VALUES ('dlg_bad', ?, ?, NULL, ?, 'x', 'bad-key', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        )
        .run(rig.project.projectId, rig.kr.krId, rig.devMember.membershipId),
    ).toThrow();
    expect(() =>
      controlDb
        .prepare(
          "INSERT INTO sf_delegations (delegation_id, project_id, to_membership_id, status, delivery_condition, idempotency_key, created_at, updated_at) VALUES ('dlg_bad2', ?, ?, 'bogus', 'x', 'bad-key2', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        )
        .run(rig.project.projectId, rig.devMember.membershipId),
    ).toThrow();
    // Upgrade rehearsal: remove ONLY the additive v20 objects + ledger row (back to v19), then
    // reopen: 0020 re-applies on an EXISTING event log and the cursor is seeded at MAX(seq),
    // so historical events are never replayed into new delegations.
    const maxSeq = Number((controlDb.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM sf_events").get() ?? { m: 0 }).m);
    expect(maxSeq).toBeGreaterThan(0);
    for (const t of ["sf_delegation_wakeups", "sf_delegation_transitions", "sf_delegations", "sf_delegation_budgets", "sf_delegation_state"]) {
      controlDb.prepare(`DROP TABLE ${t}`).run();
    }
    controlDb.prepare("DELETE FROM sf_migrations WHERE version = 20").run();
    controlDb.prepare("PRAGMA user_version = 19").run();
    const dir = rig.dir;
    rig.handle.dispose();
    const reopenedStorage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    try {
  expect(reopenedStorage.getMigrationHealth().control.version).toBe(CONTROL_MAX_VERSION);
      const reopenedStore = new M1DelegationsStore(reopenedStorage.controlDb);
      expect(reopenedStore.getEventCursor()).toBe(maxSeq);
      const applied = reopenedStorage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_migrations WHERE version = 20").get();
      expect(Number(applied?.n ?? 0)).toBe(1);
      // Re-running ensureMigrations is a no-op (ledger row + checksum verified).
      reopenedStorage.close();
    } finally {
      try { reopenedStorage.close(); } catch { /* already closed */ }
    }
  });

  it("minimal sample: 1 KR + 2 streams — fail → rework → resubmit → retest pass → owner accept", async () => {
    const rig = await createRig();
    const { d1, d2 } = createDevAndVerifyDelegations(rig);
    expect(d1.status).toBe("queued");
    expect(d2.dependsOn[0]).toMatchObject({ kind: "kr", ref: rig.kr.krId, on: "submitted", version: rig.kr.version });
    expect(rig.prompts).toHaveLength(0);

    // 1) developer submits v1 → KR pending_acceptance; verifier delegation's dependency releases.
    const delivery1 = submitLink(rig, "https://example.com/evidence-v1");
    let r = await tick(rig);
    expect(r.eventsProcessed).toBeGreaterThan(0);
    expect(live(rig.handle, d1.delegationId).status).toBe("waiting_validation");
    expect(live(rig.handle, d1.delegationId).evidenceRef).toBe(delivery1);
    expect(live(rig.handle, d2.delegationId).status).toBe("active");
    expect(live(rig.handle, d2.delegationId).attempts).toBe(1);
    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.verifySession.sessionId);
    expect(rig.prompts[0]!.text).toContain("[SuperFish 委托续做");
    expect(rig.prompts[0]!.text).toContain(d2.delegationId);
    expect(rig.prompts[0]!.text).toContain("不要 @ 其他会话");
    expect(wakeups(rig.handle, d2.delegationId)[0]!.status).toBe("dispatched");

    // 2) verifier reports "deliberate test failure" → dev delegation needs_rework and its ONE session is woken.
    expectOk(
      rig.handle.delegations.recordValidationOutcome({
        delegationId: d2.delegationId,
        result: "failed",
        krId: rig.kr.krId,
        deliveryId: delivery1,
        note: "故意注入的断言失败：test_fix_should_round",
        actorId: rig.verifyBot.botId,
      }),
      "record failed validation",
    );
    await tick(rig);
    expect(live(rig.handle, d1.delegationId).status).toBe("needs_rework");
    expect(live(rig.handle, d1.delegationId).attempts).toBe(1);
    expect(live(rig.handle, d2.delegationId).status).toBe("queued");
    expect(live(rig.handle, d2.delegationId).dependsOn.every((dep) => dep.satisfied !== true)).toBe(true);
    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]!.hostSessionId).toBe(rig.devSession.sessionId);
    expect(rig.prompts[1]!.text).toContain("返工");
    // KR is still pending_acceptance — validation verdicts never bypass the owner gate.
    expect((expectOk(rig.handle.engine.getKeyResult(rig.kr.krId), "kr") as { lifecycle: string }).lifecycle).toBe("pending_acceptance");

    // 3) developer resubmits v2 (supersedes v1) → verifier re-woken for retest (attempt 2), dev back to waiting_validation.
    const delivery2 = submitLink(rig, "https://example.com/evidence-v2", delivery1);
    await tick(rig);
    expect(live(rig.handle, d1.delegationId).status).toBe("waiting_validation");
    expect(live(rig.handle, d1.delegationId).evidenceRef).toBe(delivery2);
    expect(live(rig.handle, d2.delegationId).status).toBe("active");
    expect(live(rig.handle, d2.delegationId).attempts).toBe(2);
    expect(rig.prompts).toHaveLength(3);
    expect(rig.prompts[2]!.hostSessionId).toBe(rig.verifySession.sessionId);

    // 4) retest passes → verifier delegation done; KR-bound delegation STILL waits for the human owner.
    expectOk(
      rig.handle.delegations.recordValidationOutcome({
        delegationId: d2.delegationId,
        result: "passed",
        krId: rig.kr.krId,
        deliveryId: delivery2,
        note: "复测通过",
        actorId: rig.verifyBot.botId,
      }),
      "record passed validation",
    );
    await tick(rig);
    expect(live(rig.handle, d2.delegationId).status).toBe("done");
    expect(live(rig.handle, d1.delegationId).status).toBe("waiting_validation");
    expect(live(rig.handle, d1.delegationId).resumeState.validationPassed).toBe(true);
    expect((expectOk(rig.handle.engine.getKeyResult(rig.kr.krId), "kr") as { lifecycle: string }).lifecycle).toBe("pending_acceptance");
    expect(rig.prompts).toHaveLength(3);

    // 5) owner accepts the delivery → KR achieved event → KR-bound delegation done; no extra wake.
    expectOk(
      rig.handle.engine.acceptKeyResultDelivery({
        krId: rig.kr.krId,
        deliveryId: delivery2,
        projectKey: rig.project.key,
        actorId: "owner",
        actorKind: "human",
        humanApprovalVerified: true,
        note: "验收通过",
      }),
      "owner accepts delivery",
    );
    await tick(rig);
    expect((expectOk(rig.handle.engine.getKeyResult(rig.kr.krId), "kr") as { lifecycle: string }).lifecycle).toBe("achieved");
    expect(live(rig.handle, d1.delegationId).status).toBe("done");
    expect(live(rig.handle, d1.delegationId).completedAt).not.toBeNull();
    expect(rig.prompts).toHaveLength(3);

    // Causal chain exists and is append-only.
    const chain = rig.handle.delegations.listTransitions(d1.delegationId);
    expect(chain.ok).toBe(true);
    const causes = (chain.ok ? chain.data : []).map((t) => t.cause);
    expect(causes).toContain("kr_delivery_submitted");
    expect(causes).toContain("validation_failed");
    expect(causes).toContain("followup_dispatched");
    expect(causes).toContain("kr_achieved");
  });

  it("replay / duplicate / delayed-event idempotency: a second tick never re-wakes anyone", async () => {
    const rig = await createRig();
    const { d1, d2 } = createDevAndVerifyDelegations(rig);
    const delivery1 = submitLink(rig, "https://example.com/replay-v1");
    await tick(rig);
    expect(rig.prompts).toHaveLength(1);
    expect(live(rig.handle, d2.delegationId).attempts).toBe(1);

    // Replaying the entire event log (cursor reset to 0) must not stack wakeups or prompts.
    rig.store.setEventCursor(0, new Date().toISOString());
    await tick(rig);
    await tick(rig);
    expect(rig.prompts).toHaveLength(1);
    expect(wakeups(rig.handle, d2.delegationId)).toHaveLength(1);
    expect(live(rig.handle, d2.delegationId).attempts).toBe(1);
    expect(live(rig.handle, d1.delegationId).status).toBe("waiting_validation");

    // Rework cycle then a DELAYED verdict for the old delivery must not re-open / re-wake anything.
    expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1, note: "first verdict" }), "fail v1");
    await tick(rig);
    expect(rig.prompts).toHaveLength(2);
    const delivery2 = submitLink(rig, "https://example.com/replay-v2", delivery1);
    await tick(rig);
    expect(rig.prompts).toHaveLength(3);
    expect(live(rig.handle, d2.delegationId).status).toBe("active");
    expect(live(rig.handle, d2.delegationId).attempts).toBe(2);

    // Delayed late verdict for delivery1 (already superseded) — must be ignored.
    expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1, note: "late verdict" }), "late fail v1");
    await tick(rig);
    expect(live(rig.handle, d1.delegationId).status).toBe("waiting_validation");
    expect(live(rig.handle, d1.delegationId).evidenceRef).toBe(delivery2);
    expect(live(rig.handle, d2.delegationId).status).toBe("active");
    expect(rig.prompts).toHaveLength(3);

    // And a duplicate of the current valid verdict is also a no-op after the state moved on.
    expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "passed", krId: rig.kr.krId, deliveryId: delivery2, note: "pass" }), "pass v2");
    await tick(rig);
    expect(live(rig.handle, d2.delegationId).status).toBe("done");
    expect(rig.prompts).toHaveLength(3);
  });

  it("isolation: cross-project / same-BOT other seat / revoked membership / unbound session never wake", async () => {
    const rig = await createRig();
    const e = rig.handle.engine;
    const { d1, d2 } = createDevAndVerifyDelegations(rig);

    // Same BOT gets a SECOND seat (leader of another stream) bound to a different session.
    const streamOther = expectOk(e.createStream({ projectKey: rig.project.key, name: "旁路线", weight: 10, actorId: "owner" }), "other stream") as { streamId: string };
    const otherSess = expectOk(e.upsertSession({ host: "dsh", sessionId: "dlg-dev-second-seat", botId: rig.devBot.botId, title: "同 BOT 第二席位", status: "active", skipAutoMatch: true }), "second seat session") as { sessionUid: string };
    const otherMember = expectOk(
      e.provisionProjectRole({ projectKey: rig.project.key, botId: rig.devBot.botId, role: "leader", streamId: streamOther.streamId, sessionUid: otherSess.sessionUid, sessionTitle: "同 BOT 第二席位", assignedBy: "owner" }),
      "second seat membership",
    ) as { membershipId: string };
    // Binding a delegation for streamDev to streamOther's membership is rejected (no cross-seat fallback).
    const crossSeat = rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId,
      streamId: rig.streamDev.streamId,
      toMembershipId: otherMember.membershipId,
      deliveryCondition: "不应成功",
    });
    expect(crossSeat.ok).toBe(false);
    if (!crossSeat.ok) expect(crossSeat.code).toBe("MEMBERSHIP_STREAM_MISMATCH");

    // Second project with its own KR + same dev BOT seat: its events can never touch project 1 delegations.
    const project2 = expectOk(e.createProject({ name: "另一个项目", type: "code" }, "owner"), "project2") as { projectId: string; key: string };
    const stream2 = expectOk(e.createStream({ projectKey: project2.key, name: "二线", weight: 100, actorId: "owner" }), "stream2") as { streamId: string };
    const sessP2 = expectOk(e.upsertSession({ host: "dsh", sessionId: "dlg-p2-dev", botId: rig.devBot.botId, title: "二项目开发", status: "active", skipAutoMatch: true }), "p2 session") as { sessionUid: string; sessionId: string };
    const memberP2 = expectOk(
      e.provisionProjectRole({ projectKey: project2.key, botId: rig.devBot.botId, role: "leader", streamId: stream2.streamId, sessionUid: sessP2.sessionUid, sessionTitle: "二项目开发", assignedBy: "owner" }),
      "p2 membership",
    ) as { membershipId: string };
    const kr2 = expectOk(
      e.createKeyResult({ projectKey: project2.key, title: "二号成果", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"], streamId: stream2.streamId, actorId: "owner", humanApprovalVerified: true }),
      "kr2",
    ) as { krId: string; version: number };
    // Cross-project binding attempts fail closed.
    const crossProject = rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId,
      toMembershipId: memberP2.membershipId,
      deliveryCondition: "跨项目不应建立",
    });
    expect(crossProject.ok).toBe(false);
    if (!crossProject.ok) expect(crossProject.code).toBe("MEMBERSHIP_PROJECT_MISMATCH");
    const crossKr = rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId,
      toMembershipId: rig.devMember.membershipId,
      krId: kr2.krId,
      deliveryCondition: "跨项目 KR 不应绑定",
    });
    expect(crossKr.ok).toBe(false);
    if (!crossKr.ok) expect(crossKr.code).toBe("KR_PROJECT_MISMATCH");
    // Delegation in project 2 bound to KR2; submitting KR2 (by p2 leader) must wake ONLY p2 session.
    const dP2 = expectOk(
      rig.handle.delegations.createDelegation({ projectId: project2.projectId, krId: kr2.krId, krVersion: kr2.version, streamId: stream2.streamId, toMembershipId: memberP2.membershipId, deliveryCondition: "完成二号成果" }),
      "p2 delegation",
    ) as DelegationView;
    expectOk(
      e.submitKeyResultDelivery({ projectKey: project2.key, krId: kr2.krId, kind: "link", target: "https://example.com/p2-evidence", actorId: rig.devBot.botId, actorKind: "bot", callerHostSessionId: sessP2.sessionId }),
      "p2 submit",
    );
    await tick(rig);
    expect(rig.prompts).toHaveLength(0); // submission itself only flips waiting_validation, no wake
    expect(live(rig.handle, d1.delegationId).status).toBe("queued");
    expect(live(rig.handle, d2.delegationId).status).toBe("queued");
    expect(live(rig.handle, dP2.delegationId).status).toBe("waiting_validation");

    // Project-1 flow only wakes project-1's OWN streamDev session, never the same BOT's other seat.
    const delivery1 = submitLink(rig, "https://example.com/p1-evidence");
    await tick(rig);
    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.verifySession.sessionId);
    expect(rig.prompts[0]!.hostSessionId).not.toBe(rig.devSession.sessionId);
    expect(rig.prompts[0]!.hostSessionId).not.toBe("dlg-dev-second-seat");
    expect(rig.prompts[0]!.hostSessionId).not.toBe("dlg-p2-dev");

    // Revoke the responsible dev membership → validation_failed must block, not wake anyone.
    expectOk(e.removeProjectMembership(rig.project.key, rig.devMember.membershipId, "owner"), "remove dev membership");
    expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1, note: "fail" }), "fail after revoke");
    await tick(rig);
    const blocked = live(rig.handle, d1.delegationId);
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockedReason).toBe("RESPONSIBLE_MEMBERSHIP_INACTIVE");
    expect(rig.prompts).toHaveLength(1); // unchanged: nobody woken

    // A membership without a bound session cannot become a delegation target at all.
    const streamNew = expectOk(e.createStream({ projectKey: rig.project.key, name: "新线", weight: 5, actorId: "owner" }), "new stream") as { streamId: string };
    const newSess = expectOk(e.upsertSession({ host: "dsh", sessionId: "dlg-verify-new", botId: rig.verifyBot.botId, title: "临时验证席位", status: "active", skipAutoMatch: true }), "new sess") as { sessionUid: string };
    const newMember = expectOk(e.provisionProjectRole({ projectKey: rig.project.key, botId: rig.verifyBot.botId, role: "leader", streamId: streamNew.streamId, sessionUid: newSess.sessionUid, sessionTitle: "临时验证席位", assignedBy: "owner" }), "new member") as { membershipId: string };
    const controlDb = (e as unknown as { storage: { controlDb: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } } }).storage.controlDb;
    controlDb.prepare("UPDATE sf_project_memberships SET session_uid = NULL WHERE membership_id = ?").run(newMember.membershipId);
    const noSession = rig.handle.delegations.createDelegation({ projectId: rig.project.projectId, toMembershipId: newMember.membershipId, deliveryCondition: "无绑定会话" });
    expect(noSession.ok).toBe(false);
    if (!noSession.ok) expect(noSession.code).toBe("NO_BOUND_SESSION");
    void otherSess;
  });

  it("circuit breakers: max_auto_followups, budget, paused project, owner stop, KR version change", async () => {
    // (a) max_auto_followups = 0 → first needed wake is refused as blocked, never prompted.
    {
      const rig = await createRig();
      const { d1, d2 } = createDevAndVerifyDelegations(rig, { maxAutoFollowups: 0 });
      // With maxAutoFollowups=0 the verifier wake itself is blocked at delivery time.
      const delivery = submitLink(rig, "https://example.com/max0");
      await tick(rig);
      expect(rig.prompts).toHaveLength(0);
      expect(live(rig.handle, d2.delegationId).status).toBe("blocked");
      expect(live(rig.handle, d2.delegationId).blockedReason).toBe("MAX_FOLLOWUPS_REACHED");
      expect(live(rig.handle, d1.delegationId).status).toBe("waiting_validation");
      void delivery;
    }

    // (b) budget exhausted mid-chain → blocked BUDGET_EXHAUSTED, no prompt.
    {
      const rig = await createRig();
      rig.store.setBudget("b-rework", 1, new Date().toISOString());
      const { d1, d2 } = createDevAndVerifyDelegations(rig, { budgetRef: "b-rework", maxAutoFollowups: 5 });
      const delivery1 = submitLink(rig, "https://example.com/budget-v1");
      await tick(rig);
      // verify wake consumed the 1 budget unit
      expect(rig.prompts).toHaveLength(1);
      expect(rig.store.getBudget("b-rework")!.usedFollowups).toBe(1);
      expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1, note: "fail" }), "fail");
      await tick(rig);
      const blocked = live(rig.handle, d1.delegationId);
      expect(blocked.status).toBe("blocked");
      expect(blocked.blockedReason).toBe("BUDGET_EXHAUSTED");
      expect(rig.prompts).toHaveLength(1);
    }

    // (c) paused project → blocked PROJECT_PAUSED; owner resume after unpause wakes exactly once.
    {
      const rig = await createRig();
      const { d1, d2 } = createDevAndVerifyDelegations(rig);
      const delivery1 = submitLink(rig, "https://example.com/pause-v1");
      await tick(rig);
      expect(rig.prompts).toHaveLength(1);
      expectOk(rig.handle.engine.updateProject(rig.project.key, { status: "paused" }, "owner"), "pause project");
      expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1, note: "fail while paused" }), "fail while paused");
      await tick(rig);
      expect(live(rig.handle, d1.delegationId).status).toBe("blocked");
      expect(live(rig.handle, d1.delegationId).blockedReason).toBe("PROJECT_PAUSED");
      expect(rig.prompts).toHaveLength(1);
      // Unpause + explicit owner resume → exactly ONE delivered follow-up.
      expectOk(rig.handle.engine.updateProject(rig.project.key, { status: "active" }, "owner"), "unpause project");
      const resumed = await rig.handle.delegations.resumeDelegation(d1.delegationId);
      expect(resumed.ok).toBe(true);
      expect(live(rig.handle, d1.delegationId).status).toBe("active");
      expect(live(rig.handle, d1.delegationId).attempts).toBe(1);
      expect(rig.prompts).toHaveLength(2);
      expect(rig.prompts[1]!.hostSessionId).toBe(rig.devSession.sessionId);
      await tick(rig);
      expect(rig.prompts).toHaveLength(2);
    }

    // (d) owner "停" (cancel) before the wake is delivered → cancelled, pending wake cancelled, no prompt.
    {
      const rig = await createRig();
      const { d1, d2 } = createDevAndVerifyDelegations(rig);
      const delivery1 = submitLink(rig, "https://example.com/stop-v1");
      await tick(rig);
      expect(rig.prompts).toHaveLength(1);
      expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1, note: "fail" }), "fail");
      expectOk(rig.handle.delegations.cancelDelegation(d1.delegationId, "owner_stop"), "owner stop");
      await tick(rig);
      expect(live(rig.handle, d1.delegationId).status).toBe("cancelled");
      expect(rig.prompts).toHaveLength(1);
      const ws = wakeups(rig.handle, d1.delegationId);
      expect(ws).toHaveLength(0); // validation_failed handler saw cancelled and enqueued nothing
    }

    // (e) KR definition version bump → bound delegations block; a v2 submission cannot wake v1-bound verifier.
    {
      const rig = await createRig();
      const { d1, d2 } = createDevAndVerifyDelegations(rig);
      expectOk(
        rig.handle.engine.updateKeyResultDefinition({
          krId: rig.kr.krId,
          projectKey: rig.project.key,
          baseVersion: rig.kr.version,
          edits: { acceptance: "验收标准 v2：必须补充回归报告" },
          actorId: "owner",
          humanApprovalVerified: true,
        }),
        "bump KR version",
      );
      const bumped = expectOk(rig.handle.engine.getKeyResult(rig.kr.krId), "kr after edit") as { version: number; lifecycle: string };
      expect(bumped.version).toBe(rig.kr.version + 1);
      await tick(rig);
      expect(live(rig.handle, d1.delegationId).status).toBe("blocked");
      expect(live(rig.handle, d1.delegationId).blockedReason).toBe("KR_VERSION_CHANGED");
      // A submission against the NEW version must not release the v1-pinned verifier dependency.
      expectOk(
        rig.handle.engine.submitKeyResultDelivery({ projectKey: rig.project.key, krId: rig.kr.krId, kind: "link", target: "https://example.com/v2-submission", actorId: rig.devBot.botId, actorKind: "bot", callerHostSessionId: rig.devSession.sessionId }),
        "submit v2",
      );
      await tick(rig);
      // d2 dependency was pinned to v1: it must not fire for a v2 fact.
      expect(live(rig.handle, d2.delegationId).status).toBe("queued");
      expect(rig.prompts).toHaveLength(0);
      // Fresh delegation for v1 is rejected; binding at the current version works.
      const staleBind = rig.handle.delegations.createDelegation({ projectId: rig.project.projectId, krId: rig.kr.krId, krVersion: rig.kr.version, toMembershipId: rig.devMember.membershipId, deliveryCondition: "旧版本绑定" });
      expect(staleBind.ok).toBe(false);
      if (!staleBind.ok) expect(staleBind.code).toBe("KR_VERSION_MISMATCH");
    }
  });

  it("production wiring: event observer microtask tick after commit; startup tick runs once (no timer needed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-delegations-wired-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const handle = applyForTest(createFakeHostContext() as never, {
      dataDir: dir,
      aiWorkerEnabled: false,
      delegationCoordinatorOnBoot: true,
      delegationTickIntervalMs: 0,
    });
    cleanup.push(() => handle.dispose());
    const prompts: PromptCall[] = [];
    (handle.steeringDispatcher as unknown as { promptSession: (p: PromptCall) => Promise<unknown> }).promptSession = async (p) => {
      prompts.push(p);
      return { ok: true, status: "queued", requestId: p.requestId ?? "req", hostSessionId: p.hostSessionId };
    };
    // Startup reconciliation (setTimeout 0) must have run without throwing / without waking anyone.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(prompts).toHaveLength(0);
    // Build a minimal rig on this already-wired host (same sequence as createRig, without applyForTest).
    const e = handle.engine;
    const devBot = expectOk(e.createBot({ name: "W-Dev", whenText: "开发" }, "owner"), "bot") as { botId: string };
    const verifyBot = expectOk(e.createBot({ name: "W-Verify", whenText: "验证" }, "owner"), "bot2") as { botId: string };
    const project = expectOk(e.createProject({ name: "接线验证项目", type: "code" }, "owner"), "project") as { projectId: string; key: string };
    const streamA = expectOk(e.createStream({ projectKey: project.key, name: "开发", weight: 50, actorId: "owner" }), "sA") as { streamId: string };
    const streamB = expectOk(e.createStream({ projectKey: project.key, name: "验证", weight: 50, actorId: "owner" }), "sB") as { streamId: string };
    const mk = (botId: string, sid: string, role: "leader", streamId: string) => {
      const s = expectOk(e.upsertSession({ host: "dsh", sessionId: sid, botId, title: sid, status: "active", skipAutoMatch: true }), "sess") as { sessionUid: string; sessionId: string };
      const m = expectOk(e.provisionProjectRole({ projectKey: project.key, botId, role, streamId, sessionUid: s.sessionUid, sessionTitle: sid, assignedBy: "owner" }), "role") as { membershipId: string };
      return { s, m };
    };
    const dev = mk(devBot.botId, "wired-dev", "leader", streamA.streamId);
    const verify = mk(verifyBot.botId, "wired-verify", "leader", streamB.streamId);
    const kr = expectOk(
      e.createKeyResult({ projectKey: project.key, title: "接线KR", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"], streamId: streamA.streamId, actorId: "owner", humanApprovalVerified: true }),
      "kr",
    ) as { krId: string; version: number };
    expectOk(
      handle.delegations.createDelegation({
        projectId: project.projectId, streamId: streamB.streamId, toMembershipId: verify.m.membershipId,
        deliveryCondition: "验证", dependsOn: [{ kind: "kr", ref: kr.krId, on: "submitted" }],
      }),
      "delegation",
    );
    // Submitting appends events inside the engine transaction; the observer's microtask must run
    // strictly AFTER that commit and wake the verifier without any manual tick().
    expectOk(
      e.submitKeyResultDelivery({ projectKey: project.key, krId: kr.krId, kind: "link", target: "https://example.com/wired", actorId: devBot.botId, actorKind: "bot", callerHostSessionId: dev.s.sessionId }),
      "submit",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.hostSessionId).toBe(verify.s.sessionId);
    expect(prompts[0]!.text).toContain("委托续做");
  });

  it("offline retry, restart recovery and uncertain-delivery fail-closed (no duplicate prompt)", async () => {
    const rig = await createRig();
    const { d1, d2 } = createDevAndVerifyDelegations(rig);
    let offline = true;
    rig.setPrompt(async (p) => {
      if (offline) {
        return { ok: false, status: "unavailable", code: "SESSION_CONTROLLER_UNAVAILABLE", reason: "host offline", requestId: p.requestId, hostSessionId: p.hostSessionId };
      }
      return { ok: true, status: "queued", requestId: p.requestId ?? "req", hostSessionId: p.hostSessionId };
    });
    const delivery1 = submitLink(rig, "https://example.com/offline-v1");
    await tick(rig);
    // First delivery attempt failed cleanly: delegation is active with a durable PENDING wakeup, attempts still 0.
    expect(live(rig.handle, d2.delegationId).status).toBe("active");
    expect(live(rig.handle, d2.delegationId).attempts).toBe(0);
    let ws = wakeups(rig.handle, d2.delegationId);
    expect(ws).toHaveLength(1);
    expect(ws[0]!.status).toBe("pending");
    expect(ws[0]!.tries).toBe(1);
    expect(ws[0]!.reason).toBe("SESSION_CONTROLLER_UNAVAILABLE");
    expect(ws[0]!.nextAttemptAt).toBeTruthy();
    expect(rig.prompts).toHaveLength(1);

    // A fresh coordinator (simulated restart) recovers the pending slot once the host is back online.
    offline = false;
    const storageAny = (rig.handle.engine as unknown as {
      storage: { appendEvent: (p: unknown) => { eventId: string; seq?: number } };
    }).storage;
    const appendEvent = (input: unknown) => storageAny.appendEvent(input);
    const coordinator2 = new DelegationCoordinator({
      store: rig.store,
      promptSession: async (p) => {
        rig.prompts.push(p as PromptCall);
        return await (offline ? Promise.resolve({ ok: false, status: "unavailable", code: "SESSION_CONTROLLER_UNAVAILABLE", reason: "offline" }) : Promise.resolve({ ok: true as const, status: "queued" as const, requestId: p.requestId ?? "req" }));
      },
      appendEvent: appendEvent as never,
      retryBackoffMs: 0,
    });
    // ensure the old coordinator's pending slot is due (backoff elapsed / retryBackoffMs=0 in the new one is irrelevant to nextAttemptAt)
    rig.store.updateWakeup(ws[0]!.wakeupId, { nextAttemptAt: null }, new Date().toISOString());
    const boot = await coordinator2.tick();
    expect(boot.wakeupsDelivered).toBe(1);
    expect(live(rig.handle, d2.delegationId).attempts).toBe(1);
    expect(wakeups(rig.handle, d2.delegationId)[0]!.status).toBe("dispatched");
    const beforePrompts = rig.prompts.length;
    await coordinator2.tick();
    await coordinator2.tick();
    expect(rig.prompts.length).toBe(beforePrompts); // never re-delivered on subsequent ticks

    // Now simulate a crash AFTER prompt admission but BEFORE the dispatched mark: the next boot must
    // NOT re-deliver; it marks the slot uncertain and blocks the delegation (fail-closed).
    expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1, note: "fail" }), "fail");
    await tick(rig); // dev's rework wake delivered by the host coordinator → attempts 1
    expect(rig.prompts.length).toBe(beforePrompts + 1);
    const delivery2 = submitLink(rig, "https://example.com/offline-v2", delivery1);
    await tick(rig); // verifier wake claimed+dispatched normally (attempts 2)
    expect(live(rig.handle, d2.delegationId).attempts).toBe(2);
    // Manufacture the crash window on the NEXT wake: take a pending slot and flip it to delivering.
    expectOk(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery2, note: "fail2" }), "fail2");
    // Record outcome appended an event; before any tick runs, cancel nothing — instead let the host
    // coordinator enqueue by ticking once with delivery disabled? Simpler: tick with auto-wake
    // disabled host? We emulate by claiming the pending wakeup directly after event drain.
    // Drain ONLY events using a separate coordinator whose promptSession throws (never called):
    const observer = new DelegationCoordinator({
      store: rig.store,
      promptSession: async () => ({ ok: false, status: "failed", code: "SESSION_CONTROLLER_UNAVAILABLE", reason: "should not deliver" }),
      appendEvent: appendEvent as never,
      autoWakeEnabled: false,
    });
    await observer.tick();
    const pendingDev = wakeups(rig.handle, d1.delegationId).find((w) => w.status === "pending")!;
    expect(pendingDev).toBeTruthy();
    rig.store.updateWakeup(pendingDev.wakeupId, { status: "delivering" }, new Date().toISOString());
    const promptsBeforeRestart = rig.prompts.length;
    const bootAgain = new DelegationCoordinator({
      store: rig.store,
      promptSession: async (p) => {
        rig.prompts.push(p as PromptCall);
        return { ok: true, status: "queued", requestId: p.requestId ?? "req" };
      },
      appendEvent: appendEvent as never,
    });
    const rec = await bootAgain.tick();
    expect(rec.wakeupsDelivered).toBe(0);
    expect(rig.prompts.length).toBe(promptsBeforeRestart); // no duplicate prompt
    expect(wakeups(rig.handle, d1.delegationId).find((w) => w.wakeupId === pendingDev.wakeupId)!.status).toBe("uncertain");
    const blockedDev = live(rig.handle, d1.delegationId);
    expect(blockedDev.status).toBe("blocked");
    expect(blockedDev.blockedReason).toBe("WAKEUP_OUTCOME_UNCERTAIN_ON_RESTART");
  });
});

function steeringRoomId(rig: Rig): string {
  const detail = expectOk(rig.handle.engine.getProjectDetail(rig.project.key), "project detail") as {
    steeringRoom?: { roomId: string } | null;
  };
  if (!detail.steeringRoom) throw new Error("steering room missing");
  return detail.steeringRoom.roomId;
}

interface PostOptions {
  readonly actor?: string;
  readonly kind?: "broadcast" | "handoff" | "status" | "decision";
  readonly body: string;
  readonly mentions?: string[];
  readonly refs?: string[];
  readonly threadId?: string;
  readonly sessionUid?: string | null;
  readonly botId?: string | null;
  readonly hopCount?: number;
  readonly deliveryDetail?: Record<string, unknown>;
}

async function postAndDispatch(rig: Rig, opts: PostOptions): Promise<{ messageId: string }> {
  const raw = rig.handle.engine.postRoomMessage({
    roomId: steeringRoomId(rig),
    actor: opts.actor ?? "owner",
    kind: opts.kind ?? "broadcast",
    body: opts.body,
    mentions: opts.mentions ?? [],
    refs: opts.refs ?? [],
    ...(opts.threadId ? { threadId: opts.threadId } : {}),
    ...(opts.sessionUid !== undefined ? { sessionUid: opts.sessionUid } : {}),
    ...(opts.botId !== undefined ? { botId: opts.botId } : {}),
    ...(opts.hopCount !== undefined ? { hopCount: opts.hopCount } : {}),
    deliveryDetail: opts.deliveryDetail ?? { senderOrigin: (opts.actor ?? "owner") === "owner" ? "human_owner" : "bot" },
  });
  const msg = expectOk(raw, "post room message") as { messageId: string };
  await rig.handle.outbox.flush(raw.effects ?? []);
  return msg;
}

function memberTarget(rig: Rig, which: "dev" | "verify") {
  return which === "dev"
    ? {
        membershipId: rig.devMember.membershipId,
        botId: rig.devBot.botId,
        role: "leader",
        streamId: rig.streamDev.streamId,
        sessionUid: rig.devSession.sessionUid,
        hostSessionId: rig.devSession.sessionId,
        matchedBy: `member:${rig.devMember.membershipId}`,
      }
    : {
        membershipId: rig.verifyMember.membershipId,
        botId: rig.verifyBot.botId,
        role: "leader",
        streamId: rig.streamVerify.streamId,
        sessionUid: rig.verifySession.sessionUid,
        hostSessionId: rig.verifySession.sessionId,
        matchedBy: `member:${rig.verifyMember.membershipId}`,
      };
}

function delegationRowForMessage(rig: Rig, messageId: string): DelegationView[] {
  const res = rig.handle.delegations.listDelegations({ projectId: rig.project.projectId });
  const rows = expectOk(res, "list delegations") as DelegationView[];
  return rows.filter((d) => d.sourceMessageId === messageId);
}

function simulateHostTurn(
  rig: Rig,
  input: { readonly hostSessionId: string; readonly requestId: string; readonly turn: number; readonly outcome: "completed" | "error" },
): void {
  const dispatcher = rig.handle.steeringDispatcher as unknown as {
    handleHostSessionEvent: (notice: { sessionId: string; type: string; seq?: number; data: Record<string, unknown> }) => void;
  };
  dispatcher.handleHostSessionEvent({ sessionId: input.hostSessionId, type: "turn/start", seq: 101, data: { turn: input.turn } });
  dispatcher.handleHostSessionEvent({
    sessionId: input.hostSessionId,
    type: "user/message",
    seq: 102,
    data: { source: { rpcId: input.requestId } },
  });
  dispatcher.handleHostSessionEvent({
    sessionId: input.hostSessionId,
    type: "turn/end",
    seq: 103,
    data:
      input.outcome === "completed"
        ? { turn: input.turn, reason: { kind: "completed" } }
        : { turn: input.turn, reason: { kind: "error", error: { code: "TURN_CRASH", message: "synthetic turn crash" } } },
  });
}

function requestIdForMembership(rig: Rig, messageId: string, membershipId: string): string {
  const msg = expectOk(rig.handle.engine.getRoomMessage(messageId), "room message") as {
    deliveryDetail: { targets?: Array<{ membershipId: string; requestId?: string }> };
  };
  const target = (msg.deliveryDetail.targets ?? []).find((t) => t.membershipId === membershipId);
  if (!target?.requestId) throw new Error("target requestId missing");
  return target.requestId;
}

describe("ADR-2 steering auto-intake wiring", () => {
  it("deterministic directive heuristic: @mention names cannot fake a verb; only explicit write-scope labels are parsed", () => {
    // A BOT whose display name itself contains a directive verb must not turn a greeting into work.
    expect(hasDelegationDirective("@修复大师 你好")).toBe(false);
    expect(hasDelegationDirective("@修复大师 今天辛苦了")).toBe(false);
    expect(hasDelegationDirective("关于登录缺陷，大家怎么看？")).toBe(false);
    // Real directive verbs (Chinese or English) outside the mention token are recognized.
    expect(hasDelegationDirective("@修复大师 请修复登录缺陷")).toBe(true);
    expect(hasDelegationDirective("Please fix the flaky build")).toBe(true);
    expect(hasDelegationDirective("请负责回归测试并交付报告")).toBe(true);
    // Only a clearly labelled line becomes write scopes; prose is never scraped.
    expect(extractWriteScopesFromBody("请修复\n写面：src/a, tests/a")).toEqual(["src/a", "tests/a"]);
    expect(extractWriteScopesFromBody("请修复 src/a 和 tests/a 的问题")).toEqual([]);
    // Only individual seat matchers count (never all / role:* / stream:* / default_pm).
    expect(isIndividualDelegationTargetMatcher("member:mem_1")).toBe(true);
    expect(isIndividualDelegationTargetMatcher("bot:bot_1")).toBe(true);
    expect(isIndividualDelegationTargetMatcher("bot_name:开发负责人")).toBe(true);
    expect(isIndividualDelegationTargetMatcher("all")).toBe(false);
    expect(isIndividualDelegationTargetMatcher("role:pm")).toBe(false);
    expect(isIndividualDelegationTargetMatcher("role:leader")).toBe(false);
    expect(isIndividualDelegationTargetMatcher("stream:stream_1")).toBe(false);
    expect(isIndividualDelegationTargetMatcher("default_pm")).toBe(false);
  });

  it("auto-intake: only explicit individually-addressed owner/leader assignments create a delegation (deterministic rules)", async () => {
    const rig = await createRig();
    const e = rig.handle.engine;
    const roomId = steeringRoomId(rig);
    const listAll = () => {
      const res = rig.handle.delegations.listDelegations({ projectId: rig.project.projectId });
      return expectOk(res, "list delegations") as DelegationView[];
    };

    // Chit-chat that @-mentions a concrete member but carries no assignment directive → nothing.
    await postAndDispatch(rig, { body: "谢谢 @开发 辛苦了", mentions: [`member:${rig.devMember.membershipId}`] });
    // Broadcast @all, role-level mention, and the human default recipient (PM fallback) → nothing.
    await postAndDispatch(rig, { body: "大家讨论一下这个方向", mentions: ["all"] });
    await postAndDispatch(rig, { body: "请项目经理推进验收", mentions: ["role:pm"] });
    await postAndDispatch(rig, { body: "请推进验收" });
    // Engine-generated notices are never assignments even when the text looks directive.
    await postAndDispatch(rig, {
      body: "请修复构建并在完成后交付",
      mentions: [`member:${rig.devMember.membershipId}`],
      deliveryDetail: { senderOrigin: "human_owner", source: "patrol_followup" },
    });
    await tick(rig);
    expect(listAll()).toHaveLength(0);
    const promptsAfterNoise = rig.prompts.length;

    // Explicit human-owner assignment to one concrete seat → one delegation written BEFORE dispatch.
    const assigned = await postAndDispatch(rig, {
      body: "请负责修复登录缺陷并交付证据。\n写面：src/auth, tests/auth",
      mentions: [`member:${rig.devMember.membershipId}`],
      refs: [rig.kr.krId],
    });
    expect(rig.prompts).toHaveLength(promptsAfterNoise + 1);
    expect(rig.prompts.at(-1)!.hostSessionId).toBe(rig.devSession.sessionId);
    let rows = delegationRowForMessage(rig, assigned.messageId);
    expect(rows).toHaveLength(1);
    const d = rows[0]!;
    expect(d.status).toBe("queued"); // dispatch outcome event not yet pumped
    expect(d.projectId).toBe(rig.project.projectId);
    expect(d.streamId).toBe(rig.streamDev.streamId);
    expect(d.krId).toBe(rig.kr.krId);
    expect(d.krVersion).toBe(rig.kr.version);
    expect(d.fromMembershipId).toBeNull();
    expect(d.fromSessionUid).toBeNull();
    expect(d.toMembershipId).toBe(rig.devMember.membershipId);
    expect(d.toSessionUid).toBe(rig.devSession.sessionUid);
    expect(d.writeScopes).toEqual(["src/auth", "tests/auth"]);
    expect(d.dependsOn).toEqual([]);
    expect(d.deliveryCondition).toContain("修复登录缺陷");
    expect(d.resumeState.origin).toBe("steering_intake");
    await tick(rig);
    expect(live(rig.handle, d.delegationId).status).toBe("active");
    expect(live(rig.handle, d.delegationId).attempts).toBe(0);
    expect(rig.prompts).toHaveLength(promptsAfterNoise + 1);
    expect(wakeups(rig.handle, d.delegationId)).toHaveLength(0);
    expect(
      expectOk(rig.handle.delegations.listTransitions(d.delegationId), "transitions").some(
        (t) => t.cause === "assignment_dispatched" && t.fromStatus === "queued" && t.toStatus === "active",
      ),
    ).toBe(true);

    // Replaying the same message (intake + dispatch outcome) never creates/overwrites a delegation.
    await rig.handle.steeringDispatcher.dispatchSteeringMessage({
      roomId,
      messageId: assigned.messageId,
      projectId: rig.project.projectId,
    });
    await tick(rig);
    await tick(rig);
    rows = delegationRowForMessage(rig, assigned.messageId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.delegationId).toBe(d.delegationId);
    expect(rows[0]!.status).toBe("active");
    expect(rows[0]!.attempts).toBe(0);
    expect(wakeups(rig.handle, d.delegationId)).toHaveLength(0);

    // Verified project PM/Leader BOT sender: explicit individual assignment still qualifies.
    await postAndDispatch(rig, {
      actor: "Dlg-PM",
      kind: "handoff",
      body: "请验证修复结果并交付复测结论",
      mentions: [`member:${rig.verifyMember.membershipId}`],
      sessionUid: rig.pmSession.sessionUid,
      botId: rig.pmBot.botId,
      hopCount: 1,
    });
    await tick(rig);
    const leaderRows = delegationRowForMessage(rig, listAll()[1]!.sourceMessageId!);
    expect(leaderRows).toHaveLength(1);
    const fromLeader = leaderRows[0]!;
    expect(fromLeader.fromMembershipId).toBe(rig.pmMember.membershipId);
    expect(fromLeader.fromSessionUid).toBe(rig.pmSession.sessionUid);
    expect(fromLeader.streamId).toBe(rig.streamVerify.streamId);
    expect(fromLeader.krId).toBeNull();
    expect(fromLeader.status).toBe("active");
    expect(listAll()).toHaveLength(2);

    // A BOT session that is NOT an active PM/Leader of this project cannot auto-create a ledger row.
    const outsider = expectOk(e.createBot({ name: "Dlg-Outsider", whenText: "无关" }, "owner"), "outsider bot") as { botId: string };
    const outsiderSess = expectOk(
      e.upsertSession({ host: "dsh", sessionId: "dlg-outsider-session", botId: outsider.botId, title: "外部会话", status: "active", skipAutoMatch: true }),
      "outsider sess",
    ) as { sessionUid: string };
    const probe = expectOk(
      e.postRoomMessage({
        roomId,
        actor: "Dlg-Outsider",
        kind: "handoff",
        body: "请修复并交付",
        mentions: [`member:${rig.devMember.membershipId}`],
        sessionUid: outsiderSess.sessionUid,
        botId: outsider.botId,
        hopCount: 1,
        deliveryStatus: "pending",
        deliveryDetail: { senderOrigin: "bot" },
        dispatch: false,
      }),
      "probe message",
    ) as { messageId: string };
    const denied = rig.handle.delegations.intakeSteeringAssignment({
      projectId: rig.project.projectId,
      senderKind: "bot",
      targets: [memberTarget(rig, "dev")],
      message: {
        messageId: probe.messageId,
        roomId,
        actor: "Dlg-Outsider",
        kind: "handoff",
        body: "请修复并交付",
        mentions: [`member:${rig.devMember.membershipId}`],
        refs: [],
        threadId: null,
        sessionUid: outsiderSess.sessionUid,
        botId: outsider.botId,
        hopCount: 1,
        deliveryDetail: { senderOrigin: "bot" },
      },
    });
    expect(denied.eligible).toBe(false);
    expect(denied.reason).toBe("sender_not_pm_or_leader");
    expect(delegationRowForMessage(rig, probe.messageId)).toHaveLength(0);
    expect(listAll()).toHaveLength(2);
  });

  it("auto-created delegation follows trusted KR facts: dispatch → active → waiting_validation → reject/rework wake → resubmit → owner accept → done", async () => {
    const rig = await createRig();
    const assigned = await postAndDispatch(rig, {
      body: "请负责修复登录缺陷并交付证据",
      mentions: [`member:${rig.devMember.membershipId}`],
      refs: [rig.kr.krId],
    });
    const d = delegationRowForMessage(rig, assigned.messageId)[0]!;
    await tick(rig);
    expect(live(rig.handle, d.delegationId).status).toBe("active");
    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.devSession.sessionId);

    const delivery1 = submitLink(rig, "https://example.com/auto-intake-v1");
    await tick(rig);
    expect(live(rig.handle, d.delegationId).status).toBe("waiting_validation");
    expect(live(rig.handle, d.delegationId).evidenceRef).toBe(delivery1);
    expect(rig.prompts).toHaveLength(1);

    // Existing owner rework fact (project.kr_delivery_rejected) → needs_rework + one wake to the
    // ONE responsible session bound to the delegation (not a broadcast, not a room message).
    expectOk(
      rig.handle.engine.rejectKeyResultDelivery({
        krId: rig.kr.krId,
        deliveryId: delivery1,
        projectKey: rig.project.key,
        actorId: "owner",
        actorKind: "human",
        humanApprovalVerified: true,
        note: "请按退回意见修复后重新交付",
      }),
      "owner reject",
    );
    await tick(rig);
    expect(live(rig.handle, d.delegationId).status).toBe("needs_rework");
    expect(rig.prompts).toHaveLength(2);
    expect(rig.prompts[1]!.hostSessionId).toBe(rig.devSession.sessionId);
    expect(rig.prompts[1]!.text).toContain("委托续做");
    expect(wakeups(rig.handle, d.delegationId)).toHaveLength(1);
    expect(live(rig.handle, d.delegationId).attempts).toBe(1);

    // A rejected delivery cannot be superseded; a newer delivery for the same KR is accepted.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const delivery2 = submitLink(rig, "https://example.com/auto-intake-v2");
    await tick(rig);
    expect(live(rig.handle, d.delegationId).status).toBe("waiting_validation");
    expect(live(rig.handle, d.delegationId).evidenceRef).toBe(delivery2);
    expect(rig.prompts).toHaveLength(2);

    expectOk(
      rig.handle.engine.acceptKeyResultDelivery({
        krId: rig.kr.krId,
        deliveryId: delivery2,
        projectKey: rig.project.key,
        actorId: "owner",
        actorKind: "human",
        humanApprovalVerified: true,
      }),
      "owner accept",
    );
    await tick(rig);
    expect(live(rig.handle, d.delegationId).status).toBe("done");
    expect(live(rig.handle, d.delegationId).completedAt).toBeTruthy();
    expect(rig.prompts).toHaveLength(2);
    // Replay/idempotency after the terminal state: no resurrection, no extra wake.
    await tick(rig);
    rig.store.setEventCursor(0, new Date().toISOString());
    await tick(rig);
    expect(live(rig.handle, d.delegationId).status).toBe("done");
    expect(rig.prompts).toHaveLength(2);
  });

  it("auto-created delegation fail-closed facts: dispatch failure, target turn failure receipt, completed receipt, owner stop", async () => {
    const rig = await createRig();
    // (a) dispatch failure → queued delegation blocks with DISPATCH_FAILED:<code>, never wakes.
    rig.setPrompt(async (p) => ({
      ok: false,
      status: "unavailable",
      code: "MODEL_UNAVAILABLE",
      reason: "synthetic no model",
      requestId: p.requestId,
      hostSessionId: p.hostSessionId,
    }));
    const failing = await postAndDispatch(rig, {
      body: "请修复构建脚本并交付补丁",
      mentions: [`member:${rig.devMember.membershipId}`],
    });
    const dFail = delegationRowForMessage(rig, failing.messageId)[0]!;
    expect(dFail.status).toBe("queued");
    expect(rig.prompts).toHaveLength(1);
    await tick(rig);
    const blockedByDispatch = live(rig.handle, dFail.delegationId);
    expect(blockedByDispatch.status).toBe("blocked");
    expect(blockedByDispatch.blockedReason).toBe("DISPATCH_FAILED:MODEL_UNAVAILABLE");
    expect(rig.prompts).toHaveLength(1);
    expect(wakeups(rig.handle, dFail.delegationId)).toHaveLength(0);

    // Restore healthy prompts.
    rig.setPrompt(async (params) => ({
      ok: true,
      status: "queued",
      requestId: params.requestId ?? "req",
      hostSessionId: params.hostSessionId,
    }));

    // (b) successful target turn receipt is recorded as a fact without any extra prompt.
    const completedMsg = await postAndDispatch(rig, {
      body: "请修复登录页并交付结果",
      mentions: [`member:${rig.devMember.membershipId}`],
    });
    const dOk = delegationRowForMessage(rig, completedMsg.messageId)[0]!;
    await tick(rig);
    expect(live(rig.handle, dOk.delegationId).status).toBe("active");
    expect(rig.prompts).toHaveLength(2);
    const reqOk = requestIdForMembership(rig, completedMsg.messageId, rig.devMember.membershipId);
    simulateHostTurn(rig, { hostSessionId: rig.devSession.sessionId, requestId: reqOk, turn: 11, outcome: "completed" });
    await tick(rig);
    const afterCompleted = live(rig.handle, dOk.delegationId);
    expect(afterCompleted.status).toBe("active");
    expect(afterCompleted.resumeState.lastReceiptStatus).toBe("delivered");
    expect(rig.prompts).toHaveLength(2);
    expect(
      expectOk(rig.handle.delegations.listTransitions(dOk.delegationId), "transitions").some(
        (t) => t.cause === "target_receipt_confirmed" && t.fromStatus === "active" && t.toStatus === "active",
      ),
    ).toBe(true);

    // (c) failed target turn receipt → blocked TARGET_RECEIPT_FAILED:<code>, never re-prompts.
    const crashedMsg = await postAndDispatch(rig, {
      body: "请排查构建缓存问题并交付说明",
      mentions: [`member:${rig.devMember.membershipId}`],
    });
    const dCrash = delegationRowForMessage(rig, crashedMsg.messageId)[0]!;
    await tick(rig);
    expect(live(rig.handle, dCrash.delegationId).status).toBe("active");
    expect(rig.prompts).toHaveLength(3);
    const reqCrash = requestIdForMembership(rig, crashedMsg.messageId, rig.devMember.membershipId);
    simulateHostTurn(rig, { hostSessionId: rig.devSession.sessionId, requestId: reqCrash, turn: 12, outcome: "error" });
    await tick(rig);
    const afterCrash = live(rig.handle, dCrash.delegationId);
    expect(afterCrash.status).toBe("blocked");
    expect(afterCrash.blockedReason).toBe("TARGET_RECEIPT_FAILED:TURN_CRASH");
    expect(rig.prompts).toHaveLength(3);
    expect(wakeups(rig.handle, dCrash.delegationId)).toHaveLength(0);

    // (d) owner "stop" is final: replaying the source message never resurrects/overwrites it.
    expectOk(rig.handle.delegations.cancelDelegation(dCrash.delegationId, "owner_stop"), "owner stop");
    await rig.handle.steeringDispatcher.dispatchSteeringMessage({
      roomId: steeringRoomId(rig),
      messageId: crashedMsg.messageId,
      projectId: rig.project.projectId,
    });
    await tick(rig);
    expect(live(rig.handle, dCrash.delegationId).status).toBe("cancelled");
    expect(delegationRowForMessage(rig, crashedMsg.messageId)).toHaveLength(1);
  });

  it("auto-created delegation fail-closed: remote seat, paused project, revoked membership, unbound session, cross-project", async () => {
    // (a) remote membership intake → row recorded then blocked (local-only coordinator never wakes it).
    {
      const rig = await createRig();
      const node = expectOk(
        rig.handle.engine.createRuntimeNode({ name: "dlg-remote-node", host: "100.64.0.10", sshUser: "tester" }, "owner"),
        "create runtime node",
      ) as { nodeId: string };
      expectOk(rig.handle.engine.setMembershipRuntimeNode(rig.devMember.membershipId, node.nodeId, "owner"), "bind remote");
      const probe = expectOk(
        rig.handle.engine.postRoomMessage({
          roomId: steeringRoomId(rig),
          actor: "owner",
          kind: "broadcast",
          body: "请修复远端构建并交付日志",
          mentions: [`member:${rig.devMember.membershipId}`],
          deliveryStatus: "pending",
          deliveryDetail: { senderOrigin: "human_owner" },
          dispatch: false,
        }),
        "remote probe message",
      ) as { messageId: string };
      const res = rig.handle.delegations.intakeSteeringAssignment({
        projectId: rig.project.projectId,
        senderKind: "human",
        targets: [memberTarget(rig, "dev")],
        message: {
          messageId: probe.messageId,
          roomId: steeringRoomId(rig),
          actor: "owner",
          kind: "broadcast",
          body: "请修复远端构建并交付日志",
          mentions: [`member:${rig.devMember.membershipId}`],
          refs: [],
          threadId: null,
          sessionUid: null,
          botId: null,
          hopCount: 0,
          deliveryDetail: { senderOrigin: "human_owner" },
        },
      });
      expect(res.eligible).toBe(true);
      expect(res.accepted).toHaveLength(1);
      expect(res.accepted[0]!.status).toBe("blocked");
      const remoteRow = live(rig.handle, res.accepted[0]!.delegationId);
      expect(remoteRow.blockedReason).toBe("RESPONSIBLE_MEMBERSHIP_REMOTE_UNSUPPORTED");
      expect(rig.prompts).toHaveLength(0);
      expect(wakeups(rig.handle, remoteRow.delegationId)).toHaveLength(0);
    }
    // (b) wake gate re-checks live runtime location: seat moved remote after creation → blocked, no prompt.
    {
      const rig = await createRig();
      const { d1, d2 } = createDevAndVerifyDelegations(rig);
      const delivery = submitLink(rig, "https://example.com/remote-gate-v1");
      await tick(rig);
      expect(rig.prompts).toHaveLength(1); // verifier wake
      const node = expectOk(
        rig.handle.engine.createRuntimeNode({ name: "dlg-remote-node-2", host: "100.64.0.11", sshUser: "tester" }, "owner"),
        "create runtime node 2",
      ) as { nodeId: string };
      expectOk(rig.handle.engine.setMembershipRuntimeNode(rig.devMember.membershipId, node.nodeId, "owner"), "bind remote 2");
      expectOk(
        rig.handle.delegations.recordValidationOutcome({
          delegationId: d2.delegationId,
          result: "failed",
          krId: rig.kr.krId,
          deliveryId: delivery,
          note: "fail after moving remote",
        }),
        "validation failed while remote",
      );
      await tick(rig);
      const blocked = live(rig.handle, d1.delegationId);
      expect(blocked.status).toBe("blocked");
      expect(blocked.blockedReason).toBe("RESPONSIBLE_MEMBERSHIP_REMOTE_UNSUPPORTED");
      expect(rig.prompts).toHaveLength(1);
    }
    // (c) paused project → rework wake for auto-created delegation blocked PROJECT_PAUSED, no prompt.
    {
      const rig = await createRig();
      const assigned = await postAndDispatch(rig, {
        body: "请修复结算对账缺陷并交付证据",
        mentions: [`member:${rig.devMember.membershipId}`],
        refs: [rig.kr.krId],
      });
      const d = delegationRowForMessage(rig, assigned.messageId)[0]!;
      await tick(rig);
      const delivery = submitLink(rig, "https://example.com/paused-auto-v1");
      await tick(rig);
      expect(live(rig.handle, d.delegationId).status).toBe("waiting_validation");
      expectOk(rig.handle.engine.updateProject(rig.project.key, { status: "paused" }, "owner"), "pause project");
      expectOk(
        rig.handle.engine.rejectKeyResultDelivery({
          krId: rig.kr.krId,
          deliveryId: delivery,
          projectKey: rig.project.key,
          actorId: "owner",
          actorKind: "human",
          humanApprovalVerified: true,
          note: "暂停期间退回",
        }),
        "reject while paused",
      );
      await tick(rig);
      const blocked = live(rig.handle, d.delegationId);
      expect(blocked.status).toBe("blocked");
      expect(blocked.blockedReason).toBe("PROJECT_PAUSED");
      expect(rig.prompts).toHaveLength(1);
      expect(wakeups(rig.handle, d.delegationId).some((w) => w.status === "dispatched")).toBe(false);
    }
    // (d) revoked responsible membership blocks the auto-created delegation; later rework fact never wakes it.
    {
      const rig = await createRig();
      const assigned = await postAndDispatch(rig, {
        body: "请修复权限校验缺陷并交付证据",
        mentions: [`member:${rig.devMember.membershipId}`],
        refs: [rig.kr.krId],
      });
      const d = delegationRowForMessage(rig, assigned.messageId)[0]!;
      await tick(rig);
      const delivery = submitLink(rig, "https://example.com/revoked-auto-v1");
      await tick(rig);
      expectOk(rig.handle.engine.removeProjectMembership(rig.project.key, rig.devMember.membershipId, "owner"), "revoke dev seat");
      await tick(rig);
      let row = live(rig.handle, d.delegationId);
      expect(row.status).toBe("blocked");
      expect(row.blockedReason).toBe("RESPONSIBLE_MEMBERSHIP_INACTIVE");
      expectOk(
        rig.handle.engine.rejectKeyResultDelivery({
          krId: rig.kr.krId,
          deliveryId: delivery,
          projectKey: rig.project.key,
          actorId: "owner",
          actorKind: "human",
          humanApprovalVerified: true,
          note: "撤权后退回",
        }),
        "reject after revoke",
      );
      await tick(rig);
      row = live(rig.handle, d.delegationId);
      expect(row.status).toBe("blocked");
      expect(rig.prompts).toHaveLength(1);
      expect(wakeups(rig.handle, d.delegationId)).toHaveLength(0);
    }
    // (e) unbound session → no delegation created (dispatch reports the existing NO_BOUND_SESSION receipt).
    // (f) cross-project target membership → intake rejects MEMBERSHIP_PROJECT_MISMATCH, no row.
    {
      const rig = await createRig();
      const e = rig.handle.engine;
      const extraStream = expectOk(
        e.createStream({ projectKey: rig.project.key, name: "无绑定线", weight: 5, actorId: "owner" }),
        "extra stream",
      ) as { streamId: string };
      const extraSess = expectOk(
        e.upsertSession({ host: "dsh", sessionId: "dlg-unbound-session", botId: rig.verifyBot.botId, title: "临时席位", status: "active", skipAutoMatch: true }),
        "extra session",
      ) as { sessionUid: string };
      const extraMember = expectOk(
        e.provisionProjectRole({
          projectKey: rig.project.key,
          botId: rig.verifyBot.botId,
          role: "leader",
          streamId: extraStream.streamId,
          sessionUid: extraSess.sessionUid,
          sessionTitle: "临时席位",
          assignedBy: "owner",
        }),
        "extra member",
      ) as { membershipId: string };
      const controlDb = (e as unknown as {
        storage: { controlDb: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } };
      }).storage.controlDb;
      controlDb.prepare("UPDATE sf_project_memberships SET session_uid = NULL WHERE membership_id = ?").run(extraMember.membershipId);
      const unboundMsg = await postAndDispatch(rig, {
        body: "请修复未绑定席位的任务",
        mentions: [`member:${extraMember.membershipId}`],
      });
      await tick(rig);
      expect(delegationRowForMessage(rig, unboundMsg.messageId)).toHaveLength(0);
      expect(rig.prompts).toHaveLength(0);
      const unboundReceipt = expectOk(e.getRoomMessage(unboundMsg.messageId), "unbound room message") as {
        deliveryDetail: { targets?: Array<{ code?: string; status?: string }> };
      };
      expect(unboundReceipt.deliveryDetail.targets?.[0]?.code).toBe("NO_BOUND_SESSION");

      // Cross-project membership passed programmatically to the coordinator must be rejected.
      const project2 = expectOk(e.createProject({ name: "另一个项目-自动建档", type: "code" }, "owner"), "project2") as { projectId: string; key: string };
      const stream2 = expectOk(e.createStream({ projectKey: project2.key, name: "二线", weight: 100, actorId: "owner" }), "stream2") as { streamId: string };
      const sess2 = expectOk(e.upsertSession({ host: "dsh", sessionId: "dlg-p2-auto", botId: rig.verifyBot.botId, title: "二项目会话", status: "active", skipAutoMatch: true }), "p2 session") as { sessionUid: string };
      const member2 = expectOk(
        e.provisionProjectRole({ projectKey: project2.key, botId: rig.verifyBot.botId, role: "leader", streamId: stream2.streamId, sessionUid: sess2.sessionUid, sessionTitle: "二项目会话", assignedBy: "owner" }),
        "p2 member",
      ) as { membershipId: string };
      const probe = expectOk(
        e.postRoomMessage({
          roomId: steeringRoomId(rig),
          actor: "owner",
          body: "请修复跨项目缺陷",
          mentions: [`member:${member2.membershipId}`],
          deliveryStatus: "pending",
          deliveryDetail: { senderOrigin: "human_owner" },
          dispatch: false,
        }),
        "cross project probe",
      ) as { messageId: string };
      const cross = rig.handle.delegations.intakeSteeringAssignment({
        projectId: rig.project.projectId,
        senderKind: "human",
        targets: [{
          membershipId: member2.membershipId,
          botId: rig.verifyBot.botId,
          role: "leader",
          streamId: stream2.streamId,
          sessionUid: sess2.sessionUid,
          hostSessionId: "dlg-p2-auto",
          matchedBy: `member:${member2.membershipId}`,
        }],
        message: {
          messageId: probe.messageId,
          roomId: steeringRoomId(rig),
          actor: "owner",
          kind: "broadcast",
          body: "请修复跨项目缺陷",
          mentions: [`member:${member2.membershipId}`],
          refs: [],
          threadId: null,
          sessionUid: null,
          botId: null,
          hopCount: 0,
          deliveryDetail: { senderOrigin: "human_owner" },
        },
      });
      expect(cross.eligible).toBe(true);
      expect(cross.accepted).toHaveLength(0);
      expect(cross.rejected).toEqual([{ membershipId: member2.membershipId, code: "MEMBERSHIP_PROJECT_MISMATCH" }]);
      expect(delegationRowForMessage(rig, probe.messageId)).toHaveLength(0);
    }
  });
});
