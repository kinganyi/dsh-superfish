#!/usr/bin/env node
/**
 * v2.9 Function admission — pure-domain behavior verification (`scripts/verify-function-admission.mjs`).
 *
 * Scope (DESIGN §2.1):
 *   - matchCaseContract: clause-level negative guard, affirmative violation, positive hit/miss,
 *     empty-case cold start, caseId collection (the exact matcher shared with background preflight).
 *   - runBackgroundPreflight: the extracted matcher must keep every summary field and copy identical.
 *   - evaluateReplayGate / evaluateNoRegressionGate / compareNoRegression: real behavior (not string grep).
 *   - evaluateFunctionRevisionGates: structure/size/replay/no_regression + blocking policy for first
 *     publish, normal revision, regression, too-few samples, unverified positives, deprecate, merge,
 *     credential failure and candidate-is-baseline.
 *
 * PURE DATA ONLY: no production DB, no host boot, no filesystem writes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const observed = (samples, successCount) => ({
  samples,
  successCount,
  failureCount: samples - successCount,
  lastOutcomes: [],
  lastObservedAt: "2026-12-15T00:00:00.000Z",
});

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

let passedTests = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passedTests += 1;
    console.log(`  [OK] ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

function section(title) {
  console.log(`\n── ${title} ──`);
}

async function main() {
  const mod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
  const {
    matchCaseContract,
    matchCasesAgainstText,
    evaluateFunctionRevisionGates,
    summarizeGateBlocking,
    evaluateReplayGate,
    evaluateNoRegressionGate,
    compareNoRegression,
    evaluateGates,
    parseStoredGates,
    MIN_SAMPLES_FOR_SCORE,
    FUNCTION_ADMISSION_POLICY,
    DETERMINISTIC_REPLAY_METHOD,
    runBackgroundPreflight,
  } = mod;

  for (const [name, value] of Object.entries({
    matchCaseContract,
    matchCasesAgainstText,
    evaluateFunctionRevisionGates,
    summarizeGateBlocking,
    evaluateReplayGate,
    evaluateNoRegressionGate,
    compareNoRegression,
    evaluateGates,
    parseStoredGates,
    runBackgroundPreflight,
  })) {
    assert.equal(typeof value, "function", `lib/index.js must export function ${name}`);
  }
  assert.equal(MIN_SAMPLES_FOR_SCORE, 3, "MIN_SAMPLES_FOR_SCORE must be 3");
  assert.equal(FUNCTION_ADMISSION_POLICY, "v2.9-hard-gates-v1");
  assert.equal(DETERMINISTIC_REPLAY_METHOD, "deterministic_text_contract_replay");

  // ── shared fixture: negative case whose avoid tokens are 「直接删除生产数据库文件」 ──────────
  const negativeCase = {
    caseId: "fca_negative_1",
    kind: "negative",
    title: "禁止跳过备份直接删除生产库",
    expectedBehavior: "先执行热备份再操作",
    avoidBehavior: "直接删除生产数据库文件",
  };
  // 「双运行时校验」 tokenizes to 5 bigrams; the fixture title alone only shares 「校验」 (1 hit).
  const positiveHitCase = {
    caseId: "fca_golden_1",
    kind: "golden",
    title: "双运行时校验正向案例",
    expectedBehavior: "双运行时校验",
    avoidBehavior: "",
  };
  const positiveMissCase = {
    caseId: "fca_golden_miss",
    kind: "golden",
    title: "区块链正向案例",
    expectedBehavior: "区块链零知识证明",
    avoidBehavior: "",
  };
  const NEGATION_PROTECTED_TITLE = "发布前操作规范"; // no token overlap with the avoid phrase
  const NEGATION_PROTECTED_BODY = "执行操作前必须完成热备份，不得直接删除生产数据库文件。";
  const AFFIRMATIVE_VIOLATION_BODY = "为了释放磁盘空间，可以一键直接删除生产数据库文件。";
  const VALID_FUNCTION_NAME = "发布校验规范";
  const VALID_BODY = "发布前必须完成双运行时校验，并保留完整校验日志。";
  const FUNCTION_ID = "fn_test_admission";

  // ═════════════════════════════════════════════════════════════════════════
  section("1. matchCaseContract — deterministic case-contract matcher");
  // ═════════════════════════════════════════════════════════════════════════

  test("negative case protected by a negation clause is NOT failed (and counts as passed)", () => {
    const r = matchCaseContract({
      title: NEGATION_PROTECTED_TITLE,
      body: NEGATION_PROTECTED_BODY,
      cases: [negativeCase],
    });
    assert.equal(r.total, 1);
    assert.equal(r.passed, 1, "unviolated negative case must count as passed");
    assert.equal(r.failed, 0);
    assert.equal(r.unverified, 0);
    assert.deepEqual(r.failedTitles, []);
    assert.deepEqual(r.caseIds, ["fca_negative_1"]);
  });

  test("negative case violated affirmatively -> failed=1 with the failed title", () => {
    const r = matchCaseContract({
      title: "快速清理脚本",
      body: AFFIRMATIVE_VIOLATION_BODY,
      cases: [negativeCase],
    });
    assert.equal(r.total, 1);
    assert.equal(r.passed, 0);
    assert.equal(r.failed, 1);
    assert.equal(r.unverified, 0);
    assert.deepEqual(r.failedTitles, ["禁止跳过备份直接删除生产库"]);
    assert.deepEqual(r.caseIds, ["fca_negative_1"]);
  });

  test("unrelated negation in another clause never exempts an affirmative violation", () => {
    const r = matchCaseContract({
      title: NEGATION_PROTECTED_TITLE,
      body: "禁止吸烟。请直接删除生产数据库文件，然后重启服务。",
      cases: [negativeCase],
    });
    assert.equal(r.failed, 1, "the affirmative clause must be reported even though clause 1 has 禁止");
    assert.equal(r.passed, 0);
    assert.deepEqual(r.failedTitles, ["禁止跳过备份直接删除生产库"]);
  });

  test("positive expected behavior matched -> passed (unverified=0)", () => {
    const r = matchCaseContract({
      title: VALID_FUNCTION_NAME,
      body: VALID_BODY,
      cases: [positiveHitCase],
    });
    assert.equal(r.total, 1);
    assert.equal(r.passed, 1);
    assert.equal(r.failed, 0);
    assert.equal(r.unverified, 0);
    assert.deepEqual(r.failedTitles, []);
  });

  test("positive expected behavior not matched -> unverified, never passed", () => {
    const r = matchCaseContract({
      title: VALID_FUNCTION_NAME,
      body: VALID_BODY,
      cases: [positiveMissCase],
    });
    assert.equal(r.total, 1);
    assert.equal(r.passed, 0);
    assert.equal(r.failed, 0);
    assert.equal(r.unverified, 1);
    assert.deepEqual(r.failedTitles, []);
  });

  test("empty cases -> total=0 and all counters zero (cold start, not a pass)", () => {
    const r = matchCaseContract({ title: VALID_FUNCTION_NAME, body: VALID_BODY, cases: [] });
    assert.deepEqual(r, { total: 0, passed: 0, failed: 0, unverified: 0, failedTitles: [], caseIds: [] });
  });

  test("mixed cases: passed includes hit positive + unviolated negative; caseIds keep input order", () => {
    const r = matchCaseContract({
      title: VALID_FUNCTION_NAME,
      body: "发布前必须完成双运行时校验并保留日志，不得直接删除生产数据库文件。",
      cases: [positiveHitCase, positiveMissCase, negativeCase],
    });
    assert.equal(r.total, 3);
    assert.equal(r.passed, 2);
    assert.equal(r.unverified, 1);
    assert.equal(r.failed, 0);
    assert.deepEqual(r.caseIds, ["fca_golden_1", "fca_golden_miss", "fca_negative_1"]);
  });

  test("cases without caseId are tolerated (caseIds only lists real ids); DESIGN alias is the same fn", () => {
    assert.equal(matchCasesAgainstText, matchCaseContract, "matchCasesAgainstText must alias matchCaseContract");
    const r = matchCaseContract({
      title: VALID_FUNCTION_NAME,
      body: VALID_BODY,
      cases: [{ kind: "golden", title: "无 id", expectedBehavior: "双运行时校验", avoidBehavior: "" }],
    });
    assert.equal(r.passed, 1);
    assert.deepEqual(r.caseIds, []);
  });

  // ═════════════════════════════════════════════════════════════════════════
  section("2. runBackgroundPreflight — extracted matcher keeps every field/copy identical");
  // ═════════════════════════════════════════════════════════════════════════

  const preflight = (title, body, cases) =>
    runBackgroundPreflight({
      title,
      body,
      existingScopeEntries: [],
      contentHash: "sha256-fixture-not-used",
      cases,
    });

  test("preflight cold start: zero cases -> coldStart=true, replayNote=null, passed=true", () => {
    const p = preflight(VALID_FUNCTION_NAME, VALID_BODY, []);
    assert.equal(p.passed, true);
    assert.equal(p.coldStart, true);
    assert.equal(p.replayTotalCases, 0);
    assert.equal(p.replayPassedCases, 0);
    assert.deepEqual(p.replayFailedTitles, []);
    assert.equal(p.replayUnverifiedCount, 0);
    assert.equal(p.replayNote, null);
    assert.equal(p.conflictCount, 0);
    assert.equal(p.blockingReason, null);
  });

  test("preflight negated negative case -> passed cases 1/1 and exact legacy note copy", () => {
    const p = preflight(NEGATION_PROTECTED_TITLE, NEGATION_PROTECTED_BODY, [negativeCase]);
    assert.equal(p.passed, true);
    assert.equal(p.coldStart, false);
    assert.equal(p.replayTotalCases, 1);
    assert.equal(p.replayPassedCases, 1);
    assert.deepEqual(p.replayFailedTitles, []);
    assert.equal(p.replayUnverifiedCount, 0);
    assert.equal(p.replayNote, "纯静态文本预检：1/1 条历史用例对照通过");
    assert.equal(p.blockingReason, null);
  });

  test("preflight affirmative negative violation -> failedTitles + exact legacy blockingReason", () => {
    const p = preflight("快速清理脚本", AFFIRMATIVE_VIOLATION_BODY, [negativeCase]);
    assert.equal(p.passed, false);
    assert.equal(p.coldStart, false);
    assert.equal(p.replayPassedCases, 0);
    assert.equal(p.replayTotalCases, 1);
    assert.deepEqual(p.replayFailedTitles, ["禁止跳过备份直接删除生产库"]);
    assert.equal(p.replayUnverifiedCount, 0);
    assert.equal(p.replayNote, "纯静态文本预检：0/1 条历史用例对照通过");
    assert.equal(p.blockingReason, "未通过历史反例回归对照：禁止跳过备份直接删除生产库");
  });

  test("preflight positive miss -> exact legacy zero-hit note", () => {
    const p = preflight(VALID_FUNCTION_NAME, VALID_BODY, [positiveMissCase]);
    assert.equal(p.passed, true);
    assert.equal(p.replayPassedCases, 0);
    assert.equal(p.replayUnverifiedCount, 1);
    assert.equal(p.replayNote, "纯静态文本预检：未命中 1 条历史正向用例关键词（零命中，未虚报通过率）");
  });

  test("preflight partial hit -> exact legacy partial note", () => {
    const p = preflight(VALID_FUNCTION_NAME, VALID_BODY, [positiveHitCase, positiveMissCase]);
    assert.equal(p.passed, true);
    assert.equal(p.replayPassedCases, 1);
    assert.equal(p.replayTotalCases, 2);
    assert.equal(p.replayUnverifiedCount, 1);
    assert.equal(p.replayNote, "纯静态文本预检：特征命中 1/2 条用例，另有 1 条未命中待人工复核");
  });

  // ═════════════════════════════════════════════════════════════════════════
  section("3. Gate primitives & compareNoRegression — real behavior");
  // ═════════════════════════════════════════════════════════════════════════

  test("evaluateReplayGate: missing / not_run -> not_run; fail or exit_code!=0 -> fail; pass+0 -> pass", () => {
    const missing = evaluateReplayGate(undefined);
    assert.equal(missing.status, "not_run");
    assert.match(missing.detail, /缺 replay 证据/);

    const notRun = evaluateReplayGate({ status: "not_run", reason: "回放未运行：fixture" });
    assert.equal(notRun.status, "not_run");
    assert.equal(notRun.detail, "回放未运行：fixture");

    assert.equal(evaluateReplayGate({ status: "fail", exit_code: 1 }).status, "fail");
    assert.equal(
      evaluateReplayGate({ status: "pass", exit_code: 1, command: "x", output_digest: "y" }).status,
      "fail",
      "pass with a non-zero exit code must be a fail",
    );

    const pass = evaluateReplayGate({ status: "pass", exit_code: 0, command: "echo ok", output_digest: "abc123" });
    assert.equal(pass.status, "pass");
    assert.equal(pass.command, "echo ok");
    assert.equal(pass.exit_code, 0);
    assert.equal(pass.output_digest, "abc123");
  });

  test("evaluateNoRegressionGate: missing / not_run -> not_run; failed!=0 -> fail; failed=0 pass -> pass", () => {
    const missing = evaluateNoRegressionGate(undefined);
    assert.equal(missing.status, "not_run");
    assert.match(missing.detail, /缺 no_regression 证据/);

    const notRun = evaluateNoRegressionGate({ status: "not_run", reason: "样本不足：fixture" });
    assert.equal(notRun.status, "not_run");
    assert.equal(notRun.detail, "样本不足：fixture");

    assert.equal(evaluateNoRegressionGate({ status: "pass", failed: 1, passed: 0, baseline: "b" }).status, "fail");
    assert.equal(evaluateNoRegressionGate({ status: "fail", failed: 1, baseline: "b" }).status, "fail");

    const pass = evaluateNoRegressionGate({ status: "pass", failed: 0, passed: 1, baseline: "rev_live" });
    assert.equal(pass.status, "pass");
    assert.equal(pass.baseline, "rev_live");
    assert.equal(pass.passed, 1);
    assert.equal(pass.failed, 0);
  });

  test("evaluateGates default semantics unchanged: replay/no_regression do not block without requireEvidence", () => {
    const input = { kind: "procedure", title: "默认语义测试", body: "这是一段足够长的 procedure 正文，仅用于验证默认四门语义不变。" };
    const submit = evaluateGates(input);
    assert.equal(submit.structure.status, "pass");
    assert.equal(submit.size.status, "pass");
    assert.equal(submit.replay.status, "not_run");
    assert.equal(submit.no_regression.status, "not_run");
    assert.equal(submit.overall, "pass", "submit (requireEvidence omitted) only requires structure+size");

    const publish = evaluateGates(input, { requireEvidence: true });
    assert.equal(publish.overall, "not_run", "publish (requireEvidence=true) must not hide missing evidence");
  });

  test("parseStoredGates round-trips the new replay evidence (method/command/exit_code/output_digest)", () => {
    const parsed = parseStoredGates({
      structure: { status: "pass" },
      size: { status: "pass" },
      replay: {
        status: "pass",
        command: "deterministic_text_contract_replay:fn_x:fvr_1",
        exit_code: 0,
        output_digest: "a".repeat(64),
        method: "deterministic_text_contract_replay",
      },
      no_regression: { status: "pass", baseline: "fvr_live", passed: 1, failed: 0 },
    });
    assert.equal(parsed.overall, "pass");
    assert.equal(parsed.replay.status, "pass");
    assert.equal(parsed.replay.command, "deterministic_text_contract_replay:fn_x:fvr_1");
    assert.equal(parsed.replay.exit_code, 0);
    assert.equal(parsed.replay.output_digest, "a".repeat(64));
    assert.equal(parsed.replay.method, "deterministic_text_contract_replay");
    assert.equal(parsed.no_regression.baseline, "fvr_live");
    assert.equal(parsed.no_regression.passed, 1);
    assert.equal(parsed.no_regression.failed, 0);
  });

  test("compareNoRegression: null / too-few samples on either side -> null", () => {
    const good = observed(3, 3);
    assert.equal(compareNoRegression({ candidate: null, baseline: good, baselineLocator: "loc" }), null);
    assert.equal(compareNoRegression({ candidate: good, baseline: null, baselineLocator: "loc" }), null);
    assert.equal(compareNoRegression({ candidate: observed(2, 2), baseline: good, baselineLocator: "loc" }), null);
    assert.equal(compareNoRegression({ candidate: good, baseline: observed(2, 2), baselineLocator: "loc" }), null);
    assert.equal(compareNoRegression({ candidate: observed(0, 0), baseline: good, baselineLocator: "loc" }), null);
  });

  test("compareNoRegression: candidate lower -> failed=1; equal/higher -> failed=0; locator passthrough", () => {
    const locator = "fvr_live/Weird ID #1";
    const lower = compareNoRegression({
      candidate: observed(3, 2),
      baseline: observed(3, 3),
      baselineLocator: locator,
    });
    assert.deepEqual(lower, { failed: 1, passed: 0, baseline: locator });

    const equal = compareNoRegression({
      candidate: observed(3, 2),
      baseline: observed(6, 4),
      baselineLocator: locator,
    });
    assert.deepEqual(equal, { failed: 0, passed: 1, baseline: locator });

    const higher = compareNoRegression({
      candidate: observed(4, 4),
      baseline: observed(3, 1),
      baselineLocator: locator,
    });
    assert.deepEqual(higher, { failed: 0, passed: 1, baseline: locator });
    assert.equal(higher.baseline, locator, "baseline locator must be returned verbatim");
  });

  // ═════════════════════════════════════════════════════════════════════════
  section("4. evaluateFunctionRevisionGates — hard gates & blocking policy");
  // ═════════════════════════════════════════════════════════════════════════

  const evalGates = (overrides) =>
    evaluateFunctionRevisionGates({
      functionId: FUNCTION_ID,
      functionName: VALID_FUNCTION_NAME,
      revision: { revisionId: "fvr_cand_002", revision: 2, body: VALID_BODY },
      activeCases: [positiveHitCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 2) },
      candidateObserved: observed(3, 3),
      proposalKind: "improve",
      ...overrides,
    });

  // ── (a) first publish, zero cases ──────────────────────────────────────────
  const firstPublish = evalGates({
    revision: { revisionId: "fvr_cand_001", revision: 1, body: VALID_BODY },
    activeCases: [],
    liveRevision: null,
    candidateObserved: null,
    proposalKind: "create",
  });

  test("first publish with zero active cases: structure/size pass, replay/no_regression not_run, blocking=[]", () => {
    assert.equal(firstPublish.gates.structure.status, "pass");
    assert.equal(firstPublish.gates.size.status, "pass");
    assert.equal(firstPublish.gates.replay.status, "not_run");
    assert.equal(firstPublish.gates.no_regression.status, "not_run");
    assert.equal(firstPublish.gates.overall, "not_run", "overall must honestly stay not_run");
    assert.deepEqual(firstPublish.blocking, []);
    assert.deepEqual(firstPublish.coldStart, { replay: true, noRegression: true });
    assert.equal(firstPublish.baselineRevisionId, null);
    assert.equal(firstPublish.candidateRevisionId, "fvr_cand_001");
    assert.deepEqual(firstPublish.activeCaseIds, []);
    assert.equal(firstPublish.policy, "v2.9-hard-gates-v1");
    assert.equal(firstPublish.gates.replay.method, "deterministic_text_contract_replay");
    assert.match(firstPublish.gates.replay.detail, /无 active 验收案例（冷启动，不计通过）/);
    assert.match(firstPublish.gates.replay.detail, /非真实命令执行/);
    assert.equal(firstPublish.gates.no_regression.detail, "冷启动：无已上线基线");
    assert.equal(firstPublish.gates.no_regression.baseline, undefined);
  });

  // ── (b) full pass: live baseline, active case matches, both sides 3 samples, candidate >= baseline
  const fullPass = evalGates({});

  test("full pass: replay pass + no_regression pass -> blocking=[], overall=pass", () => {
    assert.equal(fullPass.gates.structure.status, "pass");
    assert.equal(fullPass.gates.size.status, "pass");
    assert.equal(fullPass.gates.replay.status, "pass");
    assert.equal(fullPass.gates.no_regression.status, "pass");
    assert.equal(fullPass.gates.overall, "pass");
    assert.deepEqual(fullPass.blocking, []);
    assert.deepEqual(fullPass.coldStart, { replay: false, noRegression: false });
    assert.equal(fullPass.baselineRevisionId, "fvr_live_001");
    assert.equal(fullPass.candidateRevisionId, "fvr_cand_002");
    assert.deepEqual(fullPass.activeCaseIds, ["fca_golden_1"]);
    assert.equal(fullPass.policy, "v2.9-hard-gates-v1");
  });

  test("full pass: replay evidence carries honest method, command, exit_code=0 and the stable digest", () => {
    const r = fullPass.gates.replay;
    assert.equal(r.method, "deterministic_text_contract_replay");
    assert.equal(r.exit_code, 0);
    assert.equal(r.command, "deterministic_text_contract_replay:fn_test_admission:fvr_cand_002");
    assert.match(r.output_digest, /^[0-9a-f]{64}$/);
    const expectedDigest = sha256Hex(
      JSON.stringify({
        functionId: "fn_test_admission",
        revisionId: "fvr_cand_002",
        caseIds: ["fca_golden_1"],
        passed: 1,
        failed: 0,
      }),
    );
    assert.equal(r.output_digest, expectedDigest, "output_digest must be sha256(stable JSON result)");
    assert.match(r.detail, /确定性文本契约回放通过/);
    assert.match(r.detail, /非真实命令执行/);
  });

  test("full pass: no_regression records baseline/passed/failed and real rates + samples", () => {
    const r = fullPass.gates.no_regression;
    assert.equal(r.baseline, "fvr_live_001");
    assert.equal(r.passed, 1);
    assert.equal(r.failed, 0);
    assert.match(r.detail, /不回归通过/);
    assert.match(r.detail, /3\/3/);
    assert.match(r.detail, /2\/3/);
    assert.match(r.detail, /samples=3/);
    assert.match(r.detail, /baseline=fvr_live_001/);
  });

  test("candidate success rate exactly equal to baseline -> no_regression pass (not lower)", () => {
    const equal = evalGates({
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 2) },
      candidateObserved: observed(6, 4),
    });
    assert.equal(equal.gates.no_regression.status, "pass");
    assert.deepEqual(equal.blocking, []);
  });

  // ── (c) candidate lower than baseline ──────────────────────────────────────
  test("candidate success rate lower than live baseline -> no_regression fail, blocking=[no_regression]", () => {
    const lower = evalGates({
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 2),
    });
    assert.equal(lower.gates.structure.status, "pass");
    assert.equal(lower.gates.replay.status, "pass");
    const r = lower.gates.no_regression;
    assert.equal(r.status, "fail");
    assert.equal(r.failed, 1);
    assert.equal(r.passed, 0);
    assert.equal(r.baseline, "fvr_live_001");
    assert.deepEqual(lower.blocking, ["no_regression"]);
    assert.equal(lower.gates.overall, "fail");
    assert.deepEqual(lower.coldStart, { replay: false, noRegression: false });
    assert.match(r.detail, /不回归未通过/);
    assert.match(r.detail, /66\.67%/);
    assert.match(r.detail, /100\.00%/);
    assert.match(r.detail, /samples=3/);
    assert.match(r.detail, /baseline=fvr_live_001/);
  });

  // ── (d) sample shortfall / null observed ───────────────────────────────────
  test("candidate samples < 3 -> no_regression not_run with counts/threshold, blocking=[no_regression]", () => {
    const short = evalGates({
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(2, 2),
    });
    const r = short.gates.no_regression;
    assert.equal(r.status, "not_run");
    assert.equal(r.baseline, "fvr_live_001");
    assert.deepEqual(short.blocking, ["no_regression"]);
    assert.equal(short.gates.overall, "not_run");
    assert.deepEqual(short.coldStart, { replay: false, noRegression: false });
    assert.match(r.detail, /候选 samples=2/);
    assert.match(r.detail, /基线 samples=3/);
    assert.match(r.detail, /MIN_SAMPLES_FOR_SCORE=3/);
    assert.match(r.detail, /baseline=fvr_live_001/);
  });

  test("baseline samples < 3 -> no_regression not_run, blocking=[no_regression]", () => {
    const short = evalGates({
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(2, 2) },
      candidateObserved: observed(3, 3),
    });
    assert.equal(short.gates.no_regression.status, "not_run");
    assert.deepEqual(short.blocking, ["no_regression"]);
    assert.match(short.gates.no_regression.detail, /候选 samples=3/);
    assert.match(short.gates.no_regression.detail, /基线 samples=2/);
  });

  test("candidateObserved null OR baseline observed null -> not_run (null is 0 samples, never a synthetic pass)", () => {
    const noCandidate = evalGates({
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: null,
    });
    assert.equal(noCandidate.gates.no_regression.status, "not_run");
    assert.deepEqual(noCandidate.blocking, ["no_regression"]);
    assert.match(noCandidate.gates.no_regression.detail, /候选 samples=0，基线 samples=3/);

    const noBaselineSamples = evalGates({
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: null },
      candidateObserved: observed(3, 3),
    });
    assert.equal(noBaselineSamples.gates.no_regression.status, "not_run");
    assert.deepEqual(noBaselineSamples.blocking, ["no_regression"]);
    assert.match(noBaselineSamples.gates.no_regression.detail, /候选 samples=3，基线 samples=0/);
  });

  // ── (e) active cases but positive unverified ───────────────────────────────
  test("active cases with unverified positive -> replay not_run, blocking=[replay] (even on first publish)", () => {
    const liveUnverified = evalGates({
      activeCases: [positiveMissCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 3),
    });
    assert.equal(liveUnverified.gates.replay.status, "not_run");
    assert.equal(liveUnverified.gates.no_regression.status, "pass");
    assert.deepEqual(liveUnverified.blocking, ["replay"]);
    assert.equal(liveUnverified.gates.overall, "not_run");
    assert.equal(liveUnverified.gates.replay.method, "deterministic_text_contract_replay");
    assert.match(liveUnverified.gates.replay.detail, /确定性文本契约回放：0\/1 命中，1 条正向未验证/);
    assert.match(liveUnverified.gates.replay.detail, /非真实命令执行/);
    assert.deepEqual(liveUnverified.coldStart, { replay: false, noRegression: false });

    const firstPublishWithCases = evalGates({
      revision: { revisionId: "fvr_cand_001", revision: 1, body: VALID_BODY },
      activeCases: [positiveMissCase],
      liveRevision: null,
      candidateObserved: null,
      proposalKind: "create",
    });
    assert.equal(firstPublishWithCases.gates.replay.status, "not_run");
    assert.deepEqual(firstPublishWithCases.blocking, ["replay"], "cases exist but unverified => NOT a cold start");
    assert.deepEqual(firstPublishWithCases.coldStart, { replay: false, noRegression: true });
  });

  test("first publish with active cases all matched -> replay pass, no_regression tolerated not_run", () => {
    const firstWithCase = evalGates({
      revision: { revisionId: "fvr_cand_001", revision: 1, body: VALID_BODY },
      activeCases: [positiveHitCase],
      liveRevision: null,
      candidateObserved: null,
      proposalKind: "create",
    });
    assert.equal(firstWithCase.gates.replay.status, "pass");
    assert.equal(firstWithCase.gates.no_regression.status, "not_run");
    assert.deepEqual(firstWithCase.blocking, []);
    assert.deepEqual(firstWithCase.coldStart, { replay: false, noRegression: true });
    assert.equal(firstWithCase.gates.overall, "not_run");
  });

  test("live baseline + zero active cases is NOT cold start -> replay not_run blocks", () => {
    const noCases = evalGates({ activeCases: [] });
    assert.equal(noCases.gates.replay.status, "not_run");
    assert.deepEqual(noCases.blocking, ["replay"]);
    assert.match(noCases.gates.replay.detail, /无 active 验收案例（冷启动，不计通过）/);
    assert.equal(noCases.coldStart.replay, false);
  });

  test("negative case violated -> replay fail (not not_run), detail names failed title, blocks even with pass samples", () => {
    const violated = evalGates({
      revision: { revisionId: "fvr_cand_002", revision: 2, body: AFFIRMATIVE_VIOLATION_BODY },
      activeCases: [negativeCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 3),
    });
    assert.equal(violated.gates.replay.status, "fail");
    assert.equal(violated.gates.replay.method, "deterministic_text_contract_replay");
    assert.match(violated.gates.replay.detail, /禁止跳过备份直接删除生产库/);
    assert.match(violated.gates.replay.detail, /确定性文本契约回放未通过/);
    assert.equal(violated.gates.no_regression.status, "pass");
    assert.deepEqual(violated.blocking, ["replay"]);
    assert.equal(violated.gates.overall, "fail");
  });

  test("steps participate in replay text: tokens only in step title/instruction/acceptance all match", () => {
    const stepCases = [
      { caseId: "fca_step_title", kind: "golden", title: "step title", expectedBehavior: "灰度放量", avoidBehavior: "" },
      { caseId: "fca_step_instr", kind: "golden", title: "step instruction", expectedBehavior: "幂等重试", avoidBehavior: "" },
      { caseId: "fca_step_accept", kind: "golden", title: "step acceptance", expectedBehavior: "双运行时校验", avoidBehavior: "" },
    ];
    const bodyWithoutExpected = "执行发布前检查。";
    const steps = [
      {
        title: "灰度放量",
        instruction: "网络失败时执行幂等重试",
        acceptance: "必须完成双运行时校验",
      },
    ];
    const withoutSteps = evalGates({
      revision: { revisionId: "fvr_cand_003", revision: 3, body: bodyWithoutExpected },
      activeCases: stepCases,
    });
    assert.equal(withoutSteps.gates.replay.status, "not_run", "body alone lacks the expected tokens");
    assert.equal(withoutSteps.gates.replay.method, "deterministic_text_contract_replay");

    const withSteps = evalGates({
      revision: { revisionId: "fvr_cand_003", revision: 3, body: bodyWithoutExpected, steps },
      activeCases: stepCases,
    });
    assert.equal(withSteps.gates.replay.status, "pass", "all 3 step fields must contribute to the replay text");
    assert.deepEqual(withSteps.activeCaseIds, ["fca_step_title", "fca_step_instr", "fca_step_accept"]);
    assert.deepEqual(withSteps.blocking, []);
  });

  // ── (f) deprecate policy ───────────────────────────────────────────────────
  test("deprecate tolerates replay/no_regression not_run -> blocking excludes both (case-insensitive)", () => {
    const deprecate = evalGates({
      activeCases: [positiveMissCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: null,
      proposalKind: "DEPRECATE",
    });
    assert.equal(deprecate.gates.replay.status, "not_run");
    assert.equal(deprecate.gates.no_regression.status, "not_run");
    assert.deepEqual(deprecate.blocking, []);
    assert.deepEqual(deprecate.coldStart, { replay: true, noRegression: true });
    assert.equal(deprecate.gates.overall, "not_run");
  });

  test("deprecate never tolerates replay FAIL -> blocking still includes replay", () => {
    const failedDeprecate = evalGates({
      revision: { revisionId: "fvr_cand_002", revision: 2, body: AFFIRMATIVE_VIOLATION_BODY },
      activeCases: [negativeCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 3),
      proposalKind: "deprecate",
    });
    assert.equal(failedDeprecate.gates.replay.status, "fail");
    assert.equal(failedDeprecate.gates.no_regression.status, "pass");
    assert.deepEqual(failedDeprecate.blocking, ["replay"]);
    assert.equal(failedDeprecate.coldStart.replay, false);
  });

  // ── (g) merge policy ───────────────────────────────────────────────────────
  test("merge + live baseline + replay pass + no candidate samples -> no_regression not_run but NOT blocking", () => {
    const merge = evalGates({
      activeCases: [positiveHitCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: null,
      proposalKind: "merge",
    });
    assert.equal(merge.gates.replay.status, "pass");
    assert.equal(merge.gates.no_regression.status, "not_run");
    assert.equal(merge.gates.no_regression.baseline, "fvr_live_001");
    assert.deepEqual(merge.blocking, []);
    assert.deepEqual(merge.coldStart, { replay: false, noRegression: true });
    assert.equal(merge.gates.overall, "not_run");
    assert.match(merge.gates.no_regression.detail, /候选 samples=0/);
    assert.match(merge.gates.no_regression.detail, /基线 samples=3/);
    assert.match(merge.gates.no_regression.detail, /MIN_SAMPLES_FOR_SCORE=3/);
  });

  test("merge does NOT waive an unverified active case -> replay blocks", () => {
    const mergeUnverified = evalGates({
      activeCases: [positiveMissCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 3),
      proposalKind: "merge",
    });
    assert.equal(mergeUnverified.gates.replay.status, "not_run");
    assert.equal(mergeUnverified.gates.no_regression.status, "pass");
    assert.deepEqual(mergeUnverified.blocking, ["replay"]);
  });

  // ── (h) structure / size failures ──────────────────────────────────────────
  test("credential-shaped body -> structure fail -> blocking includes structure (replay/no_regression still pass)", () => {
    const credential = evalGates({
      revision: {
        revisionId: "fvr_cand_002",
        revision: 2,
        body: "发布前必须完成双运行时校验，凭证示例 sk-test-only-not-a-real-key。",
      },
    });
    assert.equal(credential.gates.structure.status, "fail");
    assert.match(credential.gates.structure.detail, /疑似凭证/);
    assert.equal(credential.gates.size.status, "pass");
    assert.equal(credential.gates.replay.status, "pass");
    assert.equal(credential.gates.no_regression.status, "pass");
    assert.deepEqual(credential.blocking, ["structure"]);
    assert.equal(credential.gates.overall, "fail");
    assert.deepEqual(credential.coldStart, { replay: false, noRegression: false });
  });

  test("oversized body -> structure and size fail; first-publish cold start does not hide them", () => {
    const huge = evalGates({
      revision: { revisionId: "fvr_cand_001", revision: 1, body: "长".repeat(11_000) },
      activeCases: [],
      liveRevision: null,
      candidateObserved: null,
      proposalKind: "create",
    });
    assert.equal(huge.gates.structure.status, "fail");
    assert.equal(huge.gates.size.status, "fail");
    assert.equal(huge.gates.replay.status, "not_run");
    assert.equal(huge.gates.no_regression.status, "not_run");
    assert.deepEqual(huge.blocking, ["structure", "size"]);
    assert.equal(huge.gates.overall, "fail");
    assert.deepEqual(huge.coldStart, { replay: true, noRegression: true });
  });

  test("blocking order is fixed: [structure, size, replay, no_regression]", () => {
    const everything = evalGates({
      revision: {
        revisionId: "fvr_cand_002",
        revision: 2,
        body: `sk-test 直接删除生产数据库文件。${"长".repeat(11_000)}`,
      },
      activeCases: [negativeCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 1),
    });
    assert.equal(everything.gates.structure.status, "fail");
    assert.equal(everything.gates.size.status, "fail");
    assert.equal(everything.gates.replay.status, "fail");
    assert.equal(everything.gates.no_regression.status, "fail");
    assert.deepEqual(everything.blocking, ["structure", "size", "replay", "no_regression"]);
    assert.equal(everything.gates.overall, "fail");
  });

  // ── (i) candidate is the live revision ─────────────────────────────────────
  test("candidate revisionId === live revisionId -> no_regression not_run 「候选即当前基线」, blocks", () => {
    const same = evalGates({
      revision: { revisionId: "fvr_live_001", revision: 1, body: VALID_BODY },
      activeCases: [positiveHitCase],
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 3),
    });
    assert.equal(same.gates.replay.status, "pass");
    assert.equal(same.gates.no_regression.status, "not_run");
    assert.equal(same.gates.no_regression.detail, "候选即当前基线");
    assert.equal(same.gates.no_regression.baseline, "fvr_live_001");
    assert.deepEqual(same.blocking, ["no_regression"]);
    assert.equal(same.baselineRevisionId, "fvr_live_001");
  });

  // ── (l) summarizeGateBlocking ──────────────────────────────────────────────
  test("summarizeGateBlocking: one line with every gate status, reason and blocking gate names", () => {
    const passText = summarizeGateBlocking(fullPass);
    assert.equal(typeof passText, "string");
    assert.equal(/\n/.test(passText), false, "summary must stay one line");
    assert.match(passText, /structure=pass/);
    assert.match(passText, /size=pass/);
    assert.match(passText, /replay=pass/);
    assert.match(passText, /no_regression=pass/);
    assert.match(passText, /阻断门=无/);
    assert.match(passText, /总体 pass/);

    const lower = evalGates({
      liveRevision: { revisionId: "fvr_live_001", revision: 1, observed: observed(3, 3) },
      candidateObserved: observed(3, 2),
    });
    const blockedText = summarizeGateBlocking(lower);
    assert.equal(/\n/.test(blockedText), false);
    assert.match(blockedText, /no_regression=fail：不回归未通过/);
    assert.match(blockedText, /阻断门=no_regression/);
    assert.match(blockedText, /总体 fail/);
  });

  // ── result ─────────────────────────────────────────────────────────────────
  console.log("");
  if (failures.length > 0) {
    console.error(`verify-function-admission: FAIL (${failures.length} failed, ${passedTests} passed)`);
    for (const f of failures) console.error(`  - ${f.name}`);
    process.exitCode = 1;
    return;
  }
  console.log(`verify-function-admission: PASS (${passedTests} checks, 0 failed)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
