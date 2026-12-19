#!/usr/bin/env node
/**
 * SuperFish v3.1 Vault Editor & Owner Trash Verification Suite (`scripts/verify-v31-vault-edit.mjs`).
 *
 * Strictly isolated in `os.tmpdir()` (temporary dataDir + temporary vaultRoot + temporary SQLite DBs;
 * zero writes to production data dirs). Covers:
 *  1. Static UX contracts: 「共享记忆」→「AI 记忆库」, MemoryVaultPage Ctrl+K title removal,
 *     dual-brain background curve layer (inert, aria-hidden, slice + CSS edge fade), editor/trash UI.
 *  2. Memory migration v7 → v8 upgrade (vault_trash / vault_trash_versions, ledger, user_version).
 *  3. Owner create: real UTF-8 LF .md file, raw contentSha256, duplicates (case-insensitive 409),
 *     traversal / reserved / Windows-illegal / non-.md / control-char / symlink-junction escape rejects.
 *  4. Edit source/body: BOM + CRLF + frontmatter prefix preserved byte-for-byte, title/tags/FTS/
 *     links/backlinks rebuilt, version history + captured_by, sf_vault_doc_meta invalidation,
 *     four-slot event + audit, strict UTF-8/mixed-EOL rejection, stale-base 409 (no disk write),
 *     external disk change 409 + read-time external sync as a new `external` version.
 *  5. Trash flow: move real file to <vaultRoot>/.superfish/trash/<id>/<rel>, all versions copied,
 *     active rows removed, links rebuilt; restore keeps docId / aiVisible / history (no new version);
 *     occupied path 409 (no overwrite); corruption 409; purge requires confirm:true, deletes only the
 *     controlled trash directory, removes rows + writes tombstone; DB-failure compensation for edit,
 *     trash, restore and purge never loses or overwrites user bytes.
 *  6. Owner-only 403 on every read/write trash & editor endpoint; legacy missing confirm-delete
 *     presence='missing' guard; ingest path hardening + observed-hash overwrite protection + rollback
 *     does not swallow later manual edits.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const { applyForTest, openSqlite, SqliteStorage } = hostBundle;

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
  const dir = join(tmpdir(), `sf-v31-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 });
  } catch {
    // ignore temp cleanup failures
  }
}
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const utf8 = (s) => Buffer.from(s, "utf8");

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
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  return { statusCode, json, raw };
}
const OWNER_PEER = { principal: { kind: "owner", id: "owner" } };
const WORKER_PEER = { principal: { kind: "worker", id: "worker:test" } };
function apiCall(handle, method, path, body, peer) {
  return callApi(handle.panelHandler, method, `/superfish/api${path}`, body, peer);
}

function listSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

console.log(`[verify-v31-vault-edit] node=${process.version} platform=${process.platform}`);

// ── T1. Static UX contracts ──────────────────────────────────────────────────
await test("T1. Static UX contracts: AI 记忆库 rename, Ctrl+K title removal, graph background layer, editor/trash client wiring", () => {
  const srcRoot = join(PLUGIN_DIR, "src", "client");
  const files = listSourceFiles(srcRoot);
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    assert.equal(text.includes("共享记忆"), false, `stale user-visible「共享记忆」in ${relative(PLUGIN_DIR, f)}`);
  }
  const page = readFileSync(join(srcRoot, "pages", "MemoryVaultPage.tsx"), "utf8");
  assert.match(page, /\[\s*"memories"\s*,\s*"AI 记忆库"\s*,/, "memories tab label must use the canonical spaced AI 记忆库");
  assert.ok(page.includes("AI 记忆库"), "loading/toast sentence should read AI 记忆库");
  assert.ok(page.includes("新建 AI 记忆"), "new-memory modal title must be renamed");
  assert.ok(page.includes('aria-label="AI 记忆库"'), "memories section aria-label must read AI 记忆库");
  assert.ok(page.includes("个人知识库与 AI 记忆库"), "subtitle must use the canonical spaced AI 记忆库");
  assert.equal(/⌘K|Ctrl\+K/.test(page), false, "MemoryVaultPage must not promise any Ctrl+K shortcut");
  assert.match(page, /onClick=\{onOpenSearch\}[\s\S]{0,160}全局搜索/,
    "search button click handler and the canonical 全局搜索 label must stay wired");
  assert.ok(page.includes("新建文档") && page.includes("回收站") && page.includes("VaultTrashPanel"), "vault create + trash view wired");
  assert.ok(page.includes("/vault/docs") && page.includes("baseSha256"), "editor/trash APIs wired in page");

  const reader = readFileSync(join(srcRoot, "pages", "memory", "DocumentReader.tsx"), "utf8");
  // Owner feedback: only ONE editor entry — edit the real Markdown source itself.
  // 「编辑正文」 and its body-only client mode are retired; the PUT API still accepts source/body.
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    assert.equal(text.includes("编辑正文"), false, `retired「编辑正文」entry in ${relative(PLUGIN_DIR, f)}`);
  }
  assert.equal(/edit-body/.test(reader), false, "DocumentReader must not keep the edit-body mode or its dead code");
  assert.equal(/splitFrontmatterLf|draftForMode/.test(reader), false, "body-only editor helpers must be removed");
  assert.ok(reader.includes('type ViewMode = "read" | "source" | "edit-source"'), "ViewMode is read | source | edit-source");
  assert.equal((reader.match(/beginEdit\("/g) ?? []).length, 1, "exactly one edit entry calls beginEdit");
  assert.ok(reader.includes('beginEdit("edit-source")'), "the single edit button enters edit-source (whole raw Markdown)");
  assert.equal((reader.match(/aria-label="编辑原文"/g) ?? []).length, 1, "exactly one edit button labelled 编辑原文");
  assert.equal((reader.match(/aria-pressed=\{mode === "edit-source"\}/g) ?? []).length, 1, "only one toggle for the edit mode");
  assert.ok(reader.includes('void leaveEdit("source")'), "clicking the edit button again returns to the read-only source view");
  assert.ok(reader.includes('mode: "source"'), "PUT /vault/docs/:id/content must send mode: source");
  assert.equal(/mode:\s*"body"/.test(reader), false, "client must never send mode: body");
  assert.ok(reader.includes("/vault/docs/${encodeURIComponent(target.docId)}/content"), "PUT target remains /vault/docs/:id/content");
  assert.ok(
    reader.includes('doc.presence === "present" && doc.diskChanged !== true && typeof doc.sourceContent === "string"'),
    "canEdit requires a present, non-diverged, readable raw source",
  );
  assert.ok(
    reader.includes("doc.diskChanged === prev.diskChanged") && reader.includes("doc.sourceContent === prev.sourceContent"),
    "clean reader adopts a later readable detail even when contentSha256 is unchanged",
  );
  assert.ok(
    /const editDisabled = !canEdit \|\| status === "saving" \|\| status === "conflict"/.test(reader),
    "edit button is disabled only while unreadable/saving/conflicted",
  );
  assert.ok(reader.includes("readOnly={!canEdit}"), "textarea must be read-only whenever the file is not editable");
  for (const needle of [
    "baseSha256",
    "VAULT_CONFLICT",
    "文件已被外部修改",
    "自动保存已暂停",
    "复制当前文本",
    "AUTOSAVE_DEBOUNCE_MS",
    "beforeunload",
    "pagehide",
    "保存中…",
    "已保存",
    "保存失败",
    "编辑原文",
    "移入回收站",
  ]) {
    assert.ok(reader.includes(needle), `DocumentReader must contain: ${needle}`);
  }
  assert.ok(
    reader.includes("onClick={() => void reloadFromServer()}") && reader.includes("onClick={() => void copyDraft()}"),
    "conflict recovery must keep explicit reload and copy actions",
  );
  assert.equal(reader.includes("重新加载（丢弃当前修改）"), false,
    "conflict reload button must not keep the old parenthetical label");
  const trashPanel = readFileSync(join(srcRoot, "pages", "memory", "VaultTrashPanel.tsx"), "utf8");
  for (const needle of ["/restore", "/purge", "confirm: true", "永久删除", "确认永久删除", "恢复"]) {
    assert.ok(trashPanel.includes(needle), `VaultTrashPanel must contain: ${needle}`);
  }

  const pane = readFileSync(join(srcRoot, "pages", "memory", "graph", "BrainGraphPane.tsx"), "utf8");
  assert.ok(pane.includes('className="atlas-tidal"'), "background layer div missing");
  assert.ok(pane.includes('aria-hidden="true"'), "background layer must be aria-hidden");
  assert.ok(pane.includes('preserveAspectRatio="xMidYMid slice"'), "background layer must use slice");
  assert.equal(pane.includes("{backdrop}"), false, "interactive SVG must not render backdrop inside gRef");
  const tidalIdx = pane.indexOf('className="atlas-tidal"');
  const fieldIdx = pane.indexOf("<TidalField");
  const interactiveIdx = pane.indexOf('role="group"');
  assert.ok(tidalIdx > 0 && fieldIdx > tidalIdx && interactiveIdx > fieldIdx, "TidalField must sit in the inert layer BEFORE the interactive SVG");
  assert.equal((pane.match(/<TidalField/g) ?? []).length, 1, "exactly one TidalField render");
  const gIdx = pane.indexOf("ref={attachGraphGroup}");
  assert.ok(gIdx > interactiveIdx, "foreground graph group remains in the interactive SVG");
  const style = readFileSync(join(srcRoot, "pages", "memory", "graph", "graphStyle.ts"), "utf8");
  assert.ok(style.includes(".atlas-tidal"), "atlas-tidal CSS missing");
  assert.ok(style.includes("pointer-events:none"), "inert background must disable pointer events");
  assert.ok(style.includes("mask-image:linear-gradient(90deg"), "horizontal CSS fade mask missing");
  assert.ok(style.includes("-webkit-mask-image:linear-gradient(90deg"), "webkit fade mask missing");
  assert.ok(style.includes("z-index:1") && style.includes(".atlas-sonar > svg"), "foreground SVG z-index kept");
  const tidal = readFileSync(join(srcRoot, "pages", "memory", "graph", "TidalField.tsx"), "utf8");
  assert.ok(tidal.includes('pointerEvents="none"') && tidal.includes('aria-hidden="true"'), "TidalField stays inert/aria-hidden");

  const builtClient = readFileSync(join(PLUGIN_DIR, "lib", "client.js"), "utf8");
  assert.equal(builtClient.includes("共享记忆"), false, "built lib/client.js must not contain stale「共享记忆」");
  assert.ok(builtClient.includes("AI 记忆库"), "built client must contain AI 记忆库");
  assert.equal(builtClient.includes("编辑正文"), false, "built lib/client.js must not contain retired「编辑正文」");
  assert.ok(builtClient.includes("编辑原文"), "built client must contain the single「编辑原文」entry");
  assert.ok(builtClient.includes("atlas-tidal"), "built client must contain the inert tidal layer");
  assert.equal(builtClient.includes("全局搜索（⌘K"), false, "built client must not promise Ctrl+K on the vault search button");
});

// ── T2. Memory migration v7 → v8 ─────────────────────────────────────────────
await test("T2. Memory migration v7 → v8: vault_trash / vault_trash_versions created on upgrade without touching old migrations", () => {
  const dir = makeTempDir("mig");
  let st = null;
  try {
    st = SqliteStorage.open({ dataDir: dir });
    let health = st.getMigrationHealth();
    assert.equal(health.memory.ok, true, `fresh memory health failed: ${JSON.stringify(health.memory)}`);
    assert.equal(health.memory.version, 9, `fresh memory version must be v9 (0008 vault trash + 0009 mem_access retention), got ${health.memory.version}`);
    const tables = st.memoryDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('vault_trash','vault_trash_versions')")
      .all()
      .map((r) => String(r.name))
      .sort();
    assert.deepEqual(tables, ["vault_trash", "vault_trash_versions"]);
    const migRow = st.memoryDb.prepare("SELECT name FROM mem_migrations WHERE version = 8").get();
    assert.equal(String(migRow?.name ?? ""), "0008_v31_vault_trash.sql");
    const oldNames = st.memoryDb
      .prepare("SELECT name FROM mem_migrations WHERE version <= 7 ORDER BY version")
      .all()
      .map((r) => String(r.name));
    assert.deepEqual(oldNames, [
      "0001_v21_memory.sql",
      "0002_v23_memory_hardening.sql",
      "0003_v24_memory_sharing.sql",
      "0004_v25_memory_provenance_vault_loc.sql",
      "0005_v25_cognitive_graph.sql",
      "0006_v26_perf_indexes.sql",
      "0007_v29_admission_note_and_ai_delegation.sql",
    ]);
    st.close();
    st = null;

    // Simulate a v7 database: remove the 0008 tables + ledger row and reset user_version.
    const mem = openSqlite(join(dir, "memory.sqlite"));
    try {
      mem.exec("PRAGMA foreign_keys = OFF;");
      mem.exec("DROP TABLE vault_trash_versions;");
      mem.exec("DROP TABLE vault_trash;");
      mem.exec("DELETE FROM mem_migrations WHERE version = 8;");
      mem.exec("PRAGMA user_version = 7;");
      mem.exec("PRAGMA foreign_keys = ON;");
      assert.equal(Number(mem.prepare("PRAGMA user_version").get().user_version), 7);
    } finally {
      mem.close();
    }

    st = SqliteStorage.open({ dataDir: dir });
    health = st.getMigrationHealth();
    assert.equal(health.memory.ok, true, `upgraded memory health failed: ${JSON.stringify(health.memory)}`);
    assert.equal(health.memory.version, 9, `upgraded memory version must be v9 (0008 replayed + 0009 already applied), got ${health.memory.version}`);
    const userVer = Number(st.memoryDb.prepare("PRAGMA user_version").get().user_version);
    assert.equal(userVer, 9);
    assert.equal(st.memoryDb.prepare("SELECT count(*) AS n FROM mem_migrations WHERE version = 8").get().n, 1);
    assert.equal(st.memoryDb.prepare("SELECT count(*) AS n FROM mem_migrations WHERE version = 9").get().n, 1);
    const cols = st.memoryDb.prepare("PRAGMA table_info(vault_trash)").all().map((c) => String(c.name));
    for (const col of [
      "trash_id",
      "doc_id",
      "root_fingerprint",
      "original_rel_path",
      "trash_rel_path",
      "title",
      "prior_ai_visible",
      "original_version",
      "source_sha256",
      "size_bytes",
      "deleted_by",
      "deleted_at",
      "reason",
      "doc_meta_json",
    ]) {
      assert.ok(cols.includes(col), `vault_trash missing column ${col}`);
    }
    const vcols = st.memoryDb.prepare("PRAGMA table_info(vault_trash_versions)").all().map((c) => String(c.name));
    for (const col of ["trash_id", "version_id", "doc_id", "version", "body", "source_sha256", "body_sha256", "size_bytes", "frontmatter_json", "captured_at", "captured_by"]) {
      assert.ok(vcols.includes(col), `vault_trash_versions missing column ${col}`);
    }
  } finally {
    try {
      st?.close();
    } catch {
      // ignore
    }
    safeRm(dir);
  }
});

// ── T3. Create + path safety + symlink escape + owner gate ──────────────────
await test("T3. Create real .md file, duplicate 409, unsafe path rejects, symlink/junction escape blocked, non-owner 403", async () => {
  const dir = makeTempDir("create");
  const outsideDir = makeTempDir("create-outside");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const vaultDir = join(dir, "vault");
    const created = await apiCall(handle, "POST", "/vault/docs", {
      relPath: "notes/alpha.md",
      content: "---\r\ntitle: 阿尔法\r\ntags: [创建标签]\r\n---\r\n# 阿尔法\r\n\r\n初始正文\r\n",
      aiVisible: false,
    }, OWNER_PEER);
    assert.equal(created.statusCode, 201, `create failed: ${created.raw}`);
    const doc = created.json.data;
    const abs = join(vaultDir, "notes", "alpha.md");
    assert.equal(existsSync(abs), true, "real Markdown file must exist");
    const onDisk = readFileSync(abs, "utf8");
    assert.equal(onDisk, "---\ntitle: 阿尔法\ntags: [创建标签]\n---\n# 阿尔法\n\n初始正文\n", "new files are UTF-8 no BOM + LF");
    assert.equal(Buffer.from(readFileSync(abs)).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, "new file must have no BOM");
    assert.equal(doc.contentSha256, sha256(readFileSync(abs)), "detail.contentSha256 must equal raw disk hash");
    assert.equal(doc.observedSha256, doc.contentSha256);
    assert.equal(doc.aiVisible, false);
    assert.equal(doc.title, "阿尔法");
    assert.equal(doc.currentVersion, 1);
    assert.equal(doc.hasBom, false);
    assert.equal(doc.eol, "lf");
    assert.equal(doc.sourceContent, onDisk);
    assert.ok(doc.tags.includes("创建标签"));
    const mem = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      assert.equal(mem.prepare("SELECT captured_by FROM vault_version WHERE doc_id = ? AND version = 1").get(doc.docId)?.captured_by, "owner");
      assert.equal(Number(mem.prepare("SELECT ai_visible FROM vault_doc WHERE doc_id = ?").get(doc.docId)?.ai_visible), 0);
    } finally {
      mem.close();
    }

    // duplicate exact + case-insensitive
    const dup1 = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/alpha.md", content: "dup" }, OWNER_PEER);
    assert.equal(dup1.statusCode, 409);
    assert.equal(dup1.json.error.code, "VAULT_DOC_EXISTS");
    const dup2 = await apiCall(handle, "POST", "/vault/docs", { relPath: "NOTES/ALPHA.MD", content: "dup" }, OWNER_PEER);
    assert.equal(dup2.statusCode, 409, `case-insensitive duplicate must be 409: ${dup2.raw}`);
    assert.equal(readFileSync(abs, "utf8"), onDisk, "duplicate create must not overwrite");

    // unsafe relative paths
    const badPaths = [
      "../escape.md",
      "/abs/escape.md",
      "C:\\abs\\escape.md",
      "\\\\server\\share\\escape.md",
      "notes/../../escape.md",
      "notes/./dot.md",
      "notes/evil.exe",
      "notes/noext",
      "notes/CON.md",
      "notes/aux.md",
      "notes/COM1.md",
      "notes/bad<name>.md",
      "notes/bad|name.md",
      "notes/bad?name.md",
      "notes/bad*name.md",
      "notes/bad:name.md",
      "notes/bad\"name.md",
      "notes/.superfish/x.md",
      "notes/.git/config.md",
      "notes/.tmp/x.md",
      "notes/trailing-dot.md.",
      "notes/trailing-space.md ",
      "notes/ctrl\u0001name.md",
      "",
    ];
    for (const relPath of badPaths) {
      const res = await apiCall(handle, "POST", "/vault/docs", { relPath, content: "# bad\n" }, OWNER_PEER);
      assert.ok(res.statusCode >= 400 && res.statusCode < 500, `unsafe path must be rejected: ${JSON.stringify(relPath)} -> ${res.statusCode}`);
      assert.equal(res.json?.ok, false);
    }
    assert.equal(existsSync(join(dir, "escape.md")), false);
    assert.equal(existsSync(join(vaultDir, "escape.md")), false);
    assert.equal(existsSync(join(vaultDir, "notes", "evil.exe")), false);

    // symlink / junction escape: vault/escape → outsideDir; creating escape/new.md must fail and write nothing outside
    let junctionMade = false;
    try {
      symlinkSync(outsideDir, join(vaultDir, "escape"), "junction");
      junctionMade = true;
    } catch {
      try {
        symlinkSync(outsideDir, join(vaultDir, "escape"), "dir");
        junctionMade = true;
      } catch {
        junctionMade = false;
      }
    }
    if (junctionMade) {
      const esc = await apiCall(handle, "POST", "/vault/docs", { relPath: "escape/new.md", content: "# escaped\n" }, OWNER_PEER);
      assert.ok(esc.statusCode >= 400 && esc.statusCode < 500, `symlink escape create must fail: ${esc.raw}`);
      assert.equal(existsSync(join(outsideDir, "new.md")), false, "no file may be written outside vaultRoot");
      const ingestEsc = await apiCall(handle, "POST", "/vault/ingest", {
        sourceKind: "markdown",
        sourceLabel: "junction escape",
        files: [{ relPath: "escape/ingested.md", content: "# nope\n" }],
      }, OWNER_PEER);
      assert.ok(ingestEsc.statusCode >= 400, "ingest must also reject junction escape");
      assert.equal(existsSync(join(outsideDir, "ingested.md")), false);
    }

    // non-owner denied on every editor/trash endpoint
    const docId = doc.docId;
    const denied = [
      ["POST", "/vault/docs", { relPath: "worker/x.md", content: "x" }],
      ["PUT", `/vault/docs/${docId}/content`, { baseSha256: doc.contentSha256, content: "hack", mode: "source" }],
      ["POST", `/vault/docs/${docId}/trash`, {}],
      ["GET", "/vault/trash", undefined],
      ["POST", "/vault/trash/vtr_fake/restore", {}],
      ["POST", "/vault/trash/vtr_fake/purge", { confirm: true }],
    ];
    for (const [method, path, body] of denied) {
      const res = await apiCall(handle, method, path, body, WORKER_PEER);
      assert.equal(res.statusCode, 403, `worker must be denied ${method} ${path}: ${res.raw}`);
      assert.equal(res.json.error.code, "OWNER_REQUIRED");
    }
    assert.equal(readFileSync(abs, "utf8"), onDisk, "denied write attempts must not alter disk");
  } finally {
    handle.dispose();
    safeRm(dir);
    safeRm(outsideDir);
  }
});

// ── T4. Edit source/body: bytes, versions, FTS/tags/links, audit/meta ───────
await test("T4. Edit body/source preserves BOM+CRLF+frontmatter bytes; rebuilds versions, FTS, tags, links/backlinks; audit 4-slot; invalidates analysis meta", async () => {
  const dir = makeTempDir("edit");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const rawPrefix = "\uFEFF---\r\ntitle: 原始标题\r\ntags: [旧标签]\r\n---\r\n";
    const rawBody = "# 原始标题\r\n\r\n原始正文 [[beta]] [[missing-one]]\r\n";
    const ing = await apiCall(handle, "POST", "/vault/ingest", {
      sourceKind: "markdown",
      sourceLabel: "BOM CRLF legacy",
      files: [
        { relPath: "notes/legacy.md", content: rawPrefix + rawBody, aiVisible: true },
        { relPath: "notes/beta.md", content: "# Beta\n\n目标文档。\n", aiVisible: true },
      ],
    }, OWNER_PEER);
    assert.equal(ing.statusCode, 201, `ingest failed: ${ing.raw}`);
    const legacyAbs = join(dir, "vault", "notes", "legacy.md");
    const legacyBuf0 = readFileSync(legacyAbs);
    assert.equal(legacyBuf0[0], 0xef, "seeded legacy file must keep BOM");
    let detailRes = await apiCall(handle, "GET", `/vault/docs/${ing.json.data.docIds[0]}`, undefined, OWNER_PEER);
    assert.equal(detailRes.statusCode, 200);
    let doc = detailRes.json.data;
    assert.equal(doc.eol, "crlf");
    assert.equal(doc.hasBom, true);
    assert.equal(doc.contentSha256, sha256(legacyBuf0));
    assert.equal(doc.sourceContent, (rawPrefix + rawBody).replace(/^\uFEFF/, ""), "sourceContent is BOM-stripped with CRLF preserved");
    assert.equal(doc.outgoingLinks.length, 2);
    assert.equal(doc.outgoingLinks.find((l) => l.targetRaw === "beta")?.resolution, "resolved");
    assert.equal(doc.outgoingLinks.find((l) => l.targetRaw === "missing-one")?.resolution, "missing");
    const betaDocId = ing.json.data.docIds[1];
    let beta = (await apiCall(handle, "GET", `/vault/docs/${betaDocId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(beta.backlinks.length, 1, "backlink from legacy must be present");

    // Seed analysis meta (control DB) — a real edit must invalidate it.
    const ctl = openSqlite(join(dir, "control.sqlite"));
    try {
      ctl.prepare("INSERT OR REPLACE INTO sf_vault_doc_meta (doc_id, category, summary, analyzed_batch_id, updated_at) VALUES (?, '旧分类', '旧摘要', 'anb_old', ?)").run(doc.docId, new Date().toISOString());
    } finally {
      ctl.close();
    }
    // ── body edit: new body only, frontmatter prefix bytes must be identical
    const newBodyLf = "# 正文新标题\n\n全新正文 [[beta]] 与 #新标签\n\n[[missing-two]]\n";
    const bodyEdit = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: doc.contentSha256,
      content: newBodyLf,
      mode: "body",
    }, OWNER_PEER);
    assert.equal(bodyEdit.statusCode, 200, `body edit failed: ${bodyEdit.raw}`);
    doc = bodyEdit.json.data;
    assert.equal(doc.currentVersion, 2);
    assert.equal(doc.title, "原始标题", "body edit must NOT rewrite frontmatter title");
    assert.equal(doc.hasBom, true);
    assert.equal(doc.eol, "crlf");
    const bufV2 = readFileSync(legacyAbs);
    assert.ok(bufV2.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "BOM preserved after body edit");
    const prefixBytes = utf8(rawPrefix);
    assert.ok(bufV2.subarray(0, prefixBytes.length).equals(prefixBytes), "frontmatter prefix (incl. BOM/CRLF) must be byte-identical");
    const v2Text = bufV2.subarray(3).toString("utf8");
    assert.equal(v2Text, rawPrefix.slice(1) + newBodyLf.replace(/\n/g, "\r\n"), "body edit re-encodes LF textarea input as CRLF");
    assert.equal(/[^\r]\n/.test(v2Text), false, "no bare LF may leak into a CRLF document");
    assert.equal(doc.contentSha256, sha256(bufV2));
    assert.ok(doc.tags.includes("旧标签") && doc.tags.includes("新标签"), `tags must merge frontmatter + inline: ${JSON.stringify(doc.tags)}`);
    assert.equal(doc.outgoingLinks.length, 2);
    assert.equal(doc.outgoingLinks.some((l) => l.targetRaw === "missing-one"), false, "old-version links must not linger");
    assert.equal(doc.outgoingLinks.find((l) => l.targetRaw === "missing-two")?.resolution, "missing");
    assert.equal(doc.outgoingLinks.find((l) => l.targetRaw === "beta")?.resolution, "resolved");

    // FTS rebuilt: new text found, removed old text no longer hits this doc
    const ftsNew = handle.engine.searchFederated({ query: "全新正文", caller: "human", includeCorpus: false, limit: 10 });
    assert.equal(ftsNew.ok, true);
    assert.ok(ftsNew.data.hits.some((h) => h.source === "vault" && h.id === doc.docId), "new body text must be searchable via FTS");
    const ftsOld = handle.engine.searchFederated({ query: "原始正文", caller: "human", includeCorpus: false, limit: 10 });
    assert.equal(ftsOld.ok, true);
    assert.equal(ftsOld.data.hits.some((h) => h.source === "vault" && h.id === doc.docId), false, "old body tokens must be removed from FTS");

    // Version row / captured_by / hashes / frontmatter_json
    let mem = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const v2 = mem.prepare("SELECT * FROM vault_version WHERE doc_id = ? AND version = 2").get(doc.docId);
      assert.ok(v2, "version 2 row missing");
      assert.equal(v2.captured_by, "owner");
      assert.equal(v2.source_sha256, sha256(bufV2));
      assert.equal(String(v2.body_sha256).length, 64);
      assert.ok(String(v2.body).includes("全新正文"));
      assert.ok(String(v2.frontmatter_json).includes("原始标题"));
      assert.equal(mem.prepare("SELECT count(*) AS n FROM vault_version WHERE doc_id = ?").get(doc.docId).n, 2);
    } finally {
      mem.close();
    }
    const ctl2 = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      assert.equal(ctl2.prepare("SELECT count(*) AS n FROM sf_vault_doc_meta WHERE doc_id = ?").get(doc.docId).n, 0, "sf_vault_doc_meta must be invalidated by edit");
      const audit = ctl2.prepare("SELECT * FROM sf_audit WHERE action = 'vault.doc.edit' AND target_id = ? ORDER BY ts DESC LIMIT 1").get(doc.docId);
      assert.ok(audit, "vault.doc.edit audit missing");
      assert.equal(audit.actor_kind, "human");
      assert.equal(audit.actor_id, "owner");
      assert.equal(audit.on_behalf_of, "human:owner");
      assert.equal(audit.recorded_by, "panel:http");
      assert.equal(audit.delegation_ref, "human_gate:owner_panel");
      assert.equal(audit.decision, "allow");
      const evt = ctl2.prepare("SELECT * FROM sf_events WHERE type = 'vault.doc_edited' ORDER BY seq DESC LIMIT 1").get();
      assert.ok(evt, "vault.doc_edited event missing");
    } finally {
      ctl2.close();
    }
    // ── source edit: frontmatter itself changes, title/tags/links rebuild, old backlink removed
    const sourceLf = "---\ntitle: 源标题\ntags: [源标签]\n---\n# 源标题\n\n源编辑正文（无 beta 链接） #仅正文标签\n";
    const srcEdit = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: doc.contentSha256,
      content: sourceLf,
      mode: "source",
    }, OWNER_PEER);
    assert.equal(srcEdit.statusCode, 200, `source edit failed: ${srcEdit.raw}`);
    doc = srcEdit.json.data;
    assert.equal(doc.currentVersion, 3);
    assert.equal(doc.title, "源标题");
    assert.ok(doc.tags.includes("源标签") && doc.tags.includes("仅正文标签"));
    assert.equal(doc.tags.includes("旧标签"), false, "old frontmatter tags removed");
    assert.equal(doc.outgoingLinks.length, 0);
    assert.equal(doc.hasBom, true, "source edit still restores original BOM");
    assert.equal(readFileSync(legacyAbs, "utf8"), "\uFEFF" + sourceLf.replace(/\n/g, "\r\n"), "source edit re-encodes with CRLF+BOM");
    assert.equal(doc.contentSha256, sha256(readFileSync(legacyAbs)));
    beta = (await apiCall(handle, "GET", `/vault/docs/${betaDocId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(beta.backlinks.length, 0, "backlinks limited to current versions after source edit");
    const broken = (await apiCall(handle, "GET", "/vault/broken-links", undefined, OWNER_PEER)).json.data;
    assert.equal(broken.some((b) => b.docId === doc.docId), false, "old missing links removed with global rebuild");

    // unchanged edit is a no-op (no new version)
    const noop = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: doc.contentSha256,
      content: sourceLf,
      mode: "source",
    }, OWNER_PEER);
    assert.equal(noop.statusCode, 200);
    assert.equal(noop.json.data.currentVersion, 3, "identical content must not create a new version");

    // strict UTF-8 / missing fields / invalid base
    const badText = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: doc.contentSha256,
      content: "bad \uD800 surrogate",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(badText.statusCode, 422);
    assert.equal(badText.json.error.code, "INVALID_UTF8");
    const badBase = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: "not-a-hash",
      content: "x",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(badBase.statusCode, 400);
    assert.equal(badBase.json.error.code, "INVALID_BASE_SHA256");
    const badMode = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: doc.contentSha256,
      content: "x",
      mode: "weird",
    }, OWNER_PEER);
    assert.equal(badMode.statusCode, 400);

    // mixed-EOL file is rejected with 422 (after DB observed is aligned to the mixed bytes)
    const mixedDoc = (await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/mixed.md", content: "# Mixed\n\nplaceholder\n" }, OWNER_PEER)).json.data;
    const mixedAbs = join(dir, "vault", "notes", "mixed.md");
    writeFileSync(mixedAbs, utf8("# Mixed\r\nline1\nline2\r\n"));
    const mixedBuf = readFileSync(mixedAbs);
    mem = openSqlite(join(dir, "memory.sqlite"));
    try {
      mem.prepare("UPDATE vault_doc SET observed_sha256 = ?, observed_size = ? WHERE doc_id = ?").run(sha256(mixedBuf), mixedBuf.length, mixedDoc.docId);
    } finally {
      mem.close();
    }
    const mixedEdit = await apiCall(handle, "PUT", `/vault/docs/${mixedDoc.docId}/content`, {
      baseSha256: sha256(mixedBuf),
      content: "# Mixed\n\nnew\n",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(mixedEdit.statusCode, 422, `mixed EOL must be 422: ${mixedEdit.raw}`);
    assert.equal(mixedEdit.json.error.code, "VAULT_MIXED_EOL");
    assert.equal(readFileSync(mixedAbs, "utf8"), "# Mixed\r\nline1\nline2\r\n", "mixed EOL file untouched");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T5. Optimistic-lock conflicts & external disk edits ─────────────────────
await test("T5. Stale base 409 VAULT_CONFLICT (no disk write); external edit 409 never overwritten; read-time sync creates an external version; subsequent edit succeeds", async () => {
  const dir = makeTempDir("conflict");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const created = await apiCall(handle, "POST", "/vault/docs", {
      relPath: "notes/locked.md",
      content: "# Locked\n\nversion one\n",
    }, OWNER_PEER);
    assert.equal(created.statusCode, 201);
    let doc = created.json.data;
    const abs = join(dir, "vault", "notes", "locked.md");

    const e1 = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: doc.contentSha256,
      content: "# Locked\n\nversion two\n",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(e1.statusCode, 200);
    doc = e1.json.data;
    assert.equal(doc.currentVersion, 2);

    // stale base → 409 with actualSha256/currentVersion, disk + DB untouched
    const mem = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    const beforeBytes = readFileSync(abs);
    let beforeVersions = 0;
    try {
      beforeVersions = Number(mem.prepare("SELECT count(*) AS n FROM vault_version WHERE doc_id = ?").get(doc.docId).n);
    } finally {
      mem.close();
    }
    const stale = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: created.json.data.contentSha256,
      content: "# STALE\n",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json.error.code, "VAULT_CONFLICT");
    assert.equal(stale.json.data.actualSha256, sha256(beforeBytes));
    assert.equal(stale.json.data.currentVersion, 2);
    assert.ok(readFileSync(abs).equals(beforeBytes), "409 must not write disk");
    let memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      assert.equal(Number(memRo.prepare("SELECT count(*) AS n FROM vault_version WHERE doc_id = ?").get(doc.docId).n), beforeVersions);
    } finally {
      memRo.close();
    }

    // external edit via "Obsidian": disk changes behind the DB's back
    const external = "# Locked\n\nwritten by obsidian\n";
    writeFileSync(abs, utf8(external));
    const extSha = sha256(readFileSync(abs));
    const conflict = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: doc.contentSha256,
      content: "# Locked\n\neditor overwrite attempt\n",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json.error.code, "VAULT_CONFLICT");
    assert.equal(conflict.json.data.actualSha256, extSha);
    assert.equal(conflict.json.data.currentVersion, 2);
    assert.equal(readFileSync(abs, "utf8"), external, "external edit must never be overwritten");

    // GET detail detects disk drift, records an `external` version, reports the disk hash
    const afterGet = await apiCall(handle, "GET", `/vault/docs/${doc.docId}`, undefined, OWNER_PEER);
    assert.equal(afterGet.statusCode, 200);
    const synced = afterGet.json.data;
    assert.equal(synced.contentSha256, extSha);
    assert.equal(synced.observedSha256, extSha);
    assert.equal(synced.diskChanged, false);
    assert.equal(synced.currentVersion, 3);
    assert.ok(synced.sourceContent.includes("written by obsidian"));
    memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const extVer = memRo.prepare("SELECT * FROM vault_version WHERE doc_id = ? AND version = 3").get(doc.docId);
      assert.equal(extVer?.captured_by, "external");
      assert.equal(extVer?.source_sha256, extSha);
    } finally {
      memRo.close();
    }
    // second GET is stable (no duplicate external version)
    const again = await apiCall(handle, "GET", `/vault/docs/${doc.docId}`, undefined, OWNER_PEER);
    assert.equal(again.json.data.currentVersion, 3);
    // reload base = synced hash allows editing to proceed
    const proceed = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
      baseSha256: synced.contentSha256,
      content: "# Locked\n\nmerged by owner\n",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(proceed.statusCode, 200, `post-sync edit failed: ${proceed.raw}`);
    assert.equal(proceed.json.data.currentVersion, 4);
    assert.equal(readFileSync(abs, "utf8"), "# Locked\n\nmerged by owner\n");

    // edit DB-failure compensation: disk restored byte-exact, DB version stays, external later writes never clobbered
    const beforeFail = readFileSync(abs);
    const verBeforeFail = proceed.json.data.currentVersion;
    const memRw = openSqlite(join(dir, "memory.sqlite"));
    try {
      memRw.exec(`CREATE TRIGGER trg_fail_vault_edit BEFORE INSERT ON vault_version WHEN NEW.version > 4
        BEGIN SELECT RAISE(ABORT, 'SIMULATED_EDIT_DB_FAILURE'); END;`);
    } finally {
      memRw.close();
    }
    try {
      const failEdit = await apiCall(handle, "PUT", `/vault/docs/${doc.docId}/content`, {
        baseSha256: proceed.json.data.contentSha256,
        content: "# Locked\n\nshould be compensated\n",
        mode: "source",
      }, OWNER_PEER);
      assert.notEqual(failEdit.statusCode, 200, "DB failure must fail the edit");
      assert.ok(readFileSync(abs).equals(beforeFail), "edit failure compensation must restore the old bytes");
      const afterFailDoc = (await apiCall(handle, "GET", `/vault/docs/${doc.docId}`, undefined, OWNER_PEER)).json.data;
      assert.equal(afterFailDoc.currentVersion, verBeforeFail);
      assert.equal(afterFailDoc.contentSha256, sha256(beforeFail));
    } finally {
      const memRw2 = openSqlite(join(dir, "memory.sqlite"));
      try {
        memRw2.exec("DROP TRIGGER IF EXISTS trg_fail_vault_edit;");
      } finally {
        memRw2.close();
      }
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T6. Trash list / restore / occupied / corrupt / purge / compensation ─────
await test("T6. Trash moves real file + all versions; restore keeps docId/history/aiVisible; occupied/corrupt 409; purge confirm+dir+tombstone; DB failures compensate", async () => {
  const dir = makeTempDir("trash");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const vaultDir = join(dir, "vault");
    // restoreme: aiVisible=false, 2 versions, linked from linker
    const c1 = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/restoreme.md", content: "# RestoreMe\n\nv1\n", aiVisible: false }, OWNER_PEER);
    assert.equal(c1.statusCode, 201);
    let rdoc = c1.json.data;
    const e1 = await apiCall(handle, "PUT", `/vault/docs/${rdoc.docId}/content`, {
      baseSha256: rdoc.contentSha256,
      content: "# RestoreMe\n\nv2 restored body [[other]]\n",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(e1.statusCode, 200);
    rdoc = e1.json.data;
    const rAbs = join(vaultDir, "notes", "restoreme.md");
    const rBytes = readFileSync(rAbs);
    const c2 = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/other.md", content: "# Other\n\nother body\n" }, OWNER_PEER);
    assert.equal(c2.statusCode, 201);
    const c3 = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/linker.md", content: "# Linker\n\nsee [[restoreme]]\n" }, OWNER_PEER);
    assert.equal(c3.statusCode, 201);
    const otherId = c2.json.data.docId;
    const linkerId = c3.json.data.docId;
    let other = (await apiCall(handle, "GET", `/vault/docs/${otherId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(other.backlinks.length, 1, "other has a backlink from restoreme");

    // Trash rejects stale base without moving the file
    const staleTrash = await apiCall(handle, "POST", `/vault/docs/${rdoc.docId}/trash`, { baseSha256: "0".repeat(64) }, OWNER_PEER);
    assert.equal(staleTrash.statusCode, 409);
    assert.equal(staleTrash.json.error.code, "VAULT_CONFLICT");
    assert.equal(existsSync(rAbs), true, "stale trash must not move file");

    // Trash restoreme
    const tr = await apiCall(handle, "POST", `/vault/docs/${rdoc.docId}/trash`, { baseSha256: rdoc.contentSha256, reason: "test_trash" }, OWNER_PEER);
    assert.equal(tr.statusCode, 200, `trash failed: ${tr.raw}`);
    const trash = tr.json.data;
    assert.equal(trash.docId, rdoc.docId);
    assert.equal(trash.originalRelPath, "notes/restoreme.md");
    assert.equal(trash.priorAiVisible, false);
    assert.equal(trash.versionCount, 2);
    assert.equal(trash.sourceSha256, sha256(rBytes));
    assert.equal(trash.deletedBy, "owner");
    assert.equal(trash.reason, "test_trash");
    assert.equal(existsSync(rAbs), false, "original file must be moved out");
    const trashAbs = join(vaultDir, ...trash.trashRelPath.split("/"));
    assert.equal(trash.trashRelPath, `.superfish/trash/${trash.trashId}/notes/restoreme.md`);
    assert.equal(existsSync(trashAbs), true, "real file must exist under .superfish/trash/<id>/<rel>");
    assert.ok(readFileSync(trashAbs).equals(rBytes), "trashed file bytes identical");

    // active rows removed, FTS/tags/links cleaned, global links rebuilt
    const gotGone = await apiCall(handle, "GET", `/vault/docs/${rdoc.docId}`, undefined, OWNER_PEER);
    assert.equal(gotGone.statusCode, 404);
    const activeDocs = (await apiCall(handle, "GET", "/vault/docs?limit=1000", undefined, OWNER_PEER)).json.data;
    assert.equal(activeDocs.some((d) => d.docId === rdoc.docId), false);
    const search = handle.engine.searchFederated({ query: "v2 restored body", caller: "human", includeCorpus: false, limit: 10 });
    assert.equal(search.data.hits.some((h) => h.source === "vault" && h.id === rdoc.docId), false, "trashed doc must leave FTS");
    other = (await apiCall(handle, "GET", `/vault/docs/${otherId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(other.backlinks.length, 0, "trashed doc must not leave a ghost backlink on its link target");
    let linker = (await apiCall(handle, "GET", `/vault/docs/${linkerId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(linker.outgoingLinks[0].resolution, "missing", "links to trashed doc flip to missing");
    let broken = (await apiCall(handle, "GET", "/vault/broken-links", undefined, OWNER_PEER)).json.data;
    assert.ok(broken.some((b) => b.docId === linkerId && b.targetRaw === "restoreme"));
    let memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      assert.equal(memRo.prepare("SELECT count(*) AS n FROM vault_version WHERE doc_id = ?").get(rdoc.docId).n, 0);
      assert.equal(memRo.prepare("SELECT count(*) AS n FROM vault_tag WHERE doc_id = ?").get(rdoc.docId).n, 0);
      const tv = memRo.prepare("SELECT count(*) AS n FROM vault_trash_versions WHERE trash_id = ?").get(trash.trashId).n;
      assert.equal(Number(tv), 2, "all historical versions copied to trash");
      const trow = memRo.prepare("SELECT * FROM vault_trash WHERE trash_id = ?").get(trash.trashId);
      assert.equal(trow.doc_id, rdoc.docId);
      assert.equal(trow.root_fingerprint, rdoc.rootFingerprint);
      assert.equal(trow.source_sha256, sha256(rBytes));
      assert.equal(Number(trow.prior_ai_visible), 0);
    } finally {
      memRo.close();
    }
    // audit + event four slots for trash
    const ctlRo = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const audit = ctlRo.prepare("SELECT * FROM sf_audit WHERE action = 'vault.doc.trash' AND target_id = ? ORDER BY ts DESC LIMIT 1").get(rdoc.docId);
      assert.ok(audit, "vault.doc.trash audit missing");
      assert.equal(audit.on_behalf_of, "human:owner");
      assert.equal(audit.recorded_by, "panel:http");
      assert.equal(audit.delegation_ref, "human_gate:owner_panel");
      assert.ok(ctlRo.prepare("SELECT 1 AS x FROM sf_events WHERE type = 'vault.doc_trashed' ORDER BY seq DESC LIMIT 1").get());
    } finally {
      ctlRo.close();
    }

    // list
    const list = await apiCall(handle, "GET", "/vault/trash", undefined, OWNER_PEER);
    assert.equal(list.statusCode, 200);
    assert.equal(list.json.data.length, 1);
    assert.equal(list.json.data[0].trashId, trash.trashId);

    // occupied by a new active doc at the same original path
    const recreated = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/restoreme.md", content: "# Recreated\n\nnew doc at same path\n" }, OWNER_PEER);
    assert.equal(recreated.statusCode, 201, `recreate at freed path failed: ${recreated.raw}`);
    const newId = recreated.json.data.docId;
    const occupiedDoc = await apiCall(handle, "POST", `/vault/trash/${trash.trashId}/restore`, {}, OWNER_PEER);
    assert.equal(occupiedDoc.statusCode, 409);
    assert.equal(occupiedDoc.json.error.code, "VAULT_TRASH_OCCUPIED");
    assert.equal(existsSync(trashAbs), true, "trash file must remain on occupied restore failure");
    assert.equal(readFileSync(rAbs, "utf8"), "# Recreated\n\nnew doc at same path\n", "occupied restore must never overwrite");

    // occupied by an unindexed file (after removing the new doc via its own trash flow)
    const trNew = await apiCall(handle, "POST", `/vault/docs/${newId}/trash`, {}, OWNER_PEER);
    assert.equal(trNew.statusCode, 200);
    const newTrashId = trNew.json.data.trashId;
    writeFileSync(rAbs, utf8("# External occupant\n"));
    const occupiedFile = await apiCall(handle, "POST", `/vault/trash/${trash.trashId}/restore`, {}, OWNER_PEER);
    assert.equal(occupiedFile.statusCode, 409);
    assert.equal(occupiedFile.json.error.code, "VAULT_TRASH_OCCUPIED");
    assert.equal(readFileSync(rAbs, "utf8"), "# External occupant\n");
    rmSync(rAbs, { force: true });

    // corrupt trash file → 409 VAULT_TRASH_FILE_CORRUPT (no partial restore)
    writeFileSync(trashAbs, utf8("# tampered\n"));
    const corrupt = await apiCall(handle, "POST", `/vault/trash/${trash.trashId}/restore`, {}, OWNER_PEER);
    assert.equal(corrupt.statusCode, 409);
    assert.equal(corrupt.json.error.code, "VAULT_TRASH_FILE_CORRUPT");
    assert.equal(existsSync(rAbs), false, "corrupt trash must not be moved into vault");
    writeFileSync(trashAbs, rBytes);

    // restore succeeds: bytes, docId, aiVisible=false, history (2 versions, no new version), links/FTS
    const restored = await apiCall(handle, "POST", `/vault/trash/${trash.trashId}/restore`, {}, OWNER_PEER);
    assert.equal(restored.statusCode, 200, `restore failed: ${restored.raw}`);
    const rd = restored.json.data;
    assert.equal(rd.docId, rdoc.docId);
    assert.equal(rd.aiVisible, false);
    assert.equal(rd.currentVersion, 2);
    assert.equal(rd.contentSha256, sha256(rBytes));
    assert.ok(readFileSync(rAbs).equals(rBytes), "restored bytes identical");
    assert.equal(existsSync(trashAbs), false);
    memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      assert.equal(memRo.prepare("SELECT count(*) AS n FROM vault_version WHERE doc_id = ?").get(rdoc.docId).n, 2, "restore must NOT create a new version");
      assert.equal(memRo.prepare("SELECT count(*) AS n FROM vault_trash WHERE trash_id = ?").get(trash.trashId).n, 0);
      assert.equal(memRo.prepare("SELECT count(*) AS n FROM vault_trash_versions WHERE trash_id = ?").get(trash.trashId).n, 0);
      const v1row = memRo.prepare("SELECT version, captured_by FROM vault_version WHERE doc_id = ? AND version = 1").get(rdoc.docId);
      assert.ok(v1row && v1row.captured_by === "owner", `v1 captured_by preserved: ${JSON.stringify(v1row)}`);
    } finally {
      memRo.close();
    }
    linker = (await apiCall(handle, "GET", `/vault/docs/${linkerId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(linker.outgoingLinks[0].resolution, "resolved", "links resolved again after restore");
    broken = (await apiCall(handle, "GET", "/vault/broken-links", undefined, OWNER_PEER)).json.data;
    assert.equal(broken.some((b) => b.docId === linkerId), false);
    other = (await apiCall(handle, "GET", `/vault/docs/${otherId}`, undefined, OWNER_PEER)).json.data;
    assert.ok(other.backlinks.some((b) => b.fromDocId === rdoc.docId), "current-version backlink restored");
    const searchAgain = handle.engine.searchFederated({ query: "v2 restored body", caller: "human", includeCorpus: false, limit: 10 });
    assert.ok(searchAgain.data.hits.some((h) => h.source === "vault" && h.id === rdoc.docId), "FTS rebuilt on restore");

    // ── purge flow on newTrashId (new doc)
    const purgeNoConfirm = await apiCall(handle, "POST", `/vault/trash/${newTrashId}/purge`, {}, OWNER_PEER);
    assert.equal(purgeNoConfirm.statusCode, 400);
    assert.equal(purgeNoConfirm.json.error.code, "VAULT_PURGE_CONFIRM_REQUIRED");
    const purgeDir = join(vaultDir, ".superfish", "trash", newTrashId);
    assert.equal(existsSync(purgeDir), true);
    const purged = await apiCall(handle, "POST", `/vault/trash/${newTrashId}/purge`, { confirm: true, reason: "verify_purge" }, OWNER_PEER);
    assert.equal(purged.statusCode, 200, `purge failed: ${purged.raw}`);
    assert.equal(purged.json.data.trashId, newTrashId);
    assert.equal(purged.json.data.originalRelPath, "notes/restoreme.md");
    assert.equal(existsSync(purgeDir), false, "controlled trash directory must be deleted");
    const listAfterPurge = await apiCall(handle, "GET", "/vault/trash", undefined, OWNER_PEER);
    assert.equal(listAfterPurge.json.data.some((t) => t.trashId === newTrashId), false);
    const ctlRo2 = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const audit = ctlRo2.prepare("SELECT * FROM sf_audit WHERE action = 'vault.trash.purge' AND target_id = ? ORDER BY ts DESC LIMIT 1").get(newId);
      assert.ok(audit, "vault.trash.purge audit missing");
      assert.equal(audit.on_behalf_of, "human:owner");
      assert.equal(audit.recorded_by, "panel:http");
      assert.equal(audit.delegation_ref, "human_gate:owner_panel");
    } finally {
      ctlRo2.close();
    }
    memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const tomb = memRo.prepare("SELECT * FROM vault_tombstones WHERE root_fingerprint = ? AND rel_path = ?").get(rdoc.rootFingerprint, "notes/restoreme.md");
      assert.ok(tomb, "purge must write a vault_tombstones row");
      assert.equal(tomb.doc_id, newId);
      assert.equal(tomb.reason, "verify_purge");
      assert.equal(tomb.deleted_by, "owner");
    } finally {
      memRo.close();
    }
    // free the path by trashing the restored doc A, then explicit owner create clears the old purge tombstone
    const trA = await apiCall(handle, "POST", `/vault/docs/${rdoc.docId}/trash`, { baseSha256: rd.contentSha256 }, OWNER_PEER);
    assert.equal(trA.statusCode, 200, `trash restored doc failed: ${trA.raw}`);
    const afterPurgeCreate = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/restoreme.md", content: "# After purge\n" }, OWNER_PEER);
    assert.equal(afterPurgeCreate.statusCode, 201, `create after purge should clear tombstone: ${afterPurgeCreate.raw}`);
    memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      assert.equal(memRo.prepare("SELECT count(*) AS n FROM vault_tombstones WHERE rel_path = ?").get("notes/restoreme.md").n, 0, "explicit create clears the tombstone");
    } finally {
      memRo.close();
    }

    // ── compensation 1: trash DB failure restores file + DB
    const x1 = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/comp-trash.md", content: "# Comp\n\ntrash compensation\n" }, OWNER_PEER);
    assert.equal(x1.statusCode, 201);
    const compAbs = join(vaultDir, "notes", "comp-trash.md");
    let memRw = openSqlite(join(dir, "memory.sqlite"));
    try {
      memRw.exec("CREATE TRIGGER trg_fail_trash BEFORE INSERT ON vault_trash BEGIN SELECT RAISE(ABORT, 'SIMULATED_TRASH_FAIL'); END;");
    } finally {
      memRw.close();
    }
    try {
      const failTrash = await apiCall(handle, "POST", `/vault/docs/${x1.json.data.docId}/trash`, {}, OWNER_PEER);
      assert.notEqual(failTrash.statusCode, 200, "DB failure must fail trash");
      assert.equal(existsSync(compAbs), true, "file must be moved back after failed trash");
      assert.equal(readFileSync(compAbs, "utf8"), "# Comp\n\ntrash compensation\n");
      assert.equal((await apiCall(handle, "GET", `/vault/docs/${x1.json.data.docId}`, undefined, OWNER_PEER)).statusCode, 200);
      const trashAfterFail = (await apiCall(handle, "GET", "/vault/trash", undefined, OWNER_PEER)).json.data;
      assert.equal(trashAfterFail.some((t) => t.docId === x1.json.data.docId), false, "failed trash must not create a trash row");
    } finally {
      memRw = openSqlite(join(dir, "memory.sqlite"));
      try {
        memRw.exec("DROP TRIGGER IF EXISTS trg_fail_trash;");
      } finally {
        memRw.close();
      }
    }

    // ── compensation 2: restore DB failure moves file back into trash, trash rows remain
    const trComp = await apiCall(handle, "POST", `/vault/docs/${x1.json.data.docId}/trash`, {}, OWNER_PEER);
    assert.equal(trComp.statusCode, 200);
    const compTrash = trComp.json.data;
    const compTrashAbs = join(vaultDir, ...compTrash.trashRelPath.split("/"));
    memRw = openSqlite(join(dir, "memory.sqlite"));
    try {
      memRw.exec("CREATE TRIGGER trg_fail_restore BEFORE INSERT ON vault_version BEGIN SELECT RAISE(ABORT, 'SIMULATED_RESTORE_FAIL'); END;");
    } finally {
      memRw.close();
    }
    try {
      const failRestore = await apiCall(handle, "POST", `/vault/trash/${compTrash.trashId}/restore`, {}, OWNER_PEER);
      assert.notEqual(failRestore.statusCode, 200, "DB failure must fail restore");
      assert.equal(existsSync(compAbs), false, "failed restore must not leave the file in the active vault");
      assert.equal(existsSync(compTrashAbs), true, "failed restore must move the file back into trash");
      const stillListed = (await apiCall(handle, "GET", "/vault/trash", undefined, OWNER_PEER)).json.data;
      assert.ok(stillListed.some((t) => t.trashId === compTrash.trashId));
    } finally {
      memRw = openSqlite(join(dir, "memory.sqlite"));
      try {
        memRw.exec("DROP TRIGGER IF EXISTS trg_fail_restore;");
      } finally {
        memRw.close();
      }
    }
    const restoredAfterFail = await apiCall(handle, "POST", `/vault/trash/${compTrash.trashId}/restore`, {}, OWNER_PEER);
    assert.equal(restoredAfterFail.statusCode, 200, `restore after failure compensation failed: ${restoredAfterFail.raw}`);

    // ── compensation 3: purge DB failure restores the trashed file + rows
    const trComp2 = await apiCall(handle, "POST", `/vault/docs/${x1.json.data.docId}/trash`, {}, OWNER_PEER);
    assert.equal(trComp2.statusCode, 200);
    const p2 = trComp2.json.data;
    const p2Abs = join(vaultDir, ...p2.trashRelPath.split("/"));
    memRw = openSqlite(join(dir, "memory.sqlite"));
    try {
      memRw.exec("CREATE TRIGGER trg_fail_purge BEFORE INSERT ON vault_tombstones BEGIN SELECT RAISE(ABORT, 'SIMULATED_PURGE_FAIL'); END;");
    } finally {
      memRw.close();
    }
    try {
      const failPurge = await apiCall(handle, "POST", `/vault/trash/${p2.trashId}/purge`, { confirm: true }, OWNER_PEER);
      assert.notEqual(failPurge.statusCode, 200, "DB failure must fail purge");
      assert.equal(existsSync(p2Abs), true, "purge failure compensation must restore the trashed file");
      assert.ok(readFileSync(p2Abs).equals(utf8("# Comp\n\ntrash compensation\n")));
      assert.ok((await apiCall(handle, "GET", "/vault/trash", undefined, OWNER_PEER)).json.data.some((t) => t.trashId === p2.trashId));
    } finally {
      memRw = openSqlite(join(dir, "memory.sqlite"));
      try {
        memRw.exec("DROP TRIGGER IF EXISTS trg_fail_purge;");
      } finally {
        memRw.close();
      }
    }
    const purgeAgain = await apiCall(handle, "POST", `/vault/trash/${p2.trashId}/purge`, { confirm: true }, OWNER_PEER);
    assert.equal(purgeAgain.statusCode, 200, `purge retry failed: ${purgeAgain.raw}`);
    assert.equal(existsSync(p2Abs), false);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T7. Legacy missing-confirm-delete guard + ingest hardening/regression ────
await test("T7. Legacy confirm-delete requires presence=missing; ingest path rules + observed-hash overwrite guard + rollback does not swallow later manual edits", async () => {
  const dir = makeTempDir("legacy");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const vaultDir = join(dir, "vault");
    const present = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/present.md", content: "# Present\n\nstill here\n" }, OWNER_PEER);
    assert.equal(present.statusCode, 201);
    const pdoc = present.json.data;
    const pAbs = join(vaultDir, "notes", "present.md");
    // confirm-delete on a PRESENT doc must be refused (legacy hole closed)
    const badDelete = await apiCall(handle, "POST", `/storage/vault/missing/${pdoc.docId}/confirm-delete`, { reason: "nope" }, OWNER_PEER);
    assert.equal(badDelete.statusCode, 409, `present confirm-delete must be 409: ${badDelete.raw}`);
    assert.equal(badDelete.json.error.code, "VAULT_DOC_NOT_MISSING");
    assert.equal(existsSync(pAbs), true, "present file must stay");
    assert.equal((await apiCall(handle, "GET", `/vault/docs/${pdoc.docId}`, undefined, OWNER_PEER)).statusCode, 200);

    // Direct engine call also refuses
    const direct = handle.engine.confirmDeleteMissingVaultDoc(pdoc.docId, "nope", "owner");
    assert.equal(direct.ok, false);
    assert.equal(direct.code, "VAULT_DOC_NOT_MISSING");

    // Genuine missing flow still works: delete file on disk → reconcile → missing → confirm-delete → tombstone
    rmSync(pAbs, { force: true });
    const rec = await apiCall(handle, "GET", "/storage/reconcile?force=1", undefined, OWNER_PEER);
    assert.equal(rec.statusCode, 200);
    const missing = rec.json.data.missingVaultDocs;
    assert.ok(missing.some((m) => m.docId === pdoc.docId), "reconcile should mark the deleted file missing");
    const missingTrash = await apiCall(handle, "POST", `/vault/docs/${pdoc.docId}/trash`, {}, OWNER_PEER);
    assert.equal(missingTrash.statusCode, 409);
    assert.equal(missingTrash.json.error.code, "VAULT_DOC_NOT_PRESENT");
    const okDelete = await apiCall(handle, "POST", `/storage/vault/missing/${pdoc.docId}/confirm-delete`, { reason: "gone" }, OWNER_PEER);
    assert.equal(okDelete.statusCode, 200, `missing confirm-delete failed: ${okDelete.raw}`);
    assert.equal(okDelete.json.data.ok, true);

    // ── ingest regression: accepts nested .md, writes files, rollback works
    const ingA = await apiCall(handle, "POST", "/vault/ingest", {
      sourceKind: "markdown",
      sourceLabel: "batch A",
      files: [
        { relPath: "feishu/a.md", content: "# A\n\nsee [[b]]\n", aiVisible: true },
        { relPath: "feishu/b.md", content: "# B\n\nbody b\n", aiVisible: true },
      ],
    }, OWNER_PEER);
    assert.equal(ingA.statusCode, 201, `ingest A failed: ${ingA.raw}`);
    const aAbs = join(vaultDir, "feishu", "a.md");
    assert.equal(readFileSync(aAbs, "utf8"), "# A\n\nsee [[b]]\n");
    const aDoc = ingA.json.data.docIds[0];
    const bDoc = ingA.json.data.docIds[1];
    let detailA = (await apiCall(handle, "GET", `/vault/docs/${aDoc}`, undefined, OWNER_PEER)).json.data;
    assert.equal(detailA.outgoingLinks[0].resolution, "resolved");
    // global link rebuild: before b existed? both were in same batch so resolved.

    // ingest rejects unsafe paths (traversal, non-.md, reserved names)
    for (const relPath of ["../escape.md", "feishu/evil.txt", "feishu/CON.md", "feishu/.git/x.md"]) {
      const bad = await apiCall(handle, "POST", "/vault/ingest", {
        sourceKind: "markdown",
        sourceLabel: "bad path",
        files: [{ relPath, content: "# bad\n" }],
      }, OWNER_PEER);
      assert.notEqual(bad.statusCode, 201, `unsafe ingest path accepted: ${relPath}`);
    }
    assert.equal(existsSync(join(dir, "escape.md")), false);

    // ingest overwrite of an externally modified doc must fail and preserve the external bytes
    writeFileSync(aAbs, utf8("# A\n\nexternal modification before ingest\n"));
    const ingBad = await apiCall(handle, "POST", "/vault/ingest", {
      sourceKind: "markdown",
      sourceLabel: "overwrite guard",
      files: [{ relPath: "feishu/a.md", content: "# A\n\nai overwrite\n" }],
    }, OWNER_PEER);
    assert.notEqual(ingBad.statusCode, 201, "ingest must not overwrite an externally modified indexed doc");
    assert.equal(readFileSync(aAbs, "utf8"), "# A\n\nexternal modification before ingest\n", "external bytes preserved");

    // ingest overwrite still works when disk matches DB observed (legacy regression)
    const syncedA = await apiCall(handle, "GET", `/vault/docs/${aDoc}`, undefined, OWNER_PEER);
    assert.equal(syncedA.json.data.currentVersion, 2, "read-time sync created external version");
    const ingOk = await apiCall(handle, "POST", "/vault/ingest", {
      sourceKind: "markdown",
      sourceLabel: "overwrite ok",
      files: [{ relPath: "feishu/a.md", content: "# A\n\ningested overwrite\n" }],
    }, OWNER_PEER);
    assert.equal(ingOk.statusCode, 201, `ingest overwrite after sync failed: ${ingOk.raw}`);
    assert.equal(readFileSync(aAbs, "utf8"), "# A\n\ningested overwrite\n");
    detailA = (await apiCall(handle, "GET", `/vault/docs/${aDoc}`, undefined, OWNER_PEER)).json.data;
    assert.equal(detailA.currentVersion, 3);
    assert.equal(detailA.outgoingLinks.length, 0, "replaced content drops old wikilink");

    // rollback of the latest batch restores v2 (external) while leaving later manual edit protection intact
    const rb = await apiCall(handle, "POST", `/vault/batches/${ingOk.json.data.batchId}/rollback`, { reason: "test_rb" }, OWNER_PEER);
    assert.equal(rb.statusCode, 200, `rollback failed: ${rb.raw}`);
    assert.equal(readFileSync(aAbs, "utf8"), "# A\n\nexternal modification before ingest\n", "rollback restored previous bytes");

    // now create + manual edit a doc, then roll back its ingest batch: manual edit must survive
    const ingC = await apiCall(handle, "POST", "/vault/ingest", {
      sourceKind: "markdown",
      sourceLabel: "batch C",
      files: [{ relPath: "feishu/c.md", content: "# C\n\nfrom batch\n" }],
    }, OWNER_PEER);
    assert.equal(ingC.statusCode, 201);
    const cDoc = ingC.json.data.docIds[0];
    const cEdit = await apiCall(handle, "PUT", `/vault/docs/${cDoc}/content`, {
      baseSha256: sha256(readFileSync(join(vaultDir, "feishu", "c.md"))),
      content: "# C\n\nmanual edit after ingest\n",
      mode: "source",
    }, OWNER_PEER);
    assert.equal(cEdit.statusCode, 200);
    const rbC = await apiCall(handle, "POST", `/vault/batches/${ingC.json.data.batchId}/rollback`, { reason: "test_rb_guard" }, OWNER_PEER);
    assert.equal(rbC.statusCode, 200);
    assert.equal(existsSync(join(vaultDir, "feishu", "c.md")), true, "rollback must not delete a doc edited after import");
    assert.equal(readFileSync(join(vaultDir, "feishu", "c.md"), "utf8"), "# C\n\nmanual edit after ingest\n");
    const cGet = await apiCall(handle, "GET", `/vault/docs/${cDoc}`, undefined, OWNER_PEER);
    assert.equal(cGet.statusCode, 200);
    assert.equal(cGet.json.data.currentVersion, 2);

    // b still in active docs; A/B links unaffected by rollback of C
    assert.equal((await apiCall(handle, "GET", `/vault/docs/${bDoc}`, undefined, OWNER_PEER)).statusCode, 200);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T8. BUG-R9: EOF frontmatter boundary + CRLF body edits + case-insensitive ingest rollback ──
await test("T8. BUG-R9: no-trailing-EOL frontmatter body edit inserts EOL (LF/CRLF), keeps fence/title; case-insensitive ingest rollback restores original bytes; external edit survives rollback", async () => {
  const dir = makeTempDir("fm-eof");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const vaultDir = join(dir, "vault");
    const cases = [
      {
        relPath: "notes/eof-lf.md",
        first: "---\ntitle: T\n---",
        title: "T",
        edited: "---\ntitle: T\n---\n# Hello\n",
        again: "---\ntitle: T\n---\n# Again\n",
        eol: "lf",
      },
      {
        relPath: "notes/eof-dots.md",
        first: "---\ntitle: Dot\n...",
        title: "Dot",
        edited: "---\ntitle: Dot\n...\n# Hello\n",
        again: "---\ntitle: Dot\n...\n# Again\n",
        eol: "lf",
      },
      {
        relPath: "notes/eof-crlf.md",
        first: "---\r\ntitle: T\r\ntags: [旧标签]\r\n---",
        title: "T",
        edited: "---\r\ntitle: T\r\ntags: [旧标签]\r\n---\r\n# Hello\r\nline2\r\n",
        again: "---\r\ntitle: T\r\ntags: [旧标签]\r\n---\r\n# Again\r\n",
        eol: "crlf",
      },
    ];
    for (const c of cases) {
      // Ingest seeds raw bytes (createVaultDoc normalizes EOL, so it cannot seed a CRLF fixture).
      const seededRes = await apiCall(handle, "POST", "/vault/ingest", {
        sourceKind: "markdown",
        sourceLabel: "eof frontmatter seed",
        files: [{ relPath: c.relPath, content: c.first, aiVisible: true }],
      }, OWNER_PEER);
      assert.equal(seededRes.statusCode, 201, `seed ${c.relPath}: ${seededRes.raw}`);
      const docId = seededRes.json.data.docIds[0];
      const abs = join(vaultDir, ...c.relPath.split("/"));
      assert.equal(readFileSync(abs, "utf8"), c.first, `seed ${c.relPath} must be byte-exact`);
      let doc = (await apiCall(handle, "GET", `/vault/docs/${docId}`, undefined, OWNER_PEER)).json.data;
      assert.equal(doc.title, c.title);
      assert.equal(doc.eol, c.eol);

      // Body edit: closing fence has no trailing EOL -> a separator must be inserted before the body.
      const body = c.eol === "crlf" ? "# Hello\nline2\n" : "# Hello\n";
      const editedRes = await apiCall(handle, "PUT", `/vault/docs/${docId}/content`, {
        baseSha256: doc.contentSha256,
        content: body,
        mode: "body",
      }, OWNER_PEER);
      assert.equal(editedRes.statusCode, 200, `body edit ${c.relPath}: ${editedRes.raw}`);
      assert.equal(readFileSync(abs, "utf8"), c.edited, `${c.relPath}: closing fence must be separated from body, EOL preserved`);
      assert.equal(readFileSync(abs, "utf8").includes("---#"), false, "frontmatter fence must never glue to body");
      doc = (await apiCall(handle, "GET", `/vault/docs/${docId}`, undefined, OWNER_PEER)).json.data;
      assert.equal(doc.title, c.title, "frontmatter title must survive body edit");
      assert.equal(doc.eol, c.eol);
      assert.match(doc.body, /# Hello/, "edited body must be readable");
      if (c.relPath.includes("crlf")) {
        assert.ok(doc.tags.includes("旧标签"), "frontmatter tags survive CRLF body edit");
        assert.equal(/[^\r]\n/.test(readFileSync(abs, "utf8")), false, "CRLF document must not contain bare LF");
      }

      // A second body edit stays well-formed (boundary is stable, never grows/shrinks separators).
      const againRes = await apiCall(handle, "PUT", `/vault/docs/${docId}/content`, {
        baseSha256: doc.contentSha256,
        content: "# Again\n",
        mode: "body",
      }, OWNER_PEER);
      assert.equal(againRes.statusCode, 200, `second body edit ${c.relPath}: ${againRes.raw}`);
      assert.equal(readFileSync(abs, "utf8"), c.again, `${c.relPath}: repeated edit must stay well-formed`);
    }

    // Empty body with no-trailing-EOL frontmatter stays byte-identical (no gratuitous newline).
    const emptySeed = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/eof-empty.md", content: "---\ntitle: E\n---" }, OWNER_PEER);
    assert.equal(emptySeed.statusCode, 201);
    const emptyEdit = await apiCall(handle, "PUT", `/vault/docs/${emptySeed.json.data.docId}/content`, {
      baseSha256: emptySeed.json.data.contentSha256,
      content: "",
      mode: "body",
    }, OWNER_PEER);
    assert.equal(emptyEdit.statusCode, 200);
    assert.equal(emptyEdit.json.data.currentVersion, 1, "empty body edit is a no-op (no new version)");
    assert.equal(emptyEdit.json.data.contentSha256, emptySeed.json.data.contentSha256);
    assert.equal(readFileSync(join(vaultDir, "notes", "eof-empty.md"), "utf8"), "---\ntitle: E\n---");

    // No frontmatter: body mode still replaces the whole text without inventing a fence/newline.
    const plainSeed = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/plain.md", content: "# Old" }, OWNER_PEER);
    assert.equal(plainSeed.statusCode, 201);
    const plainEdit = await apiCall(handle, "PUT", `/vault/docs/${plainSeed.json.data.docId}/content`, {
      baseSha256: plainSeed.json.data.contentSha256,
      content: "# New\n",
      mode: "body",
    }, OWNER_PEER);
    assert.equal(plainEdit.statusCode, 200);
    assert.equal(readFileSync(join(vaultDir, "notes", "plain.md"), "utf8"), "# New\n");

    // ── case-insensitive ingest: existing `MixedCase.md` must be found for `mixedcase.md`,
    //    updated in place (single DB row), and rollback must restore it instead of unlinking it.
    const mixedSeed = await apiCall(handle, "POST", "/vault/docs", { relPath: "notes/MixedCase.md", content: "# Original\n\nuser-owned bytes\n" }, OWNER_PEER);
    assert.equal(mixedSeed.statusCode, 201, `seed mixed case: ${mixedSeed.raw}`);
    const mixedDocId = mixedSeed.json.data.docId;
    const mixedAbs = join(vaultDir, "notes", "MixedCase.md");
    const ing = await apiCall(handle, "POST", "/vault/ingest", {
      sourceKind: "markdown",
      sourceLabel: "case variant overwrite",
      files: [{ relPath: "notes/mixedcase.md", content: "# Ingested\n\nbatch bytes\n", aiVisible: true }],
    }, OWNER_PEER);
    assert.equal(ing.statusCode, 201, `case variant ingest: ${ing.raw}`);
    assert.equal(ing.json.data.docIds.length, 0, "case variant must overwrite the indexed doc, not create a new one");
    let mixedDoc = (await apiCall(handle, "GET", `/vault/docs/${mixedDocId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(mixedDoc.relPath, "notes/MixedCase.md");
    assert.equal(mixedDoc.currentVersion, 2);
    assert.equal(readFileSync(mixedAbs, "utf8"), "# Ingested\n\nbatch bytes\n");
    let memDb = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const rows = memDb.prepare("SELECT doc_id, rel_path, current_version FROM vault_doc WHERE lower(rel_path) = lower(?)").all("notes/mixedcase.md");
      assert.equal(rows.length, 1, "case-insensitive vault identity must keep a single vault_doc row");
      assert.equal(String(rows[0].doc_id), mixedDocId);
    } finally {
      memDb.close();
    }
    const rb = await apiCall(handle, "POST", `/vault/batches/${ing.json.data.batchId}/rollback`, { reason: "case rollback" }, OWNER_PEER);
    assert.equal(rb.statusCode, 200, `case variant rollback: ${rb.raw}`);
    assert.equal(existsSync(mixedAbs), true, "rollback must restore, never unlink, the pre-existing MixedCase.md file");
    assert.equal(readFileSync(mixedAbs, "utf8"), "# Original\n\nuser-owned bytes\n", "rollback restores original user bytes");
    mixedDoc = (await apiCall(handle, "GET", `/vault/docs/${mixedDocId}`, undefined, OWNER_PEER)).json.data;
    assert.equal(mixedDoc.currentVersion, 1);

    // ── rollback must not delete a batch-created file edited externally (DB still at v1).
    const extIng = await apiCall(handle, "POST", "/vault/ingest", {
      sourceKind: "markdown",
      sourceLabel: "external edit protection",
      files: [{ relPath: "notes/ext-edited.md", content: "# Batch\n\nbatch bytes\n", aiVisible: true }],
    }, OWNER_PEER);
    assert.equal(extIng.statusCode, 201);
    const extAbs = join(vaultDir, "notes", "ext-edited.md");
    writeFileSync(extAbs, utf8("# User Edited\n\noutside the DB\n"));
    const extRb = await apiCall(handle, "POST", `/vault/batches/${extIng.json.data.batchId}/rollback`, { reason: "external edit" }, OWNER_PEER);
    assert.equal(extRb.statusCode, 200);
    assert.equal(existsSync(extAbs), true, "rollback must keep an externally edited batch-created file");
    assert.equal(readFileSync(extAbs, "utf8"), "# User Edited\n\noutside the DB\n", "external edit bytes preserved");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-v31-vault-edit] ${results.length - failed.length}/${results.length} PASS`);
if (failed.length > 0) {
  for (const f of failed) console.error(` - ${f.name}: ${f.error}`);
  process.exit(1);
}
process.exit(0);
