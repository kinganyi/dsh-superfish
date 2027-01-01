#!/usr/bin/env node
/**
 * Self-test for `scripts/verify-all.mjs` (fast, no real gates executed).
 *
 * Proves the runner's own safety properties with fault injection:
 *  - strict CLI parsing: empty --only, missing values, unknown gate names, --from not in selection
 *  - selection: --only shared gate / suite across runtimes / runtime-qualified id / --from resume
 *  - fail-fast default (remaining gates `not_run`) and --keep-going aggregation of all failures
 *  - spawn errors are recorded as `error` without crashing the summary path
 *  - every run persists JSON + summary log with per-gate durations; subset labels stay honest
 *  - the real CLI exits 2 on bad arguments before running any gate
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_DIR } from "./toolchain.mjs";
import {
  SUITES,
  UsageError,
  buildCatalog,
  checkRegistryDrift,
  parseArgs,
  runPlan,
  selectEntries,
} from "./verify-all.mjs";

let checks = 0;
function check(condition, message) {
  checks += 1;
  if (!condition) throw new Error(message || "check failed");
}

function expectUsageError(fn, pattern, label) {
  checks += 1;
  try {
    fn();
  } catch (err) {
    if (!(err instanceof UsageError)) throw new Error(`${label}: expected UsageError, got ${String(err)}`);
    if (pattern && !pattern.test(err.message)) throw new Error(`${label}: message ${JSON.stringify(err.message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UsageError but call succeeded`);
}

const passStep = (id) => ({ id, name: id, cmd: process.execPath, args: ["-e", "process.exit(0)"], kind: "selftest", runtime: "selftest" });
const failStep = (id, code) => ({ id, name: id, cmd: process.execPath, args: ["-e", `process.exit(${code})`], kind: "selftest", runtime: "selftest" });
const quiet = () => {};
const collect = () => {
  const lines = [];
  const fn = (s) => lines.push(String(s));
  fn.lines = lines;
  return fn;
};

// ── 1. argument parsing ────────────────────────────────────────────────────────────────────
{
  const a = parseArgs(["--only", "typecheck"]);
  check(a.only?.length === 1 && a.only[0] === "typecheck", "--only typecheck parsed");
  check(a.keepGoing === false && a.from === null && a.list === false);

  const b = parseArgs(["--only=typecheck,copy-lint", "--keep-going", "--from=copy-lint", "--out-dir", "x"]);
  check(b.only?.join(",") === "typecheck,copy-lint", "--only= comma list parsed");
  check(b.keepGoing === true && b.from === "copy-lint" && b.outDir === "x");

  const c = parseArgs(["--only", "typecheck", "--only", "boundary-check"]);
  check(c.only?.join(",") === "typecheck,boundary-check", "repeated --only combines and dedupes");

  expectUsageError(() => parseArgs(["--only", ""]), /empty gate list/, "--only empty string");
  expectUsageError(() => parseArgs(["--only", " , "]), /empty gate list/, "--only whitespace list");
  expectUsageError(() => parseArgs(["--only"]), /missing value/, "--only missing value");
  expectUsageError(() => parseArgs(["--only", "--keep-going"]), /missing value/, "--only consumes flag");
  expectUsageError(() => parseArgs(["--from"]), /missing value/, "--from missing value");
  expectUsageError(() => parseArgs(["--from", ""]), /must name exactly one/, "--from empty");
  expectUsageError(() => parseArgs(["--from", "a,b"]), /single gate/, "--from comma list");
  expectUsageError(() => parseArgs(["--only", "typecheck,"]), /empty gate name/, "--only trailing comma");
  expectUsageError(() => parseArgs(["--bogus"]), /unknown option/, "unknown option");
  expectUsageError(() => parseArgs(["typecheck"]), /unexpected positional/, "positional arg");
}

// ── 2. selection against the real catalog (no runtime resolution / no process spawn) ───────
{
  const catalog = buildCatalog();
  const expectedCatalogSize = 10 + (SUITES.length + 1) * 2;
  check(catalog.length === expectedCatalogSize, `catalog must hold ${expectedCatalogSize} gates (10 shared + (${SUITES.length} suites + 1 Vitest) x 2), got ${catalog.length}`);
  check(checkRegistryDrift() === null, "suite registry has no drift");

  const typecheck = selectEntries(catalog, { only: ["typecheck"] });
  check(typecheck.length === 1 && typecheck[0].id === "typecheck", "--only typecheck selects exactly one shared gate");

  const m0 = selectEntries(catalog, { only: ["verify-m0"] });
  check(m0.length === 2 && m0[0].id === "verify-m0@system" && m0[1].id === "verify-m0@electron", "suite name selects both runtimes in plan order");

  const m0system = selectEntries(catalog, { only: ["verify-m0@system"] });
  check(m0system.length === 1 && m0system[0].id === "verify-m0@system", "runtime-qualified id selects one runtime");

  const vitest = selectEntries(catalog, { only: ["vitest"] });
  check(vitest.length === 2 && vitest.every((e) => e.kind === "vitest"), "vitest alias selects both Vitest gates");

  const propertyMatrix = selectEntries(catalog, { only: ["verify-property-matrix"] });
  check(
    propertyMatrix.length === 2
      && propertyMatrix[0].id === "verify-property-matrix@system"
      && propertyMatrix[1].id === "verify-property-matrix@electron",
    "property-matrix suite selects both runtimes in plan order",
  );

  expectUsageError(() => selectEntries(catalog, { only: ["definitely-no-such-gate"] }), /unknown gate name/, "unknown gate");
  expectUsageError(() => selectEntries(catalog, { from: "definitely-no-such-gate" }), /is not a known gate/, "unknown --from");
  expectUsageError(() => selectEntries(catalog, { only: ["typecheck"], from: "copy-lint" }), /not in the --only selection/, "--from outside --only");
  expectUsageError(() => selectEntries(catalog, { only: [] }), /empty gate list/, "empty selection list");

  const fromM0 = selectEntries(catalog, { from: "verify-m0" });
  check(fromM0[0].id === "verify-m0@system", "--from verify-m0 starts at the system variant");
  check(fromM0.length === (SUITES.length + 1) * 2, `--from verify-m0 must continue through both runtimes (${SUITES.length + 1} per runtime), got ${fromM0.length}`);
  check(fromM0[fromM0.length - 1].id === "verify-vitest@electron", "--from resumes through the last gate");

  const combo = selectEntries(catalog, { only: ["typecheck", "copy-lint", "verify-m0"], from: "copy-lint" });
  check(combo.map((e) => e.id).join(",") === "copy-lint,verify-m0@system,verify-m0@electron", "--only + --from compose in plan order");
}

// ── 3. execution engine with fault injection (fake gates only) ─────────────────────────────
{
  const work = mkdtempSync(join(tmpdir(), "sf-verify-all-selftest-"));
  try {
    // 3a. default fail-fast: stop at first failure, remaining gates are `not_run`, JSON + log saved.
    {
      const logs = collect();
      const errs = collect();
      const r = runPlan({
        steps: [passStep("a-pass"), failStep("b-fail", 7), passStep("c-never")],
        keepGoing: false,
        outDir: join(work, "failfast"),
        argv: ["--only", "selftest"],
        meta: { fullRun: false, selection: "only=selftest", options: { only: ["selftest"] } },
        log: logs,
        errorLog: errs,
      });
      check(r.exitCode === 7, `fail-fast must return the failing gate exit code (7), got ${r.exitCode}`);
      check(r.summary.status === "failed" && r.summary.fullRun === false);
      check(r.summary.gates.map((g) => g.status).join(",") === "passed,failed,not_run", "fail-fast statuses");
      check(r.summary.passedGates === 1 && r.summary.failedGates === 1 && r.summary.notRunGates === 1, "fail-fast totals");
      check(r.summary.gates[1].exitCode === 7, "failed gate exitCode recorded");
      check(r.summary.gates.every((g) => typeof g.durationMs === "number" && g.durationMs >= 0), "every gate has a numeric duration");
      check(existsSync(r.jsonPath) && existsSync(r.logPath), "JSON and summary log written");
      const disk = JSON.parse(readFileSync(r.jsonPath, "utf8"));
      check(disk.gates[1].status === "failed" && disk.gates[1].durationMs >= 0, "on-disk JSON holds per-gate timing");
      check(disk.jsonPath === r.jsonPath && disk.logPath === r.logPath, "on-disk JSON records artifact paths");
      check(readFileSync(r.logPath, "utf8").includes("b-fail") && readFileSync(r.logPath, "utf8").includes("FAILED"), "log names the failing gate");
      check(errs.lines.some((l) => /failed gates: .*b-fail/.test(l)), "console summary lists failed gates");
      check(
        !logs.lines.some((l) => l.includes("subset PASSED") || l.includes("verify-all PASSED")),
        "failed run never claims PASSED",
      );
      check(existsSync(join(work, "failfast", "latest.json")), "latest.json written");
    }

    // 3b. --keep-going: run every gate, aggregate multiple failures, exit non-zero.
    {
      const errs = collect();
      const logs = collect();
      const r = runPlan({
        steps: [failStep("x1-fail", 7), passStep("x2-pass"), failStep("x3-fail", 3), passStep("x4-pass")],
        keepGoing: true,
        outDir: join(work, "keep-going"),
        argv: ["--keep-going", "--only", "selftest"],
        meta: { fullRun: false, selection: "only=selftest" },
        log: logs,
        errorLog: errs,
      });
      check(r.exitCode === 7, `keep-going must exit non-zero (first failure code 7), got ${r.exitCode}`);
      check(r.summary.gates.map((g) => g.status).join(",") === "failed,passed,failed,passed", "keep-going runs all gates");
      check(r.summary.failedGates === 2 && r.summary.notRunGates === 0, "keep-going aggregates both failures");
      check(errs.lines.some((l) => /failed gates: .*x1-fail.*x3-fail/.test(l)), "summary lists both failed gates");
      check(r.summary.keepGoing === true && r.summary.exitCode === 7, "JSON records keepGoing + exitCode");
    }

    // 3c. spawn error is recorded, not thrown; keep-going continues; all-pass still green.
    {
      const r = runPlan({
        steps: [
          { id: "missing-cmd", name: "missing-cmd", cmd: join(work, "does-not-exist.exe"), args: [], kind: "selftest", runtime: "selftest" },
          passStep("after-error"),
        ],
        keepGoing: true,
        outDir: join(work, "spawn-error"),
        log: quiet,
        errorLog: quiet,
      });
      check(r.exitCode === 1, "spawn error exits 1");
      check(r.summary.gates[0].status === "error" && r.summary.gates[0].exitCode === 1, "spawn error recorded on gate");
      check(typeof r.summary.gates[0].error === "string" && r.summary.gates[0].error.length > 0, "spawn error text recorded");
      check(r.summary.gates[1].status === "passed", "keep-going continues after spawn error");
    }

    // 3d. --from resume simulation: only the gates after the cursor run; all-pass + fullRun labels honest.
    {
      const resumed = selectEntries(buildCatalog(), { only: ["copy-lint", "copy-lint-self-test", "privacy-check"], from: "copy-lint-self-test" });
      const steps = resumed.map((e) => ({ id: e.id, name: e.name, cmd: process.execPath, args: ["-e", "process.exit(0)"], kind: e.kind, runtime: e.runtime }));
      const logs = collect();
      const r = runPlan({
        steps,
        outDir: join(work, "resume"),
        argv: ["--only", "copy-lint,copy-lint-self-test,privacy-check", "--from", "copy-lint-self-test"],
        meta: { fullRun: false, selection: "only=copy-lint,copy-lint-self-test,privacy-check from=copy-lint-self-test" },
        log: logs,
        errorLog: quiet,
      });
      check(r.exitCode === 0, "resume pass exits 0");
      check(r.summary.gates.map((g) => g.id).join(",") === "copy-lint-self-test,privacy-check", "--from skips earlier gates");
      check(r.summary.gates.every((g) => g.status === "passed"), "resumed gates all passed");
      check(logs.lines.some((l) => l.includes("subset PASSED")), "subset pass is labelled as subset, not full");
      check(logs.lines.some((l) => l.includes("not a full dual-runtime verify-all pass")), "subset pass disclaimer present");

      const fullLogs = collect();
      const rf = runPlan({
        steps: [passStep("only-one")],
        outDir: join(work, "full-label"),
        meta: { fullRun: true, selection: "full" },
        log: fullLogs,
        errorLog: quiet,
      });
      check(rf.exitCode === 0 && rf.summary.fullRun === true, "fullRun flag round-trips");
      check(fullLogs.lines.some((l) => l.includes("verify-all PASSED (1/1 gates green)")), "full pass uses the full-run label");
    }

    // 3e. real CLI: usage errors exit 2 before running gates; --help/--list never run gates.
    {
      const cli = (args) => spawnSync(process.execPath, [join(PLUGIN_DIR, "scripts", "verify-all.mjs"), ...args], {
        cwd: PLUGIN_DIR,
        encoding: "utf8",
        timeout: 30_000,
      });
      const empty = cli(["--only", ""]);
      check(empty.status === 2 && /empty gate list/.test(empty.stderr), `CLI empty --only must exit 2, got ${String(empty.status)}: ${String(empty.stderr).slice(0, 200)}`);
      const unknown = cli(["--only", "definitely-no-such-gate"]);
      check(unknown.status === 2 && /unknown gate name/.test(unknown.stderr), `CLI unknown gate must exit 2, got ${String(unknown.status)}`);
      const missing = cli(["--only"]);
      check(missing.status === 2 && /missing value/.test(missing.stderr), "CLI missing --only value exits 2");
      const help = cli(["--help"]);
      check(help.status === 0 && help.stdout.includes("--keep-going") && help.stdout.includes("--only"), "CLI --help exits 0 with usage");
      const list = cli(["--only", "typecheck", "--list"]);
      check(list.status === 0 && list.stdout.trim().split(/\r?\n/).length === 1 && list.stdout.includes("typecheck"), "CLI --list prints only the selected gate");
    }
    // 3f. Run a real, isolated gate twice. A missing JSX transform or broken launch must
    // not count as evidence that Vitest executed the intentionally failing TSX assertion.
    {
      const { copyFileSync, mkdirSync, writeFileSync } = await import("node:fs");
      const fixture = join(work, "collector");
      mkdirSync(join(fixture, "tests", "nested"), { recursive: true });
      mkdirSync(join(fixture, "scripts"));
      for (const script of ["verify-vitest.mjs", "toolchain.mjs"]) {
        copyFileSync(join(PLUGIN_DIR, "scripts", script), join(fixture, "scripts", script));
      }
      const runFixture = () => spawnSync(process.execPath, [join(fixture, "scripts", "verify-vitest.mjs")], {
        cwd: fixture, encoding: "utf8", timeout: 60_000,
      });
      const sample = 'import { test, expect } from "vitest"; test("fixture", () => expect(1).toBe(1));';
      writeFileSync(join(fixture, "tests", "pass.test.ts"), sample);
      const tsx = join(fixture, "tests", "nested", "probe.test.tsx");
      writeFileSync(tsx, sample);
      const green = runFixture();
      check(green.status === 0 && green.stdout.includes('actual=2 {"missing":[],"unexpected":[]}'),
        `TS/TSX fixture failed: ${green.error ?? green.stderr.slice(-800)} ${green.stdout.slice(-400)}`);
      writeFileSync(tsx, 'import { test } from "vitest"; test("probe", () => { throw new Error("SF_TSX_MUTATION"); });');
      const red = runFixture();
      check(red.status === 1 && red.stdout.includes('actual=2 {"missing":[],"unexpected":[]}')
        && (red.stdout + red.stderr).includes("SF_TSX_MUTATION"), "a failing nested TSX must fail the real gate");
    }
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
}

console.log(`verify-all self-test PASS (${checks} checks)`);
