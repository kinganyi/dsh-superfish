/**
 * w4-bench — 孤儿作品记忆只读干跑脚本自测：
 *  - 临时 SQLite 夹具：已知孤儿/非孤儿/墓碑/非 artifact 等 → 精确只选目标行
 *  - 干跑前后文件字节哈希不变（证明零写入）
 *  - 子进程 --self-test 冒烟
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { auditOrphanMemories } from "../scripts/audit-orphan-memories.mjs";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } } });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sf-w4-orphan-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const memPath = join(root, "memory.sqlite"), ctlPath = join(root, "control.sqlite");
  const mem = new DatabaseSync(memPath), ctl = new DatabaseSync(ctlPath);
  ctl.exec("CREATE TABLE sf_projects(project_id TEXT, key TEXT, name TEXT, status TEXT)");
  ctl.prepare("INSERT INTO sf_projects VALUES (?,?,?,?)").run("prj_live", "live-key", "live", "active");
  mem.exec(`CREATE TABLE mem_entries(entry_id TEXT PRIMARY KEY, scope_kind TEXT, scope_id TEXT, kind TEXT, status TEXT,
    title TEXT, body TEXT, source_refs_json TEXT, tags_json TEXT, created_by_kind TEXT, created_by_id TEXT,
    created_at TEXT, updated_at TEXT, content_hash TEXT, confidence REAL)`);
  mem.exec("CREATE TABLE mem_tombstones(entry_id TEXT PRIMARY KEY)");
  const ins = mem.prepare("INSERT INTO mem_entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const add = (id: string, sk: string, sid: string, kind: string, st: string, title = "t") => ins.run(id, sk, sid, kind, st, title, "body", '["fish:X"]', "[]", "system", "system:test", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "hash-" + id, 0.9);
  add("orphan-a", "project", "prj_dead", "artifact", "active", "孤儿A");
  add("orphan-b", "project", "prj_dead", "artifact", "active", "孤儿B");
  add("live-id", "project", "prj_live", "artifact", "active");
  add("live-key", "project", "live-key", "artifact", "active");
  add("other-kind", "project", "prj_dead", "fact", "active");
  add("other-scope", "bot", "prj_dead", "artifact", "active");
  add("other-status", "project", "prj_dead", "artifact", "superseded");
  add("tomb", "project", "prj_dead", "artifact", "active");
  mem.prepare("INSERT INTO mem_tombstones VALUES (?)").run("tomb");
  mem.close(); ctl.close();
  return { root, memPath, ctlPath };
}

describe("w4-bench 孤儿作品记忆只读干跑自测", () => {
  it("精确选中 2 条孤儿（排除 live/其他 kind/其他 scope/非 active/墓碑）", () => {
    const { memPath, ctlPath } = fixture();
    const r = auditOrphanMemories({ memoryDbPath: memPath, controlDbPath: ctlPath, now: new Date("2026-12-27T00:00:00Z") });
    expect(r.summary.total).toBe(2);
    expect(r.items.map((x: any) => x.entryId).sort()).toEqual(["orphan-a", "orphan-b"]);
    expect(r.summary.byReason.deleted_project_id).toBe(2);
    expect(r.universe.artifactProjectActive).toBe(5); // 2 orphan + live-id + live-key + tomb（候选面含墓碑，判定另排除）
    expect(r.readOnlyProof.identical).toBe(true);
  });

  it("干跑前后文件字节哈希保持不变（零写入自证）", () => {
    const { memPath, ctlPath } = fixture();
    const h0 = createHash("sha256").update(readFileSync(memPath)).digest("hex");
    auditOrphanMemories({ memoryDbPath: memPath, controlDbPath: ctlPath });
    const h1 = createHash("sha256").update(readFileSync(memPath)).digest("hex");
    expect(h1).toBe(h0);
  });

  it("子进程 --self-test 冒烟 EXIT 0", () => {
    const r = spawnSync(process.execPath, ["scripts/audit-orphan-memories.mjs", "--self-test"], { cwd: process.cwd(), encoding: "utf8", timeout: 60000, windowsHide: true });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"selfTest":"PASS"');
  });
});
