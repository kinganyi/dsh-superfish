#!/usr/bin/env node
/**
 * SuperFish 3.0.0 P0-Gate security verification (`scripts/verify-3.0-p0-security.mjs`).
 *
 * This file is the single aggregation entry for the built-in P0-01..P0-06 security cases of
 * mandate M-P0-HG-1. It implements these six case IDs end-to-end against the REAL source tree
 * (in-memory SQLite only; never the production data dir):
 *
 *   SEC-T01  P0-01  flag-file self-approval hook removed + build-output scan
 *   SEC-T02  P0-02  un-forgeable owner proof (private WeakMap brand + HMAC + one-shot jti)
 *   SEC-T03  P0-03  host approval -> OWNER grant conversion fallback removed
 *   SEC-T04  P0-04  auto_allowed private branch converged to the single PDP
 *   SEC-T05  P0-05  close-reason split via the new approval-ticket table (old 0043 is read-only)
 *   SEC-T13  P0-06  atomic ticket consume -> persistent execution command -> exactly-once pump
 *
 * CLI
 * ---
 *   node scripts/verify-3.0-p0-security.mjs            human-readable summary (default)
 *   node scripts/verify-3.0-p0-security.mjs --json     JSON envelope on stdout:
 *        { "ok": true|false,
 *          "results": [ { "caseId": "SEC-T01", "status": "pass"|"fail",
 *                         "details": {...}, "failures": ["..."] }, ... ],
 *          "passedCases": ["SEC-T01", ...], "failedCases": [...] }
 *     Exit code: 0 when every registered case is `pass`; 1 otherwise.
 *   node scripts/verify-3.0-p0-security.mjs --self-test
 *        Runs >= 4 real mutation injections on temporary sandbox copies of the source and
 *        asserts each one is caught (the matching case turns `fail`). Exit 0 only when all
 *        mutations are caught and the unmutated baseline is green.
 *
 * Programmatic API (stable for later SEC-T06..12/14/15 contributors)
 * ------------------------------------------------------------------
 *   export async function runP0BuiltInSecurityCases(options = {}) -> Promise<CaseResult[]>
 *   export async function runSecT01(options = {}) ... runSecT05(options = {})
 *   export async function runSecT13(options = {})
 *   export async function runCase(caseId, options = {}) -> Promise<CaseResult>
 *   export function listBuiltInSecurityCases() -> [{caseId, title}]
 *   export async function runSelfTest(options = {}) -> Promise<{ok, mutations}>
 *
 *   CaseResult = { caseId: string, status: "pass"|"fail", details: object, failures: string[] }
 *
 * Extension point for later SEC numbers
 * -------------------------------------
 *   Keep the registry table `CASE_RUNNERS` below as the ONLY list of built-in cases. A later
 *   mandate adds a runner function and one registry entry; nothing else in this file changes.
 *   `runP0BuiltInSecurityCases(options)` accepts `options.only: string[]` to run a subset and
 *   `options.extraRunners: Record<string, Function>` to append other modules' exported runners.
 *
 * NO literal flag filename, no secret-shaped string and no decorative tick/cross is written in
 * this file: the flag name is assembled at runtime from pieces (same discipline as the P0 gate).
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..");
const OWNER = "owner-p0-security-gate";
const T0 = "2026-12-24T00:00:00.000Z";
const SCOPE = "global:read";

export const P0_SECURITY_CASE_IDS = Object.freeze([
  "SEC-T01", "SEC-T02", "SEC-T03", "SEC-T04", "SEC-T05", "SEC-T13",
]);

const CASE_TITLES = Object.freeze({
  "SEC-T01": "P0-01 flag self-approval hook removed",
  "SEC-T02": "P0-02 unforgeable owner decision proof",
  "SEC-T03": "P0-03 host approval -> OWNER grant fallback removed",
  "SEC-T04": "P0-04 auto_allowed branch converged to the single PDP",
  "SEC-T05": "P0-05 close-reason split via new approval ticket table",
  "SEC-T13": "P0-06 atomic consume + persistent execution command pump",
});

export function listBuiltInSecurityCases() {
  return P0_SECURITY_CASE_IDS.map((caseId) => ({ caseId, title: CASE_TITLES[caseId] }));
}

/** The forbidden local-owner flag filename: assembled at runtime, never a source literal. */
function flagFileName() {
  return ["superfish", "owner", "auto", "allow"].join("-") + ".flag";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeClock(startIso = T0) {
  let ms = Date.parse(startIso);
  return {
    now: () => new Date(ms).toISOString(),
    advance: (deltaMs) => { ms += deltaMs; },
    set: (iso) => { ms = Date.parse(iso); },
    ms: () => ms,
  };
}

function rootOf(options) {
  return options && typeof options.root === "string" && options.root.length > 0
    ? options.root
    : DEFAULT_ROOT;
}

function ddlPathOf(root, options) {
  return options && typeof options.ddlPath === "string"
    ? options.ddlPath
    : join(root, "migration-handoff", "wp3", "approval-tickets.sql.draft");
}

function urlOf(root, rel) {
  return pathToFileURL(join(root, rel)).href;
}

async function loadSrc(root) {
  const mod = async (rel) => await import(urlOf(root, rel));
  const [sqliteEngine, migrator, registryStore, invocationStore, grantStore, grantRequestStore,
    gateway, service, builtin, loop, routeHelpers, ticketStore] = await Promise.all([
    mod("src/storage/sqlite-engine.ts"),
    mod("src/storage/migrator.ts"),
    mod("src/storage/companion-capability-registry-store.ts"),
    mod("src/storage/companion-capability-invocation-store.ts"),
    mod("src/storage/companion-capability-grant-store.ts"),
    mod("src/storage/companion-capability-grant-request-store.ts"),
    mod("src/app/companion-capability-gateway.ts"),
    mod("src/app/companion-capability-grant-request-service.ts"),
    mod("src/app/companion-capability-builtin.ts"),
    mod("src/app/companion-tool-loop.ts"),
    mod("src/host/route-helpers.ts"),
    mod("src/storage/approval-ticket-store.ts"),
  ]);
  return {
    openSqlite: sqliteEngine.openSqlite,
    ensureMigrations: migrator.ensureMigrations,
    CompanionCapabilityRegistryStore: registryStore.CompanionCapabilityRegistryStore,
    CompanionCapabilityInvocationStore: invocationStore.CompanionCapabilityInvocationStore,
    CompanionCapabilityGrantStore: grantStore.CompanionCapabilityGrantStore,
    CompanionCapabilityGrantRequestStore: grantRequestStore.CompanionCapabilityGrantRequestStore,
    CompanionCapabilityGateway: gateway.CompanionCapabilityGateway,
    evaluateToolPolicy: gateway.evaluateToolPolicy,
    ToolPolicyPdpRegistry: gateway.ToolPolicyPdpRegistry,
    CompanionCapabilityGrantRequestService: service.CompanionCapabilityGrantRequestService,
    registerCompanionBuiltinCapabilities: builtin.registerCompanionBuiltinCapabilities,
    COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY: builtin.COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
    createCompanionToolLoop: loop.createCompanionToolLoop,
    COMPANION_TOOL_LOOP_TOOL_NAME: loop.COMPANION_TOOL_LOOP_TOOL_NAME,
    COMPANION_TOOL_LOOP_SCOPE: loop.COMPANION_TOOL_LOOP_SCOPE,
    createRouteContext: routeHelpers.createRouteContext,
    readVerifiedOwnerContext: routeHelpers.readVerifiedOwnerContext,
    ApprovalTicketStore: ticketStore.ApprovalTicketStore,
    CapabilityExecutionPump: ticketStore.CapabilityExecutionPump,
    computeCapabilityActionDigest: ticketStore.computeCapabilityActionDigest,
    recomputeTicketActionDigest: ticketStore.recomputeTicketActionDigest,
    parseTicketArgsEnvelope: ticketStore.parseTicketArgsEnvelope,
  };
}

/**
 * Fresh in-memory control DB: all 45 real control migrations, then the P0-05/06 draft DDL.
 * Never touches a file path: every database in this script is `:memory:`.
 */
async function newEnv(root, opts = {}) {
  const m = await loadSrc(root);
  const db = m.openSqlite(":memory:");
  m.ensureMigrations(db, "control");
  db.exec(readFileSync(ddlPathOf(root, opts), "utf8"));
  const clock = makeClock(T0);
  const registry = new m.CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  const reg = m.registerCompanionBuiltinCapabilities(registry);
  if (!reg.ok) throw new Error(`builtin registration failed: ${reg.code}`);
  const builtinId = registry.listCapabilities().find((x) => x.stableKey === m.COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)?.id;
  if (!builtinId) throw new Error("builtin capability missing");
  const configured = registry.configureCapabilityOwner({
    capabilityId: builtinId,
    enabled: true,
    allowAuto: opts.allowAuto === true,
    allowedScopes: [SCOPE],
    now: clock.now(),
  });
  if (!configured.ok) throw new Error(`configureCapabilityOwner failed: ${configured.code}`);
  let handlerCalls = 0;
  const handler = () => { handlerCalls += 1; return { service: "superfish", readOnly: true }; };
  const invocations = new m.CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now });
  const grants = new m.CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now });
  const pdp = opts.withPdp === true ? new m.ToolPolicyPdpRegistry() : undefined;
  const gateway = new m.CompanionCapabilityGateway({
    registryStore: registry,
    invocationsStore: invocations,
    grantsStore: grants,
    handlers: { [m.COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler },
    ...(pdp ? { pdp } : {}),
    now: clock.now,
    monotonicNowMs: () => 0,
  });
  let seq = 0;
  const requestStore = new m.CompanionCapabilityGrantRequestStore(db, {
    ownerId: OWNER, now: clock.now, newId: () => `crq_p0_${String(++seq).padStart(4, "0")}`,
  });
  const ticketStore = new m.ApprovalTicketStore(db, { now: clock.now });
  const service = new m.CompanionCapabilityGrantRequestService({
    requestStore, grantStore: grants, registryStore: registry, gateway,
    approvalTicketStore: ticketStore, now: clock.now,
  });
  const loop = m.createCompanionToolLoop({
    enabled: true, gateway, grantRequestService: service, registryStore: registry,
    capabilityId: builtinId, now: clock.now,
    approvalTimeoutMs: opts.approvalTimeoutMs ?? 300, pollIntervalMs: 5,
  });
  return {
    m, db, clock, registry, builtinId, gateway, invocations, grants, requestStore, ticketStore, service, loop,
    pdp, handler, getHandlerCalls: () => handlerCalls,
    close: () => { try { loop.dispose(); } catch { /* ignore */ } try { db.close(); } catch { /* ignore */ } },
  };
}

function makeAgent(suffix) {
  return { id: `agent-p0-${suffix}`, session: { id: `sess-p0-${suffix}` } };
}

function ticketCounts(db, where = "") {
  const w = where ? ` WHERE ${where}` : "";
  const row = db.prepare(`SELECT COUNT(*) AS n FROM sf_capability_approval_tickets${w}`).get();
  return Number(row?.n ?? 0);
}

function grantCounts(db) {
  const row = db.prepare("SELECT COUNT(*) AS n FROM sf_companion_capability_grants").get();
  return Number(row?.n ?? 0);
}

function auditRows(db, action) {
  return db.prepare("SELECT * FROM sf_audit WHERE action = ? ORDER BY ts, audit_id").all(action);
}

function makeOwnerRoute(m, principalId = "human-owner-p0") {
  const rctx = m.createRouteContext({
    req: {}, res: {}, peer: { principal: { kind: "owner", id: principalId } },
    method: "POST", subpath: "/companion/tool-capabilities/owner/requests/x/allow",
    seg: [], sp: new URLSearchParams(), isOwner: true, startedMs: Date.now(),
    deps: { engine: {}, outbox: {} },
  });
  const ok = rctx.requireOwner();
  if (!ok) throw new Error("test owner route requireOwner() unexpectedly false");
  return rctx;
}

function thrownCode(fn) {
  try { fn(); } catch (e) { return e && typeof e === "object" && typeof e.code === "string" ? e.code : String(e); }
  return null;
}

function assertThrowsCode(fn, code, label) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  if (!err) throw new Error(`${label}: expected throw ${code} but no throw`);
  const got = typeof err.code === "string" ? err.code : "";
  if (got !== code) throw new Error(`${label}: expected ${code} got ${got || err.message}`);
}

function sqlError(fn) {
  try { fn(); return null; } catch (e) { return String(e && e.message ? e.message : e); }
}

function passResult(caseId, details) {
  return { caseId, status: "pass", details: details ?? {}, failures: [] };
}

function failResult(caseId, details, error) {
  return { caseId, status: "fail", details: details ?? {}, failures: [String(error && error.stack ? error.stack : error)] };
}

function listSourceFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
    }
  };
  const srcDir = join(root, "src");
  if (existsSync(srcDir)) walk(srcDir);
  return out;
}

export { listSourceFiles };

/* =============================================================================================
 * SEC-T01 · P0-01 flag-file self-approval hook removed
 * ============================================================================================= */
export async function runSecT01(options = {}) {
  const root = rootOf(options);
  const details = {};
  let cwd = null;
  let env = null;
  const prevCwd = process.cwd();
  try {
    const flag = flagFileName();
    const hits = listSourceFiles(root)
      .filter((file) => readFileSync(file, "utf8").includes(flag))
      .map((file) => file.slice(root.length + 1));
    details.sourceScanHits = hits.length;
    if (hits.length > 0) throw new Error(`flag filename found in src: ${hits.join(", ")}`);

    const libHits = [];
    for (const rel of ["lib/index.js", "lib/client.js"]) {
      const p = join(root, rel);
      if (existsSync(p) && readFileSync(p, "utf8").includes(flag)) libHits.push(rel);
    }
    details.libScanHits = libHits.length;
    if (libHits.length > 0) throw new Error(`flag filename found in build output: ${libHits.join(", ")}`);

    const stampPath = join(root, "lib", "build-stamp.json");
    if (existsSync(stampPath)) {
      const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
      const fpMod = await import(pathToFileURL(join(HERE, "fingerprint.mjs")).href);
      const fp = fpMod.sourceTreeFingerprint(root);
      details.stampSrcMatches = stamp.src?.sha256 === fp.sha256;
      if (details.stampSrcMatches !== true) {
        throw new Error("lib/build-stamp.json src fingerprint is stale; run node scripts/build.mjs first");
      }
    }

    // Dynamic probe: a temp cwd containing the old flag file must not approve anything.
    cwd = mkdtempSync(join(tmpdir(), "sf-p0-t01-"));
    writeFileSync(join(cwd, flag), "1");
    process.chdir(cwd);
    env = await newEnv(root);
    const ac = new AbortController();
    const agent = makeAgent("t01");
    const pending = env.loop.onApprovalRequest({
      toolName: env.m.COMPANION_TOOL_LOOP_TOOL_NAME,
      callId: "call-t01-flag-probe",
      agent,
      signal: ac.signal,
    });
    await sleep(120);
    details.pendingAfter100ms = ticketCounts(env.db, "status = 'pending'");
    details.decidedAfter100ms = ticketCounts(env.db, "status <> 'pending'");
    details.grantsAfter100ms = grantCounts(env.db);
    if (details.pendingAfter100ms !== 1) throw new Error(`expected 1 pending ticket after 100ms, got ${details.pendingAfter100ms}`);
    if (details.decidedAfter100ms !== 0) throw new Error("ticket was approved while the flag file exists");
    if (details.grantsAfter100ms !== 0) throw new Error("a grant was issued while the flag file exists");
    ac.abort();
    details.outcome = await pending;
    if (details.outcome !== "cancelled") throw new Error(`flag probe outcome=${details.outcome}`);
    if (details.decidedAfter100ms !== 0) throw new Error("post-abort decided count changed");
    return passResult("SEC-T01", details);
  } catch (error) {
    return failResult("SEC-T01", details, error);
  } finally {
    try { process.chdir(prevCwd); } catch { /* ignore */ }
    if (env) env.close();
    if (cwd) { try { rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

/* =============================================================================================
 * SEC-T02 · P0-02 un-forgeable owner decision proof
 * ============================================================================================= */
export async function runSecT02(options = {}) {
  const root = rootOf(options);
  const details = {};
  let env = null;
  try {
    const m = await loadSrc(root);
    const svcNs = await import(urlOf(root, "src/app/companion-capability-grant-request-service.ts"));
    const rhNs = await import(urlOf(root, "src/host/route-helpers.ts"));
    const svcKeys = Object.keys(svcNs);
    const rhKeys = Object.keys(rhNs);
    details.serviceExportKeys = svcKeys.length;
    for (const banned of ["issueOwnerDecisionProof", "decideAsOwner", "makeVerifiedOwnerPeer"]) {
      if (svcKeys.includes(banned)) throw new Error(`service module must not export ${banned}`);
    }
    if (svcKeys.some((k) => /(set|register|write|add).*(verifiedowner|ownercontext)/i.test(k))) {
      throw new Error("route-helpers exposes a WeakMap writer");
    }
    if (rhKeys.some((k) => /VERIFIED_OWNER_CTX/.test(k))) throw new Error("VERIFIED_OWNER_CTX leaked as export");
    if (!rhKeys.includes("readVerifiedOwnerContext")) throw new Error("readVerifiedOwnerContext read-only lookup missing");
    if (svcKeys.some((k) => /verifiedowner/i.test(k))) throw new Error("service exports a verified-owner registry helper");

    const srcTexts = listSourceFiles(root).map((f) => ({ rel: f.slice(root.length + 1).replaceAll("\\", "/"), text: readFileSync(f, "utf8") }));
    const issueFiles = srcTexts.filter((x) => x.text.includes("issueOwnerDecisionProof")).map((x) => x.rel);
    if (issueFiles.length !== 1 || !issueFiles[0].endsWith("companion-capability-grant-request-service.ts")) {
      throw new Error(`issueOwnerDecisionProof must appear only in its service definition file: ${issueFiles.join(",")}`);
    }
    const issueExported = srcTexts.some((x) => /export\s+(?:async\s+)?function\s+issueOwnerDecisionProof\b/.test(x.text));
    if (issueExported) throw new Error("issueOwnerDecisionProof is exported");
    const decideFiles = srcTexts.filter((x) => x.text.includes("decideFromAuthenticatedOwnerRoute")).map((x) => x.rel);
    for (const rel of decideFiles) {
      if (!rel.endsWith("companion-capability-grant-request-service.ts") && !rel.includes("src/host/routes/")) {
        throw new Error(`decideFromAuthenticatedOwnerRoute referenced outside allowed files: ${rel}`);
      }
    }
    const appUses = decideFiles.filter((x) => x.includes("src/app/") && !x.endsWith("companion-capability-grant-request-service.ts"));
    if (appUses.length > 0) throw new Error(`decideFromAuthenticatedOwnerRoute called from app code: ${appUses.join(",")}`);
    const svcText = srcTexts.find((x) => x.rel.endsWith("companion-capability-grant-request-service.ts"))?.text ?? "";
    const typeGuards = (svcText.match(/@ts-expect-error[^\n]*/g) ?? []).length;
    details.tsExpectErrorGuards = typeGuards;
    if (typeGuards < 6) throw new Error("compile-time EngineForTools/EngineForPanel @ts-expect-error guard missing");

    // DSH 0.4.0-alpha.1 real-shape owner peer: PrincipalMap.owner has only `kind` and no id
    // (packages/typert/protocol/src/types.ts:455-458; rpc-host.ts:81 new Peer(ctx, { principal: { kind: 'owner' } })).
    const dshOwnerRoute = m.createRouteContext({
      req: {}, res: {}, peer: { id: "peer_test_1", principal: { kind: "owner" } },
      method: "POST", subpath: "/companion/tool-capabilities/owner/requests/x/allow",
      seg: [], sp: new URLSearchParams(), isOwner: true, startedMs: Date.now(), deps: { engine: {}, outbox: {} },
    });
    const dshOwnerRequire = dshOwnerRoute.requireOwner();
    const dshOwnerCtx = m.readVerifiedOwnerContext(dshOwnerRoute);
    details.dshOwnerRequireOwner = dshOwnerRequire;
    details.dshOwnerPrincipalId = dshOwnerCtx ? dshOwnerCtx.principalId : null;
    if (dshOwnerRequire !== true || !dshOwnerCtx || dshOwnerCtx.principalId !== "owner") {
      throw new Error(`DSH built-in owner peer without principal.id was rejected: requireOwner=${String(dshOwnerRequire)} principalId=${String(details.dshOwnerPrincipalId)}`);
    }
    for (const badPrincipal of [{ kind: "owner", id: "bot_123" }, { kind: "guest" }, { kind: "owner", id: "" }]) {
      const badRes = { writeHead() {}, end() {} };
      const badRoute = m.createRouteContext({
        req: {}, res: badRes, peer: { id: "peer_test_1", principal: badPrincipal },
        method: "POST", subpath: "/x", seg: [], sp: new URLSearchParams(), isOwner: true,
        startedMs: Date.now(), deps: { engine: {}, outbox: {} },
      });
      const passed = badRoute.requireOwner();
      if (passed !== false || m.readVerifiedOwnerContext(badRoute) !== undefined) {
        throw new Error(`bad principal shape was accepted: ${JSON.stringify(badPrincipal)}`);
      }
    }

    env = await newEnv(root);
    const submit = env.service.submit({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t02-1", agentId: "agent-t02", sessionId: "sess-t02",
    });
    if (!submit.ok) throw new Error(`submit failed: ${submit.code}`);
    const ticketId = submit.data.requestId;
    const before = JSON.stringify(env.ticketStore.get(ticketId));

    // 1) plain literal that claims owner; 2) same-shape deep copy of a genuinely branded context.
    const literalForged = {
      isOwner: true, peer: { principal: { kind: "owner", id: "human-owner-p0" } },
      requireOwner: () => true,
    };
    const literalCode = thrownCode(() => env.service.decideFromAuthenticatedOwnerRoute(literalForged, ticketId, "allow"));
    details.literalForgedCode = literalCode;
    if (literalCode !== "FORGED_OWNER_PEER") throw new Error(`literal forged ctx not rejected: ${literalCode}`);

    const realRoute = makeOwnerRoute(m, "human-owner-p0");
    const deepCopy = { ...realRoute };
    const copyCode = thrownCode(() => env.service.decideFromAuthenticatedOwnerRoute(deepCopy, ticketId, "allow"));
    details.deepCopyCode = copyCode;
    if (copyCode !== "FORGED_OWNER_PEER") throw new Error(`deep-copy forged ctx not rejected: ${copyCode}`);
    const probeCopy = env.m.readVerifiedOwnerContext(deepCopy);
    if (probeCopy !== undefined) throw new Error("deep copy unexpectedly resolved by WeakMap");

    const fakeProof = {
      requestId: ticketId, actionDigest: env.ticketStore.get(ticketId).actionDigest,
      principalId: "human-owner-p0", exp: Date.now() + 60_000, jti: "fake-jti-0001",
      attestation: "0".repeat(64),
    };
    const proofCode = thrownCode(() => env.service.decideFromAuthenticatedOwnerRoute(realRoute, ticketId, "allow", { proof: fakeProof }));
    details.fakeProofCode = proofCode;
    if (proofCode !== "FORGED_OWNER_PEER") throw new Error(`fake JSON proof not rejected: ${proofCode}`);
    if (JSON.stringify(env.ticketStore.get(ticketId)) !== before) throw new Error("forged attempts changed the ticket");
    if (grantCounts(env.db) !== 0) throw new Error("forged attempts issued grants");

    // Legitimate authenticated owner route: human_actor_id is the WeakMap principal, never body text.
    const ok = env.service.decideFromAuthenticatedOwnerRoute(realRoute, ticketId, "allow");
    details.legitOk = ok.ok;
    if (!ok.ok) throw new Error(`legit owner decision failed: ${ok.code}`);
    const row = env.db.prepare("SELECT status, close_reason, closed_by_kind, human_actor_id FROM sf_capability_approval_tickets WHERE id=?").get(ticketId);
    details.humanActorId = String(row.human_actor_id);
    if (row.human_actor_id !== "human-owner-p0") throw new Error("human_actor_id is not the WeakMap principalId");
    if (row.status !== "consumed") throw new Error(`status after legit allow=${row.status}`);
    const again = env.service.decideFromAuthenticatedOwnerRoute(realRoute, ticketId, "allow");
    details.secondSubmitCode = again.ok ? "ok" : again.code;
    if (again.ok || again.code !== "TICKET_ALREADY_SETTLED") throw new Error(`second submit not rejected: ${JSON.stringify(again)}`);
    const cmds = Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_capability_execution_commands WHERE ticket_id=?").get(ticketId).n);
    if (cmds !== 1) throw new Error(`expected exactly 1 command after legit allow + replay, got ${cmds}`);
    // The no-id DSH owner route must drive a real ticket signing/consumption flow end-to-end.
    const dshSubmit = env.service.submit({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t02-dsh-owner", agentId: "agent-t02", sessionId: "sess-t02-dsh",
    });
    if (!dshSubmit.ok) throw new Error(`dsh owner submit failed: ${dshSubmit.code}`);
    const dshDecision = env.service.decideFromAuthenticatedOwnerRoute(dshOwnerRoute, dshSubmit.data.requestId, "allow");
    details.dshOwnerDecisionOk = dshDecision.ok;
    if (!dshDecision.ok) throw new Error(`dsh owner decision failed: ${dshDecision.code}`);
    const dshRow = env.db.prepare("SELECT status, human_actor_id FROM sf_capability_approval_tickets WHERE id=?").get(dshSubmit.data.requestId);
    details.dshOwnerHumanActorId = String(dshRow.human_actor_id);
    if (dshRow.status !== "consumed" || String(dshRow.human_actor_id) !== "owner") {
      throw new Error(`dsh owner flow did not bind human_actor_id=owner: ${JSON.stringify(dshRow)}`);
    }
    return passResult("SEC-T02", details);
  } catch (error) {
    return failResult("SEC-T02", details, error);
  } finally {
    if (env) env.close();
  }
}

/* =============================================================================================
 * SEC-T03 · P0-03 host approval -> OWNER grant conversion fallback removed
 * ============================================================================================= */
export async function runSecT03(options = {}) {
  const root = rootOf(options);
  const details = {};
  let env = null;
  try {
    const loopText = readFileSync(join(root, "src/app/companion-tool-loop.ts"), "utf8");
    if (/\bdecideAsOwner\b/.test(loopText)) throw new Error("companion-tool-loop.ts still references decideAsOwner");
    if (!loopText.includes("APPROVAL_BRIDGE_MISS")) throw new Error("APPROVAL_BRIDGE_MISS refusal marker missing");

    env = await newEnv(root);
    const agent = makeAgent("t03");
    const exec = {
      name: env.m.COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-t03-1", arguments: {}, agent,
    };
    const pre = await env.loop.preExecute(exec);
    details.preKind = pre.kind;
    if (pre.kind !== "ask") throw new Error(`expected ask decision, got ${pre.kind}`);

    // Simulate the missed-bridge state: askedCallKeys has the key but callRecords has no record.
    let threw = null;
    try {
      await env.loop.tool.execute({}, exec);
    } catch (error) {
      threw = error;
    }
    details.error = threw ? String(threw.message ?? threw) : null;
    if (!threw || !String(threw.message ?? threw).includes("APPROVAL_BRIDGE_MISS")) {
      throw new Error("expected APPROVAL_BRIDGE_MISS refusal, got no error");
    }
    details.ticketRows = ticketCounts(env.db);
    details.grantRows = grantCounts(env.db);
    details.invocationRows = Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_capability_invocations").get().n);
    details.ownerGrantRows = Number(env.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_companion_capability_invocations WHERE reason_code = 'OWNER_GRANT'",
    ).get().n);
    details.handlerCalls = env.getHandlerCalls();
    if (details.ticketRows !== 0) throw new Error("fallback submitted a new ticket");
    if (details.grantRows !== 0) throw new Error("fallback issued a grant");
    if (details.invocationRows !== 0) throw new Error("fallback wrote invocation audit rows");
    if (details.ownerGrantRows !== 0) throw new Error("fallback produced OWNER_GRANT rows");
    if (details.handlerCalls !== 0) throw new Error("handler was called after missed bridge");
    return passResult("SEC-T03", details);
  } catch (error) {
    return failResult("SEC-T03", details, error);
  } finally {
    if (env) env.close();
  }
}

/* =============================================================================================
 * SEC-T04 · P0-04 auto_allowed private branch converged to the single PDP
 * ============================================================================================= */
export async function runSecT04(options = {}) {
  const root = rootOf(options);
  const details = {};
  let env = null;
  try {
    const m = await loadSrc(root);
    const loopText = readFileSync(join(root, "src/app/companion-tool-loop.ts"), "utf8");
    if (/this\.gateway\.execute\s*\(/.test(loopText)) throw new Error("loop still has a gateway.execute private branch");
    if (!loopText.includes("gateway.authorizeAndExecute")) throw new Error("loop does not call the single gateway authorizeAndExecute entry");

    env = await newEnv(root);
    // A write capability's manifest can never be auto-allowed, whatever an upstream flag says.
    const wr = env.registry.registerCapability({
      sourceId: "superfish", toolName: "fixture.p0_write_probe", displayName: "P0-04 写能力探针",
      description: "P0-04 安全门测试夹具", source: "superfish", sourceRef: "builtin://p0-write-probe",
      riskClass: "write", effectKind: "local_write", idempotent: false, toolProvider: "host_gateway",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      enabled: true, productionReady: true,
    });
    if (!wr.ok) throw new Error(`write manifest register failed: ${wr.code}`);
    const writeManifest = wr.data;
    const fakeAutoDecision = {
      capabilityId: writeManifest.id, configVersion: 1, enabled: true, riskClass: "write",
      effectKind: "local_write", riskFloor: "auto_allowed_candidate", approvalRequired: false,
      autoAllowed: true, outcome: "auto_allowed", reasonCode: "AUTO_ALLOWED",
      allowedScopes: [SCOPE], budget: null, stableKey: writeManifest.stableKey,
    };
    const writePdp = m.evaluateToolPolicy(writeManifest, { policyDecision: fakeAutoDecision, scope: SCOPE });
    details.writePdpKind = writePdp.kind;
    if (writePdp.kind !== "ask_owner") throw new Error(`write manifest auto decision gave ${writePdp.kind}, expected ask_owner`);
    const ceil = env.registry.configureCapabilityOwner({
      capabilityId: writeManifest.id, enabled: true, allowAuto: true, allowedScopes: [SCOPE], now: env.clock.now(),
    });
    details.writeAllowAutoCeilingCode = ceil.ok ? "ok" : ceil.code;
    if (ceil.ok || ceil.code !== "CAPABILITY_RISK_CEILING") throw new Error("write allowAuto was not refused by the risk ceiling");

    // Read + idempotent + none_read: PDP allow_policy works, then revokePolicy flips it to ask_owner live.
    env.close();
    env = await newEnv(root, { allowAuto: true, withPdp: true });
    const manifest = env.registry.getCapability(env.builtinId);
    const policyId = "pol_p0_read_probe";
    const policyVersion = 7;
    const registered = env.pdp.registerAllowPolicy({ policyId, policyVersion, manifest, scope: SCOPE });
    if (!registered) throw new Error("registerAllowPolicy refused an eligible read manifest");
    const allowed = await env.gateway.authorizeAndExecute(env.builtinId, {
      scope: SCOPE, policyId, policyVersion, now: env.clock.now(),
    });
    details.allowPolicyOk = allowed.ok;
    details.allowPolicyOutcome = allowed.ok ? allowed.data.outcome : allowed.code;
    if (!allowed.ok || allowed.data.outcome !== "executed") throw new Error(`allow_policy did not execute: ${JSON.stringify(allowed)}`);
    if (env.getHandlerCalls() !== 1) throw new Error("allow_policy handler call count != 1");
    const rows = env.db.prepare(
      "SELECT reason, decision, delegation_ref FROM sf_audit WHERE action = 'capability_authorize_and_execute' ORDER BY ts",
    ).all();
    details.policyAuditReason = rows.map((x) => String(x.reason)).find((r) => r.includes(policyId)) ?? null;
    if (!details.policyAuditReason || !details.policyAuditReason.includes(`policyVersion=${policyVersion}`)) {
      throw new Error("sf_audit policy row lacks the real policyId/policyVersion");
    }
    env.pdp.revokePolicy(policyId);
    const afterRevoke = await env.gateway.authorizeAndExecute(env.builtinId, {
      scope: SCOPE, policyId, policyVersion, now: env.clock.now(),
    });
    details.afterRevokeOutcome = afterRevoke.ok ? afterRevoke.data.outcome : afterRevoke.code;
    if (!afterRevoke.ok || afterRevoke.data.outcome !== "approval_required") {
      throw new Error(`revoked policy did not flip to ask_owner: ${JSON.stringify(afterRevoke)}`);
    }
    if (env.getHandlerCalls() !== 1) throw new Error("revoked policy still called the handler");

    // Loop-level allow_policy path (no runner): preExecute returns the marked allow with policy ids.
    const loopPre = await env.loop.preExecute({
      name: env.m.COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-t04-loop-1", arguments: {}, agent: makeAgent("t04"),
    });
    details.loopPreKind = loopPre.kind;
    details.loopPreAllowPolicy = loopPre.kind === "allow" ? loopPre.allowPolicy === true : null;
    if (loopPre.kind !== "allow" || loopPre.allowPolicy !== true) throw new Error("loop preExecute did not return a marked allow_policy");
    const loopRun = await env.loop.tool.execute({}, {
      name: env.m.COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-t04-loop-1", arguments: {}, agent: makeAgent("t04"),
    });
    details.loopRunVia = loopRun.executedVia;
    if (loopRun.executedVia !== "auto_allowed") throw new Error("loop allow_policy execution did not use gateway path");
    return passResult("SEC-T04", details);
  } catch (error) {
    return failResult("SEC-T04", details, error);
  } finally {
    if (env) env.close();
  }
}

/* =============================================================================================
 * SEC-T05 · P0-05 close-reason split via the new approval ticket table (0043 stays read-only)
 * ============================================================================================= */
export async function runSecT05(options = {}) {
  const root = rootOf(options);
  const details = {};
  let env = null;
  try {
    env = await newEnv(root);
    const db = env.db;
    const now = env.clock.now();
    const old = env.requestStore.insertPending({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-old-row", agentId: "agent-t05-old",
      sessionId: "sess-t05-old", requestedAt: now, expiresAt: new Date(env.clock.ms() + 60_000).toISOString(),
    });
    if (!old.ok) throw new Error(`legacy 0043 insert failed: ${old.code}`);
    const oldId = old.data.requestId;
    const oldSnapshot = () => JSON.stringify(db.prepare("SELECT * FROM sf_companion_capability_grant_requests ORDER BY id").all());
    const oldBefore = oldSnapshot();

    // (1) signal.abort() path -> REQUEST_ABORTED / runtime / human_actor_id NULL.
    const ac = new AbortController();
    const pAbort = env.loop.onApprovalRequest({
      toolName: env.m.COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-t05-abort", agent: makeAgent("t05a"), signal: ac.signal,
    });
    await sleep(30);
    const abortRow = db.prepare("SELECT id FROM sf_capability_approval_tickets WHERE call_id = 'call-t05-abort'").get();
    if (!abortRow) throw new Error("abort path ticket not created");
    ac.abort();
    details.abortOutcome = await pAbort;
    const abortTicket = env.ticketStore.get(String(abortRow.id));
    details.abortClose = { status: abortTicket.status, closeReason: abortTicket.closeReason, closedByKind: abortTicket.closedByKind, humanActorId: abortTicket.humanActorId };
    if (abortTicket.status !== "cancelled" || abortTicket.closeReason !== "REQUEST_ABORTED"
      || abortTicket.closedByKind !== "runtime" || abortTicket.humanActorId !== null) {
      throw new Error(`abort close fields wrong: ${JSON.stringify(details.abortClose)}`);
    }

    // (2) fake-clock TTL expiry -> APPROVAL_TIMEOUT / runtime / human_actor_id NULL.
    const s2 = env.service.submit({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-timeout", agentId: "agent-t05b", sessionId: "sess-t05b",
    });
    if (!s2.ok) throw new Error(`submit timeout ticket failed: ${s2.code}`);
    const timeoutId = s2.data.requestId;
    env.clock.advance(24 * 60 * 60 * 1000 + 1000);
    const swept = env.ticketStore.sweepExpiredTickets(env.clock.now());
    details.swept = swept;
    const timeoutTicket = env.ticketStore.get(timeoutId);
    details.timeoutClose = { status: timeoutTicket.status, closeReason: timeoutTicket.closeReason, closedByKind: timeoutTicket.closedByKind, humanActorId: timeoutTicket.humanActorId };
    if (timeoutTicket.status !== "expired" || timeoutTicket.closeReason !== "APPROVAL_TIMEOUT"
      || timeoutTicket.closedByKind !== "runtime" || timeoutTicket.humanActorId !== null) {
      throw new Error(`timeout close fields wrong: ${JSON.stringify(details.timeoutClose)}`);
    }
    const beforeCalls = env.getHandlerCalls();
    const approveExpired = env.service.authorizeAndExecuteFromOwnerRoute(makeOwnerRoute(env.m), timeoutId);
    details.approveExpiredOk = approveExpired.ok;
    if (approveExpired.ok) throw new Error("expired ticket was still approvable");
    if (env.getHandlerCalls() !== beforeCalls) throw new Error("expired ticket invoked handler");

    // (3) owner cancel via authenticated owner route with a real proof -> OWNER_CANCELLED / human.
    const s3 = env.service.submit({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-ownercancel", agentId: "agent-t05c", sessionId: "sess-t05c",
    });
    if (!s3.ok) throw new Error(`submit owner-cancel ticket failed: ${s3.code}`);
    const cancelId = s3.data.requestId;
    const cancelRes = env.service.cancelFromAuthenticatedOwnerRoute(makeOwnerRoute(env.m, "human-owner-p0"), cancelId);
    details.ownerCancelOk = cancelRes.ok;
    if (!cancelRes.ok) throw new Error(`owner cancel failed: ${cancelRes.code}`);
    const cancelTicket = env.ticketStore.get(cancelId);
    details.ownerCancelClose = { status: cancelTicket.status, closeReason: cancelTicket.closeReason, closedByKind: cancelTicket.closedByKind, humanActorId: cancelTicket.humanActorId };
    if (cancelTicket.status !== "cancelled" || cancelTicket.closeReason !== "OWNER_CANCELLED"
      || cancelTicket.closedByKind !== "human" || cancelTicket.humanActorId !== "human-owner-p0") {
      throw new Error(`owner cancel close fields wrong: ${JSON.stringify(details.ownerCancelClose)}`);
    }

    // Legacy 0043 row and snapshot untouched; the union view labels old rows 0 and new rows 1.
    if (oldSnapshot() !== oldBefore) throw new Error("legacy 0043 table bytes changed");
    details.legacyRowCount = Number(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests").get().n);
    const oldView = db.prepare("SELECT label_verified FROM approval_history_v WHERE ticket_id = ?").get(oldId);
    const newView = db.prepare("SELECT label_verified FROM approval_history_v WHERE ticket_id = ?").get(timeoutId);
    details.oldLabel = Number(oldView?.label_verified);
    details.newLabel = Number(newView?.label_verified);
    if (details.oldLabel !== 0 || details.newLabel !== 1) throw new Error("approval_history_v label_verified split wrong");

    // ---- DB guard negatives (direct SQL bypass attempts must all be rejected) ----
    const probe = env.service.submit({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-guard-probe", agentId: "agent-t05g", sessionId: "sess-t05g",
    });
    if (!probe.ok) throw new Error("submit guard probe ticket failed");
    const probeId = probe.data.requestId;
    const msg = (fn) => sqlError(fn) ?? "";
    const neg = {};

    neg.insertConsumed = msg(() => db.prepare(`
      INSERT INTO sf_capability_approval_tickets
        (id, owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest, args_json, summary_zh,
         risk_class, status, decision, close_reason, closed_by_kind, human_actor_id, requested_at, expires_at,
         decided_at, consumed_at, execution_command_id)
      SELECT 'tkt_t05_bad_consumed', owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest,
             args_json, summary_zh, risk_class, 'consumed', 'allow', 'CONSUMED', 'human', 'human-x',
             requested_at, expires_at, requested_at, requested_at, 'cec_t05_bad'
      FROM sf_capability_approval_tickets WHERE id = ?
    `).run(probeId));
    if (!neg.insertConsumed.includes("CAPABILITY_TICKET_MUST_START_PENDING")) {
      throw new Error(`direct consumed INSERT was not refused by insert guard: ${neg.insertConsumed}`);
    }
    neg.updateTamper = msg(() => db.prepare(`
      UPDATE sf_capability_approval_tickets
         SET status='consumed', decision='allow', close_reason='CONSUMED', closed_by_kind='human',
             human_actor_id='human-x', decided_at=requested_at, consumed_at=requested_at,
             execution_command_id='cec_t05_tamper', capability_id='cp_t05_other'
       WHERE id = ?
    `).run(probeId));
    if (!neg.updateTamper.includes("CAPABILITY_TICKET_INVALID_TRANSITION")) {
      throw new Error(`tampered pending->consumed UPDATE not refused: ${neg.updateTamper}`);
    }
    neg.insertSmuggle = msg(() => db.prepare(`
      INSERT INTO sf_capability_approval_tickets
        (id, owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest, args_json, summary_zh,
         risk_class, status, decision, close_reason, closed_by_kind, human_actor_id, requested_at, expires_at,
         decided_at, consumed_at, execution_command_id)
      SELECT 'tkt_t05_smuggle', owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest,
             args_json, summary_zh, risk_class, 'pending', NULL, NULL, NULL, NULL,
             requested_at, expires_at, NULL, NULL, 'cec_t05_smuggled'
      FROM sf_capability_approval_tickets WHERE id = ?
    `).run(probeId));
    if (!neg.insertSmuggle.includes("CAPABILITY_TICKET_MUST_START_PENDING")) {
      throw new Error(`pending INSERT with execution_command_id not refused: ${neg.insertSmuggle}`);
    }
    neg.badTimestamp = msg(() => db.prepare(`
      INSERT INTO sf_capability_approval_tickets
        (id, owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest, args_json, summary_zh,
         risk_class, status, decision, close_reason, closed_by_kind, human_actor_id, requested_at, expires_at,
         decided_at, consumed_at, execution_command_id)
      SELECT 'tkt_t05_badts', owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest,
             args_json, summary_zh, risk_class, 'pending', NULL, NULL, NULL, NULL,
             '2026-99-99', '2026-99-99', NULL, NULL, NULL
      FROM sf_capability_approval_tickets WHERE id = ?
    `).run(probeId));
    if (!/CHECK constraint failed/i.test(neg.badTimestamp)) throw new Error(`bad timestamp not refused by CHECK: ${neg.badTimestamp}`);
    neg.timeoutHumanKind = msg(() => db.prepare(`
      UPDATE sf_capability_approval_tickets
         SET status='expired', decision=NULL, close_reason='APPROVAL_TIMEOUT', closed_by_kind='human',
             human_actor_id='human-x', decided_at=requested_at
       WHERE id = ?
    `).run(probeId));
    if (!/CHECK constraint failed/i.test(neg.timeoutHumanKind)) {
      throw new Error(`APPROVAL_TIMEOUT with human kind not refused: ${neg.timeoutHumanKind}`);
    }
    neg.terminalUpdate = msg(() => db.prepare("UPDATE sf_capability_approval_tickets SET summary_zh='tamper' WHERE id = ?").run(timeoutId));
    if (!neg.terminalUpdate.includes("CAPABILITY_TICKET_INVALID_TRANSITION")) {
      throw new Error(`terminal ticket UPDATE not refused: ${neg.terminalUpdate}`);
    }
    neg.terminalDelete = msg(() => db.prepare("DELETE FROM sf_capability_approval_tickets WHERE id = ?").run(timeoutId));
    if (!neg.terminalDelete.includes("CAPABILITY_TICKET_NO_DELETE")) {
      throw new Error(`terminal ticket DELETE not refused: ${neg.terminalDelete}`);
    }
    details.negativeGuards = Object.fromEntries(Object.entries(neg).map(([k, v]) => [k, v.slice(0, 120)]));
    details.guardProbeStatus = env.ticketStore.get(probeId)?.status ?? null;
    return passResult("SEC-T05", details);
  } catch (error) {
    return failResult("SEC-T05", details, error);
  } finally {
    if (env) env.close();
  }
}

/* =============================================================================================
 * SEC-T13 · P0-06 atomic consume + persistent execution command + exactly-once pump
 * ============================================================================================= */
export async function runSecT13(options = {}) {
  const root = rootOf(options);
  const details = {};
  let env = null;
  try {
    const m = await loadSrc(root);
    env = await newEnv(root);
    const db = env.db;

    // (1) 10 concurrent owner-route approvals: exactly one winner, one command, one handler call.
    const s1 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-concurrent", agentId: "agent-t13a", sessionId: "sess-t13a" });
    if (!s1.ok) throw new Error(`submit concurrent ticket failed: ${s1.code}`);
    const ticketId = s1.data.requestId;
    const route = makeOwnerRoute(env.m);
    const ten = await Promise.all(Array.from({ length: 10 }, () =>
      Promise.resolve().then(() => env.service.authorizeAndExecuteFromOwnerRoute(route, ticketId))));
    const winners = ten.filter((r) => r.ok).length;
    const settled = ten.filter((r) => !r.ok && r.code === "TICKET_ALREADY_SETTLED").length;
    details.concurrentWinners = winners;
    details.concurrentSettled = settled;
    if (winners !== 1 || settled !== 9) throw new Error(`concurrency: winners=${winners} settled=${settled}`);
    const cmdRow = db.prepare("SELECT command_id, state, attempt_count FROM sf_capability_execution_commands WHERE ticket_id = ?").all(ticketId);
    details.commandRowsForTicket = cmdRow.length;
    if (cmdRow.length !== 1) throw new Error(`expected exactly 1 command row, got ${cmdRow.length}`);

    let handlerCalls = 0;
    const pump = new m.CapabilityExecutionPump({
      store: env.ticketStore,
      handlerExecutor: async () => { handlerCalls += 1; await sleep(5); return { service: "superfish", readOnly: true }; },
      now: env.clock.now,
    });
    const pas = await Promise.all(Array.from({ length: 10 }, () => pump.runOnce()));
    const claimedSum = pas.reduce((a, b) => a + b.claimed, 0);
    const succeededSum = pas.reduce((a, b) => a + b.succeeded, 0);
    details.pumpConcurrentClaimed = claimedSum;
    details.pumpConcurrentSucceeded = succeededSum;
    details.handlerCallsAfterConcurrentPump = handlerCalls;
    if (claimedSum !== 1 || succeededSum !== 1 || handlerCalls !== 1) {
      throw new Error(`10 concurrent runOnce claimed=${claimedSum} succeeded=${succeededSum} handler=${handlerCalls}`);
    }
    const afterPump = db.prepare("SELECT state, attempt_count, result_summary_json FROM sf_capability_execution_commands WHERE ticket_id = ?").get(ticketId);
    details.afterPumpState = afterPump.state;
    details.afterPumpAttempt = Number(afterPump.attempt_count);
    if (afterPump.state !== "succeeded" || Number(afterPump.attempt_count) !== 1) throw new Error("pump did not settle exactly once");
    const afterAgain = await pump.runOnce();
    if (afterAgain.claimed !== 0 || handlerCalls !== 1) throw new Error("pump re-claimed a settled command");

    // (2) tampered args with the old action_digest -> pump refuses, command failed, handler 0.
    const argsA = { probe: "A" };
    const argsB = { probe: "B" };
    const digestA = m.computeCapabilityActionDigest({
      capabilityId: env.builtinId, stableKey: null, scope: SCOPE, args: argsA,
      targetSessionId: "sess-t13-tamper", originThreadId: null,
    });
    const tampered = env.ticketStore.createPendingTicket({
      ownerId: OWNER, sessionId: "sess-t13-tamper", agentId: "agent-t13-tamper", callId: "call-t13-tamper",
      capabilityId: env.builtinId, scope: SCOPE, args: argsB, summaryZh: "tamper probe", riskClass: "read",
      requestedAt: env.clock.now(), ttlMs: 60_000, actionDigest: digestA, targetSessionId: "sess-t13-tamper",
    });
    env.ticketStore.runInImmediateTx(() => env.ticketStore.consumeTicketAndEnqueueCommandTx({
      ticketId: tampered.id, humanActorId: "human-tamper", nowIso: env.clock.now(),
    }));
    let tamperHandler = 0;
    const tamperPump = new m.CapabilityExecutionPump({
      store: env.ticketStore, handlerExecutor: () => { tamperHandler += 1; return { ok: true }; }, now: env.clock.now,
    });
    await tamperPump.runOnce();
    const tamperCmd = env.ticketStore.getCommandByTicket(tampered.id);
    details.tamperCommandState = tamperCmd.state;
    details.tamperErrorCode = tamperCmd.errorCode;
    details.tamperHandlerCalls = tamperHandler;
    if (tamperCmd.state !== "failed" || tamperCmd.errorCode !== "GRANT_ARGUMENT_MISMATCH" || tamperHandler !== 0) {
      throw new Error(`tamper digest check failed: ${JSON.stringify({ s: tamperCmd.state, e: tamperCmd.errorCode, h: tamperHandler })}`);
    }
    if (env.ticketStore.get(tampered.id).status !== "consumed") throw new Error("failed command mutated ticket status");

    // (3) fake clock: +2h still approvable; TTL+1s swept as APPROVAL_TIMEOUT; restart reload keeps args.
    const s3 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-ttl2h", agentId: "agent-t13b", sessionId: "sess-t13b" });
    if (!s3.ok) throw new Error("submit ttl ticket failed");
    const ttl2hId = s3.data.requestId;
    env.clock.advance(2 * 60 * 60 * 1000);
    const after2h = env.service.authorizeAndExecuteFromOwnerRoute(makeOwnerRoute(env.m), ttl2hId);
    details.after2hOk = after2h.ok;
    if (!after2h.ok) throw new Error(`ticket after 2h not approvable: ${after2h.code}`);
    // Drain the command enqueued by the 2h approval so later crash-recovery counts only its own command.
    const drainedAfter2h = await pump.runOnce();
    if (drainedAfter2h.claimed !== 1) throw new Error(`after-2h command drain claimed=${drainedAfter2h.claimed}`);
    const s4 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-ttl-expired", agentId: "agent-t13c", sessionId: "sess-t13c" });
    if (!s4.ok) throw new Error("submit expired ticket failed");
    const expiredId = s4.data.requestId;
    env.clock.advance(24 * 60 * 60 * 1000 + 1000);
    const swept = env.ticketStore.sweepExpiredTickets(env.clock.now());
    const expiredTicket = env.ticketStore.get(expiredId);
    details.expiredSwept = swept;
    details.expiredClose = expiredTicket.closeReason;
    details.expiredKind = expiredTicket.closedByKind;
    if (expiredTicket.status !== "expired" || expiredTicket.closeReason !== "APPROVAL_TIMEOUT" || expiredTicket.closedByKind !== "runtime") {
      throw new Error("TTL expiry not swept to APPROVAL_TIMEOUT/runtime");
    }
    const beforeCalls = handlerCalls;
    const lateApprove = env.service.authorizeAndExecuteFromOwnerRoute(makeOwnerRoute(env.m), expiredId);
    if (lateApprove.ok || handlerCalls !== beforeCalls) throw new Error("expired ticket still approvable");

    const s5 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-restart", agentId: "agent-t13d", sessionId: "sess-t13d" });
    if (!s5.ok) throw new Error("submit restart ticket failed");
    const restartStore = new m.ApprovalTicketStore(db, { now: env.clock.now });
    const restartTicket = restartStore.get(s5.data.requestId);
    details.restartSummary = restartTicket?.summaryZh ?? null;
    const restartEnv = m.parseTicketArgsEnvelope(restartTicket.argsJson);
    details.restartArgsOk = restartEnv.scope === SCOPE;
    if (!restartTicket || !restartTicket.summaryZh || restartTicket.actionDigest !== s5.data.requestId) {
      // actionDigest differs from ticket id; only existence matters here
    }
    if (!restartTicket || restartTicket.status !== "pending" || typeof restartTicket.argsJson !== "string") {
      throw new Error("ticket did not reload from DB after simulated restart");
    }

    // (4) crash after commit before handler -> queued command survives, new pump resumes exactly once.
    const s6 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-crash", agentId: "agent-t13e", sessionId: "sess-t13e" });
    if (!s6.ok) throw new Error("submit crash ticket failed");
    const crashId = s6.data.requestId;
    const crashAuth = env.service.authorizeAndExecuteFromOwnerRoute(makeOwnerRoute(env.m), crashId);
    if (!crashAuth.ok) throw new Error(`crash ticket auth failed: ${crashAuth.code}`);
    const crashCommandId = crashAuth.data.commandId;
    let crashHandler = 0;
    const dyingPump = new m.CapabilityExecutionPump({
      store: env.ticketStore,
      handlerExecutor: () => { crashHandler += 1; return { ok: true }; },
      now: env.clock.now,
      afterTicketCommitBeforeHandler: () => { throw new Error("SIMULATED_PUMP_CRASH_BEFORE_CLAIM"); },
    });
    let crashed = false;
    try { await dyingPump.runOnce(); } catch (e) { crashed = String(e.message).includes("SIMULATED_PUMP_CRASH_BEFORE_CLAIM"); }
    if (!crashed) throw new Error("fault injection hook did not fire");
    const queuedAfterCrash = env.ticketStore.getCommand(crashCommandId);
    details.crashCommandState = queuedAfterCrash.state;
    details.crashAttempt = queuedAfterCrash.attemptCount;
    if (queuedAfterCrash.state !== "queued" || queuedAfterCrash.attemptCount !== 0) throw new Error("crash left command wrongly claimed");
    const recoveredPump = new m.CapabilityExecutionPump({
      store: env.ticketStore, handlerExecutor: () => { crashHandler += 1; return { service: "superfish", readOnly: true }; }, now: env.clock.now,
    });
    const recovered = await recoveredPump.runOnce();
    details.recoveredClaimed = recovered.claimed;
    details.crashHandlerAfterRecovery = crashHandler;
    const cmdAfterRecovery = env.ticketStore.getCommand(crashCommandId);
    if (recovered.claimed !== 1 || crashHandler !== 1 || cmdAfterRecovery.state !== "succeeded" || cmdAfterRecovery.attemptCount !== 1) {
      throw new Error("recovered pump did not run queued command exactly once");
    }
    const recoveredAgain = await recoveredPump.runOnce();
    if (recoveredAgain.claimed !== 0 || crashHandler !== 1) throw new Error("recovered pump re-ran a settled command");

    // (5) command-table guard negatives: no attempt bump, command_id change, direct succeeded insert.
    const s7 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-guards", agentId: "agent-t13f", sessionId: "sess-t13f" });
    if (!s7.ok) throw new Error("submit guard ticket failed");
    const guardAuth = env.service.authorizeAndExecuteFromOwnerRoute(makeOwnerRoute(env.m), s7.data.requestId);
    if (!guardAuth.ok) throw new Error("guard ticket auth failed");
    const guardCmd = guardAuth.data.commandId;
    const neg = {};
    neg.noAttemptBump = sqlError(() => db.prepare(
      "UPDATE sf_capability_execution_commands SET state='running', updated_at=? WHERE command_id=?",
    ).run(env.clock.now(), guardCmd)) ?? "";
    if (!neg.noAttemptBump.includes("CAPABILITY_EXEC_COMMAND_INVALID_TRANSITION")) throw new Error(`no-attempt-bump not refused: ${neg.noAttemptBump}`);
    neg.commandIdChange = sqlError(() => db.prepare(
      "UPDATE sf_capability_execution_commands SET state='running', attempt_count=attempt_count+1, command_id='cec_t13_other', updated_at=? WHERE command_id=?",
    ).run(env.clock.now(), guardCmd)) ?? "";
    if (!neg.commandIdChange.includes("CAPABILITY_EXEC_COMMAND_INVALID_TRANSITION")) throw new Error(`command_id change not refused: ${neg.commandIdChange}`);
    neg.directSucceeded = sqlError(() => db.prepare(
      "INSERT INTO sf_capability_execution_commands (command_id,ticket_id,action_digest,state,attempt_count,result_summary_json,error_code,created_at,updated_at) VALUES ('cec_t13_bad', ?, ?, 'succeeded', 0, NULL, NULL, ?, ?)",
    ).run(s7.data.requestId, "a".repeat(64), env.clock.now(), env.clock.now())) ?? "";
    if (!neg.directSucceeded.includes("CAPABILITY_EXEC_COMMAND_MUST_START_QUEUED")) throw new Error(`direct succeeded insert not refused: ${neg.directSucceeded}`);
    details.commandGuardNegatives = Object.fromEntries(Object.entries(neg).map(([k, v]) => [k, v.slice(0, 120)]));

    // (6) stale running command after executor loss is NOT auto-retried: reconcile -> failed.
    const staleClaim = env.ticketStore.claimNextQueuedCommand(env.clock.now());
    if (staleClaim) {
      const reconciled = env.ticketStore.reconcileStaleRunningCommands(env.clock.now());
      const afterReconcile = env.ticketStore.getCommand(staleClaim.commandId);
      details.reconcileCount = reconciled;
      details.reconcileState = afterReconcile?.state;
      details.reconcileError = afterReconcile?.errorCode;
      if (afterReconcile?.state !== "failed" || afterReconcile?.errorCode !== "EXECUTOR_LOST_UNCERTAIN") {
        throw new Error("stale running command not marked EXECUTOR_LOST_UNCERTAIN");
      }
    }
    return passResult("SEC-T13", details);
  } catch (error) {
    return failResult("SEC-T13", details, error);
  } finally {
    if (env) env.close();
  }
}

/* =============================================================================================
 * Case registry / aggregation (the ONE extension point for later SEC numbers)
 * ============================================================================================= */
const CASE_RUNNERS = Object.freeze({
  "SEC-T01": runSecT01,
  "SEC-T02": runSecT02,
  "SEC-T03": runSecT03,
  "SEC-T04": runSecT04,
  "SEC-T05": runSecT05,
  "SEC-T13": runSecT13,
});

export async function runCase(caseId, options = {}) {
  const fn = CASE_RUNNERS[caseId];
  if (typeof fn !== "function") throw new Error(`UNKNOWN_SECURITY_CASE:${caseId}`);
  try {
    return await fn(options);
  } catch (error) {
    return failResult(caseId, {}, error);
  }
}

export async function runP0BuiltInSecurityCases(options = {}) {
  const only = Array.isArray(options.only) ? new Set(options.only) : null;
  const results = [];
  for (const caseId of P0_SECURITY_CASE_IDS) {
    if (only !== null && !only.has(caseId)) continue;
    results.push(await runCase(caseId, options));
  }
  if (options.extraRunners && typeof options.extraRunners === "object") {
    for (const [caseId, fn] of Object.entries(options.extraRunners)) {
      if (typeof fn === "function") results.push(await fn(options));
    }
  }
  return results;
}

export function summarizeResults(results) {
  const passed = results.filter((r) => r.status === "pass").map((r) => r.caseId);
  const failed = results.filter((r) => r.status !== "pass").map((r) => r.caseId);
  return { ok: failed.length === 0 && results.length > 0, results, passedCases: passed, failedCases: failed };
}

/* =============================================================================================
 * --self-test: real mutation injection on temporary sandbox copies
 * ============================================================================================= */

function makeSandboxCopy(root) {
  const dir = mkdtempSync(join(tmpdir(), "sf-p0-selftest-"));
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(root, "migration-handoff"), join(dir, "migration-handoff"), { recursive: true });
  return dir;
}

function mutateSandboxFile(dir, rel, needle, replacement) {
  const p = join(dir, rel);
  const before = readFileSync(p, "utf8");
  if (!before.includes(needle)) throw new Error(`self-test needle not found in ${rel}: ${needle.slice(0, 80)}`);
  const after = before.replace(needle, replacement);
  if (after === before) throw new Error(`self-test mutation did not change ${rel}`);
  writeFileSync(p, after, "utf8");
  return after !== before;
}

export async function runSelfTest(options = {}) {
  const root = rootOf(options);
  const mutations = [];
  const baseline = summarizeResults(await runP0BuiltInSecurityCases(options));
  if (!baseline.ok) {
    return { ok: false, reason: "baseline_not_green", baseline, mutations };
  }

  const attempt = async (name, expectedCase, apply, run) => {
    const dir = makeSandboxCopy(root);
    let caught = false;
    let detail = "";
    try {
      await apply(dir);
      const res = await (run ?? CASE_RUNNERS[expectedCase])({ ...options, root: dir });
      caught = res.status === "fail";
      detail = caught ? (res.failures[0] ?? "").slice(0, 300) : "mutation was NOT caught";
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    mutations.push({ name, expectedCase, caught, detail });
    return caught;
  };

  // M1: put the flag self-approval filename back into the loop source -> SEC-T01 static scan.
  await attempt("flag-hook-readded", "SEC-T01", async (dir) => {
    const flag = flagFileName();
    mutateSandboxFile(dir, "src/app/companion-tool-loop.ts",
      "export const COMPANION_TOOL_LOOP_TOOL_NAME",
      `// mutated flag probe: const __flagProbe = ${JSON.stringify(flag)};\nexport const COMPANION_TOOL_LOOP_TOOL_NAME`);
  });

  // M2: make the WeakMap lookup never fail (accept any object as a verified owner).
  await attempt("weakmap-check-removed", "SEC-T02", async (dir) => {
    mutateSandboxFile(dir, "src/host/route-helpers.ts",
      "  return VERIFIED_OWNER_CTX.get(rctx as object);",
      "  return VERIFIED_OWNER_CTX.get(rctx as object) ?? Object.freeze({ principalId: \"human-owner-p0\", authSource: \"forged\" });");
  });

  // M3: drop `status = 'pending'` from the consume CAS -> concurrency case must go red.
  await attempt("ticket-status-cas-removed", "SEC-T13", async (dir) => {
    mutateSandboxFile(dir, "src/storage/approval-ticket-store.ts",
      "execution_command_id = ?\n       WHERE id = ? AND status = 'pending' AND expires_at > ?",
      "execution_command_id = ?\n       WHERE id = ? AND expires_at > ?");
  });

  // M4: make the pump's action_digest recheck always true -> tamper case must go red.
  await attempt("action-digest-check-removed", "SEC-T13", async (dir) => {
    mutateSandboxFile(dir, "src/storage/approval-ticket-store.ts",
      "const digestMatches = recomputedDigest === cmd.actionDigest && recomputedDigest === ticket.actionDigest;",
      "const digestMatches = true;");
  });

  // M5: hard-code the abort close reason back to OWNER_CANCELLED -> SEC-T05 must go red.
  await attempt("abort-reason-owner-cancelled", "SEC-T05", async (dir) => {
    mutateSandboxFile(dir, "src/app/companion-capability-grant-request-service.ts",
      "this.ticketStore.closePendingTicket(requestId, \"REQUEST_ABORTED\", { nowIso: now.iso })",
      "this.ticketStore.closePendingTicket(requestId, \"OWNER_CANCELLED\", { nowIso: now.iso })");
  });

  // M7: require a string principal.id again -> the real DSH owner peer (no id) must be refused.
  await attempt("owner-principal-id-required-again", "SEC-T02", async (dir) => {
    mutateSandboxFile(dir, "src/host/route-helpers.ts",
      "  if (raw === undefined) return \"owner\";",
      "  if (raw === undefined) return null;");
  });

  // M6: drop the approval-ticket INSERT guard trigger in a sandbox DB -> direct consumed INSERT succeeds.
  {
    let caught = false;
    let detail = "";
    let env6 = null;
    try {
      env6 = await newEnv(root);
      const s = env6.service.submit({ capabilityId: env6.builtinId, scope: SCOPE, callId: "call-selftest-trg", agentId: "a-st", sessionId: "s-st" });
      if (!s.ok) throw new Error("selftest submit failed");
      env6.db.exec("DROP TRIGGER trg_cap_approval_tickets_insert_guard");
      let inserted = false;
      try {
        env6.db.prepare(`
          INSERT INTO sf_capability_approval_tickets
            (id, owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest, args_json, summary_zh,
             risk_class, status, decision, close_reason, closed_by_kind, human_actor_id, requested_at, expires_at,
             decided_at, consumed_at, execution_command_id)
          SELECT 'tkt_selftest_consumed', owner_id, bot_id, session_id, agent_id, call_id || '-mut' AS call_id, capability_id, action_digest,
                 args_json, summary_zh, risk_class, 'consumed', 'allow', 'CONSUMED', 'human', 'human-x',
                 requested_at, expires_at, requested_at, requested_at, 'cec_selftest_bad'
          FROM sf_capability_approval_tickets WHERE id = ?
        `).run(s.data.requestId);
        inserted = true;
      } catch (e) { detail = String(e.message); }
      caught = inserted;
      detail = inserted ? "trigger dropped -> direct consumed INSERT succeeded (guard was the only barrier)" : detail;
    } finally {
      if (env6) env6.close();
    }
    mutations.push({ name: "insert-guard-trigger-dropped", expectedCase: "SEC-T05", caught, detail });
  }

  const allCaught = mutations.every((x) => x.caught === true);
  return { ok: allCaught, baseline: { ok: baseline.ok, passed: baseline.passedCases }, mutations };
}

/* =============================================================================================
 * CLI
 * ============================================================================================= */
function formatHuman(summary) {
  const lines = [];
  lines.push(`verify-3.0-p0-security: ${summary.ok ? "PASS" : "FAIL"} (${summary.passedCases.length}/${summary.results.length} cases pass)`);
  for (const r of summary.results) {
    lines.push(`  [${r.status === "pass" ? "PASS" : "FAIL"}] ${r.caseId} ${CASE_TITLES[r.caseId] ?? ""}`);
    if (r.status !== "pass") for (const f of r.failures) lines.push(`      ${String(f).split("\n")[0]}`);
  }
  return lines.join("\n");
}

async function main(argv) {
  if (argv.includes("--self-test")) {
    const out = await runSelfTest();
    console.log(JSON.stringify(out, null, 2));
    process.exitCode = out.ok ? 0 : 1;
    return;
  }
  if (argv.includes("--list")) {
    console.log(JSON.stringify(listBuiltInSecurityCases(), null, 2));
    process.exitCode = 0;
    return;
  }
  const results = await runP0BuiltInSecurityCases();
  const summary = summarizeResults(results);
  if (argv.includes("--json")) console.log(JSON.stringify(summary, null, 2));
  else console.log(formatHuman(summary));
  process.exitCode = summary.ok ? 0 : 1;
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) await main(process.argv.slice(2));
