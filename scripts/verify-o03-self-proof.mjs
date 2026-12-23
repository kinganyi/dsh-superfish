#!/usr/bin/env node
/**
 * O-03 mutation self-proof (`scripts/verify-o03-self-proof.mjs`).
 *
 * Copies the built bundle into isolated `os.tmpdir()` sandboxes, runs the unmutated control
 * harness (must stay green), then re-introduces each O-03 defect at a single point and proves the
 * harness turns red with a concrete assertion:
 *   - BUG-R10: greedy bot-first quota → project/session starvation returns;
 *   - BUG-R9a: `joinFrontmatterPrefixWithBody` drops the inserted EOL → `---# Hello` corruption;
 *   - BUG-R9b: case-sensitive vault lookups return → mixed-case ingest duplicates / deletes original;
 *   - BUG-R9c: created-doc rollback hash guards removed → external disk edits get deleted.
 *
 * Run: `node scripts/verify-o03-self-proof.mjs`
 * No production DB / host / network is touched. All sandboxes live under `os.tmpdir()`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const SELF = fileURLToPath(import.meta.url);

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  } catch {
    // best-effort temp cleanup only
  }
}

function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-o03-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function runHarness(libPath) {
  const host = await import(pathToFileURL(libPath).href);
  const dir = makeTempDir("harness");
  const failures = [];
  let handle;
  const check = (name, fn) => {
    try {
      fn();
      console.log(`O03-HARNESS PASS ${name}`);
    } catch (err) {
      failures.push(name);
      console.error(`O03-HARNESS FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  try {
    handle = host.applyForTest(
      { webServer: { register: () => () => {} } },
      { dataDir: dir, aiWorkerEnabled: false },
    );
    const engine = handle.engine;
    const vaultRoot = join(dir, "vault");

    check("quota-project-session-floor", () => {
      const bot = engine.createBot({ name: "O03自证BOT" }, "owner");
      assert.equal(bot.ok, true, bot.message);
      const proj = engine.createProject({ name: "O03自证项目", type: "code" }, "owner");
      assert.equal(proj.ok, true, proj.message);
      const sess = engine.upsertSession({
        host: "dsh",
        sessionId: "o03-self-proof-session",
        botId: bot.data.botId,
        projectId: proj.data.projectId,
      });
      assert.equal(sess.ok, true, sess.message);
      for (let i = 0; i < 8; i += 1) {
        const w = engine.writeMemory({
          botId: bot.data.botId,
          kind: "lesson",
          title: `O03自证BOT记忆${i}`,
          body: `o03selfproof bot ${i}`,
          aiVisible: true,
          createdByKind: "bot",
          createdById: bot.data.botId,
        });
        assert.equal(w.ok, true, w.message);
      }
      const sw = engine.writeMemory({
        scopeKind: "session",
        scopeId: sess.data.sessionUid,
        botId: bot.data.botId,
        kind: "episode",
        title: "O03自证会话记忆",
        body: "o03selfproof session",
        aiVisible: true,
        createdByKind: "bot",
        createdById: bot.data.botId,
      });
      assert.equal(sw.ok, true, sw.message);
      for (let i = 0; i < 4; i += 1) {
        const w = engine.writeMemory({
          scopeKind: "project",
          scopeId: proj.data.projectId,
          kind: "lesson",
          title: `O03自证项目记忆${i}`,
          body: `o03selfproof project ${i}`,
          aiVisible: true,
          createdByKind: "human",
          createdById: "owner",
        });
        assert.equal(w.ok, true, w.message);
      }
      const r = engine.assembleInjectContext({
        botId: bot.data.botId,
        projectId: proj.data.projectId,
        sessionUid: sess.data.sessionUid,
        maxMemories: 5,
        recordAccess: false,
      });
      assert.equal(r.ok, true, r.message);
      assert.equal(r.data.injectedMemoryIds.length, 5, "total inject budget must be 5");
      const scopes = { bot: 0, session: 0, project: 0 };
      for (const id of r.data.injectedMemoryIds) {
        const d = engine.getMemoryDetail(id);
        assert.equal(d.ok, true, d.message);
        scopes[d.data.scopeKind] += 1;
      }
      assert.ok(scopes.project >= 1, `project starved: ${JSON.stringify(scopes)}`);
      assert.ok(scopes.session >= 1, `session starved: ${JSON.stringify(scopes)}`);
      assert.ok(scopes.bot >= 1, `bot starved: ${JSON.stringify(scopes)}`);
    });

    check("frontmatter-eof-boundary-lf-crlf", () => {
      const seeded = engine.ingestVaultBatch({
        sourceKind: "markdown",
        sourceLabel: "O03 self-proof frontmatter seed",
        files: [
          { relPath: "self/lf-eof.md", content: "---\ntitle: T\n---", aiVisible: true },
          { relPath: "self/crlf-eof.md", content: "---\r\ntitle: T\r\ntags: [旧标签]\r\n---", aiVisible: true },
        ],
        actorId: "owner",
      });
      assert.equal(seeded.ok, true, seeded.message);
      const lfDoc = engine.getVaultDocDetail(seeded.data.docIds[0]);
      assert.equal(lfDoc.ok, true, lfDoc.message);
      const lfEdit = engine.updateVaultDocContent(
        lfDoc.data.docId,
        { baseSha256: lfDoc.data.contentSha256, content: "# Hello\n", mode: "body" },
        "owner",
      );
      assert.equal(lfEdit.ok, true, lfEdit.message);
      const lfText = readFileSync(join(vaultRoot, "self", "lf-eof.md"), "utf8");
      assert.equal(lfText, "---\ntitle: T\n---\n# Hello\n", `frontmatter boundary broken: ${JSON.stringify(lfText)}`);

      const crlfDoc = engine.getVaultDocDetail(seeded.data.docIds[1]);
      assert.equal(crlfDoc.ok, true, crlfDoc.message);
      const crlfEdit = engine.updateVaultDocContent(
        crlfDoc.data.docId,
        { baseSha256: crlfDoc.data.contentSha256, content: "# Hello\nline2\n", mode: "body" },
        "owner",
      );
      assert.equal(crlfEdit.ok, true, crlfEdit.message);
      const crlfText = readFileSync(join(vaultRoot, "self", "crlf-eof.md"), "utf8");
      assert.equal(
        crlfText,
        "---\r\ntitle: T\r\ntags: [旧标签]\r\n---\r\n# Hello\r\nline2\r\n",
        `CRLF frontmatter boundary broken: ${JSON.stringify(crlfText)}`,
      );
    });

    check("ingest-mixed-case-single-identity-rollback", () => {
      const seed = engine.createVaultDoc({
        relPath: "self/MixedCase.md",
        content: "# Original\n\nuser-owned bytes\n",
        actorId: "owner",
      });
      assert.equal(seed.ok, true, seed.message);
      const ing = engine.ingestVaultBatch({
        sourceKind: "markdown",
        sourceLabel: "O03 self-proof case variant",
        files: [{ relPath: "self/mixedcase.md", content: "# Ingested\n\nbatch bytes\n", aiVisible: true }],
        actorId: "owner",
      });
      assert.equal(ing.ok, true, ing.message);
      assert.equal(ing.data.docIds.length, 0, "case variant created a duplicate doc instead of overwriting");
      const rb = engine.rollbackImportBatch(ing.data.batchId, "self proof", "owner");
      assert.equal(rb.ok, true, rb.message);
      const abs = join(vaultRoot, "self", "MixedCase.md");
      assert.equal(existsSync(abs), true, "rollback deleted/lost MixedCase.md");
      assert.equal(readFileSync(abs, "utf8"), "# Original\n\nuser-owned bytes\n", "rollback lost original bytes");
    });

    check("rollback-keeps-externally-edited-file", () => {
      const ing = engine.ingestVaultBatch({
        sourceKind: "markdown",
        sourceLabel: "O03 self-proof external edit",
        files: [{ relPath: "self/ext-edited.md", content: "# Batch\n\nbatch bytes\n", aiVisible: true }],
        actorId: "owner",
      });
      assert.equal(ing.ok, true, ing.message);
      const abs = join(vaultRoot, "self", "ext-edited.md");
      writeFileSync(abs, "# User Edited\n\noutside DB\n", "utf8");
      const rb = engine.rollbackImportBatch(ing.data.batchId, "self proof external edit", "owner");
      assert.equal(rb.ok, true, rb.message);
      assert.equal(existsSync(abs), true, "rollback deleted an externally edited file");
      assert.equal(readFileSync(abs, "utf8"), "# User Edited\n\noutside DB\n", "external edit bytes lost");
    });
  } finally {
    try {
      if (handle && typeof handle.disposeAsync === "function") await handle.disposeAsync();
      else if (handle && typeof handle.dispose === "function") handle.dispose();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
  if (failures.length > 0) {
    console.error(`O03-HARNESS FAILED: ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log("O03-HARNESS PASS all O-03 checks");
  process.exit(0);
}

function applyMutation(text, mutation) {
  let next = text;
  if (typeof mutation.transform === "function") {
    next = mutation.transform(next);
  } else {
    assert.ok(next.includes(mutation.from), `${mutation.label}: anchor missing`);
    next = next.replace(mutation.from, mutation.to);
  }
  assert.notEqual(next, text, `${mutation.label}: mutation changed nothing`);
  return next;
}

async function main() {
  const base = makeTempDir("self-proof-base");
  try {
    const baseLib = join(base, "lib");
    cpSync(join(PLUGIN_DIR, "lib"), baseLib, { recursive: true });
    cpSync(join(PLUGIN_DIR, "package.json"), join(base, "package.json"));

    const runCopy = (dir) => spawnSync(process.execPath, [SELF, "--harness", join(dir, "lib", "index.js")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, O03_SELF_PROOF_CHILD: "1" },
      timeout: 240_000,
    });

    const control = runCopy(base);
    console.log(control.stdout.trim());
    if (control.status !== 0) {
      console.error(control.stderr);
      throw new Error(`O-03 control copy must stay green (exit ${String(control.status)})`);
    }
    assert.ok(control.stdout.includes("O03-HARNESS PASS all O-03 checks"), "control harness must report full pass");

    const quotaAnchor = "function allocateInjectQuota(maxMem, activeScopes, availability) {";
    const mutations = [
      {
        label: "m1-quota-greedy-bot-starvation",
        expectFail: "quota-project-session-floor",
        transform(text) {
          assert.ok(text.includes(quotaAnchor), "quota helper anchor missing");
          return text.replace(
            quotaAnchor,
            `${quotaAnchor}\n\treturn { bot: Math.min(maxMem, availability.bot), session: 0, project: 0 };`,
          );
        },
      },
      {
        label: "m2-frontmatter-no-separator",
        expectFail: "frontmatter-eof-boundary-lf-crlf",
        from: [
          "function joinFrontmatterPrefixWithBody(prefix, lfBody) {",
          "\tif (prefix.length === 0) return lfBody;",
          "\tif (lfBody.length === 0) return prefix;",
          "\tif (prefix.endsWith(\"\\n\")) return prefix + lfBody;",
          "\treturn prefix + (prefix.includes(\"\\r\\n\") ? \"\\r\\n\" : \"\\n\") + lfBody;",
          "}",
        ].join("\n"),
        to: "function joinFrontmatterPrefixWithBody(prefix, lfBody) {\n\treturn prefix + lfBody;\n}",
      },
      {
        label: "m3-ingest-case-sensitive-lookups",
        expectFail: "ingest-mixed-case-single-identity-rollback",
        transform(text) {
          const canon = "const existing = this.memoryDb.prepare(\"SELECT rel_path FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1\").get(rootFp, item.cleanRel);";
          assert.ok(text.includes(canon), "canonicalization query anchor missing");
          let out = text.replace(canon, "const existing = null;");
          const snapAnchor = "SELECT doc_id, current_version, title, ai_visible, observed_sha256, observed_size";
          const snapStart = out.indexOf(snapAnchor);
          assert.ok(snapStart >= 0, "snapshot query anchor missing");
          const lowerAt = out.indexOf("lower(rel_path) = lower(?)", snapStart);
          assert.ok(lowerAt > snapStart && lowerAt - snapStart < 260, "snapshot lower() anchor missing");
          out = `${out.slice(0, lowerAt)}rel_path = ?${out.slice(lowerAt + "lower(rel_path) = lower(?)".length)}`;
          const txQuery = "SELECT doc_id, current_version FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1";
          assert.ok(out.includes(txQuery), "transaction lower() query anchor missing");
          out = out.replace(txQuery, txQuery.replace("lower(rel_path) = lower(?)", "rel_path = ?"));
          return out;
        },
      },
      {
        label: "m4-rollback-created-doc-no-hash-guard",
        expectFail: "rollback-keeps-externally-edited-file",
        transform(text) {
          const first = "if (diskHash !== null && diskHash !== batchSha) continue;";
          const second = "if (curBuf !== null && sha256Hex(curBuf) !== batchSha256) continue;";
          assert.ok(text.includes(first), "created-doc disk hash anchor missing");
          assert.ok(text.includes(second), "pre-unlink disk hash anchor missing");
          return text.replace(first, "if (false && diskHash !== null && diskHash !== batchSha) continue;").replace(second, "");
        },
      },
    ];

    const caught = [];
    for (const mutation of mutations) {
      const dir = join(base, mutation.label);
      cpSync(baseLib, join(dir, "lib"), { recursive: true });
      cpSync(join(PLUGIN_DIR, "package.json"), join(dir, "package.json"));
      const bundlePath = join(dir, "lib", "index.js");
      const original = readFileSync(bundlePath, "utf8");
      const mutated = applyMutation(original, mutation);
      writeFileSync(bundlePath, mutated, "utf8");
      const res = runCopy(dir);
      const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
      assert.notEqual(res.status, 0, `${mutation.label}: mutated copy must fail`);
      assert.match(out, new RegExp(`O03-HARNESS FAIL ${mutation.expectFail}`), `${mutation.label}: expected ${mutation.expectFail} to fail; got:\n${out}`);
      caught.push({ label: mutation.label, expectedFail: mutation.expectFail });
      console.log(`  👍 mutation caught: ${mutation.label} -> ${mutation.expectFail}`);
    }
    console.log(`\n[verify-o03-self-proof] control PASS + ${caught.length}/${mutations.length} single-point mutations turned red`);
  } finally {
    safeRm(base);
  }
}

if (process.argv.includes("--harness")) {
  const idx = process.argv.indexOf("--harness");
  const target = process.argv[idx + 1];
  if (!target) {
    console.error("--harness requires a lib/index.js path");
    process.exit(2);
  }
  await runHarness(target);
} else {
  await main();
}
