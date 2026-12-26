import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { BackupRestoreService, createBackupOrchestrator } from "../src/app/storage/index.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { contentHash } from "../src/domain/hashing.ts";
import { BACKUP_RESTORE_ROUTE_PREFIX, createBackupRestoreRouter } from "../src/host/routes/backup-restore-routes.ts";
import { inspectSnapshotFile, type BackupManifest, type CreateBackupResult } from "../src/storage/backup-restore-service.ts";
import { PathGovernanceService } from "../src/storage/path-governance-service.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sf-w1e-"));
  const dataDir = join(root, "data");
  const open = () => SqliteStorage.open({ dataDir, memoryAccessRetention: false });
  let store: SqliteStorage;
  onTestFinished(() => {
    store?.close();
    if (dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith("sf-w1e-")) throw new Error("Unexpected fixture root");
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  store = open();
  return { root, dataDir, get store() { return store; }, reopen() { store.close(); store = open(); } };
}

const grid = { actor: "test", onBehalfOf: "human:owner", recordedBy: "vitest", delegationRef: "fixture:w1e" };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const asset = "attachments/图纸/样本.bin";
const files = new Map([["docs/project/goal.md", Buffer.from("回读文档\r\n")],
  [asset, Buffer.from([0, 255, 13, 10])], ["settings.json", Buffer.from('{"language":"zh"}')]]);

function backupFixture() {
  const { store, root, dataDir } = fixture();
  const sandbox = join(root, "sandbox");
  mkdirSync(sandbox);
  for (const [name, bytes] of files) {
    mkdirSync(dirname(join(dataDir, name)), { recursive: true });
    writeFileSync(join(dataDir, name), bytes);
  }
  writeFileSync(join(dataDir, "docs/skip.tmp"), "temporary");
  const subject = { kind: "project", id: "p" };
  const events = [1, 2, 3].map(n => store.appendEvent({ type: "w1e.test", actor: { kind: "human", id: "owner" },
    subject, refs: [subject], payload: { n }, traceId: `trace-${n}` }));
  const adapter = createBackupOrchestrator(store);
  const route = createBackupRestoreRouter({ backups: new BackupRestoreService({ db: store.controlDb }),
    paths: new PathGovernanceService(store.controlDb), allowRoots: [sandbox] });
  const post = (suffix: string, body: Record<string, unknown>, isOwner = true) =>
    route({ method: "POST", path: `${BACKUP_RESTORE_ROUTE_PREFIX}/backups${suffix}`, body, isOwner });
  return { store, root, dataDir, sandbox, adapter, post, tail: events[2] };
}

// Only call on a disposable copy. Re-sealing the physical metadata leaves the chain walk as the deciding check.
function breakChain(dir: string, phase: "sealed" | "staging" = "sealed") {
  const file = join(dir, "control.sqlite"), db = openSqlite(file);
  try {
    const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE name='trg_sf_events_no_delete'").get()!.sql;
    db.exec(`DROP TRIGGER trg_sf_events_no_delete; DELETE FROM sf_event_refs WHERE event_seq=2;
      DELETE FROM sf_events WHERE seq=2; ${trigger};`);
    if (phase === "staging") return; // Keep WAL: changing the journal would independently fail the smoke check.
    db.exec("PRAGMA journal_mode=DELETE");
  } finally { db.close(); }
  const path = join(dir, "manifest.json");
  const manifest: BackupManifest = JSON.parse(readFileSync(path, "utf8"));
  const { sizeBytes, sha256, tableCounts, integrityOk, foreignKeyViolations } = inspectSnapshotFile(file);
  expect([integrityOk, foreignKeyViolations, tableCounts.sf_events]).toEqual([true, 0, 2]);
  Object.assign(manifest.files.find(f => f.kind === "control")!, { sizeBytes, size: sizeBytes, sha256, tableCounts });
  Object.assign(manifest.databases.control, { rowCounts: tableCounts });
  writeFileSync(path, JSON.stringify(manifest));
}

describe("W1-E D5 · 真实备份与隔离恢复", () => {
  it("来源含空子目录仍自动备份三库、文档、附件和配置，清单与账本逐字节一致", async () => {
    const { adapter, store, tail, dataDir } = backupFixture();
    mkdirSync(join(dataDir, "docs/empty-sub"));
    const { backupDir, backupId, manifest } = await adapter.runBackup(grid);
    expect(adapter.service.verifyBackup(backupDir).ok).toBe(true);
    const raw = readFileSync(join(backupDir, "manifest.json"));
    expect(JSON.parse(raw.toString())).toEqual(manifest);
    expect(adapter.listBackups()).toEqual([manifest]);
    expect(manifest).toMatchObject({ formatTag: "sf-backup-v1", formatVersion: 1, backupId,
      databases: { control: { eventsMaxSeq: 3, eventsTailHash: tail.hash, rowCounts: { sf_events: 3 } } } });
    expect(manifest.files.map(f => f.relPath).sort()).toEqual(["control.sqlite", "memory.sqlite", "corpus.sqlite", ...files.keys()].sort());
    for (const f of manifest.files) {
      const bytes = readFileSync(join(backupDir, f.relPath));
      expect(f).toMatchObject({ sha256: sha(bytes), size: bytes.length, sizeBytes: bytes.length });
      if (f.kind === "asset") expect(bytes).toEqual(files.get(f.relPath));
      else expect(manifest.databases[f.kind].migrationsCount).toBeGreaterThan(0);
    }
    expect(store.controlDb.prepare("SELECT backup_id,manifest_sha256 FROM sf_backup_runs").all())
      .toEqual([{ backup_id: backupId, manifest_sha256: sha(raw) }]);
  });

  it("拒绝缺少业务版本的库，不发布、不写成功账本", async () => {
    const { adapter, store, dataDir } = backupFixture();
    store.memoryDb.exec("PRAGMA user_version=0");
    await expect(adapter.runBackup(grid)).rejects.toMatchObject({ code: "INVALID_SOURCES" });
    expect(readdirSync(join(dataDir, "backups"))).toEqual([]);
    expect(store.controlDb.prepare("SELECT backup_id FROM sf_backup_runs").all()).toEqual([]);
  });

  it("keepLast=0 也只轮转完整备份，保留额外文件、空目录和手工目录", async () => {
    const { adapter, dataDir } = backupFixture();
    const root = join(dataDir, "backups");
    const a = await adapter.runBackup(grid), b = await adapter.runBackup(grid), c = await adapter.runBackup(grid);
    const manual = join(root, "manual"), extra = join(a.backupDir, "笔记.txt"), empty = join(b.backupDir, "留空");
    mkdirSync(manual); mkdirSync(empty); writeFileSync(extra, "keep");
    expect(adapter.service.verifyBackup(a.backupDir)).toMatchObject({ ok: false, mismatches: ["unexpected_backup_files"] });
    expect(adapter.service.verifyBackup(b.backupDir)).toMatchObject({ ok: true, mismatches: [] });
    writeFileSync(join(manual, "manifest.json"), JSON.stringify(a.manifest));
    const result = adapter.pruneBackups(root, 0);
    expect(result.deleted).toEqual([c.backupDir]);
    expect(result.skipped.sort()).toEqual([manual, a.backupDir, b.backupDir].sort());
    expect(readFileSync(extra, "utf8")).toBe("keep");
    expect(readdirSync(empty)).toEqual([]);
    for (const dir of [manual, a.backupDir, b.backupDir]) expect(existsSync(join(dir, "manifest.json"))).toBe(true);
    expect(existsSync(c.backupDir)).toBe(false);
  });

  it("POST 创建与恢复均要求 owner；区分参数、目录授权和非空冲突，成功时三判据全绿", async () => {
    const { post, root, sandbox, adapter } = backupFixture();
    const restore = "/restore-sandbox", targetDir = join(sandbox, "good");
    const denied = (status: number, code: string) => ({ status, body: { ok: false, error: { code } } });
    expect(await post("", grid, false)).toMatchObject(denied(403, "OWNER_REQUIRED"));
    expect(await post("", {})).toMatchObject(denied(400, "FOUR_GRID_REQUIRED"));
    expect(await post("", { ...grid, sources: [] })).toMatchObject(denied(400, "BAD_REQUEST"));
    expect(adapter.listBackups()).toEqual([]);
    const created = await post("", grid);
    expect(created).toMatchObject({ status: 200, body: { ok: true, error: null } });
    const { backupDir } = created.body.data as CreateBackupResult;
    expect(await post(restore, { backupDir, targetDir }, false)).toMatchObject(denied(403, "OWNER_REQUIRED"));
    expect(await post(restore, { backupDir })).toMatchObject(denied(400, "BAD_REQUEST"));
    expect(await post(restore, { backupDir, targetDir: join(root, "outside") })).toMatchObject(denied(403, "TARGET_DIR_FORBIDDEN"));
    expect(existsSync(targetDir)).toBe(false);
    const ok = await post(restore, { backupDir, targetDir });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, data: { ok: true, replayed: true,
      criteria: [1, 2, 3].map(criterion => ({ criterion, ok: true })) } } });
    expect(await post(restore, { backupDir, targetDir })).toMatchObject(denied(409, "TARGET_DIR_NOT_EMPTY"));
    for (const [name, bytes] of files) expect(readFileSync(join(targetDir, name))).toEqual(bytes);
  });

  it("自定义回调不能替代内置重放：沙箱三库版本被修复，源备份不变", async () => {
    const { adapter, sandbox } = backupFixture();
    const { backupDir, manifest } = await adapter.runBackup(grid);
    const seen: string[] = [];
    const report = await adapter.service.restoreToSandbox(backupDir, sandbox, { replayMigrations(file, kind) {
      seen.push(kind);
      const db = openSqlite(file);
      try { db.exec("PRAGMA user_version=0"); } finally { db.close(); }
    } });
    expect(report).toMatchObject({ ok: true, replayed: true });
    expect(seen.sort()).toEqual(["control", "corpus", "memory"]);
    for (const kind of ["control", "memory", "corpus"] as const) {
      expect(inspectSnapshotFile(join(sandbox, `${kind}.sqlite`)).userVersion).toBe(manifest.databases[kind].userVersion);
    }
    expect(adapter.service.verifyBackup(backupDir).ok).toBe(true);
  });

  it.each(["event", "asset"])("末库重放期间 %s 变化：重新检查前库与附件，且不发布", async change => {
    const { adapter, sandbox } = backupFixture();
    const { backupDir } = await adapter.runBackup(grid);
    const report = await adapter.service.restoreToSandbox(backupDir, sandbox, { replayMigrations(file, kind) {
      if (kind !== "corpus") return;
      if (change === "event") breakChain(dirname(file), "staging");
      else writeFileSync(join(dirname(file), asset), "changed");
    } });
    expect(report).toMatchObject({ ok: false, code: "VERIFY_FAILED", replayed: true });
    expect(report.criteria.map(c => c.ok)).toEqual([true, change !== "event", change !== "asset"]);
    if (change === "event") expect(report.criteria[1].detailZh).toContain("post_replay_count:control");
    else expect(report.criteria[2].detailZh).toBe("asset_reopen_mismatch");
    expect(readdirSync(sandbox)).toEqual([]);
  });

  it.each([
    ["字节损坏", 1, "sha256_mismatch:corpus"], ["事件断链", 2, "event_chain:firstBrokenSeq=3"],
    ["唯一附件丢失", 1, "file_missing:asset"],
  ] as const)("%s：定位到判据 %i，拒绝重放与发布", async (name, criterion, reason) => {
    const { adapter, post, root, sandbox } = backupFixture();
    const { backupDir } = await adapter.runBackup(grid);
    const copy = join(root, "damaged"), targetDir = join(sandbox, "unpublished");
    cpSync(backupDir, copy, { recursive: true });
    if (name === "字节损坏") {
      const path = join(copy, "corpus.sqlite"), bytes = readFileSync(path);
      bytes[bytes.length - 1] ^= 1;
      writeFileSync(path, bytes);
    } else if (name === "事件断链") breakChain(copy);
    else unlinkSync(join(copy, asset));
    const response = await post("/restore-sandbox", { backupDir: copy, targetDir });
    expect(response).toMatchObject({ status: 409, body: { ok: false, error: { code: "VERIFY_FAILED" }, data: {
      ok: false, replayed: false, mismatches: expect.arrayContaining([reason]),
      criteria: [{ ok: criterion === 2 }, { ok: false }, { ok: false }],
    } } });
    expect(existsSync(targetDir)).toBe(false);
    expect(adapter.service.verifyBackup(backupDir).ok).toBe(true);
  });
});

const marker = "qforgetwoneprobe";
const input = (title: string, body = `${marker} ${title}`) => ({ title, body, kind: "lesson", scopeKind: "project",
  scopeId: "p", createdByKind: "human", createdById: "owner" } as const);
function unwrap<T>(result: { ok: true; data: T } | { ok: false; message: string }): T {
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

function memoryFixture() {
  const rig = fixture(), { store } = rig;
  const now = new Date().toISOString();
  store.controlDb.prepare(`INSERT INTO sf_bots(bot_id,name,scope_kind,scope_id,created_at)
    VALUES ('bot','probe','project','p',?)`).run(now);
  const [a, b, c, d, peer] = ["A", "B", "C", "D", "peer"].map(name => {
    const result = store.writeMemory(name === "peer" ? input(name, "keep") : input(name));
    if (!result.ok) throw new Error(result.message);
    return result.entry.entryId;
  });
  for (const [fromEntryId, toEntryId, rel] of [[a,b,"derived_from"], [b,c,"caused_by"], [c,d,"part_of"],
    [d,b,"derived_from"], [a,peer,"related"], [peer,a,"derived_from"]] as const) {
    expect(store.linkMemories({ fromEntryId, toEntryId, rel, createdBy: "owner" })).toMatchObject({ ok: true, created: true });
  }
  const propose = store.memoryDb.prepare(`INSERT INTO mem_admissions
    (proposal_id,scope_id,kind,title,body,content_hash,proposed_by,proposed_at,ready_state,source_refs_json)
    VALUES (?,'p','lesson',?,?,?,'bot',?,'ready',?)`);
  for (const [id, ref, text] of [["direct", { kind: "memory", id: a }, marker], ["leaf", `memory:${d}`, marker],
    ["different", `${a}x`, "keep"], ["otherKind", { kind: "document", id: a }, "keep"]] as const) {
    propose.run(id, id, text, contentHash(id, text), now, JSON.stringify([ref]));
  }
  const forget = () => new SuperfishEngine(rig.store).forgetMemory(a, "Q13", "owner", { actorKind: "human", humanApprovalVerified: true });
  return { rig, a, children: [b, c, d], peer, forget };
}

function checkFaces(store: SqliteStorage, id: string, forgotten: boolean) {
  const engine = new SuperfishEngine(store);
  const search = unwrap(engine.searchFederated({ query: marker, caller: "human", includeCorpus: false }));
  expect(search.warnings ?? []).toEqual([]);
  const faces = {
    list: unwrap(engine.listMemories()), search: search.hits, // The top-level query echoes the marker even on a miss.
    inject: unwrap(engine.assembleInjectContext({ botId: "bot", projectId: "p", recordAccess: false })),
    detail: unwrap(engine.getMemoryDetail(id)), admissions: store.listReadyProposalsByProposer("bot"),
  };
  for (const [face, value] of Object.entries(faces)) {
    expect(JSON.stringify(value).includes(marker), face).toBe(!forgotten);
  }
  for (const table of ["mem_fts", "mem_chunk_fts"]) {
    const indexed = store.memoryDb.prepare(`SELECT DISTINCT entry_id FROM ${table} ORDER BY entry_id`).all();
    const active = store.memoryDb.prepare("SELECT entry_id FROM mem_entries WHERE status='active' ORDER BY entry_id").all();
    expect(indexed, table).toEqual(active);
    expect(indexed, table).toHaveLength(forgotten ? 1 : 5);
  }
  if (forgotten) {
    expect(search.hits).toEqual([]);
    expect(unwrap(engine.searchFederated({ query: marker, caller: "ai", includeCorpus: false })).hits).toEqual([]);
    expect(faces.admissions.map(p => p.proposalId).sort()).toEqual(["different", "otherKind"]);
  }
}

describe("W1-E Q13 · 永久遗忘", () => {
  it("最后一笔墓碑写入异常，生命周期、双索引、边、待审和控制库镜像全回滚", () => {
    const { rig: { store }, a, forget } = memoryFixture();
    checkFaces(store, a, false);
    const snapshot = () => ["mem_entries", "mem_fts", "mem_chunk_fts", "mem_links", "mem_admissions", "mem_tombstones"]
      .map(table => store.memoryDb.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all())
      .concat([store.controlDb.prepare("SELECT * FROM sf_memory_refs ORDER BY memory_id").all()]);
    const before = snapshot();
    store.memoryDb.exec(`CREATE TEMP TRIGGER abort_forget BEFORE INSERT ON mem_tombstones
      BEGIN SELECT RAISE(ABORT,'rollback_w1e'); END;`);
    expect(forget()).toMatchObject({ ok: false, message: expect.stringContaining("rollback_w1e") });
    expect(snapshot()).toEqual(before);
    checkFaces(store, a, false);
  });

  it("五面从命中到零命中，环内依赖级联而同域无关项保留；重开后仍不可复活", () => {
    const { rig, a, children, peer, forget } = memoryFixture();
    checkFaces(rig.store, a, false);
    const receipt = unwrap(forget());
    expect(receipt.ftsRowsDeleted).toBeGreaterThanOrEqual(8);
    expect(receipt.linksRemoved).toBeGreaterThanOrEqual(6);
    for (const reopen of [false, true]) {
      if (reopen) rig.reopen();
      const { store } = rig;
      checkFaces(store, a, true);
      for (const id of [a, ...children]) {
        expect(store.getMemoryDetail(id)).toMatchObject({ status: id === a ? "forgotten" : "deprecated",
          title: "", body: "", tags: [], sourceRefs: [], aiVisible: false });
        expect(store.setMemoryAiVisible(id, true)).toBeNull();
      }
      expect(store.getMemoryDetail(peer)).toMatchObject({ status: "active", body: "keep", aiVisible: true });
      expect(store.memoryDb.prepare("SELECT entry_id FROM mem_tombstones").all()).toEqual([{ entry_id: a }]);
      expect(store.memoryDb.prepare("SELECT * FROM mem_links").all()).toEqual([]);
      expect(store.memoryDb.prepare(`SELECT proposal_id FROM mem_admissions WHERE status='rejected' AND ready_state='decided'
        AND admission_note='SOURCE_FORGOTTEN' AND decided_by='owner' ORDER BY proposal_id`).all())
        .toEqual([{ proposal_id: "direct" }, { proposal_id: "leaf" }]);
      const blocked = { ok: false, code: "MEM_TOMBSTONED" };
      expect(store.writeMemory(input("A"))).toMatchObject(blocked);
      expect(store.writeMemory({ ...input("new"), sourceRefs: [`memory:${children[2]}`] })).toMatchObject(blocked);
      expect(store.writeMemory({ ...input("replace"), supersedesEntryId: a })).toMatchObject(blocked);
    }
  });
});
