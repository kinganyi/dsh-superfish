#!/usr/bin/env node
/**
 * SuperFish v3.1 Roster Governance Verification Suite (`scripts/verify-v31-roster-governance.mjs`).
 *
 * Covers the S1 vertical slice:
 *  A. Roster fixed columns (Bot → 会话名 → 角色) / pure row view model.
 *  B. Three-factor strong validation + atomic provisioning & failure compensation across every
 *     AI tool / HTTP / engine entry; no auto-spawn on dispatch or ticket escalation.
 *  C. Owner-only BOT rename (domain + HTTP + audit/event + active session title linkage + @提及).
 *  D. PM session derived grouping (`project_pm`) + server claim stream guard.
 *  E/F. Header session-ownership placement, searchable ProjectSwitcher, pure helpers & static UI checks.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  buildGovernanceToolDefinitions,
  buildSessionToolDefinitions,
  createToolsEngineProxy,
  normalizeSessionTitle,
  normalizeBotName,
  validateProjectRoleProvisionDraft,
  replaceBotNameInTitle,
  utf8ByteLength,
  parseSteeringMentions,
  resolveSteeringRecipients,
  syncExistingHostSessions,
  isRoleRetirementCloseReason,
  ROLE_RETIREMENT_CLOSE_REASONS,
} = hostBundle;

const {
  classifySessionScope,
  groupProjectSessions,
  deriveRosterRowView,
  computeFloatingCoords,
  resolveSuperfishInvalidationPrefixes,
} = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "test-exports.js")).href);

const results = [];
const ONLY_TESTS = (process.env.SF_ONLY_TESTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
async function test(name, fn) {
  if (ONLY_TESTS.length > 0 && !ONLY_TESTS.some((p) => name.startsWith(p + " ") || name.startsWith(p + "."))) return;
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL", ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    console.error(`  ✗ ${name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-v31-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function safeRm(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* Windows handle release */ }
}
function readSource(rel) {
  return readFileSync(join(PLUGIN_DIR, "src", ...rel.split("/")), "utf8");
}

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
const GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } };

async function callApi(handler, method, url, body, peer) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = { writeHead(code) { statusCode = code; }, end(chunk) { raw = String(chunk ?? ""); } };
  await handler(req, res, peer);
  return { statusCode, json: JSON.parse(raw) };
}

function createTestHost() {
  const state = {
    failCreate: null,
    renameHostFail: false,
    renameHostFailIds: new Set(),
    availablePresets: ["super-agent-pm", "standard"],
    creates: [],
    renames: [],
    prompts: [],
    listItems: [],
    archiveCalls: [],
    archiveFail: null,
    archiveFailIds: new Set(),
    archiveUnknownIds: new Set(),
    withoutInitiatorActive: 0,
  };
  const controller = {
    async list() { return { items: state.listItems }; },
    async create(request) {
      state.creates.push(request);
      if (state.failCreate) throw new Error(state.failCreate);
      return { sessionId: request.sessionId };
    },
    async rename(request) {
      state.renames.push(request);
      if (state.renameHostFail || state.renameHostFailIds.has(request.sessionId)) throw new Error("simulated host rename failure");
      return {};
    },
    async prompt(request) { state.prompts.push(request); return { accepted: true }; },
  };
  const workspaceRegistry = {
    archivedSessionIds: [],
    async resolveByPath() { return null; },
    async archiveSession(sessionId, options) {
      state.archiveCalls.push({
        sessionId,
        options,
        insideWithoutInitiator: state.withoutInitiatorActive > 0,
      });
      if (state.archiveFail) throw new Error(state.archiveFail);
      if (state.archiveFailIds.has(sessionId)) throw new Error(`simulated host archive failure for ${sessionId}`);
      if (state.archiveUnknownIds.has(sessionId)) {
        const err = new Error(`cannot archive session '${sessionId}': live sessions and session persistence hold no such session`);
        err.name = "WorkspaceUnknownSessionError";
        throw err;
      }
      if (!workspaceRegistry.archivedSessionIds.includes(sessionId)) workspaceRegistry.archivedSessionIds.push(sessionId);
    },
  };
  const agentPresets = { async list() { return state.availablePresets; } };
  const agents = {
    async withoutInitiator(fn) {
      state.withoutInitiatorActive += 1;
      try { return await fn(); } finally { state.withoutInitiatorActive -= 1; }
    },
  };
  const ctx = {
    get(name) {
      if (name === "sessionController") return controller;
      if (name === "workspaceRegistry") return workspaceRegistry;
      if (name === "agentPresets") return agentPresets;
      if (name === "agents") return agents;
      return undefined;
    },
    on() { return () => {}; },
  };
  return { ctx, state, controller, workspaceRegistry };
}

function newRuntime(tag) {
  const dir = makeTempDir(tag);
  const host = createTestHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  return {
    dir,
    host,
    handle,
    engine: handle.engine,
    dispatcher: handle.steeringDispatcher,
    dispose() {
      try { handle.dispose(); } catch { /* ignore */ }
      safeRm(dir);
    },
  };
}

/** Direct read-only DB helper for event/audit audit assertions (no business mutation). */
function sqlAll(engine, sql, ...params) {
  const db = engine?.storage?.controlDb;
  assert.ok(db, "runtime engine.storage.controlDb must be readable for event/audit assertions");
  return db.prepare(sql).all(...params);
}

function sessionRow(engine, hostSessionId) {
  return sqlAll(
    engine,
    "SELECT session_uid, session_id, status, close_reason, project_id, stream_id, host_archived, title, closed_at FROM sf_sessions WHERE host = 'dsh' AND session_id = ?",
    hostSessionId,
  )[0] ?? null;
}

function activeMemberships(engine, projectKey) {
  const res = engine.listProjectMemberships(projectKey);
  assert.equal(res.ok, true);
  return res.data;
}

/** Invariant: every active project session is bound by an active membership (no roster-less active session). */
function assertNoRosterlessActiveSession(engine, projectKey) {
  const detail = engine.getProjectDetail(projectKey).data;
  const members = activeMemberships(engine, projectKey);
  const bound = new Set(members.map((m) => m.sessionUid).filter(Boolean));
  for (const s of detail.sessions) {
    if (s.status === "active" || s.status === "opening") {
      assert.ok(bound.has(s.sessionUid), `active project session「${s.title ?? s.sessionUid}」must be bound to an active membership`);
    }
  }
  for (const m of members) {
    assert.ok(m.hostSessionId, `active membership ${m.membershipId} (${m.role}) must be bound to a native session`);
    assert.ok(m.sessionUid, `active membership ${m.membershipId} must have a sessionUid`);
  }
  return detail;
}

// ── T1. Pure helpers (validation / row view / scope / geometry / cache) ─────
await test("T1. Pure helpers: three-factor validation, titles/BOT names, roster row view, PM scope, floating geometry", () => {
  // normalizeSessionTitle
  assert.equal(normalizeSessionTitle(undefined).code, "SESSION_TITLE_REQUIRED");
  assert.equal(normalizeSessionTitle("   ").code, "SESSION_TITLE_REQUIRED");
  assert.equal(normalizeSessionTitle("a\nb").code, "INVALID_SESSION_TITLE");
  assert.equal(normalizeSessionTitle("a\tb").code, "INVALID_SESSION_TITLE");
  assert.equal(normalizeSessionTitle("a\u0001b").code, "INVALID_SESSION_TITLE");
  const zh81 = "测".repeat(27); // 81 UTF-8 bytes
  assert.equal(utf8ByteLength(zh81), 81);
  assert.equal(normalizeSessionTitle(zh81).code, "INVALID_SESSION_TITLE");
  const zh80 = "测".repeat(26) + "ab"; // 78+2 = 80 bytes
  assert.equal(utf8ByteLength(zh80), 80);
  assert.equal(normalizeSessionTitle(`  ${zh80}  `).ok, true);
  assert.equal(normalizeSessionTitle(`  ${zh80}  `).title, zh80);

  // validateProjectRoleProvisionDraft — each missing factor yields its own coded error
  assert.equal(validateProjectRoleProvisionDraft({ role: "pm", sessionTitle: "x" }).code, "BOT_REQUIRED");
  assert.equal(validateProjectRoleProvisionDraft({ botId: "b", sessionTitle: "x" }).code, "ROLE_REQUIRED");
  assert.equal(validateProjectRoleProvisionDraft({ botId: "b", role: "pm" }).code, "SESSION_TITLE_REQUIRED");
  assert.equal(validateProjectRoleProvisionDraft({ botId: "b", role: "leader", sessionTitle: "x" }).code, "STREAM_REQUIRED");
  assert.equal(validateProjectRoleProvisionDraft({ botId: "b", role: "boss", sessionTitle: "x" }).code, "INVALID_ROLE");
  const okDraft = validateProjectRoleProvisionDraft({ botId: " b ", role: "leader", streamId: " s ", sessionTitle: " X 会话 " });
  assert.equal(okDraft.ok, true);
  assert.deepEqual(okDraft.value, { botId: "b", role: "leader", streamId: "s", sessionTitle: "X 会话", sessionUid: null });

  // normalizeBotName
  assert.equal(normalizeBotName("  ").code, "BOT_NAME_REQUIRED");
  assert.equal(normalizeBotName("a\nb").code, "INVALID_BOT_NAME");
  assert.equal(normalizeBotName("字".repeat(27)).code, "INVALID_BOT_NAME");
  assert.equal(normalizeBotName("  新名字  ").name, "新名字");

  // replaceBotNameInTitle — all occurrences, 80-byte ceiling, no change when absent
  const rep = replaceBotNameInTitle("旧名 · PM · 旧名", "旧名", "新名字");
  assert.equal(rep.changed, true);
  assert.equal(rep.title, "新名字 · PM · 新名字");
  assert.equal(replaceBotNameInTitle("无关标题", "旧名", "新名").changed, false);
  const longTitle = `${"前".repeat(20)}旧名${"后".repeat(20)}`;
  const truncated = replaceBotNameInTitle(longTitle, "旧名", "非常长的新名称");
  assert.ok(utf8ByteLength(truncated.title) <= 80);

  // deriveRosterRowView
  const baseM = {
    membershipId: "m1", botId: "b1", botName: "小鱼", role: "leader", streamId: "s1", streamName: "研发线",
    sessionUid: null, hostSessionId: null, sessionTitle: null, sessionStatus: null, presetId: "super-agent-pm",
    title: "研发线 负责人", status: "active",
  };
  const unboundView = deriveRosterRowView(baseM);
  assert.equal(unboundView.botLabel, "小鱼");
  assert.equal(unboundView.sessionBound, false);
  assert.equal(unboundView.needsSpawn, true);
  assert.equal(unboundView.primaryAction, "spawn");
  assert.equal(typeof unboundView.sessionLabel, "string");
  assert.ok(unboundView.sessionLabel.length > 0);
  assert.equal(unboundView.roleLabel, "工作线负责人");
  assert.equal(unboundView.streamLabel, "研发线");
  assert.equal(typeof unboundView.presetLabel, "string");
  assert.ok(unboundView.presetLabel.length > 0);
  assert.equal(typeof unboundView.tooltip, "string");
  assert.ok(unboundView.tooltip.length > 0);
  assert.equal(deriveRosterRowView({ ...baseM, role: "worker" }).roleLabel, "执行成员");
  const untitled = deriveRosterRowView({ ...baseM, sessionUid: "u1", hostSessionId: "h1", sessionTitle: "  ", sessionStatus: "idle" });
  assert.equal(untitled.sessionBound, true);
  assert.equal(untitled.needsSpawn, false);
  assert.equal(untitled.primaryAction, "open");
  assert.equal(typeof untitled.sessionLabel, "string");
  assert.ok(untitled.sessionLabel.length > 0);
  assert.equal(typeof untitled.sessionStatusLabel, "string");
  assert.ok(untitled.sessionStatusLabel.length > 0);
  const titled = deriveRosterRowView({ ...baseM, role: "pm", streamName: null, sessionUid: "u1", hostSessionId: "h1", sessionTitle: "PM 主会话", sessionStatus: "active" });
  assert.equal(titled.sessionLabel, "PM 主会话");
  assert.equal(titled.sessionBound, true);
  assert.equal(titled.needsSpawn, false);
  assert.equal(titled.roleLabel, "项目经理");
  assert.equal(titled.streamLabel, null);
  const archived = deriveRosterRowView({ ...baseM, sessionUid: "u1", hostSessionId: "h1", sessionTitle: "旧会话", archived: true });
  assert.equal(archived.needsSpawn, true);
  assert.equal(archived.sessionTone, "danger");
  assert.equal(typeof archived.sessionStatusLabel, "string");
  assert.ok(archived.sessionStatusLabel.length > 0);

  // classifySessionScope / groupProjectSessions
  const streams = [{ streamId: "s1", status: "active" }, { streamId: "s2", status: "active" }];
  const memberships = [
    { membershipId: "pm1", projectId: "p1", role: "pm", botId: "pmBot", sessionUid: "uPm", status: "active", streamId: null },
    { membershipId: "l1", projectId: "p1", role: "leader", botId: "ldBot", sessionUid: "uLd", status: "active", streamId: "s1" },
  ];
  const sess = (uid, botId, streamId) => ({ sessionUid: uid, botId, projectId: "p1", streamId, title: uid });
  assert.equal(classifySessionScope(sess("uPm", "pmBot", null), memberships, streams), "project_pm");
  assert.equal(classifySessionScope(sess("uCasual", "pmBot", null), memberships, streams), "unassigned");
  assert.equal(classifySessionScope(sess("uLd", "ldBot", "s1"), memberships, streams), "stream");
  assert.equal(classifySessionScope(sess("uLdNull", "ldBot", null), memberships, streams), "unassigned");
  assert.equal(classifySessionScope(sess("uGone", "ldBot", "deletedStream"), memberships, streams), "unassigned");
  // legacy PM (sessionUid null) fallback only when the bot has no other active roles
  const legacyMembers = [{ membershipId: "pmL", projectId: "p1", role: "pm", botId: "pmLegacy", sessionUid: null, status: "active", streamId: null }];
  assert.equal(classifySessionScope(sess("uOld", "pmLegacy", null), legacyMembers, streams), "project_pm");
  const legacyPlusRole = [...legacyMembers, { membershipId: "wL", projectId: "p1", role: "worker", botId: "pmLegacy", sessionUid: null, status: "active", streamId: "s2" }];
  assert.equal(classifySessionScope(sess("uOld", "pmLegacy", null), legacyPlusRole, streams), "unassigned");
  // pinned PM must not exempt the same bot's casual sessions
  const pinned = [{ membershipId: "pmP", projectId: "p1", role: "pm", botId: "pmBot", sessionUid: "uPmPinned", status: "active", streamId: null }];
  assert.equal(classifySessionScope(sess("uCasual2", "pmBot", null), pinned, streams), "unassigned");
  // P1-3 (blind-review): an active PM membership's exact sessionUid outranks a historical
  // stream_id left on the session row; the legacy fallback still requires stream-less sessions.
  assert.equal(classifySessionScope(sess("uPm", "pmBot", "s1"), memberships, streams), "project_pm");
  assert.equal(classifySessionScope(sess("uPm", "pmBot", "s2"), memberships, streams), "project_pm");
  assert.equal(classifySessionScope(sess("uPm", "pmBot", "missingStream"), memberships, streams), "project_pm");
  assert.equal(classifySessionScope(sess("uOld", "pmLegacy", "s1"), legacyMembers, streams), "stream");
  assert.equal(classifySessionScope(sess("uOld", "pmLegacy", "deletedStream"), legacyMembers, streams), "unassigned");
  const groupedHistorical = groupProjectSessions(
    [sess("uPm", "pmBot", "s1"), sess("uLd", "ldBot", "s1")],
    memberships,
    streams,
  );
  assert.equal(groupedHistorical.projectPm.length, 1);
  assert.equal(groupedHistorical.projectPm[0].sessionUid, "uPm");
  assert.equal(groupedHistorical.byStream.get("s1").length, 1);
  assert.equal(groupedHistorical.byStream.get("s1")[0].sessionUid, "uLd");
  const grouped = groupProjectSessions(
    [sess("uPm", "pmBot", null), sess("uLd", "ldBot", "s1"), sess("uOther", "x", null), sess("uGone", "y", "missing")],
    memberships,
    streams,
  );
  assert.equal(grouped.projectPm.length, 1);
  assert.equal(grouped.projectPm[0].sessionUid, "uPm");
  assert.equal(grouped.byStream.get("s1").length, 1);
  assert.equal(grouped.unassigned.length, 2);
  assert.ok(grouped.unassigned.every((s) => s.sessionUid !== "uPm"));

  // computeFloatingCoords — tall menu + shrink/flip without overflow
  const el = (rect) => ({ getBoundingClientRect: () => rect });
  const tall = computeFloatingCoords(el({ left: 40, top: 100, bottom: 140, width: 240, height: 40 }), { maxHeight: 420, minHeight: 220, flipThreshold: 240, minWidth: 220, clampWidthToViewport: true });
  assert.equal(tall.maxHeight, 420);
  assert.equal(tall.top, 144);
  const flipped = computeFloatingCoords(el({ left: 40, top: 700, bottom: 740, width: 240, height: 40 }), { maxHeight: 420, minHeight: 220, flipThreshold: 240, minWidth: 220, clampWidthToViewport: true });
  assert.equal(flipped.maxHeight, 420);
  assert.ok(flipped.bottom > 0 && flipped.top === undefined);
  const tight = computeFloatingCoords(el({ left: 40, top: 200, bottom: 600, width: 240, height: 400 }), { maxHeight: 420, minHeight: 220, flipThreshold: 240, minWidth: 220, clampWidthToViewport: true });
  assert.equal(tight.maxHeight, 188, "tight space must shrink the menu cap to the available viewport space");
  assert.ok(tight.maxHeight <= 800 - 600 - 12);

  // mutation-domain invalidation for BOT rename also covers projects/sessions
  const prefixes = resolveSuperfishInvalidationPrefixes("/bots/bot_123");
  for (const p of ["/bots", "/projects", "/sessions"]) assert.ok(prefixes.includes(p), `bot rename must invalidate ${p}`);
});

// ── T2. Missing three factors / invalid inputs never write; direct engine paths gated
await test("T2. Missing Bot/session title/role never writes; engine createProject/createStream/updateStreamLeader/setProjectGovernance refuse session-less rosters", async () => {
  const rt = newRuntime("t2-validation");
  try {
    const { engine, dispatcher, host } = rt;
    const pm = engine.createBot({ name: "T2-PM" }, "owner").data;
    const ld = engine.createBot({ name: "T2-领队" }, "owner").data;
    const wk = engine.createBot({ name: "T2-执行" }, "owner").data;
    const proj = engine.createProject({ name: "T2-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T2-线", actorId: "owner" }).data;

    const attempts = [
      [{ projectKey: proj.key, role: "pm", sessionTitle: "x" }, "BOT_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, sessionTitle: "x" }, "ROLE_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, role: "pm" }, "SESSION_TITLE_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "a\nb" }, "INVALID_SESSION_TITLE"],
      [{ projectKey: proj.key, botId: pm.botId, role: "leader", sessionTitle: "合法会话名" }, "STREAM_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "带会话名但无会话" }, "SESSION_REQUIRED"],
    ];
    for (const [args, code] of attempts) {
      const res = engine.assignProjectRole({ ...args, assignedBy: "owner" });
      assert.equal(res.ok, false, `assign ${JSON.stringify(args)} must fail`);
      assert.equal(res.code, code);
    }
    assert.equal(activeMemberships(engine, proj.key).length, 0);
    assert.equal(engine.listSessions({ projectId: proj.projectId }).data.length, 0);
    assert.equal(host.state.creates.length, 0);

    // dispatcher orchestrator: same gate, no spawn for invalid input
    for (const [args, code] of [
      [{ projectKey: proj.key, role: "pm", sessionTitle: "x" }, "BOT_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, sessionTitle: "x" }, "ROLE_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, role: "pm" }, "SESSION_TITLE_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, role: "leader", sessionTitle: "x" }, "STREAM_REQUIRED"],
      [{ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "测".repeat(27) }, "INVALID_SESSION_TITLE"],
    ]) {
      const res = await dispatcher.provisionProjectRole(args);
      assert.equal(res.ok, false);
      assert.equal(res.code, code);
    }
    assert.equal(host.state.creates.length, 0);
    assert.equal(activeMemberships(engine, proj.key).length, 0);

    // Direct engine paths may not mint session-less memberships
    const projectCountBefore = engine.listProjects().data.length;
    const badProject = engine.createProject({ name: "T2-不该创建", type: "code", defaultBotId: pm.botId }, "owner");
    assert.equal(badProject.ok, false);
    assert.equal(badProject.code, "PROVISION_REQUIRED");
    assert.equal(engine.listProjects().data.length, projectCountBefore);

    const badStream = engine.createStream({ projectKey: proj.key, name: "不该建线", leaderBotId: ld.botId, actorId: "owner" });
    assert.equal(badStream.ok, false);
    assert.equal(badStream.code, "PROVISION_REQUIRED");
    assert.equal(engine.getProjectDetail(proj.key).data.streams.length, 1);

    const badLeaderNoTitle = engine.updateStreamLeader(proj.key, stream.streamId, ld.botId, "owner", undefined, undefined, null);
    assert.equal(badLeaderNoTitle.ok, false);
    assert.equal(badLeaderNoTitle.code, "SESSION_TITLE_REQUIRED");
    const badLeaderNoSession = engine.updateStreamLeader(proj.key, stream.streamId, ld.botId, "owner", undefined, undefined, "只有标题");
    assert.equal(badLeaderNoSession.ok, false);
    assert.equal(badLeaderNoSession.code, "SESSION_REQUIRED");
    assert.equal(engine.getProjectDetail(proj.key).data.streams.find((s) => s.streamId === stream.streamId).leaderBotId, null);

    const badGov = engine.setProjectGovernance(proj.key, { defaultBotId: wk.botId }, "owner");
    assert.equal(badGov.ok, false);
    assert.equal(badGov.code, "PROVISION_REQUIRED");
    assert.equal(engine.getProjectDetail(proj.key).data.project.defaultBotId, null);

    // Bot name validation (engine-level)
    assert.equal(engine.renameBot(pm.botId, "  ", "owner").code, "BOT_NAME_REQUIRED");
    assert.equal(engine.renameBot(pm.botId, "a\nb", "owner").code, "INVALID_BOT_NAME");
    assert.equal(engine.renameBot(pm.botId, "字".repeat(27), "owner").code, "INVALID_BOT_NAME");
    assert.equal(engine.getBotDetail(pm.botId).data.name, "T2-PM");
  } finally {
    rt.dispose();
  }
});

// ── T3. Spawn-first provisioning happy path + title/rename/host audit
await test("T3. provisionProjectRole spawns with explicit title, writes title to host+DB, commits membership/event/audit, binds leader", async () => {
  const rt = newRuntime("t3-provision");
  try {
    const { engine, dispatcher, host } = rt;
    const pm = engine.createBot({ name: "T3-PM" }, "owner").data;
    const ld = engine.createBot({ name: "T3-Leader" }, "owner").data;
    const proj = engine.createProject({ name: "T3-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T3-研发线", actorId: "owner" }).data;

    const pmRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "  T3 PM 主会话  ", actorId: "owner" });
    assert.equal(pmRes.ok, true);
    assert.equal(pmRes.mode, "spawn");
    assert.equal(pmRes.title, "T3 PM 主会话");
    assert.equal(pmRes.membership.role, "pm");
    assert.equal(pmRes.membership.sessionTitle, "T3 PM 主会话");
    assert.equal(pmRes.membership.hostSessionId, pmRes.hostSessionId);
    assert.equal(stream.leaderBotId, null);
    assert.equal(engine.getProjectDetail(proj.key).data.project.defaultBotId, pm.botId);
    assert.equal(host.state.creates.length, 1);
    assert.ok(host.state.renames.some((r) => r.sessionId === pmRes.hostSessionId && r.title === "T3 PM 主会话"), "host rename must pin the explicit title");
    assertNoRosterlessActiveSession(engine, proj.key);

    const ldRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: ld.botId, role: "leader", streamId: stream.streamId, sessionTitle: "T3 研发线负责人会话", actorId: "owner" });
    assert.equal(ldRes.ok, true);
    assert.equal(ldRes.membership.role, "leader");
    assert.equal(ldRes.membership.streamId, stream.streamId);
    assert.equal(engine.getProjectDetail(proj.key).data.streams.find((s) => s.streamId === stream.streamId).leaderBotId, ld.botId);
    assertNoRosterlessActiveSession(engine, proj.key);
    assert.equal(host.state.creates.length, 2);

    // event + four-cell audit evidence
    const evts = sqlAll(engine, "SELECT type, payload FROM sf_events WHERE type = 'project.role_assigned' ORDER BY seq");
    assert.equal(evts.length, 2);
    assert.ok(evts.some((e) => String(e.payload).includes("T3 PM 主会话")));
    const audits = sqlAll(engine, "SELECT action, actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit WHERE action = 'project.role.assign'");
    assert.ok(audits.length >= 2);
    for (const a of audits) {
      assert.ok(String(a.actor_id ?? "").length > 0);
      assert.ok(String(a.recorded_by ?? "").length > 0);
    }

    // spawn failure: SESSION_CREATE_FAILED leaves no roster row and the pre-reserved row closed
    const wk = engine.createBot({ name: "T3-Worker" }, "owner").data;
    host.state.failCreate = "T3 simulated create failure";
    const failRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T3 失败执行会话" });
    host.state.failCreate = null;
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, "SESSION_CREATE_FAILED");
    assert.equal(activeMemberships(engine, proj.key).some((m) => m.botId === wk.botId), false);
    const failedRows = engine.listSessions({ projectId: proj.projectId }).data.filter((s) => s.title === "T3 失败执行会话");
    assert.ok(failedRows.every((s) => s.status === "closed"), "failed create must leave only closed pre-reserved row");
    assertNoRosterlessActiveSession(engine, proj.key);
  } finally {
    rt.dispose();
  }
});

// ── T4. Commit failure compensation + bind failure compensation ──────────────
await test("T4. Failure compensation: membership commit failure closes spawned session; bind failure closes new session; stale session retired", async () => {
  const rt = newRuntime("t4-compensation");
  try {
    const { engine, dispatcher, host } = rt;
    const pm = engine.createBot({ name: "T4-PM" }, "owner").data;
    const wk = engine.createBot({ name: "T4-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T4-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T4-线", actorId: "owner" }).data;
    const pmRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T4 PM 会话" });
    assert.equal(pmRes.ok, true);

    // Force commit failure AFTER a successful spawn
    const origProvision = engine.provisionProjectRole;
    engine.provisionProjectRole = () => ({ ok: false, code: "ROLE_ASSIGN_FAILED", message: "simulated commit failure", effects: [] });
    let failed;
    try {
      failed = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T4 提交失败的会话" });
    } finally {
      engine.provisionProjectRole = origProvision;
    }
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "ROLE_ASSIGN_FAILED");
    const compRows = engine.listSessions({ projectId: proj.projectId }).data.filter((s) => s.title === "T4 提交失败的会话");
    assert.equal(compRows.filter((s) => s.status === "active" || s.status === "opening").length, 0, "commit failure must close & detach the spawned session");
    assert.equal(activeMemberships(engine, proj.key).some((m) => m.botId === wk.botId), false);
    assertNoRosterlessActiveSession(engine, proj.key);

    // Bind failure on an existing membership (spawnRoleSession with membershipId)
    const wkOk = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T4 Worker 原会话" });
    assert.equal(wkOk.ok, true);
    const origBind = engine.bindMembershipSession;
    engine.bindMembershipSession = () => ({ ok: false, code: "MEMBERSHIP_BIND_FAILED", message: "simulated bind failure", effects: [] });
    let bindFail;
    try {
      bindFail = await dispatcher.spawnRoleSession({
        projectKey: proj.key,
        botId: wk.botId,
        role: "worker",
        streamId: stream.streamId,
        membershipId: wkOk.membershipId,
        title: "T4 绑定失败的新会话",
      });
    } finally {
      engine.bindMembershipSession = origBind;
    }
    assert.equal(bindFail.ok, false);
    assert.equal(bindFail.code, "MEMBERSHIP_BIND_FAILED");
    const newRows = engine.listSessions({ projectId: proj.projectId }).data.filter((s) => s.title === "T4 绑定失败的新会话");
    assert.equal(newRows.filter((s) => s.status === "active" || s.status === "opening").length, 0, "bind failure must close the newly spawned session");
    const stillBound = activeMemberships(engine, proj.key).find((m) => m.membershipId === wkOk.membershipId);
    assert.equal(stillBound.sessionUid, wkOk.sessionUid, "old membership binding must remain intact after failed rebind");
    assertNoRosterlessActiveSession(engine, proj.key);

    // Rebind to an existing session: old session is retired (closed & detached), new title written host+DB
    const newSess = engine.upsertSession({ host: "dsh", sessionId: "host-t4-existing", botId: wk.botId, title: "旧标题将被更新" }).data;
    const rebind = await dispatcher.provisionProjectRole({
      projectKey: proj.key,
      botId: wk.botId,
      role: "worker",
      streamId: stream.streamId,
      sessionTitle: "改绑后的标题",
      sessionUid: newSess.sessionUid,
    });
    assert.equal(rebind.ok, true);
    assert.equal(rebind.mode, "bind");
    assert.equal(rebind.hostRenamed, true);
    assert.equal(engine.getSessionByUid(newSess.sessionUid).data.title, "改绑后的标题");
    const oldRow = engine.getSessionByUid(wkOk.sessionUid).data;
    assert.equal(oldRow.status, "closed", "replaced old session must be closed");
    assert.equal(oldRow.projectId, null, "replaced old session must be detached from the project");
    assert.ok(host.state.renames.some((r) => r.sessionId === "host-t4-existing" && r.title === "改绑后的标题"));
    assertNoRosterlessActiveSession(engine, proj.key);
  } finally {
    rt.dispose();
  }
});

// ── T5. Provision project / stream / stream leader entries + compensation ─────
await test("T5. Unified project/stream/leader provisioning: three factors required, success atomic, failures rollback project/stream", async () => {
  const rt = newRuntime("t5-project-stream");
  try {
    const { engine, dispatcher, host } = rt;
    const pm = engine.createBot({ name: "T5-PM" }, "owner").data;
    const ld = engine.createBot({ name: "T5-Leader" }, "owner").data;
    const wk = engine.createBot({ name: "T5-Worker" }, "owner").data;

    // project + PM without session title => no write
    const p1 = await dispatcher.provisionProject({ name: "T5-无标题", type: "code", pmBotId: pm.botId, actorId: "owner" });
    assert.equal(p1.ok, false);
    assert.equal(p1.code, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.listProjects().data.some((p) => p.name === "T5-无标题"), false);

    // project + PM spawn failure => project rolled back, no roster/session left
    host.state.failCreate = "T5 project pm create failed";
    const p2 = await dispatcher.provisionProject({ name: "T5-回滚项目", type: "code", pmBotId: pm.botId, pmSessionTitle: "T5 PM 会话", actorId: "owner" });
    host.state.failCreate = null;
    assert.equal(p2.ok, false);
    assert.equal(p2.code, "SESSION_CREATE_FAILED");
    assert.equal(engine.listProjects().data.some((p) => p.name === "T5-回滚项目"), false, "failed PM provisioning must roll back the whole project");
    assert.equal(engine.listSessions().data.some((s) => s.title === "T5 PM 会话" && s.status === "active"), false);

    // project + PM success
    const p3 = await dispatcher.provisionProject({ name: "T5-成功项目", type: "code", pmBotId: pm.botId, pmSessionTitle: "T5 PM 主会话", actorId: "owner" });
    assert.equal(p3.ok, true);
    assert.equal(p3.project.defaultBotId, pm.botId);
    assert.equal(p3.membership.role, "pm");
    const projectKey = p3.project.key;
    assertNoRosterlessActiveSession(engine, projectKey);

    // stream with leader without title => no stream; failure => rollback stream
    const streamsBefore = engine.getProjectDetail(projectKey).data.streams.length;
    const s1 = await dispatcher.provisionStream({ projectKey, name: "T5-无标题线", leaderBotId: ld.botId, actorId: "owner" });
    assert.equal(s1.ok, false);
    assert.equal(s1.code, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.getProjectDetail(projectKey).data.streams.length, streamsBefore);

    host.state.failCreate = "T5 leader create failed";
    const s2 = await dispatcher.provisionStream({ projectKey, name: "T5-回滚线", leaderBotId: ld.botId, leaderSessionTitle: "T5 负责人会话", actorId: "owner" });
    host.state.failCreate = null;
    assert.equal(s2.ok, false);
    assert.equal(s2.code, "SESSION_CREATE_FAILED");
    assert.equal(engine.getProjectDetail(projectKey).data.streams.some((s) => s.name === "T5-回滚线"), false, "failed leader provisioning must roll back the stream");
    assert.equal(activeMemberships(engine, projectKey).some((m) => m.botId === ld.botId), false);

    const s3 = await dispatcher.provisionStream({ projectKey, name: "T5-研发线", leaderBotId: ld.botId, leaderSessionTitle: "T5 研发线负责人", actorId: "owner" });
    assert.equal(s3.ok, true);
    assert.equal(s3.stream.leaderBotId, ld.botId);
    assert.equal(s3.leader.ok, true);
    assertNoRosterlessActiveSession(engine, projectKey);

    // stream leader change without title => reject; valid spawn replaces old leader session
    const w1 = await dispatcher.provisionStreamLeader({ projectKey, streamId: s3.stream.streamId, leaderBotId: wk.botId, actorId: "owner" });
    assert.equal(w1.ok, false);
    assert.equal(w1.code, "SESSION_TITLE_REQUIRED");
    const w2 = await dispatcher.provisionStreamLeader({ projectKey, streamId: s3.stream.streamId, leaderBotId: wk.botId, sessionTitle: "T5 新负责人会话", actorId: "owner" });
    assert.equal(w2.ok, true);
    assert.equal(w2.stream.leaderBotId, wk.botId);
    const oldLeaderRow = engine.getSessionByUid(s3.leader.sessionUid).data;
    assert.equal(oldLeaderRow.status, "closed", "replaced leader's old session must be retired");
    assertNoRosterlessActiveSession(engine, projectKey);

    // clearing leader is allowed (no new roster) and retires the bound session
    const w3 = await dispatcher.provisionStreamLeader({ projectKey, streamId: s3.stream.streamId, leaderBotId: null, actorId: "owner" });
    assert.equal(w3.ok, true);
    assert.equal(w3.stream.leaderBotId, null);
    assert.equal(engine.getSessionByUid(w2.leader.sessionUid).data.status, "closed");
    assert.equal(activeMemberships(engine, projectKey).some((m) => m.role === "leader"), false);
  } finally {
    rt.dispose();
  }
});

// ── T6. AI tools: missing three factors don't write; allowed calls spawn/bind; create_stream leader gate
await test("T6. AI tools: assign/spawn/session_spawn/manage_project require Bot+sessionTitle+role and never write on missing fields", async () => {
  const rt = newRuntime("t6-tools");
  try {
    const { engine, dispatcher, host, handle } = rt;
    const pm = engine.createBot({ name: "T6-PM" }, "owner").data;
    const ld = engine.createBot({ name: "T6-Leader" }, "owner").data;
    const wk = engine.createBot({ name: "T6-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T6-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T6-线", actorId: "owner" }).data;
    // R-07: offline no-exec calls no longer inherit PM by default. This validation suite uses a
    // real session-bound active PM membership as the caller context for every governance tool call.
    const callerPmBot = engine.createBot({ name: "T6-CallerPM" }, "owner").data;
    const callerPmSess = engine.upsertSession({
      host: "dsh", sessionId: "t6-caller-pm-sess", botId: callerPmBot.botId, projectId: proj.projectId, title: "T6-CallerPM 会话",
    }).data;
    const callerPmAssign = engine.assignProjectRole({
      projectKey: proj.key, botId: callerPmBot.botId, role: "pm", sessionTitle: "T6-CallerPM 会话",
      sessionUid: callerPmSess.sessionUid, assignedBy: "owner",
    });
    assert.equal(callerPmAssign.ok, true, `T6 caller PM assignment failed: ${callerPmAssign.message ?? ""}`);
    let pmExec = { callId: "t6-pm-call", agent: { id: callerPmSess.sessionId } };
    const baselineMemberships = activeMemberships(engine, proj.key).length;
    const proxy = createToolsEngineProxy(engine);
    // Owner-only / compensation capabilities are physically absent from the AI tool proxy.
    for (const forbidden of ["renameBot", "rollbackProjectProvision", "rollbackStreamProvision", "retireRoleSessionIfUnbound"]) {
      assert.equal(forbidden in proxy, false, `${forbidden} must not be exposed to AI tools`);
    }
    const govDeps = { engine: proxy, steeringDispatcher: dispatcher, outbox: handle.outbox };
    const govTools = buildGovernanceToolDefinitions(govDeps);
    assert.equal(govTools.some((t) => /rename/i.test(t.name)), false, "there must be no AI tool for renaming BOTs");
    const sessionTools = buildSessionToolDefinitions({ engine: proxy, steeringDispatcher: dispatcher });
    const assignTool = govTools.find((t) => t.name === "superfish_assign_project_role");
    const spawnTool = govTools.find((t) => t.name === "superfish_spawn_project_session");
    const manageTool = govTools.find((t) => t.name === "superfish_manage_project");
    const sessionSpawnTool = sessionTools.find((t) => t.name === "superfish_session_spawn");

    // schema declares the three factors
    assert.ok(assignTool.parameters.required.includes("sessionTitle"));
    assert.ok(spawnTool.parameters.required.includes("sessionTitle"));
    assert.ok(assignTool.parameters.required.includes("botId") && assignTool.parameters.required.includes("role"));

    // missing fields → coded errors, zero writes, zero host creates
    assert.equal((await assignTool.execute({ projectKey: proj.key, role: "worker", streamId: stream.streamId, sessionTitle: "x" }, pmExec)).error, "BOT_REQUIRED");
    assert.equal((await assignTool.execute({ projectKey: proj.key, botId: wk.botId, sessionTitle: "x" }, pmExec)).error, "ROLE_REQUIRED");
    assert.equal((await assignTool.execute({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId }, pmExec)).error, "SESSION_TITLE_REQUIRED");
    assert.equal((await assignTool.execute({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "bad\ntitle" }, pmExec)).error, "INVALID_SESSION_TITLE");
    assert.equal((await spawnTool.execute({ projectKey: proj.key, role: "worker", botId: wk.botId, streamId: stream.streamId }, pmExec)).error, "SESSION_TITLE_REQUIRED");
    assert.equal((await spawnTool.execute({ projectKey: proj.key, role: "worker", botId: wk.botId, streamId: stream.streamId, sessionTitle: "测".repeat(27) }, pmExec)).error, "INVALID_SESSION_TITLE");
    assert.equal((await manageTool.execute({ projectKey: proj.key, action: "create_stream", name: "T6-无标题线", leaderBotId: ld.botId }, pmExec)).error, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.getProjectDetail(proj.key).data.streams.length, 1);
    assert.equal(activeMemberships(engine, proj.key).length, baselineMemberships);
    assert.equal(host.state.creates.length, 0);

    // superfish_session_spawn with projectKey enforces all three factors and writes nothing
    assert.equal((await sessionSpawnTool.execute({ prompt: "做点事", projectKey: proj.key, botId: wk.botId, sessionTitle: "独立标题" }, pmExec)).error, "ROLE_REQUIRED");
    assert.equal((await sessionSpawnTool.execute({ prompt: "做点事", projectKey: proj.key, botId: wk.botId, role: "worker" }, pmExec)).error, "SESSION_TITLE_REQUIRED");
    assert.equal((await sessionSpawnTool.execute({ prompt: "做点事", projectKey: proj.key, role: "worker", sessionTitle: "独立标题" }, pmExec)).error, "BOT_REQUIRED");
    assert.equal(activeMemberships(engine, proj.key).length, baselineMemberships);
    assert.equal(host.state.creates.length, 0);

    // superfish_session_spawn without projectKey remains a free standalone spawn (prompt only)
    const free = await sessionSpawnTool.execute({ prompt: "独立长任务" });
    assert.equal(free.ok, true);
    assert.equal(free.projectId, null);
    assert.equal(host.state.creates.length, 1);
    assert.equal(activeMemberships(engine, proj.key).length, baselineMemberships);

    // happy path via AI tools
    const assigned = await assignTool.execute({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T6 PM 会话" }, pmExec);
    assert.equal(assigned.ok, true);
    assert.equal(assigned.membership.role, "pm");
    assert.equal(assigned.membership.sessionTitle, "T6 PM 会话");
    // Assigning a new PM replaces the previous PM slot, so continue with the new PM's own session.
    const newPmSess = engine.getSessionByUid(assigned.membership.sessionUid).data;
    assert.ok(newPmSess && newPmSess.sessionId, "assigned PM membership must bind a live session");
    pmExec = { callId: "t6-pm-call-new", agent: { id: newPmSess.sessionId } };
    const spawned = await spawnTool.execute({ projectKey: proj.key, role: "leader", botId: ld.botId, streamId: stream.streamId, sessionTitle: "T6 负责人会话" }, pmExec);
    assert.equal(spawned.ok, true);
    assert.equal(spawned.membership.role, "leader");
    assert.equal(spawned.title, "T6 负责人会话");
    const stRes = await manageTool.execute({ projectKey: proj.key, action: "create_stream", name: "T6-新线", leaderBotId: wk.botId, leaderSessionTitle: "T6 新线负责人会话" }, pmExec);
    assert.equal(stRes.ok, true);
    assert.equal(stRes.stream.leaderBotId, wk.botId);
    assertNoRosterlessActiveSession(engine, proj.key);

    // project-bound session_spawn via tool only needs PM caller context (a real active PM session)
    const projSpawn = await sessionSpawnTool.execute({ prompt: "开工", projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T6 AI 执行会话" }, pmExec);
    assert.equal(projSpawn.ok, true);
    assert.equal(projSpawn.membership.role, "worker");
    assertNoRosterlessActiveSession(engine, proj.key);
  } finally {
    rt.dispose();
  }
});

// ── T7. Dispatch & ticket escalation never auto-spawn; legacy unbound roster preserved ──
await test("T7. Dispatch/escalation never silently spawn unbound targets; legacy unbound roster row stays visible and reports PM_NO_SESSION/NO_BOUND_SESSION", async () => {
  const rt = newRuntime("t7-no-auto-spawn");
  try {
    const { engine, dispatcher, host } = rt;
    const pm = engine.createBot({ name: "T7-PM" }, "owner").data;
    const wk = engine.createBot({ name: "T7-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T7-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T7-线", actorId: "owner" }).data;

    // Simulate legacy data: active PM/worker memberships with session_uid = NULL inserted directly at storage layer.
    const storage = engine.storage;
    storage.assignProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", assignedBy: "legacy" });
    storage.assignProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, assignedBy: "legacy" });
    const legacy = activeMemberships(engine, proj.key);
    assert.equal(legacy.length, 2);
    assert.ok(legacy.every((m) => m.sessionUid === null && m.hostSessionId === null), "legacy unbound rows stay intact");

    const room = engine.getProjectDetail(proj.key).data.steeringRoom;
    const posted = engine.postRoomMessage({
      roomId: room.roomId,
      sessionUid: null,
      botId: null,
      actor: "owner",
      kind: "broadcast",
      body: `@${wk.botName} 请处理这条旧岗位消息`,
      mentions: [`bot:${wk.botId}`],
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: false,
    });
    assert.equal(posted.ok, true);
    const dispatchRes = await dispatcher.dispatchSteeringMessage({
      roomId: room.roomId,
      messageId: posted.data.messageId,
      projectId: proj.projectId,
    });
    assert.equal(host.state.creates.length, 0, "dispatch must never auto-spawn an unbound role");
    assert.equal(dispatchRes.targets.length, 1);
    assert.equal(dispatchRes.targets[0].status, "skipped");
    assert.equal(dispatchRes.targets[0].code, "NO_BOUND_SESSION");
    assert.equal(dispatchRes.targets[0].autoSpawned, false);
    assert.equal(typeof dispatchRes.targets[0].reason, "string");
    assert.ok(dispatchRes.targets[0].reason.length > 0, "skipped dispatch must explain the missing session without copy coupling");
    assert.equal(host.state.prompts.length, 0);
    assert.equal(activeMemberships(engine, proj.key).length, 2, "unbound roster rows remain, not deleted/auto-spawned");

    // Ticket escalation to an unbound PM reports PM_NO_SESSION honestly
    const ticket = engine.createQuestionTicket({
      projectId: proj.projectId,
      streamId: stream.streamId,
      sourceSessionUid: null,
      sourceHostSessionId: "host-legacy-worker",
      sourceBotId: wk.botId,
      leaderBotId: null,
      leaderSessionUid: null,
      questions: [{ id: "q_t7", question: "旧岗位升级 PM 会怎样？" }],
      status: "escalated_to_pm",
    }).data;
    const notify = await dispatcher.notifyEscalatedTicket({ ticketId: ticket.ticketId, projectId: proj.projectId, target: "pm" });
    assert.equal(notify.ok, false);
    assert.equal(notify.code, "PM_NO_SESSION");
    assert.equal(notify.status, "skipped");
    assert.equal(host.state.creates.length, 0, "escalation must never synthesize a title and auto-spawn PM");
    assert.equal(host.state.prompts.length, 0);
  } finally {
    rt.dispose();
  }
});

// ── T8. HTTP routes gate/compensate + force key error codes; Bot rename HTTP ──
await test("T8. HTTP: POST /memberships & spawn & streams/leader & /projects & /governance enforce three factors, compensate and map status", async () => {
  const rt = newRuntime("t8-http");
  try {
    const { engine, host, handle } = rt;
    const pm = engine.createBot({ name: "T8-PM" }, "owner").data;
    const ld = engine.createBot({ name: "T8-Leader" }, "owner").data;
    const wk = engine.createBot({ name: "T8-Worker" }, "owner").data;
    const panel = handle.panelHandler;

    // POST /projects with defaultBotId but no session title → 400, no project
    const projectsBefore = engine.listProjects().data.length;
    const pBad = await callApi(panel, "POST", "/superfish/api/projects", { name: "T8-无会话名项目", type: "code", defaultBotId: pm.botId }, OWNER_PEER);
    assert.equal(pBad.statusCode, 400);
    assert.equal(pBad.json.error.code, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.listProjects().data.length, projectsBefore);

    // POST /projects with sessionTitle but no defaultBotId → BOT_REQUIRED
    const pBad2 = await callApi(panel, "POST", "/superfish/api/projects", { name: "T8-无PM项目", type: "code", sessionTitle: "PM 会话" }, OWNER_PEER);
    assert.equal(pBad2.statusCode, 400);
    assert.equal(pBad2.json.error.code, "BOT_REQUIRED");

    // POST /projects PM create failure → 502 and whole project rolled back
    host.state.failCreate = "T8 pm create blew up";
    const pFail = await callApi(panel, "POST", "/superfish/api/projects", { name: "T8-回滚项目", type: "code", defaultBotId: pm.botId, sessionTitle: "T8 回滚 PM 会话" }, OWNER_PEER);
    host.state.failCreate = null;
    assert.equal(pFail.statusCode, 502);
    assert.equal(pFail.json.error.code, "SESSION_CREATE_FAILED");
    assert.equal(engine.listProjects().data.some((p) => p.name === "T8-回滚项目"), false);

    // POST /projects success with PM session title
    const pOk = await callApi(panel, "POST", "/superfish/api/projects", { name: "T8-成功项目", type: "code", defaultBotId: pm.botId, sessionTitle: "T8 PM 主会话" }, OWNER_PEER);
    assert.equal(pOk.statusCode, 201);
    assert.equal(pOk.json.data.name, "T8-成功项目");
    const key = pOk.json.data.key;
    const base = `/superfish/api/projects/${key}`;
    assert.equal(engine.getProjectDetail(key).data.project.defaultBotId, pm.botId);
    assertNoRosterlessActiveSession(engine, key);

    // POST /projects/:key/streams with leader without title → 400, no stream; with title failure → rollback
    const stBad = await callApi(panel, "POST", `${base}/streams`, { name: "T8-无标题线", leaderBotId: ld.botId }, OWNER_PEER);
    assert.equal(stBad.statusCode, 400);
    assert.equal(stBad.json.error.code, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.getProjectDetail(key).data.streams.length, 0);
    host.state.failCreate = "T8 leader create blew up";
    const stFail = await callApi(panel, "POST", `${base}/streams`, { name: "T8-回滚线", leaderBotId: ld.botId, leaderSessionTitle: "T8 回滚线负责人" }, OWNER_PEER);
    host.state.failCreate = null;
    assert.equal(stFail.statusCode, 502);
    assert.equal(engine.getProjectDetail(key).data.streams.length, 0, "stream leader spawn failure must roll back the stream");

    const stOk = await callApi(panel, "POST", `${base}/streams`, { name: "T8-研发线", leaderBotId: ld.botId, leaderSessionTitle: "T8 研发线负责人" }, OWNER_PEER);
    assert.equal(stOk.statusCode, 201);
    assert.equal(stOk.json.data.leaderBotId, ld.botId);
    const sid = stOk.json.data.streamId;
    assertNoRosterlessActiveSession(engine, key);

    // PATCH stream leader: need title; with existing UID works; with spawn works
    const ldBad = await callApi(panel, "PATCH", `${base}/streams/${sid}/leader`, { leaderBotId: wk.botId }, OWNER_PEER);
    assert.equal(ldBad.statusCode, 400);
    assert.equal(ldBad.json.error.code, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.getProjectDetail(key).data.streams.find((s) => s.streamId === sid).leaderBotId, ld.botId);

    const wkExisting = engine.upsertSession({ host: "dsh", sessionId: "host-t8-wk-existing", botId: wk.botId, title: "T8 已有执行会话" }).data;
    const ldOk = await callApi(panel, "PATCH", `${base}/streams/${sid}/leader`, { leaderBotId: wk.botId, leaderSessionUid: wkExisting.sessionUid, sessionTitle: "T8 新负责人会话" }, OWNER_PEER);
    assert.equal(ldOk.statusCode, 200);
    assert.equal(ldOk.json.data.leaderBotId, wk.botId);
    assert.equal(engine.getSessionByUid(wkExisting.sessionUid).data.title, "T8 新负责人会话");
    assert.equal(engine.getSessionByUid(wkExisting.sessionUid).data.streamId, sid);
    assertNoRosterlessActiveSession(engine, key);

    // PATCH governance defaultBotId: title required → 400, then valid → PM replaced via spawn
    const pm2 = engine.createBot({ name: "T8-PM2" }, "owner").data;
    const govBad = await callApi(panel, "PATCH", `${base}/governance`, { defaultBotId: pm2.botId }, OWNER_PEER);
    assert.equal(govBad.statusCode, 400);
    assert.equal(govBad.json.error.code, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.getProjectDetail(key).data.project.defaultBotId, pm.botId);
    const govOk = await callApi(panel, "PATCH", `${base}/governance`, { defaultBotId: pm2.botId, sessionTitle: "T8 新 PM 会话" }, OWNER_PEER);
    assert.equal(govOk.statusCode, 200);
    assert.equal(engine.getProjectDetail(key).data.project.defaultBotId, pm2.botId);
    assertNoRosterlessActiveSession(engine, key);

    // POST /memberships validations + spawn + bind
    const memBad = await callApi(panel, "POST", `${base}/memberships`, { botId: wk.botId, role: "worker", streamId: sid }, OWNER_PEER);
    assert.equal(memBad.statusCode, 400);
    assert.equal(memBad.json.error.code, "SESSION_TITLE_REQUIRED");
    assert.equal(activeMemberships(engine, key).filter((m) => m.botId === wk.botId && m.role === "worker").length, 0);
    const memBadTitle = await callApi(panel, "POST", `${base}/memberships`, { botId: wk.botId, role: "worker", streamId: sid, sessionTitle: "bad\nline" }, OWNER_PEER);
    assert.equal(memBadTitle.statusCode, 400);
    assert.equal(memBadTitle.json.error.code, "INVALID_SESSION_TITLE");
    const memOk = await callApi(panel, "POST", `${base}/memberships`, { botId: wk.botId, role: "worker", streamId: sid, sessionTitle: "T8 执行成员会话" }, OWNER_PEER);
    assert.equal(memOk.statusCode, 201);
    assert.equal(memOk.json.data.spawn.ok, true);
    assert.equal(memOk.json.data.membership.sessionTitle, "T8 执行成员会话");
    const wkMemId = memOk.json.data.membershipId;
    assertNoRosterlessActiveSession(engine, key);

    // POST /memberships/:id/spawn requires sessionTitle
    const spawnBad = await callApi(panel, "POST", `${base}/memberships/${wkMemId}/spawn`, {}, OWNER_PEER);
    assert.equal(spawnBad.statusCode, 400);
    assert.equal(spawnBad.json.error.code, "SESSION_TITLE_REQUIRED");
    const spawnOk = await callApi(panel, "POST", `${base}/memberships/${wkMemId}/spawn`, { sessionTitle: "T8 执行成员会话 v2" }, OWNER_PEER);
    assert.equal(spawnOk.statusCode, 201);
    assert.equal(spawnOk.json.data.title, "T8 执行成员会话 v2");
    assert.equal(spawnOk.json.data.membership.sessionTitle, "T8 执行成员会话 v2");
    assertNoRosterlessActiveSession(engine, key);

    // sessionUid binding path with explicit sessionTitle
    const pmExisting = engine.upsertSession({ host: "dsh", sessionId: "host-t8-pm-existing", botId: pm2.botId, title: "旧 PM 标题" }).data;
    const pm2Id = pm2.botId;
    const bindRes = await callApi(panel, "POST", `${base}/memberships`, { botId: pm2Id, role: "pm", sessionUid: pmExisting.sessionUid, sessionTitle: "T8 绑定已有 PM 会话" }, OWNER_PEER);
    assert.equal(bindRes.statusCode, 201);
    assert.equal(bindRes.json.data.bind.hostRenamed, true);
    assert.equal(engine.getSessionByUid(pmExisting.sessionUid).data.title, "T8 绑定已有 PM 会话");
    assert.equal(engine.getSessionByUid(pmExisting.sessionUid).data.projectId, engine.getProjectDetail(key).data.project.projectId);
    assertNoRosterlessActiveSession(engine, key);
  } finally {
    rt.dispose();
  }
});

// ── T9. Bot rename (owner-only HTTP) + validation/conflict/audit/linkage/@提及/cache
await test("T9. Bot rename: owner-only PATCH /bots/:id, trim/control/80B, same-scope 409, bot.renamed + audit, no version bump, active-session title linkage & @提及", async () => {
  const rt = newRuntime("t9-rename");
  try {
    const { engine, dispatcher, host, handle } = rt;
    const panel = handle.panelHandler;
    const pm = engine.createBot({ name: "旧名小鱼" }, "owner").data;
    const other = engine.createBot({ name: "其他鱼" }, "owner").data;
    const proj = engine.createProject({ name: "T9-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T9-线", actorId: "owner" }).data;

    // PM session via provisioning with old name in title → must be auto-synced
    const pmRes = await engine.assignProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "旧名小鱼 · 项目统筹", sessionUid: engine.upsertSession({ host: "dsh", sessionId: "host-t9-pm", botId: pm.botId, title: "旧名小鱼 · 项目统筹" }).data.sessionUid, assignedBy: "owner" });
    assert.equal(pmRes.ok, true);
    const pmSessUid = pmRes.data.sessionUid;

    // Extra active + idle sessions for the same bot containing the old name; closed/other-bot/no-name untouched
    const idleSess = engine.upsertSession({ host: "dsh", sessionId: "host-t9-idle", botId: pm.botId, title: "旧名小鱼 的待命会话", status: "idle" }).data;
    const closedSess = engine.upsertSession({ host: "dsh", sessionId: "host-t9-closed", botId: pm.botId, title: "旧名小鱼 已结束", status: "closed" }).data;
    const noName = engine.upsertSession({ host: "dsh", sessionId: "host-t9-other", botId: pm.botId, title: "没有旧名的小鱼会话", status: "active" }).data;
    const otherBotSess = engine.upsertSession({ host: "dsh", sessionId: "host-t9-otherbot", botId: other.botId, title: "旧名小鱼 别的BOT会话", status: "active" }).data;

    // non-owner → 403
    const forbidden = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}`, { name: "越权改名" }, GUEST_PEER);
    assert.equal(forbidden.statusCode, 403);
    assert.equal(engine.getBotDetail(pm.botId).data.name, "旧名小鱼");

    // validation → 400
    const emptyName = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}`, { name: "   " }, OWNER_PEER);
    assert.equal(emptyName.statusCode, 400);
    assert.equal(emptyName.json.error.code, "BOT_NAME_REQUIRED");
    const ctrlName = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}`, { name: "a\nb" }, OWNER_PEER);
    assert.equal(ctrlName.statusCode, 400);
    assert.equal(ctrlName.json.error.code, "INVALID_BOT_NAME");
    const longName = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}`, { name: "字".repeat(27) }, OWNER_PEER);
    assert.equal(longName.statusCode, 400);
    assert.equal(longName.json.error.code, "INVALID_BOT_NAME");

    // same-scope duplicate → 409
    const dup = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}`, { name: "其他鱼" }, OWNER_PEER);
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json.error.code, "BOT_NAME_CONFLICT");
    assert.equal(engine.getBotDetail(pm.botId).data.name, "旧名小鱼");

    const beforeVersionEvents = sqlAll(engine, "SELECT seq FROM sf_events WHERE type = 'bot.version_updated'").length;
    const beforeVersion = engine.getBotDetail(pm.botId).data.activeVersion;
    const renamesBefore = host.state.renames.length;
    const roomMsg = engine.postRoomMessage({
      roomId: engine.getProjectDetail(proj.key).data.steeringRoom.roomId,
      sessionUid: pmSessUid,
      botId: pm.botId,
      actor: "旧名小鱼",
      kind: "status",
      body: "旧名小鱼 的历史消息正文",
      mentions: ["none"],
      deliveryStatus: "recorded",
      deliveryDetail: { senderOrigin: "bot" },
      dispatch: false,
    }).data;

    // owner rename with surrounding spaces → trimmed new name; all active/idle titles containing old name synced
    const renamed = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}`, { name: "  新名小鱼  " }, OWNER_PEER);
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json.data.name, "新名小鱼");
    assert.equal(renamed.json.data.previousName, "旧名小鱼");
    assert.equal(renamed.json.data.changed, true);
    assert.equal(renamed.json.data.activeVersion, beforeVersion, "rename must not change activeVersion");
    assert.equal(renamed.json.data.sessionsRenamed.length, 2, "active PM session + idle session with old name must be renamed");
    assert.ok(renamed.json.data.sessionsRenamed.every((r) => r.hostRenamed === true));
    assert.equal(renamed.json.data.sessionsFailed.length, 0);
    assert.ok(host.state.renames.slice(renamesBefore).some((r) => r.sessionId === "host-t9-pm" && r.title === "新名小鱼 · 项目统筹"));
    assert.ok(host.state.renames.slice(renamesBefore).some((r) => r.sessionId === "host-t9-idle" && r.title === "新名小鱼 的待命会话"));
    assert.equal(engine.getSessionByUid(pmSessUid).data.title, "新名小鱼 · 项目统筹");
    assert.equal(engine.getSessionByUid(idleSess.sessionUid).data.title, "新名小鱼 的待命会话");
    assert.equal(engine.getSessionByUid(closedSess.sessionUid).data.title, "旧名小鱼 已结束", "closed session titles must not be changed");
    assert.equal(engine.getSessionByUid(noName.sessionUid).data.title, "没有旧名的小鱼会话", "titles without the old name stay untouched");
    assert.equal(engine.getSessionByUid(otherBotSess.sessionUid).data.title, "旧名小鱼 别的BOT会话", "other BOTs' sessions stay untouched");
    assert.equal(sqlAll(engine, "SELECT seq FROM sf_events WHERE type = 'bot.version_updated'").length, beforeVersionEvents, "rename must not emit bot.version_updated");
    const evt = sqlAll(engine, "SELECT payload FROM sf_events WHERE type = 'bot.renamed' ORDER BY seq DESC LIMIT 1")[0];
    assert.ok(evt && String(evt.payload).includes("旧名小鱼") && String(evt.payload).includes("新名小鱼"));
    const audit = sqlAll(engine, "SELECT actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref, reason FROM sf_audit WHERE action = 'bot.rename' ORDER BY rowid DESC LIMIT 1")[0];
    assert.ok(audit, "bot.rename audit must exist");
    assert.equal(audit.actor_id, "owner");
    assert.ok(String(audit.recorded_by ?? "").length > 0);
    assert.ok(String(audit.reason ?? "").includes("旧名小鱼") && String(audit.reason ?? "").includes("新名小鱼"));

    // caches / JOIN reads reflect the new name immediately
    assert.equal(engine.getBotDetail(pm.botId).data.name, "新名小鱼");
    assert.ok(engine.listBots().data.some((b) => b.botId === pm.botId && b.name === "新名小鱼"));
    assert.ok(engine.listBotsBrief().data.some((b) => b.botId === pm.botId && b.name === "新名小鱼"));
    assert.equal(activeMemberships(engine, proj.key).find((m) => m.role === "pm").botName, "新名小鱼");
    assert.equal(engine.getSessionByUid(pmSessUid).data.botName, "新名小鱼");
    assert.equal(engine.getRoomMessage(roomMsg.messageId).data.botName, "新名小鱼", "room message botName JOIN must reflect new name");
    assert.equal(engine.getRoomMessage(roomMsg.messageId).data.body, "旧名小鱼 的历史消息正文", "historical message text must never be rewritten");
    assert.equal(engine.getProjectDetail(proj.key).data.streams.find((s) => s.streamId === stream.streamId).leaderBotName, null);

    // @提及 resolves by the NEW name and no longer by the old name
    const mems = activeMemberships(engine, proj.key);
    const parsedNew = parseSteeringMentions("@新名小鱼 请继续", mems, engine.getProjectDetail(proj.key).data.streams);
    assert.ok(parsedNew.includes(`bot:${pm.botId}`));
    const parsedOld = parseSteeringMentions("@旧名小鱼 请继续", mems, engine.getProjectDetail(proj.key).data.streams);
    assert.equal(parsedOld.includes(`bot:${pm.botId}`), false);
    const recipients = resolveSteeringRecipients({ senderKind: "human", body: "@新名小鱼 请继续", hopCount: 0, memberships: mems, streams: engine.getProjectDetail(proj.key).data.streams });
    assert.ok(recipients.targets.some((t) => t.botId === pm.botId));

    // partial failure: host rename throws for one session → still ok, hostRenamed:false reported truthfully, no rollback
    const partialIdle = engine.upsertSession({ host: "dsh", sessionId: "host-t9-partial", botId: pm.botId, title: "新名小鱼 待改二", status: "active" }).data;
    host.state.renameHostFailIds.add("host-t9-partial");
    const partial = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}`, { name: "新名二号" }, OWNER_PEER);
    host.state.renameHostFailIds.delete("host-t9-partial");
    assert.equal(partial.statusCode, 200);
    assert.equal(partial.json.data.name, "新名二号");
    const partialReceipt = partial.json.data.sessionsRenamed.find((r) => r.hostSessionId === "host-t9-partial");
    assert.ok(partialReceipt, "DB-renamed session with failed host rename must still be reported in sessionsRenamed");
    assert.equal(partialReceipt.hostRenamed, false, "host rename failure must be reported truthfully (hostRenamed:false)");
    assert.equal(engine.getSessionByUid(partialIdle.sessionUid).data.title, "新名二号 待改二");

    // hard failure of one session rename → sessionsFailed records it, bot rename still succeeds
    engine.upsertSession({ host: "dsh", sessionId: "host-t9-hardfail", botId: pm.botId, title: "新名二号 要失败", status: "active" });
    const realRename = dispatcher.renameSession.bind(dispatcher);
    dispatcher.renameSession = async () => ({ ok: false, code: "SIMULATED_RENAME_FAILED", message: "simulated" });
    let hardRes;
    try {
      hardRes = await dispatcher.renameBot(pm.botId, "新名三号", "owner");
    } finally {
      dispatcher.renameSession = realRename;
    }
    assert.equal(hardRes.ok, true);
    assert.equal(hardRes.bot.name, "新名三号");
    assert.ok(hardRes.sessionsFailed.length >= 1);
    assert.ok(hardRes.sessionsFailed.some((f) => f.hostSessionId === "host-t9-hardfail" && f.code === "SIMULATED_RENAME_FAILED"));
    assert.equal(engine.getBotDetail(pm.botId).data.name, "新名三号", "partial session failure must never roll back the BOT rename");

    // PATCH /bots/:id/version still works and does NOT change the name
    const ver = await callApi(panel, "PATCH", `/superfish/api/bots/${pm.botId}/version`, { whenText: "v-next when" }, OWNER_PEER);
    assert.equal(ver.statusCode, 200);
    assert.equal(ver.json.data.name, "新名三号");
    assert.equal(ver.json.data.activeVersion, beforeVersion + 1);
    // creating a duplicate of the same name remains 409 with original bot unchanged
    const otherRename = await callApi(panel, "PATCH", `/superfish/api/bots/${other.botId}`, { name: "新名三号" }, OWNER_PEER);
    assert.equal(otherRename.statusCode, 409);
  } finally {
    rt.dispose();
  }
});

// ── T10. PM session scope server guard + HTTP claim + static UI classification assertions ──
await test("T10. PM-bound session claim forbids streamId; ordinary/unbound session claim keeps old behavior; UI passes memberships & renders the project-PM group", async () => {
  const rt = newRuntime("t10-pm-scope");
  try {
    const { engine, dispatcher, handle } = rt;
    const pm = engine.createBot({ name: "T10-PM" }, "owner").data;
    const wk = engine.createBot({ name: "T10-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T10-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T10-线", actorId: "owner" }).data;

    const pmRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T10 PM 项目级会话" });
    assert.equal(pmRes.ok, true);
    const pmUid = pmRes.membership.sessionUid;
    assert.equal(pmRes.membership.streamId, null);
    assert.equal(engine.getSessionByUid(pmUid).data.streamId, null);

    // claim with a streamId → forbidden for PM-bound session; streamId stays null
    const badClaim = engine.claimSessionToProject(pmUid, proj.projectId, stream.streamId, "owner");
    assert.equal(badClaim.ok, false);
    assert.equal(badClaim.code, "PM_SESSION_STREAM_FORBIDDEN");
    assert.equal(engine.getSessionByUid(pmUid).data.streamId, null);
    // claim with null streamId (idempotent re-claim) remains allowed
    const okClaim = engine.claimSessionToProject(pmUid, proj.projectId, null, "owner");
    assert.equal(okClaim.ok, true);

    // HTTP claim for PM-bound session + streamId → 400 with PM_SESSION_STREAM_FORBIDDEN
    const httpBad = await callApi(handle.panelHandler, "POST", `/superfish/api/sessions/${pmUid}/claim`, { projectId: proj.projectId, streamId: stream.streamId }, OWNER_PEER);
    assert.equal(httpBad.statusCode, 400);
    assert.equal(httpBad.json.error.code, "PM_SESSION_STREAM_FORBIDDEN");

    // ordinary unbound session (same bot as PM, casual) still claims into a stream — existing API boundary kept
    const casual = engine.upsertSession({ host: "dsh", sessionId: "host-t10-casual", botId: pm.botId, title: "T10 普通游离会话" }).data;
    const casualClaim = engine.claimSessionToProject(casual.sessionUid, proj.projectId, stream.streamId, "owner");
    assert.equal(casualClaim.ok, true);
    assert.equal(engine.getSessionByUid(casual.sessionUid).data.streamId, stream.streamId);

    // pure classification on live project detail: PM session = project_pm, not unassigned; casual stream session = stream
    const detail = engine.getProjectDetail(proj.key).data;
    const mems = engine.listProjectMemberships(proj.key).data;
    const pmSessView = detail.sessions.find((s) => s.sessionUid === pmUid);
    assert.equal(classifySessionScope(pmSessView, mems, detail.streams), "project_pm");
    assert.equal(classifySessionScope(detail.sessions.find((s) => s.sessionUid === casual.sessionUid), mems, detail.streams), "stream");
    const groups = groupProjectSessions(detail.sessions, mems, detail.streams);
    assert.ok(groups.projectPm.some((s) => s.sessionUid === pmUid));
    assert.equal(groups.unassigned.some((s) => s.sessionUid === pmUid), false, "PM-bound session must never be in unassigned group");
  } finally {
    rt.dispose();
  }

  // static UI assertions (no React test harness in repo)
  const sessionLog = readSource("client/pages/projects/SessionLog.tsx");
  assert.ok(sessionLog.includes('groupProjectSessions'));
  assert.ok(sessionLog.includes('variant="pm"') && /variant="pm"[\s\S]{0,160}projectPm/.test(sessionLog));
  assert.ok(sessionLog.includes('readonly memberships?: readonly ProjectMembershipDto[]'));
  assert.equal(sessionLog.includes("data-pm"), false, "PM-derived group must not carry a special highlight hook");
  assert.equal(sessionLog.includes(">项目级</Badge>") || sessionLog.includes('tone="accent">项目级'), false, "PM group must not render an extra 项目级 badge");
  const projectsPage = readSource("client/pages/ProjectsPage.tsx");
  assert.ok(projectsPage.includes('<SessionLog') && projectsPage.includes('memberships={memberships}'));
  const drawer = readSource("client/pages/projects/ProjectManageDrawer.tsx");
  assert.ok(drawer.includes('classifySessionScope'));
  const pmBranchIdx = drawer.indexOf("isPmBound ?");
  const pmBranchEnd = drawer.indexOf(") : detail.streams.length > 0 && (", pmBranchIdx);
  assert.ok(pmBranchIdx > 0 && pmBranchEnd > pmBranchIdx);
  assert.equal(drawer.slice(pmBranchIdx, pmBranchEnd).includes("<SfSelect"), false, "PM-bound sessions must render read-only text without a workstream dropdown");
});

// ── T11. UI static assertions for roster columns / header entry / ProjectSwitcher / rename UI ──
await test("T11. UI static: roster fixed Grid columns (Bot→会话→角色), required 三要素 forms, header 会话归属 position, ProjectSwitcher, inline rename entries", () => {
  const roster = readSource("client/pages/projects/ProjectRosterBar.tsx");
  const rosterView = readSource("client/pages/projects/rosterView.ts");
  // column order & grid degradation
  const idxBot = roster.indexOf("sf-roster-bot");
  const idxSession = roster.indexOf("sf-roster-session");
  const idxRole = roster.indexOf("sf-roster-role");
  const idxActions = roster.indexOf("sf-roster-actions");
  assert.ok(idxBot > 0 && idxBot < idxSession && idxSession < idxRole && idxRole < idxActions, "DOM order must stay Bot → 会话名 → 角色 → 操作");
  assert.ok(roster.includes('grid-template-areas:"bot session role actions"'));
  assert.ok(roster.includes("@container (max-width:600px)"));
  assert.ok(roster.includes('"bot role" "session session" "actions actions"'));
  assert.ok(roster.includes("deriveRosterRowView"));
  assert.ok(rosterView.includes("export function deriveRosterRowView(") && roster.includes("deriveRosterRowView(m,"),
    "roster rows must render through the pure deriveRosterRowView model; labels may change with the copy policy");
  // assign form order Bot → 会话名 → 角色 & required markers
  const assignStart = roster.indexOf("sf-roster-assign");
  const assignEnd = roster.indexOf("sortedActive.length === 0");
  const assignBlock = roster.slice(assignStart, assignEnd);
  const aBot = assignBlock.indexOf('ariaLabel="指派 BOT 成员"');
  const aTitle = assignBlock.indexOf("value={sessionTitleDraft}");
  const aRole = assignBlock.indexOf("value={roleDraft}");
  assert.ok(aBot > 0 && aBot < aTitle && aTitle < aRole, "assign form control order must be BOT → 会话名 → 角色");
  assert.ok(assignBlock.includes("sessionTitle: title"));
  assert.ok(roster.includes('jsonRequestInit({ sessionTitle: title })'), "back-fill spawn must send an explicit sessionTitle");
  const spawnStart = roster.indexOf("const handleSpawn = async");
  const spawnEnd = roster.indexOf("const handleRemove = async", spawnStart);
  const spawnBlock = roster.slice(spawnStart, spawnEnd);
  assert.ok(
    spawnStart > 0 && spawnEnd > spawnStart
      && spawnBlock.includes("SESSION_TITLE_REQUIRED")
      && spawnBlock.includes("jsonRequestInit({ sessionTitle: title })")
      && spawnBlock.includes("/memberships/${encodeURIComponent(m.membershipId)}/spawn"),
    "per-row spawn must require a session title and call the single-membership spawn endpoint",
  );
  const rebindStart = roster.indexOf("const handleRebind = async");
  const rebindEnd = roster.indexOf("const handleRenameBot = async", rebindStart);
  const rebindBlock = roster.slice(rebindStart, rebindEnd);
  assert.ok(
    rebindStart > 0 && rebindEnd > rebindStart
      && rebindBlock.includes("SESSION_TITLE_REQUIRED")
      && rebindBlock.includes("sessionUid: rebindDraft")
      && rebindBlock.includes("sessionTitle: title"),
    "rebind must require a session title and send sessionUid + sessionTitle",
  );
  assert.ok(
    roster.includes("handleRenameBot")
      && roster.includes('jsonRequestInit({ name: clean }, "PATCH")')
      && roster.includes("/bots/${encodeURIComponent(m.botId)}"),
    "inline BOT rename must PATCH the selected bot endpoint",
  );

  // Header actions order: 目标文档 → 会话归属 → 花名册 → 项目设置; persistent on both views
  const page = readSource("client/pages/ProjectsPage.tsx");
  const actStart = page.indexOf("actions={<>");
  const actEnd = page.indexOf("</>} />", actStart);
  const actions = page.slice(actStart, actEnd);
  const iGoal = actions.indexOf("目标文档");
  const iSessions = actions.indexOf("会话归属");
  const iRoster = actions.indexOf("花名册 {");
  const iSettings = actions.indexOf("项目设置");
  assert.ok(iGoal > 0 && iGoal < iSessions && iSessions < iRoster && iRoster < iSettings, "header button order must be 目标文档 → 会话归属 → 花名册 → 项目设置");
  assert.ok(actions.includes("openDrawer(\"sessions\")"));
  assert.ok(actions.includes('<Glyph name="link" size={14}/>会话归属'), "会话归属 button must use the link glyph and plain「会话归属」text");
  assert.ok(actions.includes('className="sf-btn sf-btn-sm" type="button" onClick={()=>openDrawer("sessions")}'), "会话归属 button class must match 花名册 / 项目设置 (sf-btn sf-btn-sm, no ghost)");
  assert.equal(actions.includes("待领"), false, "会话归属 must not append an unassigned 待领 counter");
  assert.equal(page.includes('view === "streams" && <div className="sf-stream-actions">') && page.slice(page.indexOf('sf-stream-actions'), page.indexOf("</div>", page.indexOf('sf-stream-actions'))).includes("会话归属"), false, "会话归属 must not live in the streams tab row anymore");
  assert.ok(page.includes("projectOptions.length === 0 &&") && page.includes("新建项目"), "header 新建项目 only when there are no projects");
  assert.ok(page.includes("ProjectSwitcher") && page.includes("onCreate={() => openDrawer(\"create\")}"));
  assert.ok(page.includes("/sessions?unassigned=1"), "unassigned counter must be refreshed from the host");
  // Owner feedback 2026-12-17: left column order (Objective → Workstream / KeyResult tabs → attention → patrol) + bilingual headings.
  const uiLeftStart = page.indexOf('className="sf-proj-left"');
  const uiGoal = page.indexOf('<section className="sf-glass sf-goal">', uiLeftStart);
  const uiLog = page.indexOf('<section className="sf-glass sf-log">', uiLeftStart);
  const uiTabs = page.indexOf('<div className="sf-tabs" role="group" aria-label="项目跟进视图">', uiLog);
  const uiAttention = page.indexOf("{ownerAttentionTotal > 0 && (", uiLeftStart);
  const uiPatrol = page.indexOf("<PatrolFollowupsPanel", uiLeftStart);
  assert.ok(uiLeftStart > 0 && uiGoal > uiLeftStart && uiGoal < uiLog && uiLog < uiTabs && uiTabs < uiAttention && uiAttention < uiPatrol,
    "left column must run 项目目标 → 工作线/关键成果 tabs → 需要你处理 → PatrolFollowupsPanel");
  assert.ok(page.includes("项目目标 / Objective") && page.includes("工作线 / Workstream") && page.includes("关键成果 / KeyResult")
    && !page.includes("分支工作线") && !page.includes("整体进度"), "bilingual headings must replace the old 整体进度/分支工作线 labels");

  // ProjectSwitcher
  const sw = readSource("client/components/ProjectSwitcher.tsx");
  assert.ok(sw.includes("useFloatingPopover"));
  assert.ok(sw.includes("filterProjectOptions"));
  assert.ok(sw.includes("搜索项目"));
  assert.ok(sw.includes("没有匹配的项目"));
  assert.ok(sw.includes("＋ 新建项目"));
  assert.ok(sw.includes("onCreateRef.current()"));
  assert.ok(sw.includes("Escape") && sw.includes("ArrowDown") && sw.includes("ArrowUp") && sw.includes("Enter"));
  assert.ok(sw.includes("menuMaxHeight ?? 420"));
  assert.ok(sw.includes("overflow:auto") || sw.includes("sf-psw-list"));
  // hook contract: IME guarded keydown
  const hook = readSource("client/hooks/useFloatingPopover.ts");
  assert.ok(hook.includes("isImeComposing(e)"));
  assert.ok(hook.includes("computeFloatingCoords"));
  const geometry = readSource("client/utils/floatingGeometry.ts");
  assert.ok(geometry.includes("Math.min(maxHeight, Math.max(minHeight, available), available)"));

  // Identity / membership UI: short host-session codes, binding states, safe role default & rebind confirmation.
  const sessionLogSource = readSource("client/pages/projects/SessionLog.tsx");
  const drawerSource = readSource("client/pages/projects/ProjectManageDrawer.tsx");
  const runtimePanelSource = readSource("client/pages/projects/ProjectRuntimePanel.tsx");
  assert.ok(rosterView.includes("sessionShortId") && rosterView.includes("shortHostSessionId"),
    "deriveRosterRowView must expose sessionShortId (old fields kept)");
  assert.ok(rosterView.includes("普通会话 · 未绑定岗位") && rosterView.includes("已绑定其他岗位")
    && rosterView.includes("将替换当前") && rosterView.includes("旧会话将退役并归档")
    && rosterView.includes("岗位的运行位置保留在该席位") && rosterView.includes("新会话继承该运行位置"),
  "pure roster helpers must describe binding state, occupied-slot replacement and runtime inheritance");
  assert.ok(roster.includes("sessionOptionLabel") && roster.includes("sessionOptionHint")
    && roster.includes("deriveRebindCandidateView") && roster.includes("view.sessionShortId"),
  "roster option labels/session column must use short codes + binding state");
  const roleDefaultGuard = (text) => {
    assert.equal(text.includes('setRoleDraft("pm")'), false, "roleDraft must never default/reset to pm");
    assert.ok(text.includes('useState<ProjectMemberRole | "">("")') && text.includes('setRoleDraft("")')
      && text.includes("Boolean(roleDraft)") && text.includes("请选择岗位角色"),
    "roleDraft starts/resets empty and an unselected role disables confirm");
  };
  roleDefaultGuard(roster);
  assert.throws(
    () => roleDefaultGuard(roster + '\nsetRoleDraft("pm");'),
    "mutation: restoring the pm default must turn the guard red",
  );
  assert.ok(roster.includes("REBIND_IMPACT_NOTICE") && roster.includes("SfConfirmAction")
    && roster.includes("确认改绑并退役旧会话"),
  "rebind must show the retirement/runtime-location notice and a second confirmation");
  assert.equal(roster.includes("原空闲会话将自动解绑"), false, "old misleading rebind copy must be removed");
  assert.ok(sessionLogSource.includes("shortHostSessionId") && sessionLogSource.includes("普通会话 · 未绑定岗位")
    && sessionLogSource.includes("boundSessionUids"),
  "SessionLog rows must show #short code + the neutral 普通会话 · 未绑定岗位 badge");
  assert.ok(drawerSource.includes("shortHostSessionId") && drawerSource.includes("已绑定岗位：")
    && drawerSource.includes("未绑定岗位 · 仅归属") && drawerSource.includes("仅项目归属，不等于成员岗位")
    && drawerSource.includes("需到花名册绑定岗位"),
  "sessions tab must show short code/binding state and clarify claim != membership seat");
  assert.ok(runtimePanelSource.includes("shortHostSessionId")
    && runtimePanelSource.includes("运行位置仅决定该席位任务在本机或远端驻点执行")
    && runtimePanelSource.includes("不唤醒本地会话"),
  "runtime panel must show #short code + accurate one-shot legacy-station note");

  // Inline BOT rename UI (Bots page + roster) & cache invalidation
  const crew = readSource("client/pages/bots/CrewUI.tsx");
  assert.ok(crew.includes("SfInlineEdit") && crew.includes("onRename"));
  const botsPage = readSource("client/pages/BotsFunctionsPage.tsx");
  assert.ok(botsPage.includes("运行位置仅决定该席位任务在本机或远端驻点执行"),
    "Bots page runtime note must not imply a persistent remote avatar");
  assert.ok(botsPage.includes("handleRenameBot") && botsPage.includes('jsonRequestInit({ name: clean }, "PATCH")'));
  assert.ok(botsPage.includes("/bots/${encodeURIComponent(selectedBot.botId)}"));
  assert.ok(
    botsPage.includes("sessionsRenamed") && botsPage.includes("sessionsFailed") && botsPage.includes("hostRenamed"),
    "rename notice must summarize per-session rename outcomes from structured fields",
  );
  const cacheSrc = readSource("client/cache.ts");
  assert.ok(cacheSrc.includes('"/projects", "/sessions"'));
});

// ── T16. R-P1-1a: session_disposed must not erode a role-retirement tombstone ──
await test("T16. P1-1a: session_disposed keeps the role-retirement tombstone (no session_disposed overwrite, no sync/cwd resurrection); ordinary dispose still records session_disposed", async () => {
  const rt = newRuntime("t16-disposed-tombstone");
  try {
    const { engine, dispatcher, host, handle } = rt;
    const pm = engine.createBot({ name: "T16-PM" }, "owner").data;
    const wk = engine.createBot({ name: "T16-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T16-项目", type: "code", rootPath: rt.dir }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T16-线", actorId: "owner" }).data;
    const pmRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T16 PM 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(pmRes.ok, true);
    const wkRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T16 Worker 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wkRes.ok, true);
    const oldHostId = wkRes.hostSessionId;
    const oldUid = wkRes.sessionUid;

    // 1) Retire through an explicit rebind (membership_rebound); host archive succeeds.
    const replacement = engine.upsertSession({ host: "dsh", sessionId: "host-t16-replacement", botId: wk.botId, title: "T16 替身会话", cwd: rt.dir, skipAutoMatch: true }).data;
    const rebind = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T16 替身标题", sessionUid: replacement.sessionUid, actorId: "owner" });
    assert.equal(rebind.ok, true);
    let row = sessionRow(engine, oldHostId);
    assert.equal(row.status, "closed");
    assert.equal(row.close_reason, "membership_rebound");
    assert.equal(row.project_id, null);
    assert.equal(engine.getHostSessionRetirement(oldUid)?.status, "archived");

    // 2) Owner unarchives the host session; DSH stops/disposes it and emits session/disposed.
    host.workspaceRegistry.archivedSessionIds = host.workspaceRegistry.archivedSessionIds.filter((id) => id !== oldHostId);
    handle.sessionRuntime.onSessionDisposed({ sessionId: oldHostId });
    row = sessionRow(engine, oldHostId);
    assert.equal(row.status, "closed", "session_disposed must not reopen a retired tombstone");
    assert.equal(row.close_reason, "membership_rebound", "session_disposed must not erase the role-retirement close reason");
    assert.equal(row.project_id, null, "session_disposed must not cwd auto-adopt a retired tombstone");

    // 3) Host still lists the unarchived session as live → sync must still count it as retired and skip it.
    host.state.listItems = [
      { sessionId: oldHostId, cwd: rt.dir, running: true, projections: { values: { title: "T16 Worker 会话" } } },
      { sessionId: replacement.sessionId, cwd: rt.dir, running: true, projections: { values: { title: "T16 替身标题" } } },
    ];
    const syncDisposed = await syncExistingHostSessions(host.ctx, engine);
    assert.ok((syncDisposed.skippedRetired ?? 0) >= 1, "tombstone must still be skipped after session_disposed");
    row = sessionRow(engine, oldHostId);
    assert.equal(row.status, "closed");
    assert.equal(row.close_reason, "membership_rebound");
    assert.equal(row.project_id, null, "sync must not auto-attach the disposed retired session by cwd");
    assert.equal(engine.getProjectDetail(proj.key).data.sessions.some((s) => s.sessionId === oldHostId), false);
    assertNoRosterlessActiveSession(engine, proj.key);

    // 4) Same protection when archive failed (tombstone is the only guard): remove → archive fails → disposed → sync.
    const wk2 = engine.createBot({ name: "T16-Worker2" }, "owner").data;
    const wk2Res = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk2.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T16 Worker2 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wk2Res.ok, true);
    host.state.archiveFailIds.add(wk2Res.hostSessionId);
    const m2old = activeMemberships(engine, proj.key).find((m) => m.botId === wk2.botId && m.role === "worker");
    assert.ok(m2old);
    const rem2 = engine.removeProjectMembership(proj.key, m2old.membershipId, "owner");
    assert.equal(rem2.ok, true);
    await engine.flushHostRetirements();
    assert.equal(engine.getHostSessionRetirement(wk2Res.sessionUid)?.status, "failed");
    handle.sessionRuntime.onSessionDisposed({ sessionId: wk2Res.hostSessionId });
    assert.equal(sessionRow(engine, wk2Res.hostSessionId).close_reason, "membership_removed", "failed-archive tombstone reason must also survive disposed");
    host.state.listItems = [{ sessionId: wk2Res.hostSessionId, cwd: rt.dir, running: false, projections: { values: { title: "T16 Worker2 会话" } } }];
    const syncFailed = await syncExistingHostSessions(host.ctx, engine);
    assert.ok((syncFailed.skippedRetired ?? 0) >= 1, "failed-archive tombstone must still skip sync after disposed");
    assert.equal(sessionRow(engine, wk2Res.hostSessionId).status, "closed");
    assert.equal(sessionRow(engine, wk2Res.hostSessionId).project_id, null);
    host.state.archiveFailIds.delete(wk2Res.hostSessionId);

    // 5) Explicit rebind + sync still resurrects the disposed tombstone and clears its local close markers.
    // O-10: `oldUid` belongs to the original worker BOT `wk`; give it a matching fresh seat in a
    // second workstream instead of the old cross-BOT membership bind (now refused).
    const stream2 = engine.createStream({ projectKey: proj.key, name: "T16-线二", actorId: "owner" }).data;
    const m3 = engine.storage.assignProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream2.streamId, assignedBy: "owner" });
    assert.ok(m3, "synthetic active membership must exist for the explicit rebind");
    const bind3 = engine.bindMembershipSession(m3.membershipId, oldUid, "owner");
    assert.equal(bind3.ok, true);
    host.state.listItems = [{ sessionId: oldHostId, cwd: rt.dir, running: true, projections: { values: { title: "T16 Worker 会话" } } }];
    const syncRevived = await syncExistingHostSessions(host.ctx, engine);
    assert.equal(syncRevived.skippedRetired ?? 0, 0, "actively re-bound tombstone must resume sync");
    row = sessionRow(engine, oldHostId);
    assert.equal(row.status, "active");
    assert.equal(row.project_id, proj.projectId, "explicit rebind + sync restores project membership");
    assert.equal(row.close_reason, null, "revival clears the local tombstone close marker");
    assert.equal(row.closed_at, null, "revival clears the stale closed_at marker");
    assert.equal(engine.getHostSessionRetirement(oldUid), null, "revival clears the stale retirement outcome");
    assertNoRosterlessActiveSession(engine, proj.key);

    // 6) Ordinary non-tombstone sessions still record session_disposed on dispose.
    engine.upsertSession({ host: "dsh", sessionId: "host-t16-plain", botId: wk.botId, title: "T16 普通会话", cwd: rt.dir, status: "active", skipAutoMatch: true });
    handle.sessionRuntime.onSessionDisposed({ sessionId: "host-t16-plain" });
    const plain = sessionRow(engine, "host-t16-plain");
    assert.equal(plain.status, "closed");
    assert.equal(plain.close_reason, "session_disposed", "ordinary sessions keep the session_disposed close reason");
  } finally {
    rt.dispose();
  }
});

// ── T17. R-P1-1b: reuse after archive must archive again on the next retirement ──
await test("T17. P1-1b: explicit revival/rebind clears the archived outcome and a reused host session is archived again on re-retirement ({stopActivity:true}, both audits kept)", async () => {
  const rt = newRuntime("t17-retire-reuse");
  try {
    const { engine, dispatcher, host } = rt;
    const wk = engine.createBot({ name: "T17-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T17-项目", type: "code", rootPath: rt.dir }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T17-线", actorId: "owner" }).data;
    const wkRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T17 Worker 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wkRes.ok, true);
    const hostId = wkRes.hostSessionId;
    const uid = wkRes.sessionUid;
    const callsFor = () => host.state.archiveCalls.filter((c) => c.sessionId === hostId);
    assert.equal(callsFor().length, 0);

    // 1) First retirement archives successfully and records one allow audit.
    const m1 = activeMemberships(engine, proj.key).find((m) => m.botId === wk.botId && m.role === "worker");
    assert.ok(m1);
    const rem1 = engine.removeProjectMembership(proj.key, m1.membershipId, "owner");
    assert.equal(rem1.ok, true);
    await engine.flushHostRetirements();
    assert.equal(callsFor().length, 1, "first retirement must archive once");
    assert.deepEqual(callsFor()[0].options, { stopActivity: true });
    assert.equal(callsFor()[0].insideWithoutInitiator, true);
    assert.equal(engine.getHostSessionRetirement(uid)?.status, "archived");
    assert.ok(host.workspaceRegistry.archivedSessionIds.includes(hostId));

    // 2) Simulate DSH unarchive + explicit rebind (active membership) + normal host sync back to active.
    host.workspaceRegistry.archivedSessionIds = host.workspaceRegistry.archivedSessionIds.filter((id) => id !== hostId);
    // O-10: `uid` belongs to `wk`; after its first membership was removed, re-open a fresh
    // active seat for that same BOT (the previous seat is inactive, so the slot is free).
    const m2 = engine.storage.assignProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, assignedBy: "owner" });
    assert.ok(m2, "new active membership must exist for the explicit rebind");
    const bind = engine.bindMembershipSession(m2.membershipId, uid, "owner");
    assert.equal(bind.ok, true);
    assert.equal(engine.getHostSessionRetirement(uid), null, "explicit rebind must clear the stale archived outcome");
    assert.equal(sessionRow(engine, hostId).status, "closed", "bind alone leaves the local tombstone until host sync observes it");
    host.state.listItems = [{ sessionId: hostId, cwd: rt.dir, running: true, projections: { values: { title: "T17 Worker 会话" } } }];
    const sync = await syncExistingHostSessions(host.ctx, engine);
    assert.equal(sync.skippedRetired ?? 0, 0);
    let row = sessionRow(engine, hostId);
    assert.equal(row.status, "active", "host sync restores the re-bound session to active");
    assert.equal(row.project_id, proj.projectId);
    assert.equal(row.close_reason, null, "revived session drops the old tombstone close reason");
    assert.equal(row.closed_at, null, "revived session drops the old closed_at");
    assert.equal(engine.getHostSessionRetirement(uid), null, "revived active session still holds no retirement outcome");

    // 3) Re-retire the reused host session → archiveSession must be invoked again with stopActivity.
    const rem2 = engine.removeProjectMembership(proj.key, m2.membershipId, "owner");
    assert.equal(rem2.ok, true);
    assert.equal(callsFor().length, 2, "second retirement after reuse must call archiveSession again");
    assert.deepEqual(callsFor()[1].options, { stopActivity: true });
    assert.equal(callsFor()[1].insideWithoutInitiator, true);
    await engine.flushHostRetirements();
    row = sessionRow(engine, hostId);
    assert.equal(row.status, "closed");
    assert.equal(row.close_reason, "membership_removed");
    assert.equal(row.project_id, null);
    assert.equal(row.stream_id, null);
    assert.equal(engine.getHostSessionRetirement(uid)?.status, "archived");
    assert.ok(host.workspaceRegistry.archivedSessionIds.includes(hostId), "second retirement must re-archive the host session");
    const auditAllows = sqlAll(engine, "SELECT reason FROM sf_audit WHERE action = 'project.role_session.host_archive' AND target_id = ? AND decision = 'allow'", uid);
    assert.ok(auditAllows.length >= 2, "both archive runs must remain in the audit trail");
    assert.ok(auditAllows.every((a) => String(a.reason).includes("status=archived")));

    // 4) A stale `ok` outcome alone (no revival in between) must never short-circuit an explicit re-retirement.
    const beforeStale = callsFor().length;
    assert.equal(engine.retireRoleSessionIfUnbound(uid, "role_session_retired"), true);
    await engine.flushHostRetirements();
    assert.equal(callsFor().length, beforeStale + 1, "explicit re-retirement must re-invoke idempotent archiveSession despite a prior ok outcome");
    assert.deepEqual(callsFor()[callsFor().length - 1].options, { stopActivity: true });
    assert.equal(sessionRow(engine, hostId).close_reason, "role_session_retired");
    assert.equal(engine.getHostSessionRetirement(uid)?.status, "archived");

    // 5) Explicit reactivation (non-closed status) clears outcome + local tombstone markers; retiring again re-archives.
    const react = engine.upsertSession({ host: "dsh", sessionId: hostId, status: "idle", skipAutoMatch: true });
    assert.equal(react.ok, true);
    assert.equal(react.data.status, "idle");
    row = sessionRow(engine, hostId);
    assert.equal(row.close_reason, null, "explicit reactivation clears the tombstone close reason");
    assert.equal(row.closed_at, null, "explicit reactivation clears closed_at");
    assert.equal(engine.getHostSessionRetirement(uid), null, "explicit reactivation clears the stale retirement outcome");
    assert.equal(engine.retireRoleSessionIfUnbound(uid, "role_session_retired"), true);
    await engine.flushHostRetirements();
    assert.equal(callsFor().length, beforeStale + 2, "retirement after explicit reactivation must archive again");
    assert.equal(sessionRow(engine, hostId).status, "closed");
    assert.equal(engine.getHostSessionRetirement(uid)?.status, "archived");
  } finally {
    rt.dispose();
  }
});

// ── Summary ─────────────────────────────────────────────────────────────────
// ── T12. Legacy unbound roster row: kept visible, explicit one-by-one back-fill requires session name ──
await test("T12. Legacy unbound rows survive, are marked as unbound, and only back-fill one-by-one with an explicit required session title (no batch spawn)", async () => {
  const rt = newRuntime("t12-legacy-backfill");
  try {
    const { engine, host, handle } = rt;
    const panel = handle.panelHandler;
    const pm = engine.createBot({ name: "T12-旧PM" }, "owner").data;
    const wk = engine.createBot({ name: "T12-旧执行" }, "owner").data;
    const proj = engine.createProject({ name: "T12-项目", type: "code" }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T12-线", actorId: "owner" }).data;
    // Simulate pre-v3.1 legacy rows directly (active memberships with session_uid NULL).
    engine.storage.assignProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", assignedBy: "legacy" });
    engine.storage.assignProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, assignedBy: "legacy" });

    const base = `/superfish/api/projects/${proj.key}`;
    const roster = await callApi(panel, "GET", `${base}/roster`, undefined, OWNER_PEER);
    assert.equal(roster.statusCode, 200);
    const legacyRows = roster.json.data.memberships;
    assert.equal(legacyRows.length, 2, "legacy unbound roster rows must remain visible");
    assert.ok(legacyRows.every((m) => m.hostSessionId === null && m.sessionUid === null));
    assert.ok(legacyRows.every((m) => m.sessionTitle === null));
    assert.equal(groupProjectSessions(engine.getProjectDetail(proj.key).data.sessions, legacyRows, [stream]).projectPm.length, 0, "unbound legacy rows must not invent sessions");

    const pmRow = legacyRows.find((m) => m.role === "pm");
    const wkRow = legacyRows.find((m) => m.role === "worker");
    // missing title → 400 and no host side effect
    const noTitle = await callApi(panel, "POST", `${base}/memberships/${wkRow.membershipId}/spawn`, {}, OWNER_PEER);
    assert.equal(noTitle.statusCode, 400);
    assert.equal(noTitle.json.error.code, "SESSION_TITLE_REQUIRED");
    const tooLong = await callApi(panel, "POST", `${base}/memberships/${wkRow.membershipId}/spawn`, { sessionTitle: "测".repeat(27) }, OWNER_PEER);
    assert.equal(tooLong.statusCode, 400);
    assert.equal(tooLong.json.error.code, "INVALID_SESSION_TITLE");
    assert.equal(host.state.creates.length, 0);
    assert.equal(activeMemberships(engine, proj.key).find((m) => m.membershipId === wkRow.membershipId).sessionUid, null);

    // explicit one-by-one back-fill with a session name
    const wkBackfill = await callApi(panel, "POST", `${base}/memberships/${wkRow.membershipId}/spawn`, { sessionTitle: "旧行补拉 · 执行会话" }, OWNER_PEER);
    assert.equal(wkBackfill.statusCode, 201);
    assert.equal(wkBackfill.json.data.title, "旧行补拉 · 执行会话");
    assert.equal(host.state.creates.length, 1, "only the explicitly back-filled membership may spawn");
    const pmAfterWk = activeMemberships(engine, proj.key).find((m) => m.membershipId === pmRow.membershipId);
    assert.equal(pmAfterWk.hostSessionId, null, "other legacy rows are NOT auto-spawned in batch");
    const wkAfter = activeMemberships(engine, proj.key).find((m) => m.membershipId === wkRow.membershipId);
    assert.equal(wkAfter.sessionTitle, "旧行补拉 · 执行会话");
    assert.ok(wkAfter.hostSessionId);
    assert.equal(activeMemberships(engine, proj.key).length, 2, "back-fill updates the same roster row, never duplicates");

    // PM legacy row back-fill with explicit name
    const pmBackfill = await callApi(panel, "POST", `${base}/memberships/${pmRow.membershipId}/spawn`, { sessionTitle: "旧行补拉 · PM 会话" }, OWNER_PEER);
    assert.equal(pmBackfill.statusCode, 201);
    assert.equal(host.state.creates.length, 2);
    assertNoRosterlessActiveSession(engine, proj.key);
    const finalRoster = await callApi(panel, "GET", `${base}/roster`, undefined, OWNER_PEER);
    assert.ok(finalRoster.json.data.memberships.every((m) => m.hostSessionId && m.sessionTitle));
  } finally {
    rt.dispose();
  }
});

// ── T13. P1-1: host archive on compensation / rebind paths ───────────────────
await test("T13. P1-1: role retirement archives the DSH host session (commit failure, bind failure, rebind via dispatcher & engine) and keeps the local tombstone", async () => {
  const rt = newRuntime("t13-host-retire");
  try {
    const { engine, dispatcher, host } = rt;
    const pm = engine.createBot({ name: "T13-PM" }, "owner").data;
    const wk = engine.createBot({ name: "T13-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T13-项目", type: "code", rootPath: rt.dir }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T13-线", actorId: "owner" }).data;
    const pmRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T13 PM 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(pmRes.ok, true);
    assert.equal(host.state.archiveCalls.length, 0, "successful provisioning must not archive any host session");

    // 1) Provision commit failure AFTER spawn → role_provision_failed, archive awaited before return.
    const origProvision = engine.provisionProjectRole;
    engine.provisionProjectRole = () => ({ ok: false, code: "ROLE_ASSIGN_FAILED", message: "simulated commit failure", effects: [] });
    let failed;
    try {
      failed = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T13 提交失败会话", cwd: rt.dir, actorId: "owner" });
    } finally {
      engine.provisionProjectRole = origProvision;
    }
    assert.equal(failed.ok, false);
    const failRow = sqlAll(engine, "SELECT session_uid, session_id, status, close_reason, project_id, stream_id FROM sf_sessions WHERE title = ?", "T13 提交失败会话")[0];
    assert.ok(failRow, "failed provisioning must keep a tombstone row");
    assert.equal(failRow.status, "closed");
    assert.equal(failRow.close_reason, "role_provision_failed");
    assert.equal(failRow.project_id, null);
    assert.equal(failRow.stream_id, null);
    const failCall = host.state.archiveCalls.find((c) => c.sessionId === failRow.session_id);
    assert.ok(failCall, "archiveSession must be called for role_provision_failed");
    assert.deepEqual(failCall.options, { stopActivity: true });
    assert.equal(failCall.insideWithoutInitiator, true, "host archive must run inside agents.withoutInitiator");
    assert.ok(host.workspaceRegistry.archivedSessionIds.includes(failRow.session_id), "fake registry must hold the archived id");
    const failOutcome = engine.getHostSessionRetirement(failRow.session_uid);
    assert.equal(failOutcome?.status, "archived", "dispatcher must await host archive completion before returning");
    assert.equal(failOutcome?.ok, true);
    assert.ok(sqlAll(engine, "SELECT 1 FROM sf_audit WHERE action = 'project.role_session.host_archive' AND target_id = ? AND decision = 'allow'", failRow.session_uid).length >= 1);
    assert.ok(sqlAll(engine, "SELECT payload FROM sf_events WHERE type = 'project.role_session_retired'").some((e) => String(e.payload).includes(failRow.session_uid) && String(e.payload).includes("role_provision_failed")));

    // 2) Bind failure compensation on an existing membership → bind_membership_failed.
    const wkOk = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T13 Worker 原会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wkOk.ok, true);
    const origBind = engine.bindMembershipSession;
    engine.bindMembershipSession = () => ({ ok: false, code: "MEMBERSHIP_BIND_FAILED", message: "simulated bind failure", effects: [] });
    let bindFail;
    try {
      bindFail = await dispatcher.spawnRoleSession({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, membershipId: wkOk.membershipId, title: "T13 绑定失败新会话", cwd: rt.dir, actorId: "owner" });
    } finally {
      engine.bindMembershipSession = origBind;
    }
    assert.equal(bindFail.ok, false);
    const bindRow = sqlAll(engine, "SELECT session_uid, session_id, status, close_reason, project_id FROM sf_sessions WHERE title = ?", "T13 绑定失败新会话")[0];
    assert.ok(bindRow, "bind failure must leave its tombstone row");
    assert.equal(bindRow.status, "closed");
    assert.equal(bindRow.close_reason, "bind_membership_failed");
    const bindCall = host.state.archiveCalls.find((c) => c.sessionId === bindRow.session_id);
    assert.ok(bindCall, "archiveSession must be called for bind_membership_failed");
    assert.deepEqual(bindCall.options, { stopActivity: true });
    assert.ok(host.workspaceRegistry.archivedSessionIds.includes(bindRow.session_id));
    assert.equal(engine.getHostSessionRetirement(bindRow.session_uid)?.status, "archived");
    assert.equal(activeMemberships(engine, proj.key).find((m) => m.membershipId === wkOk.membershipId).sessionUid, wkOk.sessionUid, "old membership binding stays intact after failed rebind");
    assertNoRosterlessActiveSession(engine, proj.key);

    // 3) Rebind through dispatcher.provisionProjectRole to an existing session → old session membership_rebound archived.
    const newSess = engine.upsertSession({ host: "dsh", sessionId: "host-t13-existing", botId: wk.botId, title: "T13 改绑前标题", cwd: rt.dir, skipAutoMatch: true }).data;
    const rebind = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T13 改绑后标题", sessionUid: newSess.sessionUid, actorId: "owner" });
    assert.equal(rebind.ok, true);
    const oldRow = sessionRow(engine, wkOk.hostSessionId);
    assert.equal(oldRow.status, "closed");
    assert.equal(oldRow.close_reason, "membership_rebound");
    assert.equal(oldRow.project_id, null);
    assert.ok(host.state.archiveCalls.some((c) => c.sessionId === wkOk.hostSessionId && c.options?.stopActivity === true), "replaced old session must be archived");
    assert.ok(host.workspaceRegistry.archivedSessionIds.includes(wkOk.hostSessionId));
    assert.equal(engine.getHostSessionRetirement(wkOk.sessionUid)?.status, "archived", "dispatcher awaits internal prevSessionUid retirement");
    assert.equal(engine.getSessionByUid(newSess.sessionUid).data.status, "active");
    assertNoRosterlessActiveSession(engine, proj.key);

    // 4) engine.provisionProjectRole direct rebind also fires the hook synchronously; flush awaits it.
    const directNew = engine.upsertSession({ host: "dsh", sessionId: "host-t13-engine-existing", botId: wk.botId, title: "T13 引擎直改绑", cwd: rt.dir, skipAutoMatch: true }).data;
    const direct = engine.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T13 引擎直改绑标题", sessionUid: directNew.sessionUid, assignedBy: "owner" });
    assert.equal(direct.ok, true);
    assert.ok(host.state.archiveCalls.some((c) => c.sessionId === newSess.sessionId), "hook must be initiated before the synchronous engine call returns");
    const flushed = await engine.flushHostRetirements();
    assert.ok(flushed.some((o) => o.sessionUid === newSess.sessionUid && o.status === "archived"));
    assert.equal(sessionRow(engine, newSess.sessionId).close_reason, "membership_rebound");
    assert.equal(engine.getHostSessionRetirement(newSess.sessionUid)?.status, "archived");
    assertNoRosterlessActiveSession(engine, proj.key);
  } finally {
    rt.dispose();
  }
});

// ── T14. P1-1: tombstone guard against sync/SessionRuntime/cwd auto-match ────
await test("T14. P1-1: live host / host events / cwd upsert never resurrect a retired role tombstone; explicit reactivation and active-membership rebind resume sync", async () => {
  const rt = newRuntime("t14-tombstone-sync");
  try {
    const { engine, dispatcher, host, handle } = rt;
    const pm = engine.createBot({ name: "T14-PM" }, "owner").data;
    const wk = engine.createBot({ name: "T14-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T14-项目", type: "code", rootPath: rt.dir }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T14-线", actorId: "owner" }).data;
    const pmRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T14 PM 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(pmRes.ok, true);
    const wkOk = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T14 Worker 原会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wkOk.ok, true);
    const oldHostId = wkOk.hostSessionId;
    const oldUid = wkOk.sessionUid;

    // Host archive fails during rebind: compensation must still succeed locally, failure is observable.
    host.state.archiveFailIds.add(oldHostId);
    const replacement = engine.upsertSession({ host: "dsh", sessionId: "host-t14-replacement", botId: wk.botId, title: "T14 替身会话", cwd: rt.dir, skipAutoMatch: true }).data;
    const rebind = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T14 替身标题", sessionUid: replacement.sessionUid, actorId: "owner" });
    assert.equal(rebind.ok, true, "a host archiveSession rejection must not fail the rebind compensation");
    const failOutcome = engine.getHostSessionRetirement(oldUid);
    assert.equal(failOutcome?.status, "failed", "dispatcher awaited the failed host archive attempt");
    assert.equal(failOutcome?.ok, false);
    assert.ok(String(failOutcome?.error ?? "").includes("simulated host archive failure"));
    assert.ok(sqlAll(engine, "SELECT 1 FROM sf_audit WHERE action = 'project.role_session.host_archive' AND target_id = ? AND decision = 'deny'", oldUid).length >= 1, "archive failure must be audited");
    let oldRow = sessionRow(engine, oldHostId);
    assert.equal(oldRow.status, "closed");
    assert.equal(oldRow.close_reason, "membership_rebound");
    assert.equal(oldRow.project_id, null);
    assert.equal(oldRow.host_archived, 0, "must not falsely mirror host_archived=1 when archive failed");
    assert.equal(host.workspaceRegistry.archivedSessionIds.includes(oldHostId), false);

    // 1) Host still reports the retired session as live/running → sync must NOT revive or auto-adopt it.
    host.state.listItems = [
      { sessionId: oldHostId, cwd: rt.dir, running: true, projections: { values: { title: "T14 Worker 原会话" } } },
      { sessionId: replacement.sessionId, cwd: rt.dir, running: true, projections: { values: { title: "T14 替身标题" } } },
    ];
    const sync1 = await syncExistingHostSessions(host.ctx, engine);
    assert.ok((sync1.skippedRetired ?? 0) >= 1, "retired tombstone must be counted in skippedRetired");
    oldRow = sessionRow(engine, oldHostId);
    assert.equal(oldRow.status, "closed", "live host session must not revive the local tombstone");
    assert.equal(oldRow.project_id, null, "sync must not auto-attach the retired session back to its project by cwd");
    assert.equal(oldRow.host_archived, 0);
    assert.equal(engine.getSessionByHostId("dsh", oldHostId).data.status, "closed");
    assert.equal(engine.getProjectDetail(proj.key).data.sessions.some((s) => s.sessionId === oldHostId), false, "retired session must stay out of the project's sessions");
    assertNoRosterlessActiveSession(engine, proj.key);

    // 2) Implicit host lifecycle events (SessionRuntime turn/start) must not revive it either.
    handle.sessionRuntime.onSessionEvent({ sessionId: oldHostId, cwd: rt.dir }, { type: "turn/start", data: {} });
    handle.sessionRuntime.flushNow();
    oldRow = sessionRow(engine, oldHostId);
    assert.equal(oldRow.status, "closed", "SessionRuntime turn/start must not resurrect a retired role session");
    assert.equal(oldRow.project_id, null, "SessionRuntime event must not auto-attach by cwd");

    // 3) Direct upsertSession carrying cwd but no explicit projectId must not auto-match either.
    const direct = engine.upsertSession({ host: "dsh", sessionId: oldHostId, cwd: rt.dir, title: "T14 Worker 原会话", status: "closed" });
    assert.equal(direct.ok, true);
    assert.equal(direct.data.projectId, null, "cwd auto-match must be blocked for retired closed sessions");
    assert.equal(sessionRow(engine, oldHostId).status, "closed");

    // 4) Explicit reactivation (status no longer closed) lifts protection → normal sync resumes.
    const react = engine.upsertSession({ host: "dsh", sessionId: oldHostId, status: "idle", skipAutoMatch: true });
    assert.equal(react.ok, true);
    assert.equal(react.data.status, "idle");
    assert.equal(react.data.projectId, null, "reactivation alone does not auto-attach by cwd");
    host.state.listItems = [{ sessionId: oldHostId, running: false, projections: { values: { title: "T14 Worker 原会话" } } }];
    const sync2 = await syncExistingHostSessions(host.ctx, engine);
    assert.equal(sync2.skippedRetired ?? 0, 0, "explicitly reactivated session is no longer skipped as retired");
    assert.equal(sessionRow(engine, oldHostId).status, "idle", "normal host sync must update an explicitly reactivated session again");

    // 5) Retire again (now archive succeeds), then explicitly re-bind to an active membership:
    //    sync lifts the tombstone and the session returns as an active, membership-bound project session.
    host.state.archiveFailIds.delete(oldHostId);
    assert.equal(engine.retireRoleSessionIfUnbound(oldUid, "role_session_retired"), true);
    await engine.flushHostRetirements();
    assert.equal(sessionRow(engine, oldHostId).status, "closed");
    assert.equal(sessionRow(engine, oldHostId).close_reason, "role_session_retired");
    assert.equal(engine.getHostSessionRetirement(oldUid)?.status, "archived");
    // O-10: a seat only binds a session of its own BOT. `oldUid` belongs to `wk`, while
    // `replacement` keeps `wk`'s first worker seat; a second workstream gives that same BOT a
    // matching fresh active seat (no cross-BOT membership bind).
    const stream2 = engine.createStream({ projectKey: proj.key, name: "T14-线二", actorId: "owner" }).data;
    const m2 = engine.storage.assignProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream2.streamId, assignedBy: "owner" });
    assert.ok(m2, "synthetic unbound active membership must exist before explicit rebind");
    const bind2 = engine.bindMembershipSession(m2.membershipId, oldUid, "owner");
    assert.equal(bind2.ok, true);
    assert.equal(sessionRow(engine, oldHostId).status, "closed", "explicit membership bind alone does not flip closed until sync");
    // The successful host archive above hid the session in DSH; simulate the host-side unarchive that
    // accompanies an explicit reuse so the visible session can be synced again.
    host.workspaceRegistry.archivedSessionIds = host.workspaceRegistry.archivedSessionIds.filter((id) => id !== oldHostId);
    host.state.listItems = [
      { sessionId: oldHostId, cwd: rt.dir, running: true, projections: { values: { title: "T14 Worker 原会话" } } },
      { sessionId: replacement.sessionId, cwd: rt.dir, running: true, projections: { values: { title: "T14 替身标题" } } },
    ];
    const sync3 = await syncExistingHostSessions(host.ctx, engine);
    assert.equal(sync3.skippedRetired ?? 0, 0, "actively re-bound session must not be skipped as retired");
    oldRow = sessionRow(engine, oldHostId);
    assert.equal(oldRow.status, "active", "normal sync resumes after explicit re-bind to an active membership");
    assert.equal(oldRow.project_id, proj.projectId, "actively re-bound session may resume normal project sync");
    assertNoRosterlessActiveSession(engine, proj.key);
  } finally {
    rt.dispose();
  }
});

// ── T15. P1-1: remaining retirement paths + failure tolerance + reason coverage ──
await test("T15. P1-1: leader replace/clear, PM clear, membership removal archive host sessions; unknown/already-archived tolerated; throw stays closed; every retire reason is a tombstone reason", async () => {
  const rt = newRuntime("t15-retire-paths");
  try {
    const { engine, dispatcher, host } = rt;
    const pm = engine.createBot({ name: "T15-PM" }, "owner").data;
    const ld = engine.createBot({ name: "T15-Leader" }, "owner").data;
    const wk = engine.createBot({ name: "T15-Worker" }, "owner").data;
    const proj = engine.createProject({ name: "T15-项目", type: "code", rootPath: rt.dir }, "owner").data;
    const stream = engine.createStream({ projectKey: proj.key, name: "T15-线", actorId: "owner" }).data;
    const pmRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T15 PM 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(pmRes.ok, true);
    const ldRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: ld.botId, role: "leader", streamId: stream.streamId, sessionTitle: "T15 Leader 原会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(ldRes.ok, true);
    const wkRes = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T15 Worker 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wkRes.ok, true);

    // a) Stream leader replaced by an explicit existing-session bind (stream_leader_replaced).
    const ldExisting = engine.upsertSession({ host: "dsh", sessionId: "host-t15-leader-existing", botId: ld.botId, title: "T15 Leader 已有会话", cwd: rt.dir, skipAutoMatch: true }).data;
    const replaced = await dispatcher.provisionStreamLeader({ projectKey: proj.key, streamId: stream.streamId, leaderBotId: ld.botId, sessionTitle: "T15 Leader 已有标题", sessionUid: ldExisting.sessionUid, actorId: "owner" });
    assert.equal(replaced.ok, true);
    assert.equal(sessionRow(engine, ldRes.hostSessionId).close_reason, "stream_leader_replaced");
    assert.ok(host.state.archiveCalls.some((c) => c.sessionId === ldRes.hostSessionId && c.options?.stopActivity === true));
    assert.equal(engine.getHostSessionRetirement(ldRes.sessionUid)?.status, "archived", "dispatcher awaits engine-internal updateStreamLeader retirement");

    // b) Stream leader cleared (stream_leader_cleared).
    const cleared = await dispatcher.provisionStreamLeader({ projectKey: proj.key, streamId: stream.streamId, leaderBotId: null, actorId: "owner" });
    assert.equal(cleared.ok, true);
    assert.equal(sessionRow(engine, ldExisting.sessionId).close_reason, "stream_leader_cleared");
    assert.equal(engine.getHostSessionRetirement(ldExisting.sessionUid)?.status, "archived");

    // c) Worker membership removed through engine (membership_removed).
    const wkMember = activeMemberships(engine, proj.key).find((m) => m.botId === wk.botId && m.role === "worker");
    assert.ok(wkMember);
    const removed = engine.removeProjectMembership(proj.key, wkMember.membershipId, "owner");
    assert.equal(removed.ok, true);
    assert.equal(sessionRow(engine, wkRes.hostSessionId).close_reason, "membership_removed");
    await engine.flushHostRetirements();
    assert.equal(engine.getHostSessionRetirement(wkRes.sessionUid)?.status, "archived");

    // d) PM cleared through setProjectGovernance (project_pm_cleared).
    const clearedPm = engine.setProjectGovernance(proj.key, { defaultBotId: null }, "owner");
    assert.equal(clearedPm.ok, true);
    await engine.flushHostRetirements();
    assert.equal(sessionRow(engine, pmRes.hostSessionId).close_reason, "project_pm_cleared");
    assert.equal(engine.getHostSessionRetirement(pmRes.sessionUid)?.status, "archived");

    // e) Membership removal when the host archive rejects: local closed tombstone stays, audited deny.
    const wk3 = engine.createBot({ name: "T15-Worker3" }, "owner").data;
    const wk3Res = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk3.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T15 Worker3 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wk3Res.ok, true);
    host.state.archiveFailIds.add(wk3Res.hostSessionId);
    const m3 = activeMemberships(engine, proj.key).find((m) => m.botId === wk3.botId && m.role === "worker");
    const rem3 = engine.removeProjectMembership(proj.key, m3.membershipId, "owner");
    assert.equal(rem3.ok, true, "archiveSession rejection must not break membership removal");
    await engine.flushHostRetirements();
    const failedOutcome = engine.getHostSessionRetirement(wk3Res.sessionUid);
    assert.equal(failedOutcome?.status, "failed");
    assert.equal(failedOutcome?.ok, false);
    const row3 = sessionRow(engine, wk3Res.hostSessionId);
    assert.equal(row3.status, "closed");
    assert.equal(row3.project_id, null);
    assert.equal(row3.host_archived, 0);
    assert.ok(sqlAll(engine, "SELECT 1 FROM sf_audit WHERE action = 'project.role_session.host_archive' AND target_id = ? AND decision = 'deny'", wk3Res.sessionUid).length >= 1);
    host.state.listItems = [{ sessionId: wk3Res.hostSessionId, cwd: rt.dir, running: true, projections: { values: { title: "T15 Worker3 会话" } } }];
    const syncThrown = await syncExistingHostSessions(host.ctx, engine);
    assert.ok((syncThrown.skippedRetired ?? 0) >= 1);
    assert.equal(sessionRow(engine, wk3Res.hostSessionId).status, "closed", "failed archive must still be protected from live-host resurrection");

    // f) Unknown host session → benign `missing` (ok), not a failure; already-archived → resolved/archived ok.
    const wk2 = engine.createBot({ name: "T15-Worker2" }, "owner").data;
    const wk2Res = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk2.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T15 Worker2 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wk2Res.ok, true);
    host.state.archiveUnknownIds.add(wk2Res.hostSessionId);
    const m2 = activeMemberships(engine, proj.key).find((m) => m.botId === wk2.botId && m.role === "worker");
    const rem2 = engine.removeProjectMembership(proj.key, m2.membershipId, "owner");
    assert.equal(rem2.ok, true, "unknown host session must not break membership removal");
    await engine.flushHostRetirements();
    const unknownOutcome = engine.getHostSessionRetirement(wk2Res.sessionUid);
    assert.equal(unknownOutcome?.status, "missing", "WorkspaceUnknownSessionError must be treated as a benign miss");
    assert.equal(unknownOutcome?.ok, true);
    assert.equal(sessionRow(engine, wk2Res.hostSessionId).status, "closed");

    const wk4 = engine.createBot({ name: "T15-Worker4" }, "owner").data;
    const wk4Res = await dispatcher.provisionProjectRole({ projectKey: proj.key, botId: wk4.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T15 Worker4 会话", cwd: rt.dir, actorId: "owner" });
    assert.equal(wk4Res.ok, true);
    host.workspaceRegistry.archivedSessionIds.push(wk4Res.hostSessionId);
    const m4 = activeMemberships(engine, proj.key).find((m) => m.botId === wk4.botId && m.role === "worker");
    const rem4 = engine.removeProjectMembership(proj.key, m4.membershipId, "owner");
    assert.equal(rem4.ok, true);
    await engine.flushHostRetirements();
    const archivedOutcome = engine.getHostSessionRetirement(wk4Res.sessionUid);
    assert.equal(archivedOutcome?.ok, true, "already-archived host session must not be reported as a failure");
    assert.equal(sessionRow(engine, wk4Res.hostSessionId).status, "closed");

    // g) Static coverage: every retire reason literal used by engine/dispatcher is a tombstone reason.
    const engineSrc = readSource("domain/engine.ts");
    const retireRe = /retireRoleSessionIfUnbound\([^,]+,\s*"([^"]+)"\)/g;
    const engineReasons = [...engineSrc.matchAll(retireRe)].map((m) => m[1]);
    assert.ok(engineReasons.length >= 5, `expected >=5 engine retirement call sites, got ${engineReasons.join(",")}`);
    for (const r of engineReasons) {
      assert.ok(isRoleRetirementCloseReason(r) && ROLE_RETIREMENT_CLOSE_REASONS.includes(r), `engine retire reason ${r} must be in ROLE_RETIREMENT_CLOSE_REASONS`);
    }
    assert.ok(ROLE_RETIREMENT_CLOSE_REASONS.includes("role_session_retired"), "default retire reason must be a tombstone reason");
    const dispatcherSrc = readSource("app/steering-dispatcher.ts");
    const dispatcherReasons = [...dispatcherSrc.matchAll(retireRe)].map((m) => m[1]);
    assert.ok(dispatcherReasons.length >= 4, `expected >=4 dispatcher retirement call sites, got ${dispatcherReasons.join(",")}`);
    for (const r of dispatcherReasons) assert.ok(ROLE_RETIREMENT_CLOSE_REASONS.includes(r), `dispatcher retire reason ${r} must be a tombstone reason`);
    const covered = new Set([...engineReasons, ...dispatcherReasons, "role_session_retired"]);
    assert.deepEqual([...covered].sort(), [...ROLE_RETIREMENT_CLOSE_REASONS].sort(), "tombstone reason set must exactly cover every retirement call site");
  } finally {
    rt.dispose();
  }
});

// ── Summary ─────────────────────────────────────────────────────────────────
const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-v31-roster-governance] node=${process.version} ${results.length - failed.length}/${results.length} PASS`);
if (failed.length > 0) {
  for (const f of failed) console.error(`  FAIL ${f.name}: ${f.error}`);
  process.exit(1);
}
