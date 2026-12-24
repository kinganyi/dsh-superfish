/**
 * v3.2 Remote Station storage delegate — `sf_runtime_nodes` + `sf_station_tasks`.
 *
 * Thin synchronous SQL only. Transaction boundaries, state-machine validation, four-slot
 * event/audit attribution and refresh effects live in the Engine (`SuperfishEngine`).
 * No credentials are stored; no network / SSH / filesystem I/O happens here.
 */
import { nextId, nowIso } from "../domain/ids.ts";
import type {
  NormalizedRuntimeNodeProbe,
  RuntimeNodeProbeStatus,
  RuntimeNodeView,
  StationTaskArtifact,
  StationTaskRowInsert,
  StationTaskStatePatch,
  StationTaskStatus,
  StationTaskView,
} from "../domain/runtime-stations.ts";
import type { SqlDatabase } from "./sqlite-engine.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";

const TASK_SELECT = `SELECT t.*, n.name AS live_node_name
  FROM sf_station_tasks t
  LEFT JOIN sf_runtime_nodes n ON n.node_id = t.node_id`;

const ACTIVE_TASK_PREDICATE =
  `(t.status IN ('queued', 'submitted', 'accepted', 'running', 'completed')
    OR (t.status = 'replied' AND t.acked_at IS NULL)
    OR (t.status = 'failed' AND t.acked_at IS NULL))`;

/**
 * A seat is routable only while it is active AND its project is not archived AND its BOT is not
 * retired. Active rows left behind by the old 0016 backfill (archived project / retired BOT) are
 * stale bindings: they must not count as in-use, route work, or keep the node RESTRICT-locked.
 */
const ROUTABLE_MEMBERSHIP_PREDICATE = `status = 'active'
  AND EXISTS (SELECT 1 FROM sf_projects p
              WHERE p.project_id = sf_project_memberships.project_id AND p.status <> 'archived')
  AND EXISTS (SELECT 1 FROM sf_bots b
              WHERE b.bot_id = sf_project_memberships.bot_id AND b.status <> 'retired')`;

function asRecord(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

export interface MembershipRuntimeNodeCasOptions {
  readonly expectedRuntimeNodeId?: string | null;
  readonly expectedBindingEpoch?: number;
}

export class M5RuntimeStationStore {
  private readonly db: SqlDatabase;
  private bindingEpochColumnReady = false;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  // ── Runtime nodes ─────────────────────────────────────────────────────────

  private mapRuntimeNode(r: Record<string, unknown>): RuntimeNodeView {
    return {
      nodeId: String(r.node_id),
      name: String(r.name),
      transport: "ssh",
      host: String(r.host),
      sshUser: String(r.ssh_user),
      port: Number(r.port ?? 22),
      workDir: String(r.work_dir),
      nodeExe: String(r.node_exe ?? ""),
      dshEntry: String(r.dsh_entry ?? ""),
      dshHome: String(r.dsh_home ?? ""),
      profile: String(r.profile ?? ""),
      enabled: Number(r.enabled ?? 0) === 1,
      lastProbeStatus: String(r.last_probe_status ?? "unknown") as RuntimeNodeProbeStatus,
      lastProbeDetail: String(r.last_probe_detail ?? ""),
      lastProbeAt: strOrNull(r.last_probe_at),
      lastInitAt: strOrNull(r.last_init_at),
      workerState: asRecord(parseJsonSafe<unknown>(r.worker_state_json, {})),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listRuntimeNodes(): readonly RuntimeNodeView[] {
    const rows = this.db
      .prepare("SELECT * FROM sf_runtime_nodes ORDER BY created_at ASC, node_id ASC")
      .all();
    return rows.map((r) => this.mapRuntimeNode(r));
  }

  getRuntimeNode(nodeId: string): RuntimeNodeView | null {
    const row = this.db.prepare("SELECT * FROM sf_runtime_nodes WHERE node_id = ?").get(nodeId);
    return row ? this.mapRuntimeNode(row) : null;
  }

  insertRuntimeNode(input: {
    readonly name: string;
    readonly transport: "ssh";
    readonly host: string;
    readonly sshUser: string;
    readonly port: number;
    readonly workDir: string;
    readonly nodeExe: string;
    readonly dshEntry: string;
    readonly dshHome: string;
    readonly profile: string;
    readonly enabled: boolean;
  }): RuntimeNodeView {
    const nodeId = nextId("runtimeNode");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sf_runtime_nodes
         (node_id, name, transport, host, ssh_user, port, work_dir, node_exe, dsh_entry, dsh_home,
          profile, enabled, last_probe_status, last_probe_detail, worker_state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', '', '{}', ?, ?)`,
      )
      .run(
        nodeId,
        input.name,
        input.transport,
        input.host,
        input.sshUser,
        input.port,
        input.workDir,
        input.nodeExe,
        input.dshEntry,
        input.dshHome,
        input.profile,
        input.enabled ? 1 : 0,
        now,
        now,
      );
    return this.getRuntimeNode(nodeId)!;
  }

  updateRuntimeNodeRow(
    nodeId: string,
    patch: {
      readonly name?: string;
      readonly host?: string;
      readonly sshUser?: string;
      readonly port?: number;
      readonly workDir?: string;
      readonly nodeExe?: string;
      readonly dshEntry?: string;
      readonly dshHome?: string;
      readonly profile?: string;
      readonly enabled?: boolean;
      readonly resetProbe?: boolean;
    },
  ): RuntimeNodeView | null {
    const existing = this.getRuntimeNode(nodeId);
    if (!existing) return null;
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (col: string, value: unknown): void => {
      sets.push(`${col} = ?`);
      params.push(value);
    };
    if (patch.name !== undefined && patch.name !== existing.name) set("name", patch.name);
    if (patch.host !== undefined && patch.host !== existing.host) set("host", patch.host);
    if (patch.sshUser !== undefined && patch.sshUser !== existing.sshUser) set("ssh_user", patch.sshUser);
    if (patch.port !== undefined && patch.port !== existing.port) set("port", patch.port);
    if (patch.workDir !== undefined && patch.workDir !== existing.workDir) set("work_dir", patch.workDir);
    if (patch.nodeExe !== undefined && patch.nodeExe !== existing.nodeExe) set("node_exe", patch.nodeExe);
    if (patch.dshEntry !== undefined && patch.dshEntry !== existing.dshEntry) set("dsh_entry", patch.dshEntry);
    if (patch.dshHome !== undefined && patch.dshHome !== existing.dshHome) set("dsh_home", patch.dshHome);
    if (patch.profile !== undefined && patch.profile !== existing.profile) set("profile", patch.profile);
    if (patch.enabled !== undefined && patch.enabled !== existing.enabled) set("enabled", patch.enabled ? 1 : 0);
    if (patch.resetProbe === true) {
      // Locating fields changed: the old probe/worker snapshot no longer describes this target.
      sets.push(
        "last_probe_status = 'unknown'",
        "last_probe_detail = ''",
        "last_probe_at = NULL",
        "last_init_at = NULL",
        "worker_state_json = '{}'",
      );
    }
    if (sets.length === 0) return existing;
    sets.push("updated_at = ?");
    params.push(nowIso());
    params.push(nodeId);
    this.db.prepare(`UPDATE sf_runtime_nodes SET ${sets.join(", ")} WHERE node_id = ?`).run(...params);
    return this.getRuntimeNode(nodeId);
  }

  recordRuntimeNodeProbe(nodeId: string, update: NormalizedRuntimeNodeProbe): RuntimeNodeView | null {
    const existing = this.getRuntimeNode(nodeId);
    if (!existing) return null;
    const now = nowIso();
    const sets: string[] = [
      "last_probe_status = ?",
      "last_probe_detail = ?",
      "last_probe_at = ?",
      "updated_at = ?",
    ];
    const params: unknown[] = [update.status, update.detail.slice(0, 500), now, now];
    if (update.nodeExe !== undefined) {
      sets.push("node_exe = ?");
      params.push(update.nodeExe);
    }
    if (update.dshEntry !== undefined) {
      sets.push("dsh_entry = ?");
      params.push(update.dshEntry);
    }
    if (update.dshHome !== undefined) {
      sets.push("dsh_home = ?");
      params.push(update.dshHome);
    }
    if (update.workerState !== undefined) {
      sets.push("worker_state_json = ?");
      params.push(JSON.stringify(update.workerState));
    }
    if (update.lastInitAt !== undefined) {
      sets.push("last_init_at = ?");
      params.push(update.lastInitAt);
    }
    params.push(nodeId);
    this.db.prepare(`UPDATE sf_runtime_nodes SET ${sets.join(", ")} WHERE node_id = ?`).run(...params);
    return this.getRuntimeNode(nodeId);
  }

  /**
   * Narrow cache writer (relay poll / worker status): updates ONLY worker_state_json + updated_at.
   * Never touches last_probe_* / last_init_at / node connection fields. The Engine performs the
   * whitelist, merge and throttle before calling this; no event/audit is written here.
   */
  cacheRuntimeNodeWorkerState(nodeId: string, workerState: Record<string, unknown>): RuntimeNodeView | null {
    const now = nowIso();
    const info = this.db
      .prepare("UPDATE sf_runtime_nodes SET worker_state_json = ?, updated_at = ? WHERE node_id = ?")
      .run(JSON.stringify(workerState), now, nodeId);
    if (Number(info.changes ?? 0) <= 0) return null;
    return this.getRuntimeNode(nodeId);
  }

  deleteRuntimeNodeRow(nodeId: string): boolean {
    // Defensive: inactive memberships should already have been unbound on deactivation; also clear
    // stale active rows of archived projects / retired BOTs (legacy 0016 backfill) so the RESTRICT
    // FK never blocks deletion for a seat that is no longer routable.
    this.db
      .prepare(
        `UPDATE sf_project_memberships
         SET runtime_node_id = NULL
         WHERE runtime_node_id = ? AND NOT (${ROUTABLE_MEMBERSHIP_PREDICATE})`,
      )
      .run(nodeId);
    const info = this.db.prepare("DELETE FROM sf_runtime_nodes WHERE node_id = ?").run(nodeId);
    return Number(info.changes ?? 0) > 0;
  }

  countActiveMembershipsForRuntimeNode(nodeId: string): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM sf_project_memberships
         WHERE runtime_node_id = ? AND ${ROUTABLE_MEMBERSHIP_PREDICATE}`,
      )
      .get(nodeId);
    return Number(row?.n ?? 0);
  }

  /**
   * P0-09 O6: `sf_project_memberships.binding_epoch` is handed over as the SQL draft
   * `migration-handoff/p0-redact-r2/0001_binding_epoch.sql.draft`. On a control DB that has
   * not applied the draft yet, add the column at first use (PRAGMA checked, own short statement,
   * synchronous only, never awaited).
   */
  ensureBindingEpochColumn(): void {
    if (this.bindingEpochColumnReady) return;
    const columns = this.db.prepare("PRAGMA table_info(sf_project_memberships)").all() as Array<Record<string, unknown>>;
    const hasColumn = columns.some((c) => String(c.name ?? "") === "binding_epoch");
    if (!hasColumn) {
      this.db.exec(
        "ALTER TABLE sf_project_memberships ADD COLUMN binding_epoch INTEGER NOT NULL DEFAULT 0 CHECK (typeof(binding_epoch) = 'integer' AND binding_epoch >= 0)",
      );
    }
    this.bindingEpochColumnReady = true;
  }

  getMembershipBindingEpoch(membershipId: string): number {
    this.ensureBindingEpochColumn();
    const row = this.db
      .prepare("SELECT COALESCE(binding_epoch, 0) AS binding_epoch FROM sf_project_memberships WHERE membership_id = ?")
      .get(membershipId);
    const value = Number(row?.binding_epoch ?? 0);
    return Number.isFinite(value) ? value : 0;
  }

  /**
   * CAS-aware membership runtime-node switch. All reads and the UPDATE happen in the caller's
   * control transaction. `binding_epoch` increments on every accepted change; a stale
   * `expectedBindingEpoch` or `expectedRuntimeNodeId` refuses the write without touching the row.
   */
  setMembershipRuntimeNode(
    membershipId: string,
    runtimeNodeId: string | null,
    options: MembershipRuntimeNodeCasOptions = {},
  ): boolean {
    this.ensureBindingEpochColumn();
    const row = this.db
      .prepare(
        "SELECT runtime_node_id, COALESCE(binding_epoch, 0) AS binding_epoch FROM sf_project_memberships WHERE membership_id = ?",
      )
      .get(membershipId) as Record<string, unknown> | undefined;
    if (!row) return false;
    const previousNodeId = strOrNull(row.runtime_node_id);
    const previousEpoch = Number(row.binding_epoch ?? 0);
    if (options.expectedBindingEpoch !== undefined && options.expectedBindingEpoch !== previousEpoch) return false;
    if (options.expectedRuntimeNodeId !== undefined && (options.expectedRuntimeNodeId ?? null) !== previousNodeId) return false;
    // Binding requires a routable seat (active + project not archived + BOT not retired); clearing
    // back to local stays possible for any active seat so stale legacy bindings can be released.
    const info = runtimeNodeId === null
      ? this.db
          .prepare(
            `UPDATE sf_project_memberships
             SET runtime_node_id = NULL, binding_epoch = COALESCE(binding_epoch, 0) + 1, updated_at = ?
             WHERE membership_id = ? AND status = 'active' AND runtime_node_id IS ? AND COALESCE(binding_epoch, 0) = ?`,
          )
          .run(nowIso(), membershipId, previousNodeId, previousEpoch)
      : this.db
          .prepare(
            `UPDATE sf_project_memberships
             SET runtime_node_id = ?, binding_epoch = COALESCE(binding_epoch, 0) + 1, updated_at = ?
             WHERE membership_id = ? AND ${ROUTABLE_MEMBERSHIP_PREDICATE}
               AND runtime_node_id IS ? AND COALESCE(binding_epoch, 0) = ?`,
          )
          .run(runtimeNodeId, nowIso(), membershipId, previousNodeId, previousEpoch);
    return Number(info.changes ?? 0) > 0;
  }

  getMembershipRuntimeNode(membershipId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT runtime_node_id FROM sf_project_memberships
         WHERE membership_id = ? AND ${ROUTABLE_MEMBERSHIP_PREDICATE}`,
      )
      .get(membershipId);
    if (!row) return null;
    return strOrNull(row.runtime_node_id);
  }

  countActiveStationTasksForNode(nodeId: string): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM sf_station_tasks t
         WHERE t.node_id = ? AND ${ACTIVE_TASK_PREDICATE}`,
      )
      .get(nodeId);
    return Number(row?.n ?? 0);
  }

  // ── Station tasks ─────────────────────────────────────────────────────────

  private mapStationTask(r: Record<string, unknown>): StationTaskView {
    const snapshot = String(r.node_name_snapshot ?? "");
    const liveName = strOrNull(r.live_node_name) ?? "";
    const artifactsRaw = parseJsonSafe<unknown>(r.artifacts_json, []);
    return {
      taskId: String(r.task_id),
      nodeId: strOrNull(r.node_id),
      nodeNameSnapshot: snapshot,
      nodeName: snapshot.length > 0 ? snapshot : liveName,
      botId: String(r.bot_id),
      botNameSnapshot: String(r.bot_name_snapshot ?? ""),
      projectId: strOrNull(r.project_id),
      roomId: String(r.room_id),
      roomMessageId: String(r.room_message_id),
      membershipId: strOrNull(r.membership_id),
      threadId: String(r.thread_id),
      hopCount: Number(r.hop_count ?? 0),
      promptText: String(r.prompt_text ?? ""),
      payload: asRecord(parseJsonSafe<unknown>(r.payload_json, {})),
      status: String(r.status) as StationTaskStatus,
      attempts: Number(r.attempts ?? 0),
      nextRetryAt: strOrNull(r.next_retry_at),
      lastError: String(r.last_error ?? ""),
      errorCode: String(r.error_code ?? ""),
      errorDetail: String(r.error_detail ?? ""),
      resultText: String(r.result_text ?? ""),
      resultJson: asRecord(parseJsonSafe<unknown>(r.result_json, {})),
      artifacts: Array.isArray(artifactsRaw) ? (artifactsRaw as StationTaskArtifact[]) : [],
      sessionId: String(r.session_id ?? ""),
      replyMessageId: strOrNull(r.reply_message_id),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      submittedAt: strOrNull(r.submitted_at),
      acceptedAt: strOrNull(r.accepted_at),
      startedAt: strOrNull(r.started_at),
      completedAt: strOrNull(r.completed_at),
      repliedAt: strOrNull(r.replied_at),
      ackedAt: strOrNull(r.acked_at),
    };
  }

  createStationTaskRow(input: StationTaskRowInsert): StationTaskView {
    const taskId = nextId("stationTask");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sf_station_tasks
         (task_id, node_id, node_name_snapshot, bot_id, bot_name_snapshot, project_id, room_id,
          room_message_id, membership_id, thread_id, hop_count, prompt_text, payload_json,
          status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
      )
      .run(
        taskId,
        input.nodeId,
        input.nodeNameSnapshot,
        input.botId,
        input.botNameSnapshot,
        input.projectId,
        input.roomId,
        input.roomMessageId,
        input.membershipId,
        input.threadId,
        input.hopCount,
        input.promptText,
        JSON.stringify(input.payload),
        now,
        now,
      );
    return this.getStationTask(taskId)!;
  }

  findStationTaskByRoomMembership(roomMessageId: string, membershipId: string): StationTaskView | null {
    // v3.3 idempotency: a task created before the upgrade has membership_id NULL but is still the
    // task for this (room_message, BOT). Reuse it only for that exact BOT inside its own project
    // (project_id direct, or legacy NULL project resolved through the task's room). A membership-
    // bound row always wins. Without this, replay after 0016 would create a second task/reply.
    const row = this.db
      .prepare(
        `${TASK_SELECT}
         WHERE t.room_message_id = ?
           AND (
             t.membership_id = ?
             OR (
               t.membership_id IS NULL
               AND EXISTS (
                 SELECT 1 FROM sf_project_memberships m
                 WHERE m.membership_id = ?
                   AND m.bot_id = t.bot_id
                   AND (
                     t.project_id = m.project_id
                     OR (
                       t.project_id IS NULL
                       AND EXISTS (
                         SELECT 1 FROM sf_rooms r
                         WHERE r.room_id = t.room_id AND r.project_id = m.project_id
                       )
                     )
                   )
               )
             )
           )
         ORDER BY CASE WHEN t.membership_id = ? THEN 0 ELSE 1 END, t.created_at ASC, t.task_id ASC
         LIMIT 1`,
      )
      .get(roomMessageId, membershipId, membershipId, membershipId);
    return row ? this.mapStationTask(row) : null;
  }

  getStationTask(taskId: string): StationTaskView | null {
    const row = this.db.prepare(`${TASK_SELECT} WHERE t.task_id = ?`).get(taskId);
    return row ? this.mapStationTask(row) : null;
  }

  listStationTasks(opts?: {
    readonly nodeId?: string;
    readonly activeOnly?: boolean;
    readonly limit?: number;
  }): readonly StationTaskView[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof opts?.nodeId === "string" && opts.nodeId.length > 0) {
      where.push("t.node_id = ?");
      params.push(opts.nodeId);
    }
    if (opts?.activeOnly === true) where.push(ACTIVE_TASK_PREDICATE);
    const rawLimit = typeof opts?.limit === "number" && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 50;
    const limit = Math.min(200, Math.max(1, rawLimit));
    params.push(limit);
    const sql = `${TASK_SELECT}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}
      ORDER BY t.created_at DESC, t.task_id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...params).map((r) => this.mapStationTask(r));
  }

  listActiveStationTasks(): readonly StationTaskView[] {
    return this.db
      .prepare(`${TASK_SELECT} WHERE ${ACTIVE_TASK_PREDICATE} ORDER BY t.created_at DESC, t.task_id DESC`)
      .all()
      .map((r) => this.mapStationTask(r));
  }

  /** Raw trusted row update; the Engine validates the state machine and passes only changed columns. */
  updateStationTaskRow(taskId: string, patch: StationTaskStatePatch): StationTaskView | null {
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (col: string, value: unknown): void => {
      sets.push(`${col} = ?`);
      params.push(value);
    };
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.errorCode !== undefined) set("error_code", patch.errorCode);
    if (patch.errorDetail !== undefined) set("error_detail", patch.errorDetail);
    if (patch.lastError !== undefined) set("last_error", patch.lastError);
    if (patch.resultText !== undefined) set("result_text", patch.resultText);
    if (patch.resultJson !== undefined) set("result_json", JSON.stringify(patch.resultJson));
    if (patch.artifacts !== undefined) set("artifacts_json", JSON.stringify(patch.artifacts));
    if (patch.sessionId !== undefined) set("session_id", patch.sessionId);
    if (patch.submittedAt !== undefined) set("submitted_at", patch.submittedAt);
    if (patch.acceptedAt !== undefined) set("accepted_at", patch.acceptedAt);
    if (patch.startedAt !== undefined) set("started_at", patch.startedAt);
    if (patch.completedAt !== undefined) set("completed_at", patch.completedAt);
    if (patch.ackedAt !== undefined) set("acked_at", patch.ackedAt);
    if (patch.attempts !== undefined) set("attempts", patch.attempts);
    if (patch.nextRetryAt !== undefined) set("next_retry_at", patch.nextRetryAt);
    if (patch.replyMessageId !== undefined) set("reply_message_id", patch.replyMessageId);
    if (patch.repliedAt !== undefined) set("replied_at", patch.repliedAt);
    if (sets.length === 0) return this.getStationTask(taskId);
    sets.push("updated_at = ?");
    params.push(nowIso());
    params.push(taskId);
    this.db.prepare(`UPDATE sf_station_tasks SET ${sets.join(", ")} WHERE task_id = ?`).run(...params);
    return this.getStationTask(taskId);
  }

  markStationTaskReplied(
    taskId: string,
    update: {
      readonly replyMessageId: string;
      readonly repliedAt: string;
      readonly completedAt: string;
      readonly resultText: string;
      readonly resultJson: Record<string, unknown>;
      readonly artifacts: readonly StationTaskArtifact[];
      readonly sessionId: string;
    },
  ): StationTaskView | null {
    const now = nowIso();
    const info = this.db
      .prepare(
        `UPDATE sf_station_tasks
         SET status = 'replied', reply_message_id = ?, replied_at = ?, completed_at = ?,
             result_text = ?, result_json = ?, artifacts_json = ?, session_id = ?, updated_at = ?
         WHERE task_id = ? AND reply_message_id IS NULL AND status NOT IN ('replied', 'failed')`,
      )
      .run(
        update.replyMessageId,
        update.repliedAt,
        update.completedAt,
        update.resultText,
        JSON.stringify(update.resultJson),
        JSON.stringify(update.artifacts),
        update.sessionId,
        now,
        taskId,
      );
    if (Number(info.changes ?? 0) <= 0) return null;
    return this.getStationTask(taskId);
  }
}
