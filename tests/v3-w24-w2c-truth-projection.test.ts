import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureTruthSchema, truthContentHash } from "../src/storage/w24-truth-store.ts";
import { TruthProjectionService } from "../src/app/truth/truth-projection-service.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function tempDb(): SqlDatabase {
  const dir = mkdtempSync(join(tmpdir(), "sf-w24-truth-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const db = openSqlite(join(dir, "memory.sqlite"));
  cleanup.push(() => db.close());
  return db;
}

function names(db: SqlDatabase): string[] {
  return db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((r) => String(r.name));
}

describe("W24-W2C Q11 truth projection schema", () => {
  it("ensureTruthSchema is idempotent and creates three tables plus FTS", () => {
    const db = tempDb();
    ensureTruthSchema(db);
    expect(() => ensureTruthSchema(db)).not.toThrow();
    const ns = names(db);
    for (const n of ["truth_objects", "truth_versions", "truth_source_refs", "truth_fts"]) expect(ns).toContain(n);
    const cols = db.prepare("PRAGMA table_info(truth_objects)").all().map((r) => String(r.name));
    expect(cols).toEqual(expect.arrayContaining(["id", "object_kind", "canonical_key", "lifecycle_state", "current_version", "created_at", "updated_at"]));
    const versionCols = db.prepare("PRAGMA table_info(truth_versions)").all().map((r) => String(r.name));
    expect(versionCols).toEqual(expect.arrayContaining(["object_id", "version", "content_hash", "title", "body_text", "source_ref_json", "created_at"]));
  });

  it("the handoff SQL file executes on a fresh database and matches the in-code schema surface", () => {
    const db = tempDb();
    const sql = readFileSync(new URL("../migration-handoff/w24-w2c/memory/0010_w24_truth_projection.sql", import.meta.url), "utf8");
    db.exec(sql);
    expect(names(db)).toEqual(expect.arrayContaining(["truth_objects", "truth_versions", "truth_source_refs", "truth_fts"]));
    expect(() => ensureTruthSchema(db)).not.toThrow();
  });
});

describe("W24-W2C truth projection service", () => {
  it("projectMemory is idempotent: same content hash adds no version; changed content bumps current_version", () => {
    const db = tempDb();
    const svc = new TruthProjectionService({ db });
    const entry = { entry_id: "mem-1", title: "部署说明", body: "项目部署在服务器 /opt/app 下。", scope_kind: "project", scope_id: "p1" };
    const first = svc.projectMemory(entry);
    expect(first.action).toBe("added");
    expect(first.version).toBe(1);
    expect(first.contentHash).toBe(truthContentHash(entry.title, entry.body));
    expect(svc.projectMemory(entry).action).toBe("unchanged");
    expect(svc.getTruthDetail("memory:mem-1")?.versions.length).toBe(1);

    const changed = svc.projectMemory({ ...entry, body: "改版说明：镜像存放在 registry 内。" });
    expect(changed.action).toBe("updated");
    expect(changed.version).toBe(2);
    const detail = svc.getTruthDetail("memory:mem-1");
    expect(detail?.currentVersion).toBe(2);
    expect(detail?.versions.length).toBe(2);
    expect(detail?.bodyText).toContain("registry");
    expect(svc.searchTruth("镜像存放").length).toBe(1);
    expect(svc.searchTruth("opt/app").length).toBe(0);
  });

  it("projectVaultDoc works and records source refs", () => {
    const db = tempDb();
    const svc = new TruthProjectionService({ db });
    const res = svc.projectVaultDoc({ doc_id: "doc-9", title: "架构约束", body_text: "统一真相的第一阶段约束。", rel_path: "docs/arch.md" });
    expect(res.action).toBe("added");
    const detail = svc.getTruthDetail("vault:doc-9");
    expect(detail?.objectKind).toBe("vault_doc");
    expect(detail?.sourceRefs[0]?.sourceKind).toBe("vault");
    expect(detail?.sourceRefs[0]?.locator).toBe("docs/arch.md");
    expect(detail?.sourceRefJson).toContain("doc-9");
  });

  it("searchTruth handles Chinese via bigram FTS and never overflows MAX_EXPR_DEPTH on huge queries", () => {
    const db = tempDb();
    const svc = new TruthProjectionService({ db });
    svc.projectMemory({ entry_id: "m-zh", title: "统一真相投影", body: "这里是中文检索的安全切分验证文本。" });
    const hits = svc.searchTruth("统一真相");
    expect(hits.length).toBe(1);
    expect(hits[0]?.canonicalKey).toBe("memory:m-zh");
    const huge = Array.from({ length: 600 }, (_, i) => `term${i}`).join(" ");
    expect(() => svc.searchTruth(huge)).not.toThrow();
    expect(svc.searchTruth(huge)).toEqual([]);
    const cjkHuge = Array.from({ length: 500 }, (_, i) => String.fromCharCode(0x4e00 + i)).join("");
    expect(() => svc.searchTruth(cjkHuge)).not.toThrow();
  });

  it("markForgotten yields zero hits in search/detail/list; markSuperseded is hidden from default search but traceable", () => {
    const db = tempDb();
    const svc = new TruthProjectionService({ db });
    svc.projectMemory({ entry_id: "m-forget", title: "机密路径", body: "临时密码路径不要泄露。" });
    svc.projectMemory({ entry_id: "m-super", title: "旧版规范", body: "旧版规范已被替代。" });

    const f = svc.markForgotten("memory:m-forget");
    expect(f.changed).toBe(true);
    expect(svc.getTruthDetail("memory:m-forget")).toBeNull();
    expect(svc.searchTruth("临时密码")).toEqual([]);
    expect(svc.listTruth().some((x) => x.canonicalKey === "memory:m-forget")).toBe(false);

    svc.markSuperseded("memory:m-super");
    expect(svc.searchTruth("旧版规范")).toEqual([]);
    expect(svc.searchTruth("旧版规范", { includeSuperseded: true }).length).toBe(1);
    expect(svc.getTruthDetail("memory:m-super")?.lifecycleState).toBe("superseded");
    expect(svc.listTruth().some((x) => x.canonicalKey === "memory:m-super")).toBe(false);
  });

  it("reconcile defaults to dryRun=true without writing; dryRun=false projects; re-run is idempotent", () => {
    const db = tempDb();
    const svc = new TruthProjectionService({ db });
    const memories = [{ entry_id: "a1", title: "构建命令", body: "npm run build 在每个包执行。" }];
    const docs = [{ doc_id: "d1", title: "需求说明", body: "这是需求说明文档。" }];

    const dry = svc.reconcile({ memories, docs });
    expect(dry.dryRun).toBe(true);
    expect(dry.added.length).toBe(2);
    expect(dry.updated.length).toBe(0);
    expect(dry.unchanged.length).toBe(0);
    expect(dry.toMarkSuperseded.length).toBe(0);
    expect(svc.listTruth().length).toBe(0);

    const applied = svc.reconcile({ memories, docs }, { dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.added.length).toBe(2);
    expect(svc.listTruth().length).toBe(2);

    const again = svc.reconcile({ memories, docs }, { dryRun: false });
    expect(again.added.length).toBe(0);
    expect(again.updated.length).toBe(0);
    expect(again.unchanged.length).toBe(2);

    const shrunk = svc.reconcile({ memories: [{ ...memories[0] }], docs: [] }, { dryRun: true });
    expect(shrunk.toMarkSuperseded.map((x) => x.canonicalKey)).toEqual(["vault:d1"]);
  });

  it("reconcile dryRun=false marks missing objects superseded and updates changed content", () => {
    const db = tempDb();
    const svc = new TruthProjectionService({ db });
    svc.reconcile({ memories: [{ entry_id: "m1", title: "旧标题", body: "旧正文" }], docs: [] }, { dryRun: false });
    const r = svc.reconcile({ memories: [{ entry_id: "m1", title: "新标题", body: "新正文" }], docs: [] }, { dryRun: false });
    expect(r.updated.map((x) => x.canonicalKey)).toEqual(["memory:m1"]);
    expect(svc.getTruthDetail("memory:m1")?.currentVersion).toBe(2);
    const r2 = svc.reconcile({ memories: [], docs: [] }, { dryRun: false });
    expect(r2.toMarkSuperseded.map((x) => x.canonicalKey)).toEqual(["memory:m1"]);
    expect(svc.searchTruth("新正文")).toEqual([]);
  });
});
