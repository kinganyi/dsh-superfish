/**
 * Shared pure row mappers for M1 storage delegates (`src/storage/m1-shared.ts`).
 *
 * Extracted as an acyclic leaf module imported unilaterally by both
 * `m1-projects-store.ts` and `m1-governance-store.ts` to eliminate runtime
 * circular dependencies across the storage layer.
 */
import type {
  GoalProposalStatus,
  GoalProposalView,
  ProjectMemberRole,
  ProjectMembershipView,
} from "../domain/project-governance.ts";
import type {
  RoomMessageDeliveryStatus,
  RoomMessageView,
  SessionView,
} from "../domain/projects.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";

export function mapMembershipRow(r: Record<string, unknown>): ProjectMembershipView {
  return {
    membershipId: String(r.membership_id),
    projectId: String(r.project_id),
    streamId: r.stream_id === null || r.stream_id === undefined ? null : String(r.stream_id),
    streamName: r.stream_name === null || r.stream_name === undefined ? null : String(r.stream_name),
    botId: String(r.bot_id),
    botName: String(r.bot_name ?? r.bot_id),
    runtimeNodeId: r.runtime_node_id === null || r.runtime_node_id === undefined ? null : String(r.runtime_node_id),
    runtimeNodeName:
      r.runtime_node_name === null || r.runtime_node_name === undefined ? null : String(r.runtime_node_name),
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

export function mapRoomMessageRow(r: Record<string, unknown>): RoomMessageView {
  return {
    messageId: String(r.message_id),
    roomId: String(r.room_id),
    sessionUid: strOrNull(r.session_uid),
    botId: strOrNull(r.bot_id),
    botName: strOrNull(r.bot_name),
    actor: String(r.actor),
    kind: String(r.kind) as RoomMessageView["kind"],
    body: String(r.body),
    refs: parseJsonSafe<string[]>(r.refs_json, []),
    attachments: (() => {
      const parsed = parseJsonSafe<RoomMessageView["attachments"]>(r.attachments_json, []);
      return Array.isArray(parsed) ? parsed : [];
    })(),
    threadId: strOrNull(r.thread_id),
    hopCount: Number(r.hop_count ?? 0),
    mentions: parseJsonSafe<string[]>(r.mentions_json, []),
    deliveryStatus: (r.delivery_status ? String(r.delivery_status) : "recorded") as RoomMessageDeliveryStatus,
    deliveryDetail: parseJsonSafe<Record<string, unknown>>(r.delivery_detail_json, {}),
    createdAt: String(r.created_at),
  };
}
