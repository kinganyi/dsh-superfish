#!/usr/bin/env node
/**
 * Public-repository privacy & publishability gate (`scripts/privacy-check.mjs`).
 *
 * Guards the public MIT tree and the npm package surface against accidental machine/user-specific
 * data and production record identifiers:
 *   - Markdown docs must use relative paths or placeholders, never drive-letter absolute paths.
 *   - Publishable build/CLI files must not hardcode drive-letter absolute paths.
 *   - No tracked text may contain the author's machine workspace roots/user marker or production
 *     ULID-shaped record identifiers (e.g. case/admission/function IDs).
 *   - Remediation scripts must take production plans from an external, untracked `--plan` file;
 *     UUID session references must not be hardcoded there.
 *   - `package.json#files` must not publish the whole `lib/` tree (which would include generated
 *     `tsconfig.build.json` with absolute `typeRoots` and large `.map` files).
 *   - After a build, `lib/tsconfig.build.json` must not exist and shipped runtime artifacts must not
 *     contain machine-specific roots.
 *
 * Zero dependencies. Exit 0 = PASS (0 findings); 1 = findings or self-test failure; 2 = usage error.
 * Usage: node scripts/privacy-check.mjs [--json] [--root <dir>] [--self-test]
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(HERE);

const SKIP_DIRS = new Set([".git", "node_modules", "lib", ".tmp", ".selftest-tmp", "dist"]);

const RULE_TEXT = {
  "markdown-absolute-path": "Markdown 文档含机器绝对路径（应改相对路径或占位符）",
  "publishable-source-absolute-path": "构建/发布相关源码含机器绝对路径",
  "machine-specific-marker": "含本机工作区/账户/私有仓库等机器特定标记",
  "production-record-id": "含生产形态的记录 ID（ULID 段）",
  "remediation-script-uuid": "迁移脚本硬编码了会话 UUID（应放外部 --plan 输入）",
  "package-files-missing-whitelist": "package.json 缺少 files 白名单，可能发布任意本地产物",
  "package-files-includes-whole-lib": "package.json#files 整目录发布 lib/（会带上生成的 tsconfig 与 .map）",
  "package-files-includes-build-metadata": "package.json#files 显式包含 .map 或 tsconfig.build.json",
  "build-tsconfig-in-lib": "lib/tsconfig.build.json 不应生成（含本机绝对 typeRoots）",
  "artifact-machine-path": "将发布的 lib 运行时产物含机器特定路径",
};

// The constraints are assembled from fragments so this checker's own source does not contain a
// literal forbidden marker (the checker is part of the scanned tree).
const MACHINE_MARKER_RE = new RegExp(
  [
    "(?<![A-Za-z0-9_])I:[\\\\/]+app[\\\\/]",
    "155" + "96",
    "superfish" + "-desktop-lab",
    "MOGA" + "-src",
    "superfish" + "-工作区",
    "[\\\\/]codex[\\\\/]+项目空间",
    "[\\\\/]worktrees[\\\\/]",
  ].join("|"),
  "g",
);
const PRODUCTION_RECORD_RE = /\b(?:fca|adm|fvr|fn|krd|krp|mem|proj|room|att|doc)_[0-9A-HJKMNP-TV-Z]{20,}\b/g;
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{2}[0-9a-fA-F]{10}/g;
const DRIVE_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/g;

const PUBLISHABLE_ROOT_FILES = new Set(["package.json", "tsconfig.json", "tsdown.config.ts", "cordis.patch.yml"]);
const PUBLISHABLE_SCRIPT_RE = /^scripts\/(?:build|build-artifact-check|typecheck|toolchain|fingerprint|verify-all|host-upgrade-check|privacy-check)\.mjs$/;
const REMEDIATION_SCRIPT_RE = /^scripts\/remediate-[^/]+\.mjs$/;

function isPublishableSource(rel) {
  return PUBLISHABLE_ROOT_FILES.has(rel) || PUBLISHABLE_SCRIPT_RE.test(rel) || REMEDIATION_SCRIPT_RE.test(rel);
}

function listCandidateFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        out.push(relative(root, full).split(sep).join("/"));
      }
    }
  };
  walk(root);
  return out.sort();
}

function readText(file) {
  try {
    const buf = readFileSync(file);
    if (buf.includes(0)) return null; // binary
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function positionOf(text, index) {
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: index - lastNewline };
}

function maskMatch(match) {
  if (match.length <= 6) return `${match.slice(0, 2)}***`;
  return `${match.slice(0, 5)}***`;
}

function collectRegexFindings(rel, text, regex, rule, findings) {
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const pos = positionOf(text, m.index);
    findings.push({ rule, file: rel, line: pos.line, column: pos.column, preview: maskMatch(m[0]) });
    if (m[0].length === 0) regex.lastIndex += 1;
  }
}

export function scanText(rel, text) {
  const findings = [];
  if (/\.md$/i.test(rel)) {
    collectRegexFindings(rel, text, new RegExp(DRIVE_PATH_RE.source, "g"), "markdown-absolute-path", findings);
  } else if (isPublishableSource(rel)) {
    collectRegexFindings(rel, text, new RegExp(DRIVE_PATH_RE.source, "g"), "publishable-source-absolute-path", findings);
  }
  collectRegexFindings(rel, text, new RegExp(MACHINE_MARKER_RE.source, "g"), "machine-specific-marker", findings);
  collectRegexFindings(rel, text, new RegExp(PRODUCTION_RECORD_RE.source, "g"), "production-record-id", findings);
  if (REMEDIATION_SCRIPT_RE.test(rel)) {
    collectRegexFindings(rel, text, new RegExp(UUID_RE.source, "g"), "remediation-script-uuid", findings);
  }
  return findings;
}

function scanStructure(root) {
  const findings = [];
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    let pkg = null;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    } catch {
      // A malformed package.json is npm/build's problem; still report missing whitelist below.
    }
    if (pkg) {
      const files = pkg.files;
      if (!Array.isArray(files)) {
        findings.push({ rule: "package-files-missing-whitelist", file: "package.json", line: null, column: null, preview: "" });
      } else {
        const normalized = files.map((f) => String(f).replace(/^\.\//, "").replace(/\\/g, "/").replace(/\/+$/, ""));
        if (normalized.some((f) => f === "lib" || f === "lib/*" || f === "lib/**" || f === "lib/**/*")) {
          findings.push({ rule: "package-files-includes-whole-lib", file: "package.json", line: null, column: null, preview: "lib" });
        }
        if (normalized.some((f) => /\.map$/i.test(f) || f.includes("tsconfig.build.json"))) {
          findings.push({ rule: "package-files-includes-build-metadata", file: "package.json", line: null, column: null, preview: "" });
        }
      }
    }
  }

  if (existsSync(join(root, "lib", "tsconfig.build.json"))) {
    findings.push({ rule: "build-tsconfig-in-lib", file: "lib/tsconfig.build.json", line: null, column: null, preview: "" });
  }

  const shipped = [
    "lib/index.js",
    "lib/index.d.ts",
    "lib/client.js",
    "lib/corpus-worker.js",
    "lib/station-worker.mjs",
    "lib/build-stamp.json",
  ];
  for (const rel of shipped) {
    const full = join(root, rel);
    if (!existsSync(full)) continue;
    try {
      if (!statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    const text = readText(full);
    if (text === null) continue;
    collectRegexFindings(rel, text, new RegExp(MACHINE_MARKER_RE.source, "g"), "artifact-machine-path", findings);
  }
  return findings;
}

export function scanRepository(root) {
  const files = listCandidateFiles(root).filter((rel) => !rel.startsWith("lib/"));
  const findings = [];
  for (const rel of files) {
    const text = readText(join(root, rel));
    if (text === null) continue;
    findings.push(...scanText(rel, text));
  }
  findings.push(...scanStructure(root));
  return {
    tool: "privacy-check",
    version: 1,
    root,
    pass: findings.length === 0,
    filesScanned: files.length,
    findings,
  };
}

function printReport(report) {
  console.log("SuperFish privacy-check · 公共仓隐私与可发布性门禁");
  console.log(`根目录: ${report.root}`);
  console.log(`扫描: ${report.filesScanned} 个文本文件 + package.json / lib 结构检查`);
  if (report.findings.length === 0) {
    console.log("PASS · 0 findings（零机器绝对路径 / 零生产记录 ID / 无构建元数据混入发布面）");
    return;
  }
  console.error(`FAIL · ${report.findings.length} findings`);
  for (const f of report.findings) {
    const where = f.line == null ? f.file : `${f.file}:${f.line}:${f.column}`;
    const preview = f.preview ? `  (${f.preview})` : "";
    console.error(`  ✗ ${where} [${f.rule}] ${RULE_TEXT[f.rule] ?? ""}${preview}`);
  }
}

function runSelfTest() {
  const root = mkdtempSync(join(tmpdir(), "sf-privacy-selftest-"));
  const bs = String.fromCharCode(92);
  const badRoot = ["I", ":", bs, "app", bs, "private", bs, "secret.txt"].join("");
  const badId = ["fca", "_", "01", "A".repeat(24)].join("");
  const badUuid = ["aaaaaaaa", "bbbb", "cccc", "dddd", "eeeeeeeeeeee"].join("-");
  const cleanPackage = {
    name: "fixture",
    version: "1.0.0",
    files: ["lib/index.js", "lib/index.d.ts", "lib/client.js", "lib/corpus-worker.js", "lib/station-worker.mjs", "lib/build-stamp.json", "lib/migrations", "src"],
  };
  const makeRepo = (name) => {
    const dir = join(root, name);
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "package.json"), `${JSON.stringify(cleanPackage, null, 2)}\n`, "utf8");
    writeFileSync(join(dir, "docs", "clean.md"), "路径示例：`docs/example.md`，环境变量 `DSH_SOURCE`。\n", "utf8");
    writeFileSync(join(dir, "scripts", "build.mjs"), "console.log('clean');\n", "utf8");
    return dir;
  };
  let pass = 0;
  let failed = 0;
  const check = (name, cond, detail = "") => {
    if (cond) {
      pass += 1;
      console.log(`PASS  ${name}`);
    } else {
      failed += 1;
      console.log(`FAIL  ${name}${detail ? " :: " + detail : ""}`);
    }
  };
  const hasRule = (dir, rule, file) =>
    scanRepository(dir).findings.some((f) => f.rule === rule && (file == null || f.file === file));
  try {
    {
      const dir = makeRepo("clean");
      const r = scanRepository(dir);
      check("对照：干净夹具 0 findings / PASS", r.pass && r.findings.length === 0, JSON.stringify(r.findings.slice(0, 3)));
    }
    {
      const dir = makeRepo("md-leak");
      writeFileSync(join(dir, "docs", "leak.md"), `证据路径：${badRoot}\n`, "utf8");
      check("变异：Markdown 机器绝对路径被拦截", hasRule(dir, "markdown-absolute-path", "docs/leak.md"));
    }
    {
      const dir = makeRepo("prod-id");
      writeFileSync(join(dir, "scripts", "remediate-bad.mjs"), `export const ids = ["${badId}"];\n`, "utf8");
      check("变异：脚本硬编码生产形态记录 ID 被拦截", hasRule(dir, "production-record-id", "scripts/remediate-bad.mjs"));
    }
    {
      const dir = makeRepo("remedi-uuid");
      writeFileSync(join(dir, "scripts", "remediate-bad.mjs"), `export const s = "session-${badUuid}";\n`, "utf8");
      check("变异：迁移脚本硬编码会话 UUID 被拦截", hasRule(dir, "remediation-script-uuid", "scripts/remediate-bad.mjs"));
    }
    {
      const dir = makeRepo("pkg-lib");
      writeFileSync(join(dir, "package.json"), JSON.stringify({ ...cleanPackage, files: ["lib", "src"] }), "utf8");
      check("变异：package.json#files 整目录 lib/ 被拦截", hasRule(dir, "package-files-includes-whole-lib", "package.json"));
    }
    {
      const dir = makeRepo("pkg-map");
      writeFileSync(join(dir, "package.json"), JSON.stringify({ ...cleanPackage, files: ["lib/index.js", "lib/index.js.map", "src"] }), "utf8");
      check("变异：package.json#files 显式纳入 .map 被拦截", hasRule(dir, "package-files-includes-build-metadata", "package.json"));
    }
    {
      const dir = makeRepo("tsconfig-lib");
      mkdirSync(join(dir, "lib"), { recursive: true });
      writeFileSync(join(dir, "lib", "tsconfig.build.json"), "{}\n", "utf8");
      check("变异：lib/tsconfig.build.json 出现被拦截", hasRule(dir, "build-tsconfig-in-lib", "lib/tsconfig.build.json"));
    }
    {
      const dir = makeRepo("artifact-leak");
      mkdirSync(join(dir, "lib"), { recursive: true });
      writeFileSync(join(dir, "lib", "index.js"), `export const p = "${badRoot}";\n`, "utf8");
      check("变异：待发布 lib 产物含机器路径被拦截", hasRule(dir, "artifact-machine-path", "lib/index.js"));
    }
    console.log(`\nprivacy-check self-test ${failed === 0 ? "PASS" : "FAIL"} (${pass} checks, ${failed} failed)`);
    return failed === 0 ? 0 : 1;
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      /* Windows 临时目录偶发句柄占用，交给系统清理 */
    }
  }
}

function main(argv) {
  const opts = { json: false, root: null, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--self-test") opts.selfTest = true;
    else if (a === "--root" || a.startsWith("--root=")) {
      const value = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (!value) {
        console.error("[用法错误] --root 不能为空");
        return 2;
      }
      opts.root = value;
    } else if (a === "--help" || a === "-h") {
      console.log("用法：node scripts/privacy-check.mjs [--json] [--root <dir>] [--self-test]");
      return 0;
    } else {
      console.error(`[用法错误] 未知参数: ${a}`);
      return 2;
    }
  }
  if (opts.selfTest) {
    if (opts.root || opts.json) {
      console.error("[用法错误] --self-test 不能与 --root / --json 混用");
      return 2;
    }
    return runSelfTest();
  }
  const root = opts.root ? resolve(opts.root) : REPO_ROOT;
  const report = scanRepository(root);
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  return report.pass ? 0 : 1;
}

const isDirectRun = (() => {
  try {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1] ?? "").toLowerCase();
  } catch {
    return true;
  }
})();

if (isDirectRun) {
  process.exitCode = main(process.argv.slice(2));
}

export { RULE_TEXT };
