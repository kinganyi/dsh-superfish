/**
 * Release hardening regression matrix for `scripts/onboarding-release/*`.
 *
 * Locks:
 *  - `package.json#files` covers `lib/portrait-assets` and every runtime artifact (all m6 assets,
 *    dynamically derived from the portrait manifest + source dir, including all MP4s).
 *  - Expected inventory counts are derived dynamically from on-disk SQL migrations per database.
 *  - `verifyExtractedTree` is fail-closed: baseline green, each missing/forbidden/tampered mutation red.
 *  - `verifyTarball` round-trips a real `.tgz` and reports missing files.
 *  - README documents only the prebuilt-tarball install paths.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deriveBuildId } from "../../scripts/build-info.mjs";
import { sourceTreeFingerprint } from "../../scripts/fingerprint.mjs";
import {
  CORE_RUNTIME_LIB_FILES,
  checkPackageFilesCoverage,
  deriveExpectedInventory,
  filesEntryCovers,
  listPortraitSourceAssets,
  parsePortraitManifestAssets,
  verifyExtractedTree,
  verifyTarball,
} from "../../scripts/onboarding-release/verify-lib.mjs";
import {
  buildIsolatedEnv,
  parsePnpmLockDshSuperfish,
  redactTokenLocation,
} from "../../scripts/onboarding-release/verify-install.mjs";
import {
  buildNpmPackArgs,
  buildNpmPackEnv,
  resolveNpmCli,
  runNpmPackCli,
} from "../../scripts/onboarding-release/release.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FULL_COMMIT = "b".repeat(40);
const FIXTURE_VERSION = "9.9.9";

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

interface Fixture {
  base: string;
  root: string;
  inventory: {
    packageVersion: string;
    files: string[];
    runtimeLibFiles: string[];
    portraitAssets: string[];
    migrations: { db: string; name: string; rel: string }[];
    locales: string[];
    srcFiles: string[];
    counts: {
      files: number;
      runtimeLibFiles: number;
      portraitAssets: number;
      locales: number;
      srcFiles: number;
      migrations: { control: number; memory: number; corpus: number; total: number };
    };
  };
}

function writeFile(root: string, rel: string, content: string | Buffer = "fixture\n"): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** Create a minimal but complete package-shaped fixture with a valid clean build-stamp. */
function createFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "sf-onboard-release-test-"));
  const root = join(base, "package");
  mkdirSync(root, { recursive: true });

  const runtimeLibFiles = [
    ...CORE_RUNTIME_LIB_FILES,
    "portrait-assets/example.webp",
    "migrations/control/0001_v21_control.sql",
    "migrations/memory/0001_v21_memory.sql",
    "migrations/corpus/0001_v21_corpus.sql",
  ].sort();
  const migrations = [
    { db: "control", name: "0001_v21_control.sql", rel: "lib/migrations/control/0001_v21_control.sql" },
    { db: "memory", name: "0001_v21_memory.sql", rel: "lib/migrations/memory/0001_v21_memory.sql" },
    { db: "corpus", name: "0001_v21_corpus.sql", rel: "lib/migrations/corpus/0001_v21_corpus.sql" },
  ];
  const locales = ["locale/en.json"];
  const srcFiles = ["src/foo.ts"];
  const files = [
    "package.json",
    "README.md",
    "LICENSE",
    "cordis.patch.yml",
    "icon.svg",
    ...locales,
    ...srcFiles,
    ...runtimeLibFiles.map((rel) => `lib/${rel}`),
    "lib/build-stamp.json",
  ].sort();
  const inventory: Fixture["inventory"] = {
    packageVersion: FIXTURE_VERSION,
    files,
    runtimeLibFiles,
    portraitAssets: ["lib/portrait-assets/example.webp"],
    migrations,
    locales,
    srcFiles,
    counts: {
      files: files.length,
      runtimeLibFiles: runtimeLibFiles.length,
      portraitAssets: 1,
      locales: 1,
      srcFiles: 1,
      migrations: { control: 1, memory: 1, corpus: 1, total: 3 },
    },
  };

  const pkg = {
    name: "dsh-superfish",
    version: FIXTURE_VERSION,
    files: [
      "package.json",
      "README.md",
      "cordis.patch.yml",
      "icon.svg",
      "locale/*.json",
      "src",
      "lib/portrait-assets",
      "lib/migrations",
      "lib/build-stamp.json",
      ...CORE_RUNTIME_LIB_FILES.map((rel) => `lib/${rel}`),
    ],
  };
  writeFile(root, "package.json", `${JSON.stringify(pkg, null, 2)}\n`);
  writeFile(root, "README.md", "# fixture\n");
  writeFile(root, "LICENSE", "MIT\n");
  writeFile(root, "cordis.patch.yml", "[]\n");
  writeFile(root, "icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n");
  writeFile(root, "locale/en.json", `${JSON.stringify({ name: "Fixture" })}\n`);
  writeFile(root, "src/foo.ts", "export const fixture = 1;\n");
  for (const rel of runtimeLibFiles) {
    writeFile(root, `lib/${rel}`, `content of ${rel}\n`);
  }

  const srcFp = sourceTreeFingerprint(root);
  const artifacts: Record<string, string> = {};
  for (const rel of runtimeLibFiles) {
    artifacts[rel] = sha256(readFileSync(join(root, "lib", ...rel.split("/"))));
  }
  const stamp = {
    version: 2,
    packageVersion: FIXTURE_VERSION,
    gitCommit: FULL_COMMIT,
    gitDirty: false,
    buildId: deriveBuildId({ packageVersion: FIXTURE_VERSION, gitCommit: FULL_COMMIT, gitDirty: false }),
    builtAt: "2026-12-30T00:00:00.000Z",
    src: { sha256: srcFp.sha256, files: srcFp.files, bytes: srcFp.bytes },
    artifacts,
  };
  writeFile(root, "lib/build-stamp.json", `${JSON.stringify(stamp, null, 2)}\n`);

  return { base, root, inventory };
}

function withFixture<T>(run: (fixture: Fixture) => T): T {
  const fixture = createFixture();
  try {
    return run(fixture);
  } finally {
    try {
      rmSync(fixture.base, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    } catch {
      /* Windows temp handle delays are cleaned by the OS */
    }
  }
}

describe("package.json#files release whitelist", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const inventory = deriveExpectedInventory(REPO_ROOT);

  it("covers lib/portrait-assets and keeps every pre-existing runtime entry", () => {
    expect(Array.isArray(pkg.files)).toBe(true);
    expect(pkg.files).toContain("lib/portrait-assets");
    for (const entry of [
      "lib/index.js",
      "lib/index.d.ts",
      "lib/client.js",
      "lib/corpus-worker.js",
      "lib/station-worker.mjs",
      "lib/avatar-worker-v2.mjs",
      "lib/avatar-bridge-mcp.mjs",
      "lib/avatar-canary-adapter.mjs",
      "lib/avatar-acl-probe.ps1",
      "lib/host/assets/onboarding-scanner.mjs",
      "lib/host/assets/workbuddy-link.mjs",
      "lib/host/assets/agent-session-bridge.mjs",
      "lib/build-stamp.json",
      "lib/migrations",
      "src",
      "cordis.patch.yml",
      "package.json",
      "icon.svg",
      "locale/*.json",
      "README.md",
    ]) {
      expect(pkg.files, `files should keep ${entry}`).toContain(entry);
    }
  });

  it("does not publish whole lib/, source maps, test-exports or generated tsconfig", () => {
    const normalized: string[] = pkg.files.map((entry: string) => entry.replace(/^\.\//, "").replace(/\/+$/, ""));
    for (const forbidden of ["lib", "lib/*", "lib/**", "lib/**/*", "lib/test-exports.js", "lib/tsconfig.build.json"]) {
      expect(normalized).not.toContain(forbidden);
    }
    expect(normalized.some((entry: string) => /\.map$/i.test(entry) || entry.includes("tsconfig.build.json"))).toBe(false);
  });

  it("covers every derived runtime file and every portrait asset (including all MP4s)", () => {
    expect(inventory.issues).toEqual([]);
    expect(checkPackageFilesCoverage(pkg, inventory)).toEqual([]);
    const names = inventory.sources.manifestAssets;
    expect(names).toEqual(inventory.sources.sourceAssets);
    expect(names.length).toBeGreaterThanOrEqual(15);
    expect(names.length).toBe(inventory.counts.portraitAssets);
    for (const mp4 of ["she-loop-5s-seedance25-v1.mp4", "she-react-smile-v1.mp4", "she-react-listen-v1.mp4"]) {
      expect(names).toContain(mp4);
      expect(pkg.files).toContain("lib/portrait-assets");
      expect(filesEntryCovers("lib/portrait-assets", `lib/portrait-assets/${mp4}`)).toBe(true);
      expect(inventory.files).toContain(`lib/portrait-assets/${mp4}`);
    }
    for (const rel of inventory.runtimeLibFiles) {
      expect(inventory.files).toContain(`lib/${rel}`);
    }
  });

  it("mutation: dropping lib/portrait-assets from files is detected for every asset", () => {
    const without = {
      ...pkg,
      files: (pkg.files as string[]).filter((entry) => entry !== "lib/portrait-assets"),
    };
    const issues = checkPackageFilesCoverage(without, inventory);
    const uncovered = issues.filter((issue) => issue.code === "package-files-not-covered").map((issue) => issue.path);
    expect(uncovered.length).toBe(inventory.counts.portraitAssets);
    expect(uncovered).toContain("lib/portrait-assets/she-loop-5s-seedance25-v1.mp4");
  });
});

describe("derived release inventory (actual m6 assets + SQL)", () => {
  const inventory = deriveExpectedInventory(REPO_ROOT);

  it("derives all m6 portrait assets dynamically and stays aligned with build-artifact-check", () => {
    const manifest = parsePortraitManifestAssets(REPO_ROOT);
    const source = listPortraitSourceAssets(REPO_ROOT);
    expect(manifest).toEqual(source);
    // Rule 7.1-5: never lock an exact asset total that grows when the UI adds artwork; assert
    // baseline presence (matching line 234) and exact alignment with build-artifact-check below.
    expect(manifest.length).toBeGreaterThanOrEqual(15);
    expect(manifest.filter((name) => name.endsWith(".mp4")).length).toBeGreaterThanOrEqual(3);
    const checkText = readFileSync(join(REPO_ROOT, "scripts", "build-artifact-check.mjs"), "utf8");
    const listed = [...checkText.matchAll(/"portrait-assets\/([^"]+)"/g)].map((match) => match[1]);
    expect([...new Set(listed)].sort()).toEqual(source);
  });

  it("derives SQL migrations from disk per database and reconciles totals dynamically", () => {
    expect(inventory.issues).toEqual([]);
    const dbs = ["control", "memory", "corpus"] as const;
    const base = join(REPO_ROOT, "src", "storage", "migrations");
    const diskCounts = { control: 0, memory: 0, corpus: 0 };
    for (const db of dbs) {
      const actual = readdirSync(join(base, db)).filter((name) => name.endsWith(".sql")).sort();
      expect(inventory.migrations.filter((entry) => entry.db === db).map((entry) => entry.name)).toEqual(actual);
      expect(inventory.counts.migrations[db]).toBe(actual.length);
      expect(actual.length).toBeGreaterThan(0);
      diskCounts[db] = actual.length;
    }
    const expectedTotal = dbs.reduce((sum, db) => sum + diskCounts[db], 0);
    expect(inventory.counts.migrations.total).toBe(expectedTotal);
    expect(inventory.migrations.length).toBe(expectedTotal);
    expect(inventory.counts.runtimeLibFiles).toBe(
      CORE_RUNTIME_LIB_FILES.length + inventory.counts.portraitAssets + inventory.counts.migrations.total,
    );
  });

  it("includes locales, icon, host assets, workers, build-stamp, package and the full src tree", () => {
    for (const rel of [
      "package.json",
      "README.md",
      "LICENSE",
      "cordis.patch.yml",
      "icon.svg",
      "lib/build-stamp.json",
      "lib/index.js",
      "lib/index.d.ts",
      "lib/client.js",
      "lib/corpus-worker.js",
      "lib/station-worker.mjs",
      "lib/avatar-worker-v2.mjs",
      "lib/avatar-bridge-mcp.mjs",
      "lib/avatar-canary-adapter.mjs",
      "lib/avatar-acl-probe.ps1",
      "lib/host/assets/onboarding-scanner.mjs",
      "lib/host/assets/workbuddy-link.mjs",
      "lib/host/assets/agent-session-bridge.mjs",
      "locale/en.json",
      "locale/zh.json",
    ]) {
      expect(inventory.files).toContain(rel);
    }
    expect(inventory.counts.srcFiles).toBeGreaterThan(1000);
  });
});

describe("verifyExtractedTree fail-closed checks", () => {
  it("baseline fixture is green", () => {
    withFixture(({ root, inventory }) => {
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(result.issues).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.checks).toEqual({ inventory: true, packageJson: true, buildStamp: true });
    });
  });

  it.each([
    "lib/index.js",
    "lib/index.d.ts",
    "lib/client.js",
    "lib/corpus-worker.js",
    "lib/station-worker.mjs",
    "lib/avatar-worker-v2.mjs",
    "lib/avatar-bridge-mcp.mjs",
    "lib/host/assets/onboarding-scanner.mjs",
    "lib/portrait-assets/example.webp",
    "lib/migrations/control/0001_v21_control.sql",
    "lib/migrations/memory/0001_v21_memory.sql",
    "lib/migrations/corpus/0001_v21_corpus.sql",
    "lib/build-stamp.json",
    "locale/en.json",
    "icon.svg",
    "package.json",
  ])("mutation: deleting %s fails verification", (rel) => {
    withFixture(({ root, inventory }) => {
      rmSync(join(root, ...rel.split("/")), { force: true });
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(result.ok).toBe(false);
      expect(result.missing).toContain(rel);
      expect(result.issues.some((issue) => issue.path === rel && (issue.code === "missing" || issue.code === "build-stamp-missing"))).toBe(true);
    });
  });

  it("mutation: empty required runtime file fails", () => {
    withFixture(({ root, inventory }) => {
      writeFileSync(join(root, "lib", "portrait-assets", "example.webp"), Buffer.alloc(0));
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.code === "empty" && issue.path === "lib/portrait-assets/example.webp")).toBe(true);
    });
  });

  it("mutation: tampering a portrait asset content fails the build-stamp hash", () => {
    withFixture(({ root, inventory }) => {
      writeFileSync(join(root, "lib", "portrait-assets", "example.webp"), "tampered");
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.code === "build-stamp-artifact-mismatch" && issue.path === "lib/portrait-assets/example.webp")).toBe(true);
    });
  });

  it.each([
    ["packageVersion", "0.0.1"],
    ["gitCommit", "c".repeat(40)],
    ["gitDirty", true],
    ["buildId", "wrong+build"],
  ])("mutation: build-stamp %s tamper fails identity checks", (field, value) => {
    withFixture(({ root, inventory }) => {
      const stampPath = join(root, "lib", "build-stamp.json");
      const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
      stamp[field] = value;
      writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`);
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.code.startsWith("build-stamp"))).toBe(true);
    });
  });

  it("mutation: stamp built from another commit fails expected-commit check", () => {
    withFixture(({ root, inventory }) => {
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: "d".repeat(40) });
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.code === "build-stamp-commit-mismatch")).toBe(true);
    });
  });

  it("mutation: extra, forbidden or map files fail", () => {
    withFixture(({ root, inventory }) => {
      writeFileSync(join(root, "lib", "index.js.map"), "map");
      writeFileSync(join(root, "lib", "test-exports.js"), "exports");
      writeFileSync(join(root, "lib", "stray.txt"), "stray");
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(result.ok).toBe(false);
      expect(result.unexpected).toEqual(expect.arrayContaining(["lib/index.js.map", "lib/test-exports.js", "lib/stray.txt"]));
      expect(result.forbidden).toEqual(expect.arrayContaining(["lib/index.js.map", "lib/test-exports.js"]));
      expect(result.issues.some((issue) => issue.code === "forbidden" && issue.path === "lib/index.js.map")).toBe(true);
      expect(result.issues.some((issue) => issue.code === "unexpected" && issue.path === "lib/stray.txt")).toBe(true);
    });
  });

  it("mutation: package.json missing portrait whitelist, install script or dependency declaration fails", () => {
    withFixture(({ root, inventory }) => {
      const pkgPath = join(root, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      pkg.files = pkg.files.filter((entry: string) => entry !== "lib/portrait-assets");
      pkg.scripts = { postinstall: "node build.js" };
      pkg.dependencies = { "left-pad": "1.3.0" };
      writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
      const result = verifyExtractedTree(root, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.code === "package-files-not-covered" && issue.path === "lib/portrait-assets/example.webp")).toBe(true);
      expect(result.issues.some((issue) => issue.code === "install-script-forbidden")).toBe(true);
      expect(result.issues.some((issue) => issue.code === "unexpected-runtime-dependency")).toBe(true);
      expect(result.checks.packageJson).toBe(false);
    });
  });
});

describe("verifyTarball real .tgz round-trip", () => {
  const tarAvailable = spawnSync("tar", ["--version"], { encoding: "utf8", windowsHide: true }).status === 0;
  const run = tarAvailable ? it : it.skip;

  run("extracts and verifies a tarball; reports missing file as EXIT-worthy failure", () => {
    withFixture(({ base, root, inventory }) => {
      const tgz = join(base, "fixture.tgz");
      const pack = spawnSync("tar", ["-czf", tgz, "-C", base, "package"], { encoding: "utf8", windowsHide: true });
      expect(pack.status).toBe(0);
      const res = verifyTarball(tgz, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(res.issues).toEqual([]);
      expect(res.ok).toBe(true);
      expect(res.tarball.sha256).toBe(sha256(readFileSync(tgz)));
      expect(res.tarball.bytes).toBe(readFileSync(tgz).length);

      rmSync(join(root, "lib", "portrait-assets", "example.webp"), { force: true });
      const tgzMissing = join(base, "fixture-missing.tgz");
      const packMissing = spawnSync("tar", ["-czf", tgzMissing, "-C", base, "package"], { encoding: "utf8", windowsHide: true });
      expect(packMissing.status).toBe(0);
      const missingRes = verifyTarball(tgzMissing, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(missingRes.ok).toBe(false);
      expect(missingRes.missing).toContain("lib/portrait-assets/example.webp");
    });
  });

  run("rejects tarballs containing entries outside package/", () => {
    withFixture(({ base, inventory }) => {
      const outside = join(base, "outside.txt");
      writeFileSync(outside, "outside");
      const tgz = join(base, "unsafe.tgz");
      const pack = spawnSync("tar", ["-czf", tgz, "-C", base, "package", "outside.txt"], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(pack.status).toBe(0);
      const res = verifyTarball(tgz, inventory, { expectedGitCommit: FULL_COMMIT });
      expect(res.ok).toBe(false);
      expect(res.issues.some((issue) => issue.code === "tarball-unsafe-entry" && issue.path === "outside.txt")).toBe(true);
    });
  });
});

describe("README install instructions", () => {
  const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");

  it("documents npm + GitHub Release local-tgz install via official CLI and rejects unsupported paths", () => {
    expect(readme).toContain("dsh plugin --profile <profile> add dsh-superfish@<version>");
    expect(readme).toContain("dsh plugin --profile <profile> add <本地tgz路径>");
    expect(readme).toContain("同一个 `.tgz`");
    expect(readme).toContain("Source code (zip)");
    expect(readme).toContain("prepare");
    expect(readme).toContain("allowBuilds");
    expect(readme).toContain("pnpm install");
    expect(readme).not.toContain("从源码安装");
    expect(readme).not.toContain("dsh plugin --profile desktop add ./dsh-superfish");
    expect(readme).not.toContain("git clone https://github.com/kinganyi/dsh-superfish.git");
  });
});

describe("isolated install acceptance helpers", () => {
  const lockText = [
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    "      dsh-superfish:",
    "        specifier: file:/tmp/release/dsh-superfish-2.11.2.tgz",
    "        version: file:/tmp/release/dsh-superfish-2.11.2.tgz",
    "",
    "packages:",
    "",
    "  dsh-superfish@file:/tmp/release/dsh-superfish-2.11.2.tgz:",
    "    resolution: {integrity: sha512-AAAA==, tarball: file:/tmp/release/dsh-superfish-2.11.2.tgz}",
    "    version: 2.11.2",
    "    engines: {dsh: '>=0.3.0-rc.2 <0.5.0-0', node: '>=24.22.3'}",
    "",
    "snapshots:",
    "",
    "  dsh-superfish@file:/tmp/release/dsh-superfish-2.11.2.tgz: {}",
  ].join("\n");

  it("parses pnpm v9 lockfile importer specifier/version and package version/integrity/tarball", () => {
    const lock = parsePnpmLockDshSuperfish(lockText);
    expect(lock.importerSpecifier).toBe("file:/tmp/release/dsh-superfish-2.11.2.tgz");
    expect(lock.importerVersion).toBe("file:/tmp/release/dsh-superfish-2.11.2.tgz");
    expect(lock.packageKey).toBe("dsh-superfish@file:/tmp/release/dsh-superfish-2.11.2.tgz");
    expect(lock.packageVersion).toBe("2.11.2");
    expect(lock.integrity).toBe("sha512-AAAA==");
    expect(lock.tarball).toBe("file:/tmp/release/dsh-superfish-2.11.2.tgz");
  });

  it("returns empty fields when dsh-superfish is absent from the lockfile", () => {
    const lock = parsePnpmLockDshSuperfish("lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      other-plugin:\n        specifier: 1.0.0\n        version: 1.0.0\n");
    expect(lock.importerSpecifier).toBeNull();
    expect(lock.packageVersion).toBeNull();
    expect(lock.integrity).toBeNull();
  });

  it("refuses the reserved desktop profile and requires --tarball (exit 2, no install attempted)", () => {
    const script = join(REPO_ROOT, "scripts", "onboarding-release", "verify-install.mjs");
    for (const profile of ["desktop", "Desktop", "DESKTOP", "DeSkToP"]) {
      const desktop = spawnSync(
        process.execPath,
        [script, "--tarball", join(REPO_ROOT, "dist", "does-not-exist.tgz"), "--profile", profile],
        { encoding: "utf8", windowsHide: true },
      );
      expect(desktop.status, profile).toBe(2);
      expect(desktop.stderr, profile).toContain("--profile");
    }
    const missing = spawnSync(process.execPath, [script], { encoding: "utf8", windowsHide: true });
    expect(missing.status).toBe(2);
  });

  it("isolated subprocess env pins SUPERFISH_DATA_DIR inside the temp base and strips inherited SUPERFISH_* redirectors", () => {
    const base = join(tmpdir(), "sf-iso-base");
    const home = join(base, "home");
    const env = buildIsolatedEnv(
      {
        PATH: "C:\\Windows\\System32",
        SystemRoot: "C:\\Windows",
        TEMP: "C:\\Temp",
        DSH_HOME: "C:\\formal\\home",
        SUPERFISH_DATA_DIR: "X:\\inherited\\superfish",
        SUPERFISH_LIVE_DATA_DIR: "X:\\inherited\\superfish-live",
        SUPERFISH_GUIDE_WORKSPACE_DIR: "I:\\formal\\workspace",
        SUPERFISH_DESKTOP_PRESENCE: "1",
        SUPERFISH_DESKTOP_PRESENCE_PORT: "5204",
        SUPERFISH_IM_WEBHOOK_SECRET: "placeholder-not-a-secret",
        superfish_data_dir_lowercase: "C:\\somewhere\\else",
      },
      { base, home },
    );
    expect(env.DSH_HOME).toBe(home);
    expect(env.SUPERFISH_DATA_DIR).toBe(join(base, "data", "superfish"));
    expect(env.PATH).toBe("C:\\Windows\\System32");
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env.TEMP).toBe("C:\\Temp");
    const keys = Object.keys(env);
    expect(keys.filter((key) => key.toUpperCase().startsWith("SUPERFISH_"))).toEqual(["SUPERFISH_DATA_DIR"]);
    expect(env.SUPERFISH_LIVE_DATA_DIR).toBeUndefined();
    expect(env.SUPERFISH_GUIDE_WORKSPACE_DIR).toBeUndefined();
    expect(env.SUPERFISH_DESKTOP_PRESENCE).toBeUndefined();
    expect(env.SUPERFISH_DESKTOP_PRESENCE_PORT).toBeUndefined();
    expect(env.SUPERFISH_IM_WEBHOOK_SECRET).toBeUndefined();
  });

  it("redacts token query values from tokenExchange.location before report writing", () => {
    const parsed = redactTokenLocation("http://127.0.0.1:5288/auth?token=placeholder-token-value&next=%2Fhome");
    expect(parsed).toContain("token=REDACTED");
    expect(parsed).not.toContain("placeholder-token-value");
    expect(parsed).toContain("next=");
    const fallback = redactTokenLocation("not a url token=placeholder-token-value&x=1");
    expect(fallback).toContain("token=REDACTED");
    expect(fallback).not.toContain("placeholder-token-value");
    expect(redactTokenLocation(null)).toBeNull();
    expect(redactTokenLocation("http://127.0.0.1:5288/plain")).toBe("http://127.0.0.1:5288/plain");
  });

  it("npm pack args/env are shell-free and the real pack works with a --out-dir containing spaces and CJK", () => {
    const outDir = join(tmpdir(), "sf pack 输出 含 空格");
    const args = buildNpmPackArgs(outDir);
    expect(args).toEqual(["pack", "--ignore-scripts", "--json", "--pack-destination", outDir]);
    const env = buildNpmPackEnv({
      PATH: "C:\\Windows\\System32",
      npm_config_ignore_scripts: "false",
      npm_config_registry: "https://example.invalid/",
      npm_config_userconfig: "C:\\some\\npmrc",
      NPM_CONFIG_AUDIT: "true",
      npm_lifecycle_script: "node evil.js",
    });
    expect(env.PATH).toBe("C:\\Windows\\System32");
    expect(env.npm_config_ignore_scripts).toBe("true");
    expect(env.npm_config_update_notifier).toBe("false");
    expect(Object.keys(env).filter((key) => key.toUpperCase().startsWith("NPM_CONFIG_"))).toEqual([
      "npm_config_ignore_scripts",
      "npm_config_update_notifier",
      "npm_config_audit",
      "npm_config_fund",
    ]);
    expect(Object.keys(env).filter((key) => key.toUpperCase().startsWith("NPM_LIFECYCLE_"))).toEqual([]);

    if (!resolveNpmCli()) return; // environment without npm-cli.js beside node
    const fixture = mkdtempSync(join(tmpdir(), "sf-pack-fixture-"));
    try {
      const pkgRoot = join(fixture, "pkg");
      mkdirSync(pkgRoot, { recursive: true });
      writeFileSync(
        join(pkgRoot, "package.json"),
        JSON.stringify({ name: "sf-pack-probe", version: "0.0.0", files: ["a.txt"] }),
        "utf8",
      );
      writeFileSync(join(pkgRoot, "a.txt"), "fixture\n", "utf8");
      mkdirSync(outDir, { recursive: true });
      const packed = runNpmPackCli({ root: pkgRoot, outDir });
      expect(packed.error).toBeUndefined();
      expect(packed.status).toBe(0);
      const parsed = JSON.parse(String(packed.stdout).slice(String(packed.stdout).indexOf("["), String(packed.stdout).lastIndexOf("]") + 1));
      expect(parsed[0].filename).toBe("sf-pack-probe-0.0.0.tgz");
      expect(existsSync(join(outDir, parsed[0].filename))).toBe(true);
    } finally {
      try {
        rmSync(outDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
      } catch {
        /* best effort */
      }
      try {
        rmSync(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
      } catch {
        /* best effort */
      }
    }
  });
});

describe("release tooling hygiene", () => {
  it("never contains publish/upload commands", () => {
    const releaseText = readFileSync(join(REPO_ROOT, "scripts", "onboarding-release", "release.mjs"), "utf8");
    const verifyText = readFileSync(join(REPO_ROOT, "scripts", "onboarding-release", "verify-lib.mjs"), "utf8");
    const installText = readFileSync(join(REPO_ROOT, "scripts", "onboarding-release", "verify-install.mjs"), "utf8");
    for (const text of [releaseText, verifyText, installText]) {
      expect(text).not.toMatch(/\bnpm\s+publish\b/);
      expect(text).not.toMatch(/\bgh\s+release\b/);
      expect(text).not.toMatch(/\btwine\s+publish\b/);
    }
    for (const text of [releaseText, verifyText]) {
      expect(text).not.toMatch(/https?:\/\//);
    }
    expect(releaseText).toContain("--ignore-scripts");
    expect(releaseText).toContain("npm pack");
    expect(installText).toContain('"plugin"');
    expect(installText).toContain("env.DSH_HOME = home");
    expect(installText).toContain('env.SUPERFISH_DATA_DIR = join(base, "data", "superfish")');
    expect(installText).not.toContain("shell: process.platform");
    expect(existsSync(join(REPO_ROOT, "scripts", "onboarding-release", "release.mjs"))).toBe(true);
  });
});
