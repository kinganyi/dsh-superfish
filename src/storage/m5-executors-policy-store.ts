/**
 * M5 Storage Delegate — External Executors (`sf_executors`), 6-Layer Policies (`sf_policies`),
 * Immutable Audits (`sf_audit`), Budgets & Deciders (`sf_ai_budget`, `sf_deciders`),
 * Layer 5/6 Outbound Approvals (`sf_approvals`), and 3-DB Online Hot Backup (`backupSqlite`).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  AiBudgetView,
  AuditRowView,
  BackupCorpusVolumeSummary,
  BackupEntryView,
  BackupManifestView,
  DeciderView,
  DestructiveIntentView,
  ExecutorCapabilityTier,
  ExecutorCwdPolicy,
  ExecutorKind,
  ExecutorProbeStatus,
  ExecutorView,
  PolicyView,
  RunOnlineBackupOptions,
  TieredBackupManifestView,
  DeciderDeleteResult,
} from "../domain/executors-policy.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { canonicalJson } from "../domain/events-hashchain.ts";
import { backupSqlite, inImmediateTx, openSqlite, type SqlDatabase } from "./sqlite-engine.ts";
import { parseJsonSafe, sha256FileStream, strOrNull } from "./store-helpers.ts";
import { atomicWriteFile } from "./versioned-file-store.ts";

export type {
  BackupCorpusVolumeSummary,
  RunOnlineBackupOptions,
  TieredBackupManifestView,
};

// ── P0-07 · Outbound approval one-time consumption & policy epoch helpers ─────

export const OUTBOUND_APPROVAL_INVALID_OR_CONSUMED = "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED" as const;
/** Default validity window for an outbound approval bound to an action digest (15 minutes). */
export const OUTBOUND_APPROVAL_TTL_MS = 15 * 60 * 1000;

/** Thrown when a conditional outbound-approval consumption updates zero rows (invalid/expired/used). */
export class OutboundApprovalConsumeError extends Error {
  readonly code: typeof OUTBOUND_APPROVAL_INVALID_OR_CONSUMED = OUTBOUND_APPROVAL_INVALID_OR_CONSUMED;
  constructor(message = "外发审批无效、已过期或已被消费") {
    super(message);
    this.name = "OutboundApprovalConsumeError";
  }
}

export interface OutboundActionDigestInput {
  readonly channel: string;
  readonly target: string;
  readonly contentSha256: string;
  readonly attachmentsDigest: string;
  readonly scheduledWindow: string;
}

/**
 * Canonical action digest for an outbound channel approval:
 *   sha256Hex(canonicalJson({ channel, target, contentSha256, attachmentsDigest, scheduledWindow }))
 * canonicalJson is the repo-wide sorted-key compact JSON serializer (events-hashchain.ts).
 * `target` is the logical recipient (channel:feishu default) — not a secret URL.
 */
export function computeOutboundActionDigest(input: OutboundActionDigestInput): string {
  return sha256Hex(canonicalJson({
    channel: String(input.channel ?? "").trim().toLowerCase(),
    target: String(input.target ?? "").trim(),
    contentSha256: String(input.contentSha256 ?? "").trim().toLowerCase(),
    attachmentsDigest: String(input.attachmentsDigest ?? "").trim().toLowerCase(),
    scheduledWindow: String(input.scheduledWindow ?? "").trim(),
  }));
}

export interface ConsumeOutboundApprovalInput {
  readonly approvalId: string;
  readonly actionDigest: string;
  readonly consumerRef: string;
  /** Optional executor subject binding: when set the approval must belong to this executor id. */
  readonly executorId?: string;
  readonly nowIso?: string;
}

export interface ConsumeOutboundApprovalResult {
  readonly approvalId: string;
  readonly consumedAt: string;
  readonly consumedByAction: string;
}

export interface PolicyRevocationCommandView {
  readonly commandId: string;
  readonly policyId: string;
  readonly policyEpoch: number;
  readonly commandKind: string;
  readonly targetRef: string;
  readonly payload: Record<string, unknown>;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class M5ExecutorsPolicyStore {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase;
  private readonly corpusDb: SqlDatabase;
  private readonly dataDir: string;
  private outboundSchemaReady = false;
  private revocationSchemaReady = false;

  constructor(deps: {
    readonly controlDb: SqlDatabase;
    readonly memoryDb: SqlDatabase;
    readonly corpusDb: SqlDatabase;
    readonly dataDir: string;
  }) {
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.corpusDb = deps.corpusDb;
    this.dataDir = deps.dataDir;
  }

  // ── P0-07 schema lazily mirrored from migration-handoff/wp3-egress/*.draft ──

  private tableColumns(table: string): Set<string> {
    return new Set(this.controlDb.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
  }

  private tableExists(name: string): boolean {
    return Boolean(this.controlDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }

  /** Idempotent mirror of the additive sf_approvals columns (safe for pre-draft test DBs). */
  private ensureOutboundApprovalSchema(): void {
    if (this.outboundSchemaReady) return;
    const cols = this.tableColumns("sf_approvals");
    if (!cols.has("consumed_at")) this.controlDb.exec("ALTER TABLE sf_approvals ADD COLUMN consumed_at TEXT CHECK (consumed_at IS NULL OR length(consumed_at) > 0)");
    if (!cols.has("consumed_by_action")) this.controlDb.exec("ALTER TABLE sf_approvals ADD COLUMN consumed_by_action TEXT CHECK (consumed_by_action IS NULL OR length(consumed_by_action) > 0)");
    if (!cols.has("bound_action_digest")) this.controlDb.exec("ALTER TABLE sf_approvals ADD COLUMN bound_action_digest TEXT CHECK (bound_action_digest IS NULL OR (length(bound_action_digest) = 64 AND bound_action_digest NOT GLOB '*[^0-9a-f]*'))");
    if (!cols.has("expires_at")) this.controlDb.exec("ALTER TABLE sf_approvals ADD COLUMN expires_at TEXT");
    this.controlDb.exec(
      "CREATE INDEX IF NOT EXISTS idx_sf_approvals_outbound_bound ON sf_approvals (bound_action_digest) WHERE bound_action_digest IS NOT NULL",
    );
    this.outboundSchemaReady = true;
  }

  /** Idempotent mirror of the revocation ledger + revocation_pending columns (draft applies later). */
  private ensureRevocationSchema(): void {
    if (this.revocationSchemaReady) return;
    if (this.tableExists("sf_avatar_jobs") && !this.tableColumns("sf_avatar_jobs").has("revocation_pending")) {
      this.controlDb.exec("ALTER TABLE sf_avatar_jobs ADD COLUMN revocation_pending INTEGER NOT NULL DEFAULT 0 CHECK (revocation_pending IN (0, 1))");
    }
    if (this.tableExists("sf_avatar_bridge_grants") && !this.tableColumns("sf_avatar_bridge_grants").has("revocation_pending")) {
      this.controlDb.exec("ALTER TABLE sf_avatar_bridge_grants ADD COLUMN revocation_pending INTEGER NOT NULL DEFAULT 0 CHECK (revocation_pending IN (0, 1))");
    }
    if (this.tableExists("sf_avatar_bridge_requests") && !this.tableColumns("sf_avatar_bridge_requests").has("revocation_pending")) {
      this.controlDb.exec("ALTER TABLE sf_avatar_bridge_requests ADD COLUMN revocation_pending INTEGER NOT NULL DEFAULT 0 CHECK (revocation_pending IN (0, 1))");
    }
    this.controlDb.exec(
      `CREATE TABLE IF NOT EXISTS sf_policy_revocation_commands (
        command_id    TEXT PRIMARY KEY,
        policy_id     TEXT NOT NULL,
        policy_epoch  INTEGER NOT NULL CHECK (typeof(policy_epoch) = 'integer' AND policy_epoch >= 1),
        command_kind  TEXT NOT NULL CHECK (command_kind IN ('clear_policy_cache', 'cancel_remote_worker', 'recheck_claim')),
        target_ref    TEXT NOT NULL DEFAULT '',
        payload_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
        status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'done', 'failed', 'cancelled')),
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      )`,
    );
    this.controlDb.exec(
      "CREATE INDEX IF NOT EXISTS idx_policy_revocation_commands_status ON sf_policy_revocation_commands (status, policy_epoch, created_at)",
    );
    this.controlDb.exec(
      "INSERT OR IGNORE INTO sf_meta (key, value, updated_at) VALUES ('policy_epoch', '0', '2026-01-01T00:00:00.000Z')",
    );
    this.revocationSchemaReady = true;
  }

  /** Global policy epoch (0 when the key was never seeded). */
  getPolicyEpoch(): number {
    try {
      const row = this.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'policy_epoch'").get();
      const value = Number(row?.value ?? 0);
      return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
    } catch {
      return 0;
    }
  }

  /** Must be called inside an open immediate transaction; returns the new epoch. */
  private bumpPolicyEpochTx(now: string): number {
    this.controlDb.prepare(
      "INSERT OR IGNORE INTO sf_meta (key, value, updated_at) VALUES ('policy_epoch', '0', ?)",
    ).run(now);
    this.controlDb.prepare(
      "UPDATE sf_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ? WHERE key = 'policy_epoch'",
    ).run(now);
    return this.getPolicyEpoch();
  }

  // ── External Executors (`sf_executors`) ───────────────────────────────────

  private mapExecutor(r: Record<string, unknown>): ExecutorView {
    return {
      executorId: String(r.executor_id),
      kind: String(r.kind) as ExecutorKind,
      name: String(r.name),
      command: String(r.command ?? ""),
      args: parseJsonSafe<string[]>(r.args_json, []),
      cwdPolicy: String(r.cwd_policy) as ExecutorCwdPolicy,
      capabilityTier: String(r.capability_tier) as ExecutorCapabilityTier,
      enabled: Number(r.enabled ?? 0) === 1,
      lastProbeStatus: String(r.last_probe_status ?? "unknown") as ExecutorProbeStatus,
      lastProbeAt: strOrNull(r.last_probe_at),
      lastProbeDetail: String(r.last_probe_detail ?? ""),
      config: parseJsonSafe<Record<string, unknown>>(r.config_json, {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listExecutors(): readonly ExecutorView[] {
    const rows = this.controlDb
      .prepare("SELECT * FROM sf_executors ORDER BY enabled DESC, created_at ASC")
      .all();
    return rows.map((r) => this.mapExecutor(r));
  }

  getExecutor(executorId: string): ExecutorView | null {
    const row = this.controlDb
      .prepare("SELECT * FROM sf_executors WHERE executor_id = ?")
      .get(executorId);
    return row ? this.mapExecutor(row) : null;
  }

  upsertExecutor(input: {
    readonly executorId?: string;
    readonly kind: ExecutorKind;
    readonly name: string;
    readonly command: string;
    readonly args?: readonly string[];
    readonly cwdPolicy?: ExecutorCwdPolicy;
    readonly capabilityTier?: ExecutorCapabilityTier;
    readonly enabled?: boolean;
    readonly config?: Record<string, unknown>;
  }): ExecutorView {
    const now = nowIso();
    const id = input.executorId?.trim() || nextId("executor");
    const existing = this.controlDb.prepare("SELECT executor_id FROM sf_executors WHERE executor_id = ?").get(id);
    if (existing) {
      this.controlDb
        .prepare(
          `UPDATE sf_executors
           SET kind = ?, name = ?, command = ?, args_json = ?, cwd_policy = ?,
               capability_tier = ?, enabled = ?, config_json = ?, updated_at = ?
           WHERE executor_id = ?`,
        )
        .run(
          input.kind,
          input.name.trim(),
          input.command.trim(),
          JSON.stringify(input.args ?? []),
          input.cwdPolicy ?? "project_root",
          input.capabilityTier ?? "local",
          input.enabled === false ? 0 : 1,
          JSON.stringify(input.config ?? {}),
          now,
          id,
        );
    } else {
      this.controlDb
        .prepare(
          `INSERT INTO sf_executors
           (executor_id, kind, name, command, args_json, cwd_policy, capability_tier, enabled,
            last_probe_status, last_probe_detail, config_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', '', ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.name.trim(),
          input.command.trim(),
          JSON.stringify(input.args ?? []),
          input.cwdPolicy ?? "project_root",
          input.capabilityTier ?? "local",
          input.enabled === false ? 0 : 1,
          JSON.stringify(input.config ?? {}),
          now,
          now,
        );
    }
    return this.getExecutor(id)!;
  }

  updateExecutorProbe(executorId: string, status: ExecutorProbeStatus, detail: string): ExecutorView | null {
    const existing = this.getExecutor(executorId);
    if (!existing) return null;
    const now = nowIso();
    this.controlDb
      .prepare(
        `UPDATE sf_executors
         SET last_probe_status = ?, last_probe_at = ?, last_probe_detail = ?, updated_at = ?
         WHERE executor_id = ?`,
      )
      .run(status, now, detail.slice(0, 500), now, executorId);
    return this.getExecutor(executorId);
  }

  deleteExecutor(executorId: string): boolean {
    const info = this.controlDb.prepare("DELETE FROM sf_executors WHERE executor_id = ?").run(executorId);
    return Number(info.changes ?? 0) > 0;
  }

  // ── 6-Layer Policies (`sf_policies`) & Immutable Audits (`sf_audit`) ──────

  listPolicies(): readonly PolicyView[] {
    const rows = this.controlDb
      .prepare("SELECT * FROM sf_policies ORDER BY revoked_at IS NOT NULL ASC, granted_at DESC")
      .all();
    return rows.map((r) => ({
      policyId: String(r.policy_id),
      subjectKind: String(r.subject_kind) as PolicyView["subjectKind"],
      subjectId: String(r.subject_id),
      capability: String(r.capability),
      scopeKind: String(r.scope_kind) as PolicyView["scopeKind"],
      scopeId: String(r.scope_id),
      effect: String(r.effect) as "allow" | "deny",
      constraints: parseJsonSafe<Record<string, unknown>>(r.constraints_json, {}),
      grantedBy: strOrNull(r.granted_by),
      grantedAt: String(r.granted_at),
      expiresAt: strOrNull(r.expires_at),
      revokedAt: strOrNull(r.revoked_at),
      reason: strOrNull(r.reason),
    }));
  }

  createPolicy(input: {
    readonly subjectKind: PolicyView["subjectKind"];
    readonly subjectId: string;
    readonly capability: string;
    readonly scopeKind: PolicyView["scopeKind"];
    readonly scopeId?: string;
    readonly effect: "allow" | "deny";
    readonly constraints?: Record<string, unknown>;
    readonly grantedBy: string;
    readonly expiresAt?: string | null;
    readonly reason?: string;
  }): PolicyView {
    const policyId = nextId("policy");
    const now = nowIso();
    return inImmediateTx(this.controlDb, () => {
      this.controlDb
        .prepare(
          `INSERT INTO sf_policies
           (policy_id, subject_kind, subject_id, capability, scope_kind, scope_id, effect,
            constraints_json, granted_by, granted_at, expires_at, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          policyId,
          input.subjectKind,
          input.subjectId.trim(),
          input.capability.trim(),
          input.scopeKind,
          (input.scopeId ?? "*").trim() || "*",
          input.effect,
          JSON.stringify(input.constraints ?? {}),
          input.grantedBy,
          now,
          input.expiresAt ?? null,
          input.reason?.trim() ?? "",
        );
      // P0-07: any policy mutation advances the global policy epoch so in-process policy caches
      // carrying an older epoch re-read the DB on the next evaluation.
      this.bumpPolicyEpochTx(now);
      return this.listPolicies().find((p) => p.policyId === policyId)!;
    });
  }

  /** Insert one row in the persistent policy-revocation command ledger (same tx as revoke). */
  private insertPolicyRevocationCommandTx(
    policyId: string,
    epoch: number,
    kind: "clear_policy_cache" | "cancel_remote_worker" | "recheck_claim",
    targetRef: string,
    payload: Record<string, unknown>,
    now: string,
  ): void {
    this.controlDb
      .prepare(
        `INSERT INTO sf_policy_revocation_commands
         (command_id, policy_id, policy_epoch, command_kind, target_ref, payload_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(`prc_${randomUUID()}`, policyId, epoch, kind, targetRef, JSON.stringify(payload), now, now);
  }

  /**
   * P0-07 revocation propagation inside revokePolicy's transaction:
   *   - mark affected active bridge grants / pending bridge requests / queued+dispatched+running
   *     execution records `revocation_pending = 1`;
   *   - for in-flight running/finalizing avatar jobs persist the existing cancel signal state
   *     (`cancel_requested = 1` -> AvatarRuntimeRunner writes cancel.json on its next tick);
   *   - write the three kinds of persistent revocation commands for post-commit dispatch:
   *     clear_policy_cache (always), cancel_remote_worker (in-flight jobs), recheck_claim (queued).
   */
  private propagatePolicyRevocationTx(policy: PolicyView, epoch: number, now: string): void {
    const cap = String(policy.capability ?? "").trim().toLowerCase();
    this.insertPolicyRevocationCommandTx(
      policy.policyId,
      epoch,
      "clear_policy_cache",
      "global",
      {
        policyId: policy.policyId,
        policyEpoch: epoch,
        capability: cap,
        subjectKind: String(policy.subjectKind),
        subjectId: String(policy.subjectId),
      },
      now,
    );
    if (cap !== "avatar.use") return;
    if (String(policy.subjectKind) !== "bot") return;

    const botId = String(policy.subjectId);
    const scopeKind = String(policy.scopeKind ?? "");
    const scopeId = String(policy.scopeId ?? "*");
    const jobs = this.controlDb
      .prepare(
        `SELECT job_id, endpoint_id, project_id, status, cancel_requested
         FROM sf_avatar_jobs
         WHERE bot_id = ? AND status IN ('queued', 'dispatched', 'running', 'finalizing')`,
      )
      .all(botId);
    for (const row of jobs) {
      const jobId = String(row.job_id);
      const jobStatus = String(row.status);
      if (scopeKind === "project" && scopeId !== "*" && String(row.project_id) !== scopeId) continue;
      this.controlDb.prepare("UPDATE sf_avatar_jobs SET revocation_pending = 1 WHERE job_id = ?").run(jobId);
      if (jobStatus === "running" || jobStatus === "finalizing") {
        if (Number(row.cancel_requested ?? 0) === 0) {
          this.controlDb
            .prepare(
              "UPDATE sf_avatar_jobs SET cancel_requested = 1, cancel_requested_at = ?, cancelled_by = ? WHERE job_id = ?",
            )
            .run(now, `policy_revoked:${policy.policyId}`, jobId);
        }
        this.controlDb
          .prepare(
            "UPDATE sf_avatar_outbox SET state = 'cancelling', updated_at = ? WHERE topic = 'job_dispatch' AND ref_id = ? AND state = 'claimed'",
          )
          .run(now, jobId);
        this.insertPolicyRevocationCommandTx(
          policy.policyId,
          epoch,
          "cancel_remote_worker",
          jobId,
          { jobId, endpointId: String(row.endpoint_id), policyId: policy.policyId, policyEpoch: epoch },
          now,
        );
      } else {
        this.insertPolicyRevocationCommandTx(
          policy.policyId,
          epoch,
          "recheck_claim",
          jobId,
          { jobId, endpointId: String(row.endpoint_id), policyId: policy.policyId, policyEpoch: epoch },
          now,
        );
      }
    }
    const grants = this.controlDb
      .prepare(
        `SELECT g.grant_id, e.project_id
         FROM sf_avatar_bridge_grants g JOIN sf_avatar_endpoints e ON e.endpoint_id = g.endpoint_id
         WHERE g.status = 'active' AND e.bot_id = ?`,
      )
      .all(botId);
    for (const g of grants) {
      if (scopeKind === "project" && scopeId !== "*" && String(g.project_id) !== scopeId) continue;
      this.controlDb.prepare("UPDATE sf_avatar_bridge_grants SET revocation_pending = 1 WHERE grant_id = ?").run(String(g.grant_id));
    }
    const requests = this.controlDb
      .prepare(
        `SELECT r.bridge_request_id, j.project_id
         FROM sf_avatar_bridge_requests r JOIN sf_avatar_jobs j ON j.job_id = r.job_id
         WHERE r.status = 'pending' AND j.bot_id = ?`,
      )
      .all(botId);
    for (const r of requests) {
      if (scopeKind === "project" && scopeId !== "*" && String(r.project_id) !== scopeId) continue;
      this.controlDb.prepare("UPDATE sf_avatar_bridge_requests SET revocation_pending = 1 WHERE bridge_request_id = ?").run(String(r.bridge_request_id));
    }
  }

  revokePolicy(policyId: string, reason?: string): PolicyView | null {
    const now = nowIso();
    this.ensureRevocationSchema();
    return inImmediateTx(this.controlDb, () => {
      const info = this.controlDb
        .prepare("UPDATE sf_policies SET revoked_at = ?, reason = COALESCE(NULLIF(?, ''), reason) WHERE policy_id = ? AND revoked_at IS NULL")
        .run(now, reason ?? "", policyId);
      if (Number(info.changes ?? 0) === 0) return null;
      const revoked = this.listPolicies().find((p) => p.policyId === policyId) ?? null;
      const epoch = this.bumpPolicyEpochTx(now);
      if (revoked) this.propagatePolicyRevocationTx(revoked, epoch, now);
      return revoked;
    });
  }

  /** Read the persistent revocation command ledger (for dispatchers and P0-07 tests). */
  listPolicyRevocationCommands(filter?: {
    readonly status?: string;
    readonly policyId?: string;
    readonly limit?: number;
  }): readonly PolicyRevocationCommandView[] {
    if (!this.tableExists("sf_policy_revocation_commands")) return [];
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.status) { where.push("status = ?"); params.push(filter.status); }
    if (filter?.policyId) { where.push("policy_id = ?"); params.push(filter.policyId); }
    const sql = `SELECT * FROM sf_policy_revocation_commands ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, rowid ASC LIMIT ?`;
    return this.controlDb.prepare(sql).all(...params, Math.max(1, Math.min(500, Math.floor(filter?.limit ?? 200)))).map((r) => ({
      commandId: String(r.command_id),
      policyId: String(r.policy_id),
      policyEpoch: Number(r.policy_epoch),
      commandKind: String(r.command_kind),
      targetRef: String(r.target_ref ?? ""),
      payload: parseJsonSafe<Record<string, unknown>>(r.payload_json, {}),
      status: String(r.status),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  listAudits(limit: number = 60): readonly AuditRowView[] {
    // `ts` alone lets SQLite walk `idx_sf_audit_ts` backwards: adding the old `, rowid DESC`
    // tie-breaker forced a `TEMP B-TREE` over 32k rows even though `audit_id` is a monotonic ULID.
    const rows = this.controlDb
      .prepare("SELECT * FROM sf_audit ORDER BY ts DESC LIMIT ?")
      .all(Math.max(1, Math.min(200, limit)));
    return rows.map((r) => ({
      auditId: String(r.audit_id),
      ts: String(r.ts),
      actorKind: String(r.actor_kind),
      actorId: String(r.actor_id),
      action: String(r.action),
      targetKind: String(r.target_kind ?? ""),
      targetId: String(r.target_id ?? ""),
      decision: String(r.decision) as "allow" | "deny",
      reason: String(r.reason ?? ""),
      traceId: String(r.trace_id),
      eventId: strOrNull(r.event_id),
      onBehalfOf: strOrNull(r.on_behalf_of),
      recordedBy: r.recorded_by === null || r.recorded_by === undefined ? "dsh-superfish" : String(r.recorded_by),
      delegationRef: strOrNull(r.delegation_ref),
    }));
  }

  // ── Layer 5/6 Outbound Approvals (`sf_approvals`) ─────────────────────────

  createOutboundApproval(params: {
    readonly executorId: string;
    readonly summary: string;
    readonly requestedBy: string;
    /** P0-07: digest of the exact action this approval allows (bound at request time). */
    readonly boundActionDigest?: string | null;
    /** P0-07: ISO expiry of this approval (null = no expiry, evaluated as expires_at IS NULL). */
    readonly expiresAt?: string | null;
  }): { readonly approvalId: string; readonly status: string } {
    const approvalId = nextId("approval");
    const now = nowIso();
    this.ensureOutboundApprovalSchema();
    this.controlDb
      .prepare(
        `INSERT INTO sf_approvals
         (approval_id, subject_kind, subject_id, requested_by, requested_at, status, ready_state, story_card_json, note,
          bound_action_digest, expires_at)
         VALUES (?, 'executor_outbound', ?, ?, ?, 'pending', 'ready', ?, ?, ?, ?)`,
      )
      .run(
        approvalId,
        params.executorId,
        params.requestedBy,
        now,
        JSON.stringify({ headline: params.summary, kind: "executor_outbound" }),
        params.summary,
        params.boundActionDigest ?? null,
        params.expiresAt ?? null,
      );
    return { approvalId, status: "pending" };
  }

  approveOutboundRequest(
    approvalId: string,
    actorId: string,
    options?: { readonly boundActionDigest?: string | null; readonly expiresAt?: string | null },
  ): boolean {
    const now = nowIso();
    this.ensureOutboundApprovalSchema();
    const info = this.controlDb
      .prepare(
        `UPDATE sf_approvals
         SET status = 'approved', ready_state = 'decided', decided_by = ?, decided_at = ?,
             bound_action_digest = COALESCE(?, bound_action_digest),
             expires_at = COALESCE(?, expires_at)
         WHERE approval_id = ? AND status = 'pending' AND subject_kind = 'executor_outbound'`,
      )
      .run(actorId, now, options?.boundActionDigest ?? null, options?.expiresAt ?? null, approvalId);
    return Number(info.changes ?? 0) > 0;
  }

  isOutboundApprovalVerified(approvalId: string, executorId: string): boolean {
    // P0-07/R2: a consumed or expired approval is NOT valid evidence — otherwise an approval
    // consumed by ChannelNotifier could be re-used by ExternalExecutorRunner (cross-consumer).
    const row = this.controlDb
      .prepare(
        `SELECT approval_id FROM sf_approvals
         WHERE approval_id = ? AND subject_kind = 'executor_outbound' AND subject_id = ? AND status = 'approved'
           AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(approvalId, executorId, nowIso());
    return Boolean(row);
  }

  /**
   * P0-07 / SEC-T06: single-use conditional consumption of an outbound approval.
   *
   * Pure synchronous short transaction: `inImmediateTx` is a WeakMap depth counter with no
   * AsyncLocalStorage — callers MUST NOT await anything inside this transaction (HF-TX-1).
   * The one conditional UPDATE is the whole gate; 0 affected rows means the approval is invalid,
   * already consumed, expired or bound to a different action → throw and roll back.
   */
  consumeOutboundApprovalTx(input: ConsumeOutboundApprovalInput): ConsumeOutboundApprovalResult {
    const approvalId = typeof input?.approvalId === "string" ? input.approvalId.trim() : "";
    const actionDigest = typeof input?.actionDigest === "string" ? input.actionDigest.trim().toLowerCase() : "";
    const consumerRef = typeof input?.consumerRef === "string" ? input.consumerRef.trim() : "";
    const executorId = typeof input?.executorId === "string" ? input.executorId.trim() : "";
    const now = typeof input?.nowIso === "string" && input.nowIso.trim().length > 0 ? input.nowIso.trim() : nowIso();
    if (!approvalId || !actionDigest || !consumerRef) {
      throw new OutboundApprovalConsumeError("外发审批核销参数缺失（approvalId/actionDigest/consumerRef）");
    }
    this.ensureOutboundApprovalSchema();
    return inImmediateTx(this.controlDb, () => {
      const sql = `UPDATE sf_approvals
           SET consumed_at = ?, consumed_by_action = ?
           WHERE approval_id = ?
             AND subject_kind = 'executor_outbound'
             AND status = 'approved'
             AND consumed_at IS NULL
             AND bound_action_digest = ?
             AND (expires_at IS NULL OR expires_at > ?)${executorId ? "\n             AND subject_id = ?" : ""}`;
      const info = executorId
        ? this.controlDb.prepare(sql).run(now, consumerRef, approvalId, actionDigest, now, executorId)
        : this.controlDb.prepare(sql).run(now, consumerRef, approvalId, actionDigest, now);
      if (Number(info.changes ?? 0) !== 1) {
        throw new OutboundApprovalConsumeError(`外发审批核销失败：${OUTBOUND_APPROVAL_INVALID_OR_CONSUMED}`);
      }
      return { approvalId, consumedAt: now, consumedByAction: consumerRef };
    });
  }

  /** True once an outbound approval has been consumed (consumed_at is the one truth). */
  isOutboundApprovalConsumed(approvalId: string): boolean {
    const row = this.controlDb.prepare("SELECT consumed_at FROM sf_approvals WHERE approval_id = ?").get(approvalId);
    return Boolean(row && row.consumed_at !== null && row.consumed_at !== undefined);
  }

  // ── Destructive System Intents (`sf_destructive_intents`, v2.7 C2 #7) ────
  //
  // The table shipped in `control/0001` but had ZERO writers: `phase` only has
  // ('pending' | 'deleted' | 'failed'), `settled_at` must be NULL exactly while pending, and
  // `phase = 'failed'` requires a non-empty `error_code`. Those CHECKs drive the mapping below:
  //   approve  -> phase 'deleted' (only after the engine really forgot the memory)
  //   reject   -> phase 'failed'  with error_code 'OWNER_REJECTED'
  private mapDestructiveIntent(r: Record<string, unknown>): DestructiveIntentView {
    return {
      intentId: String(r.intent_id),
      action: String(r.action) as DestructiveIntentView["action"],
      subjectKind: String(r.subject_kind) as DestructiveIntentView["subjectKind"],
      subjectId: String(r.subject_id),
      scopeKind: String(r.scope_kind ?? ""),
      scopeId: String(r.scope_id ?? ""),
      contentHash: String(r.content_hash ?? ""),
      token: String(r.token),
      phase: String(r.phase) as DestructiveIntentView["phase"],
      reason: String(r.reason ?? ""),
      requestedBy: String(r.requested_by),
      approvedBy: String(r.approved_by ?? ""),
      errorCode: String(r.error_code ?? ""),
      recordedAt: String(r.recorded_at),
      settledAt: strOrNull(r.settled_at),
    };
  }

  getDestructiveIntent(intentId: string): DestructiveIntentView | null {
    const cleanId = typeof intentId === "string" ? intentId.trim() : "";
    if (!cleanId) return null;
    const row = this.controlDb
      .prepare("SELECT * FROM sf_destructive_intents WHERE intent_id = ? LIMIT 1")
      .get(cleanId);
    return row ? this.mapDestructiveIntent(row) : null;
  }

  listDestructiveIntents(filter?: {
    readonly phase?: "pending" | "deleted" | "failed";
    readonly limit?: number;
  }): readonly DestructiveIntentView[] {
    const where = filter?.phase ? "WHERE phase = ?" : "";
    const params: unknown[] = filter?.phase ? [filter.phase] : [];
    const limit = Math.max(1, Math.min(200, Math.floor(filter?.limit ?? 50)));
    return this.controlDb
      .prepare(`SELECT * FROM sf_destructive_intents ${where} ORDER BY recorded_at DESC, intent_id DESC LIMIT ?`)
      .all(...params, limit)
      .map((r) => this.mapDestructiveIntent(r));
  }

  createDestructiveIntent(input: {
    readonly action?: "memory.forget";
    readonly subjectId: string;
    readonly reason: string;
    readonly requestedBy: string;
  }):
    | { readonly ok: true; readonly intent: DestructiveIntentView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const subjectId = typeof input.subjectId === "string" ? input.subjectId.trim() : "";
    if (!subjectId) {
      return { ok: false, code: "INVALID_DESTRUCTIVE_SUBJECT", message: "破坏性意向必须指定目标记忆 ID" };
    }
    const requestedBy = typeof input.requestedBy === "string" ? input.requestedBy.trim() : "";
    if (!requestedBy) {
      return { ok: false, code: "INVALID_REQUESTER", message: "破坏性意向必须记录发起人" };
    }
    if (input.action !== undefined && input.action !== "memory.forget") {
      return { ok: false, code: "UNSUPPORTED_DESTRUCTIVE_ACTION", message: `不支持的破坏性动作：${String(input.action)}` };
    }
    const mem = this.memoryDb
      .prepare("SELECT entry_id, scope_kind, scope_id, content_hash, status FROM mem_entries WHERE entry_id = ? LIMIT 1")
      .get(subjectId);
    if (!mem) {
      return { ok: false, code: "MEMORY_NOT_FOUND", message: `未找到目标记忆：${subjectId}` };
    }
    if (String(mem.status) === "forgotten") {
      return { ok: false, code: "MEMORY_ALREADY_FORGOTTEN", message: `记忆 ${subjectId} 已被永久遗忘` };
    }

    const intentId = nextId("intent");
    const now = nowIso();
    const token = sha256Hex(`${intentId}|${subjectId}|${now}`).slice(0, 32);
    this.controlDb
      .prepare(
        `INSERT INTO sf_destructive_intents
         (intent_id, action, subject_kind, subject_id, scope_kind, scope_id, content_hash, token,
          phase, reason, requested_by, approved_by, error_code, recorded_at, settled_at)
         VALUES (?, 'memory.forget', 'memory', ?, ?, ?, ?, ?, 'pending', ?, ?, '', '', ?, NULL)`,
      )
      .run(
        intentId,
        subjectId,
        String(mem.scope_kind ?? ""),
        String(mem.scope_id ?? ""),
        String(mem.content_hash ?? ""),
        token,
        (input.reason ?? "").trim().slice(0, 500),
        requestedBy,
        now,
      );
    return { ok: true, intent: this.getDestructiveIntent(intentId)! };
  }

  /**
   * Settles a pending intent. `approve` assumes the engine has ALREADY completed the destructive
   * operation in the same decision flow (it marks `deleted` only then); `reject` records `failed`
   * with `OWNER_REJECTED`. Both refuse to touch a non-pending row.
   */
  decideDestructiveIntent(params: {
    readonly intentId: string;
    readonly decision: "approve" | "reject";
    readonly actorId: string;
    readonly note?: string;
    /** Overrides the default `OWNER_REJECTED` failure code (e.g. the blocking engine error). */
    readonly errorCode?: string;
  }):
    | { readonly ok: true; readonly intent: DestructiveIntentView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const cleanId = typeof params.intentId === "string" ? params.intentId.trim() : "";
    if (!cleanId) return { ok: false, code: "INTENT_NOT_FOUND", message: "意向 ID 不能为空" };
    const existing = this.getDestructiveIntent(cleanId);
    if (!existing) return { ok: false, code: "INTENT_NOT_FOUND", message: `未找到破坏性意向：${cleanId}` };
    if (existing.phase !== "pending") {
      return { ok: false, code: "INTENT_NOT_PENDING", message: `意向 ${cleanId} 已结算（phase=${existing.phase}）` };
    }

    const now = nowIso();
    const actor = typeof params.actorId === "string" && params.actorId.trim().length > 0 ? params.actorId.trim() : "owner";
    const note = typeof params.note === "string" ? params.note.trim() : "";
    const reason = note ? `${existing.reason}${existing.reason ? " | " : ""}${note}` : existing.reason;
    const errorCode =
      typeof params.errorCode === "string" && params.errorCode.trim().length > 0
        ? params.errorCode.trim().slice(0, 64)
        : "OWNER_REJECTED";

    const info =
      params.decision === "approve"
        ? this.controlDb
            .prepare(
              `UPDATE sf_destructive_intents
               SET phase = 'deleted', approved_by = ?, settled_at = ?, reason = ?
               WHERE intent_id = ? AND phase = 'pending'`,
            )
            .run(actor, now, reason, cleanId)
        : this.controlDb
            .prepare(
              `UPDATE sf_destructive_intents
               SET phase = 'failed', approved_by = ?, settled_at = ?, error_code = ?, reason = ?
               WHERE intent_id = ? AND phase = 'pending'`,
            )
            .run(actor, now, errorCode, reason, cleanId);
    if (Number(info.changes ?? 0) === 0) {
      return { ok: false, code: "INTENT_NOT_PENDING", message: `意向 ${cleanId} 状态已被并发修改` };
    }
    return { ok: true, intent: this.getDestructiveIntent(cleanId)! };
  }

  // ── AI Budgets & Deciders (`sf_ai_budget`, `sf_deciders`) ─────────────────

  listBudgets(): readonly AiBudgetView[] {
    const rows = this.controlDb.prepare("SELECT * FROM sf_ai_budget ORDER BY scope ASC").all();
    return rows.map((r) => ({
      scope: String(r.scope),
      limitUnits: Number(r.limit_units),
      updatedAt: String(r.updated_at),
    }));
  }

  setBudgetLimit(scope: string, limitUnits: number): AiBudgetView {
    const now = nowIso();
    const cleanScope = scope.trim() || "global";
    const safeLimit = Math.max(0, Math.floor(limitUnits));
    this.controlDb
      .prepare(
        `INSERT INTO sf_ai_budget (scope, limit_units, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET limit_units = excluded.limit_units, updated_at = excluded.updated_at`,
      )
      .run(cleanScope, safeLimit, now);
    return { scope: cleanScope, limitUnits: safeLimit, updatedAt: now };
  }

  listDeciders(): readonly DeciderView[] {
    const rows = this.controlDb.prepare("SELECT * FROM sf_deciders ORDER BY enabled DESC, created_at ASC").all();
    return rows.map((r) => this.toDeciderView(r));
  }

  /**
   * v2.7 B4 — persist one decider routing decision.
   *
   * `sf_decider_calls` has shipped since control/0001 but had ZERO `INSERT` statements anywhere in
   * the repo, so "which decider routed this call, and on what basis" was never recorded. This is the
   * missing write path; the table's own CHECKs enforce the human/decider invariant.
   */
  recordDeciderCall(params: {
    readonly decidedKind: "human" | "decider";
    readonly decidedBy: string;
    readonly deciderId?: string | null;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly decision: string;
    readonly basisRef: string;
    readonly evidence?: Record<string, unknown>;
  }): { readonly callId: string } {
    const callId = nextId("deciderCall");
    const now = nowIso();
    this.controlDb
      .prepare(
        `INSERT INTO sf_decider_calls
         (call_id, decided_kind, decided_by, decider_id, target_kind, target_ref, decision, basis_ref, evidence_json, decided_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        callId,
        params.decidedKind,
        params.decidedBy,
        params.decidedKind === "decider" ? (params.deciderId ?? null) : null,
        params.targetKind,
        params.targetRef,
        params.decision,
        params.basisRef,
        JSON.stringify(params.evidence ?? {}),
        now,
        now,
      );
    return { callId };
  }

  upsertDecider(input: {
    readonly deciderId?: string;
    readonly kind: string;
    readonly tierTag: string;
    readonly targetKind: "model" | "impl";
    readonly targetRef: string;
    readonly enabled?: boolean;
  }): DeciderView {
    const now = nowIso();
    const id = input.deciderId?.trim() || nextId("decider");
    const normalizedRef = input.targetRef.startsWith(`${input.targetKind}:`)
      ? input.targetRef
      : `${input.targetKind}:${input.targetRef}`;
    const existing = this.controlDb.prepare("SELECT decider_id FROM sf_deciders WHERE decider_id = ?").get(id);
    if (existing) {
      this.controlDb
        .prepare(
          `UPDATE sf_deciders
           SET kind = ?, tier_tag = ?, target_kind = ?, target_ref = ?, enabled = ?, updated_at = ?
           WHERE decider_id = ?`,
        )
        .run(input.kind.trim(), input.tierTag.trim(), input.targetKind, normalizedRef, input.enabled === false ? 0 : 1, now, id);
    } else {
      this.controlDb
        .prepare(
          `INSERT INTO sf_deciders (decider_id, kind, tier_tag, target_kind, target_ref, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.kind.trim(), input.tierTag.trim(), input.targetKind, normalizedRef, input.enabled === false ? 0 : 1, now, now);
    }
    return this.listDeciders().find((d) => d.deciderId === id)!;
  }

  /**
   * FK-safe decider deletion (v2.6).
   *
   * `sf_ai_tasks.decider_id` has an `ON DELETE NO ACTION` FK plus the CHECK constraint
   * `status <> 'running' OR decider_id IS NOT NULL`: a bare `DELETE FROM sf_deciders` either fails
   * on the FK or, if we detached first, explodes on the CHECK for running tasks. The single
   * correct order is therefore: probe existence → refuse while a task is running → detach every
   * non-running task (history keeps `target_kind` / `target_ref`) → delete the decider row.
   */
  deleteDecider(deciderId: string): DeciderDeleteResult {
    const cleanId = typeof deciderId === "string" ? deciderId.trim() : "";
    if (!cleanId) return { ok: false, code: "DECIDER_NOT_FOUND" };
    const existing = this.controlDb
      .prepare("SELECT * FROM sf_deciders WHERE decider_id = ? LIMIT 1")
      .get(cleanId);
    if (!existing) return { ok: false, code: "DECIDER_NOT_FOUND" };

    const deleted = this.toDeciderView(existing);
    return inImmediateTx(this.controlDb, () => {
      const runningRow = this.controlDb
        .prepare("SELECT count(*) AS n FROM sf_ai_tasks WHERE decider_id = ? AND status = 'running'")
        .get(cleanId);
      const runningTasks = Number(runningRow?.n ?? 0);
      if (runningTasks > 0) {
        return { ok: false as const, code: "DECIDER_IN_USE" as const, runningTasks };
      }

      const detach = this.controlDb
        .prepare("UPDATE sf_ai_tasks SET decider_id = NULL WHERE decider_id = ? AND status <> 'running'")
        .run(cleanId);
      const detachedTasks = Number(detach.changes ?? 0);

      this.controlDb.prepare("DELETE FROM sf_deciders WHERE decider_id = ?").run(cleanId);
      return { ok: true as const, deleted, detachedTasks };
    });
  }

  private toDeciderView(r: Record<string, unknown>): DeciderView {
    return {
      deciderId: String(r.decider_id),
      kind: String(r.kind),
      tierTag: String(r.tier_tag),
      targetKind: String(r.target_kind) as "model" | "impl",
      targetRef: String(r.target_ref),
      enabled: Number(r.enabled) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // ── Tiered Online Hot Backup (`sqlite.backup`) ────────────────────────────

  private readCorpusVolumesSummary(db: SqlDatabase): readonly BackupCorpusVolumeSummary[] {
    try {
      const rows = db
        .prepare("SELECT volume_id, file_name, sha256, status FROM corpus_volumes ORDER BY sealed_at DESC")
        .all();
      return rows.map((r) => ({
        volumeId: String(r.volume_id),
        fileName: String(r.file_name),
        sha256: String(r.sha256 ?? ""),
        status: String(r.status ?? "sealed"),
      }));
    } catch {
      return [];
    }
  }

  async runOnlineBackup(options?: RunOnlineBackupOptions): Promise<TieredBackupManifestView> {
    const includeCorpus = options?.includeCorpus !== false;
    const now = nowIso();
    const stamp = now.replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
    const backupId = `bkp_${stamp}`;
    const backupsRoot = join(this.dataDir, "backups");
    const backupDir = join(backupsRoot, backupId);
    mkdirSync(backupDir, { recursive: true });

    const targets: Array<{ readonly name: BackupEntryView["name"]; readonly db: SqlDatabase }> = [
      { name: "control.sqlite", db: this.controlDb },
      { name: "memory.sqlite", db: this.memoryDb },
    ];

    const customCorpusPath =
      typeof options?.corpusDbPath === "string" && options.corpusDbPath.trim().length > 0
        ? options.corpusDbPath.trim()
        : null;

    const needCorpusHandle = includeCorpus || options?.corpusVolumesSummary === undefined;
    // `this.corpusDb` may be SqliteStorage's dynamic read-only facade (not a native handle).
    // backupSqlite() unwraps that facade to the live native handle through its alias resolver,
    // including the degraded in-memory corpus fallback when the on-disk path is unavailable.
    const tempCorpusDb: SqlDatabase | null =
      needCorpusHandle && customCorpusPath && existsSync(customCorpusPath)
        ? openSqlite(customCorpusPath, { readOnly: true })
        : null;
    try {
      const effectiveCorpusDb = tempCorpusDb ?? this.corpusDb;

      if (includeCorpus) {
        targets.push({ name: "corpus.sqlite", db: effectiveCorpusDb });
      }

      const files: BackupEntryView[] = [];
      for (const t of targets) {
        const dest = join(backupDir, t.name);
        await backupSqlite(t.db, dest);
        const st = statSync(dest);
        files.push({
          name: t.name,
          sizeBytes: st.size,
          sha256: await sha256FileStream(dest),
        });
      }

      const corpusVolumesSummary: readonly BackupCorpusVolumeSummary[] =
        options?.corpusVolumesSummary !== undefined
          ? options.corpusVolumesSummary.map((v) => ({
              volumeId: v.volumeId,
              fileName: v.fileName,
              sha256: v.sha256,
              status: v.status,
            }))
          : this.readCorpusVolumesSummary(effectiveCorpusDb);

      const skippedDatabases: readonly string[] = includeCorpus ? [] : ["corpus.sqlite"];

      const manifest: TieredBackupManifestView = {
        backupId,
        backupDir,
        createdAt: now,
        mode: includeCorpus ? "full" : "fast",
        includeCorpus,
        files,
        skippedDatabases,
        ...(customCorpusPath ? { corpusDbPath: customCorpusPath } : {}),
        corpusVolumesSummary,
      };
      atomicWriteFile(join(backupDir, "backup-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      return manifest;
    } finally {
      if (tempCorpusDb) {
        try {
          tempCorpusDb.close();
        } catch {
          // ignore
        }
      }
    }
  }

  /** Alias for `runOnlineBackup` with identical tiered options & manifest semantics. */
  runHotBackup(options?: RunOnlineBackupOptions): Promise<TieredBackupManifestView> {
    return this.runOnlineBackup(options);
  }

  listBackups(): readonly TieredBackupManifestView[] {
    const backupsRoot = join(this.dataDir, "backups");
    if (!existsSync(backupsRoot)) return [];
    const entries = readdirSync(backupsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();

    const manifests: TieredBackupManifestView[] = [];
    for (const name of entries.slice(0, 20)) {
      const mPath = join(backupsRoot, name, "backup-manifest.json");
      if (!existsSync(mPath)) continue;
      try {
        manifests.push(JSON.parse(readFileSync(mPath, "utf8")) as TieredBackupManifestView);
      } catch {
        // skip unreadable manifest
      }
    }
    return manifests;
  }
}
