#!/usr/bin/env node
/**
 * Phase M3 Comprehensive Verification & Mutation Test Suite (`scripts/verify-m3.mjs`).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hostBundle = await import(new URL("../lib/index.js", import.meta.url).href);
const { applyForTest, openSqlite, tokenize, ftsTerms, buildMatchPlan } = hostBundle;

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
  const dir = join(tmpdir(), `sf-m3-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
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

console.log(`[verify-m3] node=${process.version}`);

await test("1. Bigram tokenizer, underscore ftsTerms alignment, 4KiB limit & MAX_EXPR_DEPTH safety", () => {
  const toks = tokenize("记忆库的检索 chunk_fts");
  assert.deepEqual(toks, ["记忆", "忆库", "库的", "的检", "检索", "chunk_fts"]);
  assert.deepEqual(ftsTerms(toks), ["记忆", "忆库", "库的", "的检", "检索", "chunk", "fts"]);

  // Short query (<=3 tokens) uses AND; long query (>3) uses OR
  const shortPlan = buildMatchPlan("记忆库");
  assert.equal(shortPlan.ok, true);
  assert.equal(shortPlan.isShort, true);
  assert.ok(shortPlan.matchExpr.includes(" AND "));

  // 3,200-byte Chinese query (hundreds of unique bigrams) stays capped at <=48 SQL OR terms
  const longQuery = Array.from({ length: 400 }, (_, i) => `词${String.fromCharCode(0x4e00 + i)}`).join(" ");
  const longPlan = buildMatchPlan(longQuery);
  assert.equal(longPlan.ok, true);
  assert.ok(longPlan.matchExpr.split(" OR ").length <= 48);

  // Over 4 KiB -> fails loudly with QUERY_TOO_LONG
  const tooLong = buildMatchPlan("字".repeat(2000)); // 6000 UTF-8 bytes
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, "QUERY_TOO_LONG");
});

await test("2. AI privacy toggle (ai_visible=0), tombstone check, KB-10 isolation & long-query SQL safety", async () => {
  const dir = makeTempDir("privacy");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const mPub = handle.engine.writeMemory({
      scopeKind: "project",
      scopeId: "superfish",
      kind: "rule",
      title: "数据库架构铁律",
      body: "三库物理分离采用 WAL 模式与外键约束保障数据一致性",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    const mPriv = handle.engine.writeMemory({
      scopeKind: "project",
      scopeId: "superfish",
      kind: "fact",
      title: "个人私密财务备忘",
      body: "三库物理分离之外的个人日记与财务密码提示绝对不对AI公开",
      aiVisible: false,
      createdByKind: "human",
      createdById: "owner",
    });
    assert.equal(mPub.ok && mPriv.ok, true);

    // Human search sees BOTH
    const humanRes = handle.engine.searchFederated({ query: "三库物理分离", caller: "human", includeCorpus: false });
    assert.equal(humanRes.ok, true);
    assert.equal(humanRes.data.countsBySource.memory, 2);

    // AI search physically excludes private memory!
    const aiRes = handle.engine.searchFederated({ query: "三库物理分离", caller: "ai", includeCorpus: false });
    assert.equal(aiRes.ok, true);
    assert.equal(aiRes.data.countsBySource.memory, 1);
    assert.equal(aiRes.data.hits[0].id, mPub.data.entry.entryId);

    // Long 3KB Chinese query runs against live SQLite without MAX_EXPR_DEPTH crash
    const longQ = "三库物理分离 " + Array.from({ length: 300 }, (_, i) => `词${String.fromCharCode(0x4e10 + i)}`).join(" ");
    const longSearch = handle.engine.searchFederated({ query: longQ, caller: "human", includeCorpus: false });
    assert.equal(longSearch.ok, true);

    // Toggle visibility back and forth via HTTP
    const hidePub = await callApi(
      handle.panelHandler,
      "PATCH",
      `/superfish/api/memories/${mPub.data.entry.entryId}/visibility`,
      { aiVisible: false },
    );
    assert.equal(hidePub.statusCode, 200);
    assert.equal(hidePub.json.data.aiVisible, false);
    const aiResAfterHide = handle.engine.searchFederated({ query: "三库物理分离", caller: "ai", includeCorpus: false });
    assert.equal(aiResAfterHide.data.countsBySource.memory, 0);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("3. Vault AI batch ingestion to disk, wikilink + broken-link + 2-hop provenance & whole-batch rollback", async () => {
  const dir = makeTempDir("vault-batch");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const h = handle.panelHandler;
    const ing = await callApi(h, "POST", "/superfish/api/vault/ingest", {
      sourceKind: "feishu",
      sourceLabel: "飞书架构讨论导入",
      files: [
        {
          relPath: "feishu/arch-overview.md",
          content: "# 架构总览\n\n参考 [[feishu-detail]] 以及尚未创建的 [[未落盘计划]]。",
          aiVisible: true,
        },
        {
          relPath: "feishu/feishu-detail.md",
          content: "# 飞书细节\n\n这里是详细设计说明与指标。",
          aiVisible: true,
        },
      ],
    });
    assert.equal(ing.statusCode, 201);
    const batch = ing.json.data;
    assert.equal(batch.files.length, 2);
    assert.equal(existsSync(join(dir, "vault", "feishu", "arch-overview.md")), true);
    assert.equal(existsSync(join(dir, "vault", "feishu", "feishu-detail.md")), true);

    // Broken link caught cleanly
    const blRes = await callApi(h, "GET", "/superfish/api/vault/broken-links");
    assert.equal(blRes.statusCode, 200);
    assert.equal(blRes.json.data.length, 1);
    assert.equal(blRes.json.data[0].targetRaw, "未落盘计划");

    // Regression guard: 64-bit nanosecond mtime_ns (> MAX_SAFE_INTEGER) must NEVER crash list/detail!
    const memDb = openSqlite(join(dir, "memory.sqlite"));
    try {
      memDb.prepare("UPDATE vault_doc SET observed_mtime_ns = 1786785644073771800").run();
      memDb.prepare("UPDATE vault_version SET mtime_ns = 1786785644073771800").run();
    } finally {
      memDb.close();
    }

    // 2-hop provenance resolves arch-overview -> feishu-detail!
    const docsRes = await callApi(h, "GET", "/superfish/api/vault/docs");
    assert.equal(docsRes.statusCode, 200);
    const overviewDoc = docsRes.json.data.find((d) => d.relPath === "feishu/arch-overview.md");
    assert.ok(overviewDoc);
    const detailRes = await callApi(h, "GET", `/superfish/api/vault/docs/${overviewDoc.docId}`);
    assert.equal(detailRes.statusCode, 200);
    const provRes = await callApi(h, "GET", `/superfish/api/provenance/vault_doc/${overviewDoc.docId}`);
    assert.equal(provRes.statusCode, 200);
    assert.ok(provRes.json.data.hop1.some((e) => e.node.title === "飞书细节"));

    // Whole-batch rollback removes disk files & cleans DB rows!
    const rbRes = await callApi(h, "POST", `/superfish/api/vault/batches/${batch.batchId}/rollback`, {
      reason: "test_rollback",
    });
    assert.equal(rbRes.statusCode, 200);
    assert.equal(rbRes.json.data.status, "rolled_back");
    assert.equal(existsSync(join(dir, "vault", "feishu", "arch-overview.md")), false);
    const docsAfter = await callApi(h, "GET", "/superfish/api/vault/docs");
    assert.equal(docsAfter.json.data.length, 0);

    // Overwrite-then-rollback protection: batch B overwrites an existing doc from batch A + adds a new doc
    const origContent = "# 原始重要档案\n\n这段原始正文绝不能被后续批次的回滚误删。";
    const batchA = await callApi(h, "POST", "/superfish/api/vault/ingest", {
      sourceKind: "feishu",
      sourceLabel: "首批原始档案",
      files: [{ relPath: "feishu/keep-me.md", content: origContent, aiVisible: true }],
    });
    assert.equal(batchA.statusCode, 201);

    const batchB = await callApi(h, "POST", "/superfish/api/vault/ingest", {
      sourceKind: "feishu",
      sourceLabel: "二次覆盖批次",
      files: [
        { relPath: "feishu/keep-me.md", content: "# 覆盖后的临时版本\n\n稍后会被回滚。", aiVisible: true },
        { relPath: "feishu/new-only.md", content: "# 仅属于批次 B 的新文档", aiVisible: true },
      ],
    });
    assert.equal(batchB.statusCode, 201);
    const keepPath = join(dir, "vault", "feishu", "keep-me.md");
    const newOnlyPath = join(dir, "vault", "feishu", "new-only.md");
    assert.equal(existsSync(keepPath), true);
    assert.equal(existsSync(newOnlyPath), true);

    const rbB = await callApi(h, "POST", `/superfish/api/vault/batches/${batchB.json.data.batchId}/rollback`, {
      reason: "verify_overwrite_restore",
    });
    assert.equal(rbB.statusCode, 200);
    // Newly created file is deleted, while pre-existing file is RESTORED verbatim on disk & in DB!
    assert.equal(existsSync(newOnlyPath), false, "Newly created file in rolled-back batch must be removed");
    assert.equal(existsSync(keepPath), true, "Pre-existing overwritten file MUST NOT be deleted on rollback");
    assert.equal(readFileSync(keepPath, "utf8"), origContent);
    const docsAfterRbB = await callApi(h, "GET", "/superfish/api/vault/docs");
    assert.equal(docsAfterRbB.json.data.length, 1);
    assert.equal(docsAfterRbB.json.data[0].relPath, "feishu/keep-me.md");
    assert.equal(docsAfterRbB.json.data[0].currentVersion, 1);

    // Admission 2-hop provenance route (`GET /superfish/api/provenance/admission/:id`) must return 200 (never 404)
    const prop = handle.engine.proposeEvolutionItem({
      scopeId: "general",
      kind: "rule",
      title: "溯源测试规则条目",
      body: "用于验证进化提案的二跳溯源接口能够正常解析并返回完整节点信息。",
      proposedBy: "worker:verify-m3",
      autoPreflight: true,
    });
    assert.equal(prop.ok, true);
    const admProv = await callApi(h, "GET", `/superfish/api/provenance/admission/${prop.data.proposalId}`);
    assert.equal(admProv.statusCode, 200, "GET /provenance/admission/:id must return 200, not 404");
    assert.equal(admProv.json.ok, true);
    assert.equal(admProv.json.data.root.kind, "admission");
    assert.equal(admProv.json.data.root.id, prop.data.proposalId);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("4. KV-cache-safe InjectAssembler staticPrefix invariance & PushEngine 24h dedup + overlap warning", async () => {
  const dir = makeTempDir("inject-push");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const bot = handle.engine.createBot({
      name: "主脑测试BOT",
      whenText: "统筹协调",
      expectedText: "简洁直接",
      avoidText: "绝不虚构",
    }, "owner");
    const fn = handle.engine.createFunction({
      slug: "smoke-fn",
      name: "烟测职能",
      summary: "用于测试注入与熔断",
      status: "published",
    }, "owner");
    handle.engine.mountBotFunction(bot.data.botId, fn.data.functionId, "mount", "owner");
    handle.engine.writeMemory({
      scopeKind: "project",
      scopeId: "p1",
      kind: "lesson",
      title: "部署前必须备份",
      body: "每次切换 Junction 前必须先备份 cordis.patch.yml",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    handle.engine.writeMemory({
      scopeKind: "project",
      scopeId: "p1",
      kind: "fact",
      title: "私密条目",
      body: "部署前必须备份的私密笔记",
      aiVisible: false,
      createdByKind: "human",
      createdById: "owner",
    });

    const inj1 = handle.engine.assembleInjectContext({ botId: bot.data.botId, projectId: "p1", query: "部署 备份" });
    const inj2 = handle.engine.assembleInjectContext({ botId: bot.data.botId, projectId: "p1", query: "完全不相关的词" });
    assert.equal(inj1.ok && inj2.ok, true);
    // KV-cache prefix MUST be byte-for-byte identical across different turn queries!
    assert.equal(inj1.data.staticPrefix, inj2.data.staticPrefix);
    assert.equal(inj1.data.excludedPrivateCount, 1);
    assert.equal(inj1.data.injectedMemoryIds.length, 1);

    // Negative fail-closed guard (K0): omitting projectId MUST NOT leak any project-scoped memory!
    const injNoProject = handle.engine.assembleInjectContext({ botId: bot.data.botId, query: "部署 备份" });
    assert.equal(injNoProject.ok, true);
    assert.equal(injNoProject.data.staticPrefix, inj1.data.staticPrefix);
    assert.equal(injNoProject.data.injectedMemoryIds.length, 0);
    assert.equal(injNoProject.data.dynamicContext.includes("部署前必须备份"), false);
    assert.equal(injNoProject.data.excludedPrivateCount, 1);

    // Trigger circuit-break on function + active scope overlap -> PushEngine emits both, then 24h dedups!
    handle.engine.recordFunctionOutcome(fn.data.functionId, false, "e1", "sys");
    handle.engine.recordFunctionOutcome(fn.data.functionId, false, "e2", "sys");
    handle.engine.recordFunctionOutcome(fn.data.functionId, false, "e3", "sys");

    const s1 = handle.engine.upsertSession({ host: "dsh", sessionId: "ps1", botId: bot.data.botId });
    const s2 = handle.engine.upsertSession({ host: "dsh", sessionId: "ps2", botId: bot.data.botId });
    handle.engine.upsertPresence({ sessionUid: s1.data.sessionUid, writeScopes: ["i:/a/src"], status: "active" });
    handle.engine.upsertPresence({ sessionUid: s2.data.sessionUid, writeScopes: ["i:/a/src/ui"], status: "active" });

    const push1 = handle.engine.evaluatePushCandidates({ sessionUid: s1.data.sessionUid, query: "部署备份" });
    assert.equal(push1.ok, true);
    assert.ok(push1.data.some((c) => c.category === "write_scope_overlap"));
    assert.ok(push1.data.some((c) => c.category === "function_circuit_break"));

    // Second call within 24h is cleanly deduped!
    const push2 = handle.engine.evaluatePushCandidates({ sessionUid: s1.data.sessionUid, query: "部署备份" });
    assert.equal(push2.ok, true);
    assert.equal(push2.data.length, 0);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-m3] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
