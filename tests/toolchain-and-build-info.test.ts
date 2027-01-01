/**
 * Regression matrix for the shared compiler overlay, build-stamp strict Git validation and
 * the shared CLI helpers (`scripts/lib/cli.mjs`). Runs in the default node environment.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  deriveBuildId,
  readGitInfo,
  readPackageVersion,
  validateStampMetadata,
} from "../scripts/build-info.mjs";
import { isMainModule, parseCliArgs } from "../scripts/lib/cli.mjs";
import { PLUGIN_DIR, resolveCompilerOverlay } from "../scripts/toolchain.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_VERSION = readPackageVersion(REPO_ROOT);
const FULL_COMMIT = "a".repeat(40);
const BUILT_AT = "2026-12-20T04:05:53.327Z";

function validStamp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    packageVersion: PKG_VERSION,
    gitCommit: FULL_COMMIT,
    gitDirty: false,
    buildId: `${PKG_VERSION}+aaaaaaa`,
    builtAt: BUILT_AT,
    ...overrides,
  };
}

describe("resolveCompilerOverlay", () => {
  const typeRoots = ["C:/dsh/node_modules/@types", "C:/dsh/node_modules/.pnpm/@types+node@24.0.0/node_modules/@types"];

  it("builds the shared tsconfig overlay from typeRoots without React paths", () => {
    const input = { typeRoots: Object.freeze([...typeRoots]), reactTypes: null };
    const overlay = resolveCompilerOverlay(input);
    expect(overlay.ok).toBe(true);
    expect(overlay.issues).toEqual([]);
    expect(overlay.compilerOptions).toEqual({ typeRoots, types: ["node"] });
    expect(overlay.config).toEqual({
      extends: "../tsconfig.json",
      compilerOptions: { typeRoots, types: ["node"] },
      include: ["../src/**/*.ts", "../src/**/*.tsx"],
    });
    expect("paths" in overlay.compilerOptions).toBe(false);
    // Returned arrays are copies: callers cannot mutate the discovery input.
    overlay.compilerOptions.typeRoots.push("C:/mutated");
    expect(input.typeRoots).toEqual(typeRoots);
  });

  it("adds React paths only when React types were resolved", () => {
    const reactTypes = Object.freeze({
      version: "@types+react@19.2.0",
      react: "C:/dsh/pnpm/react/index.d.ts",
      jsxRuntime: "C:/dsh/pnpm/react/jsx-runtime.d.ts",
    });
    const overlay = resolveCompilerOverlay({ typeRoots, reactTypes });
    expect(overlay.ok).toBe(true);
    expect(overlay.compilerOptions).toEqual({
      typeRoots,
      types: ["node"],
      paths: {
        react: ["C:/dsh/pnpm/react/index.d.ts"],
        "react/jsx-runtime": ["C:/dsh/pnpm/react/jsx-runtime.d.ts"],
      },
    });
    expect(overlay.config.include).toEqual(["../src/**/*.ts", "../src/**/*.tsx"]);
    expect(overlay.config.extends).toBe("../tsconfig.json");
    // Deterministic: repeated calls deep-equal the first result.
    expect(resolveCompilerOverlay({ typeRoots, reactTypes })).toEqual(overlay);
  });

  it("reports type_roots_not_found diagnostics instead of returning a broken config", () => {
    for (const typeRootsInput of [undefined, null, [], [""], [" "], [1], "C:/types"]) {
      const overlay = resolveCompilerOverlay({ typeRoots: typeRootsInput, reactTypes: null });
      expect(overlay.ok, JSON.stringify(typeRootsInput)).toBe(false);
      expect(overlay.config).toBeNull();
      expect(overlay.compilerOptions).toBeNull();
      expect(overlay.issues[0].code).toBe("type_roots_not_found");
    }
    expect(resolveCompilerOverlay(null).issues[0].code).toBe("type_roots_not_found");
    expect(resolveCompilerOverlay().issues[0].code).toBe("type_roots_not_found");
    expect(resolveCompilerOverlay({ typeRoots: ["C:/types", ""] }).issues[0].code).toBe("type_roots_not_found");
  });

  it("reports react_types_invalid when a React overlay is malformed", () => {
    for (const reactTypes of [{ react: "C:/react.d.ts" }, { jsxRuntime: "C:/jsx.d.ts" }, { react: "", jsxRuntime: "" }, "bad"]) {
      const overlay = resolveCompilerOverlay({ typeRoots, reactTypes });
      expect(overlay.ok, JSON.stringify(reactTypes)).toBe(false);
      expect(overlay.config).toBeNull();
      expect(overlay.issues.map((issue: { code: string }) => issue.code)).toContain("react_types_invalid");
    }
    const both = resolveCompilerOverlay({ typeRoots: [], reactTypes: { react: "x" } });
    expect(both.issues.map((issue: { code: string }) => issue.code)).toEqual([
      "type_roots_not_found",
      "react_types_invalid",
    ]);
  });

  it("toolchain.mjs imports only Node builtins (zero external relative imports)", () => {
    const source = readFileSync(join(REPO_ROOT, "scripts", "toolchain.mjs"), "utf8");
    const staticSpecifiers = [...source.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]!);
    const dynamicSpecifiers = [...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]!);
    const specifiers = [...staticSpecifiers, ...dynamicSpecifiers];
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((spec) => spec.startsWith("node:"))).toEqual(specifiers);
    expect(specifiers.filter((spec) => spec.startsWith(".") || spec.startsWith("/"))).toEqual([]);
  });
});

describe("validateStampMetadata strict Git matrix", () => {
  const strict = { packageVersion: PKG_VERSION, gitHead: FULL_COMMIT, gitDirty: false, requireCleanGit: true };
  const dirtyStamp = validStamp({ gitDirty: true, buildId: `${PKG_VERSION}+aaaaaaa+dirty` });
  const unknownStamp = validStamp({ gitCommit: "unknown", gitDirty: null, buildId: `${PKG_VERSION}+unknown` });
  const oldCommitStamp = validStamp({ gitCommit: "b".repeat(40), buildId: `${PKG_VERSION}+bbbbbbb` });

  it("accepts a clean, aligned checkout in strict mode", () => {
    expect(validateStampMetadata(validStamp(), strict)).toEqual([]);
    expect(validateStampMetadata(validStamp(), { ...strict, requireCleanGit: false })).toEqual([]);
    expect(deriveBuildId({ packageVersion: PKG_VERSION, gitCommit: FULL_COMMIT, gitDirty: false })).toBe(`${PKG_VERSION}+aaaaaaa`);
  });

  it("strict mode rejects unavailable/unknown Git facts instead of returning an empty issue list", () => {
    const noGit = { packageVersion: PKG_VERSION, gitHead: null, gitDirty: null, requireCleanGit: true };
    const cleanIssues = validateStampMetadata(validStamp(), noGit);
    expect(cleanIssues.length).toBeGreaterThan(0);
    expect(cleanIssues.join(" ")).toMatch(/require-clean-git: current git HEAD is required/);
    expect(cleanIssues.join(" ")).toMatch(/current worktree must be clean \(got gitDirty=null\)/);

    // Even if dirty reports false, a missing HEAD is still an explicit strict failure.
    const missingHead = validateStampMetadata(validStamp(), { ...noGit, gitDirty: false });
    expect(missingHead.length).toBe(1);
    expect(missingHead.join(" ")).toMatch(/current git HEAD is required/);

    // status failed (dirty unknown) with a resolvable HEAD must fail too.
    const statusFailed = validateStampMetadata(validStamp(), { ...noGit, gitHead: FULL_COMMIT, gitDirty: null });
    expect(statusFailed.length).toBe(1);
    expect(statusFailed.join(" ")).toMatch(/current worktree must be clean \(got gitDirty=null\)/);

    // Unknown/legacy stamps can never pass strict clean-git validation.
    const unknownIssues = validateStampMetadata(unknownStamp, strict);
    expect(unknownIssues.length).toBeGreaterThan(0);
    expect(unknownIssues.join(" ")).toMatch(/require-clean-git: stamp must record gitDirty=false/);
    expect(unknownIssues.join(" ")).toMatch(/!= current HEAD/);
  });

  it("strict mode rejects a dirty live worktree and dirty/old/no-git stamp combinations", () => {
    const dirtyLive = validateStampMetadata(validStamp(), { ...strict, gitDirty: true }).join(" ");
    expect(dirtyLive).toMatch(/gitDirty false != current worktree dirty=true/);
    expect(dirtyLive).toMatch(/current worktree must be clean \(got gitDirty=true\)/);

    const dirtyBoth = validateStampMetadata(dirtyStamp, { ...strict, gitDirty: true }).join(" ");
    expect(dirtyBoth).toMatch(/stamp must record gitDirty=false/);
    expect(dirtyBoth).toMatch(/current worktree must be clean \(got gitDirty=true\)/);

    const oldCommit = validateStampMetadata(oldCommitStamp, strict);
    expect(oldCommit).toHaveLength(1);
    expect(oldCommit[0]).toMatch(/!= current HEAD/);

    const bogusHead = validateStampMetadata(validStamp(), { ...strict, gitHead: "not-a-commit" });
    expect(bogusHead.join(" ")).toMatch(/current git HEAD is required/);
    const shortHead = validateStampMetadata(validStamp(), { ...strict, gitHead: "abc123" });
    expect(shortHead.join(" ")).toMatch(/current git HEAD is required/);
  });

  it("non-strict mode keeps no-Git/tarball compatibility and still checks alignable facts", () => {
    // No Git at check time: clean or unknown stamps recorded at build time stay valid.
    expect(validateStampMetadata(validStamp(), { packageVersion: PKG_VERSION })).toEqual([]);
    expect(validateStampMetadata(unknownStamp, { packageVersion: PKG_VERSION })).toEqual([]);
    expect(validateStampMetadata(dirtyStamp, { packageVersion: PKG_VERSION, gitHead: FULL_COMMIT, gitDirty: true })).toEqual([]);
    // status failed with resolvable HEAD: non-strict does not invent a dirty issue.
    expect(validateStampMetadata(validStamp(), { packageVersion: PKG_VERSION, gitHead: FULL_COMMIT, gitDirty: null })).toEqual([]);
    // Resolvable facts still have to agree.
    expect(validateStampMetadata(oldCommitStamp, { packageVersion: PKG_VERSION, gitHead: FULL_COMMIT, gitDirty: false }).join(" ")).toMatch(/!= current HEAD/);
    expect(validateStampMetadata(validStamp(), { packageVersion: PKG_VERSION, gitHead: FULL_COMMIT, gitDirty: true }).join(" ")).toMatch(/gitDirty false != current worktree dirty=true/);
    expect(validateStampMetadata(unknownStamp, { packageVersion: PKG_VERSION, gitHead: FULL_COMMIT, gitDirty: false }).join(" ")).toMatch(/!= current HEAD/);
  });

  it("rejects malformed stamps and keeps field validation errors intact", () => {
    expect(validateStampMetadata(null, strict)).toEqual(["build-stamp is not an object"]);
    expect(validateStampMetadata([], strict)).toEqual(["build-stamp is not an object"]);
    expect(validateStampMetadata(validStamp({ version: 1 }), strict).join(" ")).toMatch(/format version/);
    expect(validateStampMetadata(validStamp({ gitDirty: "false" }), strict).join(" ")).toMatch(/gitDirty/);
    expect(validateStampMetadata(validStamp({ builtAt: "yesterday" }), strict).join(" ")).toMatch(/builtAt/);
  });

  it("real Git-unavailable temp dir: git info is unknown/null, strict fails and non-strict stays usable", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-build-info-strict-"));
    try {
      expect(readGitInfo(dir)).toEqual({ gitCommit: "unknown", gitDirty: null });
      const strictContext = { packageVersion: PKG_VERSION, gitHead: null, gitDirty: null, requireCleanGit: true };
      expect(validateStampMetadata(validStamp(), strictContext).join(" ")).toMatch(/current git HEAD is required/);
      expect(validateStampMetadata(unknownStamp, strictContext).join(" ")).toMatch(/require-clean-git/);
      expect(validateStampMetadata(validStamp(), { packageVersion: PKG_VERSION })).toEqual([]);
      expect(validateStampMetadata(unknownStamp, { packageVersion: PKG_VERSION })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scripts/lib/cli.mjs", () => {
  const spec = {
    root: { type: "string" },
    "self-test": { type: "boolean" },
    json: { type: "boolean" },
    help: { type: "boolean", alias: "-h" },
    port: { type: "string", default: "41973" },
    tag: { type: "string", default: "s3-gate-sample" },
  };

  it("parses space/inline values, flags, defaults and canonical provided names", () => {
    const parsed = parseCliArgs(
      ["--root", "C:/dsh", "--port=5000", "--self-test", "--json", "-h"],
      spec,
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.values).toEqual({
      port: "5000",
      tag: "s3-gate-sample",
      root: "C:/dsh",
      "self-test": true,
      json: true,
      help: true,
    });
    expect(parsed.provided).toEqual(["root", "port", "self-test", "json", "help"]);

    const empty = parseCliArgs([], spec);
    expect(empty).toEqual({
      ok: true,
      values: { "self-test": false, json: false, help: false, port: "41973", tag: "s3-gate-sample" },
      provided: [],
    });
    expect(parseCliArgs([], {}).ok).toBe(true);
  });

  it("preserves explicit '=' values (including dash-prefixed strings)", () => {
    const parsed = parseCliArgs(["--root=--weird", "--tag=a,b"], spec);
    expect(parsed.ok).toBe(true);
    expect(parsed.values.root).toBe("--weird");
    expect(parsed.values.tag).toBe("a,b");
  });

  it("rejects missing/empty values and values that look like options", () => {
    for (const argv of [
      ["--root"],
      ["--root", "--self-test"],
      ["--root", "-h"],
      ["--root", ""],
      ["--root="],
      ["--root", "--"],
      ["--port"],
    ]) {
      const result = parseCliArgs(argv, spec);
      expect(result.ok, JSON.stringify(argv)).toBe(false);
      expect(result.error.code, JSON.stringify(argv)).toBe("missing-value");
      expect(result.error.message).toMatch(/requires a (non-empty )?value/);
    }
  });

  it("rejects duplicate options (including flag repeats and alias/canonical collisions)", () => {
    for (const argv of [
      ["--root", "a", "--root", "b"],
      ["--root=a", "--root=b"],
      ["--json", "--json"],
      ["--self-test", "--self-test"],
      ["--help", "-h"],
      ["-h", "--help"],
    ]) {
      const result = parseCliArgs(argv, spec);
      expect(result.ok, JSON.stringify(argv)).toBe(false);
      expect(result.error.code, JSON.stringify(argv)).toBe("duplicate-option");
    }
  });

  it("rejects unknown options, positional arguments and values on boolean flags", () => {
    for (const argv of [["--nope"], ["-x"], ["--"]]) {
      const result = parseCliArgs(argv, spec);
      expect(result.ok, JSON.stringify(argv)).toBe(false);
      expect(result.error.code, JSON.stringify(argv)).toBe("unknown-option");
    }
    for (const argv of [["positional"], ["--root", "a", "extra"]]) {
      const result = parseCliArgs(argv, spec);
      expect(result.ok, JSON.stringify(argv)).toBe(false);
      expect(result.error.code, JSON.stringify(argv)).toBe("unexpected-argument");
    }
    const bad = parseCliArgs(["--self-test=1"], spec);
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe("unexpected-value");
    expect(parseCliArgs(["--self-test"], {}).error.code).toBe("unknown-option");
  });

  it("isMainModule matches only the process entry path (resolved, case-insensitive on win32)", () => {
    const pkg = resolve(PLUGIN_DIR, "package.json");
    const other = resolve(PLUGIN_DIR, "scripts", "toolchain.mjs");
    const pkgUrl = pathToFileURL(pkg).href;
    expect(isMainModule(pkgUrl, pkg)).toBe(true);
    expect(isMainModule(pkgUrl, other)).toBe(false);
    expect(isMainModule(import.meta.url, pkg)).toBe(false);
    expect(isMainModule(pkgUrl, "")).toBe(false);
    expect(isMainModule(pkgUrl, null as unknown as string)).toBe(false);
    expect(isMainModule("not-a-file-url", pkg)).toBe(false);
    expect(isMainModule(pkgUrl, pkg.toUpperCase(), "win32")).toBe(true);
  });

  it("callers keep their original CLI exit codes and explicit error messages", () => {
    const hostScript = resolve(PLUGIN_DIR, "scripts", "host-upgrade-check.mjs");
    const missing = spawnSync(process.execPath, [hostScript, "--root"], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/option --root requires a value/);
    const missingInline = spawnSync(process.execPath, [hostScript, "--root="], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(missingInline.status).toBe(1);
    expect(missingInline.stderr).toMatch(/option --root requires a non-empty value/);
    const badRoot = join(tmpdir(), `sf-host-root-missing-${process.pid}-${Date.now()}`);
    const bad = spawnSync(process.execPath, [hostScript, `--root=${badRoot}`], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("--root path not found");
    const duplicate = spawnSync(process.execPath, [hostScript, "--json", "--json"], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(duplicate.status).toBe(1);
    expect(duplicate.stderr).toMatch(/duplicate option: --json/);

    const previewScript = resolve(PLUGIN_DIR, "scripts", "preview-server.mjs");
    const missingPort = spawnSync(process.execPath, [previewScript, "--port"], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(missingPort.status).toBe(2);
    expect(missingPort.stderr).toMatch(/option --port requires a value/);
  });
});
