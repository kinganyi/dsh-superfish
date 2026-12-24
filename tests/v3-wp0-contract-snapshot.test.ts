import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as barrel from "../src/domain/api-contract/index.ts";
import * as artifacts from "../src/domain/api-contract/contract-artifacts.ts";
import * as bots from "../src/domain/api-contract/contract-bots.ts";
import * as capabilities from "../src/domain/api-contract/contract-capabilities.ts";
import * as forward from "../src/domain/api-contract/contract-forward.ts";
import * as onboarding from "../src/domain/api-contract/contract-onboarding.ts";
import * as oneself from "../src/domain/api-contract/contract-oneself.ts";
import * as orchestration from "../src/domain/api-contract/contract-orchestration.ts";
import * as storage from "../src/domain/api-contract/contract-storage.ts";
import * as truth from "../src/domain/api-contract/contract-truth.ts";
import * as vaultStudy from "../src/domain/api-contract/contract-vault-study.ts";
import * as routesCache from "../src/domain/api-contract/routes-cache-map.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT_DIR_REL = "src/domain/api-contract";
const CONTRACT_DIR = join(REPO_ROOT, CONTRACT_DIR_REL);
const BASELINE_PATH = join(CONTRACT_DIR, "contract-baseline.json");

const DOMAIN_TS_FILES = [
  "contract-artifacts.ts",
  "contract-bots.ts",
  "contract-capabilities.ts",
  "contract-forward.ts",
  "contract-onboarding.ts",
  "contract-oneself.ts",
  "contract-orchestration.ts",
  "contract-storage.ts",
  "contract-truth.ts",
  "contract-vault-study.ts",
  "routes-cache-map.ts",
] as const;

const EXPECTED_BASELINE_KEYS = [
  ...DOMAIN_TS_FILES.map((name) => `${CONTRACT_DIR_REL}/${name}`),
  `${CONTRACT_DIR_REL}/index.ts`,
].sort();

const EXPECTED_DIR_ENTRIES = [
  ...DOMAIN_TS_FILES,
  "contract-baseline.json",
  "index.ts",
].sort();

const PLAN_DOC_NAMES = {
  "00": "00-产品定位与三层空间拓扑总纲.md",
  "01": "01-总体架构、统一真相与P0安全底座.md",
  "02": "02-核心产品域详细设计.md",
  "03": "03-宿主槽位与前端工程设计.md",
  "04": "04-执行规划-工作包DAG与人周重估与3样板.md",
} as const;

/**
 * Locate authoritative planning docs without hardcoding machine-specific path strings.
 * Preferred override: env `SF3_PLAN_DOC_DIR` (or `SF3_PLAN_DIR` containing `02-规划正文`).
 * Default derives candidate from repo drive root + segment parts and skips cleanly if absent.
 */
function resolvePlanBodyDir(): string | null {
  const fileName = PLAN_DOC_NAMES["01"];
  const candidates: string[] = [];
  if (typeof process.env.SF3_PLAN_DOC_DIR === "string" && process.env.SF3_PLAN_DOC_DIR.length > 0) {
    candidates.push(process.env.SF3_PLAN_DOC_DIR);
  }
  if (typeof process.env.SF3_PLAN_DIR === "string" && process.env.SF3_PLAN_DIR.length > 0) {
    candidates.push(join(process.env.SF3_PLAN_DIR, "02-规划正文"));
  }
  const driveRoot = resolve(REPO_ROOT, "/");
  const workspaceLabel = ["superfish", "工作区"].join("-");
  candidates.push(join(driveRoot, "app", "DSH-Home", "workspace", workspaceLabel, "outputs", "产品化重构与执行规划-20261224", "02-规划正文"));
  for (const dir of candidates) {
    if (existsSync(join(dir, fileName))) return dir;
  }
  return null;
}

const PLAN_BODY_DIR = resolvePlanBodyDir();

function readPlanDoc(key: keyof typeof PLAN_DOC_NAMES): string | null {
  if (PLAN_BODY_DIR === null) return null;
  const full = join(PLAN_BODY_DIR, PLAN_DOC_NAMES[key]);
  if (!existsSync(full)) return null;
  return readFileSync(full, "utf8").replace(/\r\n/g, "\n");
}

function readOptionalAbsoluteFile(candidate: string): string | null {
  return existsSync(candidate) ? readFileSync(candidate, "utf8").replace(/\r\n/g, "\n") : null;
}

function sha256LfHex(content: string): string {
  const norm = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return createHash("sha256").update(Buffer.from(norm, "utf8")).digest("hex");
}

/** Extract a single CREATE TABLE DDL statement (balanced parentheses, single-quote aware). */
function extractCreateTableBlock(sqlText: string, tableName: string): string | null {
  const norm = sqlText.replace(/\r\n/g, "\n");
  const re = new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${tableName}\\b\\s*\\(`, "i");
  const m = re.exec(norm);
  if (!m) return null;
  const openIdx = norm.indexOf("(", m.index);
  return sliceBalancedParens(norm, openIdx);
}

function sliceBalancedParens(text: string, openIdx: number): string | null {
  if (openIdx < 0 || text[openIdx] !== "(") return null;
  let depth = 0;
  let inStr = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1;
        } else {
          inStr = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inStr = true;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return null;
}

/** Extract exact ordered string list inside `<column> IN ('a','b',...)` within a DDL snippet. */
function extractColumnCheckValues(tableDdl: string | null, column: string): string[] | null {
  if (tableDdl === null) return null;
  const norm = tableDdl.replace(/\r\n/g, "\n");
  const re = new RegExp(`\\b${column}\\b\\s+TEXT[\\s\\S]{0,240}?\\bCHECK\\s*\\(`, "i");
  const m = re.exec(norm);
  if (!m) return null;
  const checkOpen = norm.indexOf("(", m.index + m[0].lastIndexOf("CHECK"));
  const checkBody = sliceBalancedParens(norm, checkOpen);
  if (checkBody === null) return null;
  const inRe = new RegExp(`\\b${column}\\b\\s+IN\\s*\\(`, "i");
  const inMatch = inRe.exec(checkBody);
  if (!inMatch) return null;
  const inOpen = checkBody.indexOf("(", inMatch.index);
  const listBody = sliceBalancedParens(checkBody, inOpen);
  if (listBody === null) return null;
  return [...listBody.matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

interface BaselineJsonShape {
  schemaVersion: number;
  frozenAt: string;
  baseCommit: string;
  canonicalization: string;
  files: Record<string, string>;
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as BaselineJsonShape;

describe("v3-wp0 Phase 0 contract v1 baseline snapshot", () => {
  it("contract-baseline.json has exact schemaVersion/canonicalization metadata and 12 sorted file keys", () => {
    expect(baseline.schemaVersion).toBe(1);
    expect(baseline.canonicalization).toBe("LF-normalized-utf8");
    expect(typeof baseline.frozenAt).toBe("string");
    expect(Number.isNaN(Date.parse(baseline.frozenAt))).toBe(false);
    expect(baseline.baseCommit).toMatch(/^[0-9a-f]{7,40}$/);
    expect(Object.keys(baseline.files)).toEqual(EXPECTED_BASELINE_KEYS);
    expect(Object.keys(baseline.files).length).toBe(12);
  });

  it("directory holds exactly the 12 baseline .ts files plus contract-baseline.json (13 entries, PM ruling B)", () => {
    const entries = readdirSync(CONTRACT_DIR).sort();
    expect(entries).toEqual(EXPECTED_DIR_ENTRIES);
  });

  it("every frozen .ts file sha256 (LF-normalized UTF-8 bytes) matches baseline exactly", () => {
    for (const [rel, expectedSha] of Object.entries(baseline.files)) {
      const raw = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(sha256LfHex(raw), rel).toBe(expectedSha);
    }
  });

  it("aggregate index.ts re-exports every runtime export of all 11 domain contract modules by identity", () => {
    const domainModules: Array<[string, Record<string, unknown>]> = [
      ["contract-artifacts", artifacts],
      ["contract-bots", bots],
      ["contract-capabilities", capabilities],
      ["contract-forward", forward],
      ["contract-onboarding", onboarding],
      ["contract-oneself", oneself],
      ["contract-orchestration", orchestration],
      ["contract-storage", storage],
      ["contract-truth", truth],
      ["contract-vault-study", vaultStudy],
      ["routes-cache-map", routesCache],
    ];
    const barrelRecord = barrel as unknown as Record<string, unknown>;
    for (const [modName, mod] of domainModules) {
      const runtimeKeys = Object.keys(mod);
      expect(runtimeKeys.length).toBeGreaterThan(5);
      for (const key of runtimeKeys) {
        expect(Object.prototype.hasOwnProperty.call(barrelRecord, key), `${modName} export ${key} missing in index.ts`).toBe(true);
        expect(barrelRecord[key], `${modName} export ${key} identity mismatch`).toBe(mod[key]);
      }
    }
  });
});

describe("v3-wp0 core closed-set enums (exact element and order assertions)", () => {
  it("Placement six-level chain and related placement closed sets", () => {
    expect(orchestration.PLACEMENT_LAYERS).toEqual([
      "task_override",
      "session",
      "membership",
      "stream",
      "bot_preference",
      "system_default",
    ]);
    expect(orchestration.PLACEMENT_TARGET_KINDS).toEqual([
      "session",
      "membership",
      "stream",
      "bot_preference",
      "system_default",
    ]);
    expect(orchestration.PLACEMENT_LOCK_MODES).toEqual(["inherit", "keep", "fixed"]);
    expect(orchestration.PLACEMENT_CREDENTIAL_OWNERS).toEqual(["target_device", "central_bridge"]);
  });

  it("runtimeKind effective set (4) vs DDL column CHECK set (5 incl inherit)", () => {
    expect(orchestration.RUNTIME_KINDS).toEqual([
      "local_dsh",
      "remote_dsh_worker",
      "external_subagent",
      "external_cli",
    ]);
    expect(orchestration.PLACEMENT_RUNTIME_KIND_COLUMN_VALUES).toEqual([
      "inherit",
      "local_dsh",
      "remote_dsh_worker",
      "external_subagent",
      "external_cli",
    ]);
  });

  it("ownerMode closed set", () => {
    expect(oneself.OWNER_MODES).toEqual(["owner_assigned", "delegated_bot", "autonomous_policy"]);
  });

  it("sf_capability_approval_tickets close_reason and related ticket CHECK sets", () => {
    expect(capabilities.APPROVAL_TICKET_CLOSE_REASONS).toEqual([
      "CONSUMED",
      "OWNER_DENIED",
      "OWNER_CANCELLED",
      "REQUEST_ABORTED",
      "APPROVAL_TIMEOUT",
    ]);
    expect(capabilities.CAPABILITY_TICKET_CLOSE_REASONS).toBe(capabilities.APPROVAL_TICKET_CLOSE_REASONS);
    expect(capabilities.APPROVAL_TICKET_STATUSES).toEqual(["pending", "consumed", "denied", "cancelled", "expired"]);
    expect(capabilities.APPROVAL_TICKET_DECISIONS).toEqual(["allow", "deny"]);
    expect(capabilities.APPROVAL_CLOSED_BY_KINDS).toEqual(["human", "runtime"]);
    expect(capabilities.CAPABILITY_RISK_CLASSES).toEqual(["read", "write", "egress", "execute", "destructive"]);
    expect(capabilities.EXECUTION_COMMAND_STATES).toEqual(["queued", "running", "succeeded", "failed"]);
    expect(capabilities.PDP_DECISION_KINDS).toEqual(["allow_policy", "ask_owner", "deny"]);
  });

  it("lease liveness tri-state, unknown reasons and recovery review_state closed sets", () => {
    expect(orchestration.LEASE_LIVENESS_STATES).toEqual(["alive", "dead", "unknown"]);
    expect(orchestration.PROCESS_UNKNOWN_REASONS).toEqual(["timeout", "query_error", "bad_pid", "parse_error"]);
    expect(orchestration.LEASE_REVIEW_STATES).toEqual(["indeterminate_review", "abandoned_quarantined"]);
  });

  it("honest delivery stage and sf_delivery_claims state closed sets", () => {
    expect(orchestration.DELIVERY_STAGES).toEqual(["queued", "host_queued", "processing", "acknowledged"]);
    expect(orchestration.DELIVERY_CLAIM_STATES).toEqual(["claimed", "running", "accepted", "delivered", "failed"]);
    expect(orchestration.DELIVERY_STAGE_HINTS_ZH).toEqual({
      queued: "已写入投递队列",
      host_queued: "已递交宿主会话队列",
      processing: "对方已开始处理",
      acknowledged: "已回执",
    });
  });

  it("truth visibility and truth object closed sets", () => {
    expect(truth.TRUTH_VISIBILITY_SCOPES).toEqual(["owner_only", "self_and_owner", "scoped", "shared"]);
    expect(truth.TRUTH_KINDS).toEqual(["knowledge_doc", "memory", "core_memory", "self_profile"]);
    expect(truth.TRUTH_LIFECYCLES).toEqual(["proposed", "active", "superseded", "stale", "forgotten", "trashed"]);
    expect(truth.TRUTH_SCOPE_KINDS).toEqual(["project", "bot", "stream"]);
    expect(truth.TRUTH_SURFACE_SPACES).toEqual(["L-A", "L-B", "L-C"]);
    expect(truth.TRUTH_VIEWER_KINDS).toEqual(["human_owner", "self", "bot", "external_agent"]);
    expect(truth.TRUTH_SOURCE_REF_STATUSES).toEqual(["ok", "changed", "missing", "forgotten", "unresolved"]);
    expect(truth.TRUTH_SOURCE_REF_KINDS).toEqual([
      "corpus_segment",
      "session_event",
      "vault_doc_version",
      "artifact_version",
      "truth_version",
      "file_path",
      "url",
      "conversation_thread",
    ]);
  });

  it("artifact lifecycle and related D1 closed sets", () => {
    expect(artifacts.ARTIFACT_LIFECYCLES).toEqual(["active", "archived", "trashed"]);
    expect(artifacts.ARTIFACT_KINDS).toEqual([
      "markdown",
      "text",
      "code",
      "image",
      "video",
      "audio",
      "pdf",
      "spreadsheet",
      "document",
      "archive",
      "link",
      "other",
    ]);
    expect(artifacts.ARTIFACT_ORIGIN_KINDS).toEqual([
      "presented",
      "produced",
      "kr_submission",
      "manual",
      "vault_save",
      "external_link",
    ]);
    expect(artifacts.ARTIFACT_ANNOTATION_STATUSES).toEqual(["open", "addressed", "resolved", "archived"]);
    expect(artifacts.PROJECT_MATERIAL_LIFECYCLES).toEqual(["active", "trashed"]);
  });

  it("One Self turn / origin_surface, directory picker, forward, storage, bot and onboarding closed sets", () => {
    expect(oneself.ONE_SELF_TURN_STATES).toEqual([
      "queued",
      "running_model",
      "awaiting_owner",
      "executing_tool",
      "completed",
      "failed",
      "cancelled",
    ]);
    expect(oneself.ONE_SELF_ORIGIN_SURFACES).toEqual(["home", "overlay_pet", "side_tab", "quick_modal", "external"]);
    expect(storage.DIRECTORY_PICKER_MODES).toEqual(["official", "allowlist_tree"]);
    expect(onboarding.ONBOARDING_DIRECTORY_PICKER_MODES).toEqual(["official", "allowlist_tree"]);
    expect(forward.FORWARD_TARGET_KINDS).toEqual(["steering_room", "dsh_session", "external_card"]);
    expect(forward.FORWARD_DELIVERY_MODES).toEqual(["room_send", "draft_only", "send_now", "external_bridge", "copy_card"]);
    expect(forward.FORWARD_RECORD_STATUSES).toEqual(["drafted", "sent", "failed"]);
    expect(forward.FORWARD_SOURCE_LOCATOR_TYPES).toEqual(["message", "turn", "text_selection", "artifact"]);

    expect(onboarding.SCAN_GRANT_STATUSES).toEqual(["active", "revoked", "expired"]);
    expect(onboarding.ONBOARDING_RUN_KINDS).toEqual(["project_scan", "folder_ingest"]);
    expect(onboarding.ONBOARDING_RUN_STATUSES).toEqual([
      "granted",
      "scanning",
      "scanned",
      "generating",
      "preview",
      "awaiting_review",
      "confirming",
      "confirmed",
      "partially_failed",
      "paused",
      "cancelled",
      "rolled_back",
      "failed",
    ]);
    expect(onboarding.ONBOARDING_ITEM_STATUSES).toEqual([
      "pending",
      "reading",
      "extracting",
      "extracted",
      "skipped",
      "failed",
      "parked",
      "imported",
      "adopted",
      "rolled_back",
    ]);
    expect(onboarding.KR_PROPOSED_BY_KINDS).toEqual(["bot", "human", "panel"]);
    expect(onboarding.ONBOARDING_MEMORY_CANDIDATE_KINDS).toEqual(["rule", "lesson", "procedure", "preference"]);
    expect(onboarding.ONBOARDING_MEMORY_SCOPE_SUGGESTIONS).toEqual(["project", "general"]);

    expect(bots.BOT_STATUSES).toEqual(["active", "paused", "retired"]);
    expect(bots.BOT_KINDS).toEqual(["agent", "tool_carrier"]);
    expect(bots.BOT_SCOPE_KINDS).toEqual(["project", "org"]);
    expect(bots.FUNCTION_LEVELS).toEqual(["L1", "L2", "L3"]);
    expect(bots.FUNCTION_STATUSES).toEqual(["draft", "review", "published", "blocked", "deprecated", "retired"]);
    expect(bots.FUNCTION_REVISION_STATUSES).toEqual([
      "draft",
      "proposed",
      "admitted",
      "published",
      "superseded",
      "rolled_back",
      "rejected",
      "withdrawn",
    ]);
    expect(bots.BOT_PROVISION_ROLES).toEqual(["worker", "leader", "pm"]);
    expect(bots.BOT_PROVISION_RUN_STATUSES).toEqual(["running", "succeeded", "partial_failed"]);
    expect(bots.BOT_SKILL_RESOLUTIONS).toEqual(["session", "flagship_fallback", "none"]);

    expect(storage.STORAGE_BINDING_ROLES).toEqual([
      "external_vault",
      "workspace_root",
      "artifact_source",
      "backup_target",
      "mirror_source",
    ]);
    expect(storage.STORAGE_BINDING_HEALTHS).toEqual(["online", "missing", "readonly", "degraded"]);
    expect(storage.STORAGE_WRITE_POLICIES).toEqual(["read_index", "managed_write"]);
    expect(storage.STORAGE_BOOTSTRAP_PHASES).toEqual(["boot_unverified", "committed", "normal"]);
    expect(storage.STORAGE_MIGRATION_PHASES).toEqual(["planned", "copying", "verifying", "switching", "completed"]);
    expect(vaultStudy.VAULT_IMPORT_SOURCE_KINDS).toEqual(["feishu", "markdown", "folder", "ai_ingest"]);
    expect(vaultStudy.ONBOARDING_VAULT_SOURCE_KINDS).toEqual(["folder", "ai_ingest"]);

    const expectedSecIds = Array.from({ length: 15 }, (_, i) => `SEC-T${String(i + 1).padStart(2, "0")}`);
    expect(capabilities.SEC_GATE_CASE_IDS).toEqual(expectedSecIds);
    expect(capabilities.P0_SECURITY_ITEM_IDS.length).toBe(14);
  });
});

describe("v3-wp0 three-way reconciliation: contract vs planning docs vs SQL DDL / .sql.draft", () => {
  it("shipped migration SQL CHECK sets always match contract closed sets (in-repo, non-skippable)", () => {
    const controlMigDir = join(REPO_ROOT, "src/storage/migrations/control");
    const memoryMigDir = join(REPO_ROOT, "src/storage/migrations/memory");
    const readMig = (dir: string, prefix: string): string => {
      const file = readdirSync(dir).find((n) => n.startsWith(prefix) && n.endsWith(".sql"));
      expect(file, `migration starting with ${prefix} must exist`).toBeDefined();
      return readFileSync(join(dir, file as string), "utf8").replace(/\r\n/g, "\n");
    };

    const m0001Control = readMig(controlMigDir, "0001_");
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_bots"), "status")).toEqual(bots.BOT_STATUSES);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_bots"), "scope_kind")).toEqual(bots.BOT_SCOPE_KINDS);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_functions"), "status")).toEqual(bots.FUNCTION_STATUSES);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_functions"), "level")).toEqual(bots.FUNCTION_LEVELS);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_function_revisions"), "status")).toEqual(bots.FUNCTION_REVISION_STATUSES);

    const m0021 = readMig(controlMigDir, "0021_");
    expect(extractColumnCheckValues(m0021, "kind")).toEqual(bots.BOT_KINDS);

    const m0013 = readMig(controlMigDir, "0013_");
    expect(extractColumnCheckValues(extractCreateTableBlock(m0013, "sf_kr_proposals") ?? m0013, "proposed_by_kind")).toEqual(
      onboarding.KR_PROPOSED_BY_KINDS,
    );

    const m0043 = readMig(controlMigDir, "0043_");
    const legacyCloseReasons = extractColumnCheckValues(extractCreateTableBlock(m0043, "sf_companion_capability_grant_requests"), "close_reason");
    expect(legacyCloseReasons).toEqual(["OWNER_DENIED", "OWNER_CANCELLED", "REQUEST_EXPIRED", "GRANT_EXPIRED_UNUSED", "OWNER_GRANT_CONSUMED"]);
    expect(legacyCloseReasons).not.toEqual(capabilities.APPROVAL_TICKET_CLOSE_REASONS);

    const m0023 = readMig(controlMigDir, "0023_");
    const jobStatuses = extractColumnCheckValues(extractCreateTableBlock(m0023, "sf_avatar_jobs"), "status");
    expect(jobStatuses).toContain("indeterminate");
    for (const reviewState of orchestration.LEASE_REVIEW_STATES) {
      expect(jobStatuses).not.toContain(reviewState);
    }

    const m0002 = readMig(controlMigDir, "0002_");
    const metaBlock = extractCreateTableBlock(m0002, "sf_vault_doc_meta");
    expect(metaBlock).not.toBeNull();
    expect(vaultStudy.VAULT_DOC_META_DATABASE).toBe("control");
    for (const col of vaultStudy.VAULT_DOC_META_CURRENT_COLUMNS) {
      expect(metaBlock as string).toContain(col);
    }
    expect(metaBlock as string).not.toContain("content_sha256");
    expect(vaultStudy.VAULT_DOC_META_CURRENT_COLUMNS).toEqual(["doc_id", "category", "summary", "analyzed_batch_id", "updated_at"]);

    const m0001Memory = readMig(memoryMigDir, "0001_");
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Memory, "vault_import_batches"), "source_kind")).toEqual(
      vaultStudy.VAULT_IMPORT_SOURCE_KINDS,
    );
  });

  it("planning doc 01 SQL DDL blocks reconcile with ticket, truth, catalog, placement and One Self sets (exists-gated)", () => {
    const doc01 = readPlanDoc("01");
    if (doc01 === null) {
      // Existence skip for machines without the external planning workspace.
      expect(PLAN_BODY_DIR).toBeNull();
      return;
    }
    expect(PLAN_BODY_DIR).not.toBeNull();

    const ticket = extractCreateTableBlock(doc01, "sf_capability_approval_tickets");
    expect(extractColumnCheckValues(ticket, "risk_class")).toEqual(capabilities.CAPABILITY_RISK_CLASSES);
    expect(extractColumnCheckValues(ticket, "status")).toEqual(capabilities.APPROVAL_TICKET_STATUSES);
    expect(extractColumnCheckValues(ticket, "decision")).toEqual(capabilities.APPROVAL_TICKET_DECISIONS);
    expect(extractColumnCheckValues(ticket, "close_reason")).toEqual(capabilities.APPROVAL_TICKET_CLOSE_REASONS);
    expect(extractColumnCheckValues(ticket, "closed_by_kind")).toEqual(capabilities.APPROVAL_CLOSED_BY_KINDS);

    const execCmd = extractCreateTableBlock(doc01, "sf_capability_execution_commands");
    expect(extractColumnCheckValues(execCmd, "state")).toEqual(capabilities.EXECUTION_COMMAND_STATES);

    const truthObj = extractCreateTableBlock(doc01, "truth_objects");
    expect(extractColumnCheckValues(truthObj, "kind")).toEqual(truth.TRUTH_KINDS);
    expect(extractColumnCheckValues(truthObj, "visibility_scope")).toEqual(truth.TRUTH_VISIBILITY_SCOPES);
    expect(extractColumnCheckValues(truthObj, "lifecycle")).toEqual(truth.TRUTH_LIFECYCLES);

    const tsr = extractCreateTableBlock(doc01, "truth_source_refs");
    expect(extractColumnCheckValues(tsr, "ref_kind")).toEqual(truth.TRUTH_SOURCE_REF_KINDS);
    expect(extractColumnCheckValues(tsr, "status")).toEqual(truth.TRUTH_SOURCE_REF_STATUSES);

    const catalog = extractCreateTableBlock(doc01, "sf_capability_catalog");
    expect(extractColumnCheckValues(catalog, "source")).toEqual(capabilities.CAPABILITY_CATALOG_SOURCES);
    expect(extractColumnCheckValues(catalog, "effect_kind")).toEqual(capabilities.CAPABILITY_EFFECT_KINDS);
    expect(extractColumnCheckValues(catalog, "default_policy")).toEqual(capabilities.PDP_DECISION_KINDS);
    expect(extractColumnCheckValues(catalog, "lifecycle")).toEqual(capabilities.CAPABILITY_CATALOG_LIFECYCLES);

    const plc = extractCreateTableBlock(doc01, "sf_placement_configs");
    expect(extractColumnCheckValues(plc, "target_kind")).toEqual(orchestration.PLACEMENT_TARGET_KINDS);
    expect(extractColumnCheckValues(plc, "runtime_kind")).toEqual(orchestration.PLACEMENT_RUNTIME_KIND_COLUMN_VALUES);
    expect(extractColumnCheckValues(plc, "lock_mode")).toEqual(orchestration.PLACEMENT_LOCK_MODES);
    expect(extractColumnCheckValues(plc, "credential_owner")).toEqual(orchestration.PLACEMENT_CREDENTIAL_OWNERS);

    const ot = extractCreateTableBlock(doc01, "sf_one_self_turns");
    expect(extractColumnCheckValues(ot, "origin_surface")).toEqual(oneself.ONE_SELF_ORIGIN_SURFACES);
    expect(extractColumnCheckValues(ot, "state")).toEqual(oneself.ONE_SELF_TURN_STATES);

    // Narrative closed-set ordering checks (Placement six chain, runtimeKind, ownerMode, visibility table, delivery claims, SEC IDs)
    const sixChainStart = doc01.indexOf("**六级继承链");
    expect(sixChainStart).toBeGreaterThan(0);
    const sixChainText = doc01.slice(sixChainStart, sixChainStart + 3000);
    let lastIdx = -1;
    for (const layer of orchestration.PLACEMENT_LAYERS) {
      const idx = sixChainText.indexOf(`\`${layer}\``);
      expect(idx, `placement layer ${layer} in doc order`).toBeGreaterThan(lastIdx);
      lastIdx = idx;
    }

    const rtSecStart = doc01.indexOf("`runtimeKind` 枚举：");
    expect(rtSecStart).toBeGreaterThan(0);
    const rtSec = doc01.slice(rtSecStart, rtSecStart + 1600);
    let rtLast = -1;
    for (const rk of orchestration.RUNTIME_KINDS) {
      const idx = rtSec.indexOf(`\`${rk}\``);
      expect(idx, `runtimeKind ${rk} in doc order`).toBeGreaterThan(rtLast);
      rtLast = idx;
    }

    const ownerModeStart = doc01.indexOf("`ownerMode` 枚举闭集");
    expect(ownerModeStart).toBeGreaterThan(0);
    const ownerModeSec = doc01.slice(ownerModeStart, ownerModeStart + 1500);
    let omLast = -1;
    for (const om of oneself.OWNER_MODES) {
      const idx = ownerModeSec.indexOf(`\`${om}\``);
      expect(idx).toBeGreaterThan(omLast);
      omLast = idx;
    }

    for (const v of truth.TRUTH_VISIBILITY_SCOPES) {
      expect(doc01).toContain(`| \`${v}\` |`);
    }
    expect(doc01).toContain("claimed|running|accepted|delivered|failed");
    for (const hint of Object.values(orchestration.DELIVERY_STAGE_HINTS_ZH)) {
      expect(doc01).toContain(`\`${hint}\``);
    }
    for (const tier of orchestration.EVIDENCE_TIERS) {
      expect(doc01).toContain(`\`${tier}\``);
    }
    for (const id of capabilities.SEC_GATE_CASE_IDS) {
      expect(doc01).toContain(`\`${id}\``);
    }
  });

  it("planning doc 02 DDL blocks reconcile with artifact, storage binding and onboarding sets (exists-gated)", () => {
    const doc02 = readPlanDoc("02");
    if (doc02 === null) {
      expect(PLAN_BODY_DIR).toBeNull();
      return;
    }
    const art = extractCreateTableBlock(doc02, "sf_artifacts");
    expect(extractColumnCheckValues(art, "artifact_kind")).toEqual(artifacts.ARTIFACT_KINDS);
    expect(extractColumnCheckValues(art, "origin_kind")).toEqual(artifacts.ARTIFACT_ORIGIN_KINDS);
    expect(extractColumnCheckValues(art, "visibility_scope")).toEqual(truth.TRUTH_VISIBILITY_SCOPES);
    expect(extractColumnCheckValues(art, "lifecycle")).toEqual(artifacts.ARTIFACT_LIFECYCLES);

    const ann = extractCreateTableBlock(doc02, "sf_artifact_annotations");
    expect(extractColumnCheckValues(ann, "anchor_type")).toEqual(artifacts.ARTIFACT_ANNOTATION_ANCHOR_TYPES);
    expect(extractColumnCheckValues(ann, "status")).toEqual(artifacts.ARTIFACT_ANNOTATION_STATUSES);

    const mat = extractCreateTableBlock(doc02, "sf_project_materials");
    expect(extractColumnCheckValues(mat, "kind")).toEqual(artifacts.PROJECT_MATERIAL_KINDS);
    expect(extractColumnCheckValues(mat, "ref_kind")).toEqual(artifacts.PROJECT_MATERIAL_REF_KINDS);
    expect(extractColumnCheckValues(mat, "source_kind")).toEqual(artifacts.PROJECT_MATERIAL_SOURCE_KINDS);
    expect(extractColumnCheckValues(mat, "lifecycle")).toEqual(artifacts.PROJECT_MATERIAL_LIFECYCLES);

    const sb = extractCreateTableBlock(doc02, "sf_storage_bindings");
    expect(extractColumnCheckValues(sb, "role")).toEqual(storage.STORAGE_BINDING_ROLES);
    expect(extractColumnCheckValues(sb, "health")).toEqual(storage.STORAGE_BINDING_HEALTHS);
    expect(extractColumnCheckValues(sb, "write_policy")).toEqual(storage.STORAGE_WRITE_POLICIES);

    const sa = extractCreateTableBlock(doc02, "sf_storage_path_aliases");
    expect(extractColumnCheckValues(sa, "kind")).toEqual(storage.STORAGE_ALIAS_KINDS);

    const sg = extractCreateTableBlock(doc02, "sf_scan_grants");
    expect(extractColumnCheckValues(sg, "status")).toEqual(onboarding.SCAN_GRANT_STATUSES);
    const obr = extractCreateTableBlock(doc02, "sf_onboarding_runs");
    expect(extractColumnCheckValues(obr, "kind")).toEqual(onboarding.ONBOARDING_RUN_KINDS);
    expect(extractColumnCheckValues(obr, "status")).toEqual(onboarding.ONBOARDING_RUN_STATUSES);
    const obi = extractCreateTableBlock(doc02, "sf_onboarding_items");
    expect(extractColumnCheckValues(obi, "status")).toEqual(onboarding.ONBOARDING_ITEM_STATUSES);

    // Forward field enumerations and bot provision statuses appear verbatim in doc 02 text
    for (const v of forward.FORWARD_TARGET_KINDS) expect(doc02).toContain(`'${v}'`);
    for (const v of forward.FORWARD_DELIVERY_MODES) expect(doc02).toContain(`'${v}'`);
    for (const v of forward.FORWARD_RECORD_STATUSES) expect(doc02).toContain(`'${v}'`);
    expect(doc02).toContain("running|succeeded|partial_failed");
    expect(doc02).toContain("proposedByKind: 'bot'");

    const doc00 = readPlanDoc("00");
    if (doc00 !== null) {
      for (const sp of truth.TRUTH_SURFACE_SPACES) expect(doc00).toContain(sp);
    }
  });

  it("cross-worktree .sql.draft CHECK sets match contract closed sets (existence-gated, read-only)", () => {
    const parentDir = resolve(REPO_ROOT, "..");
    const hgDraft = readOptionalAbsoluteFile(
      join(parentDir, "p0-human-gate", "migration-handoff", "wp3", "approval-tickets.sql.draft"),
    );
    if (hgDraft !== null) {
      expect(extractColumnCheckValues(extractCreateTableBlock(hgDraft, "sf_capability_approval_tickets"), "close_reason")).toEqual(
        capabilities.APPROVAL_TICKET_CLOSE_REASONS,
      );
      expect(extractColumnCheckValues(extractCreateTableBlock(hgDraft, "sf_capability_approval_tickets"), "status")).toEqual(
        capabilities.APPROVAL_TICKET_STATUSES,
      );
      expect(extractColumnCheckValues(extractCreateTableBlock(hgDraft, "sf_capability_approval_tickets"), "risk_class")).toEqual(
        capabilities.CAPABILITY_RISK_CLASSES,
      );
      expect(extractColumnCheckValues(extractCreateTableBlock(hgDraft, "sf_capability_execution_commands"), "state")).toEqual(
        capabilities.EXECUTION_COMMAND_STATES,
      );
    }

    const leaseDraft = readOptionalAbsoluteFile(
      join(parentDir, "p0-lease", "migration-handoff", "wp4", "lease-fencing-epoch.sql.draft"),
    );
    if (leaseDraft !== null) {
      expect(extractColumnCheckValues(leaseDraft, "review_state")).toEqual(orchestration.LEASE_REVIEW_STATES);
    }

    const deliveryDraft = readOptionalAbsoluteFile(
      join(parentDir, "p0-delivery", "migration-handoff", "wp4-delivery", "0001_sf_delivery_claims.sql.draft"),
    );
    if (deliveryDraft !== null) {
      expect(extractColumnCheckValues(extractCreateTableBlock(deliveryDraft, "sf_delivery_claims"), "state")).toEqual(
        orchestration.DELIVERY_CLAIM_STATES,
      );
    }

    // Log explicit probe execution evidence (never silently claim cross-worktree verification if skipped)
    console.info(
      `[v3-wp0-contract-snapshot] planDocsFound=${PLAN_BODY_DIR !== null} draftsFound=${JSON.stringify({
        hg: hgDraft !== null,
        lease: leaseDraft !== null,
        delivery: deliveryDraft !== null,
      })}`,
    );
    expect(true).toBe(true);
  });
});

describe("v3-wp0 pure functions and DTO guards (valid, invalid, missing fields)", () => {
  it("canonicalizeProtocolJson obeys 01 §5.7(3) cross-language rules and vectors V1-V3", () => {
    const v1Obj = {
      decision: "allow",
      version: 1,
      capabilityId: "superfish:project.read.v1",
      callId: "call_demo_001",
      scope: "project:prj_demo",
      action: "grant.decide",
    };
    const v1Expected = '{"action":"grant.decide","callId":"call_demo_001","capabilityId":"superfish:project.read.v1","decision":"allow","scope":"project:prj_demo","version":1}';
    expect(capabilities.canonicalizeProtocolJson(v1Obj)).toBe(v1Expected);
    expect(Buffer.byteLength(v1Expected, "utf8")).toBe(151);

    const v2Obj: Record<string, unknown> = { "项目": "言纹", scopeId: "prj_01", argsHash: "h1", actorId: "owner" };
    const v2Expected = '{"actorId":"owner","argsHash":"h1","scopeId":"prj_01","项目":"言纹"}';
    expect(capabilities.canonicalizeProtocolJson(v2Obj)).toBe(v2Expected);
    expect(Buffer.byteLength(v2Expected, "utf8")).toBe(72);

    const v3Obj = {
      memo: "批注含emoji😀",
      items: ["a", "b"],
      enabled: true,
      count: 3,
      amountCents: "1990",
    };
    const v3Expected = '{"amountCents":"1990","count":3,"enabled":true,"items":["a","b"],"memo":"批注含emoji😀"}';
    expect(capabilities.canonicalizeProtocolJson(v3Obj)).toBe(v3Expected);
    expect(Buffer.byteLength(v3Expected, "utf8")).toBe(93);

    // Full sha256 check against hashes embedded in authoritative doc 01 (no 64-hex literal in source)
    const doc01 = readPlanDoc("01");
    if (doc01 !== null) {
      const rows = [
        ["V1", v1Expected],
        ["V2", v2Expected],
        ["V3", v3Expected],
      ] as const;
      for (const [tag, expectedCanonical] of rows) {
        const line = doc01.split("\n").find((l) => l.startsWith(`| ${tag}（`) && l.includes(expectedCanonical));
        expect(line, `doc 01 vector row ${tag}`).toBeDefined();
        const hexes = (line as string).match(/[0-9a-f]{64}/g) ?? [];
        expect(hexes.length).toBe(1);
        const actualHash = createHash("sha256").update(expectedCanonical, "utf8").digest("hex");
        expect(actualHash).toBe(hexes[0]);
      }
    }

    // Negative mutations from doc 01 line 1286 must all change digest
    const baseHash = createHash("sha256").update(v1Expected, "utf8").digest("hex");
    expect(createHash("sha256").update(JSON.stringify(v1Obj), "utf8").digest("hex")).not.toBe(baseHash);
    expect(createHash("sha256").update(capabilities.canonicalizeProtocolJson({ ...v3Obj, items: ["b", "a"] }), "utf8").digest("hex"))
      .not.toBe(createHash("sha256").update(v3Expected, "utf8").digest("hex"));

    // True Unicode code-point key ordering: U+E000 (57344) sorts before U+1F600 (128512)
    const cpOrdered = capabilities.canonicalizeProtocolJson({ "\u{1F600}": 1, "\uE000": 2 });
    expect(cpOrdered).toBe('{"\uE000":2,"\u{1F600}":1}');

    // Rejections: undefined fields, undefined array items, non-integers, NaN/Infinity, class instances, functions
    expect(() => capabilities.canonicalizeProtocolJson({ a: 1, b: undefined })).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson([1, undefined])).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(1.5)).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(Number.NaN)).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(new Date(0))).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson({ fn: () => 1 })).toThrow();
    expect(capabilities.tryCanonicalizeProtocolJson(undefined)).toBeNull();
    expect(capabilities.tryCanonicalizeProtocolJson(null)).toBe("null");
  });

  it("ticket/command state machine guards and riskFloor", () => {
    expect(capabilities.isApprovalTicketCloseReason("REQUEST_ABORTED")).toBe(true);
    expect(capabilities.isApprovalTicketCloseReason("REQUEST_EXPIRED")).toBe(false);
    expect(capabilities.isApprovalTicketCloseReason(undefined)).toBe(false);
    expect(capabilities.isApprovalTicketStatusTransitionAllowed("pending", "consumed")).toBe(true);
    expect(capabilities.isApprovalTicketStatusTransitionAllowed("pending", "pending")).toBe(false);
    expect(capabilities.isApprovalTicketStatusTransitionAllowed("consumed", "cancelled")).toBe(false);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("queued", "running")).toBe(true);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("queued", "succeeded")).toBe(false);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("running", "succeeded")).toBe(true);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("running", "failed")).toBe(true);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("failed", "queued")).toBe(false);
    expect(capabilities.isActionDigest("a".repeat(64))).toBe(true);
    expect(capabilities.isActionDigest("a".repeat(63))).toBe(false);
    expect(capabilities.isActionDigest("A".repeat(64))).toBe(false);
    expect(capabilities.isActionDigest(undefined)).toBe(false);
    expect(capabilities.isEligibleForAllowPolicy({ riskClass: "read", effectKind: "none_read", idempotent: true })).toBe(true);
    expect(capabilities.isEligibleForAllowPolicy({ riskClass: "write", effectKind: "local_write", idempotent: true })).toBe(false);
    expect(capabilities.isEligibleForAllowPolicy({ riskClass: "read", effectKind: "none_read", idempotent: true }, { touchesCredential: true })).toBe(false);

    const view: capabilities.HumanGateProofContextViewDto = {
      verified: true,
      principalId: "human:owner",
      authSource: "http.requireOwner",
      requestId: "t1",
      actionDigest: "a".repeat(64),
      expMs: 12345,
    };
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("vault meta skip predicate uses contentSha256 (HF-VAULTMETA-1) and never silently skips hand edits", () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const baseMeta: vaultStudy.VaultDocAnalysisMetaDto = {
      docId: "doc_1",
      category: "未分类",
      summary: "",
      analyzedBatchId: "batch-1",
      updatedAt: "2026-12-24T00:00:00.000Z",
      contentSha256: shaA,
    };
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaA, meta: null })).toBe(false);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaA, meta: baseMeta })).toBe(true);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaB, meta: baseMeta })).toBe(false);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaA, meta: baseMeta, isClaimedInBatch: true })).toBe(true);

    const legacyMeta: vaultStudy.VaultDocAnalysisMetaDto = { ...baseMeta, contentSha256: null };
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaB, meta: legacyMeta })).toBe(false);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({
      docId: "doc_1",
      currentContentSha256: shaB,
      meta: legacyMeta,
      legacyMissingHashPolicy: "skip_by_presence",
    })).toBe(true);

    expect(vaultStudy.isVaultDocAnalysisMetaDto(baseMeta)).toBe(true);
    const missingHashKey: Record<string, unknown> = { ...baseMeta };
    delete missingHashKey.contentSha256;
    expect(vaultStudy.isVaultDocAnalysisMetaDto(missingHashKey)).toBe(false);
    expect(vaultStudy.isVaultDocAnalysisMetaDto({ ...baseMeta, contentSha256: "bad" })).toBe(false);

    expect(vaultStudy.isVaultVersionRestoreRequest({ targetVersion: 2, baseSha256: shaA })).toBe(true);
    expect(vaultStudy.isVaultVersionRestoreRequest({ targetVersion: 0, baseSha256: shaA })).toBe(false);
    expect(vaultStudy.isVaultVersionRestoreRequest({ baseSha256: shaA })).toBe(false);
    expect(vaultStudy.isVaultRelinkRequest({ sourceDocId: "a", lineNumber: 3, oldLinkRaw: "x", targetDocId: "b", baseSha256: shaA })).toBe(true);
    expect(vaultStudy.isVaultRelinkRequest({ sourceDocId: "a", lineNumber: 0, oldLinkRaw: "x", targetDocId: "b", baseSha256: shaA })).toBe(false);
    expect(vaultStudy.isVaultRelinkRequest({ sourceDocId: "a" })).toBe(false);
  });

  it("truth visibility predicate enforces 01 §2.3/§2.4 rules incl owner_only invisible to One Self", () => {
    const ownerOnly = { visibilityScope: "owner_only" as const, scopeKind: null, scopeId: null };
    expect(truth.canViewerReadTruthScope(ownerOnly, { viewerKind: "human_owner" })).toBe(true);
    expect(truth.canViewerReadTruthScope(ownerOnly, { viewerKind: "self" })).toBe(false);
    expect(truth.canViewerReadTruthScope(ownerOnly, { viewerKind: "bot" })).toBe(false);

    const selfAndOwner = { visibilityScope: "self_and_owner" as const, scopeKind: null, scopeId: null };
    expect(truth.canViewerReadTruthScope(selfAndOwner, { viewerKind: "self" })).toBe(true);
    expect(truth.canViewerReadTruthScope(selfAndOwner, { viewerKind: "bot", botId: "b1" })).toBe(false);

    const projScoped = { visibilityScope: "scoped" as const, scopeKind: "project" as const, scopeId: "prj_1" };
    expect(truth.canViewerReadTruthScope(projScoped, { viewerKind: "bot", botId: "b1", projectIds: ["prj_1"] })).toBe(true);
    expect(truth.canViewerReadTruthScope(projScoped, { viewerKind: "bot", botId: "b1", projectIds: ["prj_2"] })).toBe(false);
    expect(truth.canViewerReadTruthScope({ visibilityScope: "scoped", scopeKind: "project", scopeId: null }, { viewerKind: "human_owner" })).toBe(false);

    expect(truth.isVisibilityScope("shared")).toBe(true);
    expect(truth.isVisibilityScope("public")).toBe(false);
    expect(truth.isTruthLifecycleVisibleInQuery("active")).toBe(true);
    expect(truth.isTruthLifecycleVisibleInQuery("stale")).toBe(false);
    expect(truth.isTruthLifecycleVisibleInQuery("stale", true)).toBe(true);
    expect(truth.isTruthLifecycleVisibleInQuery("forgotten", true)).toBe(false);
  });

  it("placement/runtime/lease/delivery pure guards and evidence-mapped delivery stages", () => {
    expect(orchestration.isPlacementLayer("task_override")).toBe(true);
    expect(orchestration.isPlacementLayer("project")).toBe(false);
    expect(orchestration.isRuntimeKind("local_dsh")).toBe(true);
    expect(orchestration.isRuntimeKind("inherit")).toBe(false);

    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: false })).toBe("queued");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true })).toBe("host_queued");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, runStage: "accepted" })).toBe("host_queued");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, runStage: "consumed" })).toBe("processing");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, runStage: "completed" })).toBe("acknowledged");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, hostStatus: "delivered" })).toBe("acknowledged");

    expect(orchestration.buildRoomDeliveryClaimKey("rm1", "ts1")).toBe("room:rm1:ts1");
    expect(orchestration.isDeliveryClaimState("accepted")).toBe(true);
    expect(orchestration.isDeliveryClaimState("sent")).toBe(false);
    expect(orchestration.isDeliveryStage("host_queued")).toBe(true);
    expect(orchestration.isDeliveryStage("sent")).toBe(false);

    const busy = orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "alive",
      childLiveness: null,
      heartbeatAgeMs: 999_999,
      ttlMs: 30_000,
    });
    expect(busy).toEqual({ allowed: false, reasonCode: "REMOTE_SESSION_BUSY" });
    const unknown = orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "dead",
      childLiveness: "unknown",
      heartbeatAgeMs: 999_999,
      ttlMs: 30_000,
    });
    expect(unknown).toEqual({ allowed: false, reasonCode: "WORKER_LEASE_IDENTITY_UNKNOWN" });
    expect(orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "dead",
      childLiveness: "dead",
      heartbeatAgeMs: 29_999,
      ttlMs: 30_000,
    }).allowed).toBe(false);
    expect(orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "dead",
      childLiveness: "dead",
      heartbeatAgeMs: 30_000,
      ttlMs: 30_000,
    })).toEqual({ allowed: true });
  });

  it("One Self ownerMode and HF-CAP-1 agent context / batch plan / PEP bridge rules", () => {
    expect(oneself.isOwnerMode("owner_assigned")).toBe(true);
    expect(oneself.isOwnerMode("delegated_bot")).toBe(true);
    expect(oneself.isOwnerMode("autonomous_policy")).toBe(true);
    expect(oneself.isOwnerMode("auto")).toBe(false);
    expect(oneself.isOwnerMode("system")).toBe(false);
    expect(oneself.isOwnerMode("null")).toBe(false);
    expect(oneself.isOwnerMode(null)).toBe(false);

    const ctxA: oneself.OneSelfToolExecutionContextDto = {
      mode: "unscoped_memory_batch",
      agentContextRef: { kind: "none" },
      sessionLog: { enabled: false },
    };
    const calls: oneself.OneSelfToolCallBlockDto[] = [{ type: "tool-call", id: "c1", name: "read", arguments: '{"path":"a.md"}' }];
    const planA = oneself.buildOneSelfToolBatchPlan(ctxA, calls);
    expect(planA.ok).toBe(true);
    if (planA.ok) {
      expect(planA.plan.omitAgent).toBe(true);
      expect(planA.plan.omitLog).toBe(true);
      expect(planA.plan.omitToolStep).toBe(true);
      expect(planA.plan.maxParallelToolCalls).toBe(1);
    }

    // Forged context trying to enable session log without agent is rejected
    const badCtx = {
      mode: "unscoped_memory_batch",
      agentContextRef: { kind: "none" },
      sessionLog: { enabled: true, turn: 1, step: 1 },
    } as unknown as oneself.OneSelfToolExecutionContextDto;
    const badPlan = oneself.buildOneSelfToolBatchPlan(badCtx, calls);
    expect(badPlan.ok).toBe(false);
    if (!badPlan.ok) expect(badPlan.code).toBe("LOG_REQUIRES_AGENT");

    expect(oneself.buildOneSelfToolBatchPlan(ctxA, []).ok).toBe(false);
    expect(oneself.buildOneSelfToolBatchPlan(ctxA, [{ type: "tool-call", id: "", name: "read", arguments: "{}" }]).ok).toBe(false);

    // bound_root_session context with log requires positive integer turn/step and includes agent
    const ctxB: oneself.OneSelfToolExecutionContextDto = {
      mode: "bound_root_session",
      agentContextRef: { kind: "bound_root_session", hostSessionId: "sess_root_1", botId: null, sessionCwd: null },
      sessionLog: { enabled: true, turn: 2, step: 1 },
    };
    const planB = oneself.buildOneSelfToolBatchPlan(ctxB, calls);
    expect(planB.ok).toBe(true);
    if (planB.ok) {
      expect(planB.plan.omitAgent).toBe(false);
      expect(planB.plan.omitLog).toBe(false);
      expect(planB.plan.log).toEqual({ turn: 2, step: 1 });
    }

    // Never emit 'ask' to host pre-execute
    expect(oneself.toOneSelfHostPreExecuteVerdict({ kind: "allow_policy" })).toEqual({ kind: "allow" });
    expect(oneself.toOneSelfHostPreExecuteVerdict({ kind: "ask_owner" })).toEqual({ kind: "deny", reason: "HUMAN_GATE_TICKET_REQUIRED" });
    expect(oneself.toOneSelfHostPreExecuteVerdict({ kind: "deny", reasonCode: "RISK_FLOOR" })).toEqual({ kind: "deny", reason: "RISK_FLOOR" });

    expect(oneself.isOneSelfTurnStartRequest({
      threadId: "th1",
      text: "你好",
      clientRequestId: "req-1",
      originSurface: "home",
      ownerMode: "owner_assigned",
    })).toBe(true);
    expect(oneself.isOneSelfTurnStartRequest({ threadId: "th1", text: "你好", originSurface: "home" })).toBe(false);
    expect(oneself.isOneSelfTurnStartRequest({ threadId: "th1", text: "你好", clientRequestId: "r", originSurface: "home", ownerMode: "auto" })).toBe(false);
    expect(oneself.isOneSelfTurnStartRequest({ threadId: "th1", text: "你好", clientRequestId: "r", originSurface: "popup" })).toBe(false);
  });

  it("artifact presentedFileUrl builders, official parser semantics and request guards (HF-PRESENTURL-1)", () => {
    expect(artifacts.presentedFileUrl("owner", 7, 0)).toBe("api/present.open?sessionId=owner&seq=7&index=0");
    expect(artifacts.changedFileUrl("owner", 7, 0)).toBe("api/changes.open?sessionId=owner&seq=7&index=0");
    expect(artifacts.PRESENT_OPEN_ROUTE).toBe("api/present.open");
    expect(artifacts.CHANGES_OPEN_ROUTE).toBe("api/changes.open");

    const encoded = artifacts.presentedFileUrl("sess-去/测试 x", 12, 3);
    expect(encoded).toBe("api/present.open?sessionId=sess-%E5%8E%BB%2F%E6%B5%8B%E8%AF%95+x&seq=12&index=3");
    expect(artifacts.parsePresentedFileUrl(encoded)).toEqual({ sessionId: "sess-去/测试 x", seq: 12, index: 3 });
    expect(artifacts.parseDeliverableActionUrl(artifacts.changedFileUrl("owner", 9, 0))).toEqual({
      kind: "changed",
      sessionId: "owner",
      seq: 9,
      index: 0,
    });
    // changed coordinates must never be accepted as presented
    expect(artifacts.parsePresentedFileUrl(artifacts.changedFileUrl("owner", 9, 0))).toBeNull();

    // Reject absolute URLs, protocol-relative URLs, invalid coordinates, non-strings, oversized strings
    expect(artifacts.parseDeliverableActionUrl("https://example.com/api/present.open?sessionId=o&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("//example.com/api/present.open?sessionId=o&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=o&seq=-1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=o&seq=1.5&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=o&seq=1e3&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/other.open?sessionId=o&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl(null)).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("x".repeat(4097))).toBeNull();
    expect(() => artifacts.presentedFileUrl("", 0, 0)).toThrow();
    expect(() => artifacts.presentedFileUrl("s", -1, 0)).toThrow();

    expect(artifacts.isPresentedEventData({ turn: 1, callId: "c1", files: [{ path: "a.md" }] })).toBe(true);
    expect(artifacts.isPresentedEventData({ turn: 0, callId: "c1", files: [{ path: "a.md" }] })).toBe(false);
    expect(artifacts.isPresentedEventData({ turn: 1, callId: "c1", files: [{ path: "  " }] })).toBe(false);
    expect(artifacts.isPresentedEventData({ callId: "c1", files: [] })).toBe(false);

    expect(artifacts.isArtifactLifecycle("active")).toBe(true);
    expect(artifacts.isArtifactLifecycle("deleted")).toBe(false);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "markdown", text: "# 正文", idempotencyKey: "idem-1" })).toBe(true);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "link", idempotencyKey: "idem-1", text: "x" })).toBe(false);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "markdown", text: "# 正文" })).toBe(false);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "markdown", idempotencyKey: "idem-1" })).toBe(false);
  });

  it("bot mounts, skill filter, cache keys, avatar spec and QuickCreate Saga validation", () => {
    expect(bots.FUNCTION_NOT_PUBLISHED).toBe("FUNCTION_NOT_PUBLISHED");
    expect(bots.FUNCTION_NOT_PUBLISHED_CODE).toBe("FUNCTION_NOT_PUBLISHED");
    expect(bots.isFunctionNotPublishedError({ code: bots.FUNCTION_NOT_PUBLISHED })).toBe(true);
    expect(bots.isFunctionNotPublishedError(new Error("FUNCTION_NOT_PUBLISHED"))).toBe(false);
    expect(bots.isFunctionNotPublishedError(null)).toBe(false);

    expect(bots.isBotSkillMountExposable({ functionStatus: "published", revisionStatus: "published" })).toBe(true);
    expect(bots.isBotSkillMountExposable({ functionStatus: "draft", revisionStatus: "published" })).toBe(false);
    expect(bots.isBotSkillMountExposable({ functionStatus: "published", revisionStatus: "proposed" })).toBe(false);
    expect(bots.isBotSkillMountExposable({ functionStatus: "published", revisionStatus: null })).toBe(false);

    expect(bots.buildBotSkillCacheKey("botA", "v1")).not.toBe(bots.buildBotSkillCacheKey("botB", "v1"));
    expect(bots.isValidBotSkillSlug("my-skill-01")).toBe(true);
    expect(bots.isValidBotSkillSlug("Bad_Slug")).toBe(false);

    expect(bots.isBotAvatarSpec({ kind: "diver_suit", suitIndex: 0, isCrown: true })).toBe(true);
    expect(bots.isBotAvatarSpec({ kind: "diver_suit", suitIndex: 9, isCrown: false })).toBe(false);
    expect(bots.isBotAvatarSpec({ kind: "image", blobSha256: "a".repeat(64), mime: "image/png", width: 256, height: 256 })).toBe(true);
    expect(bots.isBotAvatarSpec({ kind: "image", blobSha256: "a".repeat(64), mime: "text/html", width: 256, height: 256 })).toBe(false);

    const baseReq = {
      clientRequestId: "crq-1",
      bot: { name: "阿策", personaBrief: "写代码" },
      role: "worker",
      placement: { nodeId: "local", runtimeKind: "local_dsh" },
      startSession: true,
    };
    expect(bots.isBotProvisionRequest(baseReq)).toBe(true);
    expect(bots.isBotProvisionRequest({ ...baseReq, role: "leader" })).toBe(false);
    expect(bots.isBotProvisionRequest({ ...baseReq, role: "leader", streamId: "st1" })).toBe(true);
    expect(bots.isBotProvisionRequest({ ...baseReq, sessionTitle: "名".repeat(26) })).toBe(true);
    expect(bots.isBotProvisionRequest({ ...baseReq, sessionTitle: "名".repeat(27) })).toBe(false);
    expect(bots.isBotProvisionRequest({ ...baseReq, bot: {} })).toBe(false);
  });

  it("storage allowlist segments, URI validator, directory mode and storage enums", () => {
    expect(storage.isDirectoryPickerMode("official")).toBe(true);
    expect(storage.isDirectoryPickerMode("allowlist_tree")).toBe(true);
    expect(storage.isDirectoryPickerMode("native")).toBe(false);
    expect(storage.isOfficialDirectoryPickerKind("native")).toBe(true);
    expect(storage.isOfficialDirectoryPickerKind("official")).toBe(false);

    expect(storage.isAllowlistRelativeSegments([])).toBe(true);
    expect(storage.isAllowlistRelativeSegments(["docs", "a.md"])).toBe(true);
    expect(storage.isAllowlistRelativeSegments([".."])).toBe(false);
    expect(storage.isAllowlistRelativeSegments(["a/b"])).toBe(false);
    expect(storage.isAllowlistRelativeSegments(["a\\b"])).toBe(false);
    expect(storage.isAllowlistRelativeSegments([""])).toBe(false);
    expect(storage.isAllowlistRelativeSegments(["C:"])).toBe(false);
    expect(storage.isAllowlistRelativeSegments("docs")).toBe(false);

    expect(storage.isSfStorageUri(`sf://blob/${"a".repeat(64)}`)).toBe(true);
    expect(storage.isSfStorageUri("sf://blob/short")).toBe(false);
    expect(storage.isSfStorageUri("sf://local/vault/note.md")).toBe(true);
    expect(storage.isSfStorageUri("sf://local/../escape")).toBe(false);
    expect(storage.isSfStorageUri("sf://ext/b1/sub/file.md")).toBe(true);
    expect(storage.isSfStorageUri("https://example.com/x")).toBe(false);
  });

  it("forward idempotency key, default-draft safety guard, hop guard and request validator", () => {
    expect(forward.buildForwardPromptRequestId("cr-123")).toBe("fwd:cr-123");
    expect(() => forward.buildForwardPromptRequestId("")).toThrow();

    expect(forward.canSubmitToForwardSendEndpoint({ target: { kind: "steering_room", projectKey: "pk" } })).toEqual({ allowed: true });
    expect(forward.canSubmitToForwardSendEndpoint({ target: { kind: "dsh_session", sessionId: "s1", mode: "draft_only" } })).toEqual({
      allowed: false,
      reasonCode: "FORWARD_DRAFT_ONLY_USE_DRAFT_ENDPOINT",
    });
    expect(forward.canSubmitToForwardSendEndpoint({ target: { kind: "dsh_session", sessionId: "s1", mode: "send_now" } })).toEqual({ allowed: true });

    expect(forward.computeForwardNextHop(0, 3)).toEqual({ allowed: true, nextHop: 1 });
    expect(forward.computeForwardNextHop(3, 3)).toEqual({ allowed: false, nextHop: 4 });

    const validForward: forward.ForwardCreateRequestDto = {
      clientRequestId: "cr-1",
      sourceSnapshot: {
        sourceSessionTitle: "来源会话",
        speakerLabel: "助手",
        quoteText: "引用内容",
        capturedAt: "2026-12-24T15:00:00.000Z",
      },
      sourceLocator: { type: "message", messageId: "m1" },
      note: "请评估",
      target: { kind: "steering_room", projectKey: "p1", mentionBotIds: ["b1"] },
    };
    expect(forward.isForwardCreateRequest(validForward)).toBe(true);
    expect(forward.isForwardCreateRequest({ ...validForward, clientRequestId: "" })).toBe(false);
    expect(forward.isForwardCreateRequest({ ...validForward, sourceLocator: { type: "other" } })).toBe(false);
    expect(forward.isForwardCreateRequest({ ...validForward, target: { kind: "dsh_session", sessionId: "", mode: "send_now" } })).toBe(false);
    expect(forward.isForwardCreateRequest({ ...validForward, sourceSnapshot: { ...validForward.sourceSnapshot, quoteText: " " } })).toBe(false);
  });

  it("onboarding scan-grant usability, batch confirm body, directory selection and status guards", () => {
    const grant: onboarding.ScanGrantDto = {
      grantId: "sg_1",
      scopeHash: "scope-hash-a",
      scopeJson: "{}",
      status: "active",
      expiresAt: "2026-12-24T12:00:00.000Z",
      createdByPeer: "peer-1",
      createdAt: "2026-12-24T10:00:00.000Z",
      revokedAt: null,
    };
    expect(onboarding.isScanGrantUsable(grant, "scope-hash-a", "2026-12-24T11:59:59.000Z")).toBe(true);
    expect(onboarding.isScanGrantUsable(grant, "scope-hash-a", "2026-12-24T12:00:00.000Z")).toBe(false);
    expect(onboarding.isScanGrantUsable(grant, "other-hash", "2026-12-24T11:00:00.000Z")).toBe(false);
    expect(onboarding.isScanGrantUsable({ ...grant, status: "revoked" }, "scope-hash-a", "2026-12-24T11:00:00.000Z")).toBe(false);
    expect(onboarding.isScanGrantUsable(null, "scope-hash-a", "2026-12-24T11:00:00.000Z")).toBe(false);

    const confirm: onboarding.OnboardingConfirmRequestDto = {
      selectedProjectDraftIds: ["dp1"],
      selectedKrIds: ["kr1"],
      approveSelectedKrs: true,
      includeSessionAttribution: true,
      spawnPmSessionProjectIds: [],
      idempotencyKey: "idem-confirm-1",
      baseVersion: 3,
    };
    expect(onboarding.isOnboardingConfirmRequest(confirm)).toBe(true);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, baseVersion: 0 })).toBe(false);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, baseVersion: 1.5 })).toBe(false);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, idempotencyKey: "" })).toBe(false);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, selectedKrIds: "kr1" })).toBe(false);

    expect(onboarding.isOnboardingDirectorySelection({ mode: "official", absolutePath: "some/abs/dir" })).toBe(true);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "official" })).toBe(false);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "allowlist_tree", rootId: "r1", relSegments: ["sub"] })).toBe(true);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "allowlist_tree", rootId: "r1", relSegments: [".."] })).toBe(false);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "allowlist_tree", rootId: "", relSegments: [] })).toBe(false);

    expect(onboarding.onboardingPipelineCode("project_scan")).toBe("A");
    expect(onboarding.onboardingPipelineCode("folder_ingest")).toBe("B");
    expect(onboarding.isOnboardingRunStatus("preview")).toBe(true);
    expect(onboarding.isOnboardingRunStatus("done")).toBe(false);
    expect(onboarding.isOnboardingItemStatus("imported")).toBe(true);
    expect(onboarding.isOnboardingItemStatus("completed")).toBe(false);
  });

  it("route cache map matches 03 §6.2 rules, cross-domain extras, fallback and never-cache blacklist", () => {
    expect(routesCache.ROUTE_CACHE_RULES.length).toBe(16);
    expect(Object.keys(routesCache.ROUTE_PREFIX_CACHE_MAP).length).toBe(34);
    expect(routesCache.ROUTE_PREFIX_CACHE_MAP["/projects"]).toEqual(["/projects", "/overview", "/sessions", "/bots", "/artifacts", "/one-self"]);
    expect(routesCache.ROUTE_PREFIX_CACHE_MAP["/artifacts"]).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/materials"]);
    expect(routesCache.ROUTE_PREFIX_CACHE_MAP["/bots"]).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/functions"]);
    expect(routesCache.ROUTE_PREFIX_CACHE_LOOKUP.get("/forward")).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/forward"]);

    const projArt = routesCache.resolveRouteCacheInvalidationPrefixes("/superfish/api/projects/p1/artifacts?x=1");
    expect(projArt).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/projects"]);
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/deliveries/submit")).toContain("/artifacts");
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/projects/p1/key-results/kr1/approve")).toEqual(
      expect.arrayContaining(["/projects", "/overview"]),
    );
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/one-self/model/select")).toContain("/settings");
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/companion/threads")).not.toContain("/settings");

    expect(routesCache.isKnownRoutePrefixForCache("/brand-new-unlisted")).toBe(false);
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/brand-new-unlisted")).toEqual([
      "/overview",
      "/projects",
      "/sessions",
      "/bots",
      "/one-self",
    ]);

    expect(routesCache.isCacheKeyMatchedByPrefix("/projects?tab=1", "/projects")).toBe(true);
    expect(routesCache.isCacheKeyMatchedByPrefix("/projects/p1", "/projects")).toBe(true);
    expect(routesCache.isCacheKeyMatchedByPrefix("/projectsExtra", "/projects")).toBe(false);
    expect(routesCache.shouldInvalidateCacheKeyForMutation("/artifacts/a1", "/artifacts/a1/archive")).toBe(true);
    expect(routesCache.shouldInvalidateCacheKeyForMutation("/unrelated-key", "/artifacts/a1/archive")).toBe(false);

    expect(routesCache.isNeverCachePath("/library/reveal")).toBe(true);
    expect(routesCache.isNeverCachePath("/credentials/c1/reveal")).toBe(true);
    expect(routesCache.isNeverCachePath("/library/items")).toBe(false);

    const doc03 = readPlanDoc("03");
    if (doc03 !== null) {
      for (const rule of routesCache.ROUTE_CACHE_RULES) {
        for (const prefix of rule.pathPrefixes) {
          expect(doc03).toContain(`\`${prefix}`);
        }
        for (const invKey of rule.invalidate) {
          expect(doc03).toContain(`'${invKey}'`);
        }
      }
      expect(doc03).toContain("['/overview', '/projects', '/sessions', '/bots', '/one-self']");
    }
  });
});

describe("v3-wp0 static purity scan of src/domain/api-contract/**", () => {
  function stripComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  }

  it("all .ts files have zero forbidden imports and only same-directory .ts relative references", () => {
    const tsFiles = readdirSync(CONTRACT_DIR).filter((n) => n.endsWith(".ts")).sort();
    expect(tsFiles.length).toBe(12);
    const importRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

    for (const file of tsFiles) {
      const text = readFileSync(join(CONTRACT_DIR, file), "utf8");
      expect(/^[a-zA-Z]:\//.test(text)).toBe(false);
      const specs: string[] = [];
      let m: RegExpExecArray | null;
      const codeForImportScan = stripComments(text);
      while ((m = importRe.exec(codeForImportScan)) !== null) {
        const spec = m[1] ?? m[2];
        if (spec) specs.push(spec);
      }
      for (const spec of specs) {
        expect(spec, `${file} import ${spec}`).not.toContain("node:");
        expect(spec, `${file} import ${spec}`).not.toContain("@deepseek-ai/");
        expect(spec, `${file} import ${spec}`).not.toMatch(/(^|\/)react(\/|$)/);
        expect(spec, `${file} import ${spec}`).not.toContain("../storage/");
        expect(spec, `${file} import ${spec}`).not.toContain("../host/");
        expect(spec, `${file} import ${spec}`).not.toContain("../app/");
        expect(spec, `${file} import ${spec}`).not.toContain("../client/");
        expect(spec, `${file} import ${spec}`).not.toMatch(/engine|migrations|sqlite/i);
        // Only zero-import self-contained or same-directory `.ts` suffix relative references
        expect(spec.startsWith("./"), `${file} non-local spec ${spec}`).toBe(true);
        expect(spec.endsWith(".ts"), `${file} missing .ts suffix ${spec}`).toBe(true);
        expect(spec.includes(".."), `${file} parent traversal ${spec}`).toBe(false);
      }

      const codeOnly = stripComments(text);
      expect(codeOnly).not.toContain("new WeakMap");
      expect(codeOnly).not.toContain("new WeakSet");
      expect(codeOnly).not.toContain("eval(");
      expect(codeOnly).not.toContain("process.env");
    }
  });
});
