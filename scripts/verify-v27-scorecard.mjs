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
              return [];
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

    console.log("  [1/2] C4 ready-gate OK (brewing rejected with PROPOSAL_NOT_READY, ready accepted)");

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

    console.log("  [2/2] C3 no-auto-publish OK (bootstrap is draft; published variant rejected by mutation proof)");
    console.log("v2.7 scorecard-governance suite (W1: C3+C4) PASS");
  } finally {
    safeRm(tmp);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
