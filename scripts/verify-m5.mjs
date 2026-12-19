#!/usr/bin/env node
/**
 * Phase M5 Verification Suite (`scripts/verify-m5.mjs`).
 *
 * Verifies:
 *  1. Strict 6-layer policy engine (zero weak `human:` prefix bypass, explicit deny override,
 *     restricted tier block, Layer 5/6 outbound Human Gate, immutable `sf_audit` trail).
 *  2. ExternalExecutorRunner safe command validation, live CLI probe (`node`), and
 *     Layer 5/6 outbound webhook approval handshake (`sf_approvals`).
 *  3. Flagship Main-Brain Preset (`超级肥鱼` + `super-agent-pm` + 4 default executors + `avoid_frozen` respect).
 *  4. 3-DB online hot backup (`sqlite.backup` + SHA-256 manifest + backed-up DB readability) & M5 HTTP API.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // ignore transient Windows handle release
  }
}

async function main() {
  const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
  const tmp = mkdtempSync(join(tmpdir(), "sf-m5-"));

  try {
    const handle = hostMod.applyForTest({}, { dataDir: tmp, aiWorkerEnabled: false });
    let server = null;
    try {
      const { engine, executorRunner, panelHandler } = handle;

      // ── Test 1: Strict 6-Layer Policy Engine (Zero Weak Prefix Bypass!)
      // 1a. Spoofing `human:` prefix while actorKind !== "human" MUST be denied at L1
      const spoof = engine.evaluatePolicy({
        actorKind: "bot",
        actorId: "human:owner",
        capability: "project.read",
        scopeKind: "global",
        scopeId: "*",
      });
      assert.equal(spoof.ok, true);
      assert.equal(spoof.data.allowed, false);
      assert.equal(spoof.data.layer, "L1_identity");

      // 1b. Unmatched bot -> denied at L3
      const noGrant = engine.evaluatePolicy({
        actorKind: "bot",
        actorId: "bot_worker_1",
        capability: "executor.dispatch",
        scopeKind: "host",
        scopeId: "exe_1",
      });
      assert.equal(noGrant.data.allowed, false);
      assert.equal(noGrant.data.layer, "L3_grant_match");

      // 1c. Explicit allow policy -> allowed at L6
      const allowPol = engine.createPolicy({
        subjectKind: "bot",
        subjectId: "bot_worker_1",
        capability: "executor.dispatch",
        scopeKind: "global",
        scopeId: "*",
        effect: "allow",
        grantedBy: "owner",
        humanApprovalVerified: true,
        reason: "allow local dispatch",
      });
      assert.equal(allowPol.ok, true);

      const allowed = engine.evaluatePolicy({
        actorKind: "bot",
        actorId: "bot_worker_1",
        capability: "executor.dispatch",
        scopeKind: "host",
        scopeId: "exe_1",
      });
      assert.equal(allowed.data.allowed, true);
      assert.equal(allowed.data.layer, "L6_allowed_audited");

      // 1d. Restricted capabilityTier blocks mutating/dispatch even with allow policy -> L4
      const restricted = engine.evaluatePolicy({
        actorKind: "bot",
        actorId: "bot_worker_1",
        capability: "executor.dispatch",
        scopeKind: "host",
        scopeId: "exe_1",
        capabilityTier: "restricted",
      });
      assert.equal(restricted.data.allowed, false);
      assert.equal(restricted.data.layer, "L4_capability_tier");

      // 1e. Outbound capability EVEN with allow policy -> blocked at Layer 5 Human Gate!
      engine.createPolicy({
        subjectKind: "bot",
        subjectId: "bot_worker_1",
        capability: "executor.outbound",
        scopeKind: "global",
        scopeId: "*",
        effect: "allow",
        grantedBy: "owner",
        humanApprovalVerified: true,
        reason: "policy grant cannot bypass Layer 5 human gate",
      });
      const outboundBlocked = engine.evaluatePolicy({
        actorKind: "bot",
        actorId: "bot_worker_1",
        capability: "executor.outbound",
        scopeKind: "channel",
        scopeId: "exe_wh",
        humanApprovalVerified: false,
      });
      assert.equal(outboundBlocked.data.allowed, false);
      assert.equal(outboundBlocked.data.layer, "L5_outbound_human_gate");
      assert.equal(outboundBlocked.data.requiresHumanGate, true);

      // 1f. Explicit DENY overrides allow AND overrides human owner!
      const denyPol = engine.createPolicy({
        subjectKind: "principal",
        subjectId: "*",
        capability: "executor.dispatch",
        scopeKind: "global",
        scopeId: "*",
        effect: "deny",
        grantedBy: "owner",
        humanApprovalVerified: true,
        reason: "emergency freeze",
      });
      assert.equal(denyPol.ok, true);
      const ownerDenied = engine.evaluatePolicy({
        actorKind: "human",
        actorId: "owner",
        capability: "executor.dispatch",
        scopeKind: "host",
        scopeId: "exe_1",
      });
      assert.equal(ownerDenied.data.allowed, false);
      assert.equal(ownerDenied.data.layer, "L2_explicit_deny");
      // Revoke the emergency deny so subsequent tests proceed
      assert.equal(engine.revokePolicy(denyPol.data.policyId, "owner", "clear freeze", { humanApprovalVerified: true }).ok, true);

      // Check immutable audit trail recorded decisions
      const audits = engine.listAudits(50);
      assert.equal(audits.ok, true);
      assert.ok(audits.data.length >= 6);
      // Verify v2.3 4-slot attribution columns stored in sf_audit
      const attrPolicy = engine.evaluatePolicy({
        actorKind: "human",
        actorId: "owner",
        capability: "project.read",
        scopeKind: "global",
        scopeId: "*",
        attribution: {
          onBehalfOf: "human:owner",
          recordedBy: "verify:m5",
          delegationRef: "dlg_m5_audit",
        },
      });
      assert.equal(attrPolicy.ok, true);
      // Timestamp ties: `sf_audit.ts` is millisecond ISO-8601 and `listAudits()` orders by
      // `ORDER BY ts DESC` alone, so two audits written inside the SAME millisecond have no
      // defined relative order. The v2.6 performance kernel makes this fast enough to hit
      // routinely, so identify the row by its OWN immutable 4-slot envelope instead of assuming
      // a tie-break the storage layer does not promise.
      const recentAudits = engine.listAudits(20).data;
      const attributed = recentAudits.filter((a) => a.delegationRef === "dlg_m5_audit");
      assert.equal(attributed.length, 1, `Expected exactly 1 audit carrying dlg_m5_audit, got ${attributed.length}`);
      assert.equal(attributed[0].onBehalfOf, "human:owner");
      assert.equal(attributed[0].recordedBy, "verify:m5");
      assert.equal(attributed[0].delegationRef, "dlg_m5_audit");
      assert.ok(
        recentAudits.indexOf(attributed[0]) <= 5,
        "Attributed audit must be among the 5 most recent rows",
      );
      console.log("  [1/4] Strict 6-layer policy engine (anti-spoof L1, L2 deny, L3 grant, L4 tier, L5 Human Gate, L6 audit + 4-slot) OK");

      // ── Test 2: ExternalExecutorRunner Command Safety, Live Probe & Layer 5/6 Outbound Gate
      const badCmd = engine.upsertExecutor(
        { kind: "cli_custom", name: "Injected", command: "node; whoami", cwdPolicy: "project_root", capabilityTier: "local" },
        "owner",
      );
      assert.equal(badCmd.ok, false);
      assert.equal(badCmd.code, "INVALID_EXECUTOR_COMMAND");

      const badUrl = engine.upsertExecutor(
        { kind: "channel_webhook", name: "Insecure", command: "http://example.com/hook", cwdPolicy: "readonly", capabilityTier: "remote" },
        "owner",
      );
      assert.equal(badUrl.ok, false);

      // Real local executable probe (`node` is guaranteed present)
      const nodeExec = engine.upsertExecutor(
        { kind: "cli_custom", name: "Node Local Probe", command: "node", args: ["--version"], cwdPolicy: "project_root", capabilityTier: "local", enabled: true },
        "owner",
      );
      assert.equal(nodeExec.ok, true);
      const probeRes = await executorRunner.probe(nodeExec.data.executorId);
      assert.equal(probeRes.status, "ready");
      assert.ok(probeRes.resolvedPath && probeRes.resolvedPath.length > 0);

      // 2a. R-11: in-process PATH+PATHEXT resolution — never spawns where.exe/which.
      assert.equal(typeof hostMod.resolveExecutableInPath, "function", "resolveExecutableInPath must be exported");
      const resolverDir = join(tmp, "resolver-fixture");
      mkdirSync(resolverDir, { recursive: true });
      if (process.platform === "win32") {
        const exeFixture = join(resolverDir, "sf-m5-resolve.exe");
        const cmdFixture = join(resolverDir, "sf-m5-resolve.cmd");
        writeFileSync(exeFixture, "MZ-fixture-not-executed");
        writeFileSync(cmdFixture, "@echo off\r\necho sf-m5-resolve\r\n");
        // PATH contains ONLY the fixture dir (no where.exe). PATHEXT lists .CMD first to prove
        // native .exe/.com is still preferred, matching the previous resolver contract.
        const native = hostMod.resolveExecutableInPath("sf-m5-resolve", {
          platform: "win32",
          env: { Path: resolverDir, PATHEXT: ".CMD;.EXE" },
        });
        assert.equal(native.found, true);
        assert.equal(native.path.toLowerCase(), exeFixture.toLowerCase());
        const batch = hostMod.resolveExecutableInPath("sf-m5-resolve.cmd", {
          platform: "win32",
          env: { PATH: resolverDir, PATHEXT: ".EXE;.CMD" },
        });
        assert.equal(batch.found, true);
        assert.equal(batch.path.toLowerCase(), cmdFixture.toLowerCase());
      } else {
        const toolFixture = join(resolverDir, "sf-m5-resolve");
        writeFileSync(toolFixture, "#!/bin/sh\necho sf-m5-resolve\n");
        chmodSync(toolFixture, 0o755);
        const posix = hostMod.resolveExecutableInPath("sf-m5-resolve", {
          env: { PATH: resolverDir },
        });
        assert.equal(posix.found, true);
        assert.equal(posix.path, toolFixture);
      }
      // Pure Windows/POSIX matrix (host-independent): exe-over-cmd, case-insensitive Path,
      // absolute-only PATH entries, missing command, and path-bearing commands never PATH-scanned.
      const winScan = hostMod.resolveExecutableInPath("sfbin", {
        platform: "win32",
        env: { Path: "C:\\tools-a;C:\\tools-b", PATHEXT: ".CMD;.EXE" },
        isExecutableFile: (p) => {
          const l = p.toLowerCase();
          return l === "c:\\tools-a\\sfbin.cmd" || l === "c:\\tools-b\\sfbin.exe";
        },
      });
      assert.equal(winScan.found, true);
      assert.equal(winScan.path.toLowerCase(), "c:\\tools-b\\sfbin.exe");
      const linuxScan = hostMod.resolveExecutableInPath("sfbin", {
        platform: "linux",
        env: { PATH: "relative-dir:/usr/bin:/opt/sf/bin", PATHEXT: ".EXE;.CMD" },
        isExecutableFile: (p) => p === "relative-dir/sfbin" || p === "/opt/sf/bin/sfbin",
      });
      assert.equal(linuxScan.found, true);
      assert.equal(linuxScan.path, "/opt/sf/bin/sfbin");
      const missingTool = hostMod.resolveExecutableInPath("sf-m5-definitely-missing", {
        platform: "linux",
        env: { PATH: "/nonexistent-sf-m5-dir" },
        isExecutableFile: () => false,
      });
      assert.equal(missingTool.found, false);
      assert.equal(missingTool.path, null);
      const pathBearing = hostMod.resolveExecutableInPath("../__sf_m5_nonexistent__", {
        platform: "linux",
        env: { PATH: "/usr/bin" },
        isExecutableFile: (p) => p === "/usr/bin/__sf_m5_nonexistent__",
      });
      assert.equal(pathBearing.found, false, "path-bearing commands must not be searched through PATH");
      const badExt = hostMod.resolveExecutableInPath("sfbin", {
        platform: "win32",
        env: { PATH: "C:\\tools", PATHEXT: "..\\..\\evil;.EXE" },
        isExecutableFile: (p) => {
          const l = p.toLowerCase();
          return l === "c:\\tools\\sfbin.exe" || l.includes("evil");
        },
      });
      assert.equal(badExt.found, true);
      assert.equal(badExt.path.toLowerCase(), "c:\\tools\\sfbin.exe", "unsafe PATHEXT entry must be ignored");
      console.log("  [2a/4] R-11 in-process PATH+PATHEXT resolver (Windows/Linux matrix, exe-over-cmd, safety) OK");

      // Outbound channel webhook requires Layer 5/6 Human Gate approval!
      const whExec = engine.upsertExecutor(
        {
          kind: "channel_webhook",
          name: "Feishu Hook",
          command: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
          cwdPolicy: "readonly",
          capabilityTier: "remote",
          enabled: true,
        },
        "owner",
      );
      assert.equal(whExec.ok, true);
      const dispBlocked = await executorRunner.dispatch({
        executorId: whExec.data.executorId,
        actorKind: "bot",
        actorId: "bot_worker_1",
        summary: "测试外发汇报",
      });
      assert.equal(dispBlocked.ok, false);
      assert.equal(dispBlocked.code, "HUMAN_GATE_REQUIRED");
      assert.ok(dispBlocked.approvalId, "Must create pending sf_approvals record for owner!");

      // Owner approves the outbound request -> dispatch now passes Layer 5/6!
      assert.equal(engine.approveOutboundRequest(dispBlocked.approvalId, "owner", { humanApprovalVerified: true }).ok, true);
      const dispApproved = await executorRunner.dispatch({
        executorId: whExec.data.executorId,
        actorKind: "bot",
        actorId: "bot_worker_1",
        humanApprovalId: dispBlocked.approvalId,
        dryRun: true,
      });
      assert.equal(dispApproved.ok, true);

      // Verify buildSanitizedEnv + live child dispatch strips ELECTRON_RUN_AS_NODE, DSH_*, and secret keys
      const cleanEnv = hostMod.buildSanitizedEnv({
        PATH: process.env.PATH ?? "",
        ELECTRON_RUN_AS_NODE: "1",
        DSH_SESSION_ID: "ses_secret",
        OPENAI_API_KEY: "sk-leak-test",
        MY_BEARER_TOKEN: "tok-leak",
        DB_PASSWORD: "pw-leak",
        SAFE_CUSTOM_VAR: "keep-me",
      });
      assert.equal("ELECTRON_RUN_AS_NODE" in cleanEnv, false, "ELECTRON_RUN_AS_NODE must be stripped");
      assert.equal("DSH_SESSION_ID" in cleanEnv, false, "DSH_* must be stripped");
      assert.equal("OPENAI_API_KEY" in cleanEnv, false, "API_KEY must be stripped");
      assert.equal("MY_BEARER_TOKEN" in cleanEnv, false, "TOKEN must be stripped");
      assert.equal("DB_PASSWORD" in cleanEnv, false, "PASSWORD must be stripped");
      assert.equal(cleanEnv.SAFE_CUSTOM_VAR, "keep-me");

      const prevApiKey = process.env.SUPERFISH_TEST_SECRET_KEY;
      const prevElectron = process.env.ELECTRON_RUN_AS_NODE;
      process.env.SUPERFISH_TEST_SECRET_KEY = "must-not-leak-to-child";
      process.env.ELECTRON_RUN_AS_NODE = "1";
      try {
        const envCheckExec = engine.upsertExecutor(
          {
            kind: "cli_custom",
            name: "Node Env Scrub Check",
            command: "node",
            args: ["-e", "process.stdout.write(JSON.stringify({e:process.env.ELECTRON_RUN_AS_NODE??null,s:process.env.SUPERFISH_TEST_SECRET_KEY??null}))"],
            cwdPolicy: "project_root",
            capabilityTier: "local",
            enabled: true,
          },
          "owner",
        );
        assert.equal(envCheckExec.ok, true);
        const liveDispatch = await executorRunner.dispatch({
          executorId: envCheckExec.data.executorId,
          actorKind: "human",
          actorId: "owner",
          dryRun: false,
        });
        assert.equal(liveDispatch.ok, true, `live dispatch failed: ${liveDispatch.message}`);
        const childEnvSeen = JSON.parse(liveDispatch.stdout.trim());
        assert.equal(childEnvSeen.e, null, "Spawned child must NOT inherit ELECTRON_RUN_AS_NODE");
        assert.equal(childEnvSeen.s, null, "Spawned child must NOT inherit *_SECRET_KEY");
      } finally {
        if (prevApiKey === undefined) delete process.env.SUPERFISH_TEST_SECRET_KEY;
        else process.env.SUPERFISH_TEST_SECRET_KEY = prevApiKey;
        if (prevElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
        else process.env.ELECTRON_RUN_AS_NODE = prevElectron;
      }
      console.log("  [2/4] ExternalExecutorRunner validation, live CLI probe, env scrubbing & Layer 5/6 outbound gate OK");

      // ── Test 3: Flagship Main-Brain Preset (`超级肥鱼` + `super-agent-pm` + avoid_frozen respect)
      const preset1 = engine.applyFlagshipPreset("owner");
      assert.equal(preset1.ok, true);
      assert.equal(preset1.data.botName, "超级肥鱼");
      assert.equal(preset1.data.executorsSeeded, 3); // 3 CLI seeds (channel_webhook kind already existed from Test 2)
      const fnPm = engine.getFunctionDetail("super-agent-pm");
      assert.equal(fnPm.ok, true);
      assert.equal(fnPm.data.status, "published");
      assert.equal(fnPm.data.steps.length, 4);

      // Freeze avoid on flagship BOT and re-apply preset -> must succeed without violating avoid_frozen!
      assert.equal(engine.freezeAvoid(preset1.data.botId, "owner").ok, true);
      const preset2 = engine.applyFlagshipPreset("owner");
      assert.equal(preset2.ok, true);
      assert.equal(preset2.data.executorsSeeded, 0);
      console.log("  [3/4] Flagship Main-Brain Preset (超级肥鱼 + super-agent-pm 4 steps + avoid_frozen safety) OK");

      // ── Test 4: 3-DB Online Hot Backup (`sqlite.backup`) & Live M5 HTTP Endpoints
      // 4a. Non-owner Peer MUST be rejected with 403 OWNER_REQUIRED on high-risk routes!
      const callDirectWithPeer = async (method, url, body, peer) => {
        let statusCode = 0;
        let raw = "";
        const req = { method, url, ...(body !== undefined ? { body } : {}) };
        const res = {
          writeHead(code) { statusCode = code; },
          end(chunk) { raw = String(chunk ?? ""); },
        };
        await panelHandler(req, res, peer);
        return { statusCode, json: JSON.parse(raw) };
      };
      const guestPeer = { id: "peer-guest", principal: { kind: "guest", id: "guest:1" } };
      for (const [m, path, payload] of [
        ["GET", "/superfish/api/overview", undefined],
        ["GET", "/superfish/api/projects", undefined],
        ["GET", "/superfish/api/memories", undefined],
        ["POST", "/superfish/api/backup/run", { actor: "human:owner" }],
        ["POST", "/superfish/api/settings/prefs", { quietMode: true }],
        ["POST", "/superfish/api/settings/budget", { scope: "global", limitUnits: 10 }],
        ["POST", "/superfish/api/policies", { subjectKind: "bot", subjectId: "b1", capability: "x", scopeKind: "global", scopeId: "*", effect: "allow" }],
      ]) {
        const denied = await callDirectWithPeer(m, path, payload, guestPeer);
        assert.equal(denied.statusCode, 403, `Non-owner peer MUST get 403 on ${m} ${path}`);
        assert.equal(denied.json.ok, false);
        assert.equal(denied.json.error?.code, "OWNER_REQUIRED");
      }
      // `/health` stays accessible even for non-owner peer
      const guestHealth = await callDirectWithPeer("GET", "/superfish/api/health", undefined, guestPeer);
      assert.equal(guestHealth.statusCode, 200, "GET /health must remain accessible");
      // Verified owner peer succeeds & writes 4-slot attribution (`recordedBy: "panel:http"`)
      const ownerPeer = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
      const ownerPolRes = await callDirectWithPeer(
        "POST",
        "/superfish/api/policies",
        { subjectKind: "bot", subjectId: "bot_peer_check", capability: "project.read", scopeKind: "global", scopeId: "*", effect: "allow", reason: "peer-owner-grant" },
        ownerPeer,
      );
      assert.equal(ownerPolRes.statusCode, 201);
      assert.equal(ownerPolRes.json.ok, true);

      server = createServer((req, res) => {
        void panelHandler(req, res);
      });
      // v2.7 gate hardening: `listen(0)` may hand out a port Chromium/undici refuses
      // (`ERR_UNSAFE_PORT` / random `bad port`), which made this suite flake. Re-bind whenever the
      // kernel picks one from the deny list below so the gate is deterministic.
      const FORBIDDEN_HTTP_PORTS = new Set([
        1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
        102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389,
        427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
        989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
        6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
      ]);
      const listenOnSafePort = async () => {
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          const boundPort = address && typeof address === "object" ? address.port : 0;
          if (boundPort > 0 && !FORBIDDEN_HTTP_PORTS.has(boundPort)) return boundPort;
          await new Promise((resolve) => server.close(resolve));
        }
        throw new Error("verify-m5: could not bind a Chromium-safe ephemeral port after 10 attempts");
      };
      const port = await listenOnSafePort();
      const base = `http://127.0.0.1:${port}/superfish/api`;

      // Update budget & prefs over HTTP
      const bRes = await fetch(`${base}/settings/budget`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "global", limitUnits: 42, actor: "owner" }),
      });
      assert.equal(bRes.status, 200);

      const pRes = await fetch(`${base}/settings/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ quietMode: true, themeMode: "dark", actor: "owner" }),
      });
      assert.equal(pRes.status, 200);

      // Run 3-DB online hot backup over HTTP
      const bkpRes = await fetch(`${base}/backup/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actor: "owner" }),
      });
      assert.equal(bkpRes.status, 201);
      const bkpJson = await bkpRes.json();
      assert.equal(bkpJson.ok, true);
      assert.equal(bkpJson.data.files.length, 3);
      for (const f of bkpJson.data.files) {
        assert.ok(f.sizeBytes > 0);
        assert.equal(f.sha256.length, 64);
        assert.equal(existsSync(join(bkpJson.data.backupDir, f.name)), true);
      }
      assert.equal(existsSync(join(bkpJson.data.backupDir, "backup-manifest.json")), true);
      const manifestOnDisk = JSON.parse(readFileSync(join(bkpJson.data.backupDir, "backup-manifest.json"), "utf8"));
      assert.equal(manifestOnDisk.backupId, bkpJson.data.backupId);

      // Verify backed-up control.sqlite opens cleanly read-only
      const backedControl = hostMod.openSqlite(join(bkpJson.data.backupDir, "control.sqlite"), { readOnly: true });
      try {
        const countRow = backedControl.prepare("SELECT count(*) AS n FROM sf_executors").get();
        assert.ok(Number(countRow?.n ?? 0) >= 5);
      } finally {
        backedControl.close();
      }

      // Check GET /settings/overview consolidates all M5 state
      const ovRes = await fetch(`${base}/settings/overview`);
      assert.equal(ovRes.status, 200);
      const ovJson = await ovRes.json();
      assert.equal(ovJson.ok, true);
      assert.equal(ovJson.data.prefs.quietMode, true);
      assert.equal(ovJson.data.prefs.themeMode, "dark");
      assert.ok(ovJson.data.budgets.some((b) => b.scope === "global" && b.limitUnits === 42));
      assert.ok(ovJson.data.backups.length >= 1);
      console.log("  [4/4] 3-DB online sqlite.backup (3 DBs + SHA-256 manifest + RO integrity) & M5 HTTP API OK");
    } finally {
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
      handle.dispose();
    }
  } finally {
    safeRm(tmp);
  }

  console.log(`verify-m5 PASSED on Node ${process.version}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
