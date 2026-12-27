#!/usr/bin/env node
/**
 * Master verification runner (`scripts/verify-all.mjs`).
 *
 * Default behaviour (unchanged): run every static & dynamic gate serially on both runtimes and
 * stop at the first failure with a non-zero exit code.
 *
 * Safe efficiency options:
 *   --only <name[,name...]>   run only the named gates (comma separated). A suite name such as
 *                             `verify-m0` selects both runtime variants; runtime-qualified ids
 *                             such as `verify-m0@system` / `verify-m0@electron` select one.
 *   --from <name>             skip ahead to the first selected gate matching <name> (resume).
 *   --keep-going              run every selected gate, summarise all failures, then exit non-zero.
 *   --out-dir <dir>           where to write the run JSON + summary log (default .tmp/verify-all).
 *   --list                    print selectable gate ids/names and exit (no gates are run).
 *   --help                    print this usage and exit.
 *
 * Every run writes a JSON record and a plain-text summary log with per-gate durations; the files
 * are also copied to `latest.json` / `latest.log`. Child stdout/stderr stays live on the console
 * and is NOT captured into these files (the summary log holds results, timings and totals).
 *
 * Artifact honesty: a subset run prints `subset PASSED ... not a full dual-runtime pass` and the
 * JSON records `fullRun: false`. Nothing here can claim a full verify-all run unless every gate
 * on both runtimes actually passed.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_DIR, resolveDshElectronNode } from "./toolchain.mjs";

const RUNTIME_LABELS = {
  system: "system node",
  electron: "DSH Electron Node",
};
const RUNTIME_ORDER = ["system", "electron"];

/** Error raised for invalid CLI usage (exit code 2, no gate executed). */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = [
  "Usage: node scripts/verify-all.mjs [options]",
  "",
  "  (no options)             run all gates serially on both runtimes, stop at the first failure",
  "  --only <a,b,...>         run only the named gates (suite name selects both runtimes)",
  "  --from <name>            start at the first selected gate matching <name> (resume)",
  "  --keep-going             run all selected gates even after failures; exit non-zero at the end",
  "  --out-dir <dir>          directory for run-*.json / run-*.log (default .tmp/verify-all)",
  "  --list                   print selectable gate ids and names (nothing is run)",
  "  --help, -h               show this help",
  "",
  "Selectors: shared gate ids (e.g. typecheck, boundary-check, copy-lint, privacy-check), suite ids",
  "(e.g. verify-m0, verify-v24-steering, verify-vitest, alias vitest) or runtime-qualified ids",
  "(e.g. verify-m0@system, verify-m0@electron, verify-vitest@system).",
  "A suite name without @ matches both runtime variants in plan order; --from picks the first match.",
].join("\n");

const SHARED_SPECS = [
  { id: "typecheck", base: "typecheck", name: "typecheck (strict 0 errors)", script: "typecheck.mjs", args: [] },
  { id: "boundary-check", base: "boundary-check", name: "boundary-check (5-layer & security)", script: "boundary-check.mjs", args: [] },
  { id: "host-upgrade-check", base: "host-upgrade-check", name: "host-upgrade-check (DSH 0.3.0)", script: "host-upgrade-check.mjs", args: [] },
  { id: "host-upgrade-check-self-test", base: "host-upgrade-check-self-test", aliases: ["host-upgrade-check-self-test", "host-upgrade-check-self"], name: "host-upgrade-check --self-test", script: "host-upgrade-check.mjs", args: ["--self-test"] },
  { id: "build", base: "build", aliases: ["build-artifact", "build-artifact-check", "build+artifact"], name: "build + build-artifact-check", script: "build.mjs", args: [] },
  { id: "copy-lint", base: "copy-lint", name: "copy-lint (static copy gate)", script: "copy-lint.mjs", args: [] },
  { id: "copy-lint-self-test", base: "copy-lint-self-test", name: "copy-lint --self-test", script: "copy-lint.mjs", args: ["--self-test"] },
  { id: "privacy-check", base: "privacy-check", name: "privacy-check (public repo & package surface)", script: "privacy-check.mjs", args: [] },
  { id: "privacy-check-self-test", base: "privacy-check-self-test", name: "privacy-check --self-test", script: "privacy-check.mjs", args: ["--self-test"] },
  { id: "verify-all-selftest", base: "verify-all-selftest", name: "verify-all self-test (selection / keep-going / summary)", script: "verify-all-selftest.mjs", args: [] },
];

export const SUITES = [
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
  "verify-delegations",
  "verify-property-matrix",
  "verify-3.0-p0-security",
  "verify-3.0-p0-redaction",
  "verify-3.0-lease-fence",
  "verify-3.0-delivery-idempotency",
  "verify-3.0-bot-provisioning",
  "verify-3.0-revocation",
  "verify-3.0-migration-45-77",
  "verify-3.0-storage-backup",
  "verify-3.0-truth",
  "verify-3.0-ui-capabilities",
];

// Explicitly optional suites: not part of the offline deterministic gate below because they
// require locally installed external browser tooling (Playwright + Edge). Keep every other
// `scripts/verify-*.mjs` either in SUITES or in this list; the drift guard fails closed.
export const OPTIONAL_SUITES = [
  "verify-library-browser",
  // W4 Q7 concurrency benchmark launches an isolated host plus worker_threads load workers and
  // measures load-dependent throughput/p50/p95/p99; run explicitly on demand, never in default offline gates.
  "verify-3.0-q7-concurrency",
];
// `verify-vitest` and `verify-all-selftest` are helpers invoked by gates, not standalone suites.
export const VERIFY_HELPERS = ["verify-all", "verify-vitest", "verify-all-selftest"];

const DYNAMIC_SPECS = [
  ...SUITES.map((base) => ({ base, script: `${base}.mjs`, kind: "suite", aliases: [] })),
  { base: "verify-vitest", script: "verify-vitest.mjs", kind: "vitest", aliases: ["vitest"] },
];

/**
 * Validate the suite registry against `scripts/verify-*.mjs` on disk. Returns an error string or
 * null. Exported so the self-test can assert the guard is live.
 */
export function checkRegistryDrift(scriptsDir = join(PLUGIN_DIR, "scripts")) {
  const discovered = readdirSync(scriptsDir)
    .filter((name) => name.startsWith("verify-") && name.endsWith(".mjs"))
    .map((name) => name.slice(0, -4));
  const accounted = new Set([...SUITES, ...OPTIONAL_SUITES, ...VERIFY_HELPERS]);
  const unaccounted = discovered.filter((name) => !accounted.has(name));
  const missing = [...SUITES, ...OPTIONAL_SUITES].filter((name) => !discovered.includes(name));
  if (unaccounted.length === 0 && missing.length === 0) return null;
  return (
    "verify-all script registry drift: "
    + `unaccounted=[${unaccounted.join(", ")}] missing=[${missing.join(", ")}]. `
    + "Add the suite to SUITES or explicitly justify it in OPTIONAL_SUITES."
  );
}

/**
 * Build the selector catalog in final plan order: shared gates first, then each runtime's suites
 * followed by that runtime's Vitest gate.
 */
export function buildCatalog() {
  const entries = [];
  for (const spec of SHARED_SPECS) {
    entries.push({
      id: spec.id,
      base: spec.base,
      aliases: spec.aliases ?? [],
      name: spec.name,
      kind: "shared",
      runtime: "shared",
      script: spec.script,
      extraArgs: spec.args ?? [],
    });
  }
  for (const runtime of RUNTIME_ORDER) {
    const label = RUNTIME_LABELS[runtime];
    for (const spec of DYNAMIC_SPECS) {
      entries.push({
        id: `${spec.base}@${runtime}`,
        base: spec.base,
        aliases: spec.aliases,
        name: spec.kind === "vitest" ? `vitest tests/**/*.test.{ts,tsx} (${label})` : `${spec.base} (${label})`,
        kind: spec.kind,
        runtime,
        script: spec.script,
        extraArgs: [],
      });
    }
  }
  return entries;
}

export function matchesSelector(entry, token) {
  return token === entry.id
    || token === entry.base
    || (Array.isArray(entry.aliases) && entry.aliases.includes(token));
}

/**
 * Parse argv. Supports `--flag value` and `--flag=value`; `--only` may repeat and comma lists
 * are combined. Empty --only / --from values are usage errors (never silently "run everything").
 */
export function parseArgs(argv) {
  const result = { only: null, from: null, keepGoing: false, outDir: null, list: false, help: false };
  const onlyTokens = [];
  let onlySeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") { result.help = true; continue; }
    if (arg === "--keep-going") { result.keepGoing = true; continue; }
    if (arg === "--list") { result.list = true; continue; }
    let flag = arg;
    let inlineValue;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 0) {
      flag = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    if (flag === "--only" || flag === "--from" || flag === "--out-dir") {
      let value = inlineValue;
      if (value === undefined) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
          throw new UsageError(`missing value for ${flag}`);
        }
        value = argv[i + 1];
        i += 1;
      }
      if (flag === "--out-dir") {
        if (!value.trim()) throw new UsageError("--out-dir must not be empty");
        result.outDir = value.trim();
        continue;
      }
      if (flag === "--from") {
        if (!value.trim()) throw new UsageError("--from must name exactly one gate");
        if (value.includes(",")) throw new UsageError("--from accepts a single gate name");
        result.from = value.trim();
        continue;
      }
      onlySeen = true;
      const parts = value.split(",").map((s) => s.trim());
      const nonEmpty = parts.filter((s) => s.length > 0);
      if (nonEmpty.length === 0) {
        throw new UsageError("--only received an empty gate list (use no --only to run all gates)");
      }
      if (nonEmpty.length !== parts.length) {
        throw new UsageError(`--only contains an empty gate name in "${value}"`);
      }
      onlyTokens.push(...nonEmpty);
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
    throw new UsageError(`unexpected positional argument: ${arg}`);
  }
  if (onlySeen) {
    if (onlyTokens.length === 0) throw new UsageError("--only received an empty gate list");
    result.only = [...new Set(onlyTokens)];
  }
  return result;
}

/**
 * Apply --only and --from against the catalog (or any array of entries with id/base/aliases).
 * Throws UsageError for unknown names, including a --from that is not in the --only selection.
 */
export function selectEntries(entries, { only = null, from = null } = {}) {
  let selected = entries;
  if (only !== null && only !== undefined) {
    if (!Array.isArray(only) || only.length === 0) {
      throw new UsageError("--only received an empty gate list");
    }
    const chosen = new Set();
    for (const token of only) {
      const matches = entries.filter((entry) => matchesSelector(entry, token));
      if (matches.length === 0) {
        throw new UsageError(
          `unknown gate name: "${token}". Use --list to see selectable ids (e.g. typecheck, verify-m0, verify-m0@system, verify-vitest).`,
        );
      }
      for (const match of matches) chosen.add(match.id);
    }
    selected = entries.filter((entry) => chosen.has(entry.id));
  }
  if (from !== null && from !== undefined) {
    let token = from;
    if (typeof token !== "string" || token.trim() === "") {
      throw new UsageError("--from must name exactly one gate");
    }
    token = token.trim();
    const index = selected.findIndex((entry) => matchesSelector(entry, token));
    if (index < 0) {
      const reason = only ? "is not in the --only selection" : "is not a known gate";
      throw new UsageError(`--from gate "${token}" ${reason}`);
    }
    selected = selected.slice(index);
  }
  if (selected.length === 0) throw new UsageError("no gates selected");
  return selected;
}

function planIsFull(options) {
  return options.only === null && options.from === null;
}

function buildDefaultOutDir() {
  return join(PLUGIN_DIR, ".tmp", "verify-all");
}

function stampForFile(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function roundMs(ms) {
  return Math.round(ms * 10) / 10;
}

function formatMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function writeSummaryArtifacts(summary, logText, outDir) {
  mkdirSync(outDir, { recursive: true });
  const stamp = stampForFile(new Date(summary.startedAt));
  let base = `run-${stamp}`;
  if (existsSync(join(outDir, `${base}.json`))) base = `${base}-${process.pid}`;
  const jsonPath = join(outDir, `${base}.json`);
  const logPath = join(outDir, `${base}.log`);
  writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  writeFileSync(logPath, `${logText}\n`, "utf8");
  try {
    copyFileSync(jsonPath, join(outDir, "latest.json"));
    copyFileSync(logPath, join(outDir, "latest.log"));
  } catch {
    // A locked/read-only latest.json must never make the gate itself fail; the run files exist.
  }
  return { jsonPath, logPath };
}

/**
 * Execute an already selected list of steps. Exported for `verify-all-selftest.mjs`.
 * Each step: { id, name, cmd, args, env?, kind?, runtime? }.
 * Returns { exitCode, summary, jsonPath, logPath }.
 */
export function runPlan({
  steps,
  keepGoing = false,
  outDir = buildDefaultOutDir(),
  meta = {},
  log = console.log,
  errorLog = console.error,
  argv = [],
}) {
  const started = new Date();
  const runStart = process.hrtime.bigint();
  const fullRun = meta.fullRun === true;
  const gates = steps.map((step, index) => ({
    index,
    id: step.id ?? `gate-${index + 1}`,
    name: step.name ?? step.id ?? `gate-${index + 1}`,
    kind: step.kind ?? "gate",
    runtime: step.runtime ?? "shared",
    status: "not_run",
    exitCode: null,
    durationMs: 0,
  }));

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const gate = gates[i];
    log(`\n=== [${gate.name}] ===`);
    const t0 = process.hrtime.bigint();
    let result;
    try {
      result = spawnSync(step.cmd, step.args ?? [], {
        cwd: PLUGIN_DIR,
        stdio: "inherit",
        env: step.env ?? process.env,
      });
    } catch (err) {
      result = { error: err, status: null };
    }
    gate.durationMs = roundMs(Number(process.hrtime.bigint() - t0) / 1e6);
    if (result.error) {
      gate.status = "error";
      gate.exitCode = 1;
      gate.error = String(result.error?.message ?? result.error);
      errorLog(`\nverify-all ERROR at step: ${gate.name}: ${gate.error}`);
    } else if (result.status !== 0) {
      gate.status = "failed";
      gate.exitCode = result.status ?? 1;
      errorLog(`\nverify-all FAILED at step: ${gate.name} (exit ${String(gate.exitCode)})`);
    } else {
      gate.status = "passed";
      gate.exitCode = 0;
    }
    log(`—— [${gate.status.toUpperCase()}] ${gate.name} (${formatMs(gate.durationMs)})`);
    if (gate.status !== "passed" && !keepGoing) break;
  }

  const finished = new Date();
  const durationMs = roundMs(Number(process.hrtime.bigint() - runStart) / 1e6);
  const passed = gates.filter((g) => g.status === "passed");
  const failed = gates.filter((g) => g.status === "failed" || g.status === "error");
  const notRun = gates.filter((g) => g.status === "not_run");
  const exitCode = failed.length === 0 ? 0 : (failed[0].status === "failed" ? (failed[0].exitCode ?? 1) : 1);
  const status = failed.length === 0 ? "passed" : "failed";

  const summary = {
    schema: 1,
    tool: "verify-all",
    status,
    fullRun,
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    durationMs,
    node: process.version,
    platform: process.platform,
    cwd: PLUGIN_DIR,
    argv: [...argv],
    options: meta.options ?? {},
    selection: meta.selection ?? null,
    keepGoing,
    plannedGates: steps.length,
    passedGates: passed.length,
    failedGates: failed.length,
    notRunGates: notRun.length,
    exitCode,
    gates,
    jsonPath: null,
    logPath: null,
  };

  const logLines = [
    `verify-all run ${summary.startedAt}`,
    `argv: ${argv.join(" ") || "(none)"}`,
    `node: ${process.version} | platform: ${process.platform} | cwd: ${PLUGIN_DIR}`,
    `selection: ${meta.selection ?? (fullRun ? "full" : "subset")} | keepGoing: ${keepGoing} | fullRun: ${fullRun}`,
    "",
    ...gates.map((g) => {
      const label = g.status.toUpperCase().padEnd(8);
      const extra = g.error ? ` — ${g.error}` : (g.exitCode !== null && g.exitCode !== 0 ? ` (exit ${g.exitCode})` : "");
      return `[${label}] ${String(g.durationMs).padStart(9)}ms  ${g.id}  ${g.name}${extra}`;
    }),
    "",
    `Totals: selected=${steps.length} passed=${passed.length} failed=${failed.length} notRun=${notRun.length} durationMs=${durationMs}`,
    `Result: ${exitCode === 0 ? "PASSED" : "FAILED"} (exit ${exitCode})`,
  ];
  const logText = logLines.join("\n");
  const paths = writeSummaryArtifacts(summary, logText, outDir);
  summary.jsonPath = paths.jsonPath;
  summary.logPath = paths.logPath;
  // Rewrite the JSON with its own artifact paths recorded.
  writeFileSync(paths.jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  try { copyFileSync(paths.jsonPath, join(outDir, "latest.json")); } catch { /* non-fatal */ }

  log(`\nverify-all summary: selected=${steps.length} passed=${passed.length} failed=${failed.length} notRun=${notRun.length} total=${formatMs(durationMs)}`);
  if (failed.length > 0) {
    errorLog(`verify-all failed gates: ${failed.map((g) => `${g.name}${g.exitCode ? ` (exit ${g.exitCode})` : ""}`).join("; ")}`);
  }
  if (exitCode === 0) {
    if (fullRun) log(`✓ verify-all PASSED (${passed.length}/${steps.length} gates green)`);
    else log(`✓ verify-all subset PASSED (${passed.length}/${steps.length} selected gates green; not a full dual-runtime verify-all pass)`);
  } else {
    errorLog(`✗ verify-all FAILED (${failed.length}/${steps.length} selected gates failed, exit ${exitCode})`);
  }
  log(`verify-all JSON: ${paths.jsonPath}`);
  log(`verify-all summary log: ${paths.logPath}`);
  return { exitCode, summary, jsonPath: paths.jsonPath, logPath: paths.logPath };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const invoked = resolve(process.argv[1]);
  return process.platform === "win32" ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`verify-all: ${err.message}`);
      console.error("Run `node scripts/verify-all.mjs --help` for usage.");
      return 2;
    }
    throw err;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const catalog = buildCatalog();
  let selected;
  try {
    selected = selectEntries(catalog, options);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`verify-all: ${err.message}`);
      return 2;
    }
    throw err;
  }

  if (options.list) {
    for (const entry of selected) console.log(`${entry.id}\t${entry.name}`);
    return 0;
  }

  const drift = checkRegistryDrift();
  if (drift) {
    console.error(drift);
    return 1;
  }

  const needsElectron = selected.some((entry) => entry.runtime === "electron");
  let electronExe = null;
  if (needsElectron) {
    electronExe = resolveDshElectronNode();
    if (!electronExe && process.env.DSH_ALLOW_SINGLE_RUNTIME !== "1") {
      console.error(
        "DSH Electron unavailable. Dual-runtime verification is required. "
        + "Set DSH_ELECTRON to the DSH Electron executable, or explicitly set DSH_ALLOW_SINGLE_RUNTIME=1 "
        + "to run a system-Node-only diagnostic (not a full pass).",
      );
      return 1;
    }
    if (!electronExe) {
      console.warn("DSH_ALLOW_SINGLE_RUNTIME=1: Electron gates are excluded; this is a system-Node-only diagnostic, not a full pass.");
    }
  }

  const availableRuntime = { system: true, electron: Boolean(electronExe) };
  const executableEntries = selected.filter((entry) => entry.runtime === "shared" || availableRuntime[entry.runtime]);
  if (executableEntries.length === 0) {
    console.error("verify-all: no gates selected after excluding the unavailable Electron runtime.");
    return 2;
  }
  const steps = executableEntries.map((entry) => {
    const args = [join(PLUGIN_DIR, "scripts", entry.script), ...entry.extraArgs];
    if (entry.runtime === "shared" || entry.runtime === "system") {
      return {
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        runtime: entry.runtime,
        cmd: process.execPath,
        args,
        env: process.env,
      };
    }
    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      runtime: "electron",
      cmd: electronExe,
      args,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    };
  });

  const fullSelection = planIsFull(options);
  const runtimeIds = new Set(steps.filter((s) => s.runtime !== "shared").map((s) => s.runtime));
  const fullRun = fullSelection && runtimeIds.has("system") && runtimeIds.has("electron");
  const sharedCount = steps.filter((s) => s.runtime === "shared").length;
  const suiteCount = new Set(steps.filter((s) => s.kind === "suite").map((s) => s.base ?? s.id.replace(/@(system|electron)$/, ""))).size;
  const vitestCount = steps.filter((s) => s.kind === "vitest").length;
  if (fullSelection) {
    console.log(
      `verify-all plan: ${steps.length} gates (${sharedCount} shared + ${suiteCount} suites x ${runtimeIds.size}`
        + ` + ${vitestCount} Vitest); optional not counted: ${OPTIONAL_SUITES.join(", ")} (requires Playwright + Edge)`,
    );
  } else {
    const sel = [
      options.only ? `--only ${options.only.join(",")}` : null,
      options.from ? `--from ${options.from}` : null,
    ].filter(Boolean).join(" ");
    console.log(`verify-all plan (subset: ${sel}): ${steps.length} selected gates of ${catalog.length} total`);
  }

  const selectionLabel = [
    options.only ? `only=${options.only.join(",")}` : null,
    options.from ? `from=${options.from}` : null,
  ].filter(Boolean).join(" ") || "full";

  const outDir = options.outDir ? resolve(options.outDir) : buildDefaultOutDir();
  const result = runPlan({
    steps,
    keepGoing: options.keepGoing,
    outDir,
    argv,
    meta: {
      fullRun,
      selection: selectionLabel,
      options: {
        only: options.only,
        from: options.from,
        keepGoing: options.keepGoing,
        outDir,
      },
    },
  });
  return result.exitCode;
}

if (isMainModule()) {
  const code = main(process.argv.slice(2));
  process.exitCode = code ?? 0;
}
