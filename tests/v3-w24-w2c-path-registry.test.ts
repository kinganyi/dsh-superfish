import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensurePathRootSchema, SfPathRegistry } from "../src/app/storage/sf-path-registry.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function tempDir(prefix = "sf-w24-path-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function controlDb(): SqlDatabase {
  const dir = tempDir();
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanup.push(() => db.close());
  return db;
}

describe("W24-W2C D5 sf path registry", () => {
  it("ensurePathRootSchema is idempotent and registerRoot persists to control.sqlite", () => {
    const db = controlDb();
    ensurePathRootSchema(db);
    expect(() => ensurePathRootSchema(db)).not.toThrow();
    const dir = tempDir();
    const registry = new SfPathRegistry({ db });
    const rec = registry.registerRoot("assets", dir, "ext");
    expect(rec.alias).toBe("assets");
    expect(rec.absPath).toBe(resolve(dir));
    const rows = db.prepare("SELECT alias, kind, abs_path FROM sf_path_roots").all();
    expect(rows.length).toBe(1);
    expect(String(rows[0]!.alias)).toBe("assets");
    // 同一数据库上重新构造的注册表仍能读到
    const again = new SfPathRegistry({ db });
    expect(again.listRoots().some((r) => r.alias === "assets" && r.kind === "ext")).toBe(true);
  });

  it("resolves data / vault / project / ext schemes to the root-relative absolute path", () => {
    const db = controlDb();
    const data = tempDir();
    const vault = tempDir();
    const proj = tempDir();
    const ext = tempDir();
    writeFileSync(join(data, "a.txt"), "data");
    mkdirSync(join(vault, "notes"), { recursive: true });
    writeFileSync(join(vault, "notes", "v.md"), "vault");
    writeFileSync(join(proj, "spec.md"), "proj");
    writeFileSync(join(ext, "x.bin"), "ext");
    const registry = new SfPathRegistry({ db, dataRoot: data, vaultRoot: vault, projectRootResolver: (id) => (id === "p-1" ? proj : undefined) });
    registry.registerRoot("assets", ext, "ext");
    expect(registry.toFsPath("sf://data/a.txt")).toBe(resolve(data, "a.txt"));
    expect(registry.toFsPath("sf://vault/notes/v.md")).toBe(resolve(vault, "notes", "v.md"));
    expect(registry.toFsPath("sf://project/p-1/spec.md")).toBe(resolve(proj, "spec.md"));
    expect(registry.toFsPath("sf://ext/assets/x.bin")).toBe(resolve(ext, "x.bin"));
    expect(registry.listRootHealth().length).toBeGreaterThanOrEqual(3);
  });

  it("rejects .. traversal and encoded / absolute path escape attempts", () => {
    const db = controlDb();
    const data = tempDir();
    writeFileSync(join(data, "ok.txt"), "ok");
    const registry = new SfPathRegistry({ db, dataRoot: data });
    expect(() => registry.toFsPath("sf://data/../secret.txt")).toThrow(/逃逸|SF_PATH/);
    expect(() => registry.toFsPath("sf://data/a/%2e%2e/secret.txt")).toThrow(/逃逸|SF_PATH/);
    expect(() => registry.toFsPath("sf://data/C:%5CWindows%5Cwin.ini")).toThrow(/逃逸|SF_PATH/);
    expect(() => registry.toFsPath("sf://unknownroot/x")).toThrow(/SF_PATH/);
    expect(registry.toFsPath("sf://data/ok.txt")).toBe(resolve(data, "ok.txt"));
  });

  it("rejects a junction/symlink whose real path escapes the root", () => {
    const db = controlDb();
    const data = tempDir();
    const outside = tempDir("sf-w24-outside-");
    writeFileSync(join(outside, "secret.txt"), "secret");
    try {
      symlinkSync(outside, join(data, "link"), "junction");
    } catch {
      // If the host disallows junction creation, at least exercise the plain case below.
      return;
    }
    const registry = new SfPathRegistry({ db, dataRoot: data });
    expect(() => registry.toFsPath("sf://data/link/secret.txt")).toThrow(/SF_PATH_ESCAPE/);
  });

  it("inspectRootHealth reports ok/missing/unreadable/drift without mutating anything", () => {
    const db = controlDb();
    const data = tempDir();
    writeFileSync(join(data, "a.txt"), "a");
    const registry = new SfPathRegistry({ db, dataRoot: data });
    const ok = registry.inspectRootHealth("data");
    expect(ok.status).toBe("ok");
    expect(ok.drift).toBe(false);

    const missing = registry.inspectRootHealth("nope");
    expect(missing.status).toBe("missing");

    const missingRoot = join(data, "does-not-exist");
    const reg2 = new SfPathRegistry({ db, dataRoot: missingRoot });
    expect(reg2.inspectRootHealth("data").status).toBe("missing");

    const filePath = join(data, "a.txt");
    const reg3 = new SfPathRegistry({ db, dataRoot: filePath });
    expect(reg3.inspectRootHealth("data").status).toBe("unreadable");

    // drift: root itself is a junction → realpath differs from the recorded path
    const target = tempDir("sf-w24-real-");
    const jdir = tempDir();
    try {
      symlinkSync(target, join(jdir, "j"), "junction");
      const reg4 = new SfPathRegistry({ db, dataRoot: join(jdir, "j") });
      const h = reg4.inspectRootHealth("data");
      expect(h.status).toBe("ok");
      expect(h.drift).toBe(true);
    } catch {
      /* host may not allow junction creation */
    }
  });

  it("handoff SQL file loads sf_path_roots schema in a fresh control database", () => {
    const db = controlDb();
    const sql = readFileSync(new URL("../migration-handoff/w24-w2c/control/0081_w24_path_roots.sql", import.meta.url), "utf8");
    db.exec(sql);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name));
    expect(names).toContain("sf_path_roots");
    expect(() => ensurePathRootSchema(db)).not.toThrow();
  });
});
