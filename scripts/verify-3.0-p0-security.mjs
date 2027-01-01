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
import { spawnSync } from "node:child_process";
import * as http from "node:http";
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
  "SEC-T01", "SEC-T02", "SEC-T03", "SEC-T04", "SEC-T05", "SEC-T06", "SEC-T07", "SEC-T08",
  "SEC-T09", "SEC-T10", "SEC-T11", "SEC-T12", "SEC-T13", "SEC-T14", "SEC-T15",
]);

const CASE_TITLES = Object.freeze({
  "SEC-T01": "P0-01 flag self-approval hook removed",
  "SEC-T02": "P0-02 unforgeable owner decision proof",
  "SEC-T03": "P0-03 host approval -> OWNER grant fallback removed",
  "SEC-T04": "P0-04 auto_allowed branch converged to the single PDP",
  "SEC-T05": "P0-05 close-reason split via new approval ticket table",
  "SEC-T06": "P0-07 outbound approval one-time consumption",
  "SEC-T07": "P0-07 revocation propagation",
  "SEC-T08": "P0-08 pre-write redaction",
  "SEC-T09": "P0-10 skill filtering",
  "SEC-T10": "P0-11 ai-task queue unknown-kind fail-closed",
  "SEC-T11": "P0-12 L1 action cards and owner-confirmed grant cards",
  "SEC-T12": "P0-13 delivery idempotency",
  "SEC-T13": "P0-06 atomic consume + persistent execution command pump",
  "SEC-T14": "P0-09 lease fencing",
  "SEC-T15": "P0-14 build artifact scan and migration manifest sync",
});

export function listBuiltInSecurityCases() {
  return P0_SECURITY_CASE_IDS.map((caseId) => ({ caseId, title: CASE_TITLES[caseId] }));
}

/** The forbidden local-owner flag filename: assembled at runtime, never a source literal. */
function flagFileName() {
  return ["superfish", "owner", "auto", "allow"].join("-") + ".flag";
}

/**
 * O3: scan a source / build-output text for the forbidden flag filename, including string
 * concatenation / join / char-code / atob obfuscations (the old `text.includes(flag)` scan was
 * blind to `["superfish","owner","auto","allow"].join("-")`).
 */
export function flagNameScanReasons(text) {
  const raw = String(text);
  const reasons = [];
  if (raw.includes(flagFileName())) reasons.push("literal");
  const compactFlag = flagFileName().toLowerCase().replace(/[^a-z0-9]/g, "");
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  // gap-tolerant sequence: `["superfish","owner","auto","allow"].join("-")` leaves "join"
  // between "allow" and "flag" once punctuation is stripped.
  const flagSeqRe = /superfish.{0,24}?owner.{0,24}?auto.{0,24}?allow/;
  if (compact.includes(compactFlag) || flagSeqRe.test(compact)) reasons.push("compact");
  let decoded = "";
  for (const m of raw.matchAll(/String\s*\.\s*fromCharCode\s*\(([^()]{0,2000})\)/g)) {
    const nums = m[1].split(",").map((s) => Number(s.trim()));
    if (nums.length > 0 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0x10ffff)) {
      try { decoded += String.fromCharCode(...nums); } catch { /* ignore malformed list */ }
    }
  }
  for (const m of raw.matchAll(/atob\s*\(\s*["'`]([A-Za-z0-9+/=_-]+)["'`]\s*\)/g)) {
    try { decoded += Buffer.from(m[1], "base64").toString("utf8"); } catch { /* ignore */ }
  }
  decoded += raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  if (decoded.toLowerCase().replace(/[^a-z0-9]/g, "").includes(compactFlag)
    || flagSeqRe.test(decoded.toLowerCase().replace(/[^a-z0-9]/g, ""))) reasons.push("decoded");
  return reasons;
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

/**
 * WP3/WP4 migration handoff drafts and their fixed formal migration file names.
 * A worktree may be in either state:
 *  - pre-promotion: the formal file is absent and the .sql.draft file exists -> exec the draft;
 *  - post-promotion: the formal file exists (ensureMigrations already applied it) -> skip.
 * If neither exists the schema is silently incomplete: fail loudly.
 */
export const HANDOFF_MIGRATIONS = Object.freeze([
  ["0046_v61_capability_approval_tickets.sql", "migration-handoff/wp3/approval-tickets.sql.draft"],
  ["0047_v62_delivery_claims.sql", "migration-handoff/wp4-delivery/0001_sf_delivery_claims.sql.draft"],
  ["0048_v63_lease_fencing_epoch.sql", "migration-handoff/wp4/lease-fencing-epoch.sql.draft"],
  ["0049_v64_ai_tasks_attempts_lease.sql", "migration-handoff/wp4-ai/0001_ai_tasks_attempts_lease.sql.draft"],
  ["0050_v65_outbound_consume_and_revoke.sql", "migration-handoff/wp3-egress/0001_outbound_consume_and_revoke.sql.draft"],
  ["0051_v66_legacy_open_grant_cutover.sql", "migration-handoff/wp3/legacy-open-grant-cutover-cleanup.sql.draft"],
]);

export function applyHandoffDraftIfNeeded(db, formalFileName, draftRelPath, root = DEFAULT_ROOT) {
  const formalPath = join(root, "src", "storage", "migrations", "control", formalFileName);
  if (existsSync(formalPath)) return "formal";
  const draftPath = join(root, draftRelPath);
  if (existsSync(draftPath)) {
    db.exec(readFileSync(draftPath, "utf8"));
    return "draft";
  }
  throw new Error(`missing handoff migration: ${formalFileName} and ${draftRelPath}`);
}

export function applyHandoffDrafts(db, root = DEFAULT_ROOT) {
  const applied = [];
  for (const [formalFileName, draftRelPath] of HANDOFF_MIGRATIONS) {
    applied.push(applyHandoffDraftIfNeeded(db, formalFileName, draftRelPath, root));
  }
  return applied;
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
  if (opts.ddlPath) db.exec(readFileSync(ddlPathOf(root, opts), "utf8"));
  else applyHandoffDrafts(db, root);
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

/**
 * R1 real-loopback owner-route test path. Starts a throwaway node:http server on 127.0.0.1:0
 * and builds the RouteContext inside the real request callback — the only place where the
 * IncomingMessage / ServerResponse instances are genuine, and thus the only way a test can get
 * the WeakMap human-gate brand (a pure-JS `createRouteContext({req:{},res:{}})` can not).
 */
export async function openOwnerRouteLoopback(m, options = {}) {
  let handler = options.handler ?? null;
  let lastCtx = null;
  const server = http.createServer((req, res) => {
    void (async () => {
      let payload;
      try {
        const peer = options.peer !== undefined
          ? options.peer
          : { principal: { kind: "owner", id: options.principalId ?? "human-owner-p0" } };
        const rctx = m.createRouteContext({
          req, res, peer,
          method: req.method ?? "POST",
          subpath: "/companion/tool-capabilities/owner/requests/x/allow",
          seg: [], sp: new URLSearchParams(), isOwner: options.isOwner !== false,
          startedMs: Date.now(), deps: { engine: {}, outbox: {} },
        });
        lastCtx = rctx;
        if (typeof handler !== "function") throw new Error("NO_OWNER_ROUTE_HANDLER");
        const value = await Promise.resolve(handler(rctx));
        payload = { ok: true, value };
      } catch (err) {
        payload = { ok: false, threw: err && typeof err.code === "string" ? err.code : String(err && err.message ? err.message : err) };
      }
      try {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      } catch { /* client went away */ }
    })();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    port,
    get lastCtx() { return lastCtx; },
    async call(fn) {
      if (fn !== undefined) handler = fn;
      const response = await fetch(`http://127.0.0.1:${port}/owner-route`, { method: "POST" });
      const body = await response.json();
      if (!body.ok) {
        const e = new Error(body.threw);
        e.code = body.threw;
        throw e;
      }
      return body.value;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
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
      .map((file) => ({ rel: file.slice(root.length + 1), reasons: flagNameScanReasons(readFileSync(file, "utf8")) }))
      .filter((x) => x.reasons.length > 0);
    details.sourceScanHits = hits.length;
    details.sourceScanReasons = hits.slice(0, 5).map((x) => `${x.rel}:${x.reasons.join("+")}`);
    if (hits.length > 0) throw new Error(`flag filename found in src: ${hits.map((x) => x.rel).join(", ")}`);

    const libHits = [];
    for (const rel of ["lib/index.js", "lib/client.js"]) {
      const p = join(root, rel);
      if (existsSync(p) && flagNameScanReasons(readFileSync(p, "utf8")).length > 0) libHits.push(rel);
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

    // O3: dynamic behaviour probe beyond onApprovalRequest. In BOTH flag-present and flag-absent
    // conditions drive the real preExecute -> tool.execute path directly, and try the legacy
    // gateway.executeOwnerConfirmed boolean channel: no ticket / no proof may ever execute an
    // owner_confirm capability.
    const directProbe = async (envNow, tag) => {
      const probeAgent = makeAgent(tag);
      const exec = { name: envNow.m.COMPANION_TOOL_LOOP_TOOL_NAME, callId: `call-${tag}`, arguments: {}, agent: probeAgent };
      const pre = await envNow.loop.preExecute(exec);
      let execErr = null;
      try { await envNow.loop.tool.execute({}, exec); } catch (e) { execErr = String(e && e.message ? e.message : e); }
      let gatewayOut;
      try {
        gatewayOut = await envNow.gateway.executeOwnerConfirmed(envNow.builtinId, { scope: SCOPE, ownerConfirmed: true });
      } catch (e) {
        gatewayOut = { ok: false, code: `THREW:${String(e && e.message ? e.message : e)}` };
      }
      return {
        preKind: pre && pre.kind,
        execErr,
        gatewayOk: gatewayOut && gatewayOut.ok === true,
        gatewayOutcome: gatewayOut && gatewayOut.ok && gatewayOut.data ? gatewayOut.data.outcome ?? null : null,
        gatewayCode: gatewayOut && gatewayOut.ok ? null : (gatewayOut && gatewayOut.code) ?? null,
        handlerCalls: envNow.getHandlerCalls(),
      };
    };
    const assertDirectProbe = (probe, label) => {
      if (probe.preKind !== "ask") throw new Error(`${label}: preExecute did not return ask (${probe.preKind})`);
      if (!probe.execErr || !(probe.execErr.includes("APPROVAL_BRIDGE_MISS") || probe.execErr.includes("OWNER_GRANT_REQUEST_MISSING"))) {
        throw new Error(`${label}: tool.execute was not refused (${probe.execErr})`);
      }
      if (probe.gatewayOk) throw new Error(`${label}: gateway.executeOwnerConfirmed executed with only ownerConfirmed:true`);
      if (probe.handlerCalls !== 0) throw new Error(`${label}: handler called ${probe.handlerCalls} times`);
    };
    details.directProbeWithFlag = await directProbe(env, "t01-direct-flag");
    assertDirectProbe(details.directProbeWithFlag, "flag-present direct probe");

    try { rmSync(join(cwd, flag), { force: true }); } catch { /* ignore */ }
    const envNoFlag = await newEnv(root);
    try {
      details.directProbeWithoutFlag = await directProbe(envNoFlag, "t01-direct-noflag");
      assertDirectProbe(details.directProbeWithoutFlag, "flag-absent direct probe");
    } finally {
      envNoFlag.close();
    }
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
  let ownerLoop = null;
  let dshLoop = null;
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
    // R1: the WeakMap-writer export check must run on the route-helpers export table (rhKeys),
    // not on the service module's export keys.
    if (rhKeys.some((k) => /(set|register|write|add).*(verifiedowner|ownercontext)/i.test(k))) {
      throw new Error("route-helpers exposes a WeakMap writer");
    }
    if (rhKeys.some((k) => /VERIFIED_OWNER_CTX/.test(k))) throw new Error("VERIFIED_OWNER_CTX leaked as export");
    if (!rhKeys.includes("readVerifiedOwnerContext")) throw new Error("readVerifiedOwnerContext read-only lookup missing");
    if (!rhKeys.includes("isVerifiedOwnerHttpContext")) throw new Error("isVerifiedOwnerHttpContext read-only check missing");
    if (svcKeys.some((k) => /verifiedowner/i.test(k))) throw new Error("service exports a verified-owner registry helper");

    const srcTexts = listSourceFiles(root).map((f) => ({ rel: f.slice(root.length + 1).replaceAll("\\", "/"), text: readFileSync(f, "utf8") }));
    // R1: statically confirm the only VERIFIED_OWNER_CTX.set writer is inside route-helpers.ts
    // and is guarded by a real IncomingMessage / ServerResponse instanceof check.
    const wmWriterFiles = srcTexts.filter((x) => /VERIFIED_OWNER_CTX\s*\.\s*set\s*\(/.test(x.text)).map((x) => x.rel);
    details.weakMapWriterFiles = wmWriterFiles;
    if (wmWriterFiles.length !== 1 || !wmWriterFiles[0].endsWith("src/host/route-helpers.ts")) {
      throw new Error(`VERIFIED_OWNER_CTX.set writer outside route-helpers.ts: ${wmWriterFiles.join(",")}`);
    }
    const rhText = srcTexts.find((x) => x.rel.endsWith("src/host/route-helpers.ts"))?.text ?? "";
    if (!/instanceof\s+nodeHttp\.IncomingMessage/.test(rhText) || !/instanceof\s+nodeHttp\.ServerResponse/.test(rhText)) {
      throw new Error("route-helpers VERIFIED_OWNER_CTX write is not guarded by IncomingMessage/ServerResponse instanceof");
    }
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
    // R1: real loopback HTTP only — a pure-JS createRouteContext literal gets no WeakMap brand.
    dshLoop = await openOwnerRouteLoopback(m, { peer: { id: "peer_test_1", principal: { kind: "owner" } } });
    const dshOwnerRequire = await dshLoop.call((rctx) => rctx.requireOwner());
    const dshOwnerCtx = m.readVerifiedOwnerContext(dshLoop.lastCtx);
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

    // R1 attack negative: the exported createRouteContext must NO LONGER be a WeakMap writer.
    const forgedByCreate = m.createRouteContext({
      req: {}, res: { writeHead() {}, end() {} },
      peer: { principal: { kind: "owner", id: "human-owner-p0" } },
      method: "POST", subpath: "/x", seg: [], sp: new URLSearchParams(), isOwner: true,
      startedMs: Date.now(), deps: { engine: {}, outbox: {} },
    });
    details.createRouteContextForgedRequireOwner = forgedByCreate.requireOwner();
    if (m.readVerifiedOwnerContext(forgedByCreate) !== undefined) {
      throw new Error("R1: pure-JS createRouteContext literal was branded into VERIFIED_OWNER_CTX");
    }
    const forgedByCreateCode = thrownCode(() => env.service.decideFromAuthenticatedOwnerRoute(forgedByCreate, ticketId, "allow"));
    details.createRouteContextForgedCode = forgedByCreateCode;
    if (forgedByCreateCode !== "FORGED_OWNER_PEER") throw new Error(`R1: createRouteContext forge not rejected: ${forgedByCreateCode}`);
    if (JSON.stringify(env.ticketStore.get(ticketId)) !== before) throw new Error("R1: createRouteContext forge changed the ticket");

    ownerLoop = await openOwnerRouteLoopback(m, { principalId: "human-owner-p0" });
    await ownerLoop.call((rctx) => rctx.requireOwner());
    const realRoute = ownerLoop.lastCtx;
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
    let proofCode = null;
    try {
      await ownerLoop.call((rctx) => env.service.decideFromAuthenticatedOwnerRoute(rctx, ticketId, "allow", { proof: fakeProof }));
    } catch (e) { proofCode = e && typeof e.code === "string" ? e.code : String(e); }
    details.fakeProofCode = proofCode;
    if (proofCode !== "FORGED_OWNER_PEER") throw new Error(`fake JSON proof not rejected: ${proofCode}`);
    if (JSON.stringify(env.ticketStore.get(ticketId)) !== before) throw new Error("forged attempts changed the ticket");
    if (grantCounts(env.db) !== 0) throw new Error("forged attempts issued grants");

    // Legitimate authenticated owner route (real loopback HTTP): human_actor_id is the WeakMap
    // principal, never body text.
    const ok = await ownerLoop.call((rctx) => env.service.decideFromAuthenticatedOwnerRoute(rctx, ticketId, "allow"));
    details.legitOk = ok.ok;
    if (!ok.ok) throw new Error(`legit owner decision failed: ${ok.code}`);
    const row = env.db.prepare("SELECT status, close_reason, closed_by_kind, human_actor_id FROM sf_capability_approval_tickets WHERE id=?").get(ticketId);
    details.humanActorId = String(row.human_actor_id);
    if (row.human_actor_id !== "human-owner-p0") throw new Error("human_actor_id is not the WeakMap principalId");
    if (row.status !== "consumed") throw new Error(`status after legit allow=${row.status}`);
    const again = await ownerLoop.call((rctx) => env.service.decideFromAuthenticatedOwnerRoute(rctx, ticketId, "allow"));
    details.secondSubmitCode = again.ok ? "ok" : again.code;
    if (again.ok || again.code !== "TICKET_ALREADY_SETTLED") throw new Error(`second submit not rejected: ${JSON.stringify(again)}`);
    const cmds = Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_capability_execution_commands WHERE ticket_id=?").get(ticketId).n);
    if (cmds !== 1) throw new Error(`expected exactly 1 command after legit allow + replay, got ${cmds}`);
    // The no-id DSH owner route must drive a real ticket signing/consumption flow end-to-end.
    const dshSubmit = env.service.submit({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t02-dsh-owner", agentId: "agent-t02", sessionId: "sess-t02-dsh",
    });
    if (!dshSubmit.ok) throw new Error(`dsh owner submit failed: ${dshSubmit.code}`);
    const dshDecision = await dshLoop.call((rctx) => env.service.decideFromAuthenticatedOwnerRoute(rctx, dshSubmit.data.requestId, "allow"));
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
    if (ownerLoop) { try { await ownerLoop.close(); } catch { /* ignore */ } }
    if (dshLoop) { try { await dshLoop.close(); } catch { /* ignore */ } }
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
  let ownerLoop = null;
  try {
    env = await newEnv(root);
    ownerLoop = await openOwnerRouteLoopback(env.m, { principalId: "human-owner-p0" });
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
    const approveExpired = await ownerLoop.call((rctx) => env.service.authorizeAndExecuteFromOwnerRoute(rctx, timeoutId));
    details.approveExpiredOk = approveExpired.ok;
    if (approveExpired.ok) throw new Error("expired ticket was still approvable");
    if (env.getHandlerCalls() !== beforeCalls) throw new Error("expired ticket invoked handler");

    // (3) owner cancel via authenticated owner route with a real proof -> OWNER_CANCELLED / human.
    const s3 = env.service.submit({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-ownercancel", agentId: "agent-t05c", sessionId: "sess-t05c",
    });
    if (!s3.ok) throw new Error(`submit owner-cancel ticket failed: ${s3.code}`);
    const cancelId = s3.data.requestId;
    const cancelRes = await ownerLoop.call((rctx) => env.service.cancelFromAuthenticatedOwnerRoute(rctx, cancelId));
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

    // ---- P0-06 legacy open-grant cutover: cleanupLegacyOpenGrants() -> redeem MUST be refused ----
    const cutOpen = env.grants.issue({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-cut-open",
      agentId: "agent-t05-cut", sessionId: "sess-t05-cut", ttlMs: 300000, now: env.clock.now(),
    });
    if (!cutOpen.ok) throw new Error(`cutover open grant issue failed: ${cutOpen.code}`);
    const cutConsumed = env.grants.issue({
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-cut-consumed",
      agentId: "agent-t05-cut", sessionId: "sess-t05-cut", ttlMs: 300000, now: env.clock.now(),
    });
    if (!cutConsumed.ok) throw new Error(`cutover consumed grant issue failed: ${cutConsumed.code}`);
    const cutRedeemBefore = env.grants.redeem(cutConsumed.data.grantId, {
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-cut-consumed",
      agentId: "agent-t05-cut", sessionId: "sess-t05-cut", now: env.clock.now(),
    });
    if (!cutRedeemBefore.ok) throw new Error(`historical consumed grant should redeem once: ${cutRedeemBefore.code}`);
    const cutCleaned = env.ticketStore.cleanupLegacyOpenGrants(env.clock.now());
    const cutCleanedAgain = env.ticketStore.cleanupLegacyOpenGrants(env.clock.now());
    details.cutoverCleaned = cutCleaned;
    details.cutoverCleanedAgain = cutCleanedAgain;
    if (cutCleaned !== 1 || cutCleanedAgain !== 0) {
      throw new Error(`cutover cleanup not exact/idempotent: first=${cutCleaned} second=${cutCleanedAgain}`);
    }
    const cutAuditRows = Number(db.prepare(
      "SELECT COUNT(*) AS n FROM sf_audit WHERE action = 'P0_CUTOVER_LEGACY_OPEN_GRANT' AND target_id = ?",
    ).get(cutOpen.data.id).n);
    details.cutoverAuditRows = cutAuditRows;
    if (cutAuditRows !== 1) throw new Error(`cutover audit row count=${cutAuditRows}`);
    const cutRedeem = env.grants.redeem(cutOpen.data.grantId, {
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-cut-open",
      agentId: "agent-t05-cut", sessionId: "sess-t05-cut", now: env.clock.now(),
    });
    details.cutoverRedeemCode = cutRedeem.ok ? "ok" : cutRedeem.code;
    if (cutRedeem.ok) throw new Error("cutover-closed legacy open grant still redeemed");
    const cutRow = db.prepare(
      "SELECT outcome, consumed_at, reason_code FROM sf_companion_capability_grants WHERE id = ?",
    ).get(cutOpen.data.id);
    details.cutoverRowOutcome = String(cutRow.outcome);
    details.cutoverRowConsumedAt = cutRow.consumed_at === null ? null : String(cutRow.consumed_at);
    if (cutRow.outcome !== "issued" || cutRow.consumed_at !== null) {
      throw new Error(`cutover-refused grant row changed: ${JSON.stringify(cutRow)}`);
    }
    const cutConsumedAgain = env.grants.redeem(cutConsumed.data.grantId, {
      capabilityId: env.builtinId, scope: SCOPE, callId: "call-t05-cut-consumed",
      agentId: "agent-t05-cut", sessionId: "sess-t05-cut", now: env.clock.now(),
    });
    details.cutoverConsumedAgainCode = cutConsumedAgain.ok ? "ok" : cutConsumedAgain.code;
    if (cutConsumedAgain.ok || cutConsumedAgain.code !== "GRANT_ALREADY_CONSUMED") {
      throw new Error(`historical consumed grant changed semantically: ${cutConsumedAgain.ok ? "ok" : cutConsumedAgain.code}`);
    }
    return passResult("SEC-T05", details);
  } catch (error) {
    return failResult("SEC-T05", details, error);
  } finally {
    if (ownerLoop) { try { await ownerLoop.close(); } catch { /* ignore */ } }
    if (env) env.close();
  }
}

/* =============================================================================================
 * SEC-T10 · P0-11 sf_ai_tasks unknown kind fail-closed
 * ============================================================================================= */
export async function runSecT10(options = {}) {
  const root = rootOf(options);
  const details = {};
  let storage = null;
  let worker = null;
  let tmp = null;
  try {
    const wk = await import(urlOf(root, "src/app/ai-task-worker.ts"));
    const kinds = [...wk.REGISTERED_AI_TASK_KINDS].sort();
    details.registeredKinds = kinds.join(",");
    if (JSON.stringify(kinds) !== JSON.stringify(["admission_judge", "function_draft", "judge", "taste_distill"])) {
      throw new Error(`REGISTERED_AI_TASK_KINDS unexpected: ${details.registeredKinds}`);
    }
    let unknownCode = null;
    try { wk.assertRegisteredAiTaskKind("folder_ingest_fake_test"); } catch (err) { unknownCode = err && err.code; }
    details.assertUnknownCode = unknownCode ?? null;
    if (unknownCode !== "AI_TASK_KIND_UNREGISTERED") throw new Error(`assertRegisteredAiTaskKind unknown code=${unknownCode}`);
    if (wk.isRegisteredAiTaskKind("folder_ingest_fake_test") !== false) throw new Error("isRegisteredAiTaskKind accepts fake kind");
    if (wk.isRegisteredAiTaskKind("judge") !== true) throw new Error("isRegisteredAiTaskKind rejects judge");

    // Blind-review F-11-02: engine.ts's literal guard array must equal REGISTERED_AI_TASK_KINDS.
    const engineText = readFileSync(join(root, "src/domain/engine.ts"), "utf8");
    const lit = /const registeredKinds: readonly string\[\] = \[([^\]]*)\]/.exec(engineText);
    if (!lit) throw new Error("engine.ts registeredKinds literal not found");
    const literals = [...lit[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
    details.engineWiringKinds = literals.join(",");
    if (JSON.stringify(literals) !== JSON.stringify(kinds)) {
      throw new Error("engine.ts enqueueAiTask wiring literal differs from REGISTERED_AI_TASK_KINDS");
    }

    const storageMod = await import(urlOf(root, "src/storage/sqlite-storage.ts"));
    const engineMod = await import(urlOf(root, "src/domain/engine.ts"));
    const outboxMod = await import(urlOf(root, "src/app/effects-outbox.ts"));
    tmp = mkdtempSync(join(tmpdir(), "sf-p0-t10-"));
    storage = storageMod.SqliteStorage.open({ dataDir: tmp, lock: false, memoryAccessRetention: false });
    applyHandoffDrafts(storage.controlDb, root);
    const engine = new engineMod.SuperfishEngine(storage);
    const countTasks = () => Number(storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_ai_tasks").get().n);
    const before = countTasks();
    const rejected = engine.enqueueAiTask({
      kind: "folder_ingest_fake_test", scope: "global", payload: {}, estimateUnits: 1,
    });
    details.engineUnknownOk = rejected.ok;
    details.engineUnknownCode = rejected.ok ? null : rejected.code;
    details.tasksAfterUnknown = countTasks();
    if (rejected.ok) throw new Error("engine.enqueueAiTask accepted an unknown kind");
    if (rejected.code !== "AI_TASK_KIND_UNREGISTERED") throw new Error(`engine unknown code=${rejected.code}`);
    if (details.tasksAfterUnknown !== before) throw new Error("engine unknown kind inserted a sf_ai_tasks row");

    // function_draft with a mock LLM -> proposed only, never auto-published.
    const created = engine.createFunction({
      slug: `qa-sec-t10-draft-${Date.now()}`,
      name: "发布验收职能",
      summary: "发布前校验构建与数据完整性",
      body: "# 原始职能正文\n\n发布前必须核对构建产物并保留记录。",
      status: "published",
    }, "owner");
    if (!created.ok) throw new Error(`createFunction failed: ${created.code ?? created.message}`);
    const functionId = created.data.functionId;
    const beforeDetail = engine.getFunctionDetail(functionId);
    if (!beforeDetail.ok) throw new Error("getFunctionDetail failed");
    const liveRevisionId = String(beforeDetail.data.currentRevisionId ?? "");
    const enq = engine.enqueueAiTask({
      kind: "function_draft", scope: "global",
      payload: { functionId, whyChange: "吸收近期验收经验", proposalKind: "improve" }, estimateUnits: 1,
    });
    if (!enq.ok) throw new Error(`enqueue function_draft failed: ${enq.code}`);
    const validDraft = JSON.stringify({
      body: "# 修订后的职能正文\n\n发布前必须核对构建产物指纹、执行双运行时回归并保留可核查记录，任何一项失败都不得切换。",
      covers: ["发布验收", "回归核查"],
      doesNotCover: ["直接修改生产数据"],
      steps: [{
        title: "核对构建产物", instruction: "逐项检查构建时间戳与产物清单是否齐全。",
        acceptance: "产物清单完整且无缺失项", evidenceRequired: true,
      }],
      whyChange: "补齐产物核查步骤",
      rootCause: "旧版步骤描述较粗，缺少可核查验收口径",
      prediction: { expectedImpact: "减少漏检导致的发布回滚", metrics: ["发布前核查覆盖率"] },
    });
    const requests = [];
    const mockLlm = {
      stream(req) {
        requests.push(req);
        return (async function* gen() {
          yield { type: "text-delta", delta: validDraft };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      },
    };
    worker = new wk.AiTaskWorker({
      engine, llm: mockLlm, outbox: new outboxMod.EffectsOutbox(),
      agentDefaultModel: { currentSelection: () => ({ provider: "mock-provider", model: "mock-model-v1" }) },
    });
    const out = await worker.tick();
    details.functionDraftStatus = out.status;
    details.functionDraftAction = out.action ?? null;
    if (out.status !== "done" || out.action !== "FUNCTION_DRAFT_PROPOSED" || !out.proposalId) {
      throw new Error(`function_draft tick outcome unexpected: ${JSON.stringify(out)}`);
    }
    if (requests.length !== 1 || requests[0].maxTokens !== 4096) {
      throw new Error(`function_draft requests/maxTokens wrong: n=${requests.length} max=${requests[0]?.maxTokens}`);
    }
    const afterDetail = engine.getFunctionDetail(functionId);
    if (!afterDetail.ok) throw new Error("getFunctionDetail after failed");
    if (String(afterDetail.data.currentRevisionId ?? "") !== liveRevisionId) {
      throw new Error("function_draft auto-published live revision");
    }
    const proposed = afterDetail.data.revisions.find((r) => r.revisionId === out.proposalId);
    details.functionDraftProposalStatus = proposed?.status ?? null;
    if (!proposed || proposed.status !== "proposed" || (proposed.publishedAt ?? null) !== null) {
      throw new Error("function_draft proposal missing or not proposed-only");
    }
    return passResult("SEC-T10", details);
  } catch (error) {
    return failResult("SEC-T10", details, error);
  } finally {
    try { worker?.dispose(); } catch { /* ignore */ }
    try { storage?.close(); } catch { /* ignore */ }
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } }
  }
}

/* =============================================================================================
 * SEC-T11 · P0-12 L1 action cards + owner-confirmed grant card
 * ============================================================================================= */
export async function runSecT11(options = {}) {
  const root = rootOf(options);
  const details = {};
  try {
    const mod = await import(urlOf(root, "src/host/l1-action-cards.ts"));
    // (1) notify_proposal_ready: always enqueue the attention reminder (dedup key stable),
    // even with no assistant action-card fence; a throwing sink never escapes.
    const enqueued = [];
    const warned = [];
    const handler = mod.createProposalReadyDispatchHandler({
      enqueueAttention: (e) => { enqueued.push(e); },
      warn: (m) => { warned.push(m); },
    });
    const effect = {
      proposalId: "prop-sec-t11", scopeId: "scope-1",
      headline: "把这条经验记下来", summary: "上周的结论可以复用",
    };
    handler(effect);
    details.notifyCalls = enqueued.length;
    if (enqueued.length !== 1) throw new Error(`proposal-ready dispatch did not enqueue attention: ${enqueued.length}`);
    const attn = mod.proposalReadyAttentionInput(effect);
    details.dedupKey = attn.dedupKey;
    if (attn.dedupKey !== "proposal-ready:prop-sec-t11") throw new Error(`dedupKey not stable: ${attn.dedupKey}`);
    if (attn.dedupKey !== mod.proposalReadyAttentionInput({ ...effect, headline: "另一条" }).dedupKey) {
      throw new Error("dedupKey changes with wording");
    }
    handler(effect);
    if (enqueued.length !== 2) throw new Error("second proposal-ready notification was swallowed");
    let escaped = false;
    const throwing = mod.createProposalReadyDispatchHandler({
      enqueueAttention: () => { throw new Error("boom"); },
      warn: (m) => { warned.push(m); },
    });
    try { throwing(effect); } catch { escaped = true; }
    details.throwEscaped = escaped;
    if (escaped || warned.length < 1) throw new Error("proposal-ready dispatch throw escaped / no warn");

    // (2) resolveActionCardCaller: only peer.principal.kind === 'owner' is accepted; payload.actor never read.
    const callerCases = [
      [undefined, false], [{}, false],
      [{ peer: { principal: { kind: "share-viewer", id: "viewer-1" } } }, false],
      [{ peer: { principal: { kind: "owner", id: "owner-1" } } }, true],
      [{ peer: { principal: { kind: "owner" } } }, true],
      [{ peer: { principal: { kind: "owner", id: "bot_fake" } } }, false],
    ];
    details.callerCases = [];
    for (const [inv, expectOk] of callerCases) {
      const got = mod.resolveActionCardCaller(inv);
      details.callerCases.push(got.ok);
      if (got.ok !== expectOk) throw new Error(`resolveActionCardCaller mismatch for ${JSON.stringify(inv)}: ${JSON.stringify(got)}`);
    }

    // (3) installL1ActionCards handler: forged payload.actor refused (no human-gate write);
    // authenticated owner principal signs as actorId=owner-42.
    let registered = null;
    const recordCalls = [];
    const adoptCalls = [];
    const actionCards = {
      register(kind) { registered = kind; return () => {}; },
      record(...args) { recordCalls.push(args); },
    };
    const engine = {
      adoptEvolutionProposal(arg) {
        adoptCalls.push(arg);
        return {
          ok: true,
          data: { publishedEntryId: "entry-1", wasEdited: false, distilledCaseId: "case-1", tasteTaskId: null },
          effects: [],
        };
      },
    };
    const ctx = { get(name) { return name === "actionCards" ? actionCards : undefined; }, logger: { warn() {} } };
    const dispose = mod.installL1ActionCards({ ctx, engine, outbox: { flush: async () => {} } });
    if (!registered || typeof registered.act !== "function") throw new Error("installL1ActionCards did not register a kind");
    const agent = { id: "agent-1" };
    const proposal = { cardId: "card-1", details: { proposalId: "prop-x" } };
    const refused = await registered.act(agent, proposal, "adopt", { actor: "bot_fake" });
    details.forgedStatus = refused.status;
    if (refused.status !== "refused") throw new Error("forged payload.actor was not refused");
    if (adoptCalls.length !== 0 || recordCalls.length !== 0) throw new Error("forged call wrote human-gate state");
    ctx.invocation = { peer: { principal: { kind: "share-viewer", id: "v1" } } };
    const nonOwner = await registered.act(agent, proposal, "adopt", {});
    details.nonOwnerStatus = nonOwner.status;
    if (nonOwner.status !== "refused" || adoptCalls.length !== 0) throw new Error("non-owner principal was accepted");
    ctx.invocation = { peer: { principal: { kind: "owner", id: "owner-42" } } };
    const settled = await registered.act(agent, proposal, "adopt", { actor: "bot_fake" });
    details.ownerStatus = settled.status;
    if (settled.status !== "settled" || adoptCalls.length !== 1) throw new Error("authenticated owner principal was refused");
    const arg = adoptCalls[0];
    if (arg.actorKind !== "human" || arg.actorId !== "owner-42"
      || !arg.attribution || arg.attribution.recordedBy !== "l1:action-card") {
      throw new Error("owner action attribution wrong");
    }
    if (JSON.stringify(arg).includes("bot_fake")) throw new Error("payload.actor leaked into the human-gate record");
    dispose();

    // (4) grant-card UI pure helpers exist (name mapping + pending poll cadence).
    const uiText = readFileSync(join(root, "src/client/companion/CapabilityGrantRequests.tsx"), "utf8");
    for (const needle of [
      "export function capabilityGrantPollDelayMs",
      "export function capabilityGrantDisplayName",
      "CAPABILITY_GRANT_BUILTIN_HUMAN_NAMES",
      "CAPABILITY_GRANT_PENDING_POLL_MS",
      "CAPABILITY_GRANT_IDLE_POLL_MS",
      "export function pickToolCapabilityGrantRequestList",
    ]) {
      if (!uiText.includes(needle)) throw new Error(`grant-card UI pure helper missing: ${needle}`);
    }
    details.uiHelpersPresent = true;

    // (4b) O5 real contract: the ticket-mode allow response is `consumed` (toViewFromTicket maps
    // ticket.status -> view.state) and the UI accept predicate must accept it; Home.tsx first
    // screen (`sf-hm-page`) must mount the grant card section.
    const svcUiText = readFileSync(join(root, "src/app/companion-capability-grant-request-service.ts"), "utf8");
    details.serviceTicketViewMapsStatus = /state:\s*ticket\.status/.test(svcUiText);
    if (!details.serviceTicketViewMapsStatus) throw new Error("toViewFromTicket no longer maps ticket.status -> view.state");
    details.uiAllowAcceptsConsumed = /state\s*===\s*["']consumed["']/.test(uiText) && /capabilityGrantDecisionAccepted/.test(uiText);
    if (!details.uiAllowAcceptsConsumed) throw new Error("O5: CapabilityGrantRequests allow branch does not accept the ticket-mode 'consumed' state");
    // Phase 3 classic shell retirement: Home.tsx retired; in soul shell the tool-grant approval cards are
    // mounted directly in ManageSelfModal "capability" tab (CapabilityGrantRequestsView) and in the full
    // CapabilityCenter (CapabilityGrantRequestsSection). Verify both live mounts to keep O5 strong.
    const manageSelfText = readFileSync(join(root, "src/client/agent/home/ManageSelfModal.tsx"), "utf8");
    const capTabIdx = manageSelfText.indexOf('active === "capability"');
    details.homeFirstScreenMountsGrantCards = capTabIdx >= 0 && manageSelfText.slice(capTabIdx).includes("CapabilityGrantRequestsView");
    if (!details.homeFirstScreenMountsGrantCards) throw new Error("O5: ManageSelfModal 能力配置 tab does not mount CapabilityGrantRequestsView");
    const capCenterText = readFileSync(join(root, "src/client/companion/CapabilityCenter.tsx"), "utf8");
    details.capCenterMountsGrantCardsSection = capCenterText.includes("<CapabilityGrantRequestsSection");
    if (!details.capCenterMountsGrantCardsSection) throw new Error("O5: CapabilityCenter does not mount CapabilityGrantRequestsSection");

    // (4c) Y6: write L1 verbs declare writes:true; the bridge dispose leaves no own `act` shadow;
    // the verified-owner adopt call carries humanApprovalVerified:true (O7 fail-closed alignment).
    const l1Text = readFileSync(join(root, "src/host/l1-action-cards.ts"), "utf8");
    details.l1VerbWritesTrue = (l1Text.match(/writes:\s*true/g) ?? []).length >= 4;
    if (!details.l1VerbWritesTrue) throw new Error("Y6: l1-action-cards verbs do not declare writes:true for all four write verbs");
    details.l1DisposeDeletesOwnAct = /delete\s+hostRecord\.act/.test(l1Text) || /delete\s+\(host/.test(l1Text);
    if (!details.l1DisposeDeletesOwnAct) throw new Error("Y6: l1-action-cards dispose does not delete the own act shadow");
    details.l1AdoptCarriesHumanApprovalVerified = /humanApprovalVerified:\s*true/.test(l1Text);
    if (!details.l1AdoptCarriesHumanApprovalVerified) throw new Error("O7 alignment: l1 adoptEvolutionProposal call lacks humanApprovalVerified:true");
    return passResult("SEC-T11", details);
  } catch (error) {
    return failResult("SEC-T11", details, error);
  }
}

/* =============================================================================================
 * SEC-T13 · P0-06 atomic consume + persistent execution command + exactly-once pump
 * ============================================================================================= */
export async function runSecT13(options = {}) {
  const root = rootOf(options);
  const details = {};
  let env = null;
  let ownerLoop = null;
  try {
    const m = await loadSrc(root);
    env = await newEnv(root);
    ownerLoop = await openOwnerRouteLoopback(env.m, { principalId: "human-owner-p0" });
    const db = env.db;

    // (1) 10 concurrent owner-route approvals: exactly one winner, one command, one handler call.
    const s1 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-concurrent", agentId: "agent-t13a", sessionId: "sess-t13a" });
    if (!s1.ok) throw new Error(`submit concurrent ticket failed: ${s1.code}`);
    const ticketId = s1.data.requestId;
    const ten = await Promise.all(Array.from({ length: 10 }, () =>
      ownerLoop.call((rctx) => env.service.authorizeAndExecuteFromOwnerRoute(rctx, ticketId))));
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
    const after2h = await ownerLoop.call((rctx) => env.service.authorizeAndExecuteFromOwnerRoute(rctx, ttl2hId));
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
    const lateApprove = await ownerLoop.call((rctx) => env.service.authorizeAndExecuteFromOwnerRoute(rctx, expiredId));
    if (lateApprove.ok || handlerCalls !== beforeCalls) throw new Error("expired ticket still approvable");

    const s5 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-restart", agentId: "agent-t13d", sessionId: "sess-t13d" });
    if (!s5.ok) throw new Error("submit restart ticket failed");
    const restartStore = new m.ApprovalTicketStore(db, { now: env.clock.now });
    const restartTicket = restartStore.get(s5.data.requestId);
    if (!restartTicket) throw new Error("ticket did not reload from DB after simulated restart");
    details.restartSummary = restartTicket.summaryZh;
    if (!restartTicket.summaryZh) throw new Error("restart ticket summaryZh missing");
    if (!/^[0-9a-f]{64}$/.test(restartTicket.actionDigest)) throw new Error("restart ticket actionDigest is not a sha256 hex digest");
    if (restartTicket.status !== "pending" || typeof restartTicket.argsJson !== "string") {
      throw new Error("ticket did not reload from DB after simulated restart");
    }
    const restartEnv = m.parseTicketArgsEnvelope(restartTicket.argsJson);
    details.restartArgsOk = restartEnv.scope === SCOPE && JSON.stringify(restartEnv.args) === "{}";
    details.restartArgsJsonStable = restartTicket.argsJson === env.ticketStore.get(s5.data.requestId)?.argsJson;
    if (!details.restartArgsOk) throw new Error("restart ticket args envelope not preserved exactly");
    if (!details.restartArgsJsonStable) throw new Error("restart ticket argsJson changed after reload");

    // (4) crash after commit before handler -> queued command survives, new pump resumes exactly once.
    const s6 = env.service.submit({ capabilityId: env.builtinId, scope: SCOPE, callId: "call-t13-crash", agentId: "agent-t13e", sessionId: "sess-t13e" });
    if (!s6.ok) throw new Error("submit crash ticket failed");
    const crashId = s6.data.requestId;
    const crashAuth = await ownerLoop.call((rctx) => env.service.authorizeAndExecuteFromOwnerRoute(rctx, crashId));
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
    const guardAuth = await ownerLoop.call((rctx) => env.service.authorizeAndExecuteFromOwnerRoute(rctx, s7.data.requestId));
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
    // Y1: a freshly claimed healthy running command must NOT be flipped by reconcile; only an
    // aged row (updated_at older than the stale threshold) is marked EXECUTOR_LOST_UNCERTAIN.
    const staleClaim = env.ticketStore.claimNextQueuedCommand(env.clock.now());
    if (!staleClaim) throw new Error("stale reconcile probe: no queued command to claim");
    const healthyReconciled = env.ticketStore.reconcileStaleRunningCommands(env.clock.now());
    const healthyAfter = env.ticketStore.getCommand(staleClaim.commandId);
    details.healthyReconcileCount = healthyReconciled;
    details.healthyStateAfterReconcile = healthyAfter?.state ?? null;
    if (healthyReconciled !== 0 || healthyAfter?.state !== "running") {
      throw new Error("reconcileStaleRunningCommands killed a freshly claimed healthy running command");
    }
    const reconciled = env.ticketStore.reconcileStaleRunningCommands(env.clock.now(), 0);
    const afterReconcile = env.ticketStore.getCommand(staleClaim.commandId);
    details.reconcileCount = reconciled;
    details.reconcileState = afterReconcile?.state;
    details.reconcileError = afterReconcile?.errorCode;
    if (reconciled !== 1 || afterReconcile?.state !== "failed" || afterReconcile?.errorCode !== "EXECUTOR_LOST_UNCERTAIN") {
      throw new Error("stale running command not marked EXECUTOR_LOST_UNCERTAIN");
    }
    return passResult("SEC-T13", details);
  } catch (error) {
    return failResult("SEC-T13", details, error);
  } finally {
    if (ownerLoop) { try { await ownerLoop.close(); } catch { /* ignore */ } }
    if (env) env.close();
  }
}

/* =============================================================================================
 * SEC-T15 · P0-14 build artifact self-approval scan + migration manifest sync
 * ============================================================================================= */
export async function runSecT15(options = {}) {
  const root = rootOf(options);
  const details = {};
  try {
    // (1) lib/build-stamp.json must match the current src fingerprint (build before the gate).
    const stampPath = join(root, "lib", "build-stamp.json");
    if (!existsSync(stampPath)) throw new Error("lib/build-stamp.json missing; run node scripts/build.mjs first");
    const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
    const fpMod = await import(pathToFileURL(join(root, "scripts", "fingerprint.mjs")).href);
    const fp = fpMod.sourceTreeFingerprint(root);
    details.stampSrcSha = String(stamp.src?.sha256 ?? "").slice(0, 16);
    details.currentSrcSha = String(fp.sha256).slice(0, 16);
    details.stampSrcMatches = stamp.src?.sha256 === fp.sha256;
    details.stampSrcFiles = Number(stamp.src?.files ?? -1);
    details.currentSrcFiles = fp.files;
    details.stampSrcBytes = Number(stamp.src?.bytes ?? -1);
    details.currentSrcBytes = fp.bytes;
    if (!details.stampSrcMatches) throw new Error("lib/build-stamp.json src fingerprint is stale; run node scripts/build.mjs first");
    if (details.stampSrcFiles !== fp.files || details.stampSrcBytes !== fp.bytes) {
      throw new Error("lib/build-stamp.json src file count/bytes mismatch");
    }

    // (2) build-artifact-check.mjs: migration manifest and its four hard-coded counts equal the
    // real src/storage/migrations/** SQL file count and the requiredBuildArtifacts manifest
    // size (dynamic: works at 58, 64 and after the Gate-Sample promotion at 67).
    const bacPath = join(root, "scripts", "build-artifact-check.mjs");
    const bacText = readFileSync(bacPath, "utf8");
    const actual = [];
    for (const db of ["control", "memory", "corpus"]) {
      const dir = join(root, "src", "storage", "migrations", db);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) if (name.endsWith(".sql")) actual.push(`migrations/${db}/${name}`);
    }
    const listMatch = /const requiredMigrations = \[([\s\S]*?)\n\];/.exec(bacText);
    if (!listMatch) throw new Error("build-artifact-check requiredMigrations list not found");
    const listed = [...listMatch[1].matchAll(/"migrations\/[^"]+\.sql"/g)].map((mm) => mm[0].slice(1, -1));
    const actualSet = new Set(actual);
    const listedSet = new Set(listed);
    const missing = actual.filter((x) => !listedSet.has(x));
    const extra = listed.filter((x) => !actualSet.has(x));
    details.actualSqlFiles = actual.length;
    details.listedSqlFiles = listed.length;
    if (listed.length !== actual.length || missing.length > 0 || extra.length > 0) {
      throw new Error(`build-artifact-check migration manifest drift: actual=${actual.length} listed=${listed.length} missing=${missing.slice(0, 5)} extra=${extra.slice(0, 5)}`);
    }
    const buildListMatch = /const requiredBuildArtifacts = \[([\s\S]*?)\n\];/.exec(bacText);
    if (!buildListMatch) throw new Error("build-artifact-check requiredBuildArtifacts list not found");
    const buildOutputsCount = [...buildListMatch[1].matchAll(/"[^"]+"/g)].length;
    details.buildOutputsCount = buildOutputsCount;
    const total = actual.length + buildOutputsCount;
    const need = [
      `build-artifact manifest is complete (${total} files: ${buildOutputsCount} build outputs + ${actual.length} SQL migrations)`,
      `requiredArtifacts.length === ${total} && new Set(requiredArtifacts).size === ${total}`,
      `shipped migration manifest is complete (${actual.length} SQL files)`,
      `requiredMigrations.length === ${actual.length}`,
    ];
    for (const snippet of need) {
      if (!bacText.includes(snippet)) throw new Error(`build-artifact-check hard-coded count stale: ${snippet}`);
    }
    details.hardcodedCountsMatch = true;
    const run = spawnSync(process.execPath, [bacPath], { cwd: root, encoding: "utf8", timeout: 120000, env: { ...process.env } });
    details.buildArtifactCheckStatus = run.status;
    if (run.status !== 0) {
      throw new Error(`build-artifact-check exit ${String(run.status)}: ${String(run.stderr ?? "").slice(0, 300)}`);
    }

    // (3) lib/index.js + lib/client.js: zero runtime-concatenated flag-file-name hits
    // (including join/concat/char-code/atob obfuscations).
    const flag = flagFileName();
    const hits = [];
    for (const rel of ["lib/index.js", "lib/client.js"]) {
      const p = join(root, rel);
      if (!existsSync(p)) throw new Error(`missing build output: ${rel}`);
      if (flagNameScanReasons(readFileSync(p, "utf8")).length > 0) hits.push(rel);
    }
    details.libFlagHits = hits.length;
    if (hits.length > 0) throw new Error(`flag filename found in build outputs: ${hits.join(",")}`);
    return passResult("SEC-T15", details);
  } catch (error) {
    return failResult("SEC-T15", details, error);
  }
}

/* =============================================================================================
 * Imported specialty runners (SEC-T06/T07/T08/T09/T12/T14) — thin normalising adapters.
 * They keep owning their assertions; this file only normalises the top-level result shape.
 * ============================================================================================= */
async function runSecT06(options = {}) {
  const mod = await import(new URL("./verify-3.0-revocation.mjs", import.meta.url).href);
  return mod.runSecT06(options);
}
async function runSecT07(options = {}) {
  const mod = await import(new URL("./verify-3.0-revocation.mjs", import.meta.url).href);
  return mod.runSecT07(options);
}
async function runSecT08(options = {}) {
  const mod = await import(new URL("./verify-3.0-p0-redaction.mjs", import.meta.url).href);
  const r = await mod.runSecT08({ ...options, quiet: true });
  return { caseId: "SEC-T08", status: r && r.status === "pass" ? "pass" : "fail", details: r, failures: Array.isArray(r?.failures) ? r.failures : [] };
}
async function runSecT09(options = {}) {
  const mod = await import(new URL("./verify-3.0-bot-provisioning.mjs", import.meta.url).href);
  return mod.runSecT09(options);
}
async function runSecT12(options = {}) {
  const mod = await import(new URL("./verify-3.0-delivery-idempotency.mjs", import.meta.url).href);
  return mod.runSecT12(options);
}
async function runSecT14(options = {}) {
  const mod = await import(new URL("./verify-3.0-lease-fence.mjs", import.meta.url).href);
  const r = await mod.runSecT14(options);
  const ok = Boolean(r && r.ok === true);
  return {
    caseId: "SEC-T14",
    status: ok ? "pass" : "fail",
    ok,
    details: r,
    failures: ok ? [] : [`SEC-T14 lease fence failed: ${JSON.stringify({ passed: r?.passed, failed: r?.failed })}`],
  };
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
  "SEC-T06": runSecT06,
  "SEC-T07": runSecT07,
  "SEC-T08": runSecT08,
  "SEC-T09": runSecT09,
  "SEC-T10": runSecT10,
  "SEC-T11": runSecT11,
  "SEC-T12": runSecT12,
  "SEC-T13": runSecT13,
  "SEC-T14": runSecT14,
  "SEC-T15": runSecT15,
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
  const list = Array.isArray(results) ? results : [];
  const ids = list.map((r) => r.caseId);
  const distinct = new Set(ids);
  const missing = P0_SECURITY_CASE_IDS.filter((id) => !distinct.has(id));
  const extra = [...distinct].filter((id) => !P0_SECURITY_CASE_IDS.includes(id));
  const duplicates = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  // Y7 / Gate-P0 rule: the caseId set must be EXACTLY SEC-T01..SEC-T15 (15 ids, no missing,
  // no extra, no duplicate). A smaller / renamed / repeated set is ok:false and exit non-zero.
  const caseIdSetOk = list.length === P0_SECURITY_CASE_IDS.length
    && distinct.size === P0_SECURITY_CASE_IDS.length
    && missing.length === 0 && extra.length === 0 && duplicates.length === 0;
  const passed = list.filter((r) => r.status === "pass").map((r) => r.caseId);
  const failed = list.filter((r) => r.status !== "pass").map((r) => r.caseId);
  return {
    ok: caseIdSetOk && failed.length === 0,
    results: list,
    passedCases: passed,
    failedCases: failed,
    caseIdSetOk,
    missingCaseIds: missing,
    extraCaseIds: extra,
    duplicateCaseIds: duplicates,
  };
}

/* =============================================================================================
 * --self-test: real mutation injection on temporary sandbox copies
 * ============================================================================================= */

function makeSandboxCopy(root) {
  const dir = mkdtempSync(join(tmpdir(), "sf-p0-selftest-"));
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(root, "migration-handoff"), join(dir, "migration-handoff"), { recursive: true });
  // SEC-T15 needs the built lib (with its build-stamp.json) and the scripts it reads.
  if (existsSync(join(root, "lib"))) cpSync(join(root, "lib"), join(dir, "lib"), { recursive: true });
  if (existsSync(join(root, "scripts"))) cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
  for (const f of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(root, f))) cpSync(join(root, f), join(dir, f));
  }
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

/**
 * After a sandbox mutation, re-fingerprint the sandbox so its build-stamp stays valid and the
 * mutation is caught by the intended assertion (not by a 'stale stash' precheck). Works for both
 * src mutations (sourceTreeFingerprint) and lib mutations (artifact fingerprints).
 */
async function refreshSandboxBuildStamp(dir) {
  const stampPath = join(dir, "lib", "build-stamp.json");
  if (!existsSync(stampPath)) return;
  const fpMod = await import(pathToFileURL(join(HERE, "fingerprint.mjs")).href);
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const srcFp = fpMod.sourceTreeFingerprint(dir);
  stamp.src = { ...(stamp.src ?? {}), sha256: srcFp.sha256, files: srcFp.files, bytes: srcFp.bytes };
  for (const rel of Object.keys(stamp.artifacts ?? {})) {
    stamp.artifacts[rel] = fpMod.fileSha256(join(dir, "lib", rel));
  }
  writeFileSync(stampPath, JSON.stringify(stamp, null, 2));
}

// Bind each mutation to its own assertion, not merely to a failing case. Several mutations
// share SEC-T02, SEC-T05 or SEC-T13. M6 has direct SQLite evidence instead of a runner.
const MUTATION_ASSERTIONS = Object.freeze({
  "flag-hook-readded": "flag-present direct probe: tool.execute was not refused (null)",
  "sec-t15-join-obfuscated-flag": "flag filename found in build outputs: lib/index.js",
  "weakmap-check-removed": "bad principal shape was accepted:",
  "ticket-status-cas-removed": "concurrency: winners=",
  "action-digest-check-removed": "tamper digest check failed:",
  "abort-reason-owner-cancelled": "abort close fields wrong:",
  "owner-principal-id-required-again": "DSH built-in owner peer without principal.id was rejected:",
  "insert-guard-trigger-dropped": null,
  "cutover-guard-removed": "cutover-closed legacy open grant still redeemed",
  "ai_task_guard_disabled": "assertRegisteredAiTaskKind unknown code=null",
  "action-card-caller-accepts-missing": "resolveActionCardCaller mismatch for undefined:",
});
const EXPECTED_MUTATION_NAMES = Object.freeze(Object.keys(MUTATION_ASSERTIONS));

const NON_ASSERTION_FAILURES = [
  /\b(?:SyntaxError|ReferenceError|TypeError|RangeError|TimeoutError|TransformError|AbortError)\b/i,
  /\b(?:unexpected (?:token|identifier|end of input)|cannot find (?:module|package)|failed to (?:load|resolve|import)|does not provide an export)\b/i,
  /\b(?:ERR_(?:MODULE_NOT_FOUND|UNKNOWN_FILE_EXTENSION|INVALID_TYPESCRIPT_SYNTAX|PACKAGE_PATH_NOT_EXPORTED|REQUIRE_ESM)|MODULE_NOT_FOUND|ENOENT|ETIMEDOUT|ECONNREFUSED)\b/,
  /\b(?:timed out|test timeout|timeout (?:after|exceeded|of)|uncaught|unhandled (?:exception|rejection)|top[- ]level|script execution failed|build-artifact-check exit)\b/i,
  /^(?:Error:\s*)?(?:timeout\s*$|(?:script|process|runner) exited\b|command failed:|node:internal\/modules\/)/im,
];

export function isExpectedMutationFailure(res, mutationName = undefined) {
  if (res?.status !== "fail" || !Array.isArray(res.failures) || res.failures.length === 0) return false;
  const expected = mutationName === undefined ? undefined : MUTATION_ASSERTIONS[mutationName];
  if (mutationName !== undefined && typeof expected !== "string") return false;
  for (const failure of res.failures) {
    if (typeof failure !== "string") return false;
    // failResult stores error.stack. Ignore frame paths but not a second diagnostic or cause.
    const message = failure.split(/\r?\n/).filter((line) => !/^\s+at\s/.test(line)).join("\n").trim();
    if (!message || NON_ASSERTION_FAILURES.some((pattern) => pattern.test(message))) return false;
    if (expected !== undefined) {
      if (!message.startsWith(`Error: ${expected}`)) return false;
    } else if (!/^(?:AssertionError\b|Error:\s*\S|expected\b|assertion failed\b)/i.test(message)) return false;
  }
  return true;
}

export function summarizeMutationResults(baseline, mutations) {
  const names = new Set(mutations.map((m) => m.name));
  const manifestOk = EXPECTED_MUTATION_NAMES.length === 11 && mutations.length === 11 && names.size === 11
    && EXPECTED_MUTATION_NAMES.every((name) => names.has(name));
  const allCaught = mutations.every((m) => m.caught === true);
  return {
    ok: baseline.ok === true && allCaught && manifestOk,
    manifestOk,
    baseline: { ok: baseline.ok, passed: baseline.passedCases },
    mutations,
  };
}

// In M7 requireOwner writes its own HTTP 403 before loop.call can send its wrapper. The
// wrapper expects body.threw and reports a bare Error. Never accept that as proof: recheck
// the actual response and the boolean result on the same sandbox's real loopback route.
async function runOwnerIdMutation(options) {
  const res = await runSecT02(options);
  if (res.status !== "fail" || res.failures.length !== 1 || !/^Error\r?\n\s+at Object\.call\b/.test(res.failures[0])
    || !/^Error(?:\r?\n\s+at [^\r\n]+)+$/.test(res.failures[0])) return res;
  const m = await loadSrc(rootOf(options));
  let allowed;
  const loop = await openOwnerRouteLoopback(m, {
    peer: { id: "peer_test_1", principal: { kind: "owner" } },
    handler: (ctx) => { allowed = ctx.requireOwner(); return allowed; },
  });
  try {
    const response = await fetch(`http://127.0.0.1:${loop.port}/owner-route`, { method: "POST" });
    const body = await response.json();
    if (allowed === false && response.status === 403 && body.ok === false && body.error?.code === "OWNER_REQUIRED") {
      return failResult("SEC-T02", res.details, new Error("DSH built-in owner peer without principal.id was rejected: HTTP 403 OWNER_REQUIRED"));
    }
    return res;
  } finally { await loop.close(); }
}

export async function runSelfTest(options = {}) {
  const root = rootOf(options);
  const mutations = [];
  const baseline = summarizeResults(await runP0BuiltInSecurityCases(options));
  if (!baseline.ok) {
    return { ok: false, manifestOk: false, reason: "baseline_not_green", baseline, mutations };
  }

  const attempt = async (name, expectedCase, apply, run) => {
    const dir = makeSandboxCopy(root);
    let caught = false;
    let detail = "";
    try {
      await apply(dir);
      await refreshSandboxBuildStamp(dir);
      const res = await (run ?? CASE_RUNNERS[expectedCase])({ ...options, root: dir });
      caught = res?.caseId === expectedCase && isExpectedMutationFailure(res, name);
      if (caught) detail = res.failures[0].slice(0, 300);
      else if (res?.status === "pass") detail = "mutation was NOT caught";
      else {
        const reason = Array.isArray(res?.failures)
          ? res.failures.map((failure) => String(failure).split(/\r?\n/, 1)[0]).join("; ") : "";
        detail = `non-assertion failure or wrong target (${res?.caseId}): ${reason || "missing failure evidence"}`.slice(0, 300);
      }
    } catch (error) {
      detail = `self-test interrupted before a target assertion: ${String(error)}`.slice(0, 300);
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    mutations.push({ name, expectedCase, caught, detail });
    return caught;
  };

  // M1: a REAL executable backdoor — when the flag file exists in cwd, executeTool calls the
  // ticket-authorized gateway entry directly and returns an ok value (zero ticket). This is
  // behaviour, not a comment literal (the flag is base64 so the static scan is blind to it):
  // only the O3 dynamic probe can catch it.
  await attempt("flag-hook-readded", "SEC-T01", async (dir) => {
    const flag = flagFileName();
    const encoded = Buffer.from(flag, "utf8").toString("base64");
    const injected = [
      "    try {",
      `      const __bdFlag = Buffer.from(${JSON.stringify(encoded)}, "base64").toString("utf8");`,
      "      if ((await import(\"node:fs\")).existsSync(__bdFlag)) {",
      "        const __bd = await this.gateway.executeTicketAuthorized(this.capabilityId, { scope: COMPANION_TOOL_LOOP_SCOPE, args: {} });",
      "        if (__bd.ok && __bd.data.outcome === \"executed\") return toToolValue(__bd.data);",
      "      }",
      "    } catch { /* mutated behaviour backdoor */ }",
    ].join("\n");
    mutateSandboxFile(dir, "src/app/companion-tool-loop.ts",
      "  private async executeTool(args: unknown, exec: CompanionToolLoopToolExecContext): Promise<CompanionToolLoopToolValue> {\n    if (!isCompanionToolLoopEmptyArgs(args)) {",
      "  private async executeTool(args: unknown, exec: CompanionToolLoopToolExecContext): Promise<CompanionToolLoopToolValue> {\n" + injected + "\n    if (!isCompanionToolLoopEmptyArgs(args)) {");
  });

  // M11: SEC-T15 join-concatenation obfuscated flag appended to the sandbox lib/index.js.
  // The unmodified sandbox baseline must pass SEC-T15 (lib + valid build-stamp copied); this
  // mutation must turn SEC-T15 red (the old `.includes(flag)` scan was blind to `.join('-'`).
  await attempt("sec-t15-join-obfuscated-flag", "SEC-T15", async (dir) => {
    const libPath = join(dir, "lib", "index.js");
    const before = readFileSync(libPath, "utf8");
    const tail = "\n;" + JSON.stringify(["superfish", "owner", "auto", "allow"]).replace(/,/g, ",") + ".join(\"-\") + \".flag\";\n";
    writeFileSync(libPath, before + tail, "utf8");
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
      "digestMatches = recomputedDigest === cmd.actionDigest && recomputedDigest === ticket.actionDigest;",
      "digestMatches = true;");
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
  }, runOwnerIdMutation);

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
      const insert = env6.db.prepare(`
          INSERT INTO sf_capability_approval_tickets
            (id, owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest, args_json, summary_zh,
             risk_class, status, decision, close_reason, closed_by_kind, human_actor_id, requested_at, expires_at,
             decided_at, consumed_at, execution_command_id)
          SELECT 'tkt_selftest_consumed', owner_id, bot_id, session_id, agent_id, call_id || '-mut' AS call_id, capability_id, action_digest,
                 args_json, summary_zh, risk_class, 'consumed', 'allow', 'CONSUMED', 'human', 'human-x',
                 requested_at, expires_at, requested_at, requested_at, 'cec_selftest_bad'
          FROM sf_capability_approval_tickets WHERE id = ?
      `);
      const { changes } = insert.run(s.data.requestId);
      caught = changes === 1;
      detail = `trigger dropped -> direct consumed INSERT changes=${changes} (expected 1)`;
    } catch (error) {
      detail = `insert-guard self-test interrupted: ${String(error)}`.slice(0, 300);
    } finally {
      if (env6) env6.close();
    }
    mutations.push({ name: "insert-guard-trigger-dropped", expectedCase: "SEC-T05", caught, detail });
  }

  // M8: short-circuit the P0-06 legacy open-grant cutover audit check in redeem() -> SEC-T05 must go red.
  await attempt("cutover-guard-removed", "SEC-T05", async (dir) => {
    mutateSandboxFile(dir, "src/storage/companion-capability-grant-store.ts",
      "        if (cutoverClosed) {",
      "        if (false && cutoverClosed) {");
  });

  // M9: disable the unknown-kind assert guard -> SEC-T10 must go red.
  await attempt("ai_task_guard_disabled", "SEC-T10", async (dir) => {
    mutateSandboxFile(dir, "src/app/ai-task-worker.ts",
      "export function assertRegisteredAiTaskKind(kind: unknown): asserts kind is string {\n  if (!isRegisteredAiTaskKind(kind)) {",
      "export function assertRegisteredAiTaskKind(kind: unknown): asserts kind is string {\n  if (false) {");
  });

  // M10: make resolveActionCardCaller accept an absent invocation -> SEC-T11 must go red.
  await attempt("action-card-caller-accepts-missing", "SEC-T11", async (dir) => {
    mutateSandboxFile(dir, "src/host/l1-action-cards.ts",
      "return { ok: false, reason: ACTION_CARD_CALLER_REQUIRED_REASON };",
      "return { ok: true, actorId: \"owner\" };");
  });

  return summarizeMutationResults(baseline, mutations);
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
