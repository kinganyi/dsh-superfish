#!/usr/bin/env node
/**
 * Deterministic property / failure-injection matrix gate (`scripts/verify-property-matrix.mjs`).
 *
 * ADR-3 (Y-04): a zero-dependency, fully deterministic property gate. No external dependency or
 * network is used; pseudo-random sequences come from an inline mulberry32 PRNG with fixed seeds
 * and exhaustive enumerations. The gate runs the SAME file on the system Node and the DSH
 * Electron Node via `verify-all.mjs`.
 *
 * Groups (the task's 6 property domains):
 *   policy      six-layer policy: fail-closed default, normalized matching, explicit-deny
 *               precedence, L4 restricted tier, L5 human gate matrix, four-slot attribution.
 *   path        path-utils: traversal detection, Windows drive/UNC/extended paths, kind-preserving
 *               normalization, segment-boundary-safe prefixes, allowedPaths fail-closed matrix.
 *   delegation  ADR-2 delegation / wake state machine: exhaustive 8x8 transition matrix, dependency
 *               satisfaction idempotency, store-level idempotent create / transition / wakeup,
 *               single-open-slot invariant, stale-delivering boot recovery, budget ceiling.
 *   kr          KR multi-delivery / reject / withdraw / accept model: pure evidence evaluation
 *               (incl. minValidDeliveries > 1) and seeded engine operation sequences with the
 *               pending_acceptance / rework / active / achieved invariants and human gates.
 *   memory      memory-scope isolation: exhaustive + seeded inputs, session: placeholders never
 *               usable as BOT scopes, explicit project/session scopes, AI kind/decay allowlists.
 *   adapter     dsh-adapter filtering: SuperFish self-referential user messages (msg_sf_* ids,
 *               sf-* rpcIds, [SuperFish / 【SuperFish text) are skipped; ordinary user text still
 *               ingests; private-library tool results, cross-round call memos and unknown-tool
 *               sensitive payloads are fail-closed.
 *
 * Every property group runs positive controls (must pass) AND is proven capable of failing:
 * by default the gate copies the repo (src + lib) into an isolated temp directory once for an
 * unmutated control and once per single-point mutation, spawns `node <copy>/scripts/
 * verify-property-matrix.mjs --groups <group> --no-self-proof`, requires the control exit 0 and
 * each mutant exit non-zero with `FAIL <group>` in its output. The real worktree is never mutated;
 * engine/store tests use temporary dataDir only. `--no-self-proof` and `--groups <csv>` exist for
 * fast local debugging and for those child runs.
 *
 * CLI:
 *   node scripts/verify-property-matrix.mjs                 # all groups + mutation self-proof
 *   node scripts/verify-property-matrix.mjs --no-self-proof # property groups only
 *   node scripts/verify-property-matrix.mjs --groups policy,path --no-self-proof
 *   node scripts/verify-property-matrix.mjs --help
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule, parseCliArgs } from "./lib/cli.mjs";
import { PLUGIN_DIR } from "./toolchain.mjs";

const GROUPS = ["policy", "path", "delegation", "kr", "memory", "adapter"];
const SELF = fileURLToPath(import.meta.url);
const NOW = "2026-12-20T00:00:00.000Z";

function usage() {
  return [
    "Usage: node scripts/verify-property-matrix.mjs [options]",
    "",
    "  --groups <csv>    run only the named property groups (subset diagnostic; self-proof skipped",
    "                    unless --self-proof is also passed)",
    "  --no-self-proof   skip the isolated-copy single-point mutation proof",
    "  --self-proof      force the mutation self-proof even for a --groups subset",
    "  --help            show this help",
    `  groups: ${GROUPS.join(", ")}`,
  ].join("\n");
}

const CLI_SPEC = {
  groups: { type: "string" },
  "no-self-proof": { type: "boolean" },
  "self-proof": { type: "boolean" },
  help: { type: "boolean", alias: "-h" },
};

function parseArgs(argv) {
  const parsed = parseCliArgs(argv, CLI_SPEC);
  if (!parsed.ok) {
    console.error(`verify-property-matrix: ${parsed.error.message}`);
    process.exit(2);
  }
  const values = parsed.values;
  if (values["self-proof"] && values["no-self-proof"]) {
    console.error("verify-property-matrix: --self-proof cannot be combined with --no-self-proof");
    process.exit(2);
  }
  const opts = { groups: null, selfProof: null, help: values.help };
  if (values["self-proof"]) opts.selfProof = true;
  else if (values["no-self-proof"]) opts.selfProof = false;
  if (parsed.provided.includes("groups")) {
    const value = values.groups;
    if (typeof value !== "string" || !value.trim()) {
      console.error("verify-property-matrix: --groups needs a non-empty comma list");
      process.exit(2);
    }
    const names = value.split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = names.filter((n) => !GROUPS.includes(n));
    if (unknown.length > 0 || names.length === 0) {
      console.error(`verify-property-matrix: unknown/empty group(s): ${unknown.join(", ") || "(none)"}; valid: ${GROUPS.join(", ")}`);
      process.exit(2);
    }
    opts.groups = [...new Set(names)];
  }
  return opts;
}

// ── Deterministic PRNG (inline; zero dependency) ────────────────────────────────────────────
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── Assertion + group bookkeeping ────────────────────────────────────────────────────────────
const state = { assertions: 0, groups: [] };

function check(cond, msg) {
  state.assertions += 1;
  if (!cond) throw new Error(msg || "expected truthy");
}

function eq(actual, expected, msg) {
  state.assertions += 1;
  if (msg === undefined) assert.deepEqual(actual, expected);
  else assert.deepEqual(actual, expected, msg);
}

function expectOk(res, label) {
  state.assertions += 1;
  if (!res || res.ok !== true) {
    throw new Error(`${label}: expected ok, got ${res && res.code}: ${res && res.message}`);
  }
  return res.data;
}

function safeRm(dir) {
  for (let i = 0; i < 6; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
      return true;
    } catch {
      /* Windows may briefly hold sqlite/worker handles; best effort. */
    }
  }
  return false;
}

// ── Load the built host artifact (same artifact the real DSH host loads) ─────────────────────
const host = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
// Pure domain helpers that are not part of the host export surface are loaded from source
// (Node >= 24.22 native type stripping — works in both system Node and DSH Electron Node).
const delegDomain = await import(pathToFileURL(join(PLUGIN_DIR, "src", "domain", "delegations.ts")).href);
const policyDomain = await import(pathToFileURL(join(PLUGIN_DIR, "src", "domain", "executors-policy.ts")).href);
const krDomain = await import(pathToFileURL(join(PLUGIN_DIR, "src", "domain", "kr-governance.ts")).href);

const {
  evaluateSixLayerPolicy,
  policyVeto,
  validateAttributionEnvelope,
} = (() => ({
  evaluateSixLayerPolicy: host.evaluateSixLayerPolicy,
  policyVeto: host.policyVeto,
  validateAttributionEnvelope: policyDomain.validateAttributionEnvelope,
}))();

// ── Shared policy helpers ────────────────────────────────────────────────────────────────────
function mkPolicy(over = {}) {
  return {
    policyId: "pol_default",
    subjectKind: "bot",
    subjectId: "*",
    capability: "*",
    scopeKind: "global",
    scopeId: "*",
    effect: "allow",
    constraints: {},
    grantedBy: "owner",
    grantedAt: NOW,
    expiresAt: null,
    revokedAt: null,
    reason: null,
    ...over,
  };
}

function evalPolicy(policies, input) {
  return evaluateSixLayerPolicy(policies, {
    nowIso: NOW,
    scopeKind: "project",
    scopeId: "proj_a",
    ...input,
  });
}

function canonicalCapForTest(s) {
  return String(s).replace(/[\s\u0000-\u001f\u007f]+/g, "").toLowerCase();
}

// ── Group: policy (six-layer + attribution four-slot) ────────────────────────────────────────
async function groupPolicy() {
  const gated = [...host.HUMAN_GATED_CAPABILITIES];
  check(gated.length >= 11, `expected >= 11 human-gated capabilities, got ${gated.length}`);
  for (const cap of ["function.publish", "function.criteria.approve", "policy.manage", "executor.outbound", "channel.send", "publish.external", "memory.forget", "mem_admission.admit"]) {
    check(gated.includes(cap), `human-gated capability missing: ${cap}`);
  }

  const base = { actorKind: "bot", actorId: "bot_alpha", capability: "project.read", scopeKind: "project", scopeId: "proj_a" };

  // 1. Default deny for every non-human actor kind when no policy exists.
  for (const actorKind of ["bot", "worker", "plugin", "panel", "citizen", "principal"]) {
    const v = evalPolicy([], { ...base, actorKind, actorId: `${actorKind}_1` });
    eq(v.allowed, false, `default-deny must reject ${actorKind}`);
    eq(v.layer, "L3_grant_match", `default-deny layer for ${actorKind}`);
    eq(v.requiresHumanGate, false);
  }

  // 2. A scoped allow grants only its exact subject/capability/scope (no wildcard leak).
  const allowBot = mkPolicy({
    policyId: "pol_allow_bot", subjectKind: "bot", subjectId: "bot_alpha",
    capability: "project.read", scopeKind: "project", scopeId: "proj_a",
  });
  let v = evalPolicy([allowBot], base);
  eq(v.allowed, true, "matching allow must pass");
  eq(v.layer, "L6_allowed_audited");
  eq(v.matchedPolicyId, "pol_allow_bot");
  for (const mismatch of [
    { actorId: "bot_beta" }, { actorKind: "worker", actorId: "bot_alpha" },
    { capability: "project.write" }, { capability: "project.read2" },
    { scopeKind: "stream" }, { scopeId: "proj_b" },
  ]) {
    const m = evalPolicy([allowBot], { ...base, ...mismatch });
    eq(m.allowed, false, `scoped allow must not leak to ${JSON.stringify(mismatch)}`);
    eq(m.layer, "L3_grant_match");
  }

  const wildcard = mkPolicy({ policyId: "pol_wild", subjectKind: "*", subjectId: "*", capability: "*", scopeKind: "*", scopeId: "*" });
  v = evalPolicy([wildcard], base);
  eq(v.allowed, true, "wildcard allow matches");
  eq(v.matchedPolicyId, "pol_wild");

  // 3. Normalization: whitespace/casing/control chars on BOTH input and policy cannot evade a grant or deny.
  const obfInput = { actorKind: " BOT ", actorId: "  BOT_ALPHA  ", capability: " Project . Read ", scopeKind: " PROJECT ", scopeId: " PROJ_A " };
  v = evalPolicy([allowBot], obfInput);
  eq(v.allowed, true, "obfuscated input must still match canonical allow");
  eq(v.matchedPolicyId, "pol_allow_bot");
  const obfAllow = mkPolicy({
    policyId: "pol_obf_allow", subjectKind: " BOT ", subjectId: " Bot_Alpha ",
    capability: " PROJECT . READ ", scopeKind: " PROJECT ", scopeId: " Proj_A ",
  });
  eq(evalPolicy([obfAllow], base).allowed, true, "obfuscated policy must still match canonical input");

  const denyCanon = mkPolicy({
    policyId: "pol_deny", effect: "deny", subjectKind: "bot", subjectId: "bot_alpha",
    capability: "project.read", scopeKind: "project", scopeId: "proj_a",
  });
  for (const [order, label] of [[[allowBot, denyCanon], "allow,deny"], [[denyCanon, allowBot], "deny,allow"]]) {
    const d = evalPolicy(order, base);
    eq(d.allowed, false, `explicit deny must override allow regardless of order (${label})`);
    eq(d.layer, "L2_explicit_deny");
    eq(d.matchedPolicyId, "pol_deny");
    eq(d.requiresHumanGate, false);
  }
  const denyObf = mkPolicy({
    policyId: "pol_deny_obf", effect: "deny", subjectKind: " BOT ", subjectId: " Bot_Alpha ",
    capability: " PROJECT . READ ", scopeKind: " PROJECT ", scopeId: " Proj_A ",
  });
  const dobf = evalPolicy([allowBot, denyObf], base);
  eq(dobf.allowed, false, "obfuscated deny must still override canonical allow");
  eq(dobf.layer, "L2_explicit_deny");
  eq(dobf.matchedPolicyId, "pol_deny_obf");
  const denyTab = mkPolicy({ policyId: "pol_deny_tab", effect: "deny", subjectId: "bot_alpha", capability: "project.\tread" });
  eq(evalPolicy([allowBot, denyTab], base).layer, "L2_explicit_deny", "control chars in capability must not bypass deny");
  const denyUpper = mkPolicy({ policyId: "pol_deny_upper", effect: "deny", subjectId: "bot_alpha", capability: "PROJECT.READ" });
  eq(evalPolicy([allowBot, denyUpper], base).layer, "L2_explicit_deny", "uppercase capability must not bypass deny");

  // Human owner: implicit allow, still bound by explicit deny and normalization.
  const humanBase = { actorKind: "human", actorId: "owner", capability: "project.read", scopeKind: "project", scopeId: "proj_a" };
  eq(evalPolicy([], humanBase).allowed, true, "verified human owner has implicit local allow");
  eq(evalPolicy([], humanBase).layer, "L6_allowed_audited");
  eq(evalPolicy([], { ...humanBase, actorId: "human:owner" }).allowed, true, "human:owner alias is the same human");
  const denyHuman = mkPolicy({ policyId: "pol_deny_human", effect: "deny", subjectKind: "principal", subjectId: "human:owner", capability: "project.read", scopeKind: "global", scopeId: "*" });
  const dh = evalPolicy([allowBot, humanBase && mkPolicy({ policyId: "pol_allow_h", subjectKind: "human", subjectId: "owner", capability: "project.read" }), denyHuman], humanBase);
  eq(dh.allowed, false, "explicit deny must override human implicit allow");
  eq(dh.layer, "L2_explicit_deny");
  eq(dh.matchedPolicyId, "pol_deny_human");

  // 4. policyVeto identity checks.
  eq(policyVeto([], { ...base, actorId: "   " }).layer, "L1_identity", "blank actorId is L1");
  eq(policyVeto([], { ...base, capability: "   " }).layer, "L1_identity", "blank capability is L1");
  eq(policyVeto([], { ...base, actorId: "human:owner" }).layer, "L1_identity", "non-human with human: prefix is L1");
  eq(policyVeto([], { ...base, actorKind: "human", actorId: "human:owner" }), null, "verified human:owner is not vetoed");
  eq(policyVeto([], base), null, "bot without deny is not vetoed");

  // 5. Expired / revoked / unparseable-expiry policies are inactive (fail closed).
  const allowScoped = mkPolicy({ policyId: "pol_exp", subjectId: "bot_alpha", capability: "project.read", scopeKind: "project", scopeId: "proj_a" });
  eq(evalPolicy([{ ...allowScoped, expiresAt: "2026-12-19T23:59:59.000Z" }], base).allowed, false, "expired allow is inactive");
  eq(evalPolicy([{ ...allowScoped, revokedAt: NOW }], base).allowed, false, "revoked allow is inactive");
  eq(evalPolicy([{ ...allowScoped, expiresAt: "not-a-date" }], base).allowed, false, "unparseable expiry fails closed");
  eq(evalPolicy([{ ...allowScoped, expiresAt: "2026-12-21T00:00:00.000Z" }], base).allowed, true, "future expiry still active");
  const baseWithNow = { ...base, nowIso: NOW };
  eq(policyVeto([{ ...allowScoped, effect: "deny", expiresAt: "2026-12-19T23:59:59.000Z" }], baseWithNow), null, "expired deny does not veto");
  eq(policyVeto([{ ...allowScoped, effect: "deny", revokedAt: NOW }], baseWithNow), null, "revoked deny does not veto");

  // 6. L5 human gate matrix: EVERY gated capability, every non-true approval flag, human + allow-bot + bare bot.
  const botAllowAll = mkPolicy({ policyId: "pol_bot_all", subjectKind: "bot", subjectId: "*", capability: "*" });
  const humanAllowAll = mkPolicy({ policyId: "pol_human_all", subjectKind: "human", subjectId: "*", capability: "*" });
  for (const cap of gated) {
    for (const flag of [undefined, false, 0, "true", 1, null]) {
      const vb = evalPolicy([botAllowAll], { ...base, capability: cap, humanApprovalVerified: flag });
      eq(vb.allowed, false, `${cap}: bot must not pass L5 with flag ${String(flag)}`);
      eq(vb.layer, "L5_outbound_human_gate");
      eq(vb.requiresHumanGate, true);
      const vh = evalPolicy([humanAllowAll], { ...humanBase, capability: cap, humanApprovalVerified: flag });
      eq(vh.allowed, false, `${cap}: human must not pass L5 with flag ${String(flag)}`);
      eq(vh.layer, "L5_outbound_human_gate");
      eq(vh.requiresHumanGate, true);
    }
    const obfCap = cap.toUpperCase().split(".").join(" . ");
    eq(evalPolicy([botAllowAll], { ...base, capability: obfCap }).layer, "L5_outbound_human_gate", `${cap}: obfuscated capability must still hit L5`);
    const vHumanOk = evalPolicy([], { ...humanBase, capability: cap, humanApprovalVerified: true });
    eq(vHumanOk.allowed, true, `${cap}: verified human approval passes`);
    eq(vHumanOk.layer, "L6_allowed_audited");
    const vBotBare = evalPolicy([], { ...base, capability: cap, humanApprovalVerified: true });
    eq(vBotBare.allowed, false, `${cap}: approved bot still needs an explicit allow grant`);
    eq(vBotBare.layer, "L3_grant_match");
    const vBotGrant = evalPolicy([botAllowAll], { ...base, capability: cap, humanApprovalVerified: true });
    eq(vBotGrant.allowed, true, `${cap}: approved bot + grant passes`);
    eq(vBotGrant.layer, "L6_allowed_audited");
  }

  // 7. L4 restricted tier: every mutating/exec capability shape is blocked even with approval; reads pass.
  for (const cap of ["executor.dispatch", "executor.outbound", "memory.write", "project.admin", "project.delete", "channel.send", "memory.forget", "function.publish"]) {
    const vr = evalPolicy([botAllowAll], { ...base, capability: cap, capabilityTier: "restricted", humanApprovalVerified: true });
    eq(vr.allowed, false, `${cap}: restricted tier must block mutating capability`);
    eq(vr.layer, "L4_capability_tier");
    eq(vr.requiresHumanGate, false);
  }
  const vRead = evalPolicy([botAllowAll], { ...base, capability: "project.read", capabilityTier: " RESTRICTED " });
  eq(vRead.allowed, true, "restricted tier only blocks mutating/exec capabilities");

  // 8. Structured constraints: requireReason, maxScopeDepth, allowedPaths fail-closed.
  const reqReason = mkPolicy({ policyId: "pol_reason", constraints: { requireReason: true } });
  eq(evalPolicy([reqReason], base).allowed, false, "requireReason without reason is denied");
  eq(evalPolicy([reqReason], { ...base, reason: "audit trail" }).allowed, true, "requireReason with reason passes");
  const depth = mkPolicy({ policyId: "pol_depth", constraints: { maxScopeDepth: 3 } });
  eq(evalPolicy([depth], { ...base, targetPath: "C:/a/b" }).allowed, true, "depth 3 within maxScopeDepth 3");
  eq(evalPolicy([depth], { ...base, targetPath: "C:/a/b/c" }).allowed, false, "depth 4 exceeds maxScopeDepth 3");
  eq(evalPolicy([depth], { ...base, targetPath: "/src/safe/deep/file" }).allowed, false, "posix depth 4 exceeds 3");
  eq(evalPolicy([depth], { ...base, scopeDepth: 2 }).allowed, true, "explicit scopeDepth 2 passes");
  eq(evalPolicy([depth], { ...base, scopeDepth: 5 }).allowed, false, "explicit scopeDepth 5 denied");
  for (const bad of [[], ["   ", ".."], "C:/a"]) {
    const p = mkPolicy({ policyId: "pol_badpaths", constraints: { allowedPaths: bad } });
    eq(evalPolicy([p], { ...base, targetPath: "C:/a/file" }).allowed, false, `invalid allowedPaths must fail closed: ${JSON.stringify(bad)}`);
  }
  const wildPaths = mkPolicy({ policyId: "pol_wildpaths", constraints: { allowedPaths: ["*"] } });
  eq(evalPolicy([wildPaths], { ...base }).allowed, false, "wildcard allowedPaths still requires a targetPath");
  eq(evalPolicy([wildPaths], { ...base, targetPath: "C:/any/file" }).allowed, true, "wildcard allowedPaths allows any provided target");

  // 9. Four-slot attribution envelope (actorId / onBehalfOf / recordedBy / delegationRef) exhaustive 16-subset grid.
  const slots = ["actorId", "onBehalfOf", "recordedBy", "delegationRef"];
  for (let mask = 0; mask < 16; mask += 1) {
    const env = { actorKind: "human" };
    slots.forEach((slot, bit) => { env[slot] = (mask & (1 << bit)) !== 0 ? "v" : ""; });
    const spec = validateAttributionEnvelope(env, { requireAllFourSlots: true });
    eq(spec.ok, mask === 15, `requireAllFourSlots must accept exactly the full 4-slot set (mask=${mask})`);
    if (mask !== 15) check(Array.isArray(spec.missingSlots) && spec.missingSlots.length > 0, "missingSlots must list the missing cells");
    const normal = validateAttributionEnvelope(env, { requireAllFourSlots: false });
    eq(normal.ok, (mask & 0b0101) === 0b0101, `non-strict envelope requires actorId+recordedBy (mask=${mask})`);
  }
  eq(validateAttributionEnvelope(null, { requireAllFourSlots: true }).ok, false);
  eq(validateAttributionEnvelope(undefined, { requireAllFourSlots: false }).ok, false);
  const full = { actorKind: "bot", actorId: "human:spoof", onBehalfOf: "x", recordedBy: "x", delegationRef: "x" };
  eq(validateAttributionEnvelope(full, { requireAllFourSlots: true }).ok, false, "non-human human: prefix must fail even with all 4 slots");
  eq(validateAttributionEnvelope({ ...full, actorKind: "human" }, { requireAllFourSlots: true }).ok, true, "human human:owner identity is allowed");
  eq(validateAttributionEnvelope({ actorKind: "bot", actorId: "bot_x", onBehalfOf: "  ", recordedBy: "tool:x", delegationRef: "  " }, { requireAllFourSlots: true }).missingSlots, ["onBehalfOf", "delegationRef"], "whitespace-only cells count as missing");

  // 10. Seeded random scenarios: adding a matching (obfuscated) deny always wins; determinism; layer invariants.
  const rng = mulberry32(0x51a7c0de);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  for (let i = 0; i < 120; i += 1) {
    const actorKind = pick(["human", "bot", "worker", "plugin", "panel", "principal"]);
    const actorId = actorKind === "human" ? pick(["owner", "human:owner", "alice"]) : pick(["bot_a", "bot_b", "worker_x", "plugin_1"]);
    const capability = pick(["project.read", "project.write", "executor.dispatch", "executor.outbound", "channel.send", "memory.forget", "function.publish", "mem_admission.admit", "policy.manage", "memory.allocate"]);
    const scopeId = pick(["proj_a", "proj_b"]);
    const humanApprovalVerified = rng() < 0.2 ? true : (rng() < 0.5 ? false : undefined);
    const capabilityTier = rng() < 0.25 ? "restricted" : "local";
    const input = { actorKind, actorId, capability, scopeKind: "project", scopeId, capabilityTier, humanApprovalVerified };
    const allowPolicies = rng() < 0.5 ? [mkPolicy({ policyId: `pol_rand_allow_${i}`, subjectKind: rng() < 0.5 ? actorKind : "*", subjectId: "*", capability: rng() < 0.5 ? "*" : capability })] : [];
    const v0 = evalPolicy(allowPolicies, input);
    eq(evalPolicy(allowPolicies, input), v0, `random[${i}] determinism`);
    eq(evalPolicy([...allowPolicies].reverse(), input).layer, v0.layer, `random[${i}] layer independent of allow order`);
    eq(v0.allowed, v0.layer === "L6_allowed_audited", `random[${i}] only L6 is allowed`);
    eq(v0.requiresHumanGate, v0.layer === "L5_outbound_human_gate", `random[${i}] only L5 requests human gate`);
    const capCanon = canonicalCapForTest(capability);
    const restricted = capabilityTier === "restricted" && /\.(write|exec|dispatch|outbound|send|delete|forget|publish|admin|freeze|takeover|manage)$/i.test(capCanon);
    const gatedCap = host.HUMAN_GATED_CAPABILITIES.has(capCanon);
    if (restricted) {
      eq(v0.allowed, false, `random[${i}] restricted mutating must deny`);
      eq(v0.layer, "L4_capability_tier", `random[${i}] restricted layer`);
    } else if (gatedCap && humanApprovalVerified !== true) {
      eq(v0.allowed, false, `random[${i}] unapproved gated must deny`);
      eq(v0.layer, "L5_outbound_human_gate", `random[${i}] unapproved gated layer`);
    } else if (actorKind === "human") {
      eq(v0.allowed, true, `random[${i}] human implicit allow without deny`);
      eq(v0.layer, "L6_allowed_audited");
    }
    const obfCap = capability.toUpperCase().split(".").join(" \t. ");
    const denyPolicy = mkPolicy({
      policyId: `pol_rand_deny_${i}`, effect: "deny",
      subjectKind: rng() < 0.5 ? "*" : actorKind, subjectId: "*",
      capability: rng() < 0.5 ? "*" : obfCap, scopeKind: "global", scopeId: "*",
    });
    const withDeny = [...allowPolicies, denyPolicy];
    const vDeny = evalPolicy(withDeny, input);
    eq(vDeny.allowed, false, `random[${i}] matching deny must deny: ${JSON.stringify({ input, allowPolicies, denyPolicy, vDeny })}`);
    eq(vDeny.layer, "L2_explicit_deny", `random[${i}] matching deny layer`);
    eq(vDeny.matchedPolicyId, denyPolicy.policyId, `random[${i}] matched deny id`);
    eq(vDeny.requiresHumanGate, false);
    const vDenyFirst = evalPolicy([denyPolicy, ...allowPolicies], input);
    eq(vDenyFirst.allowed, false);
    eq(vDenyFirst.layer, "L2_explicit_deny");
    eq(vDenyFirst.matchedPolicyId, denyPolicy.policyId);
    eq(evalPolicy(allowPolicies, input), v0, `random[${i}] removing the deny restores the prior verdict`);
  }
}

// ── Group: path (path-utils + allowedPaths Windows/UNC boundaries) ───────────────────────────
async function groupPath() {
  const { hasPathTraversal, isAbsolutePathString, normalizePathKey, normalizeConstraintPathKey, comparablePathKey, isSameOrSubPathKey } = host;

  const traversalPositives = [
    "..", "../x", "a/../b", "a\\..\\b", "C:\\x\\..\\y", "/a/b/..", "a//../b", "a/./../b/sub",
    ".. ", "a/.. /b", "a/.../b", "a/..../b", "a/.. . /b", "a/ . ./b", "x\0y", "dir\\sub\\..\\..\\outside",
    "\\\\server\\share\\..\\secret", "\\\\?\\C:\\a\\..\\b",
  ];
  for (const p of traversalPositives) {
    eq(hasPathTraversal(p), true, `traversal must be detected: ${JSON.stringify(p)}`);
  }
  const traversalNegatives = [
    "a/b/c", "a..b/c", "file..name", ".hidden/file", "a/./b", "a/ . /b", "C:\\Safe\\Root",
    "/src/safe", "\\\\server\\share\\dir", "设计文档/..草稿.txt", "a/b../c",
  ];
  for (const p of traversalNegatives) {
    eq(hasPathTraversal(p), false, `ordinary path must not be flagged: ${JSON.stringify(p)}`);
  }
  eq(hasPathTraversal(""), false);

  const absolutePositives = ["/x", "\\x", "C:\\x", "C:/x", "//srv/share/x", "\\\\srv\\share\\x", "\\\\?\\C:\\x", "  /trimmed/x  "];
  for (const p of absolutePositives) eq(isAbsolutePathString(p), true, `absolute expected: ${JSON.stringify(p)}`);
  const absoluteNegatives = ["", "   ", "foo/bar", "./x", "../x", "C:relative", "C:", "design/spec.md"];
  for (const p of absoluteNegatives) eq(isAbsolutePathString(p), false, `relative expected: ${JSON.stringify(p)}`);

  // Kind-preserving normalization + idempotence on a generated corpus.
  const normCorpus = [
    "C:\\A\\B", "c:/a/b", "c:/a/./b/", "C:\\A\\\\B\\", "\\\\?\\C:\\A\\B",
    "/src/safe", "src/safe", "//src/safe", "\\\\server\\share\\Dir", "//server/share/Dir",
    "a///b//c", "./a/b", "a/./b/.", "\\\\?\\UNC\\server\\share\\x", "C:", "C:\\",
  ];
  for (const raw of normCorpus) {
    eq(normalizePathKey(normalizePathKey(raw)), normalizePathKey(raw), `normalizePathKey idempotent: ${JSON.stringify(raw)}`);
    eq(normalizeConstraintPathKey(normalizeConstraintPathKey(raw)), normalizeConstraintPathKey(raw), `normalizeConstraintPathKey idempotent: ${JSON.stringify(raw)}`);
    eq(comparablePathKey(comparablePathKey(raw)), comparablePathKey(raw), `comparablePathKey idempotent: ${JSON.stringify(raw)}`);
  }
  eq(normalizePathKey("C:\\A\\B"), "c:/a/b", "drive path lowercased");
  eq(normalizePathKey("c:/a/./b/"), "c:/a/b", "dot segments/trailing slash removed");
  eq(normalizePathKey("C:\\A\\\\B\\"), "c:/a/b", "repeated separators collapsed");
  eq(normalizePathKey("\\\\?\\C:\\A\\B"), "c:/a/b", "extended-length drive prefix unwrapped");
  eq(normalizePathKey("a///b//c"), "a/b/c", "relative separators collapsed");
  eq(normalizePathKey("/src/safe") !== normalizePathKey("src/safe"), true, "POSIX absolute must not collapse to relative");
  eq(normalizePathKey("//server/share") !== normalizePathKey("/server/share"), true, "UNC must not collapse to POSIX");
  eq(normalizePathKey("//server/share") !== normalizePathKey("server/share"), true, "UNC must not collapse to relative");
  eq(normalizeConstraintPathKey("/Src/Safe"), "/Src/Safe", "POSIX constraint keeps case");
  eq(normalizeConstraintPathKey("C:\\Src\\Safe"), "c:/src/safe", "drive constraint lowercased");
  eq(normalizeConstraintPathKey("\\\\Server\\Share\\Safe"), "//server/share/safe", "UNC constraint lowercased and kind preserved");
  eq(comparablePathKey("\\\\SERVER\\Share\\A"), "//server/share/a", "UNC comparable key fully case-folded");
  eq(comparablePathKey("/SRC/A") !== comparablePathKey("/src/a"), true, "POSIX comparable keeps case");

  // Segment-boundary-safe prefix semantics.
  const roots = ["/src/safe", "C:/Safe/Root", "//srv/share/a", "src/safe"];
  for (const root of roots) {
    eq(isSameOrSubPathKey(root, root), true, `same path is subpath of itself: ${root}`);
    eq(isSameOrSubPathKey(`${root}/child.txt`, root), true, `child is under root: ${root}`);
    eq(isSameOrSubPathKey(`${root}2/child.txt`, root), false, `sibling prefix must not match: ${root}`);
    eq(isSameOrSubPathKey(`${root.replace(/\/$/, "")}x`, root), false, `string prefix without separator must not match: ${root}`);
    eq(isSameOrSubPathKey(root, `${root}/child`), false, `parent is not under child: ${root}`);
    eq(isSameOrSubPathKey(`${root}/child.txt`, `${root}/`), true, `trailing slash root still matches child: ${root}`);
  }
  eq(isSameOrSubPathKey("", "/a"), false);
  eq(isSameOrSubPathKey("/a", ""), false);

  // Windows/POSIX/UNC allowedPaths boundary matrix through the real policy evaluator.
  const evalPaths = (allowedPaths, targetPath) => evaluateSixLayerPolicy(
    [mkPolicy({ policyId: "pol_path_constraint", constraints: { allowedPaths } })],
    { actorKind: "bot", actorId: "bot_alpha", capability: "project.read", scopeKind: "project", scopeId: "proj_a", nowIso: NOW, targetPath },
  );
  const win = "C:\\Safe\\Root";
  eq(evalPaths([win], "C:\\Safe\\Root\\file.txt").allowed, true, "Windows child inside allowed root");
  eq(evalPaths([win], "c:/safe/root/Sub/FILE.TXT").allowed, true, "Windows case/separator-insensitive inside root");
  eq(evalPaths([win], "C:\\Safe\\Root2\\file.txt").allowed, false, "Windows sibling prefix denied");
  eq(evalPaths([win], "C:\\Safe\\Root\\..\\Secret\\file.txt").allowed, false, "Windows .. escape denied");
  eq(evalPaths([win], "C:\\Safe\\Root\\.. \\Secret").allowed, false, "Windows '.. ' escape denied");
  eq(evalPaths([win], "\\\\Safe\\Root\\file.txt").allowed, false, "UNC must not satisfy drive allowedPaths");
  eq(evalPaths([win], "/Safe/Root/file.txt").allowed, false, "POSIX must not satisfy drive allowedPaths");
  eq(evalPaths([win], "Safe/Root/file.txt").allowed, false, "relative must not satisfy drive allowedPaths");
  eq(evalPaths(["\\\\?\\C:\\Safe\\Root"], "C:\\Safe\\Root\\file.txt").allowed, true, "extended-length prefix allowed root matches drive target");
  eq(evalPaths(["  C:\\Safe\\Root  "], "c:\\safe\\root\\a").allowed, true, "trimmed/uppercase allowed root matches");
  const posix = "/src/safe";
  eq(evalPaths([posix], "/src/safe/a.ts").allowed, true, "POSIX child inside allowed root");
  eq(evalPaths([posix], "/src/safe2/a.ts").allowed, false, "POSIX sibling prefix denied");
  eq(evalPaths([posix], "src/safe/a.ts").allowed, false, "relative must not satisfy POSIX allowedPaths");
  eq(evalPaths([posix], "/src/safe/../etc/passwd").allowed, false, "POSIX .. escape denied");
  eq(evalPaths([posix], "/SRC/SAFE/a.ts").allowed, false, "POSIX allowedPaths is case-sensitive");
  eq(evalPaths(["relative/safe"], "relative/safe/a.ts").allowed, true, "relative constraint child allowed");
  eq(evalPaths(["relative/safe"], "/relative/safe/a.ts").allowed, false, "POSIX absolute must not satisfy relative allowedPaths");
  eq(evalPaths(["relative/safe"], "relative/safe2/a.ts").allowed, false, "relative sibling prefix denied");
  eq(evalPaths(["\\\\Server\\Share\\Proj"], "\\\\SERVER\\SHARE\\PROJ\\a.txt").allowed, true, "UNC constraint case-insensitive child allowed");
  eq(evalPaths(["\\\\Server\\Share\\Proj"], "//server/share/proj2/a.txt").allowed, false, "UNC sibling prefix denied");
  eq(evalPaths(["\\\\Server\\Share\\Proj"], "/server/share/proj/a.txt").allowed, false, "POSIX must not satisfy UNC allowedPaths");
  eq(evalPaths(["\\\\Server\\Share\\Proj"], "server/share/proj/a.txt").allowed, false, "relative must not satisfy UNC allowedPaths");
  eq(evalPaths(["/src/safe", "C:\\Safe\\Root"], "C:\\Safe\\Root\\x").allowed, true, "multi-root: drive target matches drive root");
  eq(evalPaths(["/src/safe", "C:\\Safe\\Root"], "/src/safe/x").allowed, true, "multi-root: posix target matches posix root");
  eq(evalPaths(["/src/safe", "C:\\Safe\\Root"], "C:\\Other\\x").allowed, false, "multi-root: outsider denied");

  // Seeded kind-preservation corpus: drive/UNC/POSIX/relative generated paths keep their kind.
  const rng = mulberry32(0x0badf00d);
  const atoms = ["a", "B", "safe", "Design Docs", "目录", "x.y", ".hidden", "a..b", "_tmp", "v1"];
  for (let i = 0; i < 80; i += 1) {
    const parts = Array.from({ length: 1 + Math.floor(rng() * 3) }, () => atoms[Math.floor(rng() * atoms.length)]);
    const sep = rng() < 0.5 ? "\\" : "/";
    const kind = Math.floor(rng() * 4);
    let raw;
    if (kind === 0) raw = `${["C", "d", "Z"][Math.floor(rng() * 3)]}:${sep}${parts.join(sep)}`;
    else if (kind === 1) raw = `\\\\srv${i}\\share${i}\\${parts.join(sep)}`;
    else if (kind === 2) raw = `/${parts.join(sep)}`;
    else raw = parts.join(sep);
    const nc = normalizeConstraintPathKey(raw);
    if (kind === 0) check(/^[a-z]:\//.test(nc), `drive kind preserved: ${raw} -> ${nc}`);
    if (kind === 1) check(nc.startsWith("//srv") && !nc.startsWith("///"), `UNC kind preserved: ${raw} -> ${nc}`);
    if (kind === 2) check(nc.startsWith("/") && !nc.startsWith("//"), `POSIX kind preserved: ${raw} -> ${nc}`);
    if (kind === 3) check(!nc.startsWith("/") && !/^[a-z]:\//.test(nc), `relative kind preserved: ${raw} -> ${nc}`);
    eq(hasPathTraversal(raw), false, `generated safe path not traversal: ${raw}`);
    eq(hasPathTraversal(`${raw}${sep}..${sep}escape`), true, `generated .. path is traversal: ${raw}`);
    eq(normalizeConstraintPathKey(nc), nc, `normalized constraint key is stable: ${raw}`);
  }
}

// ── Group: delegation (pure state machine + store idempotency/replay) ───────────────────────
function createEngineRig(tag) {
  const dir = mkdtempSync(join(tmpdir(), `sf-prop-${tag}-`));
  const handle = host.applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir: join(dir, "data"), aiWorkerEnabled: false },
  );
  return {
    dir,
    handle,
    engine: handle.engine,
    dispose() {
      try { handle.dispose(); } catch { /* ignore */ }
      safeRm(dir);
    },
  };
}

async function groupDelegation() {
  const D = delegDomain;
  eq(D.DELEGATION_STATUSES.length, 8, "8 delegation statuses");
  eq([...D.DELEGATION_TERMINAL_STATUSES].sort().join(","), "cancelled,done,failed", "3 terminal statuses");

  // 1. Exhaustive 8x8 transition matrix against the documented ledger edges.
  const delegationEdges = {
    queued: ["active", "waiting_validation", "needs_rework", "blocked", "done", "cancelled", "failed"],
    active: ["waiting_validation", "needs_rework", "blocked", "done", "cancelled", "failed"],
    waiting_validation: ["active", "needs_rework", "blocked", "done", "cancelled", "failed"],
    needs_rework: ["active", "waiting_validation", "blocked", "done", "cancelled", "failed"],
    blocked: ["queued", "active", "waiting_validation", "needs_rework", "done", "cancelled", "failed"],
    done: [],
    cancelled: [],
    failed: [],
  };
  for (const from of D.DELEGATION_STATUSES) {
    for (const to of D.DELEGATION_STATUSES) {
      const expected = delegationEdges[from].includes(to) && from !== to;
      eq(D.isDelegationTransitionAllowed(from, to), expected, `delegation transition ${from} -> ${to}`);
    }
  }
  for (const bad of ["", "DONE", " done", "running", "active ", null, undefined, 1, {}, []]) {
    eq(D.isDelegationStatus(bad), false, `invalid delegation status must be rejected: ${JSON.stringify(bad)}`);
  }
  for (const good of D.DELEGATION_STATUSES) eq(D.isDelegationStatus(good), true);

  // 2. Dependencies: normalize/dedupe/malformed, satisfy idempotency, reset-by-kind.
  const deps = [
    { kind: "kr", ref: "kr_1", on: "submitted", version: 2 },
    { kind: "kr", ref: "kr_1", on: "submitted", version: 3 },
    { kind: "delegation", ref: "d_1", on: "done" },
    { kind: "task", ref: "t_1", on: "completed" },
    { kind: "event", ref: "e_1", on: "any", satisfied: true },
  ];
  const normalized = D.normalizeDependencies([...deps, deps[0], { ...deps[0], satisfied: true }, { ...deps[2], ref: " d_1 " }]);
  eq(normalized.length, 5, "normalizeDependencies dedupes exact tuples");
  eq(normalized[0].version, 2);
  eq(normalized[0].satisfied, undefined, "duplicate satisfied flag does not mutate the first normalized tuple");
  eq(normalized[2].ref, "d_1", "refs are trimmed");
  for (const bad of [null, undefined, "x", {}, [null], [{ kind: "nope", ref: "r", on: "o" }], [{ kind: "task", ref: "", on: "o" }], [{ kind: "task", ref: "r", on: " " }], [{ kind: "kr", ref: "k", on: "o", version: 0 }], [{ kind: "kr", ref: "k", on: "o", version: 1.5 }]]) {
    eq(D.normalizeDependencies(bad), null, `malformed dependencies must be rejected: ${JSON.stringify(bad)}`);
  }
  const s1 = D.satisfyDependencies(deps, { kind: "kr", ref: "kr_1", on: "submitted", version: 2 });
  eq(s1.changed, true);
  eq(s1.dependencies[0].satisfied, true, "matching version satisfied");
  eq(s1.dependencies[1].satisfied, undefined, "different version not satisfied");
  eq(s1.dependencies[2].satisfied, undefined, "different kind not satisfied");
  const s2 = D.satisfyDependencies(s1.dependencies, { kind: "kr", ref: "kr_1", on: "submitted", version: 2 });
  eq(s2.changed, false, "re-applying the same fact is idempotent");
  eq(s2.dependencies, s1.dependencies, "idempotent replay returns the same dependencies reference");
  eq(D.satisfyDependencies(deps, { kind: "kr", ref: "kr_1", on: "submitted", version: 9 }).changed, false, "wrong version fact is ignored");
  eq(D.satisfyDependencies(deps, { kind: "kr", ref: "kr_1", on: "rejected", version: 2 }).changed, false, "wrong action fact is ignored");
  const s3 = D.satisfyDependencies(deps, { kind: "delegation", ref: "d_1", on: "done" });
  eq(s3.changed, true);
  eq(s3.dependencies[2].satisfied, true, "exact delegation fact satisfied");
  eq(D.allDependenciesSatisfied([]), true, "empty dependency list is satisfied");
  eq(D.allDependenciesSatisfied(deps), false);
  eq(D.allDependenciesSatisfied(s1.dependencies), false);
  eq(D.allDependenciesSatisfied([{ kind: "task", ref: "t", on: "done", satisfied: true }]), true);
  eq(D.allDependenciesSatisfied([{ kind: "task", ref: "t", on: "done", satisfied: true }, { kind: "task", ref: "t2", on: "done" }]), false);
  const reset = D.resetDependenciesForKind(s1.dependencies, "kr");
  eq(reset.changed, true);
  eq(reset.dependencies[0].satisfied, undefined, "reset clears kr dependencies");
  eq(reset.dependencies[4].satisfied, true, "reset leaves other kinds untouched");
  const reset2 = D.resetDependenciesForKind(reset.dependencies, "kr");
  eq(reset2.changed, false, "reset is idempotent");
  eq(reset2.dependencies, reset.dependencies);

  // 3. Write scopes and idempotency key normalization.
  eq(D.normalizeWriteScopes(undefined), []);
  eq(D.normalizeWriteScopes(null), []);
  eq(D.normalizeWriteScopes([]), []);
  eq(D.normalizeWriteScopes(["src/a", " src/a ", "src/b", "src/a"]), ["src/a", "src/b"], "trim + dedupe write scopes");
  for (const bad of ["src/a", [""], ["   "], [1], {}]) eq(D.normalizeWriteScopes(bad), null, `bad writeScopes rejected: ${JSON.stringify(bad)}`);
  const keyInput = { projectId: "proj_1", sourceMessageId: "msg_1", toMembershipId: "mem_1", krId: "kr_1", krVersion: 3, deliveryCondition: "  deliver it  ", streamId: null };
  const k = D.buildDelegationIdempotencyKey(keyInput);
  eq(k, D.buildDelegationIdempotencyKey({ ...keyInput }), "idempotency key deterministic");
  eq(k, D.buildDelegationIdempotencyKey({ ...keyInput, deliveryCondition: "deliver it" }), "idempotency key trims condition");
  eq(k === D.buildDelegationIdempotencyKey({ ...keyInput, toMembershipId: "mem_2" }), false, "idempotency key differs by member");
  eq(k === D.buildDelegationIdempotencyKey({ ...keyInput, krVersion: 4 }), false, "idempotency key differs by krVersion");
  eq(k === D.buildDelegationIdempotencyKey({ ...keyInput, sourceMessageId: null }), false, "idempotency key differs by source");
  const nilA = D.buildDelegationIdempotencyKey({ ...keyInput, sourceMessageId: null, streamId: null, krId: null, krVersion: null });
  const nilB = D.buildDelegationIdempotencyKey({ ...keyInput, sourceMessageId: undefined, streamId: undefined, krId: undefined, krVersion: undefined });
  eq(nilA, nilB, "null and undefined optional idempotency inputs normalize identically");

  // 4. Wake prompt is deterministic, single-session and boundary-explicit.
  const sampleDelegation = {
    delegationId: "dlg_prop_1", projectId: "proj_1", krId: "kr_1", krVersion: 2, streamId: "stream_1",
    fromSessionUid: null, fromMembershipId: null, toMembershipId: "mem_1", toSessionUid: null,
    dependsOn: [], status: "active", writeScopes: ["src/a", "tests/a"], sourceMessageId: null,
    deliveryCondition: "交付并通过复测", maxAutoFollowups: 3, budgetRef: null, attempts: 0,
    lastEventId: null, resumeState: {}, evidenceRef: null, blockedReason: null, idempotencyKey: "k",
    completedAt: null, createdAt: NOW, updatedAt: NOW, rowVersion: 1,
  };
  const promptInput = { delegation: sampleDelegation, causeKind: "kr_delivery_rejected", causeEventId: "evt_1", projectKey: "P1", projectName: "Project 1", note: " 补充证据 " };
  const p1 = D.buildDelegationWakePrompt(promptInput);
  eq(p1, D.buildDelegationWakePrompt({ ...promptInput }), "wake prompt deterministic");
  for (const needle of ["dlg_prop_1", "src/a", "tests/a", "交付并通过复测", "kr_1", "v2", "不要 @ 其他会话", "不是群聊广播"]) {
    check(p1.includes(needle), `wake prompt must include ${needle}`);
  }
  eq(D.delegationWakeReasonText("manual_resume"), "委托已由所有者恢复：请继续完成。");
  check(D.delegationWakeReasonText("unknown_cause").includes("状态已更新"), "unknown cause has fallback text");
  check(D.delegationWakeReasonText("timeout", "x".repeat(400)).length < 380, "wake note is bounded (300 chars)");

  // 5. Store-level idempotency / replay / OCC / wakeup invariants in an isolated temp dataDir.
  const rig = createEngineRig("delegation");
  try {
    const e = rig.engine;
    const project = expectOk(e.createProject({ name: "Property Matrix Delegation", type: "code" }, "owner"), "createProject");
    const bot = expectOk(e.createBot({ name: "Property Matrix Delegation Bot", whenText: "prop" }, "owner"), "createBot");
    const stream = expectOk(e.createStream({ projectKey: project.key, name: "Property Matrix Stream", actorId: "owner" }), "createStream");
    const sess = expectOk(e.upsertSession({
      host: "dsh", sessionId: "prop-matrix-delegation-session", botId: bot.botId, projectId: project.projectId,
      streamId: stream.streamId, title: "Property Matrix Delegation Session", status: "active", skipAutoMatch: true,
    }), "upsertSession");
    const member = expectOk(e.provisionProjectRole({
      projectKey: project.key, botId: bot.botId, role: "leader", streamId: stream.streamId,
      sessionUid: sess.sessionUid, sessionTitle: "Property Matrix Delegation Session", assignedBy: "owner",
    }), "provisionProjectRole");
    const created = expectOk(rig.handle.delegations.createDelegation({
      projectId: project.projectId, streamId: stream.streamId, toMembershipId: member.membershipId,
      deliveryCondition: "Property matrix delivery condition", writeScopes: ["src/property"], maxAutoFollowups: 3,
    }), "delegations.createDelegation");
    const store = rig.handle.delegations.store;
    const id = created.delegationId;
    eq(created.status, "queued");
    eq(created.rowVersion, 1);
    eq(created.writeScopes, ["src/property"]);

    // Replay of the same idempotency key returns the original row, creates nothing, bumps nothing.
    const replay = store.createDelegation({
      delegationId: "dlg_property_duplicate", projectId: project.projectId, krId: null, krVersion: null,
      streamId: stream.streamId, fromSessionUid: null, fromMembershipId: null, toMembershipId: member.membershipId,
      toSessionUid: null, dependsOn: [], writeScopes: ["src/other"], sourceMessageId: null,
      deliveryCondition: "different payload", maxAutoFollowups: 0, budgetRef: null, resumeState: {},
      idempotencyKey: created.idempotencyKey,
    });
    eq(replay.created, false, "duplicate idempotency key must not create a second delegation");
    eq(replay.delegation.delegationId, id, "replay returns the original delegation");
    eq(replay.delegation.rowVersion, 1);
    eq(store.listDelegations({ projectId: project.projectId }).length, 1, "only one delegation row exists");

    // Transition dedupe: same (delegation, transitionKey) replays are ignored and never rewrite history.
    const transition = {
      delegationId: id, transitionKey: "prop:t1", cause: "manual_resume", eventId: null, eventSeq: null,
      fromStatus: "queued", toStatus: "active", detail: { n: 1 }, createdAt: NOW,
    };
    eq(store.recordTransition(transition), true, "first transition recorded");
    eq(store.recordTransition({ ...transition, toStatus: "done", detail: { n: 2 } }), false, "replayed transition key ignored");
    eq(store.listTransitions(id).length, 1, "transition replay does not append");
    eq(store.listTransitions(id)[0].toStatus, "active", "original transition row unchanged");
    eq(store.listTransitions(id)[0].detail, { n: 1 });

    // Optimistic row_version guard: stale patch is a no-op; fresh patch advances exactly one version.
    eq(store.patchDelegation(id, 999, { status: "active" }, NOW), null, "stale row_version patch returns null");
    eq(store.getDelegation(id).status, "queued", "stale patch left the row unchanged");
    const patched = store.patchDelegation(id, 1, { status: "active", lastEventId: "evt-prop-1" }, NOW);
    eq(patched.rowVersion, 2, "fresh patch bumps row_version by 1");
    eq(patched.status, "active");
    eq(store.patchDelegation(id, 1, { status: "blocked" }, NOW), null, "replaying an old row_version cannot move the row again");

    // Wakeup idempotency: same event key -> same row; different key while one is open -> no stacking.
    const wake = (key, at = NOW) => store.insertWakeup({
      delegationId: id, causeKind: "manual_resume", causeEventId: null, causeEventSeq: null,
      eventKey: key, targetStatus: null, prompt: { text: key }, createdAt: at,
    });
    const w1 = wake("evt:1");
    eq(w1.created, true);
    eq(w1.wakeup.status, "pending");
    eq(w1.wakeup.tries, 0);
    const w1dup = wake("evt:1");
    eq(w1dup.created, false, "duplicate wakeup event key returns existing row");
    eq(w1dup.wakeup.wakeupId, w1.wakeup.wakeupId);
    const wOther = wake("evt:2");
    eq(wOther.created, false, "a second open wakeup must not stack behind an undelivered one");
    eq(wOther.wakeup.wakeupId, w1.wakeup.wakeupId);
    eq(store.listWakeups(id).length, 1);
    const claimed = store.claimNextWakeup("2026-12-20T00:00:02.000Z");
    check(claimed !== null && claimed.wakeupId === w1.wakeup.wakeupId, "claimNextWakeup claims the single pending wakeup");
    eq(claimed.status, "delivering");
    eq(claimed.tries, 1, "claim increments tries exactly once");
    eq(store.claimNextWakeup("2026-12-20T00:00:03.000Z"), null, "delivering wakeup cannot be claimed again");
    eq(store.getWakeup(claimed.wakeupId).tries, 1, "failed second claim does not bump tries");
    const dispatched = store.updateWakeup(claimed.wakeupId, { status: "dispatched", requestId: "req-prop-1" }, "2026-12-20T00:00:04.000Z");
    eq(dispatched.status, "dispatched");
    eq(dispatched.requestId, "req-prop-1");
    const w2 = wake("evt:2");
    eq(w2.created, true, "after delivery a new wakeup may be created");
    eq(w2.wakeup.status, "pending");
    eq(store.getWakeup(w1.wakeup.wakeupId).status, "dispatched", "old wakeup row is preserved");
    eq(store.cancelPendingWakeups(id, "owner_stop", "2026-12-20T00:00:05.000Z"), 1);
    eq(store.cancelPendingWakeups(id, "owner_stop", "2026-12-20T00:00:05.000Z"), 0, "cancelPendingWakeups is idempotent");
    eq(store.claimNextWakeup("2026-12-20T00:00:09.000Z"), null, "cancelled wakeup is never claimed");

    // Boot recovery: a stale delivering row becomes uncertain once, never re-delivered/requeued.
    const w3 = wake("evt:3", "2026-12-20T00:00:06.000Z");
    eq(w3.created, true);
    const c3 = store.claimNextWakeup("2026-12-20T00:00:10.000Z");
    check(c3 !== null && c3.status === "delivering", "w3 claimed for boot recovery test");
    const stale = store.markStaleDeliveringUncertain("boot_recovery", "2026-12-20T00:00:11.000Z");
    eq(stale.length, 1);
    eq(stale[0].wakeupId, c3.wakeupId);
    eq(store.getWakeup(c3.wakeupId).status, "uncertain", "stale delivering wakeup fails closed as uncertain");
    eq(store.markStaleDeliveringUncertain("boot_recovery", "2026-12-20T00:00:12.000Z").length, 0, "second boot recovery is a no-op");
    eq(store.claimNextWakeup("2026-12-20T00:00:13.000Z"), null, "uncertain wakeup is never re-claimed");

    // Budget ceiling: consume is atomic and never exceeds max_followups; raising the cap keeps used count.
    const budget = store.setBudget("budget:prop", 2, NOW);
    eq(budget.maxFollowups, 2);
    eq(budget.usedFollowups, 0);
    eq(store.consumeBudget("budget:prop", NOW), true);
    eq(store.consumeBudget("budget:prop", NOW), true);
    eq(store.consumeBudget("budget:prop", NOW), false, "budget exhausted after 2 units");
    eq(store.getBudget("budget:prop").usedFollowups, 2, "failed consume does not increment usage");
    eq(store.setBudget("budget:prop", 3, NOW).usedFollowups, 2, "raising the cap preserves used count");
    eq(store.consumeBudget("budget:prop", NOW), true);
    eq(store.consumeBudget("budget:prop", NOW), false);
    eq(store.consumeBudget("budget:missing", NOW), false, "missing budget fails closed");

    // Event pump cursor round-trip.
    store.setEventCursor(4242, NOW);
    eq(store.getEventCursor(), 4242);
  } finally {
    rig.dispose();
  }
}

// ── Group: KR (pure evidence evaluation + seeded multi-delivery model) ───────────────────────
async function groupKr() {
  const KR = host;
  eq(KR.KR_LIFECYCLES.length, 6, "6 KR lifecycles");
  eq([...KR.KR_LIFECYCLES].sort().join(","), "achieved,active,legacy_unreviewed,pending_acceptance,retired,rework");

  // Exhaustive lifecycle transition matrix.
  const expectedTransitions = {
    legacy_unreviewed: ["active", "retired"],
    active: ["pending_acceptance", "retired"],
    pending_acceptance: ["achieved", "rework", "active", "retired"],
    rework: ["pending_acceptance", "retired"],
    achieved: ["active", "retired"],
    retired: ["active"],
  };
  for (const from of KR.KR_LIFECYCLES) {
    for (const to of KR.KR_LIFECYCLES) {
      const expected = expectedTransitions[from].includes(to) && from !== to;
      eq(KR.isValidKrLifecycleTransition(from, to), expected, `KR transition ${from} -> ${to}`);
    }
  }
  for (const lc of KR.KR_LIFECYCLES) {
    eq(KR.krLifecycleAllowsSubmission(lc), ["active", "rework", "pending_acceptance"].includes(lc), `KR submission allowed lifecycle ${lc}`);
  }

  // Delivery evidence acceptance predicate truth table.
  for (const lc of KR.KR_DELIVERY_LIFECYCLES) {
    for (const vs of ["valid", "invalid"]) {
      eq(krDomain.deliveryCountsAsAcceptedEvidence({ lifecycle: lc, validationStatus: vs }), lc === "accepted" && vs === "valid", `accepted-evidence predicate ${lc}/${vs}`);
    }
  }

  // Pure evidence evaluation: exhaustive-style cases + seeded matrix with an independent oracle.
  const pureCases = [
    { spec: { requiredKinds: ["link"], minValidDeliveries: 1 }, deliveries: [{ kind: "link", lifecycle: "submitted", validationStatus: "valid" }], satisfied: false },
    { spec: { requiredKinds: ["link"], minValidDeliveries: 1 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "invalid" }], satisfied: false },
    { spec: { requiredKinds: ["link"], minValidDeliveries: 1 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "valid" }], satisfied: true },
    { spec: { requiredKinds: ["link"], minValidDeliveries: 2 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "valid" }], satisfied: false },
    { spec: { requiredKinds: ["link"], minValidDeliveries: 2 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "valid" }, { kind: "link", lifecycle: "accepted", validationStatus: "valid" }], satisfied: true },
    { spec: { requiredKinds: ["link", "path"], minValidDeliveries: 2 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "valid" }, { kind: "path", lifecycle: "accepted", validationStatus: "valid" }], satisfied: true },
    { spec: { requiredKinds: ["link", "path"], minValidDeliveries: 2 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "valid" }, { kind: "link", lifecycle: "accepted", validationStatus: "valid" }], satisfied: false },
    { spec: { requiredKinds: ["link", "path"], minValidDeliveries: 2 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "valid" }, { kind: "path", lifecycle: "submitted", validationStatus: "valid" }], satisfied: false },
    { spec: { requiredKinds: ["link"], minValidDeliveries: 1 }, deliveries: [{ kind: "link", lifecycle: "accepted", validationStatus: "valid" }, { kind: "link", lifecycle: "accepted", validationStatus: "valid" }], satisfied: true },
  ];
  for (const c of pureCases) {
    const res = KR.evaluateKrEvidenceAcceptance(c.spec, c.deliveries);
    eq(res.satisfied, c.satisfied, `evidence acceptance ${JSON.stringify(c.spec)} / ${JSON.stringify(c.deliveries)}`);
  }
  {
    const res = KR.evaluateKrEvidenceAcceptance({ requiredKinds: ["link", "path"], minValidDeliveries: 2 }, [
      { kind: "link", lifecycle: "accepted", validationStatus: "valid" },
      { kind: "path", lifecycle: "accepted", validationStatus: "invalid" },
    ]);
    eq(res.missingKinds, ["path"]);
    eq(res.acceptedCount, 1);
  }
  {
    const res = KR.evaluateKrEvidenceAcceptance({ requiredKinds: ["link", "link"], minValidDeliveries: 2 }, []);
    eq(res.missingKinds, ["link", "link"]);
    eq(res.acceptedCount, 0);
  }
  const rng = mulberry32(0x0c0ffee);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const kinds = ["link", "path"];
  for (let i = 0; i < 150; i += 1) {
    const requiredKinds = kinds.filter(() => rng() < 0.55);
    if (requiredKinds.length === 0) requiredKinds.push(pick(kinds));
    const minValidDeliveries = 1 + Math.floor(rng() * 3);
    const deliveries = Array.from({ length: Math.floor(rng() * 5) }, () => ({
      kind: pick(kinds),
      lifecycle: pick(["submitted", "accepted", "rejected", "withdrawn", "superseded"]),
      validationStatus: pick(["valid", "invalid"]),
    }));
    const counts = deliveries.filter((d) => d.lifecycle === "accepted" && d.validationStatus === "valid");
    const present = new Set(counts.map((d) => d.kind));
    const oracleMissing = requiredKinds.filter((k) => !present.has(k));
    const expectedSatisfied = oracleMissing.length === 0 && counts.length >= minValidDeliveries;
    const res = KR.evaluateKrEvidenceAcceptance({ requiredKinds, minValidDeliveries }, deliveries);
    eq(res.satisfied, expectedSatisfied, `seeded evidence acceptance #${i}`);
    eq(res.acceptedCount, counts.length, `seeded acceptedCount #${i}`);
    eq(res.missingKinds, oracleMissing, `seeded missingKinds #${i}`);
    eq(KR.evaluateKrEvidenceAcceptance({ requiredKinds, minValidDeliveries }, deliveries), res, `seeded evidence determinism #${i}`);
  }

  // Submission permission matrix: exhaustive over 384 combinations.
  const roles = [null, "pm", "leader", "worker"];
  const streams = [null, "s1", "s2"];
  const krStreams = [null, "s1"];
  const actors = ["bot_x", "bot_y"];
  const owners = [null, "bot_x"];
  let matrixCount = 0;
  for (const ownerAuthorized of [true, false]) {
    for (const callerRole of roles) {
      for (const callerStreamId of streams) {
        for (const actorId of actors) {
          for (const krStreamId of krStreams) {
            for (const krOwnerBotId of owners) {
              for (const callerIsActiveMember of [true, false]) {
                const expected = ownerAuthorized
                  || callerRole === "pm"
                  || (callerRole === "leader" && callerStreamId !== null && krStreamId !== null && callerStreamId === krStreamId)
                  || (callerIsActiveMember && krOwnerBotId !== null && actorId === krOwnerBotId);
                const got = KR.canSubmitKrDelivery({ ownerAuthorized, callerRole, callerStreamId, actorId, krStreamId, krOwnerBotId, callerIsActiveMember });
                eq(got.allowed, expected, `canSubmitKrDelivery matrix ${JSON.stringify({ ownerAuthorized, callerRole, callerStreamId, actorId, krStreamId, krOwnerBotId, callerIsActiveMember })}`);
                if (expected) eq(typeof got.reason, "string", "allowed result carries a reason");
                check(typeof got.reason === "string" && got.reason.length > 0, "submission decision carries a non-empty reason");
                matrixCount += 1;
              }
            }
          }
        }
      }
    }
  }
  eq(matrixCount, 384, "submission permission matrix covers 2*4*3*2*2*2*2 combinations");

  // Nudge reason calculator.
  const baseNudge = { lifecycle: "active", dueAt: null, createdAt: NOW, validDeliveryCount: 0, nowMs: Date.parse(NOW), staleAfterHours: 72 };
  eq(KR.deriveKrNudgeReason({ ...baseNudge, lifecycle: "pending_acceptance" }), "acceptance_waiting");
  eq(KR.deriveKrNudgeReason({ ...baseNudge, lifecycle: "rework" }), "rework");
  eq(KR.deriveKrNudgeReason({ ...baseNudge, lifecycle: "achieved" }), null);
  eq(KR.deriveKrNudgeReason({ ...baseNudge, lifecycle: "retired" }), null);
  eq(KR.deriveKrNudgeReason({ ...baseNudge, dueAt: "2026-12-19T00:00:00.000Z" }), "no_delivery", "overdue active KR nudges");
  eq(KR.deriveKrNudgeReason({ ...baseNudge, validDeliveryCount: 1 }), null, "active with a valid delivery and no due date is not nudged");
  eq(KR.deriveKrNudgeReason({ ...baseNudge, createdAt: "2026-12-20T00:00:00.000Z", nowMs: Date.parse(NOW) + 73 * 3600 * 1000 }), "no_delivery", "stale active KR nudges");
  eq(KR.deriveKrNudgeReason({ ...baseNudge, createdAt: "2026-12-20T00:00:00.000Z", nowMs: Date.parse(NOW) + 71 * 3600 * 1000 }), null, "fresh active KR is not nudged");

  // Engine-level seeded model: stable random sequences of submit / reject / withdraw / accept.
  const rig = createEngineRig("kr");
  try {
    const e = rig.engine;
    const project = expectOk(e.createProject({ name: "Property Matrix KR", type: "code" }, "owner"), "createProject");
    const owner = { actorId: "owner", actorKind: "human", humanApprovalVerified: true };
    const makeKr = (seed) => expectOk(e.createKeyResult({
      projectKey: project.key, title: `Property Matrix KR ${seed}`,
      deliverable: "Property matrix deliverable", visibleOutcome: "Property matrix visible outcome",
      acceptance: "Owner human acceptance", requiredKinds: ["link"],
      actorId: "owner", humanApprovalVerified: true,
    }), `createKeyResult ${seed}`);

    for (let seed = 1; seed <= 6; seed += 1) {
      const kr = makeKr(seed);
      const krId = kr.krId;
      const seqRng = mulberry32(0xc0ffee + seed * 7919);
      const pending = [];
      const rejected = new Set();
      const withdrawn = new Set();
      const superseded = new Set();
      let accepted = null;
      let submittedTotal = 0;
      let expected = "active";
      let achieved = false;
      let steps = 0;

      const krState = () => expectOk(e.getKeyResult(krId), "getKeyResult").lifecycle;
      const history = () => expectOk(e.listKeyResultDeliveries(krId), "listKeyResultDeliveries");
      const submit = () => {
        const target = `https://example.com/property/kr-${seed}-${submittedTotal}`;
        const res = expectOk(e.submitKeyResultDelivery({
          projectKey: project.key, krId, kind: "link", target, note: "property matrix",
          ...owner,
        }), `submit #${submittedTotal}`);
        eq(res.delivery.lifecycle, "submitted", `seed ${seed}: new delivery is submitted`);
        eq(res.delivery.validationStatus, "valid", `seed ${seed}: link delivery is valid`);
        eq(res.keyResult.lifecycle, "pending_acceptance", `seed ${seed}: submit moves KR to pending_acceptance`);
        pending.push(res.delivery.deliveryId);
        submittedTotal += 1;
        expected = "pending_acceptance";
      };
      const assertInvariants = (label) => {
        eq(krState(), expected, `seed ${seed} ${label}: KR lifecycle model`);
        const hist = history();
        eq(hist.length, submittedTotal, `seed ${seed} ${label}: history retains every delivery`);
        const submittedLive = hist.filter((d) => d.lifecycle === "submitted").map((d) => d.deliveryId).sort();
        eq(submittedLive, [...pending].sort(), `seed ${seed} ${label}: only pending deliveries remain submitted`);
        if (expected === "pending_acceptance") check(pending.length > 0, `seed ${seed} ${label}: pending_acceptance implies a pending delivery`);
        if (pending.length > 0) eq(expected, "pending_acceptance", `seed ${seed} ${label}: pending deliveries imply pending_acceptance`);
        const counts = { accepted: 0, rejected: 0, withdrawn: 0, superseded: 0 };
        for (const d of hist) counts[d.lifecycle] = (counts[d.lifecycle] ?? 0) + 1;
        eq(counts.accepted ?? 0, accepted === null ? 0 : 1, `seed ${seed} ${label}: exactly one accepted delivery after acceptance`);
        eq(counts.rejected ?? 0, rejected.size, `seed ${seed} ${label}: rejected count matches decisions`);
        eq(counts.withdrawn ?? 0, withdrawn.size, `seed ${seed} ${label}: withdrawn count matches decisions`);
        eq(counts.superseded ?? 0, superseded.size, `seed ${seed} ${label}: superseded count matches decisions`);
      };

      while (steps < 22 && !achieved) {
        steps += 1;
        const roll = seqRng();
        if (pending.length === 0 || roll < 0.34) {
          submit();
        } else if (roll < 0.56) {
          const idx = Math.floor(seqRng() * pending.length);
          const deliveryId = pending[idx];
          const res = expectOk(e.rejectKeyResultDelivery({ projectKey: project.key, krId, deliveryId, note: "property reject", ...owner }), `reject seed ${seed} step ${steps}`);
          eq(res.delivery.lifecycle, "rejected");
          pending.splice(idx, 1);
          rejected.add(deliveryId);
          expected = pending.length > 0 ? "pending_acceptance" : "rework";
          eq(res.keyResult.lifecycle, expected, `seed ${seed}: rejecting ${pending.length > 0 ? "one of several" : "the last"} pending delivery yields ${expected}`);
          const dup = e.rejectKeyResultDelivery({ projectKey: project.key, krId, deliveryId, note: "repeat", ...owner });
          eq(dup.ok, false, `seed ${seed}: duplicate reject must fail`);
          eq(dup.code, pending.length > 0 ? "DELIVERY_NOT_PENDING" : "KR_STATE_CONFLICT", `seed ${seed}: duplicate reject error code`);
          const accDup = e.acceptKeyResultDelivery({ projectKey: project.key, krId, deliveryId, ...owner });
          eq(accDup.ok, false, `seed ${seed}: rejected delivery cannot be accepted`);
          const wdDup = e.withdrawKeyResultDelivery({ deliveryId, krId, actorId: "owner", actorKind: "human", humanApprovalVerified: true });
          eq(wdDup.ok, false, `seed ${seed}: rejected delivery cannot be withdrawn`);
          eq(krState(), expected, `seed ${seed}: failed repeats leave state unchanged`);
        } else if (roll < 0.80) {
          const idx = Math.floor(seqRng() * pending.length);
          const deliveryId = pending[idx];
          const res = expectOk(e.withdrawKeyResultDelivery({ deliveryId, krId, actorId: "owner", actorKind: "human", humanApprovalVerified: true }), `withdraw seed ${seed} step ${steps}`);
          eq(res.delivery.lifecycle, "withdrawn");
          pending.splice(idx, 1);
          withdrawn.add(deliveryId);
          expected = pending.length > 0 ? "pending_acceptance" : "active";
          eq(res.keyResult.lifecycle, expected, `seed ${seed}: withdrawing ${pending.length > 0 ? "one of several" : "the last"} pending delivery yields ${expected}`);
          const dup = e.withdrawKeyResultDelivery({ deliveryId, krId, actorId: "owner", actorKind: "human", humanApprovalVerified: true });
          eq(dup.ok, false, `seed ${seed}: duplicate withdraw must fail`);
          const rejDup = e.rejectKeyResultDelivery({ projectKey: project.key, krId, deliveryId, ...owner });
          eq(rejDup.ok, false, `seed ${seed}: withdrawn delivery cannot be rejected`);
          eq(krState(), expected, `seed ${seed}: failed repeats leave state unchanged after withdraw`);
        } else {
          const idx = Math.floor(seqRng() * pending.length);
          const deliveryId = pending[idx];
          const noFlag = e.rejectKeyResultDelivery({ projectKey: project.key, krId, deliveryId, actorId: "owner", actorKind: "human" });
          eq(noFlag.ok, false, `seed ${seed}: reject without verified human flag must fail`);
          eq(noFlag.code, "HUMAN_GATE_REQUIRED", `seed ${seed}: reject human gate code`);
          const botRej = e.rejectKeyResultDelivery({ projectKey: project.key, krId, deliveryId, actorId: "bot_masq", actorKind: "bot", humanApprovalVerified: true });
          eq(botRej.ok, false, `seed ${seed}: bot reject with spoofed approval must fail`);
          eq(botRej.code, "HUMAN_GATE_REQUIRED", `seed ${seed}: bot reject gate code`);
          eq(krState(), "pending_acceptance", `seed ${seed}: denied human gates leave KR unchanged`);
          eq(history().filter((d) => d.lifecycle === "submitted").length, pending.length, `seed ${seed}: denied gates leave deliveries pending`);
          const noFlagAcc = e.acceptKeyResultDelivery({ projectKey: project.key, krId, deliveryId, actorId: "owner", actorKind: "human" });
          eq(noFlagAcc.ok, false, `seed ${seed}: accept without verified human flag must fail`);
          eq(noFlagAcc.code, "HUMAN_GATE_REQUIRED");
          const botAcc = e.acceptKeyResultDelivery({ projectKey: project.key, krId, deliveryId, actorId: "bot_masq", actorKind: "bot", humanApprovalVerified: true });
          eq(botAcc.ok, false, `seed ${seed}: bot accept with spoofed approval must fail`);
          eq(botAcc.code, "HUMAN_GATE_REQUIRED");
          const res = expectOk(e.acceptKeyResultDelivery({ projectKey: project.key, krId, deliveryId, note: "property accept", ...owner }), `accept seed ${seed} step ${steps}`);
          eq(res.achieved, true, `seed ${seed}: accepting a valid link satisfies requiredKinds=[link]`);
          eq(res.delivery.lifecycle, "accepted");
          eq(res.keyResult.lifecycle, "achieved");
          accepted = deliveryId;
          for (const other of pending) if (other !== deliveryId) superseded.add(other);
          pending.length = 0;
          expected = "achieved";
          achieved = true;
          const after = e.submitKeyResultDelivery({ projectKey: project.key, krId, kind: "link", target: "https://example.com/property/after-achieved", ...owner });
          eq(after.ok, false, `seed ${seed}: submit after achieved must fail`);
          eq(after.code, "KR_STATE_CONFLICT", `seed ${seed}: submit after achieved error code`);
          const reAcc = e.acceptKeyResultDelivery({ projectKey: project.key, krId, deliveryId, ...owner });
          eq(reAcc.ok, false, `seed ${seed}: second accept after achieved must fail`);
          eq(reAcc.code, "KR_STATE_CONFLICT", `seed ${seed}: accept after achieved error code`);
          const reRej = e.rejectKeyResultDelivery({ projectKey: project.key, krId, deliveryId, ...owner });
          eq(reRej.ok, false, `seed ${seed}: reject after achieved must fail`);
          eq(reRej.code, "KR_STATE_CONFLICT", `seed ${seed}: reject after achieved error code`);
          eq(krState(), "achieved", `seed ${seed}: achieved KR stays achieved`);
        }
        assertInvariants(`step ${steps}`);
      }

      if (!achieved) {
        if (pending.length === 0) submit();
        // Withdraw-only / reject-heavy sequences may end here: finish through the real human gate.
        const target = pending[0];
        const noFlag = e.acceptKeyResultDelivery({ projectKey: project.key, krId, deliveryId: target, actorId: "owner", actorKind: "human" });
        eq(noFlag.ok, false, `seed ${seed}: final accept without flag must fail`);
        eq(noFlag.code, "HUMAN_GATE_REQUIRED");
        eq(krState(), "pending_acceptance");
        const res = expectOk(e.acceptKeyResultDelivery({ projectKey: project.key, krId, deliveryId: target, note: "final", ...owner }), `final accept seed ${seed}`);
        eq(res.achieved, true);
        eq(res.delivery.lifecycle, "accepted");
        eq(res.keyResult.lifecycle, "achieved");
        accepted = target;
        for (const other of pending) if (other !== target) superseded.add(other);
        pending.length = 0;
        expected = "achieved";
        achieved = true;
        assertInvariants("final");
        const hist = history();
        eq(hist.filter((d) => d.lifecycle === "superseded").length, superseded.size, `seed ${seed}: accepted achievement supersedes siblings`);
        eq(hist.filter((d) => d.lifecycle === "accepted").map((d) => d.deliveryId), [target], `seed ${seed}: exactly the accepted delivery is accepted`);
      }
      check(achieved, `seed ${seed}: sequence reached achieved`);
      eq(krState(), "achieved", `seed ${seed}: final KR lifecycle is achieved`);
      eq(history().filter((d) => d.lifecycle === "submitted").length, 0, `seed ${seed}: no delivery is left submitted after achievement`);
    }
  } finally {
    rig.dispose();
  }
}

// ── Group: memory scope isolation ────────────────────────────────────────────────────────────
async function groupMemory() {
  const { resolveMemoryScope, AI_REMEMBER_ALLOWED_KINDS, isAiRememberAllowedKind, defaultDecayClassForMemoryKind } = host;

  // AI allowlist + decay classification.
  eq([...AI_REMEMBER_ALLOWED_KINDS].sort().join(","), "artifact,fact,identity,lesson,preference,procedure,rule");
  for (const kind of AI_REMEMBER_ALLOWED_KINDS) eq(isAiRememberAllowedKind(kind), true, `allowed kind ${kind}`);
  for (const kind of ["episode", "", "RULE", " rule", "lore", null, undefined, 1]) eq(isAiRememberAllowedKind(kind), false, `disallowed kind ${JSON.stringify(kind)}`);
  for (const kind of ["rule", "identity", "procedure", " RULE ", "Procedure"]) eq(defaultDecayClassForMemoryKind(kind), "permanent", `permanent decay for ${kind}`);
  for (const kind of ["episode", " EPISODE "]) eq(defaultDecayClassForMemoryKind(kind), "fast", `fast decay for ${kind}`);
  for (const kind of ["lesson", "preference", "artifact", "fact", "unknown", "", null]) eq(defaultDecayClassForMemoryKind(kind), "slow", `slow decay for ${JSON.stringify(kind)}`);

  // Hand-picked isolation matrix.
  const cases = [
    [{ botId: "bot_a" }, true, "bot", "bot_a", "omitted scopeKind + real botId resolves to that BOT"],
    [{ botId: "  bot_a  " }, true, "bot", "bot_a", "botId is trimmed"],
    [{ botId: "bot_b" }, true, "bot", "bot_b", "different botId resolves to different scope"],
    [{ scopeKind: "bot", scopeId: "bot_a", botId: "bot_b" }, true, "bot", "bot_a", "explicit bot scopeId wins (no silent switch to caller botId)"],
    [{ scopeKind: "bot", scopeId: " bot_x ", botId: "bot_y" }, true, "bot", "bot_x", "explicit bot scopeId trimmed"],
    [{ scopeKind: "bot", scopeId: "bot_x", allowExplicitBotScope: true }, true, "bot", "bot_x", "verified owner admin may target explicit bot scope"],
    [{ scopeKind: "bot", scopeId: "bot_x" }, false, null, null, "explicit bot scope without botId or opt-in is rejected"],
    [{ scopeKind: "bot", scopeId: "bot_x", allowExplicitBotScope: false }, false, null, null, "explicit false opt-in is rejected"],
    [{ scopeKind: "project", scopeId: "proj_a", botId: "bot_a" }, true, "project", "proj_a", "explicit project scope outranks botId"],
    [{ scopeKind: "project", scopeId: "  " }, false, null, null, "project scope requires scopeId"],
    [{ scopeKind: "project" }, false, null, null, "project scope with no scopeId rejected"],
    [{ scopeKind: "role", scopeId: "role_x" }, true, "role", "role_x", "legacy role scope preserved"],
    [{ scopeKind: "role" }, false, null, null, "role scope requires scopeId"],
    [{ scopeKind: "session", scopeId: "sess_1", botId: "bot_a" }, true, "session", "sess_1", "explicit session scope keeps explicit id"],
    [{ scopeKind: "session", sessionUid: "sess_uid_2", botId: "bot_a" }, true, "session", "sess_uid_2", "session scope falls back to sessionUid"],
    [{ scopeKind: "session" }, false, null, null, "session scope with no id/sessionUid rejected"],
    [{ scopeKind: "session", scopeId: "  " }, false, null, null, "session scope blank id rejected"],
    [{ scopeKind: "bot", scopeId: "session:fake", botId: "bot_a" }, false, null, null, "session: placeholder cannot pose as BOT scopeId"],
    [{ botId: "session:fake" }, false, null, null, "session: placeholder cannot pose as botId"],
    [{ botId: "SESSION:UPPER" }, false, null, null, "session: placeholder is case-insensitive"],
    [{ scopeId: "session:fake" }, false, null, null, "session: scopeId without botId rejected"],
    [{ scopeId: "bot_a" }, false, null, null, "bare scopeId without scopeKind/botId unresolved"],
    [{}, false, null, null, "empty input fails closed"],
    [{ scopeKind: "weird", scopeId: "x" }, false, null, null, "unknown scopeKind with no botId fails closed"],
    [{ scopeKind: "weird", botId: "bot_a" }, true, "bot", "bot_a", "unknown/omitted scopeKind with real botId resolves to bot scope"],
    [{ scopeKind: "session", scopeId: "session:already", botId: "bot_a" }, true, "session", "session:already", "session scope may carry a session: id"],
    [{ scopeKind: "project", scopeId: "session:not-a-bot", botId: "bot_a" }, true, "project", "session:not-a-bot", "project scopeId is not a BOT scope"],
  ];
  for (const [input, ok, kind, id, label] of cases) {
    const res = resolveMemoryScope(input);
    eq(res.ok, ok, `${label}: ok`);
    if (ok) {
      eq(res.scopeKind, kind, `${label}: scopeKind`);
      eq(res.scopeId, id, `${label}: scopeId`);
    } else {
      eq(res.code, "MEMORY_SCOPE_UNRESOLVED", `${label}: error code`);
      check(typeof res.message === "string" && res.message.length > 0, `${label}: error message`);
    }
  }
  eq(resolveMemoryScope({ botId: "bot_a" }).scopeId === resolveMemoryScope({ botId: "bot_b" }).scopeId, false, "different BOTs never share a resolved scope");
  {
    const asProject = resolveMemoryScope({ scopeKind: "project", scopeId: "p1" });
    const asSession = resolveMemoryScope({ scopeKind: "session", scopeId: "p1" });
    eq(`${asProject.scopeKind}:${asProject.scopeId}` === `${asSession.scopeKind}:${asSession.scopeId}`, false, "same raw id in different kinds stays isolated");
  }

  // Exhaustive + seeded input grid with safety invariants.
  const kindsPool = [undefined, null, "bot", "project", "role", "session", "weird"];
  const idsPool = [undefined, null, "", "   ", "bot_a", "proj_a", "session:fake", "SESSION:X", " s1 ", "role_x"];
  const botsPool = [undefined, null, "", "bot_a", "bot_b", "session:fake", " bot_c "];
  const sessionsPool = [undefined, "sess_1", "sess_2"];
  const optPool = [undefined, false, true];
  let grid = 0;
  for (const scopeKind of kindsPool) {
    for (const scopeId of idsPool) {
      for (const botId of botsPool) {
        for (const sessionUid of sessionsPool) {
          for (const allowExplicitBotScope of optPool) {
            const input = { scopeKind, scopeId, botId, sessionUid, allowExplicitBotScope };
            const res = resolveMemoryScope(input);
            const label = `grid#${grid} ${JSON.stringify(input)}`;
            grid += 1;
            eq(resolveMemoryScope(input), res, `${label}: deterministic`);
            if (res.ok) {
              check(["bot", "project", "role", "session"].includes(res.scopeKind), `${label}: known output scopeKind`);
              check(typeof res.scopeId === "string" && res.scopeId.length > 0 && res.scopeId === res.scopeId.trim(), `${label}: trimmed non-empty output scopeId`);
              if (res.scopeKind === "bot") {
                eq(/^session:/i.test(res.scopeId), false, `${label}: a BOT scope can never be a session: placeholder`);
                eq(res.scopeId, res.scopeId.trim(), `${label}: BOT scopeId trimmed`);
              }
            } else {
              eq(res.code, "MEMORY_SCOPE_UNRESOLVED", `${label}: fail-closed code`);
            }
            // Key safety rules derived independently from the documented contract.
            if (scopeKind === "session" && !(typeof scopeId === "string" && scopeId.trim()) && !(typeof sessionUid === "string" && sessionUid.trim())) {
              eq(res.ok, false, `${label}: explicit session without any id fails`);
            }
            if ((scopeKind === "project" || scopeKind === "role") && !(typeof scopeId === "string" && scopeId.trim())) {
              eq(res.ok, false, `${label}: explicit project/role without scopeId fails`);
            }
            const nonEmptyId = (v) => typeof v === "string" && v.trim().length > 0;
            const realBot = nonEmptyId(botId) && !/^session:/i.test(botId.trim());
            const botIdIsPlaceholder = typeof botId === "string" && /^session:/i.test(botId.trim());
            const projectRoleAnchor = (scopeKind === "project" || scopeKind === "role") && nonEmptyId(scopeId);
            const sessionAnchor = scopeKind === "session" && (nonEmptyId(scopeId) || nonEmptyId(sessionUid));
            const explicitBotAnchor = scopeKind === "bot" && nonEmptyId(scopeId) && !/^session:/i.test(scopeId.trim())
              && (realBot || (!botIdIsPlaceholder && allowExplicitBotScope === true));
            const scopeIdIsSessionPlaceholder = nonEmptyId(scopeId) && /^session:/i.test(scopeId.trim());
            const bareBotAnchor = scopeKind !== "project" && scopeKind !== "role" && scopeKind !== "session"
              && realBot && !(scopeKind === "bot" && nonEmptyId(scopeId)) && !scopeIdIsSessionPlaceholder;
            const anchor = projectRoleAnchor || sessionAnchor || explicitBotAnchor || bareBotAnchor;
            eq(res.ok, anchor, `${label}: resolution must agree with the documented ownership anchors`);
            if (res.ok && res.scopeKind === "bot") {
              const explicitBot = scopeKind === "bot" && nonEmptyId(scopeId) && !/^session:/i.test(scopeId.trim());
              if (explicitBot) eq(res.scopeId, scopeId.trim(), `${label}: explicit BOT scopeId preserved`);
              else eq(res.scopeId, botId.trim(), `${label}: BOT scope defaults to bound botId`);
              if (explicitBot && !realBot) eq(allowExplicitBotScope, true, `${label}: explicit BOT scope without real botId requires opt-in`);
            }
          }
        }
      }
    }
  }
  eq(grid, 7 * 10 * 7 * 3 * 3, "exhaustive memory-scope grid covers all combinations");

  const rng = mulberry32(0x5c0be);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  for (let i = 0; i < 200; i += 1) {
    const input = {
      scopeKind: pick(kindsPool), scopeId: pick(idsPool), botId: pick(botsPool),
      sessionUid: pick(sessionsPool), allowExplicitBotScope: pick(optPool),
    };
    const res = resolveMemoryScope(input);
    eq(resolveMemoryScope({ ...input }), res, `random memory-scope determinism #${i}`);
    if (res.ok && res.scopeKind === "bot") eq(/^session:/i.test(res.scopeId), false, `random memory-scope #${i}: no session: BOT scope`);
  }
}

// ── Group: dsh-adapter self-reference + sensitive filter ─────────────────────────────────────
async function groupAdapter() {
  const extract = host.extractDshLiveEvent;
  const LIB = "superfish_project_resource";
  const SECRET = "Zx9Qp7Rk4CredentialSentinel";
  const meta = { sessionId: "prop-adapter-session", origin: "main" };
  const userEvent = (data = {}) => ({
    seq: 10,
    type: "user/message",
    data: {
      role: "user",
      id: "msg_normal_prop",
      source: { kind: "user", rpcId: "rpc-ui-prop" },
      content: [{ type: "text", text: "普通的人类消息" }],
      ...data,
    },
  });

  // 1. Self-referential SuperFish prompts are skipped (text starts with [SuperFish / 【SuperFish）。
  const selfTexts = [
    "[SuperFish 委托续做｜事件驱动，仅发给唯一责任会话，不是群聊广播]\n委托：dlg_1",
    "  [SuperFish 提问路由 · 上级] 下级执行会话发来提问",
    "\n\t[superfish 小写前缀] 内容",
    "【SuperFish 升级工单 · 项目经理】 请处理",
    "【SuperFish 动态委派任务】 请执行",
  ];
  for (const text of selfTexts) {
    const out = extract(meta, userEvent({ content: [{ type: "text", text }] }), {});
    eq(out.segments.length, 0, `self-referential SuperFish text must not become a corpus segment: ${JSON.stringify(text.slice(0, 32))}`);
    eq(out.skippedReason, "self_referential_message", `self-reference skippedReason for ${JSON.stringify(text.slice(0, 24))}`);
  }
  // Synthetic ids/rpcIds even when the text itself looks ordinary.
  for (const data of [
    { id: "msg_sf_123" },
    { id: "msg_sf_" },
    { source: { kind: "user", rpcId: "sf-req-1" } },
    { source: { kind: "user", rpcId: "SF_2" } },
    { source: { kind: "user", rpcId: "  sf-3  " } },
    { source: { kind: "schedule", rpcId: "sf-sched-9" } },
  ]) {
    const out = extract(meta, userEvent(data), {});
    eq(out.segments.length, 0, `synthetic id/rpcId must be skipped: ${JSON.stringify(data)}`);
    eq(out.skippedReason, "self_referential_message", `synthetic id/rpcId reason: ${JSON.stringify(data)}`);
  }
  // event-level id / msgId also count as msg_sf_*.
  {
    const out = extract(meta, { seq: 10, type: "user/message", id: "msg_sf_event_level", data: { role: "user", source: { kind: "user", rpcId: "rpc-ui-prop" }, content: [{ type: "text", text: "普通消息" }] } }, {});
    eq(out.segments.length, 0, "event-level msg_sf_ id must be skipped");
    eq(out.skippedReason, "self_referential_message");
  }
  // Skipped synthetic prompts never enter dialogueSeqs (so compaction cannot resurrect them).
  {
    const dialogueSeqs = new Set();
    const out = extract(meta, userEvent({ content: [{ type: "text", text: "[SuperFish 委托续做] x" }] }), { dialogueSeqs });
    eq(out.segments.length, 0);
    eq(dialogueSeqs.size, 0, "self-referential prompt is not tracked as human dialogue");
    const normalOut = extract(meta, userEvent(), { dialogueSeqs });
    eq(normalOut.segments.length, 1);
    eq(dialogueSeqs.has(10), true, "ordinary human message is still tracked as dialogue");
  }

  // 2. Positive controls: ordinary human text still yields exactly one user segment (no over-filtering).
  const normalTexts = [
    "普通的人类消息",
    "请解释 SuperFish 是什么",
    "[其他] 普通消息",
    "SuperFish",
    "【普通】SuperFish 讨论",
    "前缀 [SuperFish] 不应命中",
    "superfish 全小写但不在句首方括号",
  ];
  for (const text of normalTexts) {
    const out = extract(meta, userEvent({ content: [{ type: "text", text }], id: "msg_normal_prop", source: { kind: "user", rpcId: "rpc-ui-prop" } }), {});
    eq(out.segments.length, 1, `ordinary user text must be ingested: ${JSON.stringify(text)}`);
    eq(out.segments[0].role, "user");
    eq(out.segments[0].text, text);
    eq(out.skippedReason, null);
  }
  // Only USER messages: an assistant message that quotes a SuperFish marker is not a self prompt.
  {
    const out = extract(meta, { seq: 12, type: "assistant/message", data: { role: "assistant", content: [{ type: "text", text: "[SuperFish] 相关回答" }] } }, {});
    eq(out.segments.length, 1, "assistant text is not filtered by the user-message self-reference rule");
    eq(out.segments[0].role, "assistant");
  }

  // 3. Sensitive filters: private library tool is never summarized in ANY tool-name shape.
  const leakyResult = (extra) => ({ seq: 7, type: "tool/result", data: { status: "ok", summary: `revealed ${SECRET}`, ...extra } });
  const libShapes = [
    { toolName: LIB },
    { message: { toolName: LIB } },
    { tool_call: { id: "c-lib", name: LIB } },
    { tool_use: { type: "tool_use", id: "c-lib", name: LIB } },
    { toolCallId: "c-msg-call", message: { tool_call: { id: "c-msg-call", name: LIB } } },
  ];
  for (const shape of libShapes) {
    const out = extract(meta, leakyResult(shape), { toolCallCache: new Map() });
    eq(out.segments.length, 0, `private library tool result must not be summarized: ${JSON.stringify(shape)}`);
    eq(out.skippedReason, "private_library_tool");
    eq(JSON.stringify(out).includes(SECRET), false, "private library output never leaks into extractor output");
  }
  // Durable cross-round memo: tool/call names only, never arguments; the next round's result is skipped.
  {
    const toolCallCache = new Map();
    const callOut = extract(meta, {
      seq: 1, type: "tool/call",
      data: { turn: 1, step: 1, callId: "c-toolcall", name: LIB, arguments: JSON.stringify({ action: "reveal", id: "sfcred://prop" }) },
    }, { toolCallCache });
    eq(callOut.segments.length, 0);
    eq(callOut.skippedReason, "tool_call_memo");
    eq(toolCallCache.get("c-toolcall"), { toolName: LIB }, "memo keeps only the tool name");
    eq(JSON.stringify([...toolCallCache]).includes("sfcred://"), false, "memo never keeps library arguments");
    const afterCall = extract(meta, leakyResult({ toolCallId: "c-toolcall" }), { toolCallCache });
    eq(afterCall.segments.length, 0, "second-round result resolves the memoized library call");
    eq(afterCall.skippedReason, "private_library_tool");
  }
  // The memo is sticky: a later ordinary tool/call with the same callId cannot downgrade protection.
  {
    const stickyCache = new Map([["c-sticky", { toolName: LIB }]]);
    extract(meta, { seq: 14, type: "tool/call", data: { callId: "c-sticky", name: "read", arguments: "{}" } }, { toolCallCache: stickyCache });
    eq(stickyCache.get("c-sticky"), { toolName: LIB }, "library memo is never overwritten");
    const out = extract(meta, leakyResult({ toolCallId: "c-sticky" }), { toolCallCache: stickyCache });
    eq(out.skippedReason, "private_library_tool");
    eq(out.segments.length, 0);
  }
  // Assistant tool blocks memoize the call id so a later unlabeled result is still attributable.
  for (const [blockType, idKey] of [["tool-call", "id"], ["tool_call", "toolCallId"], ["tool_use", "id"]]) {
    const cache = new Map();
    extract(meta, { seq: 1, type: "assistant/message", data: { message: { content: [{ type: blockType, [idKey]: `c-${blockType}`, name: LIB, arguments: SECRET, input: SECRET }] } } }, { toolCallCache: cache });
    eq(cache.get(`c-${blockType}`), { toolName: LIB }, `${blockType} block memo keeps only tool name`);
    const out = extract(meta, leakyResult({ toolCallId: `c-${blockType}` }), { toolCallCache: cache });
    eq(out.skippedReason, "private_library_tool", `${blockType} block protects its later result`);
    eq(out.segments.length, 0);
  }

  // 4. Unknown tool is fail-closed: sensitive payload gets its own reason, benign still skipped.
  const sensitivePayloads = [
    { secret: SECRET },
    { password: SECRET },
    { "密码": SECRET },
    { output: `sfcred://prop/${SECRET}` },
    { output: "API Key: sk-123456789012345678901234567890123456" },
    { output: `password=${SECRET}` },
    { nested: { deeper: [{ token: SECRET }] } },
  ];
  for (const payload of sensitivePayloads) {
    const out = extract(meta, leakyResult({ toolCallId: "ghost-prop", message: { content: [{ type: "text", text: JSON.stringify(payload) }] } }), { toolCallCache: new Map() });
    eq(out.segments.length, 0, `unknown tool sensitive payload must skip: ${JSON.stringify(Object.keys(payload))}`);
    eq(out.skippedReason, "unknown_tool_sensitive", `unknown sensitive reason: ${JSON.stringify(Object.keys(payload))}`);
    eq(JSON.stringify(out).includes(SECRET), false, "unknown sensitive payload never copied into output");
  }
  {
    const cleanUnknown = (toolCallId) => ({ seq: 11, type: "tool/result", data: { toolCallId, status: "ok", output: "ok" } });
    const benign = extract(meta, cleanUnknown("ghost-benign"), { toolCallCache: new Map() });
    eq(benign.segments.length, 0, "unknown tool benign payload still fails closed");
    eq(benign.skippedReason, "unknown_tool_fail_closed", "unknown tool benign payload reason");
    const credOpt = extract(meta, cleanUnknown("ghost-cred"), { toolCallCache: new Map(), credentialSession: true });
    eq(credOpt.skippedReason, "unknown_tool_credential_session");
    eq(credOpt.segments.length, 0);
    const credCache = extract(meta, cleanUnknown("ghost-cred-cache"), { toolCallCache: new Map([["other", { toolName: LIB }]]) });
    eq(credCache.skippedReason, "unknown_tool_credential_session", "session touching the credential library fails closed for unknown tools");
    eq(credCache.segments.length, 0);
  }
  // Positive control: a confirmed ordinary public tool result is still summarized.
  for (const toolName of ["read", "grep", "glob", "write", "edit"]) {
    const out = extract(meta, { seq: 13, type: "tool/result", data: { toolName, toolCallId: "c-normal", status: "ok", summary: "operation ok" } }, { toolCallCache: new Map() });
    eq(out.segments.length, 1, `known ordinary tool summary must still be emitted: ${toolName}`);
    eq(out.segments[0].toolName, toolName);
    eq(out.segments[0].toolStatus, "ok");
    check(out.segments[0].text.includes(`[tool:${toolName}]`), `summary carries [tool:${toolName}]`);
  }
  // Multi-round memo: ordinary tool/call -> result with only toolCallId still summarizes.
  {
    const cache = new Map();
    extract(meta, { seq: 20, type: "tool/call", data: { callId: "c-read-round", name: "read", arguments: JSON.stringify({ path: "a.txt" }) } }, { toolCallCache: cache });
    const out = extract(meta, { seq: 21, type: "tool/result", data: { toolCallId: "c-read-round", status: "ok", summary: "read ok" } }, { toolCallCache: cache });
    eq(out.segments.length, 1, "ordinary tool/call memo lets a later result summarize");
    eq(out.segments[0].toolName, "read");
    eq(out.skippedReason, null);
  }
}

// ── Runner ───────────────────────────────────────────────────────────────────────────────────
const GROUP_FUNCS = {
  policy: groupPolicy,
  path: groupPath,
  delegation: groupDelegation,
  kr: groupKr,
  memory: groupMemory,
  adapter: groupAdapter,
};

async function runSelected(groupNames) {
  for (const name of groupNames) {
    const before = state.assertions;
    try {
      await GROUP_FUNCS[name]();
      const used = state.assertions - before;
      state.groups.push({ name, ok: true, assertions: used });
      console.log(`  PASS ${name} (${used} assertions)`);
    } catch (err) {
      const used = state.assertions - before;
      state.groups.push({ name, ok: false, assertions: used, error: err });
      console.error(`  FAIL ${name} (${used} assertions): ${err && err.message ? err.message : String(err)}`);
      if (err && err.stack && process.env.PROPERTY_MATRIX_TRACE === "1") console.error(err.stack);
    }
  }
  return state.groups.every((g) => g.ok);
}

// ── Mutation self-proof (isolated copies + child processes; never mutates the worktree) ─────
const MUTATIONS = [
  {
    label: "policy-human-gate-fail-open",
    group: "policy",
    file: "lib/index.js",
    from: "if (isHumanGated && input.humanApprovalVerified !== true) return {",
    to: "if (isHumanGated && input.humanApprovalVerified === undefined) return {",
  },
  {
    label: "policy-normalization-dropped",
    group: "policy",
    file: "lib/index.js",
    from: 'value.replace(/[\\s\\u0000-\\u001f\\u007f]+/g, "").toLowerCase()',
    to: "value.trim()",
  },
  {
    label: "path-posix-kind-collapse",
    group: "path",
    file: "lib/index.js",
    from: 'if (parts.kind === "posix") return renderPathParts(parts);',
    to: 'if (parts.kind === "posix") return renderPathParts(parts).replace(/^\\/+/, "");',
  },
  {
    label: "delegation-terminal-escape",
    group: "delegation",
    file: "src/domain/delegations.ts",
    from: "  done: [],",
    to: '  done: ["active"],',
  },
  {
    label: "delegation-transition-replay-accepted",
    group: "delegation",
    file: "lib/index.js",
    from: "INSERT OR IGNORE INTO sf_delegation_transitions",
    to: "INSERT OR REPLACE INTO sf_delegation_transitions",
  },
  {
    label: "kr-evidence-min-ignored",
    group: "kr",
    file: "lib/index.js",
    from: "satisfied: missingKinds.length === 0 && accepted.length >= spec.minValidDeliveries,",
    to: "satisfied: missingKinds.length === 0,",
  },
  {
    label: "kr-reject-one-of-many-to-rework",
    group: "kr",
    file: "lib/index.js",
    from: "if (Number(remaining?.n ?? 0) === 0) this.db.prepare(\"UPDATE sf_project_key_results SET lifecycle = 'rework'",
    to: "if (true) this.db.prepare(\"UPDATE sf_project_key_results SET lifecycle = 'rework'",
  },
  {
    label: "memory-session-placeholder-bot-scope",
    group: "memory",
    file: "lib/index.js",
    from: "if (rawScopeId.length > 0 && isSessionPlaceholderId(rawScopeId)) return {",
    to: "if (false && rawScopeId.length > 0 && isSessionPlaceholderId(rawScopeId)) return {",
  },
  {
    label: "adapter-self-reference-filter-bypassed",
    group: "adapter",
    file: "lib/index.js",
    from: "if (isSuperfishSelfReferentialUserMessage(data, text, msgId)) return {",
    to: "if (false && isSuperfishSelfReferentialUserMessage(data, text, msgId)) return {",
  },
  {
    label: "adapter-sensitive-reason-downgraded",
    group: "adapter",
    file: "lib/index.js",
    from: ': payloadHasSensitiveTraits(data) ? "unknown_tool_sensitive"',
    to: ': false ? "unknown_tool_sensitive"',
  },
];

function copyTreeForMutation(dest) {
  mkdirSync(join(dest, "scripts"), { recursive: true });
  cpSync(join(PLUGIN_DIR, "src"), join(dest, "src"), { recursive: true });
  cpSync(join(PLUGIN_DIR, "lib"), join(dest, "lib"), {
    recursive: true,
    filter: (source) => !source.endsWith(".map"),
  });
  copyFileSync(join(PLUGIN_DIR, "package.json"), join(dest, "package.json"));
  copyFileSync(join(PLUGIN_DIR, "scripts", "toolchain.mjs"), join(dest, "scripts", "toolchain.mjs"));
  mkdirSync(join(dest, "scripts", "lib"), { recursive: true });
  copyFileSync(join(PLUGIN_DIR, "scripts", "lib", "cli.mjs"), join(dest, "scripts", "lib", "cli.mjs"));
  copyFileSync(SELF, join(dest, "scripts", "verify-property-matrix.mjs"));
}

function runInCopy(copyRoot, groupCsv) {
  const res = spawnSync(process.execPath, [
    join(copyRoot, "scripts", "verify-property-matrix.mjs"),
    "--groups", groupCsv,
    "--no-self-proof",
  ], {
    cwd: copyRoot,
    env: { ...process.env, PROPERTY_MATRIX_TRACE: "" },
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { status: res.status, signal: res.signal, error: res.error, out: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
}

async function runSelfProof() {
  const root = mkdtempSync(join(tmpdir(), "sf-property-matrix-selfproof-"));
  const before = state.assertions;
  let killed = 0;
  try {
    // Unmutated control copy must stay green — proves the judge is not a no-op.
    const controlDir = join(root, "control");
    copyTreeForMutation(controlDir);
    const control = runInCopy(controlDir, GROUPS.join(","));
    if (control.status !== 0) {
      throw new Error(`unmutated control copy must pass (status=${String(control.status)}):\n${control.out.slice(-4000)}`);
    }
    state.assertions += 1;
    console.log(`  PASS self-proof control copy (exit 0, ${GROUPS.length} groups)`);

    for (const mutation of MUTATIONS) {
      const dir = join(root, mutation.label);
      copyTreeForMutation(dir);
      const target = join(dir, mutation.file);
      const original = readFileSync(target, "utf8").replace(/\r\n/g, "\n");
      const occurrences = original.split(mutation.from).length - 1;
      if (occurrences !== 1) {
        throw new Error(`mutation ${mutation.label}: anchor must occur exactly once in ${mutation.file}, found ${occurrences}`);
      }
      writeFileSync(target, original.replace(mutation.from, mutation.to), "utf8");
      const res = runInCopy(dir, mutation.group);
      if (res.status === 0) {
        throw new Error(`mutation ${mutation.label}: mutated copy stayed GREEN (${mutation.group}) — property has an assertion blind spot`);
      }
      if (!res.out.includes(`FAIL ${mutation.group}`)) {
        throw new Error(`mutation ${mutation.label}: non-zero exit (${String(res.status)}) without a 'FAIL ${mutation.group}' assertion line:\n${res.out.slice(-2500)}`);
      }
      state.assertions += 1;
      killed += 1;
      console.log(`  KILLED ${mutation.label} -> ${mutation.group} turned red (exit ${String(res.status)}; anchor ${mutation.file})`);
    }
    state.assertions += 1;
    console.log(`  PASS self-proof ${killed}/${MUTATIONS.length} single-point mutations killed in isolated copies`);
  } finally {
    safeRm(root);
  }
  return { killed, total: MUTATIONS.length, assertions: state.assertions - before };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return 0;
  }
  const selected = opts.groups ?? GROUPS;
  const wantSelfProof = opts.selfProof === true || (opts.selfProof === null && opts.groups === null);
  const runtime = process.versions.electron ? `Electron Node ${process.version}` : `Node ${process.version}`;
  console.log(`[verify-property-matrix] ${runtime} | root=${PLUGIN_DIR} | groups=${selected.join(",")} | selfProof=${wantSelfProof ? "on" : "off"}`);

  // Harness determinism: the inline PRNG must be reproducible.
  {
    const a = mulberry32(0xdecafbad);
    const b = mulberry32(0xdecafbad);
    const c = mulberry32(0xdecafbae);
    const sa = Array.from({ length: 8 }, () => a());
    const sb = Array.from({ length: 8 }, () => b());
    const sc = Array.from({ length: 8 }, () => c());
    check(sa.every((v) => v >= 0 && v < 1), "PRNG values are fractions in [0,1)");
    eq(sa, sb, "same seed produces the same sequence");
    check(sa.join(",") !== sc.join(","), "different seeds produce different sequences");
  }

  const started = Date.now();
  const ok = await runSelected(selected);
  const total = state.assertions;
  if (!ok) {
    const failed = state.groups.filter((g) => !g.ok);
    console.error(`\n[verify-property-matrix] FAIL: ${failed.length} group(s) failed (${failed.map((g) => g.name).join(", ")}); ${total} assertions reached`);
    return 1;
  }
  let proof = null;
  if (wantSelfProof) {
    try {
      proof = await runSelfProof();
    } catch (err) {
      console.error(`\n[verify-property-matrix] FAIL self-proof: ${err && err.message ? err.message : String(err)}`);
      return 1;
    }
  }
  const ms = Date.now() - started;
  const proofText = proof ? `, self-proof control + ${proof.killed}/${proof.total} mutants killed` : ", self-proof skipped";
  console.log(`\n[verify-property-matrix] PASS (${selected.length} group(s), ${state.assertions} assertions${proofText}, ${ms}ms)`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main();
}
