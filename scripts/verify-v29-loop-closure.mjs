#!/usr/bin/env node
/**
 * v2.9 loop closure verification (`scripts/verify-v29-loop-closure.mjs`).
 *
 * Covers DESIGN §2.1–§2.4 on a fresh temp DB (never the production data dir):
 *   A. control migration 0011: outcome ledger table + revision boundary snapshot columns.
 *   B. First publish cold start: server-computed four gates, caller gates ignored, structure block.
 *   C. Strict gates: replay + no_regression evidence, candidate trials, final publish snapshot.
 *   D. Low-regression block + PREDICTION_REQUIRED.
 *   E. Other publish ports: import draft-only / import+publish blocked / setFunctionStatus gated.
 *   F. mergeFunctions: gated publish (merge policy allows no_regression not_run) + atomic rollback.
 *   G. applyFlagshipPreset: human gate, first publish cold start, identical re-apply idempotent.
 *   H. Outcome ledger: trial samples don't touch breaker, executionId idempotency, circuit breaker,
 *      utility score null below the sample threshold.
 *   I. Outcome tool (#22) + owner-only HTTP outcome route + rollback route guards.
 *   J. rollbackFunctionRevision: CAS, human gate, boundary restore, ops/events/audit four slots.
 *   K. Case -> auto function_draft task trigger (signal threshold) + dedupe while queued.
 *   L. Skill markdown outcome-reporting guidance with functionId/revisionId.
 *   R1. Editable contextJson proposalKind poison is ignored; reserved keys stripped; deprecate
 *       only via explicit trusted publishIntent (engine / HTTP / client contract).
 *   R2. blocked downgrade/reactivation bypass closed; real higher repair revision must publish;
 *       deprecated/retired reactivation refused; candidateIsCurrentLive only for published Functions.
 *   O1/Y1. Outcome tool is bound-BOT + mounted-Function-only, live-only; source server-derived.
 *   Y2. Per-Function one-time watermark so legacy active cases are not counted as "new".
 *   Y4. Flagship preset re-apply is idempotent for the flagship BOT version too.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { PLUGIN_DIR, resolveDshSourceRoot } from "./toolchain.mjs";

const host = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);

// Real DSH validators when available (same source as verify-phase-c-cognition T2).
let realAssertToolDefinition = null;
let realAssertSupportedJsonSchema = null;
{
  const dshSource = resolveDshSourceRoot();
  if (dshSource) {
    const entriesPath = join(dshSource.root, "packages", "core", "tools", "lib", "types", "entries.js");
    const schemaPath = join(dshSource.root, "packages", "core", "tools", "lib", "types", "json-schema.js");
    if (existsSync(entriesPath) && existsSync(schemaPath)) {
      const entriesMod = await import(pathToFileURL(entriesPath).href);
      const schemaMod = await import(pathToFileURL(schemaPath).href);
      if (typeof entriesMod.assertToolDefinition === "function") realAssertToolDefinition = entriesMod.assertToolDefinition;
      if (typeof schemaMod.assertSupportedJsonSchema === "function") realAssertSupportedJsonSchema = schemaMod.assertSupportedJsonSchema;
    }
  }
}

const dir = mkdtempSync(join(tmpdir(), "sf-v29-loop-"));
const handle = host.applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
const engine = handle.engine;
const controlDbPath = join(dir, "control.sqlite");

function readDb(fn) {
  const db = new DatabaseSync(controlDbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function functionRow(functionId) {
  return readDb((db) => db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId));
}
function revisionRow(revisionId) {
  return readDb((db) => db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(revisionId));
}
function revisionCount(functionId) {
  return Number(
    readDb((db) => db.prepare("SELECT count(*) AS n FROM sf_function_revisions WHERE function_id = ?").get(functionId)).n,
  );
}
function outcomeSampleCount(functionId, revisionId) {
  return Number(
    readDb((db) =>
      revisionId
        ? db.prepare("SELECT count(*) AS n FROM sf_function_outcome_samples WHERE function_id = ? AND revision_id = ?").get(functionId, revisionId).n
        : db.prepare("SELECT count(*) AS n FROM sf_function_outcome_samples WHERE function_id = ?").get(functionId).n,
    ),
  );
}
async function callApi(handler, method, url, body, peer) {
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
  await handler(req, res, peer);
  return { statusCode, json: JSON.parse(raw) };
}

let exitCode = 0;
try {
  // ── A. Migration 0011 ───────────────────────────────────────────────────────
  {
    const cols = readDb((db) => db.prepare("PRAGMA table_info(sf_function_revisions)").all().map((c) => String(c.name)));
    for (const name of ["covers_json", "does_not_cover_json", "boundary_snapshot_at"]) {
      assert.ok(cols.includes(name), `sf_function_revisions must gain column ${name}`);
    }
    const table = readDb((db) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sf_function_outcome_samples'").get(),
    );
    assert.ok(table, "sf_function_outcome_samples table must exist");
    const sampleCols = readDb((db) => db.prepare("PRAGMA table_info(sf_function_outcome_samples)").all().map((c) => String(c.name)));
    for (const name of ["sample_id", "function_id", "revision_id", "success", "note", "source", "actor_kind", "actor_id", "execution_id", "observed_at", "created_at"]) {
      assert.ok(sampleCols.includes(name), `sf_function_outcome_samples must have column ${name}`);
    }
    const version = Number(readDb((db) => db.prepare("SELECT MAX(version) AS v FROM sf_migrations").get()).v);
  assert.equal(version, 45, "control migration ledger must be at v30 (Wave2: 0018 indexes + 0019 store schema + 0020 delegations + 0021 bot kind + 0022 tool carrier grants + 0023 avatar phase1a + 0024 avatar phase1b + 0025 companion self + 0026 companion action capabilities + 0027 companion attempts + 0028 companion core memory + 0029 companion thread summaries + 0030 companion capability registry)");
    const uq = readDb((db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'uq_sf_func_outcomes_exec'").get());
    assert.ok(uq && /WHERE\s+execution_id\s+IS\s+NOT\s+NULL/i.test(String(uq.sql)), "partial unique index on (revision_id, execution_id) must exist");
    const idx = readDb((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sf_func_outcomes_rev_observed'").get());
    assert.ok(idx, "(revision_id, observed_at) index must exist");
  console.log("  [A] migration 0011 OK (outcome ledger, boundary snapshot columns; ledger now v21 with KR governance 0013 + patrol follow-ups 0014 + remote station 0015 + membership runtime 0016 + root-unbind integrity 0017 + storage perf indexes 0018 + store schema adoption 0019 + delegations 0020 + bot kind 0021)");
  }

  // ── B. First publish cold start + structure block ───────────────────────────
  {
    const first = engine.createFunction(
      {
        slug: "first-publish-probe",
        name: "首次发布探针",
        summary: "验证首次发布冷启动四门实算",
        level: "L2",
        status: "published",
        covers: ["冷启动"],
        doesNotCover: ["不验证线上流量"],
        body: "首次发布正文：先完成发布前检查，再记录可观测结果。",
      },
      "owner",
    );
    assert.equal(first.ok, true, `first publish failed: ${first.code ?? ""} ${first.message ?? ""}`);
    const detail = first.data;
    const rev = detail.revisions.find((r) => r.revisionId === detail.currentRevisionId);
    assert.ok(rev, "published detail must expose its current revision");
    const g = rev.gatesJson;
    assert.equal(g.structure.status, "pass");
    assert.equal(g.size.status, "pass");
    assert.equal(g.replay.status, "not_run");
    assert.equal(g.no_regression.status, "not_run");
    assert.equal(g.overall, "not_run", "honest overall roll-up must stay not_run on cold start");
    assert.equal(g._policy.version, "v2.9-hard-gates-v1");
    assert.deepEqual(g._policy.coldStart, { replay: true, noRegression: true });
    assert.equal(g._policy.baselineRevisionId, null);
    assert.equal(g._policy.candidateRevisionId, rev.revisionId);
    assert.ok(Array.isArray(g._policy.activeCaseIds) && g._policy.activeCaseIds.length === 0);
    assert.equal(g.replay.method, "deterministic_text_contract_replay");
    const row = revisionRow(rev.revisionId);
    assert.ok(row.boundary_snapshot_at, "first publish must record boundary_snapshot_at");
    assert.equal(String(row.covers_json), JSON.stringify(["冷启动"]));
    assert.equal(String(row.does_not_cover_json), JSON.stringify(["不验证线上流量"]));
    assert.equal(String(row.status), "published");

    const cred = engine.createFunction(
      {
        slug: "credential-probe",
        name: "凭证探针",
        summary: "凭证内容应被结构门拦截",
        status: "published",
        body: "发布前必须完成双运行时校验，凭证示例 sk-test-only-not-a-real-key。",
      },
      "owner",
    );
    assert.equal(cred.ok, false, "credential-shaped body must not publish");
    assert.equal(cred.code, "ADMISSION_GATE_FAILED");
    // Plain-Chinese gate summary names the blocking gate (the detailed 凭证 reason is covered by
    // the direct evaluateFunctionRevisionGates structure-gate checks in verify-function-admission).
    assert.match(cred.message, /^未通过发布检查：结构检查未通过/);
    assert.doesNotMatch(cred.message, /用例回放|历史回归/);
    const credRows = Number(readDb((db) => db.prepare("SELECT count(*) AS n FROM sf_functions WHERE slug = 'credential-probe'").get()).n);
    assert.equal(credRows, 0, "blocked create must roll back completely");
    console.log("  [B] first publish cold start gates + structure block OK");
  }

  // ── C. Strict gates: replay + no_regression end to end ─────────────────────
  const strictCreate = engine.createFunction(
    {
      slug: "strict-gate-probe",
      name: "严格四门探针",
      summary: "验证发布必须实算四门",
      level: "L2",
      status: "published",
      covers: ["分镜"],
      doesNotCover: ["不直接生成成片"],
      body: "初始版正文：先规划分镜节奏与镜头语言，再输出分镜表。",
    },
    "owner",
  );
  assert.equal(strictCreate.ok, true, `strict fixture create failed: ${strictCreate.message ?? ""}`);
  const strictFnId = strictCreate.data.functionId;
  const strictV1 = strictCreate.data.currentRevisionId;
  {
    const candidateBody =
      "# 严格四门探针 v2\n\n先规划分镜节奏与镜头语言，逐镜头补齐景别、运镜与时长，并做跨镜头一致性复核。";
    const fakeGates = {
      replay: { status: "pass", exit_code: 0 },
      no_regression: { status: "pass", failed: 0, baseline: "fake" },
    };
    const draft = engine.createFunctionRevisionDraft(
      strictFnId,
      {
        body: candidateBody,
        whyChange: "补齐镜头一致性复核",
        rootCause: "旧版缺少一致性检查",
        predictionJson: { expectedImpact: "提升一致性", metrics: ["回归成功率"] },
        gatesJson: fakeGates,
        covers: ["分镜", "节奏"],
        doesNotCover: ["不直接生成成片", "不替代人工终审"],
      },
      "owner",
    );
    assert.equal(draft.ok, true, `draft creation failed: ${draft.message ?? ""}`);
    const draftId = draft.data.revisionId;
    assert.equal(JSON.stringify(draft.data.gatesJson), "{}", "caller-supplied gatesJson must be ignored at draft time");

    const fail1 = engine.publishFunctionRevision(draftId, "owner");
    assert.equal(fail1.ok, false, "draft with only self-reported gates must not publish");
    assert.equal(fail1.code, "ADMISSION_GATE_FAILED");
    assert.match(fail1.message, /^未通过发布检查：用例回放、历史回归未通过/);
    assert.equal(String(functionRow(strictFnId).current_revision_id), strictV1);

    const addCase = engine.addFunctionCase(
      strictFnId,
      {
        kind: "golden",
        sourceKind: "manual",
        title: "分镜节奏",
        expectedBehavior: "先规划分镜节奏与镜头语言",
        avoidBehavior: "",
      },
      "owner",
    );
    assert.equal(addCase.ok, true);
    const fail2 = engine.publishFunctionRevision(draftId, "owner");
    assert.equal(fail2.ok, false);
    assert.equal(fail2.code, "ADMISSION_GATE_FAILED");
    assert.match(fail2.message, /^未通过发布检查：历史回归未通过/);
    assert.doesNotMatch(fail2.message, /用例回放/);
    assert.equal(String(functionRow(strictFnId).current_revision_id), strictV1);

    // 3 real outcomes on the live (v1) revision.
    for (let i = 0; i < 3; i += 1) {
      const o = engine.recordFunctionOutcome(strictFnId, true, `live success ${i}`, "owner", { actorKind: "human" });
      assert.equal(o.ok, true, `live outcome failed: ${o.message ?? ""}`);
      assert.equal(o.data.trial, false);
      assert.equal(o.data.deduplicated, false);
      assert.equal(o.data.circuitBroken, false);
      assert.equal(o.data.revisionId, strictV1);
      assert.equal(o.data.observed.samples, i + 1);
    }
    assert.equal(JSON.parse(String(revisionRow(strictV1).observed_json)).samples, 3);
    assert.equal(outcomeSampleCount(strictFnId, strictV1), 3);

    // 3 trial outcomes on the candidate revision: must not touch live failure streak / status.
    for (let i = 0; i < 3; i += 1) {
      const o = engine.recordFunctionOutcome(strictFnId, true, `candidate trial ${i}`, "owner", {
        actorKind: "human",
        revisionId: draftId,
      });
      assert.equal(o.ok, true, `trial outcome failed: ${o.message ?? ""}`);
      assert.equal(o.data.trial, true);
      assert.equal(o.data.revisionId, draftId);
      assert.equal(o.data.deduplicated, false);
      assert.equal(o.data.observed.samples, i + 1);
      assert.equal(o.data.circuitBroken, false);
    }
    const afterTrial = functionRow(strictFnId);
    assert.equal(Number(afterTrial.failure_streak), 0, "candidate trial must not change failure_streak");
    assert.equal(String(afterTrial.status), "published", "candidate trial must not change function status");
    assert.equal(JSON.parse(String(revisionRow(draftId).observed_json)).samples, 3);
    assert.equal(outcomeSampleCount(strictFnId, draftId), 3);
    const trialSources = readDb((db) =>
      db.prepare("SELECT DISTINCT source FROM sf_function_outcome_samples WHERE revision_id = ?").all(draftId).map((r) => String(r.source)),
    );
    assert.deepEqual(trialSources, ["trial"]);

    const pubOk = engine.publishFunctionRevision(draftId, "owner");
    assert.equal(pubOk.ok, true, `publish after evidence failed: ${pubOk.code ?? ""} ${pubOk.message ?? ""}`);
    const revOk = pubOk.data.revision;
    const g2 = revOk.gatesJson;
    assert.equal(g2.replay.status, "pass");
    assert.equal(g2.no_regression.status, "pass");
    assert.equal(g2.overall, "pass");
    assert.equal(g2._policy.baselineRevisionId, strictV1);
    assert.equal(g2._policy.candidateRevisionId, draftId);
    assert.deepEqual(g2._policy.blocking, []);
    assert.equal(g2.replay.method, "deterministic_text_contract_replay");
    assert.equal(g2.no_regression.baseline, strictV1);
    assert.equal(g2.replay.command, `deterministic_text_contract_replay:${strictFnId}:${draftId}`);
    assert.match(String(g2.replay.output_digest ?? ""), /^[0-9a-f]{64}$/);
    assert.equal(pubOk.data.detail.currentRevisionId, draftId);
    assert.equal(Number(pubOk.data.detail.revision), 2);
    assert.equal(String(revisionRow(strictV1).status), "superseded");
    assert.equal(String(revisionRow(draftId).status), "published");
    assert.deepEqual(pubOk.data.detail.covers, ["分镜", "节奏"]);
    assert.deepEqual(pubOk.data.detail.doesNotCover, ["不直接生成成片", "不替代人工终审"]);
    assert.ok(revisionRow(draftId).boundary_snapshot_at, "publish must write boundary_snapshot_at");
    assert.equal(String(revisionRow(draftId).covers_json), JSON.stringify(["分镜", "节奏"]));
    console.log("  [C] strict replay + no_regression gate flow OK (baseline=", strictV1, ")");
  }

  // ── D. Low-regression block + PREDICTION_REQUIRED ───────────────────────────
  {
    const candidateBody =
      "# 严格四门探针 v2\n\n先规划分镜节奏与镜头语言，逐镜头补齐景别、运镜与时长，并做跨镜头一致性复核。";
    const liveV2 = String(functionRow(strictFnId).current_revision_id);
    const draftD = engine.createFunctionRevisionDraft(
      strictFnId,
      {
        body: `${candidateBody}\n\n补充：输出前复核镜头时长。`,
        whyChange: "低回归阻断探针",
        predictionJson: { expectedImpact: "测试低回归阻断", metrics: ["成功率"] },
      },
      "owner",
    );
    assert.equal(draftD.ok, true);
    const dId = draftD.data.revisionId;
    for (const [i, success] of [true, true, false].entries()) {
      const o = engine.recordFunctionOutcome(strictFnId, success, `candidate mix ${i}`, "owner", {
        actorKind: "human",
        revisionId: dId,
      });
      assert.equal(o.ok, true);
      assert.equal(o.data.trial, true);
    }
    const failReg = engine.publishFunctionRevision(dId, "owner");
    assert.equal(failReg.ok, false, "candidate 2/3 success must not beat a 3/3 baseline");
    assert.equal(failReg.code, "ADMISSION_GATE_FAILED");
    assert.match(failReg.message, /^未通过发布检查：历史回归未通过/);
    assert.doesNotMatch(failReg.message, /用例回放/);
    assert.equal(String(functionRow(strictFnId).current_revision_id), liveV2);
    assert.equal(String(revisionRow(dId).status), "draft");

    const draftNoPred = engine.createFunctionRevisionDraft(
      strictFnId,
      {
        body: `${candidateBody}\n\n补充：输出前复核镜头时长。`,
        whyChange: "无预测探针",
      },
      "owner",
    );
    assert.equal(draftNoPred.ok, true);
    const failPred = engine.publishFunctionRevision(draftNoPred.data.revisionId, "owner");
    assert.equal(failPred.ok, false);
    assert.equal(failPred.code, "PREDICTION_REQUIRED");
    assert.equal(String(functionRow(strictFnId).current_revision_id), liveV2);
    assert.equal(String(revisionRow(draftNoPred.data.revisionId).status), "draft");
    console.log("  [D] low-regression block + PREDICTION_REQUIRED OK");
  }

  // ── E. Other publish ports ──────────────────────────────────────────────────
  {
    const liveBefore = functionRow(strictFnId);
    const liveRevBeforeE = String(liveBefore.current_revision_id);
    const revCountBeforeE = revisionCount(strictFnId);
    const importPkg = JSON.stringify({
      schema: "sffunction@1",
      slug: "strict-gate-probe",
      name: "改名不应生效",
      summary: "导入草案摘要",
      level: "L1",
      covers: ["导入覆盖"],
      doesNotCover: ["导入排除"],
      body: "导入草案正文：先规划分镜节奏与镜头语言，另加导入专属标记。",
      steps: [{ title: "导入步骤", instruction: "核对导入材料", acceptance: "清单完整", evidenceRequired: true }],
    });

    const impDraft = engine.importFunctionPackage(importPkg, "owner", false);
    assert.equal(impDraft.ok, true, `import(false) failed: ${impDraft.code ?? ""} ${impDraft.message ?? ""}`);
    const afterImp = functionRow(strictFnId);
    assert.equal(String(afterImp.current_revision_id), liveRevBeforeE, "import(false) must not switch live revision");
    assert.equal(String(afterImp.status), "published", "import(false) must not change live status");
    assert.equal(Number(afterImp.revision), Number(liveBefore.revision), "import(false) must not change live revision number");
    assert.equal(String(afterImp.name), String(liveBefore.name), "import(false) must not rename live function");
    assert.equal(String(afterImp.summary), String(liveBefore.summary));
    assert.equal(String(afterImp.level), String(liveBefore.level));
    assert.equal(String(afterImp.covers_json), String(liveBefore.covers_json));
    assert.equal(revisionCount(strictFnId), revCountBeforeE + 1, "import(false) must insert exactly one draft revision");
    const importedDraft = readDb((db) =>
      db.prepare("SELECT * FROM sf_function_revisions WHERE function_id = ? AND status = 'draft' ORDER BY revision DESC LIMIT 1").get(strictFnId),
    );
    assert.ok(importedDraft, "import(false) must insert a draft revision");
    assert.equal(String(importedDraft.gates_json), "{}", "imported draft must not persist caller gate evidence");
    assert.equal(String(importedDraft.covers_json), JSON.stringify(["导入覆盖"]));
    assert.equal(JSON.parse(String(importedDraft.context_json)).proposalKind, "import");

    const revCountAfterDraft = revisionCount(strictFnId);
    const impTrue = engine.importFunctionPackage(importPkg, "owner", true);
    assert.equal(impTrue.ok, false, "import(true) on an existing live slug must be blocked");
    assert.equal(impTrue.code, "ADMISSION_GATE_FAILED");
    assert.match(impTrue.message, /publish=false/);
    assert.match(impTrue.message, /^未通过发布检查：(?:历史回归|用例回放)/);
    assert.equal(String(functionRow(strictFnId).current_revision_id), liveRevBeforeE, "blocked import+publish must not switch live");
    assert.equal(revisionCount(strictFnId), revCountAfterDraft, "blocked import+publish must roll back its draft insert");

    // setFunctionStatus must run the same gate on a never-gated draft.
    const draftFnCreate = engine.createFunction(
      {
        slug: "draft-status-probe",
        name: "草稿状态探针",
        summary: "验证 setFunctionStatus 不得直接发布未过闸门草案",
        status: "draft",
        body: "草案正文：整理素材清单。",
      },
      "owner",
    );
    assert.equal(draftFnCreate.ok, true);
    const dFnId = draftFnCreate.data.functionId;
    const dRevId = draftFnCreate.data.currentRevisionId;
    assert.equal(draftFnCreate.data.status, "draft");
    const sp1 = engine.setFunctionStatus(dFnId, "published", "owner", "尝试直接发布");
    assert.equal(sp1.ok, false);
    assert.equal(sp1.code, "PREDICTION_REQUIRED");
    assert.equal(String(functionRow(dFnId).status), "draft");
    assert.equal(String(revisionRow(dRevId).status), "draft");

    const upd = engine.updateFunctionRevisionDraft(
      dRevId,
      { predictionJson: { expectedImpact: "验证 setFunctionStatus 闸口", metrics: ["replay"] } },
      "owner",
    );
    assert.equal(upd.ok, true);
    const addMiss = engine.addFunctionCase(
      dFnId,
      { kind: "golden", sourceKind: "manual", title: "未命中案例", expectedBehavior: "完成双运行时校验", avoidBehavior: "" },
      "owner",
    );
    assert.equal(addMiss.ok, true);
    const sp2 = engine.setFunctionStatus(dFnId, "published", "owner", "再次尝试");
    assert.equal(sp2.ok, false);
    assert.equal(sp2.code, "ADMISSION_GATE_FAILED");
    assert.match(sp2.message, /^未通过发布检查：缺少用例回放结果/);
    assert.equal(String(functionRow(dFnId).status), "draft");
    assert.equal(String(revisionRow(dRevId).status), "draft");

    // R2 — candidateIsCurrentLive only applies when the Function itself is currently `published`.
    // Taking a live Function offline to draft and then re-publishing its old published revision
    // gets no no_regression exemption: 「候选即当前基线」 is reported as not_run and blocks.
    const curLiveId = String(functionRow(strictFnId).current_revision_id);
    const dep = engine.setFunctionStatus(strictFnId, "draft", "owner", "临时下架（重启用反例）");
    assert.equal(dep.ok, true, `take-offline failed: ${dep.code ?? ""} ${dep.message ?? ""}`);
    assert.equal(dep.data.status, "draft");
    assert.equal(String(revisionRow(curLiveId).status), "published", "going offline must not unpublish the live revision row");
    const reenable = engine.setFunctionStatus(strictFnId, "published", "owner", "尝试直接重新启用当前旧修订");
    assert.equal(reenable.ok, false, "draft-status Function must not reuse candidateIsCurrentLive exemption");
    assert.equal(reenable.code, "ADMISSION_GATE_FAILED");
    assert.match(reenable.message, /^未通过发布检查：历史回归未通过/);
    assert.doesNotMatch(reenable.message, /用例回放/);
    assert.equal(String(functionRow(strictFnId).status), "draft");
    assert.equal(String(functionRow(strictFnId).current_revision_id), curLiveId);
    console.log("  [E] import(false) draft-only, import(true) blocked+rolled back, setFunctionStatus gated + no draft-status exemption OK");
  }

  // ── R1. Caller-editable contextJson cannot poison gate/retirement policy ─────
  {
    const r1Create = engine.createFunction(
      {
        slug: "r1-merge-poison-probe",
        name: "R1 合并投毒探针",
        summary: "验证 contextJson.proposalKind=merge 不豁免 no_regression",
        status: "published",
        covers: ["毒化"],
        body: "R1 合并投毒探针初始正文：先完成双运行时校验。",
      },
      "owner",
    );
    assert.equal(r1Create.ok, true);
    const r1FnId = r1Create.data.functionId;
    assert.equal(
      engine.addFunctionCase(
        r1FnId,
        { kind: "golden", sourceKind: "manual", title: "R1 校验案例", expectedBehavior: "双运行时校验", avoidBehavior: "" },
        "owner",
      ).ok,
      true,
    );
    for (let i = 0; i < 3; i += 1) {
      assert.equal(engine.recordFunctionOutcome(r1FnId, true, `r1 live ${i}`, "owner", { actorKind: "human" }).ok, true);
    }
    const poisonContext = {
      proposalKind: "merge",
      mergeStrategy: "deep_copy",
      mergeSourceIds: ["fn_fake_source"],
      mergedFrom: ["fn_fake_source"],
      mergedFromSlugs: ["fake-source"],
      copiedStepCount: 7,
      copiedCaseCount: 9,
      trustedKind: "merge",
      autoWhyChange: "伪造的自动原因",
      calibrationCaseIds: ["fca_claimed_only"],
      autoTrigger: "manual",
    };
    const r1Draft = engine.createFunctionRevisionDraft(
      r1FnId,
      {
        body: "R1 合并投毒探针候选正文：先完成双运行时校验并复核。",
        whyChange: "R1 merge 投毒反例",
        predictionJson: { expectedImpact: "验证投毒无效", metrics: ["no_regression"] },
        contextJson: poisonContext,
      },
      "owner",
    );
    assert.equal(r1Draft.ok, true);
    const r1DraftId = r1Draft.data.revisionId;
    const r1Ctx = r1Draft.data.contextJson;
    for (const key of ["proposalKind", "mergeStrategy", "mergeSourceIds", "mergedFrom", "mergedFromSlugs", "copiedStepCount", "copiedCaseCount", "trustedKind", "autoWhyChange"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(r1Ctx, key), false, `draft contextJson must strip reserved key ${key}`);
    }
    // calibrationCaseIds / autoTrigger are provenance-only metadata (never consulted by any gate).
    assert.deepEqual(r1Ctx.calibrationCaseIds, ["fca_claimed_only"]);
    assert.equal(r1Ctx.autoTrigger, "manual");
    const r1Fail = engine.publishFunctionRevision(r1DraftId, "owner");
    assert.equal(r1Fail.ok, false, "contextJson.proposalKind=merge must NOT waive no_regression");
    assert.equal(r1Fail.code, "ADMISSION_GATE_FAILED");
    assert.match(r1Fail.message, /^未通过发布检查：历史回归未通过/);
    assert.doesNotMatch(r1Fail.message, /用例回放/);
    assert.equal(String(functionRow(r1FnId).current_revision_id), r1Create.data.currentRevisionId);
    assert.equal(String(functionRow(r1FnId).status), "published");

    // — deprecate poison: contextJson from caller never retires the Function nor waives gates.
    const r1DepCreate = engine.createFunction(
      {
        slug: "r1-deprecate-poison-probe",
        name: "R1 弃用投毒探针",
        summary: "验证 contextJson.proposalKind=deprecate 不豁免门也不退役",
        status: "published",
        covers: ["毒化"],
        body: "R1 弃用投毒探针初始正文：先完成双运行时校验。",
      },
      "owner",
    );
    assert.equal(r1DepCreate.ok, true);
    const r1DepFnId = r1DepCreate.data.functionId;
    assert.equal(
      engine.addFunctionCase(
        r1DepFnId,
        { kind: "golden", sourceKind: "manual", title: "R1 弃用校验案例", expectedBehavior: "双运行时校验", avoidBehavior: "" },
        "owner",
      ).ok,
      true,
    );
    for (let i = 0; i < 3; i += 1) {
      assert.equal(engine.recordFunctionOutcome(r1DepFnId, true, `r1dep live ${i}`, "owner", { actorKind: "human" }).ok, true);
    }
    // Controlled proposalKind "deprecate" is set via the explicit typed field; a later PATCH
    // contextJson with proposalKind:"merge" must NOT overwrite it (reserved key stripped).
    const r1DepDraft = engine.createFunctionRevisionDraft(
      r1DepFnId,
      {
        body: "R1 弃用投毒探针候选正文：先完成双运行时校验并补齐证据。",
        whyChange: "R1 deprecate 投毒反例",
        predictionJson: { expectedImpact: "验证退役只凭可信 intent", metrics: ["status"] },
        proposalKind: "deprecate",
      },
      "owner",
    );
    assert.equal(r1DepDraft.ok, true);
    const r1DepDraftId = r1DepDraft.data.revisionId;
    const patchPoison = engine.updateFunctionRevisionDraft(
      r1DepDraftId,
      {
        contextJson: {
          proposalKind: "merge",
          mergeStrategy: "deep_copy",
          mergeSourceIds: ["fn_fake"],
          trustedKind: "deprecate",
        },
      },
      "owner",
    );
    assert.equal(patchPoison.ok, true);
    assert.equal(patchPoison.data.contextJson.proposalKind, "deprecate", "PATCH must not overwrite controlled proposalKind");
    assert.equal(Object.prototype.hasOwnProperty.call(patchPoison.data.contextJson, "mergeStrategy"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(patchPoison.data.contextJson, "mergeSourceIds"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(patchPoison.data.contextJson, "trustedKind"), false);

    const r1DepNoEvidence = engine.publishFunctionRevision(r1DepDraftId, "owner");
    assert.equal(r1DepNoEvidence.ok, false, "context proposalKind=deprecate must NOT waive gates on a normal publish");
    assert.equal(r1DepNoEvidence.code, "ADMISSION_GATE_FAILED");
    assert.match(r1DepNoEvidence.message, /^未通过发布检查：历史回归未通过/);
    assert.equal(String(functionRow(r1DepFnId).status), "published", "normal publish without trusted intent must not deprecate");

    for (let i = 0; i < 3; i += 1) {
      const o = engine.recordFunctionOutcome(r1DepFnId, true, `r1dep trial ${i}`, "owner", {
        actorKind: "human",
        revisionId: r1DepDraftId,
      });
      assert.equal(o.ok, true);
      assert.equal(o.data.trial, true);
    }
    const r1DepNormalPublish = engine.publishFunctionRevision(r1DepDraftId, "owner");
    assert.equal(r1DepNormalPublish.ok, true, `normal publish with evidence failed: ${r1DepNormalPublish.message ?? ""}`);
    assert.equal(r1DepNormalPublish.data.detail.status, "published", "normal publish must keep status published (not deprecated)");
    assert.equal(r1DepNormalPublish.data.revision.gatesJson._policy.trustedProposalKind, "improve");
    assert.equal(String(functionRow(r1DepFnId).status), "published");

    // New draft whose CALLER contextJson claims deprecate: key is stripped at creation and the
    // normal publish is blocked by no_regression (not retired).
    const r1DepCtxDraft = engine.createFunctionRevisionDraft(
      r1DepFnId,
      {
        body: "R1 弃用投毒探针第二候选：先完成双运行时校验并补齐证据。",
        whyChange: "R1 初始 context deprecate 投毒",
        predictionJson: { expectedImpact: "验证初始 context 投毒无效", metrics: ["status"] },
        contextJson: { proposalKind: "deprecate" },
      },
      "owner",
    );
    assert.equal(r1DepCtxDraft.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(r1DepCtxDraft.data.contextJson, "proposalKind"), false);
    const r1DepCtxPublish = engine.publishFunctionRevision(r1DepCtxDraft.data.revisionId, "owner");
    assert.equal(r1DepCtxPublish.ok, false);
    assert.equal(r1DepCtxPublish.code, "ADMISSION_GATE_FAILED");
    assert.equal(String(functionRow(r1DepFnId).status), "published");
    assert.equal(String(functionRow(r1DepFnId).current_revision_id), r1DepDraftId);

    // — HTTP publish route: explicit body publishIntent is the only deprecate trigger.
    const r1HttpCreate = engine.createFunction(
      {
        slug: "r1-http-deprecate-probe",
        name: "R1 HTTP 弃用探针",
        summary: "验证显式 publishIntent=deprecate 的受控发布与弃用后禁止直接重启用",
        status: "published",
        covers: ["v1覆盖"],
        doesNotCover: ["v1排除"],
        body: "R1 HTTP 弃用探针初始正文。",
      },
      "owner",
    );
    assert.equal(r1HttpCreate.ok, true);
    const r1HttpFnId = r1HttpCreate.data.functionId;
    const r1HttpV1 = r1HttpCreate.data.currentRevisionId;
    const r1HttpDraft = engine.createFunctionRevisionDraft(
      r1HttpFnId,
      {
        body: "R1 HTTP 弃用探针弃用正文：该职能已过时，建议弃用。",
        whyChange: "由人类显式弃用",
        predictionJson: { expectedImpact: "减少冗余", metrics: ["冗余数"] },
        proposalKind: "deprecate",
      },
      "owner",
    );
    assert.equal(r1HttpDraft.ok, true);
    const r1HttpDraftId = r1HttpDraft.data.revisionId;
    const badIntent = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/functions/revisions/${r1HttpDraftId}/publish`,
      { publishIntent: "merge" },
    );
    assert.equal(badIntent.statusCode, 400);
    assert.equal(badIntent.json.ok, false);
    assert.equal(badIntent.json.error?.code, "INVALID_PUBLISH_INTENT");
    assert.equal(String(functionRow(r1HttpFnId).status), "published");
    const depIntent = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/functions/revisions/${r1HttpDraftId}/publish`,
      { publishIntent: "deprecate" },
    );
    assert.equal(depIntent.statusCode, 200, `explicit deprecate publish failed: ${JSON.stringify(depIntent.json).slice(0, 400)}`);
    assert.equal(depIntent.json.ok, true);
    assert.equal(depIntent.json.data.detail.status, "deprecated");
    assert.equal(depIntent.json.data.detail.currentRevisionId, r1HttpDraftId);
    assert.equal(depIntent.json.data.revision.gatesJson._policy.trustedProposalKind, "deprecate");
    assert.ok(revisionRow(r1HttpDraftId).boundary_snapshot_at, "deprecate publish must record a boundary snapshot");
    assert.equal(String(revisionRow(r1HttpV1).status), "superseded");

    // R2 — deprecated → published directly is refused (no candidateIsCurrentLive exemption).
    const reactivate = engine.setFunctionStatus(r1HttpFnId, "published", "owner", "尝试直接重新启用弃用职能");
    assert.equal(reactivate.ok, false);
    assert.equal(reactivate.code, "FUNCTION_REACTIVATION_REQUIRES_NEW_REVISION");
    assert.equal(String(functionRow(r1HttpFnId).status), "deprecated");
    assert.equal(String(functionRow(r1HttpFnId).current_revision_id), r1HttpDraftId);
    // rollback restores the pre-deprecation published revision.
    const unDeprecate = engine.rollbackFunctionRevision(r1HttpFnId, r1HttpV1, r1HttpDraftId, "撤销弃用，回到 v1", "owner");
    assert.equal(unDeprecate.ok, true, `rollback from deprecated failed: ${unDeprecate.code ?? ""} ${unDeprecate.message ?? ""}`);
    assert.equal(unDeprecate.data.detail.status, "published");
    assert.equal(unDeprecate.data.detail.currentRevisionId, r1HttpV1);
    assert.equal(String(revisionRow(r1HttpV1).status), "published");
    assert.equal(String(revisionRow(r1HttpDraftId).status), "rolled_back");
    console.log("  [R1] contextJson proposalKind poison ignored + reserved keys stripped + trusted publishIntent deprecate + deprecated reactivation guard/rollback OK");
  }

  // ── R2. blocked two-step bypass closed; real repair revision required ────────
  {
    const r2Create = engine.createFunction(
      {
        slug: "r2-blocked-probe",
        name: "R2 熔断绕过探针",
        summary: "验证 blocked 不得降级绕过且必须真正发布更高修复修订",
        status: "published",
        covers: ["熔断"],
        doesNotCover: ["不接受未修复解冻"],
        body: "R2 熔断解冻探针初始正文：先完成双运行时校验。",
      },
      "owner",
    );
    assert.equal(r2Create.ok, true);
    const r2FnId = r2Create.data.functionId;
    const r2V1 = r2Create.data.currentRevisionId;
    assert.equal(
      engine.addFunctionCase(
        r2FnId,
        { kind: "golden", sourceKind: "manual", title: "R2 校验案例", expectedBehavior: "双运行时校验", avoidBehavior: "" },
        "owner",
      ).ok,
      true,
    );
    for (let i = 0; i < 3; i += 1) {
      const f = engine.recordFunctionOutcome(r2FnId, false, `r2 live failure ${i}`, "runtime", { actorKind: "worker" });
      assert.equal(f.ok, true);
    }
    const r2Blocked = functionRow(r2FnId);
    assert.equal(String(r2Blocked.status), "blocked");
    assert.equal(Number(r2Blocked.failure_streak), 3);
    assert.equal(JSON.parse(String(revisionRow(r2V1).observed_json)).successCount, 0);

    const r2Draft = engine.createFunctionRevisionDraft(
      r2FnId,
      {
        body: "R2 熔断解冻探针修复正文：先完成双运行时校验并逐项复核证据。",
        whyChange: "修复连续失败根因",
      },
      "owner",
    );
    assert.equal(r2Draft.ok, true);
    const r2V2 = r2Draft.data.revisionId;
    const r2HumanOpts = { actorKind: "human", humanApprovalVerified: true, unblockRevisionId: r2V2 };

    for (const bypassStatus of ["draft", "review"]) {
      const bypass = engine.setFunctionStatus(r2FnId, bypassStatus, "owner", "尝试降级绕过熔断", {
        actorKind: "human",
        humanApprovalVerified: true,
      });
      assert.equal(bypass.ok, false, `blocked -> ${bypassStatus} must be rejected`);
      assert.equal(bypass.code, "BLOCKED_FROZEN_UNTIL_UNBLOCK");
      const row = functionRow(r2FnId);
      assert.equal(String(row.status), "blocked", "rejected downgrade must keep status blocked");
      assert.equal(String(row.current_revision_id), r2V1);
      assert.equal(Number(row.failure_streak), 3);
    }

    // blocked -> published without prediction: rejected, still blocked on the OLD revision.
    const r2NoPred = engine.setFunctionStatus(r2FnId, "published", "owner", "无预测解冻", r2HumanOpts);
    assert.equal(r2NoPred.ok, false);
    assert.equal(r2NoPred.code, "PREDICTION_REQUIRED");
    assert.equal(String(functionRow(r2FnId).status), "blocked");
    assert.equal(String(functionRow(r2FnId).current_revision_id), r2V1);
    assert.equal(Number(functionRow(r2FnId).failure_streak), 3);

    const r2Pred = engine.updateFunctionRevisionDraft(
      r2V2,
      { predictionJson: { expectedImpact: "修复连续失败", metrics: ["回归成功率"] } },
      "owner",
    );
    assert.equal(r2Pred.ok, true);
    const r2NoSamples = engine.setFunctionStatus(r2FnId, "published", "owner", "无样本解冻", r2HumanOpts);
    assert.equal(r2NoSamples.ok, false);
    assert.equal(r2NoSamples.code, "ADMISSION_GATE_FAILED");
    assert.match(r2NoSamples.message, /^未通过发布检查：历史回归未通过/);
    assert.doesNotMatch(r2NoSamples.message, /用例回放/);
    assert.equal(String(functionRow(r2FnId).status), "blocked");
    assert.equal(String(functionRow(r2FnId).current_revision_id), r2V1);
    assert.equal(Number(functionRow(r2FnId).failure_streak), 3);

    for (let i = 0; i < 3; i += 1) {
      const t = engine.recordFunctionOutcome(r2FnId, true, `r2 repair trial ${i}`, "owner", {
        actorKind: "human",
        revisionId: r2V2,
      });
      assert.equal(t.ok, true);
      assert.equal(t.data.trial, true);
      assert.equal(t.data.circuitBroken, false);
    }
    const stillBlocked = functionRow(r2FnId);
    assert.equal(String(stillBlocked.status), "blocked");
    assert.equal(Number(stillBlocked.failure_streak), 3);
    assert.equal(String(stillBlocked.current_revision_id), r2V1);

    const r2Unblocked = engine.setFunctionStatus(r2FnId, "published", "owner", "证据齐全后解冻", r2HumanOpts);
    assert.equal(r2Unblocked.ok, true, `unfreeze with repair evidence failed: ${r2Unblocked.code ?? ""} ${r2Unblocked.message ?? ""}`);
    assert.equal(r2Unblocked.data.status, "published");
    assert.equal(r2Unblocked.data.currentRevisionId, r2V2, "unfreeze must publish the higher repair revision");
    assert.equal(Number(r2Unblocked.data.failureStreak), 0);
    assert.equal(String(functionRow(r2FnId).current_revision_id), r2V2);
    assert.equal(Number(functionRow(r2FnId).failure_streak), 0);
    assert.equal(String(revisionRow(r2V1).status), "superseded");
    assert.equal(String(revisionRow(r2V2).status), "published");

    // blocked -> published without any newer revision remains UNBLOCK_REVISION_REQUIRED.
    const r2NoRepairCreate = engine.createFunction(
      { slug: "r2-norepair-probe", name: "R2 无修复修订探针", summary: "无修复解冻继续被拒", status: "published", body: "无修复探针正文。" },
      "owner",
    );
    assert.equal(r2NoRepairCreate.ok, true);
    const r2NoRepairId = r2NoRepairCreate.data.functionId;
    for (let i = 0; i < 3; i += 1) {
      engine.recordFunctionOutcome(r2NoRepairId, false, `nr failure ${i}`, "runtime", { actorKind: "worker" });
    }
    const noRepair = engine.setFunctionStatus(r2NoRepairId, "published", "owner", "无新修订直接解冻", {
      actorKind: "human",
      humanApprovalVerified: true,
    });
    assert.equal(noRepair.ok, false);
    assert.equal(noRepair.code, "UNBLOCK_REVISION_REQUIRED");
    assert.equal(String(functionRow(r2NoRepairId).status), "blocked");
    console.log("  [R2] blocked downgrade rejected + old-revision reactivation impossible + real higher revision published on unfreeze OK");
  }

  // ── F. mergeFunctions through the same gate ─────────────────────────────────
  {
    const t = engine.createFunction(
      {
        slug: "merge-target",
        name: "合并目标",
        summary: "目标摘要",
        status: "published",
        covers: ["风险"],
        body: "合并目标正文：汇总项目风险并给出可执行建议。",
      },
      "owner",
    );
    const s = engine.createFunction(
      {
        slug: "merge-source",
        name: "合并来源",
        summary: "来源摘要",
        status: "published",
        covers: ["验收"],
        body: "合并来源正文：补充验收清单与回滚预案。",
      },
      "owner",
    );
    assert.equal(t.ok, true);
    assert.equal(s.ok, true);
    const tId = t.data.functionId;
    const sId = s.data.functionId;
    engine.addFunctionCase(tId, { kind: "golden", sourceKind: "manual", title: "风险汇总", expectedBehavior: "汇总项目风险", avoidBehavior: "" }, "owner");
    engine.addFunctionCase(sId, { kind: "golden", sourceKind: "manual", title: "验收清单", expectedBehavior: "验收清单与回滚预案", avoidBehavior: "" }, "owner");

    const mg = engine.mergeFunctions({
      targetFunctionId: tId,
      sourceFunctionIds: [sId],
      actorId: "owner",
      whyChange: "收敛重叠职能",
      targetStatus: "published",
    });
    assert.equal(mg.ok, true, `merge failed: ${mg.code ?? ""} ${mg.message ?? ""}`);
    const merged = mg.data;
    assert.equal(merged.revision.status, "published");
    assert.equal(merged.revision.gatesJson.replay.status, "pass");
    assert.equal(merged.revision.gatesJson.no_regression.status, "not_run");
    assert.deepEqual(merged.revision.gatesJson._policy.blocking, []);
    assert.equal(merged.revision.gatesJson._policy.coldStart.noRegression, true);
    assert.equal(merged.target.status, "published");
    assert.equal(merged.target.currentRevisionId, merged.revision.revisionId);
    assert.equal(String(functionRow(sId).status), "deprecated", "merge source must be deprecated");
    assert.equal(String(functionRow(tId).current_revision_id), merged.revision.revisionId);
    assert.ok(revisionRow(merged.revision.revisionId).boundary_snapshot_at);
    assert.equal(merged.copiedCaseCount, 1);

    // Negative: explicit body omits the copied case's expected tokens -> replay blocks, tx rolls back.
    const t2 = engine.createFunction(
      { slug: "merge-bad-target", name: "合并阻断目标", summary: "阻断目标摘要", status: "published", body: "阻断目标正文：保留通用结构。" },
      "owner",
    );
    const s2 = engine.createFunction(
      { slug: "merge-bad-source", name: "合并阻断来源", summary: "阻断来源摘要", status: "published", body: "阻断来源正文：验收清单与回滚预案。" },
      "owner",
    );
    assert.equal(t2.ok, true);
    assert.equal(s2.ok, true);
    const t2Id = t2.data.functionId;
    const s2Id = s2.data.functionId;
    engine.addFunctionCase(s2Id, { kind: "golden", sourceKind: "manual", title: "来源案例", expectedBehavior: "验收清单与回滚预案", avoidBehavior: "" }, "owner");
    const t2RevsBefore = revisionCount(t2Id);
    const s2CaseCountBefore = Number(readDb((db) => db.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE function_id = ?").get(s2Id)).n);
    const badMerge = engine.mergeFunctions({
      targetFunctionId: t2Id,
      sourceFunctionIds: [s2Id],
      actorId: "owner",
      body: "合并后的精简正文，只保留通用结构表述。",
      targetStatus: "published",
    });
    assert.equal(badMerge.ok, false, "merge with unverified copied cases must be blocked");
    assert.equal(badMerge.code, "ADMISSION_GATE_FAILED");
    assert.match(badMerge.message, /^未通过发布检查：.*用例回放/);
    assert.equal(String(functionRow(t2Id).current_revision_id), t2.data.currentRevisionId);
    assert.equal(String(functionRow(s2Id).status), "published", "rolled back merge must not deprecate sources");
    assert.equal(revisionCount(t2Id), t2RevsBefore, "rolled back merge must not leave a revision");
    const t2CaseCountAfter = Number(readDb((db) => db.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE function_id = ?").get(t2Id)).n);
    assert.equal(t2CaseCountAfter, 0, "rolled back merge must not leave copied cases");
    assert.ok(s2CaseCountBefore >= 1);
    console.log("  [F] merge gated publish (merge policy) + atomic block OK");
  }

  // ── G. Flagship preset ──────────────────────────────────────────────────────
  {
    const p1 = engine.applyFlagshipPreset("owner");
    assert.equal(p1.ok, true, `flagship preset first apply failed: ${p1.code ?? ""} ${p1.message ?? ""}`);
    const pm1 = engine.getFunctionDetail("super-agent-pm");
    assert.equal(pm1.ok, true);
    assert.equal(pm1.data.status, "published");
    const firstRevId = pm1.data.currentRevisionId;
    const firstRev = pm1.data.revisions.find((r) => r.revisionId === firstRevId);
    assert.ok(firstRev);
    assert.equal(firstRev.gatesJson.structure.status, "pass");
    assert.equal(firstRev.gatesJson.replay.status, "not_run");
    assert.deepEqual(firstRev.gatesJson._policy.coldStart, { replay: true, noRegression: true });
    assert.equal(pm1.data.steps.length, 4);
    const revCount1 = pm1.data.revisions.length;
    const flagshipBotId = p1.data.botId;
    const botVersionCount1 = Number(
      readDb((db) => db.prepare("SELECT count(*) AS n FROM sf_bot_versions WHERE bot_id = ?").get(flagshipBotId)).n,
    );
    const botActiveVersion1 = engine.getBotDetail(flagshipBotId).data.activeVersion;
    assert.equal(botVersionCount1, 1, "first flagship preset seeds exactly one bot version");

    const p2 = engine.applyFlagshipPreset("owner");
    assert.equal(p2.ok, true, `flagship preset re-apply must be idempotent: ${p2.code ?? ""} ${p2.message ?? ""}`);
    const pm2 = engine.getFunctionDetail("super-agent-pm");
    assert.equal(pm2.data.currentRevisionId, firstRevId, "identical preset re-apply must not create/switch revision");
    assert.equal(pm2.data.revisions.length, revCount1, "identical preset re-apply must not add a revision");
    assert.equal(p2.data.functionId, pm1.data.functionId);
    // Y4 — the flagship BOT itself must not get a fresh bot version / prompt doc on a no-op re-apply.
    const botVersionCount2 = Number(
      readDb((db) => db.prepare("SELECT count(*) AS n FROM sf_bot_versions WHERE bot_id = ?").get(flagshipBotId)).n,
    );
    assert.equal(botVersionCount2, botVersionCount1, "identical preset re-apply must not create a new bot version");
    assert.equal(engine.getBotDetail(flagshipBotId).data.activeVersion, botActiveVersion1);

    const bot = engine.applyFlagshipPreset("worker:fake", { actorKind: "worker", humanApprovalVerified: true });
    assert.equal(bot.ok, false, "non-human must not apply flagship preset");
    assert.ok(["HUMAN_GATE_REQUIRED", "POLICY_DENIED"].includes(bot.code), `unexpected code ${bot.code}`);
    const pm3 = engine.getFunctionDetail("super-agent-pm");
    assert.equal(pm3.data.revisions.length, revCount1, "denied preset must not add revisions");
    console.log("  [G] flagship preset human gate + cold-start first publish + function AND bot-version idempotence OK");
  }

  // ── H. Outcome ledger: trial isolation, idempotency, breaker, utility ─────────
  {
    const oc = engine.createFunction(
      {
        slug: "outcome-probe",
        name: "观测账本探针",
        summary: "验证 outcome 账本、幂等、试运行与熔断",
        status: "published",
        body: "观测探针正文：记录真实执行结果。",
      },
      "owner",
    );
    assert.equal(oc.ok, true);
    const outFnId = oc.data.functionId;
    const outLiveId = oc.data.currentRevisionId;
    const od = engine.createFunctionRevisionDraft(
      outFnId,
      {
        body: "观测探针候选修订正文：记录真实执行结果并补充说明。",
        whyChange: "试运行探针",
        predictionJson: { expectedImpact: "测试试运行", metrics: ["样本"] },
      },
      "owner",
    );
    assert.equal(od.ok, true);
    const outDraftId = od.data.revisionId;

    const t1 = engine.recordFunctionOutcome(outFnId, false, "候选试运行失败 1", "worker:trial-runner", {
      actorKind: "worker",
      revisionId: outDraftId,
      executionId: "exec-dup-1",
      source: "trial",
    });
    assert.equal(t1.ok, true);
    assert.equal(t1.data.trial, true);
    assert.equal(t1.data.revisionId, outDraftId);
    assert.equal(t1.data.deduplicated, false);
    assert.equal(t1.data.circuitBroken, false);
    assert.equal(t1.data.observed.samples, 1);
    assert.equal(t1.data.utility.score, null, "1 sample must not produce a utility score");
    assert.equal(JSON.parse(String(revisionRow(outDraftId).utility_json)).score, null);
    assert.equal(JSON.parse(String(revisionRow(outDraftId).observed_json)).samples, 1);

    for (const execId of ["exec-2", "exec-3"]) {
      const t = engine.recordFunctionOutcome(outFnId, false, `候选试运行失败 ${execId}`, "worker:trial-runner", {
        actorKind: "worker",
        revisionId: outDraftId,
        executionId: execId,
        // O1/Y1 — caller cannot relabel a candidate trial sample as `tool`: server derives `trial`.
        source: execId === "exec-3" ? "tool" : "trial",
      });
      assert.equal(t.ok, true);
      assert.equal(t.data.trial, true);
    }
    const disguisedTrial = readDb((db) =>
      db.prepare("SELECT * FROM sf_function_outcome_samples WHERE execution_id = 'exec-3'").get(),
    );
    assert.ok(disguisedTrial);
    assert.equal(String(disguisedTrial.source), "trial", "candidate trial source must be server-derived 'trial'");
    const t3 = engine.recordFunctionOutcome(outFnId, false, "候选试运行样本 4", "worker:trial-runner", {
      actorKind: "worker",
      revisionId: outDraftId,
      executionId: "exec-4",
      source: "trial",
    });
    assert.equal(t3.ok, true);
    assert.equal(t3.data.observed.samples, 4);
    assert.notEqual(t3.data.utility.score, null, "4 samples must produce a utility score");
    assert.equal(functionRow(outFnId).failure_streak, 0, "trial failures must never touch failure_streak");
    assert.equal(String(functionRow(outFnId).status), "published");
    assert.equal(JSON.parse(String(revisionRow(outDraftId).utility_json)).score, 0);

    // executionId idempotency: same revision + same executionId must not double-count.
    const dup = engine.recordFunctionOutcome(outFnId, false, "重复提交", "worker:trial-runner", {
      actorKind: "worker",
      revisionId: outDraftId,
      executionId: "exec-dup-1",
      source: "trial",
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.data.deduplicated, true);
    assert.equal(dup.data.observed.samples, 4, "duplicate executionId must not add a sample");
    assert.equal(dup.data.circuitBroken, false);
    assert.equal(outcomeSampleCount(outFnId, outDraftId), 4);
    assert.equal(functionRow(outFnId).failure_streak, 0);

    // Live consecutive failures -> circuit breaker at 3 -> status blocked.
    for (let i = 0; i < 3; i += 1) {
      const l = engine.recordFunctionOutcome(outFnId, false, `线上失败 ${i}`, "runtime", {
        actorKind: "worker",
        // live target with source "trial" is coerced to "manual" (never stored as 'trial').
        ...(i === 0 ? { executionId: "live-exec-0", source: "trial" } : {}),
      });
      assert.equal(l.ok, true, `live outcome failed: ${l.message ?? ""}`);
      assert.equal(l.data.trial, false);
      assert.equal(l.data.revisionId, outLiveId);
      if (i < 2) {
        assert.equal(l.data.circuitBroken, false);
        assert.equal(l.data.detail.status, "published");
      } else {
        assert.equal(l.data.circuitBroken, true);
        assert.equal(l.data.detail.status, "blocked");
        assert.equal(l.data.detail.failureStreak, 3);
      }
    }
    const liveCoerced = readDb((db) =>
      db.prepare("SELECT * FROM sf_function_outcome_samples WHERE execution_id = 'live-exec-0'").get(),
    );
    assert.ok(liveCoerced);
    assert.equal(String(liveCoerced.source), "manual", "live target must never record source 'trial'");
    const blockedRow = functionRow(outFnId);
    assert.equal(String(blockedRow.status), "blocked");
    assert.equal(Number(blockedRow.failure_streak), 3);
    const liveObs = JSON.parse(String(revisionRow(outLiveId).observed_json));
    assert.equal(liveObs.samples, 3);
    assert.equal(liveObs.successCount, 0);
    assert.equal(JSON.parse(String(revisionRow(outLiveId).utility_json)).score, 0);
    assert.equal(outcomeSampleCount(outFnId, outLiveId), 3);
    assert.equal(outcomeSampleCount(outFnId, null), 7);
    console.log("  [H] trial isolation + executionId dedupe + 3-failure breaker + utility null/score OK");
  }

  // ── I. Outcome tool (#22) + outcome/rollback HTTP routes ─────────────────────
  {
    const toolFnRes = engine.createFunction(
      { slug: "tool-probe", name: "工具探针", summary: "工具与路由测试", status: "published", body: "工具探针正文。" },
      "owner",
    );
    assert.equal(toolFnRes.ok, true);
    const toolFnId = toolFnRes.data.functionId;
    const toolLiveId = toolFnRes.data.currentRevisionId;
    const toolDraft = engine.createFunctionRevisionDraft(
      toolFnId,
      { body: "工具探针候选修订正文。", whyChange: "路由试运行探针", predictionJson: { expectedImpact: "试运行", metrics: ["样本"] } },
      "owner",
    );
    assert.equal(toolDraft.ok, true);
    const toolDraftId = toolDraft.data.revisionId;

    const toolsEngine = host.createToolsEngineProxy(engine);
    const defs = host.buildAllSuperfishToolDefinitions({
      engine: toolsEngine,
      questionRouter: handle.questionRouter,
      steeringDispatcher: handle.steeringDispatcher,
      channelNotifier: handle.channelNotifier,
      outbox: handle.outbox,
    });
    assert.equal(defs.length, 25, `expected 25 native tools, got ${defs.length}`);
    assert.equal(defs[24].name, "superfish_record_function_outcome", "outcome tool must remain the last built-in tool");
    const def = defs.find((d) => d.name === "superfish_record_function_outcome");
    assert.ok(def, "superfish_record_function_outcome must be registered");
    const schema = def.parameters;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual([...schema.required].sort(), ["functionId", "success"]);
    assert.deepEqual(Object.keys(schema.properties).sort(), ["executionId", "functionId", "note", "revisionId", "success"]);
    assert.equal(schema.properties.success.type, "boolean");
    assert.equal(schema.properties.functionId.type, "string");
    assert.equal(typeof def.execute, "function");
    if (realAssertToolDefinition && realAssertSupportedJsonSchema) {
      realAssertToolDefinition(def);
      realAssertSupportedJsonSchema(schema);
    }
    for (const forbidden of ["publishFunctionRevision", "rollbackFunctionRevision", "updateFunctionRevisionDraft", "mergeFunctions"]) {
      assert.throws(() => toolsEngine[forbidden], /ENGINE_SCOPE_VIOLATION/, `EngineForTools must block ${forbidden}`);
    }

    // O1 — the outcome tool is restricted to a BOUND real BOT that has this Function mounted.
    // Set up: bot created -> function mounted -> host session bound to that bot.
    const toolBotRes = engine.createBot({ name: "工具上报 BOT" }, "owner");
    assert.equal(toolBotRes.ok, true, `create tool bot failed: ${toolBotRes.message ?? ""}`);
    const toolBotId = toolBotRes.data.botId;
    const mountRes = engine.mountBotFunction(toolBotId, toolFnId, "outcome tool live reporting", "owner");
    assert.equal(mountRes.ok, true, `mount function on tool bot failed: ${mountRes.message ?? ""}`);
    const sessRes = engine.upsertSession({ host: "dsh", sessionId: "host-session-tool-1", botId: toolBotId });
    assert.equal(sessRes.ok, true, `bind host session to tool bot failed: ${sessRes.message ?? ""}`);

    const exec = { callId: "call-tool-1", agent: { id: "host-session-tool-1" } };
    const toolRes = await def.execute(
      { functionId: toolFnId, success: true, note: "tool ok", executionId: "tool-exec-1" },
      exec,
    );
    assert.equal(toolRes.ok, true, `outcome tool failed: ${JSON.stringify(toolRes).slice(0, 300)}`);
    assert.equal(toolRes.functionId, toolFnId);
    assert.equal(toolRes.revisionId, toolLiveId);
    assert.equal(toolRes.trial, false);
    assert.equal(toolRes.deduplicated, false);
    assert.equal(toolRes.circuitBroken, false);
    assert.equal(toolRes.observed.samples, 1);
    assert.equal(toolRes.recordedBy, "tool:superfish_record_function_outcome");
    assert.equal(toolRes.delegationRef, "call-tool-1");
    const toolAudit = engine.listAudits(500).data.find(
      (a) => a.action === "function.outcome.record" && a.targetId === toolFnId && a.recordedBy === "tool:superfish_record_function_outcome",
    );
    assert.ok(toolAudit, "tool outcome must be audited");
    assert.equal(toolAudit.actorKind, "bot");
    assert.equal(toolAudit.actorId, toolBotId);
    assert.equal(toolAudit.onBehalfOf, null);
    assert.equal(toolAudit.recordedBy, "tool:superfish_record_function_outcome");
    assert.equal(toolAudit.delegationRef, "call-tool-1");
    const toolSample = readDb((db) =>
      db.prepare("SELECT * FROM sf_function_outcome_samples WHERE execution_id = 'tool-exec-1'").get(),
    );
    assert.ok(toolSample, "tool outcome must write the samples ledger");
    assert.equal(String(toolSample.source), "tool");
    assert.equal(String(toolSample.actor_kind), "bot");

    const toolRes2 = await def.execute(
      { functionId: toolFnId, success: true, note: "tool ok", executionId: "tool-exec-1" },
      exec,
    );
    assert.equal(toolRes2.deduplicated, true, "same executionId through the tool must dedupe");
    assert.equal(toolRes2.observed.samples, 1);
    assert.equal(outcomeSampleCount(toolFnId, toolLiveId), 1);

    const badArgs = await def.execute({ functionId: toolFnId, success: "yes" }, exec);
    assert.equal(badArgs.ok, false);
    assert.equal(badArgs.error, "INVALID_OUTCOME");
    const missingFn = await def.execute({ functionId: "fn_does_not_exist", success: true }, exec);
    assert.equal(missingFn.ok, false);
    assert.equal(missingFn.error, "OUTCOME_ACTOR_NOT_AUTHORIZED");

    // Negative O1: an unbound host session (placeholder actor `session:<id>`) may not report at all.
    const unboundExec = { callId: "call-unbound", agent: { id: "host-session-unbound-1" } };
    const unboundRes = await def.execute(
      { functionId: toolFnId, success: true, note: "unbound attempt", executionId: "unbound-exec-1" },
      unboundExec,
    );
    assert.equal(unboundRes.ok, false, "unbound session must not record outcomes");
    assert.equal(unboundRes.error, "OUTCOME_ACTOR_NOT_AUTHORIZED");
    assert.equal(
      readDb((db) => db.prepare("SELECT sample_id FROM sf_function_outcome_samples WHERE execution_id = 'unbound-exec-1'").get()),
      undefined,
      "unbound session attempt must write no sample row",
    );
    // Negative O1: a bound BOT that does NOT have this Function mounted is rejected too.
    const otherBotRes = engine.createBot({ name: "未挂载 BOT" }, "owner");
    assert.equal(otherBotRes.ok, true);
    const otherBotId = otherBotRes.data.botId;
    assert.equal(
      engine.upsertSession({ host: "dsh", sessionId: "host-session-other-bot", botId: otherBotId }).ok,
      true,
    );
    const unmountedRes = await def.execute(
      { functionId: toolFnId, success: true, note: "unmounted attempt", executionId: "unmounted-exec-1" },
      { callId: "call-unmounted", agent: { id: "host-session-other-bot" } },
    );
    assert.equal(unmountedRes.ok, false, "bound BOT without the function mounted must be rejected");
    assert.equal(unmountedRes.error, "OUTCOME_ACTOR_NOT_AUTHORIZED");
    assert.equal(outcomeSampleCount(toolFnId, toolLiveId), 1, "rejected tool calls must not add samples");

    // Negative Y1: the tool cannot write candidate-revision trial samples (owner/API only).
    const toolTrial = await def.execute(
      { functionId: toolFnId, revisionId: toolDraftId, success: true, note: "tool trial attempt" },
      exec,
    );
    assert.equal(toolTrial.ok, false, "tool must not accept a non-live candidate revisionId");
    assert.equal(toolTrial.error, "TRIAL_OUTCOME_REQUIRES_OWNER");
    assert.equal(outcomeSampleCount(toolFnId, toolDraftId), 0, "rejected tool trial must write no sample");

    // Owner HTTP outcome route (live sample).
    const apiOk = await callApi(handle.panelHandler, "POST", `/superfish/api/functions/${toolFnId}/outcome`, {
      success: true,
      note: "api ok",
      executionId: "api-exec-1",
    });
    assert.equal(apiOk.statusCode, 200, `owner outcome route failed: ${JSON.stringify(apiOk.json).slice(0, 300)}`);
    assert.equal(apiOk.json.ok, true);
    assert.equal(apiOk.json.data.trial, false);
    assert.equal(apiOk.json.data.revisionId, toolLiveId);
    assert.equal(apiOk.json.data.deduplicated, false);
    const apiAudit = engine.listAudits(500).data.find(
      (a) =>
        a.action === "function.outcome.record"
        && a.targetId === toolFnId
        && a.recordedBy === "panel:http"
        && a.delegationRef === "human_gate:function.outcome",
    );
    assert.ok(apiAudit, "API outcome must carry panel:http attribution");
    assert.equal(apiAudit.actorKind, "human");
    assert.equal(apiAudit.actorId, "owner");
    assert.equal(apiAudit.onBehalfOf, "human:owner");
    assert.equal(apiAudit.recordedBy, "panel:http");
    assert.equal(apiAudit.delegationRef, "human_gate:function.outcome");
    const apiSample = readDb((db) => db.prepare("SELECT * FROM sf_function_outcome_samples WHERE execution_id = 'api-exec-1'").get());
    assert.ok(apiSample);
    assert.equal(String(apiSample.source), "api");

    // Route trial on a candidate revision must not touch the live streak/status.
    const apiTrial = await callApi(handle.panelHandler, "POST", `/superfish/api/functions/${toolFnId}/outcome`, {
      success: false,
      note: "api trial",
      revisionId: toolDraftId,
      executionId: "api-trial-1",
    });
    assert.equal(apiTrial.json.ok, true, `api trial failed: ${JSON.stringify(apiTrial.json).slice(0, 300)}`);
    assert.equal(apiTrial.json.data.trial, true);
    assert.equal(apiTrial.json.data.revisionId, toolDraftId);
    const apiTrialSample = readDb((db) =>
      db.prepare("SELECT * FROM sf_function_outcome_samples WHERE execution_id = 'api-trial-1'").get(),
    );
    assert.ok(apiTrialSample, "owner API trial must write a candidate sample");
    assert.equal(String(apiTrialSample.source), "trial", "owner API candidate trial sample must be source 'trial'");
    assert.equal(functionRow(toolFnId).failure_streak, 0, "API trial must not touch failure_streak");
    assert.equal(String(functionRow(toolFnId).status), "published");

    const apiBad = await callApi(handle.panelHandler, "POST", `/superfish/api/functions/${toolFnId}/outcome`, { success: "yes" });
    assert.equal(apiBad.statusCode, 400);
    assert.equal(apiBad.json.ok, false);
    assert.equal(apiBad.json.error?.code, "INVALID_OUTCOME");
    const apiGuest = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/functions/${toolFnId}/outcome`,
      { success: true },
      { id: "peer-guest", principal: { kind: "guest", id: "guest:1" } },
    );
    assert.equal(apiGuest.statusCode, 403);
    assert.equal(apiGuest.json.error?.code, "OWNER_REQUIRED");

    // Rollback route owner-only + baseline CAS surface.
    const rbBad = await callApi(handle.panelHandler, "POST", `/superfish/api/functions/${toolFnId}/rollback`, {
      targetRevisionId: toolLiveId,
      expectedCurrentRevisionId: "wrong_baseline",
      reason: "路由基线校验探针",
    });
    assert.equal(rbBad.json.ok, false);
    assert.equal(rbBad.json.error?.code, "ROLLBACK_BASELINE_MISMATCH");
    const rbGuest = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/functions/${toolFnId}/rollback`,
      { targetRevisionId: toolLiveId, expectedCurrentRevisionId: toolLiveId, reason: "x" },
      { id: "peer-guest", principal: { kind: "guest", id: "guest:1" } },
    );
    assert.equal(rbGuest.statusCode, 403);
    assert.equal(rbGuest.json.error?.code, "OWNER_REQUIRED");
    console.log("  [I] 22-tool registry + outcome tool actor binding + owner outcome/rollback routes OK");
  }

  // ── J. Rollback with real evidence / CAS / four-slot audit ───────────────────
  {
    const rbCreate = engine.createFunction(
      {
        slug: "rollback-probe",
        name: "回滚探针",
        summary: "验证回滚 CAS、边界恢复与审计",
        status: "published",
        covers: ["v1覆盖"],
        doesNotCover: ["v1排除"],
        body: "回滚探针 v1 正文：先规划分镜节奏与镜头语言。",
      },
      "owner",
    );
    assert.equal(rbCreate.ok, true);
    const rbFnId = rbCreate.data.functionId;
    const v1 = rbCreate.data.currentRevisionId;
    const rbDraft = engine.createFunctionRevisionDraft(
      rbFnId,
      {
        body: "回滚探针 v2 正文：先规划分镜节奏与镜头语言并补充复核。",
        whyChange: "v2 发布",
        predictionJson: { expectedImpact: "提升一致性", metrics: ["成功率"] },
        covers: ["v2覆盖"],
        doesNotCover: ["v2排除"],
      },
      "owner",
    );
    assert.equal(rbDraft.ok, true);
    const v2 = rbDraft.data.revisionId;
    engine.addFunctionCase(
      rbFnId,
      { kind: "golden", sourceKind: "manual", title: "分镜", expectedBehavior: "先规划分镜节奏与镜头语言", avoidBehavior: "" },
      "owner",
    );
    for (let i = 0; i < 3; i += 1) {
      assert.equal(engine.recordFunctionOutcome(rbFnId, true, "live ok", "owner", { actorKind: "human" }).ok, true);
      assert.equal(
        engine.recordFunctionOutcome(rbFnId, true, "candidate ok", "owner", { actorKind: "human", revisionId: v2 }).ok,
        true,
      );
    }
    const rbPub = engine.publishFunctionRevision(v2, "owner");
    assert.equal(rbPub.ok, true, `rollback fixture v2 publish failed: ${rbPub.message ?? ""}`);
    assert.equal(String(revisionRow(v1).status), "superseded");
    assert.deepEqual(rbPub.data.detail.covers, ["v2覆盖"]);
    assert.ok(revisionRow(v1).boundary_snapshot_at, "v1 must carry its publish boundary snapshot");
    assert.ok(revisionRow(v1).published_at, "v1 must carry published_at");

    const wrong = engine.rollbackFunctionRevision(rbFnId, v1, "wrong_baseline", "回滚到 v1", "owner");
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, "ROLLBACK_BASELINE_MISMATCH");
    assert.equal(String(functionRow(rbFnId).current_revision_id), v2);

    const bot = engine.rollbackFunctionRevision(rbFnId, v1, v2, "回滚到 v1", "worker:fake", {
      actorKind: "worker",
      humanApprovalVerified: true,
    });
    assert.equal(bot.ok, false);
    assert.equal(bot.code, "HUMAN_GATE_REQUIRED");
    assert.equal(String(functionRow(rbFnId).current_revision_id), v2);

    const good = engine.rollbackFunctionRevision(rbFnId, v1, v2, "v2 回归异常，恢复 v1", "owner");
    assert.equal(good.ok, true, `owner rollback failed: ${good.code ?? ""} ${good.message ?? ""}`);
    assert.equal(good.data.fromRevisionId, v2);
    assert.equal(good.data.toRevisionId, v1);
    const rolled = good.data.detail;
    assert.equal(rolled.currentRevisionId, v1);
    assert.equal(Number(rolled.revision), 1);
    assert.equal(rolled.status, "published");
    assert.deepEqual(rolled.covers, ["v1覆盖"]);
    assert.deepEqual(rolled.doesNotCover, ["v1排除"]);
    assert.match(rolled.body, /回滚探针 v1 正文/);
    assert.ok(good.effects.some((e) => e.kind === "invalidate_skills"));
    assert.ok(good.effects.some((e) => e.kind === "refresh_panel" && e.scope === "bots"));
    assert.ok(good.effects.some((e) => e.kind === "refresh_panel" && e.scope === "evolution"));

    assert.equal(String(revisionRow(v1).status), "published");
    assert.equal(String(revisionRow(v2).status), "rolled_back");
    const rbRow = functionRow(rbFnId);
    assert.equal(String(rbRow.status), "published");
    assert.equal(String(rbRow.current_revision_id), v1);
    assert.equal(Number(rbRow.failure_streak), 0);
    assert.equal(rbRow.blocked_reason, null);
    assert.equal(String(rbRow.covers_json), String(revisionRow(v1).covers_json));
    assert.equal(String(rbRow.does_not_cover_json), String(revisionRow(v1).does_not_cover_json));

    const ops = readDb((db) => db.prepare("SELECT * FROM sf_function_ops WHERE function_id = ?").all(rbFnId));
    const rollbackOp = ops.map((o) => ({ ...o, payload: JSON.parse(String(o.payload_json)) })).find((o) => o.payload.action === "revision_rolled_back");
    assert.ok(rollbackOp, "rollback must write a revision_rolled_back op");
    assert.equal(String(rollbackOp.op), "status");
    assert.equal(rollbackOp.payload.fromRevisionId, v2);
    assert.equal(rollbackOp.payload.toRevisionId, v1);
    assert.equal(rollbackOp.payload.reason, "v2 回归异常，恢复 v1");

    const evtRow = readDb((db) =>
      db.prepare("SELECT * FROM sf_events WHERE type = 'function.revision_rolled_back' ORDER BY seq DESC LIMIT 1").get(),
    );
    assert.ok(evtRow, "rollback must append function.revision_rolled_back event");
    const evtPayload = JSON.parse(String(evtRow.payload));
    assert.equal(evtPayload.functionId, rbFnId);
    assert.equal(evtPayload.slug, "rollback-probe");
    assert.equal(evtPayload.fromRevisionId, v2);
    assert.equal(evtPayload.toRevisionId, v1);
    assert.equal(evtPayload.reason, "v2 回归异常，恢复 v1");
    const evtRefs = JSON.parse(String(evtRow.refs));
    assert.ok(evtRefs.some((r) => r.kind === "function" && r.id === rbFnId));
    assert.ok(evtRefs.some((r) => r.kind === "function_revision" && r.id === v2));
    assert.ok(evtRefs.some((r) => r.kind === "function_revision" && r.id === v1));

    const rbAudit = engine.listAudits(2000).data.find(
      (a) =>
        a.action === "function.revision.rollback"
        && a.targetId === v1
        && a.decision === "allow"
        && a.reason === "owner_rollback:v2 回归异常，恢复 v1",
    );
    assert.ok(rbAudit, "rollback allow audit row must exist");
    assert.equal(rbAudit.actorKind, "human");
    assert.equal(rbAudit.actorId, "owner");
    assert.ok(rbAudit.onBehalfOf && rbAudit.onBehalfOf.length > 0, "onBehalfOf must be non-empty");
    assert.ok(rbAudit.recordedBy && rbAudit.recordedBy.length > 0, "recordedBy must be non-empty");
    assert.ok(rbAudit.delegationRef && rbAudit.delegationRef.length > 0, "delegationRef must be non-empty");
    assert.equal(rbAudit.delegationRef, "human_gate:function.rollback");
    assert.equal(rbAudit.reason, "owner_rollback:v2 回归异常，恢复 v1");

    const againSame = engine.rollbackFunctionRevision(rbFnId, v1, v1, "再次回滚当前", "owner");
    assert.equal(againSame.ok, false);
    assert.equal(againSame.code, "ROLLBACK_TARGET_INVALID");
    const againOld = engine.rollbackFunctionRevision(rbFnId, v2, v1, "回滚到已 rolled_back 的 v2", "owner");
    assert.equal(againOld.ok, false);
    assert.equal(againOld.code, "ROLLBACK_TARGET_INVALID");
    assert.equal(String(functionRow(rbFnId).current_revision_id), v1);
    console.log("  [J] rollback CAS + human gate + boundary restore + op/event audit four slots OK");
  }

  // ── K. Case -> automatic function_draft trigger ──────────────────────────────
  {
    const aiCreate = engine.createFunction(
      {
        slug: "ai-manju",
        name: "AI 漫剧",
        summary: "AI 漫剧方法论（自动草案触发测试）",
        status: "published",
        body: "AI 漫剧正文初始版。",
      },
      "owner",
    );
    assert.equal(aiCreate.ok, true);
    const aiFnId = aiCreate.data.functionId;
    const scope = `function:${aiFnId}`;

    const B1 =
      "遇到分镜节奏拖沓时，先确认每场戏的情绪节拍与镜头目的，再决定镜头长度，不要只靠堆叠特写来制造紧张感，也不要把旁白当作解释画面的唯一手段。";
    const p1 = engine.proposeEvolutionItem({
      scopeId: "ai-manju",
      kind: "lesson",
      title: "分镜节奏先确认情绪节拍再决定镜头长度",
      body: B1,
      proposedBy: "worker:v29loop",
      proposerKind: "worker",
      autoPreflight: true,
    });
    assert.equal(p1.ok, true, `propose p1 failed: ${p1.message ?? ""}`);
    assert.equal(p1.data.readyState, "ready");
    const ad = engine.adoptEvolutionProposal({
      proposalId: p1.data.proposalId,
      editedTitle: "分镜节奏：先确认情绪节拍再决定镜头长度",
      editedBody: `${B1}\n\n补充：镜头长度服从情绪节拍。`,
      actorId: "owner",
    });
    assert.equal(ad.ok, true, `edit adopt failed: ${ad.message ?? ""}`);
    assert.equal(ad.data.wasEdited, true);
    assert.ok(ad.data.distilledCaseId, "edit_adopt must distill a calibration case");
    assert.equal(
      (ad.effects ?? []).some((e) => e.kind === "schedule_ai_task" && e.taskKind === "function_draft"),
      false,
      "1 new case must not trigger auto draft",
    );

    const B2 =
      "所有角色定妆照在进入分镜生产前必须锁定，禁止中途改服装配色；如果预算不足，优先减少场景数量而不是降低主角定妆的稳定性要求，这一条来自项目返工复盘。";
    const p2 = engine.proposeEvolutionItem({
      scopeId: "ai-manju",
      kind: "rule",
      title: "角色定妆锁定后再进入分镜批量生产",
      body: B2,
      proposedBy: "worker:v29loop",
      proposerKind: "worker",
      autoPreflight: true,
    });
    assert.equal(p2.ok, true);
    const rj = engine.rejectEvolutionProposal({
      proposalId: p2.data.proposalId,
      reason: "证据不足，不采用该规则表述",
      actorId: "owner",
    });
    assert.equal(rj.ok, true, `reject failed: ${rj.message ?? ""}`);
    assert.ok(rj.data.distilledCaseId, "reject must distill a negative case");
    assert.equal(
      (rj.effects ?? []).some((e) => e.kind === "schedule_ai_task" && e.taskKind === "function_draft"),
      false,
      "2 new cases must not trigger auto draft",
    );

    const tg = engine.recordConversationCaseTag({
      scopeId: "ai-manju",
      kind: "golden",
      title: "会话好案例：分镜节奏先于出图",
      excerpt: "先确认情绪节拍与镜头语言，再输出分镜表。",
      actorId: "owner",
      actorKind: "human",
      sessionId: "sess-loop-test",
    });
    assert.equal(tg.ok, true, `case tag failed: ${tg.message ?? ""}`);
    assert.ok(tg.data.distilledCaseId);
    const sched = (tg.effects ?? []).find((e) => e.kind === "schedule_ai_task" && e.taskKind === "function_draft");
    assert.ok(sched, "3rd calibration case must return a schedule_ai_task( function_draft ) effect");
    assert.ok(sched.taskId, "schedule effect must carry the taskId");

    const tasks = readDb((db) =>
      db.prepare("SELECT * FROM sf_ai_tasks WHERE kind = 'function_draft' AND scope = ? ORDER BY created_at ASC").all(scope),
    );
    assert.equal(tasks.length, 1, "exactly one queued function_draft task must exist for the scope");
    const task = tasks[0];
    assert.equal(String(task.task_id), sched.taskId);
    assert.equal(String(task.status), "queued");
    assert.equal(Number(task.estimate_units), 2);
    const payload = JSON.parse(String(task.payload_json));
    assert.equal(payload.trigger, "signal_threshold");
    assert.equal(payload.functionId, aiFnId);
    assert.equal(payload.proposalKind, "improve");
    assert.equal(payload.actor, "signal_bus");
    assert.ok(Array.isArray(payload.caseIds) && payload.caseIds.length === 3, `expected 3 new caseIds, got ${JSON.stringify(payload.caseIds)}`);
    for (const expectedId of [ad.data.distilledCaseId, rj.data.distilledCaseId, tg.data.distilledCaseId]) {
      assert.ok(payload.caseIds.includes(expectedId), `payload.caseIds missing ${expectedId}`);
    }
    assert.match(String(payload.whyChange), /自动触发/);
    assert.match(String(payload.whyChange), /新增 3 条校准案例/);

    const tg2 = engine.recordConversationCaseTag({
      scopeId: "ai-manju",
      kind: "golden",
      title: "会话好案例：定妆锁定",
      excerpt: "定妆锁定后再开分镜。",
      actorId: "owner",
      actorKind: "human",
      sessionId: "sess-loop-test",
    });
    assert.equal(tg2.ok, true);
    assert.equal(
      (tg2.effects ?? []).some((e) => e.kind === "schedule_ai_task" && e.taskKind === "function_draft"),
      false,
      "queued/running task must suppress a second auto draft",
    );
    const tasksAfter = readDb((db) =>
      db.prepare("SELECT count(*) AS n FROM sf_ai_tasks WHERE kind = 'function_draft' AND scope = ? AND status IN ('queued', 'running')").get(scope),
    );
    assert.equal(Number(tasksAfter.n), 1, "only one queued/running auto draft may exist");
    console.log("  [K] auto function_draft trigger on 3rd new case + payload + queued dedupe OK");
  }

  // ── Y2. Per-Function one-time auto-draft watermark (legacy cases are history) ──
  {
    const y2Create = engine.createFunction(
      {
        slug: "legacy-manju",
        name: "Y2 历史案例探针",
        summary: "验证自动草案 watermark 不把历史旧案例当作新增",
        status: "published",
        body: "Y2 历史案例探针正文。",
      },
      "owner",
    );
    assert.equal(y2Create.ok, true);
    const y2FnId = y2Create.data.functionId;
    const y2Scope = `function:${y2FnId}`;
    for (let i = 0; i < 5; i += 1) {
      const oldCase = engine.addFunctionCase(
        y2FnId,
        {
          kind: "golden",
          sourceKind: "manual",
          title: `历史旧案例 ${i}`,
          expectedBehavior: `历史旧案例契约 ${i} 的期望行为`,
          avoidBehavior: "",
        },
        "owner",
      );
      assert.equal(oldCase.ok, true);
    }
    const oldMax = String(
      readDb((db) => db.prepare("SELECT MAX(created_at) AS m FROM sf_function_cases WHERE function_id = ?").get(y2FnId)).m,
    );
    await new Promise((resolve) => setTimeout(resolve, 12));

    const createdNewCaseIds = [];
    for (let i = 0; i < 3; i += 1) {
      const tg = engine.recordConversationCaseTag({
        scopeId: "legacy-manju",
        kind: "golden",
        title: `Y2 新案例 ${i}`,
        excerpt: `Y2 新案例 ${i} 的期望行为片段`,
        actorId: "owner",
        actorKind: "human",
        sessionId: "sess-y2",
      });
      assert.equal(tg.ok, true, `Y2 case tag ${i} failed: ${tg.message ?? ""}`);
      createdNewCaseIds.push(tg.data.distilledCaseId);
      const taskCountNow = Number(
        readDb((db) =>
          db.prepare("SELECT count(*) AS n FROM sf_ai_tasks WHERE kind = 'function_draft' AND scope = ?").get(y2Scope),
        ).n,
      );
      if (i < 2) {
        assert.equal(taskCountNow, 0, `new case #${i + 1} must not trigger: legacy cases are outside the watermark window`);
        assert.equal(
          (tg.effects ?? []).some((e) => e.kind === "schedule_ai_task" && e.taskKind === "function_draft"),
          false,
        );
        if (i === 0) {
          const wm = readDb((db) =>
            db.prepare("SELECT value FROM sf_meta WHERE key = ?").get(`function_draft_auto_since:${y2FnId}`),
          );
          assert.ok(wm, "first evaluation must persist a per-function watermark in sf_meta");
          assert.equal(
            String(wm.value),
            oldMax,
            "watermark baseline = max(created_at) of legacy active cases excluding the just-created one",
          );
        }
      } else {
        assert.equal(taskCountNow, 1, "3rd genuinely new case must trigger exactly one auto draft");
        assert.ok((tg.effects ?? []).some((e) => e.kind === "schedule_ai_task" && e.taskKind === "function_draft"));
      }
      await new Promise((resolve) => setTimeout(resolve, 6));
    }
    const y2Tasks = readDb((db) =>
      db.prepare("SELECT * FROM sf_ai_tasks WHERE kind = 'function_draft' AND scope = ?").all(y2Scope),
    );
    assert.equal(y2Tasks.length, 1);
    const y2Payload = JSON.parse(String(y2Tasks[0].payload_json));
    assert.equal(y2Payload.trigger, "signal_threshold");
    assert.equal(y2Payload.caseIds.length, 3);
    assert.deepEqual(
      [...y2Payload.caseIds].sort(),
      [...createdNewCaseIds].sort(),
      "payload must contain exactly the 3 genuinely new cases, not legacy history",
    );
    const y2OldIds = readDb((db) =>
      db.prepare("SELECT case_id FROM sf_function_cases WHERE function_id = ? AND created_at <= ?").all(y2FnId, oldMax),
    ).map((r) => String(r.case_id));
    assert.ok(y2OldIds.length >= 5);
    for (const oldId of y2OldIds) {
      assert.equal(y2Payload.caseIds.includes(oldId), false, `legacy case ${oldId} must not be counted as new`);
    }
    console.log("  [Y2] per-function watermark: legacy cases are baseline, only genuinely new cases count toward threshold OK");
  }

  // ── L. Skill markdown outcome guidance ───────────────────────────────────────
  {
    const detailRes = engine.getFunctionDetail("ai-manju");
    assert.equal(detailRes.ok, true);
    const md = host.renderFunctionAsSkillMarkdown(detailRes.data);
    assert.ok(md.includes("## 执行后回报（反馈闭环）"), "skill markdown must include the outcome feedback section");
    assert.ok(md.includes("superfish_record_function_outcome"), "skill markdown must name the outcome tool");
    assert.ok(md.includes(detailRes.data.functionId), "skill markdown must expose functionId");
    assert.ok(md.includes(detailRes.data.currentRevisionId), "skill markdown must expose current revisionId");
    assert.ok(md.includes("executionId"), "skill markdown example must mention executionId");
    console.log("  [L] rendered skill markdown outcome guidance OK");
  }

  console.log("verify-v29-loop-closure PASS (A-L + R1/R2/O1/Y1/Y2/Y4; 25 builder tools; control v23)");
} catch (err) {
  exitCode = 1;
  console.error("verify-v29-loop-closure FAIL:");
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
} finally {
  try {
    if (typeof handle.disposeAsync === "function") await handle.disposeAsync();
    else if (typeof handle.dispose === "function") handle.dispose();
  } catch {}
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {}
}
process.exit(exitCode);
