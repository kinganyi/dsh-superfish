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
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
      assert.equal(engine.revokePolicy(denyPol.data.policyId, "owner", "clear freeze").ok, true);

      // Check immutable audit trail recorded decisions
      const audits = engine.listAudits(50);
      assert.equal(audits.ok, true);
      assert.ok(audits.data.length >= 6);
      console.log("  [1/4] Strict 6-layer policy engine (anti-spoof L1, L2 deny, L3 grant, L4 tier, L5 Human Gate, L6 audit) OK");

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
      assert.equal(engine.approveOutboundRequest(dispBlocked.approvalId, "owner").ok, true);
      const dispApproved = await executorRunner.dispatch({
        executorId: whExec.data.executorId,
        actorKind: "bot",
        actorId: "bot_worker_1",
        humanApprovalId: dispBlocked.approvalId,
        dryRun: true,
      });
      assert.equal(dispApproved.ok, true);
      console.log("  [2/4] ExternalExecutorRunner safe validation, live CLI probe & Layer 5/6 outbound approval handshake OK");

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
      server = createServer((req, res) => {
        void panelHandler(req, res);
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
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
