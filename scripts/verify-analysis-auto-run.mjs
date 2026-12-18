#!/usr/bin/env node
/**
 * Verification suite for "自动运行" (analysis auto-run loop + owner-only routes + conflict guard).
 * Runs directly against TypeScript sources (no build/DB/model/network); uses deterministic
 * fake engines/runners and deferred outcomes so it never waits on a real model.
 */
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  AnalysisAutoRunner,
  ANALYSIS_AUTO_RUN_GROUP_KINDS,
  isAnalysisAutoRunGroupKind,
} from "../src/app/analysis-auto-runner.ts";
import { tryHandleEvolutionAnalysisRoutes } from "../src/host/routes/evolution-analysis-routes.ts";
import { buildAnalysisToolDefinitions } from "../src/host/analysis-tools.ts";
import {
  createRouteContext,
  isVerifiedHumanOwner,
  parseSafeSubpath,
} from "../src/host/route-helpers.ts";

const unhandled = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  ✗ ${name}\n${err && err.stack ? err.stack : String(err)}`);
  }
}

function makeClock(start = "2026-12-16T00:00:00.000Z") {
  let ms = Date.parse(start);
  return () => {
    const value = new Date(ms).toISOString();
    ms += 1000;
    return value;
  };
}

function makeBatch(id, groupKind, itemCount = 1, status = "running") {
  return {
    batchId: id,
    groupKind,
    stage: 1,
    cursorStart: 0,
    cursorEnd: 0,
    itemCount,
    status,
    keptCount: 0,
    junkCount: 0,
    proposalsCreated: 0,
    processedCount: 0,
    phase: status === "running" ? "queued" : "done",
    currentLabel: "",
    modelUsed: "",
    errorMessage: null,
    startedAt: null,
    finishedAt: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
}

function makeItems(groupKind, count) {
  return Array.from({ length: count }, (_, i) =>
    groupKind === "vault_analysis"
      ? { docId: `doc-${i + 1}`, title: `文档 ${i + 1}`, excerpt: "只读样本" }
      : groupKind === "corpus_triage"
        ? { segmentId: i + 1, excerpt: "只读语料" }
        : { entryId: `mem-${i + 1}`, title: `记忆 ${i + 1}` });
}

function pullOk(batch, items) {
  return { ok: true, data: { batch, items }, effects: [] };
}

function pullErr(code, message) {
  return { ok: false, code, message, effects: [] };
}

function makeFakeEngine(options = {}) {
  const script = [...(options.script ?? [])];
  const state = {
    script,
    pulls: [],
    overviewBatches: [...(options.overviewBatches ?? [])],
    overviewError: options.overviewError ?? null,
  };
  const engine = {
    pullNextAnalysisBatch(params) {
      state.pulls.push(params);
      if (script.length === 0) throw new Error("unexpected extra pull (script exhausted)");
      const next = script.shift();
      if (typeof next === "function") return next(params, state.pulls.length);
      if (next instanceof Error) throw next;
      return next;
    },
    getAnalysisOverview() {
      if (state.overviewError) {
        return {
          ok: false,
          code: "ANALYSIS_OVERVIEW_FAILED",
          message: state.overviewError,
          effects: [],
        };
      }
      return {
        ok: true,
        data: {
          vaultTotalDocs: 0,
          vaultAnalyzedDocs: 0,
          corpusTotalSegments: 0,
          corpusTriagedSegments: 0,
          corpusHighValueSegments: 0,
          corpusJunkSegments: 0,
          analystSessionsExcluded: 0,
          recentBatches: state.overviewBatches,
        },
        effects: [],
      };
    },
  };
  return { engine, state };
}

function makeFakeRunner() {
  const pending = new Map();
  const state = {
    calls: [],
    aborted: [],
    activeExtras: new Set(),
    abortProcessedCount: 0,
  };
  const runner = {
    runBatch(batch, items) {
      state.calls.push({ batchId: batch.batchId, groupKind: batch.groupKind, items });
      return new Promise((resolve, reject) => {
        pending.set(batch.batchId, { resolve, reject });
      });
    },
    abortBatch(batchId) {
      state.aborted.push(batchId);
      const entry = pending.get(batchId);
      if (!entry) return { ok: false, abortedLive: false, message: "未找到活动批次" };
      pending.delete(batchId);
      entry.resolve({
        batchId,
        status: "aborted",
        processedCount: state.abortProcessedCount,
        modelUsed: "fake/model",
        errorMessage: "已由用户手动中止",
      });
      return { ok: true, abortedLive: true };
    },
    getActiveBatchIds() {
      return new Set([...pending.keys(), ...state.activeExtras]);
    },
  };
  return {
    runner,
    state,
    pending,
    finish(batchId, outcome) {
      const entry = pending.get(batchId);
      assert.ok(entry, `finish: no pending batch ${batchId}`);
      pending.delete(batchId);
      entry.resolve({
        batchId,
        status: "done",
        processedCount: 0,
        modelUsed: "fake/model",
        errorMessage: null,
        ...outcome,
      });
    },
    reject(batchId, error) {
      const entry = pending.get(batchId);
      assert.ok(entry, `reject: no pending batch ${batchId}`);
      pending.delete(batchId);
      entry.reject(error);
    },
  };
}

async function waitFor(predicate, label, maxTicks = 300) {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function makeHarness(options = {}) {
  const fakeEngine = makeFakeEngine(options);
  const fakeRunner = makeFakeRunner();
  const auto = new AnalysisAutoRunner({
    engine: fakeEngine.engine,
    analysisRunner: fakeRunner.runner,
    now: makeClock(),
  });
  return { auto, engine: fakeEngine.engine, engineState: fakeEngine.state, fakeRunner };
}

console.log("verify-analysis-auto-run");

await test("initial states are idle for the 3 supported groups; corpus_distill is rejected", async () => {
  const { auto, engineState } = makeHarness();
  const states = auto.getStates();
  assert.deepEqual(
    states.map((state) => state.groupKind),
    [...ANALYSIS_AUTO_RUN_GROUP_KINDS],
  );
  assert.deepEqual([...ANALYSIS_AUTO_RUN_GROUP_KINDS], [
    "vault_analysis",
    "corpus_triage",
    "memory_consolidate",
  ]);
  for (const state of states) {
    assert.equal(state.status, "idle");
    assert.equal(state.currentBatchId, null);
    assert.equal(state.batchesStarted, 0);
    assert.equal(state.itemsProcessed, 0);
    assert.equal(state.lastError, null);
    assert.equal(state.startedAt, null);
    assert.equal(state.endedAt, null);
    assert.ok(state.updatedAt.length > 0);
  }
  assert.equal(auto.hasActiveRun(), false);
  assert.equal(isAnalysisAutoRunGroupKind("corpus_distill"), false);
  assert.equal(isAnalysisAutoRunGroupKind("vault_analysis"), true);

  const distill = auto.start("corpus_distill");
  assert.equal(distill.ok, false);
  assert.equal(distill.code, "AUTO_RUN_UNSUPPORTED");
  assert.match(distill.message, /深度提炼/);
  assert.equal(auto.start("not-a-group").ok, false);
  assert.equal(auto.start("not-a-group").code, "AUTO_RUN_UNSUPPORTED");
  assert.equal(auto.stop("corpus_distill").ok, false);
  assert.equal(auto.getState("corpus_distill"), null);
  assert.equal(engineState.pulls.length, 0);
  auto.dispose();
});

await test("vault_analysis pulls sequentially until zero samples -> done (counts + params)", async () => {
  const b1 = makeBatch("b1", "vault_analysis", 2);
  const b2 = makeBatch("b2", "vault_analysis", 3);
  const bDone = makeBatch("b-empty", "vault_analysis", 0, "done");
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [
      pullOk(b1, makeItems("vault_analysis", 2)),
      pullOk(b2, makeItems("vault_analysis", 3)),
      pullOk(bDone, []),
    ],
  });
  const started = auto.start("vault_analysis");
  assert.equal(started.ok, true);
  assert.equal(started.alreadyRunning, false);
  assert.equal(started.state.status, "running");
  assert.equal(started.state.batchesStarted, 0);
  assert.equal(auto.hasActiveRun(), true);

  await waitFor(() => fakeRunner.pending.has("b1"), "first vault batch");
  let state = auto.getState("vault_analysis");
  assert.equal(state.status, "running");
  assert.equal(state.currentBatchId, "b1");
  assert.equal(state.batchesStarted, 1);
  assert.equal(state.itemsProcessed, 0);
  assert.equal(engineState.pulls.length, 1);
  assert.equal(engineState.pulls[0].groupKind, "vault_analysis");
  assert.equal(engineState.pulls[0].batchSize, 10);
  assert.equal(engineState.pulls[0].source, "backend_runner");
  assert.equal("order" in engineState.pulls[0], false);
  assert.equal("includeSubagents" in engineState.pulls[0], false);

  fakeRunner.finish("b1", { status: "done", processedCount: 2 });
  await waitFor(() => fakeRunner.pending.has("b2"), "second vault batch");
  state = auto.getState("vault_analysis");
  assert.equal(state.status, "running");
  assert.equal(state.currentBatchId, "b2");
  assert.equal(state.batchesStarted, 2);
  assert.equal(state.itemsProcessed, 2);

  fakeRunner.finish("b2", { status: "done", processedCount: 3 });
  await auto.waitForIdle("vault_analysis");
  state = auto.getState("vault_analysis");
  assert.equal(state.status, "done");
  assert.equal(state.currentBatchId, null);
  assert.equal(state.batchesStarted, 2);
  assert.equal(state.itemsProcessed, 5);
  assert.equal(state.lastError, null);
  assert.ok(state.startedAt);
  assert.ok(state.endedAt);
  assert.equal(auto.hasActiveRun(), false);
  assert.equal(engineState.pulls.length, 3);
  assert.equal(engineState.pulls[2].batchSize, 10);
  assert.equal(fakeRunner.state.calls.length, 2);
  assert.deepEqual(fakeRunner.state.calls.map((call) => call.items.length), [2, 3]);
  assert.equal(fakeRunner.state.aborted.length, 0);
});

await test("corpus_triage forwards order/includeSubagents and batchSize 50; empty pull is immediate done", async () => {
  const b1 = makeBatch("ct1", "corpus_triage", 1);
  const bEmpty = makeBatch("ct-empty", "corpus_triage", 0, "done");
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [pullOk(b1, makeItems("corpus_triage", 1)), pullOk(bEmpty, [])],
  });
  const started = auto.start("corpus_triage", { order: "oldest", includeSubagents: true });
  assert.equal(started.ok, true);
  assert.equal(started.state.order, "oldest");
  assert.equal(started.state.includeSubagents, true);
  await waitFor(() => fakeRunner.pending.has("ct1"), "first corpus batch");
  for (const pull of engineState.pulls) {
    assert.equal(pull.groupKind, "corpus_triage");
    assert.equal(pull.batchSize, 50);
    assert.equal(pull.order, "oldest");
    assert.equal(pull.includeSubagents, true);
    assert.equal(pull.source, "backend_runner");
  }
  fakeRunner.finish("ct1", { status: "done", processedCount: 1 });
  await auto.waitForIdle();
  const state = auto.getState("corpus_triage");
  assert.equal(state.status, "done");
  assert.equal(state.batchesStarted, 1);
  assert.equal(state.itemsProcessed, 1);
  assert.equal(engineState.pulls.length, 2);
  assert.equal(engineState.pulls[1].order, "oldest");
  assert.equal(engineState.pulls[1].includeSubagents, true);

  const noSamples = makeHarness({
    script: [pullOk(makeBatch("v-empty", "vault_analysis", 0, "done"), [])],
  });
  const zero = noSamples.auto.start("vault_analysis");
  assert.equal(zero.ok, true);
  await noSamples.auto.waitForIdle();
  const zeroState = noSamples.auto.getState("vault_analysis");
  assert.equal(zeroState.status, "done");
  assert.equal(zeroState.batchesStarted, 0);
  assert.equal(zeroState.itemsProcessed, 0);
  assert.equal(zeroState.lastError, null);
  assert.ok(zeroState.endedAt);
  assert.equal(noSamples.engineState.pulls.length, 1);
  assert.equal(noSamples.fakeRunner.state.calls.length, 0);
});

await test("memory_consolidate uses batchSize 10 and finishes done when no samples", async () => {
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [pullOk(makeBatch("mc-empty", "memory_consolidate", 0, "done"), [])],
  });
  const started = auto.start("memory_consolidate");
  assert.equal(started.ok, true);
  await auto.waitForIdle();
  const state = auto.getState("memory_consolidate");
  assert.equal(state.status, "done");
  assert.equal(state.batchesStarted, 0);
  assert.equal(state.itemsProcessed, 0);
  assert.equal(engineState.pulls.length, 1);
  assert.equal(engineState.pulls[0].groupKind, "memory_consolidate");
  assert.equal(engineState.pulls[0].batchSize, 10);
  assert.equal(fakeRunner.state.calls.length, 0);
});

await test("failed batch stops with no retry; pull error, throw and runner rejection become failed states", async () => {
  const b1 = makeBatch("fb1", "vault_analysis", 2);
  const unused = makeBatch("fb2", "vault_analysis", 2);
  const failRun = makeHarness({
    script: [
      pullOk(b1, makeItems("vault_analysis", 2)),
      pullOk(unused, makeItems("vault_analysis", 2)),
    ],
  });
  assert.equal(failRun.auto.start("vault_analysis").ok, true);
  await waitFor(() => failRun.fakeRunner.pending.has("fb1"), "fb1 pending");
  failRun.fakeRunner.finish("fb1", {
    status: "failed",
    processedCount: 1,
    errorMessage: "模型额度不足",
  });
  await failRun.auto.waitForIdle();
  let state = failRun.auto.getState("vault_analysis");
  assert.equal(state.status, "failed");
  assert.equal(state.lastError, "模型额度不足");
  assert.equal(state.currentBatchId, null);
  assert.equal(state.batchesStarted, 1);
  assert.equal(state.itemsProcessed, 1);
  assert.ok(state.endedAt);
  assert.equal(failRun.engineState.pulls.length, 1, "must not retry or pull again after failure");
  assert.equal(failRun.engineState.script.length, 1);
  assert.equal(failRun.auto.hasActiveRun(), false);

  const pullFail = makeHarness({
    script: [pullErr("ANALYSIS_PULL_FAILED", "预算已用尽"), pullOk(unused, [])],
  });
  assert.equal(pullFail.auto.start("corpus_triage").ok, true);
  await pullFail.auto.waitForIdle();
  state = pullFail.auto.getState("corpus_triage");
  assert.equal(state.status, "failed");
  assert.match(state.lastError, /ANALYSIS_PULL_FAILED/);
  assert.match(state.lastError, /预算已用尽/);
  assert.equal(state.batchesStarted, 0);
  assert.equal(pullFail.engineState.pulls.length, 1);
  assert.equal(pullFail.fakeRunner.state.calls.length, 0);

  const pullThrow = makeHarness({
    script: [new Error("storage unavailable"), pullOk(unused, [])],
  });
  assert.equal(pullThrow.auto.start("memory_consolidate").ok, true);
  await pullThrow.auto.waitForIdle();
  state = pullThrow.auto.getState("memory_consolidate");
  assert.equal(state.status, "failed");
  assert.match(state.lastError, /storage unavailable/);
  assert.equal(pullThrow.engineState.pulls.length, 1);

  const rejectRun = makeHarness({
    script: [pullOk(b1, makeItems("vault_analysis", 2)), pullOk(unused, makeItems("vault_analysis", 2))],
  });
  assert.equal(rejectRun.auto.start("vault_analysis").ok, true);
  await waitFor(() => rejectRun.fakeRunner.pending.has("fb1"), "reject pending");
  rejectRun.fakeRunner.reject("fb1", new Error("runner boom"));
  await rejectRun.auto.waitForIdle();
  state = rejectRun.auto.getState("vault_analysis");
  assert.equal(state.status, "failed");
  assert.match(state.lastError, /runner boom/);
  assert.equal(state.batchesStarted, 1);
  assert.equal(rejectRun.engineState.pulls.length, 1);
  assert.deepEqual(rejectRun.fakeRunner.state.aborted, ["fb1"]);
});

await test("stop aborts current batch, prevents a next pull, and records stopping -> stopped", async () => {
  const b1 = makeBatch("sb1", "vault_analysis", 3);
  const b2 = makeBatch("sb2", "vault_analysis", 3);
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [
      pullOk(b1, makeItems("vault_analysis", 3)),
      pullOk(b2, makeItems("vault_analysis", 3)),
    ],
  });
  assert.equal(auto.start("vault_analysis").ok, true);
  await waitFor(() => fakeRunner.pending.has("sb1"), "sb1 pending");
  fakeRunner.state.abortProcessedCount = 1;
  const stopping = auto.stop("vault_analysis");
  assert.equal(stopping.ok, true);
  assert.equal(stopping.state.status, "stopping");
  assert.deepEqual(fakeRunner.state.aborted, ["sb1"]);
  await auto.waitForIdle();
  const state = auto.getState("vault_analysis");
  assert.equal(state.status, "stopped");
  assert.equal(state.currentBatchId, null);
  assert.equal(state.lastError, null);
  assert.equal(state.batchesStarted, 1);
  assert.equal(state.itemsProcessed, 1);
  assert.ok(state.endedAt);
  assert.equal(engineState.pulls.length, 1, "stop must not pull a next batch");
  assert.equal(fakeRunner.state.calls.length, 1);
  assert.equal(auto.hasActiveRun(), false);
  const idleStop = auto.stop("vault_analysis");
  assert.equal(idleStop.ok, true);
  assert.equal(idleStop.state.status, "stopped");
});

await test("stop flag set just before a done batch resolves still never pulls again", async () => {
  const b1 = makeBatch("rb1", "corpus_triage", 1);
  const b2 = makeBatch("rb2", "corpus_triage", 1);
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [pullOk(b1, makeItems("corpus_triage", 1)), pullOk(b2, makeItems("corpus_triage", 1))],
  });
  assert.equal(auto.start("corpus_triage").ok, true);
  await waitFor(() => fakeRunner.pending.has("rb1"), "rb1 pending");
  fakeRunner.finish("rb1", { status: "done", processedCount: 1 });
  const stopped = auto.stop("corpus_triage");
  assert.equal(stopped.ok, true);
  await auto.waitForIdle();
  const state = auto.getState("corpus_triage");
  assert.equal(state.status, "stopped");
  assert.equal(state.itemsProcessed, 1);
  assert.equal(state.batchesStarted, 1);
  assert.equal(engineState.pulls.length, 1);
  assert.equal(fakeRunner.state.calls.length, 1);
});

await test("stop before the first pull finalizes stopped without ever pulling", async () => {
  const h = makeHarness({
    script: [pullOk(makeBatch("early-stop-1", "vault_analysis", 1), makeItems("vault_analysis", 1))],
  });
  assert.equal(h.auto.start("vault_analysis").ok, true);
  const stopped = h.auto.stop("vault_analysis");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state.status, "stopping");
  await h.auto.waitForIdle();
  const state = h.auto.getState("vault_analysis");
  assert.equal(state.status, "stopped");
  assert.equal(state.batchesStarted, 0);
  assert.equal(state.currentBatchId, null);
  assert.equal(h.engineState.pulls.length, 0);
  assert.equal(h.auto.hasActiveRun(), false);
});

await test("external batch abort (without stop) finalizes stopped with its error message", async () => {
  const b1 = makeBatch("ab1", "vault_analysis", 2);
  const b2 = makeBatch("ab2", "vault_analysis", 2);
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [pullOk(b1, makeItems("vault_analysis", 2)), pullOk(b2, makeItems("vault_analysis", 2))],
  });
  assert.equal(auto.start("vault_analysis").ok, true);
  await waitFor(() => fakeRunner.pending.has("ab1"), "ab1 pending");
  fakeRunner.finish("ab1", {
    status: "aborted",
    processedCount: 1,
    errorMessage: "已由用户手动中止",
  });
  await auto.waitForIdle();
  const state = auto.getState("vault_analysis");
  assert.equal(state.status, "stopped");
  assert.equal(state.lastError, "已由用户手动中止");
  assert.equal(state.itemsProcessed, 1);
  assert.equal(engineState.pulls.length, 1);
});

await test("same-group start is idempotent; other-group, active-runner and running-overview starts conflict", async () => {
  const b1 = makeBatch("ib1", "vault_analysis", 1);
  const bDone = makeBatch("i-empty", "vault_analysis", 0, "done");
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [
      pullOk(b1, makeItems("vault_analysis", 1)),
      pullOk(bDone, []),
      pullOk(makeBatch("restart-1", "vault_analysis", 1), makeItems("vault_analysis", 1)),
      pullOk(makeBatch("restart-empty", "vault_analysis", 0, "done"), []),
    ],
  });
  assert.equal(auto.start("vault_analysis").ok, true);
  await waitFor(() => fakeRunner.pending.has("ib1"), "ib1 pending");
  const again = auto.start("vault_analysis");
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRunning, true);
  assert.equal(again.state.currentBatchId, "ib1");
  assert.equal(again.state.batchesStarted, 1);
  assert.equal(again.state, auto.getState("vault_analysis"));
  assert.equal(engineState.pulls.length, 1);
  const other = auto.start("corpus_triage");
  assert.equal(other.ok, false);
  assert.equal(other.code, "ANALYSIS_BUSY");
  assert.equal(engineState.pulls.length, 1);
  assert.equal(auto.getState("corpus_triage").status, "idle");
  fakeRunner.finish("ib1", { status: "done", processedCount: 1 });
  await auto.waitForIdle();
  assert.equal(auto.getState("vault_analysis").status, "done");

  // After a terminal state the same group may start again with reset counters.
  const restarted = auto.start("vault_analysis");
  assert.equal(restarted.ok, true);
  assert.equal(restarted.alreadyRunning, false);
  assert.equal(restarted.state.batchesStarted, 0);
  assert.equal(restarted.state.itemsProcessed, 0);
  await waitFor(() => fakeRunner.pending.has("restart-1"), "restart batch pending");
  assert.equal(auto.getState("vault_analysis").batchesStarted, 1);
  fakeRunner.finish("restart-1", { status: "done", processedCount: 1 });
  await auto.waitForIdle();
  assert.equal(auto.getState("vault_analysis").status, "done");
  assert.equal(auto.getState("vault_analysis").batchesStarted, 1);
  assert.equal(auto.getState("vault_analysis").itemsProcessed, 1);

  const activeRunner = makeHarness({ script: [pullOk(b1, makeItems("vault_analysis", 1))] });
  activeRunner.fakeRunner.state.activeExtras.add("manual-batch");
  const busy1 = activeRunner.auto.start("vault_analysis");
  assert.equal(busy1.ok, false);
  assert.equal(busy1.code, "ANALYSIS_BUSY");
  assert.equal(activeRunner.engineState.pulls.length, 0);
  assert.equal(activeRunner.auto.getState("vault_analysis").status, "idle");

  const runningOverview = makeHarness({
    script: [pullOk(b1, makeItems("vault_analysis", 1))],
    overviewBatches: [makeBatch("manual-running", "corpus_triage", 5)],
  });
  const busy2 = runningOverview.auto.start("vault_analysis");
  assert.equal(busy2.ok, false);
  assert.equal(busy2.code, "ANALYSIS_BUSY");
  assert.equal(runningOverview.engineState.pulls.length, 0);
  assert.equal(runningOverview.auto.hasActiveRun(), false);

  const overviewFail = makeHarness({
    script: [pullOk(b1, makeItems("vault_analysis", 1))],
    overviewError: "overview db closed",
  });
  const failedStart = overviewFail.auto.start("vault_analysis");
  assert.equal(failedStart.ok, false);
  assert.equal(failedStart.code, "AUTO_RUN_START_FAILED");
  assert.equal(overviewFail.engineState.pulls.length, 0);
});

await test("dispose aborts the current batch, marks stopped, refuses restart, and never pulls again", async () => {
  const b1 = makeBatch("db1", "corpus_triage", 2);
  const b2 = makeBatch("db2", "corpus_triage", 2);
  const { auto, engineState, fakeRunner } = makeHarness({
    script: [pullOk(b1, makeItems("corpus_triage", 2)), pullOk(b2, makeItems("corpus_triage", 2))],
  });
  assert.equal(auto.start("corpus_triage").ok, true);
  await waitFor(() => fakeRunner.pending.has("db1"), "db1 pending");
  auto.dispose();
  let state = auto.getState("corpus_triage");
  assert.equal(state.status, "stopped");
  assert.equal(state.currentBatchId, null);
  assert.ok(state.endedAt);
  assert.deepEqual(fakeRunner.state.aborted, ["db1"]);
  const restart = auto.start("vault_analysis");
  assert.equal(restart.ok, false);
  assert.equal(restart.code, "AUTO_RUN_DISPOSED");
  await auto.waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  state = auto.getState("corpus_triage");
  assert.equal(state.status, "stopped");
  assert.equal(engineState.pulls.length, 1);
  assert.equal(fakeRunner.state.calls.length, 1);
  assert.equal(auto.hasActiveRun(), false);

  const early = makeHarness({
    script: [pullOk(makeBatch("early-1", "vault_analysis", 1), makeItems("vault_analysis", 1))],
  });
  assert.equal(early.auto.start("vault_analysis").ok, true);
  early.auto.dispose();
  await early.auto.waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(early.engineState.pulls.length, 0);
  assert.equal(early.auto.getState("vault_analysis").status, "stopped");
});

// ── Route-level checks (real requireOwner + route dispatch via createRouteContext) ──

function makeRes() {
  return {
    statusCode: 0,
    headers: null,
    rawBody: "",
    body: null,
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(chunk) {
      this.rawBody = typeof chunk === "string" ? chunk : String(chunk ?? "");
      this.body = this.rawBody.length > 0 ? JSON.parse(this.rawBody) : null;
    },
  };
}

const routeOutbox = { async flush() {} };
const ownerPeer = { principal: { kind: "owner" } };
const viewerPeer = { principal: { kind: "viewer" } };

async function callRoute(params) {
  const prefix = "/superfish/api";
  const path = params.path ?? "/analysis/auto-run";
  const method = params.method ?? "GET";
  const peer = params.peer === undefined ? ownerPeer : params.peer;
  const parsed = parseSafeSubpath(prefix + path, prefix);
  assert.equal(parsed.ok, true, "safe subpath must parse");
  const req = params.reqStream ?? {
    method,
    url: prefix + path,
    ...(params.body !== undefined ? { body: params.body } : {}),
  };
  if (params.reqStream) {
    req.method = method;
    req.url = prefix + path;
  }
  const res = makeRes();
  const deps = {
    prefix,
    engine: params.engine,
    ctx: {},
    outbox: routeOutbox,
    ...(params.autoRunner !== undefined ? { analysisAutoRunner: params.autoRunner } : {}),
  };
  const isOwner = isVerifiedHumanOwner(peer, false);
  const rctx = createRouteContext({
    req,
    res,
    peer,
    method,
    subpath: parsed.subpath,
    seg: parsed.segments,
    sp: parsed.searchParams,
    isOwner,
    startedMs: Date.now(),
    deps,
  });
  const handled = await tryHandleEvolutionAnalysisRoutes(rctx);
  assert.equal(handled, true, `route not handled: ${method} ${path}`);
  return { status: res.statusCode, body: res.body };
}

await test("routes: owner-only GET/POST, 400/503 validation, and 409 manual-pull guard while auto-running", async () => {
  const h = makeHarness({
    script: [
      pullOk(makeBatch("rt1", "corpus_triage", 2), makeItems("corpus_triage", 2)),
    ],
  });
  const auto = h.auto;
  const engine = h.engine;

  const initial = await callRoute({ engine, autoRunner: auto });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.ok, true);
  assert.equal(initial.body.data.runs.length, 3);
  assert.deepEqual(
    initial.body.data.runs.map((run) => run.groupKind),
    ["vault_analysis", "corpus_triage", "memory_consolidate"],
  );
  for (const run of initial.body.data.runs) {
    assert.equal(run.status, "idle");
    assert.equal(run.lastError, null);
  }

  const deniedGet = await callRoute({ engine, autoRunner: auto, peer: viewerPeer });
  assert.equal(deniedGet.status, 403);
  assert.equal(deniedGet.body.ok, false);
  assert.equal(deniedGet.body.error.code, "OWNER_REQUIRED");
  const deniedPost = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    peer: viewerPeer,
    body: { groupKind: "vault_analysis", action: "start" },
  });
  assert.equal(deniedPost.status, 403);
  assert.equal(deniedPost.body.error.code, "OWNER_REQUIRED");
  assert.equal(h.engineState.pulls.length, 0);
  assert.equal(auto.getState("vault_analysis").status, "idle");

  const badAction = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "vault_analysis", action: "explode" },
  });
  assert.equal(badAction.status, 400);
  assert.equal(badAction.body.error.code, "INVALID_AUTO_RUN_ACTION");
  const distill = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "corpus_distill", action: "start" },
  });
  assert.equal(distill.status, 400);
  assert.equal(distill.body.error.code, "AUTO_RUN_UNSUPPORTED");
  assert.match(distill.body.error.message, /深度提炼/);
  const unknownGroup = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "not_real", action: "start" },
  });
  assert.equal(unknownGroup.status, 400);
  assert.equal(unknownGroup.body.error.code, "AUTO_RUN_UNSUPPORTED");
  assert.equal(h.engineState.pulls.length, 0);

  const noRunnerGet = await callRoute({ engine });
  assert.equal(noRunnerGet.status, 503);
  assert.equal(noRunnerGet.body.error.code, "AUTO_RUN_UNAVAILABLE");
  const noRunnerPost = await callRoute({
    method: "POST",
    engine,
    body: { groupKind: "vault_analysis", action: "start" },
  });
  assert.equal(noRunnerPost.status, 503);
  assert.equal(noRunnerPost.body.error.code, "AUTO_RUN_UNAVAILABLE");
});

await test("routes: start -> idempotent start -> conflict 409 -> manual 409 -> stop -> stopped -> restart", async () => {
  const h = makeHarness({
    script: [
      pullOk(makeBatch("rt1", "corpus_triage", 2), makeItems("corpus_triage", 2)),
    ],
  });
  const auto = h.auto;
  const engine = h.engine;

  const start = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "corpus_triage", action: "start", order: "oldest", includeSubagents: true },
  });
  assert.equal(start.status, 200);
  assert.equal(start.body.ok, true);
  assert.equal(start.body.data.status, "running");
  assert.equal(start.body.data.order, "oldest");
  assert.equal(start.body.data.includeSubagents, true);
  await waitFor(() => h.fakeRunner.pending.has("rt1"), "rt1 pending after route start");
  assert.equal(h.engineState.pulls.length, 1);
  assert.equal(h.engineState.pulls[0].batchSize, 50);
  assert.equal(h.engineState.pulls[0].order, "oldest");
  assert.equal(h.engineState.pulls[0].includeSubagents, true);

  const current = await callRoute({ engine, autoRunner: auto });
  assert.equal(current.status, 200);
  let run = current.body.data.runs.find((r) => r.groupKind === "corpus_triage");
  assert.equal(run.status, "running");
  assert.equal(run.currentBatchId, "rt1");
  assert.equal(run.batchesStarted, 1);

  const again = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "corpus_triage", action: "start" },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.currentBatchId, "rt1");
  assert.equal(again.body.data.batchesStarted, 1);
  assert.equal(h.engineState.pulls.length, 1, "idempotent start must not pull again");
  assert.equal(again.body.data.order, "oldest");
  assert.equal(again.body.data.includeSubagents, true);

  const otherStart = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "vault_analysis", action: "start" },
  });
  assert.equal(otherStart.status, 409);
  assert.equal(otherStart.body.error.code, "ANALYSIS_BUSY");
  assert.equal(h.engineState.pulls.length, 1);

  const manualPull = await callRoute({
    method: "POST",
    path: "/analysis/batches/pull",
    engine,
    autoRunner: auto,
    body: { groupKind: "vault_analysis", autoRun: true },
  });
  assert.equal(manualPull.status, 409);
  assert.equal(manualPull.body.error.code, "ANALYSIS_BUSY");
  const manualRun = await callRoute({
    method: "POST",
    path: "/analysis/batches/run",
    engine,
    autoRunner: auto,
    body: { groupKind: "memory_consolidate", autoRun: true },
  });
  assert.equal(manualRun.status, 409);
  assert.equal(manualRun.body.error.code, "ANALYSIS_BUSY");
  assert.equal(h.engineState.pulls.length, 1, "manual pulls must not run while auto-run is active");

  const stop = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "corpus_triage", action: "stop" },
  });
  assert.equal(stop.status, 200);
  assert.equal(stop.body.data.status, "stopping");
  assert.deepEqual(h.fakeRunner.state.aborted, ["rt1"]);
  await auto.waitForIdle();
  const afterStop = await callRoute({ engine, autoRunner: auto });
  run = afterStop.body.data.runs.find((r) => r.groupKind === "corpus_triage");
  assert.equal(run.status, "stopped");
  assert.equal(run.currentBatchId, null);
  assert.equal(run.batchesStarted, 1);
  assert.equal(h.engineState.pulls.length, 1);

  // Idle manual pull still works after auto-run stopped.
  h.engineState.script.push(pullOk(makeBatch("manual-1", "vault_analysis", 0, "done"), []));
  const manualIdle = await callRoute({
    method: "POST",
    path: "/analysis/batches/pull",
    engine,
    autoRunner: auto,
    body: { groupKind: "vault_analysis" },
  });
  assert.equal(manualIdle.status, 201);
  assert.equal(manualIdle.body.ok, true);
  assert.equal(manualIdle.body.data.batch.batchId, "manual-1");
  assert.equal(h.engineState.pulls.length, 2);

  // Restart a different group after stop; empty pull marks it done.
  h.engineState.script.push(pullOk(makeBatch("vault-empty", "vault_analysis", 0, "done"), []));
  const restart = await callRoute({
    method: "POST",
    engine,
    autoRunner: auto,
    body: { groupKind: "vault_analysis", action: "start" },
  });
  assert.equal(restart.status, 200);
  assert.equal(restart.body.data.status, "running");
  await auto.waitForIdle();
  const finalGet = await callRoute({ engine, autoRunner: auto });
  run = finalGet.body.data.runs.find((r) => r.groupKind === "vault_analysis");
  assert.equal(run.status, "done");
  assert.equal(run.batchesStarted, 0);
  assert.equal(run.itemsProcessed, 0);
  assert.equal(run.lastError, null);
});

await test("routes: slow manual pull body cannot bypass auto-run admission", async () => {
  const h = makeHarness({
    script: [
      pullOk(makeBatch("auto-race-1", "corpus_triage", 2), makeItems("corpus_triage", 2)),
      pullOk(makeBatch("manual-should-not-run", "vault_analysis", 1), makeItems("vault_analysis", 1)),
    ],
  });
  const stream = new PassThrough();
  const manualPromise = callRoute({
    method: "POST",
    path: "/analysis/batches/pull",
    engine: h.engine,
    autoRunner: h.auto,
    reqStream: stream,
  });
  // Let the manual request enter readJsonBodyOrReply and wait for its streamed body.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const start = await callRoute({
    method: "POST",
    engine: h.engine,
    autoRunner: h.auto,
    body: { groupKind: "corpus_triage", action: "start" },
  });
  assert.equal(start.status, 200);
  await waitFor(() => h.fakeRunner.pending.has("auto-race-1"), "auto batch pending before manual body arrives");
  stream.end(JSON.stringify({ groupKind: "vault_analysis", autoRun: true }));
  const manual = await manualPromise;
  assert.equal(manual.status, 409);
  assert.equal(manual.body.error.code, "ANALYSIS_BUSY");
  assert.equal(h.engineState.pulls.length, 1, "only the auto-run batch may be pulled");
  assert.equal(h.engineState.pulls[0].groupKind, "corpus_triage");
  const stop = await callRoute({
    method: "POST",
    engine: h.engine,
    autoRunner: h.auto,
    body: { groupKind: "corpus_triage", action: "stop" },
  });
  assert.equal(stop.status, 200);
  await h.auto.waitForIdle();
});

await test("AI tool pull is blocked by the shared auto-run admission guard", async () => {
  let pulls = 0;
  const definitions = buildAnalysisToolDefinitions({
    engine: {
      pullNextAnalysisBatch() {
        pulls += 1;
        return pullOk(makeBatch("tool-should-not-run", "vault_analysis", 1), makeItems("vault_analysis", 1));
      },
      recordToolSpoofAudit() {
        throw new Error("unexpected spoof audit");
      },
      recordCorpusAccess() {
        throw new Error("unexpected corpus access");
      },
    },
    isAnalysisAutoRunActive: () => true,
  });
  const tool = definitions.find((definition) => definition.name === "superfish_pull_analysis_batch");
  assert.ok(tool, "analysis pull tool must exist");
  const out = await tool.execute({ groupKind: "vault_analysis", botId: "bot_test" }, undefined);
  assert.equal(out.error, "ANALYSIS_BUSY");
  assert.match(String(out.message), /自动运行/);
  assert.equal(pulls, 0, "AI tool must not pull while auto-run is active");
});

await test("start rejects an old active DB batch outside the twelve-row overview window", async () => {
  const h = makeHarness({
    script: [pullOk(makeBatch("should-not-pull", "vault_analysis", 1), makeItems("vault_analysis", 1))],
  });
  let reaped = 0;
  h.fakeRunner.runner.reapStaleRunningBatches = () => { reaped += 1; return 0; };
  h.engine.getActiveAnalysisBatchCount = () => ({ ok: true, data: 1, effects: [] });
  const started = h.auto.start("vault_analysis");
  assert.equal(started.ok, false);
  assert.equal(started.code, "ANALYSIS_BUSY");
  assert.equal(h.engineState.pulls.length, 0);
  assert.equal(reaped, 1, "stale batches are reaped before the exact active-batch check");
});

await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map(String).join("; ")}`);

if (failures.length > 0) {
  console.error(`\nverify-analysis-auto-run FAILED (${failures.length} failed, ${passed} passed)`);
  process.exit(1);
}
console.log(`\n✓ verify-analysis-auto-run PASSED (${passed} tests)`);
