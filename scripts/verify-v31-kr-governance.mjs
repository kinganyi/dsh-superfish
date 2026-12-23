#!/usr/bin/env node
/**
 * v3.1 KR Governance Verification Suite (`scripts/verify-v31-kr-governance.mjs`).
 *
 * Imports ONLY the compiled `../lib/index.js` runtime (identical to the real DSH host) and exercises:
 *  T1. control v12→v15 migration (isolated os.tmpdir DB; 0013 KR + 0014 patrol + 0015 remote station), legacy KRs preserved byte-for-byte but
 *      lifecycle=legacy_unreviewed / not counted as achieved / readable / CHECK+FK / idempotent;
 *      legacy single-item Owner adopt (adopt_legacy proposal + events).
 *  T2. AI tool surface cannot reach human gates (allowlist + runtime Proxy), bot/tool-recorded/
 *      unverified human-gate denials leave deny audit rows, non-owner HTTP 403, missing KR
 *      proposal fields (deliverable/visibleOutcome/acceptance/requiredKinds) rejected,
 *      PM/Leader/Worker role matrix, upsert_kr returns DEPRECATED_ACTION without writing a KR.
 *  T3. Owner proposal flow: approve / approve-with-edits / reject / same-KR supersede /
 *      baseVersion 409 / Owner direct create + edit (version bump, audit 4-slot, events) /
 *      forbidden achieved/progress edits rejected.
 *  T4. Artifacts-root binding Owner-only, delivery submission matrix (Owner/PM/own-line Leader/
 *      responsible bot allowed; Worker/cross-line/outsider/spoof denied), link http/https-only,
 *      path must be a real non-empty file inside an artifacts root (traversal/NUL/UNC/outside/
 *      prefix-sibling/junction escape/dir/missing/0-byte/too-large rejected), sha256+size stored.
 *  T8. Path evidence defaults to each project-bound session's own workspace cwd (materialized
 *      as a real sf_project_roots row for the delivery.root_id FK); explicit artifacts roots stay
 *      an optional extra. Relative/absolute/tool submissions succeed with no pre-bound artifacts
 *      root; closed/unclaimed sessions still accept + reverify via the retained root row; tamper /
 *      outside / junction escape / empty / oversize / non-file negatives still fail; a
 *      workspace-purpose root alone is not evidence unless it is a session cwd.
 *  T5. Owner accept → achieved; tamper/delete before acceptance → KR_EVIDENCE_CHANGED + invalid;
 *      partial evidence; reject→rework→resubmit→accept; supersede/history retained (never
 *      physically deleted); submitter withdraw; soft retire; evidence referenced in place.
 *  T6. DTO/read paths (detail/proposals/deliveries/roster/nudge facts), cross-project isolation,
 *      control-db cache invalidation after writes, allow-audit four slots.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  openSqlite,
  SqliteStorage,
} = hostMod;

const results = [];
let assertionCount = 0;
const ONLY_TESTS = (process.env.SF_ONLY_TESTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

async function test(name, fn) {
  if (ONLY_TESTS.length > 0 && !ONLY_TESTS.some((p) => name.startsWith(`${p}.`) || name.startsWith(`${p} `))) return;
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, err });
    console.log(`  ✗ ${name} (${Date.now() - t0}ms)`);
    console.error(err && err.stack ? err.stack : err);
  }
}

function eq(actual, expected, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.equal(actual, expected);
  else assert.equal(actual, expected, msg);
}
function ok(value, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.ok(value);
  else assert.ok(value, msg);
}
function deep(actual, expected, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.deepEqual(actual, expected);
  else assert.deepEqual(actual, expected, msg);
}
function expectOk(res, label) {
  ok(res && res.ok === true, `${label}: expected ok, got ${res && res.code}: ${res && res.message}`);
  return res && res.data;
}
function expectErr(res, code, label) {
  ok(res && res.ok === false, `${label}: expected failure ${code}, got ok=${res && res.ok}`);
  eq(res && res.code, code, `${label}: error code (message=${res && res.message})`);
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    /* ignore transient Windows handle release */
  }
}
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}
function listFilesRecursive(rootDir) {
  const out = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const p = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) out.push(p);
    }
  }
  return out;
}
function nowIso() {
  return new Date().toISOString();
}
function normPath(p) {
  return String(p).replace(/\\/g, "/").toLowerCase();
}

function createMockHost() {
  const registeredTools = new Map();
  const ctx = {
    get(name) {
      if (name === "tools") {
        return {
          register(def) {
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
        };
      }
      if (name === "agents") {
        return { get() { return undefined; }, list() { return []; } };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  };
  return { ctx, registeredTools };
}

async function callApi(handler, method, url, body, peer) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code) {
      statusCode = code;
    },
    setHeader() {},
    end(chunk) {
      raw = String(chunk ?? "");
    },
  };
  await handler(req, res, peer);
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = { parseError: true, raw };
  }
  return { statusCode, json };
}

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
const GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } };

const REPORT_V1 = "KR evidence report v1\n";
const SECOND_V1 = "nested second artifact\n";
const TAMPER_V1 = "tamper target initial content\n";
const TAMPER_V2 = "tamper target CHANGED content after submission\n";
const DELETE_V1 = "delete target content\n";

const S = {
  dir: null,
  artBase: null,
  artifactsDir: null,
  outsideDir: null,
  evilDir: null,
  handle: null,
  engine: null,
  panelHandler: null,
  tools: null,
  junctionMade: false,
  bots: {},
  proj: null,
  streamA: null,
  streamB: null,
  rootId: null,
};

const tempDirs = [];

function buildV12ControlDb(dir) {
  const migDir = join(PLUGIN_DIR, "lib", "migrations", "control");
  const files = readdirSync(migDir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys = OFF;");
    let applied = 0;
    for (const f of files) {
      const ver = Number.parseInt(f.split("_")[0], 10);
      if (ver > 12) continue;
      const sql = readFileSync(join(migDir, f), "utf8").replace(/\r\n/g, "\n");
      db.exec(sql);
      db.prepare("INSERT INTO sf_migrations (version,name,checksum,applied_at) VALUES (?,?,?,?)").run(
        ver,
        f,
        sha256(Buffer.from(sql, "utf8")),
        nowIso(),
      );
      applied += 1;
    }
    eq(applied, 12, "expected 12 v3.0 control migrations to build the v12 fixture");
    db.exec("PRAGMA user_version = 12;");
    const now = nowIso();
    db.prepare(
      "INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
    ).run("prj_legacy", "legacyproj", "遗留项目", "code", "active", now, now);
    const ins = db.prepare(
      `INSERT INTO sf_project_key_results
        (kr_id, project_id, title, acceptance, status, owner_bot_id, progress_pct, updated_by, created_at, updated_at)
       VALUES (?, 'prj_legacy', ?, ?, ?, NULL, ?, ?, ?, ?)`,
    );
    ins.run("kr_legacy_done", "旧版已达成 KR", "旧验收标准（未补审）", "achieved", 100, "legacy-ai", now, now);
    ins.run("kr_legacy_pending", "旧版进行中 KR", "旧验收标准 B", "in_progress", 30, "legacy-ai", now, now);
  } finally {
    db.close();
  }
}

async function main() {
  if (!existsSync(join(PLUGIN_DIR, "lib", "migrations", "control", "0013_v31_kr_governance.sql"))) {
    throw new Error("lib build is missing 0013_v31_kr_governance.sql — run `node scripts/build.mjs` first");
  }
  const dir = mkdtempSync(join(tmpdir(), "sf-v31-kr-"));
  const artBase = mkdtempSync(join(tmpdir(), "sf-v31-kr-art-"));
  tempDirs.push(dir, artBase);
  S.dir = dir;
  S.artBase = artBase;
  S.artifactsDir = join(artBase, "artifacts");
  S.outsideDir = join(artBase, "outside");
  S.evilDir = join(artBase, "artifacts-evil");
  mkdirSync(S.artifactsDir, { recursive: true });
  mkdirSync(join(S.artifactsDir, "nested"), { recursive: true });
  mkdirSync(join(S.artifactsDir, "folder"), { recursive: true });
  mkdirSync(S.outsideDir, { recursive: true });
  mkdirSync(S.evilDir, { recursive: true });
  writeFileSync(join(S.artifactsDir, "report.txt"), REPORT_V1);
  writeFileSync(join(S.artifactsDir, "nested", "second.txt"), SECOND_V1);
  writeFileSync(join(S.artifactsDir, "tamper.txt"), TAMPER_V1);
  writeFileSync(join(S.artifactsDir, "delete-me.txt"), DELETE_V1);
  writeFileSync(join(S.artifactsDir, "empty.txt"), "");
  writeFileSync(join(S.artifactsDir, "big.bin"), Buffer.alloc(300, 0x41));
  writeFileSync(join(S.outsideDir, "secret.txt"), "outside evidence must never pass\n");
  writeFileSync(join(S.evilDir, "evil.txt"), "prefix-similar sibling evidence\n");
  try {
    symlinkSync(S.outsideDir, join(S.artifactsDir, "escape-link"), "junction");
    S.junctionMade = true;
  } catch (e) {
    console.log(`  [warn] junction creation unavailable on this host; junction-escape sub-assertion skipped (${e.code ?? e.message})`);
  }

  const host = createMockHost();
  S.tools = host.registeredTools;
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false, krArtifactMaxBytes: 256 });
  S.handle = handle;
  S.engine = handle.engine;
  S.panelHandler = handle.panelHandler;
  let controlDb = null;
  const queryControl = (sql, ...params) => {
    if (!controlDb) controlDb = new DatabaseSync(join(dir, "control.sqlite"), { readOnly: true });
    return controlDb.prepare(sql).all(...params);
  };
  const http = (method, url, body, peer = OWNER_PEER) =>
    callApi(S.panelHandler, method, `/superfish/api${url}`, body, peer);
  const tool = async (name, args) => {
    const def = S.tools.get(name);
    if (!def) throw new Error(`tool not registered: ${name}`);
    return await def.execute(args);
  };
  S.tool = tool;
  S.http = http;
  const S_http = http;
  const S_tool = tool;
  void S_http;
  void S_tool;

  const engine = S.engine;
  const pmBot = engine.createBot({ name: "KR-PM", whenText: "统筹项目与关键成果" }, "owner").data;
  const leaderABot = engine.createBot({ name: "KR-LeaderA", whenText: "负责主线A" }, "owner").data;
  const leaderBBot = engine.createBot({ name: "KR-LeaderB", whenText: "负责主线B" }, "owner").data;
  const workerABot = engine.createBot({ name: "KR-WorkerA", whenText: "执行主线A" }, "owner").data;
  const ownerBot = engine.createBot({ name: "KR-OwnerBot", whenText: "KR 负责 BOT" }, "owner").data;
  const outsiderBot = engine.createBot({ name: "KR-Outsider", whenText: "项目外 BOT" }, "owner").data;
  S.bots = { pm: pmBot, leaderA: leaderABot, leaderB: leaderBBot, workerA: workerABot, ownerBot, outsider: outsiderBot };
  const proj = engine.createProject({ name: "v3.1 KR 治理回归项目", type: "code" }, "owner").data;
  S.proj = proj;
  S.streamA = engine.createStream({ projectKey: proj.key, name: "主线A", weight: 60, actorId: "owner" }).data;
  S.streamB = engine.createStream({ projectKey: proj.key, name: "主线B", weight: 40, actorId: "owner" }).data;
  const memberships = [
    { botId: pmBot.botId, role: "pm" },
    { botId: leaderABot.botId, role: "leader", streamId: S.streamA.streamId },
    { botId: leaderBBot.botId, role: "leader", streamId: S.streamB.streamId },
    { botId: workerABot.botId, role: "worker", streamId: S.streamA.streamId },
    { botId: ownerBot.botId, role: "worker", streamId: S.streamA.streamId },
  ];
  let krSessionSeq = 0;
  for (const m of memberships) {
    krSessionSeq += 1;
    // v3.1 S1 three-factor provisioning: every role membership binds a real native session
    // (Bot + explicit session title + role). Build the isolated KR fixture through that gate
    // instead of the old session-less assignProjectRole path.
    const sessionTitle = `KR ${m.role} 回归会话 ${krSessionSeq}`;
    const sess = expectOk(engine.upsertSession({
      host: "dsh",
      sessionId: `kr-fixture-session-${krSessionSeq}`,
      botId: m.botId,
      title: sessionTitle,
      status: "active",
      skipAutoMatch: true,
    }), `upsertSession ${m.role}`);
    const r = engine.provisionProjectRole({
      projectKey: proj.key,
      botId: m.botId,
      role: m.role,
      ...(m.streamId ? { streamId: m.streamId } : {}),
      sessionUid: sess.sessionUid,
      sessionTitle,
      assignedBy: "owner",
    });
    expectOk(r, `provisionProjectRole ${m.role}`);
  }

  const krDef = (over = {}) => ({
    title: "KR 默认标题",
    deliverable: "要交付的具体成果",
    visibleOutcome: "最终可见的页面/文件/视频/链接",
    acceptance: "怎样算完成的验收标准",
    requiredKinds: ["link"],
    ...over,
  });
  const validProposalArgs = (over = {}) => ({
    projectKey: S.proj.key,
    title: "AI 提案：交付回归报告",
    deliverable: "一份可核验的回归报告",
    visibleOutcome: "可打开的页面/文件链接",
    acceptance: "Owner 打开链接确认内容完整",
    requiredKinds: ["link"],
    rationale: "用于 v3.1 回归测试",
    callerBotId: S.bots.pm.botId,
    ...over,
  });

  try {
    // ── T1 ────────────────────────────────────────────────────────────────────────────────
await test("T1. control v12→v15 migration keeps legacy KRs as legacy_unreviewed (not achieved), CHECK/FK/idempotent, Owner adopt", async () => {
      const mdir = mkdtempSync(join(tmpdir(), "sf-v31-kr-mig-"));
      tempDirs.push(mdir);
      buildV12ControlDb(mdir);

      let st = SqliteStorage.open({ dataDir: mdir });
      let health = st.getMigrationHealth();
      ok(health.control.ok === true, `control migration health: ${JSON.stringify(health.control)}`);
  ok(health.control.version === 45, `control version must be exactly v30 (0013 KR + 0014 patrol + 0015 remote station + 0016 membership runtime + 0017 root-unbind + 0018 indexes + 0019 store adoption + 0020 delegations + 0021 bot kind + 0022 tool carrier grants + 0023 avatar phase1a + 0024 avatar phase1b + 0025 companion self + 0026 companion action capabilities + 0027 companion attempts + 0028 companion core memory + 0029 companion thread summaries + 0030 companion capability registry), got ${health.control.version}`);
      const edition = st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get();
      eq(String(edition?.value ?? ""), "v3.2-unified", "schema_edition updated by 0015");

      const migrated = st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 13").get();
      eq(Number(migrated?.n ?? 0), 1, "0013 recorded exactly once in sf_migrations ledger");

      const doneBefore = st.getKeyResult("kr_legacy_done");
      ok(doneBefore, "legacy KR readable after migration");
      eq(doneBefore.lifecycle, "legacy_unreviewed", "legacy achieved KR defaults to legacy_unreviewed");
      eq(doneBefore.version, 1, "legacy KR version=1");
      eq(doneBefore.status, "achieved", "legacy status column preserved read-only");
      eq(doneBefore.progressPct, 100, "legacy progress_pct preserved read-only");
      eq(doneBefore.acceptance, "旧验收标准（未补审）", "legacy acceptance preserved");
      eq(doneBefore.title, "旧版已达成 KR", "legacy title preserved");
      eq(doneBefore.deliverable, "", "new deliverable defaults empty");
      eq(doneBefore.visibleOutcome, "", "new visibleOutcome defaults empty");
      eq(doneBefore.approvedBy, null, "legacy KR is not auto-approved");
      eq(doneBefore.achievedBy, null, "legacy 'achieved' is not a human-verified achievement");
      deep([...doneBefore.requiredKinds], ["link", "path"], "default requiredKinds");
      const pendingBefore = st.getKeyResult("kr_legacy_pending");
      eq(pendingBefore.lifecycle, "legacy_unreviewed");
      eq(pendingBefore.progressPct, 30);

      const detail = st.getProjectDetail("legacyproj");
      eq(detail.keyResults.length, 2, "both legacy KRs readable through project detail");
      const patrol = st.patrolProject("legacyproj");
      eq(patrol.keyResultsSummary.total, 0, "legacy KRs are not counted as formal KR total");
      eq(patrol.keyResultsSummary.achieved, 0, "legacy achieved is NOT counted as achieved");
      eq(patrol.keyResultsSummary.legacyUnreviewed, 2, "legacy pending-review count surfaced");

      // CHECK constraints on lifecycle / version / proposal status
      let threw = false;
      try { st.controlDb.prepare("UPDATE sf_project_key_results SET lifecycle = 'bogus' WHERE kr_id = 'kr_legacy_done'").run(); } catch { threw = true; }
      ok(threw, "CHECK rejects invalid lifecycle value");
      threw = false;
      try { st.controlDb.prepare("UPDATE sf_project_key_results SET version = 0 WHERE kr_id = 'kr_legacy_done'").run(); } catch { threw = true; }
      ok(threw, "CHECK rejects version < 1");
      // FK enforcement
      threw = false;
      try {
        st.controlDb.prepare(
          "INSERT INTO sf_kr_proposals (proposal_id, project_id, base_version, kind, title, deliverable, visible_outcome, acceptance, proposed_by_kind, proposed_by_id, created_at, updated_at) VALUES ('p_bad', 'no_such_project', 0, 'create', 't', 'd', 'v', 'a', 'bot', 'x', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        ).run();
      } catch { threw = true; }
      ok(threw, "FK rejects proposal for nonexistent project");
      threw = false;
      try {
        st.controlDb.prepare("INSERT INTO sf_kr_deliveries (delivery_id, kr_id, project_id, kind, target_url, submitted_by_kind, submitted_by_id, created_at, updated_at) VALUES ('d_bad', 'no_such_kr', 'prj_legacy', 'link', 'https://example.com', 'bot', 'x', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").run();
      } catch { threw = true; }
      ok(threw, "FK rejects delivery for nonexistent KR");
      // shape CHECK on deliveries: link must not carry path fields
      threw = false;
      try {
        st.controlDb.prepare("INSERT INTO sf_kr_deliveries (delivery_id, kr_id, project_id, kind, target_url, rel_path, submitted_by_kind, submitted_by_id, created_at, updated_at) VALUES ('d_bad2', 'kr_legacy_done', 'prj_legacy', 'link', 'https://example.com', 'x.txt', 'bot', 'x', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").run();
      } catch { threw = true; }
      ok(threw, "CHECK rejects link delivery carrying rel_path");
      const integrity = st.controlDb.prepare("PRAGMA integrity_check").all();
      eq(String(integrity[0]?.integrity_check ?? ""), "ok", "integrity_check ok");
      const fkViolations = st.controlDb.prepare("PRAGMA foreign_key_check").all();
      eq(fkViolations.length, 0, "foreign_key_check clean");
      st.close();

      // Idempotent reopen: no re-application, no data change
      st = SqliteStorage.open({ dataDir: mdir });
      health = st.getMigrationHealth();
      eq(health.control.ok, true);
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 13").get()?.n ?? 0), 1, "0013 not re-applied on reopen");
      eq(st.controlDb.prepare("SELECT count(*) AS n FROM sf_project_key_results").get()?.n, 2, "legacy rows not duplicated on reopen");
      st.close();

      // Engine-level: legacy not counted, requires requiredKinds to adopt, single-item Owner adopt -> active v2
      const h2 = createMockHost();
      const handle2 = applyForTest(h2.ctx, { dataDir: mdir, aiWorkerEnabled: false });
      try {
        const e2 = handle2.engine;
        const det2 = expectOk(e2.getProjectDetail("legacyproj"), "legacy detail via engine");
        eq(det2.keyResults.length, 2);
        eq(det2.keyResults.find((k) => k.krId === "kr_legacy_done").lifecycle, "legacy_unreviewed");
        eq(expectOk(e2.patrolProject("legacyproj"), "legacy patrol").keyResultsSummary.achieved, 0, "engine patrol does not count legacy achieved");
        let r = e2.adoptLegacyKeyResult({ krId: "kr_legacy_done", projectKey: "legacyproj", deliverable: "补审交付物", visibleOutcome: "补审可见成果", acceptance: "补审验收标准", actorId: "owner", actorKind: "human", humanApprovalVerified: true });
        expectErr(r, "INVALID_KR_DELIVERABLE_SPEC", "adopt legacy without requiredKinds");
        r = e2.adoptLegacyKeyResult({
          krId: "kr_legacy_done",
          projectKey: "legacyproj",
          title: "旧版已达成 KR（Owner 补审）",
          deliverable: "补审后的交付物",
          visibleOutcome: "补审后的可见成果",
          acceptance: "补审后的验收标准",
          requiredKinds: ["link"],
          note: "Owner 补审通过",
          actorId: "owner",
          actorKind: "human",
          humanApprovalVerified: true,
        });
        const adopted = expectOk(r, "owner adopts one legacy KR");
        eq(adopted.keyResult.lifecycle, "active", "adopted legacy KR becomes active");
        eq(adopted.keyResult.version, 2, "adopt bumps version 1->2");
        eq(adopted.keyResult.title, "旧版已达成 KR（Owner 补审）");
        eq(adopted.keyResult.deliverable, "补审后的交付物");
        ok(adopted.keyResult.approvedBy, "adopted KR has approvedBy");
        eq(adopted.proposal.kind, "adopt_legacy");
        eq(adopted.proposal.status, "approved");
        eq(adopted.proposal.editedByOwner, true, "Owner adoption marks editedByOwner");
        ok(adopted.proposal.adoptedSnapshot && typeof adopted.proposal.adoptedSnapshot === "object", "adoption snapshot recorded");
        eq(adopted.proposal.adoptedSnapshot.version, 2);
        eq(adopted.proposal.adoptedSnapshot.requiredKinds[0], "link");
        const patrol2 = expectOk(e2.patrolProject("legacyproj"), "patrol after adopt");
        eq(patrol2.keyResultsSummary.total, 1, "adopted legacy KR now a formal active KR");
        eq(patrol2.keyResultsSummary.achieved, 0, "adopted KR is active, not auto-achieved");
        eq(patrol2.keyResultsSummary.legacyUnreviewed, 1, "other legacy KR remains pending review");
        // adopting a non-legacy KR is rejected
        r = e2.adoptLegacyKeyResult({ krId: "kr_legacy_done", projectKey: "legacyproj", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"], actorId: "owner", actorKind: "human", humanApprovalVerified: true });
        expectErr(r, "KR_STATE_CONFLICT", "cannot adopt an already active KR");
        const db2 = new DatabaseSync(join(mdir, "control.sqlite"), { readOnly: true });
        try {
          const ev = db2.prepare("SELECT * FROM sf_events WHERE type = 'project.kr_proposal_approved'").all();
          ok(ev.length >= 1, "adopt emits project.kr_proposal_approved event");
          const au = db2.prepare("SELECT * FROM sf_audit WHERE action = 'project.kr.adopt_legacy' AND decision = 'allow'").all();
          ok(au.length >= 1, "adopt writes allow audit");
          eq(au[0].actor_kind, "human");
          ok(au[0].on_behalf_of && String(au[0].on_behalf_of).length > 0, "adopt audit on_behalf_of present");
          ok(au[0].recorded_by && String(au[0].recorded_by).length > 0, "adopt audit recorded_by present");
          ok(au[0].delegation_ref && String(au[0].delegation_ref).length > 0, "adopt audit delegation_ref present");
        } finally {
          db2.close();
        }
      } finally {
        try { handle2.dispose(); } catch { /* ignore */ }
      }
    });

    // ── T2 ────────────────────────────────────────────────────────────────────────────────
    await test("T2. Tool surface/human gate/role matrix: AI cannot approve, Worker cannot propose, upsert_kr deprecated", async () => {
      const { engine } = S;
      const forbidden = [
        "approveKeyResultProposal", "rejectKeyResultProposal", "createKeyResult", "updateKeyResultDefinition",
        "adoptLegacyKeyResult", "acceptKeyResultDelivery", "rejectKeyResultDelivery", "retireKeyResult",
        "reopenKeyResult", "reverifyKeyResultDelivery", "upsertKeyResult", "withdrawKeyResultDelivery",
      ];
      for (const m of forbidden) eq(ENGINE_FOR_TOOLS_METHODS.includes(m), false, `ENGINE_FOR_TOOLS_METHODS must NOT expose ${m}`);
      for (const m of ["proposeKeyResult", "listKeyResultProposals", "getKeyResultProposal", "submitKeyResultDelivery", "listKeyResultDeliveries", "getKeyResultDelivery", "listKeyResultNudgeCandidates"]) {
        ok(ENGINE_FOR_TOOLS_METHODS.includes(m), `ENGINE_FOR_TOOLS_METHODS should expose ${m}`);
      }
      const proxy = createToolsEngineProxy(engine);
      for (const m of forbidden) {
        let err = null;
        try { void proxy[m]; } catch (e) { err = e; }
        ok(err && /ENGINE_SCOPE_VIOLATION/.test(String(err.message)), `runtime Proxy blocks tool access to ${m}`);
      }
      ok(typeof proxy.proposeKeyResult === "function", "runtime Proxy allows proposeKeyResult");

      for (const name of ["superfish_propose_key_result", "superfish_submit_kr_delivery", "superfish_manage_project", "superfish_get_project_roster"]) {
        ok(S.tools.has(name), `tool registered: ${name}`);
      }
      eq(S.handle.toolRegistrationErrors.length, 0, `tool registration errors: ${S.handle.toolRegistrationErrors.join("; ")}`);

      const beforeCount = expectOk(engine.listKeyResultProposals(S.proj.key), "list proposals before").length;
      const baseValid = validProposalArgs();
      for (const field of ["title", "deliverable", "visibleOutcome", "acceptance"]) {
        const args = { ...baseValid };
        delete args[field];
        const res = await S.tool("superfish_propose_key_result", args);
        eq(res.ok, false, `AI propose missing ${field} must be rejected`);
        eq(res.error, "INVALID_KR_PROPOSAL", `AI propose missing ${field} error code`);
      }
      {
        const args = { ...baseValid };
        delete args.requiredKinds;
        const res = await S.tool("superfish_propose_key_result", args);
        eq(res.ok, false, "AI propose missing requiredKinds must be rejected");
        eq(res.error, "INVALID_KR_PROPOSAL", "missing requiredKinds error code");
      }
      {
        const res = await S.tool("superfish_propose_key_result", { ...baseValid, requiredKinds: [] });
        eq(res.ok, false);
        eq(res.error, "INVALID_KR_DELIVERABLE_SPEC", "empty requiredKinds rejected");
      }
      {
        const res = await S.tool("superfish_propose_key_result", { ...baseValid, requiredKinds: ["video"] });
        eq(res.ok, false);
        eq(res.error, "INVALID_KR_DELIVERABLE_SPEC", "unsupported requiredKinds rejected");
      }
      eq(expectOk(engine.listKeyResultProposals(S.proj.key), "list proposals after invalid").length, beforeCount, "invalid proposals are never stored");

      // Role matrix for proposing
      const leaderOk = await S.tool("superfish_propose_key_result", { ...baseValid, title: "主线A 的提案", streamId: S.streamA.streamId, callerBotId: S.bots.leaderA.botId });
      ok(leaderOk.ok === true, `Leader own-stream propose allowed: ${leaderOk.error ?? ""} ${leaderOk.message ?? ""}`);
      eq(leaderOk.proposal.streamId, S.streamA.streamId);
      for (const [label, args] of [
        ["leader cross-stream", { ...baseValid, title: "跨线提案", streamId: S.streamB.streamId, callerBotId: S.bots.leaderA.botId }],
        ["leader missing stream", { ...baseValid, title: "无主线提案", callerBotId: S.bots.leaderA.botId }],
        ["worker", { ...baseValid, title: "Worker 提案", streamId: S.streamA.streamId, callerBotId: S.bots.workerA.botId }],
        ["non-member", { ...baseValid, title: "外人提案", callerBotId: S.bots.outsider.botId }],
      ]) {
        const res = await S.tool("superfish_propose_key_result", args);
        eq(res.ok, false, `${label} propose must be rejected`);
        eq(res.error, "ROLE_PERMISSION_DENIED", `${label} propose error code`);
      }
      // PM proposes project-wide (no streamId)
      const pmProposal = await S.tool("superfish_propose_key_result", baseValid);
      const p0 = expectOk({ ok: pmProposal.ok, data: pmProposal.proposal, code: pmProposal.error, message: pmProposal.message }, "PM propose project-wide");
      eq(p0.status, "proposed");
      eq(p0.kind, "create");
      eq(p0.proposedByKind, "bot");
      eq(p0.proposedById, S.bots.pm.botId);
      eq(p0.streamId, null);
      S.p0 = p0;
      ok(expectOk(engine.listKeyResultProposals(S.proj.key, "proposed"), "list proposed").some((p) => p.proposalId === p0.proposalId), "proposal appears in proposed list");
      const detBefore = expectOk(engine.getProjectDetail(S.proj.key), "detail before approval");
      eq(detBefore.keyResults.some((k) => k.sourceProposalId === p0.proposalId), false, "proposed KR never enters canonical list before Owner approval");
      eq(detBefore.krProposals.some((p) => p.proposalId === p0.proposalId), true, "proposal is visible on project detail");

      // Human gates
      const id = p0.proposalId;
      let r = engine.approveKeyResultProposal({ proposalId: id, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot approve");
      const spoofAttr = { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "tool:fake_approve", delegationRef: "human_gate:project.kr.approve" };
      r = engine.approveKeyResultProposal({ proposalId: id, actorId: "owner", actorKind: "human", humanApprovalVerified: true, attribution: spoofAttr });
      expectErr(r, "HUMAN_GATE_REQUIRED", "tool-recorded approve");
      r = engine.approveKeyResultProposal({ proposalId: id, actorId: "owner", actorKind: "human", humanApprovalVerified: false });
      expectErr(r, "HUMAN_GATE_REQUIRED", "unverified human approve");
      // F5 fail-closed: omitting the transport-verified flag must be denied even for a human-looking actor.
      r = engine.approveKeyResultProposal({ proposalId: id, actorId: "owner", actorKind: "human" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "omitted humanApprovalVerified approve is fail-closed");
      r = engine.rejectKeyResultProposal({ proposalId: id, actorId: "owner", actorKind: "human" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "omitted humanApprovalVerified reject is fail-closed");
      r = engine.createKeyResult({ projectKey: S.proj.key, ...krDef({ title: "缺省验证不得建 KR" }), actorId: "owner", actorKind: "human" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "omitted humanApprovalVerified create is fail-closed");
      r = engine.retireKeyResult({ krId: "kr_any", projectKey: S.proj.key, actorId: "owner", actorKind: "human" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "omitted humanApprovalVerified retire is fail-closed");
      r = engine.rejectKeyResultProposal({ proposalId: id, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot reject proposal");
      r = engine.createKeyResult({ projectKey: S.proj.key, ...krDef({ title: "bot 直接建 KR" }), actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot direct create");
      r = engine.updateKeyResultDefinition({ krId: "kr_any", projectKey: S.proj.key, baseVersion: 1, edits: { title: "x" }, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot edit definition");
      r = engine.adoptLegacyKeyResult({ krId: "kr_any", projectKey: S.proj.key, deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"], actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot adopt legacy");
      r = engine.acceptKeyResultDelivery({ krId: "kr_any", deliveryId: "dl_any", projectKey: S.proj.key, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot accept delivery");
      r = engine.retireKeyResult({ krId: "kr_any", projectKey: S.proj.key, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot retire KR");
      r = engine.reopenKeyResult({ krId: "kr_any", projectKey: S.proj.key, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot reopen KR");

      const denyApprove = queryControl("SELECT * FROM sf_audit WHERE action = 'project.kr.approve' AND decision = 'deny'");
      ok(denyApprove.length >= 3, "each denied approve leaves an immutable deny audit row");
      ok(denyApprove.some((a) => a.actor_kind === "human" && a.actor_id === "owner" && String(a.recorded_by) === "panel:human_gate"), "omitted humanApprovalVerified approve denial is audited");
      ok(denyApprove.some((a) => String(a.recorded_by).startsWith("tool:")), "tool-recorded spoof attempt is captured in deny audit");
      ok(denyApprove.every((a) => String(a.actor_id).length > 0 && String(a.recorded_by).length > 0), "deny audit rows carry actor/recorded_by");
      eq(expectOk(engine.getKeyResultProposal(id), "proposal after denials").status, "proposed", "denied gates leave the proposal proposed");

      // Non-owner HTTP is 403 on every Owner-only route
      for (const [method, url, body] of [
        ["POST", `/projects/${S.proj.key}/key-result-proposals/${id}/approve`, { note: "guest approve" }],
        ["POST", `/projects/${S.proj.key}/key-result-proposals/${id}/reject`, { note: "guest reject" }],
        ["POST", `/projects/${S.proj.key}/key-results`, krDef({ title: "guest create" })],
        ["PATCH", `/projects/${S.proj.key}/key-results/kr_any`, { baseVersion: 1, title: "guest edit" }],
        ["DELETE", `/projects/${S.proj.key}/key-results/kr_any`, {}],
        ["POST", `/projects/${S.proj.key}/roots`, { path: S.artifactsDir, purpose: "artifacts" }],
      ]) {
        const res = await S_http(method, url, body, GUEST_PEER);
        eq(res.statusCode, 403, `guest ${method} ${url} must be 403 (body=${JSON.stringify(res.json).slice(0, 160)})`);
        eq(res.json.error?.code, "OWNER_REQUIRED", `guest ${method} ${url} error code`);
      }

      // upsert_kr permanently deprecated for AI tools
      const krCountBefore = expectOk(engine.getProjectDetail(S.proj.key), "detail before upsert_kr").keyResults.length;
      const upRes = await S.tool("superfish_manage_project", { action: "upsert_kr", projectKey: S.proj.key, title: "通过 upsert_kr 偷建 KR", callerBotId: S.bots.pm.botId });
      eq(upRes.ok, false, "manage_project upsert_kr must fail");
      eq(upRes.error, "DEPRECATED_ACTION", "upsert_kr error code");
      eq(expectOk(engine.getProjectDetail(S.proj.key), "detail after upsert_kr").keyResults.length, krCountBefore, "upsert_kr must not create an effective KR");
    });

    // ── T3 ────────────────────────────────────────────────────────────────────────────────
    await test("T3. Owner approve/edit/reject/supersede/version conflict/direct create & edit audited with 4 slots", async () => {
      const { engine } = S;
      const base = `/projects/${S.proj.key}`;
      // 1) approve p0 directly via Owner HTTP
      let res = await S_http("POST", `${base}/key-result-proposals/${S.p0.proposalId}/approve`, { note: "同意，按此交付" }, OWNER_PEER);
      eq(res.statusCode, 200, `Owner approve status: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.ok, true);
      const approved0 = res.json.data;
      eq(approved0.proposal.status, "approved");
      eq(approved0.proposal.appliedVersion, 1);
      eq(approved0.proposal.editedByOwner, false);
      ok(approved0.proposal.appliedKrId, "appliedKrId set");
      eq(approved0.keyResult.krId, approved0.proposal.appliedKrId);
      eq(approved0.keyResult.lifecycle, "active");
      eq(approved0.keyResult.version, 1);
      eq(approved0.keyResult.title, S.p0.title);
      eq(approved0.keyResult.deliverable, S.p0.deliverable);
      eq(approved0.keyResult.visibleOutcome, S.p0.visibleOutcome);
      eq(approved0.keyResult.acceptance, S.p0.acceptance);
      deep([...approved0.keyResult.requiredKinds], ["link"]);
      eq(approved0.keyResult.minValidDeliveries, 1);
      ok(approved0.keyResult.approvedBy, "approvedBy set");
      ok(approved0.keyResult.approvedAt, "approvedAt set");
      eq(approved0.keyResult.sourceProposalId, S.p0.proposalId);
      S.krLink = approved0.keyResult;
      {
        const rows = queryControl("SELECT * FROM sf_audit WHERE action = 'project.kr.approve' AND decision = 'allow' AND target_id = ?", S.p0.proposalId);
        eq(rows.length, 1, "one allow audit row for approve");
        const a = rows[0];
        eq(a.actor_kind, "human");
        eq(a.actor_id, "owner");
        eq(a.on_behalf_of, "human:owner");
        eq(a.recorded_by, "panel:http");
        eq(a.delegation_ref, "human_gate:project.kr.approve");
        ok(a.event_id, "audit links event_id");
        const ev = queryControl("SELECT * FROM sf_events WHERE event_id = ?", a.event_id);
        eq(ev.length, 1, "audit event exists in sf_events");
        eq(ev[0].type, "project.kr_proposal_approved");
        const evPayload = JSON.parse(ev[0].payload);
        eq(evPayload.editedByOwner, false);
        eq(evPayload.appliedVersion, 1);
        ok(ev[0].refs.includes("kr_proposal") && ev[0].refs.includes("key_result"), "event refs include proposal + key_result");
      }

      // 2) approve another proposal WITH Owner edits: canonical = edited, original proposal intact, snapshot stored
      const p1raw = await S.tool("superfish_propose_key_result", validProposalArgs({ title: "原始提案标题", deliverable: "原始交付物", visibleOutcome: "原始可见成果", acceptance: "原始验收标准" }));
      ok(p1raw.ok === true, `proposal p1: ${p1raw.error ?? ""} ${p1raw.message ?? ""}`);
      const p1 = p1raw.proposal;
      res = await S_http("POST", `${base}/key-result-proposals/${p1.proposalId}/approve`, {
        note: "Owner 编辑后采纳",
        edits: { title: "Owner 编辑后的标题", acceptance: "Owner 编辑后的验收标准", requiredKinds: ["link", "path"] },
      }, OWNER_PEER);
      eq(res.statusCode, 200, `approve with edits: ${JSON.stringify(res.json).slice(0, 200)}`);
      const edited = res.json.data;
      eq(edited.proposal.status, "approved");
      eq(edited.proposal.editedByOwner, true, "editedByOwner=1 when Owner edits");
      eq(edited.proposal.title, "原始提案标题", "original proposal title preserved");
      eq(edited.proposal.acceptance, "原始验收标准", "original proposal acceptance preserved");
      eq(edited.proposal.appliedVersion, 1);
      eq(edited.keyResult.title, "Owner 编辑后的标题", "canonical uses Owner edits");
      eq(edited.keyResult.acceptance, "Owner 编辑后的验收标准");
      deep([...edited.keyResult.requiredKinds], ["link", "path"], "canonical requiredKinds uses Owner edits");
      ok(edited.proposal.adoptedSnapshot, "adopted snapshot stored");
      eq(edited.proposal.adoptedSnapshot.title, "Owner 编辑后的标题");
      eq(edited.proposal.adoptedSnapshot.acceptance, "Owner 编辑后的验收标准");
      deep(edited.proposal.adoptedSnapshot.requiredKinds, ["link", "path"]);
      eq(edited.proposal.adoptedSnapshot.approvedBy, "owner");
      {
        const ev = queryControl("SELECT * FROM sf_events WHERE type = 'project.kr_definition_edited' AND subject_id = ?", edited.keyResult.krId);
        ok(ev.length >= 1, "Owner-edited approval emits project.kr_definition_edited");
        eq(JSON.parse(ev[0].payload).viaProposalId, p1.proposalId);
        eq(JSON.parse(ev[0].payload).editedByOwner, true);
      }

      // 3) reject a proposal; rejected proposal cannot be re-decided
      const p2raw = await S.tool("superfish_propose_key_result", validProposalArgs({ title: "将被驳回的提案" }));
      ok(p2raw.ok === true, `proposal p2: ${p2raw.error ?? ""}`);
      const p2 = p2raw.proposal;
      res = await S_http("POST", `${base}/key-result-proposals/${p2.proposalId}/reject`, { note: "范围不清，先不采纳" }, OWNER_PEER);
      eq(res.statusCode, 200, `reject status: ${JSON.stringify(res.json).slice(0, 180)}`);
      eq(res.json.data.status, "rejected");
      ok(res.json.data.decidedBy, "decidedBy set");
      ok(res.json.data.decidedAt, "decidedAt set");
      eq(res.json.data.decisionNote, "范围不清，先不采纳");
      eq(expectOk(engine.getProjectDetail(S.proj.key), "detail after reject").keyResults.some((k) => k.sourceProposalId === p2.proposalId), false, "rejected proposal creates no KR");
      res = await S_http("POST", `${base}/key-result-proposals/${p2.proposalId}/approve`, { note: "重复裁决" }, OWNER_PEER);
      eq(res.statusCode, 409, "re-deciding a rejected proposal is 409");
      eq(res.json.error?.code, "PROPOSAL_NOT_PENDING");
      {
        const rows = queryControl("SELECT * FROM sf_audit WHERE action = 'project.kr.reject' AND decision = 'allow' AND target_id = ?", p2.proposalId);
        eq(rows.length, 1);
        for (const f of ["actor_kind", "actor_id", "on_behalf_of", "recorded_by", "delegation_ref"]) ok(String(rows[0][f] ?? "").length > 0, `reject allow audit ${f} present`);
        eq(rows[0].delegation_ref, "human_gate:project.kr.reject");
        ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_proposal_rejected' AND subject_id = ?", p2.proposalId).length >= 1, "reject event emitted");
      }

      // 4) Owner direct create (HTTP) + forbidden legacy fields on create
      res = await S_http("POST", `${base}/key-results`, {}, OWNER_PEER);
      eq(res.statusCode, 400, "create without fields is 400");
      res = await S_http("POST", `${base}/key-results`, krDef({ title: "禁止字段新建", progressPct: 50, status: "achieved" }), OWNER_PEER);
      eq(res.statusCode, 400, "create with progressPct/status is 400");
      eq(res.json.error?.code, "FIELD_NOT_ALLOWED");
      res = await S_http("POST", `${base}/key-results`, krDef({ title: "待修订 KR", deliverable: "R 交付物", visibleOutcome: "R 可见成果", acceptance: "R 验收标准", streamId: S.streamA.streamId }), OWNER_PEER);
      eq(res.statusCode, 201, `Owner direct create: ${JSON.stringify(res.json).slice(0, 200)}`);
      const krRevise = res.json.data;
      eq(krRevise.lifecycle, "active");
      eq(krRevise.version, 1);
      eq(krRevise.approvedBy, "owner");
      ok(krRevise.approvedAt, "direct create approvedAt set");
      eq(krRevise.status, "pending");
      eq(krRevise.progressPct, 0);
      S.krRevise = krRevise;
      {
        const rows = queryControl("SELECT * FROM sf_audit WHERE action = 'project.kr.create' AND decision = 'allow' AND target_id = ?", krRevise.krId);
        eq(rows.length, 1);
        eq(rows[0].delegation_ref, "human_gate:project.kr.create");
        eq(rows[0].on_behalf_of, "human:owner");
        eq(rows[0].recorded_by, "panel:http");
        ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_created' AND subject_id = ?", krRevise.krId).length >= 1, "create event emitted");
      }

      // 5) two revise proposals on the same KR; approving one supersedes the other + version bump
      const revAraw = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: S.krRevise.krId, baseVersion: 1, streamId: S.streamA.streamId, title: "修订 A", requiredKinds: ["link"] }));
      ok(revAraw.ok === true, `revise A: ${revAraw.error ?? ""} ${revAraw.message ?? ""}`);
      const revA = revAraw.proposal;
      eq(revA.kind, "revise");
      eq(revA.krId, S.krRevise.krId);
      eq(revA.baseVersion, 1);
      const revBraw = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: S.krRevise.krId, baseVersion: 1, streamId: S.streamA.streamId, title: "修订 B", requiredKinds: ["link"] }));
      ok(revBraw.ok === true, `revise B: ${revBraw.error ?? ""}`);
      const revB = revBraw.proposal;
      eq(revB.status, "proposed");
      res = await S_http("POST", `${base}/key-result-proposals/${revA.proposalId}/approve`, {
        note: "采纳修订 A",
        edits: { acceptance: "A 修订后的验收标准" },
      }, OWNER_PEER);
      eq(res.statusCode, 200, `approve revise A: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.proposal.appliedVersion, 2);
      eq(res.json.data.proposal.editedByOwner, true);
      eq(res.json.data.keyResult.krId, S.krRevise.krId);
      eq(res.json.data.keyResult.version, 2, "revise approval bumps version 1->2");
      eq(res.json.data.keyResult.title, "修订 A");
      eq(res.json.data.keyResult.acceptance, "A 修订后的验收标准");
      eq(res.json.data.keyResult.lifecycle, "active", "definition edit never changes lifecycle");
      eq(expectOk(engine.getKeyResultProposal(revB.proposalId), "peer proposal B").status, "superseded", "same-KR other proposed proposal is superseded");
      {
        const ev = queryControl("SELECT * FROM sf_events WHERE type = 'project.kr_proposal_superseded'");
        ok(ev.some((e) => JSON.parse(e.payload).supersededBy === revA.proposalId && JSON.parse(e.payload).krId === S.krRevise.krId), "superseded event emitted for peer proposal");
        ok(ev.some((e) => e.subject_id === revB.proposalId), "superseded event subject is peer proposal");
      }

      // 6) baseVersion conflicts: stale propose, stale PATCH (409), stale approve after another edit (409)
      const stalePropose = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: S.krRevise.krId, baseVersion: 1, streamId: S.streamA.streamId, title: "过期基线修订" }));
      eq(stalePropose.ok, false, "proposal against stale baseVersion rejected");
      eq(stalePropose.error, "KR_VERSION_CONFLICT");
      res = await S_http("PATCH", `${base}/key-results/${S.krRevise.krId}`, { baseVersion: 1, title: "过期 Owner 编辑" }, OWNER_PEER);
      eq(res.statusCode, 409, "stale PATCH is 409");
      eq(res.json.error?.code, "KR_VERSION_CONFLICT");
      const revCraw = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: S.krRevise.krId, baseVersion: 2, streamId: S.streamA.streamId, title: "修订 C" }));
      ok(revCraw.ok === true, `revise C: ${revCraw.error ?? ""}`);
      const revC = revCraw.proposal;
      res = await S_http("PATCH", `${base}/key-results/${S.krRevise.krId}`, { baseVersion: 2, title: "Owner 直接编辑 v3" }, OWNER_PEER);
      eq(res.statusCode, 200, `Owner direct edit: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.version, 3, "Owner direct edit bumps version 2->3");
      eq(res.json.data.title, "Owner 直接编辑 v3");
      eq(res.json.data.lifecycle, "active");
      {
        const rows = queryControl("SELECT * FROM sf_audit WHERE action = 'project.kr.update' AND decision = 'allow' AND target_id = ?", S.krRevise.krId);
        eq(rows.length, 1);
        for (const f of ["actor_kind", "actor_id", "on_behalf_of", "recorded_by", "delegation_ref"]) ok(String(rows[0][f] ?? "").length > 0, `update allow audit ${f} present`);
        eq(rows[0].delegation_ref, "human_gate:project.kr.update");
        ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_definition_edited' AND subject_id = ?", S.krRevise.krId).length >= 2, "direct edit emits project.kr_definition_edited");
      }
      // F3: the direct Owner edit bumped the version, so the pending revise proposal based on v2
      // is superseded in the same transaction and can never be approved afterwards.
      eq(expectOk(engine.getKeyResultProposal(revC.proposalId), "revC after direct edit").status, "superseded", "direct Owner edit supersedes pending proposals on the old version");
      eq(expectOk(engine.getKeyResult(S.krRevise.krId), "KR after direct edit").openProposalCount, 0, "openProposalCount drops immediately after supersede");
      ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_proposal_superseded' AND subject_id = ?", revC.proposalId).length >= 1, "direct edit emits project.kr_proposal_superseded for stale peer");
      res = await S_http("POST", `${base}/key-result-proposals/${revC.proposalId}/approve`, { note: "过期修订" }, OWNER_PEER);
      eq(res.statusCode, 409, "approving a superseded proposal is 409");
      eq(res.json.error?.code, "PROPOSAL_NOT_PENDING");
      eq(expectOk(engine.getKeyResult(S.krRevise.krId), "KR after stale approve").version, 3, "stale approval does not modify KR");
      eq(expectOk(engine.getKeyResultProposal(revC.proposalId), "stale proposal after conflict").status, "superseded", "superseded proposal stays superseded");

      // 7) AI/Owner cannot write achieved / progress / lifecycle / status
      res = await S_http("PATCH", `${base}/key-results/${S.krRevise.krId}`, { baseVersion: 3, edits: { lifecycle: "achieved", status: "achieved", progressPct: 100, achieved: true } }, OWNER_PEER);
      eq(res.statusCode, 400, "forbidden fields PATCH is 400");
      eq(res.json.error?.code, "FIELD_NOT_ALLOWED");
      const afterForbidden = expectOk(engine.getKeyResult(S.krRevise.krId), "KR after forbidden edit");
      eq(afterForbidden.lifecycle, "active");
      eq(afterForbidden.status, "pending");
      eq(afterForbidden.progressPct, 0);
      eq(afterForbidden.version, 3);
      eq(afterForbidden.achievedBy, null);
      const pDraw = await S.tool("superfish_propose_key_result", validProposalArgs({ title: "禁止字段编辑提案", requiredKinds: ["link"] }));
      ok(pDraw.ok === true, `proposal pD: ${pDraw.error ?? ""}`);
      res = await S_http("POST", `${base}/key-result-proposals/${pDraw.proposal.proposalId}/approve`, { note: "夹带进度", edits: { progressPct: 100, achieved: true } }, OWNER_PEER);
      eq(res.statusCode, 400, "approve with forbidden edits is 400");
      eq(res.json.error?.code, "FIELD_NOT_ALLOWED");
      eq(expectOk(engine.getKeyResultProposal(pDraw.proposal.proposalId), "proposal pD after forbidden approve").status, "proposed", "forbidden-edit approval has no effect");
      eq(expectOk(engine.getKeyResultProposal(pDraw.proposal.proposalId), "proposal pD snapshot").editedByOwner, false);
    });

    // ── T4 ────────────────────────────────────────────────────────────────────────────────
    await test("T4. Artifacts root Owner-only; submit permission matrix; link/path syntax+fs validation; sha256+size", async () => {
      const { engine } = S;
      const base = `/projects/${S.proj.key}`;
      const mk = (over = {}) => {
        const r = engine.createKeyResult({ projectKey: S.proj.key, ...krDef(), actorId: "owner", humanApprovalVerified: true, ...over });
        ok(r.ok === true, `create KR ${over.title}: ${r.code} ${r.message}`);
        return r.data;
      };
      // path without any artifacts root bound -> ARTIFACT_AREA_NOT_BOUND
      S.krPath = mk({ title: "路径证据 KR", requiredKinds: ["path"], streamId: S.streamA.streamId, ownerBotId: S.bots.ownerBot.botId });
      let r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krPath.krId, kind: "path", target: "report.txt", actorId: "owner", humanApprovalVerified: true });
      expectErr(r, "ARTIFACT_AREA_NOT_BOUND", "path submit without artifacts root");
      eq(expectOk(engine.listKeyResultDeliveries(S.krPath.krId), "deliveries after rejected submit").length, 0);

      // artifacts root binding is Owner-only + real directory
      r = engine.addProjectRoot({ projectKey: S.proj.key, path: S.artifactsDir, purpose: "artifacts", actorKind: "bot", actorId: S.bots.pm.botId });
      expectErr(r, "HUMAN_GATE_REQUIRED", "bot binds artifacts root");
      r = engine.addProjectRoot({ projectKey: S.proj.key, path: S.artifactsDir, purpose: "artifacts", actorKind: "human", actorId: "owner", humanApprovalVerified: true, attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "tool:fake_bind", delegationRef: "human_gate:project.kr.artifact_root" } });
      expectErr(r, "HUMAN_GATE_REQUIRED", "tool-recorded artifacts root bind");
      r = engine.addProjectRoot({ projectKey: S.proj.key, path: join(S.artifactsDir, "report.txt"), purpose: "artifacts", actorKind: "human", actorId: "owner", humanApprovalVerified: true });
      expectErr(r, "ARTIFACT_ROOT_NOT_DIRECTORY", "artifacts root must be a directory");
      r = engine.addProjectRoot({ projectKey: S.proj.key, path: join(S.artBase, "does-not-exist"), purpose: "artifacts", actorKind: "human", actorId: "owner", humanApprovalVerified: true });
      expectErr(r, "ARTIFACT_ROOT_NOT_FOUND", "artifacts root must exist");
      let res = await S_http("POST", `${base}/roots`, { path: S.artifactsDir, purpose: "artifacts", label: "成果区" }, OWNER_PEER);
      eq(res.statusCode, 201, `Owner binds artifacts root: ${JSON.stringify(res.json).slice(0, 200)}`);
      const root = res.json.data;
      eq(root.purpose, "artifacts");
      eq(normPath(root.path), normPath(realpathSync(S.artifactsDir)), "artifacts root stored as the realpath (case/separator normalized)");
      S.rootId = root.rootId;
      ok(queryControl("SELECT 1 FROM sf_audit WHERE action = 'project.kr.artifact_root' OR (action = 'project.root.bind' AND decision = 'allow' AND delegation_ref = 'human_gate:project.kr.artifact_root')").length >= 1, "artifacts root bind audited");
      // workspace root for comparison: files there are NOT artifacts evidence
      const wsRoot = engine.addProjectRoot({ projectKey: S.proj.key, path: S.outsideDir, purpose: "workspace", actorKind: "human", actorId: "owner" });
      ok(wsRoot.ok === true, `workspace root bind: ${wsRoot.code ?? ""} ${wsRoot.message ?? ""}`);

      S.krPerm = mk({ title: "提交权限 KR", requiredKinds: ["link"], streamId: S.streamA.streamId, ownerBotId: S.bots.ownerBot.botId });
      S.krAbs = mk({ title: "绝对路径 KR", requiredKinds: ["path"], streamId: S.streamA.streamId });
      S.krTamp = mk({ title: "篡改重验 KR", requiredKinds: ["path"], streamId: S.streamA.streamId });
      S.krDel = mk({ title: "删除重验 KR", requiredKinds: ["path"], streamId: S.streamA.streamId });
      S.krBoth = mk({ title: "双证据 KR", requiredKinds: ["link", "path"], streamId: S.streamA.streamId });
      S.krRework = mk({ title: "退回重交 KR", requiredKinds: ["link"], streamId: S.streamA.streamId });
      S.krSuper = mk({ title: "证据替代 KR", requiredKinds: ["link"], streamId: S.streamA.streamId });
      S.krWithdraw = mk({ title: "撤回证据 KR", requiredKinds: ["link"], streamId: S.streamA.streamId });
      S.krRetire = mk({ title: "退役 KR", requiredKinds: ["link"], streamId: S.streamA.streamId });

      // F5 fail-closed: a human-shaped submit without explicit owner verification is denied and
      // audited; nothing is stored.
      {
        const before = expectOk(engine.listKeyResultDeliveries(S.krPerm.krId), "deliveries before omitted-flag submit").length;
        const rr = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krPerm.krId, kind: "link", target: "https://example.com/owner-unverified", actorId: "owner" });
        expectErr(rr, "HUMAN_GATE_REQUIRED", "Owner submit without explicit humanApprovalVerified is fail-closed");
        eq(expectOk(engine.listKeyResultDeliveries(S.krPerm.krId), "deliveries after omitted-flag submit").length, before, "omitted-flag submit stores no delivery");
        ok(queryControl("SELECT 1 FROM sf_audit WHERE action = 'project.kr_delivery.submit' AND decision = 'deny' AND actor_id = 'owner'").length >= 1, "omitted-flag submit denial is audited");
      }

      // Permission matrix (engine-level, real caller fields as derived from tool caller)
      const submit = (over) => engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krPerm.krId, kind: "link", target: "https://example.com/permission", actorKind: "bot", ...over });
      r = submit({ actorId: S.bots.workerA.botId, callerRole: "worker", callerStreamId: S.streamA.streamId, callerIsActiveMember: true });
      expectErr(r, "ROLE_PERMISSION_DENIED", "Worker cannot submit");
      r = submit({ actorId: S.bots.leaderB.botId, callerRole: "leader", callerStreamId: S.streamB.streamId, callerIsActiveMember: true });
      expectErr(r, "ROLE_PERMISSION_DENIED", "cross-stream Leader cannot submit");
      r = submit({ actorId: S.bots.outsider.botId, callerRole: null, callerIsActiveMember: false });
      expectErr(r, "ROLE_PERMISSION_DENIED", "non-member cannot submit");
      r = submit({ actorId: S.bots.pm.botId, callerRole: "pm", target: "https://example.com/perm-pm" });
      expectOk(r, "PM submits any KR in project");
      eq(r.data.delivery.submittedByKind, "bot");
      eq(r.data.delivery.submittedById, S.bots.pm.botId);
      S.krPermPmDelivery = r.data.delivery;
      r = submit({ actorId: S.bots.leaderA.botId, callerRole: "leader", callerStreamId: S.streamA.streamId, callerIsActiveMember: true, target: "https://example.com/perm-leader-a" });
      expectOk(r, "own-stream Leader submits");
      r = submit({ actorId: S.bots.ownerBot.botId, callerRole: "worker", callerStreamId: S.streamA.streamId, callerIsActiveMember: true, target: "https://example.com/perm-owner-bot" });
      expectOk(r, "KR responsible active-member BOT submits");
      eq(r.data.delivery.submittedById, S.bots.ownerBot.botId);
      // R-07: caller-supplied role flags are ignored; the active KR-owner membership is derived from the roster.
      r = submit({ actorId: S.bots.ownerBot.botId, callerRole: null, callerIsActiveMember: false, target: "https://example.com/perm-owner-bot-derived" });
      expectOk(r, "KR responsible active member submits even when caller-supplied role flags are omitted (derived from roster)");
      // R-07: a Worker cannot self-promote by passing callerRole="pm" in the request.
      r = submit({ actorId: S.bots.workerA.botId, callerRole: "pm", callerStreamId: S.streamA.streamId, callerIsActiveMember: true, target: "https://example.com/perm-worker-claims-pm" });
      expectErr(r, "ROLE_PERMISSION_DENIED", "Worker claiming callerRole=pm flag is still denied (role derived from membership)");
      // human spoof via tool channel / bot-prefixed id
      r = engine.submitKeyResultDelivery({
        projectKey: S.proj.key, krId: S.krPerm.krId, kind: "link", target: "https://example.com/spoof", actorId: "owner", actorKind: "human", humanApprovalVerified: true,
        attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "tool:superfish_submit_kr_delivery", delegationRef: "x" },
      });
      expectErr(r, "HUMAN_GATE_REQUIRED", "tool-recorded human submission spoof");
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krPerm.krId, kind: "link", target: "https://example.com/spoof2", actorId: "bot_pm_spoof", actorKind: "human", humanApprovalVerified: true });
      expectErr(r, "HUMAN_GATE_REQUIRED", "human-kind with bot-prefixed actorId spoof");
      // actual tool-level role/spoof checks
      const toolCross = await S.tool("superfish_submit_kr_delivery", { projectKey: S.proj.key, krId: S.krPerm.krId, kind: "link", target: "https://example.com/tool-cross", callerBotId: S.bots.leaderB.botId });
      eq(toolCross.ok, false, "tool: cross-stream Leader denied");
      eq(toolCross.error, "ROLE_PERMISSION_DENIED");
      const toolWorker = await S.tool("superfish_submit_kr_delivery", { projectKey: S.proj.key, krId: S.krPerm.krId, kind: "link", target: "https://example.com/tool-worker", callerBotId: S.bots.workerA.botId });
      eq(toolWorker.ok, false, "tool: Worker denied");
      eq(toolWorker.error, "ROLE_PERMISSION_DENIED");
      const toolSpoof = await S.tool("superfish_submit_kr_delivery", { projectKey: S.proj.key, krId: S.krPerm.krId, kind: "link", target: "https://example.com/tool-spoof", callerBotId: "owner" });
      eq(toolSpoof.ok, false, "tool: claimed human caller ID denied");
      ok(["ACTOR_SPOOFING_DENIED", "ROLE_PERMISSION_DENIED"].includes(toolSpoof.error), `tool: claimed owner caller ID error=${toolSpoof.error}`);
      const toolSpoof2 = await S.tool("superfish_propose_key_result", validProposalArgs({ callerBotId: "human:owner", title: "冒充人类提案" }));
      eq(toolSpoof2.ok, false, "tool: human-prefixed claimed bot id denied");
      eq(toolSpoof2.error, "ACTOR_SPOOFING_DENIED");

      // Link validation on krLink (still active at this point)
      const linkCountBefore = expectOk(engine.listKeyResultDeliveries(S.krLink.krId), "krLink deliveries before invalid").length;
      const denyAuditBefore = queryControl("SELECT count(*) AS n FROM sf_audit WHERE action = 'project.kr_delivery.submit' AND decision = 'deny'")[0].n;
      const badLinks = [
        ["javascript:alert(1)", "javascript"],
        ["file:///C:/Windows/win.ini", "file"],
        ["data:text/html,<h1>x</h1>", "data"],
        ["ftp://example.com/a.txt", "ftp"],
        ["", "empty"],
        ["   ", "whitespace"],
        ["https://user:password@example.com/a", "embedded credentials"],
        ["//example.com/a", "scheme-relative"],
        ["not a url", "malformed"],
        [`https://example.com/${"a".repeat(2050)}`, "over 2048"],
        ["http://example.com\\evil", "backslash"],
      ];
      for (const [target, label] of badLinks) {
        const rr = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krLink.krId, kind: "link", target, actorId: "owner", humanApprovalVerified: true });
        expectErr(rr, "INVALID_LINK_TARGET", `invalid link (${label})`);
      }
      eq(expectOk(engine.listKeyResultDeliveries(S.krLink.krId), "krLink deliveries after invalid").length, linkCountBefore, "invalid links are never stored as deliveries");
      const denyAuditAfter = queryControl("SELECT count(*) AS n FROM sf_audit WHERE action = 'project.kr_delivery.submit' AND decision = 'deny'")[0].n;
      ok(Number(denyAuditAfter) >= Number(denyAuditBefore) + badLinks.length, "each invalid delivery writes a deny audit row");
      // valid link submitted by PM through the AI tool
      const toolPm = await S.tool("superfish_submit_kr_delivery", { projectKey: S.proj.key, krId: S.krLink.krId, kind: "link", target: "https://example.com/kr-report?v=1", note: "PM 提交回归报告", callerBotId: S.bots.pm.botId });
      ok(toolPm.ok === true, `tool PM submits link: ${toolPm.error ?? ""} ${toolPm.message ?? ""}`);
      eq(toolPm.delivery.kind, "link");
      eq(toolPm.delivery.targetUrl, "https://example.com/kr-report?v=1");
      eq(toolPm.delivery.lifecycle, "submitted");
      eq(toolPm.delivery.validationStatus, "valid");
      eq(toolPm.delivery.submittedByKind, "bot");
      eq(toolPm.delivery.submittedById, S.bots.pm.botId);
      eq(toolPm.keyResult.lifecycle, "pending_acceptance");
      eq(toolPm.recordedBy, "tool:superfish_submit_kr_delivery");
      S.krLinkDelivery = toolPm.delivery;
      {
        const au = queryControl("SELECT * FROM sf_audit WHERE action = 'project.kr_delivery.submit' AND decision = 'allow' AND target_id = ?", toolPm.delivery.deliveryId);
        eq(au.length, 1);
        eq(au[0].actor_kind, "bot");
        eq(au[0].actor_id, S.bots.pm.botId);
        eq(au[0].recorded_by, "tool:superfish_submit_kr_delivery");
        ok(String(au[0].delegation_ref ?? "").length > 0, "tool submit audit delegation_ref present");
      }

      // Path validation on krPath: must be inside artifacts root (not workspace root)
      const badPaths = [
        ["../outside/secret.txt", "INVALID_ARTIFACT_PATH", "parent traversal"],
        ["nested/../report.txt", "INVALID_ARTIFACT_PATH", "embedded traversal"],
        ["report\0.txt", "INVALID_ARTIFACT_PATH", "NUL byte"],
        ["C:report.txt", "INVALID_ARTIFACT_PATH", "drive-relative path"],
        ["", "INVALID_ARTIFACT_PATH", "empty path"],
        ["\\\\server\\share\\x.txt", "INVALID_ARTIFACT_PATH", "UNC path"],
        ["..\\outside\\secret.txt", "INVALID_ARTIFACT_PATH", "backslash traversal"],
        [join(S.outsideDir, "secret.txt"), "OUTSIDE_ARTIFACT_AREA", "absolute outside"],
        [join(S.evilDir, "evil.txt"), "OUTSIDE_ARTIFACT_AREA", "prefix-similar sibling"],
        ["escape-link/secret.txt", S.junctionMade ? "OUTSIDE_ARTIFACT_AREA" : null, "junction escape"],
        ["folder", "NOT_A_FILE", "directory"],
        ["missing.txt", "NOT_A_FILE", "nonexistent file"],
        ["empty.txt", "EMPTY_FILE", "0-byte file"],
        ["big.bin", "TOO_LARGE", "over size cap"],
      ];
      for (const [target, code, label] of badPaths) {
        if (code === null) { console.log("  [warn] skipping junction-escape negative case (junction unavailable)"); continue; }
        const rr = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krPath.krId, kind: "path", target, actorId: "owner", humanApprovalVerified: true });
        expectErr(rr, code, `invalid path (${label})`);
      }
      eq(expectOk(engine.listKeyResultDeliveries(S.krPath.krId), "krPath deliveries after invalid").length, 0, "invalid paths are never stored as deliveries");
      eq(expectOk(engine.getKeyResult(S.krPath.krId), "krPath after invalid").lifecycle, "active", "failed submissions leave KR active");

      // valid relative path: realpath containment + sha256 + size + mtime stored, never copied
      const reportBytes = readFileSync(join(S.artifactsDir, "report.txt"));
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krPath.krId, kind: "path", target: "report.txt", note: "报告 v1", actorId: "owner", humanApprovalVerified: true });
      const pathData = expectOk(r, "owner submits relative path in artifacts root");
      const dPath = pathData.delivery;
      eq(dPath.kind, "path");
      eq(dPath.relPath, "report.txt");
      eq(normPath(dPath.absPath), normPath(realpathSync(join(S.artifactsDir, "report.txt"))), "absPath is the real path of the artifact (normalized storage form)");
      eq(dPath.rootId, S.rootId);
      eq(dPath.sha256, sha256(reportBytes), "stored sha256 equals file content hash");
      eq(dPath.sizeBytes, reportBytes.length, "stored size equals file length");
      ok(typeof dPath.mtimeMs === "number" && dPath.mtimeMs > 0, "mtime_ms stored");
      eq(dPath.validationStatus, "valid");
      eq(dPath.lifecycle, "submitted");
      eq(dPath.evidenceChanged, false);
      eq(dPath.submittedByKind, "human");
      eq(dPath.submittedById, "owner");
      ok(typeof dPath.shortSha === "string" && dPath.shortSha.length > 0, "shortSha surfaced");
      eq(pathData.keyResult.lifecycle, "pending_acceptance");
      S.krPathDelivery = dPath;
      eq(statSync(join(S.artifactsDir, "report.txt")).size, reportBytes.length, "original file still exists in place");
      eq(listFilesRecursive(S.dir).filter((f) => f.endsWith("report.txt") || f.endsWith("second.txt")).length, 0, "evidence referenced in place, never copied into plugin data dir");

      // valid absolute path inside root
      const absTarget = join(S.artifactsDir, "nested", "second.txt");
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krAbs.krId, kind: "path", target: absTarget, actorId: "owner", humanApprovalVerified: true });
      const absData = expectOk(r, "owner submits absolute path inside artifacts root");
      eq(absData.delivery.relPath, "nested/second.txt");
      eq(normPath(absData.delivery.absPath), normPath(realpathSync(absTarget)), "absolute-path delivery stores the real path");
      eq(absData.delivery.sha256, sha256(readFileSync(absTarget)));
      eq(absData.delivery.sizeBytes, Buffer.byteLength(SECOND_V1));
      S.krAbsDelivery = absData.delivery;

      // Additional submissions for later acceptance/rework tests
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krTamp.krId, kind: "path", target: "tamper.txt", actorId: "owner", humanApprovalVerified: true });
      S.krTampDelivery = expectOk(r, "submit tamper target").delivery;
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krDel.krId, kind: "path", target: "delete-me.txt", actorId: "owner", humanApprovalVerified: true });
      S.krDelDelivery = expectOk(r, "submit delete target").delivery;
    });

    // ── T5 ────────────────────────────────────────────────────────────────────────────────
    await test("T5. Owner accept → achieved; tamper/delete reverify; partial evidence; rework; supersede history; withdraw; retire", async () => {
      const { engine } = S;
      const base = `/projects/${S.proj.key}`;
      const accept = (krId, deliveryId, note) => S_http("POST", `${base}/key-results/${krId}/deliveries/${deliveryId}/accept`, { note }, OWNER_PEER);

      // non-owner cannot accept
      let res = await S_http("POST", `${base}/key-results/${S.krLink.krId}/deliveries/${S.krLinkDelivery.deliveryId}/accept`, { note: "guest" }, GUEST_PEER);
      eq(res.statusCode, 403, "guest accept is 403");
      eq(res.json.error?.code, "OWNER_REQUIRED");
      let r = engine.acceptKeyResultDelivery({ krId: S.krLink.krId, deliveryId: S.krLinkDelivery.deliveryId, projectKey: S.proj.key, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "HUMAN_GATE_REQUIRED", "PM/bot cannot accept via engine");
      eq(expectOk(engine.getKeyResult(S.krLink.krId), "krLink before accept").lifecycle, "pending_acceptance", "submission alone does not achieve a KR");

      // 1) Owner accepts link → achieved, counted, audited 4-slot, events
      const patrolBefore = expectOk(engine.patrolProject(S.proj.key), "patrol before accept").keyResultsSummary;
      res = await accept(S.krLink.krId, S.krLinkDelivery.deliveryId, "链接内容已人工核验，验收通过");
      eq(res.statusCode, 200, `owner accepts link: ${JSON.stringify(res.json).slice(0, 200)}`);
      const accLink = res.json.data;
      eq(accLink.achieved, true);
      deep(accLink.missingKinds, []);
      eq(accLink.delivery.lifecycle, "accepted");
      eq(accLink.keyResult.lifecycle, "achieved");
      ok(accLink.keyResult.achievedBy, "achievedBy set");
      ok(accLink.keyResult.achievedAt, "achievedAt set");
      const patrolAfter = expectOk(engine.patrolProject(S.proj.key), "patrol after accept").keyResultsSummary;
      eq(patrolAfter.achieved, patrolBefore.achieved + 1, "only Owner acceptance increments achieved KPI");
      eq(patrolAfter.total, patrolBefore.total, "KR total unchanged by acceptance");
      {
        const rows = queryControl("SELECT * FROM sf_audit WHERE action = 'project.kr_delivery.accept' AND decision = 'allow' AND target_id = ?", S.krLinkDelivery.deliveryId);
        eq(rows.length, 1);
        const a = rows[0];
        eq(a.actor_kind, "human");
        eq(a.actor_id, "owner");
        eq(a.on_behalf_of, "human:owner");
        eq(a.recorded_by, "panel:http");
        eq(a.delegation_ref, "human_gate:project.kr.accept_delivery");
        ok(a.event_id, "accept audit links event");
        ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_delivery_accepted' AND subject_id = ?", S.krLinkDelivery.deliveryId).length >= 1, "delivery accepted event");
        ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_achieved' AND subject_id = ?", S.krLink.krId).length >= 1, "project.kr_achieved event");
      }
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krLink.krId, kind: "link", target: "https://example.com/after-achieved", actorId: "owner", humanApprovalVerified: true });
      expectErr(r, "KR_STATE_CONFLICT", "achieved KR rejects new submissions");
      res = await accept(S.krLink.krId, S.krLinkDelivery.deliveryId, "重复验收");
      eq(res.statusCode, 409, "re-accepting an accepted delivery is 409");
      eq(res.json.error?.code, "KR_STATE_CONFLICT");

      // 2) Owner accepts path delivery; original evidence referenced in place
      res = await accept(S.krPath.krId, S.krPathDelivery.deliveryId, "文件已人工核验，验收通过");
      eq(res.statusCode, 200, `owner accepts path: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.achieved, true);
      eq(res.json.data.keyResult.lifecycle, "achieved");
      eq(readFileSync(join(S.artifactsDir, "report.txt"), "utf8"), REPORT_V1, "original artifact still exists unchanged after acceptance");
      eq(listFilesRecursive(S.dir).filter((f) => f.endsWith("report.txt") || f.endsWith("second.txt")).length, 0, "no copy of accepted evidence moved/copied into plugin data dir");

      // 3) partial evidence: accept link only -> pending_acceptance + missingKinds [path]
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krBoth.krId, kind: "link", target: "https://example.com/both-link", actorId: "owner", humanApprovalVerified: true });
      const bothLink1 = expectOk(r, "both: submit link 1").delivery;
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krBoth.krId, kind: "path", target: "report.txt", actorId: "owner", humanApprovalVerified: true });
      const bothPath = expectOk(r, "both: submit path").delivery;
      res = await accept(S.krBoth.krId, bothLink1.deliveryId, "先验收链接");
      eq(res.statusCode, 200);
      eq(res.json.data.achieved, false, "link alone does not satisfy requiredKinds link+path");
      deep(res.json.data.missingKinds, ["path"]);
      eq(res.json.data.delivery.lifecycle, "accepted");
      eq(res.json.data.keyResult.lifecycle, "pending_acceptance");
      eq(expectOk(engine.getKeyResult(S.krBoth.krId), "both after partial").lifecycle, "pending_acceptance", "partial acceptance is not achieved");
      // replace an already accepted delivery: accepted -> superseded when a newer accepted link replaces it
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krBoth.krId, kind: "link", target: "https://example.com/both-link-v2", supersedesDeliveryId: bothLink1.deliveryId, actorId: "owner", humanApprovalVerified: true });
      const bothLink2 = expectOk(r, "both: supersede accepted link with new link").delivery;
      eq(bothLink2.supersedesDeliveryId, bothLink1.deliveryId);
      eq(expectOk(engine.getKeyResultDelivery(bothLink1.deliveryId), "both link1 after supersede").lifecycle, "superseded", "accepted delivery superseded by newer submission");
      res = await accept(S.krBoth.krId, bothLink2.deliveryId, "验收新链接");
      eq(res.statusCode, 200);
      eq(res.json.data.achieved, false);
      deep(res.json.data.missingKinds, ["path"]);
      eq(res.json.data.delivery.lifecycle, "accepted");
      res = await accept(S.krBoth.krId, bothPath.deliveryId, "再验收文件");
      eq(res.statusCode, 200);
      eq(res.json.data.achieved, true, "all required kinds accepted -> achieved");
      deep(res.json.data.missingKinds, []);
      eq(res.json.data.keyResult.lifecycle, "achieved");
      const bothList = expectOk(engine.listKeyResultDeliveries(S.krBoth.krId), "both history");
      eq(bothList.length, 3, "superseded/accepted evidence rows retained (never physically deleted)");
      eq(bothList.find((d) => d.deliveryId === bothLink1.deliveryId).lifecycle, "superseded");
      eq(bothList.find((d) => d.deliveryId === bothLink2.deliveryId).lifecycle, "accepted");
      eq(bothList.find((d) => d.deliveryId === bothPath.deliveryId).lifecycle, "accepted");

      // 4) tampered file → acceptance re-verification rejects, marks invalid; resubmit → accept
      writeFileSync(join(S.artifactsDir, "tamper.txt"), TAMPER_V2);
      res = await accept(S.krTamp.krId, S.krTampDelivery.deliveryId, "验收被篡改文件");
      eq(res.statusCode, 422, "tampered evidence acceptance is 422");
      eq(res.json.error?.code, "KR_EVIDENCE_CHANGED");
      let dView = expectOk(engine.getKeyResultDelivery(S.krTampDelivery.deliveryId), "tampered delivery view");
      eq(dView.validationStatus, "invalid");
      eq(dView.lifecycle, "submitted");
      eq(dView.evidenceChanged, true);
      eq(dView.validation.code, "KR_EVIDENCE_CHANGED");
      eq(expectOk(engine.getKeyResult(S.krTamp.krId), "tampered KR").lifecycle, "pending_acceptance", "re-verification failure never produces achieved");
      ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_delivery_denied' AND payload LIKE '%acceptance_reverify%' AND subject_id = ?", S.krTampDelivery.deliveryId).length >= 1, "reverify denial event emitted");
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krTamp.krId, kind: "path", target: "tamper.txt", actorId: "owner", humanApprovalVerified: true });
      const tamper2 = expectOk(r, "resubmit changed file as a new delivery").delivery;
      eq(tamper2.validationStatus, "valid");
      eq(tamper2.sha256, sha256(Buffer.from(TAMPER_V2, "utf8")));
      ok(tamper2.sha256 !== S.krTampDelivery.sha256, "resubmission records the new hash");
      res = await accept(S.krTamp.krId, tamper2.deliveryId, "新文件已核验");
      eq(res.statusCode, 200);
      eq(res.json.data.achieved, true);
      eq(expectOk(engine.getKeyResultDelivery(S.krTampDelivery.deliveryId), "old invalid delivery retained").validationStatus, "invalid");
      eq(expectOk(engine.listKeyResultDeliveries(S.krTamp.krId), "tamper history").length, 2, "invalid delivery is retained in history");

      // 5) deleted file → acceptance reverify rejects
      unlinkSync(join(S.artifactsDir, "delete-me.txt"));
      res = await accept(S.krDel.krId, S.krDelDelivery.deliveryId, "验收已删除文件");
      eq(res.statusCode, 422, "deleted evidence acceptance is 422");
      eq(res.json.error?.code, "KR_EVIDENCE_CHANGED");
      dView = expectOk(engine.getKeyResultDelivery(S.krDelDelivery.deliveryId), "deleted delivery view");
      eq(dView.validationStatus, "invalid");
      eq(expectOk(engine.getKeyResult(S.krDel.krId), "deleted-file KR").lifecycle, "pending_acceptance");

      // 6) reject → rework → resubmit → accept; both rows retained
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krRework.krId, kind: "link", target: "https://example.com/rw-v1", actorId: "owner", humanApprovalVerified: true });
      const rw1 = expectOk(r, "rework: submit v1").delivery;
      res = await S_http("POST", `${base}/key-results/${S.krRework.krId}/deliveries/${rw1.deliveryId}/reject`, { note: "请重交可核验版本" }, OWNER_PEER);
      eq(res.statusCode, 200, `reject delivery: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.delivery.lifecycle, "rejected");
      eq(res.json.data.delivery.decisionNote, "请重交可核验版本");
      eq(res.json.data.keyResult.lifecycle, "rework");
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krRework.krId, kind: "link", target: "https://example.com/rw-v2", actorId: "owner", humanApprovalVerified: true });
      const rw2 = expectOk(r, "rework: submit v2").delivery;
      eq(r.data.keyResult.lifecycle, "pending_acceptance", "resubmission after rework moves back to pending_acceptance");
      res = await accept(S.krRework.krId, rw2.deliveryId, "重交版本验收通过");
      eq(res.statusCode, 200);
      eq(res.json.data.achieved, true);
      const rwList = expectOk(engine.listKeyResultDeliveries(S.krRework.krId), "rework history");
      eq(rwList.length, 2);
      ok(rwList.some((d) => d.deliveryId === rw1.deliveryId && d.lifecycle === "rejected"), "rejected delivery retained");
      ok(rwList.some((d) => d.deliveryId === rw2.deliveryId && d.lifecycle === "accepted"), "accepted delivery present");
      eq(expectOk(engine.getKeyResultDelivery(rw1.deliveryId), "rejected delivery still readable").lifecycle, "rejected");

      // 7) supersede submitted evidence + history retention
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krSuper.krId, kind: "link", target: "https://example.com/super-a", actorId: "owner", humanApprovalVerified: true });
      const superA = expectOk(r, "super: submit A").delivery;
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krSuper.krId, kind: "link", target: "https://example.com/super-b", supersedesDeliveryId: superA.deliveryId, actorId: "owner", humanApprovalVerified: true });
      const superB = expectOk(r, "super: submit B supersedes A").delivery;
      eq(superB.supersedesDeliveryId, superA.deliveryId);
      eq(expectOk(engine.getKeyResultDelivery(superA.deliveryId), "super A after supersede").lifecycle, "superseded");
      res = await accept(S.krSuper.krId, superA.deliveryId, "验收已被替代的证据");
      eq(res.statusCode, 409, "accepting a superseded delivery is conflict");
      eq(res.json.error?.code, "KR_DELIVERY_NOT_PENDING");
      res = await accept(S.krSuper.krId, superB.deliveryId, "验收替代证据");
      eq(res.statusCode, 200);
      eq(res.json.data.achieved, true);
      const superList = expectOk(engine.listKeyResultDeliveries(S.krSuper.krId), "super history");
      eq(superList.length, 2, "superseded evidence row is not physically deleted");
      eq(superList.find((d) => d.deliveryId === superA.deliveryId).lifecycle, "superseded");
      eq(superList.find((d) => d.deliveryId === superB.deliveryId).lifecycle, "accepted");
      const dbCount = queryControl("SELECT count(*) AS n FROM sf_kr_deliveries WHERE kr_id = ?", S.krSuper.krId)[0].n;
      eq(Number(dbCount), 2, "superseded delivery still present in sf_kr_deliveries");

      // 8) submitter withdraw; non-submitter denied; KR returns to active
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krWithdraw.krId, kind: "link", target: "https://example.com/withdraw", actorId: S.bots.leaderA.botId, actorKind: "bot", callerRole: "leader", callerStreamId: S.streamA.streamId, callerIsActiveMember: true });
      const wd = expectOk(r, "leaderA submits for withdraw test").delivery;
      eq(r.data.keyResult.lifecycle, "pending_acceptance");
      r = engine.withdrawKeyResultDelivery({ deliveryId: wd.deliveryId, krId: S.krWithdraw.krId, actorId: S.bots.pm.botId, actorKind: "bot" });
      expectErr(r, "POLICY_DENIED", "non-submitter cannot withdraw");
      r = engine.withdrawKeyResultDelivery({ deliveryId: wd.deliveryId, krId: S.krWithdraw.krId, actorId: "owner", actorKind: "human" });
      expectErr(r, "POLICY_DENIED", "Owner withdraw without explicit humanApprovalVerified is fail-closed (falls back to submitter check)");
      r = engine.withdrawKeyResultDelivery({ deliveryId: wd.deliveryId, krId: S.krWithdraw.krId, actorId: S.bots.leaderA.botId, actorKind: "bot" });
      ok(r.ok === true, `submitter withdraws: ${r.code ?? ""} ${r.message ?? ""}`);
      eq(r.data.delivery.lifecycle, "withdrawn");
      eq(r.data.keyResult.lifecycle, "active", "withdrawing the only pending delivery returns KR to active");
      eq(expectOk(engine.listKeyResultDeliveries(S.krWithdraw.krId), "withdraw history").length, 1, "withdrawn delivery retained");

      // 9) soft retire (DELETE route) — evidence row/records preserved, no new submissions
      const totalBeforeRetire = expectOk(engine.patrolProject(S.proj.key), "patrol before retire").keyResultsSummary.total;
      res = await S_http("DELETE", `${base}/key-results/${S.krRetire.krId}`, {}, OWNER_PEER);
      eq(res.statusCode, 200, `Owner retires KR: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.lifecycle, "retired");
      ok(res.json.data.retiredBy, "retiredBy set");
      ok(res.json.data.retiredAt, "retiredAt set");
      const afterRetire = expectOk(engine.getProjectDetail(S.proj.key), "detail after retire");
      ok(afterRetire.keyResults.some((k) => k.krId === S.krRetire.krId), "retired KR still readable (soft retire, not hard delete)");
      eq(afterRetire.keyResults.find((k) => k.krId === S.krRetire.krId).lifecycle, "retired");
      eq(expectOk(engine.patrolProject(S.proj.key), "patrol after retire").keyResultsSummary.total, totalBeforeRetire - 1, "retired KR excluded from formal total");
      r = engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId: S.krRetire.krId, kind: "link", target: "https://example.com/after-retire", actorId: "owner", humanApprovalVerified: true });
      expectErr(r, "KR_STATE_CONFLICT", "retired KR rejects submissions");
      res = await accept(S.krRetire.krId, "dl_none", "验收退休 KR");
      eq(res.statusCode, 409, "accept on retired KR is conflict");
      ok(queryControl("SELECT 1 FROM sf_events WHERE type LIKE 'project.kr_retired%'").length >= 1, "retire event emitted");
    });

    // ── T6 ────────────────────────────────────────────────────────────────────────────────
    await test("T6. DTO/read paths, roster facts, nudge candidates, cross-project isolation, cache invalidation, 4-slot audit", async () => {
      const { engine } = S;
      const base = `/projects/${S.proj.key}`;
      const det = expectOk(engine.getProjectDetail(S.proj.key), "detail");
      const linkView = det.keyResults.find((k) => k.krId === S.krLink.krId);
      ok(linkView, "accepted KR present in detail");
      eq(linkView.lifecycle, "achieved");
      eq(linkView.version, 1);
      eq(linkView.deliverable, S.p0.deliverable);
      eq(linkView.visibleOutcome, S.p0.visibleOutcome);
      deep([...linkView.requiredKinds], ["link"]);
      eq(linkView.minValidDeliveries, 1);
      eq(typeof linkView.openProposalCount, "number");
      eq(typeof linkView.pendingDeliveryCount, "number");
      eq(typeof linkView.validDeliveryCount, "number");
      eq(linkView.validDeliveryCount, 1, "accepted valid delivery counted");
      ok(linkView.latestDeliveryAt, "latestDeliveryAt populated");
      ok(linkView.achievedBy && linkView.achievedAt, "achieved facts populated");
      ok(typeof linkView.approvedBy === "string" && linkView.approvedBy.length > 0, "approvedBy populated");
      const reviseView = det.keyResults.find((k) => k.krId === S.krRevise.krId);
      eq(reviseView.version, 3, "owner-edited version visible in detail");
      eq(reviseView.title, "Owner 直接编辑 v3");
      ok(Array.isArray(det.krProposals) && det.krProposals.length > 0, "detail.krProposals populated");
      ok(det.krProposals.some((p) => p.proposalId === S.p0.proposalId && p.status === "approved"), "approved proposal visible");
      ok(Array.isArray(det.krDeliveries) && det.krDeliveries.length > 0, "detail.krDeliveries populated");
      ok(det.krDeliveries.some((d) => d.krId === S.krBoth.krId), "delivery rows for KR visible");
      ok(Array.isArray(det.artifactRoots) && det.artifactRoots.length === 1, "detail.artifactRoots has the bound artifacts root");
      eq(det.artifactRoots[0].rootId, S.rootId);
      eq(det.artifactRoots[0].purpose, "artifacts");
      ok(det.roots.some((r) => r.rootId === S.rootId && r.purpose === "artifacts"), "detail.roots carries purpose");
      ok(det.roots.some((r) => r.purpose === "workspace"), "workspace root retained with purpose=workspace");

      // HTTP read paths
      let res = await S_http("GET", `/projects/${S.proj.key}`, undefined, OWNER_PEER);
      eq(res.statusCode, 200);
      eq(res.json.ok, true);
      ok(Array.isArray(res.json.data.keyResults) && res.json.data.keyResults.some((k) => k.krId === S.krLink.krId && k.lifecycle === "achieved"), "HTTP detail returns new KR fields");
      ok(Array.isArray(res.json.data.krProposals) && res.json.data.krProposals.length > 0, "HTTP detail returns krProposals");
      ok(Array.isArray(res.json.data.krDeliveries), "HTTP detail returns krDeliveries");
      ok(Array.isArray(res.json.data.artifactRoots) && res.json.data.artifactRoots.length === 1, "HTTP detail returns artifactRoots");
      res = await S_http("GET", `${base}/key-result-proposals?status=superseded`, undefined, OWNER_PEER);
      eq(res.statusCode, 200);
      ok(res.json.data.every((p) => p.status === "superseded"), "proposal list status filter works");
      ok(res.json.data.length >= 1, "superseded proposals visible via API");
      res = await S_http("GET", `${base}/key-result-proposals?status=approved`, undefined, OWNER_PEER);
      ok(res.json.data.some((p) => p.proposalId === S.p0.proposalId), "approved proposals filter includes p0");
      res = await S_http("GET", `${base}/key-results/${S.krLink.krId}/deliveries`, undefined, OWNER_PEER);
      eq(res.statusCode, 200);
      ok(res.json.data.some((d) => d.deliveryId === S.krLinkDelivery.deliveryId && d.lifecycle === "accepted"), "deliveries read endpoint returns accepted evidence with sha/size fields");
      ok(res.json.data.some((d) => d.kind === "path" || d.kind === "link"), "deliveries read endpoint typed deliveries");

      // Roster tool returns the new KR facts
      const roster = await S.tool("superfish_get_project_roster", { projectKey: S.proj.key });
      eq(roster.ok, true, `roster tool: ${roster.error ?? ""} ${roster.message ?? ""}`);
      ok(Array.isArray(roster.keyResults) && roster.keyResults.some((k) => k.krId === S.krLink.krId && k.lifecycle === "achieved" && k.version === 1), "roster keyResults with lifecycle/version");
      ok(Array.isArray(roster.krProposals) && roster.krProposals.length > 0, "roster krProposals");
      ok(Array.isArray(roster.pendingKrProposals) && roster.pendingKrProposals.every((p) => p.status === "proposed"), "roster pendingKrProposals only proposed");
      eq(roster.pendingKrProposals.length, expectOk(engine.listKeyResultProposals(S.proj.key, "proposed"), "proposed count").length, "roster pendingKrProposals matches store");
      ok(Array.isArray(roster.krDeliveries) && roster.krDeliveries.length > 0, "roster krDeliveries");
      ok(Array.isArray(roster.artifactRoots) && roster.artifactRoots.length === 1, "roster artifactRoots");
      ok(roster.roots.every((r) => r.purpose === "workspace" || r.purpose === "artifacts"), "roster roots include purpose");
      ok(Array.isArray(roster.krNudgeCandidates), "roster krNudgeCandidates array");

      // nudge facts: only active/rework/pending_acceptance; no achieved/retired/legacy; fields present
      const nudges = expectOk(engine.listKeyResultNudgeCandidates(S.proj.key), "nudge candidates");
      ok(nudges.length > 0, "nudge candidates exist for non-achieved KRs");
      ok(nudges.every((n) => !["achieved", "retired", "legacy_unreviewed"].includes(n.lifecycle)), "achieved/retired/legacy KRs are never nudge candidates");
      ok(nudges.some((n) => n.lifecycle === "pending_acceptance" && n.nudgeReason === "acceptance_waiting"), "pending_acceptance produces acceptance_waiting reason");
      for (const f of ["krId", "projectId", "projectKey", "streamId", "lifecycle", "ownerBotId", "streamLeaderBotId", "pmBotId", "dueAt", "latestDeliveryAt", "pendingAcceptanceCount", "openProposalCount", "nudgeReason"]) {
        ok(Object.prototype.hasOwnProperty.call(nudges[0], f), `nudge candidate exposes ${f}`);
      }
      const tamperNudge = nudges.find((n) => n.krId === S.krDel.krId);
      ok(tamperNudge && tamperNudge.nudgeReason === "acceptance_waiting", "KR whose delivery became invalid but still pending acceptance is surfaced to Owner");
      res = await S_http("GET", `${base}/key-results/nudge-candidates`, undefined, OWNER_PEER);
      eq(res.statusCode, 200);
      ok(Array.isArray(res.json.data) && res.json.data.length === nudges.length, "nudge candidates HTTP route matches engine");

      // Cross-project isolation
      const proj2 = expectOk(engine.createProject({ name: "v3.1 KR 隔离项目", type: "code" }, "owner"), "create second project");
      res = await S_http("GET", `/projects/${proj2.key}/key-results/${S.krLink.krId}/deliveries`, undefined, OWNER_PEER);
      eq(res.statusCode, 404, "deliveries of another project's KR are not readable through this project");
      res = await S_http("POST", `/projects/${proj2.key}/key-result-proposals/${S.p0.proposalId}/approve`, { note: "cross project approve" }, OWNER_PEER);
      eq(res.statusCode, 404, "proposal cannot be approved through another project's route");
      let r = engine.submitKeyResultDelivery({ projectKey: proj2.key, krId: S.krLink.krId, kind: "link", target: "https://example.com/cross-project", actorId: "owner", humanApprovalVerified: true });
      expectErr(r, "KR_NOT_FOUND", "cross-project delivery submit rejected");
      r = engine.proposeKeyResult({ projectKey: proj2.key, krId: S.krLink.krId, title: "跨项目修订", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"], actorId: S.bots.pm.botId, actorKind: "bot", proposedByKind: "bot" });
      expectErr(r, "KR_NOT_FOUND", "cross-project proposal against another project's KR rejected");

      // Cache invalidation on writes (detail read cache must not serve stale data)
      const beforeCreate = expectOk(engine.getProjectDetail(S.proj.key), "detail before cache create");
      const cacheKr = expectOk(engine.createKeyResult({ projectKey: S.proj.key, ...krDef({ title: "缓存失效验证 KR" }), actorId: "owner", humanApprovalVerified: true }), "create KR for cache test");
      const afterCreate = expectOk(engine.getProjectDetail(S.proj.key), "detail after cache create");
      eq(afterCreate.keyResults.some((k) => k.krId === cacheKr.krId), true, "detail read after create sees the new KR (cache invalidated)");
      eq(afterCreate.keyResults.length, beforeCreate.keyResults.length + 1);
      const propsBefore = afterCreate.krProposals.length;
      const cacheProp = await S.tool("superfish_propose_key_result", validProposalArgs({ title: "缓存失效验证提案" }));
      ok(cacheProp.ok === true, `proposal for cache test: ${cacheProp.error ?? ""}`);
      const afterProp = expectOk(engine.getProjectDetail(S.proj.key), "detail after cache proposal");
      eq(afterProp.krProposals.length, propsBefore + 1, "detail read after proposal write is fresh");
      ok(afterProp.krProposals.some((p) => p.proposalId === cacheProp.proposal.proposalId), "new proposal visible immediately");
      const afterProp2 = expectOk(engine.getProjectDetail(S.proj.key), "detail re-read from cache");
      eq(afterProp2.krProposals.length, afterProp.krProposals.length, "repeated reads are stable");

      // Allow-audit four-slot completeness for every Owner human gate action
      for (const action of ["project.kr.approve", "project.kr.reject", "project.kr.create", "project.kr.update", "project.kr_delivery.accept"]) {
        const rows = queryControl("SELECT * FROM sf_audit WHERE action = ? AND decision = 'allow'", action);
        ok(rows.length >= 1, `allow audit exists for ${action}`);
        for (const row of rows) {
          for (const f of ["actor_kind", "actor_id", "on_behalf_of", "recorded_by", "delegation_ref"]) {
            ok(typeof row[f] === "string" && row[f].length > 0, `${action} allow audit ${f} must be non-empty (row=${row.audit_id})`);
          }
          eq(row.actor_kind, "human", `${action} allow audit actor_kind human`);
        }
      }
      for (const action of ["project.kr_delivery.submit", "project.kr_delivery.reject", "project.kr_delivery.withdraw"]) {
        const rows = queryControl("SELECT * FROM sf_audit WHERE action = ? AND decision = 'allow'", action);
        ok(rows.length >= 1, `allow audit exists for ${action}`);
        ok(rows.every((row2) => String(row2.actor_id).length > 0 && String(row2.recorded_by).length > 0), `${action} allow audit carries actor + recorded_by`);
      }
      const allDeny = queryControl("SELECT count(*) AS n FROM sf_audit WHERE decision = 'deny'")[0].n;
      ok(Number(allDeny) >= 15, "deny audit trail accumulated across permission/gate failures");
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T7 (F2/F3). achieved definition freeze → Owner reopen; direct edit/adopt supersede peers
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T7. F2 achieved KR frozen until Owner reopen (PATCH/revise/approve denied, version unchanged); F3 direct edit/adopt supersede stale pending proposals", async () => {
      const { engine } = S;
      const base = `/projects/${S.proj.key}`;
      const ownerHuman = { actorId: "owner", actorKind: "human", humanApprovalVerified: true };
      const mkOwner = (title) => expectOk(engine.createKeyResult({ projectKey: S.proj.key, ...krDef({ title, streamId: S.streamA.streamId }), ...ownerHuman }), `create KR ${title}`);
      const submitOwner = (krId, target) => expectOk(engine.submitKeyResultDelivery({ projectKey: S.proj.key, krId, kind: "link", target, ...ownerHuman }), "owner submits delivery");
      const acceptOwner = (krId, deliveryId) => expectOk(engine.acceptKeyResultDelivery({ krId, deliveryId, projectKey: S.proj.key, ...ownerHuman }), "owner accepts delivery");

      // --- F2 (direct PATCH path): achieved KR definition is frozen ---
      const krAch = mkOwner("F2 已达成锁定 KR");
      const dAch = submitOwner(krAch.krId, "https://example.com/f2-achieved");
      acceptOwner(krAch.krId, dAch.delivery.deliveryId);
      let cur = expectOk(engine.getKeyResult(krAch.krId), "achieved KR");
      eq(cur.lifecycle, "achieved");
      eq(cur.version, 1);
      const originalTitle = cur.title;
      let res = await S_http("PATCH", `${base}/key-results/${krAch.krId}`, { baseVersion: 1, title: "被原地篡改的标题" }, OWNER_PEER);
      eq(res.statusCode, 409, `PATCH achieved is 409: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.error?.code, "KR_ACHIEVED_REOPEN_REQUIRED", "PATCH achieved error code");
      cur = expectOk(engine.getKeyResult(krAch.krId), "achieved KR after denied PATCH");
      eq(cur.version, 1, "denied PATCH on achieved KR leaves version unchanged");
      eq(cur.title, originalTitle, "denied PATCH on achieved KR leaves title unchanged");
      eq(cur.lifecycle, "achieved");
      let e = engine.updateKeyResultDefinition({ krId: krAch.krId, projectKey: S.proj.key, baseVersion: 1, edits: { acceptance: "被改掉的新验收标准" }, ...ownerHuman });
      expectErr(e, "KR_ACHIEVED_REOPEN_REQUIRED", "engine update on achieved KR denied");
      eq(expectOk(engine.getKeyResult(krAch.krId), "achieved KR after denied engine update").version, 1, "denied engine edit leaves version unchanged");
      eq(expectOk(engine.listKeyResultDeliveries(krAch.krId), "achieved KR deliveries after denied edits").length, 1, "denied edits do not touch accepted deliveries");

      // AI propose revise on achieved KR → rejected at creation (no pending proposal created)
      let tp = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: krAch.krId, baseVersion: 1, streamId: S.streamA.streamId, title: "对已达成 KR 的修订提案" }));
      eq(tp.ok, false, "revise proposal against achieved KR rejected");
      eq(tp.error, "KR_ACHIEVED_REOPEN_REQUIRED", "revise propose error code");
      eq(expectOk(engine.listKeyResultProposals(S.proj.key, "proposed"), "proposed after achieved reject").some((p) => p.krId === krAch.krId), false, "no pending proposal created for achieved KR");
      // HTTP propose route returns 409 (mapped conflict)
      res = await S_http("POST", `${base}/key-result-proposals`, {
        krId: krAch.krId, baseVersion: 1, title: "HTTP 对已达成 KR 的修订", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"], rationale: "x",
      }, OWNER_PEER);
      eq(res.statusCode, 409, `HTTP propose revise on achieved is 409: ${JSON.stringify(res.json).slice(0, 180)}`);
      eq(res.json.error?.code, "KR_ACHIEVED_REOPEN_REQUIRED");

      // --- F2 (approve path): a revise proposal created while active must be refused after achieved ---
      const krToAchieve = mkOwner("F2 先提案后达成 KR");
      const preProposal = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: krToAchieve.krId, baseVersion: 1, streamId: S.streamA.streamId, title: "达成前提交的修订提案", acceptance: "提案新验收" }));
      eq(preProposal.ok, true, `pre-achieved revise proposal: ${preProposal.error ?? ""}`);
      const preProposalId = preProposal.proposal.proposalId;
      const dAch2 = submitOwner(krToAchieve.krId, "https://example.com/f2-achieve-after-proposal");
      acceptOwner(krToAchieve.krId, dAch2.delivery.deliveryId);
      eq(expectOk(engine.getKeyResult(krToAchieve.krId), "KR achieved after pending proposal").lifecycle, "achieved");
      res = await S_http("POST", `${base}/key-result-proposals/${preProposalId}/approve`, { note: "尝试改已达成定义" }, OWNER_PEER);
      eq(res.statusCode, 409, `approve revise on achieved KR is 409: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.error?.code, "KR_ACHIEVED_REOPEN_REQUIRED", "approve revise on achieved error code");
      cur = expectOk(engine.getKeyResult(krToAchieve.krId), "KR after refused approve");
      eq(cur.version, 1, "refused revise approval leaves version unchanged");
      eq(cur.title, "F2 先提案后达成 KR", "refused revise approval leaves definition unchanged");
      eq(cur.lifecycle, "achieved");
      eq(expectOk(engine.getKeyResultProposal(preProposalId), "stale revise after refused approve").status, "proposed", "refused approve leaves proposal pending for after reopen");

      // --- F2 reopen path: reopen → approve succeeds; reopen → PATCH succeeds ---
      let reopened = expectOk(engine.reopenKeyResult({ krId: krToAchieve.krId, projectKey: S.proj.key, ...ownerHuman }), "reopen achieved KR");
      eq(reopened.lifecycle, "active", "reopen returns KR to active");
      eq(reopened.achievedBy, null, "reopen clears achievedBy");
      eq(reopened.achievedAt, null, "reopen clears achievedAt");
      eq(expectOk(engine.getKeyResultDelivery(dAch2.delivery.deliveryId), "reopened delivery").lifecycle, "superseded", "reopen supersedes previously accepted delivery");
      res = await S_http("POST", `${base}/key-result-proposals/${preProposalId}/approve`, { note: "reopen 后修订通过" }, OWNER_PEER);
      eq(res.statusCode, 200, `reopen then approve revise: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.keyResult.version, 2, "revise approval after reopen bumps version 1->2");
      eq(res.json.data.keyResult.title, "达成前提交的修订提案");
      eq(res.json.data.keyResult.acceptance, "提案新验收");
      eq(res.json.data.keyResult.lifecycle, "active", "revise approval after reopen keeps active");
      reopened = expectOk(engine.reopenKeyResult({ krId: krAch.krId, projectKey: S.proj.key, ...ownerHuman }), "reopen F2 locked KR");
      eq(reopened.lifecycle, "active");
      res = await S_http("PATCH", `${base}/key-results/${krAch.krId}`, { baseVersion: 1, title: "reopen 后的直接编辑" }, OWNER_PEER);
      eq(res.statusCode, 200, `PATCH after reopen: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.version, 2, "edit after reopen bumps version");
      eq(res.json.data.title, "reopen 后的直接编辑");
      eq(res.json.data.lifecycle, "active");

      // --- F3: direct Owner edit supersedes pending same-KR proposals atomically ---
      const krEdit = mkOwner("F3 直接编辑 KR");
      const pEditRaw = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: krEdit.krId, baseVersion: 1, streamId: S.streamA.streamId, title: "F3 待审修订" }));
      eq(pEditRaw.ok, true, `F3 pending revise created: ${pEditRaw.error ?? ""}`);
      const pEditId = pEditRaw.proposal.proposalId;
      eq(expectOk(engine.getKeyResult(krEdit.krId), "F3 KR before edit").openProposalCount, 1, "pending proposal counted before direct edit");
      res = await S_http("PATCH", `${base}/key-results/${krEdit.krId}`, { baseVersion: 1, title: "F3 Owner 直接编辑" }, OWNER_PEER);
      eq(res.statusCode, 200, `F3 direct edit: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.data.version, 2);
      const afterEditProp = expectOk(engine.getKeyResultProposal(pEditId), "F3 proposal after direct edit");
      eq(afterEditProp.status, "superseded", "direct edit supersedes pending proposal");
      eq(afterEditProp.title, "F3 待审修订", "superseded proposal keeps its original content");
      eq(afterEditProp.baseVersion, 1, "superseded proposal keeps its original baseVersion");
      eq(expectOk(engine.getKeyResult(krEdit.krId), "F3 KR after edit").openProposalCount, 0, "openProposalCount is clean after supersede");
      const detailF3 = expectOk(engine.getProjectDetail(S.proj.key), "F3 detail");
      eq(detailF3.krProposals.find((p) => p.proposalId === pEditId)?.status, "superseded", "detail krProposals shows superseded immediately");
      eq(expectOk(engine.listKeyResultProposals(S.proj.key, "proposed"), "F3 proposed list").some((p) => p.proposalId === pEditId), false, "superseded proposal not in pending list");
      ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_proposal_superseded' AND subject_id = ?", pEditId).length >= 1, "F3 direct edit emitted superseded event");
      res = await S_http("POST", `${base}/key-result-proposals/${pEditId}/approve`, { note: "尝试批准已 superseded" }, OWNER_PEER);
      eq(res.statusCode, 409, "approving superseded proposal is 409");
      eq(res.json.error?.code, "PROPOSAL_NOT_PENDING");
      eq(expectOk(engine.getKeyResult(krEdit.krId), "F3 KR after failed approve").version, 2, "failed approve does not bump version");

      // --- F3: direct Owner adopt supersedes pending same-KR proposals, never its own adopt proposal ---
      const krLegacy = mkOwner("F3 待补审旧 KR");
      {
        const wdb = new DatabaseSync(join(S.dir, "control.sqlite"));
        try {
          wdb.prepare("UPDATE sf_project_key_results SET lifecycle = 'legacy_unreviewed', approved_by = NULL, approved_at = NULL WHERE kr_id = ?").run(krLegacy.krId);
        } finally {
          wdb.close();
        }
      }
      eq(expectOk(engine.getKeyResult(krLegacy.krId), "F3 legacy fixture").lifecycle, "legacy_unreviewed");
      const pAdoptRaw = await S.tool("superfish_propose_key_result", validProposalArgs({ krId: krLegacy.krId, baseVersion: 1, streamId: S.streamA.streamId, title: "F3 旧 KR 补审提案" }));
      eq(pAdoptRaw.ok, true, `F3 adopt proposal created: ${pAdoptRaw.error ?? ""}`);
      eq(pAdoptRaw.proposal.kind, "adopt_legacy");
      const pAdoptId = pAdoptRaw.proposal.proposalId;
      const adopted = expectOk(engine.adoptLegacyKeyResult({
        krId: krLegacy.krId, projectKey: S.proj.key,
        deliverable: "补审交付物", visibleOutcome: "补审可见成果", acceptance: "补审验收标准",
        requiredKinds: ["link"], note: "F3 直接补审", ...ownerHuman,
      }), "F3 owner adopts legacy");
      eq(adopted.keyResult.lifecycle, "active");
      eq(adopted.keyResult.version, 2);
      eq(adopted.proposal.kind, "adopt_legacy");
      eq(adopted.proposal.status, "approved", "adopt proposal itself stays approved");
      eq(expectOk(engine.getKeyResultProposal(pAdoptId), "F3 old adopt proposal").status, "superseded", "direct adopt supersedes pending old proposal");
      eq(expectOk(engine.getKeyResult(krLegacy.krId), "F3 adopted KR").openProposalCount, 0, "adopted KR has no stale pending proposals");
      eq(expectOk(engine.getKeyResult(krLegacy.krId), "F3 adopted KR source proposal").sourceProposalId, adopted.proposal.proposalId, "adopt proposal itself is not superseded");
      ok(queryControl("SELECT 1 FROM sf_events WHERE type = 'project.kr_proposal_superseded' AND subject_id = ?", pAdoptId).length >= 1, "F3 adopt emitted superseded event for stale peer");
      res = await S_http("POST", `${base}/key-result-proposals/${pAdoptId}/approve`, { note: "尝试批准已被取代的补审提案" }, OWNER_PEER);
      eq(res.statusCode, 409, "approving superseded adopt proposal is 409");
      eq(res.json.error?.code, "PROPOSAL_NOT_PENDING");
      eq(expectOk(engine.getKeyResult(krLegacy.krId), "F3 adopted KR after failed approve").version, 2);
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T8 (owner feedback). Path evidence defaults to each project session's own workspace;
    // explicit artifacts roots stay an optional extra; root rows are materialized for FK safety.
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T8. Path evidence defaults to project session workspaces (materialized rootId, relative/absolute/tool submit, accept+reverify, close/unclaim, safety negatives)", async () => {
      const { engine } = S;
      const ownerHuman = { actorId: "owner", actorKind: "human", humanApprovalVerified: true };
      const wsBase = mkdtempSync(join(tmpdir(), "sf-v31-kr-ws-"));
      tempDirs.push(wsBase);
      const wsA = join(wsBase, "session-a");
      const wsOtherDir = join(wsBase, "not-a-session-workspace");
      const outsideDir = join(wsBase, "outside");
      const evilDir = join(wsBase, "session-a-evil");
      const wsTool = join(wsBase, "tool-session");
      for (const d of [join(wsA, "results"), join(wsA, "folder"), wsOtherDir, outsideDir, evilDir, wsTool]) mkdirSync(d, { recursive: true });
      writeFileSync(join(wsA, "results", "report.md"), "session workspace report v1\n");
      writeFileSync(join(wsA, "abs-report.md"), "absolute path report v1\n");
      writeFileSync(join(wsA, "tamper.txt"), "tamper v1\n");
      writeFileSync(join(wsA, "close-me.txt"), "close-me v1\n");
      writeFileSync(join(wsA, "unclaim-me.txt"), "unclaim-me v1\n");
      writeFileSync(join(wsA, "empty.txt"), "");
      writeFileSync(join(wsA, "big.bin"), Buffer.alloc(300, 0x41));
      writeFileSync(join(outsideDir, "secret.txt"), "outside secret\n");
      writeFileSync(join(evilDir, "evil.txt"), "prefix-similar sibling\n");
      writeFileSync(join(wsOtherDir, "ws-only.txt"), "workspace-purpose root content\n");
      writeFileSync(join(wsTool, "tool-report.md"), "tool session workspace report\n");
      let junctionMade = false;
      try {
        symlinkSync(outsideDir, join(wsA, "escape-link"), "junction");
        junctionMade = true;
      } catch (e) {
        console.log(`  [warn] T8 junction creation unavailable; junction-escape sub-assertion skipped (${e.code ?? e.message})`);
      }

      // Fresh project: no explicit artifacts root, no folder binding at all.
      const p2 = expectOk(engine.createProject({ name: "v3.1 KR 会话工作区默认成果根", type: "code" }, "owner"), "create workspace-root project");
      const mkPathKr = (title) => expectOk(engine.createKeyResult({ projectKey: p2.key, ...krDef({ title, requiredKinds: ["path"] }), ...ownerHuman }), `create KR ${title}`);
      const submitPath = (krId, target) => engine.submitKeyResultDelivery({ projectKey: p2.key, krId, kind: "path", target, ...ownerHuman });

      const krMissing = mkPathKr("无会话无成果区 KR");
      let r = submitPath(krMissing.krId, "report.md");
      expectErr(r, "ARTIFACT_AREA_NOT_BOUND", "path submit with no session cwd and no artifacts root");
      ok(String(r.message ?? "").includes("项目尚无可用会话工作区且未配置成果区目录"), `ARTIFACT_AREA_NOT_BOUND explains the new default: ${r.message}`);
      eq(expectOk(engine.listKeyResultDeliveries(krMissing.krId), "deliveries after no-root reject").length, 0, "no delivery stored without a usable root");
      eq(expectOk(engine.getProjectDetail(p2.key), "detail before any session root").artifactRoots.length, 0, "read-only detail lists no auto root before a path check");

      // A session whose cwd does not exist must neither materialize a root nor unlock evidence.
      expectOk(engine.upsertSession({ host: "dsh", sessionId: "ws-p2-dead-cwd", botId: S.bots.pm.botId, projectId: p2.projectId, cwd: join(wsBase, "does-not-exist"), title: "不存在工作区的会话", status: "active", skipAutoMatch: true }), "upsert session with missing cwd");
      r = submitPath(krMissing.krId, "report.md");
      expectErr(r, "ARTIFACT_AREA_NOT_BOUND", "missing cwd session contributes no root");
      eq(queryControl("SELECT count(*) AS n FROM sf_project_roots WHERE project_id = ?", p2.projectId)[0].n, 0, "no sf_project_roots row is materialized for a non-existent cwd");

      // A workspace-purpose root that is not any session cwd never becomes a path-evidence root.
      const wsBound = engine.addProjectRoot({ projectKey: p2.key, path: wsOtherDir, purpose: "workspace", actorKind: "human", actorId: "owner" });
      ok(wsBound.ok === true, `workspace-purpose root bind: ${wsBound.code ?? ""} ${wsBound.message ?? ""}`);
      const wsBoundRootId = wsBound.data.rootId;
      r = submitPath(krMissing.krId, join(wsOtherDir, "ws-only.txt"));
      expectErr(r, "ARTIFACT_AREA_NOT_BOUND", "workspace-purpose root alone (no session cwd, no artifacts root) is NOT a usable evidence root");
      eq(queryControl("SELECT count(*) AS n FROM sf_project_roots WHERE project_id = ? AND purpose = 'artifacts'", p2.projectId)[0].n, 0, "binding a workspace-purpose root does not create an artifacts root");

      // Bind a real session workspace cwd to the project (no Owner artifacts binding).
      const sessA = expectOk(engine.upsertSession({ host: "dsh", sessionId: "ws-p2-session-a", botId: S.bots.ownerBot.botId, projectId: p2.projectId, cwd: wsA, title: "成果工作区会话 A", status: "active", skipAutoMatch: true }), "upsert real session workspace");
      eq(expectOk(engine.getProjectDetail(p2.key), "detail after session bind, before submit").artifactRoots.length, 0, "binding a session does not write an auto root before evidence verification");
      r = submitPath(krMissing.krId, join(wsOtherDir, "ws-only.txt"));
      expectErr(r, "OUTSIDE_ARTIFACT_AREA", "workspace-purpose root stays outside the evidence area even once a session cwd root exists");
      ok(String(r.message ?? "").includes("本项目会话工作区或已配置成果区目录"), `OUTSIDE_ARTIFACT_AREA names the allowed area: ${r.message}`);

      // Relative path from the session cwd → success; rootId points at a real sf_project_roots row.
      const krRel = mkPathKr("会话工作区相对路径 KR");
      r = engine.submitKeyResultDelivery({ projectKey: p2.key, krId: krRel.krId, kind: "path", target: "results/report.md", note: "会话工作区相对路径", ...ownerHuman });
      const relDelivery = expectOk(r, "owner submits relative path in session cwd").delivery;
      ok(relDelivery.rootId && relDelivery.rootId !== wsBoundRootId, "relative delivery points at the materialized session root, not the workspace-purpose root");
      eq(relDelivery.relPath, "results/report.md");
      eq(normPath(relDelivery.absPath), normPath(realpathSync(join(wsA, "results", "report.md"))), "absPath is the real target");
      const reportBytes = readFileSync(join(wsA, "results", "report.md"));
      eq(relDelivery.sha256, sha256(reportBytes), "session-workspace delivery stores sha256");
      eq(relDelivery.sizeBytes, reportBytes.length, "session-workspace delivery stores size");
      const rootRow = queryControl("SELECT * FROM sf_project_roots WHERE root_id = ?", relDelivery.rootId)[0];
      ok(rootRow, "sf_kr_deliveries.root_id REFERENCES a real sf_project_roots row");
      eq(rootRow.project_id, p2.projectId, "materialized root belongs to the project");
      eq(rootRow.purpose, "artifacts", "materialized session root purpose=artifacts");
      eq(rootRow.label, "会话工作区", "materialized session root label");
      eq(normPath(rootRow.path), normPath(realpathSync(wsA)), "materialized root path is the canonical session cwd");
      const wsRootId = relDelivery.rootId;
      const detAfter = expectOk(engine.getProjectDetail(p2.key), "detail after materialization");
      ok(detAfter.artifactRoots.some((x) => x.rootId === wsRootId), "detail.artifactRoots includes the materialized session root");
      ok(!detAfter.artifactRoots.some((x) => x.rootId === wsBoundRootId), "workspace-purpose root is NOT listed in artifactRoots");
      ok(detAfter.roots.some((x) => x.rootId === wsBoundRootId && x.purpose === "workspace"), "explicit workspace-purpose root keeps its purpose");

      // Absolute path inside the same session cwd → success, same materialized root.
      const krAbs = mkPathKr("会话工作区绝对路径 KR");
      const absDelivery = expectOk(submitPath(krAbs.krId, join(wsA, "abs-report.md")), "owner submits absolute path in session cwd").delivery;
      eq(absDelivery.rootId, wsRootId, "absolute path resolves to the same materialized session root");
      eq(absDelivery.relPath, "abs-report.md");
      eq(absDelivery.sha256, sha256(readFileSync(join(wsA, "abs-report.md"))));
      eq(queryControl("SELECT count(*) AS n FROM sf_project_roots WHERE project_id = ? AND path = ?", p2.projectId, rootRow.path)[0].n, 1, "session cwd is materialized once (idempotent)");

      // Safety negatives inside / around the session workspace.
      const krBad = mkPathKr("会话工作区安全负例 KR");
      const badPaths = [
        [join(outsideDir, "secret.txt"), "OUTSIDE_ARTIFACT_AREA", "absolute outside session cwd"],
        [join(evilDir, "evil.txt"), "OUTSIDE_ARTIFACT_AREA", "prefix-similar sibling outside session cwd"],
        ["escape-link/secret.txt", junctionMade ? "OUTSIDE_ARTIFACT_AREA" : null, "junction escape out of session cwd"],
        ["folder", "NOT_A_FILE", "directory inside session cwd"],
        ["missing.txt", "NOT_A_FILE", "missing file in session cwd"],
        ["empty.txt", "EMPTY_FILE", "empty file in session cwd"],
        ["big.bin", "TOO_LARGE", "oversize file in session cwd"],
        [".", "OUTSIDE_ARTIFACT_AREA", "root directory itself is not a file"],
        ["../outside/secret.txt", "INVALID_ARTIFACT_PATH", "parent traversal"],
        ["results/../empty.txt", "INVALID_ARTIFACT_PATH", "embedded traversal"],
      ];
      for (const [target, code, label] of badPaths) {
        if (code === null) { console.log("  [warn] skipping T8 junction-escape negative case (junction unavailable)"); continue; }
        expectErr(submitPath(krBad.krId, target), code, `invalid session-workspace path (${label})`);
      }
      eq(expectOk(engine.listKeyResultDeliveries(krBad.krId), "krBad deliveries after invalid").length, 0, "invalid paths are never stored as deliveries");
      eq(expectOk(engine.getKeyResult(krBad.krId), "krBad after invalid").lifecycle, "active", "failed submissions leave KR active");
      const outsideAgain = submitPath(krBad.krId, join(outsideDir, "secret.txt"));
      ok(String(outsideAgain.message ?? "").includes("本项目会话工作区或已配置成果区目录"), `OUTSIDE_ARTIFACT_AREA message names the allowed area: ${outsideAgain.message}`);
      if (junctionMade) {
        const escapeAgain = submitPath(krBad.krId, "escape-link/secret.txt");
        expectErr(escapeAgain, "OUTSIDE_ARTIFACT_AREA", "junction escape stays rejected");
        ok(String(escapeAgain.message ?? "").includes("本项目会话工作区或已配置成果区目录"), `junction escape message names the allowed area: ${escapeAgain.message}`);
      }

      // Sessions whose cwd equals an existing workspace-purpose root reuse that row (purpose untouched).
      expectOk(engine.upsertSession({ host: "dsh", sessionId: "ws-p2-session-c", botId: S.bots.workerA.botId, projectId: p2.projectId, cwd: wsOtherDir, title: "复用工作区根会话 C", status: "idle", skipAutoMatch: true }), "upsert session C on existing workspace root");
      const reuseSubmit = expectOk(submitPath(krMissing.krId, "ws-only.txt"), "session cwd matching a workspace-purpose root is allowed").delivery;
      eq(reuseSubmit.rootId, wsBoundRootId, "ensureSessionWorkspaceRoot reuses the existing rootId regardless of purpose");
      eq(queryControl("SELECT purpose FROM sf_project_roots WHERE root_id = ?", wsBoundRootId)[0].purpose, "workspace", "reused workspace root keeps purpose=workspace (no silent rewrite)");
      eq(queryControl("SELECT count(*) AS n FROM sf_project_roots WHERE project_id = ? AND path = ?", p2.projectId, wsBound.data.path)[0].n, 1, "no duplicate root row for a session cwd already bound as workspace");
      const reuseAccepted = expectOk(engine.acceptKeyResultDelivery({ krId: krMissing.krId, deliveryId: reuseSubmit.deliveryId, projectKey: p2.key, ...ownerHuman }), "owner accepts delivery through reused workspace row");
      eq(reuseAccepted.achieved, true);
      ok(!expectOk(engine.getProjectDetail(p2.key), "detail after C").artifactRoots.some((x) => x.rootId === wsBoundRootId), "reused workspace-purpose row still not an artifactRoot");

      // Submissions to be accepted after closing / unclaiming the session.
      const krTamper = mkPathKr("会话工作区篡改重验 KR");
      const tamperDelivery = expectOk(submitPath(krTamper.krId, "tamper.txt"), "submit tamper target in session cwd").delivery;
      const krClose = mkPathKr("关闭会话后验收 KR");
      const closeDelivery = expectOk(submitPath(krClose.krId, "close-me.txt"), "submit close-me target in session cwd").delivery;
      const krUnclaim = mkPathKr("移出会话后验收 KR");
      const unclaimDelivery = expectOk(submitPath(krUnclaim.krId, "unclaim-me.txt"), "submit unclaim-me target in session cwd").delivery;

      // Close the session: the materialized root row stays and acceptance still re-verifies the file.
      expectOk(engine.upsertSession({ host: "dsh", sessionId: "ws-p2-session-a", botId: S.bots.ownerBot.botId, projectId: p2.projectId, status: "closed", skipAutoMatch: true }), "close session A");
      eq(expectOk(engine.getSessionByHostId("dsh", "ws-p2-session-a"), "session A after close").status, "closed");
      const closeAccepted = expectOk(engine.acceptKeyResultDelivery({ krId: krClose.krId, deliveryId: closeDelivery.deliveryId, projectKey: p2.key, ...ownerHuman }), "owner accepts after session closed");
      eq(closeAccepted.achieved, true, "closed session's already-submitted delivery can still be accepted");
      eq(queryControl("SELECT count(*) AS n FROM sf_project_roots WHERE root_id = ?", wsRootId)[0].n, 1, "materialized root row survives closing the session");
      const reverified = expectOk(engine.reverifyKeyResultDelivery({ deliveryId: closeDelivery.deliveryId, ...ownerHuman }), "owner reverifies accepted session-workspace delivery");
      eq(reverified.changed, false, "unchanged file re-verifies clean");
      eq(reverified.code, null);
      eq(reverified.delivery.validationStatus, "valid");

      // Unclaim (move out of the project): root row persists; acceptance still succeeds.
      expectOk(engine.unclaimSessionFromProject(sessA.sessionUid, "owner", { actorKind: "human" }), "unclaim session A from project");
      eq(expectOk(engine.getSessionByUid(sessA.sessionUid), "session A after unclaim").projectId, null, "session A no longer bound to the project");
      const unclaimAccepted = expectOk(engine.acceptKeyResultDelivery({ krId: krUnclaim.krId, deliveryId: unclaimDelivery.deliveryId, projectKey: p2.key, ...ownerHuman }), "owner accepts after session unclaimed");
      eq(unclaimAccepted.achieved, true, "unclaimed session's already-submitted delivery can still be accepted");
      ok(expectOk(engine.getProjectDetail(p2.key), "detail after unclaim").artifactRoots.some((x) => x.rootId === wsRootId), "materialized root still listed after session unclaimed");

      // Tampered file after submission: accept still rejects; reverify flags the change.
      writeFileSync(join(wsA, "tamper.txt"), "tamper v2 CHANGED content\n");
      r = engine.acceptKeyResultDelivery({ krId: krTamper.krId, deliveryId: tamperDelivery.deliveryId, projectKey: p2.key, ...ownerHuman });
      expectErr(r, "KR_EVIDENCE_CHANGED", "tampered file in session cwd rejected at acceptance");
      eq(expectOk(engine.getKeyResult(krTamper.krId), "tampered KR lifecycle").lifecycle, "pending_acceptance", "tamper rejection never achieves the KR");
      const tamperRe = expectOk(engine.reverifyKeyResultDelivery({ deliveryId: tamperDelivery.deliveryId, ...ownerHuman }), "owner reverify tampered session-workspace delivery");
      eq(tamperRe.changed, true, "tamper detected by reverify (sha/size)");
      eq(tamperRe.code, "KR_EVIDENCE_CHANGED");
      eq(expectOk(engine.getKeyResultDelivery(tamperDelivery.deliveryId), "tampered delivery view").validationStatus, "invalid");

      // AI/tool path: PM submits a relative path from its own project's session workspace via the tool.
      expectOk(engine.upsertSession({ host: "dsh", sessionId: "ws-proj-tool-session", botId: S.bots.pm.botId, projectId: S.proj.projectId, cwd: wsTool, title: "PM 工具提交工作区会话", status: "active", skipAutoMatch: true }), "upsert PM tool session workspace");
      const krTool = expectOk(engine.createKeyResult({ projectKey: S.proj.key, ...krDef({ title: "工具提交-会话工作区路径 KR", requiredKinds: ["path"] }), ...ownerHuman }), "create tool path KR");
      const toolSub = await S.tool("superfish_submit_kr_delivery", { projectKey: S.proj.key, krId: krTool.krId, kind: "path", target: "tool-report.md", note: "PM 从会话工作区提交", callerBotId: S.bots.pm.botId });
      ok(toolSub.ok === true, `tool PM submits path from session workspace: ${toolSub.error ?? ""} ${toolSub.message ?? ""}`);
      eq(toolSub.delivery.kind, "path");
      eq(toolSub.delivery.relPath, "tool-report.md");
      eq(toolSub.delivery.submittedByKind, "bot");
      eq(toolSub.delivery.submittedById, S.bots.pm.botId);
      ok(toolSub.delivery.rootId && toolSub.delivery.rootId !== S.rootId, "tool delivery root is the materialized session workspace, not the explicit artifacts root");
      const toolRootRow = queryControl("SELECT * FROM sf_project_roots WHERE root_id = ?", toolSub.delivery.rootId)[0];
      ok(toolRootRow, "tool delivery root row exists in sf_project_roots");
      eq(toolRootRow.purpose, "artifacts");
      eq(normPath(toolRootRow.path), normPath(realpathSync(wsTool)));
      eq(toolSub.delivery.sha256, sha256(readFileSync(join(wsTool, "tool-report.md"))));
      const toolAccepted = expectOk(engine.acceptKeyResultDelivery({ krId: krTool.krId, deliveryId: toolSub.delivery.deliveryId, projectKey: S.proj.key, ...ownerHuman }), "owner accepts tool-submitted session-workspace evidence");
      eq(toolAccepted.achieved, true);
      eq(toolAccepted.keyResult.lifecycle, "achieved");

      // Host-archived (DSH sidebar history) sessions bound to the project stay evidence sources.
      const wsArch = join(wsBase, "archived-session");
      mkdirSync(wsArch, { recursive: true });
      writeFileSync(join(wsArch, "archived-report.md"), "archived session workspace report\n");
      expectOk(engine.upsertSession({ host: "dsh", sessionId: "ws-proj-archived-session", botId: S.bots.leaderA.botId, projectId: S.proj.projectId, cwd: wsArch, title: "已归档历史会话", status: "idle", skipAutoMatch: true }), "upsert archived-history session");
      expectOk(engine.markSessionHostFlags("ws-proj-archived-session", { archived: true }), "mark session host-archived");
      ok(!expectOk(engine.listSessions({ projectId: S.proj.projectId }), "visible project sessions after archive").some((s) => s.sessionId === "ws-proj-archived-session"), "host-archived session is hidden from listSessions default visibility");
      const krArch = expectOk(engine.createKeyResult({ projectKey: S.proj.key, ...krDef({ title: "归档会话工作区证据 KR", requiredKinds: ["path"] }), ...ownerHuman }), "create archived-history path KR");
      const archSub = await S.tool("superfish_submit_kr_delivery", { projectKey: S.proj.key, krId: krArch.krId, kind: "path", target: "archived-report.md", callerBotId: S.bots.pm.botId });
      ok(archSub.ok === true, `tool submits from archived session workspace: ${archSub.error ?? ""} ${archSub.message ?? ""}`);
      const archRow = queryControl("SELECT * FROM sf_project_roots WHERE root_id = ?", archSub.delivery.rootId)[0];
      ok(archRow && normPath(archRow.path) === normPath(realpathSync(wsArch)), "archived session workspace materialized as its own root row");

      // Only used session workspaces materialize artifacts roots; explicit workspace bindings stay untouched.
      eq(queryControl("SELECT count(*) AS n FROM sf_project_roots WHERE project_id = ?", p2.projectId)[0].n, 2, "p2 has exactly two roots: the materialized wsA artifacts root + the explicit workspace-purpose root");
      eq(queryControl("SELECT count(*) AS n FROM sf_project_roots WHERE project_id = ? AND purpose = 'artifacts'", p2.projectId)[0].n, 1, "only the used session workspace became an artifacts-purpose root");
      eq(queryControl("PRAGMA foreign_key_check").length, 0, "foreign_key_check clean");
    });
  } finally {
    try { controlDb?.close(); } catch { /* ignore */ }
    try { handle.dispose(); } catch { /* ignore */ }
    for (const d of tempDirs) safeRm(d);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const totalMs = results.reduce((a, r) => a + r.ms, 0);
  console.log(`\n[verify-v31-kr-governance] node=${process.version} tests=${passed}/${results.length} assertions=${assertionCount} time=${totalMs}ms`);
  if (failed > 0) {
    console.error(`FAIL ${failed}/${results.length}:`);
    for (const r of results.filter((x) => !x.ok)) console.error(`  - ${r.name}: ${r.err?.message ?? r.err}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS ${passed}/${results.length}`);
  }
}

await main();
