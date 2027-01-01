import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planMigration, sha256File, stageAndVerify } from "../src/app/storage/cold-migration-coordinator.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function tempDir(prefix = "sf-w24-cold-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function seedSource(): string {
  const root = tempDir();
  mkdirSync(join(root, "nested", "deep"), { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "nested", "b.txt"), "beta-beta");
  writeFileSync(join(root, "nested", "deep", "c.bin"), Buffer.from([0, 1, 2, 3, 255]));
  return root;
}

describe("W24-W2C D5 cold migration coordinator", () => {
  it("planMigration scans sourceRoot and returns sizes and sha256 totals", () => {
    const source = seedSource();
    const target = tempDir();
    const plan = planMigration({ sourceRoot: source, targetRoot: target });
    expect(plan.totalFiles).toBe(3);
    expect(plan.files.map((f) => f.rel)).toEqual(["a.txt", "nested/b.txt", "nested/deep/c.bin"]);
    expect(plan.totalBytes).toBe(plan.files.reduce((s, f) => s + f.size, 0));
    for (const f of plan.files) expect(f.sha256).toBe(sha256File(join(source, ...f.rel.split("/"))));
    expect(plan.planId).toMatch(/^w24c-[0-9a-f]{16}$/);
  });

  it("fileRelPaths restricts the plan to the named files only", () => {
    const source = seedSource();
    const target = tempDir();
    const plan = planMigration({ sourceRoot: source, targetRoot: target, fileRelPaths: ["a.txt"] });
    expect(plan.totalFiles).toBe(1);
    expect(plan.files[0]?.rel).toBe("a.txt");
    expect(() => planMigration({ sourceRoot: source, targetRoot: target, fileRelPaths: ["../escape.txt"] })).toThrow(/PATH_ESCAPE|PLAN/);
  });

  it("rejects sourceRoot and targetRoot that are the same or nested either way", () => {
    const source = seedSource();
    expect(() => planMigration({ sourceRoot: source, targetRoot: source })).toThrow(/ROOT_OVERLAP/);
    expect(() => planMigration({ sourceRoot: source, targetRoot: join(source, "nested") })).toThrow(/ROOT_OVERLAP/);
    expect(() => planMigration({ sourceRoot: source, targetRoot: resolve(source, "..") })).toThrow(/ROOT_OVERLAP/);
  });

  it("stageAndVerify copies to the explicit sandbox and verifies every sha256", () => {
    const source = seedSource();
    const target = tempDir();
    const sandbox = tempDir();
    const plan = planMigration({ sourceRoot: source, targetRoot: target });
    const result = stageAndVerify(plan, { sandboxTargetRoot: sandbox });
    expect(result.verified).toBe(true);
    expect(result.stagedRoot).toContain(".staging-");
    expect(result.totalFiles).toBe(3);
    for (const f of plan.files) {
      const staged = join(result.stagedRoot, ...f.rel.split("/"));
      expect(existsSync(staged)).toBe(true);
      expect(readFileSync(staged).equals(readFileSync(join(source, ...f.rel.split("/"))))).toBe(true);
      expect(sha256File(staged)).toBe(f.sha256);
    }
  });

  it("rejects a sandbox inside sourceRoot and refuses missing/relative sandbox", () => {
    const source = seedSource();
    const target = tempDir();
    const plan = planMigration({ sourceRoot: source, targetRoot: target });
    expect(() => stageAndVerify(plan, { sandboxTargetRoot: join(source, "sandbox") })).toThrow(/ROOT_OVERLAP/);
    expect(() => stageAndVerify(plan, { sandboxTargetRoot: source })).toThrow(/ROOT_OVERLAP/);
    expect(() => stageAndVerify(plan, { sandboxTargetRoot: "relative/sandbox" })).toThrow(/SANDBOX_REQUIRED/);
  });

  it("fails and cleans the staging directory when a source file changes after planning", () => {
    const source = seedSource();
    const target = tempDir();
    const sandbox = tempDir();
    const plan = planMigration({ sourceRoot: source, targetRoot: target });
    writeFileSync(join(source, "a.txt"), "ALPHA-CHANGED");
    expect(() => stageAndVerify(plan, { sandboxTargetRoot: sandbox })).toThrow(/SOURCE_CHANGED|HASH_MISMATCH/);
    expect(existsSync(join(sandbox, `.staging-${plan.planId}`))).toBe(false);
  });

  it("fails and cleans the staging directory when a planned hash is tampered with", () => {
    const source = seedSource();
    const target = tempDir();
    const sandbox = tempDir();
    const plan = planMigration({ sourceRoot: source, targetRoot: target });
    const tampered = { ...plan, files: plan.files.map((f, i) => (i === 0 ? { ...f, sha256: "0".repeat(64) } : f)) };
    expect(() => stageAndVerify(tampered, { sandboxTargetRoot: sandbox })).toThrow(/SOURCE_CHANGED|HASH_MISMATCH/);
    expect(existsSync(join(sandbox, `.staging-${plan.planId}`))).toBe(false);
  });

  it("never touches the targetRoot or any storage-locations.json path", () => {
    const source = seedSource();
    const target = join(tempDir(), "target-not-created");
    const sandbox = tempDir();
    const plan = planMigration({ sourceRoot: source, targetRoot: target });
    stageAndVerify(plan, { sandboxTargetRoot: sandbox });
    expect(existsSync(target)).toBe(false);
  });
});
