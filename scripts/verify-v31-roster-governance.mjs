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
} = hostBundle;

const clientScope = await import(pathToFileURL(join(PLUGIN_DIR, "src", "client", "pages", "projects", "sessionScope.ts")).href);
const { classifySessionScope, groupProjectSessions } = clientScope;
const rosterViewMod = await import(pathToFileURL(join(PLUGIN_DIR, "src", "client", "pages", "projects", "rosterView.ts")).href);
const { deriveRosterRowView } = rosterViewMod;
const floatingMod = await import(pathToFileURL(join(PLUGIN_DIR, "src", "client", "utils", "floatingGeometry.ts")).href);
const { computeFloatingCoords } = floatingMod;
const cacheMod = await import(pathToFileURL(join(PLUGIN_DIR, "src", "client", "cache.ts")).href);
const { resolveSuperfishInvalidationPrefixes } = cacheMod;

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
  };
  const controller = {
    async list() { return { items: [] }; },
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
  const workspaceRegistry = { archivedSessionIds: [], async resolveByPath() { return null; } };
  const agentPresets = { async list() { return state.availablePresets; } };
  const agents = { async withoutInitiator(fn) { return await fn(); } };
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
  return { ctx, state, controller };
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
  assert.equal(unboundView.sessionLabel, "未拉起会话");
  assert.equal(unboundView.needsSpawn, true);
  assert.equal(unboundView.roleLabel, "工作线负责人");
  assert.equal(unboundView.streamLabel, "研发线");
  assert.ok(unboundView.presetLabel.includes("super-agent-pm"));
  assert.ok(unboundView.tooltip.includes("预设"));
  const untitled = deriveRosterRowView({ ...baseM, sessionUid: "u1", hostSessionId: "h1", sessionTitle: "  ", sessionStatus: "idle" });
  assert.equal(untitled.sessionLabel, "未命名会话");
  assert.equal(untitled.sessionStatusLabel, "空闲待命");
  assert.equal(untitled.needsSpawn, false);
  const titled = deriveRosterRowView({ ...baseM, role: "pm", streamName: null, sessionUid: "u1", hostSessionId: "h1", sessionTitle: "PM 主会话", sessionStatus: "active" });
  assert.equal(titled.sessionLabel, "PM 主会话");
  assert.equal(titled.sessionStatusLabel, "运行中");
  assert.equal(titled.roleLabel, "项目经理");
  assert.equal(titled.streamLabel, null);
  const archived = deriveRosterRowView({ ...baseM, sessionUid: "u1", hostSessionId: "h1", sessionTitle: "旧会话", archived: true });
  assert.equal(archived.needsSpawn, true);
  assert.equal(archived.sessionStatusLabel, "会话已归档");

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
    assert.equal((await assignTool.execute({ projectKey: proj.key, role: "worker", streamId: stream.streamId, sessionTitle: "x" })).error, "BOT_REQUIRED");
    assert.equal((await assignTool.execute({ projectKey: proj.key, botId: wk.botId, sessionTitle: "x" })).error, "ROLE_REQUIRED");
    assert.equal((await assignTool.execute({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId })).error, "SESSION_TITLE_REQUIRED");
    assert.equal((await assignTool.execute({ projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "bad\ntitle" })).error, "INVALID_SESSION_TITLE");
    assert.equal((await spawnTool.execute({ projectKey: proj.key, role: "worker", botId: wk.botId, streamId: stream.streamId })).error, "SESSION_TITLE_REQUIRED");
    assert.equal((await spawnTool.execute({ projectKey: proj.key, role: "worker", botId: wk.botId, streamId: stream.streamId, sessionTitle: "测".repeat(27) })).error, "INVALID_SESSION_TITLE");
    assert.equal((await manageTool.execute({ projectKey: proj.key, action: "create_stream", name: "T6-无标题线", leaderBotId: ld.botId })).error, "SESSION_TITLE_REQUIRED");
    assert.equal(engine.getProjectDetail(proj.key).data.streams.length, 1);
    assert.equal(activeMemberships(engine, proj.key).length, 0);
    assert.equal(host.state.creates.length, 0);

    // superfish_session_spawn with projectKey enforces all three factors and writes nothing
    assert.equal((await sessionSpawnTool.execute({ prompt: "做点事", projectKey: proj.key, botId: wk.botId, sessionTitle: "独立标题" })).error, "ROLE_REQUIRED");
    assert.equal((await sessionSpawnTool.execute({ prompt: "做点事", projectKey: proj.key, botId: wk.botId, role: "worker" })).error, "SESSION_TITLE_REQUIRED");
    assert.equal((await sessionSpawnTool.execute({ prompt: "做点事", projectKey: proj.key, role: "worker", sessionTitle: "独立标题" })).error, "BOT_REQUIRED");
    assert.equal(activeMemberships(engine, proj.key).length, 0);
    assert.equal(host.state.creates.length, 0);

    // superfish_session_spawn without projectKey remains a free standalone spawn (prompt only)
    const free = await sessionSpawnTool.execute({ prompt: "独立长任务" });
    assert.equal(free.ok, true);
    assert.equal(free.projectId, null);
    assert.equal(host.state.creates.length, 1);
    assert.equal(activeMemberships(engine, proj.key).length, 0);

    // happy path via AI tools
    const assigned = await assignTool.execute({ projectKey: proj.key, botId: pm.botId, role: "pm", sessionTitle: "T6 PM 会话" });
    assert.equal(assigned.ok, true);
    assert.equal(assigned.membership.role, "pm");
    assert.equal(assigned.membership.sessionTitle, "T6 PM 会话");
    const spawned = await spawnTool.execute({ projectKey: proj.key, role: "leader", botId: ld.botId, streamId: stream.streamId, sessionTitle: "T6 负责人会话" });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.membership.role, "leader");
    assert.equal(spawned.title, "T6 负责人会话");
    const stRes = await manageTool.execute({ projectKey: proj.key, action: "create_stream", name: "T6-新线", leaderBotId: wk.botId, leaderSessionTitle: "T6 新线负责人会话" });
    assert.equal(stRes.ok, true);
    assert.equal(stRes.stream.leaderBotId, wk.botId);
    assertNoRosterlessActiveSession(engine, proj.key);

    // project-bound session_spawn via tool only needs PM caller context; offline default is PM
    const projSpawn = await sessionSpawnTool.execute({ prompt: "开工", projectKey: proj.key, botId: wk.botId, role: "worker", streamId: stream.streamId, sessionTitle: "T6 AI 执行会话" });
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
    assert.ok(String(dispatchRes.targets[0].reason).includes("补拉"));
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
await test("T10. PM-bound session claim forbids streamId; ordinary/unbound session claim keeps old behavior; UI passes memberships & renders 项目级（PM）", async () => {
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
  assert.ok(sessionLog.includes('项目级（PM）'));
  assert.ok(sessionLog.includes('variant="pm"'));
  assert.ok(sessionLog.includes('readonly memberships?: readonly ProjectMembershipDto[]'));
  const projectsPage = readSource("client/pages/ProjectsPage.tsx");
  assert.ok(projectsPage.includes('<SessionLog') && projectsPage.includes('memberships={memberships}'));
  const drawer = readSource("client/pages/projects/ProjectManageDrawer.tsx");
  assert.ok(drawer.includes('classifySessionScope'));
  assert.ok(drawer.includes('项目级（PM）· 不挂工作线'));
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
  assert.ok(rosterView.includes("未拉起会话") && rosterView.includes("未命名会话"));
  assert.ok(rosterView.includes("项目经理") && rosterView.includes("工作线负责人") && rosterView.includes("执行成员"));
  assert.ok(rosterView.includes("预设") && rosterView.includes("tooltip"));
  // assign form order Bot → 会话名 → 角色 & required markers
  const assignStart = roster.indexOf("sf-roster-assign");
  const assignEnd = roster.indexOf("sortedActive.length === 0");
  const assignBlock = roster.slice(assignStart, assignEnd);
  const aBot = assignBlock.indexOf("指派 BOT 成员");
  const aTitle = assignBlock.indexOf("会话名（必填）");
  const aRole = assignBlock.indexOf("岗位角色（必填）");
  assert.ok(aBot > 0 && aBot < aTitle && aTitle < aRole, "assign form order must be BOT → 会话名 → 角色");
  assert.ok(assignBlock.includes("sessionTitle: title"));
  assert.ok(roster.includes('jsonRequestInit({ sessionTitle: title })'), "back-fill spawn must send an explicit sessionTitle");
  assert.ok(roster.includes("逐条补拉") && roster.includes("不会批量拉起"));
  assert.ok(roster.includes("改 Bot 名") && roster.includes("全局生效") && roster.includes("/bots/${encodeURIComponent(m.botId)}"));
  assert.ok(roster.includes("补拉原生会话必须填写会话名"));
  assert.ok(roster.includes("改绑会话") && roster.includes("改绑会话必须填写会话名"));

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
  assert.equal(page.includes('view === "streams" && <div className="sf-stream-actions">') && page.slice(page.indexOf('sf-stream-actions'), page.indexOf("</div>", page.indexOf('sf-stream-actions'))).includes("会话归属"), false, "会话归属 must not live in the streams tab row anymore");
  assert.ok(page.includes("projectOptions.length === 0 &&") && page.includes("新建项目"), "header 新建项目 only when there are no projects");
  assert.ok(page.includes("ProjectSwitcher") && page.includes("onCreate={() => openDrawer(\"create\")}"));
  assert.ok(page.includes("/sessions?unassigned=1"), "unassigned counter must be refreshed from the host");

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

  // Inline BOT rename UI (Bots page + roster) & cache invalidation
  const crew = readSource("client/pages/bots/CrewUI.tsx");
  assert.ok(crew.includes("SfInlineEdit") && crew.includes("onRename"));
  const botsPage = readSource("client/pages/BotsFunctionsPage.tsx");
  assert.ok(botsPage.includes("handleRenameBot") && botsPage.includes('jsonRequestInit({ name: clean }, "PATCH")'));
  assert.ok(botsPage.includes("/bots/${encodeURIComponent(selectedBot.botId)}"));
  assert.ok(botsPage.includes("活跃会话标题联动"));
  const cacheSrc = readSource("client/cache.ts");
  assert.ok(cacheSrc.includes('"/projects", "/sessions"'));
});

// ── Summary ─────────────────────────────────────────────────────────────────
// ── T12. Legacy unbound roster row: kept visible, explicit one-by-one back-fill requires session name ──
await test("T12. Legacy unbound rows survive, are marked 未拉起会话, and only back-fill one-by-one with an explicit required session title (no batch spawn)", async () => {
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

// ── Summary ─────────────────────────────────────────────────────────────────
const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-v31-roster-governance] node=${process.version} ${results.length - failed.length}/${results.length} PASS`);
if (failed.length > 0) {
  for (const f of failed) console.error(`  FAIL ${f.name}: ${f.error}`);
  process.exit(1);
}
