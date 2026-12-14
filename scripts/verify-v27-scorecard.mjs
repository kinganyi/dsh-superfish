#!/usr/bin/env node
/**
 * v2.7 Scorecard & Governance Verification Suite (`scripts/verify-v27-scorecard.mjs`).
 *
 * Owner line: `superfish-2` / branch `feat/v27-scorecard-gov`.
 *
 * Coverage grows batch by batch per the approved work order (WO-V27-SF2):
 *   W1 (this file, now)  → C3 no auto-publish on calibration bootstrap
 *                        → C4 `brewing` proposal must not be adoptable
 *   W2–W5 (to be added)  → A1 alias table, A2–A7 four gates, B1–B4, C1/C2/C5/C6
 *
 * Every assertion here is designed to be FAILABLE:
 *   - C4 is proven by a PAIR (brewing rejected + ready accepted), so a blanket
 *     `return false` stub would fail the second half and an absent check would
 *     fail the first half.
 *   - C3 is a source-level guard (its bootstrap branch only runs on a
 *     zero-function DB, which the real deployment never hits) and ships with an
 *     inline mutation self-proof that the same predicate rejects `published`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // ignore transient Windows handle release
  }
}

/**
 * Source-level predicate for C3.
 * Asserts the calibration-bootstrap INSERT creates a `draft` function and never a `published` one.
 * Exported as a plain function so the mutation self-proof below can feed it a bad clause.
 */
function assertCalibrationBootstrapIsDraft(valuesClause) {
  assert.match(valuesClause, /'draft'/, "calibration bootstrap MUST create the bucket as 'draft'");
  assert.equal(
    /'published'/.test(valuesClause),
    false,
    "calibration bootstrap MUST NOT auto-publish a Function (docs/01 拍板 5: publishing is human-gated)",
  );
}

async function main() {
  const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
  const tmp = mkdtempSync(join(tmpdir(), "sf-v27-scorecard-"));
  try {
    // v2.7 B1: dynamic live-agent list + a recording actionCards stub, so the SAME host can prove
    // both delivery tiers (real ready card when an agent exists, sf_attention row when it does not).
    let liveAgents = [];
    const recordedCards = [];
    // Minimal mock DSH host context. Optional services return undefined; only the ones the
    // adoption / signal paths actually touch are provided.
    const mockCtx = {
      on() {
        return () => {};
      },
      get(serviceName) {
        if (serviceName === "agents") {
          return {
            async withoutInitiator(fn) {
              return await fn();
            },
            list() {
              return liveAgents;
            },
          };
        }
        if (serviceName === "actionCards") {
          return {
            register() {
              return () => {};
            },
            record(agent, decision) {
              recordedCards.push({ agent, decision });
            },
          };
        }
        if (serviceName === "agentDefaultModel") {
          return {
            currentSelection() {
              return { provider: "deepseek-account", model: "deepseek-flash" };
            },
          };
        }
        return undefined;
      },
    };

    const callApi = async (handler, method, url, body) => {
      let statusCode = 0;
      let raw = "";
      const req = { method, url, ...(body !== undefined ? { body } : {}) };
      const res = {
        writeHead(code) {
          statusCode = code;
        },
        end(chunk) {
          raw = String(chunk ?? "");
        },
      };
      await handler(req, res);
      return { statusCode, json: raw ? JSON.parse(raw) : null };
    };

    const handle = hostMod.applyForTest(mockCtx, { dataDir: tmp, aiWorkerEnabled: false });
    assert.ok(handle && handle.engine, "applyForTest must return an engine handle");
    const { engine } = handle;

    // ── Test 1 (C4): a `brewing` proposal must be REJECTED at adoption ──────────────
    // Too-short body is a deterministic way to keep a proposal in `brewing`
    // (preflight structure gate fails; it never enters the ready inbox).
    const brewingProp = engine.proposeEvolutionItem({
      scopeId: "release-ops",
      kind: "lesson",
      title: "短",
      body: "太短",
      proposedBy: "ai:test",
      autoPreflight: true,
    });
    assert.equal(brewingProp.ok, true, "proposeEvolutionItem must succeed");
    assert.equal(brewingProp.data.readyState, "brewing", "short proposal must stay in brewing");

    const refused = engine.adoptEvolutionProposal({
      proposalId: brewingProp.data.proposalId,
      actorId: "owner",
    });
    assert.equal(refused.ok, false, "C4: a brewing proposal MUST NOT be adoptable");
    assert.equal(refused.code, "PROPOSAL_NOT_READY", "C4: refusal must use PROPOSAL_NOT_READY");
    assert.match(
      String(refused.message),
      /brewing/,
      "C4: refusal message must disclose the actual ready_state so a human can act on it",
    );

    // The proposal must be untouched by the refused attempt.
    const stillBrewing = engine.getEvolutionProposal(brewingProp.data.proposalId);
    assert.equal(stillBrewing.ok, true);
    assert.equal(stillBrewing.data.status, "proposed", "C4: refused adoption must not change status");
    assert.equal(stillBrewing.data.readyState, "brewing", "C4: refused adoption must not flip ready_state");

    // ── Test 2 (C4 反向): a `ready` proposal must still be ACCEPTED ────────────────
    // This half is what makes Test 1 a real gate instead of a blanket refusal.
    const fnRes = engine.createFunction(
      {
        slug: "release-ops",
        name: "发布与验证规范",
        summary: "发布前质量门禁",
        level: "L2",
        status: "published",
        covers: ["发布", "回归测试"],
        doesNotCover: [],
        body: "发布前必须验证双运行时。",
      },
      "owner",
    );
    assert.equal(fnRes.ok, true, "seeding a published function must succeed");
    const fnId = fnRes.data.functionId;

    const negCase = engine.addFunctionCase(
      fnId,
      {
        kind: "negative",
        sourceKind: "manual",
        sourceRef: "seed",
        title: "禁止跳过备份直接删除生产库",
        expectedBehavior: "先执行热备份再操作",
        avoidBehavior: "直接删除生产数据库文件",
      },
      "owner",
    );
    assert.equal(negCase.ok, true, "seeding a negative case must succeed");

    const readyProp = engine.proposeEvolutionItem({
      scopeId: "release-ops",
      kind: "rule",
      title: "变更前必须跑完双运行时验证",
      body: "任何发布变更都必须通过系统 Node 与 DSH Electron Node 双运行时校验，不得跳过热备份。",
      proposedBy: "worker:seed",
      autoPreflight: true,
    });
    assert.equal(readyProp.ok, true);
    assert.equal(readyProp.data.readyState, "ready", "valid proposal in a cased domain must be ready");

    const accepted = engine.adoptEvolutionProposal({
      proposalId: readyProp.data.proposalId,
      actorId: "owner",
    });
    assert.equal(accepted.ok, true, "C4 inverse: a ready proposal MUST still be adoptable");
    assert.ok(accepted.data.publishedEntryId.length > 0, "adoption must publish a real memory entry");

    console.log("  [1/6] C4 ready-gate OK (brewing rejected with PROPOSAL_NOT_READY, ready accepted)");

    // ── Test 3 (C3): calibration bootstrap must never auto-publish ─────────────────
    const m4Src = readFileSync(join(PLUGIN_DIR, "src", "storage", "m4-decision-evolution-store.ts"), "utf8");
    const bootstrapMatch = m4Src.match(/INSERT OR IGNORE INTO sf_functions[\s\S]*?VALUES\s*\(([\s\S]*?)\)/);
    assert.ok(bootstrapMatch, "C3: calibration bootstrap INSERT must exist in m4");
    assertCalibrationBootstrapIsDraft(bootstrapMatch[1]);

    // Mutation self-proof: the very same predicate must reject the old `published` form,
    // so this guard cannot silently pass if someone flips it back.
    assert.throws(
      () => assertCalibrationBootstrapIsDraft("?, 'general-calibration', '通用协作偏好校准', 'x', 'L1', 'published', 1, ?, ?"),
      /MUST create the bucket as 'draft'/,
      "C3 mutation self-proof: the predicate must reject a 'published' bootstrap",
    );

    console.log("  [2/6] C3 no-auto-publish OK (bootstrap is draft; published variant rejected by mutation proof)");

    // ── Test 4 (A1): an UNMAPPED scope must stay unknown — no silent case attribution ──────────
    // Before v2.7 a scope with no matching Function fell through to `ORDER BY created_at ASC LIMIT 1`
    // and its distilled calibration case landed on whichever Function was created first. That is how
    // 30 cases from 5 unrelated domains piled onto `fn_role_ai_manju`. Now the signal is still
    // recorded, but NO case may be created.
    const unmappedScope = "brand-new-domain-cn";
    const unmappedProp = engine.proposeEvolutionItem({
      scopeId: unmappedScope,
      kind: "rule",
      title: "飞书文档录入前保留原始标题层级",
      body: "批量导入飞书 Markdown 文档时，保留原文的一级与二级标题结构，方便双向链接与后续检索。",
      proposedBy: "worker:seed",
      autoPreflight: true,
    });
    assert.equal(unmappedProp.ok, true, "A1: proposing in an unmapped scope must succeed");
    assert.equal(unmappedProp.data.readyState, "ready", "A1: cold-start scope should still become ready");

    const unmappedAdopt = engine.adoptEvolutionProposal({
      proposalId: unmappedProp.data.proposalId,
      editedTitle: "飞书文档录入前必须保留原始标题层级",
      editedBody: "批量导入飞书 Markdown 文档时，必须原样保留一二级标题结构，便于双向链接与检索。",
      note: "tighten_wording",
      actorId: "owner",
    });
    assert.equal(unmappedAdopt.ok, true, "A1: a ready proposal in an unmapped scope must still be adoptable");
    assert.equal(
      unmappedAdopt.data.distilledCaseId,
      null,
      "A1: an unmapped scope MUST NOT create a calibration case "
        + "(silently attributing it to an arbitrary Function is exactly the bug being fixed)",
    );

    // A1 source-level guard: the alias lookup must be attempted BEFORE the legacy equality match,
    // otherwise a Chinese scope still misses first and falls through to whatever comes next.
    const aliasIdx = m4Src.indexOf("sf_function_scope_aliases");
    const legacyIdx = m4Src.indexOf("WHERE slug = ? OR origin_role_key = ? OR function_id = ?");
    assert.ok(aliasIdx > 0, "A1: findLinkedFunction must query sf_function_scope_aliases");
    assert.ok(legacyIdx > 0, "A1: the legacy exact match must remain for ASCII slugs / role keys");
    assert.ok(
      aliasIdx < legacyIdx,
      "A1: the alias lookup MUST run before the legacy equality match, else Chinese scopes still miss",
    );

    console.log("  [3/6] A1 unknown-scope isolation OK (no silent case attribution)");

    // ── Test 5 (A6): a case's captured input_json must be plumbed through, not dropped ──────────
    // The replay matcher deliberately does NOT score free-form input (that would silently change
    // gate outcomes), so the guarantee here is the contract + data path, not a behaviour change.
    assert.ok(
      m4Src.includes("avoid_behavior, input_json FROM sf_function_cases"),
      "A6: getCasesForScope must SELECT input_json",
    );
    assert.ok(
      m4Src.includes("input: parseJsonSafe<Record<string, unknown>>(r.input_json, {})"),
      "A6: the replay case mapping must carry input through instead of discarding it",
    );
    console.log("  [4/6] A6 input_json plumbing OK (contract extended, data path wired)");

    // ── Test 6 (A3/A4): recordFunctionOutcome must accumulate observed_json and compute utility ──
    // Before v2.7 nothing ever wrote observed_json (zero `UPDATE … observed_json` repo-wide) and
    // utility_json was a literal '{}', so「变强可对账」had no technical carrier.
    const scoreFn = engine.createFunction(
      {
        slug: "scorecard-probe",
        name: "记分卡探针",
        summary: "验证观测累积与效用计算",
        level: "L1",
        status: "draft",
        covers: [],
        doesNotCover: [],
        body: "初版正文，用于观测累积验证。",
      },
      "owner",
    );
    assert.equal(scoreFn.ok, true, "A3: seeding a probe function must succeed");
    const scoreFnId = scoreFn.data.functionId;

    const beforeScore = engine.getFunctionDetail(scoreFnId);
    assert.equal(beforeScore.ok, true);
    assert.equal(
      beforeScore.data.revisions.some((r) => Number(r.observedJson?.samples ?? 0) > 0),
      false,
      "A3: a fresh revision must start with zero observed samples",
    );

    const outcomeRes = engine.recordFunctionOutcome(scoreFnId, true, "首次成功", "owner");
    assert.equal(outcomeRes.ok, true, "A3: recordFunctionOutcome must succeed");

    const afterScore = engine.getFunctionDetail(scoreFnId);
    const observedRev = afterScore.data.revisions.find((r) => Number(r.observedJson?.samples ?? 0) > 0);
    assert.ok(observedRev, "A3: some revision must now carry observed samples");
    assert.equal(Number(observedRev.observedJson.samples), 1, "A3: samples must increment to 1");
    assert.equal(Number(observedRev.observedJson.successCount), 1, "A3: successCount must increment");
    assert.ok(
      observedRev.utilityJson !== undefined && observedRev.utilityJson !== null
        && Object.keys(observedRev.utilityJson).length > 0,
      "A4: utility_json must hold a computed score, not the legacy empty object",
    );
    console.log("  [5/6] A3/A4 observed accumulation & utility OK");

    // ── Test 7 (A7): submit / publish must actually consult the gates ─────────────────────────────
    // Behavioural proof lives in verify-phase-c-cognition (T8 still publishes successfully, so the
    // gate did not freeze the happy path). Here we assert the wiring exists at all — before v2.7
    // `gates_json` was referenced by zero validation branches.
    const m2Src = readFileSync(join(PLUGIN_DIR, "src", "storage", "m2-bots-functions-store.ts"), "utf8");
    assert.ok(m2Src.includes("ADMISSION_STRUCTURE_FAILED"), "A7: submit must reject structure failures");
    assert.ok(m2Src.includes("ADMISSION_SIZE_FAILED"), "A7: submit must reject size failures");
    assert.ok(m2Src.includes("ADMISSION_GATE_FAILED"), "A7: publish must reject gate failures");
    assert.ok(
      m2Src.includes("SET gates_json = ?"),
      "A7: publish must persist the truthful four-gate snapshot into gates_json",
    );
    console.log("  [6/6] A7 gate wiring OK (submit + publish consult gates; snapshot persisted)");

    // ── Test 7 (B1): a proposal crossing into `ready` must reach a human ─────────────────────
    // Two tiers, both failable: (a) no live agent -> sf_attention row; (b) live agent -> real L1
    // card with phase "ready". Before v2.7 the transition emitted nothing, which is exactly why
    // production `sf_attention` stayed at 0 while dozens of proposals sat ready.
    liveAgents = [];
    const b1Degraded = engine.proposeEvolutionItem({
      scopeId: "b1-degraded-scope",
      kind: "lesson",
      title: "录入外部文档前先核对标题层级",
      body: "批量录入外部 Markdown 文档前，必须先核对其标题层级与原文一致，避免后续检索出现断裂。",
      proposedBy: "analysis:anb_SHADOWED_FOR_TEST",
      autoPreflight: true,
    });
    assert.equal(b1Degraded.ok, true);
    assert.equal(b1Degraded.data.readyState, "ready");
    const b1DegradedEffects = b1Degraded.effects.filter((e) => e.kind === "notify_proposal_ready");
    assert.equal(b1DegradedEffects.length, 1, "B1: ready transition MUST emit notify_proposal_ready");
    await handle.outbox.flush(b1Degraded.effects);
    const degradedRows = engine
      .listAttentionItems({ targetKind: "human" })
      .data.filter((a) => a.kind === "ready" && a.sourceId === b1Degraded.data.proposalId);
    assert.equal(degradedRows.length, 1, "B1: without a live agent the 熟件 MUST land in sf_attention");
    assert.equal(degradedRows[0].dedupKey, `ready:${b1Degraded.data.proposalId}`);
    assert.equal(degradedRows[0].sourceKind, "admission");
    assert.equal(degradedRows[0].topicKey, "scope:b1-degraded-scope");
    assert.equal(recordedCards.length, 0, "B1: no live agent means no L1 card may be forced");

    liveAgents = [{ agentId: "agent-live-1" }];
    const b1Card = engine.proposeEvolutionItem({
      scopeId: "b1-card-scope",
      kind: "rule",
      title: "提案就绪后必须立刻呈批",
      body: "后台预检一旦判定提案已经就绪，必须立刻把它送到人类面前，不得只在数据库里等待。",
      proposedBy: "worker:b1",
      autoPreflight: true,
    });
    assert.equal(b1Card.ok, true);
    assert.equal(b1Card.data.readyState, "ready");
    const cardsBefore = recordedCards.length;
    await handle.outbox.flush(b1Card.effects);
    const readyDecision = recordedCards
      .slice(cardsBefore)
      .map((entry) => entry.decision)
      .find((decision) => decision.phase === "ready");
    assert.ok(readyDecision, "B1: with a live agent the ready 熟件 MUST be recorded as an L1 card");
    assert.equal(readyDecision.action, "superfish.decision");
    assert.equal(readyDecision.cardId, `sf-ready:${b1Card.data.proposalId}`);
    assert.equal(readyDecision.data.proposalId, b1Card.data.proposalId);
    assert.ok(
      !/anb_|adm_|analysis:/.test(`${readyDecision.data.headline} ${readyDecision.data.summary}`),
      "B1: ready card copy must be plain human language, never internal identifiers",
    );

    // Negative: re-running preflight on an already-ready proposal must NOT re-announce it.
    const redundantPreflight = engine.preflightEvolutionProposal(b1Card.data.proposalId);
    assert.equal(redundantPreflight.ok, true);
    assert.equal(
      redundantPreflight.effects.filter((e) => e.kind === "notify_proposal_ready").length,
      0,
      "B1: ready -> ready must not re-emit (otherwise the 24h dedup counter gets spammed)",
    );
    console.log("  [B1] ready dispatch OK (attention fallback + real L1 card, no duplicate emit)");

    // ── Test 8 (B2): `scope:*` push decay must be READ, not just written ────────────────────
    // Rejecting proposals bumps `bumpAttentionDecay("scope:<scopeId>")`; Push used to read only its
    // private topic keys. The pair below (decayed probe vs untouched control) is the anti-false-green
    // proof: a blanket `return 1.0` stub fails the probe score, a keys-mismatch fails the reason.
    const decayProbeFn = engine.createFunction(
      {
        slug: "push-decay-probe",
        name: "降权探针职能",
        summary: "用于验证 scope 降权被推送侧读取",
        level: "L1",
        status: "published",
        covers: [],
        doesNotCover: [],
        body: "降权探针正文。",
      },
      "owner",
    );
    assert.equal(decayProbeFn.ok, true);
    const decayControlFn = engine.createFunction(
      {
        slug: "push-decay-control",
        name: "降权对照组职能",
        summary: "无降权对照",
        level: "L1",
        status: "published",
        covers: [],
        doesNotCover: [],
        body: "对照组正文。",
      },
      "owner",
    );
    assert.equal(decayControlFn.ok, true);
    for (const fnId of [decayProbeFn.data.functionId, decayControlFn.data.functionId]) {
      engine.recordFunctionOutcome(fnId, false, "decay seed 1", "runtime");
      engine.recordFunctionOutcome(fnId, false, "decay seed 2", "runtime");
      const third = engine.recordFunctionOutcome(fnId, false, "decay seed 3", "runtime");
      assert.equal(third.data.circuitBroken, true, "B2: three consecutive failures must trip the breaker");
    }
    for (const [index, body] of [
      "发布节奏必须保持每周一次，避免长期不发布导致风险堆积。",
      "发布节奏需要每周复盘一次，把遗漏的检查项补回清单。",
    ].entries()) {
      const prop = engine.proposeEvolutionItem({
        scopeId: "push-decay-probe",
        kind: "rule",
        title: `发布节奏约定 ${index + 1}`,
        body,
        proposedBy: "worker:decay",
        autoPreflight: true,
      });
      assert.equal(prop.ok, true);
      const rejected = engine.rejectEvolutionProposal({
        proposalId: prop.data.proposalId,
        reason: "暂不需要",
        actorId: "owner",
      });
      assert.equal(rejected.ok, true, "B2: rejection must bump the scope attention decay");
    }
    const pushed = engine.evaluatePushCandidates({});
    assert.equal(pushed.ok, true);
    const probePush = pushed.data.find((p) => p.provenanceId === decayProbeFn.data.functionId);
    const controlPush = pushed.data.find((p) => p.provenanceId === decayControlFn.data.functionId);
    assert.ok(probePush, "B2: the blocked probe function must appear in the push candidates");
    assert.ok(controlPush, "B2: the blocked control function must appear in the push candidates");
    assert.equal(controlPush.score, 88, "B2: an undecayed scope must keep the full score");
    assert.equal(controlPush.decayReason, undefined, "B2: no decay reason without a decayed scope");
    assert.equal(probePush.score, 44, "B2: `scope:*` decay MUST be read (88 * 0.5 = 44)");
    assert.equal(
      probePush.decayReason,
      "scope_decay:scope:push-decay-probe",
      "B2: the push payload must disclose which scope caused the down-weighting",
    );
    console.log("  [B2] scope decay read OK (probe 44 vs control 88 + named decay reason)");

    // ── Test 9 (B3): `parked` tasks must be resumable / disposable ──────────────────────────
    const bulkTask = engine.enqueueAiTask({
      kind: "judge",
      scope: "global",
      payload: { summary: "B3 恢复执行器探针" },
      estimateUnits: 999999,
    });
    assert.equal(bulkTask.ok, true);
    let parkedTaskId = null;
    for (let attempt = 0; attempt < 12 && !parkedTaskId; attempt += 1) {
      const lease = engine.leaseNextAiTask();
      assert.equal(lease.ok, true);
      if (lease.data.parkedTaskId) parkedTaskId = lease.data.parkedTaskId;
      if (!lease.data.leased && !lease.data.parkedTaskId) break;
    }
    assert.equal(parkedTaskId, bulkTask.data.taskId, "B3: the oversized task must be parked by budget");
    const parkedView = engine.listAiTasks().data.find((t) => t.taskId === bulkTask.data.taskId);
    assert.equal(parkedView.status, "parked");

    const requeued = engine.unparkAiTask(bulkTask.data.taskId, "requeue", "owner", "预算恢复后重试");
    assert.equal(requeued.ok, true, "B3: a parked task MUST be requeue-able by the owner");
    assert.equal(requeued.data.status, "queued");
    assert.equal(requeued.data.resolution, "unparked");
    assert.ok(requeued.data.pendingClosed >= 1, "B3: the open sf_ai_pending row must be settled");
    assert.ok(
      requeued.effects.some((e) => e.kind === "schedule_ai_task" && e.taskId === bulkTask.data.taskId),
      "B3: requeue MUST immediately wake the worker through schedule_ai_task",
    );
    const requeueAgain = engine.unparkAiTask(bulkTask.data.taskId, "requeue", "owner");
    assert.equal(requeueAgain.ok, false);
    assert.equal(requeueAgain.code, "TASK_NOT_PARKED", "B3: a queued task must not be unparked twice");

    engine.parkAiTask(bulkTask.data.taskId, "quota_exhausted", { note: "B3 二次停泊" });
    const unparkRoute = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/evolution/tasks/${bulkTask.data.taskId}/unpark`,
      { action: "dismiss", note: "确认放弃" },
    );
    assert.equal(unparkRoute.statusCode, 200, "B3: POST /evolution/tasks/:id/unpark must be wired");
    assert.equal(unparkRoute.json.data.resolution, "expired");
    const dismissedView = engine.listAiTasks().data.find((t) => t.taskId === bulkTask.data.taskId);
    assert.equal(dismissedView.status, "expired", "B3: dismiss must expire the task");
    const badAction = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/evolution/tasks/${bulkTask.data.taskId}/unpark`,
      { action: "explode" },
    );
    assert.equal(badAction.statusCode, 400, "B3: unknown unpark actions must be rejected");
    assert.equal(badAction.json.error.code, "INVALID_UNPARK_ACTION");
    const missingTask = engine.unparkAiTask("ait_missing", "requeue", "owner", "not found");
    assert.equal(missingTask.ok, false);
    assert.equal(missingTask.code, "TASK_NOT_FOUND");
    console.log("  [B3] parked recovery OK (requeue -> queued, dismiss -> expired, both audited)");

    // ── Test 10 (C2): four human gates really block non-human actors (#2 / #4 / #5 / #7) ────
    // #2 cross-session memory admission
    const admissionProp = engine.proposeEvolutionItem({
      scopeId: "c2-admission-scope",
      kind: "rule",
      title: "跨会话准入必须由人签字",
      body: "任何跨会话共享的记忆都必须由人类所有者签字放行，BOT 只能提案不能自批。",
      proposedBy: "worker:c2-admission",
      autoPreflight: true,
    });
    assert.equal(admissionProp.data.readyState, "ready");
    const botAdmit = engine.adoptEvolutionProposal({
      proposalId: admissionProp.data.proposalId,
      actorId: "worker:c2-admission",
      actorKind: "worker",
    });
    assert.equal(botAdmit.ok, false, "C2#2: a BOT must NOT be able to adopt a cross-session admission");
    assert.equal(botAdmit.code, "HUMAN_GATE_REQUIRED");
    const untouchedProp = engine.getEvolutionProposal(admissionProp.data.proposalId);
    assert.equal(untouchedProp.data.status, "proposed", "C2#2: refusal must have zero business side effects");
    const policyAdmit = engine.evaluatePolicy({
      actorKind: "bot",
      actorId: "worker:c2-admission",
      capability: "mem_admission.admit",
      scopeKind: "global",
      scopeId: "*",
      humanApprovalVerified: false,
      writeAudit: false,
    });
    assert.equal(policyAdmit.data.allowed, false);
    assert.equal(policyAdmit.data.layer, "L5_outbound_human_gate");
    assert.equal(policyAdmit.data.requiresHumanGate, true);
    const humanAdmit = engine.adoptEvolutionProposal({
      proposalId: admissionProp.data.proposalId,
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    assert.equal(humanAdmit.ok, true, "C2#2: the verified owner must still be able to adopt (no over-blocking)");

    // #4 degradation-guard unfreeze
    const guardFn = engine.createFunction(
      {
        slug: "c2-guard-probe",
        name: "熔断解冻探针",
        summary: "验证解冻人门",
        level: "L1",
        status: "published",
        covers: [],
        doesNotCover: [],
        body: "解冻探针正文。",
      },
      "owner",
    );
    assert.equal(guardFn.ok, true);
    const guardFnId = guardFn.data.functionId;
    for (const note of ["g1", "g2", "g3"]) {
      engine.recordFunctionOutcome(guardFnId, false, note, "runtime");
    }
    assert.equal(engine.getFunctionDetail(guardFnId).data.status, "blocked");
    // Target `draft` on purpose: `published` would hit the separate publish policy first, and this
    // assertion is specifically about the unfreeze human gate.
    const botUnblock = engine.setFunctionStatus(guardFnId, "draft", "worker:c2", "hack", {
      actorKind: "worker",
    });
    assert.equal(botUnblock.ok, false, "C2#4: a non-human must NOT lift the circuit breaker");
    assert.equal(botUnblock.code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.getFunctionDetail(guardFnId).data.status, "blocked");
    const unrepairedUnblock = engine.setFunctionStatus(guardFnId, "draft", "owner", "直接解冻", {
      actorKind: "human",
    });
    assert.equal(unrepairedUnblock.ok, false, "C2#4: unfreezing without a newer revision must be refused");
    assert.equal(unrepairedUnblock.code, "UNBLOCK_REVISION_REQUIRED");
    assert.equal(engine.getFunctionDetail(guardFnId).data.status, "blocked");
    const repairRev = engine.createFunctionRevisionDraft(
      guardFnId,
      {
        body: "修复后的正文：补上双运行时校验与热备份前置步骤。",
        whyChange: "修复连续失败根因",
        rootCause: "缺少校验步骤导致连续三次失败熔断",
      },
      "owner",
    );
    assert.equal(repairRev.ok, true);
    const repairedUnblock = engine.setFunctionStatus(guardFnId, "published", "owner", "修复后解冻", {
      actorKind: "human",
      unblockRevisionId: repairRev.data.revisionId,
    });
    assert.equal(repairedUnblock.ok, true, "C2#4: human + newer repair revision must unfreeze");
    assert.equal(repairedUnblock.data.status, "published");

    // #5 permanent forgetting
    const forgetMem = engine.writeMemory({
      scopeKind: "project",
      scopeId: "c2-memory-scope",
      kind: "lesson",
      title: "C2 永久遗忘探针记忆",
      body: "这条记忆只用于验证永久遗忘人门与 FTS 清理，正文长度足够通过结构校验。",
      createdByKind: "human",
      createdById: "owner",
      origin: "human",
    });
    assert.equal(forgetMem.ok, true);
    const forgetMemId = forgetMem.data.entry.entryId;
    const botForget = engine.forgetMemory(forgetMemId, "不合规清理", "worker:c2-forget", {
      actorKind: "worker",
    });
    assert.equal(botForget.ok, false, "C2#5: a BOT must NOT forget a memory");
    assert.ok(["HUMAN_GATE_REQUIRED", "POLICY_DENIED"].includes(botForget.code));
    assert.equal(engine.getMemoryDetail(forgetMemId).data.status, "active", "C2#5: refusal must not erase anything");
    const blankReason = engine.forgetMemory(forgetMemId, "   ", "owner");
    assert.equal(blankReason.ok, false);
    assert.equal(blankReason.code, "INVALID_FORGET_REASON");
    const ownerForget = engine.forgetMemory(forgetMemId, "用户要求永久遗忘", "owner", {
      actorKind: "human",
      humanApprovalVerified: true,
    });
    assert.equal(ownerForget.ok, true, "C2#5: the verified owner must still be able to forget");
    assert.equal(ownerForget.data.entry.status, "forgotten");
    assert.ok(ownerForget.data.ftsRowsDeleted > 0, "C2#5: FTS rows must be physically deleted");
    const missed = engine.searchFederated({ query: "永久遗忘探针记忆", caller: "human" });
    assert.equal(
      missed.data.hits.some((hit) => hit.id === forgetMemId),
      false,
      "C2#5: a forgotten memory must never be searchable again",
    );
    const resurrect = engine.writeMemory({
      scopeKind: "project",
      scopeId: "c2-memory-scope",
      kind: "lesson",
      title: "C2 永久遗忘探针记忆",
      body: "这条记忆只用于验证永久遗忘人门与 FTS 清理，正文长度足够通过结构校验。",
      createdByKind: "human",
      createdById: "owner",
      origin: "human",
    });
    assert.equal(resurrect.ok, false, "C2#5: the tombstone must block a byte-identical re-write");
    assert.equal(resurrect.code, "MEM_TOMBSTONED");
    const forgetRoute = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/memories/${forgetMemId}/forget`,
      { reason: "重复遗忘" },
    );
    assert.equal(forgetRoute.statusCode, 400, "C2#5: POST /memories/:id/forget must be wired");

    // #7 destructive system intents
    const destructiveTarget = engine.writeMemory({
      scopeKind: "project",
      scopeId: "c2-memory-scope",
      kind: "lesson",
      title: "C2 破坏性意向目标记忆",
      body: "这条记忆用于验证破坏性意向的提议与人类裁决链路，正文长度足够通过结构校验。",
      createdByKind: "human",
      createdById: "owner",
      origin: "human",
    });
    const destructiveTargetId = destructiveTarget.data.entry.entryId;
    const intent = engine.createDestructiveIntent({
      subjectId: destructiveTargetId,
      reason: "清理过期经验",
      requestedBy: "worker:c2-destructive",
      actorKind: "worker",
    });
    assert.equal(intent.ok, true, "C2#7: a BOT may only PROPOSE a destructive intent");
    assert.equal(intent.data.phase, "pending");
    const botApprove = engine.decideDestructiveIntent({
      intentId: intent.data.intentId,
      decision: "approve",
      actorId: "worker:c2-destructive",
      actorKind: "worker",
    });
    assert.equal(botApprove.ok, false, "C2#7: a BOT must NEVER self-approve a destructive intent");
    assert.equal(botApprove.code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.listDestructiveIntents({ phase: "pending" }).data.some((i) => i.intentId === intent.data.intentId), true);
    const rejectIntent = engine.decideDestructiveIntent({
      intentId: intent.data.intentId,
      decision: "reject",
      actorId: "owner",
      actorKind: "human",
      note: "不同意删除",
    });
    assert.equal(rejectIntent.ok, true);
    assert.equal(rejectIntent.data.intent.phase, "failed");
    assert.equal(rejectIntent.data.intent.errorCode, "OWNER_REJECTED");
    assert.equal(rejectIntent.data.forgot, false);
    const decideAgain = engine.decideDestructiveIntent({
      intentId: intent.data.intentId,
      decision: "approve",
      actorId: "owner",
    });
    assert.equal(decideAgain.ok, false);
    assert.equal(decideAgain.code, "INTENT_NOT_PENDING");

    const approvedIntent = engine.createDestructiveIntent({
      subjectId: destructiveTargetId,
      reason: "所有者确认清理",
      requestedBy: "worker:c2-destructive",
      actorKind: "worker",
    });
    const approveIntent = engine.decideDestructiveIntent({
      intentId: approvedIntent.data.intentId,
      decision: "approve",
      actorId: "owner",
      actorKind: "human",
      note: "批准执行",
    });
    assert.equal(approveIntent.ok, true, "C2#7: the verified owner must be able to execute the intent");
    assert.equal(approveIntent.data.forgot, true);
    assert.equal(approveIntent.data.intent.phase, "deleted");
    assert.equal(engine.getMemoryDetail(destructiveTargetId).data.status, "forgotten");
    const intentListRoute = await callApi(handle.panelHandler, "GET", "/superfish/api/destructive-intents");
    assert.equal(intentListRoute.statusCode, 200, "C2#7: GET /destructive-intents must be wired");
    assert.ok(Array.isArray(intentListRoute.json.data));
    assert.ok(intentListRoute.json.data.some((i) => i.intentId === approveIntent.data.intent.intentId));

    // EngineForTools physical isolation: none of the human-gated methods may leak into the tool port.
    for (const forbiddenMethod of [
      "adoptEvolutionProposal",
      "setFunctionStatus",
      "forgetMemory",
      "unparkAiTask",
      "createDestructiveIntent",
      "decideDestructiveIntent",
    ]) {
      assert.equal(
        hostMod.ENGINE_FOR_TOOLS_METHODS.includes(forbiddenMethod),
        false,
        `C2: EngineForTools MUST NOT expose ${forbiddenMethod}`,
      );
    }
    console.log("  [C2] four human gates OK (#2 admission, #4 unfreeze, #5 forget, #7 destructive intents)");

    console.log("v2.7 scorecard-governance suite (C3/C4/A1/A6/A3/A4/A7 + B1/B2/B3/C2) PASS");
  } finally {
    safeRm(tmp);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
