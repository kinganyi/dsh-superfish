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
