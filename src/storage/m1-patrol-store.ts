/**
 * M1 Patrol Follow-up Storage Delegate (`src/storage/m1-patrol-store.ts`).
 *
 * Pure SQLite persistence for `sf_patrol_followups` / `sf_patrol_followup_urges`.
 * Transactions are owned by the engine's `runControlTx`; this store never opens its own.
 */
import type {
  PatrolCloseReason,
  PatrolFollowupInsertInput,
  PatrolFollowupStatus,
  PatrolFollowupView,
  PatrolReminderKind,
  PatrolUrgeView,
  PatrolAssigneeRole,
} from "../domain/patrol-followups.ts";
import { PATROL_FOLLOWUP_ACTIVE_STATUSES } from "../domain/patrol-followups.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";
import type { SqlDatabase } from "./sqlite-engine.ts";

const ACTIVE_PLACEHOLDERS = PATROL_FOLLOWUP_ACTIVE_STATUSES.map(() => "?").join(", ");

function mapUrgeRow(r: Record<string, unknown>): PatrolUrgeView {
  return {
    followupId: String(r.followup_id),
    urgeNo: Number(r.urge_no ?? 0),
    messageId: strOrNull(r.message_id),
    actorId: String(r.actor_id ?? ""),
    createdAt: String(r.created_at),
  };
}

function mapFollowupRow(r: Record<string, unknown>): PatrolFollowupView {
  const reminderKind = String(r.reminder_kind) as PatrolReminderKind;
  const assigneeRole = String(r.assignee_role) as PatrolAssigneeRole;
  const role = assigneeRole;
  const botId = String(r.assignee_bot_id);
  const botName = String(r.assignee_bot_name ?? "");
  const sessionUid = strOrNull(r.assignee_session_uid);
  const membershipId = strOrNull(r.assignee_membership_id);
  const rawSnapshot = parseJsonSafe<unknown>(r.snapshot_json, {});
  const snapshot =
    rawSnapshot && typeof rawSnapshot === "object" && !Array.isArray(rawSnapshot)
      ? (rawSnapshot as Record<string, unknown>)
      : {};
  return {
    followupId: String(r.followup_id),
    projectId: String(r.project_id),
    streamId: strOrNull(r.stream_id),
    streamName: strOrNull(r.stream_name),
    reminderKey: String(r.reminder_key ?? r.condition_key),
    reminderKind,
    kind: reminderKind,
    summary: String(r.summary),
    snapshot,
    assignee: {
      role,
      membershipId,
      botId,
      botName,
      sessionUid,
      hostSessionId: null,
    },
    assigneeRole,
    assigneeMembershipId: membershipId,
    assigneeBotId: botId,
    assigneeBotName: botName,
    assigneeSessionUid: sessionUid,
    roomId: strOrNull(r.room_id),
    status: String(r.status) as PatrolFollowupStatus,
    goalRefKind: r.goal_ref_kind === null || r.goal_ref_kind === undefined ? null : "key_result",
    goalRefId: strOrNull(r.goal_ref_id),
    goalRef: null,
    explanation: String(r.explanation ?? ""),
    responseByBotId: strOrNull(r.response_by_bot_id),
    responseAt: strOrNull(r.response_at),
    responseMessageId: strOrNull(r.response_message_id),
    messageId: strOrNull(r.message_id),
    threadId: strOrNull(r.thread_id),
    urgeCount: Number(r.urge_count ?? 0),
    lastUrgedAt: strOrNull(r.last_urged_at),
    lastDeliveryStatus: strOrNull(r.last_delivery_status),
    lastError: strOrNull(r.last_error),
    closeReason: strOrNull(r.close_reason) as PatrolCloseReason | null,
    closeNote: String(r.close_note ?? ""),
    createdBy: String(r.created_by ?? ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    closedBy: strOrNull(r.closed_by),
    closedAt: strOrNull(r.closed_at),
    urges: [],
  };
}

export class M1PatrolStore {
  private readonly db: SqlDatabase;
  constructor(db: SqlDatabase) { this.db = db; }

  getPatrolFollowup(followupId: string): PatrolFollowupView | null {
    const row = this.db.prepare("SELECT * FROM sf_patrol_followups WHERE followup_id = ?").get(followupId);
    if (!row) return null;
    const view = mapFollowupRow(row as Record<string, unknown>);
    return { ...view, urges: this.listPatrolFollowupUrges(followupId) };
  }

  getActivePatrolFollowup(projectId: string, conditionKey: string): PatrolFollowupView | null {
    const row = this.db
      .prepare(
        `SELECT * FROM sf_patrol_followups
         WHERE project_id = ? AND condition_key = ? AND status IN (${ACTIVE_PLACEHOLDERS})
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(projectId, conditionKey, ...PATROL_FOLLOWUP_ACTIVE_STATUSES);
    if (!row) return null;
    const view = mapFollowupRow(row as Record<string, unknown>);
    return { ...view, urges: this.listPatrolFollowupUrges(view.followupId) };
  }

  listPatrolFollowups(
    projectId: string,
    options?: { readonly status?: "active" | "all" },
  ): readonly PatrolFollowupView[] {
    const filter = options?.status === "all" ? "all" : "active";
    const rows = filter === "all"
      ? this.db
          .prepare("SELECT * FROM sf_patrol_followups WHERE project_id = ? ORDER BY created_at DESC, rowid DESC")
          .all(projectId)
      : this.db
          .prepare(
            `SELECT * FROM sf_patrol_followups
             WHERE project_id = ? AND status IN (${ACTIVE_PLACEHOLDERS})
             ORDER BY created_at DESC, rowid DESC`,
          )
          .all(projectId, ...PATROL_FOLLOWUP_ACTIVE_STATUSES);
    return rows.map((row) => {
      const view = mapFollowupRow(row as Record<string, unknown>);
      return { ...view, urges: this.listPatrolFollowupUrges(view.followupId) };
    });
  }

  listPatrolFollowupUrges(followupId: string): readonly PatrolUrgeView[] {
    const rows = this.db
      .prepare("SELECT * FROM sf_patrol_followup_urges WHERE followup_id = ? ORDER BY urge_no ASC")
      .all(followupId);
    return rows.map((r) => mapUrgeRow(r as Record<string, unknown>));
  }

  insertPatrolFollowup(input: PatrolFollowupInsertInput): PatrolFollowupView | null {
    this.db
      .prepare(
        `INSERT INTO sf_patrol_followups
         (followup_id, project_id, stream_id, stream_name, reminder_key, reminder_kind, condition_key,
          summary, snapshot_json, assignee_role, assignee_membership_id, assignee_bot_id, assignee_bot_name,
          assignee_session_uid, room_id, status, goal_ref_kind, goal_ref_id, explanation,
          message_id, thread_id, urge_count, last_urged_at, last_delivery_status, last_error,
          close_reason, close_note, created_by, created_at, updated_at, closed_by, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', ?, ?, ?, NULL, NULL)`,
      )
      .run(
        input.followupId,
        input.projectId,
        input.streamId,
        input.streamName,
        input.reminderKey,
        input.reminderKind,
        input.conditionKey,
        input.summary,
        JSON.stringify(input.snapshot ?? {}),
        input.assigneeRole,
        input.assigneeMembershipId,
        input.assigneeBotId,
        input.assigneeBotName,
        input.assigneeSessionUid,
        input.roomId,
        input.status ?? "pending",
        input.goalRefKind ?? null,
        input.goalRefId ?? null,
        input.explanation ?? "",
        input.messageId,
        input.threadId,
        input.urgeCount,
        input.lastUrgedAt,
        input.lastDeliveryStatus ?? "pending",
        input.lastError ?? null,
        input.createdBy,
        input.createdAt,
        input.updatedAt,
      );
    return this.getPatrolFollowup(input.followupId);
  }

  insertPatrolFollowupUrge(params: {
    readonly followupId: string;
    readonly urgeNo: number;
    readonly messageId: string | null;
    readonly actorId: string;
    readonly createdAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO sf_patrol_followup_urges (followup_id, urge_no, message_id, actor_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(params.followupId, params.urgeNo, params.messageId, params.actorId, params.createdAt);
  }

  updatePatrolFollowupAfterMessage(params: {
    readonly followupId: string;
    readonly messageId: string;
    readonly threadId: string;
    readonly urgeCount: number;
    readonly lastUrgedAt: string;
    readonly status: PatrolFollowupStatus;
    readonly updatedAt: string;
  }): void {
    this.db
      .prepare(
        `UPDATE sf_patrol_followups
         SET message_id = ?, thread_id = ?, urge_count = ?, last_urged_at = ?, status = ?,
             last_delivery_status = 'pending', last_error = NULL, updated_at = ?
         WHERE followup_id = ?`,
      )
      .run(
        params.messageId,
        params.threadId,
        params.urgeCount,
        params.lastUrgedAt,
        params.status,
        params.updatedAt,
        params.followupId,
      );
  }

  updatePatrolFollowupDeliveryState(params: {
    readonly followupId: string;
    readonly status?: PatrolFollowupStatus;
    readonly lastDeliveryStatus: string | null;
    readonly lastError: string | null;
    readonly updatedAt: string;
  }): void {
    if (params.status) {
      this.db
        .prepare(
          `UPDATE sf_patrol_followups
           SET status = ?, last_delivery_status = ?, last_error = ?, updated_at = ?
           WHERE followup_id = ?`,
        )
        .run(params.status, params.lastDeliveryStatus, params.lastError, params.updatedAt, params.followupId);
      return;
    }
    this.db
      .prepare(
        `UPDATE sf_patrol_followups
         SET last_delivery_status = ?, last_error = ?, updated_at = ?
         WHERE followup_id = ?`,
      )
      .run(params.lastDeliveryStatus, params.lastError, params.updatedAt, params.followupId);
  }

  updatePatrolFollowupResponse(params: {
    readonly followupId: string;
    readonly status: "goal_formed" | "explained";
    readonly goalRefKind: "key_result" | null;
    readonly goalRefId: string | null;
    readonly explanation: string;
    readonly responseByBotId: string;
    readonly responseAt: string;
    readonly responseMessageId: string | null;
    readonly threadId?: string | null;
    readonly lastDeliveryStatus: string | null;
    readonly lastError: string | null;
    readonly updatedAt: string;
  }): void {
    if (params.threadId !== undefined) {
      this.db
        .prepare(
          `UPDATE sf_patrol_followups
           SET status = ?, goal_ref_kind = ?, goal_ref_id = ?, explanation = ?,
               response_by_bot_id = ?, response_at = ?, response_message_id = ?, thread_id = ?,
               last_delivery_status = ?, last_error = ?, updated_at = ?
           WHERE followup_id = ?`,
        )
        .run(
          params.status,
          params.goalRefKind,
          params.goalRefId,
          params.explanation,
          params.responseByBotId,
          params.responseAt,
          params.responseMessageId,
          params.threadId,
          params.lastDeliveryStatus,
          params.lastError,
          params.updatedAt,
          params.followupId,
        );
      return;
    }
    this.db
      .prepare(
        `UPDATE sf_patrol_followups
         SET status = ?, goal_ref_kind = ?, goal_ref_id = ?, explanation = ?,
             response_by_bot_id = ?, response_at = ?, response_message_id = ?,
             last_delivery_status = ?, last_error = ?, updated_at = ?
         WHERE followup_id = ?`,
      )
      .run(
        params.status,
        params.goalRefKind,
        params.goalRefId,
        params.explanation,
        params.responseByBotId,
        params.responseAt,
        params.responseMessageId,
        params.lastDeliveryStatus,
        params.lastError,
        params.updatedAt,
        params.followupId,
      );
  }

  closePatrolFollowupRow(params: {
    readonly followupId: string;
    readonly actorId: string;
    readonly closeReason: PatrolCloseReason;
    readonly closeNote: string;
    readonly closedAt: string;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE sf_patrol_followups
         SET status = 'closed', close_reason = ?, close_note = ?, closed_by = ?, closed_at = ?, updated_at = ?
         WHERE followup_id = ? AND status <> 'closed'`,
      )
      .run(params.closeReason, params.closeNote, params.actorId, params.closedAt, params.closedAt, params.followupId);
    return Number(res.changes) > 0;
  }
}
