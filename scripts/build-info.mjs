/**
 * Build identity helpers shared by `scripts/build.mjs` and `scripts/build-artifact-check.mjs`.
 *
 * The stamp keeps `version: 2` as its own format version and adds product/build identity:
 *   - packageVersion: from package.json
 *   - gitCommit: `git rev-parse HEAD` (40 hex), or "unknown" when git is unavailable
 *   - gitDirty: boolean from `git status --porcelain`, or null when it cannot be determined
 *   - buildId: deterministic `${packageVersion}+${shortCommit}${dirty ? "+dirty" : ""}`
 *
 * Nothing here records absolute paths, environment credentials, branch names or remote URLs.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const STAMP_FORMAT_VERSION = 2;
export const UNKNOWN_COMMIT = "unknown";
const COMMIT_RE = /^[0-9a-f]{40}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** Short commit used in buildId: first 7 hex chars, or "unknown". */
export function shortCommit(gitCommit) {
  return typeof gitCommit === "string" && COMMIT_RE.test(gitCommit) ? gitCommit.slice(0, 7) : UNKNOWN_COMMIT;
}

/** Deterministic buildId contract (no timestamps, no host details). */
export function deriveBuildId({ packageVersion, gitCommit, gitDirty }) {
  const short = shortCommit(gitCommit);
  return `${String(packageVersion)}+${short}${gitDirty === true ? "+dirty" : ""}`;
}

/** Read a non-empty package.json version (throws only when the package itself is malformed). */
export function readPackageVersion(pluginDir) {
  const pkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"));
  const version = typeof pkg?.version === "string" ? pkg.version.trim() : "";
  if (!version) throw new Error("build-info: package.json version is missing or empty");
  return version;
}

function runGit(pluginDir, args) {
  try {
    const res = spawnSync("git", args, {
      cwd: pluginDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) return null;
    return String(res.stdout ?? "");
  } catch {
    return null;
  }
}

/**
 * Read git state without throwing. `head` is a 40-hex commit or null; `dirty` is boolean or null.
 * When git is unavailable (source tarball / no git binary) both stay null.
 */
export function readGitState(pluginDir) {
  const headOut = runGit(pluginDir, ["rev-parse", "HEAD"]);
  if (headOut === null) return { head: null, dirty: null };
  const head = headOut.trim().toLowerCase();
  if (!COMMIT_RE.test(head)) return { head: null, dirty: null };
  const statusOut = runGit(pluginDir, ["status", "--porcelain"]);
  return { head, dirty: statusOut === null ? null : statusOut.trim().length > 0 };
}

/** Stamp fields for the current checkout; never throws. */
export function readGitInfo(pluginDir) {
  const state = readGitState(pluginDir);
  return { gitCommit: state.head ?? UNKNOWN_COMMIT, gitDirty: state.head === null ? null : state.dirty };
}

/**
 * Pure validator for the identity fields of a build stamp. Returns human-readable issues.
 * `context.gitHead` / `context.gitDirty` are the *current* checkout facts (null when git is
 * unavailable at check time). In the default (non-strict) mode missing git at check time never
 * rejects a stamp that recorded a commit at build time; a resolvable checkout must agree with
 * the stamp. In `requireCleanGit` strict mode the live facts are mandatory: a missing/invalid
 * current HEAD or an unknown/dirty worktree is an explicit issue, never a silent pass.
 */
export function validateStampMetadata(stamp, context) {
  const issues = [];
  const { packageVersion, gitHead = null, gitDirty = null, requireCleanGit = false } = context ?? {};
  if (!stamp || typeof stamp !== "object" || Array.isArray(stamp)) return ["build-stamp is not an object"];

  if (stamp.version !== STAMP_FORMAT_VERSION) {
    issues.push(`stamp format version must be ${String(STAMP_FORMAT_VERSION)} (got ${JSON.stringify(stamp.version)})`);
  }
  if (typeof stamp.packageVersion !== "string" || stamp.packageVersion.trim().length === 0) {
    issues.push("packageVersion must be a non-empty string");
  } else if (stamp.packageVersion !== packageVersion) {
    issues.push(`packageVersion ${JSON.stringify(stamp.packageVersion)} != package.json ${JSON.stringify(packageVersion)}`);
  }
  const commitValid = typeof stamp.gitCommit === "string" && COMMIT_RE.test(stamp.gitCommit);
  if (!commitValid && stamp.gitCommit !== UNKNOWN_COMMIT) {
    issues.push("gitCommit must be a 40-char lowercase hex commit or \"unknown\"");
  }
  if (!(typeof stamp.gitDirty === "boolean" || stamp.gitDirty === null)) {
    issues.push("gitDirty must be a boolean or null");
  }
  if (stamp.gitCommit === UNKNOWN_COMMIT && stamp.gitDirty !== null) {
    issues.push("gitDirty must be null when gitCommit is \"unknown\"");
  }
  if (typeof stamp.builtAt !== "string" || !ISO_UTC_RE.test(stamp.builtAt) || !Number.isFinite(Date.parse(stamp.builtAt))) {
    issues.push("builtAt must be an ISO-8601 UTC timestamp");
  }
  if ((typeof stamp.packageVersion === "string" && commitValid) || stamp.gitCommit === UNKNOWN_COMMIT) {
    const expectedBuildId = deriveBuildId({
      packageVersion: stamp.packageVersion,
      gitCommit: stamp.gitCommit,
      gitDirty: stamp.gitDirty,
    });
    if (stamp.buildId !== expectedBuildId) {
      issues.push(`buildId ${JSON.stringify(stamp.buildId)} != derived ${JSON.stringify(expectedBuildId)}`);
    }
  } else if (typeof stamp.buildId !== "string" || stamp.buildId.length === 0) {
    issues.push("buildId must be a non-empty string");
  }

  if (typeof gitHead === "string" && COMMIT_RE.test(gitHead)) {
    if (stamp.gitCommit !== gitHead) {
      issues.push(`gitCommit ${JSON.stringify(stamp.gitCommit)} != current HEAD ${gitHead}`);
    }
    if (typeof gitDirty === "boolean" && stamp.gitDirty !== gitDirty) {
      issues.push(`gitDirty ${JSON.stringify(stamp.gitDirty)} != current worktree dirty=${String(gitDirty)}`);
    }
  }
  if (requireCleanGit) {
    if (stamp.gitDirty !== false) {
      issues.push("--require-clean-git: stamp must record gitDirty=false");
    }
    if (typeof gitHead !== "string" || !COMMIT_RE.test(gitHead)) {
      issues.push("--require-clean-git: current git HEAD is required (git unavailable or unknown)");
    }
    if (gitDirty !== false) {
      issues.push(
        `--require-clean-git: current worktree must be clean (got gitDirty=${JSON.stringify(gitDirty)})`,
      );
    }
  }
  return issues;
}
