import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { LibraryService } from "../src/app/library-service.ts";
import { ProjectOutcomesService } from "../src/app/projects/project-outcomes-service.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { N1BotOverviewService } from "../src/app/bots/n1-bot-overview-service.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w1b-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

it.each(["bio", "description", null])("versions profile changes and refreshes injection (legacy column %s)", async (col) => {
  const storage = SqliteStorage.open({ dataDir: tempDir(), memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const created = engine.createBot({ name: "仲夏", promptContent: "保留人设。", expectedText: "保留原任务" }, "human:owner");
  if (!created.ok) throw Error(created.message);
  const id = created.data.botId;
  if (col) storage.controlDb.exec(`ALTER TABLE sf_bots ADD COLUMN ${col} TEXT DEFAULT '旧资料'`);
  const api = new N1BotOverviewService(engine, storage.controlDb);
  const prompt = () => {
    const res = engine.assembleInjectContext({ botId: id, mode: "bot-only", recordAccess: false });
    if (!res.ok) throw Error(res.message);
    return res.data.staticPrefix;
  };
  expect(prompt()).not.toContain("新介绍");
  const gen = engine.getStorageGenerations().controlGen;
  expect((await api.updateBotProfile(id, { bio: "新介绍" })).bio).toBe("新介绍");
  expect(engine.getStorageGenerations().controlGen).toBeGreaterThan(gen);
  expect(prompt()).toContain("新介绍");
  expect((await api.updateBotProfile(id, { bio: "修改后" })).bio).toBe("修改后");
  expect(prompt()).toContain("修改后");
  expect(prompt()).not.toContain("新介绍");
  expect(prompt()).toContain("保留人设");
  expect(prompt()).toContain("保留原任务");
  expect((await api.updateBotProfile(id, { bio: "" })).bio).toBe("");
  expect(prompt()).not.toContain("修改后");
});

it("migrates the old profile suffix on the next edit, preserving unrelated spec fields and an explicit clear", async () => {
  const storage = SqliteStorage.open({ dataDir: tempDir(), memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const bot = engine.createBot({ name: "旧伙伴", expectedText: "原任务\n- 伙伴简介：旧介绍" }, "owner");
  if (!bot.ok) throw Error(bot.message);
  const { botId } = bot.data;
  storage.controlDb.prepare("UPDATE sf_bot_versions SET spec_json = ? WHERE bot_id = ?")
    .run(JSON.stringify({ custom: 42 }), botId);
  const api = new N1BotOverviewService(engine);
  expect((await api.getBotDetail(botId)).bio).toBe("旧介绍");
  expect(engine.updateBotVersion(botId, { promptContent: "新人设" }, "owner").ok).toBe(true);
  const row = storage.controlDb.prepare("SELECT expected_text, spec_json FROM sf_bot_versions WHERE bot_id = ? AND version = 2").get(botId);
  expect(row?.expected_text).toBe("原任务");
  expect(JSON.parse(String(row?.spec_json))).toEqual({ custom: 42, profileBio: "旧介绍" });
  expect((await api.updateBotProfile(botId, { bio: "" })).bio).toBe("");
  expect(engine.updateBotVersion(botId, { whenText: "适用" }, "owner").ok).toBe(true);
  expect((await api.getBotDetail(botId)).bio).toBe("");
});

it("preserves the custom flagship profile through an actual preset version rewrite and injection", async () => {
  const storage = SqliteStorage.open({ dataDir: tempDir(), memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const first = engine.applyFlagshipPreset("owner");
  if (!first.ok) throw Error(first.message);
  const { botId } = first.data;
  const api = new N1BotOverviewService(engine, storage.controlDb);
  const bio = "自定义深海外卖测试简介";
  // Make the preset change the version, rather than merely exercising its no-op path.
  const changed = engine.updateBotVersion(botId, { expectedText: "临时任务" }, "owner");
  if (!changed.ok) throw Error(changed.message);
  expect((await api.updateBotProfile(botId, { bio })).bio).toBe(bio);
  const before = storage.getBotDetail(botId)!;
  const replay = engine.applyFlagshipPreset("owner");
  if (!replay.ok) throw Error(replay.message);
  const after = storage.getBotDetail(botId)!;
  expect(after.activeVersion).toBe(before.activeVersion + 1);
  expect(after.currentVersion?.expectedText).not.toBe("临时任务");
  expect((await api.getBotDetail(botId)).bio).toBe(bio);
  expect(before.currentVersion?.expectedText).toBe("临时任务");
  const row = storage.controlDb.prepare("SELECT spec_json FROM sf_bot_versions WHERE version_id = ?")
    .get(after.currentVersion!.versionId);
  expect(JSON.parse(String(row?.spec_json))).toMatchObject({ profileBio: bio });
  const prompt = engine.assembleInjectContext({ botId, mode: "bot-only", recordAccess: false });
  if (!prompt.ok) throw Error(prompt.message);
  expect(prompt.data.staticPrefix).toContain(`伙伴简介：${bio}`);
  expect(prompt.data.staticPrefix).not.toContain("临时任务");
});

it("keeps only explicitly linked vault sources; credential rows and references never become outcomes", () => {
  const db = openSqlite(":memory:"); cleanups.push(() => db.close());
  db.exec(`CREATE TABLE sf_projects(project_id,key,name,status,owner_principal_id,root_path);
    INSERT INTO sf_projects VALUES ('p','k','n','active',NULL,NULL);
    CREATE TABLE sf_library_items(id,kind,metadata); CREATE TABLE sf_library_projects(item_id,project_id);`);
  const store = {
    projects: () => [{ projectId: "p", key: "k" }],
    knowledge: () => ["personal", "linked"].map(id => ({ id, kind: "vault", location: id, title: id })),
    list: () => [{ item: { state: "active", kind: "document", links: [{ projectId: "p" }], ref: { kind: "vault", id: "linked" } } }],
  };
  const empty = () => [];
  const storage = { listProjectRoots: empty, listProjectSessionWorkspaceCwds: empty, listKrDeliveriesByProject: empty, listProjectMemberships: empty };
  const lib = new LibraryService(store as never, storage as never, { supported: () => false } as never);
  expect(lib.snapshot("p").sources.map(s => s.id)).toEqual(["linked"]);
  for (const [id, meta] of Object.entries({ ok: {}, credential: {}, ref: { ref: { kind: "credential" } },
    mixed: { kind: "credential" }, bad: { location: "sfcred://reference" }, vault: { ref: { kind: "vault" } } })) {
    db.prepare("INSERT INTO sf_library_items VALUES (?,?,?)").run(id, id === "credential" ? id : "artifact", JSON.stringify(meta));
    db.prepare("INSERT INTO sf_library_projects VALUES (?, 'p')").run(id);
  }
  expect(new ProjectOutcomesService({ controlDb: db }).listProjectOutcomes("p").items.map(i => i.id)).toEqual(["ok"]);
});

it("audits 105 fixture orphans deterministically, without returning bodies or writing SQLite sidecars", () => {
  const dir = tempDir(), control = join(dir, "控制 副本.db"), memory = join(dir, "mem.db");
  const c = openSqlite(control), m = openSqlite(memory);
  try {
    c.exec("CREATE TABLE sf_projects(project_id,key); INSERT INTO sf_projects VALUES ('p','k')");
    m.exec(`CREATE TABLE mem_entries(entry_id,scope_id,scope_kind,kind,created_by_kind,created_by_id,updated_at,content_hash,status,body);
      CREATE TABLE mem_tombstones(entry_id); INSERT INTO mem_tombstones VALUES ('003');`);
    const insert = m.prepare("INSERT INTO mem_entries VALUES (?,?,?,'artifact','bot','a','t','hash','active','not-returned')");
    for (let i = 0; i < 108; i++) insert.run(String(i).padStart(3, "0"), ["k", "p"][i] ?? "old", i === 2 ? "bot" : "project");
  } finally { c.close(); m.close(); }
  const before = [control, memory].map(p => readFileSync(p));
  const run = () => execFileSync(process.execPath, ["scripts/audit-orphan-artifacts.mjs", "--control-db", control, "--memory-db", memory], { encoding: "utf8" });
  const result = run(); expect(run()).toBe(result); expect(result).not.toContain("not-returned");
  const report = JSON.parse(result); expect(report).toMatchObject({ dryRun: true, count: 105, scanned: 107 });
  expect(report.orphans[0]).toMatchObject({ entry_id: "003", scope_id: "old", has_tombstone: true, content_hash: "hash" });
  expect(readdirSync(dir)).toHaveLength(2);
  expect([control, memory].map(p => readFileSync(p))).toEqual(before);
});

import { crc32, deflateRawSync } from "node:zlib";
import { parseArtifact, MAX_PARSE_BYTES } from "../src/app/artifacts/parsers/index.ts";

function archive(entries: Record<string, string>) {
  const data: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(entries)) {
    const name = Buffer.from(path), src = Buffer.from(text), compressed = deflateRawSync(src);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(src), 14); local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(src.length, 22); local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50); local.copy(central, 6, 4); central.writeUInt32LE(offset, 42);
    data.push(local, name, compressed); directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8); end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...data, ...directory, end]);
}

describe("bounded artifact previews", () => {
  const hex = (s: string) => Buffer.from(s, "hex");
  const book = {
    "xl/workbook.xml": '<workbook><sheets><sheet name="A &amp; B" sheetId="2" r:id="r1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="r1" Target="worksheets/sheet4.xml"/></Relationships>',
    "xl/sharedStrings.xml": '<sst><si><r><t>合</t></r><r><t>计</t></r></si></sst>',
    "xl/worksheets/sheet4.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>9</v></c></row></sheetData></worksheet>',
  };
  const samples: [string, Buffer, string, object][] = [
    ["ts", Buffer.from("let a=1;\n"), "text", { lines: 2 }],
    ["md", Buffer.from("# 文章"), "markdown", { headings: [{ depth: 1, title: "文章" }] }],
    ["gif", hex("47494638396102000300000000"), "image", { width: 2, height: 3 }],
    ["png", hex("89504e470d0a1a0a0000000d4948445200000002000000030802000000368849d6"), "image", { width: 2, height: 3 }],
    ["jpg", hex("ffd8ffc0000b080003000201011100ffd9"), "image", { width: 2, height: 3 }],
    ["webp", hex("524946461600000057454250565038580a00000000000000010000020000"), "image", { width: 2, height: 3 }],
    ["wav", hex("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000"), "media", { sampleRate: 8000 }],
    ["mp4", hex("000000106674797069736f6d00000000000000246d6f6f760000001c6d766864000000000000000000000000000003e8000007d0"), "media", { durationSeconds: 2 }],
    ["pdf", Buffer.from("%PDF-1.7\n1 0 obj << /Type /Page /Title (Hi) >> endobj\n%%EOF"), "pdf", { pageCount: 1, title: "Hi" }],
    ["zip", archive({ "a/b.txt": "raw" }), "zip", { tree: [{ name: "a", children: [{ name: "b.txt", size: 3 }] }] }],
    ["xlsx", archive(book), "xlsx", { sheets: [{ name: "A & B", cells: [{ ref: "A1", value: "合计" }, { ref: "B1", value: 9 }] }] }],
  ];
  it.each(samples)("reads %s bytes and degrades malformed data", (ext, bytes, kind, metadata) => {
    expect(parseArtifact(`a.${ext}`, bytes)).toMatchObject({ kind, status: "ok", metadata });
    expect(parseArtifact(`a.${ext}`, hex("ff00"))).toMatchObject({ kind, status: "degraded", reason: "invalid" });
  });
  it("bounds anchors against immutable size, duration and sheet names without persisting title or cell excerpts", async () => {
    const { root, db, ledger, add } = ledgerFixture();
    for (const [ext, bytes] of samples.filter(([ext]) => ["md", "pdf", "mp4", "xlsx"].includes(ext))) {
      const file = join(root, `review.${ext}`);
      writeFileSync(file, bytes); add(ext, file);
      await ledger.captureDelivery(ext);
      unlinkSync(file);
    }
    const summary = (id: string) => String(db.prepare("SELECT summary_json FROM sf_artifact_snapshots WHERE delivery_id=?").get(id)?.summary_json);
    expect(JSON.parse(summary("md")).metadata).toMatchObject({ headingCount: 1, lines: 1 });
    expect(summary("md")).not.toMatch(/文章|headings|title|preview/);
    expect(JSON.parse(summary("pdf")).metadata).toEqual({ pageCount: 1 });
    expect(summary("xlsx")).not.toMatch(/合计|A & B|\"cells\"/);
    const annotate = (deliveryId: string, anchor: Parameters<typeof ledger.addAnnotation>[0]["anchor"]) =>
      ledger.addAnnotation({ deliveryId, anchor, body: "意见", actor: "owner", snapshotSha256: ledger.getSnapshot(deliveryId)!.snapshotSha256 });
    const size = ledger.getSnapshot("md")!.sizeBytes;
    expect(annotate("md", { kind: "range", start: 0, end: size })).toBeTruthy();
    for (const [start, end] of [[0, size + 1], [size + 1, size + 1], [2, 1], [-1, 0], [0, 0.5]]) {
      expect(() => annotate("md", { kind: "range", start, end })).toThrow();
    }
    expect(() => annotate("md", { kind: "text", start: 0, end: size + 1 })).toThrow();
    expect(annotate("mp4", { kind: "time", seconds: 2 })).toBeTruthy();
    expect(() => annotate("mp4", { kind: "time", seconds: 2.01 })).toThrow();
    expect(() => annotate("md", { kind: "time", seconds: 0 })).toThrow();
    expect(annotate("xlsx", { kind: "table_cell", sheet: "A & B", cell: "B1" })).toBeTruthy();
    expect(() => annotate("xlsx", { kind: "table_cell", sheet: "A & C", cell: "B1" })).toThrow();
    expect(() => annotate("pdf", { kind: "table_cell", sheet: "A & B", cell: "B1" })).toThrow();
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_artifact_annotations").get()?.n).toBe(3);
  });
  it("rejects corrupt workbook XML and unsafe directories; handles links, unknowns and oversize without I/O", () => {
    expect(parseArtifact("a.xlsx", archive({ ...book, "xl/workbook.xml": "<workbook>" })).status).toBe("degraded");
    expect(parseArtifact("a.zip", archive({ "../a": "s" })).status).toBe("degraded");
    expect(parseArtifact("https://example.org/a?q=b")).toMatchObject({ kind: "link", metadata: { host: "example.org" } });
    expect(parseArtifact("file:///missing").status).toBe("degraded");
    expect(parseArtifact("a.bin", hex("1234"))).toMatchObject({ kind: "unknown", reason: "unsupported" });
    expect(parseArtifact("a.xlsx", Buffer.alloc(0), MAX_PARSE_BYTES + 1)).toMatchObject({ kind: "oversize", reason: "too_large" });
  });
});

import { mkdirSync, writeFileSync, symlinkSync, unlinkSync, statSync, utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ArtifactLedgerService, ensureArtifactLedgerSchema } from "../src/app/artifacts/artifact-ledger-service.ts";

function ledgerFixture(installLedger = true) {
  const dir = tempDir(), root = join(dir, "project"), path = join(root, "one.png");
  mkdirSync(root); writeFileSync(path, "abcdef");
  const db = openSqlite(":memory:"); cleanups.push(() => db.close());
  ensureMigrations(db, "control");
  if (!installLedger) {
    // 0079 正式迁移后新库默认已建快照表，本负向夹具显式移除两表以专测未迁移预览环境的 503 ARTIFACT_LEDGER_NOT_READY 分支。
    db.exec("DROP TABLE IF EXISTS sf_artifact_annotations; DROP TABLE IF EXISTS sf_artifact_snapshots;");
  }
  if (installLedger) { ensureArtifactLedgerSchema(db); ensureArtifactLedgerSchema(db); }
  db.prepare("INSERT INTO sf_projects(project_id,key,name,type,root_path,created_at,updated_at) VALUES ('p','k','n','code',?,'t','t')").run(root);
  db.exec("INSERT INTO sf_outcome_requests(outcome_id,project_id,name,spec,original_spec,created_at,updated_at) VALUES ('o','p','n','s','s','t','t')");
  const add = (id: string, file: string) => db.prepare(`INSERT INTO sf_outcome_deliveries
    (delivery_id,outcome_id,group_id,version_label,kind,title,uri,source_kind,created_at) VALUES (?,'o','g','v','file','n',?,'present','t')`).run(id, file);
  add("d", path);
  return { dir, root, path, db, add, ledger: new ArtifactLedgerService({ controlDb: db, dataRoot: dir }) };
}

it("upgrades the legacy annotation table in place and retains previous notes and reviews", async () => {
  const { db, ledger } = ledgerFixture();
  const { snapshotSha256 } = await ledger.captureDelivery("d");
  db.exec(`DROP TABLE sf_artifact_annotations;
    CREATE TABLE sf_artifact_annotations(annotation_id TEXT PRIMARY KEY,delivery_id TEXT,snapshot_sha256 TEXT,
      anchor_json TEXT,body TEXT,actor TEXT,created_at TEXT)`);
  db.prepare("INSERT INTO sf_artifact_annotations VALUES('old','d',?,?,'旧意见','author','t')")
    .run(snapshotSha256, JSON.stringify({ kind: "range", start: 0, end: 2 }));
  ensureArtifactLedgerSchema(db);
  expect(ledger.listAnnotations("d")).toMatchObject([{ annotationId: "old", body: "旧意见", verdict: "pending", attribution: null }]);
  ledger.reviewAnnotation({ annotationId: "old", actor: "owner", isOwner: true, verdict: "iterate" });
  ensureArtifactLedgerSchema(db);
  expect(ledger.listAnnotations("d")[0]).toMatchObject({ verdict: "iterate", reviewedBy: "owner",
    attribution: { actorKind: "human", onBehalfOf: "human:owner", recordedBy: expect.any(String), delegationRef: expect.any(String) } });
  expect(() => db.exec("UPDATE sf_artifact_annotations SET verdict='invalid'")).toThrow();
});

it("allows only owner verdicts and tracks adoption in a newer version of the same outcome", async () => {
  const { db, path, add, ledger } = ledgerFixture();
  const { snapshotSha256 } = await ledger.captureDelivery("d");
  const anchor = { kind: "range" as const, start: 1, end: 6 };
  const note = (body: string) => ledger.addAnnotation({ deliveryId: "d", snapshotSha256, actor: "author", body, anchor });
  const [id, second, rejected, iterate] = [note("换色"), note("留白"), note("删除"), note("推敲")];
  note("未裁决");
  const owner = { actor: "owner", onBehalfOf: "human:owner", isOwner: true, delegationRef: "approval:123" };
  const confirm = { ...owner, annotationId: id, verdict: "confirmed" as const, note: "请采用" };
  for (const bad of [{ isOwner: false }, { isOwner: 1 as unknown as boolean }, { actor: "bot_fake" }, { delegationRef: "" }]) {
    expect(() => ledger.reviewAnnotation({ ...confirm, ...bad })).toThrow(expect.objectContaining({ status: 403 }));
  }
  expect(ledger.listAnnotations("d").every(a => a.verdict === "pending")).toBe(true);
  expect(ledger.buildAdoptionContext("d")).toEqual([]);
  const confirmed = ledger.reviewAnnotation(confirm);
  expect(confirmed).toMatchObject({ annotationId: id, actor: "author", reviewedBy: "owner", reviewedAt: expect.any(String),
    verdict: "confirmed", verdictNote: "请采用", attribution: { actorKind: "human", actorId: "owner", recordedBy: expect.any(String),
      onBehalfOf: owner.onBehalfOf, delegationRef: owner.delegationRef } });
  add("next", path); add("other", path);
  db.exec(`INSERT INTO sf_outcome_requests(outcome_id,project_id,name,spec,original_spec,created_at,updated_at) VALUES ('o2','p','n','s','s','t','t');
    UPDATE sf_outcome_deliveries SET outcome_id='o2' WHERE delivery_id='other';
    UPDATE sf_outcome_deliveries SET group_id='g2' WHERE delivery_id='next'`);
  const adopt = { ...owner, annotationId: second, verdict: "adopted" as const };
  for (const adoptedInDeliveryId of [undefined, "missing", "d", "other"]) {
    expect(() => ledger.reviewAnnotation({ ...adopt, adoptedInDeliveryId })).toThrow();
  }
  expect(ledger.reviewAnnotation({ ...adopt, adoptedInDeliveryId: "next" }).adoptedInDeliveryId).toBe("next");
  ledger.reviewAnnotation({ ...owner, annotationId: rejected, verdict: "rejected" });
  ledger.reviewAnnotation({ ...owner, annotationId: iterate, verdict: "iterate" });
  expect(ledger.buildAdoptionContext("d")).toEqual([{ anchor, body: "换色", verdict: "confirmed" }, { anchor, body: "留白", verdict: "adopted" }]);
  expect(ledger.listAnnotations("next")).toEqual([]);
  expect(ledger.reviewAnnotation({ ...adopt, verdict: "iterate" }).adoptedInDeliveryId).toBeNull();
  expect(ledger.buildAdoptionContext("d")).toHaveLength(1);
  expect(db.prepare("SELECT decision FROM sf_audit WHERE target_id=? ORDER BY rowid").all(id).map(row => row.decision))
    .toEqual(["deny", "deny", "deny", "deny", "allow"]);
});

it("pins verified N1 bytes across replay, source changes, deletion and a new version", async () => {
  const { db, dir, path, ledger, add } = ledgerFixture();
  const sha = createHash("sha256").update("abcdef").digest("hex");
  const s = await ledger.captureDelivery("d");
  expect(s).toMatchObject({ originalSha256: sha, snapshotSha256: sha, blobPath: `artifacts/blobs/${sha.slice(0,2)}/${sha}`, sizeBytes: 6 });
  expect(await ledger.checkDrift("d")).toBe("current");
  add("copy", path); expect((await ledger.captureDelivery("copy")).blobPath).toBe(s.blobPath);
  writeFileSync(path, "ghijkl"); expect(await ledger.checkDrift("d")).toBe("changed");
  expect(await ledger.captureDelivery("d")).toEqual(s);
  add("new", path); expect((await ledger.captureDelivery("new")).snapshotSha256).not.toBe(sha);
  unlinkSync(path); expect(await ledger.checkDrift("d")).toBe("missing");
  expect(readFileSync(join(dir, s.blobPath), "utf8")).toBe("abcdef");
  expect(JSON.stringify(db.prepare("SELECT * FROM sf_artifact_snapshots").all())).not.toContain("one.png");
  expect(() => db.exec("UPDATE sf_artifact_snapshots SET size_bytes=7")).toThrow(/Immutable/);
  const note = { deliveryId: "d", snapshotSha256: sha, actor: "human:owner", body: "看这里", anchor: { kind: "point" as const, x: 0.2, y: 0.7 } };
  const id = ledger.addAnnotation(note);
  expect(() => ledger.addAnnotation({ ...note, deliveryId: "new" })).toThrow();
  expect(db.prepare("SELECT delivery_id FROM sf_artifact_annotations WHERE annotation_id=?").get(id)?.delivery_id).toBe("d");
  writeFileSync(join(dir, s.blobPath), "tamper");
  await expect(ledger.openBlob({ sha256: sha })).rejects.toThrow();
});

it("refuses unregistered, foreign, traversal and junction paths on both sides of the ledger", async () => {
  const { root, ledger, add } = ledgerFixture();
  const other = tempDir(); writeFileSync(join(other, "two.png"), "outside");
  symlinkSync(other, join(root, "linked"), "junction");
  add("link", join(root, "linked", "two.png")); add("other", join(other, "two.png")); add("dots", `${root}/../project/one.png`);
  for (const id of ["unknown", "link", "other", "dots"]) await expect(ledger.captureDelivery(id)).rejects.toThrow();
  const f = ledgerFixture(); symlinkSync(other, join(f.dir, "artifacts"), "junction");
  await expect(f.ledger.captureDelivery("d")).rejects.toThrow();
  expect(readdirSync(other)).toEqual(["two.png"]);
});

import { Writable } from "node:stream";
import { handleN1FileStream } from "../src/host/routes/n1-file-stream.ts";
import { createArtifactHttpHandler } from "../src/host/routes/artifact-routes.ts";

it("seeks a large file, rechecks replaced bytes, and captures an empty text version", async () => {
  const { dir, path, root, ledger, add } = ledgerFixture();
  const bytes = Buffer.alloc(MAX_PARSE_BYTES + 1); bytes[bytes.length - 1] = 112;
  writeFileSync(path, bytes);
  const saved = await ledger.captureDelivery("d");
  expect(saved.summary).toMatchObject({ kind: "oversize", status: "degraded" });
  const disk = join(dir, saved.blobPath);
  const file = await ledger.openBlob({ deliveryId: "d" });
  const last = Buffer.alloc(1);
  try { await file.handle.read(last, 0, 1, file.size - 1); } finally { await file.handle.close(); }
  expect(last[0]).toBe(112);
  bytes[0] = 1;
  const prior = statSync(disk); writeFileSync(disk, bytes); utimesSync(disk, prior.atime, prior.mtime);
  await expect(ledger.openBlob({ deliveryId: "d" })).rejects.toThrow();
  const text = join(root, "zero.txt"); writeFileSync(text, ""); add("zero", text);
  expect(await ledger.captureDelivery("zero")).toMatchObject({ sizeBytes: 0, summary: { kind: "text", status: "ok" } });
});

it.each(["n1", "v3"])("%s reads registered immutable bytes with strict ranges and owner checks", async endpoint => {
  const { db, dir, path, ledger } = ledgerFixture(false);
  async function get(query: string, range?: string, owner = true) {
    const chunks: Buffer[] = [], headers: Record<string, string> = {};
    let status = 0;
    const res = Object.assign(new Writable({ write(chunk, _, done) { chunks.push(Buffer.from(chunk)); done(); } }), {
      writeHead(code: number, h: Record<string, string> = {}) {
        status = code;
        for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
      },
    });
    const req = { method: "GET", headers: { range }, url: `/superfish/api/v3/artifacts/blob?${query}` };
    if (endpoint === "v3") {
      const handler = createArtifactHttpHandler({ db, mediaDir: join(dir, "seed-media"), authorizeWrite: () => owner });
      await handler(req as never, res as never);
    } else await handleN1FileStream({ method: "GET", subpath: "/n1/file", sp: new URLSearchParams(query), req, res,
      deps: { controlDb: db, dataDir: dir }, requireOwner() { if (!owner) { status = 403; res.end(); } return owner; } } as never);
    return { status, headers, body: Buffer.concat(chunks).toString() };
  }
  const notReady = await get("deliveryId=d");
  expect(notReady.status).toBe(503);
  expect(JSON.parse(notReady.body).error.code).toBe("ARTIFACT_LEDGER_NOT_READY");
  if (endpoint === "n1") {
    expect(await get(`path=${encodeURIComponent(path)}`)).toMatchObject({ status: 200, body: "abcdef" });
  }
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sf_artifact_snapshots'").get()).toBeUndefined();
  ensureArtifactLedgerSchema(db);
  const { snapshotSha256: sha } = await ledger.captureDelivery("d");
  writeFileSync(path, "changed");
  expect(await get("deliveryId=d")).toMatchObject({ status: 200, body: "abcdef" });
  unlinkSync(path);
  expect(await get(`blob=${sha}`, "bytes=2-4")).toMatchObject({ status: 206, body: "cde", headers: {
    "content-range": "bytes 2-4/6", "content-length": "3", "content-type": "image/png", "accept-ranges": "bytes" } });
  for (const range of ["bytes=-2", "bytes=4-", "bytes=4-99"]) expect((await get("deliveryId=d", range)).body).toBe("ef");
  for (const range of ["bytes=-", "bytes=-0", "bytes=6-", "bytes=4-3", "bytes=0-1,4-5", "other", "bytes=2-X"]) {
    expect(await get("deliveryId=d", range)).toMatchObject({ status: 416, headers: { "content-range": "bytes */6" } });
  }
  expect((await get("deliveryId=d", undefined, false)).status).toBe(403);
  expect((await get(`blob=${"a".repeat(64)}`)).status).toBe(404);
  expect((await get("blob=../file")).status).toBe(400);
  expect((await get("deliveryId=d&path=other")).status).toBe(400);
  expect((await get("deliveryId=missing")).status).toBe(404);
});
