#!/usr/bin/env node
/**
 * Vitest gate for `tests/*.test.ts` (`scripts/verify-vitest.mjs`).
 *
 * The plugin repo intentionally carries no devDependencies, so every `tests/*.test.ts` file
 * (alert/presence, R-01/R-08 regressions, ADR-2 delegations, Wave-3 ADR-4 RSI sampling/isolation)
 * is executed with the Vitest CLI bundled inside the DSH checkout (located through
 * `toolchain.mjs`). The directory is discovered dynamically; this keeps the suites inside
 * `verify-all` without adding packages to the plugin or installing anything into a DSH profile.
 *
 * Run standalone: `node scripts/verify-vitest.mjs`
 * Exit: 0 only when every `tests/*.test.ts` file passes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_DIR, resolveVitest } from "./toolchain.mjs";

const testsDir = join(PLUGIN_DIR, "tests");
if (!existsSync(testsDir)) {
  console.error("verify-vitest FAILED: tests/ directory not found");
  process.exit(1);
}
const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => `tests/${name}`);
if (testFiles.length === 0) {
  console.error("verify-vitest FAILED: no tests/*.test.ts files found");
  process.exit(1);
}

let vitest;
try {
  vitest = resolveVitest();
} catch (err) {
  console.error(`verify-vitest FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
if (!vitest) {
  console.error(
    "verify-vitest FAILED: vitest not found in any DSH source tree. "
    + "Set DSH_SOURCE to a DSH checkout with node_modules installed, or DSH_VITEST to vitest.mjs.",
  );
  process.exit(1);
}

console.log(
  `[verify-vitest] vitest ${vitest.version} (${vitest.how}); node ${process.version}; ${testFiles.length} test file(s)`,
);
const res = spawnSync(
  process.execPath,
  [vitest.entry, "run", "--root", PLUGIN_DIR, ...testFiles],
  { cwd: PLUGIN_DIR, stdio: "inherit", env: process.env },
);
if (res.error) {
  console.error("verify-vitest FAILED to launch vitest:", res.error);
  process.exit(1);
}
if (res.status !== 0) {
  console.error(`verify-vitest FAILED (exit ${String(res.status)})`);
}
process.exit(res.status ?? 1);
