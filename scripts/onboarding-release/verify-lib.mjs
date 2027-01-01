/**
 * Deterministic release inventory + tarball verification for `dsh-superfish`.
 *
 * Zero third-party dependencies. The expected package contents are derived from the repository's
 * own sources (never from a hard-coded m5/m6 asset snapshot):
 *   - core runtime bundles + workers/assets under `lib/`
 *   - every static portrait asset copied by `scripts/build.mjs` (`.webp` / `.svg` / `.mp4`)
 *   - every asset declared in `FINAL_PORTRAIT_ALLOWED_ASSETS` in the portrait manifest
 *   - every SQL migration under `src/storage/migrations/<db>/`
 *   - every `locale/*.json`, `icon.svg`, `cordis.patch.yml`, `package.json`, `README.md`, `LICENSE`
 *   - the full shipped `src/**` tree (declared in `package.json#files`)
 *
 * Verification is intentionally fail-closed: missing, empty, unexpected or forbidden files and any
 * build-stamp identity / artifact-hash mismatch are reported as issues (CLI exits 1).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateStampMetadata } from "../build-info.mjs";
import { fileSha256, sourceTreeFingerprint } from "../fingerprint.mjs";

export const RELEASE_PACKAGE_NAME = "dsh-superfish";
export const PORTRAIT_SOURCE_DIR = "src/client/agent/home/portrait/assets";
export const PORTRAIT_MANIFEST_FILE = `${PORTRAIT_SOURCE_DIR}/manifest.ts`;
export const MIGRATION_DBS = Object.freeze(["control", "memory", "corpus"]);
export const STATIC_PORTRAIT_EXTENSIONS = Object.freeze([".webp", ".svg", ".mp4"]);

/** Runtime bundles + standalone workers/scripts required at `lib/<rel>`. */
export const CORE_RUNTIME_LIB_FILES = Object.freeze([
  "index.js",
  "index.d.ts",
  "client.js",
  "corpus-worker.js",
  "station-worker.mjs",
  "avatar-worker-v2.mjs",
  "avatar-bridge-mcp.mjs",
  "avatar-canary-adapter.mjs",
  "avatar-acl-probe.ps1",
  "host/assets/onboarding-scanner.mjs",
  "host/assets/workbuddy-link.mjs",
  "host/assets/agent-session-bridge.mjs",
]);

/** Files npm always packs regardless of `files`, so they need no whitelist entry. */
export const AUTO_INCLUDED_FILES = Object.freeze(["package.json", "README.md", "LICENSE"]);

/** Install-time lifecycle scripts are never allowed: the tarball is prebuilt. */
export const FORBIDDEN_INSTALL_SCRIPTS = Object.freeze(["preinstall", "install", "postinstall", "prepare"]);

export function toPosix(value) {
  return String(value).split("\\").join("/");
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Recursively list regular files below `dir` as sorted POSIX relative paths. */
export function listFilesRecursive(dir, base = dir) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listFilesRecursive(full, base));
    } else if (entry.isFile()) {
      found.push(toPosix(full.slice(base.length + 1)));
    }
  }
  return found.sort();
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Every `file: '<name>'` entry in the portrait whitelist manifest, sorted + de-duplicated. */
export function parsePortraitManifestAssets(root) {
  const text = readFileSync(join(root, PORTRAIT_MANIFEST_FILE), "utf8");
  const names = [];
  const re = /\bfile:\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = re.exec(text)) !== null) names.push(match[1]);
  return [...new Set(names)].sort();
}

/** Static assets present in the source portrait asset directory (the same filter as build.mjs). */
export function listPortraitSourceAssets(root) {
  const dir = join(root, PORTRAIT_SOURCE_DIR);
  if (!existsSync(dir)) return [];
  const names = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!STATIC_PORTRAIT_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) continue;
    names.push(entry.name);
  }
  return names.sort();
}

/** SQL migration files under `src/storage/migrations/<db>/` (actual counts, never hard-coded). */
export function listMigrationEntries(root) {
  const base = join(root, "src", "storage", "migrations");
  const entries = [];
  const issues = [];
  for (const db of MIGRATION_DBS) {
    const dir = join(base, db);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".sql")) continue;
      entries.push({ db, name, rel: `lib/migrations/${db}/${name}` });
    }
  }
  // Any SQL sitting in an unexpected directory would be copied by build.mjs but never expected here.
  let topLevel = [];
  try {
    topLevel = readdirSync(base, { withFileTypes: true });
  } catch {
    topLevel = [];
  }
  for (const entry of topLevel) {
    if (entry.isDirectory() && !MIGRATION_DBS.includes(entry.name)) {
      const stray = readdirSync(join(base, entry.name)).filter((name) => name.endsWith(".sql"));
      if (stray.length > 0) {
        issues.push({
          code: "migration-unknown-db",
          path: `src/storage/migrations/${entry.name}`,
          message: `SQL files live under unexpected migration database directory "${entry.name}"`,
        });
      }
    }
  }
  const counts = {};
  for (const db of MIGRATION_DBS) counts[db] = entries.filter((entry) => entry.db === db).length;
  counts.total = entries.length;
  return { entries, counts, issues };
}

export function listLocaleFiles(root) {
  const dir = join(root, "locale");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => `locale/${name}`);
}

/**
 * Derive the exact expected tarball inventory (paths are relative to the tarball's `package/` root).
 */
export function deriveExpectedInventory(root) {
  const repoRoot = resolve(root);
  const pkg = readJson(join(repoRoot, "package.json"));
  const issues = [];

  const manifestAssets = parsePortraitManifestAssets(repoRoot);
  const sourceAssets = listPortraitSourceAssets(repoRoot);
  const manifestSet = new Set(manifestAssets);
  const sourceSet = new Set(sourceAssets);
  for (const name of manifestAssets) {
    if (!sourceSet.has(name)) {
      issues.push({
        code: "portrait-manifest-missing-source",
        path: `${PORTRAIT_SOURCE_DIR}/${name}`,
        message: `portrait manifest lists "${name}" but the static asset is missing from the source directory`,
      });
    }
  }
  for (const name of sourceAssets) {
    if (!manifestSet.has(name)) {
      issues.push({
        code: "portrait-source-not-in-manifest",
        path: `${PORTRAIT_SOURCE_DIR}/${name}`,
        message: `static portrait asset "${name}" is shipped by build.mjs but missing from FINAL_PORTRAIT_ALLOWED_ASSETS`,
      });
    }
  }
  if (manifestAssets.length === 0 || sourceAssets.length === 0) {
    issues.push({
      code: "portrait-assets-empty",
      path: PORTRAIT_SOURCE_DIR,
      message: "no portrait assets were discovered in the source directory / manifest",
    });
  }

  const portraitNames = [...new Set([...manifestAssets, ...sourceAssets])].sort();
  const portraitAssets = portraitNames.map((name) => `lib/portrait-assets/${name}`);

  const migration = listMigrationEntries(repoRoot);
  issues.push(...migration.issues);
  const migrationFiles = migration.entries.map((entry) => entry.rel);

  const locales = listLocaleFiles(repoRoot);
  if (locales.length === 0) {
    issues.push({ code: "locales-empty", path: "locale", message: "no locale/*.json files were found" });
  }

  const srcFiles = listFilesRecursive(join(repoRoot, "src")).map((rel) => `src/${rel}`);
  if (srcFiles.length === 0) {
    issues.push({ code: "src-empty", path: "src", message: "no files were found under src/" });
  }

  const runtimeLibFiles = [
    ...CORE_RUNTIME_LIB_FILES,
    ...portraitNames.map((name) => `portrait-assets/${name}`),
    ...migration.entries.map((entry) => `migrations/${entry.db}/${entry.name}`),
  ].sort();
  const runtimeLibSet = new Set(runtimeLibFiles);
  if (runtimeLibSet.size !== runtimeLibFiles.length) {
    issues.push({
      code: "inventory-duplicate-runtime-file",
      path: "lib",
      message: "duplicate entries in runtime lib inventory",
    });
  }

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
  ];
  const uniqueFiles = [...new Set(files)].sort();
  if (uniqueFiles.length !== files.length) {
    issues.push({
      code: "inventory-duplicate-file",
      path: "",
      message: "duplicate entries in expected release inventory",
    });
  }

  return {
    root: repoRoot,
    packageName: pkg.name,
    packageVersion: pkg.version,
    files: uniqueFiles,
    sources: {
      manifestAssets,
      sourceAssets,
      manifestOnly: manifestAssets.filter((name) => !sourceSet.has(name)),
      sourceOnly: sourceAssets.filter((name) => !manifestSet.has(name)),
    },
    runtimeLibFiles,
    portraitAssets,
    migrations: migration.entries,
    locales,
    srcFiles,
    counts: {
      files: uniqueFiles.length,
      runtimeLibFiles: runtimeLibFiles.length,
      portraitAssets: portraitAssets.length,
      locales: locales.length,
      srcFiles: srcFiles.length,
      migrations: migration.counts,
    },
    issues,
  };
}

/** Whether a `package.json#files` entry covers `relPath` (npm files semantics for our entries). */
export function filesEntryCovers(entry, relPath) {
  const pattern = String(entry).replace(/^\.\//, "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!pattern) return false;
  const rel = toPosix(relPath);
  if (!pattern.includes("*")) return rel === pattern || rel.startsWith(`${pattern}/`);
  const regexSource = pattern
    .split("**")
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
    .join(".*");
  return new RegExp(`^${regexSource}$`).test(rel);
}

/** Fail-closed check that `package.json#files` covers every required shipped file. */
export function checkPackageFilesCoverage(pkg, inventory) {
  const issues = [];
  const files = Array.isArray(pkg?.files) ? pkg.files.map((value) => String(value)) : null;
  if (files === null) {
    issues.push({
      code: "package-files-missing",
      path: "package.json",
      message: "package.json#files must be an array whitelist",
    });
    return issues;
  }
  for (const rel of inventory.files) {
    if (AUTO_INCLUDED_FILES.includes(rel)) continue;
    if (!files.some((entry) => filesEntryCovers(entry, rel))) {
      issues.push({
        code: "package-files-not-covered",
        path: rel,
        message: `package.json#files does not cover required shipped file: ${rel}`,
      });
    }
  }
  return issues;
}

function isForbiddenTarballPath(rel) {
  if (/\.map$/i.test(rel)) return "source map must not be published";
  if (rel === "lib/test-exports.js") return "non-shipped test-exports.js must not be published";
  if (rel === "lib/tsconfig.build.json") return "generated tsconfig.build.json must not be published";
  if (rel === "lib/portrait-assets/manifest.ts") return "TypeScript portrait manifest must not be shipped as a static asset";
  if (rel.split("/").some((segment) => segment === "node_modules" || segment === ".git")) return "dependency/VCS directory must not be published";
  if (/(^|\/)\.DS_Store$/i.test(rel)) return "OS metadata file must not be published";
  if (/\.sqlite(?:-wal|-shm)?$/i.test(rel)) return "SQLite runtime file must not be published";
  return null;
}

/**
 * Validate an extracted package tree (`treeRoot` is the directory holding package.json + lib/ + src/)
 * against the derived inventory. `allowExtra: true` is used only for the repo preflight before packing.
 */
export function verifyExtractedTree(treeRoot, inventory, options = {}) {
  const { repoRoot = null, expectedGitCommit = null, allowExtra = false } = options;
  const issues = [];
  const addIssue = (code, path, message) => issues.push({ code, path, message });
  const actualFiles = listFilesRecursive(treeRoot);
  const actualSet = new Set(actualFiles);
  const expectedSet = new Set(inventory.files);

  const missing = [];
  for (const rel of inventory.files) {
    const full = join(treeRoot, ...rel.split("/"));
    let size = -1;
    try {
      const st = statSync(full);
      if (st.isFile()) size = st.size;
    } catch {
      size = -1;
    }
    if (size < 0) {
      missing.push(rel);
      addIssue("missing", rel, `missing required file: ${rel}`);
    } else if (size === 0) {
      missing.push(rel);
      addIssue("empty", rel, `required file is empty: ${rel}`);
    }
  }

  const unexpected = [];
  const forbidden = [];
  if (!allowExtra) {
    const unexpectedList = actualFiles.filter((rel) => !expectedSet.has(rel));
    unexpected.push(...unexpectedList);
    for (const rel of unexpectedList) addIssue("unexpected", rel, `unexpected file in package: ${rel}`);
    const forbiddenList = actualFiles.filter((rel) => isForbiddenTarballPath(rel) !== null);
    forbidden.push(...forbiddenList);
    for (const rel of forbiddenList) addIssue("forbidden", rel, isForbiddenTarballPath(rel));
  }

  // ── package.json contract ────────────────────────────────────────────────────────────────
  let pkg = null;
  try {
    pkg = readJson(join(treeRoot, "package.json"));
  } catch (error) {
    addIssue("package-json-invalid", "package.json", `cannot parse package.json: ${error.message}`);
  }
  if (pkg !== null && typeof pkg === "object") {
    if (pkg.name !== RELEASE_PACKAGE_NAME) {
      addIssue("package-name-mismatch", "package.json", `package name must be ${RELEASE_PACKAGE_NAME} (got ${JSON.stringify(pkg.name)})`);
    }
    if (pkg.version !== inventory.packageVersion) {
      addIssue("package-version-mismatch", "package.json", `package version ${JSON.stringify(pkg.version)} != expected ${JSON.stringify(inventory.packageVersion)}`);
    }
    issues.push(...checkPackageFilesCoverage(pkg, inventory));
    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
    for (const scriptName of FORBIDDEN_INSTALL_SCRIPTS) {
      if (Object.prototype.hasOwnProperty.call(scripts, scriptName)) {
        addIssue(
          "install-script-forbidden",
          `package.json#scripts.${scriptName}`,
          `install-time lifecycle script "${scriptName}" is not allowed in the prebuilt tarball`,
        );
      }
    }
    const declaredDeps = [
      ...Object.keys(pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {}),
      ...Object.keys(pkg.optionalDependencies && typeof pkg.optionalDependencies === "object" ? pkg.optionalDependencies : {}),
    ];
    if (declaredDeps.length > 0) {
      addIssue(
        "unexpected-runtime-dependency",
        "package.json",
        `prebuilt tarball must stay dependency-free (found: ${declaredDeps.join(", ")})`,
      );
    }
  }

  // ── locale JSON validity ─────────────────────────────────────────────────────────────────
  for (const rel of inventory.locales) {
    if (!actualSet.has(rel)) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(treeRoot, ...rel.split("/")), "utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        addIssue("locale-json-invalid", rel, `locale file must be a JSON object: ${rel}`);
      }
    } catch (error) {
      addIssue("locale-json-invalid", rel, `cannot parse locale JSON ${rel}: ${error.message}`);
    }
  }

  // ── build-stamp identity + src + artifact hashes ─────────────────────────────────────────
  let stamp = null;
  let stampSummary = null;
  const stampPath = join(treeRoot, "lib", "build-stamp.json");
  let stampExists = false;
  try {
    stampExists = statSync(stampPath).isFile();
  } catch {
    stampExists = false;
  }
  if (!stampExists) {
    addIssue("build-stamp-missing", "lib/build-stamp.json", "lib/build-stamp.json is missing");
  } else if (!missing.includes("lib/build-stamp.json")) {
    try {
      stamp = readJson(stampPath);
    } catch (error) {
      addIssue("build-stamp-invalid", "lib/build-stamp.json", `cannot parse build-stamp.json: ${error.message}`);
    }
  }

  if (stamp !== null && typeof stamp === "object") {
    const packageVersion = typeof pkg?.version === "string" ? pkg.version : inventory.packageVersion;
    let gitHead = expectedGitCommit;
    if (gitHead === null && typeof stamp.gitCommit === "string" && /^[0-9a-f]{40}$/.test(stamp.gitCommit)) {
      gitHead = stamp.gitCommit;
    }
    const metadataIssues = validateStampMetadata(stamp, {
      packageVersion,
      gitHead,
      gitDirty: false,
      requireCleanGit: true,
    });
    for (const message of metadataIssues) {
      addIssue("build-stamp-identity", "lib/build-stamp.json", message);
    }
    if (expectedGitCommit !== null && stamp.gitCommit !== expectedGitCommit) {
      addIssue(
        "build-stamp-commit-mismatch",
        "lib/build-stamp.json",
        `stamp gitCommit ${JSON.stringify(stamp.gitCommit)} != expected commit ${expectedGitCommit}`,
      );
    }

    const treeSrc = sourceTreeFingerprint(treeRoot);
    if (
      stamp.src?.sha256 !== treeSrc.sha256
      || stamp.src?.files !== treeSrc.files
      || stamp.src?.bytes !== treeSrc.bytes
    ) {
      addIssue(
        "build-stamp-src-mismatch",
        "lib/build-stamp.json",
        `stamp.src (${String(stamp.src?.files)} files/${String(stamp.src?.bytes)} B/${String(stamp.src?.sha256).slice(0, 12)}…) != packaged src (${treeSrc.files} files/${treeSrc.bytes} B/${treeSrc.sha256.slice(0, 12)}…)`,
      );
    }
    if (repoRoot !== null) {
      const repoSrc = sourceTreeFingerprint(repoRoot);
      if (stamp.src?.sha256 !== repoSrc.sha256) {
        addIssue(
          "build-stamp-repo-src-mismatch",
          "lib/build-stamp.json",
          `stamp.src ${String(stamp.src?.sha256).slice(0, 12)}… != repository src ${repoSrc.sha256.slice(0, 12)}… (rebuild after committing)`,
        );
      }
    }

    const artifacts = stamp.artifacts && typeof stamp.artifacts === "object" && !Array.isArray(stamp.artifacts)
      ? stamp.artifacts
      : {};
    const shippedSet = new Set(inventory.runtimeLibFiles);
    let matchedArtifacts = 0;
    for (const rel of inventory.runtimeLibFiles) {
      const expectedSha = artifacts[rel];
      const full = join(treeRoot, "lib", ...rel.split("/"));
      const actualSha = existsSync(full) ? fileSha256(full) : null;
      if (typeof expectedSha !== "string" || !/^[0-9a-f]{64}$/.test(expectedSha)) {
        addIssue("build-stamp-artifact-missing", `lib/${rel}`, `build-stamp.artifacts is missing a SHA-256 for ${rel}`);
      } else if (actualSha !== expectedSha) {
        addIssue(
          "build-stamp-artifact-mismatch",
          `lib/${rel}`,
          `packaged lib/${rel} sha256 ${String(actualSha).slice(0, 12)}… != build-stamp ${expectedSha.slice(0, 12)}…`,
        );
      } else {
        matchedArtifacts += 1;
      }
    }
    const allowedStampExtras = new Set(["test-exports.js"]);
    for (const key of Object.keys(artifacts)) {
      if (!shippedSet.has(key) && !allowedStampExtras.has(key)) {
        addIssue("build-stamp-unexpected-artifact", `lib/${key}`, `build-stamp lists unexpected artifact ${key}`);
      }
    }
    stampSummary = {
      packageVersion: stamp.packageVersion ?? null,
      gitCommit: stamp.gitCommit ?? null,
      gitDirty: stamp.gitDirty ?? null,
      buildId: stamp.buildId ?? null,
      builtAt: stamp.builtAt ?? null,
      matchedArtifacts,
      expectedArtifacts: inventory.runtimeLibFiles.length,
    };
  }

  const issueCodes = issues.map((issue) => issue.code);
  const inventoryFailures = issueCodes.filter((code) =>
    ["missing", "empty", "unexpected", "forbidden", "tarball-unsafe-entry"].includes(code),
  ).length;
  const packageFailures = issueCodes.filter((code) =>
    code.startsWith("package-") || code.startsWith("locale-") || code === "install-script-forbidden" || code === "unexpected-runtime-dependency",
  ).length;
  const stampFailures = issueCodes.filter((code) => code.startsWith("build-stamp")).length;

  return {
    ok: issues.length === 0,
    issues,
    missing,
    unexpected,
    forbidden,
    checks: {
      inventory: inventoryFailures === 0,
      packageJson: packageFailures === 0,
      buildStamp: stampFailures === 0,
    },
    counts: {
      files: actualFiles.length,
      expectedFiles: inventory.files.length,
      runtimeLibFiles: inventory.runtimeLibFiles.length,
      portraitAssets: inventory.counts.portraitAssets,
      locales: inventory.counts.locales,
      srcFiles: inventory.counts.srcFiles,
      migrations: inventory.counts.migrations,
    },
    stamp: stampSummary,
  };
}

/** Validate tar entry names before extraction: everything must live under `package/` and be safe. */
export function validateTarEntryNames(rawNames) {
  const issues = [];
  const seen = new Set();
  let fileEntries = 0;
  for (const raw of rawNames) {
    if (!raw) continue;
    const name = String(raw).replace(/\\/g, "/");
    if (seen.has(name)) {
      issues.push({ code: "tarball-duplicate-entry", path: name, message: `duplicate tar entry: ${name}` });
      continue;
    }
    seen.add(name);
    if (name.endsWith("/")) continue;
    fileEntries += 1;
    if (!name.startsWith("package/")) {
      issues.push({ code: "tarball-unsafe-entry", path: name, message: `tar entry outside package/: ${name}` });
      continue;
    }
    const rel = name.slice("package/".length);
    if (
      rel.length === 0
      || rel.includes("\\")
      || rel.startsWith("/")
      || rel.split("/").includes("..")
      || /^[A-Za-z]:/.test(rel)
    ) {
      issues.push({ code: "tarball-unsafe-entry", path: name, message: `unsafe tar entry name: ${name}` });
    }
  }
  return { issues, fileEntries };
}

/**
 * List, safely extract and verify a `.tgz` into a throw-away temp directory (always cleaned).
 * Returns the same shape as `verifyExtractedTree` plus `tarball: { path, bytes, sha256, entryCount }`.
 */
export function verifyTarball(tarballPath, inventory, options = {}) {
  const abs = resolve(tarballPath);
  const issues = [];
  if (!existsSync(abs)) {
    return {
      ok: false,
      issues: [{ code: "tarball-missing", path: abs, message: `tarball not found: ${abs}` }],
      missing: [],
      unexpected: [],
      forbidden: [],
      checks: { inventory: false, packageJson: false, buildStamp: false },
      counts: null,
      stamp: null,
      tarball: { path: abs, bytes: 0, sha256: null, entryCount: 0 },
    };
  }
  const bytes = statSync(abs).size;
  const sha256 = sha256File(abs);
  const listing = spawnSync("tar", ["-tzf", abs], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (listing.error || listing.status !== 0) {
    const detail = listing.error ? listing.error.message : String(listing.stderr ?? "").trim();
    issues.push({ code: "tarball-list-failed", path: abs, message: `cannot list tarball entries: ${detail}` });
    return {
      ok: false,
      issues,
      missing: [],
      unexpected: [],
      forbidden: [],
      checks: { inventory: false, packageJson: false, buildStamp: false },
      counts: null,
      stamp: null,
      tarball: { path: abs, bytes, sha256, entryCount: 0 },
    };
  }
  const rawNames = String(listing.stdout ?? "").split(/\r?\n/).filter((line) => line.length > 0);
  const entryCheck = validateTarEntryNames(rawNames);
  issues.push(...entryCheck.issues);
  if (issues.length > 0) {
    return {
      ok: false,
      issues,
      missing: [],
      unexpected: [],
      forbidden: [],
      checks: { inventory: false, packageJson: false, buildStamp: false },
      counts: null,
      stamp: null,
      tarball: { path: abs, bytes, sha256, entryCount: entryCheck.fileEntries },
    };
  }

  const temp = mkdtempSync(join(tmpdir(), "sf-onboarding-release-verify-"));
  try {
    const extraction = spawnSync("tar", ["-xzf", abs, "-C", temp], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (extraction.error || extraction.status !== 0) {
      const detail = extraction.error ? extraction.error.message : String(extraction.stderr ?? "").trim();
      issues.push({ code: "tarball-extract-failed", path: abs, message: `cannot extract tarball: ${detail}` });
      return {
        ok: false,
        issues,
        missing: [],
        unexpected: [],
        forbidden: [],
        checks: { inventory: false, packageJson: false, buildStamp: false },
        counts: null,
        stamp: null,
        tarball: { path: abs, bytes, sha256, entryCount: entryCheck.fileEntries },
      };
    }
    const treeRoot = join(temp, "package");
    if (!existsSync(treeRoot)) {
      issues.push({ code: "tarball-layout", path: "package/", message: "tarball has no package/ root directory" });
      return {
        ok: false,
        issues,
        missing: [],
        unexpected: [],
        forbidden: [],
        checks: { inventory: false, packageJson: false, buildStamp: false },
        counts: null,
        stamp: null,
        tarball: { path: abs, bytes, sha256, entryCount: entryCheck.fileEntries },
      };
    }
    const result = verifyExtractedTree(treeRoot, inventory, options);
    const combinedIssues = [...issues, ...result.issues];
    return {
      ...result,
      issues: combinedIssues,
      ok: combinedIssues.length === 0,
      tarball: { path: abs, bytes, sha256, entryCount: entryCheck.fileEntries },
    };
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  }
}
