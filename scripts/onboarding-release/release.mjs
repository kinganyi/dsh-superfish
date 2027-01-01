#!/usr/bin/env node
/**
 * Prebuilt tarball builder + verifier for `dsh-superfish` onboarding releases.
 *
 * The SAME prebuilt `.tgz` is intended for both npm and GitHub Release attachments. This tool
 * NEVER uploads or publishes anything: it only runs `npm pack --ignore-scripts` locally, extracts
 * the tarball into a temp directory, verifies the complete runtime inventory + build stamp, and
 * writes the SHA-256 checksum file + machine-readable summary next to the tarball.
 *
 * Usage:
 *   node scripts/onboarding-release/release.mjs pack [--out-dir <dir>]
 *   node scripts/onboarding-release/release.mjs verify <tarball> [--json]
 *   node scripts/onboarding-release/release.mjs --help
 *
 * Exit codes: 0 = PASS, 1 = verification/pack failure, 2 = usage error.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readGitState } from "../build-info.mjs";
import { isMainModule } from "../lib/cli.mjs";
import {
  deriveExpectedInventory,
  verifyExtractedTree,
  verifyTarball,
} from "./verify-lib.mjs";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_OUT_DIR = join("dist", "onboarding-release");

const USAGE = `Usage:
  node scripts/onboarding-release/release.mjs pack [--out-dir <dir>]
  node scripts/onboarding-release/release.mjs verify <tarball> [--json]
  node scripts/onboarding-release/release.mjs --help

pack   (default) requires a clean git worktree + clean build (lib/build-stamp.json matches HEAD),
       runs \`npm pack --ignore-scripts\`, verifies the extracted tarball, and writes
       <tarball>.sha256 + release-summary.json into the output directory (default: dist/onboarding-release).
verify verifies an existing tarball against the repository's derived release inventory + git HEAD.
This tool never uploads or publishes.`;

function redact(text) {
  // Never echo tokens that may appear in npm/CLI output.
  return String(text ?? "")
    .replace(/\/\/[^\s/@]+:[^\s/@]+@/g, "//<redacted>@")
    .replace(/(token=)[^&\s]+/gi, "$1<redacted>");
}

function tail(text, lines = 40) {
  return redact(text).split(/\r?\n/).filter((line) => line.length > 0).slice(-lines).join("\n");
}

function printIssues(issues, limit = 80) {
  for (const issue of issues.slice(0, limit)) {
    console.error(`  ✗ ${issue.path} [${issue.code}] ${issue.message}`);
  }
  if (issues.length > limit) console.error(`  … ${issues.length - limit} more issue(s)`);
}

function printVerifyReport(result, label) {
  const t = result.tarball ?? null;
  console.log(`[onboarding-release] ${label}`);
  if (t) {
    if (t.path) console.log(`  tarball: ${t.path}`);
    if (t.sha256) console.log(`  sha256: ${t.sha256}`);
    if (typeof t.bytes === "number" && t.bytes > 0) console.log(`  bytes: ${t.bytes}`);
    if (typeof t.entryCount === "number") console.log(`  tar file entries: ${t.entryCount}`);
  }
  if (result.counts) {
    const c = result.counts;
    console.log(
      `  files: ${c.files} (expected ${c.expectedFiles}) · runtime lib files: ${c.runtimeLibFiles} · portrait-assets: ${c.portraitAssets} · locales: ${c.locales} · src: ${c.srcFiles}`,
    );
    console.log(
      `  migrations: control=${c.migrations.control} memory=${c.migrations.memory} corpus=${c.migrations.corpus} total=${c.migrations.total}`,
    );
  }
  if (result.stamp) {
    const s = result.stamp;
    console.log(
      `  build-stamp: packageVersion=${s.packageVersion} gitCommit=${s.gitCommit} gitDirty=${String(s.gitDirty)} buildId=${s.buildId} artifactsMatched=${s.matchedArtifacts}/${s.expectedArtifacts}`,
    );
  }
  if (Array.isArray(result.missing) && result.missing.length > 0) {
    console.log(`  missing/empty (${result.missing.length}): ${result.missing.join(", ")}`);
  }
  if (Array.isArray(result.unexpected) && result.unexpected.length > 0) {
    console.log(`  unexpected (${result.unexpected.length}): ${result.unexpected.join(", ")}`);
  }
  if (Array.isArray(result.forbidden) && result.forbidden.length > 0) {
    console.log(`  forbidden (${result.forbidden.length}): ${result.forbidden.join(", ")}`);
  }
  if (result.ok) {
    console.log("  PASS");
  } else {
    console.error(`  FAIL (${result.issues.length} issue(s))`);
    printIssues(result.issues, 80);
  }
}

export function resolveNpmCli(execPath = process.execPath) {
  const candidates = [];
  if (process.env.npm_execpath && /npm-cli\.js$/i.test(process.env.npm_execpath)) {
    candidates.push(process.env.npm_execpath);
  }
  const nodeDir = dirname(execPath);
  candidates.push(join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"));
  candidates.push(join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Arguments passed to the real `npm-cli.js` via `process.execPath` (never a shell string). */
export function buildNpmPackArgs(outDir) {
  return ["pack", "--ignore-scripts", "--json", "--pack-destination", outDir];
}

/**
 * Sanitized env for the npm pack child: drop every inherited `npm_config_*` / `npm_lifecycle_*`
 * override (which could re-enable scripts, swap registries or alter publish-related settings)
 * and pin the safe values explicitly. `--ignore-scripts` is also passed on argv.
 */
export function buildNpmPackEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (typeof key !== "string") continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("NPM_CONFIG_") || upper.startsWith("NPM_LIFECYCLE_")) continue;
    env[key] = value;
  }
  env.npm_config_ignore_scripts = "true";
  env.npm_config_update_notifier = "false";
  env.npm_config_audit = "false";
  env.npm_config_fund = "false";
  env.NO_COLOR = "1";
  return env;
}

/**
 * Run `npm pack --ignore-scripts` through the resolved `npm-cli.js` with `process.execPath`
 * and an argument array — no `shell: true`, so `--out-dir` values with spaces / CJK / shell
 * metacharacters are passed verbatim and never interpreted by a command shell.
 */
export function runNpmPackCli({
  root,
  outDir,
  execPath = process.execPath,
  npmCliPath = resolveNpmCli(execPath),
  baseEnv = process.env,
}) {
  if (!npmCliPath) {
    return {
      error: { message: "cannot locate npm-cli.js next to the Node executable" },
      status: null,
      stdout: "",
      stderr: "",
      npmCliMissing: true,
    };
  }
  return spawnSync(execPath, [npmCliPath, ...buildNpmPackArgs(outDir)], {
    cwd: root,
    env: buildNpmPackEnv(baseEnv),
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
}

function parseNpmPackJson(stdout) {
  const text = String(stdout ?? "");
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("npm pack --json produced no JSON array");
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(parsed) || parsed.length !== 1 || typeof parsed[0] !== "object" || parsed[0] === null) {
    throw new Error("npm pack --json did not return exactly one tarball record");
  }
  return parsed[0];
}

function runPack(root, args) {
  let outDirArg = null;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--out-dir") {
      outDirArg = args[i + 1];
      i += 1;
      if (!outDirArg) {
        console.error("[onboarding-release] usage error: --out-dir requires a non-empty value");
        return 2;
      }
    } else if (token.startsWith("--out-dir=")) {
      outDirArg = token.slice("--out-dir=".length);
      if (!outDirArg) {
        console.error("[onboarding-release] usage error: --out-dir requires a non-empty value");
        return 2;
      }
    } else {
      console.error(`[onboarding-release] usage error: unknown pack option: ${token}`);
      return 2;
    }
  }

  // 1) Clean-tree gate: a release tarball must come from a committed, clean tree.
  const git = readGitState(root);
  if (!git.head) {
    console.error("[onboarding-release] FAIL: git HEAD is unavailable; release tarballs require a git checkout");
    return 1;
  }
  if (git.dirty !== false) {
    console.error(
      "[onboarding-release] FAIL: git worktree is not clean. Commit the release sources, then run `node scripts/build.mjs` and retry.",
    );
    return 1;
  }

  // 2) Clean-build contract (build-artifact-check --require-clean-git) + independent derived inventory.
  const preflight = spawnSync(
    process.execPath,
    [join(root, "scripts", "build-artifact-check.mjs"), "--require-clean-git"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  if (preflight.error || preflight.status !== 0) {
    console.error("[onboarding-release] FAIL: build-artifact-check --require-clean-git did not pass.");
    if (preflight.stdout) console.error(tail(preflight.stdout, 30));
    if (preflight.stderr) console.error(tail(preflight.stderr, 30));
    console.error("Run `node scripts/build.mjs` on the clean commit, then retry.");
    return 1;
  }

  let inventory;
  try {
    inventory = deriveExpectedInventory(root);
  } catch (error) {
    console.error(`[onboarding-release] FAIL: cannot derive release inventory: ${error.message}`);
    return 1;
  }
  if (inventory.issues.length > 0) {
    console.error(`[onboarding-release] FAIL: release inventory has ${inventory.issues.length} configuration issue(s):`);
    printIssues(inventory.issues);
    return 1;
  }
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (pkg.name !== inventory.packageName || pkg.version !== inventory.packageVersion) {
    console.error("[onboarding-release] FAIL: package identity changed between reads");
    return 1;
  }

  const repoCheck = verifyExtractedTree(root, inventory, {
    repoRoot: root,
    expectedGitCommit: git.head,
    allowExtra: true,
  });
  if (!repoCheck.ok) {
    console.error(`[onboarding-release] FAIL: repository build tree is not release-ready (${repoCheck.issues.length} issue(s)):`);
    printIssues(repoCheck.issues);
    console.error("Run `node scripts/build.mjs` on the clean commit, then retry.");
    return 1;
  }

  // 3) npm pack --ignore-scripts (no lifecycle script can run; no publish/upload is ever attempted).
  const outDir = resolve(root, outDirArg ?? DEFAULT_OUT_DIR);
  mkdirSync(outDir, { recursive: true });
  const expectedFilename = `${pkg.name}-${pkg.version}.tgz`;
  const tarballPath = join(outDir, expectedFilename);
  if (existsSync(tarballPath)) rmSync(tarballPath, { force: true });

  const packed = runNpmPackCli({ root, outDir });
  if (packed.error || packed.status !== 0) {
    const detail = packed.npmCliMissing
      ? packed.error.message
      : packed.error
        ? packed.error.message
        : `exit ${String(packed.status)}`;
    console.error(`[onboarding-release] FAIL: npm pack --ignore-scripts failed (${detail})`);
    if (packed.stderr) console.error(tail(packed.stderr, 30));
    return 1;
  }
  let packInfo;
  try {
    packInfo = parseNpmPackJson(packed.stdout);
  } catch (error) {
    console.error(`[onboarding-release] FAIL: ${error.message}`);
    if (packed.stderr) console.error(tail(packed.stderr, 20));
    return 1;
  }
  if (packInfo.filename !== expectedFilename) {
    console.error(
      `[onboarding-release] FAIL: npm pack produced ${JSON.stringify(packInfo.filename)} instead of ${JSON.stringify(expectedFilename)}`,
    );
    return 1;
  }
  if (!existsSync(tarballPath)) {
    console.error(`[onboarding-release] FAIL: expected tarball was not created: ${tarballPath}`);
    return 1;
  }
  const actualBytes = statSync(tarballPath).size;
  if (typeof packInfo.size === "number" && packInfo.size !== actualBytes) {
    console.error(
      `[onboarding-release] FAIL: tarball byte size ${actualBytes} != npm pack reported ${packInfo.size}`,
    );
    return 1;
  }

  // 4) Extract + verify full inventory / build stamp / artifact hashes.
  const verification = verifyTarball(tarballPath, inventory, {
    repoRoot: root,
    expectedGitCommit: git.head,
  });
  printVerifyReport(verification, "packed tarball verification");

  const sha256 = verification.tarball?.sha256 ?? null;
  if (verification.ok && typeof sha256 === "string" && sha256.length === 64) {
    const checksumPath = `${tarballPath}.sha256`;
    writeFileSync(checksumPath, `${sha256}  ${expectedFilename}\n`, "utf8");
    const summary = {
      tool: "onboarding-release",
      schemaVersion: 1,
      package: { name: pkg.name, version: pkg.version },
      gitCommit: git.head,
      tarball: {
        file: expectedFilename,
        path: tarballPath,
        bytes: actualBytes,
        sha256,
      },
      build: {
        buildId: verification.stamp?.buildId ?? null,
        builtAt: verification.stamp?.builtAt ?? null,
        gitDirty: verification.stamp?.gitDirty ?? null,
      },
      inventory: {
        files: inventory.counts.files,
        runtimeLibFiles: inventory.counts.runtimeLibFiles,
        portraitAssets: inventory.counts.portraitAssets,
        portraitAssetNames: inventory.sources.manifestAssets,
        locales: inventory.counts.locales,
        srcFiles: inventory.counts.srcFiles,
        migrations: inventory.counts.migrations,
      },
      verification: {
        ok: verification.ok,
        issues: verification.issues,
      },
    };
    writeFileSync(join(outDir, "release-summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    console.log(`[onboarding-release] tarball: ${tarballPath}`);
    console.log(`[onboarding-release] sha256: ${sha256}`);
    console.log(`[onboarding-release] checksum: ${checksumPath}`);
    console.log(`[onboarding-release] summary: ${join(outDir, "release-summary.json")}`);
    console.log(`[onboarding-release] PASS · ${inventory.counts.files} files verified · git ${git.head}`);
    return 0;
  }
  console.error("[onboarding-release] FAIL: tarball verification failed; checksum/summary not written as PASS");
  return 1;
}

function runVerify(root, args) {
  let tarball = null;
  let json = false;
  for (const token of args) {
    if (token === "--json") json = true;
    else if (!token.startsWith("-") && tarball === null) tarball = token;
    else {
      console.error(`[onboarding-release] usage error: unknown verify argument: ${token}`);
      return 2;
    }
  }
  if (!tarball) {
    console.error("[onboarding-release] usage error: verify requires a tarball path");
    return 2;
  }
  let inventory;
  try {
    inventory = deriveExpectedInventory(root);
  } catch (error) {
    console.error(`[onboarding-release] FAIL: cannot derive release inventory: ${error.message}`);
    return 1;
  }
  if (inventory.issues.length > 0) {
    console.error(`[onboarding-release] FAIL: release inventory has ${inventory.issues.length} configuration issue(s):`);
    printIssues(inventory.issues);
    return 1;
  }
  const git = readGitState(root);
  const result = verifyTarball(resolve(tarball), inventory, {
    repoRoot: root,
    expectedGitCommit: git.head ?? null,
  });
  if (json) console.log(JSON.stringify(result, null, 2));
  else printVerifyReport(result, `verify ${resolve(tarball)}`);
  return result.ok ? 0 : 1;
}

export function main(argv = process.argv.slice(2)) {
  const tokens = Array.isArray(argv) ? argv.map(String) : [];
  const [first, ...rest] = tokens;
  if (first === "--help" || first === "-h" || first === "help") {
    console.log(USAGE);
    return 0;
  }
  if (first === undefined || first === "pack") {
    return runPack(REPO_ROOT, rest);
  }
  if (first === "verify") {
    return runVerify(REPO_ROOT, rest);
  }
  console.error(`[onboarding-release] usage error: unknown command: ${first}`);
  console.error(USAGE);
  return 2;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
