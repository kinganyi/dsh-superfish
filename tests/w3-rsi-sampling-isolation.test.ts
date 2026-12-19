/**
 * Wave-3 / ADR-4 regressions — silent real-outcome sampling, runtime/evolution isolation,
 * self-referential corpus filtering and the analysis budget brake.
 *
 * Every test runs against a throwaway data dir with the real `applyForTest` runtime + migrations.
 * The tests are written to fail on the pre-fix code:
 *  - KR accept/reject previously wrote no outcome samples at all;
 *  - delegation settlement wrote no outcome samples;
 *  - analysis tools/storage silently marked any project-bound session `is_analyst=1`;
 *  - `dsh-adapter` ingested SuperFish's own `[SuperFish …]` / `sf-*` messages as human dialogue;
 *  - `AnalysisRunner` ignored `sf_ai_budget`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyForTest,
  buildAnalysisToolDefinitions,
  extractDshLiveEvent,
  type SuperfishRuntimeHandle,
} from "../src/host/index.ts";
import {
  SILENT_OUTCOME_ACTOR_ID,
  SILENT_OUTCOME_SETTING_KEY,
  sampleSilentOutcomes,
} from "../src/domain/outcome-sampling.ts";
import type { DelegationView } from "../src/domain/delegations.ts";

type Listener = (...args: unknown[]) => unknown;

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

function newHandle(): SuperfishRuntimeHandle {
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-rsi-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const handle = applyForTest(createFakeHostContext() as never, { dataDir: dir, aiWorkerEnabled: false });
  cleanup.push(() => handle.dispose());
  return handle;
}

function expectOk<T>(res: { ok: boolean; data?: T; code?: string; message?: string }, label: string): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

interface ControlDbLike {
  prepare(sql: string): {
    all(...args: unknown[]): Array<Record<string, unknown>>;
    get(...args: unknown[]): Record<string, unknown> | undefined;
    run(...args: unknown[]): unknown;
  };
}
function controlDb(handle: SuperfishRuntimeHandle): ControlDbLike {
  return (handle.engine as unknown as { storage: { controlDb: ControlDbLike } }).storage.controlDb;
}
function sampleRows(handle: SuperfishRuntimeHandle, functionId: string): Array<Record<string, unknown>> {
  return controlDb(handle)
    .prepare("SELECT * FROM sf_function_outcome_samples WHERE function_id = ? ORDER BY observed_at ASC, sample_id ASC")
    .all(functionId);
}

interface TestBot { botId: string }
interface TestFunction { functionId: string; currentRevisionId: string }
interface TestProject { projectId: string; key: string; name: string }
interface TestSession { sessionUid: string; sessionId: string }
interface TestKr { krId: string; version: number }

function makeBot(handle: SuperfishRuntimeHandle, name: string): TestBot {
  return expectOk(
    handle.engine.createBot({ name, whenText: "Wave-3 静默采样与隔离测试" }, "owner"),
    `create bot ${name}`,
  ) as TestBot;
}

function makePublishedFunction(handle: SuperfishRuntimeHandle, slug: string, name: string): TestFunction {
  return expectOk(
    handle.engine.createFunction(
      {
        slug,
        name,
        summary: "Wave-3 静默结果采样测试职能",
        level: "L2",
        status: "published",
        covers: ["交付"],
        doesNotCover: ["不负责最终验收"],
        body: "先核对交付证据是否真实一致，再执行约定步骤并记录可核对的结果。",
      },
      "owner",
    ),
    `create published function ${slug}`,
  ) as TestFunction;
}

function mount(handle: SuperfishRuntimeHandle, botId: string, functionId: string): void {
  expectOk(handle.engine.mountBotFunction(botId, functionId, "Wave-3 采样挂载", "owner"), "mount function");
}

function makeProject(handle: SuperfishRuntimeHandle, name: string): TestProject {
  return expectOk(
    handle.engine.createProject({ name, type: "code" }, "owner"),
    `create project ${name}`,
  ) as TestProject;
}

function makeBoundPm(handle: SuperfishRuntimeHandle, projectKey: string, bot: TestBot, sessionId: string): TestSession {
  const sess = expectOk(
    handle.engine.upsertSession({
      host: "dsh",
      sessionId,
      botId: bot.botId,
      title: `${sessionId} 业务会话`,
      status: "active",
      skipAutoMatch: true,
    }),
    `upsert session ${sessionId}`,
  ) as TestSession;
  expectOk(
    handle.engine.provisionProjectRole({
      projectKey,
      botId: bot.botId,
      role: "pm",
      sessionUid: sess.sessionUid,
      sessionTitle: "项目经理会话",
      assignedBy: "owner",
    }),
    "provision pm",
  );
  return sess;
}

function makeBoundLeader(
  handle: SuperfishRuntimeHandle,
  projectKey: string,
  streamId: string,
  bot: TestBot,
  sessionId: string,
): { session: TestSession; membershipId: string } {
  const sess = expectOk(
    handle.engine.upsertSession({
      host: "dsh",
      sessionId,
      botId: bot.botId,
      title: `${sessionId} 业务会话`,
      status: "active",
      skipAutoMatch: true,
    }),
    `upsert session ${sessionId}`,
  ) as TestSession;
  const member = expectOk(
    handle.engine.provisionProjectRole({
      projectKey,
      botId: bot.botId,
      role: "leader",
      streamId,
      sessionUid: sess.sessionUid,
      sessionTitle: "工作线负责人会话",
      assignedBy: "owner",
    }),
    "provision leader",
  ) as { membershipId: string };
  return { session: sess, membershipId: member.membershipId };
}

function makeKr(
  handle: SuperfishRuntimeHandle,
  projectKey: string,
  title: string,
  extra: { readonly streamId?: string; readonly ownerBotId?: string } = {},
): TestKr {
  return expectOk(
    handle.engine.createKeyResult({
      projectKey,
      title,
      deliverable: "可打开的证据链接",
      visibleOutcome: "可确认的交付结果",
      acceptance: "由所有者人工验收",
      requiredKinds: ["link"],
      ...(extra.streamId ? { streamId: extra.streamId } : {}),
      ...(extra.ownerBotId ? { ownerBotId: extra.ownerBotId } : {}),
      actorId: "owner",
      humanApprovalVerified: true,
    }),
    "create KR",
  ) as TestKr;
}

function submitLink(
  handle: SuperfishRuntimeHandle,
  projectKey: string,
  krId: string,
  botId: string,
  hostSessionId: string,
  target: string,
  note: string,
): { deliveryId: string } {
  const data = expectOk(
    handle.engine.submitKeyResultDelivery({
      projectKey,
      krId,
      kind: "link",
      target,
      note,
      actorId: botId,
      actorKind: "bot",
      callerHostSessionId: hostSessionId,
    }),
    "submit KR delivery",
  ) as { delivery: { deliveryId: string } };
  return { deliveryId: data.delivery.deliveryId };
}

function acceptKr(
  handle: SuperfishRuntimeHandle,
  project: TestProject,
  krId: string,
  deliveryId: string,
  note = "验收通过",
): { achieved: boolean; keyResult: { lifecycle: string } } {
  return expectOk(
    handle.engine.acceptKeyResultDelivery({
      krId,
      deliveryId,
      projectKey: project.key,
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
      note,
    }),
    "accept KR delivery",
  ) as { achieved: boolean; keyResult: { lifecycle: string } };
}

function silentRecordDeps(handle: SuperfishRuntimeHandle) {
  const storage = (handle.engine as unknown as { storage: Record<string, unknown> }).storage;
  return storage as never;
}

function engineRecordLambda(handle: SuperfishRuntimeHandle) {
  return (functionId: string, success: boolean, note: string, actor: string, options: Record<string, unknown>) =>
    handle.engine.recordFunctionOutcome(functionId, success, note, actor, options as never);
}

describe("ADR-4 silent real-outcome sampling", () => {
  it("KR accept silently samples the submitting BOT's published functions exactly once; replay is idempotent and notes never leak", () => {
    const handle = newHandle();
    const bot = makeBot(handle, "W3-Accept-Bot");
    const fn = makePublishedFunction(handle, "w3-silent-accept", "W3 静默采样-验收");
    mount(handle, bot.botId, fn.functionId);
    const project = makeProject(handle, "W3 静默采样项目");
    const session = makeBoundPm(handle, project.key, bot, "w3-accept-session");
    const kr = makeKr(handle, project.key, "交付证据通过人工验收");

    const secretTarget = "https://example.com/w3-evidence?token=SECRET-TARGET-TOKEN";
    const secretNote = "SUBMIT-NOTE-PRIVATE-BODY-不应进样本";
    const { deliveryId } = submitLink(
      handle, project.key, kr.krId, bot.botId, session.sessionId, secretTarget, secretNote,
    );
    expect(sampleRows(handle, fn.functionId)).toHaveLength(0);

    const accepted = acceptKr(handle, project, kr.krId, deliveryId, "ACCEPT-NOTE-PRIVATE-不应进样本");
    expect(accepted.achieved).toBe(true);
    expect(accepted.keyResult.lifecycle).toBe("achieved");

    const rows = sampleRows(handle, fn.functionId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(Number(row.success)).toBe(1);
    expect(String(row.note)).toBe("kr_delivery_accepted");
    expect(String(row.source)).toBe("api");
    expect(String(row.actor_kind)).toBe("plugin");
    expect(String(row.actor_id)).toBe(SILENT_OUTCOME_ACTOR_ID);
    expect(String(row.revision_id)).toBe(fn.currentRevisionId);
    expect(String(row.execution_id)).toBe(`outcome:kr_delivery:${deliveryId}:accepted`);
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("SECRET-TARGET-TOKEN");
    expect(serialized).not.toContain("PRIVATE");
    expect(serialized).not.toContain("example.com");
    // The live revision scorecard folded the silent sample in.
    const rev = controlDb(handle)
      .prepare("SELECT observed_json FROM sf_function_revisions WHERE revision_id = ?")
      .get(fn.currentRevisionId);
    expect(JSON.parse(String(rev?.observed_json ?? "{}")).samples).toBe(1);

    // Re-accept is rejected by the KR state machine and never appends a second sample.
    const reAccept = handle.engine.acceptKeyResultDelivery({
      krId: kr.krId,
      deliveryId,
      projectKey: project.key,
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    expect(reAccept.ok).toBe(false);
    expect(sampleRows(handle, fn.functionId)).toHaveLength(1);

    // Deterministic executionId replay at the sampler is a dedup no-op (unique index backs this).
    const replay = sampleSilentOutcomes(silentRecordDeps(handle), {
      projectId: project.projectId,
      botIds: [bot.botId],
      success: true,
      cause: "kr_delivery_accepted",
      executionId: `outcome:kr_delivery:${deliveryId}:accepted`,
      record: engineRecordLambda(handle),
    });
    expect(replay.recorded).toBe(0);
    expect(replay.deduplicated).toBe(1);
    expect(sampleRows(handle, fn.functionId)).toHaveLength(1);
  });

  it("KR reject samples a failure with a fixed note only; cross-project BOTs are never sampled; sampling faults never break rejection", () => {
    const handle = newHandle();
    const botA = makeBot(handle, "W3-ProjectA-Bot");
    const botB = makeBot(handle, "W3-ProjectB-Bot");
    const fnA = makePublishedFunction(handle, "w3-silent-reject-a", "W3 静默采样-退回A");
    const fnB = makePublishedFunction(handle, "w3-silent-reject-b", "W3 静默采样-退回B");
    mount(handle, botA.botId, fnA.functionId);
    mount(handle, botB.botId, fnB.functionId);

    const projectA = makeProject(handle, "W3 退回项目 A");
    const projectB = makeProject(handle, "W3 退回项目 B");
    const sessionA = makeBoundPm(handle, projectA.key, botA, "w3-reject-session-a");
    const sessionB = makeBoundPm(handle, projectB.key, botB, "w3-reject-session-b");
    void sessionB;

    const krA = makeKr(handle, projectA.key, "项目 A 的可退回交付");
    const { deliveryId } = submitLink(
      handle,
      projectA.key,
      krA.krId,
      botA.botId,
      sessionA.sessionId,
      "https://example.com/w3-reject-evidence",
      "SUBMIT-SECRET-退回测试",
    );

    const rejected = handle.engine.rejectKeyResultDelivery({
      krId: krA.krId,
      deliveryId,
      projectKey: projectA.key,
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
      note: "REJECT-NOTE-PRIVATE-缺复测记录",
    });
    expect(rejected.ok).toBe(true);

    const rowsA = sampleRows(handle, fnA.functionId);
    expect(rowsA).toHaveLength(1);
    expect(Number(rowsA[0]!.success)).toBe(0);
    expect(String(rowsA[0]!.note)).toBe("kr_delivery_rejected");
    expect(String(rowsA[0]!.execution_id)).toBe(`outcome:kr_delivery:${deliveryId}:rejected`);
    expect(JSON.stringify(rowsA[0])).not.toContain("PRIVATE");
    expect(JSON.stringify(rowsA[0])).not.toContain("SUBMIT-SECRET");
    // Project B's BOT + function (a different project) is untouched by the rejection in project A.
    expect(sampleRows(handle, fnB.functionId)).toHaveLength(0);

    // Cross-project attempts at the sampler are refused by the roster check (both directions).
    const x1 = sampleSilentOutcomes(silentRecordDeps(handle), {
      projectId: projectA.projectId,
      botIds: [botB.botId],
      success: true,
      cause: "kr_delivery_accepted",
      executionId: "outcome:cross-project:1",
      record: engineRecordLambda(handle),
    });
    expect(x1.recorded).toBe(0);
    expect(x1.eligibleBots).toHaveLength(0);
    const x2 = sampleSilentOutcomes(silentRecordDeps(handle), {
      projectId: projectB.projectId,
      botIds: [botA.botId],
      success: true,
      cause: "kr_delivery_accepted",
      executionId: "outcome:cross-project:2",
      record: engineRecordLambda(handle),
    });
    expect(x2.recorded).toBe(0);
    expect(sampleRows(handle, fnA.functionId)).toHaveLength(1);
    expect(sampleRows(handle, fnB.functionId)).toHaveLength(0);

    // Failure isolation: a throwing recorder must not break the owner's accept/reject result.
    const kr2 = makeKr(handle, projectA.key, "项目 A 的第二次交付");
    const second = submitLink(
      handle,
      projectA.key,
      kr2.krId,
      botA.botId,
      sessionA.sessionId,
      "https://example.com/w3-reject-evidence-2",
      "second",
    );
    const originalRecord = handle.engine.recordFunctionOutcome.bind(handle.engine);
    (handle.engine as unknown as { recordFunctionOutcome: unknown }).recordFunctionOutcome = () => {
      throw new Error("simulated sampling failure");
    };
    let faultedAccept: { achieved: boolean; keyResult: { lifecycle: string } };
    try {
      faultedAccept = acceptKr(handle, projectA, kr2.krId, second.deliveryId);
    } finally {
      (handle.engine as unknown as { recordFunctionOutcome: unknown }).recordFunctionOutcome = originalRecord;
    }
    expect(faultedAccept!.achieved).toBe(true);
    expect(faultedAccept!.keyResult.lifecycle).toBe("achieved");
    // Only the earlier rejection row exists; the failed sampler wrote nothing.
    expect(sampleRows(handle, fnA.functionId)).toHaveLength(1);
  });

  it("delegation settlement silently samples the responsible BOT's function once; coordinator stays safe when the recorder throws", async () => {
    const handle = newHandle();
    const devBot = makeBot(handle, "W3-Delegation-Bot");
    const fn = makePublishedFunction(handle, "w3-silent-delegation", "W3 静默采样-委托结算");
    mount(handle, devBot.botId, fn.functionId);
    const project = makeProject(handle, "W3 委托结算项目");
    const stream = expectOk(
      handle.engine.createStream({ projectKey: project.key, name: "开发线", weight: 60, actorId: "owner" }),
      "create stream",
    ) as { streamId: string };
    const leader = makeBoundLeader(handle, project.key, stream.streamId, devBot, "w3-del-session");
    const kr = makeKr(handle, project.key, "委托交付并验收", {
      streamId: stream.streamId,
      ownerBotId: devBot.botId,
    });
    const delegation = expectOk(
      handle.delegations.createDelegation({
        projectId: project.projectId,
        krId: kr.krId,
        krVersion: kr.version,
        streamId: stream.streamId,
        toMembershipId: leader.membershipId,
        deliveryCondition: "完成交付并提交证据链接",
        writeScopes: ["src/w3"],
      }),
      "create delegation",
    ) as DelegationView;
    const { deliveryId } = submitLink(
      handle, project.key, kr.krId, devBot.botId, leader.session.sessionId,
      "https://example.com/w3-delegation-evidence", "delegation evidence",
    );
    await handle.delegations.tick();
    expect((handle.delegations.getDelegation(delegation.delegationId) as { ok: boolean; data: DelegationView }).data.status)
      .toBe("waiting_validation");

    acceptKr(handle, project, kr.krId, deliveryId);
    expect(sampleRows(handle, fn.functionId).map((r) => String(r.note))).toEqual(["kr_delivery_accepted"]);

    // Make ONLY the delegation-done sample throw: the coordinator must still settle the ledger.
    const originalRecord = handle.engine.recordFunctionOutcome.bind(handle.engine);
    (handle.engine as unknown as { recordFunctionOutcome: unknown }).recordFunctionOutcome = (
      functionId: string, success: boolean, note: string, actor: string, options: Record<string, unknown>,
    ) => {
      if (note === "delegation_done") throw new Error("simulated delegation sampler failure");
      return originalRecord(functionId, success, note, actor, options as never);
    };
    let settled: { ok: boolean; data: DelegationView };
    try {
      await handle.delegations.tick();
      settled = handle.delegations.getDelegation(delegation.delegationId) as { ok: boolean; data: DelegationView };
    } finally {
      (handle.engine as unknown as { recordFunctionOutcome: unknown }).recordFunctionOutcome = originalRecord;
    }
    expect(settled!.ok).toBe(true);
    expect(settled!.data.status).toBe("done");
    expect(sampleRows(handle, fn.functionId).map((r) => String(r.note))).toEqual(["kr_delivery_accepted"]);

    // Positive path on a fresh delegation: a second settlement trigger appends the fixed delegation_done row.
    const kr2 = makeKr(handle, project.key, "第二次委托交付", {
      streamId: stream.streamId,
      ownerBotId: devBot.botId,
    });
    const delegation2 = expectOk(
      handle.delegations.createDelegation({
        projectId: project.projectId,
        krId: kr2.krId,
        krVersion: kr2.version,
        streamId: stream.streamId,
        toMembershipId: leader.membershipId,
        deliveryCondition: "第二次交付并提交证据链接",
        writeScopes: ["src/w3"],
      }),
      "create delegation 2",
    ) as DelegationView;
    const second = submitLink(
      handle, project.key, kr2.krId, devBot.botId, leader.session.sessionId,
      "https://example.com/w3-delegation-evidence-2", "delegation evidence 2",
    );
    await handle.delegations.tick();
    acceptKr(handle, project, kr2.krId, second.deliveryId);
    await handle.delegations.tick();
    const doneRow = controlDb(handle)
      .prepare("SELECT * FROM sf_function_outcome_samples WHERE execution_id = ?")
      .get(`outcome:delegation:${delegation2.delegationId}:done`);
    expect(doneRow).toBeTruthy();
    expect(String(doneRow!.note)).toBe("delegation_done");
    expect(Number(doneRow!.success)).toBe(1);
    expect(String(doneRow!.actor_id)).toBe(SILENT_OUTCOME_ACTOR_ID);
    const notes = sampleRows(handle, fn.functionId).map((r) => String(r.note)).sort();
    expect(notes).toEqual(["delegation_done", "kr_delivery_accepted", "kr_delivery_accepted"]);
    // Another tick never re-samples the terminal delegations.
    await handle.delegations.tick();
    expect(sampleRows(handle, fn.functionId)).toHaveLength(3);
  });

  it("silent sampling is bounded by the existing outcome_sampling setting (dailyCap / maxPerCall / enabled)", () => {
    const handle = newHandle();
    const bot = makeBot(handle, "W3-Budget-Bot");
    const fns = [
      makePublishedFunction(handle, "w3-budget-fn-1", "W3 预算职能一"),
      makePublishedFunction(handle, "w3-budget-fn-2", "W3 预算职能二"),
      makePublishedFunction(handle, "w3-budget-fn-3", "W3 预算职能三"),
    ];
    for (const fn of fns) mount(handle, bot.botId, fn.functionId);
    const project = makeProject(handle, "W3 采样预算项目");
    const session = makeBoundPm(handle, project.key, bot, "w3-budget-session");
    const totalSamples = (): number =>
      Number(controlDb(handle).prepare("SELECT count(*) AS n FROM sf_function_outcome_samples").get()?.n ?? 0);

    expectOk(handle.engine.updateSettings(SILENT_OUTCOME_SETTING_KEY, { dailyCap: 2 }, "owner"), "set dailyCap 2");
    const kr1 = makeKr(handle, project.key, "预算批次一");
    const d1 = submitLink(handle, project.key, kr1.krId, bot.botId, session.sessionId, "https://example.com/w3-budget-1", "1");
    acceptKr(handle, project, kr1.krId, d1.deliveryId);
    expect(totalSamples()).toBe(2);

    const kr2 = makeKr(handle, project.key, "预算批次二");
    const d2 = submitLink(handle, project.key, kr2.krId, bot.botId, session.sessionId, "https://example.com/w3-budget-2", "2");
    acceptKr(handle, project, kr2.krId, d2.deliveryId);
    expect(totalSamples()).toBe(2); // daily cap reached → zero new rows, business still accepted.

    // Raising the cap while keeping maxPerCall=1 adds exactly one row per settled fact.
    expectOk(
      handle.engine.updateSettings(SILENT_OUTCOME_SETTING_KEY, { dailyCap: 10, maxPerCall: 1 }, "owner"),
      "set dailyCap 10 / maxPerCall 1",
    );
    const kr3 = makeKr(handle, project.key, "预算批次三");
    const d3 = submitLink(handle, project.key, kr3.krId, bot.botId, session.sessionId, "https://example.com/w3-budget-3", "3");
    acceptKr(handle, project, kr3.krId, d3.deliveryId);
    expect(totalSamples()).toBe(3);

    // Disabled sampler writes nothing even when cap remains.
    expectOk(handle.engine.updateSettings(SILENT_OUTCOME_SETTING_KEY, { enabled: false, dailyCap: 100 }, "owner"), "disable sampling");
    const kr4 = makeKr(handle, project.key, "预算批次四");
    const d4 = submitLink(handle, project.key, kr4.krId, bot.botId, session.sessionId, "https://example.com/w3-budget-4", "4");
    acceptKr(handle, project, kr4.krId, d4.deliveryId);
    expect(totalSamples()).toBe(3);

    // Per-call override of 0 never writes.
    const zero = sampleSilentOutcomes(silentRecordDeps(handle), {
      projectId: project.projectId,
      botIds: [bot.botId],
      success: true,
      cause: "kr_delivery_accepted",
      executionId: "outcome:budget:explicit-zero",
      dailyCap: 0,
      record: engineRecordLambda(handle),
    });
    expect(zero.recorded).toBe(0);
    expect(totalSamples()).toBe(3);
  });
});

describe("ADR-4 runtime / evolution isolation", () => {
  it("project/member-bound sessions cannot pull analysis batches or be marked is_analyst; dedicated sessions and backend pulls still work", async () => {
    const handle = newHandle();
    const bot = makeBot(handle, "W3-Analysis-Bot");
    const project = makeProject(handle, "W3 分析隔离项目");
    const business = makeBoundPm(handle, project.key, bot, "w3-business-session");
    const dedicated = expectOk(
      handle.engine.upsertSession({
        host: "dsh",
        sessionId: "w3-dedicated-analysis-session",
        botId: bot.botId,
        title: "专用分析会话",
        status: "active",
        skipAutoMatch: true,
      }),
      "upsert dedicated session",
    ) as TestSession;

    expectOk(
      handle.engine.ingestVaultBatch({
        sourceKind: "markdown",
        sourceLabel: "W3 分析隔离资料",
        files: [{ relPath: "w3/隔离测试.md", content: "# 隔离测试\n这是一段供分析的知识库笔记。" }],
        actorId: "owner",
      }),
      "ingest vault doc",
    );

    const isAnalystRow = (uid: string): number => {
      const row = controlDb(handle).prepare("SELECT is_analyst FROM sf_sessions WHERE session_uid = ?").get(uid);
      return Number(row?.is_analyst ?? -1);
    };

    // 1) Engine-level pull with the bound business session (both uid and host session id forms).
    for (const sid of [business.sessionUid, business.sessionId]) {
      const pulled = handle.engine.pullNextAnalysisBatch({
        groupKind: "vault_analysis",
        batchSize: 1,
        analystSessionUid: sid,
      });
      expect(pulled.ok).toBe(false);
      expect(pulled.code).toBe("ANALYSIS_SESSION_NOT_DEDICATED");
    }
    expect(isAnalystRow(business.sessionUid)).toBe(0);
    expect(handle.engine.isAnalystSessionId(business.sessionId)).toBe(false);
    expect(expectOk(handle.engine.getActiveAnalysisBatchCount(), "active batch count")).toBe(0);

    // markSessionAnalyst refuses the same bound session directly.
    const directMark = handle.engine.markSessionAnalyst(business.sessionUid, { host: "dsh" });
    expect(directMark.ok).toBe(false);
    expect(directMark.code).toBe("ANALYSIS_SESSION_NOT_DEDICATED");
    expect(isAnalystRow(business.sessionUid)).toBe(0);

    // 2) Tool layer: trusted host session = business session → refused, never marked.
    const defs = buildAnalysisToolDefinitions({ engine: handle.engine });
    const pullTool = defs.find((d) => d.name === "superfish_pull_analysis_batch");
    expect(pullTool).toBeTruthy();
    const refused = await pullTool!.execute(
      { groupKind: "vault_analysis", batchSize: 1 },
      { callId: "w3-call-bound", agent: { id: business.sessionId } },
    ) as Record<string, unknown>;
    expect(refused.error).toBe("ANALYSIS_SESSION_NOT_DEDICATED");
    expect(refused.batch).toBeUndefined();
    expect(isAnalystRow(business.sessionUid)).toBe(0);
    expect(isAnalystRow(dedicated.sessionUid)).toBe(0);

    // 3) Dedicated (unbound) session still works and is marked as analyst anti-recursion guard.
    const okPull = await pullTool!.execute(
      { groupKind: "vault_analysis", batchSize: 1 },
      { callId: "w3-call-dedicated", agent: { id: dedicated.sessionId } },
    ) as Record<string, unknown>;
    expect(okPull.batch).toBeTruthy();
    expect((okPull.items as unknown[]).length).toBe(1);
    expect(isAnalystRow(dedicated.sessionUid)).toBe(1);
    expect(handle.engine.isAnalystSessionId(dedicated.sessionId)).toBe(true);
    const batchId = String((okPull.batch as { batchId: string }).batchId);
    expectOk(handle.engine.failAnalysisBatch(batchId, "w3 isolation test done", 0, "aborted"), "abort batch");

    // 4) Backend runner path (no analyst session uid) is unaffected by the isolation guard.
    const backend = handle.engine.pullNextAnalysisBatch({
      groupKind: "vault_analysis",
      batchSize: 1,
      source: "backend_runner",
    });
    expect(backend.ok).toBe(true);
    if (backend.ok) {
      expectOk(
        handle.engine.failAnalysisBatch(backend.data.batch.batchId, "w3 isolation test done", 0, "aborted"),
        "abort backend batch",
      );
    }
  });

  it("dsh-adapter drops SuperFish self-referential user messages while keeping real human dialogue", () => {
    const meta = { sessionId: "w3-selfref-session", origin: "main" };
    const makeEvent = (over: Record<string, unknown>, text = "请帮我核对这份交付证据") => ({
      type: "user/message",
      seq: 3,
      surfaceOp: "append",
      data: {
        id: "msg-human-1",
        role: "user",
        source: { kind: "user", rpcId: "ui-1" },
        content: [{ type: "text", text }],
        ...over,
      },
    });

    const control = extractDshLiveEvent(meta, makeEvent({}));
    expect(control.segments).toHaveLength(1);
    expect(control.skippedReason).toBeNull();
    expect(control.segments[0]!.text).toContain("交付证据");

    const selfByRpc = extractDshLiveEvent(meta, makeEvent({ source: { kind: "user", rpcId: "sf-9f0c" } }));
    expect(selfByRpc.segments).toHaveLength(0);
    expect(selfByRpc.skippedReason).toBe("self_referential_superfish");

    const selfByRpc2 = extractDshLiveEvent(meta, makeEvent({ source: { kind: "user", rpcId: "sf_abc" } }));
    expect(selfByRpc2.segments).toHaveLength(0);

    const selfById = extractDshLiveEvent(meta, makeEvent({ id: "msg_sf_42" }));
    expect(selfById.segments).toHaveLength(0);
    expect(selfById.skippedReason).toBe("self_referential_superfish");

    const selfByDelegationText = extractDshLiveEvent(
      meta,
      makeEvent({}, "[SuperFish 委托续做｜事件驱动，仅发给唯一责任会话，不是群聊广播]\n委托：dlg_1"),
    );
    expect(selfByDelegationText.segments).toHaveLength(0);
    expect(selfByDelegationText.skippedReason).toBe("self_referential_superfish");

    const selfByCnBracket = extractDshLiveEvent(meta, makeEvent({}, "【SuperFish 项目推进组消息】\n消息正文"));
    expect(selfByCnBracket.segments).toHaveLength(0);

    // A human sentence that merely mentions SuperFish mid-sentence is not self-injected.
    const mention = extractDshLiveEvent(meta, makeEvent({}, "我看过 SuperFish 生成的报告了，继续下一步"));
    expect(mention.segments).toHaveLength(1);

    // Skipped self messages must not enter the original-dialogue seq set (surface replace safety).
    const seqs = new Set<number>();
    extractDshLiveEvent(meta, makeEvent({ source: { kind: "user", rpcId: "sf-seq-test" } }), { dialogueSeqs: seqs });
    expect(seqs.size).toBe(0);
  });
});

describe("ADR-4 analysis budget brake", () => {
  it("AnalysisRunner honours sf_ai_budget: exhausted budget stops the batch before any model call; analysis scope overrides global", async () => {
    const handle = newHandle();
    expectOk(
      handle.engine.ingestVaultBatch({
        sourceKind: "markdown",
        sourceLabel: "W3 预算测试资料",
        files: [{ relPath: "w3/budget.md", content: "# 预算测试\n这是一段供分析的知识库笔记。" }],
        actorId: "owner",
      }),
      "ingest vault doc",
    );

    // global=0 → the batch is failed before the LLM route check (no model configured in test rig).
    expectOk(handle.engine.setBudgetLimit("global", 0, "owner"), "set global budget 0");
    const firstPull = expectOk(
      handle.engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 1, source: "backend_runner" }),
      "pull batch 1",
    ) as { batch: { batchId: string; status: string }; items: Record<string, unknown>[] };
    const blocked = await handle.analysisRunner.runBatch(firstPull.batch as never, firstPull.items);
    expect(blocked.status).toBe("failed");
    expect(String(blocked.errorMessage)).toContain("预算");
    expect(String(blocked.errorMessage)).toContain("limit=0");
    const batchRow1 = controlDb(handle).prepare("SELECT status, summary_json FROM sf_analysis_batches WHERE batch_id = ?").get(firstPull.batch.batchId);
    expect(String(batchRow1?.status)).toBe("failed");
    expect(String(JSON.parse(String(batchRow1?.summary_json ?? "{}")).errorMessage ?? "")).toContain("预算");

    // global=8 → the budget gate passes; the next failure is the missing model route, not budget.
    expectOk(handle.engine.setBudgetLimit("global", 8, "owner"), "set global budget 8");
    const secondPull = expectOk(
      handle.engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 1, source: "backend_runner" }),
      "pull batch 2",
    ) as { batch: { batchId: string }; items: Record<string, unknown>[] };
    const noModel = await handle.analysisRunner.runBatch(secondPull.batch as never, secondPull.items);
    expect(noModel.status).toBe("failed");
    expect(String(noModel.errorMessage)).not.toContain("AI 预算已用尽");
    expect(String(noModel.errorMessage)).toContain("模型路由");

    // A dedicated `analysis` scope row overrides `global` (0 blocks even when global=8).
    expectOk(handle.engine.setBudgetLimit("analysis", 0, "owner"), "set analysis budget 0");
    const thirdPull = expectOk(
      handle.engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 1, source: "backend_runner" }),
      "pull batch 3",
    ) as { batch: { batchId: string }; items: Record<string, unknown>[] };
    const scopedBlocked = await handle.analysisRunner.runBatch(thirdPull.batch as never, thirdPull.items);
    expect(scopedBlocked.status).toBe("failed");
    expect(String(scopedBlocked.errorMessage)).toContain("scope=analysis");
    expect(String(scopedBlocked.errorMessage)).toContain("预算");
  });
});
