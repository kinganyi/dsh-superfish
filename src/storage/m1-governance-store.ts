/**
 * M1 Governance Storage Delegate — Project Role Memberships, Goal Proposals & Steering Delivery Receipts.
 * Uses `SqlDatabase` passed from `SqliteStorage` (NEVER imports `node:sqlite` directly).
 */
import { nextId, nowIso } from "../domain/ids.ts";
import {
  defaultPresetForProjectRole,
  type GoalProposalStatus,
  type GoalProposalView,
  type ProjectMemberRole,
  type ProjectMembershipView,
} from "../domain/project-governance.ts";
import type {
  DocRecordView,
  RoomMessageDeliveryStatus,
  RoomMessageView,
} from "../domain/projects.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import type { M1ProjectsStore } from "./m1-projects-store.ts";
import { mapGoalProposalRow, mapMembershipRow, mapRoomMessageRow } from "./m1-shared.ts";
import { parseJsonSafe } from "./store-helpers.ts";

export { mapGoalProposalRow, mapMembershipRow };

export interface AssignProjectRoleStoreParams {
  readonly projectKey: string;
  readonly botId: string;
  readonly role: ProjectMemberRole;
  readonly streamId?: string | null;
  readonly sessionUid?: string | null;
  readonly presetId?: string | null;
  readonly title?: string;
  readonly assignedBy: string;
  /** Internal intent: `"new-seat"` inserts/reuses the seat bound to this exact new session. */
  readonly seatIntent?: "reuse-slot" | "new-seat";
}

export interface CreateGoalProposalStoreParams {
  readonly projectKey: string;
  readonly title: string;
  readonly proposedContent: string;
  readonly rationale?: string;
  readonly sourceMessageId?: string | null;
  readonly proposedByKind?: "bot" | "human" | "panel";
  readonly proposedById: string;
}

const MEMBERSHIP_SELECT = `
  SELECT m.*,
         b.name AS bot_name,
         st.name AS stream_name,
         rn.name AS runtime_node_name,
         s.session_id AS host_session_id,
         s.title AS session_title,
         s.status AS session_status
  FROM sf_project_memberships m
  LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
  LEFT JOIN sf_streams st ON st.stream_id = m.stream_id
  LEFT JOIN sf_sessions s ON s.session_uid = m.session_uid
  LEFT JOIN sf_runtime_nodes rn ON rn.node_id = m.runtime_node_id
`;

export class M1GovernanceStore {
  private readonly db: SqlDatabase;
  private readonly m1: M1ProjectsStore;

  constructor(db: SqlDatabase, m1: M1ProjectsStore) {
    this.db = db;
    this.m1 = m1;
  }

  private resolveProject(projectKeyOrId: string): { readonly projectId: string; readonly key: string; readonly name: string } | null {
    const row = this.db
      .prepare("SELECT project_id, key, name FROM sf_projects WHERE key = ? OR project_id = ?")
      .get(projectKeyOrId, projectKeyOrId);
    if (!row) return null;
    return {
      projectId: String(row.project_id),
      key: String(row.key),
      name: String(row.name),
    };
  }

  getProjectMembership(membershipId: string): ProjectMembershipView | null {
    const row = this.db
      .prepare(`${MEMBERSHIP_SELECT} WHERE m.membership_id = ?`)
      .get(membershipId);
    return row ? mapMembershipRow(row) : null;
  }

  listProjectMemberships(
    projectKeyOrId: string,
    options?: { readonly includeInactive?: boolean },
  ): readonly ProjectMembershipView[] {
    const proj = this.resolveProject(projectKeyOrId);
    if (!proj) return [];
    const statusClause = options?.includeInactive ? "" : "AND m.status = 'active'";
    const rows = this.db
      .prepare(
        `${MEMBERSHIP_SELECT}
         WHERE m.project_id = ? ${statusClause}
         ORDER BY CASE m.status WHEN 'active' THEN 0 ELSE 1 END,
                  CASE m.role WHEN 'pm' THEN 0 WHEN 'leader' THEN 1 ELSE 2 END,
                  m.created_at ASC`,
      )
      .all(proj.projectId);
    return rows.map(mapMembershipRow);
  }

  findMembershipsBySessionUid(sessionUid: string): readonly ProjectMembershipView[] {
    const rows = this.db
      .prepare(
        `${MEMBERSHIP_SELECT}
         WHERE m.session_uid = ? AND m.status = 'active'
         ORDER BY CASE m.role WHEN 'pm' THEN 0 WHEN 'leader' THEN 1 ELSE 2 END, m.updated_at DESC`,
      )
      .all(sessionUid);
    return rows.map(mapMembershipRow);
  }

  assignProjectRole(params: AssignProjectRoleStoreParams): ProjectMembershipView | null {
    const now = nowIso();
    const membershipId = inImmediateTx(this.db, () => {
      const proj = this.resolveProject(params.projectKey);
      if (!proj) return null;

      const botRow = this.db
        .prepare("SELECT bot_id, name, kind FROM sf_bots WHERE bot_id = ? AND status <> 'retired' LIMIT 1")
        .get(params.botId);
      if (!botRow) {
        throw new Error(`BOT_NOT_FOUND: BOT "${params.botId}" 不存在或已停用`);
      }
      if (String(botRow.kind ?? "agent") === "tool_carrier") {
        throw new Error(`TOOL_CARRIER_ROLE_FORBIDDEN: 工具载体 BOT「${String(botRow.name)}」不能成为项目花名册成员`);
      }

      const role = params.role;
      let streamId: string | null = null;
      let streamName: string | null = null;

      if (role === "pm") {
        streamId = null;
      } else if (role === "leader") {
        const sid = typeof params.streamId === "string" ? params.streamId.trim() : "";
        if (!sid) {
          throw new Error("STREAM_REQUIRED: 指派工作线负责人（leader）必须指定 streamId");
        }
        const stRow = this.db
          .prepare("SELECT stream_id, name FROM sf_streams WHERE stream_id = ? AND project_id = ?")
          .get(sid, proj.projectId);
        if (!stRow) {
          throw new Error(`STREAM_NOT_FOUND: 工作线 "${sid}" 不属于该项目`);
        }
        streamId = String(stRow.stream_id);
        streamName = String(stRow.name);
      } else {
        const sid = typeof params.streamId === "string" ? params.streamId.trim() : "";
        if (sid) {
          const stRow = this.db
            .prepare("SELECT stream_id, name FROM sf_streams WHERE stream_id = ? AND project_id = ?")
            .get(sid, proj.projectId);
          if (!stRow) {
            throw new Error(`STREAM_NOT_FOUND: 工作线 "${sid}" 不属于该项目`);
          }
          streamId = String(stRow.stream_id);
          streamName = String(stRow.name);
        }
      }

      const cleanSessionUid =
        params.sessionUid === undefined
          ? undefined
          : params.sessionUid === null || params.sessionUid.trim().length === 0
            ? null
            : params.sessionUid.trim();
      if (cleanSessionUid) {
        const sess = this.db
          .prepare("SELECT session_uid, bot_id FROM sf_sessions WHERE session_uid = ?")
          .get(cleanSessionUid);
        if (!sess) {
          throw new Error(`SESSION_NOT_FOUND: 会话 "${cleanSessionUid}" 不存在`);
        }
        if (String(sess.bot_id) !== params.botId) {
          throw new Error(`SESSION_BOT_MISMATCH: 会话 "${cleanSessionUid}" 不属于 BOT "${params.botId}"`);
        }
      }

      const presetId =
        typeof params.presetId === "string" && params.presetId.trim().length > 0
          ? params.presetId.trim()
          : defaultPresetForProjectRole(role);
      const defaultTitle =
        role === "pm"
          ? "项目经理"
          : role === "leader"
            ? (streamName ? `${streamName} 负责人` : "工作线负责人")
            : "执行成员";
      const title =
        typeof params.title === "string" && params.title.trim().length > 0
          ? params.title.trim()
          : defaultTitle;
      const assignedBy = params.assignedBy.trim() || "owner";

      if (role === "pm") {
        const existingActive = this.db
          .prepare(
            "SELECT membership_id, bot_id, session_uid FROM sf_project_memberships WHERE project_id = ? AND role = 'pm' AND status = 'active' LIMIT 1",
          )
          .get(proj.projectId);

        let targetId: string;
        if (existingActive && String(existingActive.bot_id) === params.botId) {
          targetId = String(existingActive.membership_id);
          const nextSess =
            cleanSessionUid !== undefined
              ? cleanSessionUid
              : (existingActive.session_uid ? String(existingActive.session_uid) : null);
          this.db
            .prepare(
              `UPDATE sf_project_memberships
               SET session_uid = ?, preset_id = ?, title = ?, assigned_by = ?, updated_at = ?
               WHERE membership_id = ?`,
            )
            .run(nextSess, presetId, title, assignedBy, now, targetId);
        } else {
          this.db
            .prepare(
              "UPDATE sf_project_memberships SET status = 'inactive', runtime_node_id = NULL, updated_at = ? WHERE project_id = ? AND role = 'pm' AND status = 'active'",
            )
            .run(now, proj.projectId);
          targetId = nextId("projectMembership");
          this.db
            .prepare(
              `INSERT INTO sf_project_memberships
               (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
               VALUES (?, ?, NULL, ?, 'pm', ?, ?, ?, 'active', ?, ?, ?)`,
            )
            .run(targetId, proj.projectId, params.botId, cleanSessionUid ?? null, presetId, title, assignedBy, now, now);
        }

        // Dual-write sync to `sf_projects.default_bot_id`
        this.db
          .prepare("UPDATE sf_projects SET default_bot_id = ?, updated_at = ? WHERE project_id = ?")
          .run(params.botId, now, proj.projectId);
        if (cleanSessionUid) {
          // Dual-write the bound session into the role's project/scope so a bound membership and
          // the session row can never disagree about project/stream ownership.
          this.db
            .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = NULL, last_seen_at = ? WHERE session_uid = ?")
            .run(proj.projectId, now, cleanSessionUid);
        }
        return targetId;
      }

      if (role === "leader") {
        const existingActive = this.db
          .prepare(
            `SELECT membership_id, bot_id, session_uid
             FROM sf_project_memberships
             WHERE project_id = ? AND stream_id = ? AND role = 'leader' AND status = 'active' LIMIT 1`,
          )
          .get(proj.projectId, streamId);

        let targetId: string;
        let nextLeaderSessionUid: string | null;
        if (existingActive && String(existingActive.bot_id) === params.botId) {
          targetId = String(existingActive.membership_id);
          nextLeaderSessionUid =
            cleanSessionUid !== undefined
              ? cleanSessionUid
              : (existingActive.session_uid ? String(existingActive.session_uid) : null);
          this.db
            .prepare(
              `UPDATE sf_project_memberships
               SET session_uid = ?, preset_id = ?, title = ?, assigned_by = ?, updated_at = ?
               WHERE membership_id = ?`,
            )
            .run(nextLeaderSessionUid, presetId, title, assignedBy, now, targetId);
        } else {
          this.db
            .prepare(
              `UPDATE sf_project_memberships
               SET status = 'inactive', runtime_node_id = NULL, updated_at = ?
               WHERE project_id = ? AND stream_id = ? AND role = 'leader' AND status = 'active'`,
            )
            .run(now, proj.projectId, streamId);
          targetId = nextId("projectMembership");
          nextLeaderSessionUid = cleanSessionUid ?? null;
          this.db
            .prepare(
              `INSERT INTO sf_project_memberships
               (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'leader', ?, ?, ?, 'active', ?, ?, ?)`,
            )
            .run(targetId, proj.projectId, streamId, params.botId, nextLeaderSessionUid, presetId, title, assignedBy, now, now);
        }

        // Dual-write sync to `sf_streams.leader_bot_id` & `leader_session_uid`
        this.db
          .prepare("UPDATE sf_streams SET leader_bot_id = ?, leader_session_uid = ? WHERE stream_id = ? AND project_id = ?")
          .run(params.botId, nextLeaderSessionUid, streamId, proj.projectId);
        if (cleanSessionUid) {
          this.db
            .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = ?, last_seen_at = ? WHERE session_uid = ?")
            .run(proj.projectId, streamId, now, cleanSessionUid);
        }
        return targetId;
      }

      // role === "worker"
      // A session already holding an active worker seat hits itself (idempotent re-submit) even
      // when the same partner staffs several worker seats in this project/stream. The seat-profile
      // guard is repeated here so direct storage callers cannot bypass the engine validation.
      const sameSession = cleanSessionUid
        ? this.db
          .prepare(
            `SELECT membership_id, role, bot_id, stream_id
             FROM sf_project_memberships
             WHERE project_id = ? AND session_uid = ? AND status = 'active'
             LIMIT 1`,
          )
          .get(proj.projectId, cleanSessionUid)
        : null;
      if (sameSession) {
        if (
          String(sameSession.role) !== "worker" ||
          String(sameSession.bot_id) !== params.botId ||
          (sameSession.stream_id == null ? null : String(sameSession.stream_id)) !== streamId
        ) {
          throw new Error(
            `SESSION_ALREADY_BOUND: 会话 "${cleanSessionUid}" 已绑定到岗位 ${String(sameSession.membership_id)}，请先解除或选择其他会话`,
          );
        }
        const targetId = String(sameSession.membership_id);
        this.db
          .prepare(
            `UPDATE sf_project_memberships
             SET session_uid = ?, preset_id = ?, title = ?, assigned_by = ?, updated_at = ?
             WHERE membership_id = ?`,
          )
          .run(cleanSessionUid, presetId, title, assignedBy, now, targetId);
        this.db
          .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = ?, last_seen_at = ? WHERE session_uid = ?")
          .run(proj.projectId, streamId, now, cleanSessionUid);
        return targetId;
      }

      // Internal quick-new-session intent: a freshly spawned worker session always gets its own
      // active seat, even when the same partner BOT already staffs workers in this stream (or in
      // no stream).
      if (params.seatIntent === "new-seat" && cleanSessionUid) {
        const targetId = nextId("projectMembership");
        this.db
          .prepare(
            `INSERT INTO sf_project_memberships
             (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'worker', ?, ?, ?, 'active', ?, ?, ?)`,
          )
          .run(targetId, proj.projectId, streamId, params.botId, cleanSessionUid, presetId, title, assignedBy, now, now);
        this.db
          .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = ?, last_seen_at = ? WHERE session_uid = ?")
          .run(proj.projectId, streamId, now, cleanSessionUid);
        return targetId;
      }

      // Ordinary worker assignment (legacy single-seat rebind). With more than one active
      // sibling seat in the same project/partner/stream there is no unique target to rebind:
      // reject with zero writes instead of picking LIMIT 1 arbitrarily.
      const existingWorkers = this.db
        .prepare(
          `SELECT membership_id, session_uid
           FROM sf_project_memberships
           WHERE project_id = ? AND bot_id = ? AND role = 'worker' AND COALESCE(stream_id, '') = COALESCE(?, '') AND status = 'active'
           ORDER BY created_at ASC, membership_id ASC`,
        )
        .all(proj.projectId, params.botId, streamId);
      if (existingWorkers.length > 1) {
        throw new Error(
          `ROLE_SLOT_AMBIGUOUS: 同一伙伴在该项目/工作线已有 ${existingWorkers.length} 个执行成员席位，无法唯一确定要改绑的席位，请明确选择具体席位或使用快速新建`,
        );
      }
      const existingWorker = existingWorkers[0];
      if (existingWorker) {
        const targetId = String(existingWorker.membership_id);
        const nextSess =
          cleanSessionUid !== undefined
            ? cleanSessionUid
            : (existingWorker.session_uid ? String(existingWorker.session_uid) : null);
        this.db
          .prepare(
            `UPDATE sf_project_memberships
             SET session_uid = ?, preset_id = ?, title = ?, assigned_by = ?, updated_at = ?
             WHERE membership_id = ?`,
          )
          .run(nextSess, presetId, title, assignedBy, now, targetId);
        if (cleanSessionUid) {
          this.db
            .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = ?, last_seen_at = ? WHERE session_uid = ?")
            .run(proj.projectId, streamId, now, cleanSessionUid);
        }
        return targetId;
      }

      const targetId = nextId("projectMembership");
      this.db
        .prepare(
          `INSERT INTO sf_project_memberships
           (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'worker', ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(targetId, proj.projectId, streamId, params.botId, cleanSessionUid ?? null, presetId, title, assignedBy, now, now);
      if (cleanSessionUid) {
        this.db
          .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = ?, last_seen_at = ? WHERE session_uid = ?")
          .run(proj.projectId, streamId, now, cleanSessionUid);
      }
      return targetId;
    });

    return membershipId ? this.getProjectMembership(membershipId) : null;
  }

  bindMembershipSession(membershipId: string, sessionUid: string | null): ProjectMembershipView | null {
    const now = nowIso();
    const ok = inImmediateTx(this.db, () => {
      const row = this.db
        .prepare(
          "SELECT membership_id, project_id, stream_id, role, bot_id, status, session_uid FROM sf_project_memberships WHERE membership_id = ?",
        )
        .get(membershipId);
      if (!row) return false;
      if (String(row.status) !== "active") {
        throw new Error(`MEMBERSHIP_INACTIVE: 岗位 ${membershipId} 已停用，不能绑定或解绑会话`);
      }

      const memberProjectId = String(row.project_id);
      const memberBotId = String(row.bot_id);
      const memberRole = String(row.role);
      const memberStreamId = row.stream_id === null || row.stream_id === undefined ? null : String(row.stream_id);
      // A role's session must share the seat's ownership: same BOT, same project, same stream
      // (PM seats are project-level and therefore always stream-less).
      const targetStreamId = memberRole === "pm" ? null : memberStreamId;
      const cleanSess = sessionUid && sessionUid.trim().length > 0 ? sessionUid.trim() : null;
      if (cleanSess) {
        const sess = this.db
          .prepare("SELECT session_uid, bot_id, project_id FROM sf_sessions WHERE session_uid = ?")
          .get(cleanSess);
        if (!sess) {
          throw new Error(`SESSION_NOT_FOUND: 会话 "${cleanSess}" 不存在`);
        }
        if (String(sess.bot_id) !== memberBotId) {
          throw new Error(
            `SESSION_BOT_MISMATCH: 会话 "${cleanSess}" 属于其他 BOT，不能绑定到岗位 ${membershipId}（${memberRole}）`,
          );
        }
        if (sess.project_id !== null && String(sess.project_id) !== memberProjectId) {
          throw new Error(
            `SESSION_PROJECT_CONFLICT: 会话 "${cleanSess}" 已归属其他项目，不能绑定到当前项目岗位`,
          );
        }
        const occupied = this.db
          .prepare(
            `SELECT membership_id FROM sf_project_memberships
             WHERE session_uid = ? AND status = 'active' AND membership_id <> ? LIMIT 1`,
          )
          .get(cleanSess, membershipId);
        if (occupied) {
          throw new Error(
            `SESSION_ALREADY_BOUND: 会话 "${cleanSess}" 已绑定到岗位 ${String(occupied.membership_id)}，请先解除原绑定`,
          );
        }
      }

      this.db
        .prepare("UPDATE sf_project_memberships SET session_uid = ?, updated_at = ? WHERE membership_id = ?")
        .run(cleanSess, now, membershipId);

      if (memberRole === "leader" && memberStreamId) {
        this.db
          .prepare("UPDATE sf_streams SET leader_session_uid = ? WHERE stream_id = ? AND project_id = ?")
          .run(cleanSess, memberStreamId, memberProjectId);
      }
      if (cleanSess) {
        this.db
          .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = ?, last_seen_at = ? WHERE session_uid = ?")
          .run(memberProjectId, targetStreamId, now, cleanSess);
      }
      return true;
    });

    return ok ? this.getProjectMembership(membershipId) : null;
  }

  removeProjectMembership(projectKeyOrId: string, membershipId: string): boolean {
    const now = nowIso();
    return inImmediateTx(this.db, () => {
      const proj = this.resolveProject(projectKeyOrId);
      if (!proj) return false;
      const row = this.db
        .prepare(
          "SELECT membership_id, project_id, stream_id, bot_id, role, status FROM sf_project_memberships WHERE membership_id = ? AND project_id = ?",
        )
        .get(membershipId, proj.projectId);
      if (!row) return false;

      this.db
        .prepare("UPDATE sf_project_memberships SET status = 'inactive', runtime_node_id = NULL, updated_at = ? WHERE membership_id = ?")
        .run(now, membershipId);

      if (String(row.role) === "pm") {
        this.db
          .prepare("UPDATE sf_projects SET default_bot_id = NULL, updated_at = ? WHERE project_id = ? AND default_bot_id = ?")
          .run(now, proj.projectId, String(row.bot_id));
      } else if (String(row.role) === "leader" && row.stream_id) {
        this.db
          .prepare(
            "UPDATE sf_streams SET leader_bot_id = NULL, leader_session_uid = NULL WHERE stream_id = ? AND project_id = ? AND leader_bot_id = ?",
          )
          .run(String(row.stream_id), proj.projectId, String(row.bot_id));
      }
      return true;
    });
  }

  getRoomMessage(messageId: string): RoomMessageView | null {
    const row = this.db
      .prepare(
        `SELECT m.*, b.name AS bot_name
         FROM sf_room_messages m
         LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
         WHERE m.message_id = ?`,
      )
      .get(messageId);
    return row ? mapRoomMessageRow(row) : null;
  }

  updateRoomMessageDelivery(
    messageId: string,
    deliveryStatus: RoomMessageDeliveryStatus,
    deliveryDetail: Record<string, unknown>,
  ): RoomMessageView | null {
    // O-05: deliveryDetail is a bag of independent field groups (hop/thread metadata, target
    // receipts, outcome timestamps, senderOrigin). A caller that only advances a receipt must
    // NEVER erase sibling fields, so merge at field level against the latest persisted detail.
    // Immutable `senderOrigin` stays pinned to the original value (human_owner/bot/system
    // provenance cannot be rewritten by a later delivery update).
    const existingRow = this.db
      .prepare("SELECT delivery_detail_json FROM sf_room_messages WHERE message_id = ?")
      .get(messageId);
    if (!existingRow) return null;
    const existingDetail = parseJsonSafe<Record<string, unknown>>(existingRow.delivery_detail_json, {});
    const mergedDetail: Record<string, unknown> = {
      ...existingDetail,
      ...(deliveryDetail ?? {}),
      ...(typeof existingDetail.senderOrigin === "string" ? { senderOrigin: existingDetail.senderOrigin } : {}),
    };
    const res = this.db
      .prepare("UPDATE sf_room_messages SET delivery_status = ?, delivery_detail_json = ? WHERE message_id = ?")
      .run(deliveryStatus, JSON.stringify(mergedDetail), messageId);
    if (Number(res.changes) === 0) return null;
    return this.getRoomMessage(messageId);
  }

  listGoalProposals(projectKeyOrId: string, status?: GoalProposalStatus): readonly GoalProposalView[] {
    const proj = this.resolveProject(projectKeyOrId);
    if (!proj) return [];
    const rows = status
      ? this.db
          .prepare(
            `SELECT * FROM sf_goal_proposals
             WHERE project_id = ? AND status = ?
             ORDER BY created_at DESC`,
          )
          .all(proj.projectId, status)
      : this.db
          .prepare(
            `SELECT * FROM sf_goal_proposals
             WHERE project_id = ?
             ORDER BY CASE status WHEN 'proposed' THEN 0 ELSE 1 END, created_at DESC`,
          )
          .all(proj.projectId);
    return rows.map(mapGoalProposalRow);
  }

  getGoalProposal(proposalId: string): GoalProposalView | null {
    const row = this.db
      .prepare("SELECT * FROM sf_goal_proposals WHERE proposal_id = ?")
      .get(proposalId);
    return row ? mapGoalProposalRow(row) : null;
  }

  createGoalProposal(params: CreateGoalProposalStoreParams): GoalProposalView | null {
    const now = nowIso();
    const proposalId = inImmediateTx(this.db, () => {
      const proj = this.resolveProject(params.projectKey);
      if (!proj) return null;

      const activeGoal = this.db
        .prepare(
          `SELECT doc_id, version FROM sf_docs
           WHERE (project_id = ? OR (scope_kind = 'project' AND scope_id = ?))
             AND path LIKE 'docs/projects/%/goal.v%.md'
             AND status = 'active'
           ORDER BY version DESC LIMIT 1`,
        )
        .get(proj.projectId, proj.key);

      let sourceMessageId: string | null = null;
      if (params.sourceMessageId && params.sourceMessageId.trim().length > 0) {
        const msg = this.db
          .prepare("SELECT message_id FROM sf_room_messages WHERE message_id = ?")
          .get(params.sourceMessageId.trim());
        if (msg) sourceMessageId = String(msg.message_id);
      }

      const id = nextId("goalProposal");
      const baseDocId = activeGoal ? String(activeGoal.doc_id) : null;
      const baseVersion = activeGoal ? Number(activeGoal.version ?? 0) : 0;
      const title = params.title.trim() || `${proj.name} 目标 v${baseVersion + 1}`;
      const proposedByKind = params.proposedByKind ?? "bot";

      this.db
        .prepare(
          `INSERT INTO sf_goal_proposals
           (proposal_id, project_id, base_doc_id, base_version, title, proposed_content, rationale,
            source_message_id, proposed_by_kind, proposed_by_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
        )
        .run(
          id,
          proj.projectId,
          baseDocId,
          baseVersion,
          title,
          params.proposedContent.trim(),
          (params.rationale ?? "").trim(),
          sourceMessageId,
          proposedByKind,
          params.proposedById.trim() || "system",
          now,
          now,
        );
      return id;
    });

    return proposalId ? this.getGoalProposal(proposalId) : null;
  }

  settleGoalProposal(
    proposalId: string,
    decision: "approved" | "rejected",
    actorId: string,
    note?: string,
  ): { readonly proposal: GoalProposalView; readonly appliedDoc: DocRecordView | null } | null {
    const now = nowIso();
    const cleanNote = (note ?? "").trim();
    return inImmediateTx(this.db, () => {
      const row = this.db
        .prepare("SELECT * FROM sf_goal_proposals WHERE proposal_id = ?")
        .get(proposalId);
      if (!row) return null;

      const currentStatus = String(row.status);
      if (currentStatus !== "proposed") {
        throw new Error(`PROPOSAL_NOT_PENDING: 该目标变更草案当前状态为 ${currentStatus}，不可重复裁决`);
      }

      const projectId = String(row.project_id);
      const proj = this.db
        .prepare("SELECT project_id, key, name FROM sf_projects WHERE project_id = ?")
        .get(projectId);
      if (!proj) {
        throw new Error(`PROJECT_NOT_FOUND: 关联项目 ${projectId} 不存在`);
      }

      if (decision === "rejected") {
        this.db
          .prepare(
            `UPDATE sf_goal_proposals
             SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
             WHERE proposal_id = ?`,
          )
          .run(actorId, now, cleanNote, now, proposalId);
        return {
          proposal: this.getGoalProposal(proposalId)!,
          appliedDoc: null,
        };
      }

      // O-2 stale guard: the owner may only approve a proposal against the exact base goal
      // version/doc they reviewed. Checked inside the same BEGIN IMMEDIATE transaction as the
      // write so a concurrent goal update cannot slip between check and apply. Rejection above
      // stays available for stale proposals; a stale approval leaves status 'proposed' intact.
      if (row.base_version !== null && row.base_version !== undefined) {
        const currentGoal = this.db
          .prepare(
            `SELECT doc_id, version FROM sf_docs
             WHERE (project_id = ? OR (scope_kind = 'project' AND scope_id = ?))
               AND path LIKE 'docs/projects/%/goal.v%.md'
               AND status = 'active'
             ORDER BY version DESC LIMIT 1`,
          )
          .get(projectId, String(proj.key));
        const currentVersion = currentGoal ? Number(currentGoal.version ?? 0) : 0;
        const currentDocId = currentGoal ? String(currentGoal.doc_id) : null;
        const baseVersion = Number(row.base_version);
        const baseDocId = row.base_doc_id != null ? String(row.base_doc_id) : null;
        if (baseVersion !== currentVersion || baseDocId !== currentDocId) {
          throw new Error(
            `GOAL_PROPOSAL_STALE: 该提案基于第 ${baseVersion} 版目标，当前目标已更新到第 ${currentVersion} 版，请刷新对照后再决定是否批准`,
          );
        }
      }

      // Approved: write new versioned goal.vN.md atomically via M1ProjectsStore, supersede peers, log steering decision
      const savedDoc = this.m1.saveProjectGoal(
        String(proj.key),
        String(row.title),
        String(row.proposed_content),
        actorId,
      );
      if (!savedDoc) {
        throw new Error("GOAL_SAVE_FAILED: 写入新版项目总目标失败");
      }

      this.db
        .prepare(
          `UPDATE sf_goal_proposals
           SET status = 'approved', applied_doc_id = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
           WHERE proposal_id = ?`,
        )
        .run(savedDoc.docId, actorId, now, cleanNote, now, proposalId);

      this.db
        .prepare(
          `UPDATE sf_goal_proposals
           SET status = 'superseded', updated_at = ?
           WHERE project_id = ? AND status = 'proposed' AND proposal_id <> ?`,
        )
        .run(now, projectId, proposalId);

      const room = this.m1.ensureSteeringRoom(projectId, actorId);
      const noteSuffix = cleanNote ? `\n审批备注：${cleanNote}` : "";
      this.m1.postRoomMessage({
        roomId: room.roomId,
        actor: actorId,
        kind: "decision",
        body: `【项目总目标已确认生效】v${savedDoc.version}《${savedDoc.title}》（由你（${actorId}）批准草案 ${proposalId}）${noteSuffix}`,
        refs: [proposalId, savedDoc.docId],
        mentions: ["none"],
        deliveryStatus: "recorded",
        deliveryDetail: { senderOrigin: "system" },
      });

      return {
        proposal: this.getGoalProposal(proposalId)!,
        appliedDoc: savedDoc,
      };
    });
  }
}
