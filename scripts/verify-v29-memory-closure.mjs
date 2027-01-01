#!/usr/bin/env node
/**
 * v2.9 memory closure verification (`scripts/verify-v29-memory-closure.mjs`).
 *
 * Fresh temp DB only (never the production data dir). Covers DESIGN §2.2–§2.5:
 *   1. panelAttribution default/override/four-cell semantics.
 *   2. engine.writeMemory four-cell attribution, deduplicated audit, tool attribution.
 *   3. normal adopt / HTTP adopt & reject & snooze / AI-delegated adopt audits + memory.written.
 *   4. superfish_remember shared role boundary (proposal only), bot/project direct write,
 *      structure/size gate failures write zero rows.
 *   5. mem_utility real read counting (inject + search_hit in the same transaction as mem_access).
 *   6. mem_admissions.gates_json snapshot: cold-start, credential block, replay pass/fail.
 *   7. memory_consolidate prompt maxTokens >= 8192 + concise-output requirements.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { PLUGIN_DIR } from "./toolchain.mjs";

const host = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const dir = mkdtempSync(join(tmpdir(), "sf-v29-memory-"));
const handle = host.applyForTest(
  { webServer: { register: () => () => {} } },
  { dataDir: dir, aiWorkerEnabled: false },
);
const engine = handle.engine;
const memoryDbPath = join(dir, "memory.sqlite");

function readMemory(fn) {
  const db = new DatabaseSync(memoryDbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };

async function callApi(handler, method, url, body, peer) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code) {
      statusCode = code;
    },
    end(chunk) {
      raw = String(chunk ?? "");
    },
  };
  await handler(req, res, peer);
  return { statusCode, json: raw ? JSON.parse(raw) : null };
}

function audits() {
  return engine.listAudits(200).data;
}
function auditsFor(action, targetId) {
  return audits().filter((a) => a.action === action && a.targetId === targetId);
}

function assertFourCells(audit, expected, label) {
  assert.ok(audit, `${label}: audit row must exist`);
  assert.equal(audit.actorKind, expected.actorKind, `${label}: actorKind`);
  assert.equal(audit.actorId, expected.actorId, `${label}: actorId`);
  assert.equal(audit.onBehalfOf, expected.onBehalfOf, `${label}: onBehalfOf`);
  assert.equal(audit.recordedBy, expected.recordedBy, `${label}: recordedBy`);
  assert.equal(audit.delegationRef, expected.delegationRef, `${label}: delegationRef`);
  assert.equal(audit.decision, "allow", `${label}: decision must be allow`);
}

function proposeReady(scopeId, title, body, kind = "lesson") {
  const r = engine.proposeEvolutionItem({
    scopeId,
    kind,
    title,
    body,
    proposedBy: "worker:v29-memory-closure",
    proposerKind: "worker",
    autoPreflight: true,
  });
  assert.equal(r.ok, true, `propose failed: ${r.code ?? ""} ${r.message ?? ""}`);
  assert.equal(r.data.readyState, "ready", `expected ready proposal in fresh scope ${scopeId}, got ${r.data.readyState}`);
  return r.data;
}

function gatesOf(proposalId) {
  const row = readMemory((db) =>
    db.prepare("SELECT gates_json, preflight_json, ready_state, status FROM mem_admissions WHERE proposal_id = ?").get(proposalId),
  );
  assert.ok(row, `mem_admissions row must exist: ${proposalId}`);
  return {
    row,
    gates: JSON.parse(String(row.gates_json)),
    preflight: JSON.parse(String(row.preflight_json)),
  };
}

let exitCode = 0;
try {
  // ── 1. panelAttribution default + explicit delegationRef ───────────────────
  {
    assert.equal(typeof host.panelAttribution, "function", "panelAttribution must be exported from lib/index.js");
    const ownerDefault = host.panelAttribution(true, "owner");
    assert.equal(ownerDefault.actorKind, "human");
    assert.equal(ownerDefault.humanApprovalVerified, true);
    assert.equal(ownerDefault.attribution.actorId, "owner");
    assert.equal(ownerDefault.attribution.onBehalfOf, "human:owner");
    assert.equal(ownerDefault.attribution.recordedBy, "panel:http");
    assert.equal(ownerDefault.attribution.delegationRef, "human_gate:owner_panel");
    assert.equal(host.panelAttribution(true, "owner", null).attribution.delegationRef, "human_gate:owner_panel");
    assert.equal(host.panelAttribution(true, "owner", "").attribution.delegationRef, "human_gate:owner_panel");
    assert.equal(host.panelAttribution(true, "owner", "x").attribution.delegationRef, "x");
    const guest = host.panelAttribution(false, "viewer");
    assert.equal(guest.actorKind, "panel");
    assert.equal(guest.humanApprovalVerified, false);
    assert.equal(guest.attribution.onBehalfOf, null);
    assert.equal(guest.attribution.delegationRef, null);
    assert.equal(guest.attribution.recordedBy, "panel:http");
    console.log("  [1] panelAttribution four-cell defaults OK");
  }

  // ── 2. writeMemory four-cell attribution + dedup audit + tool attribution ──
  const scopeAudit = "v29-memory-audit-scope";
  const w1 = engine.writeMemory({
    scopeKind: "project",
    scopeId: scopeAudit,
    kind: "lesson",
    title: "V29四格审计直写探针",
    body: "第一条四格审计探针正文：记录明确的人类签字通路与留痕方式。",
    createdByKind: "human",
    createdById: "owner",
    attribution: {
      onBehalfOf: "human:owner",
      recordedBy: "panel:http",
      delegationRef: "human_gate:memory.write",
    },
  });
  assert.equal(w1.ok, true, `writeMemory with attribution failed: ${w1.message ?? ""}`);
  assert.equal(w1.data.deduplicated, false);
  const entry1 = w1.data.entry.entryId;
  const a1 = auditsFor("memory.written", entry1);
  assert.equal(a1.length, 1, "first write must produce exactly one memory.written audit");
  assertFourCells(a1[0], {
    actorKind: "human",
    actorId: "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: "human_gate:memory.write",
  }, "writeMemory explicit attribution");
  assert.ok(!a1[0].reason.includes("deduplicated=true"));

  // identical re-write -> deduplicated:true, STILL one additional four-cell audit row
  const wDup = engine.writeMemory({
    scopeKind: "project",
    scopeId: scopeAudit,
    kind: "lesson",
    title: "V29四格审计直写探针",
    body: "第一条四格审计探针正文：记录明确的人类签字通路与留痕方式。",
    createdByKind: "human",
    createdById: "owner",
    attribution: {
      onBehalfOf: "human:owner",
      recordedBy: "panel:http",
      delegationRef: "human_gate:memory.write",
    },
  });
  assert.equal(wDup.ok, true);
  assert.equal(wDup.data.deduplicated, true);
  assert.equal(wDup.data.entry.entryId, entry1);
  const aDup = auditsFor("memory.written", entry1);
  assert.equal(aDup.length, 2, "deduplicated write must still add a memory.written audit row");
  const dupAudit = aDup.find((a) => a.reason.includes("deduplicated=true"));
  assert.ok(dupAudit, "deduplicated audit reason must include deduplicated=true");
  assertFourCells(dupAudit, {
    actorKind: "human",
    actorId: "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: "human_gate:memory.write",
  }, "writeMemory deduplicated audit");

  // human write with NO attribution -> default four cells
  const wDefault = engine.writeMemory({
    scopeKind: "project",
    scopeId: scopeAudit,
    kind: "rule",
    title: "V29默认人类审计探针",
    body: "默认人类直写审计四格探针正文：未显式传入 attribution 时也必须有默认人类签字凭据。",
    createdByKind: "human",
    createdById: "owner",
  });
  assert.equal(wDefault.ok, true);
  const defaultAudit = auditsFor("memory.written", wDefault.data.entry.entryId)[0];
  assertFourCells(defaultAudit, {
    actorKind: "human",
    actorId: "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:memory",
    delegationRef: "human_gate:owner_panel",
  }, "writeMemory default human audit");

  // Bind a real BOT + host session and exercise the real tool definition.
  const bot = engine.createBot({ name: "V29记忆闭环BOT" }, "owner").data;
  const sess = engine.upsertSession({
    host: "dsh",
    sessionId: "host-v29-memory-closure",
    botId: bot.botId,
    status: "active",
  }).data;
  const exec = { callId: "call_v29_memory_tool", agent: { id: sess.sessionId } };
  const rememberTool = host
    .buildMemoryToolDefinitions({ engine: host.createToolsEngineProxy(engine), outbox: handle.outbox })
    .find((t) => t.name === "superfish_remember");
  assert.ok(rememberTool, "superfish_remember definition must exist");
  assert.ok(String(rememberTool.description).includes("待拍板"), "tool description must mention role proposals need human admission");
  assert.ok(String(rememberTool.description).includes("安全审计日志"), "tool description must mention audit logging");

  const toolWrite = await rememberTool.execute(
    {
      title: "V29UTILITYPROBE 工具直写审计探针",
      body: "工具直写的四格审计正文：recordedBy 与 delegationRef 如实记录调用凭据，BOT 自记不伪造人类签字。",
      tags: ["v29", "审计"],
    },
    exec,
  );
  assert.equal(toolWrite.ok, true, `tool bot-scope write failed: ${JSON.stringify(toolWrite)}`);
  assert.ok(typeof toolWrite.entryId === "string" && toolWrite.entryId.startsWith("mem"));
  const toolAudit = auditsFor("memory.written", toolWrite.entryId)[0];
  assertFourCells(toolAudit, {
    actorKind: "bot",
    actorId: bot.botId,
    onBehalfOf: null,
    recordedBy: "tool:superfish_remember",
    delegationRef: "call_v29_memory_tool",
  }, "superfish_remember bot-scope audit");
  console.log("  [2] writeMemory four cells + dedup audit + tool audit OK");
  console.log("  [3] (rolled into adopt checks below)");

  // ── 3. adoption audits (direct engine, HTTP routes, AI-delegated) ─────────
  {
    const pAdopt = engine.proposeEvolutionItem({
      scopeId: "v29-普通采纳四格域",
      kind: "lesson",
      title: "普通采纳四格审计提案",
      body: "普通采纳路径必须在 evolution.adopt 之外补一条 memory.written 四格审计，并关联同一事件。",
      proposedBy: "worker:v29-memory-closure",
      proposerKind: "worker",
      autoPreflight: true,
    }).data;
    assert.equal(pAdopt.readyState, "ready");
    const adopted = engine.adoptEvolutionProposal({
      proposalId: pAdopt.proposalId,
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
      attribution: {
        actorKind: "human",
        actorId: "owner",
        recordedBy: "panel:evolution",
        onBehalfOf: "human:owner",
        delegationRef: "human_gate:evolution.adopt",
      },
    });
    assert.equal(adopted.ok, true, `human adopt failed: ${adopted.message ?? ""}`);
    const evoAudit = auditsFor("evolution.adopt", pAdopt.proposalId).find((a) => a.decision === "allow");
    assertFourCells(evoAudit, {
      actorKind: "human",
      actorId: "owner",
      onBehalfOf: "human:owner",
      recordedBy: "panel:evolution",
      delegationRef: "human_gate:evolution.adopt",
    }, "adopt evolution audit");
    const memAudits = auditsFor("memory.written", adopted.data.publishedEntryId);
    assert.equal(memAudits.length, 1, "adopt must add exactly one memory.written audit");
    assertFourCells(memAudits[0], {
      actorKind: "human",
      actorId: "owner",
      onBehalfOf: "human:owner",
      recordedBy: "panel:evolution",
      delegationRef: "human_gate:evolution.adopt",
    }, "adopt memory.written audit");
    assert.ok(memAudits[0].reason.includes(`via=admission:${pAdopt.proposalId}`), "memory.written reason must name the admission");
    assert.equal(memAudits[0].eventId, evoAudit.eventId, "adopt memory.written audit must share the adoption event id");
  }

  // HTTP route branches: adopt / reject / snooze / delegate-ai
  {
    const pRouteAdopt = proposeReady(
      "v29-路由采纳域",
      "路由采纳审计提案",
      "通过 owner HTTP 路由采纳的提案，必须把 human_gate:evolution.adopt 作为审计 delegation_ref。",
    );
    const rAdopt = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/evolution/proposals/${pRouteAdopt.proposalId}/adopt`,
      {},
      OWNER_PEER,
    );
    assert.equal(rAdopt.statusCode, 200, `HTTP adopt failed: ${JSON.stringify(rAdopt.json)}`);
    assert.equal(rAdopt.json.ok, true);
    const routeEvo = auditsFor("evolution.adopt", pRouteAdopt.proposalId).find((a) => a.decision === "allow");
    assertFourCells(routeEvo, {
      actorKind: "human",
      actorId: "owner",
      onBehalfOf: "human:owner",
      recordedBy: "panel:http",
      delegationRef: "human_gate:evolution.adopt",
    }, "HTTP adopt evolution audit");
    const routeMem = auditsFor("memory.written", rAdopt.json.data.publishedEntryId)[0];
    assert.ok(routeMem && routeMem.reason.includes(`via=admission:${pRouteAdopt.proposalId}`), "HTTP adopt must also add memory.written audit");

    const pReject = proposeReady(
      "v29-路由拒绝域",
      "路由拒绝审计提案",
      "通过 owner HTTP 路由拒绝的提案，必须把 human_gate:evolution.reject 作为审计 delegation_ref。",
    );
    const rReject = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/evolution/proposals/${pReject.proposalId}/reject`,
      { reason: "路由拒绝审计探针" },
      OWNER_PEER,
    );
    assert.equal(rReject.statusCode, 200, `HTTP reject failed: ${JSON.stringify(rReject.json)}`);
    const rejectAudit = auditsFor("evolution.reject", pReject.proposalId).find((a) => a.decision === "deny");
    assert.ok(rejectAudit, "HTTP reject must write evolution.reject deny audit");
    assert.equal(rejectAudit.delegationRef, "human_gate:evolution.reject");
    assert.equal(rejectAudit.recordedBy, "panel:http");
    assert.equal(rejectAudit.onBehalfOf, "human:owner");
    assert.equal(rejectAudit.actorKind, "human");
    assert.equal(rejectAudit.actorId, "owner");

    const pSnooze = proposeReady(
      "v29-路由暂缓域",
      "路由暂缓审计提案",
      "通过 owner HTTP 路由暂缓的提案，必须把 human_gate:evolution.snooze 作为审计 delegation_ref。",
    );
    const rSnooze = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/evolution/proposals/${pSnooze.proposalId}/snooze`,
      { reason: "路由暂缓审计探针" },
      OWNER_PEER,
    );
    assert.equal(rSnooze.statusCode, 200, `HTTP snooze failed: ${JSON.stringify(rSnooze.json)}`);
    const snoozeAudit = auditsFor("evolution.snooze", pSnooze.proposalId).find((a) => a.decision === "allow");
    assert.ok(snoozeAudit, "HTTP snooze must write evolution.snooze allow audit");
    assert.equal(snoozeAudit.delegationRef, "human_gate:evolution.snooze");
    assert.equal(snoozeAudit.recordedBy, "panel:http");
    assert.equal(snoozeAudit.onBehalfOf, "human:owner");
    assert.equal(snoozeAudit.actorKind, "human");
    assert.equal(snoozeAudit.actorId, "owner");

    const pDelegate = proposeReady(
      "v29-路由授权AI域",
      "路由授权 AI 审计提案",
      "owner 通过 HTTP 路由授权 AI 代理判断后，allow 审计的 delegation_ref 仍必须是授权 aid（拍板 36）。",
    );
    const rDelegate = await callApi(
      handle.panelHandler,
      "POST",
      `/superfish/api/evolution/proposals/${pDelegate.proposalId}/delegate-ai`,
      {},
      OWNER_PEER,
    );
    assert.equal(rDelegate.statusCode, 200, `HTTP delegate-ai failed: ${JSON.stringify(rDelegate.json)}`);
    const authId = rDelegate.json.data.authorizationId;
    assert.match(String(authId), /^aid_/);
    const delegateAudit = auditsFor("evolution.ai_delegate", pDelegate.proposalId).find((a) => a.decision === "allow");
    assert.ok(delegateAudit, "HTTP delegate-ai must write evolution.ai_delegate allow audit");
    assert.equal(delegateAudit.delegationRef, authId, "AI delegation allow audit must keep authorizationId as delegationRef");
    assert.equal(delegateAudit.recordedBy, "panel:http");
    assert.equal(delegateAudit.onBehalfOf, "human:owner");
  }

  // AI-delegated adopt -> memory.written four cells (worker)
  {
    const pAi = proposeReady(
      "v29-AI代理采纳四格域",
      "AI代理采纳四格审计提案",
      "owner 授权 AI 判断后由框架以 worker 名义采纳的记忆，也必须补 memory.written 四格审计并指向授权 aid。",
    );
    const del = engine.delegateEvolutionProposalToAi({
      proposalId: pAi.proposalId,
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    assert.equal(del.ok, true, `delegate failed: ${del.message ?? ""}`);
    const fin = engine.finalizeAiDelegatedAdmission({
      proposalId: pAi.proposalId,
      authorizationId: del.data.authorizationId,
      taskId: del.data.taskId,
      decision: "adopt",
      reason: "四格审计验证：AI 代理采纳",
      confidence: 90,
      modelUsed: "test/v29-memory",
    });
    assert.equal(fin.ok, true, `AI-delegated adopt failed: ${fin.message ?? ""}`);
    const memAi = auditsFor("memory.written", fin.data.publishedEntryId);
    assert.equal(memAi.length, 1, "AI-delegated adopt must add exactly one memory.written audit");
    assertFourCells(memAi[0], {
      actorKind: "worker",
      actorId: `worker:${del.data.taskId}`,
      onBehalfOf: "human:owner",
      recordedBy: "worker:admission-judge",
      delegationRef: del.data.authorizationId,
    }, "AI-delegated adopt memory.written audit");
    assert.ok(
      memAi[0].reason.includes(`via=ai_delegated:${del.data.authorizationId}`),
      "AI-delegated memory.written reason must name via=ai_delegated:<authorizationId>",
    );
    console.log("  [3] adopt / HTTP adopt-reject-snooze-delegate / AI-delegated audits OK");
  }

  // ── 4. superfish_remember shared role boundary + hard gates ───────────────
  {
    const roleFn = engine.createFunction(
      {
        slug: "v29-role-memory-fn",
        name: "V29共享记忆职能",
        summary: "用于验证 role 作用域记忆待拍板准入提案",
      },
      "owner",
    );
    assert.equal(roleFn.ok, true, `createFunction failed: ${roleFn.message ?? ""}`);
    const roleFnId = roleFn.data.functionId;

    const entryCount = () =>
      Number(readMemory((db) => db.prepare("SELECT count(*) AS n FROM mem_entries").get()).n);
    const admissionCount = () =>
      Number(readMemory((db) => db.prepare("SELECT count(*) AS n FROM mem_admissions").get()).n);

    const entriesBeforeRole = entryCount();
    const roleRes = await rememberTool.execute(
      {
        scopeKind: "role",
        scopeId: roleFnId,
        kind: "lesson",
        title: "V29 role 待拍板提案",
        body: "共享职能域的新经验必须先成为待拍板提案并由人类所有者采纳，不得由 BOT 直接写入 active 记忆。",
        tags: ["v29", "共享记忆"],
      },
      exec,
    );
    assert.equal(roleRes.ok, true, `role remember must return ok:true proposed, got ${JSON.stringify(roleRes)}`);
    assert.equal(roleRes.status, "proposed");
    assert.match(String(roleRes.proposalId), /^adm/);
    assert.equal(roleRes.scopeKind, "role");
    assert.equal(roleRes.scopeId, roleFnId);
    assert.equal(roleRes.recordedBy, "tool:superfish_remember");
    assert.equal(roleRes.delegationRef, "call_v29_memory_tool");
    assert.equal(entryCount(), entriesBeforeRole, "role remember must not insert active mem_entries rows");
    const roleRow = readMemory((db) =>
      db.prepare("SELECT proposal_id, scope_id, proposed_by, status, ready_state FROM mem_admissions WHERE proposal_id = ?").get(roleRes.proposalId),
    );
    assert.ok(roleRow, "role remember must create a mem_admissions row");
    assert.equal(roleRow.scope_id, roleFnId);
    assert.equal(roleRow.proposed_by, `bot:${bot.botId}`);
    assert.equal(roleRow.status, "proposed");
    assert.equal(roleRow.ready_state, roleRes.readyState);

    // project scope direct write still works
    const proj = engine.createProject({ name: "V29记忆闭环项目", type: "code" }, "owner").data;
    const entriesBeforeProject = entryCount();
    const projRes = await rememberTool.execute(
      {
        scopeKind: "project",
        scopeId: proj.projectId,
        kind: "lesson",
        title: "V29 project 直写探针",
        body: "项目作用域保留直写快车道，写入后应新增一条 active 记忆并记录工具四格审计。",
      },
      exec,
    );
    assert.equal(projRes.ok, true, `project remember failed: ${JSON.stringify(projRes)}`);
    assert.ok(typeof projRes.entryId === "string");
    assert.equal(entryCount(), entriesBeforeProject + 1, "project direct write must add one active memory entry");
    const projAudit = auditsFor("memory.written", projRes.entryId)[0];
    assertFourCells(projAudit, {
      actorKind: "bot",
      actorId: bot.botId,
      onBehalfOf: null,
      recordedBy: "tool:superfish_remember",
      delegationRef: "call_v29_memory_tool",
    }, "project direct write audit");

    // P0-08 auto-redaction before gates & persistence: credential-shaped content is redacted
    // first, then admitted; stored body has no plaintext secret and carries the redaction marker.
    const credSecret = "sk-" + "Ab3d9E".repeat(4);
    const redactMarker = "〔已脱敏:";
    const entriesBeforeBad = entryCount();
    const badCred = await rememberTool.execute(
      {
        kind: "lesson",
        title: "V29凭证自动脱敏直写探针",
        body: `这条正文包含 token ${credSecret} 用于验证写入前先脱敏再落库的新契约。`,
      },
      exec,
    );
    assert.equal(badCred.ok, true, `auto-redacted direct write must succeed: ${JSON.stringify(badCred)}`);
    assert.ok(typeof badCred.entryId === "string" && badCred.entryId.length > 0);
    assert.ok(Number(badCred.redactedCount) > 0, `expected redactedCount > 0, got ${JSON.stringify(badCred)}`);
    assert.equal(JSON.stringify(badCred).includes(credSecret), false, "tool response must not echo plaintext secret");
    assert.equal(entryCount(), entriesBeforeBad + 1, "auto-redacted direct write must insert one memory row");
    const credRow = readMemory((db) =>
      db.prepare("SELECT body FROM mem_entries WHERE entry_id = ?").get(badCred.entryId),
    );
    assert.ok(credRow && typeof credRow.body === "string", "stored mem_entries row must be readable");
    assert.equal(credRow.body.includes(credSecret), false, "stored mem_entries.body must NOT contain plaintext secret");
    assert.ok(credRow.body.includes(redactMarker), "stored mem_entries.body must contain redaction marker");

    // oversized body (>16 KiB) -> ADMISSION_SIZE_FAILED, zero new rows (size gate still enforced after redaction)
    const entriesBeforeSize = entryCount();
    const badSize = await rememberTool.execute(
      {
        title: "V29体量门拦截探针",
        body: "超".repeat(6000),
      },
      exec,
    );
    assert.equal(badSize.ok, false);
    assert.equal(badSize.error, "ADMISSION_SIZE_FAILED");
    assert.equal(entryCount(), entriesBeforeSize, "size failure must write zero new memory rows");

    // role proposals are also auto-redacted first: they still become proposed admissions (never direct active writes)
    const admissionsBeforeBadRole = admissionCount();
    const badRole = await rememberTool.execute(
      {
        scopeKind: "role",
        scopeId: roleFnId,
        kind: "lesson",
        title: "V29 role 凭证自动脱敏提案",
        body: `role 提案正文携带 token ${credSecret} 同样必须先自动脱敏再进入共享域待拍板提案。`,
      },
      exec,
    );
    assert.equal(badRole.ok, true, `auto-redacted role proposal must succeed: ${JSON.stringify(badRole)}`);
    assert.equal(badRole.status, "proposed", "role proposal must stay proposed for human decision");
    assert.ok(Number(badRole.redactedCount) > 0, `expected role redactedCount > 0, got ${JSON.stringify(badRole)}`);
    assert.equal(admissionCount(), admissionsBeforeBadRole + 1, "auto-redacted role proposal must create one mem_admissions row");
    assert.equal(entryCount(), entriesBeforeSize, "role proposal must still create zero active mem_entries rows");
    const roleCredRow = readMemory((db) =>
      db.prepare("SELECT body FROM mem_admissions WHERE proposal_id = ?").get(badRole.proposalId),
    );
    assert.ok(roleCredRow && typeof roleCredRow.body === "string", "stored mem_admissions row must be readable");
    assert.equal(roleCredRow.body.includes(credSecret), false, "mem_admissions.body must NOT contain plaintext secret");
    assert.ok(roleCredRow.body.includes(redactMarker), "mem_admissions.body must contain redaction marker");

    // role proposals only allow rule/lesson/procedure/preference: artifact must be rejected
    // explicitly (never silently re-typed as lesson), with zero memory rows and zero proposals.
    const entriesBeforeUnsupported = entryCount();
    const admissionsBeforeUnsupported = admissionCount();
    const unsupportedRole = await rememberTool.execute(
      {
        scopeKind: "role",
        scopeId: roleFnId,
        kind: "artifact",
        title: "V29 role 不支持类型拦截",
        body: "artifact 类型属于允许的 AI 记忆类型，但 role 共享域提案仅支持四种类型，必须显式拒绝且不静默改写类型。",
        tags: ["v29"],
      },
      exec,
    );
    assert.equal(unsupportedRole.ok, false, `role artifact must be rejected, got ${JSON.stringify(unsupportedRole)}`);
    assert.equal(unsupportedRole.error, "MEMORY_KIND_UNSUPPORTED_FOR_ROLE");
    assert.ok(String(unsupportedRole.message).includes("artifact"), "rejection message must name the received kind");
    assert.ok(
      String(unsupportedRole.message).includes("rule/lesson/procedure/preference"),
      "rejection message must name the supported role proposal kinds",
    );
    assert.equal(entryCount(), entriesBeforeUnsupported, "unsupported role kind must write zero memory rows");
    assert.equal(admissionCount(), admissionsBeforeUnsupported, "unsupported role kind must not create a mem_admissions row");

    // role proposal via tool never writes memory.written / mem_entries; admission itself is the record
    assert.equal(auditsFor("memory.written", roleRes.proposalId).length, 0, "role proposal id must not receive a memory.written audit");
    console.log("  [4] role proposal boundary + bot/project direct writes + hard gates OK");
  }

  // ── 5. mem_utility real read counting ────────────────────────────────────
  {
    const utilityOf = (entryId) =>
      readMemory((db) => db.prepare("SELECT uses, successes, failures, failure_streak, last_used_at FROM mem_utility WHERE entry_id = ?").get(entryId));
    const u0 = utilityOf(toolWrite.entryId);
    assert.ok(u0, "mem_utility row must exist for the written memory");
    assert.equal(Number(u0.uses), 0);
    assert.equal(u0.last_used_at, null);

    const inj1 = engine.assembleInjectContext({
      botId: bot.botId,
      projectId: null,
      query: "V29UTILITYPROBE",
      maxMemories: 12,
    });
    assert.equal(inj1.ok, true, `assembleInjectContext failed: ${inj1.message ?? ""}`);
    assert.ok(
      inj1.data.injectedMemoryIds.includes(toolWrite.entryId),
      `inject must select the probe memory, got ${JSON.stringify(inj1.data.injectedMemoryIds)}`,
    );
    const u1 = utilityOf(toolWrite.entryId);
    assert.equal(Number(u1.uses), 1, "inject must bump mem_utility.uses 0 -> 1");
    assert.ok(typeof u1.last_used_at === "string" && u1.last_used_at.length > 0, "inject must set last_used_at");
    assert.equal(Number(u1.successes), 0);
    assert.equal(Number(u1.failures), 0);

    const inj2 = engine.assembleInjectContext({
      botId: bot.botId,
      projectId: null,
      query: "V29UTILITYPROBE",
      maxMemories: 12,
    });
    assert.equal(inj2.ok, true);
    const u2 = utilityOf(toolWrite.entryId);
    assert.equal(Number(u2.uses), 2, "second inject must bump mem_utility.uses to 2");

    const searchRes = engine.searchFederated({
      query: "V29UTILITYPROBE",
      caller: "human",
      includeCorpus: false,
      actorId: "owner",
      limit: 10,
    });
    assert.equal(searchRes.ok, true, `searchFederated failed: ${searchRes.message ?? ""}`);
    assert.ok(
      searchRes.data.hits.some((h) => h.source === "memory" && h.id === toolWrite.entryId),
      "searchFederated must return the probe memory",
    );
    const u3 = utilityOf(toolWrite.entryId);
    assert.equal(Number(u3.uses), 3, "search_hit must bump mem_utility.uses 2 -> 3");
    const searchAccess = readMemory((db) =>
      db.prepare("SELECT count(*) AS n FROM mem_access WHERE entry_id = ? AND action = 'search_hit'").get(toolWrite.entryId),
    );
    assert.ok(Number(searchAccess.n) >= 1, "search_hit mem_access row must exist");
    assert.equal(Number(u3.successes), 0);
    assert.equal(Number(u3.failures), 0);
    console.log("  [5] mem_utility inject/search_hit uses 0 -> 1 -> 2 -> 3 OK");
  }

  // ── 6. mem_admissions.gates_json snapshots ───────────────────────────────
  {
    const cold = engine.proposeEvolutionItem({
      scopeId: "v29-记忆门冷启动域",
      kind: "lesson",
      title: "V29记忆准入四门快照冷启动",
      body: "记忆准入四门快照验证正文：先在真实数据上核对结构与体量门，再如实记录回放与不回归状态，未运行不得伪报通过。",
      proposedBy: "worker:v29-memory-closure",
      proposerKind: "worker",
      autoPreflight: true,
    });
    assert.equal(cold.ok, true);
    assert.equal(cold.data.readyState, "ready");
    const coldSnap = gatesOf(cold.data.proposalId);
    for (const key of ["structure", "size", "replay", "no_regression", "overall"]) {
      assert.ok(Object.prototype.hasOwnProperty.call(coldSnap.gates, key), `gates_json must include ${key}`);
    }
    assert.equal(coldSnap.gates.structure.status, "pass");
    assert.equal(coldSnap.gates.size.status, "pass");
    assert.equal(coldSnap.gates.replay.status, "not_run");
    assert.equal(coldSnap.gates.replay.method, "deterministic_text_contract_replay");
    assert.ok(String(coldSnap.gates.replay.detail).includes("冷启动"));
    assert.equal(coldSnap.gates.no_regression.status, "not_run");
    assert.ok(String(coldSnap.gates.no_regression.detail).includes("记忆准入不适用函数执行基线"));
    assert.equal(coldSnap.gates.overall, "not_run");
    assert.equal(coldSnap.preflight.passed, true);
    assert.equal(coldSnap.row.ready_state, "ready");

    // P0-08 pre-persistence redaction: credential-shaped content is redacted before gates →
    // the cleaned text reaches preflight and the stored body keeps no plaintext credential.
    const cred = engine.proposeEvolutionItem({
      scopeId: "v29-记忆门凭证拦截域",
      kind: "lesson",
      title: "V29记忆准入凭证形态拦截",
      body: "这是一条准备进入准入预检的正文，其中出现 token sk-ABCDEFGH12345678 凭证样式片段，应被结构门拦截。",
      proposedBy: "worker:v29-memory-closure",
      proposerKind: "worker",
      autoPreflight: true,
    });
    assert.equal(cred.ok, true);
    assert.equal(cred.data.readyState, "ready");
    assert.ok(Number(cred.data.redactedCount) > 0, "credential body must be redacted before gates");
    const credSnap = gatesOf(cred.data.proposalId);
    assert.equal(credSnap.gates.structure.status, "pass");
    assert.equal(credSnap.gates.replay.status, "not_run");
    assert.equal(credSnap.preflight.passed, true);
    assert.equal(credSnap.row.ready_state, "ready");
    const credBody = String(readMemory((db) => db.prepare("SELECT body FROM mem_admissions WHERE proposal_id = ?").get(cred.data.proposalId)?.body ?? ""));
    assert.equal(credBody.includes("sk-" + "ABCDEFGH"), false, "stored proposal body must not contain plaintext credential");
    assert.ok(credBody.includes("已脱敏"), "stored proposal body must contain redaction marker");

    // Linked-function replay: golden match -> pass; violated negative case -> fail
    const replayFn = engine.createFunction(
      {
        slug: "v29-memory-replay-fn",
        name: "V29记忆回放契约职能",
        summary: "验证记忆准入 replay 门映射到 active 案例的确定性文本契约",
      },
      "owner",
    );
    assert.equal(replayFn.ok, true, `replay function create failed: ${replayFn.message ?? ""}`);
    const addGolden = engine.addFunctionCase(
      replayFn.data.functionId,
      {
        kind: "golden",
        sourceKind: "manual",
        title: "构建指纹核对",
        expectedBehavior: "发布前核对构建指纹与源码哈希",
      },
      "owner",
    );
    assert.equal(addGolden.ok, true, `add golden case failed: ${addGolden.message ?? ""}`);
    const passProp = engine.proposeEvolutionItem({
      scopeId: "v29-memory-replay-fn",
      kind: "lesson",
      title: "V29记忆回放通过探针",
      body: "发布前核对构建指纹与源码哈希，确认一致后再继续发布流程。",
      proposedBy: "worker:v29-memory-closure",
      proposerKind: "worker",
      autoPreflight: true,
    });
    assert.equal(passProp.ok, true);
    const passSnap = gatesOf(passProp.data.proposalId);
    assert.equal(passSnap.gates.replay.status, "pass", `replay gate should pass: ${JSON.stringify(passSnap.gates.replay)}`);
    assert.equal(passSnap.gates.replay.method, "deterministic_text_contract_replay");
    assert.equal(passSnap.gates.replay.command, "memory_preflight_text_contract");
    assert.equal(passSnap.gates.replay.exit_code, 0);
    assert.equal(passSnap.gates.no_regression.status, "not_run");
    assert.equal(passSnap.gates.overall, "not_run", "overall stays honest because no_regression is not_run");

    const addNegative = engine.addFunctionCase(
      replayFn.data.functionId,
      {
        kind: "negative",
        sourceKind: "manual",
        title: "跳过构建检查反例",
        expectedBehavior: "发布前核对构建指纹与源码哈希",
        avoidBehavior: "跳过构建检查直接发布",
      },
      "owner",
    );
    assert.equal(addNegative.ok, true, `add negative case failed: ${addNegative.message ?? ""}`);
    const failProp = engine.proposeEvolutionItem({
      scopeId: "v29-memory-replay-fn",
      kind: "lesson",
      title: "V29记忆回放反例违背探针",
      body: "为了赶时间可以跳过构建检查直接发布，不需要再核对。",
      proposedBy: "worker:v29-memory-closure",
      proposerKind: "worker",
      autoPreflight: true,
    });
    assert.equal(failProp.ok, true);
    const failSnap = gatesOf(failProp.data.proposalId);
    assert.equal(failSnap.gates.replay.status, "fail", `replay gate should fail on violated negative case: ${JSON.stringify(failSnap.gates.replay)}`);
    assert.ok(String(failSnap.gates.replay.detail ?? "").includes("未通过反例契约"));
    assert.equal(failSnap.preflight.passed, false);
    assert.notEqual(failSnap.row.ready_state, "ready");
    console.log("  [6] gates_json cold-start / credential fail / replay pass+fail OK");
  }

  // ── 7. memory_consolidate maxTokens + concise system prompt ───────────────
  {
    const runnerSrc = readFileSync(join(PLUGIN_DIR, "src", "app", "analysis-runner.ts"), "utf8");
    const handlerIdx = runnerSrc.indexOf('groupKind: "memory_consolidate"');
    assert.ok(handlerIdx >= 0, "memory_consolidate handler must exist in analysis-runner.ts");
    const handlerSlice = runnerSrc.slice(handlerIdx, handlerIdx + 3000);
    const mt = handlerSlice.match(/maxTokens:\s*(\d+)/);
    assert.ok(mt, "memory_consolidate buildPrompt must declare maxTokens");
    assert.ok(Number(mt[1]) >= 8192, `memory_consolidate maxTokens must be >= 8192, got ${mt[1]}`);
    assert.ok(runnerSrc.includes("输出必须为严格精简 JSON"), "system prompt must require concise JSON output");
    assert.ok(runnerSrc.includes("proposals 最多 8 条"), "system prompt must cap proposals at 8");
    assert.ok(runnerSrc.includes("每条 body ≤ 600 字"), "system prompt must cap proposal body at 600 chars");
    assert.ok(runnerSrc.includes("functionProposals 最多 3 条"), "system prompt must cap functionProposals at 3");
    assert.ok(runnerSrc.includes("每条 body ≤ 800 字"), "system prompt must cap functionProposal body at 800 chars");
    console.log("  [7] memory_consolidate maxTokens=8192 + concise prompt requirements OK");
  }

  // ── 8. BUG-R10: inject fairness across scopes (quota floors, spillover, isolation, random matrix)
  {
    const countScopes = (ids, sets) => ({
      bot: ids.filter((id) => sets.bot.has(id)).length,
      session: ids.filter((id) => sets.session.has(id)).length,
      project: ids.filter((id) => sets.project.has(id)).length,
    });
    const writeVisible = (input, set) => {
      const res = engine.writeMemory(input);
      assert.equal(res.ok, true, `seed memory failed: ${res.code ?? ""} ${res.message ?? ""}`);
      set.add(res.data.entry.entryId);
      return res.data.entry;
    };

    // Fixed fixture mirroring the audit reproduction: BOT owns 10 memories, default maxMemories=5.
    const caseBot = engine.createBot({ name: "O03配额固定BOT" }, "owner");
    assert.equal(caseBot.ok, true);
    const caseProj = engine.createProject({ name: "O03配额固定项目", type: "code" }, "owner");
    assert.equal(caseProj.ok, true);
    const fixedProjectId = caseProj.data.projectId;
    const caseSess = engine.upsertSession({
      host: "dsh",
      sessionId: "o03-quota-fixed-session",
      botId: caseBot.data.botId,
      projectId: fixedProjectId,
    });
    assert.equal(caseSess.ok, true);
    const fixedSets = { bot: new Set(), session: new Set(), project: new Set(), hidden: new Set() };
    for (let i = 0; i < 10; i += 1) {
      writeVisible({
        botId: caseBot.data.botId,
        kind: "lesson",
        title: `O03固定BOT记忆${i}`,
        body: `o03quota 固定测试 BOT 自身记忆 ${i}`,
        aiVisible: true,
        createdByKind: "bot",
        createdById: caseBot.data.botId,
      }, fixedSets.bot);
    }
    for (let i = 0; i < 3; i += 1) {
      writeVisible({
        scopeKind: "session",
        scopeId: caseSess.data.sessionUid,
        botId: caseBot.data.botId,
        kind: "episode",
        title: `O03固定会话记忆${i}`,
        body: `o03quota 固定测试 会话记忆 ${i}`,
        aiVisible: true,
        createdByKind: "bot",
        createdById: caseBot.data.botId,
      }, fixedSets.session);
    }
    for (let i = 0; i < 8; i += 1) {
      writeVisible({
        scopeKind: "project",
        scopeId: fixedProjectId,
        kind: "lesson",
        title: `O03固定项目记忆${i}`,
        body: `o03quota 固定测试 项目记忆 ${i}`,
        aiVisible: true,
        createdByKind: "human",
        createdById: "owner",
      }, fixedSets.project);
    }
    writeVisible({
      scopeKind: "project",
      scopeId: fixedProjectId,
      kind: "fact",
      title: "O03固定私密项目记忆",
      body: "o03quota 私密项目记忆 不可注入",
      aiVisible: false,
      createdByKind: "human",
      createdById: "owner",
    }, fixedSets.hidden);

    for (const query of [undefined, "o03quota"]) {
      const r = engine.assembleInjectContext({
        botId: caseBot.data.botId,
        projectId: fixedProjectId,
        sessionUid: caseSess.data.sessionUid,
        query,
        maxMemories: 5,
        recordAccess: false,
      });
      assert.equal(r.ok, true, `fixed ${query ?? "empty"} inject failed: ${r.message ?? ""}`);
      const ids = r.data.injectedMemoryIds;
      assert.equal(ids.length, 5, `total budget must be exactly 5: ${JSON.stringify(ids)}`);
      assert.equal(new Set(ids).size, ids.length, "no duplicate injected ids");
      assert.deepEqual(
        countScopes(ids, fixedSets),
        { bot: 2, session: 1, project: 2 },
        `default quota (${query ?? "empty"}) must be project2/session1/bot2`,
      );
      assert.equal(ids.some((id) => fixedSets.hidden.has(id)), false, "ai_visible=0 memory must never be injected");
      assert.ok(r.data.dynamicContext.includes("O03固定项目记忆"), "project memory must reach the dynamic prompt");
      assert.ok(r.data.dynamicContext.includes("O03固定会话记忆"), "session memory must reach the dynamic prompt");
    }

    // Tiny budgets: total never exceeds the budget, project/session are prioritized over bot.
    const edgeExpected = [
      [1, { bot: 0, session: 0, project: 1 }],
      [2, { bot: 0, session: 1, project: 1 }],
      [3, { bot: 1, session: 1, project: 1 }],
      [4, { bot: 1, session: 1, project: 2 }],
    ];
    for (const [budget, expected] of edgeExpected) {
      const r = engine.assembleInjectContext({
        botId: caseBot.data.botId,
        projectId: fixedProjectId,
        sessionUid: caseSess.data.sessionUid,
        maxMemories: budget,
        recordAccess: false,
      });
      assert.equal(r.ok, true);
      assert.equal(r.data.injectedMemoryIds.length, budget, `budget ${budget} must be fully spent`);
      assert.deepEqual(countScopes(r.data.injectedMemoryIds, fixedSets), expected, `budget ${budget} quota`);
    }
    for (const budget of [6, 8, 12]) {
      const r = engine.assembleInjectContext({
        botId: caseBot.data.botId,
        projectId: fixedProjectId,
        sessionUid: caseSess.data.sessionUid,
        maxMemories: budget,
        recordAccess: false,
      });
      assert.equal(r.ok, true);
      const counts = countScopes(r.data.injectedMemoryIds, fixedSets);
      assert.equal(r.data.injectedMemoryIds.length, budget, `budget ${budget} must be fully spent`);
      assert.ok(counts.project >= 2 && counts.session >= 1 && counts.bot >= 1, `budget ${budget} floors: ${JSON.stringify(counts)}`);
    }

    // Negative scope guards: bot-only / missing projectId / missing sessionUid never leak the others.
    const botOnly = engine.assembleInjectContext({
      botId: caseBot.data.botId,
      projectId: fixedProjectId,
      sessionUid: caseSess.data.sessionUid,
      mode: "bot-only",
      maxMemories: 5,
      recordAccess: false,
    });
    assert.equal(botOnly.ok, true);
    assert.equal(botOnly.data.injectedMemoryIds.length, 5);
    assert.ok(botOnly.data.injectedMemoryIds.every((id) => fixedSets.bot.has(id)), "bot-only must inject only BOT-scope rows");
    const noProject = engine.assembleInjectContext({
      botId: caseBot.data.botId,
      projectId: null,
      sessionUid: caseSess.data.sessionUid,
      maxMemories: 5,
      recordAccess: false,
    });
    assert.equal(noProject.ok, true);
    assert.ok(noProject.data.injectedMemoryIds.every((id) => fixedSets.bot.has(id) || fixedSets.session.has(id)), "no projectId => zero project memories");
    assert.ok(noProject.data.injectedMemoryIds.some((id) => fixedSets.session.has(id)), "session floor survives without projectId");
    assert.equal(noProject.data.dynamicContext.includes("O03固定项目记忆"), false);
    const noSession = engine.assembleInjectContext({
      botId: caseBot.data.botId,
      projectId: fixedProjectId,
      sessionUid: null,
      maxMemories: 5,
      recordAccess: false,
    });
    assert.equal(noSession.ok, true);
    assert.ok(noSession.data.injectedMemoryIds.every((id) => fixedSets.bot.has(id) || fixedSets.project.has(id)), "no sessionUid => zero session memories");
    assert.ok(noSession.data.injectedMemoryIds.some((id) => fixedSets.project.has(id)), "project floor survives without sessionUid");
    const otherBot = engine.createBot({ name: "O03配额旁观BOT" }, "owner");
    assert.equal(otherBot.ok, true);
    for (const query of [undefined, "o03quota"]) {
      const otherView = engine.assembleInjectContext({
        botId: otherBot.data.botId,
        query,
        maxMemories: 5,
        recordAccess: false,
      });
      assert.equal(otherView.ok, true);
      assert.equal(otherView.data.injectedMemoryIds.length, 0, "unrelated BOT must see none of the fixed fixture's memories");
    }

    // Seeded randomized matrix: zero-rich and bot-heavy populations across the three scopes.
    let seed = 0x03c0ffee;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const randInt = (lo, hi) => lo + Math.floor(nextRand() * (hi - lo + 1));
    const matrix = [
      { nBot: 10, nSession: 2, nProject: 5, maxMem: 5 },
      { nBot: 12, nSession: 0, nProject: 3, maxMem: 5 },
      { nBot: 12, nSession: 3, nProject: 0, maxMem: 5 },
      { nBot: 0, nSession: 2, nProject: 4, maxMem: 5 },
      { nBot: 6, nSession: 0, nProject: 0, maxMem: 5 },
      { nBot: 0, nSession: 0, nProject: 3, maxMem: 5 },
      { nBot: 1, nSession: 1, nProject: 1, maxMem: 5 },
      ...Array.from({ length: 8 }, () => ({
        nBot: randInt(0, 12),
        nSession: randInt(0, 4),
        nProject: randInt(0, 7),
        maxMem: randInt(5, 12),
      })),
    ];
    for (let c = 0; c < matrix.length; c += 1) {
      const { nBot, nSession, nProject, maxMem } = matrix[c];
      const token = `o03rand${c}tok`;
      const b = engine.createBot({ name: `O03随机配额BOT${c}` }, "owner");
      assert.equal(b.ok, true);
      const p = engine.createProject({ name: `O03随机配额项目${c}`, type: "code" }, "owner");
      assert.equal(p.ok, true);
      const s = engine.upsertSession({
        host: "dsh",
        sessionId: `o03-random-session-${c}`,
        botId: b.data.botId,
        projectId: p.data.projectId,
      });
      assert.equal(s.ok, true);
      const sets = { bot: new Set(), session: new Set(), project: new Set() };
      for (let i = 0; i < nBot; i += 1) {
        writeVisible({
          botId: b.data.botId,
          kind: "lesson",
          title: `O03随机BOT记忆${c}-${i}`,
          body: `${token} bot ${i}`,
          aiVisible: true,
          createdByKind: "bot",
          createdById: b.data.botId,
        }, sets.bot);
      }
      for (let i = 0; i < nSession; i += 1) {
        writeVisible({
          scopeKind: "session",
          scopeId: s.data.sessionUid,
          botId: b.data.botId,
          kind: "episode",
          title: `O03随机会话记忆${c}-${i}`,
          body: `${token} session ${i}`,
          aiVisible: true,
          createdByKind: "bot",
          createdById: b.data.botId,
        }, sets.session);
      }
      for (let i = 0; i < nProject; i += 1) {
        writeVisible({
          scopeKind: "project",
          scopeId: p.data.projectId,
          kind: "fact",
          title: `O03随机项目记忆${c}-${i}`,
          body: `${token} project ${i}`,
          aiVisible: true,
          createdByKind: "human",
          createdById: "owner",
        }, sets.project);
      }
      const activeKinds = [nBot, nSession, nProject].filter((n) => n > 0).length;
      const expectedTotal = Math.min(maxMem, nBot + nSession + nProject);
      for (const query of [undefined, token]) {
        const r = engine.assembleInjectContext({
          botId: b.data.botId,
          projectId: p.data.projectId,
          sessionUid: s.data.sessionUid,
          query,
          maxMemories: maxMem,
          recordAccess: false,
        });
        assert.equal(r.ok, true, `case ${c} ${query ?? "empty"} inject failed: ${r.message ?? ""}`);
        const ids = r.data.injectedMemoryIds;
        const counts = countScopes(ids, sets);
        const label = `case#${c} counts=${JSON.stringify({ nBot, nSession, nProject, maxMem })} query=${query ?? "empty"}`;
        assert.ok(ids.length <= maxMem, `${label}: total ${ids.length} exceeds maxMem ${maxMem}`);
        assert.equal(ids.length, expectedTotal, `${label}: total budget not fully used`);
        assert.equal(new Set(ids).size, ids.length, `${label}: duplicate ids`);
        assert.equal(counts.bot + counts.session + counts.project, ids.length, `${label}: foreign-scope leak`);
        if (maxMem >= activeKinds) {
          if (nBot > 0) assert.ok(counts.bot >= 1, `${label}: bot floor starved`);
          if (nSession > 0) assert.ok(counts.session >= 1, `${label}: session floor starved`);
          if (nProject > 0) assert.ok(counts.project >= 1, `${label}: project floor starved`);
        }
        assert.equal(counts.bot <= nBot && counts.session <= nSession && counts.project <= nProject, true, `${label}: count overflow`);
      }
    }
    console.log("  [8] inject quota fairness: default project2/session1/bot2, spillover, scope guards & seeded random matrix OK");
  }

  console.log("verify-v29-memory-closure PASS (8/8 sections; temp dir, four-cell audits, role proposals, mem_utility, gates_json, consolidate limits, inject fairness)");
} catch (err) {
  exitCode = 1;
  console.error("verify-v29-memory-closure FAIL:", err);
} finally {
  try {
    if (typeof handle.disposeAsync === "function") await handle.disposeAsync();
    else if (typeof handle.dispose === "function") handle.dispose();
  } catch {
    /* ignore */
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 });
  } catch {
    /* ignore */
  }
}

process.exit(exitCode);
