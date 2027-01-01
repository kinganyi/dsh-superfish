#!/usr/bin/env node
/**
 * Build entrypoint: `node scripts/build.mjs`
 *
 * 1. Generates `.tmp/tsconfig.build.json` with dynamically discovered `@types/*`.
 *    The generated config contains machine-specific absolute paths; it stays in git-ignored
 *    `.tmp/` and is never written under the published `lib/` directory.
 * 2. Runs `tsdown` for both `lib/index.js` (+ `.d.ts`) and `lib/client.js`.
 * 3. Copies SQL migrations from `src/storage/migrations/**` to `lib/migrations/**`.
 * 4. Writes `lib/build-stamp.json` (source + artifact SHA-256 fingerprint, package version,
 *    git commit / dirty flag, deterministic buildId, build time).
 * 5. Runs `scripts/build-artifact-check.mjs` so broken builds exit non-zero.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  PLUGIN_DIR,
  resolveCompilerOverlay,
  resolveReactTypePaths,
  resolveTsdown,
  resolveTypeRoots,
} from "./toolchain.mjs";
import { artifactFingerprints, sourceTreeFingerprint } from "./fingerprint.mjs";
import { deriveBuildId, readGitInfo, readPackageVersion, STAMP_FORMAT_VERSION } from "./build-info.mjs";

const CONFIG = join(PLUGIN_DIR, "tsdown.config.ts");
const LIB = join(PLUGIN_DIR, "lib");
const STAMP_PATH = join(LIB, "build-stamp.json");

function writeBuildTsconfig() {
  const overlay = resolveCompilerOverlay({
    typeRoots: resolveTypeRoots(),
    reactTypes: resolveReactTypePaths(),
  });
  if (!overlay.ok) {
    const issue = overlay.issues[0];
    console.error(
      `build: cannot derive compiler overlay (${issue ? issue.code : "unknown"}): ${issue ? issue.message : "no diagnostics"}`,
    );
    process.exit(1);
  }
  // Do not place this file in `lib/`: `package.json#files` whitelists published runtime artifacts
  // and the generated typeRoots/paths embed machine-specific absolute paths. `.tmp/` is git-ignored.
  const file = join(PLUGIN_DIR, ".tmp", "tsconfig.build.json");
  const legacyFile = join(LIB, "tsconfig.build.json");
  if (existsSync(legacyFile)) rmSync(legacyFile, { force: true });
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(LIB, { recursive: true });
  writeFileSync(file, `${JSON.stringify(overlay.config, null, 2)}\n`, "utf8");
  return file;
}

function copyMigrations() {
  const srcRoot = join(PLUGIN_DIR, "src", "storage", "migrations");
  const dstRoot = join(LIB, "migrations");
  if (existsSync(dstRoot)) rmSync(dstRoot, { recursive: true, force: true });
  const copied = [];
  if (!existsSync(srcRoot)) return copied;

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".sql")) {
        const rel = relative(srcRoot, full).split("\\").join("/");
        const target = join(dstRoot, rel);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(full, target);
        if (statSync(target).size === 0) {
          throw new Error(`Copied migration file is 0 bytes: ${target}`);
        }
        copied.push(`migrations/${rel}`);
      }
    }
  };
  walk(srcRoot);
  return copied.sort();
}

const tool = resolveTsdown();
console.log(`ℹ tsdown@${tool.version} (${tool.how})`);
const buildTsconfig = writeBuildTsconfig();

const result = spawnSync(
  process.execPath,
  [tool.entry, "--config", CONFIG, "--tsconfig", buildTsconfig, ...process.argv.slice(2)],
  { cwd: PLUGIN_DIR, stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) {
  console.error(`build: tsdown exited with ${String(result.status)}`);
  process.exit(result.status ?? 1);
}

const copiedMigrations = copyMigrations();
console.log(`✓ copied ${copiedMigrations.length} SQL migrations into lib/migrations/`);

// v3.2 remote station: the thin worker is a plain .mjs asset (not TS-compiled) shipped next to
// lib/index.js. StationProvisioner reads it from `dirname(import.meta.url)/station-worker.mjs`.
function copyStationWorker() {
  const src = join(PLUGIN_DIR, "src", "host", "station", "worker.mjs");
  const dst = join(LIB, "station-worker.mjs");
  if (!existsSync(src) || statSync(src).size === 0) {
    throw new Error(`build: station worker source is missing or empty: ${src}`);
  }
  copyFileSync(src, dst);
  if (statSync(dst).size === 0) {
    throw new Error(`build: copied station worker is 0 bytes: ${dst}`);
  }
  return "station-worker.mjs";
}
const stationWorkerArtifact = copyStationWorker();
console.log("✓ copied station worker into lib/station-worker.mjs");

// Remote Avatar Phase1A runtime: independent v2 worker asset. No relative imports and no shared
// state/protocol with the v1 station worker.
function copyAvatarWorkerV2() {
  const src = join(PLUGIN_DIR, "src", "host", "station", "avatar-worker-v2.mjs");
  const dst = join(LIB, "avatar-worker-v2.mjs");
  if (!existsSync(src) || statSync(src).size === 0) {
    throw new Error(`build: avatar worker v2 source is missing or empty: ${src}`);
  }
  copyFileSync(src, dst);
  if (statSync(dst).size === 0) throw new Error(`build: copied avatar worker v2 is 0 bytes: ${dst}`);
  return "avatar-worker-v2.mjs";
}
const avatarWorkerArtifact = copyAvatarWorkerV2();
console.log("copied avatar worker v2 into lib/avatar-worker-v2.mjs");

// Remote Avatar Phase1B: thin deferred-only stdio MCP bridge + deterministic preflight canary
// adapter. Both are standalone Node ESM assets copied verbatim into the plugin lib/.
function copyAvatarBridgeAsset(name) {
  const src = join(PLUGIN_DIR, "src", "host", "station", name);
  const dst = join(LIB, name);
  if (!existsSync(src) || statSync(src).size === 0) {
    throw new Error(`build: avatar bridge asset source is missing or empty: ${src}`);
  }
  copyFileSync(src, dst);
  if (statSync(dst).size === 0) throw new Error(`build: copied avatar bridge asset is 0 bytes: ${dst}`);
  return name;
}
const avatarBridgeMcpArtifact = copyAvatarBridgeAsset("avatar-bridge-mcp.mjs");
const avatarCanaryAdapterArtifact = copyAvatarBridgeAsset("avatar-canary-adapter.mjs");
console.log("copied avatar bridge MCP + canary adapter into lib/");

// Remote Avatar production enable: the read-only NTFS ACL probe is a real product asset (the
// worker invokes it by absolute path). Copy verbatim so its UTF-8 BOM survives for PowerShell 5.1.
function copyAvatarAclProbe() {
  const src = join(PLUGIN_DIR, "src", "host", "station", "avatar-acl-probe.ps1");
  const dst = join(LIB, "avatar-acl-probe.ps1");
  if (!existsSync(src) || statSync(src).size === 0) {
    throw new Error(`build: avatar ACL probe source is missing or empty: ${src}`);
  }
  copyFileSync(src, dst);
  if (statSync(dst).size === 0) throw new Error(`build: copied avatar ACL probe is 0 bytes: ${dst}`);
  return "avatar-acl-probe.ps1";
}
const avatarAclProbeArtifact = copyAvatarAclProbe();
console.log("copied avatar ACL probe into lib/avatar-acl-probe.ps1");

// v3.0 Gate-Sample: cold-start onboarding scanner is a self-contained worker_threads script
// (not TS-compiled) copied verbatim to lib/host/assets/ — resolveOnboardingScannerPath() looks
// for lib/host/assets/onboarding-scanner.mjs in the built layout.
function copyOnboardingScanner() {
  const src = join(PLUGIN_DIR, "src", "host", "assets", "onboarding-scanner.mjs");
  const dst = join(LIB, "host", "assets", "onboarding-scanner.mjs");
  if (!existsSync(src) || statSync(src).size === 0) {
    throw new Error(`build: onboarding scanner source is missing or empty: ${src}`);
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  if (statSync(dst).size === 0) throw new Error(`build: copied onboarding scanner is 0 bytes: ${dst}`);
  return "host/assets/onboarding-scanner.mjs";
}
const onboardingScannerArtifact = copyOnboardingScanner();
console.log("copied onboarding scanner into lib/host/assets/onboarding-scanner.mjs");

// WorkBuddy fourth-tier local connector: the target-side MCP stdio server is a standalone .mjs
// asset (not TS-compiled) copied verbatim to lib/host/assets/ — resolveWorkBuddyLinkScriptPath()
// prefers lib/host/assets/workbuddy-link.mjs in the built layout.
function copyWorkBuddyLink() {
  const src = join(PLUGIN_DIR, "src", "host", "assets", "workbuddy-link.mjs");
  const dst = join(LIB, "host", "assets", "workbuddy-link.mjs");
  if (!existsSync(src) || !statSync(src).isFile() || statSync(src).size === 0) {
    throw new Error(`build: workbuddy link source is missing, not a file or empty: ${src}`);
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  if (!existsSync(dst) || !statSync(dst).isFile() || statSync(dst).size === 0) {
    throw new Error(`build: copied workbuddy link is missing or 0 bytes: ${dst}`);
  }
  return "host/assets/workbuddy-link.mjs";
}
const workbuddyLinkArtifact = copyWorkBuddyLink();
console.log("copied workbuddy link into lib/host/assets/workbuddy-link.mjs");

// Opt-in MCP self-config session bridge (Antigravity / ZCode): a standalone stdio MCP asset
// (not TS-compiled) copied verbatim to lib/host/assets/ — resolveSessionBridgeScriptPath()
// prefers lib/host/assets/agent-session-bridge.mjs in the built layout.
function copyAgentSessionBridge() {
  const src = join(PLUGIN_DIR, "src", "host", "assets", "agent-session-bridge.mjs");
  const dst = join(LIB, "host", "assets", "agent-session-bridge.mjs");
  if (!existsSync(src) || !statSync(src).isFile() || statSync(src).size === 0) {
    throw new Error(`build: agent session bridge source is missing, not a file or empty: ${src}`);
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  if (!existsSync(dst) || !statSync(dst).isFile() || statSync(dst).size === 0) {
    throw new Error(`build: copied agent session bridge is missing or 0 bytes: ${dst}`);
  }
  return "host/assets/agent-session-bridge.mjs";
}
const agentSessionBridgeArtifact = copyAgentSessionBridge();
console.log("copied agent session bridge into lib/host/assets/agent-session-bridge.mjs");

// Final owner-approved portrait/background/onboarding/logo assets: copy only static WebP/SVG/MP4
// files (never manifest.ts, which is TypeScript code compiled into the bundles).
function copyPortraitAssets() {
  const srcRoot = join(PLUGIN_DIR, "src", "client", "agent", "home", "portrait", "assets");
  const dstRoot = join(LIB, "portrait-assets");
  if (existsSync(dstRoot)) rmSync(dstRoot, { recursive: true, force: true });
  mkdirSync(dstRoot, { recursive: true });
  const copied = [];
  for (const name of readdirSync(srcRoot).sort()) {
    if (!name.endsWith(".webp") && !name.endsWith(".svg") && !name.endsWith(".mp4")) continue;
    const src = join(srcRoot, name);
    if (!statSync(src).isFile()) continue;
    const dst = join(dstRoot, name);
    copyFileSync(src, dst);
    if (statSync(dst).size === 0) {
      throw new Error(`build: copied portrait asset is 0 bytes: ${dst}`);
    }
    copied.push(`portrait-assets/${name}`);
  }
  return copied.sort();
}
const copiedPortraitAssets = copyPortraitAssets();
console.log(`copied ${copiedPortraitAssets.length} final portrait assets into lib/portrait-assets/`);

// `test-exports.js` is a non-shipped build artifact (pure client helpers for verification
// suites). It is fingerprinted like every other artifact so a stale test build cannot pass.
const artifactNames = [
  "index.js", "client.js", "index.d.ts", "corpus-worker.js", "test-exports.js",
  stationWorkerArtifact, avatarWorkerArtifact, avatarBridgeMcpArtifact, avatarCanaryAdapterArtifact,
  avatarAclProbeArtifact,
  onboardingScannerArtifact,
  workbuddyLinkArtifact,
  agentSessionBridgeArtifact,
  ...copiedPortraitAssets,
  ...copiedMigrations,
];
const sourceFp = sourceTreeFingerprint(PLUGIN_DIR);
const packageVersion = readPackageVersion(PLUGIN_DIR);
const { gitCommit, gitDirty } = readGitInfo(PLUGIN_DIR);
const builtAt = new Date().toISOString();
const buildId = deriveBuildId({ packageVersion, gitCommit, gitDirty });
const stamp = {
  version: STAMP_FORMAT_VERSION,
  packageVersion,
  gitCommit,
  gitDirty,
  buildId,
  builtAt,
  src: sourceFp,
  artifacts: artifactFingerprints(LIB, artifactNames),
  tool: { node: process.version, tsdown: tool.version },
};
writeFileSync(STAMP_PATH, `${JSON.stringify(stamp, null, 2)}\n`, "utf8");
console.log(
  `✓ build-stamp.json written: ${buildId} (gitDirty=${String(gitDirty)}) · src ${sourceFp.files} files / ${sourceFp.bytes} B → ${sourceFp.sha256.slice(0, 16)}…`,
);

await import("./build-artifact-check.mjs");
