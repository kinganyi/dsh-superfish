#!/usr/bin/env node
/**
 * R-07 security regression suite (`scripts/verify-r07-security.mjs`).
 *
 * Covers the Wave-0 R-07 hardening:
 *  - PolicyEngine identity/capability/scope normalization (L2 Deny, L4 restricted, L5 human gate)
 *  - path-utils leading-slash / UNC escape fixes and allowedPaths fail-closed semantics
 *  - write-scope target keys (`to`/`new_path`/`newPath`/`target`), realpath/junction checks,
 *    relative-path resolution against agent.cwd and Shell-tool gating when a scope is locked
 *  - role resolution: same-project casual session can no longer inherit a pinned PM membership;
 *    `allowUnverifiedDefaultPm` is fail-closed by default; role context requires exact session bind
 *  - EngineForTools narrow allowlist, human gates for deleteProject / artifacts root /
 *    approveGoalProposal / decideHighRiskApproval / approveOutboundRequest / createPolicy /
 *    revokePolicy, membership-derived KR delivery permission, and awaiting_human ticket closure
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  evaluateSixLayerPolicy,
  policyVeto,
  comparablePathKey,
  hasPathTraversal,
  isAbsolutePathString,
  isSameOrSubPathKey,
  normalizeConstraintPathKey,
  normalizePathKey,
  evaluateWriteScope,
  extractTargetPathsFromArgs,
  isPathWithinScope,
  isShellToolName,
  resolveCallerProjectRole,
  installAgentScopeGuards,
  resolveScopePathWithRealpath,
  buildGovernanceToolDefinitions,
  buildAllSuperfishToolDefinitions,
} = hostMod;

const tempDirs = [];
function makeTempDir(tag) {
  const dir = mkdtempSync(join(tmpdir(), `sf-r07-${tag}-`));
  tempDirs.push(dir);
  return dir;
}
function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    /* ignore */
  }
}
function newHandle(tag, ctxExtras = {}) {
  const dir = makeTempDir(tag);
  const handle = applyForTest(
    { webServer: { register: () => () => {} }, ...ctxExtras },
    { dataDir: join(dir, "data"), aiWorkerEnabled: false },
  );
  return { dir, handle };
}
function createEventHub() {
  const map = new Map();
  return {
    on(event, listener) {
      let set = map.get(event);
      if (!set) {
        set = new Set();
        map.set(event, set);
      }
      set.add(listener);
      return () => set.delete(listener);
    },
    emit(event, ...args) {
      const set = map.get(event);
      if (!set) return;
      for (const fn of [...set]) fn(...args);
    },
    listenerCount(event) {
      return map.get(event)?.size ?? 0;
    },
  };
}

const failures = [];
let passed = 0;
const ONLY = (process.env.R07_ONLY ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
async function test(name, fn) {
  if (ONLY.length > 0 && !ONLY.some((p) => name.startsWith(`${p}.`) || name.startsWith(`${p} `))) return;
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

// ── 1. path-utils: path kind preservation, traversal & normalization ───────────────────────────
await test("T1. path-utils: leading slash / UNC no longer collapse into relative prefixes", () => {
  assert.equal(normalizeConstraintPathKey("/src/safe/x"), "/src/safe/x");
  assert.equal(normalizeConstraintPathKey("src/safe"), "src/safe");
  assert.equal(isSameOrSubPathKey(normalizeConstraintPathKey("/src/safe/x"), normalizeConstraintPathKey("src/safe")), false, "absolute POSIX path must not match relative allowedPaths prefix");
  assert.equal(normalizeConstraintPathKey("\\\\src\\safe\\x"), "//src/safe/x");
  assert.equal(normalizeConstraintPathKey("//SRC/SAFE/X"), "//src/safe/x");
  assert.equal(isSameOrSubPathKey(normalizeConstraintPathKey("\\\\src\\safe\\x"), normalizeConstraintPathKey("src/safe")), false, "UNC path must not match relative allowedPaths prefix");
  assert.equal(isSameOrSubPathKey(normalizeConstraintPathKey("/SRC/SAFE/x"), normalizeConstraintPathKey("/src/safe")), false, "POSIX absolute paths stay case-sensitive");
  assert.equal(normalizeConstraintPathKey("I:\\Work\\Safe\\X"), "i:/work/safe/x");
  assert.equal(isSameOrSubPathKey(normalizeConstraintPathKey("I:/WORK/SAFE/a.ts"), normalizeConstraintPathKey("i:/work/safe")), true);
  assert.equal(isSameOrSubPathKey(normalizeConstraintPathKey("I:/work/safe2/a.ts"), normalizeConstraintPathKey("i:/work/safe")), false);
  assert.equal(normalizePathKey("/a/./b/"), "/a/b");
  assert.equal(normalizePathKey("\\\\?\\C:\\Data\\X"), "c:/data/x");
  assert.equal(normalizePathKey("///a//b/"), "//a/b");
  assert.equal(comparablePathKey("\\\\SRV\\Share\\A"), "//srv/share/a");
  assert.equal(hasPathTraversal("a/../b"), true);
  assert.equal(hasPathTraversal("a/.. /b"), true, "Win32 trailing-space parent segment");
  assert.equal(hasPathTraversal("a/.../b"), true, "Win32 dots-only parent segment");
  assert.equal(hasPathTraversal("a/\0b"), true);
  assert.equal(hasPathTraversal("a/..b/c"), false);
  assert.equal(hasPathTraversal("a/b/c"), false);
  assert.equal(isAbsolutePathString("\\\\server\\share\\x"), true);
  assert.equal(isAbsolutePathString("//server/share/x"), true);
  assert.equal(isAbsolutePathString("\\rooted"), true);
  assert.equal(isAbsolutePathString("C:/x"), true);
  assert.equal(isAbsolutePathString("src/x"), false);
});

// ── 2. PolicyEngine normalization & precedence ───────────────────────────────────────────────
const BASE_POLICY = {
  policyId: "pol_base",
  subjectKind: "bot",
  subjectId: "bot_worker_1",
  capability: "executor.dispatch",
  scopeKind: "host",
  scopeId: "exe_1",
  effect: "allow",
  constraints: {},
  grantedBy: "owner",
  grantedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: null,
  revokedAt: null,
  reason: "base",
};
function policy(over) {
  return { ...BASE_POLICY, ...over };
}
function input(over) {
  return { actorKind: "bot", actorId: "bot_worker_1", capability: "executor.dispatch", scopeKind: "host", scopeId: "exe_1", ...over };
}

await test("T2. PolicyEngine: whitespace/case/alias normalization keeps L2 Deny above every allow", () => {
  const dirtyDeny = policy({
    policyId: "pol_deny",
    subjectKind: " BOT ",
    subjectId: " BOT_WORKER_1 ",
    capability: " EXECUTOR.DISPATCH ",
    scopeKind: " HOST ",
    scopeId: " EXE_1 ",
    effect: "deny",
  });
  const verdict = evaluateSixLayerPolicy([policy({}), dirtyDeny], input({
    actorKind: " BOT ", actorId: " bot_worker_1 ", capability: "executor.dispatch ", scopeKind: "host", scopeId: "exe_1 ",
  }));
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.layer, "L2_explicit_deny");
  assert.equal(verdict.matchedPolicyId, "pol_deny");

  // Policy side written lowercase; input has uppercase/trailing-space variants.
  const denyLower = policy({ policyId: "pol_deny2", effect: "deny", capability: "channel.send" });
  const v2 = evaluateSixLayerPolicy([denyLower], input({ capability: " CHANNEL.SEND ", scopeId: " exe_1 " }));
  assert.equal(v2.allowed, false);
  assert.equal(v2.layer, "L2_explicit_deny");

  // Principal/human alias: `human:owner` policy subject matches human caller `owner`.
  const principalDeny = policy({ policyId: "pol_principal", subjectKind: "principal", subjectId: "human:owner", effect: "deny" });
  const v3 = evaluateSixLayerPolicy([principalDeny], {
    actorKind: " owner ", actorId: " OWNER ", capability: " executor.dispatch ", scopeKind: "host", scopeId: "exe_1",
  });
  assert.equal(v3.allowed, false);
  assert.equal(v3.layer, "L2_explicit_deny");

  // Non-human spoof of human: prefix (with surrounding whitespace) is still rejected at L1.
  const spoof = evaluateSixLayerPolicy([policy({ subjectId: "*", capability: "*", scopeKind: "global", scopeId: "*" })], input({
    actorKind: "bot", actorId: " HUMAN:owner ",
  }));
  assert.equal(spoof.allowed, false);
  assert.equal(spoof.layer, "L1_identity");

  // Wildcards still work (subjectId/capability/scopeId all normalised to "*").
  const wild = policy({ policyId: "pol_wild", subjectId: "*", capability: "*", scopeKind: "global", scopeId: "*" });
  const v4 = evaluateSixLayerPolicy([wild], input({ actorId: "anyone", capability: "anything.read" }));
  assert.equal(v4.allowed, true);
  assert.equal(v4.layer, "L6_allowed_audited");
  assert.equal(v4.matchedPolicyId, "pol_wild");

  // Empty capability is an L1 identity failure (never an implicit wildcard match).
  const emptyCap = evaluateSixLayerPolicy([wild], input({ capability: "   " }));
  assert.equal(emptyCap.allowed, false);
  assert.equal(emptyCap.layer, "L1_identity");

  // Expired / malformed-expiry deny policies are inactive.
  const expiredDeny = policy({ policyId: "pol_exp", effect: "deny", expiresAt: "2000-01-01T00:00:00.000Z" });
  const badExpiryDeny = policy({ policyId: "pol_badexp", effect: "deny", expiresAt: "not-a-date" });
  const v5 = evaluateSixLayerPolicy([policy({}), expiredDeny, badExpiryDeny], input({}));
  assert.equal(v5.allowed, true, "inactive deny policies must not block");

  assert.equal(policyVeto([dirtyDeny], input({})).layer, "L2_explicit_deny");
});

await test("T3. PolicyEngine: L4 restricted and L5 human gate cannot be evaded by casing/whitespace/control chars", () => {
  for (const capability of ["executor.dispatch", " EXECUTOR.DISPATCH ", "executor.dispatch\u0000", "executor . dispatch"]) {
    const v = evaluateSixLayerPolicy([policy({ capability: "*" })], input({ capability, capabilityTier: " RESTRICTED " }));
    assert.equal(v.allowed, false, `restricted tier must block capability ${JSON.stringify(capability)}`);
    assert.equal(v.layer, "L4_capability_tier");
  }
  // restricted tier does NOT block a read capability
  const readOnly = evaluateSixLayerPolicy([policy({ capability: "*" })], input({ capability: "repo.read", capabilityTier: "restricted" }));
  assert.equal(readOnly.allowed, true);

  for (const gated of ["channel.send", " CHANNEL.SEND ", "Memory.Forget", "memory.forget\u0000", "executor . outbound"]) {
    const v = evaluateSixLayerPolicy([policy({ capability: "*" })], {
      ...input({ capability: gated }),
      humanApprovalVerified: false,
    });
    assert.equal(v.allowed, false, `L5 must block ${JSON.stringify(gated)} without verified human approval`);
    assert.equal(v.layer, "L5_outbound_human_gate");
    assert.equal(v.requiresHumanGate, true);
  }
  const approved = evaluateSixLayerPolicy([policy({ capability: "channel.send" })], {
    ...input({ capability: " CHANNEL.SEND " }),
    humanApprovalVerified: true,
  });
  assert.equal(approved.allowed, true);
  assert.equal(approved.layer, "L6_allowed_audited");
});

await test("T4. PolicyEngine: allowedPaths is kind-safe and fail-closed when empty/blank", () => {
  const repoFields = { capability: "repo.write", scopeKind: "project", scopeId: "proj_1" };
  const allow = policy({ ...repoFields, policyId: "pol_paths", constraints: { allowedPaths: ["src/safe"] } });
  const base = input({ capability: "repo.write", scopeKind: "project", scopeId: "proj_1" });
  const ok = evaluateSixLayerPolicy([allow], { ...base, targetPath: "src/safe/a.ts" });
  assert.equal(ok.allowed, true);
  for (const badTarget of [
    "/src/safe/a.ts",
    "\\\\src\\safe\\a.ts",
    "//src/safe/a.ts",
    "I:/src/safe/a.ts",
    "src/safe/../secret.txt",
    "src/safe2/a.ts",
    "src/safe/\0evil",
    "",
  ]) {
    const v = evaluateSixLayerPolicy([allow], { ...base, targetPath: badTarget });
    assert.equal(v.allowed, false, `targetPath ${JSON.stringify(badTarget)} must not pass allowedPaths`);
  }
  // Relative prefix is case-folded (Windows-friendly) but sibling / other kind still rejected.
  assert.equal(evaluateSixLayerPolicy([allow], { ...base, targetPath: "SRC/SAFE/a.ts" }).allowed, true);
  // Absolute POSIX policy prefix matches only absolute POSIX targets.
  const posixAllow = policy({ ...repoFields, policyId: "pol_posix", constraints: { allowedPaths: ["/opt/app"] } });
  assert.equal(evaluateSixLayerPolicy([posixAllow], { ...base, targetPath: "/opt/app/a" }).allowed, true);
  assert.equal(evaluateSixLayerPolicy([posixAllow], { ...base, targetPath: "opt/app/a" }).allowed, false);
  assert.equal(evaluateSixLayerPolicy([posixAllow], { ...base, targetPath: "/opt/APP/a" }).allowed, false);
  // Empty, whitespace-only, null or invalid allowedPaths must deny (never silently unrestricted).
  for (const constraints of [{ allowedPaths: [] }, { allowedPaths: ["   ", ""] }, { allowedPaths: null }, { allowedPaths: ["../bad"] }]) {
    const v = evaluateSixLayerPolicy([policy({ ...repoFields, constraints })], { ...base, targetPath: "src/safe/a.ts" });
    assert.equal(v.allowed, false, `allowedPaths ${JSON.stringify(constraints)} must fail closed`);
  }
  // Explicit wildcard entry remains supported but still requires a target path.
  const star = policy({ ...repoFields, constraints: { allowedPaths: ["*"] } });
  assert.equal(evaluateSixLayerPolicy([star], { ...base, targetPath: "anywhere/x" }).allowed, true);
  assert.equal(evaluateSixLayerPolicy([star], { ...base, targetPath: "" }).allowed, false);
  // Without the allowedPaths key, an allow policy still grants as before.
  assert.equal(evaluateSixLayerPolicy([policy({ ...repoFields })], { ...base }).allowed, true);
});

// ── 3. presence-scope pure helpers ───────────────────────────────────────────────────────────
await test("T5. presence-scope: rename/move target keys, UNC/case/NUL safety and traversal", () => {
  for (const key of ["to", "new_path", "newPath", "target", "destination_path", "destPath", "toPath"]) {
    assert.deepEqual(extractTargetPathsFromArgs({ [key]: "I:/work/app/out.txt" }), ["I:/work/app/out.txt"], `key ${key}`);
  }
  const moved = extractTargetPathsFromArgs({ from: "I:/work/app/src/a.ts", to: "I:/work/app/out.ts", new_path: "I:/work/app/new.ts" });
  assert.ok(moved.includes("I:/work/app/out.ts"));
  assert.ok(moved.includes("I:/work/app/new.ts"));
  assert.ok(moved.includes("I:/work/app/src/a.ts"));
  assert.ok(isShellToolName("bash"));
  assert.ok(isShellToolName("mcp__host__shell_exec"));
  assert.ok(isShellToolName("powershell"));
  assert.equal(isShellToolName("read"), false);
  assert.equal(isShellToolName("superfish_manage_project"), false);

  assert.equal(isPathWithinScope("/src/safe/x", "src/safe"), false);
  assert.equal(isPathWithinScope("\\\\src\\safe\\x", "src/safe"), false);
  assert.equal(isPathWithinScope("I:/Work/App/src/a.ts", "i:/work/app/src"), true);
  assert.equal(isPathWithinScope("I:/work/app/src/../outside/a.ts", "I:/work/app/src"), false);
  assert.equal(isPathWithinScope("I:/work/app/src\0/a.ts", "I:/work/app/src"), false);
  assert.equal(evaluateWriteScope(["I:/work/app/src"], ["I:/WORK/APP/src/a.ts"]).allowed, true);
  assert.equal(evaluateWriteScope(["src"], ["/src/a.ts"]).allowed, false);
  assert.equal(evaluateWriteScope([], ["anything"]).allowed, true, "no declared scope = not locked");
  assert.equal(evaluateWriteScope(["I:/work/app/src"], []).allowed, false, "locked scope with no target = fail-closed");
  assert.equal(evaluateWriteScope(["I:/work/app/src"], ["I:/work/app/src/.. /outside"]).allowed, false);
});

// ── 4. host write-scope guard: realpath/junction, cwd-relative, shell gate ──────────────────
await test("T6. agent-scope-guard: realpath/junction escape, relative cwd targets and Shell gating", () => {
  const { handle } = newHandle("guard");
  try {
    const { engine } = handle;
    const root = makeTempDir("guard-root");
    const allowedDir = join(root, "allowed");
    const outsideDir = join(root, "outside");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(allowedDir, "ok.txt"), "ok\n", "utf8");
    let junctionMade = false;
    try {
      symlinkSync(outsideDir, join(allowedDir, "link"), "junction");
      junctionMade = true;
    } catch {
      /* junction creation can be unavailable on some hosts */
    }
    const proj = engine.createProject({ name: "R07 Guard 项目", type: "code" }, "owner").data;
    const sLocked = engine.upsertSession({
      host: "dsh", sessionId: "r07-guard-locked", projectId: proj.projectId, title: "受限写域会话", cwd: root,
    }).data;
    const sFree = engine.upsertSession({
      host: "dsh", sessionId: "r07-guard-free", projectId: proj.projectId, title: "无写域会话", cwd: root,
    }).data;
    engine.upsertPresence({ sessionUid: sLocked.sessionUid, writeScopes: [allowedDir], status: "active" });

    // Pure realpath helper: resolves a junction to its target and keeps the non-existent tail.
    if (junctionMade) {
      const viaLink = resolveScopePathWithRealpath(join(allowedDir, "link", "escape.txt"), root);
      const realOutside = resolveScopePathWithRealpath(join(outsideDir, "escape.txt"), root);
      assert.equal(viaLink.toLowerCase(), realOutside.toLowerCase(), "junction target must resolve to the outside realpath");
    }
    assert.equal(resolveScopePathWithRealpath("allowed/rel.txt", root).toLowerCase(), join(allowedDir, "rel.txt").toLowerCase());

    const hub = createEventHub();
    const dispose = installAgentScopeGuards({ ctx: { on: hub.on, logger: { warn() {} } }, engine });
    try {
      let installedGuard = null;
      const agentHub = createEventHub();
      const agentCtx = {
        tools: { guard(fn) { installedGuard = fn; return () => { installedGuard = null; }; } },
        on: agentHub.on,
      };
      hub.emit("agent/created", { agent: { id: sLocked.sessionId, cwd: root, ctx: agentCtx } });
      assert.ok(installedGuard, "guard must be installed for the locked session");
      const call = (name, args, agentId = sLocked.sessionId) =>
        installedGuard({ name, arguments: args, agent: { id: agentId, cwd: root } });

      assert.equal(call("write", { file_path: join(allowedDir, "ok.txt"), content: "x" }), undefined, "in-scope write allowed");
      assert.ok(call("write", { file_path: join(outsideDir, "evil.txt"), content: "x" }), "out-of-scope write denied");
      assert.ok(call("move_file", { from: join(allowedDir, "ok.txt"), to: join(outsideDir, "moved.txt") }), "move to= outside denied");
      assert.ok(call("rename_file", { old_path: join(allowedDir, "ok.txt"), new_path: join(outsideDir, "renamed.txt") }), "rename new_path outside denied");
      assert.ok(call("rename_file", { oldPath: join(allowedDir, "ok.txt"), newPath: join(outsideDir, "renamed2.txt") }), "rename newPath outside denied");
      assert.ok(call("move_file", { source: join(allowedDir, "ok.txt"), target: join(outsideDir, "targeted.txt") }), "move target= outside denied");
      assert.ok(call("write", { path: join(allowedDir, "ok.txt"), destination: join(outsideDir, "dest.txt") }), "destination outside denied");
      assert.equal(call("read", { file_path: join(outsideDir, "ok.txt") }), undefined, "read tools stay allowed");
      assert.ok(call("bash", { command: "echo pwn" }), "Shell tool must be denied while write scope is locked");
      assert.ok(call("powershell", { command: "dir" }), "PowerShell tool must be denied while write scope is locked");
      assert.ok(call("write", { path: "outside/rel.txt" }), "cwd-relative path escaping scope denied");
      assert.ok(call("write", { path: "allowed/../outside/rel.txt" }), "cwd-relative traversal denied");
      assert.equal(call("write", { path: "allowed/rel.txt" }), undefined, "cwd-relative in-scope path allowed");
      if (junctionMade) {
        assert.ok(call("write", { file_path: join(allowedDir, "link", "escape.txt") }), "junction/reparse escape denied by realpath");
      }
      // Unlocked session: ordinary write + Shell calls remain allowed.
      const freeHub = createEventHub();
      hub.emit("agent/created", { agent: { id: sFree.sessionId, cwd: root, ctx: { tools: { guard(fn) { freeHub.guard = fn; return () => {}; } }, on: freeHub.on } } });
      assert.ok(freeHub.guard, "guard installed for unlocked session");
      assert.equal(freeHub.guard({ name: "bash", arguments: { command: "echo ok" }, agent: { id: sFree.sessionId, cwd: root } }), undefined, "unlocked Shell stays usable");
      assert.equal(freeHub.guard({ name: "write", arguments: { path: join(outsideDir, "anything.txt") }, agent: { id: sFree.sessionId, cwd: root } }), undefined, "unlocked write stays usable");
    } finally {
      dispose();
    }
  } finally {
    handle.dispose();
  }
});

// ── 5. Role resolution, role context, human gates, delivery role derivation ─────────────────
await test("T7. Roles: same-project casual session cannot inherit pinned PM; default PM fallback is fail-closed", async () => {
  const { handle } = newHandle("roles");
  try {
    const { engine } = handle;
    const pmBot = engine.createBot({ name: "R07-PM" }, "owner").data;
    const proj = engine.createProject({ name: "R07 角色项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "研发线", actorId: "owner" }).data;
    const pmSess = engine.upsertSession({ host: "dsh", sessionId: "r07-pm-sess", botId: pmBot.botId, projectId: proj.projectId, streamId: stream.streamId, title: "PM 主会话" }).data;
    const pmMem = engine.assignProjectRole({
      projectKey: proj.key, botId: pmBot.botId, role: "pm", sessionTitle: "PM 主会话", sessionUid: pmSess.sessionUid, assignedBy: "owner",
    });
    assert.equal(pmMem.ok, true, pmMem.message);
    // Same-project casual session sharing the pinned PM's botId, but NOT the bound session.
    const casual = engine.upsertSession({ host: "dsh", sessionId: "r07-casual-same-project", botId: pmBot.botId, projectId: proj.projectId, streamId: stream.streamId, title: "同项目闲聊会话" }).data;
    assert.notEqual(casual.sessionUid, pmSess.sessionUid);
    const detail = engine.getProjectDetail(proj.key).data;
    const memberships = engine.listProjectMemberships(detail.project.projectId).data;
    const base = {
      memberships,
      defaultBotId: detail.project.defaultBotId,
      targetProjectId: detail.project.projectId,
      callerSessionProjectId: detail.project.projectId,
      actorId: pmBot.botId,
      hasHostExec: true,
      claimedCallerBotId: "",
    };
    const exact = resolveCallerProjectRole({ ...base, sessionUid: pmSess.sessionUid, hostSessionId: pmSess.sessionId });
    assert.equal(exact.role, "pm", "exact session-bound PM membership keeps PM role");
    const stolen = resolveCallerProjectRole({ ...base, sessionUid: casual.sessionUid, hostSessionId: casual.sessionId });
    assert.equal(stolen.role, null, "same-project casual session must NOT inherit pinned PM via botId");
    const casualStream = resolveCallerProjectRole({ ...base, sessionUid: casual.sessionUid, hostSessionId: casual.sessionId, callerSessionProjectId: null });
    assert.equal(casualStream.role, null, "unassigned casual session must NOT inherit pinned PM either");
    const offline = resolveCallerProjectRole({ ...base, callerSessionProjectId: null, sessionUid: null, hostSessionId: null, hasHostExec: false, actorId: pmBot.botId });
    assert.equal(offline.role, "pm", "offline callerBotId harness compatibility is preserved");

    const noMembership = resolveCallerProjectRole({
      memberships: [], defaultBotId: null, targetProjectId: detail.project.projectId, callerSessionProjectId: null,
      actorId: "any_bot", sessionUid: null, hostSessionId: null, hasHostExec: false, claimedCallerBotId: "",
    });
    assert.equal(noMembership.role, null, "allowUnverifiedDefaultPm must default to fail-closed");
    const optIn = resolveCallerProjectRole({
      memberships: [], defaultBotId: null, targetProjectId: detail.project.projectId, callerSessionProjectId: null,
      actorId: "any_bot", sessionUid: null, hostSessionId: null, hasHostExec: false, claimedCallerBotId: "", allowUnverifiedDefaultPm: true,
    });
    assert.equal(optIn.role, "pm", "explicit opt-in keeps legacy offline fallback available");

    // Actual tool surface: same-project casual session gets ROLE_PERMISSION_DENIED for governance writes.
    const proxy = createToolsEngineProxy(engine);
    const manageTool = buildGovernanceToolDefinitions({ engine: proxy }).find((t) => t.name === "superfish_manage_project");
    assert.ok(manageTool, "superfish_manage_project must exist");
    const casualAttempt = await manageTool.execute(
      { projectKey: proj.key, action: "create_stream", name: "闲聊会话越权建线" },
      { callId: "r07-casual-call", agent: { id: casual.sessionId } },
    );
    assert.equal(casualAttempt.error, "ROLE_PERMISSION_DENIED", `casual same-project session must be denied: ${JSON.stringify(casualAttempt).slice(0, 200)}`);
    const pmAttempt = await manageTool.execute(
      { projectKey: proj.key, action: "create_stream", name: "PM 合法建线" },
      { callId: "r07-pm-call", agent: { id: pmSess.sessionId } },
    );
    assert.equal(pmAttempt.ok, true, `bound PM must keep governance rights: ${JSON.stringify(pmAttempt).slice(0, 200)}`);

    // Role prompt context: bound PM session gets it; same-project casual & subagent get nothing.
    let roleEntry = null;
    const disposeRole = hostMod.installProjectRoleContext({
      ctx: { systemPrompt: { context: (c) => { roleEntry = c; return () => {}; } } },
      engine,
    });
    try {
      assert.ok(roleEntry && roleEntry.name === hostMod.PROJECT_ROLE_CONTEXT_NAME);
      const pmCtx = roleEntry.text({ session: { id: pmSess.sessionId } });
      assert.ok(pmCtx.includes("项目经理（PM）"), "bound PM receives PM role context");
      const casualCtx = roleEntry.text({ session: { id: casual.sessionId } });
      assert.equal(casualCtx, "", "casual same-project session must NOT receive PM role context");
      const childCtx = roleEntry.text({ session: { id: pmSess.sessionId, delegationDepth: 1 } });
      assert.equal(childCtx, "", "subagent must NOT inherit project-role context");
    } finally {
      disposeRole?.();
    }
  } finally {
    handle.dispose();
  }
});

await test("T7b. Membership gate: casual/unbound/cross-project/closed/archived sessions cannot post_steering; bound worker opens it without touching PM", async () => {
  const promptCalls = [];
  const sessionController = {
    async list() {
      return { items: [] };
    },
    async resolveAgent(id) {
      return {
        agent: {
          id,
          status: "idle",
          model: { current: () => ({ provider: "mock-provider", model: "mock-model" }) },
          session: { seq: 1 },
        },
      };
    },
    async prompt(request, signal) {
      if (!(signal instanceof AbortSignal)) throw new TypeError("sessionController.prompt requires AbortSignal");
      promptCalls.push({ sessionId: request.sessionId, mode: request.mode, text: request.content?.[0]?.text ?? "" });
      return { accepted: true, requestId: request.requestId };
    },
  };
  const { handle } = newHandle("membership-gate", { sessionController });
  try {
    const { engine } = handle;
    const pmBot = engine.createBot({ name: "R07 门禁 PM", whenText: "统筹成员门验证" }, "owner").data;
    const remoteBot = engine.createBot({ name: "R07 门禁远端执行", whenText: "远端成员门验证" }, "owner").data;
    const proj = engine.createProject({ name: "R07 成员门项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "门禁验证线", actorId: "owner" }).data;
    const pmSess = engine.upsertSession({
      host: "dsh", sessionId: "r07-m-pm", botId: pmBot.botId, projectId: proj.projectId, streamId: stream.streamId, title: "R07 门禁 PM 会话",
    }).data;
    const pmMemRes = engine.assignProjectRole({
      projectKey: proj.key, botId: pmBot.botId, role: "pm", sessionTitle: pmSess.title, sessionUid: pmSess.sessionUid, assignedBy: "owner",
    });
    assert.equal(pmMemRes.ok, true, pmMemRes.message);
    // Same project + workstream + BOT as the pinned PM, but its own native session with zero seats.
    const casual = engine.upsertSession({
      host: "dsh", sessionId: "r07-m-casual", botId: pmBot.botId, projectId: proj.projectId, streamId: stream.streamId,
      title: "R07 同项目闲聊会话", status: "idle",
    }).data;
    assert.equal(engine.findMembershipsBySessionUid(casual.sessionUid).data.length, 0, "casual fixture must start with zero membership");

    // A separate BOT with a remote-bound worker seat gives the denial path a real station-task target.
    const remoteSess = engine.upsertSession({
      host: "dsh", sessionId: "r07-m-remote-worker", botId: remoteBot.botId, projectId: proj.projectId, streamId: stream.streamId, title: "R07 远端执行会话",
    }).data;
    const remoteMemRes = engine.assignProjectRole({
      projectKey: proj.key, botId: remoteBot.botId, role: "worker", streamId: stream.streamId, sessionTitle: remoteSess.title, sessionUid: remoteSess.sessionUid, assignedBy: "owner",
    });
    assert.equal(remoteMemRes.ok, true, remoteMemRes.message);
    const nodeRes = engine.createRuntimeNode({ name: "R07 门禁远端驻点", host: "100.64.0.10", sshUser: "tester" }, "owner");
    assert.equal(nodeRes.ok, true, nodeRes.message);
    assert.equal(engine.setMembershipRuntimeNode(remoteMemRes.data.membershipId, nodeRes.data.nodeId, "owner").ok, true);

    const detail = engine.getProjectDetail(proj.key).data;
    const roomId = detail.steeringRoom.roomId;
    const proxy = createToolsEngineProxy(engine);
    const postTool = buildAllSuperfishToolDefinitions({ engine: proxy, questionRouter: {}, outbox: handle.outbox })
      .find((t) => t.name === "superfish_post_steering");
    assert.ok(postTool, "superfish_post_steering must exist");

    const messageCount = () => engine.listRoomMessages(roomId, 100).data.length;
    const stationTaskCount = () => engine.listStationTasks({ limit: 100 }).data.length;
    const spoofAuditCount = () => engine.listAudits(500).data.filter((a) => a.action.endsWith(".actor_spoof")).length;
    let dispatchFlushes = 0;
    handle.outbox.on("dispatch_steering_message", () => { dispatchFlushes += 1; });
    const snapshot = () => ({
      messages: messageCount(),
      prompts: promptCalls.length,
      tasks: stationTaskCount(),
      dispatches: dispatchFlushes,
      spoofAudits: spoofAuditCount(),
      hops: engine.getRoomSteeringHopStats(roomId, null),
    });
    const assertNoSideEffects = (label, before) => {
      assert.equal(messageCount(), before.messages, `${label}: no room message persisted`);
      assert.equal(promptCalls.length, before.prompts, `${label}: no host prompt`);
      assert.equal(stationTaskCount(), before.tasks, `${label}: no station task`);
      assert.equal(dispatchFlushes, before.dispatches, `${label}: no outbox dispatch effect`);
      assert.equal(spoofAuditCount(), before.spoofAudits, `${label}: membership denial must not write actor_spoof`);
      assert.deepEqual(engine.getRoomSteeringHopStats(roomId, null), before.hops, `${label}: hop stats unchanged`);
    };

    const casualExec = { callId: "r07-gate-casual", agent: { id: casual.sessionId } };
    const beforeFirst = snapshot();
    for (const [label, args] of [
      ["定向唤醒远端成员", { projectKey: proj.key, actor: "同项目闲聊会话", body: "@R07 门禁远端执行 请执行", mentions: [`bot:${remoteBot.botId}`] }],
      ["纯留痕 none", { projectKey: proj.key, actor: "同项目闲聊会话", body: "纯留痕也不能绕过成员门", mentions: ["none"] }],
    ]) {
      const denied = await postTool.execute(args, casualExec);
      assert.equal(denied.ok, false, `${label}: must be denied`);
      assert.equal(denied.error, "MEMBERSHIP_REQUIRED", `${label}: error code (${JSON.stringify(denied).slice(0, 250)})`);
      assert.equal(denied.reason, "NO_ACTIVE_MEMBERSHIP", `${label}: reason`);
      assert.ok(typeof denied.message === "string" && denied.message.includes("成员岗位"), `${label}: clear Chinese message`);
      assertNoSideEffects(label, beforeFirst);
    }

    // Sensitive actor resolution: a real exec context without a valid agent.id is denied before any gate.
    const noHostExec = await postTool.execute(
      { projectKey: proj.key, actor: "匿名调用", body: "宿主缺失会话标识" },
      { callId: "r07-gate-no-host-id", agent: {} },
    );
    assert.equal(noHostExec.ok, false);
    assert.equal(noHostExec.error, "ACTOR_SPOOFING_DENIED", "sensitive actor resolution must reject exec without hostSessionId");
    // Offline (no exec) human spoof remains the first-class ACTOR_SPOOFING_DENIED path (verify-corpus-v3 contract).
    const offlineSpoof = await postTool.execute({ projectKey: proj.key, actor: "human:owner", body: "离线冒充人类" });
    assert.equal(offlineSpoof.ok, false);
    assert.equal(offlineSpoof.error, "ACTOR_SPOOFING_DENIED");

    // Explicitly bind the SAME casual session as a NEW worker seat for the same BOT: PM seat must stay put.
    const workerSeatRes = engine.provisionProjectRole({
      projectKey: proj.key, botId: pmBot.botId, role: "worker", streamId: stream.streamId,
      sessionUid: casual.sessionUid, sessionTitle: casual.title || "R07 同项目闲聊会话", assignedBy: "owner",
    });
    assert.equal(workerSeatRes.ok, true, workerSeatRes.message);
    assert.notEqual(workerSeatRes.data.membershipId, pmMemRes.data.membershipId, "binding a worker seat must not reuse/replace the PM seat");
    const afterBind = engine.getProjectDetail(proj.key).data;
    const pmAfter = afterBind.memberships.find((m) => m.membershipId === pmMemRes.data.membershipId);
    assert.ok(pmAfter, "PM membership must still exist");
    assert.equal(pmAfter.role, "pm");
    assert.equal(pmAfter.status, "active");
    assert.equal(pmAfter.sessionUid, pmSess.sessionUid, "PM seat must still bind the original PM session");
    assert.equal(pmAfter.botId, pmBot.botId);
    assert.equal(afterBind.memberships.filter((m) => m.role === "pm").length, 1);
    assert.equal(afterBind.memberships.filter((m) => m.sessionUid === casual.sessionUid).length, 1);

    const beforeSuccess = snapshot();
    const posted = await postTool.execute(
      { projectKey: proj.key, actor: "绑定后的同项目 Worker", body: "新 Worker 席位回报", mentions: [`bot:${pmBot.botId}`] },
      { callId: "r07-gate-bound-worker", agent: { id: casual.sessionId } },
    );
    assert.equal(posted.error, undefined, `worker seat must be allowed to post: ${JSON.stringify(posted).slice(0, 300)}`);
    assert.ok(typeof posted.messageId === "string" && posted.messageId.length > 0, "messageId must be returned");
    assert.equal(posted.botId, pmBot.botId);
    assert.equal(posted.sessionUid, casual.sessionUid);
    assert.equal(messageCount(), beforeSuccess.messages + 1, "accepted post persists exactly one room message");
    for (let i = 0; i < 100 && promptCalls.length === beforeSuccess.prompts; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(promptCalls.length, beforeSuccess.prompts + 1, "accepted post prompts the mentioned PM once");
    assert.equal(promptCalls.at(-1).sessionId, pmSess.sessionId);
    const pmStill = engine.getProjectDetail(proj.key).data.memberships.find((m) => m.membershipId === pmMemRes.data.membershipId);
    assert.equal(pmStill?.sessionUid, pmSess.sessionUid, "posting through the new worker seat must not move the PM seat");

    // Cross-project session with its own active PM seat in project B cannot speak in project A.
    const otherProj = engine.createProject({ name: "R07 门禁外部项目", type: "code" }, "owner").data;
    const otherSess = engine.upsertSession({
      host: "dsh", sessionId: "r07-m-other-pm", botId: pmBot.botId, projectId: otherProj.projectId, title: "R07 别项目 PM 会话",
    }).data;
    const otherPm = engine.assignProjectRole({
      projectKey: otherProj.key, botId: pmBot.botId, role: "pm", sessionTitle: otherSess.title, sessionUid: otherSess.sessionUid, assignedBy: "owner",
    });
    assert.equal(otherPm.ok, true, otherPm.message);
    const beforeRejects = snapshot();
    const cross = await postTool.execute(
      { projectKey: proj.key, actor: "别项目 PM 会话", body: "跨项目发言", mentions: ["none"] },
      { callId: "r07-gate-cross-project", agent: { id: otherSess.sessionId } },
    );
    assert.equal(cross.ok, false);
    assert.equal(cross.error, "MEMBERSHIP_REQUIRED");
    assert.equal(cross.reason, "NO_ACTIVE_MEMBERSHIP");
    assertNoSideEffects("跨项目会话", beforeRejects);

    // Closed session still holding an active membership row -> rejected by session status.
    const closedBot = engine.createBot({ name: "R07 门禁已关闭 BOT", whenText: "门禁验证" }, "owner").data;
    const closedSess = engine.upsertSession({
      host: "dsh", sessionId: "r07-m-closed", botId: closedBot.botId, projectId: proj.projectId, streamId: stream.streamId, title: "R07 关闭测试会话",
    }).data;
    assert.equal(engine.assignProjectRole({
      projectKey: proj.key, botId: closedBot.botId, role: "worker", streamId: stream.streamId, sessionTitle: closedSess.title, sessionUid: closedSess.sessionUid, assignedBy: "owner",
    }).ok, true);
    assert.equal(engine.upsertSession({ host: "dsh", sessionId: closedSess.sessionId, status: "closed" }).data.status, "closed");
    const closedRes = await postTool.execute(
      { projectKey: proj.key, actor: "已关闭会话", body: "关闭后发言", mentions: ["none"] },
      { callId: "r07-gate-closed", agent: { id: closedSess.sessionId } },
    );
    assert.equal(closedRes.ok, false);
    assert.equal(closedRes.error, "MEMBERSHIP_REQUIRED");
    assert.equal(closedRes.reason, "SESSION_INACTIVE");
    assertNoSideEffects("已关闭会话", beforeRejects);

    // Host-archived session still holding an active membership row -> rejected by archive flag.
    const archivedBot = engine.createBot({ name: "R07 门禁已归档 BOT", whenText: "门禁验证" }, "owner").data;
    const archivedSess = engine.upsertSession({
      host: "dsh", sessionId: "r07-m-archived", botId: archivedBot.botId, projectId: proj.projectId, streamId: stream.streamId, title: "R07 归档测试会话",
    }).data;
    assert.equal(engine.assignProjectRole({
      projectKey: proj.key, botId: archivedBot.botId, role: "worker", streamId: stream.streamId, sessionTitle: archivedSess.title, sessionUid: archivedSess.sessionUid, assignedBy: "owner",
    }).ok, true);
    assert.equal(engine.markSessionHostFlags(archivedSess.sessionId, { archived: true }).ok, true);
    const archivedRes = await postTool.execute(
      { projectKey: proj.key, actor: "已归档会话", body: "归档后发言", mentions: ["none"] },
      { callId: "r07-gate-archived", agent: { id: archivedSess.sessionId } },
    );
    assert.equal(archivedRes.ok, false);
    assert.equal(archivedRes.error, "MEMBERSHIP_REQUIRED");
    assert.equal(archivedRes.reason, "SESSION_ARCHIVED");
    assertNoSideEffects("已归档会话", beforeRejects);

    // Project archived after the membership was valid -> rejected by target project status.
    assert.equal(engine.updateProject(otherProj.key, { status: "archived" }, "owner").ok, true);
    const archivedProjectRes = await postTool.execute(
      { projectKey: otherProj.key, actor: "别项目 PM 会话", body: "归档项目发言", mentions: ["none"] },
      { callId: "r07-gate-archived-project", agent: { id: otherSess.sessionId } },
    );
    assert.equal(archivedProjectRes.ok, false);
    assert.equal(archivedProjectRes.error, "MEMBERSHIP_REQUIRED");
    assert.equal(archivedProjectRes.reason, "PROJECT_NOT_ACTIVE");
    assertNoSideEffects("归档项目", beforeRejects);
  } finally {
    try {
      handle.dispose();
    } catch {
      /* ignore */
    }
  }
});

await test("T8. EngineForTools allowlist is the narrow 46-method tool surface and proxy blocks high-risk writes", () => {
  const expected = [
    "addProjectRoot", "createStream", "enqueueAttentionNotification", "escalateQuestionTicket", "evaluatePolicy",
    "getBotDetail", "getFunctionDetail", "getKeyResultDelivery", "getKeyResultProposal", "getPatrolFollowup",
    "getProjectDetail", "getQuestionTicket", "getRoomMessage", "getRoomSteeringHopStats", "getSessionByHostId",
    "getSessionByUid", "isAnalystSessionId", "listAttentionItems", "listBots", "listGoalProposals",
    "listKeyResultDeliveries", "listKeyResultNudgeCandidates", "listKeyResultProposals", "listPatrolFollowups",
    "listProjectMemberships", "listRoomMessages", "listSessions", "markSessionAnalyst", "patrolProject",
    "postRoomMessage", "proposeEvolutionItem", "proposeGoalChange", "proposeKeyResult", "pullNextAnalysisBatch",
    "recordCorpusAccess", "recordFunctionOutcome", "recordToolSpoofAudit", "reportAnalysisBatch",
    "requestOutboundApproval", "resolveProjectIdByCwd", "respondPatrolFollowup", "searchFederated",
    "submitKeyResultDelivery", "updateStreamWeight", "upsertSession", "writeMemory",
  ];
  assert.equal(ENGINE_FOR_TOOLS_METHODS.length, 46);
  assert.deepEqual([...ENGINE_FOR_TOOLS_METHODS].sort(), [...expected].sort());
  const forbidden = [
    "deleteProject", "approveGoalProposal", "rejectGoalProposal", "decideHighRiskApproval",
    "approveOutboundRequest", "createPolicy", "revokePolicy", "removeProjectMembership", "provisionProjectRole",
    "assignProjectRole", "bindMembershipSession", "upsertPresence", "resolveQuestionTicket", "addFunctionCase",
    "ingestVaultBatch", "createDestructiveIntent", "decideDestructiveIntent", "forgetMemory", "setFunctionStatus",
    "unparkAiTask", "adoptEvolutionProposal", "runBackup", "updateSettings", "publishFunctionRevision",
  ];
  const { handle } = newHandle("proxy");
  try {
    const { engine } = handle;
    const proxy = createToolsEngineProxy(engine);
    for (const m of expected) assert.equal(typeof proxy[m], "function", `allowlisted method ${m} must exist on proxy`);
    for (const m of forbidden) {
      assert.equal(ENGINE_FOR_TOOLS_METHODS.includes(m), false, `${m} must not be allowlisted`);
      assert.equal(m in proxy, false, `${m} must not be visible on tools proxy`);
      assert.throws(() => proxy[m], /ENGINE_SCOPE_VIOLATION/, `tools proxy must throw for ${m}`);
    }
    // Narrowed methods cannot be self-granted by assigning properties on the proxy.
    assert.throws(() => { proxy.deleteProject = () => {}; }, /ENGINE_SCOPE_VIOLATION/);
    // Old over-exposed unused methods are gone as well.
    for (const removed of ["getOverview", "getHealth", "getSetting", "listProjects", "upsertPresence", "ingestVaultBatch", "addFunctionCase"]) {
      assert.equal(ENGINE_FOR_TOOLS_METHODS.includes(removed), false, `unused ${removed} should not remain on EngineForTools`);
    }
  } finally {
    handle.dispose();
  }
});

await test("T9. Human gates: deleteProject / artifacts root / approveGoalProposal / decideHighRiskApproval / approveOutboundRequest / createPolicy / revokePolicy", () => {
  const { handle } = newHandle("gates");
  try {
    const { engine } = handle;
    // createPolicy: fail-closed without explicit humanApprovalVerified; rejects bot/tool/bad four-slot.
    const polInput = {
      subjectKind: "bot", subjectId: "bot_x", capability: "executor.dispatch", scopeKind: "global", scopeId: "*",
      effect: "allow", grantedBy: "owner", reason: "r07 test",
    };
    assert.equal(engine.createPolicy(polInput).code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.listPolicies().data.length, 0, "denied createPolicy writes no row");
    assert.equal(engine.createPolicy({ ...polInput, actorKind: "bot", humanApprovalVerified: true }).code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.createPolicy({
      ...polInput, actorKind: "human", humanApprovalVerified: true,
      attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "tool:superfish_fake", delegationRef: "x" },
    }).code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.createPolicy({
      ...polInput, actorKind: "human", humanApprovalVerified: true,
      attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "", recordedBy: "panel:policies", delegationRef: "human_gate:policy.manage" },
    }).code, "POLICY_DENIED", "missing four-cell slot must be rejected");
    const created = engine.createPolicy({ ...polInput, actorKind: "human", humanApprovalVerified: true });
    assert.equal(created.ok, true, created.message);
    // revokePolicy: strict gate; denied revoke leaves the policy active.
    assert.equal(engine.revokePolicy(created.data.policyId, "owner").code, "HUMAN_GATE_REQUIRED");
    assert.ok(engine.listPolicies().data.some((p) => p.policyId === created.data.policyId && p.revokedAt === null));
    const revoked = engine.revokePolicy(created.data.policyId, "owner", "r07", { actorKind: "human", humanApprovalVerified: true });
    assert.equal(revoked.ok, true, revoked.message);
    // approveOutboundRequest: no approval by default; verified owner approval works.
    const ap = engine.requestOutboundApproval({ executorId: "exe_r07", summary: "r07 test", requestedBy: "bot_x" });
    assert.equal(ap.ok, true, ap.message);
    assert.equal(engine.approveOutboundRequest(ap.data.approvalId, "owner").code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.verifyOutboundApproval(ap.data.approvalId, "exe_r07"), false);
    assert.equal(engine.approveOutboundRequest(ap.data.approvalId, "owner", { actorKind: "human", humanApprovalVerified: true }).ok, true);
    assert.equal(engine.verifyOutboundApproval(ap.data.approvalId, "exe_r07"), true);
    // decideHighRiskApproval: gate evaluated before storage lookup.
    assert.equal(engine.decideHighRiskApproval({ approvalId: "apr_missing", decision: "approved", actorId: "owner" }).code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.decideHighRiskApproval({ approvalId: "apr_missing", decision: "approved", actorId: "owner", humanApprovalVerified: true }).code, "APPROVAL_NOT_FOUND");

    // deleteProject: default/omitted flag is no longer treated as verified human.
    const pdel = engine.createProject({ name: "R07 待删除项目", type: "code" }, "owner").data;
    const noFlagDel = engine.deleteProject(pdel.key, { confirmed: true, actorId: "owner", actorKind: "human" });
    assert.equal(noFlagDel.ok, false);
    assert.equal(noFlagDel.code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.getProjectDetail(pdel.key).ok, true, "denied delete leaves the project intact");
    assert.equal(engine.deleteProject(pdel.key, { confirmed: true, actorId: "owner", actorKind: "human", humanApprovalVerified: true }).ok, true);

    // approveGoalProposal: strict flag; proposal remains pending when denied.
    const proj = engine.createProject({ name: "R07 目标项目", type: "code" }, "owner").data;
    const prop = engine.proposeGoalChange({
      projectKey: proj.key, title: "R07 目标草案", proposedContent: "# R07 目标\n内容", proposedByKind: "bot", proposedById: "bot_x",
    });
    assert.equal(prop.ok, true, prop.message);
    const noFlagGoal = engine.approveGoalProposal({ proposalId: prop.data.proposalId, actorId: "owner", actorKind: "human" });
    assert.equal(noFlagGoal.ok, false);
    assert.equal(noFlagGoal.code, "HUMAN_GATE_REQUIRED");
    assert.equal(engine.getGoalProposal(prop.data.proposalId).data.status, "proposed");
    assert.equal(engine.approveGoalProposal({ proposalId: prop.data.proposalId, actorId: "owner", actorKind: "human", humanApprovalVerified: true }).ok, true);

    // addProjectRoot(artifacts): fail-closed gate; workspace root remains allowed for the owner.
    const artDir = makeTempDir("artifacts");
    const artBot = engine.addProjectRoot({ projectKey: proj.key, path: artDir, purpose: "artifacts", actorKind: "bot", actorId: "bot_x", humanApprovalVerified: true });
    assert.equal(artBot.ok, false);
    assert.equal(artBot.code, "HUMAN_GATE_REQUIRED");
    const artNoFlag = engine.addProjectRoot({ projectKey: proj.key, path: artDir, purpose: "artifacts", actorKind: "human", actorId: "owner" });
    assert.equal(artNoFlag.code, "HUMAN_GATE_REQUIRED");
    const wsRoot = engine.addProjectRoot({ projectKey: proj.key, path: makeTempDir("workspace"), purpose: "workspace", actorKind: "human", actorId: "owner" });
    assert.equal(wsRoot.ok, true, `workspace bind must remain allowed: ${wsRoot.message ?? ""}`);
    const artOk = engine.addProjectRoot({ projectKey: proj.key, path: artDir, purpose: "artifacts", actorKind: "human", actorId: "owner", humanApprovalVerified: true });
    assert.equal(artOk.ok, true, `verified owner artifacts bind must work: ${artOk.message ?? ""}`);
  } finally {
    handle.dispose();
  }
});

await test("T10. awaiting_human tickets cannot be terminated by non-humans; human spoof via tool/runtime is rejected", () => {
  const { handle } = newHandle("tickets");
  try {
    const { engine } = handle;
    const proj = engine.createProject({ name: "R07 工单项目", type: "code" }, "owner").data;
    const srcBot = engine.createBot({ name: "R07 工单提问 BOT" }, "owner").data;
    const srcSess = engine.upsertSession({ host: "dsh", sessionId: "r07-ticket-source", botId: srcBot.botId, projectId: proj.projectId, title: "R07 工单来源会话" }).data;
    const ticket = engine.createQuestionTicket({
      projectId: proj.projectId, streamId: null, sourceSessionUid: srcSess.sessionUid, sourceHostSessionId: srcSess.sessionId, sourceBotId: srcBot.botId,
      leaderBotId: null, leaderSessionUid: null, dshCallId: null,
      questions: [{ id: "q1", question: "需要人类拍板的问题" }], status: "awaiting_human",
    });
    assert.equal(ticket.ok, true, ticket.message);
    const tid = ticket.data.ticketId;
    const answers = [{ id: "q1", selected: [], custom: "非人类不应能提交的答案" }];
    for (const status of ["answered", "aborted", "timed_out"]) {
      const res = engine.resolveQuestionTicket({
        ticketId: tid, status, answers: status === "answered" ? answers : null, handledByKind: "bot", handledById: "bot_worker",
        attribution: { actorKind: "bot", actorId: "bot_worker", recordedBy: "tool:superfish_answer_question" },
      });
      assert.equal(res.ok, false, `bot ${status} must be denied on awaiting_human`);
      assert.equal(res.code, "HUMAN_GATE_REQUIRED");
      assert.equal(engine.getQuestionTicket(tid).data.status, "awaiting_human", `ticket must remain awaiting_human after bot ${status}`);
    }
    const spoofTool = engine.resolveQuestionTicket({
      ticketId: tid, status: "answered", answers, handledByKind: "human", handledById: "owner",
      attribution: { actorKind: "bot", actorId: "owner", recordedBy: "tool:superfish_answer_question" },
    });
    assert.equal(spoofTool.ok, false);
    assert.equal(spoofTool.code, "HUMAN_GATE_VIOLATION");
    const spoofRuntime = engine.resolveQuestionTicket({
      ticketId: tid, status: "timed_out", handledByKind: "human", handledById: "owner",
      attribution: { actorKind: "human", actorId: "owner", recordedBy: "runtime:question-waterfall" },
    });
    assert.equal(spoofRuntime.ok, false);
    assert.equal(spoofRuntime.code, "HUMAN_GATE_VIOLATION");
    assert.equal(engine.getQuestionTicket(tid).data.status, "awaiting_human");
    const human = engine.resolveQuestionTicket({
      ticketId: tid, status: "answered", answers, handledByKind: "human", handledById: "owner",
      attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "panel:question_resolve", delegationRef: "human_gate:question.resolve" },
    });
    assert.equal(human.ok, true, human.message);
    assert.equal(engine.getQuestionTicket(tid).data.status, "answered");
  } finally {
    handle.dispose();
  }
});

await test("T11. writeMemory: AI cannot self-declare human author or write shared role scope directly", () => {
  const { handle } = newHandle("memory");
  try {
    const { engine } = handle;
    const fakeHuman = engine.writeMemory({
      scopeKind: "bot", scopeId: "bot_r07", kind: "lesson", title: "R07 伪造人类作者", body: "工具通道伪造 createdByKind=human 必须被拒绝。",
      createdByKind: "human", createdById: "owner", origin: "bot",
      attribution: { recordedBy: "tool:superfish_remember", onBehalfOf: null, delegationRef: "call_r07" },
    });
    assert.equal(fakeHuman.ok, false);
    assert.equal(fakeHuman.code, "HUMAN_GATE_VIOLATION");
    const fakeHuman2 = engine.writeMemory({
      scopeKind: "bot", scopeId: "bot_r07", kind: "lesson", title: "R07 伪造人类作者2", body: "工具 provenance 伪造人类作者必须被拒绝。",
      createdByKind: "human", createdById: "owner",
      attribution: { recordedBy: "tool:superfish_remember", onBehalfOf: null, delegationRef: "call_r07_2" },
    });
    assert.equal(fakeHuman2.code, "HUMAN_GATE_VIOLATION");
    const roleDirect = engine.writeMemory({
      scopeKind: "role", scopeId: "role_r07", kind: "lesson", title: "R07 直写 role", body: "AI 不得绕过 mem_admissions 直写共享 role 作用域。",
      createdByKind: "bot", createdById: "bot_r07",
    });
    assert.equal(roleDirect.ok, false);
    assert.equal(roleDirect.code, "ROLE_SCOPE_HUMAN_ONLY");
    const legitHuman = engine.writeMemory({
      scopeKind: "bot", scopeId: "bot_r07", kind: "lesson", title: "R07 人类记忆", body: "合法的人类面板写入仍应成功。",
      createdByKind: "human", createdById: "owner",
    });
    assert.equal(legitHuman.ok, true, legitHuman.message);
  } finally {
    handle.dispose();
  }
});

if (process.env.R07_SELF_TEST === "1" && ONLY.length === 0) {
  await test("T12. Mutation self-proof: isolated source/bundle copies turn each R-07 group red under a single-point bypass", async () => {
    const mutRoot = makeTempDir("mutation");
    try {
      const runCopy = (label, mutation, only) => {
        const dir = join(mutRoot, label);
        mkdirSync(join(dir, "scripts"), { recursive: true });
        cpSync(join(PLUGIN_DIR, "src"), join(dir, "src"), { recursive: true });
        cpSync(join(PLUGIN_DIR, "lib"), join(dir, "lib"), { recursive: true });
        copyFileSync(join(PLUGIN_DIR, "package.json"), join(dir, "package.json"));
        copyFileSync(join(PLUGIN_DIR, "scripts", "toolchain.mjs"), join(dir, "scripts", "toolchain.mjs"));
        copyFileSync(join(PLUGIN_DIR, "scripts", "verify-r07-security.mjs"), join(dir, "scripts", "verify-r07-security.mjs"));
        if (mutation) {
          const fp = join(dir, mutation.file);
          let text = readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
          if (typeof mutation.from === "string") {
            const hits = text.split(mutation.from).length - 1;
            assert.equal(hits, 1, `${label}: mutation anchor must occur exactly once in ${mutation.file} (found ${hits}): ${mutation.from.slice(0, 80)}`);
            text = text.replace(mutation.from, mutation.to);
          } else {
            const next = mutation.transform(text);
            assert.notEqual(next, text, `${label}: mutation must change ${mutation.file}`);
            text = next;
          }
          writeFileSync(fp, text, "utf8");
        }
        return spawnSync(process.execPath, [join(dir, "scripts", "verify-r07-security.mjs")], {
          cwd: dir,
          env: { ...process.env, R07_ONLY: only, R07_SELF_TEST: "" },
          encoding: "utf8",
          timeout: 180_000,
        });
      };

      // Unmutated control copy must stay green (prevents a no-op judge).
      const control = runCopy("control", null, "T1,T2,T3,T4,T5,T6,T7,T8,T9,T10,T11");
      assert.equal(control.status, 0, `control copy must pass all groups: ${control.stderr || control.stdout}`);

      const mutations = [
        {
          label: "m1-path-kind-collapse",
          only: "T1,T4",
          // The suite loads the BUILT bundle, so the bypass must be applied to the bundle
          // (mutating src/*.ts alone was a no-op and left this self-proof unable to fail).
          file: "lib/index.js",
          from: 'if (parts.kind === "posix") return renderPathParts(parts);',
          to: 'if (parts.kind === "posix") return renderPathParts(parts).replace(/^\\/+/, "").toLowerCase();',
        },
        {
          label: "m2-policy-no-normalization",
          only: "T2,T3",
          file: "lib/index.js",
          from: 'value.replace(/[\\s\\u0000-\\u001f\\u007f]+/g, "").toLowerCase()',
          to: "value.trim()",
        },
        {
          label: "m3-drop-to-target-key",
          only: "T5",
          file: "lib/index.js",
          from: '\t"to",\n\t"to_path",',
          to: '\t"to_path",',
        },
        {
          label: "m4-role-bot-fallback-bypass",
          only: "T7",
          file: "lib/index.js",
          from: "if (hostSessionId !== null && isPinnedToOtherSession(byBot)) continue;",
          to: "if (false && hostSessionId !== null && isPinnedToOtherSession(byBot)) continue;",
        },
        {
          label: "m5-allowlist-add-deleteProject",
          only: "T8",
          file: "lib/index.js",
          from: 'const ENGINE_FOR_TOOLS_METHODS = [\n\t"addProjectRoot",',
          to: 'const ENGINE_FOR_TOOLS_METHODS = [\n\t"deleteProject",\n\t"addProjectRoot",',
        },
        {
          label: "m6-human-gate-fail-open",
          only: "T9",
          file: "lib/index.js",
          from: "const humanVerified = params.humanApprovalVerified === true;",
          to: "const humanVerified = params.humanApprovalVerified ?? true;",
        },
        {
          label: "m7-awaiting-human-abort-allowed",
          only: "T10",
          file: "lib/index.js",
          from: 'if (existing.status === "awaiting_human" && params.handledByKind !== "human") {',
          to: 'if (existing.status === "awaiting_human" && params.status === "answered" && params.handledByKind !== "human") {',
        },
        {
          label: "m8-writeMemory-role-direct-allowed",
          only: "T11",
          file: "lib/index.js",
          from: 'if (resolvedScope.scopeKind === "role" && input.createdByKind !== "human") return errResult("ROLE_SCOPE_HUMAN_ONLY"',
          to: 'if (false) return errResult("ROLE_SCOPE_HUMAN_ONLY"',
        },
        {
          label: "m9-shell-gate-bypassed",
          only: "T6",
          file: "lib/index.js",
          from: "if (isShellToolName(toolName)) {",
          to: "if (false && isShellToolName(toolName)) {",
        },
      ];
      for (const mutation of mutations) {
        const res = runCopy(mutation.label, mutation, mutation.only);
        const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
        assert.notEqual(res.status, 0, `${mutation.label}: mutated copy MUST fail (${mutation.only})`);
        const first = mutation.only.split(",")[0];
        assert.match(out, new RegExp(`${first}\\.`), `${mutation.label}: expected ${first} to report a failed assertion`);
        assert.match(out, /FAILED|AssertionError/, `${mutation.label}: expected a concrete assertion failure`);
      }
    } finally {
      safeRm(mutRoot);
    }
  });
}

for (const dir of tempDirs) safeRm(dir);

if (failures.length > 0) {
  console.error(`\n[verify-r07-security] ${passed} passed, ${failures.length} FAILED:`);
  for (const f of failures) console.error(`  - ${f.name}: ${f.err instanceof Error ? f.err.message : String(f.err)}`);
  process.exit(1);
}
console.log(`\n[verify-r07-security] PASS (${passed} groups)`);
