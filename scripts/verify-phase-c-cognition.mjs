#!/usr/bin/env node
/**
 * SuperFish v2.5.0 Phase C Cognitive Graph, Memory Consolidation, Function Editing & Phase B P0
 * End-to-End Anti-False-Green Verification Suite (`scripts/verify-phase-c-cognition.mjs`).
 *
 * Imports ONLY compiled `../lib/index.js` (identical to real DSH runtime) and runs in isolated
 * `os.tmpdir()` sandboxes with full `finally` cleanup (ZERO mutation of prod data or frozen repo):
 *
 *  T1. FK-Safe table-rebuild migrations (control/0006 + memory/0005) & real prod DB copy rehearsal:
 *      - Child rows in `sf_analysis_batch_items` & `sf_corpus_triage` survive `sf_analysis_batches` rebuild.
 *      - Existing `mem_links` survive rebuild; legacy `episode` rows flip 100% to `decay_class='fast'`.
 *      - Isolated copy of real prod `control.sqlite` + `memory.sqlite` migrates losslessly to v6 / v5,
 *        `schema_edition='v2.5-unified'`, `foreign_key_check=0`, `integrity_check=ok`, prod untouched.
 *  T2. Phase C1 `superfish_remember` positive/negative closed loop + 22 tools real DSH validation:
 *      - Bound BOT default write (`kind='lesson'`, `scopeKind='bot'`), dedup, forbidden `episode` / `session`,
 *        unbound session `MEMORY_SCOPE_UNRESOLVED`, tombstoned `MEMORY_TOMBSTONED`, atomic same-scope
 *        `supersedesEntryId` + cross-scope rejection, 22 tools real `assertToolDefinition` /
 *        `assertSupportedJsonSchema` (including `superfish_record_function_outcome`), and
 *        `createToolsEngineProxy` blocking function write/publish/merge.
 *  T3. Phase C2 `vault_tag` extraction (frontmatter + inline), noise immunity (code fence / heading / URL / hex),
 *      `backfillVaultTags` idempotency, and rollback cleanup/restore.
 *  T4. Phase C2 `mem_links` 4-type algorithmic batch graph (`supersedes`, `provenance`, `semantic`, `same_scope`),
 *      duplicate dedup, and self-loop rejection.
 *  T5. Phase C2 Dual-Brain Graph (`GET /graph/dual-brain`): independent `humanDepth` vs `aiDepth` monotonicity,
 *      AI right-brain `sf_functions` hop=0 anchors, dashed weak structural edges vs solid memory fact edges.
 *  T6. Phase C3 `AnalysisRunner`: existing memories & category vocabulary injected into `vault_analysis` prompt,
 *      plus 4th group `memory_consolidate` producing `mem_admissions` + `proposed` function draft (never auto-published).
 *  T7. Phase C3 `AiTaskWorker` `function_draft` strategy: produces `revision=2`, `status='proposed'`,
 *      non-empty `prediction_json`, `mem_entry_id` backfilled, while `current_revision_id` stays on v1.
 *  T8. Phase C3/C4 Function HTTP full lifecycle: `PATCH /functions/revisions/:revId`, owner-gated `publish`
 *      updating `ctx.skills`, 409 `PUBLISHED_REVISION_IMMUTABLE` guard, and `POST /functions/merge` deep-copying
 *      `steps` + `cases` while preserving deprecated sources intact.
 *  T9. Phase B P0 regression lock: fail-closed `peer===undefined && allowUnauthenticatedLocalOwner===false`
 *      on `/rooms/:id/messages` & `POST /projects/:key/goal`, m4 BOT-scope adoption (`scope_kind='bot'`),
 *      `executors-policy` `..` traversal rejection, and `syncExistingHostSessions` skipping side/subagent sessions.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { dshHomeDir, PLUGIN_DIR, resolveDshSourceRoot } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  buildAllSuperfishToolDefinitions,
  contentHash,
  createPanelRequestHandler,
  createToolsEngineProxy,
  defaultDecayClassForMemoryKind,
  ensureMigrations,
  evaluateSixLayerPolicy,
  openSqlite,
  parseVaultMarkdown,
  resolveMemoryScope,
  SqliteStorage,
  SuperfishEngine,
  syncExistingHostSessions,
  verifyEventChain,
} = hostBundle;

// Load REAL DSH 0.3.0-alpha.1 `assertToolDefinition` & `assertSupportedJsonSchema`
const dshSource = resolveDshSourceRoot();
let realAssertToolDefinition = null;
let realAssertSupportedJsonSchema = null;
if (dshSource) {
  const entriesPath = join(dshSource.root, "packages", "core", "tools", "lib", "types", "entries.js");
  const schemaPath = join(dshSource.root, "packages", "core", "tools", "lib", "types", "json-schema.js");
  if (existsSync(entriesPath) && existsSync(schemaPath)) {
    const entriesMod = await import(pathToFileURL(entriesPath).href);
    const schemaMod = await import(pathToFileURL(schemaPath).href);
    if (typeof entriesMod.assertToolDefinition === "function") {
      realAssertToolDefinition = entriesMod.assertToolDefinition;
    }
    if (typeof schemaMod.assertSupportedJsonSchema === "function") {
      realAssertSupportedJsonSchema = schemaMod.assertSupportedJsonSchema;
    }
  }
}

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({
      name,
      status: "FAIL",
      ms: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    });
    console.error(`  ✗ ${name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-phase-c-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // Ignore transient Windows handle release
  }
}

function snapFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, size: -1, mtimeMs: -1 };
  const s = statSync(filePath);
  return { exists: true, size: s.size, mtimeMs: s.mtimeMs };
}

function resolveProdDataDir() {
  const siblingProd = join(dirname(PLUGIN_DIR), "DSH-Home", ".dsh-data", "superfish");
  if (existsSync(siblingProd)) return siblingProd;
  return join(dirname(dshHomeDir()), ".dsh-data", "superfish");
}

function validateToolWithRealHost(def) {
  assert.ok(realAssertToolDefinition, "Real DSH 0.3.0 assertToolDefinition must be available");
  assert.ok(realAssertSupportedJsonSchema, "Real DSH 0.3.0 assertSupportedJsonSchema must be available");
  realAssertToolDefinition(def);
  assert.equal(def.parameters?.type, "object", `tool ${def.name} parameters must have type: object`);
  realAssertSupportedJsonSchema(def.parameters);
  assert.equal(typeof def.execute, "function", `tool ${def.name} must expose execute()`);
}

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
  return { statusCode, json: JSON.parse(raw) };
}

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
const GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } };

function createMockHost(opts = {}) {
  const registeredTools = new Map();
  let registeredSkillsProvider = null;
  let withoutInitiatorCalls = 0;
  const capturedLlmCalls = [];

  const tools = {
    register(def) {
      if (opts.validateToolsWithRealHost !== false && realAssertToolDefinition) {
        validateToolWithRealHost(def);
      }
      registeredTools.set(def.name, def);
      return () => {
        registeredTools.delete(def.name);
      };
    },
    get(name) {
      return registeredTools.get(name);
    },
    getAll() {
      return [...registeredTools.values()];
    },
  };

  const skills = {
    registerProvider(createProvider) {
      const controller = new AbortController();
      const provider = typeof createProvider === "function"
        ? createProvider({ signal: controller.signal, invalidate() {} })
        : createProvider;
      registeredSkillsProvider = provider;
      return () => {
        controller.abort();
        if (registeredSkillsProvider === provider) registeredSkillsProvider = null;
      };
    },
  };

  const agents = {
    get() {
      return undefined;
    },
    list() {
      return [];
    },
    withoutInitiator(fn) {
      withoutInitiatorCalls += 1;
      return fn();
    },
  };

  const agentDefaultModel = {
    currentSelection() {
      return { provider: "mock-provider", model: "mock-v25-model" };
    },
  };

  const llm = {
    async *stream(req) {
      const promptText = String(req?.messages?.[0]?.content?.[0]?.text ?? "");
      capturedLlmCalls.push({
        provider: req.provider,
        model: req.model,
        system: String(req.system ?? ""),
        prompt: promptText,
      });
      if (typeof opts.onLlmStream === "function") {
        const text = await opts.onLlmStream(req, promptText);
        yield { type: "text-delta", delta: typeof text === "string" ? text : JSON.stringify(text) };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      yield { type: "text-delta", delta: "{}" };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };

  const serviceMap = {
    tools,
    skills,
    agents,
    agentDefaultModel,
    llm,
    ...(opts.extraServices ?? {}),
  };

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      return serviceMap[name] ?? undefined;
    },
    inject(names, cb) {
      const hasAll = names.every((n) => serviceMap[n] !== undefined);
      if (!hasAll) return () => {};
      const cleanups = [];
      const subCtx = {
        ...ctx,
        effect(factory) {
          const fn = factory();
          if (typeof fn === "function") cleanups.push(fn);
        },
      };
      const maybeDispose = cb(subCtx);
      return () => {
        if (typeof maybeDispose === "function") maybeDispose();
        for (const fn of cleanups.splice(0)) fn();
      };
    },
    on() {
      return () => {};
    },
    effect() {},
  };

  return {
    ctx,
    registeredTools,
    capturedLlmCalls,
    get registeredSkillsProvider() {
      return registeredSkillsProvider;
    },
    get withoutInitiatorCalls() {
      return withoutInitiatorCalls;
    },
  };
}

console.log(
  `[verify-phase-c-cognition] node=${process.version} realHostValidator=${Boolean(realAssertToolDefinition)}`,
);

// ── T1: FK-Safe table rebuild migrations (control/0006 + memory/0005) & real prod copy rehearsal ──
await test("T1. FK-Safe table-rebuild migrations (control/0006 & memory/0005) + real prod copy rehearsal", async () => {
  // 1a. Synthetic pre-v6 control + pre-v5 memory DB with child rows & existing links + episode rows
  const dir = makeTempDir("t1-fk-rebuild");
  try {
    const now = "2026-12-14T00:00:00.000Z";
    // Initialize fresh DB then simulate pre-0006 / pre-0005 state by running SQLite up to v5 / v4?
    // Even cleaner: open fresh DB to get full schema, then verify rebuild preservation directly on a pre-v6 / pre-v5 DB
    // created by rolling back ONLY the 0006 / 0005 migration markers & re-applying migrations!
    const initSt = SqliteStorage.open({ dataDir: dir });
    initSt.close();

    // Downgrade control.sqlite to v5 schema (without memory_consolidate in CHECK) WITH populated parent & child rows!
    const ctrl = openSqlite(join(dir, "control.sqlite"));
    try {
      ctrl.exec("PRAGMA foreign_keys = OFF;");
      // Roll the additive schema all the way back to v5 so 0006..0014 are really replayed:
      // v3.1 KR governance (0013) added columns/indexes/tables, v3.1 patrol follow-ups (0014) added tables.
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_project_kr_lifecycle;");
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_project_kr_source_proposal;");
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_project_roots_purpose;");
      ctrl.exec("DROP TABLE IF EXISTS sf_kr_deliveries;");
      ctrl.exec("DROP TABLE IF EXISTS sf_kr_proposals;");
      for (const col of [
        "lifecycle", "version", "deliverable", "visible_outcome", "deliverable_spec_json",
        "approved_by", "approved_at", "achieved_by", "achieved_at", "due_at",
        "source_proposal_id", "retired_by", "retired_at",
      ]) {
        ctrl.exec(`ALTER TABLE sf_project_key_results DROP COLUMN ${col};`);
      }
      ctrl.exec("ALTER TABLE sf_project_roots DROP COLUMN purpose;");
      ctrl.exec("DROP TABLE IF EXISTS sf_patrol_followup_urges;");
      ctrl.exec("DROP TABLE IF EXISTS sf_patrol_followups;");
      // v3.2 remote station (0015): strip new tables + the sf_bots.runtime_node_id column/index
      // (with its partial index dropped first) so replaying 0015 does not hit duplicate objects.
      ctrl.exec("DROP TABLE IF EXISTS sf_station_tasks;");
      ctrl.exec("DROP TABLE IF EXISTS sf_runtime_nodes;");
      // Wave2 ADR-2 (control/0020): strip additive delegation tables before replaying migrations.
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_wakeups;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_transitions;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_state;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_budgets;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegations;");
      // v3.3 membership runtime scope (0016): strip membership runtime column/index before replay.
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_project_memberships_runtime_node;");
      try { ctrl.exec("ALTER TABLE sf_project_memberships DROP COLUMN runtime_node_id;"); } catch { /* older fixture without membership table */ }
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_bots_runtime_node;");
      ctrl.exec("ALTER TABLE sf_bots DROP COLUMN runtime_node_id;");
      // v3.7 tool carrier (0021/0022): strip bot kind + triggers + carrier ledgers before replay.
      ctrl.exec("DROP TRIGGER IF EXISTS trg_sf_bots_tool_carrier_not_flagship_insert;");
      ctrl.exec("DROP TRIGGER IF EXISTS trg_sf_bots_tool_carrier_not_flagship_update;");
      ctrl.exec("ALTER TABLE sf_bots DROP COLUMN kind;");
      ctrl.exec("DROP TABLE IF EXISTS sf_tool_carrier_spent;");
      ctrl.exec("DROP TABLE IF EXISTS sf_tool_carrier_audit;");
      ctrl.exec("DROP TABLE IF EXISTS sf_tool_carrier_grants;");
      // v3.9 Remote Avatar Phase1B (0024): strip additive Phase1B tables before replaying 0023/0024.
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_bridge_final_evidence;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_bridge_manifest_items;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_bridge_lane_state;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_bridge_grants;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_answer_keys;");
      // v3.8 Remote Avatar Phase1A (0023): strip additive avatar tables (their indexes/triggers follow).
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_artifacts;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_outbox;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_bridge_resumes;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_bridge_requests;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_jobs;");
      ctrl.exec("DROP TABLE IF EXISTS sf_avatar_endpoints;");
      // Drop 0046 view BEFORE dropping its base tables below: a dangling view would make the silent
      // DROP COLUMN try/catch blocks below (e.g. sf_companion_records.valid_until) fail schema re-parse.
      ctrl.exec("DROP VIEW IF EXISTS approval_history_v;");
      for (const table of ["sf_companion_capability_owner_binding","sf_companion_capability_registry","sf_companion_capability_owner_configs","sf_companion_capability_audit","sf_companion_capability_invocations","sf_companion_proposal_dismissals","sf_companion_summary_auto_policy","sf_companion_forgotten_messages","sf_companion_forget_audit","sf_companion_model_call_audit","sf_companion_capability_grants","sf_companion_capability_grant_requests","sf_companion_purge_intents","sf_companion_purge_receipts","sf_autonomy_contracts","sf_autonomy_state","sf_autonomy_candidates","sf_autonomy_proposals","sf_autonomy_audit"]) ctrl.exec(`DROP TABLE IF EXISTS ${table};`);
      for (const trigger of ["trg_sf_companion_records_not_dismissed_bi","trg_sf_companion_records_not_dismissed_bu","trg_sf_companion_records_not_forgotten_bi","trg_sf_companion_records_not_forgotten_bu","trg_sf_companion_records_validity_bi","trg_sf_companion_records_validity_bu"]) ctrl.exec(`DROP TRIGGER IF EXISTS ${trigger};`);
      try { ctrl.exec("ALTER TABLE sf_companion_records DROP COLUMN valid_until;"); } catch { /* older fixture */ }
      // Gate1 P1-1a (0025): strip additive Companion self tables + profile-id index before replay.
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_self_source_taints;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_self_suggestions;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_self_revisions;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_identity;");
      ctrl.exec("DROP INDEX IF EXISTS uq_sf_companion_profile_id;");
      // Gate1 P1-1b (0026): strip additive Companion action capability + audit tables before replay.
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_action_capability_audit;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_action_capabilities;");
      // Gate1 P1-3 (0027): strip additive Companion attempt + model-run tables before replay.
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_model_runs;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_attempts;");
      // Phase2 P2 (0028): strip additive Companion core memory tables before replay.
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_core_memory;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_core_memory_binding;");
      // Phase2 P2 (0029): strip additive Companion thread summary tables before replay.
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_summary_candidates;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_thread_summaries;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_thread_summary_binding;");
      ctrl.exec("DELETE FROM sf_migrations WHERE version >= 6;");
      // 0046..0051 additive view/triggers/indexes/tables/columns: strip so v6..v51 replay never hits
      // dangling views (ALTER TABLE reparses views) or duplicate columns/triggers on surviving tables.
      ctrl.exec("DROP VIEW IF EXISTS approval_history_v;");
      for (const trig of ["trg_sf_approvals_outbound_consume_guard", "trg_sf_approvals_consumed_immutable", "trg_sf_approvals_bound_digest_immutable"]) {
        ctrl.exec(`DROP TRIGGER IF EXISTS ${trig};`);
      }
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_approvals_outbound_bound;");
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_ai_tasks_status_lease;");
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_avatar_jobs_revocation_pending;");
      for (const t of ["sf_capability_execution_commands", "sf_capability_approval_tickets", "sf_delivery_claims", "sf_policy_revocation_commands", "sf_avatar_fence_sequence"]) {
        ctrl.exec(`DROP TABLE IF EXISTS ${t};`);
      }
      ctrl.exec("DELETE FROM sf_meta WHERE key = 'policy_epoch';");
      for (const col of ["consumed_at", "consumed_by_action", "bound_action_digest"]) {
        ctrl.exec(`ALTER TABLE sf_approvals DROP COLUMN ${col};`);
      }
      for (const col of ["attempts", "lease_expires_at"]) {
        ctrl.exec(`ALTER TABLE sf_ai_tasks DROP COLUMN ${col};`);
      }
      for (const [tbl, col] of [
        ["sf_avatar_endpoints", "fencing_epoch"],
        ["sf_avatar_jobs", "fencing_epoch"],
        ["sf_avatar_jobs", "review_state"],
        ["sf_avatar_jobs", "review_entered_at"],
        ["sf_avatar_jobs", "revocation_pending"],
        ["sf_avatar_bridge_grants", "revocation_pending"],
        ["sf_avatar_bridge_requests", "revocation_pending"],
      ]) {
        try { ctrl.exec(`ALTER TABLE ${tbl} DROP COLUMN ${col};`); } catch { /* avatar table already dropped above */ }
      }
      // v2.8: the v5 downgrade must also strip the additive `0009_v28_session_visibility`
      // columns/index, otherwise the replayed 0009 hits "duplicate column name: host_archived".
      ctrl.exec("DROP INDEX IF EXISTS idx_sf_sessions_visible;");
      ctrl.exec("ALTER TABLE sf_sessions DROP COLUMN host_blank;");
      ctrl.exec("ALTER TABLE sf_sessions DROP COLUMN host_archived;");
      // v2.9 parallel WIP: strip the additive 0010 room-attachments column so replay does not hit duplicate column
      ctrl.exec("ALTER TABLE sf_room_messages DROP COLUMN attachments_json;");
      // v2.9 loop closure: strip the additive 0011 revision boundary-snapshot columns + outcome ledger
      // table so replaying 0011 does not hit "duplicate column name".
      ctrl.exec("ALTER TABLE sf_function_revisions DROP COLUMN covers_json;");
      ctrl.exec("ALTER TABLE sf_function_revisions DROP COLUMN does_not_cover_json;");
      ctrl.exec("ALTER TABLE sf_function_revisions DROP COLUMN boundary_snapshot_at;");
      ctrl.exec("DROP TABLE IF EXISTS sf_function_outcome_samples;");
      ctrl.exec(`
        CREATE TABLE sf_analysis_batches_v5 (
          batch_id            TEXT PRIMARY KEY,
          group_kind          TEXT NOT NULL CHECK (group_kind IN ('vault_analysis', 'corpus_triage', 'corpus_distill')),
          stage               INTEGER NOT NULL DEFAULT 1 CHECK (stage IN (1, 2)),
          cursor_start        INTEGER NOT NULL DEFAULT 0,
          cursor_end          INTEGER NOT NULL DEFAULT 0,
          item_count          INTEGER NOT NULL DEFAULT 0,
          status              TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
          analyst_session_uid TEXT,
          kept_count          INTEGER NOT NULL DEFAULT 0,
          junk_count          INTEGER NOT NULL DEFAULT 0,
          proposals_created   INTEGER NOT NULL DEFAULT 0,
          summary_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
          created_at          TEXT NOT NULL,
          updated_at          TEXT NOT NULL
        );
        DROP TABLE sf_analysis_batches;
        ALTER TABLE sf_analysis_batches_v5 RENAME TO sf_analysis_batches;
      `);
      ctrl.exec("UPDATE sf_meta SET value = 'v2.4-unified' WHERE key = 'schema_edition';");
      ctrl.exec("PRAGMA foreign_keys = ON;");
      ctrl
        .prepare(
          `INSERT INTO sf_analysis_batches
           (batch_id, group_kind, stage, cursor_start, cursor_end, item_count, status, created_at, updated_at)
           VALUES ('anb_legacy_1', 'corpus_triage', 1, 0, 10, 2, 'done', ?, ?)`,
        )
        .run(now, now);
      ctrl
        .prepare(
          `INSERT INTO sf_analysis_batch_items
           (batch_id, item_key, segment_id, status, updated_at)
           VALUES ('anb_legacy_1', 'seg:101', 101, 'done', ?),
                  ('anb_legacy_1', 'seg:102', 102, 'done', ?)`,
        )
        .run(now, now);
      ctrl
        .prepare(
          `INSERT INTO sf_corpus_triage
           (segment_id, verdict, reason, batch_id, triaged_at)
           VALUES (101, 'high_value', '重要架构方法论', 'anb_legacy_1', ?),
                  (102, 'junk', '寒暄', 'anb_legacy_1', ?)`,
        )
        .run(now, now);
    } finally {
      ctrl.close();
    }

    // Downgrade memory.sqlite to v4 schema (old mem_links CHECK, no vault_tag, episode with decay_class='slow')
    const mem = openSqlite(join(dir, "memory.sqlite"));
    try {
      mem.exec("PRAGMA foreign_keys = OFF;");
      mem.exec("DELETE FROM mem_migrations WHERE version >= 5;");
      mem.exec("DROP TABLE IF EXISTS vault_tag;");
      // Drop v5 columns from mem_admissions so memory/0005 re-applies cleanly against v4 layout
      mem.exec("ALTER TABLE mem_admissions DROP COLUMN tags_json;");
      mem.exec("ALTER TABLE mem_admissions DROP COLUMN supersedes_entry_id;");
      // v2.9: drop the 0007 columns too so memory/0005..0007 re-apply cleanly against v4 layout
      mem.exec("ALTER TABLE mem_admissions DROP COLUMN admission_note;");
      // Wave2 memory/0009 added JSON write guards on ai_delegation_json; SQLite refuses to drop
      // a column still referenced by a trigger, so strip the guards before downgrading the
      // fixture (the replayed 0009 migration recreates both triggers).
      mem.exec("DROP TRIGGER IF EXISTS trg_mem_admissions_ai_delegation_json_bi;");
      mem.exec("DROP TRIGGER IF EXISTS trg_mem_admissions_ai_delegation_json_bu;");
      mem.exec("ALTER TABLE mem_admissions DROP COLUMN ai_delegation_json;");
      // Rebuild mem_links to v4 CHECK
      mem.exec(`
        CREATE TABLE mem_links_v4 (
          link_id       TEXT PRIMARY KEY,
          from_entry_id TEXT NOT NULL REFERENCES mem_entries (entry_id),
          to_entry_id   TEXT NOT NULL REFERENCES mem_entries (entry_id),
          rel           TEXT NOT NULL CHECK (rel IN ('related', 'supersedes', 'derived_from', 'contradicts', 'part_of', 'caused_by')),
          weight        REAL NOT NULL DEFAULT 1.0,
          created_by    TEXT NOT NULL DEFAULT '',
          created_at    TEXT NOT NULL,
          UNIQUE (from_entry_id, to_entry_id, rel)
        );
        DROP TABLE mem_links;
        ALTER TABLE mem_links_v4 RENAME TO mem_links;
      `);
      mem.exec("UPDATE mem_meta SET value = 'v2.4-unified' WHERE key = 'schema_edition';");
      mem.exec("PRAGMA foreign_keys = ON;");

      // Seed 2 memories (1 episode with slow decay + 1 rule) and 1 existing mem_link
      mem
        .prepare(
          `INSERT INTO mem_entries
           (entry_id, scope_kind, scope_id, kind, title, body, content_hash, decay_class, created_by_kind, created_by_id, created_at, updated_at, trace_id)
           VALUES ('mem_ep_1', 'project', 'prj_1', 'episode', '旧工作日志', '今天做了接口联调', ?, 'slow', 'human', 'owner', ?, ?, 'trc_1'),
                  ('mem_rule_1', 'project', 'prj_1', 'rule', '既有守则', '发布前必须验证迁移', ?, 'permanent', 'human', 'owner', ?, ?, 'trc_2')`,
        )
        .run(
          contentHash("旧工作日志", "今天做了接口联调"),
          now,
          now,
          contentHash("既有守则", "发布前必须验证迁移"),
          now,
          now,
        );
      mem
        .prepare(
          `INSERT INTO mem_links (link_id, from_entry_id, to_entry_id, rel, weight, created_by, created_at)
           VALUES ('mlk_keep_1', 'mem_ep_1', 'mem_rule_1', 'related', 0.9, 'owner', ?)`,
        )
        .run(now);
    } finally {
      mem.close();
    }

    // Re-open via SqliteStorage -> triggers control/0006 & memory/0005 cleanly!
    const migrated = SqliteStorage.open({ dataDir: dir });
    try {
      const h = migrated.getMigrationHealth();
      assert.equal(h.control.ok, true, `control health failed: ${JSON.stringify(h.control)}`);
      // `>= 7` (not `=== 6`): v2.6 ships control/0007_v26_perf_indexes.sql, a PURE index migration.
      // Pinning an exact version would turn this suite red on every future index-only migration.
      assert.ok(h.control.version >= 7, `control migration must reach >= v7, got ${h.control.version}`);
      assert.equal(h.memory.ok, true, `memory health failed: ${JSON.stringify(h.memory)}`);
      assert.ok(h.memory.version >= 6, `memory migration must reach >= v6, got ${h.memory.version}`);

      // Verify child rows 0 loss after sf_analysis_batches rebuild
      assert.equal(Number(migrated.controlDb.prepare("SELECT count(*) AS n FROM sf_analysis_batches").get().n), 1);
      assert.equal(Number(migrated.controlDb.prepare("SELECT count(*) AS n FROM sf_analysis_batch_items").get().n), 2);
      assert.equal(Number(migrated.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_triage").get().n), 2);
      assert.equal(migrated.controlDb.prepare("PRAGMA foreign_key_check").all().length, 0);

      // Verify memory_consolidate is now allowed by CHECK
      migrated.controlDb
        .prepare(
          `INSERT INTO sf_analysis_batches
           (batch_id, group_kind, stage, cursor_start, cursor_end, item_count, status, created_at, updated_at)
           VALUES ('anb_cons_check', 'memory_consolidate', 1, 0, 1, 1, 'queued', ?, ?)`,
        )
        .run(now, now);

      // Verify mem_links 0 loss & legacy episode flipped to decay_class='fast'
      const keptLink = migrated.memoryDb
        .prepare("SELECT link_id, rel FROM mem_links WHERE link_id = 'mlk_keep_1'")
        .get();
      assert.equal(keptLink?.rel, "related");
      const epRow = migrated.memoryDb
        .prepare("SELECT decay_class FROM mem_entries WHERE entry_id = 'mem_ep_1'")
        .get();
      assert.equal(epRow?.decay_class, "fast", "Existing episode rows MUST flip 100% to decay_class='fast'");
      assert.equal(migrated.memoryDb.prepare("PRAGMA foreign_key_check").all().length, 0);
      assert.equal(
        String(migrated.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value),
        "v3.2-unified",
      );
      assert.equal(
        String(migrated.memoryDb.prepare("SELECT value FROM mem_meta WHERE key = 'schema_edition'").get()?.value),
        "v2.5-unified",
      );
    } finally {
      migrated.close();
    }
  } finally {
    safeRm(dir);
  }

  // 1b. Isolated production DB copy migration rehearsal (zero prod mutation!)
  const prodDir = resolveProdDataDir();
  const prodControl = join(prodDir, "control.sqlite");
  const prodMemory = join(prodDir, "memory.sqlite");
  if (existsSync(prodControl) && existsSync(prodMemory)) {
    const liveHostLock = existsSync(join(prodDir, ".superfish.lock"));
    // Under a live host lock, SQLite may checkpoint WAL into the main DB files at any
    // time because the user is actively using the product; byte-identical snapshots are
    // only asserted without a live host. The isolated-copy migration always runs.
    const watchFiles = liveHostLock ? [] : [prodControl, `${prodControl}-wal`, prodMemory, `${prodMemory}-wal`];
    const beforeProd = watchFiles.map((f) => [f, snapFile(f)]);
    if (liveHostLock) console.log("    ↳ live host holds .superfish.lock: skipping byte-identical prod snapshot guard; isolated-copy rehearsal still enforced");
    const copyDir = makeTempDir("t1-prod-copy");
    let st = null;
    try {
      copyFileSync(prodControl, join(copyDir, "control.sqlite"));
      if (existsSync(`${prodControl}-wal`)) copyFileSync(`${prodControl}-wal`, join(copyDir, "control.sqlite-wal"));
      copyFileSync(prodMemory, join(copyDir, "memory.sqlite"));
      if (existsSync(`${prodMemory}-wal`)) copyFileSync(`${prodMemory}-wal`, join(copyDir, "memory.sqlite-wal"));

      st = SqliteStorage.open({ dataDir: copyDir });
      const mig = st.getMigrationHealth();
      assert.equal(mig.control.ok, true);
      assert.ok(mig.control.version >= 7, `Migrated prod copy control must reach >= v7, got ${mig.control.version}`);
      assert.equal(mig.memory.ok, true);
      assert.ok(mig.memory.version >= 6, `Migrated prod copy memory must reach >= v6, got ${mig.memory.version}`);

      assert.equal(
        String(st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value),
        "v3.2-unified",
      );
      assert.equal(
        String(st.memoryDb.prepare("SELECT value FROM mem_meta WHERE key = 'schema_edition'").get()?.value),
        "v2.5-unified",
      );
      assert.equal(st.controlDb.prepare("PRAGMA foreign_key_check").all().length, 0);
      assert.equal(st.memoryDb.prepare("PRAGMA foreign_key_check").all().length, 0);
      assert.equal(Object.values(st.controlDb.prepare("PRAGMA integrity_check").get() ?? {})[0], "ok");
      assert.equal(Object.values(st.memoryDb.prepare("PRAGMA integrity_check").get() ?? {})[0], "ok");

      const slowEpisodes = Number(
        st.memoryDb.prepare("SELECT count(*) AS n FROM mem_entries WHERE kind = 'episode' AND decay_class <> 'fast'").get().n,
      );
      assert.equal(slowEpisodes, 0, "All prod episode rows must have decay_class='fast' after memory/0005");

      const chain = verifyEventChain(st.iterateAllEvents());
      assert.equal(chain.ok, true, `Prod event chain broken: ${chain.reason}`);
      st.close();
      st = null;
    } finally {
      try {
        st?.close();
      } catch {
        /* ignore */
      }
      safeRm(copyDir);
    }
    for (const [f, before] of beforeProd) {
      assert.deepEqual(snapFile(f), before, `Prod file MUST stay untouched: ${f}`);
    }
  }
});

// ── T2: Phase C1 superfish_remember positive/negative closed loop + 25 tools real host validation ──
await test("T2. Phase C1 superfish_remember closed loop, supersedes atomicity, 25 tools real validator & Proxy blocks", async () => {
  const dir = makeTempDir("t2-remember");
  const host = createMockHost({ validateToolsWithRealHost: true });
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const proxy = createToolsEngineProxy(engine);

    // 2a. Verify all 25 tools pass real DSH assertToolDefinition & assertSupportedJsonSchema
    const all22 = buildAllSuperfishToolDefinitions({
      engine: proxy,
      questionRouter: handle.questionRouter,
      steeringDispatcher: handle.steeringDispatcher,
      channelNotifier: handle.channelNotifier,
      outbox: handle.outbox,
    });
    assert.equal(all22.length, 25, `Expected 25 native tools, got ${all22.length}`);
    assert.equal(host.registeredTools.size, 27);
    validateToolWithRealHost(host.registeredTools.get("superfish_project_resource"));
    validateToolWithRealHost(host.registeredTools.get("superfish_remote_avatar"));
    assert.ok(all22.some((d) => d.name === "superfish_record_function_outcome"), "outcome tool must be present");
    assert.equal(handle.toolRegistrationErrors.length, 0);
    for (const def of all22) {
      validateToolWithRealHost(def);
    }

    // 2b. Verify createToolsEngineProxy physically blocks privileged function write/publish/merge methods
    for (const forbidden of [
      "publishFunctionRevision",
      "mergeFunctions",
      "updateFunctionRevisionDraft",
    ]) {
      assert.throws(() => proxy[forbidden], /ENGINE_SCOPE_VIOLATION/, `Proxy MUST block ${forbidden}`);
    }

    const rememberTool = host.registeredTools.get("superfish_remember");
    assert.ok(rememberTool, "superfish_remember must be registered");

    const botA = engine.createBot({ name: "记忆写入BOT-A" }, "owner").data;
    const botB = engine.createBot({ name: "记忆写入BOT-B" }, "owner").data;
    const proj = engine.createProject({ name: "认知项目C1", type: "code" }, "owner").data;
    const sessA = engine.upsertSession({
      host: "dsh",
      sessionId: "host-sess-c1-a",
      botId: botA.botId,
      projectId: proj.projectId,
      status: "active",
    }).data;
    const execA = { callId: "call_rem_1", agent: { id: sessA.sessionId } };

    // 2c. Default write (kind="lesson", scopeKind="bot") -> mem_entries + created_by_kind='bot' + decay_class
    const w1 = await rememberTool.execute(
      {
        title: "SQLite 写事务严禁包裹 LLM 等待",
        body: "所有 LLM 流式调用必须移出 SQLite 事务外，避免 WAL 长时间锁死。",
        tags: ["SQLite", "事务"],
      },
      execA,
    );
    assert.equal(w1.ok, true);
    assert.equal(w1.deduplicated, false);
    assert.equal(w1.scopeKind, "bot");
    assert.equal(w1.scopeId, botA.botId);
    assert.equal(w1.kind, "lesson");

    const memDb = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const row1 = memDb
        .prepare("SELECT entry_id, scope_kind, scope_id, kind, decay_class, created_by_kind, created_by_id FROM mem_entries WHERE entry_id = ?")
        .get(w1.entryId);
      assert.equal(row1.created_by_kind, "bot");
      assert.equal(row1.created_by_id, botA.botId);
      assert.equal(row1.decay_class, defaultDecayClassForMemoryKind("lesson"));

      // 2d. Deduplicated re-write -> deduplicated: true, still 1 row
      const wDup = await rememberTool.execute(
        {
          title: "SQLite 写事务严禁包裹 LLM 等待",
          body: "所有 LLM 流式调用必须移出 SQLite 事务外，避免 WAL 长时间锁死。",
        },
        execA,
      );
      assert.equal(wDup.ok, true);
      assert.equal(wDup.deduplicated, true);
      assert.equal(wDup.entryId, w1.entryId);
      assert.equal(Number(memDb.prepare("SELECT count(*) AS n FROM mem_entries WHERE scope_id = ?").get(botA.botId).n), 1);

      // 2e. Negative: kind="episode" -> MEMORY_KIND_FORBIDDEN
      const badKind = await rememberTool.execute(
        { title: "日志", body: "尝试写 episode", kind: "episode" },
        execA,
      );
      assert.equal(badKind.ok, false);
      assert.equal(badKind.error, "MEMORY_KIND_FORBIDDEN");

      // 2f. Negative: scopeKind="session" -> SESSION_SCOPE_FORBIDDEN
      const badScope = await rememberTool.execute(
        { title: "会话记忆", body: "尝试写 session", scopeKind: "session" },
        execA,
      );
      assert.equal(badScope.ok, false);
      assert.equal(badScope.error, "SESSION_SCOPE_FORBIDDEN");

      // 2g. Negative: unbound session -> MEMORY_SCOPE_UNRESOLVED
      const unboundRes = await rememberTool.execute(
        { title: "无主记忆", body: "未绑定 BOT 会话不能默认写入" },
        { callId: "call_unbound", agent: { id: "host-sess-completely-unbound" } },
      );
      assert.equal(unboundRes.ok, false);
      assert.equal(unboundRes.error, "MEMORY_SCOPE_UNRESOLVED");

      // 2h. Negative: tombstoned content -> MEMORY_TOMBSTONED
      const tombTitle = "将被遗忘的过时结论";
      const tombBody = "旧版端口 7801 仍然需要守护进程";
      const rwMem = openSqlite(join(dir, "memory.sqlite"));
      try {
        rwMem
          .prepare(
            `INSERT INTO mem_tombstones (entry_id, content_hash, scope_kind, scope_id, forgotten_at, reason, approved_by)
             VALUES ('mem_tomb_1', ?, 'bot', ?, '2026-12-14T00:00:00.000Z', '彻底废弃 7801', 'owner')`,
          )
          .run(contentHash(tombTitle, tombBody), botA.botId);
      } finally {
        rwMem.close();
      }
      const tombRes = await rememberTool.execute(
        { title: tombTitle, body: tombBody },
        execA,
      );
      assert.equal(tombRes.ok, false);
      assert.equal(tombRes.error, "MEMORY_TOMBSTONED");
      assert.equal(tombRes.tombstoned, true);

      // 2i. Supersedes same-scope atomic update + sf_memory_refs + mem_links rel='supersedes'
      const fn = engine.createFunction(
        { slug: "sqlite-tx-guard", name: "事务护栏", summary: "防长事务", status: "published" },
        "owner",
      ).data;
      const fnRefDraft = engine.createFunctionRevisionDraft(
        fn.functionId,
        { body: "# 引用旧记忆的职能草案", memEntryId: w1.entryId },
        "owner",
      );
      assert.equal(fnRefDraft.ok, true);

      const w2 = await rememberTool.execute(
        {
          title: "SQLite 写事务严格限制 10ms 内且禁包异步",
          body: "三段无锁：Stage1 短事务租约 -> Stage2 库外异步 LLM -> Stage3 短事务提交。",
          kind: "rule",
          supersedesEntryId: w1.entryId,
        },
        execA,
      );
      assert.equal(w2.ok, true);
      assert.notEqual(w2.entryId, w1.entryId);
      assert.ok(w2.affectedFunctionIds.includes(fn.functionId));

      const oldRow = memDb.prepare("SELECT status FROM mem_entries WHERE entry_id = ?").get(w1.entryId);
      assert.equal(oldRow.status, "superseded");
      const newRow = memDb.prepare("SELECT supersedes_entry_id FROM mem_entries WHERE entry_id = ?").get(w2.entryId);
      assert.equal(newRow.supersedes_entry_id, w1.entryId);

      const supLink = memDb
        .prepare("SELECT rel FROM mem_links WHERE from_entry_id = ? AND to_entry_id = ?")
        .get(w2.entryId, w1.entryId);
      assert.equal(supLink?.rel, "supersedes");

      const ctrlRo = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
      try {
        const refRow = ctrlRo.prepare("SELECT status FROM sf_memory_refs WHERE memory_id = ?").get(w1.entryId);
        assert.equal(refRow?.status, "superseded");
      } finally {
        ctrlRo.close();
      }

      // 2j. Negative: cross-scope supersedesEntryId MUST be rejected!
      const otherBotMem = engine.writeMemory({
        scopeKind: "bot",
        scopeId: botB.botId,
        kind: "rule",
        title: "BOT-B 私有规则",
        body: "仅属于 BOT-B 的内部守则",
        createdByKind: "human",
        createdById: "owner",
      }).data.entry;
      const crossSup = await rememberTool.execute(
        {
          title: "企图跨范围覆盖 BOT-B 规则",
          body: "跨范围覆盖必须被拒绝",
          supersedesEntryId: otherBotMem.entryId,
        },
        execA,
      );
      assert.equal(crossSup.ok, false);
      const stillActiveB = memDb.prepare("SELECT status FROM mem_entries WHERE entry_id = ?").get(otherBotMem.entryId);
      assert.equal(stillActiveB?.status, "active", "Cross-scope target memory MUST remain active");
    } finally {
      memDb.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T3: Phase C2 vault_tag extraction, noise immunity, backfill idempotency & rollback ──
await test("T3. Phase C2 vault_tag extraction (frontmatter+inline), noise immunity, backfill idempotency & rollback", async () => {
  const dir = makeTempDir("t3-vault-tag");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    // Seed v1 doc first so we also test rollback restoring previous tags
    const b1 = engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "初始批次",
      files: [
        {
          relPath: "notes/guide.md",
          content: "---\ntags: [旧标签]\n---\n# 初始文档\n记录基础规范。",
        },
      ],
      actorId: "owner",
    });
    assert.equal(b1.ok, true);

    const b2 = engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "标签噪声检验批次",
      files: [
        {
          relPath: "notes/guide.md",
          content: [
            "---",
            "title: 漫剧分镜入口",
            "tags: [漫剧, 入口]",
            "---",
            "# 一级标题",
            "这里提到 #分镜 与重复的 #漫剧 应该合并去重。",
            "访问 https://example.com/docs#section 不应采标签，色值 #ff00aa 也不应采。",
            "```js",
            "// 代码块内的 #not_a_tag 绝不能被误采",
            "const color = '#112233';",
            "```",
            "行内代码 `#also_not_a_tag` 也必须忽略。",
          ].join("\n"),
        },
        {
          relPath: "notes/new-only.md",
          content: "# 新文件\n包含 #独立标签 供回滚清理校验。",
        },
      ],
      actorId: "owner",
    });
    assert.equal(b2.ok, true);

    const docGuide = st.memoryDb.prepare("SELECT doc_id FROM vault_doc WHERE rel_path = 'notes/guide.md'").get();
    assert.ok(docGuide);
    const guideTags = st.memoryDb
      .prepare("SELECT tag, source FROM vault_tag WHERE doc_id = ? ORDER BY tag ASC")
      .all(docGuide.doc_id)
      .map((r) => String(r.tag));
    assert.deepEqual(guideTags, ["入口", "分镜", "漫剧"], `Unexpected extracted tags: ${JSON.stringify(guideTags)}`);

    // Backfill idempotency: running twice produces 0 duplicate rows
    const bf1 = engine.backfillVaultTags("owner");
    const bf2 = engine.backfillVaultTags("owner");
    assert.equal(bf1.ok && bf2.ok, true);
    const afterBfTags = st.memoryDb
      .prepare("SELECT tag FROM vault_tag WHERE doc_id = ? ORDER BY tag ASC")
      .all(docGuide.doc_id)
      .map((r) => String(r.tag));
    assert.deepEqual(afterBfTags, ["入口", "分镜", "漫剧"]);

    // Rollback b2 -> notes/new-only.md tags cascaded away, notes/guide.md restored to [旧标签]
    const rb = engine.rollbackImportBatch(b2.data.batchId, "验证回滚清理标签", "owner");
    assert.equal(rb.ok, true);
    const newOnlyTagCount = Number(
      st.memoryDb.prepare("SELECT count(*) AS n FROM vault_tag WHERE tag = '独立标签'").get().n,
    );
    assert.equal(newOnlyTagCount, 0, "Rolled-back new doc tags MUST be cleaned up");

    const restoredTags = st.memoryDb
      .prepare("SELECT tag FROM vault_tag WHERE doc_id = ? ORDER BY tag ASC")
      .all(docGuide.doc_id)
      .map((r) => String(r.tag));
    assert.deepEqual(restoredTags, ["旧标签"], `Expected restored v1 tag [旧标签], got ${JSON.stringify(restoredTags)}`);
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── T4: Phase C2 mem_links 4-type algorithmic batch graph, dedup & self-loop rejection ──
await test("T4. Phase C2 mem_links 4-type batch builder (supersedes/provenance/semantic/same_scope), dedup & no self-loop", async () => {
  const dir = makeTempDir("t4-mem-links");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const sharedRef = "vault_doc:vdoc_shared_arch_001";
    const m1 = engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_graph",
      kind: "rule",
      title: "镜头节拍与角色一致控制总纲",
      body: "编写漫剧分镜提示词前必须锁定角色服装特征、镜头节拍和光影方向，禁止跨镜头漂移。",
      sourceRefs: [sharedRef],
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;

    const m2 = engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_graph",
      kind: "rule",
      title: "漫剧分镜角色服装与镜头光影规范",
      body: "编写漫剧分镜提示词时必须锁定角色服装特征、镜头节拍与光影方向，并同步检查面部微表情。",
      sourceRefs: [sharedRef],
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;

    const m2b = engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_graph",
      kind: "rule",
      title: "漫剧分镜角色服装光影方向细则",
      body: "编写漫剧分镜提示词时必须锁定角色服装特征、镜头节拍与光影方向，保持人物服装一致。",
      sourceRefs: [sharedRef],
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;
    assert.ok(m2b.entryId);

    const m3 = engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_graph",
      kind: "rule",
      title: "补充后的新版镜头节拍总纲",
      body: "完全取代初版镜头总纲：新增声音节奏对齐与多镜人物连续性复核。",
      supersedesEntryId: m1.entryId,
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;

    // Delete auto-created supersedes link first so buildMemoryLinksBatch proves it generates all 4 rels itself!
    st.memoryDb.exec("DELETE FROM mem_links;");

    const batchRes = engine.buildMemoryLinksBatch({ scopeKind: "project", scopeId: "prj_graph" }, "owner");
    assert.equal(batchRes.ok, true);
    assert.ok(batchRes.data.byRel.supersedes >= 1, `Expected supersedes >= 1, got ${JSON.stringify(batchRes.data)}`);
    assert.ok(batchRes.data.byRel.provenance >= 1, `Expected provenance >= 1, got ${JSON.stringify(batchRes.data)}`);
    assert.ok(batchRes.data.byRel.semantic >= 1, `Expected semantic >= 1, got ${JSON.stringify(batchRes.data)}`);
    assert.ok(batchRes.data.byRel.same_scope >= 1, `Expected same_scope >= 1, got ${JSON.stringify(batchRes.data)}`);

    // Verify ZERO self-loops
    const selfLoops = Number(
      st.memoryDb.prepare("SELECT count(*) AS n FROM mem_links WHERE from_entry_id = to_entry_id").get().n,
    );
    assert.equal(selfLoops, 0, "Batch graph builder MUST produce 0 self-loops");

    // Duplicate linkMemories -> duplicate: true without throwing
    const l1 = engine.linkMemories({
      fromEntryId: m2.entryId,
      toEntryId: m3.entryId,
      rel: "related",
      weight: 0.85,
      createdBy: "owner",
    });
    assert.equal(l1.ok, true);
    assert.equal(l1.data.created, true);
    assert.equal(l1.data.duplicate, false);

    const l2 = engine.linkMemories({
      fromEntryId: m2.entryId,
      toEntryId: m3.entryId,
      rel: "related",
      weight: 0.85,
      createdBy: "owner",
    });
    assert.equal(l2.ok, true);
    assert.equal(l2.data.created, false);
    assert.equal(l2.data.duplicate, true);

    // Self-loop rejected
    const badSelf = engine.linkMemories({
      fromEntryId: m2.entryId,
      toEntryId: m2.entryId,
      rel: "related",
      createdBy: "owner",
    });
    assert.equal(badSelf.ok, false);
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── T5: Phase C2 Dual-Brain Graph (GET /graph/dual-brain) depth monotonicity & edge semantics ──
await test("T5. Phase C2 GET /graph/dual-brain depth independence, hop=0 function anchors, dashed vs solid edges", async () => {
  const dir = makeTempDir("t5-dual-brain");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;

    // Seed a 4-hop chain of vault docs via [[wikilinks]]: A -> B -> C -> D -> E
    engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "左脑链式图谱",
      files: [
        { relPath: "kb/docA.md", content: "---\ntags: [核心]\n---\n# DocA\n链接到 [[docB]]。" },
        { relPath: "kb/docB.md", content: "# DocB\n链接到 [[docC]]。" },
        { relPath: "kb/docC.md", content: "# DocC\n链接到 [[docD]]。" },
        { relPath: "kb/docD.md", content: "# DocD\n链接到 [[docE]]。" },
        { relPath: "kb/docE.md", content: "# DocE\n末梢文档。" },
      ],
      actorId: "owner",
    });
    const docA = engine.listVaultDocs().data.find((d) => d.relPath === "kb/docA.md");
    assert.ok(docA);

    // Seed right-brain: 2 functions sharing a BOT & covers tag + chain of 3 memories (fn1 -> mem1 -> mem2 -> mem3)
    const bot = engine.createBot({ name: "双脑测试BOT" }, "owner").data;
    const fn1 = engine.createFunction(
      { slug: "brain-fn-1", name: "智能分镜", summary: "分镜设计", covers: ["分镜", "节拍"], status: "published" },
      "owner",
    ).data;
    const fn2 = engine.createFunction(
      { slug: "brain-fn-2", name: "分镜质检", summary: "检查分镜", covers: ["分镜", "画质"], status: "published" },
      "owner",
    ).data;
    engine.mountBotFunction(bot.botId, fn1.functionId, "mount", "owner");
    engine.mountBotFunction(bot.botId, fn2.functionId, "mount", "owner");

    const mem1 = engine.writeMemory({
      scopeKind: "bot",
      scopeId: bot.botId,
      kind: "rule",
      title: "第一跳记忆",
      body: "挂载在职能一旁的直接记忆。",
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;
    const mem2 = engine.writeMemory({
      scopeKind: "bot",
      scopeId: bot.botId,
      kind: "lesson",
      title: "第二跳记忆",
      body: "与第一跳相连的进阶教训。",
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;
    const mem3 = engine.writeMemory({
      scopeKind: "bot",
      scopeId: bot.botId,
      kind: "fact",
      title: "第三跳记忆",
      body: "与第二跳相连的深层事实。",
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;

    // Bind mem1 to fn1 via sf_function_revisions.mem_entry_id
    const fn1LinkDraft = engine.createFunctionRevisionDraft(
      fn1.functionId,
      { body: "# 智能分镜（绑定第一跳记忆）", memEntryId: mem1.entryId },
      "owner",
    );
    assert.equal(fn1LinkDraft.ok, true);
    engine.linkMemories({ fromEntryId: mem1.entryId, toEntryId: mem2.entryId, rel: "related", createdBy: "owner" });
    engine.linkMemories({ fromEntryId: mem2.entryId, toEntryId: mem3.entryId, rel: "derived_from", createdBy: "owner" });

    // Query depth=1 vs depth=3 vs all (keep aiDepth fixed at 1 while varying humanDepth!)
    const g1 = await callApi(
      panelHandler,
      "GET",
      `/superfish/api/graph/dual-brain?humanDepth=1&aiDepth=1&humanFocusId=${encodeURIComponent(docA.docId)}`,
      undefined,
      OWNER_PEER,
    );
    const g3 = await callApi(
      panelHandler,
      "GET",
      `/superfish/api/graph/dual-brain?humanDepth=3&aiDepth=1&humanFocusId=${encodeURIComponent(docA.docId)}`,
      undefined,
      OWNER_PEER,
    );
    const gAll = await callApi(
      panelHandler,
      "GET",
      `/superfish/api/graph/dual-brain?humanDepth=all&aiDepth=all&humanFocusId=${encodeURIComponent(docA.docId)}`,
      undefined,
      OWNER_PEER,
    );
    assert.equal(g1.statusCode, 200);
    assert.equal(g3.statusCode, 200);
    assert.equal(gAll.statusCode, 200);

    // Human left-brain monotonically grows from depth=1 -> depth=3 -> all while AI right-brain stays unchanged at aiDepth=1!
    assert.ok(g1.json.data.human.nodes.length < g3.json.data.human.nodes.length);
    assert.ok(g3.json.data.human.nodes.length < gAll.json.data.human.nodes.length);
    assert.ok(g1.json.data.human.edges.length < g3.json.data.human.edges.length);
    assert.equal(
      g1.json.data.ai.nodes.length,
      g3.json.data.ai.nodes.length,
      "Changing humanDepth MUST NOT disturb aiDepth output",
    );

    // AI right-brain: sf_functions are hop=0 anchors; fn1 <-> fn2 has dashed=true weak edge; mem1 <-> mem2 has dashed=false solid edge
    const aiAll = gAll.json.data.ai;
    const fnNodes = aiAll.nodes.filter((n) => n.kind === "function");
    assert.ok(fnNodes.length >= 2);
    for (const fnNode of fnNodes) {
      assert.equal(fnNode.hop, 0, `Function node ${fnNode.id} MUST be hop=0 anchor`);
    }
    assert.ok(aiAll.nodes.length > g1.json.data.ai.nodes.length, "aiDepth=all must expand deeper memories than aiDepth=1");

    const weakFnEdge = aiAll.edges.find(
      (e) =>
        (e.from === fn1.functionId && e.to === fn2.functionId)
        || (e.from === fn2.functionId && e.to === fn1.functionId),
    );
    assert.ok(weakFnEdge, "Functions sharing BOT/covers must have a structural edge");
    assert.equal(weakFnEdge.dashed, true, "Weak structural function-to-function edge MUST have dashed=true");

    const solidMemEdge = aiAll.edges.find(
      (e) =>
        (e.from === mem1.entryId && e.to === mem2.entryId)
        || (e.from === mem2.entryId && e.to === mem1.entryId),
    );
    assert.ok(solidMemEdge, "Memory-to-memory fact link must exist in AI graph");
    assert.equal(solidMemEdge.dashed, false, "Memory-to-memory fact link MUST have dashed=false");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T6: Phase C3 AnalysisRunner existing memories + category vocab + memory_consolidate ──
await test("T6. Phase C3 AnalysisRunner prompt injection (existingMemories + vocab) & memory_consolidate 4th group", async () => {
  const dir = makeTempDir("t6-analysis-consolidate");
  let capturedVaultPrompt = "";
  let targetFnId = "";
  let oldMemId = "";

  const host = createMockHost({
    onLlmStream(req, promptText) {
      const sys = String(req.system ?? "");
      if (sys.includes("个人知识库分析")) {
        capturedVaultPrompt = promptText;
        // Wave2 prompt-injection boundary: strip the random `<untrusted_data_nonce>` tags before
        // extracting the trailing JSON array (the output contract itself is unchanged).
        const unbounded = promptText.replace(/<\/?untrusted_data_[a-f0-9]+>/g, "");
        const arrIdx = unbounded.lastIndexOf("\n[");
        const docs = JSON.parse(unbounded.slice(arrIdx + 1));
        return {
          classifications: docs.map((d) => ({
            docId: d.docId,
            category: "AI漫剧制作",
            summary: `摘要：${d.title}`,
            tags: ["漫剧"],
          })),
          proposals: [],
        };
      }
      if (sys.includes("记忆整理")) {
        return {
          proposals: [
            {
              scopeId: "AI漫剧",
              kind: "rule",
              title: "合并后的分镜防穿帮铁律",
              body: "将两条零散经验合并为统一分镜核查守则：先查服装一致，再查光影方向。",
              tags: ["分镜", "合并整理"],
              supersedesEntryId: oldMemId,
              sourceRefs: [oldMemId],
            },
          ],
          functionProposals: [
            {
              proposalKind: "improve",
              functionId: targetFnId,
              body: "# 分镜统筹（整理组建议修订版）\n\n新增服装与光影双核对清单。",
              covers: ["分镜设计", "穿帮复核"],
              doesNotCover: ["商业法务"],
              steps: [
                {
                  title: "锁定角色锚点",
                  instruction: "逐镜核对服装、发色与道具连续性",
                  acceptance: "0 处穿帮",
                  evidenceRequired: true,
                },
              ],
              whyChange: "记忆整理组发现两条高频分镜踩坑尚未写入职能步骤",
              rootCause: "旧版职能缺少显式穿帮检查步骤",
              prediction: {
                expectedImpact: "降低分镜返工率 40%",
                metrics: ["首轮通过率 >= 90%"],
              },
              memEntryIds: [oldMemId],
            },
          ],
        };
      }
      return {};
    },
  });

  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, analysisRunner } = handle;
    // Seed existing memory + existing vault category vocabulary + active function
    const memSeed = engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_cons",
      kind: "lesson",
      title: "EXISTING_MEM_MARKER_镜头防漂移",
      body: "每次换机位前必须复述角色服装主色与配饰，防止 AI 换装。",
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;
    oldMemId = memSeed.entryId;

    const fn = engine.createFunction(
      { slug: "storyboard-lead", name: "分镜统筹", summary: "负责漫剧分镜规划", status: "published" },
      "owner",
    ).data;
    targetFnId = fn.functionId;
    const revBefore = engine.getFunctionDetail(fn.functionId).data.currentRevisionId;

    // Ingest 2 vault docs; pre-classify doc 1 so category vocabulary is populated before analyzing doc 2
    engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "词表测试",
      files: [
        { relPath: "kb/classified.md", content: "# 已分类文档\n已有分类词表种子。" },
        { relPath: "kb/pending.md", content: "# 待分析新文档\n验证提示词注入已有记忆与词表。" },
      ],
      actorId: "owner",
    });
    const doc1 = engine.listVaultDocs().data.find((d) => d.relPath === "kb/classified.md");
    const bPre = engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 1 }).data;
    engine.reportAnalysisBatch({
      batchId: bPre.batch.batchId,
      classifications: [{ docId: doc1.docId, category: "EXISTING_VOCAB_AI漫剧制作", summary: "已归类" }],
      actorId: "owner",
    });

    // Run vault_analysis on pending doc via AnalysisRunner -> assert captured prompt contains BOTH existing memory AND vocab!
    const pullVault = engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 5 }).data;
    assert.equal(pullVault.items.length, 1);
    const vaultOut = await analysisRunner.runBatch(pullVault.batch, pullVault.items);
    assert.equal(vaultOut.status, "done");
    assert.ok(
      capturedVaultPrompt.includes("EXISTING_MEM_MARKER_镜头防漂移"),
      "vault_analysis prompt MUST include existing memories summary",
    );
    assert.ok(
      capturedVaultPrompt.includes("EXISTING_VOCAB_AI漫剧制作"),
      "vault_analysis prompt MUST include existing sf_vault_doc_meta category vocabulary",
    );

    // Run 4th analysis group `memory_consolidate`!
    const memCountBefore = engine.listMemories().data.length;
    const pullCons = engine.pullNextAnalysisBatch({ groupKind: "memory_consolidate", batchSize: 10 }).data;
    assert.ok(pullCons.items.length >= 1, "memory_consolidate must pull active mem_entries");
    const consOut = await analysisRunner.runBatch(pullCons.batch, pullCons.items);
    assert.equal(consOut.status, "done");

    // Memory proposal MUST land in `mem_admissions` (NEVER directly overwrite `mem_entries`)
    assert.equal(engine.listMemories().data.length, memCountBefore, "memory_consolidate MUST NOT write directly to mem_entries");
    const memDb = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const adm = memDb
        .prepare("SELECT title, tags_json, supersedes_entry_id, status FROM mem_admissions WHERE title = '合并后的分镜防穿帮铁律'")
        .get();
      assert.ok(adm, "Consolidated memory proposal must be created in mem_admissions");
      assert.equal(adm.status, "proposed");
      assert.equal(adm.supersedes_entry_id, oldMemId);
      assert.deepEqual(JSON.parse(adm.tags_json), ["分镜", "合并整理"]);
    } finally {
      memDb.close();
    }

    // Function proposal MUST land as status='proposed' and NEVER auto-publish!
    const fnAfter = engine.getFunctionDetail(fn.functionId).data;
    assert.equal(fnAfter.currentRevisionId, revBefore, "memory_consolidate MUST NEVER auto-publish a function revision");
    const proposedRev = fnAfter.revisions.find((r) => r.status === "proposed");
    assert.ok(proposedRev, "memory_consolidate improve proposal must create a proposed function revision");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T7: Phase C3 AiTaskWorker `function_draft` strategy closed loop ──
await test("T7. Phase C3 AiTaskWorker function_draft strategy -> rev=2 proposed, prediction_json non-empty, v1 active unchanged", async () => {
  const dir = makeTempDir("t7-worker-fndraft");
  const host = createMockHost({
    onLlmStream() {
      return {
        body: "# 自动化质检职能 v2\n\n结合最新双运行时踩坑记忆，在出稿前强制校验构建指纹与外键完整性。",
        covers: ["质检", "双运行时回归"],
        doesNotCover: ["生产库写入"],
        steps: [
          {
            title: "核对构建指纹",
            instruction: "确认 build-stamp.json 与当前 src SHA-256 一致",
            acceptance: "build-artifact-check PASS",
            evidenceRequired: true,
          },
        ],
        whyChange: "将近期验收教训沉淀到职能 SOP",
        rootCause: "旧版未强制双运行时核查",
        prediction: {
          expectedImpact: "彻底杜绝假绿发布",
          metrics: ["Electron Node 100% 绿灯"],
        },
      };
    },
  });

  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: true });
  try {
    const { engine, aiWorker } = handle;
    const fn = engine.createFunction(
      { slug: "qa-gate-fn", name: "发布质检", summary: "发布前质量门禁", status: "published" },
      "owner",
    ).data;
    const v1RevId = engine.getFunctionDetail(fn.functionId).data.currentRevisionId;

    const mem = engine.writeMemory({
      scopeKind: "project",
      scopeId: "prj_qa",
      kind: "lesson",
      title: "Electron 与 System Node 双运行时必须全测",
      body: "内置 node:sqlite 版本不同，单一运行时绿灯不代表真机兼容。",
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;

    const enq = engine.enqueueAiTask({
      kind: "function_draft",
      scope: `function:${fn.functionId}`,
      payload: {
        functionId: fn.functionId,
        whyChange: "吸收双运行时验证教训",
        memEntryIds: [mem.entryId],
        proposalKind: "improve",
      },
      estimateUnits: 2,
    });
    assert.equal(enq.ok, true);

    const tickOut = await aiWorker.tick();
    assert.equal(tickOut.status, "done", `Expected worker tick done, got ${JSON.stringify(tickOut)}`);

    const detail = engine.getFunctionDetail(fn.functionId).data;
    assert.equal(detail.currentRevisionId, v1RevId, "AiTaskWorker MUST NEVER advance current_revision_id without human publish!");
    const rev2 = detail.revisions.find((r) => r.revision === 2);
    assert.ok(rev2, "function_draft worker must produce revision=2");
    assert.equal(rev2.status, "proposed");

    const ctrlDb = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const row = ctrlDb
        .prepare("SELECT status, prediction_json, mem_entry_id FROM sf_function_revisions WHERE revision_id = ?")
        .get(rev2.revisionId);
      assert.equal(row.status, "proposed");
      const pred = JSON.parse(String(row.prediction_json ?? "{}"));
      assert.ok(Object.keys(pred).length > 0 && pred.expectedImpact, "prediction_json must be non-empty");
      assert.equal(row.mem_entry_id, mem.entryId, "mem_entry_id must be backfilled on revision");
    } finally {
      ctrlDb.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T8: Phase C3/C4 Function HTTP full edit, 409 immutable guard, human publish + skills sync, deep-copy merge ──
await test("T8. Phase C3/C4 Function HTTP PATCH edit, publish->skills sync, 409 immutable guard & deep-copy merge", async () => {
  const dir = makeTempDir("t8-fn-http");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    assert.ok(host.registeredSkillsProvider, "ctx.skills provider must be registered");

    const fnMain = engine.createFunction(
      {
        slug: "video-review",
        name: "视频评审",
        summary: "初版视频审核",
        body: "# 初版正文",
        covers: ["初版覆盖"],
        status: "published",
      },
      "owner",
    ).data;
    const rev1Id = engine.getFunctionDetail(fnMain.functionId).data.currentRevisionId;

    // Create draft revision v2 via HTTP
    const createDraftRes = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/functions/${fnMain.functionId}/revisions`,
      {
        body: "# 草案初稿",
        whyChange: "补齐审核步骤",
        predictionJson: { expectedImpact: "提升准确率" },
      },
      OWNER_PEER,
    );
    assert.equal(createDraftRes.statusCode, 201);
    const rev2Id = createDraftRes.json.data.revisionId;

    // 8a. PATCH /functions/revisions/:revId edits body, steps, covers, predictionJson
    const patchRes = await callApi(
      panelHandler,
      "PATCH",
      `/superfish/api/functions/revisions/${rev2Id}`,
      {
        body: "# 人工精修后的正式正文 SENTINEL_V2_SKILL_BODY",
        covers: ["音画同步", "镜头连贯"],
        steps: [
          {
            ordinal: 1,
            title: "检查音画对齐",
            instruction: "逐段核对旁白与字幕时间轴",
            acceptance: "误差 < 100ms",
            evidenceRequired: true,
          },
        ],
        predictionJson: { expectedImpact: "审片漏检率下降 60%", metrics: ["漏检率 < 2%"] },
      },
      OWNER_PEER,
    );
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json.ok, true);
    assert.ok(patchRes.json.data.body.includes("SENTINEL_V2_SKILL_BODY"));
    assert.deepEqual(patchRes.json.data.contextJson.covers, ["音画同步", "镜头连贯"]);

    // 8b. POST /functions/revisions/:revId/publish: non-owner -> 403; server hard gates must still
    // be satisfied before the owner can publish (v2.9) + v1 superseded + ctx.skills updated
    const guestPub = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/functions/revisions/${rev2Id}/publish`,
      {},
      GUEST_PEER,
    );
    assert.equal(guestPub.statusCode, 403);
    assert.equal(guestPub.json.error.code, "OWNER_REQUIRED");

    // v2.9 hard gates: a prediction alone is NOT enough for a revision of a live function. The
    // server recomputes replay over active cases and no_regression over real observed samples;
    // with neither there is nothing to verify, so the publish must be refused (no synthetic pass).
    const ownerPubNoEvidence = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/functions/revisions/${rev2Id}/publish`,
      {},
      OWNER_PEER,
    );
    assert.equal(ownerPubNoEvidence.statusCode, 400, "publish without replay case / observed samples must be blocked");
    assert.equal(ownerPubNoEvidence.json?.ok, false);
    assert.equal(ownerPubNoEvidence.json?.error?.code, "ADMISSION_GATE_FAILED");
    // The gate summary lists blocking gates in plain Chinese (no raw replay=… / no_regression=… tokens).
    const ownerPubNoEvidenceMessage = String(ownerPubNoEvidence.json?.error?.message ?? "");
    assert.match(ownerPubNoEvidenceMessage, /^未通过发布检查：用例回放、历史回归未通过/);
    assert.equal(engine.getFunctionDetail(fnMain.functionId).data.currentRevisionId, rev1Id, "blocked publish must not switch live");

    // Real evidence: an active golden case whose expected tokens hit the patched revision text,
    // 3 live baseline outcomes (v1), and 3 candidate trial outcomes bound to rev2 via revisionId.
    const rev2Case = engine.addFunctionCase(
      fnMain.functionId,
      {
        kind: "golden",
        sourceKind: "manual",
        title: "精修稿必须覆盖音画对齐步骤",
        expectedBehavior: "核对旁白与字幕时间轴",
        avoidBehavior: "",
      },
      "owner",
    );
    assert.equal(rev2Case.ok, true, "active acceptance case for the v2 revision must be creatable");
    for (let i = 0; i < 3; i += 1) {
      const liveOutcome = engine.recordFunctionOutcome(fnMain.functionId, true, `live baseline ${i}`, "owner", {
        actorKind: "human",
      });
      assert.equal(liveOutcome.ok, true, `live baseline outcome ${i} failed: ${liveOutcome.message ?? ""}`);
      assert.equal(liveOutcome.data.trial, false);
      assert.equal(liveOutcome.data.revisionId, rev1Id);
      const trialOutcome = engine.recordFunctionOutcome(fnMain.functionId, true, `candidate trial ${i}`, "owner", {
        actorKind: "human",
        revisionId: rev2Id,
      });
      assert.equal(trialOutcome.ok, true, `candidate trial outcome ${i} failed: ${trialOutcome.message ?? ""}`);
      assert.equal(trialOutcome.data.trial, true);
      assert.equal(trialOutcome.data.revisionId, rev2Id);
    }

    const ownerPub = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/functions/revisions/${rev2Id}/publish`,
      {},
      OWNER_PEER,
    );
    assert.equal(ownerPub.statusCode, 200, `publish with real evidence failed: ${JSON.stringify(ownerPub.json).slice(0, 400)}`);
    assert.equal(ownerPub.json.ok, true);

    const detailAfterPub = engine.getFunctionDetail(fnMain.functionId).data;
    assert.equal(detailAfterPub.currentRevisionId, rev2Id);
    assert.deepEqual(detailAfterPub.covers, ["音画同步", "镜头连贯"]);
    assert.equal(detailAfterPub.revisions.find((r) => r.revisionId === rev1Id)?.status, "superseded");
    assert.equal(detailAfterPub.revisions.find((r) => r.revisionId === rev2Id)?.status, "published");

    // Verify ctx.skills immediately reflects the newly published body for a BOT session that mounts it,
    // while keeping P0-10 per-BOT filtering intact (unmounted/unbound sessions never get global exposure).
    const unmountedCatalog = await host.registeredSkillsProvider.list();
    assert.equal(
      unmountedCatalog.some((s) => s.name === "video-review"),
      false,
      "Unmounted function must NOT be globally exposed via ctx.skills (P0-10)",
    );
    const skillBotA = engine.createBot({ name: "视频评审技能BOT" }, "owner").data;
    const skillBotB = engine.createBot({ name: "未挂载视频评审BOT" }, "owner").data;
    assert.ok(engine.upsertSession({ host: "dsh", sessionId: "t8-skill-sess-a", botId: skillBotA.botId, status: "active" }).ok);
    assert.ok(engine.upsertSession({ host: "dsh", sessionId: "t8-skill-sess-b", botId: skillBotB.botId, status: "active" }).ok);
    const mountSkill = engine.mountBotFunction(skillBotA.botId, fnMain.functionId, "T8 技能过滤验证挂载", "owner");
    assert.equal(mountSkill.ok, true, `mountBotFunction failed: ${mountSkill.message ?? ""}`);
    await handle.outbox.flush(mountSkill.effects ?? []);
    const skillScopeA = { scope: { session: { id: "t8-skill-sess-a" }, id: "t8-skill-sess-a" } };
    const skillScopeB = { scope: { session: { id: "t8-skill-sess-b" }, id: "t8-skill-sess-b" } };

    const skillCatalog = await host.registeredSkillsProvider.list(skillScopeA);
    const skillEntry = skillCatalog.find((s) => s.name === "video-review");
    assert.ok(skillEntry, "Published & mounted function must be exposed via ctx.skills for owning BOT session");
    const skillDef = await host.registeredSkillsProvider.get(skillEntry, skillScopeA);
    assert.ok(skillDef && String(skillDef.content).includes("SENTINEL_V2_SKILL_BODY"), "ctx.skills MUST immediately reflect newly published body");
    const skillCatalogB = await host.registeredSkillsProvider.list(skillScopeB);
    assert.equal(skillCatalogB.some((s) => s.name === "video-review"), false, "BOT B without mount must not see video-review");
    assert.equal(await host.registeredSkillsProvider.get(skillEntry, skillScopeB), undefined, "get must refuse video-review for unmounted BOT B");

    // 8c. PATCH on already published revision -> MUST return 409 PUBLISHED_REVISION_IMMUTABLE!
    const patchPublished = await callApi(
      panelHandler,
      "PATCH",
      `/superfish/api/functions/revisions/${rev2Id}`,
      { body: "# 企图篡改已发布版本" },
      OWNER_PEER,
    );
    assert.equal(patchPublished.statusCode, 409);
    assert.equal(patchPublished.json.ok, false);
    assert.equal(patchPublished.json.error.code, "PUBLISHED_REVISION_IMMUTABLE");

    // 8d. POST /functions/merge: non-owner -> 403; owner -> 200 deep-copying steps & cases while keeping sources intact & deprecated
    const srcA = engine.createFunction(
      {
        slug: "merge-src-a",
        name: "来源职能A",
        summary: "字幕校对",
        body: "# 来源A正文",
        covers: ["字幕校对"],
        steps: [
          { ordinal: 1, title: "来源A专属步骤", instruction: "核对错别字", acceptance: "零错字", evidenceRequired: true },
        ],
        status: "published",
      },
      "owner",
    ).data;
    const srcB = engine.createFunction(
      {
        slug: "merge-src-b",
        name: "来源职能B",
        summary: "配乐检查",
        body: "# 来源B正文",
        covers: ["配乐响度"],
        steps: [
          { ordinal: 1, title: "来源B专属步骤", instruction: "校准 LUFS -14", acceptance: "响度达标", evidenceRequired: true },
        ],
        status: "published",
      },
      "owner",
    ).data;
    const caseA = engine.addFunctionCase(
      srcA.functionId,
      // v2.9: the case contract is replayed deterministically against the merged revision text
      // (body + deep-copied steps); the expectation must therefore be hit by the source step
      // ("核对错别字") that the merge actually carries into the target.
      { kind: "golden", sourceKind: "manual", title: "来源A黄金案例", expectedBehavior: "核对错别字" },
      "owner",
    ).data;
    const caseB = engine.addFunctionCase(
      srcB.functionId,
      { kind: "negative", sourceKind: "manual", title: "来源B反面案例", expectedBehavior: "禁止爆音", avoidBehavior: "破音" },
      "owner",
    ).data;
    assert.ok(caseA && caseB);

    const guestMerge = await callApi(
      panelHandler,
      "POST",
      "/superfish/api/functions/merge",
      { targetFunctionId: fnMain.functionId, sourceFunctionIds: [srcA.functionId, srcB.functionId] },
      GUEST_PEER,
    );
    assert.equal(guestMerge.statusCode, 403);
    assert.equal(guestMerge.json.error.code, "OWNER_REQUIRED");

    const ownerMerge = await callApi(
      panelHandler,
      "POST",
      "/superfish/api/functions/merge",
      {
        targetFunctionId: fnMain.functionId,
        sourceFunctionIds: [srcA.functionId, srcB.functionId],
        whyChange: "合并字幕与配乐评审至统一视频评审职能",
        predictionJson: { expectedImpact: "减少重复挂载与维护成本" },
        targetStatus: "published",
      },
      OWNER_PEER,
    );
    assert.equal(ownerMerge.statusCode, 200);
    assert.equal(ownerMerge.json.ok, true);

    const targetAfter = engine.getFunctionDetail(fnMain.functionId).data;
    const targetStepTitles = targetAfter.steps.map((s) => s.title);
    assert.ok(targetStepTitles.includes("来源A专属步骤"), `Target must deep-copy srcA steps: ${JSON.stringify(targetStepTitles)}`);
    assert.ok(targetStepTitles.includes("来源B专属步骤"), `Target must deep-copy srcB steps: ${JSON.stringify(targetStepTitles)}`);
    const targetCaseTitles = targetAfter.cases.map((c) => c.title);
    assert.ok(targetCaseTitles.includes("来源A黄金案例"), `Target must deep-copy srcA cases: ${JSON.stringify(targetCaseTitles)}`);
    assert.ok(targetCaseTitles.includes("来源B反面案例"), `Target must deep-copy srcB cases: ${JSON.stringify(targetCaseTitles)}`);

    // Verify source functions A & B are deprecated AND their own original steps/cases are 100% intact!
    const srcAAfter = engine.getFunctionDetail(srcA.functionId).data;
    const srcBAfter = engine.getFunctionDetail(srcB.functionId).data;
    assert.equal(srcAAfter.status, "deprecated");
    assert.equal(srcBAfter.status, "deprecated");
    assert.ok(srcAAfter.steps.some((s) => s.title === "来源A专属步骤"), "Source A original steps MUST remain intact");
    assert.ok(srcAAfter.cases.some((c) => c.title === "来源A黄金案例"), "Source A original cases MUST remain intact");
    assert.ok(srcBAfter.steps.some((s) => s.title === "来源B专属步骤"), "Source B original steps MUST remain intact");
    assert.ok(srcBAfter.cases.some((c) => c.title === "来源B反面案例"), "Source B original cases MUST remain intact");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T9: Phase B P0 regression lock ──
await test("T9. Phase B P0 regressions: fail-closed owner gate, m4 bot scope_kind, policy '..' traversal, side/subagent skip", async () => {
  const dir = makeTempDir("t9-phase-b-p0");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    const bot = engine.createBot({ name: "P0回归BOT" }, "owner").data;
    const proj = engine.createProject({ name: "P0回归项目", type: "code" }, "owner").data;
    const roomId = engine.getProjectDetail(proj.key).data.steeringRoom.roomId;

    // 9a. panel-routes with allowUnauthenticatedLocalOwner=false & peer=undefined MUST return 403 OWNER_REQUIRED
    const strictHandler = createPanelRequestHandler({
      engine,
      ctx: { get: () => undefined },
      prefix: "/superfish/api",
      allowUnauthenticatedLocalOwner: false,
    });
    const roomPostUnauth = await callApi(
      strictHandler,
      "POST",
      `/superfish/api/rooms/${roomId}/messages`,
      { body: "未认证请求尝试发言" },
      undefined,
    );
    assert.equal(roomPostUnauth.statusCode, 403);
    assert.equal(roomPostUnauth.json.error.code, "OWNER_REQUIRED");

    const goalPostUnauth = await callApi(
      strictHandler,
      "POST",
      `/superfish/api/projects/${proj.key}/goal`,
      { content: "# 未认证改总目标" },
      undefined,
    );
    assert.equal(goalPostUnauth.statusCode, 403);
    assert.equal(goalPostUnauth.json.error.code, "OWNER_REQUIRED");

    // 9b. m4 adopting a BOT-scoped proposal MUST write mem_entries.scope_kind === "bot" (never "role")
    const botProp = engine.proposeEvolutionItem({
      scopeId: bot.botId,
      kind: "lesson",
      title: "BOT 范围采纳回归校验",
      body: "采纳挂在真实 bot_id 上的进化提案后，mem_entries.scope_kind 必须是 bot 而非 role。",
      proposedBy: "worker:p0",
      autoPreflight: true,
    }).data;
    const adopted = engine.adoptEvolutionProposal({
      proposalId: botProp.proposalId,
      actorId: "owner",
    });
    assert.equal(adopted.ok, true);
    const adoptedRow = st.memoryDb
      .prepare("SELECT scope_kind, scope_id FROM mem_entries WHERE entry_id = ?")
      .get(adopted.data.publishedEntryId);
    assert.equal(adoptedRow?.scope_kind, "bot", `Expected scope_kind='bot', got '${adoptedRow?.scope_kind}'`);
    assert.equal(adoptedRow?.scope_id, bot.botId);

    // 9c. executors-policy rejects `..` traversal bypass against allowedPaths
    const allowPol = {
      policyId: "pol_t9_1",
      subjectKind: "bot",
      subjectId: bot.botId,
      capability: "repo.write",
      scopeKind: "project",
      scopeId: proj.projectId,
      effect: "allow",
      constraints: { allowedPaths: ["I:/work/safe-repo"] },
      grantedBy: "owner",
      grantedAt: "2026-12-14T00:00:00.000Z",
      expiresAt: null,
      revokedAt: null,
      reason: "test allowedPaths",
    };
    const okEval = evaluateSixLayerPolicy([allowPol], {
      actorKind: "bot",
      actorId: bot.botId,
      capability: "repo.write",
      scopeKind: "project",
      scopeId: proj.projectId,
      targetPath: "I:/work/safe-repo/src/index.ts",
    });
    assert.equal(okEval.allowed, true);

    const traversalEval = evaluateSixLayerPolicy([allowPol], {
      actorKind: "bot",
      actorId: bot.botId,
      capability: "repo.write",
      scopeKind: "project",
      scopeId: proj.projectId,
      targetPath: "I:/work/safe-repo/../../Windows/win.ini",
    });
    assert.equal(traversalEval.allowed, false, "allowedPaths MUST reject '..' path traversal bypass");

    // 9d. syncExistingHostSessions skips header.origin==='side' and delegationDepth:1 subagent sessions
    const syncRes = await syncExistingHostSessions(
      {
        get(name) {
          if (name === "sessionController") {
            return {
              async list() {
                return {
                  items: [
                    { sessionId: "sess-normal-root", origin: "user", delegationDepth: 0, running: true },
                    { sessionId: "sess-side-chat", header: { origin: "side" }, running: true },
                    { sessionId: "sess-sub-depth1", origin: "user", delegationDepth: 1, running: true },
                  ],
                };
              },
            };
          }
          return undefined;
        },
      },
      engine,
    );
    assert.equal(syncRes.synced, 1);
    assert.equal(syncRes.skippedSubagentOrBlank, 2);
    assert.ok(engine.getSessionByHostId("dsh", "sess-normal-root").data);
    assert.equal(engine.getSessionByHostId("dsh", "sess-side-chat").data, null);
    assert.equal(engine.getSessionByHostId("dsh", "sess-sub-depth1").data, null);
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── T10: Blind Review R1 / O1 / Y1 / Y2 / Y3 Adversarial Regression Locks ──
await test("T10. Blind review adversarial probes: R1 readonly-POST side-effect lock, O1 remember bypass lock, Y1 migrator FK assertion, Y2 acyclic M1 storage, Y3 indented code tag exclusion", async () => {
  // ── 10a. R1: `/policies/evaluate`, `/inject/preview`, `/push/evaluate` owner-gated & zero side effects ──
  {
    const dir = makeTempDir("t10-r1-readonly-post");
    const st = SqliteStorage.open({ dataDir: dir });
    const engine = new SuperfishEngine(st);
    try {
      const bot = engine.createBot({ name: "R1安全探针BOT" }, "owner").data;
      const proj = engine.createProject({ name: "R1安全探针项目", type: "code" }, "owner").data;
      const memRes = engine.writeMemory({
        scopeKind: "bot",
        scopeId: bot.botId,
        botId: bot.botId,
        kind: "rule",
        title: "R1预览零副作用校验规则",
        body: "调用 /inject/preview 预览上下文时绝对不能插入 mem_access 或递增 access_count。",
        createdByKind: "bot",
        createdById: bot.botId,
      });
      assert.equal(memRes.ok, true);
      const memId = memRes.data.entry.entryId;

      const strictHandler = createPanelRequestHandler({
        engine,
        ctx: { get: () => undefined },
        prefix: "/superfish/api",
        allowUnauthenticatedLocalOwner: false,
      });

      const countAudit = () => Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_audit").get().n);
      const countMemAccess = () => Number(st.memoryDb.prepare("SELECT count(*) AS n FROM mem_access").get().n);
      const getAccessCount = () =>
        Number(st.memoryDb.prepare("SELECT access_count FROM mem_entries WHERE entry_id = ?").get(memId).access_count);

      const auditBefore = countAudit();
      const memAccessBefore = countMemAccess();
      const accessCountBefore = getAccessCount();

      // Unauthenticated (peer=undefined, allowUnauthenticatedLocalOwner=false) MUST be 403 OWNER_REQUIRED with 0 DB writes
      const evalUnauth = await callApi(
        strictHandler,
        "POST",
        "/superfish/api/policies/evaluate",
        { actorKind: "human", actorId: "human:owner", capability: "project.root.bind", scopeKind: "global", scopeId: "*" },
        undefined,
      );
      assert.equal(evalUnauth.statusCode, 403, `Expected 403 on unauth /policies/evaluate, got ${evalUnauth.statusCode}`);
      assert.equal(evalUnauth.json.error?.code, "OWNER_REQUIRED");

      const injectUnauth = await callApi(
        strictHandler,
        "POST",
        "/superfish/api/inject/preview",
        { botId: bot.botId, projectId: proj.projectId, query: "R1预览零副作用" },
        undefined,
      );
      assert.equal(injectUnauth.statusCode, 403, `Expected 403 on unauth /inject/preview, got ${injectUnauth.statusCode}`);
      assert.equal(injectUnauth.json.error?.code, "OWNER_REQUIRED");

      const pushUnauth = await callApi(
        strictHandler,
        "POST",
        "/superfish/api/push/evaluate",
        { projectId: proj.projectId, query: "R1预览零副作用" },
        undefined,
      );
      assert.equal(pushUnauth.statusCode, 403, `Expected 403 on unauth /push/evaluate, got ${pushUnauth.statusCode}`);
      assert.equal(pushUnauth.json.error?.code, "OWNER_REQUIRED");

      assert.equal(countAudit() - auditBefore, 0, "Unauth POST must add 0 sf_audit rows");
      assert.equal(countMemAccess() - memAccessBefore, 0, "Unauth POST must add 0 mem_access rows");
      assert.equal(getAccessCount() - accessCountBefore, 0, "Unauth POST must not increment access_count");

      // Authenticated owner POST /inject/preview -> 200, returns memory, STILL 0 mem_access / 0 access_count delta!
      const injectOwner = await callApi(
        strictHandler,
        "POST",
        "/superfish/api/inject/preview",
        { botId: bot.botId, projectId: proj.projectId, query: "R1预览零副作用" },
        OWNER_PEER,
      );
      assert.equal(injectOwner.statusCode, 200);
      assert.equal(injectOwner.json.ok, true);
      assert.ok(
        injectOwner.json.data.injectedMemoryIds.includes(memId),
        "Owner /inject/preview must return matching memory (anti-false-green)",
      );
      assert.equal(countMemAccess() - memAccessBefore, 0, "Owner /inject/preview MUST NOT insert mem_access");
      assert.equal(getAccessCount() - accessCountBefore, 0, "Owner /inject/preview MUST NOT increment access_count");

      // Authenticated owner POST /policies/evaluate without writeAudit -> 200, 0 sf_audit delta
      const evalOwnerDefault = await callApi(
        strictHandler,
        "POST",
        "/superfish/api/policies/evaluate",
        { actorKind: "bot", actorId: bot.botId, capability: "project.root.bind", scopeKind: "global", scopeId: "*" },
        OWNER_PEER,
      );
      assert.equal(evalOwnerDefault.statusCode, 200);
      assert.equal(evalOwnerDefault.json.ok, true);
      assert.equal(countAudit() - auditBefore, 0, "Owner /policies/evaluate without writeAudit MUST NOT write sf_audit");

      // Authenticated owner POST /policies/evaluate WITH explicit writeAudit: true -> writes 1 sf_audit row
      const evalOwnerAudit = await callApi(
        strictHandler,
        "POST",
        "/superfish/api/policies/evaluate",
        {
          actorKind: "bot",
          actorId: bot.botId,
          capability: "project.root.bind",
          scopeKind: "global",
          scopeId: "*",
          writeAudit: true,
        },
        OWNER_PEER,
      );
      assert.equal(evalOwnerAudit.statusCode, 200);
      assert.equal(countAudit() - auditBefore, 1, "Owner explicit writeAudit=true must record exactly 1 sf_audit row");
    } finally {
      engine.close();
      safeRm(dir);
    }
  }

  // ── 10b. O1: `superfish_remember` blocks unbound explicit `scopeKind="bot"`, cross-BOT scope, and fake project ──
  {
    const dir = makeTempDir("t10-o1-remember-scope");
    const host = createMockHost();
    const handle = applyForTest(host.ctx, { dataDir: dir, allowUnauthenticatedLocalOwner: false });
    try {
      const engine = handle.engine;
      const rememberTool = host.registeredTools.get("superfish_remember");
      assert.ok(rememberTool, "superfish_remember must be registered");

      const botA = engine.createBot({ name: "O1-BOT-A" }, "owner").data;
      const botB = engine.createBot({ name: "O1-BOT-B" }, "owner").data;
      const sessA = engine.upsertSession({
        host: "dsh",
        sessionId: "host-sess-o1-a",
        botId: botA.botId,
        status: "active",
      }).data;

      const memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
      const countEntries = () => Number(memRo.prepare("SELECT count(*) AS n FROM mem_entries").get().n);
      try {
        const before = countEntries();
        const unboundExec = { callId: "call_o1_unbound", agent: { id: "sess-unbound" } };

        // Unbound session + explicit scopeKind="bot" + scopeId="session:sess-unbound" -> MEMORY_SCOPE_UNRESOLVED
        const bypassSession = await rememberTool.execute(
          {
            scopeKind: "bot",
            scopeId: "session:sess-unbound",
            kind: "rule",
            title: "幻影会话绕过测试",
            body: "尝试用 session: 前缀写入幻影 bot 作用域",
          },
          unboundExec,
        );
        assert.equal(bypassSession.ok, false);
        assert.equal(bypassSession.error, "MEMORY_SCOPE_UNRESOLVED");

        // Unbound session + explicit scopeKind="bot" + scopeId="bot-fake" -> MEMORY_SCOPE_UNRESOLVED
        const bypassFakeBot = await rememberTool.execute(
          {
            scopeKind: "bot",
            scopeId: "bot-fake",
            kind: "rule",
            title: "伪造BOT绕过测试",
            body: "尝试在未绑定会话时指定任意 bot-fake",
          },
          unboundExec,
        );
        assert.equal(bypassFakeBot.ok, false);
        assert.equal(bypassFakeBot.error, "MEMORY_SCOPE_UNRESOLVED");

        // Unbound session + nonexistent project scope -> MEMORY_SCOPE_UNRESOLVED
        const bypassFakeProj = await rememberTool.execute(
          {
            scopeKind: "project",
            scopeId: "prj_nonexistent_phantom",
            kind: "rule",
            title: "伪造项目绕过测试",
            body: "尝试向未登记的伪造项目 ID 写入记忆",
          },
          unboundExec,
        );
        assert.equal(bypassFakeProj.ok, false);
        assert.equal(bypassFakeProj.error, "MEMORY_SCOPE_UNRESOLVED");

        // Bound to botA + explicit scopeKind="bot" + scopeId=botB.botId -> rejected (MEMORY_SCOPE_FORBIDDEN)
        const crossBot = await rememberTool.execute(
          {
            scopeKind: "bot",
            scopeId: botB.botId,
            kind: "rule",
            title: "跨BOT污染测试",
            body: "已绑定 botA 时严禁写入 botB 的作用域",
          },
          { callId: "call_o1_cross", agent: { id: sessA.sessionId } },
        );
        assert.equal(crossBot.ok, false);
        assert.ok(
          crossBot.error === "MEMORY_SCOPE_FORBIDDEN" || crossBot.error === "MEMORY_SCOPE_UNRESOLVED",
          `Unexpected cross-BOT error code: ${crossBot.error}`,
        );

        assert.equal(countEntries() - before, 0, "All blocked O1 remember attempts MUST write 0 rows");

        // Pure domain resolver defense-in-depth checks
        const pureSess = resolveMemoryScope({ scopeKind: "bot", scopeId: "session:sess-unbound" });
        assert.equal(pureSess.ok, false);
        assert.equal(pureSess.code, "MEMORY_SCOPE_UNRESOLVED");
        const pureUnbound = resolveMemoryScope({ scopeKind: "bot", scopeId: "bot-fake" });
        assert.equal(pureUnbound.ok, false);
        assert.equal(pureUnbound.code, "MEMORY_SCOPE_UNRESOLVED");
      } finally {
        memRo.close();
      }
    } finally {
      handle.dispose();
      safeRm(dir);
    }
  }

  // ── 10c. Y1: `migrator.ts` throws `MIGRATION_FK_DISABLE_FAILED` when called inside outer BEGIN tx ──
  {
    const dir = makeTempDir("t10-y1-migrator-fk");
    try {
      const now = "2026-12-14T00:00:00.000Z";
      const initSt = SqliteStorage.open({ dataDir: dir });
      initSt.close();

      const ctrl = openSqlite(join(dir, "control.sqlite"));
      try {
        // Downgrade control.sqlite to v5 with populated parent + child rows
        ctrl.exec("PRAGMA foreign_keys = OFF;");
        // v3.2 remote station (0015): strip additive objects/column too so a future replay order that
        // reaches 0015 after the FK-disabled 0006 guard cannot hit duplicate table/column errors.
        ctrl.exec("DROP TABLE IF EXISTS sf_station_tasks;");
        ctrl.exec("DROP TABLE IF EXISTS sf_runtime_nodes;");
      // Wave2 ADR-2 (control/0020): strip additive delegation tables before replaying migrations.
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_wakeups;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_transitions;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_state;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegation_budgets;");
      ctrl.exec("DROP TABLE IF EXISTS sf_delegations;");
        ctrl.exec("DROP INDEX IF EXISTS idx_sf_project_memberships_runtime_node;");
        try { ctrl.exec("ALTER TABLE sf_project_memberships DROP COLUMN runtime_node_id;"); } catch { /* older fixture */ }
        ctrl.exec("DROP INDEX IF EXISTS idx_sf_bots_runtime_node;");
        ctrl.exec("ALTER TABLE sf_bots DROP COLUMN runtime_node_id;");
        ctrl.exec("DROP VIEW IF EXISTS approval_history_v;");
        for (const table of ["sf_companion_capability_owner_binding","sf_companion_capability_registry","sf_companion_capability_owner_configs","sf_companion_capability_audit","sf_companion_capability_invocations","sf_companion_proposal_dismissals","sf_companion_summary_auto_policy","sf_companion_forgotten_messages","sf_companion_forget_audit","sf_companion_model_call_audit","sf_companion_capability_grants","sf_companion_capability_grant_requests","sf_companion_purge_intents","sf_companion_purge_receipts","sf_autonomy_contracts","sf_autonomy_state","sf_autonomy_candidates","sf_autonomy_proposals","sf_autonomy_audit"]) ctrl.exec(`DROP TABLE IF EXISTS ${table};`);
      for (const trigger of ["trg_sf_companion_records_not_dismissed_bi","trg_sf_companion_records_not_dismissed_bu","trg_sf_companion_records_not_forgotten_bi","trg_sf_companion_records_not_forgotten_bu","trg_sf_companion_records_validity_bi","trg_sf_companion_records_validity_bu"]) ctrl.exec(`DROP TRIGGER IF EXISTS ${trigger};`);
      try { ctrl.exec("ALTER TABLE sf_companion_records DROP COLUMN valid_until;"); } catch { /* older fixture */ }
      // Gate1 P1-1a (0025): strip additive Companion self tables + profile-id index before replay.
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_self_source_taints;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_self_suggestions;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_self_revisions;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_identity;");
        ctrl.exec("DROP INDEX IF EXISTS uq_sf_companion_profile_id;");
        // Gate1 P1-1b (0026): strip additive Companion action capability + audit tables before replay.
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_action_capability_audit;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_action_capabilities;");
        // Gate1 P1-3 (0027): strip additive Companion attempt + model-run tables before replay.
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_model_runs;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_attempts;");
        // Phase2 P2 (0028): strip additive Companion core memory tables before replay.
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_core_memory;");
        ctrl.exec("DROP TABLE IF EXISTS sf_companion_core_memory_binding;");
      // Phase2 P2 (0029): strip additive Companion thread summary tables before replay.
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_summary_candidates;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_thread_summaries;");
      ctrl.exec("DROP TABLE IF EXISTS sf_companion_thread_summary_binding;");
        ctrl.exec("DELETE FROM sf_migrations WHERE version >= 6;");
        // 0046..0051 additive objects cleanup (same strip as T1 so ALTER TABLE never reparses dangling views)
        ctrl.exec("DROP VIEW IF EXISTS approval_history_v;");
        for (const trig of ["trg_sf_approvals_outbound_consume_guard", "trg_sf_approvals_consumed_immutable", "trg_sf_approvals_bound_digest_immutable"]) {
          ctrl.exec(`DROP TRIGGER IF EXISTS ${trig};`);
        }
        ctrl.exec("DROP INDEX IF EXISTS idx_sf_approvals_outbound_bound;");
        ctrl.exec("DROP INDEX IF EXISTS idx_sf_ai_tasks_status_lease;");
        ctrl.exec("DROP INDEX IF EXISTS idx_sf_avatar_jobs_revocation_pending;");
        for (const t of ["sf_capability_execution_commands", "sf_capability_approval_tickets", "sf_delivery_claims", "sf_policy_revocation_commands", "sf_avatar_fence_sequence"]) {
          ctrl.exec(`DROP TABLE IF EXISTS ${t};`);
        }
        ctrl.exec("DELETE FROM sf_meta WHERE key = 'policy_epoch';");
        for (const col of ["consumed_at", "consumed_by_action", "bound_action_digest"]) {
          ctrl.exec(`ALTER TABLE sf_approvals DROP COLUMN ${col};`);
        }
        for (const col of ["attempts", "lease_expires_at"]) {
          ctrl.exec(`ALTER TABLE sf_ai_tasks DROP COLUMN ${col};`);
        }
        for (const [tbl, col] of [
          ["sf_avatar_endpoints", "fencing_epoch"],
          ["sf_avatar_jobs", "fencing_epoch"],
          ["sf_avatar_jobs", "review_state"],
          ["sf_avatar_jobs", "review_entered_at"],
          ["sf_avatar_jobs", "revocation_pending"],
          ["sf_avatar_bridge_grants", "revocation_pending"],
          ["sf_avatar_bridge_requests", "revocation_pending"],
        ]) {
          try { ctrl.exec(`ALTER TABLE ${tbl} DROP COLUMN ${col};`); } catch { /* optional fixture table */ }
        }
        // v2.8: same additive-migration strip as T1 so the ledger truly matches a v5 schema.
        ctrl.exec("DROP INDEX IF EXISTS idx_sf_sessions_visible;");
        ctrl.exec("ALTER TABLE sf_sessions DROP COLUMN host_blank;");
        ctrl.exec("ALTER TABLE sf_sessions DROP COLUMN host_archived;");
        ctrl.exec(`
          CREATE TABLE sf_analysis_batches_v5_y1 (
            batch_id            TEXT PRIMARY KEY,
            group_kind          TEXT NOT NULL CHECK (group_kind IN ('vault_analysis', 'corpus_triage', 'corpus_distill')),
            stage               INTEGER NOT NULL DEFAULT 1 CHECK (stage IN (1, 2)),
            cursor_start        INTEGER NOT NULL DEFAULT 0,
            cursor_end          INTEGER NOT NULL DEFAULT 0,
            item_count          INTEGER NOT NULL DEFAULT 0,
            status              TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
            analyst_session_uid TEXT,
            kept_count          INTEGER NOT NULL DEFAULT 0,
            junk_count          INTEGER NOT NULL DEFAULT 0,
            proposals_created   INTEGER NOT NULL DEFAULT 0,
            summary_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
          );
          DROP TABLE sf_analysis_batches;
          ALTER TABLE sf_analysis_batches_v5_y1 RENAME TO sf_analysis_batches;
        `);
        ctrl.exec("PRAGMA foreign_keys = ON;");
        ctrl
          .prepare(
            `INSERT INTO sf_analysis_batches
             (batch_id, group_kind, stage, cursor_start, cursor_end, item_count, status, created_at, updated_at)
             VALUES ('anb_y1_1', 'corpus_triage', 1, 0, 5, 1, 'done', ?, ?)`,
          )
          .run(now, now);
        ctrl
          .prepare(
            `INSERT INTO sf_analysis_batch_items (batch_id, item_key, segment_id, status, updated_at)
             VALUES ('anb_y1_1', 'seg:901', 901, 'done', ?)`,
          )
          .run(now);

        // Outer BEGIN causes SQLite to silently ignore `PRAGMA foreign_keys = OFF;` -> migrator MUST abort!
        ctrl.exec("BEGIN");
        assert.throws(
          () => ensureMigrations(ctrl, "control"),
          /MIGRATION_FK_DISABLE_FAILED/,
          "ensureMigrations inside outer BEGIN tx MUST throw MIGRATION_FK_DISABLE_FAILED",
        );
        ctrl.exec("ROLLBACK");

        // Child row MUST remain intact and v6 MUST NOT be marked applied
        const childStill = Number(
          ctrl.prepare("SELECT count(*) AS n FROM sf_analysis_batch_items WHERE batch_id = 'anb_y1_1'").get().n,
        );
        assert.equal(childStill, 1, "Child row must survive aborted outer-tx migration without cascade deletion");
        const v6Row = ctrl.prepare("SELECT version FROM sf_migrations WHERE version = 6").get();
        assert.equal(v6Row, undefined, "v6 migration must not be recorded after FK disable failure");
      } finally {
        ctrl.close();
      }
    } finally {
      safeRm(dir);
    }
  }

  // ── 10d. Y2: Zero runtime circular imports between m1-governance-store.ts and m1-projects-store.ts ──
  {
    const govSrc = readFileSync(join(PLUGIN_DIR, "src", "storage", "m1-governance-store.ts"), "utf8");
    const projSrc = readFileSync(join(PLUGIN_DIR, "src", "storage", "m1-projects-store.ts"), "utf8");
    assert.equal(
      /^\s*import\s+(?!type\b)[^;\n]*from\s+["']\.\/m1-projects-store\.ts["']/m.test(govSrc),
      false,
      "m1-governance-store.ts must have zero runtime imports from m1-projects-store.ts",
    );
    assert.equal(
      /from\s+["']\.\/m1-governance-store\.ts["']/.test(projSrc),
      false,
      "m1-projects-store.ts must not import m1-governance-store.ts",
    );
  }

  // ── 10e. Y3: `parseVaultMarkdown` excludes 4-space & Tab indented code block `#tag` while keeping body `#real-tag` ──
  {
    const md = [
      "# 缩进代码块标签测试",
      "",
      "    #ignored-indent-tag",
      "    const x = 1; // #also-ignored-indent",
      "\t#ignored-tab-tag",
      "",
      "这是正文中的 #real-tag 标签。",
    ].join("\n");
    const parsed = parseVaultMarkdown("notes/indent-test.md", md);
    const tags = parsed.extractedTags.map((t) => t.tag);
    assert.deepEqual(tags, ["real-tag"], `Expected only ['real-tag'], got ${JSON.stringify(tags)}`);
  }

  // ── 10f. Blind Review R2 ORANGE 1: unauthenticated `GET /search?caller=ai` MUST return 403 OWNER_REQUIRED with 0 DB writes ──
  {
    const dir = makeTempDir("t10-r2-search-caller-ai");
    const st = SqliteStorage.open({ dataDir: dir });
    const engine = new SuperfishEngine(st);
    try {
      const bot = engine.createBot({ name: "R2搜索防写盘BOT" }, "owner").data;
      const memRes = engine.writeMemory({
        scopeKind: "bot",
        scopeId: bot.botId,
        botId: bot.botId,
        kind: "rule",
        title: "R2未认证搜索探针锚点规则",
        body: "验证未认证 GET /search?caller=ai 被 403 拦截且零写入 mem_access。",
        createdByKind: "bot",
        createdById: bot.botId,
      });
      assert.equal(memRes.ok, true);
      const memId = memRes.data.entry.entryId;

      const strictHandler = createPanelRequestHandler({
        engine,
        ctx: { get: () => undefined },
        prefix: "/superfish/api",
        allowUnauthenticatedLocalOwner: false,
      });

      const countMemAccess = () => Number(st.memoryDb.prepare("SELECT count(*) AS n FROM mem_access").get().n);
      const countCorpusAccess = () =>
        Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_access_log").get().n);

      const memAccessBefore = countMemAccess();
      const corpusAccessBefore = countCorpusAccess();

      // Unauthenticated (peer=undefined, allowUnauthenticatedLocalOwner=false) GET /search?caller=ai -> 403 OWNER_REQUIRED & 0 DB writes
      const aiSearchUnauth = await callApi(
        strictHandler,
        "GET",
        `/superfish/api/search?q=${encodeURIComponent("R2未认证搜索探针锚点")}&caller=ai`,
        undefined,
        undefined,
      );
      assert.equal(aiSearchUnauth.statusCode, 403, `Expected 403 on unauth GET /search?caller=ai, got ${aiSearchUnauth.statusCode}`);
      assert.equal(aiSearchUnauth.json.ok, false);
      assert.equal(aiSearchUnauth.json.error?.code, "OWNER_REQUIRED");
      assert.equal(countMemAccess() - memAccessBefore, 0, "Unauth GET /search?caller=ai MUST insert 0 mem_access rows");
      assert.equal(countCorpusAccess() - corpusAccessBefore, 0, "Unauth GET /search?caller=ai MUST insert 0 sf_corpus_access_log rows");

      // Unauthenticated GET /search?caller=human -> 200 OK, returns matching memory (anti-false-green), still 0 mem_access writes
      const humanSearch = await callApi(
        strictHandler,
        "GET",
        `/superfish/api/search?q=${encodeURIComponent("R2未认证搜索探针锚点")}&caller=human`,
        undefined,
        undefined,
      );
      assert.equal(humanSearch.statusCode, 200, `Expected 200 on GET /search?caller=human, got ${humanSearch.statusCode}`);
      assert.equal(humanSearch.json.ok, true);
      assert.ok(
        humanSearch.json.data.hits.some((h) => h.id === memId),
        "GET /search?caller=human must return matching memory (anti-false-green)",
      );
      assert.equal(countMemAccess() - memAccessBefore, 0, "GET /search?caller=human MUST insert 0 mem_access rows");
      assert.equal(countCorpusAccess() - corpusAccessBefore, 0, "GET /search?caller=human MUST insert 0 sf_corpus_access_log rows");

      // Authenticated OWNER_PEER GET /search?caller=ai -> 200 OK
      const aiSearchOwner = await callApi(
        strictHandler,
        "GET",
        `/superfish/api/search?q=${encodeURIComponent("R2未认证搜索探针锚点")}&caller=ai`,
        undefined,
        OWNER_PEER,
      );
      assert.equal(aiSearchOwner.statusCode, 200);
      assert.equal(aiSearchOwner.json.ok, true);
      assert.ok(aiSearchOwner.json.data.hits.some((h) => h.id === memId));
    } finally {
      engine.close();
      safeRm(dir);
    }
  }

  // ── 10g. v2.9: `superfish_remember` blocks phantom `role` scope & turns a real functionId role write into a mem_admissions proposal ──
  {
    const dir = makeTempDir("t10-r2-remember-role-scope");
    const host = createMockHost();
    const handle = applyForTest(host.ctx, { dataDir: dir, allowUnauthenticatedLocalOwner: false });
    try {
      const { engine } = handle;
      const rememberTool = host.registeredTools.get("superfish_remember");
      assert.ok(rememberTool, "superfish_remember must be registered");

      const botA = engine.createBot({ name: "R2角色护栏BOT" }, "owner").data;
      const sessA = engine.upsertSession({
        host: "dsh",
        sessionId: "host-sess-r2-role-a",
        botId: botA.botId,
        status: "active",
      }).data;
      const realFn = engine.createFunction(
        { slug: "r2-role-guard-fn", name: "R2角色护栏职能", summary: "验证合法 role 作用域记忆写入", status: "published" },
        "owner",
      ).data;

      const memRo = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
      const countEntries = () => Number(memRo.prepare("SELECT count(*) AS n FROM mem_entries").get().n);
      try {
        const before = countEntries();
        const unboundExec = { callId: "call_r2_role_unbound", agent: { id: "sess-r2-role-unbound" } };
        const boundExec = { callId: "call_r2_role_bound", agent: { id: sessA.sessionId } };

        // 1. Unbound BOT + phantom role -> MEMORY_SCOPE_UNRESOLVED & 0 rows
        const unboundPhantom = await rememberTool.execute(
          {
            scopeKind: "role",
            scopeId: "role-phantom",
            kind: "rule",
            title: "未绑定会话幻影角色写入测试",
            body: "未绑定 BOT 严禁写入幻影 role 作用域",
          },
          unboundExec,
        );
        assert.equal(unboundPhantom.ok, false);
        assert.equal(unboundPhantom.error, "MEMORY_SCOPE_UNRESOLVED");
        assert.equal(countEntries() - before, 0, "Unbound phantom role write MUST insert 0 rows");

        // 2. Unbound BOT + even real functionId -> MEMORY_SCOPE_UNRESOLVED & 0 rows
        const unboundRealFn = await rememberTool.execute(
          {
            scopeKind: "role",
            scopeId: realFn.functionId,
            kind: "rule",
            title: "未绑定会话真实职能写入测试",
            body: "未绑定 BOT 即使传真实 functionId 也必须被拦截",
          },
          unboundExec,
        );
        assert.equal(unboundRealFn.ok, false);
        assert.equal(unboundRealFn.error, "MEMORY_SCOPE_UNRESOLVED");
        assert.equal(countEntries() - before, 0, "Unbound real functionId role write MUST insert 0 rows");

        // 3. Bound BOT + nonexistent functionId -> MEMORY_SCOPE_UNRESOLVED & 0 rows
        const boundMissingFn = await rememberTool.execute(
          {
            scopeKind: "role",
            scopeId: "fn_nonexistent",
            kind: "rule",
            title: "已绑定会话不存在职能写入测试",
            body: "传入未登记的 fn_nonexistent 必须被拦截",
          },
          boundExec,
        );
        assert.equal(boundMissingFn.ok, false);
        assert.equal(boundMissingFn.error, "MEMORY_SCOPE_UNRESOLVED");
        assert.equal(countEntries() - before, 0, "Bound nonexistent functionId write MUST insert 0 rows");

        // 4. Bound BOT + session:-prefixed role scopeId -> MEMORY_SCOPE_UNRESOLVED & 0 rows
        const boundSessionPrefix = await rememberTool.execute(
          {
            scopeKind: "role",
            scopeId: "session:fake-role",
            kind: "rule",
            title: "已绑定会话伪造 session 前缀角色测试",
            body: "严禁以 session: 前缀充当 role scopeId",
          },
          boundExec,
        );
        assert.equal(boundSessionPrefix.ok, false);
        assert.equal(boundSessionPrefix.error, "MEMORY_SCOPE_UNRESOLVED");
        assert.equal(countEntries() - before, 0, "Bound session:-prefixed role write MUST insert 0 rows");

        // 5. Bound BOT + real registered functionId -> succeeds as a pending admission proposal
        // (v2.9 shared-domain boundary: role writes never land in active mem_entries directly).
        const boundRealOk = await rememberTool.execute(
          {
            scopeKind: "role",
            scopeId: realFn.functionId,
            kind: "rule",
            title: "合法职能作用域记忆写入测试",
            body: "已绑定真实 BOT 且传入真实已登记的 functionId 时允许正常写入 role 记忆。",
          },
          boundExec,
        );
        assert.equal(boundRealOk.ok, true, `Expected valid role proposal to succeed, got ${JSON.stringify(boundRealOk)}`);
        assert.equal(boundRealOk.status, "proposed", "role remember must return status='proposed' (待拍板准入)");
        assert.ok(typeof boundRealOk.proposalId === "string" && boundRealOk.proposalId.startsWith("adm"), "role remember must return a mem_admissions proposalId");
        assert.equal(boundRealOk.scopeKind, "role");
        assert.equal(boundRealOk.scopeId, realFn.functionId);
        assert.equal(countEntries() - before, 0, "Valid role remember MUST NOT insert active mem_entries rows before human adoption");
        const proposalRow = memRo
          .prepare("SELECT proposal_id, scope_id, proposed_by, status FROM mem_admissions WHERE proposal_id = ?")
          .get(boundRealOk.proposalId);
        assert.ok(proposalRow, "role remember must create a mem_admissions proposal row");
        assert.equal(proposalRow.scope_id, realFn.functionId);
        assert.equal(proposalRow.proposed_by, `bot:${botA.botId}`);
        assert.equal(proposalRow.status, "proposed");
      } finally {
        memRo.close();
      }
    } finally {
      handle.dispose();
      safeRm(dir);
    }
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-phase-c-cognition] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
