// @vitest-environment jsdom
/**
 * Build identity + version/wording separation regressions.
 *
 * Covers the deterministic buildId / stamp metadata contract, runtime stamp parsing with
 * unknown fallbacks, the About/Health rendering split between plugin build and storage schema,
 * and the "old station one-time execution vs. unimplemented remote avatar" documentation banner.
 */
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AboutSection } from "../src/client/pages/settings/AboutSection.tsx";
import { HealthBackupSection } from "../src/client/pages/settings/HealthBackupSection.tsx";
import { formatBuildTimeUtc, gitDirtyLabel, shortGitCommit } from "../src/client/utils/build-info.ts";
import {
  parsePluginBuildInfo,
  readPluginBuildInfo,
  UNKNOWN_PLUGIN_BUILD_INFO,
} from "../src/host/build-info.ts";
import {
  deriveBuildId,
  readGitInfo,
  readGitState,
  readPackageVersion,
  validateStampMetadata,
} from "../scripts/build-info.mjs";
import type { HealthDto } from "../src/client/api.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FULL_COMMIT = "a62ac7c14fc21f3eebdd24ff4dea56195585e978";
const BUILT_AT = "2026-12-20T04:05:53.327Z";
const PKG_VERSION = readPackageVersion(REPO_ROOT);

afterEach(() => {
  cleanup();
});

function db(name: "control" | "memory" | "corpus", version: number) {
  return {
    db: name,
    ok: true,
    version,
    migrationsApplied: version,
    journalMode: "wal",
    foreignKeys: true,
    detail: "ok",
  } as const;
}

function makeHealth(): HealthDto {
  return {
    ok: true,
    edition: "v3.2-unified",
    pluginVersion: "2.11.0",
    build: {
      packageVersion: "2.11.0",
      gitCommit: FULL_COMMIT,
      gitDirty: false,
      buildId: "2.11.0+a62ac7c",
      builtAt: BUILT_AT,
    },
    dataDir: "/tmp/sf-test-data",
    checkedAt: "2026-12-20T05:00:00.000Z",
    databases: { control: db("control", 20), memory: db("memory", 9), corpus: db("corpus", 4) },
    hostServices: [{ name: "tools", present: true }],
    toolsProbe: { state: "ok", count: 1, reason: null },
  };
}

function validStamp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    packageVersion: PKG_VERSION,
    gitCommit: "a".repeat(40),
    gitDirty: false,
    buildId: `${PKG_VERSION}+aaaaaaa`,
    builtAt: BUILT_AT,
    ...overrides,
  };
}

describe("build identity helpers", () => {
  it("derives a deterministic buildId from packageVersion + short commit + dirty suffix", () => {
    expect(shortGitCommit(FULL_COMMIT)).toBe("a62ac7c");
    expect(shortGitCommit("unknown")).toBe("");
    expect(deriveBuildId({ packageVersion: "2.11.0", gitCommit: FULL_COMMIT, gitDirty: false })).toBe("2.11.0+a62ac7c");
    expect(deriveBuildId({ packageVersion: "2.11.0", gitCommit: FULL_COMMIT, gitDirty: true })).toBe("2.11.0+a62ac7c+dirty");
    expect(deriveBuildId({ packageVersion: "2.11.0", gitCommit: "unknown", gitDirty: null })).toBe("2.11.0+unknown");
    expect(deriveBuildId({ packageVersion: "2.11.0", gitCommit: FULL_COMMIT, gitDirty: null })).toBe("2.11.0+a62ac7c");
  });

  it("readGitInfo never throws outside a git checkout and reports unknown/null", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-build-info-"));
    try {
      expect(readGitInfo(dir)).toEqual({ gitCommit: "unknown", gitDirty: null });
      expect(readGitState(dir)).toEqual({ head: null, dirty: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validateStampMetadata accepts the full fixture and rejects each mutated identity field", () => {
    const context = { packageVersion: PKG_VERSION, gitHead: "a".repeat(40), gitDirty: false };
    expect(validateStampMetadata(validStamp(), context)).toEqual([]);
    // git unavailable at check time: a stamp recorded with unknown values is still valid.
    expect(
      validateStampMetadata(
        validStamp({ gitCommit: "unknown", gitDirty: null, buildId: `${PKG_VERSION}+unknown` }),
        { packageVersion: PKG_VERSION },
      ),
    ).toEqual([]);
    // legacy format version is rejected (stamp schema stays 2).
    expect(validateStampMetadata(validStamp({ version: 1 }), context).join(" ")).toMatch(/format version/);
    expect(validateStampMetadata(validStamp({ packageVersion: "9.9.9" }), context).join(" ")).toMatch(/packageVersion/);
    expect(validateStampMetadata(validStamp({ buildId: "2.11.0+wrong" }), context).join(" ")).toMatch(/buildId/);
    expect(validateStampMetadata(validStamp({ gitCommit: "abc123" }), context).join(" ")).toMatch(/gitCommit/);
    expect(validateStampMetadata(validStamp({ gitDirty: "false" }), context).join(" ")).toMatch(/gitDirty/);
    expect(validateStampMetadata(validStamp({ gitCommit: "unknown", gitDirty: false }), { packageVersion: PKG_VERSION }).join(" ")).toMatch(/gitDirty/);
    expect(validateStampMetadata(validStamp({ builtAt: "not-a-date" }), context).join(" ")).toMatch(/builtAt/);
    // current checkout facts disagree with the stamp.
    expect(validateStampMetadata(validStamp({ gitCommit: "b".repeat(40), buildId: `${PKG_VERSION}+bbbbbbb` }), context).join(" ")).toMatch(/HEAD/);
    expect(validateStampMetadata(validStamp({ gitDirty: true, buildId: `${PKG_VERSION}+aaaaaaa+dirty` }), context).join(" ")).toMatch(/gitDirty/);
    // --require-clean-git rejects a dirty stamp even when it truthfully matches the checkout.
    const dirtyStamp = validStamp({ gitDirty: true, buildId: `${PKG_VERSION}+aaaaaaa+dirty` });
    expect(validateStampMetadata(dirtyStamp, { ...context, gitDirty: true })).toEqual([]);
    expect(validateStampMetadata(dirtyStamp, { ...context, gitDirty: true, requireCleanGit: true }).join(" ")).toMatch(/require-clean-git/);

    // --require-clean-git strict mode also requires live git facts (never an empty issue list
    // when git is unavailable, HEAD is unknown, status fails, or the worktree is dirty).
    const strict = { ...context, requireCleanGit: true };
    expect(validateStampMetadata(validStamp(), strict)).toEqual([]);
    const noGit = { packageVersion: PKG_VERSION, requireCleanGit: true };
    expect(validateStampMetadata(validStamp(), noGit).join(" ")).toMatch(/require-clean-git: current git HEAD is required/);
    expect(validateStampMetadata(validStamp(), noGit).join(" ")).toMatch(/current worktree must be clean/);
    expect(validateStampMetadata(validStamp(), { ...noGit, gitHead: null, gitDirty: null }).join(" ")).toMatch(/require-clean-git/);
    // HEAD resolves but `git status` failed (dirty is unknown/null): strict mode must reject.
    expect(validateStampMetadata(validStamp(), { ...noGit, gitHead: "a".repeat(40), gitDirty: null }).join(" ")).toMatch(/current worktree must be clean \(got gitDirty=null\)/);
    // Dirty live worktree with a matching dirty stamp: strict mode rejects both the stamp and live facts.
    const strictDirtyIssues = validateStampMetadata(dirtyStamp, { ...strict, gitDirty: true }).join(" ");
    expect(strictDirtyIssues).toMatch(/stamp must record gitDirty=false/);
    expect(strictDirtyIssues).toMatch(/current worktree must be clean \(got gitDirty=true\)/);
    // Dirty live worktree with a clean stamp: the mismatch and live dirty fact are both reported.
    const strictMismatchIssues = validateStampMetadata(validStamp(), { ...strict, gitDirty: true }).join(" ");
    expect(strictMismatchIssues).toMatch(/gitDirty false != current worktree dirty=true/);
    expect(strictMismatchIssues).toMatch(/current worktree must be clean/);
    // Unknown/legacy stamp recording "unknown" cannot pass strict mode either.
    const unknownStamp = validStamp({ gitCommit: "unknown", gitDirty: null, buildId: `${PKG_VERSION}+unknown` });
    expect(validateStampMetadata(unknownStamp, strict).join(" ")).toMatch(/require-clean-git/);
    expect(validateStampMetadata(unknownStamp, strict).join(" ")).toMatch(/!= current HEAD/);
    // Old commit still fails alignment in strict mode, with no spurious clean-git issues.
    const oldCommitIssues = validateStampMetadata(
      validStamp({ gitCommit: "b".repeat(40), buildId: `${PKG_VERSION}+bbbbbbb` }),
      strict,
    );
    expect(oldCommitIssues).toHaveLength(1);
    expect(oldCommitIssues[0]).toMatch(/!= current HEAD/);
    // Non-strict mode keeps no-git / tarball compatibility (including a status-only failure).
    expect(validateStampMetadata(validStamp(), { packageVersion: PKG_VERSION })).toEqual([]);
    expect(validateStampMetadata(validStamp(), { packageVersion: PKG_VERSION, gitHead: "a".repeat(40), gitDirty: null })).toEqual([]);
  });

  it("parsePluginBuildInfo degrades legacy/corrupt/missing stamps to unknown without throwing", () => {
    const full = JSON.stringify({
      version: 2,
      packageVersion: "2.11.0",
      gitCommit: FULL_COMMIT,
      gitDirty: true,
      buildId: "2.11.0+a62ac7c+dirty",
      builtAt: BUILT_AT,
    });
    expect(parsePluginBuildInfo(full)).toEqual({
      packageVersion: "2.11.0",
      gitCommit: FULL_COMMIT,
      gitDirty: true,
      buildId: "2.11.0+a62ac7c+dirty",
      builtAt: BUILT_AT,
    });
    // Pre-build-identity stamp (version 2, src/artifacts/builtAt only): old build still readable.
    const legacy = parsePluginBuildInfo(JSON.stringify({ version: 2, builtAt: BUILT_AT, src: { sha256: "x" } }));
    expect(legacy).toEqual({ ...UNKNOWN_PLUGIN_BUILD_INFO, builtAt: BUILT_AT });
    expect(parsePluginBuildInfo("{not json")).toEqual(UNKNOWN_PLUGIN_BUILD_INFO);
    expect(parsePluginBuildInfo("[]")).toEqual(UNKNOWN_PLUGIN_BUILD_INFO);
    expect(parsePluginBuildInfo(JSON.stringify({ gitDirty: "yes", packageVersion: 7 }))).toEqual(UNKNOWN_PLUGIN_BUILD_INFO);

    const dir = mkdtempSync(join(tmpdir(), "sf-build-stamp-"));
    try {
      expect(readPluginBuildInfo(join(dir, "missing.json"))).toEqual(UNKNOWN_PLUGIN_BUILD_INFO);
      const corrupt = join(dir, "corrupt.json");
      writeFileSync(corrupt, "{broken", "utf8");
      expect(readPluginBuildInfo(corrupt)).toEqual(UNKNOWN_PLUGIN_BUILD_INFO);
      const ok = join(dir, "ok.json");
      writeFileSync(ok, full, "utf8");
      expect(readPluginBuildInfo(ok)).toEqual({
        packageVersion: "2.11.0",
        gitCommit: FULL_COMMIT,
        gitDirty: true,
        buildId: "2.11.0+a62ac7c+dirty",
        builtAt: BUILT_AT,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("client build formatting helpers keep commit/time display explicit", () => {
    expect(shortGitCommit(FULL_COMMIT)).toBe("a62ac7c");
    expect(shortGitCommit("unknown")).toBe("");
    expect(shortGitCommit("not-a-commit")).toBe("");
    expect(formatBuildTimeUtc(BUILT_AT)).toBe("2026-12-20 04:05:53 UTC");
    expect(formatBuildTimeUtc("unknown")).toBe("");
    expect(formatBuildTimeUtc("garbage")).toBe("");
    expect(gitDirtyLabel(true)).toBe("含未提交改动");
    expect(gitDirtyLabel(false)).toBe("工作树干净");
    expect(gitDirtyLabel(null)).toBe("");
  });

  it.skipIf(!existsSync(join(REPO_ROOT, "lib", "build-stamp.json")))(
    "the built lib/build-stamp.json carries consistent identity metadata",
    () => {
      const stamp = JSON.parse(readFileSync(join(REPO_ROOT, "lib", "build-stamp.json"), "utf8")) as Record<string, unknown>;
      const state = readGitState(REPO_ROOT);
      expect(validateStampMetadata(stamp, {
        packageVersion: PKG_VERSION,
        gitHead: state.head,
        gitDirty: state.dirty,
      })).toEqual([]);
      expect(stamp.packageVersion).toBe(PKG_VERSION);
      expect(stamp.buildId).toBe(deriveBuildId({
        packageVersion: stamp.packageVersion,
        gitCommit: stamp.gitCommit,
        gitDirty: stamp.gitDirty,
      }));
      // unbundled source lookup also finds lib/build-stamp.json and agrees with the bundle reader.
      expect(readPluginBuildInfo()).toEqual({
        packageVersion: stamp.packageVersion,
        gitCommit: stamp.gitCommit,
        gitDirty: stamp.gitDirty,
        buildId: stamp.buildId,
        builtAt: stamp.builtAt,
      });
    },
  );
});

describe("About / Health show plugin build separately from storage schema", () => {
  it("AboutSection renders pluginVersion, buildId, commit, UTC build time and schema edition", () => {
    const { container } = render(createElement(AboutSection, { health: makeHealth(), doctor: null }));
    const text = container.textContent ?? "";
    expect(text).toContain("v2.11.0 · a62ac7c");
    expect(text).toContain("插件版本");
    expect(text).toContain("v2.11.0");
    expect(text).toContain("构建号");
    expect(text).toContain("2.11.0+a62ac7c");
    expect(text).toContain("Git 提交");
    expect(text).toContain("a62ac7c");
    expect(text).toContain("2026-12-20 04:05:53 UTC");
    expect(text).toContain("数据结构版本");
    expect(text).toContain("v3.2-unified · user_version 20");
    expect(text).not.toContain("运行时版本");
  });

  it("AboutSection marks dirty builds and tolerates health without build identity", () => {
    const dirtyHealth = makeHealth();
    const dirty = render(createElement(AboutSection, {
      health: {
        ...dirtyHealth,
        build: {
          packageVersion: "2.11.0",
          gitCommit: FULL_COMMIT,
          gitDirty: true,
          buildId: "2.11.0+a62ac7c+dirty",
          builtAt: BUILT_AT,
        },
      },
      doctor: null,
    }));
    expect(dirty.container.textContent).toContain("含未提交改动");
    expect(dirty.container.textContent).toContain("2.11.0+a62ac7c+dirty");
    cleanup();
    const legacyHealth = makeHealth();
    const { pluginVersion: _v, build: _b, ...withoutBuild } = legacyHealth;
    const legacy = render(createElement(AboutSection, { health: withoutBuild as HealthDto, doctor: null }));
    expect(legacy.container.textContent).toContain("版本未提供");
    expect(legacy.container.textContent).toContain("v3.2-unified · user_version 20");
    expect(legacy.container.textContent).not.toContain("undefined");
  });

  it("HealthBackupSection shows build identity and schema edition in separate fields", () => {
    const { container } = render(createElement(HealthBackupSection, {
      health: makeHealth(),
      doctor: null,
      doctorError: null,
      verifyingChain: false,
      onVerifyChain: () => {},
      backups: [],
      onReload: async () => {},
      onError: () => {},
      onNotice: () => {},
    }));
    const text = container.textContent ?? "";
    expect(text).toContain("插件版本：");
    expect(text).toContain("v2.11.0");
    expect(text).toContain("2.11.0+a62ac7c");
    expect(text).toContain("a62ac7c");
    expect(text).toContain("2026-12-20 04:05:53 UTC");
    expect(text).toContain("数据结构版本：");
    expect(text).toContain("v3.2-unified · user_version 20");
    expect(text).not.toContain("运行时版本");
  });
});

describe("remote-station documentation wording", () => {
  const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8");

  it("remote avatar doc opens with a prominent implemented-scope / default-off warning", () => {
    const doc = read("docs/ARCHITECTURE-REMOTE-AVATAR.md");
    const head = doc.split(/\r?\n/).slice(0, 16).join("\n");
    expect(head).toContain("[!WARNING]");
    expect(head).toContain("Phase1B deferred-only 桥");
    expect(head).toContain("生产/live 仍为旧驻点一次性 DSH 执行");
    expect(head).toContain("`avatarEnabled` 默认 false");
    expect(head).toContain("不得把隔离证据写成生产已启用");
    expect(doc).toContain("## 21. Phase1B 实现口径追加");
  });

  it("README / ARCHITECTURE / DELEGATIONS keep the old-station one-time wording", () => {
    const readme = read("README.md");
    expect(readme).toContain("旧驻点 · 一次性远程执行");
    expect(readme).toContain("不唤醒本地成员会话");
    expect(readme).toContain("远端持久分身（Phase1A+1B，本地集成；`avatarEnabled` 默认关闭，生产未启用）");
    expect(readme).toContain("只记录请求后立即返回 deferred");

    const arch = read("docs/ARCHITECTURE.md");
    expect(arch).toContain("不唤醒本地成员会话");
    expect(arch).toContain("sf_station_tasks");
    expect(arch).toContain("dispatch:false");
    expect(arch).toContain("旧驻点一次性远程执行");
    // 2.11.0 docs pinned the pre-Phase1A warning; Phase1A+1B landed on this branch while the old v1
    // station path remains live and production/avatarEnabled remains default-off.
    expect(arch).toContain("Phase1A+1B");
    expect(arch).toContain("feature flag `avatarEnabled`");
    expect(arch).toContain("Phase1B deferred-only 桥");
    expect(arch).toContain("生产驻点 ACL 硬化/默认启用");
    expect(arch).toContain("avatar-worker-v2.mjs");
    expect(arch).toContain("默认关闭");
    expect(arch).toContain("pluginVersion");
    expect(arch).toContain("buildId");

    const delegations = read("docs/DELEGATIONS.md");
    expect(delegations).toContain("RESPONSIBLE_MEMBERSHIP_REMOTE_UNSUPPORTED");
    expect(delegations).toContain("runtime_node_id");
    expect(delegations).toContain("host !== 'dsh'");
    expect(delegations).toContain("UNSUPPORTED_SESSION_HOST");
    expect(delegations).toContain("RESPONSIBLE_SESSION_HOST_UNSUPPORTED");
    expect(delegations).toContain("旧驻点一次性远程执行");
  });
});
