#!/usr/bin/env node
/**
 * Build artifact integrity & purity gate (`scripts/build-artifact-check.mjs`).
 *
 * Verifies:
 *  1. `lib/index.js`, `lib/client.js`, `lib/index.d.ts`, `lib/test-exports.js`, `lib/migrations/**`
 *     exist & are non-empty.
 *  2. `lib/build-stamp.json` matches current `src/**` & `lib/*` SHA-256 fingerprints, and its
 *     identity metadata (`packageVersion`, `gitCommit`, `gitDirty`, `buildId`, `builtAt`) is
 *     internally consistent and agrees with package.json + the current git checkout when available.
 *     Optional `--require-clean-git` also rejects stamps recorded from a dirty tree.
 *  3. `lib/client.js` has `__ModuleLoader__.load` + `id: "dsh-superfish"` + `return module.exports`,
 *     is CJS (no ESM `export`), contains ZERO `node:sqlite`/`node:fs`/`node:child_process`,
 *     contains ZERO `@deepseek-ai/dsh-client-ui-primitives`, and preserves `sidebar.panellist` + `"superfish"`.
 *  4. `lib/index.js` is ESM and exports `apply` + `name`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { artifactFingerprints, sourceTreeFingerprint } from "./fingerprint.mjs";
import { readGitState, readPackageVersion, validateStampMetadata } from "./build-info.mjs";

const LIB = join(PLUGIN_DIR, "lib");
const STAMP_PATH = join(LIB, "build-stamp.json");
const ID = "dsh-superfish";
const failures = [];
const requireCleanGit = process.argv.includes("--require-clean-git");

function check(label, ok, detail = "") {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    const msg = `${label}${detail ? ` — ${detail}` : ""}`;
    failures.push(msg);
    console.error(`  ✗ ${msg}`);
  }
}

function sizeOf(p) {
  try {
    return statSync(p).size;
  } catch {
    return -1;
  }
}

console.log("[build-artifact-check]");

const hostPath = join(LIB, "index.js");
const clientPath = join(LIB, "client.js");
const dtsPath = join(LIB, "index.d.ts");
const corpusWorkerPath = join(LIB, "corpus-worker.js");
const stationWorkerPath = join(LIB, "station-worker.mjs");
const avatarWorkerPath = join(LIB, "avatar-worker-v2.mjs");
const avatarBridgePath = join(LIB, "avatar-bridge-mcp.mjs");
const avatarCanaryPath = join(LIB, "avatar-canary-adapter.mjs");
const avatarAclProbePath = join(LIB, "avatar-acl-probe.ps1");
const onboardingScannerPath = join(LIB, "host", "assets", "onboarding-scanner.mjs");
const workbuddyLinkPath = join(LIB, "host", "assets", "workbuddy-link.mjs");
const agentSessionBridgePath = join(LIB, "host", "assets", "agent-session-bridge.mjs");
const testExportsPath = join(LIB, "test-exports.js");

check("lib/index.js exists & non-empty", sizeOf(hostPath) > 0, `size=${sizeOf(hostPath)}`);
check("lib/client.js exists & non-empty", sizeOf(clientPath) > 0, `size=${sizeOf(clientPath)}`);
check("lib/index.d.ts exists & non-empty", sizeOf(dtsPath) > 0, `size=${sizeOf(dtsPath)}`);
check("lib/corpus-worker.js exists & non-empty", sizeOf(corpusWorkerPath) > 0, `size=${sizeOf(corpusWorkerPath)}`);
check("lib/station-worker.mjs exists & non-empty", sizeOf(stationWorkerPath) > 0, `size=${sizeOf(stationWorkerPath)}`);
check("lib/avatar-worker-v2.mjs exists & non-empty", sizeOf(avatarWorkerPath) > 0, `size=${sizeOf(avatarWorkerPath)}`);
check("lib/avatar-bridge-mcp.mjs exists & non-empty", sizeOf(avatarBridgePath) > 0, `size=${sizeOf(avatarBridgePath)}`);
check("lib/avatar-canary-adapter.mjs exists & non-empty", sizeOf(avatarCanaryPath) > 0, `size=${sizeOf(avatarCanaryPath)}`);
check("lib/avatar-acl-probe.ps1 exists & non-empty", sizeOf(avatarAclProbePath) > 0, `size=${sizeOf(avatarAclProbePath)}`);
check("lib/host/assets/onboarding-scanner.mjs exists & non-empty", sizeOf(onboardingScannerPath) > 0, `size=${sizeOf(onboardingScannerPath)}`);
check("lib/host/assets/workbuddy-link.mjs exists & non-empty", sizeOf(workbuddyLinkPath) > 0, `size=${sizeOf(workbuddyLinkPath)}`);
check("lib/host/assets/agent-session-bridge.mjs exists & non-empty", sizeOf(agentSessionBridgePath) > 0, `size=${sizeOf(agentSessionBridgePath)}`);
check("lib/test-exports.js (non-shipped test artifact) exists & non-empty", sizeOf(testExportsPath) > 0, `size=${sizeOf(testExportsPath)}`);

// The full shipped migration set (99 SQL files / 3 databases: control 83, memory 11, corpus 5). Every one of these MUST be present
// in `lib/migrations/` — a missing file silently degrades a fresh install to an older schema, so
// this list is part of the artifact fingerprint contract, not a convenience.
const requiredMigrations = [
  "migrations/control/0001_v21_control.sql",
  "migrations/control/0002_v22_project_governance.sql",
  "migrations/control/0003_v23_hardening.sql",
  "migrations/control/0004_v24_project_roles_and_steering.sql",
  "migrations/control/0005_v25_corpus_governance.sql",
  "migrations/control/0006_v25_memory_consolidate.sql",
  "migrations/control/0007_v26_perf_indexes.sql",
  "migrations/control/0008_v27_scorecard_governance.sql",
  "migrations/control/0009_v28_session_visibility.sql",
  "migrations/control/0010_v29_room_message_attachments.sql",
  "migrations/control/0011_v29_loop_closure.sql",
  "migrations/control/0012_v30_steering_delivery_honesty.sql",
  "migrations/control/0013_v31_kr_governance.sql",
  "migrations/control/0014_v31_patrol_followups.sql",
  "migrations/control/0015_v32_remote_station.sql",
  "migrations/control/0016_v33_membership_runtime.sql",
  "migrations/control/0017_v34_root_unbind_integrity.sql",
  "migrations/control/0018_v35_storage_perf_indexes.sql",
  "migrations/control/0019_v35_store_schema_adoption.sql",
  "migrations/control/0020_v36_delegations.sql",
  "migrations/control/0021_v37_tool_carrier_bot.sql",
  "migrations/control/0022_v37_tool_carrier_grants_audit.sql",
  "migrations/control/0023_v38_avatar_phase1.sql",
  "migrations/control/0024_v39_avatar_phase1b.sql",
  "migrations/control/0025_v40_companion_self.sql",
  "migrations/control/0026_v41_companion_action_capabilities.sql",
  "migrations/control/0027_v42_companion_attempts.sql",
  "migrations/control/0028_v43_companion_core_memory.sql",
  "migrations/control/0029_v44_companion_thread_summaries.sql",
  "migrations/control/0030_v45_companion_capability_registry.sql",
  "migrations/control/0031_v46_companion_record_validity.sql",
  "migrations/control/0032_v47_companion_capability_invocations.sql",
  "migrations/control/0033_v48_companion_capability_owner_confirm.sql",
  "migrations/control/0034_v49_companion_proposal_dismissals.sql",
  "migrations/control/0035_v50_companion_summary_auto_policy.sql",
  "migrations/control/0036_v51_companion_forgotten_messages.sql",
  "migrations/control/0037_v52_companion_self_taints.sql",
  "migrations/control/0038_v53_companion_summary_candidates.sql",
  "migrations/control/0039_v54_companion_self_suggestions.sql",
  "migrations/control/0040_v55_companion_forget_audit.sql",
  "migrations/control/0041_v56_companion_model_call_audit.sql",
  "migrations/control/0042_v57_companion_capability_grants.sql",
  "migrations/control/0043_v58_companion_capability_grant_requests.sql",
  "migrations/control/0044_v59_companion_purge.sql",
  "migrations/control/0045_v60_companion_autonomy.sql",
  "migrations/control/0046_v61_capability_approval_tickets.sql",
  "migrations/control/0047_v62_delivery_claims.sql",
  "migrations/control/0048_v63_lease_fencing_epoch.sql",
  "migrations/control/0049_v64_ai_tasks_attempts_lease.sql",
  "migrations/control/0050_v65_outbound_consume_and_revoke.sql",
  "migrations/control/0051_v66_legacy_open_grant_cutover.sql",
  "migrations/control/0052_v67_sample1_artifact_tables.sql",
  "migrations/control/0053_v68_sample2_forward_provisioning_tables.sql",
  "migrations/control/0054_v69_one_self_onboarding_tables.sql",
  "migrations/control/0055_v70_binding_epoch.sql",
  "migrations/control/0056_v71_session_ledger.sql",
  "migrations/control/0057_v72_orchestration_kernel.sql",
  "migrations/control/0058_v73_supervisor_units.sql",
  "migrations/control/0059_v74_supervisor_events.sql",
  "migrations/control/0060_v75_backup_catalog.sql",
  "migrations/control/0061_v76_external_path_registry.sql",
  "migrations/control/0062_v77_capability_catalog.sql",
  "migrations/control/0063_v78_capability_policy_audit.sql",
  "migrations/control/0064_v79_truth_provenance_tombstones.sql",
  "migrations/control/0065_v80_vault_study.sql",
  "migrations/control/0066_v81_partner_onboarding_saga.sql",
  "migrations/control/0067_v82_placement_preview_ledger.sql",
  "migrations/control/0068_v83_handoff_receipts.sql",
  "migrations/control/0069_v84_loop_guard_budget.sql",
  "migrations/control/0070_v85_ingest_batch_runs.sql",
  "migrations/control/0071_v86_ingest_batch_candidates.sql",
  "migrations/control/0072_v87_runtime_node_catalog.sql",
  "migrations/control/0073_v88_runtime_probe_log.sql",
  "migrations/control/0074_v89_self_focus_and_promises.sql",
  "migrations/control/0075_v90_self_attention_budget.sql",
  "migrations/control/0076_v91_n1_outcome_follow.sql",
  "migrations/control/0077_v92_n1_session_slot_guard.sql",
  "migrations/control/0078_v93_n1_execution_links.sql",
  "migrations/control/0079_v94_artifact_ledger.sql",
  "migrations/control/0080_v95_sidebar_session_notes.sql",
  "migrations/control/0081_v96_w24_path_roots.sql",
  "migrations/control/0082_v97_prompt_catalog.sql",
  "migrations/control/0083_v98_agent_links.sql",
  "migrations/memory/0001_v21_memory.sql",
  "migrations/memory/0002_v23_memory_hardening.sql",
  "migrations/memory/0003_v24_memory_sharing.sql",
  "migrations/memory/0004_v25_memory_provenance_vault_loc.sql",
  "migrations/memory/0005_v25_cognitive_graph.sql",
  "migrations/memory/0006_v26_perf_indexes.sql",
  "migrations/memory/0007_v29_admission_note_and_ai_delegation.sql",
  "migrations/memory/0008_v31_vault_trash.sql",
  "migrations/memory/0009_v35_mem_access_retention.sql",
  "migrations/memory/0010_v36_w24_truth_projection.sql",
  "migrations/memory/0011_v37_w3_partner_personal_memory.sql",
  "migrations/corpus/0001_v21_corpus.sql",
  "migrations/corpus/0003_v3_corpus_realtime_tiered.sql",
  "migrations/corpus/0004_v26_perf_indexes.sql",
  "migrations/corpus/0005_v35_tool_stats_json_guard.sql",
  "migrations/corpus/0006_v36_corpus_source_truncation_time_norm.sql",
];
// The build-artifact contract is exactly: 34 build outputs (33 shipped runtime + 1 non-shipped
// test-exports artifact) + 99 SQL migrations = 133 files.
// `lib/build-stamp.json` (the manifest) and source maps are build metadata rather than independently
// shipped runtime artifacts, so they stay outside this set. The generated tsconfig lives in the
// git-ignored `.tmp/` directory (it embeds machine-specific absolute `typeRoots`), never in `lib/`.
const requiredBuildArtifacts = [
  "index.js",
  "client.js",
  "index.d.ts",
  "corpus-worker.js",
  "station-worker.mjs",
  "avatar-worker-v2.mjs",
  "avatar-bridge-mcp.mjs",
  "avatar-canary-adapter.mjs",
  "avatar-acl-probe.ps1",
  "host/assets/onboarding-scanner.mjs",
  "host/assets/workbuddy-link.mjs",
  "host/assets/agent-session-bridge.mjs",
  "test-exports.js",
  "portrait-assets/m1-full-calm.webp",
  "portrait-assets/m1-chibi-calm.webp",
  "portrait-assets/m3-home-bg.webp",
  "portrait-assets/m4-onboarding.webp",
  "portrait-assets/logo-golden-whale.svg",
  "portrait-assets/r2-she-golden-master.webp",
  "portrait-assets/r2-she-golden-smile.webp",
  "portrait-assets/r2-she-golden-cutout.webp",
  "portrait-assets/r2-studio-seaside-bg.webp",
  "portrait-assets/r2-artwork-whale-v1.webp",
  "portrait-assets/r2-artwork-whale-v2.webp",
  "portrait-assets/r2-still-life-artbook.webp",
  "portrait-assets/c4-watercolor-lighthouse.webp",
  "portrait-assets/c4-watercolor-workshop.webp",
  "portrait-assets/c4-watercolor-window-tea.webp",
  "portrait-assets/c4-watercolor-sailboat.webp",
  "portrait-assets/c4-watercolor-field-notes.webp",
  "portrait-assets/c4-watercolor-arched-bridge.webp",
  "portrait-assets/she-loop-5s-seedance25-v1.mp4",
  "portrait-assets/she-react-smile-v1.mp4",
  "portrait-assets/she-react-listen-v1.mp4",
];
const requiredArtifacts = [...requiredBuildArtifacts, ...requiredMigrations];
check(
  "build-artifact manifest is complete (133 files: 34 build outputs + 99 SQL migrations)",
  requiredArtifacts.length === 133 && new Set(requiredArtifacts).size === 133,
  `manifest lists ${String(requiredArtifacts.length)} entries / ${String(new Set(requiredArtifacts).size)} unique`,
);
check(
  "shipped migration manifest is complete (99 SQL files)",
  requiredMigrations.length === 99,
  `expected 99 migrations, manifest lists ${String(requiredMigrations.length)}`,
);
for (const m of requiredMigrations) {
  check(`lib/${m} exists & non-empty`, sizeOf(join(LIB, m)) > 0);
}
for (const rel of requiredBuildArtifacts.filter((name) => name.startsWith("portrait-assets/"))) {
  check(`lib/${rel} exists & non-empty`, sizeOf(join(LIB, rel)) > 0);
}
check(
  "lib/portrait-assets/manifest.ts is not shipped as a static asset",
  !existsSync(join(LIB, "portrait-assets", "manifest.ts")),
);

// Guard against the opposite failure: a migration file that exists on disk but is missing from
// the manifest above (i.e. shipped without being fingerprint-checked).
{
  const onDisk = [];
  for (const db of ["control", "memory", "corpus"]) {
    const dir = join(LIB, "migrations", db);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith(".sql")) onDisk.push(`migrations/${db}/${entry}`);
    }
  }
  const listed = new Set(requiredMigrations);
  const unlisted = onDisk.filter((m) => !listed.has(m)).sort();
  check(
    "no un-listed SQL migration ships in lib/migrations/**",
    unlisted.length === 0,
    `unlisted: ${unlisted.join(", ")}`,
  );
  check(
    `lib/migrations/** holds exactly ${String(requiredMigrations.length)} SQL files`,
    onDisk.length === requiredMigrations.length,
    `on-disk=${String(onDisk.length)} manifest=${String(requiredMigrations.length)}`,
  );
}

const clientText = existsSync(clientPath) ? readFileSync(clientPath, "utf8") : "";
const hostText = existsSync(hostPath) ? readFileSync(hostPath, "utf8") : "";
const corpusWorkerText = existsSync(corpusWorkerPath) ? readFileSync(corpusWorkerPath, "utf8") : "";
const stationWorkerText = existsSync(stationWorkerPath) ? readFileSync(stationWorkerPath, "utf8") : "";
const avatarWorkerText = existsSync(avatarWorkerPath) ? readFileSync(avatarWorkerPath, "utf8") : "";
const avatarBridgeText = existsSync(avatarBridgePath) ? readFileSync(avatarBridgePath, "utf8") : "";
const avatarCanaryText = existsSync(avatarCanaryPath) ? readFileSync(avatarCanaryPath, "utf8") : "";
const avatarAclProbeBuf = existsSync(avatarAclProbePath) ? readFileSync(avatarAclProbePath) : Buffer.alloc(0);
const avatarAclProbeText = avatarAclProbeBuf.toString("utf8");
const onboardingScannerText = existsSync(onboardingScannerPath) ? readFileSync(onboardingScannerPath, "utf8") : "";
const workbuddyLinkText = existsSync(workbuddyLinkPath) ? readFileSync(workbuddyLinkPath, "utf8") : "";
const agentSessionBridgeText = existsSync(agentSessionBridgePath) ? readFileSync(agentSessionBridgePath, "utf8") : "";
const testExportsText = existsSync(testExportsPath) ? readFileSync(testExportsPath, "utf8") : "";
const dtsText = existsSync(dtsPath) ? readFileSync(dtsPath, "utf8") : "";

check(
  "client bundle carries __ModuleLoader__ envelope",
  clientText.includes("window.__ModuleLoader__.load")
    && clientText.includes(`id: "${ID}"`)
    && clientText.includes("return module.exports"),
);
check(
  "avatar-bridge-mcp asset is standalone ESM with deferred-only tool + JSON-RPC protocol",
  /\bexport\b/.test(avatarBridgeText)
  && avatarBridgeText.includes("AVATAR_BRIDGE_MCP_VERSION")
  && avatarBridgeText.includes("ask_local")
  && avatarBridgeText.includes("status: \"deferred\"")
  && avatarBridgeText.includes("bridgeManifestHash")
  && !/from\s+["']\.\.?\//.test(avatarBridgeText),
);
check(
  "avatar-canary-adapter asset is standalone ESM with real-adapter exports + canary marker",
  /\bexport\b/.test(avatarCanaryText)
  && avatarCanaryText.includes("SF_AVATAR_CANARY_OK")
  && avatarCanaryText.includes("mcp__ask_local__ask_local")
  && !/from\s+["']\.\.?\//.test(avatarCanaryText),
);
check(
  "avatar-acl-probe asset is the UTF-8 BOM read-only NTFS ACL probe (PowerShell 5.1 safe)",
  avatarAclProbeBuf.length > 0
  && avatarAclProbeBuf[0] === 0xef && avatarAclProbeBuf[1] === 0xbb && avatarAclProbeBuf[2] === 0xbf
  && avatarAclProbeText.includes("Read-only NTFS ACL probe")
  && avatarAclProbeText.includes("AllowedSid")
  && avatarAclProbeText.includes("reasonCodes")
  && avatarAclProbeText.includes("unverifiable")
  && !avatarAclProbeText.includes("Set-Acl")
  && !avatarAclProbeText.includes("icacls"),
);
check(
  "client bundle is CJS factory (no top-level ESM export)",
  !/^\s*export\s+/m.test(clientText),
);
check(
  "client bundle preserves sidebar.panellist + superfish key",
  clientText.includes("sidebar.panellist") && /["']superfish["']/.test(clientText),
);
check(
  "client bundle has ZERO node:sqlite / fs / child_process / worker_threads / crypto / http imports",
  !/["']node:(sqlite|fs|child_process|worker_threads|crypto|http)["']/.test(clientText),
  "Node builtin leaked into browser bundle",
);
check(
  "client bundle has ZERO @deepseek-ai/dsh-client-ui-primitives imports",
  !clientText.includes("@deepseek-ai/dsh-client-ui-primitives"),
  "Forbidden private DSH UI primitives package referenced",
);
check(
  "host bundle is ESM exporting apply and name",
  /\bexport\b/.test(hostText) && hostText.includes("apply") && hostText.includes("name"),
);
check(
  "corpus-worker bundle is ESM exporting protocol version",
  /\bexport\b/.test(corpusWorkerText) && corpusWorkerText.includes("CORPUS_WORKER_PROTOCOL_VERSION"),
);
check(
  "station-worker asset is the standalone thin worker (ESM protocol + version exports)",
  /\bexport\b/.test(stationWorkerText)
    && stationWorkerText.includes("WORKER_PROTOCOL")
    && stationWorkerText.includes("WORKER_VERSION")
    && !stationWorkerText.includes("from \"../")
    && !stationWorkerText.includes("from '../"),
);
check(
  "avatar-worker-v2 asset is standalone ESM with protocol 2/version/capability exports",
  /\bexport\b/.test(avatarWorkerText)
  && avatarWorkerText.includes("AVATAR_WORKER_PROTOCOL_VERSION")
  && avatarWorkerText.includes("AVATAR_WORKER_V2_VERSION")
  && avatarWorkerText.includes("AVATAR_WORKER_CAPABILITIES")
  && !avatarWorkerText.includes("from \"../")
  && !avatarWorkerText.includes("from '../"),
);
check(
  "onboarding-scanner asset is standalone worker ESM exporting scanOnboardingSessions",
  /\bexport\b/.test(onboardingScannerText)
  && onboardingScannerText.includes("scanOnboardingSessions")
  && onboardingScannerText.includes("worker_threads"),
);
check(
  "workbuddy-link asset is standalone MCP stdio server exporting the four connector tools",
  workbuddyLinkText.includes("workbuddy_pair")
  && workbuddyLinkText.includes("workbuddy_claim")
  && workbuddyLinkText.includes("workbuddy_reply")
  && workbuddyLinkText.includes("workbuddy_status")
  && !/from\s+["']\.\.?\//.test(workbuddyLinkText),
);
check(
  "agent-session-bridge asset is standalone MCP stdio server exporting the four bridge tools for antigravity/zcode",
  agentSessionBridgeText.includes("bridge_pair")
  && agentSessionBridgeText.includes("bridge_claim")
  && agentSessionBridgeText.includes("bridge_reply")
  && agentSessionBridgeText.includes("bridge_status")
  && agentSessionBridgeText.includes("--app")
  && agentSessionBridgeText.includes("antigravity")
  && agentSessionBridgeText.includes("zcode")
  && !/from\s+["']\.\.?\//.test(agentSessionBridgeText),
);

check(
  "lib/tsconfig.build.json is not generated (machine-specific paths stay in git-ignored .tmp/)",
  !existsSync(join(LIB, "tsconfig.build.json")),
  "legacy lib/tsconfig.build.json found",
);
{
  // Never ship build-machine roots or user-specific paths in the published bundles.
  // Keep the marker list assembled from fragments so this checker's own source stays clean.
  const machineSpecific = new RegExp(
    [
      "(?<![A-Za-z0-9_])I:[\\\\/]+app[\\\\/]",
      "DSH-Home",
      "dsh-build",
      "[\\\\/]worktrees[\\\\/]",
      "superfish" + "-工作区",
      "codex" + "项目空间",
      "MOGA" + "-src",
      "superfish" + "-desktop-lab",
      "155" + "96",
    ].join("|"),
  );
  const shipped = [
    ["lib/index.js", hostText],
    ["lib/client.js", clientText],
    ["lib/index.d.ts", dtsText],
    ["lib/corpus-worker.js", corpusWorkerText],
  ["lib/station-worker.mjs", stationWorkerText],
    ["lib/avatar-worker-v2.mjs", avatarWorkerText],
    ["lib/avatar-bridge-mcp.mjs", avatarBridgeText],
    ["lib/avatar-canary-adapter.mjs", avatarCanaryText],
    ["lib/avatar-acl-probe.ps1", avatarAclProbeText],
    ["lib/host/assets/workbuddy-link.mjs", workbuddyLinkText],
    ["lib/host/assets/agent-session-bridge.mjs", agentSessionBridgeText],
    ["lib/test-exports.js", testExportsText],
  ];
  const leaked = shipped
    .filter(([, text]) => machineSpecific.test(text))
    .map(([name]) => name);
  check(
    "build artifacts contain no build-machine paths or personal roots",
    leaked.length === 0,
    `leaked: ${leaked.join(", ")}`,
  );
}

// Verify build-stamp.json freshness
if (!existsSync(STAMP_PATH)) {
  check("lib/build-stamp.json exists", false, "missing build-stamp.json");
} else {
  const stamp = JSON.parse(readFileSync(STAMP_PATH, "utf8"));
  const packageVersion = readPackageVersion(PLUGIN_DIR);
  const gitState = readGitState(PLUGIN_DIR);
  const metadataIssues = validateStampMetadata(stamp, {
    packageVersion,
    gitHead: gitState.head,
    gitDirty: gitState.dirty,
    requireCleanGit,
  });
  check(
    "build-stamp identity metadata matches package.json + git checkout + buildId rule",
    metadataIssues.length === 0,
    metadataIssues.join("; "),
  );
  const currentSrc = sourceTreeFingerprint(PLUGIN_DIR);
  check(
    "build-stamp src SHA-256 matches current src/**",
    stamp.src?.sha256 === currentSrc.sha256,
    `stamp=${stamp.src?.sha256?.slice(0, 12)} current=${currentSrc.sha256.slice(0, 12)}`,
  );
  check(
    "build-stamp src file count & byte total match current src/**",
    stamp.src?.files === currentSrc.files && stamp.src?.bytes === currentSrc.bytes,
    `stamp=${String(stamp.src?.files)}f/${String(stamp.src?.bytes)}B current=${currentSrc.files}f/${currentSrc.bytes}B`,
  );
  const stampedArtifacts =
    stamp.artifacts && typeof stamp.artifacts === "object" && !Array.isArray(stamp.artifacts)
      ? stamp.artifacts
      : {};
  const stampedKeys = Object.keys(stampedArtifacts);
  const expectedSet = new Set(requiredArtifacts);
  const missingArtifacts = requiredArtifacts.filter(
    (name) => !Object.prototype.hasOwnProperty.call(stampedArtifacts, name),
  );
  const unexpectedArtifacts = stampedKeys.filter((name) => !expectedSet.has(name)).sort();
  check(
    `build-stamp artifact manifest equals the full ${requiredArtifacts.length}-file build-artifact set`,
    missingArtifacts.length === 0 && unexpectedArtifacts.length === 0 && stampedKeys.length === requiredArtifacts.length,
    `missing=[${missingArtifacts.join(", ")}] unexpected=[${unexpectedArtifacts.join(", ")}] stamped=${String(stampedKeys.length)}`,
  );
  const currentArtifacts = artifactFingerprints(LIB, requiredArtifacts);
  check(
  "build-stamp artifact manifest includes station-worker.mjs",
  Object.prototype.hasOwnProperty.call(stampedArtifacts, "station-worker.mjs"),
);
check(
  "build-stamp artifact manifest includes avatar-worker-v2.mjs",
  Object.prototype.hasOwnProperty.call(stampedArtifacts, "avatar-worker-v2.mjs"),
);
check(
  "build-stamp artifact manifest includes avatar-bridge-mcp.mjs",
  Object.prototype.hasOwnProperty.call(stampedArtifacts, "avatar-bridge-mcp.mjs"),
);
check(
  "build-stamp artifact manifest includes avatar-canary-adapter.mjs",
  Object.prototype.hasOwnProperty.call(stampedArtifacts, "avatar-canary-adapter.mjs"),
);
check(
  "build-stamp artifact manifest includes avatar-acl-probe.ps1",
  Object.prototype.hasOwnProperty.call(stampedArtifacts, "avatar-acl-probe.ps1"),
);
  for (const name of requiredArtifacts) {
    const expectedSha = stampedArtifacts[name];
    check(
      `artifact fingerprint matches: lib/${name}`,
      typeof expectedSha === "string" && expectedSha.length === 64 && currentArtifacts[name] === expectedSha,
    );
  }
}

if (failures.length > 0) {
  console.error(`\nbuild-artifact-check FAILED (${failures.length} issues)`);
  process.exit(1);
}
console.log("build-artifact-check PASS");
