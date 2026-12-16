#!/usr/bin/env node
/**
 * SuperFish v2.7 Graph & Memory Wiring — Anti-False-Green Verification (`scripts/verify-v27-graph-memory.mjs`)
 *
 * Scope: W3 (single-write `same_scope` edges, tag inheritance, provenance expansion),
 *        W4 (`mergeSourceIds` rejection ledger, `deprecate` retirement closure),
 *        W5 (decider-kind alignment, re-scannable consolidation keys, case passthrough).
 *
 * Imports ONLY the compiled `../lib/index.js` (identical to the real DSH runtime) and works in an
 * isolated `os.tmpdir()` sandbox with full `finally` cleanup — ZERO mutation of prod data or the
 * frozen repo.
 *
 * Every assertion is designed to be able to FAIL:
 *  - Negative cases (cross-scope / cross-kind / self-loop) assert that NO edge is created.
 *  - `--self-test` additionally proves the harness itself can report FAIL by running a deliberately
 *    false assertion and checking it is recorded as a failure.
 *
 * Usage: `node scripts/verify-v27-graph-memory.mjs [--self-test]`
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const { SqliteStorage, SuperfishEngine } = hostBundle;

const SELF_TEST = process.argv.includes("--self-test");
const results = [];

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  \u2713 ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({
      name,
      status: "FAIL",
      ms: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    });
    console.error(`  \u2717 ${name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-v27-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // Ignore transient Windows handle release
  }
}

function countEdges(st, where = "1=1", ...params) {
  return Number(
    st.memoryDb.prepare(`SELECT count(*) AS n FROM mem_links WHERE ${where}`).get(...params).n,
  );
}

function readSrc(relPath) {
  return readFileSync(join(PLUGIN_DIR, relPath), "utf8");
}

// ── W3.1: single-write `same_scope` edges ────────────────────────────────────────────────
await test("W3.1a. first memory in a scope creates no same_scope edge", async () => {
  const dir = makeTempDir("w31a");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    engine.writeMemory({
      botId: "bot_w31",
      kind: "lesson",
      title: "首条同域记忆不应自连",
      body: "当同域仅存在一条记忆时，不得产生任何 same_scope 连边。",
      createdByKind: "bot",
      createdById: "bot_w31",
    });
    assert.equal(countEdges(st, "rel = 'same_scope'"), 0, "single entry must not create same_scope edge");
  } finally {
    engine.close();
    safeRm(dir);
  }
});

await test("W3.1b. second memory in same (scope,kind) auto-creates one same_scope edge w/ inline marker", async () => {
  const dir = makeTempDir("w31b");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const a = engine.writeMemory({
      botId: "bot_w31",
      kind: "lesson",
      title: "同域记忆甲",
      body: "第一条同域同 kind 的记忆正文，用于验证单条写入自动建边。",
      createdByKind: "bot",
      createdById: "bot_w31",
    }).data.entry;
    const b = engine.writeMemory({
      botId: "bot_w31",
      kind: "lesson",
      title: "同域记忆乙",
      body: "第二条同域同 kind 的记忆正文，应与甲形成 same_scope 连边。",
      createdByKind: "bot",
      createdById: "bot_w31",
    }).data.entry;

    const rows = st.memoryDb
      .prepare("SELECT from_entry_id, to_entry_id, weight, created_by FROM mem_links WHERE rel = 'same_scope'")
      .all();
    assert.equal(rows.length, 1, `expected exactly 1 same_scope edge, got ${rows.length}`);
    const row = rows[0];
    assert.equal(String(row.from_entry_id), b.entryId, "edge must originate from the newer entry");
    assert.equal(String(row.to_entry_id), a.entryId, "edge must point at the earlier peer");
    assert.equal(Number(row.weight), 0.25, "inline same_scope weight must be 0.25 (batch caliber)");
    assert.equal(String(row.created_by), "batch:inline_same_scope", "inline edges must be attributable");
  } finally {
    engine.close();
    safeRm(dir);
  }
});

await test("W3.1c. NEGATIVE: cross-scope and cross-kind writes never create same_scope edges", async () => {
  const dir = makeTempDir("w31c");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const base = { kind: "lesson", createdByKind: "bot", createdById: "bot_w31" };
    engine.writeMemory({ ...base, scopeKind: "bot", scopeId: "bot_A", title: "A1", body: "同域基线记忆甲，用于跨域反例对照。" });
    // Different scopeId, same kind -> must NOT link
    engine.writeMemory({ ...base, scopeKind: "bot", scopeId: "bot_B", title: "B1", body: "另一个作用域的记忆正文，不得与 A 连边。" });
    // Same scopeId, different kind -> must NOT link
    engine.writeMemory({ ...base, kind: "rule", scopeKind: "bot", scopeId: "bot_A", title: "A2", body: "同域但不同 kind 的记忆正文，不得与甲连边。" });

    assert.equal(
      countEdges(st, "rel = 'same_scope'"),
      0,
      "cross-scope / cross-kind writes MUST NOT produce same_scope edges",
    );
  } finally {
    engine.close();
    safeRm(dir);
  }
});

await test("W3.1d. inline same_scope fan-out is bounded to 8 peers", async () => {
  const dir = makeTempDir("w31d");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    for (let i = 0; i < 12; i += 1) {
      engine.writeMemory({
        botId: "bot_fan",
        kind: "lesson",
        title: `扇出记忆 ${i}`,
        body: `第 ${i} 条同域记忆正文，用于验证单条建边的扇出上限为 8。`,
        createdByKind: "bot",
        createdById: "bot_fan",
      });
    }
    const lastId = st.memoryDb
      .prepare("SELECT entry_id FROM mem_entries ORDER BY rowid DESC LIMIT 1")
      .get().entry_id;
    const outDegree = countEdges(st, "rel = 'same_scope' AND from_entry_id = ?", String(lastId));
    assert.ok(outDegree <= 8, `newest entry out-degree must be <= 8, got ${outDegree}`);
    assert.ok(outDegree >= 1, "newest entry should link to at least one peer");
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── W3.2: tag inheritance on supersede ───────────────────────────────────────────────────
await test("W3.2. superseding without explicit tags inherits predecessor tags_json", async () => {
  const dir = makeTempDir("w32");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const old = engine.writeMemory({
      botId: "bot_tags",
      kind: "rule",
      title: "旧版标签记忆",
      body: "旧版正文，携带两个标签，用于验证取代时标签继承。",
      tags: ["漫剧", "分镜"],
      createdByKind: "bot",
      createdById: "bot_tags",
    }).data.entry;

    const next = engine.writeMemory({
      botId: "bot_tags",
      kind: "rule",
      title: "新版标签记忆",
      body: "新版正文，未显式提供标签，应继承旧条目的标签集合。",
      supersedesEntryId: old.entryId,
      createdByKind: "bot",
      createdById: "bot_tags",
    }).data.entry;

    const row = st.memoryDb.prepare("SELECT tags_json FROM mem_entries WHERE entry_id = ?").get(next.entryId);
    const tags = JSON.parse(String(row.tags_json));
    assert.deepEqual(tags.sort(), ["分镜", "漫剧"].sort(), `inherited tags mismatch: ${JSON.stringify(tags)}`);
  } finally {
    engine.close();
    safeRm(dir);
  }
});

await test("W3.2b. NEGATIVE: explicit tags win over inheritance", async () => {
  const dir = makeTempDir("w32b");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const old = engine.writeMemory({
      botId: "bot_tags2",
      kind: "rule",
      title: "旧标签甲",
      body: "旧正文，标签为甲组，用于验证显式标签优先。",
      tags: ["旧标签"],
      createdByKind: "bot",
      createdById: "bot_tags2",
    }).data.entry;
    const next = engine.writeMemory({
      botId: "bot_tags2",
      kind: "rule",
      title: "新标签乙",
      body: "新正文，显式给出乙组标签，不得被旧标签覆盖。",
      tags: ["新标签"],
      supersedesEntryId: old.entryId,
      createdByKind: "bot",
      createdById: "bot_tags2",
    }).data.entry;
    const row = st.memoryDb.prepare("SELECT tags_json FROM mem_entries WHERE entry_id = ?").get(next.entryId);
    assert.deepEqual(JSON.parse(String(row.tags_json)), ["新标签"], "explicit tags must not be replaced");
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── W3.3: provenance expansion through legacy `admission:` refs ──────────────────────────
await test("W3.3a. provenance edges expand one level through mem_admissions.source_refs_json", async () => {
  const dir = makeTempDir("w33a");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const sharedSeg = "corpus_segment:424242";
    // A human-approved admission that carries a canonical source ref.
    st.memoryDb
      .prepare(
        `INSERT INTO mem_admissions
           (proposal_id, scope_id, kind, title, body, content_hash, status, ready_state, gates_json,
            story_card_json, cold_start_flag, preflight_json, source_refs_json, proposed_by, proposed_at)
         VALUES (?, '通用经验', 'rule', '准入提案甲', '准入提案正文', ?, 'published', 'decided', '{}',
                 '{}', 0, '{}', ?, 'owner', ?)`,
      )
      .run("adm_v27_prov", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", JSON.stringify([sharedSeg]), new Date().toISOString());

    // Two memories that only reference the legacy `admission:` id.
    const mk = (title) => engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_prov",
      kind: "fact",
      title,
      body: `${title} 的正文，仅通过 admission 引用间接触达同一语料段。`,
      sourceRefs: ["admission:adm_v27_prov"],
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;
    mk("血缘记忆甲");
    mk("血缘记忆乙");

    const res = engine.buildMemoryLinksBatch({ scopeKind: "project", scopeId: "prj_prov" }, "owner");
    assert.equal(res.ok, true);
    const provEdges = countEdges(st, "rel = 'provenance'");
    assert.ok(
      provEdges >= 1,
      `admission refs must expand to real provenance edges, got ${provEdges} (byRel=${JSON.stringify(res.data.byRel)})`,
    );
  } finally {
    engine.close();
    safeRm(dir);
  }
});

await test("W3.3b. NEGATIVE: `fish:` legacy refs are counted but never linked", async () => {
  const dir = makeTempDir("w33b");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const mk = (title) => engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_fish",
      kind: "fact",
      title,
      body: `${title} 的正文，携带已退役 fish 系统的历史来源编码。`,
      sourceRefs: ["fish:EVAL-261026-12"],
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;
    mk("历史来源甲");
    mk("历史来源乙");

    const res = engine.buildMemoryLinksBatch({ scopeKind: "project", scopeId: "prj_fish" }, "owner");
    assert.equal(res.ok, true);
    assert.equal(countEdges(st, "rel = 'provenance'"), 0, "fish: refs must not create provenance edges");
    assert.ok(
      Number(res.data.legacyFishRefCount) >= 1,
      `legacyFishRefCount must surface the unreachable refs, got ${JSON.stringify(res.data)}`,
    );
  } finally {
    engine.close();
    safeRm(dir);
  }
});

await test("W3.3c. dual-brain memory nodes flag retired fish provenance in meta", async () => {
  const dir = makeTempDir("w33c");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    // The AI half of the graph anchors on FUNCTIONS and pulls in memories whose tokens match the
    // function's covers/name. A bare memory would never appear there, so create both and share an
    // ASCII token that the tokenizer definitely splits on.
    engine.createFunction(
      {
        slug: "tmp-v27-provenance-probe",
        name: "溯源探针职能",
        summary: "用于验证 AI 侧图谱节点标注历史来源不可追溯。",
        covers: ["v27probe"],
        doesNotCover: ["生产使用"],
        status: "published",
      },
      "owner",
    );
    engine.writeMemory({
      botId: "bot_fish_meta",
      kind: "fact",
      title: "v27probe 带历史来源的记忆",
      body: "该记忆携带 fish 历史来源编码，图谱节点应标注来源不可追溯。",
      sourceRefs: ["fish:CZHY-261120-17"],
      createdByKind: "bot",
      createdById: "bot_fish_meta",
    });
    const graph = engine.getDualBrainGraph({ aiDepth: "all", humanDepth: 1 });
    assert.equal(graph.ok, true);
    const flagged = graph.data.ai.nodes.filter(
      (n) => n.meta && n.meta.provenanceUnavailable === "legacy_fish_source",
    );
    assert.ok(
      graph.data.ai.nodes.some((n) => n.kind === "memory"),
      `expected at least one memory node in the AI half, got kinds=${JSON.stringify(graph.data.ai.nodes.map((n) => n.kind))}`,
    );
    assert.ok(flagged.length >= 1, "expected at least one node flagged provenanceUnavailable=legacy_fish_source");
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── W4.3: `deprecate` proposal actually retires the function ─────────────────────────────
await test("W4.3. publishing a deprecate proposal flips function status to deprecated", async () => {
  const dir = makeTempDir("w43");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const fn = engine.createFunction(
      {
        slug: "tmp-deprecate-target",
        name: "待废弃职能",
        summary: "用于验证 deprecate 提案发布后真实置为 deprecated。",
        covers: ["测试覆盖"],
        doesNotCover: ["生产使用"],
        status: "published",
      },
      "owner",
    ).data;

    const draft = engine.createFunctionRevisionDraft(
      fn.functionId,
      {
        body: "# 待废弃职能\n\n该职能已过时，建议废弃并由新职能替代。",
        whyChange: "相关能力已由新职能覆盖",
        predictionJson: { expectedImpact: "减少职能冗余", metrics: ["冗余数"] },
        proposalKind: "deprecate",
      },
      "owner",
    );
    assert.equal(draft.ok, true);
    const submitted = engine.submitFunctionRevisionProposal(draft.data.revisionId, "owner");
    assert.equal(submitted.ok, true);

    // R1 — deprecate is now an explicit, trusted publish intent (never inferred from editable
    // context_json.proposalKind).
    const published = st.publishFunctionRevision(draft.data.revisionId, "owner", null, {
      trustedProposalKind: "deprecate",
    });
    assert.equal(published.ok, true, `deprecate publish must succeed: ${published.code ?? ""} ${published.message ?? ""}`);
    const row = st.controlDb
      .prepare("SELECT status FROM sf_functions WHERE function_id = ?")
      .get(fn.functionId);
    assert.equal(String(row.status), "deprecated", `deprecate proposal must retire the function, got ${row.status}`);
  } finally {
    engine.close();
    safeRm(dir);
  }
});

await test("W4.3b. NEGATIVE: a normal `improve` proposal keeps status published", async () => {
  const dir = makeTempDir("w43b");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const fn = engine.createFunction(
      {
        slug: "tmp-improve-target",
        name: "待改进职能",
        summary: "用于验证 improve 提案不会误置 deprecated。",
        covers: ["测试覆盖"],
        doesNotCover: ["生产使用"],
        status: "published",
      },
      "owner",
    ).data;
    const draft = engine.createFunctionRevisionDraft(
      fn.functionId,
      {
        body: "# 待改进职能\n\n按观测结果补充两条执行步骤。",
        whyChange: "提升稳定性",
        predictionJson: { expectedImpact: "稳定性提升", metrics: ["返工率"] },
        proposalKind: "improve",
      },
      "owner",
    );
    engine.submitFunctionRevisionProposal(draft.data.revisionId, "owner");
    st.publishFunctionRevision(draft.data.revisionId, "owner");
    const row = st.controlDb.prepare("SELECT status FROM sf_functions WHERE function_id = ?").get(fn.functionId);
    assert.equal(String(row.status), "published", "improve proposal must NOT deprecate the function");
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── W4.1 / W5: static consistency locks against silent regressions ───────────────────────
await test("W4.1. analyzer records rejected merge proposals instead of silently dropping them", () => {
  const src = readSrc("src/app/analysis-runner.ts");
  assert.ok(
    src.includes("EMPTY_MERGE_SOURCES"),
    "analysis-runner must record an EMPTY_MERGE_SOURCES rejection instead of a bare continue",
  );
  assert.ok(
    src.includes("rejectedProposals"),
    "analysis-runner must forward rejected proposals to the batch progress",
  );
  const m4 = readSrc("src/storage/m4-decision-evolution-store.ts");
  assert.ok(
    m4.includes("rejectedProposals"),
    "m4 must persist the rejection ledger into summary_json.rejectedProposals",
  );
});

await test("W5.2. every analysis group's preferredModelKinds is a valid DECIDER_KINDS member", () => {
  const policySrc = readSrc("src/domain/executors-policy.ts");
  const kindBlock = /export const DECIDER_KINDS = \[([\s\S]*?)\] as const;/.exec(policySrc);
  assert.ok(kindBlock, "DECIDER_KINDS declaration not found");
  const validKinds = new Set(
    [...kindBlock[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]),
  );
  assert.ok(validKinds.size >= 8, `expected >=8 decider kinds, parsed ${validKinds.size}`);

  const runnerSrc = readSrc("src/app/analysis-runner.ts");
  const decls = [...runnerSrc.matchAll(/preferredModelKinds:\s*\[([^\]]*)\]/g)].map((m) => m[1]);
  assert.ok(decls.length >= 4, `expected >=4 analysis groups, parsed ${decls.length}`);
  for (const decl of decls) {
    const kinds = [...decl.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(kinds.length > 0, `empty preferredModelKinds declaration: ${decl}`);
    for (const kind of kinds) {
      assert.ok(
        validKinds.has(kind),
        `preferredModelKinds member "${kind}" is NOT in DECIDER_KINDS (${[...validKinds].join("/")})`,
      );
    }
  }
});

await test("W5.3. consolidation claim key includes content_hash so revised memories can be re-scanned", () => {
  const src = readSrc("src/storage/m4-decision-evolution-store.ts");
  assert.ok(
    src.includes("memItemKeyOf"),
    "m4 must derive the consolidation claim key from content_hash (memItemKeyOf helper missing)",
  );
  const fnBody = /const memItemKeyOf = \(row: Record<string, unknown>\): string => \{([\s\S]*?)\n        \};/.exec(src);
  assert.ok(fnBody, "memItemKeyOf body not found");
  assert.ok(
    fnBody[1].includes("content_hash"),
    "memItemKeyOf must incorporate content_hash, otherwise a memory is never re-scanned",
  );
});

await test("W5.4. function_draft prompt forwards registered cases", () => {
  const src = readSrc("src/app/ai-task-worker.ts");
  assert.ok(src.includes("caseIds"), "ai-task-worker must read payload.caseIds");
  assert.ok(src.includes("selectedCases"), "ai-task-worker must select cases for the draft prompt");
  assert.ok(
    src.includes("本次无历史案例参照"),
    "ai-task-worker must state explicitly when no cases exist instead of staying silent",
  );
});

// ── Optional self-test: prove the harness can actually report FAIL ──────────────────────
if (SELF_TEST) {
  console.log("\n[self-test] proving the harness can fail...");
  const before = results.length;
  await test("SELF-TEST MUTATION (expected to FAIL)", () => {
    assert.equal(1, 2, "deliberate falsehood");
  });
  const mutation = results[results.length - 1];
  assert.equal(mutation.status, "FAIL", "mutation assertion must be recorded as FAIL");
  assert.equal(results.length, before + 1, "mutation must append exactly one result");
  // Remove the deliberate failure so the final summary reflects real verdicts only.
  results.pop();
  console.log("[self-test] OK: harness detected the deliberate failure and it was excluded from the verdict.");
}

// ── Summary ────────────────────────────────────────────────────────────────────────────
const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n=== v2.7 Graph & Memory verification: ${results.length - failed.length}/${results.length} PASS ===`);
if (failed.length > 0) {
  for (const f of failed) console.error(`  FAILED: ${f.name}\n    ${f.error}`);
  process.exit(1);
}
console.log("EXIT 0: all v2.7 assertions passed");
