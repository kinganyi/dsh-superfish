/**
 * M5 Storage Delegate — External Executors (`sf_executors`), 6-Layer Policies (`sf_policies`),
 * Immutable Audits (`sf_audit`), Budgets & Deciders (`sf_ai_budget`, `sf_deciders`),
 * Layer 5/6 Outbound Approvals (`sf_approvals`), and 3-DB Online Hot Backup (`backupSqlite`).
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  AiBudgetView,
  AuditRowView,
  BackupEntryView,
  BackupManifestView,
  DeciderView,
  ExecutorCapabilityTier,
  ExecutorCwdPolicy,
  ExecutorKind,
  ExecutorProbeStatus,
  ExecutorView,
  PolicyView,
} from "../domain/executors-policy.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { backupSqlite, openSqlite, type SqlDatabase } from "./sqlite-engine.ts";
import { atomicWriteFile } from "./versioned-file-store.ts";

export interface BackupCorpusVolumeSummary {
  readonly volumeId: string;
  readonly fileName: string;
  readonly sha256: string;
  readonly status: string;
}

export interface RunOnlineBackupOptions {
  readonly includeCorpus?: boolean;
  readonly corpusDbPath?: string;
  readonly corpusVolumesSummary?: readonly BackupCorpusVolumeSummary[];
}

export interface TieredBackupManifestView extends BackupManifestView {
  readonly mode?: "fast" | "full";
  readonly includeCorpus?: boolean;
  readonly skippedDatabases?: readonly string[];
  readonly corpusDbPath?: string | null;
  readonly corpusVolumesSummary?: readonly BackupCorpusVolumeSummary[];
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("error", (err) => {
      rejectHash(err);
    });
    stream.on("end", () => {
      resolveHash(hash.digest("hex"));
    });
  });
}

export class M5ExecutorsPolicyStore {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase;
  private readonly corpusDb: SqlDatabase;
  private readonly dataDir: string;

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
    return this.listPolicies().find((p) => p.policyId === policyId)!;
  }

  revokePolicy(policyId: string, reason?: string): PolicyView | null {
    const now = nowIso();
    const info = this.controlDb
      .prepare("UPDATE sf_policies SET revoked_at = ?, reason = COALESCE(NULLIF(?, ''), reason) WHERE policy_id = ? AND revoked_at IS NULL")
      .run(now, reason ?? "", policyId);
    if (Number(info.changes ?? 0) === 0) return null;
    return this.listPolicies().find((p) => p.policyId === policyId) ?? null;
  }

  listAudits(limit: number = 60): readonly AuditRowView[] {
    const rows = this.controlDb
      .prepare("SELECT * FROM sf_audit ORDER BY ts DESC, rowid DESC LIMIT ?")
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
  }): { readonly approvalId: string; readonly status: string } {
    const approvalId = nextId("approval");
    const now = nowIso();
    this.controlDb
      .prepare(
        `INSERT INTO sf_approvals
         (approval_id, subject_kind, subject_id, requested_by, requested_at, status, ready_state, story_card_json, note)
         VALUES (?, 'executor_outbound', ?, ?, ?, 'pending', 'ready', ?, ?)`,
      )
      .run(
        approvalId,
        params.executorId,
        params.requestedBy,
        now,
        JSON.stringify({ headline: params.summary, kind: "executor_outbound" }),
        params.summary,
      );
    return { approvalId, status: "pending" };
  }

  approveOutboundRequest(approvalId: string, actorId: string): boolean {
    const now = nowIso();
    const info = this.controlDb
      .prepare(
        `UPDATE sf_approvals
         SET status = 'approved', ready_state = 'decided', decided_by = ?, decided_at = ?
         WHERE approval_id = ? AND status = 'pending' AND subject_kind = 'executor_outbound'`,
      )
      .run(actorId, now, approvalId);
    return Number(info.changes ?? 0) > 0;
  }

  isOutboundApprovalVerified(approvalId: string, executorId: string): boolean {
    const row = this.controlDb
      .prepare(
        `SELECT approval_id FROM sf_approvals
         WHERE approval_id = ? AND subject_kind = 'executor_outbound' AND subject_id = ? AND status = 'approved'`,
      )
      .get(approvalId, executorId);
    return Boolean(row);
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
    return rows.map((r) => ({
      deciderId: String(r.decider_id),
      kind: String(r.kind),
      tierTag: String(r.tier_tag),
      targetKind: String(r.target_kind) as "model" | "impl",
      targetRef: String(r.target_ref),
      enabled: Number(r.enabled) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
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
          sha256: await sha256File(dest),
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
