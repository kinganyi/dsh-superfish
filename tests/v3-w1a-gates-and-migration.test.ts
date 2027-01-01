import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, readPragmaInt } from "../src/storage/sqlite-engine.ts";
import { checkSessionConflicts, seedV45 } from "../scripts/verify-3.0-migration-45-77.mjs";
import { compareInventory, inventory } from "../scripts/verify-vitest.mjs";
import { buildCatalog, checkRegistryDrift, SUITES } from "../scripts/verify-all.mjs";
import { resolveVitest } from "../scripts/toolchain.mjs";
import {
  checkMigrationFiles, expectedCounts, names, parseManifest, sqlTotal, versions,
} from "../scripts/lib/migration-manifest-check.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const migration = "verify-3.0-migration-45-77";
const scratch: string[] = [];
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w1a-"));
  scratch.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
});

function cli(script: string, args: string[] = [], cwd = root) {
  const result = spawnSync(process.execPath, [join(cwd, "scripts", `${script}.mjs`), ...args], {
    encoding: "utf8", cwd, timeout: 90_000,
    env: script === "verify-vitest" ? { ...process.env, DSH_VITEST: resolveVitest().entry } : process.env,
  });
  if (result.error) throw result.error;
  expect(result.signal).toBeNull();
  return result;
}

describe("W1-A | Vitest inventory and executed set", () => {
  it("independently enumerates both test suffixes and reports both directions of drift", () => {
    const files: string[] = inventory(root);
    const disk = readdirSync(join(root, "tests"), { recursive: true, encoding: "utf8", withFileTypes: true })
      .filter(entry => entry.isFile() && (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")))
      .map(entry => ({ name: join(entry.parentPath, entry.name) }))
      .filter(entry => !entry.name.split(sep).some(part => part === "node_modules" || part === ".git"));
    expect(files.some(f => f.endsWith(".test.ts"))).toBe(true);
    expect(files.some(f => f.endsWith(".test.tsx"))).toBe(true);
    expect(compareInventory(root, files, disk)).toEqual({ missing: [], unexpected: [] });
    expect(compareInventory(root, ["tests/a.test.ts", "tests/b.test.tsx"], [
      { name: join(root, "tests", "a.test.ts") }, { name: "tests/extra.spec.ts" },
    ])).toEqual({ missing: ["tests/b.test.tsx"], unexpected: ["tests/extra.spec.ts"] });
    expect(() => compareInventory(root, files, [...disk, disk[0]!])).toThrow(/duplicate result/);
  });

  it("really runs nested TSX: the same two-file inventory turns red on the intended assertion", () => {
    const dir = sandbox();
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "tests", "nested"), { recursive: true });
    for (const script of ["verify-vitest.mjs", "toolchain.mjs"]) {
      copyFileSync(join(root, "scripts", script), join(dir, "scripts", script));
    }
    const tsx = join(dir, "tests", "nested", "nested.test.tsx");
    const good = 'import { test, expect } from "vitest"; test("fixture", () => expect(1).toBe(1));';
    writeFileSync(join(dir, "tests", "plain.test.ts"), good);
    writeFileSync(tsx, good);
    const green = cli("verify-vitest", [], dir);
    expect(green.status, green.stderr).toBe(0);
    const matched = 'actual=2 {"missing":[],"unexpected":[]}';
    expect(green.stdout).toContain(matched);
    writeFileSync(tsx, 'import { test } from "vitest"; test("fixture", () => { throw new Error("W1A_TSX_WENT_RED"); });');
    const red = cli("verify-vitest", [], dir);
    expect(red.status).toBe(1);
    expect(red.stdout).toContain(matched);
    expect(red.stdout + red.stderr).toContain("W1A_TSX_WENT_RED");
  }, 120_000);
});

describe("W1-A | reviewed migration manifest", () => {
  it("checks all source filenames and distinguishes corpus row count from ceiling", () => {
    expect(expectedCounts).toEqual({ control: 83, memory: 11, corpus: 5 });
    expect(versions).toEqual({ control: 83, memory: 11, corpus: 6 });
    expect(sqlTotal).toBe(99);
    expect(names.corpus.map((s: string) => Number.parseInt(s, 10))).toEqual([1, 3, 4, 5, 6]);
    expect(names.control.slice(-2)).toEqual(["0082_v97_prompt_catalog.sql", "0083_v98_agent_links.sql"]);
    checkMigrationFiles(join(root, "src", "storage", "migrations"));
    const text = readFileSync(join(root, "scripts", "build-artifact-check.mjs"), "utf8");
    expect(() => parseManifest(text.replace("control/0077_", "control/0076_"))).toThrow(/duplicate, gap or unordered/);
    expect(() => parseManifest(text.replace("corpus/0003_", "corpus/0002_"))).toThrow(/duplicate, gap or unordered/);
    expect(() => parseManifest(text.replace("control/0083_", "control/0082_"))).toThrow(/duplicate, gap or unordered/);
    expect(() => parseManifest(text.replace('  "migrations/control/0083_v98_agent_links.sql",\n', "")))
      .toThrow(/manifest length/);
    expect(() => parseManifest(text.replace("requiredMigrations.length === 99", "requiredMigrations.length === 98")))
      .toThrow(/manifest length/);
  });
});

describe("W1-A | control migration rehearsal", () => {
  it("applies exactly 0046..0083 through the CLI and reports all objects, health and zero replays", () => {
    const control = cli(migration);
    expect(control.status, control.stderr).toBe(0);
    const summaries = control.stdout.split(/\r?\n/).filter(line => /^\d{4}_/.test(line));
    expect(summaries.map(line => line.split(" ")[0])).toEqual(names.control.slice(45));
    expect(summaries).toHaveLength(38);
    expect(summaries[5]).toContain("data:sf_audit");
    expect(summaries.find((line: string) => line.startsWith("0077_"))).toContain("+index:uq_sf_member_active_session");
    expect(summaries.find((line: string) => line.startsWith("0077_"))).toContain("-index:uq_sf_member_active_slot");
    expect(control.stdout).toContain("PASS v45->v83 applied=38 second.applied=0 verifyMigrations=ok integrity_check=ok foreign_key_check=0 migrations=38");
  }, 100_000);

  it("rejects each targeted mutation for its own reason, proving rollback of the complete 0048 file", () => {
    const proof = cli(migration, ["--self-test"]);
    expect(proof.status, proof.stderr).toBe(0);
    expect(proof.stdout).toContain("duplicate EXIT=1 S2_MIGRATION_CONFLICT_0077_DUP_SESSION");
    expect(proof.stdout).toContain("prealter EXIT=1 MIGRATION_PREALTER_MISMATCH: v48 sf_avatar_jobs.fencing_epoch rollback=ok");
    expect(proof.stdout).toContain("missing-where EXIT=1 MIGRATION_INDEX_MISMATCH_0077");
    expect(proof.stdout).toContain("missing-column EXIT=1 MIGRATION_INDEX_MISMATCH_0077");
    expect(proof.stdout).toContain("[self-test] PASS 4/4");
  }, 100_000);

  it("accepts a read-only cold input without creating sidecars or changing its permissions", () => {
    const dir = sandbox();
    const path = join(dir, "control.sqlite");
    const db = openSqlite(path);
    try {
      seedV45(db);
    } finally {
      db.close();
    }
    const original = readFileSync(path);
    expect(readdirSync(dir)).toEqual(["control.sqlite"]);
    chmodSync(path, 0o400);
    try {
      const mode = statSync(path).mode;
      const cold = cli(migration, ["--copy", path]);
      expect(cold.status, cold.stderr).toBe(0);
      expect(readdirSync(dir)).toEqual(["control.sqlite"]);
      expect(readFileSync(path).equals(original)).toBe(true);
      expect(statSync(path).mode).toBe(mode);
    } finally {
      chmodSync(path, 0o600);
    }
  }, 100_000);

  it("copies a live WAL, leaves the input untouched, and refuses a stale v45 ledger in that WAL", () => {
    const path = join(sandbox(), "control copy.sqlite");
    const db = openSqlite(path);
    try {
      seedV45(db);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");
      db.exec("ALTER TABLE sf_ai_tasks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)");
      const before = readFileSync(path);
      const wal = readFileSync(`${path}-wal`);
      expect(wal.length).toBeGreaterThan(0);
      const valid = cli(migration, ["--copy", path]);
      expect(valid.status, valid.stderr).toBe(0);
      expect(valid.stdout).toContain("PASS v45->v83");
      expect(readPragmaInt(db, "user_version")).toBe(45);
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(readFileSync(`${path}-wal`).equals(wal)).toBe(true);
      db.prepare("UPDATE sf_migrations SET checksum = ? WHERE version = 45").run("0".repeat(64));
      const bad = cli(migration, ["--copy", path]);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("ledger mismatch at v45");
      expect(readPragmaInt(db, "user_version")).toBe(45);
    } finally {
      db.close();
    }
  }, 100_000);

  it("does not silently substitute an empty baseline on invalid input", () => {
    const absent = join(sandbox(), "not-here.sqlite");
    expect(cli(migration, ["--copy", absent]).status).toBe(1);
    expect(existsSync(absent)).toBe(false);
    expect(cli(migration, ["--copy"]).stderr).toContain("usage:");
    expect(cli(migration, ["--self-test", "--copy", absent]).stderr).toContain("usage:");
  }, 30_000);

  it("only blocks duplicate non-null active sessions within a single project", () => {
    const db = openSqlite(":memory:");
    try {
      db.exec(`CREATE TABLE sf_project_memberships(project_id TEXT, session_uid TEXT, status TEXT);
        INSERT INTO sf_project_memberships VALUES
          ('p', NULL, 'active'), ('p', NULL, 'active'), ('p', 's', 'active'),
          ('p', 's', 'inactive'), ('other', 's', 'active');`);
      expect(() => checkSessionConflicts(db)).not.toThrow();
      db.exec("INSERT INTO sf_project_memberships VALUES ('p', 's', 'active')");
      expect(() => checkSessionConflicts(db)).toThrow(/S2_MIGRATION_CONFLICT_0077_DUP_SESSION/);
    } finally {
      db.close();
    }
  });
});

describe("W1-A | gate registry", () => {
  it("lists the exact drift-free catalog, including the new suite once in each runtime", () => {
    const list = cli("verify-all", ["--list"]);
    expect(list.status, list.stderr).toBe(0);
    expect(checkRegistryDrift()).toBeNull();
    expect(new Set(SUITES).size).toBe(SUITES.length);
    const ids = list.stdout.trim().split(/\r?\n/).map(line => line.split("\t")[0]!);
    expect(ids).toEqual(buildCatalog().map((entry: { id: string }) => entry.id));
    expect(ids.filter(id => id.startsWith(`${migration}@`))).toEqual([`${migration}@system`, `${migration}@electron`]);
    const dir = sandbox();
    writeFileSync(join(dir, "verify-unregistered.mjs"), "");
    expect(checkRegistryDrift(dir)).toContain("unaccounted=[verify-unregistered]");
    expect(checkRegistryDrift(dir)).toContain(migration);
  });
});
