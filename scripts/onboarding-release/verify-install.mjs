#!/usr/bin/env node
/**
 * Real isolated install acceptance for an onboarding release tarball.
 *
 * What it does (all inside a brand-new temp directory under the OS temp root — NEVER the formal
 * DSH home/profiles and never the `desktop` profile):
 *   1. verifies the tarball itself (inventory + build stamp + hashes);
 *   2. runs the official DSH CLI: `dsh plugin --profile <profile> add <tarball>`;
 *   3. checks four-way consistency:
 *        (a) profile package.json dependency declaration points at the tarball;
 *        (b) pnpm-lock.yaml importer specifier/version + package entry version + sha512 integrity;
 *        (c) node_modules/dsh-superfish realpath is a real directory inside the isolated profile;
 *        (d) installed lib/build-stamp.json agrees with package.json + tarball + repo HEAD, and the
 *            installed tree passes the full inventory/artifact-hash verification;
 *   4. boots the isolated profile (`--no-open --port <free port>`), waits for the tokenized URL,
 *      exchanges it for a session cookie, probes `/superfish/api/health` and every portrait asset
 *      route (WebP/SVG GET 200, MP4 Range 206), then stops the host by its own PID;
 *   5. writes a JSON report and removes its temp directory (unless --keep).
 *
 * Usage:
 *   node scripts/onboarding-release/verify-install.mjs --tarball <path> [options]
 * Options:
 *   --tarball <path>   release .tgz to install (required)
 *   --profile <name>   isolated profile name (default: web; `desktop` is rejected)
 *   --cli <path>       DSH CLI entry (default: $DSH_CLI or discovered DSH source root)
 *   --report <path>    JSON report output (default: dist/onboarding-release/install-acceptance.json)
 *   --skip-boot        install + four-consistency only, skip host boot/HTTP probes
 *   --keep             keep the temp install directory for inspection
 *   --help
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readGitState } from "../build-info.mjs";
import { dshRootCandidates } from "../toolchain.mjs";
import { isMainModule } from "../lib/cli.mjs";
import {
  deriveExpectedInventory,
  sha256File,
  toPosix,
  verifyExtractedTree,
  verifyTarball,
} from "./verify-lib.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_REPORT = join("dist", "onboarding-release", "install-acceptance.json");
const USAGE = `Usage: node scripts/onboarding-release/verify-install.mjs --tarball <path> [--profile web] [--cli <dsh-cli>] [--report <json>] [--skip-boot] [--keep]`;

function redact(text) {
  return String(text ?? "")
    .replace(/([?&]token=)[^&\s"']+/gi, "$1<redacted>")
    .replace(/(cookie["']?\s*[:=]\s*)[^\r\n]+/gi, "$1<redacted>")
    .replace(/(dsh-auth-)[A-Za-z0-9_-]+/g, "$1<redacted>");
}

/**
 * Redact a tokenized redirect `location` before it is written into the JSON report.
 * Keeps the URL structure intact; any `token` query parameter value becomes `REDACTED`.
 */
export function redactTokenLocation(location) {
  if (typeof location !== "string" || location.length === 0) return location ?? null;
  try {
    const url = new URL(location);
    if (url.searchParams.has("token")) {
      url.searchParams.set("token", "REDACTED");
    }
    return url.toString();
  } catch {
    return location.replace(/(\btoken=)[^&#\s"']*/gi, "$1REDACTED");
  }
}

/**
 * Build a sanitized child-process env for every isolated `dsh` CLI / host subprocess.
 *
 * Isolation rules:
 *  - Drop every `SUPERFISH_*` variable inherited from the caller shell (they can redirect data /
 *    corpus / guide workspace / desktop presence / bridge credentials to formal locations).
 *  - Explicitly pin `SUPERFISH_DATA_DIR` to `<base>/data/superfish` inside the throw-away temp
 *    base. `resolveDefaultDataDir()` uses `SUPERFISH_DATA_DIR` verbatim as the data directory
 *    (the directory that directly holds control.sqlite / memory.sqlite / corpus.sqlite), so the
 *    host and the health `dataDir` probe are both anchored to this exact temp path and cleanup's
 *    `rmSync(base)` removes every byte.
 *  - Keep ordinary host variables (PATH / SystemRoot / USERPROFILE / TEMP ...) untouched.
 */
export function buildIsolatedEnv(baseEnv, { base, home }) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (typeof key !== "string") continue;
    if (key.toUpperCase().startsWith("SUPERFISH_")) continue;
    env[key] = value;
  }
  env.DSH_HOME = home;
  env.SUPERFISH_DATA_DIR = join(base, "data", "superfish");
  return env;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function samePath(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let ra = a;
  let rb = b;
  try {
    ra = realpathSync.native(a);
  } catch {
    /* keep lexical */
  }
  try {
    rb = realpathSync.native(b);
  } catch {
    /* keep lexical */
  }
  const norm = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  return norm(ra) === norm(rb);
}

function resolveFileSpec(spec, baseDir) {
  if (typeof spec !== "string") return null;
  const raw = spec.trim();
  if (!raw.startsWith("file:")) return null;
  let target = raw.slice("file:".length);
  if (target.startsWith("//")) target = target.slice(2);
  if (/^\/[A-Za-z]:/.test(target)) target = target.slice(1);
  try {
    target = decodeURIComponent(target);
  } catch {
    /* keep raw */
  }
  return isAbsolute(target) ? resolve(target) : resolve(baseDir, target);
}

/** Minimal structural reader for the pnpm v9 lockfile importer/package entries we rely on. */
export function parsePnpmLockDshSuperfish(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const result = {
    importerSpecifier: null,
    importerVersion: null,
    packageKey: null,
    packageVersion: null,
    resolution: null,
    integrity: null,
    tarball: null,
  };
  let section = "";
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (raw.length > 0 && !/^\s/.test(raw)) {
      section = trimmed;
      continue;
    }
    if (section === "importers:" && raw.startsWith("      dsh-superfish:") && trimmed === "dsh-superfish:") {
      let j = i + 1;
      while (j < lines.length && /^ {8}\S/.test(lines[j])) {
        const field = lines[j].trim();
        if (field.startsWith("specifier:")) {
          result.importerSpecifier = field.slice("specifier:".length).trim().replace(/^['"]|['"]$/g, "");
        } else if (field.startsWith("version:")) {
          result.importerVersion = field.slice("version:".length).trim().replace(/^['"]|['"]$/g, "");
        }
        j += 1;
      }
    }
    if (section === "packages:" && raw.startsWith("  dsh-superfish@") && trimmed.endsWith(":")) {
      result.packageKey = trimmed.slice(0, -1);
      let j = i + 1;
      while (j < lines.length && /^ {4}\S/.test(lines[j])) {
        const field = lines[j].trim();
        if (field.startsWith("version:")) {
          result.packageVersion = field.slice("version:".length).trim().replace(/^['"]|['"]$/g, "");
        } else if (field.startsWith("resolution:")) {
          const resolution = field.slice("resolution:".length).trim();
          result.resolution = resolution;
          const integrityMatch = /integrity:\s*(sha\d+-[A-Za-z0-9+/=]+)/.exec(resolution);
          if (integrityMatch) result.integrity = integrityMatch[1];
          const tarballMatch = /tarball:\s*(file:[^,}\s]+)/.exec(resolution);
          if (tarballMatch) result.tarball = tarballMatch[1];
        }
        j += 1;
      }
    }
  }
  return result;
}

async function findFreePort() {
  return await new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function findCliCli(root, explicit) {
  const candidates = [];
  if (explicit) candidates.push(resolve(explicit));
  if (process.env.DSH_CLI) candidates.push(resolve(process.env.DSH_CLI));
  for (const rootCandidate of dshRootCandidates()) {
    candidates.push(join(rootCandidate.root, "apps", "cli", "lib", "bin.js"));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function runCliVersion(cliPath, base) {
  const versionScratchBase = join(base, "version-check");
  const versionHome = join(versionScratchBase, "home");
  mkdirSync(versionHome, { recursive: true });
  try {
    const res = spawnSync(process.execPath, [cliPath, "--version"], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      env: buildIsolatedEnv(process.env, {
        base: versionScratchBase,
        home: versionHome,
      }),
    });
    return {
      command: "node <dsh-cli> --version",
      exitCode: res.status,
      version: String(res.stdout ?? "").trim() || null,
      scratchWithinBase: true,
    };
  } finally {
    try {
      rmSync(versionScratchBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch { /* outer base cleanup handles any locked residue */ }
  }
}

function spawnHost(cliPath, profile, home, work, port, base) {
  const child = spawn(
    process.execPath,
    [cliPath, "--profile", profile, "--no-open", "--port", String(port)],
    {
      cwd: work,
      env: buildIsolatedEnv(process.env, { base, home }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const state = { stdout: "", stderr: "", exit: null };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    state.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    state.stderr += chunk;
  });
  child.on("exit", (code, signal) => {
    state.exit = { code, signal };
  });
  return { child, state };
}

async function stopHost(child) {
  if (!child || child.pid === undefined) return { stopped: true, alreadyExited: true };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { stopped: true, alreadyExited: true, pid: child.pid };
  }
  const pid = child.pid;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
  const start = Date.now();
  while (Date.now() - start < 15_000 && child.exitCode === null && child.signalCode === null) {
    await sleep(200);
  }
  if (child.exitCode === null && child.signalCode === null && process.platform !== "win32") {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  return {
    stopped: child.exitCode !== null || child.signalCode !== null,
    pid,
    exitCode: child.exitCode,
    signal: child.signalCode,
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function writeReport(reportPath, report) {
  const full = resolve(REPO_ROOT, reportPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return full;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = {
    tarball: null,
    profile: "web",
    cli: null,
    report: DEFAULT_REPORT,
    skipBoot: false,
    keep: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      console.log(USAGE);
      return 0;
    }
    const takeValue = (flag) => {
      const eq = token.indexOf("=");
      if (eq >= 0) return token.slice(eq + 1);
      const next = argv[i + 1];
      i += 1;
      if (!next) throw new Error(`${flag} requires a value`);
      return next;
    };
    try {
      if (token === "--tarball" || token.startsWith("--tarball=")) opts.tarball = takeValue("--tarball");
      else if (token === "--profile" || token.startsWith("--profile=")) opts.profile = takeValue("--profile");
      else if (token === "--cli" || token.startsWith("--cli=")) opts.cli = takeValue("--cli");
      else if (token === "--report" || token.startsWith("--report=")) opts.report = takeValue("--report");
      else if (token === "--skip-boot") opts.skipBoot = true;
      else if (token === "--keep") opts.keep = true;
      else {
        console.error(`[verify-install] usage error: unknown argument: ${token}`);
        return 2;
      }
    } catch (error) {
      console.error(`[verify-install] usage error: ${error.message}`);
      return 2;
    }
  }
  if (!opts.tarball) {
    console.error("[verify-install] usage error: --tarball <path> is required");
    console.error(USAGE);
    return 2;
  }
  if (
    String(opts.profile).toLowerCase() === "desktop"
    || !/^[A-Za-z0-9._-]+$/.test(opts.profile)
    || opts.profile === "."
    || opts.profile === ".."
  ) {
    console.error("[verify-install] usage error: --profile must be a simple isolated profile name (desktop is reserved)");
    return 2;
  }
  const tarball = resolve(opts.tarball);
  if (!existsSync(tarball)) {
    console.error(`[verify-install] FAIL: tarball not found: ${tarball}`);
    return 1;
  }
  const cliPath = findCliCli(REPO_ROOT, opts.cli);
  if (!cliPath) {
    console.error("[verify-install] FAIL: cannot locate the official DSH CLI (pass --cli or set DSH_CLI / DSH_SOURCE)");
    return 1;
  }

  const report = {
    tool: "onboarding-release-install-acceptance",
    schemaVersion: 1,
    asOf: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    tarball: { path: tarball, bytes: statSync(tarball).size, sha256: sha256File(tarball) },
    cli: {
      path: cliPath,
      version: { command: "node <dsh-cli> --version", exitCode: null, version: null },
    },
    profile: opts.profile,
    isolated: null,
    tarballVerification: null,
    commands: [],
    fourConsistency: null,
    boot: { skipped: opts.skipBoot },
    cleanup: null,
    ok: false,
    failures: [],
  };

  const failures = report.failures;
  const fail = (message) => {
    failures.push(message);
  };

  // 0) Tarball self-verification (repo HEAD + inventory + build stamp).
  const inventory = deriveExpectedInventory(REPO_ROOT);
  const git = readGitState(REPO_ROOT);
  if (inventory.issues.length > 0) {
    console.error(`[verify-install] FAIL: release inventory has issues: ${inventory.issues.map((issue) => issue.message).join("; ")}`);
    return 1;
  }
  const tarballVerify = verifyTarball(tarball, inventory, {
    repoRoot: REPO_ROOT,
    expectedGitCommit: git.head ?? null,
  });
  report.tarballVerification = {
    ok: tarballVerify.ok,
    issues: tarballVerify.issues,
    counts: tarballVerify.counts,
    stamp: tarballVerify.stamp,
  };
  if (!tarballVerify.ok) {
    fail(`tarball verification failed (${tarballVerify.issues.length} issue(s))`);
    for (const issue of tarballVerify.issues.slice(0, 10)) console.error(`  ✗ ${issue.path}: ${issue.message}`);
    const reportFile = writeReport(opts.report, report);
    console.error(`[verify-install] FAIL · report: ${reportFile}`);
    return 1;
  }
  const expectedVersion = inventory.packageVersion;
  const expectedCommit = git.head;
  const expectedBuildId = tarballVerify.stamp?.buildId ?? null;

  // 1) Fresh isolated temp home (sibling `.dsh-data` stays inside the same temp base).
  const base = mkdtempSync(join(tmpdir(), "sf-onboard-install-"));
  const home = join(base, "home");
  const work = join(base, "work");
  const expectedDataDir = join(base, "data", "superfish");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  report.isolated = {
    base,
    dshHome: home,
    workDir: work,
    profilesDir: join(home, "profiles"),
    dataDir: expectedDataDir,
    superfishDataDirEnv: expectedDataDir,
  };

  let host = null;
  let exitCode = 1;
  try {
    report.cli.version = runCliVersion(cliPath, base);
    // 2) Official CLI add.
    const addStarted = Date.now();
    const addRes = spawnSync(
      process.execPath,
      [cliPath, "plugin", "--profile", opts.profile, "add", tarball],
      {
        cwd: work,
        env: buildIsolatedEnv(process.env, { base, home }),
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 300_000,
        windowsHide: true,
      },
    );
    report.commands.push({
      step: "dsh-plugin-add",
      command: "node <dsh-cli> plugin --profile " + opts.profile + " add <tarball>",
      exitCode: addRes.status,
      durationMs: Date.now() - addStarted,
      stdoutTail: redact(String(addRes.stdout ?? "").trim().split(/\r?\n/).slice(-12).join("\n")),
      stderrTail: redact(String(addRes.stderr ?? "").trim().split(/\r?\n/).slice(-12).join("\n")),
    });
    if (addRes.error || addRes.status !== 0) {
      fail(`official CLI add failed (status=${String(addRes.status)}${addRes.error ? `, ${addRes.error.message}` : ""})`);
      console.error(`[verify-install] FAIL: official CLI add failed; stderr tail:\n${redact(String(addRes.stderr ?? "")).slice(-2000)}`);
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* best-effort cleanup; the finally block retries */
      }
      report.cleanup = { tempDirRemoved: !existsSync(base) };
      const reportFile = writeReport(opts.report, report);
      console.error(`[verify-install] report: ${reportFile}`);
      return 1;
    }

    // 3) Four-way consistency.
    const profileDir = join(home, "profiles", opts.profile);
    const profilePkgPath = join(profileDir, "package.json");
    const lockPath = join(profileDir, "pnpm-lock.yaml");
    const installedLink = join(profileDir, "node_modules", "dsh-superfish");
    const consistency = {
      dependencyDeclaration: { ok: false, detail: null },
      lockfile: { ok: false, detail: null },
      installedPath: { ok: false, detail: null },
      buildStamp: { ok: false, detail: null },
    };
    report.fourConsistency = consistency;

    let profilePkg = null;
    try {
      profilePkg = JSON.parse(readFileSync(profilePkgPath, "utf8"));
    } catch (error) {
      fail(`cannot read profile package.json: ${error.message}`);
    }
    const depSpec = profilePkg?.dependencies?.["dsh-superfish"] ?? null;
    const depSpecPath = depSpec ? resolveFileSpec(depSpec, profileDir) : null;
    const depPathMatches = depSpecPath !== null && samePath(depSpecPath, tarball);
    consistency.dependencyDeclaration = {
      ok: typeof depSpec === "string" && depPathMatches,
      detail: {
        declared: depSpec,
        resolvedTarball: depSpecPath,
        matchesTarball: depPathMatches,
        profileBundles: profilePkg?.dsh?.profile?.bundles ?? null,
      },
    };
    if (!consistency.dependencyDeclaration.ok) {
      fail(`profile package.json does not declare dsh-superfish via the tarball (got ${JSON.stringify(depSpec)})`);
    }

    let lock = null;
    try {
      lock = parsePnpmLockDshSuperfish(readFileSync(lockPath, "utf8"));
    } catch (error) {
      fail(`cannot read pnpm-lock.yaml: ${error.message}`);
    }
    const tarballSha512Base64 = createHash("sha512").update(readFileSync(tarball)).digest("base64");
    const expectedIntegrity = `sha512-${tarballSha512Base64}`;
    const lockTarballPath = lock?.tarball ? resolveFileSpec(lock.tarball, profileDir) : null;
    const lockTarballMatches = lockTarballPath !== null && samePath(lockTarballPath, tarball);
    const lockSpecifierMatches = typeof depSpec === "string" && lock?.importerSpecifier === depSpec;
    const lockVersionMatches = lock?.importerVersion === depSpec || (lockTarballPath !== null && samePath(lockTarballPath, tarball));
    const lockPackageVersionMatches = lock?.packageVersion === expectedVersion;
    const lockIntegrityMatches = lock?.integrity === expectedIntegrity;
    consistency.lockfile = {
      ok: Boolean(
        lockSpecifierMatches
        && lockVersionMatches
        && lockPackageVersionMatches
        && lockIntegrityMatches
        && lockTarballMatches,
      ),
      detail: {
        importerSpecifier: lock?.importerSpecifier ?? null,
        importerVersion: lock?.importerVersion ?? null,
        packageKey: lock?.packageKey ?? null,
        packageVersion: lock?.packageVersion ?? null,
        integrityMatches: lockIntegrityMatches,
        expectedIntegrity,
        actualIntegrity: lock?.integrity ?? null,
        lockTarballMatches,
        specifierMatches: lockSpecifierMatches,
        versionMatches: lockVersionMatches,
      },
    };
    if (!consistency.lockfile.ok) {
      fail("pnpm-lock.yaml specifier/version/integrity does not match the installed tarball");
    }

    let installedRealpath = null;
    let linkIsDirectory = false;
    let linkIsSymbolicLink = false;
    try {
      const linkStat = lstatSync(installedLink);
      linkIsDirectory = linkStat.isDirectory();
      linkIsSymbolicLink = linkStat.isSymbolicLink();
      installedRealpath = realpathSync.native(installedLink);
    } catch (error) {
      fail(`node_modules/dsh-superfish is missing: ${error.message}`);
    }
    const homeReal = realpathSync.native(home);
    const profileReal = realpathSync.native(profileDir);
    const insideIsolatedHome = installedRealpath !== null
      && (installedRealpath === homeReal || installedRealpath.startsWith(homeReal + sep));
    const installedPkgPath = installedRealpath ? join(installedRealpath, "package.json") : null;
    let installedPkg = null;
    try {
      installedPkg = installedPkgPath ? JSON.parse(readFileSync(installedPkgPath, "utf8")) : null;
    } catch {
      installedPkg = null;
    }
    const installedVersionMatches = installedPkg?.version === expectedVersion && installedPkg?.name === "dsh-superfish";
    consistency.installedPath = {
      ok: Boolean(installedRealpath !== null && insideIsolatedHome && installedVersionMatches),
      detail: {
        nodeModulesPath: installedLink,
        realpath: installedRealpath,
        isDirectory: linkIsDirectory,
        isSymbolicLink: linkIsSymbolicLink,
        insideIsolatedHome,
        isolatedProfileRealpath: profileReal,
        installedName: installedPkg?.name ?? null,
        installedVersion: installedPkg?.version ?? null,
        versionMatches: installedVersionMatches,
        // Explicitly true: realpath is under the throw-away isolated home, not a shared/formal profile.
        realpathRelativeToIsolatedHome: installedRealpath && installedRealpath.startsWith(homeReal + sep)
          ? toPosix(installedRealpath.slice(homeReal.length + 1))
          : null,
      },
    };
    if (!consistency.installedPath.ok) {
      fail("node_modules/dsh-superfish realpath/package does not match the isolated installation");
    }

    let installedStamp = null;
    try {
      installedStamp = installedRealpath ? JSON.parse(readFileSync(join(installedRealpath, "lib", "build-stamp.json"), "utf8")) : null;
    } catch {
      installedStamp = null;
    }
    const tarballStamp = tarballVerify.stamp;
    const stampFieldsMatch = installedStamp !== null
      && installedStamp.packageVersion === expectedVersion
      && installedStamp.gitCommit === expectedCommit
      && installedStamp.gitDirty === false
      && installedStamp.buildId === expectedBuildId
      && installedStamp.builtAt === tarballStamp?.builtAt;
    const installedTreeVerify = installedRealpath !== null
      ? verifyExtractedTree(installedRealpath, inventory, {
          repoRoot: REPO_ROOT,
          expectedGitCommit: expectedCommit,
        })
      : { ok: false, issues: [{ code: "not-installed", path: installedLink, message: "module not installed" }] };
    consistency.buildStamp = {
      ok: Boolean(stampFieldsMatch && installedTreeVerify.ok),
      detail: {
        installedStamp: installedStamp === null
          ? null
          : {
              packageVersion: installedStamp.packageVersion ?? null,
              gitCommit: installedStamp.gitCommit ?? null,
              gitDirty: installedStamp.gitDirty ?? null,
              buildId: installedStamp.buildId ?? null,
              builtAt: installedStamp.builtAt ?? null,
            },
        expected: {
          packageVersion: expectedVersion,
          gitCommit: expectedCommit,
          gitDirty: false,
          buildId: expectedBuildId,
          builtAt: tarballStamp?.builtAt ?? null,
        },
        fourWayAgreement: {
          packageJsonVersion: expectedVersion,
          installedPackageVersion: installedPkg?.version ?? null,
          buildStampPackageVersion: installedStamp?.packageVersion ?? null,
          tarballStampPackageVersion: tarballStamp?.packageVersion ?? null,
          repoHeadCommit: expectedCommit,
          buildStampGitCommit: installedStamp?.gitCommit ?? null,
          tarballStampGitCommit: tarballStamp?.gitCommit ?? null,
          buildStampGitDirty: installedStamp?.gitDirty ?? null,
        },
        installedTreeVerification: {
          ok: installedTreeVerify.ok,
          issueCount: installedTreeVerify.issues.length,
          issues: installedTreeVerify.issues.slice(0, 20),
          counts: installedTreeVerify.counts,
        },
      },
    };
    if (!consistency.buildStamp.ok) {
      fail("installed build-stamp/tree does not match the tarball + repo HEAD + package version");
      for (const issue of installedTreeVerify.issues.slice(0, 8)) console.error(`  ✗ ${issue.path}: ${issue.message}`);
    }

    // 4) Isolated host boot + HTTP probes.
    if (!opts.skipBoot && failures.length === 0) {
      const port = await findFreePort();
      const bootStarted = Date.now();
      const { child, state } = spawnHost(cliPath, opts.profile, home, work, port, base);
      host = child;
      const boot = {
        skipped: false,
        command: `node <dsh-cli> --profile ${opts.profile} --no-open --port ${port}`,
        port,
        pid: child.pid,
        startupUrlObserved: false,
        startupUrlRedacted: null,
        readyMs: null,
        health: { ok: false },
        assets: { ok: false, total: 0, passed: 0, failures: [], items: [] },
        hostExit: null,
      };
      report.boot = boot;
      try {
        const deadline = Date.now() + 180_000;
        let startupUrl = null;
        while (Date.now() < deadline) {
          const match = /^dsh web:\s+(\S+)/m.exec(state.stdout);
          if (match) {
            startupUrl = match[1];
            break;
          }
          if (state.exit !== null) {
            throw new Error(`host exited before startup URL (code=${String(state.exit.code)} signal=${String(state.exit.signal)})`);
          }
          await sleep(250);
        }
        if (!startupUrl) throw new Error("timed out waiting for `dsh web:` startup URL (180s)");
        boot.startupUrlObserved = true;
        boot.readyMs = Date.now() - bootStarted;
        try {
          const parsed = new URL(startupUrl);
          parsed.search = "";
          boot.startupUrlRedacted = parsed.toString();
        } catch {
          boot.startupUrlRedacted = "<unparseable>";
        }

        // Exchange tokenized URL for the signed session cookie (keep token/cookie in memory only).
        let cookie = "";
        try {
          const tokenRes = await fetchWithTimeout(startupUrl, { redirect: "manual" });
          const setCookies = typeof tokenRes.headers.getSetCookie === "function"
            ? tokenRes.headers.getSetCookie()
            : [tokenRes.headers.get("set-cookie")].filter(Boolean);
          cookie = setCookies.map((value) => value.split(";")[0]).join("; ");
          boot.tokenExchange = {
            status: tokenRes.status,
            cookieCount: setCookies.length,
            location: redactTokenLocation(tokenRes.headers.get("location")),
          };
        } catch (error) {
          boot.tokenExchange = { status: null, cookieCount: 0, error: redact(error.message) };
        }

        const baseUrl = `http://127.0.0.1:${port}`;
        // Health endpoint (wait for readiness).
        const healthDeadline = Date.now() + 60_000;
        let healthRes = null;
        let healthBody = null;
        while (Date.now() < healthDeadline) {
          try {
            const res = await fetchWithTimeout(`${baseUrl}/superfish/api/health`, {
              headers: cookie ? { cookie } : {},
            });
            const text = await res.text();
            try {
              healthBody = JSON.parse(text);
            } catch {
              healthBody = null;
            }
            healthRes = res;
            if (res.status === 200 && healthBody) break;
          } catch {
            /* server may still be warming up */
          }
          if (state.exit !== null) throw new Error(`host exited during health probe (code=${String(state.exit.code)})`);
          await sleep(500);
        }
        const healthData = healthBody?.data ?? null;
        const healthBuild = healthData?.build ?? null;
        // Data-directory isolation: the explicit `SUPERFISH_DATA_DIR` must be where the host
        // actually opened its databases, strictly inside the temp base, with control.sqlite on
        // disk, while the default `<base>/.dsh-data/superfish` fallback stays absent.
        const healthDataDir = typeof healthData?.dataDir === "string" ? healthData.dataDir : null;
        const baseReal = realpathSync.native(base);
        const expectedDataDirReal = existsSync(expectedDataDir)
          ? realpathSync.native(expectedDataDir)
          : expectedDataDir;
        let healthDataDirReal = null;
        try {
          healthDataDirReal = healthDataDir ? realpathSync.native(healthDataDir) : null;
        } catch {
          healthDataDirReal = null;
        }
        const dataDirInsideBase = healthDataDirReal !== null
          && (healthDataDirReal === baseReal || healthDataDirReal.startsWith(baseReal + sep));
        const dataDirMatchesExpected = dataDirInsideBase && samePath(healthDataDirReal, expectedDataDirReal);
        const controlSqliteExists = existsSync(join(expectedDataDir, "control.sqlite"));
        const fallbackDefaultDataDirAbsent = !existsSync(join(dirname(home), ".dsh-data", "superfish"));
        boot.dataIsolation = {
          expectedDataDir,
          healthDataDir,
          healthDataDirReal,
          insideIsolatedBase: dataDirInsideBase,
          matchesExpectedDataDir: dataDirMatchesExpected,
          controlSqliteExists,
          fallbackDefaultDataDirAbsent,
        };
        if (!dataDirMatchesExpected || !controlSqliteExists || !fallbackDefaultDataDirAbsent) {
          fail("isolated data directory check failed (host databases must live under <base>/data/superfish)");
        }
        const dbOk = Boolean(
          healthData?.ok === true
          && healthData?.databases?.control?.ok === true
          && healthData?.databases?.memory?.ok === true
          && healthData?.databases?.corpus?.ok === true,
        );
        const healthOk = Boolean(
          healthRes?.status === 200
          && healthBody?.ok === true
          && healthData?.pluginVersion === expectedVersion
          && healthBuild?.gitCommit === expectedCommit
          && healthBuild?.buildId === expectedBuildId
          && healthBuild?.gitDirty === false
          && dbOk
          && dataDirMatchesExpected
          && controlSqliteExists
          && fallbackDefaultDataDirAbsent,
        );
        boot.health = {
          ok: healthOk,
          status: healthRes?.status ?? null,
          contentType: healthRes?.headers.get("content-type") ?? null,
          pluginVersion: healthData?.pluginVersion ?? null,
          dataDir: healthDataDir,
          build: healthBuild,
          databases: healthData?.databases
            ? {
                control: { ok: healthData.databases.control?.ok, version: healthData.databases.control?.version },
                memory: { ok: healthData.databases.memory?.ok, version: healthData.databases.memory?.version },
                corpus: { ok: healthData.databases.corpus?.ok, version: healthData.databases.corpus?.version },
              }
            : null,
        };
        if (!healthOk) fail(`health probe failed (status=${String(healthRes?.status)})`);

        // Every portrait asset must be served by the installed plugin (WebP/SVG GET 200, MP4 Range 206).
        const sourceAssets = inventory.sources.manifestAssets;
        const assetDir = join(REPO_ROOT, "src", "client", "agent", "home", "portrait", "assets");
        const assetResults = [];
        for (const name of sourceAssets) {
          const url = `${baseUrl}/superfish/api/v3/final-assets/${name}`;
          const expectedBytes = statSync(join(assetDir, name)).size;
          const isMp4 = name.endsWith(".mp4");
          const headers = {};
          if (cookie) headers.cookie = cookie;
          if (isMp4) headers.Range = "bytes=0-1023";
          const item = { name, expectedBytes, range: isMp4, status: null, contentType: null, bytes: 0, contentRange: null, ok: false };
          try {
            const res = await fetchWithTimeout(url, { headers });
            const buf = Buffer.from(await res.arrayBuffer());
            item.status = res.status;
            item.contentType = res.headers.get("content-type");
            item.bytes = buf.length;
            item.contentRange = res.headers.get("content-range");
            if (isMp4) {
              item.ok = res.status === 206
                && item.contentType?.startsWith("video/mp4") === true
                && buf.length === 1024
                && item.contentRange === `bytes 0-1023/${expectedBytes}`;
            } else {
              item.ok = res.status === 200
                && (name.endsWith(".svg") ? item.contentType?.startsWith("image/svg+xml") : item.contentType?.startsWith("image/webp"))
                && buf.length === expectedBytes;
            }
          } catch (error) {
            item.error = error.message;
          }
          if (!item.ok) boot.assets.failures.push(item);
          assetResults.push(item);
        }
        boot.assets = {
          ok: assetResults.every((item) => item.ok),
          total: assetResults.length,
          passed: assetResults.filter((item) => item.ok).length,
          failures: boot.assets.failures,
          items: assetResults,
        };
        if (!boot.assets.ok) fail(`portrait-asset probes failed (${boot.assets.failures.length}/${boot.assets.total})`);
        if (state.exit !== null) boot.hostExit = state.exit;
      } catch (error) {
        boot.error = redact(error.message);
        boot.stderrTail = redact(state.stderr.slice(-2000));
        fail(`isolated host boot/probe failed: ${boot.error}`);
      } finally {
        const stop = await stopHost(child);
        boot.stop = stop;
        if (!stop.stopped) fail(`failed to stop isolated host pid ${String(child.pid)}`);
        host = null;
        report.boot = boot;
      }
    } else if (opts.skipBoot) {
      report.boot = { skipped: true };
    } else {
      report.boot = { skipped: true, reason: "previous checks failed; host boot not attempted" };
    }

    report.ok = failures.length === 0;
    exitCode = report.ok ? 0 : 1;
  } catch (error) {
    fail(`unexpected error: ${redact(error.message)}`);
    report.ok = false;
    exitCode = 1;
  } finally {
    if (host && host.pid !== undefined) {
      const stop = await stopHost(host);
      if (report.boot && typeof report.boot === "object") report.boot.stop = stop;
    }
    if (!opts.keep) {
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (error) {
        report.cleanup = { removed: false, error: error.message };
      }
      report.cleanup = { ...(report.cleanup ?? {}), tempDirRemoved: !existsSync(base) };
    } else {
      report.cleanup = { tempDirRemoved: false, kept: base };
    }
  }

  const reportFile = writeReport(opts.report, report);
  console.log("[verify-install] isolated install acceptance");
  console.log(`  report: ${reportFile}`);
  console.log(`  tarball: ${tarball} (sha256=${report.tarball.sha256})`);
  console.log(`  cli: ${cliPath} version=${report.cli.version?.version ?? "unknown"}`);
  console.log(`  isolated home: ${report.isolated.dshHome} (profile=${opts.profile})`);
  const c = report.fourConsistency;
  console.log(
    `  four-consistency: deps=${c?.dependencyDeclaration?.ok} lock=${c?.lockfile?.ok} path=${c?.installedPath?.ok} stamp=${c?.buildStamp?.ok}`,
  );
  if (report.boot && !report.boot.skipped && report.boot.health) {
    console.log(
      `  health: status=${String(report.boot.health.status)} pluginVersion=${String(report.boot.health.pluginVersion)} buildId=${String(report.boot.health.build?.buildId)} dbs=${JSON.stringify(report.boot.health.databases)}`,
    );
    console.log(`  assets: ${report.boot.assets?.passed ?? 0}/${report.boot.assets?.total ?? 0} passed`);
  } else {
    console.log(`  boot: ${report.boot?.skipped ? "skipped" : "not completed"}${report.boot?.reason ? ` (${report.boot.reason})` : ""}`);
  }
  if (report.ok) {
    console.log("[verify-install] PASS");
    return exitCode;
  }
  console.error(`[verify-install] FAIL (${failures.length} failure(s))`);
  for (const message of failures) console.error(`  ✗ ${message}`);
  return exitCode;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`[verify-install] FAIL: ${redact(error?.stack ?? error)}`);
      process.exitCode = 1;
    },
  );
}
