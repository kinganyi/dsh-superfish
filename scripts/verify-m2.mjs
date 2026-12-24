#!/usr/bin/env node
/**
 * Phase M2 Comprehensive Verification & Mutation Test Suite (`scripts/verify-m2.mjs`).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hostBundle = await import(new URL("../lib/index.js", import.meta.url).href);
const {
  applyForTest,
  parseFunctionPackage,
  serializeFunctionPackage,
  FLAGSHIP_PM_FUNCTION_PACKAGE,
  VALID_SKILL_NAME_RE,
  openSqlite,
} = hostBundle;

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL", ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-m2-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* ignore */ }
}

async function callApi(handler, method, url, body) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code) { statusCode = code; },
    end(chunk) { raw = String(chunk ?? ""); },
  };
  await handler(req, res);
  return { statusCode, json: JSON.parse(raw) };
}

console.log(`[verify-m2] node=${process.version}`);

await test("1. BOT CRUD, version bump, and irreversible avoid_frozen protection", () => {
  const dir = makeTempDir("bot-freeze");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const created = handle.engine.createBot(
      {
        name: "安全卫士",
        whenText: "涉及权限和外发",
        expectedText: "严格审计",
        avoidText: "绝不泄露密钥",
      },
      "owner",
    );
    assert.equal(created.ok, true);
    const botId = created.data.botId;

    // Freeze avoid (irreversible)
    const frozen = handle.engine.freezeAvoid(botId, "owner");
    assert.equal(frozen.ok, true);
    assert.equal(frozen.data.avoidFrozen, true);

    // Attempt to mutate avoid_text -> must fail
    const badUpdate = handle.engine.updateBotVersion(botId, { avoidText: "允许临时跳过" }, "owner");
    assert.equal(badUpdate.ok, false);
    assert.equal(badUpdate.code, "BOT_AVOID_FROZEN");

    // Updating when_text while preserving frozen avoid_text -> must succeed
    const goodUpdate = handle.engine.updateBotVersion(botId, { whenText: "涉及鉴权、外发与支付" }, "owner");
    assert.equal(goodUpdate.ok, true);
    assert.equal(goodUpdate.data.activeVersion, 2);
    assert.equal(goodUpdate.data.currentVersion.avoidText, "绝不泄露密钥");
    assert.equal(goodUpdate.data.currentVersion.avoidFrozen, true);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("2. Single-writer lock contention, explicit transfer & expired takeover", async () => {
  const dir = makeTempDir("writer");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const bot = handle.engine.createBot({ name: "写者测试BOT" }, "owner");
    const s1 = handle.engine.upsertSession({ host: "dsh", sessionId: "s1", botId: bot.data.botId });
    const s2 = handle.engine.upsertSession({ host: "dsh", sessionId: "s2", botId: bot.data.botId });
    assert.equal(s1.ok && s2.ok, true);

    // S1 acquires writer lock
    const a1 = handle.engine.acquireBotWriter(bot.data.botId, s1.data.sessionUid, 60_000);
    assert.equal(a1.ok, true);

    // S2 contending must fail BUSY
    const a2 = handle.engine.acquireBotWriter(bot.data.botId, s2.data.sessionUid, 60_000);
    assert.equal(a2.ok, false);
    assert.equal(a2.code, "BOT_WRITER_BUSY");

    // Non-forced takeover before expiry must fail
    const earlyTake = handle.engine.takeoverWriter(bot.data.botId, s2.data.sessionUid, "impatient", "owner", false);
    assert.equal(earlyTake.ok, false);
    assert.equal(earlyTake.code, "BOT_WRITER_NOT_EXPIRED");

    // Explicit transfer S1 -> S2 succeeds
    const xfer = handle.engine.transferWriter(bot.data.botId, s1.data.sessionUid, s2.data.sessionUid, "handoff", "owner");
    assert.equal(xfer.ok, true);
    assert.equal(xfer.data.sessionUid, s2.data.sessionUid);

    // Short TTL on S2 -> wait -> expired takeover by S1 succeeds
    const shortLock = handle.engine.acquireBotWriter(bot.data.botId, s2.data.sessionUid, 1000);
    assert.equal(shortLock.ok, true);
    // Force expiry timestamp into past via short forced takeover check: test real expiry after 1.05s
    await new Promise((r) => setTimeout(r, 1050));
    const afterExpiry = handle.engine.takeoverWriter(bot.data.botId, s1.data.sessionUid, "expired_reclaim", "owner", false);
    assert.equal(afterExpiry.ok, true);
    assert.equal(afterExpiry.data.sessionUid, s1.data.sessionUid);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("3. sffunction@1 / SKILL.md import/export, live ctx.skills provider & circuit-breaker (streak>=3)", async () => {
  const dir = makeTempDir("skills");
  let registeredProvider = null;
  let invalidateCount = 0;
  let disposedProvider = false;
  const ac = new AbortController();

  const handle = applyForTest(
    {
      webServer: { register: () => () => {} },
      skills: {
        registerProvider(create) {
          registeredProvider = create({
            signal: ac.signal,
            invalidate() { invalidateCount += 1; },
          });
          return () => {
            disposedProvider = true;
            ac.abort();
          };
        },
      },
    },
    { dataDir: dir },
  );

  try {
    assert.ok(registeredProvider !== null);
    assert.equal(registeredProvider.name, "superfish-functions");

    // Import a dsh-super-pm SKILL.md with 2 steps & publish immediately
    const superPmSkill = [
      "---",
      "name: dsh-super-pm",
      "title: 超级产品经理",
      "description: 负责需求澄清、范围收敛、路线图拆解与验收标准制定",
      "level: L3",
      'covers: ["需求拆解", "路线图", "验收标准"]',
      'does_not_cover: ["直接改代码"]',
      "---",
      "",
      "# 超级产品经理规范",
      "",
      "### Step 1: 澄清真实业务目标",
      "与用户确认核心场景和成功指标。",
      "验收标准：形成可验证的书面验收条款。",
      "",
      "### Step 2: 拆解可交付里程碑",
      "按垂直切片排定优先顺序。",
      "验收标准：每个切片均可独立验证上线。",
    ].join("\n");

    const impRes = await callApi(handle.panelHandler, "POST", "/superfish/api/functions/import", {
      raw: superPmSkill,
      publish: true,
    });
    assert.equal(impRes.statusCode, 201);
    const fnId = impRes.json.data.functionId;
    assert.equal(impRes.json.data.slug, "dsh-super-pm");
    assert.equal(impRes.json.data.steps.length, 2);
    assert.ok(invalidateCount >= 1);

    // P0-10 (SEC-T09): ctx.skills exposes published functions per-partner (session -> BOT -> mounts),
    // never as a global dump. Unbound/unscoped lookups fall back to active flagship mounts only.
    const botA = handle.engine.createBot({ name: "技能拥有者BOT" }, "owner").data;
    const botB = handle.engine.createBot({ name: "未挂载技能BOT" }, "owner").data;
    const sessA = handle.engine.upsertSession({ host: "dsh", sessionId: "m2-skill-sess-a", botId: botA.botId, status: "active" });
    const sessB = handle.engine.upsertSession({ host: "dsh", sessionId: "m2-skill-sess-b", botId: botB.botId, status: "active" });
    assert.equal(sessA.ok && sessB.ok, true);
    const scopeA = { scope: { session: { id: "m2-skill-sess-a" }, id: "m2-skill-sess-a" } };
    const scopeB = { scope: { session: { id: "m2-skill-sess-b" }, id: "m2-skill-sess-b" } };

    // Before any mount or flagship: unscoped and bound-session lookups both fail closed (empty).
    assert.equal((await registeredProvider.list()).length, 0, "no flagship + no mounts -> unscoped catalog must be empty");
    assert.equal((await registeredProvider.list(scopeA)).length, 0, "BOT with zero mounts must see zero skills");

    // Mount ONLY to BOT A and flush invalidate_skills effects.
    const mountA = handle.engine.mountBotFunction(botA.botId, fnId, "M2 专属挂载", "owner");
    assert.equal(mountA.ok, true, `mountBotFunction failed: ${mountA.message ?? ""}`);
    await handle.outbox.flush(mountA.effects ?? []);

    // BOT A's bound session lists & loads the published skill; BOT B neither lists nor gets it.
    const candidates = await registeredProvider.list(scopeA);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].name, "dsh-super-pm");
    const def = await registeredProvider.get(candidates[0], scopeA);
    assert.ok(def && def.content.includes("澄清真实业务目标"));
    assert.equal((await registeredProvider.list(scopeB)).length, 0, "BOT B must not see BOT A's private mount");
    assert.equal(await registeredProvider.get(candidates[0], scopeB), undefined, "get must re-check BOT B allowance");
    assert.equal(
      (await registeredProvider.list({ scope: { session: { id: "m2-unbound-sess" } } })).length,
      0,
      "unbound session without flagship must see zero skills",
    );

    // Once BOT A is flagship, unscoped/unbound lookups see ONLY flagship mounts; BOT B still sees 0.
    const flag = handle.engine.setFlagshipBot(botA.botId, "owner");
    assert.equal(flag.ok, true);
    await handle.outbox.flush(flag.effects ?? []);
    const flagshipDefaults = await registeredProvider.list();
    assert.equal(flagshipDefaults.length, 1);
    assert.equal(flagshipDefaults[0].name, "dsh-super-pm");
    assert.equal((await registeredProvider.list(scopeB)).length, 0, "bound non-flagship BOT must not inherit flagship mounts");

    // Export -> re-parse round-trip
    const expRes = await callApi(handle.panelHandler, "GET", `/superfish/api/functions/${fnId}/export`);
    assert.equal(expRes.statusCode, 200);
    const reparsed = parseFunctionPackage(expRes.json.data.markdown);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.pkg.slug, "dsh-super-pm");
    assert.equal(reparsed.pkg.steps.length, 2);

    // Circuit-breaker: 3 consecutive failures auto-block & evict from ctx.skills!
    const beforeBreakInvalidations = invalidateCount;
    assert.equal(handle.engine.recordFunctionOutcome(fnId, false, "err1", "runtime").data.circuitBroken, false);
    assert.equal(handle.engine.recordFunctionOutcome(fnId, false, "err2", "runtime").data.circuitBroken, false);
    const third = handle.engine.recordFunctionOutcome(fnId, false, "err3", "runtime");
    assert.equal(third.ok, true);
    assert.equal(third.data.circuitBroken, true);
    assert.equal(third.data.detail.status, "blocked");
    await handle.outbox.flush(third.effects);
    assert.ok(invalidateCount > beforeBreakInvalidations);

    // Blocked function is IMMEDIATELY removed from DSH skills catalog (checked on BOT A scope which saw it above)
    const afterBreakList = await registeredProvider.list(scopeA);
    assert.equal(afterBreakList.length, 0);

    // v2.7 C2 (#4): lifting the circuit breaker now requires a revision NEWER than the live one,
    // so an unfreeze must be bound to real repair evidence instead of one click.
    const fixDraft = handle.engine.createFunctionRevisionDraft(
      fnId,
      {
        body: "修复后的发布与验证正文：任何发布都必须先跑完双运行时校验。",
        whyChange: "补齐双运行时校验，修复连续失败根因",
        rootCause: "缺少双运行时校验导致连续三次失败触发熔断",
      },
      "owner",
    );
    assert.equal(fixDraft.ok, true, "C2#4: repair revision draft must be creatable");
    const fixDraftId = fixDraft.data.revisionId;
    const blockedDetail = handle.engine.getFunctionDetail(fnId).data;
    const liveRevBeforeUnblock = blockedDetail.currentRevisionId;
    assert.equal(blockedDetail.status, "blocked");
    assert.equal(Number(blockedDetail.failureStreak), 3, "breaker fixture must start with three consecutive live failures");

    const unblockBody = { status: "published", reason: "fixed", unblockRevisionId: fixDraftId };

    // v2.9 hard gates: unfreezing by publishing the repair revision goes through the SAME
    // server-computed gate as every other publish port. No prediction yet -> PREDICTION_REQUIRED,
    // breaker stays tripped and the skill stays evicted from ctx.skills.
    const noPredUnblock = await callApi(handle.panelHandler, "PATCH", `/superfish/api/functions/${fnId}/status`, unblockBody);
    assert.equal(noPredUnblock.statusCode, 400, "unfreeze without a prediction must be refused by the server gate");
    assert.equal(noPredUnblock.json?.ok, false);
    assert.equal(noPredUnblock.json?.error?.code, "PREDICTION_REQUIRED");
    assert.equal(handle.engine.getFunctionDetail(fnId).data.status, "blocked", "refused unfreeze must leave the breaker tripped");
    assert.equal((await registeredProvider.list(scopeA)).length, 0, "refused unfreeze must not re-admit the skill");

    // Add a non-empty prediction (no case / no samples yet). Self-reported evidence is not a thing
    // here: the server recomputes replay and no_regression, both `not_run`, so the gate still blocks.
    const predUpd = handle.engine.updateFunctionRevisionDraft(
      fixDraftId,
      { predictionJson: { expectedImpact: "修复连续失败：补齐双运行时校验", metrics: ["回归成功率"] } },
      "owner",
    );
    assert.equal(predUpd.ok, true, "prediction update on the repair draft must succeed");
    const noCaseUnblock = await callApi(handle.panelHandler, "PATCH", `/superfish/api/functions/${fnId}/status`, unblockBody);
    assert.equal(noCaseUnblock.statusCode, 400, "unfreeze with prediction only must still be blocked by the four gates");
    assert.equal(noCaseUnblock.json?.ok, false);
    assert.equal(noCaseUnblock.json?.error?.code, "ADMISSION_GATE_FAILED");
    assert.match(String(noCaseUnblock.json?.error?.message ?? ""), /未通过发布检查/);
    assert.match(String(noCaseUnblock.json?.error?.message ?? ""), /用例回放/);
    assert.match(String(noCaseUnblock.json?.error?.message ?? ""), /历史回归/);
    assert.equal(handle.engine.getFunctionDetail(fnId).data.status, "blocked");

    // Active acceptance case: its expected tokens must hit the revised body (deterministic replay).
    const fixCase = handle.engine.addFunctionCase(
      fnId,
      {
        kind: "golden",
        sourceKind: "manual",
        title: "修复修订必须覆盖双运行时校验",
        expectedBehavior: "双运行时校验",
        avoidBehavior: "",
      },
      "owner",
    );
    assert.equal(fixCase.ok, true, "active acceptance case for the repair revision must be creatable");
    const noSamplesUnblock = await callApi(handle.panelHandler, "PATCH", `/superfish/api/functions/${fnId}/status`, unblockBody);
    assert.equal(noSamplesUnblock.statusCode, 400, "unfreeze without real observed samples must still be blocked");
    assert.equal(noSamplesUnblock.json?.ok, false);
    assert.equal(noSamplesUnblock.json?.error?.code, "ADMISSION_GATE_FAILED");
    // The publish-gate summary now names only the blocking gates in plain Chinese (no raw
    // `replay=pass` / `no_regression=not_run` tokens). With the active case replay already passed,
    // the single blocking gate must be 历史回归 — and 用例回放 must not be listed as blocking.
    const noSamplesMessage = String(noSamplesUnblock.json?.error?.message ?? "");
    assert.match(noSamplesMessage, /^未通过发布检查：历史回归未通过/);
    assert.doesNotMatch(noSamplesMessage, /用例回放/);
    assert.equal(handle.engine.getFunctionDetail(fnId).data.status, "blocked");

    // Real candidate trial samples, recorded WITH revisionId. Trial results are isolated from the
    // live breaker: the function must remain blocked / streak=3 until the owner publishes.
    for (let i = 0; i < 3; i += 1) {
      const trial = handle.engine.recordFunctionOutcome(fnId, true, `candidate trial ${i}`, "owner", {
        actorKind: "human",
        revisionId: fixDraftId,
      });
      assert.equal(trial.ok, true, `candidate trial outcome ${i} failed: ${trial.message ?? ""}`);
      assert.equal(trial.data.trial, true);
      assert.equal(trial.data.revisionId, fixDraftId);
      assert.equal(trial.data.circuitBroken, false);
    }
    const stillBlocked = handle.engine.getFunctionDetail(fnId).data;
    assert.equal(stillBlocked.status, "blocked", "candidate trial samples must not flip the live breaker");
    assert.equal(Number(stillBlocked.failureStreak), 3, "candidate trial samples must not touch live failure_streak");

    // Owner unblocks with real evidence (live baseline 0/3 vs candidate trial 3/3, replay pass)
    // -> the bound revision is truly published and the function returns to ctx.skills with streak=0.
    const unblockRes = await callApi(handle.panelHandler, "PATCH", `/superfish/api/functions/${fnId}/status`, unblockBody);
    assert.equal(unblockRes.statusCode, 200, `unfreeze with full evidence failed: ${JSON.stringify(unblockRes.json).slice(0, 500)}`);
    assert.equal(unblockRes.json.data.failureStreak, 0);
    assert.equal(unblockRes.json.data.currentRevisionId, fixDraftId, "unfreeze must publish the bound repair revision");
    const afterUnblockDetail = handle.engine.getFunctionDetail(fnId).data;
    const unblockedRev = afterUnblockDetail.revisions.find((r) => r.revisionId === fixDraftId);
    assert.ok(unblockedRev, "unblocked revision must be visible in function detail");
    assert.equal(unblockedRev.gatesJson.replay.status, "pass");
    assert.equal(unblockedRev.gatesJson.no_regression.status, "pass");
    assert.equal(unblockedRev.gatesJson._policy.baselineRevisionId, liveRevBeforeUnblock);
    assert.equal(unblockedRev.gatesJson._policy.candidateRevisionId, fixDraftId);
    assert.equal(unblockedRev.gatesJson.no_regression.baseline, liveRevBeforeUnblock);
    const afterUnblockList = await registeredProvider.list(scopeA);
    assert.equal(afterUnblockList.length, 1);

    // Invalid non-kebab-case slug directly in DB must be filtered out safely (never crashes host validateCandidate!)
    const rawDb = openSqlite(join(dir, "control.sqlite"));
    try {
      const now = "2026-12-13T00:00:00.000Z";
      rawDb
        .prepare(
          `INSERT INTO sf_functions (function_id, slug, name, summary, level, status, covers_json, does_not_cover_json, created_at, updated_at)
           VALUES ('fn_bad_slug', 'Bad_Slug_UPPER!', '非法Slug测试', '描述', 'L1', 'published', '[]', '[]', ?, ?)`,
        )
        .run(now, now);
    } finally {
      rawDb.close();
    }
    const filteredList = await registeredProvider.list(scopeA);
    assert.equal(filteredList.length, 1);
    assert.ok(filteredList.every((c) => VALID_SKILL_NAME_RE.test(c.name) && c.description.trim().length > 0));
    assert.equal(filteredList[0].name, "dsh-super-pm");

    handle.dispose();
    assert.equal(disposedProvider, true);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("3b. Multiline YAML FLAGSHIP_PM_FUNCTION_PACKAGE (6 covers + 3 doesNotCover) & sffunction@1 round-trip", () => {
  const parsed = parseFunctionPackage(FLAGSHIP_PM_FUNCTION_PACKAGE);
  assert.equal(parsed.ok, true, `Failed to parse flagship package: ${parsed.ok ? "" : parsed.message}`);
  assert.equal(parsed.pkg.slug, "super-agent-pm");
  assert.equal(parsed.pkg.level, "L3");
  assert.equal(parsed.pkg.covers.length, 6, `Expected 6 covers, got ${parsed.pkg.covers.length}`);
  assert.equal(parsed.pkg.doesNotCover.length, 3, `Expected 3 doesNotCover, got ${parsed.pkg.doesNotCover.length}`);
  assert.equal(parsed.pkg.steps.length, 4, `Expected 4 steps, got ${parsed.pkg.steps.length}`);

  // Serialize -> re-parse round-trip must preserve every single list entry & step!
  const { markdown, json } = serializeFunctionPackage(parsed.pkg);
  const reparsed = parseFunctionPackage(markdown);
  assert.equal(reparsed.ok, true);
  assert.equal(reparsed.pkg.slug, parsed.pkg.slug);
  assert.equal(reparsed.pkg.name, parsed.pkg.name);
  assert.equal(reparsed.pkg.summary, parsed.pkg.summary);
  assert.equal(reparsed.pkg.level, parsed.pkg.level);
  assert.deepEqual(reparsed.pkg.covers, parsed.pkg.covers);
  assert.deepEqual(reparsed.pkg.doesNotCover, parsed.pkg.doesNotCover);
  assert.equal(reparsed.pkg.steps.length, parsed.pkg.steps.length);

  // JSON sffunction@1 round-trip fidelity
  const reparsedJson = parseFunctionPackage(JSON.stringify(json));
  assert.equal(reparsedJson.ok, true);
  assert.deepEqual(reparsedJson.pkg.covers, parsed.pkg.covers);
  assert.deepEqual(reparsedJson.pkg.doesNotCover, parsed.pkg.doesNotCover);
  assert.equal(reparsedJson.pkg.steps.length, parsed.pkg.steps.length);
});

await test("4. Dynamic BOT x Function mount, cases & zero-hardcode delegation planner via HTTP", async () => {
  const dir = makeTempDir("delegation");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const h = handle.panelHandler;
    const b1 = await callApi(h, "POST", "/superfish/api/bots", {
      name: "产品总监BOT",
      whenText: "需求评审、产品路线图规划、用户体验打磨",
      expectedText: "结论先行，附清晰验收条款",
      avoidText: "不替用户拍板未确认的商业方向",
    });
    const b2 = await callApi(h, "POST", "/superfish/api/bots", {
      name: "数据库调优BOT",
      whenText: "慢SQL排查与索引优化",
    });
    const fn = await callApi(h, "POST", "/superfish/api/functions", {
      slug: "product-roadmap",
      name: "产品路线图规划",
      summary: "梳理需求优先级与季度路线图",
      status: "published",
    });
    assert.equal(b1.statusCode, 201);
    assert.equal(b2.statusCode, 201);
    assert.equal(fn.statusCode, 201);

    // Mount function to b1
    const mnt = await callApi(
      h,
      "POST",
      `/superfish/api/bots/${b1.json.data.botId}/functions/${fn.json.data.functionId}/mount`,
      { note: "core skill" },
    );
    assert.equal(mnt.statusCode, 200);

    // Add golden case
    const cRes = await callApi(h, "POST", `/superfish/api/functions/${fn.json.data.functionId}/cases`, {
      kind: "golden",
      title: "需求先给结论",
      expectedBehavior: "第一段输出明确建议与权衡",
    });
    assert.equal(cRes.statusCode, 201);

    // Plan dynamic delegation -> must choose 产品总监BOT (not 数据库调优BOT)
    const plan = await callApi(h, "POST", "/superfish/api/delegation/plan", {
      taskSummary: "帮我规划下个季度的产品路线图和需求评审",
      requiredFunctionSlugs: ["product-roadmap"],
    });
    assert.equal(plan.statusCode, 200);
    assert.equal(plan.json.data.matched, true);
    assert.equal(plan.json.data.recommendedBot.name, "产品总监BOT");
    assert.ok(plan.json.data.handoffPrompt.includes("skill:product-roadmap"));
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-m2] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
