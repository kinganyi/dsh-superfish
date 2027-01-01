#!/usr/bin/env node
/**
 * SuperFish v3.1 Factory Preset Verification Suite (`scripts/verify-v31-factory-preset.mjs`).
 *
 * Runs strictly in `os.tmpdir()` with a throw-away data directory and cleans up in `finally`.
 *
 * Covers:
 *  1. Fresh empty DB with `factoryPresetOnBoot: true`: 10 BOTs (flagship 超级肥鱼 + 9 role BOTs),
 *     each role BOT carries its prompt version, when/expected/avoid texts and one mounted function.
 *  2. 10 functions: super-agent-pm + 6 published role functions (published), security-audit (review),
 *     release-canary (draft), delivery-retro (draft). No other function is published.
 *  3. 4 executor seeds (3 CLI enabled + channel_webhook disabled), 8 deciders -> model:dsh-default,
 *     global AI budget 20, explicit settings (default_bot / theme_mode / evolution_rate_limit).
 *  4. No allow policies are seeded; owner stays implicit-allow and default-deny remains intact.
 *  5. Event `factory.preset.applied` + audit row recorded under the non-human `plugin` actor
 *     `factory-preset` (never a spoofed human); marker `factory_preset_v1` written once.
 *  6. Idempotency: a second call reports `already_applied` and changes nothing.
 *  7. Existing non-empty DB is never touched: booting with factory seed enabled on a DB that
 *     already has a BOT does not seed anything and leaves the existing data intact.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hostBundle = await import(new URL("../lib/index.js", import.meta.url).href);
const { applyForTest } = hostBundle;

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  PASS ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL", ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    console.error(`  FAIL ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-factory-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* ignore */ }
}

const ROLE_BOTS = [
  "产品经理", "体验设计师", "系统架构师", "软件工程师", "质量工程师",
  "独立评审员", "安全工程师", "发布工程师", "复盘分析师",
];
const PUBLISHED_ROLE_FUNCTIONS = [
  "prd-writing", "experience-design", "architecture-design", "code-implementation", "test-and-route", "independent-review",
];
const UNPUBLISHED_ROLE_FUNCTIONS = { "security-audit": "review", "release-canary": "draft", "delivery-retro": "draft" };

/** A ctx stub that satisfies applyForTest's minimal needs (no host services). */
function stubCtx() {
  return { webServer: { register: () => () => {} } };
}

console.log(`[verify-v31-factory-preset] node=${process.version}`);

await test("1. fresh DB boot seeds 10 BOTs with prompts and mounted functions", () => {
  const dir = makeTempDir("fresh");
  const handle = applyForTest(stubCtx(), { dataDir: dir, factoryPresetOnBoot: true });
  try {
    const e = handle.engine;
    const bots = e.listBots();
    assert.equal(bots.ok, true);
    assert.equal(bots.data.length, 10);

    const flagship = bots.data.find((b) => b.isFlagship === true);
    assert.ok(flagship, "flagship bot must exist");
    assert.equal(flagship.name, "超级肥鱼");
    assert.equal(flagship.status, "active");
    assert.ok(flagship.currentVersion && flagship.currentVersion.promptText.includes("超级肥鱼"));
    assert.equal(flagship.mountedFunctions.length, 1);
    assert.equal(flagship.mountedFunctions[0].slug, "super-agent-pm");

    for (const name of ROLE_BOTS) {
      const bot = bots.data.find((b) => b.name === name);
      assert.ok(bot, `missing role bot ${name}`);
      assert.equal(bot.isFlagship, false);
      assert.equal(bot.status, "active");
      assert.equal(bot.activeVersion, 1);
      assert.ok(bot.currentVersion, `${name} must have version 1`);
      assert.ok(bot.currentVersion.promptText && bot.currentVersion.promptText.length > 100, `${name} prompt missing`);
      assert.ok(!/Internal role id:/.test(bot.currentVersion.promptText), `${name} prompt still has internal role id`);
      assert.ok(!/\b(Alice|Bob|Alex|Edward)\b/.test(bot.currentVersion.promptText), `${name} prompt still uses placeholder names`);
      assert.ok(bot.currentVersion.whenText.length > 0);
      assert.ok(bot.currentVersion.expectedText.length > 0);
      assert.ok(bot.currentVersion.avoidText.length > 0);
      assert.equal(bot.mountedFunctions.length, 1, `${name} must have exactly one mounted function`);
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("2. exact function statuses: 7 published (incl. super-agent-pm), 3 unpublished", () => {
  const dir = makeTempDir("fns");
  const handle = applyForTest(stubCtx(), { dataDir: dir, factoryPresetOnBoot: true });
  try {
    const e = handle.engine;
    const fns = e.listFunctions();
    assert.equal(fns.ok, true);
    assert.equal(fns.data.length, 10);
    const bySlug = new Map(fns.data.map((f) => [f.slug, f]));

    assert.equal(bySlug.get("super-agent-pm")?.status, "published");
    for (const slug of PUBLISHED_ROLE_FUNCTIONS) assert.equal(bySlug.get(slug)?.status, "published", `${slug} must be published`);
    for (const [slug, status] of Object.entries(UNPUBLISHED_ROLE_FUNCTIONS)) assert.equal(bySlug.get(slug)?.status, status, `${slug} status`);

    assert.equal(fns.data.filter((f) => f.status === "published").length, 7);
    assert.equal(fns.data.filter((f) => f.status !== "published").length, 3);

    // Every role bot is mounted to its own function, and every function slug appears exactly once as a mount.
    const bots = e.listBots();
    const mountedSlugs = bots.data.flatMap((b) => b.mountedFunctions.map((m) => m.slug)).sort();
    assert.deepEqual(mountedSlugs, [
      "architecture-design", "code-implementation", "delivery-retro", "experience-design", "independent-review",
      "prd-writing", "release-canary", "security-audit", "super-agent-pm", "test-and-route",
    ]);

    // The flagship package must carry its real steps (parseable package published intact).
    const pm = e.getFunctionDetail("super-agent-pm");
    assert.equal(pm.ok, true);
    assert.equal(pm.data.status, "published");
    for (const slug of mountedSlugs) {
      const detail = e.getFunctionDetail(slug);
      assert.ok(detail.ok, slug);
      assert.equal(detail.data.steps.length, slug === "super-agent-pm" ? 4 : 3, slug);
      for (const step of detail.data.steps) assert.ok(step.acceptance && step.instruction && step.evidenceRequired, slug);
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("3. executors (4), deciders (8 -> dsh-default), budget (20), settings, no policies", () => {
  const dir = makeTempDir("cfg");
  const handle = applyForTest(stubCtx(), { dataDir: dir, factoryPresetOnBoot: true });
  try {
    const e = handle.engine;
    const ex = e.listExecutors();
    assert.equal(ex.ok, true);
    assert.equal(ex.data.length, 4);
    const byKind = new Map(ex.data.map((x) => [x.kind, x]));
    for (const kind of ["cli_codex", "cli_claude", "cli_kimi"]) assert.equal(byKind.get(kind)?.enabled, true, `${kind} enabled`);
    assert.equal(byKind.get("channel_webhook")?.enabled, false);

    const dc = e.listDeciders();
    assert.equal(dc.ok, true);
    assert.equal(dc.data.length, 8);
    assert.deepEqual(dc.data.map((d) => d.kind).sort(), [
      "assign", "distill", "extract", "function_candidate", "function_draft",
      "memory_consolidate", "review", "taste_distill",
    ]);
    for (const d of dc.data) {
      assert.equal(d.enabled, true);
      assert.equal(d.targetKind, "model");
      assert.equal(d.targetRef, "model:dsh-default");
    }

    const bg = e.listBudgets();
    assert.equal(bg.ok, true);
    assert.equal(bg.data.length, 1);
    assert.equal(bg.data[0].scope, "global");
    assert.equal(bg.data[0].limitUnits, 20);

    const marker = e.getSetting("factory_preset_v1");
    assert.equal(marker.ok, true);
    assert.equal(marker.data.version, 2);
    assert.equal(marker.data.bots, 10);
    assert.equal(marker.data.functionsPublished, 7);
    assert.equal(marker.data.functionsDraft, 3);
    assert.equal(marker.data.budgetUnits, 20);
    assert.equal(e.getSetting("default_bot").data.name, "超级肥鱼");
    assert.equal(e.getSetting("theme_mode").data.mode, "auto");
    assert.equal(e.getSetting("evolution_rate_limit").data.maxReadyPerScope, 3);

    // Never pre-seed allow policies: default-deny + owner implicit-allow is the design.
    const pol = e.listPolicies();
    assert.equal(pol.ok, true);
    assert.equal(pol.data.length, 0);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("4. event + audit record the factory seed under a non-human plugin actor", () => {
  const dir = makeTempDir("audit");
  const handle = applyForTest(stubCtx(), { dataDir: dir, factoryPresetOnBoot: true });
  try {
    const e = handle.engine;
    const audits = e.listAudits(50);
    assert.equal(audits.ok, true);
    const row = audits.data.find((a) => a.action === "factory.preset.applied");
    assert.ok(row, "factory.preset.applied audit row missing");
    assert.equal(row.actorKind, "plugin");
    assert.equal(row.actorId, "factory-preset");
    assert.equal(row.decision, "allow");
    assert.equal(row.recordedBy, "boot:factory-preset");
    assert.equal(row.delegationRef, "factory:preset-v1");
    assert.ok(row.onBehalfOf === null || row.onBehalfOf === undefined, "must not claim a human signer");
    assert.ok(!/^human:/.test(row.actorId));
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("5. idempotent: second call reports already_applied and changes nothing", () => {
  const dir = makeTempDir("idem");
  const handle = applyForTest(stubCtx(), { dataDir: dir, factoryPresetOnBoot: true });
  try {
    const e = handle.engine;
    const first = e.listBots().data.length;
    const again = e.applyFactoryPresetOnFirstRun();
    assert.equal(again.ok, true);
    assert.equal(again.data.applied, false);
    assert.equal(again.data.reason, "already_applied");
    assert.equal(e.listBots().data.length, first);
    assert.equal(e.listFunctions().data.length, 10);
    assert.equal(e.listDeciders().data.length, 8);
    const audits = e.listAudits(50).data.filter((a) => a.action === "factory.preset.applied");
    assert.equal(audits.length, 1);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("6. non-empty DB is never touched (existing bot keeps its data, nothing seeded)", () => {
  const dir = makeTempDir("nonempty");
  let handle = applyForTest(stubCtx(), { dataDir: dir });
  try {
    // Default applyForTest does not auto-seed; create a user BOT manually.
    assert.equal(handle.engine.listBots().data.length, 0);
    const made = handle.engine.createBot({ name: "我的旧 BOT", whenText: "随时", expectedText: "可用", avoidText: "不乱来" }, "owner");
    assert.equal(made.ok, true);
    handle.dispose();
    handle = null;

    // Reboot with factory seeding enabled: it must skip and leave the user's DB untouched.
    handle = applyForTest(stubCtx(), { dataDir: dir, factoryPresetOnBoot: true });
    const e = handle.engine;
    const bots = e.listBots().data;
    assert.equal(bots.length, 1);
    assert.equal(bots[0].name, "我的旧 BOT");
    assert.equal(e.listFunctions().data.length, 0);
    assert.equal(e.listDeciders().data.length, 0);
    assert.equal(e.listBudgets().data.length, 0);
    assert.equal(e.getSetting("factory_preset_v1").data, null);
    const direct = e.applyFactoryPresetOnFirstRun();
    assert.equal(direct.ok, true);
    assert.equal(direct.data.applied, false);
    assert.equal(direct.data.reason, "non_empty_db");
    assert.equal(e.listBots().data.length, 1);
    assert.equal(e.listFunctions().data.length, 0);
  } finally {
    try { handle?.dispose(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-v31-factory-preset] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
