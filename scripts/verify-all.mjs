#!/usr/bin/env node
/**
 * Master verification runner (`scripts/verify-all.mjs`).
 * Executes every static & dynamic gate sequentially; any failure exits 1 immediately.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_DIR, resolveDshElectronNode } from "./toolchain.mjs";

const sharedSteps = [
  { name: "typecheck (strict 0 errors)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "typecheck.mjs")] },
  { name: "boundary-check (5-layer & security)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "boundary-check.mjs")] },
  { name: "host-upgrade-check (DSH 0.3.0)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "host-upgrade-check.mjs")] },
  { name: "host-upgrade-check --self-test", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "host-upgrade-check.mjs"), "--self-test"] },
  { name: "build + build-artifact-check", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "build.mjs")] },
  { name: "copy-lint (static copy gate)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "copy-lint.mjs")] },
  { name: "copy-lint --self-test", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "copy-lint.mjs"), "--self-test"] },
  { name: "privacy-check (public repo & package surface)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "privacy-check.mjs")] },
  { name: "privacy-check --self-test", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "privacy-check.mjs"), "--self-test"] },
];
const steps = [...sharedSteps];

const suites = [
  "verify-m0",
  "verify-m1",
  "verify-m2",
  "verify-m3",
  "verify-m4",
  "verify-m5",
  "verify-m6",
  "verify-v23-hardening",
  "verify-r07-security",
  "verify-bot-shared-memory",
  "verify-v24-steering",
  "verify-hive-retire",
  "verify-corpus-v3",
  "verify-phase-c-cognition",
  "verify-v26-perf",
  "verify-v27-scorecard",
  "verify-v27-graph-memory",
  "verify-v29-admission-ai",
  "verify-function-admission",
  "verify-v29-loop-closure",
  "verify-v29-memory-closure",
  "verify-v28-session-hygiene",
  "verify-v31-roster-governance",
  "verify-project-secret",
  "verify-project-library-session",
  "verify-project-library",
  "verify-companion-store",
  "verify-companion-inquiry",
  "verify-desktop-presence",
  "verify-desktop-chat",
  "verify-analysis-auto-run",
  "verify-v31-vault-edit",
  "verify-v31-kr-governance",
  "verify-v31-patrol-followups",
  "verify-v31-factory-preset",
  "verify-r09-storage-integrity",
  "verify-y03-cleanup",
  "verify-o03-self-proof",
  "verify-o04-storage-reliability",
  "verify-o09-storage-hardening",
  "verify-o10-governance-integrity",
  "verify-station-script-ps51",
  "verify-v32-station-worker",
  "verify-v32-remote-station",
  "verify-v32-remote-station-data",
  "verify-preview-safety",
  "verify-w2-storage",
];

// Explicitly optional suites: not part of the offline deterministic gate below because they
// require locally installed external browser tooling (Playwright + Edge). Keep every other
// `scripts/verify-*.mjs` either in `suites` or in this list; the guard below fails closed on drift.
const OPTIONAL_SUITES = ["verify-library-browser"];
const VERIFY_HELPERS = ["verify-all", "verify-vitest"];
const discoveredVerifyScripts = readdirSync(join(PLUGIN_DIR, "scripts"))
  .filter((name) => name.startsWith("verify-") && name.endsWith(".mjs"))
  .map((name) => name.slice(0, -4));
const accountedVerifyScripts = new Set([...suites, ...OPTIONAL_SUITES, ...VERIFY_HELPERS]);
const unaccountedVerifyScripts = discoveredVerifyScripts.filter((name) => !accountedVerifyScripts.has(name));
const missingVerifyScripts = [...suites, ...OPTIONAL_SUITES].filter((name) => !discoveredVerifyScripts.includes(name));
if (unaccountedVerifyScripts.length > 0 || missingVerifyScripts.length > 0) {
  console.error(
    "verify-all script registry drift: "
      + `unaccounted=[${unaccountedVerifyScripts.join(", ")}] missing=[${missingVerifyScripts.join(", ")}]. `
      + "Add the suite to `suites` or explicitly justify it in OPTIONAL_SUITES.",
  );
  process.exit(1);
}
const electronExe = resolveDshElectronNode();
const runtimes = [{ label: "system node", cmd: process.execPath, env: process.env }];
const expectedGates = sharedSteps.length + suites.length * 2 + 2; // + Vitest per runtime
if (electronExe) {
  runtimes.push({ label: "DSH Electron Node", cmd: electronExe, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
} else {
  if (process.env.DSH_ALLOW_SINGLE_RUNTIME !== "1") {
    console.error(
      `DSH Electron unavailable. Dual-runtime verification is required (expected ${expectedGates}/${expectedGates} gates). `
      + "Set DSH_ELECTRON to the DSH Electron executable, or explicitly set DSH_ALLOW_SINGLE_RUNTIME=1 "
      + "to run a system-Node-only diagnostic (not a full pass).",
    );
    process.exit(1);
  }
  console.warn("DSH_ALLOW_SINGLE_RUNTIME=1: running system Node only; this is not a dual-runtime pass.");
}
for (const { label, cmd, env } of runtimes) {
  for (const suite of suites) {
    steps.push({ name: suite + " (" + label + ")", cmd, args: [join(PLUGIN_DIR, "scripts", suite + ".mjs")], env });
  }
  steps.push({
    name: "vitest tests/*.test.ts (" + label + ")",
    cmd,
    args: [join(PLUGIN_DIR, "scripts", "verify-vitest.mjs")],
    env,
  });
}

const plannedGateCount = sharedSteps.length + suites.length * runtimes.length + runtimes.length;
if (steps.length !== plannedGateCount) {
  console.error(`verify-all step plan mismatch: planned=${plannedGateCount} built=${steps.length}`);
  process.exit(1);
}
console.log(
  `verify-all plan: ${plannedGateCount} gates (${sharedSteps.length} shared + ${suites.length} suites x ${runtimes.length}`
    + ` + ${runtimes.length} Vitest); optional not counted: ${OPTIONAL_SUITES.join(", ")} (requires Playwright + Edge)`,
);

for (const step of steps) {
  console.log(`\n=== [${step.name}] ===`);
  const res = spawnSync(step.cmd, step.args, {
    cwd: PLUGIN_DIR,
    stdio: "inherit",
    env: step.env ?? process.env,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    console.error(`\nverify-all FAILED at step: ${step.name} (exit ${String(res.status)})`);
    process.exit(res.status ?? 1);
  }
}

console.log(`\n✓ verify-all PASSED (${steps.length}/${steps.length} gates green)`);
