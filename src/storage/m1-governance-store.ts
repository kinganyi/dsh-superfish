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
  SessionView,
} from "../domain/projects.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import type { M1ProjectsStore } from "./m1-projects-store.ts";

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapMembershipRow(r: Record<string, unknown>): ProjectMembershipView {
  return {
    membershipId: String(r.membership_id),
    projectId: String(r.project_id),
    streamId: r.stream_id === null || r.stream_id === undefined ? null : String(r.stream_id),
    streamName: r.stream_name === null || r.stream_name === undefined ? null : String(r.stream_name),
    botId: String(r.bot_id),
    botName: String(r.bot_name ?? r.bot_id),
    role: String(r.role) as ProjectMemberRole,
    sessionUid: r.session_uid === null || r.session_uid === undefined ? null : String(r.session_uid),
    hostSessionId: r.host_session_id === null || r.host_session_id === undefined ? null : String(r.host_session_id),
    sessionTitle: r.session_title === null || r.session_title === undefined ? null : String(r.session_title),
    sessionStatus:
      r.session_status === null || r.session_status === undefined
        ? null
        : (String(r.session_status) as SessionView["status"]),
    presetId: String(r.preset_id ?? "standard"),
    title: String(r.title ?? ""),
    status: String(r.status) as "active" | "inactive",
    assignedBy: String(r.assigned_by ?? "owner"),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function mapGoalProposalRow(r: Record<string, unknown>): GoalProposalView {
  return {
    proposalId: String(r.proposal_id),
    projectId: String(r.project_id),
    baseDocId: r.base_doc_id === null || r.base_doc_id === undefined ? null : String(r.base_doc_id),
    baseVersion: Number(r.base_version ?? 0),
    title: String(r.title),
    proposedContent: String(r.proposed_content),
    rationale: String(r.rationale ?? ""),
    sourceMessageId: r.source_message_id === null || r.source_message_id === undefined ? null : String(r.source_message_id),
    proposedByKind: String(r.proposed_by_kind) as "bot" | "human" | "panel",
    proposedById: String(r.proposed_by_id),
    status: String(r.status) as GoalProposalStatus,
    appliedDocId: r.applied_doc_id === null || r.applied_doc_id === undefined ? null : String(r.applied_doc_id),
    decidedBy: r.decided_by === null || r.decided_by === undefined ? null : String(r.decided_by),
    decidedAt: r.decided_at === null || r.decided_at === undefined ? null : String(r.decided_at),
    decisionNote: String(r.decision_note ?? ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapRoomMessageRow(r: Record<string, unknown>): RoomMessageView {
  return {
    messageId: String(r.message_id),
    roomId: String(r.room_id),
    sessionUid: r.session_uid === null || r.session_uid === undefined ? null : String(r.session_uid),
    botId: r.bot_id === null || r.bot_id === undefined ? null : String(r.bot_id),
    botName: r.bot_name === null || r.bot_name === undefined ? null : String(r.bot_name),
    actor: String(r.actor),
    kind: String(r.kind) as RoomMessageView["kind"],
    body: String(r.body),
    refs: parseJsonSafe<string[]>(r.refs_json, []),
    threadId: r.thread_id === null || r.thread_id === undefined ? null : String(r.thread_id),
    hopCount: Number(r.hop_count ?? 0),
    mentions: parseJsonSafe<string[]>(r.mentions_json, []),
    deliveryStatus: (r.delivery_status ? String(r.delivery_status) : "recorded") as RoomMessageDeliveryStatus,
    deliveryDetail: parseJsonSafe<Record<string, unknown>>(r.delivery_detail_json, {}),
    createdAt: String(r.created_at),
  };
}

export interface AssignProjectRoleStoreParams {
  readonly projectKey: string;
  readonly botId: string;
  readonly role: ProjectMemberRole;
  readonly streamId?: string | null;
  readonly sessionUid?: string | null;
  readonly presetId?: string | null;
  readonly title?: string;
  readonly assignedBy: string;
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
         s.session_id AS host_session_id,
         s.title AS session_title,
         s.status AS session_status
  FROM sf_project_memberships m
  LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
  LEFT JOIN sf_streams st ON st.stream_id = m.stream_id
  LEFT JOIN sf_sessions s ON s.session_uid = m.session_uid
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
        .prepare("SELECT bot_id, name FROM sf_bots WHERE bot_id = ? AND status <> 'retired' LIMIT 1")
        .get(params.botId);
      if (!botRow) {
        throw new Error(`BOT_NOT_FOUND: BOT "${params.botId}" 不存在或已停用`);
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

      if (params.sessionUid !== undefined && params.sessionUid !== null && params.sessionUid.trim().length > 0) {
        const sess = this.db
          .prepare("SELECT session_uid FROM sf_sessions WHERE session_uid = ?")
          .get(params.sessionUid.trim());
        if (!sess) {
          throw new Error(`SESSION_NOT_FOUND: 会话 "${params.sessionUid}" 不存在`);
        }
      }
      const cleanSessionUid =
        params.sessionUid === undefined
          ? undefined
          : params.sessionUid === null || params.sessionUid.trim().length === 0
            ? null
            : params.sessionUid.trim();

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
              "UPDATE sf_project_memberships SET status = 'inactive', updated_at = ? WHERE project_id = ? AND role = 'pm' AND status = 'active'",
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
               SET status = 'inactive', updated_at = ?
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
        return targetId;
      }

      // role === "worker"
      const existingWorker = this.db
        .prepare(
          `SELECT membership_id, session_uid
           FROM sf_project_memberships
           WHERE project_id = ? AND bot_id = ? AND role = 'worker' AND COALESCE(stream_id, '') = COALESCE(?, '') AND status = 'active'
           LIMIT 1`,
        )
        .get(proj.projectId, params.botId, streamId);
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
      return targetId;
    });

    return membershipId ? this.getProjectMembership(membershipId) : null;
  }

  bindMembershipSession(membershipId: string, sessionUid: string | null): ProjectMembershipView | null {
    const now = nowIso();
    const ok = inImmediateTx(this.db, () => {
      const row = this.db
        .prepare("SELECT membership_id, project_id, stream_id, role, status FROM sf_project_memberships WHERE membership_id = ?")
        .get(membershipId);
      if (!row) return false;

      const cleanSess = sessionUid && sessionUid.trim().length > 0 ? sessionUid.trim() : null;
      if (cleanSess) {
        const sess = this.db.prepare("SELECT session_uid FROM sf_sessions WHERE session_uid = ?").get(cleanSess);
        if (!sess) {
          throw new Error(`SESSION_NOT_FOUND: 会话 "${cleanSess}" 不存在`);
        }
      }

      this.db
        .prepare("UPDATE sf_project_memberships SET session_uid = ?, updated_at = ? WHERE membership_id = ?")
        .run(cleanSess, now, membershipId);

      if (String(row.role) === "leader" && String(row.status) === "active" && row.stream_id) {
        this.db
          .prepare("UPDATE sf_streams SET leader_session_uid = ? WHERE stream_id = ? AND project_id = ?")
          .run(cleanSess, String(row.stream_id), String(row.project_id));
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
        .prepare("UPDATE sf_project_memberships SET status = 'inactive', updated_at = ? WHERE membership_id = ?")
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
    // Preserve immutable `senderOrigin` tag so delivery updates never erase human_owner/bot/system provenance
    const existingRow = this.db
      .prepare("SELECT delivery_detail_json FROM sf_room_messages WHERE message_id = ?")
      .get(messageId);
    if (!existingRow) return null;
    const existingDetail = parseJsonSafe<Record<string, unknown>>(existingRow.delivery_detail_json, {});
    const mergedDetail: Record<string, unknown> = {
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
        body: `【项目总目标已确认生效】v${savedDoc.version}《${savedDoc.title}》（由人类所有者 ${actorId} 批准草案 ${proposalId}）${noteSuffix}`,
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
