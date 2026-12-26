#!/usr/bin/env node
/** Check the filesystem inventory against Vitest's actual results, not its CLI arguments. */
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_DIR, resolveVitest } from "./toolchain.mjs";

export function inventory(root) {
  const files = [];
  function visit(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const name = `${dir}/${entry.name}`;
      // Never follow a junction out of the test tree or run dependency suites.
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isSymbolicLink()) throw new Error(`linked test path not allowed: ${name}`);
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) files.push(name);
    }
  }
  if (!lstatSync(join(root, "tests")).isDirectory()) throw new Error("expected a real tests/ directory");
  visit("tests");
  if (!files.length) throw new Error("no .test.ts or .test.tsx files under tests/");
  return files.sort();
}

export function compareInventory(root, files, results) {
  const expected = new Set(files);
  const actual = new Set();
  for (const { name } of results) {
    const path = relative(root, isAbsolute(name) ? name : resolve(root, name)).split(sep).join("/");
    if (actual.has(path)) throw new Error(`duplicate result: ${path}`);
    actual.add(path);
  }
  return {
    missing: files.filter(path => !actual.has(path)),
    unexpected: [...actual].filter(path => !expected.has(path)).sort(),
  };
}

export function runVitestGate(root = PLUGIN_DIR) {
  const files = inventory(root);
  const vitest = resolveVitest();
  if (!vitest) throw new Error("Vitest not found; set DSH_SOURCE or DSH_VITEST");
  console.log(`[verify-vitest] vitest ${vitest.version} (${vitest.how}); node ${process.version}; expected=${files.length}`);
  const work = mkdtempSync(join(tmpdir(), "sf-vitest-results-"));
  try {
    const report = join(work, "results.json");
    // A directory filter avoids Windows' argv length limit. JSON is independent of discovery above.
    const res = spawnSync(process.execPath, [vitest.entry, "run", "--root", root, "--maxWorkers=2",
      "--reporter=default", "--reporter=json", `--outputFile.json=${report}`, "tests/"],
    { cwd: root, stdio: "inherit" });
    if (res.error) throw res.error;
    const { testResults } = JSON.parse(readFileSync(report, "utf8"));
    const diff = compareInventory(root, files, testResults);
    console.log(`[verify-vitest] actual=${testResults.length} ${JSON.stringify(diff)}`);
    if (res.status !== 0) return res.status ?? 1;
    return diff.missing.length || diff.unexpected.length ? 1 : 0;
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runVitestGate(); }
  catch (error) { console.error("verify-vitest FAILED:", error.message); process.exitCode = 1; }
}
