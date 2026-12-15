#!/usr/bin/env node
/**
 * Master verification runner (`scripts/verify-all.mjs`).
 * Executes every static & dynamic gate sequentially; any failure exits 1 immediately.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { PLUGIN_DIR, resolveDshElectronNode } from "./toolchain.mjs";

const steps = [
  { name: "typecheck (strict 0 errors)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "typecheck.mjs")] },
  { name: "boundary-check (5-layer & security)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "boundary-check.mjs")] },
  { name: "host-upgrade-check (DSH 0.3.0)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "host-upgrade-check.mjs")] },
  { name: "host-upgrade-check --self-test", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "host-upgrade-check.mjs"), "--self-test"] },
  { name: "build + build-artifact-check", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "build.mjs")] },
  { name: "verify-m0 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-m0.mjs")] },
  { name: "verify-m1 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-m1.mjs")] },
  { name: "verify-m2 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-m2.mjs")] },
  { name: "verify-m3 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-m3.mjs")] },
  { name: "verify-m4 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-m4.mjs")] },
  { name: "verify-m5 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-m5.mjs")] },
  { name: "verify-m6 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-m6.mjs")] },
  { name: "verify-v23-hardening (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v23-hardening.mjs")] },
  { name: "verify-bot-shared-memory (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-bot-shared-memory.mjs")] },
  { name: "verify-v24-steering (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v24-steering.mjs")] },
  { name: "verify-hive-retire (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-hive-retire.mjs")] },
  { name: "verify-corpus-v3 (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-corpus-v3.mjs")] },
  { name: "verify-phase-c-cognition (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-phase-c-cognition.mjs")] },
  { name: "verify-v26-perf (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v26-perf.mjs")] },
  { name: "verify-v27-scorecard (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v27-scorecard.mjs")] },
  { name: "verify-v27-graph-memory (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v27-graph-memory.mjs")] },
  { name: "verify-v29-admission-ai (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v29-admission-ai.mjs")] },
  { name: "verify-function-admission (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-function-admission.mjs")] },
  { name: "verify-v29-loop-closure (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v29-loop-closure.mjs")] },
  { name: "verify-v29-memory-closure (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v29-memory-closure.mjs")] },
  { name: "verify-v28-session-hygiene (system node)", cmd: process.execPath, args: [join(PLUGIN_DIR, "scripts", "verify-v28-session-hygiene.mjs")] },
];

const electronExe = resolveDshElectronNode();
if (electronExe) {
  steps.push({
    name: "verify-m0 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-m0.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-m1 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-m1.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-m2 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-m2.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-m3 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-m3.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-m4 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-m4.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-m5 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-m5.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-m6 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-m6.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v23-hardening (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v23-hardening.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-bot-shared-memory (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-bot-shared-memory.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v24-steering (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v24-steering.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-hive-retire (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-hive-retire.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-corpus-v3 (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-corpus-v3.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-phase-c-cognition (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-phase-c-cognition.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v26-perf (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v26-perf.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v27-scorecard (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v27-scorecard.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v27-graph-memory (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v27-graph-memory.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v29-admission-ai (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v29-admission-ai.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-function-admission (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-function-admission.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v29-loop-closure (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v29-loop-closure.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v29-memory-closure (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v29-memory-closure.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  steps.push({
    name: "verify-v28-session-hygiene (DSH Electron Node v24.22.3)",
    cmd: electronExe,
    args: [join(PLUGIN_DIR, "scripts", "verify-v28-session-hygiene.mjs")],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
}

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
